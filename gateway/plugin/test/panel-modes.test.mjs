// Behavioural matrix for the 0.26 single-column Swarm ledger: the two-step
// 清空, worker/verifier 〃 follow normalization, the remark 分级 (must/pre/
// should), the no-catalog typer and the empty-Lead guards. Runs panel.js
// against the fake DOM.
import test from "node:test";
import assert from "node:assert/strict";

import { pairComboId } from "../pairs.mjs";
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
  deferred,
  dispatch,
  fireChange,
  fireKey,
  noteTextOf,
  plainClone,
  pointerOver,
  roamOf,
  runPanel,
  settle,
  walk,
} from "./fake-dom.mjs";

const swarmOnly = () => ({ pairs: [{ id: "swarm", lead: LEAD, worker: WORKER }] });
const CALL_ID = "swarm/" + pairComboId(LEAD, WORKER);

// ---- 清空: arm in the list, confirm with a VISIBLE button -------------------

test("清空 arms in the status list and is confirmed by a visible button; the option text never changes", async () => {
  const env = runPanel({
    models: CATALOG,
    options: {
      pairs: [
        { id: "swarm", lead: LEAD, worker: WORKER },
        { lead: "glm/glm-5.3", worker: "glm/glm-5.3" },
      ],
    },
  });
  await settle();
  armCell(env, "swarm", "st");
  const roam = roamOf(env);
  const items = roam.children.map((o) => [o.value, o.textContent]);
  assert.deepEqual(items, [
    ["在线", "在线"],
    ["停用", "停用（保留配置）"],
    ["清空", "清空（移除这个组合）"],
  ]);

  choose(env, "清空");
  const st = cellOf(env, "swarm", "st");
  assert.match(st.textContent, /清空/, "the pending word shows");
  assert.match(st.textContent, /在下方确认。/, "the status cell points at the confirm row instead of repeating it");
  assert.equal(st.classList.contains("dirty"), false, "nothing is staged yet");
  assert.equal(applyButtonOf(env, "swarm").parentNode.hidden, true, "no 应用 while only armed");
  assert.equal(roam.children[2].textContent, "清空（移除这个组合）", "the option keeps its name: the confirm is a button, not a rename");

  // the confirm row is visible with both buttons and carries the full wording
  const yes = confirmClearButtonOf(env, "swarm");
  assert.ok(yes, "a visible 确认清空 button");
  assert.equal(yes.textContent, "确认清空（移除这个组合）");
  assert.ok(cancelClearButtonOf(env, "swarm"), "a visible 取消 button");
  assert.match(cellOf(env, "swarm", "arm").textContent, /点「确认清空」才会移除，点列头「应用」前不会删除/, "the confirm row keeps the full explanation");

  click(yes);
  assert.equal(cellOf(env, "swarm", "st").classList.contains("dirty"), true, "the state cell carries the dot");
  assert.equal(cellOf(env, "swarm", "lead").classList.contains("off"), true, "the whole column is struck");
  assert.equal(applyButtonOf(env, "swarm").parentNode.hidden, false, "应用 appears once staged");
  assert.equal(cellOf(env, "swarm", "lead").classList.contains("ed"), false, "a struck column is not editable…");
  assert.equal(confirmClearButtonOf(env, "swarm"), null, "the confirm row goes away once staged");

  armCell(env, "swarm", "st");
  choose(env, "在线");
  assert.equal(cellOf(env, "swarm", "st").classList.contains("dirty"), false);
  assert.equal(cellOf(env, "swarm", "lead").classList.contains("off"), false, "the column is restored");
  assert.equal(applyButtonOf(env, "swarm").parentNode.hidden, true);

  armCell(env, "swarm", "st");
  choose(env, "清空");
  assert.match(cellOf(env, "swarm", "st").textContent, /在下方确认。/, "armed again");
  click(cancelClearButtonOf(env, "swarm"));
  assert.doesNotMatch(cellOf(env, "swarm", "st").textContent, /在下方确认。/, "取消 leaves nothing staged");
  assert.equal(cellOf(env, "swarm", "st").classList.contains("dirty"), false);

  armCell(env, "swarm", "st");
  choose(env, "停用");
  assert.match(cellOf(env, "swarm", "st").textContent, /停用/);
  assert.equal(cellOf(env, "swarm", "st").classList.contains("dirty"), true, "停用 vs 在线 is a real change");
});

test("清空 on an unsaved column is disabled in the list and explains why instead of silently ignoring", async () => {
  const env = runPanel({ models: CATALOG, options: { pairs: [] } });
  await settle();
  armCell(env, "swarm", "lead");
  choose(env, "glm/glm-5.3");
  armCell(env, "swarm", "st");
  const roam = roamOf(env);
  assert.equal(roam.children[2].value, "清空");
  assert.equal(roam.children[2].disabled, true, "the 清空 option is disabled until the combo is saved");
  choose(env, "清空");
  assert.equal(env.nodes.get("status").textContent, "这个组合还没保存：先选好协调者并点「应用」，保存后才能清空。");
  assert.match(cellOf(env, "swarm", "st").textContent, /还没保存：先点列头「应用」，保存后才能清空/);
  assert.doesNotMatch(cellOf(env, "swarm", "st").textContent, /确认清空/);
  assert.ok(!/点「确认清空」才会移除/.test(cellOf(env, "swarm", "st").textContent), "no confirmation for an unsaved column");
  assert.equal(confirmClearButtonOf(env, "swarm"), null, "no confirm button for an unsaved column");
  assert.match(cellOf(env, "swarm", "st").textContent, /在线/, "the draft is untouched");
});

