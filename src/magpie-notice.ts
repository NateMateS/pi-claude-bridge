// magpie (https://usemagpie.ai) rewires coding agents' model settings. When it
// connects Pi it sets Pi's default model to its own `magpie/claude/<id>`, so a
// new session runs Claude through magpie's Claude bridge instead of this one,
// and nothing says so. A session that starts on such a model while this bridge
// has a login gets one notice per process naming the model and the way back.
// Only the model Pi hands the extension is read, never magpie's files.

import type { Model } from "@earendil-works/pi-ai";
import { PROVIDER_ID } from "./convert.ts";

const MAGPIE_PROVIDER = "magpie";
const MAGPIE_CLAUDE_PREFIX = "claude/";
// Process-wide, since parent and in-process child agents load separate
// copies of this module.
const MAGPIE_NOTICE_KEY = Symbol.for("pi-claude-bridge.magpie-model-notice.v1");

/** The notice for a session whose model is magpie's Claude, or undefined. */
export function magpieModelNotice(model: Pick<Model<any>, "provider" | "id"> | undefined, servedIds: readonly string[]): string | undefined {
	if (model?.provider !== MAGPIE_PROVIDER || !model.id.startsWith(MAGPIE_CLAUDE_PREFIX)) return undefined;
	const id = model.id.slice(MAGPIE_CLAUDE_PREFIX.length);
	// magpie lists a 1M-context Claude as `<id>[1m]`; the bridge serves the id.
	const served = [id, id.replace(/\[1m\]$/, "")].find((candidate) => servedIds.includes(candidate));
	const way = served === undefined
		? `pick a ${PROVIDER_ID} model with /model`
		: `/model ${PROVIDER_ID}/${served}`;
	return `Pi is on ${model.provider}/${model.id}, which magpie serves through its own Claude bridge, not Pi Claude. To switch back: ${way}.`;
}

/** Whether the magpie notice is still due in this process; claims it. */
export function claimMagpieModelNotice(): boolean {
	const host = globalThis as Record<symbol, unknown>;
	if (host[MAGPIE_NOTICE_KEY]) return false;
	host[MAGPIE_NOTICE_KEY] = true;
	return true;
}

/** Test seam: make the notice due again. */
export function __testResetMagpieModelNotice(): void {
	delete (globalThis as Record<symbol, unknown>)[MAGPIE_NOTICE_KEY];
}
