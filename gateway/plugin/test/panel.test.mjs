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

const introOf = (env) => walk(env.nodes.app, (n) => n.classList && n.classList.contains("intro"))[0] ?? null;
const helpToggleOf = (env) => walk(env.nodes.app, (n) => n.classList && n.classList.contains("help-hd"))[0] ?? null;
const helpBodyOf = (env) => walk(env.nodes.app, (n) => n.classList && n.classList.contains("help"))[0] ?? null;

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
    assert.equal(copy.title, "还在读取，稍后再复制");
    assert.equal(walk(copy, (n) => n.tagName === "SVG").length, 0, "a disabled copy carries no icon");
    const st = cellOf(env, mode, "st");
    const stCap = walk(st, (n) => n.classList && n.classList.contains("cap"))[0];
    assert.equal(stCap && stCap.textContent, "状态", "the loading state cell keeps its 状态 caption like every other row");
    const stValue = walk(st, (n) => n.classList && n.classList.contains("m"))[0];
    assert.equal(stValue && stValue.textContent, "…", "the loading state cell is a captioned placeholder, not a bare strip");
  }
  assert.equal(env.nodes.get("banner").textContent, "正在读取设置和可选模型…");
  assert.equal(env.documentElement.getAttribute("data-swarm-ready"), null, "loading never sets the ready signal");
  const loadingLedger = walk(env.nodes.app, (n) => n.tagName === "SECTION" && n.getAttribute("aria-label") === "当前组合")[0];
  const loadingSecX = walk(loadingLedger, (n) => n.classList && n.classList.contains("sec-x"))[0];
  assert.equal(loadingSecX.hidden, true, "the 当前组合 pointer is hidden while every cell is a placeholder");
  gate.resolve({ pairs: [] });
  await settle();
  assert.equal(env.documentElement.getAttribute("data-swarm-ready"), "1", "the first full paint sets the ready signal");
  assert.equal(loadingSecX.hidden, false, "the 当前组合 pointer returns once the load lands");
  assert.equal(loadingSecX.textContent, "点格子修改，改完点「保存」", "the 当前组合 pointer carries its text verbatim");
  const settledCopy = walk(cellOf(env, MODES[0], "id"), (n) => n.getAttribute && n.getAttribute("data-act") === "copy")[0];
  assert.equal(settledCopy.disabled, true);
  assert.equal(settledCopy.title, "先选协调者并保存，才有调用 id 可复制", "the loading title does not stick after load");
  assert.equal(walk(settledCopy, (n) => n.tagName === "SVG").length, 0, "an unconfigured copy carries no icon either");
});

test("bridge missing: the alert banner says to reopen the page, and the ready signal still lands", async () => {
  const env = runPanel({ bridge: false });
  await settle();
  const banner = env.nodes.get("banner");
  assert.equal(banner.hidden, false);
  assert.equal(banner.getAttribute("role"), "alert");
  assert.equal(banner.textContent, "面板没连上 Magpie。请在 Magpie 窗口里重新打开这一页。");
  assert.equal(env.documentElement.getAttribute("data-swarm-ready"), "1");
});

test("handshake failure: 连接 Magpie 失败 with the reason, ready lands, ledger never renders", async () => {
  const env = runPanel({ models: CATALOG, ready: Promise.reject(new Error("boom")) });
  await settle();
  assert.equal(env.nodes.get("banner").textContent, "连接 Magpie 失败：boom。请重新打开这一页。");
  assert.equal(env.nodes.get("banner").getAttribute("role"), "alert");
  assert.equal(env.documentElement.getAttribute("data-swarm-ready"), "1");
  const ledger = walk(env.nodes.app, (n) => n.tagName === "SECTION" && n.getAttribute("aria-label") === "当前组合")[0];
  assert.equal(ledger.hidden, true, "the ledger stays hidden on a failed handshake");
});

