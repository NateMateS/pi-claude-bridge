import {
	createAssistantMessageEventStream,
	getCurrentSystemMessage,
	getCurrentSystemPrompt,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Context,
	type Model,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ContentBlockParam, MessageParam } from "@anthropic-ai/sdk/resources";
import { PROVIDER_ID, lastConversationIndex } from "./convert.ts";
import { FAILED_REPLY_RETRY_PROMPT, extractUserPrompt, extractUserPromptBlocks, slashLed } from "./user-prompt.ts";
import { leadingSystemCount, systemPromptNotes, type SystemNotes } from "./system-notes.ts";
import { buildModels, modelDisplayName } from "./models.ts";
import { MCP_SERVER_NAME } from "./skills.ts";
import { QueryContext, ctx, deleteQueryLane, detachContext, inheritedSystemPrompt, isForkLane, laneInUse, noteSentSystemPrompt, openForkLane, peekCtx, releaseForkLane, requestLaneFor, sessionQueryContexts, summarizeDroppedUserMessages, type DeferredUserMessage } from "./query-state.ts";
import { toolCallDrainCause } from "./tool-call-ledger.ts";
import { answerOrphanedResults, deliverToolResults, extractAllToolResults, onPiHistoryReplaced, restartContext, resultIdsOf, takeFailedReplyRetry } from "./tool-result-callback.ts";
import { mcpToolHandler, resolveMcpTools } from "./mcp-tool-handlers.ts";
import { abortSdkQuery, closeSdkQuery, teardownQuery } from "./query-teardown.ts";
import { loadConfig, recordProjectTrust } from "./config.ts";
import { hasClaudeCredentials } from "./auth-presence.ts";
import { buildNativeProvider } from "./native-provider.ts";
import { ServedToolServer } from "./served-tools.ts";
import { contentShape, debug, diagDump, makeCliDebugOptions, moduleInstanceId, parseErrorShape } from "./debug.ts";
import { logVersions } from "./versions.ts";
import { noteAnomaly, notePromptSource, takeAgentNotice } from "./agent-notice.ts";
import { preflightClaudeExecutable, resolveClaudeExecutable } from "./claude-executable.ts";
import { connectorsEnabledFor } from "./connectors.ts";
import { deleteSharedSessionLane, getExtensionApi, getSharedSession, markSessionForRebuild, noteReloadWithLiveWriter, recordStartedLane, reportToolResultMismatch, safeNotify, setExtensionApi, setPiUI, setSharedSession, takeReloadWithLiveWriter, takeStartedLane, type RebuildMark, type SessionState } from "./bridge-state.ts";
import { primeConnectorServers } from "./connector-runtime.ts";
import { cancelScheduledSessionPersistence, conversationFingerprint, isForeignConversation, persistedClaudeSessionId, restoreSharedSessionFromPi, schedulePersistSharedSession, syncSharedSession, type SyncResult } from "./session-persistence.ts";
import { UNVERIFIED_HISTORY_DIGEST, deliveredAssistantDigest, historyDigest } from "./history-digest.ts";
import { REPEATED_STALL_ERROR_MESSAGE, STREAM_IDLE_BACKOFF_HINT_MS, activeStreamIdleWatchdogs, buildStreamIdleTimeoutErrorMessage, createStreamIdleWatchdog, formatDurationShort, streamIdleTimeoutMsFromEnv } from "./stream-idle-watchdog.ts";
import { noteUnsavedLane, ownSession, sessionCreated } from "./session-ledger.ts";
import { endPiSessionLane, journalLaneSessions, noteQueryRunning, retireLaneSessions, retireUnheldSessions } from "./session-retirement.ts";
import { scheduleRetirementJournalSweep } from "./retirement-journal.ts";
import { RATE_LIMIT_TOKEN, claimRateLimitNotice, formatResetTimestamp } from "./rate-limit.ts";
import { markAuthoritativeManifest } from "./tool-mapping.ts";
import { ABORTED_MESSAGE, endStreamForFailure, finalizeCurrentStream, markContinuationStart, terminalMessage, updateTurnResponseModel, type FailureEnding } from "./assistant-stream.ts";
import {
	accountSessionScope,
	classifyClaudeFailure,
	CLAUDE_BRIDGE_ACCOUNT_HOST_SYMBOL,
	rateLimitResetFromInfo,
	rateLimitResetMs,
	rateLimitTypeFromInfo,
	resolveClaudeAccountRouter,
	RetryEventBuffer,
	safeRouterCall,
	unmanagedClaudeEnv,
	type ClaudeAccountRoute,
} from "./account-router.ts";
import { BRIDGE_ACCOUNT_HOST } from "./account-host.ts";
import { registerBridgeCommands } from "./bridge-commands.ts";
import { consumeQuery, emitRateLimitEvent, rejectedLimitFailureMessage, type ClaudeAttemptFailure } from "./consume-query.ts";
import { buildClaudeQueryOptions, outboundSystemPrompt } from "./query-options.ts";
import { sdkQuery as startSdkQuery } from "./sdk-query.ts";
import { currentRequestLaneId, runInRequestLane } from "./request-lane.ts";
import { isLivePiSession, piSessionCwd, type SystemPromptOrigin } from "./pi-sessions.ts";
import { attachRequestTiming, startRequestTiming, type RequestTiming } from "./request-timing.ts";

// A fresh copy of the bridge, as Pi loads one on /reload, is reached only
// through this entry, so tests swap that copy's SDK query factory here.
export { __testSetSdkQueryFactory } from "./sdk-query.ts";

// --- Constants ---

// Two process-global tokens govern provider registration across module reloads.
// Extensions like pi-subagents spawn a subagent that loads THIS module again as
// a fresh (non-primary) instance. Two failure modes must be prevented:
//   (1) a subagent's registerProvider() overwriting the parent's `streamSimple`
//       in the shared ModelRegistry — the parent would then deliver tool results
//       through the subagent's empty-state streamSimple and break tool pairing;
//   (2) a subagent STEALING registration ownership: if the parent loaded
//       uncredentialed and the user logged in mid-session, a later subagent load
//       would see credentialed + no-owner and claim ownership + register ITS
//       streamSimple, split-braining the shared session/ctx.
//
// PRIMARY_INSTANCE_KEY — claimed UNCONDITIONALLY (regardless of credentials) by
// the first-loaded module instance. ONLY the primary instance may ever
// register, unregister, or claim the stream guard. Non-primary instances
// (subagents) always no-op. This is the authority token; it closes (2).
//
// ACTIVE_STREAM_SIMPLE_KEY — holds the registered instance's `streamSimple`.
// Only the primary claims it, and only while a registration is live. It doubles
// as the "already registered" flag (guard === our streamSimple) and the routing
// target for reentrant subagent calls; it closes (1).
//
// Both are released on session_shutdown (incl. /reload) by releaseProviderTokens
// so the next module load starts clean. See applyProviderRegistration for the
// upsert flow.
const PRIMARY_INSTANCE_KEY = Symbol.for("claude-bridge:primaryInstance");
const ACTIVE_STREAM_SIMPLE_KEY = Symbol.for("claude-bridge:activeStreamSimple");
// Deliberately NOT Symbol.for: rotation state rides options between the retry
// re-entry and the original call within ONE module instance only.
const ROTATION_STATE_KEY = Symbol("claude-bridge:rotationState");

/** Hard cap on account-rotation attempts per request. */
const MAX_ROTATION_ATTEMPTS = 16;

interface RotationRequestState {
	excludedProfileIds: Set<string>;
	attempts: number;
	/** Model id already announced via toast for this request, so up to
	 *  MAX_ROTATION_ATTEMPTS don't repeat an identical switch notice. */
	announcedModelId?: string;
}

type BridgeStreamOptions = SimpleStreamOptions & {
	[ROTATION_STATE_KEY]?: RotationRequestState;
};

const MODELS = buildModels(getBuiltinModels("anthropic"));

async function* wrapPromptStream(content: string | ContentBlockParam[]): AsyncIterable<SDKUserMessage> {
	yield {
		type: "user",
		message: { role: "user", content } as MessageParam,
		parent_tool_use_id: null,
		...(slashLed(content) ? { client_composed: true as const } : {}),
	};
}

/** A query's prompt: images need blocks, and a slash-led text needs a
 *  streamed message to carry `client_composed` (slashLed). */
function queryPrompt(text: string, blocks: ContentBlockParam[] | null | undefined): string | AsyncIterable<SDKUserMessage> {
	return blocks || slashLed(text) ? wrapPromptStream(blocks ?? text) : text;
}

// --- Provider: streaming function ---
//
// Push-based streaming with MCP tool bridge:
// 1. streamSimple starts a query() and kicks off consumeQuery() in background
// 2. consumeQuery() iterates the SDK generator, pushing events to currentPiStream
// 3. On tool_use: ends the current pi stream, nulls it out. The MCP handler
//    blocks the generator naturally — no events arrive until resolved.
// 4. Pi executes the tool and calls streamSimple again. We swap in the replacement
//    stream, resolve the MCP handler, and the generator unblocks into that stream.
//
// Note: resetTurnState clears turnSawStreamEvent while the generator may still
// have queued messages from the previous turn. This is safe because step 3 nulls
// currentPiStream, so any leftover messages hit the `!ctx().currentPiStream` guard
// in consumeQuery and are skipped before resetTurnState runs.


// Claim the primary-instance token for this module instance if unclaimed, and
// report whether this instance is the primary. First-loaded instance wins,
// UNCONDITIONALLY (before any credential check), so a later subagent load can
// never become primary and steal registration ownership.
function claimPrimaryInstance(): boolean {
	const g = globalThis as Record<symbol, any>;
	if (!g[PRIMARY_INSTANCE_KEY]) g[PRIMARY_INSTANCE_KEY] = streamClaudeAgentSdk;
	return g[PRIMARY_INSTANCE_KEY] === streamClaudeAgentSdk;
}

