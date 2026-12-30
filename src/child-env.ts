// The environment every Claude Code child starts with. Credentials stay with
// the official Claude CLI in the login folder; the bridge only keeps the
// child from inheriting what would route it elsewhere.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveClaudeConfigDir } from "./auth-presence.ts";
import { ACCOUNT_FLAG_ENV, childAccountEnv, chosenAccount } from "./chosen-account.ts";
import { loadConfig } from "./config.ts";

// An exported gateway URL or API credential silently routes every child away
// from the Claude Code login, so a child drops them unless
// `provider.inheritAnthropicEnv` opts in.
const ANTHROPIC_ROUTING_ENV = ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];

/** The same variables in the `env` of the user settings a child loads
 *  (`<config dir>/settings.json`), each set to "" for the child's flag
 *  settings. Claude Code applies a settings `env` over the environment the
 *  SDK passes, so the scrub above alone left a gateway an outside app wrote
 *  there (magpie's Claude Code connection) in force. Flag settings outrank
 *  user settings key by key, and Claude Code reads "" as unset (Claude Code
 *  2.1.322: a blanked base URL went to api.anthropic.com on the login, a
 *  blanked token or key left no credential). Keys the file does not set are
 *  left alone; an unreadable file yields none. */
export function userSettingsRoutingBlanks(configDir: string): Record<string, string> {
	let env: unknown;
	try {
		env = (JSON.parse(readFileSync(join(configDir, "settings.json"), "utf8")) as { env?: unknown })?.env;
	} catch {
		return {};
	}
	if (!env || typeof env !== "object") return {};
	const values = env as Record<string, unknown>;
	return Object.fromEntries(ANTHROPIC_ROUTING_ENV
		.filter((key) => typeof values[key] === "string" && (values[key] as string).trim() !== "")
		.map((key) => [key, ""]));
}

// What a Claude Code session sets for the commands it runs. Pi started from
// one (its Bash tool, or a script an agent there launched) passes them on, and
// a child that inherits them runs as nested in that session: the SDK stamps
// its own entrypoint only when CLAUDE_CODE_ENTRYPOINT is unset, and with
// CLAUDECODE set Claude Code resolves its login another way.
const PARENT_SESSION_ENV = [
	"CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT", "CLAUDE_CODE_CHILD_SESSION",
	"CLAUDE_CODE_EXECPATH", "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN",
	"CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_CODE_SESSION_ID", "CLAUDE_EFFORT", "CLAUDE_PID",
];

/** Whether the child takes ANTHROPIC_BASE_URL and the credentials beside it
 *  from the environment. Never in a session kept to one account
 *  (chosen-account.ts): the account given to that session goes before a
 *  setting for all of them. */
export function inheritsAnthropicEnv(configured: boolean | undefined, base: NodeJS.ProcessEnv = process.env): boolean {
	return configured === true && !chosenAccount(base);
}

/** Base environment for every Claude Code child; callers add bridge-owned
 *  overrides after it. Non-essential traffic (update checks, MCP registry,
 *  telemetry) is off for the child only: set on Pi's own process, it reached
 *  every command Pi runs. */
export function claudeChildEnv(
	inheritAnthropicEnv: boolean | undefined,
	base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	const env = { ...base };
	if (!inheritsAnthropicEnv(inheritAnthropicEnv, base)) for (const key of ANTHROPIC_ROUTING_ENV) delete env[key];
	for (const key of PARENT_SESSION_ENV) delete env[key];
	if (chosenAccount(base)) childAccountEnv(env);
	env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
	return env;
}

/** What decides which credential a child uses and where its requests go: its
 *  base environment, and the variables its flag settings blank. A routing
 *  variable the environment drops can come back from a settings file the child
 *  loads. The user's file is read for the ones it sets; for a session kept to
 *  one account, the two Claude Code's answer does not show are blanked whatever
 *  any file sets. */
export function childCredentialEnv(
	inheritAnthropicEnv: boolean | undefined,
	settingSources: readonly string[],
	base: NodeJS.ProcessEnv = process.env,
): { env: NodeJS.ProcessEnv; blanks: Record<string, string> } {
	const env = claudeChildEnv(inheritAnthropicEnv, base);
	const blanks = settingSources.includes("user") && !inheritsAnthropicEnv(inheritAnthropicEnv, base)
		? userSettingsRoutingBlanks(resolveClaudeConfigDir(env))
		: {};
	return { env, blanks: { ...blanks, ...(chosenAccount(base) ? ACCOUNT_FLAG_ENV : {}) } };
}

/** What a child would see under the user's config. Credential probes and the
 *  auth source label read this rather than process.env, so Pi never counts a
 *  credential the child is not given. */
export function unmanagedClaudeEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	// inheritAnthropicEnv is user-scope only, so every cwd resolves it alike.
	return claudeChildEnv(loadConfig(process.cwd()).provider?.inheritAnthropicEnv, base);
}
