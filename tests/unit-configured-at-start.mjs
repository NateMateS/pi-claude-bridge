// Pi picks the model it starts on, and restores a reopened chat's, by which
// providers it holds for configured at that moment. Its own check of a native
// provider can end later (on a busy computer it did), so the bridge says with
// its registration that Claude is signed in, and only where Pi takes that.
// Held against Pi's real ModelRuntime and its real loader.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { ModelRuntime, createAgentSessionServices, getAgentDir } from "@earendil-works/pi-coding-agent";

import claudeBridge from "../src/index.ts";

const LOGINS = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_USE_ANTHROPIC_AWS", "CLAUDE_CODE_USE_MANTLE"];
const SET = ["CLAUDE_CONFIG_DIR", "PI_CODING_AGENT_DIR"];
// The Keychain counts for a login on macOS, so nobody is ever signed out there.
const signedOutCanBeSeen = { skip: process.platform === "darwin" };

let root;
let agentDir;
let before;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "bridge-configured-"));
	agentDir = join(root, "agent");
	mkdirSync(agentDir);
	before = { ...process.env };
	for (const name of LOGINS) delete process.env[name];
	Object.assign(process.env, { CLAUDE_CONFIG_DIR: root, PI_CODING_AGENT_DIR: agentDir });
});
afterEach(() => {
	for (const name of [...LOGINS, ...SET]) {
		if (before[name] === undefined) delete process.env[name];
		else process.env[name] = before[name];
	}
	rmSync(root, { recursive: true, force: true });
});
const signIn = () => writeFileSync(join(root, ".credentials.json"), "{}");

/** What loading the bridge registers: the plain registrations, and the native ones. */
function registered() {
	const plain = [];
	const native = [];
	claudeBridge({
		on() {}, registerCommand() {}, registerTool() {}, events: { emit() {} }, appendEntry() {},
		registerProvider: (provider, config) => (typeof provider === "string" ? plain.push([provider, config]) : native.push(provider)),
	});
	return { plain, native };
}
/** Pi's runtime right after it applied them as its loader does, all at once and the plain ones first, with nothing awaited since. */
async function started() {
	const { plain, native } = registered();
	const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json") });
	for (const [id, config] of plain) runtime.registerProvider(id, config);
	for (const provider of native) runtime.registerNativeProvider(provider);
	return runtime;
}
const offered = (runtime) => runtime.getAvailableSnapshot().filter((model) => model.provider === "pi-claude").length;
/** Refreshes until Pi says so: a check overtaken by a later one leaves things as they were. */
async function comesTo(runtime, configured) {
	for (const end = Date.now() + 5_000; runtime.hasConfiguredAuth("pi-claude") !== configured && Date.now() < end;) await runtime.refresh({ allowNetwork: false });
	assert.equal(runtime.hasConfiguredAuth("pi-claude"), configured);
}

describe("whether Pi holds Claude for configured", () => {
	it("is settled with the registration, before any check has ended", async () => {
		signIn();
		const runtime = await started();
		assert.equal(runtime.hasConfiguredAuth("pi-claude"), true);
		const models = offered(runtime);
		assert.ok(models > 0, "its models are offered");
		for (let i = 0; i < 3; i++) {
			await runtime.refresh({ allowNetwork: false });
			assert.equal(offered(runtime), models, "Pi's checks say the same");
		}
	});

	it("is the bridge's own check's to say afterwards: signed out, it goes", signedOutCanBeSeen, async () => {
		signIn();
		const runtime = await started();
		rmSync(join(root, ".credentials.json"));
		await comesTo(runtime, false);
		assert.equal(offered(runtime), 0);
	});

	it("is not claimed where nobody is signed in, and follows a sign-in", signedOutCanBeSeen, async () => {
		const runtime = await started();
		assert.equal(runtime.hasConfiguredAuth("pi-claude"), false);
		assert.equal(offered(runtime), 0);
		signIn();
		await comesTo(runtime, true);
		assert.ok(offered(runtime) > 0);
	});
});

describe("an entry of the user's own for the provider in Pi's models.json", () => {
	const extra = { id: "claude-extra", name: "Extra", contextWindow: 200000, maxTokens: 1000 };
	const other = { baseUrl: "http://127.0.0.1:9/v1", apiKey: "made-up", api: "openai-completions", models: [{ id: "pi-claude", name: "A model of that name" }] };
	const file = (entry) => JSON.stringify({ providers: { other, ...(entry ? { "pi-claude": entry } : {}) } });
	// Whether Pi is told at once; where it isn't, it learns of the login from its own check, as ever.
	for (const [what, text, told] of [
		["none", undefined, true],
		["none, and a model of another provider by that name", file(), true],
		["overrides of a model", file({ modelOverrides: { "claude-haiku-5-5": { name: "Mine" } } }), true],
		["a comment in the file", `// mine\n${file({ modelOverrides: { "claude-haiku-5-5": { name: "Mine" } } })}`, false],
		["an empty one", file({}), false],
		["only a name", file({ name: "My Claude" }), false],
		["a model more", file({ models: [extra] }), false],
		["a model more that has no context", file({ models: [{ ...extra, contextWindow: 0 }] }), false],
		["a login of its own without an address", file({ oauth: "radius", modelOverrides: { "claude-haiku-5-5": { name: "Mine" } } }), false],
	]) {
		it(`never keeps Pi from starting: ${what}`, async () => {
			signIn();
			if (text !== undefined) writeFileSync(join(agentDir, "models.json"), text);
			assert.equal(registered().plain.length, told ? 1 : 0);
			const { diagnostics, modelRuntime } = await createAgentSessionServices({ cwd: root, agentDir, resourceLoaderOptions: { extensionFactories: [claudeBridge], noExtensions: true, noSkills: true } });
			// Pi's command line ends its start over any of these.
			assert.deepEqual(diagnostics.filter(({ type }) => type === "error"), []);
			await comesTo(modelRuntime, true);
			assert.ok(offered(modelRuntime) > 0, "Claude's models are offered");
		});
	}

	it("is looked for where Pi looks, also in a folder given from the current one", async () => {
		signIn();
		writeFileSync(join(agentDir, "models.json"), file({ name: "My Claude" }));
		const cwd = process.cwd();
		process.chdir(root);
		try {
			process.env.PI_CODING_AGENT_DIR = "agent";
			assert.equal(getAgentDir(), "agent", "Pi takes it as it is");
			assert.deepEqual(registered().plain, []);
			const { diagnostics } = await createAgentSessionServices({ cwd: root, agentDir: getAgentDir(), resourceLoaderOptions: { extensionFactories: [claudeBridge], noExtensions: true, noSkills: true } });
			assert.deepEqual(diagnostics.filter(({ type }) => type === "error"), []);
		} finally {
			process.chdir(cwd);
		}
	});
});
