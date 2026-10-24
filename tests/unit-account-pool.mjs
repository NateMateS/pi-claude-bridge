// Built-in switching between the user's Claude accounts (provider.accounts).
import "./lib/debug-env.mjs";

import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { AccountPool } from "../src/account-pool.ts";
import { claudeChildEnv } from "../src/account-router.ts";
import { __testSetBridgeIntegrityState, setExtensionApi } from "../src/bridge-state.ts";
import { streamClaudeAgentSdk } from "../src/index.ts";
import { resetStack } from "../src/query-state.ts";
import { __testSetSdkQueryFactory } from "../src/sdk-query.ts";
import { collect, fakeQuery } from "./lib/stream-harness.mjs";
import { model } from "./lib/model.mjs";

const ACCOUNTS = [
	{ name: "max-1", configDir: "/logins/max-1" },
	{ name: "max-2", configDir: "/logins/max-2" },
];
const OPUS = "claude-opus-5-5";
const FABLE = "claude-fable-5-1";
const HOUR = 60 * 60_000;

let notices;
beforeEach(() => {
	notices = [];
	__testSetBridgeIntegrityState({ sharedSession: null, ui: { notify: (message) => notices.push(message) } });
});
afterEach(() => {
	__testSetBridgeIntegrityState({ sharedSession: null, ui: null });
});

function pool() {
	const clock = { now: Date.parse("2026-10-23T12:00:00Z") };
	return { clock, pool: new AccountPool(ACCOUNTS, undefined, () => clock.now) };
}
const limit = (type, atMs) => ({ status: "rejected", rateLimitType: type, resetsAt: Math.floor(atMs / 1000) });

