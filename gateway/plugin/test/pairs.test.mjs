// Magpie plugin pair tests (0.26.0, Swarm-only): options.pairs is the ONLY
// source of truth (loadPairs), the one admission rule engine and panel share
// (strictSwarmFilter), pair validation/sanitizing, the mode refusal contract
// (resolveModePair), display names, workflowOptions normalization,
// catalog-derived limits and modalities, image forwarding, the engine cache
// key, and the built-in strategy constants.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_CONTEXT_LIMIT,
  DEFAULT_LEAD_TIMEOUT_MS,
  DEFAULT_OUTPUT_LIMIT,
  MAX_CONTEXT_LIMIT,
  MAX_OUTPUT_LIMIT,
  MIN_CONTEXT_LIMIT,
  MIN_OUTPUT_LIMIT,
  MODE_ERROR_CODE,
  SWARM_DATA_DIRNAME,
  WORKFLOWS,
  WORKFLOW_OPTION_SPECS,
  catalogEntryFor,
  engineCacheKey,
  swarmDataDir,
  isPairEnabled,
  isQualifiedModelId,
  isRoutableModelId,
  isRoutingGroupRef,
  isSwarmSelfRef,
  loadPairs,
  normalizeContextLimit,
  normalizeOutputLimit,
  normalizePairId,
  normalizeWorkflow,
  normalizeWorkflowOptions,
  pairDisplayName,
  resolveContextLimit,
  resolveInputModalities,
  resolveLeadRoutes,
  resolveLeadTimeoutMs,
  resolveLeadTools,
  resolveMaxContext,
  resolveModePair,
  resolveModelOutputLimit,
  resolveOutputLimit,
  resolvePairWorkerTools,
  resolveRoleOutputBudgets,
  resolveVerifierModel,
  resolveWorkflow,
  resolveWorkflowOptions,
  sanitizePairs,
  servedPairs,
  strictSwarmFilter,
  stripRoutingGroupRefSuffix,
  validatePair,
  validatePairEntries,
} from "../pairs.mjs";

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LEAD = "dumate/kimi-k31";
const WORKER = "workbuddy/hy4flash";

function collectLog() {
  const lines = [];
  return [lines, (line) => lines.push(line)];
}

// ---- validatePair ----------------------------------------------------------

test("validatePair: a minimal swarm row derives the call id from the model combination", () => {
  const { pair, error } = validatePair({ lead: LEAD, worker: WORKER });
  assert.equal(error, undefined);
  assert.deepEqual(pair, { id: "kimi-k31+hy4flash", name: "Swarm · kimi-k31+hy4flash", lead: LEAD, worker: WORKER });
  const explicit = validatePair({ lead: LEAD, worker: WORKER, workflow: "swarm" }).pair;
  assert.equal(explicit.name, "Swarm · kimi-k31+hy4flash");
  const named = validatePair({ lead: LEAD, worker: WORKER, name: "My Combo" }).pair;
  assert.equal(named.name, "Swarm · kimi-k31+hy4flash");
  // 0.28.0: a raw id on an options row is ignored — the id is always derived.
  const legacy = validatePair({ id: "swarm", lead: LEAD, worker: WORKER }).pair;
  assert.equal(legacy.id, "kimi-k31+hy4flash");
  const same = validatePair({ lead: LEAD, worker: LEAD }).pair;
  assert.equal(same.id, "kimi-k31", "same-model collapses the +worker part");
});

test("validatePair: bad shapes refuse — non-object, empty or malformed lead/worker, underivable id", () => {
  for (const raw of [null, undefined, 42, "x", []]) {
    assert.match(validatePair(raw).error, /条目必须是对象/);
  }
  assert.match(validatePair({ lead: "", worker: WORKER }).error, /lead 必须是非空模型 id/);
  assert.match(validatePair({ lead: LEAD, worker: "  " }).error, /worker 必须是非空模型 id/);
  assert.match(validatePair({ lead: "dumate/", worker: WORKER }).error, /lead dumate\/ 不是 provider\/model 或路由组名形式/);
  assert.match(validatePair({ lead: LEAD, worker: "/x" }).error, /worker \/x 不是 provider\/model 或路由组名形式/);
  assert.equal(validatePair({ lead: "p/a b", worker: WORKER }).pair.id, "a-b+hy4flash", "invalid chars collapse to -");
  assert.match(validatePair({ lead: "p/" + "x".repeat(40), worker: "p/" + "y".repeat(30) }).error, /不能作为调用 id/, "an over-long combo breaks the derived id");
  assert.ok(validatePair({ lead: "opus-anywhere", worker: "Opus anywhere" }).pair);
  assert.ok(validatePair({ lead: "group/team-pool", worker: "auto/glm-5.3" }).pair);
});

test("validatePair: swarm self-loops refuse (swarm and the legacy weave/fusion provider segments)", () => {
  for (const self of [
    "swarm/auto",
    "weave/auto",
    "fusion/x",
    "swarm",
    "weave",
    "fusion",
    "swarm:high",
    "weave:high",
    "fusion:high[1m]",
  ]) {
    assert.match(validatePair({ id: "t", lead: self, worker: WORKER }).error, /不能指向 swarm 自身/, self);
    assert.match(validatePair({ id: "t", lead: LEAD, worker: self }).error, /不能指向 swarm 自身/, self);
  }
  for (const self of ["swarm/auto", "weave/auto", "fusion/x", "swarm", "weave", "fusion"]) {
    assert.equal(isSwarmSelfRef(self), true, self);
  }
  assert.equal(isSwarmSelfRef("dumate/kimi-k31"), false);
});

