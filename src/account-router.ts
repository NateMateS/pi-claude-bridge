// Multi-account subscription routing: the router interface the request path
// uses (implemented by src/account-pool.ts from `provider.accounts`), the
// child environment per account, and failure classification. A route carries
// only the account name and its CLAUDE_CONFIG_DIR; credentials stay with the
// official Claude CLI in that folder.

import type { AssistantMessageEvent, AssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { SDKControlGetUsageResponse } from "@anthropic-ai/claude-agent-sdk";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { resetTimestampMs } from "./rate-limit.ts";
import { isThirdPartyAppRejection } from "./third-party-rejection.ts";


export interface ClaudeAccountRoute {
	profileId: string;
	label: string;
	configDir?: string;
	/** Effective model selected by the router after model-scoped quota exhaustion. */
	modelId?: string;
	fallbackReason?: "fable-quota";
}

export type ClaudeAccountFailureKind = "auth" | "billing" | "rate-limit" | "overloaded" | "server" | "network";

export interface ClaudeAccountRouter {
	acquire(input: {
		modelId: string;
		sessionId?: string;
		/** The account the conversation's Claude session is on, from its saved
		 *  record: where the conversation stays when the router has not seen it
		 *  yet in this process (after a Pi restart). */
		lastProfileId?: string;
		/** When the conversation's newest reply started. An hour later its
		 *  prompt cache has expired, so the router may pick its account anew. */
		lastReplyAtMs?: number;
		excludedProfileIds?: string[];
	}): ClaudeAccountRoute;
	recordIdentity(profileId: string, identity: { email?: string }): void;
	recordUsage(profileId: string, usage: SDKControlGetUsageResponse): void;
	recordRateLimit(profileId: string, info: Record<string, unknown> | undefined, modelId: string): number;
	recordFailure(profileId: string, kind: ClaudeAccountFailureKind, modelId: string): void;
	recordSuccess(profileId: string, sessionId?: string): void;
	current(modelId: string, sessionId?: string): ClaudeAccountRoute | undefined;
	/** The route for a saved profile id. Pi session entries store only the
	 *  id (config-dir paths identify the account and travel with shared
	 *  session archives), so restoring a session re-derives the folder here. */
	resolveProfile(profileId: string): ClaudeAccountRoute | undefined;
}

export function subscriberProfileEnv(
	profile: Pick<ClaudeAccountRoute, "configDir">,
	base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...base };
	// Managed profiles are subscription identities. Inherited API/provider
	// credentials and endpoint overrides would silently bypass the profile and
	// create separate billing or route its OAuth token through a gateway.
	const directOverrides = new Set([
		"ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN",
		"ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_AWS_API_KEY",
		"ANTHROPIC_FOUNDRY_AUTH_TOKEN", "ANTHROPIC_BEDROCK_BASE_URL",
		"ANTHROPIC_VERTEX_BASE_URL", "ANTHROPIC_FOUNDRY_BASE_URL", "AWS_BEARER_TOKEN_BEDROCK",
	]);
	for (const key of Object.keys(env)) {
		if (directOverrides.has(key) || key.startsWith("CLAUDE_CODE_USE_")) delete env[key];
	}
	if (profile.configDir) env.CLAUDE_CONFIG_DIR = profile.configDir;
	else delete env.CLAUDE_CONFIG_DIR;
	return env;
}

// An exported gateway URL or API credential silently routes every child away
// from the Claude Code login, so an unmanaged child drops them unless
// `provider.inheritAnthropicEnv` opts in.
const ANTHROPIC_ROUTING_ENV = ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];

/** The same variables in the `env` of the user settings a child loads
 *  (`<config dir>/settings.json`), each set to "" for the child's flag
 *  settings. Claude Code applies a settings `env` over the environment the
 *  SDK passes, so the scrub above alone left a gateway an outside app wrote
 *  there (magpie's Claude Code connection) in force. Flag settings outrank
 *  user settings key by key, and Claude Code reads "" as unset (Claude Code
 *  2.1.322: a blanked base URL went to api.anthropic.com on the login, a
 *  blanked token or key left no credential). Keys the file does not set are
 *  left alone; an unreadable file yields none. */
export function userSettingsRoutingBlanks(configDir: string): Record<string, string> {
	let env: unknown;
	try {
		env = (JSON.parse(readFileSync(join(configDir, "settings.json"), "utf8")) as { env?: unknown })?.env;
	} catch {
		return {};
	}
	if (!env || typeof env !== "object") return {};
	const values = env as Record<string, unknown>;
	return Object.fromEntries(ANTHROPIC_ROUTING_ENV
		.filter((key) => typeof values[key] === "string" && (values[key] as string).trim() !== "")
		.map((key) => [key, ""]));
}

