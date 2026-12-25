// 0.26.0 Swarm-only workflow surface: pair-level workflow/workflowOptions
// schema, normalization/clamping, display names, the engine cache signature,
// engine dispatch, and the plugin's forwarding of the workflow fields into
// engine construction.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createSwarmEngine } from "../engine.mjs";
import SwarmPlugin from "../index.mjs";
import { createGatewayStore } from "../../store.mjs";
import { normalizeSwarmOptions } from "../../swarm.mjs";
import {
  DEFAULT_WORKFLOW,
  WORKFLOWS,
  WORKFLOW_OPTION_SPECS,
  engineCacheKey,
  normalizeWorkflow,
  normalizeWorkflowOptions,
  pairComboId,
  pairDisplayName,
  resolveVerifierModel,
  resolveWorkflow,
  resolveWorkflowOptions,
  validatePair,
} from "../pairs.mjs";
import { renderModelsJs, writeModelsFile } from "../models.mjs";

const LEAD = "dumate/kimi-k31";
const WORKER = "workbuddy/hy4flash";
const COMBO = pairComboId(LEAD, WORKER);

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-workflow-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---- workflow name normalization / validation ------------------------------

test("workflow: default swarm, enum values, invalid falls back with a log", () => {
  assert.equal(DEFAULT_WORKFLOW, "swarm");
  assert.deepEqual([...WORKFLOWS], ["swarm"]);
  const lines = [];
  const log = (line) => lines.push(line);
  assert.equal(normalizeWorkflow(undefined, { log }), "swarm");
  assert.equal(normalizeWorkflow(null, { log }), "swarm");
  assert.equal(normalizeWorkflow("", { log }), "swarm");
  assert.equal(normalizeWorkflow("  ", { log }), "swarm");
  assert.equal(normalizeWorkflow(" swarm ", { log }), "swarm");
  assert.equal(normalizeWorkflow("bogus", { log }), "swarm");
  assert.equal(normalizeWorkflow(7, { log }), "swarm");
  assert.ok(lines.some((line) => /workflow .* 不合法/.test(line)));
  assert.equal(lines.length, 2, "each invalid value logs once");
  assert.equal(resolveWorkflow(undefined), "swarm");
  assert.equal(resolveWorkflow({ workflow: "swarm" }), "swarm");
  assert.equal(resolveWorkflow({ workflow: "nope" }), "swarm");
  assert.equal(resolveWorkflow({ workflow: 3 }), "swarm");
});

test("validatePair: swarm is the default shape; workflowOptions validated and emitted", () => {
  const plain = validatePair({ id: "ok", lead: LEAD, worker: WORKER });
  assert.equal(plain.error, undefined);
  assert.deepEqual(plain.pair, { id: COMBO, name: "Swarm · kimi-k31+hy4flash", lead: LEAD, worker: WORKER });
  assert.equal("workflow" in plain.pair, false, "the default workflow is never written");
  assert.equal("workflowOptions" in plain.pair, false);

  const swarm = validatePair({ id: "sw", lead: LEAD, worker: WORKER, workflow: "swarm", workflowOptions: { maxWorkers: 9, verifierModel: "dumate/kimi-k31", unknownKey: 1 } });
  assert.equal(swarm.error, undefined);
  assert.deepEqual(swarm.pair.workflowOptions, { maxWorkers: 4, verifierModel: "dumate/kimi-k31" });

  const invalid = validatePair({ id: "bad", lead: LEAD, worker: WORKER, workflow: "swarm2" });
  assert.match(invalid.error, /workflow 必须是 swarm/);
  const empty = validatePair({ id: "ok", lead: LEAD, worker: WORKER, workflow: "  " });
  assert.equal(empty.error, undefined);
  assert.equal("workflow" in empty.pair, false);
  assert.match(validatePair({ id: "bad", lead: LEAD, worker: WORKER, workflowOptions: [] }).error, /workflowOptions 必须是对象/);
});

// ---- workflowOptions normalization -----------------------------------------

