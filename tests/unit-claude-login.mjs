// An account switcher outside Pi (magpie's switch of a spent account, or a
// `claude /login`) can sign the default Claude Code login in to another
// account between queries or during one. The bridge follows it: a new account
// drops what was remembered for the old one and says so once, and a usage
// limit hit after the switch, before any of the reply reached Pi, is sent
// again once on the new account.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { streamClaudeAgentSdk } from "../src/index.ts";
import { __testSetBridgeIntegrityState, setExtensionApi } from "../src/bridge-state.ts";
import { __testClearClaudeLogins } from "../src/claude-login.ts";
import { writeCachedConnectors } from "../src/connector-cache.ts";
import { claimRateLimitNotice, __testClearRateLimitNotices } from "../src/rate-limit.ts";
import { __testSetSdkQueryFactory } from "../src/sdk-query.ts";
import { resetStack } from "../src/query-state.ts";
import { __testCancelAllScheduledSessionPersistence } from "../src/session-persistence.ts";
import { collect, tick } from "./lib/stream-harness.mjs";
import { model } from "./lib/model.mjs";

const context = {
	messages: [
		{ role: "system", content: "test system prompt", timestamp: 0 },
		{ role: "user", content: "hello", timestamp: Date.now() },
	],
};

let root;
let notifications;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "bridge-claude-login-"));
	Object.assign(process.env, { CLAUDE_CONFIG_DIR: root, CLAUDE_CODE_OAUTH_TOKEN: "offline-test", CLAUDE_BRIDGE_STREAM_IDLE_TIMEOUT: "0" });
	__testClearClaudeLogins();
	__testClearRateLimitNotices();
	resetStack();
	notifications = [];
	__testSetBridgeIntegrityState({ sharedSession: null, ui: { notify: (message, level) => notifications.push({ message, level }) } });
	setExtensionApi({ events: { emit() {} }, appendEntry() {} });
});

afterEach(() => {
	__testCancelAllScheduledSessionPersistence();
	__testSetSdkQueryFactory();
	setExtensionApi(undefined);
	__testSetBridgeIntegrityState({ sharedSession: null, ui: null });
	resetStack();
	__testClearClaudeLogins();
	__testClearRateLimitNotices();
	for (const key of ["CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_BRIDGE_STREAM_IDLE_TIMEOUT"]) delete process.env[key];
	rmSync(root, { recursive: true, force: true });
});

/** Claude Code's state file names the account the folder is signed in to. */
function signIn(email) {
	writeFileSync(join(root, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: email, organizationUuid: "org" } }));
}

function fakeQuery(email, messages) {
	let closed = false;
	return {
		async *[Symbol.asyncIterator]() {
			for (const message of messages) {
				if (closed) break;
				// A step between messages: the API's round trip, during which
				// an outside switcher may sign the folder in to another account.
				if (typeof message === "function") { message(); await tick(5); continue; }
				yield message;
			}
		},
		close() { closed = true; },
		async interrupt() { closed = true; },
		async accountInfo() { return { email, subscriptionType: "max" }; },
	};
}

/** The claude.ai connector servers a query declared to its child. */
function declaredConnectors(options) {
	return Object.keys(options.mcpServers ?? {}).filter((name) => name.startsWith("claude.ai "));
}

const answered = (text) => [
	{ type: "system", subtype: "init", session_id: `claude-${text}` },
	{ type: "assistant", message: { content: [{ type: "text", text }] } },
	{ type: "result", subtype: "success", result: text },
];

// The two ways Claude Code ends a query on a spent plan.
const LIMIT_SHAPES = {
	"a synthetic error reply": [
		{ type: "assistant", error: "rate_limit", message: { model: "<synthetic>", content: [{ type: "text", text: "You've hit your weekly limit · resets 4am" }], usage: { input_tokens: 0, output_tokens: 0 } } },
		{ type: "result", subtype: "success", result: "You've hit your weekly limit · resets 4am" },
	],
	"an error result": [
		{ type: "result", subtype: "error_during_execution", errors: ["You've hit your weekly limit · resets 4am"] },
	],
};

const texts = (events) => events.filter((event) => event.type === "text_delta").map((event) => event.delta);
const errors = (events) => events.filter((event) => event.type === "error").map((event) => event.error.errorMessage);

describe("a new account in the default login", () => {
	it("is told once per change, and the old account's shown rate-limit states are forgotten", { timeout: 10_000 }, async () => {
		const emails = ["one@example.com", "two@example.com", "two@example.com"];
		let calls = 0;
		__testSetSdkQueryFactory(() => fakeQuery(emails[calls], answered(`reply-${++calls}`)));

		await collect(streamClaudeAgentSdk(model, context, { sessionId: "first" }));
		assert.deepEqual(notifications, []);
		assert.equal(claimRateLimitNotice("rejected", "seven_day", 1_000), true);
		assert.equal(claimRateLimitNotice("rejected", "seven_day", 1_000), false);

		await collect(streamClaudeAgentSdk(model, context, { sessionId: "second" }));
		assert.deepEqual(notifications, [{ message: `Pi Claude: the Claude login in ${root} is now two@example.com.`, level: "info" }]);
		assert.equal(claimRateLimitNotice("rejected", "seven_day", 1_000), true);

		await collect(streamClaudeAgentSdk(model, context, { sessionId: "third" }));
		assert.equal(notifications.length, 1);
	});
});