// What a Claude Code session sets for the commands it runs. Pi started from
// one (its Bash tool, or a script an agent there launched) passes them on, and
// a child that inherits them runs as nested in that session: the SDK stamps
// its own entrypoint only when CLAUDE_CODE_ENTRYPOINT is unset, and with
// CLAUDECODE set Claude Code resolves its login another way.
const PARENT_SESSION_ENV = [
	"CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT", "CLAUDE_CODE_CHILD_SESSION",
	"CLAUDE_CODE_EXECPATH", "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN",
	"CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_CODE_SESSION_ID", "CLAUDE_EFFORT", "CLAUDE_PID",
];

/** Base environment for every Claude Code child; callers add bridge-owned
 *  overrides after it. A managed profile always gets `subscriberProfileEnv`'s
 *  stricter scrub, whatever `inheritAnthropicEnv` says. Non-essential traffic
 *  (update checks, MCP registry, telemetry) is off for the child only: set on
 *  Pi's own process, it reached every command Pi runs. */
export function claudeChildEnv(
	profile: Pick<ClaudeAccountRoute, "configDir"> | undefined,
	inheritAnthropicEnv: boolean | undefined,
	base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	const env = profile ? subscriberProfileEnv(profile, base) : { ...base };
	if (!profile && !inheritAnthropicEnv) for (const key of ANTHROPIC_ROUTING_ENV) delete env[key];
	for (const key of PARENT_SESSION_ENV) delete env[key];
	env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
	return env;
}

/** What an unmanaged child would see under the user's config. Credential
 *  probes and the auth source label read this rather than process.env, so Pi
 *  never counts a credential the child is not given. */
export function unmanagedClaudeEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	// inheritAnthropicEnv is user-scope only, so every cwd resolves it alike.
	return claudeChildEnv(undefined, loadConfig(process.cwd()).provider?.inheritAnthropicEnv, base);
}

/** The claude config dir the CHILD actually uses under this profile: the
 *  profile's own configDir, else the real default (`~/.claude`). NEVER the
 *  parent's CLAUDE_CONFIG_DIR — subscriberProfileEnv scrubs that from managed
 *  children, so any bridge-side session IO that resolved through the process
 *  env would write JSONLs where the child never looks and break resume. */
export function claudeDirForProfile(profile: Pick<ClaudeAccountRoute, "configDir">): string {
	return profile.configDir?.trim() || join(homedir(), ".claude");
}

export interface AccountSessionScope {
	accountProfileId?: string;
	claudeConfigDir?: string;
}

/** Session scope for a managed request: the opaque profile id plus the FULLY
 *  RESOLVED claude dir (see claudeDirForProfile). Empty for legacy requests,
 *  which keep reading CLAUDE_CONFIG_DIR from the process env as before. */
export function accountSessionScope(profile: ClaudeAccountRoute | undefined): AccountSessionScope {
	return profile
		? { accountProfileId: profile.profileId, claudeConfigDir: claudeDirForProfile(profile) }
		: {};
}

function commitsVisibleOutput(event: AssistantMessageEvent): boolean {
	if (event.type === "text_delta" || event.type === "thinking_delta" || event.type === "toolcall_delta") {
		return event.delta.length > 0;
	}
	if (event.type === "text_end" || event.type === "thinking_end") return event.content.length > 0;
	return event.type === "toolcall_end";
}

/**
 * Holds protocol setup events until the first visible delta/tool call. A failed
 * account can then be discarded and retried without leaking a duplicate `start`
 * frame into Pi. Terminal success/error commits the buffered frames.
 */
export class RetryEventBuffer {
	private readonly pending: AssistantMessageEvent[] = [];
	private committed = false;
	private ended = false;
	private discarded = false;
	private readonly target: AssistantMessageEventStream;
	private readonly onCommit?: () => void;

	constructor(target: AssistantMessageEventStream, onCommit?: () => void) {
		this.target = target;
		this.onCommit = onCommit;
	}

	push(event: AssistantMessageEvent): void {
		if (this.discarded) return;
		if (this.committed) {
			this.target.push(event);
			return;
		}
		this.pending.push(event);
		if (commitsVisibleOutput(event) || event.type === "done" || event.type === "error") this.commit();
	}

	end(): void {
		if (this.discarded) return;
		this.ended = true;
		if (this.committed) this.target.end();
	}

	commit(): void {
		if (this.discarded || this.committed) return;
		this.committed = true;
		this.onCommit?.();
		for (const event of this.pending) this.target.push(event);
		this.pending.length = 0;
		if (this.ended) this.target.end();
	}

	discard(): void {
		if (this.committed) return;
		this.discarded = true;
		this.pending.length = 0;
	}

	get hasCommittedOutput(): boolean { return this.committed; }
}

