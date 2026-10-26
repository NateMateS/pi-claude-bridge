import { type HookCallback, type query, type SettingSource } from "@anthropic-ai/claude-agent-sdk";
import { normalizeConnectorWriteMode, type Config, type ConnectorWriteMode } from "./config.ts";
import { MCP_SERVER_NAME, MCP_TOOL_PREFIX } from "./skills.ts";
import { connectorProxyUrl, connectorServerName, type ConnectorInventory } from "./connector-inventory.ts";

// Pi owns tool execution, so the provider path disables Claude Code's
// built-ins and Claude reaches Pi's tools through the bridged MCP server.
// `allowedTools` is a permission auto-allow list, not a visibility allowlist:
// `tools: []` removes the built-in set, and this disallow list covers the
// built-ins `tools: []` may leave (TodoWrite, CronList, SendMessage).
export const DISALLOWED_BUILTIN_TOOLS = [
	"Read", "Write", "Edit", "MultiEdit", "Glob", "Grep", "Bash", "Agent", "Task",
	"NotebookEdit", "EnterWorktree", "ExitWorktree",
	"CronList", "CronCreate", "CronDelete", "TeamCreate", "TeamDelete",
	"TaskOutput", "TaskStop", "SendMessage", "Skill",
	"TodoRead", "TodoWrite",
	"ListMcpResources", "ReadMcpResource",
	"WebFetch", "WebSearch",
	"AskUserQuestion", "EnterPlanMode", "ExitPlanMode",
	"ToolSearch", "ScheduleWakeup",
];

export const CLAUDE_BRIDGE_TOOL_ISOLATION = {
	tools: [] as string[],
	disallowedTools: DISALLOWED_BUILTIN_TOOLS,
	allowedTools: [`mcp__${MCP_SERVER_NAME}__*`],
} satisfies Pick<NonNullable<Parameters<typeof query>[0]["options"]>, "tools" | "allowedTools" | "disallowedTools">;

// --- Claude account cloud MCP connectors ---
//
// Off by default (ENABLE_CLAUDEAI_MCP_SERVERS="0" in query-options.ts) so Pi
// owns tool execution. See the Connectors section of the README.
export function connectorsEnabledFromEnv(): boolean {
	const v = (process.env.CLAUDE_BRIDGE_ENABLE_CONNECTORS ?? "").trim().toLowerCase();
	return v === "1" || v === "true" || v === "yes" || v === "on";
}

// Either the env var or `provider.enableConnectors` turns connectors on.
export function connectorsEnabledFor(config?: Config): boolean {
	return connectorsEnabledFromEnv() || config?.provider?.enableConnectors === true;
}

// Which filesystem setting sources the `claude` child may load.
//
// Connectors load only when Claude Code reads some setting source: the SDK
// treats settingSources=undefined as no sources, which drops connectors even
// with ENABLE_CLAUDEAI_MCP_SERVERS=1. Connector state lives in user scope (the
// account's config dir), so connectors mode passes `["user"]` and nothing
// more. Claude Code settings files can carry `env` and `apiKeyHelper`, so
// "project"/"local" would let a repo's checked-in `.claude/settings.json`
// bring back the provider-override env the bridge scrubs from the child (an
// ANTHROPIC_BASE_URL redirect, say). Whoever writes user scope already owns
// the child's env.
//
// An explicit `provider.settingSources` still wins verbatim; that config is
// user-scope or trust-gated (see loadConfig), and the README warns that adding
// "project"/"local" reopens the repo-controlled surface.
export function settingSourcesForQuery(
	connectorsEnabled: boolean,
	configured?: SettingSource[],
): SettingSource[] {
	if (configured) return configured;
	return connectorsEnabled ? ["user"] : [];
}

