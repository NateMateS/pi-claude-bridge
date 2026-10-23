// Tool-call ledger: which Pi tool calls a query issued, which MCP handlers
// wait on them, and which results reached which handler.
//
// One ledger per QueryContext (`queryCtx.calls`). Pairing a result with the
// wrong handler, or dispatching a call twice, are the failures it exists to
// rule out, so every rule about forwarded, dead, waiting and parked ids lives
// here rather than at its call sites.

import { noteAnomaly } from "./agent-notice.ts";
import { diagDump } from "./debug.ts";
import type { McpResult } from "./extract-tool-results.ts";

interface PendingToolCall {
	toolName: string;
	/** The MCP invocation's schema-validated arguments. The SDK hands the handler
	 *  the COMPLETE input, so this is the authoritative copy — the grace-timer
	 *  finalize settles a still-partial streamed block from here instead of from
	 *  its truncated partial JSON (a `{}` settle would make Pi execute
	 *  empty-argument calls). */
	args: Record<string, unknown>;
	/** `ToolCallLedger.generation` at registration. A handler from an older
	 *  generation whose id was never forwarded to Pi can never be answered — see
	 *  drainStranded. */
	generation: number;
	resolve: (result: McpResult) => void;
}

// Why waiting MCP handlers were drained without a real tool result. A drained
// handler is waiting on a result pi will now never deliver, so the drain must
// resolve as an error — never as a successful result whose text merely says the
// turn died, which a consumer cannot tell apart from a tool that genuinely
// returned that string. The cause is carried because an abort, an idle timeout,
// a restart on Pi's replaced history and a plain end-with-stragglers are
// different things to act on.
export type ToolCallDrainCause = "abort" | "history-restart" | "stream-idle-timeout" | "query-end";

const DRAIN_CAUSE_TEXT: Record<ToolCallDrainCause, string> = {
	"abort": "the turn was aborted",
	"history-restart": "the bridge restarted the query on Pi's replaced history",
	"stream-idle-timeout": "the Claude Code stream went idle and the turn timed out",
	"query-end": "the query ended",
};

export function interruptedToolCallResult(cause: ToolCallDrainCause): McpResult {
	return {
		content: [{ type: "text", text: `Claude bridge: ${DRAIN_CAUSE_TEXT[cause]} before this tool call's result was delivered. The call did not complete and produced no output.` }],
		isError: true,
	};
}

// Precedence matches the forceRotate expression at the query-teardown site: an
// explicit abort (pi's signal or our own abort handler) outranks a restart on
// Pi's replaced history (a pending restartRequest), which outranks a
// stream-idle timeout, which outranks a plain end with stragglers.
export function toolCallDrainCause(flags: { wasAborted?: boolean; signalAborted?: boolean; historyRestart?: boolean; streamIdleTimedOut?: boolean }): ToolCallDrainCause {
	if (flags.wasAborted || flags.signalAborted) return "abort";
	if (flags.historyRestart) return "history-restart";
	if (flags.streamIdleTimedOut) return "stream-idle-timeout";
	return "query-end";
}

/** The error a stranded handler resolves with: its call never reached Pi and
 *  the forward paths have marked it dead, so no result can ever arrive and the
 *  call is guaranteed not to have executed on the Pi side. */
export function strandedToolCallResult(): McpResult {
	return {
		content: [{ type: "text", text: "Claude bridge: this tool call was never forwarded to Pi before its turn ended, so it did not execute and no result can arrive. Re-run the tool." }],
		isError: true,
	};
}

export interface TurnToolCallRecord {
	id: string;
	toolName: string;
	arguments: Record<string, unknown>;
}

export interface ClaimedToolCall {
	toolCallId?: string;
	match: "tool-use-id" | "tool-args" | "tool-name" | "none";
	ambiguous: boolean;
	available: number;
	/** True when the claim went through the sole-same-name fallback even though
	 *  the recorded call had (different) arguments. Recorded args come from the
	 *  raw streamed input while the handler receives the MCP server's
	 *  schema-validated copy, so a benign divergence (stripped unknown key,
	 *  applied default) must not strand the call — but it is worth a diagnostic. */
	argsMismatch?: boolean;
	/** Claimed by tool_use id before the stream recorded the call, so the claim
	 *  recorded it. */
	recordedAhead?: boolean;
}

/** How a tools/call tagged with a tool_use id relates to that id; see
 *  ToolCallLedger.claimToolUseId. */
