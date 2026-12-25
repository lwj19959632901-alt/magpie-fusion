// Visual harness for the 0.26 Swarm-only panel (zero dependencies, Node 22).
//
// Serves the panel + fixtures over ONE loopback static server (no control
// service any more — the panel talks to the host's native options bridge), and
// drives headless Edge/Chrome over CDP against test/visual/host.html (the
// Magpie window stand-in) with stub-bridge.js as _magpie/bridge.js
// (hello / options.get / options.set / text.copy / size / theme pushes).
// PNGs + report.json land in out/ (gitignored).
//
// Fixtures: m1 (the single Swarm column, plus a latest-run receipt snapshot
// served from .generated/receipt-swarm.js), m2 (long ids, no receipts ->
// strip hidden), empty, loading (options.get held), foreign (another
// provider's editor), nocatalog (no .generated/models.js -> the typer path),
// draft (options.set 429 keeps the draft), saved (a successful apply),
// s-receipts (a failed-checks receipt: needs-decision, many rework rounds),
// s-error (options.get refused: the error banner), s-dup (two combos on one
// derived id: chip 「· 重名」 + 需修复), s-longid (a 64-letter derived id at
// 300px: the dup remark and the copied-id status line carry the 70-char
// token), s-update (a newer GitHub Release: the folded 更新说明 bar at the top,
// expanded at 300px), s-help (the 选模型指南 list opened: 300px light, 480 dark).
// Checks: P1 no h-scroll, P2 no clipped
// text, P3 call ids first-frame visible, P4 states not color-only, P5
// contrast, P6 m2 height at 300px, P7 loading==ready geometry, P8 host theme,
// P9 serif only on the mode name, P10 reduced motion, P11 keyboard
// flow, P12 24px targets — plus "exactly one native select" and the 〃 worker
// follow glyph.
//
// Usage: node gateway/plugin/test/visual/run.mjs   (from the repo root)
//    or: node test/visual/run.mjs                 (from gateway/plugin)
// Exit 1 on any FAIL; prints SKIP and exits 0 when no browser is found.

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { THEMES, THEME_NAMES, backdropOf } from "./tokens.mjs";

const VISUAL_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = path.resolve(VISUAL_DIR, "..", "..");
const OUT_DIR = path.join(VISUAL_DIR, "out");

const BROWSER_CANDIDATES = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
];

// ---------------------------------------------------------------- fixtures --

