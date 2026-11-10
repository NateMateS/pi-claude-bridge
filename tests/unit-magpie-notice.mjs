// magpie's Connect sets Pi's default model to its own `magpie/claude/<id>`,
// so new sessions run Claude through magpie's bridge instead of this one. A
// session that starts there while the bridge has a login is told once per
// process, with the /model that switches back.
import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";

import claudeBridge from "../src/index.ts";
import { __testSetBridgeIntegrityState, setExtensionApi } from "../src/bridge-state.ts";
import { __testResetMagpieModelNotice } from "../src/magpie-notice.ts";
import { resetStack } from "../src/query-state.ts";

let handlers;
let notices;
beforeEach(() => {
	process.env.CLAUDE_CODE_OAUTH_TOKEN = "offline-test";
	__testResetMagpieModelNotice();
	resetStack();
	handlers = new Map();
	notices = [];
	claudeBridge({
		on: (event, handler) => handlers.set(event, handler),
		registerCommand() {}, registerProvider() {}, registerTool() {},
		events: { emit() {} },
		appendEntry() {},
	});
});

afterEach(() => {
	setExtensionApi(undefined);
	__testSetBridgeIntegrityState({ sharedSession: null, ui: null });
	resetStack();
	delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
	__testResetMagpieModelNotice();
});

function start(model, id = "pi-session") {
	const sessionManager = { getSessionId: () => id, getCwd: () => process.cwd(), getEntries: () => [], buildSessionContext: () => ({ messages: [] }) };
	handlers.get("session_start")({ type: "session_start", reason: "new" }, {
		sessionManager, cwd: process.cwd(), hasUI: true, model,
		ui: { notify: (message, level) => notices.push([message, level]) },
	});
}

it("names magpie's Claude model and the /model back to the bridge, once per process", () => {
	start({ provider: "magpie", id: "claude/claude-opus-5-5" });
	start({ provider: "magpie", id: "claude/claude-opus-5-5" }, "second-session");
	assert.equal(notices.length, 1);
	assert.match(notices[0][0], /magpie\/claude\/claude-opus-5-5/);
	assert.match(notices[0][0], /\/model pi-claude\/claude-opus-5-5/);
});

it("reads magpie's 1M spelling as the model the bridge serves", () => {
	start({ provider: "magpie", id: "claude/claude-opus-5-5[1m]" });
	assert.match(notices[0][0], /\/model pi-claude\/claude-opus-5-5\./);
});

it("points at /model when the bridge does not serve that id", () => {
	start({ provider: "magpie", id: "claude/claude-unknown-9" });
	assert.match(notices[0][0], /pick a pi-claude model with \/model/);
});

it("says nothing for the bridge's own model or magpie's other models", () => {
	start({ provider: "pi-claude", id: "claude-opus-5-5" });
	start({ provider: "magpie", id: "openai/gpt-5" });
	start(undefined);
	assert.deepEqual(notices, []);
});
