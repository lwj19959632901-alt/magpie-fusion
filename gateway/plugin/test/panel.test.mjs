// The 0.23 Weave panel: the static shell contract, the startup scenarios
// (bridge / handshake / foreign gate / ready signal) and the native options
// save path (apply -> options.get merge -> options.set), including the 429
// and empty-table guards. Drives panel.js against the fake DOM.
//
// Run with: node --test test/*.test.mjs (from gateway/plugin).
import test from "node:test";
import assert from "node:assert/strict";

import {
  CATALOG,
  LEAD,
  PANEL_HTML,
  PANEL_JS,
  WORKER,
  applyButtonOf,
  applyTo,
  armCell,
  cellOf,
  choose,
  click,
  deferred,
  headOf,
  noteTextOf,
  plainClone,
  receiptRowOf,
  receiptsElOf,
  runPanel,
  settle,
  walk,
} from "./fake-dom.mjs";

const MODES = ["fusion", "swarm", "advisor"];

// ---- the static shell contract (§2) ----------------------------------------

test("panel.html: one viewport meta, one relative bridge, one deferred panel.js, no inline script, no data: URLs", () => {
  assert.equal((PANEL_HTML.match(/<meta name="viewport"/g) || []).length, 1, "exactly one viewport meta");
  assert.equal((PANEL_HTML.match(/<script src="_magpie\/bridge\.js"><\/script>/g) || []).length, 1, "exactly one RELATIVE bridge script");
  assert.equal((PANEL_HTML.match(/<script src="panel\.js" defer><\/script>/g) || []).length, 1, "exactly one deferred panel.js");
  const scripts = [...PANEL_HTML.matchAll(/<script\b([^>]*)>/g)];
  assert.equal(scripts.length, 2, "no other script tags");
  for (const [, attrs] of scripts) assert.ok(/\bsrc="/.test(attrs), "every script has a src (no inline script, CSP)");
  const withoutComments = PANEL_HTML.replace(/<!--[\s\S]*?-->/g, "");
  assert.ok(!/data:/.test(withoutComments), "no data: URLs");
  for (const id of ["app", "banner", "hint", "status", "park"]) {
    assert.ok(PANEL_HTML.includes(`id="${id}"`), `the #${id} mount point exists`);
  }
  assert.ok(/<main[^>]+lang="zh-CN"/.test(PANEL_HTML), "<main> is pinned to zh-CN");
  assert.ok(/<p id="status" role="status" aria-live="polite">/.test(PANEL_HTML), "#status is a polite live region");
});

test("panel.js never touches innerHTML and stays a classic script", () => {
  assert.ok(!/\.innerHTML\b/.test(PANEL_JS), "no innerHTML anywhere (external data goes through textContent)");
  assert.ok(!/\binsertAdjacentHTML\b/.test(PANEL_JS));
  assert.ok(!/^\s*(import|export)\s/m.test(PANEL_JS), "classic script, no module syntax");
});

// ---- startup scenarios ------------------------------------------------------

test("loading: the call ids are visible on the first frame, everything else is a placeholder, no ready signal yet", async () => {
  const gate = deferred();
  const env = runPanel({ models: CATALOG, optionsGet: () => gate.promise });
  await settle(6);
  for (const mode of MODES) {
    const t = walk(cellOf(env, mode, "id"), (n) => n.classList && n.classList.contains("t"))[0];
    assert.equal(t.textContent, `weave/${mode}`, `weave/${mode} is plain text on the first frame`);
    assert.equal(cellOf(env, mode, "lead").textContent.includes("…"), true, "lead cell is a placeholder");
  }
  assert.equal(env.nodes.get("banner").textContent, "正在读取 Weave 模式与模型清单…");
  assert.equal(env.documentElement.getAttribute("data-weave-ready"), null, "loading never sets the ready signal");
  gate.resolve({ pairs: [] });
  await settle();
  assert.equal(env.documentElement.getAttribute("data-weave-ready"), "1", "the first full paint sets the ready signal");
});

test("bridge missing: the alert banner says to reopen the page, and the ready signal still lands", async () => {
  const env = runPanel({ bridge: false });
  await settle();
  const banner = env.nodes.get("banner");
  assert.equal(banner.hidden, false);
  assert.equal(banner.getAttribute("role"), "alert");
  assert.equal(banner.textContent, "页面桥接未加载。请在 Magpie 窗口里重新打开本页。");
  assert.equal(env.documentElement.getAttribute("data-weave-ready"), "1");
});

test("handshake failure: 与 Magpie 握手失败 with the reason, ready lands", async () => {
  const env = runPanel({ models: CATALOG, ready: Promise.reject(new Error("boom")) });
  await settle();
  assert.equal(env.nodes.get("banner").textContent, "与 Magpie 握手失败：boom");
  assert.equal(env.nodes.get("banner").getAttribute("role"), "alert");
  assert.equal(env.documentElement.getAttribute("data-weave-ready"), "1");
});

test("initial options.get failure: the error banner carries 重试加载 and the retry re-runs the load", async () => {
  const gate = { fail: true };
  const env = runPanel({
    models: CATALOG,
    optionsGet: () => (gate.fail ? Promise.reject(new Error("读取被拒")) : Promise.resolve({ pairs: [] })),
  });
  await settle();
  const banner = env.nodes.get("banner");
  assert.equal(banner.textContent, "读取 Weave 模式失败：读取被拒。重试加载");
  assert.equal(banner.getAttribute("role"), "alert");
  assert.equal(cellOf(env, "fusion", "lead").textContent.includes("不可用"), true, "cells show 不可用");
  assert.equal(env.documentElement.getAttribute("data-weave-ready"), "1", "a terminal error is still first-paint complete");

  gate.fail = false;
  click(walk(banner, (n) => n.getAttribute && n.getAttribute("data-act") === "retry-load")[0]);
  await settle();
  assert.equal(env.nodes.get("banner").hidden, true, "the banner clears after the retry succeeds");
  assert.equal(cellOf(env, "fusion", "lead").textContent.includes("选模型"), true);
});

test("foreign gate: another provider gets two lines and no writable control; options.set is unreachable", async () => {
  const env = runPanel({ provider: { id: "dumate", name: "DuMate" }, models: CATALOG });
  await settle();
  const foreign = walk(env.nodes.app, (n) => n.classList && n.classList.contains("foreign"))[0];
  assert.ok(foreign, "the foreign note exists");
  assert.equal(foreign.children[0].textContent, "此面板只管理 Weave 供应商的模式。");
  assert.equal(foreign.children[1].textContent, "在 Magpie 里打开「供应商 → Weave」，再配置 Fusion、Swarm 和 Advisor。");
  const table = walk(env.nodes.app, (n) => n.tagName === "TABLE")[0];
  assert.equal(table.hidden, true, "the ledger is hidden");
  assert.equal(walk(env.nodes.app, (n) => n.tagName === "BUTTON" && !table.contains(n)).length, 0, "no buttons outside the hidden ledger");
  assert.equal(walk(foreign, (n) => n.tagName === "BUTTON" || (n.getAttribute && n.getAttribute("role") === "button")).length, 0, "no writable control in the note");
  assert.equal(env.calls.set.length, 0, "options.set was never reached");
  assert.equal(env.documentElement.getAttribute("data-weave-ready"), "1");
});

// ---- the native save path ---------------------------------------------------

test("apply: options.set gets {...current, pairs}, non-pairs keys preserved, fixed order, canonical fields only", async () => {
  const env = runPanel({
    models: CATALOG,
    options: {
      keep: { nested: "preserve-me" },
      pairs: [
        { id: "fusion", lead: LEAD, worker: WORKER, clientLabel: "acme", leadFallbacks: ["glm/glm-5.3"] },
        { id: "swarm", workflow: "swarm", lead: "glm/glm-5.3", worker: "glm/glm-5.3" },
        { id: "auto", lead: "glm/glm-5.3", worker: "glm/glm-5.3" }, // not a mode row: engine-dead, dropped on apply
      ],
    },
  });
  await settle();
  // Advisor is unconfigured; give it a lead and apply just that column.
  armCell(env, "advisor", "lead");
  choose(env, "dumate/kimi-k3");
  applyTo(env, "advisor");
  await settle();

  assert.equal(env.calls.set.length, 1);
  const payload = plainClone(env.calls.set[0]);
  assert.deepEqual(payload.keep, { nested: "preserve-me" }, "non-pairs keys ride back verbatim");
  assert.deepEqual(
    payload.pairs.map((p) => p.id),
    ["fusion", "swarm", "advisor"],
    "fixed fusion/swarm/advisor order; the auto row is dropped, never served"
  );
  // The applied column is normalized to the canonical fields: worker explicit
  // (follow), no unknown fields, no name.
  assert.deepEqual(payload.pairs[2], {
    id: "advisor",
    lead: "dumate/kimi-k3",
    worker: "dumate/kimi-k3",
    workflow: "advisor",
    workflowOptions: { mode: "on_demand" },
  });
  // The untouched columns pass the re-read rows through verbatim (unknown
  // fields on THEM are not the panel's to drop).
  assert.equal(payload.pairs[0].clientLabel, "acme");
  assert.deepEqual(payload.pairs[0].leadFallbacks, ["glm/glm-5.3"]);

  assert.equal(env.nodes.get("status").textContent, "已保存，模型列表会自动更新，下一条请求生效。");
  assert.match(noteTextOf(env, "advisor"), /调用 id 刚注册/);
  assert.match(noteTextOf(env, "advisor"), /模型列表会自动更新，下一条请求生效/);
  assert.ok(!/重新获取模型/.test(PANEL_JS), "the panel never asks for a manual model refresh");
});

test("apply: a clean column adopts the freshest rows; a dirty column keeps its draft (and a cleared column never revives)", async () => {
  const clock = { value: 100_000 };
  const env = runPanel({
    models: CATALOG,
    clock,
    options: {
      pairs: [
        { id: "fusion", lead: LEAD, worker: WORKER },
        { id: "swarm", workflow: "swarm", lead: "glm/glm-5.3", worker: "glm/glm-5.3" },
      ],
    },
  });
  await settle();
  // Make advisor dirty (unapplied), then clear fusion and apply the clear.
  armCell(env, "advisor", "lead");
  choose(env, "dumate/kimi-k3");
  armCell(env, "fusion", "st");
  choose(env, "清空"); // arms the confirmation…
  armCell(env, "fusion", "st");
  choose(env, "清空"); // …the second pick stages it
  applyTo(env, "fusion");
  await settle();
  clock.value += 1200; // the 每秒最多保存 1 次 cooldown
  assert.equal(env.calls.set.length, 1);
  let payload = plainClone(env.calls.set[0]);
  assert.deepEqual(
    payload.pairs.map((p) => p.id),
    ["swarm"],
    "fusion is gone; advisor's unapplied draft was NOT written out"
  );
  assert.match(noteTextOf(env, "fusion"), /调用 id 已移除/);
  // The dirty advisor column kept its draft; swarm's saved state adopted the fresh row.
  assert.equal(cellOf(env, "advisor", "lead").classList.contains("dirty"), true);

  // 复活回归: now apply a swarm edit — fusion must NOT come back.
  armCell(env, "swarm", "worker");
  choose(env, LEAD);
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 2);
  payload = plainClone(env.calls.set[1]);
  assert.deepEqual(
    payload.pairs.map((p) => p.id),
    ["swarm"],
    "fusion stays deleted (loaded[fusion] === null), advisor's earlier draft is still local only"
  );
  assert.equal(payload.pairs[0].worker, LEAD, "the swarm edit went out");
});

