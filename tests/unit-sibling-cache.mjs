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
import { __testOwnedSessionIds } from "../src/session-ledger.ts";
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
const start = (sessionId, text, { sys = system(), signal, cacheRetention } = {}) =>
	collect(streamClaudeAgentSdk(model, { messages: [sys, user(text)] }, { sessionId, ...(signal ? { signal } : {}), ...(cacheRetention ? { cacheRetention } : {}) }));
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

// Fresh queries whose first prompts open with the same long text (a shared
// brief, then each one's own task) wait a short window for each other; then
// one warm-up query whose prompt is that opening, cache-marked, and a short
// tail goes first, and its first message_start releases them with their
// prompts split into [opening][own task], so each reads the opening the
// warm-up wrote. The fake Claude Code names each query by its prompt:
// "warm-up" for a brief alone or a prompt with a cache mark, else the
// prompt's last word.
// Prompts share from 4,096 characters; these briefs are about 5,700.
const BRIEF = `# Shared brief\n${"Every reviewer reads this paragraph before its own task.\n".repeat(100)}`;
const OTHER_BRIEF = `# Another brief\n${"An unrelated paragraph that opens a different job.\n".repeat(110)}`;
const task = (word, brief = BRIEF) => `${brief}Task: ${word}`;
/** A brief of exactly `length` characters, ending in a line break. */
const briefOf = (length) => `${"# Sized brief\n".padEnd(length - 1, "Every member reads this line.\n")}\n`;
const API_REFUSAL = "messages.1.content.0.cache_control.ttl: a ttl='1h' cache_control block must not come after a ttl='5m' cache_control block.";
const HOUR = { type: "ephemeral", ttl: "1h" };

/** A warm-up's prompt: `opening` with the cache mark `mark`, then one more
 *  text block, so the opening ends inside the message as a member's does. */
function assertWarmupPrompt(content, opening, mark = HOUR) {
	assert.ok(Array.isArray(content), "the warm-up's prompt goes as blocks");
	assert.deepEqual(content[0], { type: "text", text: opening, cache_control: mark }, "it opens with the marked opening");
	assert.equal(content.length, 2, "and one block after it");
	assert.equal(content[1].type, "text");
	assert.ok(content[1].text.trim().length > 0 && !content[1].cache_control, "an unmarked text after the opening");
}

async function firstPromptContent(prompt) {
	for await (const message of prompt) return message.message.content;
	return undefined;
}

function installSharingFake({ gates = new Map() } = {}) {
	const log = [];
	const queries = [];
	const name = (content, text) => text === BRIEF || text === OTHER_BRIEF || (Array.isArray(content) && content.some((block) => block.cache_control))
		? "warm-up"
		: text.slice(text.lastIndexOf(" ") + 1);
	__testSetSdkQueryFactory(({ prompt, options }) => {
		const entry = { options, content: undefined, label: undefined, stopped: false, at: undefined };
		queries.push(entry);
		const stopped = deferred();
		const sessionId = options.sessionId ?? options.resume;
		return fakeQuery(async function* () {
			yield { type: "system", subtype: "init", session_id: sessionId };
			const content = typeof prompt === "string" ? prompt : await Promise.race([firstPromptContent(prompt), stopped.promise]);
			if (content === undefined) return;
			entry.content = content;
			entry.at = Date.now();
			const text = typeof content === "string" ? content : content.map((block) => block.text).join("");
			const label = entry.label = name(content, text);
			log.push(`prompt ${label}`);
			const gate = gates.get(label);
			const opened = gate ? await Promise.race([gate.promise, stopped.promise]) : "open";
			if (opened === "throw") throw new Error("Claude Code failed");
			if (opened === "api400") {
				// What Claude Code and the SDK report when the API refuses the request.
				const refusal = `API Error: 400 ${API_REFUSAL}`;
				yield { type: "result", subtype: "success", is_error: true, result: refusal, session_id: sessionId };
				throw new Error(`Claude Code returned an error result: ${refusal}`);
			}
			if (opened !== "open") return;
			log.push(`response ${label}`);
			yield { type: "stream_event", event: { type: "message_start", message: { id: `m-${label}`, model: model.id, usage: { input_tokens: 1 } } } };
			if (entry.stopped) {
				log.push(`stopped ${label}`);
				return;
			}
			yield { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } };
			yield { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `answer ${label}` } } };
			yield { type: "stream_event", event: { type: "content_block_stop", index: 0 } };
			yield { type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } } };
			yield { type: "stream_event", event: { type: "message_stop" } };
			yield { type: "result", subtype: "success", session_id: sessionId };
		}, () => {
			entry.stopped = true;
			stopped.resolve(undefined);
		});
	});
	const query = (label) => queries.find((entry) => entry.label === label);
	return { log, gates, queries, query };
}

