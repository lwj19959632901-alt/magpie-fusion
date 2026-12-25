// Magpie plugin skeleton tests: the declared shape of package.json,
// config/auth/provider hooks, the keyless loader contract, data-directory
// independence and the route layer (including the swarm self-loop sentinel).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import SwarmPlugin, {
  AUTO_MODEL,
  PROVIDER_ID,
  PROVIDER_MAX_CONCURRENCY,
  PROVIDER_WEBSITE,
  SENTINEL_BASE_URL,
} from "../gateway/plugin/index.mjs";
import { resolveModelsUrl } from "../gateway/plugin/models.mjs";
import {
  MAGPIE_API_KEY,
  MAGPIE_BASE_URL,
  currentMagpieSession,
  createMagpieCallLlm,
  resolveMagpieBaseUrl,
  resolveMagpieRoute,
  runWithMagpieSession,
  splitMagpieModelId,
} from "../gateway/plugin/routes.mjs";
import { pluginDataDir, pluginDbFile, pluginSamplesDir, resolveSessionKey } from "../gateway/plugin/engine.mjs";

const PLUGIN_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "gateway", "plugin");
const ROOT_DIR = path.resolve(PLUGIN_DIR, "..", "..");

function assertValidIcon(icon) {
  assert.equal(typeof icon, "string");
  assert.ok(icon.length > 0 && icon.length <= 4096, "icon data URI is compact (<=4KB)");
  assert.match(icon, /^data:image\/svg\+xml(;base64)?,/);
  const payload = icon.slice(icon.indexOf(",") + 1);
  const svg = icon.includes(";base64") ? Buffer.from(payload, "base64").toString("utf8") : decodeURIComponent(payload);
  assert.match(svg, /^<svg[\s>]/);
  assert.match(svg, /<\/svg>\s*$/);
  assert.match(svg, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
}

// ---- package.json ---------------------------------------------------------

test("plugin package.json: magpie manifest, module entry and options", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, "package.json"), "utf8"));
  const rootManifest = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8"));
  assert.equal(manifest.version, "0.51.0");
  assert.equal(rootManifest.version, "0.51.0");
  assert.equal(manifest.name, "magpie-swarm");
  assert.equal(
    manifest.description,
    "Swarm: the Antigravity Swarm workflow as a Magpie provider plugin — a Coordinator splits work across named Workers with a shared board and independent verification, all routed through the local Magpie gateway",
  );
  assert.equal(rootManifest.name, "magpie-swarm");
  assert.equal(rootManifest.description, manifest.description);
  assert.equal(rootManifest.repository.url, "git+https://github.com/lwj19959632901-alt/magpie-swarm.git");
  assert.equal(manifest.type, "module");
  assert.equal(manifest.main, "./index.mjs");
  assert.equal(manifest.exports, "./index.mjs");
  assert.equal(manifest.license, "Apache-2.0");
  assert.ok(manifest.keywords.includes("magpie-plugin"));
  assert.ok(manifest.files.includes("index.mjs"));
  // "pairs" is the panel's saved pair table (declared default []), the
  // ONLY option key since 0.23.0: the panel writes it through the host's
  // native options.set; the legacy leadModel/workerModel/servicePort keys are
  // gone (see pairs.mjs).
  assert.deepEqual(manifest.magpie.options, { pairs: [] });
  // The root manifest is the one Magpie actually reads (it is the installed
  // package root); pin its options to the same single key.
  // Mirror rule: magpie.name / icon / summary / maxConcurrency /
  // panels.titles and the magpie.options defaults must stay identical in both
  // package.json files; the only exceptions are panels.file (the package
  // layouts differ — gateway/plugin/panel.html at the root vs panel.html in
  // the plugin package) and packaging fields such as files/exports. When a
  // new magpie key appears, pin the cross-manifest comparison here first.
  assert.deepEqual(rootManifest.magpie.options, { pairs: [] });
  assert.equal(manifest.magpie.maxConcurrency, 2);
  assert.equal(PROVIDER_MAX_CONCURRENCY, manifest.magpie.maxConcurrency);
  assert.equal(manifest.magpie.name, "Swarm");
  // New Magpie manifest metadata: inline SVG icon and localized panel titles.
  assert.equal(manifest.magpie.icon, rootManifest.magpie.icon, "both manifests carry the same icon");
  assertValidIcon(manifest.magpie.icon);
  assert.deepEqual(manifest.magpie.summary, rootManifest.magpie.summary, "both manifests carry the same summary");
  assert.equal(typeof manifest.magpie.summary?.en, "string");
  assert.ok(manifest.magpie.summary.en.trim().length > 0, "summary.en is a non-empty string");
  assert.equal(typeof manifest.magpie.summary?.zh, "string");
  assert.ok(manifest.magpie.summary.zh.trim().length > 0, "summary.zh is a non-empty string");
  assert.equal(rootManifest.magpie.name, "Swarm", "the root manifest carries the same magpie name");
  const titles = { zh: "Swarm（蜂群）", "zh-TW": "Swarm（蜂群）", en: "Swarm" };
  assert.deepEqual(manifest.magpie.panels, [{ slot: "provider", file: "panel.html", title: "Swarm", titles }]);
  assert.deepEqual(rootManifest.magpie.panels, [
    { slot: "provider", file: "gateway/plugin/panel.html", title: "Swarm", titles },
  ]);
});

