// Behavioural matrix for the 0.23 ledger: the two-step 清空, worker/verifier
// 〃 follow normalization, the remark分级 (must/pre/should), the no-catalog
// typer and the empty-Lead guards. Runs panel.js against the fake DOM.
//
// Run with: node --test test/*.test.mjs (from gateway/plugin).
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

const fusionOnly = () => ({ pairs: [{ id: "fusion", lead: LEAD, worker: WORKER }] });

// ---- 清空: the two-step confirmation ----------------------------------------

test("清空 is a same-spot second pick: arm, confirm text, then a staged clear; picking another word cancels", async () => {
  const env = runPanel({ models: CATALOG, options: fusionOnly() });
  await settle();
  armCell(env, "fusion", "st");
  const roam = roamOf(env);
  const items = roam.children.map((o) => [o.value, o.textContent]);
  assert.deepEqual(items, [
    ["在线", "在线"],
    ["停用", "停用（保留配置）"],
    ["清空", "清空（移除这个模式）"],
  ]);

  choose(env, "清空");
  const st = cellOf(env, "fusion", "st");
  assert.match(st.textContent, /清空/, "the pending word shows");
  assert.match(st.textContent, /再选一次「确认清空（移除这个模式）」暂存；选其它词取消。/, "the pending explanation shows");
  assert.equal(st.classList.contains("dirty"), false, "nothing is staged yet");
  assert.equal(applyButtonOf(env, "fusion"), null, "no 应用 while only armed");
  // The same list's third item now reads 确认清空…
  assert.equal(roam.children[2].textContent, "确认清空（移除这个模式）");

  choose(env, "清空"); // the second pick of the same item stages it
  assert.equal(cellOf(env, "fusion", "st").classList.contains("dirty"), true, "the state cell carries the dot");
  assert.equal(cellOf(env, "fusion", "lead").classList.contains("off"), true, "the whole column is struck");
  assert.ok(applyButtonOf(env, "fusion"), "应用 appears once staged");
  assert.equal(cellOf(env, "fusion", "lead").classList.contains("ed"), false, "a struck column is not editable…");

  // …but the status cell stays clickable: picking 在线 cancels the staged clear.
  armCell(env, "fusion", "st");
  choose(env, "在线");
  assert.equal(cellOf(env, "fusion", "st").classList.contains("dirty"), false);
  assert.equal(cellOf(env, "fusion", "lead").classList.contains("off"), false, "the column is restored");
  assert.equal(applyButtonOf(env, "fusion"), null);

  // Arming and then picking 停用 cancels the arm and applies the new word.
  armCell(env, "fusion", "st");
  choose(env, "清空");
  assert.match(cellOf(env, "fusion", "st").textContent, /再选一次/, "armed again");
  armCell(env, "fusion", "st");
  choose(env, "停用");
  assert.match(cellOf(env, "fusion", "st").textContent, /停用/);
  assert.equal(cellOf(env, "fusion", "st").classList.contains("dirty"), true, "停用 vs 在线 is a real change");
});

test("清空 on an unsaved column is a no-op (there is nothing to remove)", async () => {
  const env = runPanel({ models: CATALOG, options: { pairs: [] } });
  await settle();
  // Give swarm a lead so the status cell becomes clickable, then pick 清空.
  armCell(env, "swarm", "lead");
  choose(env, "glm/glm-5.3");
  armCell(env, "swarm", "st");
  choose(env, "清空");
  assert.ok(!/再选一次/.test(cellOf(env, "swarm", "st").textContent), "no confirmation for an unsaved column");
  assert.match(cellOf(env, "swarm", "st").textContent, /在线/, "the draft is untouched");
});

// ---- 〃 follow ---------------------------------------------------------------