// Connector namespaces auto-allowed when connectors are on, as whole-server
// globs (the only glob shape the CLI matcher honors). Deny rules take
// precedence, so the write ids below and the PreToolUse hook still remove
// writes.
export const CLAUDE_AI_CONNECTOR_TOOL_PATTERNS = [
	"mcp__claude_ai_Gmail__*",
	"mcp__claude_ai_Google_Calendar__*",
	"mcp__claude_ai_Google_Drive__*",
	"mcp__claude_ai_Slack__*",
	"mcp__claude_ai_Atlassian__*",
];

// --- Built-ins with two spellings ---
//
// The CLI aliases some built-ins. Names passed into the query options (`tools`,
// `allowedTools`, `disallowedTools`, permission rules) go through the SDK's
// rule parser, which normalizes `ListMcpResources` itself. Names the CLI hands
// back (a PreToolUse hook's `tool_name`, the stream's `content_block_start`
// name, assistant tool_use blocks) carry the canonical `ListMcpResourcesTool`,
// and nothing normalizes them. Every set tested against a delivered name
// therefore derives both spellings from this one map.
const SDK_TOOL_ALIASES: Record<string, string> = {
	ListMcpResources: "ListMcpResourcesTool",
	ReadMcpResource: "ReadMcpResourceTool",
};

// Every spelling a DELIVERED tool name may carry for a request-side name.
function deliveredSpellings(name: string): string[] {
	const canonical = SDK_TOOL_ALIASES[name];
	return canonical ? [name, canonical] : [name];
}

// Claude Code registers connectors as DEFERRED tools the model loads with
// ToolSearch (and lists with the MCP-resource tools). The default isolation
// disallows all three, which hides connectors entirely, so connectors mode lets
// them through; with ToolSearch disallowed the model finds no connectors.
// Request-side spellings: this list feeds the SDK options.
const MCP_RESOURCE_TOOLS = ["ListMcpResources", "ReadMcpResource"];
export const CONNECTOR_DISCOVERY_TOOLS = ["ToolSearch", ...MCP_RESOURCE_TOOLS];

// Delivered-side sets. The resource-only set keeps those audit calls
// dispatchable without making ToolSearch a Pi call.
const CONNECTOR_DISCOVERY_TOOL_NAMES = new Set(CONNECTOR_DISCOVERY_TOOLS.flatMap(deliveredSpellings));
const MCP_RESOURCE_TOOL_NAMES = new Set(MCP_RESOURCE_TOOLS.flatMap(deliveredSpellings));

export function isMcpResourceTool(name: string): boolean {
	return MCP_RESOURCE_TOOL_NAMES.has(name);
}

// --- Connector writes ---
//
// Connector tools run inside `claude`, where a Pi-level approval gate never
// sees them. So connector sessions run read-only, and a host performs a write
// through its own gated tool that runs a one-shot write-enabled bridge query.
//
// Every claude.ai connector server lives under CONNECTOR_NS_PREFIX; that
// prefix, not the named servers, marks a tool as connector-owned.
const CONNECTOR_NS_PREFIX = "mcp__claude_ai_";
const CONNECTOR_NS_GMAIL = `${CONNECTOR_NS_PREFIX}Gmail__`;
const CONNECTOR_NS_CALENDAR = `${CONNECTOR_NS_PREFIX}Google_Calendar__`;
const CONNECTOR_NS_DRIVE = `${CONNECTOR_NS_PREFIX}Google_Drive__`;
const CONNECTOR_NS_SLACK = `${CONNECTOR_NS_PREFIX}Slack__`;
const CONNECTOR_NS_ATLASSIAN = `${CONNECTOR_NS_PREFIX}Atlassian__`;

// A connector tool whose name BEGINS with one of these words is a read;
// everything else on a connector namespace is a write. Matching is by word,
// because connector servers name tools differently:
//
//   Gmail      search_threads, get_message          (snake_case)
//   Slack      slack_read_channel, slack_search_public
//                                                   (snake_case, server-prefixed)
//   Atlassian  getJiraIssue, searchJiraIssuesUsingJql, getConfluencePage
//                                                   (camelCase)
const CONNECTOR_READ_VERBS = new Set([
	"list", "search", "get", "read", "fetch", "find",
	"download", "describe", "query", "count", "view", "lookup", "whoami",
]);