test("after a new combo is saved, 清空 becomes enabled and asks for confirmation", async () => {
  const env = runPanel({ models: CATALOG, options: { pairs: [{ lead: LEAD, worker: WORKER }] } });
  await settle();
  click(walk(env.nodes.get("combos"), (n) => n.getAttribute && n.getAttribute("data-act") === "add-combo")[0]);
  await settle();
  armCell(env, "swarm", "lead");
  choose(env, "glm/glm-5.3");
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 1);
  armCell(env, "swarm", "st");
  const roam = roamOf(env);
  assert.equal(roam.children[2].value, "清空");
  assert.equal(roam.children[2].disabled, false, "a saved combo can be cleared when another combo remains");
  choose(env, "清空");
  assert.ok(confirmClearButtonOf(env, "swarm"), "the confirm button appears");
});

test("an unsaved stored bad row explains 这一行引擎不接纳 and keeps 清空 disabled until repaired", async () => {
  const env = runPanel({ models: CATALOG, options: { pairs: [{ lead: "", worker: "" }] } });
  await settle();
  let st = cellOf(env, "swarm", "st");
  assert.match(st.textContent, /这一行引擎不接纳/);
  assert.doesNotMatch(st.textContent, /还没保存/);
  armCell(env, "swarm", "lead");
  choose(env, LEAD);
  armCell(env, "swarm", "st");
  st = cellOf(env, "swarm", "st");
  assert.match(st.textContent, /这一行引擎不接纳/);
  assert.doesNotMatch(st.textContent, /还没保存/);
  assert.match(st.textContent, /在线/);
  const roam = roamOf(env);
  assert.equal(roam.children[2].value, "清空");
  assert.equal(roam.children[2].disabled, true, "the broken row still has no saved lead");
});

// ---- 〃 follow ---------------------------------------------------------------

test("worker 〃: same-as-Lead normalizes at once, follows Lead edits (with a flash), and survives the save round-trip", async () => {
  const clock = { value: 100_000 };
  const env = runPanel({
    models: CATALOG,
    clock,
    options: { pairs: [{ id: "swarm", lead: LEAD, worker: "glm/glm-5.3" }] },
  });
  await settle();
  assert.match(cellOf(env, "swarm", "worker").textContent, /glm-5\.3/, "the explicit worker shows");

  armCell(env, "swarm", "worker");
  choose(env, LEAD);
  assert.match(cellOf(env, "swarm", "worker").textContent, /〃/, "same as Lead reads back as 〃");
  assert.match(cellOf(env, "swarm", "worker").textContent, /同协调者/);

  armCell(env, "swarm", "lead");
  choose(env, "glm/glm-5.3");
  const workerV = walk(cellOf(env, "swarm", "worker"), (n) => n.getAttribute && n.getAttribute("aria-label"))[0];
  assert.match(workerV.getAttribute("aria-label"), /现在是 glm\/glm-5\.3/, "the 〃 moved to the new Lead");
  assert.equal(cellOf(env, "swarm", "worker").classList.contains("fl"), true, "the follow flash fired");

  applyTo(env, "swarm");
  await settle();
  const payload = plainClone(env.calls.set[0]);
  assert.equal(payload.pairs[0].worker, "glm/glm-5.3", "follow is stored explicitly");

  const reopened = runPanel({ models: CATALOG, options: { pairs: payload.pairs } });
  await settle();
  assert.match(cellOf(reopened, "swarm", "worker").textContent, /〃/);
  assert.match(cellOf(reopened, "swarm", "worker").textContent, /同协调者/);
});

test("swarm verifier 〃 follows the effective worker; picking the worker's model normalizes to 〃", async () => {
  const env = runPanel({
    models: CATALOG,
    options: { pairs: [{ id: "swarm", lead: LEAD, worker: WORKER }] },
  });
  await settle();
  assert.match(cellOf(env, "swarm", "a").textContent, /〃/);
  assert.match(cellOf(env, "swarm", "a").textContent, /同工人/, "the verifier follows the worker");

  armCell(env, "swarm", "a");
  choose(env, WORKER);
  assert.match(cellOf(env, "swarm", "a").textContent, /〃/, "same as the worker reads back as 〃");

  armCell(env, "swarm", "a");
  choose(env, "glm/glm-5.3");
  assert.match(cellOf(env, "swarm", "a").textContent, /glm-5\.3/);
  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  assert.match(cellOf(env, "swarm", "a").textContent, /〃/, "matching the new worker re-normalizes to 〃");
});

// ---- remarks (must > pre > should) ------------------------------------------

