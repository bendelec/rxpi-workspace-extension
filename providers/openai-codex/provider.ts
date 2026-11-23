import { hasApi, type Model, type Provider } from "@earendil-works/pi-ai";
import { arch, platform, release } from "node:os";
import { BASE_URL, PROVIDER_ID, resolveCodexModels } from "./metadata.ts";

export const FALLBACK_CLIENT_VERSION = "0.170.0";
const VERSION_URL = "https://registry.npmjs.org/@openai/codex/latest";

export interface DiscoveryOptions {
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  refreshMs?: number;
  timeoutMs?: number;
  clientVersion?: string;
}

/** Preserve Codex auth/inference; consume only catalog metadata, never its instructions. */
export function createCodexDiscoveryProvider(base: Provider, options: DiscoveryOptions = {}) {
  if (base.id !== PROVIDER_ID) throw new Error("Expected the OpenAI Codex provider");
  const fetcher = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const refreshMs = options.refreshMs ?? 15 * 60 * 1000;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const baseline = base.getModels();
  let models: readonly Model<"openai-codex-responses">[] = baseline.filter((model) => hasApi(model, "openai-codex-responses"));
  let checkedAt: number | undefined;
  let clientVersion = options.clientVersion ?? FALLBACK_CLIENT_VERSION;
  let versionWarning: string | undefined;
  let unsupportedEfforts = new Map<string, string[]>();
  let usedDefaultOutput: string[] = [];

  const provider: Provider = {
    ...base,
    getModels: () => models,
    refreshModels: async (context) => {
      if (context.stored) {
        const stored = context.stored;
        const restored = stored.models.filter((model): model is Model<"openai-codex-responses"> => model.provider === PROVIDER_ID && hasApi(model, "openai-codex-responses"));
        if (restored.length && !(await context.publish({ update: () => {
          models = restored;
          checkedAt = stored.checkedAt;
        } }))) return;
      }
      if (!context.allowNetwork || context.signal.aborted) return;
      const age = checkedAt === undefined ? undefined : now() - checkedAt;
      if (!context.force && age !== undefined && age >= 0 && age < refreshMs) return;
      const credential = context.credential;
      if (!credential) return;
      const token = credential.type === "oauth" ? credential.access : credential.key;
      if (!token) throw new Error("Codex discovery needs an OAuth token; use /login openai-codex.");
      let accountId = credential.type === "oauth" && typeof credential.accountId === "string" ? credential.accountId : undefined;
      if (!accountId) {
        try {
          const payload: unknown = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
          if (typeof payload === "object" && payload !== null && "https://api.openai.com/auth" in payload) {
            const claim = payload["https://api.openai.com/auth"];
            if (typeof claim === "object" && claim !== null && "chatgpt_account_id" in claim && typeof claim.chatgpt_account_id === "string") {
              accountId = claim.chatgpt_account_id;
            }
          }
        } catch { /* The backend validates the token; this only extracts its routing claim. */ }
      }
      if (!accountId?.trim()) throw new Error("Codex discovery needs a valid OAuth account; use /login openai-codex.");

      let version = clientVersion;
      let warning: string | undefined;
      if (!options.clientVersion) {
        try {
          // Public package metadata ONLY. Never install/execute it or forward OAuth headers.
          const response = await fetcher(VERSION_URL, { signal: AbortSignal.any([context.signal, AbortSignal.timeout(timeoutMs)]) });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const body: unknown = await response.json();
          if (typeof body !== "object" || body === null || !("version" in body) || typeof body.version !== "string" || !/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(body.version)) {
            throw new Error("invalid version metadata");
          }
          version = body.version;
        } catch {
          if (context.signal.aborted) return;
          warning = `Codex catalog-version lookup unavailable; using ${version}.`;
        }
      }
      const url = new URL(`${BASE_URL}/codex/models`);
      // Catalog schema/visibility negotiation, NOT rxpi's version or inference feature claims.
      url.searchParams.set("client_version", version);
      const response = await fetcher(url, {
        method: "GET",
        redirect: "error",
        headers: {
          Authorization: `Bearer ${token}`,
          "chatgpt-account-id": accountId,
          originator: "pi",
          "User-Agent": `pi (${platform()} ${release()}; ${arch()})`,
          Accept: "application/json",
        },
        signal: AbortSignal.any([context.signal, AbortSignal.timeout(timeoutMs)]),
      });
      if (!response.ok) throw new Error(`Codex model discovery: HTTP ${response.status}`);
      const body: unknown = await response.json();
      if (typeof body !== "object" || body === null || !("models" in body) || !Array.isArray(body.models)) {
        throw new Error("Codex discovery returned an invalid catalog; retaining known models.");
      }
      const resolved = resolveCodexModels(body.models, baseline);
      if (!resolved.models.length) {
        throw new Error("Codex discovery returned no usable models (possibly client-version gating); retaining known models.");
      }
      const stamp = now();
      await context.publish({
        persist: { models: resolved.models, checkedAt: stamp },
        update: () => {
          models = resolved.models;
          checkedAt = stamp;
          clientVersion = version;
          versionWarning = warning;
          unsupportedEfforts = resolved.unsupportedEfforts;
          usedDefaultOutput = resolved.usedDefaultOutput;
        },
      });
    },
  };
  return {
    provider,
    inspect: () => ({ checkedAt, clientVersion, versionWarning, unsupportedEfforts: new Map(unsupportedEfforts), usedDefaultOutput: [...usedDefaultOutput] }),
  };
}
