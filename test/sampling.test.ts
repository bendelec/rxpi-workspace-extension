import { afterEach, expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import workspace from "../index.ts";
import samplingChild from "../sampling-child.ts";
import { applySamplingPayload, parseTemplateSampling, TEMPLATE_SAMPLING_ENV } from "../sampling.ts";

const fakePi = join(import.meta.dir, "fake-pi.cjs");
const dirs: string[] = [];
const originalInjected = process.env[TEMPLATE_SAMPLING_ENV];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (originalInjected === undefined) delete process.env[TEMPLATE_SAMPLING_ENV];
  else process.env[TEMPLATE_SAMPLING_ENV] = originalInjected;
  delete process.env.PI_WORKSPACE_TEST_LOG;
});

type ToolResult = { content: { type: string; text: string }[]; details?: { error?: string; jobId?: string } };
type Tool = { execute: (id: string, params: { prompt: string; task: string }, signal: AbortSignal, onUpdate: undefined, ctx: unknown) => Promise<ToolResult> };
type EventHandler = (event: { payload?: Record<string, unknown> }, ctx: unknown) => unknown;

function setup(options: {
  entries?: Record<string, unknown>[];
  sessionId?: string;
  modelApi?: string;
  resolveModelTier?: (tier: "high" | "mid" | "low") => { provider: string; id: string } | Promise<{ provider: string; id: string }>;
} = {}) {
  if (process.env.PI_EXECUTABLE !== fakePi) throw new Error(`Tests require PI_EXECUTABLE=${fakePi}; never spawn a real provider.`);
  const dir = mkdtempSync(join(tmpdir(), "pi-workspace-sampling-"));
  dirs.push(dir);
  const promptPath = join(dir, "draft.md");
  const log = join(dir, "children.log");
  writeFileSync(log, "");
  process.env.PI_WORKSPACE_TEST_LOG = log;
  const entries = options.entries ?? [];
  const events = new Map<string, EventHandler[]>();
  const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
  const tools = new Map<string, Tool>();
  const messages: { content: string; details: { state: string } }[] = [];
  const notices: string[] = [];
  const providers: string[] = [];
  const ctx = {
    cwd: dir,
    model: { provider: "mock", id: "test", api: "openai-completions" },
    modelRegistry: {
      find: (provider: string, id: string) =>
        provider === "mock" && id === "test" ? { provider, id, api: options.modelApi ?? "openai-completions" } : undefined,
      refresh: async () => ({ errors: new Map() }),
    },
    sessionManager: { getSessionId: () => options.sessionId ?? "session-one", getEntries: () => entries },
    thinkingLevel: "low",
    ...(options.resolveModelTier ? { resolveModelTier: options.resolveModelTier } : {}),
    ui: { notify: (text: string) => notices.push(text), setStatus: () => {} },
  };
  const pi = {
    on: (name: string, handler: EventHandler) => events.set(name, [...(events.get(name) ?? []), handler]),
    getCommands: () => [{ source: "prompt", sourceInfo: { path: promptPath } }],
    registerTool: (tool: Tool & { name: string }) => tools.set(tool.name, tool),
    registerProvider: (providerOrName: { id: string } | string) =>
      providers.push(typeof providerOrName === "string" ? providerOrName : providerOrName.id),
    registerCommand: (name: string, value: { handler: (args: string, ctx: unknown) => Promise<void> }) => commands.set(name, value.handler),
    appendEntry: (customType: string, data: Record<string, unknown>) => entries.push({ type: "custom", customType, data }),
    sendMessage: (message: { customType?: string; content: string; details: { state: string } }) => {
      if (message.customType !== "workspace-subagent-status") messages.push(message);
    },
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
  const invoke = (name: string, task: string) => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`Missing ${name}`);
    return tool.execute("call", { prompt: "draft", task }, new AbortController().signal, undefined, ctx);
  };
  return { promptPath, log, entries, messages, notices, ctx, emit, invoke, providers, commands, command: (args: string) => commands.get("sampling")!(args, ctx) };
}

