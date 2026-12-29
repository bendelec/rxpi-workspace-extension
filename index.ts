import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { registerSessionSampling } from "./sampling.ts";

// Subagents (run/run_async), prompt-template binding, and /subagents moved
// into the harness core (rxpi 0.94+), as did dynamic model discovery for
// Qwen Token Plan, OpenAI Codex, and Venice. This extension keeps /sampling
// and parent-workspace resource inheritance.

function exists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

function parentPiDir(): string | undefined {
  const parent = dirname(resolve("."));
  const dir = join(parent, ".pi");
  try {
    return statSync(dir).isDirectory() ? dir : undefined;
  } catch {
    return undefined;
  }
}

function parentDir(parentPi: string, name: string) {
  return join(parentPi, name);
}

export default function (pi: ExtensionAPI) {
  registerSessionSampling(pi);

  // ── Parent workspace resource discovery ────────────────────────────
  const parentPi = parentPiDir();

  pi.on("resources_discover", async () => {
    if (!parentPi) return {};
    return {
      promptPaths: [parentDir(parentPi, "prompts")].filter(exists),
      skillPaths: [parentDir(parentPi, "skills")].filter(exists),
      extensionPaths: [parentDir(parentPi, "extensions")].filter(exists),
    };
  });

  // ── Parent SYSTEM.md fallback ──────────────────────────────────────
  pi.on("before_agent_start", (event) => {
    if (event.systemPromptOptions?.customPrompt) return; // child has its own
    if (!parentPi) return;
    const path = parentDir(parentPi, "SYSTEM.md");
    if (!exists(path)) return;
    return { systemPrompt: readFileSync(path, "utf-8") };
  });
}