test("validatePair: workflow must be swarm when present", () => {
  assert.match(validatePair({ lead: LEAD, worker: WORKER, workflow: "bogus" }).error, /workflow 必须是 swarm/);
  assert.match(validatePair({ lead: LEAD, worker: WORKER, workflow: 42 }).error, /workflow 必须是/);
  assert.equal(validatePair({ lead: LEAD, worker: WORKER, workflow: "  " }).pair.workflow, undefined);
});

test("validatePair: enabled is a strict boolean; only false is carried", () => {
  const off = validatePair({ lead: LEAD, worker: WORKER, enabled: false }).pair;
  assert.equal(off.enabled, false);
  const on = validatePair({ lead: LEAD, worker: WORKER, enabled: true }).pair;
  assert.equal("enabled" in on, false, "enabled is the default shape");
  assert.match(validatePair({ lead: LEAD, worker: WORKER, enabled: "yes" }).error, /enabled 必须是 true 或 false/);
});

test("validatePair: the 0.22 strategy fields are ignored, never carried into the pair", () => {
  const legacy = {
    id: "swarm",
    lead: LEAD,
    worker: WORKER,
    leadFallbacks: ["p/fb"],
    leadTimeoutMs: 5_000,
    maxLeadSteps: 3,
    leadCooldownMs: 5,
    leadContextBudgetBytes: 5,
    leadTools: ["read"],
    workerTools: ["write"],
    clientLabel: "my-client",
    contextLimit: 4_000,
    outputLimit: 999_999,
  };
  const { pair, error } = validatePair(legacy);
  assert.equal(error, undefined);
  assert.deepEqual(Object.keys(pair).sort(), ["id", "lead", "name", "worker"], "only the canonical fields survive");
});

// ---- sanitizePairs / validatePairEntries --------------------------------------

test("sanitizePairs: bad entries are skipped+logged, duplicate combos keep the first", () => {
  const [lines, log] = collectLog();
  const pairs = sanitizePairs(
    [
      { lead: LEAD, worker: WORKER },
      "bad",
      { lead: LEAD, worker: WORKER },
      { lead: "p/other", worker: WORKER },
    ],
    { log },
  );
  assert.deepEqual(pairs.map((pair) => [pair.id, pair.lead]), [
    ["kimi-k31+hy4flash", LEAD],
    ["other+hy4flash", "p/other"],
  ]);
  assert.ok(lines.some((line) => /跳过一条：条目必须是对象/.test(line)));
  assert.ok(lines.some((line) => /跳过重复 id .+（首个生效）/.test(line)));
  assert.deepEqual(sanitizePairs("nope"), [], "a non-array sanitizes to empty");
});

test("validatePairEntries: strict — one bad row or a duplicate combo id fails the whole list", () => {
  assert.deepEqual(validatePairEntries("nope"), { pairs: [], error: "pairs 必须是数组" });
  const good = validatePairEntries([
    { lead: LEAD, worker: WORKER },
    { lead: "p/other", worker: WORKER },
  ]);
  assert.equal(good.error, "");
  assert.deepEqual(good.pairs.map((pair) => pair.id), ["kimi-k31+hy4flash", "other+hy4flash"]);
  assert.match(validatePairEntries([{ lead: LEAD, worker: WORKER }, "bad"]).error, /条目必须是对象/);
  assert.match(
    validatePairEntries([
      { lead: LEAD, worker: WORKER },
      { lead: LEAD, worker: WORKER },
    ]).error,
    /重复 id .+/,
  );
});

// ---- strictSwarmFilter: the ONE admission rule -----------------------------

test("strictSwarmFilter: every swarm-workflow row is admitted; other workflows are dropped", () => {
  const [lines, log] = collectLog();
  const rows = [
    { id: "advisor", lead: LEAD, worker: WORKER, workflow: "advisor" },
    { id: "auto", lead: LEAD, worker: WORKER },
    { id: "fusion", lead: LEAD, worker: WORKER },
    { id: "my-combo", lead: LEAD, worker: WORKER },
    { id: "swarm", lead: LEAD, worker: WORKER, workflow: "swarm" },
    { id: "swarm", lead: LEAD, worker: WORKER }, // workflow defaults to swarm — admitted
  ];
  const kept = strictSwarmFilter(rows, { log });
  assert.equal(kept.length, 5, "every swarm/default-workflow row survives; only the advisor workflow is dropped");
  assert.equal(lines.filter((line) => /丢弃组合/.test(line)).length, 1);
  assert.ok(lines.some((line) => /丢弃组合 advisor（workflow 必须是 swarm）/.test(line)));
});

test("admission rule: strictSwarmFilter admits exactly the swarm-workflow rows; multiple combos coexist", () => {
  for (const id of ["swarm", "any-combo", "kimi-k3+flash"]) {
    for (const workflow of [undefined, "swarm", "fusion"]) {
      const row = { id, lead: LEAD, worker: WORKER, ...(workflow ? { workflow } : {}) };
      const admitted = !workflow || workflow === "swarm";
      assert.equal(strictSwarmFilter([row]).length === 1, admitted, `${id}/${workflow ?? "(default)"}`);
    }
  }
  const two = [
    { id: "a", lead: LEAD, worker: WORKER },
    { id: "b", lead: "p/other", worker: WORKER },
  ];
  assert.deepEqual(strictSwarmFilter(two).map((pair) => pair.id), ["a", "b"], "no one-combo ceiling any more");
});

