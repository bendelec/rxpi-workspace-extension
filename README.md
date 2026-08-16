# pi-workspace

Unified workspace orchestrator for [pi](https://github.com/earendil-works/pi-mono). Discovers prompts and SYSTEM.md from a parent workspace directory, and lets the orchestrator model dispatch tasks to subagents — each running with its own prompt and its own model.

## What problem this solves

pi's built-in prompt templates (`/draft`, `/qa`, etc.) run in the **current session** with the **current model**. That means your orchestrator model (great at planning) also has to write prose, review code, or run tests — tasks that other models do better.

**pi-workspace** decouples prompt execution from the main session. Each prompt becomes a subagent running as a separate `pi` process with its own model. The orchestrator delegates work via a `run` tool and gets results back.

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

The extension does two things:

1. **Resource discovery** (`resources_discover` event) — contributes the parent workspace's prompts, skills, and extensions so pi can find them.
2. **SYSTEM.md fallback** (`before_agent_start` event) — uses the parent's SYSTEM.md when the project has none of its own.
3. **`run` tool** — the orchestrator calls this to dispatch work to a named prompt-subagent.

## Installation

### Via git (recommended)

```bash
pi install git:github.com/<your-username>/pi-workspace
```

Then `/reload` in your pi session, or restart pi.

### Manual

Copy `index.ts` and `config.json` to `~/.pi/agent/extensions/workspace/`.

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

Each prompt file declares its model in YAML frontmatter:

```markdown
---
description: Draft narrative prose from outline beats
argument-hint: "[chapter or scene]"
model: venice/zai-org-glm-5-2
thinking: low  # optional; otherwise inherit the parent session's effective level
---
# Drafting Session

Write narrative prose for $@ .

## Guidelines
...
```

The `$@` placeholder is replaced with the task argument at runtime. Optional `thinking:` accepts `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. When omitted, the child inherits the parent session's effective thinking level.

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

For each `run` call, the model is resolved in this order:

1. **Prompt file frontmatter** — `model:` field in the YAML header
2. **config.json** — `models` mapping
3. **Inherit from parent** — uses the orchestrator's current model

If none resolve, the tool returns an error.

## The `run` tool

The orchestrator calls:

```
run(prompt="draft", task="Chapter 3: The Confrontation")
```

What happens:

1. The prompt file is located from pi's discovered prompts
2. The model is resolved from frontmatter, config, or inheritance
3. The optional `thinking:` override is resolved; absent an override, the parent session's effective level is used
4. YAML frontmatter is stripped, `$@` is replaced with the task
5. A child process is spawned using the same pi variant as the parent session
   (`r-pi`, `s-pi`, or `pi`). The executable is resolved via
   `PI_EXECUTABLE` → `argv[1]` → `/proc/self/exe` → `argv[0]`, so bun-compiled
   builds (whose `argv[1]` is an in-bundle virtual path like `/$bunfs/root/pi`)
   spawn correctly too:
   ```
   <parent-pi> --model <resolved-model> --thinking <resolved-level> --system-prompt <prompt-body> --no-extensions --print <task>
   ```
6. The child runs to completion — **no timeout**
7. stdout is returned to the orchestrator as the tool result

Provider-specific extensions (e.g. lemonade) are auto-injected into the child process when needed.

## Guidance injected into the system prompt

The tool registers a `description`, a `promptSnippet` (one-liner in `Available tools`), and `promptGuidelines` (bullets appended to `Guidelines`). They tell the orchestrator *why* to delegate:

1. **Context management** — offload context-heavy work (scouting files, summarizing, drafting, reviewing) to subagents instead of doing it all yourself.
2. **Right model per task** — small fast models are cheaper and often *better* at routine work like summarization (big models overcomplicate); save strong models for architecture/design. Templates bind their own model/thinking; new templates should pick a fitting model on the current provider, or ask the user.
3. **Parallelization** — call multiple independent runs in a single response so they execute in parallel.

Plus operational guidance: templates live in `.pi/prompts` (project-local + inherited from the parent project-type folder) — check both before assuming what's available — and keep each run task focused.

The set of *available* prompts is deliberately **not** listed statically (it varies per project type and can change at runtime); the orchestrator discovers it from `.pi/prompts`, and the tool's error path lists all names if a wrong one is guessed.

## Safety limits

| Limit | Value | Behavior |
|-------|-------|----------|
| **Max depth** | 2 | Orchestrator → subagent → sub-subagent. At depth 2, `run` is not registered. |
| **Max parallel** | 2 | Up to 2 subagent processes run concurrently (configurable via `maxParallel`). |
| **No timeout** | ∞ | Subagents run until completion. No tool timeout kills them. |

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
- **No progress streaming** — the orchestrator sees the final result, not live output from the subagent.
- **Provider extensions must be mapped** — if you use a custom provider that requires an extension, add it to the `PROVIDER_EXTENSIONS` map in `index.ts`.
- **Depth 2 subagents can't call `run`** — by design. Sub-subagents are leaf nodes.

## License

MIT
