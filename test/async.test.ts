import { afterEach, expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import workspace from "../index.ts";

type ToolResult = { content: { type: string; text: string }[]; details?: { jobId?: string; exitCode?: number } };
type Tool = {
  execute: (id: string, params: { prompt: string; task: string }, signal: AbortSignal, onUpdate: undefined, ctx: unknown) => Promise<ToolResult>;
};
type Message = { customType: string; content: string; display?: boolean; details?: { jobId: string; state: string } };
type Options = { triggerTurn: boolean; deliverAs?: string };
type BoundaryResult = { entries?: ({ type: string } & Message)[] } | undefined;

const dirs: string[] = [];
const extensions: { shutdown: () => Promise<void> }[] = [];

afterEach(async () => {
  for (const ext of extensions.splice(0)) await ext.shutdown();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  delete process.env.PI_WORKSPACE_TEST_LOG;
});

function setup(options: { deliveryFails?: boolean; mode?: string } = {}) {
  const fakePi = join(import.meta.dir, "fake-pi.cjs");
  if (process.env.PI_EXECUTABLE !== fakePi) throw new Error(`Tests require PI_EXECUTABLE=${fakePi}; never spawn a real provider.`);
  const dir = mkdtempSync(join(tmpdir(), "pi-workspace-async-"));
  dirs.push(dir);
  const log = join(dir, "children.log");
  writeFileSync(log, "");
  process.env.PI_WORKSPACE_TEST_LOG = log;
  const prompt = join(dir, "test.md");
  writeFileSync(prompt, "---\nmodel: mock/test\n---\nWork: $@\n");
  const tools = new Map<string, Tool>();
  const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
  const events = new Map<string, (_event: unknown, ctx: unknown) => unknown>();
  const messages: { message: Message; options: Options }[] = [];
  const history: Message[] = [];
  const statuses: (string | undefined)[] = [];
  const notices: string[] = [];
  let customCalls = 0;
  const ui = {
    setStatus: (_key: string, value: string | undefined) => statuses.push(value),
    notify: (message: string) => notices.push(message),
    custom: async () => { customCalls++; },
  };
  const ctx = { cwd: dir, mode: options.mode ?? "tui", model: { provider: "mock", id: "test" }, thinkingLevel: "low", ui };
  const pi = {
    on: (name: string, handler: (_event: unknown, ctx: unknown) => unknown) => events.set(name, handler),
    getCommands: () => [{ source: "prompt", sourceInfo: { path: prompt } }],
    registerTool: (tool: Tool & { name: string }) => tools.set(tool.name, tool),
    registerProvider: () => {},
    registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) => commands.set(name, command.handler),
    appendEntry: () => { throw new Error("Status must use native messages, not non-context entries"); },
    sendMessage: (message: Message, opts: Options) => {
      if (message.customType === "workspace-subagent-status") {
        expect(opts.triggerTurn).toBe(false);
        history.push(structuredClone(message));
        return;
      }
      if (options.deliveryFails) throw new Error("delivery unavailable");
      messages.push({ message, options: opts });
    },
  } as unknown as ExtensionAPI;
  workspace(pi);
  const start = events.get("session_start");
  const stop = events.get("session_shutdown");
  if (!start || !stop) throw new Error("Missing session lifecycle handlers");
  const extension = { shutdown: async () => { await stop({}, ctx); } };
  extensions.push(extension);
  const invoke = (tool: string, task: string) => {
    const registered = tools.get(tool);
    if (!registered) throw new Error(`Tool ${tool} not registered`);
    return registered.execute("call", { prompt: "test", task }, new AbortController().signal, undefined, ctx);
  };
  const command = (args: string) => {
    const registered = commands.get("subagents");
    if (!registered) throw new Error("Missing /subagents command");
    return registered(args, ctx);
  };
  const beforeStart = () => {
    const result = events.get("before_agent_start")?.({}, ctx) as { message?: Message } | undefined;
    if (result?.message) history.push(structuredClone(result.message));
    return result;
  };
  const turn = (canContinue: boolean, outcome = "completed") => {
    const result = events.get("turn_end")?.({ outcome, context: { canContinue } }, ctx) as BoundaryResult;
    for (const entry of result?.entries ?? []) history.push(structuredClone(entry));
    return result;
  };
  return { start: () => start({}, ctx), shutdown: extension.shutdown, invoke, command, beforeStart, turn, history, events, messages, statuses, notices, log, get customCalls() { return customCalls; } };
}

async function until(predicate: () => boolean, timeout = 2000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for async subagent");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("run_async returns immediately, appends awareness and steers only the final result", async () => {
  const ext = setup();
  await ext.start();
  const receipt = await ext.invoke("run_async", "slow:one");
  expect(receipt.details?.jobId).toBeTruthy();
  expect(ext.messages).toHaveLength(0);
  expect(ext.statuses.at(-1)).toContain("subagents 1/2");
  ext.beforeStart();
  expect(ext.history[0].content).toMatch(/^Workspace status \(not user input\): subagents running=1 queued=0 \[.{8}: test\]\.$/);
  const prefix = structuredClone(ext.history);
  ext.turn(true);
  expect(ext.history).toHaveLength(2);
  expect(ext.history.slice(0, prefix.length)).toEqual(prefix);
  expect(ext.events.has("context")).toBe(false);
  await ext.command("");
  expect(ext.notices.at(-1)).toContain("running");
  await until(() => ext.messages.length === 1);
  expect(ext.messages[0].message.content).toContain("result slow:one");
  expect(ext.messages[0].message.details?.state).toBe("completed");
  expect(ext.messages[0].options).toEqual({ triggerTurn: true, deliverAs: "steer" });
  expect(ext.history.at(-1)?.content).toContain("no active subagents");
  expect(ext.history.slice(0, prefix.length)).toEqual(prefix);
  expect(ext.statuses.at(-1)).toBeUndefined();
  await ext.command(`show ${receipt.details?.jobId}`);
  expect(ext.notices.at(-1)).toContain("result slow:one");
  expect(readFileSync(ext.log, "utf8")).toContain("mode slow:one json");
});