export type ToolUseIdClaim =
	| { outcome: "claimed"; claim: ClaimedToolCall }
	| { outcome: "waiting" | "dead" | "answered" | "withdrawn" }
	| { outcome: "other-tool"; recordedName: string };

export interface ToolResultProgress {
	expectedIds: string[];
	deliveredIds: string[];
	resolvedIds: string[];
	waitingIds: string[];
	queuedIds: string[];
	unmatchedResultIds: string[];
	missingDeliveredIds: string[];
	unresolvedIds: string[];
	toolNames: Array<{ name: string; count: number }>;
	expectedCount: number;
	deliveredCount: number;
	resolvedCount: number;
	waitingCount: number;
	queuedCount: number;
	unmatchedResultCount: number;
}

function normalizeForCompare(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(normalizeForCompare);
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value as Record<string, unknown>).sort()) {
			const child = (value as Record<string, unknown>)[key];
			if (child !== undefined) out[key] = normalizeForCompare(child);
		}
		return out;
	}
	return value;
}

function sameArgs(left: unknown, right: unknown): boolean {
	return JSON.stringify(normalizeForCompare(left ?? {})) === JSON.stringify(normalizeForCompare(right ?? {}));
}

function hasRecordedArgs(args: Record<string, unknown> | undefined): boolean {
	return Object.keys(args ?? {}).length > 0;
}

export class ToolCallLedger {
	// Query-scoped: cleared by resetQuery.

	/** MCP handlers waiting for Pi's result, by tool-call id. */
	readonly waiting = new Map<string, PendingToolCall>();
	/** Pi results whose handler has not fired yet. */
	readonly queued = new Map<string, McpResult>();
	/** Results a message-boundary reap moved OUT of `queued` so they stop
	 *  poisoning mismatch reports, kept CONSUMABLE for a handler that fires later:
	 *  Pi delivers a turn's results in one callback while the SDK staggers handler
	 *  invocations past the next message boundary, so a boundary never proves that
	 *  no consumer will come. Bounded by the query's tool-call count. */
	readonly parked = new Map<string, McpResult>();
	/** Every tool-call id this query has handed to Pi inside an ENDED turn
	 *  (endToolUseTurn stamps them). A forwarded id is one Pi will execute and
	 *  answer; it must never be emitted again (a lagging stream replays the same
	 *  tool_use into the NEXT turn, and per-message turnBlocks dedup cannot see
	 *  across turns), and a handler waiting on it must be left waiting at the
	 *  stranded-handler drains. */
	readonly forwarded = new Set<string>();
	/** Ids whose handler was failed or whose call was dropped before Pi got it.
	 *  The model has been told these calls failed, or never sees them; forwarding
	 *  one later would execute it behind the model's back, so every forward path
	 *  skips them. */
	readonly dead = new Set<string>();
	/** Ids whose MCP invocation has arrived or can no longer arrive: the handler
	 *  ran, the SDK answered the call without it (input validation), or Claude
	 *  Code reported a result for it. A forwarded call missing here can still be
	 *  invoked late, and the SDK validates that invocation against the schema its
	 *  tool is registered with at that moment (see served-tools.ts). */
	readonly settled = new Set<string>();
	/** Calls Claude Code answered on its own while their handler was still
	 *  waiting on Pi (a CC-side limit gave up on them). Pi is still running the
	 *  tool; its result can no longer reach Claude. Kept past query end, so a
	 *  result that arrives as an orphan is still recognised. */
	readonly abandoned = new Map<string, { toolName: string; reason: string }>();
	/** Ids claimed by a tools/call tagged with them. The handler can run before
	 *  the stream records its tool_use, and a message boundary must not drop that
	 *  ownership (name/args claims skip these ids). */
	private readonly tagged = new Set<string>();
	/** Tagged ids whose handler recorded the call before the stream did, in
	 *  arrival order, plus waiting ones whose partial block a stream retry
	 *  discarded: the grace finalizer forwards those still waiting. */
	readonly early = new Set<string>();
	/** id → the answer its invoked handler will return, from its claim until
	 *  it returns. A re-list can hold a result after its handler left `waiting`,
	 *  so a duplicate tools/call joins this instead. */
	readonly answering = new Map<string, Promise<McpResult>>();
	/** Bumped at every provider callback for this query. Stamped onto handlers at
	 *  registration so the stranded-handler drain can tell "registered before this
	 *  callback, provably settled" from "racing this callback's own stream". */
	generation = 0;

