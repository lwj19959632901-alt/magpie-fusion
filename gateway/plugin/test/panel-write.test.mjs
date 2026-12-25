// The write path (0.30): a fresh snapshot before every apply, rows located by
// the id derived from their SAVED models, concurrent edits refused instead of
// silently overwritten, engine-known workflowOptions carried through whole,
// the admission rules enforced before the write, and the 429 wording narrowed
// to what the host actually says. Drives panel.js against the fake DOM.
import test from "node:test";
import assert from "node:assert/strict";

import { sanitizePairs, strictSwarmFilter, validatePair } from "../pairs.mjs";
import {
  CATALOG,
  LEAD,
  WORKER,
  applyButtonOf,
  applyTo,
  armCell,
  cancelClearButtonOf,
  cellOf,
  choose,
  click,
  confirmClearButtonOf,
  confirmFollowButtonOf,
  deferred,
  fireKey,
  headOf,
  liftVarLiteral,
  noteTextOf,
  plainClone,
  receiptRowOf,
  roamOf,
  runPanel,
  settle,
  walk,
} from "./fake-dom.mjs";

const comboChips = (env) =>
  walk(env.nodes.get("combos"), (n) => n.getAttribute && n.getAttribute("data-act") === "pick-combo");

const swarmOnly = () => ({ pairs: [{ lead: LEAD, worker: WORKER }] });

/** A host whose options can change between the panel's read and its write. */
function harness(initial) {
  let store = JSON.parse(JSON.stringify(initial));
  const env = runPanel({
    models: CATALOG,
    optionsGet: () => JSON.parse(JSON.stringify(store)),
    optionsSet: (next) => {
      store = JSON.parse(JSON.stringify(next));
    },
  });
  return { env, store: () => store };
}
const typerOf = (env, k) => walk(cellOf(env, "swarm", k), (n) => n.classList && n.classList.contains("typer"))[0] ?? null;
const headOfText = (env) => {
  const th = walk(env.body, (n) => n.tagName === "TH" && n.getAttribute("data-mode") === "swarm" && n.getAttribute("data-k") === "hd")[0];
  return th ? th.textContent : "";
};

// ---- a fresh snapshot, never the load-time rows ----------------------------

test("apply re-reads options first: a combo the host added meanwhile survives the write", async () => {
  const { env, store } = harness(swarmOnly());
  await settle();
  store().pairs.push({ lead: "glm/glm-5.3", worker: "glm/glm-5.3" }); // added behind the panel's back

  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  applyTo(env, "swarm");
  await settle();

  assert.equal(env.calls.set.length, 1);
  const payload = plainClone(env.calls.set[0]);
  assert.equal(payload.pairs.length, 2, "the host's new combo rides along");
  assert.deepEqual(payload.pairs[1], { lead: "glm/glm-5.3", worker: "glm/glm-5.3" }, "untouched, byte for byte");
  assert.equal(payload.pairs[0].worker, "glm/glm-5.3");
});

test("apply passes every non-edited row through untouched (other swarm rows and foreign rows alike)", async () => {
  const other = { id: "legacy", lead: "glm/glm-5.3", worker: "glm/glm-5.3", clientLabel: "acme", workflowOptions: { maxWorkers: 4 } };
  const foreign = { id: "auto", workflow: "advisor", lead: "x/y", worker: "x/y" };
  const { env } = harness({ keep: 1, pairs: [{ lead: LEAD, worker: WORKER }, other, foreign] });
  await settle();
  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  applyTo(env, "swarm");
  await settle();

  const payload = plainClone(env.calls.set[0]);
  assert.equal(payload.keep, 1, "non-pairs keys ride back verbatim");
  assert.deepEqual(payload.pairs[1], other, "another swarm row is passed through as it was");
  assert.deepEqual(payload.pairs[2], foreign, "a row the panel does not own is passed through as it was");
});

// ---- conflicts: refuse, never clobber -------------------------------------

test("a combo changed elsewhere is refused: nothing is written and the banner offers 重新读取（放弃我的改动）", async () => {
  const { env, store } = harness(swarmOnly());
  await settle();
  store().pairs[0].worker = "glm/glm-5.3"; // the host (or another window) edited the same combo

  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  applyTo(env, "swarm");
  await settle();

  assert.equal(env.calls.set.length, 0, "nothing was written");
  assert.equal(env.nodes.get("status").textContent, "", "the conflict lives in the banner alone");
  assert.equal(cellOf(env, "swarm", "worker").classList.contains("dirty"), true, "the draft is kept");
  assert.ok(applyButtonOf(env, "swarm"), "the column can still be applied after a reload");

  const banner = env.nodes.get("banner");
  assert.equal(banner.hidden, false);
  assert.match(banner.textContent, /这个组合刚在别处被改过/);
  assert.match(banner.textContent, /没有保存，也没有覆盖任何内容/);
  assert.match(banner.textContent, /重新读取（放弃我的改动）/);
  const reload = walk(banner, (n) => n.getAttribute && n.getAttribute("data-act") === "reload")[0];
  assert.ok(reload, "the banner carries the reload action");
  assert.equal(reload.textContent, "重新读取（放弃我的改动）");
  click(reload);
  await settle();
  assert.equal(env.nodes.get("banner").hidden, true, "the conflict clears after the reload");
  assert.match(cellOf(env, "swarm", "worker").textContent, /glm-5\.3/, "the editor now shows the host's row");
});

test("a combo deleted elsewhere is refused the same way", async () => {
  const { env, store } = harness(swarmOnly());
  await settle();
  store().pairs = [];

  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  applyTo(env, "swarm");
  await settle();

  assert.equal(env.calls.set.length, 0);
  assert.equal(env.nodes.get("status").textContent, "", "the conflict lives in the banner alone");
  assert.match(env.nodes.get("banner").textContent, /这个组合刚在别处被改过/);
  assert.match(env.nodes.get("banner").textContent, /重新读取（放弃我的改动）/);
});

test("a change to ANOTHER combo is not a conflict: the edit is applied and the other row rides along", async () => {
  const { env, store } = harness({ pairs: [{ lead: LEAD, worker: WORKER }, { lead: "glm/glm-5.3", worker: "glm/glm-5.3" }] });
  await settle();
  store().pairs[1].worker = "workbuddy/hy4flash";

  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  applyTo(env, "swarm");
  await settle();

  assert.equal(env.calls.set.length, 1);
  const payload = plainClone(env.calls.set[0]);
  assert.deepEqual(payload.pairs[1], { lead: "glm/glm-5.3", worker: "workbuddy/hy4flash" }, "the host's other edit is kept");
  assert.equal(payload.pairs[0].worker, "glm/glm-5.3");
});

// ---- workflowOptions: the whole engine-known bag --------------------------

test("apply carries every engine-known workflowOptions key through untouched", async () => {
  const bag = {
    maxWorkers: 2,
    verifierMode: "off",
    maxWorkerSteps: 12,
    maxReverify: 2,
    maxReworkRounds: 3,
    maxCoordinatorSteps: 40,
  };
  const { env } = harness({ pairs: [{ lead: LEAD, worker: WORKER, workflow: "swarm", workflowOptions: bag }] });
  await settle();
  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  applyTo(env, "swarm");
  await settle();

  const payload = plainClone(env.calls.set[0]);
  assert.deepEqual(payload.pairs[0].workflowOptions, bag, "only the edited cell moved; the rest of the bag survives");
});

