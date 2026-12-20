// Static assertions + fake-DOM behaviour for the Weave mode panel (the
// panel.html shell + panel.js). The traps the probe already paid for stay
// pinned: an ABSOLUTE bridge path is refused by magpie's page policy, a panel
// that was never declared in package.json never appears in a provider's
// editor, the provider gate fails closed, the shell carries no inline script,
// and control-service.mjs renderUi's tag contract holds. The 0.22 rewrite
// replaces the pair-table checks with the fixed three-mode-card contract:
// static structure, host-token-only styling, the slots save/reset flows and
// the control-page 401/409 handling.
//
// Run with: node --test test/*.test.mjs (from gateway/plugin).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  PLUGIN_DIR,
  PANEL_HTML as html,
  PANEL_JS as js,
  PANEL_IDS,
  runPanel,
  settle,
  walk,
  plainClone,
  deferred,
  click,
  fire,
  fireKey,
  chipStateOf,
  chipTextOf,
  CATALOG,
  LEAD,
  WORKER,
} from "./fake-dom.mjs";

const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, "package.json"), "utf8"));
const css = (html.match(/<style>([\s\S]*?)<\/style>/) ?? [])[1] ?? "";

const REV = "a".repeat(64);
const jsonResponse = (status, data) => ({ ok: status >= 200 && status < 300, status, json: async () => data });
const controlState = (pairs, extra = {}) => ({ ok: true, mode: "hot", hot: true, revision: REV, pairs, ...extra });
const FUSION_PAIR = { id: "fusion", name: "手工名", lead: LEAD, worker: WORKER };
const SWARM_PAIR = { id: "swarm", workflow: "swarm", name: "Swarm · glm-5.3", lead: "glm/glm-5.3", worker: "glm/glm-5.3" };
const ADVISOR_PAIR = { id: "advisor", workflow: "advisor", name: "Advisor · kimi-k3", lead: "dumate/kimi-k3", worker: "dumate/kimi-k3" };

// ---- package.json -----------------------------------------------------------

test("package.json declares the Fusion panel in the provider slot", () => {
  assert.equal(Array.isArray(pkg.magpie.panels), true);
  assert.deepEqual(pkg.magpie.panels, [
    {
      slot: "provider",
      file: "panel.html",
      title: "Weave",
      titles: { zh: "Weave（织流）", "zh-TW": "Weave（織流）", en: "Weave" },
    },
  ]);
  // magpie's limit is 8 panels per plugin; this one is not near it.
  assert.ok(pkg.magpie.panels.length <= 8);
});