// Mutating words, both on the deny side:
//
//  1. A name that begins with a read verb but also names a mutation
//     (`fetchAndLock`, `get_incident_and_acknowledge`) is a write.
//  2. A leading word that repeats the server name is not skipped when it is a
//     mutation word, so a verb-shaped server (`Delete__delete_get_thing`) keeps
//     its real verb.
//
// Deliberately broad: calling a read a write only blocks a read, while the
// reverse runs an ungated mutation. Nouns that real reads use are left out
// (`comment`/`tag`/`flag`/`run`: `getComment`, `searchByTag`, `getFeatureFlag`,
// `getWorkflowRun`).
const CONNECTOR_MUTATION_WORDS = new Set([
	"create", "update", "delete", "remove", "add", "edit", "send", "post",
	"write", "upload", "publish", "schedule", "transition", "archive", "move",
	"copy", "revoke", "assign", "invite", "share", "rename", "replace", "set",
	"merge", "resolve", "lock", "unlock", "acknowledge", "ack", "book",
	"start", "stop", "terminate", "restart", "join", "leave", "star", "unstar",
	"forward", "sync", "approve", "reject", "close", "reopen", "cancel",
	"enable", "disable", "grant", "trigger", "execute", "apply", "submit",
	"pin", "unpin", "mute", "unmute", "subscribe", "unsubscribe", "follow",
	"unfollow", "clear", "purge", "reset", "rotate", "deploy", "install",
	"uninstall", "save", "store", "put", "patch", "insert", "append",
	"prepend", "duplicate", "restore", "revert", "import", "export", "upsert",
	"sign", "complete", "claim", "release", "promote", "demote", "escalate",
	"resend", "retry", "react", "vote",
]);

// Splits a tool (or server) segment into lowercase words, handling snake_case,
// camelCase, PascalCase, and acronym runs (`getHTTPResponse` → get, http,
// response). Punctuation-only input yields an empty list, which callers treat
// as unparseable → write.
function connectorNameWords(segment: string): string[] {
	return segment
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
		.split(/[^A-Za-z0-9]+/)
		.filter(Boolean)
		.map((word) => word.toLowerCase());
}

// Known write tool ids, passed to disallowedTools so they are removed from the
// model's context (the CLI matcher takes only exact ids or a whole-server
// glob). A write missing here is still denied at call time by the hook.
//
// PUBLIC CONTRACT: hosts gate user-facing approvals on this list and on
// `isConnectorWriteTool`. Reclassifying an entry as a read would make a host's
// confirmation bypassable. Additions are safe; removals and read
// reclassifications are breaking. `unit-connectors.mjs` pins the set so a
// change has to be deliberate.
export const CONNECTOR_WRITE_TOOLS = [
	`${CONNECTOR_NS_GMAIL}create_draft`,
	`${CONNECTOR_NS_GMAIL}create_label`,
	`${CONNECTOR_NS_GMAIL}label_message`,
	`${CONNECTOR_NS_GMAIL}label_thread`,
	`${CONNECTOR_NS_GMAIL}unlabel_message`,
	`${CONNECTOR_NS_GMAIL}unlabel_thread`,
	`${CONNECTOR_NS_GMAIL}apply_sensitive_label`,
	`${CONNECTOR_NS_GMAIL}remove_sensitive_label`,
	`${CONNECTOR_NS_CALENDAR}create_event`,
	`${CONNECTOR_NS_CALENDAR}update_event`,
	`${CONNECTOR_NS_CALENDAR}delete_event`,
	`${CONNECTOR_NS_CALENDAR}respond_to_event`,
	`${CONNECTOR_NS_DRIVE}create_file`,
	`${CONNECTOR_NS_DRIVE}copy_file`,
	`${CONNECTOR_NS_SLACK}slack_send_message`,
	`${CONNECTOR_NS_SLACK}slack_send_message_draft`,
	`${CONNECTOR_NS_SLACK}slack_schedule_message`,
	`${CONNECTOR_NS_SLACK}slack_create_canvas`,
	`${CONNECTOR_NS_SLACK}slack_update_canvas`,
	`${CONNECTOR_NS_ATLASSIAN}createJiraIssue`,
	`${CONNECTOR_NS_ATLASSIAN}editJiraIssue`,
	`${CONNECTOR_NS_ATLASSIAN}transitionJiraIssue`,
	`${CONNECTOR_NS_ATLASSIAN}addCommentToJiraIssue`,
	`${CONNECTOR_NS_ATLASSIAN}addWorklogToJiraIssue`,
	`${CONNECTOR_NS_ATLASSIAN}createIssueLink`,
	`${CONNECTOR_NS_ATLASSIAN}createConfluencePage`,
	`${CONNECTOR_NS_ATLASSIAN}updateConfluencePage`,
	`${CONNECTOR_NS_ATLASSIAN}createConfluenceFooterComment`,
	`${CONNECTOR_NS_ATLASSIAN}createConfluenceInlineComment`,
	`${CONNECTOR_NS_ATLASSIAN}createCompassComponent`,
	`${CONNECTOR_NS_ATLASSIAN}createCompassComponentRelationship`,
	`${CONNECTOR_NS_ATLASSIAN}createCompassCustomFieldDefinition`,
];

