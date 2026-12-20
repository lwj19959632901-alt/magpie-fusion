// Magpie plugin pair tests: preset lead/worker pairs loaded from
// ~/.magpie-fusion/pairs.json (or FUSION_PAIRS_FILE), no built-in default
// pair, validation/skip/dedup/cap rules, the lead failover extension
// (leadFallbacks / leadTimeoutMs / leadTools / workerTools / resolveLeadRoutes / engineCacheKey), the
// CLI round-trip, the config() model registration and the model-id -> pair
// resolution.
//
// Run with: node --test test/*.test.mjs (from gateway/plugin).
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import FusionPlugin, { AUTO_MODEL, PROVIDER_ID } from "../index.mjs";
import { createFusionEngine } from "../engine.mjs";
import { createCoordinator } from "../../coordinator.mjs";
import { createGatewayStore } from "../../store.mjs";
import {
  DEFAULT_CONTEXT_LIMIT,
  DEFAULT_LEAD_COOLDOWN_MS,
  DEFAULT_LEAD_CONTEXT_BUDGET_BYTES,
  DEFAULT_LEAD_TIMEOUT_MS,
  EMPTY_PAIRS_REVISION,
  HOT_SCHEMA_VERSION,
  DEFAULT_MAX_LEAD_STEPS,
  DEFAULT_OUTPUT_LIMIT,
  MAX_CONTEXT_LIMIT,
  MAX_LEAD_COOLDOWN_MS,
  MAX_LEAD_CONTEXT_BUDGET_BYTES,
  MAX_LEAD_FALLBACKS,
  MAX_LEAD_TIMEOUT_MS,
  MAX_MAX_LEAD_STEPS,
  MAX_OUTPUT_LIMIT,
  MIN_CONTEXT_LIMIT,
  MIN_LEAD_COOLDOWN_MS,
  MIN_LEAD_CONTEXT_BUDGET_BYTES,
  MIN_LEAD_TIMEOUT_MS,
  MIN_MAX_LEAD_STEPS,
  MIN_OUTPUT_LIMIT,
  MODE_ERROR_CODE,
  PAIR_ID_PATTERN,
  applyOptionOverrides,
  catalogEntryFor,
  defaultPairsFile,
  defaultPairsFeedFile,
  engineCacheKey,
  isPairEnabled,
  isWeaveSelfRef,
  isQualifiedModelId,
  isRoutableModelId,
  isRoutingGroupRef,
  stripRoutingGroupRefSuffix,
  loadPairs,
  normalizeContextLimit,
  normalizePairsList,
  pairsLockFile,
  normalizeLeadCooldownMs,
  normalizeLeadContextBudgetBytes,
  normalizeLeadTimeoutMs,
  normalizeMaxLeadSteps,
  normalizeOutputLimit,
  normalizePairId,
  renderPairsJs,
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
  resolvePairsFile,
  readPairsRevision,
  sanitizeLeadFallbacks,
  sanitizePairs,
  servedPairs,
  validatePair,
  validatePairEntries,
  validatePairsStrict,
  withPairsLock,
  writePairsDocumentAtomic,
  writePairsJs,
} from "../pairs.mjs";
import { catalogFromModelsPayload, renderModelsJs } from "../models.mjs";

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(PLUGIN_DIR, "pairs-cli.mjs");
const LEAD = "dumate/kimi-k31";
const WORKER = "workbuddy/hy4flash";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-pairs-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writePairsFile(dir, doc) {
  const file = path.join(dir, "pairs.json");
  fs.writeFileSync(file, typeof doc === "string" ? doc : JSON.stringify(doc, null, 2), "utf8");
  return file;
}

/** Point the plugin's default resolution at `file` for the duration of a test. */
function usePairsFile(t, file) {
  const previous = process.env.FUSION_PAIRS_FILE;
  process.env.FUSION_PAIRS_FILE = file;
  t.after(() => {
    if (previous === undefined) delete process.env.FUSION_PAIRS_FILE;
    else process.env.FUSION_PAIRS_FILE = previous;
  });
}

/**
 * Every FusionPlugin construction must isolate the catalog snapshot: pointing
 * `modelsCatalogFile` at a path that never exists keeps the tests from reading
 * the REAL .generated/models.js, whose contents drift with the live gateway
 * (a real 1M window would silently change every limit assertion).
 */
function absentCatalog(dir) {
  return path.join(dir, "models.js");
}

/**
 * A createEngine seam that swaps the real LLM caller for a canned direct
 * answer — the orphan tool_result probes degrade into a fresh turn, so the
 * marker text is the "this pair served the request" proof (no network).
 */
function servingEngine() {
  const callLlm = async () => ({
    content: [{ type: "text", text: "fusion-pairs-marker" }],
    text: "fusion-pairs-marker",
    toolUses: [],
    usage: { input_tokens: 1, output_tokens: 1 },
    stopReason: "end_turn",
  });
  return (options) => createFusionEngine({ ...options, store: createGatewayStore({ file: ":memory:" }), callLlm });
}

// ---- file location --------------------------------------------------------

test("pairs file: env override wins, otherwise USERPROFILE/.magpie-fusion", () => {
  assert.equal(
    resolvePairsFile({ env: { FUSION_PAIRS_FILE: "./some/dir/pairs.json" } }),
    path.resolve("./some/dir/pairs.json"),
  );
  const home = os.tmpdir();
  assert.equal(
    resolvePairsFile({ env: { USERPROFILE: home } }),
    path.join(home, ".magpie-fusion", "pairs.json"),
  );
  assert.equal(defaultPairsFile({ USERPROFILE: home }), path.join(home, ".magpie-fusion", "pairs.json"));
  // An explicit argument beats the env variable.
  assert.equal(
    resolvePairsFile({ file: "./explicit.json", env: { FUSION_PAIRS_FILE: "./env.json" } }),
    path.resolve("./explicit.json"),
  );
});

// ---- fallbacks ------------------------------------------------------------

test("missing pairs file falls back to the fusion pair built from the plugin options", (t) => {
  const file = path.join(tempDir(t), "missing", "pairs.json");
  const lines = [];
  const loaded = loadPairs({ file, leadModel: LEAD, workerModel: WORKER, log: (line) => lines.push(line) });
  assert.equal(loaded.source, "default");
  assert.equal(loaded.file, path.resolve(file));
  // 0.22.0: the options-only lane IS the fusion mode — no more "auto" id, and
  // the display name is computed from the mode and both models.
  assert.deepEqual(loaded.pairs, [{ id: "fusion", name: "Fusion · kimi-k31+hy4flash", lead: LEAD, worker: WORKER }]);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /文件不存在/);
});

test("missing pairs file: worker defaults to lead", (t) => {
  const file = path.join(tempDir(t), "missing.json");
  const withLead = loadPairs({ file, leadModel: LEAD });
  assert.deepEqual(withLead.pairs, [{ id: "fusion", name: "Fusion · kimi-k31", lead: LEAD, worker: LEAD }]);

  const empty = loadPairs({ file });
  assert.equal(empty.source, "empty");
  assert.deepEqual(empty.pairs, []);
});

test("malformed JSON falls back once instead of throwing, and reports readError", (t) => {
  const file = writePairsFile(tempDir(t), "{ this is not json");
  const lines = [];
  const loaded = loadPairs({ file, leadModel: LEAD, workerModel: WORKER, log: (line) => lines.push(line) });
  assert.equal(loaded.source, "default");
  assert.deepEqual(loaded.pairs.map((pair) => pair.id), ["fusion"]);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /读取失败/);
  // 0.22.0: an EXISTING but unreadable file is degraded state — every mode
  // refuses with the unavailable wording instead of serving stale options.
  assert.match(loaded.readError, /读取失败/);
  const empty = loadPairs({ file, log: () => {} });
  assert.equal(empty.source, "empty");
  assert.match(empty.readError, /读取失败/);
});

test("a file without a pairs array falls back once instead of throwing, with readError", (t) => {
  const file = writePairsFile(tempDir(t), { pairs: "nope" });
  const lines = [];
  const loaded = loadPairs({ file, leadModel: LEAD, log: (line) => lines.push(line) });
  assert.equal(loaded.source, "default");
  assert.equal(lines.length, 1);
  assert.match(lines[0], /格式不正确/);
  assert.match(loaded.readError, /格式不正确/);
  const missing = loadPairs({ file: path.join(tempDir(t), "missing.json"), leadModel: LEAD });
  assert.equal(missing.readError, "", "a missing file is not degraded state");
});

// ---- lazy migration (0.22.0): legacy ids fold into the three modes ---------

test("migration: a legacy id is renamed to its mode and the rename is logged; a custom name is dropped", (t) => {
  const file = writePairsFile(tempDir(t), {
    pairs: [{ id: "voyager", name: "Fusion · 远航", lead: LEAD, worker: WORKER }],
  });
  const lines = [];
  const loaded = loadPairs({ file, log: (line) => lines.push(line) });
  assert.equal(loaded.source, "file");
  // 0.22.0: the per-pair custom `name` field is gone — a file's custom name
  // never crosses migration; the display name is computed from mode + models.
  assert.deepEqual(loaded.pairs, [{ id: "fusion", name: "Fusion · kimi-k31+hy4flash", lead: LEAD, worker: WORKER }]);
  assert.deepEqual(loaded.normalization.renamed, [{ from: "voyager", to: "fusion" }]);
  assert.deepEqual(loaded.normalization.dropped, []);
  assert.ok(lines.some((line) => /组合 voyager 迁移为 fusion 模式（调用 id weave\/fusion）/.test(line)));
});

test("migration: a file-defined auto is still overridden by the legacy options, then renamed to fusion (P1-2)", (t) => {
  const file = writePairsFile(tempDir(t), {
    pairs: [{ id: "auto", name: "文件里的 auto", lead: "file/lead", worker: "file/worker" }],
  });
  const lines = [];
  const loaded = loadPairs({ file, leadModel: LEAD, workerModel: WORKER, log: (line) => lines.push(line) });
  assert.equal(loaded.source, "file");
  assert.equal(loaded.pairs.length, 1);
  // The panel writes exactly these two options: they win over the file entry,
  // and the stale file name is recomputed from both effective roles.
  assert.deepEqual(loaded.pairs[0], { id: "fusion", name: "Fusion · kimi-k31+hy4flash", lead: LEAD, worker: WORKER });
  assert.deepEqual(loaded.normalization.renamed, [{ from: "auto", to: "fusion" }]);
  assert.ok(lines.some((line) => /插件选项覆盖 pairs\.json 的 auto/.test(line)), "the shadowing is logged");
  assert.ok(lines.some((line) => /file\/lead → dumate\/kimi-k31/.test(line)), "the log names both values");
});

test("migration: an overridden auto does NOT inherit the file's context/output limits", (t) => {
  const file = writePairsFile(tempDir(t), {
    pairs: [
      {
        id: "auto",
        name: "Fusion · k3+hy4flash",
        lead: "file/lead",
        worker: "file/worker",
        contextLimit: 960_000,
        outputLimit: 32_000,
        leadTimeoutMs: 240_000,
        leadFallbacks: ["fallback/one"],
      },
    ],
  });
  const loaded = loadPairs({ file, leadModel: "dumate/kimi-k32", workerModel: WORKER });
  const fusion = loaded.pairs[0];
  assert.equal(fusion.id, "fusion");
  assert.equal(fusion.name, "Fusion · kimi-k32+hy4flash");
  assert.equal(fusion.lead, "dumate/kimi-k32");
  assert.equal(fusion.worker, WORKER);
  // A limit derived from the OLD models must not be claimed by the new ones.
  assert.equal("contextLimit" in fusion, false);
  assert.equal("outputLimit" in fusion, false);
  // Failover policy is not model identity: it stays as the file wrote it.
  assert.equal(fusion.leadTimeoutMs, 240_000);
  assert.deepEqual(fusion.leadFallbacks, ["fallback/one"]);
});

test("migration: option override is per key; a worker-only change keeps the lead's limits", (t) => {
  const file = writePairsFile(tempDir(t), {
    pairs: [{ id: "auto", name: "文件里的 auto", lead: "file/lead", worker: "file/worker", contextLimit: 960_000, outputLimit: 32_000 }],
  });
  // Only the worker differs: lead, limits (they describe the lead) and the
  // named roles all follow the effective values.
  const workerOnly = loadPairs({ file, workerModel: WORKER });
  assert.deepEqual(workerOnly.pairs[0], {
    id: "fusion",
    name: "Fusion · lead+hy4flash",
    lead: "file/lead",
    worker: WORKER,
    contextLimit: 960_000,
    outputLimit: 32_000,
  });

  // Both options equal the file values: no override, no log, limits kept. The
  // file's custom name is dropped for the computed display name either way.
  const lines = [];
  const same = loadPairs({ file, leadModel: "file/lead", workerModel: "file/worker", log: (line) => lines.push(line) });
  assert.deepEqual(same.pairs[0], {
    id: "fusion",
    name: "Fusion · lead+worker",
    lead: "file/lead",
    worker: "file/worker",
    contextLimit: 960_000,
    outputLimit: 32_000,
  });
  assert.equal(lines.some((line) => /插件选项覆盖/.test(line)), false);
});

test("migration: a lead-only change drops the file limits; the same-model name stays short", (t) => {
  const file = writePairsFile(tempDir(t), {
    pairs: [{ id: "auto", lead: "file/lead", worker: "file/worker", contextLimit: 960_000 }],
  });
  const leadOnly = loadPairs({ file, leadModel: "other/pilot" });
  assert.equal(leadOnly.pairs[0].lead, "other/pilot");
  assert.equal(leadOnly.pairs[0].worker, "file/worker");
  assert.equal("contextLimit" in leadOnly.pairs[0], false, "a limit derived from the old lead must be dropped");
  assert.equal(leadOnly.pairs[0].name, "Fusion · pilot+worker");

  // Options that make both roles the same model collapse to one short name.
  const same = loadPairs({ file, leadModel: "file/lead", workerModel: "file/lead" });
  assert.equal(same.pairs[0].name, "Fusion · lead");
});

test("option values that are not routable model refs are ignored with a notice (P1-4)", (t) => {
  const file = writePairsFile(tempDir(t), {
    pairs: [{ id: "auto", lead: "file/lead", worker: "file/worker" }],
  });
  const lines = [];
  const loaded = loadPairs({ file, leadModel: "kimi-k31/", workerModel: "/hy4flash", log: (line) => lines.push(line) });
  // Both options are unusable: the file entry is used as written.
  assert.deepEqual(loaded.pairs[0], { id: "fusion", name: "Fusion · lead+worker", lead: "file/lead", worker: "file/worker" });
  assert.ok(lines.some((line) => /leadModel kimi-k31\/ 不是 provider\/model 或路由组名形式，已忽略/.test(line)));
  assert.ok(lines.some((line) => /workerModel \/hy4flash 不是 provider\/model 或路由组名形式，已忽略/.test(line)));

  // One valid, one invalid: only the valid half overrides.
  const mixed = loadPairs({ file, leadModel: "other/pilot", workerModel: "crew/" });
  assert.equal(mixed.pairs[0].lead, "other/pilot");
  assert.equal(mixed.pairs[0].worker, "file/worker");

  // Bare routing-group names/ids and group/* / auto/* refs are routable.
  const grouped = loadPairs({ file, leadModel: "Opus anywhere", workerModel: "group/team-pool" });
  assert.equal(grouped.pairs[0].lead, "Opus anywhere");
  assert.equal(grouped.pairs[0].worker, "group/team-pool");
  assert.equal(grouped.pairs[0].name, "Fusion · Opus anywhere+team-pool");

  // A weave/... value (and the pre-0.21.0 legacy fusion/... form) IS
  // routable shaped, so load keeps it: routes.mjs refuses it with the exact
  // self-loop message (P1-4's note).
  const loop = loadPairs({ file, leadModel: "weave/auto" });
  assert.equal(loop.pairs[0].lead, "weave/auto");
  assert.equal(loop.pairs[0].worker, "file/worker");
  const legacyLoop = loadPairs({ file, leadModel: "fusion/auto" });
  assert.equal(legacyLoop.pairs[0].lead, "fusion/auto");
  const bareLoop = loadPairs({ file, leadModel: "weave" });
  assert.equal(bareLoop.pairs[0].lead, "weave");
  const legacyBare = loadPairs({ file, leadModel: "fusion" });
  assert.equal(legacyBare.pairs[0].lead, "fusion");
});

