// Pure assembly of the Claude Agent SDK query options for one bridge query.
// Extracted from index.ts (pure move): no closures — reads config, env, and
// the provided context only.

import { randomUUID } from "node:crypto";
import { type CacheRetention, type Model, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { createSdkMcpServer, type query, type EffortLevel, type SettingSource } from "@anthropic-ai/claude-agent-sdk";
import { childCredentialEnv } from "./child-env.ts";
import { chosenAccount } from "./chosen-account.ts";
import { safeNotify } from "./bridge-state.ts";
import { spawnClaudeCodeWithDiagnostics } from "./claude-executable.ts";
import { carriesPiDefaultBase, normalizeEffortLevel, resolveSystemPrompt, type Config } from "./config.ts";
import { connectorQueryOptions, connectorWriteModeFor, connectorsEnabledFor, settingSourcesForQuery } from "./connectors.ts";
import { connectorServersSnapshot } from "./connector-runtime.ts";
import { PROVIDER_ID } from "./convert.ts";
import { debug, makeCliDebugOptions } from "./debug.ts";
import { fallbackModelForPrimaryModel } from "./models.ts";
import { piMainPromptEvidence, type SystemPromptOrigin } from "./pi-sessions.ts";
import { REFUSAL_FALLBACK_DIALOG, flaggedRequestMode, type FlaggedRequestMode } from "./refusal-dialog.ts";

// --- Effort level mapping ---
// Pi reasoning levels → CC SDK effort levels

const REASONING_TO_EFFORT: Record<string, EffortLevel> = {
	minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "max", max: "max",
};

function normalizeEffortOverrideModelKey(value: string): string {
	const key = value.trim().toLowerCase();
	return key.startsWith(`${PROVIDER_ID}/`) ? key.slice(PROVIDER_ID.length + 1) : key;
}

export function resolveConfiguredEffort(
	modelId: string,
	reasoningEffort: EffortLevel | undefined,
	providerConfig?: Config["provider"],
): EffortLevel | undefined {
	const target = normalizeEffortOverrideModelKey(modelId);
	for (const [key, rawEffort] of Object.entries(providerConfig?.modelEffortOverrides ?? {})) {
		const normalizedKey = normalizeEffortOverrideModelKey(key);
		if (normalizedKey !== "*" && normalizedKey !== target) continue;
		const effort = normalizeEffortLevel(rawEffort) as EffortLevel | undefined;
		if (effort) return effort;
	}
	return (normalizeEffortLevel(providerConfig?.forceEffort) as EffortLevel | undefined) ?? reasoningEffort;
}

export interface BuildClaudeQueryOptionsInput {
	cwd: string;
	/** The model this query runs: the one Pi requested. */
	queryModel: Model<any>;
	bridgeConfig: Config;
	systemPrompt?: string;
	/** Where the system prompt came from; without it the prompt is treated as
	 * a caller's own and sent unchanged. */
	systemPromptOrigin?: SystemPromptOrigin;
	/** The system prompt a fork request's session sent last, which the fork
	 * sends instead of one rendered from its own system messages. */
	inheritedSystemPrompt?: string;
	/** Pi reasoning level from the stream options, if any. */
	reasoning?: string;
	/** The prompt cache the request asks for (Pi's stream option), if any. */
	cacheRetention?: CacheRetention;
	resumeSessionId: string | null;
	mcpServers?: Record<string, ReturnType<typeof createSdkMcpServer>>;
	claudeExecutable?: string;
	/** Asks the person at the Pi session whether a flagged request moves to
	 * the fallback model (refusal-dialog.ts). Absent when nobody can answer:
	 * no UI, or a query that only warms the cache. */
	refusalDialog?: NonNullable<NonNullable<Parameters<typeof query>[0]["options"]>["onUserDialog"]>;
}

export interface BuiltClaudeQueryOptions {
	queryOptions: NonNullable<Parameters<typeof query>[0]["options"]>;
	// Diagnostics-ish bits the caller's debug line reports.
	enableCloudMcp: boolean;
	/** `pi-main:<evidence>` for Pi's main agent prompt, the only prompt a
	 * configured replacement changes in full; `caller-pi-base` for another
	 * prompt that carries Pi's default base; `caller` for any other prompt;
	 * `inherited` for the prompt a fork request took from its session. */
	systemPromptSource: "pi-main:sections" | "pi-main:session" | "caller-pi-base" | "caller" | "inherited";
	/** The system prompt the query sends. */
	systemPrompt: string;
	effort?: EffortLevel;
	fallbackModel?: string;
	/** What a flagged request does in this query. */
	flaggedRequests: FlaggedRequestMode;
}

let inheritNotAppliedNoted = false;

/** Said once: provider.inheritAnthropicEnv does nothing in a session kept to
 *  one account (child-env.ts inheritsAnthropicEnv). */
function noteInheritNotApplied(): void {
	if (inheritNotAppliedNoted) return;
	inheritNotAppliedNoted = true;
	const message = "Claude bridge: provider.inheritAnthropicEnv is on, but this session was given a Claude account of its own, so its requests go to Anthropic on that account.";
	debug(message);
	safeNotify(message, "info");
}

interface OutboundSystemPrompt {
	prompt: string;
	source: BuiltClaudeQueryOptions["systemPromptSource"];
}

/** The system prompt a query sends Claude. Pi's main agent prompt takes the
 * configured replacement; a prompt from compaction or an extension's own call
 * keeps its instructions. Another prompt that carries Pi's default base (an
 * in-process subagent the bridge never saw start, a copy of Pi's prompt) has
 * only that base replaced, whatever preservePiContext says: Anthropic refuses
 * it as it is, and the caller's own text must still reach Claude. The
 * preamble tells resolveSystemPrompt whether Pi built the base. */
export function outboundSystemPrompt(
	input: Pick<BuildClaudeQueryOptionsInput, "queryModel" | "bridgeConfig" | "systemPromptOrigin"> & { systemPrompt: string },
): OutboundSystemPrompt {
	const { queryModel, bridgeConfig, systemPrompt, systemPromptOrigin } = input;
	const modelKey = `${queryModel.provider}/${queryModel.id}`;
	const evidence = piMainPromptEvidence(systemPromptOrigin);
	if (!evidence) {
		if (systemPromptOrigin?.preamble !== undefined || !carriesPiDefaultBase(systemPrompt)) return { prompt: systemPrompt, source: "caller" };
		return { prompt: resolveSystemPrompt(systemPrompt, modelKey, { ...bridgeConfig.systemPrompt, preservePiContext: true }), source: "caller-pi-base" };
	}
	return {
		prompt: resolveSystemPrompt(systemPrompt, modelKey, bridgeConfig.systemPrompt, systemPromptOrigin?.preamble),
		source: `pi-main:${evidence}`,
	};
}

/** Claude Code's switch for the prompt cache a request asks for through Pi's
 *  `cacheRetention`, set in that query's child only. Pi sends "none" with its
 *  one-shots (compaction and branch summaries, an extension's own summary),
 *  whose cache nothing reads back; Pi's own providers then write none, and
 *  without this Claude Code wrote them at a subscription's one-hour price.
 *  "short" and "long" are the five-minute and one-hour caches. A request
 *  without it (a session's own turns) keeps Claude Code's policy. A switch the
 *  bridge's process inherits, or a setting, still applies. Claude Code 2.1.322
 *  turns caching off for DISABLE_PROMPT_CACHING, or for a per-model switch
 *  (DISABLE_PROMPT_CACHING_HAIKU, _SONNET, _OPUS, _FABLE, _MYTHOS) naming the
 *  request's model. Otherwise it takes the main conversation's lifetime from
 *  the first of: FORCE_PROMPT_CACHING_5M, CLAUDE_CODE_PROMPT_CACHE_TTL ("5m"
 *  or "1h"), the `promptCacheTtl` setting, an agent's frontmatter,
 *  ENABLE_PROMPT_CACHING_1H, its own default (one hour on a subscription
 *  within its limits). So "long" yields to a setting of "5m". */
export function cacheRetentionEnv(retention: CacheRetention | undefined): Record<string, string> {
	if (retention === "none") return { DISABLE_PROMPT_CACHING: "1" };
	if (retention === "short") return { FORCE_PROMPT_CACHING_5M: "1" };
	if (retention === "long") return { ENABLE_PROMPT_CACHING_1H: "1" };
	return {};
}

/** How a warm-up (sibling-cache.ts) of `model` marks the opening it writes,
 *  read from the child environment it shares with its members: the request's
 *  cacheRetention switch and those the bridge's process inherits, in Claude
 *  Code's order (cacheRetentionEnv). Anthropic refuses a request whose
 *  one-hour mark comes after a five-minute one, so the opening's mark takes
 *  the lifetime of Claude Code's own marks around it. Caching off, by
 *  DISABLE_PROMPT_CACHING or the per-model switch of the model's family: no
 *  warm-up (null). (Claude Code applies the Haiku, Sonnet and Opus switches
 *  only to its default model of that name, so a switch can cost a warm-up
 *  that would have been read, never one refused.) FORCE_PROMPT_CACHING_5M: a
 *  five-minute mark. CLAUDE_CODE_PROMPT_CACHE_TTL of "5m" or "1h": that.
 *  Otherwise a one-hour mark, with CLAUDE_CODE_PROMPT_CACHE_TTL=1h in the
 *  warm-up's child (never a member's), which outranks a `promptCacheTtl`
 *  setting, so Claude Code's own marks there are one hour too. */
export function warmupCacheMark(env: Record<string, string | undefined> | undefined, model: string): { ttl: "5m" | "1h"; env: Record<string, string> } | null {
	// Claude Code's reading of a switch: these values, any case, trimmed.
	const on = (key: string): boolean => ["1", "true", "yes", "on"].includes((env?.[key] ?? "").trim().toLowerCase());
	const family = /\b(haiku|sonnet|opus|fable|mythos)\b/.exec(model.toLowerCase())?.[1];
	if (on("DISABLE_PROMPT_CACHING") || (family && on(`DISABLE_PROMPT_CACHING_${family.toUpperCase()}`))) return null;
	if (on("FORCE_PROMPT_CACHING_5M")) return { ttl: "5m", env: {} };
	const ttl = env?.CLAUDE_CODE_PROMPT_CACHE_TTL?.trim();
	if (ttl === "5m" || ttl === "1h") return { ttl, env: {} };
	return { ttl: "1h", env: { CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" } };
}

export function buildClaudeQueryOptions(input: BuildClaudeQueryOptionsInput): BuiltClaudeQueryOptions {
	const { cwd, queryModel, bridgeConfig, systemPrompt, systemPromptOrigin, inheritedSystemPrompt, reasoning, cacheRetention, resumeSessionId, mcpServers, claudeExecutable, refusalDialog } = input;
	const providerSettings = bridgeConfig.provider ?? {};
	// Whether to expose the Claude account's claude.ai cloud MCP connectors.
	// Enabled via env or config; drives setting-sources,
	// tool isolation, and the ENABLE_CLAUDEAI_MCP_SERVERS child-env gate below.
	const enableCloudMcp = connectorsEnabledFor(bridgeConfig);
	// Connector WRITE control: read-only by default (writes denied); the one-shot
	// approved-write executor sets CLAUDE_BRIDGE_CONNECTOR_WRITE=allow / config.
	const connectorWriteMode = connectorWriteModeFor(bridgeConfig);
	// Declare the account's connected connectors explicitly so `alwaysLoad` can
	// hold startup until they attach — otherwise the turn-1 manifest is built
	// before the CLI has fetched them.
	const connectorServers = enableCloudMcp ? connectorServersSnapshot() : {};
	if (systemPrompt === undefined) throw new Error("pi-claude-bridge: missing Pi system prompt");
	const outbound: OutboundSystemPrompt = inheritedSystemPrompt !== undefined
		? { prompt: inheritedSystemPrompt, source: "inherited" }
		: outboundSystemPrompt({ queryModel, bridgeConfig, systemPrompt, systemPromptOrigin });

	// Non-connector queries load no Claude Code filesystem settings by default.
	// Connector mode needs user settings for account connector discovery.
	const settingSources: SettingSource[] = settingSourcesForQuery(
		enableCloudMcp,
		providerSettings.settingSources,
	);
	// The same source gate loads Claude Code's own instruction files: with
	// "user" (connector mode) ~/.claude/CLAUDE.md, with "project" the checkout's
	// CLAUDE.md and AGENTS.md. Pi's system prompt already carries Pi's context
	// files, so these would repeat them or add a persona written for another
	// harness. Managed/policy memory cannot be excluded.
	const claudeMdExcludes = ["**/CLAUDE.md", "**/CLAUDE.local.md", "**/AGENTS.md", "**/.claude/rules/**"];
	// Prefer the model's own thinkingLevelMap when present (pi-ai 0.72+ ships
	// per-model overrides — e.g. opus-4-7 wants xhigh→xhigh, not xhigh→max).
	// Fall back to our generic table only for an absent key. A null entry marks
	// the level unsupported on that model, and a value Claude Code does not
	// accept is untrusted; both send no effort so Claude Code's default applies.
	// The cast: Pi's ThinkingLevelMap is a pi-schema Static type, which this
	// repo's non-strict tsconfig resolves to unknown.
	const levelMap = queryModel.thinkingLevelMap as Partial<Record<ModelThinkingLevel, string | null>> | undefined;
	const mapped = reasoning ? levelMap?.[reasoning as ModelThinkingLevel] : undefined;
	const requestedEffort = reasoning
		? mapped === undefined
			? REASONING_TO_EFFORT[reasoning]
			: normalizeEffortLevel(mapped) as EffortLevel | undefined
		: undefined;
	const effort = resolveConfiguredEffort(queryModel.id, requestedEffort, providerSettings);
	// Pi sends no reasoning for its "off" level. Without a thinking mode Claude
	// Code thinks by default (adaptive, or a token budget on models without
	// adaptive thinking), so off sends the disabled mode (`--thinking disabled`).
	// A null `off` entry marks a model that cannot turn thinking off; Pi hides the
	// level there, and a caller's missing reasoning leaves Claude Code's default.
	const thinkingOff = !reasoning && levelMap?.off !== null;

	const extraArgs: Record<string, string | null> = {};
	// Opus 4.7 defaults thinking.display to "omitted" (empty thinking text in stream).
	// Force summarized so thinking_delta events arrive.
	// Deliberately the raw flag, NOT the typed `thinking` option: every non-disabled
	// ThinkingConfig also emits `--thinking adaptive` or `--max-thinking-tokens`
	// (verified in sdk.mjs flag mapping), so the typed form cannot set display
	// without overriding the model's thinking mode alongside our `--effort`.
	// A configured effort still applies with thinking off; the display does not.
	if (effort && !thinkingOff) extraArgs["thinking-display"] = "summarized";
	const fallbackModel = fallbackModelForPrimaryModel(queryModel.id);
	// A flagged request: Claude Code's switchModelsOnFlag decides whether it
	// moves to the fallback model on its own. Off, it asks a host that declares
	// the dialog and ends the turn with the refusal otherwise; the bridge always
	// sets it, so the user's own Claude Code setting never decides for Pi.
	const flaggedRequests = flaggedRequestMode(providerSettings, refusalDialog !== undefined);
	const refusalDialogOptions = flaggedRequests === "ask" && refusalDialog
		? { onUserDialog: refusalDialog, supportedDialogKinds: [REFUSAL_FALLBACK_DIALOG] }
		: {};

	// ENABLE_CLAUDEAI_MCP_SERVERS: claude.ai cloud MCP servers load on their own
	// path, which --strict-mcp-config and settingSources do not block; "0" makes
	// the loader return before any fetch. "1" only when connectors are enabled.
	// DISABLE_AUTO_COMPACT=1: pi owns context-management and propagates its own
	// /compact via session_compact (see handler in the extension entry). Letting CC
	// also autocompact would double-flush the prompt cache and races pi's
	// threshold with CC's, including CC's anti-thrashing guard.
	// CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=0: with CLAUDE_AUTO_BACKGROUND_TASKS set,
	// CC moves an MCP call still running after 120 s (this knob) to a background
	// task and answers it with a placeholder. The model then ends its turn, the
	// SDK closes the query on that result, and the call is interrupted; a Pi
	// tool's real result is orphaned. A bridge query cannot carry a background
	// task past its turn, so every MCP call stays in the foreground.
	// CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS=1: Claude Code resumes a
	// session whose last turn ended mid-turn (at a tool_result, say) as an
	// interrupted turn, with its own "Continue from where you left off." prompt
	// and a filler reply before the real one. Pi supplies every prompt, so the
	// bridge never wants that; a 1 ms max age makes every stored turn too old.
	// "0" would not do: Claude Code then falls back to its own limit (hours).
	// CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING=1: without it the API
	// holds each tool argument value until the model finishes writing it, so a
	// large write shows only its path for minutes and then arrives in one burst.
	// With it, the argument streams as it is written and Pi sees it grow.
	// CLAUDE_CODE_ELEGANT_MEADOW=0: Claude Code 2.1.308+ otherwise writes every
	// API request it sends into the session file as api-request* records, about
	// a third of a bridge transcript's bytes. The bridge never reads them.
	// CLAUDE_CODE_ENTRYPOINT: left unset, the SDK labels the child "sdk-ts", and
	// requests under that label use a plan's 5-hour window faster than the same
	// tokens from the terminal app. The bridge names itself instead of borrowing
	// another client's label.
	// autoDreamEnabled: false: Claude Code skips background memory consolidation
	// for SDK labels only. Under the bridge's own label a server flag decides,
	// and an explicit setting overrides that flag.
	// autoMemoryEnabled: false, and CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 in the flag
	// settings' env: Claude Code's auto memory is on by default and is no
	// settings source, so settingSources and claudeMdExcludes leave it on. It
	// adds the MEMORY.md Claude Code keeps for the checkout
	// (~/.claude/projects/<project>/memory/) to every request: notes written in
	// Claude Code sessions, on top of the memory Pi sends. Claude Code 2.1.322
	// reads the variable before the setting, and a falsy value (an inherited
	// CLAUDE_CODE_DISABLE_AUTO_MEMORY=0) forces auto memory on over it; flag
	// settings' env outranks the environment the SDK passes and the user
	// settings' env. Only managed settings can still turn it on.
	// The request's cacheRetention: see cacheRetentionEnv.
	// CLAUDE_CODE_DISABLE_FILE_MENTIONS: Claude Code reads a file a path after
	// `@` in the prompt names and adds its contents to the request, so a path
	// Pi's editor completed reached the model as the whole file, which Pi
	// never sent.
	// CLAUDE_CODE_SILENT_TURN_REMINDER=0: after several tool calls with no
	// text, Claude Code adds "The user hasn't heard from you in a while..." to
	// the request. A server flag decides it under the bridge's label; "1"
	// forces it on and "0" off (Claude Code 2.1.322).
	// The routing variables the scrub keeps from the child, blanked again in
	// its flag settings (childCredentialEnv).
	const { env: baseChildEnv, blanks: routingBlanks } = childCredentialEnv(providerSettings.inheritAnthropicEnv, settingSources);
	if (Object.keys(routingBlanks).length > 0) debug(`query options: the child's flag settings blank ${Object.keys(routingBlanks).join(", ")}`);
	if (providerSettings.inheritAnthropicEnv && chosenAccount()) noteInheritNotApplied();
	const childEnv = {
		...baseChildEnv,
		ENABLE_CLAUDEAI_MCP_SERVERS: enableCloudMcp ? "1" : "0",
		DISABLE_AUTO_COMPACT: "1",
		CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: "0",
		CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS: "1",
		CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING: "1",
		CLAUDE_CODE_ELEGANT_MEADOW: "0",
		CLAUDE_CODE_ENTRYPOINT: "pi-claude-bridge",
		CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
		CLAUDE_CODE_SILENT_TURN_REMINDER: "0",
		...cacheRetentionEnv(cacheRetention),
	};
	const queryOptions: NonNullable<Parameters<typeof query>[0]["options"]> = {
		cwd,
		model: queryModel.id,
		env: childEnv,
		...connectorQueryOptions(enableCloudMcp, connectorWriteMode),
		permissionMode: "bypassPermissions",
		includePartialMessages: true,
		...(fallbackModel ? { fallbackModel } : {}),
		settings: { claudeMdExcludes, autoMemoryEnabled: false, autoDreamEnabled: false, switchModelsOnFlag: flaggedRequests === "switch", ...(providerSettings.fastMode ? { fastMode: true } : {}), env: { ...routingBlanks, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } },
		...refusalDialogOptions,
		systemPrompt: { type: "custom", prompt: outbound.prompt, snapshot: false },
		extraArgs,
		strictMcpConfig: true,
		...(thinkingOff ? { thinking: { type: "disabled" as const } } : {}),
		...(effort ? { effort } : {}),
		settingSources,
		...(mcpServers || Object.keys(connectorServers).length > 0
			? { mcpServers: { ...(mcpServers ?? {}), ...connectorServers } as NonNullable<Parameters<typeof query>[0]["options"]>["mcpServers"] }
			: {}),
		// A query that resumes nothing gets its session id from the bridge, so the
		// ledger (session-ledger.ts) holds the session before Claude Code writes
		// it: Claude Code writes the transcript before its first reply.
		...(resumeSessionId ? { resume: resumeSessionId } : { sessionId: randomUUID() }),
		...(claudeExecutable ? { pathToClaudeCodeExecutable: claudeExecutable } : {}),
		spawnClaudeCodeProcess: spawnClaudeCodeWithDiagnostics,
		...makeCliDebugOptions("provider"),
	};

	return {
		queryOptions,
		enableCloudMcp,
		systemPromptSource: outbound.source,
		systemPrompt: outbound.prompt,
		...(effort ? { effort } : {}),
		...(fallbackModel ? { fallbackModel } : {}),
		flaggedRequests,
	};
}