test("apply guards: double-apply while saving is blocked; 429 keeps the draft and never retries; cooldown 1.1s", async () => {
  const setGate = deferred();
  let setCalls = 0;
  const clock = { value: 100_000 };
  const env = runPanel({
    models: CATALOG,
    clock,
    options: { pairs: [{ id: "fusion", lead: LEAD, worker: WORKER }] },
    optionsSet: () => {
      setCalls += 1;
      return setCalls === 1 ? setGate.promise : undefined;
    },
  });
  await settle();
  armCell(env, "fusion", "worker");
  choose(env, "glm/glm-5.3");
  applyTo(env, "fusion");
  await settle(4);
  assert.match(headOf(env, "fusion").textContent, /应用中…/, "the column shows 应用中…");
  applyTo(env, "fusion");
  await settle(2);
  assert.equal(setCalls, 1, "a second 应用 click during saving is blocked");

  setGate.reject(new Error("429 too many requests: options.set at most once a second"));
  await settle();
  assert.equal(env.nodes.get("status").textContent, "保存太频繁：每秒最多 1 次，请稍后再试。这一列的改动还在。");
  assert.equal(setCalls, 1, "no automatic retry");
  assert.equal(cellOf(env, "fusion", "worker").classList.contains("dirty"), true, "the draft survived");
  assert.ok(applyButtonOf(env, "fusion"), "the column can be applied again");

  // A successful save cools every 应用 button down for 1.1 s.
  clock.value += 1200;
  applyTo(env, "fusion");
  await settle();
  assert.equal(env.nodes.get("status").textContent, "已保存，模型列表会自动更新，下一条请求生效。");
  armCell(env, "fusion", "worker");
  choose(env, WORKER);
  const apply = applyButtonOf(env, "fusion");
  assert.equal(apply.disabled, true, "the cooldown disables 应用");
  assert.equal(apply.title, "每秒最多保存 1 次");
  clock.value += 1200;
  armCell(env, "fusion", "worker");
  choose(env, LEAD); // the commit repaints with the cooldown expired
  assert.equal(applyButtonOf(env, "fusion").disabled, false, "the cooldown lifts");
});