test("editing 并发工人 updates maxWorkers and still keeps the rest of the bag", async () => {
  const bag = { maxWorkers: 2, verifierMode: "auto", maxReverify: 1, maxCoordinatorSteps: 55 };
  const { env } = harness({ pairs: [{ lead: LEAD, worker: WORKER, workflowOptions: bag }] });
  await settle();
  armCell(env, "swarm", "b");
  choose(env, "4");
  applyTo(env, "swarm");
  await settle();

  const payload = plainClone(env.calls.set[0]);
  assert.deepEqual(payload.pairs[0].workflowOptions, { ...bag, maxWorkers: 4 });
});

test("every editable workflowOption slot round-trips: the choice rewrites its own key and the rest of the bag survives", async () => {
  // Driven by the panel's own OPT/MODES literals (pinned against
  // WORKFLOW_OPTION_SPECS by the parity gate): a newly editable key nobody
  // wired into the write path turns this red instead of silently dropping
  // the user's edit.
  const opt = liftVarLiteral("OPT");
  const modes = liftVarLiteral("MODES");
  const swarmMode = (Array.isArray(modes) ? modes : []).find((mode) => mode && mode.id === "swarm");
  assert.ok(swarmMode, "panel MODES has a swarm mode");
  const rowsByKey = new Map((swarmMode.options ?? []).map((row) => [row.key, row]));
  const slots = Object.entries(opt?.swarm ?? {});
  assert.ok(slots.length > 0, "OPT.swarm declares at least one editable slot");
  for (const [slot, key] of slots) {
    const row = rowsByKey.get(key);
    assert.ok(row, `panel MODES.swarm has an option row for ${key} (slot ${slot})`);
    // verifierMode rides along untouched: an engine-known key no slot edits.
    const bag = { maxWorkers: 2, verifierMode: "auto" };
    let value;
    let stored;
    if (row.kind === "int") {
      // The roam lists every integer min..max as a string, so the top of the
      // range is always a legal pick; commit stores it back as a number.
      value = String(row.max);
      stored = row.max;
    } else if (row.kind === "model") {
      // commit normalizes verifierModel === effWorker to "" (follow), so the
      // pick must differ from the saved worker; skipping the lead too keeps
      // the expectation free of follow semantics.
      value = CATALOG.map((model) => model.id).find((id) => id !== WORKER && id !== LEAD);
      assert.ok(value, "the catalog holds a model that is neither the lead nor the worker");
      stored = value;
    } else {
      assert.fail(`unknown editable option kind "${row.kind}" for ${key}: teach this round-trip how to pick a value`);
    }
    const { env } = harness({ pairs: [{ lead: LEAD, worker: WORKER, workflowOptions: bag }] });
    await settle();
    armCell(env, "swarm", slot);
    choose(env, value);
    applyTo(env, "swarm");
    await settle();

    assert.equal(env.calls.set.length, 1, `${key}: the apply wrote once`);
    const payload = plainClone(env.calls.set[0]);
    assert.deepEqual(payload.pairs[0].workflowOptions, { ...bag, [key]: stored }, `${key} (slot ${slot}) round-trips; the rest of the bag survives`);
  }
});

// ---- admission: the engine's refusals happen before the write -------------

test("a derived id that collides with another combo blocks the apply (must remark + disabled 保存, no write)", async () => {
  const { env } = harness({
    pairs: [
      { lead: LEAD, worker: WORKER },
      { lead: "other/kimi-k31", worker: "other/kimi-k31" }, // same short name, another provider
    ],
  });
  await settle();
  armCell(env, "swarm", "worker");
  choose(env, LEAD); // worker follows the lead -> the id folds to kimi-k31, the other combo's id

  const apply = applyButtonOf(env, "swarm");
  assert.ok(apply, "保存 exists");
  assert.equal(apply.disabled, true, "the apply is disabled");
  assert.match(apply.title, /只有排在前面的生效/);
  assert.match(noteTextOf(env, "swarm"), /调用 id 重名/);
  assert.match(noteTextOf(env, "swarm"), /只有排在前面的生效/);
  assert.match(noteTextOf(env, "swarm"), /保存后另一个会悄悄失效/);
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 0, "nothing was written");
});

test("a row the engine would skip does not block the id it happens to derive", async () => {
  // The stored row's worker is a self-loop: the engine drops it, so its
  // derived id is free and the panel must not refuse a new combo for it.
  const { env } = harness({ pairs: [{ lead: LEAD, worker: "swarm/kimi-k31" }, { lead: "glm/glm-5.3", worker: "glm/glm-5.3" }] });
  await settle();
  click(walk(env.nodes.get("combos"), (n) => n.getAttribute && n.getAttribute("data-act") === "add-combo")[0]);
  await settle();
  armCell(env, "swarm", "lead");
  choose(env, LEAD);
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 1, "the save went through");
  const payload = plainClone(env.calls.set[0]);
  assert.equal(payload.pairs.length, 3, "the skipped row rides along untouched");
  assert.deepEqual(payload.pairs[0], { lead: LEAD, worker: "swarm/kimi-k31" });
});

test("a stored row with no derivable id (the engine already drops it) is repaired in place, never duplicated", async () => {
  const { env } = harness({ pairs: [{ lead: "", worker: "" }] });
  await settle();
  assert.equal(env.nodes.get("hint").hidden, true, "the broken row is shown as a combo, not as an empty panel");
  const stBefore = cellOf(env, "swarm", "st").textContent;
  assert.doesNotMatch(stBefore, /启用/, "the broken stored row is not shown as online");
  assert.match(stBefore, /这个组合有问题/);
  armCell(env, "swarm", "lead");
  choose(env, LEAD);
  assert.equal(applyButtonOf(env, "swarm").disabled, true, "changing the lead does not repair the empty worker");
  assert.match(noteTextOf(env, "swarm"), /没写工人模型/);
  const follow = confirmFollowButtonOf(env, "swarm");
  assert.ok(follow, "the bad-worker remark offers 改为同协调者");
  click(follow);
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 1);
  const payload = plainClone(env.calls.set[0]);
  assert.equal(payload.pairs.length, 1, "the broken row was repaired, not appended next to itself");
  assert.deepEqual(payload.pairs[0], { lead: LEAD, worker: LEAD, workflowOptions: { maxWorkers: 3 } });
  assert.match(cellOf(env, "swarm", "st").textContent, /启用/, "after the repair the row is online");
});

test("a derived id longer than 64 characters blocks the apply (the engine would drop the row)", async () => {
  const env = runPanel({ options: { pairs: [] } }); // no catalog: the typer is the way in
  await settle();
  click(cellOf(env, "swarm", "lead").querySelector(".v"));
  const typer = typerOf(env, "lead");
  assert.ok(typer, "the roaming text field opened");
  typer.value = "provider/" + "a".repeat(70);
  fireKey(typer, "Enter");

  const apply = applyButtonOf(env, "swarm");
  assert.equal(apply.disabled, true);
  assert.match(apply.title, /64/);
  assert.match(noteTextOf(env, "swarm"), /调用 id 太长/);
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 0);
});

test("clearing the last swarm combo is refused at the list step, before any confirmation or write", async () => {
  const { env } = harness({
    pairs: [{ lead: LEAD, worker: WORKER }, { id: "auto", workflow: "advisor", lead: "x/y", worker: "x/y" }],
  });
  await settle();
  armCell(env, "swarm", "st");
  choose(env, "删除");
  assert.equal(env.nodes.get("status").textContent, "这是最后一个组合，不能删除，可以改成停用。");
  assert.equal(confirmClearButtonOf(env, "swarm"), null, "no confirm button for the last combo");
  assert.doesNotMatch(cellOf(env, "swarm", "arm").textContent, /确认删除/);
  assert.equal(cellOf(env, "swarm", "arm").parentNode.hidden, true, "the arm row stays hidden");
  const stWord = walk(cellOf(env, "swarm", "st"), (n) => n.classList && n.classList.contains("m"))[0].textContent;
  assert.equal(stWord, "启用", "the state cell stays 启用");
  assert.equal(applyButtonOf(env, "swarm").parentNode.hidden, true, "no apply for a refused clear");
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 0, "a table with zero admitted swarm rows is never written");
});

