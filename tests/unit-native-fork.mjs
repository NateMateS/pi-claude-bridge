/**
 * A rebuild starts from Claude Code's own transcript: the prefix
 * of Pi's history that the old transcript holds with equal content is forked
 * as Claude Code wrote it (attachments included), and only Pi's messages
 * after it are imported. Every request Claude Code sends after the rebuild
 * then repeats the bytes of the requests before it, which the prompt cache
 * already holds. Also: what happens while a request waits for that fork.
 */
import assert from "node:assert/strict";
import fs, { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { forkSession, getSessionMessages } from "@anthropic-ai/claude-agent-sdk";
import { getProjectDir, getSessionPath, parseJsonlFile } from "cc-session-io";

import { streamClaudeAgentSdk } from "../src/index.ts";
import { __testGetBridgeIntegrityState, __testSetBridgeIntegrityState, deleteSharedSessionLane, getSharedSession, setExtensionApi, setSharedSession } from "../src/bridge-state.ts";
import { __testSetSdkQueryFactory } from "../src/sdk-query.ts";
import { historyDigest } from "../src/history-digest.ts";
import { __testSetForkSession } from "../src/native-fork.ts";
import { __testForkLaneCount, deleteQueryLane, laneInUse, resetStack } from "../src/query-state.ts";
import { FAILED_REPLY_RETRY_PROMPT, HISTORY_REPLACED_PROMPT } from "../src/user-prompt.ts";
import { runInRequestLane } from "../src/request-lane.ts";
import { restoreSharedSessionFromPi, schedulePersistSharedSession, syncSharedSession } from "../src/session-persistence.ts";
import { __testRetirementsSettled, __testSetChildExitMs, noteQueryRunning } from "../src/session-retirement.ts";
import { BASH_TOOL, PI_TOOL_NAMES, READ_TOOL, TOOL_NAMES, mainChain, nativeTranscript, piPriors, rendered, shape, user } from "./fixtures/native-transcript.mjs";
import { collect, fakeQuery } from "./lib/stream-harness.mjs";
import { narrationSignature } from "./lib/block-signature.mjs";

const OLD = "11111111-2222-4333-8444-555555555555";
// Two extension messages Pi held in a row, as the bridge joined them into one prompt.
const NOTICE_1 = "Background task 1 finished: build passed.";
const NOTICE_2 = "Background task 1 exited with code 0.";
const MODEL_ID = "claude-haiku-4-5";
const MODEL = { id: MODEL_ID, api: "claude-bridge", provider: "pi-claude", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
// The record that ends a transcript left on a tool result: Claude Code leaves
// it out of the request instead of answering with "No response requested.".
const VIRTUAL = ["assistant", ["text"]];
// Where the fixtures' Claude Code saved the images it received.
const SAVED_DIR = mkdtempSync(join(tmpdir(), "bridge-saved-images-"));
const savedImage = (base64) => {
	const path = join(SAVED_DIR, `blob-${base64.length}-${Math.random().toString(36).slice(2)}.png`);
	writeFileSync(path, Buffer.from(base64, "base64"));
	return path;
};

let root;
let cwd;
let claudeDir;
let previousEnv;

/** Holds every fork until the test releases it. `started()` says whether one
 *  began; the rebuild starts it before its first await. */
function gateForks() {
	let started = false;
	let release;
	const released = new Promise((resolve) => { release = resolve; });
	__testSetForkSession(async (...args) => {
		started = true;
		await released;
		return forkSession(...args);
	});
	return { started: () => started, release: () => release() };
}

/** Writes the fixture as session OLD's transcript under `dir`. */
function writeOldTranscript(dir = claudeDir, options) {
	const transcript = nativeTranscript(OLD, cwd, options);
	const path = getSessionPath(OLD, cwd, dir);
	mkdirSync(dirname(path), { recursive: true });
	const text = transcript.records.map((record) => JSON.stringify(record)).join("\n") + "\n";
	writeFileSync(path, text);
	return { ...transcript, path, text };
}

/** The old transcript's main chain through `uuid`. */
const nativeThrough = (records, uuid) => {
	const chain = mainChain(records);
	return chain.slice(0, chain.findIndex((record) => record.uuid === uuid) + 1);
};

const sessionRecords = (sessionId, dir = claudeDir) => parseJsonlFile(getSessionPath(sessionId, cwd, dir));

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "bridge-native-fork-"));
	cwd = join(root, "project");
	claudeDir = join(root, "claude");
	mkdirSync(cwd, { recursive: true });
	const env = { CLAUDE_CONFIG_DIR: claudeDir, PI_CODING_AGENT_DIR: root, CLAUDE_CODE_OAUTH_TOKEN: "offline-test", CLAUDE_BRIDGE_STREAM_IDLE_TIMEOUT: "0" };
	previousEnv = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
	Object.assign(process.env, env);
	resetStack();
	// No Claude Code child runs in these tests.
	__testSetChildExitMs(0);
});