/**
 * True for a claude.ai connector tool (`mcp__claude_ai_<Server>__<tool>`): the
 * child's own cloud MCP servers, reachable only from inside that process.
 *
 * The test is the namespace, not "does this name resolve to a Pi tool": an
 * "unresolvable means delegated" rule would also swallow a real tool-name
 * mismatch between Pi and the child, which should surface as a dispatcher
 * error. For "the child runs this itself", use `isChildExecutedTool`.
 */
export function isConnectorTool(name: string | undefined): boolean {
	return typeof name === "string" && name.startsWith(CONNECTOR_NS_PREFIX);
}

// Claude Code built-ins the child resolves in-process: deferred-tool discovery
// and scheduled wakeups. They appear in a bridge stream when connectors are on,
// but Pi cannot run them. Matched exactly, so a Pi tool with a similar name is
// still a Pi tool. Membership is tested against stream (delivered) names.
//
// The MCP-resource tools stay OUT of this set under both spellings: a resource
// read is account access, and hosts audit it through the Pi mirror, so it stays
// mirrored into Pi. The allowlist hook is what lets those calls run.
const CHILD_INTERNAL_TOOLS = new Set(["ToolSearch", "ScheduleWakeup"]);

/**
 * True for a Claude Code built-in the child resolves in-process. Mirrored into
 * Pi, it would make Pi dispatch a tool it does not have and deliver an error
 * result for an id no MCP handler claims. These calls also stay out of the
 * connector-call audit, which records account data access.
 */
export function isChildInternalTool(name: string | undefined): boolean {
	return typeof name === "string" && CHILD_INTERNAL_TOOLS.has(name);
}

/**
 * True for a tool the `claude` child executes itself, so Pi must never be
 * asked to dispatch it.
 *
 * Every other tool call in a bridge turn is the child asking Pi to run a Pi
 * tool: the bridge mirrors it into the Pi stream, ends the Pi turn with
 * `toolUse`, and the MCP handler waits for Pi's result. Two classes run the
 * other way and must stay un-mirrored:
 *
 * 1. claude.ai connectors (`isConnectorTool`). Pi does not know them, so a
 *    mirrored call gets a synthetic `Tool <name> not found` result in the Pi
 *    transcript while the child runs the real call. The transcript then records
 *    a failure for a call that succeeded, and a rebuild (`syncSharedSession`)
 *    copies that false result into the child's session.
 * 2. Claude Code's in-process built-ins (`isChildInternalTool`).
 *
 * Takes the raw SDK tool name, before `mapToolName`. A nameless block is
 * neither class, so it answers `false`.
 */
