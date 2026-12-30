// The account Claude Code's own state file names for a login folder. Kept apart
// from claude-login.ts so the connector inventory can read it without an
// import cycle.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface LoginFileAccount {
	/** `<account id>/<organization id>`. One email can hold a personal plan and
	 *  a Team seat, so the account's id alone does not tell two sign-ins apart. */
	identity: string;
	email: string;
	/** The organization's name. */
	organization: string | undefined;
}

export type LoginFile =
	| { state: "signed-in"; account: LoginFileAccount }
	| { state: "nobody" }
	/** There, but half-written or locked just now. */
	| { state: "unreadable" };

const text = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value.trim() : undefined;

/** Who Claude Code's state file says the folder is signed in as:
 *  `oauthAccount` in `<CLAUDE_CONFIG_DIR>/.claude.json`, or in
 *  `~/.claude.json` for the default folder (undefined `configDir`). An account
 *  switcher rewrites it when it switches. */
export function readLoginFile(configDir: string | undefined): LoginFile {
	let raw: string;
	try {
		raw = readFileSync(join(configDir ?? homedir(), ".claude.json"), "utf8");
	} catch (error) {
		return { state: (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "nobody" : "unreadable" };
	}
	let account: Record<string, unknown> | undefined;
	try {
		account = (JSON.parse(raw) as { oauthAccount?: Record<string, unknown> } | null)?.oauthAccount;
	} catch {
		return { state: "unreadable" };
	}
	const [id, organizationId, email] = [text(account?.accountUuid), text(account?.organizationUuid), text(account?.emailAddress)];
	if (!id || !organizationId || !email) return { state: "nobody" };
	return { state: "signed-in", account: { identity: `${id}/${organizationId}`, email, organization: text(account?.organizationName) } };
}

/** The email Claude Code's state file names for the folder. */
export function claudeLoginFileEmail(configDir: string | undefined): string | undefined {
	try {
		const parsed = JSON.parse(readFileSync(join(configDir ?? homedir(), ".claude.json"), "utf8")) as { oauthAccount?: { emailAddress?: unknown } };
		return text(parsed?.oauthAccount?.emailAddress);
	} catch {
		return undefined;
	}
}
