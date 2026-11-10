// Cross-PROCESS cache of the connector inventory.
//
// The bridge primes the inventory at provider registration, but the fetch is
// slower than building the first query, so a cold process's turn 1 would go
// out with no connector declarations. Hosts that start a process per session
// are always cold, so the cache has to survive process boundaries.
//
// Keyed by credential scope, because that is what selects the account: the org
// UUID in the inventory request is ignored and only the credential decides whose
// connectors come back. Two accounts on one host must not share a cache entry.
//
// Everything here is best-effort: a missing, unreadable, corrupt, stale or
// wrong-version cache returns undefined and the caller goes without, the same
// fail-open contract as the inventory call.
//
// The on-disk format has an external reader: a host re-implements the read
// half (path `<piUserDir()>/connector-cache/<sha256(scope key).hex[0..16]>.json`,
// payload `{version, scope, savedAt, connectors}` with `scope` the full sha256
// hex of the scope key, 7-day max age; an optional `login`, the sha256 hex of
// the account the folder was signed in to, is added and checked here only, so
// a reader that ignores it still reads the format right). To change it, bump
// CACHE_VERSION so their staleness check rejects rather than misreads, and say
// so in the changelog. `unit-connector-cache.mjs` pins the path shape and
// payload keys.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { piUserDir } from "./config.ts";
import { debug } from "./debug.ts";
import type { ConnectorEntry } from "./connector-inventory.ts";

const CACHE_VERSION = 2;
/** Long enough to be useful across a machine's lifetime, short enough that a
 *  removed connector stops being declared without needing a manual purge. A
 *  stale entry is not dangerous — a connector that does not resolve simply
 *  fails to connect, which is the fail-open path — so this is hygiene, not a
 *  correctness boundary. */
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * THE canonical credential-scope key: a trimmed CLAUDE_CONFIG_DIR, or the
 * `"<default>"` sentinel for the default account. The on-disk cache format has
 * an external reader (see the module header), and the in-memory prime cache in
 * connector-runtime.ts keys the same scopes — both MUST agree on this rule, so
 * there is exactly one implementation.
 */
export function scopeKeyFor(claudeConfigDir?: string): string {
	return claudeConfigDir?.trim() || "<default>";
}

export function connectorCacheScopeKey(env: NodeJS.ProcessEnv = process.env): string {
	return scopeKeyFor(env.CLAUDE_CONFIG_DIR);
}

// The login an entry belongs to, hashed like the scope: the account's email
// does not belong in a state file either. Undefined when the folder's state
// file names no account.
function loginDigest(login: string | undefined): string | undefined {
	return login ? createHash("sha256").update(`login\u0000${login}`).digest("hex") : undefined;
}

// Full sha256 hex of a scope key. The filename keeps only the first 16 chars;
// the payload stores the whole digest so a truncated-hash collision (or a
// hand-copied file) is still caught by the scope check in readCachedConnectors.
function connectorCacheScopeDigest(scopeKey: string): string {
	return createHash("sha256").update(scopeKey).digest("hex");
}

/**
 * Our own state directory, not the Claude config dir. The credential directory
 * belongs to the CLI; the scope is encoded in the filename instead so we never
 * write into someone else's tree. Hashed rather than escaped because a config
 * dir is an arbitrary absolute path.
 */
export function connectorCachePath(scopeKey: string = connectorCacheScopeKey()): string {
	const digest = connectorCacheScopeDigest(scopeKey).slice(0, 16);
	return join(piUserDir(), "connector-cache", `${digest}.json`);
}

/**
 * Synchronous by design. The query path has no await boundary to hang a read on
 * — `streamClaudeAgentSdk` returns its stream and claims the SDK query handle in
 * the same tick — which is the whole reason the in-memory prime loses the race.
 * A single small `readFileSync` is what makes turn 1 reachable at all.
 */
export function readCachedConnectors(
	scopeKey: string = connectorCacheScopeKey(),
	now: number = Date.now(),
	login?: string,
): ConnectorEntry[] | undefined {
	let raw: string;
	try {
		raw = readFileSync(connectorCachePath(scopeKey), "utf8");
	} catch {
		return undefined;
	}
	let parsed: any;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		// A corrupt cache degrades to the no-cache path by contract, but silently
		// doing so on every turn is how a bad file hides forever.
		debug(`connector-cache: corrupt cache ${connectorCachePath(scopeKey)}:`, error instanceof Error ? error.message : String(error));
		return undefined;
	}
	if (parsed?.version !== CACHE_VERSION) return undefined;
	// The scope digest is stored as well as hashed into the path: a truncated-
	// hash collision or a hand-copied file would otherwise hand one account
	// another's connectors, which is the exact failure the token-scoping note in
	// connector-inventory.ts warns about. The payload carries the digest, never
	// the raw scope key — a config-dir path is account-identifying and the
	// filename is already hashed for the same reason.
	if (parsed?.scope !== connectorCacheScopeDigest(scopeKey)) return undefined;
	// The connectors belong to the account the folder was signed in to when
	// they were read. After an outside switcher signs it in to another account
	// they are that old account's, so an entry for another login is not read.
	if ((typeof parsed?.login === "string" ? parsed.login : undefined) !== loginDigest(login)) return undefined;
	const savedAt = typeof parsed?.savedAt === "number" ? parsed.savedAt : 0;
	if (!savedAt || now - savedAt > MAX_AGE_MS || savedAt > now) return undefined;
	if (!Array.isArray(parsed?.connectors)) return undefined;
	const connectors = parsed.connectors.filter(
		(entry: any) => entry && typeof entry.name === "string" && entry.name.trim(),
	);
	return connectors.length > 0 ? (connectors as ConnectorEntry[]) : undefined;
}

/** Best-effort write; a failure here must never affect the turn. */
export function writeCachedConnectors(
	connectors: ConnectorEntry[],
	scopeKey: string = connectorCacheScopeKey(),
	now: number = Date.now(),
	login?: string,
): boolean {
	if (!Array.isArray(connectors) || connectors.length === 0) return false;
	const path = connectorCachePath(scopeKey);
	try {
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		writeFileSync(
			path,
			JSON.stringify({ version: CACHE_VERSION, scope: connectorCacheScopeDigest(scopeKey), ...(login ? { login: loginDigest(login) } : {}), savedAt: now, connectors }),
			{ mode: 0o600 },
		);
		return true;
	} catch (error) {
		// Best-effort by contract, but a persistent write failure means every cold
		// process re-loses the turn-1 race this cache exists to win — say so.
		debug(`connector-cache: write failed ${path}:`, error instanceof Error ? error.message : String(error));
		return false;
	}
}

/** Delete a scope's entry: its login is another account now
 *  (claude-login.ts). Best-effort, like the write. */
export function forgetCachedConnectors(scopeKey: string = connectorCacheScopeKey()): void {
	try {
		rmSync(connectorCachePath(scopeKey), { force: true });
	} catch (error) {
		debug(`connector-cache: delete failed ${connectorCachePath(scopeKey)}:`, error instanceof Error ? error.message : String(error));
	}
}