test("worker 〃: same-as-Lead normalizes at once, follows Lead edits (with a flash), and survives the save round-trip", async () => {
  const clock = { value: 100_000 };
  const env = runPanel({
    models: CATALOG,
    clock,
    options: { pairs: [{ id: "fusion", lead: LEAD, worker: "glm/glm-5.3" }] },
  });
  await settle();
  assert.match(cellOf(env, "fusion", "worker").textContent, /glm-5\.3/, "the explicit worker shows");

  // Pick the Lead's own model in the worker list: normalized to 〃 at once.
  armCell(env, "fusion", "worker");
  choose(env, LEAD);
  assert.match(cellOf(env, "fusion", "worker").textContent, /〃/, "same as Lead reads back as 〃");
  assert.match(cellOf(env, "fusion", "worker").textContent, /同 Lead/);

  // Edit the Lead: the 〃 follows, and the cell flashes.
  armCell(env, "fusion", "lead");
  choose(env, "glm/glm-5.3");
  const workerV = walk(cellOf(env, "fusion", "worker"), (n) => n.getAttribute && n.getAttribute("aria-label"))[0];
  assert.match(workerV.getAttribute("aria-label"), /现在是 glm\/glm-5\.3/, "the 〃 moved to the new Lead");
  assert.equal(cellOf(env, "fusion", "worker").classList.contains("fl"), true, "the follow flash fired");

  // The save writes worker explicitly (worker === lead)…
  applyTo(env, "fusion");
  await settle();
  const payload = plainClone(env.calls.set[0]);
  assert.equal(payload.pairs[0].worker, "glm/glm-5.3", "follow is stored explicitly");

  // …and a reopen reads worker === lead back as 〃 (follow is not frozen).
  const reopened = runPanel({ models: CATALOG, options: { pairs: payload.pairs } });
  await settle();
  assert.match(cellOf(reopened, "fusion", "worker").textContent, /〃/);
  assert.match(cellOf(reopened, "fusion", "worker").textContent, /同 Lead/);
});

test("swarm verifier 〃 follows the effective worker; picking the worker's model normalizes to 〃", async () => {
  const env = runPanel({
    models: CATALOG,
    options: { pairs: [{ id: "swarm", workflow: "swarm", lead: LEAD, worker: WORKER }] },
  });
  await settle();
  assert.match(cellOf(env, "swarm", "a").textContent, /〃/);
  assert.match(cellOf(env, "swarm", "a").textContent, /同工人/, "the verifier follows the worker");

  armCell(env, "swarm", "a");
  choose(env, WORKER); // the effective worker's own model: normalized to 〃
  assert.match(cellOf(env, "swarm", "a").textContent, /〃/, "same as the worker reads back as 〃");

  // An explicit verifier survives; a worker edit it matches flips it back to 〃.
  armCell(env, "swarm", "a");
  choose(env, "glm/glm-5.3");
  assert.match(cellOf(env, "swarm", "a").textContent, /glm-5\.3/);
  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3"); // now the verifier equals the new worker
  assert.match(cellOf(env, "swarm", "a").textContent, /〃/, "matching the new worker re-normalizes to 〃");
});

// ---- remarks (must > pre > should) ------------------------------------------

test("must remarks for 停用/上线/移除 fire on registration changes", async () => {
  const clock = { value: 100_000 };
  const env = runPanel({ models: CATALOG, clock, options: fusionOnly() });
  await settle();

  // 停用: park fusion (registered -> disabled).
  armCell(env, "fusion", "st");
  choose(env, "停用");
  applyTo(env, "fusion");
  await settle();
  assert.match(noteTextOf(env, "fusion"), /调用 id 已停用/);
  assert.match(noteTextOf(env, "fusion"), /weave\/fusion 已停用。模型列表会自动更新，它随即从客户端消失；在那之前调用会收到明确的报错。/);
  clock.value += 1200;

  // 上线 again: enable it back (disabled -> registered).
  armCell(env, "fusion", "st");
  choose(env, "在线");
  applyTo(env, "fusion");
  await settle();
  assert.match(noteTextOf(env, "fusion"), /调用 id 刚注册/);
  assert.match(noteTextOf(env, "fusion"), /weave\/fusion 已保存。模型列表会自动更新，下一条请求生效；自动刷新完成前，客户端里还看不到它。/);
  clock.value += 1200;

  // 移除: 清空 swarm (registered -> gone).
  armCell(env, "swarm", "lead");
  choose(env, "glm/glm-5.3");
  applyTo(env, "swarm");
  await settle();
  clock.value += 1200;
  armCell(env, "swarm", "st");
  choose(env, "清空");
  armCell(env, "swarm", "st");
  choose(env, "清空");
  applyTo(env, "swarm");
  await settle();
  assert.match(noteTextOf(env, "swarm"), /调用 id 已移除/);
  assert.match(noteTextOf(env, "swarm"), /weave\/swarm 的配置已删除。模型列表会自动更新；在那之前调用会收到明确的报错。/);
});

