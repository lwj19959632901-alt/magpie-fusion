// Multi-combo management (0.29.0): the combo strip above the ledger — one
// chip per configured swarm combo (derived call id label), the selected chip
// is the combo the single ledger edits, ＋ 新建组合 opens a pending empty
// combo, 清空 removes the selected combo when another remains. Drives
// panel.js against the fake DOM.
import test from "node:test";
import assert from "node:assert/strict";

import {
  CATALOG,
  LEAD,
  WORKER,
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
  runPanel,
  settle,
  walk,
} from "./fake-dom.mjs";

const comboChips = (env) =>
  walk(env.nodes.get("combos"), (n) => n.getAttribute && n.getAttribute("data-act") === "pick-combo");
const addComboButton = (env) =>
  walk(env.nodes.get("combos"), (n) => n.getAttribute && n.getAttribute("data-act") === "add-combo")[0] || null;

test("combo strip: one chip per configured combo, the selected chip is the edited combo, a click switches", async () => {
  const env = runPanel({
    models: CATALOG,
    options: {
      pairs: [
        { lead: "glm/glm-5.3", worker: "glm/glm-5.3" },
        { lead: LEAD, worker: WORKER },
      ],
    },
  });
  await settle();
  const strip = env.nodes.get("combos");
  assert.ok(strip, "#combos exists");
  assert.equal(strip.hidden, false);
  assert.equal(strip.getAttribute("aria-label"), "组合");
  let chips = comboChips(env);
  assert.equal(chips.length, 2, "two combo chips, no pending chip while an existing combo is selected");
  assert.equal(chips[0].getAttribute("aria-pressed"), "true");
  assert.equal(chips[1].getAttribute("aria-pressed"), "false");
  assert.match(chips[0].textContent, /glm-5\.3/);
  assert.match(chips[1].textContent, /kimi-k31/);
  assert.equal(chips[0].getAttribute("title"), "swarm/glm-5.3");
  assert.equal(cellOf(env, "swarm", "lead").textContent.includes("glm-5.3"), true, "the editor shows the first combo");

  click(chips[1]);
  await settle();
  assert.equal(cellOf(env, "swarm", "lead").textContent.includes("kimi-k31"), true, "the editor switched to the second combo");
  chips = comboChips(env);
  assert.equal(chips[1].getAttribute("aria-pressed"), "true");
  assert.equal(chips[0].getAttribute("aria-pressed"), "false");
});

test("add combo: ＋ 新建组合 opens an empty draft; apply appends the new pair and leaves the existing one alone", async () => {
  const env = runPanel({
    models: CATALOG,
    options: { pairs: [{ lead: LEAD, worker: WORKER }] },
  });
  await settle();
  const add = addComboButton(env);
  assert.ok(add, "the 新建组合 button exists");
  assert.match(add.textContent, /新建组合/);
  click(add);
  await settle();
  assert.equal(cellOf(env, "swarm", "lead").textContent.includes("选模型"), true, "the new combo starts empty");
  assert.equal(comboChips(env).length, 2, "the pending new-combo chip appears");
  assert.equal(comboChips(env)[1].getAttribute("aria-pressed"), "true");

  armCell(env, "swarm", "lead");
  choose(env, "glm/glm-5.3");
  applyTo(env, "swarm");
  await settle();
  const payload = plainClone(env.calls.set[0]);
  assert.equal(payload.pairs.length, 2);
  assert.deepEqual(payload.pairs[0], { lead: LEAD, worker: WORKER }, "the existing combo is untouched");
  assert.deepEqual(payload.pairs[1], {
    lead: "glm/glm-5.3",
    worker: "glm/glm-5.3",
    workflowOptions: { maxWorkers: 3 },
  });
  assert.deepEqual(comboChips(env).map((c) => c.getAttribute("aria-pressed")), ["false", "true"], "the applied new combo is selected");
});

