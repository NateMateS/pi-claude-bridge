// Connector declarations for the query path, cached per credential scope for
// the process lifetime: the inventory is an HTTPS round trip, and an account's
// connectors do not change mid-session. Keyed by CLAUDE_CONFIG_DIR, because
// the credential, not the org UUID, selects the account.
//
// FAILS OPEN: if credentials or the inventory call fail, the turn declares
// nothing and connectors may race the first manifest, but the turn runs.

import { readFileSync as nodeReadFileSync } from "node:fs";
import { forgetCachedConnectors, readCachedConnectors, scopeKeyFor, writeCachedConnectors } from "./connector-cache.ts";
import { claudeLoginFileEmail } from "./claude-state-file.ts";
import { listAccountConnectors, resolveClaudeOAuth } from "./connector-inventory.ts";
import { connectorMcpServers } from "./connectors.ts";
import { debug } from "./debug.ts";

// Read a credential file, treating any read error as "absent" — a missing or
// unreadable candidate must fall through to the next one, not abort resolution.
export function readCredentialFile(path: string): string | undefined {
	try {
		return nodeReadFileSync(path, "utf8");
	} catch {
		return undefined;
	}
}

// Each scope's servers with the account its folder was signed in to when they
// were read (scopeLogin): another account's are never declared.
const connectorServerCache = new Map<string, { servers: Record<string, unknown>; login: string | undefined }>();
const connectorServerPending = new Set<string>();
// Epoch ms of the last FAILED inventory attempt per scope, so a persistently
// failing account cools down instead of issuing one HTTPS request per turn
//  Missing credentials are exempt: that check is a local file read
// with no request to bound, and a just-completed `claude login` must take
// effect on the next turn.
const connectorServerFailureAt = new Map<string, number>();

// Deadline on the inventory round trip. Without one, a hung claude.ai request
// held the pending flag forever.
const CONNECTOR_PRIME_TIMEOUT_MS = 10_000;
const CONNECTOR_PRIME_FAILURE_COOLDOWN_MS = 60_000;

/** Overrides for tests; production callers use the defaults. */
export type PrimeConnectorOverrides = {
	timeoutMs?: number;
	failureCooldownMs?: number;
	now?: () => number;
};

function connectorScopeKey(claudeConfigDir: string | undefined = process.env.CLAUDE_CONFIG_DIR): string {
	// One rule for every scope key — the on-disk cache and this in-memory cache
	// must name the same scopes (see scopeKeyFor).
	return scopeKeyFor(claudeConfigDir);
}

/** The account Claude Code's state file names for the scope's folder. An
 *  outside switcher (magpie's switch of a spent account) changes it with the
 *  login, so an inventory read for another account is not used. */
function scopeLogin(claudeConfigDir: string | undefined): string | undefined {
	return claudeLoginFileEmail((claudeConfigDir ?? process.env.CLAUDE_CONFIG_DIR)?.trim() || undefined);
}

// Credential resolution env for a selected scope: managed requests always pass
// their RESOLVED dir (accountSessionScope), so the parent's CLAUDE_CONFIG_DIR
// never leaks into another profile's lookup; legacy passes undefined and keeps
// the process-env rule.
export function connectorCredentialEnv(claudeConfigDir: string | undefined = process.env.CLAUDE_CONFIG_DIR): NodeJS.ProcessEnv {
	const env = { ...process.env };
	if (claudeConfigDir?.trim()) env.CLAUDE_CONFIG_DIR = claudeConfigDir.trim();
	else delete env.CLAUDE_CONFIG_DIR;
	return env;
}