afterEach(async () => {
	await __testRetirementsSettled();
	__testSetChildExitMs();
	__testSetForkSession();
	__testSetSdkQueryFactory();
	__testSetBridgeIntegrityState({ sharedSession: null, ui: null });
	resetStack();
	for (const [key, value] of Object.entries(previousEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(root, { recursive: true, force: true });
});

describe("a rebuild forks Claude Code's transcript", () => {
	it("after an abort, keeps Claude Code's records through the last request and imports only Pi's aborted turn", async () => {
		const old = writeOldTranscript();
		setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });
		const priors = piPriors();

		const result = await syncSharedSession([...priors, user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });

		assert.notEqual(result.sessionId, OLD, "a rebuild after an abort takes a new id");
		assert.equal(result.sync.forked, 7, "Pi's two prompts and three completed turns are Claude Code's own");
		const chain = mainChain(sessionRecords(result.sessionId));
		const kept = nativeThrough(old.records, old.coveredEnd);
		assert.deepEqual(chain.slice(0, kept.length).map(rendered), kept.map(rendered), "the prefix is Claude Code's records, attachments included");
		assert.deepEqual(chain.slice(kept.length).map(shape), [
			["assistant", ["thinking", "tool_use:toolu_fixture_3"]],
			["user", ["tool_result:toolu_fixture_3"]],
			VIRTUAL,
		], "then Pi's aborted turn, chained from the last attachment");
		assert.deepEqual(chain.at(-2).message.content[0], { type: "tool_result", tool_use_id: "toolu_fixture_3", content: "Command aborted", is_error: true });
		assert.equal(chain.at(-1).isVirtual, true);
		assert.equal(readFileSync(old.path, "utf8"), old.text, "the old transcript is never written: its child may still be");
		const record = getSharedSession();
		assert.equal(record.sessionId, result.sessionId);
		assert.equal(record.cursor, priors.length);
		assert.equal(record.historyDigest, historyDigest(priors));
		assert.equal(record.needsRebuild, undefined);
	});

	it("forks only up to the group before one whose content differs from Pi's", async () => {
		const old = writeOldTranscript();
		setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });

		const result = await syncSharedSession([...piPriors({ result1: "uno\n" }), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });

		assert.equal(result.sync.forked, 1);
		const chain = mainChain(sessionRecords(result.sessionId));
		const kept = nativeThrough(old.records, old.firstPromptEnd);
		assert.deepEqual(chain.slice(0, kept.length).map(rendered), kept.map(rendered), "the first prompt and its attachments");
		assert.deepEqual(chain.slice(kept.length).map(shape), [
			["assistant", ["thinking", "tool_use:toolu_fixture_1"]],
			["user", ["tool_result:toolu_fixture_1"]],
			["assistant", ["tool_use:toolu_fixture_2"]],
			["user", ["tool_result:toolu_fixture_2"]],
			["assistant", ["thinking", "text"]],
			["user", "Run sleep 40."],
			["assistant", ["thinking", "tool_use:toolu_fixture_3"]],
			["user", ["tool_result:toolu_fixture_3"]],
			VIRTUAL,
		]);
		assert.equal(chain[kept.length + 1].message.content[0].content, "uno\n", "the differing result is Pi's");
	});

	for (const [name, data, mimeType] of [
		["image bytes", "aW1hZ2UtQg==", "image/png"],
		["image media type", "aW1hZ2UtQQ==", "image/jpeg"],
	]) {
		it(`imports Pi's replacement when the same tool result has changed ${name}`, async () => {
			await syncSharedSession([...piPriors({ image1: "aW1hZ2UtQQ==" }), user("next")], cwd, TOOL_NAMES, MODEL_ID);
			setSharedSession({ ...getSharedSession(), needsRebuild: true, rebuildReason: "history-rewritten" });
			const updated = piPriors({ image1: data });
			const result = updated.find(message => message.role === "toolResult" && message.toolCallId === "toolu_fixture_1");
			result.content.find(block => block.type === "image").mimeType = mimeType;

			const rebuilt = await syncSharedSession([...updated, user("next")], cwd, TOOL_NAMES, MODEL_ID);

			const delivered = sessionRecords(rebuilt.sessionId)
				.flatMap(record => record.message?.content ?? [])
				.find(block => block.type === "tool_result" && block.tool_use_id === "toolu_fixture_1");
			assert.deepEqual(delivered.content.filter(block => block.type === "image"), [
				{ type: "image", source: { type: "base64", media_type: mimeType, data } },
			], "the rebuilt transcript must contain Pi's replacement image");
		});
	}

	for (const [what, native, pi] of [
		["whose trailing whitespace Pi's copy lacks", { thinkingTail: "\n\n" }, {}],
		["that Pi's copy holds inside a display label", {}, { labelThinking: true }],
	]) {
		it(`forks past signed thinking ${what}, and carries Claude Code's text`, async () => {
			const old = writeOldTranscript(claudeDir, native);
			setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });

			const result = await syncSharedSession([...piPriors(pi), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });

			assert.equal(result.sync.forked, 7, "each thinking block's signature names the one Pi holds");
			const chain = mainChain(sessionRecords(result.sessionId));
			const kept = nativeThrough(old.records, old.coveredEnd);
			assert.deepEqual(chain.slice(0, kept.length).map(rendered), kept.map(rendered), "the prefix is Claude Code's records, its thinking text included");
		});
	}

	for (const [what, note1] of [["as text carrying its signature", true], ["as thinking, as an older bridge recorded it", false]]) {
		it(`forks past a progress note Pi holds ${what}`, async () => {
			const signature1 = narrationSignature("fork");
			const old = writeOldTranscript(claudeDir, { signature1 });
			setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });

			const result = await syncSharedSession([...piPriors({ signature1, note1 }), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });

			assert.equal(result.sync.forked, 7, "the turn with the note is Claude Code's own");
			const chain = mainChain(sessionRecords(result.sessionId));
			const kept = nativeThrough(old.records, old.coveredEnd);
			assert.deepEqual(chain.slice(0, kept.length).map(rendered), kept.map(rendered), "the prefix is Claude Code's records, the note's signed thinking block included");
		});
	}

	// Claude Code decodes a string's backslash-u escape in the input it shows,
	// and keeps what the model sent in the record's wireToolInputs.
	for (const [what, piCommand] of [["as the model sent it", "printf '\\u00e9'"], ["as Claude Code shows it, as an older bridge recorded it", "printf 'é'"]]) {
		it(`forks past a call whose input Claude Code normalized, Pi holding it ${what}`, async () => {
			writeOldTranscript(claudeDir, { command1: "printf '\\u00e9'", shownCommand1: "printf 'é'" });
			setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });

			const result = await syncSharedSession([...piPriors({ command1: piCommand }), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });

			assert.equal(result.sync.forked, 7, "the call is Claude Code's own");
			const call = sessionRecords(result.sessionId).find((record) => record.message?.content?.[0]?.id === "toolu_fixture_1");
			assert.deepEqual(call.wireToolInputs, { toolu_fixture_1: { command: "printf '\\u00e9'" } }, "the fork keeps what the model sent");
			assert.equal(call.message.content[0].input.command, "printf 'é'");
		});
	}

	for (const [what, nativeSignature, piSignature] of [["another signature", "sig-a1", "sig-other"], ["no signature", "", ""]]) {
		it(`ends the prefix before thinking that differs from Pi's only in trailing whitespace but has ${what}`, async () => {
			writeOldTranscript(claudeDir, { thinkingTail: "\n\n", signature1: nativeSignature });
			setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });

			const result = await syncSharedSession([...piPriors({ signature1: piSignature }), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });

			assert.equal(result.sync.forked, 1, "only the first prompt is Claude Code's own");
		});
	}

	it("forks past a tool result Claude Code stored as its no-output note for Pi's whitespace-only output", async () => {
		const old = writeOldTranscript(claudeDir, { emptyResult1: "\n" });
		setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });

		const result = await syncSharedSession([...piPriors({ result1: "\n" }), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });

		assert.equal(result.sync.forked, 7, "the note is what Claude Code made of Pi's result");
		const chain = mainChain(sessionRecords(result.sessionId));
		const kept = nativeThrough(old.records, old.coveredEnd);
		assert.deepEqual(chain.slice(0, kept.length).map(rendered), kept.map(rendered), "the prefix carries Claude Code's note");
	});

	it("ends the prefix before Claude Code's no-output note when Pi's result has output", async () => {
		writeOldTranscript(claudeDir, { emptyResult1: "\n" });
		setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });

		const result = await syncSharedSession([...piPriors({ result1: "one\n" }), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });

		assert.equal(result.sync.forked, 1, "only the first prompt is Claude Code's own");
	});

	const PERSISTED = "<persisted-output>\nOutput too large (51.2KB). Full output saved to: /fixture/tool-results/toolu_fixture_1.json\n\nPreview (first 2KB):\none\n\n</persisted-output>";
	// A failed bash result of 15,033 characters, and the text Claude Code
	// 2.1.307 stored for it: the first and last 5,000 around a marker.
	const LONG_FAILURE = `${"0123456789 ".repeat(1364)}\n\n\nCommand exited with code 1`;
	const LONG_FAILURE_STORED = `${LONG_FAILURE.slice(0, 5000)}\n\n... [5033 characters truncated] ...\n\n${LONG_FAILURE.slice(-5000)}`;
	// Claude Code stores a failed result whole up to 11,024 characters.
	const SHORTEST_CUT_FAILURE = "x".repeat(11025);

	it("forks past a result Claude Code stored as a saved-output notice of Pi's result", async () => {
		const old = writeOldTranscript(claudeDir, { persistedResult1: PERSISTED });
		setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });

		const result = await syncSharedSession([...piPriors(), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });

		assert.equal(result.sync.forked, 7, "the notice is what Claude Code made of Pi's result");
		const chain = mainChain(sessionRecords(result.sessionId));
		const kept = nativeThrough(old.records, old.coveredEnd);
		assert.deepEqual(chain.slice(0, kept.length).map(rendered), kept.map(rendered), "the prefix carries the notice Claude saw");
	});

	it("ends the prefix at a saved-output notice when Pi's result changed since", async () => {
		writeOldTranscript(claudeDir, { persistedResult1: PERSISTED });
		setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });

		const result = await syncSharedSession([...piPriors({ result1: "[pruned]" }), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });

		assert.equal(result.sync.forked, 1, "only the first prompt is Claude Code's own");
	});

	// Older Pi history recorded a connector call as a Pi tool call; an import
	// writes it, so in the import form it is Pi's call, not Claude Code's own.
	it("forks past an imported turn whose call Pi holds under a name the stream does not forward", async () => {
		const call = { type: "toolCall", id: "toolu_connector_1", name: "mcp__claude_ai_Gmail__search_threads", arguments: { q: "invoice" } };
		const history = [
			user("Find the invoice."),
			{ role: "assistant", provider: "pi-claude", api: "anthropic", model: MODEL_ID, stopReason: "toolUse", content: [call], timestamp: 0 },
			{ role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: "no threads" }], isError: false, timestamp: 0 },
			{ role: "assistant", provider: "pi-claude", api: "anthropic", model: MODEL_ID, stopReason: "stop", content: [{ type: "text", text: "None found." }], timestamp: 0 },
		];
		await syncSharedSession([...history, user("next")], cwd, TOOL_NAMES, MODEL_ID);
		setSharedSession({ ...getSharedSession(), needsRebuild: true, rebuildReason: "history-rewritten" });

		const result = await syncSharedSession([...history, user("next"), { role: "assistant", provider: "pi-claude", api: "anthropic", model: MODEL_ID, stopReason: "stop", content: [{ type: "text", text: "ok" }], timestamp: 0 }, user("again")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });

		assert.ok(result.sync.forked >= 4, `the imported turn and its result are copied (forked ${result.sync.forked})`);
	});

	it("forks past a long failed result an earlier rebuild imported whole", async () => {
		const call = { type: "toolCall", id: "toolu_long_failure", name: "bash", arguments: { command: "make" } };
		const history = [
			user("Build it."),
			{ role: "assistant", provider: "pi-claude", api: "anthropic", model: MODEL_ID, stopReason: "toolUse", content: [call], timestamp: 0 },
			{ role: "toolResult", toolCallId: call.id, toolName: "bash", content: [{ type: "text", text: `${LONG_FAILURE}\n` }], isError: true, timestamp: 0 },
			{ role: "assistant", provider: "pi-claude", api: "anthropic", model: MODEL_ID, stopReason: "stop", content: [{ type: "text", text: "It failed." }], timestamp: 0 },
		];
		await syncSharedSession([...history, user("next")], cwd, TOOL_NAMES, MODEL_ID);
		setSharedSession({ ...getSharedSession(), needsRebuild: true, rebuildReason: "history-rewritten" });

		const result = await syncSharedSession([...history, user("next"), { role: "assistant", provider: "pi-claude", api: "anthropic", model: MODEL_ID, stopReason: "stop", content: [{ type: "text", text: "ok" }], timestamp: 0 }, user("again")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });

		assert.ok(result.sync.forked >= 4, `the imported failed result is copied (forked ${result.sync.forked})`);
	});

	// Deleting a session deletes the images Claude Code saved for it, so a
	// rebuild carries them into the new session for the next rebuild to check.
	it("still checks a re-encoded image after the session that saved it is deleted", async () => {
		const saved = join(getSessionPath(OLD, cwd, claudeDir).replace(/\.jsonl$/, ""), "tool-results", "mcp-custom-tools-blob-1.png");
		mkdirSync(dirname(saved), { recursive: true });
		writeFileSync(saved, Buffer.from("aW1hZ2UgYXMgUGkgc2VudCBpdA==", "base64"));
		writeOldTranscript(claudeDir, { imageResult1: "aW1hZ2UgYXMgQ2xhdWRlIENvZGUgc3RvcmVkIGl0", imageType1: "image/jpeg", imageFile1: saved });
		setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "history-rewritten" });

		const first = await syncSharedSession([...piPriors({ image1: "aW1hZ2UgYXMgUGkgc2VudCBpdA==" }), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });
		assert.equal(first.sync.forked, 7);
		assert.ok(!existsSync(saved), "the rebuild deleted the session that saved the image");
		setSharedSession({ ...getSharedSession(), needsRebuild: true, rebuildReason: "history-rewritten" });

		const second = await syncSharedSession([...piPriors({ image1: "aW1hZ2UtQg==" }), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });
		assert.equal(second.sync.forked, 1, "Pi replaced the image Claude saw");
	});

	it("ends the prefix before an image whose saved file is not the one Pi now holds", async () => {
		writeOldTranscript(claudeDir, { imageResult1: "aW1hZ2UtQQ==", imageType1: "image/jpeg", imageFile1: savedImage("aW1hZ2UtQQ==") });
		setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });

		const result = await syncSharedSession([...piPriors({ image1: "aW1hZ2UtQg==" }), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });

		assert.equal(result.sync.forked, 1, "Pi replaced the image Claude saw");
	});

	for (const [what, native, pi] of [
		["a failed result Claude Code stored trimmed", {}, { failure2: "  File not found: notes.md\n" }],
		["a long failed result Claude Code stored cut in the middle", { failure2: LONG_FAILURE_STORED }, { failure2: LONG_FAILURE }],
		["a failed result one character over Claude Code's limit, stored cut", { failure2: `${"x".repeat(5000)}\n\n... [1025 characters truncated] ...\n\n${"x".repeat(5000)}` }, { failure2: SHORTEST_CUT_FAILURE }],
		["an unchanged image with Claude Code's source note", { imageResult1: "aW1hZ2UtQQ==" }, { image1: "aW1hZ2UtQQ==" }],
		// Claude Code stored a large PNG as JPEG; the file its note names holds the bytes Pi sent.
		["an image Claude Code re-encoded, whose saved file is Pi's", { imageResult1: "aW1hZ2UgYXMgQ2xhdWRlIENvZGUgc3RvcmVkIGl0", imageType1: "image/jpeg", imageFile1: savedImage("aW1hZ2UgYXMgUGkgc2VudCBpdA==") }, { image1: "aW1hZ2UgYXMgUGkgc2VudCBpdA==" }],
		// A scaled image's note adds the sizes after the saved file's path.
		["an image Claude Code scaled, whose saved file is Pi's", { imageResult1: "aW1hZ2UgYXMgQ2xhdWRlIENvZGUgc3RvcmVkIGl0", imageFile1: `${savedImage("aW1hZ2UgYXMgUGkgc2VudCBpdA==")}, original 3000x2000, displayed at 1500x1000. Multiply coordinates by 2.00 to map to original image.` }, { image1: "aW1hZ2UgYXMgUGkgc2VudCBpdA==" }],
		// A deleted session takes its saved files along; the call id still ties the result to Pi's.
		["an image Claude Code re-encoded, whose saved file is gone", { imageResult1: "aW1hZ2UgYXMgQ2xhdWRlIENvZGUgc3RvcmVkIGl0", imageType1: "image/jpeg", imageFile1: join(SAVED_DIR, "deleted.png") }, { image1: "aW1hZ2UgYXMgUGkgc2VudCBpdA==" }],
		["a call Claude Code answered itself because no tool has its name", { wrongToolCall1: true }, {}],
	]) {
		it(`forks past ${what}`, async () => {
			const old = writeOldTranscript(claudeDir, native);
			setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });

			const result = await syncSharedSession([...piPriors(pi), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });

			assert.equal(result.sync.forked, 7, "the result is what Claude Code made of Pi's");
			const chain = mainChain(sessionRecords(result.sessionId));
			const kept = nativeThrough(old.records, old.coveredEnd);
			assert.deepEqual(chain.slice(0, kept.length).map(rendered), kept.map(rendered), "the prefix carries Claude Code's form of it");
		});
	}

	it("forks past a prompt the bridge joined from two of Pi's messages in a row", async () => {
		const old = writeOldTranscript(claudeDir, { prompt2: `${NOTICE_1}\n\n${NOTICE_2}` });
		setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });

		const result = await syncSharedSession([...piPriors({ prompt2: [NOTICE_1, NOTICE_2] }), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });

		assert.equal(result.sync.forked, 8, "Claude Code's one prompt record covers both of Pi's messages");
		const chain = mainChain(sessionRecords(result.sessionId));
		const kept = nativeThrough(old.records, old.coveredEnd);
		assert.deepEqual(chain.slice(0, kept.length).map(rendered), kept.map(rendered), "the prefix carries Claude Code's joined prompt");
		assert.deepEqual(chain.slice(kept.length).map(shape), [
			["assistant", ["thinking", "tool_use:toolu_fixture_3"]],
			["user", ["tool_result:toolu_fixture_3"]],
			VIRTUAL,
		], "then only Pi's aborted turn");
	});

	// A Pi message whose text comes in pieces goes to Claude Code as those
	// pieces; a bridge before 2026-11-10 glued them into one string, and a
	// transcript it wrote must keep its prefix too.
	const pieces = [{ type: "text", text: "Shared brief for every reviewer." }, { type: "text", text: "Own task: the risks." }];
	const glued = pieces.map((block) => block.text).join("\n");
	for (const [what, prompt2, forked, sent] of [
		["a message in pieces, sent as its pieces", undefined, 7, pieces],
		["a message in pieces, sent glued into one string", undefined, 7, glued],
		["a message in pieces and the next one, sent as blocks", NOTICE_2, 8, [...pieces, { type: "text", text: "\n\n" }, { type: "text", text: NOTICE_2 }]],
		["a message in pieces and the next one, sent glued into one string", NOTICE_2, 8, `${glued}\n\n${NOTICE_2}`],
	]) {
		it(`forks past the prompt of ${what}`, async () => {
			const old = writeOldTranscript(claudeDir, { prompt2: sent });
			setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });

			const result = await syncSharedSession([...piPriors({ prompt2: [user(pieces), ...(prompt2 ? [prompt2] : [])] }), user("next")], cwd, TOOL_NAMES, MODEL_ID, undefined, { customToolNameToPi: PI_TOOL_NAMES });

			assert.equal(result.sync.forked, forked, "Claude Code's prompt record covers Pi's messages");
			const chain = mainChain(sessionRecords(result.sessionId));
			const kept = nativeThrough(old.records, old.coveredEnd);
			assert.deepEqual(chain.slice(0, kept.length).map(rendered), kept.map(rendered), "the prefix carries Claude Code's prompt record as it was");
		});
	}

	// A fresh query's first prompt that shared an opening with its siblings
	// went split at it, [opening][rest] (sibling-cache.ts), while Pi holds the
	// message whole: as a string, or as one text block.
	const opening = "Shared brief for every reviewer.\n";
	for (const [what, held] of [["a string", `${opening}Own task: the risks.`], ["one text block", [{ type: "text", text: `${opening}Own task: the risks.` }]]]) {
		it(`forks past a prompt sent split at a shared opening that Pi holds whole as ${what}`, async () => {
			const old = writeOldTranscript(claudeDir, { prompt2: [{ type: "text", text: opening }, { type: "text", text: "Own task: the risks." }] });
			setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });

			const result = await syncSharedSession([...piPriors({ prompt2: [user(held)] }), user("next")], cwd, TOOL_NAMES, MODEL_ID, undefined, { customToolNameToPi: PI_TOOL_NAMES });

			assert.equal(result.sync.forked, 7, "Claude Code's split prompt record is Pi's message");
			const chain = mainChain(sessionRecords(result.sessionId));
			const kept = nativeThrough(old.records, old.coveredEnd);
			assert.deepEqual(chain.slice(0, kept.length).map(rendered), kept.map(rendered), "the prefix carries the split record as it was");
		});
	}

	it("ends the prefix before a split prompt whose joined text is not Pi's message", async () => {
		writeOldTranscript(claudeDir, { prompt2: [{ type: "text", text: opening }, { type: "text", text: "Own task: something else." }] });
		setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });

		const result = await syncSharedSession([...piPriors({ prompt2: [user(`${opening}Own task: the risks.`)] }), user("next")], cwd, TOOL_NAMES, MODEL_ID, undefined, { customToolNameToPi: PI_TOOL_NAMES });

		assert.ok(result.sync.forked < 7, `the prefix ends before that prompt (forked ${result.sync.forked})`);
	});

	for (const [what, restart1] of [["restarted on history Pi rewrote", HISTORY_REPLACED_PROMPT], ["that continued a turn Pi retried", FAILED_REPLY_RETRY_PROMPT]]) {
		it(`forks past the prompt of a query ${what}, which Pi does not hold, with the records Claude Code wrote after it`, async () => {
			const old = writeOldTranscript(claudeDir, { restart1 });
			setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });

			const result = await syncSharedSession([...piPriors(), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });

			assert.equal(result.sync.forked, 7, "the turns after the bridge's prompt are Claude Code's own");
			const chain = mainChain(sessionRecords(result.sessionId));
			const kept = nativeThrough(old.records, old.coveredEnd);
			assert.deepEqual(chain.slice(0, kept.length).map(rendered), kept.map(rendered), "the prefix carries the bridge's prompt and its attachments");
		});
	}

	it("ends the prefix before a prompt that joins the bridge's own text with other text", async () => {
		writeOldTranscript(claudeDir, { restart1: `go on\n\n${HISTORY_REPLACED_PROMPT}` });
		setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });

		const result = await syncSharedSession([...piPriors(), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });

		assert.equal(result.sync.forked, 3, "only the first prompt and turn are Claude Code's own");
	});

	it("forks past a prompt whose run holds a reply cut off by Esc", async () => {
		const old = writeOldTranscript(claudeDir, { prompt2: `${NOTICE_1}\n\n[Request interrupted by user]\n\n${NOTICE_2}` });
		setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });
		const cutOff = { role: "assistant", provider: "pi-claude", api: "anthropic", model: MODEL_ID, stopReason: "aborted", content: [], timestamp: 0 };

		const result = await syncSharedSession([...piPriors({ prompt2: [NOTICE_1, cutOff, NOTICE_2] }), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });

		assert.equal(result.sync.forked, 9, "Claude Code's one prompt record covers the run, the cut-off reply included");
		const chain = mainChain(sessionRecords(result.sessionId));
		const kept = nativeThrough(old.records, old.coveredEnd);
		assert.deepEqual(chain.slice(0, kept.length).map(rendered), kept.map(rendered));
	});

	it("forks past a prompt whose run holds a system message", async () => {
		writeOldTranscript(claudeDir, { prompt2: `${NOTICE_1}\n\n[Request interrupted by user]\n\n${NOTICE_2}` });
		setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });
		const cutOff = { role: "assistant", provider: "pi-claude", api: "anthropic", model: MODEL_ID, stopReason: "aborted", content: [], timestamp: 0 };
		const system = { role: "system", content: "", sections: { base: "changed prompt" }, timestamp: 0 };

		const result = await syncSharedSession([...piPriors({ prompt2: [NOTICE_1, system, cutOff, NOTICE_2] }), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });

		assert.equal(result.sync.forked, 10, "Claude Code's one prompt record covers the run, the system message included");
	});

	it("forks past a prompt that carried a system message's note, in a session that holds notes", async () => {
		const system = { role: "system", content: "", sections: { rules: "<rules>Changed.</rules>" }, timestamp: 0 };
		const note = "<system-reminder>\nThe rules changed.\n</system-reminder>";
		writeOldTranscript(claudeDir, { prompt2: `${note}\n\nRun sleep 40.` });
		setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true, systemNotes: true });

		const result = await syncSharedSession([...piPriors({ prompt2: [system, "Run sleep 40."] }), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES, systemNotes: new Map([[system, note]]) });

		assert.equal(result.sync.forked, 8, "Claude Code's prompt record covers the system message and the prompt");
		assert.equal(getSharedSession().systemNotes, true, "the fork still holds notes");
	});

	it("forks past a tool result that carried a system message's note, and does not import the note again", async () => {
		const system = { role: "system", content: "", sections: { rules: "<rules>Changed.</rules>" }, timestamp: 0 };
		const note = "<system-reminder>\nThe rules changed.\n</system-reminder>";
		writeOldTranscript(claudeDir, { noteResult1: note });
		setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true, systemNotes: true });

		// Pi's second result differs, so the prefix ends right after the note.
		const result = await syncSharedSession([...piPriors({ afterResult1: [system], failure2: "changed" }), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES, systemNotes: new Map([[system, note]]) });

		assert.equal(result.sync.forked, 4, "Claude Code's result record covers the result and the system message");
		const texts = sessionRecords(result.sessionId).flatMap((record) => JSON.stringify(record.message?.content ?? "").split("The rules changed.").length - 1);
		assert.equal(texts.reduce((sum, count) => sum + count, 0), 1, "Claude holds the note once");
	});

	it("ends the prefix before a system message whose note Claude never got, so the import writes it", async () => {
		const system = { role: "system", content: "", sections: { rules: "<rules>Changed.</rules>" }, timestamp: 0 };
		const note = "<system-reminder>\nThe rules changed.\n</system-reminder>";
		writeOldTranscript(claudeDir, {});
		setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "system-note-undelivered", systemNotes: true });

		const result = await syncSharedSession([...piPriors({ afterResult1: [system] }), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES, systemNotes: new Map([[system, note]]) });

		assert.equal(result.sync.forked, 3, "the prefix ends after the first result");
		const texts = sessionRecords(result.sessionId).flatMap((record) => JSON.stringify(record.message?.content ?? "").split("The rules changed.").length - 1);
		assert.equal(texts.reduce((sum, count) => sum + count, 0), 1, "the import writes the note");
	});

	for (const [what, priors] of [
		["in another order", piPriors({ prompt2: [NOTICE_2, NOTICE_1] })],
		["without one of them", piPriors({ prompt2: [NOTICE_1] })],
		["followed by another of Pi's messages", piPriors({ prompt2: [NOTICE_1, NOTICE_2, "A third notice."] })],
		["last, so the run goes on into the prompt", piPriors({ prompt2: [NOTICE_1, NOTICE_2] }).slice(0, -2)],
	]) {
		it(`ends the prefix before a joined prompt when Pi holds its messages ${what}`, async () => {
			writeOldTranscript(claudeDir, { prompt2: `${NOTICE_1}\n\n${NOTICE_2}` });
			setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });

			const result = await syncSharedSession([...priors, user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });

			assert.equal(result.sync.forked, 6, "the first prompt and its three turns are Claude Code's own");
		});
	}

	it("forks past a parallel batch, the results Claude Code wrote off the main chain included", async () => {
		const old = writeOldTranscript(claudeDir, { parallel: true });
		setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });

		const result = await syncSharedSession([...piPriors({ parallel: true }), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });

		assert.equal(result.sync.forked, 10, "the batch and everything through the second prompt are Claude Code's own");
		const records = sessionRecords(result.sessionId);
		const kept = nativeThrough(old.records, old.coveredEnd);
		assert.deepEqual(mainChain(records).slice(0, kept.length).map(rendered), kept.map(rendered));
		const offChain = old.records.find((record) => record.message?.content?.[0]?.tool_use_id === "toolu_fixture_4");
		const carried = records.find((record) => record.forkedFrom?.messageUuid === offChain.uuid);
		assert.deepEqual(rendered(carried), rendered(offChain), "the off-chain result is carried as Claude Code wrote it");
		// What Claude Code's loader makes of the fork: both results follow the calls.
		const store = { load: async (key) => key.sessionId === result.sessionId && key.subpath === undefined ? records : null, append: async () => {} };
		const ids = (await getSessionMessages(result.sessionId, { dir: cwd, sessionStore: store }))
			.flatMap((entry) => Array.isArray(entry.message?.content) ? entry.message.content : [])
			.flatMap((block) => block.type === "tool_use" ? [`call ${block.id}`] : block.type === "tool_result" ? [`result ${block.tool_use_id}`] : []);
		assert.deepEqual(ids.slice(4, 8), ["call toolu_fixture_4", "call toolu_fixture_5", "result toolu_fixture_4", "result toolu_fixture_5"]);
	});

	it("forks only up to the group before a parallel batch whose off-chain result differs from Pi's", async () => {
		const old = writeOldTranscript(claudeDir, { parallel: true });
		setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });

		const result = await syncSharedSession([...piPriors({ parallel: true, result4: "deux\n" }), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });

		assert.equal(result.sync.forked, 5, "the prefix ends after the failed read, before the batch");
		const records = sessionRecords(result.sessionId);
		assert.ok(!JSON.stringify(records).includes('"two\\n"'), "Claude Code's differing result is not carried");
		const chain = mainChain(records);
		const batch = chain.findIndex((record) => record.message?.content?.some?.((block) => block.id === "toolu_fixture_4"));
		assert.equal(chain[batch].forkedFrom, undefined, "the batch is Pi's");
		assert.ok(chain[batch - 1].forkedFrom, "the record before it is Claude Code's own");
		assert.deepEqual(chain.slice(batch, batch + 3).map(shape), [
			["assistant", ["thinking", "tool_use:toolu_fixture_4", "tool_use:toolu_fixture_5"]],
			["user", ["tool_result:toolu_fixture_4", "tool_result:toolu_fixture_5"]],
			["assistant", ["thinking", "text"]],
		]);
	});

	it("ends the prefix before a parallel batch whose off-chain result only its call's id ties to the turn", async () => {
		// Claude Code's own loader adds such a result only behind a feature
		// flag, so whether the fork's conversation holds it is not known.
		writeOldTranscript(claudeDir, { parallel: true, tiedResult: true });
		setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });

		const result = await syncSharedSession([...piPriors({ parallel: true }), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });

		assert.equal(result.sync.forked, 5, "the prefix ends after the failed read, before the batch");
		const records = sessionRecords(result.sessionId);
		assert.ok(!records.some((record) => record.forkedFrom && record.message?.content?.[0]?.tool_use_id === "toolu_fixture_4"), "Claude Code's off-chain result is not carried");
	});

	for (const under of ["call", "result"]) {
		it(`ends the prefix before a turn whose steer Claude Code wrote off the main chain, beneath its ${under === "call" ? "last call" : "off-chain result"}`, async () => {
			// Claude Code's loader adds that queued_command back and renders it as
			// the user message; Pi holds the steer as a user message after the
			// turn's results, which the import writes.
			const steer = "steer sent while both calls ran";
			writeOldTranscript(claudeDir, { parallel: true, steer: { text: steer, under } });
			setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });

			const result = await syncSharedSession([...piPriors({ parallel: true, steer }), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });

			assert.equal(result.sync.forked, 5, "the prefix ends after the failed read, before the batch");
			const records = sessionRecords(result.sessionId);
			assert.equal(records.filter((record) => record.forkedFrom && JSON.stringify(record).includes(steer)).length, 0, "no forked record carries the steer");
			const withSteer = records.filter((record) => JSON.stringify(record).includes(steer));
			assert.equal(withSteer.length, 1, "the steer is in the file once");
			assert.equal(withSteer[0].type, "user", "as Pi's imported user message");
			assert.equal(withSteer[0].forkedFrom, undefined);
			const chain = mainChain(records);
			const batch = chain.findIndex((record) => record.message?.content?.some?.((block) => block.id === "toolu_fixture_4"));
			assert.equal(chain[batch].forkedFrom, undefined, "the batch is Pi's");
			assert.ok(chain[batch - 1].forkedFrom, "the record before it is Claude Code's own");
		});
	}

	it("forks past a turn whose steer Claude Code delivered on the main chain, carrying it once as Claude Code's record", async () => {
		const steer = "steer sent while both calls ran";
		const old = writeOldTranscript(claudeDir, { parallel: true, steer: { text: steer, under: "chain" } });
		setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });

		const result = await syncSharedSession([...piPriors({ parallel: true, steer }), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });

		assert.equal(result.sync.forked, 11, "the queued_command is the user message Pi holds after the batch");
		const records = sessionRecords(result.sessionId);
		const withSteer = records.filter((record) => JSON.stringify(record).includes(steer));
		assert.deepEqual(withSteer.map((record) => record.attachment?.type), ["queued_command"], "the steer is in the file once, as Claude Code's record");
		const kept = nativeThrough(old.records, old.coveredEnd);
		assert.deepEqual(mainChain(records).slice(0, kept.length).map(rendered), kept.map(rendered));
	});

	for (const [what, sent] of [
		["as its pieces", [{ type: "text", text: "steer brief" }, { type: "text", text: "steer task" }]],
		["glued into one string, as a bridge before 2026-11-10 sent it", "steer brief\nsteer task"],
	]) {
		it(`forks past a turn whose steer came in pieces and Claude Code delivered ${what}`, async () => {
			const old = writeOldTranscript(claudeDir, { parallel: true, steer: { text: sent, under: "chain" } });
			setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });
			const steer = [{ type: "text", text: "steer brief" }, { type: "text", text: "steer task" }];

			const result = await syncSharedSession([...piPriors({ parallel: true, steer }), user("next")], cwd, TOOL_NAMES, MODEL_ID, undefined, { customToolNameToPi: PI_TOOL_NAMES });

			assert.equal(result.sync.forked, 11, "the queued_command is the user message Pi holds after the batch");
			const records = sessionRecords(result.sessionId);
			assert.deepEqual(records.filter((record) => JSON.stringify(record).includes("steer task")).map((record) => record.attachment?.type), ["queued_command"], "the steer is in the file once, as Claude Code's record");
			const kept = nativeThrough(old.records, old.coveredEnd);
			assert.deepEqual(mainChain(records).slice(0, kept.length).map(rendered), kept.map(rendered));
		});
	}

	it("ends the prefix before a steer on the main chain that matches none of Pi's user messages", async () => {
		const steer = "steer Pi does not hold";
		writeOldTranscript(claudeDir, { parallel: true, steer: { text: steer, under: "chain" } });
		setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });

		const result = await syncSharedSession([...piPriors({ parallel: true }), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });

		assert.equal(result.sync.forked, 8, "the prefix ends after the batch, before the steer");
		const records = sessionRecords(result.sessionId);
		assert.ok(!JSON.stringify(records).includes(steer), "the unmatched steer is not carried");
	});

	it("leaves a reply with cut-off thinking to the import's note once /tree makes it the latest", async () => {
		const claude = (content) => ({ role: "assistant", provider: "pi-claude", api: "anthropic", model: MODEL_ID, stopReason: "stop", content, timestamp: 0 });
		const cutOff = claude([{ type: "thinking", thinking: "Partial", thinkingSignature: "" }, { type: "text", text: "First answer." }]);
		// A rebuild imports the reply without its cut-off thinking while a later reply follows it.
		const imported = await syncSharedSession([user("one"), cutOff, user("two"), claude([{ type: "text", text: "Second answer." }]), user("three")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });
		assert.deepEqual(mainChain(sessionRecords(imported.sessionId)).map(shape).slice(0, 2), [["user", "one"], ["assistant", ["text"]]]);
		// /tree back to that reply: it is now the latest one Pi holds.
		setSharedSession({ sessionId: imported.sessionId, cursor: 4, cwd, needsRebuild: true, rebuildReason: "history-rewritten" });

		const result = await syncSharedSession([user("one"), cutOff, user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });

		assert.equal(result.sync.forked, 1, "only the prompt before the reply is copied");
		const chain = mainChain(sessionRecords(result.sessionId));
		assert.equal(chain.some((record) => record.type === "assistant" && record.isVirtual !== true), false, "the cut-off reply is not replayed");
		assert.match(JSON.stringify(chain.at(-2).message.content), /could not be replayed as-is/);
	});

	it("imports all of Pi's history when the transcript shares no prefix with it or is gone", async () => {
		const fullImport = (records) => {
			assert.ok(records.every((record) => (record.type === "user" || record.type === "assistant") && record.forkedFrom === undefined), "nothing of Claude Code's transcript is kept");
			assert.deepEqual(records.map(shape).map(([type]) => type), ["user", "assistant", "user", "assistant", "user", "assistant", "user", "assistant", "user", "assistant"]);
		};
		writeOldTranscript();
		setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });
		const unrelated = await syncSharedSession([...piPriors({ prompt1: "Run echo two." }), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });
		fullImport(sessionRecords(unrelated.sessionId));
		assert.equal(unrelated.sync.forked, undefined);

		setSharedSession({ sessionId: "99999999-2222-4333-8444-555555555555", cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });
		const missing = await syncSharedSession([...piPriors(), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });
		fullImport(sessionRecords(missing.sessionId));
	});

	it("without an abort, replaces the old transcript with the fork and deletes it only once the fork is written", async () => {
		const old = writeOldTranscript();
		setSharedSession({ sessionId: OLD, cursor: 3, cwd, needsRebuild: true, rebuildReason: "history-rewritten" });
		const forks = gateForks();

		const pending = syncSharedSession([...piPriors(), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });
		assert.equal(forks.started(), true, "the rebuild forks the old transcript");
		assert.equal(readFileSync(old.path, "utf8"), old.text, "the old transcript is intact while the fork runs");
		assert.deepEqual(readdirSync(getProjectDir(cwd, claudeDir)), [`${OLD}.jsonl`]);
		forks.release();
		const result = await pending;

		assert.notEqual(result.sessionId, OLD, "a fork has its own id");
		assert.equal(existsSync(old.path), false, "the old transcript is gone");
		assert.deepEqual(readdirSync(getProjectDir(cwd, claudeDir)), [`${result.sessionId}.jsonl`]);
		const kept = nativeThrough(old.records, old.coveredEnd);
		assert.deepEqual(mainChain(sessionRecords(result.sessionId)).slice(0, kept.length).map(rendered), kept.map(rendered));
	});

	it("imports all of Pi's history when the fork fails", async () => {
		writeOldTranscript();
		setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });
		__testSetForkSession(async () => { throw new Error("fork refused"); });

		const result = await syncSharedSession([...piPriors(), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });

		assert.equal(result.sync.forked, undefined);
		const records = sessionRecords(result.sessionId);
		assert.ok(records.every((record) => record.forkedFrom === undefined && record.type !== "attachment"));
		assert.equal(records.length, 10);
		assert.equal(getSharedSession().sessionId, result.sessionId);
	});

	it("ends the prefix before a record off the main chain that Claude Code would stitch into the conversation", async () => {
		// A text chunk of the first assistant message, written as a sibling
		// record: Claude Code's loader adds it back to that message, and Pi's
		// copy of the message has no such text.
		const old = writeOldTranscript(claudeDir, { offChainText: "text Pi no longer has" });
		setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });

		const result = await syncSharedSession([...piPriors(), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });

		assert.equal(result.sync.forked, 1, "only the first prompt, which ends before the off-chain record");
		const records = sessionRecords(result.sessionId);
		assert.ok(!JSON.stringify(records).includes("text Pi no longer has"), "the unverified chunk is not carried");
		const kept = nativeThrough(old.records, old.firstPromptEnd);
		assert.deepEqual(mainChain(records).slice(0, kept.length).map(rendered), kept.map(rendered));
	});

	it("removes the new session file when writing it fails, and leaves the record and the old file as they were", async () => {
		const old = writeOldTranscript();
		const record = { sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true };
		setSharedSession(record);
		// The disk fills up partway through the new transcript.
		const original = { openSync: fs.openSync, writeFileSync: fs.writeFileSync };
		const newFiles = new Set();
		fs.openSync = function (path, flags, ...rest) {
			const fd = original.openSync.call(this, path, flags, ...rest);
			if (flags === "wx" && String(path).endsWith(".jsonl")) newFiles.add(fd);
			return fd;
		};
		fs.writeFileSync = function (target, data, options) {
			const created = typeof target === "number" ? newFiles.has(target) : String(target).endsWith(".jsonl") && options?.flag === "wx";
			if (!created) return original.writeFileSync.call(this, target, data, options);
			original.writeFileSync.call(this, target, String(data).slice(0, 73), typeof target === "number" ? undefined : { flag: "wx" });
			throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
		};
		syncBuiltinESMExports();
		try {
			await assert.rejects(
				Promise.resolve(syncSharedSession([...piPriors(), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES })),
				{ code: "ENOSPC" },
			);
		} finally {
			Object.assign(fs, original);
			syncBuiltinESMExports();
		}

		assert.deepEqual(readdirSync(getProjectDir(cwd, claudeDir)), [`${OLD}.jsonl`], "no partial transcript is left");
		assert.equal(readFileSync(old.path, "utf8"), old.text);
		assert.deepEqual(getSharedSession(), record);
	});

	it("never removes a file that already has the fork's id", async () => {
		writeOldTranscript();
		setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });
		let existing;
		__testSetForkSession(async (...args) => {
			const forked = await forkSession(...args);
			existing = getSessionPath(forked.sessionId, cwd, claudeDir);
			writeFileSync(existing, "not ours\n");
			return forked;
		});

		await assert.rejects(
			Promise.resolve(syncSharedSession([...piPriors(), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES })),
			{ code: "EEXIST" },
		);

		assert.equal(readFileSync(existing, "utf8"), "not ours\n");
	});
});

