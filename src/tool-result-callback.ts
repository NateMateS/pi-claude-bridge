// Provider requests that deliver tool results: Pi appends the results to the
// context and calls the provider again. A running query takes them
// (deliverToolResults); with no query left, they are answered here
// (answerOrphanedResults) or, after a failed reply, continue the turn in a
// fresh query (takeFailedReplyRetry).

import type { AssistantMessage, AssistantMessageEventStream, Context, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ContentBlockParam } from "@anthropic-ai/sdk/resources";
import { lastConversationIndex } from "./convert.ts";
import { HISTORY_REPLACED_PROMPT, extractUserPrompt, extractUserPromptBlocks } from "./user-prompt.ts";
import { extractAllToolResults as _extractAllToolResults, type McpResult } from "./extract-tool-results.ts";
import { ctx, type DeferredUserMessage, type QueryContext, type QueryRestartRequest } from "./query-state.ts";
import { deliverSteerBeforeResults, resolveToolResults } from "./tool-result-delivery.ts";
import { abortSdkQuery } from "./query-teardown.ts";
import { contentShape, debug, diagDump } from "./debug.ts";
import { noteAnomaly } from "./agent-notice.ts";
import { appendIntegrityEntry, getSharedSession, markSessionForRebuild, reportToolResultMismatch, setSharedSession } from "./bridge-state.ts";
import { UNVERIFIED_HISTORY_DIGEST, deliveredSuffix, historyDigest } from "./history-digest.ts";
import { activeStreamIdleWatchdogs } from "./stream-idle-watchdog.ts";
import { syncServedTools } from "./mcp-tool-handlers.ts";
import type { UserMessageLedger, ClassifyOptions } from "./user-message-ledger.ts";
import { currentRequestLaneId } from "./request-lane.ts";
import { piSessionCwd } from "./pi-sessions.ts";
import { attachRequestTiming } from "./request-timing.ts";

/** This turn's tool results from the context, with per-turn debug logging. */
export function extractAllToolResults(context: Context): McpResult[] {
	const { results, stopIdx } = _extractAllToolResults(context.messages as unknown as Array<{ role: string; [key: string]: unknown }>);
	debug(`extractAllToolResults: ${results.length} results from ${context.messages.length} msgs, stopped at index ${stopIdx}`);
	debug(`extractAllToolResults: all msg roles:`, context.messages.map((m, i) => `[${i}]${m.role}`).join(" "));
	for (let r = 0; r < results.length; r++) {
		debug(`extractAllToolResults: result[${r}] id=${results[r].toolCallId}${results[r].isError ? " ERROR" : ""} content: ${contentShape(results[r].content)}`);
	}
	return results;
}

export function resultIdsOf(results: McpResult[]): Set<string> {
	return new Set(results.flatMap((result) => typeof result.toolCallId === "string" ? [result.toolCallId] : []));
}

export interface DeferredUserReplayPlan {
	// Index of the first fresh user message (=== messages.length when there is
	// none). A caller that cannot capture the plan holds its cursor here.
	runStart: number;
	userMessageCount: number;
	// Every fresh user message combined into one replay prompt, in order, or
	// null when there is nothing usable to replay (no fresh users, or all-empty
	// text with no image blocks).
	prompt: string | null;
	// Present when the run carries image blocks or a message whose text comes
	// in pieces (user-prompt.ts extractUserPromptBlocks) — the replay must send
	// these (via wrapPromptStream) or the images are silently lost.
	blocks: ContentBlockParam[] | null;
	// Indexes of the fresh user messages the prompt/blocks were built from.
	freshIndexes: number[];
	// Indexes of user messages whose identity the ledger could not settle; the
	// caller hands them to a rebuild instead of replaying or skipping them.
	unresolvedIndexes: number[];
	// The last message the query already knew (-1: none, or no ledger).
	anchorIndex: number;
	// Owned user messages this context no longer carries (0 without a ledger).
	missingOwned: number;
}

