# Qwen Token Plan dynamic discovery

Workspace provider module for pi and rxpi. Overrides the built-in
`qwen-token-plan` provider with live discovery while retaining its authentication
and request implementation. No inference requests are made during discovery.

## Use

In an idle session, `/reload`, then `/model` and select
`qwen-token-plan/qwen4-max` (or `qwen4-max-preview`). Reload cancels workspace async
jobs, so wait for them to finish before reloading that parent.

- `/qwen-models`: inspect current models, limits and metadata sources.
- `/qwen-models refresh`: force refresh, bypassing the 15-minute freshness interval.
- Startup/session reload refreshes automatically unless `PI_OFFLINE` is set.
- `rxpi --list-models` reads the cached catalog; session startup or the explicit
  refresh command populates it. Cache initialization has already been smoke-tested.

## Resolution

Alibaba's paginated `/models` endpoint controls IDs and availability. Non-chat
models explicitly identified by type/name are excluded. Each field prefers live
provider metadata, then known provider-specific built-in metadata, then exact
OpenRouter identity matches, then provisional defaults.

Defaults: 262144 context tokens, 65536 output tokens, text input, reasoning enabled.
These are assumptions, not verified limits. OpenRouter-derived intrinsic fields
are also provisional because hosting limits can differ. OpenRouter pricing,
request compatibility, effort maps, caching and endpoint settings are never copied.
Existing provider-specific compatibility/effort settings are preserved; new models
use Token Plan's existing Qwen-format thinking convention, without guessing an
effort map. Subscription costs remain zero unless known provider metadata or user
overrides specify otherwise; this does not measure consumed subscription credits.

User `~/.pi/agent/models.json` overrides have final precedence. For example, merge:

```json
{
  "providers": {
    "qwen-token-plan": {
      "modelOverrides": {
        "qwen4-max": {
          "contextWindow": 262144,
          "maxTokens": 65536
        }
      }
    }
  }
}
```

No scraping of Alibaba's browser console is performed. No credentials or prompts
are sent to OpenRouter; only its public catalog is downloaded. Cached catalogs
survive restarts. Provider refresh failures keep last-known models; enrichment
failures still expose new IDs using cached/known/default metadata. The Qwen
subscription discovery endpoint is fixed to the built-in Singapore URL; changing
the inference `baseUrl` in models.json does not redirect this metadata request.

## Limitation

Workspace subagents with an explicit `qwen-token-plan/<id>` load this module
even with `--no-extensions`, so the CLI can resolve the model from the cached
catalog. If an ID is not cached or defined in `models.json` at startup, the CLI
may still match it by cloning another model's metadata. Refresh the catalog in
the parent before using a newly discovered ID. Use `provider/id` to avoid
ambiguous bare IDs.

## Checks

With the rxpi repository's dependencies temporarily resolvable:

```bash
bun test test/metadata.test.ts test/provider.test.ts
```

Tests use mock HTTP responses and fake credentials. No paid/model calls.
