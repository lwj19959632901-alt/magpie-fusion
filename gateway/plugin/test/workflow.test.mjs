// 0.15 workflow switching (0.23.0 field set): pair-level workflow/
// workflowOptions schema, normalization/clamping, display names, the engine
// cache signature, engine dispatch, and the plugin's forwarding of the
// workflow fields into engine construction.
//
// Run with: node --test test/*.test.mjs (from gateway/plugin).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createFusionEngine } from "../engine.mjs";
import FusionPlugin from "../index.mjs";
import { createGatewayStore } from "../../store.mjs";
import {
  DEFAULT_WORKFLOW,
  WORKFLOWS,
  WORKFLOW_OPTION_SPECS,
  engineCacheKey,
  normalizeWorkflow,
  normalizeWorkflowOptions,
  pairDisplayName,
  resolveVerifierModel,
  resolveWorkflow,
  resolveWorkflowOptions,
  validatePair,
} from "../pairs.mjs";

const LEAD = "dumate/kimi-k31";
const WORKER = "workbuddy/hy4flash";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-workflow-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---- workflow name normalization / validation ------------------------------

test("workflow: default fusion, enum values, invalid falls back with a log", () => {
  assert.equal(DEFAULT_WORKFLOW, "fusion");
  assert.deepEqual([...WORKFLOWS], ["fusion", "swarm", "advisor"]);

  const lines = [];
  const log = (line) => lines.push(line);
  assert.equal(normalizeWorkflow(undefined, { log }), "fusion");
  assert.equal(normalizeWorkflow(null, { log }), "fusion");
  assert.equal(normalizeWorkflow("", { log }), "fusion");
  assert.equal(normalizeWorkflow("  ", { log }), "fusion");
  assert.equal(normalizeWorkflow(" swarm ", { log }), "swarm");
  assert.equal(normalizeWorkflow("advisor", { log }), "advisor");
  assert.equal(normalizeWorkflow("bogus", { log }), "fusion");
  assert.equal(normalizeWorkflow(7, { log }), "fusion");
  assert.ok(lines.some((line) => /workflow .* 不合法/.test(line)));
  assert.equal(lines.length, 2, "each invalid value logs once");

  // resolveWorkflow is the silent pure helper for already-loaded pairs.
  assert.equal(resolveWorkflow(undefined), "fusion");
  assert.equal(resolveWorkflow({ workflow: "swarm" }), "swarm");
  assert.equal(resolveWorkflow({ workflow: "nope" }), "fusion");
  assert.equal(resolveWorkflow({ workflow: 3 }), "fusion");
});