test("combo switching and 新建 are refused while the draft has unsaved edits", async () => {
  const env = runPanel({
    models: CATALOG,
    options: {
      pairs: [
        { lead: LEAD, worker: WORKER },
        { lead: "glm/glm-5.3", worker: "glm/glm-5.3" },
      ],
    },
  });
  await settle();
  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  click(comboChips(env)[1]);
  await settle();
  assert.equal(env.nodes.get("status").textContent, "当前组合有未应用的改动：先点「应用」或「还原」，再切换组合。");
  assert.equal(cellOf(env, "swarm", "lead").textContent.includes("kimi-k31"), true, "still editing the first combo");
  click(addComboButton(env));
  await settle();
  assert.equal(env.nodes.get("status").textContent, "当前组合有未应用的改动：先点「应用」或「还原」，再新建组合。");
});

test("combo switching and 新建 answer on the status line while a save is in flight", async () => {
  const setGate = deferred();
  const env = runPanel({
    models: CATALOG,
    options: {
      pairs: [
        { lead: LEAD, worker: WORKER },
        { lead: "glm/glm-5.3", worker: "glm/glm-5.3" },
      ],
    },
    optionsSet: () => setGate.promise,
  });
  await settle();
  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  applyTo(env, "swarm");
  await settle(4);
  click(comboChips(env)[1]);
  await settle();
  assert.equal(env.nodes.get("status").textContent, "正在保存，请稍候再切换组合。", "the chip click is answered, not swallowed");
  assert.equal(cellOf(env, "swarm", "lead").textContent.includes("kimi-k31"), true, "still editing the first combo");
  click(addComboButton(env));
  await settle();
  assert.equal(env.nodes.get("status").textContent, "正在保存，请稍候再新建组合。");
  setGate.resolve();
  await settle();
  assert.equal(env.nodes.get("status").textContent, "已保存，模型列表会自动更新，下一条请求生效。", "the save lands and overwrites the hint");
});

test("清空 a combo removes only that combo when another remains; the last one is still refused", async () => {
  const env = runPanel({
    models: CATALOG,
    options: {
      pairs: [
        { lead: LEAD, worker: WORKER },
        { lead: "glm/glm-5.3", worker: "glm/glm-5.3" },
      ],
    },
  });
  await settle();
  armCell(env, "swarm", "st");
  choose(env, "清空");
  click(confirmClearButtonOf(env, "swarm"));
  applyTo(env, "swarm");
  await settle();
  const payload = plainClone(env.calls.set[0]);
  assert.equal(payload.pairs.length, 1);
  assert.deepEqual(payload.pairs[0], { lead: "glm/glm-5.3", worker: "glm/glm-5.3" }, "the other combo survives");
  assert.equal(comboChips(env).length, 1, "the removed combo chip is gone");
  assert.equal(cellOf(env, "swarm", "lead").textContent.includes("glm-5.3"), true, "the editor now shows the remaining combo");
});


test("the selected chip follows the draft derived id and the call id row carries a dirty dot", async () => {
  const env = runPanel({
    models: CATALOG,
    options: {
      pairs: [
        { lead: LEAD, worker: WORKER },
        { lead: "glm/glm-5.3", worker: "glm/glm-5.3" },
      ],
    },
  });
  await settle();
  let chips = comboChips(env);
  assert.equal(chips[0].getAttribute("title"), "swarm/kimi-k31+hy4flash");
  assert.equal(chips[0].classList.contains("dirty"), false, "a clean chip carries no dirty dot");
  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  chips = comboChips(env);
  assert.match(chips[0].textContent, /kimi-k31\+glm-5\.3/, "the selected chip shows the draft derived id");
  assert.equal(chips[0].getAttribute("title"), "swarm/kimi-k31+glm-5.3（已改，未应用）");
  assert.equal(chips[0].getAttribute("aria-pressed"), "true");
  assert.equal(chips[0].classList.contains("dirty"), true, "the selected chip carries the dirty dot while the draft is unapplied");
  assert.equal(chips[1].classList.contains("dirty"), false, "an untouched chip stays clean");
  assert.equal(chips[1].getAttribute("title"), "swarm/glm-5.3", "unselected chips keep the saved label");
  const idCell = cellOf(env, "swarm", "id");
  assert.equal(idCell.classList.contains("dirty"), true, "the call id row carries the dirty dot");
  assert.match(idCell.textContent, /swarm\/kimi-k31\+glm-5\.3/);
});

