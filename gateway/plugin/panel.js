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
  const DEFAULT_PAIR_ID = "auto";
  // Mirrors pairs.mjs MAX_PAIRS: the saved table counts the auto row.
  const MAX_PAIRS = 12;
  const PAIR_ID_RE = /^[A-Za-z0-9._-]{1,40}$/;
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

  /** "dumate/kimi-k31" -> "kimi-k31"; used for derived display names. */
  function shortNameOf(id) {
    const split = splitId(id);
    return split ? split.model : "";
  }

  /** "Fusion · k3+hy4flash"; collapses to one name when both roles match. */
  function pairDisplayName(lead, worker) {
    const leadName = shortNameOf(lead);
    const workerName = shortNameOf(worker);
    if (!leadName) return "";
    return workerName && workerName !== leadName ? `Fusion · ${leadName}+${workerName}` : `Fusion · ${leadName}`;
  }

  /** Trust nothing from the generated file beyond what the panel needs. */
  function normalizeCatalog(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const entry of raw) {
      const split = splitId(entry && entry.id);
      if (!split || split.provider === FUSION_PROVIDER || seen.has(split.id)) continue;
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

  /** optgroup per provider; option text is the id (+ its context when known). */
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
    const groups = new Map();
    for (const model of catalog) {
      let group = groups.get(model.provider);
      if (!group) {
        group = document.createElement("optgroup");
        group.label = model.provider;
        groups.set(model.provider, group);
        select.appendChild(group);
      }
      const option = document.createElement("option");
      option.value = model.id;
      const context = formatContext(model.context);
      option.textContent = context ? `${model.id} · ${context}` : model.id;
      if (model.name && model.name !== model.model) option.title = model.name;
      group.appendChild(option);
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
    if (!value) return required ? "请选择一个模型（provider/model）" : "";
    const split = splitId(value);
    if (!split) return "请用 provider/model 形式，例如 dumate/kimi-k31";
    if (split.provider === FUSION_PROVIDER) return "不能选 fusion 自身（会递归回本插件）";
    return "";
  }

  /** Non-color cue for an error: the color alone must not carry the meaning. */
  const ERROR_PREFIX = "⚠ ";
  /** Said whenever the control token is gone: only a reopen can fix it. */
  const DEAD_TOKEN_NOTE = "控制令牌已失效，请返回 Magpie 重新打开；本页不再保存。";
  /** The rows whose error blames one role, and the rest (row-level problems). */
  const LEAD_ERROR = "Lead：";
  const WORKER_ERROR = "Sidekick：";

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
        rows.push({ key, id: "", loaded: null, lead: "", worker: "", error: "条目不是对象，请删除后重建" });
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
      const lead = typeof raw.lead === "string" ? raw.lead.trim() : "";
      const worker = typeof raw.worker === "string" ? raw.worker.trim() : "";
      if (!error && lead) {
        const leadProblem = validateChoice(lead, { required: false });
        if (leadProblem) error = `Lead：${leadProblem}`;
      }
      if (!error && worker) {
        const workerProblem = validateChoice(worker, { required: false });
        if (workerProblem) error = `Sidekick：${workerProblem}`;
      }
      rows.push({ key, id, loaded: raw, lead, worker, error });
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
    const derived = pairDisplayName(row.lead, row.worker);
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
      input.placeholder = "provider/model";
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
      placeholder: role === "lead" ? "（未设置——请选择 Lead）" : "（未设置——Sidekick 将与 Lead 相同）",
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

    const view = { row, wrap, head, name, badge, del: null, pickers: {}, error: null, last: null };
    for (const role of ROLES) {
      const control = pickerFor(row, role);
      const label = document.createElement("label");
      label.htmlFor = control.id;
      label.textContent = role === "lead" ? "Lead" : "Sidekick";
      wrap.appendChild(label);
      wrap.appendChild(control);
      view.pickers[role] = { control, kind: state.usingTextInputs ? "input" : "select" };
    }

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

  /** Bring one row's DOM up to date with its row object (only what changed). */
  function updateRowView(view) {
    const row = view.row;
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
    if (view.del) view.del.disabled = state.deadToken || state.foreign;

    for (const role of ROLES) {
      const picker = view.pickers[role];
      const value = role === "lead" ? row.lead : row.worker || row.lead;
      if (picker.kind === "select") {
        populate(picker.control, state.catalog ?? [], value, {
          placeholder: role === "lead" ? "（未设置——请选择 Lead）" : "（未设置——Sidekick 将与 Lead 相同）",
          keepValue: role === "worker" ? "（当前值）" : "",
        });
      } else if (picker.control.value !== value) {
        picker.control.value = value;
      }
      // A dead token (401) or a foreign editor: nothing in this row may be
      // edited or deleted until the page is reopened.
      picker.control.disabled = state.deadToken || state.foreign;
    }

    if (first || view.last.error !== text) {
      view.error.textContent = text;
      view.error.hidden = !text;
    }
    // The message is associated with the control it blames: aria-describedby
    // points at it, aria-invalid flags the control. A row-level problem (bad
    // id, not-an-object) blames no single picker, so the whole group describes
    // it and both pickers point at it for reachability.
    const blamed = row.error.startsWith(LEAD_ERROR) ? "lead" : row.error.startsWith(WORKER_ERROR) ? "worker" : null;
    for (const role of ROLES) {
      const control = view.pickers[role].control;
      if (row.error) control.setAttribute("aria-describedby", view.error.id);
      else control.removeAttribute("aria-describedby");
      if (row.error && blamed === role) control.setAttribute("aria-invalid", "true");
      else control.removeAttribute("aria-invalid");
    }
    if (row.error && blamed === null) view.wrap.setAttribute("aria-describedby", view.error.id);
    else view.wrap.removeAttribute("aria-describedby");
    view.last = { head, badge, deletable, error: text };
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
      els.add.disabled = state.deadToken || state.foreign;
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
    els.add.disabled = state.deadToken || state.foreign || state.rows.length >= MAX_PAIRS;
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
    if (state.deadToken || state.foreign) {
      // Nothing may be added once the token is gone: the row could never be
      // saved from this page.
      setStatus(state.deadToken ? DEAD_TOKEN_NOTE : FOREIGN_PROVIDER_NOTE, "bad");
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
      error: "",
    });
    state.rowSeq += 1;
    renderRows();
    setStatus("已本地新建组合（保存后生效）。", "");
  }

  function deleteRow(key) {
    const row = state.rows.find((entry) => entry.key === key);
    if (!row || row.id === DEFAULT_PAIR_ID) return;
    if (state.deadToken || state.foreign) {
      // The rows stay readable (they are the user's unsaved work), but the
      // table is frozen: no delete may reach a save that can no longer happen.
      setStatus(state.deadToken ? DEAD_TOKEN_NOTE : FOREIGN_PROVIDER_NOTE, "bad");
      return;
    }
    // The id stays in usedPairIds: it is never handed to a new row again.
    state.rows = state.rows.filter((entry) => entry.key !== key);
    renderRows();
    setStatus(`已本地删除 ${row.id}（保存后生效）。${DELETE_NOTE}`, "");
  }

  /**
   * One row as it would be saved. Untouched rows pass the loaded object
   * through VERBATIM (hand names, CLI limits, failover policy); only rows the
   * user edited are rebuilt, mirroring applyOptionOverrides.
   */
  function pairForRow(row) {
    const lead = row.lead.trim();
    const worker = row.worker.trim() || lead; // Sidekick 空 = 同 Lead
    const loaded = row.loaded;
    if (loaded && typeof loaded === "object" && loaded.lead === lead && loaded.worker === worker) {
      return loaded;
    }
    if (loaded && typeof loaded === "object") {
      const next = { id: loaded.id, name: pairDisplayName(lead, worker), lead, worker };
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
      return next;
    }
    // A brand-new row: name from the roles; NO contextLimit — the runtime
    // resolver declares the Lead's catalog window, never a panel-derived one.
    return { id: row.id, name: pairDisplayName(lead, worker), lead, worker };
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
    els.save.disabled = true;
    els.add.disabled = true;
    els.reset.disabled = true;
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
    els.save.disabled = true;
    els.reset.disabled = true;
    els.add.disabled = true;
    showReopen(message);
    renderRows();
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
      // state.source is deliberately NOT written here: nothing reads a
      // "control" source (the control page has no render-source notes), so the
      // assignment was dead. The three launcher sources keep theirs.
    }
    els.reset.hidden = !authoritative.hot;
    els.save.disabled = state.deadToken || Boolean(authoritative.error);
    if (authoritative.error) {
      els.feedNote.textContent = `hot pairs 文件错误：${authoritative.error}`;
      els.feedNote.hidden = false;
      setStatus(`hot pairs 文件错误：${authoritative.error}`, "bad");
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
    els.save.disabled = true;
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
    const catalogPromise = loadCatalog();
    let authoritative;
    try {
      authoritative = await fetchControlState();
    } catch (err) {
      if (err.status === 401) lockWritesForDeadToken("控制令牌已失效，请返回 Magpie 重新打开。");
      else setStatus(`读取权威组合失败：${messageOf(err)}`, "bad");
      await catalogPromise;
      return;
    }
    const catalog = await catalogPromise;
    state.catalog = catalog && catalog.length ? catalog : null;
    state.usingTextInputs = !state.catalog;
    applyControlState(authoritative);
    if (state.usingTextInputs && !authoritative.error) setStatus("模型清单尚未就绪，已改为手填 provider/model。", "");
  }

  async function resetControl() {
    els.reset.disabled = true;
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
      els.reset.disabled = state.deadToken;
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

    // Materialize each row's effective sidekick, then re-validate the whole
    // table with the same rule set used at render time (a hand-edited row
    // keeps its inline error; an edit the user just made gets a fresh one).
    const problems = [];
    const seenIds = new Set();
    for (const row of state.rows) {
      row.error = "";
      const lead = row.lead.trim();
      const worker = row.worker.trim() || lead;
      let problem = "";
      if (!PAIR_ID_RE.test(row.id)) {
        problem = `id 不合法（${JSON.stringify(row.id || null)}）`;
      } else if (seenIds.has(row.id)) {
        problem = `重复 id ${row.id}（首个生效）`;
      } else {
        seenIds.add(row.id);
        const leadProblem = validateChoice(lead, { required: true });
        if (leadProblem) problem = `Lead：${leadProblem}`;
        else {
          const workerProblem = validateChoice(worker, { required: true });
          if (workerProblem) problem = `Sidekick：${workerProblem}`;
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

    // no-op: the id/lead/worker serialization only. contextLimit never enters
    // the comparison — catalog drift must not restart the host on its own.
    // A migration-state panel (options.pairs absent, rows from the feed or
    // the fallback) ALWAYS counts as changed: saving creates the option.
    //
    // The signature alone decides. The old revision-equality clause (comparing
    // state.revision with the revision inside state.control) was tautological:
    // applyControlState assigns both from the same authoritative payload, so
    // it could never be false and only suggested a staleness check the client
    // does not do. Real staleness is the SERVER's 409 on expectedRevision,
    // which stays exactly as strong as before.
    const currentSignature = JSON.stringify(pairs.map((pair) => ({ id: pair.id, lead: pair.lead, worker: pair.worker })));
    const baseline = state.controlMode ? state.authoritativePairs : Array.isArray(state.options.pairs) ? state.options.pairs : null;
    const baselineSignature = baseline
      ? JSON.stringify(
          baseline.map((entry) => {
            const lead = typeof entry?.lead === "string" ? entry.lead.trim() : "";
            const worker = typeof entry?.worker === "string" ? entry.worker.trim() : "";
            return { id: String(entry?.id ?? ""), lead, worker: worker || lead };
          }),
        )
      : null;
    if (baselineSignature === currentSignature) {
      setStatus("未改动，未保存（组合仍是当前值）。", "");
      return;
    }

    if (state.controlMode) {
      els.save.disabled = true;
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
        applyControlState({ ...saved, hot: true, mode: "hot" });
        setStatus("已热保存，下一条请求生效；请在 Magpie 点一次「重新获取模型」。", "ok");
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
        // A dead token must NOT be re-enabled here: that was the bug.
        els.save.disabled = state.deadToken || Boolean(state.control && state.control.error);
      }
      return;
    }

    els.save.disabled = true;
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
      els.save.disabled = state.saveLocked || state.foreign || state.resetDone;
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
    if (!state.controlMode && state.control && state.control.hot) {
      setStatus("hot 控制服务不可用；不会回退写入 Magpie 选项。", "bad");
      return;
    }
    if (state.controlMode) {
      await resetControl();
      return;
    }
    if (!api) return;
    els.reset.disabled = true;
    try {
      const current = (await api.options.get()) || {};
      await api.options.set({ ...current, pairs: [] });
      state.options.pairs = [];
      state.resetDone = true;
      state.rows = [];
      renderRows();
      els.save.disabled = true;
      setStatus("已回到 pairs.json，宿主重启后重新打开本页查看文件侧组合。", "ok");
    } catch (err) {
      const text = messageOf(err);
      if (/429|too many|once a second|at most|频繁/i.test(text)) {
        setStatus("保存太频繁：每秒最多 1 次，请 1 秒后再试。", "bad");
      } else {
        setStatus(`回到 pairs.json 失败：${text}`, "bad");
      }
    } finally {
      els.reset.disabled = false;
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
      const row = state.rows.find((entry) => entry.key === target.dataset.rowKey);
      if (!row) return;
      // State only: never a re-render here. Rebuilding the table per keystroke
      // would destroy the very control the user is typing in.
      const value = String(target.value ?? "").trim();
      if (target.dataset.role === "lead") row.lead = value;
      if (target.dataset.role === "worker") row.worker = value;
    };
    // "change" covers the selects; "input" keeps the text fallback live per
    // keystroke (a save right after typing must not read a stale value).
    els.pairsList.addEventListener("change", onRowInput);
    els.pairsList.addEventListener("input", onRowInput);
    window.addEventListener("resize", postSize);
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
    bind();
    postSize();

    if (globalThis.FUSION_CONTROL_PAGE === true) {
      await initControlPage();
      return;
    }

    const api = window.magpie;
    if (!api || typeof api.options?.get !== "function") {
      setStatus("页面桥接未加载（_magpie/bridge.js）。请在 magpie 窗口里重新打开本页。", "bad");
      return;
    }

    try {
      await api.ready;
    } catch (err) {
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
    // Writable from here on: show the escape hatch back to pairs.json.
    els.reset.hidden = false;

    // Authorization is complete before metadata is read or navigation starts.
    const control = await loadControlMetadata();
    state.control = control;
    if (control && control.ready === true) {
      await openControlPage(control);
      return;
    }
    if (control && control.hot === true) {
      state.saveLocked = true;
      els.save.disabled = true;
      els.reset.disabled = true;
      els.add.disabled = true;
      els.feedNote.textContent = "Fusion 已处于 hot 模式，但控制服务未就绪；保存已禁用，请修复端口/服务后重新打开。";
      els.feedNote.hidden = false;
      setStatus("hot 控制服务不可用；不会回退写入 Magpie 选项。", "bad");
      return;
    }

    try {
      state.options = (await api.options.get()) || {};
    } catch (err) {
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
      const why = catalog ? "模型清单为空（网关里没有可选的 provider/model）" : "模型清单尚未生成（models.js 未就绪）";
      notes.push(`${why}，已改为手填：请填 provider/model，例如 dumate/kimi-k31。`);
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
      els.save.disabled = true;
      els.feedNote.textContent = MISSING_FEED_WARNING;
      els.feedNote.hidden = false;
    }
    if (notes.length) setStatus(notes.join(" "), "");
    renderRows();
  }

  if (document.readyState === "loading") addEventListener("DOMContentLoaded", () => void init());
  else void init();
})();
