// A Pi session Pi keeps no file for (`pi --no-session`, as print-mode
// one-shots run) leaves no marker to resume its Claude sessions once it ends,
// so the bridge deletes them at its session_shutdown, which Pi awaits before
// it exits, once the queries and Claude Code children that could write them
// are gone. A /reload or an in-memory /fork goes on in the same
// SessionManager, so the sessions wait for that manager's last shutdown.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createSession, getSessionPath } from "cc-session-io";

import claudeBridge, { streamClaudeAgentSdk } from "../src/index.ts";
import { __testSetBridgeIntegrityState, getSharedSession, setExtensionApi, setSharedSession } from "../src/bridge-state.ts";
import { spawnClaudeCodeWithDiagnostics } from "../src/claude-executable.ts";
import { resetStack } from "../src/query-state.ts";
import { currentRequestLaneId, runInRequestLane } from "../src/request-lane.ts";
import { __testSetSdkQueryFactory, sdkQuery } from "../src/sdk-query.ts";
import { __testCancelAllScheduledSessionPersistence } from "../src/session-persistence.ts";
import { __testRetirementsSettled, endUnsavedSession, noteClaudeCodeChild } from "../src/session-retirement.ts";
import { collect, fakeQuery } from "./lib/stream-harness.mjs";
import { model } from "./lib/model.mjs";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let root;
let cwd;
let claudeDir;
let clock = Date.now();

/** Writes a transcript of Claude session `sessionId`, as Claude Code does. */
function writeTranscript(sessionId) {
	const transcript = createSession({ projectPath: cwd, claudeDir, sessionId });
	transcript.addUserMessage("hello");
	transcript.save();
	return getSessionPath(sessionId, cwd, claudeDir);
}

/** Fake Claude Code: each query answers with one text message and writes the
 *  transcript of the session it resumes, or of a new one. `spawned` runs
 *  where the agent SDK spawns the child: inside query(). The ids of the
 *  sessions it wrote are in `sessions`. */
function installFakeClaudeCode({ spawned } = {}) {
	const sessions = [];
	__testSetSdkQueryFactory(({ options }) => {
		const sessionId = options.resume ?? randomUUID();
		spawned?.();
		return fakeQuery(async function* () {
			yield { type: "system", subtype: "init", session_id: sessionId };
			writeTranscript(sessionId);
			sessions.push(sessionId);
			yield { type: "stream_event", event: { type: "message_start", message: { id: `m${sessions.length}`, model: model.id, usage: { input_tokens: 1 } } } };
			yield { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } };
			yield { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "answer" } } };
			yield { type: "stream_event", event: { type: "content_block_stop", index: 0 } };
			yield { type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } } };
			yield { type: "stream_event", event: { type: "message_stop" } };
			yield { type: "result", subtype: "success", session_id: sessionId };
		});
	});
	return sessions;
}

/** A Pi session through a loaded bridge. `saved` gives it a session file.
 *  Its custom entries live in its SessionManager, which every module copy
 *  shares, as Pi's does. */
