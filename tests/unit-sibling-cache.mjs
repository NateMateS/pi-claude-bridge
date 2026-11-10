// Fresh queries started side by side share Anthropic's prompt cache. A cache
// entry is readable only once the response of the request that wrote it has
// begun, so siblings that all send at once each write the same tools and
// system prompt and read nothing. The first sibling goes at once; a later one
// starts Claude Code at once but delivers its prompt only when the first's
// response starts, the first's query ends, or a cap passes. The fake Claude
// Code logs when each prompt reaches it and when each response starts.
import "./lib/debug-env.mjs";

import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { afterEach, describe, it } from "node:test";
import { Type } from "typebox";

import { streamClaudeAgentSdk } from "../src/index.ts";
import { __testSetSdkQueryFactory } from "../src/sdk-query.ts";
import { __testResetSiblingGroups, __testSetSiblingHoldCapMs } from "../src/sibling-cache.ts";
import { collect, fakeQuery, tick, useClaudeDirTestEnv, waitFor } from "./lib/stream-harness.mjs";
import { model } from "./lib/model.mjs";

useClaudeDirTestEnv("bridge-sibling-cache-");
afterEach(() => __testSetSiblingHoldCapMs());

const READ = { name: "read_file", description: "Read a file", parameters: Type.Object({ path: Type.String() }) };
const system = (content = "the shared system prompt", tools = []) => ({ role: "system", content, toolsAdded: tools, timestamp: 0 });
const user = (text) => ({ role: "user", content: text, timestamp: Date.now() });

function deferred() {
	let resolve;
	const promise = new Promise((done) => { resolve = done; });
	return { promise, resolve };
}

/** The text of the first message an SDK prompt iterable yields, or undefined
 *  when it ends without one. */
async function firstPromptText(prompt) {
	for await (const message of prompt) {
		const content = message.message.content;
		return typeof content === "string" ? content : content.map((block) => block.text).join("");
	}
	return undefined;
}

/** A fake Claude Code. Each query reads its prompt (a held one waits), logs
 *  `prompt <text>`, then waits for the gate named by its text, if any; a gate
 *  resolved with "fail" ends the query without a response. Otherwise it logs
 *  `response <text>` and answers. `queries` gets each query's options and
 *  its prompt if it came as a string, `promptAt` when each prompt arrived. */
function installFakeClaudeCode({ log, gates = new Map(), queries = [], promptAt = new Map() }) {
	__testSetSdkQueryFactory(({ prompt, options }) => {
		queries.push({ options, text: typeof prompt === "string" ? prompt : undefined });
		const stopped = deferred();
		const sessionId = options.sessionId ?? options.resume;
		return fakeQuery(async function* () {
			yield { type: "system", subtype: "init", session_id: sessionId };
			const text = typeof prompt === "string" ? prompt : await Promise.race([firstPromptText(prompt), stopped.promise]);
			if (text === undefined) return;
			log.push(`prompt ${text}`);
			promptAt.set(text, Date.now());
			const gate = gates.get(text);
			if (gate && await Promise.race([gate.promise, stopped.promise]) !== "open") return;
			log.push(`response ${text}`);
			yield { type: "stream_event", event: { type: "message_start", message: { id: `m-${text}`, model: model.id, usage: { input_tokens: 1 } } } };
			yield { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } };
			yield { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `answer ${text}` } } };
			yield { type: "stream_event", event: { type: "content_block_stop", index: 0 } };
			yield { type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } } };
			yield { type: "stream_event", event: { type: "message_stop" } };
			yield { type: "result", subtype: "success", session_id: sessionId };
		}, () => stopped.resolve(undefined));
	});
	return { log, gates, queries, promptAt };
}

const logSize = () => { try { return statSync(process.env.CLAUDE_BRIDGE_DEBUG_PATH).size; } catch { return 0; } };
const debugSince = (offset) => readFileSync(process.env.CLAUDE_BRIDGE_DEBUG_PATH, "utf8").slice(offset);

const gated = (...names) => new Map(names.map((name) => [name, deferred()]));
const start = (sessionId, text, { sys = system(), signal } = {}) =>
	collect(streamClaudeAgentSdk(model, { messages: [sys, user(text)] }, { sessionId, ...(signal ? { signal } : {}) }));
