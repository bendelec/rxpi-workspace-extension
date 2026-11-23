import { describe, expect, test } from "bun:test";
import type { Model } from "@earendil-works/pi-ai";
import { BASE_URL, DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS, PROVIDER_ID, resolveDiscoveredModels } from "../metadata.ts";

function model(id: string, overrides: Partial<Model<"openai-completions">> = {}): Model<"openai-completions"> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider: PROVIDER_ID,
		baseUrl: BASE_URL,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 500,
		...overrides,
	};
}

describe("resolveDiscoveredModels", () => {
	test("uses provisional defaults for newly discovered Qwen4 models without OpenRouter", () => {
		const result = resolveDiscoveredModels([{ id: "qwen4-plus" }], [], []);
		expect(result.models).toHaveLength(1);
		expect(result.models[0]).toMatchObject({
			id: "qwen4-plus",
			name: "qwen4-plus",
			baseUrl: BASE_URL,
			contextWindow: DEFAULT_CONTEXT_WINDOW,
			maxTokens: DEFAULT_MAX_TOKENS,
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		});
		expect(result.sources.get("qwen4-plus")).toEqual({
			contextWindow: "default", maxTokens: "default", input: "default", reasoning: "default",
		});
	});

	test("joins exact routed OpenRouter ids only and uses intrinsic metadata", () => {
		const result = resolveDiscoveredModels(
			[{ id: "qwen4-plus" }, { id: "qwen4-plus" }, { id: "qwen4-plus-preview" }],
			[],
			[
				{ id: "qwen/qwen4-plus", context_length: 999, top_provider: { max_completion_tokens: 400 }, architecture: { input_modalities: ["text", "image"] }, supported_parameters: ["reasoning"] },
				{ id: "qwen/qwen4-plus-preview", context_length: 42 },
				{ id: "qwen/qwen4-plus:free", context_length: 12 },
			],
		);
		expect(result.models).toHaveLength(2);
		expect(result.models[0]).toMatchObject({ contextWindow: 999, maxTokens: 400, input: ["text", "image"], reasoning: true });
		expect(result.sources.get("qwen4-plus")).toEqual({ contextWindow: "OpenRouter", maxTokens: "OpenRouter", input: "OpenRouter", reasoning: "OpenRouter" });
		expect(result.models[1]?.contextWindow).toBe(42);
		expect(result.sources.get("qwen4-plus-preview")?.contextWindow).toBe("OpenRouter");
	});

	test("provider fields win independently and clamp output to context", () => {
		const result = resolveDiscoveredModels(
			[{ id: "qwen4", context_length: 2000, model_spec: { availableContextTokens: 1800, maxCompletionTokens: 3000, capabilities: { supportsVision: false, supportsReasoning: false } } }],
			[],
			[{ id: "qwen/qwen4", context_length: 9000, max_completion_tokens: 8000, architecture: { input_modalities: ["image"] }, supported_parameters: ["reasoning_effort"] }],
		);
		expect(result.models[0]).toMatchObject({ contextWindow: 2000, maxTokens: 2000, input: ["text"], reasoning: false });
		expect(result.sources.get("qwen4")).toEqual({ contextWindow: "provider API", maxTokens: "provider API", input: "provider API", reasoning: "provider API" });
	});

	test("preserves known baseline flags, maps and costs but never imports OpenRouter commercial fields", () => {
		const base = model("qwen-known", {
			name: "Known name", reasoning: true, input: ["text", "image"], contextWindow: 7000, maxTokens: 5000,
			cost: { input: 4, output: 5, cacheRead: 6, cacheWrite: 7 },
			compat: { supportsDeveloperRole: true, supportsStore: true },
			thinkingLevelMap: { high: "high" }, inputLimits: { images: { maxPerRequest: 2 } }, promptCache: { short: 300 },
		});
		const result = resolveDiscoveredModels([{ id: "qwen-known" }], [base], [{ id: "qwen/qwen-known", pricing: { prompt: "99" }, endpoint: { provider_name: "bad" }, context_length: 99 }]);
		const discovered = result.models[0];
		expect(discovered).toMatchObject({ name: "Known name", contextWindow: 7000, maxTokens: 5000, reasoning: true, input: ["text", "image"], cost: base.cost });
		expect(discovered?.compat).toEqual(base.compat);
		expect(discovered?.thinkingLevelMap).toBe(base.thinkingLevelMap);
		expect(discovered?.inputLimits).toBe(base.inputLimits);
		expect(discovered?.promptCache).toBe(base.promptCache);
		expect(result.sources.get("qwen-known")?.contextWindow).toBe("built-in");
	});

	test("preserves distinct provider IDs even when their case differs", () => {
		const result = resolveDiscoveredModels([{ id: "qwen4-max" }, { id: "Qwen4-Max" }, { id: "qwen4-max" }], [], []);
		expect(result.models.map((entry) => entry.id)).toEqual(["qwen4-max", "Qwen4-Max"]);
	});

	test("text-only OpenRouter metadata never enables image input", () => {
		const result = resolveDiscoveredModels([{ id: "qwen-text" }], [], [{ id: "qwen/qwen-text", architecture: { input_modalities: ["text"] } }]);
		expect(result.models[0]?.input).toEqual(["text"]);
	});

	test("ignores invalid metadata per field and filters non-chat models", () => {
		const result = resolveDiscoveredModels([
			{ id: "qwen-partial", context_length: Number.NaN, contextWindow: 0, model_spec: { maxCompletionTokens: "Infinity", capabilities: { supportsVision: "yes" } } },
			{ id: "qwen-image-edit" }, { id: "qwen-audio-transcribe" }, { id: "wan-video" }, { id: "happyhorse-v1" },
			{ id: "embedder", type: "embedding" }, { id: "image-model", task: "image-generation" }, null, { id: "" },
		], [], [{ id: "qwen/qwen-partial", context_length: -1, architecture: { input_modalities: ["audio"] }, supported_parameters: [] }]);
		expect(result.models).toHaveLength(1);
		expect(result.models[0]).toMatchObject({ contextWindow: DEFAULT_CONTEXT_WINDOW, maxTokens: DEFAULT_MAX_TOKENS, input: ["text"], reasoning: false });
		expect(result.sources.get("qwen-partial")).toEqual({ contextWindow: "default", maxTokens: "default", input: "OpenRouter", reasoning: "OpenRouter" });
	});
});
