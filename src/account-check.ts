// Whose sign-in Claude Code would use for a login folder, asked by another
// extension on Pi's event bus: what a program with several Claude accounts
// needs before it offers one. It is the check a session kept to one account
// makes before each prompt (chosen-account.ts), without a prompt, so no
// request is made and nothing is charged.

import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CHOSEN_ACCOUNT_ENV, askWhoPays, type AccountAnswer } from "./chosen-account.ts";
import { childCredentialEnv } from "./child-env.ts";
import { resolveClaudeExecutable, spawnClaudeCodeWithDiagnostics } from "./claude-executable.ts";
import { loadConfig } from "./config.ts";
import { connectorsEnabledFor, settingSourcesForQuery } from "./connectors.ts";
import { debug } from "./debug.ts";
import { closeSdkQuery } from "./query-teardown.ts";
import { sdkChildWithoutPrompt } from "./sdk-query.ts";

export const ACCOUNT_CHECK_EVENT = "pi-claude:account-check";

/** The event's object. The bridge fills in the last two while it is sent, so
 *  the asker has them as soon as `emit` returns. */
export interface AccountCheck {
	/** The login folder to ask about: null for the default one, whose
	 *  CLAUDE_CONFIG_DIR is absent. Left out, only `supported` is answered. */
	folder?: string | null;
	/** Hold the answer against this account, else against whoever the folder
	 *  is signed in as. */
	identity?: string;
	/** Where the sessions run; decides which project settings count. */
	cwd?: string;
	/** Set by a bridge that can keep a session to one account. */
	supported?: true;
	answer?: Promise<AccountAnswer>;
}

async function checkFolder({ folder, identity, cwd = process.cwd() }: AccountCheck): Promise<AccountAnswer> {
	const base: NodeJS.ProcessEnv = { ...process.env };
	delete base.CLAUDE_CONFIG_DIR;
	if (folder) base.CLAUDE_CONFIG_DIR = folder;
	// A child as a session on this account gets it (childAccountEnv).
	base[CHOSEN_ACCOUNT_ENV] = identity ?? "asked";
	const config = loadConfig(cwd);
	const settingSources = settingSourcesForQuery(connectorsEnabledFor(config), config.provider?.settingSources);
	const { env, blanks } = childCredentialEnv(config.provider?.inheritAnthropicEnv, settingSources, base);
	const executable = resolveClaudeExecutable(config.provider?.pathToClaudeCodeExecutable);
	const abortController = new AbortController();
	const child = sdkChildWithoutPrompt({
		cwd, env, settingSources, abortController,
		settings: { env: blanks },
		persistSession: false,
		...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
		spawnClaudeCodeProcess: spawnClaudeCodeWithDiagnostics,
	});
	// The child is read, so one that fails to start is not an unhandled error.
	void (async () => { for await (const _message of child) { /* nothing is asked of it */ } })().catch((error) => debug("account check: the child ended:", error));
	try {
		return await askWhoPays(child, folder || undefined, identity);
	} finally {
		abortController.abort();
		closeSdkQuery(child);
	}
}

export function registerAccountCheck(pi: Pick<ExtensionAPI, "events">): void {
	pi.events?.on?.(ACCOUNT_CHECK_EVENT, (data: unknown) => {
		if (!data || typeof data !== "object") return;
		const check = data as AccountCheck;
		// A subagent in this process loads a bridge of its own, which hears the
		// same event: the first one answers.
		if (check.supported) return;
		check.supported = true;
		if (check.folder === undefined) return;
		check.answer = checkFolder(check);
		check.answer.catch((error) => debug("account check: failed:", error));
	});
}