test("normalizeWorkflowOptions: known keys only, clamped, invalid logged and dropped", () => {
  const lines = [];
  const log = (line) => lines.push(line);
  const swarm = normalizeWorkflowOptions(
    "swarm",
    {
      maxWorkers: "9",
      verifierMode: "off",
      verifierModel: " dumate/kimi-k31 ",
      maxWorkerSteps: 0,
      maxReverify: 99,
      maxReworkRounds: "4",
      maxCoordinatorSteps: 10,
      mode: "on_demand", // not a swarm key, dropped
      extra: true,
    },
    { log },
  );
  assert.deepEqual(swarm, {
    maxWorkers: 4,
    verifierMode: "off",
    verifierModel: "dumate/kimi-k31",
    maxWorkerSteps: 1,
    maxReverify: 5,
    maxReworkRounds: 4,
    maxCoordinatorSteps: 10,
  });
  assert.ok(lines.some((line) => /忽略未知字段 mode/.test(line)));
  assert.ok(lines.some((line) => /忽略未知字段 extra/.test(line)));
  assert.ok(lines.some((line) => /maxWorkers 9 已钳制到 4/.test(line)));
  assert.ok(lines.some((line) => /maxWorkerSteps 0 已钳制到 1/.test(line)));
  assert.deepEqual(normalizeWorkflowOptions("swarm", null), {});
  assert.deepEqual(normalizeWorkflowOptions("swarm", []), {});
  assert.deepEqual(normalizeWorkflowOptions("swarm", "x", { log }), {});
  assert.ok(lines.some((line) => /swarm workflowOptions 必须是对象/.test(line)));
  for (const [workflow, spec] of Object.entries(WORKFLOW_OPTION_SPECS)) {
    assert.ok(WORKFLOWS.includes(workflow));
    for (const [key, field] of Object.entries(spec)) {
      if (field.kind === "int") assert.ok(field.min <= field.max, `${workflow}.${key}`);
    }
  }
});

test("self-loop sentinel is case-insensitive for pair lead/worker and verifierModel", () => {
  for (const self of ["Swarm/auto", "swarm", "weave", "fusion", "Weave:high[1m]", "Swarm:high[1m]"]) {
    assert.match(validatePair({ id: "l", lead: self, worker: WORKER }).error, /lead\/worker 不能指向 swarm 自身/, self);
  }
  assert.match(validatePair({ id: "w", lead: LEAD, worker: "SWARM/auto" }).error, /lead\/worker 不能指向 swarm 自身/);
  assert.match(
    validatePair({ id: "v", lead: LEAD, worker: WORKER, workflowOptions: { verifierModel: "Swarm/auto" } }).error,
    /verifierModel 不能指向 swarm 自身/,
  );
  const lines = [];
  const log = (line) => lines.push(line);
  const loose = normalizeWorkflowOptions("swarm", { verifierModel: "SWARM/auto" }, { log });
  assert.equal("verifierModel" in loose, false);
  const looseLegacy = normalizeWorkflowOptions("swarm", { verifierModel: "WEAVE/auto" }, { log });
  assert.equal("verifierModel" in looseLegacy, false);
  assert.equal(normalizeWorkflowOptions("swarm", { verifierModel: "Opus anywhere" }).verifierModel, "Opus anywhere");
});

test("resolveWorkflowOptions / resolveVerifierModel tolerate hand-built pairs", () => {
  assert.deepEqual(resolveWorkflowOptions({}), {});
  assert.deepEqual(resolveWorkflowOptions({ workflowOptions: { maxWorkers: 12, junk: 1 } }), { maxWorkers: 4 });
  assert.equal(resolveVerifierModel({ workflowOptions: { verifierModel: " dumate/kimi-k31 " } }), "dumate/kimi-k31");
  assert.equal(resolveVerifierModel({}), "");
});

// ---- display names, cache key ----------------------------------------------

test("pairDisplayName: Swarm prefix", () => {
  assert.equal(pairDisplayName(LEAD, WORKER), "Swarm · kimi-k31+hy4flash");
  assert.equal(pairDisplayName(LEAD, LEAD), "Swarm · kimi-k31");
  assert.equal(pairDisplayName(LEAD, WORKER, "swarm"), "Swarm · kimi-k31+hy4flash");
  assert.equal(pairDisplayName(LEAD, WORKER, "bogus"), "Swarm · kimi-k31+hy4flash");
});

test("engineCacheKey: workflow and normalized workflowOptions participate", () => {
  const base = { id: "alpha", lead: "p/a", worker: "p/w" };
  const key = engineCacheKey(base);
  assert.equal(engineCacheKey({ ...base, workflow: "swarm" }), key, "explicit swarm equals default");
  assert.notEqual(
    engineCacheKey({ ...base, workflowOptions: { maxWorkers: 2 } }),
    engineCacheKey({ ...base, workflowOptions: { maxWorkers: 3 } }),
  );
  assert.notEqual(
    engineCacheKey({ ...base, workflowOptions: { verifierModel: "p/v1" } }),
    engineCacheKey({ ...base, workflowOptions: { verifierModel: "p/v2" } }),
  );
});

// ---- engine dispatch -------------------------------------------------------

const PROMPTS = Object.freeze({
  swarmCoordinator: "swarm-coordinator",
  swarmWorker: "swarm-worker",
  swarmVerifier: "swarm-verifier",
  digests: { swarmCoordinator: "sc", swarmWorker: "sw", swarmVerifier: "sv" },
});

