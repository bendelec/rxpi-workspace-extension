# pi-workspace

> ## Disclaimer: this is my private setup
>
> **I wrote this for my own machines.** It is shared as-is, mostly so I can move the same
> extension between my notebooks. It is not a product, not a reference implementation, and I
> have no expectation that it is useful to anybody else — it encodes my workspace layout, my
> provider choices and my opinions about how subagents should behave.
>
> There is no support, no roadmap, no stability promise, and no guarantee that it keeps
> working with future pi releases (it uses extension APIs that may change without notice).
> If any of that bothers you, do not build on it. Contributions are unlikely to be merged.
> Provided under the MIT license, see [LICENSE](LICENSE).

Unified workspace orchestrator for [pi](https://github.com/earendil-works/pi-mono). Discovers prompts and SYSTEM.md from a parent workspace directory, and lets the orchestrator model dispatch tasks to subagents — each running with its own prompt and its own model.

## What problem this solves

pi's built-in prompt templates (`/draft`, `/qa`, etc.) run in the **current session** with the **current model**. That means your orchestrator model (great at planning) also has to write prose, review code, or run tests — tasks that other models do better.

**pi-workspace** decouples prompt execution from the main session. Each prompt becomes a subagent running as a separate `pi` process with its own model. The orchestrator uses `run` when it needs the result before continuing, or `run_async` to keep working while a subagent runs.

### Before
```
You (DS V4 Pro) → /draft chapter 3   ← runs as DS V4 Pro (bad at prose)
                 → /qa chapter 3      ← runs as DS V4 Pro (bad at QA)
```

### After
```
You (DS V4 Pro) → run(prompt="draft", task="Chapter 3")  → GLM-5.2 writes prose
                → run(prompt="qa", task="drafts/ch03")   → Qwen 3.7 Plus reviews
```

## Architecture

```
┌─────────────────────────────────────────────┐
│  Parent Workspace                           │
│  .pi/                                       │
│  ├── prompts/        ← discovered by ext    │
│  │   ├── draft.md    ← model: venice/glm-5  │
│  │   ├── qa.md       ← model: venice/qwen   │
│  │   └── ...                                │
│  ├── skills/          ← discovered by ext   │
│  ├── extensions/      ← discovered by ext   │
│  └── SYSTEM.md        ← fallback system prompt
│                                              │
│  ├── ProjectA/        ← cwd when you run pi │
│  └── ProjectB/                              │
└─────────────────────────────────────────────┘
```

The extension provides:

1. **Resource discovery** (`resources_discover` event) — contributes the parent workspace's prompts, skills, and extensions so pi can find them.
2. **SYSTEM.md fallback** (`before_agent_start` event) — uses the parent's SYSTEM.md when the project has none of its own.
3. **`run` tool** — wait for a named prompt-subagent before continuing.
4. **`run_async` tool** — start a named prompt-subagent, return a job ID immediately, and inject the result at the next safe turn.
5. **Sampling controls** — `/sampling` adjusts the current interactive session; numeric prompt frontmatter binds sampling independently for each subagent.
6. **Dynamic model discovery** — refreshes the [OpenAI Codex](providers/openai-codex/README.md) and [Qwen Token Plan](providers/qwen-token-plan/README.md) catalogs without replacing the built-in authentication or inference adapters. Use `/codex-models` and `/qwen-models` to inspect the catalogs, or add `refresh` to force a refresh. Set `PI_OFFLINE=1` to skip automatic refreshes and use available cached metadata.

## Installation

### Via git (recommended)

```bash
pi install git:github.com/<your-username>/pi-workspace
```

Then `/reload` in your pi session, or restart pi.

### Manual

Copy the entire workspace extension directory, including `providers/`, to `~/.pi/agent/extensions/workspace/`. If you previously installed `openai-codex-discovery` or `qwen-token-plan-discovery` as standalone extensions, move them out of the extension directory to avoid duplicate registration.

## Project structure

Your workspace should look like this:

```
MyWorkspace/
├── .pi/
│   ├── prompts/
│   │   ├── draft.md        ← with model: frontmatter
│   │   ├── qa.md
│   │   └── plan.md
│   ├── skills/             ← optional
│   ├── extensions/         ← optional
│   └── SYSTEM.md           ← orchestrator's system prompt
│
├── NovelProject/           ← cd here and run pi
│   └── .pi/                ← project-specific overrides (optional)
│
└── GameDesign/             ← different project, same prompts
    └── .pi/
```

The extension only looks at the **immediate parent** directory — no tree walk. Child project resources always take priority.

## Configuration

### Prompt frontmatter

Each prompt file can select its model directly or use a model tier profile:

```markdown
---
description: Draft narrative prose from outline beats
argument-hint: "[chapter or scene]"
tier: high
# Or bind a specific model directly; this takes precedence over tier:
# model: venice/zai-org-glm-5-2
thinking: low
# Optional; each field applies only to this prompt's subagent:
temperature: 0.9
top_p: 0.95
top_k: 40
frequency_penalty: 0.4
presence_penalty: 0.1
repetition_penalty: 1.1
---
# Drafting Session

Write narrative prose for $@ .

## Guidelines
...
```

The `$@` placeholder is replaced with the task argument at runtime. Optional `thinking:` accepts `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. When omitted, the child inherits the parent session's effective thinking level.

Optional sampling fields are numeric: `temperature` (0–2), `top_p` (>0–1), `top_k` (integer ≥0), `frequency_penalty` (−2–2), `presence_penalty` (−2–2; 0 = neutral), and `repetition_penalty` (>0–2; HF convention — 1 = neutral, above 1 penalizes repetition, below 1 encourages it). They require a resolved `openai-completions` model; invalid values or unsupported API types fail *before* launching the subagent. Unspecified fields retain the model/provider defaults. Not every OpenAI-compatible server accepts `top_k` or `frequency_penalty`—test the fields your provider supports. These settings belong to the prompt template, not the orchestrator's interactive session, and apply to both `run` and `run_async`.

For interactive turns, `/sampling` shows or changes the current model's session-local settings, for example `/sampling temperature 0.8`, `/sampling top_p 0.9`, `/sampling top_k 40`, `/sampling frequency_penalty 0.5`, `/sampling top_p default` (unset one), and `/sampling reset` (unset all for the current model). These settings survive `/reload` and `--resume` in the same session but do not change global defaults or new/forked sessions. Interactive settings never leak into template subagents; a template without sampling frontmatter uses its own model/provider defaults.

### config.json

Optional per-prompt model overrides (useful for A/B testing models without editing prompt files):

```json
{
  "maxParallel": 2,
  "models": {
    "draft": "venice/zai-org-glm-5-2",
    "qa": "venice/qwen-3-7-plus"
  }
}
```

## Model resolution

For each `run` or `run_async` call, the model is resolved in this order:

1. **Prompt file `model:`** — an explicit model always wins, including over any `tier:` value
2. **Prompt file `tier:`** — `high`, `mid`, or `low` is resolved through the Pi runtime's model tier profile; an invalid or unavailable tier fails before the child starts
3. **config.json** — `models` mapping, used only when the prompt has neither a model nor a tier
4. **Inherit from parent** — uses the orchestrator's current model, only when no prompt model/tier or config override applies

Tier profiles require a Pi runtime that exposes `ExtensionContext.resolveModelTier()`. A prompt without `tier:` remains compatible with older Pi versions; using a tier on an older runtime returns a clear upgrade error. The resolved provider and model ID are passed to the child as the canonical `provider/id` model reference. If no model binding resolves, the tool returns an error.

## The `run` tool

The orchestrator calls:

```
run(prompt="draft", task="Chapter 3: The Confrontation")
```

What happens:

1. The prompt file is located from pi's discovered prompts
2. The model is resolved from frontmatter, config, or inheritance
3. The optional `thinking:` override is resolved; absent an override, the parent session's effective level is used
4. Optional sampling frontmatter is validated for the resolved model; it is not inherited from `/sampling` in the parent session
5. YAML frontmatter is stripped, `$@` is replaced with the task
6. A child process is spawned using the same pi variant as the parent session
   (`r-pi`, `s-pi`, or `pi`). The executable is resolved via
   `PI_EXECUTABLE` → `argv[1]` → `/proc/self/exe` → `argv[0]`, so bun-compiled
   builds (whose `argv[1]` is an in-bundle virtual path like `/$bunfs/root/pi`)
   spawn correctly too:
   ```
   <parent-pi> --model <resolved-model> --thinking <resolved-level> --system-prompt <prompt-body> [--extension sampling-child.ts] --no-extensions --mode json <task>
   ```
7. The child runs to completion — **no extension-level timeout**
8. JSON events are consumed continuously; the final assistant text is returned to the orchestrator as before. Provider/protocol failures are reported even if JSON mode exits zero.

Codex and Qwen Token Plan children explicitly load the matching discovery module from `providers/`, so they can resolve models from the cached catalog at startup without loading the rest of Workspace. Lemonade children still load the separately installed Lemonade extension. A template with sampling settings also loads the workspace's minimal `sampling-child.ts` with explicit `--extension`, even though normal extension discovery remains disabled by `--no-extensions`. This helper changes ordinary OpenAI-compatible chat requests; it does not load the parent's `/sampling` state or other workspace tools. In the current Pi request path, standalone summarization, context cleanup, and manual compaction do not invoke this provider hook.


## Asynchronous subagents

Use `run_async(prompt="implementation", task="Implement module A; do not modify module B")` when the main session can continue independent work. It returns a job ID immediately. The child shares the same configurable `maxParallel` limit as `run`; excess jobs wait in a cancellable queue. Give concurrently editing subagents non-overlapping file scopes.

When the child finishes (success, failure, or cancellation), the extension sends a custom message with `deliverAs: "steer"` and `triggerTurn: true`. If the main agent is busy, Pi delivers it at the next safe turn; if idle, Pi starts a turn. The model does not need to poll. The complete result remains available during the session by job ID.

- `/subagents` lists queued, running, and completed jobs.
- `/subagents attach <id>` opens a read-only, live TUI view of thinking, answers, and tool activity. It also works for queued and completed jobs.
- `/subagents show <id>` displays a completed job's result again.
- `/subagents cancel <id>` cancels a queued or running job, including its child process tree on Unix.

A short `subagents 1/2` footer indicator appears while jobs are active; queued jobs appear as `+N queued`. Parent-model awareness uses short native custom status messages at user-run startup and safe continuing turn boundaries. These are labelled as workspace runtime status, not user input. Statuses are persisted and append-only: old notices are never silently replaced or removed. Completion appends current status without triggering an extra turn before normal result delivery. Terminal answers remain terminal. Normal deliberate curation and compaction can still remove history.

The attachment view follows live output initially. Configured selection up/down and page-up/down bindings scroll; the configured viewport-bottom binding resumes following. The selection-cancel binding detaches (normally Escape or Ctrl+C). Detaching never cancels the job; use `/subagents cancel <id>` separately. Streaming is consumed even with no viewer open. Display history is bounded and may omit old/oversized activity, while final result text remains complete. The viewer displays only reasoning actually exposed by the provider and does not accept messages for the child.

Only children launched by the newly loaded extension provide live events. Do not reload a session with active jobs just to gain attachment; reload cancels those jobs. Existing print-mode children cannot be upgraded in place.

Jobs belong to the current session runtime. Exiting, switching sessions, or `/reload` aborts them and suppresses further delivery. They do not survive a restart. Aborting an unrelated main-agent turn (Escape) does **not** abort an async job; use `/subagents cancel <id>`.

Use synchronous `run` for a short task or whenever its result is needed before the main session can proceed.

## Guidance injected into the system prompt

The tool registers a `description`, a `promptSnippet` (one-liner in `Available tools`), and `promptGuidelines` (bullets appended to `Guidelines`). They tell the orchestrator *why* to delegate:

1. **Context management** — offload context-heavy work (scouting files, summarizing, drafting, reviewing) to subagents instead of doing it all yourself.
2. **Right model per task** — small fast models are cheaper and often *better* at routine work like summarization (big models overcomplicate); save strong models for architecture/design. Templates bind their own model/thinking; new templates should pick a fitting model on the current provider, or ask the user.
3. **Parallelization** — call multiple independent synchronous runs in a single response, or use `run_async` to continue main-session work while longer independent tasks run.

Plus operational guidance: templates live in `.pi/prompts` (project-local + inherited from the parent project-type folder) — check both before assuming what's available — and keep each run task focused.

The set of *available* prompts is deliberately **not** listed statically (it varies per project type and can change at runtime); the orchestrator discovers it from `.pi/prompts`, and the tool's error path lists all names if a wrong one is guessed.

## Safety limits

| Limit | Value | Behavior |
|-------|-------|----------|
| **Max depth** | 2 | Orchestrator → subagent → sub-subagent. At depth 2, neither `run` nor `run_async` is registered. |
| **Max parallel** | 2 | Up to 2 subagent processes run concurrently across both tools (configurable via `maxParallel`). |
| **No extension-level timeout** | ∞ | The workspace tool does not time out a child; an inference provider may still time out one request. |

## Parallel execution

When the orchestrator calls `run` multiple times in a single response, pi executes them in parallel (up to `maxParallel`). The orchestrator is encouraged to batch independent tasks:

```
User: "Draft and QA chapters 3-5"

Orchestrator calls in one response:
  run(prompt="draft", task="Chapter 3: The Escape")
  run(prompt="draft", task="Chapter 4: The Chase")
  run(prompt="draft", task="Chapter 5: The Reckoning")

Then in the next response (after drafts complete):
  run(prompt="qa", task="drafts/ch03-escape.md")
  run(prompt="qa", task="drafts/ch04-chase.md")
  run(prompt="qa", task="drafts/ch05-reckoning.md")
```

## Example: Creative writing workflow

```
┌──────────────────────────────────────────────────┐
│ SYSTEM.md (orchestrator prompt)                  │
│ Model: venice/deepseek-v4-pro (planner)          │
│                                                  │
│  User: "Write and review chapters 3-5"           │
│                                                  │
│  Orchestrator plans:                             │
│    Phase 1: Draft all three chapters             │
│    Phase 2: QA all three chapters                │
│    Phase 3: Fix issues, present summary          │
│                                                  │
│  Calls run(prompt="draft", ...) ×3  ──────────► │
│    ┌──────────┐  ┌──────────┐  ┌──────────┐     │
│    │  GLM-5.2 │  │  GLM-5.2 │  │  GLM-5.2 │     │
│    │  ch 3    │  │  ch 4    │  │  ch 5    │     │
│    └──────────┘  └──────────┘  └──────────┘     │
│                                                  │
│  Calls run(prompt="qa", ...) ×3  ──────────────► │
│    ┌──────────┐  ┌──────────┐  ┌──────────┐     │
│    │ Qwen 3.7 │  │ Qwen 3.7 │  │ Qwen 3.7 │     │
│    │  ch 3    │  │  ch 4    │  │  ch 5    │     │
│    └──────────┘  └──────────┘  └──────────┘     │
│                                                  │
│  Presents summary to user                        │
└──────────────────────────────────────────────────┘
```

## Example: C++ development workflow

```
┌──────────────────────────────────────────────────┐
│ SYSTEM.md (orchestrator prompt)                  │
│ Model: venice/deepseek-v4-pro (architect)        │
│                                                  │
│  Calls run(prompt="requirements", ...) ─────────►│
│    dwarfstar/deepseek-v4-flash (local, free)     │
│                                                  │
│  Calls run(prompt="architecture", ...) ─────────►│
│    dwarfstar/deepseek-v4-flash                   │
│                                                  │
│  Calls run(prompt="test-definition", ...) ──────►│
│    dwarfstar/deepseek-v4-flash                   │
│                                                  │
│  Calls run(prompt="implementation", ...) ───────►│
│    dwarfstar/deepseek-v4-flash                   │
│                                                  │
│  Calls run(prompt="testing", ...) ──────────────►│
│    dwarfstar/deepseek-v4-flash                   │
└──────────────────────────────────────────────────┘
```

## Comparison to built-in subagents extension

| Feature | pi-workspace | built-in subagents |
|---------|-------------|-------------------|
| Prompt discovery | Auto-discovers from `.pi/prompts/` | Manual agent definitions |
| Model binding | Per-prompt frontmatter | Per-agent config |
| Parent workspace | SYSTEM.md + prompts from parent dir | N/A |
| Timeout | None (child runs to completion) | Subject to pi's tool timeout |
| Depth limit | 2 levels, env-var tracked | Unlimited |
| Concurrency | Semaphore (default 2) | Configurable |
| Prompt format | Standard pi prompt templates (`$@`) | Custom agent markdown |

## Limitations

- **Only immediate parent** — the extension checks exactly one directory up. Deeper workspace hierarchies aren't supported.
- **Read-only attachment** — `/subagents attach` shows live activity to the human; the orchestrator still receives only short status notices and final results. Child steering is not implemented.
- **Sampling is API-limited** — frontmatter sampling requires an `openai-completions` model; non-standard fields may be rejected by a particular provider.
- **Provider extensions must be mapped** — if you use a custom provider that requires an extension, add it to the `PROVIDER_EXTENSIONS` map in `index.ts`.
- **Depth 2 subagents can't call `run` or `run_async`** — by design. Sub-subagents are leaf nodes.
- **Async jobs are session-scoped** — `/reload` and session changes cancel them; no persistent job daemon.

## Tests

The async extension tests use a local fake child executable; they never contact a model provider. From this directory, point `PI_MONO` at a checked-out pi monorepo with installed dependencies:

```bash
(
  if [ ! -e node_modules ] && [ ! -L node_modules ]; then
    ln -s "$PI_MONO/node_modules" node_modules
    trap 'rm node_modules' EXIT
  fi
  PI_EXECUTABLE="$(pwd)/test/fake-pi.cjs" bun test
)
```

## License

MIT
