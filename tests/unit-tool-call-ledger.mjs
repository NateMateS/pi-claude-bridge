/**
 * Tests for ToolCallLedger: pairing MCP handler invocations with the tool
 * calls a query recorded, and reporting result progress.
 * Uses the real module — no API calls, no extension activation.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { ToolCallLedger } from "../src/tool-call-ledger.ts";

describe("ToolCallLedger", () => {
	let calls;
	beforeEach(() => { calls = new ToolCallLedger(); });

	it("claim matches handler invocation by tool name and args, not stream position", () => {
		calls.record("call-read", "read", { path: "a.txt" });
		calls.record("call-grep", "grep", { pattern: "needle", path: "src" });

		const second = calls.claim("grep", { path: "src", pattern: "needle" });
		assert.equal(second.toolCallId, "call-grep");
		assert.equal(second.match, "tool-args");

		const first = calls.claim("read", { path: "a.txt" });
		assert.equal(first.toolCallId, "call-read");
		assert.equal(first.match, "tool-args");
	});

	it("claim handles same-tool parallel calls invoked out of stream order", () => {
		calls.record("read-a", "read", { path: "a.txt" });
		calls.record("read-b", "read", { path: "b.txt" });
		calls.record("grep-src", "grep", { path: "src", pattern: "needle" });
		calls.record("grep-tests", "grep", { path: "tests", pattern: "needle" });

		const readSecond = calls.claim("read", { path: "b.txt" });
		const grepSecond = calls.claim("grep", { pattern: "needle", path: "tests" });
		const readFirst = calls.claim("read", { path: "a.txt" });
		const grepFirst = calls.claim("grep", { path: "src", pattern: "needle" });

		assert.equal(readSecond.toolCallId, "read-b");
		assert.equal(grepSecond.toolCallId, "grep-tests");
		assert.equal(readFirst.toolCallId, "read-a");
		assert.equal(grepFirst.toolCallId, "grep-src");
		for (const claim of [readSecond, grepSecond, readFirst, grepFirst]) {
			assert.equal(claim.match, "tool-args");
			assert.equal(claim.ambiguous, false);
		}
	});

	it("claim refuses to fall back to a different tool type", () => {
		calls.record("bash-1", "bash", { command: "echo ok", timeout: 120 });

		const claim = calls.claim("write", { path: "out.txt", content: "ok" });

		assert.equal(claim.toolCallId, undefined);
		assert.equal(claim.match, "none");
		assert.equal(claim.available, 1);
		assert.equal(calls.claim("bash", { command: "echo ok", timeout: 120 }).toolCallId, "bash-1", "the refused claim left bash-1 claimable");
	});

	it("claim allows sole same-name call before arguments finalize", () => {
		calls.record("read-pending", "read", {});

		const claim = calls.claim("read", { path: "README.md" });

		assert.equal(claim.toolCallId, "read-pending");
		assert.equal(claim.match, "tool-name");
		assert.equal(claim.ambiguous, false);
	});

	it("claim takes the sole same-name call even when recorded args diverge", () => {
		// Recorded args = raw streamed input; handler args = zod-validated copy.
		// A stripped/extra key must not strand the only call this handler can be.
		calls.record("edit-1", "edit", { path: "a.ts", edits: [{ oldText: "x", newText: "y", stray: true }] });

		const claim = calls.claim("edit", { path: "a.ts", edits: [{ oldText: "x", newText: "y" }] });

		assert.equal(claim.toolCallId, "edit-1");
		assert.equal(claim.match, "tool-name");
		assert.equal(claim.argsMismatch, true);
		assert.equal(calls.claim("edit", { path: "a.ts", edits: [{ oldText: "x", newText: "y" }] }).match, "none", "edit-1 is taken");
	});

	it("claim still refuses when several same-name calls all mismatch", () => {
		calls.record("edit-a", "edit", { path: "a.ts", edits: [] });
		calls.record("edit-b", "edit", { path: "b.ts", edits: [] });

		const claim = calls.claim("edit", { path: "c.ts", edits: [] });

		assert.equal(claim.toolCallId, undefined);
		assert.equal(claim.match, "none");
		assert.equal(claim.available, 2);
	});

	it("parkQueued moves the queue aside and names tools across message resets", () => {
		calls.record("bash-lost", "bash", { command: "echo hi", timeout: 120 });
		calls.queued.set("bash-lost", { content: [{ type: "text", text: "hi" }] });
		calls.resetMessage(); // per-message records are cleared at a child-message boundary

		const progress = calls.progress();
		assert.equal(progress.queuedCount, 1);
		assert.deepEqual(progress.toolNames, [{ name: "bash", count: 1 }], "query-scoped names survive the reset");

		const stale = calls.parkQueued();
		assert.deepEqual(stale, [{ id: "bash-lost", toolName: "bash" }]);
		assert.equal(calls.queued.size, 0);
		assert.deepEqual(calls.parkQueued(), [], "second drain is empty");
	});

	it("progress reports teardown mismatch counts", () => {
		calls.record("t0", "read", { path: "a" });
		calls.record("t1", "grep", { pattern: "x" });
		calls.markDelivered("t0");
		calls.markResolved("t0");
		calls.queued.set("t1", { toolCallId: "t1", content: [{ type: "text", text: "queued" }] });
		calls.markDelivered("t1");

		const progress = calls.progress();
		assert.equal(progress.expectedCount, 2);
		assert.equal(progress.deliveredCount, 2);
		assert.equal(progress.resolvedCount, 1);
		assert.deepStrictEqual(progress.queuedIds, ["t1"]);
		assert.deepStrictEqual(progress.unresolvedIds, ["t1"]);
		assert.deepStrictEqual(progress.toolNames, [{ name: "grep", count: 1 }]);
	});

	it("progress reports unmatched result ids", () => {
		calls.record("t0", "read", { path: "a" });
		calls.markUnmatched("unknown-result");

		const progress = calls.progress();

		assert.deepStrictEqual(progress.unmatchedResultIds, ["unknown-result"]);
		assert.equal(progress.unmatchedResultCount, 1);
	});

	it("resetQuery leaves no earlier query's result for a new handler to take", () => {
		calls.queued.set("q1", { toolCallId: "q1", content: [{ type: "text", text: "stale" }] });
		calls.queued.set("p1", { toolCallId: "p1", content: [{ type: "text", text: "stale parked" }] });
		calls.parkQueued();
		calls.queued.set("q1", { toolCallId: "q1", content: [{ type: "text", text: "stale" }] });

		calls.resetQuery();

		assert.equal(calls.takeResult("q1"), undefined);
		assert.equal(calls.takeResult("p1"), undefined);
	});
});