test("migration: more than three legacy rows keep one combo per mode, drops logged", (t) => {
  const file = writePairsFile(tempDir(t), {
    pairs: [
      { id: "one", lead: "p/one", worker: "p/w1" },
      { id: "two", lead: "p/two", worker: "p/w2", workflow: "swarm" },
      { id: "three", lead: "p/three", worker: "p/w3" },
      { id: "four", lead: "p/four", worker: "p/w4" },
      { id: "five", lead: "p/five", worker: "p/w5", workflow: "advisor" },
    ],
  });
  const lines = [];
  const loaded = loadPairs({ file, log: (line) => lines.push(line) });
  // Fixed mode order, one combo per mode, the first row of each mode kept.
  assert.deepEqual(loaded.pairs.map((pair) => pair.id), ["fusion", "swarm", "advisor"]);
  assert.equal(loaded.pairs[0].lead, "p/one");
  assert.equal(loaded.pairs[1].lead, "p/two");
  assert.equal(loaded.pairs[2].lead, "p/five");
  assert.deepEqual(loaded.normalization.dropped, [
    { id: "three", workflow: "fusion", lead: "p/three" },
    { id: "four", workflow: "fusion", lead: "p/four" },
  ]);
  assert.ok(lines.some((line) => /迁移丢弃组合 three（fusion，lead p\/three）：fusion 模式保留 one/.test(line)));
  assert.ok(lines.some((line) => /迁移丢弃组合 four（fusion，lead p\/four）：fusion 模式保留 one/.test(line)));
  // A legacy doc folds losslessly for reads: the file itself is untouched.
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).pairs.length, 5, "reads NEVER write");
});

test("migration: the same workflow twice keeps the exact-mode id, an id naming another mode never claims its slot", () => {
  const normalized = normalizePairsList(
    [
      { id: "x", lead: "p/x", worker: "p/w" },
      { id: "fusion", lead: "p/exact", worker: "p/w" },
      { id: "swarm", lead: "p/not-swarm", worker: "p/w" },
    ],
    { log: () => {} },
  );
  assert.deepEqual(normalized.pairs.map((pair) => pair.id), ["fusion"]);
  assert.equal(normalized.pairs[0].lead, "p/exact", "the exact-mode id wins its own slot");
  assert.deepEqual(normalized.dropped, [
    { id: "x", workflow: "fusion", lead: "p/x" },
    { id: "swarm", workflow: "fusion", lead: "p/not-swarm" },
  ]);
});

test("migration: an id naming another mode claims its own workflow's slot", () => {
  const normalized = normalizePairsList(
    [
      { id: "swarm", lead: "p/fusionish", worker: "p/w" },
      { id: "s1", lead: "p/swarm", worker: "p/w", workflow: "swarm" },
    ],
    { log: () => {} },
  );
  // The `swarm` id without a workflow is legacy FUSION material: it becomes
  // the fusion mode and never evicts the real swarm row.
  assert.deepEqual(normalized.pairs.map((pair) => pair.id), ["fusion", "swarm"]);
  assert.equal(normalized.pairs[0].lead, "p/fusionish");
  assert.equal(normalized.pairs[1].lead, "p/swarm");
  assert.deepEqual(normalized.renamed, [
    { from: "swarm", to: "fusion" },
    { from: "s1", to: "swarm" },
  ]);
});

// ---- validation -----------------------------------------------------------

test("self-loop pairs (weave or legacy fusion provider segment) are skipped and logged", (t) => {
  const file = writePairsFile(tempDir(t), {
    pairs: [
      { id: "fusion", lead: "weave/auto", worker: WORKER },
      { id: "swarm", lead: LEAD, worker: "weave/other", workflow: "swarm" },
      { id: "advisor", lead: "fusion/auto", worker: WORKER, workflow: "advisor" },
      { id: "fine", lead: LEAD, worker: WORKER },
    ],
  });
  const lines = [];
  const loaded = loadPairs({ file, leadModel: LEAD, workerModel: WORKER, log: (line) => lines.push(line) });
  assert.deepEqual(loaded.pairs.map((pair) => pair.id), ["fusion"]);
  assert.equal(loaded.pairs[0].lead, LEAD, "the `fine` row migrated to fusion; the self-loops were skipped");
  assert.equal(lines.filter((line) => /不能指向 weave 自身/.test(line)).length, 3);
});

test("duplicate ids are deduplicated (first wins), then folded into the mode", (t) => {
  const file = writePairsFile(tempDir(t), {
    pairs: [
      { id: "dup", lead: "first/lead", worker: "first/worker" },
      { id: "dup", lead: "second/lead", worker: "second/worker" },
    ],
  });
  const lines = [];
  const loaded = loadPairs({ file, leadModel: LEAD, workerModel: WORKER, log: (line) => lines.push(line) });
  assert.deepEqual(loaded.pairs.map((pair) => pair.id), ["fusion"]);
  assert.equal(loaded.pairs[0].lead, "first/lead");
  assert.ok(lines.some((line) => /重复 id dup/.test(line)));
});

test("invalid entries are skipped: bad id, empty lead/worker, non-object", () => {
  assert.match(PAIR_ID_PATTERN.source, /A-Za-z0-9/);
  assert.ok(validatePair({ id: "bad id", lead: LEAD, worker: WORKER }).error);
  assert.ok(validatePair({ id: "", lead: LEAD, worker: WORKER }).error);
  assert.ok(validatePair({ id: "x".repeat(41), lead: LEAD, worker: WORKER }).error);
  assert.ok(validatePair({ id: "ok", lead: "", worker: WORKER }).error);
  assert.ok(validatePair({ id: "ok", lead: LEAD, worker: "" }).error);
  assert.ok(validatePair(null).error);
  assert.ok(validatePair([1]).error);

  const valid = validatePair({ id: "ok", lead: LEAD, worker: WORKER });
  assert.deepEqual(valid, { pair: { id: "ok", name: "Fusion · kimi-k31+hy4flash", lead: LEAD, worker: WORKER } });
  // 0.22.0: a custom `name` is ignored and dropped, never carried through.
  assert.deepEqual(validatePair({ id: "ok", name: "自定义", lead: LEAD, worker: WORKER }), valid);
});

test("bare routing-group refs are accepted; malformed slash forms and fusion self-loops are refused", () => {
  assert.equal(isQualifiedModelId("dumate/kimi-k31"), true);
  assert.equal(isQualifiedModelId("p/a/b"), true, "only the FIRST slash splits provider/model");
  assert.equal(isQualifiedModelId("kimi-k31"), false);
  assert.equal(isQualifiedModelId("dumate/"), false);
  assert.equal(isQualifiedModelId("/kimi-k31"), false);
  assert.equal(isQualifiedModelId("  "), false);
  assert.equal(isQualifiedModelId(undefined), false);

  assert.equal(isRoutableModelId("kimi-k31"), true, "bare model/group name is routable");
  assert.equal(isRoutableModelId("Opus anywhere"), true);
  assert.equal(isRoutableModelId("group/opus-anywhere"), true);
  assert.equal(isRoutableModelId("auto/glm-5.3:high[1m]"), true);
  assert.equal(isWeaveSelfRef("weave"), true);
  assert.equal(isWeaveSelfRef("Weave:high[1m]"), true);
  assert.equal(isWeaveSelfRef("weave/auto"), true);
  assert.equal(isWeaveSelfRef("WEAVE/auto"), true);
  assert.equal(isWeaveSelfRef("fusion"), true, "the pre-0.21.0 provider id stays refused");
  assert.equal(isWeaveSelfRef("Fusion:high[1m]"), true);
  assert.equal(isWeaveSelfRef("fusion/auto"), true);
  assert.equal(isWeaveSelfRef("group/weave"), false);
  assert.equal(isWeaveSelfRef("weave-pro"), false);
  assert.equal(isWeaveSelfRef("group/fusion"), false);
  assert.equal(isWeaveSelfRef("fusion-pro"), false);
  assert.equal(isRoutableModelId("dumate/"), false);
  assert.equal(isRoutableModelId("/kimi-k31"), false);
  assert.equal(isRoutableModelId("  "), false);
  assert.equal(isRoutableModelId(undefined), false);

  assert.equal(isRoutingGroupRef("group/opus-anywhere"), true);
  assert.equal(isRoutingGroupRef("auto/glm-5.3:high[1m]"), true);
  assert.equal(isRoutingGroupRef("AUTO/x"), true);
  assert.equal(isRoutingGroupRef("dumate/kimi-k31"), false);
  assert.equal(isRoutingGroupRef("group/"), false);
  assert.equal(isRoutingGroupRef("group"), false);
  assert.equal(stripRoutingGroupRefSuffix("auto/glm-5.3:high[1m]"), "auto/glm-5.3");
  assert.equal(stripRoutingGroupRefSuffix("group/team:max"), "group/team");
  assert.equal(stripRoutingGroupRefSuffix("group/team:none[1m]"), "group/team");
  assert.equal(stripRoutingGroupRefSuffix("group/team:off"), "group/team");

  assert.equal(validatePair({ id: "x", lead: "kimi-k31", worker: WORKER }).error, undefined);
  assert.equal(validatePair({ id: "x", lead: LEAD, worker: "hy4flash" }).error, undefined);
  assert.equal(validatePair({ id: "x", lead: "Opus anywhere", worker: "group/team-pool" }).error, undefined);
  assert.match(validatePair({ id: "x", lead: "dumate/", worker: WORKER }).error, /不是 provider\/model 或路由组名形式/);
  assert.match(validatePair({ id: "x", lead: LEAD, worker: "/kimi-k31" }).error, /不是 provider\/model 或路由组名形式/);
  assert.match(validatePair({ id: "x", lead: "weave", worker: WORKER }).error, /不能指向 weave 自身/);
  assert.match(validatePair({ id: "x", lead: "Weave:high[1m]", worker: WORKER }).error, /不能指向 weave 自身/);
  assert.match(validatePair({ id: "x", lead: "weave/auto", worker: WORKER }).error, /不能指向 weave 自身/);
  assert.match(validatePair({ id: "x", lead: "fusion", worker: WORKER }).error, /不能指向 weave 自身/);
  assert.match(validatePair({ id: "x", lead: "Fusion/auto", worker: WORKER }).error, /不能指向 weave 自身/);
});

test("sanitizePairs has no count cap: a long legacy file folds into the three modes", (t) => {
  const many = Array.from({ length: 15 }, (_, index) => ({
    id: `pair${index}`,
    lead: `p/lead${index}`,
    worker: `p/worker${index}`,
  }));
  const sanitized = sanitizePairs(many);
  assert.equal(sanitized.length, 15, "the cap moved into normalizePairsList: all rows survive sanitize");

  const file = writePairsFile(tempDir(t), { pairs: many });
  const lines = [];
  const loaded = loadPairs({ file, leadModel: LEAD, workerModel: WORKER, log: (line) => lines.push(line) });
  assert.deepEqual(loaded.pairs.map((pair) => pair.id), ["fusion"]);
  assert.equal(loaded.pairs[0].lead, "p/lead0");
  assert.equal(loaded.normalization.dropped.length, 14);
  assert.ok(lines.some((line) => /迁移丢弃组合 pair14/.test(line)));
});

// ---- the mode resolver (0.22.0) --------------------------------------------

test("resolveModePair: enabled hit, prefixes, the retired auto id, and every refusal kind", () => {
  const pairs = [
    { id: "fusion", name: "A", lead: "p/l", worker: "p/w" },
    { id: "swarm", name: "B", lead: LEAD, worker: WORKER, workflow: "swarm", enabled: false },
  ];
  assert.equal(resolveModePair(pairs, "fusion").pair.id, "fusion");
  assert.equal(resolveModePair(pairs, "weave/fusion").pair.id, "fusion");
  assert.equal(resolveModePair(pairs, "fusion/fusion").pair.id, "fusion", "legacy provider prefix still normalizes");
  assert.equal(resolveModePair(pairs, "auto").error.modeErrorKind, "unknown", "the retired auto call id refuses explicitly, no silent alias");
  assert.equal(resolveModePair(pairs, "weave/auto").error.modeErrorKind, "unknown");

  const disabled = resolveModePair(pairs, "swarm");
  assert.equal(disabled.pair, null);
  assert.equal(disabled.error.code, MODE_ERROR_CODE);
  assert.equal(disabled.error.modeErrorKind, "disabled");
  assert.match(disabled.error.message, /swarm 模式已停用（调用 id weave\/swarm）。已配置的调用 id：fusion。请在 Weave 面板启用后再试。/);

  const unconfigured = resolveModePair(pairs, "advisor");
  assert.equal(unconfigured.error.modeErrorKind, "unconfigured");
  assert.match(unconfigured.error.message, /advisor 模式还没有配置（调用 id weave\/advisor）。已配置的调用 id：fusion。请在 Weave 面板配置后再试。/);

  const unknown = resolveModePair(pairs, "nope");
  assert.equal(unknown.error.modeErrorKind, "unknown");
  assert.match(unknown.error.message, /只有 weave\/fusion、weave\/swarm、weave\/advisor 三个调用 id/);
  assert.doesNotMatch(unknown.error.message, /"nope"|nope。/, "the raw requested id is never echoed");

  const none = resolveModePair([], "swarm");
  assert.match(none.error.message, /已配置的调用 id：无。/);

  const unavailable = resolveModePair(pairs, "fusion", { unavailable: "hot pairs 读取失败" });
  assert.equal(unavailable.pair, null);
  assert.equal(unavailable.error.modeErrorKind, "unavailable");
  assert.match(unavailable.error.message, /pairs 配置当前不可用（hot pairs 读取失败），所有调用 id 暂停服务/);

  assert.equal(normalizePairId("weave/swarm"), "swarm");
  assert.equal(normalizePairId("fusion/swarm"), "swarm");
  assert.equal(normalizePairId("auto"), "auto", "auto is not aliased; resolveModePair refuses it as unknown");
  assert.equal(normalizePairId("  "), "");
});

// ---- CLI ------------------------------------------------------------------

test("pairs-cli set/list/enable/disable/remove round-trip against FUSION_PAIRS_FILE", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "nested", "pairs.json");
  const env = { ...process.env, FUSION_PAIRS_FILE: file };
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8" });

  let result = run("set", "swarm", "--lead", LEAD, "--worker", WORKER);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /added swarm/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {
    pairs: [{ id: "swarm", name: "Swarm · kimi-k31+hy4flash", lead: LEAD, worker: WORKER, workflow: "swarm" }],
  });

  // Updating an existing mode keeps its slot and re-derives the name.
  result = run("set", "swarm", "--lead", "dumate/kimi-k32", "--worker", WORKER);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /updated swarm/);
  const updated = JSON.parse(fs.readFileSync(file, "utf8")).pairs;
  assert.equal(updated.length, 1);
  assert.equal(updated[0].lead, "dumate/kimi-k32");
  assert.equal(updated[0].name, "Swarm · kimi-k32+hy4flash");

  // disable/enable flip the enabled key only; a set keeps the parked state.
  result = run("disable", "swarm");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /disabled swarm/);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).pairs[0].enabled, false);
  result = run("set", "swarm", "--lead", LEAD, "--worker", WORKER);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).pairs[0].enabled, false, "set keeps the slot's enabled state");
  result = run("enable", "swarm");
  assert.equal(result.status, 0, result.stderr);
  assert.equal("enabled" in JSON.parse(fs.readFileSync(file, "utf8")).pairs[0], false, "enable drops the key again");

  result = run("list");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^id\s+call-id\s+workflow\s+enabled\s+lead\s+worker\s+fallbacks\s+timeout\s+steps\s+context\s+output$/m);
  assert.match(result.stdout, /^swarm\s+weave\/swarm\s/m);
  assert.match(result.stdout, /dumate\/kimi-k31/);
  assert.ok(result.stdout.includes(file), "list must print the resolved file path");
  assert.match(result.stdout, /source: file/);

  result = run("remove", "swarm");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { pairs: [] });

  result = run("--help");
  assert.equal(result.status, 0);
  assert.match(result.stdout, /用法/);

  result = run("bogus");
  assert.equal(result.status, 1);
  result = run("set", "fusion", "--lead", LEAD);
  assert.equal(result.status, 1);
  result = run("set", "nosuch", "--lead", LEAD, "--worker", WORKER);
  assert.equal(result.status, 1, "a non-mode target is a usage error");
  assert.match(result.stderr, /目标是模式名/);
  result = run("set", "fusion", "--lead", LEAD, "--worker", WORKER, "--workflow", "swarm");
  assert.equal(result.status, 1, "--workflow is refused with a hint");
  assert.match(result.stderr, /--workflow 已移除/);
  result = run("set", "fusion", "--lead", LEAD, "--worker", WORKER, "--name", "自定义");
  assert.equal(result.status, 1, "0.22.0: the custom name field (and --name) is gone");
  assert.match(result.stderr, /未知参数 --name/);
  result = run("set", "fusion", "--lead", "weave/auto", "--worker", WORKER);
  assert.equal(result.status, 2);
  result = run("remove", "nosuch");
  assert.equal(result.status, 1);
  result = run("enable", "nosuch");
  assert.equal(result.status, 1);
  result = run("disable", "advisor");
  assert.equal(result.status, 2, "disabling an unconfigured mode is an IO error");
  assert.match(result.stderr, /pairs 里没有 advisor 模式/);
});

// ---- plugin surface -------------------------------------------------------

