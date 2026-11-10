// The account Claude Code's own state file names for a login folder. Kept apart
// from claude-login.ts so the connector inventory can read it without an
// import cycle.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The account Claude Code's state file says the folder is signed in to:
 *  `oauthAccount.emailAddress` in `<CLAUDE_CONFIG_DIR>/.claude.json`, or in
 *  `~/.claude.json` for the default folder (undefined `configDir`). An
 *  account switcher rewrites it when it switches. */
export function claudeLoginFileEmail(configDir: string | undefined): string | undefined {
	try {
		const parsed = JSON.parse(readFileSync(join(configDir ?? homedir(), ".claude.json"), "utf8")) as { oauthAccount?: { emailAddress?: unknown } };
		const email = parsed?.oauthAccount?.emailAddress;
		return typeof email === "string" && email.trim() ? email.trim() : undefined;
	} catch {
		return undefined;
	}
}
