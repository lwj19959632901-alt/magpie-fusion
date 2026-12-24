// Panel/engine parity gate. panel.js is a classic script (the host serves it
// as a static file and the tests run it through node:vm), so it cannot import
// pairs.mjs — instead it mirrors the engine's admission rules and this file
// pins the two copies against each other on boundary inputs. "The two views
// can never fork" stops being a comment and becomes a runnable assertion.
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";

import {
  PAIR_ID_PATTERN,
  WORKFLOW_OPTION_SPECS,
  isRoutableModelId,
  isSwarmSelfRef,
  pairComboId,
  pairShortName,
  providerSegment,
  sanitizePairs,
  servedPairs,
  strictSwarmFilter,
  validatePair,
} from "../pairs.mjs";
import { normalizeSwarmOptions } from "../../swarm.mjs";
import { PANEL_JS, liftVarLiteral } from "./fake-dom.mjs";

/** Lift one top-level `function name(...) { ... }` out of the panel source by
 *  brace matching. These pure helpers contain no braces inside string or
 *  regex literals, so a plain counter is exact for them. */
function liftFunction(name) {
  const start = PANEL_JS.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `panel.js declares function ${name}`);
  let depth = 0;
  for (let i = PANEL_JS.indexOf("{", start); i < PANEL_JS.length; i += 1) {
    if (PANEL_JS[i] === "{") depth += 1;
    else if (PANEL_JS[i] === "}") {
      depth -= 1;
      if (depth === 0) return PANEL_JS.slice(start, i + 1);
    }
  }
  assert.fail(`function ${name} never closes`);
}

/** The panel's pure admission functions, lifted out of its IIFE by source
 *  text — the gate reads what the host actually serves. */
function panelRules() {
  const names = ["short", "prov", "slug", "comboOf", "derivedId", "selfRef", "validId", "admits", "keptRows", "servedIds", "sameValue"];
  const src = names.map(liftFunction).join("\n\n");
  const pattern = /var ID_PATTERN = ([^;]+);/.exec(PANEL_JS);
  assert.ok(pattern, "panel.js declares ID_PATTERN");
  const lifted = `(function () {
"use strict";
var ID_PATTERN = ${pattern[1]};
${src}
return { ${names.map((name) => `${name}: ${name}`).join(", ")}, idPattern: ID_PATTERN };
})()`;
  return vm.runInNewContext(lifted, {}, { filename: "panel.js (lifted)" });
}
const PANEL = panelRules();

// ---- the derived call id --------------------------------------------------

const ID_CASES = [
  ["dumate/kimi-k31", "workbuddy/hy4flash"],
  ["dumate/kimi-k31", "dumate/kimi-k31"], // same model on both roles: one short name
  ["glm/glm-5.3", "glm/glm-5.3"],
  ["group/opus-anywhere", "auto/opus-anywhere"], // routing-group refs
  ["Opus anywhere", "opus anywhere"], // bare group names, spaces collapse
  ["dumate/kimi-k31", ""], // an empty worker follows the lead
  ["", "workbuddy/hy4flash"], // no lead: no id at all
  ["a/b c/d", "e/f g"], // inner spaces collapse to one dash
  ["dumate/Kimi-K31", "dumate/kimi-k31"], // the slug is case-sensitive
  ["dumate/kimi--k31", "dumate/kimi-k31"],
  ["dumate/+k31+", "dumate/k31+"],
  ["  dumate/kimi-k31  ", "  workbuddy/hy4flash  "], // trimmed first
  ["x/😀", "y/ok"], // non-ASCII collapses
  ["swarm/auto", "swarm/auto"], // refused as a self-ref, but the id rule still applies
  ["dumate/a.b_c+d", "dumate/e"],
];

test("parity: the panel's comboOf / derivedId === pairs.mjs pairComboId on boundary inputs", () => {
  for (const [lead, worker] of ID_CASES) {
    const engine = pairComboId(lead, worker);
    assert.equal(PANEL.comboOf(lead, worker), engine, `comboOf(${JSON.stringify(lead)}, ${JSON.stringify(worker)})`);
    assert.equal(PANEL.derivedId({ lead, worker }), engine, `derivedId({lead, worker})`);
  }
});

