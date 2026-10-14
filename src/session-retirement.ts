// A rotated rebuild (SessionState.forceRotate) leaves the old transcript to
// the Claude Code child that may still be writing it. Nothing reads that file
// again: every later rebuild forks the session that replaced it. So it is
// deleted once every query that could be its writer has ended and its child
// has exited: the queries running in its lane when the rebuild ran.
//
// A Pi session Pi keeps no file for (`pi --no-session`, as print-mode
// one-shots run) leaves its Claude sessions to nobody: once it ends, no marker
// is left to resume them. So they are deleted at its session_shutdown, which
// Pi awaits before it exits.

import type { ChildProcess } from "node:child_process";
import { deleteSession } from "cc-session-io";
import { sessionIdHeld, type SessionState } from "./bridge-state.ts";
import { debug, parseErrorShape } from "./debug.ts";
import { currentRequestLaneId } from "./request-lane.ts";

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
	track(childrenStore(), currentRequestLaneId(), new Promise<void>((resolve) => {
		child.once("exit", () => resolve());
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

function retire(sessionId: string, cwd: string, claudeDir: string | undefined, lane: Lane, writerElsewhere: boolean, why: string): Promise<void> {
	const { retiring } = store();
	// The wait of its own covers a writer this process never started: the
	// child of an earlier Pi process whose record was restored from its marker.
	const gone = writerElsewhere ? Promise.all([writersGone(lane), delay(childExitMs)]) : writersGone(lane);
	const retired = gone.then(() => {
		if (sessionIdHeld(sessionId)) {
			debug(`session retirement: ${sessionId.slice(0, 8)} is held by a record again; kept`);
			return;
		}
		try {
			deleteSession(sessionId, cwd, claudeDir);
			debug(`session retirement: deleted ${sessionId.slice(0, 8)}, ${why}`);
		} catch (error) {
			debug(`session retirement: deleting ${sessionId.slice(0, 8)} failed: ${parseErrorShape(error)}`);
		}
	});
	retiring.add(retired);
	void retired.then(() => retiring.delete(retired));
	return retired;
}

/** Deletes session `sessionId` of the current lane once no query that could
 *  write it is left, unless a record holds it again by then. */
export function retireSession(sessionId: string, cwd: string, claudeDir: string | undefined): void {
	void retire(sessionId, cwd, claudeDir, currentRequestLaneId(), true, "which a rotated rebuild replaced");
}

// The Claude sessions a SessionManager of an in-memory Pi session owns, until
// its session ends for good. A /fork of such a session goes on in the same
// manager, and its first rebuild copies from the parent's session; a /reload
// can drop the record (a live writer, a marker it cannot restore). Both leave
// the sessions to the manager's last session_shutdown. On globalThis: a
// /reload's shutdown and the next one reach different module copies.
const UNSAVED_SESSIONS_SYMBOL = Symbol.for("kendex.pi.claude-bridge.unsaved-sessions.v1");

interface OwnedSession {
	sessionId: string;
	cwd: string;
	claudeDir: string | undefined;
	lane: Lane;
}

function unsavedSessionStore(): WeakMap<object, OwnedSession[]> {
	const host = globalThis as Record<symbol, unknown>;
	let found = host[UNSAVED_SESSIONS_SYMBOL] as WeakMap<object, OwnedSession[]> | undefined;
	if (!found) {
		found = new WeakMap();
		host[UNSAVED_SESSIONS_SYMBOL] = found;
	}
	return found;
}

/** At session_shutdown of a Pi session Pi keeps no file for, in its lane:
 *  `record` is its record at that point. Once the session ends for good (quit,
 *  /new, /resume), deletes every Claude session its manager owned when their
 *  writers are gone; any other end only notes `record`'s. Resolves once they
 *  are deleted, or after SESSION_END_WAIT_MS, with the deletions still going. */
export function endUnsavedSession(sessionManager: object, reason: string, record: SessionState | null): Promise<void> {
	const sessions = unsavedSessionStore();
	const owned = sessions.get(sessionManager) ?? [];
	// An inherited record names the session of the Pi session it was copied
	// from, which is that one's to delete.
	if (record && !record.inherited && !owned.some((entry) => entry.sessionId === record.sessionId)) {
		owned.push({ sessionId: record.sessionId, cwd: record.cwd, claudeDir: record.claudeConfigDir, lane: currentRequestLaneId() });
	}
	if (reason !== "quit" && reason !== "new" && reason !== "resume") {
		if (owned.length > 0) sessions.set(sessionManager, owned);
		return Promise.resolve();
	}
	sessions.delete(sessionManager);
	if (owned.length === 0) return Promise.resolve();
	const deleted = Promise.all(owned.map((entry) => retire(entry.sessionId, entry.cwd, entry.claudeDir, entry.lane, false, "whose Pi session ended unsaved")));
	return Promise.race([deleted.then(() => {}), delay(SESSION_END_WAIT_MS)]);
}

/** Test seam: resolves once every retirement started so far has run. */
export async function __testRetirementsSettled(): Promise<void> {
	await Promise.all([...store().retiring]);
}

/** Test seam: shorten the wait for a child to exit. No argument restores it. */
export function __testSetChildExitMs(ms?: number): void {
	childExitMs = ms ?? DEFAULT_CHILD_EXIT_MS;
}
