/**
 * A request carrying the fork header runs beside its Pi session's
 * conversation: in a fork lane of its own, from an inherited copy of the
 * session's record, so the session's record stays as it was and its Claude
 * Code session is never resumed. It takes the session's system prompt even
 * though it also carries the one-shot marker (cacheRetention "none") that keeps
 * it apart from the session on a bridge without fork requests. The lane is
 * released when the request settles. A request without the header is the
 * session's own turn, as before.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { streamClaudeAgentSdk } from "../src/index.ts";
import { __testGetBridgeIntegrityState, __testSetBridgeIntegrityState } from "../src/bridge-state.ts";
import { notePiSessionEnded, notePiSessionStarted } from "../src/pi-sessions.ts";
import { __testForkLaneCount } from "../src/query-state.ts";
import { runInRequestLane } from "../src/request-lane.ts";
import { __testSetSdkQueryFactory } from "../src/sdk-query.ts";
import { collect, fakeQuery, useStreamTestEnv } from "./lib/stream-harness.mjs";
import { model } from "./lib/model.mjs";

const SESSION = "live-pi-session";
// The header extensions send; a public contract, so the test names it literally.
const FORK_REQUEST_HEADER = "x-claude-bridge-fork";
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const env = useStreamTestEnv("bridge-fork-request-");
let claudeDir;

beforeEach(() => {
	claudeDir = mkdtempSync(join(tmpdir(), "bridge-fork-request-claude-"));
	process.env.CLAUDE_CONFIG_DIR = claudeDir;
	// A replacement prompt tells the session's system prompt from a one-shot's, which keeps Pi's text.
	writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "claude-bridge.json"), JSON.stringify({ systemPrompt: { replacement: "You are Claude Code, Anthropic's official CLI for Claude." } }));
	notePiSessionStarted(SESSION, env.dir);
});

afterEach(() => {
	notePiSessionEnded(SESSION);
	delete process.env.CLAUDE_CONFIG_DIR;
	rmSync(join(process.env.PI_CODING_AGENT_DIR, "claude-bridge.json"), { force: true });
	rmSync(claudeDir, { recursive: true, force: true });
});

const context = () => ({
	messages: [
		{ role: "system", content: "test system prompt", timestamp: 0 },
		{ role: "user", content: "fix the bug", timestamp: 1 },
		{ role: "assistant", content: [{ type: "text", text: "fixed" }], api: model.api, provider: model.provider, model: model.id, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 2 },
		{ role: "user", content: "summarize the conversation above", timestamp: 3 },
	],
});

/** Answers every query with `text`, and records each query's options. */
function answerWith(text, queries) {
	__testSetSdkQueryFactory(({ options }) => {
		queries.push(options);
		return fakeQuery(async function* () {
			yield { type: "system", subtype: "init", session_id: options.sessionId ?? options.resume ?? "new-session" };
			yield { type: "stream_event", event: { type: "message_start", message: { model: model.id, usage: { input_tokens: 1, cache_read_input_tokens: 900, cache_creation_input_tokens: 20, cache_creation: { ephemeral_1h_input_tokens: 20 } } } } };
			yield { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } };
			yield { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } };
			yield { type: "result", subtype: "success", result: text };
		});
	});
}

describe("fork request", () => {
	it("runs from an inherited copy of the session's record with its system prompt and leaves the record alone", async () => {
		const record = { sessionId: "live-claude-session", cursor: 3, cwd: env.dir };
		runInRequestLane(SESSION, () => __testSetBridgeIntegrityState({ sharedSession: { ...record } }));
		const queries = [];
		answerWith("summary", queries);

		const events = await collect(streamClaudeAgentSdk(model, context(), { sessionId: SESSION, cacheRetention: "none", headers: { [FORK_REQUEST_HEADER]: "1" } }));

		const done = events.find((event) => event.type === "done");
		assert.ok(done, "the request completes");
		assert.equal(done.message.usage.cacheWrite1h, 20, "the 1-hour share of the cache write reaches Pi");
		assert.equal(queries.length, 1);
		assert.notEqual(queries[0].resume, "live-claude-session", "the session's Claude Code conversation is never resumed");
		assert.ok(queries[0].resume, "the query resumes the fork's own session");
		assert.match(queries[0].systemPrompt.prompt, /^You are Claude Code/, "the fork sends the session's system prompt");
		assert.deepEqual(runInRequestLane(SESSION, () => __testGetBridgeIntegrityState().sharedSession), record, "the session's record is unchanged");
		// The lane is released once the query's teardown has run, after the stream ended.
		await tick(20);
		assert.equal(__testForkLaneCount(), 0, "the fork lane is released");
		const transcripts = readdirSync(claudeDir, { recursive: true }).filter((file) => String(file).endsWith(".jsonl"));
		assert.deepEqual(transcripts, [], "the fork's Claude session is deleted with its lane");
	});

	it("sends the system prompt its session's last query sent, not one rendered from its own system messages", async () => {
		const record = { sessionId: "live-claude-session", cursor: 3, cwd: env.dir };
		runInRequestLane(SESSION, () => __testSetBridgeIntegrityState({ sharedSession: { ...record } }));
		const queries = [];
		answerWith("reply", queries);
		// The session's turn carries the prompt a before_agent_start handler
		// projected; the fork request carries Pi's system message as stored.
		const projected = context();
		projected.messages[0] = { ...projected.messages[0], content: "test system prompt\n\nA line a before_agent_start handler appended." };
		await collect(streamClaudeAgentSdk(model, projected, { sessionId: SESSION }));

		await collect(streamClaudeAgentSdk(model, context(), { sessionId: SESSION, cacheRetention: "none", headers: { [FORK_REQUEST_HEADER]: "1" } }));

		assert.equal(queries.length, 2);
		assert.match(queries[0].systemPrompt.prompt, /A line a before_agent_start handler appended\./);
		assert.equal(queries[1].systemPrompt.prompt, queries[0].systemPrompt.prompt, "the fork sends the prompt Claude's cache of the conversation starts with");
	});

	it("is the session's own turn without the header", async () => {
		const record = { sessionId: "live-claude-session", cursor: 3, cwd: env.dir };
		runInRequestLane(SESSION, () => __testSetBridgeIntegrityState({ sharedSession: { ...record } }));
		const queries = [];
		answerWith("reply", queries);

		await collect(streamClaudeAgentSdk(model, context(), { sessionId: SESSION }));

		assert.equal(queries[0].resume, "live-claude-session", "the session resumes its own conversation");
		assert.match(queries[0].systemPrompt.prompt, /^You are Claude Code/);
		assert.equal(__testForkLaneCount(), 0);
	});
});