// Release both process-global tokens this instance owns. Called on
// session_shutdown (incl. /reload) so the freshly loaded instance starts clean.
// NOTE: this does NOT unregister the provider — pi's provider registry is
// process-lifetime state that survives module reload; the next loaded instance
// simply upserts its own provider object over ours (registerNativeProvider is
// replace-by-id), and logout-hiding is the provider's own auth check.
function releaseProviderTokens(event: string): void {
	const g = globalThis as Record<symbol, any>;
	if (g[CLAUDE_BRIDGE_ACCOUNT_HOST_SYMBOL] === BRIDGE_ACCOUNT_HOST) {
		g[CLAUDE_BRIDGE_ACCOUNT_HOST_SYMBOL] = undefined;
	}
	if (g[ACTIVE_STREAM_SIMPLE_KEY] === streamClaudeAgentSdk) {
		debug(`${event}: clearing ACTIVE_STREAM_SIMPLE_KEY`);
		g[ACTIVE_STREAM_SIMPLE_KEY] = undefined;
	}
	if (g[PRIMARY_INSTANCE_KEY] === streamClaudeAgentSdk) {
		debug(`${event}: clearing PRIMARY_INSTANCE_KEY`);
		g[PRIMARY_INSTANCE_KEY] = undefined;
	}
}

// Provider registration. Run at extension load, on every session_start, and at
// pre-spawn. The primary instance registers unconditionally: credential-driven
// availability is the provider's own auth.check/resolve reporting
// configured-ness, so pi hides/shows claude-bridge models itself. What each
// trigger does:
//   - load: build + register the provider (queued by the loader until bindCore).
//   - session_start: re-upsert the SAME provider object. registerNativeProvider
//     is upsert-by-id and kicks pi's model-snapshot/availability refresh, so a
//     `claude login`/logout since the last session boundary is reflected
//     deterministically, without depending on pi's own refresh cadence.
//   - pre-spawn: same re-upsert, from the fail-fast path, so a mid-session
//     logout also flips availability at first use.
// Non-primary instances (subagents) never touch registration: pi's native
// registry REPLACES by id, so an unguarded subagent re-register would swap in
// its own streamSimple — the exact split-brain the tokens exist to prevent.
let nativeProviderInstance: unknown;

function applyProviderRegistration(trigger: string): void {
	const pi = getExtensionApi();
	if (!pi) { debug(`${trigger}: applyProviderRegistration skipped — no extensionApi`); return; }
	const g = globalThis as Record<symbol, any>;
	const isPrimary = claimPrimaryInstance();
	if (!isPrimary) {
		debug(`${trigger}: registration noop — non-primary instance (module=${moduleInstanceId})`);
		return;
	}
	const credentialed = hasClaudeCredentials(unmanagedClaudeEnv()) || Boolean(resolveClaudeAccountRouter());
	debug(`${trigger}: native registration upsert, credentialed=${credentialed} (module=${moduleInstanceId})`);
	// Start the connector inventory now, not on the first turn: the query path
	// can only read a synchronous snapshot, so priming here is what gets the
	// declarations in place before turn 1. Fire and forget —
	// registration must not wait on the network. Primes the DEFAULT credential
	// scope only; managed profiles are primed per request in their own scope.
	if (hasClaudeCredentials(unmanagedClaudeEnv()) && connectorsEnabledFor(loadConfig(process.cwd()))) primeConnectorServers();
	// Claim ordering: stream guard BEFORE registerProvider so a concurrent
	// subagent can never observe a registered provider without an owner.
	g[ACTIVE_STREAM_SIMPLE_KEY] = streamClaudeAgentSdk;
	try {
		nativeProviderInstance ??= buildNativeProvider(
			MODELS,
			streamClaudeAgentSdk as (...args: unknown[]) => unknown,
			process.env,
			// Availability includes a companion account pool: the router owns
			// credentials the direct existence probes cannot see.
			() => hasClaudeCredentials(unmanagedClaudeEnv()) || Boolean(resolveClaudeAccountRouter()),
		);
		(pi.registerProvider as (provider: unknown) => void)(nativeProviderInstance);
	} catch (err) {
		// Self-heal: release ONLY the stream guard we just claimed so a later
		// re-check retries cleanly. Keep PRIMARY_INSTANCE_KEY: releasing it would
		// reopen the subagent ownership-steal window.
		if (g[ACTIVE_STREAM_SIMPLE_KEY] === streamClaudeAgentSdk) g[ACTIVE_STREAM_SIMPLE_KEY] = undefined;
		debug(`${trigger}: registerProvider threw; released stream guard for retry (kept primary):`, err);
	}
}

/** Provider entry point. Pi calls this for each prompt and each tool result.
 *  Two cases: tool result delivery (active query) or fresh query. Exported for
 *  the rotation-stream unit tests, which drive it with a fake SDK factory.
 *  The request joins its lane's running query only as that query's own
 *  callback; anything else runs as a query of its own (requestLaneFor).
 *  A one-shot (cacheRetention "none") under a live Pi session's id, as Pi's
 *  bug-report summary sends, is never that session's turn, whose requests
 *  carry no cacheRetention: in the session's lane it would continue or
 *  replace the session's record, and its release would then delete it. */
