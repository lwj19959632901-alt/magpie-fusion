// The 0.26 Swarm-only panel: the static shell contract, the startup
// scenarios (bridge / handshake / foreign gate / ready signal) and the native
// options save path (apply -> options.get merge -> options.set), including the
// 429 and empty-table guards. Drives panel.js against the fake DOM.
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
  confirmClearButtonOf,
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

const MODES = ["swarm"];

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

test("loading: the call id is visible on the first frame, everything else is a placeholder, no ready signal yet", async () => {
  const gate = deferred();
  const env = runPanel({ models: CATALOG, optionsGet: () => gate.promise });
  await settle(6);
  for (const mode of MODES) {
    const t = walk(cellOf(env, mode, "id"), (n) => n.classList && n.classList.contains("t"))[0];
    assert.equal(t.textContent, "swarm/…", "the call id cell is visible on the first frame (combo not read yet)");
    assert.equal(cellOf(env, mode, "lead").textContent.includes("…"), true, "lead cell is a placeholder");
  }
  assert.equal(env.nodes.get("banner").textContent, "正在读取 Swarm 模式与模型清单…");
  assert.equal(env.documentElement.getAttribute("data-swarm-ready"), null, "loading never sets the ready signal");
  gate.resolve({ pairs: [] });
  await settle();
  assert.equal(env.documentElement.getAttribute("data-swarm-ready"), "1", "the first full paint sets the ready signal");
});

test("bridge missing: the alert banner says to reopen the page, and the ready signal still lands", async () => {
  const env = runPanel({ bridge: false });
  await settle();
  const banner = env.nodes.get("banner");
  assert.equal(banner.hidden, false);
  assert.equal(banner.getAttribute("role"), "alert");
  assert.equal(banner.textContent, "页面桥接未加载。请在 Magpie 窗口里重新打开本页。");
  assert.equal(env.documentElement.getAttribute("data-swarm-ready"), "1");
});

test("handshake failure: 与 Magpie 握手失败 with the reason, ready lands", async () => {
  const env = runPanel({ models: CATALOG, ready: Promise.reject(new Error("boom")) });
  await settle();
  assert.equal(env.nodes.get("banner").textContent, "与 Magpie 握手失败：boom");
  assert.equal(env.nodes.get("banner").getAttribute("role"), "alert");
  assert.equal(env.documentElement.getAttribute("data-swarm-ready"), "1");
});

test("initial options.get failure: the error banner carries 重试加载 and the retry re-runs the load", async () => {
  const gate = { fail: true };
  const env = runPanel({
    models: CATALOG,
    optionsGet: () => (gate.fail ? Promise.reject(new Error("读取被拒")) : Promise.resolve({ pairs: [] })),
  });
  await settle();
  const banner = env.nodes.get("banner");
  assert.equal(banner.textContent, "读取 Swarm 模式失败：读取被拒。重试加载");
  assert.equal(banner.getAttribute("role"), "alert");
  assert.equal(cellOf(env, "swarm", "lead").textContent.includes("不可用"), true, "cells show 不可用");
  assert.equal(env.documentElement.getAttribute("data-swarm-ready"), "1", "a terminal error is still first-paint complete");

  gate.fail = false;
  click(walk(banner, (n) => n.getAttribute && n.getAttribute("data-act") === "retry-load")[0]);
  await settle();
  assert.equal(env.nodes.get("banner").hidden, true, "the banner clears after the retry succeeds");
  assert.equal(cellOf(env, "swarm", "lead").textContent.includes("选模型"), true);
});

test("foreign gate: another provider gets two lines and no writable control; options.set is unreachable", async () => {
  const env = runPanel({ provider: { id: "dumate", name: "DuMate" }, models: CATALOG });
  await settle();
  const foreign = walk(env.nodes.app, (n) => n.classList && n.classList.contains("foreign"))[0];
  assert.ok(foreign, "the foreign note exists");
  assert.equal(foreign.children[0].textContent, "此面板只管理 Swarm 供应商的模式。");
  assert.equal(foreign.children[1].textContent, "在 Magpie 里打开「供应商 → Swarm」，再配置 Swarm。");
  const table = walk(env.nodes.app, (n) => n.tagName === "TABLE")[0];
  assert.equal(table.hidden, true, "the ledger is hidden");
  assert.equal(walk(env.nodes.app, (n) => n.tagName === "BUTTON" && !table.contains(n)).length, 0, "no buttons outside the hidden ledger");
  assert.equal(walk(foreign, (n) => n.tagName === "BUTTON" || (n.getAttribute && n.getAttribute("role") === "button")).length, 0, "no writable control in the note");
  assert.equal(env.calls.set.length, 0, "options.set was never reached");
  assert.equal(env.documentElement.getAttribute("data-swarm-ready"), "1");
});

// ---- the native save path ---------------------------------------------------