test("PROVIDER_WEBSITE matches the root package.json repository URL", () => {
  const rootManifest = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8"));
  const expected = rootManifest.repository.url.replace(/^git\+/, "").replace(/\.git$/, "");
  assert.match(expected, /^https:\/\//);
  assert.equal(PROVIDER_WEBSITE, expected);
});

// ---- config / auth / provider hooks ---------------------------------------

test("plugin config registers swarm without injecting a default auto model", async () => {
  const plugin = await SwarmPlugin({ magpie: {}, updateCheck: false }, {});
  const config = {};
  await plugin.config(config);
  const provider = config.provider[PROVIDER_ID];
  assert.equal(provider.name, "Swarm");
  assert.equal(provider.npm, "@ai-sdk/anthropic");
  assert.equal(provider.api, SENTINEL_BASE_URL);
  assert.equal(provider.website, PROVIDER_WEBSITE);
  assert.match(provider.api, /^http:\/\/127\.0\.0\.1:1\//);
  assert.deepEqual(provider.models, {}, "no implicit auto model is injected without configured pairs");
  assert.equal(provider.models.auto, undefined);

  // The explicit-pair model template keeps its frozen shape.
  assert.equal(AUTO_MODEL.name, "Swarm (Coordinator+Workers)");
  assert.deepEqual(AUTO_MODEL.limit, { context: 200000, output: 8192 });
  assert.equal(AUTO_MODEL.tool_call, true);
  assert.equal(AUTO_MODEL.reasoning, true);
  assert.deepEqual(AUTO_MODEL.variants, { max: {} });
  assert.equal(AUTO_MODEL.attachment, false);
  assert.deepEqual(AUTO_MODEL.modalities, { input: ["text"], output: ["text"] });
  assert.deepEqual(
    Object.keys(AUTO_MODEL),
    ["name", "limit", "tool_call", "reasoning", "attachment", "modalities", "variants", "also"],
  );
  assert.deepEqual(AUTO_MODEL.also, ["@ai-sdk/openai"]);
  assert.equal("maxContext" in AUTO_MODEL, false);
  assert.equal("compaction" in AUTO_MODEL, false);
  assert.equal("seals" in AUTO_MODEL, false);

  // An existing provider config may override the website (spread ...was wins).
  const overridden = { provider: { [PROVIDER_ID]: { website: "https://example.test/custom" } } };
  await plugin.config(overridden);
  assert.equal(overridden.provider[PROVIDER_ID].website, "https://example.test/custom");
  assert.equal(overridden.provider[PROVIDER_ID].name, "Swarm");

  assert.equal(plugin.auth.provider, PROVIDER_ID);
  assert.equal(plugin.auth.single, true);
  assert.equal(plugin.auth.methods.length, 1);
  const method = plugin.auth.methods[0];
  assert.equal(method.type, "api");
  assert.equal(method.keyless, true);
  assert.equal(method.label, "本机 Swarm（无需密钥）");
  assert.match(method.label, /无需密钥/);
  assert.deepEqual(method.labels, {
    zh: "本机 Swarm（无需密钥）",
    "zh-TW": "本機 Swarm（無需金鑰）",
    en: "Local Swarm (no API key)",
  });
  for (const [locale, text] of Object.entries(method.labels)) {
    assert.equal(typeof text, "string", `labels.${locale} must be a string`);
    assert.ok(text.trim().length > 0, `labels.${locale} must be non-empty`);
  }
  assert.deepEqual(method.authorize(), { type: "success", key: "local" });

  assert.equal(plugin.provider.id, PROVIDER_ID);
  const models = { auto: { name: "x" } };
  assert.equal(await plugin.provider.models({ models }), models);
});

test("keyless loader: no account returns {}, an account returns the sentinel fetch", async () => {
  const plugin = await SwarmPlugin({ magpie: {}, updateCheck: false }, {});
  assert.deepEqual(await plugin.auth.loader(async () => null), {});
  assert.deepEqual(await plugin.auth.loader(async () => undefined), {});
  assert.deepEqual(await plugin.auth.loader(async () => { throw new Error("not signed in"); }), {});

  const installed = await plugin.auth.loader(async () => ({ type: "api", key: "local" }));
  assert.equal(installed.baseURL, SENTINEL_BASE_URL);
  assert.equal(installed.apiKey, "local");
  assert.equal(typeof installed.fetch, "function");
});

test("plugin fetch without any configured mode refuses with the 400 contract instead of connecting anywhere", async () => {
  const plugin = await SwarmPlugin({ magpie: {}, updateCheck: false }, {});
  const installed = await plugin.auth.loader(async () => ({ type: "api", key: "local" }));
  const res = await installed.fetch("http://127.0.0.1:1/swarm/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-magpie-session": "s1" },
    body: JSON.stringify({ model: "swarm", stream: true, messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(res.status, 400);
  assert.equal(res.headers.get("x-should-retry"), "false");
  const body = await res.json();
  assert.equal(body.type, "error");
  assert.equal(body.error.code, "swarm_mode_not_configured");
  assert.match(body.error.message, /Swarm 还没有配置任何组合/);
  assert.match(body.error.message, /已配置的调用 id：无/);

  const badJson = await installed.fetch("http://127.0.0.1:1/swarm/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{not json",
  });
  assert.equal(badJson.status, 400);
});

// ---- data directory -------------------------------------------------------

test("plugin data dir is independent from the retired standalone-gateway directory", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-plugin-home-"));
  const legacy = path.join(home, ".retired-gateway");
  const db = pluginDbFile({ USERPROFILE: home });
  assert.equal(path.basename(db), "gateway-swarm.db");
  assert.equal(path.dirname(db), path.join(home, ".magpie-swarm"));
  const relative = path.relative(legacy, db);
  assert.ok(relative.startsWith("..") || path.isAbsolute(relative), `DB must not live under ${legacy}: ${db}`);
  assert.notEqual(pluginDataDir({ USERPROFILE: home }), legacy);
  assert.equal(pluginSamplesDir({ USERPROFILE: home }), path.join(pluginDataDir({ USERPROFILE: home }), "gateway-samples"));

  fs.rmSync(home, { recursive: true, force: true });

  const custom = path.resolve("D:/tmp/swarm-plugin-test");
  assert.equal(pluginDataDir({ SWARM_MAGPIE_DATA_DIR: custom }), custom);
  assert.equal(pluginDbFile({ SWARM_MAGPIE_DATA_DIR: custom }), path.join(custom, "gateway-swarm.db"));
});

// ---- routes ---------------------------------------------------------------

test("routes: qualified ids, routing-group refs and bare names split for the local gateway", () => {
  assert.deepEqual(splitMagpieModelId("dumate/kimi-k31"), {
    provider: "dumate",
    model: "kimi-k31",
    fullId: "dumate/kimi-k31",
  });
  assert.deepEqual(splitMagpieModelId("dumate/dm-auto-model/text.L0"), {
    provider: "dumate",
    model: "dm-auto-model/text.L0",
    fullId: "dumate/dm-auto-model/text.L0",
  });
  assert.deepEqual(splitMagpieModelId("no-slash"), { provider: "", model: "no-slash", fullId: "no-slash" });
  assert.deepEqual(splitMagpieModelId("Opus anywhere"), {
    provider: "",
    model: "Opus anywhere",
    fullId: "Opus anywhere",
  });
  assert.throws(() => splitMagpieModelId("dumate/"), /provider\/model 或路由组名/);
  assert.throws(() => splitMagpieModelId("/x"), /provider\/model 或路由组名/);
  assert.throws(() => splitMagpieModelId(""), /Magpie 模型 id/);

  const route = resolveMagpieRoute("dumate/kimi-k31", { env: {} });
  assert.equal(route.providerId, "magpie");
  assert.equal(route.modelId, "dumate/kimi-k31");
  assert.equal(route.provider, "dumate");
  assert.equal(route.model, "kimi-k31");
  assert.equal(route.baseUrl, MAGPIE_BASE_URL);
  assert.equal(route.baseUrl, "http://127.0.0.1:3425");
  assert.equal(route.apiKey, MAGPIE_API_KEY);
  assert.equal(route.role, "lead");
});

test("routes: MAGPIE_ADDR selects the gateway base URL with loopback normalization", () => {
  const base = (addr) => resolveMagpieBaseUrl({ env: addr === undefined ? {} : { MAGPIE_ADDR: addr } });
  assert.equal(base(undefined), MAGPIE_BASE_URL);
  assert.equal(base(""), MAGPIE_BASE_URL);
  assert.equal(base("   "), MAGPIE_BASE_URL);
  assert.equal(base("127.0.0.1:3499"), "http://127.0.0.1:3499");
  assert.equal(base("localhost:3500"), "http://localhost:3500");
  assert.equal(base("http://127.0.0.1:3499/"), "http://127.0.0.1:3499");
  assert.equal(base("0.0.0.0:3425"), "http://127.0.0.1:3425");
  assert.equal(base("[::]:3499"), "http://127.0.0.1:3499");
  assert.equal(base(":3499"), "http://127.0.0.1:3499");
  assert.equal(base("[::1]:3499"), "http://[::1]:3499");
  // Unsupported schemes, credentials, paths and malformed values keep the default.
  for (const bad of [
    "https://gateway.example",
    "user@127.0.0.1:3499",
    "127.0.0.1:3499/path",
    "127.0.0.1:3499?x=1",
    "not a host",
  ]) {
    assert.equal(base(bad), MAGPIE_BASE_URL, `MAGPIE_ADDR=${bad}`);
  }

  assert.equal(resolveMagpieRoute("dumate/kimi-k31", { env: { MAGPIE_ADDR: "127.0.0.1:3499" } }).baseUrl, "http://127.0.0.1:3499");
  assert.equal(resolveModelsUrl({ env: {} }), `${MAGPIE_BASE_URL}/v1/models`);
  assert.equal(resolveModelsUrl({ env: { MAGPIE_ADDR: "127.0.0.1:3499" } }), "http://127.0.0.1:3499/v1/models");

  // Magpie routing groups and bare model/group names are valid outbound refs.
  const group = resolveMagpieRoute("group/opus-anywhere", { env: {} });
  assert.equal(group.provider, "group");
  assert.equal(group.model, "opus-anywhere");
  assert.equal(group.modelId, "group/opus-anywhere");
  assert.equal(group.baseUrl, MAGPIE_BASE_URL);
  const bare = resolveMagpieRoute("Opus anywhere", { env: {} });
  assert.equal(bare.providerId, "magpie");
  assert.equal(bare.provider, "");
  assert.equal(bare.model, "Opus anywhere");
  assert.equal(bare.modelId, "Opus anywhere");
  assert.equal(bare.apiKey, MAGPIE_API_KEY);
  assert.equal(bare.role, "lead");
  const auto = resolveMagpieRoute("auto/glm-5.3:high[1m]", { env: {}, role: "worker" });
  assert.equal(auto.modelId, "auto/glm-5.3:high[1m]");
  assert.equal(auto.provider, "auto");
  assert.equal(auto.model, "glm-5.3:high[1m]");
  assert.equal(auto.role, "worker");
  assert.throws(() => resolveMagpieRoute("swarm", { env: {} }), /不能指向 swarm 自身/);
  assert.throws(() => resolveMagpieRoute("Swarm:high[1m]", { env: {} }), /不能指向 swarm 自身/);
  assert.throws(() => resolveMagpieRoute("Swarm/auto", { env: {} }), /不能指向 swarm 自身/);
  assert.throws(() => resolveMagpieRoute("weave", { env: {} }), /不能指向 swarm 自身/, "legacy weave provider id stays refused");
  assert.throws(() => resolveMagpieRoute("Weave:high[1m]", { env: {} }), /不能指向 swarm 自身/);
  assert.throws(() => resolveMagpieRoute("Weave/auto", { env: {} }), /不能指向 swarm 自身/);
  assert.throws(() => resolveMagpieRoute("fusion", { env: {} }), /不能指向 swarm 自身/, "legacy provider id stays refused");
  assert.throws(() => resolveMagpieRoute("Fusion/auto", { env: {} }), /不能指向 swarm 自身/);
});

test("routes: internal calls forward the incoming x-magpie-session when one is set", async () => {
  const seen = [];
  const callLlm = createMagpieCallLlm({
    callMessages: async ({ fetchImpl, route }) => {
      await fetchImpl("http://127.0.0.1:1/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: route.modelId }),
      });
      return { content: [] };
    },
    fetchImpl: async (_url, init) => {
      seen.push(init.headers);
      return { ok: true, status: 200, text: async () => "{}" };
    },
  });
  const route = resolveMagpieRoute("dumate/kimi-k31", { env: {} });
  await callLlm({ route });
  assert.equal(Object.keys(seen[0]).some((key) => key.toLowerCase() === "x-magpie-session"), false);
  await runWithMagpieSession("  sess-42  ", () => callLlm({ route }));
  assert.equal(seen[1]["x-magpie-session"], "sess-42");

  // An explicit transport header wins over the request context.
  const explicit = createMagpieCallLlm({
    callMessages: async ({ fetchImpl }) => {
      await fetchImpl("http://127.0.0.1:1/v1/messages", { headers: { "X-Magpie-Session": "own" } });
      return {};
    },
    fetchImpl: async (_url, init) => {
      seen.push(init.headers);
      return { ok: true, status: 200, text: async () => "{}" };
    },
  });
  await runWithMagpieSession("outer", () => explicit({ route }));
  assert.equal(seen[2]["X-Magpie-Session"], "own");

  // Contexts stay isolated across await and concurrent runs.
  const values = await Promise.all([
    runWithMagpieSession("a", async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return currentMagpieSession();
    }),
    runWithMagpieSession("b", async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return currentMagpieSession();
    }),
    (async () => currentMagpieSession())(),
  ]);
  assert.deepEqual(values, ["a", "b", ""]);
});

