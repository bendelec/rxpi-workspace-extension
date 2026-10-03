import { afterEach, expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import workspace from "../index.ts";

type ToolResult = { content: { type: string; text: string }[]; details?: { jobId?: string } };
type Tool = {
  execute: (
    id: string,
    params: { prompt: string; task: string },
    signal: AbortSignal,
    onUpdate: undefined,
    ctx: unknown,
  ) => Promise<ToolResult>;
};
type Message = { content: string; details: { jobId: string; state: string } };
type Options = { triggerTurn: boolean; deliverAs: string };

const dirs: string[] = [];
const extensions: { shutdown: () => Promise<void> }[] = [];

afterEach(async () => {
  for (const ext of extensions.splice(0)) await ext.shutdown();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  delete process.env.PI_WORKSPACE_TEST_LOG;
});

function setup(options: { deliveryFails?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pi-workspace-async-"));
  dirs.push(dir);
  const log = join(dir, "children.log");
  writeFileSync(log, "");
  process.env.PI_WORKSPACE_TEST_LOG = log;
  const prompt = join(dir, "test.md");
  writeFileSync(prompt, "---\nmodel: mock/test\n---\nWork: $@\n");

  const tools = new Map<string, Tool>();
  const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
  const events = new Map<string, (_event: unknown, ctx: unknown) => Promise<void>>();
  const messages: { message: Message; options: Options }[] = [];
  const statuses: (string | undefined)[] = [];
  const notices: string[] = [];
  const ui = {
    setStatus: (_key: string, value: string | undefined) => statuses.push(value),
    notify: (message: string) => notices.push(message),
  };
  const ctx = {
    cwd: dir,
    model: { provider: "mock", id: "test" },
    thinkingLevel: "low",
    ui,
  };
  const pi = {
    on: (name: string, handler: (_event: unknown, ctx: unknown) => Promise<void>) => events.set(name, handler),
    getCommands: () => [{ source: "prompt", sourceInfo: { path: prompt } }],
    registerTool: (tool: Tool & { name: string }) => tools.set(tool.name, tool),
    registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) => commands.set(name, command.handler),
    sendMessage: (message: Message, opts: Options) => {
      if (options.deliveryFails) throw new Error("delivery unavailable");
      messages.push({ message, options: opts });
    },
  } as unknown as ExtensionAPI;
  workspace(pi);
  const start = events.get("session_start");
  const stop = events.get("session_shutdown");
  if (!start || !stop) throw new Error("Missing session lifecycle handlers");
  const extension = { shutdown: () => stop({}, ctx) };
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
  return { start: () => start({}, ctx), shutdown: extension.shutdown, invoke, command, messages, statuses, notices, log };
}

async function until(predicate: () => boolean, timeout = 2000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for async subagent");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("run_async returns immediately and steers the completed result", async () => {
  const ext = setup();
  await ext.start();
  const receipt = await ext.invoke("run_async", "slow:one");
  expect(receipt.details?.jobId).toBeTruthy();
  expect(ext.messages).toHaveLength(0);
  expect(ext.statuses.at(-1)).toContain("subagents 1/2");
  await ext.command("");
  expect(ext.notices.at(-1)).toContain("running");
  await until(() => ext.messages.length === 1);
  expect(ext.messages[0].message.content).toContain("result slow:one");
  expect(ext.messages[0].message.details.state).toBe("completed");
  expect(ext.messages[0].options).toEqual({ triggerTurn: true, deliverAs: "steer" });
  expect(ext.statuses.at(-1)).toBeUndefined();
  await ext.command(`show ${receipt.details?.jobId}`);
  expect(ext.notices.at(-1)).toContain("result slow:one");
});

test("queue is shared with run and a queued job can be cancelled", async () => {
  const ext = setup();
  await ext.start();
  await ext.invoke("run_async", "slow:one");
  await ext.invoke("run_async", "slow:two");
  const queued = await ext.invoke("run_async", "fast:three");
  expect(ext.statuses.at(-1)).toContain("+1 queued");
  const synchronous = ext.invoke("run", "fast:four");
  await until(() => readFileSync(ext.log, "utf8").includes("start slow:two"));
  expect(readFileSync(ext.log, "utf8")).not.toContain("start fast:");
  await ext.command(`cancel ${queued.details?.jobId}`);
  await until(() => ext.messages.some((m) => m.message.details.jobId === queued.details?.jobId));
  expect(ext.messages.find((m) => m.message.details.jobId === queued.details?.jobId)?.message.details.state).toBe("cancelled");
  const syncResult = await synchronous;
  expect(syncResult.content[0].text).toContain("result fast:four");
  expect(readFileSync(ext.log, "utf8")).not.toContain("start fast:three");
});

test("cancel running job and shutdown never deliver to a new session", async () => {
  const ext = setup();
  await ext.start();
  const cancel = await ext.invoke("run_async", "slow:cancel");
  await until(() => readFileSync(ext.log, "utf8").includes("start slow:cancel"));
  await ext.command(`cancel ${cancel.details?.jobId}`);
  await until(() => ext.messages.length === 1);
  expect(ext.messages[0].message.details.state).toBe("cancelled");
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
