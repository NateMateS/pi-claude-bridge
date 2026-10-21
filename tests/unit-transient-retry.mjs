// A transient failure before Claude's first output in a request (an
// overloaded API, a dropped connection, a stalled stream) must reach Pi as an
// error its auto-retry takes (pi-ai isRetryableAssistantError). Pi's retry is
// a new run that drops the failed reply and sends the same history again
// (pi-coding-agent AgentSession._prepareRetry, then agent.continue()), so the
// retry must carry the conversation on exactly once: a prompt reaches Claude
// once, and a turn that ended at tool results goes on from those results.
import "./lib/debug-env.mjs";

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { createSession, getSessionPath, openSession } from "cc-session-io";
import { isRetryableAssistantError, Type } from "@earendil-works/pi-ai";
import { runAgentLoop } from "../node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-agent-core/dist/index.js";

import { streamClaudeAgentSdk } from "../src/index.ts";
import { __testSetSdkQueryFactory } from "../src/sdk-query.ts";
import { collect, fakeQuery, useClaudeDirTestEnv } from "./lib/stream-harness.mjs";
import { model } from "./lib/model.mjs";

const env = useClaudeDirTestEnv("bridge-transient-retry-");

const se = (event) => ({ type: "stream_event", event });
const reply = (text) => [
	se({ type: "message_start", message: { id: `m-${text}`, model: model.id, usage: { input_tokens: 1, output_tokens: 1 } } }),
	se({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
	se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }),
	se({ type: "content_block_stop", index: 0 }),
	se({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }),
	se({ type: "message_stop" }),
	{ type: "result", subtype: "success", result: text },
];
const toolTurn = (id) => [
	se({ type: "message_start", message: { id: `m-${id}`, model: model.id, usage: { input_tokens: 1 } } }),
	se({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name: "mcp__custom-tools__mytool", input: {} } }),
	se({ type: "content_block_stop", index: 0 }),
	se({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } }),
	se({ type: "message_stop" }),
];
// Claude Code reports an API failure as a synthetic assistant message, then a
// success-labelled error result.
const OVERLOADED = "API Error: 529 Overloaded";
const apiFailure = [
	{ type: "assistant", error: "overloaded", parent_tool_use_id: null, message: { id: "api-error", model: "<synthetic>", role: "assistant", content: [{ type: "text", text: OVERLOADED }], stop_reason: "stop_sequence", usage: { input_tokens: 0, output_tokens: 0 } } },
	{ type: "result", subtype: "success", is_error: true, result: OVERLOADED },
];

const sessionOf = (options) => options.resume ?? options.sessionId;
const transcriptText = (sessionId) => {
	const path = getSessionPath(sessionId, process.cwd(), env.dir);
	return existsSync(path) ? readFileSync(path, "utf8") : "";
};

describe("a transient failure before Claude answers a prompt", () => {
	it("is an error Pi retries, and the retry sends the prompt to Claude once", { timeout: 10_000 }, async () => {
		const sessionId = "transient-prompt";
		const queries = [];
		__testSetSdkQueryFactory(({ prompt, options }) => {
			const session = sessionOf(options);
			// What Claude would hold: the session's transcript as the query starts, then its prompt.
			queries.push({ options, prompt, transcript: transcriptText(session) });
			const n = queries.length;
			return fakeQuery(async function* () {
				yield { type: "system", subtype: "init", session_id: session };
				// Claude Code writes the prompt, and then the failure or the reply, to the transcript.
				const transcript = n === 1 ? createSession({ sessionId: session, projectPath: process.cwd(), claudeDir: env.dir }) : openSession({ sessionId: session, projectPath: process.cwd(), claudeDir: env.dir });
				transcript.addUserMessage(typeof prompt === "string" ? prompt : "(blocks)");
				if (n === 2) {
					transcript.addAssistantMessage([{ type: "text", text: OVERLOADED }], { model: "<synthetic>" });
					transcript.save();
					yield* apiFailure;
					return;
				}
				transcript.addAssistantMessage([{ type: "text", text: n === 1 ? "first answer" : "second answer" }]);
				transcript.save();
				yield* reply(n === 1 ? "first answer" : "second answer");
			});
		});
		const system = { role: "system", content: "test system prompt", timestamp: 0 };
		const first = { role: "user", content: "FIRST-QUESTION", timestamp: 1 };
		const opening = await collect(streamClaudeAgentSdk(model, { messages: [system, first] }, { sessionId }));
		assert.equal(opening.at(-1).type, "done");
		const history = [system, first, opening.at(-1).message, { role: "user", content: "SECOND-QUESTION", timestamp: 3 }];

		const failed = await collect(streamClaudeAgentSdk(model, { messages: history }, { sessionId }));
		const error = failed.at(-1).error;
		assert.equal(failed.at(-1).type, "error");
		assert.equal(error.errorMessage, OVERLOADED);
		assert.equal(isRetryableAssistantError(error), true, "Pi's auto-retry takes it");
		await new Promise((resolve) => setTimeout(resolve, 50));

		// Pi's retry: a new run, the failed reply dropped, the same history.
		const retry = await collect(streamClaudeAgentSdk(model, { messages: history }, { sessionId, signal: new AbortController().signal }));
		assert.equal(retry.at(-1).type, "done");
		assert.deepEqual(retry.at(-1).message.content.map((block) => block.text), ["second answer"]);
		assert.equal(queries.length, 3);
		const delivered = `${queries[2].transcript}\n${String(queries[2].prompt)}`;
		assert.equal(delivered.split("SECOND-QUESTION").length - 1, 1, "the retried prompt reaches Claude once");
		assert.equal(delivered.split("FIRST-QUESTION").length - 1, 1, "the earlier turn is still there, once");
		assert.match(delivered, /first answer/);
	});
});