async function until(predicate: () => boolean, timeout = 2000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for child");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("frontmatter validates fields, rejects invalid values, and leaves defaults untouched", () => {
  expect(parseTemplateSampling({}, "draft.md")).toBeUndefined();
  expect(parseTemplateSampling({ temperature: "0.9 # warm", top_p: "0.8", top_k: "40", frequency_penalty: "-2" }, "draft.md"))
    .toEqual({ temperature: 0.9, top_p: 0.8, top_k: 40, frequency_penalty: -2 });
  for (const [field, value] of [["temperature", "2.01"], ["top_p", "0"], ["top_k", "1.5"], ["frequency_penalty", "-2.01"], ["top_k", ""], ["top_p", "NaN"]]) {
    expect(() => parseTemplateSampling({ [field]: value }, "draft.md")).toThrow(`Invalid ${field}`);
  }
});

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

test("run and run_async pass per-template settings through the isolated child without leaking defaults", async () => {
  const h = setup();
  writeFileSync(h.promptPath, "---\nmodel: mock/test\nthinking: low # optional\ntemperature: 0.9\ntop_p: 0.85\n---\nDraft $@\n");
  await h.emit("session_start");
  await h.command("temperature 0.4");
  const sync = await h.invoke("run", "sync");
  expect(sync.content[0].text).toBe("result sync");
  expect(readFileSync(h.log, "utf8")).toMatch(/sampling sync \{"temperature":0\.9,"top_p":0\.85\} extensions=\[".*sampling-child\.ts"\] noExtensions=true/);
  const receipt = await h.invoke("run_async", "async");
  expect(receipt.details?.jobId).toBeTruthy();
  await until(() => h.messages.length === 1);
  expect(h.messages[0].details.state).toBe("completed");
  expect(readFileSync(h.log, "utf8")).toContain('sampling async {"temperature":0.9,"top_p":0.85}');

  writeFileSync(h.promptPath, "---\nmodel: mock/test\n---\nDraft $@\n");
  process.env[TEMPLATE_SAMPLING_ENV] = JSON.stringify({ top_k: 999 });
  await h.invoke("run", "default");
  const log = readFileSync(h.log, "utf8");
  expect(log).toContain("sampling default (none) extensions=[] noExtensions=true");
  expect(log).not.toContain('sampling default {"temperature":0.4}');
});

test("workspace registers all discovery providers, and a child loads only its selected provider", async () => {
  const h = setup();
  expect(h.providers).toEqual(["openai-codex", "qwen-token-plan", "venice"]);
  expect(h.commands.has("codex-models")).toBe(true);
  expect(h.commands.has("qwen-models")).toBe(true);
  expect(h.commands.has("venice-models")).toBe(true);
  for (const provider of h.providers) {
    const session = setup(); // Workspace caches template model bindings on first invocation.
    writeFileSync(session.promptPath, `---\nmodel: ${provider}/test\n---\nDraft $@\n`);
    expect((await session.invoke("run", provider)).content[0].text).toBe(`result ${provider}`);
    const childLine = readFileSync(session.log, "utf8").split("\n").find((line) => line.startsWith(`sampling ${provider} `));
    const extension = join(import.meta.dir, "..", "providers", provider, "index.ts");
    expect(childLine).toBe(`sampling ${provider} (none) extensions=${JSON.stringify([extension])} noExtensions=true`);
  }
});

