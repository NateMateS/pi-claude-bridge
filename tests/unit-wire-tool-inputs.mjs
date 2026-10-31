/**
 * Pi runs a tool call's input as the model sent it. Claude Code's display copy
 * of the input (the assistant message's content, and its own tools/call)
 * decodes a string's backslash-u-and-four-hex text into the character
 * (anthropics/claude-code#72957), so a call meant to write that text wrote the
 * character. The bridge takes the SDK message's wire_tool_inputs, else the
 * call's own streamed JSON when it parses whole, and the call ledger keeps the
 * display copy that Claude Code's tools/call is matched by.
 * Uses the real modules — no API calls, no extension activation.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { finalizeToolUseTurnFromMcpInvocation, processAssistantMessage, processStreamEvent, sentToolInput, wireToolInputsOf } from "../src/assistant-stream.ts";
import { ctx, resetStack } from "../src/query-state.ts";

const model = {
	api: "claude-bridge",
	provider: "pi-claude",
	id: "claude-haiku-4-5",
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const toolMap = new Map([["mcp__custom-tools__write", "write"]]);
const se = (event) => ({ type: "stream_event", event });
// The escape's six characters, built from character codes: in a Claude
// session, no layer may decode them on their way into this file.
const BS = String.fromCharCode(92);
const SENT = { path: "a.ts", content: `x = "${BS}u0041"` };
const SHOWN = { path: "a.ts", content: 'x = "A"' };

function installFakeStream(c) {
	const events = [];
	c.currentPiStream = { push: (event) => events.push(event), end: (result) => events.push({ type: "stream_end", result }) };
	return events;
}

/** The SDK's completed assistant copy: the display input in its content, the model's own beside it when Claude Code records it. */
function assistant(id, input, wire) {
	return {
		type: "assistant",
		message: { id: "msg_W", model: model.id, content: [{ type: "tool_use", id, name: "mcp__custom-tools__write", input }] },
		...(wire ? { wire_tool_inputs: wire } : {}),
	};
}

/** The stream opened the call and delivered `partialJson`, and Claude Code's completed copy arrives before its content_block_stop (the norm). */
function streamedCall(c, partialJson) {
	for (const event of [
		{ type: "message_start", message: { id: "msg_W", usage: { input_tokens: 10 } } },
		{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "mcp__custom-tools__write", input: {} } },
		{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: partialJson } },
	]) processStreamEvent(se(event), toolMap, model, c);
}

const piArgs = (c, id) => c.turnBlocks.find((b) => b.type === "toolCall" && b.id === id)?.arguments;

describe("Pi runs a tool call's input as the model sent it", () => {
	beforeEach(() => resetStack());

	it("takes wire_tool_inputs over the display copy; the ledger keeps the display copy and claims Claude Code's tools/call by it", () => {
		const c = ctx();
		c.resetTurnState(model);
		const events = installFakeStream(c);
		streamedCall(c, JSON.stringify(SENT).slice(0, 12));
		processAssistantMessage(assistant("t1", SHOWN, { t1: SENT }), model, toolMap, c);
		assert.deepEqual(piArgs(c, "t1"), SENT);
		assert.deepEqual(events.find((e) => e.type === "toolcall_end")?.toolCall.arguments, SENT, "what Pi is handed");
		assert.deepEqual(c.calls.args.get("t1"), SHOWN);
		const claim = c.calls.claim("write", SHOWN);
		assert.equal(claim.toolCallId, "t1");
		assert.equal(claim.match, "tool-args", "matched exactly, as before");
	});

	it("without wire_tool_inputs, takes the call's own streamed JSON once it parses whole", () => {
		const c = ctx();
		c.resetTurnState(model);
		installFakeStream(c);
		streamedCall(c, JSON.stringify(SENT));
		processAssistantMessage(assistant("t1", SHOWN), model, toolMap, c);
		assert.deepEqual(piArgs(c, "t1"), SENT);
		assert.deepEqual(c.calls.args.get("t1"), SHOWN);
	});

	it("a streamed JSON that isn't whole, and no wire copy, leaves the display copy as before", () => {
		const c = ctx();
		c.resetTurnState(model);
		installFakeStream(c);
		streamedCall(c, JSON.stringify(SENT).slice(0, 20));
		processAssistantMessage(assistant("t1", SHOWN), model, toolMap, c);
		assert.deepEqual(piArgs(c, "t1"), SHOWN);
	});

	it("a call no stream event opened takes wire_tool_inputs too", () => {
		const c = ctx();
		c.resetTurnState(model);
		installFakeStream(c);
		processAssistantMessage(assistant("t2", SHOWN, { t2: SENT }), model, toolMap, c);
		assert.deepEqual(piArgs(c, "t2"), SENT);
		assert.deepEqual(c.calls.args.get("t2"), SHOWN);
	});

	it("the grace finalize settles a call from its whole streamed JSON before the handler's display copy, and from the handler's copy when the JSON isn't whole", () => {
		const c = ctx();
		c.resetTurnState(model);
		installFakeStream(c);
		c.calls.record("t1", "write", {});
		c.turnBlocks.push({ type: "toolCall", id: "t1", name: "write", arguments: {}, partialJson: JSON.stringify(SENT), index: 0 });
		finalizeToolUseTurnFromMcpInvocation(c, "t1", "write", SHOWN);
		assert.deepEqual(piArgs(c, "t1"), SENT);
		assert.deepEqual(c.calls.args.get("t1"), SHOWN);

		resetStack();
		const d = ctx();
		d.resetTurnState(model);
		installFakeStream(d);
		d.calls.record("t3", "write", {});
		d.turnBlocks.push({ type: "toolCall", id: "t3", name: "write", arguments: {}, partialJson: '{"path":"a.t', index: 0 });
		finalizeToolUseTurnFromMcpInvocation(d, "t3", "write", SHOWN);
		assert.deepEqual(piArgs(d, "t3"), SHOWN);
	});

	it("reads the wire copy only from a well-formed map, in the order wire, whole stream, settled stream, display", () => {
		assert.equal(wireToolInputsOf(null), undefined);
		assert.equal(wireToolInputsOf({ wire_tool_inputs: [SENT] }), undefined);
		assert.deepEqual(wireToolInputsOf({ wire_tool_inputs: { t1: SENT } }), { t1: SENT });
		const block = { id: "t1", input: SHOWN };
		assert.deepEqual(sentToolInput(block, { t1: SENT }, { partialJson: "{}" }), SENT, "the wire copy first");
		assert.deepEqual(sentToolInput(block, { t1: "not a map" }, { partialJson: JSON.stringify(SENT) }), SENT, "then the whole streamed JSON");
		assert.deepEqual(sentToolInput(block, undefined, { arguments: SENT }), SENT, "then what the settled stream block holds");
		assert.deepEqual(sentToolInput(block, undefined, { partialJson: '{"pa' }), SHOWN, "else the display copy");
		assert.deepEqual(sentToolInput({ id: "t1" }, undefined), {});
	});
});
