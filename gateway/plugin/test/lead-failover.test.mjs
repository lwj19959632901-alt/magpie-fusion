// Lead-failover plugin tests: the engine's effective route list and fuse
// (createFusionEngine surface, the self-loop sentinel on fallbacks), the
// per-pair engine cache keying on the RESOLVED route list (0.22.0: the list is
// the pair's own lead plus its EXPLICIT leadFallbacks — no cross-mode
// derivation), the engine-level REAL mapping —
// real gateway/llm.mjs callMessages over an injected fetchImpl, proving that
// an unreachable/aborted primary surfaces the right llm_* code end to end and
// that llm_aborted never fails over — and the Lead step budget
// (config.maxLeadSteps): the E17 deadlock was the hardcoded 8 the pair could
// not lift, so the cap is pinned at the engine layer AND at the plugin
// surface (a pair's maxLeadSteps must reach the coordinator config).
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import FusionPlugin from "../index.mjs";
import { createFusionEngine } from "../engine.mjs";
import { loadPairs } from "../pairs.mjs";
import { callMessages } from "../../llm.mjs";
import { createGatewayStore } from "../../store.mjs";

// The cache test builds real engines, so the plugin data dir (SQLite) must
// never be the operator's ~/.magpie-fusion.
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-lead-failover-data-"));
const PREVIOUS_DATA_DIR = process.env.FUSION_MAGPIE_DATA_DIR;

before(() => {
  process.env.FUSION_MAGPIE_DATA_DIR = DATA_DIR;
});

after(() => {
  if (PREVIOUS_DATA_DIR === undefined) delete process.env.FUSION_MAGPIE_DATA_DIR;
  else process.env.FUSION_MAGPIE_DATA_DIR = PREVIOUS_DATA_DIR;
  // Best effort: a plugin-surface engine cached by the cache test keeps its
  // SQLite handle until process exit, so on Windows the db file may still be
  // locked here. Leaving a temp dir behind is harmless; failing the run is not.
  try {
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  } catch {
    // Held handle — the OS temp dir cleanup takes care of it.
  }
});

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-lead-failover-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function usePairsFile(t, file) {
  const previous = process.env.FUSION_PAIRS_FILE;
  process.env.FUSION_PAIRS_FILE = file;
  t.after(() => {
    if (previous === undefined) delete process.env.FUSION_PAIRS_FILE;
    else process.env.FUSION_PAIRS_FILE = previous;
  });
}

function memoryStore() {
  return createGatewayStore({ file: ":memory:" });
}