test("a model-only edit is a should listing the changed facets; an options-only edit leaves no remark", async () => {
  const clock = { value: 100_000 };
  const env = runPanel({
    models: CATALOG,
    clock,
    options: {
      pairs: [
        { id: "fusion", lead: "glm/glm-5.3", worker: "glm/glm-5.3" },
        { id: "advisor", workflow: "advisor", lead: LEAD, worker: WORKER, workflowOptions: { mode: "on_demand" } },
      ],
    },
  });
  await settle();

  // A model-only edit on the online fusion column (glm 131K -> kimi-k31 1M).
  armCell(env, "fusion", "lead");
  choose(env, LEAD);
  applyTo(env, "fusion");
  await settle();
  assert.match(noteTextOf(env, "fusion"), /清单稍后更新/);
  assert.match(noteTextOf(env, "fusion"), /显示名、上下文窗口（131K→1M）、输入模态会自动更新/, "the should lists every changed facet");
  clock.value += 1200;

  // An options-only edit (advisor 审阅方式 -> 定期审阅): nothing in the host's
  // list moves, so no remark at all.
  armCell(env, "advisor", "a");
  choose(env, "proactive");
  applyTo(env, "advisor");
  await settle();
  assert.equal(noteTextOf(env, "advisor"), "", "an options-only change moves nothing in the host's list");
});

test("pre 待应用 shows while dirty, a pending must is never downgraded, and a copy never touches the remark cell", async () => {
  const clock = { value: 100_000 };
  const env = runPanel({ models: CATALOG, clock, options: fusionOnly() });
  await settle();

  // Dirty: the pre remark explains the per-column apply.
  armCell(env, "fusion", "worker");
  choose(env, LEAD);
  assert.match(noteTextOf(env, "fusion"), /待应用/);
  assert.match(noteTextOf(env, "fusion"), /保存会重载插件，正在运行的请求会完成；模型列表会自动更新，下一条请求生效。/);

  // Copying the id does not disturb the remark cell.
  click(walk(cellOf(env, "fusion", "id"), (n) => n.getAttribute && n.getAttribute("data-act") === "copy")[0]);
  assert.match(noteTextOf(env, "fusion"), /待应用/);

  // Register swarm (a pending must): an edit does not replace it with pre…
  armCell(env, "swarm", "lead");
  choose(env, "glm/glm-5.3");
  applyTo(env, "swarm");
  await settle();
  assert.match(noteTextOf(env, "swarm"), /调用 id 刚注册/);
  clock.value += 1200;
  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  assert.match(noteTextOf(env, "swarm"), /调用 id 刚注册/, "must is never downgraded to pre");
  // …and applying the edit (a model change -> a should) keeps the must too.
  armCell(env, "swarm", "lead");
  choose(env, LEAD);
  applyTo(env, "swarm");
  await settle();
  assert.match(noteTextOf(env, "swarm"), /调用 id 刚注册/, "must is never downgraded to should either");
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
      sandbox.MAGPIE_FUSION_MODELS = CATALOG;
      child.onload();
    },
  });
  await settle();
  // Two of five attempts failed, then the catalog landed: no banner, normal cells.
  assert.equal(env.nodes.get("banner").hidden, true);

  // A permanent failure: typer mode.
  const broken = runPanel({ options: { pairs: [] } });
  await settle();
  const banner = broken.nodes.get("banner");
  assert.equal(banner.hidden, false);
  assert.equal(banner.getAttribute("role"), "status");
  assert.match(banner.textContent, /模型清单还没生成。点格子直接手填 provider\/model 或路由组名，例如 dumate\/kimi-k31。/);
  assert.match(banner.textContent, /重试/);

  // Clicking a model cell opens the typer, not the select.
  click(cellOf(broken, "fusion", "lead").querySelector(".v"));
  const typer = walk(cellOf(broken, "fusion", "lead"), (n) => n.classList && n.classList.contains("typer"))[0];
  assert.ok(typer, "the roaming text field opened");
  assert.equal(typer.placeholder, "provider/model");
  assert.equal(typer.getAttribute("aria-label"), "Fusion Lead，写成 provider/model 或路由组名");

  // A malformed slash id: red bar + disabled 应用 with the bad-id title.
  typer.value = "dumate/";
  fireKey(typer, "Enter");
  assert.equal(cellOf(broken, "fusion", "lead").classList.contains("bad"), true, "the red bar is on");
  assert.match(cellOf(broken, "fusion", "lead").textContent, /要写成 provider\/model 或路由组名/);
  assert.equal(applyButtonOf(broken, "fusion").disabled, true);
  assert.equal(applyButtonOf(broken, "fusion").title, "有格子的 id 不是 provider/model 或路由组名");

  // A weave self-ref is rejected with its own wording.
  click(cellOf(broken, "fusion", "lead").querySelector(".v"));
  const again = walk(cellOf(broken, "fusion", "lead"), (n) => n.classList && n.classList.contains("typer"))[0];
  again.value = "weave/fusion";
  fireKey(again, "Enter");
  assert.match(cellOf(broken, "fusion", "lead").textContent, /不能指向 weave 自身/);
  assert.equal(applyButtonOf(broken, "fusion").disabled, true);

  // A bare routing-group name is fine.
  click(cellOf(broken, "fusion", "lead").querySelector(".v"));
  const bare = walk(cellOf(broken, "fusion", "lead"), (n) => n.classList && n.classList.contains("typer"))[0];
  bare.value = "opus-anywhere";
  fireKey(bare, "Enter");
  assert.equal(cellOf(broken, "fusion", "lead").classList.contains("bad"), false);
  assert.equal(applyButtonOf(broken, "fusion").disabled, false, "a bare routing-group name can be applied");

  // Escape abandons the edit.
  click(cellOf(broken, "swarm", "lead").querySelector(".v"));
  const esc = walk(cellOf(broken, "swarm", "lead"), (n) => n.classList && n.classList.contains("typer"))[0];
  esc.value = "glm/glm-5.3";
  fireKey(esc, "Escape");
  assert.match(cellOf(broken, "swarm", "lead").textContent, /选模型/, "Escape never commits");
});