test("a stored row with no derivable id shows a 未配置 chip", async () => {
  const env = runPanel({ models: CATALOG, options: { pairs: [{ lead: "", worker: "" }] } });
  await settle();
  const chips = comboChips(env);
  assert.equal(chips.length, 1);
  assert.equal(chips[0].textContent, "未配置");
  assert.equal(chips[0].getAttribute("title"), "swarm/未配置");
});

test("a draft that derives no id keeps the saved chip label with the dirty dot (not 未配置)", async () => {
  // No catalog on purpose: the typer is the way to hand-clear the Lead.
  const env = runPanel({ options: { pairs: [{ lead: LEAD, worker: WORKER }] } });
  await settle();
  click(cellOf(env, "swarm", "lead").querySelector(".v"));
  const typer = walk(cellOf(env, "swarm", "lead"), (n) => n.classList && n.classList.contains("typer"))[0];
  typer.value = "";
  fireKey(typer, "Enter");
  const chips = comboChips(env);
  assert.equal(chips.length, 1);
  assert.equal(chips[0].textContent, "kimi-k31+hy4flash", "the chip falls back to the saved derived id");
  assert.equal(chips[0].classList.contains("dirty"), true, "the dirty dot marks the unapplied draft");
  assert.equal(chips[0].getAttribute("title"), "swarm/kimi-k31+hy4flash（已改，未应用）");
  assert.doesNotMatch(chips[0].textContent, /未配置/, "未配置 is reserved for a row that never had an id");
});

test("the combo section pointer counts the combos (点选切换 only when another combo exists)", async () => {
  const secXOf = (env) => walk(env.nodes.get("combos"), (n) => n.classList && n.classList.contains("sec-x"))[0];
  const two = runPanel({
    models: CATALOG,
    options: {
      pairs: [
        { lead: LEAD, worker: WORKER },
        { lead: "glm/glm-5.3", worker: "glm/glm-5.3" },
      ],
    },
  });
  await settle();
  assert.equal(secXOf(two).textContent, "共 2 个组合，点选切换");
  const one = runPanel({ models: CATALOG, options: { pairs: [{ lead: LEAD, worker: WORKER }] } });
  await settle();
  assert.equal(secXOf(one).textContent, "共 1 个组合", "a single combo has nothing to switch to");
  const none = runPanel({ models: CATALOG, options: { pairs: [] } });
  await settle();
  assert.equal(secXOf(none).textContent, "还没有组合");
});

test("while the pending new combo is selected, ＋ 新建组合 is not offered", async () => {
  const env = runPanel({ models: CATALOG, options: { pairs: [{ lead: LEAD, worker: WORKER }] } });
  await settle();
  assert.ok(addComboButton(env), "the button exists on a saved combo");
  click(addComboButton(env));
  await settle();
  assert.equal(addComboButton(env), null, "no dead 新建组合 button in the pending state");
  assert.equal(comboChips(env).length, 2, "the pending chip is shown");
});

test("clearing a combo keeps the 调用 id 已移除 remark for the combo now shown", async () => {
  const env = runPanel({
    models: CATALOG,
    options: {
      pairs: [
        { lead: LEAD, worker: WORKER },
        { lead: "glm/glm-5.3", worker: "glm/glm-5.3" },
      ],
    },
  });
  await settle();
  armCell(env, "swarm", "st");
  choose(env, "清空");
  click(confirmClearButtonOf(env, "swarm"));
  applyTo(env, "swarm");
  await settle();
  assert.match(noteTextOf(env, "swarm"), /调用 id 已移除/);
  assert.match(noteTextOf(env, "swarm"), /swarm\/kimi-k31\+hy4flash 的配置已删除/);
  assert.match(cellOf(env, "swarm", "lead").textContent, /glm-5\.3/, "the editor shows the remaining combo");
});