// ---- loadPairs: options are the only source of truth ----------------------------

test("loadPairs: a missing, non-array or empty options.pairs means unconfigured (one log line, no throw)", () => {
  for (const pairs of [undefined, null, "nope", 42, {}]) {
    const [lines, log] = collectLog();
    assert.deepEqual(loadPairs({ pairs, log }), { pairs: [], droppedCount: 0 });
    assert.deepEqual(lines, ["pairs: options 中没有组合；Swarm 未配置（0.23 起旧 pairs.json 不再读取）"]);
  }
  const [lines, log] = collectLog();
  assert.deepEqual(loadPairs({ pairs: [], log }), { pairs: [], droppedCount: 0 });
  assert.deepEqual(lines, ["pairs: options 中没有组合；Swarm 未配置（0.23 起旧 pairs.json 不再读取）"]);
});

test("loadPairs: sanitize + strict filter; garbage never throws; disabled rows load but do not serve", () => {
  const [lines, log] = collectLog();
  const { pairs } = loadPairs({
    pairs: [
      { lead: LEAD, worker: WORKER },
      { lead: "p/other", worker: WORKER },
      null,
      { lead: "p/disabled", worker: WORKER, workflow: "swarm", enabled: false },
    ],
    log,
  });
  assert.deepEqual(pairs.map((pair) => pair.id), ["kimi-k31+hy4flash", "other+hy4flash", "disabled+hy4flash"]);
  assert.equal(pairs[2].enabled, false, "a disabled row loads (the panel shows it struck-through)");
  assert.deepEqual(servedPairs(pairs).map((pair) => pair.id), ["kimi-k31+hy4flash", "other+hy4flash"], "…but only enabled rows serve");
  assert.ok(lines.some((line) => /跳过一条：条目必须是对象/.test(line)));
  assert.deepEqual(loadPairs({ pairs: [null, 42, "x", []] }).pairs, [], "all-garbage loads as unconfigured");
});

test("loadPairs: droppedCount counts the rows validation dropped (all-invalid vs partially malformed)", () => {
  // All-invalid: every row fails validatePair -> droppedCount === input length.
  const allBad = loadPairs({ pairs: [{ lead: "dumate/", worker: "/x" }, null], log: () => {} });
  assert.deepEqual(allBad.pairs, []);
  assert.equal(allBad.droppedCount, 2, "every configured row failed to parse");
  // Partially malformed: only the bad rows count; the valid ones are admitted.
  const partial = loadPairs({ pairs: [{ lead: LEAD, worker: WORKER }, null, { lead: "swarm/auto", worker: WORKER }], log: () => {} });
  assert.equal(partial.pairs.length, 1);
  assert.equal(partial.droppedCount, 2, "only the dropped rows count");
  // All valid: nothing dropped.
  const allGood = loadPairs({ pairs: [{ lead: LEAD, worker: WORKER }], log: () => {} });
  assert.equal(allGood.droppedCount, 0);
});

test("isPairEnabled/servedPairs: absent means enabled, only false parks a mode", () => {
  assert.equal(isPairEnabled({ id: "swarm" }), true);
  assert.equal(isPairEnabled({ id: "swarm", enabled: false }), false);
  assert.equal(isPairEnabled(null), true);
  const pairs = [{ id: "swarm" }, { id: "swarm", enabled: false }];
  assert.deepEqual(servedPairs(pairs).map((pair) => pair.id), ["swarm"]);
  assert.deepEqual(servedPairs("nope"), []);
});

// ---- resolveModePair: the mode refusal contract ---------------------------------

test("resolveModePair: an exact enabled hit wins, with one swarm/ (or legacy weave/ / fusion/) prefix stripped", () => {
  const rows = [{ id: "swarm", name: "Swarm · kimi-k31+hy4flash", lead: LEAD, worker: WORKER }];
  for (const id of ["swarm", "swarm/swarm", "weave/swarm", "fusion/swarm"]) {
    const { pair, error } = resolveModePair(rows, id);
    assert.equal(error, null, id);
    assert.equal(pair.id, "swarm");
  }
  assert.equal(resolveModePair(rows, " swarm/swarm ").pair.id, "swarm", "whitespace is trimmed");
  assert.equal(resolveModePair(rows, "swarm/swarm/swarm").error.modeErrorKind, "unknown", "only ONE prefix is stripped");
});

test("resolveModePair: disabled, unconfigured and unknown are three distinct refusals", () => {
  const combo = "kimi-k31+hy4flash";
  const disabledRows = [{ id: combo, lead: LEAD, worker: WORKER, enabled: false }];
  const disabled = resolveModePair(disabledRows, "swarm/" + combo);
  assert.equal(disabled.pair, null);
  assert.equal(disabled.error.code, MODE_ERROR_CODE);
  assert.equal(disabled.error.modeErrorKind, "disabled");
  assert.equal(
    disabled.error.message,
    `Swarm 组合 ${combo} 已停用（调用 id swarm/${combo}）。已配置的调用 id：无。请在 Swarm 面板启用后再试。`,
  );

  const unconfigured = resolveModePair([], "swarm/" + combo);
  assert.equal(unconfigured.error.modeErrorKind, "unconfigured");
  assert.match(unconfigured.error.message, /Swarm 还没有配置任何组合/);
  assert.match(unconfigured.error.message, /已配置的调用 id：无/);

  const rows = [{ id: combo, lead: LEAD, worker: WORKER }];
  const unknown = resolveModePair(rows, "swarm/auto");
  assert.equal(unknown.error.modeErrorKind, "unknown", "the retired auto id refuses as unknown");
  assert.equal(
    unknown.error.message,
    `Swarm 没有这个调用 id 对应的组合。已配置的调用 id：${combo}。调用 id 由组合的模型短名自动组成（如 swarm/kimi-k3+flash）。`,
  );
  assert.equal(unknown.error.message.includes("auto"), false, "the raw requested id is never echoed");
  for (const retired of ["weave/fusion", "weave/advisor", "swarm/fusion", "swarm/advisor", "swarm/whatever"]) {
    const res = resolveModePair(rows, retired);
    assert.equal(res.error.modeErrorKind, "unknown", retired);
    assert.equal(res.error.code, "swarm_mode_not_configured", retired);
  }
});

