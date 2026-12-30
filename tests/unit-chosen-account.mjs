// A program with several Claude accounts names one per Pi session in
// CLAUDE_BRIDGE_ACCOUNT. No prompt may reach Claude Code in such a session
// before Claude Code has said that it uses that account's sign-in, whatever
// starts the query. Without the variable nothing changes.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import { ACCOUNT_CHECK_EVENT, registerAccountCheck } from "../src/account-check.ts";
import { __testSetBridgeIntegrityState, setExtensionApi } from "../src/bridge-state.ts";
import { __testSetAccountAnswerTimeoutMs } from "../src/chosen-account.ts";
import { streamClaudeAgentSdk } from "../src/index.ts";
import { PLAN_USAGE_EVENT } from "../src/plan-usage.ts";
import { buildClaudeQueryOptions } from "../src/query-options.ts";
import { resetStack } from "../src/query-state.ts";
import { __testSetSdkQueryFactory, sdkQuery } from "../src/sdk-query.ts";
import { __testCancelAllScheduledSessionPersistence } from "../src/session-persistence.ts";
import { model } from "./lib/model.mjs";
import { tick, waitFor } from "./lib/stream-harness.mjs";

const KEYS = ["PI_CODING_AGENT_DIR", "CLAUDE_BRIDGE_ISOLATED", "CLAUDE_CONFIG_DIR", "CLAUDE_BRIDGE_ACCOUNT", "CLAUDE_BRIDGE_STREAM_IDLE_TIMEOUT", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_PROFILE", "ANTHROPIC_FEDERATION_RULE_ID", "CLAUDE_CODE_USE_BEDROCK", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_CONFIG_DIR", "CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG"];
const saved = new Map(KEYS.map((key) => [key, process.env[key]]));
const OWN = { email: "you@example.com", organization: "You", subscriptionType: "Claude Max", apiProvider: "firstParty" };

let root;
let folder;
let events;
let children;
/** What the next children answer, and what they send once they have a prompt. */
let answer;
let reply;

function signIn({ email = OWN.email, organizationName = OWN.organization, account = "acc-1", organization = "org-1" } = {}) {
	writeFileSync(join(folder, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: account, organizationUuid: organization, emailAddress: email, organizationName } }));
}

/** A stand-in for Claude Code that records each prompt it is handed. */
function fakeClaudeCode({ prompt, options }) {
	const child = { options, prompts: [], closed: false };
	children.push(child);
	let close;
	const closed = new Promise((resolve) => { close = resolve; });
	return {
		async *[Symbol.asyncIterator]() {
			const input = typeof prompt === "string" ? (async function* () { yield { message: { content: prompt } }; })() : prompt[Symbol.asyncIterator]();
			const first = await Promise.race([input.next(), closed.then(() => ({ done: true }))]);
			if (first.done) return;
			child.prompts.push(first.value.message.content);
			yield* reply(child);
		},
		async accountInfo() { return typeof answer === "function" ? answer(child) : answer; },
		close() { child.closed = true; close(); },
		async interrupt() {},
	};
}

async function* answers() {
	yield { type: "system", subtype: "init", session_id: "22222222-2222-4222-8222-222222222222" };
	yield { type: "assistant", message: { content: [{ type: "text", text: "hello" }] } };
	yield { type: "result", subtype: "success", result: "hello" };
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "bridge-chosen-account-"));
	folder = join(root, "claude");
	mkdirSync(folder);
	mkdirSync(join(root, "project"));
	for (const key of KEYS) delete process.env[key];
	Object.assign(process.env, { PI_CODING_AGENT_DIR: root, CLAUDE_BRIDGE_ISOLATED: "1", CLAUDE_CONFIG_DIR: folder, CLAUDE_BRIDGE_ACCOUNT: "acc-1/org-1", CLAUDE_BRIDGE_STREAM_IDLE_TIMEOUT: "0" });
	writeFileSync(join(folder, ".credentials.json"), "{}");
	signIn();
	events = [];
	children = [];
	answer = OWN;
	reply = answers;
	resetStack();
	__testSetBridgeIntegrityState({ sharedSession: null, ui: { notify() {} } });
	setExtensionApi({ events: { emit: (name, data) => events.push({ name, data }) }, appendEntry() {} });
	__testSetSdkQueryFactory(fakeClaudeCode);
});

afterEach(() => {
	__testCancelAllScheduledSessionPersistence();
	__testSetSdkQueryFactory();
	__testSetAccountAnswerTimeoutMs();
	setExtensionApi(undefined);
	__testSetBridgeIntegrityState({ sharedSession: null, ui: null });
	resetStack();
	for (const [key, value] of saved) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(root, { recursive: true, force: true });
});

