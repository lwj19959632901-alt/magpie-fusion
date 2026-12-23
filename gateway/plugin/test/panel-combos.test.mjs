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
    workflow: "swarm",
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