const doneReason = (events) => events.find((event) => event.type === "done")?.reason ?? events.find((event) => event.type === "error")?.reason;

describe("fresh queries started side by side", () => {
	it("hold a later sibling's prompt until the first one's response starts, and never delay the first", async () => {
		const fake = installFakeClaudeCode({ log: [], gates: gated("first") });
		const logStart = logSize();
		const first = start("lane-1", "first");
		const second = start("lane-2", "second");
		await waitFor(() => fake.queries.length === 2, "both Claude Code children started");
		await waitFor(() => fake.log.includes("prompt first"), "the first prompt delivered at once");
		await tick(50);
		assert.deepEqual(fake.log, ["prompt first"], "the second prompt waits while the first has no response");
		assert.equal(fake.queries[0].text, "first", "the first goes as it always did");
		fake.gates.get("first").resolve("open");
		assert.equal(doneReason(await first), "stop");
		assert.equal(doneReason(await second), "stop");
		assert.deepEqual(fake.log, ["prompt first", "response first", "prompt second", "response second"]);

		// The group is warm now: a third sibling goes at once.
		const third = await start("lane-3", "third");
		assert.equal(doneReason(third), "stop");
		assert.equal(fake.queries[2].text, "third");
		const lines = debugSince(logStart);
		assert.match(lines, /sibling cache: leader of group [0-9a-f]{8}/);
		assert.match(lines, /sibling cache: held \d+ ms in group [0-9a-f]{8}, released: leader-responded/);
		assert.match(lines, /sibling cache: group [0-9a-f]{8} is warm, no hold/);
	});

	it("do not hold a query whose system prompt or tools differ", async () => {
		const fake = installFakeClaudeCode({ log: [], gates: gated("first") });
		const first = start("lane-1", "first");
		await waitFor(() => fake.log.includes("prompt first"), "the first prompt delivered");
		const same = start("lane-4", "same");
		const otherPrompt = start("lane-2", "other prompt", { sys: system("another system prompt") });
		const otherTools = start("lane-3", "other tools", { sys: system("the shared system prompt", [READ]) });
		assert.equal(doneReason(await otherPrompt), "stop");
		assert.equal(doneReason(await otherTools), "stop");
		assert.deepEqual(fake.log, ["prompt first", "prompt other prompt", "response other prompt", "prompt other tools", "response other tools"], "only the query with the same opening waits");
		fake.gates.get("first").resolve("open");
		assert.equal(doneReason(await first), "stop");
		assert.equal(doneReason(await same), "stop");
		assert.deepEqual(fake.log.slice(5), ["response first", "prompt same", "response same"]);
	});

	it("release a held sibling when the first one's query ends without a response", async () => {
		const fake = installFakeClaudeCode({ log: [], gates: gated("first") });
		const first = start("lane-1", "first");
		const second = start("lane-2", "second");
		await waitFor(() => fake.log.includes("prompt first"), "the first prompt delivered");
		await tick(30);
		assert.deepEqual(fake.log, ["prompt first"]);
		fake.gates.get("first").resolve("fail");
		await first;
		assert.equal(doneReason(await second), "stop");
		assert.deepEqual(fake.log, ["prompt first", "prompt second", "response second"]);
	});

	it("release a held sibling once the cap passes, while the first one still has no response", async () => {
		__testSetSiblingHoldCapMs(40);
		const fake = installFakeClaudeCode({ log: [], gates: gated("first") });
		const startedAt = Date.now();
		const first = start("lane-1", "first");
		const second = start("lane-2", "second");
		assert.equal(doneReason(await second), "stop");
		assert.deepEqual(fake.log, ["prompt first", "prompt second", "response second"], "the second went on its own");
		assert.ok(fake.promptAt.get("second") - startedAt >= 35, "the second waited out the cap");
		fake.gates.get("first").resolve("open");
		assert.equal(doneReason(await first), "stop");
	});

	it("end a held sibling that is aborted as an abort, without ever delivering its prompt", async () => {
		const fake = installFakeClaudeCode({ log: [], gates: gated("first") });
		const first = start("lane-1", "first");
		const abort = new AbortController();
		const second = start("lane-2", "second", { signal: abort.signal });
		await waitFor(() => fake.queries.length === 2 && fake.log.includes("prompt first"), "both started");
		abort.abort();
		const events = await second;
		assert.equal(doneReason(events), "aborted");
		fake.gates.get("first").resolve("open");
		assert.equal(doneReason(await first), "stop");
		await tick(20);
		assert.deepEqual(fake.log, ["prompt first", "response first"], "the aborted sibling's prompt never reached Claude Code");
	});

	it("never hold a query that resumes a Claude session", async () => {
		const fake = installFakeClaudeCode({ log: [], gates: gated("first") });
		// A finished first turn in lane-2, so its next prompt resumes.
		const sys = system();
		const opening = user("earlier");
		const turn = await collect(streamClaudeAgentSdk(model, { messages: [sys, opening] }, { sessionId: "lane-2" }));
		const reply = turn.find((event) => event.type === "done").message;
		fake.log.length = 0;
		// The warm group from that turn has to go, or nothing would wait anyway.
		__testResetSiblingGroups();

		const first = start("lane-1", "first");
		await waitFor(() => fake.log.includes("prompt first"), "the first prompt delivered");
		const fresh = start("lane-3", "fresh");
		const resumed = await collect(streamClaudeAgentSdk(model, { messages: [sys, opening, reply, user("later")] }, { sessionId: "lane-2" }));
		assert.equal(doneReason(resumed), "stop");
		assert.ok(fake.queries.at(-1).options.resume, "the second turn resumed its session");
		assert.deepEqual(fake.log, ["prompt first", "prompt later", "response later"], "the fresh sibling waits, the resumed query does not");
		fake.gates.get("first").resolve("open");
		assert.equal(doneReason(await first), "stop");
		assert.equal(doneReason(await fresh), "stop");
		assert.deepEqual(fake.log.slice(3), ["response first", "prompt fresh", "response fresh"]);
	});

	it("hold a sibling sent under the first one's session id, or with none, which runs in a lane of its own", async () => {
		// Parallel calls an extension makes under one session id, or none: the
		// second finds the lane busy and runs as its own query beside it.
		for (const sessionId of ["shared-session", undefined]) {
			__testResetSiblingGroups();
			const fake = installFakeClaudeCode({ log: [], gates: gated("first") });
			const first = start(sessionId, "first");
			await waitFor(() => fake.log.includes("prompt first"), "the first prompt delivered");
			const second = start(sessionId, "second");
			await waitFor(() => fake.queries.length === 2, "the second Claude Code child started");
			await tick(50);
			assert.deepEqual(fake.log, ["prompt first"], `the second waits while the first has no response (session ${sessionId})`);
			fake.gates.get("first").resolve("open");
			assert.equal(doneReason(await first), "stop");
			assert.equal(doneReason(await second), "stop");
			assert.deepEqual(fake.log, ["prompt first", "response first", "prompt second", "response second"]);
		}
	});

	it("never hold a fork request, even one that has no Claude session to copy and starts clean", async () => {
		const fake = installFakeClaudeCode({ log: [], gates: gated("first") });
		const first = start("lane-1", "first");
		await waitFor(() => fake.log.includes("prompt first"), "the first prompt delivered");
		const fresh = start("lane-2", "fresh");
		const fork = await collect(streamClaudeAgentSdk(model, { messages: [system(), user("fork")] }, {
			sessionId: "lane-3", cacheRetention: "none", headers: { "x-claude-bridge-fork": "1" },
		}));
		assert.equal(doneReason(fork), "stop");
		assert.equal(fake.queries.at(-1).options.resume, undefined, "the fork request started a new Claude session");
		assert.deepEqual(fake.log, ["prompt first", "prompt fork", "response fork"], "the fresh sibling waits, the fork request does not");
		fake.gates.get("first").resolve("open");
		assert.equal(doneReason(await first), "stop");
		assert.equal(doneReason(await fresh), "stop");
		assert.deepEqual(fake.log.slice(3), ["response first", "prompt fresh", "response fresh"]);
	});
});