test("parity: a non-ASCII short name derives no call id on both sides", () => {
  assert.equal(pairComboId("模型/中文", "模型/中文"), "");
  assert.equal(PANEL.comboOf("模型/中文", "模型/中文"), "");
  assert.equal(PANEL.derivedId({ lead: "模型/中文", worker: "模型/中文" }), "");
});

test("parity: the panel's id pattern is the engine's PAIR_ID_PATTERN (1-64 of [A-Za-z0-9._+-])", () => {
  assert.equal(String(PANEL.idPattern), String(PAIR_ID_PATTERN), "the two patterns are the same regex");
  for (const id of ["k3", "k3+hy4", "a".repeat(64), "a".repeat(65), "kimi k31", "", "k3+hy4+", "a.b_c+d-e"]) {
    assert.equal(PANEL.idPattern.test(id), PAIR_ID_PATTERN.test(id), JSON.stringify(id));
  }
});

test("parity: a too-long derived id is refused by the engine, so the panel must refuse it too", () => {
  const lead = "provider/" + "a".repeat(40);
  const worker = "provider/" + "b".repeat(40);
  const id = pairComboId(lead, worker);
  assert.ok(id.length > 64, `the fixture id is ${id.length} chars`);
  assert.equal(PANEL.comboOf(lead, worker), id);
  assert.equal(PAIR_ID_PATTERN.test(id), false);
  assert.equal(PANEL.idPattern.test(id), false);
  const verdict = validatePair({ lead, worker });
  assert.ok(verdict.error, "validatePair refuses the row");
  assert.equal(sanitizePairs([{ lead, worker }]).length, 0, "sanitizePairs drops it");
});

// ---- self-loop refusal ----------------------------------------------------

const SELF_CASES = [
  "swarm/auto",
  "swarm/x",
  "SWARM/Auto",
  "swarm",
  " swarm ",
  "swarm:high",
  "swarm:high[1m]",
  "swarm[1m]",
  "swarm:off",
  "weave/fusion",
  "weave",
  "weave:low[1m]",
  "fusion/x",
  "fusion",
  "fusion:max",
  "swarm/",
  "/swarm",
  "swarm//x",
  "dumate/swarm",
  "swarmx",
  "myswarm",
  "opus-anywhere",
  "dumate/kimi-k31",
  "",
  "   ",
  "Swarm:Medium[1m]",
  "swarm[1M]",
  "swarm:high[1M]",
  "SWARM[1M]",
  "swarm:HIGH",
  "SWARM:HIGH[1m]",
];

test("parity: the panel's selfRef === pairs.mjs isSwarmSelfRef on every case", () => {
  for (const ref of SELF_CASES) {
    assert.equal(PANEL.selfRef(ref), isSwarmSelfRef(ref), JSON.stringify(ref));
  }
});

test("parity: the panel's validId === pairs.mjs isRoutableModelId on every case, and refuses non-strings", () => {
  for (const ref of [...SELF_CASES, "dumate/", "/x", "a/b/c", "dumate/ kimi ", " dumate/kimi"]) {
    assert.equal(PANEL.validId(ref), isRoutableModelId(ref), JSON.stringify(ref));
  }
  for (const value of [42, 0, true, null, undefined, {}, [], ["a/b"]]) {
    assert.equal(PANEL.validId(value), isRoutableModelId(value), JSON.stringify(value));
    assert.equal(PANEL.validId(value), false, `${JSON.stringify(value)} is not a string`);
    assert.equal(PANEL.selfRef(value), isSwarmSelfRef(value), `selfRef(${JSON.stringify(value)})`);
  }
});

test("parity: short / prov / slug match pairShortName / providerSegment / comboSlugPart", () => {
  const cases = [
    "dumate/kimi-k31",
    "dumate/kimi-k31/extra",
    "  dumate/kimi-k31  ",
    "bare",
    "Opus anywhere",
    "a/b c/d",
    "  x/y  ",
    "dumate/",
    "/x",
    "",
    "   ",
    "x/😀",
    "+a+",
    "a--b",
  ];
  for (const ref of cases) {
    assert.equal(PANEL.short(ref), pairShortName(ref), `short(${JSON.stringify(ref)})`);
    assert.equal(PANEL.prov(ref), providerSegment(ref), `prov(${JSON.stringify(ref)})`);
    assert.equal(PANEL.slug(pairShortName(ref)), pairComboId(ref, ""), `slug(${JSON.stringify(ref)})`);
  }
});

