// A Pi text block can carry its own cache mark (`cacheControl`): an extension
// sets it on an opening several requests share, so the first writes it to the
// prompt cache and the others read it. Claude Code marks only the end of the
// system prompt and of the last message, so the bridge has to send the block
// with the mark. It used to rebuild each block from its text alone, and to
// send blocks only for an image. The fake Claude Code records each query's
// prompt as it arrives.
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
import { __testResetDroppedCacheMarks, blockCacheMark, extractUserPromptBlocks, promptNeedsBlocks } from "../src/user-prompt.ts";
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

const ENV_KEYS = ["CLAUDE_BRIDGE_STREAM_IDLE_TIMEOUT", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_BRIDGE_DIAG_PATH"];
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
let diagDir;

/** A Claude Code that records the first message of each query's prompt, as the SDK would hand it to the CLI. */
function installFakeClaudeCode(prompts) {
	__testSetSdkQueryFactory(({ prompt, options }) => {
		const sessionId = options.sessionId ?? options.resume ?? "marked-session";
		return fakeQuery(async function* () {
			if (typeof prompt === "string") prompts.push(prompt);
			else for await (const message of prompt) { prompts.push(message.message.content); break; }
			yield { type: "system", subtype: "init", session_id: sessionId };
			yield { type: "stream_event", event: { type: "message_start", message: { id: `m${prompts.length}`, model: model.id, usage: { input_tokens: 1 } } } };
			yield { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } };
			yield { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } } };
			yield { type: "stream_event", event: { type: "content_block_stop", index: 0 } };
			yield { type: "stream_event", event: { type: "message_stop" } };
			yield { type: "result", subtype: "success", session_id: sessionId };
		});
	});
}

const system = { role: "system", content: "test system prompt", timestamp: 0 };
const user = (content) => ({ role: "user", content, timestamp: Date.now() });

beforeEach(() => {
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

describe("a text block's own cache mark reaches Claude Code", () => {
	it("sends a marked opening as its own block with cache_control, and an unmarked prompt as text, as before", async () => {
		const prompts = [];
		installFakeClaudeCode(prompts);
		const marked = user([{ type: "text", text: "The shared case.", cacheControl: { type: "ephemeral" } }, { type: "text", text: "You are the Risk reviewer." }]);
		const first = await collect(streamClaudeAgentSdk(model, { messages: [system, marked] }, { sessionId: "run-1" }));
		assert.equal(first.find((event) => event.type === "done")?.reason, "stop");
		const plain = await collect(streamClaudeAgentSdk(model, { messages: [system, user("hello")] }, { sessionId: "run-2" }));
		assert.equal(plain.find((event) => event.type === "done")?.reason, "stop");
		assert.deepEqual(prompts[0], [
			{ type: "text", text: "The shared case.", cache_control: { type: "ephemeral" } },
			{ type: "text", text: "You are the Risk reviewer." },
		]);
		assert.equal(prompts[1], "hello", "a prompt without a mark or an image is still sent as text");
	});

	it("reads only an ephemeral mark, keeps an hour-long one, and needs blocks for a mark or an image", () => {
		assert.deepEqual(blockCacheMark({ type: "text", text: "x", cacheControl: { type: "ephemeral" } }), { type: "ephemeral" });
		assert.deepEqual(blockCacheMark({ type: "text", text: "x", cacheControl: { type: "ephemeral", ttl: "1h" } }), { type: "ephemeral", ttl: "1h" });
		for (const block of [{ type: "text", text: "x" }, { type: "text", text: "x", cacheControl: { type: "persistent" } }, { type: "text", text: "x", cacheControl: "ephemeral" }, null]) {
			assert.equal(blockCacheMark(block), undefined, JSON.stringify(block));
		}
		assert.equal(promptNeedsBlocks([user("plain")]), false);
		assert.equal(promptNeedsBlocks([user([{ type: "text", text: "a" }, { type: "text", text: "b" }])]), false);
		assert.equal(promptNeedsBlocks([user([{ type: "text", text: "a", cacheControl: { type: "ephemeral" } }])]), true);
		assert.equal(promptNeedsBlocks([user([{ type: "image", data: "x", mimeType: "image/png" }])]), true);
		assert.equal(extractUserPromptBlocks([user([{ type: "text", text: "a" }, { type: "text", text: "b" }])]), null, "unmarked text blocks still go as text");
	});

	it("keeps one mark per prompt, the last, and says so: a warning once to the person, the debug log each time", () => {
		const warnings = [];
		__testSetBridgeIntegrityState({ sharedSession: null, ui: { notify: (message, level) => warnings.push({ message, level }) } });
		__testResetDroppedCacheMarks();
		const mark = { type: "ephemeral" };
		const three = () => extractUserPromptBlocks([user([
			{ type: "text", text: "a", cacheControl: mark },
			{ type: "text", text: "b", cacheControl: mark },
			{ type: "text", text: "c", cacheControl: mark },
			{ type: "text", text: "d" },
		])]);
		assert.deepEqual(three(), [
			{ type: "text", text: "a" },
			{ type: "text", text: "b" },
			{ type: "text", text: "c", cache_control: { type: "ephemeral" } },
			{ type: "text", text: "d" },
		]);
		three();
		assert.equal(warnings.length, 1, "told once, not on every prompt");
		assert.equal(warnings[0].level, "warning");
		assert.match(warnings[0].message, /carried 3 cache marks of its own .* Only the last was sent/);
		warnings.length = 0;
		extractUserPromptBlocks([user([{ type: "text", text: "a", cacheControl: mark }, { type: "text", text: "b" }])]);
		assert.equal(warnings.length, 0, "one mark drops nothing and says nothing");
	});
});