test("package.json exposes the Magpie icon and localized panel titles", () => {
  const icon = pkg.magpie.icon;
  assert.equal(typeof icon, "string");
  assert.ok(icon.length > 0 && icon.length <= 4096, "the inline SVG icon stays compact (<=4KB)");
  assert.match(icon, /^data:image\/svg\+xml(;base64)?,/);
  const payload = icon.slice(icon.indexOf(",") + 1);
  const svg = icon.includes(";base64") ? Buffer.from(payload, "base64").toString("utf8") : decodeURIComponent(payload);
  assert.match(svg, /^<svg[\s>]/, "the data URI decodes to an SVG element");
  assert.match(svg, /<\/svg>\s*$/);
  assert.match(svg, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  const titles = pkg.magpie.panels[0].titles;
  assert.deepEqual(titles, { zh: "Weave（织流）", "zh-TW": "Weave（織流）", en: "Weave" });
  for (const locale of ["zh", "zh-TW", "en"]) {
    assert.equal(typeof titles[locale], "string");
    assert.ok(titles[locale].trim().length > 0, `titles.${locale} is non-empty`);
  }
});

test("package.json has no separate sidebar page; only the provider panel", () => {
  assert.equal("page" in pkg.magpie, false, "no standalone magpie.page");
  for (const file of ["panel.html", "panel.js", "control-service.mjs", "pairs-cli.mjs"]) {
    assert.ok(pkg.files.includes(file), `files must list ${file}`);
  }
  for (const gone of ["page.html", "page-mode.js"]) {
    assert.ok(!pkg.files.includes(gone), `files must not list ${gone}`);
    assert.equal(fs.existsSync(path.join(PLUGIN_DIR, gone)), false, `${gone} must be deleted`);
    assert.doesNotMatch(js, new RegExp(gone.replace(".", "\\.")), `panel.js must not reference ${gone}`);
  }
  assert.doesNotMatch(js, /FUSION_PAGE_MODE/);
  // models.js and pairs.js are host-written runtime artifacts, never packaged.
  assert.ok(!pkg.files.includes("models.js"), "models.js must not be packaged");
  assert.ok(!pkg.files.includes("pairs.js"), "pairs.js must not be packaged");
});

test("package.json declares the pairs option with an empty-array default", () => {
  assert.deepEqual(pkg.magpie.options, { leadModel: "", workerModel: "", pairs: [], servicePort: 39427 });
});

// ---- the shell's script/style contract ---------------------------------------

test("panel.html loads the bridge by its RELATIVE path (an absolute one is refused)", () => {
  assert.match(html, /<script src="_magpie\/bridge\.js"><\/script>/);
  assert.doesNotMatch(html, /src="\//, "no root-absolute script source");
  assert.doesNotMatch(html, /src="https?:/, "no remote script");
  assert.doesNotMatch(html, /src="\/_magpie\/bridge\.js"/, "the probe's absolute-path trap");
});

test("panel.html references no separate page shell or static models.js/pairs.js", () => {
  assert.doesNotMatch(html, /page\.html/, "panel.html must not reference the retired page");
  assert.doesNotMatch(html, /page-mode\.js/, "panel.html must not carry a page marker");
  assert.doesNotMatch(html, /<script[^>]*models\.js/);
  assert.doesNotMatch(html, /<script[^>]*pairs\.js/);
});

test("panel.html has no inline script (the page policy has no 'unsafe-inline' for scripts)", () => {
  const inlineScripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/g)];
  assert.deepEqual(inlineScripts.map((m) => m[0]), []);
  // Same for inline event handlers (blocked by the same policy).
  assert.doesNotMatch(html, /\son[a-z]+\s*=/);
});

test("the renderUi contract: viewport meta, bridge script and panel.js tag, each exactly once", () => {
  const viewport = '<meta name="viewport" content="width=device-width, initial-scale=1">';
  assert.equal(html.split(viewport).length - 1, 1, "the exact viewport meta, once");
  assert.equal(html.split('<script src="_magpie/bridge.js"></script>').length - 1, 1, "the exact bridge tag, once");
  assert.equal(html.split('<script src="panel.js" defer></script>').length - 1, 1, "the exact panel.js tag, once");
  // renderUi refuses anything that keeps the launcher scripts: only those two
  // script tags exist and neither is inline (checked above).
  assert.equal((html.match(/<script\b/g) ?? []).length, 2);
});

test("every static id panel.js looks up exists in the shell", () => {
  for (const id of PANEL_IDS) {
    assert.ok(html.includes(`id="${id}"`), `panel.html carries #${id}`);
  }
});

// ---- the three fixed mode cards ------------------------------------------------

test("three sections in fixed order, each with name/chip/switch/call id/copy/pickers", () => {
  const order = ["fusion", "swarm", "advisor"].map((mode) => html.indexOf(`id="mode-${mode}"`));
  assert.ok(order.every((index) => index >= 0), "all three sections exist");
  assert.ok(order[0] < order[1] && order[1] < order[2], "fusion -> swarm -> advisor, fixed order");
  for (const mode of ["fusion", "swarm", "advisor"]) {
    assert.match(html, new RegExp(`<h3 class="mode-name" id="mode-name-${mode}">`), `${mode}: the serif h3`);
    assert.ok(html.includes(`id="chip-${mode}"`), `${mode}: the chip`);
    assert.match(html, new RegExp(`<button type="button" class="switch" id="switch-${mode}" role="switch"`), `${mode}: the switch`);
    assert.ok(html.includes(`<code class="callid" id="callid-${mode}">weave/${mode}</code>`), `${mode}: the fixed call id`);
    assert.ok(html.includes(`id="copy-${mode}"`), `${mode}: the copy button`);
    assert.match(html, new RegExp(`<select id="lead-${mode}"`), `${mode}: the lead picker`);
    assert.match(html, new RegExp(`<select id="worker-${mode}"`), `${mode}: the worker picker`);
  }
});

test("the pair-table machinery is gone from the shell and from panel.js", () => {
  assert.doesNotMatch(html, /add-pair|pairs-list|pair-delete|pair-row|create-(fusion|swarm|advisor)|links-(fusion|swarm|advisor)|delete-note|workflow-cards|reset-pairs|reset-confirm|feed-note|state-(fusion|swarm|advisor)/);
  assert.doesNotMatch(js, /MAX_PAIRS|newPairId|availableModeId|usedPairIds|addRow\b|deleteRow\b|createMode|renderModeCards|takeRowKey|workflowProblemOf|workflowSigValue|randomPairSuffix|beforeunload/);
  assert.doesNotMatch(js, /-\$\{index\}/, "no -2/-3 id suffixes");
});

test("switch, copy and section accessibility wiring is static", () => {
  for (const [mode, name] of [["fusion", "Fusion"], ["swarm", "Swarm"], ["advisor", "Advisor"]]) {
    assert.match(html, new RegExp(`id="switch-${mode}" role="switch" aria-checked="false" aria-label="启用 ${name}"`), `${mode}: switch name 启用 ${name}`);
    assert.ok(html.includes(`aria-label="复制调用 id weave/${mode}"`), `${mode}: copy names the call id`);
    assert.ok(html.includes(`aria-labelledby="mode-name-${mode}"`), `${mode}: section labelled by its h3`);
  }
});

test("panel.html carries the 0.22 copy: intro, purposes, hints, options and notes", () => {
  assert.match(html, /启用并保存后，在本供应商页点「重新获取模型」，再按调用 id 选用。/);
  for (const purpose of ["日常委派，分工执行与验收", "拆分任务，多路并行协作", "主模型动手，顾问只读审阅"]) {
    assert.match(html, new RegExp(purpose));
  }
  for (const hint of [
    "处理日常请求、安排工作并审查结果",
    "执行委派的任务；留空则与 Lead 相同",
    "拆分并分派任务",
    "并行执行子任务；留空则与协调者相同",
    "执行任务",
    "只读审阅；留空则与主模型相同",
  ]) {
    assert.match(html, new RegExp(hint));
  }
  assert.match(html, /1–4，默认 3/);
  assert.match(html, /留空则与工人相同/);
  assert.match(html, /1–50，默认 10；仅「定期」使用/);
  assert.match(html, /清空此模式/);
  assert.match(html, /放弃所有未保存的更改，并从 pairs\.json 重新读取？/);
  assert.match(html, /保存 Weave 模式/);
  for (const note of [
    "省钱：Lead、协调者、主模型选强模型；Sidekick、工人、顾问选便宜得多的模型。",
    "更改先记在本页，点「保存 Weave 模式」才写入。保存后下一条请求生效，进行中的请求沿用原设置，不重启 Magpie。",
    "停用或未配置的模式不会注册；还在用旧调用 id 的请求会收到明确的报错，提示改用哪个 id。",
    "没有独立的上下文压缩模型：压缩由客户端按声明的上下文上限驱动。",
  ]) {
    assert.match(html, new RegExp(note.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  // Placeholders, tags and loading copy.
  assert.match(html, /（未设置——与 Lead 相同）/);
  assert.match(html, /（同工人）/);
  assert.match(html, /加载中…/);
  assert.match(html, /未注册/);
});

// ---- styling -------------------------------------------------------------------

test("colors come only from --magpie-* tokens; system colors and hex are var() fallbacks only", () => {
  assert.doesNotMatch(css, /--magpie-danger/, "--magpie-danger is not a Magpie token");
  const allowed = new Set([
    "bg", "card", "fg", "fg-2", "muted", "faint", "line", "accent",
    "accent-soft", "accent-fg", "green", "red", "amber", "font", "code", "pane",
  ]);
  for (const match of css.matchAll(/--magpie-([a-z0-9-]+)/g)) {
    assert.ok(allowed.has(match[1]), `--magpie-${match[1]} must be a documented host token`);
  }
  const withoutVars = css.replace(/var\([^)]*\)/g, "");
  assert.doesNotMatch(withoutVars, /#[0-9a-f]{3,8}\b/i, "raw hex only inside var() fallbacks");
  assert.doesNotMatch(
    withoutVars,
    /\b(CanvasText|GrayText|ButtonText|ButtonFace|ButtonBorder|FieldText|Highlight|HighlightText|Canvas|LinkText)\b/,
    "system colors only inside var() fallbacks",
  );
});

test("dark styling keys on [data-theme], never prefers-color-scheme", () => {
  assert.doesNotMatch(css, /prefers-color-scheme/);
  assert.match(css, /\[data-theme="dark"\]/, "dark overrides exist and key on the host attribute");
});

test("the ground stays transparent and wallpaper re-maps quiet text to fg-2", () => {
  assert.match(css, /html,body\{margin:0;padding:0;background:transparent\}/);
  assert.match(css, /html\[data-magpie-wall\]\{--w-quiet:var\(--w-ink-2\)\}/);
});

test("no inner scrolling and no height caps anywhere", () => {
  assert.doesNotMatch(css, /\boverflow(-x|-y)?\s*:[^}]*\b(auto|scroll)\b/, "no overflow auto/scroll");
  assert.doesNotMatch(css, /max-height/, "no max-height");
});

test("serif is reserved for the three mode names", () => {
  assert.equal((css.match(/var\(--w-display\)/g) ?? []).length, 1, "--w-display is used exactly once");
  assert.match(css, /\.mode-name\{font:600 15px\/1\.3 var\(--w-display\)/);
});

test("all motion is <=400ms, nothing loops, and the reduced-motion block strips transform/filter", () => {
  assert.doesNotMatch(css, /\binfinite\b/, "no infinite animations");
  for (const match of css.matchAll(/(?:transition|animation)[^;{}]*/g)) {
    for (const duration of match[0].matchAll(/(\d+(?:\.\d+)?)(m?s)\b/g)) {
      const ms = duration[2] === "ms" ? Number(duration[1]) : Number(duration[1]) * 1000;
      assert.ok(ms <= 400, `"${match[0].trim()}" exceeds 400ms`);
    }
  }
  const reducedIndex = css.indexOf("@media (prefers-reduced-motion:reduce)");
  assert.ok(reducedIndex >= 0, "a reduced-motion block exists");
  const reduced = css.slice(reducedIndex);
  assert.match(reduced, /transform:\s*none/);
  assert.match(reduced, /filter:\s*none/);
});

test("the panel root keeps lang=zh-CN and the CSS has no data: URLs", () => {
  assert.match(html, /<main class="panel" id="panel" lang="zh-CN">/);
  assert.doesNotMatch(css, /data:/, "no data: URLs in CSS (the control page CSP blocks them)");
});

// ---- panel.js static contracts ---------------------------------------------------

test("panel.js loads .generated/models.js and .generated/pairs.js, both retried with backoff (cache-busted)", () => {
  assert.match(js, /const MODELS_SRC = "\.\/\.generated\/models\.js";/);
  assert.match(js, /const PAIRS_SRC = "\.\/\.generated\/pairs\.js";/);
  assert.match(js, /const RETRY_DELAYS_MS = \[250, 750, 1500, 2500\];/);
  assert.match(js, /MODELS_SRC\}\?t=\$\{Date\.now\(\)\}/, "the catalog retries use a cache-busting query");
  assert.match(js, /PAIRS_SRC\}\?t=\$\{Date\.now\(\)\}/, "the feed load cache-busts from the first attempt (it is data)");
  assert.match(js, /MAGPIE_FUSION_PAIRS/);
});

test("panel.js merges the whole option map on legacy save: pairs + the synced legacy keys", () => {
  assert.match(js, /api\.options\.get\(\)/);
  assert.match(js, /api\.options\.set\(\{ \.\.\.current, pairs, leadModel: "", workerModel: "" \}\)/);
  assert.match(js, /429\|too many\|once a second/);
  assert.equal((js.match(/api\.options\.set\(/g) ?? []).length, 1, "one legacy write site: save()");
  assert.match(js, /没有更改，未保存。/);
  assert.match(js, /已保存，Magpie 正在重启 Weave。重启后在本供应商页点「重新获取模型」。/);
});

test("panel.js gates the writable form on the bridge's provider id", () => {
  assert.match(js, /const WEAVE_PROVIDER = "weave";/);
  assert.match(js, /provider\.id !== WEAVE_PROVIDER/);
  assert.match(js, /state\.foreign/);
  assert.match(js, /此面板只管理 Weave 供应商的模式。/);
});

test("panel.js carries the 0.22 status/banner/error copy", () => {
  for (const copy of [
    "正在读取 Weave 模式与模型清单…",
    "正在打开 Weave 编辑器…",
    "没能打开 Weave 编辑器（本机 127.0.0.1:",
    "页面桥接未加载。请在 Magpie 窗口里重新打开本页。",
    "与 Magpie 握手失败：",
    "Weave 控制服务未就绪，暂时不能保存。请稍后重新打开本页。",
    "pairs.json 未能读取，保存已锁定，以免覆盖文件。请重试或重启 Magpie。",
    "控制令牌已失效，本页不能再保存；未保存的更改会丢失。",
    "无法读取 Weave 的 pairs.json（",
    "模型清单还没生成，已改为手填：provider/model 或路由组名，例如 dumate/kimi-k31。",
    "正在保存…",
    "已保存，下一条请求生效。注册的调用 id 有变化，请在本供应商页点「重新获取模型」。",
    "已保存，下一条请求生效；调用 id 未变，无需刷新模型列表。",
    "没有更改，未保存。",
    "已保存提交时的内容；之后的更改仍未保存，请再次保存。",
    "处需要修正，已定位到第一处。",
    "Weave 模式已在别处修改。你的更改仍保留，请核对后再保存。",
    "保存太频繁：每秒最多 1 次，请稍后再试。",
    "保存后启用",
    "保存后停用",
    "保存后清空",
    "保存后生效",
    "已保留更改。",
    "已从 pairs.json 重新读取。",
    "旧调用 id ",
    "不能选 weave 自身（会递归回本插件）",
    "请用 provider/model 或路由组名，例如 dumate/kimi-k31 或 opus-anywhere",
    "已复制 ",
    "按 Ctrl+C（Mac 为 ⌘C）复制",
    "无法写入剪贴板，已选中 ",
  ]) {
    assert.ok(js.includes(copy), `panel.js carries: ${copy}`);
  }
  assert.match(js, /`请选择\$\{label\}`/, "the lead-required error names the role");
  assert.match(js, /`请输入 \$\{spec\.min\}–\$\{spec\.max\} 的整数`/, "the integer-range error");
});

// ---- the provider gate (behavioural) ---------------------------------------------

test("panel gate: a NON-Weave editor gets only the note and can never write", async () => {
  const { nodes, calls, sandbox } = runPanel({
    provider: { id: "dumate", name: "DuMate" },
    options: { pairs: [plainClone(FUSION_PAIR)] },
    models: CATALOG,
    control: { ready: true, hot: true, port: 39430, bootstrapPath: "/ui/bootstrap" },
  });
  await settle();
  assert.equal(nodes.get("foreign").hidden, false);
  assert.equal(nodes.get("foreign").textContent, "此面板只管理 Weave 供应商的模式。");
  assert.equal(nodes.get("modes").hidden, true, "the sections are hidden");
  assert.equal(nodes.get("foot").hidden, true, "the footer is hidden");
  assert.equal(nodes.get("notes").hidden, true);
  assert.equal(nodes.get("intro").hidden, true);
  assert.equal(calls.get, 0, "a foreign editor does not even read the options");
  assert.equal(sandbox.location.href, "http://127.0.0.1:3425/weave", "a foreign editor never navigates to the control service");

  // Even a synthetic click cannot write.
  click(nodes.get("save"));
  await settle();
  assert.deepEqual(calls.set, [], "nothing may be written from another provider's editor");
  assert.match(nodes.get("status").textContent, /只管理 Weave/);
});

test("panel gate: a missing provider context is treated as foreign", async () => {
  const { nodes, calls } = runPanel({ provider: undefined, models: CATALOG });
  await settle();
  assert.equal(nodes.get("foreign").hidden, false);
  assert.equal(nodes.get("modes").hidden, true);
  assert.equal(calls.get, 0);
});

test("panel gate: a missing bridge fails closed", async () => {
  const { nodes } = runPanel({ bridge: false });
  await settle();
  assert.match(nodes.get("status").textContent, /页面桥接未加载。请在 Magpie 窗口里重新打开本页。/);
  assert.equal(nodes.get("save").getAttribute("aria-disabled"), "true");
  assert.equal(chipStateOf(nodes, "fusion"), "unavailable");
});

test("panel gate: a handshake failure is reported and never unlocks", async () => {
  const { nodes } = runPanel({
    provider: { id: "weave", name: "Weave" },
    ready: Promise.reject(new Error("bridge exploded")),
  });
  await settle();
  assert.match(nodes.get("status").textContent, /与 Magpie 握手失败：bridge exploded/);
  assert.equal(nodes.get("save").getAttribute("aria-disabled"), "true");
});

// ---- the launcher ----------------------------------------------------------------

test("launcher: ready metadata navigates the iframe to the bootstrap URL, then offers 重试", async () => {
  const { nodes, sandbox } = runPanel({
    provider: { id: "weave", name: "Weave" },
    models: CATALOG,
    control: { ready: true, hot: true, port: 39430, bootstrapPath: "/ui/bootstrap" },
  });
  await settle(6);
  assert.match(sandbox.location.href, /^http:\/\/127\.0\.0\.1:39430\/ui\/bootstrap\?return=/, "the iframe navigates itself");
  assert.ok(decodeURIComponent(sandbox.location.href).includes("return=http://127.0.0.1:3425/weave"), "the return URL rides along");
  // While the navigation is pending the launcher says what it is doing…
  // (the fake 4 s timer has already fired by now, so the failure banner shows).
  assert.equal(nodes.get("banner").hidden, false);
  assert.match(nodes.get("banner-text").textContent, /没能打开 Weave 编辑器（本机 127\.0\.0\.1:39430 无响应）。/);
  assert.equal(nodes.get("banner-action").hidden, false);
  assert.equal(nodes.get("banner-action").textContent, "重试");
  // 重试 navigates again.
  const before = sandbox.location.href;
  click(nodes.get("banner-action"));
  await settle();
  assert.match(sandbox.location.href, /^http:\/\/127\.0\.0\.1:39430\/ui\/bootstrap\?return=/);
  void before;
});

test("launcher: web mode prefers magpie.service when present", async () => {
  const { sandbox } = runPanel({
    provider: { id: "weave", name: "Weave" },
    models: CATALOG,
    service: "https://gateway.example/base/",
    control: { ready: true, hot: true, port: 39430, bootstrapPath: "/ui/bootstrap" },
  });
  await settle(6);
  assert.match(sandbox.location.href, /^https:\/\/gateway\.example\/base\/ui\/bootstrap\?return=/);
});

test("launcher: a known-hot outage shows the banner and never writes options", async () => {
  const { nodes, calls } = runPanel({
    provider: { id: "weave", name: "Weave" },
    models: CATALOG,
    control: { ready: false, hot: true, port: null, bootstrapPath: "" },
  });
  await settle();
  assert.equal(nodes.get("banner").hidden, false);
  assert.equal(nodes.get("banner-text").textContent, "Weave 控制服务未就绪，暂时不能保存。请稍后重新打开本页。");
  assert.equal(nodes.get("banner-action").hidden, true, "the service-down banner has no action");
  assert.equal(nodes.get("save").getAttribute("aria-disabled"), "true");
  assert.equal(chipStateOf(nodes, "fusion"), "unavailable");
  click(nodes.get("save"));
  await settle();
  assert.deepEqual(calls.set, [], "no legacy fallback write when hot mode owns the file");
});

// ---- legacy render sources ---------------------------------------------------------

test("legacy: options.pairs wins; the pairs.js feed is not even consulted", async () => {
  const { nodes, calls, scripts } = runPanel({
    provider: { id: "weave", name: "Weave" },
    options: { pairs: [plainClone(FUSION_PAIR)] },
    feed: [{ id: "swarm", workflow: "swarm", lead: "glm/glm-5.3", worker: "glm/glm-5.3" }],
    models: CATALOG,
  });
  await settle();
  assert.equal(chipStateOf(nodes, "fusion"), "saved");
  assert.equal(chipStateOf(nodes, "swarm"), "unconfigured", "the feed's swarm pair never renders");
  assert.equal(scripts.filter((s) => String(s.src).includes("pairs.js")).length, 0, "the feed is not requested when options.pairs holds rows");
  assert.equal(calls.get, 1);

  // An untouched save is a no-op.
  click(nodes.get("save"));
  await settle();
  assert.deepEqual(calls.set, []);
  assert.equal(nodes.get("status").textContent, "没有更改，未保存。");
});

test("legacy: options.pairs absent -> the feed renders and the save migrates verbatim", async () => {
  const feedPair = { id: "fusion", name: "Fusion · 文件行", lead: LEAD, worker: WORKER, contextLimit: 960_000 };
  const { nodes, calls } = runPanel({
    provider: { id: "weave", name: "Weave" },
    options: { leadModel: LEAD },
    models: CATALOG,
    feed: [feedPair],
  });
  await settle();
  assert.equal(chipStateOf(nodes, "fusion"), "saved");
  assert.equal(nodes.get("save").getAttribute("aria-disabled"), "false");

  // Saving migrates the file view into options.pairs, the pair verbatim minus
  // the legacy name (names are backend-computed in 0.22).
  click(nodes.get("save"));
  await settle();
  assert.equal(calls.set.length, 1, "a migration-state save always counts as changed");
  const { name: _legacyName, ...feedPairWithoutName } = plainClone(feedPair);
  assert.deepEqual(plainClone(calls.set[0]), { leadModel: "", workerModel: "", pairs: [feedPairWithoutName] });
  assert.equal(nodes.get("status").textContent, "已保存，Magpie 正在重启 Weave。重启后在本供应商页点「重新获取模型」。");
});

test("legacy: an empty feed renders three unconfigured cards and save refuses the empty table", async () => {
  const { nodes, calls } = runPanel({
    provider: { id: "weave", name: "Weave" },
    options: { leadModel: LEAD, workerModel: WORKER },
    models: CATALOG,
    feed: [],
  });
  await settle();
  for (const mode of ["fusion", "swarm", "advisor"]) assert.equal(chipStateOf(nodes, mode), "unconfigured");
  click(nodes.get("save"));
  await settle();
  assert.deepEqual(calls.set, [], "the legacy empty-table guard refuses to un-shadow pairs.json");
  assert.match(nodes.get("status").textContent, /旧版选项保存至少保留一个模式/);
});

test("legacy: 双缺 locks saving behind the banner; 重试加载 unlocks and focuses Fusion", async () => {
  const { nodes, calls, sandbox, activeElement } = runPanel({
    provider: { id: "weave", name: "Weave" },
    options: { leadModel: LEAD, workerModel: WORKER },
    models: CATALOG,
    // no feed global; every pairs.js load fails in the fake head
  });
  await settle();
  assert.equal(nodes.get("save").getAttribute("aria-disabled"), "true", "saving would blind-shadow pairs.json: locked");
  assert.equal(nodes.get("banner").hidden, false);
  assert.equal(nodes.get("banner-text").textContent, "pairs.json 未能读取，保存已锁定，以免覆盖文件。请重试或重启 Magpie。");
  assert.equal(nodes.get("banner-action").textContent, "重试加载");
  click(nodes.get("save"));
  await settle();
  assert.deepEqual(calls.set, []);

  // The feed appears; 重试加载 hydrates and lands focus on Fusion's 启用.
  sandbox.MAGPIE_FUSION_PAIRS = [plainClone(FUSION_PAIR)];
  click(nodes.get("banner-action"));
  await settle();
  assert.equal(nodes.get("banner").hidden, true);
  assert.equal(nodes.get("save").getAttribute("aria-disabled"), "false");
  assert.equal(chipStateOf(nodes, "fusion"), "saved");
  assert.equal(activeElement(), nodes.get("switch-fusion"));
});

test("text fallback: no catalog -> text inputs, one info line, and the save still works", async () => {
  const posted = [];
  const { nodes } = runPanel({
    controlPage: true,
    fetchImpl: async (path, init) => {
      if (path === "./state") return jsonResponse(200, controlState([plainClone(FUSION_PAIR)]));
      if (path === "./pairs") {
        posted.push(JSON.parse(init.body));
        return jsonResponse(200, { revision: "b".repeat(64), pairs: posted.at(-1).pairs, requiresModelRefresh: true });
      }
      throw new Error(`unexpected ${path}`);
    },
    // no models global; ./ui/models.js fails to load
  });
  await settle();
  assert.equal(nodes.get("status").textContent, "模型清单还没生成，已改为手填：provider/model 或路由组名，例如 dumate/kimi-k31。");
  assert.equal(nodes.get("lead-swarm").tagName, "INPUT", "the picker became a text input");
  assert.equal(nodes.get("lead-swarm").placeholder, "provider/model 或路由组名");

  const lead = nodes.get("lead-swarm");
  lead.value = "glm/glm-5.3";
  fire(nodes, "swarm", "input", lead);
  await settle();
  assert.equal(chipStateOf(nodes, "swarm"), "draft");
  click(nodes.get("save"));
  await settle();
  assert.equal(posted.length, 1);
  const swarm = posted[0].pairs.find((pair) => pair.id === "swarm");
  assert.equal(swarm.lead, "glm/glm-5.3");
  assert.equal(swarm.worker, "glm/glm-5.3", "the empty worker materializes to the lead");
});

// ---- control page: load / save ------------------------------------------------------

test("control page: authoritative load renders the slots; save posts token, revision and fixed order", async () => {
  const posted = [];
  const statePairs = [plainClone(ADVISOR_PAIR), plainClone(FUSION_PAIR)]; // scrambled order on the wire
  const { nodes, calls } = runPanel({
    controlPage: true,
    models: CATALOG,
    fetchImpl: async (path, init) => {
      if (path === "./state") return jsonResponse(200, controlState(plainClone(statePairs)));
      if (path === "./pairs") {
        posted.push({ body: JSON.parse(init.body), headers: init.headers });
        return jsonResponse(200, { revision: "b".repeat(64), pairs: posted.at(-1).body.pairs, requiresModelRefresh: true });
      }
      throw new Error(`unexpected ${path}`);
    },
  });
  await settle();
  assert.equal(chipStateOf(nodes, "fusion"), "saved");
  assert.equal(chipStateOf(nodes, "advisor"), "saved");
  assert.equal(chipStateOf(nodes, "swarm"), "unconfigured");
  assert.equal(nodes.get("mode-fusion").dataset.rail, "1", "the saved+enabled card has its rail");
  assert.equal(nodes.get("tag-fusion").hidden, true, "a registered call id has no tag");
  assert.equal(nodes.get("tag-swarm").hidden, false, "an unregistered call id shows 未注册");
  assert.equal(nodes.get("tag-swarm").textContent, "未注册");

  // A swarm draft, then save: the payload is fixed-order fusion, swarm, advisor.
  const lead = nodes.get("lead-swarm");
  lead.value = "glm/glm-5.3";
  fire(nodes, "swarm", "change", lead);
  await settle();
  click(nodes.get("save"));
  await settle();
  assert.equal(posted.length, 1);
  assert.equal(posted[0].headers["X-Fusion-Token"], "a".repeat(64));
  assert.equal(posted[0].body.expectedRevision, REV);
  assert.deepEqual(posted[0].body.pairs.map((pair) => pair.id), ["fusion", "swarm", "advisor"], "fixed order");
  assert.equal(posted[0].body.pairs[1].workflow, "swarm", "id === workflow");
  assert.equal("workflow" in posted[0].body.pairs[0], false, "fusion stays the implicit default");
  assert.equal(calls.fetch.filter((f) => f.path === "./state").length, 1);
});

test("control page: the round-trip keeps untouched slots verbatim and edits mirror applyOptionOverrides", async () => {
  const posted = [];
  const loaded = {
    id: "fusion",
    name: "手工名",
    lead: LEAD,
    worker: WORKER,
    contextLimit: 123_456,
    outputLimit: 32_000,
    leadFallbacks: ["dumate/kimi-k3"],
    leadTimeoutMs: 240_000,
    maxLeadSteps: 24,
  };
  const run = runPanel({
    controlPage: true,
    models: CATALOG,
    fetchImpl: async (path, init) => {
      if (path === "./state") return jsonResponse(200, controlState([plainClone(loaded)]));
      if (path === "./pairs") {
        posted.push(JSON.parse(init.body));
        return jsonResponse(200, { revision: "b".repeat(64), pairs: posted.at(-1).pairs, requiresModelRefresh: true });
      }
      throw new Error(`unexpected ${path}`);
    },
  });
  const { nodes } = run;
  await settle();

  // A swarm edit makes the panel dirty; the untouched fusion slot passes
  // through — verbatim EXCEPT the legacy hand name (names are backend-computed
  // in 0.22 and must never leak into a save).
  const swarmLead = nodes.get("lead-swarm");
  swarmLead.value = "glm/glm-5.3";
  fire(nodes, "swarm", "change", swarmLead);
  await settle();
  click(nodes.get("save"));
  await settle();
  assert.equal(posted.length, 1);
  const { name: _legacyName, ...loadedWithoutName } = plainClone(loaded);
  assert.deepEqual(plainClone(posted[0].pairs.find((pair) => pair.id === "fusion")), loadedWithoutName, "untouched slot: CLI fields verbatim, name stripped");

  // A worker-only change keeps the loaded limits (they describe the lead).
  const worker = nodes.get("worker-fusion");
  worker.value = "glm/glm-5.3";
  fire(nodes, "fusion", "change", worker);
  await settle();
  click(nodes.get("save"));
  await settle();
  assert.equal(posted.length, 2);
  assert.deepEqual(plainClone(posted[1].pairs.find((pair) => pair.id === "fusion")), {
    id: "fusion",
    lead: LEAD,
    worker: "glm/glm-5.3",
    contextLimit: 123_456,
    outputLimit: 32_000,
    leadFallbacks: ["dumate/kimi-k3"],
    leadTimeoutMs: 240_000,
    maxLeadSteps: 24,
  });

  // A lead change drops the limits.
  const lead = nodes.get("lead-fusion");
  lead.value = "dumate/kimi-k3";
  fire(nodes, "fusion", "change", lead);
  await settle();
  click(nodes.get("save"));
  await settle();
  assert.equal(posted.length, 3);
  assert.deepEqual(plainClone(posted[2].pairs.find((pair) => pair.id === "fusion")), {
    id: "fusion",
    lead: "dumate/kimi-k3",
    worker: "glm/glm-5.3",
    leadFallbacks: ["dumate/kimi-k3"],
    leadTimeoutMs: 240_000,
    maxLeadSteps: 24,
  });
});

test("control page: requiresModelRefresh picks the refresh copy; no change is a no-op", async () => {
  const posted = [];
  const { nodes } = runPanel({
    controlPage: true,
    models: CATALOG,
    fetchImpl: async (path, init) => {
      if (path === "./state") return jsonResponse(200, controlState([plainClone(FUSION_PAIR)]));
      if (path === "./pairs") {
        posted.push(JSON.parse(init.body));
        // The service reports whether the registered call ids changed.
        const refresh = posted.length >= 2;
        return jsonResponse(200, { revision: "b".repeat(64), pairs: posted.at(-1).pairs, requiresModelRefresh: refresh });
      }
      throw new Error(`unexpected ${path}`);
    },
  });
  await settle();
  click(nodes.get("save"));
  await settle();
  assert.equal(posted.length, 0, "an unchanged panel never posts, whatever the revision says");
  assert.equal(nodes.get("status").textContent, "没有更改，未保存。");

  const worker = nodes.get("worker-fusion");
  worker.value = "glm/glm-5.3";
  fire(nodes, "fusion", "change", worker);
  await settle();
  click(nodes.get("save"));
  await settle();
  assert.equal(posted.length, 1);
  assert.equal(nodes.get("status").textContent, "已保存，下一条请求生效；调用 id 未变，无需刷新模型列表。");

  // A newly enabled mode changes the registered ids: refresh guidance.
  const lead = nodes.get("lead-swarm");
  lead.value = "glm/glm-5.3";
  fire(nodes, "swarm", "change", lead);
  await settle();
  click(nodes.get("save"));
  await settle();
  assert.equal(nodes.get("status").textContent, "已保存，下一条请求生效。注册的调用 id 有变化，请在本供应商页点「重新获取模型」。");
});

// ---- control page: 401 / 409 ---------------------------------------------------------

test("control page: a 401 on the INITIAL state read locks the page with the reopen link", async () => {
  const { nodes, calls, activeElement, body } = runPanel({
    controlPage: true,
    fetchImpl: async (path) => {
      if (path === "./state") return jsonResponse(401, { ok: false, error: "invalid or missing Fusion token" });
      throw new Error(`unexpected ${path}`);
    },
  });
  await settle();
  assert.equal(nodes.get("banner").hidden, false);
  assert.equal(nodes.get("banner-text").textContent, "控制令牌已失效，本页不能再保存；未保存的更改会丢失。");
  assert.equal(nodes.get("reopen").hidden, false);
  assert.equal(nodes.get("reopen").href, "http://127.0.0.1:3425/weave");
  assert.equal(nodes.get("actions").hidden, true, "Save and 放弃 are hidden");
  assert.equal(chipStateOf(nodes, "fusion"), "loading", "no state ever arrived: chips keep the initial state");
  assert.equal(activeElement(), body, "initial load never moves focus");
  click(nodes.get("save"));
  await settle();
  assert.equal(calls.fetch.filter((f) => f.path === "./pairs").length, 0, "a dead page never posts");
});

test("control page: a 401 on SAVE freezes the controls, keeps drafts and focuses the link", async () => {
  const { nodes, activeElement } = runPanel({
    controlPage: true,
    models: CATALOG,
    fetchImpl: async (path) => {
      if (path === "./state") return jsonResponse(200, controlState([plainClone(FUSION_PAIR)]));
      if (path === "./pairs") return jsonResponse(401, { ok: false, error: "invalid or missing Fusion token" });
      throw new Error(`unexpected ${path}`);
    },
  });
  await settle();
  const worker = nodes.get("worker-fusion");
  worker.value = "glm/glm-5.3";
  fire(nodes, "fusion", "change", worker);
  await settle();
  click(nodes.get("save"));
  await settle();
  assert.equal(nodes.get("banner-text").textContent, "控制令牌已失效，本页不能再保存；未保存的更改会丢失。");
  assert.equal(nodes.get("actions").hidden, true);
  assert.equal(nodes.get("lead-fusion").disabled, true, "pickers disabled with values visible");
  assert.equal(nodes.get("worker-fusion").disabled, true);
  assert.equal(nodes.get("worker-fusion").value, "glm/glm-5.3", "the draft value stays on screen");
  assert.equal(nodes.get("switch-fusion").disabled, true);
  assert.equal(chipStateOf(nodes, "fusion"), "draft", "chips keep their last state");
  assert.equal(activeElement(), nodes.get("reopen"), "after a user action, focus lands on 返回 Magpie 重新打开");
});

test("control page: a 409 keeps drafts, refetches the baseline and stays focused on 保存", async () => {
  let generation = 0;
  const { nodes, activeElement } = runPanel({
    controlPage: true,
    models: CATALOG,
    fetchImpl: async (path) => {
      if (path === "./state") {
        if (generation === 0) return jsonResponse(200, controlState([plainClone(FUSION_PAIR)]));
        return jsonResponse(200, controlState([plainClone(FUSION_PAIR), plainClone(SWARM_PAIR)], { revision: "c".repeat(64) }));
      }
      if (path === "./pairs") return jsonResponse(409, { ok: false, error: "pairs changed; refetch state and retry" });
      throw new Error(`unexpected ${path}`);
    },
  });
  await settle();
  const worker = nodes.get("worker-fusion");
  worker.value = "glm/glm-5.3";
  fire(nodes, "fusion", "change", worker);
  await settle();
  generation = 1;
  nodes.get("save").focus();
  click(nodes.get("save"));
  await settle();
  assert.equal(nodes.get("status").textContent, "Weave 模式已在别处修改。你的更改仍保留，请核对后再保存。");
  assert.equal(nodes.get("worker-fusion").value, "glm/glm-5.3", "the draft survives the 409");
  assert.equal(chipStateOf(nodes, "fusion"), "draft");
  assert.equal(chipStateOf(nodes, "swarm"), "saved", "the refetched baseline renders (someone else enabled swarm)");
  assert.equal(nodes.get("actions").hidden, false, "a 409 keeps the controls writable");
  assert.equal(activeElement(), nodes.get("save"), "focus stays on 保存");
});

test("control page: a 409 whose refetch 401s still freezes the page", async () => {
  const { nodes } = runPanel({
    controlPage: true,
    models: CATALOG,
    fetchImpl: (() => {
      let stateReads = 0;
      return async (path) => {
        if (path === "./state") {
          stateReads += 1;
          if (stateReads === 1) return jsonResponse(200, controlState([plainClone(FUSION_PAIR)]));
          return jsonResponse(401, { ok: false, error: "invalid or missing Fusion token" });
        }
        if (path === "./pairs") return jsonResponse(409, { ok: false, error: "pairs changed" });
        throw new Error(`unexpected ${path}`);
      };
    })(),
  });
  await settle();
  const worker = nodes.get("worker-fusion");
  worker.value = "glm/glm-5.3";
  fire(nodes, "fusion", "change", worker);
  await settle();
  click(nodes.get("save"));
  await settle();
  assert.equal(nodes.get("banner-text").textContent, "控制令牌已失效，本页不能再保存；未保存的更改会丢失。");
  assert.equal(nodes.get("actions").hidden, true);
});

test("control page: a control page without a token is locked, not merely warned", async () => {
  const { nodes, calls } = runPanel({ controlPage: true, controlToken: "" });
  await settle();
  assert.equal(nodes.get("banner").hidden, false);
  assert.equal(nodes.get("actions").hidden, true);
  assert.equal(calls.fetch.length, 0, "no token, no fetch");
});

test("control page: a non-401 state failure shows 重试加载 and the retry recovers", async () => {
  let fail = true;
  const { nodes, activeElement } = runPanel({
    controlPage: true,
    models: CATALOG,
    fetchImpl: async (path) => {
      if (path === "./state") {
        if (fail) return jsonResponse(500, { ok: false, error: "boom" });
        return jsonResponse(200, controlState([plainClone(FUSION_PAIR)]));
      }
      throw new Error(`unexpected ${path}`);
    },
  });
  await settle();
  assert.equal(nodes.get("banner").hidden, false);
  assert.match(nodes.get("banner-text").textContent, /读取 Weave 模式失败：boom。/);
  assert.equal(nodes.get("banner-action").textContent, "重试加载");
  assert.equal(nodes.get("reopen").hidden, false);

  fail = false;
  click(nodes.get("banner-action"));
  await settle();
  assert.equal(nodes.get("banner").hidden, true);
  assert.equal(chipStateOf(nodes, "fusion"), "saved");
  assert.equal(activeElement(), nodes.get("switch-fusion"), "when the banner disappears, focus lands on Fusion's 启用");
});

// ---- C1: edits during a pending save --------------------------------------------------

test("C1 hot save: an edit made while the POST is pending survives and the next save posts it", async () => {
  const posted = [];
  const gate = deferred();
  const { nodes } = runPanel({
    controlPage: true,
    models: CATALOG,
    fetchImpl: async (path, init) => {
      if (path === "./state") return jsonResponse(200, controlState([plainClone(FUSION_PAIR)]));
      if (path === "./pairs") {
        posted.push(JSON.parse(init.body));
        await gate.promise;
        return jsonResponse(200, { revision: "b".repeat(64), pairs: posted.at(-1).pairs, requiresModelRefresh: true });
      }
      throw new Error(`unexpected ${path}`);
    },
  });
  await settle();
  const worker = nodes.get("worker-fusion");
  worker.value = "glm/glm-5.3";
  fire(nodes, "fusion", "change", worker);
  await settle();
  click(nodes.get("save"));
  await settle(4);
  assert.equal(posted.length, 1, "the first POST is in flight");

  // While the POST is pending: enable swarm and change the advisor lead.
  const swarmLead = nodes.get("lead-swarm");
  swarmLead.value = "glm/glm-5.3";
  fire(nodes, "swarm", "change", swarmLead);
  await settle();
  gate.resolve();
  await settle();
  assert.equal(nodes.get("status").textContent, "已保存提交时的内容；之后的更改仍未保存，请再次保存。");
  assert.equal(chipStateOf(nodes, "swarm"), "draft", "the mid-flight edit stays dirty");
  assert.equal(chipStateOf(nodes, "fusion"), "saved", "the posted change adopted its baseline");

  click(nodes.get("save"));
  await settle();
  assert.equal(posted.length, 2, "the next save posts the survived edit");
  assert.ok(posted[1].pairs.some((pair) => pair.id === "swarm" && pair.lead === "glm/glm-5.3"));
});

// ---- discard / inline confirm ------------------------------------------------------------

test("discard: confirm focus, Esc keeps drafts, 放弃并重新读取 refetches and lands on Fusion", async () => {
  const { nodes, activeElement } = runPanel({
    controlPage: true,
    models: CATALOG,
    fetchImpl: async (path) => {
      if (path === "./state") return jsonResponse(200, controlState([plainClone(FUSION_PAIR)]));
      throw new Error(`unexpected ${path}`);
    },
  });
  await settle();
  const worker = nodes.get("worker-fusion");
  worker.value = "glm/glm-5.3";
  fire(nodes, "fusion", "change", worker);
  await settle();
  assert.equal(nodes.get("discard").hidden, false, "放弃更改 appears when dirty");

  click(nodes.get("discard"));
  await settle();
  assert.equal(nodes.get("confirm").hidden, false);
  assert.equal(nodes.get("actions").hidden, true);
  assert.equal(activeElement(), nodes.get("confirm-keep"), "discard opens the confirm and focuses 保留更改");

  fireKey(nodes.get("confirm"), "Escape");
  await settle();
  assert.equal(nodes.get("confirm").hidden, true, "Esc = 保留更改");
  assert.equal(nodes.get("status").textContent, "已保留更改。");
  assert.equal(activeElement(), nodes.get("discard"), "cancel returns focus to 放弃更改");
  assert.equal(nodes.get("worker-fusion").value, "glm/glm-5.3", "the draft is still there");

  click(nodes.get("discard"));
  await settle();
  click(nodes.get("confirm-discard"));
  await settle();
  assert.equal(nodes.get("status").textContent, "已从 pairs.json 重新读取。");
  assert.equal(nodes.get("worker-fusion").value, WORKER, "drafts replaced by the authoritative table");
  assert.equal(chipStateOf(nodes, "fusion"), "saved");
  assert.equal(activeElement(), nodes.get("switch-fusion"), "confirm lands on Fusion's 启用");
});

// ---- readiness -----------------------------------------------------------------------------

test("C2 handshake: the controls stay dead until api.ready resolves", async () => {
  const gate = deferred();
  const { nodes } = runPanel({
    provider: { id: "weave", name: "Weave" },
    ready: gate.promise,
    models: CATALOG,
    options: { pairs: [plainClone(FUSION_PAIR)] },
  });
  await settle(4);
  assert.equal(nodes.get("switch-fusion").disabled, true);
  assert.equal(nodes.get("save").getAttribute("aria-disabled"), "true");
  gate.resolve();
  await settle();
  assert.equal(nodes.get("switch-fusion").disabled, false);
  assert.equal(nodes.get("save").getAttribute("aria-disabled"), "false");
});

test("C2 control page: the controls stay dead until authoritative state arrives", async () => {
  const gate = deferred();
  const { nodes } = runPanel({
    controlPage: true,
    models: CATALOG,
    fetchImpl: async (path) => {
      if (path === "./state") {
        await gate.promise;
        return jsonResponse(200, controlState([plainClone(FUSION_PAIR)]));
      }
      throw new Error(`unexpected ${path}`);
    },
  });
  await settle(4);
  assert.equal(chipStateOf(nodes, "fusion"), "loading");
  assert.equal(nodes.get("switch-fusion").disabled, true);
  assert.equal(nodes.get("copy-fusion").disabled, false, "copy works even while loading");
  gate.resolve();
  await settle();
  assert.equal(nodes.get("switch-fusion").disabled, false);
});

// ---- sizing -----------------------------------------------------------------------------------

test("panel size: the launcher never posts size (the bridge watches it)", async () => {
  class RO {
    constructor(cb) {
      this.cb = cb;
      RO.instance = this;
    }
    observe() {}
  }
  const { messages } = runPanel({
    provider: { id: "weave", name: "Weave" },
    options: { pairs: [plainClone(FUSION_PAIR)] },
    models: CATALOG,
    resizeObserver: RO,
    requestAnimationFrame: (fn) => fn(),
    height: 500,
  });
  await settle();
  assert.equal(RO.instance, undefined, "the launcher does not even create an observer");
  assert.equal(messages.filter((m) => m.message && m.message.method === "size").length, 0);
});

test("panel size: the control page posts coalesced, deduplicated, clamped heights", async () => {
  class RO {
    constructor(cb) {
      this.cb = cb;
      RO.instance = this;
    }
    observe() {}
  }
  let currentHeight = 500;
  const { messages } = runPanel({
    controlPage: true,
    models: CATALOG,
    resizeObserver: RO,
    requestAnimationFrame: (fn) => fn(),
    height: () => currentHeight,
    fetchImpl: async (path) => {
      if (path === "./state") return jsonResponse(200, controlState([plainClone(FUSION_PAIR)]));
      throw new Error(`unexpected ${path}`);
    },
  });
  await settle();
  RO.instance.cb();
  await settle();
  const sizes = messages.filter((m) => m.message && m.message.method === "size");
  assert.deepEqual(sizes.map((m) => m.message.params.height), [500]);

  RO.instance.cb(); // same height: deduplicated
  await settle();
  currentHeight = 5000; // the frame cap wins
  RO.instance.cb();
  await settle();
  currentHeight = 0; // ignored
  RO.instance.cb();
  await settle();
  const all = messages.filter((m) => m.message && m.message.method === "size");
  assert.deepEqual(all.map((m) => m.message.params.height), [500, 2400]);
});

test("panel size: a missing ResizeObserver on the control page is harmless", async () => {
  const { nodes } = runPanel({
    controlPage: true,
    models: CATALOG,
    fetchImpl: async (path) => {
      if (path === "./state") return jsonResponse(200, controlState([plainClone(FUSION_PAIR)]));
      throw new Error(`unexpected ${path}`);
    },
  });
  await settle();
  assert.equal(chipStateOf(nodes, "fusion"), "saved");
});
