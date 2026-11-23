import type { Api, Model } from "@earendil-works/pi-ai";

export const PROVIDER_ID = "qwen-token-plan";
export const BASE_URL = "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1";
export const DEFAULT_CONTEXT_WINDOW = 262144;
export const DEFAULT_MAX_TOKENS = 65536;

type Sources = { contextWindow: string; maxTokens: string; input: string; reasoning: string };
type RecordValue = Record<string, unknown>;

function object(value: unknown): RecordValue | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as RecordValue) : undefined;
}

function positiveNumber(...values: unknown[]): number | undefined {
	for (const value of values) {
		const candidate = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
		if (typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate > 0) return candidate;
	}
	return undefined;
}

const prefixes: ReadonlyArray<readonly [string, string]> = [
	["qwen", "qwen/"],
	["deepseek", "deepseek/"],
	["glm", "z-ai/"],
	["kimi", "moonshotai/"],
	["minimax", "minimax/"],
];

function openRouterMatch(id: string, records: readonly unknown[]): RecordValue | undefined {
	const lower = id.toLocaleLowerCase("en-US");
	const vendor = prefixes.find(([start]) => lower.startsWith(start));
	if (!vendor || lower.endsWith(":free") || lower.endsWith(":batch")) return undefined;
	const expected = `${vendor[1]}${id}`.toLocaleLowerCase("en-US");
	return records.map(object).find((record) => typeof record?.id === "string" && record.id.toLocaleLowerCase("en-US") === expected);
}

function isNonTextGeneration(record: RecordValue, id: string): boolean {
	const type = [record.type, record.model_type, record.task].find((value) => typeof value === "string");
	if (typeof type === "string" && /image|audio|embedding|video/i.test(type)) return true;
	return /^(qwen-image|qwen-audio|wan|happyhorse)(?:[-_/]|$)/i.test(id);
}

function booleanValue(...values: unknown[]): boolean | undefined {
	return values.find((value): value is boolean => typeof value === "boolean");
}

function modalities(value: unknown): boolean | undefined {
	if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) return undefined;
	return value.some((entry) => /^(image|text\+image)$/i.test(entry));
}

function supportedReasoning(value: unknown): boolean | undefined {
	if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) return undefined;
	return value.some((entry) => entry === "reasoning" || entry === "reasoning_effort");
}

export function resolveDiscoveredModels(
	records: readonly unknown[],
	baseline: readonly Model<Api>[],
	openRouterRecords: readonly unknown[],
): { models: Model<"openai-completions">[]; sources: Map<string, Sources> } {
	const baselineById = new Map(baseline.filter((model) => model.provider === PROVIDER_ID).map((model) => [model.id.toLocaleLowerCase("en-US"), model]));
	const models: Model<"openai-completions">[] = [];
	const sources = new Map<string, Sources>();
	const seen = new Set<string>();

	for (const value of records) {
		const record = object(value);
		if (!record || typeof record.id !== "string" || !record.id.trim()) continue;
		const id = record.id;
		const normalizedId = id.toLocaleLowerCase("en-US");
		if (seen.has(id) || isNonTextGeneration(record, id)) continue;
		seen.add(id);
		const base = baselineById.get(normalizedId);
		const modelSpec = object(record.model_spec);
		const capabilities = object(modelSpec?.capabilities);
		const context = positiveNumber(record.context_length, record.contextWindow, modelSpec?.availableContextTokens);
		const output = positiveNumber(record.maxTokens, record.max_completion_tokens, record.max_output_tokens, modelSpec?.maxCompletionTokens);
		const builtInContext = base && positiveNumber(base.contextWindow);
		const builtInOutput = base && positiveNumber(base.maxTokens);
		const openRouter = openRouterMatch(id, openRouterRecords);
		const topProvider = object(openRouter?.top_provider);
		const openRouterContext = positiveNumber(openRouter?.context_length);
		const openRouterOutput = positiveNumber(topProvider?.max_completion_tokens, openRouter?.max_completion_tokens);

		const contextWindow = context ?? builtInContext ?? openRouterContext ?? DEFAULT_CONTEXT_WINDOW;
		const maxUnclamped = output ?? builtInOutput ?? openRouterOutput ?? DEFAULT_MAX_TOKENS;
		const maxTokens = Math.min(maxUnclamped, contextWindow);
		const providerInput = booleanValue(capabilities?.supportsVision);
		const builtInInput = base ? base.input.includes("image") : undefined;
		const openRouterInput = modalities(object(openRouter?.architecture)?.input_modalities);
		const hasImage = providerInput ?? builtInInput ?? openRouterInput ?? false;
		const providerReasoning = booleanValue(capabilities?.supportsReasoning);
		const builtInReasoning = base?.reasoning;
		const openRouterReasoning = supportedReasoning(openRouter?.supported_parameters);
		const reasoning = providerReasoning ?? builtInReasoning ?? openRouterReasoning ?? true;

		const candidate: Model<"openai-completions"> = {
			id,
			name: typeof record.name === "string" && record.name.trim() ? record.name : base?.name ?? id,
			api: "openai-completions",
			provider: PROVIDER_ID,
			baseUrl: BASE_URL,
			reasoning,
			input: hasImage ? ["text", "image"] : ["text"],
			cost: base?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow,
			maxTokens,
			compat: base?.compat ?? {
				supportsDeveloperRole: false,
				supportsStore: false,
				supportsStrictMode: true,
				thinkingFormat: "qwen",
				supportsReasoningEffort: false,
			},
		};
		if (base?.thinkingLevelMap) candidate.thinkingLevelMap = base.thinkingLevelMap;
		if (base?.inputLimits) candidate.inputLimits = base.inputLimits;
		if (base?.promptCache) candidate.promptCache = base.promptCache;
		models.push(candidate);
		sources.set(id, {
			contextWindow: context !== undefined ? "provider API" : builtInContext !== undefined ? "built-in" : openRouterContext !== undefined && contextWindow === openRouterContext ? "OpenRouter" : "default",
			maxTokens: output !== undefined ? "provider API" : builtInOutput !== undefined ? "built-in" : openRouterOutput !== undefined && maxTokens === Math.min(openRouterOutput, contextWindow) ? "OpenRouter" : "default",
			input: providerInput !== undefined ? "provider API" : builtInInput !== undefined ? "built-in" : openRouterInput !== undefined ? "OpenRouter" : "default",
			reasoning: providerReasoning !== undefined ? "provider API" : builtInReasoning !== undefined ? "built-in" : openRouterReasoning !== undefined ? "OpenRouter" : "default",
		});
	}
	return { models, sources };
}
