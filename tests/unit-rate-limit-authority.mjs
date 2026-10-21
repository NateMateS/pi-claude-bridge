// Claude Code rejected the request for a spent limit (a rejected
// rate_limit_event), and the attempt then ended with some other error: the
// error Pi gets must still say it was the limit, and must stay outside Pi's
// auto-retry (pi-ai isRetryableAssistantError), since the limit resets in
// hours. That holds for the pi-ai this repository installs and, when it is
// installed (PI_GLOBAL_AI_DIR, else Homebrew's global Pi), for the Pi the
// owner runs. A rejection the attempt recovers from (Claude Code's own
// fallback model answering) completes normally; that is covered in
// unit-account-rotation-stream.mjs.
import "./lib/debug-env.mjs";

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";

import { streamClaudeAgentSdk } from "../src/index.ts";
import { __testSetSdkQueryFactory } from "../src/sdk-query.ts";
import { collect, fakeQuery, useStreamTestEnv } from "./lib/stream-harness.mjs";
import { model } from "./lib/model.mjs";

useStreamTestEnv("bridge-rate-limit-authority-");

const globalAiDir = process.env.PI_GLOBAL_AI_DIR ?? "/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai";
const globalRetry = existsSync(join(globalAiDir, "dist/utils/retry.js"))
	? await import(pathToFileURL(join(globalAiDir, "dist/utils/retry.js")).href)
	: undefined;

const rejected = { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: Math.floor(Date.now() / 1000) + 3600 } };
const CONNECTION = "API Error: Connection error.";
const ENDINGS = {
	"an API error": [
		{ type: "assistant", error: "unknown", parent_tool_use_id: null, message: { id: "api-error", model: "<synthetic>", role: "assistant", content: [{ type: "text", text: CONNECTION }], stop_reason: "stop_sequence", usage: { input_tokens: 0, output_tokens: 0 } } },
		{ type: "result", subtype: "success", is_error: true, result: CONNECTION },
	],
	"an execution error result": [{ type: "result", subtype: "error_during_execution", errors: ["Claude Code failed: error_during_execution"] }],
	"a process exit": [new Error("Claude Code process exited with code 1")],
};

describe("a rejected rate limit followed by another failure", () => {
	for (const [name, ending] of Object.entries(ENDINGS)) {
		it(`reaches Pi as the limit, which Pi does not retry, when the attempt ends with ${name}`, async () => {
			__testSetSdkQueryFactory(() => fakeQuery(async function* () {
				yield { type: "system", subtype: "init", session_id: "rejected-then-other" };
				yield rejected;
				for (const message of ending) {
					if (message instanceof Error) throw message;
					yield message;
				}
			}));
			const events = await collect(streamClaudeAgentSdk(model, { messages: [{ role: "system", content: "test system prompt", timestamp: 0 }, { role: "user", content: "hello", timestamp: 1 }] }, { sessionId: `rejected-then-${name.length}` }));
			const last = events.at(-1);
			assert.equal(last.type, "error");
			assert.match(last.error.errorMessage, /limit/i, `Pi got "${last.error.errorMessage}"`);
			assert.match(last.error.errorMessage, /^Claude usage quota exceeded: the five_hour limit is spent, resets .+\. \(.+\)$/);
			assert.equal(isRetryableAssistantError(last.error), false, `Pi retries "${last.error.errorMessage}"`);
			if (globalRetry) assert.equal(globalRetry.isRetryableAssistantError(last.error), false, `the installed Pi retries "${last.error.errorMessage}"`);
		});
	}

	it("keeps Claude Code's own limit copy as it is", async () => {
		const copy = "You've hit your session limit · resets 9:30am (America/Vancouver)";
		__testSetSdkQueryFactory(() => fakeQuery(async function* () {
			yield { type: "system", subtype: "init", session_id: "rejected-then-copy" };
			yield rejected;
			yield { type: "result", subtype: "error_during_execution", errors: [copy] };
		}));
		const events = await collect(streamClaudeAgentSdk(model, { messages: [{ role: "system", content: "test system prompt", timestamp: 0 }, { role: "user", content: "hello", timestamp: 1 }] }, { sessionId: "rejected-then-copy" }));
		assert.equal(events.at(-1).error.errorMessage, copy);
	});

	it("is cleared by a successful result, so a later failure of the query is its own", async () => {
		const deferredError = "Claude Code failed: error_during_execution";
		let n = 0;
		__testSetSdkQueryFactory(() => fakeQuery(async function* () {
			n += 1;
			yield { type: "system", subtype: "init", session_id: "rejected-then-recovered" };
			yield rejected;
			yield { type: "assistant", message: { id: "m1", model: model.id, content: [{ type: "text", text: "recovered" }] } };
			yield { type: "result", subtype: "success", result: "recovered" };
			throw new Error(deferredError);
		}));
		const events = await collect(streamClaudeAgentSdk(model, { messages: [{ role: "system", content: "test system prompt", timestamp: 0 }, { role: "user", content: "hello", timestamp: 1 }] }, { sessionId: "rejected-then-recovered" }));
		assert.equal(n, 1);
		assert.equal(events.at(-1).type, "error");
		assert.equal(events.at(-1).error.errorMessage, deferredError);
	});
});
