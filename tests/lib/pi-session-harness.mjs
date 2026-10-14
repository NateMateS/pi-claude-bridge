// Shared setup for tests of what becomes of the Claude sessions a Pi session's
// queries create: Pi sessions driven through a loaded bridge, and a fake
// Claude Code that writes each session's transcript where the real one does.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "node:test";
import { createSession, getSessionPath } from "cc-session-io";

import claudeBridge, { streamClaudeAgentSdk } from "../../src/index.ts";
import { __testSetBridgeIntegrityState, setExtensionApi } from "../../src/bridge-state.ts";
import { resetStack } from "../../src/query-state.ts";
import { __testSetSdkQueryFactory } from "../../src/sdk-query.ts";
import { __testCancelAllScheduledSessionPersistence } from "../../src/session-persistence.ts";
import { __testRetirementsSettled } from "../../src/session-retirement.ts";
import { collect, fakeQuery } from "./stream-harness.mjs";
import { model } from "./model.mjs";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let clock = Date.now();

const ENV_KEYS = ["CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_BRIDGE_STREAM_IDLE_TIMEOUT"];

/** Before each test: a scratch project (`ws.cwd`) and Claude config dir
 *  (`ws.claudeDir`, as CLAUDE_CONFIG_DIR), and empty bridge state. After each
 *  test, once its retirements have run, it undoes all of it. */
export function usePiSessionTestEnv(prefix) {
	const ws = {
		root: undefined,
		cwd: undefined,
		claudeDir: undefined,
		/** The transcript path of Claude session `sessionId`. */
		transcriptOf: (sessionId, claudeDir = ws.claudeDir, cwd = ws.cwd) => getSessionPath(sessionId, cwd, claudeDir),
		/** Writes a transcript of Claude session `sessionId`, as Claude Code does. */
		writeTranscript(sessionId, claudeDir = ws.claudeDir, cwd = ws.cwd) {
			const transcript = createSession({ projectPath: cwd, claudeDir, sessionId });
			transcript.addUserMessage("hello");
			transcript.save();
			return ws.transcriptOf(sessionId, claudeDir, cwd);
		},
	};
	beforeEach(() => {
		ws.root = mkdtempSync(join(tmpdir(), prefix));
		ws.cwd = join(ws.root, "project");
		ws.claudeDir = join(ws.root, "claude");
		mkdirSync(ws.cwd, { recursive: true });
		Object.assign(process.env, { CLAUDE_CONFIG_DIR: ws.claudeDir, CLAUDE_CODE_OAUTH_TOKEN: "offline-test", CLAUDE_BRIDGE_STREAM_IDLE_TIMEOUT: "0" });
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
		for (const key of ENV_KEYS) delete process.env[key];
		rmSync(ws.root, { recursive: true, force: true });
	});
	return ws;
}

/** Fake Claude Code: each query answers with one text message, and writes the
 *  transcript of the session it resumes, or of the one its options name, as
 *  the real one does before its first reply. `spawned(options)` runs where the
 *  agent SDK spawns the child: inside query(). `fails(n)`: the error query n
 *  (from 0) exits with after writing, if any. Returns the ids of the sessions
 *  the queries wrote (`sessions`) and their options (`queries`). */
export function installFakeClaudeCode(ws, { spawned, fails } = {}) {
	const sessions = [];
	const queries = [];
	__testSetSdkQueryFactory(({ options }) => {
		const n = queries.length;
		queries.push(options);
		const sessionId = options.resume ?? options.sessionId ?? randomUUID();
		spawned?.(options);
		const query = fakeQuery(async function* () {
			yield { type: "system", subtype: "init", session_id: sessionId };
			ws.writeTranscript(sessionId, options.env?.CLAUDE_CONFIG_DIR ?? ws.claudeDir, options.cwd);
			sessions.push(sessionId);
			const failure = fails?.(n);
			if (failure) throw failure;
			yield { type: "stream_event", event: { type: "message_start", message: { id: `m${n}`, model: model.id, usage: { input_tokens: 1 } } } };
			yield { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } };
			yield { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "answer" } } };
			yield { type: "stream_event", event: { type: "content_block_stop", index: 0 } };
			yield { type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } } };
			yield { type: "stream_event", event: { type: "message_stop" } };
			yield { type: "result", subtype: "success", session_id: sessionId };
		});
		// What a query on a managed account is asked for after its init.
		return Object.assign(query, {
			accountInfo: async () => ({ email: "fake-account", subscriptionType: "max" }),
			usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({ subscription_type: "max", rate_limits_available: true, rate_limits: null }),
		});
	});
	return { sessions, queries };
}

/** A Pi session through a loaded bridge. `saved` gives it a session file.
 *  Its custom entries (`entries`, where the bridge's markers go) live in its
 *  SessionManager, which every module copy shares, as Pi's does; a fork
 *  starts from a copy of its parent's `entries` and `history`. */
export function piSession(ws, { saved = false, id = `pi-${randomUUID()}`, entries = [], history = [{ role: "system", content: "Pi instructions", timestamp: 0 }] } = {}) {
	let sessionId = id;
	let messages = history;
	const sessionManager = {
		getSessionId: () => sessionId,
		getSessionFile: () => (saved ? join(ws.root, `${sessionId}.jsonl`) : undefined),
		getCwd: () => ws.cwd,
		getEntries: () => entries,
		buildSessionContext: () => ({ messages }),
	};
	const ctxLike = { sessionManager, cwd: ws.cwd, ui: { notify: () => {} } };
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
		get id() { return sessionId; },
		get entries() { return entries; },
		get history() { return messages; },
		start: (reason) => handlers.get("session_start")({ type: "session_start", reason }, ctxLike),
		shutdown: (reason) => handlers.get("session_shutdown")({ type: "session_shutdown", reason }, ctxLike),
		/** Pi's /reload: shutdown to this module copy, start to a fresh one. */
		async reload() {
			await handlers.get("session_shutdown")({ type: "session_shutdown", reason: "reload" }, ctxLike);
			load((await import(`../../src/index.ts?reload=${Date.now()}-${Math.random()}`)).default);
			handlers.get("session_start")({ type: "session_start", reason: "reload" }, ctxLike);
		},
		/** An in-memory /fork: the same SessionManager takes a new id. */
		async fork() {
			await handlers.get("session_shutdown")({ type: "session_shutdown", reason: "fork" }, ctxLike);
			sessionId = `pi-${randomUUID()}`;
			handlers.get("session_start")({ type: "session_start", reason: "fork" }, ctxLike);
		},
		/** One prompt through the provider, its marker persisted as after Pi's
		 *  message_end. */
		async prompt(text) {
			const events = await this.send(text);
			assert.ok(events.some((event) => event.type === "done"), "the provider stream must finish");
			return events;
		},
		/** prompt() for a reply that may fail: Pi keeps a failed one too. */
		async send(text) {
			const next = [...messages, { role: "user", content: text, timestamp: clock++ }];
			const events = await collect(streamClaudeAgentSdk(model, { messages: next }, { sessionId }));
			const reply = events.find((event) => event.type === "done")?.message ?? events.find((event) => event.type === "error")?.error;
			messages = reply ? [...next, reply] : next;
			if (reply) handlers.get("message_end")({ type: "message_end", message: reply }, ctxLike);
			// The bridge persists its marker on a 0 ms timer.
			await delay(0);
			return events;
		},
	};
}
