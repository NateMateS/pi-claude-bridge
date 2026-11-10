// One fresh request's query, from the synced Claude session to the end of the
// request: it builds the prompt and options, starts the SDK query, and owns
// everything that happens to that attempt afterwards (abort, stream-idle
// timeout, completion, deferred steers, account rotation, a restart on Pi's
// replaced history, teardown).
//
// Every handler reads `this.ctx`, the QueryContext the query started on, never
// the lane's live ctx(): once a quarantine (abort, stream-idle timeout) hands
// the lane to a new context, this query still ends later, and handlers that
// read the live context would mutate the next query's turn state and stream
// and skip this query's own teardown.

import { getCurrentSystemPrompt, type AssistantMessageEventStream, type Context, type Model, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ContentBlockParam, MessageParam } from "@anthropic-ai/sdk/resources";
import { extractUserPrompt, extractUserPromptBlocks, slashLed } from "./user-prompt.ts";
import { leadingSystemCount, systemPromptNotes, type SystemNotes } from "./system-notes.ts";
import { MCP_SERVER_NAME } from "./skills.ts";
import { ctx, detachContext, inheritedSystemPrompt, isForkRequestLane, noteSentSystemPrompt, peekCtx, summarizeDroppedUserMessages, type DeferredUserMessage, type QueryContext } from "./query-state.ts";
import { joinSiblingGroup, siblingGroupKey, type SiblingParticipant } from "./sibling-cache.ts";
import { toolCallDrainCause } from "./tool-call-ledger.ts";
import { mcpToolHandler, type resolveMcpTools } from "./mcp-tool-handlers.ts";
import { restartContext } from "./tool-result-callback.ts";
import { abortSdkQuery, closeSdkQuery, teardownQuery } from "./query-teardown.ts";
import type { loadConfig } from "./config.ts";
import { ServedToolServer } from "./served-tools.ts";
import { contentShape, debug, diagDump, makeCliDebugOptions, parseErrorShape } from "./debug.ts";
import { noteAnomaly } from "./agent-notice.ts";
import type { preflightClaudeExecutable, resolveClaudeExecutable } from "./claude-executable.ts";
import { getSharedSession, markSessionForRebuild, reportToolResultMismatch, safeNotify, setSharedSession, type RebuildMark, type SessionState } from "./bridge-state.ts";
import { defaultLoginConfigDir, loginRetryDue } from "./claude-login.ts";
import { claudeLoginFileEmail } from "./claude-state-file.ts";
import { conversationFingerprint, type SyncResult } from "./session-persistence.ts";
import { UNVERIFIED_HISTORY_DIGEST, deliveredAssistantDigest, historyDigest } from "./history-digest.ts";
import { REPEATED_STALL_ERROR_MESSAGE, STREAM_IDLE_BACKOFF_HINT_MS, activeStreamIdleWatchdogs, buildStreamIdleTimeoutErrorMessage, createStreamIdleWatchdog, formatDurationShort, streamIdleTimeoutMsFromEnv } from "./stream-idle-watchdog.ts";
import { ownSession, sessionCreated } from "./session-ledger.ts";
import { journalLaneSessions, noteQueryRunning, retireUnheldSessions } from "./session-retirement.ts";
import { RATE_LIMIT_TOKEN, claimRateLimitNotice, formatResetTimestamp } from "./rate-limit.ts";
import { markAuthoritativeManifest } from "./tool-mapping.ts";
import { ABORTED_MESSAGE, endStreamForFailure, finalizeCurrentStream, markContinuationStart, terminalMessage, updateTurnResponseModel, type FailureEnding } from "./assistant-stream.ts";
import {
	classifyClaudeFailure,
	rateLimitResetFromInfo,
	rateLimitResetMs,
	rateLimitTypeFromInfo,
	type accountSessionScope,
	type ClaudeAccountRoute,
	type RetryEventBuffer,
} from "./account-router.ts";
import type { resolveClaudeAccountRouter } from "./account-pool.ts";
import { consumeQuery, emitRateLimitEvent, rejectedLimitFailureMessage, type ClaudeAttemptFailure } from "./consume-query.ts";
import { buildClaudeQueryOptions } from "./query-options.ts";
import { sdkQuery as startSdkQuery } from "./sdk-query.ts";
import { runInRequestLane } from "./request-lane.ts";
import { systemPromptOrigin } from "./pi-sessions.ts";
import type { RequestTiming } from "./request-timing.ts";

/** Hard cap on account-rotation attempts per request. */
const MAX_ROTATION_ATTEMPTS = 16;

export interface RotationRequestState {
	excludedProfileIds: Set<string>;
	attempts: number;
	/** The request was sent again once after a usage limit, because the
	 *  default login changed under it (claude-login.ts). */
	loginRetried?: boolean;
	/** Model id already announced via toast for this request, so up to
	 *  MAX_ROTATION_ATTEMPTS don't repeat an identical switch notice. */
	announcedModelId?: string;
}

/** A fresh request's setup, handed from streamRequestInLane to the code that
 *  starts its query once the Claude session is synced. */
export interface FreshQuery {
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
	/** Start the request again in this lane on `context` (a restart on Pi's
	 *  replaced history), with `options` and `timing` of the request that
	 *  re-enters. */
	startAgain: (model: Model<any>, context: Context, options: SimpleStreamOptions | undefined, timing: RequestTiming | undefined) => AssistantMessageEventStream;
	/** Start this request again in this lane on the next account profile,
	 *  carrying `rotationState`. */
	retry: () => AssistantMessageEventStream;
}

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

/** A held sibling's prompt (sibling-cache.ts): Claude Code starts at once,
 *  and the prompt reaches it once `released` says it may go; nothing does
 *  when the query ended while held. A text prompt goes as the SDK sends one. */
async function* heldPrompt(prompt: string | AsyncIterable<SDKUserMessage>, released: Promise<boolean>): AsyncIterable<SDKUserMessage> {
	if (!await released) return;
	if (typeof prompt !== "string") {
		yield* prompt;
		return;
	}
	yield { type: "user", message: { role: "user", content: [{ type: "text", text: prompt }] }, parent_tool_use_id: null };
}