/** A canned direct answer; the marker text proves the pair served the turn. */
function markerLlm(text = "fusion-lead-marker") {
  return async () => ({
    content: [{ type: "text", text }],
    text,
    toolUses: [],
    usage: { input_tokens: 1, output_tokens: 1 },
    stopReason: "end_turn",
  });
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

// ---- createFusionEngine surface ---------------------------------------------

test("createFusionEngine: the effective route list and the fuse reach the coordinator", () => {
  const store = memoryStore();
  const engine = createFusionEngine({
    leadModels: ["dumate/kimi-k31", "glm/glm-4.7", "mini/max-m1"],
    workerModel: "workbuddy/hy4flash",
    leadTimeoutMs: 240_000,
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
    assert.equal(engine.leadTimeoutMs, 240_000);
    assert.equal(engine.coordinator.leadTimeoutMs, 240_000);
  } finally {
    engine.close();
    store.close();
  }
});

test("createFusionEngine: one leadModel means one route; the fuse defaults to 180 s and clamps low values up to 5000 ms", () => {
  const store = memoryStore();
  const single = createFusionEngine({
    leadModel: "dumate/kimi-k31",
    workerModel: "workbuddy/hy4flash",
    store,
    callLlm: async () => ({ content: [] }),
    log: () => {},
  });
  try {
    assert.equal(single.leadRoutes.length, 1);
    assert.equal(single.leadRoute.modelId, "dumate/kimi-k31");
    assert.equal(single.leadTimeoutMs, 180_000, "the pair-level default fuse");
  } finally {
    single.close();
    store.close();
  }
  const clamped = createFusionEngine({
    leadModels: ["dumate/kimi-k31"],
    workerModel: "workbuddy/hy4flash",
    leadTimeoutMs: 100,
    store: memoryStore(),
    callLlm: async () => ({ content: [] }),
    log: () => {},
  });
  assert.equal(clamped.leadTimeoutMs, 5_000);
  clamped.close();
});

test("createFusionEngine: a fusion fallback is refused at construction (self-loop sentinel)", () => {
  assert.throws(
    () =>
      createFusionEngine({
        leadModels: ["dumate/kimi-k31", "weave/auto"],
        workerModel: "workbuddy/hy4flash",
        store: memoryStore(),
        callLlm: async () => ({ content: [] }),
        log: () => {},
      }),
    (err) => err.code === "weave_self_route" && /lead\/worker 不能指向 weave 自身/.test(err.message),
  );
});

test("createFusionEngine: a direct duplicate leadModels list collapses to one route", () => {
  const store = memoryStore();
  const engine = createFusionEngine({
    leadModels: ["x/a", "x/a", "x/b", " x/a "],
    workerModel: "x/w",
    store,
    callLlm: async () => ({ content: [] }),
    log: () => {},
  });
  try {
    // The coordinator's identity-based sticky filter would otherwise dial the
    // same route twice in one step.
    assert.deepEqual(engine.leadRoutes.map((route) => route.modelId), ["x/a", "x/b"]);
    assert.deepEqual(engine.coordinator.leadRoutes.map((route) => route.modelId), ["x/a", "x/b"]);
  } finally {
    engine.close();
    store.close();
  }
});

test("createFusionEngine without any lead model keeps the configuration error", () => {
  assert.throws(
    () =>
      createFusionEngine({
        workerModel: "workbuddy/hy4flash",
        store: memoryStore(),
        callLlm: async () => ({ content: [] }),
        log: () => {},
      }),
    /未配置 leadModel/,
  );
});

// ---- the engine cache keys on the RESOLVED route list ------------------------
//
// The key composition itself (the pair's OWN resolved routes + worker + image
// flag; another mode's lead change does NOT invalidate it — 0.22.0 removed the
// cross-mode derivation) is asserted directly in pairs.test.mjs. At the plugin
// surface the fix from the same batch changed what is observable: a malformed
// sibling lead is now SKIPPED at load, so it can no longer make an engine
// rebuild fail. This test pins that contagion fix end to end.

test("engine cache: a malformed sibling lead is skipped instead of poisoning this pair", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "pairs.json");
  const write = (pairs) =>
    fs.writeFileSync(file, JSON.stringify({ pairs }), "utf8");
  write([
    { id: "fusion", lead: "x/a", worker: "x/w" },
    { id: "swarm", workflow: "swarm", lead: "x/b", worker: "x/w" },
  ]);
  usePairsFile(t, file);
  const logLines = [];
  // pairsFeedFile redirects the pairs.js feed that provider.models() writes
  // beside panel.html at runtime; the plugin dir must stay untouched.
  // modelsCatalogFile does the same for the catalog snapshot: never read the
  // real .generated/models.js, whose windows drift with the live gateway.
  const plugin = await FusionPlugin(
    {
      magpie: { log: (line) => logLines.push(line) },
      pairsFeedFile: path.join(dir, "pairs-feed.js"),
      modelsCatalogFile: path.join(dir, "models.js"),
      createEngine: (options) =>
        createFusionEngine({ ...options, store: memoryStore(), callLlm: markerLlm() }),
    },
    {},
  );
  const installed = await plugin.auth.loader(async () => ({ type: "api", key: "local" }));
  // A body with an unregistered tool_result id reaches handleTurn (engine
  // construction already done); since the orphan-400 became a degrade, the
  // turn degrades into a fresh one answered by the fake — the marker text is
  // the "the pair still serves" proof, no network needed.
  const ask = async (session) => {
    const res = await installed.fetch("http://127.0.0.1:1/weave/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-magpie-session": session },
      body: JSON.stringify({
        model: "fusion",
        stream: false,
        messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_never_issued", content: "x" }] }],
      }),
    });
    return { status: res.status, body: await res.json() };
  };

  // 1) fusion's route list is exactly its own lead: the engine builds, the turn runs.
  const first = await ask("cache-1");
  assert.equal(first.status, 200);
  assert.equal(responseText(first.body), "fusion-lead-marker");
  assert.ok(
    logLines.some((line) => /orphaned tool_result/.test(line) && /toolu_never_issued/.test(line)),
    "the degrade must log the orphaned ids",
  );

  // 2) swarm's lead becomes a malformed slash ref. Swarm is SKIPPED at load
  //    (with a notice); fusion's route list is its own lead only (0.22.0: no
  //    cross-mode derivation), so fusion keeps serving. Before the fix this
  //    single bad entry made every derived pair fail to serve.
  write([
    { id: "fusion", lead: "x/a", worker: "x/w" },
    { id: "swarm", workflow: "swarm", lead: "no-slash-b/", worker: "x/w" },
  ]);
  const provider = { models: {} };
  await plugin.provider.models(provider);
  const second = await ask("cache-2");
  assert.equal(second.status, 200);
  assert.equal(responseText(second.body), "fusion-lead-marker", "the good pair must keep serving");
  assert.doesNotMatch(responseText(second.body), /no-slash-b/);
  assert.ok(
    logLines.some((line) => /no-slash-b\/ 不是 provider\/model 或路由组名形式/.test(line)),
    "the skip must be logged",
  );

  // 3) Repairing swarm's lead brings it back, and fusion still serves.
  write([
    { id: "fusion", lead: "x/a", worker: "x/w" },
    { id: "swarm", workflow: "swarm", lead: "x/b2", worker: "x/w" },
  ]);
  await plugin.provider.models(provider);
  const third = await ask("cache-3");
  assert.equal(third.status, 200);
  assert.equal(responseText(third.body), "fusion-lead-marker");
  const reloaded = loadPairs({ file });
  assert.deepEqual(reloaded.pairs.map((pair) => pair.id), ["fusion", "swarm"]);
});