	// Never cleared: a result stranded in `queued` outlives the message that
	// named it, and a late handler must still exact-match its own call. Ids are
	// unique, so a reused context only accumulates.

	/** id → Pi tool name for every call this context recorded, so a teardown
	 *  report can name a queued straggler from an earlier child message. */
	private readonly names = new Map<string, string>();
	/** id → last-known arguments, so a late handler firing after the per-message
	 *  records reset can still exact-match ITS OWN parked result — without them
	 *  the only fallback is sole-same-name, which can hand it a LIVE sibling's id. */
	private readonly args = new Map<string, Record<string, unknown>>();

	// Per child message: cleared by resetMessage.

	turnIds: string[] = [];
	turnCalls: TurnToolCallRecord[] = [];
	private readonly claimed = new Set<string>();
	private readonly delivered = new Set<string>();
	private readonly resolved = new Set<string>();
	private readonly unmatched = new Set<string>();
	mismatchReported = false;

	/** Clear everything a previous query on this context left behind. */
	resetQuery(): void {
		this.waiting.clear();
		this.queued.clear();
		this.parked.clear();
		this.forwarded.clear();
		this.dead.clear();
		this.abandoned.clear();
		this.settled.clear();
		this.tagged.clear();
		this.early.clear();
		this.answering.clear();
		this.generation = 0;
	}

	/** A new child message: its calls are recorded afresh. Waiting handlers,
	 *  queued and parked results, and forwarded ids carry over. */
	resetMessage(): void {
		this.turnIds = [];
		this.turnCalls = [];
		this.claimed.clear();
		this.delivered.clear();
		this.resolved.clear();
		this.unmatched.clear();
		this.mismatchReported = false;
	}

	/** Why `id` may not be handed to Pi again, or undefined when it may. */
	notForwardable(id: string): "forwarded" | "dead" | undefined {
		if (this.forwarded.has(id)) return "forwarded";
		if (this.dead.has(id)) return "dead";
		return undefined;
	}

	/** Whether `id` answers a call this query recorded or handed to Pi. A
	 *  forwarded id is always legitimate even after the per-message records
	 *  reset — Pi only answers calls it was handed (steer-split results land
	 *  here after a boundary wiped the turn records). */
	knows(id: string | undefined): id is string {
		return Boolean(id) && (this.hasRecorded(id) || this.forwarded.has(id!));
	}

	record(id: string | undefined, toolName: string, args: Record<string, unknown> = {}): void {
		if (!id) return;
		this.names.set(id, toolName);
		this.args.set(id, args);
		if (!this.turnIds.includes(id)) this.turnIds.push(id);
		const existing = this.turnCalls.find((call) => call.id === id);
		if (existing) {
			existing.toolName = toolName;
			existing.arguments = args;
			return;
		}
		this.turnCalls.push({ id, toolName, arguments: args });
	}

	updateArgs(id: string | undefined, args: Record<string, unknown>): void {
		if (!id) return;
		this.args.set(id, args);
		const existing = this.turnCalls.find((call) => call.id === id);
		if (existing) existing.arguments = args;
	}

	hasRecorded(id: string | undefined): boolean {
		return Boolean(id && (this.turnIds.includes(id) || this.turnCalls.some((call) => call.id === id)));
	}

	/** Drop the per-message records of calls that will never be dispatched
	 *  (a discarded abandoned attempt's): nothing may claim them, and a
	 *  mismatch report must not expect a result for them. */
	forget(ids: Iterable<string>): void {
		const forget = new Set(ids);
		if (forget.size === 0) return;
		this.turnIds = this.turnIds.filter((id) => !forget.has(id));
		this.turnCalls = this.turnCalls.filter((call) => !forget.has(call.id));
	}