test("config() exposes one model per ENABLED mode and keeps its declared name", async (t) => {
  const dir = tempDir(t);
  const file = writePairsFile(dir, {
    pairs: [
      { id: "voyager", name: "Fusion · 远航", lead: LEAD, worker: WORKER },
      { id: "s1", name: "Swarm · 远航", lead: LEAD, worker: WORKER, workflow: "swarm", enabled: false },
    ],
  });
  usePairsFile(t, file);
  const plugin = await FusionPlugin(
    { magpie: {}, pairsFeed: false, modelsCatalogFile: absentCatalog(dir) },
    { leadModel: LEAD, workerModel: WORKER },
  );

  const config = {};
  await plugin.config(config);
  const provider = config.provider[PROVIDER_ID];
  assert.deepEqual(Object.keys(provider.models), ["fusion"], "only the configured AND enabled mode registers");
  assert.equal(provider.models.fusion.name, "Fusion · kimi-k31+hy4flash", "the file's custom name is dropped for the computed one");
  assert.deepEqual(provider.models.fusion.limit, AUTO_MODEL.limit);
  assert.equal(provider.models.fusion.tool_call, true);

  // 0.22.0 registry rule: while the pairs state is healthy, ghost/legacy ids
  // from the carried-over was.models are DROPPED — the registered map is
  // exactly the enabled modes. A stale entry under a live id is recomputed.
  const config2 = {
    provider: {
      [PROVIDER_ID]: {
        models: {
          fusion: { name: "stale-fusion" },
          ghost: { name: "ghost" },
          auto: { name: "legacy-auto" },
        },
      },
    },
  };
  await plugin.config(config2);
  assert.deepEqual(Object.keys(config2.provider[PROVIDER_ID].models), ["fusion"]);
  assert.equal(config2.provider[PROVIDER_ID].models.fusion.name, "Fusion · kimi-k31+hy4flash");

  // Degraded state (an existing but unreadable file) keeps the historical
  // additive merge: ghosts linger, fresh entries win.
  fs.writeFileSync(file, "{ definitely not json", "utf8");
  const config3 = {
    provider: {
      [PROVIDER_ID]: {
        models: {
          fusion: { name: "stale-fusion" },
          ghost: { name: "ghost" },
        },
      },
    },
  };
  await plugin.config(config3);
  assert.equal(config3.provider[PROVIDER_ID].models.ghost.name, "ghost", "degraded: nothing is dropped");
  await plugin.dispose();
});

test("config() registers no model when nothing is configured", async (t) => {
  const dir = tempDir(t);
  usePairsFile(t, path.join(dir, "missing.json"));
  const plugin = await FusionPlugin({ magpie: {}, pairsFeed: false, modelsCatalogFile: absentCatalog(dir) }, {});
  const config = {};
  await plugin.config(config);
  const provider = config.provider[PROVIDER_ID];
  assert.deepEqual(provider.models, {});
});

test("provider.models() returns the enabled modes after config(), ghosts deleted", async (t) => {
  const dir = tempDir(t);
  const file = writePairsFile(dir, {
    pairs: [{ id: "voyager", name: "Fusion · 远航", lead: LEAD, worker: WORKER }],
  });
  usePairsFile(t, file);
  const plugin = await FusionPlugin(
    { magpie: {}, pairsFeed: false, modelsCatalogFile: absentCatalog(dir) },
    { leadModel: LEAD, workerModel: WORKER },
  );
  const config = {};
  await plugin.config(config);

  const provider = config.provider[PROVIDER_ID];
  provider.models.ghost = { name: "registered-elsewhere" };
  const models = await plugin.provider.models(provider);
  assert.equal(models, provider.models, "models() mutates and returns the same map");
  assert.deepEqual(Object.keys(models), ["fusion"], "healthy: ids outside the enabled set are deleted in place");
  assert.equal(models.fusion.name, "Fusion · kimi-k31+hy4flash");
  assert.deepEqual(models.fusion.limit, AUTO_MODEL.limit);
});

test("provider.models() re-reads the file: a mode configured later appears without config()", async (t) => {
  const dir = tempDir(t);
  const file = writePairsFile(dir, { pairs: [{ id: "voyager", lead: LEAD, worker: WORKER }] });
  usePairsFile(t, file);
  const plugin = await FusionPlugin(
    { magpie: {}, pairsFeed: false, modelsCatalogFile: absentCatalog(dir) },
    { leadModel: LEAD, workerModel: WORKER },
  );
  const config = {};
  await plugin.config(config);
  const provider = config.provider[PROVIDER_ID];
  assert.equal(provider.models.swarm, undefined);

  fs.writeFileSync(
    file,
    JSON.stringify({
      pairs: [
        { id: "voyager", lead: LEAD, worker: WORKER },
        { id: "late", name: "Swarm · 迟到", lead: LEAD, worker: WORKER, workflow: "swarm" },
      ],
    }),
    "utf8",
  );

  const models = await plugin.provider.models(provider);
  assert.equal(models, provider.models);
  assert.ok(models.swarm, "the new mode must appear without another config() call");
  assert.equal(models.swarm.name, "Swarm · kimi-k31+hy4flash");
  assert.equal(models.fusion.name, "Fusion · kimi-k31+hy4flash");
  assert.equal(models.voyager, undefined, "legacy ids are renamed away, never served");
});

test("a malformed pairs file at models() time keeps registered models (no throw)", async (t) => {
  const dir = tempDir(t);
  const file = writePairsFile(dir, {
    pairs: [{ id: "voyager", name: "Fusion · 远航", lead: LEAD, worker: WORKER }],
  });
  usePairsFile(t, file);
  const plugin = await FusionPlugin(
    { magpie: {}, pairsFeed: false, modelsCatalogFile: absentCatalog(dir) },
    { leadModel: LEAD, workerModel: WORKER },
  );
  const config = {};
  await plugin.config(config);
  const provider = config.provider[PROVIDER_ID];
  provider.models.manual = { name: "registered elsewhere" };

  fs.writeFileSync(file, "{ definitely not json", "utf8");
  const models = await plugin.provider.models(provider);
  assert.equal(models, provider.models);
  // Degraded readError: the merge is additive with fresh entries winning —
  // the options-derived fusion pair recomputes its entry, and nothing is
  // deleted (the ghost survives, unlike the healthy registry rule).
  assert.equal(models.fusion.name, "Fusion · kimi-k31+hy4flash", "readError additive: the options pair recomputes its entry");
  assert.deepEqual(models.manual, { name: "registered elsewhere" }, "degraded readError: unrelated models are never dropped");
  await plugin.dispose();
});

test("contract: a pairs file alone can serve (no leadModel option); an unconfigured mode gets the 400 refusal", async (t) => {
  const dir = tempDir(t);
  const file = writePairsFile(dir, {
    pairs: [{ id: "voyager", lead: "file/lead", worker: "file/worker" }],
  });
  usePairsFile(t, file);
  // No leadModel/workerModel options at all: the file is the whole config.
  const plugin = await FusionPlugin(
    { magpie: {}, modelsCatalogFile: absentCatalog(dir), createEngine: servingEngine() },
    {},
  );
  const installed = await plugin.auth.loader(async () => ({ type: "api", key: "local" }));
  // An unregistered tool_result reaches handleTurn (engine construction already
  // done with the file's own lead/worker) and degrades into a fresh turn the
  // fake answers — proving the file pair served without any plugin option.
  const ask = async (model) => {
    const res = await installed.fetch("http://127.0.0.1:1/weave/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-magpie-session": "contract" },
      body: JSON.stringify({
        model,
        stream: false,
        messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_never_issued", content: "x" }] }],
      }),
    });
    return { status: res.status, body: await res.json() };
  };

  // The legacy id voyager migrated to the fusion mode: weave/fusion serves.
  const served = await ask("fusion");
  assert.equal(served.status, 200);
  assert.deepEqual(served.body.content, [{ type: "text", text: "fusion-pairs-marker" }]);
  assert.doesNotMatch(JSON.stringify(served.body), /未配置 leadModel/);
  // The retired pre-0.22.0 "auto" call id is an explicit 400, not a silent alias.
  const legacyAuto = await ask("auto");
  assert.equal(legacyAuto.status, 400, "the retired auto id refuses explicitly");
  assert.equal(legacyAuto.body.error.code, MODE_ERROR_CODE);

  // 0.22.0: an unknown id is the explicit 400 refusal, never a fallback.
  const unknown = await ask("voyager");
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body.error.code, MODE_ERROR_CODE);
  assert.match(unknown.body.error.message, /只有 weave\/fusion、weave\/swarm、weave\/advisor 三个调用 id/);

  const unconfigured = await ask("swarm");
  assert.equal(unconfigured.status, 400);
  assert.equal(unconfigured.body.error.code, MODE_ERROR_CODE);
  assert.match(unconfigured.body.error.message, /swarm 模式还没有配置（调用 id weave\/swarm）。已配置的调用 id：fusion/);
  await plugin.dispose();
});

test("no leadModel and no usable pairs file: every mode gets the mode refusal 400", async (t) => {
  const dir = tempDir(t);
  usePairsFile(t, path.join(dir, "missing.json"));
  const plugin = await FusionPlugin({ magpie: {}, modelsCatalogFile: absentCatalog(dir) }, {});
  const installed = await plugin.auth.loader(async () => ({ type: "api", key: "local" }));
  const res = await installed.fetch("http://127.0.0.1:1/weave/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-magpie-session": "contract-empty" },
    body: JSON.stringify({ model: "fusion", stream: false, messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(res.status, 400);
  assert.equal(res.headers.get("x-should-retry"), "false");
  const body = await res.json();
  assert.equal(body.error.code, MODE_ERROR_CODE);
  assert.match(body.error.message, /fusion 模式还没有配置/);
  await plugin.dispose();
});

test("provider fetch routes a mode id to its pair; a dropped row's old id refuses instead of falling back", async (t) => {
  const dir = tempDir(t);
  const file = writePairsFile(dir, {
    pairs: [
      { id: "other", lead: "p/other-lead", worker: "p/other-worker" },
      { id: "broken", lead: "broken-lead/", worker: "p/broken-worker" },
    ],
  });
  usePairsFile(t, file);
  const lines = [];
  const log = (line) => lines.push(line);
  const plugin = await FusionPlugin(
    { magpie: { log }, modelsCatalogFile: absentCatalog(dir), createEngine: servingEngine() },
    { leadModel: "auto-lead/", workerModel: "auto-worker/" },
  );
  const installed = await plugin.auth.loader(async () => ({ type: "api", key: "local" }));

  const ask = async (model, content = "hi") => {
    const res = await installed.fetch("http://127.0.0.1:1/weave/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-magpie-session": `pairs-${String(model)}` },
      body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content }] }),
    });
    return { status: res.status, retry: res.headers.get("x-should-retry"), body: await res.json() };
  };
  const bogusToolResult = [{ type: "tool_result", tool_use_id: "toolu_never_issued", content: "x" }];

  // `other` migrated to the fusion mode: it serves by its mode id.
  const other = await ask("fusion", bogusToolResult);
  assert.equal(other.status, 200);
  assert.deepEqual(other.body.content, [{ type: "text", text: "fusion-pairs-marker" }]);
  assert.ok(lines.some((line) => /leadModel auto-lead\/ 不是 provider\/model 或路由组名形式，已忽略/.test(line)));

  const prefixed = await ask("weave/fusion", bogusToolResult);
  assert.equal(prefixed.status, 200);
  assert.deepEqual(prefixed.body.content, [{ type: "text", text: "fusion-pairs-marker" }]);

  // "broken" is skipped at load; every unknown/unconfigured id is the 400
  // refusal now (0.22.0), never a silent fallback to the first pair.
  for (const model of ["broken", "does-not-exist", undefined, "swarm"]) {
    const refused = await ask(model);
    assert.equal(refused.status, 400, `refusal for ${String(model)}`);
    assert.equal(refused.retry, "false");
    assert.equal(refused.body.error.code, MODE_ERROR_CODE);
  }

  const loaded = loadPairs({ file, leadModel: "auto-lead/", workerModel: "auto-worker/" });
  assert.deepEqual(loaded.pairs.map((pair) => pair.id), ["fusion"]);
  assert.equal(loaded.pairs[0].lead, "p/other-lead");
  await plugin.dispose();
});

// ---- lead failover: leadFallbacks validation ---------------------------------

test("leadFallbacks: dedupe, self-exclusion, weave/legacy fusion rejection and the 4-entry cap", () => {
  assert.equal(MAX_LEAD_FALLBACKS, 4);
  const lines = [];
  const { pair, error } = validatePair(
    {
      id: "fb",
      lead: "p/l0",
      worker: "p/w0",
      leadFallbacks: ["p/f1", "p/f1", "p/l0", "weave/x", "p/f2", "p/f3", "p/f4", "p/f5"],
    },
    { log: (line) => lines.push(line) },
  );
  assert.equal(error, undefined);
  assert.deepEqual(pair.leadFallbacks, ["p/f1", "p/f2", "p/f3", "p/f4"]);
  assert.ok(lines.some((line) => /自己的 lead/.test(line)), "the pair's own lead is dropped with a log line");
  assert.ok(lines.some((line) => /weave 自身/.test(line)), "a fusion fallback is refused with a log line");
  assert.ok(lines.some((line) => /超过 4 条/.test(line)), "the cap truncation is logged");
  // sanitizeLeadFallbacks is the same rule set on its own.
  assert.deepEqual(sanitizeLeadFallbacks(["p/f1", "p/f1", "p/l0"], "p/l0"), ["p/f1"]);
  assert.deepEqual(sanitizeLeadFallbacks(["a/b", "a/b", "a/b"], "p/other"), ["a/b"]);
});

test("leadFallbacks: non-arrays are ignored; an all-invalid explicit list leaves the single own-lead route", () => {
  const lines = [];
  const kept = validatePair({ id: "x", lead: "p/l", worker: "p/w", leadFallbacks: "not-an-array" }, { log: (line) => lines.push(line) });
  assert.equal("leadFallbacks" in kept.pair, false);
  const emptied = validatePair({ id: "x", lead: "p/l", worker: "p/w", leadFallbacks: ["weave/loop", "p/l"] }, { log: () => {} });
  assert.equal("leadFallbacks" in emptied.pair, false, "all-invalid explicit fallbacks are dropped, not kept");
  assert.deepEqual(resolveLeadRoutes(emptied.pair), ["p/l"], "and the routes are exactly the pair's own lead");
});

test("pairs without leadFallbacks keep their historical shape (no extra keys)", () => {
  const { pair } = validatePair({ id: "ok", lead: LEAD, worker: WORKER });
  assert.deepEqual(pair, { id: "ok", name: "Fusion · kimi-k31+hy4flash", lead: LEAD, worker: WORKER });
});

// ---- lead failover: explicit-only routes (0.22.0) ----------------------------

test("resolveLeadRoutes: explicit fallbacks only — a pair without them has exactly one route", (t) => {
  const file = writePairsFile(tempDir(t), {
    pairs: [
      { id: "auto", lead: "p/auto-lead", worker: "p/auto-worker" },
      { id: "alpha", lead: "p/a", worker: "p/w1", workflow: "swarm", leadFallbacks: ["p/b", "p/auto-lead"] },
      { id: "beta", lead: "p/b", worker: "p/w2", workflow: "advisor" },
    ],
  });
  const loaded = loadPairs({ file });
  const [fusion, swarm, advisor] = loaded.pairs;
  assert.deepEqual([fusion.id, swarm.id, advisor.id], ["fusion", "swarm", "advisor"], "fixed mode order");

  // 0.22.0: the cross-mode derivation is gone. Sibling modes exist, yet a
  // pair without explicit leadFallbacks routes ONLY to its own lead — a
  // stuck mode must be configured out of its hole explicitly.
  assert.deepEqual(resolveLeadRoutes(fusion), ["p/auto-lead"]);
  assert.deepEqual(resolveLeadRoutes(advisor), ["p/b"]);
  // Explicit fallbacks follow their file order and still cap at 4 entries.
  assert.deepEqual(resolveLeadRoutes(swarm), ["p/a", "p/b", "p/auto-lead"]);
  const capped = { ...swarm, leadFallbacks: ["p/x", "p/y", "p/auto-lead", "p/b", "p/z"] };
  assert.deepEqual(resolveLeadRoutes(capped), ["p/a", "p/x", "p/y", "p/auto-lead", "p/b"]);
  // servedPairs still gates serving/registration (a disabled mode never
  // serves); it just never donated routes even before this change.
  const disabled = [{ ...fusion, enabled: false }, swarm, advisor];
  assert.deepEqual(servedPairs(disabled).map((pair) => pair.id), ["swarm", "advisor"]);
  assert.equal(isPairEnabled(disabled[0]), false);
  assert.equal(isPairEnabled(disabled[1]), true);
});

test("resolveLeadRoutes: the options-only pair of a missing file has exactly one route", (t) => {
  const file = path.join(tempDir(t), "missing", "pairs.json");
  const loaded = loadPairs({ file, leadModel: "p/only-lead", workerModel: "p/only-worker" });
  assert.equal(loaded.source, "default");
  assert.deepEqual(resolveLeadRoutes(loaded.pairs[0]), ["p/only-lead"]);
});

