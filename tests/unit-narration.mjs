// Claude 5 models send the notes they write to the user between tool calls as
// signed thinking blocks of their own; only the block kind in the signature
// tells them from reasoning. Pi gets such a note as a text block that keeps
// the signature in `textSignature`, and reasoning as thinking. A streamed
// thinking block is held until its signature arrives, unless it grows past the
// hold bound.
import "./lib/debug-env.mjs";

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { streamClaudeAgentSdk } from "../src/index.ts";
import { __testSetSdkQueryFactory } from "../src/sdk-query.ts";
import { narrationSignature, reasoningSignature, blockSignature } from "./lib/block-signature.mjs";
import { consumeLikePi } from "./lib/pi-frame-consumer.mjs";
import { fakeQuery, useStreamTestEnv } from "./lib/stream-harness.mjs";
import { model } from "./lib/model.mjs";

useStreamTestEnv("bridge-narration-");

const se = (event) => ({ type: "stream_event", event });
const context = () => ({
	messages: [
		{ role: "system", content: "test system prompt", timestamp: 0 },
		{ role: "user", content: "check the log", timestamp: Date.now() },
	],
});

/** A streamed thinking block: its deltas, Claude Code's completed copy of the
 *  message so far, its signature in two parts, and its stop. */
const thinkingBlock = (index, deltas, signature) => [
	se({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "" } }),
	...deltas.map((thinking) => se({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking } })),
	...(signature ? [
		se({ type: "content_block_delta", index, delta: { type: "signature_delta", signature: signature.slice(0, 10) } }),
		se({ type: "content_block_delta", index, delta: { type: "signature_delta", signature: signature.slice(10) } }),
	] : []),
	{ type: "assistant", message: { id: "msg-1", model: model.id, content: [{ type: "thinking", thinking: deltas.join(""), signature: signature ?? "" }] } },
	se({ type: "content_block_stop", index }),
];
const textBlock = (index, text) => [
	se({ type: "content_block_start", index, content_block: { type: "text", text: "" } }),
	se({ type: "content_block_delta", index, delta: { type: "text_delta", text } }),
	se({ type: "content_block_stop", index }),
];
const reply = (blocks, result = "Done.") => [
	{ type: "system", subtype: "init", session_id: "narration-session" },
	se({ type: "message_start", message: { id: "msg-1", model: model.id, usage: { input_tokens: 1, output_tokens: 1 } } }),
	...blocks,
	se({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } }),
	se({ type: "message_stop" }),
	{ type: "result", subtype: "success", session_id: "narration-session", result },
];

/** Fake Claude Code yielding `messages`; `before(message)` runs before each. */
function installFakeClaudeCode(messages, before = async () => {}) {
	__testSetSdkQueryFactory(() => fakeQuery(async function* () {
		for (const message of messages) {
			await before(message);
			yield message;
		}
	}));
}

/** Runs one request through Pi's real stream consumers and returns its events
 *  and the message Pi persists. */
async function runLikePi(sessionId, seen = []) {
	const stream = streamClaudeAgentSdk(model, context(), { sessionId });
	const run = await consumeLikePi((async function* () {
		for await (const event of stream) {
			seen.push(event);
			yield event;
		}
	})());
	const done = run.events.at(-1);
	assert.equal(done.type, "done", done.error?.errorMessage);
	for (const snapshot of [run.eagerSnapshot, run.laggedSnapshot]) {
		assert.deepEqual(snapshot.content.map((block) => block.type), done.message.content.map((block) => block.type), "Pi's frames carry every block, in order");
	}
	return { events: run.events, message: done.message };
}

/** The events Pi got for the block at `contentIndex`, as [type, text]. */
const eventsAt = (events, contentIndex) => events
	.filter((event) => event.contentIndex === contentIndex)
	.map((event) => [event.type, event.delta ?? event.content ?? ""]);