test("parity: sameValue compares nested objects order-independently (arrays keep order)", () => {
  assert.equal(PANEL.sameValue({ a: 1, b: { c: 2, d: [3, 4] } }, { b: { d: [3, 4], c: 2 }, a: 1 }), true);
  assert.equal(PANEL.sameValue({ a: 1, b: { c: 2 } }, { a: 1, b: { c: 3 } }), false);
  assert.equal(PANEL.sameValue([1, 2], [2, 1]), false);
  assert.equal(PANEL.sameValue({ a: undefined }, { b: undefined }), false);
  assert.equal(PANEL.sameValue(null, {}), false);
});

// ---- the admission rule, end to end ---------------------------------------

test("parity: a row the engine refuses (self-loop) is refused by the panel's own rule too", () => {
  for (const lead of ["swarm/auto", "weave", "fusion:high[1m]"]) {
    const worker = "workbuddy/hy4flash";
    const engine = validatePair({ lead, worker });
    assert.ok(engine.error, `${lead}: the engine refuses`);
    assert.equal(PANEL.validId(lead) && !PANEL.selfRef(lead), false, `${lead}: the panel's own gate refuses as well`);
  }
});

test("parity: derived-id collisions fold exactly the way sanitizePairs deduplicates (first wins)", () => {
  const rows = [
    { lead: "dumate/kimi-k31", worker: "dumate/kimi-k31" },
    { lead: "other/kimi-k31", worker: "other/kimi-k31" }, // same short name, other provider
    { lead: "dumate/kimi-k31", worker: "workbuddy/hy4flash" },
  ];
  const served = strictSwarmFilter(sanitizePairs(rows));
  assert.deepEqual(
    served.map((pair) => pair.id),
    ["kimi-k31", "kimi-k31+hy4flash"],
    "the engine keeps the first of the two colliding rows",
  );
  const ids = rows.map((row) => PANEL.derivedId(row));
  assert.deepEqual(ids, ["kimi-k31", "kimi-k31", "kimi-k31+hy4flash"], "the panel derives the same ids");
  assert.equal(new Set(ids).size, 2, "the panel sees the same collision the engine dedupes");
});

test("parity: the workflow default (absent / blank) means swarm on both sides", () => {
  for (const row of [{ lead: "a/b", worker: "a/b" }, { lead: "a/b", worker: "a/b", workflow: "" }, { lead: "a/b", worker: "a/b", workflow: "swarm" }]) {
    assert.equal(strictSwarmFilter(sanitizePairs([row])).length, 1, JSON.stringify(row));
  }
  assert.equal(strictSwarmFilter(sanitizePairs([{ lead: "a/b", worker: "a/b", workflow: "advisor" }])).length, 0);
});

// ---- per-row admission: what occupies a derived call id -------------------