test("empty config: options.pairs missing/[] renders three unconfigured columns + the hint; a save never writes []", async () => {
  for (const options of [{}, { pairs: [] }, { pairs: "bogus" }]) {
    const env = runPanel({ models: CATALOG, options });
    await settle();
    assert.equal(env.nodes.get("hint").hidden, false, JSON.stringify(options));
    assert.equal(env.nodes.get("hint").textContent, "三个模式都还没配置。点任一列的「选模型」，再点列头的「应用」。");
    for (const mode of MODES) {
      assert.equal(cellOf(env, mode, "st").textContent, "未配置");
    }
    assert.equal(env.documentElement.getAttribute("data-weave-ready"), "1");

    armCell(env, "swarm", "lead");
    choose(env, "glm/glm-5.3");
    applyTo(env, "swarm");
    await settle();
    const payload = plainClone(env.calls.set[0]);
    assert.deepEqual(payload.pairs, [{ id: "swarm", lead: "glm/glm-5.3", worker: "glm/glm-5.3", workflow: "swarm", workflowOptions: { maxWorkers: 3 } }]);
    assert.ok(payload.pairs.length > 0, "never writes an empty table");
  }
});

test("all-disabled: three enabled:false rows render struck; applying keeps enabled:false on the table", async () => {
  const env = runPanel({
    models: CATALOG,
    options: {
      pairs: [
        { id: "fusion", lead: LEAD, worker: WORKER, enabled: false },
        { id: "swarm", workflow: "swarm", lead: "glm/glm-5.3", worker: "glm/glm-5.3", enabled: false },
        { id: "advisor", workflow: "advisor", lead: LEAD, worker: LEAD, enabled: false },
      ],
    },
  });
  await settle();
  assert.equal(env.nodes.get("hint").hidden, true, "configured-but-disabled is NOT 'unconfigured'");
  for (const mode of MODES) {
    assert.equal(cellOf(env, mode, "lead").classList.contains("off"), true, `${mode} is struck`);
    assert.match(cellOf(env, mode, "st").textContent, /停用/);
  }
  // Enable swarm and apply: its row loses enabled:false, the other two keep it.
  armCell(env, "swarm", "st");
  choose(env, "在线");
  applyTo(env, "swarm");
  await settle();
  const payload = plainClone(env.calls.set[0]);
  assert.equal(payload.pairs[0].enabled, false);
  assert.equal("enabled" in payload.pairs[1], false);
  assert.equal(payload.pairs[2].enabled, false);
  assert.match(noteTextOf(env, "swarm"), /调用 id 刚注册/);
});