test("resolveModePair: the configured list names enabled ids only, 无 when none; non-array input is unconfigured", () => {
  const combo = "kimi-k31+hy4flash";
  const none = resolveModePair([], "swarm/" + combo);
  assert.equal(none.error.modeErrorKind, "unconfigured");
  assert.match(none.error.message, /已配置的调用 id：无。/);
  const off = resolveModePair([{ id: combo, lead: LEAD, worker: WORKER, enabled: false }], "swarm/" + combo);
  assert.equal(off.error.modeErrorKind, "disabled");
  assert.match(off.error.message, /已配置的调用 id：无。/);
  for (const bad of [undefined, null, "nope"]) {
    assert.equal(resolveModePair(bad, "swarm/" + combo).error.modeErrorKind, "unconfigured");
    assert.equal(resolveModePair(bad, "swarm/whatever").error.modeErrorKind, "unconfigured");
  }
  assert.equal(MODE_ERROR_CODE, "swarm_mode_not_configured");
});

// ---- ids, refs and display names ------------------------------------------------

test("normalizePairId / pairDisplayName helpers", () => {
  assert.equal(normalizePairId("swarm/swarm"), "swarm");
  assert.equal(normalizePairId("weave/swarm"), "swarm", "the legacy weave provider prefix strips too");
  assert.equal(normalizePairId("fusion/swarm"), "swarm", "the legacy fusion provider prefix strips too");
  assert.equal(normalizePairId("Weave/swarm"), "swarm", "prefix stripping is case-insensitive");
  assert.equal(normalizePairId("FUSION/swarm"), "swarm", "prefix stripping is case-insensitive");
  assert.equal(normalizePairId("Swarm"), "Swarm", "no lowercasing — an unknown id stays actionable");
  assert.equal(normalizePairId(null), "");
  assert.equal(normalizePairId(42), "42", "a non-string stringifies and stays actionable (unknown)");
  assert.equal(pairDisplayName(LEAD, WORKER), "Swarm · kimi-k31+hy4flash");
  assert.equal(pairDisplayName(LEAD, LEAD), "Swarm · kimi-k31", "same-model collapses the +worker part");
  assert.equal(pairDisplayName(LEAD, WORKER, "swarm"), "Swarm · kimi-k31+hy4flash");
  assert.equal(pairDisplayName(LEAD, WORKER, "bogus"), "Swarm · kimi-k31+hy4flash", "an invalid workflow names Swarm");
  assert.equal(pairDisplayName("", WORKER), "", "no lead, no name");
  assert.equal(pairDisplayName("opus-anywhere", WORKER), "Swarm · opus-anywhere+hy4flash", "a bare ref is its own short name");
});

test("model ref helpers: qualified/routable/routing-group/self-ref and the suffix stripper", () => {
  assert.equal(isQualifiedModelId("dumate/kimi-k31"), true);
  assert.equal(isQualifiedModelId("kimi-k31"), false);
  assert.equal(isQualifiedModelId("dumate/"), false);
  assert.equal(isRoutableModelId("opus-anywhere"), true, "a bare group name routes");
  assert.equal(isRoutableModelId("dumate/"), false);
  assert.equal(isRoutableModelId(42), false);
  assert.equal(isRoutingGroupRef("group/team-pool"), true);
  assert.equal(isRoutingGroupRef("auto/glm-5.3:high[1m]"), true);
  assert.equal(isRoutingGroupRef("dumate/kimi-k31"), false);
  assert.equal(stripRoutingGroupRefSuffix("auto/glm-5.3:off[1m]"), "auto/glm-5.3");
  assert.equal(stripRoutingGroupRefSuffix("team-pool:max[1m]"), "team-pool");
  assert.equal(stripRoutingGroupRefSuffix("team-pool"), "team-pool");
});

test("normalizeWorkflow / resolveWorkflow: absent or invalid resolves to swarm (invalid logs)", () => {
  assert.equal(normalizeWorkflow(undefined), "swarm");
  assert.equal(normalizeWorkflow(""), "swarm");
  assert.equal(normalizeWorkflow("swarm"), "swarm");
  const [lines, log] = collectLog();
  assert.equal(normalizeWorkflow("bogus", { log }), "swarm");
  assert.equal(normalizeWorkflow(42, { log }), "swarm");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /workflow "bogus" 不合法（只支持 swarm），按 swarm 处理/);
  assert.equal(resolveWorkflow({ workflow: "swarm" }), "swarm");
  assert.equal(resolveWorkflow({ workflow: "bogus" }), "swarm");
  assert.equal(resolveWorkflow({}), "swarm");
});

// ---- workflowOptions -------------------------------------------------------------