describe("a usage limit", () => {
	for (const [shape, limit] of Object.entries(LIMIT_SHAPES)) {
		it(`after the login changed mid-query is sent again on the new account (${shape})`, { timeout: 10_000 }, async () => {
			signIn("spent@example.com");
			let calls = 0;
			__testSetSdkQueryFactory(() => {
				calls += 1;
				return calls === 1
					// The switcher signs the folder in to another account while
					// the spent one's request is out.
					? fakeQuery("spent@example.com", [{ type: "system", subtype: "init", session_id: "claude-spent" }, () => signIn("fresh@example.com"), ...limit])
					: fakeQuery("fresh@example.com", answered("ok-from-fresh"));
			});

			const events = await collect(streamClaudeAgentSdk(model, context, { sessionId: `resend-${shape}` }));
			assert.equal(calls, 2);
			assert.deepEqual(texts(events), ["ok-from-fresh"]);
			assert.deepEqual(errors(events), []);
			assert.equal(events.filter((event) => event.type === "start").length, 1);
		});

		it(`with the login unchanged ends the request as before (${shape})`, { timeout: 10_000 }, async () => {
			signIn("spent@example.com");
			let calls = 0;
			__testSetSdkQueryFactory(() => {
				calls += 1;
				return fakeQuery("spent@example.com", [{ type: "system", subtype: "init", session_id: "claude-spent" }, ...limit]);
			});

			const events = await collect(streamClaudeAgentSdk(model, context, { sessionId: `same-${shape}` }));
			assert.equal(calls, 1);
			assert.equal(errors(events).length, 1);
			assert.match(errors(events)[0], /weekly limit/);
		});
	}

	it("after some of the reply reached Pi is not sent again", { timeout: 10_000 }, async () => {
		signIn("spent@example.com");
		let calls = 0;
		__testSetSdkQueryFactory(() => {
			calls += 1;
			return fakeQuery("spent@example.com", [
				{ type: "system", subtype: "init", session_id: "claude-spent" },
				() => signIn("fresh@example.com"),
				{ type: "assistant", message: { content: [{ type: "text", text: "partial" }] } },
				...LIMIT_SHAPES["an error result"],
			]);
		});

		const events = await collect(streamClaudeAgentSdk(model, context, { sessionId: "shown" }));
		assert.equal(calls, 1);
		assert.equal(errors(events).length, 1);
	});

	it("is sent again only once", { timeout: 10_000 }, async () => {
		signIn("first@example.com");
		const accounts = ["first@example.com", "second@example.com", "third@example.com"];
		let calls = 0;
		__testSetSdkQueryFactory(() => {
			const email = accounts[calls++];
			return fakeQuery(email, [{ type: "system", subtype: "init", session_id: `claude-${calls}` }, () => signIn(accounts[calls]), ...LIMIT_SHAPES["an error result"]]);
		});

		const events = await collect(streamClaudeAgentSdk(model, context, { sessionId: "once" }));
		assert.equal(calls, 2);
		assert.equal(errors(events).length, 1);
		assert.match(errors(events)[0], /weekly limit/);
	});
});

// claude.ai connectors belong to an account, and a declared one is held for at
// child start (alwaysLoad). The on-disk inventory a previous query or process
// wrote must not hand the old account's servers to the new account's child.
describe("the old account's connectors", () => {
	const SLACK = { name: "Slack", installedServerId: "id-slack", installState: "connected" };
	beforeEach(() => { process.env.CLAUDE_BRIDGE_ENABLE_CONNECTORS = "1"; });
	afterEach(() => { delete process.env.CLAUDE_BRIDGE_ENABLE_CONNECTORS; });

	it("are not declared once the folder's state file names another account", { timeout: 10_000 }, async () => {
		signIn("old@example.com");
		// What an earlier process read for the old account.
		writeCachedConnectors([SLACK], root, Date.now(), "old@example.com");
		const declared = [];
		__testSetSdkQueryFactory(({ options }) => {
			declared.push(declaredConnectors(options));
			return fakeQuery(declared.length === 1 ? "old@example.com" : "new@example.com", answered(`reply-${declared.length}`));
		});

		await collect(streamClaudeAgentSdk(model, context, { sessionId: "connectors-old" }));
		signIn("new@example.com");
		await collect(streamClaudeAgentSdk(model, context, { sessionId: "connectors-new" }));
		assert.deepEqual(declared, [["claude.ai Slack"], []]);
	});

	it("are not declared after a child reported another account", { timeout: 10_000 }, async () => {
		// No state file to tell the accounts apart: only the children's reports do.
		writeCachedConnectors([SLACK], root);
		const emails = ["one@example.com", "two@example.com", "two@example.com"];
		const declared = [];
		__testSetSdkQueryFactory(({ options }) => {
			declared.push(declaredConnectors(options));
			return fakeQuery(emails[declared.length - 1], answered(`reply-${declared.length}`));
		});

		for (const sessionId of ["reported-1", "reported-2", "reported-3"]) await collect(streamClaudeAgentSdk(model, context, { sessionId }));
		// The second query's child is the first to report the new account, after
		// its own servers were chosen; the query after it gets none of the old ones.
		assert.deepEqual(declared[0], ["claude.ai Slack"]);
		assert.deepEqual(declared[2], []);
	});
});
