// The write path (0.30): a fresh snapshot before every apply, rows located by
// the id derived from their SAVED models, concurrent edits refused instead of
// silently overwritten, engine-known workflowOptions carried through whole,
// the admission rules enforced before the write, and the 429 wording narrowed
// to what the host actually says. Drives panel.js against the fake DOM.
import test from "node:test";
import assert from "node:assert/strict";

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
  fireKey,
  noteTextOf,
  plainClone,
  receiptRowOf,
  runPanel,
  settle,
  walk,
} from "./fake-dom.mjs";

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
  const status = env.nodes.get("status").textContent;
  assert.match(status, /这个组合在别处被改过了/);
  assert.match(status, /已拒绝保存，没有覆盖任何改动/);
  assert.match(status, /重新加载（会放弃草稿）/);
  assert.equal(cellOf(env, "swarm", "worker").classList.contains("dirty"), true, "the draft is kept");
  assert.ok(applyButtonOf(env, "swarm"), "the column can still be applied after a reload");

  const banner = env.nodes.get("banner");
  assert.equal(banner.hidden, false);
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
  assert.match(env.nodes.get("status").textContent, /这个组合在别处被删掉了/);
  assert.match(env.nodes.get("status").textContent, /重新加载（会放弃草稿）/);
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
  armCell(env, "swarm", "lead");
  choose(env, LEAD);
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 1);
  const payload = plainClone(env.calls.set[0]);
  assert.equal(payload.pairs.length, 1, "the broken row was repaired, not appended next to itself");
  assert.deepEqual(payload.pairs[0], { lead: LEAD, worker: LEAD, workflow: "swarm", workflowOptions: { maxWorkers: 3 } });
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

test("clearing the last swarm combo is refused even when foreign rows remain in the table", async () => {
  const { env } = harness({
    pairs: [{ lead: LEAD, worker: WORKER }, { id: "auto", workflow: "advisor", lead: "x/y", worker: "x/y" }],
  });
  await settle();
  armCell(env, "swarm", "st");
  choose(env, "清空");
  click(walk(env.body, (n) => n.getAttribute && n.getAttribute("data-act") === "confirm-clear")[0]);
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 0, "a table with zero swarm rows is never written");
  assert.equal(
    env.nodes.get("status").textContent,
    "这是最后一个组合：清空会把配置表写空（等于未配置），已拒绝。想让它下线请选「停用」——配置保留，调用 id 注销。",
  );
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
  assert.deepEqual(payload.pairs[2], { lead: "glm/glm-5.3", worker: "glm/glm-5.3", workflow: "swarm", workflowOptions: { maxWorkers: 3 } });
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