// ---- a new combo is an explicit append ------------------------------------

test("a new combo appends and leaves the rows the host added meanwhile alone", async () => {
  const { env, store } = harness({ pairs: [{ lead: LEAD, worker: WORKER }] });
  await settle();
  click(walk(env.nodes.get("combos"), (n) => n.getAttribute && n.getAttribute("data-act") === "add-combo")[0]);
  await settle();
  store().pairs.push({ lead: "workbuddy/hy4flash", worker: "workbuddy/hy4flash" });

  armCell(env, "swarm", "lead");
  choose(env, "glm/glm-5.3");
  applyTo(env, "swarm");
  await settle();

  assert.equal(env.calls.set.length, 1);
  const payload = plainClone(env.calls.set[0]);
  assert.equal(payload.pairs.length, 3, "existing + the host's + the appended new one");
  assert.deepEqual(payload.pairs[1], { lead: "workbuddy/hy4flash", worker: "workbuddy/hy4flash" });
  assert.deepEqual(payload.pairs[2], { lead: "glm/glm-5.3", worker: "glm/glm-5.3", workflowOptions: { maxWorkers: 3 } });
});

// ---- the 429 wording ------------------------------------------------------

test("only a real rate-limit message reads as 保存太快了; unrelated wording is not mislabelled", async () => {
  const cases = [
    ["429 too many requests: options.set at most once a second", /保存太快了/],
    ["rate limited: once a second", /保存太快了/],
    ["每秒最多保存 1 次", /保存太快了/],
    ["at most 4 workers allowed", /保存失败：at most 4 workers allowed。/],
    ["worker count too many", /保存失败：worker count too many。/],
    ["请求太频繁", /保存失败：请求太频繁。/],
    ["HTTP 429 from options.set: backend crashed", /保存失败：HTTP 429 from options\.set: backend crashed。/],
    ["429 quota exceeded", /保存失败：429 quota exceeded。/],
    ["save error 429 (no rate context)", /保存失败：save error 429 \(no rate context\)。/],
  ];
  for (const [message, expected] of cases) {
    const env = runPanel({
      models: CATALOG,
      options: swarmOnly(),
      optionsSet: () => {
        throw new Error(message);
      },
    });
    await settle();
    armCell(env, "swarm", "worker");
    choose(env, "glm/glm-5.3");
    applyTo(env, "swarm");
    await settle();
    assert.match(env.nodes.get("status").textContent, expected, message);
    assert.equal(cellOf(env, "swarm", "worker").classList.contains("dirty"), true, "the draft survives");
  }
});

// ---- receipts under a frozen clock ----------------------------------------

test("a receipt renders its timestamp under the test clock (fmtWhen never takes the panel down)", async () => {
  const clock = { value: Date.parse("2026-12-23T00:15:00.000Z") };
  const env = runPanel({
    models: CATALOG,
    clock,
    options: swarmOnly(),
    receipts: {
      swarm: {
        schemaVersion: 1,
        mode: "swarm",
        phase: "COMPLETED",
        verification: "verified",
        checks: { total: 2, passed: 2, failed: 0 },
        review: "accept",
        reworkRounds: 0,
        updatedAt: "2026-12-23T00:15:00.000Z",
      },
    },
  });
  await settle();
  const row = receiptRowOf(env, "swarm");
  assert.ok(row, "the receipt row rendered");
  assert.match(row.textContent, /\d{4}-\d{2}-\d{2} \d{2}:\d{2}/, "the timestamp survived the frozen clock");
});

test("a receipt with an unusable timestamp still renders the rest of the line", async () => {
  const env = runPanel({
    models: CATALOG,
    options: swarmOnly(),
    receipts: { swarm: { phase: "COMPLETED", verification: "verified", checks: { total: 1, passed: 1 }, review: "accept", reworkRounds: 0, updatedAt: "not-a-date" } },
  });
  await settle();
  const row = receiptRowOf(env, "swarm");
  assert.match(row.textContent, /已完成/);
  assert.doesNotMatch(row.textContent, /NaN|undefined/);
});


// ---- refusal branches, duplicate rows, fresh-snapshot guards ----------------

test("a combo changed elsewhere with the same derived id is refused (content match)", async () => {
  const { env, store } = harness({ pairs: [{ lead: LEAD, worker: WORKER }] });
  await settle();
  store().pairs[0].workflowOptions = { maxWorkers: 4 }; // same derived id, different content
  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 0, "nothing was written");
  assert.match(env.nodes.get("banner").textContent, /这个组合刚在别处被改过/);
  assert.equal(cellOf(env, "swarm", "worker").classList.contains("dirty"), true, "the draft is kept");
});

test("a stored row with no derived id changed elsewhere is refused, never duplicated", async () => {
  const { env, store } = harness({ pairs: [{ lead: "", worker: "" }] });
  await settle();
  store().pairs[0].clientLabel = "acme"; // the broken row changed content elsewhere
  armCell(env, "swarm", "lead");
  choose(env, LEAD);
  click(confirmFollowButtonOf(env, "swarm"));
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 0, "nothing was written");
  assert.match(env.nodes.get("banner").textContent, /这个组合刚在别处被改过/);
  assert.equal(cellOf(env, "swarm", "lead").classList.contains("dirty"), true, "the draft is kept");
});

test("a fresh snapshot that collides with a new combo's derived id refuses the write", async () => {
  const { env, store } = harness({ pairs: [{ lead: LEAD, worker: WORKER }] });
  await settle();
  click(walk(env.nodes.get("combos"), (n) => n.getAttribute && n.getAttribute("data-act") === "add-combo")[0]);
  await settle();
  armCell(env, "swarm", "lead");
  choose(env, "glm/glm-5.3"); // worker follows the lead -> swarm/glm-5.3
  store().pairs.push({ lead: "other/glm-5.3", worker: "other/glm-5.3" }); // added behind the panel's back
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 0, "nothing was written");
  assert.match(env.nodes.get("banner").textContent, /swarm\/glm-5\.3 和另一个组合重名，没有保存/);
  assert.match(env.nodes.get("banner").textContent, /重新读取（放弃我的改动）/);
  assert.equal(cellOf(env, "swarm", "lead").classList.contains("dirty"), true, "the draft is kept");
});

test("apply refuses to write a table with no admitted row (only broken rows remain)", async () => {
  const { env, store } = harness({
    pairs: [
      { lead: LEAD, worker: WORKER },
      { lead: "glm/glm-5.3", worker: "glm/glm-5.3" },
    ],
  });
  await settle();
  armCell(env, "swarm", "st");
  choose(env, "删除");
  click(confirmClearButtonOf(env, "swarm"));
  store().pairs[1] = { lead: "", worker: "" }; // the other row breaks while this one is staged
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 0, "a table the engine reads as empty is never written");
  assert.equal(
    env.nodes.get("status").textContent,
    "这是最后一个组合，删掉就等于没设置，所以没有删除。想暂时不用，请选「停用」：设置会保留，调用 id 从模型列表里消失。",
  );
  assert.equal(cellOf(env, "swarm", "st").classList.contains("dirty"), true, "the staged clear survives");
});

