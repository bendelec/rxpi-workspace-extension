import { expect, test } from "bun:test";
import { createModels, createProvider, InMemoryCredentialStore, InMemoryModelsStore, type Model } from "@earendil-works/pi-ai";
import { BASE_URL, PROVIDER_ID } from "../metadata.ts";
import { createCodexDiscoveryProvider } from "../provider.ts";

const baseline: Model<"openai-codex-responses"> = {
  id: "gpt-6-sol", name: "Sol", api: "openai-codex-responses", provider: PROVIDER_ID, baseUrl: BASE_URL,
  reasoning: true, input: ["text", "image"], contextWindow: 272000, maxTokens: 128000,
  cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  compat: { supportsOpenAIGrammarTools: true },
};
const nativeModel = { slug: "gpt-6.2-sol", display_name: "Sol 6.2", visibility: "list", context_window: 500000, supported_reasoning_levels: [{ effort: "low" }, { effort: "max" }, { effort: "ultra" }], input_modalities: ["text", "image", "audio"] };
const jwt = (account: string) => `test.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: account } })).toString("base64url")}.signature`;
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function setup(fetcher: typeof globalThis.fetch, options: { store?: InMemoryModelsStore; omitAccount?: boolean; invalidToken?: boolean; expired?: boolean; autoVersion?: boolean } = {}) {
  const credentials = new InMemoryCredentialStore();
  await credentials.modify(PROVIDER_ID, async () => ({
    type: "oauth", access: options.invalidToken ? "invalid" : jwt("jwt-account"), refresh: "fake-refresh",
    expires: options.expired ? 0 : Date.now() + 3600000, ...(options.omitAccount ? {} : { accountId: "explicit-account" }),
  }));
  let authRefreshes = 0;
  const base = createProvider({
    id: PROVIDER_ID, name: "Codex", baseUrl: BASE_URL, models: [baseline],
    auth: { oauth: {
      name: "Fake OAuth", isSubscription: true,
      login: async () => { throw new Error("No login allowed"); },
      refresh: async () => { authRefreshes++; return { type: "oauth" as const, access: jwt("refreshed-account"), refresh: "fake-refresh", expires: Date.now() + 3600000, accountId: "refreshed-account" }; },
      toAuth: async (credential) => ({ apiKey: credential.access }),
    } },
    api: { stream: () => { throw new Error("No inference allowed"); }, streamSimple: () => { throw new Error("No inference allowed"); } },
  });
  const store = options.store ?? new InMemoryModelsStore();
  const models = createModels({ credentials, modelsStore: store });
  const discovery = createCodexDiscoveryProvider(base, { fetch: fetcher, now: () => 1000000, clientVersion: options.autoVersion ? undefined : "0.170.0" });
  models.setProvider(discovery.provider);
  return { models, discovery, store, get authRefreshes() { return authRefreshes; } };
}

test("Codex GET uses OAuth account headers; public version lookup gets no credentials", async () => {
  const requests: { url: string; headers: Headers }[] = [];
  const ext = await setup(async (input, init) => {
    const url = String(input);
    requests.push({ url, headers: new Headers(init?.headers) });
    if (url.includes("registry.npmjs.org")) return response({ version: "0.171.0" });
    expect(init?.method).toBe("GET");
    expect(init?.redirect).toBe("error");
    return response({ models: [nativeModel] });
  }, { autoVersion: true });
  expect((await ext.models.refresh()).errors.size).toBe(0);
  expect(requests).toHaveLength(2);
  expect(requests[0].headers.get("authorization")).toBeNull();
  expect(requests[0].headers.get("chatgpt-account-id")).toBeNull();
  expect(requests[1].url).toBe(`${BASE_URL}/codex/models?client_version=0.171.0`);
  expect(requests[1].headers.get("authorization")).toBe(`Bearer ${jwt("jwt-account")}`);
  expect(requests[1].headers.get("chatgpt-account-id")).toBe("explicit-account");
  expect(requests[1].headers.get("originator")).toBe("pi");
  expect(requests[1].headers.get("openai-beta")).toBeNull();
  const model = ext.models.getModel(PROVIDER_ID, "gpt-6.2-sol");
  expect(model?.contextWindow).toBe(500000);
  expect(model?.input).toEqual(["text", "image"]);
  expect(model?.thinkingLevelMap?.max).toBe("max");
  expect(ext.discovery.inspect().unsupportedEfforts.get("gpt-6.2-sol")).toEqual(["ultra"]);
  expect((await ext.store.read(PROVIDER_ID))?.models[0]).not.toHaveProperty("access");
});

