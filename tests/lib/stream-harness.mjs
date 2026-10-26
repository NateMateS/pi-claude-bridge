// Shared setup for tests that drive streamClaudeAgentSdk against a fake
// Claude Code query, without spending Claude usage.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { __testSetBridgeIntegrityState, setExtensionApi } from "../../src/bridge-state.ts";
import { resetStack } from "../../src/query-state.ts";
import { __testSetSdkQueryFactory } from "../../src/sdk-query.ts";

/** Every event a stream yields, once it ends. */
export async function collect(stream) {
	const events = [];
	for await (const event of stream) events.push(event);
	return events;
}

export const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls `check` until it holds, failing the test after `ms`. */
export async function waitFor(check, what = "condition", ms = 1000) {
	const deadline = Date.now() + ms;
	while (!check() && Date.now() < deadline) await tick(5);
	assert.ok(check(), `timed out waiting for ${what}`);
}

/** A fake SDK query whose messages are what `run` yields. `stop` runs on
 *  close() and on interrupt(). */
export function fakeQuery(run, stop = () => {}) {
	return {
		[Symbol.asyncIterator]: run,
		close() { stop(); },
		async interrupt() { stop(); },
	};
}

/** An MCP client connected to `server` (an McpServer instance, such as the
 *  bridge's `options.mcpServers["custom-tools"].instance`), the way Claude Code
 *  connects. `beforeConnect` can register notification handlers first. */
export async function connectMcpClient(server, beforeConnect = () => {}) {
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	const client = new Client({ name: "fake-claude-code", version: "1.0.0" });
	beforeConnect(client);
	await client.connect(clientTransport);
	return client;
}

function useBridgeState() {
	resetStack();
	__testSetBridgeIntegrityState({ sharedSession: null, ui: { notify: () => {} } });
	setExtensionApi({ events: { emit: () => {} }, appendEntry: () => {} });
}

function resetBridgeState() {
	__testSetSdkQueryFactory();
	setExtensionApi(undefined);
	resetStack();
	__testSetBridgeIntegrityState({ sharedSession: null, ui: null });
}

/** Before each test: no stream idle timeout, an env token for the credential
 *  presence check, a diag log in a fresh temp dir (`env.dir`), and empty
 *  bridge state. After each test it undoes all of it. */
export function useStreamTestEnv(prefix) {
	const env = { dir: undefined };
	beforeEach(() => {
		process.env.CLAUDE_BRIDGE_STREAM_IDLE_TIMEOUT = "0";
		process.env.CLAUDE_CODE_OAUTH_TOKEN = "test-token";
		env.dir = mkdtempSync(join(tmpdir(), prefix));
		process.env.CLAUDE_BRIDGE_DIAG_PATH = join(env.dir, "diag.log");
		useBridgeState();
	});
	afterEach(() => {
		delete process.env.CLAUDE_BRIDGE_STREAM_IDLE_TIMEOUT;
		delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
		delete process.env.CLAUDE_BRIDGE_DIAG_PATH;
		rmSync(env.dir, { recursive: true, force: true });
		resetBridgeState();
	});
	return env;
}

/** useStreamTestEnv, with the temp dir (`env.dir`) also as CLAUDE_CONFIG_DIR,
 *  where Claude Code sessions are written, and a timer that keeps the process
 *  alive while a test awaits a query. */
export function useClaudeDirTestEnv(prefix) {
	const env = { dir: undefined };
	let hold;
	beforeEach(() => {
		hold = setInterval(() => {}, 1000);
		env.dir = mkdtempSync(join(tmpdir(), prefix));
		process.env.CLAUDE_CONFIG_DIR = env.dir;
		process.env.CLAUDE_CODE_OAUTH_TOKEN = "offline-test";
		process.env.CLAUDE_BRIDGE_STREAM_IDLE_TIMEOUT = "0";
		process.env.CLAUDE_BRIDGE_DIAG_PATH = join(env.dir, "diag.log");
		useBridgeState();
	});
	afterEach(() => {
		clearInterval(hold);
		resetBridgeState();
		delete process.env.CLAUDE_CONFIG_DIR;
		delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
		delete process.env.CLAUDE_BRIDGE_STREAM_IDLE_TIMEOUT;
		delete process.env.CLAUDE_BRIDGE_DIAG_PATH;
		rmSync(env.dir, { recursive: true, force: true });
	});
	return env;
}