test("must remarks for 停用/上线/移除 fire on registration changes", async () => {
  const clock = { value: 100_000 };
  const env = runPanel({ models: CATALOG, clock, options: swarmOnly() });
  await settle();

  armCell(env, "swarm", "st");
  choose(env, "停用");
  applyTo(env, "swarm");
  await settle();
  assert.match(noteTextOf(env, "swarm"), /调用 id 已停用/);
  assert.ok(
    noteTextOf(env, "swarm").includes(CALL_ID + " 已停用。模型列表会自动更新，它随即从客户端消失；在那之前调用会收到明确的报错。"),
    "the remark names the derived call id",
  );
  clock.value += 1200;

  armCell(env, "swarm", "st");
  choose(env, "在线");
  applyTo(env, "swarm");
  await settle();
  assert.match(noteTextOf(env, "swarm"), /调用 id 刚注册/);
  assert.ok(
    noteTextOf(env, "swarm").includes(CALL_ID + " 已保存。模型列表会自动更新，下一条请求生效；自动刷新完成前，客户端里还看不到它。"),
    "the remark names the derived call id",
  );
  clock.value += 1200;
  // (移除 of the only configured mode is refused by the empty-table guard;
  // that refusal is pinned in panel.test.mjs, not here.)
});

test("a model edit that changes the derived id is a must naming both ids; a same-id edit is a should listing the changed facets", async () => {
  const clock = { value: 100_000 };
  const env = runPanel({
    models: CATALOG,
    clock,
    options: { pairs: [{ id: "swarm", lead: "glm/glm-5.3", worker: "glm/glm-5.3" }] },
  });
  await settle();

  armCell(env, "swarm", "lead");
  choose(env, LEAD);
  applyTo(env, "swarm");
  await settle();
  assert.match(noteTextOf(env, "swarm"), /调用 id 已变更/);
  assert.ok(
    noteTextOf(env, "swarm").includes(
      "swarm/glm-5.3 已移除，swarm/kimi-k31 已保存。模型列表会自动更新，下一条请求生效；自动刷新完成前，客户端里还看不到新 id，旧 id 的调用会收到明确的报错。",
    ),
    "the remark names both the removed and the new call id",
  );
  assert.doesNotMatch(noteTextOf(env, "swarm"), /照常可用/);
  clock.value += 1200;

  // Same short name, another provider: the derived id stays the same, so the
  // model-list facets change in place (a should).
  const sameId = runPanel({
    models: [...CATALOG, { id: "alt/glm-5.3", provider: "alt", model: "glm-5.3", context: 200_000, output: 64_000, input: ["text", "image"] }],
    clock,
    options: { pairs: [{ id: "swarm", lead: "glm/glm-5.3", worker: "glm/glm-5.3" }] },
  });
  await settle();
  armCell(sameId, "swarm", "lead");
  choose(sameId, "alt/glm-5.3");
  applyTo(sameId, "swarm");
  await settle();
  assert.match(noteTextOf(sameId, "swarm"), /清单稍后更新/);
  assert.ok(
    noteTextOf(sameId, "swarm").includes("模型列表里的上下文窗口（131K→200K）、输入模态会自动更新。"),
    "the should lists every changed facet",
  );
  clock.value += 1200;

  // An options-only edit on a fresh column (并发工人 3 -> 4): nothing in the
  // host's list moves, so no remark at all.
  const opts = runPanel({
    models: CATALOG,
    clock,
    options: { pairs: [{ id: "swarm", lead: LEAD, worker: WORKER }] },
  });
  await settle();
  armCell(opts, "swarm", "b");
  choose(opts, "4");
  applyTo(opts, "swarm");
  await settle();
  assert.equal(noteTextOf(opts, "swarm"), "", "an options-only change moves nothing in the host's list");
});

test("pre 待应用 shows while dirty, a pending must is never downgraded, and a copy never touches the remark cell", async () => {
  const clock = { value: 100_000 };
  const env = runPanel({ models: CATALOG, clock, options: swarmOnly() });
  await settle();

  armCell(env, "swarm", "worker");
  choose(env, LEAD);
  assert.match(noteTextOf(env, "swarm"), /待应用/);
  assert.match(noteTextOf(env, "swarm"), /保存会重载插件，正在运行的请求会完成；模型列表会自动更新，下一条请求生效。/);

  click(walk(cellOf(env, "swarm", "id"), (n) => n.getAttribute && n.getAttribute("data-act") === "copy")[0]);
  assert.match(noteTextOf(env, "swarm"), /待应用/);

  // Apply the worker edit (a model change that moves the derived id -> a must).
  applyTo(env, "swarm");
  await settle();
  assert.match(noteTextOf(env, "swarm"), /调用 id 已变更/);
  clock.value += 1200;

  // A pending must (停用) is never downgraded by a later dirty edit.
  armCell(env, "swarm", "st");
  choose(env, "停用");
  applyTo(env, "swarm");
  await settle();
  assert.match(noteTextOf(env, "swarm"), /调用 id 已停用/);
  clock.value += 1200;
  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  assert.match(noteTextOf(env, "swarm"), /调用 id 已停用/, "must is never downgraded to pre");
});

