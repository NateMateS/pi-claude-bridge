// A Claude session the bridge no longer needs is deleted once nothing can
// write it again (retire): every query of the lane that writes it has closed
// its SDK query and every Claude Code child that lane started has exited.
// Which sessions those are comes from the ledger (session-ledger.ts):
//
// - A rotated rebuild retires the session it replaced at once
//   (retireSession): the child of an aborted or killed query may still be
//   flushing it.
// - When a query closes, every session of its lane that no record holds any
//   more is retired (retireUnheldSessions): one whose record a failure
//   dropped, an attempt an account retry replaced, a foreign one-shot's, one
//   another account's rebuild replaced.
// - An ephemeral lane's sessions go when the lane is released
//   (retireLaneSessions).
// - A Pi session's end retires its lane's sessions (endPiSessionLane): all of
//   them when Pi keeps no file for it (`pi --no-session`, as print-mode
//   one-shots run), else all but the one its file's latest marker names, which
//   a later process can resume. Pi awaits session_shutdown before it exits,
//   print mode included.
//
// Every retirement, and every session of a lane that leaves no marker from its
// creation on, has a journal entry until it is done (retirement-journal.ts),
// so a process that exits or is killed first leaves it to the next.

import type { ChildProcess } from "node:child_process";
import { deleteSession } from "cc-session-io";
import { sessionIdHeld } from "./bridge-state.ts";
import { debug, parseErrorShape } from "./debug.ts";
import { isLivePiSession } from "./pi-sessions.ts";
import { currentRequestLaneId } from "./request-lane.ts";
import { journalChildExited, journalChildStarted, journalSession, unjournalSession } from "./retirement-journal.ts";
import { endLane, endedLaneSessions, forgetSession, forgetUnsavedLane, laneKeepsMarkers, laneSessions, ownSession, ownedSession, retirableSessions } from "./session-ledger.ts";

// The agent SDK's close() gives the child 2 s to exit, then sends SIGTERM,
// then SIGKILL 5 s later (ProcessTransport.close, agent SDK 0.3.284).
const DEFAULT_CHILD_EXIT_MS = 10_000;
let childExitMs = DEFAULT_CHILD_EXIT_MS;

// How long a session end waits for its deletions: a closed query's iterator
// gets 5 s to end (query-teardown.ts), then its child the time above.
const SESSION_END_WAIT_MS = 15_000;

type Lane = string | undefined;
/** Per lane, one promise per entry, settled once it has ended. */
type LaneRegistry = Map<Lane, Set<Promise<void>>>;

interface RetirementStore {
	/** One promise per query, settled once it has closed its SDK query. */
	running: LaneRegistry;
	retiring: Set<Promise<void>>;
}

// On globalThis like the lane registries: after a /reload, the queries the
// previous module copy started may still be writing.
const RETIREMENT_SYMBOL = Symbol.for("kendex.pi.claude-bridge.session-retirement.v1");
// One promise per Claude Code child, settled once it has exited. A store of
// its own: a module copy loaded before children were tracked made the one
// above without them.
const CHILDREN_SYMBOL = Symbol.for("kendex.pi.claude-bridge.claude-code-children.v1");
// The retirement under way for each Claude session, so a session is retired
// once at a time.
const RETIRING_SESSIONS_SYMBOL = Symbol.for("kendex.pi.claude-bridge.retiring-sessions.v1");

function store(): RetirementStore {
	const host = globalThis as Record<symbol, unknown>;
	let found = host[RETIREMENT_SYMBOL] as RetirementStore | undefined;
	if (!found) {
		found = { running: new Map(), retiring: new Set() };
		host[RETIREMENT_SYMBOL] = found;
	}
	return found;
}

function childrenStore(): LaneRegistry {
	const host = globalThis as Record<symbol, unknown>;
	let found = host[CHILDREN_SYMBOL] as LaneRegistry | undefined;
	if (!found) {
		found = new Map();
		host[CHILDREN_SYMBOL] = found;
	}
	return found;
}

