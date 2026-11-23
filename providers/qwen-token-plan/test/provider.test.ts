import { expect, test } from "bun:test";
import { createModels, createProvider, envApiKeyAuth, InMemoryCredentialStore, InMemoryModelsStore, type Model } from "@earendil-works/pi-ai";
import { BASE_URL, PROVIDER_ID } from "../metadata.ts";
import { createQwenDiscoveryProvider } from "../provider.ts";

const baseline: Model<"openai-completions"> = {
  id: "old-model", name: "Old model", api: "openai-completions", provider: PROVIDER_ID, baseUrl: BASE_URL,
  reasoning: false, input: ["text"], contextWindow: 131072, maxTokens: 32768,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

async function setup(fetcher: typeof globalThis.fetch, options: { store?: InMemoryModelsStore; now?: () => number } = {}) {
  const credentials = new InMemoryCredentialStore();
  await credentials.modify(PROVIDER_ID, async () => ({ type: "api_key", key: "test-token-not-real" }));
  const store = options.store ?? new InMemoryModelsStore();
  const models = createModels({ credentials, modelsStore: store });
  const base = createProvider({
    id: PROVIDER_ID, name: "Qwen Token Plan", baseUrl: BASE_URL,
    auth: { apiKey: envApiKeyAuth("Test key", []) }, models: [baseline],
    api: { stream: () => { throw new Error("No inference allowed"); }, streamSimple: () => { throw new Error("No inference allowed"); } },
  });
  const discovery = createQwenDiscoveryProvider(base, { fetch: fetcher, now: options.now ?? (() => 1_000_000) });
  models.setProvider(discovery.provider);
  return { models, discovery, store };
}

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("Alibaba pagination controls availability; public enrichment never receives credentials", async () => {
  const requests: { url: string; authorization: string | null }[] = [];
  const ext = await setup(async (input, init) => {
    const url = String(input);
    requests.push({ url, authorization: new Headers(init?.headers).get("authorization") });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    if (url.includes("openrouter.ai")) return response({ data: [] });
    if (url.includes("after=")) return response({ data: [{ id: "qwen4-max-preview" }], has_more: false });
    return response({ data: [{ id: "qwen4-max" }], has_more: true, last_id: "qwen4-max" });
  });
  expect(ext.models.getModels(PROVIDER_ID).map((model) => model.id)).toEqual(["old-model"]);
  expect((await ext.models.refresh()).errors.size).toBe(0);
  expect(ext.models.getModels(PROVIDER_ID).map((model) => model.id)).toEqual(["qwen4-max", "qwen4-max-preview"]);
  expect(requests).toHaveLength(3);
  expect(requests[0].authorization).toBe("Bearer test-token-not-real");
  expect(requests[1].url).toContain("after=qwen4-max");
  expect(requests[2].authorization).toBeNull();
  expect(requests[2].url).not.toContain("qwen4-max");
  const model = ext.models.getModel(PROVIDER_ID, "qwen4-max");
  expect(model?.contextWindow).toBe(262144);
  expect(model?.maxTokens).toBe(65536);
  expect((await ext.store.read(PROVIDER_ID))?.models).toHaveLength(2);
});

test("offline startup restores cached catalog without touching network", async () => {
  const store = new InMemoryModelsStore();
  await store.write(PROVIDER_ID, { models: [{ ...baseline, id: "cached-model" }], checkedAt: 100 });
  let calls = 0;
  const ext = await setup(async () => { calls++; throw new Error("No network expected"); }, { store });
  await ext.models.refresh({ allowNetwork: false });
  expect(calls).toBe(0);
  expect(ext.models.getModels(PROVIDER_ID).map((model) => model.id)).toEqual(["cached-model"]);
});

test("fresh catalogs respect TTL, explicit refresh bypasses it", async () => {
  let calls = 0;
  const ext = await setup(async (input) => { calls++; return response({ data: String(input).includes("openrouter") ? [] : [{ id: "qwen4-max" }] }); });
  await ext.models.refresh();
  expect(calls).toBe(2);
  await ext.models.refresh();
  expect(calls).toBe(2);
  await ext.models.refresh({ force: true });
  expect(calls).toBe(4);
});

test("provider failure keeps prior catalog and does not attempt enrichment", async () => {
  const store = new InMemoryModelsStore();
  await store.write(PROVIDER_ID, { models: [{ ...baseline, id: "cached-model" }], checkedAt: 100 });
  let calls = 0;
  const ext = await setup(async () => { calls++; return response({}, 503); }, { store });
  const result = await ext.models.refresh({ force: true });
  expect(result.errors.get(PROVIDER_ID)?.message).toContain("HTTP 503");
  expect(calls).toBe(1);
  expect(ext.models.getModel(PROVIDER_ID, "cached-model")).toBeDefined();
  expect((await store.read(PROVIDER_ID))?.checkedAt).toBe(100);
});

test("enrichment failure still publishes new IDs with defaults and retains prior intrinsic metadata", async () => {
  const store = new InMemoryModelsStore();
  await store.write(PROVIDER_ID, { models: [{ ...baseline, id: "qwen4-max", contextWindow: 200000, maxTokens: 40000, input: ["text", "image"] }], checkedAt: 100 });
  const ext = await setup(async (input) => String(input).includes("openrouter") ? response({}, 503) : response({ data: [{ id: "qwen4-max" }, { id: "new-model" }] }), { store });
  const result = await ext.models.refresh({ force: true });
  expect(result.errors.size).toBe(0);
  expect(ext.models.getModel(PROVIDER_ID, "qwen4-max")?.contextWindow).toBe(200000);
  expect(ext.models.getModel(PROVIDER_ID, "qwen4-max")?.maxTokens).toBe(40000);
  expect(ext.models.getModel(PROVIDER_ID, "qwen4-max")?.input).toEqual(["text", "image"]);
  expect(ext.models.getModel(PROVIDER_ID, "new-model")?.contextWindow).toBe(262144);
  expect(ext.discovery.inspect().enrichmentWarning).toContain("HTTP 503");
});

test("invalid lists and repeated pagination never publish partial catalogs", async () => {
  for (const body of [{ missing: [] }, { data: [{ id: "qwen4-max" }], has_more: true, last_id: "same" }]) {
    const ext = await setup(async () => response(body));
    expect((await ext.models.refresh({ force: true })).errors.size).toBe(1);
    expect(ext.models.getModels(PROVIDER_ID).map((model) => model.id)).toEqual(["old-model"]);
    expect(await ext.store.read(PROVIDER_ID)).toBeUndefined();
  }
});

test("cancelled refresh cannot publish a late response", async () => {
  let release: ((value: Response) => void) | undefined;
  const ext = await setup(() => new Promise<Response>((resolve) => { release = resolve; }));
  const controller = new AbortController();
  const refresh = ext.models.refresh({ signal: controller.signal });
  for (let i = 0; i < 30 && !release; i++) await new Promise((resolve) => setTimeout(resolve, 1));
  expect(release).toBeDefined();
  controller.abort();
  expect((await refresh).aborted).toBe(true);
  release?.(response({ data: [{ id: "qwen4-max" }] }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(ext.models.getModels(PROVIDER_ID).map((model) => model.id)).toEqual(["old-model"]);
  expect(await ext.store.read(PROVIDER_ID)).toBeUndefined();
});
