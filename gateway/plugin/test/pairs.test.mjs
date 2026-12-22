// Magpie plugin pair tests (0.23.0, native options): options.pairs is the
// ONLY source of truth (loadPairs), the one admission rule engine and panel
// share (strictThreeModeFilter), pair validation/sanitizing, the mode refusal
// contract (resolveModePair), display names, workflowOptions normalization,
// catalog-derived limits and modalities, image forwarding, the engine cache
// key, and the built-in strategy constants (0.23 removed every per-pair
// strategy field; the resolvers return constants and ignore the old fields).
//
// The config()/provider.models() registration contract lives in
// mode-contract.test.mjs; engine-level strategy behavior (timeouts, step
// budgets, cooldowns, tool ceilings) lives in lead-failover.test.mjs.
//
// Run with: node --test test/*.test.mjs (from gateway/plugin).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_CONTEXT_LIMIT,
  DEFAULT_LEAD_COOLDOWN_MS,
  DEFAULT_LEAD_CONTEXT_BUDGET_BYTES,
  DEFAULT_LEAD_TIMEOUT_MS,
  DEFAULT_MAX_LEAD_STEPS,
  DEFAULT_OUTPUT_LIMIT,
  MAX_CONTEXT_LIMIT,
  MAX_OUTPUT_LIMIT,
  MIN_CONTEXT_LIMIT,
  MIN_OUTPUT_LIMIT,
  MODE_ERROR_CODE,
  PAIRS_DIRNAME,
  WORKFLOWS,
  WORKFLOW_OPTION_SPECS,
  catalogEntryFor,
  engineCacheKey,
  fusionDataDir,
  isPairEnabled,
  isQualifiedModelId,
  isRoutableModelId,
  isRoutingGroupRef,
  isWeaveSelfRef,
  loadPairs,
  normalizeContextLimit,
  normalizeOutputLimit,
  normalizePairId,
  normalizeWorkflow,
  normalizeWorkflowOptions,
  pairDisplayName,
  resolveContextLimit,
  resolveImageForward,
  resolveInputModalities,
  resolveLeadCooldownMs,
  resolveLeadContextBudgetBytes,
  resolveLeadRoutes,
  resolveLeadTimeoutMs,
  resolveLeadTools,
  resolveMaxContext,
  resolveMaxLeadSteps,
  resolveModePair,
  resolveOutputLimit,
  resolvePairWorkerTools,
  resolveVerifierModel,
  resolveWorkflow,
  resolveWorkflowOptions,
  sanitizePairs,
  servedPairs,
  strictThreeModeFilter,
  stripRoutingGroupRefSuffix,
  validatePair,
  validatePairEntries,
} from "../pairs.mjs";

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LEAD = "dumate/kimi-k31";
const WORKER = "workbuddy/hy4flash";

/** A collect-log helper: returns [lines, log]. */
function collectLog() {
  const lines = [];
  return [lines, (line) => lines.push(line)];
}

// ---- validatePair: the 0.23 field set ----------------------------------------

test("validatePair: a minimal row normalizes to id/name/lead/worker only; the name is computed", () => {
  const { pair, error } = validatePair({ id: "fusion", lead: LEAD, worker: WORKER });
  assert.equal(error, undefined);
  assert.deepEqual(pair, { id: "fusion", name: "Fusion · kimi-k31+hy4flash", lead: LEAD, worker: WORKER });
  // Non-default workflows carry their workflow field; fusion is the default shape.
  const swarm = validatePair({ id: "swarm", lead: LEAD, worker: WORKER, workflow: "swarm" }).pair;
  assert.equal(swarm.workflow, "swarm");
  assert.equal(swarm.name, "Swarm · kimi-k31+hy4flash");
  const advisor = validatePair({ id: "advisor", lead: LEAD, worker: WORKER, workflow: "advisor" }).pair;
  assert.equal(advisor.workflow, "advisor");
  assert.equal(advisor.name, "Advisor · kimi-k31+hy4flash");
  // A custom name field is ignored, never carried (0.22.0 dropped `name`).
  const named = validatePair({ id: "fusion", lead: LEAD, worker: WORKER, name: "My Combo" }).pair;
  assert.equal(named.name, "Fusion · kimi-k31+hy4flash");
});

test("validatePair: bad shapes refuse — non-object, bad id, empty or malformed lead/worker", () => {
  for (const raw of [null, undefined, 42, "x", []]) {
    assert.match(validatePair(raw).error, /条目必须是对象/);
  }
  for (const id of ["", "has space", "slash/id", "x".repeat(41), 42]) {
    assert.match(validatePair({ id, lead: LEAD, worker: WORKER }).error, /id 不合法/, String(id));
  }
  assert.match(validatePair({ id: "t", lead: "", worker: WORKER }).error, /t: lead 必须是非空模型 id/);
  assert.match(validatePair({ id: "t", lead: LEAD, worker: "  " }).error, /t: worker 必须是非空模型 id/);
  // Malformed slash forms refuse; qualified ids, routing-group refs and bare
  // group names/ids all pass.
  assert.match(validatePair({ id: "t", lead: "dumate/", worker: WORKER }).error, /t: lead dumate\/ 不是 provider\/model 或路由组名形式/);
  assert.match(validatePair({ id: "t", lead: LEAD, worker: "/x" }).error, /t: worker \/x 不是 provider\/model 或路由组名形式/);
  assert.ok(validatePair({ id: "t", lead: "opus-anywhere", worker: "Opus anywhere" }).pair);
  assert.ok(validatePair({ id: "t", lead: "group/team-pool", worker: "auto/glm-5.3" }).pair);
});