const ADMISSION_CASES = [
  { lead: "dumate/kimi-k31", worker: "workbuddy/hy4flash" }, // the plain case
  { lead: "dumate/kimi-k31", worker: "dumate/kimi-k31" }, // same model twice
  { lead: "dumate/kimi-k31" }, // no worker: the engine refuses
  { lead: "", worker: "workbuddy/hy4flash" },
  { lead: "dumate/", worker: "workbuddy/hy4flash" },
  { lead: "swarm/auto", worker: "workbuddy/hy4flash" }, // self-loop
  { lead: "weave", worker: "workbuddy/hy4flash" },
  { lead: "fusion:high[1m]", worker: "workbuddy/hy4flash" },
  { lead: "provider/" + "a".repeat(70), worker: "workbuddy/hy4flash" }, // id too long
  { lead: "a/b", worker: "a/b", workflow: "advisor" }, // another workflow
  { lead: "a/b", worker: "a/b", workflow: 42 }, // non-string workflow
  { lead: "a/b", worker: "a/b", workflow: null }, // null defaults to swarm
  { lead: "a/b", worker: "a/b", workflow: "" }, // blank defaults to swarm
  { lead: "a/b", worker: "a/b", workflow: "swarm" },
  { lead: "a/b", worker: "a/b", workflowOptions: { maxWorkers: 4, verifierMode: "off" } },
  { lead: "a/b", worker: "a/b", workflowOptions: { verifierModel: "swarm/auto" } }, // verifier self-loop
  { lead: "a/b", worker: "a/b", workflowOptions: { verifierModel: "dumate/kimi-k31" } },
  { lead: "a/b", worker: "a/b", workflowOptions: { verifierModel: 42 } }, // not a string
  { lead: "a/b", worker: "a/b", workflowOptions: { verifierModel: "   " } }, // blank verifier follows the worker
  { lead: "a/b", worker: "a/b", workflowOptions: null }, // null workflowOptions
  { lead: "a/b", worker: "a/b", workflowOptions: "nope" }, // not an object
  { lead: "a/b", worker: "a/b", workflowOptions: [] }, // an array
  { lead: "a/b", worker: "a/b", enabled: "false" }, // not a boolean
  { lead: "a/b", worker: "a/b", enabled: true }, // enabled:true is the default shape
  { lead: "a/b", worker: "a/b", enabled: false },
  { lead: 42, worker: "a/b" }, // non-string lead
  { lead: "a/b", worker: 42 }, // non-string worker
  { lead: "a/b", worker: "a/b", id: "legacy", clientLabel: "acme", leadFallbacks: ["x/y"] }, // ignored fields
  null,
  "not-an-object",
  ["a"],
];

test("parity: the panel's admits() === the engine's per-row admission (validatePair + strictSwarmFilter)", () => {
  for (const row of ADMISSION_CASES) {
    const engine = strictSwarmFilter(sanitizePairs([row])).length === 1;
    assert.equal(PANEL.admits(row), engine, JSON.stringify(row));
  }
});

test("parity: only an admitted row occupies its derived id (the collision rule is the engine's)", () => {
  // The self-loop worker would derive the SAME id as the plain combo, but the
  // engine drops it, so it must not block the plain combo in the panel.
  const skipped = { lead: "dumate/kimi-k31", worker: "swarm/kimi-k31" };
  const plain = { lead: "dumate/kimi-k31", worker: "dumate/kimi-k31" };
  const served = strictSwarmFilter(sanitizePairs([skipped, plain]));
  assert.equal(served.length, 1, "the engine serves only the admitted row");
  assert.equal(served[0].id, "kimi-k31");
  assert.equal(PANEL.admits(skipped), false, "the panel's collision scan ignores the skipped row");
  assert.equal(PANEL.derivedId(skipped), PANEL.derivedId(plain), "…even though both derive the same id");
});

// ---- keptRows / servedIds: the engine's kept and served sets ----------------

const KEPT_CASES = [
  [{ lead: "a/b", worker: "a/b" }],
  [{ lead: "a/b", worker: "a/b" }, { lead: "a/b", worker: "a/b" }], // two enabled duplicates: first wins
  [{ lead: "a/b", worker: "a/b", enabled: false }, { lead: "a/b", worker: "a/b" }], // a disabled first row still occupies the id
  [{ lead: "a/b", worker: "a/b" }, { lead: "a/b", worker: "a/b", enabled: false }],
  [{ lead: "a/b", worker: "a/b", enabled: false }, { lead: "a/b", worker: "a/b", enabled: false }],
  [{ lead: "", worker: "" }, { lead: "a/b", worker: "a/b" }], // bad row + same-id good row
  [{ lead: "a/b", worker: "swarm/a" }, { lead: "a/b", worker: "a/b" }], // a skipped row does not occupy the id
  [{ lead: "a/b", worker: "a/b", workflow: 42 }, { lead: "a/b", worker: "a/b" }], // non-string workflow
  [{ lead: "a/b", worker: "a/b", workflowOptions: [] }, { lead: "a/b", worker: "a/b" }], // non-object options
  [{ lead: "a/b", worker: "a/b", workflowOptions: { verifierModel: "swarm/auto" } }, { lead: "a/b", worker: "a/b" }], // self-loop verifier
  [{ lead: "a/b", worker: "a/b", enabled: "false" }, { lead: "a/b", worker: "a/b" }], // non-boolean enabled
  [null, { lead: "a/b", worker: "a/b" }],
  ["not-an-object", { lead: "a/b", worker: "a/b" }],
  [["a"], { lead: "a/b", worker: "a/b" }],
  [{ lead: " a/b ", worker: " a/b " }, { lead: "a/b", worker: "a/b" }], // whitespace duplicate
  [{ lead: "glm/glm-5.3", worker: "glm/glm-5.3" }, { lead: "dumate/kimi-k31", worker: "workbuddy/hy4flash" }],
];

