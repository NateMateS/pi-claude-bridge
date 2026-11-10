// Deterministic enumeration of a Claude account's installed claude.ai connectors.
//
// It asks the account, not the model: a model's ToolSearch returns only what
// the search surfaced, a lower bound. The endpoint is POST (GET returns 405),
// and each result carries `directoryUuid` (catalog identity) and
// `installedServerId` (this account's instance); a catalog entry without an
// installed-server id is not installed.
//
// INSTALLED IS NOT ATTACHED. The account can list Slack while
// `mcp__claude_ai_Slack__*` is not yet callable in the `claude` child, so an
// inventory is necessary but not sufficient for availability; keep an
// attach-time check on the call path.
//
// The answer comes from the account, so success is complete by construction
// (`complete: true`, no partial state), and a failure is never an empty list.

const CONNECTOR_NS_PREFIX = "mcp__claude_ai_";
const DEFAULT_API_BASE = "https://api.anthropic.com";
const DEFAULT_PROXY_BASE = "https://mcp-proxy.anthropic.com/v1/mcp";
// OAuth-token requests to the Anthropic API require this beta header; without it
// endpoints reject the bearer credential.
const OAUTH_BETA_HEADER = "oauth-2025-04-20";

export type ConnectorEntry = {
	name: string;
	/** This account's installed instance. Present on every live result observed. */
	installedServerId?: string;
	/** Catalog identity, shared across accounts that install the same connector. */
	directoryUuid?: string;
	/**
	 * Account-side install state. `"connected"` marks the connectors the CLI
	 * actually attempts; everything else it never gives a `Starting connection`
	 * line at all. The CLI attempts exactly the entries marked `connected`.
	 */
	installState?: string;
	description?: string;
	isAuthless?: boolean;
};

// Discriminated so a caller cannot read `connectors` without checking `ok`.
// The absent side of each variant is spelled `?: undefined` because under
// `strict: false` a boolean discriminant does not reliably narrow, and a bare
// `{ok:true}|{ok:false}` makes `inventory.reason` a compile error.
export type ConnectorInventory =
	| { ok: true; complete: true; connectors: ConnectorEntry[]; reason?: undefined }
	| { ok: false; complete: false; connectors?: undefined; reason: string };

// SCOPING IS BY TOKEN, NOT BY ORG: the API ignores the org UUID in the path and
// answers for the bearer token's own account. Only the credential (which
// CLAUDE_CONFIG_DIR was read) selects an account; reading the wrong one gives a
// well-formed answer for the wrong account. The real UUID is still sent in case
// the API starts enforcing it.
export type ClaudeOAuthCredentials = {
	accessToken: string;
	organizationUuid: string;
};

type Json = Record<string, any>;

/**
 * The server name Claude Code itself registers a claude.ai connector under.
 *
 * This is the `mcpServers` KEY for an explicit declaration, and the key IS the
 * tool namespace: keyed as anything else, the connector appears twice (ours and
 * the CLI's own loader's), and hosts that pin fully-qualified tool names break.
 *
 * Only the namespace merges: the declaration and the CLI's loader each still
 * connect, so declaring N connectors costs about 2N connections, in parallel.
 */
export function connectorServerName(connectorName: string): string {
	return `claude.ai ${connectorName.trim()}`;
}

/**
 * The claude.ai MCP proxy endpoint for one installed connector.
 *
 * The runtime schema REQUIRES `url`, but for `type: "claudeai-proxy"` the CLI
 * derives the endpoint from `id` and never connects to `url`; `id` is what must
 * be right. Both the `mcpsrv_…` id and the `installedServerId` UUID resolve.
 */
export function connectorProxyUrl(installedServerId: string, proxyBase: string = DEFAULT_PROXY_BASE): string {
	return `${trimTrailingSlashes(proxyBase)}/${encodeURIComponent(installedServerId)}`;
}

/**
 * Tool-namespace prefix for a connector, e.g. `Google Calendar` →
 * `mcp__claude_ai_Google_Calendar__`. Connector servers are named after the
 * connector with whitespace replaced by underscores.
 */
export function connectorServerNamespace(connectorName: string): string {
	return `${CONNECTOR_NS_PREFIX}${connectorName.trim().replace(/\s+/g, "_")}__`;
}

// Candidate credential files, in precedence order. When CLAUDE_CONFIG_DIR is
// set, only that root is probed: falling through to `~/.claude`/$HOME would
// borrow the default folder's token for a login folder whose own credentials
// are missing (see the token-scoping note above). Both file names are probed under
// each root because the token and the org UUID do not reliably share a file.
export function credentialCandidatePaths(env: NodeJS.ProcessEnv = process.env): string[] {
	const roots: string[] = [];
	const configDir = env.CLAUDE_CONFIG_DIR?.trim();
	if (configDir) {
		roots.push(configDir);
	} else {
		const home = env.HOME?.trim();
		if (home) roots.push(`${home}/.claude`, home);
	}
	const seen = new Set<string>();
	const paths: string[] = [];
	for (const root of roots) {
		for (const name of [".credentials.json", ".claude.json"]) {
			const p = `${root}/${name}`;
			if (!seen.has(p)) { seen.add(p); paths.push(p); }
		}
	}
	return paths;
}

/**
 * Pull the OAuth access token and organization UUID out of the Claude config.
 * They are scanned independently across all candidate files because they need
 * not co-locate (the token in `.credentials.json`, the org UUID in `.claude.json`).
 *
 * `readFile` returns undefined for a missing/unreadable path. Parse failures are
 * skipped rather than thrown — a corrupt file must not mask a good one later in
 * the list.
 */