describe("a transient failure before Claude answers tool results", () => {
	const MYTOOL = { name: "mytool", label: "My tool", description: "test tool", parameters: Type.Object({}) };

	/** Pi's real loop runs the opening prompt: Claude Code calls mytool, Pi
	 *  runs it and answers, and `afterResult` is what Claude Code does then.
	 *  Later queries answer "continued". */
	async function failAfterToolResult(sessionId, afterResult) {
		const queries = [];
		__testSetSdkQueryFactory(({ prompt, options }) => {
			queries.push({ options, prompt });
			if (queries.length > 1) {
				return fakeQuery(async function* () {
					yield { type: "system", subtype: "init", session_id: sessionOf(options) };
					yield* reply("continued");
				});
			}
			let wake;
			return fakeQuery(async function* () {
				yield { type: "system", subtype: "init", session_id: sessionOf(options) };
				yield* toolTurn("call-1");
				await options.mcpServers["custom-tools"].instance._registeredTools.mytool.handler({}, { _meta: { "claudecode/toolUseId": "call-1" } });
				yield* await afterResult(new Promise((resolve) => { wake = resolve; }));
			}, () => wake?.([]));
		});
		const history = await runAgentLoop(
			[{ role: "user", content: "run it", timestamp: Date.now() }],
			{ messages: [], tools: [{ ...MYTOOL, async execute() { return { content: [{ type: "text", text: "REAL RESULT" }], details: {} }; } }] },
			{ model, convertToLlm: (messages) => messages, sessionId },
			async () => {},
			new AbortController().signal,
			(m, context, options) => streamClaudeAgentSdk(m, context, options),
		);
		return { history, queries };
	}

	async function assertRetryContinues(sessionId, { history, queries }, errorPattern) {
		assert.deepEqual(history.filter((message) => message.role !== "system").map((message) => message.role), ["user", "assistant", "toolResult", "assistant"]);
		const failed = history.at(-1);
		assert.equal(failed.stopReason, "error");
		assert.match(failed.errorMessage, errorPattern);
		assert.equal(isRetryableAssistantError(failed), true, "Pi's auto-retry takes it");
		await new Promise((resolve) => setTimeout(resolve, 50));

		// Pi's retry: a new run, the failed reply dropped, the tool result last.
		const retry = await collect(streamClaudeAgentSdk(model, { messages: history.slice(0, -1) }, { sessionId, signal: new AbortController().signal }));
		const final = retry.at(-1).message ?? retry.at(-1).error;
		assert.equal(queries.length, 2, `the retry asks Claude to go on from the tool result (Pi got ${retry.at(-1).type}/${final.stopReason}, content ${JSON.stringify(final.content)})`);
		assert.equal(retry.at(-1).type, "done");
		assert.deepEqual(final.content.map((block) => block.text), ["continued"]);
	}

	it("an API error: Pi's retry goes on from the tool result instead of ending the turn empty", { timeout: 10_000 }, async () => {
		const sessionId = "transient-after-result";
		const run = await failAfterToolResult(sessionId, async () => apiFailure);
		await assertRetryContinues(sessionId, run, /529 Overloaded/);
	});

	it("a stalled stream: Pi's retry goes on from the tool result instead of ending the turn empty", { timeout: 10_000 }, async () => {
		process.env.CLAUDE_BRIDGE_STREAM_IDLE_TIMEOUT = "200ms";
		const sessionId = "stall-after-result";
		// Claude Code took the result, then the API never answers.
		const run = await failAfterToolResult(sessionId, (closed) => closed);
		await assertRetryContinues(sessionId, run, /stream idle timeout/);
	});
});