	/** Claims a tools/call that carries no tool_use id, by name and arguments.
	 *  Never takes an id a tagged call owns. */
	claim(toolName: string, args: Record<string, unknown> = {}): ClaimedToolCall {
		const unclaimed = this.turnCalls.filter((call) => this.claimableByMatch(call.id));
		const byName = unclaimed.filter((call) => call.toolName === toolName);
		const exact = byName.filter((call) => sameArgs(call.arguments, args));
		// Ids whose RESULT already sits queued or parked. A handler can fire after
		// the message boundary wiped the per-message records — by then Pi has
		// executed its call and only these query-scoped stores still know it
		// (dropping them at the boundary would make such a handler error out
		// and the model re-run an already-executed side-effectful call). An
		// exact-args match here outranks the live sole-same-name fallback below,
		// so a late handler can never steal a live sibling's id while its own
		// result waits; without an exact match it is only a last resort.
		const resultBacked = [...new Set([...this.queued.keys(), ...this.parked.keys()])]
			.filter((id) => this.claimableByMatch(id) && this.names.get(id) === toolName);
		const backedExact = resultBacked.filter((id) => sameArgs(this.args.get(id), args));
		const claimBacked = (id: string, viaExact: boolean): ClaimedToolCall => {
			this.claimed.add(id);
			return {
				toolCallId: id,
				match: viaExact ? "tool-args" : "tool-name",
				ambiguous: viaExact && backedExact.length > 1,
				available: unclaimed.length,
				...(!viaExact && hasRecordedArgs(this.args.get(id)) ? { argsMismatch: true } : {}),
			};
		};
		let chosen: TurnToolCallRecord | undefined;
		let match: ClaimedToolCall["match"] = "none";
		let ambiguous = false;

		let argsMismatch = false;
		if (exact.length > 0) {
			chosen = exact[0];
			match = "tool-args";
			ambiguous = exact.length > 1;
		} else if (backedExact.length > 0) {
			return claimBacked(backedExact[0], true);
		} else if (byName.length === 1) {
			// A single unclaimed call of this tool type is the only call this
			// handler can possibly belong to, so claim it even when the recorded
			// arguments differ. Two known benign sources of divergence:
			//   - the SDK can invoke the handler after content_block_start but
			//     before input_json_delta/content_block_stop finalizes arguments,
			//     so the record still holds a partial parse;
			//   - the handler receives the MCP server's schema-VALIDATED copy of
			//     the input (zod may strip unknown keys or apply defaults) while
			//     the record holds the raw streamed input.
			// Refusing here strands the call outright: the handler errors into
			// the child while pi's real result sits queued forever. A same-type
			// sole-candidate claim is strictly safer than that. With
			// SEVERAL same-name candidates and no exact match we still refuse —
			// cross-pairing two live calls is the one outcome worse than failing.
			chosen = byName[0];
			match = "tool-name";
			argsMismatch = hasRecordedArgs(byName[0].arguments);
		}

		// Last resort: nothing live matched and no exact result-backed pairing —
		// a sole result-backed same-name id is still this handler's only possible
		// owner, same reasoning as the live sole-candidate fallback above.
		if (!chosen && resultBacked.length === 1) return claimBacked(resultBacked[0], false);

		if (!chosen) return { match: "none", ambiguous: false, available: unclaimed.length };
		this.claimed.add(chosen.id);
		return { toolCallId: chosen.id, match, ambiguous, available: unclaimed.length, ...(argsMismatch ? { argsMismatch } : {}) };
	}

	private claimableByMatch(id: string): boolean {
		return !this.claimed.has(id) && !this.tagged.has(id);
	}

	/** Claims the id Claude Code tagged a tools/call with. A tagged call only
	 *  ever touches its own id; any outcome but "claimed" is answered without
	 *  claiming anything. The handler can run before the stream records its
	 *  tool_use, so an unknown id of a served tool is recorded here, and the
	 *  stream's record of it merges in. `served` says whether the query still
	 *  serves `toolName`. */
	claimToolUseId(id: string, toolName: string, args: Record<string, unknown>, served: boolean): ToolUseIdClaim {
		if (this.answering.has(id)) return { outcome: "waiting" };
		if (this.dead.has(id)) return { outcome: "dead" };
		// The handler settles its id as it claims it; Claude Code's own answer
		// and a finished Claude Code process settle it too.
		if (this.settled.has(id)) return { outcome: "answered" };
		const recordedName = this.names.get(id);
		if (recordedName !== undefined && recordedName !== toolName) return { outcome: "other-tool", recordedName };
		const recordedAhead = recordedName === undefined;
		if (recordedAhead) {
			if (!served) return { outcome: "withdrawn" };
			this.record(id, toolName, args);
			this.early.add(id);
		}
		const available = this.turnCalls.filter((call) => this.claimableByMatch(call.id)).length;
		this.claimed.add(id);
		this.tagged.add(id);
		return { outcome: "claimed", claim: { toolCallId: id, match: "tool-use-id", ambiguous: false, available, ...(recordedAhead ? { recordedAhead } : {}) } };
	}

