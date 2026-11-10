// How a request that fails, or recovers from a failure signal, ends in Pi.
// Must load before any bridge module: diag assertions need the debug flag
// set when src/debug.ts is evaluated.
import "./lib/debug-env.mjs";

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { streamClaudeAgentSdk } from "../src/index.ts";
import { __testSetBridgeIntegrityState, __testGetBridgeIntegrityState, setExtensionApi } from "../src/bridge-state.ts";
import { __testSetSdkQueryFactory } from "../src/sdk-query.ts";
import { Type } from "typebox";
import { runAgentLoop } from "@earendil-works/pi-agent-core";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { buildModels, fallbackModelForPrimaryModel } from "../src/models.ts";
import { buildNativeProvider } from "../src/native-provider.ts";
import { RATE_LIMIT_TOKEN } from "../src/rate-limit.ts";
import { setConnectorCallAuditSink } from "../src/connector-audit.ts";
import { ctx, resetStack } from "../src/query-state.ts";
import { runInRequestLane } from "../src/request-lane.ts";
import { collect, fakeQuery } from "./lib/stream-harness.mjs";
import { model } from "./lib/model.mjs";

const contextWithPrompt = (messages) => ({
	messages: [
		{ role: "system", content: "test system prompt", timestamp: 0 },
		...messages,
	],
});
const context = contextWithPrompt([{ role: "user", content: "hello", timestamp: Date.now() }]);

function fakeSdkQuery(messages, accountLabel, observed) {
	let closed = false;
	return {
		async *[Symbol.asyncIterator]() {
			for (const message of messages) {
				if (closed) break;
				if (message instanceof Error) throw message;
				yield message;
			}
		},
		close() { closed = true; },
		async interrupt() { closed = true; },
		async accountInfo() {
			return { email: `${accountLabel}@example.com`, subscriptionType: "max" };
		},
		async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET() {
			observed.usageProbes.push(accountLabel);
			return { subscription_type: "max", rate_limits_available: true, rate_limits: null };
		},
	};
}

function observedState() {
	return { usageProbes: [] };
}

function textEvents(events) {
	return events.filter((event) => event.type === "text_delta").map((event) => event.delta);
}

function bridgeStateFor(sessionId) {
	return runInRequestLane(sessionId, () => __testGetBridgeIntegrityState());
}

let notifications;
let emittedRateLimitEvents;
let diagDir;

function readDiagLog() {
	try { return readFileSync(process.env.CLAUDE_BRIDGE_DIAG_PATH, "utf8"); } catch { return ""; }
}

beforeEach(() => {
	process.env.CLAUDE_BRIDGE_STREAM_IDLE_TIMEOUT = "0";
	// Requests gate on credential presence; an env token is an
	// existence-only signal that never gets read.
	process.env.CLAUDE_CODE_OAUTH_TOKEN = "test-token";
	// Keep diagnostics out of the real user diag log — and readable for the
	// tests that assert on them (debug-env.mjs enabled the gating flag).
	diagDir = mkdtempSync(join(tmpdir(), "bridge-diag-"));
	process.env.CLAUDE_BRIDGE_DIAG_PATH = join(diagDir, "diag.log");
	resetStack();
	notifications = [];
	emittedRateLimitEvents = [];
	__testSetBridgeIntegrityState({
		sharedSession: null,
		ui: { notify: (message, level) => notifications.push({ message, level }) },
	});
	setExtensionApi({
		events: { emit: (name, payload) => emittedRateLimitEvents.push({ name, payload }) },
		appendEntry: () => {},
	});
});

afterEach(() => {
	delete process.env.CLAUDE_BRIDGE_STREAM_IDLE_TIMEOUT;
	delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
	delete process.env.CLAUDE_BRIDGE_DIAG_PATH;
	rmSync(diagDir, { recursive: true, force: true });
	__testSetSdkQueryFactory();
	setExtensionApi(undefined);
	resetStack();
	__testSetBridgeIntegrityState({ sharedSession: null, ui: null });
});

const STREAMED_TEXT = (text) => [
	{ type: "stream_event", event: { type: "message_start", message: { model: model.id, usage: { input_tokens: 1 } } } },
	{ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
	{ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } },
];
const COMPLETED_TEXT = (text) => [
	...STREAMED_TEXT(text),
	{ type: "stream_event", event: { type: "content_block_stop", index: 0 } },
	{ type: "stream_event", event: { type: "message_stop" } },
	{ type: "result", subtype: "success" },
];