/** Plan replay of user messages pi injected mid-query (steer drain, followUp).
 *  Captures EVERY new user message, wherever it sits, not just a trailing run:
 *  a user followed by a system message or another tool result was skipped
 *  while the cursor advanced past it, so Claude never saw it. `owned` is the
 *  query's ledger (its starting history plus what earlier callbacks queued).
 *  Ownership is by identity: an extension's context transform can drop,
 *  insert or rewrite messages, so an index into the starting context
 *  acknowledges nothing — a position floor lost a steer behind a pruned
 *  history and replayed the prompt behind a grown one. Newness also uses the
 *  ANCHOR, the last message the query already knew (an owned user, or
 *  whatever `options.isKnown` accepts): an old message rewritten under new
 *  content and a new timestamp matches no identity. An unknown message after
 *  the anchor is new. One before it is new only while every owned message is
 *  still present; with one missing it may be that message rewritten, and a
 *  rebuild owns it (never replayed, never silently dropped). Without any
 *  ledger every user message is fresh. `historyReplaced` (Pi compacted or
 *  navigated while the query ran and the restart was declined) and a context
 *  with no anchor send every unowned message to a rebuild. */
export function planDeferredUserReplay(messages: Context["messages"], owned?: UserMessageLedger, options: ClassifyOptions = {}): DeferredUserReplayPlan {
	const { fresh, unresolved, anchor, missingOwned } = owned
		? owned.classify(messages, options)
		: { fresh: messages.flatMap((message, index) => message?.role === "user" ? [index] : []), unresolved: [], anchor: -1, missingOwned: 0 };
	const users = fresh.map((index) => messages[index]);
	const runStart = fresh[0] ?? messages.length;
	const prompt = users.length > 0 ? extractUserPrompt(users) : null;
	const blocks = users.length > 0 ? extractUserPromptBlocks(users) : null;
	return {
		runStart,
		userMessageCount: users.length,
		prompt: prompt?.trim() ? prompt : null,
		blocks,
		freshIndexes: fresh,
		unresolvedIndexes: unresolved,
		anchorIndex: anchor,
		missingOwned,
	};
}

export function restartContext(context: Context): Context {
	return {
		...context,
		messages: [...context.messages, { role: "user", content: HISTORY_REPLACED_PROMPT, timestamp: Date.now() }],
	};
}

/** Pi's compaction or tree navigation invalidates the running Claude query's
 *  history. A restart rotates the session id because the killed child may
 *  still be writing its previous transcript. */
export function onPiHistoryReplaced(event: "session_compact" | "session_tree"): void {
	const queryCtx = ctx();
	const running = queryCtx.activeQuery !== null;
	const restarts = running && !queryCtx.detachedFromSharedSession;
	if (running) {
		if (restarts) queryCtx.piHistoryReplaced = true;
		reportToolResultMismatch(queryCtx, event, piSessionCwd(currentRequestLaneId()), { expectedInterruption: restarts });
	} else {
		queryCtx.historyReplacedAfterQuery = true;
		if (queryCtx.undeliveredFailure) {
			// The tool-result callback it was held for answers a history Pi has
			// just replaced; the conversation's next request starts afresh.
			debug(`${event}: dropping a terminal failure held for a tool-result callback`);
			queryCtx.undeliveredFailure = null;
		}
	}
	debug(event + ": marking Claude session for rebuild");
	markSessionForRebuild({ reason: "history-replaced", forceRotate: restarts });
}

/** Restart the query of `queryCtx` on the history of `request` after Pi
 *  replaced its history. A child-side call is absent from Pi's transcript, so
 *  a query that made one must finish on its own history and the next turn
 *  must rebuild: returns false then. */
function restartOnReplacedHistory(queryCtx: QueryContext, request: QueryRestartRequest): boolean {
	if (queryCtx.connectorCallAudit.size > 0 || queryCtx.foreignMcpCalls.size > 0) {
		if (!queryCtx.reportedHistoryRestartDecline) {
			queryCtx.reportedHistoryRestartDecline = true;
			const names = [...new Set([
				...Array.from(queryCtx.connectorCallAudit.values(), (call) => call.name),
				...queryCtx.foreignMcpCalls.values(),
			])];
			debug("provider: history restart declined after child-side calls", names.join(", "));
			appendIntegrityEntry("history_restart_declined", { reason: "child-executed calls absent from Pi history", names });
		}
		return false;
	}
	queryCtx.piHistoryReplaced = false;
	queryCtx.restartRequest = request;
	queryCtx.currentPiStream = null;
	debug("provider: restarting query on replaced history", request.context.messages.length);
	abortSdkQuery(queryCtx.activeQuery!);
	return true;
}