export function streamClaudeAgentSdk(model: Model<any>, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream {
	if (forkRequested(options)) {
		// An extension also marks the request a one-shot (cacheRetention "none")
		// so that a bridge without fork requests runs it apart from the session.
		// Here it continues the session's conversation, so it takes the
		// session's system prompt (openForkLane, systemPromptOrigin); its fork
		// lane is released when it settles all the same.
		const forkOptions = { ...options, cacheRetention: undefined };
		return runInRequestLane(openSessionFork(options?.sessionId), () => streamClaudeAgentSdkInLane(model, context, forkOptions));
	}
	const oneShot = options?.cacheRetention === "none";
	const laneId = requestLaneFor(options?.sessionId, context.messages, (lane) =>
		(oneShot && lane !== undefined && isLivePiSession(lane)) || runInRequestLane(lane, () => isForeignConversation(getSharedSession(), context.messages)));
	return runInRequestLane(laneId, () => streamClaudeAgentSdkInLane(model, context, options));
}

/** Request header (value `1`) that runs one request as a fork of its Pi
 *  session's Claude Code conversation: an extension's summary of the live
 *  conversation reads that conversation's prompt cache, and nothing the
 *  request does reaches the session. Requests without it route as before.
 *  Extensions send it with cacheRetention "none", which a bridge without
 *  this header already runs apart from the session. */
export const FORK_REQUEST_HEADER = "x-claude-bridge-fork";

function forkRequested(options: SimpleStreamOptions | undefined): boolean {
	return Object.entries(options?.headers ?? {}).some(([name, value]) => name.toLowerCase() === FORK_REQUEST_HEADER && value === "1");
}

/** A fork lane of `sessionId`'s lane whose record is an inherited copy of
 *  that lane's: the request's rebuild copies the verified prefix of the
 *  session's transcript into a new session (native-fork.ts), which the
 *  lane's release retires. The session's own record and transcript are only
 *  read, as for a forked Pi session (SessionState.inherited). With no record
 *  to copy, the fork copies from the lane's running query, which is the
 *  lane's first: a clean start gets its record only when its query ends. With
 *  neither, it imports Pi's history like any first turn. */
function openSessionFork(sessionId: string | undefined): string {
	const own = runInRequestLane(sessionId, () => getSharedSession());
	const record = own ?? runInRequestLane(sessionId, runningQueryRecord);
	const forkLane = openForkLane(sessionId, true);
	debug(`provider: fork request (session ${sessionId === undefined ? "none" : sessionId.slice(0, 8)}) runs in ${forkLane}${record ? `, copying from ${record.sessionId.slice(0, 8)}${own ? "" : " (its running query)"}` : ", no Claude session to copy from"}`);
	if (record) {
		runInRequestLane(forkLane, () => setSharedSession({
			sessionId: record.sessionId,
			cursor: record.cursor,
			cwd: record.cwd,
			needsRebuild: true,
			rebuildReason: "inherited",
			inherited: true,
			...(record.systemNotes === true ? { systemNotes: true } : {}),
			...(record.accountProfileId ? { accountProfileId: record.accountProfileId } : {}),
			...(record.claudeConfigDir ? { claudeConfigDir: record.claudeConfigDir } : {}),
		}));
	}
	return forkLane;
}

/** The record of the current lane's running query, for a lane that has no
 *  record yet. Its cursor is the query's latest claim; the fork's rebuild
 *  verifies every group it copies against the transcript, and uses the
 *  cursor only to count what it imports. A query whose session holds notes
 *  (systemNotesFor) gets a record that says so when it ends. */
function runningQueryRecord(): SessionState | null {
	const queryCtx = peekCtx();
	if (!queryCtx?.activeQuery || queryCtx.detachedFromSharedSession || !queryCtx.claudeSession) return null;
	return { ...queryCtx.claudeSession, cursor: queryCtx.latestCursor, ...(queryCtx.systemNotesFor ? { systemNotes: true } : {}) };
}

/** `inherited`: a re-entry (restart, account retry) answers on another
 *  request's Pi stream, so its phases go to that request's timing record. */
function streamClaudeAgentSdkInLane(model: Model<any>, context: Context, options?: SimpleStreamOptions, inherited?: RequestTiming): AssistantMessageEventStream {
	// The lane this request runs in, for callbacks that fire OUTSIDE it: an
	// AbortSignal listener runs in the aborter's async context, not ours.
	const laneId = currentRequestLaneId();
	// Pi marks its compaction and branch-summary one-shots with cacheRetention
	// "none" and a fresh sessionId per call; no session_shutdown ever prunes
	// those lanes. Map the hint onto lane lifetime: nothing about this request
	// is retained once it settles. A fork lane (requestLaneFor) serves one
	// query and its callbacks, so it goes the same way.
	const ephemeralLane = laneId !== undefined && (options?.cacheRetention === "none" || isForkLane(laneId));
	const releaseLane = (): void => {
		deleteSharedSessionLane(laneId);
		deleteQueryLane(laneId);
		if (laneId !== undefined) {
			releaseForkLane(laneId);
			retireLaneSessions(laneId);
		}
	};
	// Every exit of this provider call asks to release; only the lane's last
	// owner gets it. A restart or account retry replaces this call's query in
	// the same lane, and this call's pipeline ends as soon as it has forwarded
	// the replacement's Pi stream, which ends at a tool-use turn while the
	// replacement still waits for the result. The replacement's own teardown
	// releases the lane. So does the callback that takes a held failure (E3),
	// or the run's cancellation (dropHeldFailureOnAbort).
	const releaseEphemeralLane = (): void => {
		if (!ephemeralLane || laneInUse(laneId)) return;
		releaseLane();
	};
	// A synchronous exit (the executable/cwd preflight, SDK construction, any
	// other setup throw) leaves before this call's query pipeline exists, so
	// no .finally will ask. Ask here, under the same rule, and rethrow the
	// error unchanged: a lane whose query or its replacement still runs, or
	// that holds a failure for a later callback, is kept.
	const stream = createAssistantMessageEventStream();
	const timing = inherited ?? startRequestTiming(stream, laneId, model.id, context.messages.length);
	try {
		return streamRequestInLane(model, context, options, laneId, releaseEphemeralLane, stream, timing);
	} catch (error) {
		releaseEphemeralLane();
		if (!inherited) timing?.settle("threw");
		throw error;
	}
}

function streamRequestInLane(
	model: Model<any>,
	context: Context,
	options: SimpleStreamOptions | undefined,
	laneId: string | undefined,
	releaseEphemeralLane: () => void,
	stream: AssistantMessageEventStream,
	timing: RequestTiming | undefined,
): AssistantMessageEventStream {
	const lastMsgRole = context.messages[context.messages.length - 1]?.role;
	const cwd = (options as { cwd?: string } | undefined)?.cwd ?? piSessionCwd(options?.sessionId);
	debug(`provider: streamClaudeAgentSdk called, activeQuery=${!!ctx().activeQuery}, lastMsgRole=${lastMsgRole}`);

	// A request while this lane's query runs is that query's tool-result callback.
	if (ctx().activeQuery) return deliverToolResults(ctx(), { model, context, options, stream, timing }, cwd);

	// Pi retrying a turn after it replaced the history (historyReplacedAfterQuery)
	// restarts it the way a running query restarts on replaced history. The
	// prompt rides on the context, so an account retry of this request repeats it.
	if (ctx().historyReplacedAfterQuery && context.messages[lastConversationIndex(context.messages)]?.role === "toolResult" && !options?.signal?.aborted) {
		debug("provider: a tool result after Pi replaced the history of an ended query; restarting the turn on the new history");
		context = restartContext(context);
	}

	const continuesFailedReply = takeFailedReplyRetry(ctx(), context, options);
	const promptContext: Context = continuesFailedReply
		? { ...context, messages: [...context.messages, { role: "user", content: FAILED_REPLY_RETRY_PROMPT, timestamp: Date.now() }] }
		: context;
	const lastMsg = context.messages[lastConversationIndex(context.messages)];
	if (!continuesFailedReply && answerOrphanedResults({ model, context, options, stream, timing }, lastMsg, releaseEphemeralLane)) return stream;

	// --- Fresh query ---

	// Fail-fast credential re-check (only for a fresh query — NEVER for
	// tool-result delivery of an in-flight query, handled above, where creds were
	// valid at start and failing mid-turn would break tool pairing). This bounds
	// the logout-visibility window from "next session boundary" to "first use":
	// if neither a direct Claude login nor a companion account pool exists,
	// (a) re-upsert the provider (primary-only) so pi's availability recompute
	// hides the models, and (b) fail this request with a clear, actionable
	// message instead of letting the SDK spawn die with a generic error. The
	// check is cheap (existsSync + env reads only, no credential contents).
	if (!hasClaudeCredentials(unmanagedClaudeEnv()) && !resolveClaudeAccountRouter()) {
		try { applyProviderRegistration("pre-spawn"); } catch { /* best effort */ }
		const message = "Claude account not connected — connect an account (or run `claude login`) and retry.";
		debug(`provider: pre-spawn credential check failed; failing fast: ${message}`);
		noteAnomaly("claude_account_not_connected");
		const errorOutput: AssistantMessage = {
			role: "assistant", content: [],
			api: model.api, provider: model.provider, model: model.id,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "error", timestamp: Date.now(),
			errorMessage: message,
		};
		queueMicrotask(() => {
			stream.push({ type: "error", reason: "error", error: errorOutput });
			stream.end();
			releaseEphemeralLane();
		});
		return stream;
	}

	// The tool-result path above returns whenever a query runs in this lane,
	// so the lane is idle here. Its context may still hold the previous
	// query's state; reset it.
	if (timing) attachRequestTiming(ctx(), timing);
	// A query continuing a failed reply answers that request's tool results,
	// so a failure of its own is retried the same way.
	ctx().startQuery(model, context, stream, continuesFailedReply ? resultIdsOf(extractAllToolResults(context)) : new Set());

	// --- Account routing (optional) ---
	// A companion router selects the subscription profile for this attempt.
	// Rotation state rides the options object so a retry re-entry excludes the
	// profiles that already failed this request.
	const router = resolveClaudeAccountRouter();
	const rotationOptions = options as BridgeStreamOptions | undefined;
	const rotationState: RotationRequestState = rotationOptions?.[ROTATION_STATE_KEY] ?? {
		excludedProfileIds: new Set<string>(),
		attempts: 0,
	};
	let account: ClaudeAccountRoute | undefined;
	if (router) {
		try {
			account = router.acquire({
				modelId: model.id,
				sessionId: options?.sessionId,
				excludedProfileIds: [...rotationState.excludedProfileIds],
				forceRerank: rotationState.attempts > 0,
				reason: rotationState.attempts > 0 ? "automatic-failover" : undefined,
			});
			rotationState.attempts += 1;
		} catch (error) {
			// No profile is available (all cooling down / none configured). Fail
			// the request before spawning anything, carrying the router's reset
			// hint so pi-qol can schedule an auto-resume.
			const message = error instanceof Error ? error.message : String(error);
			const resetAtMs = Number((error as { resetAtMs?: unknown })?.resetAtMs);
			const rateLimitType = (error as { rateLimitType?: unknown })?.rateLimitType;
			if (ctx().turnOutput) {
				ctx().turnOutput.stopReason = "error";
				ctx().turnOutput.errorMessage = message;
				if (Number.isFinite(resetAtMs)) {
					Object.assign(ctx().turnOutput as AssistantMessage & Record<string, unknown>, { resetAtMs, rateLimitType });
				}
			}
			if (Number.isFinite(resetAtMs)) {
				emitRateLimitEvent({
					model: model.id,
					provider: model.provider,
					rateLimitType: rateLimitType ?? "all_accounts",
					reason: message,
					resetAt: new Date(resetAtMs).toISOString(),
					resetAtMs,
					source: "claude-bridge",
					status: "rejected",
				});
			}
			const errorOutput = ctx().turnOutput!;
			queueMicrotask(() => {
				stream.push({ type: "error", reason: "error", error: errorOutput });
				stream.end();
				releaseEphemeralLane();
			});
			return stream;
		}
	}
	const queryModel = account?.modelId && account.modelId !== model.id
		? { ...model, id: account.modelId, name: modelDisplayName(account.modelId) }
		: model;
	if (queryModel.id !== model.id) {
		// Stamp the response model on EVERY attempt (each retry resets turn state),
		// but toast each distinct model at most once per request: with up to 16
		// rotation attempts, every retry re-enters this block and would otherwise
		// repeat an identical switch notice. A DIFFERENT model first selected
		// mid-rotation still announces itself.
		updateTurnResponseModel(queryModel.id);
		if (rotationState.announcedModelId !== queryModel.id) {
			rotationState.announcedModelId = queryModel.id;
			safeNotify(
				account?.fallbackReason === "fable-quota"
					? `Every ready account rejected Claude Fable; using ${modelDisplayName(queryModel.id)}.`
					: `Pi Claude switched to ${modelDisplayName(queryModel.id)}.`,
				"info",
			);
		}
	}
	// Buffer protocol setup events until the first visible output so a failed
	// pre-output attempt can be retried on another profile without leaking a
	// duplicate `start` frame into Pi. The query context is captured ONCE here:
	// commit can fire after a quarantine handed the lane to a new context, and
	// stamping the live ctx() then would mark the WRONG query as committed and
	// leave this one replayable after visible output.
	const attemptCtx = ctx();
	const attemptBuffer = account
		? new RetryEventBuffer(stream, () => attemptCtx.markOutputCommitted())
		: undefined;
	if (attemptBuffer) attemptCtx.currentPiStream = attemptBuffer as unknown as AssistantMessageEventStream;

	const { mcpTools, customToolNameToSdk, customToolNameToPi } = resolveMcpTools(context);

	// Config + executable preflight run BEFORE syncSharedSession on purpose: the
	// sync's REBUILD path is destructive (deleteSession + createSession + save),
	// so a misconfigured executable must fail this query while the previous
	// session file is still intact.
	const bridgeConfig = loadConfig(cwd);
	const providerSettings = bridgeConfig.provider ?? {};
	const claudeExecutable = resolveClaudeExecutable(providerSettings.pathToClaudeCodeExecutable);
	const claudeExecutablePreflight = claudeExecutable ? preflightClaudeExecutable(claudeExecutable, cwd) : undefined;

	const accountScope = accountSessionScope(account);
	const cursorBeforeSync = getSharedSession()?.cursor ?? null;
	// The system prompt this request would send for a history, for the notes
	// that carry Pi's later system messages (system-notes.ts).
	const renderSystemPrompt = (messages: Context["messages"]): string => outboundSystemPrompt({
		queryModel, bridgeConfig, systemPrompt: getCurrentSystemPrompt(messages), systemPromptOrigin: systemPromptOrigin(messages, options),
	}).prompt;
	const systemNotes = systemPromptNotes(context.messages, renderSystemPrompt);
	const fresh: FreshQuery = {
		model, context, promptContext, continuesFailedReply, options, laneId, releaseEphemeralLane, stream, timing, cwd, lastMsg, router, rotationState, account,
		queryModel, attemptCtx, attemptBuffer, mcpTools, customToolNameToPi, bridgeConfig, providerSettings, claudeExecutable,
		claudeExecutablePreflight, accountScope, cursorBeforeSync, systemNotes, renderSystemPrompt,
	};
	// A forked rebuild awaits the SDK: by then the request may be cancelled, or
	// a session shutdown may have ended its lane (a new context replaced this
	// request's).
	const requestEnded = (): boolean => options?.signal?.aborted === true || peekCtx() !== attemptCtx;
	const synced = syncSharedSession(promptContext.messages, cwd, customToolNameToSdk, queryModel.id, accountScope, {
		cancelled: requestEnded,
		customToolNameToPi,
		systemNotes,
	});
	if (!(synced instanceof Promise)) return startFreshQuery(fresh, synced);
	awaitForkedRebuild(fresh, synced, requestEnded);
	return stream;
}

/** Where the system prompt Pi's system messages in `messages` render came from. */
function systemPromptOrigin(messages: Context["messages"], options: SimpleStreamOptions | undefined): SystemPromptOrigin {
	const sections = getCurrentSystemMessage(messages)?.sections;
	return { preamble: sections && (sections.preamble ?? ""), sessionId: options?.sessionId, cacheRetention: options?.cacheRetention };
}

/** A fresh request's setup, handed from streamRequestInLane to the code that
 *  starts its query once the Claude session is synced. */
interface FreshQuery {
	model: Model<any>;
	context: Context;
	options: SimpleStreamOptions | undefined;
	laneId: string | undefined;
	releaseEphemeralLane: () => void;
	stream: AssistantMessageEventStream;
	timing: RequestTiming | undefined;
	cwd: string;
	lastMsg: Context["messages"][number] | undefined;
	/** `context` plus a prompt of the bridge's own, which only the sync and
	 *  the prompt see (FAILED_REPLY_RETRY_PROMPT); else `context`. */
	promptContext: Context;
	continuesFailedReply: boolean;
	router: ReturnType<typeof resolveClaudeAccountRouter>;
	rotationState: RotationRequestState;
	account: ClaudeAccountRoute | undefined;
	queryModel: Model<any>;
	attemptCtx: QueryContext;
	attemptBuffer: RetryEventBuffer | undefined;
	mcpTools: ReturnType<typeof resolveMcpTools>["mcpTools"];
	customToolNameToPi: ReturnType<typeof resolveMcpTools>["customToolNameToPi"];
	bridgeConfig: ReturnType<typeof loadConfig>;
	providerSettings: NonNullable<ReturnType<typeof loadConfig>["provider"]>;
	claudeExecutable: ReturnType<typeof resolveClaudeExecutable>;
	claudeExecutablePreflight: ReturnType<typeof preflightClaudeExecutable> | undefined;
	accountScope: ReturnType<typeof accountSessionScope>;
	cursorBeforeSync: number | null;
	systemNotes: SystemNotes;
	renderSystemPrompt: (messages: Context["messages"]) => string;
}

/**
 * A forked rebuild (session-persistence.ts rebuildFromNativePrefix) awaits
 * the SDK, so the request's query starts once it settles; every other sync
 * returns at once and the query starts synchronously, as before. Meanwhile
 * the lane reads as in use (laneInUse), so neither a reload nor the request's
 * own ephemeral release mistakes it for idle. With no query to end the
 * request, the ways it can end without one end it here: cancelled meanwhile
 * (ended as aborted and marked for rebuild, as an abort does), the lane
 * ended by a session shutdown, or a throw. `requestEnded` is asked again
 * right before the query starts, because the sync's own last check runs
 * before its write and a microtask boundary separates its result from this
 * continuation: a sync that completed is then kept on disk (the old file
 * stays as the sync left it), but no query starts in a lane that is gone.
 */
function awaitForkedRebuild(fresh: FreshQuery, synced: Promise<SyncResult>, requestEnded: () => boolean): void {
	const { attemptCtx, attemptBuffer, laneId, releaseEphemeralLane } = fresh;
	attemptCtx.forkSyncPending = true;
	const endRequest = (errorMessage: string): void => {
		attemptBuffer?.commit();
		endStreamForFailure(attemptCtx, { errorMessage });
		releaseEphemeralLane();
	};
	void synced
		.then((syncResult) => runInRequestLane(laneId, () => {
			attemptCtx.forkSyncPending = false;
			if (!syncResult.cancelled && !requestEnded()) {
				startFreshQuery(fresh, syncResult);
				return;
			}
			const when = syncResult.cancelled ? "during" : "after";
			if (peekCtx() !== attemptCtx) {
				debug(`provider: the lane ended ${when} the forked rebuild; no query started`);
				endRequest("Claude bridge: the Pi session ended before its Claude session was ready.");
				return;
			}
			debug(`provider: request cancelled ${when} the forked rebuild; no query started`);
			fresh.timing?.noteSync(syncResult.sync, false);
			attemptCtx.abortRequested = true;
			markSessionForRebuild({ reason: "abort", forceRotate: true });
			endRequest(ABORTED_MESSAGE);
		}))
		.catch((error) => runInRequestLane(laneId, () => {
			attemptCtx.forkSyncPending = false;
			debug(`provider: forked rebuild or query setup failed: ${parseErrorShape(error)}`);
			endRequest(error instanceof Error ? error.message : String(error));
		}));
}

/** The rest of a fresh request once its Claude session is synced: build and
 *  start the query, and wire its stream, abort and teardown. */
function startFreshQuery(fresh: FreshQuery, syncResult: SyncResult): AssistantMessageEventStream {
	const {
		model, context, promptContext, continuesFailedReply, options, laneId, releaseEphemeralLane, stream, timing, cwd, lastMsg, router, rotationState, account,
		queryModel, attemptCtx, attemptBuffer, mcpTools, customToolNameToPi, bridgeConfig, providerSettings, claudeExecutable,
		claudeExecutablePreflight, accountScope, cursorBeforeSync, systemNotes, renderSystemPrompt,
	} = fresh;
	const { sessionId: resumeSessionId, promptStart } = syncResult;
	timing?.noteSync(syncResult.sync, Boolean(resumeSessionId));
	// A FOREIGN-conversation query (conversation-fingerprint mismatch against
	// the shared record — a subagent-shaped request arriving while the parent
	// is IDLE,) runs as a clean one-shot (no resume, prompt is the trailing
	// message) with a hands-off treatment below: never persist over the
	// module-level record, never mark it for rebuild. The flag also rides the
	// QueryContext so the mismatch/abort/teardown paths that mutate the record
	// OUTSIDE this closure (reportToolResultMismatch, the cursor advances in
	// tool-result-callback.ts) observe the same non-claim.
	const foreignContext = syncResult.foreignContext === true;
	if (foreignContext) ctx().detachedFromSharedSession = true;
	// Identity anchor stamped onto every record this outermost query persists,
	// so the record created by a Case-1 clean start is protected from the very
	// next idle-window foreign query.
	const conversationFp = foreignContext ? undefined : conversationFingerprint(context.messages);
	const promptMessages = promptContext.messages.slice(promptStart);
	// A session that holds Pi's later system messages as notes keeps the
	// system prompt Pi's leading system messages render; one created before
	// notes gets Pi's current prompt and no notes (SessionState.systemNotes).
	// A foreign one-shot imports no history, so it has nowhere to hold notes.
	const noted = !foreignContext && (!resumeSessionId || getSharedSession()?.systemNotes === true);
	if (noted) attemptCtx.systemNotesFor = (messages) => systemPromptNotes(messages, renderSystemPrompt);
	const promptNotes = noted ? systemNotes : undefined;
	const promptBlocks = extractUserPromptBlocks(promptMessages, promptNotes);
	let promptText = extractUserPrompt(promptMessages, promptNotes) ?? "";

	// Guard: a prompt with no usable content means the last context message
	// isn't a user message (or the batch was all-empty — joined batches turn ""
	// into "\n\n", so test the trimmed text, not truthiness). Should never
	// happen — dump diagnostics if it does.
	if (!promptText.trim() && !promptBlocks) {
		diagDump("empty_prompt", {
			contextLength: context.messages.length,
			lastMsgRole: lastMsg?.role,
			activeQueryExists: ctx().activeQuery !== null,
			cursorBeforeSync,
			promptStart,
			promptRoles: promptMessages.map((m) => m.role).join(" "),
			sharedSession: (() => {
				const activeSession = getSharedSession();
				return activeSession ? { sessionId: activeSession.sessionId.slice(0, 8), cursor: activeSession.cursor } : null;
			})(),
			messageRoles: context.messages.map((m, i) => `[${i}]${m.role}`).join(" "),
		});
		noteAnomaly("empty_prompt");
		// Recover: use a continuation prompt so the SDK doesn't send an empty text block
		promptText = "[continue]";
	}

	const prompt = queryPrompt(promptText, promptBlocks);
	const servedTools = mcpTools.length > 0
		? new ServedToolServer(MCP_SERVER_NAME, mcpTools, (tool) => mcpToolHandler(tool, attemptCtx), {
			redefinitionBlocked: (name) => attemptCtx.calls.awaitsInvocation(name),
			callFinished: (toolUseId) => {
				attemptCtx.timing?.phase("handlerAnswered");
				return attemptCtx.settleInvocations([toolUseId]);
			},
		})
		: null;
	attemptCtx.servedTools = servedTools;
	attemptCtx.servedToolNameToPi = customToolNameToPi;
	if (servedTools) markAuthoritativeManifest(customToolNameToPi);
	const mcpServers = servedTools ? { [MCP_SERVER_NAME]: servedTools.config } : undefined;
	// Pure SDK query-option assembly — see buildClaudeQueryOptions for the
	// connector, system-prompt, setting-source, effort, and env rationale.
	const systemMessages = noted ? context.messages.slice(0, leadingSystemCount(context.messages)) : context.messages;
	// A fork request's system messages are Pi's, from before any
	// before_agent_start handler projected the prompt its session's query sent
	// (pi-sessions.ts piMainPromptEvidence): it sends that query's prompt,
	// which Claude's cache of the conversation starts with.
	const modelKey = `${queryModel.provider}/${queryModel.id}`;
	const inherited = inheritedSystemPrompt(laneId);
	const built = buildClaudeQueryOptions({
		cwd,
		requestedModel: model,
		queryModel,
		account,
		bridgeConfig,
		systemPrompt: getCurrentSystemPrompt(systemMessages),
		systemPromptOrigin: systemPromptOrigin(systemMessages, options),
		...(inherited?.model === modelKey ? { inheritedSystemPrompt: inherited.prompt } : {}),
		reasoning: options?.reasoning,
		resumeSessionId,
		mcpServers,
		claudeExecutable,
	});
	const { queryOptions } = built;
	noteSentSystemPrompt({ prompt: built.systemPrompt, model: modelKey });

	debug("provider: fresh query",
		`model=${queryModel.id} requested=${model.id} msgs=${context.messages.length} tools=${mcpTools.length}`,
		`resume=${resumeSessionId?.slice(0, 8) ?? "none"} effort=${built.effort ?? "default"} account=${account?.label ?? "legacy"}`,
		`fallback=${built.fallbackModel ?? "none"}`,
		`systemPrompt=${built.systemPromptSource} strictMcp=true fastMode=${providerSettings.fastMode === true} connectors=${built.enableCloudMcp}`,
		`claudeExec=${claudeExecutablePreflight ? `${claudeExecutablePreflight.fileType}:${claudeExecutablePreflight.path}` : "sdk-default"}`,
		`prompt=${contentShape(promptBlocks ?? promptText)}`);

	// 3. Start SDK query and claim it for this context
	let wasAborted = false;
	let streamIdleTimedOut = false;
	let retryRequested = false;
	let retryFailure: ClaudeAttemptFailure | undefined;
	const createdSessionId = queryOptions.sessionId;
	if (createdSessionId) ownSession(createdSessionId, cwd, accountScope.claudeConfigDir, { creating: true });
	journalLaneSessions(laneId);
	const sdkQuery = startSdkQuery({ prompt, options: queryOptions });
	ctx().activeQuery = sdkQuery;
	const runsSessionId = queryOptions.resume ?? createdSessionId;
	ctx().claudeSession = runsSessionId ? { sessionId: runsSessionId, cwd, ...accountScope } : undefined;
	const queryClosed = noteQueryRunning();
	timing?.noteQuery();

	// 4. Capture context for abort handling
	const abortCtx = ctx();
	// Failure metadata from consumeQuery survives an iterator throw. The catch
	// below reuses it instead of re-classifying it; see the C5 note.
	const attemptFailure: { failure?: ClaudeAttemptFailure } = {};
	// A foreign-conversation one-shot must never write the module-level shared
	// session: its completion/failure handlers would overwrite the PARENT's
	// record with the one-shot's session id and cursor.
	// The digest a record persisted at `cursor` must carry (history-digest.ts):
	// the one this query's claim (its starting context or latest accepted
	// callback) or the live record bound to that cursor. Anything else is not
	// known to be Claude's, so it vouches for nothing.
	const persistedHistoryDigest = (cursor: number): string => {
		if (cursor === abortCtx.latestCursor && abortCtx.latestCursorDigest) return abortCtx.latestCursorDigest;
		const active = getSharedSession();
		if (active && cursor === active.cursor && active.historyDigest) return active.historyDigest;
		return UNVERIFIED_HISTORY_DIGEST;
	};
	// The reply still to be delivered through the live Pi stream: Pi appends
	// it at the persisted cursor (finalizeCurrentStream sends terminalMessage,
	// which also drops calls whose arguments never finished). None once a
	// failure ended the stream: Pi's copy is then an error message.
	const deliveredReplyDigest = (): string | undefined => {
		const output = abortCtx.turnOutput;
		if (!output) return undefined;
		// A surfaced failure already sent Pi an error message, which the import
		// skips: the reply Claude holds there projects to nothing.
		if (!abortCtx.currentPiStream) return output.stopReason === "error" || output.stopReason === "aborted" ? historyDigest([]) : undefined;
		return deliveredAssistantDigest(terminalMessage(abortCtx, { prunePartialCalls: false }).message);
	};
	const persistSession = (next: SessionState | null): void => {
		if (foreignContext || abortCtx.detachedFromSharedSession) return;
		// A query Claude Code never named a session for falls back to the
		// record's id, which an inherited record has from the session it came
		// from: as this session's own record, a rebuild would rewrite that
		// transcript in place. The inherited record stays as it was.
		const live = getSharedSession();
		if (next && live?.inherited && next.sessionId === live.sessionId) return;
		if (next && noted) next = { ...next, systemNotes: true };
		const restartPending = Boolean(abortCtx.restartRequest);
		let replaced = next;
		// A mid-query user message the ledger could not identify is owned by
		// the rebuild, as is history rewritten under Claude mid-query; a
		// completed query's fresh record must not erase either mark.
		if (Boolean(next) && (abortCtx.piHistoryReplaced || restartPending || abortCtx.userInputNeedsRebuild || abortCtx.priorHistoryRewritten || abortCtx.systemNoteUndelivered)) {
			const rebuildReason: RebuildMark = (next?.needsRebuild && next.rebuildReason) ||
				(abortCtx.piHistoryReplaced || restartPending ? "history-replaced" : abortCtx.userInputNeedsRebuild ? "user-unresolved"
					: abortCtx.priorHistoryRewritten ? "history-rewritten" : "system-note-undelivered");
			replaced = { ...next, needsRebuild: true, rebuildReason };
			if (restartPending) replaced.forceRotate = true;
		}
		if (replaced && replaced.historyDigest === undefined) {
			if (replaced.needsRebuild) {
				// Owed a rebuild: vouch for nothing, so even a lost mark cannot
				// reopen warm reuse of a history Claude may not hold.
				replaced = { ...replaced, historyDigest: UNVERIFIED_HISTORY_DIGEST, trailingAssistantDigest: UNVERIFIED_HISTORY_DIGEST };
			} else {
				const reply = deliveredReplyDigest();
				replaced = { ...replaced, historyDigest: persistedHistoryDigest(replaced.cursor), ...(reply ? { trailingAssistantDigest: reply } : {}) };
			}
		}
		// A record this query wrote names where the transcript then ends; one
		// it saw no reply in names nothing, so the next REUSE checks nothing.
		if (replaced && abortCtx.transcriptLeaf) replaced = { ...replaced, transcriptLeaf: abortCtx.transcriptLeaf };
		setSharedSession(Boolean(replaced) && Boolean(conversationFp) ? { conversationFingerprint: conversationFp, ...replaced } : replaced);
	};
	const markRebuildForThisQuery = (opts: { reason: RebuildMark; forceRotate?: boolean }): void => {
		if (foreignContext || abortCtx.detachedFromSharedSession) return;
		markSessionForRebuild(opts);
	};
	// Pi can send the next prompt within milliseconds of an abort, long before
	// this query's iterator settles. Left in the lane, this context would take
	// that prompt as a steer and drop it with the aborted query, so it leaves
	// now. The rotation mark comes first because the next prompt syncs the
	// session synchronously; after the hand-off this query's late teardown must
	// not touch the record the replacement owns.
	const quarantine = (reason: "abort" | "idle-timeout"): void => {
		markRebuildForThisQuery({ reason, forceRotate: true });
		detachContext(abortCtx);
		abortCtx.detachedFromSharedSession = true;
	};
	// A failure that ended, as an error, the message of a request delivering
	// tool results this query took: Pi's auto-retry of it continues the turn
	// (QueryContext.failedCallback). The mark goes on the lane's current
	// context, which a quarantine has already replaced, unless a newer query
	// owns the lane by then.
	const noteFailedCallback = (ending: FailureEnding): void => {
		if (ending !== "error" || abortCtx.callbackResultIds.size === 0 || abortCtx.sessionEnded) return;
		const current = peekCtx();
		if (!current || (current !== abortCtx && (current.activeQuery !== null || current.forkSyncPending))) return;
		current.failedCallback = { toolCallIds: new Set(abortCtx.callbackResultIds) };
		debug(`provider: a failure ended the reply to tool result(s) ${[...abortCtx.callbackResultIds].join(",")}; Pi's retry of it continues the turn`);
	};
	//  invariant: a deferred (mid-query) user message may be dropped only
	// LOUDLY — the cursor already advanced over it on the promise of replay.
	// Callers that keep a session record after a non-empty drop must persist it
	// with needsRebuild so the next turn re-imports the steers from Pi history.
	// A drop at "abort" or "abort-completion" is expected cleanup: the abort
	// marks the record for a rotated rebuild, which re-imports the steers from
	// Pi history. A drop at any other site loses a steer Claude never answered.
	const dropDeferredUserMessages = (site: string, undelivered?: DeferredUserMessage): DeferredUserMessage[] => {
		const dropped = [...(undelivered !== undefined ? [undelivered] : []), ...abortCtx.deferredUserMessages];
		abortCtx.deferredUserMessages = [];
		if (dropped.length > 0) {
			diagDump("deferred_user_messages_dropped", summarizeDroppedUserMessages(site, dropped));
			if (site !== "abort" && site !== "abort-completion") noteAnomaly("deferred_user_messages_dropped");
		}
		return dropped;
	};
	let accountFailureRecorded = false;
	const recordAttemptFailure = (failure: ClaudeAttemptFailure): void => {
		// Rate-limit failures carry rateLimitInfo and were already recorded via
		// router.recordRateLimit in consumeQuery.
		if (
			accountFailureRecorded || !account || !router || !failure.kind ||
			failure.rateLimitInfo || wasAborted || options?.signal?.aborted
		) return;
		safeRouterCall("recordFailure", () => router.recordFailure(account.profileId, failure.kind!, queryModel.id));
		accountFailureRecorded = true;
	};

	const requestAbort = () => {
		// A deferred continuation replaces sdkQuery as the live child.
		abortSdkQuery(abortCtx.activeQuery ?? sdkQuery);
	};

	// Decide whether a classified failure may be replayed on the next profile.
	// Records the failure with the router either way (a post-output failure is
	// not replayable but the next prompt's routing should still avoid the
	// unhealthy account). The buffer's own committed flag backs up the context
	// flag in case the two ever disagree. Shared by the stream-idle watchdog and
	// the completion/error handlers below.
	const requestRotation = (failure: ClaudeAttemptFailure): boolean => {
		recordAttemptFailure(failure);
		const committed = abortCtx.committedOutput || attemptBuffer?.hasCommittedOutput === true;
		// A retry would start a query of a session that ended, in a lane nothing
		// can call back into.
		const eligible = Boolean(account && router && failure.kind && !committed && !wasAborted && !options?.signal?.aborted && !abortCtx.sessionEnded && rotationState.attempts < MAX_ROTATION_ATTEMPTS);
		debug("provider: account rotation decision", JSON.stringify({
			eligible,
			account: account?.label,
			kind: failure.kind,
			committedOutput: committed,
			wasAborted,
			signalAborted: options?.signal?.aborted === true,
			attempts: rotationState.attempts,
		}));
		if (!eligible || !account || !router || !failure.kind) return false;
		rotationState.excludedProfileIds.add(account.profileId);
		retryRequested = true;
		retryFailure = failure;
		attemptBuffer?.discard();
		abortCtx.currentPiStream = null;
		debug(`provider: rotating account after ${failure.kind}, from=${account.label}, attempt=${rotationState.attempts}`);
		return true;
	};

	const streamIdleTimeoutMs = streamIdleTimeoutMsFromEnv();
	const streamIdleWatchdog = streamIdleTimeoutMs > 0
		? createStreamIdleWatchdog({
			getState: () => ({
				activeQuery: abortCtx.activeQuery,
				currentPiStream: abortCtx.currentPiStream,
				turnOutput: abortCtx.turnOutput,
				waitingToolCalls: abortCtx.calls.waiting.size,
				resultSeen: abortCtx.resultSeen,
			}),
			onTimeout: ({ idleMs, timeoutMs }) => {
				if (streamIdleTimedOut || wasAborted || options?.signal?.aborted || !abortCtx.activeQuery) return;
				streamIdleTimedOut = true;
				dropDeferredUserMessages("stream-idle-timeout");
				quarantine("idle-timeout");
				const errorMessage = buildStreamIdleTimeoutErrorMessage(timeoutMs);
				debug("provider: stream idle timeout", `model=${queryModel.id}`, `timeout=${timeoutMs}`, `idle=${idleMs}`);
				// This query's rebuild was owed to the previous query's stall, and
				// the API has not responded to it either: a retry would rebuild the
				// same history into another session and wait the same way. No
				// account rotation and no rate-limit event either, since both retry.
				if (syncResult.sync.path === "rebuild" && syncResult.sync.mark === "idle-timeout" && !abortCtx.apiResponded) {
					debug("provider: second stream idle timeout in a row with no API response; ending the request without a retryable error");
					abortCtx.handledTerminalError = true;
					noteAnomaly("stream_idle_repeated");
					endStreamForFailure(abortCtx, {
						errorMessage: REPEATED_STALL_ERROR_MESSAGE,
						notice: `stream idle timeout after ${formatDurationShort(timeoutMs)}, twice in a row`,
						fields: { streamIdleTimeoutMs: timeoutMs },
					});
					requestAbort();
					return;
				}
				const idleFailure: ClaudeAttemptFailure = { kind: "network", message: errorMessage };
				// A managed attempt that went idle before ANY visible output can move
				// to the next profile instead of surfacing the timeout. The idle
				// specifics (needsRebuild/forceRotate, killing the child) stay here;
				// eligibility and retry bookkeeping are requestRotation's. A deferred
				// continuation never rotates: the original prompt already completed.
				if (abortCtx.activeQuery === sdkQuery && requestRotation(idleFailure)) {
					requestAbort();
					return;
				}
				abortCtx.handledTerminalError = true;
				emitRateLimitEvent({
					idleMs,
					model: queryModel.id,
					provider: queryModel.provider,
					rateLimitType: "stream_idle",
					reason: "Claude Code stream idle timeout",
					retryAfterMs: STREAM_IDLE_BACKOFF_HINT_MS,
					source: "claude-bridge",
					status: "rejected",
					timeoutMs,
				});
				const idle = `stream idle timeout after ${formatDurationShort(timeoutMs)}`;
				noteAnomaly("stream_idle_timeout");
				const ending = endStreamForFailure(abortCtx, {
					errorMessage,
					notice: idle,
					fields: { rateLimitType: "stream_idle", retryAfterMs: STREAM_IDLE_BACKOFF_HINT_MS, streamIdleTimeoutMs: timeoutMs },
				});
				// Only an error can be retried, by Pi's own auto-retry, which shows
				// its own notice when it does; Pi shows the turn's error. A kept
				// reply was reported by the ender; a cancelled request needs no
				// report.
				noteFailedCallback(ending);
				if (ending !== "error" && ending !== "held") {
					debug(`provider: stream idle timeout ended the request as ${ending}; no retry follows`);
				}
				requestAbort();
			},
			timeoutMs: streamIdleTimeoutMs,
		})
		: null;
	if (streamIdleWatchdog) {
		activeStreamIdleWatchdogs.set(abortCtx, streamIdleWatchdog);
		streamIdleWatchdog.refresh();
	}
	// Runs in the ABORTER's async context (AbortSignal listeners do not inherit
	// AsyncLocalStorage), so re-enter this request's lane explicitly: the
	// mismatch report marks the shared record of whatever lane is current.
	const onAbort = () => runInRequestLane(laneId, () => {
		// Several signals can reach it (one per Pi run the query spans).
		if (wasAborted) return;
		wasAborted = true;
		abortCtx.abortRequested = true;
		// An aborted query must not replay its deferred messages later.
		dropDeferredUserMessages("abort");
		reportToolResultMismatch(abortCtx, "abort", cwd, {
			expectedInterruption: true,
			forceRotate: true,
		});
		const drained = abortCtx.calls.drain("abort");
		if (drained > 0) debug(`provider: abort drained ${drained} waiting MCP handler(s) as errors`);
		abortCtx.calls.queued.clear();
		requestAbort();
		quarantine("abort");
	});
	// This request's signal, and (in the tool-result path) the signal of every
	// later provider call that joins this query, cancel it.
	abortCtx.onRequestAbort = onAbort;
	abortCtx.listenForAbort(options?.signal);

	// Ends the Pi message for `failure`; a cancelled request ends as aborted
	// (endStreamForFailure decides that, from the query's own state).
	const surfaceFailure = (failure: ClaudeAttemptFailure): void => {
		attemptBuffer?.commit();
		if (failure.rateLimitInfo) {
			// Managed rate-limit that will NOT rotate — this is the single place its
			// event + toast are emitted.
			const info = failure.rateLimitInfo;
			const resetAt = rateLimitResetFromInfo(info);
			const resetAtMs = rateLimitResetMs(info);
			emitRateLimitEvent({
				model: queryModel.id, provider: queryModel.provider, rateLimitType: rateLimitTypeFromInfo(info),
				reason: failure.message, resetAt,
				...(Number.isFinite(resetAtMs) ? { resetAtMs } : {}),
				source: "claude-bridge", status: "rejected",
			});
			if (claimRateLimitNotice("rejected", rateLimitTypeFromInfo(info), resetAtMs ?? resetAt)) {
				safeNotify(`${RATE_LIMIT_TOKEN} Claude ${failure.message} — resets ${formatResetTimestamp(resetAtMs ?? resetAt)}`, "warning");
			}
		}
		// Without an account router, a rejected rate limit only toasted: if the
		// attempt then failed some other way, the limit is still the cause.
		const rejection = account ? undefined : abortCtx.rateLimitRejection;
		const errorMessage = rejection && failure.message !== ABORTED_MESSAGE ? rejectedLimitFailureMessage(rejection, failure.message) : failure.message;
		noteFailedCallback(endStreamForFailure(abortCtx, { errorMessage }));
	};

	// Background consumer — runs until this attempt's query ends. Before any
	// visible output, a classified failure on a managed attempt is replayed once
	// on each remaining profile; after output/connector dispatch, replay is
	// forbidden and the failure surfaces.
	// The handlers below use the CAPTURED abortCtx, never the live ctx(): once a
	// quarantine (abort, stream-idle timeout) hands the lane to a new context,
	// this query still ends later, and live-ctx handlers would mutate the next
	// query's turn state and stream and skip this query's own teardown.
	let reentryStream = stream;
	consumeQuery(sdkQuery, abortCtx, customToolNameToPi, queryModel, bridgeConfig, () => wasAborted, account, router, attemptFailure)
		.then(async ({ capturedSessionId, failure, childSettled: firstChildSettled }) => {
			if (Boolean(abortCtx.restartRequest)) return;
			debug(`provider: consumeQuery completed, stopReason=${abortCtx.turnOutput?.stopReason}, failure=${failure?.kind ?? "none"}, aborted=${wasAborted}`);
			if (streamIdleTimedOut) {
				dropDeferredUserMessages("stream-idle-timeout-completion");
				debug(`provider: stream idle timeout ${retryRequested ? "queued account rotation" : "already surfaced"}; skipping normal completion`);
				return;
			}

			// --- Abort detection in normal completion path ---
			if (wasAborted || options?.signal?.aborted) {
				markRebuildForThisQuery({ reason: "abort", forceRotate: true });
				dropDeferredUserMessages("abort-completion");
				debug(`provider: abort detected, marked sharedSession needsRebuild + forceRotate`);
				surfaceFailure({ message: ABORTED_MESSAGE });
				return;
			}

			// --- Failure held by consumeQuery ---
			if (failure) {
				if (requestRotation(failure)) return;
				// Not replayable (legacy, post-output, unclassified, or attempts
				// exhausted): surface an explicit error — unless the usage-limit path
				// already did — and persist the session record: the child session
				// advanced through this query, so dropping it would force a full
				// rebuild next turn. But NEVER run the deferred-replay loop from
				// here — surfacing ended the Pi stream, so a continuation query's
				// output would be invisible while its tool side effects still
				// execute. Deferred user input is dropped LOUDLY, and when steers
				// were dropped the record is marked needsRebuild: the cursor already
				// advanced over them on the promise of replay, so a plain REUSE next
					// turn would silently lose them forever.
				if (!abortCtx.handledTerminalError) surfaceFailure(failure);
				const droppedSteers = dropDeferredUserMessages("terminal-failure");
				const activeSession = getSharedSession();
				const failedSessionId = capturedSessionId ?? activeSession?.sessionId;
				if (failedSessionId) {
					const cursor = Math.max(context.messages.length, abortCtx.latestCursor, activeSession?.cursor ?? 0);
					debug(`provider: terminal failure, persisting session=${failedSessionId.slice(0, 8)}, cursor=${cursor}, account=${account?.label ?? "legacy"}, droppedSteers=${droppedSteers.length}`);
					// A failed continuation of a failed reply left its prompt in the
					// transcript: the next retry rebuilds, so the prompt is there once.
					const rebuildReason: RebuildMark | undefined = droppedSteers.length > 0 ? "dropped-steers" : continuesFailedReply ? "failed-reply-retry" : undefined;
					persistSession({ sessionId: failedSessionId, cursor, cwd, ...accountScope, ...(rebuildReason ? { needsRebuild: true, rebuildReason } : {}) });
				}
				return;
			}

			// --- Capture session ID ---
			const activeSession = getSharedSession();
			const sessionId = capturedSessionId ?? activeSession?.sessionId;
			if (sessionId) {
				const cursor = Math.max(context.messages.length, abortCtx.latestCursor, activeSession?.cursor ?? 0);
				debug(`provider: query done, session=${sessionId.slice(0, 8)}, cursor=${cursor}, account=${account?.label ?? "legacy"}`);
				// Fresh record on purpose: a transient mid-turn needsRebuild/forceRotate
				// must not survive a completed query and force a rebuild next turn.
				persistSession({ sessionId, cursor, cwd, ...accountScope });
			}
			// The failure branch above returned, so reaching here means success.
			if (account && router) safeRouterCall("recordSuccess", () => router.recordSuccess(account.profileId, options?.sessionId));

			// --- Replay deferred user messages as continuation queries ---
			// A continuation resumes the session the last query wrote. If that
			// query's child hung after its result, it was closed; the continuation
			// starts once the child is gone, never beside it.
			let childSettled = firstChildSettled;
			try {
				while (abortCtx.deferredUserMessages.length > 0 && !wasAborted && !Boolean(abortCtx.restartRequest)) {
					if (childSettled) {
						debug("provider: waiting for the hung Claude Code child to exit before the continuation resumes its session");
						await childSettled;
						childSettled = undefined;
						continue;
					}
					const steer = abortCtx.deferredUserMessages.shift()!;
					const steerShape = contentShape(steer.blocks ?? steer.text);
					debug(`provider: replaying deferred user message: ${steerShape}`);
					abortCtx.prepareContinuation();
					// What Claude has completed so far outlives a failure of this
					// continuation (endStreamForFailure), and the continuation may
					// repeat it (queryBlocks).
					markContinuationStart(abortCtx);

					// A foreign one-shot has no claim on the shared record: its steers
					// continue ITS OWN child session, never --resume the parent's.
					const resumeId = foreignContext ? capturedSessionId : getSharedSession()?.sessionId;
					if (!resumeId) {
						debug(`WARNING: no session to resume for deferred message, dropping`);
						// No record survives here (no session id), so the next turn
						// rebuilds from Pi history anyway — but the drop is still diagnosed.
						dropDeferredUserMessages("continuation-no-resume-id", steer);
						break;
					}

					// Claude Code refuses a session id alongside resume.
					const { sessionId: _freshSessionId, ...resumable } = queryOptions;
					const contOptions = { ...resumable, resume: resumeId, ...makeCliDebugOptions("continuation") };
					const contQuery = startSdkQuery({ prompt: queryPrompt(steer.text, steer.blocks), options: contOptions });
					abortCtx.activeQuery = contQuery;
					abortCtx.timing?.noteQuery();

					debug(`provider: continuation query, model=${queryModel.id}, resume=${resumeId.slice(0, 8)}, account=${account?.label ?? "legacy"}, prompt=${steerShape}`);

					try {
						const continuation = await consumeQuery(contQuery, abortCtx, customToolNameToPi, queryModel, bridgeConfig, () => wasAborted, account, router);
						childSettled = continuation.childSettled;
						if (Boolean(abortCtx.restartRequest)) break;
						if (continuation.failure) {
							// Continuations never rotate: the original prompt already
							// committed on this account.
							recordAttemptFailure(continuation.failure);
							if (!abortCtx.handledTerminalError) surfaceFailure(continuation.failure);
							// The shifted steer may never have reached the child, and any
							// remaining ones certainly did not — the record must rebuild so
							// they re-import from Pi history.
							if (dropDeferredUserMessages("continuation-failure", steer).length > 0) {
								markRebuildForThisQuery({ reason: "dropped-steers" });
							}
							break;
						}
						const activeSession = getSharedSession();
						const sid = continuation.capturedSessionId ?? activeSession?.sessionId;
						if (sid) {
							persistSession({ sessionId: sid, cursor: activeSession?.cursor ?? 0, cwd, ...accountScope });
						}
					} catch (contError) {
						if (Boolean(abortCtx.restartRequest)) break;
						debug(`provider: continuation query error:`, contError);
						const continuationFailure: ClaudeAttemptFailure = {
							kind: classifyClaudeFailure(contError),
							message: contError instanceof Error ? contError.message : String(contError),
						};
						recordAttemptFailure(continuationFailure);
						if (!abortCtx.handledTerminalError) surfaceFailure(continuationFailure);
						// Apply the same rebuild rule as the failure branch above.
						if (dropDeferredUserMessages("continuation-error", steer).length > 0) {
							markRebuildForThisQuery({ reason: "dropped-steers" });
						}
						break;
					} finally {
						closeSdkQuery(contQuery);
					}
				}
			} finally {
				// Guarantees restoration even if contQuery() throws synchronously
				abortCtx.activeQuery = sdkQuery;
			}

			// Cancelled while a continuation ran: the request did not complete.
			if (abortCtx.requestAborted()) {
				debug("provider: request cancelled during deferred replay; ending the Pi message as aborted");
				surfaceFailure({ message: ABORTED_MESSAGE });
				return;
			}
			finalizeCurrentStream(abortCtx.turnOutput?.stopReason, abortCtx);
		})
		.catch((error) => {
			if (Boolean(abortCtx.restartRequest)) return;
			debug(`provider: query error, model=${queryModel.id}, aborted=${Boolean(options?.signal?.aborted)}, error=`, error);
			const suppressDuplicateError = abortCtx.handledTerminalError || (streamIdleTimedOut && !retryRequested);
			if (wasAborted || options?.signal?.aborted) {
				markRebuildForThisQuery({ reason: "abort", forceRotate: true });
			}
			// a record kept past this error with steers behind its cursor
			// must rebuild so they re-import from Pi history. (The non-abort
			// surface path below replaces the record with null, which rebuilds too.)
			if (dropDeferredUserMessages("query-error").length > 0) {
				markRebuildForThisQuery({ reason: "dropped-steers" });
			}
			if (suppressDuplicateError || retryRequested) {
				debug("provider: suppressing duplicate query error after terminal handling");
				return;
			}
			// Prefer the failure metadata consumeQuery held before the throw: a
			// rejected rate_limit_event followed by the iterator throwing was
			// re-classified here WITHOUT its rateLimitInfo, so recordAttemptFailure
			// recorded a second failure on top of the recordRateLimit the event
			// already taught the router — a double-counted cooldown.
			const failure: ClaudeAttemptFailure = attemptFailure.failure?.rateLimitInfo
				? attemptFailure.failure
				: {
					kind: classifyClaudeFailure(error),
					message: error instanceof Error ? error.message : String(error),
				};
			if (requestRotation(failure)) return;
			if (!wasAborted && !options?.signal?.aborted) persistSession(null);
			surfaceFailure(failure);
		})
		.finally(() => {
			streamIdleWatchdog?.dispose();
			activeStreamIdleWatchdogs.delete(abortCtx);
			// A held failure (E3) keeps its lane busy for other conversations
			// (requestLaneFor); a cancelled run drops it and frees the lane.
			abortCtx.dropHeldFailureOnAbort(releaseEphemeralLane);
			// No signal of this query may cancel a later one.
			abortCtx.stopListeningForAbort();
			if (abortCtx.onRequestAbort === onAbort) abortCtx.onRequestAbort = null;
			// A pending restart's callback may carry its own Pi signal (the query
			// can span Pi runs); an abort there cancels the restart.
			const signalAborted = options?.signal?.aborted || abortCtx.restartRequest?.options?.signal?.aborted;
			const cause = toolCallDrainCause({ wasAborted, signalAborted, historyRestart: Boolean(abortCtx.restartRequest), streamIdleTimedOut });
			teardownQuery(abortCtx, sdkQuery, cause, cwd);
			closeSdkQuery(sdkQuery);
			queryClosed();
			if (createdSessionId) sessionCreated(createdSessionId);
			retireUnheldSessions(laneId);
		})
		.then(async () => {
			const restart = abortCtx.restartRequest;
			if (Boolean(restart)) {
				abortCtx.restartRequest = null;
				reentryStream = restart.stream;
				if (wasAborted || (Boolean(restart.options) && Boolean(restart.options.signal) && restart.options.signal.aborted)) {
					abortCtx.resetTurnState(restart.model);
					abortCtx.turnOutput!.stopReason = "aborted";
					abortCtx.turnOutput!.errorMessage = "Operation aborted";
					reentryStream.push({ type: "error", reason: "aborted", error: abortCtx.turnOutput! });
					reentryStream.end();
					return;
				}
				// Re-entries continue THIS lane's conversation: never re-select it
				// (requestLaneFor), which could move a fork's retry elsewhere.
				for await (const event of runInRequestLane(laneId, () => streamClaudeAgentSdkInLane(restart.model, restartContext(restart.context), restart.options, restart.timing))) reentryStream.push(event);
				reentryStream.end();
				return;
			}
			// --- Account retry re-entry ---
			// Runs AFTER teardown so the failed attempt's query state is fully
			// released. The recursive call re-enters the fresh-query path with the
			// rotation state carrying the excluded profiles; its events forward
			// into this attempt's still-unstarted Pi stream.
			if (!retryRequested) return;
			if (wasAborted || options?.signal?.aborted) {
				// An abort landed AFTER rotation was queued: requestRotation already
				// discarded the attempt buffer and nulled currentPiStream, and only
				// the retry loop below would have ended the outer stream. Skipping
				// the retry without terminating here left the consumer hanging on a
				// stream that never ends.
				debug("provider: abort after queued account retry — terminating stream without retrying");
				abortCtx.resetTurnState(model);
				updateTurnResponseModel(queryModel.id, abortCtx);
				abortCtx.turnOutput!.stopReason = "aborted";
				abortCtx.turnOutput!.errorMessage = "Operation aborted";
				reentryStream.push({ type: "error", reason: "aborted", error: abortCtx.turnOutput! });
				reentryStream.end();
				return;
			}
			debug(`provider: starting account retry after ${retryFailure?.kind ?? "failure"}; excluded=${[...rotationState.excludedProfileIds].join(",")}`);
			// The retry re-enters with Pi's context, which ends in the results this
			// query was continuing from: it continues the same way.
			if (continuesFailedReply) {
				const current = peekCtx();
				if (current) current.failedCallback = { toolCallIds: new Set(abortCtx.callbackResultIds) };
			}
			const retryStream = runInRequestLane(laneId, () => streamClaudeAgentSdkInLane(model, context, {
				...(options ?? {}),
				[ROTATION_STATE_KEY]: rotationState,
			} as BridgeStreamOptions, timing));
			// End exactly once per outcome. Ending in a `finally` ran on
			// the throw path too, BEFORE the .catch below could push its error
			// event — and EventStream.push is a silent no-op after end, so a failed
			// rotation ended the turn with no error event at all. Success ends
			// here; every throw ends in the .catch, after the error is pushed.
			for await (const event of retryStream) reentryStream.push(event);
			reentryStream.end();
		})
		.catch((error) => {
			debug("provider: re-entry pipeline failed:", error);
			const restart = abortCtx.restartRequest;
			if (Boolean(restart)) {
				abortCtx.restartRequest = null;
				reentryStream = restart.stream;
				abortCtx.resetTurnState(restart.model);
			} else {
				abortCtx.resetTurnState(model);
				updateTurnResponseModel(queryModel.id, abortCtx);
			}
			// The previous turn may already have been delivered. Re-entry errors are
			// represented by a fresh message instead of mutating that sealed object.
			abortCtx.turnOutput!.stopReason = "error";
			abortCtx.turnOutput!.errorMessage = error instanceof Error ? error.message : String(error);
			reentryStream.push({ type: "error", reason: "error", error: abortCtx.turnOutput! });
			reentryStream.end();
		})
		// After teardown and any retry pipeline: nothing else reads this lane.
		.finally(releaseEphemeralLane);

	return stream;
}

// --- Extension registration ---

export default function (pi: ExtensionAPI) {
	setExtensionApi(pi);
	logVersions();
	// Claude sessions an earlier Pi process left to delete (retirement-journal.ts).
	scheduleRetirementJournalSweep();

	const config = loadConfig(process.cwd());
	// The replacement is prompt text the user wrote: the log gets its length.
	const replacement = config.systemPrompt?.replacement;
	debug("loadConfig:", JSON.stringify(replacement === undefined ? config : { ...config, systemPrompt: { ...config.systemPrompt, replacement: `<${replacement.length} chars>` } }));
	// Registered before the disabled early return: a bridge switched off by
	// claude-bridge.json is exactly when the settings editor has to show where
	// that value came from.
	registerBridgeCommands(pi);
	if (config.enabled === false) {
		debug("provider: disabled by configuration");
		return;
	}
	// Publish the reciprocal account-host service (a local /usage probe) for the
	// companion account manager. Primary instance only — a subagent reload must
	// not swap the owner from under an in-flight probe.
	if (claimPrimaryInstance()) {
		const host = globalThis as Record<symbol, any>;
		host[CLAUDE_BRIDGE_ACCOUNT_HOST_SYMBOL] = BRIDGE_ACCOUNT_HOST;
	}

	// Reset shared (Claude) conversation state on pi session lifecycle events.
	// Registration tokens are managed separately by applyProviderRegistration
	// (load / session_start / pre-spawn) and releaseProviderTokens (shutdown), so
	// a mid-session credential flip is handled while token ownership is intact.
	const clearSession = (event: string) => {
		const activeSession = getSharedSession();
		debug(`${event}: clearing session ${activeSession?.sessionId?.slice(0, 8) ?? "none"}`);
		setSharedSession(null);
	};

	pi.on("session_start", (event, ctx) => runInRequestLane(ctx.sessionManager.getSessionId(), () => {
		recordStartedLane(ctx.sessionManager, ctx.sessionManager.getSessionId(), ctx.cwd);
		// Pi keeps no file for an in-memory session (`pi --no-session`), so its
		// Claude sessions get no marker to resume them by (session-ledger.ts).
		if (typeof ctx.sessionManager.getSessionFile === "function" && ctx.sessionManager.getSessionFile() === undefined) noteUnsavedLane();
		recordProjectTrust(ctx);
		setPiUI(ctx.ui);
		if (event.reason === "new" || event.reason === "resume" || event.reason === "fork") {
			clearSession(`session_start:${event.reason}`);
		}
		// A fork restores too: createBranchedSession copies the parent's markers,
		// and the newest restores as an inherited record, which the first turn's
		// rebuild only copies from and never resumes (SessionState.inherited).
		// "reload" restores like "startup": its shutdown dropped the record, and
		// without it the next prompt rebuilds Claude's session with a cold cache.
		if (event.reason === "reload" && takeReloadWithLiveWriter(ctx.sessionManager)) {
			debug("restoreSharedSession: a Claude Code child may still write the session at the reload — forcing rebuild");
		} else if (event.reason === "startup" || event.reason === "resume" || event.reason === "reload" || event.reason === "fork") {
			restoreSharedSessionFromPi(ctx);
		}
		// Live availability flip: re-evaluate credential presence every
		// session_start so login/logout since load is reflected without /reload.
		applyProviderRegistration(`session_start:${event.reason}`);
	}));
	pi.on("session_shutdown", async (event, ctx) => {
		const sessionId = takeStartedLane(ctx.sessionManager) ?? ctx.sessionManager.getSessionId();
		let sessionsRetired: Promise<void> | undefined;
		runInRequestLane(sessionId, () => {
			// Read before anything below clears the lane. forceRotate is the
			// record's own mark that a child may still be flushing (abort, idle
			// timeout, steering failure, history restart), and the persist that
			// would have carried it to the marker is cancelled just below.
			if (event.reason === "reload" && (laneInUse(sessionId) || getSharedSession()?.forceRotate === true)) {
				noteReloadWithLiveWriter(ctx.sessionManager);
			}
			// Pi cancels a running turn before the session ends, but a query can
			// outlive its run: a tool batch whose every result says terminate
			// ends the run while Claude Code still waits for those results. No
			// callback can reach it once its lane is gone, so its child would wait
			// until Pi exits. A query still streaming to Pi (an RPC reload does
			// not wait for the reply) finishes the reply first and closes if it
			// ends at a tool call; it leaves the record now, since the lane goes.
			let replyStreaming = false;
			for (const queryCtx of sessionQueryContexts(sessionId)) {
				if (!queryCtx.activeQuery) continue;
				if (queryCtx.currentPiStream) {
					replyStreaming = true;
					queryCtx.sessionEnded = true;
					debug(`session_shutdown: a query of session ${sessionId.slice(0, 8)} is still streaming; it closes if its reply ends at a tool call`);
					queryCtx.detachedFromSharedSession = true;
					continue;
				}
				debug(`session_shutdown: closing a Claude Code query still in session ${sessionId.slice(0, 8)}`);
				queryCtx.onRequestAbort?.();
			}
			// The one Claude session a later process can resume is the one the
			// Pi session's latest marker names: the persist cancelled just below
			// adds none. Pi keeps no file for an in-memory session (`pi
			// --no-session`), so none of its sessions is left. The others'
			// deletion waits for the queries closed just above. Only an in-memory
			// session's is awaited, and not behind a reply still streaming:
			// anything left over is in the retirement journal, for the next Pi
			// process.
			const unsaved = typeof ctx.sessionManager.getSessionFile === "function" && ctx.sessionManager.getSessionFile() === undefined;
			const marked = unsaved ? undefined : persistedClaudeSessionId(ctx.sessionManager);
			const retired = endPiSessionLane(event.reason, unsaved ? undefined : marked === undefined ? [] : [marked]);
			if (unsaved && !replyStreaming) sessionsRetired = retired;
			cancelScheduledSessionPersistence(ctx.sessionManager);
			clearSession("session_shutdown");
			releaseProviderTokens("session_shutdown");
		});
		deleteSharedSessionLane(sessionId);
		deleteQueryLane(sessionId);
		// Pi awaits session_shutdown before it exits, print mode included.
		await sessionsRetired;
	});
	// With agentNotices on, the anomalies this session's requests hit
	// since its last prompt, as one message after the user's prompt, for a
	// session a person types into only (agent-notice.ts). Pi fires input
	// before before_agent_start for the same prompt.
	pi.on("input", (event, ctx) => notePromptSource(ctx.sessionManager.getSessionId(), event.source === "interactive" && ctx.hasUI));
	pi.on("before_agent_start", (_event, ctx) => takeAgentNotice(ctx.sessionManager.getSessionId()));
	pi.on("message_end", (event, ctx) => runInRequestLane(ctx.sessionManager.getSessionId(), () => {
		const message = (event as { message?: AssistantMessage }).message;
		if (message?.role === "assistant" && message.provider === PROVIDER_ID) schedulePersistSharedSession(ctx);
	}));

	// Both events replace Pi's message history while a query may still be active.
	pi.on("session_compact", (_event, ctx) => runInRequestLane(ctx.sessionManager.getSessionId(), () => onPiHistoryReplaced("session_compact")));
	pi.on("session_tree", (_event, ctx) => runInRequestLane(ctx.sessionManager.getSessionId(), () => onPiHistoryReplaced("session_tree")));

	// --- Provider ---
	//
	// Register unconditionally; the provider's
	// own auth check/resolve report whether Claude credentials exist, so pi
	// hides claude-bridge models while no account is connected and shows them
	// when one appears. session_start and pre-spawn re-upsert the provider to
	// force pi's availability recompute at those boundaries.
	//
	// applyProviderRegistration also claims the primary-instance token (first
	// load wins) and enforces the multi-instance guard: a non-primary subagent
	// reload always no-ops, so it never overwrites the parent's streamSimple nor
	// steals ownership. See PRIMARY_INSTANCE_KEY / ACTIVE_STREAM_SIMPLE_KEY.
	applyProviderRegistration("load");
}
