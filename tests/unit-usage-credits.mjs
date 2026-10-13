// A request Claude Code reports as charged to usage credits ends the query
// with an error Pi does not retry, unless the user config allows them.
import "./lib/debug-env.mjs";

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";

import { streamClaudeAgentSdk } from "../src/index.ts";
import { __testSetBridgeIntegrityState, setExtensionApi } from "../src/bridge-state.ts";
import { __testSetSdkQueryFactory } from "../src/sdk-query.ts";
import { resetStack } from "../src/query-state.ts";

const model = { id: "claude-haiku-4-5", api: "claude-bridge", provider: "pi-claude", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const ENV_KEYS = ["PI_CODING_AGENT_DIR", "CLAUDE_BRIDGE_ISOLATED", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_BRIDGE_STREAM_IDLE_TIMEOUT"];
const OVERAGE = { status: "allowed", rateLimitType: "five_hour", overageStatus: "allowed", isUsingOverage: true };

let root;
let cwd;
let afterCharge;
let rateLimitInfo;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "bridge-usage-credits-"));
	cwd = join(root, "project");
	mkdirSync(cwd);
	Object.assign(process.env, { PI_CODING_AGENT_DIR: root, CLAUDE_BRIDGE_ISOLATED: "1", CLAUDE_CONFIG_DIR: join(root, "claude"), CLAUDE_CODE_OAUTH_TOKEN: "offline-test", CLAUDE_BRIDGE_STREAM_IDLE_TIMEOUT: "0" });
	setExtensionApi({ events: { emit: () => {} }, appendEntry: () => {} });
	afterCharge = 0;
	rateLimitInfo = OVERAGE;
	__testSetSdkQueryFactory(() => ({
		async *[Symbol.asyncIterator]() {
			yield { type: "system", subtype: "init", session_id: "22222222-2222-4222-8222-222222222222" };
			yield { type: "rate_limit_event", rate_limit_info: rateLimitInfo };
			afterCharge++;
			yield { type: "assistant", message: { content: [{ type: "text", text: "ok" }] } };
			yield { type: "result", subtype: "success", result: "ok" };
		},
		close() {},
		async interrupt() {},
	}));
});

afterEach(() => {
	__testSetSdkQueryFactory();
	setExtensionApi(undefined);
	resetStack();
	__testSetBridgeIntegrityState({ sharedSession: null, ui: null });
	for (const key of ENV_KEYS) delete process.env[key];
	rmSync(root, { recursive: true, force: true });
});

async function send(config) {
	writeFileSync(join(root, "claude-bridge.json"), JSON.stringify(config));
	resetStack();
	__testSetBridgeIntegrityState({ sharedSession: null, ui: { notify() {} } });
	const stream = streamClaudeAgentSdk(model, { messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }] }, { cwd });
	for await (const _event of stream) { /* drain */ }
	return stream.result();
}

it("ends the query at a request charged to usage credits, with an error Pi does not retry", { timeout: 10_000 }, async () => {
	const result = await send({});

	assert.equal(result.stopReason, "error");
	assert.match(result.errorMessage, /billing/);
	assert.doesNotMatch(result.errorMessage, /rate.?limit|overloaded|\b(429|5\d\d)\b/i);
	assert.equal(afterCharge, 0, "Claude Code's stream was not read past the charge");
});

it("keeps going when the user config allows usage credits", { timeout: 10_000 }, async () => {
	const result = await send({ provider: { allowUsageCredits: true } });

	assert.equal(result.stopReason, "stop");
	assert.equal(afterCharge, 1);
});

// A rejected request was never charged; the rate-limit handling reports it.
it("leaves a rejected request to the rate-limit handling", { timeout: 10_000 }, async () => {
	rateLimitInfo = { status: "rejected", rateLimitType: "five_hour", overageStatus: "rejected", overageDisabledReason: "out_of_credits", isUsingOverage: true };

	const result = await send({});

	assert.doesNotMatch(result.errorMessage ?? "", /billing stop/);
	assert.equal(afterCharge, 1, "the query was not ended at the rejection");
});