test("sameValue is order-independent: a re-read row with reordered keys is not a conflict", async () => {
  const reordered = () => ({
    workflowOptions: { verifierMode: "off", maxWorkers: 3 },
    workflow: "swarm",
    worker: WORKER,
    lead: LEAD,
  });
  const env = runPanel({
    models: CATALOG,
    optionsGet: () => ({ pairs: [reordered()] }),
    optionsSet: () => {},
  });
  await settle();
  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 1, "the edit went through despite the reordered keys");
  assert.equal(env.nodes.get("banner").hidden, true, "no conflict banner");
});


test("undo resets a staged 删除, a conflict and the status line, restoring the saved draft", async () => {
  const { env, store } = harness({
    pairs: [
      { lead: LEAD, worker: WORKER },
      { lead: "glm/glm-5.3", worker: "glm/glm-5.3" },
    ],
  });
  await settle();
  armCell(env, "swarm", "st");
  choose(env, "删除");
  click(confirmClearButtonOf(env, "swarm"));
  let undo = walk(env.body, (n) => n.getAttribute && n.getAttribute("data-act") === "undo")[0];
  assert.ok(undo && undo.parentNode.hidden === false, "撤销 is visible while dirty");
  click(undo);
  assert.equal(cellOf(env, "swarm", "lead").classList.contains("off"), false, "cleared/clearArm reset");
  assert.equal(cellOf(env, "swarm", "st").classList.contains("dirty"), false, "the staged clear is gone");
  assert.match(cellOf(env, "swarm", "st").textContent, /启用/);

  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  store().pairs[0].workflowOptions = { maxWorkers: 4 };
  applyTo(env, "swarm");
  await settle();
  assert.match(env.nodes.get("banner").textContent, /这个组合刚在别处被改过/);
  undo = walk(env.body, (n) => n.getAttribute && n.getAttribute("data-act") === "undo")[0];
  click(undo);
  assert.equal(env.nodes.get("banner").hidden, true, "the conflict is cleared");
  assert.equal(env.nodes.get("status").textContent, "", "the status line is cleared");
  assert.equal(cellOf(env, "swarm", "worker").classList.contains("dirty"), false, "the draft is reset");
  assert.match(cellOf(env, "swarm", "worker").textContent, /hy4flash/);
});

test("stored duplicate rows sharing a derived id: the second row is editable and clearable", async () => {
  const { env } = harness({ pairs: [{ lead: LEAD, worker: WORKER }, { lead: LEAD, worker: WORKER }] });
  await settle();
  const chips = walk(env.nodes.get("combos"), (n) => n.getAttribute && n.getAttribute("data-act") === "pick-combo");
  assert.equal(chips.length, 2);
  click(chips[1]);
  await settle();
  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 1, "the second duplicate is editable");
  const payload = plainClone(env.calls.set[0]);
  assert.equal(payload.pairs.length, 2);
  assert.deepEqual(payload.pairs[0], { lead: LEAD, worker: WORKER }, "the first duplicate stays untouched");
  assert.equal(payload.pairs[1].worker, "glm/glm-5.3", "the second duplicate was the one edited");

  const second = harness({ pairs: [{ lead: LEAD, worker: WORKER }, { lead: LEAD, worker: WORKER }] });
  await settle();
  click(walk(second.env.nodes.get("combos"), (n) => n.getAttribute && n.getAttribute("data-act") === "pick-combo")[1]);
  await settle();
  armCell(second.env, "swarm", "st");
  choose(second.env, "删除");
  click(confirmClearButtonOf(second.env, "swarm"));
  applyTo(second.env, "swarm");
  await settle();
  assert.equal(second.env.calls.set.length, 1, "the second duplicate is clearable");
  const cleared = plainClone(second.env.calls.set[0]);
  assert.equal(cleared.pairs.length, 1, "only one duplicate removed");
  assert.deepEqual(cleared.pairs[0], { lead: LEAD, worker: WORKER });
});

test("a same-id different-content row ahead does not skew duplicate locating: the edited duplicate is the one written", async () => {
  const mixed = () => ({
    pairs: [
      { lead: LEAD, worker: WORKER, workflowOptions: { maxWorkers: 4 } }, // same id, different content
      { lead: LEAD, worker: WORKER },
      { lead: LEAD, worker: WORKER },
    ],
  });
  for (const pick of [1, 2]) {
    const { env } = harness(mixed());
    await settle();
    click(walk(env.nodes.get("combos"), (n) => n.getAttribute && n.getAttribute("data-act") === "pick-combo")[pick]);
    await settle();
    armCell(env, "swarm", "worker");
    choose(env, "glm/glm-5.3");
    applyTo(env, "swarm");
    await settle();
    assert.equal(env.calls.set.length, 1, `duplicate ${pick}: saved`);
    const payload = plainClone(env.calls.set[0]);
    assert.equal(payload.pairs.length, 3);
    assert.deepEqual(payload.pairs[0], { lead: LEAD, worker: WORKER, workflowOptions: { maxWorkers: 4 } }, `duplicate ${pick}: the different-content row stays untouched`);
    assert.equal(payload.pairs[pick].worker, "glm/glm-5.3", `duplicate ${pick}: the selected duplicate was the one edited`);
    assert.deepEqual(payload.pairs[3 - pick], { lead: LEAD, worker: WORKER }, `duplicate ${pick}: its identical twin stays untouched`);
  }
});

test("duplicate rows sharing a derived id: when no twin matches the fresh snapshot, the write is refused", async () => {
  const { env, store } = harness({
    pairs: [
      { lead: LEAD, worker: WORKER, workflowOptions: { maxWorkers: 4 } },
      { lead: LEAD, worker: WORKER },
      { lead: LEAD, worker: WORKER },
    ],
  });
  await settle();
  click(walk(env.nodes.get("combos"), (n) => n.getAttribute && n.getAttribute("data-act") === "pick-combo")[2]);
  await settle();
  store().pairs[1].workflowOptions = { maxWorkers: 8 };
  store().pairs[2].workflowOptions = { maxWorkers: 9 };
  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 0, "nothing was written");
  assert.match(env.nodes.get("banner").textContent, /这个组合刚在别处被改过/);
  assert.match(env.nodes.get("banner").textContent, /没有保存，也没有覆盖任何内容/);
});

test("duplicate rows sharing a derived id: a concurrent edit to the middle twin is kept when the last twin is edited", async () => {
  const { env, store } = harness({
    pairs: [
      { lead: LEAD, worker: WORKER, workflowOptions: { maxWorkers: 4 } },
      { lead: LEAD, worker: WORKER },
      { lead: LEAD, worker: WORKER },
    ],
  });
  await settle();
  click(walk(env.nodes.get("combos"), (n) => n.getAttribute && n.getAttribute("data-act") === "pick-combo")[2]);
  await settle();
  store().pairs[1].workflowOptions = { maxWorkers: 9 };
  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 1);
  const payload = plainClone(env.calls.set[0]);
  assert.equal(payload.pairs.length, 3);
  assert.deepEqual(payload.pairs[1], { lead: LEAD, worker: WORKER, workflowOptions: { maxWorkers: 9 } }, "the middle twin's concurrent edit is kept");
  assert.equal(payload.pairs[2].worker, "glm/glm-5.3", "the last twin was the one edited");
});

test("non-string lead/worker/verifierModel are refused as bad-id with a field-specific remark", async () => {
  const cases = [
    [{ pairs: [{ lead: 42, worker: WORKER }] }, "协调者"],
    [{ pairs: [{ lead: LEAD, worker: 42 }] }, "工人"],
    [{ pairs: [{ lead: LEAD, worker: WORKER, workflowOptions: { verifierModel: 42 } }] }, "验证者"],
  ];
  for (const [options, label] of cases) {
    const env = runPanel({ models: CATALOG, options });
    await settle();
    armCell(env, "swarm", "b");
    choose(env, "4");
    const apply = applyButtonOf(env, "swarm");
    assert.ok(apply, `${label}: apply exists`);
    assert.equal(apply.disabled, true, `${label}: apply disabled`);
    assert.match(noteTextOf(env, "swarm"), new RegExp(label + " 写法不对"), `${label}: remark names the field`);
    assert.match(noteTextOf(env, "swarm"), /provider\/model 或路由组名/);
    applyTo(env, "swarm");
    await settle();
    assert.equal(env.calls.set.length, 0, `${label}: nothing written`);
  }
});


