// A fake DOM + Magpie bridge for the 0.23 Swarm panel tests (panel.js runs in
// a node:vm context against this). Unlike the 0.22 harness this builds only
// the panel.html static skeleton (#app/#banner/#hint/#status/#park): the
// whole ledger is panel-built through createElement, so the harness must
// support the real query machinery the panel relies on — compound selectors
// (tag/.class/[attr]/[attr="v"], descendant space), classList, closest/
// matches (":open" stubbed false), createElementNS, Option, event bubbling,
// document.activeElement with focus()/blur() and a selection stub for the
// copy fallback. The bridge answers ready/context/options.get/set/copy; the
// fake setTimeout fires on a microtask so backoffs and holds settle fast.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

export const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const PANEL_HTML = fs.readFileSync(path.join(PLUGIN_DIR, "panel.html"), "utf8");
export const PANEL_JS = fs.readFileSync(path.join(PLUGIN_DIR, "panel.js"), "utf8");

/** Lift one top-level `var NAME = <array/object literal>;` out of the panel
 *  source by bracket matching — the same counter trick as the parity gate's
 *  liftFunction; the MODES/OPT literals hold only plain data, no brackets
 *  inside their strings. Lives here so the parity and write tests share the
 *  one bracket matcher instead of copying it per file. */
export function liftVarLiteral(name) {
  const marker = `var ${name} = `;
  const start = PANEL_JS.indexOf(marker);
  assert.ok(start >= 0, `panel.js declares var ${name}`);
  const first = start + marker.length;
  const open = PANEL_JS[first];
  const close = open === "[" ? "]" : open === "{" ? "}" : null;
  assert.ok(close, `var ${name} starts an array or object literal`);
  let depth = 0;
  for (let i = first; i < PANEL_JS.length; i += 1) {
    if (PANEL_JS[i] === open) depth += 1;
    else if (PANEL_JS[i] === close) {
      depth -= 1;
      if (depth === 0) return vm.runInNewContext(`(${PANEL_JS.slice(first, i + 1)})`, {}, { filename: "panel.js (literal)" });
    }
  }
  assert.fail(`var ${name} literal never closes`);
}

const MODES = ["swarm"];

// ---- minimal selector engine: tag, .class, [attr], [attr="value"], descendant space ----
function parseSelector(selector) {
  return String(selector)
    .trim()
    .split(/\s+/)
    .map((compound) => {
      const simple = { tag: "", classes: [], attrs: [] };
      const re = /(^[A-Za-z][A-Za-z0-9]*)|\.([A-Za-z0-9_-]+)|\[([A-Za-z0-9_-]+)(?:="([^"]*)")?\]/g;
      let m;
      while ((m = re.exec(compound))) {
        if (m[1]) simple.tag = m[1].toUpperCase();
        else if (m[2]) simple.classes.push(m[2]);
        else if (m[3]) simple.attrs.push([m[3], m[4]]);
      }
      return simple;
    });
}

function matchSimple(node, simple) {
  if (!node || node.nodeType !== 1 && !node.tagName) return false;
  if (simple.tag && node.tagName !== simple.tag) return false;
  for (const cls of simple.classes) {
    if (!node.classList.contains(cls)) return false;
  }
  for (const [name, value] of simple.attrs) {
    if (!node.hasAttribute(name)) return false;
    if (value !== undefined && node.getAttribute(name) !== value) return false;
  }
  return true;
}

function matchSelector(node, selector) {
  const parts = parseSelector(selector);
  if (!matchSimple(node, parts[parts.length - 1])) return false;
  let ancestor = node.parentNode;
  for (let i = parts.length - 2; i >= 0; i -= 1) {
    while (ancestor && !matchSimple(ancestor, parts[i])) ancestor = ancestor.parentNode;
    if (!ancestor) return false;
    ancestor = ancestor.parentNode;
  }
  return true;
}

function queryAll(root, selector, out = []) {
  if (!root) return out;
  for (const child of root.children || []) {
    if (matchSelector(child, selector)) out.push(child);
    queryAll(child, selector, out);
  }
  return out;
}