function piSession({ saved = false } = {}) {
	const entries = [];
	let id = "pi-session";
	let history = [{ role: "system", content: "Pi instructions", timestamp: 0 }];
	const sessionManager = {
		getSessionId: () => id,
		getSessionFile: () => (saved ? join(root, "pi-session.jsonl") : undefined),
		getCwd: () => cwd,
		getEntries: () => entries,
		buildSessionContext: () => ({ messages: history }),
	};
	const ctxLike = { sessionManager, cwd, ui: { notify: () => {} } };
	let handlers;
	const load = (bridge) => {
		handlers = new Map();
		bridge({
			on: (event, handler) => { handlers.set(event, handler); },
			registerCommand: () => {},
			registerProvider: () => {},
			registerTool: () => {},
			events: { emit: () => {} },
			appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
		});
	};
	load(claudeBridge);
	return {
		get id() { return id; },
		start: (reason) => handlers.get("session_start")({ type: "session_start", reason }, ctxLike),
		shutdown: (reason) => handlers.get("session_shutdown")({ type: "session_shutdown", reason }, ctxLike),
		/** Pi's /reload: shutdown to this module copy, start to a fresh one. */
		async reload() {
			await handlers.get("session_shutdown")({ type: "session_shutdown", reason: "reload" }, ctxLike);
			load((await import(`../src/index.ts?reload=${Date.now()}-${Math.random()}`)).default);
			handlers.get("session_start")({ type: "session_start", reason: "reload" }, ctxLike);
		},
		/** An in-memory /fork: the same SessionManager takes a new id. */
		async fork() {
			await handlers.get("session_shutdown")({ type: "session_shutdown", reason: "fork" }, ctxLike);
			id = "pi-fork";
			handlers.get("session_start")({ type: "session_start", reason: "fork" }, ctxLike);
		},
		/** One prompt through the provider, its marker persisted as after Pi's
		 *  message_end. */
		async prompt(text) {
			const messages = [...history, { role: "user", content: text, timestamp: clock++ }];
			const events = await collect(streamClaudeAgentSdk(model, { messages }, { sessionId: id }));
			const done = events.find((event) => event.type === "done");
			assert.ok(done, "the provider stream must finish");
			history = [...messages, done.message];
			handlers.get("message_end")({ type: "message_end", message: done.message }, ctxLike);
			// The bridge persists its marker on a 0 ms timer.
			await delay(0);
		},
	};
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "bridge-unsaved-session-"));
	cwd = join(root, "project");
	claudeDir = join(root, "claude");
	mkdirSync(cwd, { recursive: true });
	Object.assign(process.env, { CLAUDE_CONFIG_DIR: claudeDir, CLAUDE_CODE_OAUTH_TOKEN: "offline-test", CLAUDE_BRIDGE_STREAM_IDLE_TIMEOUT: "0" });
	resetStack();
	__testCancelAllScheduledSessionPersistence();
	__testSetBridgeIntegrityState({ sharedSession: null, ui: { notify: () => {} } });
});

afterEach(async () => {
	await __testRetirementsSettled();
	__testCancelAllScheduledSessionPersistence();
	__testSetSdkQueryFactory();
	setExtensionApi(undefined);
	resetStack();
	__testSetBridgeIntegrityState({ sharedSession: null, ui: null });
	for (const key of ["CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_BRIDGE_STREAM_IDLE_TIMEOUT"]) delete process.env[key];
	rmSync(root, { recursive: true, force: true });
});

const transcriptOf = (sessionId) => getSessionPath(sessionId, cwd, claudeDir);