test("reloading after a conflict keeps the selected combo when its derived id survives", async () => {
  const store = {
    pairs: [
      { lead: LEAD, worker: WORKER },
      { lead: "glm/glm-5.3", worker: "glm/glm-5.3" },
    ],
  };
  let reads = 0;
  const env = runPanel({
    models: CATALOG,
    optionsGet: () => {
      reads += 1;
      const snap = JSON.parse(JSON.stringify(store));
      if (reads === 2) snap.pairs[1].workflowOptions = { maxWorkers: 4 }; // same id, changed content
      return snap;
    },
    optionsSet: () => {},
  });
  await settle();
  const chips = () => walk(env.nodes.get("combos"), (n) => n.getAttribute && n.getAttribute("data-act") === "pick-combo");
  click(chips()[1]);
  await settle();
  assert.equal(chips()[1].getAttribute("aria-pressed"), "true");
  armCell(env, "swarm", "b");
  choose(env, "4");
  applyTo(env, "swarm");
  await settle();
  assert.match(env.nodes.get("banner").textContent, /这个组合在别处发生了变化/);
  click(walk(env.nodes.get("banner"), (n) => n.getAttribute && n.getAttribute("data-act") === "reload")[0]);
  await settle();
  const after = chips();
  assert.equal(after.length, 2);
  assert.equal(after[1].getAttribute("aria-pressed"), "true", "the reload keeps the second combo selected");
  assert.match(cellOf(env, "swarm", "lead").textContent, /glm-5\.3/);
});

test("duplicate combo chips are marked 重复 with a title naming the earlier row, and the mark follows the draft", async () => {
  const env = runPanel({
    models: CATALOG,
    options: { pairs: [{ lead: LEAD, worker: WORKER }, { lead: LEAD, worker: WORKER }] },
  });
  await settle();
  let chips = comboChips(env);
  assert.equal(chips[0].getAttribute("title"), "swarm/kimi-k31+hy4flash", "a kept chip keeps its exact title");
  assert.doesNotMatch(chips[0].textContent, /重复/);
  assert.match(chips[1].textContent, / · 重复/);
  assert.match(chips[1].getAttribute("title"), /第 2 条重复，引擎只认更早的第一条；这一行会被引擎丢弃/);
  assert.match(chips[1].getAttribute("aria-label"), /重复/);

  // Editing the shadowed duplicate to a unique model clears its mark.
  click(chips[1]);
  await settle();
  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  chips = comboChips(env);
  assert.doesNotMatch(chips[1].textContent, /重复/);
  assert.equal(chips[1].getAttribute("title"), "swarm/kimi-k31+glm-5.3（已改，未应用）");

  // A disabled first row still shadows the enabled duplicate; the stopped chip itself is not marked.
  const stopped = runPanel({
    models: CATALOG,
    options: { pairs: [{ lead: LEAD, worker: WORKER, enabled: false }, { lead: LEAD, worker: WORKER }] },
  });
  await settle();
  const stoppedChips = comboChips(stopped);
  assert.doesNotMatch(stoppedChips[0].textContent, /重复/);
  assert.match(stoppedChips[1].textContent, / · 重复/);

  // The pending new combo that would collide with an existing combo is marked too.
  const pending = runPanel({ models: CATALOG, options: { pairs: [{ lead: LEAD, worker: LEAD }] } });
  await settle();
  click(addComboButton(pending));
  await settle();
  armCell(pending, "swarm", "lead");
  choose(pending, LEAD);
  const pchip = comboChips(pending)[1];
  assert.match(pchip.textContent, / · 重复/);
  assert.match(pchip.getAttribute("title"), /第 2 条重复，引擎只认更早的第一条；这一行会被引擎丢弃/);
});