// ---- lead failover: leadTimeoutMs --------------------------------------------

test("leadTimeoutMs: clamped into [5000, 600000]; garbage is ignored", () => {
  assert.equal(DEFAULT_LEAD_TIMEOUT_MS, 180_000);
  assert.deepEqual([MIN_LEAD_TIMEOUT_MS, MAX_LEAD_TIMEOUT_MS], [5_000, 600_000]);
  assert.equal(normalizeLeadTimeoutMs(100), 5_000);
  assert.equal(normalizeLeadTimeoutMs(999_999), 600_000);
  assert.equal(normalizeLeadTimeoutMs("200000"), 200_000);
  assert.equal(normalizeLeadTimeoutMs(180_000.4), 180_000);
  assert.equal(normalizeLeadTimeoutMs("abc"), null);
  assert.equal(normalizeLeadTimeoutMs(null), null);
  assert.equal(normalizeLeadTimeoutMs(undefined), null);
  assert.equal(normalizeLeadTimeoutMs(NaN), null);

  const lines = [];
  const clamped = validatePair({ id: "t", lead: LEAD, worker: WORKER, leadTimeoutMs: 100 }, { log: (line) => lines.push(line) });
  assert.equal(clamped.pair.leadTimeoutMs, 5_000);
  assert.ok(lines.some((line) => /已钳制/.test(line)), "clamping is logged");
  const ignored = validatePair({ id: "t", lead: LEAD, worker: WORKER, leadTimeoutMs: "soon" });
  assert.equal("leadTimeoutMs" in ignored.pair, false);

  assert.equal(resolveLeadTimeoutMs({}), 180_000);
  assert.equal(resolveLeadTimeoutMs({ leadTimeoutMs: 240_000 }), 240_000);
  assert.equal(resolveLeadTimeoutMs({ leadTimeoutMs: 1 }), 5_000);
});

// ---- lead route cooldown (leadCooldownMs, 2026-11-26) ------------------------

test("leadCooldownMs: clamped into [0, 600000], 0 is legal (off); the engine cache key sees it", () => {
  assert.equal(DEFAULT_LEAD_COOLDOWN_MS, 60_000);
  assert.deepEqual([MIN_LEAD_COOLDOWN_MS, MAX_LEAD_COOLDOWN_MS], [0, 600_000]);
  // 0 must survive: this is the off switch, not the leadTimeoutMs 5000 floor.
  assert.equal(normalizeLeadCooldownMs(0), 0);
  assert.equal(normalizeLeadCooldownMs("0"), 0);
  assert.equal(normalizeLeadCooldownMs(-5), 0);
  assert.equal(normalizeLeadCooldownMs(999_999), 600_000);
  assert.equal(normalizeLeadCooldownMs("90000"), 90_000);
  assert.equal(normalizeLeadCooldownMs(1_500.6), 1_501);
  assert.equal(normalizeLeadCooldownMs("abc"), null);
  assert.equal(normalizeLeadCooldownMs(null), null);
  assert.equal(normalizeLeadCooldownMs(undefined), null);
  assert.equal(normalizeLeadCooldownMs(NaN), null);

  const lines = [];
  const clamped = validatePair({ id: "t", lead: LEAD, worker: WORKER, leadCooldownMs: 999_999 }, { log: (line) => lines.push(line) });
  assert.equal(clamped.pair.leadCooldownMs, 600_000);
  assert.ok(lines.some((line) => /leadCooldownMs .* 已钳制到 600000/.test(line)), "clamping is logged");
  const off = validatePair({ id: "t", lead: LEAD, worker: WORKER, leadCooldownMs: 0 });
  assert.equal(off.pair.leadCooldownMs, 0, "0 is kept on the pair, never treated as absent");
  const ignored = validatePair({ id: "t", lead: LEAD, worker: WORKER, leadCooldownMs: "soon" });
  assert.equal("leadCooldownMs" in ignored.pair, false);

  // Effective values: the pair value, else the 60000 default (coordinator.mjs's
  // own clampLeadCooldownMs default is the same number — see pairs.mjs).
  assert.equal(resolveLeadCooldownMs({}), 60_000);
  assert.equal(resolveLeadCooldownMs({ leadCooldownMs: 0 }), 0);
  assert.equal(resolveLeadCooldownMs({ leadCooldownMs: 5_000 }), 5_000);
  assert.equal(resolveLeadCooldownMs({ leadCooldownMs: 999_999 }), 600_000);

  // The engine cache key: a cooldown change must rebuild the engine (the
  // coordinator reads it at construction), and an explicit 60000 equals the
  // implicit default.
  const pair = { id: "alpha", lead: "p/a", worker: "p/w" };
  const key = engineCacheKey(pair);
  assert.notEqual(engineCacheKey({ ...pair, leadCooldownMs: 0 }), key, "0 (off) is a distinct engine config");
  assert.notEqual(engineCacheKey({ ...pair, leadCooldownMs: 5_000 }), key);
  assert.equal(engineCacheKey({ ...pair, leadCooldownMs: 60_000 }), key, "explicit 60000 == the default");

  // Option overrides keep the cooldown when the options shadow a file auto's
  // lead/worker (loop policy, not model identity — mirrors leadTimeoutMs).
  const shadowed = applyOptionOverrides(
    [{ id: "auto", name: "Fusion · old", lead: "p/old", worker: "p/old-w", leadCooldownMs: 0 }],
    { leadModel: "p/new", workerModel: "p/new-w", log: () => {} },
  );
  assert.equal(shadowed[0].leadCooldownMs, 0);
});

// ---- lead context budget (leadContextBudgetBytes, 2026-11-26, stage 3) ------

test("leadContextBudgetBytes: clamped into [0, 20000000], 0 is legal (off); the engine cache key sees it", () => {
  assert.equal(DEFAULT_LEAD_CONTEXT_BUDGET_BYTES, 1_000_000);
  assert.deepEqual([MIN_LEAD_CONTEXT_BUDGET_BYTES, MAX_LEAD_CONTEXT_BUDGET_BYTES], [0, 20_000_000]);
  // 0 must survive: this is the off switch, not a minimum budget.
  assert.equal(normalizeLeadContextBudgetBytes(0), 0);
  assert.equal(normalizeLeadContextBudgetBytes("0"), 0);
  assert.equal(normalizeLeadContextBudgetBytes(-5), 0);
  assert.equal(normalizeLeadContextBudgetBytes(99_999_999), 20_000_000);
  assert.equal(normalizeLeadContextBudgetBytes("8192"), 8_192);
  assert.equal(normalizeLeadContextBudgetBytes(8_192.4), 8_192);
  assert.equal(normalizeLeadContextBudgetBytes("abc"), null);
  assert.equal(normalizeLeadContextBudgetBytes(null), null);
  assert.equal(normalizeLeadContextBudgetBytes(undefined), null);
  assert.equal(normalizeLeadContextBudgetBytes(NaN), null);

  const lines = [];
  const clamped = validatePair({ id: "t", lead: LEAD, worker: WORKER, leadContextBudgetBytes: 99_999_999 }, { log: (line) => lines.push(line) });
  assert.equal(clamped.pair.leadContextBudgetBytes, 20_000_000);
  assert.ok(lines.some((line) => /leadContextBudgetBytes .* 已钳制到 20000000/.test(line)), "clamping is logged");
  const off = validatePair({ id: "t", lead: LEAD, worker: WORKER, leadContextBudgetBytes: 0 });
  assert.equal(off.pair.leadContextBudgetBytes, 0, "0 is kept on the pair, never treated as absent");
  const ignored = validatePair({ id: "t", lead: LEAD, worker: WORKER, leadContextBudgetBytes: "huge" });
  assert.equal("leadContextBudgetBytes" in ignored.pair, false);
  const zeroString = validatePair({ id: "t", lead: LEAD, worker: WORKER, leadContextBudgetBytes: "0" });
  assert.equal(zeroString.pair.leadContextBudgetBytes, 0, "a CLI-style '0' string keeps the off switch");
  // A negative typo must announce that it turned aging OFF, not clamp silently.
  const negativeLines = [];
  const negative = validatePair({ id: "t", lead: LEAD, worker: WORKER, leadContextBudgetBytes: -5 }, { log: (line) => negativeLines.push(line) });
  assert.equal(negative.pair.leadContextBudgetBytes, 0);
  assert.ok(
    negativeLines.some((line) => /leadContextBudgetBytes -5 为负数，按 0（关闭老化）处理/.test(line)),
    "the negative clamp is logged as the off switch",
  );

  // Effective values: the pair value, else the 1 MB default (coordinator.mjs's
  // own clampLeadContextBudgetBytes default is the same number — see pairs.mjs).
  assert.equal(resolveLeadContextBudgetBytes({}), 1_000_000);
  assert.equal(resolveLeadContextBudgetBytes({ leadContextBudgetBytes: 0 }), 0);
  assert.equal(resolveLeadContextBudgetBytes({ leadContextBudgetBytes: 8_192 }), 8_192);
  assert.equal(resolveLeadContextBudgetBytes({ leadContextBudgetBytes: 99_999_999 }), 20_000_000);

  // The engine cache key: a budget change must rebuild the engine (the
  // coordinator reads it at construction), an explicit 1 MB equals the default.
  const pair = { id: "alpha", lead: "p/a", worker: "p/w" };
  const key = engineCacheKey(pair);
  assert.notEqual(engineCacheKey({ ...pair, leadContextBudgetBytes: 0 }), key, "0 (off) is a distinct engine config");
  assert.notEqual(engineCacheKey({ ...pair, leadContextBudgetBytes: 8_192 }), key);
  assert.equal(engineCacheKey({ ...pair, leadContextBudgetBytes: 1_000_000 }), key, "explicit 1 MB == the default");

  // Option overrides keep the budget when the options shadow a file auto's
  // lead/worker (cost policy, not model identity — mirrors leadCooldownMs).
  const shadowed = applyOptionOverrides(
    [{ id: "auto", name: "Fusion · old", lead: "p/old", worker: "p/old-w", leadContextBudgetBytes: 0 }],
    { leadModel: "p/new", workerModel: "p/new-w", log: () => {} },
  );
  assert.equal(shadowed[0].leadContextBudgetBytes, 0);
});

