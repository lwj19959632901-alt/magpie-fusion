// gateway/plugin/panel.js — the Fusion pair-list manager in two modes.
//
// Apache-2.0. Original to this repository.
//
// Launcher mode (panel.html inside Magpie): the existing bridge
// authorizes the Fusion provider first, then .generated/control.js tells
// the iframe to navigate to the loopback control service. Magpie's sandbox has
// no fetch, so the launcher never calls the service itself. Legacy mode is the
// fallback only when hot mode is not active and the service is unavailable.
//
// Control-page mode (window.FUSION_CONTROL_PAGE = true, set by service HTML's
// session script): bypass the Magpie bridge, initialize from GET /state, save
// through POST /pairs with the meta token + expectedRevision, and reload with
// POST /reset. A 401 means the host rotated its token: reopen from Magpie. A
// 409 keeps the user's unsaved rows and refetches only the authoritative base.
//
// Launcher protocol (magpie's pagebridge.js, served as _magpie/bridge.js):
//   window.magpie.ready            hello resolved; context and theme set
//   window.magpie.context.provider { id, name } of the editor's provider
//   window.magpie.options.get()    the plugin's own options (plugins.json)
//   window.magpie.options.set(o)   !! legacy only; replaces the map wholesale
// A legacy options write restarts the plugin host (one write per second at
// most). Hot saves do not restart it; in-flight requests keep their generation.
//
// The panel is a LIST manager (2026-11-19): one row per pair — Lead select +
// Sidekick select + a delete key — 「＋ 新建组合」 to add one, one
// 「保存组合」 to write the whole table into the plugin option `pairs`.
// A non-empty `pairs` is the runtime source of truth and shadows pairs.json
// (see pairs.mjs); the legacy leadModel/workerModel keys are written
// alongside as the auto row's values for back-compat. `auto` is the default
// lane: its row is always present and never deletable. Deleting every other
// row saves a one-row [auto] list — never an empty array, which would let
// the host write the pairs.json feed back over the option and resurrect the
// rows the user just deleted. The ONLY way back to the file is the explicit
// 「回到 pairs.json」 link, which writes `pairs: []`.
//
// Round-trip losslessness: a row keeps the loaded pair object itself; only a
// lead/worker the user actually changed is rebuilt, mirroring
// applyOptionOverrides — the name is recomputed from the effective roles, a
// lead-changed or brand-new row writes NO contextLimit (the declaration is
// resolved from the Lead's catalog window by the runtime resolver, whose own
// default applies when the Lead is unknown), and a WORKER-only change keeps
// the loaded limits (they describe the lead, which did not change). Explicit
// limits only come from the CLI `--context` or a loaded row the user did not
// touch. leadFallbacks/leadTimeoutMs are failover policy, not model
// identity: they are carried over verbatim on any edit. Untouched rows pass
// the original objects through as-is — hand-written names and CLI-set
// limits included.
//
// Render source priority: options.pairs (the runtime truth) → the pairs.js
// feed (the file side, same RETRY_DELAYS_MS backoff as the catalog) → one
// options-derived auto row. The 双缺 state (no options.pairs AND the feed
// never loads) renders the auto row but LOCKS saving: writing then would
// pin a one-row auto list over a pairs.json the panel cannot even see.
//
// 🔴 Magpie draws a `provider`-slot panel in EVERY saved provider's editor,
// while the options written here belong to the Fusion plugin. init() checks
// the editor's provider id first: another provider gets a one-line note,
// every writable control is hidden and save() refuses — a panel opened in,
// say, DuMate's editor can never re-route Fusion. Only the Fusion provider's
// editor is writable; a missing or foreign provider context fails closed.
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
  // can race it. Retry with backoff: five attempts in total, ~5 s of waiting
  // (the host-side failure TTL is the other half of that budget).
  const RETRY_DELAYS_MS = [250, 750, 1500, 2500];
  const RECHECK_MS = 2000;
  const FUSION_PROVIDER = "fusion";
  const ROUTING_GROUP_PROVIDERS = ["group", "auto"];
  const DEFAULT_PAIR_ID = "auto";
  // Mirrors pairs.mjs MAX_PAIRS: the saved table counts the auto row.
  const MAX_PAIRS = 12;
  const PAIR_ID_RE = /^[A-Za-z0-9._-]{1,40}$/;
  // Workflows (0.15): one pair row selects Fusion, Swarm or Advisor. Mirror
  // pairs.mjs' enum and option specs locally — panel.js is served as a classic
  // browser script and cannot import the ESM module.
  const WORKFLOWS = ["fusion", "swarm", "advisor"];
  const DEFAULT_WORKFLOW = "fusion";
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
  const INT_OPTION_KEYS = new Set([
    "maxVerifierSteps",
    "maxWorkers",
    "maxWorkerSteps",
    "maxReverify",
    "maxReworkRounds",
    "maxCoordinatorSteps",
    "reviewEverySteps",
    "autoOnFailures",
    "maxConsultations",
    "advisorTimeoutMs",
    "maxAdviceChars",
    "maxSnapshotChars",
    "maxDeliveryReviews",
    "maxMainSteps",
  ]);
  const VERIFIER_MODEL_ERROR = "验证者模型：";
  const FOREIGN_PROVIDER_NOTE = "此面板只管理 Fusion 供应商的 Lead/Sidekick。";
  const MISSING_FEED_WARNING =
    "文件侧组合未加载，保存将只写 auto 一行并遮蔽 pairs.json——重试或重启宿主后再保存。";
  const DELETE_NOTE = "已删组合的 id 可能仍留在 magpie 模型列表（已注册模型不 drop）；选它会自动落到 auto。";

  const els = {};
  /** row key -> that row's rendered view (keyed reconciliation, see renderRows). */
  const rowViews = new Map();
  const ROLES = ["lead", "worker"];
  const state = {
    options: {},
    foreign: false,
    usingTextInputs: false,
    rows: [],
    source: null, // "options" | "feed" | "missing"
    saveLocked: false, // the 双缺 lock: saving would blind-shadow pairs.json
    resetDone: false, // 回到 pairs.json succeeded: the stale table must never re-shadow
    deadToken: false, // the control token was rotated/401: nothing here may write
    phase: "authorizing", // "authorizing" | "loading" | "ready" | "error"
    phaseReason: "",
    editVersion: 0, // bumped on every user-visible row mutation
    saving: false,
    resetting: false,
    catalog: null,
    rowSeq: 0, // internal row keys, unique per panel session
    usedPairIds: new Set(), // ids handed out this session: never reused
    idTick: 0,
    idSeq: 0,
    controlMode: false,
    control: null,
    token: "",
    returnUrl: "",
    revision: null,
    authoritativePairs: [],
  };

  // Transactional readiness: nothing writable is enabled until the page has
  // finished authorizing and hydrating its rows. Every disabled state derives
  // from these predicates so a stale button can never outlive its phase.
  const isReady = () => state.phase === "ready";
  const rowsEditable = () => isReady() && !state.foreign && !state.deadToken && !state.resetDone;
  const canAdd = () => rowsEditable() && state.rows.length < MAX_PAIRS;
  const canSave = () => isReady() && !state.foreign && !state.deadToken && !state.saveLocked && !state.resetDone && !state.saving && !(state.control && state.control.error);
  const canReset = () => isReady() && !state.foreign && !state.deadToken && !state.resetting && !state.saving;

  function setPhase(phase, reason = "") {
    state.phase = phase;
    state.phaseReason = reason;
    updateControls();
  }

  function updateControls() {
    if (els.add) els.add.disabled = !canAdd();
    if (els.save) els.save.disabled = !canSave();
    if (els.reset) els.reset.disabled = !canReset();
    const editable = rowsEditable();
    for (const view of rowViews.values()) {
      for (const role of ROLES) {
        const picker = view.pickers[role];
        if (picker && picker.control) picker.control.disabled = !editable;
      }
      if (view.workflowControl) view.workflowControl.disabled = !editable;
      for (const control of Object.values(view.optionControls ?? {})) control.disabled = !editable;
      if (view.del) view.del.disabled = !editable;
    }
  }

  const byId = (id) => document.getElementById(id);

  function messageOf(err) {
    if (!err) return "未知错误";
    return String(err.message || err);
  }

  /** A panel is as tall as what it draws; the window sets the frame height. */
  function postSize() {
    const height = Math.ceil(document.documentElement.getBoundingClientRect().height);
    if (Number.isFinite(height)) parent.postMessage({ magpie: 1, method: "size", params: { height } }, "*");
  }

  /**
   * Optional layout-driven sizing for lazy panels: when ResizeObserver exists,
   * observe the document root (and body when present) and coalesce bursts into
   * one postSize per frame. Environments without ResizeObserver keep the
   * direct-call and window resize behavior above unchanged.
   */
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

  function setStatus(text, kind) {
    els.status.textContent = text || "";
    els.status.className = "status" + (kind ? ` ${kind}` : "");
    postSize();
  }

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

  /** True when a ref routes back to this plugin (fusion/... or bare fusion). */
  function isSelfModelRef(value) {
    const raw = typeof value === "string" ? value.trim() : "";
    if (!raw) return false;
    if (raw.includes("/")) return providerSegmentOf(raw).toLowerCase() === FUSION_PROVIDER;
    let bare = raw;
    if (bare.endsWith("[1m]")) bare = bare.slice(0, -4).trim();
    bare = bare.replace(/:(none|minimal|low|medium|high|xhigh|max|off)$/i, "").trim();
    return bare.toLowerCase() === FUSION_PROVIDER;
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

  /** "Fusion · k3+hy4flash"; collapses to one name when both roles match. */
  function pairDisplayName(lead, worker, workflow = DEFAULT_WORKFLOW) {
    const leadName = shortNameOf(lead);
    const workerName = shortNameOf(worker);
    if (!leadName) return "";
    const prefix = WORKFLOW_DISPLAY_NAMES[WORKFLOWS.includes(workflow) ? workflow : DEFAULT_WORKFLOW];
    return workerName && workerName !== leadName ? `${prefix} · ${leadName}+${workerName}` : `${prefix} · ${leadName}`;
  }

  /** Trust nothing from the generated file beyond what the panel needs. */
  function normalizeCatalog(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const entry of raw) {
      const split = splitId(entry && entry.id);
      if (!split || split.provider.toLowerCase() === FUSION_PROVIDER || seen.has(split.id)) continue;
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
   * then give up and let the caller fall back to text inputs.
   */
  async function loadCatalog() {
    if (Array.isArray(window.MAGPIE_FUSION_MODELS)) return normalizeCatalog(window.MAGPIE_FUSION_MODELS);
    const source = state.controlMode ? CONTROL_MODELS_SRC : MODELS_SRC;
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt - 1]));
      try {
        await loadScript(attempt === 0 ? source : state.controlMode ? `${CONTROL_MODELS_SRC}?t=${Date.now()}` : `${MODELS_SRC}?t=${Date.now()}`);
      } catch {
        continue;
      }
      if (Array.isArray(window.MAGPIE_FUSION_MODELS)) return normalizeCatalog(window.MAGPIE_FUSION_MODELS);
    }
    return null;
  }

  /**
   * pairs.js, or null: the host-side mirror of the resolved pair list. The
   * same backoff as the catalog, cache-busted from the FIRST attempt — this
   * is data, and a stale copy would let a save pin yesterday's file view.
   */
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
   * The catalog's identity for a render pass: its option list plus its id set.
   * Memoized on the array, so the O(n) signature is computed once per catalog
   * instead of once per select (a 12-row table used to walk the whole catalog
   * 24 times per render).
   */
  const catalogKeys = new WeakMap();
  function catalogKey(catalog) {
    let key = catalogKeys.get(catalog);
    if (!key) {
      const ids = new Set();
      for (const model of catalog) ids.add(model.id);
      key = {
        ids,
        options: catalog.map((model) => `${model.id}\u0000${model.provider}\u0000${model.name}\u0000${model.context}`).join("\u0002"),
      };
      catalogKeys.set(catalog, key);
    }
    return key;
  }

  /**
   * optgroup per provider, routing groups in their own first "路由组" group;
   * option text is the id (+ its context when known).
   */
  function populate(select, catalog, current, { placeholder, keepValue } = {}) {
    const value = typeof current === "string" ? current.trim() : "";
    const key = catalogKey(catalog);
    // Everything the option DOM depends on: the catalog itself, the row's
    // current value and the two per-role decorations. Unchanged signature =>
    // the live <select> is left alone, so an open dropdown and the keyboard
    // focus inside it survive a re-render of the table.
    const signature = `${key.options}\u0001${placeholder ?? ""}\u0001${keepValue ?? ""}\u0001${value}`;
    if (select.dataset.signature === signature) {
      if (select.value !== value) select.value = value;
      return;
    }
    select.dataset.signature = signature;
    select.textContent = "";
    if (placeholder) {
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

  /** What is wrong with one side, or "" when it is usable. */
  function validateChoice(value, { required }) {
    if (!value) return required ? "请选择一个模型（provider/model 或路由组名）" : "";
    if (!isModelRef(value)) return "请用 provider/model 或路由组名形式，例如 dumate/kimi-k31 或 opus-anywhere";
    if (isSelfModelRef(value)) return "不能选 fusion 自身（会递归回本插件）";
    return "";
  }

  function isPlainObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }

  /** Valid workflow enum member, else fusion (the rendering/emission fallback). */
  function normalizeWorkflowValue(value) {
    const raw = typeof value === "string" ? value.trim() : "";
    return WORKFLOWS.includes(raw) ? raw : DEFAULT_WORKFLOW;
  }

  /** The effective workflow of a row, even when a hand-edited row is invalid. */
  function workflowOf(row) {
    return normalizeWorkflowValue(row && row.workflow);
  }

  function workflowProblemOf(value) {
    return WORKFLOWS.includes(value) ? "" : `workflow 必须是 ${WORKFLOWS.join("/")}`;
  }

  function roleLabelsFor(workflow) {
    return WORKFLOW_LABELS[WORKFLOWS.includes(workflow) ? workflow : DEFAULT_WORKFLOW];
  }

  function pickerPlaceholder(workflow, role) {
    const labels = roleLabelsFor(workflow);
    return role === "lead"
      ? `（未设置——请选择 ${labels.lead}）`
      : `（未设置——${labels.worker} 将与 ${labels.lead} 相同）`;
  }

  /**
   * Mirror of pairs.mjs normalizeWorkflowOptions: keep only the workflow's
   * known keys, clamp integers, validate enums and verifierModel ids. Iterates
   * the spec order so the emitted object is canonical for signature compares.
   */
  function normalizeWorkflowOptions(workflow, raw) {
    const wf = WORKFLOWS.includes(workflow) ? workflow : DEFAULT_WORKFLOW;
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

  /** Swarm verifierModel: empty = same as worker; else a routable ref, not fusion. */
  function validateVerifierModel(value) {
    if (value === undefined || value === null) return "";
    if (typeof value !== "string") return "必须是 provider/model 或路由组名字符串";
    const raw = value.trim();
    if (!raw) return "";
    if (!isModelRef(raw)) return "请用 provider/model 或路由组名形式，例如 dumate/kimi-k31 或 opus-anywhere";
    if (isSelfModelRef(raw)) return "不能选 fusion 自身（会递归回本插件）";
    return "";
  }

  /** Non-color cue for an error: the color alone must not carry the meaning. */
  const ERROR_PREFIX = "⚠ ";
  /** Said whenever the control token is gone: only a reopen can fix it. */
  const DEAD_TOKEN_NOTE = "控制令牌已失效，请返回 Magpie 重新打开；本页不再保存。";
  /**
   * Raw option/feed rows -> panel rows. A hand-edited options.pairs can hold
   * anything: a row validatePair would refuse is RENDERED (with its inline
   * error visible) instead of silently vanishing on the next host restart —
   * the user can fix or delete it here. Bad rows block save(). An empty
   * worker is NOT an error: the panel's own affordance is "Sidekick 空 = 同
   * Lead", repaired by materializing at save time; an empty lead is the
   * picker's placeholder, flagged only at save.
   *
   * Row KEYS are carried over from the table already on screen when the pair
   * id matches, so a reload of the same table keeps its DOM (and the focus in
   * it). A key is never handed to two rows of one table.
   */
  function rowsFromRaw(rawList, previous = state.rows) {
    const rows = [];
    const seen = new Set();
    const taken = new Set();
    for (const raw of Array.isArray(rawList) ? rawList : []) {
      const id = raw && typeof raw === "object" && !Array.isArray(raw) && typeof raw.id === "string" ? raw.id.trim() : "";
      const key = takeRowKey(id, previous, taken);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        rows.push({
          key,
          id: "",
          loaded: null,
          lead: "",
          worker: "",
          workflow: DEFAULT_WORKFLOW,
          workflowOptions: {},
          workflowOptionsInvalid: false,
          error: "条目不是对象，请删除后重建",
        });
        continue;
      }
      let error = "";
      if (!PAIR_ID_RE.test(id)) {
        error = `id 不合法（${JSON.stringify(raw.id ?? null)}），只允许 1-40 个 [A-Za-z0-9._-]`;
      } else if (seen.has(id)) {
        error = `重复 id ${id}（首个生效）`;
      } else {
        seen.add(id);
      }
      // Keep an invalid workflow value as-is (workflowOf renders fusion as a
      // fallback), so save() re-validates and never silently normalizes it.
      const workflow =
        raw.workflow === undefined || raw.workflow === null
          ? DEFAULT_WORKFLOW
          : typeof raw.workflow === "string"
            ? raw.workflow.trim() || DEFAULT_WORKFLOW
            : raw.workflow;
      const workflowOptionsInvalid =
        raw.workflowOptions !== undefined && raw.workflowOptions !== null && !isPlainObject(raw.workflowOptions);
      const workflowOptions = workflowOptionsInvalid ? {} : isPlainObject(raw.workflowOptions) ? { ...raw.workflowOptions } : {};
      const effectiveWorkflow = workflowOf({ workflow });
      const roles = roleLabelsFor(effectiveWorkflow);
      if (!error) {
        const wfProblem = workflowProblemOf(workflow);
        if (wfProblem) error = wfProblem;
      }
      if (!error && workflowOptionsInvalid) error = "workflowOptions 必须是对象";
      const lead = typeof raw.lead === "string" ? raw.lead.trim() : "";
      const worker = typeof raw.worker === "string" ? raw.worker.trim() : "";
      if (!error && lead) {
        const leadProblem = validateChoice(lead, { required: false });
        if (leadProblem) error = `${roles.lead}：${leadProblem}`;
      }
      if (!error && worker) {
        const workerProblem = validateChoice(worker, { required: false });
        if (workerProblem) error = `${roles.worker}：${workerProblem}`;
      }
      if (!error && effectiveWorkflow === "swarm" && !workflowOptionsInvalid) {
        const verifierProblem = validateVerifierModel(workflowOptions.verifierModel);
        if (verifierProblem) error = `${VERIFIER_MODEL_ERROR}${verifierProblem}`;
      }
      rows.push({ key, id, loaded: raw, lead, worker, workflow, workflowOptions, workflowOptionsInvalid, error });
    }
    return rows;
  }

  /** Reuse the on-screen row's key for the same pair id; else a fresh one. */
  function takeRowKey(id, previous, taken) {
    if (id) {
      const match = previous.find((row) => row.id === id && !taken.has(row.key));
      if (match) {
        taken.add(match.key);
        return match.key;
      }
    }
    const key = `r${state.rowSeq}`;
    state.rowSeq += 1;
    taken.add(key);
    return key;
  }

  /** An option value as a trimmed string (plugins.json is hand-editable). */
  function currentValue(value) {
    return typeof value === "string" ? value.trim() : "";
  }

  /**
   * The options-derived auto row, mirroring pairs.mjs' built-in pair. It
   * reuses the key of the auto row already on screen when there is one, so an
   * authoritative reload does not swap that row's DOM underneath the user.
   */
  function autoRowFromOptions(previous = state.rows) {
    const lead = currentValue(state.options.leadModel);
    const worker = currentValue(state.options.workerModel) || lead;
    const held = previous.find((row) => row.id === DEFAULT_PAIR_ID);
    const key = held ? held.key : `r${state.rowSeq}`;
    if (!held) state.rowSeq += 1;
    return {
      key,
      id: DEFAULT_PAIR_ID,
      loaded: { id: DEFAULT_PAIR_ID, name: lead ? `Fusion · ${shortNameOf(lead)}` : "", lead, worker },
      lead,
      worker,
      workflow: DEFAULT_WORKFLOW,
      workflowOptions: {},
      workflowOptionsInvalid: false,
      error: "",
    };
  }

  /** Every source needs the auto row present (loadPairs guarantees it). */
  function withAutoRow(rows, previous = state.rows) {
    if (rows.some((row) => row.id === DEFAULT_PAIR_ID)) return rows;
    const auto = autoRowFromOptions(previous);
    const taken = new Set([auto.key, ...rows.map((row) => row.key)]);
    // A hand-edited list can hold its own row with the id "auto"; the injected
    // default must not steal that row's key.
    if (taken.size !== rows.length + 1) auto.key = `r${state.rowSeq++}`;
    return [auto, ...rows];
  }

  /** The row header's name: the loaded name, else derived, else the id. */
  function rowHeadName(row) {
    const loadedName = row.loaded && typeof row.loaded.name === "string" ? row.loaded.name.trim() : "";
    if (loadedName) return loadedName;
    const derived = pairDisplayName(row.lead, row.worker, workflowOf(row));
    if (derived) return derived;
    return row.loaded ? row.id || "（无 id）" : "新组合";
  }

  /** One role's picker: a select when the catalog is live, else a text input. */
  function pickerFor(row, role) {
    // The engine uses the lead when the sidekick is empty: preselect what will
    // actually run, so an empty sidekick never hides the effective worker.
    const value = role === "lead" ? row.lead : row.worker || row.lead;
    if (state.usingTextInputs) {
      const input = document.createElement("input");
      input.type = "text";
      input.spellcheck = false;
      input.autocomplete = "off";
      input.placeholder = "provider/model 或路由组名";
      input.id = `pair-${role}-${row.key}`;
      input.value = value;
      input.dataset.rowKey = row.key;
      input.dataset.role = role;
      return input;
    }
    const select = document.createElement("select");
    select.id = `pair-${role}-${row.key}`;
    select.dataset.rowKey = row.key;
    select.dataset.role = role;
    populate(select, state.catalog ?? [], value, {
      placeholder: pickerPlaceholder(workflowOf(row), role),
      keepValue: role === "worker" ? "（当前值）" : "",
    });
    return select;
  }

  /**
   * One row's DOM, built once per row key and then UPDATED in place. All
   * elements are created here: CSP has no inline. The view keeps a `last`
   * snapshot of what is on screen, so a re-render touches a control only when
   * what it shows actually changed.
   */
  function buildRowView(row) {
    const wrap = document.createElement("div");
    wrap.className = "pair-row";
    // A named group: a screen reader announces WHICH pair the two pickers and
    // the delete key belong to before reading the control.
    wrap.setAttribute("role", "group");
    const head = document.createElement("div");
    head.className = "pair-head";
    const name = document.createElement("span");
    name.className = "pair-name";
    name.id = `pair-name-${row.key}`;
    wrap.setAttribute("aria-labelledby", name.id);
    const badge = document.createElement("span");
    badge.className = "pair-id";
    head.appendChild(name);
    head.appendChild(badge);
    wrap.appendChild(head);

    const view = {
      row,
      wrap,
      head,
      name,
      badge,
      del: null,
      pickers: {},
      labels: {},
      workflowControl: null,
      optionGroups: {},
      optionControls: {},
      error: null,
      last: null,
    };

    // Workflow selector: Fusion / Swarm / Advisor. Changing it rewrites the
    // role labels and which conditional option fields are visible.
    const workflowLabel = document.createElement("label");
    workflowLabel.textContent = "工作流";
    const workflowSelect = document.createElement("select");
    workflowSelect.id = `pair-workflow-${row.key}`;
    workflowSelect.className = "pair-workflow";
    workflowSelect.dataset.rowKey = row.key;
    workflowSelect.dataset.role = "workflow";
    for (const value of WORKFLOWS) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = WORKFLOW_DISPLAY_NAMES[value];
      workflowSelect.appendChild(option);
    }
    workflowLabel.htmlFor = workflowSelect.id;
    wrap.appendChild(workflowLabel);
    wrap.appendChild(workflowSelect);
    view.workflowControl = workflowSelect;

    for (const role of ROLES) {
      const control = pickerFor(row, role);
      const label = document.createElement("label");
      label.htmlFor = control.id;
      label.dataset.roleLabel = role;
      label.textContent = roleLabelsFor(workflowOf(row))[role];
      wrap.appendChild(label);
      wrap.appendChild(control);
      view.labels[role] = label;
      view.pickers[role] = { control, kind: state.usingTextInputs ? "input" : "select" };
    }

    const makeOptionLabel = (text, control) => {
      const label = document.createElement("label");
      label.textContent = text;
      label.htmlFor = control.id;
      return label;
    };

    // Advisor-only fields: consultation mode + periodic review interval.
    const advisorGroup = document.createElement("div");
    advisorGroup.className = "pair-workflow-options";
    advisorGroup.dataset.workflow = "advisor";
    const modeSelect = document.createElement("select");
    modeSelect.id = `pair-advisor-mode-${row.key}`;
    modeSelect.dataset.rowKey = row.key;
    modeSelect.dataset.option = "mode";
    for (const [value, text] of [
      ["on_demand", "按需"],
      ["proactive", "定期"],
    ]) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = text;
      modeSelect.appendChild(option);
    }
    const reviewInput = document.createElement("input");
    reviewInput.type = "number";
    reviewInput.id = `pair-advisor-reviewEverySteps-${row.key}`;
    reviewInput.dataset.rowKey = row.key;
    reviewInput.dataset.option = "reviewEverySteps";
    reviewInput.min = "1";
    reviewInput.max = "50";
    reviewInput.step = "1";
    advisorGroup.appendChild(makeOptionLabel("模式", modeSelect));
    advisorGroup.appendChild(modeSelect);
    advisorGroup.appendChild(makeOptionLabel("每 N 步", reviewInput));
    advisorGroup.appendChild(reviewInput);
    wrap.appendChild(advisorGroup);
    view.optionGroups.advisor = advisorGroup;
    view.optionControls.mode = modeSelect;
    view.optionControls.reviewEverySteps = reviewInput;

    // Swarm-only fields: worker concurrency + optional verifier model.
    const swarmGroup = document.createElement("div");
    swarmGroup.className = "pair-workflow-options";
    swarmGroup.dataset.workflow = "swarm";
    const maxWorkersInput = document.createElement("input");
    maxWorkersInput.type = "number";
    maxWorkersInput.id = `pair-swarm-maxWorkers-${row.key}`;
    maxWorkersInput.dataset.rowKey = row.key;
    maxWorkersInput.dataset.option = "maxWorkers";
    maxWorkersInput.min = "1";
    maxWorkersInput.max = "4";
    maxWorkersInput.step = "1";
    const verifierInput = document.createElement("input");
    verifierInput.type = "text";
    verifierInput.id = `pair-swarm-verifierModel-${row.key}`;
    verifierInput.dataset.rowKey = row.key;
    verifierInput.dataset.option = "verifierModel";
    verifierInput.spellcheck = false;
    verifierInput.autocomplete = "off";
    verifierInput.placeholder = "provider/model 或路由组名（留空 = 同工人）";
    swarmGroup.appendChild(makeOptionLabel("最大并发", maxWorkersInput));
    swarmGroup.appendChild(maxWorkersInput);
    swarmGroup.appendChild(makeOptionLabel("验证者模型", verifierInput));
    swarmGroup.appendChild(verifierInput);
    wrap.appendChild(swarmGroup);
    view.optionGroups.swarm = swarmGroup;
    view.optionControls.maxWorkers = maxWorkersInput;
    view.optionControls.verifierModel = verifierInput;

    const error = document.createElement("p");
    error.className = "pair-error";
    error.id = `pair-error-${row.key}`;
    // A row error blocks saving, so it is a hard error: role="alert" announces
    // it when it appears or changes. The ⚠ prefix (added by updateRowView)
    // carries the meaning without the color.
    error.setAttribute("role", "alert");
    view.error = error;
    wrap.appendChild(error);
    return view;
  }

  /** The delete key exists only on a deletable row (the auto lane never is). */
  function syncDeleteKey(view, deletable) {
    if (!deletable) {
      if (view.del) {
        view.del.remove();
        view.del = null;
      }
      return;
    }
    if (!view.del) {
      const del = document.createElement("button");
      del.type = "button";
      del.className = "pair-delete";
      del.textContent = "删除";
      del.dataset.action = "delete";
      del.dataset.rowKey = view.row.key;
      view.head.appendChild(del);
      view.del = del;
    }
  }

  function optionNumberOr(options, key, fallback) {
    const raw = options ? options[key] : undefined;
    if (raw === undefined || raw === null || raw === "") return fallback;
    const value = Number(raw);
    return Number.isFinite(value) ? value : fallback;
  }

  /** Which control (if any) an inline row error blames. */
  function blameOf(row) {
    if (!row.error) return null;
    const roles = roleLabelsFor(workflowOf(row));
    if (row.error.startsWith(`${roles.lead}：`)) return "lead";
    if (row.error.startsWith(`${roles.worker}：`)) return "worker";
    if (row.error.startsWith(VERIFIER_MODEL_ERROR)) return "verifierModel";
    if (row.error.startsWith("workflow 必须")) return "workflow";
    return null;
  }

  /** Bring one row's DOM up to date with its row object (only what changed). */
  function updateRowView(view) {
    const row = view.row;
    const workflow = workflowOf(row);
    const roles = roleLabelsFor(workflow);
    const head = rowHeadName(row);
    const badge = row.id === DEFAULT_PAIR_ID ? "auto · 默认车道" : row.id;
    const deletable = row.id !== DEFAULT_PAIR_ID;
    const text = row.error ? ERROR_PREFIX + row.error : "";
    const first = view.last === null;
    if (first || view.last.head !== head) view.name.textContent = head;
    if (first || view.last.badge !== badge) view.badge.textContent = badge;
    if (first || view.last.deletable !== deletable || view.last.badge !== badge) {
      syncDeleteKey(view, deletable);
      if (view.del) {
        // "删除" alone is the same name on every row — name the pair instead.
        view.del.setAttribute("aria-label", `删除组合 ${badge || head || "（未命名）"}`);
      }
    }
    const editable = rowsEditable();
    if (view.del) view.del.disabled = !editable;

    // Workflow drives the role labels and the visible conditional fields.
    if (view.workflowControl.value !== workflow) view.workflowControl.value = workflow;
    view.workflowControl.disabled = !editable;
    for (const role of ROLES) {
      if (view.labels[role].textContent !== roles[role]) view.labels[role].textContent = roles[role];
    }
    view.optionGroups.advisor.hidden = workflow !== "advisor";
    view.optionGroups.swarm.hidden = workflow !== "swarm";

    for (const role of ROLES) {
      const picker = view.pickers[role];
      const value = role === "lead" ? row.lead : row.worker || row.lead;
      if (picker.kind === "select") {
        populate(picker.control, state.catalog ?? [], value, {
          placeholder: pickerPlaceholder(workflow, role),
          keepValue: role === "worker" ? "（当前值）" : "",
        });
      } else if (picker.control.value !== value) {
        picker.control.value = value;
      }
      // Only a ready, authorized page may edit a row: a dead token (401), a
      // foreign editor, a reset table or an unhydrated page stays read-only.
      picker.control.disabled = !editable;
    }

    const options = isPlainObject(row.workflowOptions) ? row.workflowOptions : {};
    const optionValues = {
      mode: options.mode === "proactive" ? "proactive" : "on_demand",
      reviewEverySteps: String(optionNumberOr(options, "reviewEverySteps", 10)),
      maxWorkers: String(optionNumberOr(options, "maxWorkers", 3)),
      verifierModel: typeof options.verifierModel === "string" ? options.verifierModel.trim() : "",
    };
    for (const [key, control] of Object.entries(view.optionControls)) {
      if (control.value !== optionValues[key]) control.value = optionValues[key];
      control.disabled = !editable;
    }

    if (first || view.last.error !== text) {
      view.error.textContent = text;
      view.error.hidden = !text;
    }
    // The message is associated with the control it blames: aria-describedby
    // points at it, aria-invalid flags the control. A row-level problem (bad
    // id, not-an-object) blames no single picker, so the whole group describes
    // it and every control points at it for reachability.
    const blamed = blameOf(row);
    const controls = [
      view.workflowControl,
      ...ROLES.map((role) => view.pickers[role].control),
      ...Object.values(view.optionControls),
    ];
    const invalidControl =
      blamed === "lead"
        ? view.pickers.lead.control
        : blamed === "worker"
          ? view.pickers.worker.control
          : blamed === "verifierModel"
            ? view.optionControls.verifierModel
            : blamed === "workflow"
              ? view.workflowControl
              : null;
    for (const control of controls) {
      if (row.error) control.setAttribute("aria-describedby", view.error.id);
      else control.removeAttribute("aria-describedby");
      if (row.error && control === invalidControl) control.setAttribute("aria-invalid", "true");
      else control.removeAttribute("aria-invalid");
    }
    if (row.error && blamed === null) view.wrap.setAttribute("aria-describedby", view.error.id);
    else view.wrap.removeAttribute("aria-describedby");
    view.last = { head, badge, deletable, error: text };
    updateControls();
  }

  /**
   * Redraw the table (row add/remove/rerender keeps postSize honest) by KEYED
   * RECONCILIATION: reuse the DOM of every row whose key survived, create only
   * the new rows and destroy only the gone ones. Deleting one row must not tear
   * down the other rows' selects — the old full rebuild dropped the keyboard
   * focus and any open dropdown every time.
   */
  function renderRows() {
    if (!state.rows.length) {
      // The table itself is gone (回到 pairs.json, a foreign editor): drop every
      // view, not just the delta.
      rowViews.clear();
      els.pairsList.replaceChildren();
      updateControls();
      postSize();
      return;
    }
    const alive = new Set();
    for (const row of state.rows) {
      alive.add(row.key);
      let view = rowViews.get(row.key);
      if (!view) {
        view = buildRowView(row);
        rowViews.set(row.key, view);
      }
      view.row = row;
      updateRowView(view);
    }
    for (const [key, view] of rowViews) {
      if (alive.has(key)) continue;
      rowViews.delete(key);
      view.wrap.remove();
    }
    // Keep the DOM order in step with state.rows without recreating anything:
    // insertBefore MOVES a node, it does not rebuild it.
    let cursor = els.pairsList.firstChild ?? null;
    for (const row of state.rows) {
      const node = rowViews.get(row.key).wrap;
      if (node === cursor) {
        cursor = cursor.nextSibling ?? null;
        continue;
      }
      els.pairsList.insertBefore(node, cursor);
    }
    while (cursor) {
      const next = cursor.nextSibling ?? null;
      cursor.remove();
      cursor = next;
    }
    updateControls();
    postSize();
  }

  /**
   * `p-<base36 seconds>` plus a same-second sequence. Never reused within a
   * panel session: handed-out ids stay in the set even after their row is
   * deleted, because config() merges already-registered models over the new
   * ones by id — a recycled id would advertise the deleted row's ghost
   * name/limits. Timestamps advance across restarts, so ids stay unique.
   */
  function newPairId() {
    const tick = Math.floor(Date.now() / 1000);
    if (tick !== state.idTick) {
      state.idTick = tick;
      state.idSeq = 0;
    }
    let id = `p-${tick.toString(36)}`;
    if (state.idSeq > 0) id = `p-${tick.toString(36)}-${state.idSeq}`;
    while (state.usedPairIds.has(id)) {
      state.idSeq += 1;
      id = `p-${tick.toString(36)}-${state.idSeq}`;
    }
    state.usedPairIds.add(id);
    return id;
  }

  function addRow() {
    if (!rowsEditable()) {
      // Nothing may be added before the page is ready or once the token is
      // gone: the row could never be saved from this page.
      if (state.deadToken) setStatus(DEAD_TOKEN_NOTE, "bad");
      else if (state.foreign) setStatus(FOREIGN_PROVIDER_NOTE, "bad");
      else setStatus("页面尚未就绪，请稍候。", "bad");
      return;
    }
    if (state.rows.length >= MAX_PAIRS) {
      setStatus(`最多 ${MAX_PAIRS} 组（含 auto），已达上限。`, "bad");
      return;
    }
    state.rows.push({
      key: `r${state.rowSeq}`,
      id: newPairId(),
      loaded: null,
      lead: "",
      worker: "",
      workflow: DEFAULT_WORKFLOW,
      workflowOptions: {},
      workflowOptionsInvalid: false,
      error: "",
    });
    state.rowSeq += 1;
    state.editVersion += 1;
    renderRows();
    setStatus("已本地新建组合（保存后生效）。", "");
  }

  function deleteRow(key) {
    const row = state.rows.find((entry) => entry.key === key);
    if (!row || row.id === DEFAULT_PAIR_ID) return;
    if (!rowsEditable()) {
      // The rows stay readable (they are the user's unsaved work), but the
      // table is frozen: no delete may reach a save that can no longer happen.
      if (state.deadToken) setStatus(DEAD_TOKEN_NOTE, "bad");
      else if (state.foreign) setStatus(FOREIGN_PROVIDER_NOTE, "bad");
      else setStatus("页面尚未就绪，请稍候。", "bad");
      return;
    }
    // The id stays in usedPairIds: it is never handed to a new row again.
    state.rows = state.rows.filter((entry) => entry.key !== key);
    state.editVersion += 1;
    renderRows();
    setStatus(`已本地删除 ${row.id}（保存后生效）。${DELETE_NOTE}`, "");
  }

  function sameOptions(a, b) {
    const ak = Object.keys(a).sort();
    const bk = Object.keys(b).sort();
    return ak.length === bk.length && ak.every((key, index) => key === bk[index] && a[key] === b[key]);
  }

  /**
   * One row as it would be saved. Untouched rows pass the loaded object
   * through VERBATIM (hand names, CLI limits, failover policy); only rows the
   * user edited are rebuilt, mirroring applyOptionOverrides. Workflow fields
   * are always canonicalized: fusion omits `workflow`, unknown or irrelevant
   * workflowOptions never leak, and the name carries the workflow prefix.
   */
  function pairForRow(row) {
    const lead = row.lead.trim();
    const worker = row.worker.trim() || lead; // Sidekick 空 = 同 Lead
    const workflow = normalizeWorkflowValue(row.workflow);
    const workflowOptions = normalizeWorkflowOptions(workflow, row.workflowOptions);
    const hasOptions = Object.keys(workflowOptions).length > 0;
    const loaded = row.loaded;
    if (loaded && typeof loaded === "object") {
      const loadedWorkflowCanonical =
        workflow === DEFAULT_WORKFLOW ? loaded.workflow === undefined : loaded.workflow === workflow;
      const loadedOptionsCanonical = hasOptions
        ? isPlainObject(loaded.workflowOptions) && sameOptions(loaded.workflowOptions, workflowOptions)
        : loaded.workflowOptions === undefined;
      if (loaded.lead === lead && loaded.worker === worker && loadedWorkflowCanonical && loadedOptionsCanonical) {
        return loaded;
      }
      const next = { id: loaded.id, name: pairDisplayName(lead, worker, workflow), lead, worker };
      if (workflow !== DEFAULT_WORKFLOW) next.workflow = workflow;
      if (hasOptions) next.workflowOptions = workflowOptions;
      if (lead === loaded.lead) {
        // The limits describe the LEAD, and it did not change: a worker-only
        // swap must not lose a CLI-set limit.
        if (loaded.contextLimit !== undefined) next.contextLimit = loaded.contextLimit;
        if (loaded.outputLimit !== undefined) next.outputLimit = loaded.outputLimit;
      } else {
        // The lead changed: the loaded limits describe the OLD lead and are
        // not carried over. NO contextLimit is written in their place — the
        // runtime resolver declares the new lead's catalog window (its own
        // default when the lead is unknown), and a panel-derived explicit
        // value would override that declaration. outputLimit has no catalog
        // figure to recompute from, so it is not carried over either.
      }
      // Failover/loop policy is not model identity: it survives any edit.
      if (Array.isArray(loaded.leadFallbacks)) next.leadFallbacks = loaded.leadFallbacks;
      if (loaded.leadTimeoutMs !== undefined) next.leadTimeoutMs = loaded.leadTimeoutMs;
      if (loaded.maxLeadSteps !== undefined) next.maxLeadSteps = loaded.maxLeadSteps;
      if (loaded.leadCooldownMs !== undefined) next.leadCooldownMs = loaded.leadCooldownMs;
      if (loaded.leadContextBudgetBytes !== undefined) next.leadContextBudgetBytes = loaded.leadContextBudgetBytes;
      // Tool ceilings and the client label are pair policy, not model identity
      // (applyOptionOverrides preserves the same fields for the auto row).
      if (Array.isArray(loaded.leadTools)) next.leadTools = loaded.leadTools;
      if (Array.isArray(loaded.workerTools)) next.workerTools = loaded.workerTools;
      if (loaded.clientLabel !== undefined) next.clientLabel = loaded.clientLabel;
      return next;
    }
    // A brand-new row: name from the roles; NO contextLimit — the runtime
    // resolver declares the Lead's catalog window, never a panel-derived one.
    const next = { id: row.id, name: pairDisplayName(lead, worker, workflow), lead, worker };
    if (workflow !== DEFAULT_WORKFLOW) next.workflow = workflow;
    if (hasOptions) next.workflowOptions = workflowOptions;
    return next;
  }

  /**
   * The no-op signature of a row table: id/lead/worker plus workflow and the
   * normalized workflowOptions (the panel edits those). contextLimit never
   * enters the comparison — catalog drift must not restart the host on its own.
   */
  function rowsSignature(pairs) {
    return JSON.stringify(
      pairs.map((pair) => {
        const workflow = normalizeWorkflowValue(pair?.workflow);
        return {
          id: pair?.id,
          lead: pair?.lead,
          worker: pair?.worker,
          workflow,
          workflowOptions: normalizeWorkflowOptions(workflow, pair?.workflowOptions),
        };
      }),
    );
  }

  /** The same normalization applied to an authoritative/options baseline. */
  function baselineSignature(pairs) {
    if (!Array.isArray(pairs)) return null;
    return JSON.stringify(
      pairs.map((entry) => {
        const lead = typeof entry?.lead === "string" ? entry.lead.trim() : "";
        const worker = typeof entry?.worker === "string" ? entry.worker.trim() : "";
        const workflow = normalizeWorkflowValue(entry?.workflow);
        return {
          id: String(entry?.id ?? ""),
          lead,
          worker: worker || lead,
          workflow,
          workflowOptions: normalizeWorkflowOptions(workflow, entry?.workflowOptions),
        };
      }),
    );
  }

  /**
   * Refresh row.loaded for rows that are STILL what the finished save posted:
   * an edit, addition or deletion that happened while the POST was in flight
   * must keep its own state and its old baseline until the next save.
   */
  function refreshLoadedForSnapshot(snapshot, savedPairs) {
    const snapshots = new Map(snapshot.rows.map((entry) => [entry.key, entry]));
    for (const row of state.rows) {
      const snap = snapshots.get(row.key);
      if (!snap) continue;
      const savedPair = savedPairs[snap.index];
      if (!savedPair) continue;
      const workflow = workflowOf(row);
      if (
        row.id === snap.id &&
        row.lead === snap.lead &&
        row.worker === snap.worker &&
        workflow === snap.workflow &&
        JSON.stringify(normalizeWorkflowOptions(workflow, row.workflowOptions)) ===
          JSON.stringify(normalizeWorkflowOptions(snap.workflow, snap.workflowOptions))
      ) {
        row.loaded = savedPair;
      }
    }
  }

  /**
   * A hot save succeeded: update the authoritative baseline without replacing
   * state.rows, so edits/additions/deletions made while the POST was pending
   * survive. Only rows unchanged since the snapshot adopt the new loaded pair.
   */
  function applyHotSaveSuccess(saved, snapshot) {
    const savedPairs = Array.isArray(saved?.pairs) ? saved.pairs : snapshot.rows.map((r) => r.pair);
    state.revision = saved.revision;
    state.authoritativePairs = savedPairs;
    state.control = { ...(state.control ?? {}), ...saved, hot: true, mode: "hot" };
    if (saved && saved.error) {
      els.feedNote.textContent = `hot pairs 文件错误：${saved.error}`;
      els.feedNote.hidden = false;
    } else {
      els.feedNote.textContent = "";
      els.feedNote.hidden = true;
    }
    refreshLoadedForSnapshot(snapshot, savedPairs);
    els.reset.hidden = !state.control.hot;
    renderRows();
    updateControls();
    const stillDirty = state.editVersion !== snapshot.editVersion ||
      rowsSignature(state.rows.map((row) => pairForRow(row))) !== baselineSignature(state.authoritativePairs);
    if (saved && saved.error) {
      setStatus(`hot pairs 文件错误：${saved.error}`, "bad");
    } else if (stillDirty) {
      setStatus("已热保存已捕获的快照；保存期间的新编辑/新增/删除仍未保存，请再次保存。", "bad");
    } else {
      setStatus("已热保存，下一条请求生效；请在 Magpie 点一次「重新获取模型」。", "ok");
    }
  }

  /**
   * Magpie draws this panel in every provider's editor, but it edits the
   * Fusion plugin's options. Any other provider gets the note and no writable
   * controls; save() refuses too, so nothing can ever be written from there.
   */
  function showForeignProvider() {
    state.foreign = true;
    els.foreign.textContent = FOREIGN_PROVIDER_NOTE;
    els.foreign.hidden = false;
    els.intro.hidden = true;
    els.tip.hidden = true;
    // The explicit hidden set: every writable control, not just the legacy
    // two fields — a visible-but-dead list would look like the panel works.
    els.pairsList.hidden = true;
    els.add.hidden = true;
    els.save.hidden = true;
    els.reset.hidden = true;
    setPhase("error", "foreign");
    setStatus("", "");
  }

  /**
   * A 401 means the host rotated its token: this page can never write again,
   * so every writable control stays dead until the page is reopened. Without
   * this, save()'s finally re-enabled the button and the next click just
   * 401s again.
   */
  function lockWritesForDeadToken(message) {
    state.deadToken = true;
    setPhase("error", "dead_token");
    showReopen(message);
    renderRows();
    updateControls();
  }

  function showReopen(message) {
    if (els.reopen) {
      els.reopen.hidden = false;
      els.reopen.href = state.returnUrl || "";
      els.reopen.target = "_self";
    }
    setStatus(message, "bad");
  }

  // Control fetches use fixed same-origin literals: the state/reset helpers
  // below plus the pairs POST inlined in save(). The sandboxed control page
  // never fetches anywhere else.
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

  async function fetchControlReset() {
    const response = await fetch("./reset", {
      method: "POST",
      headers: controlHeaders(),
      credentials: "omit",
      cache: "no-store",
    });
    return readControlResponse(response);
  }

  function applyControlState(authoritative, { preserveRows = false } = {}) {
    state.revision = authoritative.revision;
    state.authoritativePairs = Array.isArray(authoritative.pairs) ? authoritative.pairs : [];
    state.control = authoritative;
    if (!preserveRows) {
      state.rows = authoritative.error ? [] : withAutoRow(rowsFromRaw(state.authoritativePairs));
      // A programmatic row replacement is a new edit baseline.
      state.editVersion += 1;
      // state.source is deliberately NOT written here: nothing reads a
      // "control" source (the control page has no render-source notes), so the
      // assignment was dead. The three launcher sources keep theirs.
    }
    els.reset.hidden = !authoritative.hot;
    if (authoritative.error) {
      els.feedNote.textContent = `hot pairs 文件错误：${authoritative.error}`;
      els.feedNote.hidden = false;
      setStatus(`hot pairs 文件错误：${authoritative.error}`, "bad");
    } else {
      els.feedNote.textContent = "";
      els.feedNote.hidden = true;
    }
    renderRows();
    updateControls();
  }

  function launcherServiceBase(control) {
    const service = window.magpie && window.magpie.service;
    if (typeof service === "string" && service) return service.replace(/\/$/, "");
    if (service && typeof service.url === "string" && service.url) return service.url.replace(/\/$/, "");
    if (service && typeof service.baseURL === "string" && service.baseURL) return service.baseURL.replace(/\/$/, "");
    return `http://127.0.0.1:${control.port}`;
  }

  async function openControlPage(control) {
    const base = launcherServiceBase(control);
    const bootstrap = typeof control.bootstrapPath === "string" && control.bootstrapPath ? control.bootstrapPath : "/ui/bootstrap";
    const separator = bootstrap.includes("?") ? "&" : "?";
    const target = `${base}${bootstrap}${separator}return=${encodeURIComponent(window.location.href)}`;
    setPhase("loading");
    updateControls();
    setStatus("正在打开 Fusion 热保存编辑器…", "");
    window.location.href = target;
  }

  async function initControlPage() {
    state.controlMode = true;
    state.token = window.FUSION_TOKEN || "";
    state.returnUrl = window.FUSION_RETURN_URL || "";
    const meta = document.querySelector && document.querySelector('meta[name="fusion-token"]');
    if (!state.token && meta && meta.content) state.token = meta.content;
    els.reset.hidden = true;
    if (!state.token) {
      lockWritesForDeadToken("控制页缺少令牌，请返回 Magpie 重新打开。");
      return;
    }
    setPhase("loading");
    const catalogPromise = loadCatalog();
    let authoritative;
    try {
      authoritative = await fetchControlState();
    } catch (err) {
      if (err.status === 401) lockWritesForDeadToken("控制令牌已失效，请返回 Magpie 重新打开。");
      else {
        setPhase("error", "control_fetch_failed");
        setStatus(`读取权威组合失败：${messageOf(err)}`, "bad");
      }
      await catalogPromise;
      return;
    }
    const catalog = await catalogPromise;
    state.catalog = catalog && catalog.length ? catalog : null;
    state.usingTextInputs = !state.catalog;
    applyControlState(authoritative);
    setPhase("ready");
    if (state.usingTextInputs && !authoritative.error) setStatus("模型清单尚未就绪，已改为手填 provider/model 或路由组名。", "");
  }

  async function resetControl() {
    if (!isReady() || state.deadToken || state.foreign || state.resetting) return;
    if (state.saving) {
      setStatus("保存进行中…", "");
      return;
    }
    state.resetting = true;
    updateControls();
    try {
      const authoritative = await fetchControlReset();
      applyControlState(authoritative);
      setStatus("已重新读取 hot pairs.json； Magpie 选项未被修改。", "ok");
    } catch (err) {
      if (err.status === 401) lockWritesForDeadToken("控制令牌已失效，请返回 Magpie 重新打开。");
      else setStatus(`重新读取失败：${messageOf(err)}`, "bad");
    } finally {
      // A dead token stays dead: the finally must not re-enable the link. (An
      // authoritative ERROR does not disable it — retrying the reload is how
      // the user recovers from a broken hot pairs file.)
      state.resetting = false;
      updateControls();
    }
  }

  async function save() {
    const api = window.magpie;
    if (!state.controlMode && !api) return;
    if (state.foreign) {
      setStatus(FOREIGN_PROVIDER_NOTE, "bad");
      return;
    }
    if (state.deadToken) {
      // The token was rotated under this page: nothing can be written from
      // here any more, whatever the button state says.
      setStatus(DEAD_TOKEN_NOTE, "bad");
      return;
    }
    if (state.resetDone) {
      // 回到 pairs.json already succeeded: the rendered table is gone, and
      // saving again in this frame would just re-shadow the file. Reopening
      // the page after the restart is the explicit way back to a table.
      setStatus("已回到 pairs.json，宿主重启后重新打开本页查看文件侧组合。", "");
      return;
    }
    if (state.saveLocked) {
      setStatus(state.control && state.control.hot ? "hot 控制服务不可用；不会回退写入 Magpie 选项。" : MISSING_FEED_WARNING, "bad");
      return;
    }
    if (!isReady()) {
      setStatus("页面尚未就绪，请稍候。", "bad");
      return;
    }
    if (state.saving) {
      setStatus("保存进行中，请稍候…", "");
      return;
    }

    // Materialize each row's effective sidekick, then re-validate the whole
    // table with the same rule set used at render time (a hand-edited row
    // keeps its inline error; an edit the user just made gets a fresh one).
    const problems = [];
    const seenIds = new Set();
    for (const row of state.rows) {
      row.error = "";
      const lead = row.lead.trim();
      const worker = row.worker.trim() || lead;
      const roles = roleLabelsFor(workflowOf(row));
      let problem = "";
      if (!PAIR_ID_RE.test(row.id)) {
        problem = `id 不合法（${JSON.stringify(row.id || null)}）`;
      } else if (seenIds.has(row.id)) {
        problem = `重复 id ${row.id}（首个生效）`;
      } else {
        seenIds.add(row.id);
        const wfProblem = workflowProblemOf(row.workflow);
        if (wfProblem) problem = wfProblem;
        else if (row.workflowOptionsInvalid) problem = "workflowOptions 必须是对象";
        else {
          const leadProblem = validateChoice(lead, { required: true });
          if (leadProblem) problem = `${roles.lead}：${leadProblem}`;
          else {
            const workerProblem = validateChoice(worker, { required: true });
            if (workerProblem) problem = `${roles.worker}：${workerProblem}`;
            else if (workflowOf(row) === "swarm") {
              const options = isPlainObject(row.workflowOptions) ? row.workflowOptions : {};
              const verifierProblem = validateVerifierModel(options.verifierModel);
              if (verifierProblem) problem = `${VERIFIER_MODEL_ERROR}${verifierProblem}`;
            }
          }
        }
      }
      if (problem) {
        row.error = problem;
        problems.push(`${row.id || "（无 id 行）"}：${problem}`);
      }
    }
    if (problems.length) {
      renderRows();
      setStatus(problems.join("；"), "bad");
      return;
    }

    const pairs = state.rows.map((row) => pairForRow(row));
    if (pairs.length > MAX_PAIRS) {
      setStatus(`最多 ${MAX_PAIRS} 组（含 auto），已拒绝保存。`, "bad");
      return;
    }
    const auto = pairs.find((pair) => pair.id === DEFAULT_PAIR_ID);
    if (!auto) {
      setStatus("缺少 auto 行（默认车道不可删），已拒绝保存。", "bad");
      return;
    }

    // no-op: the id/lead/worker/workflow/workflowOptions serialization only.
    // contextLimit never enters the comparison — catalog drift must not
    // restart the host on its own.
    // A migration-state panel (options.pairs absent, rows from the feed or
    // the fallback) ALWAYS counts as changed: saving creates the option.
    //
    // The signature alone decides. The old revision-equality clause (comparing
    // state.revision with the revision inside state.control) was tautological:
    // applyControlState assigns both from the same authoritative payload, so
    // it could never be false and only suggested a staleness check the client
    // does not do. Real staleness is the SERVER's 409 on expectedRevision,
    // which stays exactly as strong as before.
    const currentSignature = rowsSignature(pairs);
    const baseline = state.controlMode ? state.authoritativePairs : Array.isArray(state.options.pairs) ? state.options.pairs : null;
    const baselineSig = baseline ? baselineSignature(baseline) : null;
    if (baselineSig === currentSignature) {
      setStatus("未改动，未保存（组合仍是当前值）。", "");
      return;
    }

    // Captured before the POST: any edit/addition/deletion made while the
    // request is in flight bumps editVersion (or changes the row values), so
    // applyHotSaveSuccess cannot overwrite or lose it.
    const snapshot = {
      editVersion: state.editVersion,
      rows: state.rows.map((row, index) => ({
        key: row.key,
        id: row.id,
        lead: row.lead,
        worker: row.worker,
        workflow: workflowOf(row),
        workflowOptions: { ...row.workflowOptions },
        index,
        pair: pairs[index],
      })),
    };

    if (state.controlMode) {
      state.saving = true;
      updateControls();
      setStatus("热保存中…", "");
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
        applyHotSaveSuccess(saved, snapshot);
      } catch (err) {
        if (err.status === 401) {
          // The token is gone for good: keep the unsaved rows on screen (they
          // are the user's work) but freeze every writable control.
          lockWritesForDeadToken("控制令牌已失效，请返回 Magpie 重新打开；未保存编辑仍留在本页（只读）。");
        } else if (err.status === 409) {
          try {
            const latest = await fetchControlState();
            applyControlState(latest, { preserveRows: true });
          } catch (refetchError) {
            // Keep the unsaved rows even when the authoritative refetch fails…
            // unless it failed because the token died in the meantime, which
            // freezes the page exactly like a 401 on the save itself.
            if (refetchError && refetchError.status === 401) {
              lockWritesForDeadToken("控制令牌已失效，请返回 Magpie 重新打开；未保存编辑仍留在本页（只读）。");
              return;
            }
          }
          setStatus("组合已被其它窗口修改；未保存编辑已保留，请核对后再保存。", "bad");
        } else {
          setStatus(`热保存失败：${messageOf(err)}`, "bad");
        }
      } finally {
        // A dead token must NOT be re-enabled here: updateControls derives the
        // state from the predicates (deadToken/phase keep it disabled).
        state.saving = false;
        updateControls();
      }
      return;
    }

    state.saving = true;
    updateControls();
    setStatus("保存中…", "");
    try {
      // 🔴 the map is replaced wholesale on write: send back everything the
      // host holds, with the pairs table and the auto row's two legacy keys
      // changed. get() runs HERE, not at init — another editor may have
      // written since this panel loaded.
      const current = (await api.options.get()) || {};
      await api.options.set({ ...current, pairs, leadModel: auto.lead, workerModel: auto.worker });
      // Keep the panel's own baseline in step: a second click is a no-op, and
      // rows edited once pass their new object through untouched afterwards.
      state.options.pairs = pairs;
      state.rows.forEach((row, index) => {
        if (pairs[index]) row.loaded = pairs[index];
      });
      setStatus("已保存，宿主重启中", "ok");
      setTimeout(async () => {
        try {
          const back = (await api.options.get()) || {};
          const pairsBack = Array.isArray(back.pairs) ? String(back.pairs.length) : "（空）";
          const leadBack = typeof back.leadModel === "string" && back.leadModel ? back.leadModel : "（空）";
          const workerBack = typeof back.workerModel === "string" && back.workerModel ? back.workerModel : "（空）";
          setStatus(`已保存，宿主重启中。宿主回读：组合 ${pairsBack} 组，Lead=${leadBack}，Sidekick=${workerBack}`, "ok");
        } catch (err) {
          setStatus(`已保存，宿主重启中（回读失败：${messageOf(err)}）`, "ok");
        }
      }, RECHECK_MS);
    } catch (err) {
      const text = messageOf(err);
      if (/429|too many|once a second|at most|频繁/i.test(text)) {
        setStatus("保存太频繁：每秒最多 1 次，请 1 秒后再试。", "bad");
      } else {
        setStatus(`保存失败：${text}`, "bad");
      }
    } finally {
      state.saving = false;
      updateControls();
    }
  }

  /**
   * 🔴 `pairs: []` is written ONLY here, on this explicit action: the empty
   * array sends loadPairs back to pairs.json and the file stops being
   * shadowed. Deleting rows in the table never produces it (a one-row [auto]
   * list is saved instead).
   *
   * After the write succeeds, the rendered table is the PRE-RESET shadow:
   * saving it back in the same frame would re-shadow the file the user just
   * un-shadowed. The rows are cleared, saving stays locked, and the status
   * points at the explicit way back to a table: reopen the page once the
   * host has restarted (it will render the file side from the feed).
   */
  async function resetToFile() {
    const api = window.magpie;
    if (state.foreign) return;
    if (state.deadToken) {
      setStatus(DEAD_TOKEN_NOTE, "bad");
      return;
    }
    if (!isReady()) {
      setStatus("页面尚未就绪，请稍候。", "bad");
      return;
    }
    if (!state.controlMode && state.control && state.control.hot) {
      setStatus("hot 控制服务不可用；不会回退写入 Magpie 选项。", "bad");
      return;
    }
    if (state.controlMode) {
      await resetControl();
      return;
    }
    if (!api) return;
    if (state.saving || state.resetting) {
      setStatus(state.saving ? "保存进行中，请稍候…" : "页面尚未就绪，请稍候。", "");
      return;
    }
    state.resetting = true;
    updateControls();
    try {
      const current = (await api.options.get()) || {};
      await api.options.set({ ...current, pairs: [] });
      state.options.pairs = [];
      state.resetDone = true;
      state.rows = [];
      state.editVersion += 1;
      renderRows();
      setStatus("已回到 pairs.json，宿主重启后重新打开本页查看文件侧组合。", "ok");
    } catch (err) {
      const text = messageOf(err);
      if (/429|too many|once a second|at most|频繁/i.test(text)) {
        setStatus("保存太频繁：每秒最多 1 次，请 1 秒后再试。", "bad");
      } else {
        setStatus(`回到 pairs.json 失败：${text}`, "bad");
      }
    } finally {
      state.resetting = false;
      updateControls();
    }
  }

  function bind() {
    els.save.addEventListener("click", () => {
      save().catch((err) => setStatus(`保存失败：${messageOf(err)}`, "bad"));
    });
    els.add.addEventListener("click", () => {
      addRow();
    });
    els.reset.addEventListener("click", () => {
      resetToFile().catch((err) => setStatus(`回到 pairs.json 失败：${messageOf(err)}`, "bad"));
    });
    // Container-level delegation: re-renders never lose the bindings, and the
    // row identity rides on dataset.rowKey (unique per panel session).
    els.pairsList.addEventListener("click", (event) => {
      const target = event.target;
      if (!target || !target.dataset) return;
      if (target.dataset.action === "delete") deleteRow(target.dataset.rowKey);
    });
    const onRowInput = (event) => {
      const target = event.target;
      if (!target || !target.dataset) return;
      // Synthetic events on disabled controls cannot mutate the table: a
      // not-ready/dead-token/foreign/reset panel stays read-only.
      if (!rowsEditable()) return;
      const row = state.rows.find((entry) => entry.key === target.dataset.rowKey);
      if (!row) return;
      // State only: never a re-render here (except a workflow switch, which
      // changes labels and conditional-field visibility). Rebuilding the table
      // per keystroke would destroy the very control the user is typing in.
      const value = String(target.value ?? "").trim();
      let changed = false;
      let workflowChanged = false;
      if (target.dataset.role === "lead" && row.lead !== value) {
        row.lead = value;
        changed = true;
      }
      if (target.dataset.role === "worker" && row.worker !== value) {
        row.worker = value;
        changed = true;
      }
      if (target.dataset.role === "workflow") {
        const nextWorkflow = normalizeWorkflowValue(value);
        if (row.workflow !== nextWorkflow) {
          row.workflow = nextWorkflow;
          row.workflowOptionsInvalid = false;
          changed = true;
          workflowChanged = true;
        }
      }
      const option = target.dataset.option;
      if (option) {
        if (!isPlainObject(row.workflowOptions)) row.workflowOptions = {};
        const options = row.workflowOptions;
        if (INT_OPTION_KEYS.has(option)) {
          if (value === "") {
            if (option in options) {
              delete options[option];
              changed = true;
            }
          } else {
            const numeric = Number(value);
            if (Number.isFinite(numeric) && options[option] !== numeric && Number(options[option]) !== numeric) {
              options[option] = numeric;
              changed = true;
            }
          }
        } else if (option === "verifierModel") {
          const model = String(target.value ?? "").trim();
          if (model) {
            if (options.verifierModel !== model) {
              options.verifierModel = model;
              changed = true;
            }
          } else if ("verifierModel" in options) {
            delete options.verifierModel;
            changed = true;
          }
        } else if (value) {
          if (options[option] !== value) {
            options[option] = value;
            changed = true;
          }
        } else if (option in options) {
          delete options[option];
          changed = true;
        }
        if (changed) row.workflowOptionsInvalid = false;
      }
      if (changed) {
        state.editVersion += 1;
        if (workflowChanged) renderRows();
      }
    };
    // "change" covers the selects; "input" keeps the text fallback live per
    // keystroke (a save right after typing must not read a stale value).
    els.pairsList.addEventListener("change", onRowInput);
    els.pairsList.addEventListener("input", onRowInput);
    window.addEventListener("resize", postSize);
    observeSize();
  }

  async function init() {
    els.pairsList = byId("pairs-list");
    els.add = byId("add-pair");
    els.save = byId("save");
    els.reset = byId("reset-pairs");
    els.status = byId("status");
    els.where = byId("where");
    els.foreign = byId("foreign");
    els.intro = byId("intro");
    els.tip = byId("tip");
    els.feedNote = byId("feed-note");
    els.reopen = byId("reopen");
    // Synchronously, before any await: even a 0 ms click during authorization
    // meets disabled controls and the phase guards below.
    updateControls();
    bind();
    postSize();

    if (globalThis.FUSION_CONTROL_PAGE === true) {
      await initControlPage();
      return;
    }

    const api = window.magpie;
    if (!api || typeof api.options?.get !== "function") {
      setPhase("error", "bridge_missing");
      setStatus("页面桥接未加载（_magpie/bridge.js）。请在 magpie 窗口里重新打开本页。", "bad");
      return;
    }

    try {
      await api.ready;
    } catch (err) {
      setPhase("error", "handshake_failed");
      setStatus(`与 magpie 握手失败：${messageOf(err)}`, "bad");
      return;
    }

    const provider = api.context && api.context.provider;
    if (provider && typeof provider.name === "string" && provider.name) {
      els.where.textContent = provider.name;
      els.where.hidden = false;
    }
    // Only the Fusion provider's editor may write these options.
    if (!provider || provider.id !== FUSION_PROVIDER) {
      showForeignProvider();
      postSize();
      return;
    }
    // Authorization is complete: hydration starts, and the escape hatch back
    // to pairs.json becomes visible (still disabled until ready).
    setPhase("loading");
    els.reset.hidden = false;

    const control = await loadControlMetadata();
    state.control = control;
    if (control && control.ready === true) {
      await openControlPage(control);
      return;
    }
    if (control && control.hot === true) {
      state.saveLocked = true;
      setPhase("error", "hot_unavailable");
      els.feedNote.textContent = "Fusion 已处于 hot 模式，但控制服务未就绪；保存已禁用，请修复端口/服务后重新打开。";
      els.feedNote.hidden = false;
      setStatus("hot 控制服务不可用；不会回退写入 Magpie 选项。", "bad");
      return;
    }

    try {
      state.options = (await api.options.get()) || {};
    } catch (err) {
      setPhase("error", "options_failed");
      setStatus(`读取当前组合失败：${messageOf(err)}`, "bad");
      return;
    }

    const optionPairs = Array.isArray(state.options.pairs) ? state.options.pairs : null;
    const wantsFeed = !(optionPairs && optionPairs.length);
    // Independent of the handshake: models.js/pairs.js are plain scripts.
    const catalogPromise = loadCatalog();
    const feedPromise = wantsFeed ? loadPairsFeed() : Promise.resolve(null);
    const catalog = await catalogPromise;
    const feed = await feedPromise;

    state.catalog = catalog && catalog.length ? catalog : null;
    state.usingTextInputs = !state.catalog;

    // Render source priority: options.pairs (the runtime truth) -> the
    // pairs.js feed (the file side) -> one options-derived auto row.
    let rows;
    if (optionPairs && optionPairs.length) {
      rows = withAutoRow(rowsFromRaw(optionPairs));
      state.source = "options";
    } else if (feed && feed.length) {
      rows = withAutoRow(rowsFromRaw(feed));
      state.source = "feed";
    } else {
      rows = [autoRowFromOptions()];
      state.source = "missing";
    }
    state.rows = rows;

    const notes = [];
    if (state.usingTextInputs) {
      // The aggregated 手填 notice: once per panel, never per row.
      const why = catalog ? "模型清单为空（网关里没有可选的 provider/model 或路由组）" : "模型清单尚未生成（models.js 未就绪）";
      notes.push(`${why}，已改为手填：请填 provider/model 或路由组名，例如 dumate/kimi-k31、opus-anywhere。`);
    }
    if (state.source === "feed") {
      notes.push(`已从 pairs.json 载入 ${rows.length} 组；「保存组合」后由面板组合接管（options.pairs 遮蔽文件）。`);
    }
    if (state.source === "missing") {
      // Neither channel loaded: writing would pin a one-row auto list over a
      // pairs.json the panel cannot even see. Lock saving until a retry. The
      // lock REASON lives in the FIXED note (#feed-note), not the status bar:
      // row actions overwrite the status all day, but the warning (and its
      // "do not save" instruction) must stay on screen.
      state.saveLocked = true;
      els.feedNote.textContent = MISSING_FEED_WARNING;
      els.feedNote.hidden = false;
    }
    if (notes.length) setStatus(notes.join(" "), "");
    renderRows();
    // Only after hydration is the page writable.
    setPhase("ready");
    updateControls();
  }

  if (document.readyState === "loading") addEventListener("DOMContentLoaded", () => void init());
  else void init();
})();
