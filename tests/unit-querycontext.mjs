/**
 * Tests for the QueryContext class and the lane's current context.
 * Exercises turn state resets and context pinning using the real module — no
 * API calls, no extension activation. Tool-call matching is in
 * unit-tool-call-ledger.mjs.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { ctx, detachContext, resetStack } from "../src/query-state.js";

const fakeModel = { api: "anthropic", provider: "anthropic", id: "test-model" };

describe("QueryContext class", () => {
	beforeEach(() => resetStack());

	it("turnBlocks throws before resetTurnState", () => {
		assert.throws(() => ctx().turnBlocks, /turnBlocks accessed before resetTurnState/);
	});

	it("turnBlocks reflects turnOutput.content after resetTurnState", () => {
		ctx().resetTurnState(fakeModel);
		assert.ok(Array.isArray(ctx().turnBlocks));
		assert.strictEqual(ctx().turnBlocks.length, 0);

		ctx().turnBlocks.push({ type: "text", text: "hello" });
		assert.strictEqual(ctx().turnOutput.content.length, 1);
		assert.strictEqual(ctx().turnOutput.content[0].text, "hello");
		// Same array reference
		assert.strictEqual(ctx().turnBlocks, ctx().turnOutput.content);
	});

	it("resetTurnState preserves active tool tracking across result-delivery callbacks", () => {
		ctx().calls.turnIds = ["id1", "id2"];
		ctx().calls.record("id1", "read", { path: "a" });
		ctx().calls.markDelivered("id1");
		ctx().resetTurnState(fakeModel);

		assert.deepStrictEqual(ctx().calls.turnIds, ["id1", "id2"]);
		assert.deepStrictEqual(ctx().calls.turnCalls.map((call) => call.id), ["id1"]);
		assert.deepStrictEqual(ctx().calls.progress().deliveredIds, ["id1"]);
	});

	it("resetToolTracking clears tool-call matching state for a new assistant message", () => {
		ctx().calls.record("id1", "read", { path: "a" });
		ctx().calls.markDelivered("id1");
		ctx().calls.markResolved("id1");
		ctx().resetToolTracking();

		assert.deepStrictEqual(ctx().calls.turnIds, []);
		assert.deepStrictEqual(ctx().calls.turnCalls, []);
		assert.strictEqual(ctx().calls.progress().deliveredCount, 0);
		assert.strictEqual(ctx().calls.progress().resolvedCount, 0);
	});
});

describe("context pinning (MCP handler closure pattern)", () => {
	beforeEach(() => resetStack());

	it("a captured context stays valid after a quarantine hands the lane to a new context", () => {
		ctx().activeQuery = { id: "aborted" };
		ctx().calls.record("old-tool", "read", { path: "old.txt" });
		ctx().calls.waiting.set("old-tool", { toolName: "read", resolve: () => {} });
		ctx().detachedFromSharedSession = true;

		// A handler captures its query's context, then the query is quarantined.
		const captured = ctx();
		detachContext(captured);
		assert.notStrictEqual(ctx(), captured);
		assert.strictEqual(ctx().activeQuery, null, "the next query starts on a clean context");
		assert.strictEqual(ctx().calls.waiting.size, 0);
		assert.strictEqual(ctx().detachedFromSharedSession, true, "a late orphaned result stays attributed to the detached query");

		// The next query's state and the captured one stay apart.
		ctx().activeQuery = { id: "next" };
		ctx().calls.record("new-tool", "read", { path: "new.txt" });
		captured.calls.markDelivered("old-tool");
		captured.calls.markResolved("old-tool");
		assert.equal(captured.calls.progress().resolvedCount, 1);
		assert.equal(ctx().calls.progress().resolvedCount, 0);
		assert.deepStrictEqual(ctx().calls.progress().missingDeliveredIds, ["new-tool"]);
		assert.strictEqual(captured.calls.waiting.size, 1);

		// Detaching an already replaced context is a no-op.
		const next = ctx();
		detachContext(captured);
		assert.strictEqual(ctx(), next);
	});
});
