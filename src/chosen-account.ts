// Keeping a Pi session to one Claude account.
//
// A program that runs Pi with several Claude accounts gives each session the
// login folder of its account (CLAUDE_CONFIG_DIR) and names the account in
// CLAUDE_BRIDGE_ACCOUNT, as `<account id>/<organization id>` from the folder's
// `.claude.json`. The folder alone does not decide who pays: it can be signed
// in to somebody else meanwhile, and Claude Code prefers a token, a key, a
// cloud provider or an Anthropic profile it finds over the folder's sign-in,
// and falls back on some of them once that has ended.
//
// So while the variable is set, every query (sdk-query.ts) starts with its
// prompt held back, Claude Code is asked whose sign-in it uses, and the prompt
// goes only when that is the named account's. Claude Code answers from its
// start, before any request (measured on 2.1.358: 0.14 to 0.36 s after it).
// It gives an email and an organization only for a subscription sign-in of the
// folder: a token, a key, a key helper, a cloud provider, a profile and an
// ended sign-in all come without.
//
// Its answer does not show where requests go, so childAccountEnv and
// ACCOUNT_FLAG_ENV fix that: no other address, no added headers.
//
// Without the variable nothing here applies.

import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AccountInfo, query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { readLoginFile, type LoginFile, type LoginFileAccount } from "./claude-state-file.ts";
import { piUserDir } from "./config.ts";
import { debug } from "./debug.ts";

type Query = ReturnType<typeof query>;
type QueryParams = Parameters<typeof query>[0];

export const CHOSEN_ACCOUNT_ENV = "CLAUDE_BRIDGE_ACCOUNT";

/** The account a session, or a child's environment, is kept to. */
export function chosenAccount(env: NodeJS.ProcessEnv = process.env): string | undefined {
	return env[CHOSEN_ACCOUNT_ENV]?.trim() || undefined;
}

// What Claude Code prefers over a folder's sign-in. Leaving these out only
// makes more accounts usable: each one shows in Claude Code's answer, so one
// missing here is a request refused, not one sent elsewhere.
const OUTRANKS_SIGN_IN = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_PROFILE", "ANTHROPIC_FEDERATION_RULE_ID"];
const CLOUD_SWITCH = /^CLAUDE_CODE_USE_/;

/** Blank in the child's flag settings, which outrank every settings file but
 *  an organization's managed one, and dropped from its environment: the
 *  address requests go to, and headers that could carry another credential or
 *  route. Claude Code's answer shows neither. */
export const ACCOUNT_FLAG_ENV: Readonly<Record<string, string>> = { ANTHROPIC_BASE_URL: "", ANTHROPIC_CUSTOM_HEADERS: "" };

/** Turns `env`, a child's, into one kept to the chosen account. */
export function childAccountEnv(env: NodeJS.ProcessEnv): void {
	for (const key of Object.keys(env)) {
		if (OUTRANKS_SIGN_IN.includes(key) || key in ACCOUNT_FLAG_ENV || CLOUD_SWITCH.test(key)) delete env[key];
	}
	// Claude Code looks for Anthropic profiles here. A sign-in that ends in the
	// middle of a request falls back on one it finds.
	const none = join(piUserDir(), "claude-bridge-no-profiles");
	try {
		mkdirSync(none, { recursive: true });
	} catch (error) {
		debug("chosen account: could not make the empty profile folder:", error);
	}
	env.ANTHROPIC_CONFIG_DIR = none;
	// Folders of several accounts can share one `projects` folder; Claude Code
	// can refuse to go on with a session another account started.
	env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG = "1";
}

/** Why nothing was sent. `other`: the folder is signed in as another account.
 *  `nobody`: no sign-in, or one that has ended. `not-the-sign-in`: Claude Code
 *  would use something else than the folder's sign-in. */
export type AccountRefusalReason = "other" | "nobody" | "not-the-sign-in" | "unreadable" | "no-answer";

