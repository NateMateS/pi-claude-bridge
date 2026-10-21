// Claude Code's result message ends its turn (SDK SDKResultMessage). A child
// that then never exits, or a generator that never finishes, must not change
// what the request ended with: Pi gets the reply or the error that result
// carried, and the idle watchdog does not turn it into a stall error that
// Pi's auto-retry would run again (pi-ai isRetryableAssistantError).
import "./lib/debug-env.mjs";

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";

import { streamClaudeAgentSdk } from "../src/index.ts";
import { __testSetSdkQueryFactory } from "../src/sdk-query.ts";
import { collect, fakeQuery, useClaudeDirTestEnv } from "./lib/stream-harness.mjs";
import { model } from "./lib/model.mjs";

useClaudeDirTestEnv("bridge-shutdown-stall-");

const se = (event) => ({ type: "stream_event", event });
const LIMIT = "You've hit your session limit · resets 9:30am (America/Vancouver)";
const ENDINGS = {
	"a completed reply": [
		se({ type: "message_start", message: { id: "m1", model: model.id, usage: { input_tokens: 1, output_tokens: 1 } } }),
		se({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
		se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "the answer" } }),
		se({ type: "content_block_stop", index: 0 }),
		se({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }),
		se({ type: "message_stop" }),
		{ type: "result", subtype: "success", result: "the answer" },
	],
	"a usage limit": [
		{ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: Math.floor(Date.now() / 1000) + 3600 } },
		{ type: "assistant", error: "rate_limit", parent_tool_use_id: null, message: { id: "limit", model: "<synthetic>", role: "assistant", content: [{ type: "text", text: LIMIT }], stop_reason: "stop_sequence", usage: { input_tokens: 0, output_tokens: 0 } } },
		{ type: "result", subtype: "success", is_error: true, result: LIMIT },
	],
};

/** Claude Code sends `ending`, then its generator never finishes, and close() does not end it. */
function installHungAfterResult(ending) {
	__testSetSdkQueryFactory(() => fakeQuery(async function* () {
		yield { type: "system", subtype: "init", session_id: "hung-after-result" };
		yield* ending;
		await new Promise(() => {});
	}));
}

const context = () => ({ messages: [{ role: "system", content: "test system prompt", timestamp: 0 }, { role: "user", content: "hello", timestamp: 1 }] });

describe("Claude Code hangs after its result", () => {
	it("a completed reply reaches Pi as the reply", { timeout: 10_000 }, async () => {
		process.env.CLAUDE_BRIDGE_STREAM_IDLE_TIMEOUT = "200ms";
		installHungAfterResult(ENDINGS["a completed reply"]);
		const events = await collect(streamClaudeAgentSdk(model, context(), { sessionId: "hung-reply" }));
		const last = events.at(-1);
		assert.equal(last.type, "done", `Pi got ${last.type}: ${last.error?.errorMessage}`);
		assert.equal(last.message.stopReason, "stop");
		assert.deepEqual(last.message.content.map((block) => block.text), ["the answer"]);
	});

	it("a usage limit reaches Pi as the limit, which Pi does not retry", { timeout: 10_000 }, async () => {
		process.env.CLAUDE_BRIDGE_STREAM_IDLE_TIMEOUT = "200ms";
		installHungAfterResult(ENDINGS["a usage limit"]);
		const events = await collect(streamClaudeAgentSdk(model, context(), { sessionId: "hung-limit" }));
		const last = events.at(-1);
		assert.equal(last.type, "error");
		assert.equal(last.error.errorMessage, LIMIT);
		assert.equal(isRetryableAssistantError(last.error), false);
	});
});
