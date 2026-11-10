/**
 * A flagged request asks the user before Claude Code moves it to another
 * model (refusal-dialog.ts): which queries ask, what Claude Code is told,
 * what the question says, how each answer maps to Claude Code's result, and
 * that the stream-idle watchdog waits while the person decides.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { buildModels } from "../src/models.ts";
import { buildClaudeQueryOptions } from "../src/query-options.ts";
import { loadConfig } from "../src/config.ts";
import { forgetLaneDialogUI, laneDialogUI, recordLaneDialogUI, requestModelSwitch, takeModelSwitch } from "../src/bridge-state.ts";
import { createStreamIdleWatchdog } from "../src/stream-idle-watchdog.ts";
import { REFUSAL_FALLBACK_DIALOG, REFUSAL_QUESTION_EVENT, flaggedRequestMode, refusalDialogHandler, refusalDialogText } from "../src/refusal-dialog.ts";

const MODELS = buildModels(getBuiltinModels("anthropic")).map((m) => ({ ...m, api: "claude-bridge", provider: "pi-claude" }));
const fable = MODELS.find((m) => m.id === "claude-fable-5-2");

// What Claude Code 2.1.322 sends for a second refusal on Fable 5.2 (captured
// from the CLI against a stand-in API that refuses with category "cyber").
const PAYLOAD = { originalModel: "claude-fable-5-2", fallbackModel: "claude-opus-4-8", apiRefusalCategory: "cyber", retractedMessageUuids: [] };
const request = (payload = PAYLOAD, dialogKind = REFUSAL_FALLBACK_DIALOG) => ({ dialogKind, payload });

function optionsFor({ provider = {}, refusalDialog } = {}) {
	return buildClaudeQueryOptions({
		cwd: tmpdir(),
		queryModel: fable,
		bridgeConfig: { provider },
		systemPrompt: "Pi prompt",
		resumeSessionId: null,
		...(refusalDialog ? { refusalDialog } : {}),
	});
}

/** A Pi UI whose select records the question and answers with `answer(text)`. */
function fakeUI(answer) {
	const asked = [];
	return {
		asked,
		select: async (title, options, opts) => {
			asked.push({ title, options, signal: opts?.signal });
			return answer({ title, options, signal: opts?.signal });
		},
	};
}

