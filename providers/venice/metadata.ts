import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";

export const PROVIDER_ID = "venice";
export const BASE_URL = "https://api.venice.ai/api/v1";
export const DEFAULT_CONTEXT_WINDOW = 131072;
export const DEFAULT_MAX_TOKENS = 16384;

type RecordValue = Record<string, unknown>;

function object(value: unknown): RecordValue | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as RecordValue) : undefined;
}

function positiveNumber(...values: unknown[]): number | undefined {
	for (const value of values) {
		const candidate = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
		if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) return candidate;
	}
	return undefined;
}

function usd(value: unknown): number {
	const record = object(value);
	const amount = record?.usd;
	return typeof amount === "number" && Number.isFinite(amount) && amount >= 0 ? amount : 0;
}

/**
 * Venice's /models endpoint is authoritative for availability and carries full
 * metadata (model_spec), so no external enrichment source is needed.
 * models.json modelOverrides still apply on top of these definitions.
 */
export function resolveVeniceModels(records: readonly unknown[]): ProviderModelConfig[] {
	const models: ProviderModelConfig[] = [];
	const seen = new Set<string>();
	for (const value of records) {
		const record = object(value);
		if (!record || typeof record.id !== "string" || !record.id.trim()) continue;
		const id = record.id;
		if (seen.has(id)) continue;
		seen.add(id);
		if (record.type !== undefined && record.type !== "text") continue;
		const spec = object(record.model_spec);
		if (spec?.offline === true) continue;
		const capabilities = object(spec?.capabilities);
		const pricing = object(spec?.pricing);
		const contextWindow = positiveNumber(spec?.availableContextTokens, record.context_length) ?? DEFAULT_CONTEXT_WINDOW;
		const maxTokens = Math.min(positiveNumber(spec?.maxCompletionTokens) ?? DEFAULT_MAX_TOKENS, contextWindow);
		const hasImage = capabilities?.supportsVision === true;
		const reasoning = capabilities?.supportsReasoning === true;
		const name = typeof spec?.name === "string" && spec.name.trim() ? spec.name : id;
		const definition: ProviderModelConfig = {
			id,
			name,
			api: "openai-completions",
			baseUrl: BASE_URL,
			reasoning,
			input: hasImage ? ["text", "image"] : ["text"],
			cost: {
				input: usd(pricing?.input),
				output: usd(pricing?.output),
				cacheRead: usd(pricing?.cache_input),
				cacheWrite: 0,
			},
			contextWindow,
			maxTokens,
		};
		if (capabilities?.supportsReasoningEffort === true) {
			definition.compat = { supportsReasoningEffort: true };
		}
		models.push(definition);
	}
	return models;
}