test("terminal and failed boundaries do not append status or request extra work", async () => {
  const ext = setup();
  await ext.start();
  ext.beforeStart();
  expect(ext.history.at(-1)?.content).toContain("no active subagents");
  const prefix = structuredClone(ext.history);
  expect(ext.turn(false)).toBeUndefined();
  expect(ext.turn(true, "error")).toBeUndefined();
  expect(ext.history).toEqual(prefix);
  expect(ext.messages).toHaveLength(0);
  expect(ext.turn(true)).not.toHaveProperty("continue");
});

test("queue is shared with run and a queued job can be cancelled", async () => {
  const ext = setup();
  await ext.start();
  const first = await ext.invoke("run_async", "slow:one");
  const second = await ext.invoke("run_async", "slow:two");
  const queued = await ext.invoke("run_async", "fast:three");
  expect(ext.statuses.at(-1)).toContain("+1 queued");
  ext.beforeStart();
  expect(ext.history.at(-1)?.content).toContain("running=2 queued=1");
  for (const job of [first, second, queued]) expect(ext.history.at(-1)?.content).toContain(`${job.details?.jobId}: test`);
  const synchronous = ext.invoke("run", "fast:four");
  await until(() => readFileSync(ext.log, "utf8").includes("start slow:two"));
  expect(readFileSync(ext.log, "utf8")).not.toContain("start fast:");
  await ext.command(`cancel ${queued.details?.jobId}`);
  await until(() => ext.messages.some((m) => m.message.details?.jobId === queued.details?.jobId));
  expect(ext.messages.find((m) => m.message.details?.jobId === queued.details?.jobId)?.message.details?.state).toBe("cancelled");
  expect((await synchronous).content[0].text).toContain("result fast:four");
  expect(readFileSync(ext.log, "utf8")).not.toContain("start fast:three");
  await until(() => ext.messages.length === 3);
  ext.beforeStart();
  expect(ext.history.at(-1)?.content).toContain("no active subagents");
});

test("cancel running job and shutdown never deliver to a new session", async () => {
  const ext = setup();
  await ext.start();
  const cancel = await ext.invoke("run_async", "slow:cancel");
  await until(() => readFileSync(ext.log, "utf8").includes("start slow:cancel"));
  await ext.command(`cancel ${cancel.details?.jobId}`);
  await until(() => ext.messages.length === 1);
  expect(ext.messages[0].message.details?.state).toBe("cancelled");
  expect(ext.history.at(-1)?.content).toContain("no active subagents");
  expect(readFileSync(ext.log, "utf8")).toContain("cancel slow:cancel");
  await ext.invoke("run_async", "slow:shutdown");
  await until(() => readFileSync(ext.log, "utf8").includes("start slow:shutdown"));
  await ext.shutdown();
  await until(() => readFileSync(ext.log, "utf8").includes("cancel slow:shutdown"));
  expect(ext.messages).toHaveLength(1);
  expect(ext.statuses.at(-1)).toBeUndefined();
});

test("failures and delivery errors remain retrievable by job ID", async () => {
  const ext = setup({ deliveryFails: true });
  await ext.start();
  const receipt = await ext.invoke("run_async", "fail");
  await until(() => ext.notices.some((n) => n.includes("delivery failed")));
  expect(ext.messages).toHaveLength(0);
  await ext.command("");
  expect(ext.notices.at(-1)).toContain("delivery_failed");
  await ext.command(`show ${receipt.details?.jobId}`);
  expect(ext.notices.at(-1)).toContain("test failure");
});

test("live attachment opens without waiting for child exit or cancelling it", async () => {
  const ext = setup();
  await ext.start();
  const receipt = await ext.invoke("run_async", "slow:view");
  await until(() => readFileSync(ext.log, "utf8").includes("live slow:view"));
  expect(ext.messages).toHaveLength(0);
  await ext.command(`attach ${receipt.details?.jobId}`);
  expect(ext.customCalls).toBe(1);
  expect(readFileSync(ext.log, "utf8")).not.toContain("cancel slow:view");
  await ext.command(`attach ${receipt.details?.jobId}`);
  expect(ext.customCalls).toBe(2);
  await until(() => ext.messages.length === 1);
  expect(ext.messages[0].message.details?.state).toBe("completed");
  await ext.command(`attach ${receipt.details?.jobId}`);
  expect(ext.customCalls).toBe(3);
  await ext.command("attach missing");
  expect(ext.notices.at(-1)).toContain("Unknown subagent");
});

test("non-TUI attachment is rejected without changing a running job", async () => {
  const ext = setup({ mode: "rpc" });
  await ext.start();
  const receipt = await ext.invoke("run_async", "slow:rpc");
  await ext.command(`attach ${receipt.details?.jobId}`);
  expect(ext.customCalls).toBe(0);
  expect(ext.notices.at(-1)).toContain("interactive TUI");
  await until(() => ext.messages.length === 1);
  expect(ext.messages[0].message.details?.state).toBe("completed");
});

test("JSON provider and protocol errors fail even when the process exits zero", async () => {
  const ext = setup();
  await ext.start();
  for (const task of ["provider-error", "bad-json"]) {
    const result = await ext.invoke("run", task);
    expect(result.details?.exitCode).toBe(1);
    expect(result.content[0].text).toContain(task === "provider-error" ? "test provider error" : "Malformed JSONL");
  }
});
