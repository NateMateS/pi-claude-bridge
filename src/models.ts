// Canonical selection + display order for the model picker.
// Extracted from index.ts so tests can import without activating the extension.

export const FABLE_MODEL_ID = "claude-fable-5-2";
// Fable 5.1 stays selectable after 5.2, so a session on it keeps its model.
export const FABLE_5_1_MODEL_ID = "claude-fable-5-1";
// Opus 4.8: the model the Opus models move to when overloaded or unavailable.
// Not the model a safety refusal moves to: Claude Code picks that per refusal
// category (Opus 4.8 for cybersecurity, Opus 5 for biology), whatever
// `fallbackModel` the query sets (checked against Claude Code 2.1.322).
export const FABLE_FALLBACK_MODEL_ID = "claude-opus-4-8";
export const OPUS_5_6_MODEL_ID = "claude-opus-5-6";
export const OPUS_5_5_MODEL_ID = "claude-opus-5-5";
export const OPUS_5_MODEL_ID = "claude-opus-5";
export const SONNET_5_6_MODEL_ID = "claude-sonnet-5-6";
const SONNET_5_5_MODEL_ID = "claude-sonnet-5-5";
export const SONNET_5_MODEL_ID = "claude-sonnet-5";
const HAIKU_5_5_MODEL_ID = "claude-haiku-5-5";

/** The model a request moves to when its model is overloaded or unavailable:
 *  Fable to the most capable Opus, Opus 5.6, Opus 5.5 and Opus 5 to Opus 4.8. */
export function fallbackModelForPrimaryModel(modelId: string): string | undefined {
	if (modelId === FABLE_MODEL_ID || modelId === FABLE_5_1_MODEL_ID) return OPUS_5_6_MODEL_ID;
	return modelId === OPUS_5_6_MODEL_ID || modelId === OPUS_5_5_MODEL_ID || modelId === OPUS_5_MODEL_ID ? FABLE_FALLBACK_MODEL_ID : undefined;
}

export const MODEL_IDS_IN_ORDER = [
	FABLE_MODEL_ID,
	FABLE_5_1_MODEL_ID,
	OPUS_5_6_MODEL_ID,
	OPUS_5_5_MODEL_ID,
	OPUS_5_MODEL_ID,
	FABLE_FALLBACK_MODEL_ID,
	"claude-opus-4-7",
	"claude-opus-4-6",
	SONNET_5_6_MODEL_ID,
	SONNET_5_5_MODEL_ID,
	SONNET_5_MODEL_ID,
	"claude-sonnet-4-6",
	HAIKU_5_5_MODEL_ID,
	"claude-haiku-4-5",
];

type BridgeModelMetadata = {
	id: string;
	name: string;
	reasoning: boolean;
	thinkingLevelMap?: Record<string, string | null>;
	input: ("text" | "image")[];
	contextWindow: number;
	maxTokens: number;
};