test("initial options.get failure: the error banner carries 重试 and the retry re-runs the load", async () => {
  const gate = { fail: true };
  const env = runPanel({
    models: CATALOG,
    optionsGet: () => (gate.fail ? Promise.reject(new Error("读取被拒")) : Promise.resolve({ pairs: [] })),
  });
  await settle();
  const banner = env.nodes.get("banner");
  assert.equal(banner.textContent, "读取 Swarm 设置失败：读取被拒。重试");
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
  assert.equal(failedCopy.title, "读取失败，暂时复制不了");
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
  assert.equal(foreign.children[0].textContent, "这个面板只用来设置 Swarm。");
  assert.equal(foreign.children[1].textContent, "在 Magpie 里打开「供应商 → Swarm」就能设置。");
  const table = walk(env.nodes.app, (n) => n.tagName === "TABLE")[0];
  assert.equal(table.hidden, true, "the ledger is hidden");
  const ledger = walk(env.nodes.app, (n) => n.tagName === "SECTION" && n.getAttribute("aria-label") === "当前组合")[0];
  assert.equal(ledger.hidden, true, "the 当前组合 section is hidden");
  assert.equal(env.nodes.get("combos").hidden, true, "the combo strip is hidden");
  assert.equal(env.nodes.get("hint").hidden, true, "the hint is hidden");
  assert.equal(env.nodes.get("status").hidden, true, "the status line is hidden");
  assert.equal(receiptsElOf(env).hidden, true, "the receipt strip is hidden");
  const help = walk(env.nodes.app, (n) => n.tagName === "SECTION" && n.getAttribute("aria-label") === "选模型指南")[0];
  assert.equal(help.hidden, true, "the 选模型指南 section is hidden");
  assert.equal(introOf(env).hidden, true, "the intro sentence is hidden");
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
  assert.equal(env.nodes.get("status").textContent, "已保存。模型列表会自动更新，下一条请求用新设置。");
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
  assert.match(headOf(env, "swarm").textContent, /保存中…/, "the column shows 保存中…");
  applyTo(env, "swarm");
  await settle(2);
  assert.equal(setCalls, 1, "a second 保存 click during saving is blocked");

  setGate.reject(new Error("429 too many requests: options.set at most once a second"));
  await settle();
  assert.equal(env.nodes.get("status").textContent, "保存太快了，每秒最多 1 次，请稍等再试。你的改动还在。");
  assert.equal(setCalls, 1, "no automatic retry");
  assert.equal(cellOf(env, "swarm", "worker").classList.contains("dirty"), true, "the draft survived");
  assert.ok(applyButtonOf(env, "swarm"), "the column can be applied again");

  clock.value += 1200;
  applyTo(env, "swarm");
  await settle();
  assert.equal(env.nodes.get("status").textContent, "已保存。模型列表会自动更新，下一条请求用新设置。");
  armCell(env, "swarm", "worker");
  choose(env, WORKER);
  const apply = applyButtonOf(env, "swarm");
  assert.equal(apply.disabled, true, "the cooldown disables 保存");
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
    assert.equal(env.nodes.get("hint").textContent, "还没有设置 Swarm。先选协调者，再选工人和验证者，然后点「保存」。");
    for (const mode of MODES) {
      assert.equal(cellOf(env, mode, "st").textContent, "状态未设置");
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

test("all-disabled: an enabled:false row renders struck; applying 启用 drops enabled:false", async () => {
  const env = runPanel({
    models: CATALOG,
    options: { pairs: [{ id: "swarm", lead: LEAD, worker: WORKER, enabled: false }] },
  });
  await settle();
  assert.equal(env.nodes.get("hint").hidden, true, "configured-but-disabled is NOT 'unconfigured'");
  assert.equal(cellOf(env, "swarm", "lead").classList.contains("off"), true, "swarm is struck");
  assert.match(cellOf(env, "swarm", "st").textContent, /停用/);
  armCell(env, "swarm", "st");
  choose(env, "启用");
  applyTo(env, "swarm");
  await settle();
  const payload = plainClone(env.calls.set[0]);
  assert.equal("enabled" in payload.pairs[0], false);
  assert.match(noteTextOf(env, "swarm"), /新的调用 id/);
});

test("clearing the last configured mode is refused at the list step, before confirming or writing", async () => {
  const env = runPanel({
    models: CATALOG,
    options: { pairs: [{ id: "swarm", lead: LEAD, worker: WORKER }] },
  });
  await settle();
  armCell(env, "swarm", "st");
  choose(env, "删除");
  assert.equal(env.nodes.get("status").textContent, "这是最后一个组合，不能删除，可以改成停用。");
  assert.equal(confirmClearButtonOf(env, "swarm"), null, "the last combo never offers a confirm button");
  const armRow = cellOf(env, "swarm", "arm");
  assert.equal(armRow.parentNode.hidden, true, "the arm row stays hidden");
  assert.doesNotMatch(armRow.textContent, /确认删除/);
  const stWord = walk(cellOf(env, "swarm", "st"), (n) => n.classList && n.classList.contains("m"))[0].textContent;
  assert.equal(stWord, "启用", "the state cell stays 启用");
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
    assert.equal(cellOf(env, mode, "st").textContent, "状态未设置", `${mode} shows unconfigured`);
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
  assert.match(swarm.textContent, /^结果：/);
  assert.match(swarm.textContent, /已完成/);
  assert.match(swarm.textContent, /2 项检查全部通过/, "a fully-passed check folds the verdict into the count line");
  assert.equal((swarm.textContent.match(/项检查/g) || []).length, 1, "one verdict, one check segment");
  assert.match(swarm.textContent, /验收通过/);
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
  assert.match(row.textContent, /原因：failed: w\/check-1/, "the real failure reason renders as text");
  assert.match(row.textContent, /3 项检查，通过 2 项/);
});

test("receipts: common verifier reason codes render in Chinese; unknown codes stay visible", async () => {
  const cases = [
    ["verifier_report_invalid", "验证者报告格式不对"],
    ["no_shell_tool", "验证者没有命令工具"],
    ["verifier_incomplete", "验证者没检查完"],
    ["verifier_step_limit", "验证者步骤用完"],
    ["verifier_error", "验证者出错"],
    ["future_reason_code", "future_reason_code"],
  ];
  for (const [failureReason, shown] of cases) {
    const env = runPanel({
      models: CATALOG,
      options: { pairs: [{ lead: LEAD, worker: WORKER }] },
      receipts: {
        swarm: {
          phase: "COMPLETED",
          verification: "failed",
          checks: { total: 1, passed: 0, failed: 1 },
          failureReason,
          review: null,
          reworkRounds: 0,
          updatedAt: "2026-12-23T00:15:00.000Z",
        },
      },
    });
    await settle();
    assert.ok(receiptRowOf(env, "swarm").textContent.includes("原因：" + shown), failureReason);
  }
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
  assert.match(row.textContent, /结果：/);
  assert.doesNotMatch(row.textContent, /有检查没通过/, "the standalone failure verdict folds into the count line");
  assert.match(row.textContent, /3 项检查，通过 2 项/);
  assert.equal((row.textContent.match(/项检查|检查没通过/g) || []).length, 1, "one verdict, one check segment");

  const direct = runPanel({
    models: CATALOG,
    options: {},
    receipts: { swarm: { phase: "DIRECT", verification: "unverified", checks: { total: 0, passed: 0, failed: 0 }, review: null, reworkRounds: 0, updatedAt: "2026-12-23T00:15:00.000Z" } },
  });
  await settle();
  const directRow = receiptRowOf(direct, "swarm");
  assert.match(directRow.textContent, /已直接回答/);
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
  assert.equal(env.nodes.get("banner").textContent, "正在读取设置和可选模型…");
  assert.equal(env.calls.get, 0, "no options.get before the provider gate");
  assert.equal(introOf(env).hidden, true, "the intro waits for the provider check");
  assert.equal(helpToggleOf(env), null, "no 选模型指南 button before the provider check");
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
  const help = walk(app, (n) => n.tagName === "SECTION" && n.getAttribute("aria-label") === "选模型指南")[0];
  const status = env.nodes.get("status");
  const hint = env.nodes.get("hint");
  const at = (node) => app.children.indexOf(node);
  assert.ok(at(ledger) >= 0 && at(ledger) < at(status) && at(status) < at(help), "status sits below the ledger and before 选模型指南");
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
  assert.equal(help.getAttribute("aria-label"), "选模型指南");
});

test("选模型指南: folded by default; the button opens and closes it, and repaints keep it open", async () => {
  const env = runPanel({
    models: CATALOG,
    options: { pairs: [{ lead: LEAD, worker: WORKER }] },
  });
  await settle();
  const toggle = helpToggleOf(env);
  assert.ok(toggle, "the toggle button exists");
  assert.equal(toggle.tagName, "BUTTON");
  assert.equal(toggle.type, "button");
  assert.equal(toggle.textContent, "展开选模型指南");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  const body = helpBodyOf(env);
  assert.equal(body.hidden, true, "folded by default");
  assert.equal(walk(body, (n) => n.tagName === "LI").length, 6, "the list stays in the DOM while folded");

  click(toggle);
  assert.equal(toggle.textContent, "收起选模型指南");
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.equal(body.hidden, false, "expanded");

  // A repaint (an edit) and a reload-free undo keep the reader's choice.
  armCell(env, "swarm", "worker");
  choose(env, "glm/glm-5.3");
  assert.equal(cellOf(env, "swarm", "worker").classList.contains("dirty"), true, "the panel repainted");
  assert.equal(helpToggleOf(env), toggle, "the button is not rebuilt");
  assert.equal(body.hidden, false, "a repaint does not fold the list");
  assert.equal(toggle.getAttribute("aria-expanded"), "true");

  click(toggle);
  assert.equal(toggle.textContent, "展开选模型指南");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal(body.hidden, true, "clicking again folds it");
});

test("选模型指南: the 6 items, verbatim", async () => {
  const env = runPanel({
    models: CATALOG,
    options: { pairs: [{ lead: LEAD, worker: WORKER }] },
  });
  await settle();
  const body = helpBodyOf(env);
  assert.equal(body.hidden, true, "the new entries start folded");
  const toggle = helpToggleOf(env);
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  const lis = walk(body, (n) => n.tagName === "LI");
  assert.deepEqual(
    lis.map((li) => li.textContent),
    [
      "不想细挑就直接用默认：协调者 Claude Opus、工人 Claude Sonnet、验证者 GPT-5 mini，以后随时回「设置」改。想自己挑，再看下面各角色的说明。",
      "在「设置」里填各厂商的 API Key（到对应厂商官网申请，如 Anthropic、OpenAI 的控制台），改完点「保存」才生效。默认组合需要 Anthropic 和 OpenAI 两个账号；想只用一个账号，三个角色可以都选同一家。",
      "协调者：看懂需求、拆任务、派活，最后验收结果，动脑最多但不动手改文件。选推理最强的：Claude Opus、GPT-5、Gemini Pro、Kimi K2——这几个任选一个就行，推理能力都够；没有偏好就用 Claude Opus。",
      "工人是真正干活的：读文件、改文件、跑命令都靠它。「并发工人」决定同时开几个工人干活：开 3 个就同时跑 3 份任务，开得越多越快，API 调用费用也按比例涨（费用按用量计，开几倍并发大致花几倍钱）；在「设置」里调，新手建议先开 2 个。选型：默认 Claude Sonnet，想省钱换 Claude Haiku、GPT-5 mini、Kimi K2 或各家的 Flash（Gemini Flash、DeepSeek Flash、Qwen Flash）。",
      "验证者：单独检查工人的结果，判通过、返工，或交给你决定——验证者拿不准时会把任务停下来，在面板里标出来，等你亲自看过再继续。不用最强，但要稳。",
      "验证者要和工人不同厂商：工人是 Claude，验证者选 GPT 或 Gemini；工人是 DeepSeek，验证者选 Claude 或 GPT。验证者和协调者同不同厂商无所谓；同一型号可以跨角色使用，只要工人和验证者不同厂商。",
    ],
  );
  // The toggle still opens and closes the new list, with aria-expanded in step.
  click(toggle);
  assert.equal(body.hidden, false, "clicking expands the new entries");
  assert.equal(toggle.textContent, "收起选模型指南");
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  click(toggle);
  assert.equal(body.hidden, true, "clicking again folds the new entries");
  assert.equal(toggle.textContent, "展开选模型指南");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
});

// ---- the intro sentence and the cell hints ---------------------------------

const INTRO = "让几个模型组队干活：一个拆任务，几个动手，一个检查。比只用一个模型更费额度。";
const TIPS = {
  lead: "拆任务、做验收，建议用最聪明的模型",
  worker: "动手干活，建议用便宜快的模型",
  a: "检查工人的结果，建议和工人用不同模型",
  b: "越多越快，也越费额度",
};
const tipLinesOf = (env, k) => walk(cellOf(env, "swarm", k), (n) => n.classList && n.classList.contains("tip"));
const accessibleNameOf = (env, k) => cellOf(env, "swarm", k).querySelector(".v").getAttribute("aria-label");

test("intro: one sentence above 组合管理 and below 更新说明", async () => {
  const env = runPanel({ models: CATALOG, options: { pairs: [] } });
  await settle();
  const intro = introOf(env);
  assert.equal(intro.textContent, INTRO);
  assert.equal(intro.hidden, false);
  const at = (node) => env.nodes.app.children.indexOf(node);
  assert.ok(at(updatesElOf(env)) < at(intro) && at(intro) < at(env.nodes.get("combos")), "between 更新说明 and 组合管理");
});

test("cell hints: their own line in the cell and in its accessible name", async () => {
  const env = runPanel({ models: CATALOG, options: { pairs: [{ lead: LEAD, worker: WORKER }] } });
  await settle();
  for (const [k, tip] of Object.entries(TIPS)) {
    assert.deepEqual(tipLinesOf(env, k).map((n) => n.textContent), [tip], `${k} shows its hint once`);
    assert.ok(tipLinesOf(env, k)[0].classList.contains("pv"), `${k} hint uses the secondary text style`);
  }
  assert.equal(accessibleNameOf(env, "lead"), "Swarm 协调者：" + LEAD + "，" + TIPS.lead);
  assert.equal(accessibleNameOf(env, "worker"), "Swarm 工人：" + WORKER + "，" + TIPS.worker);
  assert.equal(accessibleNameOf(env, "a"), "Swarm 验证者：〃 同工人，现在是 " + WORKER + "，" + TIPS.a, "the 〃 verifier keeps the hint");
  assert.equal(accessibleNameOf(env, "b"), "Swarm 并发工人：3，" + TIPS.b);
  assert.equal(tipLinesOf(env, "st").length, 0, "the state cell has no hint");
});

test("cell hints: the loading skeleton and the unconfigured ledger carry them too", async () => {
  const gate = deferred();
  const loading = runPanel({ models: CATALOG, optionsGet: () => gate.promise });
  await settle(6);
  for (const [k, tip] of Object.entries(TIPS)) {
    assert.deepEqual(tipLinesOf(loading, k).map((n) => n.textContent), [tip], `${k} hint in the skeleton`);
  }
  gate.resolve({ pairs: [] });
  await settle();
  for (const [k, tip] of Object.entries(TIPS)) {
    assert.deepEqual(tipLinesOf(loading, k).map((n) => n.textContent), [tip], `${k} hint on an unconfigured ledger`);
  }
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
  assert.equal(header.textContent, "有新版本 v0.50.0（现在是 v0.49.0），点开看改了什么");
  const body = updatesBodyOf(env);
  assert.ok(body);
  assert.equal(body.hidden, true, "folded by default");
  // The bar sits at the top of #app, before 组合管理.
  const combos = env.nodes.get("combos");
  assert.ok(env.nodes.app.children.indexOf(section) < env.nodes.app.children.indexOf(combos), "更新说明 precedes 组合管理");

  click(header);
  assert.equal(header.getAttribute("aria-expanded"), "true");
  assert.equal(header.textContent, "有新版本 v0.50.0（现在是 v0.49.0），点一下收起");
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
    "怎么更新：在 Magpie「插件」页点 Update，或运行 magpie plugin update magpie-swarm。从 GitHub 安装的插件默认不会自动更新，更不更新你来定。",
  );
  const openBtn = updatesOpenButtonOf(env);
  assert.equal(openBtn.textContent, "去 GitHub 看完整更新说明");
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
  assert.equal(noOpen.nodes.get("status").textContent, "请在浏览器里打开：" + UPDATE_NEWER.releases[0].url);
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
