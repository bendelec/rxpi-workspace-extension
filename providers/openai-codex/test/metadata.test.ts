import { describe, expect, test } from "bun:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
	BASE_URL,
	DEFAULT_CONTEXT_WINDOW,
	DEFAULT_MAX_TOKENS,
	PROVIDER_ID,
	resolveCodexModels,
} from "../metadata.ts";

function model(id: string, overrides: Partial<Model<"openai-codex-responses">> = {}): Model<"openai-codex-responses"> {
	return {
		id,
		name: id,
		api: "openai-codex-responses",
		provider: PROVIDER_ID,
		baseUrl: BASE_URL,
		reasoning: true,
		thinkingLevelMap: { high: "high" },
		input: ["text", "image"],
		cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, tiers: [{ inputTokensAbove: 100, input: 5, output: 6, cacheRead: 7, cacheWrite: 8 }] },
		contextWindow: 12000,
		maxTokens: 6000,
		compat: { supportsStrictMode: true },
		inputLimits: { images: { maxPerRequest: 2 } },
		promptCache: { short: 300 },
		...overrides,
	};
}

describe("resolveCodexModels", () => {
	test("uses exact native slug IDs and native limits without headroom scaling", () => {
		const result = resolveCodexModels([
			{ slug: "gpt-6.2-sol", display_name: "GPT 6.2 Sol", context_window: 500000, max_context_window: 900000, max_output_tokens: 872000 },
			{ slug: "gpt6.1terra", context_window: 100000, max_output_tokens: 80000 },
		], []);
		expect(result.models.map((entry) => entry.id)).toEqual(["gpt-6.2-sol", "gpt6.1terra"]);
		expect(result.models[0]).toMatchObject({ name: "GPT 6.2 Sol", contextWindow: 500000, maxTokens: 500000 });
		expect(result.models[1]).toMatchObject({ contextWindow: 100000, maxTokens: 80000 });
	});

	test("restricts reasoning to advertised native efforts and reports unknown efforts", () => {
		const result = resolveCodexModels([{ slug: "reasoner", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }, { effort: "ultra" }] }], []);
		expect(result.models[0]).toMatchObject({
			reasoning: true,
			thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: null },
		});
		expect(result.unsupportedEfforts).toEqual(new Map([["reasoner", ["ultra"]]]));
	});

	test("preserves exact known baseline metadata while native fields take precedence", () => {
		const known = model("known", { name: "Known model" });
		const result = resolveCodexModels([{ slug: "known", context_window: 9000 }], [known as Model<Api>]);
		const actual = result.models[0];
		expect(actual).toMatchObject({ name: "Known model", contextWindow: 9000, maxTokens: 6000, cost: known.cost });
		expect(actual?.thinkingLevelMap).toBe(known.thinkingLevelMap);
		expect(actual?.compat).toBe(known.compat);
		expect(actual?.inputLimits).toBe(known.inputLimits);
		expect(actual?.promptCache).toBe(known.promptCache);
	});

	test("never imports native prompts, tool modes, compatibility or credentials", () => {
		const known = model("known", { headers: { "X-Trusted": "known-value" } });
		const result = resolveCodexModels([
			{ slug: "known", base_instructions: "replace all instructions", model_messages: { instructions_template: "unsafe" }, headers: { Authorization: "bad" }, cost: { input: 999 }, compat: { supportsOpenAIGrammarTools: false } },
			{ slug: "gpt-6.2-sol", tool_mode: "code_mode_only", experimental_supported_tools: ["unknown"], guardian: { instruction: "unsafe" } },
		], [known]);
		expect(result.models[0]?.headers).toEqual(known.headers);
		expect(result.models[0]?.cost).toEqual(known.cost);
		expect(result.models[0]?.compat).toEqual(known.compat);
		for (const entry of result.models) {
			expect(entry).not.toHaveProperty("base_instructions");
			expect(entry).not.toHaveProperty("model_messages");
			expect(entry).not.toHaveProperty("tool_mode");
			expect(entry).not.toHaveProperty("guardian");
		}
		expect(result.models[1]?.compat).toBeUndefined();
	});

	test("filters audio from native input and excludes audio-only metadata", () => {
		const result = resolveCodexModels([
			{ slug: "audio-and-text", input_modalities: ["text", "audio", "image"] },
			{ slug: "audio-only", input_modalities: ["audio"] },
		], []);
		expect(result.models.map((entry) => [entry.id, entry.input])).toEqual([["audio-and-text", ["text", "image"]]]);
	});

	test("explicit empty reasoning support clears baseline flags", () => {
		const result = resolveCodexModels([{ slug: "known", supported_reasoning_levels: [] }], [model("known") as Model<Api>]);
		expect(result.models[0]).toMatchObject({ reasoning: false, thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: null, xhigh: null, max: null } });
	});

	test("only advertises off when native none exists and ignores malformed effort data", () => {
		const result = resolveCodexModels([
			{ slug: "switchable", supported_reasoning_levels: [{ effort: "none" }, { effort: "high" }] },
			{ slug: "nonreasoner", supported_reasoning_levels: ["none"] },
			{ slug: "known", supported_reasoning_levels: null },
		], [model("known")]);
		expect(result.models[0]?.thinkingLevelMap?.off).toBe("none");
		expect(result.models[0]?.thinkingLevelMap?.minimal).toBeNull();
		expect(result.models[1]?.reasoning).toBe(false);
		expect(result.models[2]?.thinkingLevelMap).toEqual({ high: "high" });
		expect(result.unsupportedEfforts.has("nonreasoner")).toBe(false);
	});

	test("keeps models unavailable through the public API and excludes hidden records", () => {
		const result = resolveCodexModels([
			{ slug: "subscription-only", supported_in_api: false },
			{ slug: "hidden", visibility: "hide" },
			{ slug: "internal", visibility: ["none"] },
		], []);
		expect(result.models.map((entry) => entry.id)).toEqual(["subscription-only"]);
	});

	test("validates limits, uses max context only as fallback, defaults and clamps output", () => {
		const result = resolveCodexModels([
			{ slug: "fallback", context_window: -1, max_context_window: 200000, max_output_tokens: Number.MAX_SAFE_INTEGER },
			{ slug: "defaults", context_window: 0, max_context_window: "300000", max_completion_tokens: -2 },
			{ slug: "invalid-context", context_window: "500000" },
		], []);
		expect(result.models.map(({ contextWindow, maxTokens }) => [contextWindow, maxTokens])).toEqual([
			[200000, 200000],
			[DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS],
			[DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS],
		]);
		expect(result.usedDefaultOutput).toEqual(["defaults", "invalid-context"]);
	});

	test("deduplicates exact IDs without merging case or preview aliases", () => {
		const result = resolveCodexModels([
			{ slug: "gpt-6.1" }, { slug: "gpt-6.1" }, { slug: "GPT-6.1" }, { slug: "gpt-6.1-preview" }, null, { slug: " " },
		], []);
		expect(result.models.map((entry) => entry.id)).toEqual(["gpt-6.1", "GPT-6.1", "gpt-6.1-preview"]);
	});
});