describe("a request that fails, or recovers from a failure signal", () => {
	it("completes a rejected rate limit + streamed recovery exactly like a success", async () => {
		// A rejected five_hour rate_limit_event followed by
		// the SDK's own fallback-model recovery must yield ONE rate-limit
		// notification, NO trailing error event, and a persisted session.
		let calls = 0;
		__testSetSdkQueryFactory(() => {
			calls += 1;
			return fakeSdkQuery([
				{ type: "system", subtype: "init", session_id: "session-legacy" },
				{
					type: "rate_limit_event",
					rate_limit_info: {
						status: "rejected",
						rateLimitType: "five_hour",
						resetsAt: new Date(Date.now() + 60_000).toISOString(),
					},
				},
				...STREAMED_TEXT("recovered"),
				{ type: "result", subtype: "success", result: "recovered" },
			], "legacy", observedState());
		});

		const events = await collect(streamClaudeAgentSdk(model, context, { sessionId: "legacy-recovery" }));
		assert.equal(calls, 1);
		assert.deepEqual(textEvents(events), ["recovered"]);
		assert.equal(events.filter((event) => event.type === "error").length, 0);
		assert.equal(events.filter((event) => event.type === "done").length, 1);
		const rateLimitNotifies = notifications.filter((n) => n.message.includes(RATE_LIMIT_TOKEN));
		assert.equal(rateLimitNotifies.length, 1, "exactly one rate-limit toast");
		assert.equal(emittedRateLimitEvents.length, 1, "exactly one pi-claude:rate-limit event");
		const { sharedSession } = bridgeStateFor("legacy-recovery");
		assert.equal(sharedSession?.sessionId, "session-legacy", "session persisted on success");
		assert.equal(sharedSession?.needsRebuild, undefined);
	});

	it("surfaces usage-limit copy once and still persists the session", async () => {
		__testSetSdkQueryFactory(() => fakeSdkQuery([
			{ type: "system", subtype: "init", session_id: "session-legacy" },
			{ type: "result", subtype: "error_during_execution", errors: ["You've hit your weekly limit · resets Thursday 4am"] },
		], "legacy", observedState()));

		const events = await collect(streamClaudeAgentSdk(model, context, { sessionId: "legacy-usage-limit" }));
		const errors = events.filter((event) => event.type === "error");
		assert.equal(errors.length, 1);
		assert.match(errors[0].error.errorMessage, /weekly limit/);
		const { sharedSession } = bridgeStateFor("legacy-usage-limit");
		assert.equal(sharedSession?.sessionId, "session-legacy", "session persisted after usage-limit error");
	});

	it("never replays deferred user messages after a terminal failure", async () => {
		// Surfacing a terminal failure ends the Pi stream. A continuation query
		// spawned after that would run with its output invisible while its tool
		// side effects still execute — so the deferred-replay loop must not run.
		// The dropped steers must be dropped LOUDLY: the cursor already
		// advanced over them on the promise of replay, so the surviving record
		// must carry needsRebuild (rebuild re-imports them from Pi history) and
		// the drop must be diagnosed.
		let calls = 0;
		__testSetSdkQueryFactory(() => {
			calls += 1;
			return fakeQuery(async function* () {
				// Pi injected a steer mid-query; the provider path deferred it.
				ctx().deferredUserMessages.push({ text: "queued steer" });
				yield { type: "system", subtype: "init", session_id: "session-legacy" };
				for (const message of STREAMED_TEXT("partial work")) yield message;
				yield { type: "result", subtype: "error_max_turns", errors: ["max turns exceeded"] };
			});
		});

		const events = await collect(streamClaudeAgentSdk(model, context, { sessionId: "deferred-terminal" }));
		assert.equal(calls, 1, "no continuation query may be spawned after a surfaced failure");
		assert.equal(events.filter((event) => event.type === "error").length, 1);
		const { sharedSession } = bridgeStateFor("deferred-terminal");
		assert.equal(sharedSession?.sessionId, "session-legacy", "session record still persisted");
		assert.equal(sharedSession?.needsRebuild, true, "record with dropped steers behind its cursor must rebuild");
		const diag = readDiagLog();
		assert.match(diag, /deferred_user_messages_dropped/, "the drop must be diagnosed");
		// the entry records count + text length — never the steer's content.
		assert.doesNotMatch(diag, /queued steer/, "no user-authored text in the diagnostic");
		assert.match(diag, /"textLengths":\[12\]/, "the entry records the dropped steer's length");
	});

	it("keeps the original reply and the deferred continuation reply in Pi's completed message", async () => {
		let calls = 0;
		__testSetSdkQueryFactory(() => {
			if (calls++ > 0) return fakeSdkQuery(COMPLETED_TEXT("continuation reply"), "legacy", observedState());
			ctx().deferredUserMessages.push({ text: "steer" });
			return fakeSdkQuery([
				{ type: "system", subtype: "init", session_id: "session-legacy" },
				...COMPLETED_TEXT("first reply"),
			], "legacy", observedState());
		});
		const events = await collect(streamClaudeAgentSdk(model, context, { sessionId: "continuation-text" }));
		const done = events.find((event) => event.type === "done");
		assert.deepEqual(done.message.content.filter((block) => block.type === "text").map((block) => block.text), ["first reply", "continuation reply"]);
	});

	it("surfaces other non-success result subtypes as an explicit error and persists the session", async () => {
		// error_max_turns and error_during_execution must surface while session
		// bookkeeping remains intact.
		__testSetSdkQueryFactory(() => fakeSdkQuery([
			{ type: "system", subtype: "init", session_id: "session-legacy" },
			...STREAMED_TEXT("partial work"),
			{ type: "result", subtype: "error_max_turns", errors: ["max turns exceeded"] },
		], "legacy", observedState()));

		const events = await collect(streamClaudeAgentSdk(model, context, { sessionId: "legacy-max-turns" }));
		const errors = events.filter((event) => event.type === "error");
		assert.equal(errors.length, 1);
		assert.match(errors[0].error.errorMessage, /max turns/);
		const { sharedSession } = bridgeStateFor("legacy-max-turns");
		assert.equal(sharedSession?.sessionId, "session-legacy");
		assert.equal(sharedSession?.needsRebuild, undefined);
	});

	// Claude Code reports a limit as a synthetic assistant message, then a
	// success-labelled error result, then (usually) the iterator throws with
	// the same text. Streamed as a reply, it showed twice and counted as model
	// output.
	const notice = "You've hit your limit · resets 5pm";
	const carrier = { type: "assistant", error: "rate_limit", parent_tool_use_id: null, message: { id: "s1", model: "<synthetic>", role: "assistant", content: [{ type: "text", text: notice }], stop_reason: "stop_sequence", usage: { input_tokens: 0, output_tokens: 0 } } };
	const failed = {
		"the iterator throws": [{ type: "result", subtype: "success", is_error: true, result: notice }, new Error(`Claude Code returned an error result: ${notice}`)],
		"no throw follows": [{ type: "result", subtype: "success", is_error: true, result: notice }],
	};
	for (const [name, ending] of Object.entries(failed)) {
		it(`keeps Claude Code's failure notice off the stream and reports it once, as the error, when ${name}`, async () => {
			__testSetSdkQueryFactory(() => fakeSdkQuery([{ type: "system", subtype: "init", session_id: "session-legacy" }, carrier, ...ending], "legacy", observedState()));
			const events = await collect(streamClaudeAgentSdk(model, context, { sessionId: "legacy-synthetic" }));
			assert.deepEqual(events.map((event) => event.type), ["error"]);
			assert.ok(events[0].error.errorMessage.includes(notice), events[0].error.errorMessage);
			assert.deepEqual(events[0].error.content, []);
		});
	}

	it("reports a non-success result's own copy after the notice", async () => {
		__testSetSdkQueryFactory(() => fakeSdkQuery([
			{ type: "system", subtype: "init", session_id: "session-legacy" },
			carrier,
			{ type: "result", subtype: "error_during_execution", errors: ["You've hit your weekly limit · resets Thursday 4am"] },
		], "legacy", observedState()));
		const events = await collect(streamClaudeAgentSdk(model, context, { sessionId: "legacy-synthetic-limit" }));
		assert.deepEqual(events.map((event) => event.type), ["error"]);
		assert.match(events[0].error.errorMessage, /weekly limit/);
	});

	it("completes a reply that recovers after the notice, with no error", async () => {
		__testSetSdkQueryFactory(() => fakeSdkQuery([
			{ type: "system", subtype: "init", session_id: "session-legacy" },
			carrier,
			...COMPLETED_TEXT("recovered"),
			{ type: "result", subtype: "success", result: "recovered" },
		], "legacy", observedState()));
		const events = await collect(streamClaudeAgentSdk(model, context, { sessionId: "legacy-synthetic-recovery" }));
		assert.deepEqual(textEvents(events), ["recovered"]);
		assert.equal(events.filter((event) => event.type === "error").length, 0);
		assert.equal(events.filter((event) => event.type === "done").length, 1);
	});

	it("still reports the notice when the error result follows partial text", async () => {
		__testSetSdkQueryFactory(() => fakeSdkQuery([
			{ type: "system", subtype: "init", session_id: "session-legacy" },
			...STREAMED_TEXT("partial answer"),
			carrier,
			{ type: "result", subtype: "success", is_error: true, result: notice },
		], "legacy", observedState()));
		const events = await collect(streamClaudeAgentSdk(model, context, { sessionId: "legacy-synthetic-partial" }));
		assert.equal(events.at(-1).type, "error");
		assert.ok(events.at(-1).error.errorMessage.includes(notice), events.at(-1).error.errorMessage);
	});
});