test("the conflict banner hides 重新读取 while a save is in flight", async () => {
  const store = { pairs: [{ lead: LEAD, worker: WORKER }] };
  let reads = 0;
  const setGate = deferred();
  const env = runPanel({
    models: CATALOG,
    optionsGet: () => {
      reads += 1;
      const snap = JSON.parse(JSON.stringify(store));
      if (reads === 2) snap.pairs[0].workflowOptions = { maxWorkers: 4 }; // first apply conflicts
      return snap;
    },
    optionsSet: () => setGate.promise,
  });
  await settle();
  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  applyTo(env, "swarm");
  await settle();
  const reloadOf = () => walk(env.nodes.get("banner"), (n) => n.getAttribute && n.getAttribute("data-act") === "reload")[0] || null;
  assert.ok(reloadOf(), "the conflict banner offers a reload");
  applyTo(env, "swarm"); // retry: now the fresh snapshot matches, the write is in flight
  await settle(4);
  assert.match(headOfText(env), /保存中…/);
  assert.equal(reloadOf(), null, "the reload action is hidden while saving");
  setGate.resolve();
  await settle();
  assert.equal(env.nodes.get("banner").hidden, true, "the banner clears once the save succeeds");
});

test("the 还没保存 remark collapses while a save is in flight and the after-save remark lands", async () => {
  const setGate = deferred();
  const env = runPanel({
    models: CATALOG,
    options: { pairs: [{ lead: LEAD, worker: WORKER }] },
    optionsSet: () => setGate.promise,
  });
  await settle();
  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  assert.match(noteTextOf(env, "swarm"), /还没保存/, "the dirty draft points at 保存");
  applyTo(env, "swarm");
  await settle(4);
  assert.match(headOfText(env), /保存中…/, "the save is in flight");
  assert.equal(noteTextOf(env, "swarm"), "", "the remark never sends the user to a busy 保存");
  setGate.resolve();
  await settle();
  assert.match(noteTextOf(env, "swarm"), /调用 id 变了/, "the after-save remark lands");
});

// ---- stored invalid rows: visible, never silently rewritten ----------------

test("a stored non-boolean enabled shows 需修复 and blocks an unrelated edit until 启用/停用 is chosen", async () => {
  const { env } = harness({ pairs: [{ lead: LEAD, worker: WORKER, enabled: "false" }] });
  await settle();
  assert.match(cellOf(env, "swarm", "st").textContent, /需修复/);
  assert.doesNotMatch(cellOf(env, "swarm", "st").textContent, /启用|停用/);
  armCell(env, "swarm", "b");
  choose(env, "4");
  const apply = applyButtonOf(env, "swarm");
  assert.equal(apply.disabled, true, "an unrelated edit cannot silently rewrite enabled");
  assert.match(noteTextOf(env, "swarm"), /enabled 只能是 true 或 false/);
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 0, "nothing was written");
  armCell(env, "swarm", "st");
  choose(env, "启用");
  assert.equal(applyButtonOf(env, "swarm").disabled, false, "choosing 启用 repairs the state");
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 1);
  const payload = plainClone(env.calls.set[0]);
  assert.equal("enabled" in payload.pairs[0], false);
  assert.deepEqual(payload.pairs[0], { lead: LEAD, worker: WORKER, workflowOptions: { maxWorkers: 4 } });
  assert.match(cellOf(env, "swarm", "st").textContent, /启用/);
  assert.doesNotMatch(cellOf(env, "swarm", "st").textContent, /需修复/);
});

test("stored null/blank workflow and null workflowOptions are valid defaults, not 需修复", async () => {
  for (const row of [
    { lead: LEAD, worker: WORKER, workflow: null },
    { lead: LEAD, worker: WORKER, workflow: "" },
    { lead: LEAD, worker: WORKER, workflowOptions: null },
  ]) {
    const { env } = harness({ pairs: [row] });
    await settle();
    assert.match(cellOf(env, "swarm", "st").textContent, /启用/, JSON.stringify(row));
    assert.doesNotMatch(cellOf(env, "swarm", "st").textContent, /需修复/);
    assert.equal(applyButtonOf(env, "swarm").parentNode.hidden, true);
  }
});

test("a stored malformed workflowOptions shows 需修复 and blocks unrelated edits until 验证者/并发工人 is touched", async () => {
  const { env } = harness({ pairs: [{ lead: LEAD, worker: WORKER, workflowOptions: [] }] });
  await settle();
  assert.match(cellOf(env, "swarm", "st").textContent, /需修复/);
  assert.match(noteTextOf(env, "swarm"), /设置里的 workflowOptions 格式不对/);
  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  assert.equal(applyButtonOf(env, "swarm").disabled, true, "an unrelated edit cannot silently drop the bad options");
  assert.match(noteTextOf(env, "swarm"), /设置里的 workflowOptions 格式不对/);
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 0);
  armCell(env, "swarm", "b");
  choose(env, "4");
  assert.equal(applyButtonOf(env, "swarm").disabled, false, "touching an option row repairs the options");
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 1);
  const payload = plainClone(env.calls.set[0]);
  assert.deepEqual(payload.pairs[0].workflowOptions, { maxWorkers: 4 });
  assert.equal(payload.pairs[0].worker, "glm/glm-5.3");
  assert.match(cellOf(env, "swarm", "st").textContent, /启用/);
});

test("a stored non-string workflow shows 需修复; selecting 启用 makes it dirty and the save normalizes it to swarm", async () => {
  const { env } = harness({ pairs: [{ lead: LEAD, worker: WORKER, workflow: 42 }] });
  await settle();
  assert.match(cellOf(env, "swarm", "st").textContent, /需修复/);
  assert.match(noteTextOf(env, "swarm"), /workflow 写错了/);
  assert.match(noteTextOf(env, "swarm"), /会按 swarm 保存/);
  assert.equal(applyButtonOf(env, "swarm").parentNode.hidden, true, "not dirty yet: no apply");
  armCell(env, "swarm", "st");
  choose(env, "启用");
  const apply = applyButtonOf(env, "swarm");
  assert.equal(apply.disabled, false, "an explicit state choice makes the row dirty and applicable");
  assert.match(noteTextOf(env, "swarm"), /点「保存」会改成 swarm/, "the must remark stays while dirty");
  assert.doesNotMatch(noteTextOf(env, "swarm"), /还没保存/);
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 1);
  const payload = plainClone(env.calls.set[0]);
  assert.equal("workflow" in payload.pairs[0], false, "the default workflow is omitted");
  assert.equal(payload.pairs[0].lead, LEAD);
  assert.equal(payload.pairs[0].worker, WORKER);
  assert.match(cellOf(env, "swarm", "st").textContent, /启用/);
  assert.doesNotMatch(cellOf(env, "swarm", "st").textContent, /需修复/);
});

test("an unrelated edit cannot normalize a stored non-string workflow; only an explicit state choice can", async () => {
  const { env } = harness({ pairs: [{ lead: LEAD, worker: WORKER, workflow: 42 }] });
  await settle();
  armCell(env, "swarm", "b");
  choose(env, "4");
  const apply = applyButtonOf(env, "swarm");
  assert.equal(apply.disabled, true, "changing 并发工人 alone cannot save the bad workflow");
  assert.match(apply.title, /workflow 写的不是 swarm/);
  assert.match(noteTextOf(env, "swarm"), /workflow 写错了/);
  assert.match(noteTextOf(env, "swarm"), /会按 swarm 保存/);
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 0, "nothing was written");
});