export function walk(node, pred, out = []) {
  if (!node) return out;
  if (pred(node)) out.push(node);
  for (const child of node.children || []) walk(child, pred, out);
  return out;
}

/**
 * A fake node with the DOM behaviours the panel actually relies on: a live
 * child list, parent links, classList, dataset and attributes. `textContent`
 * is a real accessor — assigning it drops the children, like the DOM.
 * `hidden`/`disabled` are accessors too: flipping one on the focused node
 * hands focus back to <body>.
 */
function makeNodeFactory(env) {
  return function fakeNode(id) {
    let text = "";
    let hiddenValue = false;
    let disabledValue = false;
    const node = {
      id,
      nodeType: 1,
      tagName: "",
      tabIndex: 0,
      className: "",
      value: "",
      title: "",
      type: "",
      src: "",
      placeholder: "",
      spellcheck: false,
      autocomplete: "",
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
      get classList() {
        const split = () => String(node.className).split(/\s+/).filter(Boolean);
        return {
          add(...cs) {
            const set = new Set(split());
            for (const c of cs) set.add(c);
            node.className = [...set].join(" ");
          },
          remove(...cs) {
            node.className = split().filter((c) => !cs.includes(c)).join(" ");
          },
          contains(c) {
            return split().includes(c);
          },
          toggle(c) {
            if (split().includes(c)) {
              this.remove(c);
              return false;
            }
            this.add(c);
            return true;
          },
        };
      },
      focus() {
        if (node.disabled || node.hidden) return;
        env.setActive(node);
      },
      blur() {
        if (env.active() === node) env.setActive(env.document.body);
      },
      select() {},
      scrollIntoView() {},
      appendChild(child) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = node;
        node.children.push(child);
        return child;
      },
      insertBefore(child, reference) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = node;
        const index = reference ? node.children.indexOf(reference) : -1;
        if (index === -1) node.children.push(child);
        else node.children.splice(index, 0, child);
        return child;
      },
      removeChild(child) {
        const index = node.children.indexOf(child);
        if (index >= 0) node.children.splice(index, 1);
        child.parentNode = null;
        return child;
      },
      remove() {
        if (node.parentNode) node.parentNode.removeChild(node);
      },
      contains(other) {
        let cur = other;
        while (cur) {
          if (cur === node) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      matches(selector) {
        if (String(selector) === ":open") return false; // the stub: headless has no picker
        return matchSelector(node, selector);
      },
      closest(selector) {
        let cur = node;
        while (cur && cur.tagName) {
          if (matchSelector(cur, selector)) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      querySelector(selector) {
        return queryAll(node, selector)[0] ?? null;
      },
      querySelectorAll(selector) {
        return queryAll(node, selector);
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
      get offsetWidth() {
        return 0;
      },
      get firstChild() {
        return node.children[0] ?? null;
      },
      get firstElementChild() {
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
      get() {
        const kids = node.children.map((child) => child.textContent).join("");
        return node.children.length ? kids : text;
      },
      set(value) {
        text = String(value ?? "");
        for (const child of [...node.children]) node.removeChild(child);
      },
    });
    Object.defineProperty(node, "hidden", {
      enumerable: true,
      get: () => hiddenValue,
      set(value) {
        hiddenValue = Boolean(value);
        if (hiddenValue && env.active() === node) env.setActive(env.document.body);
      },
    });
    Object.defineProperty(node, "disabled", {
      enumerable: true,
      get: () => disabledValue,
      set(value) {
        disabledValue = Boolean(value);
        if (disabledValue && env.active() === node) env.setActive(env.document.body);
      },
    });
    return node;
  };
}

/** Bubble an event from target up the parent chain, the way the panel's
 *  delegated listeners (table pointerover/focusin, app click/keydown) expect. */
export function dispatch(target, type, event = {}) {
  const e = {
    target,
    key: event.key,
    preventDefault() {
      this.defaultPrevented = true;
    },
    ...event,
  };
  let cur = target;
  while (cur) {
    for (const fn of cur.handlers?.[type] ?? []) fn(e);
    cur = cur.parentNode;
  }
  return e;
}

function buildSkeleton(env) {
  const node = makeNodeFactory(env);
  const el = (tag, { id = "", className = "", hidden = false, attrs = {} } = {}, parent = null) => {
    const created = node(id);
    created.tagName = tag.toUpperCase();
    created.className = className;
    created.hidden = hidden;
    for (const [key, val] of Object.entries(attrs)) created.setAttribute(key, val);
    if (parent) parent.appendChild(created);
    return created;
  };
  const app = el("main", { id: "app", className: "wrap", attrs: { lang: "zh-CN", "aria-label": "Swarm 模式" } });
  el("div", { id: "banner", hidden: true }, app);
  el("p", { id: "hint", className: "hint", hidden: true }, app);
  el("p", { id: "status", attrs: { role: "status", "aria-live": "polite" } }, app);
  const park = el("div", { id: "park", hidden: true });
  return { app, park };
}

/**
 * Run panel.js in a vm with just enough DOM and bridge to render the ledger.
 * A <script> the panel injects (models.js) resolves through `models`: an
 * array makes the catalog load; undefined/null fails every attempt (the
 * retry backoff then lands in no-catalog). `ready` / `optionsGet` let tests
 * hold or fail the handshake / hydration; `bridge: false` runs the panel
 * with no `window.magpie` at all. `clock` (a {value} ref in ms) replaces
 * Date.now for cooldown assertions. `update` serves `.generated/update.js`
 * (window.MAGPIE_SWARM_UPDATE = <object>); absent/undefined is a 404. `open`
 * controls the magpie.open spy (default true; false omits the bridge method).
 */
export function runPanel({
  provider = { id: "swarm", name: "Swarm" },
  options = {},
  models,
  receipts,
  update,
  ready = Promise.resolve(),
  optionsGet,
  optionsSet,
  copy = true,
  open = true,
  bridge = true,
  clock,
  scriptLoader,
} = {}) {
  const env = {
    document: null,
    activeNode: null,
    active() {
      return this.activeNode;
    },
    setActive(node) {
      if (this.activeNode === node) return;
      const previous = this.activeNode;
      this.activeNode = node;
      // Leaving a text field fires blur on it (the typer commits on blur);
      // real focus events then bubble focusout/focusin.
      if (previous && previous !== node && (previous.tagName === "INPUT" || previous.tagName === "TEXTAREA" || (previous.classList && previous.classList.contains("typer")))) {
        dispatch(previous, "blur");
      }
      if (previous) dispatch(previous, "focusout");
      if (node) dispatch(node, "focusin");
    },
  };
  const { app, park } = buildSkeleton(env);
  const resolveById = (id) => walk(body, (n) => n.id === id)[0] ?? null;
  const nodes = {
    get: resolveById,
    app,
    park,
  };
  let storedOptions = JSON.parse(JSON.stringify(options));
  const calls = { get: 0, set: [], copy: [], open: [] };
  const scripts = [];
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
    createElement: (tag) => {
      const created = makeNodeFactory(env)("");
      created.tagName = String(tag).toUpperCase();
      return created;
    },
    createElementNS: (_ns, tag) => {
      const created = makeNodeFactory(env)("");
      created.tagName = String(tag).toUpperCase();
      return created;
    },
    createTextNode: (text) => {
      const created = makeNodeFactory(env)("");
      created.nodeType = 3;
      created.tagName = "";
      created.textContent = text;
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
        const src = String(child.src ?? "");
        scripts.push(src);
        const receiptMatch = /receipt-([a-z]+)\.js/.exec(src);
        if (receiptMatch) {
          const mode = receiptMatch[1];
          const data = receipts && Object.prototype.hasOwnProperty.call(receipts, mode) ? receipts[mode] : undefined;
          Promise.resolve().then(() => {
            if (data !== undefined && data !== null) {
              sandbox[`MAGPIE_SWARM_RECEIPT_${mode.toUpperCase()}`] = data;
              if (typeof child.onload === "function") child.onload();
            } else if (typeof child.onerror === "function") {
              child.onerror(new Error("404"));
            }
          });
        } else if (/update\.js/.test(src)) {
          Promise.resolve().then(() => {
            if (update !== undefined && update !== null) {
              sandbox.MAGPIE_SWARM_UPDATE = update;
              if (typeof child.onload === "function") child.onload();
            } else if (typeof child.onerror === "function") {
              child.onerror(new Error("404"));
            }
          });
        } else if (typeof scriptLoader === "function") {
          Promise.resolve().then(() => scriptLoader(child, sandbox));
        } else if (models !== undefined && models !== null) {
          Promise.resolve().then(() => {
            sandbox.MAGPIE_SWARM_MODELS = models;
            if (typeof child.onload === "function") child.onload();
          });
        } else {
          Promise.resolve().then(() => {
            if (typeof child.onerror === "function") child.onerror(new Error("404"));
          });
        }
        return child;
      },
    },
  };
  Object.defineProperty(document, "activeElement", {
    get: () => env.active() ?? body,
  });
  env.document = document;
  env.setActive(body);
  body.appendChild(app);
  body.appendChild(park);

  const sandbox = {
    document,
    addEventListener() {},
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    getSelection: () => selection,
    console,
    Option: function Option(text, value) {
      const created = makeNodeFactory(env)("");
      created.tagName = "OPTION";
      created.textContent = text;
      created.value = value;
      return created;
    },
  };
  if (clock) {
    // A full Date constructor with `now` overridden: a snapshot's `new Date(iso)`
    // must still parse (the panel renders receipts under a frozen clock too).
    const RealDate = Date;
    const FakeDate = function (value) {
      return value === undefined ? new RealDate(clock.value) : new RealDate(value);
    };
    FakeDate.now = () => clock.value;
    FakeDate.parse = RealDate.parse;
    FakeDate.UTC = RealDate.UTC;
    sandbox.Date = FakeDate;
  }
  if (bridge) {
    sandbox.magpie = {
      ready,
      context: { provider },
      options: {
        async get() {
          calls.get += 1;
          if (typeof optionsGet === "function") return optionsGet();
          return JSON.parse(JSON.stringify(storedOptions));
        },
        async set(next) {
          calls.set.push(JSON.parse(JSON.stringify(next)));
          if (typeof optionsSet === "function") return optionsSet(next);
          storedOptions = JSON.parse(JSON.stringify(next));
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
    if (open === true) {
      sandbox.magpie.open = (url) => {
        calls.open.push(url);
      };
    } else if (typeof open === "function") {
      sandbox.magpie.open = (url) => {
        calls.open.push(url);
        open(url);
      };
    }
  }
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(PANEL_JS, sandbox, { filename: "panel.js" });
  return {
    nodes,
    calls,
    sandbox,
    document,
    documentElement,
    body,
    selection,
    storedOptions: () => storedOptions,
    activeElement: () => env.active() ?? body,
    scripts,
  };
}

export async function settle(rounds = 40) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** Direct handlers + bubbling: click/fire dispatch through the ancestors. */
export const click = (node) => dispatch(node, "click");
export const pointerOver = (node) => dispatch(node, "pointerover");
export const focusIn = (node) => {
  node.focus();
};
export const fireKey = (node, key) => dispatch(node, "keydown", { key });
export const fireChange = (node) => dispatch(node, "change");

/** A JSON clone of a captured payload: the panel builds objects in the vm
 *  realm, whose prototypes differ from the test realm's and would fail
 *  deepStrictEqual despite identical content. */
export const plainClone = (value) => JSON.parse(JSON.stringify(value));

/** A promise a test can resolve later (deferred bridge responses). */
export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// ---- ledger accessors shared by the panel test files ------------------------

export function cellOf(env, mode, k) {
  return walk(env.body, (n) => n.tagName === "TD" && n.getAttribute("data-mode") === mode && n.getAttribute("data-k") === k)[0] ?? null;
}
export function headOf(env, mode) {
  return walk(env.body, (n) => n.tagName === "TH" && n.getAttribute("data-mode") === mode && n.getAttribute("data-k") === "hd")[0] ?? null;
}
export function roamOf(env) {
  return walk(env.body, (n) => n.classList && n.classList.contains("roam"))[0] ?? null;
}
export function armCell(env, mode, k) {
  const cell = cellOf(env, mode, k);
  pointerOver(cell.querySelector(".v"));
  return cell;
}
export function choose(env, value) {
  const roam = roamOf(env);
  roam.value = value;
  fireChange(roam);
}
export function applyButtonOf(env, mode) {
  return walk(headOf(env, mode), (n) => n.getAttribute && n.getAttribute("data-act") === "apply")[0] ?? null;
}
export function applyTo(env, mode) {
  click(applyButtonOf(env, mode));
}
/** The visible second step of 清空: the confirm / cancel buttons of the arm row. */
export function confirmClearButtonOf(env, mode) {
  return walk(env.body, (n) => n.getAttribute && n.getAttribute("data-act") === "confirm-clear" && n.getAttribute("data-mode") === mode)[0] ?? null;
}
export function cancelClearButtonOf(env, mode) {
  return walk(env.body, (n) => n.getAttribute && n.getAttribute("data-act") === "cancel-clear" && n.getAttribute("data-mode") === mode)[0] ?? null;
}
export function confirmFollowButtonOf(env, mode) {
  return walk(env.body, (n) => n.getAttribute && n.getAttribute("data-act") === "confirm-follow" && n.getAttribute("data-mode") === mode)[0] ?? null;
}
export function noteTextOf(env, mode) {
  return cellOf(env, mode, "nt").textContent;
}
export function receiptsElOf(env) {
  return env.nodes.get("receipts");
}
export function receiptRowOf(env, mode) {
  const root = receiptsElOf(env);
  if (!root) return null;
  return walk(root, (n) => n.getAttribute && n.getAttribute("data-mode") === mode)[0] ?? null;
}
export function updatesElOf(env) {
  return walk(env.nodes.app, (n) => n.tagName === "SECTION" && n.getAttribute("aria-label") === "更新说明")[0] ?? null;
}
export function updatesHeaderOf(env) {
  const root = updatesElOf(env);
  if (!root) return null;
  return walk(root, (n) => n.classList && n.classList.contains("upd-hd"))[0] ?? null;
}
export function updatesBodyOf(env) {
  const root = updatesElOf(env);
  if (!root) return null;
  return walk(root, (n) => n.classList && n.classList.contains("upd-body"))[0] ?? null;
}
export function updatesOpenButtonOf(env) {
  const root = updatesElOf(env);
  if (!root) return null;
  return walk(root, (n) => n.getAttribute && n.getAttribute("data-act") === "open-release")[0] ?? null;
}

export const CATALOG = [
  { id: "dumate/kimi-k31", provider: "dumate", model: "kimi-k31", name: "Kimi K3.1", context: 1_000_000, output: 1_000_000, input: ["text", "image", "video"] },
  { id: "dumate/kimi-k3", provider: "dumate", model: "kimi-k3", name: "Kimi K3", context: 1_048_576, output: 65_536, input: ["text", "image", "video"] },
  { id: "glm/glm-5.3", provider: "glm", model: "glm-5.3", name: "GLM 5.3", context: 131_072, output: 32_768, input: ["text"] },
  { id: "workbuddy/hy4flash", provider: "workbuddy", model: "hy4flash", name: "Hy4 flash", context: 960_000, output: 128_000, input: ["text"] },
  { id: "group/opus-anywhere", provider: "group", model: "opus-anywhere", name: "Opus Anywhere", context: 0, output: 0, input: ["text"] },
];
export const LEAD = "dumate/kimi-k31";
export const WORKER = "workbuddy/hy4flash";
export { MODES };