test("apply: options.set gets {...current, pairs}, non-pairs keys preserved, canonical fields only", async () => {
  const env = runPanel({
    models: CATALOG,
    options: {
      keep: { nested: "preserve-me" },
      pairs: [
        { id: "swarm", lead: LEAD, worker: WORKER, clientLabel: "acme", leadFallbacks: ["glm/glm-5.3"] },
        { id: "auto", lead: "glm/glm-5.3", worker: "glm/glm-5.3" }, // not a mode row: dropped on apply
      ],
    },
  });
  await settle();
  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  applyTo(env, "swarm");
  await settle();

  assert.equal(env.calls.set.length, 1);
  const payload = plainClone(env.calls.set[0]);
  assert.deepEqual(payload.keep, { nested: "preserve-me" }, "non-pairs keys ride back verbatim");
  assert.equal(payload.pairs.length, 2, "the edited combo plus the untouched other row");
  // The applied column is normalized to the canonical fields: worker explicit
  // (follow), no unknown fields, no name, no id (derived from the models).
  assert.deepEqual(payload.pairs[0], {
    lead: LEAD,
    worker: "glm/glm-5.3",
    workflow: "swarm",
    workflowOptions: { maxWorkers: 3 },
  });
  assert.deepEqual(payload.pairs[1], { id: "auto", lead: "glm/glm-5.3", worker: "glm/glm-5.3" }, "other rows ride along untouched");
  assert.equal(env.nodes.get("status").textContent, "已保存，模型列表会自动更新，下一条请求生效。");
  assert.ok(!/重新获取模型/.test(PANEL_JS), "the panel never asks for a manual model refresh");
});

test("apply guards: double-apply while saving is blocked; 429 keeps the draft and never retries; cooldown 1.1s", async () => {
  const setGate = deferred();
  let setCalls = 0;
  const clock = { value: 100_000 };
  const env = runPanel({
    models: CATALOG,
    clock,
    options: { pairs: [{ id: "swarm", lead: LEAD, worker: WORKER }] },
    optionsSet: () => {
      setCalls += 1;
      return setCalls === 1 ? setGate.promise : undefined;
    },
  });
  await settle();
  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  applyTo(env, "swarm");
  await settle(4);
  assert.match(headOf(env, "swarm").textContent, /应用中…/, "the column shows 应用中…");
  applyTo(env, "swarm");
  await settle(2);
  assert.equal(setCalls, 1, "a second 应用 click during saving is blocked");

  setGate.reject(new Error("429 too many requests: options.set at most once a second"));
  await settle();
  assert.equal(env.nodes.get("status").textContent, "保存太频繁：每秒最多 1 次，请稍后再试。这一列的改动还在。");
  assert.equal(setCalls, 1, "no automatic retry");
  assert.equal(cellOf(env, "swarm", "worker").classList.contains("dirty"), true, "the draft survived");
  assert.ok(applyButtonOf(env, "swarm"), "the column can be applied again");

  clock.value += 1200;
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.nodes.get("status").textContent, "已保存，模型列表会自动更新，下一条请求生效。");
  armCell(env, "swarm", "worker");
  choose(env, WORKER);
  const apply = applyButtonOf(env, "swarm");
  assert.equal(apply.disabled, true, "the cooldown disables 应用");
  assert.equal(apply.title, "每秒最多保存 1 次");
  clock.value += 1200;
  armCell(env, "swarm", "worker");
  choose(env, LEAD);
  assert.equal(applyButtonOf(env, "swarm").disabled, false, "the cooldown lifts");
});

test("empty config: options.pairs missing/[] renders the unconfigured column + the hint; a save never writes []", async () => {
  for (const options of [{}, { pairs: [] }, { pairs: "bogus" }]) {
    const env = runPanel({ models: CATALOG, options });
    await settle();
    assert.equal(env.nodes.get("hint").hidden, false, JSON.stringify(options));
    assert.equal(env.nodes.get("hint").textContent, "Swarm 还没配置。点「选模型」选好协调者与工人，再点列头的「应用」。");
    for (const mode of MODES) {
      assert.equal(cellOf(env, mode, "st").textContent, "未配置");
    }
    assert.equal(env.documentElement.getAttribute("data-swarm-ready"), "1");

    armCell(env, "swarm", "lead");
    choose(env, "glm/glm-5.3");
    applyTo(env, "swarm");
    await settle();
    const payload = plainClone(env.calls.set[0]);
    assert.deepEqual(payload.pairs, [{ lead: "glm/glm-5.3", worker: "glm/glm-5.3", workflow: "swarm", workflowOptions: { maxWorkers: 3 } }]);
    assert.ok(payload.pairs.length > 0, "never writes an empty table");
  }
});