test("validatePair: fusion is the default and keeps the legacy shape byte-compatible", () => {
  const plain = validatePair({ id: "ok", lead: LEAD, worker: WORKER });
  assert.equal(plain.error, undefined);
  assert.deepEqual(plain.pair, { id: "ok", name: "Fusion · kimi-k31+hy4flash", lead: LEAD, worker: WORKER });
  assert.equal("workflow" in plain.pair, false, "fusion never writes the workflow key");
  assert.equal("workflowOptions" in plain.pair, false);

  const explicit = validatePair({ id: "ok", lead: LEAD, worker: WORKER, workflow: "fusion", workflowOptions: {} });
  assert.deepEqual(explicit.pair, { id: "ok", name: "Fusion · kimi-k31+hy4flash", lead: LEAD, worker: WORKER });

  const swarm = validatePair({ id: "sw", lead: LEAD, worker: WORKER, workflow: "swarm" });
  assert.equal(swarm.pair.workflow, "swarm");
  assert.equal(swarm.pair.name, "Swarm · kimi-k31+hy4flash");

  // 0.22.0: the custom `name` field is deleted — it is ignored, never kept.
  const advisor = validatePair({ id: "ad", lead: LEAD, worker: WORKER, workflow: "advisor", name: "My Advisor" });
  assert.equal(advisor.pair.workflow, "advisor");
  assert.equal(advisor.pair.name, "Advisor · kimi-k31+hy4flash");

  const invalid = validatePair({ id: "bad", lead: LEAD, worker: WORKER, workflow: "swarm2" });
  assert.match(invalid.error, /bad: workflow 必须是 fusion\/swarm\/advisor/);
  const nonString = validatePair({ id: "bad", lead: LEAD, worker: WORKER, workflow: 1 });
  assert.match(nonString.error, /workflow 必须是 fusion\/swarm\/advisor/);
  // Empty string counts as absent (fusion default), not an error.
  const empty = validatePair({ id: "ok", lead: LEAD, worker: WORKER, workflow: "  " });
  assert.equal(empty.error, undefined);
  assert.equal("workflow" in empty.pair, false);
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
      mode: "on_demand", // belongs to advisor, dropped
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

  const badValues = normalizeWorkflowOptions(
    "advisor",
    {
      mode: "sometimes",
      reviewEverySteps: "many",
      autoOnFailures: null,
      maxConsultations: 0,
      advisorTimeoutMs: 5,
    },
    { log },
  );
  assert.deepEqual(badValues, { maxConsultations: 0, advisorTimeoutMs: 10000 });
  assert.ok(lines.some((line) => /mode 必须是 on_demand\/proactive/.test(line)));
  assert.ok(lines.some((line) => /reviewEverySteps 不是数字/.test(line)));

  // A non-object is ignored; an absent object is {}.
  assert.deepEqual(normalizeWorkflowOptions("swarm", null), {});
  assert.deepEqual(normalizeWorkflowOptions("swarm", []), {});
  assert.deepEqual(normalizeWorkflowOptions("swarm", "x", { log }), {});
  assert.ok(lines.some((line) => /swarm workflowOptions 必须是对象/.test(line)));

  // Every spec range is a sane [min, max] pair.
  for (const [workflow, spec] of Object.entries(WORKFLOW_OPTION_SPECS)) {
    assert.ok(WORKFLOWS.includes(workflow));
    for (const [key, field] of Object.entries(spec)) {
      if (field.kind === "int") assert.ok(field.min <= field.max, `${workflow}.${key}`);
    }
  }
});

test("validatePair: workflowOptions validation, verifierModel rules, and emission", () => {
  const lines = [];
  const log = (line) => lines.push(line);
  const swarm = validatePair(
    {
      id: "sw",
      lead: LEAD,
      worker: WORKER,
      workflow: "swarm",
      workflowOptions: { maxWorkers: 9, verifierModel: "dumate/kimi-k31", unknownKey: 1 },
    },
    { log },
  );
  assert.equal(swarm.error, undefined);
  assert.equal(swarm.pair.workflow, "swarm");
  assert.deepEqual(swarm.pair.workflowOptions, { maxWorkers: 4, verifierModel: "dumate/kimi-k31" });
  assert.ok(lines.some((line) => /忽略未知字段 unknownKey/.test(line)));

  // Fusion supports workflowOptions.maxVerifierSteps without emitting workflow.
  const fusion = validatePair({ id: "fu", lead: LEAD, worker: WORKER, workflowOptions: { maxVerifierSteps: "99" } });
  assert.equal(fusion.error, undefined);
  assert.equal("workflow" in fusion.pair, false);
  assert.deepEqual(fusion.pair.workflowOptions, { maxVerifierSteps: 64 });

  // Empty/all-unknown workflowOptions are omitted entirely.
  const omitted = validatePair({ id: "om", lead: LEAD, worker: WORKER, workflow: "advisor", workflowOptions: { maxWorkers: 2 } });
  assert.equal(omitted.error, undefined);
  assert.equal("workflowOptions" in omitted.pair, false);

  // Non-object workflowOptions is refused.
  assert.match(
    validatePair({ id: "bad", lead: LEAD, worker: WORKER, workflowOptions: [] }).error,
    /workflowOptions 必须是对象/,
  );

  // Swarm verifierModel accepts qualified or bare routing-group refs, but not
  // malformed slash forms or fusion itself.
  const bareVerifier = validatePair({
    id: "bare-verifier",
    lead: LEAD,
    worker: WORKER,
    workflow: "swarm",
    workflowOptions: { verifierModel: "Opus anywhere" },
  });
  assert.equal(bareVerifier.error, undefined);
  assert.deepEqual(bareVerifier.pair.workflowOptions, { verifierModel: "Opus anywhere" });
  const groupVerifier = validatePair({
    id: "group-verifier",
    lead: LEAD,
    worker: WORKER,
    workflow: "swarm",
    workflowOptions: { verifierModel: "auto/glm-5.3:high[1m]" },
  });
  assert.equal(groupVerifier.error, undefined);
  assert.deepEqual(groupVerifier.pair.workflowOptions, { verifierModel: "auto/glm-5.3:high[1m]" });
  assert.equal(normalizeWorkflowOptions("swarm", { verifierModel: "Opus anywhere" }).verifierModel, "Opus anywhere");
  assert.equal("verifierModel" in normalizeWorkflowOptions("swarm", { verifierModel: "bare/" }), false);
  assert.match(
    validatePair({ id: "bad", lead: LEAD, worker: WORKER, workflow: "swarm", workflowOptions: { verifierModel: "bare/" } })
      .error,
    /verifierModel bare\/ 不是 provider\/model 或路由组名形式/,
  );
  assert.match(
    validatePair({
      id: "bad",
      lead: LEAD,
      worker: WORKER,
      workflow: "swarm",
      workflowOptions: { verifierModel: "weave/auto" },
    }).error,
    /verifierModel 不能指向 weave 自身/,
  );
  assert.match(
    validatePair({ id: "bad", lead: LEAD, worker: WORKER, workflow: "swarm", workflowOptions: { verifierModel: 5 } })
      .error,
    /verifierModel 必须是 provider\/model 或路由组名字符串/,
  );
  // Non-swarm workflows never carry a verifierModel field.
  const advisor = validatePair({
    id: "ad",
    lead: LEAD,
    worker: WORKER,
    workflow: "advisor",
    workflowOptions: { mode: "proactive", verifierModel: "bad" },
  });
  assert.equal(advisor.error, undefined);
  assert.deepEqual(advisor.pair.workflowOptions, { mode: "proactive" });
});