export function isChildExecutedTool(name: string | undefined): boolean {
	return isConnectorTool(name) || isChildInternalTool(name);
}

// Whether a connector tool is a WRITE. Fails closed twice:
//
//  1. Namespace: anything under `mcp__claude_ai_<Server>__` counts, because
//     connectors attach account-wide and the connector path omits `tools: []`,
//     so any connector on the account is callable.
//  2. Verb: a connector tool is a write unless its tool segment begins with a
//     read verb, so unknown writes are blocked too. A name with no parseable
//     `__<tool>` segment is a write. A leading word that only repeats the
//     server name is skipped first (`Slack__slack_read_channel` reads as
//     `read channel`).
//
// Non-connector tools are never connector writes.
export function isConnectorWriteTool(name: string): boolean {
	if (!isConnectorTool(name)) return false;
	// First `__` after the prefix ends the server segment. First (not last) so a
	// server name containing `__` leaves the extra segment in `tool`, which then
	// fails the read-prefix test — ambiguity resolves to write.
	const sep = name.indexOf("__", CONNECTOR_NS_PREFIX.length);
	// No separator, or an empty server segment (`mcp__claude_ai___search`), does
	// not parse as <server>__<tool> and never earns the read exemption.
	if (sep <= CONNECTOR_NS_PREFIX.length) return true;
	const server = name.slice(CONNECTOR_NS_PREFIX.length, sep);
	const words = connectorNameWords(name.slice(sep + "__".length));
	// Skip only an exact leading repeat of the server name, and never a mutation
	// word, so a verb-shaped server (`Sync__sync_get_status`) cannot launder its
	// tool's verb away.
	const serverWords = connectorNameWords(server);
	let skipped = 0;
	while (
		skipped < serverWords.length
		&& words[skipped] === serverWords[skipped]
		&& !CONNECTOR_MUTATION_WORDS.has(words[skipped])
	) skipped++;
	const rest = words.slice(skipped);
	// Nothing parseable left (empty/punctuation-only tool segment, or a tool
	// named exactly after its server) → write.
	if (rest.length === 0) return true;
	if (!CONNECTOR_READ_VERBS.has(rest[0])) return true;
	// Begins as a read but also names a mutation → deny wins.
	return rest.some((word) => CONNECTOR_MUTATION_WORDS.has(word));
}

// Connector write mode from the env override. `allow` exposes connector write
// tools; `deny` hides them. Returns undefined when unset so config can decide.
export function connectorWriteModeFromEnv(): ConnectorWriteMode | undefined {
	const v = (process.env.CLAUDE_BRIDGE_CONNECTOR_WRITE ?? "").trim().toLowerCase();
	if (v === "allow") return "allow";
	if (v === "deny") return "deny";
	return undefined;
}

// Env wins over config; default `deny`. Only an exact `allow` enables writes:
// the config value is normalized again here so a raw legacy value ("Deny",
// "read-only", true) can never open writes.
export function connectorWriteModeFor(config?: Config): ConnectorWriteMode {
	const resolved = connectorWriteModeFromEnv() ?? normalizeConnectorWriteMode(config?.provider?.connectorWriteMode);
	return resolved === "allow" ? "allow" : "deny";
}

// PreToolUse hook that blocks connector writes at call time. Hooks run under
// bypassPermissions too, so this is the real enforcement of
// isConnectorWriteTool; disallowedTools only removes the known write ids.
export function connectorWriteDenyHook(): HookCallback {
	return async (input) => {
		// The CLI treats a hook error or timeout as empty output and lets the
		// call proceed (fail open), so every exception here becomes a deny.
		try {
			if (input.hook_event_name !== "PreToolUse") return { continue: true };
			// An unclassifiable (non-string) name is denied.
			if (typeof input.tool_name !== "string") return connectorWriteDenyOutput("<unknown>");
			if (!isConnectorWriteTool(input.tool_name)) return { continue: true };
			return connectorWriteDenyOutput(input.tool_name);
		} catch {
			return connectorWriteDenyOutput(safeToolNameFrom(input));
		}
	};
}