function dispatchHarness(t, overrides = {}) {
  const store = createGatewayStore({ file: ":memory:" });
  let seen = null;
  const engine = createSwarmEngine({
    leadModel: "dumate/lead",
    workerModel: "workbuddy/worker",
    leadModels: ["dumate/lead", "dumate/fallback"],
    store,
    prompts: PROMPTS,
    callLlm: async () => {
      throw new Error("fake coordinator factories must not call the LLM");
    },
    log: () => {},
    swarmFactory(options) {
      seen = options;
      return { handleTurn: async () => {}, abortSession: () => {}, close: () => {} };
    },
    ...overrides,
  });
  t.after(() => engine.close());
  return { engine, seen: () => seen, store };
}

test("engine dispatch: swarm is the default and hands the Swarm coordinator the common surface", (t) => {
  const { engine, seen } = dispatchHarness(t);
  const options = seen();
  assert.equal(engine.workflow, "swarm");
  assert.deepEqual(engine.workflowOptions, {});
  assert.equal(options.leadRoute.role, "lead");
  assert.equal(options.leadRoute.modelId, "dumate/lead");
  assert.deepEqual(options.leadRoutes.map((route) => route.modelId), ["dumate/lead", "dumate/fallback"]);
  assert.equal(options.workerRoute.role, "worker");
  assert.equal(options.workerRoute.modelId, "workbuddy/worker");
  assert.equal(options.verifierRoute, options.workerRoute);
  assert.deepEqual(options.workflowOptions, {});
  assert.equal(typeof options.resolveRoute, "function");
  assert.equal(options.resolveRoute("dumate/sub", "swarm-worker").role, "swarm-worker");
  assert.throws(
    () => options.resolveRoute("swarm/auto", "swarm-worker"),
    (err) => err.code === "swarm_self_route" && /swarm 自身/.test(err.message),
  );
});

test("WORKFLOW_OPTION_SPECS.swarm and normalizeSwarmOptions share one key set and clamp range", () => {
  const specKeys = Object.keys(WORKFLOW_OPTION_SPECS.swarm).sort();
  const normalized = normalizeSwarmOptions({});
  assert.deepEqual(specKeys, Object.keys(normalized).sort());
  for (const [key, field] of Object.entries(WORKFLOW_OPTION_SPECS.swarm)) {
    if (field.kind === "int") {
      assert.equal(normalizeSwarmOptions({ [key]: field.min - 1 })[key], field.min, `${key} min clamp`);
      assert.equal(normalizeSwarmOptions({ [key]: field.max + 1 })[key], field.max, `${key} max clamp`);
    }
    if (field.kind === "enum") {
      assert.ok(field.values.includes(normalized[key]), `${key} default ${normalized[key]} is in spec values`);
    }
  }
});

test("engine dispatch: swarm routes the optional verifier model through the self-loop sentinel", (t) => {
  const { engine, seen } = dispatchHarness(t, { workflowOptions: { maxWorkers: 9, verifierModel: "dumate/verifier" } });
  const options = seen();
  assert.equal(engine.workflow, "swarm");
  assert.deepEqual(engine.workflowOptions, { maxWorkers: 4, verifierModel: "dumate/verifier" });
  assert.equal(options.verifierRoute.role, "verifier");
  assert.equal(options.verifierRoute.modelId, "dumate/verifier");
  assert.notEqual(options.verifierRoute, options.workerRoute);
  const plain = dispatchHarness(t, {});
  assert.equal(plain.seen().verifierRoute, plain.seen().workerRoute);
  assert.throws(
    () =>
      createSwarmEngine({
        leadModel: "dumate/lead",
        verifierModel: "swarm/auto",
        store: createGatewayStore({ file: ":memory:" }),
        prompts: PROMPTS,
        callLlm: async () => ({}),
        log: () => {},
      }),
    (err) => err.code === "swarm_self_route" && /lead\/worker 不能指向 swarm 自身/.test(err.message),
  );
});

test("engine dispatch: an unknown workflow fails loudly instead of silently running swarm", () => {
  assert.throws(
    () =>
      createSwarmEngine({
        leadModel: "dumate/lead",
        workflow: "bogus",
        store: createGatewayStore({ file: ":memory:" }),
        prompts: PROMPTS,
        callLlm: async () => ({}),
        log: () => {},
      }),
    /workflow 不合法：.*bogus.*swarm/,
  );
});

// ---- plugin forwarding (index.mjs -> engine options) -----------------------

