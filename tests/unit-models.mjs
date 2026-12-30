/**
 * Tests for MODELS construction + fallback pairing.
 * Pins: opus shortcut resolves to whichever opus is first in MODEL_IDS_IN_ORDER,
 * projection strips pi-ai's baseUrl/api/provider/headers, and ordering is preserved.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FABLE_5_1_MODEL_ID, FABLE_FALLBACK_MODEL_ID, FABLE_MODEL_ID, MODEL_IDS_IN_ORDER, OPUS_5_5_MODEL_ID, OPUS_5_6_MODEL_ID, OPUS_5_MODEL_ID, SONNET_5_6_MODEL_ID, SONNET_5_MODEL_ID, buildModels, fallbackModelForPrimaryModel, modelDisplayName, unlistedModels } from "../src/models.js";

// Simulated pi-ai registry entry — extra fields mimic the ones pi-ai exposes
// that must not leak into the provider-registered MODELS array.
const mockPiAiModel = (id) => ({
	id, name: id, reasoning: true, input: ["text"], cost: { input: 1, output: 1 },
	contextWindow: 200000, maxTokens: 8000,
	thinkingLevelMap: { xhigh: id === "claude-opus-4-8" ? "xhigh" : "max" },
	// Leaky fields that should be stripped by the projection:
	baseUrl: "https://api.anthropic.com", api: "anthropic", provider: "anthropic",
	headers: { "x-api-key": "LEAK" },
});

describe("MODELS projection", () => {
	it("strips baseUrl/api/provider/headers", () => {
		const models = buildModels(MODEL_IDS_IN_ORDER.map(mockPiAiModel));
		for (const m of models) {
			assert.equal(m.baseUrl, undefined);
			assert.equal(m.api, undefined);
			assert.equal(m.provider, undefined);
			assert.equal(m.headers, undefined);
		}
	});

	it("preserves MODEL_IDS_IN_ORDER ordering", () => {
		const models = buildModels(MODEL_IDS_IN_ORDER.map(mockPiAiModel));
		assert.deepEqual(models.map((m) => m.id), MODEL_IDS_IN_ORDER);
	});

	it("lists Fable 5.2 first, then Fable 5.1, then Opus 5.6 ahead of older Opus models", () => {
		const models = buildModels(MODEL_IDS_IN_ORDER.map(mockPiAiModel));
		assert.equal(models[0]?.id, "claude-fable-5-2");
		assert.equal(models[0]?.id, FABLE_MODEL_ID);
		assert.equal(models[1]?.id, FABLE_5_1_MODEL_ID);
		assert.equal(models[2]?.id, OPUS_5_6_MODEL_ID);
		assert.equal(models[3]?.id, OPUS_5_5_MODEL_ID);
		assert.equal(models[4]?.id, OPUS_5_MODEL_ID);
		assert.equal(models[5]?.id, FABLE_FALLBACK_MODEL_ID);
	});

	it("fills supported model metadata missing from pi-ai and drops unknown missing IDs", () => {
		const models = buildModels([mockPiAiModel("claude-haiku-4-5")]);
		assert.deepEqual(models.map((m) => m.id), ["claude-fable-5-2", "claude-fable-5-1", "claude-opus-5-6", "claude-opus-5-5", "claude-opus-5", "claude-opus-4-8", "claude-sonnet-5-6", "claude-sonnet-5-5", "claude-sonnet-5", "claude-haiku-5-5", "claude-haiku-4-5"]);
		assert.equal(models.find((m) => m.id === "claude-haiku-5-5")?.name, "Claude Haiku 5.5");
		assert.equal(models.find((m) => m.id === "claude-haiku-5-5")?.contextWindow, 1000000);
		assert.equal(models.find((m) => m.id === "claude-haiku-5-5")?.maxTokens, 128000);
		assert.deepEqual(models.find((m) => m.id === "claude-haiku-5-5")?.thinkingLevelMap, { off: null, minimal: null, xhigh: "xhigh", max: "max" });
		assert.equal(models.find((m) => m.id === "claude-fable-5-2")?.name, "Claude Fable 5.2");
		assert.equal(models.find((m) => m.id === "claude-fable-5-2")?.contextWindow, 1000000);
		assert.equal(models.find((m) => m.id === "claude-fable-5-2")?.maxTokens, 128000);
		assert.deepEqual(models.find((m) => m.id === "claude-fable-5-2")?.input, ["text", "image"]);
		assert.equal(models.find((m) => m.id === "claude-fable-5-1")?.name, "Claude Fable 5.1");
		assert.equal(models.find((m) => m.id === "claude-fable-5-1")?.contextWindow, 1000000);
		assert.equal(models.find((m) => m.id === "claude-opus-4-8")?.maxTokens, 128000);
		assert.equal(models.find((m) => m.id === "claude-sonnet-5")?.name, "Claude Sonnet 5");
		assert.equal(models.find((m) => m.id === "claude-sonnet-5")?.contextWindow, 1000000);
		assert.equal(models.find((m) => m.id === "claude-sonnet-5-6")?.name, "Claude Sonnet 5.6");
		assert.equal(models.find((m) => m.id === "claude-sonnet-5-6")?.contextWindow, 1000000);
		assert.equal(models.find((m) => m.id === "claude-sonnet-5-6")?.maxTokens, 128000);
		assert.deepEqual(models.find((m) => m.id === "claude-sonnet-5-6")?.input, ["text", "image"]);
		assert.deepEqual(models.find((m) => m.id === "claude-sonnet-5-6")?.thinkingLevelMap, { off: null, xhigh: "xhigh", max: "max" });
		assert.equal(models.find((m) => m.id === "claude-sonnet-5-5")?.name, "Claude Sonnet 5.5");
		assert.equal(models.find((m) => m.id === "claude-sonnet-5-5")?.contextWindow, 1000000);
		assert.equal(models.find((m) => m.id === "claude-sonnet-5-5")?.maxTokens, 128000);
		assert.deepEqual(models.find((m) => m.id === "claude-sonnet-5-5")?.input, ["text", "image"]);
		assert.deepEqual(models.find((m) => m.id === "claude-sonnet-5-5")?.thinkingLevelMap, { off: null, xhigh: "xhigh", max: "max" });
		assert.equal(models.find((m) => m.id === "claude-opus-5")?.name, "Claude Opus 5");
		assert.equal(models.find((m) => m.id === "claude-opus-5")?.contextWindow, 1000000);
		assert.equal(models.find((m) => m.id === "claude-opus-5")?.maxTokens, 128000);
		assert.equal(models.find((m) => m.id === "claude-opus-5-6")?.name, "Claude Opus 5.6");
		assert.equal(models.find((m) => m.id === "claude-opus-5-6")?.contextWindow, 1000000);
		assert.equal(models.find((m) => m.id === "claude-opus-5-6")?.maxTokens, 128000);
		assert.deepEqual(models.find((m) => m.id === "claude-opus-5-6")?.input, ["text", "image"]);
		assert.deepEqual(models.find((m) => m.id === "claude-opus-5-6")?.thinkingLevelMap, { off: null, xhigh: "xhigh", max: "max" });
		assert.equal(models.find((m) => m.id === "claude-opus-5-5")?.name, "Claude Opus 5.5");
		assert.equal(models.find((m) => m.id === "claude-opus-5-5")?.contextWindow, 1000000);
		assert.equal(models.find((m) => m.id === "claude-opus-5-5")?.maxTokens, 128000);
		assert.deepEqual(models.find((m) => m.id === "claude-opus-5-5")?.thinkingLevelMap, { off: null, xhigh: "xhigh", max: "max" });
		assert.deepEqual(models.find((m) => m.id === "claude-opus-5")?.thinkingLevelMap, { xhigh: "xhigh", max: "max" });
		assert.deepEqual(models.find((m) => m.id === "claude-fable-5-2")?.thinkingLevelMap, { off: null, xhigh: "xhigh", max: "max" });
		assert.deepEqual(models.find((m) => m.id === "claude-fable-5-1")?.thinkingLevelMap, { off: null, xhigh: "xhigh", max: "max" });
		assert.deepEqual(models.find((m) => m.id === "claude-sonnet-5")?.thinkingLevelMap, { xhigh: "xhigh", max: "max" });
	});

	it("prefers pi-ai metadata over bridge fallback metadata", () => {
		const models = buildModels([{
			...mockPiAiModel("claude-fable-5-1"),
			name: "Registry Fable",
			contextWindow: 123,
			maxTokens: 456,
			thinkingLevelMap: { xhigh: "max" },
		}]);
		const fable = models.find((m) => m.id === "claude-fable-5-1");
		assert.equal(fable?.name, "Registry Fable");
		assert.equal(fable?.contextWindow, 123);
		assert.equal(fable?.maxTokens, 456);
		assert.deepEqual(fable?.thinkingLevelMap, { xhigh: "max" });
	});

	it("zeros out cost regardless of pi-ai pricing", () => {
		const models = buildModels(MODEL_IDS_IN_ORDER.map(mockPiAiModel));
		for (const m of models) {
			assert.deepEqual(m.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		}
	});

	it("preserves pi-ai thinkingLevelMap for per-model effort mapping", () => {
		const models = buildModels(MODEL_IDS_IN_ORDER.map(mockPiAiModel));
		assert.deepEqual(models.find((m) => m.id === "claude-opus-4-8")?.thinkingLevelMap, { xhigh: "xhigh" });
	});
});

describe("model fallback pairing", () => {
	it("configures the overload fallback: Fable to Opus 5.6, the Opus models to Opus 4.8", () => {
		// Fable falls back to the most capable Opus when overloaded.
		assert.equal(fallbackModelForPrimaryModel(FABLE_MODEL_ID), OPUS_5_6_MODEL_ID);
		assert.equal(fallbackModelForPrimaryModel(FABLE_5_1_MODEL_ID), OPUS_5_6_MODEL_ID);
		assert.equal(fallbackModelForPrimaryModel(OPUS_5_MODEL_ID), FABLE_FALLBACK_MODEL_ID);
		assert.equal(fallbackModelForPrimaryModel(OPUS_5_5_MODEL_ID), FABLE_FALLBACK_MODEL_ID);
		assert.equal(fallbackModelForPrimaryModel(OPUS_5_6_MODEL_ID), FABLE_FALLBACK_MODEL_ID);
		assert.equal(fallbackModelForPrimaryModel(FABLE_FALLBACK_MODEL_ID), undefined);
		assert.equal(fallbackModelForPrimaryModel(SONNET_5_MODEL_ID), undefined);
		assert.equal(fallbackModelForPrimaryModel(SONNET_5_6_MODEL_ID), undefined);
		assert.equal(fallbackModelForPrimaryModel("claude-sonnet-5-5"), undefined);
		assert.equal(fallbackModelForPrimaryModel("claude-sonnet-4-6"), undefined);
	});

	it("labels every model in a configured fallback pairing", () => {
		for (const id of [FABLE_MODEL_ID, FABLE_5_1_MODEL_ID, OPUS_5_6_MODEL_ID, OPUS_5_5_MODEL_ID, OPUS_5_MODEL_ID, FABLE_FALLBACK_MODEL_ID, SONNET_5_6_MODEL_ID]) {
			assert.notEqual(modelDisplayName(id), id);
		}
		assert.equal(modelDisplayName("claude-opus-5-6"), "Claude Opus 5.6");
		assert.equal(modelDisplayName("claude-sonnet-5-6"), "Claude Sonnet 5.6");
		assert.equal(modelDisplayName("claude-opus-5"), "Claude Opus 5");
		assert.equal(modelDisplayName("gpt-9"), "gpt-9");
	});
});

describe("models Claude Code offers", () => {
	it("names the Claude models the bridge does not list, by the id an alias resolves to", () => {
		const offered = [
			{ value: "default", resolvedModel: "claude-opus-5-5[1m]" },
			{ value: "sonnet", resolvedModel: "claude-sonnet-6" },
			{ value: "claude-haiku-6[1m]" },
			{ value: "claude-haiku-6" },
			{ value: "claude-fable-5-1[1m]", resolvedModel: "claude-fable-5-1" },
			{ value: "fable", resolvedModel: "claude-fable-5-2[1m]" },
			{ value: "haiku", resolvedModel: "claude-haiku-4-5-20251001" },
		];
		assert.deepEqual(unlistedModels(offered), ["claude-sonnet-6", "claude-haiku-6"]);
	});
});
