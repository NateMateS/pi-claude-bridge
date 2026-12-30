// A spent Claude subscription limit resets in hours, so retrying it is
// pointless: Pi must get it as a limit its auto-retry (pi-ai
// isRetryableAssistantError) and overflow compaction (isContextOverflow) both
// leave alone, and the user is told about the limit once.
import "./lib/debug-env.mjs";

import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { USAGE_LIMIT_ERROR_PREFIXES } from "@anthropic-ai/claude-agent-sdk";
import { isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";

import { streamClaudeAgentSdk } from "../src/index.ts";
import { __testSetBridgeIntegrityState, setExtensionApi } from "../src/bridge-state.ts";
import { RATE_LIMIT_AUTO_RESUME_EVENT, RATE_LIMIT_TOKEN } from "../src/rate-limit.ts";
import { __testSetSdkQueryFactory } from "../src/sdk-query.ts";
import { collect, fakeQuery, useStreamTestEnv } from "./lib/stream-harness.mjs";
import { model } from "./lib/model.mjs";

useStreamTestEnv("bridge-subscription-limit-");

let notifications;
let emitted;
beforeEach(() => {
	notifications = [];
	emitted = [];
	__testSetBridgeIntegrityState({ sharedSession: null, ui: { notify: (message) => notifications.push(message) } });
	setExtensionApi({ events: { emit: (name, payload) => emitted.push({ name, payload }) }, appendEntry: () => {} });
});

const rejected = { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: Math.floor(Date.now() / 1000) + 3600 } };
/** What Claude Code sends when the limit stops a request: the rejection, a
 *  synthetic assistant message with its copy, a success-labelled error
 *  result, and often a throw with the same copy. */
const limitHit = (copy, { throws = false } = {}) => [
	rejected,
	{ type: "assistant", error: "rate_limit", parent_tool_use_id: null, message: { id: "limit", model: "<synthetic>", role: "assistant", content: [{ type: "text", text: copy }], stop_reason: "stop_sequence", usage: { input_tokens: 0, output_tokens: 0 } } },
	{ type: "result", subtype: "success", is_error: true, result: copy },
	...(throws ? [new Error(`Claude Code returned an error result: ${copy}`)] : []),
];

async function run(sessionId, messages) {
	__testSetSdkQueryFactory(() => fakeQuery(async function* () {
		yield { type: "system", subtype: "init", session_id: sessionId };
		for (const message of messages) {
			if (message instanceof Error) throw message;
			yield message;
		}
	}));
	const events = await collect(streamClaudeAgentSdk(model, { messages: [{ role: "system", content: "test system prompt", timestamp: 0 }, { role: "user", content: "hello", timestamp: 1 }] }, { sessionId }));
	await new Promise((resolve) => setTimeout(resolve, 20));
	return events;
}

describe("a spent subscription limit", () => {
	for (const throws of [false, true]) {
		it(`reaches Pi as Claude Code's limit copy, which Pi does not retry${throws ? ", when the iterator then throws" : ""}`, async () => {
			const copy = "You've hit your session limit · resets 9:30am (America/Vancouver)";
			const events = await run(`limit-${throws}`, limitHit(copy, { throws }));
			assert.deepEqual(events.map((event) => event.type), ["error"]);
			const error = events[0].error;
			assert.ok(error.errorMessage.includes(copy), error.errorMessage);
			assert.equal(isRetryableAssistantError(error), false, "Pi's auto-retry leaves it alone");
			assert.equal(isContextOverflow(error, model.contextWindow), false, "so does Pi's overflow compaction");
			assert.equal(notifications.filter((message) => message.includes(RATE_LIMIT_TOKEN)).length, 1, "the user is told once");
			assert.deepEqual(emitted.map(({ name, payload }) => [name, payload.status ?? "unanswered", payload.rateLimitType ?? payload.limitReached.type]), [
				[RATE_LIMIT_AUTO_RESUME_EVENT, "rejected", "five_hour"],
				["pi-claude:usage", "unanswered", "five_hour"],
			]);
		});
	}

	it("is not retried by Pi in any of Claude Code's limit wordings", async () => {
		for (const prefix of USAGE_LIMIT_ERROR_PREFIXES) {
			const copy = `${prefix} · resets 5:30pm (America/Los_Angeles)`;
			const events = await run(`limit-copy-${prefix.length}`, limitHit(copy));
			const error = events.at(-1).error;
			assert.equal(events.at(-1).type, "error", prefix);
			assert.equal(isRetryableAssistantError(error), false, `Pi retries "${error.errorMessage}"`);
		}
	});
});