test("leadContextBudgetBytes: the pair default and the coordinator's clamp default agree", () => {
  // Cross-layer guard against drift: the gateway root deliberately keeps its
  // own literal (it must not import plugin constants), so a change on one side
  // alone would silently change behavior for unset pairs.
  const store = createGatewayStore({ file: ":memory:" });
  const coordinator = createCoordinator({
    store,
    leadRoute: { providerId: "p", modelId: "m", baseUrl: "http://127.0.0.1:1", apiKey: "k" },
    log: () => {},
  });
  try {
    assert.equal(DEFAULT_LEAD_CONTEXT_BUDGET_BYTES, 1_000_000);
    assert.equal(coordinator.config.leadContextBudgetBytes, DEFAULT_LEAD_CONTEXT_BUDGET_BYTES);
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- lead step budget (maxLeadSteps) ------------------------------------------

test("maxLeadSteps: clamped into [1, 64]; garbage is ignored; the engine cache key sees it", () => {
  assert.equal(DEFAULT_MAX_LEAD_STEPS, 8);
  assert.deepEqual([MIN_MAX_LEAD_STEPS, MAX_MAX_LEAD_STEPS], [1, 64]);
  assert.equal(normalizeMaxLeadSteps(0), 1);
  assert.equal(normalizeMaxLeadSteps(999), 64);
  assert.equal(normalizeMaxLeadSteps("16"), 16);
  assert.equal(normalizeMaxLeadSteps(2.4), 2);
  assert.equal(normalizeMaxLeadSteps("abc"), null);
  assert.equal(normalizeMaxLeadSteps(null), null);
  assert.equal(normalizeMaxLeadSteps(undefined), null);
  assert.equal(normalizeMaxLeadSteps(NaN), null);

  const lines = [];
  const clamped = validatePair({ id: "t", lead: LEAD, worker: WORKER, maxLeadSteps: 0 }, { log: (line) => lines.push(line) });
  assert.equal(clamped.pair.maxLeadSteps, 1);
  assert.ok(lines.some((line) => /已钳制/.test(line)), "clamping is logged");
  const ignored = validatePair({ id: "t", lead: LEAD, worker: WORKER, maxLeadSteps: "soon" });
  assert.equal("maxLeadSteps" in ignored.pair, false);

  // Effective values: the override, else the 8 default (coordinator.mjs's own
  // `?? 8` literal is the same value — see pairs.mjs DEFAULT_MAX_LEAD_STEPS).
  assert.equal(resolveMaxLeadSteps({}), 8);
  assert.equal(resolveMaxLeadSteps({ maxLeadSteps: 2 }), 2);
  assert.equal(resolveMaxLeadSteps({ maxLeadSteps: 100 }), 64);

  // The engine cache key: a step-budget change must rebuild the engine, and an
  // explicit 8 equals the implicit default.
  const pair = { id: "alpha", lead: "p/a", worker: "p/w" };
  const key = engineCacheKey(pair);
  assert.notEqual(engineCacheKey({ ...pair, maxLeadSteps: 16 }), key);
  assert.equal(engineCacheKey({ ...pair, maxLeadSteps: 8 }), key, "explicit 8 == the default 8");

  // Option overrides keep the loop policy when the options shadow a file auto's
  // lead/worker (mirrors leadFallbacks/leadTimeoutMs).
  const shadowed = applyOptionOverrides(
    [{ id: "auto", name: "Fusion · old", lead: "p/old", worker: "p/old-w", maxLeadSteps: 16 }],
    { leadModel: "p/new", workerModel: "p/new-w", log: () => {} },
  );
  assert.equal(shadowed[0].maxLeadSteps, 16);
});

// ---- lead tool ceiling (leadTools, E17 §j) ------------------------------------

test("leadTools: absent is null, entries are trimmed/de-duped, garbage throws; the cache key sees it", (t) => {
  assert.equal(resolveLeadTools({}), null);
  assert.equal(resolveLeadTools({ leadTools: null }), null);
  assert.deepEqual(resolveLeadTools({ leadTools: ["Read", "Glob"] }), ["Read", "Glob"]);
  assert.deepEqual(resolveLeadTools({ leadTools: [" Read ", ""] }), ["Read"]);
  assert.deepEqual(resolveLeadTools({ leadTools: ["Read", " Read", "Glob ", "Glob"] }), ["Read", "Glob"]);
  assert.deepEqual(resolveLeadTools({ leadTools: [] }), [], "an empty ceiling is a real value, not absent");
  for (const bad of ["Read", 7, { 0: "Read" }, ["Read", 3]]) {
    assert.throws(
      () => resolveLeadTools({ leadTools: bad }),
      (err) => err.code === "lead_tools_invalid" && /leadTools/.test(err.message),
      `leadTools ${JSON.stringify(bad)} must be refused`,
    );
  }

  // The engine cache key: a ceiling change must rebuild the engine (the
  // coordinator reads it at construction), and explicit null equals absent.
  const pair = { id: "alpha", lead: "p/a", worker: "p/w" };
  const key = engineCacheKey(pair);
  assert.notEqual(engineCacheKey({ ...pair, leadTools: ["Read"] }), key);
  assert.notEqual(
    engineCacheKey({ ...pair, leadTools: ["Read"] }),
    engineCacheKey({ ...pair, leadTools: ["Read", "Glob"] }),
  );
  assert.equal(engineCacheKey({ ...pair, leadTools: null }), key, "explicit null == absent");

  // Option overrides keep the ceiling (tool-face policy, not model identity).
  const shadowed = applyOptionOverrides(
    [{ id: "auto", name: "Fusion · old", lead: "p/old", worker: "p/old-w", leadTools: ["Read"] }],
    { leadModel: "p/new", workerModel: "p/new-w", log: () => {} },
  );
  assert.deepEqual(shadowed[0].leadTools, ["Read"]);

  // validatePair carries the ceiling through loadPairs so index.mjs can read
  // it; an invalid value refuses its own entry instead of being dropped (a
  // silent drop would widen the face the protocol registered narrow).
  const file = writePairsFile(tempDir(t), {
    pairs: [{ id: "auto", lead: LEAD, worker: WORKER, leadTools: [" Read ", "Glob", ""] }],
  });
  const loaded = loadPairs({ file });
  assert.deepEqual(loaded.pairs[0].leadTools, ["Read", "Glob"]);
  assert.equal(validatePair({ id: "t", lead: LEAD, worker: WORKER }).pair.leadTools, undefined);
  assert.match(validatePair({ id: "t", lead: LEAD, worker: WORKER, leadTools: "Read" }).error, /leadTools/);
});

// ---- worker tool ceiling (workerTools, E17 §k) --------------------------------

test("workerTools: absent is null, entries are trimmed/de-duped, garbage throws; the cache key sees it", (t) => {
  assert.equal(resolvePairWorkerTools({}), null);
  assert.equal(resolvePairWorkerTools({ workerTools: null }), null);
  assert.deepEqual(resolvePairWorkerTools({ workerTools: ["Read", "Edit", "Bash"] }), ["Read", "Edit", "Bash"]);
  assert.deepEqual(resolvePairWorkerTools({ workerTools: [" Read ", ""] }), ["Read"]);
  assert.deepEqual(resolvePairWorkerTools({ workerTools: ["Read", " Read", "Edit ", "Edit"] }), ["Read", "Edit"]);
  assert.deepEqual(resolvePairWorkerTools({ workerTools: [] }), [], "an empty ceiling is a real value, not absent");
  for (const bad of ["Read", 7, { 0: "Read" }, ["Read", 3]]) {
    assert.throws(
      () => resolvePairWorkerTools({ workerTools: bad }),
      (err) => err.code === "worker_tools_invalid" && /workerTools/.test(err.message),
      `workerTools ${JSON.stringify(bad)} must be refused`,
    );
  }
  // Distinct from gateway/worker.mjs's env-based resolveWorkerTools: an
  // env-shaped argument is "no pair ceiling", never the env list.
  assert.equal(resolvePairWorkerTools({ env: { FUSION_GATEWAY_WORKER_TOOLS: "Read" } }), null);

  // The engine cache key: a ceiling change must rebuild the engine, explicit
  // null equals absent, and the two ceilings are independent lines.
  const pair = { id: "alpha", lead: "p/a", worker: "p/w" };
  const key = engineCacheKey(pair);
  assert.notEqual(engineCacheKey({ ...pair, workerTools: ["Read"] }), key);
  assert.notEqual(
    engineCacheKey({ ...pair, workerTools: ["Read"] }),
    engineCacheKey({ ...pair, workerTools: ["Read", "Edit"] }),
  );
  assert.equal(engineCacheKey({ ...pair, workerTools: null }), key, "explicit null == absent");
  assert.notEqual(
    engineCacheKey({ ...pair, leadTools: ["Read"] }),
    engineCacheKey({ ...pair, workerTools: ["Read"] }),
  );

  // Option overrides keep the ceiling (tool-face policy, not model identity).
  const shadowed = applyOptionOverrides(
    [{ id: "auto", name: "Fusion · old", lead: "p/old", worker: "p/old-w", workerTools: ["Read", "Edit"] }],
    { leadModel: "p/new", workerModel: "p/new-w", log: () => {} },
  );
  assert.deepEqual(shadowed[0].workerTools, ["Read", "Edit"]);

  // validatePair carries the ceiling through loadPairs so index.mjs can read
  // it; an invalid value refuses its own entry (sanitizePairs skips + logs)
  // instead of being dropped, which would silently widen the Worker face.
  const file = writePairsFile(tempDir(t), {
    pairs: [{ id: "auto", lead: LEAD, worker: WORKER, workerTools: [" Read ", "Edit", ""] }],
  });
  const loaded = loadPairs({ file });
  assert.deepEqual(loaded.pairs[0].workerTools, ["Read", "Edit"]);
  assert.equal(validatePair({ id: "t", lead: LEAD, worker: WORKER }).pair.workerTools, undefined);
  assert.match(validatePair({ id: "t", lead: LEAD, worker: WORKER, workerTools: "Read" }).error, /workerTools/);
  const skipped = sanitizePairs([{ id: "bad", lead: LEAD, worker: WORKER, workerTools: "Read" }], { log: () => {} });
  assert.deepEqual(skipped.map((entry) => entry.id), []);
});

// ---- per-pair context/output limits ------------------------------------------

test("contextLimit/outputLimit: clamped, defaults preserved", () => {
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

  const lines = [];
  const { pair } = validatePair(
    { id: "t", lead: LEAD, worker: WORKER, contextLimit: 4_000, outputLimit: 999_999 },
    { log: (line) => lines.push(line) },
  );
  assert.equal(pair.contextLimit, 8_000);
  assert.equal(pair.outputLimit, 65_536);
  assert.ok(lines.some((line) => /contextLimit 4000 已钳制到 8000/.test(line)));
  assert.ok(lines.some((line) => /outputLimit 999999 已钳制到 65536/.test(line)));

  const ignored = validatePair({ id: "t", lead: LEAD, worker: WORKER, contextLimit: "big", outputLimit: "wide" });
  assert.equal("contextLimit" in ignored.pair, false);
  assert.equal("outputLimit" in ignored.pair, false);

  // Effective values: the override, else the historical default.
  assert.equal(resolveContextLimit({}), 200_000);
  assert.equal(resolveContextLimit({ contextLimit: 5_000 }), 8_000);
  assert.equal(resolveContextLimit({ contextLimit: 960_000 }), 960_000);
  assert.equal(resolveOutputLimit({}), 8_192);
  assert.equal(resolveOutputLimit({ outputLimit: 32_000 }), 32_000);
});

test("config(): each mode model carries its own context/output limits", async (t) => {
  const dir = tempDir(t);
  const file = writePairsFile(dir, {
    pairs: [
      { id: "auto", lead: "p/a", worker: "p/w", contextLimit: 960_000 },
      { id: "big", lead: "p/b", worker: "p/w", workflow: "swarm", contextLimit: 1_048_576, outputLimit: 32_000 },
      { id: "plain", lead: "p/c", worker: "p/w", workflow: "advisor" },
    ],
  });
  usePairsFile(t, file);
  const plugin = await FusionPlugin({ magpie: {}, pairsFeed: false, modelsCatalogFile: absentCatalog(dir) }, {});
  const config = {};
  await plugin.config(config);
  const models = config.provider[PROVIDER_ID].models;
  assert.deepEqual(models.fusion.limit, { context: 960_000, output: 8_192 });
  assert.deepEqual(models.swarm.limit, { context: 1_048_576, output: 32_000 });
  assert.deepEqual(models.advisor.limit, { context: 200_000, output: 8_192 });
  // The shared default must never be mutated by a pair override.
  assert.deepEqual(AUTO_MODEL.limit, { context: 200_000, output: 8_192 });
});

test("config(): an option-overridden auto registers under fusion with the recomputed name and the default limits", async (t) => {
  const dir = tempDir(t);
  const file = writePairsFile(dir, {
    pairs: [
      { id: "auto", name: "Fusion · k3+hy4flash", lead: "p/old-lead", worker: "p/old-worker", contextLimit: 960_000, outputLimit: 32_000 },
    ],
  });
  usePairsFile(t, file);
  const plugin = await FusionPlugin(
    { magpie: {}, pairsFeed: false, modelsCatalogFile: absentCatalog(dir) },
    { leadModel: "dumate/kimi-k31", workerModel: WORKER },
  );
  const config = {};
  await plugin.config(config);
  const fusion = config.provider[PROVIDER_ID].models.fusion;
  assert.equal(fusion.name, "Fusion · kimi-k31+hy4flash");
  // The file's 960000 belonged to p/old-lead; the new pair must not claim it.
  assert.deepEqual(fusion.limit, { context: 200_000, output: 8_192 });
});

test("resolveContextLimit/resolveOutputLimit: explicit -> Lead's catalog window -> defaults", () => {
  const catalog = [
    { id: "p/lead-1m", context: 1_000_000, output: 64_000 },
    { id: "p/tiny", context: 500, output: 100 },
    { id: "p/huge", context: 9_000_000, output: 999_999 },
    { id: "p/unknown", context: 0, output: 0 },
    { id: "group/team-pool", provider: "group", model: "team-pool", name: "Team Pool", context: 2_000_000, output: 32_000, input: ["text", "image"] },
    { id: "auto/glm-5.3", provider: "auto", model: "glm-5.3", name: "GLM 5.3", context: 1_000_000, output: 16_000, input: ["text"] },
  ];
  // Without a catalog the historical defaults still apply.
  assert.equal(resolveContextLimit({}), 200_000);
  assert.equal(resolveOutputLimit({}), 8_192);
  // The primary Lead's catalog window wins over the defaults.
  assert.equal(resolveContextLimit({ lead: "p/lead-1m" }, { catalog }), 1_000_000);
  assert.equal(resolveOutputLimit({ lead: "p/lead-1m" }, { catalog }), 64_000);
  // A missing entry or an unknown (0) window falls through to the defaults.
  assert.equal(resolveContextLimit({ lead: "p/missing" }, { catalog }), 200_000);
  assert.equal(resolveOutputLimit({ lead: "p/missing" }, { catalog }), 8_192);
  assert.equal(resolveContextLimit({ lead: "p/unknown" }, { catalog }), 200_000);
  assert.equal(resolveOutputLimit({ lead: "p/unknown" }, { catalog }), 8_192);
  // The catalog value is clamped like an explicit one.
  assert.equal(resolveContextLimit({ lead: "p/tiny" }, { catalog }), MIN_CONTEXT_LIMIT);
  assert.equal(resolveContextLimit({ lead: "p/huge" }, { catalog }), MAX_CONTEXT_LIMIT);
  assert.equal(resolveOutputLimit({ lead: "p/tiny" }, { catalog }), MIN_OUTPUT_LIMIT);
  assert.equal(resolveOutputLimit({ lead: "p/huge" }, { catalog }), MAX_OUTPUT_LIMIT);
  // An explicit pair value always beats the catalog.
  assert.equal(resolveContextLimit({ lead: "p/lead-1m", contextLimit: 960_000 }, { catalog }), 960_000);
  assert.equal(resolveOutputLimit({ lead: "p/lead-1m", outputLimit: 32_000 }, { catalog }), 32_000);
  // A non-array catalog is "no catalog", never a throw.
  assert.equal(resolveContextLimit({ lead: "p/lead-1m" }, { catalog: null }), 200_000);
  assert.equal(resolveContextLimit({ lead: "p/lead-1m" }, { catalog: { "p/lead-1m": { context: 1_000_000 } } }), 200_000);
  assert.equal(resolveContextLimit({ lead: "p/lead-1m" }, { catalog: "nope" }), 200_000);
  assert.equal(resolveOutputLimit({ lead: "p/lead-1m" }, { catalog: undefined }), 8_192);
  // Only the PRIMARY Lead counts: a fallback's window is not reflected.
  assert.equal(resolveContextLimit({ lead: "p/missing", leadFallbacks: ["p/lead-1m"] }, { catalog }), 200_000);
  // catalogEntryFor: exact id first, then routing-group suffixes and bare aliases.
  assert.equal(catalogEntryFor(catalog, "p/lead-1m").context, 1_000_000);
  assert.equal(catalogEntryFor(catalog, "p/lead"), undefined);
  assert.equal(catalogEntryFor(catalog, "p/lead-1m:high"), undefined, "non-group ids are not suffix-stripped");
  assert.equal(catalogEntryFor(catalog, "group/team-pool:high[1m]").context, 2_000_000);
  assert.equal(catalogEntryFor(catalog, "auto/glm-5.3:off[1m]").output, 16_000);
  assert.equal(catalogEntryFor(catalog, "team-pool").id, "group/team-pool");
  assert.equal(catalogEntryFor(catalog, "Team Pool").id, "group/team-pool");
  assert.equal(catalogEntryFor(catalog, "team-pool:max[1m]").id, "group/team-pool");
  assert.equal(catalogEntryFor(catalog, "glm-5.3").id, "auto/glm-5.3");
  assert.equal(catalogEntryFor(catalog, "glm-5-3").id, "auto/glm-5.3");
  assert.equal(catalogEntryFor(catalog, "auto-glm-5-3").id, "auto/glm-5.3");
  assert.equal(catalogEntryFor(catalog, undefined), undefined);
  assert.equal(catalogEntryFor(null, "p/lead-1m"), undefined);
  // The limit and modality resolvers read routing-group metadata too.
  assert.equal(resolveContextLimit({ lead: "group/team-pool:high" }, { catalog }), 2_000_000);
  assert.equal(resolveOutputLimit({ lead: "team-pool" }, { catalog }), 32_000);
  assert.deepEqual(resolveInputModalities({ lead: "Team Pool", worker: "glm-5.3" }, { catalog }), ["text", "image"]);
});

test("catalogEntryFor: ambiguous bare routing-group aliases yield undefined; explicit ref still resolves", () => {
  const catalog = [
    { id: "group/one", provider: "group", model: "one", name: "Shared", context: 100_000 },
    { id: "group/two", provider: "group", model: "two", name: "Shared", context: 200_000 },
    { id: "auto/opus", provider: "auto", model: "opus", name: "Opus", context: 300_000 },
  ];
  assert.equal(catalogEntryFor(catalog, "Shared"), undefined);
  assert.equal(catalogEntryFor(catalog, "shared"), undefined);
  assert.equal(catalogEntryFor(catalog, "group/one"), catalog[0]);
  assert.equal(catalogEntryFor(catalog, "unrelated"), undefined);
  // A unique model-id hit is not widened by a display-name match.
  assert.equal(catalogEntryFor(catalog, "opus").id, "auto/opus");
});

test("resolveMaxContext: primary Lead catalog maxContext must exceed the context limit and is clamped", () => {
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
  // Only the PRIMARY Lead counts: a fallback's maxContext is not reflected.
  assert.equal(resolveMaxContext({ lead: "p/missing", leadFallbacks: ["p/lead"] }, { catalog }), 0);
  // No/ill-shaped catalog -> 0, never a throw.
  assert.equal(resolveMaxContext({ lead: "p/lead" }), 0);
  assert.equal(resolveMaxContext({ lead: "p/lead" }, { catalog: null }), 0);
  assert.equal(resolveMaxContext({ lead: "p/lead" }, { catalog: "nope" }), 0);
  // Clamp: 9M -> MAX_CONTEXT_LIMIT (4M), still above the 1M context.
  assert.equal(
    resolveMaxContext({ lead: "p/huge" }, { catalog: [{ id: "p/huge", context: 1_000_000, maxContext: 9_000_000 }] }),
    MAX_CONTEXT_LIMIT,
  );
});

test("resolveMaxContext interacts with explicit contextLimit (and returns 0 when clamping no longer beats context)", () => {
  const catalog = [{ id: "p/lead", context: 1_000_000, maxContext: 1_500_000 }];
  // Explicit context below maxContext -> maxContext is advertised.
  assert.equal(resolveMaxContext({ lead: "p/lead", contextLimit: 1_200_000 }, { catalog }), 1_500_000);
  // Explicit context at/above maxContext -> 0.
  assert.equal(resolveMaxContext({ lead: "p/lead", contextLimit: 1_500_000 }, { catalog }), 0);
  assert.equal(resolveMaxContext({ lead: "p/lead", contextLimit: 2_000_000 }, { catalog }), 0);
  // An explicit contextLimit clamps like the resolver: 5M -> 4M > 1.5M -> 0.
  assert.equal(resolveMaxContext({ lead: "p/lead", contextLimit: 5_000_000 }, { catalog }), 0);
  // Raw 9M > context 1M but clamped to MAX_CONTEXT_LIMIT; at context=MAX_CLAMP
  // the clamped maxContext is no longer greater -> 0.
  const huge = [{ id: "p/lead", context: 1_000_000, maxContext: 9_000_000 }];
  assert.equal(resolveMaxContext({ lead: "p/lead", contextLimit: MAX_CONTEXT_LIMIT }, { catalog: huge }), 0);
  // A huge catalog context (3M) keeps the clamped 4M maxContext.
  assert.equal(
    resolveMaxContext({ lead: "p/lead" }, { catalog: [{ id: "p/lead", context: 3_000_000, maxContext: 9_000_000 }] }),
    MAX_CONTEXT_LIMIT,
  );
});

test("config()/provider.models(): Lead catalog maxContext is advertised only when present", async (t) => {
  const dir = tempDir(t);
  const file = writePairsFile(dir, {
    pairs: [
      { id: "auto", lead: "p/lead", worker: "p/w" },
      { id: "plain", lead: "p/plain", worker: "p/w", workflow: "swarm" },
    ],
  });
  usePairsFile(t, file);
  const catalogFile = path.join(dir, "models.js");
  fs.writeFileSync(
    catalogFile,
    `window.MAGPIE_FUSION_MODELS = ${JSON.stringify([
      { id: "p/lead", provider: "p", model: "lead", name: "lead", context: 1_000_000, output: 8_192, maxContext: 2_000_000, input: ["text"] },
      { id: "p/plain", provider: "p", model: "plain", name: "plain", context: 1_000_000, output: 8_192, input: ["text"] },
    ])};\n`,
    "utf8",
  );
  const plugin = await FusionPlugin({ magpie: {}, pairsFeed: false, modelsCatalogFile: catalogFile }, {});
  const config = {};
  await plugin.config(config);
  const models = config.provider[PROVIDER_ID].models;
  assert.equal(models.fusion.maxContext, 2_000_000);
  assert.deepEqual(models.fusion.limit, { context: 1_000_000, output: 8_192 });
  assert.equal("maxContext" in models.swarm, false);

  // provider.models() refresh outputs maxContext through the same path.
  const refreshed = await plugin.provider.models({ models: {} });
  assert.equal(refreshed.fusion.maxContext, 2_000_000);
  assert.equal("maxContext" in refreshed.swarm, false);

  // Without a catalog snapshot neither path emits maxContext.
  fs.rmSync(catalogFile);
  const noCatalog = {};
  await plugin.config(noCatalog);
  assert.equal("maxContext" in noCatalog.provider[PROVIDER_ID].models.fusion, false);
  const refreshedNoCatalog = await plugin.provider.models({ models: {} });
  assert.equal("maxContext" in refreshedNoCatalog.fusion, false);
});

// ---- modality derivation + image forwarding ("retina") ------------------------

const entry = (id, input, extra = {}) => ({ id, ...(input ? { input } : {}), context: 200_000, output: 8_192, ...extra });
const CATALOG = [
  entry("p/text", ["text"]),
  entry("p/vision", ["text", "image"]),
  entry("p/legacy", undefined), // old-format snapshot: no `input` array at all
  entry("p/empty", []),
];

test("resolveInputModalities/resolveImageForward: derived from the data path (Lead's input, +image iff forwarded)", () => {
  const mod = (pair, catalog = CATALOG) => resolveInputModalities(pair, { catalog });
  const fwd = (pair, catalog = CATALOG) => resolveImageForward(pair, { catalog });

  // text Lead + vision Worker: forwarding ON, image is declared.
  const retina = { id: "retina", lead: "p/text", worker: "p/vision" };
  assert.equal(fwd(retina), true);
  assert.deepEqual(mod(retina), ["text", "image"]);

  // vision Lead + text Worker: the Lead already takes images -> no forwarding, image declared from the Lead.
  const visionLead = { id: "vl", lead: "p/vision", worker: "p/text" };
  assert.equal(fwd(visionLead), false);
  assert.deepEqual(mod(visionLead), ["text", "image"]);

  // vision Lead + vision Worker: the Lead has image, so forwarding is OFF.
  const both = { id: "both", lead: "p/vision", worker: "p/vision" };
  assert.equal(fwd(both), false);
  assert.deepEqual(mod(both), ["text", "image"]);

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

  // Only the PRIMARY Lead counts: a vision fallback does not make the Lead path a vision path.
  assert.equal(fwd({ lead: "p/text", leadFallbacks: ["p/vision"], worker: "p/vision" }), true);
  assert.deepEqual(mod({ lead: "p/text", leadFallbacks: ["p/vision"], worker: "p/vision" }), ["text", "image"]);

  // A non-array catalog is "no catalog": forwarding off, ["text"] — today's
  // behavior. (The options object is built explicitly: `undefined` as a
  // second argument would trip the helpers' default parameter.)
  for (const catalog of [undefined, null, {}, "nope"]) {
    assert.equal(resolveImageForward(retina, { catalog }), false);
    assert.deepEqual(resolveInputModalities(retina, { catalog }), ["text"]);
  }
  // The declared list never duplicates a modality.
  assert.deepEqual(mod({ lead: "p/vision", worker: "p/vision" }, [entry("p/vision", ["image", "text", "image"])]), ["image", "text"]);
});

test("(e) old-format / absent catalog snapshot => forwarding OFF and every mode declares [\"text\"]", async (t) => {
  const dir = tempDir(t);
  // Lead is text-only, Worker takes images: WITHOUT modality data this must stay text-only.
  const file = writePairsFile(dir, { pairs: [{ id: "auto", lead: "p/text", worker: "p/vision" }, { id: "vl", lead: "p/vision", worker: "p/vision", workflow: "swarm" }] });
  usePairsFile(t, file);
  const catalogFile = absentCatalog(dir);
  const plugin = await FusionPlugin({ magpie: {}, pairsFeed: false, modelsCatalogFile: catalogFile }, {});

  // Absent snapshot.
  let config = {};
  await plugin.config(config);
  const declared = (cfg) => Object.fromEntries(Object.entries(cfg.provider[PROVIDER_ID].models).map(([id, model]) => [id, model.modalities.input]));
  assert.deepEqual(declared(config), { fusion: ["text"], swarm: ["text"] }, "no snapshot: text-only, as before");

  // Old-format snapshot: real entries, but no `input` field (written by a previous plugin version).
  fs.writeFileSync(catalogFile, `window.MAGPIE_FUSION_MODELS = ${JSON.stringify([
    { id: "p/text", provider: "p", model: "text", name: "text", context: 200_000, output: 8_192 },
    { id: "p/vision", provider: "p", model: "vision", name: "vision", context: 200_000, output: 8_192 },
  ])};\n`, "utf8");
  config = {};
  await plugin.config(config);
  assert.deepEqual(declared(config), { fusion: ["text"], swarm: ["text"] }, "old-format snapshot degrades conservatively");

  // A fresh snapshot with modalities flips both pairs to the data-path truth.
  fs.writeFileSync(
    catalogFile,
    renderModelsJs(catalogFromModelsPayload({ data: [
      { id: "p/text", modalities: { input: ["text"] } },
      { id: "p/vision", modalities: { input: ["text", "image"] } },
    ] })),
    "utf8",
  );
  config = {};
  await plugin.config(config);
  assert.deepEqual(declared(config), { fusion: ["text", "image"], swarm: ["text", "image"] });

  // provider.models() (the 「重新获取模型」 refresh) derives the same values.
  const provider = { models: {} };
  await plugin.provider.models(provider);
  assert.deepEqual(Object.fromEntries(Object.entries(provider.models).map(([id, model]) => [id, model.modalities.input])), {
    fusion: ["text", "image"],
    swarm: ["text", "image"],
  });
  await plugin.dispose();
});

test("modality declaration: output stays [\"text\"], variants/reasoning untouched, AUTO_MODEL is the no-catalog fallback", async (t) => {
  const dir = tempDir(t);
  usePairsFile(t, writePairsFile(dir, { pairs: [{ id: "auto", lead: "p/text", worker: "p/vision" }] }));
  const catalogFile = path.join(dir, "models.js");
  fs.writeFileSync(
    catalogFile,
    renderModelsJs(catalogFromModelsPayload({ data: [
      { id: "p/text", modalities: { input: ["text"] } },
      { id: "p/vision", modalities: { input: ["text", "image"] } },
    ] })),
    "utf8",
  );
  const plugin = await FusionPlugin({ magpie: {}, pairsFeed: false, modelsCatalogFile: catalogFile }, {});
  const config = {};
  await plugin.config(config);
  const fusion = config.provider[PROVIDER_ID].models.fusion;
  assert.deepEqual(fusion.modalities, { input: ["text", "image"], output: ["text"] });
  assert.equal(fusion.reasoning, true);
  assert.deepEqual(fusion.variants, { max: {} });
  // The shared fallback object is never mutated: AUTO_MODEL still says text-only.
  assert.deepEqual(AUTO_MODEL.modalities, { input: ["text"], output: ["text"] });
  await plugin.dispose();
});

test("engineCacheKey: the image-forwarding flag is part of the key, and the default (absent) is OFF", () => {
  const pair = { id: "auto", lead: "p/text", worker: "p/vision" };
  const off = engineCacheKey(pair);
  assert.equal(engineCacheKey(pair, { imageForward: false }), off, "explicit false == absent");
  assert.equal(engineCacheKey(pair, { imageForward: undefined }), off);
  assert.notEqual(engineCacheKey(pair, { imageForward: true }), off, "a catalog flip that turns forwarding on must rebuild the engine");
  // A vision-Lead pair's key is the OFF key whatever the catalog says about the Worker.
  const visionLead = { id: "vl", lead: "p/vision", worker: "p/vision" };
  assert.equal(engineCacheKey(visionLead, { imageForward: resolveImageForward(visionLead, { catalog: CATALOG }) }), engineCacheKey(visionLead));
  assert.equal(engineCacheKey(pair, { imageForward: resolveImageForward(pair, { catalog: CATALOG }) }), engineCacheKey(pair, { imageForward: true }));
});

test("config(): a fresh catalog-derived limit beats the stale registered one (P1-1)", async (t) => {
  const dir = tempDir(t);
  const file = writePairsFile(dir, { pairs: [{ id: "auto", lead: "p/lead-1m", worker: "p/w" }] });
  usePairsFile(t, file);
  const catalogFile = absentCatalog(dir);
  const plugin = await FusionPlugin({ magpie: {}, pairsFeed: false, modelsCatalogFile: catalogFile }, {});

  const config = {};
  await plugin.config(config);
  assert.deepEqual(config.provider[PROVIDER_ID].models.fusion.limit, { context: 200_000, output: 8_192 });

  // The catalog TTL refresh lands between the two config() calls (the same
  // file shape the host writes).
  fs.writeFileSync(
    catalogFile,
    renderModelsJs(catalogFromModelsPayload({ data: [{ id: "p/lead-1m", context_length: 1_000_000, max_output_tokens: 64_000 }] })),
    "utf8",
  );

  // Same carried-over config (the host's start state): the fresh window must
  // win, never the 200000 registered by the first call.
  await plugin.config(config);
  assert.deepEqual(config.provider[PROVIDER_ID].models.fusion.limit, { context: 1_000_000, output: 64_000 });
});

// ---- load-time notices and contagion -----------------------------------------

test("file-load path: validatePair notices reach the loadPairs log", (t) => {
  const file = writePairsFile(tempDir(t), {
    pairs: [
      {
        id: "noisy",
        lead: "p/l",
        worker: "p/w",
        leadTimeoutMs: 100,
        leadFallbacks: ["p/l", "weave/x", "noprop/", "p/f1", "p/f2", "p/f3", "p/f4", "p/f5"],
        contextLimit: 100,
        outputLimit: 1,
      },
    ],
  });
  const lines = [];
  loadPairs({ file, log: (line) => lines.push(line) });
  // sanitizePairs used to call validatePair WITHOUT the log, so every one of
  // these notices was silently dropped on the real file-load path.
  assert.ok(lines.some((line) => /leadTimeoutMs 100 已钳制到 5000/.test(line)), "timeout clamp reaches the log");
  assert.ok(lines.some((line) => /自己的 lead/.test(line)), "own-lead fallback drop reaches the log");
  assert.ok(lines.some((line) => /weave 自身/.test(line)), "fusion fallback drop reaches the log");
  assert.ok(lines.some((line) => /noprop\/ 不是 provider\/model 或路由组名形式/.test(line)), "malformed fallback drop reaches the log");
  assert.ok(lines.some((line) => /超过 4 条/.test(line)), "fallback cap reaches the log");
  assert.ok(lines.some((line) => /contextLimit 100 已钳制到 8000/.test(line)), "context clamp reaches the log");
  assert.ok(lines.some((line) => /outputLimit 1 已钳制到 256/.test(line)), "output clamp reaches the log");
});

test("contagion: a malformed sibling lead is skipped and other pairs stay clean", (t) => {
  const file = writePairsFile(tempDir(t), {
    pairs: [
      { id: "alpha", lead: "p/a", worker: "p/w" },
      { id: "bad", lead: "kimi-k31/", worker: "p/w", workflow: "swarm" },
      { id: "gamma", lead: "p/g", worker: "p/w", workflow: "advisor" },
    ],
  });
  const lines = [];
  const loaded = loadPairs({ file, log: (line) => lines.push(line) });
  assert.deepEqual(loaded.pairs.map((pair) => pair.id), ["fusion", "advisor"]);
  assert.ok(lines.some((line) => /lead kimi-k31\/ 不是 provider\/model 或路由组名形式/.test(line)));
  // The skipped sibling's raw lead never enters anyone's explicit fallbacks
  // (0.22.0: there is no cross-mode derivation left to poison).
  assert.deepEqual(resolveLeadRoutes(loaded.pairs.find((pair) => pair.id === "fusion")), ["p/a"]);
  assert.deepEqual(resolveLeadRoutes(loaded.pairs.find((pair) => pair.id === "advisor")), ["p/g"]);
});

test("bare routing-group leads survive file load and route as themselves", (t) => {
  const file = writePairsFile(tempDir(t), {
    pairs: [
      { id: "alpha", lead: "Opus anywhere", worker: "p/w" },
      { id: "beta", lead: "group/team-pool:high[1m]", worker: "p/w", workflow: "swarm" },
    ],
  });
  const lines = [];
  const loaded = loadPairs({ file, log: (line) => lines.push(line) });
  const alpha = loaded.pairs.find((pair) => pair.id === "fusion");
  const beta = loaded.pairs.find((pair) => pair.id === "swarm");
  assert.equal(alpha.lead, "Opus anywhere");
  assert.equal(beta.lead, "group/team-pool:high[1m]");
  assert.deepEqual(resolveLeadRoutes(alpha), ["Opus anywhere"]);
  assert.deepEqual(resolveLeadRoutes(beta), ["group/team-pool:high[1m]"]);
});

// ---- lead failover: the engine cache signature ---------------------------------

test("engineCacheKey: the RESOLVED route list + timeout, not the explicit config", (t) => {
  const file = writePairsFile(tempDir(t), {
    pairs: [
      { id: "alpha", lead: "p/a", worker: "p/w1", leadTimeoutMs: 240_000 },
      { id: "beta", lead: "p/b", worker: "p/w2", workflow: "swarm" },
    ],
  });
  const loaded = loadPairs({ file });
  const alpha = loaded.pairs.find((pair) => pair.id === "fusion");
  const beta = loaded.pairs.find((pair) => pair.id === "swarm");
  const key = engineCacheKey(alpha);

  // 0.22.0: another mode's lead no longer changes THIS mode's key — the
  // cross-mode fallback derivation it used to feed is deleted.
  const changedBeta = writePairsFile(tempDir(t), {
    pairs: [
      { id: "alpha", lead: "p/a", worker: "p/w1", leadTimeoutMs: 240_000 },
      { id: "beta", lead: "p/b2", worker: "p/w2", workflow: "swarm" },
    ],
  });
  const reloaded = loadPairs({ file: changedBeta });
  const alpha2 = reloaded.pairs.find((pair) => pair.id === "fusion");
  assert.equal(alpha2.lead, "p/a");
  assert.equal(engineCacheKey(alpha2), key, "another mode's lead change must NOT invalidate the key");

  // This pair's own lead / timeout / worker / explicit fallbacks do change it.
  assert.notEqual(engineCacheKey({ ...alpha, lead: "p/a2" }), key);
  assert.notEqual(engineCacheKey({ ...alpha, leadTimeoutMs: 200_000 }), key);
  assert.notEqual(engineCacheKey({ ...alpha, worker: "p/w9" }), key);
  assert.notEqual(engineCacheKey({ ...alpha, leadFallbacks: ["p/z"] }), key);
  assert.notEqual(engineCacheKey(beta), key, "a different mode routes differently and keys differently");
});

test("engineCacheKey: route list encoding cannot collide across '|' boundaries", () => {
  const pair = { id: "alpha", lead: "p/a", worker: "p/w" };
  const oneRouteWithBar = engineCacheKey(pair, { routes: ["x|y"] });
  const twoRoutes = engineCacheKey(pair, { routes: ["x", "y"] });
  assert.notEqual(oneRouteWithBar, twoRoutes, "['x|y'] and ['x','y'] are different route lists");

  // A pair whose resolved routes contain "|" still changes key when a route changes.
  const barPair = { ...pair, lead: "x|y", leadFallbacks: ["p/c"] };
  const barKey = engineCacheKey(barPair, [barPair]);
  assert.notEqual(engineCacheKey({ ...barPair, leadFallbacks: ["p/d"] }), barKey);
  assert.notEqual(engineCacheKey({ ...barPair, leadFallbacks: [] }), barKey);

  // Normal route lists stay stable and match the resolved form.
  assert.equal(engineCacheKey(pair, { routes: ["p/a"] }), engineCacheKey(pair));
  assert.equal(
    engineCacheKey(pair, { routes: ["p/a", "p/b"] }),
    engineCacheKey(pair, { routes: ["p/a", "p/b"] }),
  );
  assert.notEqual(
    engineCacheKey(pair, { routes: ["p/a", "p/b"] }),
    engineCacheKey(pair, { routes: ["p/a"] }),
  );
});

// ---- lead failover: CLI --fallback / --timeout ---------------------------------

test("pairs-cli set --fallback/--timeout round-trip; list shows the chain and timeout", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "pairs.json");
  const env = { ...process.env, FUSION_PAIRS_FILE: file };
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8" });

  let result = run(
    "set",
    "fusion",
    "--lead",
    LEAD,
    "--worker",
    WORKER,
    "--fallback",
    "dumate/kimi-k3",
    "--fallback",
    "glm/glm-5.3",
    "--timeout",
    "240000",
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /added fusion/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).pairs, [
    { id: "fusion", name: "Fusion · kimi-k31+hy4flash", lead: LEAD, worker: WORKER, leadFallbacks: ["dumate/kimi-k3", "glm/glm-5.3"], leadTimeoutMs: 240_000 },
  ]);

  result = run("list");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^fusion\s+weave\/fusion\s/m);
  assert.match(result.stdout, /dumate\/kimi-k3 → glm\/glm-5.3/);
  assert.match(result.stdout, /240000/);

  // A repeated set without the flags drops the explicit fallbacks and timeout.
  result = run("set", "fusion", "--lead", LEAD, "--worker", WORKER);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /updated fusion/);
  const after = JSON.parse(fs.readFileSync(file, "utf8")).pairs[0];
  assert.equal("leadFallbacks" in after, false);
  assert.equal("leadTimeoutMs" in after, false);

  // Repeated --fallback replaces the whole list, order preserved.
  result = run("set", "fusion", "--lead", LEAD, "--worker", WORKER, "--fallback", "one/1", "--fallback", "two/2", "--fallback", "one/1");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).pairs[0].leadFallbacks, ["one/1", "two/2"]);

  // A non-numeric --timeout is a hard validation error.
  result = run("set", "fusion", "--lead", LEAD, "--worker", WORKER, "--timeout", "soon");
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--timeout 必须是毫秒数/);

  // A fusion-segment fallback is dropped with a log line, not a hard error.
  result = run("set", "fusion", "--lead", LEAD, "--worker", WORKER, "--fallback", "weave/auto");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /weave 自身/);
  const dropped = JSON.parse(fs.readFileSync(file, "utf8")).pairs[0];
  assert.equal("leadFallbacks" in dropped, false, "an all-invalid fallback list falls back to derivation");

  // --lead-steps round-trips; the list marks the default with *.
  result = run("set", "fusion", "--lead", LEAD, "--worker", WORKER, "--lead-steps", "16");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).pairs[0].maxLeadSteps, 16);
  result = run("set", "swarm", "--lead", LEAD, "--worker", WORKER);
  assert.equal(result.status, 0, result.stderr);
  result = run("list");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^fusion\s+.*180000\s+16\s/m, "the explicit budget shows without a star");
  assert.match(result.stdout, /^swarm\s+.*180000\s+8\*\s/m, "a row without an explicit budget shows the default with a star");

  // A repeated set without the flag drops the explicit budget.
  result = run("set", "fusion", "--lead", LEAD, "--worker", WORKER);
  assert.equal(result.status, 0, result.stderr);
  const afterSteps = JSON.parse(fs.readFileSync(file, "utf8")).pairs[0];
  assert.equal("maxLeadSteps" in afterSteps, false);

  // A non-numeric --lead-steps is a hard validation error.
  result = run("set", "fusion", "--lead", LEAD, "--worker", WORKER, "--lead-steps", "soon");
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--lead-steps 必须是整数/);

  // Usage errors for the new flags.
  result = run("set", "fusion", "--lead", LEAD, "--worker", WORKER, "--fallback");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--fallback 缺少取值/);
  result = run("set", "fusion", "--lead", LEAD, "--worker", WORKER, "--lead-steps");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--lead-steps 缺少取值/);
});

