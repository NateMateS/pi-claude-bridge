// A Pi user message whose text comes in pieces (an extension split it: a
// shared opening, then a task of its own) reaches Claude Code as those
// pieces, so Anthropic can read a cache entry that ends at the opening,
// written by a request whose prompt was the opening alone. The bridge used to
// glue the pieces into one string, which no cache entry could end inside.
// It adds no cache mark of its own, and every other prompt goes as before.
// The fake Claude Code records the first message of each query's prompt.
import "./lib/debug-env.mjs";

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { streamClaudeAgentSdk } from "../src/index.ts";
import { userMessageToAnthropic } from "../src/convert.ts";
import { __testSetSdkQueryFactory } from "../src/sdk-query.ts";
import { planDeferredUserReplay } from "../src/tool-result-callback.ts";
import { extractUserPromptBlocks } from "../src/user-prompt.ts";
import { collect, fakeQuery, useClaudeDirTestEnv } from "./lib/stream-harness.mjs";
import { model } from "./lib/model.mjs";

useClaudeDirTestEnv("bridge-prompt-blocks-");

const SHARED = "Shared brief: the case every reviewer reads.";
const TASK = "Your task: review the risks.";
const SESSION = "prompt-blocks-session";
const system = { role: "system", content: "test system prompt", timestamp: 0 };
let clock = Date.now();
const user = (content) => ({ role: "user", content, timestamp: clock++ });
const text = (value, extra = {}) => ({ type: "text", text: value, ...extra });
const split = () => user([text(SHARED), text(TASK)]);
const image = { type: "image", data: "aGk=", mimeType: "image/png" };
const imageBlock = { type: "image", source: { type: "base64", media_type: "image/png", data: "aGk=" } };

/** A Claude Code that records each query's prompt (a string, or the first
 *  streamed message whole) and the session it resumes, and answers "OK". */
function installFakeClaudeCode() {
	const observed = { prompts: [], resumes: [] };
	__testSetSdkQueryFactory(({ prompt, options }) => fakeQuery(async function* () {
		observed.resumes.push(options.resume ?? null);
		observed.prompts.push(typeof prompt === "string" ? prompt : (await prompt[Symbol.asyncIterator]().next()).value);
		yield { type: "system", subtype: "init", session_id: options.resume ?? SESSION };
		yield { type: "stream_event", event: { type: "message_start", message: { id: `m${observed.prompts.length}`, model: model.id, usage: { input_tokens: 1 } } } };
		yield { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } };
		yield { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } } };
		yield { type: "stream_event", event: { type: "content_block_stop", index: 0 } };
		yield { type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } } };
		yield { type: "stream_event", event: { type: "message_stop" } };
		yield { type: "result", subtype: "success", session_id: options.resume ?? SESSION };
	}));
	return observed;
}

const streamed = (content, extra = {}) => ({ type: "user", message: { role: "user", content }, parent_tool_use_id: null, ...extra });

/** Sends one fresh request per context, each in a lane of its own. */
async function send(contexts) {
	const observed = installFakeClaudeCode();
	for (const [index, messages] of contexts.entries()) {
		const events = await collect(streamClaudeAgentSdk(model, { messages }, { sessionId: `blocks-${index}` }));
		assert.equal(events.at(-1).type, "done", JSON.stringify(events.at(-1)));
	}
	return observed.prompts;
}

describe("a message whose text comes in pieces", () => {
	it("reaches Claude Code as those pieces, in order, each with exactly its text and no cache mark", async () => {
		const marked = user([text(SHARED, { cacheControl: { type: "ephemeral" } }), text(TASK)]);
		assert.deepEqual(await send([[system, split()], [system, marked]]), [
			streamed([text(SHARED), text(TASK)]),
			streamed([text(SHARED), text(TASK)]),
		]);
	});

	it("is joined with the other messages and notes of its batch as an image prompt is: a blank text block between them", async () => {
		const cutOff = { role: "assistant", provider: "pi-claude", api: "anthropic", model: model.id, stopReason: "aborted", content: [], timestamp: 0 };
		assert.deepEqual(await send([[system, user("first"), cutOff, split(), user([text("last")])]]), [
			streamed([text("first"), text("\n\n"), text("[Request interrupted by user]"), text("\n\n"), text(SHARED), text(TASK), text("\n\n"), text("last")]),
		]);
	});

	it("is client-composed when a piece starts with a slash, so Claude Code does not run it as its own command", async () => {
		assert.deepEqual(await send([[system, user([text(SHARED), text("/tmp/notes.md is the file")])]]), [
			streamed([text(SHARED), text("/tmp/notes.md is the file")], { client_composed: true }),
		]);
	});

	it("keeps its images where they are, its text pieces each a block of their own, as before", async () => {
		assert.deepEqual(await send([[system, user([text(SHARED), image, text(TASK), text("")])]]), [
			streamed([text(SHARED), imageBlock, text(TASK)]),
		]);
	});

	it("leaves the session warm: the next prompt resumes it and goes alone", async () => {
		const observed = installFakeClaudeCode();
		const start = [system, split()];
		const first = await collect(streamClaudeAgentSdk(model, { messages: start }, { sessionId: "warm" }));
		const reply = first.find((event) => event.type === "done").message;
		const next = await collect(streamClaudeAgentSdk(model, { messages: [...start, reply, user("hello")] }, { sessionId: "warm" }));
		assert.equal(next.at(-1).type, "done");
		assert.deepEqual(observed.prompts, [streamed([text(SHARED), text(TASK)]), "hello"]);
		assert.deepEqual(observed.resumes, [null, SESSION], "the second query resumes the first one's session");
		const paths = [...readFileSync(process.env.CLAUDE_BRIDGE_DEBUG_PATH, "utf8").matchAll(/syncResult: path=([a-z-]+)/g)].map((match) => match[1]);
		assert.deepEqual(paths.slice(-2), ["clean-start", "reuse"], "its history digest matches, so the session is reused, not rebuilt");
	});

	it("is the same bytes as a rebuild imports it", () => {
		const message = user([text(SHARED), text("  "), text(TASK)]);
		assert.deepEqual(extractUserPromptBlocks([message]), userMessageToAnthropic(message).content);
	});

	it("goes to a running query as its pieces when Pi sends it mid-turn", () => {
		const plan = planDeferredUserReplay([split()]);
		assert.deepEqual(plan.blocks, [text(SHARED), text(TASK)]);
		assert.equal(plan.prompt, `${SHARED}\n${TASK}`);
	});
});

describe("every other prompt goes as before", () => {
	it("a string, one text block, or text with only empty or blank pieces besides it, as the same string", async () => {
		assert.deepEqual(await send([
			[system, user("hello")],
			[system, user([text("hello")])],
			[system, user([text("hello"), text("")])],
			[system, user([text("hello"), text("  \n")])],
			[system, user([text(""), text("hello"), text("")])],
			[system, user("first"), user([text("second")])],
		]), ["hello", "hello", "hello", "hello\n  \n", "hello", "first\n\nsecond"]);
	});

	it("a slash-led prompt as a client-composed string", async () => {
		assert.deepEqual(await send([[system, user([text("/review this")])]]), [streamed("/review this", { client_composed: true })]);
	});

	it("a mid-turn message in one piece as text, with no blocks", () => {
		const plan = planDeferredUserReplay([user([text("steer"), text("")])]);
		assert.equal(plan.blocks, null);
		assert.equal(plan.prompt, "steer");
	});
});
