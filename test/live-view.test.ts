import { expect, test } from "bun:test";
import { KeybindingsManager, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";
import type { TUI } from "@earendil-works/pi-tui";
import type { KeybindingsManager as AppKeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import type { ActivityItem, ActivitySource, SubagentViewInfo } from "../activity-types.ts";
import { SubagentViewer } from "../live-view.ts";

class FakeSource implements ActivitySource {
  items: readonly ActivityItem[] = [];
  revision = 0;
  lastActivityAt: number | undefined = undefined;
  sessionId: string | undefined = "session";
  closed = false;
  listeners = new Set<() => void>();

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  update(items: readonly ActivityItem[]): void {
    this.items = items;
    this.revision++;
    this.lastActivityAt = Date.now();
    for (const listener of this.listeners) listener();
  }

  close(): void {
    this.closed = true;
    for (const listener of this.listeners) listener();
  }
}

function setup(rows = 12) {
  let renders = 0;
  let doneCalls = 0;
  const tui = {
    terminal: { rows, get columns() { return 40; } },
    requestRender: () => renders++,
  } as unknown as TUI;
  const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as Theme;
  const keybindings = new KeybindingsManager(TUI_KEYBINDINGS) as unknown as AppKeybindingsManager;
  const source = new FakeSource();
  const info: SubagentViewInfo = { id: "child-7", prompt: "Unicode 🧪 task", model: "mock/model", state: "running", startedAt: Date.now() - 5000 };
  const viewer = new SubagentViewer(tui, theme, keybindings, () => doneCalls++, source, info);
  return { viewer, source, info, keybindings, get renders() { return renders; }, get doneCalls() { return doneCalls; } };
}

function key(binding: Parameters<KeybindingsManager["getKeys"]>[0]): string {
  const keys = new KeybindingsManager(TUI_KEYBINDINGS).getKeys(binding);
  if (!keys[0]) throw new Error(`No default key for ${binding}`);
  const keyData: Record<string, string> = { up: "\x1b[A", down: "\x1b[B", pageUp: "\x1b[5~", pageDown: "\x1b[6~", home: "\x1b[H", end: "\x1b[F", escape: "\x1b", "ctrl+c": "\x03" };
  return keyData[keys[0]] ?? keys[0];
}

test("renders bounded narrow Unicode content and strips terminal control sequences", () => {
  const h = setup(8);
  h.source.update([{ id: 1, kind: "text", text: "界🙂e\u0301\x1b]52;c;danger\x1b\\ordinary\ttext\x1b]52;c;bell\x07 after-bell \x1b[2J\x07" }]);
  const lines = h.viewer.render(9);
  expect(lines.length).toBeLessThanOrEqual(8);
  expect(lines.every((line) => visibleWidth(line) <= 9)).toBe(true);
  const output = lines.join("");
  expect(output).toContain("🙂e\u0301");
  expect(output).toContain("ordinary  text");
  expect(output).toContain("after-bell");
  expect(output).not.toContain("danger");
  expect(output).not.toContain("\x1b[2J");
  h.source.update([{ id: 2, kind: "text", text: "safe\x1b]52;c;unterminated" }]);
  const unterminated = h.viewer.render(9).join("");
  expect(unterminated).toContain("safe");
  expect(unterminated).not.toContain("unterminated");
  const tiny = h.viewer.render(1);
  expect(tiny.every((line) => visibleWidth(line) <= 1)).toBe(true);
  h.viewer.dispose();
});

test("sparse activity fills the overlay so parent content cannot show through", () => {
  const h = setup(12);
  const lines = h.viewer.render(40);
  expect(lines).toHaveLength(12);
  expect(lines.slice(5).every((line) => line === " ".repeat(40))).toBe(true);
  h.viewer.dispose();
});

test("supports configured scrolling, suspends follow-tail, and resumes at the bottom", () => {
  const h = setup(7);
  h.source.update(Array.from({ length: 12 }, (_, index) => ({ id: index, kind: "text" as const, text: `line-${index}` })));
  const initial = h.viewer.render(40).join("\n");
  expect(initial).toContain("line-11");
  h.viewer.handleInput(key("tui.select.pageUp"));
  const scrolled = h.viewer.render(40).join("\n");
  expect(scrolled).not.toContain("line-11");
  h.source.update([...h.source.items, { id: 12, kind: "tool", text: "new tail" }]);
  expect(h.viewer.render(40).join("\n")).not.toContain("new tail");
  h.viewer.handleInput(key("tui.select.pageDown"));
  h.viewer.handleInput(key("tui.select.pageDown"));
  expect(h.viewer.render(40).join("\n")).toContain("new tail");
  h.viewer.handleInput(key("tui.select.up"));
  expect(h.viewer.render(40).join("\n")).not.toContain("new tail");
  h.viewer.handleInput(key("tui.select.down"));
  expect(h.viewer.render(40).join("\n")).toContain("new tail");
  h.viewer.handleInput(key("tui.altScreen.top"));
  expect(h.viewer.render(40).join("\n")).not.toContain("new tail");
  h.viewer.handleInput(key("tui.altScreen.bottom"));
  expect(h.viewer.render(40).join("\n")).toContain("new tail");
  h.source.update(Array.from({ length: 7 }, (_, index) => ({ id: index + 8, kind: "text" as const, text: `line-${index + 8}` })));
  const afterEviction = h.viewer.render(40).join("\n");
  expect(afterEviction).not.toContain("line-0");
  expect(afterEviction).toContain("line-14");
  h.viewer.dispose();
});

test("paused viewport stays anchored when activity is appended", () => {
  const h = setup(8);
  h.source.update(Array.from({ length: 10 }, (_, index) => ({ id: index, kind: "text" as const, text: `line-${index}` })));
  h.viewer.render(80);
  h.viewer.handleInput(key("tui.select.pageUp"));
  const before = h.viewer.render(80).slice(4);
  expect(before).toEqual(["text: line-2", "text: line-3", "text: line-4", "text: line-5"]);

  h.source.update([...h.source.items, { id: 10, kind: "text", text: "line-10" }]);
  expect(h.viewer.render(80).slice(4)).toEqual(before);
  h.viewer.dispose();
});

test("paused viewport keeps its anchor when bounded history evicts older items", () => {
  const h = setup(8);
  h.source.update(Array.from({ length: 10 }, (_, index) => ({ id: index, kind: "text" as const, text: `line-${index}` })));
  h.viewer.render(80);
  h.viewer.handleInput(key("tui.select.pageUp"));
  const before = h.viewer.render(80).slice(4);
  expect(before).toEqual(["text: line-2", "text: line-3", "text: line-4", "text: line-5"]);

  h.source.update(Array.from({ length: 9 }, (_, index) => ({ id: index + 2, kind: "text" as const, text: `line-${index + 2}` })));
  expect(h.viewer.render(80).slice(4)).toEqual(before);
  h.viewer.dispose();
});

test("live updates and authoritative rewrites invalidate cached item wrapping", () => {
  const h = setup();
  h.source.update([{ id: 4, kind: "thinking", text: "first version" }]);
  expect(h.viewer.render(40).join("\n")).toContain("first version");
  h.source.update([{ id: 4, kind: "thinking", text: "rewritten final version" }]);
  expect(h.viewer.render(40).join("\n")).toContain("rewritten final version");
  expect(h.viewer.render(40).join("\n")).not.toContain("first version");
  h.viewer.invalidate();
  expect(h.viewer.render(40).join("\n")).toContain("rewritten final version");
  h.viewer.dispose();
});

test("detach cleans up subscriptions and timers without closing the source", () => {
  const h = setup();
  expect(h.source.listeners.size).toBe(1);
  h.viewer.handleInput(key("tui.select.cancel"));
  expect(h.doneCalls).toBe(1);
  expect(h.source.listeners.size).toBe(0);
  expect(h.source.closed).toBe(false);
  h.source.update([{ id: 1, kind: "status", text: "still alive" }]);
  expect(h.renders).toBe(0);
  h.viewer.dispose();
  expect(h.doneCalls).toBe(1);
});

test("source closure finishes the viewer but does not own or abort the job", () => {
  const h = setup();
  h.source.close();
  expect(h.doneCalls).toBe(1);
  expect(h.source.closed).toBe(true);
  expect(h.source.listeners.size).toBe(0);
  expect(h.viewer.render(40)).toEqual([]);
});