test("parity: the panel's keptRows / servedIds === sanitizePairs + strictSwarmFilter + servedPairs", () => {
  for (const rows of KEPT_CASES) {
    const engineKept = strictSwarmFilter(sanitizePairs(rows));
    const engineServed = servedPairs(engineKept);
    const kept = [...PANEL.keptRows(rows)].map((k) => k.id);
    assert.deepEqual(kept, engineKept.map((pair) => pair.id), `kept ids ${JSON.stringify(rows)}`);
    const served = [...Object.keys(PANEL.servedIds(rows))].sort();
    assert.deepEqual(served, engineServed.map((pair) => pair.id).sort(), `served ids ${JSON.stringify(rows)}`);
  }
});

// ---- option specs: the panel's MODES rows vs WORKFLOW_OPTION_SPECS ---------

test("parity: the OPT.swarm editable keys' MODES option rows mirror WORKFLOW_OPTION_SPECS.swarm (kind/min/max, int default, enum values)", () => {
  const modes = liftVarLiteral("MODES");
  const opt = liftVarLiteral("OPT");
  const swarmMode = (Array.isArray(modes) ? modes : []).find((mode) => mode && mode.id === "swarm");
  assert.ok(swarmMode, "panel MODES has a swarm mode");
  const editableKeys = Object.values(opt?.swarm ?? {}).sort();
  assert.deepEqual(editableKeys, ["maxWorkers", "verifierModel"], "OPT.swarm points at the editable keys");
  const rowsByKey = new Map((swarmMode.options ?? []).map((row) => [row.key, row]));
  const engineDefaults = normalizeSwarmOptions({});
  for (const key of editableKeys) {
    const row = rowsByKey.get(key);
    assert.ok(row, `panel MODES.swarm has an option row for ${key}`);
    const spec = WORKFLOW_OPTION_SPECS.swarm[key];
    assert.ok(spec, `WORKFLOW_OPTION_SPECS.swarm has a spec for ${key}`);
    assert.equal(row.kind, spec.kind, `${key}: kind`);
    assert.equal(row.min, spec.min, `${key}: min`);
    assert.equal(row.max, spec.max, `${key}: max`);
    // kind-limited on purpose: model rows carry no default (the panel writes
    // "" while the engine falls back to ""), and only int rows pin a numeric
    // default against the engine fallback.
    if (row.kind === "int") assert.equal(row.default, engineDefaults[key], `${key}: default 与引擎 fallback`);
    // Panel enum rows carry values as {value, label} entries (listSpec
    // consumes e.value/e.label); the engine spec lists plain strings.
    if (row.kind === "enum") {
      assert.deepEqual((row.values ?? []).map((entry) => entry.value), [...spec.values], `${key}: enum 值域`);
    }
  }
});

test("parity: paintValue refuses an unregistered option key with an actionable error, not a bare TypeError", () => {
  // Lift the real paintValue with minimal stubs; the throw fires before any
  // DOM touch, so editable/dirtyCell/capOf never need real behavior.
  const lifted = `(function () {
"use strict";
var draft = { swarm: { options: {} } };
var MODE = { swarm: { name: "Swarm", roles: { lead: "协调者", worker: "工人" }, options: [] } };
function editable() { return false; }
function dirtyCell() { return false; }
function capOf() { return "cap"; }
${liftFunction("paintValue")}
return paintValue;
})()`;
  const paintValue = vm.runInNewContext(lifted, {}, { filename: "panel.js (lifted paintValue)" });
  assert.throws(
    () => paintValue({}, "swarm", "a", "futureKey", []),
    (err) => {
      assert.equal(err instanceof TypeError, false, "must not be the old bare TypeError");
      assert.match(err.message, /paintValue 未登记选项键 futureKey：见 panel\.js 触点清单新增选项行一节/);
      return true;
    },
  );
});
