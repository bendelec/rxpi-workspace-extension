import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export type SamplingField = "temperature" | "top_p" | "top_k" | "frequency_penalty" | "presence_penalty" | "repetition_penalty";
export type SamplingSettings = Partial<Record<SamplingField, number>>;

export const TEMPLATE_SAMPLING_ENV = "PI_WORKSPACE_TEMPLATE_SAMPLING";
const ENTRY_TYPE = "model-sampling-settings";
const FIELDS: readonly SamplingField[] = ["temperature", "top_p", "top_k", "frequency_penalty", "presence_penalty", "repetition_penalty"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isValid(field: SamplingField, value: number): boolean {
  if (!Number.isFinite(value)) return false;
  if (field === "top_k") return Number.isSafeInteger(value) && value >= 0;
  if (field === "top_p") return value > 0 && value <= 1;
  if (field === "frequency_penalty") return value >= -2 && value <= 2;
  if (field === "presence_penalty") return value >= -2 && value <= 2;
  if (field === "repetition_penalty") return value > 0 && value <= 2;
  return value >= 0 && value <= 2;
}

function range(field: SamplingField): string {
  if (field === "top_k") return "an integer ≥ 0";
  if (field === "top_p") return "a number > 0 and ≤ 1";
  if (field === "frequency_penalty") return "a number from -2 to 2";
  if (field === "presence_penalty") return "a number from -2 to 2 (0 = neutral)";
  if (field === "repetition_penalty") return "a number > 0 and ≤ 2 (1 = neutral; above 1 penalizes repetition, below 1 encourages it)";
  return "a number from 0 to 2";
}

export function readSamplingSettings(value: unknown): SamplingSettings | undefined {
  if (!isRecord(value)) return undefined;
  const settings: SamplingSettings = {};
  for (const field of FIELDS) {
    if (value[field] === undefined) continue;
    if (typeof value[field] !== "number" || !isValid(field, value[field])) return undefined;
    settings[field] = value[field];
  }
  return settings;
}

/** Accept scalar numeric frontmatter; never silently ignore a misspelled or invalid value. */
export function parseTemplateSampling(meta: Record<string, string>, path: string): SamplingSettings | undefined {
  const settings: SamplingSettings = {};
  for (const field of FIELDS) {
    const raw = meta[field];
    if (raw === undefined) continue;
    const value = raw.replace(/\s+#.*$/, "").trim();
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value) || !isValid(field, Number(value))) {
      throw new Error(`Invalid ${field} "${raw}" in ${path}: expected ${range(field)}.`);
    }
    settings[field] = Number(value);
  }
  return FIELDS.some((field) => settings[field] !== undefined) ? settings : undefined;
}

/** Only the current model's ordinary OpenAI-compatible chat request is rewritten. */
export function applySamplingPayload(
  payload: unknown,
  model: { id: string; api: string } | undefined,
  settings: SamplingSettings | undefined,
): Record<string, unknown> | undefined {
  if (!settings || !model || model.api !== "openai-completions" || !isRecord(payload)) return undefined;
  if (payload.model !== model.id) return undefined;
  return { ...payload, ...settings };
}

/** Interactive /sampling controls. Keeps the former standalone extension's session-entry format. */
export function registerSessionSampling(pi: ExtensionAPI): void {
  let sessionId: string | undefined;
  let byModel = new Map<string, SamplingSettings>();

  pi.on("session_start", (_event, ctx) => {
    sessionId = ctx.sessionManager.getSessionId();
    byModel = new Map();
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type !== "custom" || entry.customType !== ENTRY_TYPE || !isRecord(entry.data)) continue;
      if (entry.data.sessionId !== sessionId || !isRecord(entry.data.models)) continue;
      const restored = new Map<string, SamplingSettings>();
      for (const [key, value] of Object.entries(entry.data.models)) {
        const settings = readSamplingSettings(value);
        if (settings && FIELDS.some((field) => settings[field] !== undefined)) restored.set(key, settings);
      }
      byModel = restored;
    }
  });

  pi.on("session_shutdown", () => {
    sessionId = undefined;
    byModel.clear();
  });

  pi.registerCommand("sampling", {
    description: "Show or change sampling settings for the current model in this session",
    handler: async (args, ctx) => {
      const model = ctx.model;
      if (!model || !sessionId || sessionId !== ctx.sessionManager.getSessionId()) {
        ctx.ui.notify("No active session model; select one with /model first.", "warning");
        return;
      }
      const key = `${model.provider}/${model.id}`;
      const words = args.trim().split(/\s+/).filter(Boolean);
      const current = byModel.get(key) ?? {};

      if (words.length === 0 || words[0] === "show") {
        const description = FIELDS.map((field) => `${field}=${current[field] ?? "default"}`).join(", ");
        ctx.ui.notify(`${key}: ${description}\nUnset fields retain model/provider defaults.`, "info");
        return;
      }
      if (words[0] === "reset" && words.length === 1) {
        byModel.delete(key);
      } else {
        const fieldName = words[0] === "temp" ? "temperature" : words[0] === "freq" ? "frequency_penalty" : words[0]?.replaceAll("-", "_");
        if (!FIELDS.includes(fieldName as SamplingField) || words.length !== 2) {
          ctx.ui.notify("Usage: /sampling [show | temperature N | top_p N | top_k N | frequency_penalty N | presence_penalty N | repetition_penalty N | reset]. Use 'default' instead of N to unset one field.", "warning");
          return;
        }
        if (model.api !== "openai-completions") {
          ctx.ui.notify(`${model.api} does not support /sampling in this extension. Only openai-completions requests are supported.`, "warning");
          return;
        }
        const field = fieldName as SamplingField;
        const next = { ...current };
        if (words[1] === "default") {
          delete next[field];
        } else {
          const value = Number(words[1]);
          if (!isValid(field, value)) {
            ctx.ui.notify(`${field}: expected ${range(field)}.`, "warning");
            return;
          }
          next[field] = value;
        }
        if (FIELDS.some((name) => next[name] !== undefined)) byModel.set(key, next);
        else byModel.delete(key);
      }

      pi.appendEntry(ENTRY_TYPE, { sessionId, models: Object.fromEntries(byModel) });
      const updated = byModel.get(key) ?? {};
      ctx.ui.notify(`${key}: ${FIELDS.map((field) => `${field}=${updated[field] ?? "default"}`).join(", ")}`, "info");
    },
  });

  pi.on("before_provider_request", (event, ctx) => {
    if (!sessionId || sessionId !== ctx.sessionManager.getSessionId()) return;
    const model = ctx.model;
    if (!model) return;
    return applySamplingPayload(event.payload, model, byModel.get(`${model.provider}/${model.id}`));
  });
}