function retiringSessions(): Map<string, Promise<void>> {
	const host = globalThis as Record<symbol, unknown>;
	let found = host[RETIRING_SESSIONS_SYMBOL] as Map<string, Promise<void>> | undefined;
	if (!found) {
		found = new Map();
		host[RETIRING_SESSIONS_SYMBOL] = found;
	}
	return found;
}

function track(registry: LaneRegistry, lane: Lane, ended: Promise<void>): void {
	const entries = registry.get(lane) ?? new Set<Promise<void>>();
	registry.set(lane, entries);
	entries.add(ended);
	void ended.then(() => {
		entries.delete(ended);
		if (entries.size === 0 && registry.get(lane) === entries) registry.delete(lane);
	});
}

// Unref'd: a pending deletion must not hold Pi open at exit.
const delay = (ms: number): Promise<void> => ms === 0
	? Promise.resolve()
	: new Promise((resolve) => setTimeout(resolve, ms).unref?.());

/** Records a query starting in the current lane. Call the returned function
 *  once the query has closed its SDK query. */
export function noteQueryRunning(): () => void {
	let closed!: () => void;
	track(store().running, currentRequestLaneId(), new Promise<void>((resolve) => { closed = resolve; }));
	return closed;
}

/** Records a Claude Code child until it exits, in the current lane: the agent
 *  SDK spawns it inside query() (ProcessTransport's constructor), so that is
 *  the lane of the query that started it. */
export function noteClaudeCodeChild(child: ChildProcess): void {
	const pid = child.pid;
	if (pid !== undefined) journalChildStarted(pid);
	track(childrenStore(), currentRequestLaneId(), new Promise<void>((resolve) => {
		child.once("exit", () => {
			if (pid !== undefined) journalChildExited(pid);
			resolve();
		});
		// A child that never started emits error, and may never emit exit.
		child.once("error", () => { if (child.pid === undefined) resolve(); });
	}));
}

/** Settles once the queries running in `lane` now have closed, then every
 *  child the lane holds by then has exited or had childExitMs to. */
function writersGone(lane: Lane): Promise<void> {
	return Promise.all([...(store().running.get(lane) ?? [])]).then(async () => {
		const children = [...(childrenStore().get(lane) ?? [])];
		if (children.length > 0) await Promise.race([Promise.all(children), delay(childExitMs)]);
	});
}

/** Deletes Claude session `sessionId` once nothing can write it, unless by
 *  then a record holds it again or its Pi session's file was given it
 *  (leaveToPiSession). A deletion that fails stays in the ledger and the
 *  journal, for the next retirement or the next process to retry. */
function retire(sessionId: string, why: string): Promise<void> {
	const underWay = retiringSessions().get(sessionId);
	if (underWay) return underWay;
	const entry = ownedSession(sessionId);
	if (!entry) return Promise.resolve();
	if (!entry.journal && journalSession(sessionId, entry)) entry.journal = "retiring";
	// A writer this process never started: the child of an earlier Pi process
	// whose record was restored from its marker.
	const elsewhere = entry.restoredAt === undefined ? 0 : Math.max(0, childExitMs - (Date.now() - entry.restoredAt));
	const retired = Promise.all([writersGone(entry.lane), delay(elsewhere)]).then(() => {
		if (ownedSession(sessionId) !== entry) {
			debug(`session retirement: ${sessionId.slice(0, 8)} was left to its Pi session's file; kept`);
			return;
		}
		if (sessionIdHeld(sessionId)) {
			if (entry.journal === "retiring") {
				unjournalSession(sessionId);
				entry.journal = undefined;
			}
			debug(`session retirement: ${sessionId.slice(0, 8)} is held by a record again; kept`);
			return;
		}
		try {
			deleteSession(sessionId, entry.cwd, entry.claudeDir);
		} catch (error) {
			debug(`session retirement: deleting ${sessionId.slice(0, 8)} failed: ${parseErrorShape(error)}`);
			return;
		}
		forgetSession(sessionId);
		if (entry.journal) unjournalSession(sessionId);
		debug(`session retirement: deleted ${sessionId.slice(0, 8)}, ${why}`);
	});
	const { retiring } = store();
	retiring.add(retired);
	retiringSessions().set(sessionId, retired);
	void retired.then(() => {
		retiring.delete(retired);
		retiringSessions().delete(sessionId);
	});
	return retired;
}

