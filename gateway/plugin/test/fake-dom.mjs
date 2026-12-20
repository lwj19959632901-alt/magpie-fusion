// A fake DOM + Magpie bridge for the Weave mode panel tests (panel.js runs in
// a node:vm context against this). Extracted from panel.test.mjs and extended:
// document.activeElement with focus()/blur() and focus fixup (a disabled or
// hidden active element hands focus back to <body>), a matchMedia stub with a
// reduced-motion toggle, location.hash, a postFromParent(data) helper that
// dispatches message events whose source is the sandbox parent, and the full
// static id/structure set of the 0.22 three-card panel.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

export const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const PANEL_HTML = fs.readFileSync(path.join(PLUGIN_DIR, "panel.html"), "utf8");
export const PANEL_JS = fs.readFileSync(path.join(PLUGIN_DIR, "panel.js"), "utf8");

const MODES = ["fusion", "swarm", "advisor"];

// The static ids the panel shell carries; the tree is built by buildPanelDom.
export const PANEL_IDS = [
  "panel", "intro", "foreign",
  "banner", "banner-glyph", "banner-text", "banner-action", "reopen",
  "modes", "foot", "dirty", "dirty-modes", "actions", "discard", "save", "status",
  "confirm", "confirm-text", "confirm-keep", "confirm-discard", "notes", "notes-sum",
  ...MODES.flatMap((m) => [
    `mode-${m}`, `mode-name-${m}`, `chip-${m}`, `chip-note-${m}`, `switch-${m}`,
    `callid-${m}`, `tag-${m}`, `copy-${m}`, `lead-${m}`, `worker-${m}`,
    `opts-${m}`, `opts-sum-${m}`, `opts-values-${m}`, `clear-${m}`,
    `err-lead-${m}`, `err-worker-${m}`,
  ]),
  "opt-swarm-maxWorkers", "opt-swarm-verifierModel", "err-maxWorkers-swarm", "err-verifierModel-swarm",
  "opt-advisor-mode", "opt-advisor-reviewEverySteps", "err-mode-advisor", "err-reviewEverySteps-advisor",
];

/**
 * A fake node with the DOM behaviours the panel actually relies on: a live
 * child list (appendChild / insertBefore / remove / replaceChildren /
 * replaceWith), parent links, dataset and attributes. `textContent` is a real
 * accessor — assigning it drops the children, like the DOM — so a re-populated
 * <select> cannot accumulate stale <option>s. `hidden`/`disabled` are
 * accessors too: flipping one on the focused node hands focus back to <body>.
 */
