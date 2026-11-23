import type { Api, Model, ThinkingLevelMap } from "@earendil-works/pi-ai";

export const PROVIDER_ID = "openai-codex";
export const BASE_URL = "https://chatgpt.com/backend-api";
export const DEFAULT_CONTEXT_WINDOW = 262144;
export const DEFAULT_MAX_TOKENS = 65536;

type RecordValue = Record<string, unknown>;
type Effort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
const efforts: readonly Effort[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

function object(value: unknown): RecordValue | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as RecordValue) : undefined;
}

function positiveSafeInteger(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function usableName(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

function hidden(record: RecordValue): boolean {
	const visibility = record.visibility;
	return visibility === "hide" || visibility === "none" || (Array.isArray(visibility) && visibility.some((value) => value === "hide" || value === "none"));
}

function modalities(value: unknown): ("text" | "image")[] | undefined {
	if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) return undefined;
	return [...new Set(value.filter((entry): entry is "text" | "image" => entry === "text" || entry === "image"))];
}

function reasoningEfforts(record: RecordValue): string[] | undefined {
	if (!("supported_reasoning_levels" in record)) return undefined;
	const value = record.supported_reasoning_levels;
	if (!Array.isArray(value)) return undefined;
	const values: string[] = [];
	for (const entry of value) {
		const effort = typeof entry === "string" ? entry : usableName(object(entry)?.effort);
		if (effort && !values.includes(effort)) values.push(effort);
	}
	return values;
}

function effortMap(advertised: readonly string[]): ThinkingLevelMap {
	const map: ThinkingLevelMap = { off: null, minimal: null, low: null, medium: null, high: null, xhigh: null, max: null };
	if (advertised.includes("none")) map.off = "none";
	for (const effort of efforts) {
		if (effort !== "off" && advertised.includes(effort)) map[effort] = effort;
	}
	return map;
}

export function resolveCodexModels(
	records: readonly unknown[],
	baseline: readonly Model<Api>[],
): { models: Model<"openai-codex-responses">[]; unsupportedEfforts: Map<string, string[]>; usedDefaultOutput: string[] } {
	const baselineById = new Map(baseline.filter((model) => model.provider === PROVIDER_ID).map((model) => [model.id, model]));
	const models: Model<"openai-codex-responses">[] = [];
	const unsupportedEfforts = new Map<string, string[]>();
	const usedDefaultOutput: string[] = [];
	const seen = new Set<string>();

	for (const value of records) {
		const record = object(value);
		const id = usableName(record?.slug);
		if (!record || !id || seen.has(id) || hidden(record)) continue;
		seen.add(id);

		const base = baselineById.get(id);
		const nativeContext = positiveSafeInteger(record.context_window) ?? positiveSafeInteger(record.max_context_window);
		const contextWindow = nativeContext ?? positiveSafeInteger(base?.contextWindow) ?? DEFAULT_CONTEXT_WINDOW;
		const nativeOutput = positiveSafeInteger(record.max_output_tokens) ?? positiveSafeInteger(record.max_completion_tokens);
		const baselineOutput = positiveSafeInteger(base?.maxTokens);
		const maxUnclamped = nativeOutput ?? baselineOutput ?? DEFAULT_MAX_TOKENS;
		const maxTokens = Math.min(maxUnclamped, contextWindow);

		const nativeInput = modalities(record.input_modalities);
		if (nativeInput && !nativeInput.includes("text")) continue;
		if (nativeOutput === undefined && baselineOutput === undefined) usedDefaultOutput.push(id);
		const input: ("text" | "image")[] = nativeInput ?? base?.input ?? ["text"];
		const nativeEfforts = reasoningEfforts(record);
		if (nativeEfforts && nativeEfforts.length > 0) {
			const unrecognized = nativeEfforts.filter((effort) => effort !== "none" && (effort === "off" || !efforts.includes(effort as Effort)));
			if (unrecognized.length > 0) unsupportedEfforts.set(id, unrecognized);
		}

		const candidate: Model<"openai-codex-responses"> = {
			id,
			name: usableName(record.display_name) ?? base?.name ?? id,
			api: "openai-codex-responses",
			provider: PROVIDER_ID,
			baseUrl: BASE_URL,
			reasoning: nativeEfforts ? nativeEfforts.some((effort) => effort !== "none" && effort !== "off" && efforts.includes(effort as Effort)) : (base?.reasoning ?? false),
			input: [...input],
			cost: base?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow,
			maxTokens,
		};
		if (nativeEfforts) candidate.thinkingLevelMap = effortMap(nativeEfforts);
		else if (base?.thinkingLevelMap) candidate.thinkingLevelMap = base.thinkingLevelMap;
		if (base?.headers) candidate.headers = base.headers;
		if (base?.compat) candidate.compat = base.compat;
		if (base?.inputLimits) candidate.inputLimits = base.inputLimits;
		if (base?.promptCache) candidate.promptCache = base.promptCache;
		models.push(candidate);
	}
	return { models, unsupportedEfforts, usedDefaultOutput };
}
