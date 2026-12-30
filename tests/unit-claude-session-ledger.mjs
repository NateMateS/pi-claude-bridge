// Every Claude session the bridge creates or restores stays in its ledger
// until it is deleted or left to the Pi session file whose marker resumes it
// (session-ledger.ts). A session that drops out of every record is deleted
// once nothing can write it (session-retirement.ts), and a deletion this Pi
// process does not live to make is left in a journal for the next one
// (retirement-journal.ts).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { streamClaudeAgentSdk } from "../src/index.ts";
import { getSharedSession, markSessionForRebuild, setSharedSession } from "../src/bridge-state.ts";
import { ctx } from "../src/query-state.ts";
import { runInRequestLane } from "../src/request-lane.ts";
import { sweepRetirementJournal } from "../src/retirement-journal.ts";
import { __testOwnedSessionIds, ownSession, sessionCreated } from "../src/session-ledger.ts";
import { __testRetirementsSettled, __testSetChildExitMs, noteClaudeCodeChild, noteQueryRunning, retireSession, retireUnheldSessions } from "../src/session-retirement.ts";
import { installFakeClaudeCode, piSession, usePiSessionTestEnv } from "./lib/pi-session-harness.mjs";
import { collect } from "./lib/stream-harness.mjs";
import { model } from "./lib/model.mjs";

const ws = usePiSessionTestEnv("bridge-session-ledger-");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const system = { role: "system", content: "Pi instructions", timestamp: 0 };
const user = (content) => ({ role: "user", content, timestamp: Date.now() });

const journalDir = () => join(process.env.PI_CODING_AGENT_DIR, "claude-bridge-retiring");
const journalEntry = (sessionId) => join(journalDir(), `${sessionId}.json`);

// The Pi agent directory, which holds the journal, is the test's own: test
// files run in parallel processes, each of whose bridges sweeps the journal.
let agentDir;
beforeEach(() => {
	agentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(ws.root, "pi-agent");
});

afterEach(() => {
	process.env.PI_CODING_AGENT_DIR = agentDir;
	__testSetChildExitMs();
});

/** Resolves once the ledger no longer holds `sessionId`: its retirement ran.
 *  A request's lane is released after its Pi stream has ended. */
