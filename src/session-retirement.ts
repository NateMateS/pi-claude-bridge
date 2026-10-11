// A rotated rebuild (SessionState.forceRotate) leaves the old transcript to
// the Claude Code child that may still be writing it. Nothing reads that file
// again: every later rebuild forks the session that replaced it. So it is
// deleted once every query that could be its writer has ended and its child
// had time to exit: the queries running in its lane when the rebuild ran.

import { deleteSession } from "cc-session-io";
import { sessionIdHeld } from "./bridge-state.ts";
import { debug, parseErrorShape } from "./debug.ts";
import { currentRequestLaneId } from "./request-lane.ts";

// The agent SDK's close() gives the child 2 s to exit, then sends SIGTERM,
// then SIGKILL 5 s later (ProcessTransport.close, agent SDK 0.3.284).
const DEFAULT_CHILD_EXIT_MS = 10_000;
let childExitMs = DEFAULT_CHILD_EXIT_MS;

interface RetirementStore {
	/** Per lane, one promise per query, settled once its child has exited. */
	running: Map<string | undefined, Set<Promise<void>>>;
	retiring: Set<Promise<void>>;
}

// On globalThis like the lane registries: after a /reload, the queries the
// previous module copy started may still be writing.
const RETIREMENT_SYMBOL = Symbol.for("kendex.pi.claude-bridge.session-retirement.v1");

function store(): RetirementStore {
	const host = globalThis as Record<symbol, unknown>;
	let found = host[RETIREMENT_SYMBOL] as RetirementStore | undefined;
	if (!found) {
		found = { running: new Map(), retiring: new Set() };
		host[RETIREMENT_SYMBOL] = found;
	}
	return found;
}

// Unref'd: a pending deletion must not hold Pi open at exit.
const childExited = (): Promise<void> => childExitMs === 0
	? Promise.resolve()
	: new Promise((resolve) => setTimeout(resolve, childExitMs).unref?.());

/** Records a query starting in the current lane. Call the returned function
 *  once the query has closed its SDK query. */
export function noteQueryRunning(): () => void {
	const lane = currentRequestLaneId();
	const { running } = store();
	let closed!: () => void;
	const exited = new Promise<void>((resolve) => { closed = resolve; }).then(childExited);
	const queries = running.get(lane) ?? new Set<Promise<void>>();
	running.set(lane, queries);
	queries.add(exited);
	void exited.then(() => {
		queries.delete(exited);
		if (queries.size === 0 && running.get(lane) === queries) running.delete(lane);
	});
	return closed;
}

/** Deletes session `sessionId` of the current lane once no query that could
 *  write it is left, unless a record holds it again by then. */
export function retireSession(sessionId: string, cwd: string, claudeDir: string | undefined): void {
	const { running, retiring } = store();
	// The wait of its own covers a writer this process never started: the
	// child of an earlier Pi process whose record was restored from its marker.
	const writersGone = Promise.all([...(running.get(currentRequestLaneId()) ?? []), childExited()]);
	const retired = writersGone.then(() => {
		if (sessionIdHeld(sessionId)) {
			debug(`session retirement: ${sessionId.slice(0, 8)} is held by a record again; kept`);
			return;
		}
		try {
			deleteSession(sessionId, cwd, claudeDir);
			debug(`session retirement: deleted ${sessionId.slice(0, 8)}, which a rotated rebuild replaced`);
		} catch (error) {
			debug(`session retirement: deleting ${sessionId.slice(0, 8)} failed: ${parseErrorShape(error)}`);
		}
	});
	retiring.add(retired);
	void retired.then(() => retiring.delete(retired));
}

/** Test seam: resolves once every retirement started so far has run. */
export async function __testRetirementsSettled(): Promise<void> {
	await Promise.all([...store().retiring]);
}

/** Test seam: shorten the wait for a child to exit. No argument restores it. */
export function __testSetChildExitMs(ms?: number): void {
	childExitMs = ms ?? DEFAULT_CHILD_EXIT_MS;
}