/** The tool results messages[0, through) adds beyond this query context's
 *  claim when it is EXACTLY history Claude holds, else undefined. The claim
 *  (latestCursor/latestCursorDigest: the starting context, then each accepted
 *  callback) must be unchanged, and the suffix after it must be precisely what
 *  the bridge put into Claude's history since (deliveredSuffix). No claim at
 *  all vouches for nothing. */
function verifiedHeldSuffix(
	queryCtx: QueryContext,
	messages: Context["messages"],
	through: number,
	opts: { resultReceived: (id: string) => boolean; acceptedUserIndexes: ReadonlySet<number> },
): Set<string> | undefined {
	const claim = queryCtx.latestCursorDigest;
	if (claim === undefined || claim !== historyDigest(messages.slice(0, queryCtx.latestCursor))) return undefined;
	return deliveredSuffix(messages, queryCtx.latestCursor, through, {
		assistants: queryCtx.deliveredAssistants,
		claimedAssistants: queryCtx.claimedAssistants,
		claimedResultIds: queryCtx.claimedResultIds,
	}, opts);
}

/** A tool-result callback while this lane's query runs: release the results
 *  to the MCP handlers waiting for them, deliver any user input Pi added
 *  alongside (live before the results, or as a continuation), and advance
 *  the record's cursor over what Claude now holds. */