test("self-loop sentinel is case-insensitive for pair lead/worker and verifierModel", () => {
  assert.match(
    validatePair({ id: "l", lead: "Weave/auto", worker: WORKER }).error,
    /lead\/worker 不能指向 weave 自身/,
  );
  assert.match(
    validatePair({ id: "l", lead: "weave", worker: WORKER }).error,
    /lead\/worker 不能指向 weave 自身/,
  );
  assert.match(
    validatePair({ id: "l", lead: "fusion", worker: WORKER }).error,
    /lead\/worker 不能指向 weave 自身/,
  );
  assert.match(
    validatePair({ id: "l", lead: "Weave:high[1m]", worker: WORKER }).error,
    /lead\/worker 不能指向 weave 自身/,
  );
  assert.match(
    validatePair({ id: "w", lead: LEAD, worker: "WEAVE/auto" }).error,
    /lead\/worker 不能指向 weave 自身/,
  );
  assert.match(
    validatePair({
      id: "v",
      lead: LEAD,
      worker: WORKER,
      workflow: "swarm",
      workflowOptions: { verifierModel: "Weave/auto" },
    }).error,
    /verifierModel 不能指向 weave 自身/,
  );
  assert.match(
    validatePair({
      id: "v-suffix",
      lead: LEAD,
      worker: WORKER,
      workflow: "swarm",
      workflowOptions: { verifierModel: "weave:high[1m]" },
    }).error,
    /verifierModel 不能指向 weave 自身/,
  );
  const lines = [];
  const log = (line) => lines.push(line);
  // normalizeWorkflowOptions drops a mixed-case or suffixed bare self-ref on loose paths too.
  const loose = normalizeWorkflowOptions("swarm", { verifierModel: "WEAVE/auto" }, { log });
  assert.equal("verifierModel" in loose, false);
  assert.ok(lines.some((line) => /cannot|不能指向 weave 自身/.test(line)));
  const looseBare = normalizeWorkflowOptions("swarm", { verifierModel: "Weave:high[1m]" }, { log });
  assert.equal("verifierModel" in looseBare, false);
  assert.equal(normalizeWorkflowOptions("swarm", { verifierModel: "Opus anywhere" }).verifierModel, "Opus anywhere");
});

