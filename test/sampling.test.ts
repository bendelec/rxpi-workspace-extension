import { afterEach, expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import workspace from "../index.ts";
import samplingChild from "../sampling-child.ts";
import { applySamplingPayload, TEMPLATE_SAMPLING_ENV } from "../sampling.ts";

const originalInjected = process.env[TEMPLATE_SAMPLING_ENV];

afterEach(() => {
  if (originalInjected === undefined) delete process.env[TEMPLATE_SAMPLING_ENV];
  else process.env[TEMPLATE_SAMPLING_ENV] = originalInjected;
});

type EventHandler = (event: { payload?: Record<string, unknown> }, ctx: unknown) => unknown;

function setup(options: { entries?: Record<string, unknown>[]; sessionId?: string } = {}) {
  const entries = options.entries ?? [];
  const events = new Map<string, EventHandler[]>();
  const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
  const notices: string[] = [];
  const providers: string[] = [];
  const ctx = {
    cwd: "/tmp",
    model: { provider: "mock", id: "test", api: "openai-completions" },
    modelRegistry: {
      find: (provider: string, id: string) =>
        provider === "mock" && id === "test" ? { provider, id, api: "openai-completions" } : undefined,
      refresh: async () => ({ errors: new Map() }),
    },
    sessionManager: { getSessionId: () => options.sessionId ?? "session-one", getEntries: () => entries },
    thinkingLevel: "low",
    ui: { notify: (text: string) => notices.push(text), setStatus: () => {} },
  };
  const pi = {
    on: (name: string, handler: EventHandler) => events.set(name, [...(events.get(name) ?? []), handler]),
    registerProvider: (providerOrName: { id: string } | string) =>
      providers.push(typeof providerOrName === "string" ? providerOrName : providerOrName.id),
    registerCommand: (name: string, value: { handler: (args: string, ctx: unknown) => Promise<void> }) => commands.set(name, value.handler),
    appendEntry: (customType: string, data: Record<string, unknown>) => entries.push({ type: "custom", customType, data }),
  } as unknown as ExtensionAPI;
  workspace(pi);
  const emit = async (name: string, event: { payload?: Record<string, unknown> } = {}) => {
    let value: unknown;
    for (const handler of events.get(name) ?? []) {
      const next = await handler(event, ctx);
      if (next !== undefined) value = next;
    }
    return value;
  };
  return { entries, notices, ctx, emit, providers, commands, command: (args: string) => commands.get("sampling")!(args, ctx) };
}

test("child helper applies template fields only to ordinary matching chat requests", () => {
  process.env[TEMPLATE_SAMPLING_ENV] = JSON.stringify({ temperature: 0.9, frequency_penalty: 0.5 });
  const hooks = new Map<string, EventHandler>();
  samplingChild({ on: (name: string, handler: EventHandler) => hooks.set(name, handler) } as unknown as ExtensionAPI);
  expect(process.env[TEMPLATE_SAMPLING_ENV]).toBeUndefined();
  expect([...hooks.keys()]).toEqual(["before_provider_request"]);
  const hook = hooks.get("before_provider_request")!;
  const event = { payload: { model: "test", messages: [], temperature: 0.3 } };
  expect(hook(event, { model: { id: "test", api: "openai-completions" } })).toEqual({ ...event.payload, temperature: 0.9, frequency_penalty: 0.5 });
  expect(hook(event, { model: { id: "other", api: "openai-completions" } })).toBeUndefined();
  expect(hook(event, { model: { id: "test", api: "openai-responses" } })).toBeUndefined();
  expect(applySamplingPayload(event.payload, { id: "test", api: "openai-completions" }, undefined)).toBeUndefined();
});

test("workspace registers only sampling; discovery and subagents live in core", () => {
  const h = setup();
  // Dynamic discovery (codex/qwen/venice) moved to the harness core (rxpi 0.94+).
  expect(h.providers).toEqual([]);
  expect(h.commands.has("codex-models")).toBe(false);
  expect(h.commands.has("qwen-models")).toBe(false);
  expect(h.commands.has("venice-models")).toBe(false);
  expect(h.commands.has("sampling")).toBe(true);
  // Subagent tools moved to core; the extension must not register them.
  expect(h.commands.has("subagents")).toBe(false);
});

test("interactive /sampling supports unsetting, reset, and rejects unsupported APIs or invalid ranges", async () => {
  const h = setup();
  await h.emit("session_start");
  await h.command("temperature 0.7");
  await h.command("top_k 40");
  await h.command("temperature default");
  expect(await h.emit("before_provider_request", { payload: { model: "test" } })).toEqual({ model: "test", top_k: 40 });
  const count = h.entries.length;
  await h.command("frequency_penalty 2.1");
  await h.command("top_k 1.5");
  expect(h.entries).toHaveLength(count);
  h.ctx.model.api = "openai-responses";
  await h.command("top_p 0.9");
  expect(h.entries).toHaveLength(count);
  expect(await h.emit("before_provider_request", { payload: { model: "test" } })).toBeUndefined();
  h.ctx.model.api = "openai-completions";
  await h.command("reset");
  expect(await h.emit("before_provider_request", { payload: { model: "test" } })).toBeUndefined();
});

test("existing /sampling entries restore on reload but not across sessions", async () => {
  const entries: Record<string, unknown>[] = [];
  const original = setup({ entries });
  await original.emit("session_start");
  await original.command("freq 0.5");
  await original.command("temp 1.1");
  const restored = setup({ entries });
  await restored.emit("session_start");
  expect((await restored.emit("before_provider_request", { payload: { model: "test", messages: [] } })))
    .toEqual({ model: "test", messages: [], temperature: 1.1, frequency_penalty: 0.5 });
  const fork = setup({ entries, sessionId: "fork" });
  await fork.emit("session_start");
  expect(await fork.emit("before_provider_request", { payload: { model: "test", messages: [] } })).toBeUndefined();
  expect(entries.at(-1)?.customType).toBe("model-sampling-settings");
});