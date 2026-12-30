// Background SDK-stream consumer + the failure/metadata capture that rides it.
// Extracted from index.ts (pure move): consumeQuery iterates one SDK query's
// generator and pushes events into the query's captured Pi stream.

import { type Model } from "@earendil-works/pi-ai";
import { type query, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { classifyClaudeFailure, type ClaudeFailureKind } from "./claude-failure.ts";
import { dropCallsClaudeCodeAnswered, endStreamForFailure, ensureTurnStarted, noteChildExecutedToolResults, noteSdkMessageUuid, processAssistantMessage, processStreamEvent, queryBlocks, retractMessages, updateTurnResponseModel } from "./assistant-stream.ts";
import { appendIntegrityEntry, getExtensionApi, safeNotify } from "./bridge-state.ts";
import { defaultLoginConfigDir, loginRetryDue, noteClaudeLogin } from "./claude-login.ts";
import { type Config } from "./config.ts";
import { debug, diagDump } from "./debug.ts";
import { noteAnomaly } from "./agent-notice.ts";
import { chosenAccount, type AccountRefusal } from "./chosen-account.ts";
import { modelDisplayName, unlistedModels } from "./models.ts";
import { coveredByUsageCredits, reportLimitReached, reportPlanWindows } from "./plan-usage.ts";
import { type QueryContext } from "./query-state.ts";
import { RATE_LIMIT_AUTO_RESUME_EVENT, RATE_LIMIT_TOKEN, claimRateLimitNotice, formatAllowedRateLimitWarning, formatResetTimestamp, isUsageLimitMessage, rateLimitResetFromInfo, rateLimitResetMs, rateLimitTypeFromInfo, uniqueNonEmptyLines } from "./rate-limit.ts";
import { abortSdkQuery, sdkQueryAbandoned } from "./query-teardown.ts";
import { activeStreamIdleWatchdogs } from "./stream-idle-watchdog.ts";
import { logClaudeCodeVersion } from "./versions.ts";

const ABANDONED: unique symbol = Symbol("sdk-query-abandoned");
const SETTLE_TIMED_OUT: unique symbol = Symbol("sdk-query-result-settle-timed-out");

// How long Claude Code may take to end its query after the result that ends
// its turn. The SDK documents that informational system messages may still
// follow a result, and a healthy child exits within milliseconds of it in
// single-prompt mode; a child still holding the iterator after 5 s is stuck
// shutting down, and the turn's outcome is already known. Well under the
// 90 s stream idle timeout, and as long as the settle grace an aborted child
// gets (query-teardown.ts).
const DEFAULT_RESULT_SETTLE_GRACE_MS = 5_000;
let resultSettleGraceMs = DEFAULT_RESULT_SETTLE_GRACE_MS;

/** Test seam: shorten the post-result settle grace. No argument restores the default. */
export function __testSetResultSettleGraceMs(ms?: number): void {
	resultSettleGraceMs = ms ?? DEFAULT_RESULT_SETTLE_GRACE_MS;
}

/** Silence an `api_retry` notice announces: the backoff before the retry,
 *  plus the retry's own wait for response headers after a no-response
 *  failure. Claude Code is legitimately quiet for that long. */
function announcedQuietMs(message: { type: string; subtype?: unknown; retry_delay_ms?: unknown; no_response?: { retry_wait_ms?: unknown } }): number {
	if (message.type !== "system" || message.subtype !== "api_retry") return 0;
	return (Number(message.retry_delay_ms) || 0) + (Number(message.no_response?.retry_wait_ms) || 0);
}

export function emitRateLimitEvent(payload: Record<string, unknown>): void {
	try {
		getExtensionApi()?.events?.emit?.(RATE_LIMIT_AUTO_RESUME_EVENT, payload);
	} catch {
		// Cross-extension broker is best-effort only.
	}
}

// The fastMode setting silently no-ops when Claude Code declines fast mode.
// Surface the typed fast_mode_disabled_reason (SDK 0.3.219+) once per distinct
// reason so an enabled-but-inert setting explains itself instead of looking
// broken. Module-level dedup: the same reason repeats on every init message.
let lastFastModeDisabledNoticeReason: string | null = null;

const FAST_MODE_DISABLED_REASON_TEXT: Record<string, string> = {
	disabled_by_env: "disabled by an environment variable",
	extra_usage_disabled: "extra usage is disabled for this account",
	free: "not available on the free plan",
	model_not_allowed: "not available for this model",
	network_error: "the eligibility check hit a network error",
	not_first_party: "not available for this account type",
	preference: "disabled by a Claude Code preference",
	sdk_opt_in_required: "the SDK opt-in is missing",
	unknown: "unavailable for an unknown reason",
};

function noteFastModeDisabledReason(message: unknown, bridgeConfig: Config): void {
	if (bridgeConfig.provider?.fastMode !== true) return;
	const reason = (message as { fast_mode_disabled_reason?: unknown }).fast_mode_disabled_reason;
	// "pending" means the CLI is still deciding — not a verdict worth announcing.
	if (typeof reason !== "string" || reason === "pending") return;
	if (reason === lastFastModeDisabledNoticeReason) return;
	lastFastModeDisabledNoticeReason = reason;
	const text = FAST_MODE_DISABLED_REASON_TEXT[reason] ?? `unavailable (${reason})`;
	safeNotify(`Pi Claude: fast mode is enabled in settings but Claude Code declined it — ${text}.`, "warning");
}

/** Background consumer: iterates the SDK generator, pushing events to currentPiStream.
 *  Runs until the query ends. Per turn, the SDK yields stream_events (deltas), then
 *  an assistant message (completed blocks). On tool_use, the stream is ended by
 *  whichever path handles it first (processStreamEvent or processAssistantMessage),
 *  and the MCP handler blocks the generator until pi delivers the tool result. */
export interface ClaudeAttemptFailure {
	kind?: ClaudeFailureKind;
	message: string;
	/** A safety classifier's refusal that stood: what declined, and the model
	 *  Claude Code offered to answer instead, when it offered one. Reaches Pi
	 *  as a `claude_refusal` diagnostic on the error message, so a host can
	 *  offer that model without reading the error's prose. */
	refusal?: RefusalFacts;
	/** Nothing was sent, because Claude Code would have used another account
	 *  than the session is kept to (chosen-account.ts). Reaches Pi as a
	 *  `claude_account_refused` diagnostic. */
	account?: AccountRefusal;
}

export interface RefusalFacts {
	originalModel?: string;
	fallbackModel?: string;
	category?: string | null;
}

// Fixed text: "billing" makes Pi's retry classifier treat it as final (pi-ai
// utils/retry.ts), and it matches no retryable or context-overflow pattern.
const USAGE_CREDITS_STOP_MESSAGE = "Claude bridge billing stop: Claude Code charged this request to your Claude usage credits "
	+ "instead of your plan, so the bridge ended it before Claude Code could send more. To stay on your plan, turn off usage "
	+ "credits at claude.ai/settings/usage. To allow them, set provider.allowUsageCredits to true in the user claude-bridge.json.";

/** Pi's error for a request an attempt's rejected rate limit stopped, which
 *  then failed some other way. The limit resets in hours, so the wording must
 *  stay out of Pi's auto-retry whatever the other error says: "quota
 *  exceeded" is one of pi-ai's non-retryable patterns, which
 *  isRetryableAssistantError checks before its retryable ones (utils/retry.ts).
 *  Claude Code's own limit copy (isUsageLimitMessage) already says it, and
 *  is kept as it is; so is the bridge's own billing stop. */
export function rejectedLimitFailureMessage(info: Record<string, unknown>, original: string): string {
	if (isUsageLimitMessage(original) || original === USAGE_CREDITS_STOP_MESSAGE) return original;
	const type = rateLimitTypeFromInfo(info);
	const limit = typeof type === "string" && type.trim() ? `the ${type.trim()} limit` : "the usage limit";
	const resetsAt = formatResetTimestamp(rateLimitResetMs(info) ?? rateLimitResetFromInfo(info));
	const resets = resetsAt === "unknown" ? "" : `, resets ${resetsAt}`;
	const detail = original.trim() ? ` (${original.trim()})` : "";
	return `Claude usage quota exceeded: ${limit} is spent${resets}.${detail}`;
}

export interface ConsumeQueryResult {
	capturedSessionId?: string;
	failure?: ClaudeAttemptFailure;
	/** Set when Claude Code did not end the query within the settle grace of
	 *  its result: the query was closed, and this resolves once its iterator
	 *  settles or the abort settle grace runs out (the child is gone by then).
	 *  A query that resumes the same session must wait for it. */
	childSettled?: Promise<void>;
}

/** Claude Code reports a tool_result only once a call is over, so a forwarded
 *  call it reports can no longer be invoked late: retire it, which lets a
 *  served-tool redefinition it was postponing apply (served-tools.ts). Covers
 *  calls that finished without a tools/call carrying Claude Code's tool_use id. */
function settleReportedToolCalls(message: unknown, queryCtx: QueryContext): void {
	const content = (message as { message?: { content?: unknown } }).message?.content;
	if (!Array.isArray(content)) return;
	const ids: string[] = [];
	for (const block of content) {
		const id = block?.type === "tool_result" ? block.tool_use_id : undefined;
		if (typeof id === "string" && queryCtx.calls.forwarded.has(id) && !queryCtx.calls.settled.has(id)) ids.push(id);
	}
	if (ids.length > 0) {
		debug(`consumeQuery: Claude Code finished forwarded call(s) ${ids.join(",")}`);
		queryCtx.settleInvocations(ids);
	}
}

/** Claude Code reports a call's tool_result only after the call is answered,
 *  and the bridge removes a handler from `calls.waiting` before answering it.
 *  A reported id still pending therefore means Claude Code answered the call
 *  itself (a CC-side limit gave up on it) while Pi is still running the tool.
 *  Pi's result can no longer reach Claude, so say so now instead of losing it
 *  silently when it arrives. The bridge's server config keeps CC's known
 *  limits from firing (served-tools.ts, query-options.ts); this is the net. */
function noteAbandonedToolCalls(message: unknown, queryCtx: QueryContext): void {
	const content = (message as { message?: { content?: unknown } }).message?.content;
	if (!Array.isArray(content)) return;
	for (const block of content) {
		const id = block?.type === "tool_result" ? block.tool_use_id : undefined;
		if (typeof id !== "string" || queryCtx.calls.abandoned.has(id)) continue;
		const pending = queryCtx.calls.waiting.get(id);
		if (!pending) continue;
		const raw = block.content;
		// Logged on purpose: the call is still pending, so Pi never answered it
		// and Claude Code wrote this tool_result itself. The text is its give-up
		// reason (a timeout or cancel message), not a tool payload.
		const text = typeof raw === "string"
			? raw
			: Array.isArray(raw) ? raw.map((part: { text?: unknown }) => typeof part?.text === "string" ? part.text : "").join(" ") : "";
		const reason = text.trim().slice(0, 200) || "no reason given";
		queryCtx.calls.abandoned.set(id, { toolName: pending.toolName, reason });
		debug(`consumeQuery: Claude Code gave up on ${pending.toolName} [${id}] while Pi is still running it: ${reason}`);
		diagDump("tool_call_abandoned_by_claude_code", { id, toolName: pending.toolName, reason });
		noteAnomaly("tool_call_abandoned_by_claude_code");
		appendIntegrityEntry("tool_call_abandoned_by_claude_code", { id, toolName: pending.toolName });
		safeNotify(`Claude bridge: Claude Code stopped waiting for ${pending.toolName} while Pi is still running it (${reason}). Claude will not see that call's result.`, "warning");
	}
}

// Process-wide, so a module copy that /reload loads does not ask again.
const MODELS_CHECKED_KEY = Symbol.for("pi-claude-bridge.unlisted-models-checked.v1");

/** Once per process: tell the user about Claude models Claude Code offers
 *  that the bridge does not list, so a new model is not silently missing. */
function noteUnlistedModels(sdkQuery: ReturnType<typeof query>): void {
	const host = globalThis as Record<symbol, unknown>;
	if (host[MODELS_CHECKED_KEY]) return;
	host[MODELS_CHECKED_KEY] = true;
	Promise.resolve().then(() => sdkQuery.supportedModels()).then((offered) => {
		const ids = unlistedModels(offered);
		debug(`consumeQuery: Claude Code offers ${offered.length} model(s); unlisted: ${ids.join(", ") || "none"}`);
		if (ids.length > 0) safeNotify(`Claude bridge: Claude Code offers ${ids.join(", ")}, which the bridge does not list.`, "info");
	}).catch((error) => debug("consumeQuery: checking Claude Code's models failed:", error));
}

/** Queries whose limit was passed on. */
const limitPassedOn = new WeakSet<object>();

/** Passes on that a limit left a query unanswered (plan-usage.ts). Always
 *  before the failure reaches Pi: a host has to know when the message ends, or
 *  it sends the next one to the same limit. */
function noteUnanswered(sdkQuery: object, queryCtx: QueryContext, model: Model<any>, failureMessage: string): void {
	if (limitPassedOn.has(sdkQuery)) return;
	const refused = queryCtx.rateLimitRejection;
	// Covered by usage credits and not stopped for it: Claude was answering, and
	// something else went wrong.
	const byLimit = refused ? !coveredByUsageCredits(refused) || failureMessage === USAGE_CREDITS_STOP_MESSAGE : isUsageLimitMessage(failureMessage);
	if (!byLimit) return;
	limitPassedOn.add(sdkQuery);
	reportLimitReached(refused, model);
}

/** Runs a query to its end. A limit that left it unanswered is passed on
 *  however the failure then reaches Pi: a continuation's can end the Pi
 *  message as a completed reply (endStreamForFailure). */
export async function consumeQuery(...args: Parameters<typeof consumeMessages>): Promise<ConsumeQueryResult> {
	const [sdkQuery, queryCtx, , model, , wasAborted] = args;
	try {
		const consumed = await consumeMessages(...args);
		if (consumed.failure && !wasAborted()) noteUnanswered(sdkQuery, queryCtx, model, consumed.failure.message);
		return consumed;
	} catch (error) {
		if (!wasAborted()) noteUnanswered(sdkQuery, queryCtx, model, error instanceof Error ? error.message : String(error));
		throw error;
	}
}

async function consumeMessages(
	sdkQuery: ReturnType<typeof query>,
	// The CAPTURED context of the query being consumed, never the live ctx():
	// a quarantine (abort, stream-idle timeout) can hand the lane to a new
	// context while this iterator is suspended, and reading live state then
	// would consult the WRONG query — a recovered success could retain its
	// failure and surface an error, or a child session id could stamp the next
	// query's context.
	queryCtx: QueryContext,
	customToolNameToPi: Map<string, string>,
	model: Model<any>,
	bridgeConfig: Config,
	wasAborted: () => boolean,
	// Mirror of the held failure for the caller's .catch: the SDK iterator can
	// THROW after the failure-signal message, and the rejection loses this
	// function's return value. A usage limit held for a resend after a login
	// change (claude-login.ts) is read from here, not re-classified from the
	// thrown error.
	attemptFailureBox?: { failure?: ClaudeAttemptFailure },
): Promise<ConsumeQueryResult> {
	let capturedSessionId: string | undefined;
	let failure: ClaudeAttemptFailure | undefined;
	let loginProbed = false;
	const holdFailure = (next: ClaudeAttemptFailure | undefined): void => {
		failure = next;
		if (attemptFailureBox) attemptFailureBox.failure = next;
	};

	// Not `for await`: after an abort or idle timeout the iterator may never
	// settle (a wedged child can survive close()), so every wait is raced
	// against the query's abandonment and teardown proceeds regardless.
	const iterator = sdkQuery[Symbol.asyncIterator]();
	const abandoned = sdkQueryAbandoned(sdkQuery).then((): typeof ABANDONED => ABANDONED);
	let usageCreditsStop = false;
	let refusalStop = false;
	// Claude Code's model_refusal_no_fallback: a refusal with no model to move to.
	let refusalWithoutFallback: RefusalFacts | undefined;
	let childSettled: Promise<void> | undefined;
	queryCtx.resultSeen = false;
	queryCtx.rateLimitRejection = undefined;
	for (;;) {
		const pending = iterator.next();
		// Once the result ended the turn, its outcome is known: a child that
		// then never ends the query (a hang while shutting down) gets the
		// settle grace, not the request. A steer still being written may start
		// another turn, so it waits as before.
		let graceTimer: ReturnType<typeof setTimeout> | undefined;
		const settleGrace = queryCtx.resultSeen && queryCtx.steeringWriteQuery !== sdkQuery
			? new Promise<typeof SETTLE_TIMED_OUT>((resolve) => { graceTimer = setTimeout(() => resolve(SETTLE_TIMED_OUT), resultSettleGraceMs); })
			: undefined;
		let next;
		try {
			next = await Promise.race(settleGrace ? [pending, abandoned, settleGrace] : [pending, abandoned]);
		} finally {
			if (graceTimer !== undefined) clearTimeout(graceTimer);
		}
		if (next === SETTLE_TIMED_OUT) {
			debug(`consumeQuery: Claude Code did not end its query within ${resultSettleGraceMs}ms of its result; closing it and finishing on the result`);
			abortSdkQuery(sdkQuery);
			childSettled = Promise.race([pending.then(() => {}, () => {}), sdkQueryAbandoned(sdkQuery)]);
			break;
		}
		if (next === ABANDONED) {
			debug("consumeQuery: SDK iterator did not settle after abort; abandoning it");
			break;
		}
		if (next.done) break;
		const message = next.value as SDKMessage;
		// A result ends the turn unless Claude Code says more turns are queued;
		// turn content after it means another turn started after all.
		if (message.type === "result") queryCtx.resultSeen = !(Number((message as { queued_turn_count?: unknown }).queued_turn_count) > 0);
		else if (message.type === "stream_event" || message.type === "assistant" || message.type === "user") queryCtx.resultSeen = false;
		queryCtx.timing?.phase("firstSdkMessage");
		if (message.type === "assistant" && typeof message.uuid === "string") queryCtx.transcriptLeaf = message.uuid;
		if (wasAborted()) {
			await Promise.race([iterator.return?.(undefined), abandoned]);
			break;
		}
		activeStreamIdleWatchdogs.get(queryCtx)?.noteChunk(announcedQuietMs(message));
		if (!queryCtx.turnOutput) continue;
		// Only RENDERING needs a live Pi stream. Failure metadata and
		// child-executed tool results must be captured even when a tool-use turn
		// boundary has nulled the stream — skipping them there dropped terminal
		// failure classification and audited late connector results "unobserved".
		const streamLive = Boolean(queryCtx.currentPiStream);

		switch (message.type) {
			case "stream_event":
				queryCtx.timing?.phase("firstStreamEvent");
				queryCtx.apiResponded = true;
				if ((message as { event?: { type?: unknown } }).event?.type === "message_start") queryCtx.onResponseStart?.();
				if (!streamLive) break;
				processStreamEvent(message, customToolNameToPi, model, queryCtx);
				break;
			case "assistant": {
				// Claude Code emits a synthetic assistant text block carrying friendly
				// rate/auth error copy before the SDK throws. It is not model output:
				// forwarding it would start the turn, which rules out a resend after a
				// login change (claude-login.ts) and stops a host's model fallback, and
				// the error that follows repeats the same text. So every attempt holds
				// it as failure metadata (with or without a live stream).
				const sdkError = (message as any).error;
				if (sdkError) {
					// The notice is the error the user sees when no throw follows; the
					// error token only classifies it.
					const content = (message as any).message?.content;
					const notice = (Array.isArray(content) ? content : []).flatMap((block: any) => block?.type === "text" && block.text ? [block.text] : []).join("\n").trim();
					if (!failure) holdFailure({ kind: classifyClaudeFailure(sdkError), message: notice || String(sdkError) });
					break;
				}
				// Which streamed message this uuid is, for a later retraction; and a
				// fallback model's reply names the refused partial it replaces.
				noteSdkMessageUuid(queryCtx, (message as any).uuid, (message as any).message?.id);
				retractMessages(queryCtx, (message as any).supersedes, "superseded by the fallback model's reply");
				if (!streamLive && !queryCtx.turnSawToolCall) break;
				processAssistantMessage(message, model, customToolNameToPi, queryCtx);
				break;
			}
			case "result":
				queryCtx.timing?.phase("sdkResult");
				// A failure signal followed by a result whose visible output already
				// committed (e.g. the SDK's fallback-model reroute recovering after a
				// rejected rate limit) means the query ultimately SUCCEEDED: the
				// failure was informational and must neither surface an error after
				// the answer nor skip session persistence.
				// committedOutput marks only a connector or foreign MCP dispatch, so
				// the visible output is the query's rendered blocks, and only a
				// result that is not itself the error (is_error) recovered.
				const recovered = !(message as any).is_error && queryBlocks(queryCtx).length > 0;
				// A safety classifier declined the request and it stayed declined
				// (the user stopped instead of switching models, or there was no
				// model to switch to). Claude Code finished its request and its
				// session holds the turn as it continues from it itself, so the
				// query ends here as a held failure, whose completion keeps the
				// session record: the SDK's throw after an error result would drop
				// it, and the next turn would rebuild with a cold prompt cache.
				if ((message as any).is_error && (message as any).stop_reason === "refusal") {
					if (!failure) holdFailure({ message: String((message as any).result || "Claude declined this request.") });
					// Claude Code's own word on this refusal first: no fallback model,
					// whatever was asked before. Else the question this query asked.
					const refusal = refusalWithoutFallback ?? queryCtx.userDialogs.lastQuestion;
					if (refusal && failure) holdFailure({ ...failure, refusal });
					refusalStop = true;
					break;
				}
				// The attempt answered after all: the rejection did not stop it.
				if (message.subtype === "success" && !(message as any).is_error) queryCtx.rateLimitRejection = undefined;
				if (failure && message.subtype === "success" && (queryCtx.committedOutput || recovered)) {
					debug(`consumeQuery: clearing informational ${failure.kind ?? "unclassified"} failure — query recovered with committed output`);
					holdFailure(undefined);
				}
				// The SDK can label the synthetic friendly error carrier as a
				// successful result immediately before its iterator throws. Once an
				// attempt holds a terminal failure signal, that text is still
				// error metadata, not assistant output. A non-success result is
				// still read below: its copy is the fuller error.
				if (failure && message.subtype === "success") break;
				if (!queryCtx.turnSawStreamEvent && message.subtype === "success") {
					if (!streamLive) break;
					const text = message.result || "";
					// The no-stream-events assistant fallback may have already rendered
					// this exact text in this query (it does not set
					// turnSawStreamEvent) — re-pushing it here is the other half of the
					// duplicated-output bug. An earlier deferred-replay query's reply
					// may legitimately be repeated.
					if (queryBlocks(queryCtx).some((b: any) => b.type === "text" && b.text === text)) {
						debug("consumeQuery: result text already rendered by assistant fallback; skipping duplicate");
						break;
					}
					ensureTurnStarted(queryCtx);
					queryCtx.turnBlocks.push({ type: "text", text });
					const idx = queryCtx.turnBlocks.length - 1;
					queryCtx.currentPiStream?.push({ type: "text_start", contentIndex: idx, partial: queryCtx.turnOutput });
					queryCtx.currentPiStream?.push({ type: "text_delta", contentIndex: idx, delta: text, partial: queryCtx.turnOutput });
					queryCtx.currentPiStream?.push({ type: "text_end", contentIndex: idx, content: text, partial: queryCtx.turnOutput });
				} else if (message.subtype !== "success") {
					const errorLines = Array.isArray((message as any).errors) ? uniqueNonEmptyLines((message as any).errors) : [];
					const errors = errorLines.length > 0 ? errorLines.join("\n") : String((message as any).result || message.subtype || "Claude Code request failed");
					const usageLimit = isUsageLimitMessage(message);
					const kind = usageLimit ? "rate-limit" : classifyClaudeFailure(errors);
					holdFailure({ kind, message: errors });
					if (usageLimit) {
						// The login changed since this query started and nothing of
						// its reply reached Pi: the run sends it again on the new
						// account instead (claude-login.ts loginRetryDue).
						if (loginRetryDue(queryCtx, defaultLoginConfigDir())) {
							debug("consumeQuery: usage limit after the login changed; holding the failure for a resend");
							break;
						}
						// isUsageLimitMessage matches the CLI's own usage-limit copy (SDK
						// USAGE_LIMIT_ERROR_PREFIXES). Surface it immediately, exactly as
						// before, and suppress the SDK's raw follow-up throw.
						queryCtx.handledTerminalError = true;
						if (!wasAborted()) noteUnanswered(sdkQuery, queryCtx, model, errors);
						endStreamForFailure(queryCtx, { errorMessage: errors });
					}
					// Other non-success subtypes (error_max_turns,
					// error_during_execution) surface at completion via the held
					// failure. These turns require an explicit error event instead of
					// silent completion. Session persistence and deferred replay still run.
				}
				break;
			case "system":
				if ((message as any).subtype === "init") {
					queryCtx.timing?.phase("init");
					logClaudeCodeVersion((message as any).claude_code_version);
					noteUnlistedModels(sdkQuery);
				}
				if (!streamLive) break;
				if ((message as any).subtype === "init" && (message as any).session_id) {
					capturedSessionId = (message as any).session_id;
					// Also on this message's query context, so the connector-call audit
					// trail can name the child session that executed a call — including
					// from the teardown flush, which runs outside this function's scope.
					queryCtx.childSessionId = capturedSessionId;
					noteFastModeDisabledReason(message, bridgeConfig);
					if (!loginProbed) {
						// The default login's account, answered from the child's
						// initialization: an outside switcher may have changed it
						// (claude-login.ts). Not awaited: nothing at the query's end
						// reads it.
						loginProbed = true;
						const configDir = defaultLoginConfigDir();
						void Promise.resolve()
							.then(() => sdkQuery.accountInfo())
							.then((info) => {
								queryCtx.loginAtStart = info?.email || undefined;
								noteClaudeLogin(configDir, info?.email || undefined);
							})
							.catch((error) => debug("consumeQuery: login probe rejected:", error));
					}
				} else if ((message as any).subtype === "model_refusal_no_fallback") {
					const original = (message as any).original_model;
					const category = (message as any).api_refusal_category;
					refusalWithoutFallback = {
						...(typeof original === "string" ? { originalModel: original } : {}),
						...(typeof category === "string" || category === null ? { category } : {}),
					};
				} else if ((message as any).subtype === "model_refusal_fallback") {
					const originalModel = (message as any).original_model;
					const fallbackModel = (message as any).fallback_model;
					updateTurnResponseModel(fallbackModel, queryCtx);
					debug("consumeQuery: model_refusal_fallback", JSON.stringify({ originalModel, fallbackModel, retracted: (message as any).retracted_message_uuids?.length ?? 0 }));
					// The refused partial answer is not part of the reply.
					retractMessages(queryCtx, (message as any).retracted_message_uuids, "the request moved to the fallback model");
					// Announce every reroute: Claude Code picks the target per refusal
					// category (Opus 5.5 can land on Opus 5 or Opus 4.8), not only the
					// fallback model the bridge configures.
					// A switch the user just chose in the bridge's question is not
					// announced back to them (refusal-dialog.ts).
					const chosen = (queryCtx.userDialogs.retriesChosen ?? 0) > 0;
					if (chosen) queryCtx.userDialogs.retriesChosen! -= 1;
					if (!chosen && typeof fallbackModel === "string" && typeof originalModel === "string" && fallbackModel !== originalModel) {
						safeNotify(
							`Pi Claude switched ${modelDisplayName(originalModel)} to ${modelDisplayName(fallbackModel)} after Claude Code safety fallback.`,
							"info",
						);
					}
				}
				break;
			case "user":
				// Mostly the SDK echoing the prompt back — nothing to render. The one
				// thing worth reading is a child-executed tool's real result, which
				// arrives here and nowhere else — including AFTER a tool-use turn
				// boundary nulled the stream (noteChildExecutedToolResults is
				// side-effect-free on the Pi stream).
				noteChildExecutedToolResults(message, queryCtx);
				dropCallsClaudeCodeAnswered(message, queryCtx);
				noteAbandonedToolCalls(message, queryCtx);
				settleReportedToolCalls(message, queryCtx);
				break;
			case "rate_limit_event": {
				const info = (message as any).rate_limit_info as Record<string, unknown> | undefined;
				// This request was charged to usage credits, not the plan. Claude
				// Code may send more within this query (after each tool result), so
				// the query ends here, whether or not a Pi stream is live. A rejected
				// request was never charged; the rate-limit handling below owns it.
				// No failure kind: a resend would be charged to credits too.
				if (info?.isUsingOverage === true && info.status !== "rejected" && bridgeConfig.provider?.allowUsageCredits !== true) {
					debug("consumeQuery: request charged to usage credits; ending the query", JSON.stringify(info).slice(0, 300));
					holdFailure({ message: USAGE_CREDITS_STOP_MESSAGE });
					usageCreditsStop = true;
					break;
				}
				reportPlanWindows(info, model);
				// A used-up plan that usage credits cover comes as a rejection too,
				// and Claude goes on to answer. A session kept to one account ends it
				// here like any other charge, whether or not a Pi stream is live.
				const stopCovered = coveredByUsageCredits(info) && bridgeConfig.provider?.allowUsageCredits !== true && chosenAccount() !== undefined;
				if (!streamLive && !stopCovered) break;
				debug("consumeQuery: rate_limit_event", JSON.stringify(info).slice(0, 300));
				if (info?.status === "rejected") {
					const rateLimitType = rateLimitTypeFromInfo(info);
					const resetAt = rateLimitResetFromInfo(info);
					const resetAtMs = rateLimitResetMs(info);
					const reason = `${rateLimitType ?? "unknown"} rate limit`;
					// Notify once and set NO failure state. The SDK's own
					// fallback-model path may still stream a successful recovery, and
					// that turn must complete exactly like any other success.
					// If the attempt fails instead, the rejection is what Pi is told
					// (rejectedLimitFailureMessage).
					queryCtx.rateLimitRejection = info;
					const resetsAt = formatResetTimestamp(resetAtMs ?? resetAt);
					emitRateLimitEvent({
						model: model.id,
						provider: model.provider,
						rateLimitType,
						reason,
						resetAt,
						...(Number.isFinite(resetAtMs) ? { resetAtMs } : {}),
						source: "claude-bridge",
						status: "rejected",
					});
					if (claimRateLimitNotice("rejected", rateLimitType, resetAtMs ?? resetAt)) safeNotify(`${RATE_LIMIT_TOKEN} Claude ${reason} hit — resets ${resetsAt}`, "warning");
					if (stopCovered) {
						debug("consumeQuery: the plan is used up and usage credits cover the request; ending the query");
						holdFailure({ message: USAGE_CREDITS_STOP_MESSAGE });
						usageCreditsStop = true;
					}
				} else if (info?.status === "allowed_warning") {
					const warning = formatAllowedRateLimitWarning(info);
					if (!warning) debug("consumeQuery: suppressed low/ambiguous allowed_warning rate_limit_event", JSON.stringify(info).slice(0, 300));
					else if (claimRateLimitNotice("allowed_warning", rateLimitTypeFromInfo(info), rateLimitResetMs(info) ?? rateLimitResetFromInfo(info))) safeNotify(warning, "warning");
				}
				break;
			}
			default:
				debug("consumeQuery: unhandled SDK message type", message.type);
				break;
		}
		if (usageCreditsStop || refusalStop) {
			await Promise.race([iterator.return?.(undefined), abandoned]);
			break;
		}
	}

	debug(`consumeQuery: for-await loop exited, wasAborted=${wasAborted()}, capturedSessionId=${capturedSessionId?.slice(0, 8) ?? "none"}, failure=${failure?.kind ?? "none"}`);
	return { capturedSessionId, failure, ...(childSettled ? { childSettled } : {}) };
}
