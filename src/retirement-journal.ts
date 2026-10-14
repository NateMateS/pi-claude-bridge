// A Claude session the bridge has to delete outlives the process that knows
// it: `pi -p` exits as soon as its run ends, often before a deletion's wait
// for its writers is over, and a killed Pi runs no shutdown at all. So each
// such session has a journal entry until it is deleted: one whose retirement
// was decided, and, from before its Claude Code child starts, every session
// of a lane that leaves no marker, which nothing can resume once this process
// is gone (session-ledger.ts laneKeepsMarkers).
//
// The first bridge a later Pi process loads deletes what a process left
// behind once that process and every Claude Code child it had running have
// exited (sweepRetirementJournal). A child can outlive a killed Pi and write
// its transcript after it, so the journal also keeps each process's live
// children, while the process has entries.
//
// <piUserDir()>/claude-bridge-retiring/
//   <session id>.json             { sessionId, cwd, claudeDir, pid, started }
//   process-<pid>-<started>.json  { children: [pid, ...] }
// `started` tells a process from a later one with the same pid.

import { deleteSession } from "cc-session-io";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sessionIdHeld } from "./bridge-state.ts";
import { piUserDir } from "./config.ts";
import { debug, parseErrorShape } from "./debug.ts";

const JOURNAL_DIR = "claude-bridge-retiring";
const SESSION_ENTRY = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/i;
const PROCESS_ENTRY = /^process-(\d+)-(\d+)\.json$/;

interface JournalEntry {
	sessionId: string;
	cwd: string;
	claudeDir: string;
	pid: number;
	started: number;
}

interface JournalStoreV1 {
	/** This process's entries. */
	journaled: Set<string>;
	/** The pids of this process's live Claude Code children. */
	children: Set<number>;
	swept: boolean;
}

const JOURNAL_SYMBOL = Symbol.for("kendex.pi.claude-bridge.retirement-journal.v1");

function store(): JournalStoreV1 {
	const host = globalThis as Record<symbol, unknown>;
	let found = host[JOURNAL_SYMBOL] as JournalStoreV1 | undefined;
	if (!found) {
		found = { journaled: new Set(), children: new Set(), swept: false };
		host[JOURNAL_SYMBOL] = found;
	}
	return found;
}

const OWNER = { pid: process.pid, started: Math.round(performance.timeOrigin) };

function journalDir(): string {
	return join(piUserDir(), JOURNAL_DIR);
}

function processFile(pid: number, started: number): string {
	return join(journalDir(), `process-${pid}-${started}.json`);
}

function writeChildren(): void {
	const { journaled, children } = store();
	const file = processFile(OWNER.pid, OWNER.started);
	try {
		if (journaled.size === 0) rmSync(file, { force: true });
		else writeFileSync(file, JSON.stringify({ children: [...children] }));
	} catch (error) {
		debug(`retirement journal: recording Claude Code children failed: ${parseErrorShape(error)}`);
	}
}

/** Writes the journal entry of Claude session `sessionId`, as this process's.
 *  Returns false when it could not be written. */
export function journalSession(sessionId: string, session: { cwd: string; claudeDir: string }): boolean {
	const entry: JournalEntry = { sessionId, cwd: session.cwd, claudeDir: session.claudeDir, ...OWNER };
	try {
		mkdirSync(journalDir(), { recursive: true });
		writeFileSync(join(journalDir(), `${sessionId}.json`), JSON.stringify(entry));
	} catch (error) {
		debug(`retirement journal: writing the entry of ${sessionId.slice(0, 8)} failed: ${parseErrorShape(error)}`);
		return false;
	}
	store().journaled.add(sessionId);
	writeChildren();
	return true;
}

export function unjournalSession(sessionId: string): void {
	try {
		rmSync(join(journalDir(), `${sessionId}.json`), { force: true });
	} catch (error) {
		debug(`retirement journal: removing the entry of ${sessionId.slice(0, 8)} failed: ${parseErrorShape(error)}`);
		return;
	}
	if (store().journaled.delete(sessionId) && store().journaled.size === 0) writeChildren();
}

