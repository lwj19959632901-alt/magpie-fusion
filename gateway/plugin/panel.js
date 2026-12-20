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
// The three workflow cards link to the same keyed rows the user edits. Adding,
// switching and deleting are local until 「保存组合」 writes a table snapshot.
// In legacy mode a non-empty `pairs` shadows pairs.json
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
  const VERIFIER_MODEL_ERROR = "验证者模型：";
  const FOREIGN_PROVIDER_NOTE = "此面板只管理 Fusion 供应商的 Lead/Sidekick。";
  const MISSING_FEED_WARNING =
    "文件侧组合未加载，保存将只写 auto 一行并遮蔽 pairs.json——重试或重启宿主后再保存。";
  const DELETE_NOTE = "已删组合的 id 可能仍留在 magpie 模型列表（已注册模型不 drop）；选它会自动落到 auto。";
  const REFRESH_NOTE = "请在 Magpie 的 Fusion 供应商页点「重新获取模型」，再选择对应组合名或调用 id。";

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
    resetConfirmOpen: false,
    requireModels: false,
    retryVisible: false,
    loadSeq: 0,
    recheckSeq: 0,
    catalog: null,
    rowSeq: 0, // internal row keys, unique per panel session
    usedPairIds: new Set(), // every id seen or handed out this session
    controlMode: false,
    control: null,
    token: "",
    returnUrl: "",
    revision: null,
    authoritativePairs: [],
    baselinePairs: [], // persisted rows the current draft is compared with
  };

  // Transactional readiness: nothing writable is enabled until the page has
  // finished authorizing and hydrating its rows. Every disabled state derives
  // from these predicates so a stale button can never outlive its phase.
  const isReady = () => state.phase === "ready";
  const baseWritable = () => isReady() && !state.foreign && !state.deadToken && !state.resetDone;
  const rowsEditable = () => baseWritable() && !state.resetConfirmOpen &&
    !(state.controlMode && state.control && state.control.error);
  const canAdd = () => rowsEditable() && state.rows.length < MAX_PAIRS;
  const canSave = () => baseWritable() && !state.resetConfirmOpen && !state.saveLocked &&
    !state.saving && !state.resetting && !(state.control && state.control.error);
  const canStartReset = () => baseWritable() && !state.resetConfirmOpen && !state.resetting && !state.saving;
  const canConfirmReset = () => state.resetConfirmOpen && baseWritable() && !state.resetting && !state.saving;
  const canRetry = () => state.controlMode && state.retryVisible && !state.foreign && !state.deadToken &&
    !state.saving && !state.resetting && !state.resetConfirmOpen;

  function setPhase(phase, reason = "") {
    state.phase = phase;
    state.phaseReason = reason;
    renderModeCards();
    updateControls();
  }

  function updateControls() {
    if (els.add) els.add.disabled = !canAdd();
    if (els.save) els.save.disabled = !canSave();
    if (els.reset) els.reset.disabled = !canStartReset();
    if (els.resetConfirm) els.resetConfirm.hidden = !state.resetConfirmOpen;
    if (els.cancelReset) els.cancelReset.disabled = !(state.resetConfirmOpen && !state.resetting);
    if (els.confirmReset) els.confirmReset.disabled = !canConfirmReset();
    if (els.retry) {
      els.retry.hidden = !state.retryVisible;
      els.retry.disabled = !canRetry();
    }
    for (const button of Object.values(els.createButtons ?? {})) button.disabled = !canAdd();
    const editable = rowsEditable();
    for (const button of els.modeLinkButtons ?? []) button.disabled = !editable;
    for (const view of rowViews.values()) {
      for (const role of ROLES) {
        const picker = view.pickers[role];
        if (picker && picker.control) picker.control.disabled = !editable;
      }
      if (view.workflowControl) view.workflowControl.disabled = !editable;
      for (const radio of Object.values(view.workflowRadios ?? {})) radio.disabled = !editable;
      for (const control of Object.values(view.optionControls ?? {})) control.disabled = !editable;
      if (view.del) view.del.disabled = !editable;
    }
  }

  const byId = (id) => document.getElementById(id);

  function messageOf(err) {
    if (!err) return "未知错误";
    return String(err.message || err);
  }

  /** A panel is as tall as what it draws; zero is "not laid out yet". */
  function postSize() {
    const root = document.documentElement;
    if (!root || typeof root.getBoundingClientRect !== "function") return;
    const measured = Number(root.getBoundingClientRect().height);
    if (!Number.isFinite(measured) || measured <= 0) return;
    const height = Math.min(2400, Math.ceil(measured));
    parent.postMessage({ magpie: 1, method: "size", params: { height } }, "*");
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
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt - 1]));
      try {
        // Cache-bust the very first attempt too: a stale catalog would hide
        // rows the user just saved and name them from yesterday's list.
        await loadScript(state.controlMode ? `${CONTROL_MODELS_SRC}?t=${Date.now()}` : `${MODELS_SRC}?t=${Date.now()}`);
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
   * option text is the id (+ its context when known).
   */
  function populate(select, catalog, current, { placeholder, keepValue } = {}) {
    const value = typeof current === "string" ? current.trim() : "";
    const key = catalogKey(catalog);
    const label = placeholder ?? "";
    const suffix = keepValue ?? "";
    // The live <select> is left alone when its catalog version, current value
    // and decorations are unchanged: an open dropdown and keyboard focus
    // survive a re-render of the table.
    const prior = selectRenderState.get(select);
    if (prior && prior.catalogVersion === key.version && prior.placeholder === label &&
        prior.keepValue === suffix && prior.value === value) {
      if (select.value !== value) select.value = value;
      return;
    }
    selectRenderState.set(select, { catalogVersion: key.version, placeholder: label, keepValue: suffix, value });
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
    const taken = new Set();
    for (const raw of Array.isArray(rawList) ? rawList : []) {
      const id = raw && typeof raw === "object" && !Array.isArray(raw) && typeof raw.id === "string" ? raw.id.trim() : "";
      const key = takeRowKey(id, previous, taken);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        rows.push({
          key,
          id: "",
          rawId: undefined,
          malformed: true,
          loaded: null,
          lead: "",
          worker: "",
          workflow: DEFAULT_WORKFLOW,
          workflowOptions: {},
          workflowOptionsInvalid: false,
          error: "",
        });
        continue;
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
      const lead = typeof raw.lead === "string" ? raw.lead.trim() : "";
      const worker = typeof raw.worker === "string" ? raw.worker.trim() : "";
      rows.push({
        key, id, rawId: raw.id, malformed: false, loaded: raw, lead, worker,
        workflow, workflowOptions, workflowOptionsInvalid, error: "",
      });
    }
    refreshRowErrors(rows, false);
    return rows;
  }

  /**
   * Recompute every row's validation message from its live state. Empty lead
   * is allowed until a save has been attempted (`requireModels`), matching
   * the picker's placeholder; after that, fixing a field clears its message
   * immediately without rebuilding any control.
   */
  function refreshRowErrors(rows, requireModels = false) {
    const seen = new Set();
    for (const row of rows) {
      let error = "";
      if (row.malformed) {
        error = "条目不是对象，请删除后重建";
      } else if (!PAIR_ID_RE.test(row.id)) {
        const rawId = row.rawId !== undefined ? row.rawId : row.id || null;
        error = `id 不合法（${JSON.stringify(rawId)}），只允许 1-40 个 [A-Za-z0-9._-]`;
      } else if (seen.has(row.id)) {
        error = `重复 id ${row.id}（首个生效）`;
      } else {
        seen.add(row.id);
        const wfProblem = workflowProblemOf(row.workflow);
        if (wfProblem) error = wfProblem;
        else if (row.workflowOptionsInvalid) error = "workflowOptions 必须是对象";
        else {
          const workflow = workflowOf(row);
          const roles = roleLabelsFor(workflow);
          const lead = typeof row.lead === "string" ? row.lead.trim() : "";
          const worker = typeof row.worker === "string" ? row.worker.trim() : "";
          const leadProblem = validateChoice(lead, { required: requireModels });
          if (leadProblem) error = `${roles.lead}：${leadProblem}`;
          else if (worker) {
            const workerProblem = validateChoice(worker, { required: requireModels });
            if (workerProblem) error = `${roles.worker}：${workerProblem}`;
          }
          if (!error && workflow === "swarm") {
            const options = isPlainObject(row.workflowOptions) ? row.workflowOptions : {};
            const verifierProblem = validateVerifierModel(options.verifierModel);
            if (verifierProblem) error = `${VERIFIER_MODEL_ERROR}${verifierProblem}`;
          }
        }
      }
      row.error = error;
    }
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

  /**
   * The header/card name follows what this row would save: untouched rows
   * keep a custom loaded name verbatim, edited ones get the workflow prefix
   * for their current roles.
   */
  function rowHeadName(row) {
    const pair = pairForRow(row);
    if (pair && typeof pair.name === "string" && pair.name.trim()) return pair.name.trim();
    const derived = pairDisplayName(row.lead, row.worker || row.lead, workflowOf(row));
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
    wrap.tabIndex = -1;
    wrap.dataset.rowKey = row.key;
    // A named group: a screen reader announces WHICH pair the controls and
    // the delete key belong to before reading them.
    wrap.setAttribute("role", "group");
    const head = document.createElement("div");
    head.className = "pair-head";
    const modeBadge = document.createElement("span");
    modeBadge.className = "pair-mode";
    const name = document.createElement("span");
    name.className = "pair-name";
    name.id = `pair-name-${row.key}`;
    wrap.setAttribute("aria-labelledby", name.id);
    const badge = document.createElement("span");
    badge.className = "pair-id";
    const callId = document.createElement("code");
    callId.className = "pair-call";
    const draftBadge = document.createElement("span");
    draftBadge.className = "pair-draft";
    draftBadge.hidden = true;
    head.appendChild(modeBadge);
    head.appendChild(name);
    head.appendChild(badge);
    head.appendChild(callId);
    head.appendChild(draftBadge);
    wrap.appendChild(head);

    const view = {
      row,
      wrap,
      head,
      name,
      modeBadge,
      badge,
      callId,
      draftBadge,
      del: null,
      pickers: {},
      labels: {},
      workflowControl: null,
      workflowRadios: {},
      optionGroups: {},
      optionControls: {},
      error: null,
      last: null,
    };

    // Workflow selector: a native radio fieldset segments Fusion / Swarm /
    // Advisor. Arrow keys move within the group and switching never rebuilds
    // the row (labels, fields, cards and titles update in place).
    const workflowFieldset = document.createElement("fieldset");
    workflowFieldset.className = "pair-workflow";
    workflowFieldset.id = `pair-workflow-${row.key}`;
    workflowFieldset.dataset.rowKey = row.key;
    workflowFieldset.dataset.role = "workflow";
    const legend = document.createElement("legend");
    legend.textContent = "协作模式";
    const segments = document.createElement("div");
    segments.className = "segments";
    for (const value of WORKFLOWS) {
      const segment = document.createElement("label");
      segment.className = "segment";
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.id = `pair-workflow-${row.key}-${value}`;
      radio.name = `pair-workflow-${row.key}`;
      radio.value = value;
      radio.dataset.rowKey = row.key;
      radio.dataset.role = "workflow";
      const text = document.createElement("span");
      text.textContent = WORKFLOW_DISPLAY_NAMES[value];
      segment.htmlFor = radio.id;
      segment.appendChild(radio);
      segment.appendChild(text);
      segments.appendChild(segment);
      view.workflowRadios[value] = radio;
    }
    workflowFieldset.appendChild(legend);
    workflowFieldset.appendChild(segments);
    wrap.appendChild(workflowFieldset);
    view.workflowControl = workflowFieldset;

    const fields = document.createElement("div");
    fields.className = "pair-fields";
    for (const role of ROLES) {
      const control = pickerFor(row, role);
      const label = document.createElement("label");
      label.htmlFor = control.id;
      label.dataset.roleLabel = role;
      label.textContent = roleLabelsFor(workflowOf(row))[role];
      fields.appendChild(label);
      fields.appendChild(control);
      view.labels[role] = label;
      view.pickers[role] = { control, kind: state.usingTextInputs ? "input" : "select" };
    }
    wrap.appendChild(fields);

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
  function updateRowView(view, { syncValues = true, skipControl = null } = {}) {
    const row = view.row;
    const workflow = workflowOf(row);
    const roles = roleLabelsFor(workflow);
    const head = rowHeadName(row);
    const badge = row.id === DEFAULT_PAIR_ID ? "auto · 默认车道" : row.id;
    const modeText = WORKFLOW_DISPLAY_NAMES[workflow];
    const callText = `调用 id: fusion/${row.id || "（无 id）"}`;
    const draft = isRowDraft(row);
    const deletable = row.id !== DEFAULT_PAIR_ID;
    const text = row.error ? ERROR_PREFIX + row.error : "";
    const first = view.last === null;
    if (first || view.last.head !== head) view.name.textContent = head;
    if (first || view.last.mode !== modeText) view.modeBadge.textContent = modeText;
    if (first || view.last.badge !== badge) view.badge.textContent = badge;
    if (first || view.last.call !== callText) view.callId.textContent = callText;
    if (first || view.last.draft !== draft) {
      view.draftBadge.textContent = draft ? "草稿" : "";
      view.draftBadge.hidden = !draft;
    }
    if (first || view.last.deletable !== deletable) syncDeleteKey(view, deletable);
    if (view.del) {
      // "删除" alone is the same name on every row — name the pair instead.
      view.del.setAttribute("aria-label", `删除组合 ${badge || head || "（未命名）"}`);
    }

    // Workflow drives the radio choice, role labels and visible fields.
    for (const value of WORKFLOWS) {
      const radio = view.workflowRadios[value];
      const checked = value === workflow;
      if (radio.checked !== checked) radio.checked = checked;
    }
    for (const role of ROLES) {
      if (view.labels[role].textContent !== roles[role]) view.labels[role].textContent = roles[role];
    }
    view.optionGroups.advisor.hidden = workflow !== "advisor";
    view.optionGroups.swarm.hidden = workflow !== "swarm";

    for (const role of ROLES) {
      const picker = view.pickers[role];
      const value = role === "lead" ? row.lead : row.worker || row.lead;
      if (!syncValues && picker.control === skipControl) continue;
      if (picker.kind === "select") {
        populate(picker.control, state.catalog ?? [], value, {
          placeholder: pickerPlaceholder(workflow, role),
          keepValue: role === "worker" ? "（当前值）" : "",
        });
      } else if (picker.control.value !== value) {
        picker.control.value = value;
      }
    }

    const options = isPlainObject(row.workflowOptions) ? row.workflowOptions : {};
    const optionValues = {
      mode: options.mode === "proactive" ? "proactive" : "on_demand",
      reviewEverySteps: String(optionNumberOr(options, "reviewEverySteps", 10)),
      maxWorkers: String(optionNumberOr(options, "maxWorkers", 3)),
      verifierModel: typeof options.verifierModel === "string" ? options.verifierModel.trim() : "",
    };
    for (const [key, control] of Object.entries(view.optionControls)) {
      if (!syncValues && control === skipControl) continue;
      if (control.value !== optionValues[key]) control.value = optionValues[key];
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
    const radios = Object.values(view.workflowRadios);
    const controls = [
      ...Object.values(view.workflowRadios),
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
              ? radios.find((radio) => radio.value === workflow) || radios[0]
              : null;
    for (const control of controls) {
      if (row.error) control.setAttribute("aria-describedby", view.error.id);
      else control.removeAttribute("aria-describedby");
      if (row.error && (control === invalidControl || (blamed === "workflow" && radios.includes(control)))) {
        control.setAttribute("aria-invalid", "true");
      } else control.removeAttribute("aria-invalid");
    }
    if (row.error) {
      view.workflowControl.setAttribute("aria-describedby", view.error.id);
      if (blamed === "workflow") view.workflowControl.setAttribute("aria-invalid", "true");
      else view.workflowControl.removeAttribute("aria-invalid");
    } else {
      view.workflowControl.removeAttribute("aria-describedby");
      view.workflowControl.removeAttribute("aria-invalid");
    }
    if (row.error && blamed === null) view.wrap.setAttribute("aria-describedby", view.error.id);
    else view.wrap.removeAttribute("aria-describedby");
    view.last = { head, mode: modeText, badge, call: callText, draft, deletable, error: text };
  }

  function rememberRowIds(rows) {
    for (const row of Array.isArray(rows) ? rows : []) {
      const id = row && typeof row.id === "string" ? row.id.trim() : "";
      if (id) state.usedPairIds.add(id);
    }
  }

  /** Does this editable row still have the persisted pair's identity/options? */
  function rowMatchesPair(row, pair) {
    if (!pair || typeof pair !== "object" || Array.isArray(pair)) return false;
    const pairId = String(pair.id ?? "").trim();
    const lead = typeof pair.lead === "string" ? pair.lead.trim() : "";
    const worker = (typeof pair.worker === "string" ? pair.worker.trim() : "") || lead;
    const rowLead = typeof row.lead === "string" ? row.lead.trim() : "";
    const rowWorker = (typeof row.worker === "string" ? row.worker.trim() : "") || rowLead;
    if (pairId !== row.id || lead !== rowLead || worker !== rowWorker) return false;
    const workflow = workflowOf(row);
    if (JSON.stringify(workflowSigValue(pair.workflow)) !== JSON.stringify(workflowSigValue(row.workflow))) return false;
    return sameOptions(
      normalizeWorkflowOptions(workflow, row.workflowOptions),
      normalizeWorkflowOptions(workflow, pair.workflowOptions),
    );
  }

  /** A new row, or a row edited away from what was loaded/last saved. */
  function isRowDraft(row) {
    if (!row || !row.loaded || typeof row.loaded !== "object" || Array.isArray(row.loaded)) return true;
    return !rowMatchesPair(row, row.loaded);
  }

  /** The table differs from the persisted baseline (unsaved local work). */
  function isDirty() {
    if (!state.rows.length && !(Array.isArray(state.baselinePairs) && state.baselinePairs.length)) return false;
    const current = rowsSignature(state.rows.map(pairForRow));
    const baseline = baselineSignature(Array.isArray(state.baselinePairs) ? state.baselinePairs : []);
    return current !== baseline;
  }

  function updateDirtyIndicator() {
    if (!els.dirty) return;
    els.dirty.hidden = !isDirty();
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

  function focusRowControl(row, role = "lead") {
    if (!row) return;
    const view = rowViews.get(row.key);
    if (!view) return;
    const picker = view.pickers[role];
    if (picker && picker.control && !picker.control.disabled) focusElement(picker.control);
    else focusElement(view.wrap);
  }

  function revealRow(key) {
    if (!isReady() || state.foreign || state.deadToken || state.resetConfirmOpen) return;
    const view = rowViews.get(key);
    if (view) focusElement(view.wrap);
  }

  function denyEditFeedback() {
    if (state.deadToken) setStatus(DEAD_TOKEN_NOTE, "bad");
    else if (state.foreign) setStatus(FOREIGN_PROVIDER_NOTE, "bad");
    else if (state.resetConfirmOpen) setStatus("请先确认是否放弃草稿并重置。", "bad");
    else if (state.resetDone) setStatus("已回到 pairs.json，宿主重启后重新打开本页查看文件侧组合。", "bad");
    else if (state.controlMode && state.control && state.control.error) {
      setStatus("hot pairs 文件错误，编辑已锁定；请先重试加载或回到 pairs.json 重新读取。", "bad");
    } else setStatus("页面尚未就绪，请稍候。", "bad");
  }

  /** Preferred mode id, with -2/-3 suffixes after an existing or used id. */
  function availableModeId(workflow) {
    const base = WORKFLOWS.includes(workflow) ? workflow : DEFAULT_WORKFLOW;
    const taken = new Set(state.usedPairIds);
    for (const row of state.rows) if (row && row.id) taken.add(row.id);
    for (let index = 1; index < 1000; index += 1) {
      const candidate = index === 1 ? base : `${base}-${index}`;
      if (PAIR_ID_RE.test(candidate) && !taken.has(candidate)) return candidate;
    }
    return null;
  }

  /** One-click card creation: local draft only, cloned roles, fresh options. */
  function createMode(workflow) {
    if (!WORKFLOWS.includes(workflow)) return;
    if (!rowsEditable()) {
      denyEditFeedback();
      return;
    }
    if (state.rows.length >= MAX_PAIRS) {
      setStatus(`最多 ${MAX_PAIRS} 组（含 auto），已达上限。`, "bad");
      return;
    }
    const auto = state.rows.find((row) => row.id === DEFAULT_PAIR_ID);
    const firstWithLead = state.rows.find((row) => row !== auto && typeof row.lead === "string" && row.lead.trim());
    const base = (auto && typeof auto.lead === "string" && auto.lead.trim() ? auto : firstWithLead) || auto || state.rows[0];
    const lead = base && typeof base.lead === "string" ? base.lead.trim() : "";
    const baseWorker = base && typeof base.worker === "string" ? base.worker.trim() : "";
    const worker = baseWorker || lead;
    const id = availableModeId(workflow);
    if (!id) {
      setStatus("没有可用的组合 id，请先删除一个组合。", "bad");
      return;
    }
    const row = {
      key: `r${state.rowSeq}`,
      id,
      loaded: null,
      lead,
      worker,
      workflow,
      workflowOptions: {}, // never copy another workflow's incompatible options
      workflowOptionsInvalid: false,
      error: "",
    };
    state.rowSeq += 1;
    state.rows.push(row);
    state.usedPairIds.add(id);
    state.editVersion += 1;
    refreshRowErrors(state.rows, state.requireModels);
    renderRows();
    focusRowControl(row, "lead");
    setStatus(`已本地新建 ${WORKFLOW_DISPLAY_NAMES[workflow]} 草稿 ${id}（保存后生效）。`, "");
  }

  /** Three mode cards: state, saved/draft combinations and one-click create. */
  function renderModeCards() {
    const holder = els.workflowCards;
    els.modeLinkButtons = [];
    if (!holder) return;
    if (state.foreign) {
      holder.hidden = true;
      return;
    }
    holder.hidden = false;
    const busy = state.phase === "authorizing" || state.phase === "loading";
    for (const workflow of WORKFLOWS) {
      // `auto` is the default lane for every mode, not a named mode-specific
      // combination: keep it out of the three cards so an only-auto table
      // still offers 「一键创建」 for all three modes.
      const rows = state.rows.filter((row) => row.id !== DEFAULT_PAIR_ID && workflowOf(row) === workflow);
      const stateEl = els.modeState ? els.modeState[workflow] : null;
      const links = els.modeLinks ? els.modeLinks[workflow] : null;
      const createButton = els.createButtons ? els.createButtons[workflow] : null;
      const statusText = !rows.length
        ? (busy ? "加载中" : "未配置")
        : (rows.some((row) => isRowDraft(row) || Boolean(row.error)) ? "草稿" : "已保存");
      if (stateEl && stateEl.textContent !== statusText) stateEl.textContent = statusText;
      if (links) {
        links.replaceChildren();
        links.hidden = !rows.length;
        for (const row of rows) {
          const name = rowHeadName(row) || "（未命名）";
          const call = `fusion/${row.id || "（无 id）"}`;
          const link = document.createElement("button");
          link.type = "button";
          link.className = "mode-link";
          link.dataset.cardAction = "focus";
          link.dataset.rowKey = row.key;
          link.dataset.workflow = workflow;
          link.setAttribute("aria-label", `定位到组合 ${name}，调用 id: ${call}`);
          const label = document.createElement("span");
          label.className = "mode-name";
          label.textContent = name;
          const idText = document.createElement("code");
          idText.className = "mode-link-id";
          idText.textContent = `调用 id: ${call}`;
          const go = document.createElement("span");
          go.className = "mode-link-go";
          go.textContent = row.error ? "查看错误" : isRowDraft(row) ? "继续编辑" : "定位编辑";
          link.appendChild(label);
          link.appendChild(idText);
          link.appendChild(go);
          link.disabled = !rowsEditable();
          link.addEventListener("click", () => revealRow(row.key));
          links.appendChild(link);
          els.modeLinkButtons.push(link);
        }
      }
      if (createButton) createButton.hidden = Boolean(rows.length) || !isReady() || state.resetDone;
    }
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
      renderModeCards();
      updateDirtyIndicator();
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
    renderModeCards();
    updateDirtyIndicator();
    updateControls();
    postSize();
  }

  /**
   * `p-<base36 seconds>-<random>`: the random suffix avoids two windows
   * creating a row in the same second; usedPairIds avoids reuse in this page.
   */
  function randomPairSuffix() {
    const source = globalThis.crypto;
    if (source && typeof source.getRandomValues === "function") {
      try {
        const values = new Uint32Array(2);
        source.getRandomValues(values);
        return Array.from(values, (value) => value.toString(36)).join("");
      } catch { /* non-secure context */ }
    }
    return `${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 8)}`.slice(0, 12);
  }

  function newPairId() {
    const tick = Math.floor(Date.now() / 1000);
    const base = `p-${tick.toString(36)}`;
    let id = `${base}-${randomPairSuffix()}`;
    let attempts = 0;
    while (state.usedPairIds.has(id) && attempts < 32) {
      id = `${base}-${randomPairSuffix()}`;
      attempts += 1;
    }
    while (state.usedPairIds.has(id)) id = `${base}-${state.rowSeq++}`;
    state.usedPairIds.add(id);
    return id;
  }

  function addRow() {
    if (!rowsEditable()) {
      // Nothing may be added before the page is ready or once the token is
      // gone: the row could never be saved from this page.
      denyEditFeedback();
      return;
    }
    if (state.rows.length >= MAX_PAIRS) {
      setStatus(`最多 ${MAX_PAIRS} 组（含 auto），已达上限。`, "bad");
      return;
    }
    const row = {
      key: `r${state.rowSeq}`,
      id: newPairId(),
      loaded: null,
      lead: "",
      worker: "",
      workflow: DEFAULT_WORKFLOW,
      workflowOptions: {},
      workflowOptionsInvalid: false,
      error: "",
    };
    state.rowSeq += 1;
    state.rows.push(row);
    state.usedPairIds.add(row.id);
    state.editVersion += 1;
    refreshRowErrors(state.rows, state.requireModels);
    renderRows();
    focusRowControl(row, "lead");
    setStatus("已本地新建组合（保存后生效）。", "");
  }

  function deleteRow(key) {
    const index = state.rows.findIndex((entry) => entry.key === key);
    const row = index >= 0 ? state.rows[index] : null;
    if (!row || row.id === DEFAULT_PAIR_ID) return;
    if (!rowsEditable()) {
      // The rows stay readable (they are the user's unsaved work), but the
      // table is frozen: no delete may reach a save that can no longer happen.
      denyEditFeedback();
      return;
    }
    // The id stays in usedPairIds: it is never handed to a new row again.
    state.usedPairIds.add(row.id);
    state.rows = state.rows.filter((entry) => entry.key !== key);
    state.editVersion += 1;
    refreshRowErrors(state.rows, state.requireModels);
    renderRows();
    const neighbor = state.rows[Math.min(index, state.rows.length - 1)];
    if (neighbor) focusRowControl(neighbor, "lead");
    else if (els.add && !els.add.disabled) focusElement(els.add);
    setStatus(`已本地删除 ${row.id}（保存后生效）。`, "");
  }

  function sameOptions(a, b) {
    if (!isPlainObject(a) || !isPlainObject(b)) return false;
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
    if (loaded && typeof loaded === "object" && !Array.isArray(loaded)) {
      const loadedLead = typeof loaded.lead === "string" ? loaded.lead.trim() : "";
      const loadedWorkerRaw = typeof loaded.worker === "string" ? loaded.worker.trim() : "";
      const loadedWorker = loadedWorkerRaw || loadedLead;
      const loadedWorkflowRaw = loaded.workflow;
      const loadedWorkflowValid =
        loadedWorkflowRaw === undefined || loadedWorkflowRaw === null ||
        (typeof loadedWorkflowRaw === "string" &&
          (loadedWorkflowRaw.trim() === "" || WORKFLOWS.includes(loadedWorkflowRaw.trim())));
      const sameWorkflow = loadedWorkflowValid && normalizeWorkflowValue(loadedWorkflowRaw) === workflow;
      const rowOptionsEmpty = isPlainObject(row.workflowOptions) && Object.keys(row.workflowOptions).length === 0;
      const loadedOptionsMissing = loaded.workflowOptions === undefined || loaded.workflowOptions === null ||
        !isPlainObject(loaded.workflowOptions) || Object.keys(loaded.workflowOptions).length === 0;
      const sameRawOptions = loadedOptionsMissing
        ? rowOptionsEmpty
        : !row.workflowOptionsInvalid && isPlainObject(row.workflowOptions) &&
          sameOptions(row.workflowOptions, loaded.workflowOptions);
      const sameRawInvalidWorkflow = !loadedWorkflowValid && row.workflow === loadedWorkflowRaw;
      // An untouched row passes its ORIGINAL object through, including
      // hand-written names, unknown workflow options and policy fields. The
      // comparison uses normalized roles/workflow + raw option contents so
      // explicit defaults (""/fusion/{}) never count as an edit.
      if (lead === loadedLead && worker === loadedWorker &&
          (sameWorkflow || sameRawInvalidWorkflow) && sameRawOptions) return loaded;
      const next = { id: loaded.id, name: pairDisplayName(lead, worker, workflow), lead, worker };
      if (workflow !== DEFAULT_WORKFLOW) next.workflow = workflow;
      if (hasOptions) next.workflowOptions = workflowOptions;
      if (lead === loadedLead) {
        // The limits describe the LEAD, and it did not change: a worker-only
        // swap must not lose a CLI-set limit.
        if (loaded.contextLimit !== undefined) next.contextLimit = loaded.contextLimit;
        if (loaded.outputLimit !== undefined) next.outputLimit = loaded.outputLimit;
      } else {
        // The lead changed: loaded limits describe the OLD lead — never copy
        // them; the runtime resolver declares the new lead's catalog window.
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

  /** Canonical workflow value for signatures: keep invalid raw values distinct
   * so repairing a hand-edited row is a save, not a no-op. */
  function workflowSigValue(value) {
    if (value === undefined || value === null) return DEFAULT_WORKFLOW;
    if (typeof value === "string") {
      const raw = value.trim();
      if (!raw) return DEFAULT_WORKFLOW;
      return WORKFLOWS.includes(raw) ? raw : { invalid: value };
    }
    return { invalid: value };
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
        const lead = typeof pair?.lead === "string" ? pair.lead.trim() : "";
        const worker = typeof pair?.worker === "string" ? pair.worker.trim() : "";
        return {
          id: String(pair?.id ?? ""),
          lead,
          worker: worker || lead,
          workflow: workflowSigValue(pair?.workflow),
          workflowOptions: normalizeWorkflowOptions(workflow, pair?.workflowOptions),
        };
      }),
    );
  }

  /** The same normalization applied to an authoritative/options baseline. */
  function baselineSignature(pairs) {
    if (!Array.isArray(pairs)) return null;
    return rowsSignature(pairs);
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
      if (!savedPair || String(savedPair.id ?? "") !== snap.id) continue;
      const workflow = workflowOf(row);
      const lead = row.lead.trim();
      const worker = row.worker.trim() || lead;
      if (
        row.id === snap.id &&
        lead === snap.lead &&
        worker === snap.worker &&
        workflow === snap.workflow &&
        JSON.stringify(normalizeWorkflowOptions(workflow, row.workflowOptions)) ===
          JSON.stringify(snap.workflowOptions)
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
    state.revision = typeof saved?.revision === "string" ? saved.revision : state.revision;
    state.authoritativePairs = savedPairs;
    state.baselinePairs = savedPairs;
    const savedError = typeof saved?.error === "string" ? saved.error : "";
    state.control = { ...(state.control ?? {}), ...saved, hot: true, mode: "hot", error: savedError };
    state.retryVisible = Boolean(savedError);
    state.resetConfirmOpen = false;
    state.requireModels = false;
    if (savedError) configureReopen();
    else els.reopen.hidden = true;
    if (savedError) {
      els.feedNote.textContent = `hot pairs 文件错误：${savedError}`;
      els.feedNote.hidden = false;
    } else {
      els.feedNote.textContent = "";
      els.feedNote.hidden = true;
    }
    refreshLoadedForSnapshot(snapshot, savedPairs);
    rememberRowIds(state.rows);
    refreshRowErrors(state.rows, false);
    els.reset.hidden = !state.control.hot;
    renderRows();
    const stillDirty = isDirty();
    const refresh = saved && saved.requiresModelRefresh === false
      ? "组合列表未变，无需刷新模型列表。"
      : "请在 Magpie 点一次「重新获取模型」，让组合列表与新增 id 可用。";
    if (savedError) {
      setStatus(`hot pairs 文件错误：${savedError}`, "bad");
    } else if (stillDirty) {
      setStatus(`已热保存已捕获的快照；保存期间的新编辑/新增/删除仍未保存，请再次保存。${refresh}`, "bad");
    } else {
      setStatus(`已热保存，下一条请求生效；${refresh}`, "ok");
    }
  }

  /**
   * Magpie draws this panel in every provider's editor, but it edits the
   * Fusion plugin's options. Any other provider gets the note and no writable
   * controls; save() refuses too, so nothing can ever be written from there.
   */
  function showForeignProvider() {
    state.foreign = true;
    state.retryVisible = false;
    state.resetConfirmOpen = false;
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
    if (els.workflowCards) els.workflowCards.hidden = true;
    if (els.dirty) els.dirty.hidden = true;
    if (els.retry) els.retry.hidden = true;
    if (els.resetConfirm) els.resetConfirm.hidden = true;
    setPhase("error", "foreign");
    setStatus("", "");
  }

  function configureReopen() {
    if (!els.reopen) return;
    els.reopen.hidden = false;
    els.reopen.href = state.returnUrl || "";
    els.reopen.target = "_self";
  }

  function showReopen(message) {
    configureReopen();
    setStatus(message, "bad");
  }

  /**
   * A 401 means the host rotated its token: this page can never write again,
   * so every writable control stays dead until the page is reopened. Without
   * this, save()'s finally re-enabled the button and the next click just
   * 401s again. Non-401 errors use the separate retry/reopen path below.
   */
  function lockWritesForDeadToken(message) {
    state.deadToken = true;
    state.retryVisible = false;
    state.resetConfirmOpen = false;
    state.phase = "error";
    state.phaseReason = "dead_token";
    showReopen(message);
    renderRows();
  }

  /** A non-401 control-page error: keep drafts visible, offer reload/reopen. */
  function failControlPage(message) {
    state.phase = "error";
    state.phaseReason = "control_error";
    state.retryVisible = true;
    state.resetConfirmOpen = false;
    showReopen(message);
    renderModeCards();
    updateDirtyIndicator();
    updateControls();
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
    const auth = authoritative && typeof authoritative === "object" ? authoritative : {};
    state.revision = typeof auth.revision === "string" ? auth.revision : state.revision;
    state.authoritativePairs = Array.isArray(auth.pairs) ? auth.pairs : [];
    state.control = auth;
    if (!preserveRows) {
      state.rows = auth.error ? [] : withAutoRow(rowsFromRaw(state.authoritativePairs));
      state.baselinePairs = state.rows.map(pairForRow);
      state.requireModels = false;
      state.resetConfirmOpen = false;
      rememberRowIds(state.rows);
      // A programmatic row replacement is a new edit baseline.
      state.editVersion += 1;
    } else {
      // Keep the unsaved rows verbatim; the server's latest table is only the
      // new baseline to compare against (and adopt where this row already matches).
      state.baselinePairs = state.authoritativePairs;
      const byId = new Map();
      for (const pair of state.authoritativePairs) {
        const id = pair && typeof pair.id === "string" ? pair.id.trim() : "";
        if (id) byId.set(id, pair);
      }
      for (const row of state.rows) {
        const pair = byId.get(row.id);
        if (pair && rowMatchesPair(row, pair)) row.loaded = pair;
      }
      rememberRowIds(state.rows);
    }
    els.reset.hidden = !auth.hot;
    if (auth.error) {
      els.feedNote.textContent = `hot pairs 文件错误：${auth.error}`;
      els.feedNote.hidden = false;
      setStatus(`hot pairs 文件错误：${auth.error}`, "bad");
    } else {
      els.feedNote.textContent = "";
      els.feedNote.hidden = true;
    }
    renderRows();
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

  async function loadControlPage({ preserveRows = false } = {}) {
    if (!state.controlMode || state.deadToken || state.foreign) return;
    const requestId = ++state.loadSeq;
    const keepDirty = preserveRows && state.rows.length > 0 && isDirty();
    state.retryVisible = false;
    state.resetConfirmOpen = false;
    const catalogPromise = loadCatalog().catch(() => null);
    setPhase("loading", "control_load");
    els.reopen.hidden = true;
    setStatus("正在加载权威组合与模型…", "");
    let authoritative;
    try {
      authoritative = await fetchControlState();
    } catch (err) {
      if (requestId !== state.loadSeq) return;
      if (err && err.status === 401) {
        lockWritesForDeadToken("控制令牌已失效，请返回 Magpie 重新打开；本页不再保存。");
        return;
      }
      if (state.deadToken || state.foreign) return;
      failControlPage(`读取权威组合失败：${messageOf(err)}。可点「重试加载」或返回 Magpie 重新打开。`);
      void catalogPromise;
      return;
    }
    const catalog = await catalogPromise;
    if (requestId !== state.loadSeq) return;
    state.catalog = catalog && catalog.length ? catalog : null;
    state.usingTextInputs = !state.catalog;
    applyControlState(authoritative, { preserveRows: keepDirty });
    const stillDraft = keepDirty && isDirty();
    state.retryVisible = Boolean(authoritative && authoritative.error);
    if (authoritative && authoritative.error) configureReopen();
    else els.reopen.hidden = true;
    setPhase("ready", "control_ready");
    if (authoritative && authoritative.error) {
      setStatus(
        `hot pairs 文件错误：${authoritative.error}。可重试加载、回到 pairs.json 重新读取，或返回 Magpie 重新打开。${stillDraft ? "未保存草稿仍保留（只读）。" : ""}`,
        "bad",
      );
    } else if (stillDraft) {
      setStatus("已重新读取权威组合；未保存编辑仍保留，请核对后再保存。", "bad");
    } else if (state.usingTextInputs) {
      setStatus("模型清单尚未就绪，已改为手填 provider/model 或路由组名。", "");
    } else {
      setStatus("", "");
    }
  }

  async function retryControlLoad() {
    if (!canRetry()) return;
    await loadControlPage({ preserveRows: true });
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
    await loadControlPage();
  }

  async function resetControl() {
    if (!canStartReset()) return;
    state.resetting = true;
    state.resetConfirmOpen = false;
    updateControls();
    setStatus("正在重新读取 hot pairs.json…", "");
    try {
      const authoritative = await fetchControlReset();
      applyControlState(authoritative);
      state.retryVisible = Boolean(authoritative && authoritative.error);
      if (authoritative && authoritative.error) {
        configureReopen();
        setStatus(`hot pairs 文件错误：${authoritative.error}。可重试加载、回到 pairs.json 重新读取，或返回 Magpie 重新打开。`, "bad");
      } else {
        els.reopen.hidden = true;
        setStatus(`已重新读取 hot pairs.json； Magpie 选项未被修改。${REFRESH_NOTE}`, "ok");
      }
    } catch (err) {
      if (err && err.status === 401) {
        lockWritesForDeadToken("控制令牌已失效，请返回 Magpie 重新打开；本页不再保存。");
      } else if (!state.deadToken && !state.foreign) {
        failControlPage(`重新读取失败：${messageOf(err)}。可点「重试加载」或返回 Magpie 重新打开。`);
      }
    } finally {
      // A dead token stays dead: the finally must not re-enable anything.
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
    if (state.resetConfirmOpen) {
      setStatus("请先确认是否放弃草稿并重置。", "bad");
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
    if (state.controlMode && state.control && state.control.error) {
      setStatus(`hot pairs 文件错误：${state.control.error}。请先重试加载或回到 pairs.json 重新读取。`, "bad");
      return;
    }
    if (state.saving) {
      setStatus("保存进行中，请稍候…", "");
      return;
    }

    // Validate the WHOLE current table (empty leads are required at save
    // time; fixing a field clears its message live on the next change).
    state.requireModels = true;
    refreshRowErrors(state.rows, true);
    const problems = state.rows
      .filter((row) => row.error)
      .map((row) => `${row.id || "（无 id 行）"}：${row.error}`);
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
    // restart the host on its own. A migration-state panel (options.pairs
    // absent/empty, rows from the feed or fallback) still writes on save.
    const currentSignature = rowsSignature(pairs);
    const baseline = state.controlMode ? state.authoritativePairs : Array.isArray(state.options.pairs) ? state.options.pairs : null;
    const baselineSig = baseline ? baselineSignature(baseline) : null;
    if (baselineSig === currentSignature) {
      setStatus("未改动，未保存（组合仍是当前值）。", "");
      return;
    }

    // Captured before the POST: any edit/addition/deletion made while the
    // request is in flight is compared against THIS snapshot, never indices.
    const snapshot = {
      editVersion: state.editVersion,
      rows: state.rows.map((row, index) => {
        const workflow = workflowOf(row);
        const lead = row.lead.trim();
        const worker = row.worker.trim() || lead;
        return {
          key: row.key,
          id: row.id,
          lead,
          worker,
          workflow,
          workflowOptions: normalizeWorkflowOptions(workflow, row.workflowOptions),
          index,
          pair: pairs[index],
        };
      }),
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
        if (err && err.status === 401) {
          // The token is gone for good: keep the unsaved rows on screen (they
          // are the user's work) but freeze every writable control.
          lockWritesForDeadToken("控制令牌已失效，请返回 Magpie 重新打开；未保存编辑仍留在本页（只读），本页不再保存。");
        } else if (err && err.status === 409) {
          let latest = null;
          let refetchError = null;
          try {
            latest = await fetchControlState();
          } catch (failure) {
            refetchError = failure;
          }
          if (refetchError && refetchError.status === 401) {
            lockWritesForDeadToken("控制令牌已失效，请返回 Magpie 重新打开；未保存编辑仍留在本页（只读），本页不再保存。");
          } else if (refetchError) {
            failControlPage(`组合已被其它窗口修改；未保存编辑已保留，但重新读取权威组合失败：${messageOf(refetchError)}。可点「重试加载」或返回 Magpie 重新打开。`);
          } else {
            applyControlState(latest, { preserveRows: true });
            state.retryVisible = Boolean(latest && latest.error);
            if (latest && latest.error) {
              configureReopen();
              setStatus(
                `组合已被其它窗口修改；未保存编辑已保留，但 hot pairs 文件错误：${latest.error}。可点「重试加载」或返回 Magpie 重新打开。`,
                "bad",
              );
            } else {
              els.reopen.hidden = true;
              setStatus("组合已被其它窗口修改；未保存编辑已保留，请核对后再保存。", "bad");
            }
          }
        } else if (!state.deadToken && !state.foreign) {
          failControlPage(`热保存失败：${messageOf(err)}。可点「重试加载」或返回 Magpie 重新打开。`);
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
    state.recheckSeq += 1;
    const saveSeq = state.recheckSeq;
    updateControls();
    setStatus("保存中…", "");
    try {
      // 🔴 the map is replaced wholesale on write: send back everything the
      // host holds, with the pairs table and the auto row's two legacy keys
      // changed. get() runs HERE, not at init — another editor may have
      // written since this panel loaded.
      const current = (await api.options.get()) || {};
      await api.options.set({ ...current, pairs, leadModel: auto.lead, workerModel: auto.worker });
      // The persisted baseline is the SNAPSHOT that was actually written.
      // Backfill loaded only on rows unchanged since that snapshot; edits,
      // additions and deletions during the await keep their own state/baseline.
      state.options.pairs = pairs;
      state.options.leadModel = auto.lead;
      state.options.workerModel = auto.worker;
      state.baselinePairs = pairs;
      state.requireModels = false;
      refreshLoadedForSnapshot(snapshot, pairs);
      rememberRowIds(state.rows);
      refreshRowErrors(state.rows, false);
      renderRows();
      const stillDirty = isDirty();
      if (stillDirty) {
        setStatus("已保存快照（宿主重启中）；保存期间的新编辑/新增/删除仍未保存，请再次保存。", "bad");
      } else {
        setStatus(`已保存，宿主重启中。${REFRESH_NOTE}`, "ok");
        setTimeout(async () => {
          if (saveSeq !== state.recheckSeq) return;
          try {
            const back = (await api.options.get()) || {};
            if (saveSeq !== state.recheckSeq || isDirty()) return;
            const pairsBack = Array.isArray(back.pairs) ? String(back.pairs.length) : "（空）";
            const leadBack = typeof back.leadModel === "string" && back.leadModel ? back.leadModel : "（空）";
            const workerBack = typeof back.workerModel === "string" && back.workerModel ? back.workerModel : "（空）";
            setStatus(`已保存，宿主重启中。宿主回读：组合 ${pairsBack} 组，Lead=${leadBack}，Sidekick=${workerBack}。${REFRESH_NOTE}`, "ok");
          } catch (err) {
            if (saveSeq !== state.recheckSeq || isDirty()) return;
            setStatus(`已保存，宿主重启中（回读失败：${messageOf(err)}）。${REFRESH_NOTE}`, "ok");
          }
        }, RECHECK_MS);
      }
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
    if (state.resetConfirmOpen) {
      setStatus("请先确认是否放弃草稿并重置。", "bad");
      return;
    }
    if (state.resetDone) {
      setStatus("已回到 pairs.json，宿主重启后重新打开本页查看文件侧组合。", "");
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
    if (!canStartReset()) {
      setStatus(state.saving ? "保存进行中，请稍候…" : "正在回到 pairs.json，请稍候…", "");
      return;
    }
    state.resetting = true;
    updateControls();
    setStatus("正在回到 pairs.json…", "");
    try {
      const current = (await api.options.get()) || {};
      await api.options.set({ ...current, pairs: [] });
      state.options.pairs = [];
      state.resetDone = true;
      state.resetConfirmOpen = false;
      state.requireModels = false;
      state.recheckSeq += 1;
      state.rows = [];
      state.baselinePairs = [];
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

  /** Reset is destructive: dirty drafts need an explicit inline confirmation. */
  async function requestReset() {
    if (state.foreign) return;
    if (state.deadToken) {
      setStatus(DEAD_TOKEN_NOTE, "bad");
      return;
    }
    if (state.resetDone) {
      setStatus("已回到 pairs.json，宿主重启后重新打开本页查看文件侧组合。", "");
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
    if (state.resetting) {
      setStatus("正在回到 pairs.json，请稍候…", "");
      return;
    }
    if (state.saving) {
      setStatus("保存进行中，请稍候…", "");
      return;
    }
    if (state.resetConfirmOpen) return;
    if (isDirty()) {
      state.resetConfirmOpen = true;
      updateControls();
      setStatus("有未保存的更改，请确认「保留草稿」或「放弃草稿并重置」。", "");
      focusElement(els.cancelReset);
      return;
    }
    await performReset();
  }

  async function performReset() {
    state.resetConfirmOpen = false;
    updateControls();
    if (state.controlMode) await resetControl();
    else await resetToFile();
  }

  function cancelReset() {
    if (!state.resetConfirmOpen) return;
    state.resetConfirmOpen = false;
    updateControls();
    setStatus("已保留草稿，未重置。", "");
    focusElement(els.reset);
  }

  function confirmReset() {
    if (!canConfirmReset()) return;
    state.resetConfirmOpen = false;
    updateControls();
    void performReset().catch((err) => setStatus(`回到 pairs.json 失败：${messageOf(err)}`, "bad"));
  }

  function bind() {
    els.save.addEventListener("click", () => {
      save().catch((err) => setStatus(`保存失败：${messageOf(err)}`, "bad"));
    });
    els.add.addEventListener("click", () => {
      addRow();
    });
    els.reset.addEventListener("click", () => {
      requestReset().catch((err) => setStatus(`回到 pairs.json 失败：${messageOf(err)}`, "bad"));
    });
    if (els.cancelReset) els.cancelReset.addEventListener("click", cancelReset);
    if (els.confirmReset) els.confirmReset.addEventListener("click", confirmReset);
    if (els.retry) {
      els.retry.addEventListener("click", () => {
        retryControlLoad().catch((err) => {
          if (!state.deadToken && !state.foreign) {
            failControlPage(`重试加载失败：${messageOf(err)}。可再试或返回 Magpie 重新打开。`);
          }
        });
      });
    }
    for (const workflow of WORKFLOWS) {
      const button = els.createButtons ? els.createButtons[workflow] : null;
      if (button) {
        button.addEventListener("click", () => {
          createMode(workflow);
        });
      }
    }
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
      const rawValue = String(target.value ?? "");
      const value = rawValue.trim();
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
        const workflow = workflowOf(row);
        const spec = WORKFLOW_OPTION_SPECS[workflow] ? WORKFLOW_OPTION_SPECS[workflow][option] : null;
        if (!isPlainObject(row.workflowOptions)) row.workflowOptions = {};
        const options = row.workflowOptions;
        const optionChangedBefore = changed;
        if (spec && spec.kind === "int") {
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
        } else if (spec && spec.kind === "model") {
          if (value) {
            if (options[option] !== value) {
              options[option] = value;
              changed = true;
            }
          } else if (option in options) {
            delete options[option];
            changed = true;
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
        if (changed && !optionChangedBefore) row.workflowOptionsInvalid = false;
      }
      if (!changed) return;
      state.editVersion += 1;
      refreshRowErrors(state.rows, state.requireModels);
      if (workflowChanged) {
        // Keyed reconciliation updates labels, visible options, errors, cards
        // and titles in place: the radio node and its focus stay alive.
        renderRows();
        return;
      }
      const view = rowViews.get(row.key);
      if (view) {
        view.row = row;
        updateRowView(view, { syncValues: false, skipControl: target });
      }
      renderModeCards();
      updateDirtyIndicator();
      updateControls();
      postSize();
    };
    // "change" covers the selects/radios; "input" keeps the text fallback live
    // per keystroke (a save right after typing must not read a stale value).
    els.pairsList.addEventListener("change", onRowInput);
    els.pairsList.addEventListener("input", onRowInput);
    window.addEventListener("resize", postSize);
    window.addEventListener("beforeunload", (event) => {
      if (!isDirty()) return;
      event.preventDefault();
      event.returnValue = "";
    });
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
    els.workflowCards = byId("workflow-cards");
    els.modeState = {
      fusion: byId("state-fusion"),
      swarm: byId("state-swarm"),
      advisor: byId("state-advisor"),
    };
    els.modeLinks = {
      fusion: byId("links-fusion"),
      swarm: byId("links-swarm"),
      advisor: byId("links-advisor"),
    };
    els.createButtons = {
      fusion: byId("create-fusion"),
      swarm: byId("create-swarm"),
      advisor: byId("create-advisor"),
    };
    els.dirty = byId("dirty");
    els.retry = byId("retry");
    els.resetConfirm = byId("reset-confirm");
    els.resetQuestion = byId("reset-question");
    els.cancelReset = byId("cancel-reset");
    els.confirmReset = byId("discard-reset");
    els.deleteNote = byId("delete-note");
    if (els.deleteNote) els.deleteNote.textContent = DELETE_NOTE;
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
    setPhase("loading", "launcher_load");
    setStatus("正在加载组合与模型…", "");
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
    rememberRowIds(rows);
    state.baselinePairs = rows.map(pairForRow);
    state.requireModels = false;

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
    setStatus(notes.join(" "), "");
    renderRows();
    // Only after hydration is the page writable.
    setPhase("ready");
  }

  if (document.readyState === "loading") addEventListener("DOMContentLoaded", () => void init());
  else void init();
})();