test("changing the model and 停用 in one apply reports the old id removed, not the new id registered", async () => {
  const clock = { value: 100_000 };
  const env = runPanel({ models: CATALOG, clock, options: swarmOnly() });
  await settle();
  armCell(env, "swarm", "lead");
  choose(env, "glm/glm-5.3");
  armCell(env, "swarm", "st");
  choose(env, "停用");
  applyTo(env, "swarm");
  await settle();
  assert.match(noteTextOf(env, "swarm"), /调用 id 已移除/);
  assert.ok(
    noteTextOf(env, "swarm").includes(
      "swarm/kimi-k31+hy4flash 已移除；这一行改成了停用，新组合不会注册。模型列表会自动更新；在那之前调用会收到明确的报错。",
    ),
  );
  assert.doesNotMatch(noteTextOf(env, "swarm"), /刚注册/);
});

test("a model edit while stopped clears the stale 已停用 remark when the id moves", async () => {
  const clock = { value: 100_000 };
  const env = runPanel({ models: CATALOG, clock, options: swarmOnly() });
  await settle();
  armCell(env, "swarm", "st");
  choose(env, "停用");
  applyTo(env, "swarm");
  await settle();
  assert.match(noteTextOf(env, "swarm"), /调用 id 已停用/);
  clock.value += 1200;
  armCell(env, "swarm", "lead");
  choose(env, "glm/glm-5.3");
  applyTo(env, "swarm");
  await settle();
  assert.equal(noteTextOf(env, "swarm"), "", "the old id's remark is dropped once the id changes");
});

test("changing the first duplicate's model keeps the old id served by the twin and only reports the new id", async () => {
  const env = runPanel({
    models: CATALOG,
    options: { pairs: [{ lead: LEAD, worker: WORKER }, { lead: LEAD, worker: WORKER }] },
  });
  await settle();
  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  applyTo(env, "swarm");
  await settle();
  assert.match(noteTextOf(env, "swarm"), /调用 id 刚注册/);
  assert.ok(
    noteTextOf(env, "swarm").includes(
      "swarm/kimi-k31+glm-5.3 已保存。模型列表会自动更新，下一条请求生效；自动刷新完成前，客户端里还看不到它。",
    ),
  );
  assert.doesNotMatch(noteTextOf(env, "swarm"), /已移除/);
});

test("a later id change replaces a pending 刚注册 must instead of keeping the stale id", async () => {
  const clock = { value: 100_000 };
  const env = runPanel({
    models: CATALOG,
    clock,
    options: { pairs: [{ lead: "glm/glm-5.3", worker: "glm/glm-5.3", enabled: false }] },
  });
  await settle();
  armCell(env, "swarm", "st");
  choose(env, "在线");
  applyTo(env, "swarm");
  await settle();
  assert.match(noteTextOf(env, "swarm"), /调用 id 刚注册/);
  clock.value += 1200;
  armCell(env, "swarm", "lead");
  choose(env, LEAD);
  applyTo(env, "swarm");
  await settle();
  assert.match(noteTextOf(env, "swarm"), /调用 id 已变更/);
  assert.doesNotMatch(noteTextOf(env, "swarm"), /刚注册/);
  assert.ok(noteTextOf(env, "swarm").includes("swarm/glm-5.3 已移除，swarm/kimi-k31 已保存。"));
});

// ---- no-catalog -------------------------------------------------------------

test("no-catalog: after the retries the typer takes over; bad ids get the red bar; 重试 reloads the catalog", async () => {
  let loads = 0;
  const env = runPanel({
    options: { pairs: [] },
    scriptLoader: (child, sandbox) => {
      loads += 1;
      if (loads < 3) {
        child.onerror(new Error("404"));
        return;
      }
      sandbox.MAGPIE_SWARM_MODELS = CATALOG;
      child.onload();
    },
  });
  await settle();
  assert.equal(env.nodes.get("banner").hidden, true);

  const broken = runPanel({ options: { pairs: [] } });
  await settle();
  const banner = broken.nodes.get("banner");
  assert.equal(banner.hidden, false);
  assert.equal(banner.getAttribute("role"), "status");
  assert.match(banner.textContent, /模型清单还没生成。点格子直接手填 provider\/model 或路由组名，例如 dumate\/kimi-k31。/);
  assert.match(banner.textContent, /重试/);

  click(cellOf(broken, "swarm", "lead").querySelector(".v"));
  const typer = walk(cellOf(broken, "swarm", "lead"), (n) => n.classList && n.classList.contains("typer"))[0];
  assert.ok(typer, "the roaming text field opened");
  assert.equal(typer.placeholder, "provider/model");
  assert.equal(typer.getAttribute("aria-label"), "Swarm 协调者，写成 provider/model 或路由组名");

  typer.value = "dumate/";
  fireKey(typer, "Enter");
  assert.equal(cellOf(broken, "swarm", "lead").classList.contains("bad"), true, "the red bar is on");
  assert.match(cellOf(broken, "swarm", "lead").textContent, /要写成 provider\/model 或路由组名/);
  assert.equal(applyButtonOf(broken, "swarm").disabled, true);
  assert.equal(applyButtonOf(broken, "swarm").title, "有格子的 id 不是 provider/model 或路由组名");

  for (const selfRef of ["swarm/fusion", "weave/fusion", "fusion/x", "swarm:high[1m]", "weave", "fusion"]) {
    click(cellOf(broken, "swarm", "lead").querySelector(".v"));
    const again = walk(cellOf(broken, "swarm", "lead"), (n) => n.classList && n.classList.contains("typer"))[0];
    again.value = selfRef;
    fireKey(again, "Enter");
    assert.match(cellOf(broken, "swarm", "lead").textContent, /不能指向 swarm 自身/, selfRef);
    assert.equal(applyButtonOf(broken, "swarm").disabled, true, selfRef);
  }

  click(cellOf(broken, "swarm", "lead").querySelector(".v"));
  const bare = walk(cellOf(broken, "swarm", "lead"), (n) => n.classList && n.classList.contains("typer"))[0];
  bare.value = "opus-anywhere";
  fireKey(bare, "Enter");
  assert.equal(cellOf(broken, "swarm", "lead").classList.contains("bad"), false);
  assert.equal(applyButtonOf(broken, "swarm").disabled, false, "a bare routing-group name can be applied");

  click(cellOf(broken, "swarm", "lead").querySelector(".v"));
  const esc = walk(cellOf(broken, "swarm", "lead"), (n) => n.classList && n.classList.contains("typer"))[0];
  esc.value = "glm/glm-5.3";
  fireKey(esc, "Escape");
  assert.match(cellOf(broken, "swarm", "lead").textContent, /opus-anywhere/, "Escape reverts to the committed value, never the typed one");
  assert.doesNotMatch(cellOf(broken, "swarm", "lead").textContent, /glm-5\.3/, "Escape never commits");
});

