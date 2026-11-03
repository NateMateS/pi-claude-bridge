// --- Claude credential presence ---
//
// The bridge advertises its models only when Claude credentials are present;
// otherwise Pi would treat the dummy `apiKey: "not-used"` as configured and
// every request would fail at spawn. hasClaudeCredentials() feeds the
// provider's auth check (native-provider.ts) and the pre-spawn fail-fast.
//
// SECURITY: only the EXISTENCE of credentials is checked (a file, a non-empty
// env var, a non-empty settings key). `.credentials.json` is never opened, and
// `settings.json` is parsed only to see whether apiKeyHelper is a non-empty
// string. Credential contents are never read or logged.

import { existsSync, readFileSync } from "fs";
import { homedir, platform as osPlatform } from "os";
import { join } from "path";

/**
 * Resolve the Claude config directory the same way the bundled cc-session-io
 * (getClaudeDir) and Claude Code itself resolve it: an explicit
 * CLAUDE_CONFIG_DIR wins, otherwise ~/.claude.
 *
 * Unlike cc-session-io's plain `env ?? default`, a set-but-blank
 * CLAUDE_CONFIG_DIR counts as unset (an empty string would resolve probes
 * against the cwd). The value is trimmed.
 */
export function resolveClaudeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
	const configured = env.CLAUDE_CONFIG_DIR;
	if (typeof configured === "string" && configured.trim().length > 0) return configured.trim();
	return join(homedir(), ".claude");
}

function nonEmptyEnv(value: string | undefined): boolean {
	return typeof value === "string" && value.trim().length > 0;
}

// Matches how Claude Code interprets its boolean provider-routing env flags:
// only "1" / "true" (case-insensitive) enable them.
function envTruthy(value: string | undefined): boolean {
	const v = value?.trim().toLowerCase();
	return v === "1" || v === "true";
}

/**
 * True when `${configDir}/settings.json` exists, parses as JSON, and carries a
 * non-empty `apiKeyHelper` string (an enterprise/custom auth command that
 * produces a key). Parse/read errors are tolerated as "not present". The helper
 * VALUE is never logged — only its presence/non-emptiness is used.
 */
function hasApiKeyHelper(configDir: string): boolean {
	try {
		const settingsPath = join(configDir, "settings.json");
		if (!existsSync(settingsPath)) return false;
		const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as { apiKeyHelper?: unknown };
		return typeof parsed?.apiKeyHelper === "string" && parsed.apiKeyHelper.trim().length > 0;
	} catch {
		return false;
	}
}

/**
 * True when real Claude credentials are present in any location the Claude Agent
 * SDK would authenticate from, WITHOUT reading credential contents. Checked in
 * cheap-first order:
 *   - env: non-empty CLAUDE_CODE_OAUTH_TOKEN / ANTHROPIC_API_KEY /
 *     ANTHROPIC_AUTH_TOKEN, or any truthy cloud-provider routing flag the Claude
 *     Code SDK recognizes — CLAUDE_CODE_USE_BEDROCK / _VERTEX / _FOUNDRY /
 *     _ANTHROPIC_AWS / _MANTLE (such routing needs no local key file);
 *   - `.credentials.json` in the resolved config dir (existence only — the file
 *     is never opened; written mode 0600 by `claude login`);
 *   - `settings.json` apiKeyHelper (presence only — see hasApiKeyHelper), only
 *     when `settingSources` includes "user": Claude Code runs the helper from
 *     its user settings, and a child given no setting sources never runs it
 *     and reports "Not logged in".
 *
 * On macOS the CLI keeps OAuth tokens in the login Keychain, not in
 * `.credentials.json`, and the Keychain cannot be probed cheaply, so darwin
 * with no other signal counts as credentialed. On Linux and Windows the file's
 * existence is a truthful proxy (`claude auth logout` deletes it).
 */
export function hasClaudeCredentials(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = osPlatform(),
	settingSources: readonly string[] = [],
): boolean {
	if (nonEmptyEnv(env.CLAUDE_CODE_OAUTH_TOKEN)) return true;
	if (nonEmptyEnv(env.ANTHROPIC_API_KEY)) return true;
	if (nonEmptyEnv(env.ANTHROPIC_AUTH_TOKEN)) return true;
	if (envTruthy(env.CLAUDE_CODE_USE_BEDROCK)) return true;
	if (envTruthy(env.CLAUDE_CODE_USE_VERTEX)) return true;
	if (envTruthy(env.CLAUDE_CODE_USE_FOUNDRY)) return true;
	if (envTruthy(env.CLAUDE_CODE_USE_ANTHROPIC_AWS)) return true;
	if (envTruthy(env.CLAUDE_CODE_USE_MANTLE)) return true;

	const configDir = resolveClaudeConfigDir(env);
	if (existsSync(join(configDir, ".credentials.json"))) return true;
	if (settingSources.includes("user") && hasApiKeyHelper(configDir)) return true;

	if (platform === "darwin") return true;

	return false;
}
