// Pi asks for a request's prompt cache through `cacheRetention`. Its
// compaction and branch-summary one-shots send "none": Pi's own providers then
// write no cache, since nothing reads it back. The bridge used to start their
// Claude Code child like any other, so a subscriber's one-shot was written at
// the one-hour price. The fake Claude Code below records the environment each
// query's child gets.
import "./lib/debug-env.mjs";

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { streamClaudeAgentSdk } from "../src/index.ts";
import { __testSetBridgeIntegrityState, setExtensionApi } from "../src/bridge-state.ts";
import { __testSetSdkQueryFactory } from "../src/sdk-query.ts";
import { resetStack } from "../src/query-state.ts";
import { collect, fakeQuery } from "./lib/stream-harness.mjs";

const model = {
	id: "claude-haiku-4-5",
	name: "Claude Haiku",
	api: "claude-bridge",
	provider: "pi-claude",
	baseUrl: "claude-bridge",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200000,
	maxTokens: 8192,
};

const CACHE_KEYS = ["DISABLE_PROMPT_CACHING", "FORCE_PROMPT_CACHING_5M", "ENABLE_PROMPT_CACHING_1H"];
const ENV_KEYS = [...CACHE_KEYS, "CLAUDE_BRIDGE_STREAM_IDLE_TIMEOUT", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_BRIDGE_DIAG_PATH"];
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
let diagDir;

/** A Claude Code that answers every query with one short text reply, recording the env of each query's child. */
function installFakeClaudeCode(envs) {
	__testSetSdkQueryFactory(({ options }) => {
		envs.push(options.env ?? {});
		const sessionId = options.sessionId ?? options.resume ?? "one-shot-session";
		return fakeQuery(async function* () {
			yield { type: "system", subtype: "init", session_id: sessionId };
			yield { type: "stream_event", event: { type: "message_start", message: { id: `m${envs.length}`, model: model.id, usage: { input_tokens: 1 } } } };
			yield { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } };
			yield { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "SUMMARY" } } };
			yield { type: "stream_event", event: { type: "content_block_stop", index: 0 } };
			yield { type: "stream_event", event: { type: "message_stop" } };
			yield { type: "result", subtype: "success", session_id: sessionId };
		});
	});
}

const cacheEnv = (env) => Object.fromEntries(CACHE_KEYS.filter((key) => env[key] !== undefined).map((key) => [key, env[key]]));
const request = (text) => ({ messages: [
	{ role: "system", content: "test system prompt", timestamp: 0 },
	{ role: "user", content: text, timestamp: Date.now() },
] });

beforeEach(() => {
	for (const key of CACHE_KEYS) delete process.env[key];
	process.env.CLAUDE_BRIDGE_STREAM_IDLE_TIMEOUT = "0";
	process.env.CLAUDE_CODE_OAUTH_TOKEN = "test-token";
	diagDir = mkdtempSync(join(tmpdir(), "bridge-diag-"));
	process.env.CLAUDE_BRIDGE_DIAG_PATH = join(diagDir, "diag.log");
	resetStack();
	__testSetBridgeIntegrityState({ sharedSession: null, ui: { notify: () => {} } });
	setExtensionApi({ events: { emit: () => {} }, appendEntry: () => {} });
});

afterEach(() => {
	for (const [key, value] of savedEnv) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(diagDir, { recursive: true, force: true });
	__testSetSdkQueryFactory();
	setExtensionApi(undefined);
	resetStack();
	__testSetBridgeIntegrityState({ sharedSession: null, ui: null });
});

describe("a request's cacheRetention reaches its Claude Code child", () => {
	it("runs Pi's one-shot summary without a prompt cache, and a session's turn on Claude Code's own policy", async () => {
		const envs = [];
		installFakeClaudeCode(envs);
		// Pi's compaction one-shot: a fresh sessionId and cacheRetention "none" (pi-coding-agent completeSummarization).
		const oneShot = await collect(streamClaudeAgentSdk(model, request("Summarize the conversation."), { sessionId: "one-shot-1", cacheRetention: "none" }));
		assert.equal(oneShot.find((event) => event.type === "done")?.reason, "stop");
		// A session's own turn sends no cacheRetention.
		const turn = await collect(streamClaudeAgentSdk(model, request("hello"), { sessionId: "session-1" }));
		assert.equal(turn.find((event) => event.type === "done")?.reason, "stop");
		assert.equal(envs.length, 2, "one query each");
		assert.deepEqual(cacheEnv(envs[0]), { DISABLE_PROMPT_CACHING: "1" }, "the one-shot writes no cache");
		assert.deepEqual(cacheEnv(envs[1]), {}, "the session's turn keeps Claude Code's policy");
	});
});