describe("switching between Claude accounts", () => {
	it("keeps a conversation on its account until that account hits a limit, then moves it once", () => {
		const { clock, pool: accounts } = pool();
		assert.equal(accounts.acquire({ modelId: OPUS, sessionId: "a" }).configDir, "/logins/max-1");
		accounts.recordRateLimit("max-1", limit("seven_day", clock.now + HOUR), OPUS);
		assert.equal(accounts.acquire({ modelId: OPUS, sessionId: "a" }).configDir, "/logins/max-2");
		assert.equal(accounts.acquire({ modelId: OPUS, sessionId: "b" }).profileId, "max-2");
		assert.equal(notices.length, 1, `one notice per limit: ${JSON.stringify(notices)}`);
		assert.match(notices[0], /switched to max-2: max-1 hit its seven_day limit \(resets /);
	});

	it("sends new conversations back to the first account after its reset and leaves ongoing ones", () => {
		const { clock, pool: accounts } = pool();
		accounts.recordRateLimit("max-1", limit("five_hour", clock.now + HOUR), OPUS);
		assert.equal(accounts.acquire({ modelId: OPUS, sessionId: "ongoing" }).profileId, "max-2");
		clock.now += HOUR + 1;
		assert.equal(accounts.acquire({ modelId: OPUS, sessionId: "new" }).profileId, "max-1");
		assert.equal(accounts.acquire({ modelId: OPUS, sessionId: "ongoing" }).profileId, "max-2", "its cache is on max-2");
	});

	it("keeps a conversation on the account its saved Claude session is on after a Pi restart", () => {
		const { pool: accounts } = pool();
		assert.equal(accounts.acquire({ modelId: OPUS, sessionId: "restored", lastProfileId: "max-2" }).profileId, "max-2");
		assert.equal(accounts.acquire({ modelId: OPUS, sessionId: "fresh" }).profileId, "max-1");
	});

	it("holds only the model a model-scoped limit names", () => {
		const { clock, pool: accounts } = pool();
		accounts.recordRateLimit("max-1", limit("seven_day_opus", clock.now + HOUR), OPUS);
		assert.equal(accounts.acquire({ modelId: "claude-sonnet-5-5", sessionId: "s" }).profileId, "max-1");
		assert.equal(accounts.acquire({ modelId: OPUS, sessionId: "o" }).profileId, "max-2");
	});

	it("moves to Fable's fallback model only when every account is out of Fable", () => {
		const { clock, pool: accounts } = pool();
		accounts.recordRateLimit("max-1", limit("seven_day_fable", clock.now + HOUR), FABLE);
		assert.equal(accounts.acquire({ modelId: FABLE, sessionId: "f" }).profileId, "max-2");
		accounts.recordRateLimit("max-2", limit("seven_day_fable", clock.now + HOUR), FABLE);
		const route = accounts.acquire({ modelId: FABLE, sessionId: "f" });
		assert.equal(route.profileId, "max-2", "the conversation stays on its account");
		assert.equal(route.fallbackReason, "fable-quota");
		assert.notEqual(route.modelId, FABLE);
	});

	it("names each account's wait, and the earliest reset, when no account is ready", () => {
		const { clock, pool: accounts } = pool();
		accounts.recordRateLimit("max-1", limit("seven_day", clock.now + 2 * HOUR), OPUS);
		accounts.recordFailure("max-2", "auth", OPUS);
		assert.throws(() => accounts.acquire({ modelId: OPUS, sessionId: "a" }), (error) => {
			assert.match(error.message, /max-1 hit its seven_day limit.*max-2 hit a login error/);
			assert.equal(error.resetAtMs, clock.now + HOUR, "max-2's login hold ends first");
			return true;
		});
	});

	it("runs the default ~/.claude account with Claude Code's own login, not a folder-named one", () => {
		// On macOS, Claude Code names its keychain login after the folder whenever
		// CLAUDE_CONFIG_DIR is set, so the default folder must leave it unset.
		const accounts = new AccountPool([{ name: "max-1", configDir: join(homedir(), ".claude") }, ACCOUNTS[1]]);
		const route = accounts.acquire({ modelId: OPUS, sessionId: "a" });
		assert.equal(route.configDir, undefined);
		assert.equal(claudeChildEnv(route, false, { CLAUDE_CONFIG_DIR: "/exported" }).CLAUDE_CONFIG_DIR, undefined);
		assert.equal(accounts.resolveProfile("max-1").configDir, undefined);
		assert.equal(accounts.resolveProfile("max-2").configDir, "/logins/max-2");
	});

	it("keeps a limit's hold when a short failure follows it", () => {
		const { clock, pool: accounts } = pool();
		accounts.recordRateLimit("max-1", limit("seven_day", clock.now + 5 * HOUR), OPUS);
		accounts.recordFailure("max-1", "network", OPUS);
		clock.now += 10 * 60_000;
		assert.equal(accounts.acquire({ modelId: OPUS, sessionId: "a" }).profileId, "max-2");
	});

	it("skips the account a request already failed on", () => {
		const { pool: accounts } = pool();
		assert.equal(accounts.acquire({ modelId: OPUS, sessionId: "a", excludedProfileIds: ["max-1"] }).profileId, "max-2");
	});
});

describe("provider.accounts on a real request", () => {
	let agentDir;
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "bridge-accounts-"));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		process.env.CLAUDE_BRIDGE_STREAM_IDLE_TIMEOUT = "0";
		resetStack();
		setExtensionApi({ events: { emit: () => {} }, appendEntry: () => {} });
	});
	afterEach(() => {
		process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		delete process.env.CLAUDE_BRIDGE_STREAM_IDLE_TIMEOUT;
		__testSetSdkQueryFactory();
		setExtensionApi(undefined);
		resetStack();
	});

	it("replays a request the first account rejected on the second, under its login folder", async () => {
		// Folders unique to this test: the pool's memory is process-wide, keyed by the accounts.
		const first = join(agentDir, "login-1");
		const second = join(agentDir, "login-2");
		writeFileSync(join(agentDir, "claude-bridge.json"), JSON.stringify({ provider: { accounts: [
			{ name: "max-1", configDir: first },
			{ name: "max-2", configDir: second },
		] } }));
		const configDirs = [];
		__testSetSdkQueryFactory(({ options }) => {
			configDirs.push(options.env.CLAUDE_CONFIG_DIR);
			const rejected = configDirs.length === 1;
			const query = fakeQuery(async function* () {
				yield { type: "system", subtype: "init", session_id: rejected ? "on-1" : "on-2" };
				if (rejected) {
					// What Claude Code yields for a rejected request: the limit event,
					// its own error reply, then a result.
					yield { type: "rate_limit_event", rate_limit_info: limit("five_hour", Date.now() + HOUR) };
					yield { type: "assistant", error: "rate_limit", message: { model: "<synthetic>", content: [{ type: "text", text: "You've hit your session limit" }], usage: { input_tokens: 0, output_tokens: 0 } } };
					yield { type: "result", subtype: "success", result: "You've hit your session limit" };
					return;
				}
				yield { type: "result", subtype: "success", result: "answered on max-2" };
			});
			return Object.assign(query, {
				accountInfo: async () => ({ email: rejected ? "one@example.com" : "two@example.com" }),
				usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({}),
			});
		});
		const context = { messages: [{ role: "system", content: "test system prompt", timestamp: 0 }, { role: "user", content: "hello", timestamp: 1 }] };
		const events = await collect(streamClaudeAgentSdk(model, context, { sessionId: "pi-accounts" }));
		assert.deepEqual(configDirs, [first, second]);
		assert.equal(events.at(-1).type, "done");
		assert.ok(notices.some((notice) => /switched to max-2: max-1 hit its five_hour limit/.test(notice)), JSON.stringify(notices));
	});

	it("sends the next turn to another account once one starts charging usage credits", async () => {
		const first = join(agentDir, "credits-1");
		const second = join(agentDir, "credits-2");
		writeFileSync(join(agentDir, "claude-bridge.json"), JSON.stringify({ provider: { accounts: [
			{ name: "max-1", configDir: first },
			{ name: "max-2", configDir: second },
		] } }));
		const configDirs = [];
		__testSetSdkQueryFactory(({ options }) => {
			configDirs.push(options.env.CLAUDE_CONFIG_DIR);
			const charged = configDirs.length === 1;
			const query = fakeQuery(async function* () {
				yield { type: "system", subtype: "init", session_id: charged ? "credits-on-1" : "credits-on-2" };
				// With Extra Usage on, a spent plan limit is allowed and billed to credits.
				if (charged) yield { type: "rate_limit_event", rate_limit_info: { status: "allowed", isUsingOverage: true, rateLimitType: "five_hour", resetsAt: Math.floor((Date.now() + HOUR) / 1000) } };
				yield { type: "result", subtype: "success", result: charged ? "charged" : "answered on max-2" };
			});
			return Object.assign(query, { accountInfo: async () => ({}), usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({}) });
		});
		const opening = { messages: [{ role: "system", content: "test system prompt", timestamp: 0 }, { role: "user", content: "hello", timestamp: 1 }] };
		const stopped = await collect(streamClaudeAgentSdk(model, opening, { sessionId: "pi-credits" }));
		assert.equal(stopped.at(-1).type, "error", "the charged request stops, as before");
		assert.deepEqual(configDirs, [first], "and is not replayed");

		const next = { messages: [...opening.messages, { role: "user", content: "again", timestamp: 2 }] };
		await collect(streamClaudeAgentSdk(model, next, { sessionId: "pi-credits" }));
		assert.deepEqual(configDirs, [first, second], "the next turn does not pay credits on max-1 again");
	});
});
