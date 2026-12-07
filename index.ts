import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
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
import { randomUUID } from "node:crypto";
import { parseTemplateSampling, registerSessionSampling, TEMPLATE_SAMPLING_ENV, type SamplingSettings } from "./sampling.ts";
import { SubagentActivity } from "./activity.ts";
import { SubagentViewer } from "./live-view.ts";
import codexDiscovery from "./providers/openai-codex/index.ts";
import qwenDiscovery from "./providers/qwen-token-plan/index.ts";
import veniceDiscovery from "./providers/venice/index.ts";

// ── Types ──────────────────────────────────────────────────────────────

type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
type ModelTier = "high" | "mid" | "low";

interface PromptMeta {
  name: string; // e.g. "draft", "architecture"
  path: string; // absolute path to the .md file
  description?: string;
  argumentHint?: string;
  model?: string; // from frontmatter, e.g. "venice/glm-5.2"
  tier?: string; // from frontmatter: high, mid, or low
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
  "openai-codex": join(EXT_DIR, "providers/openai-codex/index.ts"),
  "qwen-token-plan": join(EXT_DIR, "providers/qwen-token-plan/index.ts"),
  venice: join(EXT_DIR, "providers/venice/index.ts"),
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
 *     spawned; readlink resolves it to the actual executable. If the binary
 *     was relinked (unlink+replace) after this process started, readlink
 *     reports "<path> (deleted)" — the path itself then holds the new,
 *     spawnable binary, so the suffix is dropped and the path is used.
 *  4. argv[0] — the invocation path, when it is a real file.
 *
 * The last-resort fallback only returns a candidate that is a real, existing
 * file — never a $bunfs virtual path (spawning those fails with ENOENT).
 * Plain "pi" (resolved via PATH) is the final fallback.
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
      let resolved =
        candidate === "/proc/self/exe" ? readlinkSync(candidate) : candidate;
      if (resolved.endsWith(" (deleted)")) {
        resolved = resolved.slice(0, -10);
      }
      if (exists(resolved)) return resolved;
    } catch {
      // unreadable or nonexistent — try the next candidate
    }
  }
  const last = process.env.PI_EXECUTABLE || process.argv[1] || process.argv[0];
  if (last && !last.includes("$bunfs") && exists(last)) return last;
  return "pi";
}

/**
 * Resolve once at module load. A binary relink while this session runs breaks
 * lazy re-derivation: /proc/self/exe gains " (deleted)" and bun's execPath
 * falls back to the virtual $bunfs path. The captured value keeps pointing
 * at the real install path (which the relink refreshed), so spawns survive.
 */
const PARENT_EXECUTABLE = parentExecutable();

// ── Semaphore ──────────────────────────────────────────────────────────

class Semaphore {
  private running = 0;
  private queue: { grant: () => void; onAbort: () => void }[] = [];
  constructor(private max: number) {}

