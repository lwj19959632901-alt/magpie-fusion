// Static assertions + fake-DOM behaviour for the Fusion pair-list manager
// (the panel.html shell + panel.js). The traps the probe already paid
// for stay pinned: an ABSOLUTE bridge path is refused by magpie's page
// policy, a panel that was never declared in package.json never appears in a
// provider's editor, the provider gate fails closed, and the shell carries no
// inline script. The 2026-11-19 rewrite adds the list-manager behaviour:
// render-source priority (options.pairs -> pairs.js feed -> one auto row),
// the verbatim round-trip, the delete key, the never-reused row ids, the
// 双缺 save lock and the 回到 pairs.json escape hatch.
//
// Run with: node --test test/*.test.mjs (from gateway/plugin).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const html = fs.readFileSync(path.join(PLUGIN_DIR, "panel.html"), "utf8");
const js = fs.readFileSync(path.join(PLUGIN_DIR, "panel.js"), "utf8");
const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, "package.json"), "utf8"));

// The static ids the panel shell must carry; the rows themselves are dynamic.
const PANEL_IDS = ["pairs-list", "add-pair", "save", "reset-pairs", "reopen", "status", "where", "foreign", "intro", "tip", "feed-note"];

test("package.json declares the Fusion panel in the provider slot", () => {
  assert.equal(Array.isArray(pkg.magpie.panels), true);
  assert.deepEqual(pkg.magpie.panels, [{ slot: "provider", file: "panel.html", title: "Fusion" }]);
  // magpie's limit is 8 panels per plugin; this one is not near it.
  assert.ok(pkg.magpie.panels.length <= 8);
});

test("package.json has no separate sidebar page; only the provider panel", () => {
  // The pair manager lives in the provider panel only: Magpie's Extensions →
  // Plugins list already owns install/update, and the provider panel is the
  // model picker. No magpie.page, and the retired page shell is gone.
  assert.equal("page" in pkg.magpie, false, "no standalone magpie.page");
  assert.deepEqual(pkg.magpie.panels, [{ slot: "provider", file: "panel.html", title: "Fusion" }]);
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
  // "pairs" is the panel's saved table: [] means "the file side applies".
  assert.deepEqual(pkg.magpie.options, { leadModel: "", workerModel: "", pairs: [], servicePort: 39427 });
});

test("panel.html loads the bridge by its RELATIVE path (an absolute one is refused)", () => {
  assert.match(html, /<script src="_magpie\/bridge\.js"><\/script>/);
  assert.doesNotMatch(html, /src="\//, "no root-absolute script source");
  assert.doesNotMatch(html, /src="https?:/, "no remote script");
  assert.doesNotMatch(html, /src="\/_magpie\/bridge\.js"/, "the probe's absolute-path trap");
});

test("panel.html references no separate page shell or static models.js/pairs.js", () => {
  assert.doesNotMatch(html, /page\.html/, "panel.html must not reference the retired page");
  assert.doesNotMatch(html, /page-mode\.js/, "panel.html must not carry a page marker");
  // models.js/pairs.js are injected dynamically by the host + panel.js; no
  // static <script> in the shell.
  assert.doesNotMatch(html, /<script[^>]*models\.js/);
  assert.doesNotMatch(html, /<script[^>]*pairs\.js/);
});

test("panel.html carries the DSH copy: both roles, the saving tip and the foot notes", () => {
  assert.match(html, /<h2[^>]*>Fusion<\/h2>/);
  assert.match(html, /选择 Lead 和 Sidekick。Lead 处理日常请求、安排工作并审查结果；Sidekick 执行委派的任务。/);
  assert.match(html, /省钱提示：Lead 选强模型，Sidekick 选便宜得多的模型/);
  // Local-until-saved and the restart truth, both in the notes.
  assert.match(html, /新建与删除先记在本地，「保存组合」才落盘。/);
  assert.match(html, /热保存后下一条请求生效，进行中的请求沿用原组合，不重启 Magpie/);
  assert.match(html, /仅旧版保存会重启宿主/);
  assert.match(html, /重新获取模型/);
  // The delete-residue note.
  assert.match(html, /已删组合的 id 可能仍留在 magpie 模型列表（已注册模型不 drop）；选它会自动落到 auto。/);
  // P2: the absent compaction model is stated, not silently missing.
  assert.match(html, /没有独立的上下文压缩模型：压缩由客户端按声明的上下文上限驱动。/);
  assert.doesNotMatch(html, /上下文压缩模型（可选）/, "the DSH optional picker is deliberately not copied");
});

test("panel.html has no inline script (the page policy has no 'unsafe-inline' for scripts)", () => {
  const inlineScripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/g)];
  assert.deepEqual(inlineScripts.map((m) => m[0]), []);
  // Same for inline event handlers (blocked by the same policy).
  assert.doesNotMatch(html, /\son[a-z]+\s*=/);
});

test("panel.js loads .generated/models.js and .generated/pairs.js, both retried with backoff (cache-busted)", () => {
  assert.match(js, /const MODELS_SRC = "\.\/\.generated\/models\.js";/);
  assert.match(js, /const PAIRS_SRC = "\.\/\.generated\/pairs\.js";/);
  assert.match(js, /const RETRY_DELAYS_MS = \[250, 750, 1500, 2500\];/);
  assert.match(js, /MODELS_SRC\}\?t=\$\{Date\.now\(\)\}/, "the catalog retries use a cache-busting query");
  assert.match(js, /PAIRS_SRC\}\?t=\$\{Date\.now\(\)\}/, "the feed load cache-busts from the first attempt (it is data)");
  assert.match(js, /MAGPIE_FUSION_PAIRS/);
});

test("panel.js merges the whole option map on save: pairs + the synced legacy keys (P2)", () => {
  assert.match(js, /api\.options\.get\(\)/);
  assert.match(js, /api\.options\.set\(\{ \.\.\.current, pairs, leadModel: auto\.lead, workerModel: auto\.worker \}\)/);
  assert.match(js, /已保存，宿主重启中/);
  assert.match(js, /RECHECK_MS/);
  assert.match(js, /429|once a second/);
  // The no-op line: an unchanged table must not restart the host.
  assert.match(js, /未改动，未保存/);
});

