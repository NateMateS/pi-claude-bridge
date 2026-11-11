// An exported gateway URL or API credential must not silently reroute a Claude
// Code child away from the subscription login.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import { buildClaudeQueryOptions } from "../src/query-options.ts";

const ROUTING_KEYS = ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];
const PARENT_SESSION_KEYS = ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_EFFORT"];
const CACHE_KEYS = ["DISABLE_PROMPT_CACHING", "FORCE_PROMPT_CACHING_5M", "ENABLE_PROMPT_CACHING_1H"];
const SENTINEL_KEYS = [...ROUTING_KEYS, ...PARENT_SESSION_KEYS, ...CACHE_KEYS, "CLAUDE_CODE_ENTRYPOINT", "ANTHROPIC_MODEL", "DISABLE_AUTO_COMPACT", "CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS", "CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING", "CLAUDE_CODE_ELEGANT_MEADOW", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "CLAUDE_CODE_DISABLE_FILE_MENTIONS", "CLAUDE_CODE_SILENT_TURN_REMINDER"];
const saved = new Map(SENTINEL_KEYS.map((key) => [key, process.env[key]]));

afterEach(() => {
	for (const [key, value] of saved) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

const model = {
	id: "claude-sonnet-5",
	name: "Claude Sonnet",
	api: "claude-bridge",
	provider: "pi-claude",
	baseUrl: "claude-bridge",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200000,
	maxTokens: 8192,
};

function queryOptions(bridgeConfig, extra = {}) {
	for (const key of ROUTING_KEYS) process.env[key] = `sentinel-${key}`;
	process.env.ANTHROPIC_MODEL = "sentinel-model";
	process.env.DISABLE_AUTO_COMPACT = "0";
	return buildClaudeQueryOptions({
		cwd: tmpdir(),
		requestedModel: model,
		queryModel: model,
		bridgeConfig,
		systemPrompt: "Pi prompt",
		resumeSessionId: null,
		...extra,
	}).queryOptions;
}

function childEnv(bridgeConfig, extra) {
	return queryOptions(bridgeConfig, extra).env;
}

describe("Claude Code child environment", () => {
	it("drops inherited Anthropic routing variables unless provider.inheritAnthropicEnv opts in", () => {
		const env = childEnv({});
		for (const key of ROUTING_KEYS) assert.equal(env[key], undefined, key);
		assert.equal(env.ANTHROPIC_MODEL, "sentinel-model", "unrelated ANTHROPIC_* variables stay");
		assert.equal(env.DISABLE_AUTO_COMPACT, "1", "bridge-owned overrides apply last");

		const inherited = childEnv({ provider: { inheritAnthropicEnv: true } });
		for (const key of ROUTING_KEYS) assert.equal(inherited[key], `sentinel-${key}`, key);
		assert.equal(inherited.DISABLE_AUTO_COMPACT, "1");
	});

	it("makes every imported turn too old for Claude Code to resume as interrupted", () => {
		// Claude Code reads the value as a max age in ms; "0" or unset would let it
		// resume the turn and inject its own continuation prompt.
		process.env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS = "3600000";
		assert.equal(childEnv({}).CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS, "1");
	});

	it("streams tool arguments as Claude writes them", () => {
		process.env.CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING = "0";
		assert.equal(childEnv({}).CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING, "1");
	});

	it("keeps Claude Code from logging every API request into the session file", () => {
		process.env.CLAUDE_CODE_ELEGANT_MEADOW = "1";
		assert.equal(childEnv({}).CLAUDE_CODE_ELEGANT_MEADOW, "0");
	});

	it("keeps Claude Code from adding a mentioned file or its silent-turn reminder to the request", () => {
		process.env.CLAUDE_CODE_DISABLE_FILE_MENTIONS = "0";
		process.env.CLAUDE_CODE_SILENT_TURN_REMINDER = "1";
		const env = childEnv({});
		assert.equal(env.CLAUDE_CODE_DISABLE_FILE_MENTIONS, "1");
		assert.equal(env.CLAUDE_CODE_SILENT_TURN_REMINDER, "0");
	});

	it("does not run as nested in the Claude Code session Pi was started from", () => {
		for (const key of PARENT_SESSION_KEYS) process.env[key] = `parent-${key}`;
		process.env.CLAUDE_CODE_ENTRYPOINT = "sdk-ts";
		process.env.CLAUDE_CODE_OAUTH_TOKEN = "own-token";
		const env = childEnv({});
		for (const key of PARENT_SESSION_KEYS) assert.equal(env[key], undefined, key);
		// The SDK labels an unlabeled child "sdk-ts", which drains a plan's
		// 5-hour window faster; the bridge's own label replaces the parent's.
		assert.equal(env.CLAUDE_CODE_ENTRYPOINT, "pi-claude-bridge");
		assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, "own-token", "the login still passes through");
		assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
	});

	it("turns off Claude Code's background memory consolidation, which its label no longer blocks", () => {
		assert.equal(queryOptions({}).settings.autoDreamEnabled, false);
	});

	it("turns off Claude Code's auto memory in every settings-source choice, over an inherited switch that forces it on", () => {
		// Claude Code 2.1.322 reads CLAUDE_CODE_DISABLE_AUTO_MEMORY first: a truthy
		// value turns auto memory off, a falsy one forces it on over the
		// autoMemoryEnabled setting. The child's flag settings carry "1", and flag
		// settings' env outranks the environment the SDK passes.
		const saved = process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY;
		process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "0";
		try {
			for (const provider of [{}, { settingSources: ["user"] }, { settingSources: ["user", "project", "local"] }, { inheritAnthropicEnv: true }]) {
				const { settings } = queryOptions({ provider });
				assert.equal(settings.autoMemoryEnabled, false);
				assert.equal(settings.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");
			}
		} finally {
			if (saved === undefined) delete process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY;
			else process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = saved;
		}
	});

	it("gives a request the prompt cache its cacheRetention asks for, and a session's turns Claude Code's own", () => {
		for (const key of CACHE_KEYS) delete process.env[key];
		const cacheEnv = (cacheRetention) => {
			const env = childEnv({}, cacheRetention === undefined ? {} : { cacheRetention });
			return Object.fromEntries(CACHE_KEYS.filter((key) => env[key] !== undefined).map((key) => [key, env[key]]));
		};
		// Pi's compaction and branch-summary one-shots: nothing reads their cache back.
		assert.deepEqual(cacheEnv("none"), { DISABLE_PROMPT_CACHING: "1" });
		assert.deepEqual(cacheEnv("short"), { FORCE_PROMPT_CACHING_5M: "1" });
		assert.deepEqual(cacheEnv("long"), { ENABLE_PROMPT_CACHING_1H: "1" });
		assert.deepEqual(cacheEnv(undefined), {}, "a session's turns send none, and keep Claude Code's policy");
		// A switch the bridge's own process carries still reaches every child.
		process.env.FORCE_PROMPT_CACHING_5M = "1";
		assert.equal(childEnv({}).FORCE_PROMPT_CACHING_5M, "1");
	});
});

// Claude Code applies the `env` of the user settings a child loads over the
// environment the SDK passes, so an outside app that writes a gateway there
// (magpie's Claude Code connection) would reroute a child the scrub above
// cleaned. Flag settings outrank user settings key by key, and Claude Code
// reads "" as unset (checked against Claude Code 2.1.322 with a local fake
// API), so the child's flag settings blank each routing key the file sets.
describe("routing variables in the user settings a child loads", () => {
	let configDir;
	const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
	afterEach(() => {
		if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
		else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
		if (configDir) rmSync(configDir, { recursive: true, force: true });
		configDir = undefined;
	});

	function settingsWith(env) {
		configDir = mkdtempSync(join(tmpdir(), "bridge-settings-env-"));
		writeFileSync(join(configDir, "settings.json"), JSON.stringify({ env }));
		return configDir;
	}
	const MAGPIE = { ANTHROPIC_BASE_URL: "http://127.0.0.1:3425", ANTHROPIC_AUTH_TOKEN: "magpie-key", ANTHROPIC_MODEL: "claude-opus-5-5" };
	const USER_SETTINGS = { provider: { settingSources: ["user"] } };
	// The flag settings' env also carries the bridge's own switches; these tests
	// look at the routing keys alone.
	const routingIn = (env) => Object.fromEntries(Object.entries(env ?? {}).filter(([key]) => ROUTING_KEYS.includes(key)));

	it("are blanked in the child's flag settings, in the child's own config dir", () => {
		process.env.CLAUDE_CONFIG_DIR = settingsWith(MAGPIE);
		assert.deepEqual(routingIn(queryOptions(USER_SETTINGS).settings.env), { ANTHROPIC_BASE_URL: "", ANTHROPIC_AUTH_TOKEN: "" });
	});

	it("stay when provider.inheritAnthropicEnv opts in, when no user settings load, or when the file sets none", () => {
		process.env.CLAUDE_CONFIG_DIR = settingsWith(MAGPIE);
		assert.deepEqual(routingIn(queryOptions({ provider: { settingSources: ["user"], inheritAnthropicEnv: true } }).settings.env), {});
		assert.deepEqual(routingIn(queryOptions({}).settings.env), {});
		rmSync(configDir, { recursive: true, force: true });
		process.env.CLAUDE_CONFIG_DIR = settingsWith({ ANTHROPIC_MODEL: "claude-opus-5-5" });
		assert.deepEqual(routingIn(queryOptions(USER_SETTINGS).settings.env), {});
	});
});