test("WORKFLOW_OPTION_SPECS: the public swarm option surface", () => {
  assert.deepEqual(Object.keys(WORKFLOW_OPTION_SPECS), ["swarm"]);
  assert.ok(Object.keys(WORKFLOW_OPTION_SPECS.swarm).includes("maxWorkers"));
  assert.deepEqual(WORKFLOW_OPTION_SPECS.swarm.maxWorkers, { kind: "int", min: 1, max: 4 });
  assert.deepEqual(WORKFLOW_OPTION_SPECS.swarm.workerMaxTokens, { kind: "int", min: 256, max: 65_536 });
  assert.deepEqual(WORKFLOW_OPTION_SPECS.swarm.verifierMaxTokens, { kind: "int", min: 256, max: 65_536 });
  assert.deepEqual(WORKFLOW_OPTION_SPECS.swarm.verifierModel, { kind: "model" });
  assert.deepEqual(WORKFLOW_OPTION_SPECS.swarm.verifierMode, { kind: "enum", values: ["auto", "off"] });
});

test("normalizeWorkflowOptions: known keys clamp/validate, unknown keys and garbage are logged+ignored", () => {
  const [lines, log] = collectLog();
  const options = normalizeWorkflowOptions(
    "swarm",
    {
      maxWorkers: "3",
      maxReverify: 99,
      verifierMode: "sometimes",
      verifierModel: "dumate/",
      unknownKnob: true,
      maxWorkerSteps: "lots",
    },
    { log },
  );
  assert.deepEqual(options, { maxWorkers: 3, maxReverify: 5 });
  assert.ok(lines.some((line) => /swarm workflowOptions\.maxReverify 99 已钳制到 5/.test(line)));
  assert.ok(lines.some((line) => /swarm workflowOptions\.verifierMode 必须是 auto\/off，已忽略/.test(line)));
  assert.ok(lines.some((line) => /swarm workflowOptions\.verifierModel dumate\/ 不是 provider\/model 或路由组名形式，已忽略/.test(line)));
  assert.ok(lines.some((line) => /swarm workflowOptions 忽略未知字段 unknownKnob/.test(line)));
  assert.ok(lines.some((line) => /swarm workflowOptions\.maxWorkerSteps 不是数字，已忽略/.test(line)));
  const [lines2, log2] = collectLog();
  assert.deepEqual(normalizeWorkflowOptions("swarm", "nope", { log: log2 }), {});
  assert.ok(lines2.some((line) => /swarm workflowOptions 必须是对象，已忽略/.test(line)));
  assert.deepEqual(normalizeWorkflowOptions("swarm", undefined), {});
  const [lines3, log3] = collectLog();
  assert.deepEqual(normalizeWorkflowOptions("swarm", { verifierModel: "swarm/fusion" }, { log: log3 }), {});
  assert.ok(lines3.some((line) => /不能指向 swarm 自身/.test(line)));
  const [lines3b, log3b] = collectLog();
  assert.deepEqual(normalizeWorkflowOptions("swarm", { verifierModel: "weave/auto" }, { log: log3b }), {});
  assert.ok(lines3b.some((line) => /不能指向 swarm 自身/.test(line)));
});

test("validatePair carries normalized workflowOptions only when non-empty", () => {
  const bare = validatePair({ id: "swarm", lead: LEAD, worker: WORKER, workflowOptions: {} }).pair;
  assert.equal("workflowOptions" in bare, false, "an empty options object is the default shape");
  const swarm = validatePair({
    id: "swarm",
    lead: LEAD,
    worker: WORKER,
    workflowOptions: { maxWorkers: 2, verifierModel: "dumate/kimi-k31" },
  }).pair;
  assert.deepEqual(swarm.workflowOptions, { maxWorkers: 2, verifierModel: "dumate/kimi-k31" });
  assert.equal(resolveVerifierModel(swarm), "dumate/kimi-k31");
  assert.match(
    validatePair({ id: "swarm", lead: LEAD, worker: WORKER, workflowOptions: { verifierModel: 42 } }).error,
    /verifierModel 必须是 provider\/model 或路由组名字符串/,
  );
  assert.match(
    validatePair({ id: "swarm", lead: LEAD, worker: WORKER, workflowOptions: { verifierModel: "swarm/x" } }).error,
    /verifierModel 不能指向 swarm 自身/,
  );
  assert.deepEqual(resolveWorkflowOptions(swarm), { maxWorkers: 2, verifierModel: "dumate/kimi-k31" });
});

// ---- catalog-derived limits ------------------------------------------------------

const LIMITS_CATALOG = [
  { id: "p/lead-1m", context: 1_000_000, output: 64_000 },
  { id: "p/tiny", context: 500, output: 100 },
  { id: "p/huge", context: 9_000_000, output: 999_999 },
  { id: "p/unknown", context: 0, output: 0 },
  { id: "group/team-pool", provider: "group", model: "team-pool", name: "Team Pool", context: 2_000_000, output: 32_000, input: ["text", "image"] },
  { id: "auto/glm-5.3", provider: "auto", model: "glm-5.3", name: "GLM 5.3", context: 1_000_000, output: 16_000, input: ["text"] },
];

