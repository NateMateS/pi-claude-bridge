// Fresh queries that start side by side share Anthropic's prompt cache.
//
// Several new conversations often start at once in one Pi process (pi-subagents
// children launched together, an extension's parallel one-shots), and their
// requests open with the same tools and system prompt. A cache entry is
// readable only once the response of the request that wrote it has begun, so
// siblings that all send at once each write that opening in full and read
// nothing. Here the first of a group, the leader, goes at once; a later sibling
// starts its Claude Code child at once (spawn and init overlap the wait) but
// delivers its prompt only when the leader's response starts, the leader's
// query ends, or SIBLING_HOLD_CAP_MS passes. Once the leader's response has
// started, later siblings go at once.
//
// Separate copies of this module serve a parent and its in-process children,
// so the groups live on globalThis under a versioned symbol (bridge-state.ts
// does the same for lanes). Nothing here crosses processes.

import { createHash } from "node:crypto";
import { debug } from "./debug.ts";

/** The longest a sibling waits for its leader. The leader's response starts
 *  after its child's spawn and init (about 240 ms) and the API's time to the
 *  first event for a request opening with a large system prompt and tool
 *  list, usually one to five seconds. A leader slower than ten seconds is in
 *  trouble (retries, a stall its own idle watchdog will catch), and a longer
 *  wait would cost the sibling more time than its cache read saves. */
const SIBLING_HOLD_CAP_MS = 10_000;

/** How long a group stays warm after its leader's response started, and
 *  after each later sibling started: five minutes, the shortest prompt-cache
 *  lifetime Claude Code writes, so the entry the last request wrote or read is
 *  still there. A sibling of a warm group goes at once and leads nothing. */
const WARM_MS = 5 * 60_000;

export type SiblingRelease = "leader-responded" | "leader-ended" | "cap";

interface Waiter {
	release(reason: SiblingRelease): void;
}

interface Group {
	/** The leader still waiting for its first response, and the siblings held
	 *  for it; null once it responded. */
	pending: { waiters: Set<Waiter> } | null;
	warmUntil: number;
}

interface SiblingStoreV1 {
	groups: Map<string, Group>;
}

const SIBLING_STORE_SYMBOL = Symbol.for("pi-claude-bridge.sibling-cache.v1");

function siblingGroups(): Map<string, Group> {
	const host = globalThis as Record<symbol, unknown>;
	let store = host[SIBLING_STORE_SYMBOL] as SiblingStoreV1 | undefined;
	if (!store) {
		store = { groups: new Map() };
		host[SIBLING_STORE_SYMBOL] = store;
	}
	return store.groups;
}

/** The group a fresh query belongs to: a digest of everything that shapes
 *  its request before the prompt (query-run.ts lists the parts). Only the
 *  digest is kept and logged. */
export function siblingGroupKey(parts: unknown): string {
	return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export type SiblingParticipant =
	| {
		role: "leader";
		/** The leader's query saw its first `message_start`. */
		responded(): void;
		/** The leader's query ended or was aborted, with or without a response. */
		ended(): void;
	}
	| {
		role: "sibling";
		/** Resolves true when the prompt may go, false when cancel() came first. */
		released: Promise<boolean>;
		/** The sibling's own query was aborted or ended while held. */
		cancel(): void;
	}
	| { role: "warm" };

let holdCapMs = SIBLING_HOLD_CAP_MS;

/** Shorten the hold cap (tests); no argument restores it. */
export function __testSetSiblingHoldCapMs(ms?: number): void {
	holdCapMs = ms ?? SIBLING_HOLD_CAP_MS;
}

/** Forget every group (tests). */
export function __testResetSiblingGroups(): void {
	siblingGroups().clear();
}

/** Join the group `key` as a fresh query that starts a new Claude session. */
export function joinSiblingGroup(key: string, now = Date.now()): SiblingParticipant {
	const groups = siblingGroups();
	for (const [other, group] of groups) if (!group.pending && group.warmUntil <= now) groups.delete(other);
	const label = key.slice(0, 8);
	const group = groups.get(key);
	if (group?.pending) return holdSibling(group.pending, label);
	if (group) {
		group.warmUntil = now + WARM_MS;
		debug(`sibling cache: group ${label} is warm, no hold`);
		return { role: "warm" };
	}
	const pending = { waiters: new Set<Waiter>() };
	const led: Group = { pending, warmUntil: 0 };
	groups.set(key, led);
	debug(`sibling cache: leader of group ${label}`);
	const finish = (reason: "leader-responded" | "leader-ended"): void => {
		if (led.pending !== pending) return;
		led.pending = null;
		// A leader that ended without a response wrote nothing: the next
		// participant leads again.
		if (reason === "leader-responded") led.warmUntil = Date.now() + WARM_MS;
		else if (groups.get(key) === led) groups.delete(key);
		for (const waiter of [...pending.waiters]) waiter.release(reason);
	};
	return { role: "leader", responded: () => finish("leader-responded"), ended: () => finish("leader-ended") };
}

function holdSibling(pending: { waiters: Set<Waiter> }, label: string): SiblingParticipant {
	const heldAt = Date.now();
	let settle!: (deliver: boolean) => void;
	const released = new Promise<boolean>((resolve) => { settle = resolve; });
	let timer: ReturnType<typeof setTimeout> | undefined;
	const done = (deliver: boolean, why: string): void => {
		if (!pending.waiters.delete(waiter)) return;
		if (timer !== undefined) clearTimeout(timer);
		debug(`sibling cache: held ${Date.now() - heldAt} ms in group ${label}, ${why}`);
		settle(deliver);
	};
	const waiter: Waiter = { release: (reason) => done(true, `released: ${reason}`) };
	pending.waiters.add(waiter);
	timer = setTimeout(() => waiter.release("cap"), holdCapMs);
	// The cap never keeps Pi alive: an exit ends the held query anyway.
	timer.unref?.();
	debug(`sibling cache: sibling in group ${label}, holding its prompt for the leader's response`);
	return { role: "sibling", released, cancel: () => done(false, "cancelled: its own query ended") };
}