describe("reentrant subagent queries and the shared session (C1)", () => {
	it("a foreign short context arriving mid-query never shrinks the parent cursor", async () => {
		// While a parent query is active, a reentrant subagent call routed through
		// this instance lands in the tool-result delivery path carrying ITS OWN
		// short conversation. Writing that context's length would shrink the
		// parent's cursor from 40 down to the foreign context's length.
		const parentRecord = { sessionId: "parent-session-0001", cursor: 40, cwd: "/parent" };
		runInRequestLane("parent", () => __testSetBridgeIntegrityState({ sharedSession: { ...parentRecord } }));
		let release;
		const gate = new Promise((resolve) => { release = resolve; });
		__testSetSdkQueryFactory(() => fakeQuery(async function* () {
			yield { type: "system", subtype: "init", session_id: "parent-live" };
			await gate; // hold the parent query active
			yield { type: "result", subtype: "success", result: "parent-done" };
		}));

		// Parent turn: fresh query, sets ctx().activeQuery. Rebuild is skipped
		// (single-message context → clean start), so the seeded record survives sync.
		const parentStream = streamClaudeAgentSdk(model, context, { sessionId: "parent" });
		assert.ok(parentStream);
		await new Promise((resolve) => setTimeout(resolve, 10));
		const before = JSON.stringify(bridgeStateFor("parent").sharedSession);

		// Reentrant call: a subagent's own short [user] conversation (empty text,
		// so nothing is queued for replay — this isolates the cursor guard).
		const subagentStream = streamClaudeAgentSdk(model, contextWithPrompt([
			{ role: "user", content: "", timestamp: Date.now() },
		]), { sessionId: "subagent" });
		assert.ok(subagentStream, "the reentrant call returns a stream");
		const after = bridgeStateFor("parent").sharedSession;
		assert.equal(JSON.stringify(after), before, "parent record must be byte-identical after the reentrant call");
		assert.equal(after?.cursor, 40, "cursor must not shrink to the foreign context's length");

		// Let the parent finish and the whole promise chain settle before the
		// factory is reset, so nothing floats into the next test. (The parent
		// stream itself is left unconsumed: the reentrant delivery re-pointed
		// rendering at the subagent's stream, which is part of what this guard
		// contains — the cursor and record stay correct regardless.)
		release();
		await new Promise((resolve) => setTimeout(resolve, 50));
	});

	it("a subagent-shaped fresh query gets no resume id from the parent record", async () => {
		// A subagent call can also arrive while no query is active (parent idle
		// between turns). Its short [user] context with the parent's large cursor
		// must not CLAMP into a REUSE plan for the parent's Claude session. The
		// plan rejects and the query runs as a clean one-shot.
		runInRequestLane("subagent", () => __testSetBridgeIntegrityState({ sharedSession: { sessionId: "parent-session-0002", cursor: 40, cwd: "/parent" } }));
		let queryOptions;
		__testSetSdkQueryFactory((input) => {
			queryOptions = input.options;
			return fakeSdkQuery([
				{ type: "system", subtype: "init", session_id: "subagent-child" },
				{ type: "result", subtype: "success", result: "subagent-answer" },
			], "legacy", observedState());
		});

		const events = await collect(streamClaudeAgentSdk(model, contextWithPrompt([
			{ role: "user", content: "subagent prompt", timestamp: Date.now() },
		]), { sessionId: "subagent" }));
		assert.equal(queryOptions.resume, undefined, "must not resume the parent's Claude session");
		assert.deepEqual(textEvents(events), ["subagent-answer"]);
	});
});