export function deliverToolResults(queryCtx: QueryContext, request: QueryRestartRequest, cwd: string): AssistantMessageEventStream {
	const { model, context, options, stream, timing } = request;
	if (timing) {
		timing.kind = "tool-result";
		attachRequestTiming(queryCtx, timing);
	}
	if (queryCtx.piHistoryReplaced && restartOnReplacedHistory(queryCtx, request)) return stream;
	queryCtx.currentPiStream = stream;
	queryCtx.resetTurnState(model);
	// Pi hands every provider call of one agent run the same signal, but
	// this query may have started in an earlier run (a terminate:true tool
	// batch ended it, then agent.continue() began this one): Esc here
	// aborts only this call's signal, so it must cancel the query too.
	queryCtx.listenForAbort(options?.signal);
	if (options?.signal?.aborted) {
		// Cancelled on entry: the query's abort path ends this stream.
		debug("provider: tool-result callback arrived already cancelled; aborting the query");
		return stream;
	}
	// A fresh callback separates handlers registered for settled turns from
	// ones racing this callback's own stream — the stranded drain below only
	// ever touches the former.
	queryCtx.calls.generation += 1;
	activeStreamIdleWatchdogs.get(queryCtx)?.refresh();
	const allResults = extractAllToolResults(context);
	debug(`provider: tool results, ${allResults.length} results, ${queryCtx.calls.waiting.size} waiting handlers, ctx.msgs=${context.messages.length}`);
	queryCtx.callbackResultIds = resultIdsOf(allResults);
	syncServedTools(queryCtx, context);
	const toolsSettling = queryCtx.servedToolsSettling;
	// Results THIS callback delivers: new input, never an anchor for the
	// user-message split below. Acknowledged once that split is done.
	const deliveredResultIds = allResults.flatMap((result) => queryCtx.calls.knows(result.toolCallId) ? [result.toolCallId] : []);
	// Pi rebuilds its system prompt before every call of a run, so a tool
	// that changes the active tools adds a system message after its results.
	// The running query keeps the prompt it started with, and the next
	// query's prompt run starts after this turn's reply, so this callback is
	// the one chance to tell Claude: the note rides on the last result
	// Claude still waits for, as Claude Code itself attaches reminders to
	// tool results. With no such result, a rebuild imports it.
	if (queryCtx.systemNotesFor) {
		const added = context.messages.filter((message) => message.role === "system" && !queryCtx.heldSystemMessages.has(JSON.stringify(message)));
		const notes = added.length > 0 ? queryCtx.systemNotesFor(context.messages) : undefined;
		const texts = added.flatMap((message) => notes?.get(message) ?? []);
		for (const message of added) queryCtx.heldSystemMessages.add(JSON.stringify(message));
		const carrier = allResults.filter((result) => deliveredResultIds.includes(result.toolCallId!) && !queryCtx.calls.abandoned.has(result.toolCallId!)).at(-1);
		if (texts.length > 0 && carrier) {
			// Without the empty-text placeholder a result with no output gets,
			// as native-fork.ts toolResultMatches rebuilds this form.
			carrier.content = [...carrier.content.filter((block) => block.type !== "text" || block.text !== ""), ...texts.map((text) => ({ type: "text" as const, text }))];
			debug(`provider: ${texts.length} system prompt change(s) sent as a note with tool result [${carrier.toolCallId}]`);
		} else if (texts.length > 0) {
			debug(`provider: ${texts.length} system prompt change(s) arrived with no result Claude waits for; the next turn rebuilds from Pi history`);
			diagDump("system_note_undelivered", { contextLength: context.messages.length, notes: texts.length, results: allResults.length });
			queryCtx.systemNoteUndelivered = true;
			if (!queryCtx.detachedFromSharedSession) markSessionForRebuild({ reason: "system-note-undelivered" });
		}
	}
	const releaseResults = (): void => resolveToolResults(queryCtx, allResults, toolsSettling, cwd);

	// Detect user messages (steer/followUp) that pi injected into context
	// during the active query. This happens when:
	//   - User sends a steer while a tool is executing; pi drains the steer
	//     queue at the turn boundary and appends it to context alongside the
	//     tool result, then calls the provider again.
	//   - A followUp is delivered between tool-result turns.
	// While Claude still waits on one of this callback's results, the input
	// is written to the running query before the results are released
	// (deliverSteerBeforeResults), so Claude's next response follows it.
	// Otherwise (a text-only turn, or only results Claude Code gave up on)
	// it is saved for replay as a continuation query after consumeQuery ends.
	// The cursor may only advance over messages actually accepted for
	// delivery: claiming Claude owns a user message that was never accepted
	// is permanent silent input loss ( — only the LAST of several trailing user
	// messages was captured while the cursor skipped them all). Every new
	// user message is examined, not only a trailing run: a user followed by a
	// system message or another tool result is just as unowned.
	let capturedThrough = context.messages.length;
	// "New" is decided by identity against this query's own ledger (its
	// starting history plus everything earlier callbacks accepted), never by
	// position: an extension's context transform may prune, insert or
	// rewrite messages between callbacks, so no index into an earlier context
	// is a delivery boundary. The ledger keeps the prompt and already-accepted
	// steers from being sent again (a second steer callback once re-queued
	// the first steer). It lives on this QueryContext, so it is correct for
	// detached foreign queries too.
	const ledger = queryCtx.ownedUserMessages;
	// Identity alone cannot tell a new message from an older one an
	// extension rewrote under new content AND a new timestamp (that replayed
	// history to Claude as a fresh instruction). Pi appends new input at the
	// end, so the split is anchored on the last message the query knew
	// before this callback: an owned user, an assistant message carrying a
	// tool call this query forwarded to Pi, or a tool result an earlier
	// callback delivered. This callback's own results are new, not anchors.
	const isKnown = (message: { role: string }): boolean => {
		if (message.role === "assistant") {
			const content = (message as AssistantMessage).content;
			return Array.isArray(content) && content.some((block) => block?.type === "toolCall" && queryCtx.calls.forwarded.has(block.id));
		}
		if (message.role === "toolResult") {
			const id = (message as { toolCallId?: unknown }).toolCallId;
			return typeof id === "string" && queryCtx.acknowledgedToolResultIds.has(id);
		}
		return false;
	};
	// piHistoryReplaced is still set here only when the restart above was
	// declined: the query finishes on its own history and the record it
	// persists already rebuilds.
	const replay = planDeferredUserReplay(context.messages, ledger, { historyReplaced: queryCtx.piHistoryReplaced, isKnown });
	// Image-only runs have no usable text but must still be delivered —
	// accept whenever EITHER form has content.
	const steer: DeferredUserMessage | null = replay.userMessageCount > 0 && (replay.prompt || replay.blocks)
		? { text: replay.prompt ?? "", blocks: replay.blocks ?? undefined }
		: null;
	// Live only for a call of this query Claude Code still waits on: the
	// result of a call it gave up on never reaches Claude, so nothing would
	// carry the steer into its next request.
	const runningQuery = queryCtx.activeQuery!;
	let deliverLive = steer !== null && deliveredResultIds.some((id) => !queryCtx.calls.abandoned.has(id));
	if (deliverLive && queryCtx.steeringWriteQuery === runningQuery) {
		// Claude produces no next tool call before the earlier write's results
		// are released, so this should not happen; never write concurrently.
		deliverLive = false;
		debug("provider: a steering write is still in flight; deferring this steer to a continuation");
		diagDump("steering_write_in_flight", { contextLength: context.messages.length, userMessageCount: replay.userMessageCount, resultCount: deliveredResultIds.length });
		noteAnomaly("steering_write_in_flight");
	}
	if (!deliverLive) releaseResults();
	// The users this callback accepts for delivery to Claude, live or as a
	// continuation.
	let acceptedUserIndexes: ReadonlySet<number> = new Set<number>();
	for (const id of deliveredResultIds) queryCtx.acknowledgedToolResultIds.add(id);
	if (replay.userMessageCount > 0) {
		if (steer) {
			if (!deliverLive) queryCtx.deferredUserMessages.push(steer);
			for (const index of replay.freshIndexes) ledger.own(context.messages[index]);
			acceptedUserIndexes = new Set(replay.freshIndexes);
			debug(`provider: ${deliverLive ? "sending" : "deferred"} ${replay.userMessageCount} user message(s) ${deliverLive ? "to the running query before its tool results" : "for replay after query"}: ${contentShape(replay.blocks ?? replay.prompt)}`);
		} else {
			// Not owned: a later callback plans these again together with
			// whatever arrives behind them.
			capturedThrough = replay.runStart;
			diagDump("deferred_user_replay_skipped", {
				contextLength: context.messages.length,
				runStart: replay.runStart,
				userMessageCount: replay.userMessageCount,
				messageRoles: context.messages.map((m, i) => `[${i}]${m.role}`).join(" "),
			});
			noteAnomaly("deferred_user_replay_skipped");
		}
	}
	if (replay.unresolvedIndexes.length > 0) {
		// Identity unknown: queueing could resend content Claude already has
		// (an extension rewrote an owned message, or replaced the history so
		// no anchor is left), skipping could lose input (an extension may
		// have moved a new message before a known one while an owned message
		// went missing). A rebuild re-imports Pi's history, so it owns them.
		// Owning them in the ledger reports each one once per query. An
		// extension that re-stamps rewritten history on every call therefore
		// costs one rebuild per prompt; the diag entry below records it.
		for (const index of replay.unresolvedIndexes) ledger.own(context.messages[index]);
		queryCtx.userInputNeedsRebuild = true;
		debug(`provider: ${replay.unresolvedIndexes.length} mid-query user message(s) could not be identified${replay.anchorIndex < 0 ? " (no known message left in the context)" : ` (anchor ${replay.anchorIndex}, ${replay.missingOwned} owned message(s) missing)`}; the next turn rebuilds from Pi history`);
		diagDump("user_message_identity_unresolved", {
			contextLength: context.messages.length,
			indexes: replay.unresolvedIndexes,
			anchor: replay.anchorIndex,
			missingOwned: replay.missingOwned,
			beforeAnchor: replay.unresolvedIndexes.filter((index) => index < replay.anchorIndex).length,
			messageRoles: context.messages.map((m, i) => `[${i}]${m.role}`).join(" "),
		});
		noteAnomaly("user_message_identity_unresolved");
		if (!queryCtx.detachedFromSharedSession) markSessionForRebuild({ reason: "user-unresolved" });
	}

	// Cursor may only ADVANCE, and only for a query that holds the record's
	// claim. The detached flag covers a foreign one-shot, whose GROWN
	// mid-query context could otherwise out-length the parent's cursor and
	// advance it past history Claude never saw; Math.max
	// remains the backstop for a legacy-record foreign context the
	// fingerprint guard could not classify.
	// Every cursor carries the digest of the history it covers, and that
	// digest may only describe what Claude holds. The new suffix must be
	// exactly what the bridge put into Claude's history since this query's
	// claim: every reply it delivered, in order, the results Claude
	// received for their calls, and the users this callback accepted. A
	// live steer counts like a queued continuation: Claude Code persists it
	// as a queued-command attachment rather than a user entry, and the
	// digest is a logical delivery ledger, not a transcript check. An
	// extension or a Pi context edit can rewrite, drop or add messages
	// without changing the length; this query then keeps its stale
	// transcript, but the record never blesses the Pi view: it gets
	// UNVERIFIED_HISTORY_DIGEST and a rebuild mark (history-digest.ts).
	const activeSession = getSharedSession();
	const holdsRecord = activeSession !== null && !queryCtx.detachedFromSharedSession;
	const heldResults = queryCtx.priorHistoryRewritten ? undefined : verifiedHeldSuffix(queryCtx, context.messages, capturedThrough, {
		resultReceived: (id) => queryCtx.acknowledgedToolResultIds.has(id),
		acceptedUserIndexes,
	});
	if (!heldResults && !queryCtx.priorHistoryRewritten) {
		queryCtx.priorHistoryRewritten = true;
		debug(`provider: callback context (length ${context.messages.length}) is not the history Claude holds; the next turn rebuilds from Pi history`);
	}
	const rewritten = queryCtx.priorHistoryRewritten;
	const capturedDigest = rewritten ? UNVERIFIED_HISTORY_DIGEST : historyDigest(context.messages.slice(0, capturedThrough));
	if (holdsRecord) {
		const cursor = Math.max(activeSession.cursor, capturedThrough);
		const { trailingAssistantDigest: _covered, ...claimed } = activeSession;
		setSharedSession({
			...claimed,
			cursor,
			historyDigest: rewritten || activeSession.needsRebuild
				? UNVERIFIED_HISTORY_DIGEST
				: cursor === capturedThrough ? capturedDigest : activeSession.historyDigest,
			...(rewritten ? { needsRebuild: true, rebuildReason: (claimed.needsRebuild && claimed.rebuildReason) || "history-rewritten" } : {}),
		});
	}
	if (capturedThrough >= queryCtx.latestCursor) {
		queryCtx.latestCursor = capturedThrough;
		queryCtx.latestCursorDigest = capturedDigest;
		if (heldResults) {
			queryCtx.claimedAssistants = queryCtx.deliveredAssistants.length;
			for (const id of heldResults) queryCtx.claimedResultIds.add(id);
		}
	}
	if (deliverLive) {
		deliverSteerBeforeResults(queryCtx, runningQuery, {
			steer: steer!,
			userMessageCount: replay.userMessageCount,
			resultCount: deliveredResultIds.length,
			release: releaseResults,
			signal: options?.signal,
			restartOnReplacedHistory: () => restartOnReplacedHistory(queryCtx, request),
		});
	}
	return stream;
}