test("an empty catalog behaves like no catalog (typer + 重试) without the retry ladder, and 重试 restores the list", async () => {
  let loads = 0;
  const env = runPanel({
    options: { pairs: [] },
    scriptLoader: (child, sandbox) => {
      loads += 1;
      sandbox.MAGPIE_SWARM_MODELS = loads === 1 ? [] : CATALOG;
      child.onload();
    },
  });
  await settle();
  assert.equal(loads, 1, "an empty catalog is final: no retry ladder");
  const banner = env.nodes.get("banner");
  assert.equal(banner.hidden, false);
  assert.match(banner.textContent, /模型清单里还没有可用模型。点格子直接手填 provider\/model 或路由组名，例如 dumate\/kimi-k31。/);
  assert.match(banner.textContent, /重试/);
  click(cellOf(env, "swarm", "lead").querySelector(".v"));
  const typer = walk(cellOf(env, "swarm", "lead"), (n) => n.classList && n.classList.contains("typer"))[0];
  assert.ok(typer, "the roaming text field takes over");
  typer.value = "glm/glm-5.3";
  fireKey(typer, "Enter");
  assert.equal(applyButtonOf(env, "swarm").disabled, false);
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 1, "a hand-typed model can be applied");
  click(walk(banner, (n) => n.getAttribute && n.getAttribute("data-act") === "retry-catalog")[0]);
  await settle();
  assert.equal(loads, 2, "重试 reloads the catalog");
  assert.equal(env.nodes.get("banner").hidden, true);
  armCell(env, "swarm", "lead");
  const values = walk(roamOf(env), (n) => n.tagName === "OPTION").map((n) => n.value);
  assert.ok(values.includes("glm/glm-5.3"), "the dropdown is back with the catalog");
});

test("重试 in flight: the banner drops its button, a double click starts no parallel ladder, and the landing repaints", async () => {
  let loads = 0;
  let mode = "fail"; // "fail" | "hold"
  let held = null; // the pending models.js <script> while held
  const env = runPanel({
    options: { pairs: [] },
    scriptLoader: (child, sandbox) => {
      loads += 1;
      if (mode === "hold") {
        held = { child, sandbox };
        return; // never lands until the test releases it
      }
      child.onerror(new Error("404"));
    },
  });
  await settle();
  assert.equal(loads, 5, "the initial ladder ran its 5 attempts");
  const banner = env.nodes.get("banner");
  const retryOf = () => walk(banner, (n) => n.getAttribute && n.getAttribute("data-act") === "retry-catalog")[0] ?? null;
  assert.match(banner.textContent, /模型清单还没生成/);
  assert.ok(retryOf(), "the 重试 button is offered");

  // the first click swaps the button for the in-flight line synchronously
  mode = "hold";
  const stale = retryOf();
  click(stale);
  assert.match(banner.textContent, /正在重试读取模型清单…/, "the in-flight line shows");
  assert.equal(retryOf(), null, "no 重试 button while the retry runs");
  await settle();
  assert.equal(loads, 6, "one retry load started");

  // a double click starts no parallel ladder: the second click hits a detached
  // node, and even forced through the delegated handler with the stale target
  // the in-flight guard swallows it
  click(stale);
  dispatch(env.nodes.app, "click", { target: stale });
  await settle();
  assert.equal(loads, 6, "the in-flight retry swallows the second click");

  // a failed retry restores the original banner with its button
  mode = "fail";
  held.child.onerror(new Error("404"));
  await settle();
  assert.equal(loads, 10, "the failed retry ran its ladder");
  assert.match(banner.textContent, /模型清单还没生成/);
  assert.doesNotMatch(banner.textContent, /正在重试/);
  assert.ok(retryOf(), "the 重试 button is back after the failure");

  // a successful retry hides the banner
  mode = "hold";
  click(retryOf());
  await settle();
  assert.equal(loads, 11);
  assert.match(banner.textContent, /正在重试读取模型清单…/, "in flight again");
  held.sandbox.MAGPIE_SWARM_MODELS = CATALOG;
  held.child.onload();
  await settle();
  assert.equal(loads, 11, "the ladder's first attempt succeeded");
  assert.equal(banner.hidden, true, "the banner clears once the catalog lands");
});

