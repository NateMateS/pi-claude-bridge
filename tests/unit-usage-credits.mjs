// Usage credits (extra usage) are off until the owner of a Claude account turns
// them on, so a request charged to them goes on like any other: Claude reports
// a used-up plan as rejected and answers all the same. The user is told once.
import "./lib/debug-env.mjs";

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import { streamClaudeAgentSdk } from "../src/index.ts";
import { __testSetBridgeIntegrityState, setExtensionApi } from "../src/bridge-state.ts";
import { resetStack } from "../src/query-state.ts";
import { __testSetSdkQueryFactory } from "../src/sdk-query.ts";
import { fakeQuery, useStreamTestEnv } from "./lib/stream-harness.mjs";
import { model } from "./lib/model.mjs";

useStreamTestEnv("bridge-usage-credits-");

const END = Math.floor(Date.now() / 1000) + 3 * 86_400;
const week = (utilization) => ({ seven_day: { utilization, resetsAt: END } });
/** As captured from a Pro account whose week was used up, and the same with the windows Claude Code lists. */
const COVERED = { status: "rejected", rateLimitType: "seven_day", resetsAt: END, overageStatus: "allowed_warning", overageInUse: true, isUsingOverage: true };
/** As Claude Code reports a charge while the plan has room. */
const ROOM = { status: "allowed", rateLimitType: "seven_day", resetsAt: END, overageStatus: "allowed", overageInUse: true, isUsingOverage: false, unifiedWindows: week(0.4) };
/** An Enterprise seat billed by usage has no windows of a plan. */
const ENTERPRISE = { status: "allowed_warning", rateLimitType: "overage", utilization: 0.5, overageStatus: "allowed_warning", overageInUse: true, isUsingOverage: false };
const REFUSED = { status: "rejected", rateLimitType: "five_hour", resetsAt: END, overageStatus: "rejected", overageDisabledReason: "out_of_credits", isUsingOverage: false };

let notifications;
let events;
let agentDir;
const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
beforeEach(() => {
	notifications = [];
	events = [];
	// A new place for notices has been told nothing yet.
	__testSetBridgeIntegrityState({ sharedSession: null, ui: { notify: (message) => notifications.push(message) } });
	agentDir = mkdtempSync(join(tmpdir(), "bridge-usage-credits-agent-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	setExtensionApi({ events: { emit: (name, data) => events.push({ name, data }) }, appendEntry: () => {} });
});

afterEach(() => {
	if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
	rmSync(agentDir, { recursive: true, force: true });
});

const ANSWER = [{ type: "assistant", message: { content: [{ type: "text", text: "ok" }] } }, { type: "result", subtype: "success", result: "ok" }];
const failing = (error) => [{ type: "result", subtype: "error_during_execution", is_error: true, errors: [error] }];

/** One request whose query brings `reports`, then `after`. */
async function send(reports, after = ANSWER, config = {}) {
	writeFileSync(join(agentDir, "claude-bridge.json"), JSON.stringify(config));
	resetStack();
	__testSetBridgeIntegrityState({ sharedSession: null });
	__testSetSdkQueryFactory(() => fakeQuery(async function* () {
		yield { type: "system", subtype: "init", session_id: "22222222-2222-4222-8222-222222222222" };
		for (const rate_limit_info of reports) yield { type: "rate_limit_event", rate_limit_info };
		yield* after;
	}));
	const stream = streamClaudeAgentSdk(model, { messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }] }, { cwd: agentDir });
	for await (const _event of stream) { /* drain */ }
	return stream.result();
}
const refusalsSaid = () => events.filter((e) => e.name === "pi-claude:rate-limit" || e.data?.limitReached);

describe("a used-up plan that usage credits cover", () => {
	for (const [windows, report] of [["without its windows", COVERED], ["with its windows", { ...COVERED, unifiedWindows: { five_hour: { utilization: 0.2, resetsAt: END - 86_400 }, ...week(1) } }]]) {
		it(`is answered, and the user is told once that it is charged and until when (${windows})`, async () => {
			assert.equal((await send([report])).stopReason, "stop");
			assert.equal((await send([report])).stopReason, "stop");
			assert.equal(notifications.length, 1, notifications.join("\n"));
			assert.match(notifications[0], /^Your Claude plan is used up, so requests are now charged to extra usage\. It resets \w{3}, .*\d:\d\d( [AP]M)?\.$/);
			assert.deepEqual(refusalsSaid(), [], "nobody is told to wait for a request that is answered");
		});
	}

	it("leaves a later failure its own words, so that Pi sends it again where it would without a limit", async () => {
		const alone = await send([], failing("Overloaded"));
		assert.equal(isRetryableAssistantError(alone), true);
		// Also where another window refused first, and credits then took over.
		for (const reports of [[COVERED], [REFUSED, COVERED]]) {
			events.length = 0;
			const result = await send(reports, failing("Overloaded"));
			assert.equal(result.errorMessage, alone.errorMessage);
			assert.equal(isRetryableAssistantError(result), true);
			assert.equal(events.filter((e) => e.data?.limitReached).length, 0);
		}
	});

	it("is refused like any other once the credits are used up too", async () => {
		const result = await send([COVERED, REFUSED], failing("Overloaded"));
		assert.match(result.errorMessage, /quota exceeded: the five_hour limit is spent/);
		assert.equal(events.filter((e) => e.data?.limitReached?.type === "five_hour").length, 1);
	});

	it("no longer depends on a setting: one left in the config changes nothing", async () => {
		for (const allowUsageCredits of [true, false]) assert.equal((await send([COVERED], ANSWER, { provider: { allowUsageCredits } })).stopReason, "stop");
	});
});

describe("a charge that is no refusal", () => {
	it("is answered, and told once in the process when the plan has room", async () => {
		assert.equal((await send([ROOM])).stopReason, "stop");
		await send([{ ...ROOM, unifiedWindows: week(0.41) }]);
		assert.equal(notifications.length, 1, notifications.join("\n"));
		assert.match(notifications[0], /^Your Claude plan has room, but Claude charged extra usage\. Fast mode .* third-party app/);
	});

	it("is told as such also when Claude reports it as refused, by the windows it lists", async () => {
		await send([{ ...COVERED, unifiedWindows: week(0.4) }]);
		assert.match(notifications.join("\n"), /plan has room, but Claude charged/);
	});

	it("says nothing on a seat that is billed by usage, which has no plan to use up", async () => {
		assert.equal((await send([ENTERPRISE])).stopReason, "stop");
		assert.deepEqual(notifications, []);
	});

	it("says nothing when credits are only there to be used", async () => {
		await send([{ status: "allowed", rateLimitType: "seven_day", resetsAt: END, overageStatus: "allowed", isUsingOverage: false, unifiedWindows: week(0.4) }]);
		assert.deepEqual(notifications, []);
	});
});