test("resolveWorkflowOptions / resolveVerifierModel tolerate hand-built pairs", () => {
  assert.deepEqual(resolveWorkflowOptions({}), {});
  assert.deepEqual(resolveWorkflowOptions({ workflow: "swarm", workflowOptions: { maxWorkers: 12, junk: 1 } }), {
    maxWorkers: 4,
  });
  assert.equal(resolveVerifierModel({ workflow: "swarm", workflowOptions: { verifierModel: " dumate/kimi-k31 " } }), "dumate/kimi-k31");
  assert.equal(resolveVerifierModel({ workflow: "swarm" }), "");
  assert.equal(resolveVerifierModel({ workflow: "advisor", workflowOptions: { verifierModel: "dumate/kimi-k31" } }), "");
  assert.equal(resolveVerifierModel({ workflow: "fusion", workflowOptions: { verifierModel: " dumate/verifier " } }), "dumate/verifier");
  // A pair without a workflow field defaults to fusion, so its verifier option resolves.
  assert.equal(resolveVerifierModel({ workflowOptions: { verifierModel: "dumate/kimi-k31" } }), "dumate/kimi-k31");
});

// ---- display names, overrides, cache key -----------------------------------

test("pairDisplayName: workflow prefixes, legacy default unchanged", () => {
  assert.equal(pairDisplayName(LEAD, WORKER), "Fusion · kimi-k31+hy4flash");
  assert.equal(pairDisplayName(LEAD, LEAD), "Fusion · kimi-k31");
  assert.equal(pairDisplayName(LEAD, WORKER, "swarm"), "Swarm · kimi-k31+hy4flash");
  assert.equal(pairDisplayName(LEAD, WORKER, "advisor"), "Advisor · kimi-k31+hy4flash");
  assert.equal(pairDisplayName(LEAD, WORKER, "bogus"), "Fusion · kimi-k31+hy4flash");
});

test("engineCacheKey: workflow and normalized workflowOptions participate", () => {
  const base = { id: "alpha", lead: "p/a", worker: "p/w" };
  const key = engineCacheKey(base);
  assert.equal(engineCacheKey({ ...base, workflow: "fusion" }), key, "explicit fusion equals default");
  assert.equal(
    engineCacheKey({ ...base, workflowOptions: { maxVerifierSteps: 500 } }),
    engineCacheKey({ ...base, workflowOptions: { maxVerifierSteps: 64 } }),
    "clamped equals explicit clamp",
  );
  assert.notEqual(engineCacheKey({ ...base, workflow: "swarm" }), key);
  assert.notEqual(engineCacheKey({ ...base, workflow: "advisor" }), key);
  assert.notEqual(
    engineCacheKey({ ...base, workflow: "swarm", workflowOptions: { maxWorkers: 2 } }),
    engineCacheKey({ ...base, workflow: "swarm", workflowOptions: { maxWorkers: 3 } }),
  );
  assert.notEqual(
    engineCacheKey({ ...base, workflow: "swarm", workflowOptions: { verifierModel: "p/v1" } }),
    engineCacheKey({ ...base, workflow: "swarm", workflowOptions: { verifierModel: "p/v2" } }),
  );
});

// ---- engine dispatch -------------------------------------------------------

const PROMPTS = Object.freeze({
  lead: "lead",
  worker: "worker",
  verifier: "verifier",
  compact: "compact",
  advisorMain: "advisor-main",
  advisor: "advisor",
  swarmCoordinator: "swarm-coordinator",
  swarmWorker: "swarm-worker",
  swarmVerifier: "swarm-verifier",
  digests: { lead: "l", worker: "w", verifier: "v", compact: "c" },
});

function dispatchHarness(t, overrides = {}, factoryKey = "coordinatorFactory") {
  const store = createGatewayStore({ file: ":memory:" });
  let seen = null;
  const engine = createFusionEngine({
    leadModel: "dumate/lead",
    workerModel: "workbuddy/worker",
    leadModels: ["dumate/lead", "dumate/fallback"],
    store,
    prompts: PROMPTS,
    callLlm: async () => {
      throw new Error("fake coordinator factories must not call the LLM");
    },
    log: () => {},
    [factoryKey](options) {
      seen = options;
      return { handleTurn: async () => {}, abortSession: () => {}, close: () => {} };
    },
    ...overrides,
  });
  t.after(() => engine.close());
  return { engine, seen: () => seen, store };
}