// The child's model sees this reason verbatim in every host app, so it names
// no host; each host describes its own approval flow in its own prompt.
function connectorWriteDenyOutput(toolName: string) {
	return {
		hookSpecificOutput: {
			hookEventName: "PreToolUse" as const,
			permissionDecision: "deny" as const,
			permissionDecisionReason:
				`Connector write tool "${toolName}" is blocked in read-only connector mode. ` +
				`Connector writes must go through the host application's gated approval flow.`,
		},
	};
}

// The names a connectors-mode child may call at all: the fail-closed
// complement of DISALLOWED_BUILTIN_TOOLS. A connectors session reads untrusted
// third-party content (mail, tickets, documents), and a future CLI built-in
// missing from the denylist would be callable by whatever that content talks
// the model into. Allowed: Pi's bridged tools, the connector namespace (whose
// writes the write-deny hook still catches), and the discovery built-ins.
//
// `name` is a hook's delivered `tool_name`, so it is tested against both
// spellings. Denying the canonical MCP-resource spellings would also empty the
// hosts' audit trail, since those calls are mirrored into Pi only if they run.
function isAllowlistedConnectorSessionTool(name: string): boolean {
	return name.startsWith(MCP_TOOL_PREFIX)
		|| name.startsWith(CONNECTOR_NS_PREFIX)
		|| CONNECTOR_DISCOVERY_TOOL_NAMES.has(name);
}

// PreToolUse allowlist hook for connectors mode; fails closed like
// connectorWriteDenyHook.
export function connectorBuiltinAllowlistHook(): HookCallback {
	return async (input) => {
		try {
			if (input.hook_event_name !== "PreToolUse") return { continue: true };
			if (typeof input.tool_name !== "string") return allowlistDenyOutput("<unknown>");
			if (isAllowlistedConnectorSessionTool(input.tool_name)) return { continue: true };
			return allowlistDenyOutput(input.tool_name);
		} catch {
			return allowlistDenyOutput(safeToolNameFrom(input));
		}
	};
}

// Exception-proof tool-name read for hook catch handlers: the input may be
// hostile enough that even reading `tool_name` throws, and a catch handler
// that throws makes the CLI treat the hook as empty output — fail OPEN.
function safeToolNameFrom(input: unknown): string {
	try {
		const candidate = (input as { tool_name?: unknown })?.tool_name;
		return typeof candidate === "string" ? candidate : "<unknown>";
	} catch {
		return "<unknown>";
	}
}

// Names no host, like connectorWriteDenyOutput.
function allowlistDenyOutput(toolName: string) {
	return {
		hookSpecificOutput: {
			hookEventName: "PreToolUse" as const,
			permissionDecision: "deny" as const,
			permissionDecisionReason:
				`Tool "${toolName}" is not available in this connector session. ` +
				`Only bridged custom tools, claude.ai connector tools, and tool discovery are permitted here.`,
		},
	};
}

// Connector query options: tool isolation plus the PreToolUse hooks (the
// allowlist always, the write-deny hook while writes are denied).
// Continuation queries inherit it via `{ ...queryOptions }`.
export function connectorQueryOptions(connectorsEnabled: boolean, writeMode: ConnectorWriteMode = "deny"): Partial<Pick<NonNullable<Parameters<typeof query>[0]["options"]>, "tools" | "allowedTools" | "disallowedTools" | "hooks">> {
	const isolation = toolIsolationForQuery(connectorsEnabled, writeMode);
	if (!connectorsEnabled) return isolation;
	// The allowlist applies in both write modes: the one-shot write executor
	// still reads third-party content. Deny rules from either hook win.
	const hooks = writeMode === "allow"
		? [connectorBuiltinAllowlistHook()]
		: [connectorBuiltinAllowlistHook(), connectorWriteDenyHook()];
	return { ...isolation, hooks: { PreToolUse: [{ hooks }] } };
}

