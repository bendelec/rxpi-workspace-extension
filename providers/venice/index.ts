import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { BASE_URL, PROVIDER_ID, resolveVeniceModels } from "./metadata.ts";

const TIMEOUT_MS = 10_000;

export default function veniceDiscovery(pi: ExtensionAPI) {
	pi.registerProvider(PROVIDER_ID, {
		api: "openai-completions",
		refreshModels: async (context) => {
			if (!context.allowNetwork || context.signal.aborted) return [];
			const key = context.credential?.type === "oauth" ? context.credential.access : context.credential?.key;
			if (!key) throw new Error("Venice discovery: no API key configured");
			const response = await fetch(`${BASE_URL}/models`, {
				headers: { Authorization: `Bearer ${key}` },
				signal: AbortSignal.any([context.signal, AbortSignal.timeout(TIMEOUT_MS)]),
			});
			if (!response.ok) throw new Error(`Venice model discovery: HTTP ${response.status}`);
			const body: unknown = await response.json();
			if (typeof body !== "object" || body === null || !("data" in body) || !Array.isArray(body.data)) {
				throw new Error("Venice model discovery returned an invalid model list");
			}
			const models = resolveVeniceModels(body.data);
			if (models.length === 0) throw new Error("Venice model discovery returned no usable models");
			return models;
		},
	});
	pi.on("session_start", async (_event, ctx) => {
		if (process.env.PI_OFFLINE !== undefined) return;
		const result = await ctx.modelRegistry.refresh({ providers: [PROVIDER_ID], signal: AbortSignal.timeout(15_000) });
		const error = result.errors.get(PROVIDER_ID);
		if (error) ctx.ui.notify(`Venice discovery failed; retaining known models: ${error.message}`, "warning");
	});
	pi.registerCommand("venice-models", {
		description: "Inspect dynamic Venice models; /venice-models refresh forces discovery",
		handler: async (args, ctx) => {
			if (args.trim() && args.trim() !== "refresh") {
				ctx.ui.notify("Usage: /venice-models [refresh]", "warning");
				return;
			}
			if (args.trim() === "refresh") {
				const result = await ctx.modelRegistry.refresh({ providers: [PROVIDER_ID], force: true });
				const error = result.errors.get(PROVIDER_ID);
				if (error) ctx.ui.notify(`Venice discovery failed; retaining known models: ${error.message}`, "warning");
			}
			const models = ctx.modelRegistry.getAll().filter((model) => model.provider === PROVIDER_ID);
			const lines = models.map(
				(model) =>
					`${model.id}: context=${model.contextWindow}, output=${model.maxTokens}, reasoning=${model.reasoning}, input=${model.input.join("+")}`,
			);
			ctx.ui.notify(
				[
					`Venice: ${models.length} models (live /models discovery; models.json overrides have final precedence)`,
					...lines,
				].join("\n"),
				"info",
			);
		},
	});
}