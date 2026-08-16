import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { spawn } from "node:child_process";
import {
  readFileSync,
  statSync,
  existsSync,
  readlinkSync,
} from "node:fs";
import { dirname, join, resolve, basename, extname } from "node:path";
import { homedir } from "node:os";

// ── Types ──────────────────────────────────────────────────────────────

type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

interface PromptMeta {
  name: string; // e.g. "draft", "architecture"
  path: string; // absolute path to the .md file
  description?: string;
  argumentHint?: string;
  model?: string; // from frontmatter, e.g. "venice/glm-5.2"
  thinking?: ThinkingLevel; // optional frontmatter override
}

interface WorkspaceConfig {
  models?: Record<string, string>; // prompt name → model override
  maxParallel?: number;
}

// ── Constants ──────────────────────────────────────────────────────────

const EXT_DIR = dirname(new URL(import.meta.url).pathname);
const CONFIG_PATH = join(EXT_DIR, "config.json");
const DEFAULT_MAX_PARALLEL = 2;
const MAX_DEPTH = 2;
const THINKING_LEVELS = new Set<ThinkingLevel>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

// Provider → extension path mapping for child processes that use --no-extensions
const PROVIDER_EXTENSIONS: Record<string, string> = {
  lemonade: join(
    homedir(),
    ".pi/agent/git/github.com/lemonade-sdk/lemonade-pi-plugin/extensions/index.ts",
  ),
};

// ── Helpers ────────────────────────────────────────────────────────────

function loadConfig(): WorkspaceConfig {
  try {
    if (existsSync(CONFIG_PATH)) {
      return JSON.parse(readFileSync(CONFIG_PATH, "utf-8")) as WorkspaceConfig;
    }
  } catch {}
  return {};
}

/** Parse YAML frontmatter from a markdown file. Returns the parsed KV pairs
 *  and the body (everything after the closing `---`). */
function parseFrontmatter(
  content: string,
): { meta: Record<string, string>; body: string } {
  const match = content.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) return { meta: {}, body: content };

  const meta: Record<string, string> = {};
  for (const line of match[1].split("\n")) {
    const kv = line.match(/^(\w[\w-]*):\s*(.*)$/);
    if (kv) meta[kv[1]] = kv[2].trim();
  }
  return { meta, body: match[2] };
}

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

/**
 * Run children with the same pi variant as their parent.
 *
 * Candidate chain:
 *  1. PI_EXECUTABLE — set by some launchers (reflective-pi).
 *  2. argv[1] — the real entry script for node-based installs.
 *  3. /proc/self/exe — the real binary for bun-compiled builds, whose argv[1]
 *     is a virtual in-bundle path (e.g. "\/$bunfs\/root\/pi") that cannot be
 *     spawned; readlink resolves it to the actual executable.
 *  4. argv[0] — the invocation path, when it is a real file.
 *
 * Plain "pi" is only the last-resort fallback (resolved via PATH).
 */
function parentExecutable(): string {
  const candidates = [
    process.env.PI_EXECUTABLE,
    process.argv[1],
    "/proc/self/exe",
    process.argv[0],
  ];
  for (const candidate of candidates) {
    if (!candidate || candidate.includes("$bunfs")) continue;
    try {
      const resolved =
        candidate === "/proc/self/exe" ? readlinkSync(candidate) : candidate;
      if (exists(resolved)) return resolved;
    } catch {
      // unreadable or nonexistent — try the next candidate
    }
  }
  return process.env.PI_EXECUTABLE || process.argv[1] || "pi";
}

// ── Semaphore ──────────────────────────────────────────────────────────

class Semaphore {
  private running = 0;
  private queue: (() => void)[] = [];
  constructor(private max: number) {}

  async acquire(): Promise<void> {
    if (this.running < this.max) {
      this.running++;
      return;
    }
    return new Promise((resolve) => {
      this.queue.push(() => {
        this.running++;
        resolve();
      });
    });
  }

  release(): void {
    this.running--;
    const next = this.queue.shift();
    if (next) next();
  }
}

// ── Prompt Discovery ───────────────────────────────────────────────────

/** Discover available prompts from pi's registered commands.
 *  Filters to prompt-template commands, reads their files for metadata. */