// ---- image forwarding ("retina"): engine cache keying ------------------------

/**
 * A plugin whose engines are built by the REAL createFusionEngine, each build
 * recorded. `input.createEngine` is the test seam, so the build count is the
 * observable for "was this engine rebuilt?".
 */
async function retinaPlugin(t, { pairs, catalog }) {
  const dir = tempDir(t);
  const file = path.join(dir, "pairs.json");
  fs.writeFileSync(file, JSON.stringify({ pairs }), "utf8");
  usePairsFile(t, file);
  const catalogFile = path.join(dir, "models.js");
  if (catalog) fs.writeFileSync(catalogFile, catalog, "utf8");
  const builds = [];
  const plugin = await FusionPlugin(
    {
      magpie: { log() {} },
      pairsFeedFile: path.join(dir, "pairs-feed.js"),
      modelsCatalogFile: catalogFile,
      createEngine(options) {
        builds.push(options.config ?? null);
        return createFusionEngine({ ...options, store: memoryStore(), callLlm: async () => ({ content: [] }) });
      },
    },
    {},
  );
  const installed = await plugin.auth.loader(async () => ({ type: "api", key: "local" }));
  const ask = async (session, model) => {
    const res = await installed.fetch("http://127.0.0.1:1/weave/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-magpie-session": session },
      // An unregistered tool_result id reaches handleTurn (past engine
      // construction) and degrades into a fresh turn served by the fake — 200
      // with an empty message, still fully offline.
      body: JSON.stringify({
        model,
        stream: false,
        messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_never_issued", content: "x" }] }],
      }),
    });
    return { status: res.status, body: await res.json() };
  };
  const editPairs = async (next) => {
    fs.writeFileSync(file, JSON.stringify({ pairs: next }), "utf8");
    await plugin.provider.models({ models: {} });
  };
  return { plugin, builds, ask, editPairs, catalogFile };
}

