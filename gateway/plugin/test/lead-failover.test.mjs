// Lead-failover plugin tests (0.26.0 Swarm-only): the engine's effective route
// list and fuse (createSwarmEngine surface, the self-loop sentinel on
// fallbacks), the per-pair engine cache keying on the RESOLVED route list and
// the image-forwarding flag, and the engine-level REAL mapping — real
// gateway/llm.mjs callMessages over an injected fetchImpl, proving that an
// unreachable primary fails over to the fallback lead end to end.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import SwarmPlugin from "../index.mjs";
import { createSwarmEngine } from "../engine.mjs";
import { callMessages } from "../../llm.mjs";
import { createGatewayStore } from "../../store.mjs";

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-lead-failover-data-"));
const PREVIOUS_DATA_DIR = process.env.SWARM_MAGPIE_DATA_DIR;

before(() => {
  process.env.SWARM_MAGPIE_DATA_DIR = DATA_DIR;
});

after(() => {
  if (PREVIOUS_DATA_DIR === undefined) delete process.env.SWARM_MAGPIE_DATA_DIR;
  else process.env.SWARM_MAGPIE_DATA_DIR = PREVIOUS_DATA_DIR;
  try {
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  } catch {
    // Held handle — the OS temp dir cleanup takes care of it.
  }
});

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-lead-failover-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function memoryStore() {
  return createGatewayStore({ file: ":memory:" });
}

function waitFor(predicate, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error("waitFor timeout"));
      setTimeout(tick, 5);
    };
    tick();
  });
}

// ---- createSwarmEngine surface ---------------------------------------------

test("createSwarmEngine: the effective route list and the constant fuse reach the coordinator", () => {
  const store = memoryStore();
  const engine = createSwarmEngine({
    leadModels: ["dumate/kimi-k31", "glm/glm-4.7", "mini/max-m1"],
    workerModel: "workbuddy/hy4flash",
    store,
    callLlm: async () => ({ content: [] }),
    log: () => {},
  });
  try {
    const expected = ["dumate/kimi-k31", "glm/glm-4.7", "mini/max-m1"];
    assert.deepEqual(engine.leadRoutes.map((route) => route.modelId), expected);
    assert.equal(engine.leadRoute.modelId, "dumate/kimi-k31", "leadRoute stays the primary");
    assert.deepEqual(engine.coordinator.leadRoutes.map((route) => route.modelId), expected);
    assert.equal(engine.coordinator.leadRoute.modelId, "dumate/kimi-k31");
    assert.equal(engine.leadTimeoutMs, 180_000, "the constant fuse (0.23.0: no engine option)");
    assert.equal(engine.coordinator.leadTimeoutMs, 180_000);
  } finally {
    engine.close();
    store.close();
  }
});

test("createSwarmEngine: one leadModel means one route; the fuse is the 180 s constant", () => {
  const store = memoryStore();
  const single = createSwarmEngine({
    leadModel: "dumate/kimi-k31",
    workerModel: "workbuddy/hy4flash",
    store,
    callLlm: async () => ({ content: [] }),
    log: () => {},
  });
  try {
    assert.equal(single.leadRoutes.length, 1);
    assert.equal(single.leadRoute.modelId, "dumate/kimi-k31");
    assert.equal(single.leadTimeoutMs, 180_000, "the constant fuse");
  } finally {
    single.close();
    store.close();
  }
});

test("createSwarmEngine: a swarm fallback is refused at construction (self-loop sentinel)", () => {
  assert.throws(
    () =>
      createSwarmEngine({
        leadModels: ["dumate/kimi-k31", "swarm/auto"],
        workerModel: "workbuddy/hy4flash",
        store: memoryStore(),
        callLlm: async () => ({ content: [] }),
        log: () => {},
      }),
    (err) => err.code === "swarm_self_route" && /lead\/worker 不能指向 swarm 自身/.test(err.message),
  );
});

test("createSwarmEngine: a direct duplicate leadModels list collapses to one route", () => {
  const store = memoryStore();
  const engine = createSwarmEngine({
    leadModels: ["x/a", "x/a", "x/b", " x/a "],
    workerModel: "x/w",
    store,
    callLlm: async () => ({ content: [] }),
    log: () => {},
  });
  try {
    assert.deepEqual(engine.leadRoutes.map((route) => route.modelId), ["x/a", "x/b"]);
    assert.deepEqual(engine.coordinator.leadRoutes.map((route) => route.modelId), ["x/a", "x/b"]);
  } finally {
    engine.close();
    store.close();
  }
});