export function journalChildStarted(pid: number): void {
	store().children.add(pid);
	if (store().journaled.size > 0) writeChildren();
}

export function journalChildExited(pid: number): void {
	if (store().children.delete(pid) && store().journaled.size > 0) writeChildren();
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// The process exists but belongs to someone else.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function readJson(path: string): unknown {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return undefined;
	}
}

function parseEntry(sessionId: string, data: unknown): JournalEntry | undefined {
	const entry = data as Partial<JournalEntry> | undefined;
	return entry?.sessionId === sessionId && typeof entry.cwd === "string" && typeof entry.claudeDir === "string" &&
		Number.isInteger(entry.pid) && Number.isInteger(entry.started)
		? entry as JournalEntry
		: undefined;
}

/** Whether a Claude Code child that process `pid` (started at `started`)
 *  last recorded as running is still alive. */
function childrenAlive(pid: number, started: number): boolean {
	const children = (readJson(processFile(pid, started)) as { children?: unknown } | undefined)?.children;
	return Array.isArray(children) && children.some((child) => Number.isInteger(child) && alive(child as number));
}

/** Deletes the Claude sessions the journal holds for processes that have
 *  exited, once no Claude Code child of theirs is left. A session a record of
 *  this process holds is this process's now: its entry goes and the session
 *  stays. Returns the ids it deleted. */
export function sweepRetirementJournal(): string[] {
	const dir = journalDir();
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return [];
	}
	const deleted: string[] = [];
	// Processes an entry still waits on.
	const waitedOn = new Set<string>();
	const ours = (pid: number, started: number): boolean => pid === OWNER.pid && started === OWNER.started;
	for (const name of names) {
		const sessionId = SESSION_ENTRY.exec(name)?.[1];
		if (!sessionId) continue;
		const path = join(dir, name);
		const entry = parseEntry(sessionId, readJson(path));
		try {
			if (!entry) {
				// Nothing says where its transcript is.
				debug(`retirement journal: dropping an unreadable entry for ${sessionId.slice(0, 8)}`);
				rmSync(path, { force: true });
				continue;
			}
			if (ours(entry.pid, entry.started)) continue;
			if (alive(entry.pid) || childrenAlive(entry.pid, entry.started)) {
				waitedOn.add(`${entry.pid}-${entry.started}`);
				continue;
			}
			if (!sessionIdHeld(sessionId)) {
				deleteSession(sessionId, entry.cwd, entry.claudeDir);
				deleted.push(sessionId);
				debug(`retirement journal: deleted ${sessionId.slice(0, 8)}, left by process ${entry.pid}`);
			}
			rmSync(path, { force: true });
		} catch (error) {
			if (entry) waitedOn.add(`${entry.pid}-${entry.started}`);
			debug(`retirement journal: sweeping ${sessionId.slice(0, 8)} failed: ${parseErrorShape(error)}`);
		}
	}
	for (const name of names) {
		const match = PROCESS_ENTRY.exec(name);
		if (!match) continue;
		const pid = Number(match[1]);
		const started = Number(match[2]);
		if (ours(pid, started) || waitedOn.has(`${pid}-${started}`) || alive(pid) || childrenAlive(pid, started)) continue;
		try { rmSync(join(dir, name), { force: true }); } catch { /* the next sweep */ }
	}
	return deleted;
}

/** Sweeps the journal once per process, off the load path. */
export function scheduleRetirementJournalSweep(): void {
	const journal = store();
	if (journal.swept) return;
	journal.swept = true;
	setTimeout(() => {
		try {
			const deleted = sweepRetirementJournal();
			if (deleted.length > 0) debug(`retirement journal: deleted ${deleted.length} session(s) earlier Pi processes left`);
		} catch (error) {
			debug(`retirement journal: sweep failed: ${parseErrorShape(error)}`);
		}
	}, 0).unref?.();
}