test("pairs-cli set --context/--output round-trip; list marks defaults with *", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "pairs.json");
  const env = { ...process.env, FUSION_PAIRS_FILE: file };
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8" });

  let result = run("set", "fusion", "--lead", LEAD, "--worker", WORKER, "--context", "960000", "--output", "32000");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).pairs, [
    { id: "fusion", name: "Fusion · kimi-k31+hy4flash", lead: LEAD, worker: WORKER, contextLimit: 960_000, outputLimit: 32_000 },
  ]);

  result = run("set", "swarm", "--lead", LEAD, "--worker", WORKER);
  assert.equal(result.status, 0, result.stderr);

  result = run("list");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^fusion\s+.*960000\s+32000$/m);
  assert.match(result.stdout, /^swarm\s+.*200000\*\s+8192\*$/m);

  result = run("set", "fusion", "--lead", LEAD, "--worker", WORKER, "--context", "100", "--output", "1");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /contextLimit 100 已钳制到 8000/);
  assert.match(result.stderr, /outputLimit 1 已钳制到 256/);
  const clamped = JSON.parse(fs.readFileSync(file, "utf8")).pairs.find((pair) => pair.id === "fusion");
  assert.equal(clamped.contextLimit, 8_000);
  assert.equal(clamped.outputLimit, 256);

  result = run("set", "fusion", "--lead", LEAD, "--worker", WORKER);
  assert.equal(result.status, 0, result.stderr);
  const after = JSON.parse(fs.readFileSync(file, "utf8")).pairs.find((pair) => pair.id === "fusion");
  assert.equal("contextLimit" in after, false);
  assert.equal("outputLimit" in after, false);

  result = run("set", "fusion", "--lead", LEAD, "--worker", WORKER, "--context", "huge");
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--context 必须是整数/);
  result = run("set", "fusion", "--lead", LEAD, "--worker", WORKER, "--output", "wide");
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--output 必须是整数/);

  result = run("--help");
  assert.equal(result.status, 0);
  assert.match(result.stdout, /--context/);
  assert.match(result.stdout, /--output/);
  assert.match(result.stdout, /默认值/);
});