/** What shapes a fresh query's request before its prompt, and so decides
 *  whether two queries can share the cached opening: the query's options (the
 *  model, effort and thinking, the system prompt it sends, cwd, the child's
 *  environment, which carries the account's config dir, the request's
 *  cacheRetention switch and the connectors switch, settings with fast mode,
 *  tool isolation, the executable), the account, and the served tools in
 *  served order with their descriptions and schemas. Too strict only loses a
 *  cache read; too loose would hold a query for nothing, so whatever the
 *  options carry counts except what names this query alone (its session and
 *  debug file) or is code. */
function siblingKeyParts(queryOptions: QueryRun["queryOptions"], mcpTools: FreshQuery["mcpTools"], account: ClaudeAccountRoute | undefined): unknown {
	const { sessionId: _session, resume: _resume, mcpServers, spawnClaudeCodeProcess: _spawn, debug: _debug, debugFile: _debugFile, stderr: _stderr, hooks, ...shaping } = queryOptions;
	return {
		shaping,
		account: account?.profileId ?? null,
		hooks: Object.keys(hooks ?? {}),
		servers: Object.entries(mcpServers ?? {}).map(([name, server]) => [name, (server as { type?: unknown }).type === "sdk" ? "sdk" : server]),
		tools: mcpTools.map((tool) => [tool.name, tool.description, tool.parameters]),
	};
}

/** The rest of a fresh request once its Claude session is synced: build and
 *  start the query, and wire its stream, abort and teardown. */
