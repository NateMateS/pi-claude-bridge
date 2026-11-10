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
// Their first prompts often open with the same long text too (a shared brief,
// then each one's own task). A participant whose prompt is long enough to
// share (SHARE_MIN_CHARS) waits a short window for others of its group
// instead of leading. When the window closes, the members that share a long
// enough opening form a cluster, and the cluster sends one warm-up query whose
// prompt is that opening, cache-marked, and a short tail; its first
// `message_start` releases the
// members with their prompts split into [opening][own rest], and they read the
// opening from the cache it wrote. The warm-up leads the group as a leader
// would, and is cut off once its response started. A later participant whose
// prompt starts with an opening of its group is split and goes as soon as
// that opening is warm.
//
// Separate copies of this module serve a parent and its in-process children,
// so the groups live on globalThis under a versioned symbol (bridge-state.ts
// does the same for lanes). Nothing here crosses processes.

import { createHash } from "node:crypto";
import { debug } from "./debug.ts";

/** The longest a sibling waits for its leader, and a warm-up for its
 *  response. The leader's response starts after its child's spawn and init
 *  (about 240 ms) and the API's time to the first event for a request opening
 *  with a large system prompt and tool list, usually one to five seconds. A
 *  leader slower than ten seconds is in trouble (retries, a stall its own idle
 *  watchdog will catch), and a longer wait would cost the sibling more time
 *  than its cache read saves. */
const SIBLING_HOLD_CAP_MS = 10_000;

/** How long a group stays warm after its leader's response started, and
 *  after each later sibling started: five minutes, the shortest prompt-cache
 *  lifetime Claude Code writes, so the entry the last request wrote or read is
 *  still there. A sibling of a warm group goes at once and leads nothing. */
const WARM_MS = 5 * 60_000;

/** The shortest prompt text, and shared opening, worth a warm-up: 4,096
 *  characters, about 1,000 tokens at four characters per token. The cache
 *  minimum is not what limits it: that applies to the whole prefix (tools,
 *  system prompt, then the opening), and Claude Code's tools and system prompt
 *  alone pass it. The limit is the trade: every long prompt waits the window
 *  and its reply comes about half a second later, and each extra member saves
 *  about 1.2 times the opening's input price against a warm-up that re-reads
 *  the cached tools and system prompt, which pays from about this length. A
 *  shorter prompt never waits for the window. */
export const SHARE_MIN_CHARS = 4_096;

/** How long a collecting group waits after its latest arrival. Children
 *  launched together in one process start their first queries within a few to
 *  some tens of milliseconds of each other (their setup runs on one thread);
 *  150 ms catches that spread, and a lone long prompt waits only this long,
 *  while its Claude Code child spawns anyway. */
const WINDOW_MS = 150;

/** The longest a group collects in total, so a steady trickle of arrivals
 *  cannot hold the first one indefinitely. */
const WINDOW_MAX_MS = 1_000;

/** How a held prompt goes once released: split into [opening][rest] when
 *  `opening` is set, else as it is. */
export interface PromptRelease {
	opening?: string;
}

/** Starts a warm-up query whose prompt opens with `opening`, with the options
 *  of the query that offers it. It calls `responded` at the query's first
 *  `message_start` and `ended` once the query has ended, either way; `stop`
 *  cuts it off without waiting on its child. */
export type WarmupLauncher = (opening: string, events: { responded(): void; ended(): void }) => { stop(): void };

/** What a fresh query that starts a new Claude session brings to its group
 *  when its prompt might share an opening: the text it shares from, and how
 *  to start a warm-up with its options. */
export interface SiblingShare {
	text: string;
	launchWarmup: WarmupLauncher;
}

export interface SiblingParticipant {
	/** How the prompt goes: at once (a PromptRelease), or once the promise
	 *  resolves, with null when the query ended while held. */
	readonly start: PromptRelease | Promise<PromptRelease | null>;
	/** The query saw its first `message_start`. */
	responded(): void;
	/** The query ended or was aborted, with or without a response. */
	ended(): void;
}

interface Waiter {
	release(reason: string, how: PromptRelease): void;
}

/** A cluster's shared opening: its warm-up is in flight while `waiters` is
 *  set, and warm until `warmUntil` once it responded. */
interface Opening {
	text: string;
	waiters: Set<Waiter> | null;
	warmUntil: number;
}