test("validatePair: weave self-loops refuse (weave and the legacy fusion provider segment)", () => {
  for (const self of ["weave/fusion", "weave/auto", "fusion/x", "weave", "weave:high"]) {
    assert.match(validatePair({ id: "t", lead: self, worker: WORKER }).error, /不能指向 weave 自身/, self);
    assert.match(validatePair({ id: "t", lead: LEAD, worker: self }).error, /不能指向 weave 自身/, self);
  }
  assert.equal(isWeaveSelfRef("weave/fusion"), true);
  assert.equal(isWeaveSelfRef("fusion"), true, "the bare legacy provider name loops too");
  assert.equal(isWeaveSelfRef("dumate/kimi-k31"), false);
});

test("validatePair: workflow must be fusion/swarm/advisor when present", () => {
  assert.match(validatePair({ id: "t", lead: LEAD, worker: WORKER, workflow: "bogus" }).error, /t: workflow 必须是 fusion\/swarm\/advisor/);
  assert.match(validatePair({ id: "t", lead: LEAD, worker: WORKER, workflow: 42 }).error, /t: workflow 必须是/);
  // An empty string means "absent" and normalizes to fusion.
  assert.equal(validatePair({ id: "t", lead: LEAD, worker: WORKER, workflow: "  " }).pair.workflow, undefined);
});

test("validatePair: enabled is a strict boolean; only false is carried", () => {
  const off = validatePair({ id: "t", lead: LEAD, worker: WORKER, enabled: false }).pair;
  assert.equal(off.enabled, false);
  const on = validatePair({ id: "t", lead: LEAD, worker: WORKER, enabled: true }).pair;
  assert.equal("enabled" in on, false, "enabled is the default shape");
  assert.match(validatePair({ id: "t", lead: LEAD, worker: WORKER, enabled: "yes" }).error, /t: enabled 必须是 true 或 false/);
});

