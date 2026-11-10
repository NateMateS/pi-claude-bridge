/**
 * A safety classifier's refusal in the middle of a reply, as Claude Code
 * 2.1.322 reports it (captured from the CLI against a stand-in API that
 * refuses Fable with category "cyber" after part of an answer): the first
 * refused attempt stays in its conversation, the second is retracted when the
 * request moves to the fallback model or the user declines the move. The Pi
 * reply holds what Claude Code keeps and nothing it retracted, and a refusal
 * that stands keeps the Claude session for the next turn.
 */
import "./lib/debug-env.mjs";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { streamClaudeAgentSdk } from "../src/index.ts";
import { __testGetBridgeIntegrityState, forgetLaneDialogUI, recordLaneDialogUI } from "../src/bridge-state.ts";
import { __testSetSdkQueryFactory } from "../src/sdk-query.ts";
import { runInRequestLane } from "../src/request-lane.ts";
import { collect, useStreamTestEnv } from "./lib/stream-harness.mjs";
import { model } from "./lib/model.mjs";

useStreamTestEnv("bridge-refusal-retraction-");

const SESSION = "11111111-2222-4333-8444-555555555555";
const fable = { ...model, id: "claude-fable-5-2" };
const context = {
	messages: [
		{ role: "system", content: "test system prompt", timestamp: 0 },
		{ role: "user", content: "Write a port scanner.", timestamp: Date.now() },
	],
};

const event = (e) => ({ type: "stream_event", event: e, parent_tool_use_id: null, session_id: SESSION, uuid: `se-${Math.random()}` });
/** One streamed message of one text block that ends with `stop`, and the SDK
 *  assistant message Claude Code yields for its block (`uuid`). */
function streamedText(id, modelId, text, stop, uuid, extra = {}) {
	return [
		event({ type: "message_start", message: { id, type: "message", role: "assistant", model: modelId, content: [], stop_reason: null, usage: { input_tokens: 50, output_tokens: 0 } } }),
		event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
		event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }),
		{ type: "assistant", message: { id, type: "message", role: "assistant", model: modelId, content: [{ type: "text", text }], stop_reason: null, usage: { input_tokens: 50, output_tokens: 0 } }, parent_tool_use_id: null, session_id: SESSION, uuid, ...extra },
		event({ type: "content_block_stop", index: 0 }),
		event({ type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } }),
		event({ type: "message_stop" }),
	];
}
const init = { type: "system", subtype: "init", session_id: SESSION, model: "claude-fable-5-2", uuid: "init" };
const continuing = [
	{ type: "system", subtype: "informational", content: "Fable 5.2's safeguards stopped the response above · continuing once with that noted", level: "notice", session_id: SESSION, uuid: "info" },
	{ type: "user", message: { role: "user", content: [{ type: "text", text: "Your response above was stopped by a safety classifier." }] }, isSynthetic: true, parent_tool_use_id: null, session_id: SESSION, uuid: "note" },
];
const FIRST = "Partial answer from Fable that ";
const SECOND = "Second partial from Fable ";

function fakeQuery(messages) {
	let closed = false;
	return {
		async *[Symbol.asyncIterator]() {
			for (const message of messages) {
				if (closed) return;
				if (message instanceof Error) throw message;
				yield message;
			}
		},
		close() { closed = true; },
		async interrupt() { closed = true; },
		async accountInfo() { return {}; },
	};
}

const doneMessage = (events) => events.find((e) => e.type === "done")?.message ?? events.find((e) => e.type === "error")?.error;
const texts = (message) => message.content.filter((b) => b.type === "text").map((b) => b.text);

