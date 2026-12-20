// Visual harness for the Weave mode panel (zero dependencies, Node 22).
//
// Serves the panel + fixtures over a loopback static server, runs the REAL
// createControlService from control-service.mjs on port 0 (with a proxy that
// injects failures and substitutes the session script — the backend's theme
// handoff is in flight, so the session stand-in applies #weave-theme here),
// and drives headless Edge/Chrome over CDP against test/visual/host.html (the
// Magpie window stand-in). PNGs + report.json land in out/ (gitignored).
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

import { createControlService } from "../../control-service.mjs";
import { THEMES, THEME_NAMES, backdropOf, themeFragment } from "./tokens.mjs";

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
  { id: "dumate/kimi-k3", provider: "dumate", model: "kimi-k3", name: "Kimi K3", context: 1_048_576, output: 65_536, input: ["text", "image", "video"] },
  { id: "workbuddy/hy4flash", provider: "workbuddy", model: "hy4flash", name: "Hy4 Flash", context: 960_000, output: 128_000, input: ["text"] },
  { id: "glm/glm-5.3", provider: "glm", model: "glm-5.3", name: "GLM 5.3", context: 131_072, output: 32_768, input: ["text"] },
  { id: "group/opus-anywhere", provider: "group", model: "opus-anywhere", name: "Opus Anywhere", context: 0, output: 0, input: ["text"] },
];
const FUSION_PAIR = { id: "fusion", name: "Fusion · kimi-k31+hy4flash", lead: "dumate/kimi-k31", worker: "workbuddy/hy4flash" };
const ADVISOR_OFF = { id: "advisor", workflow: "advisor", name: "Advisor · kimi-k3", lead: "dumate/kimi-k3", worker: "dumate/kimi-k3", enabled: false, workflowOptions: { mode: "proactive", reviewEverySteps: 10 } };
const ADVISOR_LONG = { id: "advisor", workflow: "advisor", name: "Advisor · long", lead: "verylongprovidername/some-extremely-long-model-identifier", worker: "verylongprovidername/some-extremely-long-model-identifier", workflowOptions: { mode: "proactive", reviewEverySteps: 10 } };
const SWARM_PAIR = { id: "swarm", workflow: "swarm", name: "Swarm · glm-5.3", lead: "glm/glm-5.3", worker: "glm/glm-5.3" };

const M1_PAIRS = [FUSION_PAIR, ADVISOR_OFF];
const FIXTURES = {
  m1: { pairs: M1_PAIRS },
  m2: { pairs: [ADVISOR_LONG] },
  nav: { pairs: [FUSION_PAIR, SWARM_PAIR] },
  "s-loading": { pairs: M1_PAIRS, stateDelayMs: 3_600_000 },
  "s-foreign": { pairs: M1_PAIRS, page: "launcher", provider: { id: "dumate", name: "DuMate" } },
  "s-dead": { pairs: M1_PAIRS },
  "s-hotfile": { pairs: M1_PAIRS, brokenPairs: true },
  "s-nocatalog": { pairs: M1_PAIRS, noCatalog: true },
  "s-opening": { pairs: M1_PAIRS, page: "launcher", opening: true },
};

// -------------------------------------------------- the in-page check script --