test("panel.js writes pairs: [] ONLY from the explicit 回到 pairs.json link", () => {
  assert.match(js, /api\.options\.set\(\{ \.\.\.current, pairs: \[\] \}\)/);
  assert.match(js, /回到 pairs\.json/);
  // Exactly one write site may produce the empty array.
  assert.equal((js.match(/api\.options\.set\(/g) ?? []).length, 2, "two write sites: save() and resetToFile()");
});

test("panel.js renders the rows dynamically with container-level delegation", () => {
  assert.match(js, /createElement\("optgroup"\)/);
  assert.match(js, /group\.label = model\.provider/);
  assert.match(js, /formatContext/);
  assert.match(js, /els\.pairsList\.addEventListener\("click"/);
  assert.match(js, /els\.pairsList\.addEventListener\("change", onRowInput\)/);
  assert.match(js, /els\.pairsList\.addEventListener\("input", onRowInput\)/);
  assert.match(js, /dataset\.rowKey/);
  assert.match(js, /replaceChildren\(\)/);
  // Label-for uniqueness: every picker id carries the row's session key.
  assert.match(js, /`pair-\$\{role\}-\$\{row\.key\}`/);
});

test("panel.js: row ids are p-<base36> and never reused within a session", () => {
  assert.match(js, /const MAX_PAIRS = 12;/);
  assert.match(js, /p-\$\{tick\.toString\(36\)\}/);
  assert.match(js, /usedPairIds/);
});

test("panel.js gates the writable form on the bridge's provider id", () => {
  assert.match(js, /const FUSION_PROVIDER = "fusion";/);
  assert.match(js, /provider\.id !== FUSION_PROVIDER/);
  assert.match(js, /state\.foreign/);
  assert.match(js, /if \(state\.foreign\)/);
  assert.match(js, /此面板只管理 Fusion 供应商的 Lead\/Sidekick。/);
  // The 双缺 lock copy and the delete-residue note are part of the contract.
  assert.match(js, /文件侧组合未加载，保存将只写 auto 一行并遮蔽 pairs\.json/);
  assert.match(js, /已删组合的 id 可能仍留在 magpie 模型列表（已注册模型不 drop）；选它会自动落到 auto。/);
  // P2-3: the 双缺 warning lives in the FIXED note, never the transient status.
  assert.match(js, /els\.feedNote\.textContent = MISSING_FEED_WARNING/);
  // P2-1: after 回到 pairs.json, the stale table can never re-shadow the file.
  assert.match(js, /已回到 pairs\.json，宿主重启后重新打开本页查看文件侧组合/);
});

// ---- the fake DOM -----------------------------------------------------------

/**
 * A fake node with the DOM behaviours the panel actually relies on: a live
 * child list (appendChild / insertBefore / remove / replaceChildren), parent
 * links, and attributes. `textContent` is a real accessor — assigning it drops
 * the children, like the DOM — so a re-populated <select> cannot accumulate
 * stale <option>s.
 */
function fakeNode(id) {
  const node = {
    id,
    hidden: false,
    disabled: false,
    className: "",
    value: "",
    title: "",
    type: "",
    htmlFor: "",
    placeholder: "",
    spellcheck: false,
    autocomplete: "",
    children: [],
    handlers: {},
    dataset: {},
    attributes: {},
    parentNode: null,
    appendChild(child) {
      if (child.parentNode) child.remove();
      child.parentNode = node;
      node.children.push(child);
      return child;
    },
    insertBefore(child, reference) {
      if (child.parentNode) child.remove();
      child.parentNode = node;
      const index = reference ? node.children.indexOf(reference) : -1;
      if (index === -1) node.children.push(child);
      else node.children.splice(index, 0, child);
      return child;
    },
    replaceChildren(...next) {
      for (const child of [...node.children]) child.remove();
      for (const child of next) node.appendChild(child);
    },
    remove() {
      const parent = node.parentNode;
      if (!parent) return;
      const index = parent.children.indexOf(node);
      if (index >= 0) parent.children.splice(index, 1);
      node.parentNode = null;
    },
    setAttribute(name, value) {
      node.attributes[name] = String(value);
    },
    getAttribute(name) {
      return name in node.attributes ? node.attributes[name] : null;
    },
    removeAttribute(name) {
      delete node.attributes[name];
    },
    hasAttribute(name) {
      return name in node.attributes;
    },
    addEventListener(type, fn) {
      (node.handlers[type] ??= []).push(fn);
    },
    getBoundingClientRect() {
      return { height: 0 };
    },
    get firstChild() {
      return node.children[0] ?? null;
    },
    get nextSibling() {
      const parent = node.parentNode;
      if (!parent) return null;
      const index = parent.children.indexOf(node);
      return index >= 0 ? (parent.children[index + 1] ?? null) : null;
    },
  };
  let text = "";
  Object.defineProperty(node, "textContent", {
    enumerable: true,
    get: () => text,
    set: (value) => {
      text = String(value ?? "");
      for (const child of [...node.children]) child.remove();
    },
  });
  return node;
}

/**
 * Run panel.js in a vm with just enough DOM and bridge to render the list.
 * Any <script> the panel injects (models.js / pairs.js) FAILS to load; tests
 * that want a catalog or a feed preset the respective global instead. The
 * fake setTimeout fires on a microtask so the retry backoffs settle fast.
 */
function runPanel({ provider, options = {}, models, feed, control, controlPage = false, fetchImpl, service, locationHref = "http://127.0.0.1:3425/fusion" } = {}) {
  const nodes = new Map(PANEL_IDS.map((id) => [id, fakeNode(id)]));
  // The markup's `hidden` attributes: the foreign note, reset/reopen links,
  // the 双缺 note and the "which provider" hint all start hidden.
  for (const id of ["foreign", "where", "reset-pairs", "reopen", "feed-note"]) nodes.get(id).hidden = true;
  const calls = { get: 0, set: [], fetch: [] };
  const sandbox = {
    document: {
      readyState: "complete",
      getElementById: (id) => nodes.get(id) ?? null,
      querySelector: () => null,
      documentElement: { getBoundingClientRect: () => ({ height: 0 }) },
      createElement: (tag) => fakeNode(tag),
      head: {
        appendChild(child) {
          if (typeof child.onerror === "function") Promise.resolve().then(() => child.onerror(new Error("404")));
        },
      },
    },
    parent: { postMessage() {} },
    addEventListener() {},
    setTimeout: (fn) => {
      Promise.resolve().then(fn);
      return 0;
    },
    clearTimeout,
    console,
    location: { href: locationHref },
    fetch: async (path, init) => {
      calls.fetch.push({ path, init });
      if (typeof fetchImpl === "function") return fetchImpl(path, init);
      throw new Error("unexpected fetch");
    },
    magpie: {
      ready: Promise.resolve(),
      context: { provider },
      ...(service === undefined ? {} : { service }),
      options: {
        async get() {
          calls.get += 1;
          return { ...options };
        },
        async set(next) {
          calls.set.push(next);
        },
      },
    },
  };
  if (models) sandbox.MAGPIE_FUSION_MODELS = models;
  if (feed) sandbox.MAGPIE_FUSION_PAIRS = feed;
  if (control) sandbox.MAGPIE_FUSION_CONTROL = control;
  if (controlPage) {
    sandbox.FUSION_CONTROL_PAGE = true;
    sandbox.FUSION_TOKEN = "a".repeat(64);
    sandbox.FUSION_RETURN_URL = "http://127.0.0.1:3425/fusion";
  }
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(js, sandbox, { filename: "panel.js" });
  return { nodes, calls, sandbox };
}

async function settle() {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function walk(node, pred, out = []) {
  if (pred(node)) out.push(node);
  for (const child of node.children || []) walk(child, pred, out);
  return out;
}

const rowNodes = (nodes) => walk(nodes.get("pairs-list"), (n) => n.className === "pair-row");
const deleteButtons = (nodes) => walk(nodes.get("pairs-list"), (n) => n.dataset && n.dataset.action === "delete");
const pickerOf = (rowNode, role) => walk(rowNode, (n) => n.dataset && n.dataset.role === role)[0];
const rowErrorOf = (rowNode) => walk(rowNode, (n) => n.className === "pair-error")[0];
const badgeOf = (rowNode) => walk(rowNode, (n) => n.className === "pair-id")[0];
const click = (node) => {
  for (const fn of node.handlers.click ?? []) fn({ target: node });
};
/** Container-level delegation: the event fires on #pairs-list, target is the row control. */
const fire = (nodes, type, target) => {
  for (const fn of nodes.get("pairs-list").handlers[type] ?? []) fn({ target });
};
/**
 * A JSON clone of a captured options.set payload: the panel builds objects in
 * the vm realm, whose Object/Array prototypes differ from the test realm's
 * and would fail deepStrictEqual despite identical content.
 */
const plainClone = (value) => JSON.parse(JSON.stringify(value));

const CATALOG = [
  { id: "dumate/kimi-k31", name: "Kimi K3.1", context: 1_000_000 },
  { id: "dumate/kimi-k3", name: "Kimi K3", context: 1_048_576 },
  { id: "glm/glm-5.3", name: "GLM 5.3", context: 131_072 },
  { id: "workbuddy/hy4flash", name: "Hy4 flash", context: 960_000 },
];
const LEAD = "dumate/kimi-k31";
const WORKER = "workbuddy/hy4flash";

// ---- the provider gate (behavioural: panel.js runs against the fake DOM) ----

test("panel gate: a NON-Fusion editor gets only the note and can never write", async () => {
  const { nodes, calls } = runPanel({
    provider: { id: "dumate", name: "DuMate" },
    options: { pairs: [{ id: "auto", lead: LEAD, worker: WORKER }] },
    models: CATALOG,
  });
  await settle();
  assert.equal(nodes.get("foreign").hidden, false);
  assert.equal(nodes.get("foreign").textContent, "此面板只管理 Fusion 供应商的 Lead/Sidekick。");
  // The explicit hidden set: the pair list, both buttons and the reset link.
  assert.equal(nodes.get("pairs-list").hidden, true);
  assert.equal(nodes.get("add-pair").hidden, true);
  assert.equal(nodes.get("save").hidden, true);
  assert.equal(nodes.get("reset-pairs").hidden, true);
  assert.equal(nodes.get("save").disabled, true);
  assert.equal(rowNodes(nodes).length, 0, "no rows are rendered for a foreign editor");
  assert.equal(calls.get, 0, "a foreign editor does not even read the options");

  // Even a synthetic click cannot write.
  click(nodes.get("save"));
  await settle();
  assert.deepEqual(calls.set, [], "nothing may be written from another provider's editor");
  assert.match(nodes.get("status").textContent, /只管理 Fusion/);
});

test("panel gate: a missing provider context is treated as foreign", async () => {
  const { nodes, calls } = runPanel({ provider: undefined, models: CATALOG });
  await settle();
  assert.equal(nodes.get("foreign").hidden, false);
  assert.equal(nodes.get("save").disabled, true);
  assert.equal(nodes.get("pairs-list").hidden, true);
  assert.equal(calls.get, 0);
});

// ---- render-source priority --------------------------------------------------

test("render source: options.pairs wins; the pairs.js feed is not even consulted", async () => {
  const autoRow = { id: "auto", name: "手工名", lead: LEAD, worker: WORKER, contextLimit: 960_000 };
  const { nodes, calls } = runPanel({
    provider: { id: "fusion", name: "Fusion" },
    options: {
      pairs: [autoRow, { id: "k3pro", name: "Fusion · 远航", lead: "dumate/kimi-k3", worker: WORKER }],
    },
    // The feed holds a row the option list does not: it must never render.
    feed: [{ id: "ghost", lead: "p/l", worker: "p/w" }],
    models: CATALOG,
  });
  await settle();
  assert.equal(nodes.get("foreign").hidden, true);
  const rows = rowNodes(nodes);
  assert.equal(rows.length, 2);
  assert.equal(badgeOf(rows[0]).textContent, "auto · 默认车道");
  assert.equal(pickerOf(rows[0], "lead").value, LEAD);
  assert.equal(pickerOf(rows[0], "worker").value, WORKER);
  assert.equal(walk(nodes.get("pairs-list"), (n) => n.textContent === "ghost").length, 0, "the feed row never renders");
  // The auto row carries no delete key; the other row does.
  assert.equal(deleteButtons(nodes).length, 1);
  assert.equal(nodes.get("reset-pairs").hidden, false, "the escape hatch is visible in writable mode");
  assert.equal(calls.get, 1, "the panel read its own options once");

  // An untouched save is a no-op (no host restart).
  click(nodes.get("save"));
  await settle();
  assert.deepEqual(calls.set, [], "an unchanged table must not restart the host");
  assert.match(nodes.get("status").textContent, /未改动/);
});

test("render source: options.pairs absent -> the pairs.js feed renders (the file side)", async () => {
  const feedAuto = { id: "auto", name: "Fusion · 文件auto", lead: LEAD, worker: WORKER, contextLimit: 960_000 };
  const feedRow = { id: "filerow", name: "Fusion · 文件行", lead: "dumate/kimi-k3", worker: WORKER };
  const { nodes, calls } = runPanel({
    provider: { id: "fusion", name: "Fusion" },
    options: { leadModel: LEAD },
    models: CATALOG,
    feed: [feedAuto, feedRow],
  });
  await settle();
  const rows = rowNodes(nodes);
  assert.equal(rows.length, 2, "the feed's rows render");
  assert.match(nodes.get("status").textContent, /已从 pairs\.json 载入 2 组/);
  assert.equal(nodes.get("save").disabled, false);

  // Saving migrates the file view into options.pairs, rows verbatim.
  click(nodes.get("save"));
  await settle();
  assert.equal(calls.set.length, 1, "a migration-state save always counts as changed (预期，不背书成 bug)");
  assert.deepEqual(plainClone(calls.set[0]), {
    leadModel: LEAD,
    workerModel: WORKER,
    pairs: [feedAuto, feedRow],
  });
});

test("render source: 双缺 (no options.pairs, feed never loads) -> one auto row, save locked", async () => {
  const { nodes, calls } = runPanel({
    provider: { id: "fusion", name: "Fusion" },
    options: { leadModel: LEAD, workerModel: WORKER },
    models: CATALOG,
    // no feed global; every pairs.js load fails in the fake head
  });
  await settle();
  const rows = rowNodes(nodes);
  assert.equal(rows.length, 1, "one options-derived auto row");
  assert.equal(badgeOf(rows[0]).textContent, "auto · 默认车道");
  assert.equal(pickerOf(rows[0], "lead").value, LEAD);
  assert.equal(pickerOf(rows[0], "worker").value, WORKER);
  assert.equal(nodes.get("save").disabled, true, "saving would blind-shadow pairs.json: locked");
  // P2-3: the lock reason lives in the FIXED note, not the transient status.
  const note = nodes.get("feed-note");
  assert.equal(note.hidden, false);
  assert.match(note.textContent, /文件侧组合未加载，保存将只写 auto 一行并遮蔽 pairs\.json/);

  // Row actions overwrite the status bar all day; the note keeps the warning.
  click(nodes.get("add-pair"));
  await settle();
  assert.match(nodes.get("status").textContent, /已本地新建组合/);
  assert.equal(note.hidden, false, "the warning note survives row-action statuses");
  assert.match(note.textContent, /文件侧组合未加载/);

  // Even a synthetic save stays refused; the guard points at the same text.
  click(nodes.get("save"));
  await settle();
  assert.deepEqual(calls.set, []);
  assert.match(nodes.get("status").textContent, /文件侧组合未加载/);
});

// ---- delete / new / save payloads --------------------------------------------

test("delete end-to-end: local delete, verbatim passthrough, one-row [auto] never []", async () => {
  // The contract's literal hand-written name: it must survive the round trip.
  const autoRow = {
    id: "auto",
    name: "Fusion · hy4flash 双快",
    lead: LEAD,
    worker: WORKER,
    contextLimit: 960_000,
    leadFallbacks: ["dumate/kimi-k3"],
    leadTimeoutMs: 240_000,
    maxLeadSteps: 24,
  };
  const soloRow = { id: "solo", name: "Fusion · 单飞", lead: "dumate/kimi-k3", worker: WORKER };
  const { nodes, calls } = runPanel({
    provider: { id: "fusion", name: "Fusion" },
    options: { pairs: [autoRow, soloRow] },
    models: CATALOG,
  });
  await settle();
  assert.equal(rowNodes(nodes).length, 2);

  // Delete is local until saved; the status carries the residue note.
  fire(nodes, "click", deleteButtons(nodes)[0]);
  await settle();
  assert.equal(rowNodes(nodes).length, 1);
  assert.match(nodes.get("status").textContent, /已本地删除 solo/);
  assert.match(nodes.get("status").textContent, /已删组合的 id 可能仍留在 magpie 模型列表/);

  // Save: the untouched auto row passes through VERBATIM — hand name, CLI
  // limit, fallback chain and fuse included; and the table is [auto], not [].
  click(nodes.get("save"));
  await settle();
  assert.equal(calls.set.length, 1);
  assert.deepEqual(plainClone(calls.set[0]), {
    pairs: [autoRow],
    leadModel: LEAD,
    workerModel: WORKER,
  });
});

test("new row: generated p- id, derived name, materialized sidekick, NO contextLimit", async () => {
  const autoRow = { id: "auto", name: "面板 auto", lead: LEAD, worker: WORKER };
  const { nodes, calls } = runPanel({
    provider: { id: "fusion", name: "Fusion" },
    options: { pairs: [autoRow] },
    models: CATALOG,
  });
  await settle();

  click(nodes.get("add-pair"));
  await settle();
  const rows = rowNodes(nodes);
  assert.equal(rows.length, 2);
  const badge = badgeOf(rows[1]).textContent;
  assert.match(badge, /^p-[0-9a-z]+/, "the new id is p-<base36>");
  assert.match(nodes.get("status").textContent, /已本地新建组合/);

  // Pick a lead, leave the sidekick empty (= same as lead).
  const lead = pickerOf(rows[1], "lead");
  lead.value = "dumate/kimi-k3";
  fire(nodes, "change", lead);
  await settle();

  click(nodes.get("save"));
  await settle();
  assert.equal(calls.set.length, 1);
  const payload = plainClone(calls.set[0]);
  assert.deepEqual(plainClone(payload.pairs[0]), autoRow, "the untouched auto row passes through verbatim");
  assert.equal("contextLimit" in payload.pairs[1], false, "a brand-new row writes NO contextLimit — the resolver declares the Lead's catalog window");
  assert.deepEqual(plainClone(payload.pairs[1]), {
    id: badge,
    name: "Fusion · kimi-k3",
    lead: "dumate/kimi-k3",
    worker: "dumate/kimi-k3", // Sidekick 空 = 同 Lead, materialized before the write
  });
  assert.equal(payload.leadModel, LEAD);
  assert.equal(payload.workerModel, WORKER);

  // A deleted new id is never reused: delete it, add another, ids differ.
  fire(nodes, "click", deleteButtons(nodes)[0]);
  await settle();
  click(nodes.get("add-pair"));
  await settle();
  const ids = deleteButtons(nodes).map((button) => button.dataset.rowKey);
  assert.equal(ids.length, 1);
  assert.notEqual(badgeOf(rowNodes(nodes)[1]).textContent, badge, "ids are never recycled within a session");
});

test("edited rows mirror applyOptionOverrides: a catalog-known lead change writes NO contextLimit", async () => {
  const autoRow = {
    id: "auto",
    name: "手工名",
    lead: LEAD,
    worker: WORKER,
    contextLimit: 123_456,
    outputLimit: 32_000,
    leadFallbacks: ["dumate/kimi-k3"],
    leadTimeoutMs: 240_000,
    maxLeadSteps: 24,
  };
  const { nodes, calls } = runPanel({
    provider: { id: "fusion", name: "Fusion" },
    options: { pairs: [autoRow] },
    models: CATALOG,
  });
  await settle();
  const lead = pickerOf(rowNodes(nodes)[0], "lead");
  lead.value = "dumate/kimi-k3";
  fire(nodes, "change", lead);
  await settle();
  click(nodes.get("save"));
  await settle();
  assert.equal(calls.set.length, 1);
  const saved = plainClone(calls.set[0]).pairs[0];
  // The discriminating regression: the new lead (kimi-k3) IS in the catalog,
  // and the rebuilt row still carries NO contextLimit — an explicit value
  // would override the resolver's Lead-catalog-window declaration (the old
  // panel wrote min = 960000 here, silently downgrading fusion/auto).
  assert.equal("contextLimit" in saved, false, "a changed lead must not write an explicit contextLimit");
  assert.deepEqual(saved, {
    id: "auto",
    name: "Fusion · kimi-k3+hy4flash", // recomputed from the effective roles
    lead: "dumate/kimi-k3",
    worker: WORKER,
    leadFallbacks: ["dumate/kimi-k3"], // failover policy survives any edit
    leadTimeoutMs: 240_000,
    maxLeadSteps: 24, // the loop policy survives any edit too
    // outputLimit: dropped — it described the old lead and the catalog has no
    // output figure to recompute it from.
  });
});

test("edited row keeps leadCooldownMs: 0 (the cooldown off switch survives a lead change)", async () => {
  const autoRow = { id: "auto", name: "手工名", lead: LEAD, worker: WORKER, leadCooldownMs: 0 };
  const { nodes, calls } = runPanel({
    provider: { id: "fusion", name: "Fusion" },
    options: { pairs: [autoRow] },
    models: CATALOG,
  });
  await settle();
  const lead = pickerOf(rowNodes(nodes)[0], "lead");
  lead.value = "dumate/kimi-k3";
  fire(nodes, "change", lead);
  await settle();
  click(nodes.get("save"));
  await settle();
  assert.equal(calls.set.length, 1);
  const saved = plainClone(calls.set[0]).pairs[0];
  assert.equal(saved.lead, "dumate/kimi-k3");
  // A rebuilt row must not silently reset the cooldown to the 60000 default:
  // 0 is the off switch and is a real value, like maxLeadSteps survives edits.
  assert.equal(saved.leadCooldownMs, 0);
});

test("edited row keeps leadContextBudgetBytes: 0 (the aging off switch survives a lead change)", async () => {
  const autoRow = { id: "auto", name: "手工名", lead: LEAD, worker: WORKER, leadContextBudgetBytes: 0 };
  const { nodes, calls } = runPanel({
    provider: { id: "fusion", name: "Fusion" },
    options: { pairs: [autoRow] },
    models: CATALOG,
  });
  await settle();
  const lead = pickerOf(rowNodes(nodes)[0], "lead");
  lead.value = "dumate/kimi-k3";
  fire(nodes, "change", lead);
  await settle();
  click(nodes.get("save"));
  await settle();
  assert.equal(calls.set.length, 1);
  const saved = plainClone(calls.set[0]).pairs[0];
  assert.equal(saved.lead, "dumate/kimi-k3");
  // A rebuilt row must not silently drop the aging budget to the 1 MB default:
  // 0 is the off switch and a real value (mirrors leadCooldownMs).
  assert.equal(saved.leadContextBudgetBytes, 0);
});

test("a WORKER-only change keeps the loaded limits (they describe the lead)", async () => {
  const autoRow = { id: "auto", name: "手工名", lead: LEAD, worker: WORKER, contextLimit: 123_456, outputLimit: 32_000 };
  const { nodes, calls } = runPanel({
    provider: { id: "fusion", name: "Fusion" },
    options: { pairs: [autoRow] },
    models: CATALOG,
  });
  await settle();
  const worker = pickerOf(rowNodes(nodes)[0], "worker");
  worker.value = "glm/glm-5.3";
  fire(nodes, "change", worker);
  await settle();
  click(nodes.get("save"));
  await settle();
  assert.equal(calls.set.length, 1);
  assert.deepEqual(plainClone(calls.set[0]).pairs[0], {
    id: "auto",
    name: "Fusion · kimi-k31+glm-5.3",
    lead: LEAD,
    worker: "glm/glm-5.3",
    // The lead did not change: both limits stay exactly as loaded — they
    // describe the lead, and the panel never writes a derived limit.
    contextLimit: 123_456,
    outputLimit: 32_000,
  });
});

test("a lead change to an unknown model omits contextLimit (the 200000 default applies)", async () => {
  const autoRow = { id: "auto", name: "手工名", lead: LEAD, worker: WORKER, contextLimit: 123_456 };
  const { nodes, calls } = runPanel({
    provider: { id: "fusion", name: "Fusion" },
    options: { pairs: [autoRow] },
    models: CATALOG, // no mystery/* entry
  });
  await settle();
  const lead = pickerOf(rowNodes(nodes)[0], "lead");
  lead.value = "mystery/model";
  fire(nodes, "change", lead);
  await settle();
  click(nodes.get("save"));
  await settle();
  assert.equal(calls.set.length, 1);
  assert.deepEqual(plainClone(calls.set[0]).pairs[0], {
    id: "auto",
    name: "Fusion · model+hy4flash",
    lead: "mystery/model",
    worker: WORKER,
    // contextLimit omitted: a limit derived from the old lead must not be
    // claimed by the new one, and the catalog cannot compute a new one.
  });
});

test("a successful save updates the baseline: the second click is a no-op", async () => {
  const autoRow = { id: "auto", name: "面板 auto", lead: LEAD, worker: WORKER };
  const { nodes, calls } = runPanel({
    provider: { id: "fusion", name: "Fusion" },
    options: { pairs: [autoRow] },
    models: CATALOG,
  });
  await settle();
  const worker = pickerOf(rowNodes(nodes)[0], "worker");
  worker.value = "glm/glm-5.3";
  fire(nodes, "change", worker);
  await settle();
  click(nodes.get("save"));
  await settle();
  assert.equal(calls.set.length, 1);
  click(nodes.get("save"));
  await settle();
  assert.equal(calls.set.length, 1, "the second save of the same table writes nothing");
  assert.match(nodes.get("status").textContent, /未改动/);
});

test("a hand-edited bad row shows an inline error and blocks save", async () => {
  const autoRow = { id: "auto", name: "面板 auto", lead: LEAD, worker: WORKER };
  const { nodes, calls } = runPanel({
    provider: { id: "fusion", name: "Fusion" },
    options: {
      pairs: [autoRow, { id: "bad", lead: "kimi-k31", worker: "p/w" }, "not even an object"],
    },
    models: CATALOG,
  });
  await settle();
  const rows = rowNodes(nodes);
  assert.equal(rows.length, 3, "bad rows render — they never vanish silently");
  // The unqualified lead is visible at render time.
  const badError = rowErrorOf(rows[1]);
  assert.equal(badError.hidden, false);
  assert.match(badError.textContent, /Lead：请用 provider\/model 形式/);
  // The non-object entry has its own row with its own error.
  assert.match(rowErrorOf(rows[2]).textContent, /条目不是对象/);

  click(nodes.get("save"));
  await settle();
  assert.deepEqual(calls.set, [], "a table with a bad row never writes");
  assert.match(nodes.get("status").textContent, /bad：Lead/);
  assert.match(nodes.get("status").textContent, /条目不是对象|（无 id 行）/);
});

test("MAX_PAIRS: the add key refuses beyond 12 including auto", async () => {
  const many = Array.from({ length: 11 }, (_, index) => ({ id: `row${index}`, lead: LEAD, worker: WORKER }));
  const { nodes } = runPanel({
    provider: { id: "fusion", name: "Fusion" },
    options: { pairs: many }, // + injected auto = 12
    models: CATALOG,
  });
  await settle();
  assert.equal(rowNodes(nodes).length, 12);
  assert.equal(nodes.get("add-pair").disabled, true);
  click(nodes.get("add-pair"));
  await settle();
  assert.equal(rowNodes(nodes).length, 12, "no 13th row appears");
  assert.match(nodes.get("status").textContent, /最多 12 组/);
});

test("text fallback: per-row text inputs, one aggregated 手填 notice, save works", async () => {
  const autoRow = { id: "auto", name: "面板 auto", lead: LEAD, worker: WORKER };
  // No models global: every models.js load fails -> text inputs everywhere.
  const { nodes, calls } = runPanel({
    provider: { id: "fusion", name: "Fusion" },
    options: { pairs: [autoRow] },
  });
  await settle();
  const rows = rowNodes(nodes);
  assert.equal(rows.length, 1);
  const leadInput = pickerOf(rows[0], "lead");
  assert.equal(leadInput.type, "text", "the degraded mode renders text inputs");
  assert.equal(leadInput.value, LEAD);
  // The aggregated notice appears exactly once in the status, not per row.
  assert.match(nodes.get("status").textContent, /已改为手填/);

  // "input" delegation keeps the row state live per keystroke.
  leadInput.value = "dumate/kimi-k3";
  fire(nodes, "input", leadInput);
  await settle();
  click(nodes.get("save"));
  await settle();
  assert.equal(calls.set.length, 1);
  const payload = plainClone(calls.set[0]);
  assert.equal(payload.pairs[0].lead, "dumate/kimi-k3");
  assert.equal("contextLimit" in payload.pairs[0], false, "a changed lead writes no contextLimit, catalog or no catalog");
});

// ---- the 回到 pairs.json escape hatch ---------------------------------------

test("the 回到 pairs.json link writes pairs: [] and nothing else ever does", async () => {
  const autoRow = { id: "auto", name: "面板 auto", lead: LEAD, worker: WORKER };
  const { nodes, calls } = runPanel({
    provider: { id: "fusion", name: "Fusion" },
    options: { leadModel: LEAD, workerModel: WORKER, pairs: [autoRow, { id: "extra", lead: LEAD, worker: WORKER }] },
    models: CATALOG,
  });
  await settle();
  click(nodes.get("reset-pairs"));
  await settle();
  assert.equal(calls.set.length, 1);
  assert.deepEqual(plainClone(calls.set[0]), {
    leadModel: LEAD,
    workerModel: WORKER,
    pairs: [],
  });
  // P2-1: the rendered table is the PRE-RESET shadow — it must never be
  // savable back over the just-un-shadowed file in the same frame.
  assert.equal(rowNodes(nodes).length, 0, "the stale table is cleared");
  assert.equal(nodes.get("save").disabled, true, "saving stays locked until the page is reopened");
  assert.match(nodes.get("status").textContent, /已回到 pairs\.json，宿主重启后重新打开本页查看文件侧组合/);

  // A synthetic save click writes nothing and points at the reopen step.
  click(nodes.get("save"));
  await settle();
  assert.equal(calls.set.length, 1, "no second write after the reset");
  assert.match(nodes.get("status").textContent, /重新打开本页查看文件侧组合/);
});

// ---- the provider gate (writable/foreign states) ----------------------------

test("panel gate: no provider context fails closed", async () => {
  // The panel only writes inside the Fusion provider's editor; a frame with
  // no provider context (a retired page shell, a stray frame) shows no
  // writable control and reads no options.
  const { nodes, calls } = runPanel({
    provider: undefined,
    models: CATALOG,
    options: { pairs: [{ id: "auto", lead: LEAD, worker: WORKER }] },
  });
  await settle();
  assert.equal(nodes.get("foreign").hidden, false);
  assert.equal(nodes.get("pairs-list").hidden, true);
  assert.equal(nodes.get("add-pair").hidden, true);
  assert.equal(nodes.get("save").hidden, true);
  assert.equal(nodes.get("reset-pairs").hidden, true);
  assert.equal(nodes.get("save").disabled, true);
  assert.equal(calls.get, 0);

  click(nodes.get("save"));
  await settle();
  assert.deepEqual(calls.set, [], "no provider context can never write");
});

// ---- launcher -> authenticated control service ---------------------------------

test("launcher: a foreign provider never reads control metadata or navigates", async () => {
  const { nodes, calls, sandbox } = runPanel({
    provider: { id: "dumate", name: "DuMate" },
    control: { ready: true, hot: false, port: 39427, bootstrapPath: "/ui/bootstrap" },
    models: CATALOG,
  });
  await settle();
  assert.equal(nodes.get("foreign").hidden, false);
  assert.equal(sandbox.location.href, "http://127.0.0.1:3425/fusion");
  assert.equal(calls.get, 0);
  assert.deepEqual(calls.set, []);
});

test("launcher: ready metadata navigates the iframe itself to the bootstrap URL", async () => {
  const { calls, sandbox } = runPanel({
    provider: { id: "fusion", name: "Fusion" },
    control: { ready: true, hot: false, port: 39427, bootstrapPath: "/ui/bootstrap" },
    models: CATALOG,
  });
  await settle();
  assert.equal(sandbox.location.href, `http://127.0.0.1:39427/ui/bootstrap?return=${encodeURIComponent("http://127.0.0.1:3425/fusion")}`);
  assert.equal(calls.get, 0, "the launcher does not init the legacy editor after navigation");
  assert.deepEqual(calls.set, []);
});

test("launcher: web mode prefers magpie.service when present", async () => {
  const { sandbox } = runPanel({
    provider: { id: "fusion", name: "Fusion" },
    control: { ready: true, hot: true, port: 39427, bootstrapPath: "/ui/bootstrap" },
    service: "http://fusion.local",
    models: CATALOG,
  });
  await settle();
  assert.match(sandbox.location.href, /^http:\/\/fusion\.local\/ui\/bootstrap\?return=/);
});

test("launcher: known-hot outage disables save/reset and never calls options.set", async () => {
  const { nodes, calls } = runPanel({
    provider: { id: "fusion", name: "Fusion" },
    control: { ready: false, hot: true, port: null, bootstrapPath: "" },
    models: CATALOG,
  });
  await settle();
  assert.equal(nodes.get("save").disabled, true);
  assert.equal(nodes.get("reset-pairs").disabled, true);
  assert.match(nodes.get("status").textContent, /不会回退写入 Magpie 选项/);
  click(nodes.get("save"));
  click(nodes.get("reset-pairs"));
  await settle();
  assert.deepEqual(calls.set, []);
});

// ---- control-page mode ---------------------------------------------------------

const CONTROL_STATE = {
  ok: true,
  mode: "hot",
  hot: true,
  revision: "a".repeat(64),
  pairs: [{ id: "auto", name: "面板 auto", lead: LEAD, worker: WORKER }],
};

test("control page: authoritative no-op, token save with expectedRevision, and reset", async () => {
  const posts = [];
  const fetchImpl = async (path, init) => {
    if (path === "./state") return Response.json(CONTROL_STATE);
    if (path === "./pairs") {
      const body = JSON.parse(init.body);
      posts.push({ path, body, token: init.headers["X-Fusion-Token"], contentType: init.headers["Content-Type"] });
      return Response.json({ ok: true, revision: "b".repeat(64), pairs: body.pairs, requiresModelRefresh: true });
    }
    if (path === "./reset") {
      posts.push({ path, token: init.headers["X-Fusion-Token"], contentType: init.headers["Content-Type"] });
      return Response.json(CONTROL_STATE);
    }
    throw new Error(`unexpected ${path}`);
  };
  const { nodes, calls } = runPanel({ controlPage: true, models: CATALOG, fetchImpl });
  await settle();
  assert.equal(rowNodes(nodes).length, 1);
  assert.equal(calls.get, 0, "control mode bypasses the Magpie bridge");

  click(nodes.get("save"));
  await settle();
  assert.equal(posts.length, 0, "unchanged authoritative revision + signature is a no-op");
  assert.match(nodes.get("status").textContent, /未改动/);

  const worker = pickerOf(rowNodes(nodes)[0], "worker");
  worker.value = "glm/glm-5.3";
  fire(nodes, "change", worker);
  click(nodes.get("save"));
  await settle();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].path, "./pairs");
  assert.equal(posts[0].token, "a".repeat(64));
  assert.equal(posts[0].contentType, "application/json", "pairs POST carries a JSON Content-Type");
  assert.equal(posts[0].body.expectedRevision, CONTROL_STATE.revision);
  assert.equal(posts[0].body.pairs[0].worker, "glm/glm-5.3");
  assert.deepEqual(calls.set, []);
  assert.match(nodes.get("status").textContent, /重新获取模型/);

  click(nodes.get("reset-pairs"));
  await settle();
  assert.equal(posts[1].path, "./reset");
  assert.equal(posts[1].contentType, undefined, "reset POST has no body so no Content-Type");
  assert.deepEqual(calls.set, []);
});

test("control page: 401 shows the return-to-Magpie link and never mints a token", async () => {
  const { nodes, calls } = runPanel({
    controlPage: true,
    models: CATALOG,
    fetchImpl: async () => Response.json({ ok: false, error: "token rotated" }, { status: 401 }),
  });
  await settle();
  assert.equal(nodes.get("reopen").hidden, false);
  assert.equal(nodes.get("reopen").href, "http://127.0.0.1:3425/fusion");
  assert.equal(nodes.get("reopen").target, "_self", "reopen navigates the sandboxed frame itself");
  assert.match(nodes.get("status").textContent, /令牌已失效/);
  assert.equal(calls.fetch.length, 1);
  assert.equal(calls.fetch[0].path, "./state");
  assert.deepEqual(calls.set, []);
});

test("control page: 409 preserves unsaved edits, refetches revision, and retries cleanly", async () => {
  let revision = CONTROL_STATE.revision;
  let posts = 0;
  const latest = { ...CONTROL_STATE, revision: "c".repeat(64), pairs: [{ id: "auto", name: "other", lead: "p/latest", worker: WORKER }] };
  const fetchImpl = async (path, init) => {
    if (path === "./state") return Response.json(revision === latest.revision ? latest : CONTROL_STATE);
    if (path === "./pairs") {
      posts += 1;
      const body = JSON.parse(init.body);
      if (posts === 1) return Response.json({ ok: false, error: "conflict" }, { status: 409 });
      assert.equal(body.expectedRevision, latest.revision);
      return Response.json({ ok: true, revision: "d".repeat(64), pairs: body.pairs, requiresModelRefresh: true });
    }
    throw new Error(`unexpected ${path}`);
  };
  const { nodes } = runPanel({ controlPage: true, models: CATALOG, fetchImpl });
  await settle();
  // Simulate another writer before the first save response.
  revision = latest.revision;
  const worker = pickerOf(rowNodes(nodes)[0], "worker");
  worker.value = "glm/glm-5.3";
  fire(nodes, "change", worker);
  click(nodes.get("save"));
  await settle();
  assert.match(nodes.get("status").textContent, /未保存编辑已保留/);
  assert.equal(pickerOf(rowNodes(nodes)[0], "worker").value, "glm/glm-5.3");

  click(nodes.get("save"));
  await settle();
  assert.equal(posts, 2);
  assert.match(nodes.get("status").textContent, /已热保存/);
});

// ---- a 401 mid-session: the token is dead, so the page must stop writing ----

test("control page: a 401 on SAVE freezes every writable control (no re-enabled button)", async () => {
  let posts = 0;
  const fetchImpl = async (path) => {
    if (path === "./state") return Response.json(CONTROL_STATE);
    if (path === "./pairs") {
      posts += 1;
      // The host rotated its token between the load and the save.
      return Response.json({ ok: false, error: "token rotated" }, { status: 401 });
    }
    throw new Error(`unexpected ${path}`);
  };
  const { nodes, calls } = runPanel({ controlPage: true, models: CATALOG, fetchImpl });
  await settle();
  // Make the table differ so the save is not a no-op.
  const worker = pickerOf(rowNodes(nodes)[0], "worker");
  worker.value = "glm/glm-5.3";
  fire(nodes, "change", worker);
  click(nodes.get("save"));
  await settle();
  assert.equal(posts, 1);
  assert.equal(nodes.get("reopen").hidden, false, "the way back to Magpie is offered");
  assert.match(nodes.get("status").textContent, /令牌已失效/);
  // THE BUG: save()'s finally used to re-enable the button (state.control.error
  // is empty), so the next click just 401'd again.
  assert.equal(nodes.get("save").disabled, true, "save stays disabled after a 401");
  assert.equal(nodes.get("reset-pairs").disabled, true, "reset stays disabled after a 401");
  assert.equal(nodes.get("add-pair").disabled, true, "add stays disabled after a 401");
  assert.equal(pickerOf(rowNodes(nodes)[0], "lead").disabled, true, "row pickers are read-only");
  assert.equal(pickerOf(rowNodes(nodes)[0], "worker").disabled, true, "row pickers are read-only");

  // A synthetic second click posts nothing and says why.
  click(nodes.get("save"));
  await settle();
  assert.equal(posts, 1, "a dead token never posts again");
  assert.match(nodes.get("status").textContent, /本页不再保存/);

  // The unsaved edit is still on screen (it is the user's work) and the row
  // can no longer be deleted either.
  assert.equal(pickerOf(rowNodes(nodes)[0], "worker").value, "glm/glm-5.3");
  assert.deepEqual(calls.set, []);
});

test("control page: a 401 on RESET freezes the page too (its finally must not re-enable)", async () => {
  const fetchImpl = async (path) => {
    if (path === "./state") return Response.json(CONTROL_STATE);
    if (path === "./reset") return Response.json({ ok: false, error: "token rotated" }, { status: 401 });
    throw new Error(`unexpected ${path}`);
  };
  const { nodes } = runPanel({ controlPage: true, models: CATALOG, fetchImpl });
  await settle();
  assert.equal(nodes.get("reset-pairs").disabled, false);
  click(nodes.get("reset-pairs"));
  await settle();
  assert.equal(nodes.get("reopen").hidden, false);
  assert.match(nodes.get("status").textContent, /令牌已失效/);
  assert.equal(nodes.get("reset-pairs").disabled, true, "reset stays disabled after a 401");
  assert.equal(nodes.get("save").disabled, true, "save is disabled too");
  assert.equal(nodes.get("add-pair").disabled, true);
});

test("control page: a 401 on the INITIAL state read never renders a writable table", async () => {
  const { nodes } = runPanel({
    controlPage: true,
    models: CATALOG,
    fetchImpl: async () => Response.json({ ok: false, error: "token rotated" }, { status: 401 }),
  });
  await settle();
  assert.equal(nodes.get("reopen").hidden, false);
  assert.equal(nodes.get("save").disabled, true);
  assert.equal(nodes.get("add-pair").disabled, true);
  assert.equal(rowNodes(nodes).length, 0, "nothing is rendered from an unauthorized read");
});

test("control page: a control page without a token is locked, not merely warned", async () => {
  // runPanel always supplies a token; drive the token-less branch by running
  // the panel body with the globals cleared before init reads them.
  const nodes = new Map(PANEL_IDS.map((id) => [id, fakeNode(id)]));
  for (const id of ["foreign", "where", "reset-pairs", "reopen", "feed-note"]) nodes.get(id).hidden = true;
  const sandbox = {
    document: {
      readyState: "complete",
      getElementById: (id) => nodes.get(id) ?? null,
      querySelector: () => null,
      documentElement: { getBoundingClientRect: () => ({ height: 0 }) },
      createElement: (tag) => fakeNode(tag),
      head: { appendChild(child) { if (typeof child.onerror === "function") Promise.resolve().then(() => child.onerror(new Error("404"))); } },
    },
    parent: { postMessage() {} },
    addEventListener() {},
    setTimeout: (fn) => { Promise.resolve().then(fn); return 0; },
    clearTimeout,
    console,
    location: { href: "http://127.0.0.1:3425/fusion" },
    fetch: async () => { throw new Error("no fetch expected without a token"); },
    magpie: { ready: Promise.resolve(), context: { provider: { id: "fusion" } }, options: { get: async () => ({}), set: async () => {} } },
  };
  sandbox.FUSION_CONTROL_PAGE = true;
  sandbox.FUSION_TOKEN = "";
  sandbox.FUSION_RETURN_URL = "http://127.0.0.1:3425/fusion";
  sandbox.MAGPIE_FUSION_MODELS = CATALOG;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(js, sandbox, { filename: "panel.js" });
  await settle();
  assert.equal(nodes.get("reopen").hidden, false, "the way back to Magpie is offered");
  assert.match(nodes.get("status").textContent, /缺少令牌/);
  assert.equal(nodes.get("save").disabled, true);
  assert.equal(nodes.get("add-pair").disabled, true);
  assert.equal(nodes.get("reset-pairs").disabled, true);
  assert.equal(rowNodes(nodes).length, 0);
});

test("control page: a 409 keeps the controls writable (only a 401 locks the page)", async () => {
  let posts = 0;
  const fetchImpl = async (path) => {
    if (path === "./state") return Response.json(CONTROL_STATE);
    if (path === "./pairs") {
      posts += 1;
      return Response.json({ ok: false, error: "conflict" }, { status: 409 });
    }
    throw new Error(`unexpected ${path}`);
  };
  const { nodes } = runPanel({ controlPage: true, models: CATALOG, fetchImpl });
  await settle();
  const worker = pickerOf(rowNodes(nodes)[0], "worker");
  worker.value = "glm/glm-5.3";
  fire(nodes, "change", worker);
  click(nodes.get("save"));
  await settle();
  assert.equal(posts, 1);
  assert.match(nodes.get("status").textContent, /未保存编辑已保留/);
  // The rows stay editable and savable after a conflict — only a rotated token
  // freezes the page.
  assert.equal(nodes.get("save").disabled, false);
  assert.equal(nodes.get("add-pair").disabled, false);
  assert.equal(pickerOf(rowNodes(nodes)[0], "worker").disabled, false);
  assert.equal(pickerOf(rowNodes(nodes)[0], "worker").value, "glm/glm-5.3");
});

// ---- accessibility ----------------------------------------------------------

test("a11y: every delete key is named after its pair, not just 删除", async () => {
  const { nodes } = runPanel({
    provider: { id: "fusion", name: "Fusion" },
    options: { pairs: [{ id: "auto", lead: LEAD, worker: WORKER }, { id: "solo", lead: "dumate/kimi-k3", worker: WORKER }] },
    models: CATALOG,
  });
  await settle();
  const buttons = deleteButtons(nodes);
  assert.equal(buttons.length, 1);
  assert.equal(buttons[0].textContent, "删除", "the visible text stays short");
  assert.equal(buttons[0].getAttribute("aria-label"), "删除组合 solo");
  // The auto lane has no key at all.
  assert.equal(rowNodes(nodes)[0].children.some((child) => walk(child, (n) => n.dataset && n.dataset.action === "delete").length), false);
});

test("a11y: the row error is announced, associated with its control and not color-only", async () => {
  const { nodes } = runPanel({
    provider: { id: "fusion", name: "Fusion" },
    options: {
      pairs: [
        { id: "auto", lead: LEAD, worker: WORKER },
        { id: "bad", lead: "kimi-k31", worker: "p/w" },
      ],
    },
    models: CATALOG,
  });
  await settle();
  const bad = rowNodes(nodes)[1];
  const error = rowErrorOf(bad);
  const lead = pickerOf(bad, "lead");
  const worker = pickerOf(bad, "worker");
  // Announced: role=alert (an implicit assertive live region).
  assert.equal(error.getAttribute("role"), "alert");
  // Not color-only: the message carries its own marker.
  assert.match(error.textContent, /^⚠ /);
  assert.match(error.textContent, /Lead：请用 provider\/model 形式/);
  // Associated with the offending control, which is also marked invalid.
  assert.equal(lead.getAttribute("aria-describedby"), error.id);
  assert.equal(lead.getAttribute("aria-invalid"), "true");
  // The worker is NOT the offender here, so it is not marked invalid.
  assert.equal(worker.getAttribute("aria-invalid"), null);
  // The row is a named group, so a screen reader says which pair it belongs to.
  assert.equal(bad.getAttribute("role"), "group");
  const nameId = bad.getAttribute("aria-labelledby");
  assert.ok(nameId, "the group is labelled");
  assert.equal(walk(bad, (n) => n.id === nameId)[0].className, "pair-name");

  // The healthy row carries no error wiring at all.
  const good = rowNodes(nodes)[0];
  assert.equal(rowErrorOf(good).hidden, true);
  assert.equal(pickerOf(good, "lead").getAttribute("aria-invalid"), null);
  assert.equal(pickerOf(good, "lead").getAttribute("aria-describedby"), null);
});

test("a11y: a save-time lead error marks the LEAD control and clears once fixed", async () => {
  const { nodes, calls } = runPanel({
    provider: { id: "fusion", name: "Fusion" },
    options: { pairs: [{ id: "auto", lead: LEAD, worker: WORKER }, { id: "fresh", lead: "", worker: "" }] },
    models: CATALOG,
  });
  await settle();
  // No inline error at render time (an empty lead is only flagged at save).
  assert.equal(rowErrorOf(rowNodes(nodes)[1]).hidden, true);
  click(nodes.get("save"));
  await settle();
  assert.deepEqual(calls.set, [], "an empty lead blocks the save");
  const row = rowNodes(nodes)[1];
  const error = rowErrorOf(row);
  assert.match(error.textContent, /^⚠ /);
  assert.match(error.textContent, /Lead：请选择一个模型/);
  assert.equal(pickerOf(row, "lead").getAttribute("aria-invalid"), "true");
  assert.equal(pickerOf(row, "lead").getAttribute("aria-describedby"), error.id);
  assert.equal(pickerOf(row, "worker").getAttribute("aria-invalid"), null, "the sidekick is not the offender");

  // Fixing the lead and saving succeeds. A successful launcher save does NOT
  // re-render (existing behaviour), so the stale inline message is only
  // refreshed by the next render — here forced by adding a row.
  const lead = pickerOf(row, "lead");
  lead.value = "dumate/kimi-k3";
  fire(nodes, "change", lead);
  click(nodes.get("save"));
  await settle();
  assert.equal(calls.set.length, 1);
  click(nodes.get("add-pair"));
  await settle();
  const fixed = rowNodes(nodes)[1];
  assert.equal(rowErrorOf(fixed).hidden, true);
  assert.equal(rowErrorOf(fixed).textContent, "");
  assert.equal(pickerOf(fixed, "lead").getAttribute("aria-invalid"), null);
  assert.equal(pickerOf(fixed, "lead").getAttribute("aria-describedby"), null);
});

test("a11y: a row-level problem (bad id) describes the whole group", async () => {
  const { nodes, calls } = runPanel({
    provider: { id: "fusion", name: "Fusion" },
    options: {
      pairs: [
        { id: "auto", lead: LEAD, worker: WORKER },
        { id: "not a legal id", lead: LEAD, worker: WORKER },
      ],
    },
    models: CATALOG,
  });
  await settle();
  const row = rowNodes(nodes)[1];
  const error = rowErrorOf(row);
  assert.match(error.textContent, /^⚠ /);
  assert.match(error.textContent, /id 不合法/);
  // No single picker is to blame: the group carries the description and both
  // pickers point at the message so it is reachable from either.
  assert.equal(row.getAttribute("aria-describedby"), error.id);
  assert.equal(pickerOf(row, "lead").getAttribute("aria-describedby"), error.id);
  assert.equal(pickerOf(row, "worker").getAttribute("aria-describedby"), error.id);
  assert.equal(pickerOf(row, "lead").getAttribute("aria-invalid"), null, "no control is falsely marked invalid");
  click(nodes.get("save"));
  await settle();
  assert.deepEqual(calls.set, [], "a bad id still blocks the save");
});

// ---- keyed reconciliation ---------------------------------------------------

test("reconciliation: deleting one row keeps the OTHER rows' DOM (focus survives)", async () => {
  const { nodes } = runPanel({
    provider: { id: "fusion", name: "Fusion" },
    options: {
      pairs: [
        { id: "auto", lead: LEAD, worker: WORKER },
        { id: "solo", lead: "dumate/kimi-k3", worker: WORKER },
        { id: "duo", lead: "glm/glm-5.3", worker: WORKER },
      ],
    },
    models: CATALOG,
  });
  await settle();
  const before = rowNodes(nodes);
  assert.equal(before.length, 3);
  const autoRow = before[0];
  const autoLead = pickerOf(autoRow, "lead");
  const duoRow = before[2];
  const duoLead = pickerOf(duoRow, "lead");

  // The user is keyboard-focusing the third row's lead select, with the
  // dropdown open, and deletes the SECOND row.
  let focused = duoLead;
  fire(nodes, "click", deleteButtons(nodes)[0]);
  await settle();

  const after = rowNodes(nodes);
  assert.equal(after.length, 2);
  // Same node objects: nothing was destroyed and rebuilt.
  assert.equal(after[0], autoRow, "the auto row's node is reused");
  assert.equal(after[1], duoRow, "the surviving row's node is reused");
  assert.equal(pickerOf(after[0], "lead"), autoLead, "the auto row's select is the same element");
  assert.equal(pickerOf(after[1], "lead"), focused, "the focused select is the very same element");
  // And its options were not rebuilt either.
  const optionIds = walk(duoLead, (n) => n.value && n.className !== "pair-row" && n.textContent.includes("/")).length;
  assert.ok(optionIds > 0, "the reused select still holds its options");
  // DOM order matches state order.
  assert.deepEqual(after.map((row) => badgeOf(row).textContent), ["auto · 默认车道", "duo"]);
});

test("reconciliation: adding a row creates ONE row node and leaves the others alone", async () => {
  const { nodes } = runPanel({
    provider: { id: "fusion", name: "Fusion" },
    options: { pairs: [{ id: "auto", lead: LEAD, worker: WORKER }] },
    models: CATALOG,
  });
  await settle();
  const before = rowNodes(nodes);
  const autoLead = pickerOf(before[0], "lead");
  click(nodes.get("add-pair"));
  await settle();
  const after = rowNodes(nodes);
  assert.equal(after.length, 2);
  assert.equal(after[0], before[0], "the existing row is reused");
  assert.equal(pickerOf(after[0], "lead"), autoLead);
  assert.match(badgeOf(after[1]).textContent, /^p-/);
});

test("reconciliation: an authoritative reload reuses the rows it still has", async () => {
  const saved = { ...CONTROL_STATE, revision: "b".repeat(64), pairs: [{ id: "auto", name: "面板 auto", lead: LEAD, worker: WORKER }, { id: "extra", lead: "dumate/kimi-k3", worker: WORKER }] };
  let state = CONTROL_STATE;
  const fetchImpl = async (path, init) => {
    if (path === "./state") return Response.json(state);
    if (path === "./pairs") {
      const body = JSON.parse(init.body);
      state = { ...CONTROL_STATE, revision: "c".repeat(64), pairs: body.pairs };
      return Response.json(state);
    }
    throw new Error(`unexpected ${path}`);
  };
  const { nodes } = runPanel({ controlPage: true, models: CATALOG, fetchImpl });
  await settle();
  const before = rowNodes(nodes);
  assert.equal(before.length, 1);
  const autoLead = pickerOf(before[0], "lead");

  // Save a table that adds a row: applyControlState re-renders from the
  // authoritative payload, and the auto row must keep its DOM.
  click(nodes.get("add-pair"));
  await settle();
  const added = rowNodes(nodes);
  assert.equal(added.length, 2);
  const addedLead = pickerOf(added[1], "lead");
  addedLead.value = "dumate/kimi-k3";
  fire(nodes, "change", addedLead);
  click(nodes.get("save"));
  await settle();
  const after = rowNodes(nodes);
  assert.equal(after.length, 2);
  assert.equal(after[0], before[0], "the auto row survives the authoritative re-render");
  assert.equal(pickerOf(after[0], "lead"), autoLead);
  assert.equal(after[1], added[1], "the new row survives too (same id keeps its key)");
});

test("reconciliation: an untouched row's select is never re-populated (no dropped dropdown)", async () => {
  const { nodes } = runPanel({
    provider: { id: "fusion", name: "Fusion" },
    options: {
      pairs: [
        { id: "auto", lead: LEAD, worker: WORKER },
        { id: "solo", lead: "dumate/kimi-k3", worker: WORKER },
      ],
    },
    models: CATALOG,
  });
  await settle();
  const solo = rowNodes(nodes)[1];
  const lead = pickerOf(solo, "lead");
  // Mark the option nodes so a rebuild would be detectable.
  const optionsBefore = walk(lead, (n) => n !== lead);
  for (const option of optionsBefore) option.title = "kept";
  // A no-op save re-renders (validation pass) — the select must be untouched.
  click(nodes.get("save"));
  await settle();
  const optionsAfter = walk(lead, (n) => n !== lead);
  assert.equal(optionsAfter.length, optionsBefore.length);
  for (const option of optionsAfter) assert.equal(option.title, "kept", "the option nodes are the same objects");
  assert.deepEqual(optionsAfter, optionsBefore);
});

// ---- the no-op guard ---------------------------------------------------------

test("no-op guard: an unchanged table never posts, whatever the revision says", async () => {
  const posts = [];
  const fetchImpl = async (path, init) => {
    if (path === "./state") return Response.json(CONTROL_STATE);
    if (path === "./pairs") {
      posts.push(JSON.parse(init.body));
      return Response.json({ ok: true, revision: "b".repeat(64), pairs: JSON.parse(init.body).pairs });
    }
    throw new Error(`unexpected ${path}`);
  };
  const { nodes } = runPanel({ controlPage: true, models: CATALOG, fetchImpl });
  await settle();
  click(nodes.get("save"));
  await settle();
  assert.deepEqual(posts, [], "an unchanged signature is a no-op");
  assert.match(nodes.get("status").textContent, /未改动/);
  // The dead clause is gone from the source: no client-side revision equality.
  assert.doesNotMatch(js, /state\.revision === state\.control\?\.revision/);
  // …and the SERVER's staleness check is untouched: expectedRevision is still sent.
  const worker = pickerOf(rowNodes(nodes)[0], "worker");
  worker.value = "glm/glm-5.3";
  fire(nodes, "change", worker);
  click(nodes.get("save"));
  await settle();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].expectedRevision, CONTROL_STATE.revision);
});