// A fork's Pi session starts with its parent's history and markers, and the
// parent's Claude Code may still write the transcript they name.
describe("a forked Pi session", () => {
	/** The parent's marker, as the bridge saves it after a reply. */
	async function parentMarkers(messages) {
		const entries = [];
		setExtensionApi({ appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }) });
		setSharedSession({ sessionId: OLD, cursor: messages.length, cwd });
		schedulePersistSharedSession({ sessionManager: { buildSessionContext: () => ({ messages }), getSessionId: () => "pi-parent" } });
		await new Promise((resolve) => setTimeout(resolve, 10));
		setExtensionApi(undefined);
		setSharedSession(null);
		return entries;
	}
	const startChild = (entries, messages, childCwd) => restoreSharedSessionFromPi({
		cwd: childCwd,
		sessionManager: { getEntries: () => entries, getSessionId: () => "pi-child", getCwd: () => childCwd, buildSessionContext: () => ({ messages }) },
	});

	it("copies its parent's transcript from the parent's cwd into a session of its own", async () => {
		const old = writeOldTranscript();
		const childCwd = join(root, "worktree");
		mkdirSync(childCwd);
		startChild(await parentMarkers(piPriors()), piPriors(), childCwd);

		const result = await syncSharedSession([...piPriors(), user("child task")], childCwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });
		await __testRetirementsSettled();
		assert.equal(result.sync.forked, 7);
		assert.notEqual(result.sessionId, OLD);
		assert.ok(existsSync(getSessionPath(result.sessionId, childCwd, claudeDir)), "the child's session is under its own cwd");
		assert.equal(readFileSync(old.path, "utf8"), old.text, "the parent's transcript is untouched");
	});

	it("never removes its parent's transcript, whether it copies from it or imports Pi's history", async () => {
		const old = writeOldTranscript();
		startChild(await parentMarkers(piPriors()), piPriors(), cwd);
		const copied = await syncSharedSession([...piPriors(), user("child task")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });
		await __testRetirementsSettled();
		assert.equal(copied.sync.forked, 7);
		assert.equal(readFileSync(old.path, "utf8"), old.text);

		const other = piPriors({ prompt1: "Run echo two." });
		startChild(await parentMarkers(other), other, cwd);
		const imported = await syncSharedSession([...other, user("child task")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });
		await __testRetirementsSettled();
		assert.equal(imported.sync.forked, undefined, "nothing to copy: the history differs");
		assert.equal(readFileSync(old.path, "utf8"), old.text);
	});

	// Saved as the child's own, a restart would resume the parent's transcript.
	it("saves no marker for its parent's record before a rebuild replaces it", async () => {
		writeOldTranscript();
		startChild(await parentMarkers(piPriors()), piPriors(), cwd);
		const saved = [];
		setExtensionApi({ appendEntry: (customType, data) => saved.push(data) });
		schedulePersistSharedSession({ sessionManager: { buildSessionContext: () => ({ messages: piPriors() }), getSessionId: () => "pi-child" } });
		await new Promise((resolve) => setTimeout(resolve, 10));
		setExtensionApi(undefined);
		assert.equal(getSharedSession().sessionId, OLD);
		assert.deepEqual(saved, []);
	});

	it("copies past the parent's record that its Claude Code is still writing", async () => {
		const old = writeOldTranscript();
		appendFileSync(old.path, '{"parentUuid":null,"type":"assist');
		startChild(await parentMarkers(piPriors()), piPriors(), cwd);

		const result = await syncSharedSession([...piPriors(), user("child task")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });
		assert.equal(result.sync.forked, 7);
	});
});