/** A long participant waiting for the window to close. */
interface Member {
	text: string;
	launchWarmup: WarmupLauncher;
	arrivedAt: number;
	/** Called once the window closed, unless it left first. */
	place(next: Placement): void;
	/** Its query ended in the window. */
	left: boolean;
}

/** Where a member goes once the window closed: held for its cluster's
 *  warm-up, or through the plain sibling rules. */
type Placement = { cluster: Opening } | { plain: true };

interface Collection {
	members: Member[];
	firstAt: number;
	timer: ReturnType<typeof setTimeout>;
}

interface Group {
	/** Leaders (plain leaders and warm-ups) in flight that have not responded. */
	leaders: number;
	/** Siblings held for the first of those leaders to respond or end. */
	waiters: Set<Waiter>;
	warmUntil: number;
	collecting: Collection | null;
	openings: Opening[];
}

interface SiblingStoreV2 {
	groups: Map<string, Group>;
}

// v2: the groups' shape changed from v1's ({ pending, warmUntil }); a module
// copy of either version keeps to its own store.
const SIBLING_STORE_SYMBOL = Symbol.for("pi-claude-bridge.sibling-cache.v2");

function siblingGroups(): Map<string, Group> {
	const host = globalThis as Record<symbol, unknown>;
	let store = host[SIBLING_STORE_SYMBOL] as SiblingStoreV2 | undefined;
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

let holdCapMs = SIBLING_HOLD_CAP_MS;

/** Shorten the hold cap, which also caps a warm-up (tests); no argument
 *  restores it. */
export function __testSetSiblingHoldCapMs(ms?: number): void {
	holdCapMs = ms ?? SIBLING_HOLD_CAP_MS;
}

/** Forget every group (tests). */
export function __testResetSiblingGroups(): void {
	const groups = siblingGroups();
	for (const group of groups.values()) if (group.collecting) clearTimeout(group.collecting.timer);
	groups.clear();
}

/** The longest common prefix of `a` and `b`, cut back to just after its last
 *  line break: a shared brief normally ends at a line break, and cutting
 *  there keeps a word or code token whole in each block. */
function commonOpening(a: string, b: string): string {
	const limit = Math.min(a.length, b.length);
	let length = 0;
	while (length < limit && a.charCodeAt(length) === b.charCodeAt(length)) length++;
	return a.slice(0, a.lastIndexOf("\n", length - 1) + 1);
}

/** Members that share an opening of at least SHARE_MIN_CHARS, in arrival
 *  order: each joins the first cluster it shares that much with, which may
 *  shorten that cluster's opening, or starts its own. So one unrelated member
 *  only ends up alone and never shrinks the others' opening. Clusters of one
 *  share nothing. */
function clusterMembers(members: Member[]): Array<{ opening: string; members: Member[] }> {
	const clusters: Array<{ opening: string; members: Member[] }> = [];
	for (const member of members) {
		const found = clusters.find((cluster) => commonOpening(cluster.opening, member.text).length >= SHARE_MIN_CHARS);
		if (found) {
			found.opening = commonOpening(found.opening, member.text);
			found.members.push(member);
		} else {
			clusters.push({ opening: member.text, members: [member] });
		}
	}
	return clusters;
}

function prune(groups: Map<string, Group>, now: number): void {
	for (const [key, group] of groups) {
		group.openings = group.openings.filter((opening) => opening.waiters || opening.warmUntil > now);
		if (group.leaders === 0 && !group.collecting && group.waiters.size === 0 && group.warmUntil <= now && group.openings.length === 0) groups.delete(key);
	}
}

/** Join the group `key` as a fresh query that starts a new Claude session.
 *  `share`: its prompt text and warm-up, when the prompt is long enough to
 *  share an opening (SHARE_MIN_CHARS). */
export function joinSiblingGroup(key: string, share?: SiblingShare, now = Date.now()): SiblingParticipant {
	const groups = siblingGroups();
	prune(groups, now);
	const label = key.slice(0, 8);
	let group = groups.get(key);
	if (!group) {
		group = { leaders: 0, waiters: new Set(), warmUntil: 0, collecting: null, openings: [] };
		groups.set(key, group);
	}
	if (share && share.text.length >= SHARE_MIN_CHARS) {
		const opening = group.openings.find((candidate) => share.text.startsWith(candidate.text));
		if (opening?.waiters) {
			debug(`sibling cache: prompt opens with the ${opening.text.length}-character opening of group ${label}, holding it for that opening's warm-up`);
			return held(opening.waiters, label, { capped: false });
		}
		if (opening) {
			opening.warmUntil = group.warmUntil = now + WARM_MS;
			debug(`sibling cache: prompt opens with the warm ${opening.text.length}-character opening of group ${label}, split and no hold`);
			return plain({ opening: opening.text });
		}
		if (group.collecting || group.leaders === 0) return collect(group, label, share, now);
	}
	return joinPlain(group, label, now);
}

/** A participant whose prompt goes at once. */
function plain(how: PromptRelease): SiblingParticipant {
	return { start: how, responded: () => {}, ended: () => {} };
}

/** The plain sibling rules: held while a leader of the group is in flight,
 *  at once when the group is warm, else the group's leader. */
function joinPlain(group: Group, label: string, now: number): SiblingParticipant {
	if (group.leaders > 0) {
		debug(`sibling cache: sibling in group ${label}, holding its prompt for the leader's response`);
		return held(group.waiters, label);
	}
	if (group.warmUntil > now) {
		group.warmUntil = now + WARM_MS;
		debug(`sibling cache: group ${label} is warm, no hold`);
		return plain({});
	}
	debug(`sibling cache: leader of group ${label}`);
	const finish = lead(group);
	return { start: {}, responded: () => finish("leader-responded"), ended: () => finish("leader-ended") };
}

/** Counts a leader in flight. The returned function ends it, once: a
 *  response warms the group, and either way the group's held siblings go. A
 *  leader that ended without a response wrote nothing, so the next
 *  participant leads again unless another leader is still in flight. */
function lead(group: Group): (reason: "leader-responded" | "leader-ended") => void {
	group.leaders++;
	let done = false;
	return (reason) => {
		if (done) return;
		done = true;
		group.leaders--;
		if (reason === "leader-responded") group.warmUntil = Date.now() + WARM_MS;
		for (const waiter of [...group.waiters]) waiter.release(reason, {});
	};
}

/** A participant held in `waiters` until released, its own query ends, or
 *  the cap passes. `capped: false`: no cap of its own, for a member held for
 *  a warm-up, whose cap releases it. `heldAt`: when its hold began, for the
 *  log. */
function held(waiters: Set<Waiter>, label: string, { capped = true, heldAt = Date.now() }: { capped?: boolean; heldAt?: number } = {}): SiblingParticipant {
	let settle!: (how: PromptRelease | null) => void;
	const start = new Promise<PromptRelease | null>((resolve) => { settle = resolve; });
	let timer: ReturnType<typeof setTimeout> | undefined;
	const done = (how: PromptRelease | null, why: string): void => {
		if (!waiters.delete(waiter)) return;
		if (timer !== undefined) clearTimeout(timer);
		debug(`sibling cache: held ${Date.now() - heldAt} ms in group ${label}, ${why}${how?.opening !== undefined ? `, split after ${how.opening.length} characters` : ""}`);
		settle(how);
	};
	const waiter: Waiter = { release: (reason, how) => done(how, `released: ${reason}`) };
	waiters.add(waiter);
	if (capped) {
		timer = setTimeout(() => waiter.release("cap", {}), holdCapMs);
		// The cap never keeps Pi alive: an exit ends the held query anyway.
		timer.unref?.();
	}
	return { start, responded: () => {}, ended: () => done(null, "cancelled: its own query ended") };
}

/** A long participant joins the group's collection, opening one if none is
 *  open. Its prompt is held until the window closes; then it waits for its
 *  cluster's warm-up, or follows the plain rules. */
function collect(group: Group, label: string, share: SiblingShare, now: number): SiblingParticipant {
	let settle!: (how: PromptRelease | null) => void;
	const start = new Promise<PromptRelease | null>((resolve) => { settle = resolve; });
	// What the member became once the window closed, for its responded/ended.
	let after: SiblingParticipant | null = null;
	const member: Member = {
		text: share.text,
		launchWarmup: share.launchWarmup,
		arrivedAt: now,
		left: false,
		place: (next) => {
			// A held member's release line counts its time in the window too.
			after = "cluster" in next ? held(next.cluster.waiters!, label, { capped: false, heldAt: member.arrivedAt }) : joinPlain(group, label, Date.now());
			if (after.start instanceof Promise) void after.start.then(settle);
			else {
				debug(`sibling cache: waited ${Date.now() - member.arrivedAt} ms in the window of group ${label}, then goes`);
				settle(after.start);
			}
		},
	};
	const collection = group.collecting;
	if (collection) {
		collection.members.push(member);
		clearTimeout(collection.timer);
		collection.timer = windowTimer(group, label, Math.min(WINDOW_MS, collection.firstAt + WINDOW_MAX_MS - now));
		debug(`sibling cache: long prompt joins the collection of group ${label} (${collection.members.length} so far)`);
	} else {
		group.collecting = { members: [member], firstAt: now, timer: windowTimer(group, label, WINDOW_MS) };
		debug(`sibling cache: long prompt opens a collection in group ${label}, ${WINDOW_MS} ms window`);
	}
	return {
		start,
		responded: () => after?.responded(),
		ended: () => {
			if (after) {
				after.ended();
				return;
			}
			if (member.left) return;
			member.left = true;
			debug(`sibling cache: a member left the collection of group ${label}: its own query ended`);
			settle(null);
		},
	};
}

function windowTimer(group: Group, label: string, ms: number): ReturnType<typeof setTimeout> {
	const timer = setTimeout(() => closeCollection(group, label), Math.max(0, ms));
	// The window never keeps Pi alive.
	timer.unref?.();
	return timer;
}

/** The window closed: cluster the members still waiting, place those in no
 *  cluster by the plain rules (the first may lead), then start one warm-up
 *  per cluster. */
function closeCollection(group: Group, label: string): void {
	const collection = group.collecting;
	if (!collection) return;
	group.collecting = null;
	const members = collection.members.filter((member) => !member.left);
	const clusters = clusterMembers(members);
	const shared = clusters.filter((cluster) => cluster.members.length >= 2);
	const alone = clusters.filter((cluster) => cluster.members.length < 2).flatMap((cluster) => cluster.members);
	debug(`sibling cache: group ${label} collected ${members.length} long prompt(s) in ${Date.now() - collection.firstAt} ms: ${shared.length === 0 ? "no shared opening" : shared.map((cluster) => `${cluster.members.length} sharing ${cluster.opening.length} characters`).join(", ")}${alone.length > 0 ? `, ${alone.length} alone` : ""}`);
	for (const member of members) if (alone.includes(member)) member.place({ plain: true });
	for (const cluster of shared) {
		const opening: Opening = { text: cluster.opening, waiters: new Set(), warmUntil: 0 };
		group.openings.push(opening);
		for (const member of cluster.members) member.place({ cluster: opening });
		startWarmup(group, opening, label, cluster.members[0].launchWarmup);
	}
}

/** Sends `opening`'s warm-up, which leads the group meanwhile. Its first
 *  `message_start` releases the opening's members split, warms the group and
 *  the opening, and cuts the warm-up off; its end without a response, or the
 *  cap, releases them unsplit and drops the opening, since no entry ends at
 *  it. */
function startWarmup(group: Group, opening: Opening, label: string, launch: WarmupLauncher): void {
	const finishLead = lead(group);
	const startedAt = Date.now();
	let stop: (() => void) | undefined;
	let stopRequested = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const finish = (outcome: "responded" | "ended" | "cap"): void => {
		const waiters = opening.waiters;
		if (!waiters) return;
		opening.waiters = null;
		if (timer !== undefined) clearTimeout(timer);
		debug(`sibling cache: warm-up of group ${label} ${outcome === "responded" ? "responded" : outcome === "cap" ? "passed the cap" : "ended without a response"} after ${Date.now() - startedAt} ms; releasing ${waiters.size} member(s)`);
		if (outcome === "responded") opening.warmUntil = Date.now() + WARM_MS;
		const how: PromptRelease = outcome === "responded" ? { opening: opening.text } : {};
		for (const waiter of [...waiters]) waiter.release(`warm-up ${outcome}`, how);
		finishLead(outcome === "responded" ? "leader-responded" : "leader-ended");
		// Its response has started, or it is slower than worth waiting for:
		// nothing of it is wanted any more.
		if (outcome !== "ended") {
			stopRequested = true;
			stop?.();
		}
	};
	timer = setTimeout(() => finish("cap"), holdCapMs);
	timer.unref?.();
	debug(`sibling cache: warm-up of group ${label} started with a ${opening.text.length}-character opening`);
	try {
		stop = launch(opening.text, { responded: () => finish("responded"), ended: () => finish("ended") }).stop;
	} catch (error) {
		debug(`sibling cache: warm-up of group ${label} failed to start: ${error instanceof Error ? error.name : typeof error}`);
		finish("ended");
		return;
	}
	if (stopRequested) stop();
}
