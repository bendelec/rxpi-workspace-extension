import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { PROVIDER_ID } from "./metadata.ts";
import { createQwenDiscoveryProvider } from "./provider.ts";

export default function qwenDiscovery(pi: ExtensionAPI) {
  const base = builtinProviders().find((provider) => provider.id === PROVIDER_ID);
  if (!base) throw new Error("This rxpi build has no Qwen Token Plan provider");
  const discovery = createQwenDiscoveryProvider(base);
  pi.registerProvider(discovery.provider);
  pi.on("session_start", async (_event, ctx) => {
    if (process.env.PI_OFFLINE !== undefined) return;
    const result = await ctx.modelRegistry.refresh({ providers: [PROVIDER_ID], signal: AbortSignal.timeout(15_000) });
    const error = result.errors.get(PROVIDER_ID);
    if (error) ctx.ui.notify(`Qwen discovery failed; retaining known models: ${error.message}`, "warning");
  });
  pi.registerCommand("qwen-models", {
    description: "Inspect dynamic Qwen models and metadata sources; /qwen-models refresh forces discovery",
    handler: async (args, ctx) => {
      if (args.trim() && args.trim() !== "refresh") {
        ctx.ui.notify("Usage: /qwen-models [refresh]", "warning");
        return;
      }
      if (args.trim() === "refresh") {
        const result = await ctx.modelRegistry.refresh({ providers: [PROVIDER_ID], force: true });
        const error = result.errors.get(PROVIDER_ID);
        if (error) ctx.ui.notify(`Qwen discovery failed; retaining known models: ${error.message}`, "warning");
      }
      const state = discovery.inspect();
      const models = ctx.modelRegistry.getAll().filter((model) => model.provider === PROVIDER_ID);
      const lines = models.map((model) => {
        const source = state.sources.get(model.id);
        const labels = source ? `context=${source.contextWindow}, output=${source.maxTokens}, input=${source.input}, reasoning=${source.reasoning}` : "cached/built-in metadata; user overrides may apply";
        return `${model.id}: context=${model.contextWindow}, output=${model.maxTokens}; ${labels}`;
      });
      ctx.ui.notify([
        `Qwen Token Plan: ${models.length} models; checked ${state.checkedAt ? new Date(state.checkedAt).toISOString() : "not yet"}`,
        "models.json overrides have final precedence. OpenRouter-derived/default fields are provisional.",
        state.enrichmentWarning,
        ...lines,
      ].filter(Boolean).join("\n"), "info");
    },
  });
}