test("context/output limit constants and clamps", () => {
  assert.deepEqual([DEFAULT_CONTEXT_LIMIT, MIN_CONTEXT_LIMIT, MAX_CONTEXT_LIMIT], [200_000, 8_000, 4_000_000]);
  assert.deepEqual([DEFAULT_OUTPUT_LIMIT, MIN_OUTPUT_LIMIT, MAX_OUTPUT_LIMIT], [8_192, 256, 65_536]);
  assert.equal(normalizeContextLimit(4_000), 8_000);
  assert.equal(normalizeContextLimit(9_999_999), 4_000_000);
  assert.equal(normalizeContextLimit("960000"), 960_000);
  assert.equal(normalizeContextLimit(960_000.4), 960_000);
  assert.equal(normalizeContextLimit("abc"), null);
  assert.equal(normalizeContextLimit(undefined), null);
  assert.equal(normalizeOutputLimit(1), 256);
  assert.equal(normalizeOutputLimit(999_999), 65_536);
  assert.equal(normalizeOutputLimit("32000"), 32_000);
  assert.equal(normalizeOutputLimit(null), null);
});

test("resolveContextLimit/resolveOutputLimit: Lead's catalog window, then the defaults", () => {
  assert.equal(resolveContextLimit({}), 200_000);
  assert.equal(resolveOutputLimit({}), 8_192);
  assert.equal(resolveContextLimit({ lead: "p/lead-1m" }, { catalog: LIMITS_CATALOG }), 1_000_000);
  assert.equal(resolveOutputLimit({ lead: "p/lead-1m" }, { catalog: LIMITS_CATALOG }), 64_000);
  assert.equal(resolveContextLimit({ lead: "p/missing" }, { catalog: LIMITS_CATALOG }), 200_000);
  assert.equal(resolveContextLimit({ lead: "p/unknown" }, { catalog: LIMITS_CATALOG }), 200_000);
  assert.equal(resolveOutputLimit({ lead: "p/unknown" }, { catalog: LIMITS_CATALOG }), 8_192);
  assert.equal(resolveContextLimit({ lead: "p/tiny" }, { catalog: LIMITS_CATALOG }), MIN_CONTEXT_LIMIT);
  assert.equal(resolveContextLimit({ lead: "p/huge" }, { catalog: LIMITS_CATALOG }), MAX_CONTEXT_LIMIT);
  assert.equal(resolveOutputLimit({ lead: "p/tiny" }, { catalog: LIMITS_CATALOG }), MIN_OUTPUT_LIMIT);
  assert.equal(resolveOutputLimit({ lead: "p/huge" }, { catalog: LIMITS_CATALOG }), MAX_OUTPUT_LIMIT);
  assert.equal(resolveContextLimit({ lead: "p/lead-1m", contextLimit: 4_000 }, { catalog: LIMITS_CATALOG }), 1_000_000);
  assert.equal(resolveOutputLimit({ lead: "p/lead-1m", outputLimit: 100 }, { catalog: LIMITS_CATALOG }), 64_000);
  assert.equal(resolveContextLimit({ lead: "p/missing", worker: "p/lead-1m" }, { catalog: LIMITS_CATALOG }), 200_000);
  assert.equal(resolveContextLimit({ lead: "p/lead-1m" }, { catalog: null }), 200_000);
  assert.equal(resolveContextLimit({ lead: "p/lead-1m" }, { catalog: "nope" }), 200_000);
  assert.equal(resolveOutputLimit({ lead: "p/lead-1m" }, { catalog: undefined }), 8_192);
  assert.equal(resolveContextLimit({ lead: "group/team-pool:high" }, { catalog: LIMITS_CATALOG }), 2_000_000);
  assert.equal(resolveOutputLimit({ lead: "team-pool" }, { catalog: LIMITS_CATALOG }), 32_000);
});

test("resolveModelOutputLimit/resolveRoleOutputBudgets: per-model catalog windows, clamped, null when missing", () => {
  assert.equal(resolveModelOutputLimit("p/lead-1m", { catalog: LIMITS_CATALOG }), 64_000);
  assert.equal(resolveModelOutputLimit("p/tiny", { catalog: LIMITS_CATALOG }), MIN_OUTPUT_LIMIT);
  assert.equal(resolveModelOutputLimit("p/huge", { catalog: LIMITS_CATALOG }), MAX_OUTPUT_LIMIT);
  assert.equal(resolveModelOutputLimit("p/unknown", { catalog: LIMITS_CATALOG }), null);
  assert.equal(resolveModelOutputLimit("p/missing", { catalog: LIMITS_CATALOG }), null);
  assert.equal(resolveModelOutputLimit("p/lead-1m", { catalog: null }), null);
  assert.equal(resolveModelOutputLimit("team-pool", { catalog: LIMITS_CATALOG }), 32_000);
  assert.deepEqual(
    resolveRoleOutputBudgets({ lead: "p/lead-1m", worker: "p/huge" }, { catalog: LIMITS_CATALOG }),
    { workerMaxTokens: MAX_OUTPUT_LIMIT, verifierMaxTokens: MAX_OUTPUT_LIMIT },
  );
  assert.deepEqual(
    resolveRoleOutputBudgets(
      { lead: "p/lead-1m", worker: "p/lead-1m", workflowOptions: { verifierModel: "p/tiny" } },
      { catalog: LIMITS_CATALOG },
    ),
    { workerMaxTokens: 64_000, verifierMaxTokens: MIN_OUTPUT_LIMIT },
  );
  assert.deepEqual(resolveRoleOutputBudgets({ lead: "p/lead-1m", worker: "p/unknown" }, { catalog: LIMITS_CATALOG }), {
    workerMaxTokens: null,
    verifierMaxTokens: null,
  });
  assert.deepEqual(resolveRoleOutputBudgets({ lead: "p/lead-1m", worker: "p/lead-1m" }, { catalog: null }), {
    workerMaxTokens: null,
    verifierMaxTokens: null,
  });
});

