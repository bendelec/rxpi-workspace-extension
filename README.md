# pi-workspace

> ## Disclaimer: this is my private setup
>
> **I wrote this for my own machines.** It is shared as-is, mostly so I can move the same
> extension between my notebooks. It is not a product, not a reference implementation, and I
> have no expectation that it is useful to anybody else — it encodes my workspace layout and
> my provider choices.
>
> There is no support, no roadmap, no stability promise, and no guarantee that it keeps
> working with future releases (it uses extension APIs that may change without notice).
> If any of that bothers you, do not build on it. Contributions are unlikely to be merged.
> Provided under the MIT license, see [LICENSE](LICENSE).

Workspace companion extension for [rxpi](https://github.com/bendelec/reflective-pi). Since
rxpi 0.94, subagents (`run_async`, `subagent_cancel`), prompt-template model/tier binding,
and `/subagents` live in the harness core, as does dynamic model discovery for Qwen Token
Plan, OpenAI Codex, and Venice (`/models [refresh [provider]]`). This extension keeps two
responsibilities:

1. **Parent workspace resource inheritance** — contributes the immediate parent directory's
   `.pi/prompts`, `.pi/skills`, and `.pi/extensions` via `resources_discover`, and uses the
   parent's `.pi/SYSTEM.md` as a fallback system prompt when the session has no custom
   prompt. Only the immediate parent is checked — no tree walk. Child project resources
   always take priority.
2. **Sampling controls** — `/sampling` adjusts the current interactive session;
   `sampling-child.ts` applies per-template sampling frontmatter in subagent children
   spawned by the core.

## Workspace layout

```
MyWorkspace/
├── .pi/
│   ├── prompts/            ← inherited by projects below
│   ├── skills/             ← optional
│   ├── extensions/         ← optional
│   └── SYSTEM.md           ← fallback system prompt
│
├── NovelProject/           ← cd here and run rxpi
│   └── .pi/                ← project-specific overrides (optional)
└── GameDesign/
```

## Sampling

### Interactive session (`/sampling`)

`/sampling` shows or changes the current model's session-local settings, for example
`/sampling temperature 0.8`, `/sampling top_p 0.9`, `/sampling top_k 40`,
`/sampling frequency_penalty 0.5`, `/sampling top_p default` (unset one), and
`/sampling reset` (unset all for the current model). These settings survive `/reload` and
`--resume` in the same session but do not change global defaults or new/forked sessions.
Only `openai-completions` requests are rewritten.

### Prompt templates (applied by core subagents)

Numeric frontmatter fields bind sampling per template: `temperature` (0–2), `top_p` (>0–1),
`top_k` (integer ≥0), `frequency_penalty` (−2–2), `presence_penalty` (−2–2; 0 = neutral),
and `repetition_penalty` (>0–2; 1 = neutral). The core validates them against the resolved
`openai-completions` model before spawning and passes them to `sampling-child.ts` via
`PI_WORKSPACE_TEMPLATE_SAMPLING`. Interactive `/sampling` settings never leak into
template subagents. Not every OpenAI-compatible server accepts `top_k` or
`frequency_penalty` — test the fields your provider supports.

## Subagents

Subagent execution moved to the harness core (rxpi 0.94+): async-only `run_async` with
queue-based admission (global cap `subagents.maxParallel`, per-tier caps
`subagents.maxParallelPerTier`, both overridable per model profile), `subagent_cancel`,
and the `/subagents` management menu with live attach. Children run with a restricted
environment; `sampling-child.ts` is loaded when the template configures sampling.

## Installation

Copy the entire workspace extension directory to
`~/.pi/agent/extensions/workspace/`. Dynamic model discovery for Qwen Token Plan,
OpenAI Codex, and Venice is built into rxpi itself; older standalone discovery
extensions (`openai-codex-discovery`, `qwen-token-plan-discovery`) should be removed
to avoid duplicate registration.

## Tests

The sampling tests never contact a model provider. From this directory, point `PI_MONO`
at a checked-out rxpi monorepo with installed dependencies:

```bash
(
  if [ ! -e node_modules ] && [ ! -L node_modules ]; then
    ln -s "$PI_MONO/node_modules" node_modules
    trap 'rm node_modules' EXIT
  fi
  bun test
)
```

## License

MIT — see [LICENSE](LICENSE).