const CATALOG = [
  { id: "dumate/kimi-k31", provider: "dumate", model: "kimi-k31", name: "kimi-k31", context: 1_000_000, output: 1_000_000, input: ["text", "image", "video"] },
  { id: "dumate/kimi-k3", provider: "dumate", model: "kimi-k3", name: "Kimi K3", context: 1_048_576, output: 65_536, input: ["text", "image"] },
  { id: "workbuddy/hy4flash", provider: "workbuddy", model: "hy4flash", name: "Hy4 Flash", context: 960_000, output: 128_000, input: ["text"] },
  { id: "glm/glm-5.3", provider: "glm", model: "glm-5.3", name: "GLM 5.3", context: 131_072, output: 32_768, input: ["text"] },
  { id: "group/opus-anywhere", provider: "group", model: "opus-anywhere", name: "Opus Anywhere", context: 0, output: 0, input: ["text"] },
];
const SWARM_PAIR = { id: "swarm", lead: "dumate/kimi-k31", worker: "workbuddy/hy4flash" };
const SWARM_OFF = { ...SWARM_PAIR, enabled: false };
const SWARM_LONG = { id: "swarm", lead: "verylongprovidername/some-extremely-long-model-identifier", worker: "verylongprovidername/some-extremely-long-model-identifier" };
// s-longid: a derived id of exactly 64 ASCII letters (no hyphen to break on),
// so "swarm/<id>" is a 70-char unbreakable token in the remark/status line.
const LONGID_MODEL = "longprovider/" + "a".repeat(64);
const SWARM_LONGID = { id: "swarm", lead: LONGID_MODEL, worker: LONGID_MODEL };
const SWARM_LONGID_OFF = { ...SWARM_LONGID, enabled: false };
const M1_PAIRS = [SWARM_PAIR];
const TWO_PAIRS = [SWARM_PAIR, { id: "swarm", lead: "glm/glm-5.3", worker: "glm/glm-5.3" }];
const M1_RECEIPTS = {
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
// 0.50.0: the update-notes snapshot behind the folded 更新说明 bar.
const UPDATE_NEWER = {
  current: "0.49.0",
  latest: "0.50.0",
  upToDate: false,
  releases: [
    {
      version: "0.50.0",
      name: "Swarm 0.50.0",
      notes: "本次更新：\n- 新手说明更清楚\n- 有新版本时面板顶部会提示更新内容\n- 其他修复",
      url: "https://github.com/lwj19959632901-alt/magpie-swarm/releases/tag/v0.50.0",
      publishedAt: "2026-12-26T00:00:00Z",
    },
  ],
  checkedAt: "2026-12-26T00:00:00.000Z",
};

const FIXTURES = {
  m1: { pairs: M1_PAIRS, drive: "draft-swarm", ditto: ["swarm"], receipts: M1_RECEIPTS },
  m2: { pairs: [SWARM_LONG], ditto: ["swarm"] },
  empty: { pairs: null }, // no pairs key at all: the unconfigured hint
  "s-loading": { pairs: M1_PAIRS, optionsGetDelayMs: 3_600_000 },
  "s-foreign": { pairs: M1_PAIRS, provider: { id: "dumate", name: "DuMate" } },
  "s-nocatalog": { pairs: M1_PAIRS, noCatalog: true, drive: "typer-bad", ditto: [] },
  "s-draft": { pairs: M1_PAIRS, drive: "apply-fail", setError: { message: "rate limited: at most once a second (429)" }, ditto: ["swarm"] },
  "s-saved": { pairs: M1_PAIRS, drive: "apply-swarm", ditto: ["swarm"] },
  "s-multi": { pairs: [SWARM_PAIR, { id: "swarm", lead: "glm/glm-5.3", worker: "glm/glm-5.3" }], ditto: [] },
  // 0.30: the arm step of 删除 (the visible confirm row) and a refused write
  // (the row moved under the panel: banner + 重新读取). Clearing needs another
  // admitted combo to remain, so s-arm/s-cleared use two combos; s-last pins
  // the single-combo refusal at the list step.
  "s-arm": { pairs: TWO_PAIRS, drive: "arm-clear", ditto: [] },
  "s-off": { pairs: [SWARM_OFF], ditto: [] },
  "s-cleared": { pairs: TWO_PAIRS, drive: "confirm-clear", ditto: [] },
  "s-last": { pairs: M1_PAIRS, drive: "last-clear", ditto: [] },
  "s-conflict": {
    pairs: M1_PAIRS,
    drive: "apply-conflict",
    conflictOnGet: 2,
    conflictPairs: [{ id: "swarm", lead: "dumate/kimi-k31", worker: "glm/glm-5.3" }],
    ditto: ["swarm"],
  },
  "s-receipts": {
    pairs: M1_PAIRS,
    ditto: [],
    receipts: {
      swarm: {
        schemaVersion: 1,
        mode: "swarm",
        phase: "COMPLETED",
        verification: "failed",
        checks: { total: 3, passed: 2, failed: 1 },
        review: "needs-decision",
        reworkRounds: 12,
        updatedAt: "2026-12-23T00:15:00.000Z",
      },
    },
  },
  // 0.36: the error banner (options.get refused), a duplicate-id clash (chip
  // 「· 重名」 + 状态格「需修复」) and the 64-letter derived id at 300px (the
  // dup remark + the copied-id status line carry the 70-char token).
  "s-error": {
    pairs: M1_PAIRS,
    ditto: [],
    getError: { message: "options.get deadline exceeded (request bridge-req-0123456789abcdef0123456789abcdef)" },
  },
  "s-dup": { pairs: [SWARM_PAIR, { ...SWARM_PAIR }], drive: "pick-dup", ditto: [] },
  "s-longid": { pairs: [SWARM_LONGID_OFF, SWARM_LONGID], drive: "longid", ditto: ["swarm"] },
  "s-update": { pairs: M1_PAIRS, update: UPDATE_NEWER, ditto: [] },
  "s-help": { pairs: M1_PAIRS, receipts: M1_RECEIPTS, drive: "expand-help", ditto: [] },
};

// -------------------------------------------------- the in-page check script --

// Self-contained: serialized with .toString() and evaluated inside the panel
// iframe. Returns {Pn: {pass, details[]}}; P7/P11 are driver-side.
function panelChecks(args) {
  const out = {};
  const fails = (name) => {
    out[name] = { pass: true, details: [] };
    return (detail) => {
      out[name].pass = false;
      if (out[name].details.length < 8) out[name].details.push(detail);
    };
  };
  const parseColor = (str) => {
    const s = String(str || "").trim();
    if (!s) return null;
    if (s === "transparent") return [0, 0, 0, 0];
    let match = /^rgba?\(([^)]+)\)$/.exec(s);
    if (match) {
      const parts = match[1].split(/[,\s/]+/).filter(Boolean).map(Number);
      if (parts.length < 3 || parts.slice(0, 3).some(Number.isNaN)) return null;
      const alpha = parts.length > 3 ? parts[3] : 1;
      return [parts[0], parts[1], parts[2], Number.isNaN(alpha) ? 1 : alpha];
    }
    // color-mix(in srgb, …) serializes as color(srgb r g b / a).
    match = /^color\((srgb|srgb-linear)\s+([^)]+)\)$/.exec(s);
    if (match) {
      const parts = match[2].split(/[\s/]+/).filter(Boolean).map(Number);
      if (parts.length < 3 || parts.slice(0, 3).some(Number.isNaN)) return null;
      let rgb = parts.slice(0, 3).map((value) => value * 255);
      if (match[1] === "srgb-linear") {
        rgb = parts.slice(0, 3).map((value) => {
          const c = value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055;
          return c * 255;
        });
      }
      const alpha = parts.length > 3 ? parts[3] : 1;
      return [rgb[0], rgb[1], rgb[2], Number.isNaN(alpha) ? 1 : alpha];
    }
    return null;
  };
  const hexToRgb = (hex) => {
    const value = String(hex).replace("#", "");
    return [0, 2, 4].map((offset) => parseInt(value.slice(offset, offset + 2), 16));
  };
  const srgb = (channel) => {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const lum = (rgb) => 0.2126 * srgb(rgb[0]) + 0.7152 * srgb(rgb[1]) + 0.0722 * srgb(rgb[2]);
  const ratio = (a, b) => {
    const x = lum(a);
    const y = lum(b);
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };
  const backdrop = hexToRgb(args.backdrop);
  const visible = (el) => {
    if (!(el instanceof Element)) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = getComputedStyle(el);
    if (Number(style.opacity) < 0.05) return false;
    return style.visibility !== "hidden" && style.display !== "none";
  };
  const effectiveBg = (el) => {
    // Composite every translucent layer (--tint is color-mix(…, transparent))
    // onto the opaque host card, bottom-up, instead of skipping alpha < 0.99.
    const layers = [];
    let node = el;
    while (node && node.nodeType === 1) {
      const color = parseColor(getComputedStyle(node).backgroundColor);
      if (color && color[3] > 0) layers.push(color);
      node = node.parentElement;
    }
    let base = backdrop.slice();
    for (let i = layers.length - 1; i >= 0; i -= 1) {
      const layer = layers[i];
      const a = Math.max(0, Math.min(1, layer[3]));
      base = [
        layer[0] * a + base[0] * (1 - a),
        layer[1] * a + base[1] * (1 - a),
        layer[2] * a + base[2] * (1 - a),
      ];
    }
    return base;
  };
  const toHex = (rgb) =>
    "#" + rgb.map((channel) => Math.max(0, Math.min(255, Math.round(channel))).toString(16).padStart(2, "0")).join("");
  const fmt = (value) => Math.round(value * 100) / 100;
  const cell = (mode, k) => document.querySelector(`td[data-mode="${mode}"][data-k="${k}"]`);
  const tableShown = (() => {
    const table = document.querySelector("table");
    return table && visible(table);
  })();

  // P1: no horizontal scroll.
  {
    const fail = fails("P1");
    const width = document.documentElement.clientWidth;
    if (document.documentElement.scrollWidth > width) fail(`html scrollWidth ${document.documentElement.scrollWidth} > ${width}`);
    if (document.body && document.body.scrollWidth > width) fail(`body scrollWidth ${document.body.scrollWidth} > ${width}`);
    for (const el of document.querySelectorAll("body *")) {
      if (!visible(el)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.right > window.innerWidth + 0.5) fail(`${el.tagName}#${el.id || el.className} right ${Math.round(rect.right)} > ${window.innerWidth}`);
    }
  }

  // P2: no clipped text.
  {
    const fail = fails("P2");
    for (const el of document.querySelectorAll("body *")) {
      if (!visible(el)) continue;
      const style = getComputedStyle(el);
      if (style.overflowX !== "visible" && el.scrollWidth > el.clientWidth + 1) {
        fail(`${el.tagName}#${el.id || el.className} scrollWidth ${el.scrollWidth} > clientWidth ${el.clientWidth}`);
      }
      const rect = el.getBoundingClientRect();
      let ancestor = el.parentElement;
      while (ancestor) {
        const astyle = getComputedStyle(ancestor);
        if (astyle.overflowX !== "visible") {
          const arect = ancestor.getBoundingClientRect();
          if (rect.right > arect.right + 0.5 || rect.left < arect.left - 0.5) {
            fail(`${el.tagName}#${el.id || el.className} clipped by ${ancestor.tagName}#${ancestor.id || ancestor.className}`);
          }
        }
        ancestor = ancestor.parentElement;
      }
    }
  }

  // P3: the call id is visible on every column, first frame, copyable (a real
  // button the pointer can hit). The foreign state hides the table by design.
  if (tableShown) {
    const fail = fails("P3");
    for (const mode of ["swarm"]) {
      const td = cell(mode, "id");
      const btn = td && td.querySelector("button.cid");
      const t = btn && btn.querySelector(".t");
      if (!t) {
        fail(`call id cell ${mode} missing`);
        continue;
      }
      if (!/^swarm\/\S+$/.test(t.textContent)) fail(`call id ${mode} text is "${t.textContent}"`);
      const rect = t.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) fail(`call id ${mode} has an empty rect`);
      if (rect.bottom < 0 || rect.top > window.innerHeight || rect.right < 0 || rect.left > window.innerWidth) fail(`call id ${mode} outside the viewport`);
      if (Number(getComputedStyle(t).opacity) !== 1) fail(`call id ${mode} opacity ${getComputedStyle(t).opacity}`);
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      if (hit !== t && !(hit && (t.contains(hit) || btn.contains(hit)))) fail(`call id ${mode} is covered by ${hit ? hit.tagName : "nothing"}`);
      if (parseFloat(getComputedStyle(t).fontSize) < 11) fail(`call id ${mode} font ${getComputedStyle(t).fontSize}`);
    }
  }

  // P4: states distinguishable without color — every state cell carries a
  // WORD from the fixed set, the dirty dot is a drawn disc (::after, not a
  // tint), a stopped column is struck (text-decoration, not a tint). The
  // loading fixture shows the transient "…" instead, by design.
  if (tableShown) {
    const fail = fails("P4");
    const words = ["启用", "停用", "未设置", "删除", "需修复"];
    if (!args.loading) {
      for (const mode of ["swarm"]) {
        const td = cell(mode, "st");
        if (!td || !visible(td)) continue;
        const text = td.textContent.trim();
        if (!words.some((word) => text.includes(word))) fail(`st ${mode} shows "${text.slice(0, 24)}", no state word`);
      }
    }
    for (const el of document.querySelectorAll(".dirty .m")) {
      const after = getComputedStyle(el, "::after");
      if (after.content === "none" || after.borderRadius !== "50%") fail(`a dirty dot is not a drawn disc on "${el.textContent.slice(0, 18)}"`);
      if (parseFloat(after.width) < 4) fail(`the dirty dot is ${after.width} wide`);
      break; // one proof is enough: the rule is shared
    }
    const offEls = [...document.querySelectorAll(".off .m")].filter(
      (el) => !el.classList.contains("ditto") && !el.classList.contains("na"),
    );
    if (args.offExpected && offEls.length === 0) fail("the off fixture rendered no .off .m value");
    for (const el of offEls) {
      const deco = getComputedStyle(el).textDecorationLine || getComputedStyle(el).textDecoration;
      if (!/line-through/.test(deco)) fail(`a stopped value "${el.textContent.slice(0, 18)}" is not struck`);
    }
    if (args.offExpected) {
      const cidT = document.querySelector(".off .cid .t");
      if (!cidT) fail("the off fixture rendered no struck call id");
      else if (!/line-through/.test(getComputedStyle(cidT).textDecorationLine)) fail("the stopped call id is not struck");
    }
  }

  // P5: contrast over the composited panel ground.
  {
    const fail = fails("P5");
    const check = (label, fg, bg, minimum) => {
      const value = ratio(fg, bg);
      if (value < minimum) fail(`${label} ${fmt(value)}:1 < ${minimum}:1`);
    };
    const walker = (root) => {
      const result = [];
      const visit = (node) => {
        if (!(node instanceof Element)) return;
        if (node.getAttribute("aria-hidden") === "true") return;
        if (visible(node)) {
          const direct = [...node.childNodes].some((child) => child.nodeType === 3 && child.textContent.trim());
          if (direct) result.push(node);
          for (const child of node.children) visit(child);
        }
      };
      visit(root);
      return result;
    };
    for (const el of walker(document.body)) {
      const style = getComputedStyle(el);
      const color = parseColor(style.color);
      if (!color) continue;
      const size = parseFloat(style.fontSize);
      const weight = Number(style.fontWeight) || 400;
      const large = size >= 24 || (size >= 18.66 && weight >= 700);
      // Dark/wall-dark themes must clear 4.5:1 on EVERY visible text; light
      // keeps the 3:1 allowance for large text.
      const minimum = args.darkExpected ? 4.5 : large ? 3 : 4.5;
      check(`text ${el.tagName}#${el.id || el.className} "${el.textContent.trim().slice(0, 18)}"`, color.slice(0, 3), effectiveBg(el), minimum);
    }
    const card = document.querySelector(".card");
    if (card && args.darkExpected) {
      const ground = effectiveBg(card);
      if (toHex(ground) === "#121212") fail(`the composited dark card ground is #121212, not the host card`);
    }
    // The invalid-cell red bar (a box-shadow, not a text tint).
    for (const el of document.querySelectorAll(".bad > .box > .v")) {
      if (!visible(el)) continue;
      const shadow = parseColor(getComputedStyle(el).boxShadow);
      if (shadow) check(`invalid bar ${el.closest("td").getAttribute("data-mode")}`, shadow.slice(0, 3), effectiveBg(el), 3);
    }
    check("focus ring accent", hexToRgb(args.expectedAccent), backdrop, 3);
  }

  // P6: M2 at 300px stays under 1600px tall.
  if (args.fixture === "m2" && args.widthNominal <= 300) {
    const fail = fails("P6");
    const height = document.documentElement.getBoundingClientRect().height;
    if (height > 1600) fail(`document is ${Math.round(height)}px tall (> 1600)`);
  }

  // P8: the panel carries the pushed host theme and stays transparent.
  {
    const fail = fails("P8");
    const style = getComputedStyle(document.documentElement);
    const accent = style.getPropertyValue("--magpie-accent").trim().toLowerCase();
    if (accent !== String(args.expectedAccent).toLowerCase()) fail(`--magpie-accent is ${accent}`);
    const scheme = style.colorScheme.trim().toLowerCase();
    if (scheme !== args.schemeExpected) fail(`color-scheme is "${scheme}", want "${args.schemeExpected}"`);
    const themeAttr = document.documentElement.getAttribute("data-theme");
    if (themeAttr !== (args.darkExpected ? "dark" : "light")) fail(`data-theme is "${themeAttr}"`);
    if (args.wallExpected && !document.documentElement.hasAttribute("data-magpie-wall")) fail("data-magpie-wall missing on a wallpaper theme");
    if (!args.wallExpected && document.documentElement.hasAttribute("data-magpie-wall")) fail("data-magpie-wall leaked onto a flat theme");
    for (const node of [document.documentElement, document.body]) {
      const bg = getComputedStyle(node).backgroundColor;
      const parsed = parseColor(bg);
      if (parsed && parsed[3] !== 0) fail(`${node.tagName} is not transparent (${bg})`);
    }
  }

  // P9: serif only on the mode name.
  {
    const fail = fails("P9");
    const serif = /iowan|palatino|georgia/i;
    for (const el of document.querySelectorAll("body *")) {
      if (!visible(el)) continue;
      const family = getComputedStyle(el).fontFamily;
      if (serif.test(family) && !el.classList.contains("nm")) fail(`serif leaks onto ${el.tagName}#${el.id || el.className}`);
    }
    if (tableShown) {
      const names = document.querySelectorAll(".nm");
      if (names.length !== 1) fail(`${names.length} .nm elements`);
      for (const el of names) if (!serif.test(getComputedStyle(el).fontFamily)) fail("a mode name is not serif");
    }
  }

  // P10 (reduced shot): no transform/filter transitions or animations survive.
  if (args.reduced) {
    const fail = fails("P10");
    const sample = document.querySelectorAll(".nt, .apply, .cid, .v, .banner, .fl");
    for (const el of sample) {
      const style = getComputedStyle(el);
      const props = style.transitionProperty.split(",").map((part) => part.trim());
      const durs = style.transitionDuration.split(",").map((part) => part.trim());
      props.forEach((prop, index) => {
        const duration = durs[Math.min(index, durs.length - 1)];
        if ((prop === "transform" || prop === "filter" || prop === "all") && duration !== "0s" && duration !== "0ms") {
          fail(`#${el.id || el.className} still transitions ${prop} (${duration})`);
        }
      });
      if (style.animationName !== "none" && style.animationDuration !== "0s") {
        fail(`#${el.id || el.className} still animates ${style.animationName}`);
      }
    }
  }

  // P12: every button target is >= 24x24 — including the editable cells,
  // which are role="button" divs, not <button>s.
  {
    const fail = fails("P12");
    for (const el of document.querySelectorAll("button, [role=button]")) {
      if (!visible(el)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 24 || rect.height < 24) fail(`${el.tagName}#${el.id || el.className} is ${Math.round(rect.width)}x${Math.round(rect.height)}`);
    }
  }

  // IA-SECTIONS: the partitioned ledger — every labelled section is present.
  // The combo strip is hidden while the panel is still reading (s-loading);
  // the provider gate keeps the whole ledger hidden until api.ready confirms
  // the Swarm provider, and for a foreign provider only the two-line note shows.
  if (tableShown) {
    const fail = fails("IA-SECTIONS");
    const titles = [...document.querySelectorAll(".sec > .sec-hd > .sec-t")].filter(visible).map((el) => el.textContent.trim());
    for (const want of ["当前组合", "选模型指南"]) {
      if (!titles.includes(want)) fail(`the ${want} section is missing (${titles.join(" / ")})`);
    }
    if (!args.loading && !titles.includes("组合管理")) fail(`the 组合管理 section is missing (${titles.join(" / ")})`);
    const at = (title) => titles.indexOf(title);
    if (at("当前组合") >= 0 && at("选模型指南") >= 0 && at("当前组合") > at("选模型指南")) fail(`当前组合 must precede 选模型指南 (${titles.join(" / ")})`);
    if (!args.loading && at("组合管理") >= 0 && at("当前组合") >= 0 && at("组合管理") > at("当前组合")) {
      fail(`组合管理 must precede 当前组合 (${titles.join(" / ")})`);
    }
    if (args.receiptsExpected) {
      if (at("最近一次运行") < 0) fail(`the 最近一次运行 section is missing (${titles.join(" / ")})`);
      else {
        if (at("当前组合") >= 0 && at("最近一次运行") < at("当前组合")) fail("最近一次运行 must follow 当前组合");
        if (at("最近一次运行") > at("选模型指南")) fail("最近一次运行 must precede 选模型指南");
      }
    } else if (at("最近一次运行") >= 0) {
      fail("最近一次运行 should stay hidden without a receipt snapshot");
    }
    // The intro sits below 更新说明 (when shown) and above 组合管理.
    const intro = document.querySelector(".intro");
    if (!intro || !visible(intro)) fail("the intro sentence is missing");
    else {
      const introRect = intro.getBoundingClientRect();
      const update = document.querySelector('section[aria-label="更新说明"]');
      if (update && visible(update) && introRect.top < update.getBoundingClientRect().bottom - 0.5) fail("the intro must follow 更新说明");
      const combos = document.getElementById("combos");
      if (combos && visible(combos) && introRect.bottom > combos.getBoundingClientRect().top + 0.5) fail("the intro must precede 组合管理");
    }
    if (!document.querySelector(".card")) fail("the ledger card is missing");
    // Section titles are headings and the ledger/说明 sections carry names.
    for (const heading of document.querySelectorAll(".sec-t")) {
      if (heading.getAttribute("role") !== "heading" || heading.getAttribute("aria-level") !== "2") {
        fail(`title "${heading.textContent.trim()}" is not a level-2 heading`);
      }
    }
    for (const label of ["当前组合", "选模型指南"]) {
      if (!document.querySelector(`section[aria-label="${label}"]`)) fail(`the ${label} section lacks an accessible name`);
    }
    // The two bands keep their anchors: 角色 / 选项与状态, no data-mode/data-k.
    const bands = [...document.querySelectorAll(".r-sec")];
    const bandTitles = bands.map((row) => ((row.querySelector(".sec-t") || {}).textContent || "").trim());
    if (bandTitles.join(",") !== "角色,选项与状态") fail(`band titles are ${bandTitles.join(" / ") || "(none)"}`);
    for (const row of bands) {
      if (row.hasAttribute("data-mode") || row.hasAttribute("data-k")) fail("a band row carries data-mode/data-k");
      if (row.querySelector("[data-mode],[data-k]")) fail("a band row contains a cell with data-mode/data-k");
      const th = row.querySelector("th");
      if (!th || th.getAttribute("scope") !== "row") fail("a band th lacks scope=row");
    }
  }

  // UPDATE-BAR: the 更新说明 strip appears only with newer-release data,
  // precedes 组合管理, starts folded, and opens to notes + how-to.
  {
    const fail = fails("UPDATE-BAR");
    const section = document.querySelector('section[aria-label="更新说明"]');
    const shown = section && visible(section);
    if (args.updateExpected) {
      if (!shown) fail("the 更新说明 section is not visible");
      const titles = [...document.querySelectorAll(".sec > .sec-hd > .sec-t")].filter(visible).map((el) => el.textContent.trim());
      const at = (title) => titles.indexOf(title);
      if (at("更新说明") < 0) fail(`the 更新说明 title is missing (${titles.join(" / ")})`);
      else if (at("组合管理") >= 0 && at("更新说明") > at("组合管理")) fail(`更新说明 must precede 组合管理 (${titles.join(" / ")})`);
      const header = section && section.querySelector(".upd-hd");
      if (!header) fail("the folded header button is missing");
      else {
        if (!header.textContent.includes("有新版本 v0.50.0")) fail(`the header says "${header.textContent.slice(0, 60)}"`);
        if (header.getAttribute("aria-expanded") !== (args.updateExpanded ? "true" : "false")) {
          fail(`aria-expanded is ${header.getAttribute("aria-expanded")}`);
        }
        if (header.getBoundingClientRect().height < 24) fail("the header button is under 24px");
      }
      const body = section && section.querySelector(".upd-body");
      if (!body) fail("the update body is missing");
      else if (args.updateExpanded) {
        if (!visible(body)) fail("the expanded update body is not visible");
        const text = body.textContent;
        if (!text.includes("v0.50.0 · 2026-12-26")) fail("the release version/date line is missing");
        if (!text.includes("新手说明更清楚")) fail("the release notes are missing");
        if (!text.includes("magpie plugin update magpie-swarm")) fail("the how-to-update line is missing");
        const open = body.querySelector(".upd-open");
        if (!open) fail("the GitHub button is missing");
        else if (open.getBoundingClientRect().height < 24) fail("the GitHub button is under 24px");
      } else if (visible(body)) {
        fail("the folded update body is visible");
      }
    } else if (shown) {
      fail("the 更新说明 section should stay hidden without update data");
    }
  }

  // HELP: 选模型指南 starts folded behind one button; opened, its 6 items stack
  // inside the section without overlapping and nothing covers them.
  if (tableShown) {
    const fail = fails("HELP");
    const section = document.querySelector('section[aria-label="选模型指南"]');
    const toggle = section && section.querySelector(".help-hd");
    const body = section && section.querySelector(".help");
    if (!toggle || !body) fail("the toggle or the list is missing");
    else {
      if (toggle.getAttribute("aria-expanded") !== (args.helpExpanded ? "true" : "false")) fail(`aria-expanded is ${toggle.getAttribute("aria-expanded")}`);
      if (toggle.textContent !== (args.helpExpanded ? "收起选模型指南" : "展开选模型指南")) fail(`toggle says "${toggle.textContent}"`);
      if (toggle.getBoundingClientRect().height < 24) fail("the toggle is under 24px");
      if (!args.helpExpanded) {
        if (visible(body)) fail("the folded list is visible");
      } else {
        const items = [...body.querySelectorAll("li")];
        if (items.length !== 6) fail(`${items.length} items`);
        const box = section.getBoundingClientRect();
        let bottom = toggle.getBoundingClientRect().bottom;
        for (const li of items) {
          const rect = li.getBoundingClientRect();
          const label = li.textContent.slice(0, 14);
          if (rect.top < bottom - 0.5) fail(`"${label}" overlaps the line above`);
          if (rect.left < box.left - 0.5 || rect.right > box.right + 0.5 || rect.bottom > box.bottom + 0.5) fail(`"${label}" leaves the section`);
          const hit = document.elementFromPoint(rect.left + 3, rect.top + 6);
          if (!hit || !(li === hit || li.contains(hit))) fail(`"${label}" is covered by ${hit ? hit.tagName : "nothing"}`);
          bottom = rect.bottom;
        }
      }
    }
  }

  // ONE-SELECT: exactly one native select exists (the roaming one).
  {
    const fail = fails("ONE-SELECT");
    const selects = document.querySelectorAll("select");
    if (selects.length !== 1) fail(`${selects.length} <select> elements`);
    else if (!selects[0].classList.contains("roam")) fail("the single select is not the roaming one");
  }

  // DITTO: a column whose worker follows its lead shows 〃, never the id twice.
  if (tableShown) {
    const fail = fails("DITTO");
    for (const mode of args.dittoModes) {
      const td = cell(mode, "worker");
      const ditto = td && td.querySelector(".ditto");
      if (!ditto) {
        fail(`${mode}: worker follow shows no 〃 ("${td ? td.textContent.trim().slice(0, 24) : "missing"}")`);
        continue;
      }
      if (ditto.textContent !== "〃") fail(`${mode}: ditto glyph is "${ditto.textContent}"`);
      if (!visible(ditto)) fail(`${mode}: the 〃 is not visible`);
    }
  }

  for (const name of ["P1", "P2", "P3", "P4", "P5", "P8", "P9", "P12", "ONE-SELECT", "DITTO", "IA-SECTIONS", "UPDATE-BAR", "HELP"]) {
    if (!out[name]) out[name] = { pass: true, details: [] };
  }
  return out;
}