function discoverPrompts(pi: ExtensionAPI): PromptMeta[] {
  const commands = pi.getCommands();
  const prompts: PromptMeta[] = [];

  for (const cmd of commands) {
    if (cmd.source !== "prompt") continue;
    const path = cmd.sourceInfo.path;
    if (!path || !exists(path)) continue;

    try {
      const content = readFileSync(path, "utf-8");
      const { meta } = parseFrontmatter(content);

      prompts.push({
        name: basename(path, extname(path)), // "draft" from "draft.md"
        path,
        description: meta.description,
        argumentHint: meta["argument-hint"],
        model: meta.model,
        thinking: meta.thinking as ThinkingLevel | undefined,
      });
    } catch {
      // skip unreadable files
    }
  }

  return prompts;
}

// ── Model Resolution ───────────────────────────────────────────────────

function parseThinkingLevel(value: string | undefined, path: string): ThinkingLevel | undefined {
  if (!value) return undefined;
  const level = value.toLowerCase() as ThinkingLevel;
  if (THINKING_LEVELS.has(level)) return level;
  throw new Error(`Invalid thinking level "${value}" in ${path}. Use: ${[...THINKING_LEVELS].join(", ")}.`);
}

function resolveModel(
  prompt: PromptMeta,
  config: WorkspaceConfig,
  parentModel: string | undefined,
): string {
  // 1. Prompt file frontmatter
  if (prompt.model) return prompt.model;

  // 2. config.json override
  if (config.models?.[prompt.name]) return config.models[prompt.name];

  // 3. Inherit from parent session
  if (parentModel) return parentModel;

  throw new Error(
    `No model configured for prompt "${prompt.name}" and no parent model to inherit. ` +
      `Add "model:" to the prompt frontmatter or set a default in config.json.`,
  );
}

// ── Provider Extension Resolution ──────────────────────────────────────

function getProviderExtension(model: string): string | undefined {
  const provider = model.split("/")[0];
  const ext = PROVIDER_EXTENSIONS[provider];
  if (ext && exists(ext)) return ext;
  return undefined;
}

// ── Subagent Execution (child pi process) ──────────────────────────────