  async acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new Error("Cancelled while waiting for a subagent slot");
    if (this.running < this.max) {
      this.running++;
      return;
    }
    return new Promise((resolve, reject) => {
      const entry = {
        grant: () => {
          signal?.removeEventListener("abort", entry.onAbort);
          this.running++;
          resolve();
        },
        onAbort: () => {
          const index = this.queue.indexOf(entry);
          if (index < 0) return;
          this.queue.splice(index, 1);
          reject(new Error("Cancelled while waiting for a subagent slot"));
        },
      };
      this.queue.push(entry);
      signal?.addEventListener("abort", entry.onAbort, { once: true });
      if (signal?.aborted) entry.onAbort();
    });
  }

  release(): void {
    this.running--;
    const next = this.queue.shift();
    next?.grant();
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
        tier: meta.tier,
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
  const level = value.replace(/\s+#.*$/, "").trim().toLowerCase() as ThinkingLevel;
  if (THINKING_LEVELS.has(level)) return level;
  throw new Error(`Invalid thinking level "${value}" in ${path}. Use: ${[...THINKING_LEVELS].join(", ")}.`);
}

function parseModelTier(value: string | undefined, path: string): ModelTier | undefined {
  if (value === undefined) return undefined;
  const tier = value.replace(/\s+#.*$/, "").trim().toLowerCase();
  if (tier === "high" || tier === "mid" || tier === "low") return tier;
  throw new Error(`Invalid model tier "${value}" in ${path}. Use: high, mid, or low.`);
}

async function resolveModel(
  prompt: PromptMeta,
  config: WorkspaceConfig,
  parentModel: string | undefined,
  ctx: ExtensionContext,
): Promise<string> {
  // Explicit model frontmatter overrides all other bindings, including tier.
  if (prompt.model) return prompt.model;

  // A tier is intentionally resolved before config and parent-model fallbacks.
  const tier = parseModelTier(prompt.tier, prompt.path);
  if (tier) {
    const resolver = (ctx as unknown as {
      resolveModelTier?: (value: ModelTier) => { provider: string; id: string } | Promise<{ provider: string; id: string }>;
    }).resolveModelTier;
    if (typeof resolver !== "function") {
      throw new Error("This Pi runtime does not support model tier profiles. Update Pi to a version with ExtensionContext.resolveModelTier().");
    }
    const model = await resolver.call(ctx, tier);
    if (!model || typeof model.provider !== "string" || !model.provider || typeof model.id !== "string" || !model.id) {
      throw new Error(`Could not resolve the ${tier} model tier to a provider and model ID.`);
    }
    return `${model.provider}/${model.id}`;
  }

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
  sampling: SamplingSettings | undefined,
  promptBody: string,
  task: string,
  cwd: string,
  depth: number,
  signal?: AbortSignal,
  activity = new SubagentActivity(),
): Promise<{ stdout: string; stderr: string; exitCode: number; killed: boolean }> {
  return new Promise((resolve) => {
    const args: string[] = [
      "--model",
      model,
      ...(thinking ? ["--thinking", thinking] : []),
      "--system-prompt",
      promptBody,
      "--no-extensions",
      "--mode",
      "json",
      task,
    ];

    // Inject provider extension if needed (must come before --no-extensions)
    const providerExt = getProviderExtension(model);
    if (providerExt) {
      const noExtIdx = args.indexOf("--no-extensions");
      args.splice(noExtIdx, 0, "--extension", providerExt);
    }

    if (sampling) {
      const noExtIdx = args.indexOf("--no-extensions");
      args.splice(noExtIdx, 0, "--extension", join(EXT_DIR, "sampling-child.ts"));
    }

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PI_SUBAGENT_DEPTH: String(depth),
    };
    // A child that delegates again must not inherit its parent's prompt settings.
    delete env[TEMPLATE_SAMPLING_ENV];
    if (sampling) env[TEMPLATE_SAMPLING_ENV] = JSON.stringify(sampling);

    const child = spawn(PARENT_EXECUTABLE, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });

    let stderr = "";
    let killed = false;
    let closed = false;
    let spawnError: string | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    child.stdout.on("data", (chunk: Buffer) => activity.pushChunk(chunk));

    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stderr += text;
      activity.addDiagnostic(text);
    });

    const killProcess = (sig: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        if (process.platform === "win32") child.kill(sig);
        else process.kill(-child.pid, sig);
      } catch {
        // Process already exited.
      }
    };
    const abort = () => {
      if (killed || closed) return;
      killed = true;
      killProcess("SIGTERM");
      killTimer = setTimeout(() => {
        if (!closed) killProcess("SIGKILL");
      }, 3000);
      killTimer.unref();
    };

    child.on("error", (err) => {
      spawnError = `Failed to spawn subagent: ${err.message}`;
    });
    child.on("close", (code) => {
      closed = true;
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener("abort", abort);
      activity.end();
      const streamError = activity.errorText;
      const exitCode = code ?? (killed ? 130 : 1);
      resolve({
        stdout: activity.finalText.trim(),
        stderr: [spawnError ?? stderr.trim(), streamError].filter(Boolean).join("\n"),
        exitCode: exitCode === 0 && streamError ? 1 : exitCode,
        killed,
      });
    });

    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  });
}