const snapshotWith = (entries) =>
  `window.MAGPIE_FUSION_MODELS = ${JSON.stringify(entries.map(([id, input]) => ({ id, provider: id.split("/")[0], model: id.split("/")[1], name: id, context: 200_000, output: 8_192, input })))};\n`;

const RETINA_PAIRS = [
  { id: "fusion", lead: "x/text-lead", worker: "x/vision-worker" },
  { id: "swarm", workflow: "swarm", lead: "x/vision-worker", worker: "x/text-lead" },
];

test("(h) engineCacheKey: a pairs edit that does not change modality never retires the engine (flag identical at both call sites)", async (t) => {
  // Forwarding is ON for fusion (text Lead + vision Worker). The engine cache
  // key ends in the flag, and BOTH index.mjs call sites (ensureEngine and
  // retireReplacedEngines) must resolve it identically — if they disagreed,
  // every pairs refresh would retire the cached engine and the next request
  // would rebuild it.
  const catalog = snapshotWith([["x/text-lead", ["text"]], ["x/vision-worker", ["text", "image"]]]);
  const { plugin, builds, ask, editPairs } = await retinaPlugin(t, { pairs: RETINA_PAIRS, catalog });

  assert.equal((await ask("retina-h-1", "fusion")).status, 200);
  assert.equal(builds.length, 1, "the first request builds fusion's engine");
  assert.deepEqual(
    builds[0],
    { maxLeadSteps: 8, leadTools: null, workerTools: null, imageForward: true, leadCooldownMs: 60_000 },
    "the flag and the cooldown default reach the coordinator config",
  );

  // A pairs edit that leaves fusion's lead/worker (hence its modality) alone:
  // a duplicate fusion row (folds into the fusion slot and is dropped).
  // refreshPairsState -> retireReplacedEngines runs here.
  await editPairs([...RETINA_PAIRS, { id: "extra", lead: "x/text-lead", worker: "x/text-lead" }]);
  assert.equal((await ask("retina-h-2", "fusion")).status, 200);
  assert.equal(builds.length, 1, "no rebuild: both call sites agreed the flag is still true");

  // Changing the OTHER mode's fields (worker, maxLeadSteps, workerTools): same.
  await editPairs([
    { id: "fusion", lead: "x/text-lead", worker: "x/vision-worker" },
    { id: "swarm", workflow: "swarm", lead: "x/vision-worker", worker: "x/text-lead", maxLeadSteps: 4, workerTools: ["Read"] },
  ]);
  assert.equal((await ask("retina-h-3", "fusion")).status, 200);
  assert.equal(builds.length, 1, "still no rebuild for fusion");

  // config() refreshes pairs too (refreshPairsState(true)) — same invariant.
  await plugin.config({});
  assert.equal((await ask("retina-h-4", "fusion")).status, 200);
  assert.equal(builds.length, 1, "config() must not retire it either");

  await plugin.dispose();
});

