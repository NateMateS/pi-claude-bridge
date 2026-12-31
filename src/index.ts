import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createAssistantMessageEventStream, getCurrentSystemPrompt, type AssistantMessage, type AssistantMessageEventStream, type Context, type Model, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { PROVIDER_ID, lastConversationIndex } from "./convert.ts";
import { FAILED_REPLY_RETRY_PROMPT } from "./user-prompt.ts";
import { systemPromptNotes } from "./system-notes.ts";
import { buildModels } from "./models.ts";
import { ctx, deleteQueryLane, isForkLane, laneInUse, openForkLane, peekCtx, releaseForkLane, requestLaneFor, sessionQueryContexts } from "./query-state.ts";
import { answerOrphanedResults, deliverToolResults, extractAllToolResults, onPiHistoryReplaced, restartContext, resultIdsOf, takeFailedReplyRetry } from "./tool-result-callback.ts";
import { resolveMcpTools } from "./mcp-tool-handlers.ts";
import { awaitForkedRebuild, startFreshQuery, type FreshQuery, type RequestRetryState } from "./query-run.ts";
import { loadConfig, recordProjectTrust, retiredAccountKeys } from "./config.ts";
import { hasClaudeCredentials } from "./auth-presence.ts";
import { buildNativeProvider, takesPlainRegistration } from "./native-provider.ts";
import { debug, moduleInstanceId } from "./debug.ts";
import { logVersions } from "./versions.ts";
import { noteAnomaly, notePromptSource, takeAgentNotice } from "./agent-notice.ts";
import { preflightClaudeExecutable, resolveClaudeExecutable } from "./claude-executable.ts";
import { connectorsEnabledFor, settingSourcesForQuery } from "./connectors.ts";
import { deleteSharedSessionLane, forgetLaneDialogUI, getExtensionApi, getSharedSession, noteReloadWithLiveWriter, recordLaneDialogUI, recordStartedLane, safeNotify, setExtensionApi, setPiUI, setSharedSession, takeModelSwitch, takeReloadWithLiveWriter, takeStartedLane, type SessionState } from "./bridge-state.ts";
import { primeConnectorServers } from "./connector-runtime.ts";
import { cancelScheduledSessionPersistence, isForeignConversation, persistedClaudeSessionId, restoreSharedSessionFromPi, schedulePersistSharedSession, syncSharedSession } from "./session-persistence.ts";
import { noteUnsavedLane } from "./session-ledger.ts";
import { endPiSessionLane, retireLaneSessions } from "./session-retirement.ts";
import { scheduleRetirementJournalSweep } from "./retirement-journal.ts";
import { registerAccountCheck } from "./account-check.ts";
import { unmanagedClaudeEnv } from "./child-env.ts";
import { registerBridgeCommands } from "./bridge-commands.ts";
import { outboundSystemPrompt } from "./query-options.ts";
import { currentRequestLaneId, runInRequestLane } from "./request-lane.ts";
import { isLivePiSession, piSessionCwd, systemPromptOrigin } from "./pi-sessions.ts";
import { attachRequestTiming, startRequestTiming, type RequestTiming } from "./request-timing.ts";
import { claimMagpieModelNotice, magpieModelNotice } from "./magpie-notice.ts";

// A fresh copy of the bridge, as Pi loads one on /reload, is reached only
// through this entry, so tests swap that copy's SDK query factory here.
export { __testSetSdkQueryFactory } from "./sdk-query.ts";

// --- Constants ---

// Two process-global tokens govern provider registration. An in-process
// subagent loads THIS module again as a fresh instance, and must neither
//   (1) overwrite the parent's `streamSimple` in the shared ModelRegistry (the
//       parent would deliver tool results to the child's empty state), nor
//   (2) take over registration (a parent that loaded uncredentialed would lose
//       ownership to a child loaded after login).
//
// PRIMARY_INSTANCE_KEY: claimed unconditionally by the first-loaded instance.
// Only the primary may register, unregister or claim the stream guard; other
// instances no-op. Closes (2).
//
// ACTIVE_STREAM_SIMPLE_KEY: the registered instance's `streamSimple`, claimed
// by the primary while a registration is live. It is the "already registered"
// flag and the routing target for reentrant subagent calls. Closes (1).
//
// Both are released on session_shutdown (incl. /reload) by releaseProviderTokens
// so the next module load starts clean. See applyProviderRegistration for the
// upsert flow.
const PRIMARY_INSTANCE_KEY = Symbol.for("claude-bridge:primaryInstance");
const ACTIVE_STREAM_SIMPLE_KEY = Symbol.for("claude-bridge:activeStreamSimple");
// Deliberately NOT Symbol.for: retry state rides options between the resend
// re-entry and the original call within ONE module instance only.
const RETRY_STATE_KEY = Symbol("claude-bridge:retryState");

type BridgeStreamOptions = SimpleStreamOptions & {
	[RETRY_STATE_KEY]?: RequestRetryState;
};