test("createSwarmEngine without any lead model keeps the configuration error", () => {
  assert.throws(
    () =>
      createSwarmEngine({
        workerModel: "workbuddy/hy4flash",
        store: memoryStore(),
        callLlm: async () => ({ content: [] }),
        log: () => {},
      }),
    /未配置 Lead/,
  );
});

// ---- engine cache keying (the old "retina" flag is gone since 0.26.1) --------

async function cacheKeyPlugin(t, { pairs, catalog }) {
  const dir = tempDir(t);
  const live = { pairs };
  const catalogFile = path.join(dir, "models.js");
  if (catalog) fs.writeFileSync(catalogFile, catalog, "utf8");
  const builds = [];
  const plugin = await SwarmPlugin(
    {
      magpie: { log() {}, option: (_provider, name) => live[name] },
      modelsCatalogFile: catalogFile,
      updateCheck: false,
      createEngine(options) {
        builds.push(options.config ?? null);
        return createSwarmEngine({ ...options, store: memoryStore(), callLlm: async () => ({ content: [] }) });
      },
    },
    {},
  );
  const installed = await plugin.auth.loader(async () => ({ type: "api", key: "local" }));
  const ask = async (session, model) => {
    const res = await installed.fetch("http://127.0.0.1:1/swarm/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-magpie-session": session },
      body: JSON.stringify({
        model,
        stream: false,
        messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_never_issued", content: "x" }] }],
      }),
    });
    return { status: res.status, body: await res.json() };
  };
  const editPairs = async (next) => {
    live.pairs = next;
    await plugin.provider.models({ models: {} });
  };
  return { plugin, builds, ask, editPairs, catalogFile };
}

const snapshotWith = (entries) =>
  `window.MAGPIE_SWARM_MODELS = ${JSON.stringify(entries.map(([id, input]) => ({ id, provider: id.split("/")[0], model: id.split("/")[1], name: id, context: 200_000, output: 8_192, input })))};\n`;

const KEYED_ID = "text-lead+vision-worker";
const KEYED_PAIRS = [{ lead: "x/text-lead", worker: "x/vision-worker" }];

test("(h) engineCacheKey: a pairs edit that leaves swarm's row alone never retires the engine", async (t) => {
  const catalog = snapshotWith([["x/text-lead", ["text"]], ["x/vision-worker", ["text", "image"]]]);
  const { plugin, builds, ask, editPairs } = await cacheKeyPlugin(t, { pairs: KEYED_PAIRS, catalog });

  assert.equal((await ask("key-h-1", KEYED_ID)).status, 200);
  assert.equal(builds.length, 1, "the first request builds swarm's engine");
  assert.deepEqual(
    builds[0],
    { leadTools: null, workerTools: null, workerMaxTokens: 8_192, verifierMaxTokens: 8_192 },
    "the tool ceilings and the catalog-derived role budgets reach the coordinator config (no imageForward since 0.26.1; no lead step/cooldown since 0.26.2)",
  );

  // A pairs edit that leaves this combo alone: an extra combo row (its own
  // derived id) the engine map never touches.
  await editPairs([...KEYED_PAIRS, { id: "extra", lead: "x/text-lead", worker: "x/text-lead" }]);
  assert.equal((await ask("key-h-2", KEYED_ID)).status, 200);
  assert.equal(builds.length, 1, "no rebuild: the effective key did not change");

  await plugin.config({});
  assert.equal((await ask("key-h-4", KEYED_ID)).status, 200);
  assert.equal(builds.length, 1, "config() must not retire it either");

  await plugin.dispose();
});

test("(h) engineCacheKey: a catalog modality flip no longer rebuilds the engine (no forwarding flag since 0.26.1)", async (t) => {
  const { plugin, builds, ask, catalogFile } = await cacheKeyPlugin(t, {
    pairs: KEYED_PAIRS,
    catalog: snapshotWith([["x/text-lead", ["text"]], ["x/vision-worker", ["text"]]]),
  });

  assert.equal((await ask("key-h-flip-1", KEYED_ID)).status, 200);
  assert.equal(builds.length, 1);

  // The flip changes the DECLARED modalities (provider.models) but not the
  // engine: Swarm behavior never depended on the worker's modality, the
  // forwarding flag is gone from the cache key, and the output windows (the
  // role budgets) stay unchanged.
  fs.writeFileSync(catalogFile, snapshotWith([["x/text-lead", ["text"]], ["x/vision-worker", ["text", "image"]]]), "utf8");
  assert.equal((await ask("key-h-flip-2", KEYED_ID)).status, 200);
  assert.equal(builds.length, 1, "the catalog modality flip does not rebuild the engine");

  assert.equal((await ask("key-h-flip-3", KEYED_ID)).status, 200);
  assert.equal(builds.length, 1);

  await plugin.dispose();
});

