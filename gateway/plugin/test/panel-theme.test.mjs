// Copy plumbing, host-contract statics and motion for the 0.26 Swarm-only
// Swarm panel: the synchronous magpie.copy gesture with its 已复制 hold, the
// warnings for not-yet-live ids, the selection fallback when there is no copy
// bridge, the zh-CN pin, and the panel.html style contract (host tokens only,
// no inner scroll, serif only on the mode name, motion ≤ 400 ms with a reduced
// rule). Runs panel.js against the fake DOM.
import test from "node:test";
import assert from "node:assert/strict";

import { pairComboId } from "../pairs.mjs";
import {
  CATALOG,
  LEAD,
  PANEL_HTML,
  WORKER,
  cellOf,
  click,
  runPanel,
  settle,
  walk,
} from "./fake-dom.mjs";

const STYLE = /<style>([\s\S]*?)<\/style>/.exec(PANEL_HTML)[1];
const STYLE_NO_COMMENTS = STYLE.replace(/\/\*[\s\S]*?\*\//g, "");

test("the audited <style> block is the real one (the capture starts at the style element, not inside a comment)", () => {
  assert.equal((PANEL_HTML.match(/<style>/g) || []).length, 1, "exactly one inline style element");
  assert.ok(!/<script|<meta|<html/i.test(STYLE), "the captured block holds no markup");
  assert.ok(STYLE.includes("--magpie-fg,CanvasText"), "the captured block is the host-token sheet");
});
const swarmOnly = () => ({ pairs: [{ id: "swarm", lead: LEAD, worker: WORKER }] });
const CALL_ID = "swarm/" + pairComboId(LEAD, WORKER);
const copyButtonOf = (env, mode) => walk(cellOf(env, mode, "id"), (n) => n.getAttribute && n.getAttribute("data-act") === "copy")[0] ?? null;

// ---- copy --------------------------------------------------------------------

test("copy: magpie.copy runs synchronously in the click handler; the icon becomes 已复制 for 1.6 s", async () => {
  const env = runPanel({ models: CATALOG, options: swarmOnly() });
  await settle();
  const btn = copyButtonOf(env, "swarm");
  assert.equal(btn.getAttribute("data-copy"), CALL_ID);
  assert.equal(btn.getAttribute("aria-label"), "复制调用 id " + CALL_ID);
  click(btn);
  assert.deepEqual(env.calls.copy, [CALL_ID], "magpie.copy was called synchronously inside the click handler");
  assert.match(cellOf(env, "swarm", "id").textContent, /已复制/);
  const ok = walk(cellOf(env, "swarm", "id"), (n) => n.classList && n.classList.contains("ok"))[0];
  assert.equal(ok.getAttribute("role"), "status", "已复制 is its own status element");
  assert.equal(env.nodes.get("status").textContent, "", "a live id copies without any warning");
  await settle(); // the 1.6 s hold fires on the fake timers
  assert.ok(!/已复制/.test(cellOf(env, "swarm", "id").textContent), "the icon is back");
});

test("copy: an id that is not live yet (未配置 / 已停用) copies with a warning in the status line", async () => {
  const off = runPanel({
    models: CATALOG,
    options: { pairs: [{ id: "swarm", lead: LEAD, worker: WORKER, enabled: false }] },
  });
  await settle();
  click(copyButtonOf(off, "swarm"));
  assert.deepEqual(off.calls.copy, [CALL_ID]);
  assert.equal(off.nodes.get("status").textContent, CALL_ID + " 还没上线（已停用）：已复制，但客户端里还调不到它。");

  const unconfigured = runPanel({ models: CATALOG, options: { pairs: [] } });
  await settle();
  const copy = copyButtonOf(unconfigured, "swarm");
  assert.equal(copy.disabled, true, "no lead: the copy button is disabled");
  click(copy);
  assert.deepEqual(unconfigured.calls.copy, [], "the placeholder swarm/… is never copied");
  assert.equal(unconfigured.nodes.get("status").textContent, "还没有可复制的调用 id：先选协调者，再点列头「应用」。");
});

test("copy: without magpie.copy the click selects the id and shows the Ctrl+C fallback", async () => {
  const env = runPanel({ models: CATALOG, options: swarmOnly(), copy: false });
  await settle();
  click(copyButtonOf(env, "swarm"));
  assert.equal(env.selection.ranges.length, 1);
  const t = walk(cellOf(env, "swarm", "id"), (n) => n.classList && n.classList.contains("t"))[0];
  assert.equal(env.selection.ranges[0].node, t, "the call id text is selected");
  assert.equal(env.nodes.get("status").textContent, "无法写入剪贴板，已选中 " + CALL_ID + "，按 Ctrl+C（Mac 为 ⌘C）复制");
});

test("copy: a throwing magpie.copy falls back to selection plus the 无法写入剪贴板 wording", async () => {
  const env = runPanel({
    models: CATALOG,
    options: swarmOnly(),
    copy: () => {
      throw new Error("denied");
    },
  });
  await settle();
  click(copyButtonOf(env, "swarm"));
  assert.equal(env.nodes.get("status").textContent, "无法写入剪贴板，已选中 " + CALL_ID + "，按 Ctrl+C（Mac 为 ⌘C）复制");
  assert.equal(env.selection.ranges.length, 1, "the id is selected for the manual copy");
});

// ---- the zh-CN pin -------------------------------------------------------------

test("after the host rewrites <html lang>, the panel root still says zh-CN", async () => {
  const env = runPanel({ models: CATALOG, options: swarmOnly() });
  await settle();
  env.documentElement.setAttribute("lang", "en");
  assert.equal(env.nodes.app.getAttribute("lang"), "zh-CN");
});

// ---- the static style contract -----------------------------------------------

test("colors come from Magpie tokens only (system colors and hex only as var() fallbacks)", () => {
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(STYLE_NO_COMMENTS), "no hex literals in the panel style (comments aside)");
  const colorDecls = [...STYLE_NO_COMMENTS.matchAll(/(?:^|[;{])\s*(color|background(?:-color)?|border(?:-left)?-color|outline-color|box-shadow|text-decoration-color)\s*:\s*([^;}]+)/g)];
  assert.ok(colorDecls.length > 10, "there are color declarations to audit");
  for (const [, prop, value] of colorDecls) {
    const clean = value.trim();
    if (/\bvar\(/.test(clean)) continue;
    if (/^(transparent|none|currentColor|inherit)\b/.test(clean)) continue;
    if (prop === "box-shadow" && /^inset 3px 0 0 var\(/.test(clean)) continue;
    assert.fail(`${prop}: ${clean} is not a Magpie token`);
  }
  for (const m of STYLE_NO_COMMENTS.matchAll(/CanvasText|GrayText|Highlight(Text)?|Field/g)) {
    const before = STYLE_NO_COMMENTS.slice(0, m.index);
    assert.ok(/var\([^)]*$/.test(before), `${m[0]} outside a var() fallback`);
  }
  assert.ok(/--magpie-muted,GrayText/.test(STYLE));
  assert.ok(/--magpie-fg,CanvasText/.test(STYLE));
  assert.ok(/@supports \(color:color-mix/.test(STYLE));
  assert.ok(/html\[data-magpie-wall\]\{--rule:color-mix/.test(STYLE), "the wallpaper line token is raised");
  assert.ok(/html\[data-theme=dark\]\{--tint:color-mix/.test(STYLE), "the dark tint is raised");
  assert.ok(/html\[data-magpie-wall\]\[data-theme=light\]\{--sec:var\(--magpie-fg-2/.test(STYLE), "wall-light secondary text uses fg-2");
  assert.ok(/html\[data-theme=dark\]\{--sec:var\(--magpie-fg-2/.test(STYLE), "dark/wall-dark secondary text uses fg-2");
  assert.ok(/html\[data-magpie-wall\]\[data-theme=light\]\{--accent:color-mix\(in srgb,var\(--magpie-accent/.test(STYLE), "wall-light accent text is nudged to clear 4.5:1 on the tint");
  assert.ok(/html,body\{[^}]*background:transparent/.test(STYLE), "the host paints the background");
});

test("no inner scrolling and no height cap: the panel reports its natural height", () => {
  assert.ok(!/overflow\s*:/.test(STYLE.replace(/overflow-wrap/g, "")), "no overflow rules (no inner scrollbars)");
  assert.ok(!/overflow-[xy]\s*:/.test(STYLE), "no overflow-x/y rules");
  assert.ok(!/max-height|min-height:\s*[1-9]\d{2,}px/.test(STYLE), "no height caps");
});

test("every focusable element has a focus ring rule (column head and typer included)", () => {
  assert.match(STYLE, /\.hd:focus-visible[^{]*\{outline:2px solid var\(--accent\)/, "the .hd column head shows a ring when apply/undo moves focus onto it");
  for (const cls of ["cid", "apply", "undo", "chip", "addc", "nt-btn", "v", "typer"]) {
    assert.ok(STYLE.includes(`.${cls}:focus-visible`), `.${cls} has a focus ring rule`);
  }
  assert.ok(STYLE.includes("td:has(>.roam:focus-visible)"), "the roaming select paints its cell ring via :has()");
  assert.match(STYLE, /td\.focused\{outline:2px solid var\(--accent\)/, "the .focused fallback ring survives without :has()");
});

test("type scale: section/band titles are 11.5px, cap/pv are 12px, and the call-id token is nowrap", () => {
  assert.match(STYLE, /\.sec-t\{font-size:11\.5px;/);
  assert.match(STYLE, /tr\.r-sec th\{[^}]*font-size:11\.5px;/);
  assert.match(STYLE, /\.cap\{display:block;font-size:12px;/);
  assert.match(STYLE, /\.pv\{display:block;font-size:12px;/);
  assert.match(STYLE, /\.nw\{white-space:nowrap\}/);
});

test("the serif face is only on the mode name", () => {
  assert.ok(/\.nm\{font-family:var\(--serif\)/.test(STYLE));
  assert.equal((STYLE.match(/var\(--serif\)/g) || []).length, 1, "--serif is referenced exactly once");
});

test("every animation is ≤ 400 ms and reduced-motion zeroes them all", () => {
  const durations = [...STYLE.matchAll(/animation:[^;]*?(\d+)\s*ms/g)].map((m) => Number(m[1]));
  assert.ok(durations.length >= 2, "there are animations to check");
  for (const d of durations) assert.ok(d <= 400, `animation ${d}ms exceeds 400ms`);
  const transitions = [...STYLE.matchAll(/transition:[^;]*?(\d+)\s*ms/g)].map((m) => Number(m[1]));
  for (const d of transitions) assert.ok(d <= 400, `transition ${d}ms exceeds 400ms`);
  assert.ok(/@media \(prefers-reduced-motion:reduce\)\{\*,\*::before,\*::after\{animation:none!important;transition:none!important\}\}/.test(STYLE));
});

test("the host contract statics: one roaming select at build, dot/dot-free states are not color-only", async () => {
  const env = runPanel({ models: CATALOG, options: swarmOnly() });
  await settle();
  const selects = walk(env.body, (n) => n.tagName === "SELECT");
  assert.equal(selects.length, 1, "exactly one native select");
  assert.equal(selects[0].parentNode, env.nodes.park, "parked until armed");
  assert.ok(/\.dirty \.m::after,\.dirty \.cid \.t::after\{content:""/.test(STYLE), "the dirty dot is a drawn disc (value and call id)");
  assert.ok(/\.off \.m:not\(\.ditto\):not\(\.na\),\.off \.cid \.t\{text-decoration:line-through/.test(STYLE), "the strike is text-decoration");
  assert.match(cellOf(env, "swarm", "st").textContent, /在线/, "the state is a word");
});