// A copy of a Pi session file (a replay, a backup opened in Pi) carries the
// original's id and markers; the original's Claude Code transcript is not its.
describe("a copied Pi session file", () => {
	async function markersIn(file, messages) {
		const entries = [];
		setExtensionApi({ appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }) });
		setSharedSession({ sessionId: OLD, cursor: messages.length, cwd, transcriptLeaf: "leaf-uuid" });
		schedulePersistSharedSession({ sessionManager: { buildSessionContext: () => ({ messages }), getSessionId: () => "pi-A", getSessionFile: () => file } });
		await new Promise((resolve) => setTimeout(resolve, 10));
		setExtensionApi(undefined);
		setSharedSession(null);
		return entries;
	}
	const openFile = (entries, messages, file) => restoreSharedSessionFromPi({
		cwd,
		sessionManager: { getEntries: () => entries, getSessionId: () => "pi-A", getCwd: () => cwd, getSessionFile: () => file, buildSessionContext: () => ({ messages }) },
	});

	it("copies the original's transcript into a session of its own and never writes or removes the original", async () => {
		const old = writeOldTranscript();
		openFile(await markersIn(join(root, "original.jsonl"), piPriors()), piPriors(), join(root, "copy.jsonl"));

		const result = await syncSharedSession([...piPriors(), user("replayed prompt")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });
		await __testRetirementsSettled();
		assert.equal(result.sync.forked, 7);
		assert.notEqual(result.sessionId, OLD);
		assert.equal(readFileSync(old.path, "utf8"), old.text, "the original's transcript is untouched");
	});

	it("still resumes the transcript when the same file is opened again", async () => {
		writeOldTranscript();
		const file = join(root, "original.jsonl");
		openFile(await markersIn(file, piPriors()), piPriors(), file);
		assert.equal(getSharedSession().sessionId, OLD);
		assert.equal(getSharedSession().inherited, undefined);
		assert.equal(getSharedSession().transcriptLeaf, "leaf-uuid", "the leaf travels with the marker");
	});
});

