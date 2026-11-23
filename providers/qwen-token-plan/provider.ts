import { hasApi, type Model, type Provider } from "@earendil-works/pi-ai";
import { BASE_URL, PROVIDER_ID, resolveDiscoveredModels } from "./metadata.ts";

type Resolution = ReturnType<typeof resolveDiscoveredModels>;

export interface DiscoveryOptions {
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  refreshMs?: number;
  timeoutMs?: number;
}

/** Alibaba controls availability; enrichment failure never removes its discovered IDs. */
export function createQwenDiscoveryProvider(base: Provider, options: DiscoveryOptions = {}) {
  if (base.id !== PROVIDER_ID) throw new Error("Expected the Qwen Token Plan provider");
  const fetcher = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const refreshMs = options.refreshMs ?? 15 * 60 * 1000;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const baseline = base.getModels();
  let models: readonly Model<"openai-completions">[] = baseline.filter((model) => hasApi(model, "openai-completions"));
  let checkedAt: number | undefined;
  let sources: Resolution["sources"] = new Map();
  let enrichmentWarning: string | undefined;

  const provider: Provider = {
    ...base,
    getModels: () => models,
    refreshModels: async (context) => {
      if (context.stored) {
        const stored = context.stored;
        const restored = stored.models.filter((model): model is Model<"openai-completions"> => model.provider === PROVIDER_ID && hasApi(model, "openai-completions"));
        if (!(await context.publish({ update: () => {
          models = restored;
          checkedAt = stored.checkedAt;
          sources = new Map();
        } }))) return;
      }
      if (!context.allowNetwork || context.signal.aborted) return;
      if (!context.force && checkedAt !== undefined && now() - checkedAt < refreshMs) return;
      const key = context.credential?.type === "oauth" ? context.credential.access : context.credential?.key;
      if (!key) return;
      const signal = AbortSignal.any([context.signal, AbortSignal.timeout(timeoutMs)]);
      const records: unknown[] = [];
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; ; page++) {
        if (page >= 100) throw new Error("Qwen model discovery exceeded 100 pages");
        const url = new URL(`${BASE_URL}/models`);
        if (cursor) url.searchParams.set("after", cursor);
        const response = await fetcher(url, { headers: { Authorization: `Bearer ${key}` }, signal });
        if (!response.ok) throw new Error(`Qwen model discovery: HTTP ${response.status}`);
        const body: unknown = await response.json();
        if (typeof body !== "object" || body === null || !("data" in body) || !Array.isArray(body.data)) {
          throw new Error("Qwen model discovery returned an invalid model list");
        }
        records.push(...body.data);
        if (!("has_more" in body) || body.has_more !== true) break;
        const last = "last_id" in body ? body.last_id : undefined;
        if (typeof last !== "string" || !last || seenCursors.has(last)) {
          throw new Error("Qwen model discovery returned an invalid/repeated pagination cursor");
        }
        seenCursors.add(last);
        cursor = last;
      }

      let routerRecords: readonly unknown[] = [];
      let warning: string | undefined;
      try {
        // Public metadata only: never forward the Alibaba key or conversation data.
        const response = await fetcher("https://openrouter.ai/api/v1/models", {
          signal: AbortSignal.any([context.signal, AbortSignal.timeout(timeoutMs)]),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const body: unknown = await response.json();
        if (typeof body !== "object" || body === null || !("data" in body) || !Array.isArray(body.data)) {
          throw new Error("invalid model list");
        }
        routerRecords = body.data;
      } catch (error) {
        if (context.signal.aborted) return;
        warning = `OpenRouter enrichment unavailable (${error instanceof Error ? error.message : "request failed"}); using known/default metadata.`;
      }
      const resolved = resolveDiscoveredModels(records, baseline, routerRecords);
      if (warning) {
        // Retain previously enriched intrinsic fields when the public source is down.
        for (const model of resolved.models) {
          const previous = models.find((entry) => entry.id === model.id);
          const fields = resolved.sources.get(model.id);
          if (!previous || !fields) continue;
          if (fields.contextWindow === "default") { model.contextWindow = previous.contextWindow; fields.contextWindow = "cache"; }
          if (fields.maxTokens === "default") { model.maxTokens = Math.min(previous.maxTokens, model.contextWindow); fields.maxTokens = "cache"; }
          if (fields.input === "default") { model.input = previous.input; fields.input = "cache"; }
          if (fields.reasoning === "default") { model.reasoning = previous.reasoning; fields.reasoning = "cache"; }
        }
      }
      const stamp = now();
      await context.publish({
        persist: { models: resolved.models, checkedAt: stamp },
        update: () => {
          models = resolved.models;
          sources = resolved.sources;
          checkedAt = stamp;
          enrichmentWarning = warning;
        },
      });
    },
  };

  return {
    provider,
    inspect: () => ({ checkedAt, enrichmentWarning, sources: new Map(sources) }),
  };
}