function send(config = {}, options = {}) {
	writeFileSync(join(root, "claude-bridge.json"), JSON.stringify(config));
	return streamClaudeAgentSdk(model, { messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }] }, { cwd: join(root, "project"), ...options });
}

async function ended(stream) {
	for await (const _event of stream) { /* drain */ }
	return stream.result();
}

const handed = () => children.flatMap((child) => child.prompts);
const refusal = (result) => result.diagnostics?.find((d) => d.type === "claude_account_refused")?.details;

describe("a session kept to one Claude account", () => {
	it("sends the prompt, whole, once Claude Code names the account", async () => {
		let release;
		answer = () => new Promise((resolve) => { release = () => resolve(OWN); });
		const result = ended(send());
		await waitFor(() => release, "the question to Claude Code");
		await tick(30);
		assert.deepEqual(handed(), [], "nothing is handed over before the answer");
		release();
		assert.equal((await result).stopReason, "stop");
		assert.deepEqual(handed(), [[{ type: "text", text: "hi" }]]);
	});

	const refused = [
		["another account", () => { signIn({ email: "else@example.com", account: "acc-2" }); answer = { ...OWN, email: "else@example.com" }; }, "other", /signed in as else@example\.com/],
		["another organization under the same email", () => { signIn({ organization: "org-2", organizationName: "Team" }); answer = { ...OWN, organization: "Team" }; }, "other", /\(Team\)/],
		["the account it was signed in as before the folder changed", () => signIn({ email: "else@example.com", account: "acc-2" }), "other", /else@example\.com/],
		["a token", () => { answer = { tokenSource: "CLAUDE_CODE_OAUTH_TOKEN", apiProvider: "firstParty" }; }, "not-the-sign-in", /CLAUDE_CODE_OAUTH_TOKEN/],
		["an API key beside the sign-in", () => { answer = { tokenSource: "claude.ai", apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" }; }, "not-the-sign-in", /ANTHROPIC_API_KEY/],
		["a cloud provider", () => { answer = { apiProvider: "bedrock" }; }, "not-the-sign-in", /cloud provider bedrock/],
		["a profile, which it does not name", () => { answer = { apiProvider: "firstParty" }; }, "not-the-sign-in", /another credential/],
		["an ended sign-in", () => { answer = { tokenSource: "none", apiProvider: "firstParty" }; }, "nobody", /has ended/],
		["nobody", () => { rmSync(join(folder, ".claude.json")); answer = { tokenSource: "none", apiProvider: "firstParty" }; }, "nobody", /nobody is signed in/],
	];
	for (const [what, arrange, reason, words] of refused) {
		it(`sends nothing when Claude Code would use ${what}`, async () => {
			arrange();
			const result = await ended(send());
			assert.equal(result.stopReason, "error");
			assert.deepEqual(handed(), []);
			assert.equal(refusal(result)?.reason, reason);
			assert.match(result.errorMessage, words);
			assert.match(result.errorMessage, /nothing was sent/);
			assert.equal(isRetryableAssistantError(result), false, "Pi does not send it again by itself");
			assert.ok(children.every((child) => child.closed), "the child is closed");
		});
	}

	it("sends nothing when Claude Code does not answer", async () => {
		__testSetAccountAnswerTimeoutMs(20);
		answer = () => new Promise(() => {});
		const result = await ended(send());
		assert.equal(refusal(result)?.reason, "no-answer");
		assert.equal(isRetryableAssistantError(result), false);
		assert.deepEqual(handed(), []);
	});

	it("tells what a child that failed to start said itself", async () => {
		__testSetSdkQueryFactory((params) => ({ ...fakeClaudeCode(params), async *[Symbol.asyncIterator]() { throw new Error("spawn claude ENOENT"); }, async accountInfo() { throw new Error("Query closed"); } }));
		const result = await ended(send());
		assert.match(result.errorMessage, /ENOENT/);
	});

	it("reads a half-written login file again, and does not take it for signed out", async () => {
		const whole = JSON.stringify({ oauthAccount: { accountUuid: "acc-1", organizationUuid: "org-1", emailAddress: OWN.email, organizationName: OWN.organization } });
		writeFileSync(join(folder, ".claude.json"), whole.slice(0, 40));
		const first = ended(send());
		await tick(120);
		writeFileSync(join(folder, ".claude.json"), whole);
		assert.equal((await first).stopReason, "stop");
		assert.equal(handed().length, 1);

		resetStack();
		writeFileSync(join(folder, ".claude.json"), whole.slice(0, 40));
		const second = await ended(send());
		assert.equal(refusal(second)?.reason, "unreadable");
		assert.equal(handed().length, 1, "nothing more was handed over");
	});

	it("sends nothing when the request is cancelled while the prompt is held", async () => {
		const abort = new AbortController();
		let release;
		answer = () => new Promise((resolve) => { release = () => resolve(OWN); });
		const result = ended(send({}, { signal: abort.signal }));
		await waitFor(() => release, "the question to Claude Code");
		abort.abort();
		assert.equal((await result).stopReason, "aborted");
		release();
		await tick(30);
		assert.deepEqual(handed(), []);
	});

	it("holds a prompt that is held already, as a sibling's is, until both let it go", async () => {
		answer = { tokenSource: "none" };
		let built = false;
		async function* sibling() { built = true; yield { type: "user", message: { role: "user", content: "shared" }, parent_tool_use_id: null }; }
		const query = sdkQuery({ prompt: sibling(), options: { env: { ...process.env } } });
		await assert.rejects(async () => { for await (const _message of query) { /* none */ } }, /nothing was sent/);
		assert.equal(built, false, "the held prompt is never even asked for");
	});

	it("does not send a request again on the account the folder changed to", async () => {
		reply = async function* () {
			yield { type: "system", subtype: "init", session_id: "22222222-2222-4222-8222-222222222222" };
			signIn({ email: "else@example.com", account: "acc-2" });
			yield { type: "result", subtype: "error_during_execution", is_error: true, errors: ["You've hit your weekly limit · resets Jan 2, 11am"] };
		};
		const result = await ended(send());
		assert.match(result.errorMessage, /weekly limit/);
		assert.equal(children.length, 1, "one child, one request");
	});

	it("goes on without any of it when no account is named", async () => {
		delete process.env.CLAUDE_BRIDGE_ACCOUNT;
		answer = () => new Promise(() => {});
		assert.equal((await ended(send())).stopReason, "stop");
		assert.deepEqual(handed(), ["hi"], "a text prompt goes as text");
	});
});

describe("the environment of a child kept to one account", () => {
	const outranking = { CLAUDE_CODE_OAUTH_TOKEN: "t", ANTHROPIC_PROFILE: "p", ANTHROPIC_FEDERATION_RULE_ID: "r", CLAUDE_CODE_USE_BEDROCK: "1", ANTHROPIC_API_KEY: "k", ANTHROPIC_BASE_URL: "http://127.0.0.1:9", ANTHROPIC_CUSTOM_HEADERS: "Authorization: Bearer made-up" };
	const build = (provider = {}) => buildClaudeQueryOptions({ cwd: root, requestedModel: model, queryModel: model, bridgeConfig: { provider }, systemPrompt: "p", resumeSessionId: null }).queryOptions;

	it("leaves out what outranks the sign-in, and where else requests could go", () => {
		Object.assign(process.env, outranking);
		for (const provider of [{}, { inheritAnthropicEnv: true }, { settingSources: ["user", "project"] }]) {
			const { env, settings } = build(provider);
			for (const key of Object.keys(outranking)) assert.equal(env[key], undefined, key);
			assert.equal(settings.env.ANTHROPIC_BASE_URL, "");
			assert.equal(settings.env.ANTHROPIC_CUSTOM_HEADERS, "");
			assert.match(env.ANTHROPIC_CONFIG_DIR, /claude-bridge-no-profiles$/);
			assert.equal(env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG, "1");
		}
		for (const [key, value] of Object.entries(outranking)) assert.equal(process.env[key], value, `Pi's own ${key} stays`);
	});

	it("is today's when no account is named", () => {
		delete process.env.CLAUDE_BRIDGE_ACCOUNT;
		Object.assign(process.env, outranking);
		const { env, settings } = build({ inheritAnthropicEnv: true });
		for (const [key, value] of Object.entries(outranking)) assert.equal(env[key], value, key);
		assert.deepEqual(settings.env, { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" });
		assert.equal(env.ANTHROPIC_CONFIG_DIR, undefined);
		assert.equal(env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG, undefined);
	});
});

describe("what the bridge says about the plan", () => {
	const END = 1_798_884_000;
	const usedUp = { status: "rejected", rateLimitType: "seven_day", resetsAt: END, overageStatus: "allowed_warning", overageInUse: true, isUsingOverage: true };
	const limitsReached = () => events.filter((e) => e.name === PLAN_USAGE_EVENT && e.data.limitReached).map((e) => e.data.limitReached);
	const withReport = (info, after = answers) => async function* (child) {
		yield { type: "rate_limit_event", rate_limit_info: info };
		child.readOn = true;
		yield* after(child);
	};

	it("stops a request usage credits cover on a used-up plan, and names the window and its end", async () => {
		reply = withReport(usedUp);
		const result = await ended(send());
		assert.equal(result.stopReason, "error");
		assert.match(result.errorMessage, /billing stop/);
		assert.equal(children[0].readOn, undefined, "its answer was not read");
		assert.deepEqual(limitsReached(), [{ type: "seven_day", resetsAt: END * 1000, chargedToCredits: true }]);
	});

	it("lets it answer when usage credits are allowed, and names no limit for another failure after it", async () => {
		reply = withReport(usedUp);
		assert.equal((await ended(send({ provider: { allowUsageCredits: true } }))).stopReason, "stop");
		resetStack();
		reply = withReport(usedUp, async function* () { yield { type: "result", subtype: "error_during_execution", is_error: true, errors: ["Overloaded"] }; });
		assert.equal((await ended(send({ provider: { allowUsageCredits: true } }))).stopReason, "error");
		assert.deepEqual(limitsReached(), []);
	});

	it("stops a charge while the plan has room, and names no limit", async () => {
		reply = withReport({ status: "allowed", rateLimitType: "five_hour", overageStatus: "allowed", isUsingOverage: true });
		assert.match((await ended(send())).errorMessage, /billing stop/);
		assert.deepEqual(limitsReached(), []);
	});

	it("stops a covered request when no account is named too, unless usage credits are allowed", async () => {
		delete process.env.CLAUDE_BRIDGE_ACCOUNT;
		reply = withReport(usedUp);
		assert.match((await ended(send())).errorMessage, /billing stop/);
		assert.equal(children[0].readOn, undefined, "its answer was not read");
		assert.equal(limitsReached().length, 1);
		resetStack();
		assert.equal((await ended(send({ provider: { allowUsageCredits: true } }))).stopReason, "stop");
	});

	it("names the limit that refused a request, and none when a fallback model answered", async () => {
		const info = { status: "rejected", rateLimitType: "seven_day_opus", resetsAt: END, overageStatus: "rejected", isUsingOverage: false };
		reply = withReport(info, async function* () { yield { type: "result", subtype: "error_during_execution", is_error: true, errors: ["You've hit your Opus limit"] }; });
		await ended(send());
		assert.deepEqual(limitsReached(), [{ type: "seven_day_opus", resetsAt: END * 1000 }]);
		events.length = 0;
		resetStack();
		reply = withReport(info);
		assert.equal((await ended(send())).stopReason, "stop");
		assert.deepEqual(limitsReached(), []);
	});

	it("passes on every window with its share and end, and leaves out what is none", async () => {
		reply = withReport({ status: "allowed", unifiedWindows: { five_hour: { utilization: 0.25, resetsAt: END }, seven_day: { utilization: 1.02 }, odd: "x", none: null } });
		await ended(send());
		const [{ data }] = events.filter((e) => e.name === PLAN_USAGE_EVENT);
		assert.deepEqual(data, { provider: model.provider, model: model.id, windows: [{ type: "five_hour", used: 0.25, resetsAt: END * 1000 }, { type: "seven_day", used: 1 }] });
	});
});

describe("asking about a login folder", () => {
	let ask;
	beforeEach(() => registerAccountCheck({ events: { on: (name, handler) => { if (name === ACCOUNT_CHECK_EVENT) ask = (check) => { handler(check); return check; }; } } }));

	it("says at once that it can, and asks nothing without a folder", () => {
		const check = ask({});
		assert.equal(check.supported, true);
		assert.equal(check.answer, undefined);
		assert.equal(children.length, 0);
	});

	it("answers with the folder's account, without a prompt, and closes the child", async () => {
		delete process.env.CLAUDE_BRIDGE_ACCOUNT;
		const check = ask({ folder, cwd: root });
		assert.deepEqual(await check.answer, { ok: true, account: { identity: "acc-1/org-1", email: OWN.email, organization: OWN.organization } });
		assert.deepEqual(handed(), []);
		assert.equal(children[0].closed, true);
		assert.equal(children[0].options.env.CLAUDE_CONFIG_DIR, folder);
		assert.equal(process.env.CLAUDE_BRIDGE_ACCOUNT, undefined, "the session's own environment is not touched");
	});

	it("asks about the default folder without CLAUDE_CONFIG_DIR", async () => {
		await ask({ folder: null, cwd: root }).answer;
		assert.equal("CLAUDE_CONFIG_DIR" in children[0].options.env, false);
	});

	it("says why an account can't be used", async () => {
		answer = { tokenSource: "CLAUDE_CODE_OAUTH_TOKEN" };
		const result = await ask({ folder, identity: "acc-1/org-1", cwd: root }).answer;
		assert.equal(result.ok, false);
		assert.equal(result.reason, "not-the-sign-in");
		assert.equal(result.found, "CLAUDE_CODE_OAUTH_TOKEN");
	});

	it("is answered by one bridge when two hear it", () => {
		const first = ask({ folder, cwd: root });
		const { answer: given } = first;
		assert.equal(ask(first).answer, given);
		assert.equal(children.length, 1);
	});
});