test("clearing the last configured mode is refused and never writes []", async () => {
  const env = runPanel({
    models: CATALOG,
    options: { pairs: [{ id: "fusion", lead: LEAD, worker: WORKER }] },
  });
  await settle();
  armCell(env, "fusion", "st");
  choose(env, "清空");
  armCell(env, "fusion", "st");
  choose(env, "清空");
  applyTo(env, "fusion");
  await settle();
  assert.equal(env.calls.set.length, 0, "options.set never fired");
  assert.equal(
    env.nodes.get("status").textContent,
    "这是最后一个已配置的模式：清空会把配置表写空（等于未配置），已拒绝。想让它下线请选「停用」——配置保留，调用 id 注销。"
  );
  assert.match(cellOf(env, "fusion", "st").textContent, /清空/, "the staged 清空 is still there");
});

test("options.pairs rows that fail the admission rule are invisible to the panel (same rule as the engine)", async () => {
  const env = runPanel({
    models: CATALOG,
    options: {
      pairs: [
        { id: "auto", lead: LEAD, worker: WORKER }, // legacy id
        { id: "swarm", lead: LEAD, worker: WORKER }, // no workflow -> fusion material, not swarm
        { id: "advisor", workflow: "swarm", lead: LEAD, worker: WORKER }, // workflow contradicts the id
      ],
    },
  });
  await settle();
  for (const mode of MODES) {
    assert.equal(cellOf(env, mode, "st").textContent, "未配置", `${mode} shows unconfigured`);
  }
  assert.equal(env.nodes.get("hint").hidden, false);
});

// ---- the latest-run receipt strip ------------------------------------------

