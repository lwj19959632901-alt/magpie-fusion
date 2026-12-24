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
  cellOf,
  choose,
  click,
  confirmClearButtonOf,
  deferred,
  fireKey,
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

test("a combo changed elsewhere is refused: nothing is written and the banner offers 重新加载（会放弃草稿）", async () => {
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
  assert.match(banner.textContent, /这个组合在别处发生了变化/);
  assert.match(banner.textContent, /已拒绝保存，没有覆盖任何改动/);
  assert.match(banner.textContent, /重新加载（会放弃草稿）/);
  const reload = walk(banner, (n) => n.getAttribute && n.getAttribute("data-act") === "reload")[0];
  assert.ok(reload, "the banner carries the reload action");
  assert.equal(reload.textContent, "重新加载（会放弃草稿）");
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
  assert.match(env.nodes.get("banner").textContent, /这个组合在别处发生了变化/);
  assert.match(env.nodes.get("banner").textContent, /重新加载（会放弃草稿）/);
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

// ---- admission: the engine's refusals happen before the write -------------

test("a derived id that collides with another combo blocks the apply (must remark + disabled 应用, no write)", async () => {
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
  assert.ok(apply, "应用 exists");
  assert.equal(apply.disabled, true, "the apply is disabled");
  assert.match(apply.title, /撞号/);
  assert.match(noteTextOf(env, "swarm"), /调用 id 撞号/);
  assert.match(noteTextOf(env, "swarm"), /引擎只认先保存的那一个/);
  assert.match(noteTextOf(env, "swarm"), /另一个组合会被静默丢弃/);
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
  assert.doesNotMatch(stBefore, /在线/, "the broken stored row is not shown as online");
  assert.match(stBefore, /这一行引擎不接纳/);
  armCell(env, "swarm", "lead");
  choose(env, LEAD);
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 1);
  const payload = plainClone(env.calls.set[0]);
  assert.equal(payload.pairs.length, 1, "the broken row was repaired, not appended next to itself");
  assert.deepEqual(payload.pairs[0], { lead: LEAD, worker: LEAD, workflowOptions: { maxWorkers: 3 } });
  assert.match(cellOf(env, "swarm", "st").textContent, /在线/, "after the repair the row is online");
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

test("clearing the last swarm combo is refused before any write even when foreign rows remain", async () => {
  const { env } = harness({
    pairs: [{ lead: LEAD, worker: WORKER }, { id: "auto", workflow: "advisor", lead: "x/y", worker: "x/y" }],
  });
  await settle();
  armCell(env, "swarm", "st");
  choose(env, "清空");
  assert.match(cellOf(env, "swarm", "arm").textContent, /这是最后一个组合，清空会被拒，请改用停用/);
  click(walk(env.body, (n) => n.getAttribute && n.getAttribute("data-act") === "confirm-clear")[0]);
  assert.match(noteTextOf(env, "swarm"), /这是最后一个组合，清空会被拒，请改用停用/);
  assert.equal(applyButtonOf(env, "swarm").disabled, true, "the apply is disabled before the write");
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

test("only a real rate-limit message reads as 保存太频繁; unrelated wording is not mislabelled", async () => {
  const cases = [
    ["429 too many requests: options.set at most once a second", /保存太频繁/],
    ["rate limited: once a second", /保存太频繁/],
    ["每秒最多保存 1 次", /保存太频繁/],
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
  assert.match(env.nodes.get("banner").textContent, /这个组合在别处发生了变化/);
  assert.equal(cellOf(env, "swarm", "worker").classList.contains("dirty"), true, "the draft is kept");
});

test("a stored row with no derived id changed elsewhere is refused, never duplicated", async () => {
  const { env, store } = harness({ pairs: [{ lead: "", worker: "" }] });
  await settle();
  store().pairs[0].clientLabel = "acme"; // the broken row changed content elsewhere
  armCell(env, "swarm", "lead");
  choose(env, LEAD);
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 0, "nothing was written");
  assert.match(env.nodes.get("banner").textContent, /这个组合在别处发生了变化/);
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
  assert.match(env.nodes.get("banner").textContent, /swarm\/glm-5\.3 已被另一个组合占用/);
  assert.match(env.nodes.get("banner").textContent, /重新加载（会放弃草稿）/);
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
  choose(env, "清空");
  click(confirmClearButtonOf(env, "swarm"));
  store().pairs[1] = { lead: "", worker: "" }; // the other row breaks while this one is staged
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 0, "a table the engine reads as empty is never written");
  assert.equal(
    env.nodes.get("status").textContent,
    "这是最后一个组合：清空会把配置表写空（等于未配置），已拒绝。想让它下线请选「停用」——配置保留，调用 id 注销。",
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


test("undo resets a staged 清空, a conflict and the status line, restoring the saved draft", async () => {
  const { env, store } = harness({
    pairs: [
      { lead: LEAD, worker: WORKER },
      { lead: "glm/glm-5.3", worker: "glm/glm-5.3" },
    ],
  });
  await settle();
  armCell(env, "swarm", "st");
  choose(env, "清空");
  click(confirmClearButtonOf(env, "swarm"));
  let undo = walk(env.body, (n) => n.getAttribute && n.getAttribute("data-act") === "undo")[0];
  assert.ok(undo && undo.parentNode.hidden === false, "还原 is visible while dirty");
  click(undo);
  assert.equal(cellOf(env, "swarm", "lead").classList.contains("off"), false, "cleared/clearArm reset");
  assert.equal(cellOf(env, "swarm", "st").classList.contains("dirty"), false, "the staged clear is gone");
  assert.match(cellOf(env, "swarm", "st").textContent, /在线/);

  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  store().pairs[0].workflowOptions = { maxWorkers: 4 };
  applyTo(env, "swarm");
  await settle();
  assert.match(env.nodes.get("banner").textContent, /这个组合在别处发生了变化/);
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
  choose(second.env, "清空");
  click(confirmClearButtonOf(second.env, "swarm"));
  applyTo(second.env, "swarm");
  await settle();
  assert.equal(second.env.calls.set.length, 1, "the second duplicate is clearable");
  const cleared = plainClone(second.env.calls.set[0]);
  assert.equal(cleared.pairs.length, 1, "only one duplicate removed");
  assert.deepEqual(cleared.pairs[0], { lead: LEAD, worker: WORKER });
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
    assert.match(noteTextOf(env, "swarm"), new RegExp(label + " 的值不是字符串"), `${label}: remark names the field`);
    assert.match(noteTextOf(env, "swarm"), /provider\/model 或路由组名/);
    applyTo(env, "swarm");
    await settle();
    assert.equal(env.calls.set.length, 0, `${label}: nothing written`);
  }
});


test("the conflict banner hides 重新加载 while a save is in flight", async () => {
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
  assert.match(headOfText(env), /应用中…/);
  assert.equal(reloadOf(), null, "the reload action is hidden while saving");
  setGate.resolve();
  await settle();
  assert.equal(env.nodes.get("banner").hidden, true, "the banner clears once the save succeeds");
});

// ---- stored invalid rows: visible, never silently rewritten ----------------

test("a stored non-boolean enabled shows 需修复 and blocks an unrelated edit until 在线/停用 is chosen", async () => {
  const { env } = harness({ pairs: [{ lead: LEAD, worker: WORKER, enabled: "false" }] });
  await settle();
  assert.match(cellOf(env, "swarm", "st").textContent, /需修复/);
  assert.doesNotMatch(cellOf(env, "swarm", "st").textContent, /在线|停用/);
  armCell(env, "swarm", "b");
  choose(env, "4");
  const apply = applyButtonOf(env, "swarm");
  assert.equal(apply.disabled, true, "an unrelated edit cannot silently rewrite enabled");
  assert.match(noteTextOf(env, "swarm"), /enabled 不是布尔值/);
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 0, "nothing was written");
  armCell(env, "swarm", "st");
  choose(env, "在线");
  assert.equal(applyButtonOf(env, "swarm").disabled, false, "choosing 在线 repairs the state");
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 1);
  const payload = plainClone(env.calls.set[0]);
  assert.equal("enabled" in payload.pairs[0], false);
  assert.deepEqual(payload.pairs[0], { lead: LEAD, worker: WORKER, workflowOptions: { maxWorkers: 4 } });
  assert.match(cellOf(env, "swarm", "st").textContent, /在线/);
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
    assert.match(cellOf(env, "swarm", "st").textContent, /在线/, JSON.stringify(row));
    assert.doesNotMatch(cellOf(env, "swarm", "st").textContent, /需修复/);
    assert.equal(applyButtonOf(env, "swarm").parentNode.hidden, true);
  }
});

test("a stored malformed workflowOptions shows 需修复 and blocks unrelated edits until 验证者/并发工人 is touched", async () => {
  const { env } = harness({ pairs: [{ lead: LEAD, worker: WORKER, workflowOptions: [] }] });
  await settle();
  assert.match(cellOf(env, "swarm", "st").textContent, /需修复/);
  assert.match(noteTextOf(env, "swarm"), /workflowOptions 必须是对象/);
  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  assert.equal(applyButtonOf(env, "swarm").disabled, true, "an unrelated edit cannot silently drop the bad options");
  assert.match(noteTextOf(env, "swarm"), /workflowOptions 必须是对象/);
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
  assert.match(cellOf(env, "swarm", "st").textContent, /在线/);
});

test("a stored non-string workflow shows 需修复; selecting 在线 makes it dirty and the save normalizes it to swarm", async () => {
  const { env } = harness({ pairs: [{ lead: LEAD, worker: WORKER, workflow: 42 }] });
  await settle();
  assert.match(cellOf(env, "swarm", "st").textContent, /需修复/);
  assert.match(noteTextOf(env, "swarm"), /按 swarm 规范保存/);
  assert.equal(applyButtonOf(env, "swarm").parentNode.hidden, true, "not dirty yet: no apply");
  armCell(env, "swarm", "st");
  choose(env, "在线");
  const apply = applyButtonOf(env, "swarm");
  assert.equal(apply.disabled, false, "an explicit state choice makes the row dirty and applicable");
  assert.match(noteTextOf(env, "swarm"), /按 swarm 规范保存/, "the must remark stays while dirty");
  assert.doesNotMatch(noteTextOf(env, "swarm"), /待应用/);
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 1);
  const payload = plainClone(env.calls.set[0]);
  assert.equal("workflow" in payload.pairs[0], false, "the default workflow is omitted");
  assert.equal(payload.pairs[0].lead, LEAD);
  assert.equal(payload.pairs[0].worker, WORKER);
  assert.match(cellOf(env, "swarm", "st").textContent, /在线/);
  assert.doesNotMatch(cellOf(env, "swarm", "st").textContent, /需修复/);
});

test("a stored empty worker shows a bad worker cell; picking a concrete worker or reselecting 跟随 repairs it", async () => {
  const { env } = harness({ pairs: [{ lead: LEAD, worker: "" }] });
  await settle();
  assert.match(cellOf(env, "swarm", "st").textContent, /需修复/);
  assert.equal(cellOf(env, "swarm", "worker").classList.contains("bad"), true);
  assert.match(cellOf(env, "swarm", "worker").textContent, /这一行引擎不接纳/);
  assert.match(noteTextOf(env, "swarm"), /工人没有写出模型/);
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
  assert.match(cellOf(env, "swarm", "st").textContent, /在线/);

  const follow = harness({ pairs: [{ lead: LEAD, worker: "" }] });
  await settle();
  armCell(follow.env, "swarm", "worker");
  choose(follow.env, "");
  assert.equal(applyButtonOf(follow.env, "swarm").disabled, false, "reselecting 〃 follow confirms the follow");
  applyTo(follow.env, "swarm");
  await settle();
  assert.equal(follow.env.calls.set.length, 1);
  const followPayload = plainClone(follow.env.calls.set[0]);
  assert.deepEqual(followPayload.pairs[0], { lead: LEAD, worker: LEAD, workflowOptions: { maxWorkers: 3 } });
});

test("a stored self-loop row shows 需修复 and its bad-id remark, and cannot be saved until repaired", async () => {
  const { env } = harness({ pairs: [{ lead: "swarm/auto", worker: WORKER }] });
  await settle();
  assert.match(cellOf(env, "swarm", "st").textContent, /需修复/);
  assert.doesNotMatch(cellOf(env, "swarm", "st").textContent, /在线/);
  assert.match(noteTextOf(env, "swarm"), /不能指向 swarm 自身/);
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

// ---- pending 清空 confirmation is cleared by apply ---------------------------

test("apply clears a pending 清空 confirmation: the saved row is not left armed", async () => {
  const { env } = harness({
    pairs: [
      { lead: LEAD, worker: WORKER },
      { lead: "glm/glm-5.3", worker: "glm/glm-5.3" },
    ],
  });
  await settle();
  armCell(env, "swarm", "st");
  choose(env, "清空");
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
  assert.match(st.textContent, /在线/);
  assert.doesNotMatch(st.textContent, /清空/);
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
  assert.match(noteTextOf(stop.env, "swarm"), /会收到明确的报错/);
});

test("an edit that would displace another kept row is refused as 撞号 with a displacement remark", async () => {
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
  const apply = applyButtonOf(three.env, "swarm");
  assert.equal(apply.disabled, true);
  assert.match(apply.title, /撞号/);
  assert.match(noteTextOf(three.env, "swarm"), /调用 id 撞号/);
  assert.match(noteTextOf(three.env, "swarm"), /引擎只认先保存的那一个/);
  assert.match(noteTextOf(three.env, "swarm"), /另一个组合会被静默丢弃/);
  applyTo(three.env, "swarm");
  await settle();
  assert.equal(three.env.calls.set.length, 0);

  const broken = harness({ pairs: [{ lead: "", worker: "" }, { lead: LEAD, worker: LEAD }] });
  await settle();
  armCell(broken.env, "swarm", "lead");
  choose(broken.env, LEAD);
  const applyBroken = applyButtonOf(broken.env, "swarm");
  assert.equal(applyBroken.disabled, true);
  assert.match(applyBroken.title, /撞号/);
  assert.match(noteTextOf(broken.env, "swarm"), /引擎只认先保存的那一个/);
  assert.match(noteTextOf(broken.env, "swarm"), /另一个组合会被静默丢弃/);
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
  choose(second.env, "清空");
  click(confirmClearButtonOf(second.env, "swarm"));
  applyTo(second.env, "swarm");
  await settle();
  assert.equal(second.env.calls.set.length, 1);
  assert.equal(plainClone(second.env.calls.set[0]).pairs.length, 1);
  assert.match(noteTextOf(second.env, "swarm"), /重复行/);
  assert.match(noteTextOf(second.env, "swarm"), /仍由另一行提供/);
  assert.doesNotMatch(noteTextOf(second.env, "swarm"), /会收到明确的报错/);

  const first = harness({ pairs: [{ lead: LEAD, worker: WORKER }, { lead: LEAD, worker: WORKER }] });
  await settle();
  armCell(first.env, "swarm", "st");
  choose(first.env, "清空");
  click(confirmClearButtonOf(first.env, "swarm"));
  applyTo(first.env, "swarm");
  await settle();
  assert.equal(first.env.calls.set.length, 1);
  assert.equal(plainClone(first.env.calls.set[0]).pairs.length, 1);
  assert.match(noteTextOf(first.env, "swarm"), /由另一行接管/);
  assert.match(noteTextOf(first.env, "swarm"), /仍在线/);
  assert.doesNotMatch(noteTextOf(first.env, "swarm"), /会收到明确的报错/);
});

test("clearing a disabled duplicate lets the later enabled row take over the id (刚注册)", async () => {
  const { env } = harness({
    pairs: [
      { lead: LEAD, worker: WORKER, enabled: false },
      { lead: LEAD, worker: WORKER },
    ],
  });
  await settle();
  armCell(env, "swarm", "st");
  choose(env, "清空");
  assert.match(cellOf(env, "swarm", "arm").textContent, /调用 id 仍由另一行提供/);
  click(confirmClearButtonOf(env, "swarm"));
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 1);
  const payload = plainClone(env.calls.set[0]);
  assert.equal(payload.pairs.length, 1);
  assert.deepEqual(payload.pairs[0], { lead: LEAD, worker: WORKER });
  assert.match(noteTextOf(env, "swarm"), /调用 id 刚注册/);
});

test("clearing the enabled row when the other duplicate is disabled says 调用 id 注销", async () => {
  const { env } = harness({
    pairs: [
      { lead: LEAD, worker: WORKER },
      { lead: LEAD, worker: WORKER, enabled: false },
    ],
  });
  await settle();
  armCell(env, "swarm", "st");
  choose(env, "清空");
  const arm = cellOf(env, "swarm", "arm");
  assert.match(arm.textContent, /调用 id 注销/);
  assert.doesNotMatch(arm.textContent, /仍由另一行提供/);
  click(confirmClearButtonOf(env, "swarm"));
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 1);
  const payload = plainClone(env.calls.set[0]);
  assert.equal(payload.pairs.length, 1);
  assert.equal(payload.pairs[0].enabled, false);
  assert.match(noteTextOf(env, "swarm"), /调用 id 已移除/);
  assert.match(noteTextOf(env, "swarm"), /会收到明确的报错/);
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
  assert.match(env.nodes.get("banner").textContent, /撞号/);
  assert.match(env.nodes.get("banner").textContent, /重新加载（会放弃草稿）/);
  assert.equal(cellOf(env, "swarm", "lead").classList.contains("dirty"), true, "the draft is kept");
});