test("engine dispatch: fusion is the default and hands the Fusion coordinator the common surface", (t) => {
  const { engine, seen } = dispatchHarness(t);
  const options = seen();
  assert.equal(engine.workflow, "fusion");
  assert.deepEqual(engine.workflowOptions, {});
  assert.equal(options.leadRoute.role, "lead");
  assert.equal(options.leadRoute.modelId, "dumate/lead");
  assert.deepEqual(
    options.leadRoutes.map((route) => route.modelId),
    ["dumate/lead", "dumate/fallback"],
  );
  assert.equal(options.workerRoute.role, "worker");
  assert.equal(options.workerRoute.modelId, "workbuddy/worker");
  assert.equal(options.verifierRoute, options.workerRoute);
  assert.deepEqual(options.workflowOptions, {});
  assert.equal(typeof options.resolveRoute, "function");
  assert.equal(options.resolveRoute("dumate/sub", "swarm-worker").role, "swarm-worker");
  assert.equal(options.resolveRoute("dumate/sub", "swarm-worker").modelId, "dumate/sub");
  assert.equal(options.resolveRoute("Opus anywhere", "swarm-worker").provider, "");
  assert.equal(options.resolveRoute("Opus anywhere", "swarm-worker").model, "Opus anywhere");
  assert.equal(
    options.resolveRoute("auto/glm-5.3:high[1m]", "swarm-worker").modelId,
    "auto/glm-5.3:high[1m]",
  );
  assert.throws(
    () => options.resolveRoute("Weave:high[1m]", "swarm-worker"),
    (err) => err.code === "weave_self_route" && /weave 自身/.test(err.message),
  );
  assert.throws(
    () => options.resolveRoute("weave/auto", "swarm-worker"),
    (err) => err.code === "weave_self_route" && /weave 自身/.test(err.message),
  );
});

test("engine dispatch: advisor routes the worker slot as the tool-less advisor", (t) => {
  const { engine, seen } = dispatchHarness(
    t,
    { workflow: "advisor", workflowOptions: { mode: "proactive", maxWorkers: 2 } },
    "advisorFactory",
  );
  const options = seen();
  assert.equal(engine.workflow, "advisor");
  assert.deepEqual(engine.workflowOptions, { mode: "proactive" });
  assert.equal(options.leadRoute.role, "lead");
  assert.equal(options.workerRoute.role, "advisor");
  assert.equal(options.workerRoute.modelId, "workbuddy/worker");
  assert.deepEqual(options.workflowOptions, { mode: "proactive" });
  assert.equal(options.verifierRoute, options.workerRoute);
});

test("engine dispatch: swarm routes the optional verifier model through the self-loop sentinel", (t) => {
  const { engine, seen } = dispatchHarness(
    t,
    { workflow: "swarm", workflowOptions: { maxWorkers: 9, verifierModel: "dumate/verifier" } },
    "swarmFactory",
  );
  const options = seen();
  assert.equal(engine.workflow, "swarm");
  assert.deepEqual(engine.workflowOptions, { maxWorkers: 4, verifierModel: "dumate/verifier" });
  assert.equal(options.workerRoute.role, "worker");
  assert.equal(options.workerRoute.modelId, "workbuddy/worker");
  assert.equal(options.verifierRoute.role, "verifier");
  assert.equal(options.verifierRoute.modelId, "dumate/verifier");
  assert.notEqual(options.verifierRoute, options.workerRoute);
  assert.deepEqual(options.workflowOptions, { maxWorkers: 4, verifierModel: "dumate/verifier" });

  // Without an override the verifier reuses the default worker route.
  const plain = dispatchHarness(t, { workflow: "swarm" }, "swarmFactory");
  assert.equal(plain.seen().verifierRoute, plain.seen().workerRoute);
  assert.equal(plain.seen().verifierRoute.role, "worker");

  // An explicit weave/... verifier model is refused at construction.
  assert.throws(
    () =>
      createFusionEngine({
        leadModel: "dumate/lead",
        workflow: "swarm",
        verifierModel: "weave/auto",
        store: createGatewayStore({ file: ":memory:" }),
        prompts: PROMPTS,
        callLlm: async () => ({}),
        log: () => {},
      }),
    (err) => err.code === "weave_self_route" && /lead\/worker 不能指向 weave 自身/.test(err.message),
  );
});