test("validatePair: the 0.22 strategy fields are ignored, never carried into the pair", () => {
  const legacy = {
    id: "fusion",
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

test("sanitizePairs: bad entries are skipped+logged, duplicate ids keep the first", () => {
  const [lines, log] = collectLog();
  const pairs = sanitizePairs(
    [
      { id: "fusion", lead: LEAD, worker: WORKER },
      "bad",
      { id: "fusion", lead: "p/other", worker: WORKER },
      { id: "swarm", lead: LEAD, worker: WORKER, workflow: "swarm" },
    ],
    { log },
  );
  assert.deepEqual(pairs.map((pair) => [pair.id, pair.lead]), [
    ["fusion", LEAD],
    ["swarm", LEAD],
  ]);
  assert.ok(lines.some((line) => /跳过一条：条目必须是对象/.test(line)));
  assert.ok(lines.some((line) => /跳过重复 id fusion（首个生效）/.test(line)));
  assert.deepEqual(sanitizePairs("nope"), [], "a non-array sanitizes to empty");
});

test("validatePairEntries: strict — one bad row or a duplicate id fails the whole list", () => {
  assert.deepEqual(validatePairEntries("nope"), { pairs: [], error: "pairs 必须是数组" });
  const good = validatePairEntries([
    { id: "fusion", lead: LEAD, worker: WORKER },
    { id: "my-combo", lead: LEAD, worker: WORKER },
  ]);
  assert.equal(good.error, "");
  assert.deepEqual(good.pairs.map((pair) => pair.id), ["fusion", "my-combo"], "lenient about ids — the three-mode rule is strictThreeModeFilter's job");
  assert.match(validatePairEntries([{ id: "fusion", lead: LEAD, worker: WORKER }, "bad"]).error, /条目必须是对象/);
  assert.match(
    validatePairEntries([
      { id: "fusion", lead: LEAD, worker: WORKER },
      { id: "fusion", lead: "p/other", worker: WORKER },
    ]).error,
    /重复 id fusion/,
  );
});

// ---- strictThreeModeFilter: the ONE admission rule -----------------------------

test("strictThreeModeFilter: a row serves only when its id IS its workflow; order is fixed", () => {
  const [lines, log] = collectLog();
  const rows = [
    { id: "advisor", lead: LEAD, worker: WORKER, workflow: "advisor" },
    { id: "auto", lead: LEAD, worker: WORKER }, // the retired pre-0.22 call id
    { id: "fusion", lead: LEAD, worker: WORKER, workflow: "swarm" }, // id names fusion, workflow says swarm
    { id: "swarm", lead: LEAD, worker: WORKER }, // workflow defaults to fusion — a mismatch
    { id: "my-combo", lead: LEAD, worker: WORKER }, // a custom id
    { id: "swarm", lead: LEAD, worker: WORKER, workflow: "swarm" },
    { id: "fusion", lead: LEAD, worker: WORKER },
  ];
  const kept = strictThreeModeFilter(rows, { log });
  assert.deepEqual(kept.map((pair) => pair.id), ["fusion", "swarm", "advisor"], "fixed mode order, input order aside");
  assert.equal(lines.filter((line) => /丢弃组合/.test(line)).length, 4, "auto, both mismatches and the custom id are dropped");
  assert.ok(lines.some((line) => /丢弃组合 auto（0\.23 只服务三个固定模式/.test(line)));
});

test("admission rule: the engine keeps exactly the rows where id === resolveWorkflow(row) — the panel's rowForMode is the same predicate", () => {
  // The matrix of validated rows (workflow is absent or a valid enum after
  // validatePair, so resolveWorkflow's default-to-fusion is the only branch).
  const rows = [];
  for (const id of ["fusion", "swarm", "advisor", "auto", "my-combo"]) {
    for (const workflow of [undefined, "fusion", "swarm", "advisor"]) {
      rows.push({ id, lead: LEAD, worker: WORKER, ...(workflow ? { workflow } : {}) });
    }
  }
  // Per-row equivalence (single-row lists, so duplicate ids cannot overwrite
  // each other in the filter's Map — sanitizePairs dedupes them upstream).
  for (const row of rows) {
    const admitted = WORKFLOWS.includes(row.id) && row.id === resolveWorkflow(row);
    assert.equal(strictThreeModeFilter([row]).length === 1, admitted, `${row.id}/${row.workflow ?? "(default)"}`);
  }
  // The panel cannot import pairs.mjs (a classic script), so it re-implements
  // the predicate in rowForMode: the id IS the mode AND its workflow (fusion
  // when absent) agrees. Pin the source so the two rules cannot silently drift.
  const panelSource = fs.readFileSync(path.join(PLUGIN_DIR, "panel.js"), "utf8");
  const rowForMode = /function rowForMode\(pairs, mode\) \{([\s\S]*?)\n  \}/.exec(panelSource);
  assert.ok(rowForMode, "panel.js has rowForMode");
  assert.match(rowForMode[1], /p\.id !== mode/, "the id must BE the mode");
  assert.match(rowForMode[1], /"fusion"/, "an absent workflow is fusion");
  assert.match(rowForMode[1], /wf === mode/, "the workflow must agree with the id");
  // The behavioral half (the panel never shows a non-admitted row) is in
  // panel.test.mjs: "a hand-edited row the admission rule rejects is invisible".
});

// ---- loadPairs: options are the only source of truth ----------------------------

test("loadPairs: a missing, non-array or empty options.pairs means unconfigured (one log line, no throw)", () => {
  for (const pairs of [undefined, null, "nope", 42, {}]) {
    const [lines, log] = collectLog();
    assert.deepEqual(loadPairs({ pairs, log }), { pairs: [] });
    assert.deepEqual(lines, ["pairs: options 中没有组合；三个调用 id 均未配置（0.23 起旧 pairs.json 不再读取）"]);
  }
  const [lines, log] = collectLog();
  assert.deepEqual(loadPairs({ pairs: [], log }), { pairs: [] });
  assert.deepEqual(lines, ["pairs: options 中没有组合；三个调用 id 均未配置（0.23 起旧 pairs.json 不再读取）"]);
});

test("loadPairs: sanitize + strict filter; garbage never throws; disabled rows load but do not serve", () => {
  const [lines, log] = collectLog();
  const { pairs } = loadPairs({
    pairs: [
      { id: "fusion", lead: LEAD, worker: WORKER, enabled: false },
      { id: "auto", lead: LEAD, worker: WORKER },
      null,
      { id: "swarm", lead: LEAD, worker: WORKER, workflow: "swarm" },
    ],
    log,
  });
  assert.deepEqual(pairs.map((pair) => pair.id), ["fusion", "swarm"]);
  assert.equal(pairs[0].enabled, false, "a disabled row loads (the panel shows it struck-through)");
  assert.deepEqual(servedPairs(pairs).map((pair) => pair.id), ["swarm"], "…but only enabled rows serve");
  assert.ok(lines.some((line) => /丢弃组合 auto/.test(line)));
  assert.ok(lines.some((line) => /跳过一条：条目必须是对象/.test(line)));
  assert.deepEqual(loadPairs({ pairs: [null, 42, "x", []] }).pairs, [], "all-garbage loads as unconfigured");
});

test("isPairEnabled/servedPairs: absent means enabled, only false parks a mode", () => {
  assert.equal(isPairEnabled({ id: "fusion" }), true);
  assert.equal(isPairEnabled({ id: "fusion", enabled: false }), false);
  assert.equal(isPairEnabled(null), true);
  const pairs = [{ id: "fusion" }, { id: "swarm", enabled: false }, { id: "advisor" }];
  assert.deepEqual(servedPairs(pairs).map((pair) => pair.id), ["fusion", "advisor"]);
  assert.deepEqual(servedPairs("nope"), []);
});

// ---- resolveModePair: the mode refusal contract ---------------------------------

const MODE_ROWS = [
  { id: "fusion", name: "Fusion · kimi-k31+hy4flash", lead: LEAD, worker: WORKER },
  { id: "swarm", name: "Swarm · kimi-k31+hy4flash", lead: LEAD, worker: WORKER, workflow: "swarm", enabled: false },
];

test("resolveModePair: an exact enabled hit wins, with one weave/ (or legacy fusion/) prefix stripped", () => {
  for (const id of ["fusion", "weave/fusion", "fusion/fusion"]) {
    const { pair, error } = resolveModePair(MODE_ROWS, id);
    assert.equal(error, null, id);
    assert.equal(pair.id, "fusion");
  }
  assert.equal(resolveModePair(MODE_ROWS, " weave/fusion ").pair.id, "fusion", "whitespace is trimmed");
  assert.equal(resolveModePair(MODE_ROWS, "fusion/fusion/fusion").error.modeErrorKind, "unknown", "only ONE prefix is stripped");
});

test("resolveModePair: disabled, unconfigured and unknown are three distinct refusals", () => {
  const disabled = resolveModePair(MODE_ROWS, "weave/swarm");
  assert.equal(disabled.pair, null);
  assert.equal(disabled.error.code, MODE_ERROR_CODE);
  assert.equal(disabled.error.modeErrorKind, "disabled");
  assert.equal(
    disabled.error.message,
    "Weave 的 swarm 模式已停用（调用 id weave/swarm）。已配置的调用 id：fusion。请在 Weave 面板启用后再试。",
  );

  const unconfigured = resolveModePair(MODE_ROWS, "advisor");
  assert.equal(unconfigured.error.modeErrorKind, "unconfigured");
  assert.equal(
    unconfigured.error.message,
    "Weave 的 advisor 模式还没有配置（调用 id weave/advisor）。已配置的调用 id：fusion。" +
      "请在 Weave 面板配置后再试；0.23 起配置只保存在 Magpie 的 Weave 插件选项里，旧 pairs.json 与旧选项键不再读取。",
  );

  const unknown = resolveModePair(MODE_ROWS, "weave/auto");
  assert.equal(unknown.error.modeErrorKind, "unknown", "the retired auto id refuses as unknown, never aliased to fusion");
  assert.equal(
    unknown.error.message,
    "Weave 只有 weave/fusion、weave/swarm、weave/advisor 三个调用 id，请求里的 id 不是其中之一。已配置的调用 id：fusion。",
  );
});

test("resolveModePair: the configured list names enabled ids only, 无 when none; non-array input is all-unconfigured", () => {
  const none = resolveModePair([], "fusion");
  assert.equal(none.error.modeErrorKind, "unconfigured");
  assert.match(none.error.message, /已配置的调用 id：无。/);
  // A disabled row does not count as configured.
  const off = resolveModePair([{ id: "fusion", lead: LEAD, worker: WORKER, enabled: false }], "swarm");
  assert.match(off.error.message, /已配置的调用 id：无。/);
  for (const bad of [undefined, null, "nope"]) {
    assert.equal(resolveModePair(bad, "fusion").error.modeErrorKind, "unconfigured");
    assert.equal(resolveModePair(bad, "weave/whatever").error.modeErrorKind, "unknown");
  }
  assert.equal(MODE_ERROR_CODE, "weave_mode_not_configured");
});

// ---- ids, refs and display names ------------------------------------------------

test("normalizePairId / pairDisplayName helpers", () => {
  assert.equal(normalizePairId("weave/fusion"), "fusion");
  assert.equal(normalizePairId("fusion/swarm"), "swarm", "the legacy provider prefix strips too");
  assert.equal(normalizePairId("Fusion"), "Fusion", "no lowercasing — an unknown id stays actionable");
  assert.equal(normalizePairId(null), "");
  assert.equal(normalizePairId(42), "42", "a non-string stringifies and stays actionable (unknown)");
  assert.equal(pairDisplayName(LEAD, WORKER), "Fusion · kimi-k31+hy4flash");
  assert.equal(pairDisplayName(LEAD, LEAD), "Fusion · kimi-k31", "same-model collapses the +worker part");
  assert.equal(pairDisplayName(LEAD, WORKER, "swarm"), "Swarm · kimi-k31+hy4flash");
  assert.equal(pairDisplayName(LEAD, WORKER, "advisor"), "Advisor · kimi-k31+hy4flash");
  assert.equal(pairDisplayName(LEAD, WORKER, "bogus"), "Fusion · kimi-k31+hy4flash", "an invalid workflow names Fusion");
  assert.equal(pairDisplayName("", WORKER), "", "no lead, no name");
  assert.equal(pairDisplayName("opus-anywhere", WORKER), "Fusion · opus-anywhere+hy4flash", "a bare ref is its own short name");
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

test("normalizeWorkflow / resolveWorkflow: absent or invalid resolves to fusion (invalid logs)", () => {
  assert.equal(normalizeWorkflow(undefined), "fusion");
  assert.equal(normalizeWorkflow(""), "fusion");
  assert.equal(normalizeWorkflow("swarm"), "swarm");
  const [lines, log] = collectLog();
  assert.equal(normalizeWorkflow("bogus", { log }), "fusion");
  assert.equal(normalizeWorkflow(42, { log }), "fusion");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /workflow "bogus" 不合法（只支持 fusion\/swarm\/advisor），按 fusion 处理/);
  assert.equal(resolveWorkflow({ workflow: "advisor" }), "advisor");
  assert.equal(resolveWorkflow({ workflow: "bogus" }), "fusion");
  assert.equal(resolveWorkflow({}), "fusion");
});

// ---- workflowOptions -------------------------------------------------------------

test("WORKFLOW_OPTION_SPECS: the public per-workflow option surface", () => {
  assert.deepEqual(Object.keys(WORKFLOW_OPTION_SPECS.fusion), ["maxVerifierSteps", "verifierModel"]);
  assert.ok(Object.keys(WORKFLOW_OPTION_SPECS.swarm).includes("maxWorkers"));
  assert.deepEqual(WORKFLOW_OPTION_SPECS.swarm.maxWorkers, { kind: "int", min: 1, max: 4 });
  assert.deepEqual(WORKFLOW_OPTION_SPECS.swarm.verifierModel, { kind: "model" });
  assert.deepEqual(WORKFLOW_OPTION_SPECS.advisor.mode, { kind: "enum", values: ["on_demand", "proactive"] });
  assert.deepEqual(WORKFLOW_OPTION_SPECS.advisor.reviewEverySteps, { kind: "int", min: 1, max: 50 });
});

test("normalizeWorkflowOptions: known keys clamp/validate, unknown keys and garbage are logged+ignored", () => {
  const [lines, log] = collectLog();
  const options = normalizeWorkflowOptions(
    "swarm",
    {
      maxWorkers: "3", // numeric strings are accepted (panel fields arrive as strings)
      maxReverify: 99, // clamped into [0, 5]
      verifierMode: "sometimes", // not an enum member
      verifierModel: "dumate/", // not a routable ref
      unknownKnob: true, // not in the spec
      maxWorkerSteps: "lots", // not a number
    },
    { log },
  );
  assert.deepEqual(options, { maxWorkers: 3, maxReverify: 5 });
  assert.ok(lines.some((line) => /swarm workflowOptions\.maxReverify 99 已钳制到 5/.test(line)));
  assert.ok(lines.some((line) => /swarm workflowOptions\.verifierMode 必须是 auto\/off，已忽略/.test(line)));
  assert.ok(lines.some((line) => /swarm workflowOptions\.verifierModel dumate\/ 不是 provider\/model 或路由组名形式，已忽略/.test(line)));
  assert.ok(lines.some((line) => /swarm workflowOptions 忽略未知字段 unknownKnob/.test(line)));
  assert.ok(lines.some((line) => /swarm workflowOptions\.maxWorkerSteps 不是数字，已忽略/.test(line)));
  // Non-object input and absent input both normalize to {}.
  const [lines2, log2] = collectLog();
  assert.deepEqual(normalizeWorkflowOptions("advisor", "nope", { log: log2 }), {});
  assert.ok(lines2.some((line) => /advisor workflowOptions 必须是对象，已忽略/.test(line)));
  assert.deepEqual(normalizeWorkflowOptions("advisor", undefined), {});
  // A verifierModel pointing at weave itself is refused.
  const [lines3, log3] = collectLog();
  assert.deepEqual(normalizeWorkflowOptions("swarm", { verifierModel: "weave/fusion" }, { log: log3 }), {});
  assert.ok(lines3.some((line) => /不能指向 weave 自身/.test(line)));
});

test("validatePair carries normalized workflowOptions only when non-empty; verifierModel is fusion/swarm-only", () => {
  const bare = validatePair({ id: "swarm", lead: LEAD, worker: WORKER, workflow: "swarm", workflowOptions: {} }).pair;
  assert.equal("workflowOptions" in bare, false, "an empty options object is the default shape");
  const swarm = validatePair({
    id: "swarm",
    lead: LEAD,
    worker: WORKER,
    workflow: "swarm",
    workflowOptions: { maxWorkers: 2, verifierModel: "dumate/kimi-k31" },
  }).pair;
  assert.deepEqual(swarm.workflowOptions, { maxWorkers: 2, verifierModel: "dumate/kimi-k31" });
  assert.equal(resolveVerifierModel(swarm), "dumate/kimi-k31");
  // A fusion row carries the same verifier option (0.23.3 route knob).
  const fusion = validatePair({ id: "fusion", lead: LEAD, worker: WORKER, workflowOptions: { verifierModel: "p/v" } }).pair;
  assert.deepEqual(fusion.workflowOptions, { verifierModel: "p/v" });
  assert.equal(resolveVerifierModel(fusion), "p/v");
  // On an advisor row verifierModel is an unknown key: dropped with a log.
  const [lines, log] = collectLog();
  const advisor = validatePair({ id: "advisor", lead: LEAD, worker: WORKER, workflow: "advisor", workflowOptions: { verifierModel: "p/v" } }, { log }).pair;
  assert.equal("workflowOptions" in advisor, false);
  assert.ok(lines.some((line) => /advisor workflowOptions 忽略未知字段 verifierModel/.test(line)));
  assert.equal(resolveVerifierModel(advisor), "", "advisor pairs have no verifier override");
  // verifierModel field-level refusals (non-string, malformed, self-ref).
  assert.match(
    validatePair({ id: "swarm", lead: LEAD, worker: WORKER, workflow: "swarm", workflowOptions: { verifierModel: 42 } }).error,
    /verifierModel 必须是 provider\/model 或路由组名字符串/,
  );
  assert.match(
    validatePair({ id: "swarm", lead: LEAD, worker: WORKER, workflow: "swarm", workflowOptions: { verifierModel: "weave/x" } }).error,
    /verifierModel 不能指向 weave 自身/,
  );
  // resolveWorkflowOptions resolves against the pair's own workflow.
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

test("resolveContextLimit/resolveOutputLimit: Lead's catalog window, then the defaults (0.23: no explicit step)", () => {
  // Without a catalog the historical defaults apply.
  assert.equal(resolveContextLimit({}), 200_000);
  assert.equal(resolveOutputLimit({}), 8_192);
  // The primary Lead's catalog window wins over the defaults.
  assert.equal(resolveContextLimit({ lead: "p/lead-1m" }, { catalog: LIMITS_CATALOG }), 1_000_000);
  assert.equal(resolveOutputLimit({ lead: "p/lead-1m" }, { catalog: LIMITS_CATALOG }), 64_000);
  // A missing entry or an unknown (0) window falls through to the defaults.
  assert.equal(resolveContextLimit({ lead: "p/missing" }, { catalog: LIMITS_CATALOG }), 200_000);
  assert.equal(resolveContextLimit({ lead: "p/unknown" }, { catalog: LIMITS_CATALOG }), 200_000);
  assert.equal(resolveOutputLimit({ lead: "p/unknown" }, { catalog: LIMITS_CATALOG }), 8_192);
  // The catalog value is clamped into the advertised range.
  assert.equal(resolveContextLimit({ lead: "p/tiny" }, { catalog: LIMITS_CATALOG }), MIN_CONTEXT_LIMIT);
  assert.equal(resolveContextLimit({ lead: "p/huge" }, { catalog: LIMITS_CATALOG }), MAX_CONTEXT_LIMIT);
  assert.equal(resolveOutputLimit({ lead: "p/tiny" }, { catalog: LIMITS_CATALOG }), MIN_OUTPUT_LIMIT);
  assert.equal(resolveOutputLimit({ lead: "p/huge" }, { catalog: LIMITS_CATALOG }), MAX_OUTPUT_LIMIT);
  // 0.23: the pair-level contextLimit/outputLimit fields are gone — a
  // hand-built row carrying them is read exactly like one without.
  assert.equal(resolveContextLimit({ lead: "p/lead-1m", contextLimit: 4_000 }, { catalog: LIMITS_CATALOG }), 1_000_000);
  assert.equal(resolveOutputLimit({ lead: "p/lead-1m", outputLimit: 100 }, { catalog: LIMITS_CATALOG }), 64_000);
  // Only the PRIMARY Lead counts: the Worker's window is never advertised.
  assert.equal(resolveContextLimit({ lead: "p/missing", worker: "p/lead-1m" }, { catalog: LIMITS_CATALOG }), 200_000);
  // A non-array catalog is "no catalog", never a throw.
  assert.equal(resolveContextLimit({ lead: "p/lead-1m" }, { catalog: null }), 200_000);
  assert.equal(resolveContextLimit({ lead: "p/lead-1m" }, { catalog: { "p/lead-1m": { context: 1_000_000 } } }), 200_000);
  assert.equal(resolveContextLimit({ lead: "p/lead-1m" }, { catalog: "nope" }), 200_000);
  assert.equal(resolveOutputLimit({ lead: "p/lead-1m" }, { catalog: undefined }), 8_192);
  // The resolvers read routing-group metadata too.
  assert.equal(resolveContextLimit({ lead: "group/team-pool:high" }, { catalog: LIMITS_CATALOG }), 2_000_000);
  assert.equal(resolveOutputLimit({ lead: "team-pool" }, { catalog: LIMITS_CATALOG }), 32_000);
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
  // No/ill-shaped catalog -> 0, never a throw.
  assert.equal(resolveMaxContext({ lead: "p/lead" }), 0);
  assert.equal(resolveMaxContext({ lead: "p/lead" }, { catalog: null }), 0);
  assert.equal(resolveMaxContext({ lead: "p/lead" }, { catalog: "nope" }), 0);
  // Clamp: raw 9M -> MAX_CONTEXT_LIMIT (4M), still above the 1M context.
  assert.equal(
    resolveMaxContext({ lead: "p/huge" }, { catalog: [{ id: "p/huge", context: 1_000_000, maxContext: 9_000_000 }] }),
    MAX_CONTEXT_LIMIT,
  );
  // A huge catalog context (3M) keeps the clamped 4M maxContext…
  assert.equal(
    resolveMaxContext({ lead: "p/lead" }, { catalog: [{ id: "p/lead", context: 3_000_000, maxContext: 9_000_000 }] }),
    MAX_CONTEXT_LIMIT,
  );
  // …but when the clamped context already IS the clamp (9M -> 4M and 9M -> 4M),
  // the clamped maxContext no longer beats it -> 0.
  assert.equal(resolveMaxContext({ lead: "p/lead" }, { catalog: [{ id: "p/lead", context: 9_000_000, maxContext: 9_000_000 }] }), 0);
  // 0.23: a pair-level contextLimit field does not interact (the field is gone).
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
  modalityEntry("p/legacy", undefined), // old-format snapshot: no `input` array at all
  modalityEntry("p/empty", []),
];

test("resolveInputModalities/resolveImageForward: derived from the data path (Lead's input, +image iff forwarded)", () => {
  const mod = (pair, catalog = MODALITY_CATALOG) => resolveInputModalities(pair, { catalog });
  const fwd = (pair, catalog = MODALITY_CATALOG) => resolveImageForward(pair, { catalog });

  // text Lead + vision Worker: forwarding ON, image is declared.
  const retina = { id: "retina", lead: "p/text", worker: "p/vision" };
  assert.equal(fwd(retina), true);
  assert.deepEqual(mod(retina), ["text", "image"]);

  // vision Lead + text Worker: the Lead already takes images -> no forwarding, image declared from the Lead.
  const visionLead = { id: "vl", lead: "p/vision", worker: "p/text" };
  assert.equal(fwd(visionLead), false);
  assert.deepEqual(mod(visionLead), ["text", "image"]);

  // vision Lead + vision Worker: the Lead has image, so forwarding is OFF.
  assert.equal(fwd({ lead: "p/vision", worker: "p/vision" }), false);
  assert.deepEqual(mod({ lead: "p/vision", worker: "p/vision" }), ["text", "image"]);

  // text Lead + text Worker: nothing to forward.
  assert.deepEqual(mod({ lead: "p/text", worker: "p/text" }), ["text"]);

  // Unknown / old-format entries are NEVER assumed to lack image: forwarding
  // needs positive knowledge that the Lead is text-only (stripping pixels off
  // a Lead of unknown modality could send them to a text-only model).
  assert.equal(fwd({ lead: "p/legacy", worker: "p/vision" }), false, "an unknown Lead does not forward");
  assert.deepEqual(mod({ lead: "p/legacy", worker: "p/vision" }), ["text"]);
  assert.equal(fwd({ lead: "p/empty", worker: "p/vision" }), false, "an empty input array is unknown too");
  assert.equal(fwd({ lead: "p/missing", worker: "p/vision" }), false);
  assert.equal(fwd({ lead: "p/text", worker: "p/legacy" }), false, "an unknown Worker is assumed NOT to take images");
  assert.equal(fwd({ lead: "p/text", worker: "p/empty" }), false);
  assert.equal(fwd({ lead: "p/text", worker: "p/missing" }), false);
  assert.deepEqual(mod({ lead: "p/empty" }), ["text"]);
  assert.deepEqual(mod({ lead: "p/missing" }), ["text"]);

  // A non-array catalog is "no catalog": forwarding off, ["text"].
  for (const catalog of [undefined, null, {}, "nope"]) {
    assert.equal(resolveImageForward(retina, { catalog }), false);
    assert.deepEqual(resolveInputModalities(retina, { catalog }), ["text"]);
  }
  // The declared list never duplicates a modality.
  assert.deepEqual(mod({ lead: "p/vision", worker: "p/vision" }, [modalityEntry("p/vision", ["image", "text", "image"])]), ["image", "text"]);
});

// ---- the strategy constants (0.23: no per-pair fields) ----------------------------

test("the strategy resolvers return the built-in constants and ignore 0.22 pair fields", () => {
  assert.equal(DEFAULT_LEAD_TIMEOUT_MS, 180_000);
  assert.equal(DEFAULT_MAX_LEAD_STEPS, 8);
  assert.equal(DEFAULT_LEAD_COOLDOWN_MS, 60_000);
  assert.equal(DEFAULT_LEAD_CONTEXT_BUDGET_BYTES, 1_000_000);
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
  assert.equal(resolveMaxLeadSteps(legacy), 8);
  assert.equal(resolveLeadCooldownMs(legacy), 60_000);
  assert.equal(resolveLeadContextBudgetBytes(legacy), 1_000_000);
  assert.equal(resolveLeadTools(legacy), null, "no Lead tool ceiling");
  assert.equal(resolvePairWorkerTools(legacy), null, "no Worker tool ceiling");
  assert.deepEqual(resolveLeadRoutes(legacy), [LEAD], "exactly the pair's own lead — no fallbacks field anymore");
  assert.deepEqual(resolveLeadRoutes({ lead: "" }), [], "a hand-built pair with an empty lead has no route");
});

// ---- engineCacheKey -----------------------------------------------------------------

test("engineCacheKey: resolved routes + worker + constants + imageForward + workflow(Options)", () => {
  const pair = { id: "fusion", lead: LEAD, worker: WORKER };
  const expected = [
    JSON.stringify([LEAD]), // the resolved route list, JSON-encoded
    WORKER,
    "180000", // leadTimeoutMs
    "8", // maxLeadSteps
    "60000", // leadCooldownMs
    "1000000", // leadContextBudgetBytes
    "null", // leadTools
    "null", // workerTools
    "0", // imageForward
    "fusion",
    "{}", // workflowOptions
  ].join("\n");
  assert.equal(engineCacheKey(pair), expected);
  // A pre-resolved route list is accepted as-is (no double resolve).
  assert.equal(engineCacheKey(pair, { routes: resolveLeadRoutes(pair) }), expected);
  // The image-forwarding flag is part of the key: a catalog flip rebuilds the engine.
  assert.notEqual(engineCacheKey(pair, { imageForward: true }), expected);
  assert.ok(engineCacheKey(pair, { imageForward: true }).includes("\n1\n"));
  // 0.22 strategy fields do NOT reach the key — same engine, same key.
  assert.equal(
    engineCacheKey({ ...pair, leadTimeoutMs: 5_000, maxLeadSteps: 3, leadCooldownMs: 0, leadTools: ["x"], leadFallbacks: ["p/fb"] }),
    expected,
  );
  // The worker and the workflowOptions DO reach the key.
  assert.notEqual(engineCacheKey({ ...pair, worker: "p/other" }), expected);
  const swarm = { id: "swarm", lead: LEAD, worker: WORKER, workflow: "swarm", workflowOptions: { maxWorkers: 2 } };
  assert.ok(engineCacheKey(swarm).endsWith('\nswarm\n{"maxWorkers":2}'));
  // The route list is JSON-encoded: '|' (or any) characters inside an id
  // cannot collide with list separators.
  assert.ok(engineCacheKey({ lead: "a|b", worker: WORKER }).startsWith('["a|b"]\n'));
});

// ---- misc ---------------------------------------------------------------------------

test("fusionDataDir/PAIRS_DIRNAME: the engine store directory under home (pairs no longer live there)", () => {
  assert.equal(PAIRS_DIRNAME, ".magpie-fusion");
  assert.equal(fusionDataDir(path.join("home", "user")), path.join("home", "user", ".magpie-fusion"));
});

test("fusion workflowOptions accept verifierModel like swarm (route knob, default unchanged)", () => {
  // The fusion spec now carries the model kind; normalize validates it.
  assert.deepEqual(WORKFLOW_OPTION_SPECS.fusion.verifierModel, { kind: "model" });
  const [lines, log] = collectLog();
  const options = normalizeWorkflowOptions("fusion", { verifierModel: "dumate/kimi-k31", junk: 1 }, { log });
  assert.deepEqual(options, { verifierModel: "dumate/kimi-k31" });
  assert.ok(lines.some((line) => /fusion workflowOptions 忽略未知字段 junk/.test(line)));
  // Garbage and self-refs are dropped with the same messages as swarm.
  const [lines2, log2] = collectLog();
  assert.deepEqual(normalizeWorkflowOptions("fusion", { verifierModel: "dumate/" }, { log: log2 }), {});
  assert.ok(lines2.some((line) => /不是 provider\/model 或路由组名形式，已忽略/.test(line)));
  const [lines3, log3] = collectLog();
  assert.deepEqual(normalizeWorkflowOptions("fusion", { verifierModel: "weave/fusion" }, { log: log3 }), {});
  assert.ok(lines3.some((line) => /不能指向 weave 自身/.test(line)));
  // resolveVerifierModel resolves on a fusion pair too.
  const pair = validatePair({ id: "fusion", lead: LEAD, worker: WORKER, workflowOptions: { verifierModel: "p/v" } }).pair;
  assert.deepEqual(pair.workflowOptions, { verifierModel: "p/v" });
  assert.equal(resolveVerifierModel(pair), "p/v");
});