test("receipts: three best-effort scripts load at startup; a snapshot renders one 最近一次 line per mode under the ledger", async () => {
  const stamps = {
    fusion: {
      schemaVersion: 1,
      mode: "fusion",
      phase: "COMPLETED",
      verification: "verified",
      checks: { total: 2, passed: 2, failed: 0 },
      review: "accept",
      reworkRounds: 0,
      updatedAt: "2026-12-23T00:15:00.000Z",
    },
    swarm: {
      schemaVersion: 1,
      mode: "swarm",
      phase: "PAUSED",
      verification: "unverified",
      checks: { total: 0, passed: 0, failed: 0 },
      review: "rework",
      reworkRounds: 2,
      updatedAt: "2026-12-22T08:05:00.000Z",
    },
  };
  const env = runPanel({ models: CATALOG, options: { pairs: [{ id: "fusion", lead: LEAD, worker: WORKER }] }, receipts: stamps });
  await settle();
  const strip = receiptsElOf(env);
  assert.ok(strip, "#receipts exists");
  assert.equal(strip.hidden, false);
  assert.equal(strip.getAttribute("aria-label"), "最近一次运行");
  const fusion = receiptRowOf(env, "fusion");
  assert.ok(fusion, "fusion row");
  assert.match(fusion.textContent, /^Fusion 最近一次：/);
  assert.match(fusion.textContent, /已完成/);
  assert.match(fusion.textContent, /自动检查全部通过/);
  assert.match(fusion.textContent, /自动检查共 2 项，通过 2 项/);
  assert.match(fusion.textContent, /审查已通过/);
  assert.match(fusion.textContent, /\d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
  assert.doesNotMatch(fusion.textContent, /verification|COMPLETED|phase|verified|accept|checks|goal|summary|sessionKey/);
  const swarm = receiptRowOf(env, "swarm");
  assert.match(swarm.textContent, /已暂停/);
  assert.match(swarm.textContent, /已要求返工/);
  assert.match(swarm.textContent, /返工 2 轮/);
  assert.equal(receiptRowOf(env, "advisor"), null, "a mode without a snapshot has no row");
  for (const mode of MODES) {
    assert.ok(env.scripts.some((src) => src.startsWith(`./.generated/receipt-${mode}.js?t=`)), `${mode} receipt script requested`);
  }
  assert.ok(env.scripts.some((src) => src.startsWith("./.generated/models.js?t=")), "models.js still loads");
  assert.equal(env.documentElement.getAttribute("data-weave-ready"), "1");
});

test("receipts: no snapshots -> the strip stays hidden; a failed check snapshot summarizes the failure", async () => {
  const none = runPanel({ models: CATALOG, options: {} });
  await settle();
  assert.equal(receiptsElOf(none).hidden, true);
  assert.equal(walk(receiptsElOf(none), (n) => n.classList && n.classList.contains("rcpt-row")).length, 0);

  const env = runPanel({
    models: CATALOG,
    options: {},
    receipts: {
      advisor: {
        phase: "COMPLETED",
        verification: "failed",
        checks: { total: 3, passed: 2, failed: 1 },
        review: null,
        reworkRounds: 0,
        updatedAt: "2026-12-23T00:15:00.000Z",
      },
    },
  });
  await settle();
  const row = receiptRowOf(env, "advisor");
  assert.match(row.textContent, /Advisor 最近一次：/);
  assert.match(row.textContent, /自动检查有失败项/);
  assert.match(row.textContent, /自动检查共 3 项，通过 2 项/);
  assert.equal(receiptRowOf(env, "fusion"), null);
  assert.equal(receiptRowOf(env, "swarm"), null);

  const direct = runPanel({
    models: CATALOG,
    options: {},
    receipts: { fusion: { phase: "DIRECT", verification: "unverified", checks: { total: 0, passed: 0, failed: 0 }, review: null, reworkRounds: 0, updatedAt: "2026-12-23T00:15:00.000Z" } },
  });
  await settle();
  const directRow = receiptRowOf(direct, "fusion");
  assert.match(directRow.textContent, /已答复/);
  assert.doesNotMatch(directRow.textContent, /DIRECT|verification|unverified/);
});

test("receipts: a foreign provider hides the strip", async () => {
  const foreign = runPanel({
    provider: { id: "dumate", name: "DuMate" },
    models: CATALOG,
    receipts: { fusion: { phase: "COMPLETED", verification: "verified", checks: { total: 0, passed: 0, failed: 0 }, review: null, reworkRounds: 0, updatedAt: "2026-12-23T00:15:00.000Z" } },
  });
  await settle();
  assert.equal(receiptsElOf(foreign).hidden, true, "the foreign gate hides the receipt strip");
});
