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
  armCell,
  cellOf,
  choose,
  click,
  fireKey,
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
  assert.equal(walk(btn, (n) => n.tagName === "SVG").length, 1, "an enabled copy carries the icon");
  click(btn);
  assert.deepEqual(env.calls.copy, [CALL_ID], "magpie.copy was called synchronously inside the click handler");
  assert.match(cellOf(env, "swarm", "id").textContent, /已复制/);
  const ok = walk(cellOf(env, "swarm", "id"), (n) => n.classList && n.classList.contains("ok"))[0];
  assert.equal(ok.getAttribute("role"), "status", "已复制 is its own status element");
  assert.equal(walk(cellOf(env, "swarm", "id"), (n) => n.tagName === "SVG").length, 0, "已复制 replaces the icon");
  assert.equal(env.nodes.get("status").textContent, "", "a live id copies without any warning");
  await settle(); // the 1.6 s hold fires on the fake timers
  assert.ok(!/已复制/.test(cellOf(env, "swarm", "id").textContent), "the icon is back");
  assert.equal(walk(copyButtonOf(env, "swarm"), (n) => n.tagName === "SVG").length, 1, "the icon returns with the id");
});

test("copy: an id that is not live yet (未设置 / 已停用) copies with a warning in the status line", async () => {
  const off = runPanel({
    models: CATALOG,
    options: { pairs: [{ id: "swarm", lead: LEAD, worker: WORKER, enabled: false }] },
  });
  await settle();
  click(copyButtonOf(off, "swarm"));
  assert.deepEqual(off.calls.copy, [CALL_ID]);
  assert.equal(off.nodes.get("status").textContent, "已复制 " + CALL_ID + "，但它现在还用不了（已停用）。");

  const unconfigured = runPanel({ models: CATALOG, options: { pairs: [] } });
  await settle();
  const copy = copyButtonOf(unconfigured, "swarm");
  assert.equal(copy.disabled, true, "no lead: the copy button is disabled");
  click(copy);
  assert.deepEqual(unconfigured.calls.copy, [], "the placeholder swarm/… is never copied");
  assert.equal(unconfigured.nodes.get("status").textContent, "还没有调用 id 可复制。先选协调者，再点「保存」。");
});

test("copy: without magpie.copy the click selects the id and shows the Ctrl+C fallback", async () => {
  const env = runPanel({ models: CATALOG, options: swarmOnly(), copy: false });
  await settle();
  click(copyButtonOf(env, "swarm"));
  assert.equal(env.selection.ranges.length, 1);
  const t = walk(cellOf(env, "swarm", "id"), (n) => n.classList && n.classList.contains("t"))[0];
  assert.equal(env.selection.ranges[0].node, t, "the call id text is selected");
  assert.equal(env.nodes.get("status").textContent, "没法自动复制，已选中 " + CALL_ID + "，按 Ctrl+C（Mac 按 ⌘C）复制。");
});

test("copy: a throwing magpie.copy falls back to selection plus the 没法自动复制 wording", async () => {
  const env = runPanel({
    models: CATALOG,
    options: swarmOnly(),
    copy: () => {
      throw new Error("denied");
    },
  });
  await settle();
  click(copyButtonOf(env, "swarm"));
  assert.equal(env.nodes.get("status").textContent, "没法自动复制，已选中 " + CALL_ID + "，按 Ctrl+C（Mac 按 ⌘C）复制。");
  assert.equal(env.selection.ranges.length, 1, "the id is selected for the manual copy");
});

test("copy: a saved row the engine refuses warns 设置有问题 instead of claiming it is live", async () => {
  const env = runPanel({ models: CATALOG, options: { pairs: [{ lead: LEAD, worker: WORKER, workflow: 42 }] } });
  await settle();
  assert.match(cellOf(env, "swarm", "st").textContent, /需修复/);
  click(copyButtonOf(env, "swarm"));
  assert.deepEqual(env.calls.copy, [CALL_ID]);
  assert.equal(env.nodes.get("status").textContent, "已复制 " + CALL_ID + "，但它现在还用不了（设置有问题）。");
});

test("copy: a draft edit that is not saved yet copies with a 还没保存 warning", async () => {
  const env = runPanel({ models: CATALOG, options: swarmOnly() });
  await settle();
  armCell(env, "swarm", "lead");
  choose(env, "glm/glm-5.3");
  click(copyButtonOf(env, "swarm"));
  const draftId = "swarm/glm-5.3+hy4flash";
  assert.deepEqual(env.calls.copy, [draftId]);
  assert.equal(env.nodes.get("status").textContent, "已复制 " + draftId + "，但它现在还用不了（还没保存）。");
});

test("copy: a draft that fails admission copies with a 当前改动有问题 warning", async () => {
  const env = runPanel({ options: { pairs: [] } });
  await settle();
  click(cellOf(env, "swarm", "lead").querySelector(".v"));
  const typer = walk(cellOf(env, "swarm", "lead"), (n) => n.classList && n.classList.contains("typer"))[0];
  typer.value = "swarm/auto";
  fireKey(typer, "Enter");
  click(copyButtonOf(env, "swarm"));
  assert.deepEqual(env.calls.copy, ["swarm/auto"]);
  assert.match(env.nodes.get("status").textContent, /当前改动有问题/);
  assert.match(env.nodes.get("status").textContent, /swarm\/auto/);
});