describe("which queries ask", () => {
	it("asks where a person can answer, and leaves Claude Code's choice to the setting elsewhere", () => {
		assert.equal(flaggedRequestMode({}, true), "ask");
		assert.equal(flaggedRequestMode({}, false), "switch");
		assert.equal(flaggedRequestMode({ switchModelsOnFlag: false }, true), "ask");
		assert.equal(flaggedRequestMode({ switchModelsOnFlag: false }, false), "refuse");
		assert.equal(flaggedRequestMode({ switchModelsOnFlag: true }, true), "switch");
		assert.equal(flaggedRequestMode({ switchModelsOnFlag: true }, false), "switch");
		assert.equal(flaggedRequestMode(undefined, false), "switch");
	});

	it("tells Claude Code not to switch and declares the dialog when it asks", () => {
		const dialog = refusalDialogHandler(fakeUI(() => undefined), { open: 0 });
		const built = optionsFor({ refusalDialog: dialog });
		assert.equal(built.flaggedRequests, "ask");
		assert.equal(built.queryOptions.settings.switchModelsOnFlag, false);
		assert.deepEqual(built.queryOptions.supportedDialogKinds, ["refusal_fallback_prompt"]);
		assert.equal(built.queryOptions.onUserDialog, dialog);
		// The overload fallback is unchanged by asking: Fable's is Opus 5.5.
		assert.equal(built.queryOptions.fallbackModel, "claude-opus-5-5");
	});

	it("lets Claude Code switch on its own, with no dialog declared, when nobody can answer", () => {
		const built = optionsFor();
		assert.equal(built.flaggedRequests, "switch");
		assert.equal(built.queryOptions.settings.switchModelsOnFlag, true);
		assert.equal("supportedDialogKinds" in built.queryOptions, false);
		assert.equal("onUserDialog" in built.queryOptions, false);
	});

	it("ends the turn with the refusal when the setting says never switch and nobody can answer", () => {
		const built = optionsFor({ provider: { switchModelsOnFlag: false } });
		assert.equal(built.flaggedRequests, "refuse");
		assert.equal(built.queryOptions.settings.switchModelsOnFlag, false);
		assert.equal("supportedDialogKinds" in built.queryOptions, false);
	});

	it("switches without asking when the setting says always switch, even with a UI", () => {
		const built = optionsFor({ provider: { switchModelsOnFlag: true }, refusalDialog: refusalDialogHandler(fakeUI(() => undefined), { open: 0 }) });
		assert.equal(built.flaggedRequests, "switch");
		assert.equal(built.queryOptions.settings.switchModelsOnFlag, true);
		assert.equal("onUserDialog" in built.queryOptions, false);
	});

	it("reads provider.switchModelsOnFlag from claude-bridge.json only as a boolean", () => {
		const root = mkdtempSync(join(tmpdir(), "claude-bridge-flag-"));
		const oldPiDir = process.env.PI_CODING_AGENT_DIR;
		try {
			const user = join(root, "user");
			mkdirSync(user, { recursive: true });
			process.env.PI_CODING_AGENT_DIR = user;
			writeFileSync(join(user, "claude-bridge.json"), JSON.stringify({ provider: { switchModelsOnFlag: false } }));
			assert.equal(loadConfig(root).provider?.switchModelsOnFlag, false);
			writeFileSync(join(user, "claude-bridge.json"), JSON.stringify({ provider: { switchModelsOnFlag: "no" } }));
			assert.equal(loadConfig(root).provider?.switchModelsOnFlag, undefined);
		} finally {
			if (oldPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = oldPiDir;
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("finds a session's UI by its lane only when that session has one", () => {
		const ui = fakeUI(() => undefined);
		recordLaneDialogUI("lane-with-ui", ui, true);
		recordLaneDialogUI("lane-print-mode", ui, false);
		assert.equal(laneDialogUI("lane-with-ui"), ui);
		assert.equal(laneDialogUI("lane-print-mode"), undefined);
		assert.equal(laneDialogUI(undefined), undefined);
		forgetLaneDialogUI("lane-with-ui");
		assert.equal(laneDialogUI("lane-with-ui"), undefined);
	});
});

describe("the question", () => {
	it("names both models, what was flagged, and what each choice does", () => {
		const text = refusalDialogText(PAYLOAD, { canSwitchChat: true });
		const [heading, ...body] = text.title.split("\n");
		assert.equal(heading, "Claude Fable 5.2 declined this request");
		assert.equal(body.join(" "), "Its safety classifier flagged it (cybersecurity). Claude Opus 4.8 can answer instead.");
		assert.equal(text.thisTurn, "Answer with Claude Opus 4.8");
		assert.equal(text.wholeChat, "Switch chat to Claude Opus 4.8");
		assert.equal(text.stop, "Stop");
	});

	it("offers no chat switch where the session's model can't be changed", () => {
		const text = refusalDialogText(PAYLOAD);
		assert.equal(text.wholeChat, undefined);
	});

	it("words the biology fallback to Opus 5, and adds Claude Code's guidance when it sends some", () => {
		const text = refusalDialogText({ originalModel: "claude-opus-5-5", fallbackModel: "claude-opus-5", apiRefusalCategory: "bio", guidanceText: "Try a new session." });
		assert.match(text.title, /^Claude Opus 5\.5 declined this request\n/);
		assert.match(text.title, /\(biology\)/);
		assert.equal(text.thisTurn, "Answer with Claude Opus 5");
		assert.match(text.title, /\nTry a new session\.$/);
	});

	it("still reads when Claude Code sends no category or an unknown model", () => {
		const text = refusalDialogText({ originalModel: "claude-new-9", fallbackModel: "claude-opus-4-8", apiRefusalCategory: null });
		assert.equal(text.title, "claude-new-9 declined this request\nIts safety classifier flagged it. Claude Opus 4.8 can answer instead.");
	});
});

describe("the answer Claude Code gets", () => {
	it("retries on the fallback model when the user chooses it", async () => {
		const ui = fakeUI(({ options }) => options[0]);
		const waiting = { open: 0 };
		const result = await refusalDialogHandler(ui, waiting)(request(), { signal: new AbortController().signal, requestId: "r1" });
		assert.deepEqual(result, { behavior: "completed", result: "retry_fallback" });
		assert.equal(waiting.retriesChosen, 1, "the switch the user chose is not announced back to them");
		assert.deepEqual(ui.asked[0].options, ["Answer with Claude Opus 4.8", "Stop"]);
		assert.ok(ui.asked[0].signal, "Claude Code's signal reaches Pi's dialog, so a withdrawn question closes");
	});

	it("retries and keeps the chat on the fallback model when the user switches the chat", async () => {
		const switched = [];
		const waiting = { open: 0, switchChat: (id) => switched.push(id) };
		const ui = fakeUI(({ options }) => options[1]);
		const result = await refusalDialogHandler(ui, waiting)(request(), { signal: new AbortController().signal, requestId: "r2" });
		assert.deepEqual(ui.asked[0].options, ["Answer with Claude Opus 4.8", "Switch chat to Claude Opus 4.8", "Stop"]);
		assert.deepEqual(result, { behavior: "completed", result: "retry_fallback" });
		assert.deepEqual(switched, ["claude-opus-4-8"]);
		// This turn only: no switch.
		const once = { open: 0, switchChat: (id) => switched.push(id) };
		await refusalDialogHandler(fakeUI(({ options }) => options[0]), once)(request(), { signal: new AbortController().signal, requestId: "r3" });
		assert.deepEqual(switched, ["claude-opus-4-8"]);
	});

	it("keeps the switch the user chose for the session's next agent_end, once", () => {
		requestModelSwitch("lane-switch", "claude-opus-4-8");
		assert.equal(takeModelSwitch("lane-switch"), "claude-opus-4-8");
		assert.equal(takeModelSwitch("lane-switch"), undefined);
		requestModelSwitch(undefined, "claude-opus-4-8");
		requestModelSwitch("lane-gone", "claude-opus-4-8");
		forgetLaneDialogUI("lane-gone");
		assert.equal(takeModelSwitch("lane-gone"), undefined, "a session that ended drops its switch");
	});

	it("leaves the refusal standing when the user stops, dismisses, or the question fails", async () => {
		for (const answer of [({ options }) => options.at(-1), () => undefined, () => { throw new Error("ui gone"); }]) {
			const waiting = { open: 0 };
			const result = await refusalDialogHandler(fakeUI(answer), waiting)(request(), { signal: new AbortController().signal, requestId: "r" });
			assert.deepEqual(result, { behavior: "cancelled" });
			assert.equal(waiting.retriesChosen, undefined);
			assert.equal(waiting.open, 0);
		}
	});

	it("does not retry once Claude Code withdrew the question", async () => {
		const controller = new AbortController();
		const ui = fakeUI(({ options }) => { controller.abort(); return options[0]; });
		const result = await refusalDialogHandler(ui, { open: 0 })(request(), { signal: controller.signal, requestId: "r" });
		assert.deepEqual(result, { behavior: "cancelled" });
	});

	it("answers another dialog kind with Claude Code's default, without asking", async () => {
		const ui = fakeUI(() => "anything");
		const result = await refusalDialogHandler(ui, { open: 0 })(request(PAYLOAD, "some_other_dialog"), { signal: new AbortController().signal, requestId: "r" });
		assert.deepEqual(result, { behavior: "cancelled" });
		assert.equal(ui.asked.length, 0);
	});

	it("counts the open question while the person decides", async () => {
		let release;
		const ui = fakeUI(({ options }) => new Promise((resolve) => { release = () => resolve(options[0]); }));
		const waiting = { open: 0, changes: 0 };
		waiting.onChange = () => { waiting.changes++; };
		const pending = refusalDialogHandler(ui, waiting)(request(), { signal: new AbortController().signal, requestId: "r" });
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(waiting.open, 1);
		release();
		await pending;
		assert.equal(waiting.open, 0);
		assert.equal(waiting.changes, 2);
	});
});

describe("a host that draws the question itself", () => {
	const bus = () => {
		const listeners = new Map();
		return {
			on: (channel, fn) => listeners.set(channel, fn),
			emit: (channel, data) => listeners.get(channel)?.(data),
		};
	};

	it("answers through the host's claim, with Pi's select never opened", async () => {
		const events = bus();
		const seen = [];
		events.on(REFUSAL_QUESTION_EVENT, (question) => {
			seen.push(question);
			const answer = question.claim();
			setTimeout(() => answer("switch-chat"), 5);
		});
		const ui = fakeUI(() => { throw new Error("Pi's select must not open"); });
		const switched = [];
		const waiting = { open: 0, switchChat: (id) => switched.push(id) };
		const result = await refusalDialogHandler(ui, waiting, { emit: events.emit, sessionId: "lane-host" })(request(), { signal: new AbortController().signal, requestId: "h1" });
		assert.deepEqual(result, { behavior: "completed", result: "retry_fallback" });
		assert.deepEqual(switched, ["claude-opus-4-8"]);
		assert.equal(ui.asked.length, 0);
		assert.equal(seen[0].version, 1);
		assert.equal(seen[0].sessionId, "lane-host");
		assert.equal(seen[0].originalModel, "claude-fable-5-2");
		assert.equal(seen[0].fallbackModel, "claude-opus-4-8");
		assert.equal(seen[0].category, "cyber");
		assert.equal(seen[0].canSwitchChat, true);
	});

	it("asks through Pi's select when no host claims it", async () => {
		const events = bus();
		events.on(REFUSAL_QUESTION_EVENT, () => { /* sees it, does not claim */ });
		const ui = fakeUI(({ options }) => options[0]);
		const result = await refusalDialogHandler(ui, { open: 0 }, { emit: events.emit, sessionId: "lane-tui" })(request(), { signal: new AbortController().signal, requestId: "h2" });
		assert.deepEqual(result, { behavior: "completed", result: "retry_fallback" });
		assert.equal(ui.asked.length, 1);
	});

	it("lets the refusal stand when the host declines, or when Claude Code withdraws the question", async () => {
		const events = bus();
		events.on(REFUSAL_QUESTION_EVENT, (question) => { const answer = question.claim(); setTimeout(() => answer("decline"), 5); });
		const declined = await refusalDialogHandler(fakeUI(() => "x"), { open: 0 }, { emit: events.emit })(request(), { signal: new AbortController().signal, requestId: "h3" });
		assert.deepEqual(declined, { behavior: "cancelled" });
		const quiet = bus();
		let held;
		quiet.on(REFUSAL_QUESTION_EVENT, (question) => { held = question; question.claim(); });
		const controller = new AbortController();
		const pending = refusalDialogHandler(fakeUI(() => "x"), { open: 0 }, { emit: quiet.emit })(request(), { signal: controller.signal, requestId: "h4" });
		await new Promise((r) => setImmediate(r));
		controller.abort();
		assert.deepEqual(await pending, { behavior: "cancelled" });
		assert.equal(held.signal.aborted, true, "the host sees the question withdrawn");
	});
});

describe("the stream-idle watchdog while the user decides", () => {
	it("never fires while a question is open, and restarts the clock when it is answered", () => {
		let now = 0;
		const timers = [];
		const state = { activeQuery: {}, currentPiStream: {}, turnOutput: { timestamp: 0 }, waitingToolCalls: 0, waitingUserDialogs: 1 };
		const timeouts = [];
		const watchdog = createStreamIdleWatchdog({
			clearTimer: (timer) => { timer.cancelled = true; },
			getState: () => state,
			now: () => now,
			onTimeout: (info) => timeouts.push(info),
			setTimer: (fn, delayMs) => {
				const timer = { cancelled: false, delayMs, fn };
				timers.push(timer);
				return timer;
			},
			timeoutMs: 1_000,
		});
		watchdog.refresh();
		for (now = 1_000; now <= 600_000; now += 1_000) timers.at(-1).fn();
		assert.equal(timeouts.length, 0, "ten minutes of a person deciding is not a stall");
		// The answer arrives at the last recheck.
		now = 600_000;
		state.waitingUserDialogs = 0;
		watchdog.refresh();
		now += 999;
		timers.at(-1).fn();
		assert.equal(timeouts.length, 0);
		now += 1;
		timers.at(-1).fn();
		assert.equal(timeouts.length, 1, "silence after the answer counts again");
	});
});
