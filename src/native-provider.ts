// The bridge's Pi provider. It is always registered, and
// `auth.apiKey.check/resolve` report configured-ness from existence-only
// credential probes, so Pi itself hides claude-bridge models while no Claude
// credentials are present and shows them when they appear. (The dummy
// `apiKey: "not-used"` alone would look configured while every request failed
// at spawn.)
//
// Still required (see DEVELOPMENT.md "Provider registration"): the
// process-global primary-instance/stream-guard tokens (pi's registerProvider is
// replace-by-id, so an unguarded subagent re-registration would swap in its own
// streamSimple), and the pre-spawn credential fail-fast in streamSimple (a
// mid-session logout must fail the turn with an actionable message even if the
// picker snapshot is stale).
//
// SECURITY: like auth-presence.ts, this module only reports credential
// EXISTENCE. resolve() hands pi a dummy key — the Claude Code subprocess does
// its own authentication; pi never needs a real secret, so none is read or
// exposed.

import { createProvider } from "@earendil-works/pi-ai";
import { unmanagedClaudeEnv } from "./child-env.ts";
import { hasClaudeCredentials } from "./auth-presence.ts";
import { PROVIDER_ID } from "./convert.ts";

/** Whether Pi takes a plain registration of this provider that carries only a
 *  key, given the text of Pi's models.json (undefined: there is none). Pi holds
 *  an entry of the user's own there against the registration alone, without the
 *  models the native one brings, and ends its start over what it refuses then,
 *  where the native registration gets by with a warning or just works. So only
 *  entries it is known to take: overrides of the models there are. */
export function takesPlainRegistration(modelsJson: string | undefined): boolean {
	if (!modelsJson?.includes(PROVIDER_ID)) return true;
	try {
		const entry = JSON.parse(modelsJson)?.providers?.[PROVIDER_ID];
		return entry === undefined || Object.keys(entry.modelOverrides ?? {}).length > 0 && !entry.models && !entry.oauth;
	} catch {
		// Pi reads comments there; this doesn't.
		return false;
	}
}

/** Auth source label for pi's status UI, chosen by the same existence-only
 *  probes hasClaudeCredentials uses. Never reads credential contents. */
export function claudeAuthSourceLabel(env: NodeJS.ProcessEnv = process.env): string {
	if (env.CLAUDE_CODE_OAUTH_TOKEN?.trim()) return "CLAUDE_CODE_OAUTH_TOKEN";
	if (env.ANTHROPIC_API_KEY?.trim()) return "ANTHROPIC_API_KEY";
	if (env.ANTHROPIC_AUTH_TOKEN?.trim()) return "ANTHROPIC_AUTH_TOKEN";
	return "Claude Code login";
}

/**
 * Build the Provider object for pi.registerProvider(provider).
 *
 * `env` is bindable for tests; the credential probes themselves run at
 * check/resolve CALL time, so a login/logout between calls is seen.
 */
export function buildNativeProvider(
	models: Array<Record<string, unknown>>,
	streamSimple: (...args: unknown[]) => unknown,
	env: NodeJS.ProcessEnv = process.env,
	// Availability probe. Defaults to direct credential presence; the extension
	// passes one judged with the setting sources its queries load.
	hasCredentials: () => boolean = () => hasClaudeCredentials(unmanagedClaudeEnv(env)),
): unknown {
	// createProvider passes models through verbatim, so stamp provider/api/baseUrl
	// here. Stamps win over any provider field the source model carries — the models
	// come from pi-ai's anthropic registry and must be re-homed under pi-claude.
	const stamped = models.map((model) => ({ ...model, api: "claude-bridge", baseUrl: "claude-bridge", provider: PROVIDER_ID }));
	// The Claude Code subprocess router IS the implementation for both stream
	// entry points — there is no raw-API shape to dispatch to.
	const streams = {
		stream: streamSimple,
		streamSimple,
	};
	return createProvider({
		id: PROVIDER_ID,
		name: "Pi Claude",
		baseUrl: "claude-bridge",
		auth: {
			apiKey: {
				name: "Claude Code credentials",
				// check() exists so pi's availability pass never has to call
				// resolve(): both are existence-only, but check is the documented
				// side-effect-free probe.
				check: async () => (hasCredentials() ? { type: "api_key" as const, source: claudeAuthSourceLabel(unmanagedClaudeEnv(env)) } : undefined),
				resolve: async () => (hasCredentials()
					? { auth: { apiKey: "not-used" }, source: claudeAuthSourceLabel(unmanagedClaudeEnv(env)) }
					: undefined),
			},
		},
		models: stamped,
		api: streams,
	} as unknown as Parameters<typeof createProvider>[0]);
}