/** Pi's auto-retry of a request a failure ended after this lane's query
 *  took its tool results (QueryContext.failedCallback): Pi dropped the
 *  failed message and sends the same history, ending in those results, and
 *  no query will answer them. The turn continues from them in a fresh
 *  query whose prompt is FAILED_REPLY_RETRY_PROMPT. The prompt is not a
 *  message of Pi's, so only the sync and the prompt see it: the cursor and
 *  digest that query writes cover Pi's history, and the next turn resumes
 *  warm. The held failed callback is taken whatever happens. */
export function takeFailedReplyRetry(queryCtx: QueryContext, context: Context, options: SimpleStreamOptions | undefined): boolean {
	const failedCallback = queryCtx.failedCallback;
	const trailingMessage = context.messages[lastConversationIndex(context.messages)];
	const trailingResultId = trailingMessage?.role === "toolResult" ? (trailingMessage as { toolCallId?: unknown }).toolCallId : undefined;
	if (trailingResultId !== undefined) queryCtx.failedCallback = null;
	const continues = failedCallback !== null && typeof trailingResultId === "string"
		&& failedCallback.toolCallIds.has(trailingResultId) && !options?.signal?.aborted;
	if (continues) debug(`provider: Pi is retrying a failed reply to tool result [${trailingResultId}]; continuing the turn from its results`);
	return continues;
}