test("(h) engineCacheKey: a catalog output-window change rebuilds the engine (role budgets participate)", async (t) => {
  const { plugin, builds, ask, catalogFile } = await cacheKeyPlugin(t, {
    pairs: KEYED_PAIRS,
    catalog: snapshotWith([["x/text-lead", ["text"]], ["x/vision-worker", ["text", "image"]]]),
  });
  assert.equal((await ask("key-budget-1", KEYED_ID)).status, 200);
  assert.equal(builds.length, 1);
  const nextSnapshot = snapshotWith([["x/text-lead", ["text"]], ["x/vision-worker", ["text", "image"]]]).replace(
    /"output":8192/g,
    '"output":16384',
  );
  fs.writeFileSync(catalogFile, nextSnapshot, "utf8");
  assert.equal((await ask("key-budget-2", KEYED_ID)).status, 200);
  assert.equal(builds.length, 2, "a changed output window rebuilds the cached engine");
  assert.equal(builds[1].workerMaxTokens, 16_384);
  assert.equal(builds[1].verifierMaxTokens, 16_384);
  await plugin.dispose();
});

test("(i) the 0.22 strategy fields are ignored: the coordinator config carries the constants only", async (t) => {
  const { plugin, builds, ask } = await cacheKeyPlugin(t, {
    pairs: [
      {
        lead: "x/text-lead",
        worker: "x/vision-worker",
        leadContextBudgetBytes: 0,
        leadTimeoutMs: 5_000,
        leadCooldownMs: 0,
        maxLeadSteps: 2,
        leadTools: ["Read"],
        workerTools: ["Write"],
      },
    ],
    catalog: null,
  });
  assert.equal((await ask("aging-config-1", KEYED_ID)).status, 200);
  assert.equal(builds.length, 1);
  assert.deepEqual(
    builds[0],
    { leadTools: null, workerTools: null },
    "the legacy fields never reach the coordinator config",
  );
  await plugin.dispose();
});

// ---- engine-level REAL mapping over an injected fetchImpl ---------------------

function routingFetch(handlers) {
  const attempts = [];
  const fn = (url, init = {}) =>
    new Promise((resolve, reject) => {
      const body = JSON.parse(init.body);
      attempts.push(body.model);
      const handler = handlers[body.model];
      if (!handler) {
        reject(new Error(`unexpected outbound model ${body.model}`));
        return;
      }
      if (handler.kind === "hang") {
        init.signal.addEventListener("abort", () => reject(new Error("The operation was aborted")), { once: true });
        return;
      }
      if (handler.kind === "reject") {
        reject(new Error(handler.message ?? "connect ECONNREFUSED"));
        return;
      }
      const content = [{ type: "text", text: handler.text }];
      const message = {
        id: "msg_x",
        type: "message",
        role: "assistant",
        model: body.model,
        content,
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 2 },
      };
      resolve({ ok: true, status: 200, text: async () => JSON.stringify(message) });
    });
  fn.attempts = attempts;
  return fn;
}

function failoverEngine(fetch, extra = {}) {
  const store = memoryStore();
  const engine = createSwarmEngine({
    leadModels: ["x/primary", "x/fallback"],
    workerModel: "x/worker",
    store,
    callMessages,
    fetchImpl: fetch,
    leadTimeoutMs: 30_000,
    log: () => {},
    ...extra,
  });
  return { engine, store };
}

test("engine level: an unreachable primary fails over to the fallback lead and answers", async () => {
  const fetch = routingFetch({
    "x/primary": { kind: "reject", message: "connect ECONNREFUSED 127.0.0.1:3425" },
    "x/fallback": { kind: "answer", text: "备用 lead 的引擎级回答" },
  });
  const { engine, store } = failoverEngine(fetch);
  try {
    const response = await engine.respond({
      body: { model: "auto", stream: false, messages: [{ role: "user", content: "hi" }] },
      sessionKey: "engine-failover-1",
    });
    assert.equal(response.status, 200);
    const message = await response.json();
    assert.deepEqual(message.content, [{ type: "text", text: "备用 lead 的引擎级回答" }]);
    assert.deepEqual(fetch.attempts, ["x/primary", "x/fallback"]);
  } finally {
    engine.close();
    store.close();
  }
});