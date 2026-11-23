import { expect, test } from "bun:test";
import { SubagentActivity } from "../activity.ts";

const send = (source: SubagentActivity, value: unknown) => source.pushChunk(new TextEncoder().encode(`${JSON.stringify(value)}\n`));
const assistant = (content: unknown[], stopReason = "stop", extra: Record<string, unknown> = {}) => ({ type: "message_end", message: { role: "assistant", content, stopReason, ...extra } });

test("incremental UTF-8 and LF JSONL preserve Unicode separators and split code points", () => {
  const source = new SubagentActivity();
  const encoded = new TextEncoder().encode('{"type":"session","id":"id  😀"}\n{"type":"agent_settled"}\n');
  source.pushChunk(encoded.slice(0, encoded.indexOf(0xf0) + 2));
  source.pushChunk(encoded.slice(encoded.indexOf(0xf0) + 2));
  expect(source.sessionId).toBe("id  😀");
  expect(source.items.some((item) => item.text === "Agent settled")).toBe(true);
});

test("streamed blocks are replaced by authoritative completion without duplicating contents", () => {
  const source = new SubagentActivity();
  send(source, { type: "message_start", message: { role: "assistant" } });
  send(source, { type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } });
  send(source, { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "partial" } });
  send(source, { type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "completed" } });
  send(source, assistant([{ type: "text", text: "authoritative" }], "stop"));
  expect(source.finalText).toBe("authoritative");
  expect(source.items.filter((item) => item.kind === "text")).toHaveLength(1);
  expect(source.items.find((item) => item.kind === "text")?.text).toBe("Assistant: authoritative");
});

test("tool lifecycle, partial output, retry, and compaction are summarized safely", () => {
  const source = new SubagentActivity();
  send(source, { type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "secret command" } });
  expect(source.items.at(-1)?.text).toBe("Running bash (secret command)");
  send(source, { type: "tool_execution_update", toolCallId: "t1", toolName: "bash", partialResult: { content: [{ type: "text", text: "partial" }] } });
  send(source, { type: "tool_execution_end", toolCallId: "t1", toolName: "bash", result: { content: [{ type: "text", text: "done" }] }, isError: false });
  send(source, { type: "auto_retry_start", attempt: 1, maxAttempts: 2, errorMessage: "temporary" });
  send(source, { type: "compaction_start", reason: "overflow" });
  expect(source.items.map((item) => item.text).join("\n")).toContain("Finished bash: done");
  expect(source.items.some((item) => item.text.includes("Compaction started"))).toBe(true);
});

test("bounded history retains the newest suffix, and oversized records resync after LF", () => {
  const source = new SubagentActivity();
  for (let index = 0; index < 700; index++) send(source, { type: "agent_settled" });
  source.addStatus(`start${"x".repeat(40_000)} newest-suffix`);
  const liveText = source.items.at(-1)?.text ?? "";
  expect(liveText).toContain("[truncated]");
  expect(liveText).toContain("newest-suffix");
  expect(liveText).not.toContain("start");
  expect(source.items.length).toBeLessThanOrEqual(512);
  expect(source.items.reduce((size, item) => size + item.text.length, 0)).toBeLessThanOrEqual(256 * 1024);
  expect(Math.max(...source.items.map((item) => item.text.length))).toBeLessThanOrEqual(32 * 1024);

  const oversized = new SubagentActivity();
  oversized.pushChunk(new Uint8Array(16 * 1024 * 1024 + 1).fill(65));
  oversized.pushChunk(new TextEncoder().encode('{"type":"agent_settled"}\n'));
  expect(oversized.items.some((item) => item.text === "Agent settled")).toBe(false);
  oversized.pushChunk(new TextEncoder().encode('\n{"type":"agent_settled"}\n'));
  expect(oversized.items.some((item) => item.text === "Agent settled")).toBe(true);
  expect(oversized.errorText).toContain("exceeded 16 MiB");
  oversized.end();
});

test("final output follows last finalized role and print-mode text/error semantics", () => {
  const source = new SubagentActivity();
  send(source, assistant([{ type: "text", text: " first " }, { type: "image", data: "hidden" }, { type: "text", text: "second\n" }]));
  expect(source.finalText).toBe("first \nsecond");
  send(source, { type: "message_end", message: { role: "user", content: "next" } });
  expect(source.finalText).toBe("");
  send(source, assistant([{ type: "text", text: "ignored" }], "error", { errorMessage: "provider failed" }));
  expect(source.finalText).toBe("");
  expect(source.errorText).toBe("provider failed");
  send(source, assistant([{ type: "text", text: "retry passed" }]));
  expect(source.finalText).toBe("retry passed");
  expect(source.errorText).toBeUndefined();
});

test("protocol diagnostics fail the source, remain sticky through valid output, and stderr diagnostics do not", () => {
  const source = new SubagentActivity();
  source.addDiagnostic("ordinary stderr");
  expect(source.errorText).toBeUndefined();
  source.pushChunk(new TextEncoder().encode('{bad json}\n{"type":"agent_settled"}\n'));
  expect(source.items.some((item) => item.kind === "diagnostic" && item.text.includes("Malformed JSONL"))).toBe(true);
  expect(source.items.some((item) => item.text === "Agent settled")).toBe(true);
  expect(source.errorText).toContain("Malformed JSONL");
  send(source, assistant([{ type: "text", text: "valid final" }]));
  expect(source.finalText).toBe("valid final");
  expect(source.errorText).toContain("Malformed JSONL");

  const incomplete = new SubagentActivity();
  incomplete.pushChunk(new TextEncoder().encode('{"type":"session"'));
  incomplete.end();
  expect(incomplete.errorText).toContain("Incomplete JSONL");

  const invalidUtf8 = new SubagentActivity();
  invalidUtf8.pushChunk(new Uint8Array([0xff]));
  expect(invalidUtf8.errorText).toContain("Invalid UTF-8");
});

test("tool updates recreate evicted rows and tool args are compact and useful", () => {
  const source = new SubagentActivity();
  send(source, { type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "/tmp/notes.txt", image: "A".repeat(20_000) } });
  expect(source.items.at(-1)?.text).toBe("Running read (/tmp/notes.txt)");
  for (let index = 0; index < 520; index++) send(source, { type: "agent_settled" });
  send(source, { type: "tool_execution_update", toolCallId: "t1", toolName: "read", partialResult: { content: [{ type: "text", text: "still working" }] } });
  expect(source.items.at(-1)?.text).toBe("read: still working");
  expect(source.items.at(-1)?.text.length).toBeLessThan(100);
});

test("subscriptions isolate listener failures, unsubscribe, and close", () => {
  const source = new SubagentActivity();
  let notified = 0;
  source.subscribe(() => { throw new Error("viewer failure"); });
  const unsubscribe = source.subscribe(() => notified++);
  send(source, { type: "agent_settled" });
  expect(notified).toBeGreaterThan(0);
  const before = notified;
  source.close();
  expect(notified).toBe(before + 1);
  unsubscribe();
  send(source, { type: "agent_settled" });
  expect(source.closed).toBe(true);
  expect(notified).toBe(before + 1);
  expect(source.subscribe(() => notified++)).toBeTypeOf("function");
});