test("routes: createMagpieCallLlm asserts the sentinel before any HTTP write", async () => {
  let calls = 0;
  let fetches = 0;
  const callLlm = createMagpieCallLlm({
    callMessages: async () => {
      calls += 1;
      return { content: [] };
    },
    fetchImpl: async () => {
      fetches += 1;
      return { ok: true, status: 200, text: async () => "{}" };
    },
  });
  await assert.rejects(
    callLlm({ route: { providerId: "magpie", modelId: "swarm/auto", baseUrl: MAGPIE_BASE_URL, apiKey: MAGPIE_API_KEY } }),
    /lead\/worker 不能指向 swarm 自身/,
  );
  assert.equal(calls, 0);
  assert.equal(fetches, 0);

  const result = await callLlm({ route: resolveMagpieRoute("dumate/kimi-k31", { env: {} }) });
  assert.deepEqual(result, { content: [] });
  assert.equal(calls, 1);
});

// ---- session key priority -------------------------------------------------

test("session key: x-magpie-session header wins over metadata, digest is the fallback", () => {
  const headers = new Headers({ "x-magpie-session": "sess-42" });
  assert.equal(resolveSessionKey({ headers, body: { metadata: { session_id: "meta" } } }), "hdr:sess-42");
  assert.equal(
    resolveSessionKey({ headers: {}, body: { metadata: { session_id: "meta" } } }),
    "meta:meta",
  );
  const digest = resolveSessionKey({
    body: { system: "sys", messages: [{ role: "user", content: "hello" }] },
  });
  assert.match(digest, /^conv:[0-9a-f]{20}$/);
});