const split = (word, brief = BRIEF) => [{ type: "text", text: brief }, { type: "text", text: `Task: ${word}` }];
const whole = (word, brief = BRIEF) => [{ type: "text", text: task(word, brief) }];
const answers = (events) => events.filter((event) => event.type === "text_delta").map((event) => event.delta).join("");
/** A query's options minus what names that query alone or is code. */
const shaping = ({ sessionId: _s, mcpServers, spawnClaudeCodeProcess: _p, debug: _d, debugFile: _f, stderr: _e, hooks, ...rest }) =>
	JSON.stringify({ rest, servers: Object.keys(mcpServers ?? {}), hooks: Object.keys(hooks ?? {}) });

describe("fresh queries whose prompts open with the same long text", () => {
	it("send one warm-up of the shared opening first, then release every member split there at its first message_start", async () => {
		const fake = installSharingFake({ gates: gated("warm-up") });
		const logStart = logSize();
		const startedAt = Date.now();
		const sys = system("the shared system prompt", [READ]);
		const members = ["alpha", "bravo", "charlie"].map((word, i) => start(`lane-${i + 1}`, task(word), { sys }));
		await waitFor(() => fake.log.includes("prompt warm-up"), "the warm-up's prompt delivered");
		assert.deepEqual(fake.log, ["prompt warm-up"], "the members wait for the warm-up");
		const warmup = fake.query("warm-up");
		assert.ok(warmup.at - startedAt >= 140, "the warm-up went once the window closed");
		assertWarmupPrompt(warmup.content, BRIEF);
		assert.equal(fake.queries.length, 4, "three members and one warm-up");
		const member = fake.queries.find((entry) => entry !== warmup);
		const { CLAUDE_CODE_PROMPT_CACHE_TTL: warmupTtl, ...warmupEnv } = warmup.options.env;
		assert.equal(warmupTtl, "1h", "the warm-up asks Claude Code for one-hour marks, as its own mark is");
		assert.equal(member.options.env.CLAUDE_CODE_PROMPT_CACHE_TTL, undefined, "a member keeps Claude Code's policy");
		assert.equal(shaping({ ...warmup.options, env: warmupEnv }), shaping(member.options), "the warm-up runs with the members' options");
		assert.equal(warmup.options.cwd, member.options.cwd);
		const sessionIds = new Set(fake.queries.map((entry) => entry.options.sessionId));
		assert.equal(sessionIds.size, 4, "the warm-up has a Claude session of its own");
		assert.notEqual(warmup.options.mcpServers["custom-tools"].instance, member.options.mcpServers["custom-tools"].instance, "and a tool server of its own");

		// Late, while the warm-up is still in flight: held for it too.
		await tick(20);
		const late = start("lane-4", task("delta"), { sys });
		await waitFor(() => fake.queries.length === 5, "the late member's Claude Code started");
		await tick(30);
		assert.deepEqual(fake.log, ["prompt warm-up"]);

		fake.gates.get("warm-up").resolve("open");
		const events = await Promise.all([...members, late]);
		for (const [i, word] of ["alpha", "bravo", "charlie", "delta"].entries()) {
			assert.equal(doneReason(events[i]), "stop");
			assert.equal(answers(events[i]), `answer ${word}`, "only its own reply reaches Pi");
			assert.deepEqual(fake.query(word).content, split(word), `${word} went split at the opening`);
		}
		assert.deepEqual(fake.log.slice(0, 2), ["prompt warm-up", "response warm-up"], "the members went once the warm-up's response started");
		assert.ok(fake.log.includes("stopped warm-up"), "the warm-up was cut off at its first message_start");

		// The warm-up's Claude session is retired like any session no record holds.
		await waitFor(() => !__testOwnedSessionIds().includes(warmup.options.sessionId), "the warm-up's session retired");

		// After the warm-up responded: a later member is split and goes at once.
		const queriesBefore = fake.queries.length;
		const warm = await start("lane-5", task("echo"), { sys });
		assert.equal(doneReason(warm), "stop");
		assert.equal(fake.queries.length, queriesBefore + 1, "no new warm-up");
		assert.deepEqual(fake.query("echo").content, split("echo"));

		const lines = debugSince(logStart);
		assert.match(lines, /sibling cache: group [0-9a-f]{8} collected 3 long prompt\(s\) in \d+ ms: 3 sharing \d+ characters/);
		assert.match(lines, /sibling cache: warm-up of group [0-9a-f]{8} started with a \d+-character opening/);
		assert.match(lines, /sibling cache: warm-up of group [0-9a-f]{8} responded after \d+ ms; releasing 4 member\(s\)/);
		assert.match(lines, /sibling cache: held \d+ ms in group [0-9a-f]{8}, released: warm-up responded, split after \d+ characters/);
		assert.match(lines, /sibling cache: prompt opens with the warm \d+-character opening of group [0-9a-f]{8}, split and no hold/);
		assert.ok(!lines.includes("Every reviewer reads this paragraph"), "no prompt text in the debug log");
	});

	it("never wait for a window when the prompts are short", async () => {
		const fake = installSharingFake();
		const logStart = logSize();
		const startedAt = Date.now();
		const events = await Promise.all([start("lane-1", "short one"), start("lane-2", "short two")]);
		for (const each of events) assert.equal(doneReason(each), "stop");
		assert.equal(fake.queries.length, 2, "no warm-up");
		assert.ok(fake.query("one").at - startedAt < 140, "the first went at once");
		assert.deepEqual(fake.log, ["prompt one", "response one", "prompt two", "response two"], "the second waited for the first's response, as before");
		const lines = debugSince(logStart);
		assert.doesNotMatch(lines, /collect/);
		assert.match(lines, /sibling cache: leader of group/);
	});

	it("never wait for a window when the prompts hold 4,095 characters", async () => {
		const brief = briefOf(4_095 - "Task: one".length);
		const fake = installSharingFake();
		const logStart = logSize();
		const startedAt = Date.now();
		const events = await Promise.all([start("lane-1", task("one", brief)), start("lane-2", task("two", brief))]);
		for (const each of events) assert.equal(doneReason(each), "stop");
		assert.equal(task("one", brief).length, 4_095);
		assert.equal(fake.queries.length, 2, "no warm-up");
		assert.ok(fake.query("one").at - startedAt < 140, "the first went at once");
		assert.deepEqual(fake.query("two").content, whole("two", brief), "unsplit");
		assert.deepEqual(fake.log, ["prompt one", "response one", "prompt two", "response two"], "the second waited for the first's response, as before");
		assert.doesNotMatch(debugSince(logStart), /collect/);
	});

	it("share an opening of 4,096 characters between two members", async () => {
		const brief = briefOf(4_096);
		const fake = installSharingFake();
		const logStart = logSize();
		const events = await Promise.all([start("lane-1", task("alpha", brief)), start("lane-2", task("bravo", brief))]);
		for (const each of events) assert.equal(doneReason(each), "stop");
		assert.equal(brief.length, 4_096);
		assert.equal(fake.queries.length, 3, "two members and one warm-up");
		assertWarmupPrompt(fake.query("warm-up").content, brief);
		assert.deepEqual(fake.query("alpha").content, split("alpha", brief));
		assert.deepEqual(fake.query("bravo").content, split("bravo", brief));
		assert.match(debugSince(logStart), /collected 2 long prompt\(s\) in \d+ ms: 2 sharing 4096 characters/);
	});

	it("send a lone long prompt unsplit after one window, with no warm-up", async () => {
		const fake = installSharingFake();
		const logStart = logSize();
		const startedAt = Date.now();
		const events = await start("lane-1", task("alpha"));
		assert.equal(doneReason(events), "stop");
		assert.equal(fake.queries.length, 1, "no warm-up");
		assert.ok(fake.query("alpha").at - startedAt >= 140, "it waited out the window");
		assert.deepEqual(fake.query("alpha").content, whole("alpha"), "unsplit");
		const lines = debugSince(logStart);
		assert.match(lines, /collected 1 long prompt\(s\) in \d+ ms: no shared opening, 1 alone/);
		assert.match(lines, /sibling cache: leader of group/);
	});

	it("let the members that share an opening share it when another member opens differently", async () => {
		const fake = installSharingFake({ gates: gated("warm-up") });
		const members = [start("lane-1", task("alpha")), start("lane-2", task("other", OTHER_BRIEF)), start("lane-3", task("bravo"))];
		await waitFor(() => fake.log.includes("prompt warm-up") && fake.log.includes("prompt other"), "the warm-up and the unrelated member delivered");
		assertWarmupPrompt(fake.query("warm-up").content, BRIEF);
		assert.deepEqual(fake.query("other").content, whole("other", OTHER_BRIEF), "the unrelated member goes unsplit, as the group's leader");
		fake.gates.get("warm-up").resolve("open");
		for (const events of await Promise.all(members)) assert.equal(doneReason(events), "stop");
		assert.deepEqual(fake.query("alpha").content, split("alpha"));
		assert.deepEqual(fake.query("bravo").content, split("bravo"));
		assert.equal(fake.queries.length, 4);
	});

	for (const [what, how] of [["ends without a response", "fail"], ["fails", "throw"], ["passes the cap", "cap"]]) {
		it(`release the members unsplit when the warm-up ${what}`, async () => {
			if (how === "cap") __testSetSiblingHoldCapMs(60);
			const fake = installSharingFake({ gates: gated("warm-up") });
			const logStart = logSize();
			const members = [start("lane-1", task("alpha")), start("lane-2", task("bravo"))];
			await waitFor(() => fake.log.includes("prompt warm-up"), "the warm-up delivered");
			if (how !== "cap") fake.gates.get("warm-up").resolve(how);
			for (const events of await Promise.all(members)) assert.equal(doneReason(events), "stop");
			assert.deepEqual(fake.query("alpha").content, whole("alpha"));
			assert.deepEqual(fake.query("bravo").content, whole("bravo"));
			if (how === "cap") assert.ok(fake.query("warm-up").stopped, "a warm-up past the cap is cut off");
			const lines = debugSince(logStart);
			assert.match(lines, how === "cap" ? /warm-up of group [0-9a-f]{8} passed the cap/ : /warm-up of group [0-9a-f]{8} ended without a response/);
			assert.match(lines, new RegExp(`held \\d+ ms in group [0-9a-f]{8}, released: warm-up ${how === "cap" ? "cap" : "ended"}\n`));
			// Its opening is dropped: nothing ends there in the cache.
			const late = await start("lane-3", task("charlie"));
			assert.equal(doneReason(late), "stop");
			assert.deepEqual(fake.query("charlie").content, whole("charlie"));
		});
	}

	it("release the members unsplit when the API refuses the warm-up's request, and log the status and the field it names", async () => {
		const fake = installSharingFake({ gates: gated("warm-up") });
		const logStart = logSize();
		const members = [start("lane-1", task("alpha")), start("lane-2", task("bravo"))];
		await waitFor(() => fake.log.includes("prompt warm-up"), "the warm-up delivered");
		fake.gates.get("warm-up").resolve("api400");
		for (const events of await Promise.all(members)) assert.equal(doneReason(events), "stop");
		assert.deepEqual(fake.query("alpha").content, whole("alpha"));
		assert.deepEqual(fake.query("bravo").content, whole("bravo"));
		const lines = debugSince(logStart);
		assert.match(lines, /warm-up query [0-9a-f]{8} ended with an error result: API status 400, field messages\.1\.content\.0\.cache_control\.ttl\n/);
		assert.match(lines, /warm-up query [0-9a-f]{8} failed: Error, API status 400, field messages\.1\.content\.0\.cache_control\.ttl\n/);
		assert.match(lines, /warm-up of group [0-9a-f]{8} ended without a response/);
		assert.ok(!lines.includes("must not come after"), "nothing else of the API's text");
	});

	/** Runs `body` with `vars` in the bridge's process environment. */
	async function withEnv(vars, body) {
		Object.assign(process.env, vars);
		try {
			return await body();
		} finally {
			for (const key of Object.keys(vars)) delete process.env[key];
		}
	}

	const FIVE_MINUTES = { type: "ephemeral" };
	// The members here run on Haiku (tests/lib/model.mjs).
	for (const [what, cacheRetention, inherited, mark, added] of [
		["the request asks for the five-minute cache", "short", {}, FIVE_MINUTES, {}],
		["the bridge's process forces it, over a request for the one-hour cache", "long", { FORCE_PROMPT_CACHING_5M: "true" }, FIVE_MINUTES, {}],
		["CLAUDE_CODE_PROMPT_CACHE_TTL asks for five minutes, over a request for the one-hour cache", "long", { CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" }, FIVE_MINUTES, {}],
		["CLAUDE_CODE_PROMPT_CACHE_TTL asks for one hour", undefined, { CLAUDE_CODE_PROMPT_CACHE_TTL: " 1h " }, HOUR, {}],
		["CLAUDE_CODE_PROMPT_CACHE_TTL holds a value Claude Code ignores", undefined, { CLAUDE_CODE_PROMPT_CACHE_TTL: "2h" }, HOUR, { CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" }],
		["only another model's caching is off", undefined, { DISABLE_PROMPT_CACHING_OPUS: "1" }, HOUR, { CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" }],
	]) {
		it(`mark the warm-up's opening for ${mark.ttl ? "one hour" : "five minutes"} when ${what}`, () => withEnv(inherited, async () => {
			const fake = installSharingFake();
			const members = [start("lane-1", task("alpha"), { cacheRetention }), start("lane-2", task("bravo"), { cacheRetention })];
			for (const events of await Promise.all(members)) assert.equal(doneReason(events), "stop");
			const warmup = fake.query("warm-up");
			assertWarmupPrompt(warmup.content, BRIEF, mark);
			assert.deepEqual(warmup.options.env, { ...fake.query("alpha").options.env, ...added }, "the warm-up's child differs from a member's only by the lifetime it asks for");
			assert.deepEqual(fake.query("alpha").content, split("alpha"));
			assert.deepEqual(fake.query("bravo").content, split("bravo"));
		}));
	}

	for (const [what, vars] of [
		["prompt caching is off", { DISABLE_PROMPT_CACHING: "1" }],
		["prompt caching is off for the members' model family", { DISABLE_PROMPT_CACHING_HAIKU: "Yes" }],
	]) {
		it(`send long prompts with no window and no warm-up when ${what}`, () => withEnv(vars, async () => {
			const fake = installSharingFake();
			const logStart = logSize();
			const startedAt = Date.now();
			const events = await Promise.all([start("lane-1", task("alpha"), { cacheRetention: "long" }), start("lane-2", task("bravo"), { cacheRetention: "long" })]);
			for (const each of events) assert.equal(doneReason(each), "stop");
			assert.equal(fake.queries.length, 2, "no warm-up");
			assert.ok(fake.query("alpha").at - startedAt < 140, "the first went at once");
			// A leader's prompt goes as a string, a held one's as one block.
			const asBlocks = (content) => typeof content === "string" ? [{ type: "text", text: content }] : content;
			assert.deepEqual(asBlocks(fake.query("alpha").content), whole("alpha"), "unsplit");
			assert.deepEqual(asBlocks(fake.query("bravo").content), whole("bravo"), "unsplit");
			const lines = debugSince(logStart);
			assert.match(lines, /sibling cache: prompt caching is off for this query, so its opening is not shared/);
			assert.doesNotMatch(lines, /collect/);
		}));
	}

	it("split a member's first text block and keep its image after it, and send a member whose own part starts with a slash unsplit", async () => {
		const fake = installSharingFake();
		const image = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
		const withImage = { role: "user", content: [{ type: "text", text: task("picture") }, image], timestamp: Date.now() };
		const members = [
			start("lane-1", task("alpha")),
			collect(streamClaudeAgentSdk(model, { messages: [system(), withImage] }, { sessionId: "lane-2" })),
			start("lane-3", `${BRIEF}/review slashed`),
		];
		for (const events of await Promise.all(members)) assert.equal(doneReason(events), "stop");
		assertWarmupPrompt(fake.query("warm-up").content, BRIEF);
		assert.deepEqual(fake.query("alpha").content, split("alpha"));
		assert.deepEqual(fake.query("picture").content, [...split("picture"), { type: "image", source: { type: "base64", media_type: "image/png", data: "aW1hZ2U=" } }], "the image stays after the split text");
		assert.deepEqual(fake.query("slashed").content, [{ type: "text", text: `${BRIEF}/review slashed` }], "a rest that starts with a slash would make the prompt slash-led");
	});

	it("end a member aborted in the window or while held for the warm-up as an abort, and release the others", async () => {
		const fake = installSharingFake({ gates: gated("warm-up") });
		const inWindow = new AbortController();
		const whileHeld = new AbortController();
		const alpha = start("lane-1", task("alpha"), { signal: inWindow.signal });
		const bravo = start("lane-2", task("bravo"), { signal: whileHeld.signal });
		const charlie = start("lane-3", task("charlie"));
		const delta = start("lane-4", task("delta"));
		await waitFor(() => fake.queries.length === 4, "every member's Claude Code started");
		inWindow.abort();
		assert.equal(doneReason(await alpha), "aborted");
		await waitFor(() => fake.log.includes("prompt warm-up"), "the warm-up delivered");
		whileHeld.abort();
		assert.equal(doneReason(await bravo), "aborted");
		fake.gates.get("warm-up").resolve("open");
		assert.equal(doneReason(await charlie), "stop");
		assert.equal(doneReason(await delta), "stop");
		await tick(20);
		assert.ok(!fake.log.includes("prompt alpha") && !fake.log.includes("prompt bravo"), "the aborted members' prompts never reached Claude Code");
		assert.deepEqual(fake.query("charlie").content, split("charlie"));
	});
});