test("catalogEntryFor: exact id, routing-group suffixes, bare alias tiers, ambiguous yields undefined", () => {
  assert.equal(catalogEntryFor(LIMITS_CATALOG, "p/lead-1m").context, 1_000_000);
  assert.equal(catalogEntryFor(LIMITS_CATALOG, "p/lead"), undefined);
  assert.equal(catalogEntryFor(LIMITS_CATALOG, "p/lead-1m:high"), undefined, "non-group ids are not suffix-stripped");
  assert.equal(catalogEntryFor(LIMITS_CATALOG, "group/team-pool:high[1m]").context, 2_000_000);
  assert.equal(catalogEntryFor(LIMITS_CATALOG, "auto/glm-5.3:off[1m]").output, 16_000);
  assert.equal(catalogEntryFor(LIMITS_CATALOG, "team-pool").id, "group/team-pool");
  assert.equal(catalogEntryFor(LIMITS_CATALOG, "Team Pool").id, "group/team-pool");
  assert.equal(catalogEntryFor(LIMITS_CATALOG, "team-pool:max[1m]").id, "group/team-pool");
  assert.equal(catalogEntryFor(LIMITS_CATALOG, "glm-5.3").id, "auto/glm-5.3");
  assert.equal(catalogEntryFor(LIMITS_CATALOG, "glm-5-3").id, "auto/glm-5.3");
  assert.equal(catalogEntryFor(LIMITS_CATALOG, "auto-glm-5-3").id, "auto/glm-5.3");
  assert.equal(catalogEntryFor(LIMITS_CATALOG, undefined), undefined);
  assert.equal(catalogEntryFor(null, "p/lead-1m"), undefined);
  const ambiguous = [
    { id: "group/one", provider: "group", model: "one", name: "Shared", context: 100_000 },
    { id: "group/two", provider: "group", model: "two", name: "Shared", context: 200_000 },
    { id: "auto/opus", provider: "auto", model: "opus", name: "Opus", context: 300_000 },
  ];
  assert.equal(catalogEntryFor(ambiguous, "Shared"), undefined, "two same-named groups: no guess");
  assert.equal(catalogEntryFor(ambiguous, "shared"), undefined);
  assert.equal(catalogEntryFor(ambiguous, "group/one"), ambiguous[0], "an explicit ref still resolves");
  assert.equal(catalogEntryFor(ambiguous, "unrelated"), undefined);
  assert.equal(catalogEntryFor(ambiguous, "opus").id, "auto/opus", "a unique model-id hit is not widened by names");
  // Non-ASCII group names (0.44.0 pin): the name slug keeps only its ASCII
  // residue, which still matches; a ref whose slug evaporates to "" misses
  // every tier, and an unrelated entry with the same residue shadows the tier.
  const cjk = [{ id: "group/moxing", provider: "group", model: "moxing", name: "模型A", context: 100_000 }];
  assert.equal(catalogEntryFor(cjk, "a").id, "group/moxing", "ASCII residue of a non-ASCII name matches via the tier-4 name slug");
  assert.equal(catalogEntryFor(cjk, "模型A").id, "group/moxing", "the exact display name still hits tier 3");
  assert.equal(catalogEntryFor(cjk, "模型B"), undefined, "the slug evaporates to empty, so every tier misses");
  const cjkShadowed = [...cjk, { id: "group/jia", provider: "group", model: "jia", name: "甲A", context: 200_000 }];
  assert.equal(catalogEntryFor(cjkShadowed, "a"), undefined, "an unrelated group with the same residue makes the tier ambiguous");
});

test("resolveMaxContext: the Lead's catalog maxContext, only when it beats the context limit, clamped", () => {
  const catalog = [
    { id: "p/lead", context: 1_000_000, maxContext: 2_000_000 },
    { id: "p/equal", context: 1_000_000, maxContext: 1_000_000 },
    { id: "p/low", context: 1_000_000, maxContext: 500_000 },
    { id: "p/missing", context: 1_000_000 },
    { id: "p/bad", context: 1_000_000, maxContext: "nope" },
    { id: "p/negative", context: 1_000_000, maxContext: -1 },
    { id: "p/zero", context: 1_000_000, maxContext: 0 },
    { id: "p/string", context: 1_000_000, maxContext: "1500000" },
  ];
  assert.equal(resolveMaxContext({ lead: "p/lead" }, { catalog }), 2_000_000);
  assert.equal(resolveMaxContext({ lead: "p/string" }, { catalog }), 1_500_000);
  for (const lead of ["p/equal", "p/low", "p/missing", "p/bad", "p/negative", "p/zero"]) {
    assert.equal(resolveMaxContext({ lead }, { catalog }), 0, `${lead} -> 0`);
  }
  assert.equal(resolveMaxContext({ lead: "p/lead" }), 0);
  assert.equal(resolveMaxContext({ lead: "p/lead" }, { catalog: null }), 0);
  assert.equal(resolveMaxContext({ lead: "p/lead" }, { catalog: "nope" }), 0);
  assert.equal(
    resolveMaxContext({ lead: "p/huge" }, { catalog: [{ id: "p/huge", context: 1_000_000, maxContext: 9_000_000 }] }),
    MAX_CONTEXT_LIMIT,
  );
  assert.equal(
    resolveMaxContext({ lead: "p/lead" }, { catalog: [{ id: "p/lead", context: 3_000_000, maxContext: 9_000_000 }] }),
    MAX_CONTEXT_LIMIT,
  );
  assert.equal(resolveMaxContext({ lead: "p/lead" }, { catalog: [{ id: "p/lead", context: 9_000_000, maxContext: 9_000_000 }] }), 0);
  assert.equal(
    resolveMaxContext({ lead: "p/lead", contextLimit: 2_000_000 }, { catalog: [{ id: "p/lead", context: 1_000_000, maxContext: 1_500_000 }] }),
    1_500_000,
  );
});

