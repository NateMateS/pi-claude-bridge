/**
 * Tests for extractAllToolResults: which tool results of a Pi context belong to
 * the current turn, with user and assistant messages interleaved.
 * Uses the real module — no API calls, no extension activation.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { extractAllToolResults as _extractAllToolResults } from "../src/extract-tool-results.js";

// Test wrapper: real extract returns { results, stopIdx }; tests only want results.
// Also unwraps converted content so assertions can check the original string.
function extractAllToolResults(messages) {
	const { results } = _extractAllToolResults(messages);
	// Unwrap [{type: "text", text: "foo"}] → "foo" so tests can compare raw.
	return results.map((r) => ({
		...r,
		content: Array.isArray(r.content) && r.content.length === 1 && r.content[0].type === "text"
			? r.content[0].text
			: r.content,
	}));
}

// extractAllToolResults must stop at an assistant boundary as well as a user boundary.
// In a multi-turn agentic loop (user → assistant → toolResult × N → assistant → toolResult × M),
// it collected ALL tool results from the entire conversation, not just the current turn.
// This fed stale results into the queue, causing result/tool_use mismatches.

describe("extractAllToolResults boundaries", () => {

	it("single turn: collects all tool results after assistant", async () => {
		const messages = [
			{ role: "user", content: "prompt" },
			{ role: "assistant", content: [{ type: "toolCall", name: "read", id: "t1" }, { type: "toolCall", name: "read", id: "t2" }] },
			{ role: "toolResult", toolCallId: "t1", content: "file1" },
			{ role: "toolResult", toolCallId: "t2", content: "file2" },
		];
		const results = extractAllToolResults(messages);
		assert.equal(results.length, 2);
		assert.equal(results[0].content, "file1");
		assert.equal(results[1].content, "file2");
	});

	it("multi-turn: only collects results from current turn, not previous", async () => {
		const messages = [
			{ role: "user", content: "prompt" },
			{ role: "assistant", content: [{ type: "toolCall", name: "read", id: "t1" }, { type: "toolCall", name: "read", id: "t2" }] },
			{ role: "toolResult", toolCallId: "t1", content: "file1-OLD" },
			{ role: "toolResult", toolCallId: "t2", content: "file2-OLD" },
			// Second turn
			{ role: "assistant", content: [{ type: "toolCall", name: "grep", id: "t3" }] },
			{ role: "toolResult", toolCallId: "t3", content: "grep-result-NEW" },
		];
		const results = extractAllToolResults(messages);
		assert.equal(results.length, 1, `expected 1 result (current turn), got ${results.length}`);
		assert.equal(results[0].content, "grep-result-NEW");
	});

	it("three turns: only last turn's results", async () => {
		const messages = [
			{ role: "user", content: "prompt" },
			{ role: "assistant", content: [{ type: "toolCall", id: "t1" }] },
			{ role: "toolResult", toolCallId: "t1", content: "turn1" },
			{ role: "assistant", content: [{ type: "toolCall", id: "t2" }] },
			{ role: "toolResult", toolCallId: "t2", content: "turn2" },
			{ role: "assistant", content: [{ type: "toolCall", id: "t3" }, { type: "toolCall", id: "t4" }] },
			{ role: "toolResult", toolCallId: "t3", content: "turn3a" },
			{ role: "toolResult", toolCallId: "t4", content: "turn3b" },
		];
		const results = extractAllToolResults(messages);
		assert.equal(results.length, 2);
		assert.equal(results[0].content, "turn3a");
		assert.equal(results[1].content, "turn3b");
	});
});

// Tests all permutations of non-toolResult messages appearing in contexts
// where extractAllToolResults needs to find tool results.
// pi can inject user messages (steer, followUp, orchestrator context)
// between tool_use and toolResult, breaking the backward walk.

describe("interleaved messages in tool result sequences", () => {
	it("user message at tail, no toolResult → finds none", () => {
		const messages = [
			{ role: "user", content: "prompt" },
			{ role: "assistant", content: [{ type: "toolCall", name: "read", id: "t1" }] },
			{ role: "user", content: "steer message" },
		];
		assert.equal(extractAllToolResults(messages).length, 0);
	});

	it("assistant → toolResult → user at tail → must find toolResult", async () => {
		const messages = [
			{ role: "user", content: "prompt" },
			{ role: "assistant", content: [{ type: "toolCall", name: "read", id: "t1" }] },
			{ role: "toolResult", toolCallId: "t1", content: "result" },
			{ role: "user", content: "steer arrived after result" },
		];
		const results = extractAllToolResults(messages);
		assert.equal(results.length, 1, `expected 1, got ${results.length}`);
		assert.equal(results[0].content, "result");
	});

	it("user message between 2 toolResults → must find both", async () => {
		const messages = [
			{ role: "user", content: "prompt" },
			{ role: "assistant", content: [{ type: "toolCall", id: "t1" }, { type: "toolCall", id: "t2" }] },
			{ role: "toolResult", toolCallId: "t1", content: "first" },
			{ role: "user", content: "injected" },
			{ role: "toolResult", toolCallId: "t2", content: "second" },
		];
		const results = extractAllToolResults(messages);
		assert.equal(results.length, 2, `expected 2, got ${results.length}`);
		assert.equal(results[0].content, "first");
		assert.equal(results[1].content, "second");
	});

	it("user message splits 5 toolResults (3 before, 2 after)", async () => {
		const messages = [
			{ role: "user", content: "prompt" },
			{ role: "assistant", content: [{ type: "toolCall", id: "t1" }, { type: "toolCall", id: "t2" }, { type: "toolCall", id: "t3" }, { type: "toolCall", id: "t4" }, { type: "toolCall", id: "t5" }] },
			{ role: "toolResult", toolCallId: "t1", content: "r1" },
			{ role: "toolResult", toolCallId: "t2", content: "r2" },
			{ role: "toolResult", toolCallId: "t3", content: "r3" },
			{ role: "user", content: "injected" },
			{ role: "toolResult", toolCallId: "t4", content: "r4" },
			{ role: "toolResult", toolCallId: "t5", content: "r5" },
		];
		const results = extractAllToolResults(messages);
		assert.equal(results.length, 5, `expected 5, got ${results.length}`);
		for (let i = 0; i < 5; i++) assert.equal(results[i].content, `r${i + 1}`);
	});

	it("multiple user messages interleaved with toolResults", async () => {
		const messages = [
			{ role: "user", content: "prompt" },
			{ role: "assistant", content: [{ type: "toolCall", id: "t1" }, { type: "toolCall", id: "t2" }, { type: "toolCall", id: "t3" }] },
			{ role: "toolResult", toolCallId: "t1", content: "r1" },
			{ role: "user", content: "steer 1" },
			{ role: "toolResult", toolCallId: "t2", content: "r2" },
			{ role: "user", content: "steer 2" },
			{ role: "toolResult", toolCallId: "t3", content: "r3" },
		];
		const results = extractAllToolResults(messages);
		assert.equal(results.length, 3, `expected 3, got ${results.length}`);
		for (let i = 0; i < 3; i++) assert.equal(results[i].content, `r${i + 1}`);
	});

	it("user message before every toolResult", async () => {
		const messages = [
			{ role: "user", content: "prompt" },
			{ role: "assistant", content: [{ type: "toolCall", id: "t1" }, { type: "toolCall", id: "t2" }] },
			{ role: "user", content: "steer 1" },
			{ role: "toolResult", toolCallId: "t1", content: "r1" },
			{ role: "user", content: "steer 2" },
			{ role: "toolResult", toolCallId: "t2", content: "r2" },
		];
		const results = extractAllToolResults(messages);
		assert.equal(results.length, 2, `expected 2, got ${results.length}`);
	});

	it("assistant message between toolResults → must find results after it", async () => {
		const messages = [
			{ role: "user", content: "prompt" },
			{ role: "assistant", content: [{ type: "toolCall", id: "t1" }, { type: "toolCall", id: "t2" }] },
			{ role: "toolResult", toolCallId: "t1", content: "old" },
			{ role: "assistant", content: [{ type: "text", text: "spurious" }] },
			{ role: "toolResult", toolCallId: "t2", content: "new" },
		];
		const results = extractAllToolResults(messages);
		assert.equal(results.length, 1);
		assert.equal(results[0].content, "new");
	});

	it("a user message after the first result still yields every result of the turn", async () => {
		const messages = [
			{ role: "user", content: "prompt" },
			{ role: "assistant", content: [{ type: "toolCall", id: "t1" }, { type: "toolCall", id: "t2" }, { type: "toolCall", id: "t3" }] },
			{ role: "toolResult", toolCallId: "t1", content: "r1" },
			{ role: "user", content: "injected" },
			{ role: "toolResult", toolCallId: "t2", content: "r2" },
			{ role: "toolResult", toolCallId: "t3", content: "r3" },
		];
		const results = extractAllToolResults(messages);
		assert.deepEqual(results.map((r) => r.toolCallId), ["t1", "t2", "t3"]);
	});

	it("multi-turn: user message in current turn only, previous turn clean", async () => {
		const messages = [
			{ role: "user", content: "prompt" },
			{ role: "assistant", content: [{ type: "toolCall", id: "t1" }] },
			{ role: "toolResult", toolCallId: "t1", content: "turn1-clean" },
			// Turn 2: has interleaved user message
			{ role: "assistant", content: [{ type: "toolCall", id: "t2" }, { type: "toolCall", id: "t3" }] },
			{ role: "toolResult", toolCallId: "t2", content: "turn2-r1" },
			{ role: "user", content: "steer" },
			{ role: "toolResult", toolCallId: "t3", content: "turn2-r2" },
		];
		const results = extractAllToolResults(messages);
		assert.equal(results.length, 2, `expected 2 (current turn only), got ${results.length}`);
		assert.equal(results[0].content, "turn2-r1");
		assert.equal(results[1].content, "turn2-r2");
	});

	it("isError propagates through interleaved user messages", async () => {
		const messages = [
			{ role: "user", content: "prompt" },
			{ role: "assistant", content: [{ type: "toolCall", id: "t1" }, { type: "toolCall", id: "t2" }] },
			{ role: "toolResult", toolCallId: "t1", content: "ok", isError: false },
			{ role: "user", content: "steer" },
			{ role: "toolResult", toolCallId: "t2", content: "failed", isError: true },
		];
		const results = extractAllToolResults(messages);
		assert.equal(results.length, 2);
		assert.equal(results[0].isError, false);
		assert.equal(results[1].isError, true);
	});
});

// --- Edge cases ---

describe("edge cases", () => {

	it("empty context returns empty", () => {
		assert.equal(extractAllToolResults([]).length, 0);
	});

	it("context with only user message returns empty", () => {
		assert.equal(extractAllToolResults([{ role: "user", content: "hello" }]).length, 0);
	});

	it("context with only toolResults (no assistant) returns all", () => {
		const messages = [
			{ role: "toolResult", toolCallId: "t1", content: "orphan1" },
			{ role: "toolResult", toolCallId: "t2", content: "orphan2" },
		];
		assert.equal(extractAllToolResults(messages).length, 2);
	});

	it("single toolResult returns it", () => {
		const messages = [
			{ role: "assistant", content: [{ type: "toolCall", id: "t1" }] },
			{ role: "toolResult", toolCallId: "t1", content: "only" },
		];
		const results = extractAllToolResults(messages);
		assert.equal(results.length, 1);
		assert.equal(results[0].content, "only");
	});

	it("consecutive user messages at tail with toolResult behind both", () => {
		const messages = [
			{ role: "assistant", content: [{ type: "toolCall", id: "t1" }] },
			{ role: "toolResult", toolCallId: "t1", content: "result" },
			{ role: "user", content: "steer 1" },
			{ role: "user", content: "steer 2" },
		];
		assert.equal(extractAllToolResults(messages).length, 1);
	});

	it("user message at tail with no toolResult and no assistant", () => {
		assert.equal(extractAllToolResults([{ role: "user", content: "steer into void" }]).length, 0);
	});

	it("assistant with tool_calls but no toolResults yet → empty", () => {
		const messages = [
			{ role: "user", content: "prompt" },
			{ role: "assistant", content: [{ type: "toolCall", id: "t1" }, { type: "toolCall", id: "t2" }] },
		];
		assert.equal(extractAllToolResults(messages).length, 0);
	});

	it("no tool results at end returns empty", () => {
		const messages = [
			{ role: "user", content: "prompt" },
			{ role: "assistant", content: [{ type: "text", text: "done" }] },
		];
		assert.equal(extractAllToolResults(messages).length, 0);
	});
});