describe("stream-independent metadata capture (C3)", () => {
	it("keeps an executed tool turn sealed when a terminal failure arrives late", async () => {
		let releaseLateFailure;
		const toolStarted = new Promise((resolve) => { releaseLateFailure = resolve; });
		__testSetSdkQueryFactory(() => {
			let closed = false;
			return fakeQuery(async function* () {
				for (const message of [
					{ type: "stream_event", event: { type: "message_start", message: { id: "m1", model: model.id, usage: { input_tokens: 1 } } } },
					{ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call-1", name: "mcp__custom-tools__mytool", input: {} } } },
					{ type: "stream_event", event: { type: "content_block_stop", index: 0 } },
					{ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } } },
					{ type: "stream_event", event: { type: "message_stop" } },
				]) {
					if (closed) return;
					yield message;
				}
				await toolStarted;
				if (!closed) yield { type: "result", subtype: "error_during_execution", errors: ["internal server error"] };
			}, () => { closed = true; });
		});

		let executions = 0;
		const history = await runAgentLoop(
			[{ role: "user", content: "run it", timestamp: Date.now() }],
			{ messages: [], tools: [{
				name: "mytool", label: "My tool", description: "test tool", parameters: Type.Object({}),
				async execute() {
					executions++;
					releaseLateFailure();
					await new Promise((resolve) => setTimeout(resolve, 30));
					return { content: [{ type: "text", text: "REAL RESULT" }], details: {} };
				},
			}] },
			{ model, convertToLlm: (messages) => messages, shouldStopAfterTurn: () => true, sessionId: "late-failure-history" },
			() => {},
			undefined,
			streamClaudeAgentSdk,
		);
		await new Promise((resolve) => setTimeout(resolve, 25));

		const assistant = history.find((message) => message.role === "assistant");
		assert.equal(executions, 1);
		assert.equal(assistant.stopReason, "toolUse", "late failure must not mutate the delivered assistant");
	});

	it("prunes a partial tool call from an immediate usage-limit error", async () => {
		__testSetSdkQueryFactory(() => fakeSdkQuery([
			{ type: "stream_event", event: { type: "message_start", message: { id: "m1", model: model.id, usage: { input_tokens: 1 } } } },
			{ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "partial-call", name: "mytool", input: {} } } },
			{ type: "result", subtype: "error_during_execution", errors: ["You've hit your weekly limit · resets Thursday 4am"] },
		], "legacy", observedState()));

		const events = await collect(streamClaudeAgentSdk(model, context, { sessionId: "partial-usage-limit" }));
		const terminal = events.find((event) => event.type === "error");
		assert.deepEqual(terminal.error.content, []);
	});

	it("audits a connector result that arrives after the stream ended instead of 'unobserved'", async () => {
		const auditRecords = [];
		setConnectorCallAuditSink((record) => auditRecords.push(record));
		try {
			__testSetSdkQueryFactory(() => fakeSdkQuery([
				{ type: "system", subtype: "init", session_id: "session-conn" },
				{ type: "stream_event", event: { type: "message_start", message: { id: "m1", model: model.id, usage: { input_tokens: 1 } } } },
				// Child-executed connector call (not mirrored, does not end the turn)…
				{ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "conn-1", name: "mcp__claude_ai_Gmail__search_threads", input: {} } } },
				// …then a Pi tool call that DOES end the Pi turn.
				{ type: "stream_event", event: { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "call-1", name: "mytool", input: {} } } },
				{ type: "stream_event", event: { type: "content_block_stop", index: 1 } },
				{ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } } },
				{ type: "stream_event", event: { type: "message_stop" } },
				// Stream is ended; the connector's real result arrives late on a
				// `user` message and must still be observed and audited.
				{ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "conn-1", content: "found 3 threads" }] } },
				{ type: "result", subtype: "success", result: "done" },
			], "legacy", observedState()));

			await collect(streamClaudeAgentSdk(model, context, { sessionId: "late-connector-result" }));
			await new Promise((resolve) => setTimeout(resolve, 25));
			const record = auditRecords.find((entry) => entry.toolUseId === "conn-1");
			assert.ok(record, "the connector call must be audited");
			assert.equal(record.outcome, "ok", "the observed late result must not be recorded as unobserved");
		} finally {
			setConnectorCallAuditSink(undefined);
		}
	});
});

describe("the model Pi selected", () => {
	it("reaches Claude Code's options with its fallback model", async () => {
		const provider = buildNativeProvider(buildModels(getBuiltinModels("anthropic")), streamClaudeAgentSdk);
		const fableModel = provider.getModels()[0];
		assert.equal(fableModel.name, "Claude Fable 5.1");
		let queryOptions;
		__testSetSdkQueryFactory((input) => {
			queryOptions = input.options;
			return fakeSdkQuery([
				{ type: "system", subtype: "init", session_id: "fable-session" },
				{ type: "result", subtype: "success", result: "fable-first" },
			], "legacy", observedState());
		});

		await collect(provider.streamSimple(fableModel, context, { sessionId: "fable-ready" }));
		assert.equal(queryOptions.model, "claude-fable-5-1");
		assert.equal(queryOptions.fallbackModel, fallbackModelForPrimaryModel("claude-fable-5-1"));
	});
});