test("empty Lead: hand-clearing the Lead disables 应用 (never writes lead:\"\"), and the status cell stays the 清空 path", async () => {
  const env = runPanel({
    options: {
      pairs: [
        { id: "fusion", lead: LEAD, worker: WORKER },
        { id: "swarm", workflow: "swarm", lead: "glm/glm-5.3", worker: "glm/glm-5.3" },
      ],
    },
  });
  await settle(); // no catalog on purpose: the typer is the way to clear a Lead

  // The worker cell is not editable while there is no Lead.
  click(cellOf(env, "fusion", "lead").querySelector(".v"));
  const typer = walk(cellOf(env, "fusion", "lead"), (n) => n.classList && n.classList.contains("typer"))[0];
  typer.value = "";
  fireKey(typer, "Enter");
  assert.match(cellOf(env, "fusion", "lead").textContent, /选模型/, "the Lead cell is back to the placeholder");
  assert.equal(applyButtonOf(env, "fusion").disabled, true);
  assert.equal(applyButtonOf(env, "fusion").title, "应用前要先选 Lead");
  assert.equal(cellOf(env, "fusion", "lead").classList.contains("bad"), false, "empty is not a bad id");
  assert.equal(cellOf(env, "fusion", "worker").classList.contains("ed"), false, "no Lead: the worker cell is not editable");
  assert.equal(cellOf(env, "fusion", "a").classList.contains("ed"), false);

  // The status cell stays clickable: stage 清空 and apply — fusion is removed.
  armCell(env, "fusion", "st");
  choose(env, "清空");
  armCell(env, "fusion", "st");
  choose(env, "清空");
  applyTo(env, "fusion");
  await settle();
  const payload = plainClone(env.calls.set[0]);
  assert.deepEqual(
    payload.pairs.map((p) => p.id),
    ["swarm"],
    "the 清空 path wrote fusion out — never a lead:\"\" pair"
  );
});

// ---- keyboard arming ----------------------------------------------------------

test("focusin arms the cell and hands focus to the select; the armed cell leaves the tab order", async () => {
  const env = runPanel({ models: CATALOG, options: fusionOnly() });
  await settle();
  const v = cellOf(env, "fusion", "lead").querySelector(".v");
  v.focus(); // the browser would fire focusin; the harness dispatches it in focus()
  const roam = roamOf(env);
  assert.equal(env.activeElement(), roam, "focus moved onto the roaming select");
  assert.equal(roam.parentNode, cellOf(env, "fusion", "lead"), "the select sits on the armed cell");
  assert.equal(roam.getAttribute("aria-label"), "Fusion Lead");
  const armedV = cellOf(env, "fusion", "lead").querySelector(".v");
  assert.equal(armedV.tabIndex, -1, "Shift+Tab cannot land back on the armed cell");

  // A change keeps the focus on the select; arming the next cell restores the tab stop.
  roam.value = "glm/glm-5.3";
  fireChange(roam);
  assert.equal(env.activeElement(), roam, "the change leaves focus on the select");
  const next = cellOf(env, "fusion", "worker").querySelector(".v");
  next.focus();
  assert.equal(cellOf(env, "fusion", "lead").querySelector(".v").tabIndex, 0, "the previous cell re-enters the tab order");
  assert.equal(cellOf(env, "fusion", "worker").querySelector(".v").tabIndex, -1);
});

test("pointer arming does not move the focus (the mouse clicks for itself)", async () => {
  const env = runPanel({ models: CATALOG, options: fusionOnly() });
  await settle();
  pointerOver(cellOf(env, "fusion", "lead").querySelector(".v"));
  assert.equal(roamOf(env).parentNode, cellOf(env, "fusion", "lead"), "armed");
  assert.notEqual(env.activeElement(), roamOf(env), "focus stayed put");
});