describe("the Claude sessions of a Pi session kept in memory", () => {
	for (const reason of ["quit", "new", "resume"]) {
		it(`are deleted before its session_shutdown settles (${reason})`, async () => {
			const sessions = installFakeClaudeCode();
			const pi = piSession();
			pi.start("startup");
			await pi.prompt("first");
			await pi.prompt("second");
			assert.equal(sessions.length, 2);
			assert.equal(sessions[1], sessions[0], "the second prompt resumed the first session");
			assert.equal(existsSync(transcriptOf(sessions[0])), true);

			await pi.shutdown(reason);
			assert.equal(existsSync(transcriptOf(sessions[0])), false);
		});
	}

	it("are kept when the Pi session has a file to resume them from", async () => {
		const sessions = installFakeClaudeCode();
		const pi = piSession({ saved: true });
		pi.start("startup");
		await pi.prompt("first");

		await pi.shutdown("quit");
		await __testRetirementsSettled();
		assert.equal(existsSync(transcriptOf(sessions[0])), true);
	});

	it("outlive a /reload, which resumes them, and are deleted when the session ends", async () => {
		const sessions = installFakeClaudeCode();
		const pi = piSession();
		pi.start("startup");
		await pi.prompt("first");

		await pi.reload();
		await __testRetirementsSettled();
		assert.equal(existsSync(transcriptOf(sessions[0])), true);
		await pi.prompt("second");
		assert.deepEqual(sessions, [sessions[0], sessions[0]], "the prompt after the reload resumed the session");

		await pi.shutdown("quit");
		assert.equal(existsSync(transcriptOf(sessions[0])), false);
	});

	it("outlive a /reload that drops their record, and are deleted when the session ends", async () => {
		const sessions = installFakeClaudeCode();
		const pi = piSession();
		pi.start("startup");
		await pi.prompt("first");
		// An aborted query's child may still be writing: the reloaded copy
		// starts without the record, and the next prompt a new session.
		runInRequestLane(pi.id, () => setSharedSession({ ...getSharedSession(), forceRotate: true }));

		await pi.reload();
		await pi.prompt("second");
		assert.equal(sessions.length, 2);
		assert.notEqual(sessions[1], sessions[0], "the prompt after the reload started a new session");

		await pi.shutdown("quit");
		assert.equal(existsSync(transcriptOf(sessions[0])), false);
		assert.equal(existsSync(transcriptOf(sessions[1])), false);
	});

	it("outlive an in-memory /fork, whose first rebuild copies from them, and are deleted when the fork ends", async () => {
		const sessions = installFakeClaudeCode();
		const pi = piSession();
		pi.start("startup");
		await pi.prompt("first");

		await pi.fork();
		await __testRetirementsSettled();
		assert.equal(existsSync(transcriptOf(sessions[0])), true);

		await pi.shutdown("quit");
		assert.equal(existsSync(transcriptOf(sessions[0])), false);
	});

	it("leave alone the session an inherited record names, which is its parent's", async () => {
		installFakeClaudeCode();
		const pi = piSession();
		pi.start("startup");
		const parentSession = randomUUID();
		const parentTranscript = writeTranscript(parentSession);
		runInRequestLane(pi.id, () => setSharedSession({ sessionId: parentSession, cursor: 1, cwd, needsRebuild: true, rebuildReason: "inherited", inherited: true }));

		await pi.shutdown("quit");
		await __testRetirementsSettled();
		assert.equal(existsSync(parentTranscript), true);
	});

	it("are deleted only once the Claude Code child of their query has exited", async () => {
		const child = Object.assign(new EventEmitter(), { pid: 4242 });
		const sessions = installFakeClaudeCode({ spawned: () => noteClaudeCodeChild(child) });
		const pi = piSession();
		pi.start("startup");
		await pi.prompt("first");

		let settled = false;
		const ended = pi.shutdown("quit").then(() => { settled = true; });
		await delay(50);
		assert.equal(settled, false, "the shutdown waits for the child");
		assert.equal(existsSync(transcriptOf(sessions[0])), true, "the child may still write it");

		child.emit("exit", 0, null);
		await ended;
		assert.equal(existsSync(transcriptOf(sessions[0])), false);
	});
});

describe("the Claude Code children a deletion waits for", () => {
	it("include a child the bridge spawned, in the lane it was spawned in", async () => {
		const sessionId = randomUUID();
		const transcript = writeTranscript(sessionId);
		const child = runInRequestLane("lane-spawned", () => spawnClaudeCodeWithDiagnostics({
			command: process.execPath,
			args: ["-e", "setTimeout(() => {}, 1000)"],
			cwd,
			env: process.env,
			signal: new AbortController().signal,
		}));

		const ended = runInRequestLane("lane-spawned", () => endUnsavedSession({}, "quit", { sessionId, cursor: 0, cwd }));
		await delay(200);
		assert.equal(existsSync(transcript), true, "the child may still write it");
		await ended;
		assert.notEqual(child.exitCode, null, "deleted only once the child exited");
		assert.equal(existsSync(transcript), false);
	});

	it("are spawned by the agent SDK inside query(), in the lane of its caller", async () => {
		let lane = "never spawned";
		// The agent SDK's own query(): no test factory is installed here.
		const started = runInRequestLane("lane-sdk", () => sdkQuery({
			prompt: "hello",
			options: {
				pathToClaudeCodeExecutable: process.execPath,
				spawnClaudeCodeProcess: () => {
					lane = currentRequestLaneId();
					return exitingProcess();
				},
			},
		}));
		assert.equal(lane, "lane-sdk");
		started.close();
		try { for await (const _message of started) { /* drain */ } } catch { /* the fake child sends nothing */ }
	});
});

/** A child process stand-in that exits at once, sending nothing. */
function exitingProcess() {
	const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), killed: false, exitCode: null });
	const exit = () => {
		if (child.exitCode !== null) return;
		child.exitCode = 0;
		child.stdout.end();
		child.emit("exit", 0, null);
	};
	child.kill = () => { exit(); return true; };
	setImmediate(exit);
	return child;
}