function makeNodeFactory(env) {
  return function fakeNode(id) {
    let text = "";
    let hiddenValue = false;
    let disabledValue = false;
    const node = {
      id,
      tagName: "",
      checked: false,
      name: "",
      tabIndex: 0,
      className: "",
      value: "",
      title: "",
      type: "",
      htmlFor: "",
      href: "",
      target: "",
      src: "",
      placeholder: "",
      spellcheck: false,
      autocomplete: "",
      open: false,
      focusCount: 0,
      scrollCount: 0,
      focused: false,
      children: [],
      handlers: {},
      dataset: {},
      attributes: {},
      style: {
        colorScheme: "",
        setProperty(name, value) {
          this[name] = String(value);
        },
        removeProperty(name) {
          delete this[name];
        },
      },
      parentNode: null,
      focus() {
        // A disabled or hidden control is not focusable; focus() is a no-op.
        if (node.disabled || node.hidden) return;
        node.focusCount += 1;
        env.setActive(node);
      },
      blur() {
        node.focused = false;
        if (env.active() === node) env.setActive(env.document.body);
      },
      scrollIntoView() {
        node.scrollCount += 1;
      },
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
      replaceWith(next) {
        const parent = node.parentNode;
        if (!parent) return;
        const index = parent.children.indexOf(node);
        if (next.parentNode) next.remove();
        if (index >= 0) parent.children.splice(index, 1, next);
        next.parentNode = parent;
        node.parentNode = null;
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
        return { height: 0, width: 0, top: 0, left: 0, right: 0, bottom: 0 };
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
    Object.defineProperty(node, "textContent", {
      enumerable: true,
      get: () => text,
      set: (value) => {
        text = String(value ?? "");
        for (const child of [...node.children]) child.remove();
      },
    });
    Object.defineProperty(node, "hidden", {
      enumerable: true,
      get: () => hiddenValue,
      set: (value) => {
        hiddenValue = Boolean(value);
        // Focus fixup: hiding the active element hands focus to <body>.
        if (hiddenValue && env.active() === node) env.setActive(env.document.body);
      },
    });
    Object.defineProperty(node, "disabled", {
      enumerable: true,
      get: () => disabledValue,
      set: (value) => {
        disabledValue = Boolean(value);
        if (disabledValue && env.active() === node) env.setActive(env.document.body);
      },
    });
    return node;
  };
}

function buildPanelDom(env) {
  const node = makeNodeFactory(env);
  const nodes = new Map();
  const el = (tag, { id = "", className = "", text = "", hidden = false, disabled = false, attrs = {}, dataset = {}, htmlFor = "", type = "", value = "" } = {}, parent = null) => {
    const created = node(id);
    created.tagName = tag.toUpperCase();
    created.className = className;
    created.textContent = text;
    created.hidden = hidden;
    created.disabled = disabled;
    created.htmlFor = htmlFor;
    created.type = type;
    created.value = value;
    Object.assign(created.dataset, dataset);
    for (const [key, val] of Object.entries(attrs)) created.setAttribute(key, val);
    if (id) nodes.set(id, created);
    if (parent) parent.appendChild(created);
    return created;
  };

  const root = el("main", { id: "panel", className: "panel", attrs: { lang: "zh-CN" } });
  el("p", { id: "intro", className: "intro", text: "启用并保存后，在本供应商页点「重新获取模型」，再按调用 id 选用。" }, root);
  el("p", { id: "foreign", className: "foreign", text: "此面板只管理 Weave 供应商的模式。", hidden: true }, root);
  const banner = el("div", { id: "banner", className: "banner", hidden: true }, root);
  el("span", { id: "banner-glyph", className: "banner-glyph", text: "×" }, banner);
  el("p", { id: "banner-text", className: "banner-text" }, banner);
  el("button", { id: "banner-action", className: "banner-action", hidden: true }, banner);
  el("a", { id: "reopen", className: "banner-reopen", text: "返回 Magpie 重新打开", hidden: true }, banner);

  const modes = el("div", { id: "modes", className: "modes" }, root);
  const displayNames = { fusion: "Fusion", swarm: "Swarm", advisor: "Advisor" };
  for (const mode of MODES) {
    const section = el("section", { id: `mode-${mode}`, className: "mode", dataset: { state: "loading" }, attrs: { "aria-labelledby": `mode-name-${mode}` } }, modes);
    el("span", { className: "rail" }, section);
    const head = el("header", { className: "mode-head" }, section);
    el("svg", { className: "mark" }, head);
    el("h3", { id: `mode-name-${mode}`, className: "mode-name", text: displayNames[mode] }, head);
    el("p", { className: "purpose", text: `${mode} purpose` }, head);
    const chip = el("span", { id: `chip-${mode}`, className: "chip", dataset: { chip: "loading" } }, head);
    el("svg", { className: "chip-glyph" }, chip);
    el("span", { className: "chip-text", text: "加载中" }, chip);
    el("span", { id: `chip-note-${mode}`, className: "chip-note", hidden: true }, head);
    const switchWrap = el("span", { className: "switch-wrap" }, head);
    el("span", { className: "switch-label", text: "启用" }, switchWrap);
    const switchEl = el("button", {
      id: `switch-${mode}`,
      className: "switch",
      disabled: true,
      attrs: { role: "switch", "aria-checked": "false", "aria-label": `启用 ${displayNames[mode]}` },
    }, switchWrap);
    const track = el("span", { className: "sw-track" }, switchEl);
    el("span", { className: "sw-thumb" }, track);

    const callRow = el("div", { className: "callid-row" }, section);
    el("span", { className: "callid-label", text: "调用 id" }, callRow);
    el("code", { id: `callid-${mode}`, className: "callid", text: `weave/${mode}` }, callRow);
    el("span", { id: `tag-${mode}`, className: "tag", text: "未注册", hidden: true }, callRow);
    const copy = el("button", { id: `copy-${mode}`, className: "copy", attrs: { "aria-label": `复制调用 id weave/${mode}` } }, callRow);
    el("span", { className: "copy-check", text: "✓" }, copy);
    el("span", { className: "copy-label", text: "复制" }, copy);

    const labels = {
      fusion: { lead: "Lead", worker: "Sidekick" },
      swarm: { lead: "协调者", worker: "工人" },
      advisor: { lead: "主模型", worker: "顾问" },
    }[mode];
    const fields = el("div", { className: "fields" }, section);
    for (const role of ["lead", "worker"]) {
      const field = el("div", { className: "field" }, fields);
      el("label", { className: "flabel", text: labels[role], htmlFor: `${role}-${mode}` }, field);
      const picker = el("span", { className: "picker" }, field);
      const select = el("select", { id: `${role}-${mode}`, disabled: true, dataset: { mode, role } }, picker);
      el("option", { text: "加载中…", value: "" }, select);
      el("p", { className: "hint", text: `${labels[role]} hint` }, field);
      el("p", { id: `err-${role}-${mode}`, className: "err", hidden: true }, field);
    }

    const foot = el("div", { className: "mode-foot" }, section);
    const opts = el("details", { id: `opts-${mode}`, className: "opts", hidden: mode === "fusion" }, foot);
    const summary = el("summary", { id: `opts-sum-${mode}` }, opts);
    el("span", { className: "opts-title", text: "工作流选项" }, summary);
    el("span", { id: `opts-values-${mode}`, className: "opts-values" }, summary);
    const body = el("div", { className: "opts-body" }, opts);
    if (mode === "swarm") {
      const workersField = el("div", { className: "field" }, body);
      el("label", { className: "flabel", text: "最大并发", htmlFor: "opt-swarm-maxWorkers" }, workersField);
      el("input", { id: "opt-swarm-maxWorkers", className: "num", type: "number", disabled: true, dataset: { mode: "swarm", option: "maxWorkers" } }, workersField);
      el("p", { className: "hint", text: "1–4，默认 3" }, workersField);
      el("p", { id: "err-maxWorkers-swarm", className: "err", hidden: true }, workersField);
      const verifierField = el("div", { className: "field" }, body);
      el("label", { className: "flabel", text: "验证者模型", htmlFor: "opt-swarm-verifierModel" }, verifierField);
      const picker = el("span", { className: "picker" }, verifierField);
      const verifier = el("select", { id: "opt-swarm-verifierModel", disabled: true, dataset: { mode: "swarm", option: "verifierModel" } }, picker);
      el("option", { text: "（同工人）", value: "" }, verifier);
      el("p", { className: "hint", text: "留空则与工人相同" }, verifierField);
      el("p", { id: "err-verifierModel-swarm", className: "err", hidden: true }, verifierField);
    }
    if (mode === "advisor") {
      const modeField = el("div", { className: "field" }, body);
      el("label", { className: "flabel", text: "咨询方式", htmlFor: "opt-advisor-mode" }, modeField);
      const modeSelect = el("select", { id: "opt-advisor-mode", disabled: true, dataset: { mode: "advisor", option: "mode" } }, modeField);
      el("option", { text: "按需", value: "on_demand" }, modeSelect);
      el("option", { text: "定期", value: "proactive" }, modeSelect);
      el("p", { id: "err-mode-advisor", className: "err", hidden: true }, modeField);
      const stepsField = el("div", { className: "field" }, body);
      el("label", { className: "flabel", text: "每 N 步审阅一次", htmlFor: "opt-advisor-reviewEverySteps" }, stepsField);
      el("input", { id: "opt-advisor-reviewEverySteps", className: "num", type: "number", disabled: true, dataset: { mode: "advisor", option: "reviewEverySteps" } }, stepsField);
      el("p", { className: "hint", text: "1–50，默认 10；仅「定期」使用" }, stepsField);
      el("p", { id: "err-reviewEverySteps-advisor", className: "err", hidden: true }, stepsField);
    }
    el("button", { id: `clear-${mode}`, className: "clear", text: "清空此模式", disabled: true, dataset: { mode } }, foot);
  }

  const foot = el("footer", { id: "foot", className: "foot" }, root);
  const dirty = el("p", { id: "dirty", className: "dirty" }, foot);
  el("span", { className: "dirty-glyph", text: "◐" }, dirty);
  el("span", { id: "dirty-modes" }, dirty);
  const actions = el("div", { id: "actions", className: "actions" }, foot);
  el("button", { id: "discard", text: "放弃更改", hidden: true }, actions);
  el("button", { id: "save", className: "primary", text: "保存 Weave 模式", attrs: { "aria-disabled": "true" } }, actions);
  const confirm = el("div", { id: "confirm", className: "confirm", hidden: true }, foot);
  el("p", { id: "confirm-text", className: "confirm-text", text: "放弃所有未保存的更改，并从 pairs.json 重新读取？" }, confirm);
  el("button", { id: "confirm-keep", text: "保留更改" }, confirm);
  el("button", { id: "confirm-discard", text: "放弃并重新读取" }, confirm);
  el("p", { id: "status", className: "status", attrs: { role: "status", "aria-live": "polite" } }, foot);

  const notes = el("details", { id: "notes", className: "notes" }, root);
  el("summary", { id: "notes-sum", text: "说明" }, notes);
  el("p", { text: "省钱：Lead、协调者、主模型选强模型；Sidekick、工人、顾问选便宜得多的模型。" }, notes);
  el("p", { text: "更改先记在本页，点「保存 Weave 模式」才写入。保存后下一条请求生效，进行中的请求沿用原设置，不重启 Magpie。" }, notes);
  el("p", { text: "停用或未配置的模式不会注册；还在用旧调用 id 的请求会收到明确的报错，提示改用哪个 id。" }, notes);
  el("p", { text: "没有独立的上下文压缩模型：压缩由客户端按声明的上下文上限驱动。" }, notes);

  return { root, nodes };
}

/**
 * Run panel.js in a vm with just enough DOM and bridge to render the cards.
 * Any <script> the panel injects (models.js / pairs.js) FAILS to load; tests
 * that want a catalog or a feed preset the respective global instead. The
 * fake setTimeout fires on a microtask so the retry backoffs settle fast, and
 * fake clearTimeout actually cancels. `ready` / `optionsGet` let tests hold
 * the bridge handshake or hydration pending; `bridge: false` runs the panel
 * with no `window.magpie` at all.
 */
export function runPanel({
  provider,
  options = {},
  models,
  feed,
  control,
  controlPage = false,
  fetchImpl,
  service,
  locationHref = "http://127.0.0.1:3425/weave",
  locationHash = "",
  ready = Promise.resolve(),
  optionsGet,
  optionsSet,
  setTimeoutRunner,
  bridge = true,
  height = 0,
  resizeObserver,
  requestAnimationFrame,
  controlToken = "a".repeat(64),
  controlReturnUrl = "http://127.0.0.1:3425/weave",
  dateNow,
  crypto: sandboxCrypto,
  scriptLoader,
  reduced = false,
  weaveCopy,
  theme,
  copy = true,
  metas,
} = {}) {
  const env = {
    document: null,
    activeNode: null,
    active() {
      return this.activeNode;
    },
    setActive(node) {
      if (this.activeNode === node) return;
      if (this.activeNode) this.activeNode.focused = false;
      this.activeNode = node;
      if (node) node.focused = true;
    },
  };
  const { root, nodes: builtNodes } = buildPanelDom(env);
  // panel.js swaps selects for text inputs (replaceWith keeps the id, changes
  // the node): resolve ids LIVE against the tree so neither panel.js nor the
  // tests can hold a stale element.
  const resolveById = (id) => walk(root, (n) => n.id === id)[0] ?? null;
  const nodes = {
    get: resolveById,
    has: (id) => resolveById(id) !== null,
    raw: builtNodes,
  };
  const calls = { get: 0, set: [], fetch: [], copy: [] };
  const messages = [];
  const scripts = [];
  const windowHandlers = {};
  const heightNow = typeof height === "function" ? height : () => height;
  const timers = new Map();
  let timerSeq = 0;
  const fakeSetTimeout = (fn) => {
    const id = ++timerSeq;
    timers.set(id, fn);
    Promise.resolve().then(() => {
      const pending = timers.get(id);
      if (!pending) return;
      timers.delete(id);
      pending();
    });
    return id;
  };
  const fakeClearTimeout = (id) => {
    timers.delete(id);
  };

  const documentElement = makeNodeFactory(env)("");
  documentElement.tagName = "HTML";
  documentElement.getBoundingClientRect = () => ({ height: heightNow(), width: 0, top: 0, left: 0, right: 0, bottom: 0 });
  if (weaveCopy !== undefined) documentElement.dataset.weaveCopy = weaveCopy;
  const body = makeNodeFactory(env)("");
  body.tagName = "BODY";
  const selection = {
    ranges: [],
    removeAllRanges() {
      this.ranges = [];
    },
    addRange(range) {
      this.ranges.push(range);
    },
  };

  const document = {
    readyState: "complete",
    documentElement,
    body,
    getElementById: (id) => resolveById(id),
    querySelector: (selector) => {
      const match = /^meta\[name="([^"]+)"\]$/.exec(String(selector));
      if (!match) return null;
      const table = metas || (controlPage ? { "fusion-control-page": "true", "fusion-token": controlToken } : {});
      const content = table[match[1]];
      return content === undefined ? null : { content };
    },
    createElement: (tag) => {
      const created = makeNodeFactory(env)("");
      created.tagName = String(tag).toUpperCase();
      return created;
    },
    createRange: () => ({
      node: null,
      selectNodeContents(target) {
        this.node = target;
      },
    }),
    head: {
      appendChild(child) {
        scripts.push(child);
        if (typeof scriptLoader === "function") {
          Promise.resolve().then(() => scriptLoader(child, sandbox));
        } else if (typeof child.onerror === "function") {
          Promise.resolve().then(() => child.onerror(new Error("404")));
        }
      },
    },
  };
  Object.defineProperty(document, "activeElement", {
    get: () => env.active() ?? body,
  });
  env.document = document;
  env.setActive(body);
  body.appendChild(root);

  const mediaState = { reduced: Boolean(reduced) };
  const sandbox = {
    document,
    parent: {
      postMessage(message, target) {
        messages.push({ message, target });
      },
    },
    addEventListener(type, fn) {
      (windowHandlers[type] ??= []).push(fn);
    },
    setTimeout: typeof setTimeoutRunner === "function" ? setTimeoutRunner : fakeSetTimeout,
    clearTimeout: typeof setTimeoutRunner === "function" ? clearTimeout : fakeClearTimeout,
    matchMedia: (query) => {
      const media = String(query);
      return {
        media,
        matches: media.includes("prefers-reduced-motion") ? mediaState.reduced : false,
        addEventListener() {},
        removeEventListener() {},
        addListener() {},
        removeListener() {},
      };
    },
    getSelection: () => selection,
    console,
    location: { href: locationHref, hash: locationHash },
    fetch: async (path, init) => {
      calls.fetch.push({ path, init });
      if (typeof fetchImpl === "function") return fetchImpl(path, init);
      throw new Error("unexpected fetch");
    },
  };
  if (resizeObserver) sandbox.ResizeObserver = resizeObserver;
  if (typeof requestAnimationFrame === "function") sandbox.requestAnimationFrame = requestAnimationFrame;
  if (typeof dateNow === "function") sandbox.Date = { now: dateNow };
  if (sandboxCrypto !== undefined) sandbox.crypto = sandboxCrypto;
  if (bridge) {
    sandbox.magpie = {
      ready,
      context: { provider },
      ...(theme === undefined ? {} : { theme }),
      ...(service === undefined ? {} : { service }),
      options: {
        async get() {
          calls.get += 1;
          if (typeof optionsGet === "function") return optionsGet();
          return { ...options };
        },
        async set(next) {
          calls.set.push(next);
          if (typeof optionsSet === "function") return optionsSet(next);
        },
      },
    };
    if (copy === true) {
      sandbox.magpie.copy = (text) => {
        calls.copy.push(text);
      };
    } else if (typeof copy === "function") {
      sandbox.magpie.copy = (text) => {
        calls.copy.push(text);
        copy(text);
      };
    }
  }
  if (models) sandbox.MAGPIE_FUSION_MODELS = models;
  if (feed) sandbox.MAGPIE_FUSION_PAIRS = feed;
  if (control) sandbox.MAGPIE_FUSION_CONTROL = control;
  if (controlPage) {
    sandbox.FUSION_CONTROL_PAGE = true;
    sandbox.FUSION_TOKEN = controlToken;
    sandbox.FUSION_RETURN_URL = controlReturnUrl;
  }
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(PANEL_JS, sandbox, { filename: "panel.js" });
  return {
    nodes,
    calls,
    sandbox,
    messages,
    windowHandlers,
    documentElement,
    body,
    root,
    scripts,
    selection,
    mediaState,
    postFromParent(data) {
      for (const fn of windowHandlers.message ?? []) fn({ source: sandbox.parent, data });
    },
    activeElement: () => env.active() ?? body,
  };
}

export async function settle(rounds = 40) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

export function walk(node, pred, out = []) {
  if (!node) return out;
  if (pred(node)) out.push(node);
  for (const child of node.children || []) walk(child, pred, out);
  return out;
}

/** A JSON clone of a captured payload: the panel builds objects in the vm
 *  realm, whose prototypes differ from the test realm's and would fail
 *  deepStrictEqual despite identical content. */
export const plainClone = (value) => JSON.parse(JSON.stringify(value));

/** A promise a test can resolve later (deferred bridge/fetch responses). */
export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Direct handlers: buttons/switches/summaries bind on themselves. */
export const click = (node) => {
  for (const fn of node.handlers.click ?? []) fn({ target: node });
};

/** Delegated handlers: change/input/click fire on the mode section. */
export const fire = (nodes, mode, type, target) => {
  for (const fn of nodes.get(`mode-${mode}`).handlers[type] ?? []) fn({ target });
};

export const fireKey = (node, key) => {
  for (const fn of node.handlers.keydown ?? []) fn({ key, target: node });
};

export const chipStateOf = (nodes, mode) => nodes.get(`chip-${mode}`).dataset.chip;
export const chipTextOf = (nodes, mode) => walk(nodes.get(`chip-${mode}`), (n) => n.className === "chip-text")[0]?.textContent;

export const CATALOG = [
  { id: "dumate/kimi-k31", name: "Kimi K3.1", context: 1_000_000 },
  { id: "dumate/kimi-k3", name: "Kimi K3", context: 1_048_576 },
  { id: "glm/glm-5.3", name: "GLM 5.3", context: 131_072 },
  { id: "workbuddy/hy4flash", name: "Hy4 flash", context: 960_000 },
];
export const LEAD = "dumate/kimi-k31";
export const WORKER = "workbuddy/hy4flash";