// ------------------------------------------------------------- CDP plumbing --

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const DEBUG = Boolean(process.env.SWARM_VISUAL_DEBUG);
const trace = (...args) => {
  if (DEBUG) console.error(`[trace ${new Date().toISOString().slice(11, 19)}]`, ...args);
};

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.handlers = new Map();
  }
  static async connect(url) {
    const ws = new WebSocket(url);
    const cdp = new Cdp(ws);
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id && cdp.pending.has(message.id)) {
        const entry = cdp.pending.get(message.id);
        cdp.pending.delete(message.id);
        if (message.error) entry.reject(new Error(`${message.error.message || "CDP error"}`));
        else entry.resolve(message.result ?? {});
      } else if (message.method) {
        for (const fn of cdp.handlers.get(message.method) ?? []) fn(message.params ?? {}, message.sessionId);
      }
    });
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    return cdp;
  }
  send(method, params = {}, sessionId) {
    const id = ++this.seq;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    this.ws.send(JSON.stringify(payload));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
  }
  on(method, fn) {
    const list = this.handlers.get(method) ?? [];
    list.push(fn);
    this.handlers.set(method, list);
  }
}

function parseColorToRgb(str) {
  const match = /rgba?\(([^)]+)\)/.exec(String(str || ""));
  if (!match) return null;
  const parts = match[1].split(",").map((part) => Number(part.trim()));
  return parts.length >= 3 ? parts.slice(0, 3) : null;
}
function luminance(rgb) {
  const srgb = (channel) => {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * srgb(rgb[0]) + 0.7152 * srgb(rgb[1]) + 0.0722 * srgb(rgb[2]);
}
function contrastRatio(a, b) {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
function hexToRgb(hex) {
  const value = String(hex).replace("#", "");
  return [0, 2, 4].map((offset) => parseInt(value.slice(offset, offset + 2), 16));
}

// ------------------------------------------------------------------ servers --

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

async function main() {
  const browserExe = BROWSER_CANDIDATES.find((candidate) => fs.existsSync(candidate));
  if (!browserExe) {
    console.log("SKIP: no Edge or Chrome found at the documented paths");
    return { skipped: true };
  }
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-visual-profile-"));

  // Mutable per-shot configuration read by the static server.
  const current = { hostConfig: {}, modelsJs: null, receiptsJs: {}, updateJs: null };

  const staticServer = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const send = (status, body, type = "text/plain") => {
      res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
      res.end(body);
    };
    if (url.pathname === "/panel.html") return send(200, fs.readFileSync(path.join(PLUGIN_DIR, "panel.html"), "utf8"), "text/html; charset=utf-8");
    if (url.pathname === "/panel.js") return send(200, fs.readFileSync(path.join(PLUGIN_DIR, "panel.js"), "utf8"), "application/javascript; charset=utf-8");
    if (url.pathname === "/_magpie/bridge.js") return send(200, fs.readFileSync(path.join(VISUAL_DIR, "stub-bridge.js"), "utf8"), "application/javascript; charset=utf-8");
    if (url.pathname === "/visual/host.html") return send(200, fs.readFileSync(path.join(VISUAL_DIR, "host.html"), "utf8"), "text/html; charset=utf-8");
    if (url.pathname === "/fixture.json") return send(200, JSON.stringify(current.hostConfig), "application/json; charset=utf-8");
    if (url.pathname.startsWith("/.generated/models.js")) {
      if (current.modelsJs === null) return send(404, "no catalog");
      return send(200, current.modelsJs, "application/javascript; charset=utf-8");
    }
    const receiptMatch = /^\/\.generated\/receipt-(swarm)\.js$/.exec(url.pathname);
    if (receiptMatch) {
      const body = current.receiptsJs[receiptMatch[1]];
      if (!body) return send(404, "no receipt");
      return send(200, body, "application/javascript; charset=utf-8");
    }
    if (url.pathname === "/.generated/update.js") {
      if (!current.updateJs) return send(404, "no update notes");
      return send(200, current.updateJs, "application/javascript; charset=utf-8");
    }
    return send(404, "not found");
  });
  const staticPort = await listen(staticServer);
  trace("static", staticPort);

  // ------------------------------------------------------------- the browser --
  const child = spawn(browserExe, [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "about:blank",
  ], { stdio: "ignore" });

  let browser;
  try {
    const devtoolsFile = path.join(profileDir, "DevToolsActivePort");
    let wsUrl = "";
    for (let attempt = 0; attempt < 100 && !wsUrl; attempt += 1) {
      await sleep(150);
      if (!fs.existsSync(devtoolsFile)) continue;
      const [portLine, pathLine] = fs.readFileSync(devtoolsFile, "utf8").split("\n");
      if (portLine && pathLine) wsUrl = `ws://127.0.0.1:${portLine.trim()}${pathLine.trim()}`;
    }
    if (!wsUrl) throw new Error("the browser never wrote DevToolsActivePort");
    trace("devtools port found");
    browser = await Cdp.connect(wsUrl);
    trace("cdp connected");
  } catch (error) {
    child.kill();
    throw error;
  }

  const sessions = new Map();
  browser.on("Target.attachedToTarget", (params) => {
    sessions.set(params.sessionId, { type: params.targetInfo.type, url: params.targetInfo.url, targetId: params.targetInfo.targetId });
  });
  browser.on("Target.detachedFromTarget", (params) => sessions.delete(params.sessionId));
  await browser.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  trace("autoAttach set");

  // An evaluate can outlive its frame (a pending navigation can suspend the
  // old context): never let one call hang the whole run. waitFor turns the
  // rejection into a retry, everything else into a recorded harness failure.
  const evalCtx = async (frame, expression) => {
    const params = { expression, returnByValue: true, awaitPromise: true };
    if (frame.contextId) params.contextId = frame.contextId;
    let timer;
    try {
      const result = await Promise.race([
        browser.send("Runtime.evaluate", params, frame.sessionId),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("evaluate timed out after 8s")), 8000);
        }),
      ]);
      if (result.exceptionDetails) throw new Error(`evaluate failed: ${JSON.stringify(result.exceptionDetails).slice(0, 300)}`);
      return result.result ? result.result.value : undefined;
    } finally {
      clearTimeout(timer);
    }
  };
  const waitFor = async (fn, { timeoutMs = 20000, interval = 120, label = "condition" } = {}) => {
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        const value = await fn();
        if (value) return value;
      } catch (error) {
        lastError = error;
      }
      await sleep(interval);
    }
    throw new Error(`timeout waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`);
  };

  const report = { shots: [], pass: true };
  const shots = [];
  for (const width of [720, 480, 300]) {
    for (const theme of THEME_NAMES) {
      shots.push({ fixture: "m1", width, theme });
      shots.push({ fixture: "m2", width, theme });
    }
  }
  for (const fixture of ["empty", "s-loading", "s-foreign", "s-nocatalog", "s-draft", "s-saved", "s-receipts", "s-multi", "s-arm", "s-off", "s-cleared", "s-last", "s-conflict", "s-error", "s-dup"]) {
    for (const theme of ["light", "dark"]) shots.push({ fixture, width: 480, theme });
  }
  // The long-token fixtures: where the wrap rules earn their keep is 300px.
  shots.push({ fixture: "s-longid", width: 300, theme: "light" });
  shots.push({ fixture: "s-longid", width: 300, theme: "dark" });
  shots.push({ fixture: "s-error", width: 300, theme: "light", name: "s-error-300-light" });
  // The ≤400px breakpoint on the empty ledger and the bad-row typer faces (no
  // 720: m1 already shows .nt there, and the red bar is width-independent).
  shots.push({ fixture: "empty", width: 300, theme: "light" });
  shots.push({ fixture: "s-nocatalog", width: 300, theme: "light" });
  shots.push({ fixture: "m1", width: 480, theme: "light", gray: true, name: "m1-480-light-gray" });
  shots.push({ fixture: "m2", width: 300, theme: "wall-dark", reduced: true, name: "m2-300-wall-dark-reduced" });
  // 0.50.0: the folded 更新说明 bar (light + dark at 480) and its expanded
  // body at 300px (the narrowest wrap case for the notes/how-to/GitHub button).
  shots.push({ fixture: "s-update", width: 480, theme: "light" });
  shots.push({ fixture: "s-update", width: 480, theme: "dark" });
  shots.push({ fixture: "s-update", width: 300, theme: "light", drive: "expand-update", name: "s-update-300-light-expanded" });
  // 0.51.0: the opened 选模型指南 list at the narrowest width and in dark.
  shots.push({ fixture: "s-help", width: 300, theme: "light" });
  shots.push({ fixture: "s-help", width: 480, theme: "dark" });

  const runShot = async (shot) => {
    const fixture = FIXTURES[shot.fixture];
    const theme = THEMES[shot.theme];
    const name = shot.name ?? `${shot.fixture}-${shot.width}-${shot.theme}`;
    const drive = shot.drive ?? fixture.drive;
    const hostUrl = `http://127.0.0.1:${staticPort}/visual/host.html?w=${shot.width}&gray=${shot.gray ? 1 : 0}`;

    // Configure the server for this shot.
    current.modelsJs = fixture.noCatalog ? null : `window.MAGPIE_SWARM_MODELS = ${JSON.stringify(CATALOG)};\n`;
    current.receiptsJs = {};
    for (const [mode, meta] of Object.entries(fixture.receipts ?? {})) {
      current.receiptsJs[mode] = `window.MAGPIE_SWARM_RECEIPT_${mode.toUpperCase()} = ${JSON.stringify(meta)};\n`;
    }
    current.updateJs = fixture.update ? `window.MAGPIE_SWARM_UPDATE = ${JSON.stringify(fixture.update)};\n` : null;
    // The P7 geometry shot needs a short loading window (600 ms) inside the
    // otherwise-instant m1 fixture.
    const isP7Shot = shot.fixture === "m1" && shot.width === 480 && shot.theme === "light" && !shot.gray;
    current.hostConfig = {
      provider: fixture.provider ?? { id: "swarm", name: "Swarm" },
      theme: { dark: theme.dark, lang: "zh-CN", tokens: theme.tokens, wall: theme.wall },
      picture: theme.picture,
      veil: theme.veil,
      options: fixture.pairs ? { pairs: fixture.pairs } : {},
      optionsGetDelayMs: isP7Shot ? 600 : (fixture.optionsGetDelayMs ?? 0),
      setError: fixture.setError ?? null,
      getError: fixture.getError ?? null,
      // Answer the panel's apply-time re-read with a row the host already
      // changed (fixture.conflictOnGet = the read that gets the edited row).
      readIndex: fixture.conflictOnGet ?? 0,
      readPairs: fixture.conflictPairs ?? null,
      frameSrc: "/panel.html",
    };

    const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" });
    trace("shot", name, "target", targetId);
    const record = { name, checks: {}, notes: [] };
    try {
      const pageSessionId = await waitFor(() => {
        for (const [sessionId, info] of sessions) if (info.targetId === targetId && info.type === "page") return sessionId;
        return null;
      }, { label: "page session" });
      await browser.send("Runtime.enable", {}, pageSessionId);
      await browser.send("Page.enable", {}, pageSessionId);
      if (shot.reduced) {
        await browser.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] }, pageSessionId);
      }
      await browser.send("Emulation.setDeviceMetricsOverride", { width: shot.width + 164, height: 1300, deviceScaleFactor: 1, mobile: false }, pageSessionId);
      await browser.send("Page.navigate", { url: hostUrl }, pageSessionId);
      trace(name, "navigated", pageSessionId);

      // Find the panel iframe. A sandboxed cross-origin iframe may be an
      // OOPIF: invisible to the parent's frame tree and attached as its own
      // target (type "iframe"). Handle both shapes.
      const collectFrames = (node, out = []) => {
        out.push(node.frame);
        for (const child of node.childFrames ?? []) collectFrames(child, out);
        return out;
      };
      const frameMatch = (url) => url.includes("/panel.html");
      const located = await waitFor(async () => {
        const currentTree = await browser.send("Page.getFrameTree", {}, pageSessionId);
        const hit = collectFrames(currentTree.frameTree).find((candidate) => frameMatch(candidate.url));
        if (hit) return { kind: "local", frameId: hit.id, rootId: currentTree.frameTree.frame.id };
        const { targetInfos } = await browser.send("Target.getTargets");
        const iframe = targetInfos.find((t) => t.type === "iframe" && frameMatch(t.url));
        if (iframe) return { kind: "oopif", targetId: iframe.targetId };
        return null;
      }, { timeoutMs: 15000, label: "the panel frame" }).catch(async (error) => {
        const currentTree = await browser.send("Page.getFrameTree", {}, pageSessionId).catch(() => null);
        const urls = currentTree ? collectFrames(currentTree.frameTree).map((f) => f.url) : ["(no tree)"];
        throw new Error(`${error.message}; frames: ${urls.join(" | ")}`);
      });
      let frame;
      if (located.kind === "local") {
        const world = await browser.send("Page.createIsolatedWorld", { frameId: located.frameId, worldName: "swarm-checks" }, pageSessionId);
        frame = { sessionId: pageSessionId, contextId: world.executionContextId };
      } else {
        const attach = await browser.send("Target.attachToTarget", { targetId: located.targetId, flatten: true });
        await browser.send("Runtime.enable", {}, attach.sessionId);
        frame = { sessionId: attach.sessionId, contextId: null };
      }
      trace(name, "frame located", located.kind);

      // Emulation is per-target: an OOPIF ignores the page session's media
      // override, so the reduced-motion feature must be set on the frame too.
      if (shot.reduced && frame.sessionId !== pageSessionId) {
        await browser.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] }, frame.sessionId);
      }

      const readyExpr = `document.documentElement.getAttribute("data-swarm-ready") === "1"`;
      const bannerTextExpr = `(() => { const b = document.getElementById("banner"); return b && !b.hidden ? b.textContent : ""; })()`;
      const statusTextExpr = `(() => { const s = document.getElementById("status"); return s ? s.textContent : ""; })()`;
      // Table-relative geometry: the loading banner above the table is an
      // intentional insertion, so heads/cells are compared against the table's
      // own origin — what must not shift is the ledger's INTERNAL layout.
      const measureExpr = `JSON.stringify((() => { const t = document.querySelector("table").getBoundingClientRect(); const rel = (el) => { const r = el.getBoundingClientRect(); return [r.x - t.x, r.y - t.y, r.width, r.height]; }; return { heads: [...document.querySelectorAll("th[data-mode]")].map(rel), ids: [...document.querySelectorAll("td[data-k='id']")].map(rel) }; })())`;

      // The host resizes the iframe on the panel's size posts, but that lags
      // the content by a few frames; a transient 15px scrollbar otherwise
      // shows up as a fake width change between two rect measurements.
      const syncFrameHeight = async () => {
        const docHeight = await evalCtx(frame, `Math.ceil(document.documentElement.getBoundingClientRect().height)`);
        const rootTree = await browser.send("Page.getFrameTree", {}, pageSessionId);
        const rootWorld = await browser.send("Page.createIsolatedWorld", { frameId: rootTree.frameTree.frame.id, worldName: "swarm-host-sync" }, pageSessionId);
        await evalCtx({ sessionId: pageSessionId, contextId: rootWorld.executionContextId }, `(() => { document.getElementById("frame").style.height = ${JSON.stringify(Math.max(0, Number(docHeight) || 0))} + "px"; return true; })()`);
        // Headless frame production is not wall-clock driven: poll until the
        // iframe viewport adopted the height (no vertical scrollbar shrinking
        // the ledger's width).
        await waitFor(async () => evalCtx(frame, `document.documentElement.clientWidth >= window.innerWidth`), {
          timeoutMs: 2000,
          interval: 50,
          label: "the frame height sync",
        }).catch(() => {});
        await sleep(80);
      };

      let loadingRects = null;
      if (isP7Shot) {
        // The provider gate keeps the ledger hidden until api.ready resolves;
        // wait for the loading skeleton before measuring its geometry.
        await waitFor(
          () =>
            evalCtx(
              frame,
              `(() => { const sec = document.querySelector('section[aria-label="当前组合"]'); const t = document.querySelector("table"); return Boolean(sec && !sec.hidden && t && t.getBoundingClientRect().height > 0); })()`,
            ),
          { label: "the loading skeleton" },
        );
      }
      if (isP7Shot || shot.reduced) {
        await syncFrameHeight();
        loadingRects = JSON.parse(await evalCtx(frame, measureExpr));
      }

      // Wait for the fixture-specific ready state.
      if (shot.fixture === "s-loading") {
        await sleep(1200);
        const banner = await evalCtx(frame, bannerTextExpr);
        if (!banner.includes("正在读取")) throw new Error(`the loading fixture is not stuck in 正在读取 ("${banner}")`);
      } else if (shot.fixture === "s-foreign") {
        await waitFor(() => evalCtx(frame, `(() => { const f = document.querySelector(".foreign"); return f && f.getBoundingClientRect().height > 0; })()`), { label: "the foreign note" });
        const foreignState = await evalCtx(frame, `(() => {
          const shown = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
          const note = document.querySelector(".foreign");
          return {
            intro: shown(document.querySelector(".intro")),
            ledger: shown(document.querySelector('section[aria-label="当前组合"]')),
            table: shown(document.querySelector("table")),
            combos: shown(document.getElementById("combos")),
            help: shown(document.querySelector('section[aria-label="选模型指南"]')),
            status: shown(document.getElementById("status")),
            lines: note ? note.children.length : 0,
            text: note ? note.textContent : "",
          };
        })()`);
        record.checks["FOREIGN-ONLY"] =
          !foreignState.intro && !foreignState.ledger && !foreignState.table && !foreignState.combos && !foreignState.help && !foreignState.status &&
          foreignState.lines === 2 && foreignState.text.includes("这个面板只用来设置 Swarm。")
            ? { pass: true, details: [] }
            : { pass: false, details: [JSON.stringify(foreignState)] };
      } else if (shot.fixture === "s-nocatalog") {
        // The catalog retry ladder (250+750+1500+2500ms) runs before NO_CAT.
        await waitFor(async () => {
          const banner = await evalCtx(frame, bannerTextExpr);
          return banner.includes("可选模型还没准备好");
        }, { timeoutMs: 15000, label: "the no-catalog banner" });
        await waitFor(() => evalCtx(frame, readyExpr), { label: "the ready signal" });
      } else {
        await waitFor(() => evalCtx(frame, readyExpr), { label: "the ready signal" });
      }

      // Geometry stability (P7-loading, P10-rects) compares the first-paint
      // skeleton with the ready layout, so the ready measurement must happen
      // BEFORE the drive below dirties columns.
      let readyRects = null;
      if (loadingRects) {
        await syncFrameHeight();
        readyRects = JSON.parse(await evalCtx(frame, measureExpr));
      }

      // P11 (m1-480-light only), two phases around the swarm draft drive:
      // phase 1 (before the draft, no 保存 enabled yet) tabs the keyboard flow:
      // every stop shows a visible focus ring and the roaming select takes
      // focus on editable cells; phase 2 (after the draft) saves with Enter on
      // 保存 and the focus lands on the column head.
      const focusExpr = `JSON.stringify((() => {
        const el = document.activeElement;
        const ringOwner = el && el.matches && el.matches("select.roam") ? el.closest("td") : el;
        const s = ringOwner ? getComputedStyle(ringOwner) : null;
        return {
          tag: el ? el.tagName : "",
          fk: el && el.getAttribute ? el.getAttribute("data-fk") : null,
          roam: Boolean(el && el.matches && el.matches("select.roam")),
          outlineWidth: s ? s.outlineWidth : "0px",
          outlineColor: s ? s.outlineColor : "",
        };
      })())`;
      const tabOnce = async () => {
        await browser.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 }, pageSessionId);
        await browser.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 }, pageSessionId);
        await evalCtx(frame, `(() => { try { for (const a of document.getAnimations({ subtree: true })) { try { a.finish(); } catch {} } } catch {} return true; })()`);
        return JSON.parse(await evalCtx(frame, focusExpr));
      };
      const p11Phase1 = async () => {
        // Click a neutral spot (the Swarm mode name: focuses the column head,
        // a real DOM position) so the first Tab starts at the ledger's top.
        const point = await evalCtx(frame, `JSON.stringify((() => { const r = document.querySelector('.nm').getBoundingClientRect(); return { x: r.left + 4, y: r.top + 4 }; })())`);
        let frameBox = { x: 0, y: 0 };
        {
          const rootTree = await browser.send("Page.getFrameTree", {}, pageSessionId);
          const rootWorld = await browser.send("Page.createIsolatedWorld", { frameId: rootTree.frameTree.frame.id, worldName: "swarm-host" }, pageSessionId);
          frameBox = JSON.parse(await evalCtx({ sessionId: pageSessionId, contextId: rootWorld.executionContextId }, `JSON.stringify((() => { const r = document.getElementById("frame").getBoundingClientRect(); return { x: r.x, y: r.y }; })())`));
        }
        const at = JSON.parse(point);
        const offset = frameBox ?? { x: 0, y: 0 };
        await browser.send("Input.dispatchMouseEvent", { type: "mousePressed", x: Math.round(at.x + offset.x), y: Math.round(at.y + offset.y), button: "left", clickCount: 1 }, pageSessionId);
        await browser.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: Math.round(at.x + offset.x), y: Math.round(at.y + offset.y), button: "left", clickCount: 1 }, pageSessionId);
        const stops = [];
        const ringFailures = [];
        let sawSelect = false;
        for (let index = 0; index < 12; index += 1) {
          const focus = await tabOnce();
          stops.push(focus.fk ?? `${focus.tag}${focus.roam ? ".roam" : ""}`);
          if (focus.roam) sawSelect = true;
          const width = parseFloat(focus.outlineWidth);
          const ring = parseColorToRgb(focus.outlineColor);
          if (!(width >= 2) || !ring || contrastRatio(ring, hexToRgb(backdropOf(theme))) < 3) {
            ringFailures.push(`${focus.fk ?? focus.tag} ring ${focus.outlineWidth} ${focus.outlineColor}`);
          }
        }
        record.checks["P11-select"] = sawSelect
          ? { pass: true, details: [] }
          : { pass: false, details: [`the roaming select never took focus: ${stops.join(" > ")}`] };
        record.checks["P11-ring"] = { pass: ringFailures.length === 0, details: ringFailures.slice(0, 6) };
        // Reset: click the neutral spot again so the screenshot carries no ring.
        await browser.send("Input.dispatchMouseEvent", { type: "mousePressed", x: Math.round(at.x + offset.x), y: Math.round(at.y + offset.y), button: "left", clickCount: 1 }, pageSessionId);
        await browser.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: Math.round(at.x + offset.x), y: Math.round(at.y + offset.y), button: "left", clickCount: 1 }, pageSessionId);
      };
      const p11Phase2 = async () => {
        await evalCtx(frame, `(() => { document.querySelector('[data-fk="apply-swarm"]').focus(); return true; })()`);
        // rawKeyDown never produces a keypress, and Blink activates a button
        // on the Enter keyPRESS: send the full keyDown with text.
        await browser.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13 }, pageSessionId);
        await browser.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, pageSessionId);
        await waitFor(async () => (await evalCtx(frame, statusTextExpr)).startsWith("已保存"), { label: "the keyboard save" });
        const savedFocus = JSON.parse(await evalCtx(frame, focusExpr));
        record.checks["P11-save-focus"] = savedFocus.fk === "hd-swarm"
          ? { pass: true, details: [] }
          : { pass: false, details: [`activeElement after the keyboard save is ${savedFocus.fk ?? savedFocus.tag}`] };
      };

      if (isP7Shot) await p11Phase1();

      // ---- drives ------------------------------------------------------------
      // Arm the roaming select on a cell (pointerover), pick a value.
      const chooseExpr = (mode, k, value) => `(() => {
        const td = document.querySelector('td[data-mode="${mode}"][data-k="${k}"]');
        if (!td) return "no cell";
        td.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
        const roam = document.querySelector("select.roam");
        if (!roam || roam.hidden) return "not armed";
        roam.value = ${JSON.stringify(value)};
        if (roam.value !== ${JSON.stringify(value)}) return "value missing";
        roam.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      })()`;
      const applyExpr = (mode) => `(() => {
        const btn = document.querySelector('[data-fk="apply-${mode}"]');
        if (!btn || btn.disabled) return "no enabled apply";
        btn.click();
        return true;
      })()`;

      if (drive === "draft-swarm") {
        // Fill swarm's two roles: a lead-only draft would be refused at apply.
        for (const k of ["lead", "worker"]) {
          const result = await evalCtx(frame, chooseExpr("swarm", k, "glm/glm-5.3"));
          if (result !== true) throw new Error(`swarm ${k} choose failed: ${result}`);
        }
        await waitFor(() => evalCtx(frame, `(() => { const td = document.querySelector('td[data-mode="swarm"][data-k="lead"]'); return td && td.classList.contains("dirty"); })()`), { label: "the swarm draft" });
      }
      if (drive === "apply-swarm" || drive === "apply-fail") {
        for (const k of ["lead", "worker"]) {
          const result = await evalCtx(frame, chooseExpr("swarm", k, "glm/glm-5.3"));
          if (result !== true) throw new Error(`swarm ${k} choose failed: ${result}`);
        }
        const applied = await evalCtx(frame, applyExpr("swarm"));
        if (applied !== true) throw new Error(`swarm apply failed: ${applied}`);
        if (drive === "apply-swarm") {
          await waitFor(async () => (await evalCtx(frame, statusTextExpr)).startsWith("已保存"), { label: "the save to finish" });
        } else {
          await waitFor(async () => (await evalCtx(frame, statusTextExpr)).includes("保存太快了"), { label: "the 429 status" });
          const stillDirty = await evalCtx(frame, `(() => { const td = document.querySelector('td[data-mode="swarm"][data-k="lead"]'); return td && td.classList.contains("dirty"); })()`);
          if (!stillDirty) throw new Error("the 429 dropped the swarm draft");
          record.checks["DRAFT-KEPT"] = { pass: true, details: [] };
        }
      }
      if (drive === "arm-clear") {
        // The arm step of 删除: the status list stages nothing, the visible
        // confirm row is the second step.
        const armed = await evalCtx(frame, `(() => {
          const td = document.querySelector('td[data-mode="swarm"][data-k="st"]');
          td.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
          const roam = document.querySelector("select.roam");
          if (!roam || roam.hidden) return "not armed";
          roam.value = "删除";
          roam.dispatchEvent(new Event("change", { bubbles: true }));
          return document.querySelector('[data-act="confirm-clear"]') ? true : "no confirm button";
        })()`);
        if (armed !== true) throw new Error(`the 删除 arm drive failed: ${armed}`);
        await waitFor(() => evalCtx(frame, `(() => { const b = document.querySelector('[data-act="confirm-clear"]'); return Boolean(b && b.getBoundingClientRect().height > 0); })()`), { label: "the visible confirm row" });
        record.checks["ARM-VISIBLE"] = { pass: true, details: [] };
      }
      if (drive === "confirm-clear") {
        // Stage 删除 and confirm it on a combo that is not the last one: the
        // column is struck and 保存 appears (the write is still a separate step).
        const staged = await evalCtx(frame, `(() => {
          const td = document.querySelector('td[data-mode="swarm"][data-k="st"]');
          td.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
          const roam = document.querySelector("select.roam");
          if (!roam || roam.hidden) return "not armed";
          roam.value = "删除";
          roam.dispatchEvent(new Event("change", { bubbles: true }));
          const yes = document.querySelector('[data-act="confirm-clear"]');
          if (!yes) return "no confirm button";
          yes.click();
          const lead = document.querySelector('td[data-mode="swarm"][data-k="lead"]');
          return lead && lead.classList.contains("off") ? true : "not struck";
        })()`);
        if (staged !== true) throw new Error(`the confirm-clear drive failed: ${staged}`);
        const state = await evalCtx(frame, `(() => {
          const apply = document.querySelector('[data-fk="apply-swarm"]');
          const note = document.querySelector('td[data-mode="swarm"][data-k="nt"]');
          return { enabled: Boolean(apply && !apply.disabled && apply.parentNode && !apply.parentNode.hidden), note: note ? note.textContent : "" };
        })()`);
        record.checks["CLEAR-STAGED"] =
          state.enabled && state.note.includes("还没保存")
            ? { pass: true, details: [] }
            : { pass: false, details: [`apply enabled=${state.enabled}, note="${state.note.slice(0, 80)}"`] };
      }
      if (drive === "last-clear") {
        // The last combo never arms a confirmation: the list step refuses it.
        const result = await evalCtx(frame, chooseExpr("swarm", "st", "删除"));
        if (result !== true) throw new Error(`the last-clear drive failed: ${result}`);
        const state = await evalCtx(frame, `(() => {
          const status = document.getElementById("status");
          const apply = document.querySelector('[data-fk="apply-swarm"]');
          const lead = document.querySelector('td[data-mode="swarm"][data-k="lead"]');
          const arm = document.querySelector('td[data-mode="swarm"][data-k="arm"]');
          return {
            status: status ? status.textContent : "",
            confirm: Boolean(document.querySelector('[data-act="confirm-clear"]')),
            off: Boolean(lead && lead.classList.contains("off")),
            applyShown: Boolean(apply && apply.parentNode && !apply.parentNode.hidden),
            armHidden: Boolean(arm && arm.parentNode && arm.parentNode.hidden),
          };
        })()`);
        record.checks["LAST-REFUSED"] =
          state.status.includes("这是最后一个组合，不能删除，可以改成停用。") && !state.confirm && !state.off && !state.applyShown && state.armHidden
            ? { pass: true, details: [] }
            : { pass: false, details: [JSON.stringify(state)] };
      }
      if (drive === "apply-conflict") {
        // The host edited the same combo between the panel's read and its
        // write: the panel must refuse and offer a reload, never clobber.
        for (const k of ["lead", "worker"]) {
          const result = await evalCtx(frame, chooseExpr("swarm", k, "glm/glm-5.3"));
          if (result !== true) throw new Error(`swarm ${k} choose failed: ${result}`);
        }
        const applied = await evalCtx(frame, applyExpr("swarm"));
        if (applied !== true) throw new Error(`swarm apply failed: ${applied}`);
        await waitFor(async () => (await evalCtx(frame, bannerTextExpr)).includes("重新读取"), { label: "the conflict refusal" });
        const stillDirty = await evalCtx(frame, `(() => { const td = document.querySelector('td[data-mode="swarm"][data-k="lead"]'); return td && td.classList.contains("dirty"); })()`);
        if (!stillDirty) throw new Error("the conflict dropped the swarm draft");
        const conflictState = await evalCtx(frame, `(() => {
          const b = document.getElementById("banner");
          const s = document.getElementById("status");
          const reload = document.querySelector('#banner [data-act="reload"]');
          return { banner: b && !b.hidden ? b.textContent : "", status: s ? s.textContent : "", reload: reload ? reload.textContent : "" };
        })()`);
        record.checks["CONFLICT-REFUSED"] =
          conflictState.reload === "重新读取（放弃我的改动）" &&
          conflictState.banner.includes("这个组合刚在别处被改过") &&
          conflictState.status === ""
            ? { pass: true, details: [] }
            : { pass: false, details: [`reload="${conflictState.reload}" banner="${conflictState.banner.slice(0, 80)}" status="${conflictState.status}"`] };
      }
      if (drive === "typer-bad") {
        // No catalog: the cell opens a text field; a bad id marks the cell.
        const opened = await evalCtx(frame, `(() => {
          const v = document.querySelector('td[data-mode="swarm"][data-k="lead"] .v');
          if (!v) return "no cell";
          v.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
          v.click();
          const typer = document.querySelector("input.typer");
          if (!typer) return "no typer";
          typer.value = "dumate/";
          typer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
          return true;
        })()`);
        if (opened !== true) throw new Error(`the typer drive failed: ${opened}`);
        await waitFor(() => evalCtx(frame, `(() => { const td = document.querySelector('td[data-mode="swarm"][data-k="lead"]'); return td && td.classList.contains("bad"); })()`), { label: "the invalid mark" });
        const badState = await evalCtx(frame, `(() => {
          const apply = document.querySelector('[data-fk="apply-swarm"]');
          const note = document.querySelector('td[data-mode="swarm"][data-k="nt"]');
          return { disabled: Boolean(apply && apply.disabled), note: note ? note.textContent : "" };
        })()`);
        record.checks["TYPER-BAD"] =
          badState.disabled && badState.note.includes("协调者「dumate/」不是 provider/model 或路由组名")
            ? { pass: true, details: [] }
            : { pass: false, details: [`apply disabled=${badState.disabled}, note="${badState.note.slice(0, 80)}"`] };
      }

      if (shot.fixture === "s-error") {
        // options.get refused: the alert banner names the failure and offers
        // 重试; every cell is a 不可用 placeholder (the lock skeleton).
        const scene = JSON.parse(await evalCtx(frame, `JSON.stringify((() => {
          const b = document.getElementById("banner");
          const lead = document.querySelector('td[data-mode="swarm"][data-k="lead"]');
          const combos = document.getElementById("combos");
          return {
            banner: b && !b.hidden ? b.textContent : "",
            role: b ? b.getAttribute("role") : "",
            lead: lead ? lead.textContent : "",
            combosHidden: combos ? combos.hidden : null,
          };
        })())`));
        record.checks["ERROR-BANNER"] =
          scene.role === "alert" && scene.banner.includes("读取 Swarm 设置失败：") && scene.banner.includes("重试") && scene.lead.includes("不可用") && scene.combosHidden === true
            ? { pass: true, details: [] }
            : { pass: false, details: [JSON.stringify(scene).slice(0, 240)] };
      }
      if (drive === "pick-dup" || drive === "longid") {
        // Select the shadowed duplicate: its chip keeps 「· 重名」, the status
        // cell says 需修复 and the remark row names the 重名.
        const picked = await evalCtx(frame, `(() => {
          const chip = document.querySelector('[data-fk="combo-1"]');
          if (!chip) return "no second chip";
          chip.click();
          return true;
        })()`);
        if (picked !== true) throw new Error(`the dup pick drive failed: ${picked}`);
        await waitFor(
          () => evalCtx(frame, `(() => { const td = document.querySelector('td[data-mode="swarm"][data-k="st"]'); return td && td.textContent.includes("需修复"); })()`),
          { label: "the shadowed duplicate state" },
        );
        const dupScene = JSON.parse(await evalCtx(frame, `JSON.stringify((() => {
          const chips = [...document.querySelectorAll('[data-act="pick-combo"]')].map((c) => c.textContent);
          const st = document.querySelector('td[data-mode="swarm"][data-k="st"]');
          const note = document.querySelector('td[data-mode="swarm"][data-k="nt"]');
          return { chips, st: st ? st.textContent : "", note: note ? note.textContent : "" };
        })())`));
        record.checks["DUP-SCENE"] =
          dupScene.chips.some((t) => t.includes(" · 重名")) && dupScene.st.includes("需修复") && dupScene.note.includes("调用 id 重名")
            ? { pass: true, details: [] }
            : { pass: false, details: [JSON.stringify(dupScene).slice(0, 240)] };
      }
      if (drive === "longid") {
        // Copy the not-yet-live long id: the status line then carries the
        // 70-char unbreakable token next to the 重名 remark — both must wrap.
        const copied = await evalCtx(frame, `(() => {
          const btn = document.querySelector('[data-fk="copy-swarm"]');
          if (!btn || btn.disabled) return "copy disabled";
          btn.click();
          return true;
        })()`);
        if (copied !== true) throw new Error(`the long-id copy drive failed: ${copied}`);
        await waitFor(async () => (await evalCtx(frame, statusTextExpr)).includes("还用不了"), { label: "the copy warning" });
        const longScene = JSON.parse(await evalCtx(frame, `JSON.stringify((() => {
          const status = document.getElementById("status");
          const note = document.querySelector('td[data-mode="swarm"][data-k="nt"]');
          return { status: status ? status.textContent : "", note: note ? note.textContent : "" };
        })())`));
        const token = "swarm/" + "a".repeat(64);
        record.checks["LONGID-SCENE"] =
          longScene.status.includes(token) && longScene.note.includes(token) && longScene.note.includes("调用 id 重名")
            ? { pass: true, details: [] }
            : { pass: false, details: [`status="${longScene.status.slice(0, 90)}" note="${longScene.note.slice(0, 90)}"`] };
      }

      if (drive === "expand-help") {
        // 0.51.0: open the folded 选模型指南 list, then give the host frame the
        // new height so the HELP hit test sees every item.
        const clicked = await evalCtx(frame, `(() => {
          const btn = document.querySelector(".help-hd");
          if (!btn) return "no toggle";
          btn.click();
          return btn.getAttribute("aria-expanded") === "true" ? true : "not expanded";
        })()`);
        if (clicked !== true) throw new Error(`the expand-help drive failed: ${clicked}`);
        await syncFrameHeight();
      }

      if (drive === "expand-update") {
        // 0.50.0: click the folded 更新说明 header; the body opens with the
        // release notes, the how-to-update line and the GitHub button.
        const clicked = await evalCtx(frame, `(() => {
          const btn = document.querySelector(".upd-hd");
          if (!btn) return "no header";
          btn.click();
          return btn.getAttribute("aria-expanded") === "true" ? true : "not expanded";
        })()`);
        if (clicked !== true) throw new Error(`the expand-update drive failed: ${clicked}`);
        await waitFor(
          () => evalCtx(frame, `(() => { const b = document.querySelector(".upd-body"); return Boolean(b && b.getBoundingClientRect().height > 0); })()`),
          { label: "the expanded update notes" },
        );
      }

      const rectDiffs = (early, settled) => {
        const diffs = [];
        for (const key of ["heads", "ids"]) {
          for (let index = 0; index < early[key].length; index += 1) {
            const rect = early[key][index];
            const other = settled[key][index];
            if (!other) {
              diffs.push(`${key} ${index} missing later`);
              continue;
            }
            const delta = rect.map((value, axis) => Math.round((other[axis] - value) * 10) / 10);
            if (delta.some((value) => Math.abs(value) > 1)) diffs.push(`${key} ${index} moved by [${delta.join(",")}]`);
          }
        }
        return diffs;
      };
      if (loadingRects && isP7Shot) {
        const diffs = loadingRects.heads.length === 1 ? rectDiffs(loadingRects, readyRects) : ["loading skeleton had < 1 head"];
        record.checks["P7-loading"] = { pass: diffs.length === 0, details: diffs };
      }
      if (shot.reduced && loadingRects) {
        const diffs = loadingRects.heads.length === 1 ? rectDiffs(loadingRects, readyRects) : ["first paint had < 1 head"];
        record.checks["P10-rects"] = { pass: diffs.length === 0, details: diffs };
      }

      // Let the 220-380ms animations land, then pin any stragglers: headless
      // frame production is not wall-clock driven, so a sleep alone can leave
      // a crossfade half-finished. finish() jumps effects to their end state.
      await sleep(400);
      await evalCtx(frame, `(() => { try { for (const a of document.getAnimations({ subtree: true })) { try { a.finish(); } catch {} } } catch {} return true; })()`);

      // The in-page checks.
      const checkArgs = {
        backdrop: backdropOf(theme),
        expectedAccent: theme.tokens.accent,
        schemeExpected: theme.dark ? "dark" : "light only",
        darkExpected: theme.dark,
        wallExpected: Boolean(theme.wall),
        widthNominal: shot.width,
        fixture: shot.fixture,
        reduced: Boolean(shot.reduced),
        dittoModes: fixture.ditto ?? [],
        // s-error renders the same locked skeleton as s-loading (placeholder
        // cells, no combo strip), so the word/state-section checks relax alike.
        loading: shot.fixture === "s-loading" || shot.fixture === "s-error",
        offExpected: shot.fixture === "s-off" || shot.fixture === "s-cleared",
        receiptsExpected: Boolean(fixture.receipts && Object.keys(fixture.receipts).length),
        updateExpected: Boolean(fixture.update),
        updateExpanded: drive === "expand-update",
        helpExpanded: drive === "expand-help",
      };
      const checks = await evalCtx(frame, `(${panelChecks.toString()})(${JSON.stringify(checkArgs)})`);
      Object.assign(record.checks, checks);

      // HOST-GROUND: the host box behind the transparent iframe paints the
      // fixture card (not the UA #121212) and matches the fixture color-scheme.
      const hostGround = JSON.parse(await evalCtx({ sessionId: pageSessionId }, `JSON.stringify((() => {
        const box = document.getElementById("box");
        const frame = document.getElementById("frame");
        const cs = getComputedStyle(document.documentElement);
        return {
          boxBg: getComputedStyle(box).backgroundColor,
          frameBg: getComputedStyle(frame).backgroundColor,
          scheme: cs.colorScheme.trim().toLowerCase(),
          theme: document.documentElement.getAttribute("data-theme"),
        };
      })())`));
      const parseRgba = (str) => {
        const match = /rgba?\(([^)]+)\)/.exec(String(str || ""));
        if (!match) return null;
        const parts = match[1].split(",").map((part) => Number(part.trim()));
        return parts.length >= 3 ? { rgb: parts.slice(0, 3), a: parts.length > 3 ? parts[3] : 1 } : null;
      };
      const boxParsed = parseRgba(hostGround.boxBg);
      const frameParsed = parseRgba(hostGround.frameBg);
      const cardRgb = hexToRgb(theme.tokens.card);
      const hostGroundIssues = [];
      if (!boxParsed || boxParsed.rgb.some((channel, index) => Math.abs(channel - cardRgb[index]) > 1)) {
        hostGroundIssues.push(`box background ${hostGround.boxBg} != card ${theme.tokens.card}`);
      }
      if (boxParsed && boxParsed.rgb.join(",") === "18,18,18") hostGroundIssues.push("box background is #121212");
      if (!frameParsed || frameParsed.a !== 0) hostGroundIssues.push(`iframe background ${hostGround.frameBg} is not transparent`);
      const schemeWant = theme.dark ? "dark" : "light only";
      if (hostGround.scheme !== schemeWant) hostGroundIssues.push(`host color-scheme "${hostGround.scheme}", want "${schemeWant}"`);
      if (hostGround.theme !== (theme.dark ? "dark" : "light")) hostGroundIssues.push(`host data-theme "${hostGround.theme}"`);
      record.checks["HOST-GROUND"] = { pass: hostGroundIssues.length === 0, details: hostGroundIssues };

      // Screenshot before the P11 flow mutates anything.
      const screenshot = await browser.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true }, pageSessionId);
      fs.writeFileSync(path.join(OUT_DIR, `${name}.png`), Buffer.from(screenshot.data, "base64"));

      if (isP7Shot) await p11Phase2();
    } catch (error) {
      record.checks.harness = { pass: false, details: [error.message] };
    } finally {
      await browser.send("Target.closeTarget", { targetId }).catch(() => {});
    }
    report.shots.push(record);
    const failures = Object.entries(record.checks).filter(([, result]) => !result.pass);
    console.log(`${failures.length === 0 ? "PASS" : "FAIL"} ${name}${failures.length ? `  (${failures.map(([key]) => key).join(",")})` : ""}`);
    for (const [key, result] of failures) {
      for (const detail of result.details.slice(0, 4)) console.log(`    ${key}: ${detail}`);
    }
  };

  const stopEverything = async () => {
    await browser.send("Browser.close").catch(() => {});
    child.kill();
    await new Promise((resolve) => {
      child.once("exit", resolve);
      setTimeout(resolve, 6000);
    });
    staticServer.close();
    // Windows holds the profile files for a moment after exit: retry, then
    // leave the residue to the OS temp cleaner rather than fail the run.
    for (let attempt = 0; attempt < 12; attempt += 1) {
      try {
        fs.rmSync(profileDir, { recursive: true, force: true });
        break;
      } catch {
        await sleep(500);
      }
    }
  };

  try {
    const only = process.env.SWARM_VISUAL_ONLY;
    for (const shot of shots) {
      const shotName = shot.name ?? `${shot.fixture}-${shot.width}-${shot.theme}`;
      if (only && !shotName.includes(only)) continue;
      await runShot(shot);
    }

    report.pass = report.shots.every((shot) => Object.values(shot.checks).every((result) => result.pass));
    fs.writeFileSync(path.join(OUT_DIR, "report.json"), JSON.stringify(report, null, 2));
  } finally {
    await stopEverything();
  }
  return report;
}

main()
  .then((report) => {
    if (report.skipped) return;
    const failed = report.shots.filter((shot) => Object.values(shot.checks).some((result) => !result.pass));
    console.log(`\n${report.pass ? "PASS" : "FAIL"}: ${report.shots.length - failed.length}/${report.shots.length} shots clean; report at ${path.join(OUT_DIR, "report.json")}`);
    process.exit(report.pass ? 0 : 1);
  })
  .catch((error) => {
    console.error(`FAIL: the harness itself failed: ${error.stack || error}`);
    process.exit(1);
  });
