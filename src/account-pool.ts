// Built-in switching between the Claude subscription accounts the user lists
// in `provider.accounts`. Each account is a Claude Code login folder.
//
// A conversation (Pi session) stays on the account it last used while that
// account is ready, because the prompt cache belongs to one account: moving
// a conversation makes its next request write the whole conversation to the
// cache again. A conversation with no account yet takes the first ready one in
// the configured order, so new conversations go back to the first account once
// its limit resets.

import type { ClaudeAccountFailureKind, ClaudeAccountRoute, ClaudeAccountRouter } from "./account-router.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import { rateLimitResetMs, rateLimitTypeFromInfo } from "./account-router.ts";
import { safeNotify } from "./bridge-state.ts";
import { loadConfig, type ConfiguredAccount } from "./config.ts";
import { debug } from "./debug.ts";
import { FABLE_MODEL_ID, fallbackModelForPrimaryModel } from "./models.ts";
import { formatResetTimestamp } from "./rate-limit.ts";

// Limits Claude Code reports for the whole account; any other limit type
// (seven_day_opus, …) holds only the model that hit it.
const ACCOUNT_WIDE_LIMITS = new Set(["five_hour", "seven_day", "overage", "seven_day_overage_included"]);
const UNKNOWN_RESET_MS = 60 * 60_000;
const LOGIN_PROBLEM_MS = 60 * 60_000;
const TRANSIENT_PROBLEM_MS = 2 * 60_000;

interface Hold {
	untilMs: number;
	/** What the account hit, as the switch notice says it: "its seven_day limit". */
	reason: string;
	/** A reset time worth naming in the notice (a limit's own reset). */
	resetsAtMs?: number;
}

interface AccountState {
	whole?: Hold;
	models: Map<string, Hold>;
	email?: string;
}

/** What the pool knows. Kept apart from the class so a /reload's new module
 *  copy picks it up with its own code. */
interface PoolMemory {
	state: Map<string, AccountState>;
	/** Pi session id → the account its conversation is on. */
	pins: Map<string, string>;
	/** Holds already announced, so each one is told once. */
	announced: WeakSet<Hold>;
}

function emptyMemory(): PoolMemory {
	return { state: new Map(), pins: new Map(), announced: new WeakSet() };
}

export class AccountPool implements ClaudeAccountRouter {
	readonly accounts: readonly ConfiguredAccount[];
	private readonly state: Map<string, AccountState>;
	private readonly pins: Map<string, string>;
	private readonly announced: WeakSet<Hold>;
	private readonly now: () => number;

	constructor(accounts: readonly ConfiguredAccount[], memory: PoolMemory = emptyMemory(), now: () => number = Date.now) {
		this.accounts = accounts;
		this.now = now;
		this.state = memory.state;
		this.pins = memory.pins;
		this.announced = memory.announced;
		for (const account of accounts) if (!this.state.has(account.name)) this.state.set(account.name, { models: new Map() });
	}