async function forgotten(sessionId) {
	const deadline = Date.now() + 2000;
	while (__testOwnedSessionIds().includes(sessionId) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
	await __testRetirementsSettled();
	assert.equal(__testOwnedSessionIds().includes(sessionId), false, `session ${sessionId} was never retired`);
}

describe("the session id of a query that resumes nothing", () => {
	it("is the bridge's, in the ledger before Claude Code starts, and a query that resumes passes none", async () => {
		const ownedAtSpawn = [];
		const { queries } = installFakeClaudeCode(ws, { spawned: (options) => ownedAtSpawn.push(__testOwnedSessionIds().includes(options.sessionId)) });
		const pi = piSession(ws, { saved: true });
		pi.start("startup");
		await pi.prompt("first");
		await pi.prompt("second");

		assert.match(queries[0].sessionId, UUID);
		assert.equal(queries[0].resume, undefined);
		assert.equal(ownedAtSpawn[0], true, "the ledger holds it before Claude Code can write it");
		assert.equal(queries[1].resume, queries[0].sessionId);
		assert.equal(queries[1].sessionId, undefined, "Claude Code refuses a session id alongside resume");
	});

	it("is not passed to the continuation that replays a deferred message, which resumes", async () => {
		let spawns = 0;
		const { queries, sessions } = installFakeClaudeCode(ws, { spawned: () => { if (spawns++ === 0) ctx().deferredUserMessages.push({ text: "steer" }); } });
		const pi = piSession(ws, { saved: true });
		pi.start("startup");
		await pi.prompt("first");

		assert.equal(queries.length, 2);
		assert.equal(queries[1].resume, sessions[0]);
		assert.equal(queries[1].sessionId, undefined);
	});
});

// A host that gives a chat another Claude account sets CLAUDE_CONFIG_DIR to
// that account's login folder between two prompts of one Pi process.
describe("a conversation whose login folder changes between prompts", () => {
	it("goes on in a new session there when that folder does not have its session, and back again", async () => {
		const { queries } = installFakeClaudeCode(ws);
		const pi = piSession(ws, { saved: true });
		pi.start("startup");
		await pi.prompt("first");
		await pi.prompt("second");
		const [here, there] = [ws.claudeDir, join(ws.root, "claude-second")];
		const original = queries[1].resume;

		process.env.CLAUDE_CONFIG_DIR = there;
		await pi.prompt("third");
		const moved = queries[2].resume;
		assert.match(moved, UUID);
		assert.notEqual(moved, original, "Claude Code has no such session in this folder");
		assert.equal(queries[2].env.CLAUDE_CONFIG_DIR, there);
		assert.equal(runInRequestLane(pi.id, () => getSharedSession()).sessionId, moved);
		await forgotten(original);
		assert.equal(existsSync(ws.transcriptOf(original, here)), false, "the replaced session is deleted from the folder it was in");

		await pi.prompt("fourth");
		assert.equal(queries[3].resume, moved, "the next prompt resumes it");

		process.env.CLAUDE_CONFIG_DIR = here;
		await pi.prompt("fifth");
		assert.notEqual(queries[4].resume, moved);
		assert.equal(existsSync(ws.transcriptOf(queries[4].resume, here)), true);
		await forgotten(moved);
		assert.equal(existsSync(ws.transcriptOf(moved, there)), false);
	});

	it("gets Pi's history in the session written there", async () => {
		let written;
		const { queries } = installFakeClaudeCode(ws, { spawned: (options) => { if (options.resume) written = readFileSync(ws.transcriptOf(options.resume, options.env.CLAUDE_CONFIG_DIR), "utf8"); } });
		const pi = piSession(ws, { saved: true });
		pi.start("startup");
		await pi.prompt("the word is marlin");
		process.env.CLAUDE_CONFIG_DIR = join(ws.root, "claude-second");
		await pi.prompt("second");
		assert.equal(queries.length, 2);
		assert.match(written, /the word is marlin/);
		assert.match(written, /answer/);
	});

	it("resumes the same session where the folders share their projects", async () => {
		const { queries } = installFakeClaudeCode(ws);
		const pi = piSession(ws, { saved: true });
		pi.start("startup");
		await pi.prompt("first");
		const there = join(ws.root, "claude-second");
		mkdirSync(there);
		symlinkSync(join(ws.claudeDir, "projects"), join(there, "projects"), "junction");
		process.env.CLAUDE_CONFIG_DIR = there;
		await pi.prompt("second");
		assert.equal(queries[1].resume, queries[0].sessionId);
		await __testRetirementsSettled();
		assert.equal(existsSync(ws.transcriptOf(queries[0].sessionId)), true);
	});
});

describe("a Claude session no record holds any more", () => {
	it("is deleted once the query whose child failed has closed", async () => {
		const { sessions } = installFakeClaudeCode(ws, { fails: (n) => n === 1 && new Error("Claude Code exited with code 1") });
		const pi = piSession(ws, { saved: true });
		pi.start("startup");
		await pi.prompt("first");
		const events = await pi.send("second");
		assert.equal(events.some((event) => event.type === "error"), true);
		assert.equal(sessions[1], sessions[0], "the failed query resumed the session");
		assert.equal(runInRequestLane(pi.id, () => getSharedSession()), null, "the failure dropped the record");

		await __testRetirementsSettled();
		assert.equal(existsSync(ws.transcriptOf(sessions[0])), false);
	});

	it("is deleted once a foreign one-shot that made it has closed, and the record's is kept", async () => {
		const { sessions } = installFakeClaudeCode(ws);
		const pi = piSession(ws, { saved: true });
		pi.start("startup");
		await pi.prompt("first");
		// A subagent-shaped request on the session's id while it is idle.
		const events = await collect(streamClaudeAgentSdk(model, { messages: [system, user("an unrelated task")] }, { sessionId: pi.id }));
		assert.equal(events.some((event) => event.type === "done"), true);
		assert.equal(sessions.length, 2);
		assert.notEqual(sessions[1], sessions[0], "the foreign request ran as a one-shot");

		await forgotten(sessions[1]);
		assert.equal(existsSync(ws.transcriptOf(sessions[1])), false);
		assert.equal(existsSync(ws.transcriptOf(sessions[0])), true);
	});

	it("is deleted when the ephemeral request that made it is released", async () => {
		const { sessions } = installFakeClaudeCode(ws);
		// Pi's compaction and branch summaries: cacheRetention "none" and a
		// fresh session id per call.
		const events = await collect(streamClaudeAgentSdk(model, { messages: [system, user("summarize this")] }, { sessionId: randomUUID(), cacheRetention: "none", cwd: ws.cwd }));
		assert.equal(events.some((event) => event.type === "done"), true);
		await forgotten(sessions[0]);
		assert.equal(existsSync(ws.transcriptOf(sessions[0])), false);
	});

});

// Pi's bug-report summary passes the live session's own id with
// cacheRetention "none", and an extension's one-shot may too. Its lane is
// released once it settles, which deletes the lane's record.
describe("a one-shot under a live Pi session's id", () => {
	const record = (pi) => runInRequestLane(pi.id, () => getSharedSession());

	it("runs as a query of its own, and leaves the session's record to its next turn, even one owed a rebuild", async () => {
		const { sessions, queries } = installFakeClaudeCode(ws);
		const pi = piSession(ws, { saved: true });
		pi.start("startup");
		await pi.prompt("first");
		// An Esc. isForeignConversation never calls a request another
		// conversation's while the record is owed a rebuild.
		runInRequestLane(pi.id, () => markSessionForRebuild({ reason: "abort" }));
		const before = record(pi);
		// The bug-report summary's shape: one user message holding the conversation.
		const events = await collect(streamClaudeAgentSdk(model, { messages: [user("<conversation>\n[User]: first\n</conversation>\n\nSummarize it.")] }, { sessionId: pi.id, cacheRetention: "none" }));
		assert.equal(events.some((event) => event.type === "done"), true);
		// The request's lane is released after its Pi stream has ended.
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(record(pi), before, "the session's record is untouched");

		assert.notEqual(sessions[1], sessions[0]);
		await forgotten(sessions[1]);
		assert.equal(existsSync(ws.transcriptOf(sessions[1])), false);
		await pi.prompt("second");
		assert.equal(queries.at(-1).resume, sessions[0], "the session's next turn resumes its own Claude session");
	});

	it("never continues the session's Claude session, even when it carries the session's whole history", async () => {
		const { sessions, queries } = installFakeClaudeCode(ws);
		const pi = piSession(ws, { saved: true });
		pi.start("startup");
		await pi.prompt("first");
		const before = record(pi);
		const events = await collect(streamClaudeAgentSdk(model, { messages: [...pi.history, user("summarize this session")] }, { sessionId: pi.id, cacheRetention: "none" }));
		assert.equal(events.some((event) => event.type === "done"), true);
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.notEqual(queries[1].resume, sessions[0], "the one-shot wrote nothing into the session's Claude session");
		assert.equal(record(pi), before, "the session's record is untouched");

		await forgotten(sessions[1]);
		await pi.prompt("second");
		assert.equal(queries.at(-1).resume, sessions[0]);
		await pi.shutdown("quit");
		await __testRetirementsSettled();
		assert.equal(existsSync(ws.transcriptOf(sessions[0])), true, "the session's marker names it");
	});
});

describe("the end of a Pi session with a file", () => {
	it("keeps the Claude session its latest marker names and deletes the others of its lane", async () => {
		const { sessions } = installFakeClaudeCode(ws);
		const pi = piSession(ws, { saved: true });
		pi.start("startup");
		await pi.prompt("first");
		// A rebuild's session, whose query never got to persist a marker.
		const unmarked = randomUUID();
		ws.writeTranscript(unmarked);
		runInRequestLane(pi.id, () => setSharedSession({ ...getSharedSession(), sessionId: unmarked }));

		await pi.shutdown("quit");
		await __testRetirementsSettled();
		assert.equal(existsSync(ws.transcriptOf(sessions[0])), true);
		assert.equal(existsSync(ws.transcriptOf(unmarked)), false);
	});

	it("leaves the parent's session to the parent's file at a /fork", async () => {
		const { sessions } = installFakeClaudeCode(ws);
		const parent = piSession(ws, { saved: true });
		parent.start("startup");
		await parent.prompt("first");
		await parent.shutdown("fork");
		const fork = piSession(ws, { saved: true, entries: [...parent.entries], history: parent.history });
		fork.start("fork");
		await fork.prompt("in the fork");
		assert.equal(sessions.length, 2);
		assert.notEqual(sessions[1], sessions[0], "the fork rebuilt into a session of its own");

		await __testRetirementsSettled();
		assert.equal(existsSync(ws.transcriptOf(sessions[0])), true);
		assert.equal(existsSync(ws.transcriptOf(sessions[1])), true);
	});
});

describe("an in-memory /fork", () => {
	it("deletes the parent's session once the fork's first query, which copied from it, has closed", async () => {
		const { sessions } = installFakeClaudeCode(ws);
		const pi = piSession(ws);
		pi.start("startup");
		await pi.prompt("first");
		await pi.fork();
		await pi.prompt("in the fork");
		assert.notEqual(sessions[1], sessions[0]);

		await __testRetirementsSettled();
		assert.equal(existsSync(ws.transcriptOf(sessions[0])), false);
		assert.equal(existsSync(ws.transcriptOf(sessions[1])), true);
		await pi.shutdown("quit");
		assert.equal(existsSync(ws.transcriptOf(sessions[1])), false);
	});
});

describe("a retirement", () => {
	it("passes over a session while the query that starts it runs", async () => {
		const lane = `pi-${randomUUID()}`;
		const sessionId = randomUUID();
		const transcript = ws.writeTranscript(sessionId);
		const closed = runInRequestLane(lane, () => {
			ownSession(sessionId, ws.cwd, ws.claudeDir, { creating: true });
			return noteQueryRunning();
		});
		try {
			// Another query of the lane closes: the session is no record's yet.
			retireUnheldSessions(lane);
			assert.equal(existsSync(journalEntry(sessionId)), false, "no retirement was decided");
		} finally {
			// Its own query closes without persisting it: a failed one.
			closed();
		}
		sessionCreated(sessionId);
		retireUnheldSessions(lane);
		await __testRetirementsSettled();
		assert.equal(existsSync(transcript), false);
	});

	it("of a session restored from a marker waits for the child of the process that wrote it", async () => {
		__testSetChildExitMs(200);
		const lane = `pi-${randomUUID()}`;
		const sessionId = randomUUID();
		const transcript = ws.writeTranscript(sessionId);
		runInRequestLane(lane, () => {
			ownSession(sessionId, ws.cwd, ws.claudeDir, { restored: true });
			retireSession(sessionId, ws.cwd, ws.claudeDir);
		});
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.equal(existsSync(transcript), true, "an earlier process's child may still write it");
		// The retirement waits on an unref'd timer, which holds no event loop
		// open: Node 22's runner would cancel the file when nothing else does.
		const keepAlive = setTimeout(() => {}, 1_000);
		try {
			await __testRetirementsSettled();
		} finally {
			clearTimeout(keepAlive);
		}
		assert.equal(existsSync(transcript), false);
	});
});

describe("the retirement journal", () => {
	it("holds an in-memory Pi session's Claude session from before its child starts until it is deleted", async () => {
		const journaledAtSpawn = [];
		const { sessions } = installFakeClaudeCode(ws, { spawned: (options) => journaledAtSpawn.push(existsSync(journalEntry(options.sessionId))) });
		const pi = piSession(ws);
		pi.start("startup");
		await pi.prompt("first");
		assert.deepEqual(journaledAtSpawn, [true]);
		const entry = JSON.parse(readFileSync(journalEntry(sessions[0]), "utf8"));
		assert.equal(entry.pid, process.pid);
		assert.equal(entry.cwd, ws.cwd);
		assert.equal(entry.claudeDir, ws.claudeDir);

		await pi.shutdown("quit");
		assert.equal(existsSync(ws.transcriptOf(sessions[0])), false);
		assert.equal(existsSync(journalEntry(sessions[0])), false);
	});

	it("holds no Claude session of a Pi session with a file before its retirement is decided", async () => {
		const journaledAtSpawn = [];
		const { sessions } = installFakeClaudeCode(ws, { spawned: (options) => journaledAtSpawn.push(existsSync(journalEntry(options.sessionId))) });
		const pi = piSession(ws, { saved: true });
		pi.start("startup");
		await pi.prompt("first");
		assert.deepEqual(journaledAtSpawn, [false], "a crash must not delete what the session's marker resumes");

		await pi.shutdown("quit");
		await __testRetirementsSettled();
		assert.equal(existsSync(journalEntry(sessions[0])), false);
		assert.equal(existsSync(ws.transcriptOf(sessions[0])), true);
	});

	it("holds a rotated session from the rotation on, while its child may still write it", async () => {
		__testSetChildExitMs(60_000);
		const child = Object.assign(new EventEmitter(), { pid: 4243 });
		let spawns = 0;
		const { sessions } = installFakeClaudeCode(ws, { spawned: () => { if (spawns++ === 0) noteClaudeCodeChild(child); } });
		const pi = piSession(ws, { saved: true });
		pi.start("startup");
		await pi.prompt("first");
		// An abort's mark: the killed child may still be flushing.
		runInRequestLane(pi.id, () => markSessionForRebuild({ reason: "abort", forceRotate: true }));
		try {
			await pi.prompt("second");
			assert.notEqual(sessions[1], sessions[0], "the rebuild rotated");
			assert.equal(existsSync(journalEntry(sessions[0])), true);
			assert.equal(existsSync(ws.transcriptOf(sessions[0])), true, "the child may still write it");
		} finally {
			child.emit("exit", 0, null);
		}
		await __testRetirementsSettled();
		assert.equal(existsSync(ws.transcriptOf(sessions[0])), false);
		assert.equal(existsSync(journalEntry(sessions[0])), false);
	});
});

describe("sweepRetirementJournal", () => {
	/** The pid of a process that has exited. */
	async function exitedPid() {
		const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
		await once(child, "exit");
		return child.pid;
	}

	/** A process that runs until the test kills it. */
	function runningProcess(t) {
		const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
		t.after(() => child.kill());
		return child;
	}

	/** A journal entry for a new transcript, left by process `pid`. */
	function journaled(pid, started = 1) {
		const sessionId = randomUUID();
		const transcript = ws.writeTranscript(sessionId);
		mkdirSync(journalDir(), { recursive: true });
		writeFileSync(journalEntry(sessionId), JSON.stringify({ sessionId, cwd: ws.cwd, claudeDir: ws.claudeDir, pid, started }));
		return { sessionId, transcript };
	}

	it("deletes a session whose process has exited, and its entry", async () => {
		const { sessionId, transcript } = journaled(await exitedPid());
		assert.deepEqual(sweepRetirementJournal(), [sessionId]);
		assert.equal(existsSync(transcript), false);
		assert.equal(existsSync(journalEntry(sessionId)), false);
	});

	it("keeps a session whose process still runs", (t) => {
		const { sessionId, transcript } = journaled(runningProcess(t).pid);
		assert.deepEqual(sweepRetirementJournal(), []);
		assert.equal(existsSync(transcript), true);
		assert.equal(existsSync(journalEntry(sessionId)), true);
	});

	it("keeps a session while a Claude Code child its exited process recorded runs", async (t) => {
		const pid = await exitedPid();
		const { sessionId, transcript } = journaled(pid);
		const child = runningProcess(t);
		const processFile = join(journalDir(), `process-${pid}-1.json`);
		writeFileSync(processFile, JSON.stringify({ children: [child.pid] }));
		assert.deepEqual(sweepRetirementJournal(), []);
		assert.equal(existsSync(transcript), true);
		assert.equal(existsSync(processFile), true);

		child.kill();
		await once(child, "exit");
		assert.deepEqual(sweepRetirementJournal(), [sessionId]);
		assert.equal(existsSync(transcript), false);
		assert.equal(existsSync(processFile), false);
	});

	it("keeps a session a record of this process holds, and drops its entry", async () => {
		const { sessionId, transcript } = journaled(await exitedPid());
		runInRequestLane(`pi-${randomUUID()}`, () => setSharedSession({ sessionId, cursor: 0, cwd: ws.cwd }));
		assert.deepEqual(sweepRetirementJournal(), []);
		assert.equal(existsSync(transcript), true);
		assert.equal(existsSync(journalEntry(sessionId)), false);
	});

	it("drops an entry it cannot read", () => {
		const sessionId = randomUUID();
		mkdirSync(journalDir(), { recursive: true });
		writeFileSync(journalEntry(sessionId), "not json");
		assert.deepEqual(sweepRetirementJournal(), []);
		assert.equal(existsSync(journalEntry(sessionId)), false);
	});
});