// ---- lead failover: explicit fallbacks reach engine construction ---------------

test("explicit fallbacks reach the effective route list; a malformed one is skipped", (t) => {
  const file = writePairsFile(tempDir(t), {
    pairs: [
      {
        id: "wired",
        lead: "wired/lead",
        worker: "wired/worker",
        leadFallbacks: ["no-slash-fallback/", "other/b", "wired/lead"],
      },
    ],
  });
  const lines = [];
  const loaded = loadPairs({ file, log: (line) => lines.push(line) });
  const wired = loaded.pairs.find((pair) => pair.id === "fusion");
  // The malformed fallback is dropped at load (it would crash engine
  // construction), the own-lead duplicate is dropped, the rest survives in
  // order. createFusionEngine turns this list into leadRoutes — see
  // lead-failover.test.mjs for the engine-level proof.
  assert.deepEqual(wired.leadFallbacks, ["other/b"]);
  assert.deepEqual(resolveLeadRoutes(wired, loaded.pairs), ["wired/lead", "other/b"]);
  assert.ok(lines.some((line) => /no-slash-fallback\/ 不是 provider\/model 或路由组名形式/.test(line)));
});

// ---- options.pairs: the panel's saved table (runtime source of truth) -------

test("options.pairs: a non-empty array is the list; the file is not read for it", (t) => {
  const file = writePairsFile(tempDir(t), {
    pairs: [{ id: "fromFile", name: "Fusion · 文件行", lead: "f/l", worker: "f/w" }],
  });
  const lines = [];
  const loaded = loadPairs({ file, pairs: [{ id: "solo", lead: "p/l", worker: "p/w" }], log: (line) => lines.push(line) });
  assert.equal(loaded.source, "options");
  assert.equal(loaded.file, path.resolve(file));
  // The saved table is the whole list, folded into the modes: solo claims
  // fusion; the legacy options divergence hint is gone (0.22.0), so the
  // migration rename is the only line.
  assert.deepEqual(loaded.pairs, [{ id: "fusion", name: "Fusion · l+w", lead: "p/l", worker: "p/w" }]);
  assert.deepEqual(loaded.normalization.renamed, [{ from: "solo", to: "fusion" }]);
  assert.equal(lines.filter((line) => /插件选项覆盖|以 pairs 组合为准/.test(line)).length, 0);
});

test("options.pairs: the saved auto row migrates to fusion; legacy keys do not override it", (t) => {
  const file = writePairsFile(tempDir(t), {
    pairs: [{ id: "x", lead: "f/l", worker: "f/w" }],
  });
  const lines = [];
  const loaded = loadPairs({
    file,
    pairs: [{ id: "auto", name: "面板里的 auto", lead: "saved/lead", worker: "saved/worker", contextLimit: 960_000 }],
    leadModel: "other/pilot",
    workerModel: "other/crew",
    log: (line) => lines.push(line),
  });
  assert.equal(loaded.source, "options");
  // The custom name is dropped; limits and roles pass through.
  assert.deepEqual(loaded.pairs, [
    { id: "fusion", name: "Fusion · lead+worker", lead: "saved/lead", worker: "saved/worker", contextLimit: 960_000 },
  ]);
  // applyOptionOverrides never ran on the options table.
  assert.equal(lines.some((line) => /插件选项覆盖/.test(line)), false, "no override log: the option pair is not applied");
});

test("options.pairs: matching legacy keys log nothing beyond the migration rename", (t) => {
  const pairs = [{ id: "auto", name: "面板里的 auto", lead: "p/a", worker: "p/w" }];
  const lines = [];
  const loaded = loadPairs({ file: path.join(tempDir(t), "missing.json"), pairs, leadModel: "p/a", workerModel: "p/w", log: (line) => lines.push(line) });
  assert.equal(loaded.source, "options");
  assert.deepEqual(loaded.pairs, [{ id: "fusion", name: "Fusion · a+w", lead: "p/a", worker: "p/w" }]);
  assert.equal(lines.filter((line) => !/迁移为 fusion 模式/.test(line)).length, 0, "only the rename notice is logged");
});

test("options.pairs: empty array, non-array and sanitize-to-empty fall back to the file path", (t) => {
  const file = writePairsFile(tempDir(t), {
    pairs: [{ id: "auto", name: "文件里的 auto", lead: "file/lead", worker: "file/worker", contextLimit: 123_456 }],
  });
  // `pairs: []` = the explicit 「回到 pairs.json」: the file (and its limits)
  // wins again, and the legacy options still override the file auto (then the
  // row migrates to fusion).
  const empty = loadPairs({ file, pairs: [], leadModel: "other/pilot" });
  assert.equal(empty.source, "file");
  assert.equal(empty.pairs[0].id, "fusion");
  assert.equal(empty.pairs[0].lead, "other/pilot");
  assert.equal("contextLimit" in empty.pairs[0], false, "a changed lead drops the file limit (applyOptionOverrides semantics)");

  // A non-array value is hand-edit noise: same as absent.
  const nonArray = loadPairs({ file, pairs: "nope" });
  assert.equal(nonArray.source, "file");
  assert.equal(nonArray.pairs[0].lead, "file/lead");
  assert.equal(nonArray.pairs[0].contextLimit, 123_456);

  // A non-empty array that sanitizes to nothing: the file applies.
  const lines = [];
  const garbage = loadPairs({ file, pairs: [{ nope: 1 }], log: (line) => lines.push(line) });
  assert.equal(garbage.source, "file");
  assert.equal(garbage.pairs[0].lead, "file/lead");
  assert.ok(lines.some((line) => /跳过一条/.test(line)));
});

test("options.pairs: CLI-set fields pass through (the custom name is dropped); the kept mode row passes", () => {
  const raw = {
    id: "kimi31",
    name: "kimi31（限流中）",
    lead: LEAD,
    worker: WORKER,
    contextLimit: 960_000,
    outputLimit: 32_000,
    leadFallbacks: ["dumate/kimi-k3"],
    leadTimeoutMs: 240_000,
  };
  const loaded = loadPairs({ file: path.join(os.tmpdir(), "fusion-no-such", "pairs.json"), pairs: [raw, { id: "auto", lead: "p/a", worker: "p/w", workflow: "swarm" }] });
  assert.equal(loaded.source, "options");
  // kimi31 claims the fusion slot and is renamed; every field except the
  // dropped custom name passes through byte-for-byte (0.22.0).
  const { name: _dropped, ...rest } = raw;
  assert.deepEqual(loaded.pairs.find((pair) => pair.id === "fusion"), { ...rest, id: "fusion", name: "Fusion · kimi-k31+hy4flash" });
  assert.deepEqual(loaded.normalization.renamed, [
    { from: "kimi31", to: "fusion" },
    { from: "auto", to: "swarm" },
  ]);
});

test("options.pairs: a long options table folds into the three modes with drops reported", (t) => {
  const thirteen = Array.from({ length: 13 }, (_, index) => ({ id: `p${index}`, lead: `p/l${index}`, worker: `p/w${index}` }));
  const lines = [];
  const loaded = loadPairs({ file: path.join(tempDir(t), "missing.json"), pairs: thirteen, leadModel: "p/lead", log: (line) => lines.push(line) });
  assert.equal(loaded.pairs.length, 1, "all thirteen rows are legacy fusion rows");
  assert.equal(loaded.pairs[0].id, "fusion");
  assert.equal(loaded.pairs[0].lead, "p/l0");
  assert.equal(loaded.normalization.dropped.length, 12);
  assert.ok(lines.some((line) => /迁移丢弃组合 p12/.test(line)));
});

// ---- the pairs.js feed (the host -> panel mirror) ---------------------------

test("defaultPairsFeedFile lives under the plugin's .generated/ directory (pathsStamp skips it), not the settings directory", () => {
  assert.equal(path.basename(defaultPairsFeedFile()), "pairs.js");
  assert.equal(path.dirname(defaultPairsFeedFile()), path.join(PLUGIN_DIR, ".generated"));
});

test("renderPairsJs: stable bytes, the feed global, full pair fields", () => {
  const pairs = [{ id: "auto", name: "Fusion · x", lead: "p/l", worker: "p/w", contextLimit: 960_000 }];
  const first = renderPairsJs(pairs);
  assert.equal(renderPairsJs(pairs), first, "identical pairs must render identical bytes");
  assert.match(first, /\/\/ Generated by the Weave plugin/);
  assert.match(first, /window\.MAGPIE_FUSION_PAIRS = \[/);
  assert.match(first, /"contextLimit":960000/);
  assert.equal(renderPairsJs(null).includes("window.MAGPIE_FUSION_PAIRS = [];"), true);
});

test("writePairsJs: atomic write, unchanged-skip, no temp leftovers, swallowed failure", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "pairs.js");
  const pairs = [{ id: "auto", lead: "p/l", worker: "p/w" }];
  assert.deepEqual(writePairsJs(pairs, file), { changed: true, file: path.resolve(file) });
  assert.equal(fs.readFileSync(file, "utf8"), renderPairsJs(pairs));
  assert.deepEqual(writePairsJs(pairs, file), { changed: false, file: path.resolve(file) });
  const second = [{ id: "auto", lead: "p/other", worker: "p/w" }];
  assert.equal(writePairsJs(second, file).changed, true);
  assert.equal(fs.readFileSync(file, "utf8"), renderPairsJs(second));
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.startsWith(".pairs.js.tmp-")), [], "the atomic write must not leave temp files behind");

  // A failing fs never throws: the feed is a convenience channel, never a
  // request-path obligation.
  const lines = [];
  const boom = {
    readFileSync() {
      throw new Error("ENOENT");
    },
    mkdirSync() {
      throw new Error("EACCES");
    },
    writeFileSync() {
      throw new Error("EACCES");
    },
    renameSync() {
      throw new Error("EACCES");
    },
    unlinkSync() {},
  };
  const denied = path.join(dir, "denied", "pairs.js");
  assert.deepEqual(writePairsJs(pairs, denied, { fsImpl: boom, log: (line) => lines.push(line) }), {
    changed: false,
    file: path.resolve(denied),
  });
  assert.ok(lines.some((line) => /组合 feed 写入失败/.test(line)));
});

// ---- index.mjs: options.pairs registration + the feed write ----------------

test("config()/models() register by options.pairs when the file disagrees, and write the feed", async (t) => {
  const dir = tempDir(t);
  const file = writePairsFile(dir, { pairs: [{ id: "fromFile", lead: "f/l", worker: "f/w" }] });
  usePairsFile(t, file);
  const feedFile = path.join(dir, "pairs.js");
  const optionPairs = [
    { id: "auto", name: "Fusion · kimi-k31", lead: LEAD, worker: WORKER },
    { id: "fromOptions", name: "Swarm · 远航", lead: "o/l", worker: "o/w", workflow: "swarm" },
  ];
  const plugin = await FusionPlugin({ magpie: {}, pairsFeedFile: feedFile, modelsCatalogFile: absentCatalog(dir) }, { pairs: optionPairs });

  const config = {};
  await plugin.config(config);
  const models = config.provider[PROVIDER_ID].models;
  assert.deepEqual(Object.keys(models).sort(), ["fusion", "swarm"], "the file row never registers; legacy option ids migrate to modes");
  assert.equal(models.swarm.name, "Swarm · l+w");
  assert.equal(models.fusion.name, "Fusion · kimi-k31+hy4flash");

  // The feed mirrors the resolved options list, exactly as loadPairs produced it.
  const loaded = loadPairs({ file, pairs: optionPairs });
  assert.equal(fs.readFileSync(feedFile, "utf8"), renderPairsJs(loaded.pairs));

  // provider.models() keeps serving the options list and refreshes the feed.
  fs.writeFileSync(file, JSON.stringify({ pairs: [{ id: "late", lead: "f/l", worker: "f/w" }] }), "utf8");
  const after = await plugin.provider.models(config.provider[PROVIDER_ID]);
  assert.deepEqual(Object.keys(after).sort(), ["fusion", "swarm"], "the options list still wins after a file edit");
  assert.match(fs.readFileSync(feedFile, "utf8"), /"id":"swarm"/, "the feed still mirrors the options list");
});