describe("a streamed thinking block", () => {
	it("reaches Pi as text with its signature when it is a progress note, and as thinking when it is reasoning", async () => {
		const REASONING = "The user wants the log checked.";
		const NOTE = "Checking the log first — then the config.\n\n";
		const noteSig = narrationSignature("note");
		const reasoningSig = reasoningSignature("reasoning");
		installFakeClaudeCode(reply([
			...thinkingBlock(0, [REASONING], reasoningSig),
			...thinkingBlock(1, ["Checking the log first", " — then the config.\n\n"], noteSig),
			...textBlock(2, "Done."),
		]));

		const { events, message } = await runLikePi("narration-stream");

		assert.deepEqual(message.content, [
			{ type: "thinking", thinking: REASONING, thinkingSignature: reasoningSig },
			{ type: "text", text: NOTE, textSignature: noteSig },
			{ type: "text", text: "Done." },
		]);
		assert.deepEqual(eventsAt(events, 1), [["text_start", ""], ["text_delta", NOTE], ["text_end", NOTE]], "the note streams as text, never as thinking");
		assert.deepEqual(eventsAt(events, 0), [["thinking_start", ""], ["thinking_delta", REASONING], ["thinking_end", REASONING]]);
	});

	it("that grows past the hold bound is released as thinking and streams live from then on", async () => {
		const head = "a".repeat(700);
		const crossing = "b".repeat(400);
		const sig = narrationSignature("long");
		const seen = [];
		let seenBeforeStop;
		installFakeClaudeCode(reply([
			...thinkingBlock(0, [head, crossing, " tail"], sig),
			...textBlock(1, "Done."),
		]), async (message) => {
			if (message.event?.type !== "content_block_stop" || message.event.index !== 0) return;
			// Let Pi consume everything the bridge has pushed so far.
			for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
			seenBeforeStop = eventsAt(seen, 0);
		});

		const { events, message } = await runLikePi("narration-bound", seen);

		assert.deepEqual(eventsAt(events, 0), [
			["thinking_start", ""],
			["thinking_delta", head + crossing],
			["thinking_delta", " tail"],
			["thinking_end", head + crossing + " tail"],
		], "held up to the bound, then streamed delta by delta");
		assert.deepEqual(seenBeforeStop, eventsAt(events, 0).slice(0, 3), "Pi had the block before it closed");
		assert.deepEqual(message.content[0], { type: "thinking", thinking: head + crossing + " tail", thinkingSignature: sig });
	});

	it("stays thinking when its signature names no kind, and when it never closes", async () => {
		const unreadable = [undefined, "not base64!", Buffer.from([0xff, 0xff, 0xff]).toString("base64"), blockSignature(undefined, "kindless")];
		installFakeClaudeCode(reply([
			...unreadable.flatMap((signature, index) => thinkingBlock(index, [`thought ${index}`], signature)),
			se({ type: "content_block_start", index: 4, content_block: { type: "thinking", thinking: "" } }),
			se({ type: "content_block_delta", index: 4, delta: { type: "thinking_delta", thinking: "cut off" } }),
		], ""));

		const { message } = await runLikePi("narration-fallback");

		assert.deepEqual(message.content.map((block) => [block.type, block.thinking]), [
			["thinking", "thought 0"], ["thinking", "thought 1"], ["thinking", "thought 2"], ["thinking", "thought 3"], ["thinking", "cut off"],
		]);
	});
});

describe("a completed message with no stream events", () => {
	it("reaches Pi with its progress note as text carrying the signature", async () => {
		const NOTE = "Reading the config.";
		const sig = narrationSignature("whole");
		installFakeClaudeCode([
			{ type: "system", subtype: "init", session_id: "narration-session" },
			{ type: "assistant", message: { id: "msg-1", model: model.id, content: [
				{ type: "thinking", thinking: NOTE, signature: sig },
				{ type: "text", text: "Done." },
			], usage: { input_tokens: 1, output_tokens: 5 } } },
			{ type: "result", subtype: "success", session_id: "narration-session", result: "Done." },
		]);

		const { message } = await runLikePi("narration-whole");

		assert.deepEqual(message.content, [
			{ type: "text", text: NOTE, textSignature: sig },
			{ type: "text", text: "Done." },
		]);
	});
});