test("engine dispatch: an unknown workflow fails loudly instead of silently running fusion", () => {
  assert.throws(
    () =>
      createFusionEngine({
        leadModel: "dumate/lead",
        workflow: "bogus",
        store: createGatewayStore({ file: ":memory:" }),
        prompts: PROMPTS,
        callLlm: async () => ({}),
        log: () => {},
      }),
    /workflow 不合法：.*bogus.*fusion\/swarm\/advisor/,
  );
});

// ---- plugin forwarding (index.mjs -> engine options) -----------------------

test("plugin: ensureEngine forwards workflow/workflowOptions/verifierModel and fusion maxVerifierSteps", async (t) => {
  const dir = tempDir(t);
  const captured = [];
  const plugin = await FusionPlugin(
    {
      magpie: {},
      modelsCatalogFile: path.join(dir, "models.js"),
      modelsCatalog: false,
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
          abortSession() {},
          close() {},
        };
      },
    },
    {
      pairs: [
        { id: "fusion", lead: LEAD, worker: WORKER, workflowOptions: { maxVerifierSteps: 20 } },
        {
          id: "swarm",
          lead: LEAD,
          worker: WORKER,
          workflow: "swarm",
          workflowOptions: { maxWorkers: 2, verifierModel: "dumate/verifier" },
        },
        { id: "advisor", lead: LEAD, worker: WORKER, workflow: "advisor", workflowOptions: { mode: "proactive" } },
      ],
    },
  );
  t.after(async () => {
    await plugin.dispose();
  });

  const config = {};
  await plugin.config(config);
  const models = config.provider.weave.models;
  // One registered model per configured, enabled mode (0.23.0).
  assert.deepEqual(Object.keys(models), ["fusion", "swarm", "advisor"]);
  assert.equal(models.fusion.name, "Fusion · kimi-k31+hy4flash");
  assert.equal(models.swarm.name, "Swarm · kimi-k31+hy4flash");
  assert.equal(models.advisor.name, "Advisor · kimi-k31+hy4flash");

  const installed = await plugin.auth.loader(async () => ({ type: "api", key: "local" }));
  const ask = (model) =>
    installed.fetch("http://127.0.0.1:1/weave/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content: "hi" }] }),
    });

  assert.equal((await ask("swarm")).status, 200);
  assert.equal((await ask("advisor")).status, 200);
  assert.equal((await ask("fusion")).status, 200);
  assert.equal(captured.length, 3, "one engine build per mode");

  const [sw, ad, fu] = captured;
  assert.equal(sw.workflow, "swarm");
  assert.deepEqual(sw.workflowOptions, { maxWorkers: 2, verifierModel: "dumate/verifier" });
  assert.equal(sw.verifierModel, "dumate/verifier");
  assert.equal("maxVerifierSteps" in sw.config, false, "swarm does not forward fusion's option");

  assert.equal(ad.workflow, "advisor");
  assert.deepEqual(ad.workflowOptions, { mode: "proactive" });
  assert.equal(ad.verifierModel, "");
  assert.equal("maxVerifierSteps" in ad.config, false);

  assert.equal(fu.workflow, "fusion");
  assert.deepEqual(fu.workflowOptions, { maxVerifierSteps: 20 });
  assert.equal(fu.verifierModel, "");
  assert.equal(fu.config.maxVerifierSteps, 20);
});

test("engine dispatch: fusion routes an optional verifier model the same way swarm does", (t) => {
  const { engine, seen } = dispatchHarness(
    t,
    { workflow: "fusion", workflowOptions: { verifierModel: "dumate/verifier" } },
    "coordinatorFactory",
  );
  const options = seen();
  assert.equal(engine.workflow, "fusion");
  assert.deepEqual(engine.workflowOptions, { verifierModel: "dumate/verifier" });
  assert.equal(options.verifierRoute.role, "verifier");
  assert.equal(options.verifierRoute.modelId, "dumate/verifier");
  assert.notEqual(options.verifierRoute, options.workerRoute);

  // Without the option the fusion verifier still follows the Worker route.
  const plain = dispatchHarness(t, { workflow: "fusion" }, "coordinatorFactory");
  assert.equal(plain.seen().verifierRoute, plain.seen().workerRoute);
});