test("a stored empty worker shows a bad worker cell; picking a concrete worker or confirming 改为同协调者 repairs it", async () => {
  const { env } = harness({ pairs: [{ lead: LEAD, worker: "" }] });
  await settle();
  assert.match(cellOf(env, "swarm", "st").textContent, /需修复/);
  assert.equal(cellOf(env, "swarm", "worker").classList.contains("bad"), true);
  assert.match(cellOf(env, "swarm", "worker").textContent, /设置文件里工人是空的/);
  assert.match(noteTextOf(env, "swarm"), /没写工人模型/);
  assert.ok(confirmFollowButtonOf(env, "swarm"), "the bad-worker remark offers 改为同协调者");
  assert.equal(confirmFollowButtonOf(env, "swarm").textContent, "改为同协调者");
  assert.equal(applyButtonOf(env, "swarm").parentNode.hidden, true, "not dirty yet");
  armCell(env, "swarm", "worker");
  const roam = roamOf(env);
  assert.equal(roam.children[0].disabled, true, "the 〃 follow head is not offered as a valid choice");
  choose(env, "glm/glm-5.3");
  assert.equal(applyButtonOf(env, "swarm").disabled, false);
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 1);
  const payload = plainClone(env.calls.set[0]);
  assert.deepEqual(payload.pairs[0], { lead: LEAD, worker: "glm/glm-5.3", workflowOptions: { maxWorkers: 3 } });
  assert.match(cellOf(env, "swarm", "st").textContent, /启用/);

  const follow = harness({ pairs: [{ lead: LEAD, worker: "" }] });
  await settle();
  armCell(follow.env, "swarm", "worker");
  assert.equal(roamOf(follow.env).children[0].disabled, true, "the follow head stays disabled until confirmed");
  const followBtn = confirmFollowButtonOf(follow.env, "swarm");
  assert.ok(followBtn, "the note offers 改为同协调者");
  click(followBtn);
  assert.equal(applyButtonOf(follow.env, "swarm").disabled, false, "改为同协调者 confirms the follow");
  applyTo(follow.env, "swarm");
  await settle();
  assert.equal(follow.env.calls.set.length, 1);
  const followPayload = plainClone(follow.env.calls.set[0]);
  assert.deepEqual(followPayload.pairs[0], { lead: LEAD, worker: LEAD, workflowOptions: { maxWorkers: 3 } });
});

test("changing the lead does not repair a stored empty worker; the follow still needs a concrete worker or 改为同协调者", async () => {
  const { env } = harness({ pairs: [{ lead: LEAD, worker: "" }] });
  await settle();
  armCell(env, "swarm", "lead");
  choose(env, "glm/glm-5.3");
  assert.equal(applyButtonOf(env, "swarm").disabled, true, "the empty worker is still not repaired");
  assert.match(noteTextOf(env, "swarm"), /没写工人模型/);
  const follow = confirmFollowButtonOf(env, "swarm");
  assert.ok(follow, "改为同协调者 is offered");
  click(follow);
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 1);
  assert.deepEqual(plainClone(env.calls.set[0]).pairs[0], {
    lead: "glm/glm-5.3",
    worker: "glm/glm-5.3",
    workflowOptions: { maxWorkers: 3 },
  });
});

test("a stored self-loop row shows 需修复 and its bad-id remark, and cannot be saved until repaired", async () => {
  const { env } = harness({ pairs: [{ lead: "swarm/auto", worker: WORKER }] });
  await settle();
  assert.match(cellOf(env, "swarm", "st").textContent, /需修复/);
  assert.doesNotMatch(cellOf(env, "swarm", "st").textContent, /启用/);
  assert.match(noteTextOf(env, "swarm"), /不能选 swarm 自己/);
  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  assert.equal(applyButtonOf(env, "swarm").disabled, true, "an unrelated edit cannot save a self-loop row");
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 0);
  armCell(env, "swarm", "lead");
  choose(env, LEAD);
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 1);
  assert.equal(plainClone(env.calls.set[0]).pairs[0].lead, LEAD);
});

// ---- default workflow omitted on write --------------------------------------

test("pairFor omits the default workflow; the written pair validates and stays one served combo", async () => {
  const { env } = harness({ pairs: [{ lead: LEAD, worker: WORKER, workflow: "swarm" }] });
  await settle();
  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 1);
  const payload = plainClone(env.calls.set[0]);
  assert.equal("workflow" in payload.pairs[0], false, "workflow equal to the default is omitted");
  assert.equal(validatePair(payload.pairs[0]).error, undefined, "the engine validates the written row");
  assert.equal(strictSwarmFilter(sanitizePairs(payload.pairs)).length, 1, "the engine serves the written combo");
  const reopened = runPanel({ models: CATALOG, options: { pairs: payload.pairs } });
  await settle();
  assert.match(cellOf(reopened, "swarm", "lead").textContent, /kimi-k31/);
  assert.match(cellOf(reopened, "swarm", "worker").textContent, /glm-5\.3/);
});

// ---- pending 删除 confirmation is cleared by apply ---------------------------

test("apply clears a pending 删除 confirmation: the saved row is not left armed", async () => {
  const { env } = harness({
    pairs: [
      { lead: LEAD, worker: WORKER },
      { lead: "glm/glm-5.3", worker: "glm/glm-5.3" },
    ],
  });
  await settle();
  armCell(env, "swarm", "st");
  choose(env, "删除");
  assert.ok(confirmClearButtonOf(env, "swarm"), "the clear confirmation is armed");
  armCell(env, "swarm", "b");
  choose(env, "4");
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 1);
  const payload = plainClone(env.calls.set[0]);
  assert.equal(payload.pairs.length, 2, "nothing was removed");
  assert.equal(payload.pairs[0].workflowOptions.maxWorkers, 4);
  assert.deepEqual(payload.pairs[1], { lead: "glm/glm-5.3", worker: "glm/glm-5.3" });
  assert.equal(confirmClearButtonOf(env, "swarm"), null, "the pending clear is gone after save");
  assert.equal(cellOf(env, "swarm", "arm").parentNode.hidden, true, "the arm row is hidden");
  const st = cellOf(env, "swarm", "st");
  assert.match(st.textContent, /启用/);
  assert.doesNotMatch(st.textContent, /删除/);
});

// ---- duplicate derived ids: first-wins kept row and displacement guards -----

test("duplicate derived ids: the first kept row is editable (maxWorkers, 停用) without touching the duplicate", async () => {
  const { env } = harness({ pairs: [{ lead: LEAD, worker: WORKER }, { lead: LEAD, worker: WORKER }] });
  await settle();
  armCell(env, "swarm", "b");
  choose(env, "4");
  const apply = applyButtonOf(env, "swarm");
  assert.equal(apply.disabled, false, "the kept duplicate can be edited");
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 1);
  const payload = plainClone(env.calls.set[0]);
  assert.deepEqual(payload.pairs[0], { lead: LEAD, worker: WORKER, workflowOptions: { maxWorkers: 4 } });
  assert.deepEqual(payload.pairs[1], { lead: LEAD, worker: WORKER }, "the second duplicate stays untouched");
  assert.equal(noteTextOf(env, "swarm"), "", "an options-only edit moves nothing in the model list");

  const stop = harness({ pairs: [{ lead: LEAD, worker: WORKER }, { lead: LEAD, worker: WORKER }] });
  await settle();
  armCell(stop.env, "swarm", "st");
  choose(stop.env, "停用");
  assert.equal(applyButtonOf(stop.env, "swarm").disabled, false, "the kept duplicate can be stopped");
  applyTo(stop.env, "swarm");
  await settle();
  assert.equal(stop.env.calls.set.length, 1);
  const stopped = plainClone(stop.env.calls.set[0]);
  assert.equal(stopped.pairs[0].enabled, false);
  assert.deepEqual(stopped.pairs[1], { lead: LEAD, worker: WORKER });
  assert.match(noteTextOf(stop.env, "swarm"), /调用 id 已停用/);
  assert.match(noteTextOf(stop.env, "swarm"), /调用会收到报错/);
});