export function resolveClaudeOAuth(
	readFile: (path: string) => string | undefined,
	env: NodeJS.ProcessEnv = process.env,
): ClaudeOAuthCredentials | undefined {
	let accessToken: string | undefined;
	let organizationUuid: string | undefined;

	for (const path of credentialCandidatePaths(env)) {
		const raw = readFile(path);
		if (!raw) continue;
		let parsed: Json;
		try {
			parsed = JSON.parse(raw) as Json;
		} catch {
			continue;
		}
		accessToken ??= nonEmptyString(parsed?.claudeAiOauth?.accessToken);
		organizationUuid ??= nonEmptyString(parsed?.oauthAccount?.organizationUuid);
		if (accessToken && organizationUuid) break;
	}

	if (!accessToken || !organizationUuid) return undefined;
	return { accessToken, organizationUuid };
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function connectorsListUrl(organizationUuid: string, apiBase: string = DEFAULT_API_BASE): string {
	return `${trimTrailingSlashes(apiBase)}/api/oauth/organizations/${encodeURIComponent(organizationUuid)}/mcp/connectors/list`;
}

// Linear-time trailing-slash trim: `/\/+$/` backtracks polynomially on a long
// run of slashes in caller-supplied input.
function trimTrailingSlashes(value: string): string {
	let end = value.length;
	while (end > 0 && value.charCodeAt(end - 1) === 47 /* "/" */) end--;
	return value.slice(0, end);
}

export type ListConnectorsDeps = {
	credentials: ClaudeOAuthCredentials;
	fetchImpl?: typeof fetch;
	apiBase?: string;
	signal?: AbortSignal;
};

/**
 * Enumerate the account's installed connectors. Never throws: transport and
 * protocol failures come back as `{ ok: false }` with a reason, so a caller can
 * distinguish "this account has no connectors" (ok, empty list) from "we could
 * not find out".
 *
 * The reason string is built only from the HTTP status and the API's own error
 * message; the bearer token is never interpolated into it or logged.
 */
export async function listAccountConnectors(deps: ListConnectorsDeps): Promise<ConnectorInventory> {
	const { credentials, apiBase, signal } = deps;
	const fetchImpl = deps.fetchImpl ?? fetch;
	const url = connectorsListUrl(credentials.organizationUuid, apiBase);
	// Every failure return goes through this. Transport errors are the risk: a
	// fetch/proxy layer is free to put the request headers — and therefore the
	// bearer token — into the message it throws, and that message would otherwise
	// land in a reason string that callers log.
	const fail = (reason: string): ConnectorInventory =>
		({ ok: false, complete: false, reason: redactSecret(reason, credentials.accessToken) });

	let response: Response;
	try {
		response = await fetchImpl(url, {
			method: "POST",
			headers: {
				"Authorization": `Bearer ${credentials.accessToken}`,
				"anthropic-beta": OAUTH_BETA_HEADER,
				"Content-Type": "application/json",
			},
			body: "{}",
			signal,
		});
	} catch (error) {
		return fail(`connector list request failed: ${errorText(error)}`);
	}

	let bodyText: string;
	try {
		bodyText = await response.text();
	} catch (error) {
		return fail(`connector list response unreadable: ${errorText(error)}`);
	}

	if (!response.ok) {
		return fail(`connector list returned HTTP ${response.status}${apiErrorSuffix(bodyText)}`);
	}

	let parsed: Json;
	try {
		parsed = JSON.parse(bodyText) as Json;
	} catch {
		return fail("connector list returned a non-JSON body");
	}

	// A missing/!Array `results` is a protocol change, not an empty account. Treat
	// it as failure — reporting "no connectors" here would recreate exactly the
	// silent-wrong-answer failure this module exists to remove.
	if (!Array.isArray(parsed?.results)) {
		return fail("connector list response had no results array");
	}

	const connectors: ConnectorEntry[] = [];
	for (const raw of parsed.results as unknown[]) {
		const entry = raw as Json;
		const name = nonEmptyString(entry?.name);
		// An unnamed entry cannot be matched to a tool namespace by any consumer,
		// so silently keeping it would understate the inventory in a way the
		// caller could not detect. Fail instead.
		if (!name) {
			return fail("connector list contained an entry with no name");
		}
		connectors.push({
			name,
			installedServerId: nonEmptyString(entry?.installedServerId),
			directoryUuid: nonEmptyString(entry?.directoryUuid),
			installState: nonEmptyString(entry?.installState),
			description: nonEmptyString(entry?.description),
			isAuthless: typeof entry?.isAuthless === "boolean" ? entry.isAuthless : undefined,
		});
	}

	return { ok: true, complete: true, connectors };
}

function apiErrorSuffix(bodyText: string): string {
	try {
		const message = (JSON.parse(bodyText) as Json)?.error?.message;
		return typeof message === "string" && message.trim() ? ` (${message.trim()})` : "";
	} catch {
		return "";
	}
}

// Replace the bearer token wherever it appears in text headed for a caller.
// Also covers a URL-encoded rendering, since some transports encode headers into
// an error's message. Short/empty tokens are not substituted — an over-eager
// match would corrupt unrelated text.
function redactSecret(text: string, secret: string): string {
	if (!secret || secret.length < 8) return text;
	let out = text;
	for (const form of new Set([secret, encodeURIComponent(secret)])) {
		out = out.split(form).join("[redacted]");
	}
	return out;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