// Something other than the record's own queries (a second Pi on the same
// session file, `claude --resume`) can add turns to its transcript.
describe("a transcript written after the record's last query", () => {
	const lastReply = (records) => records.filter((record) => record.type === "assistant").at(-1).uuid;
	const reuse = (leaf) => {
		setSharedSession({ sessionId: OLD, cursor: piPriors().length, cwd, transcriptLeaf: leaf });
		return syncSharedSession([...piPriors(), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });
	};
	const line = (record) => `${JSON.stringify({ parentUuid: null, isSidechain: false, sessionId: OLD, cwd, timestamp: "2026-01-02T00:00:00.000Z", ...record })}\n`;

	it("resumes it when only Claude Code's own records follow its last reply", async () => {
		const old = writeOldTranscript();
		appendFileSync(old.path, line({ type: "system", subtype: "turn_duration", uuid: "00000000-0000-4000-8000-0000000000e1" }));
		const result = await reuse(lastReply(old.records));
		assert.equal(result.sync.path, "reuse");
		assert.equal(result.sessionId, OLD);
	});

	it("copies Pi's part into a session of its own and leaves the file when another writer prompted it", async () => {
		const old = writeOldTranscript();
		const tip = old.records.filter((record) => ["user", "assistant", "attachment", "system"].includes(record.type)).at(-1).uuid;
		appendFileSync(old.path, line({ type: "user", parentUuid: tip, uuid: "00000000-0000-4000-8000-0000000000e2", message: { role: "user", content: [{ type: "text", text: "a replayed prompt" }] } }));
		appendFileSync(old.path, line({ type: "assistant", parentUuid: "00000000-0000-4000-8000-0000000000e2", uuid: "00000000-0000-4000-8000-0000000000e3", message: { id: "msg_other", role: "assistant", model: "claude-haiku-4-5-20251001", content: [{ type: "text", text: "a replayed reply" }] } }));
		const before = readFileSync(old.path, "utf8");

		const result = await reuse(lastReply(old.records));
		await __testRetirementsSettled();
		assert.equal(result.sync.path, "rebuild");
		assert.notEqual(result.sessionId, OLD);
		assert.equal(result.sync.forked, 7, "the part Pi's history shares is copied");
		assert.equal(readFileSync(old.path, "utf8"), before, "the other writer's transcript is untouched");
	});

	it("resumes it when Claude Code's interruption note is the whole of a record after the leaf, and not when the user's text follows the note", async () => {
		const note = (text, n) => line({ type: "user", uuid: `00000000-0000-4000-8000-0000000000f${n}`, message: { role: "user", content: [{ type: "text", text }] } });
		let old = writeOldTranscript();
		appendFileSync(old.path, note("[Request interrupted by user]", 1));
		assert.equal((await reuse(lastReply(old.records))).sync.path, "reuse");

		old = writeOldTranscript();
		appendFileSync(old.path, note("[Request interrupted by user]\n\nnow do the other thing", 2));
		assert.equal((await reuse(lastReply(old.records))).sync.path, "rebuild");
	});

	it("checks nothing while the leaf is a record Claude Code is still writing", async () => {
		const old = writeOldTranscript();
		// The fixture's last chain record, cut off before its newline.
		const records = old.records.filter((record) => record.type !== "last-prompt" && record.type !== "mode");
		writeFileSync(old.path, records.map((record) => JSON.stringify(record)).join("\n"));
		assert.equal((await reuse(records.at(-1).uuid)).sync.path, "reuse");
	});

	it("records where the query's last reply left the transcript, and nothing for a query that relayed none", async () => {
		const system = { role: "system", content: "Pi instructions", toolsAdded: [BASH_TOOL], timestamp: 0 };
		const replies = [[{ type: "assistant", uuid: "leaf-of-turn-1", session_id: "S1", message: { id: "msg_1", role: "assistant", model: MODEL_ID, content: [{ type: "text", text: "one" }] } }], []];
		__testSetSdkQueryFactory(() => {
			const messages = replies.shift();
			return fakeQuery(async function* () {
				yield { type: "system", subtype: "init", session_id: "S1" };
				yield* messages;
				yield { type: "result", subtype: "success", result: "ok" };
			});
		});
		await collect(streamClaudeAgentSdk(MODEL, { messages: [system, user("first")] }, { cwd }));
		assert.equal(getSharedSession().transcriptLeaf, "leaf-of-turn-1");
		await collect(streamClaudeAgentSdk(MODEL, { messages: [system, user("first"), user("second")] }, { cwd }));
		assert.equal(getSharedSession().transcriptLeaf, undefined);
	});
});