export interface AccountRefusal {
	reason: AccountRefusalReason;
	/** The login folder, as the user would write it. */
	folder: string;
	/** Who or what Claude Code would have used, when known. */
	found?: string;
}

export type AccountAnswer = { ok: true; account: LoginFileAccount } | ({ ok: false; message: string } & AccountRefusal);

/** A request that was not sent, because it would have been on another account. */
export class ChosenAccountError extends Error {
	readonly refusal: AccountRefusal;
	constructor(message: string, refusal: AccountRefusal) {
		super(message);
		this.name = "ChosenAccountError";
		this.refusal = refusal;
	}
}

function folderLabel(configDir: string | undefined): string {
	const dir = (configDir ?? join(homedir(), ".claude")).replaceAll("\\", "/");
	const home = homedir().replaceAll("\\", "/");
	return dir === home || dir.startsWith(`${home}/`) ? `~${dir.slice(home.length)}` : dir;
}

const REFUSAL_WORDS: Record<AccountRefusalReason, (r: AccountRefusal) => string> = {
	other: (r) => `${r.folder} is signed in as ${r.found ?? "somebody else"} now, not as the account this session is set to.`,
	nobody: (r) => `nobody is signed in to Claude in ${r.folder}, or that sign-in has ended.`,
	"not-the-sign-in": (r) => `Claude Code would use ${r.found ?? "another credential"} instead of the sign-in in ${r.folder}.`,
	unreadable: (r) => `the bridge could not read who ${r.folder} is signed in as. Try again.`,
	"no-answer": (r) => `Claude Code did not say which account it would use for ${r.folder}${r.found ? ` (${r.found})` : ""}.`,
};

function refuse(refusal: AccountRefusal): AccountAnswer {
	// None of Pi's retryable words: sending it again would ask the same.
	return { ok: false, message: `Claude bridge: nothing was sent, because ${REFUSAL_WORDS[refusal.reason](refusal)}`, ...refusal };
}

/** What Claude Code said it would use, in words. */
function credentialNamed(info: AccountInfo): string | undefined {
	if (info.apiProvider && info.apiProvider !== "firstParty") return `the cloud provider ${info.apiProvider}`;
	const source = [info.apiKeySource, info.tokenSource].find((s) => s && s !== "none" && s !== "claude.ai");
	return source;
}

const ANSWER_TIMEOUT_MS = 30_000;
let answerTimeoutMs = ANSWER_TIMEOUT_MS;

/** Test seam: shorten the wait for Claude Code's answer. No argument restores the default. */
export function __testSetAccountAnswerTimeoutMs(ms?: number): void {
	answerTimeoutMs = ms ?? ANSWER_TIMEOUT_MS;
}

const READ_AGAIN_MS = 50;
const READ_FOR_MS = 1_000;

/** Claude Code's processes write the file while others read it: one caught
 *  half-written or locked is read again for a second. */
async function readSettledLoginFile(configDir: string | undefined): Promise<LoginFile> {
	const until = Date.now() + READ_FOR_MS;
	for (;;) {
		const file = readLoginFile(configDir);
		if (file.state !== "unreadable" || Date.now() >= until) return file;
		await new Promise((resolve) => setTimeout(resolve, READ_AGAIN_MS));
	}
}

/** Asks a started child whose sign-in it uses, and holds the answer against
 *  `identity`, or against whoever the folder is signed in as without one. */