const MODELS = buildModels(getBuiltinModels("anthropic"));

// Process-wide, since parent and in-process child agents load separate copies:
// the leftover account keys are told once per Pi process.
const RETIRED_ACCOUNT_KEYS_TOLD = Symbol.for("pi-claude-bridge.retired-account-keys-told.v1");

/** Tell the user, once per process, that the account keys their config still
 *  sets do nothing: the bridge runs one Claude login per folder. */
function noteRetiredAccountKeys(): void {
	const keys = retiredAccountKeys();
	const host = globalThis as Record<symbol, unknown>;
	if (keys.length === 0 || host[RETIRED_ACCOUNT_KEYS_TOLD]) return;
	host[RETIRED_ACCOUNT_KEYS_TOLD] = true;
	safeNotify(`Pi Claude: claude-bridge.json still sets ${keys.join(" and ")}, which the bridge ignores. It uses one Claude login; magpie (https://usemagpie.ai) or another outside account switcher moves that login between accounts.`, "warning");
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
//   - load: build + register the provider (queued by the loader until bindCore),
//     and say first that it is signed in, where it is (sayConfigured).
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

/** A login the default-scope child can use, judged with the setting sources
 *  its queries load (query-options.ts), since an apiKeyHelper runs only from
 *  user settings. */
function hasDirectClaudeLogin(cwd: string): boolean {
	const config = loadConfig(cwd);
	return hasClaudeCredentials(unmanagedClaudeEnv(), undefined, settingSourcesForQuery(connectorsEnabledFor(config), config.provider?.settingSources));
}

/** Tells Pi with the registration itself that Claude can be used. Without it Pi
 *  knows only once a check of its own has ended, which it starts beside its own
 *  start (ModelRuntime.registerNativeProvider): on a busy computer it had
 *  picked its model by then, and came up on another provider that has a key, a
 *  chat of Claude's opened again included. A key in a plain registration counts
 *  at once, and the loader applies plain registrations before native ones,
 *  whatever their order here. The native one then takes this one's place, and
 *  its own check says from there on whether Claude is signed in. */
function sayConfigured(pi: ExtensionAPI): void {
	let modelsJson: string | undefined;
	try {
		// The very file Pi holds the registration against: its own word for the folder, which piUserDir() isn't for every value of the variable.
		modelsJson = readFileSync(join(getAgentDir(), "models.json"), "utf8");
	} catch (error) {
		// Only a file that isn't there says for certain that it holds nothing about this provider.
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
	}
	if (takesPlainRegistration(modelsJson)) pi.registerProvider(PROVIDER_ID, { apiKey: "not-used" });
	else debug("load: models.json has an entry for this provider that a plain registration could fail over; Pi learns of the login from its own check");
}

function applyProviderRegistration(trigger: string): void {
	const pi = getExtensionApi();
	if (!pi) { debug(`${trigger}: applyProviderRegistration skipped — no extensionApi`); return; }
	const g = globalThis as Record<symbol, any>;
	const isPrimary = claimPrimaryInstance();
	if (!isPrimary) {
		debug(`${trigger}: registration noop — non-primary instance (module=${moduleInstanceId})`);
		return;
	}
	const credentialed = hasDirectClaudeLogin(process.cwd());
	debug(`${trigger}: native registration upsert, credentialed=${credentialed} (module=${moduleInstanceId})`);
	// Start the connector inventory now, not on the first turn: the query path
	// can only read a synchronous snapshot, so priming here is what gets the
	// declarations in place before turn 1. Fire and forget —
	// registration must not wait on the network.
	if (hasDirectClaudeLogin(process.cwd()) && connectorsEnabledFor(loadConfig(process.cwd()))) primeConnectorServers();
	// Claim ordering: stream guard BEFORE registerProvider so a concurrent
	// subagent can never observe a registered provider without an owner.
	g[ACTIVE_STREAM_SIMPLE_KEY] = streamClaudeAgentSdk;
	try {
		nativeProviderInstance ??= buildNativeProvider(
			MODELS,
			streamClaudeAgentSdk as (...args: unknown[]) => unknown,
			process.env,
			() => hasDirectClaudeLogin(process.cwd()),
		);
		if (trigger === "load" && credentialed) sayConfigured(pi);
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
 *  the stream unit tests, which drive it with a fake SDK factory.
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

/** `inherited`: a re-entry (restart, resend) answers on another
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
	// owner gets it. A restart or resend replaces this call's query in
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
	// prompt rides on the context, so a resend of this request repeats it.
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
	// if no Claude login exists,
	// (a) re-upsert the provider (primary-only) so pi's availability recompute
	// hides the models, and (b) fail this request with a clear, actionable
	// message instead of letting the SDK spawn die with a generic error. The
	// check is cheap (existsSync, env and bridge-config reads only, no
	// credential contents).
	if (!hasDirectClaudeLogin(cwd)) {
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

	// A resend after a login change (query-run.ts requestLoginRetry) carries
	// the retry state on its options, so it is sent again only once.
	const retryState: RequestRetryState = (options as BridgeStreamOptions | undefined)?.[RETRY_STATE_KEY] ?? {};
	// Captured ONCE: completion and teardown can run after a quarantine handed
	// the lane to a new context.
	const attemptCtx = ctx();

	const { mcpTools, customToolNameToSdk, customToolNameToPi } = resolveMcpTools(context);

	// Config + executable preflight run BEFORE syncSharedSession on purpose: the
	// sync's REBUILD path is destructive (deleteSession + createSession + save),
	// so a misconfigured executable must fail this query while the previous
	// session file is still intact.
	const bridgeConfig = loadConfig(cwd);
	const providerSettings = bridgeConfig.provider ?? {};
	const claudeExecutable = resolveClaudeExecutable(providerSettings.pathToClaudeCodeExecutable);
	const claudeExecutablePreflight = claudeExecutable ? preflightClaudeExecutable(claudeExecutable, cwd) : undefined;

	const cursorBeforeSync = getSharedSession()?.cursor ?? null;
	// The system prompt this request would send for a history, for the notes
	// that carry Pi's later system messages (system-notes.ts).
	const renderSystemPrompt = (messages: Context["messages"]): string => outboundSystemPrompt({
		queryModel: model, bridgeConfig, systemPrompt: getCurrentSystemPrompt(messages), systemPromptOrigin: systemPromptOrigin(messages, options),
	}).prompt;
	const systemNotes = systemPromptNotes(context.messages, renderSystemPrompt);
	const fresh: FreshQuery = {
		model, context, promptContext, continuesFailedReply, options, laneId, releaseEphemeralLane, stream, timing, cwd, lastMsg, retryState,
		attemptCtx, mcpTools, customToolNameToPi, bridgeConfig, providerSettings, claudeExecutable,
		claudeExecutablePreflight, cursorBeforeSync, systemNotes, renderSystemPrompt,
		// Re-entries continue THIS lane's conversation: never re-select it
		// (requestLaneFor), which could move a fork's retry elsewhere.
		startAgain: (againModel, againContext, againOptions, againTiming) =>
			runInRequestLane(laneId, () => streamClaudeAgentSdkInLane(againModel, againContext, againOptions, againTiming)),
		retry: () => runInRequestLane(laneId, () => streamClaudeAgentSdkInLane(model, context, {
			...(options ?? {}),
			[RETRY_STATE_KEY]: retryState,
		} as BridgeStreamOptions, timing)),
	};
	// A forked rebuild awaits the SDK: by then the request may be cancelled, or
	// a session shutdown may have ended its lane (a new context replaced this
	// request's).
	const requestEnded = (): boolean => options?.signal?.aborted === true || peekCtx() !== attemptCtx;
	const synced = syncSharedSession(promptContext.messages, cwd, customToolNameToSdk, model.id, {
		cancelled: requestEnded,
		customToolNameToPi,
		systemNotes,
	});
	if (!(synced instanceof Promise)) return startFreshQuery(fresh, synced);
	awaitForkedRebuild(fresh, synced, requestEnded);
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
	registerAccountCheck(pi);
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
		recordLaneDialogUI(ctx.sessionManager.getSessionId(), ctx.ui, ctx.hasUI);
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
		// magpie's Connect moves Pi's default model onto magpie's own Claude
		// bridge (magpie-notice.ts). Only a session with UI claims the notice.
		const magpieNotice = ctx.hasUI ? magpieModelNotice(ctx.model, MODELS.map((model) => model.id)) : undefined;
		if (magpieNotice && hasDirectClaudeLogin(ctx.cwd) && claimMagpieModelNotice()) {
			safeNotify(magpieNotice, "info");
		}
		// Only a session with UI is told about leftover account keys.
		if (ctx.hasUI) noteRetiredAccountKeys();
	}));
	// The user chose, in the bridge's question about a flagged request, to
	// keep this chat on the fallback model: Claude Code already moved the turn
	// there, and Pi's model follows once the turn has ended (refusal-dialog.ts).
	pi.on("agent_end", async (_event, ctx) => {
		const modelId = takeModelSwitch(ctx.sessionManager.getSessionId());
		if (modelId === undefined || ctx.model?.provider === PROVIDER_ID && ctx.model.id === modelId) return;
		const model = ctx.modelRegistry.find(PROVIDER_ID, modelId);
		const switched = model ? await pi.setModel(model).catch(() => false) : false;
		debug(`refusal dialog: chat switched to ${modelId}: ${switched}`);
		if (!switched) safeNotify(`Pi Claude: could not switch this chat to ${modelId}; pick it with /model.`, "warning");
	});
	pi.on("session_shutdown", async (event, ctx) => {
		const sessionId = takeStartedLane(ctx.sessionManager) ?? ctx.sessionManager.getSessionId();
		forgetLaneDialogUI(sessionId);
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