test("reloading after a conflict picks up a new catalog and rebuilds the model list", async () => {
  const store = { pairs: [{ lead: LEAD, worker: WORKER }] };
  let reads = 0;
  let loads = 0;
  const env = runPanel({
    optionsGet: () => {
      reads += 1;
      const snap = JSON.parse(JSON.stringify(store));
      if (reads === 2) snap.pairs[0].workflowOptions = { maxWorkers: 4 };
      return snap;
    },
    optionsSet: () => {},
    scriptLoader: (child, sandbox) => {
      loads += 1;
      sandbox.MAGPIE_SWARM_MODELS =
        loads === 1
          ? CATALOG
          : [...CATALOG, { id: "fresh/new-model", provider: "fresh", model: "new-model", name: "Fresh", context: 0, output: 0, input: ["text"] }];
      child.onload();
    },
  });
  await settle();
  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  applyTo(env, "swarm");
  await settle();
  assert.match(env.nodes.get("banner").textContent, /这个组合在别处发生了变化/);
  click(walk(env.nodes.get("banner"), (n) => n.getAttribute && n.getAttribute("data-act") === "reload")[0]);
  await settle();
  assert.equal(loads, 2, "the reload re-read the catalog");
  armCell(env, "swarm", "lead");
  const values = walk(roamOf(env), (n) => n.tagName === "OPTION").map((n) => n.value);
  assert.ok(values.includes("fresh/new-model"), "the reloaded catalog is offered in the dropdown");
});

test("a model short name with no ASCII identifier characters reports 派生不出调用 id, not 超过 64", async () => {
  const env = runPanel({ options: { pairs: [] } });
  await settle();
  click(cellOf(env, "swarm", "lead").querySelector(".v"));
  const typer = walk(cellOf(env, "swarm", "lead"), (n) => n.classList && n.classList.contains("typer"))[0];
  typer.value = "模型/中文";
  fireKey(typer, "Enter");
  const apply = applyButtonOf(env, "swarm");
  assert.equal(apply.disabled, true);
  assert.match(apply.title, /派生不出调用 id/);
  assert.doesNotMatch(apply.title, /64/);
  const note = noteTextOf(env, "swarm");
  assert.match(note, /派生不出调用 id/);
  assert.doesNotMatch(note, /超过 64/);
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 0);
});

test("empty Lead: hand-clearing the Lead disables 应用 (never writes lead:\"\"), and the status cell stays the 清空 path", async () => {
  const env = runPanel({ options: swarmOnly() });
  await settle(); // no catalog on purpose: the typer is the way to clear a Lead

  click(cellOf(env, "swarm", "lead").querySelector(".v"));
  const typer = walk(cellOf(env, "swarm", "lead"), (n) => n.classList && n.classList.contains("typer"))[0];
  typer.value = "";
  fireKey(typer, "Enter");
  assert.match(cellOf(env, "swarm", "lead").textContent, /选模型/, "the Lead cell is back to the placeholder");
  assert.equal(applyButtonOf(env, "swarm").disabled, true);
  assert.equal(applyButtonOf(env, "swarm").title, "应用前要先选协调者");
  assert.match(noteTextOf(env, "swarm"), /先选协调者/, "the remark says to pick the coordinator first");
  assert.equal(cellOf(env, "swarm", "lead").classList.contains("bad"), false, "empty is not a bad id");
  assert.equal(cellOf(env, "swarm", "worker").classList.contains("ed"), false, "no Lead: the worker cell is not editable");
  assert.equal(cellOf(env, "swarm", "a").classList.contains("ed"), false);
  click(cellOf(env, "swarm", "worker").querySelector(".v"));
  assert.equal(env.nodes.get("status").textContent, "先选协调者，再选工人/验证者。", "clicking a locked cell explains why");

  // With an empty Lead there is nothing to apply: options.set never fires, so
  // a lead:"" pair can never be written. (Clearing the only configured mode is
  // refused by the empty-table guard, pinned in panel.test.mjs.)
  assert.equal(env.calls.set.length, 0, "no save while the Lead is empty");
});

// ---- keyboard arming ----------------------------------------------------------