test("control page: a 409 whose refetch 401s still freezes the page", async () => {
  let stateCalls = 0;
  const fetchImpl = async (path) => {
    if (path === "./state") {
      stateCalls += 1;
      if (stateCalls > 1) return Response.json({ ok: false, error: "token rotated" }, { status: 401 });
      return Response.json(CONTROL_STATE);
    }
    if (path === "./pairs") return Response.json({ ok: false, error: "conflict" }, { status: 409 });
    throw new Error(`unexpected ${path}`);
  };
  const { nodes } = runPanel({ controlPage: true, models: CATALOG, fetchImpl });
  await settle();
  const worker = pickerOf(rowNodes(nodes)[0], "worker");
  worker.value = "glm/glm-5.3";
  fire(nodes, "change", worker);
  click(nodes.get("save"));
  await settle();
  assert.equal(nodes.get("reopen").hidden, false);
  assert.match(nodes.get("status").textContent, /令牌已失效/);
  assert.equal(nodes.get("save").disabled, true);
  assert.equal(pickerOf(rowNodes(nodes)[0], "worker").value, "glm/glm-5.3", "the unsaved edit is still visible");
  assert.equal(pickerOf(rowNodes(nodes)[0], "worker").disabled, true);
});

test("control page: an authoritative file error renders no rows and still allows a reload", async () => {
  const broken = { ...CONTROL_STATE, error: "pairs.json 解析失败" };
  let resets = 0;
  const fetchImpl = async (path) => {
    if (path === "./state") return Response.json(broken);
    if (path === "./reset") {
      resets += 1;
      return Response.json(CONTROL_STATE);
    }
    throw new Error(`unexpected ${path}`);
  };
  const { nodes } = runPanel({ controlPage: true, models: CATALOG, fetchImpl });
  await settle();
  assert.equal(rowNodes(nodes).length, 0);
  assert.equal(nodes.get("feed-note").hidden, false);
  assert.match(nodes.get("feed-note").textContent, /pairs\.json 解析失败/);
  assert.equal(nodes.get("save").disabled, true);
  // Reloading is the recovery path: it must stay available.
  assert.equal(nodes.get("reset-pairs").disabled, false);
  click(nodes.get("reset-pairs"));
  await settle();
  assert.equal(resets, 1);
  assert.equal(rowNodes(nodes).length, 1);
  assert.equal(nodes.get("save").disabled, false);
});