test("tiers resolve synchronously and asynchronously for both run modes and keep canonical model IDs", async () => {
  const sync = setup({ resolveModelTier: (tier) => ({ provider: "tier-provider", id: `${tier}-sync` }) });
  writeFileSync(sync.promptPath, `---\ntier: high\n---\nDraft $@\n`);
  expect((await sync.invoke("run", "sync-tier")).content[0].text).toBe("result sync-tier");
  expect(readFileSync(sync.log, "utf8")).toContain("model sync-tier tier-provider/high-sync");

  const asynchronous = setup({ resolveModelTier: async (tier) => ({ provider: "tier-provider", id: `${tier}-async` }) });
  writeFileSync(asynchronous.promptPath, `---\ntier: low\n---\nDraft $@\n`);
  await asynchronous.emit("session_start");
  const receipt = await asynchronous.invoke("run_async", "async-tier");
  expect(receipt.details?.jobId).toBeTruthy();
  await until(() => asynchronous.messages.length === 1);
  expect(asynchronous.messages[0].details.state).toBe("completed");
  expect(asynchronous.messages[0].content).toContain("result async-tier");
  expect(readFileSync(asynchronous.log, "utf8")).toContain("model async-tier tier-provider/low-async");
});

test("explicit model bypasses invalid tier, while old runtimes fail only when a tier is used", async () => {
  const oldRuntime = setup();
  writeFileSync(oldRuntime.promptPath, `---\ntier: unknown\n---\nDraft $@\n`);
  const invalid = await oldRuntime.invoke("run", "invalid-tier");
  expect(invalid.details?.error).toBe("invalid_tier");
  expect(invalid.content[0].text).toContain("Use: high, mid, or low");
  expect(readFileSync(oldRuntime.log, "utf8")).toBe("");

  const emptyTier = setup();
  writeFileSync(emptyTier.promptPath, `---\ntier:\n---\nDraft $@\n`);
  expect((await emptyTier.invoke("run", "empty-tier")).details?.error).toBe("invalid_tier");
  expect(readFileSync(emptyTier.log, "utf8")).toBe("");

  const explicit = setup();
  writeFileSync(explicit.promptPath, `---\nmodel: mock/explicit\ntier: unknown\n---\nDraft $@\n`);
  expect((await explicit.invoke("run", "explicit-model")).content[0].text).toBe("result explicit-model");

  const noTierSupport = setup();
  writeFileSync(noTierSupport.promptPath, `---\ntier: mid\n---\nDraft $@\n`);
  const unsupported = await noTierSupport.invoke("run", "unsupported-tier");
  expect(unsupported.details?.error).toBe("invalid_tier");
  expect(unsupported.content[0].text).toContain("does not support model tier profiles");
  expect(readFileSync(noTierSupport.log, "utf8")).toBe("");

  const legacy = setup();
  writeFileSync(legacy.promptPath, `---\n---\nDraft $@\n`);
  expect((await legacy.invoke("run", "legacy-prompt")).content[0].text).toBe("result legacy-prompt");

  const unavailable = setup({ resolveModelTier: () => { throw new Error("No high profile is configured"); } });
  writeFileSync(unavailable.promptPath, `---\ntier: high\n---\nDraft $@\n`);
  const result = await unavailable.invoke("run_async", "missing-profile");
  expect(result.details?.error).toBe("invalid_tier");
  expect(result.content[0].text).toContain("No high profile is configured");
  expect(readFileSync(unavailable.log, "utf8")).toBe("");
});

test("invalid or unsupported frontmatter fails before spawning a child", async () => {
  const h = setup();
  await h.emit("session_start");
  writeFileSync(h.promptPath, "---\nmodel: mock/test\ntemperature: invalid\n---\nDraft $@\n");
  expect((await h.invoke("run", "bad")).details?.error).toBe("invalid_sampling");
  expect(readFileSync(h.log, "utf8")).toBe("");

  const otherApi = setup({ modelApi: "openai-responses" });
  await otherApi.emit("session_start");
  writeFileSync(otherApi.promptPath, "---\nmodel: mock/test\ntop_p: 0.7\n---\nDraft $@\n");
  expect((await otherApi.invoke("run_async", "unsupported")).content[0].text).toContain("openai-completions");
  expect(readFileSync(otherApi.log, "utf8")).toBe("");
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

test("existing /sampling entries restore on reload but not across sessions or into template children", async () => {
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