test("focusin arms the cell and hands focus to the select; the armed cell leaves the tab order", async () => {
  const env = runPanel({ models: CATALOG, options: swarmOnly() });
  await settle();
  const v = cellOf(env, "swarm", "lead").querySelector(".v");
  v.focus();
  const roam = roamOf(env);
  assert.equal(env.activeElement(), roam, "focus moved onto the roaming select");
  assert.equal(roam.parentNode, cellOf(env, "swarm", "lead"), "the select sits on the armed cell");
  assert.equal(roam.getAttribute("aria-label"), "Swarm 协调者");
  const armedV = cellOf(env, "swarm", "lead").querySelector(".v");
  assert.equal(armedV.tabIndex, -1, "Shift+Tab cannot land back on the armed cell");
  assert.equal(cellOf(env, "swarm", "lead").classList.contains("focused"), true, "the armed cell carries the .focused fallback ring class");

  roam.value = "glm/glm-5.3";
  fireChange(roam);
  assert.equal(env.activeElement(), roam, "the change leaves focus on the select");
  assert.equal(cellOf(env, "swarm", "lead").classList.contains("focused"), true, "the change redraw keeps .focused on the armed cell");
  const next = cellOf(env, "swarm", "worker").querySelector(".v");
  next.focus();
  assert.equal(cellOf(env, "swarm", "lead").querySelector(".v").tabIndex, 0, "the previous cell re-enters the tab order");
  assert.equal(cellOf(env, "swarm", "worker").querySelector(".v").tabIndex, -1);
  assert.equal(cellOf(env, "swarm", "lead").classList.contains("focused"), false, "the previous cell drops .focused");
  assert.equal(cellOf(env, "swarm", "worker").classList.contains("focused"), true, "the new cell carries .focused");
});

test("pointer arming does not move the focus (the mouse clicks for itself)", async () => {
  const env = runPanel({ models: CATALOG, options: swarmOnly() });
  await settle();
  pointerOver(cellOf(env, "swarm", "lead").querySelector(".v"));
  assert.equal(roamOf(env).parentNode, cellOf(env, "swarm", "lead"), "armed");
  assert.notEqual(env.activeElement(), roamOf(env), "focus stayed put");
  assert.equal(cellOf(env, "swarm", "lead").classList.contains("focused"), false, "pointer arming does not add the focus ring class");
});

test("catalog: context sizes show one precision (1M, never 1.0M)", async () => {
  const env = runPanel({ models: CATALOG, options: { pairs: [] } });
  await settle();
  armCell(env, "swarm", "lead");
  const texts = walk(roamOf(env), (n) => n.tagName === "OPTION").map((n) => n.textContent);
  assert.ok(texts.includes("kimi-k31 · 1M"), "a whole-million context shows 1M");
  assert.ok(texts.includes("kimi-k3 · 1M"), "1_048_576 rounds to the same 1M, not 1.0M");
  assert.equal(texts.some((t) => /\.\dM/.test(t)), false, `no x.yM tail anywhere (${texts.join(" / ")})`);
});

test("catalog: self-loop providers (swarm, legacy weave/fusion) are never offered", async () => {
  const models = [
    { id: "dumate/kimi-k31", provider: "dumate", model: "kimi-k31", name: "Kimi K3.1", context: 1_000_000, output: 1_000_000, input: ["text"] },
    { id: "swarm/auto", provider: "swarm", model: "auto", name: "Swarm", context: 200_000, output: 8_192, input: ["text"] },
    { id: "weave/auto", provider: "weave", model: "auto", name: "Legacy Weave", context: 200_000, output: 8_192, input: ["text"] },
    { id: "fusion/auto", provider: "fusion", model: "auto", name: "Legacy Fusion", context: 200_000, output: 8_192, input: ["text"] },
  ];
  const env = runPanel({ models, options: { pairs: [] } });
  await settle();
  armCell(env, "swarm", "lead");
  const values = walk(roamOf(env), (n) => n.tagName === "OPTION").map((n) => n.value);
  assert.ok(values.includes("dumate/kimi-k31"), "real models remain offered");
  for (const self of ["swarm/auto", "weave/auto", "fusion/auto"]) {
    assert.equal(values.includes(self), false, self);
  }
});


// ---- typer keyboard/blur paths and invalid verifier -------------------------

test("no-catalog typer: Enter / Space / F2 open it, Enter commits, Escape reverts, blur commits", async () => {
  const env = runPanel({ options: swarmOnly() });
  await settle();
  const leadV = () => cellOf(env, "swarm", "lead").querySelector(".v");
  const typerOf = () => walk(cellOf(env, "swarm", "lead"), (n) => n.classList && n.classList.contains("typer"))[0] || null;

  leadV().focus();
  fireKey(leadV(), "Enter");
  let typer = typerOf();
  assert.ok(typer, "Enter opens the typer");
  assert.equal(env.activeElement(), typer, "the typer takes focus");
  typer.value = "glm/glm-5.3";
  fireKey(typer, "Escape");
  assert.equal(typerOf(), null, "Escape closes the typer");
  assert.doesNotMatch(cellOf(env, "swarm", "lead").textContent, /glm-5\.3/, "Escape never commits");

  fireKey(leadV(), "F2");
  typer = typerOf();
  assert.ok(typer, "F2 opens the typer");
  typer.value = "glm/glm-5.3";
  fireKey(typer, "Enter");
  assert.equal(typerOf(), null, "Enter closes the typer");
  assert.match(cellOf(env, "swarm", "lead").textContent, /glm-5\.3/, "Enter commits");

  const applyBefore = applyButtonOf(env, "swarm");
  fireKey(leadV(), " ");
  typer = typerOf();
  assert.ok(typer, "Space opens the typer");
  typer.value = "dumate/kimi-k3";
  typer.blur();
  assert.equal(typerOf(), null, "blur closes the typer");
  assert.match(cellOf(env, "swarm", "lead").textContent, /kimi-k3/, "blur commits");
  assert.equal(applyButtonOf(env, "swarm"), applyBefore, "the apply button node survives a blur commit (no dead click)");
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 1, "the same apply node saves right after the blur commit");
});