	/** Registers the handler for `id` as waiting for Pi's result, stamped with
	 *  the current callback generation. */
	wait(id: string, call: Omit<PendingToolCall, "generation">): void {
		this.waiting.set(id, { ...call, generation: this.generation });
	}

	/** Records `answer` as what `id`'s handler returns until it settles. */
	trackAnswer(id: string, answer: Promise<McpResult>): Promise<McpResult> {
		this.answering.set(id, answer);
		const returned = (): void => {
			if (this.answering.get(id) === answer) this.answering.delete(id);
		};
		answer.then(returned, returned);
		return answer;
	}

	/** Consume a result waiting for `id`, checking the live queue first and the
	 *  parked store second. Late handlers land here: Pi delivers every result
	 *  of a turn in one callback, while the SDK staggers handler invocations, so a
	 *  handler can fire after a message boundary already parked its result. */
	takeResult(id: string): McpResult | undefined {
		const queued = this.queued.get(id);
		if (queued !== undefined) {
			this.queued.delete(id);
			return queued;
		}
		const parked = this.parked.get(id);
		if (parked !== undefined) {
			this.parked.delete(id);
			return parked;
		}
		return undefined;
	}

	/**
	 * Move results still in `queued` to `parked` and report what moved.
	 *
	 * Called at a child MESSAGE boundary (message_start / the no-stream-events
	 * assistant fallback). Left queued, each entry poisons every later mismatch
	 * report for the whole query (queued>0 with 0/0 counters and no tool names)
	 * and forces a session rebuild per turn. But the boundary does NOT prove the
	 * handler gave up — the SDK staggers handler invocations, and handlers in a
	 * parallel batch routinely fire after it. So the reap parks instead of
	 * dropping: reports stay clean, and a late handler still gets its real
	 * result through takeResult.
	 */
	parkQueued(): Array<{ id: string; toolName: string }> {
		if (this.queued.size === 0) return [];
		const stale = [...this.queued.entries()].map(([id, result]) => {
			this.parked.set(id, result);
			return { id, toolName: this.names.get(id) ?? "unknown" };
		});
		this.queued.clear();
		return stale;
	}

	/** Tagged calls whose handler ran before the stream recorded them and that
	 *  still wait for Pi: neither forwarded nor dead. */
	waitingEarlyCalls(): Array<[string, PendingToolCall]> {
		return [...this.early].flatMap((id): Array<[string, PendingToolCall]> => {
			const waiting = this.waiting.get(id);
			return waiting && this.notForwardable(id) === undefined ? [[id, waiting]] : [];
		});
	}

	/** Whether `toolName` has a forwarded call whose MCP invocation has not arrived. */
	awaitsInvocation(toolName: string): boolean {
		for (const id of this.forwarded) {
			if (this.settled.has(id) || this.dead.has(id)) continue;
			if (this.names.get(id) === toolName) return true;
		}
		return false;
	}

	/** Resolves every waiting handler with an error result naming `cause`, and
	 *  returns how many were drained. A drain at "abort" or "history-restart" is
	 *  expected cleanup: an abort answers calls the user cancelled, and a restart
	 *  on Pi's replaced history (restartOnReplacedHistory) re-imports Pi's
	 *  history, tool results included, into a rotated session, so the drained
	 *  answer reaches only the discarded child. A drain at any other cause gives
	 *  Claude an error for a call that did not complete. */
	drain(cause: ToolCallDrainCause): number {
		const drained = this.waiting.size;
		if (drained === 0) return 0;
		const result = interruptedToolCallResult(cause);
		if (cause !== "abort" && cause !== "history-restart") noteAnomaly("tool_calls_interrupted");
		for (const pending of this.waiting.values()) pending.resolve(result);
		this.waiting.clear();
		return drained;
	}

	/** Resolves every waiting handler with `result` after a failure stopped the
	 *  turn. The model is told these calls were stopped, so an unforwarded one
	 *  becomes dead: a later replay must never dispatch it behind that
	 *  message's back. */
	failWaiting(result: McpResult): void {
		for (const [id, pending] of this.waiting) {
			if (!this.forwarded.has(id)) this.dead.add(id);
			pending.resolve(result);
		}
		this.waiting.clear();
	}