test("the dropped duplicate shows 需修复 with a shadow hint; a unique model makes the draft 启用 and reports 新的调用 id", async () => {
  const { env } = harness({ pairs: [{ lead: LEAD, worker: WORKER }, { lead: LEAD, worker: WORKER }] });
  await settle();
  click(comboChips(env)[1]);
  await settle();
  const st = cellOf(env, "swarm", "st");
  assert.equal(walk(st, (n) => n.classList && n.classList.contains("m"))[0].textContent, "需修复");
  assert.match(st.textContent, /和第 1 个组合重名（它已启用，这个调用 id 归它）。本组合不生效，请换模型或删除本组合。/);

  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  const draftSt = cellOf(env, "swarm", "st");
  assert.match(draftSt.textContent, /启用/, "a unique model makes the draft serveable");
  assert.doesNotMatch(draftSt.textContent, /需修复/);
  assert.equal(applyButtonOf(env, "swarm").disabled, false);
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 1);
  assert.match(noteTextOf(env, "swarm"), /新的调用 id/);
  assert.ok(noteTextOf(env, "swarm").includes("swarm/kimi-k31+glm-5.3 已保存。"));
  const afterSt = cellOf(env, "swarm", "st");
  assert.match(afterSt.textContent, /启用/);
  assert.doesNotMatch(afterSt.textContent, /需修复/);
});

test("a disabled first duplicate still shadows an enabled duplicate: the second row shows 需修复 naming the stopped row", async () => {
  const { env } = harness({
    pairs: [
      { lead: LEAD, worker: WORKER, enabled: false },
      { lead: LEAD, worker: WORKER },
    ],
  });
  await settle();
  assert.match(cellOf(env, "swarm", "st").textContent, /停用/);
  assert.equal(walk(cellOf(env, "swarm", "st"), (n) => n.classList && n.classList.contains("m"))[0].textContent, "停用");
  click(comboChips(env)[1]);
  await settle();
  const st = cellOf(env, "swarm", "st").textContent;
  assert.match(st, /需修复/);
  assert.match(st, /和第 1 个组合重名（它已停用，这个调用 id 现在用不了）。本组合不生效，请换模型或删除本组合。/);
});

test("an edit that would displace another kept row is refused as 重名 with a displacement remark", async () => {
  const three = harness({
    pairs: [
      { lead: "glm/glm-5.3", worker: "glm/glm-5.3" },
      { lead: LEAD, worker: LEAD },
      { lead: WORKER, worker: WORKER },
    ],
  });
  await settle();
  armCell(three.env, "swarm", "lead");
  choose(three.env, WORKER);
  const stThree = cellOf(three.env, "swarm", "st").textContent;
  assert.match(stThree, /需修复/, "the displacing draft is not shown as online");
  assert.match(stThree, /和第 3 个组合重名，保存后它会失效。请换模型或删除本组合。/);
  const apply = applyButtonOf(three.env, "swarm");
  assert.equal(apply.disabled, true);
  assert.match(apply.title, /只有排在前面的生效/);
  assert.match(noteTextOf(three.env, "swarm"), /调用 id 重名/);
  assert.match(noteTextOf(three.env, "swarm"), /只有排在前面的生效/);
  assert.match(noteTextOf(three.env, "swarm"), /保存后另一个会悄悄失效/);
  applyTo(three.env, "swarm");
  await settle();
  assert.equal(three.env.calls.set.length, 0);

  const broken = harness({ pairs: [{ lead: "", worker: "" }, { lead: LEAD, worker: LEAD }] });
  await settle();
  armCell(broken.env, "swarm", "lead");
  choose(broken.env, LEAD);
  click(confirmFollowButtonOf(broken.env, "swarm"));
  const applyBroken = applyButtonOf(broken.env, "swarm");
  assert.equal(applyBroken.disabled, true);
  assert.match(applyBroken.title, /重名/);
  assert.match(noteTextOf(broken.env, "swarm"), /只有排在前面的生效/);
  assert.match(noteTextOf(broken.env, "swarm"), /保存后另一个会悄悄失效/);
  applyTo(broken.env, "swarm");
  await settle();
  assert.equal(broken.env.calls.set.length, 0);
});

test("clearing one duplicate reports that the call id stays served by the other row", async () => {
  const second = harness({ pairs: [{ lead: LEAD, worker: WORKER }, { lead: LEAD, worker: WORKER }] });
  await settle();
  click(comboChips(second.env)[1]);
  await settle();
  armCell(second.env, "swarm", "st");
  choose(second.env, "删除");
  click(confirmClearButtonOf(second.env, "swarm"));
  applyTo(second.env, "swarm");
  await settle();
  assert.equal(second.env.calls.set.length, 1);
  assert.equal(plainClone(second.env.calls.set[0]).pairs.length, 1);
  assert.match(noteTextOf(second.env, "swarm"), /删掉了重名的组合/);
  assert.match(noteTextOf(second.env, "swarm"), /仍由另一个组合提供/);
  assert.doesNotMatch(noteTextOf(second.env, "swarm"), /会收到报错/);

  const first = harness({ pairs: [{ lead: LEAD, worker: WORKER }, { lead: LEAD, worker: WORKER }] });
  await settle();
  armCell(first.env, "swarm", "st");
  choose(first.env, "删除");
  click(confirmClearButtonOf(first.env, "swarm"));
  applyTo(first.env, "swarm");
  await settle();
  assert.equal(first.env.calls.set.length, 1);
  assert.equal(plainClone(first.env.calls.set[0]).pairs.length, 1);
  assert.match(noteTextOf(first.env, "swarm"), /现在由另一个组合接着提供/);
  assert.match(noteTextOf(first.env, "swarm"), /调用 id 还能用/);
  assert.doesNotMatch(noteTextOf(first.env, "swarm"), /会收到报错/);
});

test("clearing a disabled duplicate lets the later enabled row take over the id (新的调用 id)", async () => {
  const { env } = harness({
    pairs: [
      { lead: LEAD, worker: WORKER, enabled: false },
      { lead: LEAD, worker: WORKER },
    ],
  });
  await settle();
  armCell(env, "swarm", "st");
  choose(env, "删除");
  const armText = cellOf(env, "swarm", "arm").textContent;
  assert.match(armText, /改由另一个组合提供这个调用 id（它会重新出现在模型列表里）/);
  assert.doesNotMatch(armText, /仍由另一个组合提供/);
  click(confirmClearButtonOf(env, "swarm"));
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 1);
  const payload = plainClone(env.calls.set[0]);
  assert.equal(payload.pairs.length, 1);
  assert.deepEqual(payload.pairs[0], { lead: LEAD, worker: WORKER });
  assert.match(noteTextOf(env, "swarm"), /新的调用 id/);
});