// ---- node:http transport --------------------------------------------------

test("createMagpieCallLlm speaks anthropic-messages over node:http, not global fetch", async (t) => {
  const http = await import("node:http");
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      seen.push({ url: req.url, apiKey: req.headers["x-api-key"], model: body.model, stream: body.stream });
      const message = {
        id: "msg_local",
        type: "message",
        role: "assistant",
        model: body.model,
        content: [{ type: "text", text: "local node:http answered" }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 4, output_tokens: 3 },
      };
      const raw = JSON.stringify(message);
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(raw) });
      res.end(raw);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("global fetch must not be used for outbound Swarm calls");
  };
  try {
    const callLlm = createMagpieCallLlm({
      callMessages: (await import("../gateway/llm.mjs")).callMessages,
    });
    const answer = await callLlm({
      route: {
        providerId: "magpie",
        modelId: "dumate/kimi-k31",
        baseUrl: `http://127.0.0.1:${port}`,
        apiKey: MAGPIE_API_KEY,
      },
      system: "sys",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 16,
    });
    assert.equal(answer.text, "local node:http answered");
    assert.deepEqual(answer.usage, { input_tokens: 4, output_tokens: 3 });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, "/v1/messages");
    assert.equal(seen[0].apiKey, MAGPIE_API_KEY);
    assert.equal(seen[0].model, "dumate/kimi-k31");
    assert.equal(seen[0].stream, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