test("an unselected chip carries its 停用 / 需修复 state word (text, title, aria-label); the selected chip does not", async () => {
  const env = runPanel({
    models: CATALOG,
    options: {
      pairs: [
        { lead: LEAD, worker: WORKER },
        { lead: "glm/glm-5.3", worker: "glm/glm-5.3", enabled: false },
        { lead: "dumate/m1", worker: "dumate/m2", enabled: "yes" }, // non-boolean: the engine drops the row
        { lead: "dumate/m3", worker: "dumate/m4", workflowOptions: "nope" }, // bad options container
      ],
    },
  });
  await settle();
  const chips = comboChips(env);
  assert.equal(chips.length, 4);
  assert.equal(chips[0].getAttribute("title"), "swarm/kimi-k31+hy4flash", "the selected chip shows no state word (its 状态 cell owns it)");
  assert.doesNotMatch(chips[0].textContent, /停用|需修复/);

  assert.match(chips[1].textContent, / · 停用$/);
  assert.equal(chips[1].getAttribute("title"), "swarm/glm-5.3 · 已停用");
  assert.match(chips[1].getAttribute("aria-label"), /（已停用）/);

  assert.match(chips[2].textContent, / · 需修复$/);
  assert.equal(chips[2].getAttribute("title"), "swarm/m1+m2 · 需修复");
  assert.match(chips[2].getAttribute("aria-label"), /（需修复）/);

  assert.match(chips[3].textContent, / · 需修复$/);
  assert.equal(chips[3].getAttribute("title"), "swarm/m3+m4 · 需修复");
  assert.match(chips[3].getAttribute("aria-label"), /（需修复）/);
});

test("the strip repaints when a reload only turns another combo's workflowOptions bad (sig covers the state word)", async () => {
  const store = {
    pairs: [
      { lead: LEAD, worker: WORKER },
      { lead: "glm/glm-5.3", worker: "glm/glm-5.3" },
    ],
  };
  let reads = 0;
  const env = runPanel({
    models: CATALOG,
    optionsGet: () => {
      reads += 1;
      const snap = JSON.parse(JSON.stringify(store));
      if (reads >= 2) {
        snap.pairs[0].workflowOptions = "nope"; // the OTHER combo turns bad: same lead/worker/enabled
        snap.pairs[1].workflowOptions = { maxWorkers: 4 }; // the edited combo moved: the write must refuse
      }
      return snap;
    },
    optionsSet: () => {},
  });
  await settle();
  const chips = () => walk(env.nodes.get("combos"), (n) => n.getAttribute && n.getAttribute("data-act") === "pick-combo");
  assert.doesNotMatch(chips()[0].textContent, /需修复/, "clean before the reload");

  click(chips()[1]);
  await settle();
  armCell(env, "swarm", "b");
  choose(env, "4");
  applyTo(env, "swarm");
  await settle();
  assert.match(env.nodes.get("banner").textContent, /这个组合在别处发生了变化/);
  click(walk(env.nodes.get("banner"), (n) => n.getAttribute && n.getAttribute("data-act") === "reload")[0]);
  await settle();
  const after = chips();
  assert.equal(after.length, 2);
  assert.equal(after[1].getAttribute("aria-pressed"), "true", "the reload keeps the second combo selected");
  assert.match(after[0].textContent, / · 需修复/, "the unselected chip picked up the bad-options word");
  assert.equal(after[0].getAttribute("title"), "swarm/kimi-k31+hy4flash · 需修复");
});

test("新建组合 moves focus to the pending chip, and a strip rebuild puts it back on the new chip", async () => {
  const env = runPanel({ models: CATALOG, options: { pairs: [{ lead: LEAD, worker: WORKER }] } });
  await settle();
  const add = addComboButton(env);
  add.focus();
  click(add);
  await settle();
  let chip = env.activeElement();
  assert.equal(chip.getAttribute("data-fk"), "combo-pending");
  assert.equal(chip.getAttribute("data-idx"), "1");
  assert.equal(comboChips(env).length, 2);

  // A draft edit changes the pending label -> the strip rebuilds -> focus returns to the new pending chip.
  armCell(env, "swarm", "lead");
  choose(env, "glm/glm-5.3");
  const again = env.activeElement();
  assert.notEqual(again, chip, "the strip was rebuilt");
  assert.equal(again.getAttribute("data-fk"), "combo-pending");
  assert.equal(again.getAttribute("data-idx"), "1");
  assert.match(again.textContent, /glm-5\.3/);
});