test("plugin: ensureEngine forwards workflow/workflowOptions/verifierModel for the single swarm mode", async (t) => {
  const dir = tempDir(t);
  const captured = [];
  const plugin = await SwarmPlugin(
    {
      magpie: {},
      modelsCatalogFile: path.join(dir, "models.js"),
      modelsCatalog: false,
      updateCheck: false,
      createEngine(options) {
        captured.push(options);
        return {
          respond: async () =>
            Response.json({ type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } }),
          abortSession() {},
          close() {},
        };
      },
    },
    {
      pairs: [
        { lead: LEAD, worker: WORKER, workflowOptions: { maxWorkers: 2, verifierModel: "dumate/verifier" } },
      ],
    },
  );
  t.after(async () => {
    await plugin.dispose();
  });
  const config = {};
  await plugin.config(config);
  const models = config.provider.swarm.models;
  assert.deepEqual(Object.keys(models), [COMBO]);
  assert.equal(models[COMBO].name, "Swarm · kimi-k31+hy4flash");

  const installed = await plugin.auth.loader(async () => ({ type: "api", key: "local" }));
  const res = await installed.fetch("http://127.0.0.1:1/swarm/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: COMBO, stream: false, messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(res.status, 200);
  assert.equal(captured.length, 1, "one engine build for the single mode");
  const [sw] = captured;
  assert.equal(sw.workflow, "swarm");
  assert.deepEqual(sw.workflowOptions, { maxWorkers: 2, verifierModel: "dumate/verifier" });
  assert.equal(sw.verifierModel, "dumate/verifier");
});

test("plugin: ensureEngine passes localUsageStats:true by default and engineOptions can still override it", async (t) => {
  const buildPlugin = async (engineOptions) => {
    const dir = tempDir(t);
    const captured = [];
    const plugin = await SwarmPlugin(
      {
        magpie: {},
        modelsCatalogFile: path.join(dir, "models.js"),
        modelsCatalog: false,
        updateCheck: false,
        ...(engineOptions ? { engineOptions } : {}),
        createEngine(options) {
          captured.push(options);
          return {
            respond: async () =>
              Response.json({
                type: "message",
                role: "assistant",
                content: [{ type: "text", text: "ok" }],
                usage: { input_tokens: 1, output_tokens: 1 },
              }),
            close() {},
          };
        },
      },
      { pairs: [{ lead: LEAD, worker: WORKER, workflow: "swarm" }] },
    );
    t.after(async () => {
      await plugin.dispose();
    });
    const installed = await plugin.auth.loader(async () => ({ type: "api", key: "local" }));
    const res = await installed.fetch("http://127.0.0.1:1/swarm/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: COMBO, stream: false, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res.status, 200);
    return captured[0];
  };
  const byDefault = await buildPlugin(null);
  assert.equal(byDefault.localUsageStats, true, "production plugin opts into local SQLite usage stats");
  const overridden = await buildPlugin({ localUsageStats: false });
  assert.equal(overridden.localUsageStats, false, "input.engineOptions still overrides the default");
});

test("plugin: engine construction wires a LIVE catalog reader so override-model output budgets follow catalog rewrites", async (t) => {
  const dir = tempDir(t);
  const modelsFile = path.join(dir, "models.js");
  writeModelsFile(modelsFile, renderModelsJs([{ id: "dumate/override", output: 4000 }]));
  const captured = [];
  const plugin = await SwarmPlugin(
    {
      magpie: {},
      modelsCatalogFile: modelsFile,
      modelsCatalog: false,
      updateCheck: false,
      createEngine(options) {
        captured.push(options);
        return {
          respond: async () =>
            Response.json({
              type: "message",
              role: "assistant",
              content: [{ type: "text", text: "ok" }],
              usage: { input_tokens: 1, output_tokens: 1 },
            }),
          close() {},
        };
      },
    },
    { pairs: [{ lead: LEAD, worker: WORKER, workflow: "swarm" }] },
  );
  t.after(async () => {
    await plugin.dispose();
  });
  const installed = await plugin.auth.loader(async () => ({ type: "api", key: "local" }));
  const res = await installed.fetch("http://127.0.0.1:1/swarm/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: COMBO, stream: false, messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(res.status, 200);
  assert.equal(captured.length, 1, "one engine build for the single mode");
  const resolver = captured[0].resolveOutputLimit;
  assert.equal(typeof resolver, "function", "index.mjs wires the engine's resolveOutputLimit seam");
  assert.equal(resolver("dumate/override"), 4000, "the resolver reads the catalog snapshot");
  assert.equal(resolver("p/unknown"), null, "no catalog entry -> null (engine falls back)");

  // A catalog rewrite is picked up through the SAME engine's resolver (the
  // stat-gated snapshot changes): an override model's output budget is live,
  // no engine rebuild needed.
  writeModelsFile(modelsFile, renderModelsJs([{ id: "dumate/override", output: 64000 }]));
  assert.equal(resolver("dumate/override"), 64000, "override-model budget follows the rewritten catalog");
  assert.equal(captured.length, 1, "the live read never triggered an engine rebuild");
});