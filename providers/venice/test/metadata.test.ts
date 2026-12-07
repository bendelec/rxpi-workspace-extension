import { describe, expect, test } from "bun:test";
import { BASE_URL, DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS, resolveVeniceModels } from "../metadata.ts";

function record(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id,
		type: "text",
		context_length: 200000,
		model_spec: {
			name: `Display ${id}`,
			availableContextTokens: 200000,
			maxCompletionTokens: 32768,
			offline: false,
			capabilities: { supportsVision: true, supportsReasoning: true, supportsReasoningEffort: true },
			pricing: { input: { usd: 1 }, output: { usd: 5 }, cache_input: { usd: 0.1 } },
			...overrides,
		},
	};
}

describe("resolveVeniceModels", () => {
	test("maps Venice model_spec metadata to provider model definitions", () => {
		const models = resolveVeniceModels([record("glm-test")]);
		expect(models).toHaveLength(1);
		const model = models[0]!;
		expect(model.id).toBe("glm-test");
		expect(model.name).toBe("Display glm-test");
		expect(model.api).toBe("openai-completions");
		expect(model.baseUrl).toBe(BASE_URL);
		expect(model.contextWindow).toBe(200000);
		expect(model.maxTokens).toBe(32768);
		expect(model.reasoning).toBe(true);
		expect(model.input).toEqual(["text", "image"]);
		expect(model.cost).toEqual({ input: 1, output: 5, cacheRead: 0.1, cacheWrite: 0 });
		expect(model.compat).toEqual({ supportsReasoningEffort: true });
	});

	test("skips offline, non-text, duplicate, and malformed records", () => {
		const models = resolveVeniceModels([
			record("offline-model", { offline: true }),
			{ ...record("image-model"), type: "image" },
			record("dup"),
			record("dup"),
			{ id: "" },
			null,
			record("text-only", { capabilities: { supportsVision: false, supportsReasoning: false } }),
		]);
		expect(models.map((model) => model.id)).toEqual(["dup", "text-only"]);
		expect(models[1]!.input).toEqual(["text"]);
		expect(models[1]!.reasoning).toBe(false);
		expect(models[1]!.compat).toBeUndefined();
	});

	test("falls back to context_length and defaults, clamping output to context", () => {
		const models = resolveVeniceModels([
			{ id: "minimal", type: "text", context_length: 50000 },
			{ id: "tiny", type: "text", model_spec: { availableContextTokens: 1000, maxCompletionTokens: 9000 } },
			{ id: "bare", type: "text" },
		]);
		expect(models[0]!.contextWindow).toBe(50000);
		expect(models[0]!.maxTokens).toBe(DEFAULT_MAX_TOKENS);
		expect(models[1]!.maxTokens).toBe(1000);
		expect(models[2]!.contextWindow).toBe(DEFAULT_CONTEXT_WINDOW);
		expect(models[2]!.name).toBe("bare");
		expect(models[2]!.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	});
});