// Self-contained: serialized with .toString() and evaluated inside the panel
// iframe. Returns {Pn: {pass, details[]}}; P7/P10-rects/P11 are driver-side.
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
    const match = /rgba?\(([^)]+)\)/.exec(String(str || ""));
    if (!match) return null;
    const parts = match[1].split(",").map((part) => Number(part.trim()));
    if (parts.length < 3 || parts.slice(0, 3).some(Number.isNaN)) return null;
    return [parts[0], parts[1], parts[2], parts.length > 3 ? parts[3] : 1];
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
    let node = el;
    while (node && node.nodeType === 1) {
      const color = parseColor(getComputedStyle(node).backgroundColor);
      if (color && color[3] >= 0.99) return color.slice(0, 3);
      node = node.parentElement;
    }
    return backdrop;
  };
  const fmt = (value) => Math.round(value * 100) / 100;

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

  // P2: no clipped text; selects inside their card and >=160px at 300px.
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
    for (const select of document.querySelectorAll("select")) {
      if (!visible(select)) continue;
      const card = select.closest(".mode");
      if (card) {
        const srect = select.getBoundingClientRect();
        const crect = card.getBoundingClientRect();
        if (srect.right > crect.right + 0.5 || srect.left < crect.left - 0.5) fail(`select#${select.id} escapes its card`);
      }
      if (args.widthNominal <= 300 && select.getBoundingClientRect().width < 160) {
        fail(`select#${select.id} only ${Math.round(select.getBoundingClientRect().width)}px wide at ${args.widthNominal}px`);
      }
    }
  }

  // P3: the call id is visible on every card. The foreign-provider state
  // hides the mode cards by design, so there is nothing to check there.
  {
    const fail = fails("P3");
    const foreign = document.getElementById("foreign");
    const foreignUp = foreign && !foreign.hidden && visible(foreign);
    for (const mode of foreignUp ? [] : ["fusion", "swarm", "advisor"]) {
      const el = document.getElementById(`callid-${mode}`);
      if (!el) {
        fail(`callid-${mode} missing`);
        continue;
      }
      if (el.textContent !== `weave/${mode}`) fail(`callid-${mode} text is "${el.textContent}"`);
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) fail(`callid-${mode} has an empty rect`);
      if (rect.bottom < 0 || rect.top > window.innerHeight || rect.right < 0 || rect.left > window.innerWidth) fail(`callid-${mode} outside the viewport`);
      if (Number(getComputedStyle(el).opacity) !== 1) fail(`callid-${mode} opacity ${getComputedStyle(el).opacity}`);
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      if (hit !== el && !(hit && el.contains(hit))) fail(`callid-${mode} is covered by ${hit ? hit.tagName : "nothing"}`);
      if (parseFloat(getComputedStyle(el).fontSize) < 12) fail(`callid-${mode} font ${getComputedStyle(el).fontSize}`);
    }
  }

  // P4: states distinguishable without color (chip texts + distinct glyphs).
  {
    const fail = fails("P4");
    const texts = ["加载中", "未配置", "草稿", "已保存", "停用", "错误", "不可用"];
    const glyphFor = { loading: "g-open", unconfigured: "g-ring", draft: "g-half", saved: "g-disc", disabled: "g-bars", error: "g-x", unavailable: "g-dashed" };
    if (new Set(Object.values(glyphFor)).size !== 7) fail("the seven glyph signatures are not pairwise distinct");
    for (const mode of ["fusion", "swarm", "advisor"]) {
      const chip = document.getElementById(`chip-${mode}`);
      if (!chip || !visible(chip)) continue;
      const text = (chip.querySelector(".chip-text")?.textContent || "").trim();
      if (!texts.includes(text)) fail(`chip-${mode} text "${text}" is not in the fixed set`);
      const state = chip.dataset.chip;
      const want = glyphFor[state];
      if (!want) {
        fail(`chip-${mode} state "${state}" unknown`);
        continue;
      }
      const glyph = chip.querySelector(`.${want}`);
      const others = [...chip.querySelectorAll(".g")].filter((node) => node !== glyph);
      if (!glyph || Number(getComputedStyle(glyph).opacity) < 0.5) fail(`chip-${mode} glyph for ${state} is not visible`);
      for (const other of others) {
        if (Number(getComputedStyle(other).opacity) > 0.5) fail(`chip-${mode} shows two glyphs at once`);
      }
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
      check(`text ${el.tagName}#${el.id || el.className} "${el.textContent.trim().slice(0, 18)}"`, color.slice(0, 3), effectiveBg(el), large ? 3 : 4.5);
    }
    for (const mode of ["fusion", "swarm", "advisor"]) {
      const chip = document.getElementById(`chip-${mode}`);
      if (chip && visible(chip)) {
        for (const glyph of chip.querySelectorAll(".g")) {
          if (Number(getComputedStyle(glyph).opacity) < 0.5) continue;
          const stroke = parseColor(getComputedStyle(glyph).stroke) || parseColor(getComputedStyle(glyph).fill);
          if (stroke) check(`chip glyph ${mode}`, stroke.slice(0, 3), backdrop, 3);
        }
      }
      const switchEl = document.getElementById(`switch-${mode}`);
      if (switchEl && visible(switchEl)) {
        const track = switchEl.querySelector(".sw-track");
        const thumb = switchEl.querySelector(".sw-thumb");
        const trackBg = parseColor(getComputedStyle(track).backgroundColor).slice(0, 3);
        const thumbBg = parseColor(getComputedStyle(thumb).backgroundColor).slice(0, 3);
        if (switchEl.getAttribute("aria-checked") === "true") {
          check(`switch track ${mode} (on)`, trackBg, backdrop, 3);
        } else {
          check(`switch track border ${mode} (off)`, parseColor(getComputedStyle(track).borderColor).slice(0, 3), backdrop, 3);
        }
        check(`switch thumb ${mode}`, thumbBg, trackBg, 3);
      }
      const section = document.getElementById(`mode-${mode}`);
      const rail = section && section.querySelector(".rail");
      if (rail && (section.dataset.rail === "1" || section.dataset.state === "error")) {
        check(`rail ${mode}`, parseColor(getComputedStyle(rail).backgroundColor).slice(0, 3), backdrop, 3);
      }
    }
    for (const el of document.querySelectorAll('[aria-invalid="true"]')) {
      if (visible(el)) check(`invalid border #${el.id}`, parseColor(getComputedStyle(el).borderColor).slice(0, 3), effectiveBg(el), 3);
    }
    for (const el of document.querySelectorAll(".copy-check")) {
      // Decorative (aria-hidden) but painted: glyph contrast, not text contrast.
      if (visible(el)) check(`copy glyph #${el.parentElement.id}`, parseColor(getComputedStyle(el).color).slice(0, 3), effectiveBg(el), 3);
    }
    check("focus ring accent", hexToRgb(args.expectedAccent), backdrop, 3);
  }

  // P6: M2 at 300px with options open stays under 1600px.
  if (args.fixture === "m2" && args.widthNominal <= 300) {
    const fail = fails("P6");
    const height = document.documentElement.getBoundingClientRect().height;
    if (height > 1600) fail(`document is ${Math.round(height)}px tall (> 1600)`);
  }

  // P8: the control page carries the pushed theme.
  {
    const fail = fails("P8");
    const style = getComputedStyle(document.documentElement);
    const accent = style.getPropertyValue("--magpie-accent").trim().toLowerCase();
    if (accent !== String(args.expectedAccent).toLowerCase()) fail(`--magpie-accent is ${accent}`);
    const scheme = style.colorScheme.trim().toLowerCase();
    if (scheme !== args.schemeExpected) fail(`color-scheme is "${scheme}", want "${args.schemeExpected}"`);
    for (const node of [document.documentElement, document.body]) {
      const bg = getComputedStyle(node).backgroundColor;
      const parsed = parseColor(bg);
      if (parsed && parsed[3] !== 0) fail(`${node.tagName} is not transparent (${bg})`);
    }
  }

  // P9: serif only on the three .mode-name.
  {
    const fail = fails("P9");
    const serif = /iowan|palatino|georgia/i;
    for (const el of document.querySelectorAll("body *")) {
      if (!visible(el)) continue;
      const family = getComputedStyle(el).fontFamily;
      if (serif.test(family) && !el.classList.contains("mode-name")) fail(`serif leaks onto ${el.tagName}#${el.id || el.className}`);
    }
    const names = document.querySelectorAll(".mode-name");
    if (names.length !== 3) fail(`${names.length} .mode-name elements`);
    for (const el of names) if (!serif.test(getComputedStyle(el).fontFamily)) fail("a .mode-name is not serif");
  }

  // P10 (reduced shot): no transform/filter transitions or animations survive.
  if (args.reduced) {
    const fail = fails("P10");
    const sample = document.querySelectorAll(".mode, .chip-glyph .g, .sw-track, .sw-thumb, .rail, .opts-body, .err, .copy-check");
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

  // P12: every button/switch target is >= 24x24.
  {
    const fail = fails("P12");
    for (const el of document.querySelectorAll('button, [role="switch"]')) {
      if (!visible(el)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 24 || rect.height < 24) fail(`${el.tagName}#${el.id} is ${Math.round(rect.width)}x${Math.round(rect.height)}`);
    }
  }

  for (const name of ["P1", "P2", "P3", "P4", "P5", "P8", "P9", "P12"]) {
    if (!out[name]) out[name] = { pass: true, details: [] };
  }
  return out;
}