	acquire(input: { modelId: string; sessionId?: string; lastProfileId?: string; excludedProfileIds?: string[] }): ClaudeAccountRoute {
		const excluded = new Set(input.excludedProfileIds ?? []);
		const usable = (name: string, modelId: string) => !excluded.has(name) && this.holdOn(name, modelId) === undefined;
		const remembered = input.lastProfileId !== undefined && this.state.has(input.lastProfileId) ? input.lastProfileId : undefined;
		const pinned = (input.sessionId === undefined ? undefined : this.pins.get(input.sessionId)) ?? remembered;
		const chosen = pinned !== undefined && usable(pinned, input.modelId)
			? pinned
			: this.accounts.find((account) => usable(account.name, input.modelId))?.name;
		if (chosen !== undefined) {
			this.pin(input.sessionId, chosen);
			this.announceSwitch(pinned ?? this.accounts[0].name, chosen, input.modelId);
			return this.route(chosen);
		}
		// Every account is holding Fable: its fallback model before giving up.
		const fallback = input.modelId === FABLE_MODEL_ID ? fallbackModelForPrimaryModel(FABLE_MODEL_ID) : undefined;
		const fallbackAccount = fallback === undefined ? undefined
			: pinned !== undefined && usable(pinned, fallback) ? pinned
			: this.accounts.find((account) => usable(account.name, fallback))?.name;
		if (fallback !== undefined && fallbackAccount !== undefined) {
			this.pin(input.sessionId, fallbackAccount);
			return { ...this.route(fallbackAccount), modelId: fallback, fallbackReason: "fable-quota" };
		}
		const holds = this.accounts.flatMap((account) => {
			const hold = this.holdOn(account.name, input.modelId);
			return hold ? [{ name: account.name, hold }] : [];
		});
		const resetAtMs = holds.length > 0 ? Math.min(...holds.map(({ hold }) => hold.untilMs)) : undefined;
		const details = holds.map(({ name, hold }) => `${name} hit ${hold.reason}, ready ${formatResetTimestamp(hold.untilMs)}`);
		throw Object.assign(
			new Error(`No Claude account is ready${details.length > 0 ? `: ${details.join("; ")}` : ""}.`),
			resetAtMs === undefined ? {} : { resetAtMs, rateLimitType: "all_accounts" },
		);
	}

	recordRateLimit(profileId: string, info: Record<string, unknown> | undefined, modelId: string): number {
		const type = rateLimitTypeFromInfo(info);
		const label = typeof type === "string" && type ? type : "usage";
		const resetsAtMs = rateLimitResetMs(info);
		const hold: Hold = { untilMs: resetsAtMs ?? this.now() + UNKNOWN_RESET_MS, reason: `its ${label} limit`, ...(resetsAtMs ? { resetsAtMs } : {}) };
		const state = this.stateOf(profileId);
		if (ACCOUNT_WIDE_LIMITS.has(label)) state.whole = hold;
		else state.models.set(modelId, hold);
		debug(`accounts: ${profileId} holds ${ACCOUNT_WIDE_LIMITS.has(label) ? "all models" : modelId} until ${new Date(hold.untilMs).toISOString()} (${label} limit)`);
		return hold.untilMs;
	}

	recordFailure(profileId: string, kind: ClaudeAccountFailureKind, modelId: string): void {
		const state = this.stateOf(profileId);
		if (kind === "rate-limit") {
			state.models.set(modelId, later(state.models.get(modelId), { untilMs: this.now() + UNKNOWN_RESET_MS, reason: "a usage limit" }));
		} else if (kind === "auth" || kind === "billing") {
			state.whole = later(state.whole, { untilMs: this.now() + LOGIN_PROBLEM_MS, reason: kind === "auth" ? "a login error" : "a billing error" });
		} else {
			state.whole = later(state.whole, { untilMs: this.now() + TRANSIENT_PROBLEM_MS, reason: `a${kind === "overloaded" ? "n" : ""} ${kind} error` });
		}
		debug(`accounts: ${profileId} holds after a ${kind} failure`);
	}

	recordSuccess(profileId: string, sessionId?: string): void {
		this.pin(sessionId, profileId);
	}

	recordIdentity(profileId: string, identity: { email?: string }): void {
		if (identity.email) this.stateOf(profileId).email = identity.email;
	}

	recordUsage(): void {}

	current(modelId: string, sessionId?: string): ClaudeAccountRoute | undefined {
		const pinned = sessionId === undefined ? undefined : this.pins.get(sessionId);
		if (pinned !== undefined && this.holdOn(pinned, modelId) === undefined) return this.route(pinned);
		const ready = this.accounts.find((account) => this.holdOn(account.name, modelId) === undefined);
		return ready ? this.route(ready.name) : undefined;
	}

	resolveProfile(profileId: string): Pick<ClaudeAccountRoute, "profileId" | "configDir"> | undefined {
		const account = this.accounts.find((candidate) => candidate.name === profileId);
		return account ? { profileId: account.name, configDir: childConfigDir(account.configDir) } : undefined;
	}