test("clearing a disabled row whose id nobody serves says it stays out of the model list", async () => {
  const { env } = harness({
    pairs: [
      { lead: LEAD, worker: WORKER, enabled: false },
      { lead: "glm/glm-5.3", worker: "glm/glm-5.3" },
    ],
  });
  await settle();
  armCell(env, "swarm", "st");
  choose(env, "删除");
  const armText = cellOf(env, "swarm", "arm").textContent;
  assert.match(armText, /这个调用 id 仍然不在模型列表里/);
  assert.doesNotMatch(armText, /会从模型列表里消失/);
  click(confirmClearButtonOf(env, "swarm"));
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 1);
  const payload = plainClone(env.calls.set[0]);
  assert.equal(payload.pairs.length, 1);
  assert.deepEqual(payload.pairs[0], { lead: "glm/glm-5.3", worker: "glm/glm-5.3" });
  assert.equal(noteTextOf(env, "swarm"), "", "the served set did not change: no remark");
});

test("clearing the enabled row when the other duplicate is disabled says the id leaves the model list", async () => {
  const { env } = harness({
    pairs: [
      { lead: LEAD, worker: WORKER },
      { lead: LEAD, worker: WORKER, enabled: false },
    ],
  });
  await settle();
  armCell(env, "swarm", "st");
  choose(env, "删除");
  const arm = cellOf(env, "swarm", "arm");
  assert.match(arm.textContent, /这个调用 id 会从模型列表里消失/);
  assert.doesNotMatch(arm.textContent, /仍由另一个组合提供/);
  click(confirmClearButtonOf(env, "swarm"));
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 1);
  const payload = plainClone(env.calls.set[0]);
  assert.equal(payload.pairs.length, 1);
  assert.equal(payload.pairs[0].enabled, false);
  assert.match(noteTextOf(env, "swarm"), /调用 id 已删除/);
  assert.match(noteTextOf(env, "swarm"), /调用会收到报错/);
});

test("a fresh snapshot that would be displaced by the edited row refuses the write", async () => {
  const { env, store } = harness({
    pairs: [
      { lead: LEAD, worker: WORKER },
      { lead: "glm/glm-5.3", worker: "glm/glm-5.3" },
    ],
  });
  await settle();
  armCell(env, "swarm", "lead");
  choose(env, WORKER); // worker follows -> swarm/hy4flash, not yet in the loaded table
  store().pairs.push({ lead: WORKER, worker: WORKER }); // added behind the panel's back
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 0, "nothing was written");
  assert.match(env.nodes.get("banner").textContent, /和另一个组合重名，保存会让那个组合失效/);
  assert.match(env.nodes.get("banner").textContent, /重新读取（放弃我的改动）/);
  assert.equal(cellOf(env, "swarm", "lead").classList.contains("dirty"), true, "the draft is kept");
});

// ---- Object.prototype-named ids and a throwing refresh tail ----------------

test("a bare routing-group name that shadows Object.prototype saves cleanly and finishes its tail", async () => {
  for (const name of ["toString", "constructor"]) {
    const env = runPanel({
      models: CATALOG,
      options: { pairs: [{ lead: name, worker: name }] },
    });
    await settle();
    armCell(env, "swarm", "worker");
    choose(env, "glm/glm-5.3");
    applyTo(env, "swarm");
    await settle();
    assert.equal(env.calls.set.length, 1, `${name}: saved`);
    assert.equal(env.nodes.get("status").textContent, "已保存。模型列表会自动更新，下一条请求用新设置。", `${name}: status`);
    const busy = walk(headOf(env, "swarm"), (n) => n.classList && n.classList.contains("busy"))[0];
    assert.equal(busy.hidden, true, `${name}: 保存中… is hidden`);
    assert.equal(applyButtonOf(env, "swarm").parentNode.hidden, true, `${name}: apply row is hidden`);
    assert.equal(cellOf(env, "swarm", "worker").classList.contains("dirty"), false, `${name}: draft reset`);
    // The saved row is not in the catalog; the lead cell still offers it as a head option.
    armCell(env, "swarm", "lead");
    const options = walk(roamOf(env), (n) => n.tagName === "OPTION");
    assert.ok(options.some((o) => o.value === name && o.textContent === name + "（可选列表里没有）"), `${name}: head option present`);
  }
});

test("a catalog provider named like Object.prototype still builds its optgroup", async () => {
  const models = [
    ...CATALOG,
    { id: "toString/alpha", provider: "toString", model: "alpha", name: "Alpha", context: 1000, output: 100, input: ["text"] },
    { id: "constructor/beta", provider: "constructor", model: "beta", name: "Beta", context: 1000, output: 100, input: ["text"] },
  ];
  const env = runPanel({ models, options: { pairs: [] } });
  await settle();
  armCell(env, "swarm", "lead");
  const values = walk(roamOf(env), (n) => n.tagName === "OPTION").map((n) => n.value);
  assert.ok(values.includes("toString/alpha"));
  assert.ok(values.includes("constructor/beta"));
});

test("a throwing refresh tail after a successful write clears a stale conflict and never sticks on 保存中…", async () => {
  const store = { pairs: [{ lead: LEAD, worker: WORKER }] };
  let reads = 0;
  const env = runPanel({
    models: CATALOG,
    optionsGet: () => {
      reads += 1;
      const snap = JSON.parse(JSON.stringify(store));
      if (reads === 2) snap.pairs[0].workflowOptions = { maxWorkers: 4 }; // first apply conflicts
      return snap;
    },
    optionsSet: () => {},
  });
  await settle();
  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  await settle(); // let the follow flash timer settle before the tail breaks
  applyTo(env, "swarm");
  await settle();
  assert.match(env.nodes.get("banner").textContent, /这个组合刚在别处被改过/);
  assert.equal(env.calls.set.length, 0);

  env.sandbox.setTimeout = () => {
    throw new Error("tail");
  };
  applyTo(env, "swarm"); // the third read matches again: the write succeeds, the tail throws
  await settle();
  assert.equal(env.calls.set.length, 1, "the write went through");
  assert.equal(env.nodes.get("banner").hidden, true, "the stale conflict banner is gone");
  assert.equal(env.nodes.get("status").textContent, "已保存，但面板没刷新成功，请重新打开这一页。");
  const busy = walk(headOf(env, "swarm"), (n) => n.classList && n.classList.contains("busy"))[0];
  assert.equal(busy.hidden, true, "the busy span is hidden");
  assert.equal(applyButtonOf(env, "swarm").parentNode.hidden, true, "the apply row is hidden");
  assert.equal(cellOf(env, "swarm", "worker").classList.contains("dirty"), false, "the draft was replaced by the saved row");
});

test("undo, confirm-clear and cancel-clear hand focus back to the column head", async () => {
  const env = runPanel({
    models: CATALOG,
    options: { pairs: [{ lead: LEAD, worker: WORKER }, { lead: "glm/glm-5.3", worker: "glm/glm-5.3" }] },
  });
  await settle();
  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  const undoBtn = walk(env.body, (n) => n.getAttribute && n.getAttribute("data-act") === "undo")[0];
  undoBtn.focus();
  click(undoBtn);
  assert.equal(env.activeElement().getAttribute("data-fk"), "hd-swarm", "undo returns focus to the column head");

  armCell(env, "swarm", "st");
  choose(env, "删除");
  const yes = confirmClearButtonOf(env, "swarm");
  yes.focus();
  click(yes);
  assert.equal(env.activeElement().getAttribute("data-fk"), "hd-swarm", "确认删除 returns focus to the column head");

  armCell(env, "swarm", "st");
  choose(env, "启用");
  armCell(env, "swarm", "st");
  choose(env, "删除");
  const no = cancelClearButtonOf(env, "swarm");
  assert.ok(no, "取消 exists");
  no.focus();
  click(no);
  assert.equal(env.activeElement().getAttribute("data-fk"), "hd-swarm", "取消 returns focus to the column head");
});