// ------------------------------------------------------------- CDP plumbing --

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const DEBUG = Boolean(process.env.WEAVE_VISUAL_DEBUG);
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
        if (message.error) entry.reject(new Error(`${message.error.message || "CDP error"} (${method}))`));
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

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "weave-visual-work-"));
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "weave-visual-profile-"));
  const workPlugin = path.join(workDir, "plugin");
  fs.mkdirSync(path.join(workPlugin, ".generated"), { recursive: true });
  fs.copyFileSync(path.join(PLUGIN_DIR, "panel.html"), path.join(workPlugin, "panel.html"));
  fs.copyFileSync(path.join(PLUGIN_DIR, "panel.js"), path.join(workPlugin, "panel.js"));
  const pairsFile = path.join(workDir, "pairs.json");
  fs.writeFileSync(pairsFile, JSON.stringify({ schemaVersion: 2, hot: true, pairs: [] }));

  const control = await createControlService({ pairsFile, servicePort: 0, pluginDir: workPlugin, persistedHot: true });
  trace("control service up", control.port);

  // Mutable per-shot configuration read by the two servers.
  const current = {
    hostConfig: {},
    controlJs: null,
    modelsJs: null,
    pairsJs: null,
    stateDelayMs: 0,
    failPairs401: false,
  };

  const staticServer = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const send = (status, body, type = "text/plain") => {
      res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
      res.end(body);
    };
    // s-opening's open target: a 204 aborts the iframe navigation (the old
    // document stays alive and evaluable), so the panel's 4s open timer can
    // fire its 没能打开 banner in a live page. A never-answered port would
    // suspend the frame's CDP context for the whole pend instead.
    if (url.pathname === "/gone") return send(204, "");
    if (url.pathname === "/panel.html") return send(200, fs.readFileSync(path.join(PLUGIN_DIR, "panel.html"), "utf8"), "text/html; charset=utf-8");
    if (url.pathname === "/panel.js") return send(200, fs.readFileSync(path.join(PLUGIN_DIR, "panel.js"), "utf8"), "application/javascript; charset=utf-8");
    if (url.pathname === "/_magpie/bridge.js") return send(200, fs.readFileSync(path.join(VISUAL_DIR, "stub-bridge.js"), "utf8"), "application/javascript; charset=utf-8");
    if (url.pathname === "/visual/host.html") return send(200, fs.readFileSync(path.join(VISUAL_DIR, "host.html"), "utf8"), "text/html; charset=utf-8");
    if (url.pathname === "/fixture.json") return send(200, JSON.stringify(current.hostConfig), "application/json; charset=utf-8");
    if (url.pathname === "/.generated/control.js") {
      if (current.controlJs === null) return send(404, "no control metadata");
      return send(200, current.controlJs, "application/javascript; charset=utf-8");
    }
    if (url.pathname === "/.generated/models.js") {
      if (current.modelsJs === null) return send(404, "no catalog");
      return send(200, current.modelsJs, "application/javascript; charset=utf-8");
    }
    if (url.pathname === "/.generated/pairs.js") {
      if (current.pairsJs === null) return send(404, "no feed");
      return send(200, current.pairsJs, "application/javascript; charset=utf-8");
    }
    return send(404, "not found");
  });
  const staticPort = await listen(staticServer);
  trace("static", staticPort);

  // The failure-injecting proxy in front of the real control service.
  const forward = (req, res) => {
    const upstream = http.request(
      { hostname: "127.0.0.1", port: control.port, path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${control.port}` } },
      (response) => {
        res.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(res);
      },
    );
    upstream.on("error", () => {
      res.writeHead(502);
      res.end("upstream error");
    });
    req.pipe(upstream);
  };
  // Delay timers are tracked so a multi-minute fixture delay cannot hold the
  // event loop open after the report is written (s-loading sleeps an hour).
  const delayTimers = new Set();
  const delay = (ms) => new Promise((resolve) => {
    const timer = setTimeout(() => {
      delayTimers.delete(timer);
      resolve();
    }, ms);
    delayTimers.add(timer);
  });

  const proxyServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    // /ui/bootstrap 302s to /ui, so the panel's ./state and ./pairs resolve
    // to these root paths.
    if (req.method === "GET" && url.pathname === "/state") {
      trace("state", current.stateDelayMs > 0 ? `delayed ${current.stateDelayMs}ms` : "forward");
      if (current.stateDelayMs > 0) await delay(current.stateDelayMs);
      forward(req, res);
      return;
    }
    if (req.method === "POST" && url.pathname === "/pairs") {
      trace("pairs POST", current.failPairs401 ? "-> 401" : "forward");
    }
    if (req.method === "POST" && url.pathname === "/pairs" && current.failPairs401) {
      current.failPairs401 = false;
      // Drain the body BEFORE answering: ending a response while the request
      // is still flowing can RST the socket, and fetch reports "Failed to
      // fetch" instead of the 401. The panel is an opaque-origin sandboxed
      // document, so the answer also needs the same CORS header the real
      // service sends or Chromium blocks it the same way.
      req.resume();
      req.on("end", () => {
        res.writeHead(401, {
          "content-type": "application/json; charset=utf-8",
          "access-control-allow-origin": typeof req.headers.origin === "string" ? req.headers.origin : "*",
        });
        res.end(JSON.stringify({ ok: false, error: "invalid or missing Fusion token" }));
      });
      return;
    }
    forward(req, res);
  });
  const proxyPort = await listen(proxyServer);
  trace("proxy", proxyPort);
  const proxyOrigin = `http://127.0.0.1:${proxyPort}`;

  // (The s-opening stall target is the static server's /gone route above.)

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
  for (const fixture of ["s-loading", "s-foreign", "s-dead", "s-hotfile", "s-nocatalog", "s-opening"]) {
    for (const theme of ["light", "dark"]) shots.push({ fixture, width: 480, theme });
  }
  shots.push({ fixture: "nav", width: 480, theme: "dark", page: "launcher", name: "nav-480-dark-launcher" });
  shots.push({ fixture: "nav", width: 480, theme: "dark", page: "control", name: "nav-480-dark-control" });
  shots.push({ fixture: "m1", width: 480, theme: "light", gray: true, name: "m1-480-light-gray" });
  shots.push({ fixture: "m2", width: 300, theme: "wall-dark", reduced: true, name: "m2-300-wall-dark-reduced-100ms" });

  const navRects = {};

  const runShot = async (shot) => {
    const fixture = FIXTURES[shot.fixture];
    const theme = THEMES[shot.theme];
    const pageKind = shot.page ?? fixture.page ?? "control";
    const name = shot.name ?? `${shot.fixture}-${shot.width}-${shot.theme}`;
    const hostUrl = `http://127.0.0.1:${staticPort}/visual/host.html?w=${shot.width}&gray=${shot.gray ? 1 : 0}`;

    // Configure the servers for this shot.
    fs.writeFileSync(pairsFile, fixture.brokenPairs
      ? "{ this is not json"
      : JSON.stringify({ schemaVersion: 2, hot: true, pairs: fixture.pairs }));
    // The control page's catalog feed comes from the REAL service, which
    // reads workPlugin/.generated/models.js per request.
    const generatedModels = path.join(workPlugin, ".generated", "models.js");
    if (fixture.noCatalog) fs.rmSync(generatedModels, { force: true });
    else fs.writeFileSync(generatedModels, `window.MAGPIE_FUSION_MODELS = ${JSON.stringify(CATALOG)};
`);
    current.stateDelayMs = shot.fixture === "m1" && shot.width === 480 && shot.theme === "light" && !shot.gray ? 600 : (fixture.stateDelayMs ?? 0);
    current.failPairs401 = false;
    current.controlJs = fixture.opening
      ? `window.MAGPIE_FUSION_CONTROL = {"ready":true,"hot":true,"port":${staticPort},"bootstrapPath":"/gone"};\n`
      : null;
    current.modelsJs = fixture.noCatalog ? null : `window.MAGPIE_FUSION_MODELS = ${JSON.stringify(CATALOG)};\n`;
    current.pairsJs = `window.MAGPIE_FUSION_PAIRS = ${JSON.stringify(fixture.pairs)};\n`;
    current.hostConfig = {
      provider: fixture.provider ?? { id: "weave", name: "Weave" },
      theme: { dark: theme.dark, lang: "zh-CN", tokens: theme.tokens, wall: theme.wall },
      picture: theme.picture,
      veil: theme.veil,
      options: { pairs: pageKind === "launcher" ? fixture.pairs : [] },
      frameSrc: pageKind === "launcher"
        ? "/panel.html"
        // wall goes as a boolean: the service's session script gates the
        // data-magpie-wall attribute on `wall === true`.
        : `${proxyOrigin}/ui/bootstrap?return=${encodeURIComponent(hostUrl)}${themeFragment({ dark: theme.dark, wall: Boolean(theme.wall), tokens: theme.tokens })}`,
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
      const frameMatch = pageKind === "launcher"
        ? (url) => url.includes("/panel.html")
        : (url) => url.startsWith(proxyOrigin) && url.includes("/ui");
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
        const { targetInfos } = await browser.send("Target.getTargets").catch(() => ({ targetInfos: [] }));
        const sessionList = targetInfos.map((t) => `${t.type}:${t.url}`).join(" | ");
        let pageInfo = "(host eval failed)";
        try {
          const rootWorld = await browser.send("Page.createIsolatedWorld", { frameId: currentTree.frameTree.frame.id, worldName: "weave-debug" }, pageSessionId);
          pageInfo = await evalCtx({ sessionId: pageSessionId, contextId: rootWorld.executionContextId }, "JSON.stringify({url: location.href, title: document.title, iframes: document.querySelectorAll('iframe').length, frameSrc: document.getElementById('frame') ? document.getElementById('frame').src : null, body: document.body ? document.body.innerText.slice(0, 160) : null})");
        } catch (evalError) {
          pageInfo = `(${evalError.message})`;
        }
        throw new Error(`${error.message}; frames: ${urls.join(" | ")}; targets: ${sessionList}; host: ${pageInfo}`);
      });
      let frame;
      if (located.kind === "local") {
        const world = await browser.send("Page.createIsolatedWorld", { frameId: located.frameId, worldName: "weave-checks" }, pageSessionId);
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

      const chipExpr = (state) => `(() => { const c = document.getElementById("chip-fusion"); return c && c.dataset.chip === ${JSON.stringify(state)}; })()`;
      const readyExpr = `(() => { const c = document.getElementById("chip-fusion"); return c && c.dataset.chip && c.dataset.chip !== "loading"; })()`;
      const measureExpr = `JSON.stringify({ sections: [...document.querySelectorAll(".mode")].map((el) => { const r = el.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; }), foot: (() => { const el = document.getElementById("foot"); if (!el || el.hidden) return null; const r = el.getBoundingClientRect(); return r.height; })(), doc: document.documentElement.getBoundingClientRect().height })`;

      // The host resizes the iframe on the panel's size posts, but that lags
      // the content by a few frames; a transient 15px scrollbar otherwise
      // shows up as a fake width change between two rect measurements.
      const syncFrameHeight = async () => {
        const docHeight = await evalCtx(frame, `Math.ceil(document.documentElement.getBoundingClientRect().height)`);
        const rootTree = await browser.send("Page.getFrameTree", {}, pageSessionId);
        const rootWorld = await browser.send("Page.createIsolatedWorld", { frameId: rootTree.frameTree.frame.id, worldName: "weave-host-sync" }, pageSessionId);
        await evalCtx({ sessionId: pageSessionId, contextId: rootWorld.executionContextId }, `(() => { document.getElementById("frame").style.height = ${JSON.stringify(Math.max(0, Number(docHeight) || 0))} + "px"; return true; })()`);
        await sleep(80);
      };

      let loadingRects = null;
      if ((current.stateDelayMs > 0 && shot.fixture === "m1") || shot.reduced) {
        await syncFrameHeight();
        loadingRects = JSON.parse(await evalCtx(frame, measureExpr));
      }

      // Wait for the fixture-specific ready state.
      if (shot.fixture === "s-loading") {
        await sleep(1200);
        if (!(await evalCtx(frame, chipExpr("loading")))) throw new Error("the loading fixture is not stuck in 加载中");
      } else if (shot.fixture === "s-foreign") {
        await waitFor(() => evalCtx(frame, `(() => { const f = document.getElementById("foreign"); return f && !f.hidden; })()`), { label: "the foreign note" });
      } else if (shot.fixture === "s-opening") {
        await waitFor(() => evalCtx(frame, `(() => { const b = document.getElementById("banner-text"); return b && b.textContent.includes("没能打开"); })()`), { timeoutMs: 12000, label: "the opening failure banner" });
      } else if (shot.fixture === "s-hotfile") {
        await waitFor(() => evalCtx(frame, chipExpr("unavailable")), { label: "the 不可用 chips" });
      } else {
        await waitFor(() => evalCtx(frame, readyExpr), { label: "the ready chips" });
      }

      // Geometry stability (P7-loading, P10-rects) compares the first-paint
      // skeleton with the ready layout, so the ready measurement must happen
      // BEFORE the drive below opens details rows and dirties chips.
      let readyRects = null;
      if (loadingRects) {
        await syncFrameHeight();
        readyRects = JSON.parse(await evalCtx(frame, measureExpr));
      }

      // Drive the state the fixture wants. The backend requires worker on
      // every saved pair, so the drives fill lead AND worker: a lead-only
      // draft would 400 and never reach the behavior under test.
      if (shot.fixture === "m1" || shot.fixture === "s-nocatalog") {
        await evalCtx(frame, `(() => {
          const set = (id, value) => { const el = document.getElementById(id); el.value = value; el.dispatchEvent(new Event("change", { bubbles: true })); };
          set("lead-swarm", "glm/glm-5.3");
          set("worker-swarm", "glm/glm-5.3");
          document.getElementById("opts-advisor").open = true;
          return true;
        })()`);
        await waitFor(() => evalCtx(frame, `(() => { const c = document.getElementById("chip-swarm"); return c && c.dataset.chip === "draft"; })()`), { label: "the swarm draft" });
      }
      if (shot.fixture === "m2") {
        await evalCtx(frame, `(() => {
          document.getElementById("switch-fusion").click();
          document.getElementById("save").click();
          document.getElementById("opts-advisor").open = true;
          return true;
        })()`);
        await waitFor(() => evalCtx(frame, chipExpr("error")), { label: "the fusion error chip" });
      }
      if (shot.fixture === "s-dead") {
        await evalCtx(frame, `(() => {
          const set = (id, value) => { const el = document.getElementById(id); el.value = value; el.dispatchEvent(new Event("change", { bubbles: true })); };
          set("lead-swarm", "glm/glm-5.3");
          set("worker-swarm", "glm/glm-5.3");
          return true;
        })()`);
        current.failPairs401 = true;
        await evalCtx(frame, `(() => { document.getElementById("save").click(); return true; })()`);
        try {
          await waitFor(() => evalCtx(frame, `(() => { const b = document.getElementById("banner-text"); return b && b.textContent.includes("控制令牌已失效"); })()`), { label: "the dead-token banner" });
        } catch (error) {
          const now = await evalCtx(frame, `JSON.stringify({ status: (document.getElementById("status") || {}).textContent, banner: (document.getElementById("banner-text") || {}).textContent, saveDisabled: document.getElementById("save").getAttribute("aria-disabled") })`).catch(() => "{}");
          throw new Error(`${error.message}; after save click: ${now}`);
        }
      }

      const rectDiffs = (early, settled) => early.sections.map((rect, index) => {
        const other = settled.sections[index];
        if (!other) return `section ${index} missing later`;
        const delta = rect.map((value, axis) => Math.round((other[axis] - value) * 10) / 10);
        return delta.some((value) => Math.abs(value) > 1) ? `section ${index} moved by [${delta.join(",")}]` : null;
      }).filter(Boolean);
      if (loadingRects && shot.fixture === "m1") {
        const diffs = loadingRects.sections.length === 3 ? rectDiffs(loadingRects, readyRects) : ["loading skeleton had < 3 sections"];
        record.checks["P7-loading"] = { pass: diffs.length === 0, details: diffs };
      }
      if (shot.reduced && loadingRects) {
        const diffs = loadingRects.sections.length === 3 ? rectDiffs(loadingRects, readyRects) : ["first paint had < 3 sections"];
        record.checks["P10-rects"] = { pass: diffs.length === 0, details: diffs };
      }

      // Let the 160-180ms transitions land, then pin any stragglers: headless
      // frame production is not wall-clock driven, so a sleep alone can leave
      // a crossfade half-finished. finish() jumps effects to their end state.
      await sleep(400);
      await evalCtx(frame, `(() => { try { for (const a of document.getAnimations({ subtree: true })) { try { a.finish(); } catch {} } } catch {} return true; })()`);

      // The in-page checks.
      const checkArgs = {
        backdrop: backdropOf(theme),
        expectedAccent: theme.tokens.accent,
        schemeExpected: theme.dark ? "dark" : "light only",
        widthNominal: shot.width,
        fixture: shot.fixture,
        reduced: Boolean(shot.reduced),
      };
      const checks = await evalCtx(frame, `(${panelChecks.toString()})(${JSON.stringify(checkArgs)})`);
      Object.assign(record.checks, checks);

      // Screenshot before the P11 flow mutates anything.
      const screenshot = await browser.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true }, pageSessionId);
      fs.writeFileSync(path.join(OUT_DIR, `${name}.png`), Buffer.from(screenshot.data, "base64"));

      if (shot.fixture === "nav") {
        await syncFrameHeight();
        navRects[pageKind] = JSON.parse(await evalCtx(frame, measureExpr));
      }

      // P11 (m1-480-light only): the keyboard focus order, then the save focus.
      if (shot.fixture === "m1" && shot.width === 480 && shot.theme === "light" && !shot.gray) {
        const footBefore = JSON.parse(await evalCtx(frame, measureExpr));
        // Click into the frame at the intro text (neutral ground), then Tab.
        const point = await evalCtx(frame, `JSON.stringify((() => { const r = document.getElementById("intro").getBoundingClientRect(); return { x: r.left + 6, y: r.top + 6 }; })())`);
        let frameBox = { x: 0, y: 0 };
        {
          // The iframe's rect in page coordinates comes from the host world.
          const rootTree = await browser.send("Page.getFrameTree", {}, pageSessionId);
          const rootWorld = await browser.send("Page.createIsolatedWorld", { frameId: rootTree.frameTree.frame.id, worldName: "weave-host" }, pageSessionId);
          frameBox = JSON.parse(await evalCtx({ sessionId: pageSessionId, contextId: rootWorld.executionContextId }, `JSON.stringify((() => { const r = document.getElementById("frame").getBoundingClientRect(); return { x: r.x, y: r.y }; })())`));
        }
        const at = JSON.parse(point);
        const offset = frameBox ?? { x: 0, y: 0 };
        await browser.send("Input.dispatchMouseEvent", { type: "mousePressed", x: Math.round(at.x + offset.x), y: Math.round(at.y + offset.y), button: "left", clickCount: 1 }, pageSessionId);
        await browser.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: Math.round(at.x + offset.x), y: Math.round(at.y + offset.y), button: "left", clickCount: 1 }, pageSessionId);
        const expected = [
          "switch-fusion", "copy-fusion", "lead-fusion", "worker-fusion", "clear-fusion",
          "switch-swarm", "copy-swarm", "lead-swarm", "worker-swarm", "opts-sum-swarm", "clear-swarm",
          "switch-advisor", "copy-advisor", "lead-advisor", "worker-advisor",
          "opts-sum-advisor", "opt-advisor-mode", "opt-advisor-reviewEverySteps", "clear-advisor",
          "discard", "save", "notes-sum",
        ];
        const actual = [];
        const ringFailures = [];
        let saved = false;
        for (let index = 0; index < expected.length; index += 1) {
          await browser.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 }, pageSessionId);
          await browser.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 }, pageSessionId);
          await evalCtx(frame, `(() => { try { for (const a of document.getAnimations({ subtree: true })) { try { a.finish(); } catch {} } } catch {} return true; })()`);
          const focus = JSON.parse(await evalCtx(frame, `JSON.stringify((() => { const el = document.activeElement; const s = getComputedStyle(el); return { id: el.id, outlineWidth: s.outlineWidth, outlineColor: s.outlineColor }; })())`));
          actual.push(focus.id);
          const width = parseFloat(focus.outlineWidth);
          const ring = parseColorToRgb(focus.outlineColor);
          if (!(width >= 2) || !ring || contrastRatio(ring, hexToRgb(backdropOf(theme))) < 3) {
            ringFailures.push(`#${focus.id || "(unknown)"} ring ${focus.outlineWidth} ${focus.outlineColor}`);
          }
          if (expected[index] === "save" && focus.id === "save" && !saved) {
            saved = true;
            // rawKeyDown never produces a keypress, and Blink activates a
            // button on the Enter keyPRESS: send the full keyDown with text.
            await browser.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13 }, pageSessionId);
            await browser.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, pageSessionId);
            try {
              await waitFor(() => evalCtx(frame, `(() => { const s = document.getElementById("status"); return s && s.textContent.startsWith("已保存"); })()`), { label: "the save to finish" });
            } catch (error) {
              const probe = await evalCtx(frame, `JSON.stringify((() => {
                const save = document.getElementById("save");
                const before = { status: (document.getElementById("status") || {}).textContent, disabled: save.getAttribute("aria-disabled"), active: document.activeElement.id };
                save.click();
                const after = { status: (document.getElementById("status") || {}).textContent };
                return { before, after };
              })())`).catch((probeError) => `{"probeError":${JSON.stringify(probeError.message)}}`);
              throw new Error(`${error.message}; after Enter: ${probe}`);
            }
            const after = JSON.parse(await evalCtx(frame, `JSON.stringify({ id: document.activeElement.id })`));
            record.checks["P11-save-focus"] = after.id === "save"
              ? { pass: true, details: [] }
              : { pass: false, details: [`activeElement after save is #${after.id}`] };
          }
        }
        record.checks["P11-order"] = {
          pass: JSON.stringify(actual) === JSON.stringify(expected),
          details: JSON.stringify(actual) === JSON.stringify(expected) ? [] : [`got: ${actual.join(" > ")}`],
        };
        record.checks["P11-ring"] = { pass: ringFailures.length === 0, details: ringFailures.slice(0, 6) };
        const footAfter = JSON.parse(await evalCtx(frame, measureExpr));
        record.checks["P7-footer"] = {
          pass: Math.abs((footBefore.foot ?? 0) - (footAfter.foot ?? 0)) <= 1,
          details: Math.abs((footBefore.foot ?? 0) - (footAfter.foot ?? 0)) <= 1 ? [] : [`footer ${footBefore.foot}px -> ${footAfter.foot}px across the save`],
        };
      }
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
    await control.close().catch(() => {});
    staticServer.close();
    proxyServer.close();
    for (const timer of delayTimers) clearTimeout(timer);
    // Windows holds the profile files for a moment after exit: retry, then
    // leave the residue to the OS temp cleaner rather than fail the run.
    for (const dir of [profileDir, workDir]) {
      for (let attempt = 0; attempt < 12; attempt += 1) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
          break;
        } catch {
          await sleep(500);
        }
      }
    }
  };

  try {
    const only = process.env.WEAVE_VISUAL_ONLY;
    for (const shot of shots) {
      const shotName = shot.name ?? `${shot.fixture}-${shot.width}-${shot.theme}`;
      if (only && !shotName.includes(only)) continue;
      await runShot(shot);
    }

    // P7: the launcher and the control page draw the same skeleton.
    if (navRects.launcher && navRects.control) {
      const equal = navRects.launcher.sections.every((rect, index) => {
        const other = navRects.control.sections[index];
        return other && rect.every((value, axis) => Math.abs(value - other[axis]) <= 1);
      });
      report.shots.push({
        name: "nav-skeleton-compare",
        checks: { "P7-skeleton": { pass: equal, details: equal ? [] : [`launcher ${JSON.stringify(navRects.launcher.sections)} vs control ${JSON.stringify(navRects.control.sections)}`] } },
      });
      console.log(`${equal ? "PASS" : "FAIL"} nav-skeleton-compare`);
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