test("JWT account extraction works and bad credentials never leave the process", async () => {
  const ext = await setup(async (_input, init) => {
    expect(new Headers(init?.headers).get("chatgpt-account-id")).toBe("jwt-account");
    return response({ models: [nativeModel] });
  }, { omitAccount: true });
  expect((await ext.models.refresh()).errors.size).toBe(0);
  let calls = 0;
  const invalid = await setup(async () => { calls++; throw new Error("Must not fetch"); }, { omitAccount: true, invalidToken: true });
  expect((await invalid.models.refresh()).errors.get(PROVIDER_ID)?.message).toContain("OAuth account");
  expect(calls).toBe(0);
});

test("normal credential resolution refreshes expired OAuth before discovery", async () => {
  const ext = await setup(async (_input, init) => {
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${jwt("refreshed-account")}`);
    expect(new Headers(init?.headers).get("chatgpt-account-id")).toBe("refreshed-account");
    return response({ models: [nativeModel] });
  }, { expired: true });
  expect((await ext.models.refresh()).errors.size).toBe(0);
  expect(ext.authRefreshes).toBe(1);
});

test("offline cache restoration skips network and fresh cache respects TTL", async () => {
  const store = new InMemoryModelsStore();
  await store.write(PROVIDER_ID, { models: [{ ...baseline, id: "cached-sol" }], checkedAt: 1000000 });
  let calls = 0;
  const ext = await setup(async () => { calls++; return response({ models: [nativeModel] }); }, { store });
  await ext.models.refresh({ allowNetwork: false });
  expect(calls).toBe(0);
  expect(ext.models.getModel(PROVIDER_ID, "cached-sol")).toBeDefined();
  await ext.models.refresh();
  expect(calls).toBe(0);
  await ext.models.refresh({ force: true });
  expect(calls).toBe(1);
});

test("HTTP, malformed and empty/version-gated catalogs preserve last-known models", async () => {
  for (const body of [response({}, 503), response({ wrong: [] }), response({ models: [] }), response({ models: [{ slug: "hidden", visibility: "hide" }] })]) {
    const store = new InMemoryModelsStore();
    await store.write(PROVIDER_ID, { models: [{ ...baseline, id: "cached-sol" }], checkedAt: 100 });
    const ext = await setup(async () => body, { store });
    expect((await ext.models.refresh({ force: true })).errors.has(PROVIDER_ID)).toBe(true);
    expect(ext.models.getModel(PROVIDER_ID, "cached-sol")).toBeDefined();
    expect((await store.read(PROVIDER_ID))?.checkedAt).toBe(100);
  }
});

test("version metadata failure or invalid version falls back without executing package data", async () => {
  for (const versionResponse of [response({}, 503), response({ version: "https://evil.example/?token=bad" })]) {
    const ext = await setup(async (input) => {
      if (String(input).includes("registry.npmjs.org")) return versionResponse;
      expect(String(input)).toBe(`${BASE_URL}/codex/models?client_version=0.170.0`);
      return response({ models: [nativeModel] });
    }, { autoVersion: true });
    expect((await ext.models.refresh()).errors.size).toBe(0);
    expect(ext.discovery.inspect().versionWarning).toContain("using 0.170.0");
  }
});

test("cancellation cannot publish late results", async () => {
  let release: ((response: Response) => void) | undefined;
  const ext = await setup(() => new Promise<Response>((resolve) => { release = resolve; }));
  const controller = new AbortController();
  const pending = ext.models.refresh({ signal: controller.signal });
  for (let n = 0; n < 30 && !release; n++) await new Promise((resolve) => setTimeout(resolve, 1));
  expect(release).toBeDefined();
  controller.abort();
  expect((await pending).aborted).toBe(true);
  release?.(response({ models: [nativeModel] }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(await ext.store.read(PROVIDER_ID)).toBeUndefined();
  expect(ext.models.getModel(PROVIDER_ID, baseline.id)).toBeDefined();
});