// ── Main Extension ─────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
  codexDiscovery(pi);
  qwenDiscovery(pi);
  veniceDiscovery(pi);
  registerSessionSampling(pi);
  const depth = parseInt(process.env.PI_SUBAGENT_DEPTH ?? "0", 10);
  const config = loadConfig();
  const maxParallel =
    typeof config.maxParallel === "number" && Number.isSafeInteger(config.maxParallel) && config.maxParallel > 0
      ? config.maxParallel
      : DEFAULT_MAX_PARALLEL;
  const semaphore = new Semaphore(maxParallel);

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

  const parameters = Type.Object({
    prompt: Type.String({
      description:
        "Name of the prompt template to run (e.g. scout, draft, qa) — available templates live in .pi/prompts in the project and its parents",
    }),
    task: Type.String({
      description: "The task description / argument to pass to the subagent prompt",
    }),
  });

  type PreparedTask = {
    prompt: PromptMeta;
    model: string;
    thinking: ThinkingLevel | undefined;
    sampling: SamplingSettings | undefined;
    promptBody: string;
    task: string;
  };
  const prepareTask = async (
    promptName: string,
    task: string,
    ctx: ExtensionContext,
  ): Promise<{ ok: true; prepared: PreparedTask } | { ok: false; error: string; code: string }> => {
    const prompts = getPrompts();
    const name = promptName.trim();
    const argument = task.trim();
    const prompt = prompts.find((p) => p.name === name || p.name === `/${name}`);
    if (!prompt) {
      return {
        ok: false,
        error: `Unknown prompt: "${name}". Available prompts: ${prompts.map((p) => p.name).join(", ") || "(none discovered)"}`,
        code: "unknown_prompt",
      };
    }

    const parentModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
    let model: string;
    try {
      model = await resolveModel(prompt, config, parentModel, ctx);
    } catch (err) {
      return { ok: false, error: `Error: ${err instanceof Error ? err.message : String(err)}`, code: prompt.tier !== undefined && !prompt.model ? "invalid_tier" : "no_model" };
    }
    let thinking: ThinkingLevel | undefined;
    try {
      thinking = parseThinkingLevel(prompt.thinking, prompt.path) ?? (ctx.thinkingLevel as ThinkingLevel | undefined);
    } catch (err) {
      return { ok: false, error: `Error: ${err instanceof Error ? err.message : String(err)}`, code: "invalid_thinking" };
    }
    const { meta, body } = parseFrontmatter(readFileSync(prompt.path, "utf-8"));
    let sampling: SamplingSettings | undefined;
    try {
      sampling = parseTemplateSampling(meta, prompt.path);
      if (sampling) {
        const slash = model.indexOf("/");
        const selected = slash > 0 ? ctx.modelRegistry.find(model.slice(0, slash), model.slice(slash + 1)) : undefined;
        if (!selected) throw new Error(`Cannot resolve model ${model} to validate prompt sampling settings.`);
        if (selected.api !== "openai-completions") {
          throw new Error(`Prompt sampling requires an openai-completions model; ${model} uses ${selected.api}.`);
        }
      }
    } catch (err) {
      return { ok: false, error: `Error: ${err instanceof Error ? err.message : String(err)}`, code: "invalid_sampling" };
    }
    return {
      ok: true,
      prepared: { prompt, model, thinking, sampling, promptBody: body.replace(/\$@/g, argument), task: argument },
    };
  };

  type JobState = "queued" | "running" | "cancelling" | "completed" | "failed" | "cancelled" | "delivery_failed";
  type Job = {
    id: string;
    prompt: string;
    model: string;
    state: JobState;
    controller: AbortController;
    activity: SubagentActivity;
    startedAt: number;
    result?: string;
  };
  const jobs = new Map<string, Job>();
  let sessionActive = false;
  let sessionUI: ExtensionUIContext | undefined;
  const updateStatus = () => {
    if (!sessionActive || !sessionUI) return;
    const active = [...jobs.values()].filter((j) => j.state === "running" || j.state === "cancelling").length;
    const queued = [...jobs.values()].filter((j) => j.state === "queued").length;
    sessionUI.setStatus("workspace-subagents", active + queued ? `subagents ${active}/${maxParallel}${queued ? ` +${queued} queued` : ""}` : undefined);
  };

  pi.on("session_start", async (_event, ctx) => {
    sessionActive = true;
    sessionUI = ctx.ui;
    updateStatus();
  });
  pi.on("session_shutdown", async () => {
    sessionActive = false;
    sessionUI?.setStatus("workspace-subagents", undefined);
    sessionUI = undefined;
    for (const job of jobs.values()) {
      job.activity.close();
      job.controller.abort();
    }
    jobs.clear();
  });

  const parentStatus = () => {
    const activeJobs = [...jobs.values()].filter(
      (job) => job.state === "queued" || job.state === "running" || job.state === "cancelling",
    );
    const running = activeJobs.filter((job) => job.state !== "queued").length;
    const queued = activeJobs.filter((job) => job.state === "queued").length;
    return {
      customType: "workspace-subagent-status",
      content: activeJobs.length
        ? `Workspace status (not user input): subagents running=${running} queued=${queued} [${activeJobs.map((job) => `${job.id}: ${job.prompt}`).join(", ")}].`
        : "Workspace status (not user input): no active subagents.",
      display: false,
    };
  };

  // Native messages are persisted and only appended, never rewritten per request.
  pi.on("before_agent_start", () => ({ message: parentStatus() }));
  pi.on("turn_end", (event) => {
    // Keep terminal assistants last: print mode reads its final response there.
    if (event.outcome !== "completed" || !event.context.canContinue) return;
    return { entries: [{ type: "custom_message", ...parentStatus() }] };
  });

  pi.registerCommand("subagents", {
    description: "List async subagents, attach live view, show results, or cancel: /subagents [attach|show|cancel] <id>",
    handler: async (args, ctx) => {
      const command = args.trim();
      if (command.startsWith("attach ")) {
        const id = command.slice("attach ".length).trim();
        const job = jobs.get(id);
        if (!job) {
          ctx.ui.notify(`Unknown subagent job: ${id}`, "warning");
        } else if (ctx.mode !== "tui") {
          ctx.ui.notify("Live attachment requires the interactive TUI.", "warning");
        } else {
          await ctx.ui.custom<void>(
            (tui, theme, keybindings, done) =>
              new SubagentViewer(tui, theme, keybindings, () => done(), job.activity, job),
            { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", anchor: "top-center" } },
          );
        }
      } else if (command.startsWith("show ")) {
        const id = command.slice("show ".length).trim();
        const job = jobs.get(id);
        ctx.ui.notify(job?.result ?? `No result available for subagent ${id}`, job?.result ? "info" : "warning");
      } else if (command.startsWith("cancel ")) {
        const id = command.slice("cancel ".length).trim();
        const job = jobs.get(id);
        if (!job) {
          ctx.ui.notify(`Unknown subagent job: ${id}`, "warning");
        } else if (job.state === "queued" || job.state === "running") {
          job.state = "cancelling";
          job.activity.addStatus("Cancellation requested");
          job.controller.abort();
          updateStatus();
          ctx.ui.notify(`Cancellation requested for subagent ${id}`, "info");
        } else {
          ctx.ui.notify(`Subagent ${id} is already ${job.state}`, "info");
        }
      } else if (command) {
        ctx.ui.notify("Usage: /subagents [attach <id> | show <id> | cancel <id>]", "warning");
      } else {
        ctx.ui.notify(
          jobs.size
            ? [...jobs.values()].map((j) => `${j.id}  ${j.state}  ${j.prompt} (${j.model})`).join("\n")
            : "No async subagents in this session",
          "info",
        );
      }
    },
  });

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
      "Call multiple independent synchronous runs in a SINGLE response so they execute in parallel. Use run_async for longer independent work while you continue in the main session.",
    ],
    parameters,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const taskResult = await prepareTask(params.prompt, params.task, ctx);
      if (!taskResult.ok) {
        return { content: [{ type: "text" as const, text: taskResult.error }], details: { error: taskResult.code } };
      }
      const { prompt, model, thinking, sampling, promptBody, task } = taskResult.prepared;
      onUpdate?.({
        content: [
          {
            type: "text" as const,
            text: `Running "${prompt.name}" with model ${model} (thinking: ${thinking ?? "default"})...`,
          },
        ],
        details: { prompt: prompt.name, model, thinking },
      });

      try {
        await semaphore.acquire(signal);
      } catch {
        return {
          content: [{ type: "text" as const, text: `Subagent "${prompt.name}" was cancelled while queued.` }],
          details: { prompt: prompt.name, model, thinking, killed: true },
        };
      }

      try {
        const result = await runSubagent(
          model,
          thinking,
          sampling,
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

  pi.registerTool({
    name: "run_async",
    label: "Start Async Subagent",
    description: `Start a named workspace prompt template in a background subagent and immediately return a job ID. Its result is delivered automatically at the next safe turn, or starts a turn if idle. Share the ${maxParallel} subagent slots with run; use run when the result is needed before continuing. Depth level: ${depth + 1}/${MAX_DEPTH}.`,
    promptSnippet: "Start independent long-running subagent work without blocking the main session",
    promptGuidelines: [
      "Use run_async for independent, bounded tasks while you continue other work. Results arrive automatically; do not poll or redo the same task.",
      "Give concurrent subagents separate file scopes to avoid conflicting edits. Use synchronous run when you need the answer to proceed.",
    ],
    parameters,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const taskResult = await prepareTask(params.prompt, params.task, ctx);
      if (!taskResult.ok) {
        return { content: [{ type: "text" as const, text: taskResult.error }], details: { error: taskResult.code } };
      }
      const prepared = taskResult.prepared;
      let id = randomUUID().slice(0, 8);
      while (jobs.has(id)) id = randomUUID().slice(0, 8);
      const job: Job = {
        id,
        prompt: prepared.prompt.name,
        model: prepared.model,
        state: "queued",
        controller: new AbortController(),
        activity: new SubagentActivity(),
        startedAt: Date.now(),
      };
      job.activity.addStatus("Queued");
      jobs.set(job.id, job);
      updateStatus();

      void (async () => {
        let acquired = false;
        let resultText: string;
        try {
          await semaphore.acquire(job.controller.signal);
          acquired = true;
          job.state = "running";
          job.startedAt = Date.now();
          job.activity.addStatus("Running");
          updateStatus();
          const result = await runSubagent(
            prepared.model,
            prepared.thinking,
            prepared.sampling,
            prepared.promptBody,
            prepared.task,
            ctx.cwd,
            depth + 1,
            job.controller.signal,
            job.activity,
          );
          if (job.controller.signal.aborted || result.killed) {
            job.state = "cancelled";
            resultText = `Async subagent ${job.id} ("${job.prompt}") was cancelled.\n\nPartial output:\n${result.stdout || "(none)"}`;
          } else if (result.exitCode !== 0) {
            job.state = "failed";
            resultText = `Async subagent ${job.id} ("${job.prompt}") failed (exit ${result.exitCode}).\n\nSTDERR:\n${result.stderr || "(none)"}\n\nSTDOUT:\n${result.stdout || "(none)"}`;
          } else {
            job.state = "completed";
            resultText = `Async subagent ${job.id} ("${job.prompt}") completed.\n\n${result.stdout || "(no output)"}`;
          }
        } catch (err) {
          job.state = job.controller.signal.aborted ? "cancelled" : "failed";
          resultText = `Async subagent ${job.id} ("${job.prompt}") ${job.state}: ${err instanceof Error ? err.message : String(err)}`;
        } finally {
          if (acquired) semaphore.release();
        }

        if (!sessionActive) return;
        job.result = resultText;
        job.activity.addStatus(`Job ${job.state}`);
        updateStatus();
        try {
          // Idle completion bypasses before_agent_start; append status before waking it.
          // While streaming, Pi defers this until the tool batch has finished.
          pi.sendMessage(parentStatus(), { triggerTurn: false });
          pi.sendMessage(
            {
              customType: "workspace-subagent-result",
              content: resultText,
              display: true,
              details: { jobId: job.id, prompt: job.prompt, model: job.model, state: job.state },
            },
            { triggerTurn: true, deliverAs: "steer" },
          );
        } catch (err) {
          job.state = "delivery_failed";
          job.activity.addStatus("Result delivery failed");
          sessionUI?.notify(
            `Subagent ${job.id} finished, but result delivery failed: ${err instanceof Error ? err.message : String(err)}. Use /subagents show ${job.id}.`,
            "error",
          );
          updateStatus();
        }
      })();

      return {
        content: [{ type: "text" as const, text: `Async subagent ${job.id} started: "${job.prompt}" (${job.model}). Continue working; its result will arrive automatically. Use /subagents to check or cancel it.` }],
        details: { jobId: job.id, prompt: job.prompt, model: job.model },
      };
    },
  });
}