test("copy: a duplicate row the engine drops copies silently when another row serves the id", async () => {
  const env = runPanel({ models: [], options: { pairs: [{ lead: LEAD, worker: WORKER }, { lead: LEAD, worker: WORKER }] } });
  await settle();
  const chips = walk(env.nodes.get("combos"), (n) => n.getAttribute && n.getAttribute("data-act") === "pick-combo");
  click(chips[1]);
  await settle();
  assert.match(cellOf(env, "swarm", "st").textContent, /需修复/, "the dropped duplicate is not shown as online");
  click(copyButtonOf(env, "swarm"));
  assert.deepEqual(env.calls.copy, [CALL_ID]);
  assert.equal(env.nodes.get("status").textContent, "", "the id is live via the first row: no warning");
});

test("copy: a broken stored row copies silently when another row serves the derived id", async () => {
  const env = runPanel({ models: CATALOG, options: { pairs: [{ lead: LEAD, worker: "" }, { lead: LEAD, worker: LEAD }] } });
  await settle();
  click(copyButtonOf(env, "swarm"));
  assert.deepEqual(env.calls.copy, ["swarm/kimi-k31"]);
  assert.equal(env.nodes.get("status").textContent, "", "the id is live via the other row: no warning");
});

test("copy: a duplicate whose only other row is disabled warns 已停用", async () => {
  const env = runPanel({
    models: CATALOG,
    options: { pairs: [{ lead: LEAD, worker: WORKER, enabled: false }, { lead: LEAD, worker: WORKER }] },
  });
  await settle();
  const chips = walk(env.nodes.get("combos"), (n) => n.getAttribute && n.getAttribute("data-act") === "pick-combo");
  click(chips[1]);
  await settle();
  const st = cellOf(env, "swarm", "st").textContent;
  assert.match(st, /需修复/, "the shadowed enabled duplicate is not shown as online");
  assert.match(st, /它已停用，这个调用 id 现在用不了/, "the hint names the stopped shadowing row");
  click(copyButtonOf(env, "swarm"));
  assert.deepEqual(env.calls.copy, [CALL_ID]);
  assert.equal(env.nodes.get("status").textContent, "已复制 " + CALL_ID + "，但它现在还用不了（已停用）。");
});

test("copy: a non-ASCII model short name derives no id: the button is disabled and explains why", async () => {
  const env = runPanel({ models: CATALOG, options: { pairs: [{ lead: "dumate/中文", worker: "dumate/中文" }] } });
  await settle();
  const copy = copyButtonOf(env, "swarm");
  assert.equal(copy.disabled, true);
  assert.equal(copy.title, "这个模型名里没有字母或数字，生成不了调用 id，请换一个模型");
  click(copy);
  assert.deepEqual(env.calls.copy, [], "the placeholder id is never copied");
  assert.equal(env.nodes.get("status").textContent, "这个模型名里没有字母或数字，生成不了调用 id。请换一个模型，再点「保存」。");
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

test("a long unbreakable id wraps inside the banner, the remark row and the status line (no 300px blowout)", () => {
  // The 70-char "swarm/<64>" tokens land in these three containers (a refused
  // dup write, the 重名 remark, the copied-id warning); each must wrap.
  assert.match(STYLE, /\.banner\{[^}]*overflow-wrap:anywhere/, "the banner wraps");
  assert.match(STYLE, /\.nt\{[^}]*overflow-wrap:anywhere/, "the remark row wraps");
  assert.match(STYLE, /#status\{[^}]*overflow-wrap:anywhere/, "the status line wraps");
});

test("the status line and the hint keep a bottom margin off whatever section follows", () => {
  assert.match(STYLE, /#status\{margin:8px 2px;/, "#status: 8px top and bottom");
  assert.match(STYLE, /\.hint\{margin:8px 2px;/, ".hint: 8px top and bottom");
  assert.doesNotMatch(STYLE, /#status\{margin:8px 2px 0/, "no zero bottom margin on #status");
  assert.doesNotMatch(STYLE, /\.hint\{margin:8px 2px 0/, "no zero bottom margin on .hint");
});

test("every focusable element has a focus ring rule (column head and typer included)", () => {
  assert.match(STYLE, /\.hd:focus-visible[^{]*\{outline:2px solid var\(--accent\)/, "the .hd column head shows a ring when apply/undo moves focus onto it");
  for (const cls of ["cid", "apply", "undo", "chip", "addc", "nt-btn", "v", "typer", "upd-hd", "help-hd"]) {
    assert.ok(STYLE.includes(`.${cls}:focus-visible`), `.${cls} has a focus ring rule`);
  }
  assert.match(STYLE, /td:has\(>\.roam:focus-visible\)\{outline:2px solid var\(--accent\);outline-offset:-2px\}/, "the roaming select paints its cell ring via :has() as its own rule");
  assert.match(STYLE, /td\.focused\{outline:2px solid var\(--accent\);outline-offset:-2px\}/, "the .focused fallback ring is a separate rule that survives without :has()");
  for (const m of STYLE_NO_COMMENTS.matchAll(/([^{}]+)\{/g)) {
    const sel = m[1].trim();
    if (sel.startsWith("@")) continue;
    if (sel.includes(":has(")) assert.ok(!sel.includes(".focused"), `a :has() selector list must not also carry .focused: ${sel}`);
  }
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
  assert.ok(/\.chip\.dirty \.ct::after\{content:"";display:inline-block;width:6px;height:6px/.test(STYLE), "a dirty chip carries the same drawn disc");
  assert.ok(/\.chip\.on\.dirty \.ct::after\{background:currentColor\}/.test(STYLE), "the disc stays visible on the filled selected chip");
  assert.ok(/\.off \.m:not\(\.ditto\):not\(\.na\),\.off \.cid \.t\{text-decoration:line-through/.test(STYLE), "the strike is text-decoration");
  assert.match(cellOf(env, "swarm", "st").textContent, /启用/, "the state is a word");
});