// Start the inventory fetch for the current credential scope, fire and forget:
// the query path can only read a SYNCHRONOUS snapshot, because
// streamClaudeAgentSdk returns its stream and claims the SDK query handle in
// the same tick. Primed at provider registration so the result is usually in
// hand before the first turn; a turn that comes first declares nothing.
//
// Failures resolve to "declare nothing" and are NOT cached (a cached `{}` would
// keep every later turn undeclared and the disk cache unreachable). The
// pending set dedupes concurrent fetches, and a failed attempt stamps a
// per-scope cooldown so a failing account does not re-prime every turn.
export function primeConnectorServers(claudeConfigDir?: string, overrides: PrimeConnectorOverrides = {}): void {
	const key = connectorScopeKey(claudeConfigDir);
	const login = scopeLogin(claudeConfigDir);
	const ready = connectorServerCache.get(key);
	if (ready && ready.login !== login) connectorServerCache.delete(key);
	else if (ready) return;
	if (connectorServerPending.has(key)) return;
	const now = overrides.now ?? Date.now;
	const cooldownMs = overrides.failureCooldownMs ?? CONNECTOR_PRIME_FAILURE_COOLDOWN_MS;
	const failedAt = connectorServerFailureAt.get(key);
	if (failedAt !== undefined && now() - failedAt < cooldownMs) {
		debug("connectors: prime cooling down after failure; declaring none until retry window opens");
		return;
	}
	connectorServerPending.add(key);
	void (async () => {
		let failed = false;
		try {
			const credentials = resolveClaudeOAuth(readCredentialFile, connectorCredentialEnv(claudeConfigDir));
			if (!credentials) {
				debug("connectors: no OAuth credentials; declaring none (will retry)");
				return;
			}
			const inventory = await listAccountConnectors({
				credentials,
				// A hung inventory request must not outlive the deadline: the abort
				// surfaces as `ok: false` and takes the cooldown path below.
				signal: AbortSignal.timeout(overrides.timeoutMs ?? CONNECTOR_PRIME_TIMEOUT_MS),
			});
			if (!inventory.ok) {
				failed = true;
				debug(`connectors: inventory failed (${inventory.reason}); declaring none (will retry after cooldown)`);
				return;
			}
			const servers = connectorMcpServers(inventory);
			debug(`connectors: declaring ${Object.keys(servers).length} of ${inventory.connectors.length} installed`,
				Object.keys(servers).join(", ") || "none");
			connectorServerCache.set(key, { servers, login });
			connectorServerFailureAt.delete(key);
			// Persist so the NEXT cold process has this synchronously. Priming always
			// loses the race against turn 1 in its own process; a cache written by an
			// earlier run is the only thing turn 1 can read in time.
			if (writeCachedConnectors(inventory.connectors, key, Date.now(), login)) {
				debug(`connectors: cached ${inventory.connectors.length} entries`);
			}
		} catch (error) {
			failed = true;
			debug("connectors: declaration lookup threw; declaring none (will retry after cooldown)", error);
		} finally {
			if (failed) connectorServerFailureAt.set(key, now());
			connectorServerPending.delete(key);
		}
	})();
}

/** Drop a scope's inventory, in memory and on disk, once its login is
 *  another account (claude-login.ts): the next snapshot primes it again. */
export function forgetConnectorServers(claudeConfigDir?: string): void {
	const key = connectorScopeKey(claudeConfigDir);
	connectorServerCache.delete(key);
	connectorServerFailureAt.delete(key);
	forgetCachedConnectors(key);
}

/** Synchronous snapshot for the query path; `{}` until priming resolves. */
export function connectorServersSnapshot(claudeConfigDir?: string): Record<string, unknown> {
	const key = connectorScopeKey(claudeConfigDir);
	const login = scopeLogin(claudeConfigDir);
	const ready = connectorServerCache.get(key);
	if (ready && ready.login === login) return ready.servers;
	// Always start (or continue) the live fetch — the cache is a head start, not
	// a replacement, and the refresh keeps the next process current.
	primeConnectorServers(claudeConfigDir);
	// Fall back to the previous run's inventory, read synchronously. This is the
	// only thing that can populate turn 1 of a cold process, because priming
	// cannot finish before the first query is built.
	const cached = readCachedConnectors(key, Date.now(), login);
	if (!cached) return {};
	const servers = connectorMcpServers({ ok: true, complete: true, connectors: cached });
	if (Object.keys(servers).length === 0) return {};
	debug(`connectors: turn-1 declarations from cache — ${Object.keys(servers).join(", ")}`);
	return servers;
}