	/** One line per account for /pi-claude. */
	statusLines(): string[] {
		return this.accounts.map((account) => {
			const state = this.stateOf(account.name);
			const who = state.email ? ` (${state.email})` : "";
			const whole = this.live(state.whole);
			if (whole) return `${account.name}${who}: waiting, hit ${whole.reason}, ready ${formatResetTimestamp(whole.untilMs)}`;
			const models = [...state.models].flatMap(([modelId, hold]) => this.live(hold) ? [`${modelId} hit ${hold.reason}, ready ${formatResetTimestamp(hold.untilMs)}`] : []);
			return `${account.name}${who}: ready${models.length > 0 ? `, except ${models.join("; ")}` : ""}`;
		});
	}

	private route(name: string): ClaudeAccountRoute {
		const account = this.accounts.find((candidate) => candidate.name === name);
		if (!account) throw new Error(`pi-claude-bridge: unknown account ${name}`);
		return { profileId: account.name, label: account.name, configDir: childConfigDir(account.configDir) };
	}

	private pin(sessionId: string | undefined, name: string): void {
		if (sessionId !== undefined) this.pins.set(sessionId, name);
	}

	private stateOf(name: string): AccountState {
		const state = this.state.get(name);
		if (!state) throw new Error(`pi-claude-bridge: unknown account ${name}`);
		return state;
	}

	private live(hold: Hold | undefined): Hold | undefined {
		return hold && hold.untilMs > this.now() ? hold : undefined;
	}

	private holdOn(name: string, modelId: string): Hold | undefined {
		const state = this.stateOf(name);
		return this.live(state.whole) ?? this.live(state.models.get(modelId));
	}

	/** Tell the user, once per hold, that a conversation left `from`. */
	private announceSwitch(from: string, to: string, modelId: string): void {
		if (from === to) return;
		const hold = this.holdOn(from, modelId);
		if (!hold || this.announced.has(hold)) return;
		this.announced.add(hold);
		const resets = hold.resetsAtMs ? ` (resets ${formatResetTimestamp(hold.resetsAtMs)})` : "";
		safeNotify(`Pi Claude: switched to ${to}: ${from} hit ${hold.reason}${resets}.`, "info");
	}
}

/** The hold that ends later: a short failure hold must not cut a limit short. */
function later(current: Hold | undefined, next: Hold): Hold {
	return current && current.untilMs > next.untilMs ? current : next;
}

/** The CLAUDE_CONFIG_DIR a child gets for an account's folder. The default
 *  folder gets none: on macOS Claude Code names its keychain login after the
 *  folder whenever CLAUDE_CONFIG_DIR is set, so setting it to ~/.claude would
 *  look for a login a plain `claude` never wrote. */
function childConfigDir(configDir: string): string | undefined {
	return configDir === join(homedir(), ".claude") ? undefined : configDir;
}

// Process-wide, keyed by the configured accounts: holds and conversation pins
// survive a /reload, whose new module copy reads the same memory.
const POOLS_KEY = Symbol.for("pi-claude-bridge.account-pool-memory.v1");
let testRouter: ClaudeAccountRouter | undefined;

/** The account router for this process: the pool of the user's configured
 *  accounts, or none when fewer than one is configured. */
export function resolveClaudeAccountRouter(): ClaudeAccountRouter | undefined {
	if (testRouter) return testRouter;
	const accounts = loadConfig(process.cwd()).provider?.accounts;
	if (!accounts) return undefined;
	const host = globalThis as Record<symbol, unknown>;
	const memories = (host[POOLS_KEY] ??= new Map<string, PoolMemory>()) as Map<string, PoolMemory>;
	const key = JSON.stringify(accounts);
	let memory = memories.get(key);
	if (!memory) {
		memory = emptyMemory();
		memories.set(key, memory);
	}
	return new AccountPool(accounts, memory);
}

export function __testSetAccountRouter(router: ClaudeAccountRouter | undefined): void {
	testRouter = router;
}