describe("the transcript a rotated rebuild replaced", () => {
	for (const [path, fork] of [["forked", true], ["fully imported", false]]) {
		it(`is deleted once its writer had time to exit (${path} rebuild)`, async () => {
			const old = writeOldTranscript();
			setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "idle-timeout", forceRotate: true });

			const result = await syncSharedSession([...piPriors(), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES, fork });
			assert.equal(Boolean(result.sync.forked), fork);
			assert.equal(existsSync(old.path), true, "its writer may still be running");
			await __testRetirementsSettled();

			assert.equal(existsSync(old.path), false);
			assert.equal(existsSync(getSessionPath(result.sessionId, cwd, claudeDir)), true, "the session that replaced it stays");
		});
	}

	it("is kept while a query of its lane still runs", async () => {
		const old = writeOldTranscript();
		setSharedSession({ sessionId: OLD, cursor: 5, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true });
		const queryClosed = noteQueryRunning();

		await syncSharedSession([...piPriors(), user("next")], cwd, TOOL_NAMES, MODEL_ID, { customToolNameToPi: PI_TOOL_NAMES });
		const retired = __testRetirementsSettled();
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(existsSync(old.path), true, "the query's child may still write it");

		queryClosed();
		await retired;
		assert.equal(existsSync(old.path), false);
	});
});