test("(h) engineCacheKey: a modality flip in the catalog rebuilds the engine with the new flag", async (t) => {
  // Forwarding OFF at first (no snapshot) -> ON once the catalog lands: the
  // engine must be rebuilt, because the coordinator reads the flag at
  // construction. This is the case the key's trailing flag exists for.
  const { plugin, builds, ask, catalogFile } = await retinaPlugin(t, { pairs: RETINA_PAIRS, catalog: null });

  assert.equal((await ask("retina-h-flip-1", "fusion")).status, 200);
  assert.equal(builds.length, 1);
  assert.equal(builds[0].imageForward, false, "no snapshot: forwarding is off");

  fs.writeFileSync(catalogFile, snapshotWith([["x/text-lead", ["text"]], ["x/vision-worker", ["text", "image"]]]), "utf8");
  assert.equal((await ask("retina-h-flip-2", "fusion")).status, 200);
  assert.equal(builds.length, 2, "the catalog flip rebuilt the engine");
  assert.equal(builds[1].imageForward, true);

  // Steady state afterwards: the same request does not rebuild again.
  assert.equal((await ask("retina-h-flip-3", "fusion")).status, 200);
  assert.equal(builds.length, 2);

  await plugin.dispose();
});

test("(i) leadContextBudgetBytes: a configured 0 (off) reaches the coordinator config", async (t) => {
  // 0 is the aging off switch: a truthiness bug in the plumbing would drop it
  // and silently restore the 1 MB default. Unset pairs are covered by (h):
  // their config object keeps the pre-aging shape (the coordinator's own
  // default applies), so an explicit 0 is the case that must be forwarded.
  const { plugin, builds, ask } = await retinaPlugin(t, {
    pairs: [{ id: "fusion", lead: "x/text-lead", worker: "x/vision-worker", leadContextBudgetBytes: 0 }],
    catalog: null,
  });
  assert.equal((await ask("aging-config-1", "fusion")).status, 200);
  assert.equal(builds.length, 1);
  assert.equal(builds[0].leadContextBudgetBytes, 0);
  await plugin.dispose();
});

// ---- engine-level REAL mapping over an injected fetchImpl ---------------------

