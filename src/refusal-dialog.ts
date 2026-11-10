// Asking the user before Claude Code moves a flagged request to another model.
//
// Fable, Opus 5.5, Sonnet 5.5 and Opus 5 run safety classifiers that can
// decline a request. Claude Code then re-runs it once on the same model and,
// when that is declined too, on a fallback model (Opus 4.8 for cybersecurity,
// Opus 5 for biology). With its `switchModelsOnFlag` setting off and a host
// that declares the `refusal_fallback_prompt` dialog, Claude Code asks the
// host instead of switching (`onUserDialog`). The bridge asks through Pi's
// own dialog, so the answer comes from the person at the Pi session, and the
// retry, when they choose it, runs inside the same Claude Code request: no
// resend, and Claude Code's fallback credit refunds the fallback model's
// prompt-cache write as it does for an automatic switch.

import { type OnUserDialog } from "@anthropic-ai/claude-agent-sdk";
import { type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { type Config } from "./config.ts";
import { debug } from "./debug.ts";
import { modelDisplayName } from "./models.ts";

/** Claude Code's dialog kind for "switch models, or not" (2.1.322). */
export const REFUSAL_FALLBACK_DIALOG = "refusal_fallback_prompt";

/** How a query answers a flagged request. `ask`: Claude Code pauses and the
 *  bridge asks the user. `switch`: Claude Code moves to the fallback model on
 *  its own. `refuse`: the turn ends with the refusal. */
export type FlaggedRequestMode = "ask" | "switch" | "refuse";

/** `provider.switchModelsOnFlag` as Claude Code's own setting reads it, with
 *  the question only where a person can answer it. Unset: ask in a session
 *  with a UI, switch in one without (print mode, a headless subagent). `false`:
 *  ask with a UI, else end the turn with the refusal. `true`: always switch. */
export function flaggedRequestMode(providerSettings: Config["provider"] | undefined, canAsk: boolean): FlaggedRequestMode {
	const setting = providerSettings?.switchModelsOnFlag;
	if (setting === true) return "switch";
	if (canAsk) return "ask";
	return setting === false ? "refuse" : "switch";
}

/** The Pi UI a session's dialogs open in, or undefined when nobody can answer. */
export type DialogUI = Pick<ExtensionUIContext, "select">;

// stop_details.category values Claude Code passes on (refusals-and-fallback).
const CATEGORY_WORDS: Record<string, string> = {
	cyber: "cybersecurity",
	bio: "biology",
	frontier_llm: "AI model development",
	general_harms: "a usage-policy area",
};

export interface RefusalDialogPayload {
	originalModel?: unknown;
	fallbackModel?: unknown;
	apiRefusalCategory?: unknown;
	guidanceText?: unknown;
}

export interface RefusalDialogText {
	title: string;
	/** The fallback model answers the rest of this turn. */
	thisTurn: string;
	/** The same, and the session stays on the fallback model; absent when
	 *  the session's model cannot be changed. */
	wholeChat?: string;
	stop: string;
}

/** The question Pi shows: a heading line, then what happened and what the
 *  choices do. Pi's select has no separate body, so the lines after the
 *  first carry it; Pi's TUI and hosts that render a multi-line title show
 *  them under the heading. */
export function refusalDialogText(payload: RefusalDialogPayload, { canSwitchChat = false }: { canSwitchChat?: boolean } = {}): RefusalDialogText {
	const original = typeof payload.originalModel === "string" ? modelDisplayName(payload.originalModel) : "The model";
	const fallback = typeof payload.fallbackModel === "string" ? modelDisplayName(payload.fallbackModel) : "another model";
	const category = typeof payload.apiRefusalCategory === "string" ? CATEGORY_WORDS[payload.apiRefusalCategory] ?? payload.apiRefusalCategory : undefined;
	const guidance = typeof payload.guidanceText === "string" && payload.guidanceText.trim() ? payload.guidanceText.trim() : undefined;
	const lines = [
		`${original} declined this request`,
		`Its safety classifier flagged the request${category ? ` (${category})` : ""}.`,
		canSwitchChat
			? `${fallback} can answer it, for this turn only or for the rest of this chat.`
			: `${fallback} can answer it, for this turn only.`,
		`Stop ends the turn; you can then edit your message or retry.`,
		...(guidance ? [guidance] : []),
	];
	return {
		title: lines.join("\n"),
		thisTurn: `Answer this with ${fallback}`,
		...(canSwitchChat ? { wholeChat: `Switch this chat to ${fallback}` } : {}),
		stop: `Stop here`,
	};
}

/** A query's questions to the user: how many are open, so the stream-idle
 *  watchdog does not take the person's thinking time for a stalled child, and
 *  how many retries they chose that Claude Code has not reported yet, so the
 *  switch they asked for is not announced back to them. */
export interface UserDialogs {
	open: number;
	retriesChosen?: number;
	onChange?: () => void;
	/** The question was answered (any answer, or withdrawn): the partial
	 *  answer it concerns leaves the reply, as Claude Code's payload asks. */
	onResolved?: (retractedMessageUuids: unknown) => void;
	/** Keep the session on this model once the turn ends; absent when the
	 *  session's model cannot be changed from here. */
	switchChat?: (modelId: string) => void;
	/** The last question asked: what declined and the model offered instead,
	 *  carried on a refusal the user then let stand (consume-query.ts). */
	lastQuestion?: { originalModel?: string; fallbackModel?: string; category?: string | null };
}

/** The `onUserDialog` a query passes to Claude Code when it asks. */
export function refusalDialogHandler(ui: DialogUI, waiting: UserDialogs): OnUserDialog {
	return async (request, { signal }) => {
		// Only the declared kind arrives; anything else gets Claude Code's default.
		if (request.dialogKind !== REFUSAL_FALLBACK_DIALOG) return { behavior: "cancelled" };
		const fallbackModel = typeof request.payload.fallbackModel === "string" ? request.payload.fallbackModel : undefined;
		const originalModel = typeof request.payload.originalModel === "string" ? request.payload.originalModel : undefined;
		const category: unknown = request.payload.apiRefusalCategory;
		waiting.lastQuestion = {
			...(originalModel ? { originalModel } : {}),
			...(fallbackModel ? { fallbackModel } : {}),
			...(typeof category === "string" ? { category } : category === null ? { category: null } : {}),
		};
		const text = refusalDialogText(request.payload as RefusalDialogPayload, { canSwitchChat: Boolean(waiting.switchChat && fallbackModel) });
		debug(`refusal dialog: asking (${JSON.stringify({ originalModel: request.payload.originalModel, fallbackModel: request.payload.fallbackModel, category: request.payload.apiRefusalCategory })})`);
		waiting.open++;
		waiting.onChange?.();
		try {
			const options = [text.thisTurn, ...(text.wholeChat ? [text.wholeChat] : []), text.stop];
			const choice = await ui.select(text.title, options, { signal });
			const answer = signal.aborted ? "withdrawn" : choice === text.thisTurn ? "this turn" : choice !== undefined && choice === text.wholeChat ? "whole chat" : choice === text.stop ? "stop" : "dismissed";
			debug(`refusal dialog: ${answer}`);
			if (answer !== "this turn" && answer !== "whole chat") return { behavior: "cancelled" };
			if (answer === "whole chat" && fallbackModel) waiting.switchChat?.(fallbackModel);
			waiting.retriesChosen = (waiting.retriesChosen ?? 0) + 1;
			return { behavior: "completed", result: "retry_fallback" };
		} catch (error) {
			debug("refusal dialog: the question failed; Claude Code applies its default (the refusal stands):", error);
			return { behavior: "cancelled" };
		} finally {
			waiting.open--;
			try { waiting.onResolved?.(request.payload.retractedMessageUuids); }
			catch (error) { debug("refusal dialog: dropping the refused partial answer failed:", error); }
			waiting.onChange?.();
		}
	};
}