test("an invalid verifierModel disables 应用 with a field-specific must remark", async () => {
  const env = runPanel({ options: swarmOnly() }); // no catalog: the typer is the way in
  await settle();
  click(cellOf(env, "swarm", "a").querySelector(".v"));
  const typer = walk(cellOf(env, "swarm", "a"), (n) => n.classList && n.classList.contains("typer"))[0];
  assert.ok(typer, "the verifier typer opened");
  typer.value = "dumate/";
  fireKey(typer, "Enter");
  const apply = applyButtonOf(env, "swarm");
  assert.equal(apply.disabled, true, "应用 is disabled");
  assert.equal(apply.title, "有格子的 id 不是 provider/model 或路由组名");
  assert.match(noteTextOf(env, "swarm"), /验证者「dumate\/」不是 provider\/model 或路由组名/);
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 0, "nothing written");
});

// ---- conflict vs no-catalog, and the conflict reload frame ------------------

test("a conflict outranks the no-catalog hint, and the conflict reload frame hides the old draft", async () => {
  const store = { pairs: [{ lead: LEAD, worker: WORKER }] };
  let reads = 0;
  const third = deferred();
  const env = runPanel({
    optionsGet: () => {
      reads += 1;
      const snap = JSON.parse(JSON.stringify(store));
      if (reads === 2) snap.pairs[0].workflowOptions = { maxWorkers: 4 }; // changed elsewhere
      if (reads === 3) return third.promise; // hold the reload read
      return snap;
    },
    optionsSet: () => {},
    scriptLoader: (child) => child.onerror(new Error("404")), // the catalog always fails
  });
  await settle(); // the retry ladder ends in NO_CAT
  assert.match(env.nodes.get("banner").textContent, /模型清单还没生成/);

  click(cellOf(env, "swarm", "worker").querySelector(".v"));
  const typer = walk(cellOf(env, "swarm", "worker"), (n) => n.classList && n.classList.contains("typer"))[0];
  assert.ok(typer, "the typer opened for the worker cell");
  typer.value = "glm/glm-5.3";
  fireKey(typer, "Enter");
  applyTo(env, "swarm");
  await settle();

  assert.equal(env.calls.set.length, 0, "the conflicting write was refused");
  const banner = env.nodes.get("banner");
  assert.match(banner.textContent, /这个组合在别处发生了变化/);
  assert.match(banner.textContent, /已拒绝保存，没有覆盖任何改动/);
  const reload = walk(banner, (n) => n.getAttribute && n.getAttribute("data-act") === "reload")[0];
  assert.ok(reload, "the banner offers the reload action");
  assert.equal(reload.textContent, "重新加载（会放弃草稿）");
  assert.equal(
    walk(banner, (n) => n.getAttribute && n.getAttribute("data-act") === "retry-catalog").length,
    0,
    "the no-catalog retry is not the banner action while a conflict stands",
  );

  click(reload);
  await settle(4);
  assert.equal(env.nodes.get("banner").textContent, "正在读取 Swarm 模式与模型清单…");
  assert.equal(noteTextOf(env, "swarm"), "", "the old draft's remark is cleared in the loading frame");
  assert.equal(cellOf(env, "swarm", "nt").parentNode.hidden, true, "the remark row is hidden while loading");
  const t = walk(cellOf(env, "swarm", "id"), (n) => n.classList && n.classList.contains("t"))[0];
  assert.equal(t.textContent, "swarm/…", "the call id shows the loading placeholder");
  assert.equal(cellOf(env, "swarm", "id").classList.contains("dirty"), false, "the old dirty dot is gone");
  const copy = walk(cellOf(env, "swarm", "id"), (n) => n.getAttribute && n.getAttribute("data-act") === "copy")[0];
  assert.equal(copy.disabled, true, "copy is disabled while loading");
  assert.equal(copy.title, "读取完成前还不能复制调用 id");

  third.resolve(JSON.parse(JSON.stringify(store)));
  await settle();
  assert.doesNotMatch(env.nodes.get("banner").textContent, /这个组合在别处发生了变化/, "the conflict is gone after the reload");
  assert.match(env.nodes.get("banner").textContent, /模型清单还没生成/, "the no-catalog hint returns once the conflict clears");
  assert.equal(cellOf(env, "swarm", "worker").textContent.includes("hy4flash"), true, "the reloaded row is shown");
});