	/** Fail ONE waiting handler whose call never reached Pi. No-op when the id was
	 *  forwarded (Pi owes it a result — steer-split deliveries arrive turns later)
	 *  or nothing is waiting. Marks the id dead so a lagging stream replay can
	 *  never forward it AFTER the model was told it failed — that late forward
	 *  would execute the call a second time behind the model's back.
	 *  Returns true when a handler was failed. */
	failStranded(id: string): boolean {
		if (this.forwarded.has(id)) return false;
		const pending = this.waiting.get(id);
		if (!pending) return false;
		this.waiting.delete(id);
		this.dead.add(id);
		diagDump("tool_handler_stranded", { toolCallId: id, toolName: pending.toolName, site: "finalize-no-stream" });
		noteAnomaly("tool_handler_stranded");
		pending.resolve(strandedToolCallResult());
		return true;
	}

	/** Fail every waiting handler that provably can never be answered: registered
	 *  before the CURRENT provider callback (older `generation`) with an id Pi was
	 *  never told about. Runs at the delivery site, where a fresh callback proves
	 *  the previous turn is settled. Handlers whose id WAS forwarded stay waiting —
	 *  Pi may deliver their result in a later callback (steer-split batches).
	 *  Handlers from the current generation stay untouched: their turn is still
	 *  streaming and the forward may simply not have happened yet. Failed ids are
	 *  marked dead exactly like failStranded. */
	drainStranded(): Array<{ id: string; toolName: string }> {
		const stranded: Array<{ id: string; toolName: string }> = [];
		for (const [id, pending] of this.waiting) {
			if (pending.generation >= this.generation) continue;
			if (this.forwarded.has(id)) continue;
			stranded.push({ id, toolName: pending.toolName });
		}
		if (stranded.length === 0) return stranded;
		diagDump("tool_handlers_stranded", { count: stranded.length, stranded });
		noteAnomaly("tool_handlers_stranded");
		for (const { id } of stranded) {
			const pending = this.waiting.get(id)!;
			this.waiting.delete(id);
			this.dead.add(id);
			pending.resolve(strandedToolCallResult());
		}
		return stranded;
	}

	markDelivered(id: string | undefined): void {
		if (id) this.delivered.add(id);
	}

	markResolved(id: string | undefined): void {
		if (id) this.resolved.add(id);
	}

	markUnmatched(id: string | undefined): void {
		if (id) this.unmatched.add(id);
	}

	progress(): ToolResultProgress {
		const expectedIds = [...new Set([...this.turnCalls.map((call) => call.id), ...this.turnIds])];
		const deliveredIds = [...this.delivered];
		const resolvedIds = [...this.resolved];
		const waitingIds = [...this.waiting.keys()];
		const queuedIds = [...this.queued.keys()];
		const unmatchedResultIds = [...this.unmatched];
		const missingDeliveredIds = expectedIds.filter((id) => !this.delivered.has(id));
		const unresolvedIds = expectedIds.filter((id) => !this.resolved.has(id));
		const affectedIds = new Set([...missingDeliveredIds, ...unresolvedIds, ...waitingIds, ...queuedIds, ...unmatchedResultIds]);
		const counts = new Map<string, number>();
		if (affectedIds.size > 0) {
			// Name the affected ids from the query-scoped map, not just this
			// message's records: a queued straggler from a prior child message is
			// exactly the case a mismatch report exists for, and this message's
			// turnCalls does not know it.
			for (const id of affectedIds) {
				const name = this.names.get(id)
					?? this.turnCalls.find((call) => call.id === id)?.toolName
					?? "unknown";
				counts.set(name, (counts.get(name) ?? 0) + 1);
			}
		} else {
			for (const call of this.turnCalls) {
				counts.set(call.toolName, (counts.get(call.toolName) ?? 0) + 1);
			}
		}
		return {
			expectedIds,
			deliveredIds,
			resolvedIds,
			waitingIds,
			queuedIds,
			unmatchedResultIds,
			missingDeliveredIds,
			unresolvedIds,
			toolNames: [...counts.entries()]
				.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
				.map(([name, count]) => ({ name, count })),
			expectedCount: expectedIds.length,
			deliveredCount: deliveredIds.length,
			resolvedCount: resolvedIds.length,
			waitingCount: waitingIds.length,
			queuedCount: queuedIds.length,
			unmatchedResultCount: unmatchedResultIds.length,
		};
	}
}