export async function askWhoPays(child: Pick<Query, "accountInfo">, configDir: string | undefined, identity: string | undefined): Promise<AccountAnswer> {
	const folder = folderLabel(configDir);
	let info: AccountInfo;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		info = await Promise.race([
			Promise.resolve().then(() => child.accountInfo()),
			new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${Math.round(answerTimeoutMs / 1000)} s`)), answerTimeoutMs); }),
		]);
	} catch (error) {
		return refuse({ reason: "no-answer", folder, found: error instanceof Error ? error.message : String(error) });
	} finally {
		clearTimeout(timer);
	}
	// Read after the answer, so a sign-in that changed since the child started
	// shows as a difference between the two.
	const file = await readSettledLoginFile(configDir);
	if (file.state === "unreadable") return refuse({ reason: "unreadable", folder });
	const email = info?.email?.trim();
	const firstParty = !info?.apiProvider || info.apiProvider === "firstParty";
	if (!email || !firstParty || info.apiKeySource && info.apiKeySource !== "none") {
		const found = credentialNamed(info ?? {});
		if (found) return refuse({ reason: "not-the-sign-in", folder, found });
		// A profile names nothing; an ended sign-in says its source is "none".
		return file.state === "signed-in" && info?.tokenSource !== "none"
			? refuse({ reason: "not-the-sign-in", folder })
			: refuse({ reason: "nobody", folder });
	}
	if (file.state === "nobody") return refuse({ reason: "nobody", folder });
	const { account } = file;
	const sameAsFile = email === account.email && (info.organization?.trim() || undefined) === account.organization;
	if (!sameAsFile || identity !== undefined && account.identity !== identity) {
		return refuse({ reason: "other", folder, found: account.organization && account.organization !== account.email ? `${account.email} (${account.organization})` : account.email });
	}
	return { ok: true, account };
}

async function* heldUntil(passed: Promise<boolean>, prompt: QueryParams["prompt"]): AsyncIterable<SDKUserMessage> {
	if (!(await passed)) return;
	if (typeof prompt !== "string") {
		yield* prompt;
		return;
	}
	// As the SDK sends a text prompt.
	yield { type: "user", message: { role: "user", content: [{ type: "text", text: prompt }] }, parent_tool_use_id: null };
}

// How long a child that died without answering gets to say why itself.
const OWN_ERROR_GRACE_MS = 1_000;

/** Starts a query whose prompt goes only once Claude Code has named `identity`
 *  as the account it uses. Otherwise the child is closed and iterating the
 *  query throws a ChosenAccountError. */
export function startKeptToAccount(start: (params: QueryParams) => Query, params: QueryParams, identity: string): Query {
	const configDir = params.options?.env?.CLAUDE_CONFIG_DIR?.trim() || undefined;
	let pass!: (ok: boolean) => void;
	const passed = new Promise<boolean>((resolve) => { pass = resolve; });
	const child = start({ ...params, prompt: heldUntil(passed, params.prompt) });
	const close = child.close.bind(child);
	const refused = askWhoPays(child, configDir, identity).then(async (answer): Promise<never> => {
		pass(answer.ok);
		if (answer.ok !== false) return new Promise<never>(() => {});
		debug(`chosen account: refused (${answer.reason}) for ${answer.folder}`);
		// A child that failed to start says why through its messages.
		if (answer.reason === "no-answer") await new Promise((resolve) => setTimeout(resolve, OWN_ERROR_GRACE_MS));
		try { close(); } catch (error) { debug("chosen account: closing the child threw:", error); }
		throw new ChosenAccountError(answer.message, { reason: answer.reason, folder: answer.folder, ...(answer.found ? { found: answer.found } : {}) });
	});
	refused.catch(() => {});
	let cleared = false;
	void passed.then((ok) => { cleared = ok; });
	// Closed by the bridge while its prompt was held (the request was
	// cancelled): it ends as any closed query, and the prompt never goes.
	let closed = false;
	Object.defineProperty(child, "close", { configurable: true, value: () => { closed = true; pass(false); close(); } });

	const iterate = child[Symbol.asyncIterator].bind(child);
	Object.defineProperty(child, Symbol.asyncIterator, {
		configurable: true,
		value: () => {
			const messages = iterate();
			return {
				async next() {
					const pending = messages.next();
					pending.catch(() => {});
					const next = await Promise.race([pending, refused]);
					// A child that ended before it was cleared answered nothing.
					return next.done && !cleared && !closed ? refused : next;
				},
				return: (value?: unknown) => messages.return ? messages.return(value as never) : Promise.resolve({ done: true as const, value: undefined }),
				[Symbol.asyncIterator]() { return this; },
			};
		},
	});
	return child;
}