// `off: null` marks a model that rejects disabled thinking: Claude Code sends no
// thinking mode for it, so the API's default thinking applies, and Pi hides off.
const FALLBACK_MODELS: Record<string, BridgeModelMetadata> = {
	[FABLE_MODEL_ID]: {
		id: FABLE_MODEL_ID,
		name: "Claude Fable 5.2",
		reasoning: true,
		thinkingLevelMap: { off: null, xhigh: "xhigh", max: "max" },
		input: ["text", "image"],
		contextWindow: 1000000,
		maxTokens: 128000,
	},
	[FABLE_5_1_MODEL_ID]: {
		id: FABLE_5_1_MODEL_ID,
		name: "Claude Fable 5.1",
		reasoning: true,
		thinkingLevelMap: { off: null, xhigh: "xhigh", max: "max" },
		input: ["text", "image"],
		contextWindow: 1000000,
		maxTokens: 128000,
	},
	[OPUS_5_6_MODEL_ID]: {
		id: OPUS_5_6_MODEL_ID,
		name: "Claude Opus 5.6",
		reasoning: true,
		thinkingLevelMap: { off: null, xhigh: "xhigh", max: "max" },
		input: ["text", "image"],
		contextWindow: 1000000,
		maxTokens: 128000,
	},
	[OPUS_5_5_MODEL_ID]: {
		id: OPUS_5_5_MODEL_ID,
		name: "Claude Opus 5.5",
		reasoning: true,
		thinkingLevelMap: { off: null, xhigh: "xhigh", max: "max" },
		input: ["text", "image"],
		contextWindow: 1000000,
		maxTokens: 128000,
	},
	[OPUS_5_MODEL_ID]: {
		id: OPUS_5_MODEL_ID,
		name: "Claude Opus 5",
		reasoning: true,
		thinkingLevelMap: { xhigh: "xhigh", max: "max" },
		input: ["text", "image"],
		contextWindow: 1000000,
		maxTokens: 128000,
	},
	[FABLE_FALLBACK_MODEL_ID]: {
		id: FABLE_FALLBACK_MODEL_ID,
		name: "Claude Opus 4.8",
		reasoning: true,
		thinkingLevelMap: { xhigh: "xhigh" },
		input: ["text", "image"],
		contextWindow: 1000000,
		maxTokens: 128000,
	},
	[SONNET_5_6_MODEL_ID]: {
		id: SONNET_5_6_MODEL_ID,
		name: "Claude Sonnet 5.6",
		reasoning: true,
		thinkingLevelMap: { off: null, xhigh: "xhigh", max: "max" },
		input: ["text", "image"],
		contextWindow: 1000000,
		maxTokens: 128000,
	},
	[SONNET_5_5_MODEL_ID]: {
		id: SONNET_5_5_MODEL_ID,
		name: "Claude Sonnet 5.5",
		reasoning: true,
		thinkingLevelMap: { off: null, xhigh: "xhigh", max: "max" },
		input: ["text", "image"],
		contextWindow: 1000000,
		maxTokens: 128000,
	},
	[SONNET_5_MODEL_ID]: {
		id: SONNET_5_MODEL_ID,
		name: "Claude Sonnet 5",
		reasoning: true,
		thinkingLevelMap: { xhigh: "xhigh", max: "max" },
		input: ["text", "image"],
		contextWindow: 1000000,
		maxTokens: 128000,
	},
	[HAIKU_5_5_MODEL_ID]: {
		id: HAIKU_5_5_MODEL_ID,
		name: "Claude Haiku 5.5",
		reasoning: true,
		thinkingLevelMap: { off: null, minimal: null, xhigh: "xhigh", max: "max" },
		input: ["text", "image"],
		contextWindow: 1000000,
		maxTokens: 128000,
	},
};

// Human label for the safety-fallback notice. Every id Claude Code 2.1.322
// reroutes from or to has an entry above; the raw id is the last-resort label.
export function modelDisplayName(modelId: string): string {
	return FALLBACK_MODELS[modelId]?.name ?? modelId;
}

// Project pi-ai's model entries down to the fields pi's registerProvider expects,
// keep MODEL_IDS_IN_ORDER ordering, and fill bridge-owned metadata for supported
// IDs absent from pi-ai. Unknown missing IDs are still dropped.
export function buildModels<T extends { id: string; [key: string]: any }>(piAiModels: T[]) {
	return MODEL_IDS_IN_ORDER
		.map((id) => piAiModels.find((m) => m.id === id) ?? FALLBACK_MODELS[id])
		.filter((m) => m != null)
		// Forward thinkingLevelMap so per-model overrides (e.g. opus-4-7 mapping
		// xhigh→xhigh instead of xhigh→max) are visible to the effort lookup.
		.map(({ id, name, reasoning, input, contextWindow, maxTokens, thinkingLevelMap }) => ({
			id, name, reasoning, input, contextWindow, maxTokens, thinkingLevelMap,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		}));
}

/** The Claude models Claude Code offers (its `supportedModels()`) that the
 *  bridge's list lacks: Claude Code serves a new model before the bridge lists
 *  it. An alias can resolve to a dated id ("haiku" → claude-haiku-4-5-20251001
 *  in claude 2.1.296), which the list holds undated. */
export function unlistedModels(offered: Array<{ value: string; resolvedModel?: string }>): string[] {
	const ids = offered.map((model) => (model.resolvedModel ?? model.value).replace(/\[1m\]$/, "").replace(/-\d{8}$/, ""));
	return [...new Set(ids)].filter((id) => id.startsWith("claude-") && !MODEL_IDS_IN_ORDER.includes(id));
}