// Tool isolation for a query. With connectors on, the bridge still removes
// Claude Code's file, shell and web built-ins and auto-allows the connector
// namespaces.
//
// The connector path must OMIT `tools: []`: an empty --tools allowlist strips
// the claude.ai connector tools from the model's view (Pi's bridged tools
// survive it). disallowedTools still denies the built-ins.
export function toolIsolationForQuery(connectorsEnabled: boolean, writeMode: ConnectorWriteMode = "deny"): Partial<Pick<NonNullable<Parameters<typeof query>[0]["options"]>, "tools" | "allowedTools" | "disallowedTools">> {
	if (!connectorsEnabled) return CLAUDE_BRIDGE_TOOL_ISOLATION;
	// Keep the discovery tools available. The output stays request-side
	// spellings; filtering through the both-spellings set keeps the un-block
	// correct if a canonical name ever lands in the denylist.
	const disallowedTools = DISALLOWED_BUILTIN_TOOLS.filter((t) => !CONNECTOR_DISCOVERY_TOOL_NAMES.has(t));
	// Unless writes are explicitly allowed, remove the known write ids from the
	// model's context. Deny rules beat the connector allow patterns, so reads
	// stay; connectorWriteDenyHook covers writes not listed here.
	if (writeMode !== "allow") disallowedTools.push(...CONNECTOR_WRITE_TOOLS);
	return {
		disallowedTools,
		allowedTools: [...CLAUDE_BRIDGE_TOOL_ISOLATION.allowedTools, ...CLAUDE_AI_CONNECTOR_TOOL_PATTERNS],
	};
}

/**
 * Explicit `mcpServers` declarations for the account's connected connectors.
 *
 * claude.ai connectors load asynchronously, and Claude Code builds the turn-1
 * tool manifest before it has fetched the connector list, so the model's first
 * answer sees no connectors and says it has no access. A declared server with
 * `alwaysLoad` makes startup wait until it connects, so its tools are in the
 * turn-1 manifest. That wait costs less than it saves: declaring removes the
 * model's speculative ToolSearch calls, and first token arrives sooner.
 * `alwaysLoad` is a field on a server config, so only a server we declare gets
 * it.
 *
 * 1. The key must be the CLI's own server name (`connectorServerName`): the key
 *    is the tool namespace, and any other key lists the connector twice.
 * 2. Only `installState === "connected"` connectors are declared; the CLI
 *    never attempts the rest either, and `alwaysLoad` would block on them.
 *
 * Not typed against the SDK's `McpServerConfig`: that union omits the
 * `claudeai-proxy` variant, and its proxy config has no `alwaysLoad`, while
 * the CLI's runtime schema accepts and honors both.
 */
export function connectorMcpServers(inventory: ConnectorInventory): Record<string, unknown> {
	if (!inventory.ok) return {};
	// Escape hatch: how long `alwaysLoad` can hold startup is not established
	// (the SDK docs say 5 s, the CLI logs a 30 s timeout), so an account with
	// slow connectors can turn declarations off and keep connectors.
	if (connectorDeclarationsDisabled()) return {};
	const servers: Record<string, unknown> = {};
	for (const entry of inventory.connectors) {
		if (entry.installState !== "connected") continue;
		if (!entry.installedServerId) continue;
		servers[connectorServerName(entry.name)] = {
			type: "claudeai-proxy",
			url: connectorProxyUrl(entry.installedServerId),
			id: entry.installedServerId,
			alwaysLoad: true,
		};
	}
	return servers;
}

/**
 * `CLAUDE_BRIDGE_CONNECTOR_DECLARE=off` (or `0`/`false`/`no`) disables explicit
 * connector declarations while leaving connectors themselves enabled. Without
 * declarations, connector loading races the turn-1 manifest.
 */
function connectorDeclarationsDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const v = (env.CLAUDE_BRIDGE_CONNECTOR_DECLARE ?? "").trim().toLowerCase();
	return v === "off" || v === "0" || v === "false" || v === "no";
}
