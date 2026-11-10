// The bridge no longer switches between Claude accounts itself: it runs one
// login, and magpie or another outside switcher moves that login between
// accounts (claude-login.ts). A user claude-bridge.json that still sets the
// old keys is ignored, and a session with UI says so once per process.
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";

import claudeBridge from "../src/index.ts";
import { __testSetBridgeIntegrityState, setExtensionApi } from "../src/bridge-state.ts";
import { loadConfig } from "../src/config.ts";
import { resetStack } from "../src/query-state.ts";

const TOLD = Symbol.for("pi-claude-bridge.retired-account-keys-told.v1");
const userConfig = () => join(process.env.PI_CODING_AGENT_DIR, "claude-bridge.json");

let notices;
function start(id = "pi-session") {
	const handlers = new Map();
	claudeBridge({
		on: (event, handler) => handlers.set(event, handler),
		registerCommand() {}, registerProvider() {}, registerTool() {},
		events: { emit() {} },
		appendEntry() {},
	});
	const sessionManager = { getSessionId: () => id, getCwd: () => process.cwd(), getEntries: () => [], buildSessionContext: () => ({ messages: [] }) };
	handlers.get("session_start")({ type: "session_start", reason: "new" }, {
		sessionManager, cwd: process.cwd(), hasUI: true,
		ui: { notify: (message, level) => notices.push([message, level]) },
	});
}

beforeEach(() => {
	process.env.CLAUDE_CODE_OAUTH_TOKEN = "offline-test";
	delete globalThis[TOLD];
	resetStack();
	notices = [];
});

afterEach(() => {
	setExtensionApi(undefined);
	__testSetBridgeIntegrityState({ sharedSession: null, ui: null });
	resetStack();
	delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
	delete globalThis[TOLD];
	rmSync(userConfig(), { force: true });
});

it("ignores provider.accounts and provider.accountMode and says so once, naming them", () => {
	writeFileSync(userConfig(), JSON.stringify({ provider: { accountMode: "balanced", accounts: [{ name: "max-1", configDir: "~/.claude" }] } }));
	assert.equal(loadConfig(process.cwd()).provider.accounts, undefined);
	assert.equal(loadConfig(process.cwd()).provider.accountMode, undefined);

	start();
	start("second-session");
	const warnings = notices.filter(([message]) => /provider\.account/.test(message));
	assert.equal(warnings.length, 1);
	assert.equal(warnings[0][1], "warning");
	assert.match(warnings[0][0], /provider\.accounts and provider\.accountMode/);
	assert.match(warnings[0][0], /magpie/);
});

it("says nothing when the config sets neither", () => {
	writeFileSync(userConfig(), JSON.stringify({ provider: { inheritAnthropicEnv: false } }));
	start();
	assert.deepEqual(notices.filter(([message]) => /provider\.account/.test(message)), []);
});