test("all-disabled: an enabled:false row renders struck; applying 在线 drops enabled:false", async () => {
  const env = runPanel({
    models: CATALOG,
    options: { pairs: [{ id: "swarm", lead: LEAD, worker: WORKER, enabled: false }] },
  });
  await settle();
  assert.equal(env.nodes.get("hint").hidden, true, "configured-but-disabled is NOT 'unconfigured'");
  assert.equal(cellOf(env, "swarm", "lead").classList.contains("off"), true, "swarm is struck");
  assert.match(cellOf(env, "swarm", "st").textContent, /停用/);
  armCell(env, "swarm", "st");
  choose(env, "在线");
  applyTo(env, "swarm");
  await settle();
  const payload = plainClone(env.calls.set[0]);
  assert.equal("enabled" in payload.pairs[0], false);
  assert.match(noteTextOf(env, "swarm"), /调用 id 刚注册/);
});

test("clearing the last configured mode is refused and never writes []", async () => {
  const env = runPanel({
    models: CATALOG,
    options: { pairs: [{ id: "swarm", lead: LEAD, worker: WORKER }] },
  });
  await settle();
  armCell(env, "swarm", "st");
  choose(env, "清空");
  click(confirmClearButtonOf(env, "swarm"));
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 0, "options.set never fired");
  assert.equal(
    env.nodes.get("status").textContent,
    "这是最后一个组合：清空会把配置表写空（等于未配置），已拒绝。想让它下线请选「停用」——配置保留，调用 id 注销。"
  );
  assert.match(cellOf(env, "swarm", "st").textContent, /清空/, "the staged 清空 is still there");
});

test("options.pairs rows that fail the admission rule are invisible to the panel (same rule as the engine)", async () => {
  const env = runPanel({
    models: CATALOG,
    options: {
      pairs: [
        { id: "advisor", workflow: "advisor", lead: LEAD, worker: WORKER }, // workflow must be swarm
        { id: "fusion", workflow: "fusion", lead: LEAD, worker: WORKER },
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

test("receipts: the best-effort script loads at startup; a snapshot renders one 最近一次 line under the ledger", async () => {
  const stamps = {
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
  };
  const env = runPanel({ models: CATALOG, options: { pairs: [{ id: "swarm", lead: LEAD, worker: WORKER }] }, receipts: stamps });
  await settle();
  const strip = receiptsElOf(env);
  assert.ok(strip, "#receipts exists");
  assert.equal(strip.hidden, false);
  assert.equal(strip.getAttribute("aria-label"), "最近一次运行");
  const swarm = receiptRowOf(env, "swarm");
  assert.ok(swarm, "swarm row");
  assert.match(swarm.textContent, /^Swarm 最近一次：/);
  assert.match(swarm.textContent, /已完成/);
  assert.match(swarm.textContent, /自动检查全部通过/);
  assert.match(swarm.textContent, /自动检查共 2 项，通过 2 项/);
  assert.match(swarm.textContent, /审查已通过/);
  assert.match(swarm.textContent, /\d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
  assert.doesNotMatch(swarm.textContent, /verification|COMPLETED|phase|verified|accept|checks|goal|summary|sessionKey/);
  for (const mode of MODES) {
    assert.ok(env.scripts.some((src) => src.startsWith(`./.generated/receipt-${mode}.js?t=`)), `${mode} receipt script requested`);
  }
  assert.ok(env.scripts.some((src) => src.startsWith("./.generated/models.js?t=")), "models.js still loads");
  assert.equal(env.documentElement.getAttribute("data-swarm-ready"), "1");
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
      swarm: {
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
  const row = receiptRowOf(env, "swarm");
  assert.match(row.textContent, /Swarm 最近一次：/);
  assert.match(row.textContent, /自动检查有失败项/);
  assert.match(row.textContent, /自动检查共 3 项，通过 2 项/);

  const direct = runPanel({
    models: CATALOG,
    options: {},
    receipts: { swarm: { phase: "DIRECT", verification: "unverified", checks: { total: 0, passed: 0, failed: 0 }, review: null, reworkRounds: 0, updatedAt: "2026-12-23T00:15:00.000Z" } },
  });
  await settle();
  const directRow = receiptRowOf(direct, "swarm");
  assert.match(directRow.textContent, /已答复/);
  assert.doesNotMatch(directRow.textContent, /DIRECT|verification|unverified/);
});

test("receipts: a foreign provider hides the strip", async () => {
  const foreign = runPanel({
    provider: { id: "dumate", name: "DuMate" },
    models: CATALOG,
    receipts: { swarm: { phase: "COMPLETED", verification: "verified", checks: { total: 0, passed: 0, failed: 0 }, review: null, reworkRounds: 0, updatedAt: "2026-12-23T00:15:00.000Z" } },
  });
  await settle();
  assert.equal(receiptsElOf(foreign).hidden, true, "the foreign gate hides the receipt strip");
});