// ---- modalities and image forwarding ---------------------------------------------

const modalityEntry = (id, input, extra = {}) => ({ id, ...(input ? { input } : {}), context: 200_000, output: 8_192, ...extra });
const MODALITY_CATALOG = [
  modalityEntry("p/text", ["text"]),
  modalityEntry("p/vision", ["text", "image"]),
  modalityEntry("p/legacy", undefined),
  modalityEntry("p/empty", []),
];

test("resolveInputModalities: exactly the Lead's (Coordinator's) catalog input — no forwarding lane since 0.26.1", () => {
  const mod = (pair, catalog = MODALITY_CATALOG) => resolveInputModalities(pair, { catalog });
  const visionLead = { id: "vl", lead: "p/vision", worker: "p/text" };
  assert.deepEqual(mod(visionLead), ["text", "image"]);
  assert.deepEqual(mod({ lead: "p/vision", worker: "p/vision" }), ["text", "image"]);
  assert.deepEqual(mod({ lead: "p/text", worker: "p/text" }), ["text"]);
  // A text-only Lead with a vision Worker still declares text-only: Swarm
  // workers receive text briefs, so the Worker's modality must not widen
  // the declaration (the old imageForward rule is gone with the lane).
  assert.deepEqual(mod({ lead: "p/text", worker: "p/vision" }), ["text"]);
  assert.deepEqual(mod({ lead: "p/legacy", worker: "p/vision" }), ["text"]);
  assert.deepEqual(mod({ lead: "p/empty" }), ["text"]);
  assert.deepEqual(mod({ lead: "p/missing" }), ["text"]);
  for (const catalog of [undefined, null, {}, "nope"]) {
    assert.deepEqual(resolveInputModalities({ lead: "p/vision", worker: "p/vision" }, { catalog }), ["text"]);
  }
  assert.deepEqual(mod({ lead: "p/vision", worker: "p/vision" }, [modalityEntry("p/vision", ["image", "text", "image"])]), ["image", "text"]);
});

// ---- the strategy constants -----------------------------------------------------

test("the strategy resolvers return the built-in constants and ignore 0.22 pair fields", () => {
  assert.equal(DEFAULT_LEAD_TIMEOUT_MS, 180_000);
  const legacy = {
    lead: LEAD,
    worker: WORKER,
    leadTimeoutMs: 5_000,
    maxLeadSteps: 3,
    leadCooldownMs: 0,
    leadContextBudgetBytes: 0,
    leadTools: ["read"],
    workerTools: ["write"],
    leadFallbacks: ["p/fb"],
  };
  assert.equal(resolveLeadTimeoutMs(legacy), 180_000);
  assert.equal(resolveLeadTools(legacy), null, "no Lead tool ceiling");
  assert.equal(resolvePairWorkerTools(legacy), null, "no Worker tool ceiling");
  assert.deepEqual(resolveLeadRoutes(legacy), [LEAD], "exactly the pair's own lead — no fallbacks field anymore");
  assert.deepEqual(resolveLeadRoutes({ lead: "" }), [], "a hand-built pair with an empty lead has no route");
});

// ---- engineCacheKey -----------------------------------------------------------------

test("engineCacheKey: resolved routes + worker + constants + workflow(Options)", () => {
  const pair = { id: "swarm", lead: LEAD, worker: WORKER };
  const expected = [
    JSON.stringify([LEAD]),
    WORKER,
    "180000",
    "null",
    "null",
    "swarm",
    "{}",
  ].join("\n");
  assert.equal(engineCacheKey(pair), expected);
  assert.equal(engineCacheKey(pair, { routes: resolveLeadRoutes(pair) }), expected);
  assert.equal(
    engineCacheKey({ ...pair, leadTimeoutMs: 5_000, maxLeadSteps: 3, leadCooldownMs: 0, leadTools: ["x"], leadFallbacks: ["p/fb"] }),
    expected,
  );
  assert.notEqual(engineCacheKey({ ...pair, worker: "p/other" }), expected);
  const withOpts = { id: "swarm", lead: LEAD, worker: WORKER, workflowOptions: { maxWorkers: 2 } };
  assert.ok(engineCacheKey(withOpts).endsWith('\nswarm\n{"maxWorkers":2}'));
  assert.ok(engineCacheKey({ lead: "a|b", worker: WORKER }).startsWith('["a|b"]\n'));
  // budgets are optional: absent keeps the historical key; present appends a line.
  assert.equal(engineCacheKey(pair, { budgets: undefined }), expected);
  assert.notEqual(engineCacheKey(pair, { budgets: { workerMaxTokens: 64_000, verifierMaxTokens: null } }), expected);
  assert.ok(
    engineCacheKey(pair, { budgets: { workerMaxTokens: 64_000, verifierMaxTokens: null } }).endsWith(
      '\n{"workerMaxTokens":64000,"verifierMaxTokens":null}',
    ),
  );
});

// ---- misc ---------------------------------------------------------------------------

test("swarmDataDir/SWARM_DATA_DIRNAME: the engine store directory under home (pairs no longer live there)", () => {
  assert.equal(SWARM_DATA_DIRNAME, ".magpie-swarm");
  assert.equal(swarmDataDir(path.join("home", "user")), path.join("home", "user", ".magpie-swarm"));
});