describe("a request waiting for its forked rebuild", () => {
	const system = { role: "system", content: "Pi instructions", toolsAdded: [BASH_TOOL, READ_TOOL], timestamp: 0 };
	const answeringQuery = (session) => fakeQuery(async function* () {
		yield { type: "system", subtype: "init", session_id: session };
		yield { type: "result", subtype: "success", result: "ok" };
	});
	let calls;
	beforeEach(() => {
		calls = [];
		__testSetSdkQueryFactory(({ prompt, options }) => {
			calls.push({ prompt, options });
			return answeringQuery(options.resume);
		});
	});

	it("starts its query on the forked session once the fork settles, its lane in use meanwhile", async () => {
		writeOldTranscript();
		__testSetBridgeIntegrityState({ sharedSession: { sessionId: OLD, cursor: 6, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true }, ui: { notify() {} } });
		const forks = gateForks();

		const stream = streamClaudeAgentSdk(MODEL, { messages: [system, ...piPriors(), user("next")] }, { cwd });
		assert.equal(forks.started(), true, "the rebuild forks the old transcript");
		assert.equal(laneInUse(undefined), true, "the lane is in use while the fork runs");
		assert.equal(calls.length, 0);
		forks.release();
		const events = await collect(stream);

		assert.equal(events.at(-1).type, "done");
		assert.equal(calls.length, 1);
		const forkedId = calls[0].options.resume;
		assert.notEqual(forkedId, OLD);
		assert.ok(sessionRecords(forkedId).some((record) => record.type === "attachment"), "it resumes the forked transcript");
	});

	// A fork that compacted before its first turn starts clean, and a query
	// that fails before Claude Code names a session falls back to the record's id.
	it("keeps a record of the session a fork came from when its first query fails unnamed", async () => {
		const inherited = { sessionId: OLD, cursor: 9, cwd, needsRebuild: true, rebuildReason: "inherited", inherited: true };
		__testSetBridgeIntegrityState({ sharedSession: inherited, ui: { notify() {} } });
		__testSetSdkQueryFactory(() => fakeQuery(async function* () { yield { type: "result", subtype: "error_during_execution", errors: ["API Error: 500 internal server error"] }; }));

		const events = await collect(streamClaudeAgentSdk(MODEL, { messages: [system, user("child task")] }, { cwd }));

		assert.equal(events.at(-1).type, "error");
		assert.deepEqual(__testGetBridgeIntegrityState().sharedSession, inherited);
	});

	it("cancelled meanwhile, starts no query, writes nothing, and marks the record as an abort does", async () => {
		const old = writeOldTranscript();
		__testSetBridgeIntegrityState({ sharedSession: { sessionId: OLD, cursor: 4, cwd, needsRebuild: true, rebuildReason: "history-rewritten" }, ui: { notify() {} } });
		const forks = gateForks();
		const abort = new AbortController();

		const stream = streamClaudeAgentSdk(MODEL, { messages: [system, ...piPriors(), user("next")] }, { cwd, signal: abort.signal });
		assert.equal(forks.started(), true, "the rebuild forks the old transcript");
		abort.abort();
		forks.release();
		const events = await collect(stream);

		assert.equal(events.at(-1).type, "error");
		assert.equal(events.at(-1).reason, "aborted");
		assert.equal(calls.length, 0, "no query starts");
		assert.equal(laneInUse(undefined), false);
		assert.deepEqual(readdirSync(getProjectDir(cwd, claudeDir)), [`${OLD}.jsonl`]);
		assert.equal(readFileSync(old.path, "utf8"), old.text);
		const record = __testGetBridgeIntegrityState().sharedSession;
		assert.equal(record.sessionId, OLD);
		assert.equal(record.needsRebuild, true);
		assert.equal(record.forceRotate, true, "the next rebuild rotates, as after an abort");
	});

	it("whose record changed meanwhile, drops the fork and syncs again against the new record", async () => {
		writeOldTranscript();
		__testSetBridgeIntegrityState({ sharedSession: { sessionId: OLD, cursor: 4, cwd, needsRebuild: true, rebuildReason: "history-rewritten" }, ui: { notify() {} } });
		const forks = gateForks();

		const stream = streamClaudeAgentSdk(MODEL, { messages: [system, ...piPriors(), user("next")] }, { cwd });
		assert.equal(forks.started(), true, "the rebuild forks the old transcript");
		// A late mark replaces the record while the SDK runs.
		setSharedSession({ ...getSharedSession(), rebuildReason: "steering-failed" });
		forks.release();
		const events = await collect(stream);

		assert.equal(events.at(-1).type, "done");
		assert.equal(calls.length, 1);
		assert.equal(calls[0].options.resume, OLD, "the new plan imports in place, as a rebuild without a fork does");
		assert.deepEqual(readdirSync(getProjectDir(cwd, claudeDir)), [`${OLD}.jsonl`], "the dropped fork left no file");
		assert.ok(sessionRecords(OLD).every((record) => record.forkedFrom === undefined && record.type !== "attachment"));
	});

	it("whose lane a session shutdown ends after the fork was written, starts no query and ends the request", async () => {
		const old = writeOldTranscript();
		__testSetBridgeIntegrityState({ sharedSession: { sessionId: OLD, cursor: 6, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true }, ui: { notify() {} } });
		// The shutdown lands once the forked session is on disk: after the
		// sync's own cancellation check, before the request's continuation.
		let shutDown;
		const shutdown = new Promise((resolve) => { shutDown = resolve; });
		__testSetForkSession(async (...args) => {
			const forked = await forkSession(...args);
			const path = getSessionPath(forked.sessionId, cwd, claudeDir);
			const poll = (tries) => {
				if (!existsSync(path) && tries > 0) return queueMicrotask(() => poll(tries - 1));
				// What session_shutdown does to the lane (index.ts).
				deleteSharedSessionLane(undefined);
				deleteQueryLane(undefined);
				shutDown(existsSync(path));
			};
			queueMicrotask(() => poll(1000));
			return forked;
		});

		const stream = streamClaudeAgentSdk(MODEL, { messages: [system, ...piPriors(), user("next")] }, { cwd });
		assert.equal(await shutdown, true, "the shutdown came after the fork was written");
		assert.equal(calls.length, 0, "no query starts in the ended lane");
		const events = await collect(stream);

		assert.equal(events.at(-1).type, "error", "the request ends");
		assert.equal(laneInUse(undefined), false);
		assert.equal(__testGetBridgeIntegrityState().sharedSession, null, "the ended lane gets no record back");
		await __testRetirementsSettled();
		assert.equal(existsSync(old.path), false, "the fork replaced the old transcript, so it goes once its writer has exited");
	});

	it("routes another fresh request on the same lane to a lane of its own while the fork runs", async () => {
		const lane = "shared-key";
		writeOldTranscript();
		runInRequestLane(lane, () => setSharedSession({ sessionId: OLD, cursor: 6, cwd, needsRebuild: true, rebuildReason: "abort", forceRotate: true }));
		const forks = gateForks();
		try {
			const first = streamClaudeAgentSdk(MODEL, { messages: [system, ...piPriors(), user("next")] }, { cwd, sessionId: lane });
			assert.equal(forks.started(), true, "the rebuild forks the old transcript");

			const second = streamClaudeAgentSdk(MODEL, { messages: [system, user("unrelated second request")] }, { cwd, sessionId: lane });
			assert.equal(__testForkLaneCount(), 1, "the second request runs in a fork lane");
			assert.equal((await collect(second)).at(-1).type, "done");
			forks.release();
			const events = await collect(first);

			assert.equal(events.at(-1).type, "done");
			assert.deepEqual(calls.map((call) => call.prompt), ["unrelated second request", "next"]);
			assert.notEqual(calls[1].options.resume, OLD);
			assert.equal(runInRequestLane(lane, () => getSharedSession()).sessionId, calls[1].options.resume, "the lane's record is the first request's fork");
		} finally {
			deleteQueryLane(lane);
			deleteSharedSessionLane(lane);
		}
	});

	it("copies a fork request's prefix from its session's first query while that query runs", async () => {
		const lane = "first-query-lane";
		let release;
		const released = new Promise((resolve) => { release = resolve; });
		const forked = [];
		__testSetSdkQueryFactory(({ prompt, options }) => {
			calls.push({ prompt, options });
			if (calls.length === 1) {
				// The first query's Claude Code has written its transcript and still runs.
				const path = getSessionPath(options.sessionId, cwd, claudeDir);
				mkdirSync(dirname(path), { recursive: true });
				writeFileSync(path, nativeTranscript(options.sessionId, cwd).records.map((record) => JSON.stringify(record)).join("\n") + "\n");
				return fakeQuery(async function* () {
					yield { type: "system", subtype: "init", session_id: options.sessionId };
					await released;
					yield { type: "result", subtype: "success", result: "ok" };
				});
			}
			forked.push(sessionRecords(options.resume));
			return answeringQuery(options.resume);
		});
		try {
			const first = streamClaudeAgentSdk(MODEL, { messages: [system, user("Run echo one, then reply DONE.")] }, { cwd, sessionId: lane });
			await new Promise((resolve) => setTimeout(resolve, 0));
			assert.equal(runInRequestLane(lane, () => getSharedSession()), null, "the lane has no record while its first query runs");

			const fork = await collect(streamClaudeAgentSdk(MODEL, { messages: [system, ...piPriors(), user("summarize")] }, { cwd, sessionId: lane, cacheRetention: "none", headers: { "x-claude-bridge-fork": "1" } }));

			assert.equal(fork.at(-1).type, "done");
			assert.equal(calls.length, 2);
			assert.notEqual(calls[1].options.resume, calls[0].options.sessionId, "the fork runs in a session of its own");
			assert.ok(forked[0].some((record) => record.type === "attachment"), "the fork's session starts with Claude Code's records, which no import writes");
			release();
			await collect(first);
		} finally {
			release();
			deleteQueryLane(lane);
			deleteSharedSessionLane(lane);
		}
	});
});
