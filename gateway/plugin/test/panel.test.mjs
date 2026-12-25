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
  updatesBodyOf,
  updatesElOf,
  updatesHeaderOf,
  updatesOpenButtonOf,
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
    const copy = walk(cellOf(env, mode, "id"), (n) => n.getAttribute && n.getAttribute("data-act") === "copy")[0];
    assert.equal(copy.disabled, true, "copy is disabled while loading");
    assert.equal(copy.title, "读取完成前还不能复制调用 id");
    assert.equal(walk(copy, (n) => n.tagName === "SVG").length, 0, "a disabled copy carries no icon");
    const st = cellOf(env, mode, "st");
    const stCap = walk(st, (n) => n.classList && n.classList.contains("cap"))[0];
    assert.equal(stCap && stCap.textContent, "状态", "the loading state cell keeps its 状态 caption like every other row");
    const stValue = walk(st, (n) => n.classList && n.classList.contains("m"))[0];
    assert.equal(stValue && stValue.textContent, "…", "the loading state cell is a captioned placeholder, not a bare strip");
  }
  assert.equal(env.nodes.get("banner").textContent, "正在读取 Swarm 模式与模型清单…");
  assert.equal(env.documentElement.getAttribute("data-swarm-ready"), null, "loading never sets the ready signal");
  const loadingLedger = walk(env.nodes.app, (n) => n.tagName === "SECTION" && n.getAttribute("aria-label") === "当前组合")[0];
  const loadingSecX = walk(loadingLedger, (n) => n.classList && n.classList.contains("sec-x"))[0];
  assert.equal(loadingSecX.hidden, true, "the 当前组合 pointer is hidden while every cell is a placeholder");
  gate.resolve({ pairs: [] });
  await settle();
  assert.equal(env.documentElement.getAttribute("data-swarm-ready"), "1", "the first full paint sets the ready signal");
  assert.equal(loadingSecX.hidden, false, "the 当前组合 pointer returns once the load lands");
  const settledCopy = walk(cellOf(env, MODES[0], "id"), (n) => n.getAttribute && n.getAttribute("data-act") === "copy")[0];
  assert.equal(settledCopy.disabled, true);
  assert.equal(settledCopy.title, "先选协调者并点「应用」，才有可复制的调用 id", "the loading title does not stick after load");
  assert.equal(walk(settledCopy, (n) => n.tagName === "SVG").length, 0, "an unconfigured copy carries no icon either");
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

test("handshake failure: 与 Magpie 握手失败 with the reason, ready lands, ledger never renders", async () => {
  const env = runPanel({ models: CATALOG, ready: Promise.reject(new Error("boom")) });
  await settle();
  assert.equal(env.nodes.get("banner").textContent, "与 Magpie 握手失败：boom。请重新打开本页。");
  assert.equal(env.nodes.get("banner").getAttribute("role"), "alert");
  assert.equal(env.documentElement.getAttribute("data-swarm-ready"), "1");
  const ledger = walk(env.nodes.app, (n) => n.tagName === "SECTION" && n.getAttribute("aria-label") === "当前组合")[0];
  assert.equal(ledger.hidden, true, "the ledger stays hidden on a failed handshake");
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
  const failedSt = cellOf(env, "swarm", "st");
  assert.equal(failedSt.textContent.includes("不可用"), true, "the state cell shows 不可用 after a failed read");
  const failedStCap = walk(failedSt, (n) => n.classList && n.classList.contains("cap"))[0];
  assert.equal(failedStCap && failedStCap.textContent, "状态", "the failed state cell keeps its 状态 caption");
  const failedLedger = walk(env.nodes.app, (n) => n.tagName === "SECTION" && n.getAttribute("aria-label") === "当前组合")[0];
  const failedSecX = walk(failedLedger, (n) => n.classList && n.classList.contains("sec-x"))[0];
  assert.equal(failedSecX.hidden, true, "the 当前组合 pointer stays hidden on a failed read");
  const failedCopy = walk(cellOf(env, "swarm", "id"), (n) => n.getAttribute && n.getAttribute("data-act") === "copy")[0];
  assert.equal(failedCopy.disabled, true);
  assert.equal(failedCopy.title, "读取失败，暂时不能复制调用 id");
  assert.equal(walk(failedCopy, (n) => n.tagName === "SVG").length, 0, "a failed copy carries no icon");
  assert.equal(env.documentElement.getAttribute("data-swarm-ready"), "1", "a terminal error is still first-paint complete");

  gate.fail = false;
  click(walk(banner, (n) => n.getAttribute && n.getAttribute("data-act") === "retry-load")[0]);
  await settle();
  assert.equal(env.nodes.get("banner").hidden, true, "the banner clears after the retry succeeds");
  assert.equal(cellOf(env, "swarm", "lead").textContent.includes("选模型"), true);
  assert.equal(failedSecX.hidden, false, "the 当前组合 pointer returns after the retry");
});