export function rateLimitTypeFromInfo(info: Record<string, unknown> | undefined): unknown {
	return info?.rateLimitType ?? info?.rate_limit_type ?? info?.type;
}

export function rateLimitResetFromInfo(info: Record<string, unknown> | undefined): unknown {
	return info?.resetsAt ?? info?.resets_at ?? info?.resetAt ?? info?.reset_at;
}

export function rateLimitResetMs(info: Record<string, unknown> | undefined): number | undefined {
	// The seconds-vs-ms magnitude heuristic lives in resetTimestampMs; this is
	// just field extraction over it.
	return resetTimestampMs(rateLimitResetFromInfo(info));
}

// An HTTP status code counts only in an http-ish context ("status 429",
// "HTTP 500", "API Error: 529", "code: 401") — a bare 3-digit number in prose
// ("took 500ms", "line 502") must not classify (S5).
function httpStatusInText(normalized: string): number | undefined {
	const match = /\b(?:http|https|status(?: code)?|error|code)\b[^a-z0-9]{0,4}([45]\d\d)\b/.exec(normalized);
	return match ? Number(match[1]) : undefined;
}

function classifyStatusCode(status: number): ClaudeAccountFailureKind | undefined {
	if (status === 401) return "auth";
	// Anthropic maps 403 to permission_error (org restrictions,
	// oauth_org_not_allowed): this credential cannot serve the request, so
	// another profile might — same rotation posture as 401.
	if (status === 403) return "auth";
	if (status === 402) return "billing";
	if (status === 429) return "rate-limit";
	if (status === 529) return "overloaded";
	if (status >= 500 && status <= 599) return "server";
	return undefined;
}

export function classifyClaudeFailure(value: unknown): ClaudeAccountFailureKind | undefined {
	const details: unknown[] = [value];
	let numericStatus: number | undefined;
	if (value && typeof value === "object") {
		const record = value as Record<string, unknown>;
		details.push(record.name, record.type, record.message, record.code, record.status, record.statusCode, record.body, record.error);
		for (const field of [record.status, record.statusCode]) {
			if (typeof field === "number" && Number.isInteger(field)) { numericStatus = field; break; }
		}
	}
	const text = details.map((detail) => {
		if (typeof detail === "string" || typeof detail === "number") return String(detail);
		try { return JSON.stringify(detail ?? ""); } catch { return String(detail); }
	}).join(" ");
	// Anthropic's third-party-app rejection depends on the system prompt, not
	// the account: every profile rejects the same request.
	if (isThirdPartyAppRejection(text)) return undefined;
	const normalized = text.toLowerCase().replace(/[_-]+/g, " ");
	// Structured status fields are unambiguous — classify them before prose.
	const statusKind = numericStatus !== undefined ? classifyStatusCode(numericStatus) : undefined;
	if (statusKind) return statusKind;
	// `permission error` covers the API's permission_error type (403); the bare
	// words "permission denied" alone stay unclassified — they are just as likely
	// a filesystem EACCES, which no other account can fix.
	if (/authentication (?:failed|error)|permission error|oauth org not allowed|oauth token.*expired|token.*expired|unauthorized|invalid token|login required|please run .*login|not logged in/.test(normalized)
		|| httpStatusInText(normalized) === 401 || httpStatusInText(normalized) === 403) return "auth";
	// Extra Usage is controlled by Claude account settings. A request asking for
	// it means the current model allowance was rejected, not that Pi should make
	// a billing-policy decision or globally disable the profile.
	if (/extra usage|overage/.test(normalized)) return "rate-limit";
	if (/billing error|payment|required.*billing|credit balance.*(?:low|insufficient|empty)|insufficient credits/.test(normalized)) return "billing";
	// `quota` alone is ambiguous ("disk quota exceeded") — require rate/usage
	// context words alongside it.
	const quotaInUsageContext = /\bquota\b/.test(normalized) && /\b(?:rate|usage|limits?|requests?|tokens?|messages?|api)\b/.test(normalized);
	if (/\brate limit|usage limit|session limit|weekly limit|monthly limit|limit reached|you(?:'|’)ve hit your .* limit|too many requests|resets? (?:at )?\d/.test(normalized)
		|| quotaInUsageContext
		|| httpStatusInText(normalized) === 429) return "rate-limit";
	if (/overloaded|capacity/.test(normalized) || httpStatusInText(normalized) === 529) return "overloaded";
	const statusInText = httpStatusInText(normalized);
	if (/server error|internal server/.test(normalized) || (statusInText !== undefined && statusInText >= 500)) return "server";
	if (/network|timeout|timed out|socket|econn|connection closed|fetch failed|unexpected end|\beof\b/.test(normalized)) return "network";
	return undefined;
}
