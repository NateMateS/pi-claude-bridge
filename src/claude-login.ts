// Which Claude account the default Claude Code login is signed in to, and what
// the bridge does when that changes under it. An account switcher outside Pi
// (magpie's switch of a spent account, https://usemagpie.ai, or a `claude
// /login`) can sign the login folder in to another account between queries or
// during one. The bridge starts a Claude Code child per query, so the next
// query already runs as the new account; that is a supported setup, not an
// anomaly. Three things follow:
//   - each query reads its child's account (`accountInfo()`, answered from the
//     child's initialization, no request), and a different account than the
//     one last seen in that folder drops what the bridge remembers per login
//     and shows one short notice;
//   - a query that failed on a usage limit before any of its reply reached Pi
//     is sent again once when the folder's login has changed since that query
//     started (query-run.ts requestRotation);
//   - a conversation resumes in the same folder as before. Claude Code keeps
//     sessions per folder, not per account; only the prompt cache, which
//     belongs to one account, misses once.
// The email appears only in the notice, never in a log line.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { safeNotify } from "./bridge-state.ts";
import { scopeKeyFor } from "./connector-cache.ts";
import { forgetConnectorServers } from "./connector-runtime.ts";
import { debug } from "./debug.ts";
import { forgetRateLimitNotices } from "./rate-limit.ts";

// Process-wide, since parent and in-process child agents load separate
// copies of this module: login folder scope → the email last seen there.
const LOGINS_KEY = Symbol.for("pi-claude-bridge.claude-logins.v1");

function seenLogins(): Map<string, string> {
	const host = globalThis as Record<symbol, unknown>;
	let seen = host[LOGINS_KEY] as Map<string, string> | undefined;
	if (!seen) {
		seen = new Map();
		host[LOGINS_KEY] = seen;
	}
	return seen;
}

/** The CLAUDE_CONFIG_DIR an unmanaged child runs with: the process's, or
 *  undefined for the default folder. */
export function defaultLoginConfigDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
	return env.CLAUDE_CONFIG_DIR?.trim() || undefined;
}

/** How the notice names a login folder. */
function folderLabel(configDir: string | undefined): string {
	const dir = configDir ?? join(homedir(), ".claude");
	const home = homedir();
	return dir === home || dir.startsWith(`${home}/`) ? `~${dir.slice(home.length)}` : dir;
}

/** Record the account a query's child reported for its login folder. A
 *  different one than last seen there drops what the bridge remembers for
 *  that login: the folder's connector inventory and the rate-limit states
 *  already shown. */
export function noteClaudeLogin(configDir: string | undefined, email: string | undefined): void {
	if (!email) return;
	const scope = scopeKeyFor(configDir);
	const seen = seenLogins();
	const previous = seen.get(scope);
	seen.set(scope, email);
	if (previous === undefined || previous === email) return;
	debug(`claude login: the account signed in to ${scope} changed; dropping its connector inventory and shown rate-limit states`);
	forgetConnectorServers(configDir);
	forgetRateLimitNotices();
	safeNotify(`Pi Claude: the Claude login in ${folderLabel(configDir)} is now ${email}.`, "info");
}

/** The account Claude Code's state file says the folder is signed in to:
 *  `oauthAccount.emailAddress` in `<CLAUDE_CONFIG_DIR>/.claude.json`, or in
 *  `~/.claude.json` for the default folder. An account switcher rewrites it
 *  when it switches. */
export function claudeLoginFileEmail(configDir: string | undefined): string | undefined {
	try {
		const parsed = JSON.parse(readFileSync(join(configDir ?? homedir(), ".claude.json"), "utf8")) as { oauthAccount?: { emailAddress?: unknown } };
		const email = parsed?.oauthAccount?.emailAddress;
		return typeof email === "string" && email.trim() ? email.trim() : undefined;
	} catch {
		return undefined;
	}
}

/** What decides a query's resend after a usage limit: the account its child
 *  reported, the account the state file named when it started, whether this
 *  attempt may still be resent (closed once any turn of it reached Pi:
 *  assistant-stream.ts ensureTurnStarted), and whether it dispatched a
 *  connector call. */
export interface LoginRetryState {
	loginAtStart: string | undefined;
	loginFileAtStart: string | undefined;
	loginRetryOpen: boolean;
	loginRetryDue: boolean;
	committedOutput: boolean;
}

/** Whether a query that failed on a usage limit is sent again: nothing of its
 *  reply reached Pi, it is not itself a resend, and the folder's login moved
 *  to another account since the query started. Either the state file names
 *  another account than when the query started, or a later query's child in
 *  the folder reported another account than this one's. Once true it stays
 *  true for the query, so the place that holds the failure and the one that
 *  resends agree. */
export function loginRetryDue(state: LoginRetryState, configDir: string | undefined): boolean {
	if (state.loginRetryDue) return true;
	if (!state.loginRetryOpen || state.committedOutput) return false;
	const fileNow = state.loginFileAtStart === undefined ? undefined : claudeLoginFileEmail(configDir);
	const fileMoved = fileNow !== undefined && fileNow !== state.loginFileAtStart;
	const seen = seenLogins().get(scopeKeyFor(configDir));
	const reportedMoved = state.loginAtStart !== undefined && seen !== undefined && seen !== state.loginAtStart;
	if (!fileMoved && !reportedMoved) return false;
	state.loginRetryDue = true;
	return true;
}

/** Test seam: forget every login seen. */
export function __testClearClaudeLogins(): void {
	seenLogins().clear();
}