test("foreign gate: another provider gets two lines only; the whole ledger and its controls are hidden", async () => {
  const env = runPanel({ provider: { id: "dumate", name: "DuMate" }, models: CATALOG });
  await settle();
  const foreign = walk(env.nodes.app, (n) => n.classList && n.classList.contains("foreign"))[0];
  assert.ok(foreign, "the foreign note exists");
  assert.equal(foreign.children.length, 2, "only the two lines");
  assert.equal(foreign.children[0].textContent, "此面板只管理 Swarm 供应商的模式。");
  assert.equal(foreign.children[1].textContent, "在 Magpie 里打开「供应商 → Swarm」，再配置 Swarm。");
  const table = walk(env.nodes.app, (n) => n.tagName === "TABLE")[0];
  assert.equal(table.hidden, true, "the ledger is hidden");
  const ledger = walk(env.nodes.app, (n) => n.tagName === "SECTION" && n.getAttribute("aria-label") === "当前组合")[0];
  assert.equal(ledger.hidden, true, "the 当前组合 section is hidden");
  assert.equal(env.nodes.get("combos").hidden, true, "the combo strip is hidden");
  assert.equal(env.nodes.get("hint").hidden, true, "the hint is hidden");
  assert.equal(env.nodes.get("status").hidden, true, "the status line is hidden");
  assert.equal(receiptsElOf(env).hidden, true, "the receipt strip is hidden");
  const help = walk(env.nodes.app, (n) => n.tagName === "SECTION" && n.getAttribute("aria-label") === "说明")[0];
  assert.equal(help.hidden, true, "the 说明 section is hidden");
  assert.equal(walk(env.nodes.app, (n) => n.tagName === "BUTTON" && !table.contains(n)).length, 0, "no buttons outside the hidden ledger");
  assert.equal(walk(foreign, (n) => n.tagName === "BUTTON" || (n.getAttribute && n.getAttribute("role") === "button")).length, 0, "no writable control in the note");
  assert.equal(env.calls.get, 0, "options.get was never reached");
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
    assert.equal(env.nodes.get("hint").textContent, "Swarm 还没配置。先选协调者，再选工人/验证者，选好后点列头的「应用」。");
    for (const mode of MODES) {
      assert.equal(cellOf(env, mode, "st").textContent, "状态未配置");
      const cap = walk(cellOf(env, mode, "st"), (n) => n.classList && n.classList.contains("cap"))[0];
      assert.equal(cap.textContent, "状态", "the empty state cell keeps its 状态 caption");
    }
    assert.equal(env.documentElement.getAttribute("data-swarm-ready"), "1");

    armCell(env, "swarm", "lead");
    choose(env, "glm/glm-5.3");
    applyTo(env, "swarm");
    await settle();
    const payload = plainClone(env.calls.set[0]);
    assert.deepEqual(payload.pairs, [{ lead: "glm/glm-5.3", worker: "glm/glm-5.3", workflowOptions: { maxWorkers: 3 } }]);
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

test("clearing the last configured mode is refused at the list step, before confirming or writing", async () => {
  const env = runPanel({
    models: CATALOG,
    options: { pairs: [{ id: "swarm", lead: LEAD, worker: WORKER }] },
  });
  await settle();
  armCell(env, "swarm", "st");
  choose(env, "清空");
  assert.equal(env.nodes.get("status").textContent, "这是最后一个组合，清空会被拒，请改用停用。");
  assert.equal(confirmClearButtonOf(env, "swarm"), null, "the last combo never offers a confirm button");
  const armRow = cellOf(env, "swarm", "arm");
  assert.equal(armRow.parentNode.hidden, true, "the arm row stays hidden");
  assert.doesNotMatch(armRow.textContent, /会移除/);
  const stWord = walk(cellOf(env, "swarm", "st"), (n) => n.classList && n.classList.contains("m"))[0].textContent;
  assert.equal(stWord, "在线", "the state cell stays 在线");
  assert.equal(applyButtonOf(env, "swarm").parentNode.hidden, true, "no apply appears for a refused clear");
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.calls.set.length, 0, "options.set never fired");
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
    assert.equal(cellOf(env, mode, "st").textContent, "状态未配置", `${mode} shows unconfigured`);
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
  assert.match(swarm.textContent, /自动检查共 2 项全部通过/, "a fully-passed check folds the verdict into the count line");
  assert.equal((swarm.textContent.match(/自动检查/g) || []).length, 1, "one verdict, one 自动检查 segment");
  assert.match(swarm.textContent, /审查已通过/);
  assert.match(swarm.textContent, /\d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
  assert.doesNotMatch(swarm.textContent, /verification|COMPLETED|phase|verified|accept|checks|goal|summary|sessionKey/);
  for (const mode of MODES) {
    assert.ok(env.scripts.some((src) => src.startsWith(`./.generated/receipt-${mode}.js?t=`)), `${mode} receipt script requested`);
  }
  assert.ok(env.scripts.some((src) => src.startsWith("./.generated/models.js?t=")), "models.js still loads");
  assert.equal(env.documentElement.getAttribute("data-swarm-ready"), "1");
});

test("receipts: a combo id on the snapshot names the producing combination; a failureReason renders as text", async () => {
  const env = runPanel({
    models: CATALOG,
    options: { pairs: [{ id: "swarm", lead: LEAD, worker: WORKER }] },
    receipts: {
      swarm: {
        schemaVersion: 1,
        mode: "swarm",
        combo: "kimi-k3+flash",
        phase: "COMPLETED",
        verification: "failed",
        checks: { total: 3, passed: 2, failed: 1 },
        failureReason: "failed: w/check-1",
        review: null,
        reworkRounds: 0,
        updatedAt: "2026-12-23T00:15:00.000Z",
      },
    },
  });
  await settle();
  const row = receiptRowOf(env, "swarm");
  assert.match(row.textContent, /组合 kimi-k3\+flash/, "the producing combo is named");
  assert.match(row.textContent, /原因 failed: w\/check-1/, "the real failure reason renders as text");
  assert.match(row.textContent, /自动检查共 3 项，通过 2 项/);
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
  assert.doesNotMatch(row.textContent, /自动检查有失败项/, "the standalone failure verdict folds into the count line");
  assert.match(row.textContent, /自动检查共 3 项，通过 2 项/);
  assert.equal((row.textContent.match(/自动检查/g) || []).length, 1, "one verdict, one 自动检查 segment");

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


// ---- provider gate before ready, and the section/heading/band anchors ----

test("provider gate: before api.ready resolves the ledger stays hidden; only the loading banner shows", async () => {
  const gate = deferred();
  const env = runPanel({ models: CATALOG, ready: gate.promise, options: { pairs: [{ id: "swarm", lead: LEAD, worker: WORKER }] } });
  await settle(6);
  const ledger = walk(env.nodes.app, (n) => n.tagName === "SECTION" && n.getAttribute("aria-label") === "当前组合")[0];
  assert.equal(ledger.hidden, true, "the ledger is hidden before the provider is known");
  assert.equal(env.nodes.get("banner").textContent, "正在读取 Swarm 模式与模型清单…");
  assert.equal(env.calls.get, 0, "no options.get before the provider gate");
  gate.resolve();
  await settle();
  assert.equal(ledger.hidden, false, "the ledger appears once the provider is Swarm");
  assert.equal(env.calls.get, 1, "options.get runs after the gate");
  assert.equal(env.documentElement.getAttribute("data-swarm-ready"), "1");
});

test("ledger structure: status/hint placement, section headings, band scope and band anchors", async () => {
  const env = runPanel({
    models: CATALOG,
    options: { pairs: [{ lead: LEAD, worker: WORKER }] },
    receipts: {
      swarm: {
        phase: "COMPLETED",
        verification: "verified",
        checks: { total: 1, passed: 1 },
        review: "accept",
        reworkRounds: 0,
        updatedAt: "2026-12-23T00:15:00.000Z",
      },
    },
  });
  await settle();
  const app = env.nodes.app;
  const ledger = walk(app, (n) => n.tagName === "SECTION" && n.getAttribute("aria-label") === "当前组合")[0];
  const help = walk(app, (n) => n.tagName === "SECTION" && n.getAttribute("aria-label") === "说明")[0];
  const status = env.nodes.get("status");
  const hint = env.nodes.get("hint");
  const at = (node) => app.children.indexOf(node);
  assert.ok(at(ledger) >= 0 && at(ledger) < at(status) && at(status) < at(help), "status sits below the ledger and before 说明");
  assert.ok(at(ledger) < at(hint), "hint follows 当前组合");
  const headings = walk(app, (n) => n.classList && n.classList.contains("sec-t"));
  assert.ok(headings.length >= 5, "every section and band title exists");
  for (const h of headings) {
    assert.equal(h.getAttribute("role"), "heading", h.textContent);
    assert.equal(h.getAttribute("aria-level"), "2", h.textContent);
  }
  const bands = walk(app, (n) => n.classList && n.classList.contains("r-sec"));
  assert.equal(bands.length, 2);
  assert.deepEqual(bands.map((row) => row.querySelector(".sec-t").textContent), ["角色", "选项与状态"]);
  for (const row of bands) {
    assert.equal(row.getAttribute("data-mode"), null);
    assert.equal(row.getAttribute("data-k"), null);
    assert.equal(walk(row, (n) => n.hasAttribute("data-mode") || n.hasAttribute("data-k")).length, 0, "band rows carry no cell anchors");
    const th = walk(row, (n) => n.tagName === "TH")[0];
    assert.equal(th.getAttribute("scope"), "row", "the band th is a row header");
  }
  const nw = walk(help, (n) => n.classList && n.classList.contains("nw"))[0];
  assert.ok(nw, "the call-id token is a nowrap span");
  assert.equal(nw.textContent, "<协调者短名>+<工人短名>");
});

test("说明: the beginner-friendly 15-item list keeps the derivation rule first and the pinned copy", async () => {
  const env = runPanel({
    models: CATALOG,
    options: { pairs: [{ lead: LEAD, worker: WORKER }] },
  });
  await settle();
  const help = walk(env.nodes.app, (n) => n.tagName === "SECTION" && n.getAttribute("aria-label") === "说明")[0];
  const lis = walk(help, (n) => n.tagName === "LI");
  assert.equal(lis.length, 15, "the 说明 list: 15 beginner-friendly items");
  assert.match(lis[0].textContent, /^调用 id 由模型组合派生：swarm\//, "the derivation rule stays first");
  assert.equal(
    lis[0].textContent,
    "调用 id 由模型组合派生：swarm/<协调者短名>+<工人短名>；两个角色用同一个模型时只写一次。",
  );
  assert.equal(
    lis[1].textContent,
    "保存后在客户端的模型列表里选 swarm/<协调者短名>（+<工人短名>）即可调用，也可点调用 id 行复制。",
    "the usage note follows the derivation rule",
  );
  assert.deepEqual(
    lis.slice(2).map((li) => li.textContent),
    [
      "一个「组合」就是一套配置：协调者 + 工人 + 验证者；每个组合在模型列表里是一个独立的调用 id，可以并存多个。",
      "协调者（Lead）：只读的「项目负责人」——理解需求、拆任务、派工、最后验收；调用 id 里排在前面的名字就是它。",
      "工人（Worker）：真正动手的模型——读文件、改文件、跑命令；多个工人可以同时干活。",
      "工人留空（〃）表示跟随协调者，验证者留空表示跟随工人。",
      "验证者（Verifier）：独立检查工人结果的模型，判「通过 / 返工 / 转人工」；建议与工人配不同模型。",
      "并发工人（maxWorkers，1–4）：最多同时干活的工人数；越大越快，也越费 token（每个工人一路独立开销）。",
      "状态「在线」= 启用这个组合；「停用」= 保留配置但暂时下线（调用 id 注销）；「清空」= 真的删掉这个组合（两步确认）。",
      "想下线一个组合请选「停用」——配置保留，调用 id 注销；「清空」会真的删掉这一行。",
      "面板永远不会写出空的组合表：空表等于未配置。",
      "保存会重载插件，正在运行的请求会完成；模型列表会自动更新，下一条请求生效。",
      "最近一次运行显示上一次调用的结果（完成 / 暂停 / 失败、验证结论、失败原因、组合名等），不含任务正文。",
      "最近一次运行显示「已暂停」时，在原会话再发一条消息可续跑；改配置或重启网关后暂停的任务不可恢复。",
      "有新版本时，面板顶部会出现「更新说明」条：点开能看到这一版改了什么；要不要更新由你决定（GitHub 安装的插件 Magpie 默认不会自动更新），更新后它自动消失。",
    ],
    "items 3-15 match the beginner copy verbatim",
  );
});

// ---- the 更新说明 bar (.generated/update.js) -------------------------------

const UPDATE_NEWER = {
  current: "0.49.0",
  latest: "0.50.0",
  upToDate: false,
  releases: [
    {
      version: "0.50.0",
      name: "Swarm 0.50.0",
      notes: "本次更新：\n- 新手说明更清楚\n- 有新版本时面板顶部会提示更新内容",
      url: "https://github.com/lwj19959632901-alt/magpie-swarm/releases/tag/v0.50.0",
      publishedAt: "2026-12-26T00:00:00Z",
    },
    {
      version: "0.49.5",
      name: "v0.49.5",
      notes: "小修复",
      url: "https://github.com/lwj19959632901-alt/magpie-swarm/releases",
      publishedAt: "",
    },
  ],
  checkedAt: "2026-12-26T00:00:00.000Z",
};
const RELEASES_PAGE = "https://github.com/lwj19959632901-alt/magpie-swarm/releases";

test("updates: the bar stays hidden without update data, while up to date, and while loading", async () => {
  const none = runPanel({ models: CATALOG, options: { pairs: [] } });
  await settle();
  assert.equal(updatesElOf(none).hidden, true, "no update.js: the section stays hidden");
  assert.equal(updatesHeaderOf(none), null, "no header button is built without update data");
  assert.ok(none.scripts.some((src) => src.startsWith("./.generated/update.js?t=")), "update.js is requested at startup");

  const upToDate = runPanel({
    models: CATALOG,
    options: { pairs: [] },
    update: { current: "0.50.0", latest: "0.50.0", upToDate: true, releases: [], checkedAt: "2026-12-26T00:00:00.000Z" },
  });
  await settle();
  assert.equal(updatesElOf(upToDate).hidden, true, "up to date: no bar");

  const flaggedButEmpty = runPanel({
    models: CATALOG,
    options: { pairs: [] },
    update: { current: "0.50.0", latest: "0.50.0", upToDate: true, releases: UPDATE_NEWER.releases },
  });
  await settle();
  assert.equal(updatesElOf(flaggedButEmpty).hidden, true, "upToDate:true always hides the bar");

  const notNewer = runPanel({
    models: CATALOG,
    options: { pairs: [] },
    update: { current: "0.50.0", latest: "0.49.0", upToDate: false, releases: UPDATE_NEWER.releases },
  });
  await settle();
  assert.equal(updatesElOf(notNewer).hidden, true, "latest <= current hides the bar");

  const gate = deferred();
  const loading = runPanel({
    models: CATALOG,
    options: { pairs: [] },
    update: UPDATE_NEWER,
    optionsGet: () => gate.promise,
  });
  await settle(6);
  assert.equal(updatesElOf(loading).hidden, true, "hidden during loading");
  gate.resolve({ pairs: [] });
  await settle();
  assert.equal(updatesElOf(loading).hidden, false, "shown once the normal loaded state lands");
});

test("updates: a newer release shows a folded bar; clicking expands notes, date and how-to", async () => {
  const env = runPanel({
    models: CATALOG,
    options: { pairs: [{ lead: LEAD, worker: WORKER }] },
    update: UPDATE_NEWER,
  });
  await settle();
  const section = updatesElOf(env);
  assert.ok(section, "the 更新说明 section exists");
  assert.equal(section.hidden, false);
  assert.equal(section.getAttribute("aria-label"), "更新说明");
  const header = updatesHeaderOf(env);
  assert.ok(header, "the folded header button exists");
  assert.equal(header.tagName, "BUTTON");
  assert.equal(header.getAttribute("aria-expanded"), "false");
  assert.equal(header.textContent, "发现新版本 v0.50.0（当前 v0.49.0）— 点击查看更新内容");
  const body = updatesBodyOf(env);
  assert.ok(body);
  assert.equal(body.hidden, true, "folded by default");
  // The bar sits at the top of #app, before 组合管理.
  const combos = env.nodes.get("combos");
  assert.ok(env.nodes.app.children.indexOf(section) < env.nodes.app.children.indexOf(combos), "更新说明 precedes 组合管理");

  click(header);
  assert.equal(header.getAttribute("aria-expanded"), "true");
  assert.equal(header.textContent, "发现新版本 v0.50.0（当前 v0.49.0）— 点击收起");
  assert.equal(body.hidden, false, "expanded");
  const blocks = walk(body, (n) => n.classList && n.classList.contains("upd-rel"));
  assert.equal(blocks.length, 2, "one block per newer release, newest first");
  const versions = walk(body, (n) => n.classList && n.classList.contains("upd-ver"));
  assert.equal(versions[0].textContent, "v0.50.0 · 2026-12-26");
  assert.equal(versions[1].textContent, "v0.49.5", "an empty publishedAt omits the date");
  const notes = walk(body, (n) => n.classList && n.classList.contains("upd-notes"));
  assert.equal(notes[0].textContent, UPDATE_NEWER.releases[0].notes, "notes render as textContent (pre-wrap)");
  assert.equal(notes[1].textContent, "小修复");
  const how = walk(body, (n) => n.classList && n.classList.contains("upd-how"))[0];
  assert.equal(
    how.textContent,
    "更新方法：在 Magpie 的「插件」页点 Update，或运行 magpie plugin update magpie-swarm。要不要更新由你决定——GitHub 安装的插件 Magpie 默认不会自动更新。",
  );
  const openBtn = updatesOpenButtonOf(env);
  assert.equal(openBtn.textContent, "在 GitHub 查看完整发布说明");
  assert.equal(openBtn.tagName, "BUTTON");

  click(header);
  assert.equal(header.getAttribute("aria-expanded"), "false");
  assert.equal(body.hidden, true, "clicking again folds it");
});

test("updates: the GitHub button calls api.open synchronously with the validated release url (page fallback)", async () => {
  const env = runPanel({
    models: CATALOG,
    options: { pairs: [{ lead: LEAD, worker: WORKER }] },
    update: UPDATE_NEWER,
  });
  await settle();
  click(updatesHeaderOf(env));
  click(updatesOpenButtonOf(env));
  assert.deepEqual(env.calls.open, [UPDATE_NEWER.releases[0].url], "api.open got the release URL");

  const fallback = runPanel({
    models: CATALOG,
    options: { pairs: [] },
    update: {
      ...UPDATE_NEWER,
      releases: [{ ...UPDATE_NEWER.releases[0], url: "https://evil.example/release" }],
    },
  });
  await settle();
  click(updatesHeaderOf(fallback));
  click(updatesOpenButtonOf(fallback));
  assert.deepEqual(fallback.calls.open, [RELEASES_PAGE], "a non-github URL falls back to the releases page");

  const noOpen = runPanel({
    models: CATALOG,
    options: { pairs: [] },
    update: UPDATE_NEWER,
    open: false,
  });
  await settle();
  click(updatesHeaderOf(noOpen));
  click(updatesOpenButtonOf(noOpen));
  assert.equal(noOpen.nodes.get("status").textContent, "请在浏览器打开：" + UPDATE_NEWER.releases[0].url);
});

test("updates: a foreign provider hides the 更新说明 bar", async () => {
  const foreign = runPanel({
    provider: { id: "dumate", name: "DuMate" },
    models: CATALOG,
    update: UPDATE_NEWER,
  });
  await settle();
  assert.equal(updatesElOf(foreign).hidden, true, "the foreign gate hides the update bar");
  assert.equal(updatesHeaderOf(foreign), null, "no button is built for a foreign provider");
  assert.equal(foreign.calls.open.length, 0);
});