function runSubagent(
  model: string,
  thinking: ThinkingLevel | undefined,
  promptBody: string,
  task: string,
  cwd: string,
  depth: number,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string; exitCode: number; killed: boolean }> {
  return new Promise((resolve) => {
    const args: string[] = [
      "--model",
      model,
      ...(thinking ? ["--thinking", thinking] : []),
      "--system-prompt",
      promptBody,
      "--no-extensions",
      "--print",
      task,
    ];

    // Inject provider extension if needed (must come before --no-extensions)
    const providerExt = getProviderExtension(model);
    if (providerExt) {
      const noExtIdx = args.indexOf("--no-extensions");
      args.splice(noExtIdx, 0, "--extension", providerExt);
    }

    const env = {
      ...process.env,
      PI_SUBAGENT_DEPTH: String(depth),
    };

    const child = spawn(parentExecutable(), args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let killed = false;

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    child.on("close", (code) => {
      resolve({
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        exitCode: code ?? (killed ? 130 : 1),
        killed,
      });
    });

    child.on("error", (err) => {
      resolve({
        stdout: "",
        stderr: `Failed to spawn subagent: ${err.message}`,
        exitCode: 1,
        killed: false,
      });
    });

    // Handle abort signal (user pressed Escape)
    if (signal) {
      const kill = () => {
        if (killed) return;
        killed = true;
        child.kill("SIGTERM");
        setTimeout(() => !child.killed && child.kill("SIGKILL"), 3000);
      };
      if (signal.aborted) kill();
      else signal.addEventListener("abort", kill, { once: true });
    }
  });
}

// ── Main Extension ─────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
  const depth = parseInt(process.env.PI_SUBAGENT_DEPTH ?? "0", 10);
  const config = loadConfig();
  const semaphore = new Semaphore(config.maxParallel ?? DEFAULT_MAX_PARALLEL);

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

  // ── Don't register run tool beyond max depth ───────────────────────
  if (depth >= MAX_DEPTH) return;

  // ── Build prompt list for tool description ─────────────────────────
  // Deferred to execute() since prompts may be discovered after extension load
  let promptCache: PromptMeta[] | null = null;
  const getPrompts = (): PromptMeta[] => {
    if (!promptCache) promptCache = discoverPrompts(pi);
    return promptCache;
  };

  // ── Register the run tool ──────────────────────────────────────────
  pi.registerTool({
    name: "run",
    label: "Run Subagent",
    description: `Dispatch a task to a subagent that runs a named prompt template from the workspace's .pi/prompts (project-local or inherited from the parent project-type folder). Each template binds its own model and instructions. Depth level: ${depth + 1}/${MAX_DEPTH}.`,
    promptSnippet: "Run a named prompt template from .pi/prompts as a subagent",
    promptGuidelines: [
      "Use run to delegate context-heavy work (scouting files, summarizing, drafting, reviewing) to subagents instead of doing it all in your own context.",
      "run prompt templates live in .pi/prompts — project-local plus inherited from the parent project-type folder. Check both before assuming what's available.",
      "Use the right model per task: a small fast model is cheaper and often better at routine work like summarization (big models overcomplicate); save strong models for architecture/design.",
      "run templates bind their own model; when creating a new template, pick a fitting model on your current provider, or ask the user.",
      "Keep each run task focused — one chapter, one module, one review pass; don't batch unrelated work.",
      "Call multiple independent runs in a SINGLE response so they execute in parallel — more work in the same time.",
    ],
    parameters: Type.Object({
      prompt: Type.String({
        description:
          "Name of the prompt template to run (e.g. scout, draft, qa) — available templates live in .pi/prompts in the project and its parents",
      }),
      task: Type.String({
        description:
          "The task description / argument to pass to the subagent prompt",
      }),
    }),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const prompts = getPrompts();
      const promptName = params.prompt.trim();
      const task = params.task.trim();

      // Resolve the prompt
      const prompt = prompts.find(
        (p) => p.name === promptName || p.name === `/${promptName}`,
      );

      if (!prompt) {
        const available = prompts.map((p) => p.name).join(", ");
        return {
          content: [
            {
              type: "text" as const,
              text: `Unknown prompt: "${promptName}". Available prompts: ${available || "(none discovered)"}`,
            },
          ],
          details: { error: "unknown_prompt" },
        };
      }

      // Resolve the model
      const parentModel = ctx.model
        ? `${ctx.model.provider}/${ctx.model.id}`
        : undefined;
      let model: string;
      try {
        model = resolveModel(prompt, config, parentModel);
      } catch (err: any) {
        return {
          content: [{ type: "text" as const, text: `Error: ${err.message}` }],
          details: { error: "no_model" },
        };
      }

      let thinking: ThinkingLevel | undefined;
      try {
        thinking = parseThinkingLevel(prompt.thinking, prompt.path) ?? (ctx.thinkingLevel as ThinkingLevel | undefined);
      } catch (err: any) {
        return {
          content: [{ type: "text" as const, text: `Error: ${err.message}` }],
          details: { error: "invalid_thinking" },
        };
      }

      // Read and process the prompt file
      const fileContent = readFileSync(prompt.path, "utf-8");
      const { body } = parseFrontmatter(fileContent);
      const promptBody = body.replace(/\$@/g, task);

      onUpdate?.({
        content: [
          {
            type: "text" as const,
            text: `Running "${prompt.name}" with model ${model} (thinking: ${thinking ?? "default"})...`,
          },
        ],
      });

      // Acquire concurrency slot
      await semaphore.acquire();

      try {
        const result = await runSubagent(
          model,
          thinking,
          promptBody,
          task,
          ctx.cwd,
          depth + 1,
          signal,
        );

        if (result.killed) {
          return {
            content: [
              {
                type: "text" as const,
                text:
                  `Subagent "${prompt.name}" was cancelled.\n\n` +
                  `Partial output:\n${result.stdout || "(none)"}`,
              },
            ],
            details: {
              prompt: prompt.name,
              model,
              thinking,
              exitCode: result.exitCode,
              killed: true,
            },
          };
        }

        if (result.exitCode !== 0) {
          return {
            content: [
              {
                type: "text" as const,
                text:
                  `Subagent "${prompt.name}" failed (exit ${result.exitCode}).\n\n` +
                  `STDERR:\n${result.stderr || "(none)"}\n\n` +
                  `STDOUT:\n${result.stdout || "(none)"}`,
              },
            ],
            details: {
              prompt: prompt.name,
              model,
              thinking,
              exitCode: result.exitCode,
            },
          };
        }

        return {
          content: [{ type: "text" as const, text: result.stdout }],
          details: {
            prompt: prompt.name,
            model,
            thinking,
            exitCode: 0,
          },
        };
      } finally {
        semaphore.release();
      }
    },
  });
}
