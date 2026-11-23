# OpenAI Codex dynamic discovery

Workspace provider module for pi and rxpi. Adds catalog refresh to the existing
`openai-codex` provider without replacing OAuth login/refresh or its inference
adapter.

## Use

In an idle session with NO active workspace jobs, `/reload`, then `/model`:

- `openai-codex/gpt-6.2-sol`
- `openai-codex/gpt-6.1-terra`

No model/default/template is automatically changed; Astra is not selected.
`/codex-models` inspects the catalog and `/codex-models refresh` forces refresh.
Reload with active jobs cancels those jobs, so wait before reloading that parent.

The catalog currently advertises 500000 default context tokens for both requested
models. Missing native output limits use known model metadata, otherwise a
provisional 65536-token output limit. Explicit home `models.json` overrides remain
final; the existing configured context overrides have been checked against the
installed binary. Audio input is omitted because rxpi supports text/images only.
Unsupported reasoning efforts such as `ultra` are not mapped to another level.

## Discovery and safety

- Startup/session reload refreshes online with a 15-minute freshness interval.
- `PI_OFFLINE` restores cached metadata without network access.
- Catalog and validated model definitions persist through the existing ModelsStore.
- HTTP failures, malformed catalogs and empty/version-gated responses retain known
  models rather than empty the catalog.
- Native context, supported reasoning and modalities are used. Exact known model
  pricing, tiers, compatibility, image limits and trusted headers are preserved.
  Unknown subscription pricing displays zero; this is not a promise of free quota.
- Model-owned prompts, guardian instructions, shell/tool modes and experimental
  tool configuration are ignored. No model generation is performed for discovery.
- OAuth/account headers go only to the fixed ChatGPT catalog endpoint; redirects
  are rejected. OpenRouter is not used.

Codex's catalog requires its own `client_version`, unrelated to rxpi's version.
The extension reads ONLY the version string from the public npm metadata for
`@openai/codex` and supplies it for catalog negotiation. Nothing is installed or
executed; no OAuth/account information is sent to npm. The current known version
0.170.0 is a fallback when that public lookup fails. This negotiates catalog
visibility, not a claim that rxpi implements every current Codex feature.

## Scope and testing

Installed-binary RPC metadata checks verified online startup, offline restoration,
and existing models.json context overrides with no inference calls. Focused tests
use mocked HTTP and synthetic OAuth, including expired-token refresh, header
routing, metadata preservation, cancellation and fallback behavior.

Workspace subagents with an explicit `openai-codex/<id>` load this module even
with `--no-extensions`, so the CLI can resolve the model from the cached catalog.
If an ID is not cached or defined in `models.json` at startup, the CLI may still
match it by cloning another model's metadata. Refresh the catalog in the parent
before using a newly discovered ID. Use `provider/id` to avoid ambiguous bare IDs.

With the rxpi dependencies temporarily resolvable, run:

```bash
bun test test/metadata.test.ts test/provider.test.ts
```