export function startFreshQuery(fresh: FreshQuery, syncResult: SyncResult): AssistantMessageEventStream {
	return new QueryRun(fresh, syncResult).start();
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
export function awaitForkedRebuild(fresh: FreshQuery, synced: Promise<SyncResult>, requestEnded: () => boolean): void {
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

class QueryRun {
	private readonly fresh: FreshQuery;
	private readonly syncResult: SyncResult;
	/** The context the query runs on: the lane's current one at start. */
	private readonly ctx: QueryContext;
	/** A FOREIGN-conversation query (conversation-fingerprint mismatch against
	 *  the shared record — a subagent-shaped request arriving while the parent
	 *  is IDLE) runs as a clean one-shot (no resume, prompt is the trailing
	 *  message) and never persists over the module-level record or marks it
	 *  for rebuild. The flag also rides the QueryContext so the
	 *  mismatch/abort/teardown paths that mutate the record outside this run
	 *  (reportToolResultMismatch, the cursor advances in
	 *  tool-result-callback.ts) observe the same non-claim. */
	private readonly foreignContext: boolean;
	/** Identity anchor stamped onto every record this outermost query persists,
	 *  so the record a clean start creates is protected from the very next
	 *  idle-window foreign query. */
	private readonly conversationFp: string | undefined;
	/** The session holds Pi's later system messages as notes. */
	private readonly noted: boolean;
	private queryOptions!: ReturnType<typeof buildClaudeQueryOptions>["queryOptions"];
	private sdkQuery!: ReturnType<typeof startSdkQuery>;
	private createdSessionId: string | undefined;
	private queryClosed!: () => void;
	private streamIdleWatchdog: ReturnType<typeof createStreamIdleWatchdog> | null = null;
	/** Failure metadata from consumeQuery survives an iterator throw; failed()
	 *  reuses it instead of re-classifying it. */
	private readonly attemptFailure: { failure?: ClaudeAttemptFailure } = {};
	private wasAborted = false;
	private streamIdleTimedOut = false;
	private retryRequested = false;
	private retryFailure: ClaudeAttemptFailure | undefined;
	private accountFailureRecorded = false;
	/** The stream re-entry events go to: this request's, or a restart's. */
	private reentryStream: AssistantMessageEventStream;
	/** This query's place among fresh queries started side by side
	 *  (sibling-cache.ts); null when it takes no part. */
	private sibling: SiblingParticipant | null = null;

	constructor(fresh: FreshQuery, syncResult: SyncResult) {
		this.fresh = fresh;
		this.syncResult = syncResult;
		this.ctx = fresh.attemptCtx;
		if (ctx() !== this.ctx) throw new Error("Claude bridge: the lane's context changed before its query started");
		this.reentryStream = fresh.stream;
		this.foreignContext = syncResult.foreignContext === true;
		this.conversationFp = this.foreignContext ? undefined : conversationFingerprint(fresh.context.messages);
		// A session that holds Pi's later system messages as notes keeps the
		// system prompt Pi's leading system messages render; one created before
		// notes gets Pi's current prompt and no notes (SessionState.systemNotes).
		// A foreign one-shot imports no history, so it has nowhere to hold notes.
		this.noted = !this.foreignContext && (!syncResult.sessionId || getSharedSession()?.systemNotes === true);
	}

	start(): AssistantMessageEventStream {
		const {
			model, context, promptContext, options, laneId, releaseEphemeralLane, stream, timing, cwd, lastMsg, account, router,
			queryModel, mcpTools, customToolNameToPi, bridgeConfig, providerSettings, claudeExecutable,
			claudeExecutablePreflight, accountScope, cursorBeforeSync, systemNotes, renderSystemPrompt,
		} = this.fresh;
		const queryCtx = this.ctx;
		const { sessionId: resumeSessionId, promptStart } = this.syncResult;
		timing?.noteSync(this.syncResult.sync, Boolean(resumeSessionId));
		if (this.foreignContext) queryCtx.detachedFromSharedSession = true;
		// A usage limit after the default login changed may send this request
		// again, once (requestRotation).
		queryCtx.loginRetryOpen = !account && this.fresh.rotationState.loginRetried !== true;
		if (queryCtx.loginRetryOpen) queryCtx.loginFileAtStart = claudeLoginFileEmail(defaultLoginConfigDir());
		const promptMessages = promptContext.messages.slice(promptStart);
		if (this.noted) queryCtx.systemNotesFor = (messages) => systemPromptNotes(messages, renderSystemPrompt);
		const promptNotes = this.noted ? systemNotes : undefined;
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
				activeQueryExists: queryCtx.activeQuery !== null,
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

		const servedTools = mcpTools.length > 0
			? new ServedToolServer(MCP_SERVER_NAME, mcpTools, (tool) => mcpToolHandler(tool, queryCtx), {
				redefinitionBlocked: (name) => queryCtx.calls.awaitsInvocation(name),
				callFinished: (toolUseId) => {
					queryCtx.timing?.phase("handlerAnswered");
					return queryCtx.settleInvocations([toolUseId]);
				},
			})
			: null;
		queryCtx.servedTools = servedTools;
		queryCtx.servedToolNameToPi = customToolNameToPi;
		if (servedTools) markAuthoritativeManifest(customToolNameToPi);
		const mcpServers = servedTools ? { [MCP_SERVER_NAME]: servedTools.config } : undefined;
		// Pure SDK query-option assembly — see buildClaudeQueryOptions for the
		// connector, system-prompt, setting-source, effort, and env rationale.
		const systemMessages = this.noted ? context.messages.slice(0, leadingSystemCount(context.messages)) : context.messages;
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
			cacheRetention: options?.cacheRetention,
			resumeSessionId,
			mcpServers,
			claudeExecutable,
		});
		this.queryOptions = built.queryOptions;
		noteSentSystemPrompt({ prompt: built.systemPrompt, model: modelKey });

		debug("provider: fresh query",
			`model=${queryModel.id} requested=${model.id} msgs=${context.messages.length} tools=${mcpTools.length}`,
			`resume=${resumeSessionId?.slice(0, 8) ?? "none"} effort=${built.effort ?? "default"} account=${account?.label ?? "legacy"}`,
			`fallback=${built.fallbackModel ?? "none"}`,
			`systemPrompt=${built.systemPromptSource} strictMcp=true fastMode=${providerSettings.fastMode === true} connectors=${built.enableCloudMcp}`,
			`claudeExec=${claudeExecutablePreflight ? `${claudeExecutablePreflight.fileType}:${claudeExecutablePreflight.path}` : "sdk-default"}`,
			`prompt=${contentShape(promptBlocks ?? promptText)}`);

		// A fresh query that starts a new Claude session waits, while a sibling
		// started just before it has no response yet, so it reads the cache
		// that sibling writes (sibling-cache.ts).
		const sibling = this.takesPartAsSibling() ? joinSiblingGroup(siblingGroupKey(siblingKeyParts(this.queryOptions, mcpTools, account))) : null;
		this.sibling = sibling;
		const prompt = sibling?.role === "sibling"
			? heldPrompt(queryPrompt(promptText, promptBlocks), sibling.released)
			: queryPrompt(promptText, promptBlocks);
		if (sibling?.role === "leader") queryCtx.onResponseStart = sibling.responded;

		// Start the SDK query and claim it for this context.
		this.createdSessionId = this.queryOptions.sessionId;
		if (this.createdSessionId) ownSession(this.createdSessionId, cwd, accountScope.claudeConfigDir, { creating: true });
		journalLaneSessions(laneId);
		try {
			this.sdkQuery = startSdkQuery({ prompt, options: this.queryOptions });
		} catch (error) {
			this.endSibling();
			throw error;
		}
		queryCtx.activeQuery = this.sdkQuery;
		const runsSessionId = this.queryOptions.resume ?? this.createdSessionId;
		queryCtx.claudeSession = runsSessionId ? { sessionId: runsSessionId, cwd, ...accountScope } : undefined;
		this.queryClosed = noteQueryRunning();
		timing?.noteQuery();

		const streamIdleTimeoutMs = streamIdleTimeoutMsFromEnv();
		this.streamIdleWatchdog = streamIdleTimeoutMs > 0
			? createStreamIdleWatchdog({
				getState: () => ({
					activeQuery: queryCtx.activeQuery,
					currentPiStream: queryCtx.currentPiStream,
					turnOutput: queryCtx.turnOutput,
					waitingToolCalls: queryCtx.calls.waiting.size,
					resultSeen: queryCtx.resultSeen,
				}),
				onTimeout: (idle) => this.onIdleTimeout(idle),
				timeoutMs: streamIdleTimeoutMs,
			})
			: null;
		if (this.streamIdleWatchdog) {
			activeStreamIdleWatchdogs.set(queryCtx, this.streamIdleWatchdog);
			this.streamIdleWatchdog.refresh();
		}
		// This request's signal, and (in the tool-result path) the signal of every
		// later provider call that joins this query, cancel it.
		queryCtx.onRequestAbort = this.onAbort;
		queryCtx.listenForAbort(options?.signal);

		// Background consumer — runs until this attempt's query ends. Before any
		// visible output, a classified failure on a managed attempt is replayed once
		// on each remaining profile; after output/connector dispatch, replay is
		// forbidden and the failure surfaces.
		consumeQuery(this.sdkQuery, queryCtx, customToolNameToPi, queryModel, bridgeConfig, () => this.wasAborted, account, router, this.attemptFailure)
			.then((consumed) => this.complete(consumed))
			.catch((error) => this.failed(error))
			.finally(() => this.teardown())
			.then(() => this.reenter())
			.catch((error) => this.reentryFailed(error))
			// After teardown and any retry pipeline: nothing else reads this lane.
			.finally(releaseEphemeralLane);

		return stream;
	}

	/** The digest a record persisted at `cursor` must carry (history-digest.ts):
	 *  the one this query's claim (its starting context or latest accepted
	 *  callback) or the live record bound to that cursor. Anything else is not
	 *  known to be Claude's, so it vouches for nothing. */
	private persistedHistoryDigest(cursor: number): string {
		if (cursor === this.ctx.latestCursor && this.ctx.latestCursorDigest) return this.ctx.latestCursorDigest;
		const active = getSharedSession();
		if (active && cursor === active.cursor && active.historyDigest) return active.historyDigest;
		return UNVERIFIED_HISTORY_DIGEST;
	}

	/** The reply still to be delivered through the live Pi stream: Pi appends
	 *  it at the persisted cursor (finalizeCurrentStream sends terminalMessage,
	 *  which also drops calls whose arguments never finished). None once a
	 *  failure ended the stream: Pi's copy is then an error message. */
	private deliveredReplyDigest(): string | undefined {
		const output = this.ctx.turnOutput;
		if (!output) return undefined;
		// A surfaced failure already sent Pi an error message, which the import
		// skips: the reply Claude holds there projects to nothing.
		if (!this.ctx.currentPiStream) return output.stopReason === "error" || output.stopReason === "aborted" ? historyDigest([]) : undefined;
		return deliveredAssistantDigest(terminalMessage(this.ctx, { prunePartialCalls: false }).message);
	}

	/** A foreign-conversation one-shot never writes the module-level shared
	 *  session: its record would overwrite the PARENT's with the one-shot's
	 *  session id and cursor. */
	private persistSession(next: SessionState | null): void {
		const queryCtx = this.ctx;
		if (this.foreignContext || queryCtx.detachedFromSharedSession) return;
		// A query Claude Code never named a session for falls back to the
		// record's id, which an inherited record has from the session it came
		// from: as this session's own record, a rebuild would rewrite that
		// transcript in place. The inherited record stays as it was.
		const live = getSharedSession();
		if (next && live?.inherited && next.sessionId === live.sessionId) return;
		if (next && this.noted) next = { ...next, systemNotes: true };
		const restartPending = Boolean(queryCtx.restartRequest);
		let replaced = next;
		// A mid-query user message the ledger could not identify is owned by
		// the rebuild, as is history rewritten under Claude mid-query; a
		// completed query's fresh record must not erase either mark.
		if (Boolean(next) && (queryCtx.piHistoryReplaced || restartPending || queryCtx.userInputNeedsRebuild || queryCtx.priorHistoryRewritten || queryCtx.systemNoteUndelivered)) {
			const rebuildReason: RebuildMark = (next?.needsRebuild && next.rebuildReason) ||
				(queryCtx.piHistoryReplaced || restartPending ? "history-replaced" : queryCtx.userInputNeedsRebuild ? "user-unresolved"
					: queryCtx.priorHistoryRewritten ? "history-rewritten" : "system-note-undelivered");
			replaced = { ...next, needsRebuild: true, rebuildReason };
			if (restartPending) replaced.forceRotate = true;
		}
		if (replaced && replaced.historyDigest === undefined) {
			if (replaced.needsRebuild) {
				// Owed a rebuild: vouch for nothing, so even a lost mark cannot
				// reopen warm reuse of a history Claude may not hold.
				replaced = { ...replaced, historyDigest: UNVERIFIED_HISTORY_DIGEST, trailingAssistantDigest: UNVERIFIED_HISTORY_DIGEST };
			} else {
				const reply = this.deliveredReplyDigest();
				replaced = { ...replaced, historyDigest: this.persistedHistoryDigest(replaced.cursor), ...(reply ? { trailingAssistantDigest: reply } : {}) };
			}
		}
		// A record this query wrote names where the transcript then ends; one
		// it saw no reply in names nothing, so the next REUSE checks nothing.
		if (replaced && queryCtx.transcriptLeaf) replaced = { ...replaced, transcriptLeaf: queryCtx.transcriptLeaf };
		setSharedSession(Boolean(replaced) && Boolean(this.conversationFp) ? { conversationFingerprint: this.conversationFp, ...replaced } : replaced);
	}

	private markRebuild(opts: { reason: RebuildMark; forceRotate?: boolean }): void {
		if (this.foreignContext || this.ctx.detachedFromSharedSession) return;
		markSessionForRebuild(opts);
	}

	/** Whether this query is a sibling-cache participant (sibling-cache.ts):
	 *  a fresh query that starts a new Claude session, a clean start or a
	 *  foreign one-shot, in its own lane or in a fork lane its busy or foreign
	 *  lane sent it to (query-state.ts requestLaneFor), where parallel calls
	 *  under one session id, or none, land. A resumed, rebuilt or forked
	 *  session and a continuation of a failed reply carry history of their
	 *  own; a fork request (the fork header) continues its session's
	 *  conversation even when it has no Claude session to copy and starts
	 *  clean; and a request with `cacheRetention: "none"` writes no cache to
	 *  share. */
	private takesPartAsSibling(): boolean {
		const { sessionId, sync } = this.syncResult;
		if (sessionId || (sync.path !== "clean-start" && sync.path !== "foreign-one-shot")) return false;
		return !isForkRequestLane(this.fresh.laneId) && !this.fresh.continuesFailedReply && this.fresh.options?.cacheRetention !== "none";
	}

	/** The query was aborted or ended: a leader's held siblings go, and a held
	 *  sibling's prompt never does. */
	private endSibling(): void {
		const sibling = this.sibling;
		if (sibling?.role === "leader") {
			sibling.ended();
			if (this.ctx.onResponseStart === sibling.responded) this.ctx.onResponseStart = null;
		} else if (sibling?.role === "sibling") sibling.cancel();
	}

	/** Pi can send the next prompt within milliseconds of an abort, long before
	 *  this query's iterator settles. Left in the lane, this context would take
	 *  that prompt as a steer and drop it with the aborted query, so it leaves
	 *  now. The rotation mark comes first because the next prompt syncs the
	 *  session synchronously; after the hand-off this query's late teardown must
	 *  not touch the record the replacement owns. */
	private quarantine(reason: "abort" | "idle-timeout"): void {
		this.markRebuild({ reason, forceRotate: true });
		detachContext(this.ctx);
		this.ctx.detachedFromSharedSession = true;
	}

	/** A failure that ended, as an error, the message of a request delivering
	 *  tool results this query took: Pi's auto-retry of it continues the turn
	 *  (QueryContext.failedCallback). The mark goes on the lane's current
	 *  context, which a quarantine has already replaced, unless a newer query
	 *  owns the lane by then. */
	private noteFailedCallback(ending: FailureEnding): void {
		const queryCtx = this.ctx;
		if (ending !== "error" || queryCtx.callbackResultIds.size === 0 || queryCtx.sessionEnded) return;
		const current = peekCtx();
		if (!current || (current !== queryCtx && (current.activeQuery !== null || current.forkSyncPending))) return;
		current.failedCallback = { toolCallIds: new Set(queryCtx.callbackResultIds) };
		debug(`provider: a failure ended the reply to tool result(s) ${[...queryCtx.callbackResultIds].join(",")}; Pi's retry of it continues the turn`);
	}

	/** A deferred (mid-query) user message may be dropped only LOUDLY — the
	 *  cursor already advanced over it on the promise of replay. Callers that
	 *  keep a session record after a non-empty drop must persist it with
	 *  needsRebuild so the next turn re-imports the steers from Pi history.
	 *  A drop at "abort" or "abort-completion" is expected cleanup: the abort
	 *  marks the record for a rotated rebuild, which re-imports the steers from
	 *  Pi history. A drop at any other site loses a steer Claude never answered. */
	private dropDeferredUserMessages(site: string, undelivered?: DeferredUserMessage): DeferredUserMessage[] {
		const dropped = [...(undelivered !== undefined ? [undelivered] : []), ...this.ctx.deferredUserMessages];
		this.ctx.deferredUserMessages = [];
		if (dropped.length > 0) {
			diagDump("deferred_user_messages_dropped", summarizeDroppedUserMessages(site, dropped));
			if (site !== "abort" && site !== "abort-completion") noteAnomaly("deferred_user_messages_dropped");
		}
		return dropped;
	}

	private recordAttemptFailure(failure: ClaudeAttemptFailure): void {
		const { account, router, options, queryModel } = this.fresh;
		// Rate-limit failures carry rateLimitInfo and were already recorded via
		// router.recordRateLimit in consumeQuery.
		if (
			this.accountFailureRecorded || !account || !router || !failure.kind ||
			failure.rateLimitInfo || this.wasAborted || options?.signal?.aborted
		) return;
		router.recordFailure(account.profileId, failure.kind!, queryModel.id);
		this.accountFailureRecorded = true;
	}

	private requestAbort(): void {
		// A deferred continuation replaces sdkQuery as the live child.
		abortSdkQuery(this.ctx.activeQuery ?? this.sdkQuery);
	}

	/** Decide whether a classified failure may be replayed on the next profile.
	 *  Records the failure with the router either way (a post-output failure is
	 *  not replayable but the next prompt's routing should still avoid the
	 *  unhealthy account). The buffer's own committed flag backs up the context
	 *  flag in case the two ever disagree. */
	private requestRotation(failure: ClaudeAttemptFailure): boolean {
		const { account, router, options, attemptBuffer, rotationState } = this.fresh;
		this.recordAttemptFailure(failure);
		const committed = this.ctx.committedOutput || attemptBuffer?.hasCommittedOutput === true;
		// Without accounts, a usage limit is sent again once when the default
		// login moved to another account since this query started.
		const sendAgain = !account && failure.kind === "rate-limit" && !this.wasAborted && !options?.signal?.aborted && !this.ctx.sessionEnded
			&& loginRetryDue(this.ctx, defaultLoginConfigDir());
		if (sendAgain) {
			rotationState.loginRetried = true;
			this.retryRequested = true;
			this.retryFailure = failure;
			this.ctx.currentPiStream = null;
			// The failed attempt left its prompt in the session's transcript;
			// the resend rebuilds so the prompt is there once. The new account
			// reads none of the old one's cache either way.
			this.markRebuild({ reason: "login-changed" });
			debug("provider: the Claude login changed after this query started; sending the request again after its usage limit");
			return true;
		}
		// A retry would start a query of a session that ended, in a lane nothing
		// can call back into.
		const eligible = Boolean(account && router && failure.kind && !committed && !this.wasAborted && !options?.signal?.aborted && !this.ctx.sessionEnded && rotationState.attempts < MAX_ROTATION_ATTEMPTS);
		debug("provider: account rotation decision", JSON.stringify({
			eligible,
			account: account?.label,
			kind: failure.kind,
			committedOutput: committed,
			wasAborted: this.wasAborted,
			signalAborted: options?.signal?.aborted === true,
			attempts: rotationState.attempts,
		}));
		if (!eligible || !account || !router || !failure.kind) return false;
		rotationState.excludedProfileIds.add(account.profileId);
		this.retryRequested = true;
		this.retryFailure = failure;
		attemptBuffer?.discard();
		this.ctx.currentPiStream = null;
		debug(`provider: rotating account after ${failure.kind}, from=${account.label}, attempt=${rotationState.attempts}`);
		return true;
	}

	private onIdleTimeout({ idleMs, timeoutMs }: { idleMs: number; timeoutMs: number }): void {
		const { options, queryModel } = this.fresh;
		const queryCtx = this.ctx;
		if (this.streamIdleTimedOut || this.wasAborted || options?.signal?.aborted || !queryCtx.activeQuery) return;
		this.streamIdleTimedOut = true;
		this.dropDeferredUserMessages("stream-idle-timeout");
		this.quarantine("idle-timeout");
		const errorMessage = buildStreamIdleTimeoutErrorMessage(timeoutMs);
		debug("provider: stream idle timeout", `model=${queryModel.id}`, `timeout=${timeoutMs}`, `idle=${idleMs}`);
		// This query's rebuild was owed to the previous query's stall, and
		// the API has not responded to it either: a retry would rebuild the
		// same history into another session and wait the same way. No
		// account rotation and no rate-limit event either, since both retry.
		if (this.syncResult.sync.path === "rebuild" && this.syncResult.sync.mark === "idle-timeout" && !queryCtx.apiResponded) {
			debug("provider: second stream idle timeout in a row with no API response; ending the request without a retryable error");
			queryCtx.handledTerminalError = true;
			noteAnomaly("stream_idle_repeated");
			endStreamForFailure(queryCtx, {
				errorMessage: REPEATED_STALL_ERROR_MESSAGE,
				notice: `stream idle timeout after ${formatDurationShort(timeoutMs)}, twice in a row`,
				fields: { streamIdleTimeoutMs: timeoutMs },
			});
			this.requestAbort();
			return;
		}
		const idleFailure: ClaudeAttemptFailure = { kind: "network", message: errorMessage };
		// A managed attempt that went idle before ANY visible output can move
		// to the next profile instead of surfacing the timeout. The idle
		// specifics (needsRebuild/forceRotate, killing the child) stay here;
		// eligibility and retry bookkeeping are requestRotation's. A deferred
		// continuation never rotates: the original prompt already completed.
		if (queryCtx.activeQuery === this.sdkQuery && this.requestRotation(idleFailure)) {
			this.requestAbort();
			return;
		}
		queryCtx.handledTerminalError = true;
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
		const ending = endStreamForFailure(queryCtx, {
			errorMessage,
			notice: idle,
			fields: { rateLimitType: "stream_idle", retryAfterMs: STREAM_IDLE_BACKOFF_HINT_MS, streamIdleTimeoutMs: timeoutMs },
		});
		// Only an error can be retried, by Pi's own auto-retry, which shows
		// its own notice when it does; Pi shows the turn's error. A kept
		// reply was reported by the ender; a cancelled request needs no
		// report.
		this.noteFailedCallback(ending);
		if (ending !== "error" && ending !== "held") {
			debug(`provider: stream idle timeout ended the request as ${ending}; no retry follows`);
		}
		this.requestAbort();
	}

	/** Runs in the ABORTER's async context (AbortSignal listeners do not inherit
	 *  AsyncLocalStorage), so it re-enters this request's lane explicitly: the
	 *  mismatch report marks the shared record of whatever lane is current.
	 *  A field, not a method: teardown compares it by identity. */
	private readonly onAbort = (): void => runInRequestLane(this.fresh.laneId, () => {
		const queryCtx = this.ctx;
		// Several signals can reach it (one per Pi run the query spans).
		if (this.wasAborted) return;
		this.wasAborted = true;
		queryCtx.abortRequested = true;
		// An aborted query must not replay its deferred messages later.
		this.dropDeferredUserMessages("abort");
		reportToolResultMismatch(queryCtx, "abort", this.fresh.cwd, {
			expectedInterruption: true,
			forceRotate: true,
		});
		const drained = queryCtx.calls.drain("abort");
		if (drained > 0) debug(`provider: abort drained ${drained} waiting MCP handler(s) as errors`);
		queryCtx.calls.queued.clear();
		this.endSibling();
		this.requestAbort();
		this.quarantine("abort");
	});

	/** Ends the Pi message for `failure`; a cancelled request ends as aborted
	 *  (endStreamForFailure decides that, from the query's own state). */
	private surfaceFailure(failure: ClaudeAttemptFailure): void {
		const { attemptBuffer, account, queryModel } = this.fresh;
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
		const rejection = account ? undefined : this.ctx.rateLimitRejection;
		const errorMessage = rejection && failure.message !== ABORTED_MESSAGE ? rejectedLimitFailureMessage(rejection, failure.message) : failure.message;
		this.noteFailedCallback(endStreamForFailure(this.ctx, { errorMessage }));
	}

	/** consumeQuery finished: persist the session, replay deferred steers as
	 *  continuation queries, and end the Pi message. */
	private async complete({ capturedSessionId, failure, childSettled }: Awaited<ReturnType<typeof consumeQuery>>): Promise<void> {
		const { context, options, cwd, account, router, accountScope, continuesFailedReply } = this.fresh;
		const queryCtx = this.ctx;
		if (Boolean(queryCtx.restartRequest)) return;
		debug(`provider: consumeQuery completed, stopReason=${queryCtx.turnOutput?.stopReason}, failure=${failure?.kind ?? "none"}, aborted=${this.wasAborted}`);
		if (this.streamIdleTimedOut) {
			this.dropDeferredUserMessages("stream-idle-timeout-completion");
			debug(`provider: stream idle timeout ${this.retryRequested ? "queued account rotation" : "already surfaced"}; skipping normal completion`);
			return;
		}

		// --- Abort detection in normal completion path ---
		if (this.wasAborted || options?.signal?.aborted) {
			this.markRebuild({ reason: "abort", forceRotate: true });
			this.dropDeferredUserMessages("abort-completion");
			debug(`provider: abort detected, marked sharedSession needsRebuild + forceRotate`);
			this.surfaceFailure({ message: ABORTED_MESSAGE });
			return;
		}

		// --- Failure held by consumeQuery ---
		if (failure) {
			if (this.requestRotation(failure)) return;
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
			if (!queryCtx.handledTerminalError) this.surfaceFailure(failure);
			const droppedSteers = this.dropDeferredUserMessages("terminal-failure");
			const activeSession = getSharedSession();
			const failedSessionId = capturedSessionId ?? activeSession?.sessionId;
			if (failedSessionId) {
				const cursor = Math.max(context.messages.length, queryCtx.latestCursor, activeSession?.cursor ?? 0);
				debug(`provider: terminal failure, persisting session=${failedSessionId.slice(0, 8)}, cursor=${cursor}, account=${account?.label ?? "legacy"}, droppedSteers=${droppedSteers.length}`);
				// A failed continuation of a failed reply left its prompt in the
				// transcript: the next retry rebuilds, so the prompt is there once.
				const rebuildReason: RebuildMark | undefined = droppedSteers.length > 0 ? "dropped-steers" : continuesFailedReply ? "failed-reply-retry" : undefined;
				this.persistSession({ sessionId: failedSessionId, cursor, cwd, ...accountScope, ...(rebuildReason ? { needsRebuild: true, rebuildReason } : {}) });
			}
			return;
		}

		// --- Capture session ID ---
		const activeSession = getSharedSession();
		const sessionId = capturedSessionId ?? activeSession?.sessionId;
		if (sessionId) {
			const cursor = Math.max(context.messages.length, queryCtx.latestCursor, activeSession?.cursor ?? 0);
			debug(`provider: query done, session=${sessionId.slice(0, 8)}, cursor=${cursor}, account=${account?.label ?? "legacy"}`);
			// Fresh record on purpose: a transient mid-turn needsRebuild/forceRotate
			// must not survive a completed query and force a rebuild next turn.
			this.persistSession({ sessionId, cursor, cwd, ...accountScope });
		}
		// The failure branch above returned, so reaching here means success.
		if (account && router) router.recordSuccess(account.profileId, options?.sessionId);

		// Awaited only when a steer waits, so a turn without one finalizes
		// synchronously, as it always has. Either branch restores activeQuery.
		if (queryCtx.deferredUserMessages.length > 0) await this.replayDeferred(capturedSessionId, childSettled);
		else queryCtx.activeQuery = this.sdkQuery;

		// Cancelled while a continuation ran: the request did not complete.
		if (queryCtx.requestAborted()) {
			debug("provider: request cancelled during deferred replay; ending the Pi message as aborted");
			this.surfaceFailure({ message: ABORTED_MESSAGE });
			return;
		}
		finalizeCurrentStream(queryCtx.turnOutput?.stopReason, queryCtx);
	}

	/** Replay deferred user messages as continuation queries. A continuation
	 *  resumes the session the last query wrote. If that query's child hung
	 *  after its result, it was closed; the continuation starts once the child
	 *  is gone, never beside it. */
	private async replayDeferred(capturedSessionId: string | undefined, firstChildSettled: Promise<void> | undefined): Promise<void> {
		const { cwd, account, router, accountScope, queryModel, customToolNameToPi, bridgeConfig } = this.fresh;
		const queryCtx = this.ctx;
		let childSettled = firstChildSettled;
		try {
			while (queryCtx.deferredUserMessages.length > 0 && !this.wasAborted && !Boolean(queryCtx.restartRequest)) {
				if (childSettled) {
					debug("provider: waiting for the hung Claude Code child to exit before the continuation resumes its session");
					await childSettled;
					childSettled = undefined;
					continue;
				}
				const steer = queryCtx.deferredUserMessages.shift()!;
				const steerShape = contentShape(steer.blocks ?? steer.text);
				debug(`provider: replaying deferred user message: ${steerShape}`);
				queryCtx.prepareContinuation();
				// What Claude has completed so far outlives a failure of this
				// continuation (endStreamForFailure), and the continuation may
				// repeat it (queryBlocks).
				markContinuationStart(queryCtx);

				// A foreign one-shot has no claim on the shared record: its steers
				// continue ITS OWN child session, never --resume the parent's.
				const resumeId = this.foreignContext ? capturedSessionId : getSharedSession()?.sessionId;
				if (!resumeId) {
					debug(`WARNING: no session to resume for deferred message, dropping`);
					// No record survives here (no session id), so the next turn
					// rebuilds from Pi history anyway — but the drop is still diagnosed.
					this.dropDeferredUserMessages("continuation-no-resume-id", steer);
					break;
				}

				// Claude Code refuses a session id alongside resume.
				const { sessionId: _freshSessionId, ...resumable } = this.queryOptions;
				const contOptions = { ...resumable, resume: resumeId, ...makeCliDebugOptions("continuation") };
				const contQuery = startSdkQuery({ prompt: queryPrompt(steer.text, steer.blocks), options: contOptions });
				queryCtx.activeQuery = contQuery;
				queryCtx.timing?.noteQuery();

				debug(`provider: continuation query, model=${queryModel.id}, resume=${resumeId.slice(0, 8)}, account=${account?.label ?? "legacy"}, prompt=${steerShape}`);

				try {
					const continuation = await consumeQuery(contQuery, queryCtx, customToolNameToPi, queryModel, bridgeConfig, () => this.wasAborted, account, router);
					childSettled = continuation.childSettled;
					if (Boolean(queryCtx.restartRequest)) break;
					if (continuation.failure) {
						// Continuations never rotate: the original prompt already
						// committed on this account.
						this.recordAttemptFailure(continuation.failure);
						if (!queryCtx.handledTerminalError) this.surfaceFailure(continuation.failure);
						// The shifted steer may never have reached the child, and any
						// remaining ones certainly did not — the record must rebuild so
						// they re-import from Pi history.
						if (this.dropDeferredUserMessages("continuation-failure", steer).length > 0) {
							this.markRebuild({ reason: "dropped-steers" });
						}
						break;
					}
					const activeSession = getSharedSession();
					const sid = continuation.capturedSessionId ?? activeSession?.sessionId;
					if (sid) {
						this.persistSession({ sessionId: sid, cursor: activeSession?.cursor ?? 0, cwd, ...accountScope });
					}
				} catch (contError) {
					if (Boolean(queryCtx.restartRequest)) break;
					debug(`provider: continuation query error:`, contError);
					const continuationFailure: ClaudeAttemptFailure = {
						kind: classifyClaudeFailure(contError),
						message: contError instanceof Error ? contError.message : String(contError),
					};
					this.recordAttemptFailure(continuationFailure);
					if (!queryCtx.handledTerminalError) this.surfaceFailure(continuationFailure);
					// Apply the same rebuild rule as the failure branch above.
					if (this.dropDeferredUserMessages("continuation-error", steer).length > 0) {
						this.markRebuild({ reason: "dropped-steers" });
					}
					break;
				} finally {
					closeSdkQuery(contQuery);
				}
			}
		} finally {
			// Guarantees restoration even if contQuery() throws synchronously
			queryCtx.activeQuery = this.sdkQuery;
		}
	}

	/** The query, or its completion handling, threw. */
	private failed(error: unknown): void {
		const { options, queryModel } = this.fresh;
		const queryCtx = this.ctx;
		if (Boolean(queryCtx.restartRequest)) return;
		debug(`provider: query error, model=${queryModel.id}, aborted=${Boolean(options?.signal?.aborted)}, error=`, error);
		const suppressDuplicateError = queryCtx.handledTerminalError || (this.streamIdleTimedOut && !this.retryRequested);
		if (this.wasAborted || options?.signal?.aborted) {
			this.markRebuild({ reason: "abort", forceRotate: true });
		}
		// a record kept past this error with steers behind its cursor
		// must rebuild so they re-import from Pi history. (The non-abort
		// surface path below replaces the record with null, which rebuilds too.)
		if (this.dropDeferredUserMessages("query-error").length > 0) {
			this.markRebuild({ reason: "dropped-steers" });
		}
		if (suppressDuplicateError || this.retryRequested) {
			debug("provider: suppressing duplicate query error after terminal handling");
			return;
		}
		// Prefer the failure metadata consumeQuery held before the throw: a
		// rejected rate_limit_event followed by the iterator throwing was
		// re-classified here WITHOUT its rateLimitInfo, so recordAttemptFailure
		// recorded a second failure on top of the recordRateLimit the event
		// already taught the router — a double-counted cooldown.
		// So is a usage limit consumeQuery held for a resend after a login change.
		const failure: ClaudeAttemptFailure = this.attemptFailure.failure && (this.attemptFailure.failure.rateLimitInfo || this.ctx.loginRetryDue)
			? this.attemptFailure.failure
			: {
				kind: classifyClaudeFailure(error),
				message: error instanceof Error ? error.message : String(error),
			};
		if (this.requestRotation(failure)) return;
		if (!this.wasAborted && !options?.signal?.aborted) this.persistSession(null);
		this.surfaceFailure(failure);
	}

	private teardown(): void {
		const { options, releaseEphemeralLane, cwd, laneId } = this.fresh;
		const queryCtx = this.ctx;
		this.streamIdleWatchdog?.dispose();
		activeStreamIdleWatchdogs.delete(queryCtx);
		// A held sibling's prompt never goes now; a leader's siblings go.
		this.endSibling();
		// A held failure (E3) keeps its lane busy for other conversations
		// (requestLaneFor); a cancelled run drops it and frees the lane.
		queryCtx.dropHeldFailureOnAbort(releaseEphemeralLane);
		// No signal of this query may cancel a later one.
		queryCtx.stopListeningForAbort();
		if (queryCtx.onRequestAbort === this.onAbort) queryCtx.onRequestAbort = null;
		// A pending restart's callback may carry its own Pi signal (the query
		// can span Pi runs); an abort there cancels the restart.
		const signalAborted = options?.signal?.aborted || queryCtx.restartRequest?.options?.signal?.aborted;
		const cause = toolCallDrainCause({ wasAborted: this.wasAborted, signalAborted, historyRestart: Boolean(queryCtx.restartRequest), streamIdleTimedOut: this.streamIdleTimedOut });
		teardownQuery(queryCtx, this.sdkQuery, cause, cwd);
		closeSdkQuery(this.sdkQuery);
		this.queryClosed();
		if (this.createdSessionId) sessionCreated(this.createdSessionId);
		retireUnheldSessions(laneId);
	}

	/** After teardown: restart on Pi's replaced history, or retry on the next
	 *  account profile, forwarding the new request's events into this one's
	 *  stream. */
	private async reenter(): Promise<void> {
		const { model, options, queryModel, rotationState, continuesFailedReply } = this.fresh;
		const queryCtx = this.ctx;
		const restart = queryCtx.restartRequest;
		if (Boolean(restart)) {
			queryCtx.restartRequest = null;
			this.reentryStream = restart.stream;
			if (this.wasAborted || (Boolean(restart.options) && Boolean(restart.options.signal) && restart.options.signal.aborted)) {
				queryCtx.resetTurnState(restart.model);
				queryCtx.turnOutput!.stopReason = "aborted";
				queryCtx.turnOutput!.errorMessage = "Operation aborted";
				this.reentryStream.push({ type: "error", reason: "aborted", error: queryCtx.turnOutput! });
				this.reentryStream.end();
				return;
			}
			// Re-entries continue THIS lane's conversation: never re-select it
			// (requestLaneFor), which could move a fork's retry elsewhere.
			for await (const event of this.fresh.startAgain(restart.model, restartContext(restart.context), restart.options, restart.timing)) this.reentryStream.push(event);
			this.reentryStream.end();
			return;
		}
		// --- Account retry re-entry ---
		// Runs AFTER teardown so the failed attempt's query state is fully
		// released. The recursive call re-enters the fresh-query path with the
		// rotation state carrying the excluded profiles; its events forward
		// into this attempt's still-unstarted Pi stream.
		if (!this.retryRequested) return;
		if (this.wasAborted || options?.signal?.aborted) {
			// An abort landed AFTER rotation was queued: requestRotation already
			// discarded the attempt buffer and nulled currentPiStream, and only
			// the retry loop below would have ended the outer stream. Skipping
			// the retry without terminating here left the consumer hanging on a
			// stream that never ends.
			debug("provider: abort after queued account retry — terminating stream without retrying");
			queryCtx.resetTurnState(model);
			updateTurnResponseModel(queryModel.id, queryCtx);
			queryCtx.turnOutput!.stopReason = "aborted";
			queryCtx.turnOutput!.errorMessage = "Operation aborted";
			this.reentryStream.push({ type: "error", reason: "aborted", error: queryCtx.turnOutput! });
			this.reentryStream.end();
			return;
		}
		debug(`provider: starting account retry after ${this.retryFailure?.kind ?? "failure"}; excluded=${[...rotationState.excludedProfileIds].join(",")}`);
		// The retry re-enters with Pi's context, which ends in the results this
		// query was continuing from: it continues the same way.
		if (continuesFailedReply) {
			const current = peekCtx();
			if (current) current.failedCallback = { toolCallIds: new Set(queryCtx.callbackResultIds) };
		}
		const retryStream = this.fresh.retry();
		// End exactly once per outcome. Ending in a `finally` ran on
		// the throw path too, BEFORE reentryFailed could push its error
		// event — and EventStream.push is a silent no-op after end, so a failed
		// rotation ended the turn with no error event at all. Success ends
		// here; every throw ends in reentryFailed, after the error is pushed.
		for await (const event of retryStream) this.reentryStream.push(event);
		this.reentryStream.end();
	}

	private reentryFailed(error: unknown): void {
		const { model, queryModel } = this.fresh;
		const queryCtx = this.ctx;
		debug("provider: re-entry pipeline failed:", error);
		const restart = queryCtx.restartRequest;
		if (Boolean(restart)) {
			queryCtx.restartRequest = null;
			this.reentryStream = restart.stream;
			queryCtx.resetTurnState(restart.model);
		} else {
			queryCtx.resetTurnState(model);
			updateTurnResponseModel(queryModel.id, queryCtx);
		}
		// The previous turn may already have been delivered. Re-entry errors are
		// represented by a fresh message instead of mutating that sealed object.
		queryCtx.turnOutput!.stopReason = "error";
		queryCtx.turnOutput!.errorMessage = error instanceof Error ? error.message : String(error);
		this.reentryStream.push({ type: "error", reason: "error", error: queryCtx.turnOutput! });
		this.reentryStream.end();
	}
}
