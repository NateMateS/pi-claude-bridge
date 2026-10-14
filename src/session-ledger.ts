// Every Claude session the bridge creates or restores, until it is deleted or
// left to the Pi session file whose marker can resume it. A record
// (bridge-state.ts SessionState) names one Claude session per lane at a time;
// the ledger keeps the ones that drop out of it, so they are retired
// (session-retirement.ts) instead of forgotten: a session a rebuild rotated
// or replaced, one whose record a failure dropped, an attempt an account retry
// replaced, a foreign one-shot's, an ephemeral lane's.
//
// A record registers its session (setSharedSession), and so does a fresh
// query, under the id the bridge passes to Claude Code (query-options.ts),
// before the child starts: Claude Code writes the transcript before its first
// reply, so an id learned from the child's messages comes too late for a
// child that fails first.
//
// On globalThis like the lane registries: one Pi session's session_start, its
// queries and its session_shutdown can reach different module copies.

import { getClaudeDir } from "cc-session-io";
import { isLivePiSession } from "./pi-sessions.ts";
import { currentRequestLaneId } from "./request-lane.ts";

type Lane = string | undefined;

export interface OwnedSession {
	/** The project path Claude Code filed the transcript under. */
	cwd: string;
	/** The config dir it was written in, resolved as Claude Code resolves it. */
	claudeDir: string;
	/** The lane whose queries and Claude Code children write it. */
	lane: Lane;
	/** Set once that lane ended: its Pi session or ephemeral request is over,
	 *  and the session is retired by any query's close once no record holds it. */
	laneEnded?: boolean;
	/** Restored from a marker at this time: the Claude Code child of an earlier
	 *  Pi process, which no lane here holds, may still write it for a while. */
	restoredAt?: number;
	/** Set while the query that starts it runs: no record holds it before that
	 *  query's end persists it. */
	creating?: boolean;
	/** Why it has a retirement journal entry (retirement-journal.ts):
	 *  `created` from its creation on, because its lane leaves no marker;
	 *  `retiring` from when its retirement was decided. */
	journal?: "created" | "retiring";
}

interface SessionLedgerV1 {
	sessions: Map<string, OwnedSession>;
	/** The lanes of Pi sessions Pi keeps no file for. */
	unsavedLanes: Set<string>;
}

const SESSION_LEDGER_SYMBOL = Symbol.for("kendex.pi.claude-bridge.session-ledger.v1");

function ledger(): SessionLedgerV1 {
	const host = globalThis as Record<symbol, unknown>;
	let found = host[SESSION_LEDGER_SYMBOL] as SessionLedgerV1 | undefined;
	if (!found) {
		found = { sessions: new Map(), unsavedLanes: new Set() };
		host[SESSION_LEDGER_SYMBOL] = found;
	}
	return found;
}

/** Records Claude session `sessionId` as the current lane's, unless the
 *  ledger already holds it. `claudeDir` is the record's (undefined for the
 *  default profile). `creating`: a query that resumes nothing starts it under
 *  this id, and calls sessionCreated once it has closed. */
export function ownSession(sessionId: string, cwd: string, claudeDir: string | undefined, opts: { restored?: boolean; creating?: boolean } = {}): OwnedSession {
	const { sessions } = ledger();
	let entry = sessions.get(sessionId);
	if (!entry) {
		entry = {
			cwd,
			claudeDir: getClaudeDir(claudeDir),
			lane: currentRequestLaneId(),
			...(opts.restored ? { restoredAt: Date.now() } : {}),
			...(opts.creating ? { creating: true } : {}),
		};
		sessions.set(sessionId, entry);
	}
	return entry;
}

export function sessionCreated(sessionId: string): void {
	const entry = ledger().sessions.get(sessionId);
	if (entry) delete entry.creating;
}

export function ownedSession(sessionId: string): OwnedSession | undefined {
	return ledger().sessions.get(sessionId);
}

/** Drops `sessionId` from the ledger: it was deleted, or its Pi session's
 *  file can resume it. */
export function forgetSession(sessionId: string): void {
	ledger().sessions.delete(sessionId);
}

/** The sessions of lane `lane`, and those whose lane ended, but for those a
 *  query is still starting. */
export function retirableSessions(lane: Lane): string[] {
	return [...ledger().sessions].flatMap(([sessionId, entry]) => !entry.creating && (entry.laneEnded || entry.lane === lane) ? [sessionId] : []);
}

export function laneSessions(lane: Lane): Array<[string, OwnedSession]> {
	return [...ledger().sessions].filter(([, entry]) => !entry.laneEnded && entry.lane === lane);
}

/** Marks every session of lane `lane` as nobody's, and returns them. */
export function endLane(lane: Lane): Array<[string, OwnedSession]> {
	const ended = laneSessions(lane);
	for (const [, entry] of ended) entry.laneEnded = true;
	return ended;
}

export function endedLaneSessions(): string[] {
	return [...ledger().sessions].flatMap(([sessionId, entry]) => entry.laneEnded ? [sessionId] : []);
}

/** At session_start, in its lane: Pi keeps no file for this session. */
export function noteUnsavedLane(): void {
	const lane = currentRequestLaneId();
	if (lane !== undefined) ledger().unsavedLanes.add(lane);
}

export function forgetUnsavedLane(lane: Lane): void {
	if (lane !== undefined) ledger().unsavedLanes.delete(lane);
}

/** Whether a Claude session of lane `lane` can outlive this process: only the
 *  lane of a saved Pi session gets markers (session-persistence.ts), from
 *  which a later process resumes it. The default lane, a fork lane, an
 *  ephemeral request's and an unsaved Pi session's leave none. */
export function laneKeepsMarkers(lane: Lane): boolean {
	return lane !== undefined && isLivePiSession(lane) && !ledger().unsavedLanes.has(lane);
}

/** Test-only: forget every session and lane. */
export function __testClearSessionLedger(): void {
	ledger().sessions.clear();
	ledger().unsavedLanes.clear();
}

/** Test-only: the ids the ledger holds. */
export function __testOwnedSessionIds(): string[] {
	return [...ledger().sessions.keys()];
}