test("a deleted or disabled mode never resolves: no fallback to another combo", () => {
  const pairs = [
    { id: "fusion", lead: "p/a", worker: "p/w" },
    { id: "swarm", lead: "p/g", worker: "p/w", workflow: "swarm" },
  ];
  // 0.22.0: the pre-0.22.0 ghost behavior (a deleted id silently resolved to
  // the first pair) is inverted — every non-enabled id is an explicit refusal.
  const afterDelete = pairs.filter((pair) => pair.id !== "swarm");
  const deleted = resolveModePair(afterDelete, "swarm");
  assert.equal(deleted.pair, null);
  assert.equal(deleted.error.modeErrorKind, "unconfigured");
  const disabled = resolveModePair([{ ...pairs[0] }, { ...pairs[1], enabled: false }], "swarm");
  assert.equal(disabled.pair, null);
  assert.equal(disabled.error.modeErrorKind, "disabled");
  const ghost = resolveModePair(afterDelete, "gone");
  assert.equal(ghost.error.modeErrorKind, "unknown");
  assert.equal(resolveModePair(afterDelete, "fusion").pair.id, "fusion");
});

// ---- schema-v2 hot save + write-strict validation ----------------------------

test("validatePairEntries keeps legacy ids (hot read path); validatePairsStrict enforces the three-mode shape", () => {
  const auto = { id: "auto", lead: LEAD, worker: WORKER };
  // The hot READ path is per-entry strict only: legacy ids pass, and
  // normalizePairsList renames them (0.21.x hot files stay readable).
  assert.deepEqual(validatePairEntries([auto]).pairs.map((pair) => pair.id), ["auto"]);
  assert.deepEqual(validatePairEntries([]), { pairs: [], error: "" });
  assert.match(validatePairEntries([auto, "bad"]).error, /条目必须是对象/);
  assert.match(validatePairEntries([auto, auto]).error, /重复 id auto/);

  // The WRITE path: at most the three modes, id === workflow, fixed order.
  assert.deepEqual(validatePairsStrict([]), { pairs: [], error: "" });
  assert.deepEqual(validatePairsStrict([{ id: "fusion", lead: LEAD, worker: WORKER }]).pairs.map((pair) => pair.id), ["fusion"]);
  assert.match(validatePairsStrict([{ id: "auto", lead: LEAD, worker: WORKER }]).error, /auto: id 必须等于它的模式名 fusion（fusion\/swarm\/advisor）/);
  assert.match(
    validatePairsStrict([{ id: "fusion", lead: LEAD, worker: WORKER, workflow: "swarm" }]).error,
    /fusion: id 必须等于它的模式名 swarm/,
  );
  assert.match(validatePairsStrict([{ id: "swarm", lead: LEAD, worker: WORKER }]).error, /swarm: id 必须等于它的模式名 fusion/);
  assert.match(validatePairsStrict([{ id: "fusion", lead: LEAD, worker: WORKER }, "bad"]).error, /条目必须是对象/);
  assert.match(
    validatePairsStrict([{ id: "fusion", lead: LEAD, worker: WORKER }, { id: "fusion", lead: LEAD, worker: WORKER }]).error,
    /重复 id fusion/,
  );
  assert.match(validatePairsStrict([{ id: "fusion", lead: LEAD, worker: WORKER, enabled: "yes" }]).error, /enabled 必须是 true 或 false/);
  const many = Array.from({ length: 4 }, (_, index) => ({ id: `p${index}`, lead: LEAD, worker: WORKER }));
  assert.match(validatePairsStrict(many).error, /pairs 最多 3 条（每种模式一条）/);

  // A full three-mode write comes back in fixed order with enabled kept.
  const three = validatePairsStrict([
    { id: "advisor", lead: LEAD, worker: WORKER, workflow: "advisor" },
    { id: "fusion", lead: LEAD, worker: WORKER, enabled: false },
    { id: "swarm", lead: LEAD, worker: WORKER, workflow: "swarm" },
  ]);
  assert.equal(three.error, "");
  assert.deepEqual(three.pairs.map((pair) => pair.id), ["fusion", "swarm", "advisor"]);
  assert.equal(three.pairs[0].enabled, false);
});

test("hot:true outranks non-empty options.pairs and legacy lead/worker options", (t) => {
  const file = writePairsFile(tempDir(t), {
    schemaVersion: HOT_SCHEMA_VERSION,
    hot: true,
    pairs: [{ id: "auto", name: "文件 auto", lead: "file/lead", worker: "file/worker" }],
  });
  const loaded = loadPairs({ file, pairs: [{ id: "auto", lead: "option/lead", worker: "option/worker" }], leadModel: LEAD, workerModel: WORKER });
  assert.equal(loaded.source, "hot");
  assert.equal(loaded.hot, true);
  assert.equal(loaded.pairs[0].lead, "file/lead");
  // 0.21.x hot files (an `auto` id) stay readable: the row migrates in memory.
  assert.equal(loaded.pairs[0].id, "fusion");
  assert.deepEqual(loaded.normalization.renamed, [{ from: "auto", to: "fusion" }]);
  assert.equal(loaded.revision, readPairsRevision(file));
});

test("hot empty pairs table loads as a valid empty list", (t) => {
  const file = writePairsFile(tempDir(t), { schemaVersion: HOT_SCHEMA_VERSION, hot: true, pairs: [] });
  const loaded = loadPairs({
    file,
    leadModel: LEAD,
    workerModel: WORKER,
    pairs: [{ id: "auto", lead: "option/lead", worker: "option/worker" }],
  });
  assert.equal(loaded.source, "hot");
  assert.equal(loaded.hot, true);
  assert.deepEqual(loaded.pairs, []);
});

test("legacy {pairs:[...]} file: option override then migration, read never writes", (t) => {
  const file = writePairsFile(tempDir(t), { pairs: [{ id: "auto", lead: "file/lead", worker: "file/worker" }] });
  const before = fs.readFileSync(file, "utf8");
  const loaded = loadPairs({ file, leadModel: LEAD, workerModel: WORKER });
  assert.equal(loaded.source, "file");
  assert.equal(loaded.hot, false);
  assert.equal(loaded.pairs[0].id, "fusion");
  assert.equal(loaded.pairs[0].lead, LEAD);
  assert.equal(fs.readFileSync(file, "utf8"), before, "a legacy file is normalized in memory only");
});

test("missing or malformed hot:true fails closed instead of stale options", (t) => {
  const dir = tempDir(t);
  const options = { pairs: [{ id: "auto", lead: "option/lead", worker: "option/worker" }], leadModel: LEAD };
  const missing = loadPairs({ file: path.join(dir, "missing.json"), hot: true, ...options });
  assert.equal(missing.source, "hot-error");
  assert.equal(missing.hot, true);
  assert.deepEqual(missing.pairs, []);
  assert.match(missing.error, /文件不存在/);
  assert.equal(missing.revision, EMPTY_PAIRS_REVISION);

  const malformed = writePairsFile(dir, "{ broken");
  const broken = loadPairs({ file: malformed, hot: true, ...options });
  assert.equal(broken.source, "hot-error");
  assert.deepEqual(broken.pairs, []);
  assert.match(broken.error, /读取失败/);
});

test("revision hashes exact raw bytes and absent files use the empty sentinel", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "pairs.json");
  assert.equal(readPairsRevision(file), EMPTY_PAIRS_REVISION);
  const bytes = Buffer.from('{"pairs":[]}\n');
  fs.writeFileSync(file, bytes);
  assert.equal(readPairsRevision(file), crypto.createHash("sha256").update(bytes).digest("hex"));
});

test("pairs lock rejects a competing writer and recovers a stale lock", (t) => {
  const file = path.join(tempDir(t), "pairs.json");
  withPairsLock(file, () => {
    assert.throws(() => withPairsLock(file, () => {}, { owner: "owner-b", timeoutMs: 30, retryMs: 5 }), (err) => err.code === "PAIRS_LOCK_BUSY");
  }, { owner: "owner-a" });
  assert.equal(fs.existsSync(pairsLockFile(file)), false);

  const lock = pairsLockFile(file);
  fs.writeFileSync(lock, JSON.stringify({ token: "dead", pid: 999999, createdAt: Date.now() - 60_000 }));
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  withPairsLock(file, () => assert.equal(fs.existsSync(lock), true), { owner: "owner-c" });
  assert.equal(fs.existsSync(lock), false);
});

test("pairs lock: two stale-lock waiters cannot delete a waiter's fresh lock", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "pairs.json");
  const lock = pairsLockFile(file);
  const recovery = `${lock}.recovery`;
  const eventsFile = path.join(dir, "events.log");
  const hook = path.join(dir, "coordinate-stale-waiters.mjs");
  const worker = path.join(dir, "lock-worker.mjs");
  fs.writeFileSync(lock, JSON.stringify({ token: "stale", pid: 999999, createdAt: Date.now() - 60_000 }));
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  fs.writeFileSync(hook, `
import fs from "node:fs";
import path from "node:path";
const lock = path.resolve(process.env.FUSION_PAIRS_FILE) + ".lock";
const role = process.env.FUSION_LOCK_ROLE;
const wait = new Int32Array(new SharedArrayBuffer(4));
const originalStat = fs.statSync;
const originalUnlink = fs.unlinkSync;
let signaled = false;
function until(check) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("coordination timeout");
    Atomics.wait(wait, 0, 0, 5);
  }
}
fs.statSync = function(file, ...args) {
  const value = originalStat.call(this, file, ...args);
  if (!signaled && typeof file === "string" && path.resolve(file) === lock) {
    signaled = true;
    fs.writeFileSync(process.env.FUSION_LOCK_DIR + "/stat-" + role, "seen");
    until(() => fs.existsSync(process.env.FUSION_LOCK_DIR + "/stat-A") && fs.existsSync(process.env.FUSION_LOCK_DIR + "/stat-B"));
  }
  return value;
};
fs.unlinkSync = function(file, ...args) {
  if (role === "B" && typeof file === "string" && path.resolve(file) === lock && !fs.existsSync(lock + ".recovery")) {
    until(() => {
      try {
        return JSON.parse(fs.readFileSync(lock, "utf8")).token !== "stale";
      } catch {
        return false;
      }
    });
  }
  return originalUnlink.call(this, file, ...args);
};
`);
  fs.writeFileSync(worker, `
import fs from "node:fs";
import { withPairsLock } from ${JSON.stringify(pathToFileURL(path.join(PLUGIN_DIR, "pairs.mjs")).href)};
const wait = new Int32Array(new SharedArrayBuffer(4));
withPairsLock(process.env.FUSION_PAIRS_FILE, () => {
  fs.appendFileSync(process.env.FUSION_LOCK_EVENTS, "enter-" + process.env.FUSION_LOCK_ROLE + "\\n");
  Atomics.wait(wait, 0, 0, 300);
  fs.appendFileSync(process.env.FUSION_LOCK_EVENTS, "exit-" + process.env.FUSION_LOCK_ROLE + "\\n");
}, { owner: process.env.FUSION_LOCK_ROLE });
`);
  const runWorker = (role) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", pathToFileURL(hook).href, worker], {
      env: {
        ...process.env,
        FUSION_PAIRS_FILE: file,
        FUSION_LOCK_ROLE: role,
        FUSION_LOCK_DIR: dir,
        FUSION_LOCK_EVENTS: eventsFile,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (status) => resolve({ role, status, stderr }));
  });
  const results = await Promise.all([runWorker("A"), runWorker("B")]);
  assert.deepEqual(results.map((result) => result.status), [0, 0], results.map((result) => result.stderr).join("\n"));
  const events = fs.readFileSync(eventsFile, "utf8").trim().split(/\r?\n/);
  let active = null;
  for (const event of events) {
    if (event.startsWith("enter-")) {
      assert.equal(active, null, `overlapping critical sections: ${events.join(", ")}`);
      active = event.slice(6);
    } else {
      assert.equal(event, `exit-${active}`);
      active = null;
    }
  }
  assert.equal(active, null);
  assert.equal(events.length, 4);
  assert.equal(fs.existsSync(lock), false);
  assert.equal(fs.existsSync(recovery), false);
});

test("pairs lock: an orphaned .recovery sentinel is self-recovered, not a permanent wedge", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "pairs.json");
  const lock = pairsLockFile(file);
  const recovery = `${lock}.recovery`;
  const eventsFile = path.join(dir, "events.log");
  const hook = path.join(dir, "coordinate-stale-waiters.mjs");
  const worker = path.join(dir, "lock-worker.mjs");
  const old = new Date(Date.now() - 60_000);
  fs.writeFileSync(lock, JSON.stringify({ token: "stale", pid: 999999, createdAt: Date.now() - 60_000 }));
  fs.utimesSync(lock, old, old);
  // A holder that crashed between creating and releasing the sentinel left
  // this orphan behind; without orphan recovery both waiters below would
  // spin to PAIRS_LOCK_BUSY against it forever.
  fs.writeFileSync(recovery, JSON.stringify({ token: "dead-owner:recovery", pid: 999999, createdAt: Date.now() - 60_000 }));
  fs.utimesSync(recovery, old, old);
  fs.writeFileSync(hook, `
import fs from "node:fs";
import path from "node:path";
const lock = path.resolve(process.env.FUSION_PAIRS_FILE) + ".lock";
const role = process.env.FUSION_LOCK_ROLE;
const wait = new Int32Array(new SharedArrayBuffer(4));
const originalStat = fs.statSync;
let signaled = false;
function until(check) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("coordination timeout");
    Atomics.wait(wait, 0, 0, 5);
  }
}
fs.statSync = function(file, ...args) {
  const value = originalStat.call(this, file, ...args);
  if (!signaled && typeof file === "string" && path.resolve(file) === lock) {
    signaled = true;
    fs.writeFileSync(process.env.FUSION_LOCK_DIR + "/stat-" + role, "seen");
    until(() => fs.existsSync(process.env.FUSION_LOCK_DIR + "/stat-A") && fs.existsSync(process.env.FUSION_LOCK_DIR + "/stat-B"));
  }
  return value;
};
`);
  fs.writeFileSync(worker, `
import fs from "node:fs";
import { withPairsLock } from ${JSON.stringify(pathToFileURL(path.join(PLUGIN_DIR, "pairs.mjs")).href)};
const wait = new Int32Array(new SharedArrayBuffer(4));
withPairsLock(process.env.FUSION_PAIRS_FILE, () => {
  fs.appendFileSync(process.env.FUSION_LOCK_EVENTS, "enter-" + process.env.FUSION_LOCK_ROLE + "\\n");
  Atomics.wait(wait, 0, 0, 300);
  fs.appendFileSync(process.env.FUSION_LOCK_EVENTS, "exit-" + process.env.FUSION_LOCK_ROLE + "\\n");
}, { owner: process.env.FUSION_LOCK_ROLE });
`);
  const runWorker = (role) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", pathToFileURL(hook).href, worker], {
      env: {
        ...process.env,
        FUSION_PAIRS_FILE: file,
        FUSION_LOCK_ROLE: role,
        FUSION_LOCK_DIR: dir,
        FUSION_LOCK_EVENTS: eventsFile,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (status) => resolve({ role, status, stderr }));
  });
  const results = await Promise.all([runWorker("A"), runWorker("B")]);
  assert.deepEqual(results.map((result) => result.status), [0, 0], results.map((result) => result.stderr).join("\n"));
  const events = fs.readFileSync(eventsFile, "utf8").trim().split(/\r?\n/);
  let active = null;
  for (const event of events) {
    if (event.startsWith("enter-")) {
      assert.equal(active, null, `overlapping critical sections: ${events.join(", ")}`);
      active = event.slice(6);
    } else {
      assert.equal(event, `exit-${active}`);
      active = null;
    }
  }
  assert.equal(active, null);
  assert.equal(events.length, 4);
  assert.equal(fs.existsSync(lock), false);
  assert.equal(fs.existsSync(recovery), false);
});

test("pairs lock: a fresh foreign .recovery sentinel is respected, not deleted", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "pairs.json");
  const lock = pairsLockFile(file);
  const recovery = `${lock}.recovery`;
  const old = new Date(Date.now() - 60_000);
  fs.writeFileSync(lock, JSON.stringify({ token: "stale", pid: 999999, createdAt: Date.now() - 60_000 }));
  fs.utimesSync(lock, old, old);
  const sentinel = JSON.stringify({ token: "live-recoverer:recovery", pid: 999999, createdAt: Date.now() });
  fs.writeFileSync(recovery, sentinel);
  assert.throws(
    () => withPairsLock(file, () => {}, { owner: "waiter", timeoutMs: 60, retryMs: 5 }),
    (err) => err.code === "PAIRS_LOCK_BUSY",
  );
  assert.equal(fs.readFileSync(recovery, "utf8"), sentinel);
  assert.equal(fs.existsSync(lock), true);
});

test("atomic pair write replaces an existing file and leaves no temp file", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "pairs.json");
  const doc = { schemaVersion: HOT_SCHEMA_VERSION, hot: true, pairs: [{ id: "auto", lead: LEAD, worker: WORKER }] };
  writePairsDocumentAtomic(file, doc);
  const first = readPairsRevision(file);
  doc.pairs[0].worker = "glm/glm-5.3";
  const written = writePairsDocumentAtomic(file, doc);
  assert.equal(written.revision, readPairsRevision(file));
  assert.notEqual(written.revision, first);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), doc);
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes(".tmp-")), []);
});
