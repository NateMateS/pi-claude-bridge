// A Pi session Pi keeps no file for (`pi --no-session`, as print-mode
// one-shots run) leaves no marker to resume its Claude sessions once it ends,
// so the bridge deletes them at its session_shutdown, which Pi awaits before
// it exits, once the queries and Claude Code children that could write them
// are gone. A /reload goes on in the same lane and keeps them; an in-memory
// /fork leaves them to its first rebuild, which copies from them.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";

import { getSharedSession, setSharedSession } from "../src/bridge-state.ts";
import { spawnClaudeCodeWithDiagnostics } from "../src/claude-executable.ts";
import { currentRequestLaneId, runInRequestLane } from "../src/request-lane.ts";
import { sdkQuery } from "../src/sdk-query.ts";
import { ownSession } from "../src/session-ledger.ts";
import { __testRetirementsSettled, endPiSessionLane, noteClaudeCodeChild } from "../src/session-retirement.ts";
import { installFakeClaudeCode, piSession, usePiSessionTestEnv } from "./lib/pi-session-harness.mjs";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const ws = usePiSessionTestEnv("bridge-unsaved-session-");

describe("the Claude sessions of a Pi session kept in memory", () => {
	for (const reason of ["quit", "new", "resume"]) {
		it(`are deleted before its session_shutdown settles (${reason})`, async () => {
			const { sessions } = installFakeClaudeCode(ws);
			const pi = piSession(ws);
			pi.start("startup");
			await pi.prompt("first");
			await pi.prompt("second");
			assert.equal(sessions.length, 2);
			assert.equal(sessions[1], sessions[0], "the second prompt resumed the first session");
			assert.equal(existsSync(ws.transcriptOf(sessions[0])), true);

			await pi.shutdown(reason);
			assert.equal(existsSync(ws.transcriptOf(sessions[0])), false);
		});
	}

	it("are kept when the Pi session has a file to resume them from", async () => {
		const { sessions } = installFakeClaudeCode(ws);
		const pi = piSession(ws, { saved: true });
		pi.start("startup");
		await pi.prompt("first");

		await pi.shutdown("quit");
		await __testRetirementsSettled();
		assert.equal(existsSync(ws.transcriptOf(sessions[0])), true);
	});

	it("outlive a /reload, which resumes them, and are deleted when the session ends", async () => {
		const { sessions } = installFakeClaudeCode(ws);
		const pi = piSession(ws);
		pi.start("startup");
		await pi.prompt("first");

		await pi.reload();
		await __testRetirementsSettled();
		assert.equal(existsSync(ws.transcriptOf(sessions[0])), true);
		await pi.prompt("second");
		assert.deepEqual(sessions, [sessions[0], sessions[0]], "the prompt after the reload resumed the session");

		await pi.shutdown("quit");
		assert.equal(existsSync(ws.transcriptOf(sessions[0])), false);
	});

	it("outlive a /reload that drops their record, and are deleted when the session ends", async () => {
		const { sessions } = installFakeClaudeCode(ws);
		const pi = piSession(ws);
		pi.start("startup");
		await pi.prompt("first");
		// An aborted query's child may still be writing: the reloaded copy
		// starts without the record, and the next prompt a new session.
		runInRequestLane(pi.id, () => setSharedSession({ ...getSharedSession(), forceRotate: true }));

		await pi.reload();
		await pi.prompt("second");
		assert.equal(sessions.length, 2);
		assert.notEqual(sessions[1], sessions[0], "the prompt after the reload started a new session");

		await pi.shutdown("quit");
		assert.equal(existsSync(ws.transcriptOf(sessions[0])), false);
		assert.equal(existsSync(ws.transcriptOf(sessions[1])), false);
	});

	it("outlive an in-memory /fork, whose first rebuild copies from them, and are deleted when the fork ends", async () => {
		const { sessions } = installFakeClaudeCode(ws);
		const pi = piSession(ws);
		pi.start("startup");
		await pi.prompt("first");

		await pi.fork();
		await __testRetirementsSettled();
		assert.equal(existsSync(ws.transcriptOf(sessions[0])), true);

		await pi.shutdown("quit");
		assert.equal(existsSync(ws.transcriptOf(sessions[0])), false);
	});

	it("leave alone the session an inherited record names, which is its parent's", async () => {
		installFakeClaudeCode(ws);
		const pi = piSession(ws);
		pi.start("startup");
		const parentSession = randomUUID();
		const parentTranscript = ws.writeTranscript(parentSession);
		runInRequestLane(pi.id, () => setSharedSession({ sessionId: parentSession, cursor: 1, cwd: ws.cwd, needsRebuild: true, rebuildReason: "inherited", inherited: true }));

		await pi.shutdown("quit");
		await __testRetirementsSettled();
		assert.equal(existsSync(parentTranscript), true);
	});

	it("are deleted only once the Claude Code child of their query has exited", async () => {
		const child = Object.assign(new EventEmitter(), { pid: 4242 });
		const { sessions } = installFakeClaudeCode(ws, { spawned: () => noteClaudeCodeChild(child) });
		const pi = piSession(ws);
		pi.start("startup");
		await pi.prompt("first");

		let settled = false;
		const ended = pi.shutdown("quit").then(() => { settled = true; });
		await delay(50);
		assert.equal(settled, false, "the shutdown waits for the child");
		assert.equal(existsSync(ws.transcriptOf(sessions[0])), true, "the child may still write it");

		child.emit("exit", 0, null);
		await ended;
		assert.equal(existsSync(ws.transcriptOf(sessions[0])), false);
	});
});

describe("the Claude Code children a deletion waits for", () => {
	it("include a child the bridge spawned, in the lane it was spawned in", async () => {
		const sessionId = randomUUID();
		const transcript = ws.writeTranscript(sessionId);
		const child = runInRequestLane("lane-spawned", () => spawnClaudeCodeWithDiagnostics({
			command: process.execPath,
			args: ["-e", "setTimeout(() => {}, 1000)"],
			cwd: ws.cwd,
			env: process.env,
			signal: new AbortController().signal,
		}));

		const ended = runInRequestLane("lane-spawned", () => {
			ownSession(sessionId, ws.cwd, ws.claudeDir);
			return endPiSessionLane("quit", undefined);
		});
		await delay(200);
		assert.equal(existsSync(transcript), true, "the child may still write it");
		await ended;
		assert.notEqual(child.exitCode, null, "deleted only once the child exited");
		assert.equal(existsSync(transcript), false);
	});

	it("are spawned by the agent SDK inside query(), in the lane of its caller", async () => {
		let lane = "never spawned";
		// The agent SDK's own query(): no test factory is installed here.
		const started = runInRequestLane("lane-sdk", () => sdkQuery({
			prompt: "hello",
			options: {
				pathToClaudeCodeExecutable: process.execPath,
				spawnClaudeCodeProcess: () => {
					lane = currentRequestLaneId();
					return exitingProcess();
				},
			},
		}));
		assert.equal(lane, "lane-sdk");
		started.close();
		try { for await (const _message of started) { /* drain */ } } catch { /* the fake child sends nothing */ }
	});
});

/** A child process stand-in that exits at once, sending nothing. */
function exitingProcess() {
	const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), killed: false, exitCode: null });
	const exit = () => {
		if (child.exitCode !== null) return;
		child.exitCode = 0;
		child.stdout.end();
		child.emit("exit", 0, null);
	};
	child.kill = () => { exit(); return true; };
	setImmediate(exit);
	return child;
}