/** A tool result with no query left to take it (e.g. the user aborted a tool
 *  call). Reports the failure that ended the query after this tool turn, if
 *  one did (never an abort); otherwise ends the turn so Pi waits for the next
 *  real user message. Pi 0.87.1 appends a steer after the results, so the
 *  callback of the same Pi run (its signal) that answers a call of the failed
 *  query is this callback even when it ends in a user message; a rebuild then
 *  owns the steer. A later run's new prompt of the same shape still starts
 *  fresh. Returns false, touching nothing, when the request is not such a
 *  callback. */
export function answerOrphanedResults(request: QueryRestartRequest, lastMsg: Context["messages"][number] | undefined, releaseEphemeralLane: () => void): boolean {
	const { model, context, options, stream, timing } = request;
	const heldForRun = ctx().undeliveredFailure;
	const steeredResultId = lastMsg?.role !== "toolResult" && heldForRun && options?.signal && !options.signal.aborted && heldForRun.runSignals.has(options.signal)
		? extractAllToolResults(context).map((result) => result.toolCallId).find((id) => id !== undefined && heldForRun.toolCallIds.has(id))
		: undefined;
	if (lastMsg?.role !== "toolResult" && steeredResultId === undefined) return false;
	if (timing) {
		timing.kind = "continuation";
		attachRequestTiming(ctx(), timing);
	}
	const resultId = steeredResultId ?? (lastMsg as { toolCallId: string }).toolCallId;
	// Taken whatever happens: only the callback that directly follows the
	// failed query may report it.
	const held = ctx().undeliveredFailure;
	ctx().undeliveredFailure = null;
	const lateFailure = held && !options?.signal?.aborted && held.toolCallIds.has(resultId) ? held : null;
	if (held && !lateFailure) debug(`provider: orphaned tool result does not report the held terminal failure (${options?.signal?.aborted ? "aborted" : "not a call of the failed query"})`);
	const abandoned = ctx().calls.abandoned.get(resultId);
	if (abandoned) {
		debug(`provider: orphaned tool result for ${abandoned.toolName} [${resultId}] that Claude Code gave up on (${abandoned.reason}); the query already ended, emitting ${lateFailure ? "its terminal failure" : "end_turn"}`);
		appendIntegrityEntry("late_tool_result_after_claude_gave_up", { id: resultId, toolName: abandoned.toolName, queryEnded: true });
	} else {
		debug(`provider: orphaned tool result${steeredResultId !== undefined ? " under a trailing user message" : ""}, emitting ${lateFailure ? `the query's terminal failure: ${lateFailure.errorMessage}` : "end_turn"}`);
	}
	// The detached flag deliberately survives query end: an orphaned result
	// from a foreign one-shot indexes ITS conversation, and writing that
	// length here would move (even shrink) the parent's cursor.
	const activeSession = getSharedSession();
	if (activeSession && !ctx().detachedFromSharedSession) {
		// No query delivers anything here: beyond the ended query's claim the
		// context may hold only its undelivered replies and results for calls
		// it made (verifiedHeldSuffix with no queued users). Anything else is
		// unverified. The end_turn reply Pi appends here carries no reply
		// digest, so a later REUSE past it rebuilds.
		const verified = !activeSession.needsRebuild && verifiedHeldSuffix(ctx(), context.messages, context.messages.length, {
			resultReceived: () => true,
			acceptedUserIndexes: new Set<number>(),
		}) !== undefined;
		const { trailingAssistantDigest: _covered, ...claimed } = activeSession;
		setSharedSession({
			...claimed,
			cursor: context.messages.length,
			historyDigest: verified ? historyDigest(context.messages) : UNVERIFIED_HISTORY_DIGEST,
			...(verified ? {} : { needsRebuild: true, rebuildReason: (claimed.needsRebuild && claimed.rebuildReason) || "orphan-unverified" }),
		});
	}
	const c = ctx();  // capture current context for the microtask
	// Reported here as this request's error: Pi's auto-retry of it sends
	// these results again, and that request continues the turn.
	if (lateFailure) c.failedCallback = { toolCallIds: resultIdsOf(extractAllToolResults(context)) };
	queueMicrotask(() => {
		c.resetTurnState(model);
		if (lateFailure) {
			// A fresh message: the delivered tool-use turn stays as it was.
			const error: AssistantMessage = { ...c.turnOutput!, ...lateFailure.fields, stopReason: "error", errorMessage: lateFailure.errorMessage };
			stream.push({ type: "error", reason: "error", error });
		} else {
			stream.push({ type: "done", reason: "stop", message: c.turnOutput });
		}
		stream.end();
		releaseEphemeralLane();
	});
	return true;
}