/**
 * A fetch keyed by the outbound request's model id (the body's `model` field),
 * speaking just enough of the fetch surface for llm.mjs callMessages:
 *   "reject"        -> the transport fails on its own (llm_upstream_unreachable)
 *   "hang"          -> never settles until the combined signal aborts
 *   "answer"        -> a complete anthropic message JSON (text content)
 *   "leadtools"     -> the same, with the caller-supplied content blocks
 */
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
      const content = handler.kind === "leadtools" ? handler.content : [{ type: "text", text: handler.text }];
      const message = {
        id: "msg_x",
        type: "message",
        role: "assistant",
        model: body.model,
        content,
        stop_reason: content.some((block) => block && block.type === "tool_use") ? "tool_use" : "end_turn",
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
  const engine = createFusionEngine({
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

test("engine level: a client abort surfaces llm_aborted and never fails over", async () => {
  const fetch = routingFetch({
    "x/primary": { kind: "hang" },
    "x/fallback": { kind: "answer", text: "must not be dialed" },
  });
  const lines = [];
  const { engine, store } = failoverEngine(fetch, { log: (line) => lines.push(line) });
  const controller = new AbortController();
  try {
    const pending = engine.respond({
      body: { model: "auto", stream: true, messages: [{ role: "user", content: "hi" }] },
      sessionKey: "engine-abort-1",
      signal: controller.signal,
    });
    await waitFor(() => fetch.attempts.length > 0, 1000);
    controller.abort();
    const response = await pending;
    if (response.body) {
      const reader = response.body.getReader();
      while (!(await reader.read()).done) {
        // Drain; the sink closes on abort.
      }
    }
    // The rejection reaches driveLead's catch asynchronously after the stream
    // has already closed, so wait for the log line instead of assuming it.
    await waitFor(() => lines.some((line) => /lead LLM error: LLM call aborted/.test(line)), 2000);
    assert.deepEqual(fetch.attempts, ["x/primary"], "llm_aborted must not dial the fallback");
    assert.equal(lines.some((line) => line.includes("lead failover")), false);
  } finally {
    engine.close();
    store.close();
  }
});

// ---- degraded (soft-throttle) responses trigger failover --------------------
//
// Real shape observed on weave/kimi31 (lead=dumate/kimi-k31) under rate
// limiting: HTTP 200, stop_reason "end_turn", content a single EMPTY thinking
// block — no text the client could ever read. textOf() correctly collects
// nothing, and none of the transport-level SWITCHABLE_LEAD_ERROR_CODES fire,
// so without the degraded signal the client sees a silent empty message. The
// engine must treat that shape like a switchable failure (lead_degraded
// receipt + next route) and only pass the empty response through when the LAST
// route is degraded too.

test("engine level: an empty-thinking primary (degraded) fails over and the fallback answers", async () => {
  const fetch = routingFetch({
    "x/primary": { kind: "leadtools", content: [{ signature: "", thinking: "", type: "thinking" }] },
    "x/fallback": { kind: "answer", text: "备用 lead 在软限流后接管" },
  });
  const lines = [];
  const { engine, store } = failoverEngine(fetch, { log: (line) => lines.push(line) });
  try {
    const response = await engine.respond({
      body: { model: "auto", stream: false, messages: [{ role: "user", content: "hi" }] },
      sessionKey: "engine-degraded-1",
    });
    assert.equal(response.status, 200);
    const message = await response.json();
    assert.deepEqual(message.content, [{ type: "text", text: "备用 lead 在软限流后接管" }]);
    assert.deepEqual(fetch.attempts, ["x/primary", "x/fallback"], "the degraded primary must dial the fallback");
    assert.ok(
      lines.some((line) => /lead failover magpie\/x\/primary → magpie\/x\/fallback/.test(line) && /degraded/.test(line)),
      "the failover log line names the degraded cause",
    );
    const task = store.listTasks(1)[0];
    const receipts = store.listReceipts(task.taskId, 20);
    const degraded = receipts.find((receipt) => receipt.kind === "lead_degraded");
    assert.ok(degraded, "a lead_degraded receipt is recorded");
    assert.equal(degraded.payload.from, "magpie/x/primary");
    assert.equal(degraded.payload.to, "magpie/x/fallback");
  } finally {
    engine.close();
    store.close();
  }
});

test("engine level: every route degraded passes the empty response through honestly (no fabrication, no error)", async () => {
  const fetch = routingFetch({
    "x/primary": { kind: "leadtools", content: [{ signature: "", thinking: "", type: "thinking" }] },
    "x/fallback": { kind: "leadtools", content: [] },
  });
  const { engine, store } = failoverEngine(fetch);
  try {
    const response = await engine.respond({
      body: { model: "auto", stream: false, messages: [{ role: "user", content: "hi" }] },
      sessionKey: "engine-degraded-2",
    });
    assert.equal(response.status, 200, "an all-degraded turn is not a 502");
    const message = await response.json();
    const text = responseText(message);
    assert.equal(text, "", "the empty content is passed through, never fabricated");
    assert.equal(message.stop_reason, "end_turn");
    assert.deepEqual(fetch.attempts, ["x/primary", "x/fallback"], "both routes were tried once");
    const task = store.listTasks(1)[0];
    const receipts = store.listReceipts(task.taskId, 20);
    assert.ok(receipts.some((receipt) => receipt.kind === "lead_degraded"));
    assert.equal(
      receipts.some((receipt) => receipt.kind === "lead_error"),
      false,
      "a degraded passthrough is not a lead error",
    );
  } finally {
    engine.close();
    store.close();
  }
});

test("engine level: a degraded PRIMARY never swallows llm_aborted — the abort still rethrows without failover", async () => {
  // Sequence per model: primary first answers degraded, then hangs; the client
  // aborts during the retry on the SAME route list. The abort must surface as
  // llm_aborted and must not dial further routes, even though a degraded
  // response was seen earlier in the same turn.
  const fetch = routingFetch({
    "x/primary": { kind: "leadtools", content: [{ signature: "", thinking: "", type: "thinking" }] },
    "x/fallback": { kind: "hang" },
  });
  const lines = [];
  const { engine, store } = failoverEngine(fetch, { log: (line) => lines.push(line) });
  const controller = new AbortController();
  try {
    const pending = engine.respond({
      body: { model: "auto", stream: true, messages: [{ role: "user", content: "hi" }] },
      sessionKey: "engine-degraded-abort-1",
      signal: controller.signal,
    });
    // Primary answered degraded -> the fallback (hang) is being dialed now.
    await waitFor(() => fetch.attempts.length >= 2, 1000);
    controller.abort();
    const response = await pending;
    if (response.body) {
      const reader = response.body.getReader();
      while (!(await reader.read()).done) {
        // Drain.
      }
    }
    await waitFor(() => lines.some((line) => /lead LLM error: LLM call aborted/.test(line)), 2000);
    assert.deepEqual(fetch.attempts, ["x/primary", "x/fallback"], "the abort stops the in-flight fallback call");
    const failoverLines = lines.filter((line) => line.includes("lead failover"));
    assert.equal(failoverLines.length, 1, "exactly one failover happened (the degraded one), never a second for the abort");
    assert.match(failoverLines[0], /degraded/, "the single failover was caused by the degraded primary");
    const task = store.listTasks(1)[0];
    const receipts = store.listReceipts(task.taskId, 20);
    assert.ok(receipts.some((receipt) => receipt.kind === "lead_degraded"));
    assert.equal(
      receipts.some((receipt) => receipt.kind === "lead_failover"),
      false,
      "no transport-failover receipt: the abort is the client's own stop",
    );
  } finally {
    engine.close();
    store.close();
  }
});

// ---- the Lead step budget (config.maxLeadSteps) ------------------------------
//
// The constructive deadlock from the E17 pair arm: a lead that keeps MIXING an
// orchestration tool with a client tool is refused whole-step
// (coordinator.mjs driveLead), every refusal eats one step of the segment
// budget, and that budget was a hardcoded 8 the pair could not lift. The cap
// is pair config now; these tests pin the engine-level wiring. The plugin-side
// wiring (pair field -> engine config) is pinned by the ensureEngine seam
// test at the bottom of this file.

/** A lead answer that mixes one fusion tool with one client tool: refused. */
function mixedLeadContent() {
  return [
    { type: "tool_use", id: "toolu_mix_state", name: "fusion_read_state", input: {} },
    { type: "tool_use", id: "toolu_mix_read", name: "Read", input: { file_path: "index.mjs" } },
  ];
}

function responseText(message) {
  return (Array.isArray(message.content) ? message.content : [])
    .filter((block) => block && block.type === "text")
    .map((block) => block.text)
    .join("");
}

test("engine level: config.maxLeadSteps caps the lead loop with task/paused(lead_step_limit)", async () => {
  const fetch = routingFetch({ "x/primary": { kind: "leadtools", content: mixedLeadContent() } });
  const { engine, store } = failoverEngine(fetch, { config: { maxLeadSteps: 2 } });
  try {
    const response = await engine.respond({
      body: { model: "auto", stream: false, messages: [{ role: "user", content: "hi" }] },
      sessionKey: "engine-cap-2",
    });
    assert.equal(response.status, 200);
    const text = responseText(await response.json());
    assert.match(text, /Lead 内部循环达到 2 步上限，本轮暂停/);
    assert.match(text, /步上限可通过组合配置调整/, "the neutral wording points at the pair field");
    assert.deepEqual(fetch.attempts, ["x/primary", "x/primary"], "exactly the 2-step budget was spent");
    const task = store.listTasks(1)[0];
    assert.equal(task.phase, "PAUSED");
    const paused = store.listEvents(task.taskId, 50).find((event) => event.type === "task/paused");
    assert.ok(paused, "task/paused is recorded");
    assert.equal(paused.payload.reason, "lead_step_limit");
  } finally {
    engine.close();
    store.close();
  }
});

test("engine level: a non-numeric or out-of-range config.maxLeadSteps keeps the guarded default", async () => {
  // Garbage falls back to the 8 default (coordinator.mjs's self-guard, the
  // engine-side twin of pairs.mjs DEFAULT_MAX_LEAD_STEPS).
  const garbage = routingFetch({ "x/primary": { kind: "leadtools", content: mixedLeadContent() } });
  const { engine: garbageEngine, store: garbageStore } = failoverEngine(garbage, {
    config: { maxLeadSteps: "soon" },
  });
  try {
    const response = await garbageEngine.respond({
      body: { model: "auto", stream: false, messages: [{ role: "user", content: "hi" }] },
      sessionKey: "engine-cap-garbage",
    });
    assert.equal(response.status, 200);
    assert.match(responseText(await response.json()), /达到 8 步上限/);
    assert.equal(garbage.attempts.length, 8, "the 8 default budget was spent");
  } finally {
    garbageEngine.close();
    garbageStore.close();
  }
  // 0 clamps up to 1: one refusal, then the pause.
  const zero = routingFetch({ "x/primary": { kind: "leadtools", content: mixedLeadContent() } });
  const { engine: zeroEngine, store: zeroStore } = failoverEngine(zero, { config: { maxLeadSteps: 0 } });
  try {
    const response = await zeroEngine.respond({
      body: { model: "auto", stream: false, messages: [{ role: "user", content: "hi" }] },
      sessionKey: "engine-cap-zero",
    });
    assert.equal(response.status, 200);
    assert.match(responseText(await response.json()), /达到 1 步上限/);
    assert.equal(zero.attempts.length, 1, "the clamped 1-step budget was spent");
  } finally {
    zeroEngine.close();
    zeroStore.close();
  }
});

test("plugin surface: a pair's maxLeadSteps reaches the engine config (ensureEngine wiring)", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "pairs.json");
  fs.writeFileSync(
    file,
    JSON.stringify({ pairs: [{ id: "fusion", lead: "x/a", worker: "x/w", maxLeadSteps: 2 }] }),
    "utf8",
  );
  usePairsFile(t, file);
  // input.engineOptions is the test seam for createFusionEngine options; the
  // pair-derived config must still flow when only store/callLlm are injected.
  const leadCalls = [];
  const callLlm = async () => {
    leadCalls.push(1);
    return {
      content: mixedLeadContent(),
      text: "",
      toolUses: mixedLeadContent(),
      usage: { input_tokens: 1, output_tokens: 1 },
      stopReason: "tool_use",
    };
  };
  const store = memoryStore();
  const plugin = await FusionPlugin(
    {
      magpie: { log: () => {} },
      pairsFeedFile: path.join(dir, "pairs-feed.js"),
      // Isolated catalog snapshot: the real .generated/models.js must not leak
      // live gateway windows into this test.
      modelsCatalogFile: path.join(dir, "models.js"),
      engineOptions: { store, callLlm },
    },
    {},
  );
  const installed = await plugin.auth.loader(async () => ({ type: "api", key: "local" }));
  const response = await installed.fetch("http://127.0.0.1:1/weave/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-magpie-session": "plugin-cap-1" },
    body: JSON.stringify({ model: "fusion", stream: false, messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(response.status, 200);
  const text = responseText(await response.json());
  assert.match(text, /Lead 内部循环达到 2 步上限，本轮暂停/);
  assert.equal(leadCalls.length, 2, "the PAIR's budget (not the 8 default) capped the loop");
  const task = store.listTasks(1)[0];
  assert.equal(task.phase, "PAUSED");
  const paused = store.listEvents(task.taskId, 50).find((event) => event.type === "task/paused");
  assert.ok(paused);
  assert.equal(paused.payload.reason, "lead_step_limit");
  // The cached engine holds the injected :memory: store for the rest of the
  // process; closing the store here is safe because no further request runs.
  store.close();
});
