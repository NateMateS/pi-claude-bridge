// Every Claude Code child reports the account's rate-limit state on its own
// (rate_limit_event), so several Pi sessions or subagents running at once in
// one process all see the same warning or rejection. The user is told about
// it once, not once per stream, and again only when the state changes. The
// pi-claude:rate-limit event stays per stream.
import "./lib/debug-env.mjs";

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import { streamClaudeAgentSdk } from "../src/index.ts";
import { __testSetBridgeIntegrityState, setExtensionApi } from "../src/bridge-state.ts";
import { CLAUDE_ACCOUNT_ROUTER_SYMBOL } from "../src/account-router.ts";
import { __testSetSdkQueryFactory } from "../src/sdk-query.ts";
import { collect, fakeQuery, useStreamTestEnv } from "./lib/stream-harness.mjs";
import { model } from "./lib/model.mjs";

useStreamTestEnv("bridge-rate-limit-notice-");

let notifications;
let emitted;
beforeEach(() => {
	notifications = [];
	emitted = [];
	__testSetBridgeIntegrityState({ sharedSession: null, ui: { notify: (message) => notifications.push(message) } });
	setExtensionApi({ events: { emit: (name, payload) => emitted.push({ name, payload }) }, appendEntry: () => {} });
});
afterEach(() => {
	delete globalThis[CLAUDE_ACCOUNT_ROUTER_SYMBOL];
});

const se = (event) => ({ type: "stream_event", event });
const answer = [
	se({ type: "message_start", message: { id: "m1", model: model.id, usage: { input_tokens: 1, output_tokens: 1 } } }),
	se({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
	se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }),
	se({ type: "content_block_stop", index: 0 }),
	se({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }),
	se({ type: "message_stop" }),
	{ type: "result", subtype: "success", result: "ok" },
];
const resetsAt = Math.floor(Date.now() / 1000) + 3600;
const LIMIT = "You've hit your session limit · resets 9:30am (America/Vancouver)";
const EVENTS = {
	"a usage warning": {
		event: { type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", rateLimitType: "seven_day", utilization: 0.9, resetsAt } },
		after: answer,
		toast: /rate limit warning/,
	},
	"a rejected limit": {
		event: { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt } },
		after: [
			{ type: "assistant", error: "rate_limit", parent_tool_use_id: null, message: { id: "limit", model: "<synthetic>", role: "assistant", content: [{ type: "text", text: LIMIT }], stop_reason: "stop_sequence", usage: { input_tokens: 0, output_tokens: 0 } } },
			{ type: "result", subtype: "success", is_error: true, result: LIMIT },
		],
		toast: /five_hour rate limit hit/,
	},
};

describe("the same rate-limit event in streams running at once", () => {
	for (const [name, { event, after, toast }] of Object.entries(EVENTS)) {
		it(`tells the user about ${name} once`, async () => {
			const streams = 3;
			let started = 0;
			const allSeen = Promise.withResolvers();
			__testSetSdkQueryFactory(() => fakeQuery(async function* () {
				const n = ++started;
				yield { type: "system", subtype: "init", session_id: `concurrent-${n}` };
				yield event;
				if (n === streams) allSeen.resolve();
				// Every stream has its event before any of them ends.
				await allSeen.promise;
				yield* after;
			}));
			const runs = Array.from({ length: streams }, (_, i) => collect(streamClaudeAgentSdk(
				model,
				{ messages: [{ role: "system", content: "test system prompt", timestamp: 0 }, { role: "user", content: `prompt ${i}`, timestamp: 1 }] },
				{ sessionId: `concurrent-lane-${name.length}-${i}` },
			)));
			await Promise.all(runs);
			assert.equal(notifications.filter((message) => toast.test(message)).length, 1, `toasts: ${JSON.stringify(notifications)}`);
			if (event.rate_limit_info.status === "rejected") assert.equal(emitted.length, streams, "every stream still emits its own pi-claude:rate-limit event");
		});
	}
});

/** One request in its own lane whose Claude Code sends `messages`. */
async function request(lane, messages, extra = {}) {
	__testSetSdkQueryFactory(() => ({ ...fakeQuery(async function* () {
		yield { type: "system", subtype: "init", session_id: lane };
		yield* messages;
	}), ...extra }));
	return collect(streamClaudeAgentSdk(model, { messages: [{ role: "system", content: "test system prompt", timestamp: 0 }, { role: "user", content: "hello", timestamp: 1 }] }, { sessionId: lane }));
}

describe("the same rate-limit state on later requests", () => {
	it("is not told again, and a new reset time is", async () => {
		const warning = (reset) => ({ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", rateLimitType: "seven_day", utilization: 0.9, resetsAt: reset } });
		await request("later-1", [warning(resetsAt), ...answer]);
		await request("later-2", [warning(resetsAt), ...answer]);
		assert.equal(notifications.length, 1, `toasts: ${JSON.stringify(notifications)}`);
		await request("later-3", [warning(resetsAt + 7 * 86400), ...answer]);
		assert.equal(notifications.length, 2, "the next window's warning is told");
	});

	it("tells a managed route's rejection once", async () => {
		// A rejection after visible output cannot move to another account, so
		// surfaceFailure reports it.
		globalThis[CLAUDE_ACCOUNT_ROUTER_SYMBOL] = {
			version: 1,
			acquire: () => ({ profileId: "a", label: "account-a" }),
			recordIdentity() {}, recordUsage() {}, recordRateLimit: () => Date.now() + 3_600_000, recordFailure() {}, recordSuccess() {}, current() {},
		};
		const probes = { accountInfo: async () => ({}), usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({}) };
		const rejectedAfterOutput = [...answer.slice(0, 3), EVENTS["a rejected limit"].event, { type: "result", subtype: "error_during_execution", errors: [LIMIT] }];
		const first = await request("managed-1", rejectedAfterOutput, probes);
		const second = await request("managed-2", rejectedAfterOutput, probes);
		assert.deepEqual([first.at(-1).type, second.at(-1).type], ["error", "error"]);
		assert.equal(notifications.filter((message) => /five_hour rate limit/.test(message)).length, 1, `toasts: ${JSON.stringify(notifications)}`);
		assert.equal(emitted.length, 2, "each request still emits its own pi-claude:rate-limit event");
	});
});
