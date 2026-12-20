// gateway/plugin/panel.js — the Weave mode panel: three fixed mode cards.
//
// Apache-2.0. Original to this repository.
//
// Launcher mode (panel.html inside Magpie): the bridge authorizes the Weave
// provider first, then .generated/control.js sends the iframe to the loopback
// control service. The bootstrap URL carries `#weave-theme=<base64url JSON>`
// ({v, dark, wall, copy, tokens}) so the control page can paint the host theme
// before its first frame; the bridge cannot reach that page. Magpie's sandbox
// has no fetch, so the launcher never calls the service itself. Legacy mode is
// the fallback only when hot mode is not active and the service is unavailable.
//
// Control-page mode (window.FUSION_CONTROL_PAGE = true, set by the service
// HTML's session script): bypass the bridge, hydrate from GET ./state, save
// through POST ./pairs with the meta token + expectedRevision. A 401 locks the
// page (the host rotated its token: reopen from Magpie); a 409 keeps the local
// drafts and refetches only the authoritative baseline. Theme changes arrive
// as `{magpie:1, event:"theme"}` messages from the parent; copy goes through a
// `text.copy` request when the host flagged copy support (data-weave-copy).
//
// The state model is one slot per mode: state.slots[mode] = {present, enabled,
// lead, worker, workflowOptions, loaded, errorFields}, compared against
// state.baseline[mode] (the persisted pair for that mode id, if any). Card
// status is derived: 未配置 / 草稿 / 已保存 / 停用 / 错误 / 加载中 / 不可用.
// The pair payload keeps the 0.21 round-trip rules: an untouched slot passes
// its loaded pair through verbatim (hand names, CLI limits, failover policy);
// toggling 启用 copies the loaded pair; `enabled:false` is sent only for a
// disabled mode. Pair ids are fixed (id === workflow) and never rendered from
// pairs.json: the call id is always weave/<mode>.
//
// 🔴 Magpie draws a `provider`-slot panel in EVERY saved provider's editor,
// while the options written here belong to the Weave plugin. init() checks the
// editor's provider id first: any other provider gets a one-line note and no
// writable control, and save() refuses — a panel opened in, say, DuMate's
// editor can never re-route Weave.
(() => {
  "use strict";

  globalThis.FUSION_CONTROL_PAGE = globalThis.FUSION_CONTROL_PAGE === true ||
    Boolean(document.querySelector && document.querySelector('meta[name="fusion-control-page"]')?.content === "true");

  // The runtime artifacts live in .generated/: a dot-prefixed directory the
  // host's pathsStamp walk skips (yetone/magpie#7198), so feed writes no
  // longer restart the host. page.go serves dot-prefixed segments fine.
  const MODELS_SRC = "./.generated/models.js";
  const PAIRS_SRC = "./.generated/pairs.js";
  const CONTROL_SRC = "./.generated/control.js";
  const CONTROL_MODELS_SRC = "./ui/models.js";
  // The host writes models.js/pairs.js shortly after start, so the first open
  // can race it. Retry with backoff: five attempts in total, ~5 s of waiting.
  const RETRY_DELAYS_MS = [250, 750, 1500, 2500];
  const OPEN_TIMEOUT_MS = 4000;
  const COPY_TIMEOUT_MS = 3000;
  const COPY_HOLD_MS = 1600;
  const WEAVE_PROVIDER = "weave";
  const LEGACY_PROVIDER = "fusion";
  const ROUTING_GROUP_PROVIDERS = ["group", "auto"];
  // One fixed card per workflow; the pair id is the workflow id.
  const MODES = ["fusion", "swarm", "advisor"];
  const WORKFLOW_DISPLAY_NAMES = { fusion: "Fusion", swarm: "Swarm", advisor: "Advisor" };
  const WORKFLOW_LABELS = {
    fusion: { lead: "Lead", worker: "Sidekick" },
    swarm: { lead: "协调者", worker: "工人" },
    advisor: { lead: "主模型", worker: "顾问" },
  };
  // Mirrors pairs.mjs WORKFLOW_OPTION_SPECS: unknown fields are dropped and
  // integers/enums are clamped/validated the same way the pairs layer will.
  const WORKFLOW_OPTION_SPECS = {
    fusion: { maxVerifierSteps: { kind: "int", min: 1, max: 64 } },
    swarm: {
      maxWorkers: { kind: "int", min: 1, max: 4 },
      verifierMode: { kind: "enum", values: ["auto", "off"] },
      verifierModel: { kind: "model" },
      maxWorkerSteps: { kind: "int", min: 1, max: 150 },
      maxReverify: { kind: "int", min: 0, max: 5 },
      maxReworkRounds: { kind: "int", min: 0, max: 10 },
      maxCoordinatorSteps: { kind: "int", min: 1, max: 200 },
    },
    advisor: {
      mode: { kind: "enum", values: ["on_demand", "proactive"] },
      reviewEverySteps: { kind: "int", min: 1, max: 50 },
      autoOnFailures: { kind: "int", min: 0, max: 10 },
      maxConsultations: { kind: "int", min: 0, max: 999 },
      advisorTimeoutMs: { kind: "int", min: 10000, max: 600000 },
      maxAdviceChars: { kind: "int", min: 500, max: 20000 },
      maxSnapshotChars: { kind: "int", min: 20000, max: 500000 },
      maxDeliveryReviews: { kind: "int", min: 0, max: 5 },
      maxMainSteps: { kind: "int", min: 1, max: 200 },
    },
  };
  // The option fields each card exposes, in tab/error order.
  const OPTION_FIELDS = {
    fusion: [],
    swarm: ["maxWorkers", "verifierModel"],
    advisor: ["mode", "reviewEverySteps"],
  };
  const OPTION_DEFAULTS = { maxWorkers: 3, reviewEverySteps: 10 };
  const CHIP_TEXTS = {
    loading: "加载中",
    unconfigured: "未配置",
    draft: "草稿",
    saved: "已保存",
    disabled: "停用",
    error: "错误",
    unavailable: "不可用",
  };
  const THEME_TOKEN_KEYS = [
    "bg", "card", "fg", "fg-2", "muted", "faint", "line", "accent",
    "accent-soft", "accent-fg", "green", "red", "amber", "font", "code", "pane",
  ];
  const FOREIGN_PROVIDER_NOTE = "此面板只管理 Weave 供应商的模式。";
  const DEAD_TOKEN_BANNER = "控制令牌已失效，本页不能再保存；未保存的更改会丢失。";
  const SERVICE_DOWN_BANNER = "Weave 控制服务未就绪，暂时不能保存。请稍后重新打开本页。";
  const SAVE_LOCKED_BANNER = "pairs.json 未能读取，保存已锁定，以免覆盖文件。请重试或重启 Magpie。";
  const LOADING_STATUS = "正在读取 Weave 模式与模型清单…";
  const OPENING_STATUS = "正在打开 Weave 编辑器…";
  const NO_CATALOG_STATUS = "模型清单还没生成，已改为手填：provider/model 或路由组名，例如 dumate/kimi-k31。";
  const SAVING_STATUS = "正在保存…";

  const els = {};
  /** mode -> the card's element refs (markup is static; refs are bound once). */
  const views = {};
  const pendingCopies = new Map();
  const state = {
    options: {},
    foreign: false,
    usingTextInputs: false,
    slots: {},
    baseline: {},
    baselineSig: "",
    source: null, // legacy: "options" | "feed" | "missing"
    saveLocked: false, // the 双缺 lock: saving would blind-shadow pairs.json
    unavailable: false, // bridge/handshake/service-down: cards show 不可用
    deadToken: false, // the control token was rotated/401: nothing here may write
    phase: "authorizing", // "authorizing" | "loading" | "ready" | "error"
    phaseReason: "",
    editVersion: 0, // bumped on every user-visible slot mutation
    saving: false,
    discarding: false,
    confirmOpen: false,
    requireModels: false,
    retryVisible: false,
    loadSeq: 0,
    catalog: null,
    controlMode: false,
    control: null,
    token: "",
    returnUrl: "",
    revision: null,
    opening: false,
    openTimer: 0,
    banner: null,
    migrationShown: false,
    copySeq: 0,
    revealed: false,
    slotsLoaded: false,
    lastPostedSize: 0,
  };
  for (const mode of MODES) {
    state.slots[mode] = emptySlot(mode);
    state.baseline[mode] = { present: false, enabled: false, pair: null };
  }

  function emptySlot(mode) {
    return { mode, present: false, enabled: false, lead: "", worker: "", workflowOptions: {}, loaded: null, errorFields: {} };
  }

  // Transactional readiness: nothing writable is enabled until the page has
  // finished authorizing and hydrating its slots. Every disabled state derives
  // from these predicates so a stale control can never outlive its phase.
  const isReady = () => state.phase === "ready";
  const baseWritable = () => isReady() && !state.foreign && !state.deadToken && !state.unavailable && !hotError();
  const hotError = () => Boolean(state.controlMode && state.control && state.control.error);
  const slotsEditable = () => baseWritable() && !state.confirmOpen;
  const canSave = () => baseWritable() && !state.confirmOpen && !state.saveLocked && !state.saving && !state.discarding;

  const byId = (id) => document.getElementById(id);

  function messageOf(err) {
    if (!err) return "未知错误";
    return String(err.message || err);
  }

  function hasClass(node, name) {
    return String(node.className || "").split(/\s+/).includes(name);
  }
  function addClass(node, name) {
    if (!node || hasClass(node, name)) return;
    node.className = `${String(node.className || "").trim()} ${name}`.trim();
  }
  function removeClass(node, name) {
    if (!node) return;
    node.className = String(node.className || "").split(/\s+/).filter((part) => part && part !== name).join(" ");
  }

  function reducedMotion() {
    try {
      return typeof window.matchMedia === "function" &&
        Boolean(window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    } catch {
      return false;
    }
  }

  function walk(node, pred, out = []) {
    if (!node) return out;
    if (pred(node)) out.push(node);
    for (const child of node.children || []) walk(child, pred, out);
    return out;
  }

  function setStatus(text) {
    if (els.status) els.status.textContent = text || "";
  }

  function focusElement(element) {
    if (!element) return;
    if (typeof element.scrollIntoView === "function") {
      try { element.scrollIntoView({ block: "nearest", inline: "nearest" }); } catch { /* older engines */ }
    }
    if (typeof element.focus === "function") {
      try { element.focus({ preventScroll: true }); }
      catch { try { element.focus(); } catch { /* unfocusable */ } }
    }
  }

  // ---- theme ---------------------------------------------------------------

  /** Pure-JS base64url (no btoa/TextEncoder dependency in the panel sandbox). */
  function base64UrlEncode(text) {
    const binary = unescape(encodeURIComponent(text));
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let out = "";
    for (let i = 0; i < binary.length; i += 3) {
      const a = binary.charCodeAt(i);
      const b = binary.charCodeAt(i + 1);
      const c = binary.charCodeAt(i + 2);
      out += alphabet[a >> 2];
      out += alphabet[((a & 3) << 4) | (Number.isNaN(b) ? 0 : b >> 4)];
      if (!Number.isNaN(b)) out += alphabet[((b & 15) << 2) | (Number.isNaN(c) ? 0 : c >> 6)];
      if (!Number.isNaN(c)) out += alphabet[c & 63];
    }
    return out;
  }

  /**
   * The launcher hands the control page the host theme in the URL fragment
   * (the bridge cannot cross the navigation): {v, dark, wall, copy, tokens}.
   */
  function themeFragment() {
    const api = window.magpie;
    const theme = api && api.theme;
    if (!theme || typeof theme !== "object") return "";
    const tokens = {};
    const source = theme.tokens && typeof theme.tokens === "object" ? theme.tokens : {};
    for (const key of THEME_TOKEN_KEYS) {
      const value = source[key];
      if (typeof value === "string" && value) tokens[key] = value;
    }
    const payload = {
      v: 1,
      dark: theme.dark === true,
      wall: typeof theme.wall === "string" && theme.wall ? theme.wall : Boolean(theme.wall),
      copy: typeof api.copy === "function",
      tokens,
    };
    return `#weave-theme=${base64UrlEncode(JSON.stringify(payload))}`;
  }

  /** Re-apply a parent-pushed theme on the control page. Known keys, strings only. */
  function applyTheme(data) {
    if (!data || typeof data !== "object") return;
    const root = document.documentElement;
    if (typeof data.dark === "boolean") {
      root.dataset.theme = data.dark ? "dark" : "light";
      if (root.style) root.style.colorScheme = data.dark ? "dark" : "light only";
    }
    if (data.wall !== undefined) {
      if (data.wall) root.setAttribute("data-magpie-wall", typeof data.wall === "string" && data.wall ? data.wall : "1");
      else root.removeAttribute("data-magpie-wall");
    }
    if (typeof data.lang === "string" && data.lang) root.lang = data.lang;
    const tokens = data.tokens && typeof data.tokens === "object" ? data.tokens : null;
    if (tokens && root.style && typeof root.style.setProperty === "function") {
      for (const key of THEME_TOKEN_KEYS) {
        const value = tokens[key];
        if (typeof value === "string" && value) root.style.setProperty(`--magpie-${key}`, value);
      }
    }
  }

  function onWindowMessage(event) {
    if (!event || event.source !== window.parent) return;
    const data = event.data;
    if (!data || typeof data !== "object" || data.magpie !== 1) return;
    if (data.event === "theme") {
      applyTheme(data.data);
      return;
    }
    if (typeof data.id === "string" && pendingCopies.has(data.id)) {
      const settle = pendingCopies.get(data.id);
      pendingCopies.delete(data.id);
      settle(!data.error);
    }
  }

  // ---- copy ----------------------------------------------------------------

  function selectCallId(mode) {
    const node = els.callid ? els.callid[mode] : null;
    if (!node) return;
    try {
      const selection = typeof window.getSelection === "function" ? window.getSelection() : null;
      if (selection && typeof document.createRange === "function") {
        const range = document.createRange();
        range.selectNodeContents(node);
        selection.removeAllRanges();
        selection.addRange(range);
      }
    } catch { /* selection is best-effort */ }
  }

  function showCopied(mode, id) {
    const view = views[mode];
    if (!view) return;
    if (view.copyLabel) view.copyLabel.textContent = "已复制";
    if (!reducedMotion()) addClass(view.copy, "done");
    setStatus(`已复制 ${id}`);
    clearTimeout(view.copyTimer);
    view.copyTimer = setTimeout(() => {
      if (view.copyLabel) view.copyLabel.textContent = "复制";
      removeClass(view.copy, "done");
    }, COPY_HOLD_MS);
  }

  function copyCallId(mode) {
    const id = `weave/${mode}`;
    if (!state.controlMode) {
      const api = window.magpie;
      if (api && typeof api.copy === "function") {
        try {
          // Synchronous inside the click handler: the host needs the gesture.
          api.copy(id);
          showCopied(mode, id);
          return;
        } catch { /* fall through to the selection fallback */ }
      }
      selectCallId(mode);
      setStatus(api && typeof api.copy === "function"
        ? `无法写入剪贴板，已选中 ${id}，请手动复制`
        : `已选中 ${id}，按 Ctrl+C（Mac 为 ⌘C）复制`);
      return;
    }
    const root = document.documentElement;
    if (root.dataset.weaveCopy === "1" && window.parent && typeof window.parent.postMessage === "function") {
      const requestId = `weave-copy-${state.copySeq += 1}`;
      const timer = setTimeout(() => {
        if (pendingCopies.delete(requestId)) {
          selectCallId(mode);
          setStatus(`无法写入剪贴板，已选中 ${id}，请手动复制`);
        }
      }, COPY_TIMEOUT_MS);
      pendingCopies.set(requestId, (ok) => {
        clearTimeout(timer);
        if (ok) showCopied(mode, id);
        else {
          selectCallId(mode);
          setStatus(`无法写入剪贴板，已选中 ${id}，请手动复制`);
        }
      });
      window.parent.postMessage({ magpie: 1, id: requestId, method: "text.copy", params: { text: id } }, "*");
      return;
    }
    selectCallId(mode);
    setStatus(`已选中 ${id}，按 Ctrl+C（Mac 为 ⌘C）复制`);
  }

  // ---- sizing (control page only; the bridge sizes the launcher itself) ----

  function postSize() {
    const root = document.documentElement;
    if (!root || typeof root.getBoundingClientRect !== "function") return;
    const measured = Number(root.getBoundingClientRect().height);
    if (!Number.isFinite(measured) || measured <= 0) return;
    const height = Math.min(2400, Math.ceil(measured));
    if (height === state.lastPostedSize) return;
    state.lastPostedSize = height;
    parent.postMessage({ magpie: 1, method: "size", params: { height } }, "*");
  }

  function observeSize() {
    const ResizeObserverCtor = globalThis.ResizeObserver;
    if (typeof ResizeObserverCtor !== "function") return;
    let scheduled = false;
    const schedule = () => {
      if (scheduled) return;
      scheduled = true;
      const run = () => {
        scheduled = false;
        postSize();
      };
      if (typeof globalThis.requestAnimationFrame === "function") globalThis.requestAnimationFrame(run);
      else setTimeout(run, 0);
    };
    const observer = new ResizeObserverCtor(schedule);
    observer.observe(document.documentElement);
    if (document.body) observer.observe(document.body);
  }

  // ---- catalog / feeds -------------------------------------------------------

  /** "960000" -> "960K", "1048576" -> "1.0M"; empty for an unknown context. */
  function formatContext(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return "";
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
    if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
    return String(n);
  }

  /** Splits provider/model at the first "/", or null. */
  function splitId(id) {
    const raw = typeof id === "string" ? id.trim() : "";
    const cut = raw.indexOf("/");
    if (cut <= 0 || cut === raw.length - 1) return null;
    const provider = raw.slice(0, cut).trim();
    const model = raw.slice(cut + 1).trim();
    return provider && model ? { provider, model, id: `${provider}/${model}` } : null;
  }

  /** A routable model ref: provider/model or a bare routing-group name/id. */
  function isModelRef(value) {
    const raw = typeof value === "string" ? value.trim() : "";
    if (!raw) return false;
    return Boolean(splitId(raw)) || !raw.includes("/");
  }

  /** The provider segment of a ref; a bare ref is its own segment. */
  function providerSegmentOf(value) {
    const raw = typeof value === "string" ? value.trim() : "";
    const cut = raw.indexOf("/");
    return cut > 0 ? raw.slice(0, cut).trim() : raw;
  }

  /** True when a ref routes back to this plugin (weave/... or legacy fusion/...). */
  function isSelfModelRef(value) {
    const raw = typeof value === "string" ? value.trim() : "";
    if (!raw) return false;
    if (raw.includes("/")) {
      const segment = providerSegmentOf(raw).toLowerCase();
      return segment === WEAVE_PROVIDER || segment === LEGACY_PROVIDER;
    }
    let bare = raw;
    if (bare.endsWith("[1m]")) bare = bare.slice(0, -4).trim();
    bare = bare.replace(/:(none|minimal|low|medium|high|xhigh|max|off)$/i, "").trim();
    const segment = bare.toLowerCase();
    return segment === WEAVE_PROVIDER || segment === LEGACY_PROVIDER;
  }

  function isRoutingGroupModel(model) {
    const provider = String(model && model.provider ? model.provider : "").toLowerCase();
    return ROUTING_GROUP_PROVIDERS.includes(provider);
  }

  /** "dumate/kimi-k31" -> "kimi-k31", bare group name -> itself. */
  function shortNameOf(id) {
    const raw = typeof id === "string" ? id.trim() : "";
    const split = splitId(raw);
    if (split) return split.model;
    return raw && !raw.includes("/") ? raw : "";
  }

  /** Trust nothing from the generated file beyond what the panel needs. */
  function normalizeCatalog(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const entry of raw) {
      const split = splitId(entry && entry.id);
      if (!split || split.provider.toLowerCase() === WEAVE_PROVIDER || split.provider.toLowerCase() === LEGACY_PROVIDER || seen.has(split.id)) continue;
      seen.add(split.id);
      out.push({
        id: split.id,
        provider: split.provider,
        model: split.model,
        name: typeof entry.name === "string" ? entry.name.trim() : "",
        context: Number(entry.context) || 0,
      });
    }
    return out;
  }

  /** Append a <script src>; rejects when the browser could not load it. */
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = src;
      script.onload = () => {
        script.remove();
        resolve();
      };
      script.onerror = () => {
        script.remove();
        reject(new Error(`无法加载 ${src}`));
      };
      document.head.appendChild(script);
    });
  }

  /**
   * models.js, or null. The first open can race the host's write (the file is
   * generated shortly after start): retry with backoff (five attempts, ~5 s),
   * then give up and let the caller fall back to text inputs. `force` drops a
   * cached catalog first — 重新读取 must actually refetch the file.
   */
  async function loadCatalog({ force = false } = {}) {
    if (force) {
      try { window.MAGPIE_FUSION_MODELS = undefined; } catch { /* read-only global */ }
    }
    if (Array.isArray(window.MAGPIE_FUSION_MODELS)) return normalizeCatalog(window.MAGPIE_FUSION_MODELS);
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt - 1]));
      try {
        // Cache-bust every attempt: a stale catalog would hide models the user
        // just saved and name them from yesterday's list.
        await loadScript(state.controlMode ? `${CONTROL_MODELS_SRC}?t=${Date.now()}` : `${MODELS_SRC}?t=${Date.now()}`);
      } catch {
        continue;
      }
      if (Array.isArray(window.MAGPIE_FUSION_MODELS)) return normalizeCatalog(window.MAGPIE_FUSION_MODELS);
    }
    return null;
  }

  /** pairs.js, or null: the host-side mirror of the resolved pair list. */
  async function loadPairsFeed() {
    if (Array.isArray(window.MAGPIE_FUSION_PAIRS)) return window.MAGPIE_FUSION_PAIRS;
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt - 1]));
      try {
        await loadScript(`${PAIRS_SRC}?t=${Date.now()}`);
      } catch {
        continue;
      }
      if (Array.isArray(window.MAGPIE_FUSION_PAIRS)) return window.MAGPIE_FUSION_PAIRS;
    }
    return null;
  }

  /** Host-written launcher metadata; absent means the legacy fallback. */
  async function loadControlMetadata() {
    if (window.MAGPIE_FUSION_CONTROL && typeof window.MAGPIE_FUSION_CONTROL === "object") {
      return window.MAGPIE_FUSION_CONTROL;
    }
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt - 1]));
      try {
        await loadScript(`${CONTROL_SRC}?t=${Date.now()}`);
      } catch {
        continue;
      }
      if (window.MAGPIE_FUSION_CONTROL && typeof window.MAGPIE_FUSION_CONTROL === "object") {
        return window.MAGPIE_FUSION_CONTROL;
      }
    }
    return null;
  }

  /**
   * Each catalog instance gets one monotonic version from a WeakMap. Selects
   * remember only that number and their small per-render decorations — never
   * a concatenated copy of the whole catalog in every DOM attribute.
   */
  const catalogKeys = new WeakMap();
  const selectRenderState = new WeakMap();
  let catalogVersion = 0;
  function catalogKey(catalog) {
    let key = catalogKeys.get(catalog);
    if (!key) {
      const ids = new Set();
      for (const model of catalog) ids.add(model.id);
      key = { ids, version: ++catalogVersion };
      catalogKeys.set(catalog, key);
    }
    return key;
  }

  /**
   * optgroup per provider, routing groups in their own first "路由组" group;
   * option text is the id (+ its context when known). The live <select> is
   * left alone when its catalog version, current value and decorations are
   * unchanged: an open dropdown and keyboard focus survive a re-render.
   */
  function populate(select, catalog, current, { placeholder, keepValue } = {}) {
    const value = typeof current === "string" ? current.trim() : "";
    const key = catalogKey(catalog);
    const label = placeholder ?? "";
    const suffix = keepValue ?? "";
    const prior = selectRenderState.get(select);
    if (prior && prior.catalogVersion === key.version && prior.placeholder === label &&
        prior.keepValue === suffix && prior.value === value) {
      if (select.value !== value) select.value = value;
      return;
    }
    selectRenderState.set(select, { catalogVersion: key.version, placeholder: label, keepValue: suffix, value });
    select.textContent = "";
    if (placeholder !== null && placeholder !== undefined) {
      const blank = document.createElement("option");
      blank.value = "";
      blank.textContent = placeholder;
      select.appendChild(blank);
    }
    const appendOption = (group, model) => {
      const option = document.createElement("option");
      option.value = model.id;
      const context = formatContext(model.context);
      option.textContent = context ? `${model.id} · ${context}` : model.id;
      if (model.name && model.name !== model.model) option.title = model.name;
      group.appendChild(option);
    };
    const routingModels = catalog.filter(isRoutingGroupModel);
    if (routingModels.length) {
      const routingGroup = document.createElement("optgroup");
      routingGroup.label = "路由组";
      select.appendChild(routingGroup);
      for (const model of routingModels) appendOption(routingGroup, model);
    }
    const groups = new Map();
    for (const model of catalog) {
      if (isRoutingGroupModel(model)) continue;
      let group = groups.get(model.provider);
      if (!group) {
        group = document.createElement("optgroup");
        group.label = model.provider;
        groups.set(model.provider, group);
        select.appendChild(group);
      }
      appendOption(group, model);
    }
    if (value && !key.ids.has(value)) {
      const own = document.createElement("option");
      own.value = value;
      own.textContent = keepValue ? `${value}${keepValue}` : value;
      select.appendChild(own);
    }
    select.value = value;
  }

  // ---- validation ------------------------------------------------------------

  /** What is wrong with one side, or "" when it is usable. */
  function validateChoice(value, { required, label } = {}) {
    if (!value) return required ? `请选择${label}` : "";
    if (!isModelRef(value)) return "请用 provider/model 或路由组名，例如 dumate/kimi-k31 或 opus-anywhere";
    if (isSelfModelRef(value)) return "不能选 weave 自身（会递归回本插件）";
    return "";
  }

  /** Swarm verifierModel: empty = same as worker; else a routable ref, not weave. */
  function validateVerifierModel(value) {
    if (value === undefined || value === null) return "";
    if (typeof value !== "string") return "必须是 provider/model 或路由组名字符串";
    const raw = value.trim();
    if (!raw) return "";
    if (!isModelRef(raw)) return "请用 provider/model 或路由组名，例如 dumate/kimi-k31 或 opus-anywhere";
    if (isSelfModelRef(raw)) return "不能选 weave 自身（会递归回本插件）";
    return "";
  }

  function validateIntOption(value, spec) {
    if (value === undefined || value === null || value === "") return "";
    const numeric = typeof value === "number" ? value : Number(String(value).trim());
    if (!Number.isFinite(numeric) || !Number.isInteger(numeric) || numeric < spec.min || numeric > spec.max) {
      return `请输入 ${spec.min}–${spec.max} 的整数`;
    }
    return "";
  }

  /**
   * Recompute one card's field errors. An empty lead is allowed until a save
   * has been attempted (`requireModels`), matching the picker's placeholder;
   * after that, fixing a field clears its message immediately without
   * rebuilding any control.
   */
  function refreshSlotError(mode) {
    const slot = state.slots[mode];
    const labels = WORKFLOW_LABELS[mode];
    const fields = {};
    if (slot.present) {
      const lead = slot.lead.trim();
      const leadProblem = validateChoice(lead, { required: state.requireModels, label: labels.lead });
      if (leadProblem) fields.lead = leadProblem;
      else {
        const worker = slot.worker.trim();
        if (worker) {
          const workerProblem = validateChoice(worker, { required: false, label: labels.worker });
          if (workerProblem) fields.worker = workerProblem;
        }
      }
      const options = isPlainObject(slot.workflowOptions) ? slot.workflowOptions : {};
      if (mode === "swarm") {
        const workersProblem = validateIntOption(options.maxWorkers, WORKFLOW_OPTION_SPECS.swarm.maxWorkers);
        if (workersProblem) fields.maxWorkers = workersProblem;
        const verifierProblem = validateVerifierModel(options.verifierModel);
        if (verifierProblem) fields.verifierModel = verifierProblem;
      } else if (mode === "advisor") {
        const stepsProblem = validateIntOption(options.reviewEverySteps, WORKFLOW_OPTION_SPECS.advisor.reviewEverySteps);
        if (stepsProblem) fields.reviewEverySteps = stepsProblem;
      }
    }
    slot.errorFields = fields;
    return fields;
  }

  function refreshAllSlotErrors() {
    for (const mode of MODES) refreshSlotError(mode);
  }

  function slotErrorCount(mode) {
    return Object.keys(state.slots[mode].errorFields || {}).length;
  }

  // ---- slot model --------------------------------------------------------------

  function isPlainObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }

  function sameOptions(a, b) {
    if (!isPlainObject(a) || !isPlainObject(b)) return false;
    const ak = Object.keys(a).sort();
    const bk = Object.keys(b).sort();
    return ak.length === bk.length && ak.every((key, index) => key === bk[index] && a[key] === b[key]);
  }

  /** Valid workflow enum member, else fusion (the rendering/emission fallback). */
  function normalizeWorkflowValue(value) {
    const raw = typeof value === "string" ? value.trim() : "";
    return MODES.includes(raw) ? raw : "fusion";
  }

  /**
   * Mirror of pairs.mjs normalizeWorkflowOptions: keep only the workflow's
   * known keys, clamp integers, validate enums and verifierModel ids.
   */
  function normalizeWorkflowOptions(workflow, raw) {
    const wf = MODES.includes(workflow) ? workflow : "fusion";
    if (!isPlainObject(raw)) return {};
    const spec = WORKFLOW_OPTION_SPECS[wf];
    const out = {};
    for (const key of Object.keys(spec)) {
      if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
      const field = spec[key];
      const value = raw[key];
      if (value === undefined || value === null) continue;
      if (field.kind === "int") {
        const numeric = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value.trim()) : NaN;
        if (!Number.isFinite(numeric)) continue;
        out[key] = Math.min(field.max, Math.max(field.min, Math.round(numeric)));
      } else if (field.kind === "enum") {
        const candidate = typeof value === "string" ? value.trim() : "";
        if (!field.values.includes(candidate)) continue;
        out[key] = candidate;
      } else if (field.kind === "model") {
        const candidate = typeof value === "string" ? value.trim() : "";
        if (!candidate || !isModelRef(candidate) || isSelfModelRef(candidate)) continue;
        out[key] = candidate;
      }
    }
    return out;
  }

  /** The options one slot would save: normalized, plus the 按需 advisor drops
   *  reviewEverySteps (the hint says it is used only by 定期). */
  function draftOptionsFor(mode, workflowOptions) {
    const out = normalizeWorkflowOptions(mode, workflowOptions);
    if (mode === "advisor" && out.mode !== "proactive") delete out.reviewEverySteps;
    return out;
  }

  /**
   * One slot as it would be saved. An untouched slot passes the loaded object
   * through VERBATIM (CLI limits, failover policy) with only the enabled flag
   * adjusted; toggling 启用 copies the loaded pair. id and workflow are fixed
   * to the mode; `enabled:false` is sent only when disabled. The display name
   * is backend-computed (0.22): a legacy hand-written `name` never leaks into
   * a save, so every path strips it.
   */
  function pairForSlot(slot) {
    const mode = slot.mode;
    const lead = slot.lead.trim();
    const worker = slot.worker.trim() || lead; // Sidekick 空 = 同 Lead
    const workflowOptions = draftOptionsFor(mode, slot.workflowOptions);
    const hasOptions = Object.keys(workflowOptions).length > 0;
    const loaded = slot.loaded;
    const applyEnabled = (pair) => {
      const next = { ...pair };
      delete next.name;
      if (slot.enabled) delete next.enabled;
      else next.enabled = false;
      return next;
    };
    if (loaded && typeof loaded === "object" && !Array.isArray(loaded)) {
      const loadedLead = typeof loaded.lead === "string" ? loaded.lead.trim() : "";
      const loadedWorkerRaw = typeof loaded.worker === "string" ? loaded.worker.trim() : "";
      const loadedWorker = loadedWorkerRaw || loadedLead;
      const loadedWorkflow = normalizeWorkflowValue(loaded.workflow);
      const slotOptionsEmpty = isPlainObject(slot.workflowOptions) && Object.keys(slot.workflowOptions).length === 0;
      const loadedOptionsMissing = !isPlainObject(loaded.workflowOptions) || Object.keys(loaded.workflowOptions).length === 0;
      const sameRawOptions = loadedOptionsMissing
        ? slotOptionsEmpty
        : isPlainObject(slot.workflowOptions) && sameOptions(slot.workflowOptions, loaded.workflowOptions);
      // An untouched slot passes its ORIGINAL object through: unknown
      // workflow options and policy fields included (never `name`).
      if (lead === loadedLead && worker === loadedWorker && loadedWorkflow === mode && sameRawOptions) {
        return applyEnabled(loaded);
      }
      const next = { id: mode, lead, worker };
      if (mode !== "fusion") next.workflow = mode;
      if (hasOptions) next.workflowOptions = workflowOptions;
      if (lead === loadedLead) {
        // The limits describe the LEAD, and it did not change: a worker-only
        // swap must not lose a CLI-set limit.
        if (loaded.contextLimit !== undefined) next.contextLimit = loaded.contextLimit;
        if (loaded.outputLimit !== undefined) next.outputLimit = loaded.outputLimit;
      }
      // Failover/loop policy is not model identity: it survives any edit.
      if (Array.isArray(loaded.leadFallbacks)) next.leadFallbacks = loaded.leadFallbacks;
      if (loaded.leadTimeoutMs !== undefined) next.leadTimeoutMs = loaded.leadTimeoutMs;
      if (loaded.maxLeadSteps !== undefined) next.maxLeadSteps = loaded.maxLeadSteps;
      if (loaded.leadCooldownMs !== undefined) next.leadCooldownMs = loaded.leadCooldownMs;
      if (loaded.leadContextBudgetBytes !== undefined) next.leadContextBudgetBytes = loaded.leadContextBudgetBytes;
      if (Array.isArray(loaded.leadTools)) next.leadTools = loaded.leadTools;
      if (Array.isArray(loaded.workerTools)) next.workerTools = loaded.workerTools;
      if (loaded.clientLabel !== undefined) next.clientLabel = loaded.clientLabel;
      return applyEnabled(next);
    }
    // A brand-new pair: NO contextLimit — the runtime resolver declares the
    // Lead's catalog window, never a panel-derived one.
    const next = { id: mode, lead, worker };
    if (mode !== "fusion") next.workflow = mode;
    if (hasOptions) next.workflowOptions = workflowOptions;
    return applyEnabled(next);
  }

  /** ≤3 pairs in fixed fusion/swarm/advisor order, only the configured slots. */
  function payloadPairs() {
    const out = [];
    for (const mode of MODES) {
      const slot = state.slots[mode];
      if (!slot.present) continue;
      out.push(pairForSlot(slot));
    }
    return out;
  }

  /** The no-op signature of a pair list: roles/options/enabled only — never
   *  contextLimit (catalog drift must not restart the host on its own). */
  function pairSignatureEntry(pair) {
    const workflow = normalizeWorkflowValue(pair?.workflow);
    const lead = typeof pair?.lead === "string" ? pair.lead.trim() : "";
    const worker = typeof pair?.worker === "string" ? pair.worker.trim() : "";
    return {
      id: String(pair?.id ?? ""),
      lead,
      worker: worker || lead,
      workflow,
      workflowOptions: normalizeWorkflowOptions(workflow, pair?.workflowOptions),
      enabled: pair?.enabled === false,
    };
  }

  function pairsSignature(pairs) {
    return JSON.stringify((Array.isArray(pairs) ? pairs : []).map(pairSignatureEntry));
  }

  /** Authoritative pairs -> the per-mode baseline. Ids are the workflow ids. */
  function baselineFromPairs(pairs) {
    const baseline = {};
    for (const mode of MODES) baseline[mode] = { present: false, enabled: false, pair: null };
    for (const pair of Array.isArray(pairs) ? pairs : []) {
      if (!pair || typeof pair !== "object" || Array.isArray(pair)) continue;
      const id = typeof pair.id === "string" ? pair.id.trim() : "";
      if (!MODES.includes(id)) continue;
      baseline[id] = { present: true, enabled: pair.enabled !== false, pair };
    }
    return baseline;
  }

  /** One mode's persisted pair -> a fresh draft slot (loaded carried verbatim). */
  function slotFromPair(mode, pair) {
    return {
      mode,
      present: true,
      enabled: pair.enabled !== false,
      lead: typeof pair.lead === "string" ? pair.lead.trim() : "",
      worker: typeof pair.worker === "string" ? pair.worker.trim() : "",
      workflowOptions: isPlainObject(pair.workflowOptions) ? { ...pair.workflowOptions } : {},
      loaded: pair,
      errorFields: {},
    };
  }

  /** Authoritative pairs -> fresh draft slots (loaded pairs carried verbatim). */
  function slotsFromPairs(pairs) {
    const slots = {};
    const baseline = baselineFromPairs(pairs);
    for (const mode of MODES) {
      const entry = baseline[mode];
      slots[mode] = entry.present ? slotFromPair(mode, entry.pair) : emptySlot(mode);
    }
    return slots;
  }

  /** One slot differs from its persisted baseline (unsaved local work). */
  function slotDirty(mode) {
    const slot = state.slots[mode];
    const base = state.baseline[mode];
    if (!slot.present) return base.present;
    if (!base.present) return true;
    return JSON.stringify(pairSignatureEntry(pairForSlot(slot))) !== JSON.stringify(pairSignatureEntry(base.pair));
  }

  function dirtyModes() {
    return MODES.filter(slotDirty);
  }

  function isDirty() {
    return dirtyModes().length > 0;
  }

  // ---- card rendering ----------------------------------------------------------

  /**
   * Card status is derived, never stored: 加载中 while the page works, 不可用
   * for a broken pairs file / dead bridge, then per slot 未配置 / 草稿 /
   * 已保存 / 停用, with 错误 once a field problem exists.
   */
  function chipState(mode) {
    if (hotError() || state.unavailable) return "unavailable";
    // A dead token freezes the page with its last chips: keep deriving them
    // from the loaded slots instead of falling back to 加载中.
    if (state.phase !== "ready" && !(state.deadToken && state.slotsLoaded)) return "loading";
    const slot = state.slots[mode];
    const base = state.baseline[mode];
    if (slotErrorCount(mode) > 0) return "error";
    if (!base.present && !slot.present) return "unconfigured";
    if (slotDirty(mode)) return "draft";
    return base.enabled ? "saved" : "disabled";
  }

  /** The draft chip note: what the pending save will do. */
  function draftNote(mode) {
    const slot = state.slots[mode];
    const base = state.baseline[mode];
    if (base.present && !slot.present) return "保存后清空";
    if (slot.present && slot.enabled && !(base.present && base.enabled)) return "保存后启用";
    if (base.present && base.enabled && slot.present && !slot.enabled) return "保存后停用";
    return "保存后生效";
  }

  /** The rail and the 未注册 tag follow the SAVED state, never the draft. */
  function registeredInBaseline(mode) {
    const base = state.baseline[mode];
    return base.present && base.enabled;
  }

  function pickerPlaceholder(mode, role) {
    const labels = WORKFLOW_LABELS[mode];
    return role === "lead"
      ? `（未设置——请选择 ${labels.lead}）`
      : `（未设置——与 ${labels.lead} 相同）`;
  }

  function pickerValue(slot, role) {
    // The engine uses the lead when the worker is empty: preselect what will
    // actually run, so an empty worker never hides the effective choice.
    return role === "lead" ? slot.lead : slot.worker || slot.lead;
  }

  function makeTextInput() {
    const control = document.createElement("input");
    control.type = "text";
    control.spellcheck = false;
    control.autocomplete = "off";
    control.placeholder = "provider/model 或路由组名";
    return control;
  }

  function swapPicker(mode, role) {
    const view = views[mode];
    const picker = view.pickers[role];
    const wantInput = state.usingTextInputs;
    if (!picker || !picker.control) return;
    if ((picker.kind === "input") === wantInput) return;
    const current = picker.control.value;
    const control = wantInput ? makeTextInput() : document.createElement("select");
    control.id = picker.control.id;
    control.dataset.mode = mode;
    control.dataset.role = role;
    picker.control.replaceWith(control);
    picker.control = control;
    picker.kind = wantInput ? "input" : "select";
    if (wantInput) control.value = current;
  }

  function swapVerifierPicker() {
    const view = views.swarm;
    const wantInput = state.usingTextInputs;
    const control = view.optionControls.verifierModel;
    if (!control) return;
    if ((view.verifierKind === "input") === wantInput) return;
    const current = control.value;
    const next = wantInput ? makeTextInput() : document.createElement("select");
    next.id = control.id;
    next.dataset.mode = "swarm";
    next.dataset.option = "verifierModel";
    control.replaceWith(next);
    view.optionControls.verifierModel = next;
    view.verifierKind = wantInput ? "input" : "select";
    if (wantInput) next.value = current;
  }

  /** Catalog availability decided: swap selects <-> text inputs once. */
  function syncPickerKinds() {
    for (const mode of MODES) {
      swapPicker(mode, "lead");
      swapPicker(mode, "worker");
    }
    swapVerifierPicker();
  }

  function optionSummaryText(mode) {
    const slot = state.slots[mode];
    const options = isPlainObject(slot.workflowOptions) ? slot.workflowOptions : {};
    if (mode === "swarm") {
      const workers = options.maxWorkers ?? OPTION_DEFAULTS.maxWorkers;
      const verifier = typeof options.verifierModel === "string" && options.verifierModel.trim()
        ? `验证者 ${shortNameOf(options.verifierModel)}`
        : "验证者同工人";
      return `并发 ${workers} · ${verifier}`;
    }
    if (mode === "advisor") {
      if (options.mode === "proactive") return `定期 · 每 ${options.reviewEverySteps ?? OPTION_DEFAULTS.reviewEverySteps} 步`;
      return "按需咨询";
    }
    return "";
  }

  const ERROR_GLYPH = "× ";

  /** Bring one card's DOM up to date with its slot (only what changed). */
  function updateSlotView(mode, { syncValues = true, skipControl = null } = {}) {
    const view = views[mode];
    const slot = state.slots[mode];
    const chip = chipState(mode);
    const editable = slotsEditable();

    // Section state, rail and the rail-in animation after a save.
    if (view.section.dataset.state !== chip) view.section.dataset.state = chip;
    const railKey = registeredInBaseline(mode) ? "1" : "0";
    if (view.section.dataset.rail !== railKey) {
      // data-rail is absent on the first render: the rail animates in only
      // when it flips on after that (a fresh save), never on initial paint.
      const hadRailKey = "rail" in view.section.dataset;
      view.section.dataset.rail = railKey;
      if (railKey === "1" && hadRailKey && view.rail) {
        removeClass(view.rail, "rail-in");
        if (view.rail.offsetWidth !== undefined) void view.rail.offsetWidth; // restart the animation
        addClass(view.rail, "rail-in");
      }
    }

    if (view.chip.dataset.chip !== chip) view.chip.dataset.chip = chip;
    if (view.chipText.textContent !== CHIP_TEXTS[chip]) view.chipText.textContent = CHIP_TEXTS[chip];
    let note = "";
    if (chip === "draft") note = draftNote(mode);
    else if (chip === "error") note = `${slotErrorCount(mode)} 处需修正`;
    if (view.chipNote.textContent !== note) view.chipNote.textContent = note;
    view.chipNote.hidden = !note;

    const checked = slot.present && slot.enabled;
    if (view.switchEl.getAttribute("aria-checked") !== String(checked)) {
      view.switchEl.setAttribute("aria-checked", String(checked));
    }
    view.switchEl.disabled = !editable;

    // The 未注册 tag follows the saved state, not the draft.
    view.tag.hidden = registeredInBaseline(mode);

    for (const role of ["lead", "worker"]) {
      const picker = view.pickers[role];
      picker.control.disabled = !editable;
      if (!syncValues || picker.control === skipControl) continue;
      if (picker.kind === "select") {
        populate(picker.control, state.catalog ?? [], pickerValue(slot, role), {
          placeholder: pickerPlaceholder(mode, role),
          keepValue: "（当前值，不在模型清单中）",
        });
      } else if (picker.control.value !== pickerValue(slot, role)) {
        picker.control.value = pickerValue(slot, role);
      }
    }

    const options = isPlainObject(slot.workflowOptions) ? slot.workflowOptions : {};
    const optionValues = {
      mode: options.mode === "proactive" ? "proactive" : "on_demand",
      reviewEverySteps: String(options.reviewEverySteps ?? OPTION_DEFAULTS.reviewEverySteps),
      maxWorkers: String(options.maxWorkers ?? OPTION_DEFAULTS.maxWorkers),
      verifierModel: typeof options.verifierModel === "string" ? options.verifierModel.trim() : "",
    };
    for (const [key, control] of Object.entries(view.optionControls)) {
      control.disabled = !editable || (key === "reviewEverySteps" && optionValues.mode !== "proactive");
      if (!syncValues || control === skipControl) continue;
      if (key === "verifierModel" && view.verifierKind === "select") {
        populate(control, state.catalog ?? [], optionValues.verifierModel, {
          placeholder: "（同工人）",
          keepValue: "（当前值，不在模型清单中）",
        });
      } else if (control.value !== optionValues[key]) {
        control.value = optionValues[key];
      }
    }
    if (view.optsValues) {
      const summary = optionSummaryText(mode);
      if (view.optsValues.textContent !== summary) view.optsValues.textContent = summary;
    }

    // Field errors: 1.5px red border + a × message, linked by aria-describedby.
    const errorFields = slot.errorFields || {};
    for (const [field, errEl] of Object.entries(view.errs)) {
      const message = errorFields[field] || "";
      const text = message ? ERROR_GLYPH + message : "";
      if (errEl.textContent !== text) errEl.textContent = text;
      errEl.hidden = !message;
      const control = field === "lead" || field === "worker"
        ? view.pickers[field].control
        : view.optionControls[field];
      if (control) {
        if (message) {
          control.setAttribute("aria-invalid", "true");
          control.setAttribute("aria-describedby", errEl.id);
        } else {
          control.removeAttribute("aria-invalid");
          control.removeAttribute("aria-describedby");
        }
      }
    }

    view.clear.disabled = !editable || !slot.present;
  }

  function updateFooter() {
    const dirty = dirtyModes();
    const isDirtyNow = dirty.length > 0;
    if (els.dirty) {
      els.dirty.className = isDirtyNow ? "dirty on" : "dirty";
      els.dirtyModes.textContent = dirty.map((mode) => WORKFLOW_DISPLAY_NAMES[mode]).join("、");
    }
    if (els.foot) els.foot.hidden = state.foreign || hotError();
    if (els.actions) els.actions.hidden = state.deadToken || state.confirmOpen;
    if (els.discard) els.discard.hidden = !isDirtyNow || !baseWritable();
    if (els.save) {
      els.save.setAttribute("aria-disabled", String(!canSave()));
      if (state.saving) els.save.setAttribute("aria-busy", "true");
      else els.save.removeAttribute("aria-busy");
      els.save.className = isDirtyNow && canSave() ? "primary primary-on" : "primary";
    }
    if (els.confirm) els.confirm.hidden = !state.confirmOpen;
  }

  function renderBanner() {
    const banner = state.banner;
    els.banner.hidden = !banner;
    if (!banner) {
      els.bannerText.textContent = "";
      els.bannerAction.hidden = true;
      els.reopen.hidden = true;
      return;
    }
    els.banner.dataset.kind = banner.kind || "error";
    els.bannerGlyph.textContent = banner.kind === "info" ? "ℹ" : "×";
    els.bannerText.textContent = banner.text;
    if (banner.action) {
      els.bannerAction.hidden = false;
      els.bannerAction.textContent = banner.actionLabel;
    } else {
      els.bannerAction.hidden = true;
    }
    // Never render a href-less reopen link: it would reload into a spent nonce.
    els.reopen.hidden = !(banner.reopen && state.returnUrl);
    if (!els.reopen.hidden) {
      els.reopen.href = state.returnUrl;
      els.reopen.target = "_self";
    }
  }

  function showBanner(banner) {
    state.banner = banner;
    renderBanner();
  }

  function hideBanner() {
    state.banner = null;
    renderBanner();
  }

  function updateAll() {
    for (const mode of MODES) updateSlotView(mode);
    updateFooter();
    renderBanner();
  }

  // ---- edits -------------------------------------------------------------------

  function denyEditFeedback() {
    if (state.deadToken) setStatus(DEAD_TOKEN_BANNER);
    else if (state.foreign) setStatus(FOREIGN_PROVIDER_NOTE);
    else if (state.confirmOpen) setStatus("请先确认「保留更改」或「放弃并重新读取」。");
    else if (hotError()) setStatus(state.banner && state.banner.text ? state.banner.text : "pairs.json 未能读取，本页暂不能保存。");
    else setStatus("页面尚未就绪，请稍候。");
  }

  function toggleSwitch(mode) {
    if (!slotsEditable()) {
      denyEditFeedback();
      return;
    }
    const slot = state.slots[mode];
    if (!slot.present) {
      slot.present = true;
      slot.enabled = true;
    } else {
      slot.enabled = !slot.enabled;
    }
    state.editVersion += 1;
    refreshSlotError(mode);
    updateSlotView(mode);
    updateFooter();
  }

  function clearSlot(mode) {
    if (!slotsEditable()) {
      denyEditFeedback();
      return;
    }
    const slot = state.slots[mode];
    if (!slot.present) return;
    slot.present = false;
    slot.enabled = false;
    slot.lead = "";
    slot.worker = "";
    slot.workflowOptions = {};
    state.editVersion += 1;
    refreshSlotError(mode);
    updateSlotView(mode);
    updateFooter();
    setStatus(`已清空 ${WORKFLOW_DISPLAY_NAMES[mode]}（保存后生效）`);
  }

  /** change/input inside a card: only the edited card updates, in place. */
  function onSlotEdit(event) {
    const target = event.target;
    if (!target || !target.dataset) return;
    const mode = target.dataset.mode;
    if (!MODES.includes(mode)) return;
    // Synthetic events on a locked panel cannot mutate the slots.
    if (!slotsEditable()) return;
    const slot = state.slots[mode];
    const rawValue = String(target.value ?? "");
    const value = rawValue.trim();
    let changed = false;

    if (target.dataset.role === "lead" && slot.lead !== value) {
      slot.lead = value;
      changed = true;
      // Picking a Lead on a 未配置 card turns its switch on (visible, reversible).
      if (value && !slot.present) {
        slot.present = true;
        slot.enabled = true;
      }
    } else if (target.dataset.role === "worker" && slot.worker !== value) {
      slot.worker = value;
      changed = true;
      if (value && !slot.present) {
        slot.present = true;
        slot.enabled = true;
      }
    } else if (target.dataset.option) {
      const option = target.dataset.option;
      const spec = WORKFLOW_OPTION_SPECS[mode] ? WORKFLOW_OPTION_SPECS[mode][option] : null;
      if (spec) {
        if (!isPlainObject(slot.workflowOptions)) slot.workflowOptions = {};
        const options = slot.workflowOptions;
        if (spec.kind === "int") {
          if (value === "") {
            if (option in options) {
              delete options[option];
              changed = true;
            }
          } else {
            const numeric = Number(rawValue);
            if (Number.isFinite(numeric) && options[option] !== numeric) {
              options[option] = numeric;
              changed = true;
            }
          }
        } else {
          if (value) {
            if (options[option] !== value) {
              options[option] = value;
              changed = true;
            }
          } else if (option in options) {
            delete options[option];
            changed = true;
          }
        }
      }
    }
    if (!changed) return;
    state.editVersion += 1;
    refreshSlotError(mode);
    updateSlotView(mode, { syncValues: false, skipControl: target });
    updateFooter();
  }

  // ---- persistence ---------------------------------------------------------------

  /** Canonical field order for the first-invalid focus: mode order, then fields. */
  function firstInvalidControl() {
    for (const mode of MODES) {
      const fields = state.slots[mode].errorFields || {};
      for (const field of ["lead", "worker", ...OPTION_FIELDS[mode]]) {
        if (!fields[field]) continue;
        const view = views[mode];
        const control = field === "lead" || field === "worker"
          ? view.pickers[field].control
          : view.optionControls[field];
        if (control && !control.disabled) return control;
      }
    }
    return null;
  }

  /**
   * Refresh slot.loaded for slots that are STILL what the finished save
   * posted: an edit that happened while the POST was in flight keeps its own
   * state and its old baseline until the next save.
   */
  function refreshLoadedForSnapshot(snapshot, savedPairs) {
    const savedBaseline = baselineFromPairs(savedPairs);
    for (const mode of MODES) {
      const snap = snapshot.slots[mode];
      const slot = state.slots[mode];
      if (!snap) continue;
      const savedPair = savedBaseline[mode].present ? savedBaseline[mode].pair : null;
      if (slot.present !== snap.present || slot.enabled !== snap.enabled) continue;
      if (slot.lead.trim() !== snap.lead || (slot.worker.trim() || slot.lead.trim()) !== snap.worker) continue;
      if (JSON.stringify(draftOptionsFor(mode, slot.workflowOptions)) !== JSON.stringify(snap.workflowOptions)) continue;
      slot.loaded = savedPair;
    }
  }

  /** A save succeeded: adopt the new baseline without replacing drafts made
   *  while the POST was pending. Returns true when the panel is still dirty. */
  function applySaveSuccess(savedPairs, snapshot, revision) {
    state.baseline = baselineFromPairs(savedPairs);
    state.baselineSig = pairsSignature(savedPairs);
    if (typeof revision === "string") state.revision = revision;
    state.requireModels = false;
    state.confirmOpen = false;
    refreshLoadedForSnapshot(snapshot, savedPairs);
    refreshAllSlotErrors();
    updateAll();
    return isDirty();
  }

  function captureSnapshot(pairs) {
    const slots = {};
    let index = 0;
    for (const mode of MODES) {
      const slot = state.slots[mode];
      slots[mode] = {
        present: slot.present,
        enabled: slot.enabled,
        lead: slot.lead.trim(),
        worker: slot.worker.trim() || slot.lead.trim(),
        workflowOptions: draftOptionsFor(mode, slot.workflowOptions),
        pair: slot.present ? pairs[index] : null,
      };
      if (slot.present) index += 1;
    }
    return { editVersion: state.editVersion, slots };
  }

  function controlHeaders(body) {
    const headers = {};
    if (state.token) headers["X-Fusion-Token"] = state.token;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    return headers;
  }

  async function readControlResponse(response) {
    let data = {};
    try {
      data = await response.json();
    } catch {
      // Non-JSON host/proxy errors still get a useful status below.
    }
    if (!response.ok) {
      const error = new Error(data.error || `HTTP ${response.status}`);
      error.status = response.status;
      error.data = data;
      throw error;
    }
    return data;
  }

  async function fetchControlState() {
    const response = await fetch("./state", {
      headers: controlHeaders(),
      credentials: "omit",
      cache: "no-store",
    });
    return readControlResponse(response);
  }

  /**
   * A 401 means the host rotated its token: this page can never write again,
   * so every writable control stays dead until the page is reopened. Chips
   * keep their last state and drafts stay visible; only a reopen fixes it.
   */
  function lockWritesForDeadToken({ fromUser = false } = {}) {
    state.deadToken = true;
    state.confirmOpen = false;
    state.phase = "error";
    state.phaseReason = "dead_token";
    showBanner({ kind: "error", text: DEAD_TOKEN_BANNER, reopen: true });
    updateAll();
    if (fromUser && !els.reopen.hidden) focusElement(els.reopen);
  }

  function hotErrorBannerText(reason) {
    return `无法读取 Weave 的 pairs.json（${reason}），本页暂不能保存。修好文件后点「重新读取」。`;
  }

  function migrationBannerText(migration) {
    const ids = [];
    const collect = (id) => {
      const value = typeof id === "string" ? id.trim() : "";
      if (value && !MODES.includes(value) && !ids.includes(value)) ids.push(value);
    };
    // dropped entries are {id, workflow, lead}; renamed entries are {from, to}
    // and only the FROM id is retired (the to id is a live mode).
    for (const entry of Array.isArray(migration?.dropped) ? migration.dropped : []) collect(entry && entry.id);
    for (const entry of Array.isArray(migration?.renamed) ? migration.renamed : []) collect(entry && entry.from);
    if (!ids.length) return "";
    return `旧调用 id ${ids.map((id) => `weave/${id}`).join("、")} 已不再可用，请在 Agent 里改用 weave/fusion、weave/swarm、weave/advisor。`;
  }

  function applyControlState(authoritative, { preserveDrafts = false } = {}) {
    const auth = authoritative && typeof authoritative === "object" ? authoritative : {};
    state.revision = typeof auth.revision === "string" ? auth.revision : state.revision;
    const authPairs = Array.isArray(auth.pairs) ? auth.pairs : [];
    state.control = auth;
    if (auth.error) {
      // A broken hot file: cards go 不可用, empty and disabled; only 重新读取
      // or a reopen fixes it. A 409 refetch that lands here keeps the drafts.
      if (!preserveDrafts) {
        state.slots = {};
        for (const mode of MODES) state.slots[mode] = emptySlot(mode);
        state.baseline = baselineFromPairs([]);
        state.baselineSig = pairsSignature([]);
      }
      showBanner({ kind: "error", text: hotErrorBannerText(auth.error), action: "reload", actionLabel: "重新读取", reopen: true });
    } else {
      if (preserveDrafts) {
        // Keep the DIRTY slots verbatim; untouched slots adopt the server's
        // latest table as both their draft and their new baseline. (A slot
        // the user cleared is dirty — its baseline disappeared — and stays.)
        const dirtyByMode = {};
        for (const mode of MODES) dirtyByMode[mode] = slotDirty(mode);
        const nextBaseline = baselineFromPairs(authPairs);
        for (const mode of MODES) {
          if (dirtyByMode[mode]) continue;
          const base = nextBaseline[mode];
          state.slots[mode] = base.present ? slotFromPair(mode, base.pair) : emptySlot(mode);
        }
        state.baseline = nextBaseline;
        state.baselineSig = pairsSignature(authPairs);
      } else {
        state.slots = slotsFromPairs(authPairs);
        state.baseline = baselineFromPairs(authPairs);
        state.baselineSig = pairsSignature(authPairs);
        state.requireModels = false;
        state.confirmOpen = false;
      }
      if (!state.deadToken) {
        const migrationText = !preserveDrafts && !state.migrationShown && auth.migration && auth.migration.pending === true
          ? migrationBannerText(auth.migration)
          : "";
        if (migrationText) {
          state.migrationShown = true;
          showBanner({ kind: "info", text: migrationText });
        } else if (state.banner && (state.banner.action === "reload" || state.banner.action === "retry-load")) {
          hideBanner();
        }
      }
    }
    refreshAllSlotErrors();
    updateAll();
  }

  function launcherServiceBase(control) {
    const service = window.magpie && window.magpie.service;
    if (typeof service === "string" && service) return service.replace(/\/$/, "");
    if (service && typeof service.url === "string" && service.url) return service.url.replace(/\/$/, "");
    if (service && typeof service.baseURL === "string" && service.baseURL) return service.baseURL.replace(/\/$/, "");
    return `http://127.0.0.1:${control.port}`;
  }

  function armOpeningTimer() {
    clearTimeout(state.openTimer);
    const port = state.control && state.control.port;
    state.openTimer = setTimeout(() => {
      if (!state.opening || state.controlMode || state.deadToken || state.foreign) return;
      showBanner({
        kind: "error",
        text: `没能打开 Weave 编辑器（本机 127.0.0.1:${port} 无响应）。`,
        action: "reopen-nav",
        actionLabel: "重试",
      });
    }, OPEN_TIMEOUT_MS);
  }

  async function openControlPage(control) {
    const base = launcherServiceBase(control);
    const bootstrap = typeof control.bootstrapPath === "string" && control.bootstrapPath ? control.bootstrapPath : "/ui/bootstrap";
    const separator = bootstrap.includes("?") ? "&" : "?";
    const target = `${base}${bootstrap}${separator}return=${encodeURIComponent(window.location.href)}${themeFragment()}`;
    state.opening = true;
    state.phase = "loading";
    setStatus(OPENING_STATUS);
    updateAll();
    armOpeningTimer();
    window.location.href = target;
  }

  async function loadControlPage({ preserveDrafts = false, forceCatalog = false, refill = false } = {}) {
    if (!state.controlMode || state.deadToken || state.foreign) return;
    const requestId = ++state.loadSeq;
    if (!preserveDrafts && !refill) {
      state.phase = "loading";
      setStatus(LOADING_STATUS);
      updateAll();
    }
    const catalogPromise = loadCatalog({ force: forceCatalog }).catch(() => null);
    let authoritative;
    try {
      authoritative = await fetchControlState();
    } catch (err) {
      if (requestId !== state.loadSeq) return;
      if (err && err.status === 401) {
        lockWritesForDeadToken({ fromUser: preserveDrafts || refill });
        return;
      }
      if (state.deadToken || state.foreign) return;
      state.phase = state.slotsLoaded ? "ready" : "error";
      showBanner({ kind: "error", text: `读取 Weave 模式失败：${messageOf(err)}。`, action: "retry-load", actionLabel: "重试加载", reopen: true });
      updateAll();
      void catalogPromise;
      return;
    }
    const catalog = await catalogPromise;
    if (requestId !== state.loadSeq) return;
    state.catalog = catalog && catalog.length ? catalog : null;
    state.usingTextInputs = !state.catalog;
    syncPickerKinds();
    applyControlState(authoritative, { preserveDrafts });
    state.slotsLoaded = true;
    state.phase = "ready";
    updateAll();
    if (authoritative && authoritative.error) {
      // The banner carries the explanation and 重新读取.
      setStatus("");
    } else if (refill) {
      setStatus("已从 pairs.json 重新读取。");
    } else if (state.usingTextInputs) {
      setStatus(NO_CATALOG_STATUS);
    } else if (!preserveDrafts) {
      setStatus("");
    }
  }

  async function hydrateLegacy({ refill = false, forceCatalog = false } = {}) {
    const api = window.magpie;
    state.options = (await api.options.get()) || {};
    const optionPairs = Array.isArray(state.options.pairs) && state.options.pairs.length ? state.options.pairs : null;
    const catalogPromise = loadCatalog({ force: forceCatalog });
    const feedPromise = optionPairs ? Promise.resolve(null) : loadPairsFeed();
    const catalog = await catalogPromise;
    const feed = await feedPromise;
    state.catalog = catalog && catalog.length ? catalog : null;
    state.usingTextInputs = !state.catalog;
    syncPickerKinds();

    // Render source priority: options.pairs (the runtime truth) -> the
    // pairs.js feed (the file side) -> an empty panel.
    let pairs;
    if (optionPairs) {
      pairs = optionPairs;
      state.source = "options";
    } else if (Array.isArray(feed)) {
      pairs = feed;
      state.source = "feed";
    } else {
      pairs = [];
      state.source = "missing";
    }
    state.slots = slotsFromPairs(pairs);
    state.baseline = baselineFromPairs(pairs);
    state.baselineSig = pairsSignature(pairs);
    state.requireModels = false;
    state.confirmOpen = false;

    if (state.source === "missing") {
      // Neither channel loaded: writing would pin a table over a pairs.json
      // the panel cannot even see. Lock saving until a retry.
      state.saveLocked = true;
      showBanner({ kind: "error", text: SAVE_LOCKED_BANNER, action: "retry-load", actionLabel: "重试加载" });
    } else {
      state.saveLocked = false;
      if (state.banner && state.banner.action === "retry-load") hideBanner();
    }
    state.slotsLoaded = true;
    state.phase = "ready";
    refreshAllSlotErrors();
    updateAll();
    if (refill && state.source !== "missing") setStatus("已从 pairs.json 重新读取。");
    else if (state.source === "missing") setStatus("");
    else if (state.usingTextInputs) setStatus(NO_CATALOG_STATUS);
    else setStatus("");
  }

  async function save() {
    const api = window.magpie;
    if (!state.controlMode && !api) return;
    if (state.foreign) {
      setStatus(FOREIGN_PROVIDER_NOTE);
      return;
    }
    if (state.deadToken) {
      setStatus(DEAD_TOKEN_BANNER);
      return;
    }
    if (state.confirmOpen) {
      setStatus("请先确认「保留更改」或「放弃并重新读取」。");
      return;
    }
    if (state.saveLocked) {
      setStatus(state.banner && state.banner.text ? state.banner.text : SAVE_LOCKED_BANNER);
      return;
    }
    if (!isReady()) {
      setStatus("页面尚未就绪，请稍候。");
      return;
    }
    if (hotError()) {
      setStatus(state.banner && state.banner.text ? state.banner.text : "pairs.json 未能读取，本页暂不能保存。");
      return;
    }
    if (state.saving) {
      setStatus(SAVING_STATUS);
      return;
    }

    // Validate the whole panel (empty leads are required at save time; fixing
    // a field clears its message live on the next change).
    state.requireModels = true;
    refreshAllSlotErrors();
    const problemCount = MODES.reduce((count, mode) => count + slotErrorCount(mode), 0);
    if (problemCount > 0) {
      updateAll();
      setStatus(`还有 ${problemCount} 处需要修正，已定位到第一处。`);
      const control = firstInvalidControl();
      if (control) focusElement(control);
      return;
    }

    const pairs = payloadPairs();
    if (!state.controlMode && pairs.length === 0) {
      // Legacy options.pairs uses [] as the "fall back to pairs.json" sentinel;
      // refusing here keeps "全部清空并保存" from silently un-shadowing the file.
      setStatus("旧版选项保存至少保留一个模式；三个模式全部清空请直接编辑 pairs.json。");
      return;
    }

    const currentSignature = pairsSignature(pairs);
    // In legacy mode a feed-rendered table always counts as changed: saving
    // moves the truth from pairs.json into options.pairs even when the
    // content is identical (the no-op guard compares against the shadow only).
    if (currentSignature === state.baselineSig && (state.controlMode || state.source === "options")) {
      setStatus("没有更改，未保存。");
      return;
    }

    // Captured before the write: any edit made while the request is in flight
    // is compared against THIS snapshot, never indices.
    const snapshot = captureSnapshot(pairs);

    if (state.controlMode) {
      state.saving = true;
      updateFooter();
      setStatus(SAVING_STATUS);
      try {
        const body = JSON.stringify({ pairs, expectedRevision: state.revision });
        const saved = await readControlResponse(
          await fetch("./pairs", {
            method: "POST",
            headers: controlHeaders(body),
            body,
            credentials: "omit",
            cache: "no-store",
          }),
        );
        const savedPairs = Array.isArray(saved?.pairs) ? saved.pairs : pairs;
        const stillDirty = applySaveSuccess(savedPairs, snapshot, typeof saved?.revision === "string" ? saved.revision : null);
        if (stillDirty) {
          setStatus("已保存提交时的内容；之后的更改仍未保存，请再次保存。");
        } else if (saved && saved.requiresModelRefresh === false) {
          setStatus("已保存，下一条请求生效；调用 id 未变，无需刷新模型列表。");
        } else {
          setStatus("已保存，下一条请求生效。注册的调用 id 有变化，请在本供应商页点「重新获取模型」。");
        }
        // Focus stays on 保存: the button is never disabled mid-flight.
      } catch (err) {
        if (err && err.status === 401) {
          // The token is gone for good: keep the drafts on screen (they are
          // the user's work) but freeze every writable control.
          lockWritesForDeadToken({ fromUser: true });
        } else if (err && err.status === 409) {
          let latest = null;
          let refetchError = null;
          try {
            latest = await fetchControlState();
          } catch (failure) {
            refetchError = failure;
          }
          if (refetchError && refetchError.status === 401) {
            lockWritesForDeadToken({ fromUser: true });
          } else if (refetchError) {
            showBanner({ kind: "error", text: `读取 Weave 模式失败：${messageOf(refetchError)}。`, action: "retry-load", actionLabel: "重试加载", reopen: true });
            setStatus("Weave 模式已在别处修改。你的更改仍保留，请核对后再保存。");
          } else {
            state.loadSeq += 1; // the manual refetch supersedes pending loads
            applyControlState(latest, { preserveDrafts: true });
            setStatus("Weave 模式已在别处修改。你的更改仍保留，请核对后再保存。");
          }
          // Focus stays on 保存.
        } else if (!state.deadToken && !state.foreign) {
          setStatus(`保存失败：${messageOf(err)}。可重试，或返回 Magpie 重新打开。`);
        }
      } finally {
        // A dead token must NOT be re-enabled here: the footer derives its
        // state from the predicates (deadToken keeps the buttons hidden).
        state.saving = false;
        updateFooter();
      }
      return;
    }

    state.saving = true;
    updateFooter();
    setStatus(SAVING_STATUS);
    try {
      // 🔴 the map is replaced wholesale on write: send back everything the
      // host holds, with the pairs table changed and the legacy auto keys
      // cleared so they can never override an explicitly listed pair.
      // get() runs HERE, not at init — another editor may have written since
      // this panel loaded.
      const current = (await api.options.get()) || {};
      await api.options.set({ ...current, pairs, leadModel: "", workerModel: "" });
      state.options.pairs = pairs;
      state.options.leadModel = "";
      state.options.workerModel = "";
      state.source = "options";
      const stillDirty = applySaveSuccess(pairs, snapshot, null);
      if (stillDirty) {
        setStatus("已保存提交时的内容；之后的更改仍未保存，请再次保存。");
      } else {
        setStatus("已保存，Magpie 正在重启 Weave。重启后在本供应商页点「重新获取模型」。");
      }
    } catch (err) {
      const text = messageOf(err);
      if (/429|too many|once a second|at most|频繁/i.test(text)) {
        setStatus("保存太频繁：每秒最多 1 次，请稍后再试。");
      } else {
        setStatus(`保存失败：${text}。可重试，或返回 Magpie 重新打开。`);
      }
    } finally {
      state.saving = false;
      updateFooter();
    }
  }

  // ---- discard ------------------------------------------------------------------

  function requestDiscard() {
    if (!baseWritable()) {
      denyEditFeedback();
      return;
    }
    if (state.saving) {
      setStatus(SAVING_STATUS);
      return;
    }
    if (state.confirmOpen) return;
    if (!isDirty()) return;
    state.confirmOpen = true;
    updateFooter();
    focusElement(els.confirmKeep);
  }

  function keepDrafts() {
    if (!state.confirmOpen) return;
    state.confirmOpen = false;
    updateFooter();
    setStatus("已保留更改。");
    focusElement(els.discard);
  }

  async function performDiscard() {
    if (!state.confirmOpen || !baseWritable() || state.discarding) return;
    state.confirmOpen = false;
    state.discarding = true;
    updateFooter();
    try {
      if (state.controlMode) {
        await loadControlPage({ refill: true, forceCatalog: true });
      } else {
        await hydrateLegacy({ refill: true, forceCatalog: true });
      }
      if (!state.deadToken && isReady()) focusElement(views.fusion.switchEl);
    } catch (err) {
      setStatus(`重新读取失败：${messageOf(err)}`);
    } finally {
      state.discarding = false;
      updateFooter();
    }
  }

  async function runBannerAction() {
    const banner = state.banner;
    if (!banner || !banner.action) return;
    const button = els.bannerAction;
    button.setAttribute("aria-busy", "true");
    try {
      if (banner.action === "reopen-nav") {
        if (state.control) await openControlPage(state.control);
        return;
      }
      // "reload" (hot-file error) and "retry-load" both refetch the state and
      // the catalog; a cached catalog must not short-circuit 重新读取.
      if (state.controlMode) {
        await loadControlPage({ preserveDrafts: banner.action === "retry-load", forceCatalog: true, refill: banner.action === "reload" });
      } else {
        await hydrateLegacy({ refill: true, forceCatalog: true });
      }
      if (!state.banner && isReady() && views.fusion.switchEl && !views.fusion.switchEl.disabled) {
        focusElement(views.fusion.switchEl);
      }
    } finally {
      button.removeAttribute("aria-busy");
    }
  }

  // ---- wiring -------------------------------------------------------------------

  function bind() {
    for (const mode of MODES) {
      const view = views[mode];
      view.section.addEventListener("change", onSlotEdit);
      view.section.addEventListener("input", onSlotEdit);
      view.switchEl.addEventListener("click", () => toggleSwitch(mode));
      view.copy.addEventListener("click", () => copyCallId(mode));
      view.clear.addEventListener("click", () => clearSlot(mode));
    }
    els.save.addEventListener("click", () => {
      save().catch((err) => setStatus(`保存失败：${messageOf(err)}。可重试，或返回 Magpie 重新打开。`));
    });
    els.discard.addEventListener("click", requestDiscard);
    els.confirmKeep.addEventListener("click", keepDrafts);
    els.confirmDiscard.addEventListener("click", () => {
      performDiscard().catch((err) => setStatus(`重新读取失败：${messageOf(err)}`));
    });
    els.confirm.addEventListener("keydown", (event) => {
      if (event && event.key === "Escape") keepDrafts();
    });
    els.bannerAction.addEventListener("click", () => {
      runBannerAction().catch((err) => setStatus(`重新读取失败：${messageOf(err)}`));
    });
    if (state.controlMode) {
      window.addEventListener("message", onWindowMessage);
      observeSize();
    }
  }

  function collectElements() {
    els.panel = byId("panel");
    els.intro = byId("intro");
    els.foreign = byId("foreign");
    els.banner = byId("banner");
    els.bannerGlyph = byId("banner-glyph");
    els.bannerText = byId("banner-text");
    els.bannerAction = byId("banner-action");
    els.reopen = byId("reopen");
    els.modes = byId("modes");
    els.foot = byId("foot");
    els.dirty = byId("dirty");
    els.dirtyModes = byId("dirty-modes");
    els.actions = byId("actions");
    els.discard = byId("discard");
    els.save = byId("save");
    els.status = byId("status");
    els.confirm = byId("confirm");
    els.confirmKeep = byId("confirm-keep");
    els.confirmDiscard = byId("confirm-discard");
    els.notes = byId("notes");
    els.callid = {};
    for (const mode of MODES) {
      const section = byId(`mode-${mode}`);
      const chip = byId(`chip-${mode}`);
      const copy = byId(`copy-${mode}`);
      const optionControls = {};
      for (const field of OPTION_FIELDS[mode]) {
        optionControls[field] = byId(`opt-${mode}-${field}`);
      }
      const errs = {};
      for (const field of ["lead", "worker", ...OPTION_FIELDS[mode]]) {
        errs[field] = byId(`err-${field}-${mode}`);
      }
      views[mode] = {
        section,
        rail: walk(section, (n) => hasClass(n, "rail"))[0],
        chip,
        chipText: walk(chip, (n) => hasClass(n, "chip-text"))[0],
        chipNote: byId(`chip-note-${mode}`),
        switchEl: byId(`switch-${mode}`),
        tag: byId(`tag-${mode}`),
        copy,
        copyLabel: walk(copy, (n) => hasClass(n, "copy-label"))[0],
        copyCheck: walk(copy, (n) => hasClass(n, "copy-check"))[0],
        pickers: {
          lead: { control: byId(`lead-${mode}`), kind: "select" },
          worker: { control: byId(`worker-${mode}`), kind: "select" },
        },
        opts: byId(`opts-${mode}`),
        optsValues: byId(`opts-values-${mode}`),
        optionControls,
        errs,
        clear: byId(`clear-${mode}`),
        verifierKind: "select",
        copyTimer: 0,
      };
      els.callid[mode] = byId(`callid-${mode}`);
    }
  }

  /**
   * Magpie draws this panel in every provider's editor, but it edits the
   * Weave plugin's options. Any other provider gets the note and no writable
   * controls; save() refuses too, so nothing can ever be written from there.
   */
  function showForeignProvider() {
    state.foreign = true;
    state.confirmOpen = false;
    els.foreign.hidden = false;
    els.intro.hidden = true;
    els.modes.hidden = true;
    els.foot.hidden = true;
    els.notes.hidden = true;
    els.banner.hidden = true;
    state.phase = "error";
    state.phaseReason = "foreign";
    setStatus("");
  }

  function revealOnce() {
    if (state.revealed || state.controlMode || !els.panel) return;
    state.revealed = true;
    // Reduced motion: no reveal at all (the CSS reduced block is the fallback
    // for host-level motion settings the page cannot see).
    if (reducedMotion()) return;
    // The launcher plays the one-time reveal; the control page never animates
    // (continuity across the navigation).
    addClass(els.panel, "reveal");
    const raf = typeof globalThis.requestAnimationFrame === "function"
      ? globalThis.requestAnimationFrame
      : (fn) => setTimeout(fn, 0);
    raf(() => addClass(els.panel, "revealed"));
  }

  async function initControlPage() {
    state.controlMode = true;
    state.token = window.FUSION_TOKEN || "";
    state.returnUrl = window.FUSION_RETURN_URL || "";
    const meta = document.querySelector && document.querySelector('meta[name="fusion-token"]');
    if (!state.token && meta && meta.content) state.token = meta.content;
    if (!state.token) {
      lockWritesForDeadToken({ fromUser: false });
      return;
    }
    await loadControlPage();
  }

  async function initLauncher() {
    const api = window.magpie;
    if (!api || typeof api.options?.get !== "function") {
      state.unavailable = true;
      state.phase = "error";
      state.phaseReason = "bridge_missing";
      updateAll();
      setStatus("页面桥接未加载。请在 Magpie 窗口里重新打开本页。");
      return;
    }

    try {
      await api.ready;
    } catch (err) {
      state.unavailable = true;
      state.phase = "error";
      state.phaseReason = "handshake_failed";
      updateAll();
      setStatus(`与 Magpie 握手失败：${messageOf(err)}`);
      return;
    }

    const provider = api.context && api.context.provider;
    // Only the Weave provider's editor may write these options.
    if (!provider || provider.id !== WEAVE_PROVIDER) {
      showForeignProvider();
      return;
    }

    state.phase = "loading";
    setStatus(LOADING_STATUS);
    updateAll();

    const control = await loadControlMetadata();
    state.control = control;
    if (control && control.ready === true) {
      await openControlPage(control);
      return;
    }
    if (control && control.hot === true) {
      state.unavailable = true;
      state.saveLocked = true;
      state.phase = "error";
      state.phaseReason = "hot_unavailable";
      showBanner({ kind: "error", text: SERVICE_DOWN_BANNER });
      updateAll();
      setStatus("");
      return;
    }

    try {
      await hydrateLegacy();
    } catch (err) {
      state.phase = "error";
      state.phaseReason = "options_failed";
      updateAll();
      setStatus(`读取当前组合失败：${messageOf(err)}`);
    }
  }

  async function init() {
    collectElements();
    state.controlMode = globalThis.FUSION_CONTROL_PAGE === true;
    updateAll();
    bind();
    if (state.controlMode) {
      await initControlPage();
      return;
    }
    revealOnce();
    await initLauncher();
  }

  if (document.readyState === "loading") addEventListener("DOMContentLoaded", () => void init());
  else void init();
})();