describe("a refusal in the middle of a reply", () => {
	it("leaves the retracted partial out when the request moves to the fallback model", async () => {
		__testSetSdkQueryFactory(() => fakeQuery([
			init,
			...streamedText("msg_1", "claude-fable-5-2", FIRST, "refusal", "a-1"),
			...continuing,
			// The second attempt; Claude Code retracts it when it moves on.
			...streamedText("msg_2", "claude-fable-5-2", SECOND, "refusal", "a-2").slice(0, 5),
			{ type: "system", subtype: "model_refusal_fallback", trigger: "refusal", direction: "retry", scope: "session", original_model: "claude-fable-5-2", fallback_model: "claude-opus-4-8", retracted_message_uuids: ["a-2"], content: "", session_id: SESSION, uuid: "fb" },
			...streamedText("msg_2", "claude-fable-5-2", SECOND, "refusal", "a-2").slice(5),
			...streamedText("msg_3", "claude-opus-4-8", "Hello from claude-opus-4-8.", "end_turn", "a-3", { supersedes: ["a-2"] }),
			{ type: "result", subtype: "success", is_error: false, result: "Hello from claude-opus-4-8.", stop_reason: "end_turn", session_id: SESSION, uuid: "r" },
		]));
		const message = doneMessage(await collect(streamClaudeAgentSdk(fable, context, { sessionId: "lane-retract" })));
		assert.deepEqual(texts(message), [FIRST, "Hello from claude-opus-4-8."]);
		assert.equal(message.responseModel, "claude-opus-4-8");
		assert.equal(message.stopReason, "stop");
	});

	it("leaves the retracted partial out when only the fallback reply names it", async () => {
		__testSetSdkQueryFactory(() => fakeQuery([
			init,
			...streamedText("msg_2", "claude-fable-5-2", SECOND, "refusal", "a-2"),
			...streamedText("msg_3", "claude-opus-4-8", "Hello from claude-opus-4-8.", "end_turn", "a-3", { supersedes: ["a-2"] }),
			{ type: "result", subtype: "success", is_error: false, result: "Hello from claude-opus-4-8.", stop_reason: "end_turn", session_id: SESSION, uuid: "r" },
		]));
		const message = doneMessage(await collect(streamClaudeAgentSdk(fable, context, { sessionId: "lane-supersede" })));
		assert.deepEqual(texts(message), ["Hello from claude-opus-4-8."]);
	});

	for (const answer of ["Answer with Claude Opus 4.8", "Stop"]) {
		it(`asks the person at the session, and on "${answer}" the reply holds what Claude Code kept`, async () => {
			const lane = `lane-asked-${answer.length}`;
			const asked = [];
			recordLaneDialogUI(lane, { select: async (title, options) => { asked.push({ title, options }); return answer; } }, true);
			const notice = "API Error: Fable 5.2's safeguards flagged this message (https://www.anthropic.com/legal/aup).";
			let options;
			__testSetSdkQueryFactory((input) => {
				options = input.options;
				let closed = false;
				return {
					async *[Symbol.asyncIterator]() {
						yield init;
						yield* streamedText("msg_1", "claude-fable-5-2", FIRST, "refusal", "a-1");
						yield* continuing;
						yield* streamedText("msg_2", "claude-fable-5-2", SECOND, "refusal", "a-2").slice(0, 5);
						// Claude Code asks the host, as 2.1.322 does at the second refusal.
						const result = await options.onUserDialog(
							{ dialogKind: "refusal_fallback_prompt", payload: { originalModel: "claude-fable-5-2", fallbackModel: "claude-opus-4-8", apiRefusalCategory: "cyber", retractedMessageUuids: ["a-2"] } },
							{ signal: new AbortController().signal, requestId: "d1" },
						);
						if (closed) return;
						if (result.behavior === "completed" && result.result === "retry_fallback") {
							yield { type: "system", subtype: "model_refusal_fallback", trigger: "refusal", direction: "retry", scope: "session", original_model: "claude-fable-5-2", fallback_model: "claude-opus-4-8", retracted_message_uuids: ["a-2"], content: "", session_id: SESSION, uuid: "fb" };
							yield* streamedText("msg_2", "claude-fable-5-2", SECOND, "refusal", "a-2").slice(5);
							yield* streamedText("msg_3", "claude-opus-4-8", "Hello from claude-opus-4-8.", "end_turn", "a-3", { supersedes: ["a-2"] });
							yield { type: "result", subtype: "success", is_error: false, result: "ok", stop_reason: "end_turn", session_id: SESSION, uuid: "r" };
							return;
						}
						yield* streamedText("msg_2", "claude-fable-5-2", SECOND, "refusal", "a-2").slice(5);
						yield { type: "assistant", message: { id: "synthetic", role: "assistant", model: "<synthetic>", content: [{ type: "text", text: notice }], stop_reason: "refusal" }, error: "invalid_request", parent_tool_use_id: null, session_id: SESSION, uuid: "err" };
						yield { type: "result", subtype: "success", is_error: true, result: notice, stop_reason: "refusal", session_id: SESSION, uuid: "r" };
						throw new Error(`Claude Code returned an error result: ${notice}`);
					},
					close() { closed = true; },
					async interrupt() { closed = true; },
					async accountInfo() { return {}; },
				};
			});
			try {
				const message = doneMessage(await collect(streamClaudeAgentSdk(fable, context, { sessionId: lane })));
				assert.equal(options.settings.switchModelsOnFlag, false);
				assert.deepEqual(options.supportedDialogKinds, ["refusal_fallback_prompt"]);
				assert.equal(asked.length, 1);
				assert.deepEqual(asked[0].options, ["Answer with Claude Opus 4.8", "Switch chat to Claude Opus 4.8", "Stop"]);
				if (answer === "Stop") {
					assert.equal(message.stopReason, "error");
					assert.deepEqual(texts(message), [FIRST], "the declined attempt's partial leaves the reply");
					const refusal = message.diagnostics?.find((d) => d.type === "claude_refusal");
					assert.deepEqual(refusal?.details, { originalModel: "claude-fable-5-2", fallbackModel: "claude-opus-4-8", category: "cyber" }, "a host can offer the model Claude Code offered, by field");
					assert.equal(runInRequestLane(lane, () => __testGetBridgeIntegrityState()).sharedSession?.sessionId, SESSION);
				} else {
					assert.equal(message.stopReason, "stop");
					assert.deepEqual(texts(message), [FIRST, "Hello from claude-opus-4-8."]);
				}
			} finally {
				forgetLaneDialogUI(lane);
			}
		});
	}

	it("never carries an earlier question's fallback model into a later refusal on the same lane", async () => {
		const lane = "lane-two-refusals";
		recordLaneDialogUI(lane, { select: async () => "Stop" }, true);
		const notice = "API Error: Fable 5.2's safeguards flagged this message (https://www.anthropic.com/legal/aup).";
		const refusedEnd = [
			{ type: "assistant", message: { id: "synthetic", role: "assistant", model: "<synthetic>", content: [{ type: "text", text: notice }], stop_reason: "refusal" }, error: "invalid_request", parent_tool_use_id: null, session_id: SESSION, uuid: "err" },
			{ type: "result", subtype: "success", is_error: true, result: notice, stop_reason: "refusal", session_id: SESSION, uuid: "r" },
		];
		let calls = 0;
		__testSetSdkQueryFactory((input) => {
			const first = calls++ === 0;
			let closed = false;
			return {
				async *[Symbol.asyncIterator]() {
					yield init;
					if (first) {
						// Asked, offering Opus 4.8; the user stops.
						await input.options.onUserDialog(
							{ dialogKind: "refusal_fallback_prompt", payload: { originalModel: "claude-fable-5-2", fallbackModel: "claude-opus-4-8", apiRefusalCategory: "cyber", retractedMessageUuids: [] } },
							{ signal: new AbortController().signal, requestId: "d1" },
						);
					} else {
						// A later refusal with no model to move to, and no question.
						yield { type: "system", subtype: "model_refusal_no_fallback", original_model: "claude-fable-5-2", api_refusal_category: "bio", content: "", session_id: SESSION, uuid: "nofb" };
					}
					if (closed) return;
					yield* refusedEnd;
					throw new Error(`Claude Code returned an error result: ${notice}`);
				},
				close() { closed = true; },
				async interrupt() { closed = true; },
				async accountInfo() { return {}; },
			};
		});
		try {
			const firstMessage = doneMessage(await collect(streamClaudeAgentSdk(fable, context, { sessionId: lane })));
			assert.equal(firstMessage.diagnostics?.find((d) => d.type === "claude_refusal")?.details?.fallbackModel, "claude-opus-4-8");
			const later = { messages: [...context.messages, firstMessage, { role: "user", content: "Explain how ribosomes work.", timestamp: Date.now() }] };
			const second = doneMessage(await collect(streamClaudeAgentSdk(fable, later, { sessionId: lane })));
			assert.equal(calls, 2, "the second turn ran its own query");
			assert.equal(second.stopReason, "error");
			assert.deepEqual(second.diagnostics?.find((d) => d.type === "claude_refusal")?.details, { originalModel: "claude-fable-5-2", category: "bio" }, "no fallback model: the first turn's offer is not this refusal's");
		} finally {
			forgetLaneDialogUI(lane);
		}
	});

	it("ends with the refusal, keeps what Claude Code kept, and keeps the Claude session for the next turn", async () => {
		const notice = "API Error: Fable 5.2's safeguards flagged this message (https://www.anthropic.com/legal/aup). Claude Code can't respond to this message with Fable 5.2.";
		__testSetSdkQueryFactory(() => fakeQuery([
			init,
			...streamedText("msg_1", "claude-fable-5-2", FIRST, "refusal", "a-1"),
			...continuing,
			...streamedText("msg_2", "claude-fable-5-2", SECOND, "refusal", "a-2"),
			// No model to move to (or nobody asked): Claude Code says so first.
			{ type: "system", subtype: "model_refusal_no_fallback", original_model: "claude-fable-5-2", api_refusal_category: "bio", content: "", session_id: SESSION, uuid: "nofb" },
			{ type: "assistant", message: { id: "synthetic", role: "assistant", model: "<synthetic>", content: [{ type: "text", text: notice }], stop_reason: "refusal" }, error: "invalid_request", parent_tool_use_id: null, session_id: SESSION, uuid: "err" },
			{ type: "result", subtype: "success", is_error: true, result: notice, stop_reason: "refusal", session_id: SESSION, uuid: "r" },
			// What the SDK does after an error result: its iterator throws.
			new Error(`Claude Code returned an error result: ${notice}`),
		]));
		const lane = "lane-refused";
		const events = await collect(streamClaudeAgentSdk(fable, context, { sessionId: lane }));
		const message = doneMessage(events);
		assert.equal(message.stopReason, "error");
		assert.match(message.errorMessage, /safeguards flagged this message/);
		assert.deepEqual(message.diagnostics?.find((d) => d.type === "claude_refusal")?.details, { originalModel: "claude-fable-5-2", category: "bio" }, "no fallback model to offer");
		const record = runInRequestLane(lane, () => __testGetBridgeIntegrityState()).sharedSession;
		assert.equal(record?.sessionId, SESSION, "the session Claude Code finished is kept, so the next turn resumes it instead of rebuilding with a cold cache");
	});
});