/** Deletes session `sessionId` of the current lane, which a rotated rebuild
 *  replaced, once no query that could write it is left, unless a record holds
 *  it again by then. */
export function retireSession(sessionId: string, cwd: string, claudeDir: string | undefined): void {
	// The ledger has it from its creation or restore, unless a module copy from
	// before the ledger made it; that one's child may be untracked, so it gets
	// the wait of a restored session.
	ownSession(sessionId, cwd, claudeDir, { restored: true });
	void retire(sessionId, "which a rotated rebuild replaced");
}

/** Once a query of `lane` has closed its SDK query: retires every session of
 *  that lane, and every one whose lane ended, that no record holds. */
export function retireUnheldSessions(lane: Lane): void {
	for (const sessionId of retirableSessions(lane)) {
		if (!sessionIdHeld(sessionId)) void retire(sessionId, "which no record holds");
	}
}

/** Once ephemeral lane `lane` is released, its record deleted: retires its
 *  sessions. A request of a live Pi session never releases that session's
 *  sessions this way, even one that ran in its lane: Pi's bug-report summary
 *  passes the session's own id with cacheRetention "none". */
export function retireLaneSessions(lane: string): void {
	if (isLivePiSession(lane)) return;
	for (const [sessionId] of endLane(lane)) void retire(sessionId, "whose ephemeral lane was released");
}

/** Before a query starts in `lane`: a lane that leaves no marker journals
 *  each of its sessions, from before Claude Code starts, since only this
 *  process could ever resume them. */
export function journalLaneSessions(lane: Lane): void {
	if (laneKeepsMarkers(lane)) return;
	for (const [sessionId, entry] of laneSessions(lane)) {
		if (!entry.journal && journalSession(sessionId, entry)) entry.journal = "created";
	}
}

/** Gives session `sessionId` to the file of lane `lane`'s Pi session, which
 *  can resume it, unless another lane still writes it. */
function leaveToPiSession(sessionId: string, lane: Lane): void {
	const entry = ownedSession(sessionId);
	if (!entry || (entry.lane !== lane && !entry.laneEnded)) return;
	forgetSession(sessionId);
	if (entry.journal) unjournalSession(sessionId);
}

/** At session_shutdown, in the session's lane, before its record is cleared.
 *  `kept`: the Claude session its Pi session's file can resume (its latest
 *  marker's), or undefined when Pi keeps no file for it.
 *
 *  A /reload goes on in the same lane and keeps everything. Anything else ends
 *  the lane, and the sessions not kept are nobody's from then on. A /fork goes
 *  on from them: its first rebuild may copy from the one its inherited record
 *  names, and a later query's close retires them once no record holds them. A
 *  quit, /new or /resume retires them now, along with every other session
 *  whose lane ended. Resolves once those are deleted, or after
 *  SESSION_END_WAIT_MS with the deletions still going. */
export function endPiSessionLane(reason: string, kept: readonly string[] | undefined): Promise<void> {
	if (reason === "reload") return Promise.resolve();
	const lane = currentRequestLaneId();
	for (const sessionId of kept ?? []) leaveToPiSession(sessionId, lane);
	const ended = endLane(lane);
	forgetUnsavedLane(lane);
	if (reason === "fork") {
		// Their retirement is decided; only its time is not.
		for (const [sessionId, entry] of ended) {
			if (!entry.journal && journalSession(sessionId, entry)) entry.journal = "retiring";
		}
		return Promise.resolve();
	}
	const ending = endedLaneSessions();
	if (ending.length === 0) return Promise.resolve();
	const retired = Promise.all(ending.map((sessionId) => retire(sessionId, "whose Pi session ended")));
	return Promise.race([retired.then(() => {}), delay(SESSION_END_WAIT_MS)]);
}

/** Test seam: resolves once every retirement started so far has run. */
export async function __testRetirementsSettled(): Promise<void> {
	await Promise.all([...store().retiring]);
}

/** Test seam: shorten the wait for a child to exit. No argument restores it. */
export function __testSetChildExitMs(ms?: number): void {
	childExitMs = ms ?? DEFAULT_CHILD_EXIT_MS;
}
