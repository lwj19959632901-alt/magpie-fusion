// gateway/plugin/panel.js — the Swarm panel (0.30: partitioned ledger sections).
//
// Apache-2.0. Original to this repository.
//
// The plugin is Swarm-only: one ledger column — call id, the two roles
// (协调者 / 工人), the two options (验证者 / 并发工人), the state and the
// remark — grouped into labelled sections (更新说明 / 组合管理 / 当前组合 /
// 选项与状态 / 最近一次运行 / 选模型指南). 更新说明 is the folded "what's new"
// bar at the top: it appears only when .generated/update.js reports a newer
// GitHub Release than the installed version, opens to the release notes plus
// how to update, and disappears once the installed version catches up. Below
// it, one sentence (导语) says what the plugin does and that it costs more.
// Each role and option cell carries a short hint on its own line (tipOf).
// 选模型指南 is folded behind one button; its six short tips stay in the DOM
// and no repaint folds them back. Exactly ONE roaming native <select> covers the cell
// under the pointer or focus (showPicker() throws in a cross-origin iframe):
// the user's own click or Alt+Down/F4/Space opens its native list. Classic
// script (no modules), zero dependencies, no markup injection anywhere: every
// cell is (re)built with createElement + textContent and only when its
// signature changes.
//
// options.pairs is the ONLY source of truth: saving is explicit per column
// (表格上方「保存」) through the host's native options.get/options.set.
// options.set replaces the WHOLE options object, so an apply re-reads first
// and carries every non-pairs key back verbatim. It also re-locates the row
// it edits by the DERIVED call id (never by object identity — every get
// returns a fresh deserialized object), refuses to write when that row was
// changed or removed elsewhere, and passes every other row through byte for
// byte (including rows this panel does not own). The panel never writes an
// empty table (an empty table IS "unconfigured"; park the mode with 停用
// instead). The admission rules the engine applies (pairs.mjs
// validatePair / sanitizePairs / strictSwarmFilter) are mirrored by the pure
// functions below and pinned against the engine by test/panel-parity.test.mjs,
// so the two views cannot fork.
//
// 🔴 Magpie draws a `provider`-slot panel in EVERY provider's editor, while
// the options written here belong to the Swarm plugin. The startup gate
// checks the editor's provider id first: any other provider gets a two-line
// note and no writable control, and options.set stays unreachable.
(function () {
  "use strict";

  var MODES = [
    {
      id: "swarm",
      name: "Swarm",
      roles: { lead: "协调者", worker: "工人" },
      options: [
        { key: "verifierModel", label: "验证者", kind: "model" },
        { key: "maxWorkers", label: "并发工人", kind: "int", min: 1, max: 4, default: 3 },
      ],
    },
  ];
  var MODE = {};
  MODES.forEach(function (m) {
    MODE[m.id] = m;
  });
  // ---- 触点清单：加一行选项 / 加一个状态词要碰的地方（登记在此，不靠记忆兜底）----
  // 新增选项行：MODES[].options、OPT、ROWS、ORDER、keyOf、dirtyCol（DIRTY_SLOTS）、
  // editable、tipOf（格内短提示）、paintValue（漏加分支会抛「paintValue 未登记
  // 选项键」并指回本清单）、listSpec、commit（新的 model 键要跟随工人重置，见 commit
  // 的 follows）、pairFor、slotBad、undo、isModelCell、bad-id 的 fields 表。
  // 测试钉点：panel-write.test.mjs 的 payload 断言、panel-parity.test.mjs 的
  // ADMISSION_CASES 与 MODES.options ↔ WORKFLOW_OPTION_SPECS 规格对拍、pairs.test.mjs
  // 的 WORKFLOW_OPTION_SPECS 钉点。
  // 用户文案中点名选项标签的措辞：admissionNote 的 empty-lead 与 bad-options 两条、
  // paintHead 的 bad-options title、空态 hint、点击未就绪格子时的 statusLine（三处
  // 『工人和验证者』、两处『验证者』或『并发工人』）、tipOf 的验证者提示，以及选模型
  // 指南列表里讲「〃 同工人」、验证者和并发工人的几条 li。按措辞 grep 定位，不写
  // 行号——本清单自身插行即令行号作废。
  // 新增状态词：stateWord、listSpec 的 st items、commit 与 paintStatus 的 st 分支、
  // test/visual/run.mjs 的 P4 词表。
  // The two option rows: 验证者 sits right under 工人 so its 〃 literally means
  // "same as the cell above".
  var OPT = { swarm: { a: "verifierModel", b: "maxWorkers" } };
  var ROWS = ["id", "lead", "worker", "a", "b", "st"];
  // The slots a column diff watches (dirtyCol / undo). "id" stays out on
  // purpose: dirtyCell("id") compares the options bag too, so it fires on a
  // storedBad.options flip even when nothing visible was edited.
  var DIRTY_SLOTS = ROWS.slice(1);
  // The ledger's display order, with the section bands that split it.
  var ORDER = [
    { k: "id" },
    { band: "角色" },
    { k: "lead" },
    { k: "worker" },
    { band: "选项与状态" },
    { k: "a" },
    { k: "b" },
    { k: "st" },
    { k: "arm" },
    { k: "nt" },
  ];
  /** The engine's PAIR_ID_PATTERN (pairs.mjs): 1-64 of [A-Za-z0-9._+-]. */
  var ID_PATTERN = /^[A-Za-z0-9._+-]{1,64}$/;
  /** pairs.mjs DEFAULT_WORKFLOW: the default is omitted on write. */
  var DEFAULT_WORKFLOW = "swarm";

  var app = document.getElementById("app");
  var park = document.getElementById("park");
  var bannerEl = document.getElementById("banner");
  var hintEl = document.getElementById("hint");
  var statusEl = document.getElementById("status");

  function clone(x) {
    return JSON.parse(JSON.stringify(x));
  }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }
  /** A section title that is a real heading for assistive technology. */
  function secTitle(text) {
    var n = el("span", "sec-t", text);
    n.setAttribute("role", "heading");
    n.setAttribute("aria-level", "2");
    return n;
  }
  // The mirrored pure functions below are lifted out of THIS FILE'S SOURCE
  // TEXT by test/panel-parity.test.mjs (brace matching) and pinned against
  // pairs.mjs: keep { } out of their string/regex literals, and register every
  // new mirrored function in that file's names array or it silently goes untested.
  function short(id) {
    // mirrors pairs.mjs pairShortName
    var raw = String(id == null ? "" : id).trim();
    var i = raw.indexOf("/");
    return i >= 0 ? raw.slice(i + 1).trim() : raw;
  }
  function prov(id) {
    // mirrors pairs.mjs providerSegment
    var raw = String(id == null ? "" : id).trim();
    var i = raw.indexOf("/");
    return i > 0 ? raw.slice(0, i).trim() : raw;
  }
  /** The call id is derived from the model combination (same short names and
   *  slug rule as pairs.mjs pairComboId). */
  function slug(t) {
    return String(t == null ? "" : t)
      .replace(/[^A-Za-z0-9._+-]+/g, "-")
      .replace(/^-+|-+$/g, "");
  }
  function comboOf(lead, worker) {
    var l = slug(short(lead));
    var w = slug(short(worker));
    if (!l) return "";
    return w && w !== l ? l + "+" + w : l;
  }
  function callIdOf(lead, worker) {
    return "swarm/" + (comboOf(lead, worker) || "…");
  }
  function callIdOfSlot(s) {
    return callIdOf(s && s.lead, s ? effWorker(s) : "");
  }
  /** A raw options row -> its derived call-id suffix. */
  function derivedId(row) {
    return comboOf(row && row.lead, row ? row.worker : "");
  }
  function fmtCtx(n) {
    if (!n) return "200K";
    // One precision: a rounded-to-integer x.0M shows as xM, so 1_000_000 and
    // 1_048_576 do not read as 1M next to 1.0M in the same list.
    if (n >= 1e6) return (n % 1e6 === 0 ? String(n / 1e6) : (n / 1e6).toFixed(1).replace(/\.0$/, "")) + "M";
    return Math.round(n / 1000) + "K";
  }
  /** provider/model, or a bare routing-group name (no slash). "" is NOT valid.
   *  Mirrors pairs.mjs isRoutableModelId (both sides of the FIRST "/" must be
   *  non-empty after trimming). */
  function validId(v) {
    if (typeof v !== "string") return false;
    var raw = v.trim();
    if (!raw) return false;
    var i = raw.indexOf("/");
    if (i < 0) return true;
    if (i <= 0) return false;
    return raw.slice(0, i).trim() !== "" && raw.slice(i + 1).trim() !== "";
  }
  /** A ref that would route back into this plugin. Mirrors pairs.mjs
   *  isSwarmSelfRef (bare names carry the :<effort> / [1m] suffix Magpie
   *  strips before the provider lookup). */
  function selfRef(v) {
    if (typeof v !== "string") return false;
    var raw = v.trim();
    if (!raw) return false;
    if (raw.indexOf("/") >= 0) return prov(raw).toLowerCase() === "swarm" || prov(raw).toLowerCase() === "weave" || prov(raw).toLowerCase() === "fusion";
    // Mirror pairs.mjs stripRoutingGroupRefSuffix: the [1m] mark is matched
    // case-sensitively, the :<effort> suffix case-insensitively, then the
    // provider lookup lowercases the rest.
    var seg = raw;
    if (seg.slice(-4) === "[1m]") seg = seg.slice(0, -4).trim();
    seg = seg.replace(/:(none|minimal|low|medium|high|xhigh|max|off)$/i, "").trim().toLowerCase();
    return seg === "swarm" || seg === "weave" || seg === "fusion";
  }
  function specOf(mode, key) {
    return MODE[mode].options.filter(function (o) {
      return o.key === key;
    })[0];
  }
  function keyOf(mode, k) {
    // Membership, not truthiness: a new slot letter must never fall back to k
    // itself just because its mapping is an empty string.
    return OPT[mode] && Object.prototype.hasOwnProperty.call(OPT[mode], k) ? OPT[mode][k] : k;
  }
  function capOf(mode, k) {
    var m = MODE[mode];
    if (k === "lead") return m.roles.lead;
    if (k === "worker") return m.roles.worker;
    var key = keyOf(mode, k);
    return key ? specOf(mode, key).label : "";
  }
  /** The short hint a ledger cell shows on its own line and carries in its
   *  accessible name; "" for rows without one. */
  function tipOf(mode, k) {
    if (k === "lead") return "拆任务、做验收，建议用最聪明的模型";
    if (k === "worker") return "动手干活，建议用便宜快的模型";
    var key = keyOf(mode, k);
    if (key === "verifierModel") return "检查工人的结果，建议和工人用不同模型";
    if (key === "maxWorkers") return "越多越快，也越费额度";
    return "";
  }
  function isModelCell(mode, k) {
    return k === "lead" || k === "worker" || keyOf(mode, k) === "verifierModel";
  }
  function tong(of) {
    return "同" + (/^[A-Za-z]/.test(of) ? " " : "") + of;
  }
  /** Order-independent deep equality (a re-read row may serialize its keys
   *  in another order without being a different row). */
  function sameValue(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    var ka = Object.keys(a);
    var kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (var i = 0; i < ka.length; i += 1) {
      if (!Object.prototype.hasOwnProperty.call(b, ka[i])) return false;
      if (!sameValue(a[ka[i]], b[ka[i]])) return false;
    }
    return true;
  }

  // ---- slots: {lead, worker, enabled, cleared, clearArm, options, storedBad}; worker "" = 〃 ----
  function defaults(mode) {
    var o = {};
    MODE[mode].options.forEach(function (s) {
      o[s.key] = s.default !== undefined ? s.default : "";
    });
    return o;
  }
  /** What the stored raw row carries that the panel cannot show as a value:
   *  an absent worker (the UI writes it as 〃), a non-string workflow, or a
   *  workflowOptions container that is not a plain object. Each flag clears
   *  only when the user explicitly repairs that aspect (or the row is written). */
  function badOfPair(pair) {
    var bad = { lead: false, worker: false, workflow: false, options: false };
    if (!pair || typeof pair !== "object" || Array.isArray(pair)) return bad;
    if (pair.lead === undefined || pair.lead === null || (typeof pair.lead === "string" && pair.lead.trim() === "")) bad.lead = true;
    if (pair.worker === undefined || pair.worker === null || (typeof pair.worker === "string" && pair.worker.trim() === "")) bad.worker = true;
    if (pair.workflow !== undefined && pair.workflow !== null && typeof pair.workflow !== "string") bad.workflow = true;
    var o = pair.workflowOptions;
    if (o !== undefined && o !== null && (typeof o !== "object" || Array.isArray(o))) bad.options = true;
    return bad;
  }
  function hasStoredBad(s) {
    var b = s && s.storedBad;
    return !!(b && (b.lead || b.worker || b.workflow || b.options));
  }
  /** An options.pairs row -> slot. The file cannot store "follow" (worker is
   *  never empty), so worker === lead is read back as 〃 and follows from then on.
   *  enabled is read as online when absent/null (only false means stopped);
   *  any other raw value is preserved so the admission mirror refuses it. */
  function slotFromPair(pair, mode) {
    // Keep raw values (including a non-string a hand-edited file may hold):
    // the admission mirror refuses them instead of silently coercing them.
    var lead = pair && pair.lead !== undefined && pair.lead !== null ? pair.lead : "";
    var worker = pair && pair.worker !== undefined && pair.worker !== null ? pair.worker : "";
    if (worker === lead) worker = "";
    var options = defaults(mode);
    var given = pair && pair.workflowOptions;
    if (given && typeof given === "object" && !Array.isArray(given)) for (var k in given) options[k] = given[k];
    var en = pair ? pair.enabled : undefined;
    if (en === undefined || en === null) en = true;
    return {
      lead: lead,
      worker: lead ? worker : "",
      enabled: en,
      cleared: false,
      clearArm: false,
      stTouched: false,
      storedBad: badOfPair(pair),
      options: options,
    };
  }
  function emptySlot(mode) {
    return slotFromPair(null, mode);
  }
  function effWorker(s) {
    return s.worker || s.lead;
  }
  /** Slot -> the pair this column writes: ONLY the canonical fields (unknown
   *  fields are dropped, never passed through). worker is written explicitly
   *  (follow is stored as worker === lead and read back as 〃). The stored
   *  workflowOptions ride along whole: the engine knows keys this panel does
   *  not edit (pairs.mjs WORKFLOW_OPTION_SPECS.swarm beyond this panel's OPT
   *  slots), and dropping them would silently rewrite a configuration the
   *  user never touched.
   *  workflow equal to the default is omitted (README: 等于默认值时省略不写). */
  function pairFor(mode, s, raw) {
    if (!s || typeof s.lead !== "string" || typeof s.worker !== "string" || !s.lead || s.cleared) return null;
    var vm = typeof s.options.verifierModel === "string" ? s.options.verifierModel.trim() : s.options.verifierModel;
    if (vm !== undefined && vm !== null && typeof vm !== "string") return null;
    var p = { lead: s.lead, worker: s.worker || s.lead };
    if (mode !== DEFAULT_WORKFLOW) p.workflow = mode;
    var base = raw && raw.workflowOptions && typeof raw.workflowOptions === "object" && !Array.isArray(raw.workflowOptions) ? raw.workflowOptions : null;
    var o = Object.assign({}, base);
    o.maxWorkers = s.options.maxWorkers;
    if (vm) o.verifierModel = vm;
    else delete o.verifierModel;
    if (Object.keys(o).length) p.workflowOptions = o;
    if (s.enabled === false) p.enabled = false;
    return p;
  }
  /** A stored row's workflow: absent/blank means swarm (the engine default). */
  function workflowOf(p) {
    if (!p || typeof p !== "object") return "";
    return typeof p.workflow === "string" && p.workflow.trim() ? p.workflow.trim() : "swarm";
  }
  /** The engine's per-row admission (pairs.mjs validatePair + the swarm
   *  workflow rule): what sanitizePairs keeps before it deduplicates. Only an
   *  admitted row occupies a derived call id — a row the engine would skip
   *  takes nothing, so a new combo may reuse its id. */
  function admits(row) {
    if (!row || typeof row !== "object" || Array.isArray(row)) return false;
    var lead = typeof row.lead === "string" ? row.lead.trim() : "";
    var worker = typeof row.worker === "string" ? row.worker.trim() : "";
    if (!lead || !worker) return false;
    if (!validId(lead) || !validId(worker)) return false;
    if (selfRef(lead) || selfRef(worker)) return false;
    if (!ID_PATTERN.test(comboOf(lead, worker))) return false;
    var wf = row.workflow;
    if (wf !== undefined && wf !== null && !(typeof wf === "string" && wf.trim() === "")) {
      if (typeof wf !== "string" || wf.trim() !== "swarm") return false;
    }
    var opts = row.workflowOptions;
    if (opts !== undefined && opts !== null) {
      if (typeof opts !== "object" || Array.isArray(opts)) return false;
      var vm = opts.verifierModel;
      if (vm !== undefined && vm !== null) {
        if (typeof vm !== "string") return false;
        var v = vm.trim();
        if (v && (!validId(v) || selfRef(v))) return false;
      }
    }
    var en = row.enabled;
    if (en !== undefined && en !== null && typeof en !== "boolean") return false;
    return true;
  }
  /** The rows the engine keeps after its first-wins dedupe (sanitizePairs +
   *  strictSwarmFilter), disabled rows included: a kept row occupies its id
   *  even when 停用. Returns [{ index, id, row }] in list order. */
  function keptRows(pairs) {
    var out = [];
    var seen = Object.create(null);
    for (var i = 0; i < pairs.length; i += 1) {
      var row = pairs[i];
      if (!admits(row)) continue;
      var id = derivedId(row);
      if (seen[id]) continue;
      seen[id] = true;
      out.push({ index: i, id: id, row: row });
    }
    return out;
  }
  /** The derived ids the engine actually serves: kept rows that are not 停用. */
  function servedIds(pairs) {
    var out = Object.create(null);
    keptRows(pairs).forEach(function (k) {
      if (k.row && k.row.enabled !== false) out[k.id] = true;
    });
    return out;
  }
  /** Whether `row` (by object reference) is one of the kept rows the engine
   *  actually serves right now (kept and not 停用). */
  function rowServed(rows, row) {
    if (!row) return false;
    var kept = keptRows(Array.isArray(rows) ? rows : []);
    for (var i = 0; i < kept.length; i += 1) {
      if (kept[i].row === row) return row.enabled !== false;
    }
    return false;
  }
  /** A slot whose visible values cannot be served by the engine. */
  function slotBad(s) {
    if (!s || s.cleared) return false;
    if (!s.lead) return false;
    if (typeof s.lead !== "string" || typeof s.worker !== "string") return true;
    if (!s.lead.trim() || !validId(s.lead) || selfRef(s.lead)) return true;
    var w = effWorker(s);
    if (typeof w !== "string" || !w.trim() || !validId(w) || selfRef(w)) return true;
    var vm = s.options && s.options.verifierModel;
    if (vm !== undefined && vm !== null) {
      if (typeof vm !== "string") return true;
      if (vm.trim() && (!validId(vm) || selfRef(vm))) return true;
    }
    var id = comboOf(s.lead, w);
    if (!id || !ID_PATTERN.test(id)) return true;
    var b = s.storedBad;
    if (b && (b.options || b.worker)) return true;
    if (b && b.workflow && !s.stTouched) return true;
    return false;
  }
  function registered(s) {
    return !!s.lead && s.enabled === true && !s.cleared && !hasStoredBad(s) && !slotBad(s);
  }
  /** The one display word shared by the status cell and its dirty dot. */
  function stateWord(mode, s) {
    if (s.cleared) return "删除";
    if (!s.lead) return "";
    if (s.enabled === false) return "停用";
    if (s.enabled !== true) return "需修复";
    if (slotBad(s)) return "需修复";
    if (slotVerdict(mode, s)) return "需修复";
    return "启用";
  }
  function displayName(mode, s) {
    var l = short(s.lead);
    var w = short(effWorker(s));
    return MODE[mode].name + " · " + (w && w !== l ? l + "+" + w : l);
  }

  // ---- state ----
  var saved = {};
  var draft = {};
  var notes = {};
  var phase = {};
  var copied = {};
  MODES.forEach(function (m) {
    saved[m.id] = emptySlot(m.id);
    draft[m.id] = emptySlot(m.id);
  });
  var lock = "loading"; // "loading" | "error-bridge" | "error-ready" | "error-load" | "foreign" | null
  var errorReason = "";
  var conflict = ""; // a refused write: the row moved under us
  var CAT = [];
  // Model ids and providers are user data: a bare routing-group name like
  // "toString" must not hit Object.prototype.
  var BY = Object.create(null);
  var NO_CAT = false;
  var NO_CAT_REASON = ""; // "missing" | "empty"
  // A catalog retry in flight: the banner swaps its 重试 button for an
  // in-flight line and a second click is a no-op (no parallel ladders).
  var catalogRetrying = false;
  var foreignShown = false;
  var readyDone = false;
  var cooldownUntil = 0;
  var copyTimers = {};
  var RECEIPTS = {};
  var receiptsEl = null;
  var introEl = null;
  // 选模型指南 — folded by default. The list is built once and only hidden;
  // helpOpen changes on the toggle alone, so no repaint or reload folds it back.
  var helpEl = null;
  var helpBtn = null;
  var helpBody = null;
  var helpOpen = false;
  var ledgerEl = null;
  var ledgerSecX = null;
  var providerConfirmed = false;
  var PRE_NOTE = {
    kind: "pre",
    head: "还没保存",
    text: "点「保存」后生效。保存时插件会重新加载，正在跑的请求会先跑完；模型列表自动更新，下一条请求用新设置。",
  };
  var combos = [];
  var selIdx = 0;
  var savedRow = null; // the raw options row the editor column was loaded from
  var combosEl = null;
  // 更新说明 — the folded update-notes bar (host-written .generated/update.js).
  var UPD = null;
  var updatesEl = null;
  var updatesBtn = null;
  var updatesBody = null;
  var updatesOpen = false;
  var updatesBuilt = false;
  var RELEASES_PAGE_URL = "https://github.com/lwj19959632901-alt/magpie-swarm/releases";

  // ---- combos: options.pairs may hold several swarm combos ----
  /** Every swarm-workflow row in a raw options.pairs list, in order. */
  function swarmRows(pairs) {
    var out = [];
    for (var i = 0; i < pairs.length; i += 1) {
      if (workflowOf(pairs[i]) === "swarm") out.push(pairs[i]);
    }
    return out;
  }
  /** Load the selected combo (or an empty slot when selIdx is the pending
   *  new combo) into the single editor column. */
  function loadSel(mode) {
    var row = selIdx < combos.length ? combos[selIdx] : null;
    savedRow = row || null;
    saved[mode] = slotFromPair(row, mode);
    draft[mode] = clone(saved[mode]);
    notes[mode] = null;
    phase[mode] = "";
    copied[mode] = false;
  }
  function pickCombo(idx) {
    var mode = MODES[0].id;
    if (lock) return;
    if (anySaving()) {
      statusLine("正在保存，稍等一下再切换。");
      return;
    }
    if (!(idx >= 0 && idx <= combos.length)) return;
    disarm();
    if (idx === selIdx) return;
    if (dirtyCol(mode)) {
      statusLine("有改动还没保存。先点「保存」或「撤销」，再切换。");
      return;
    }
    conflict = "";
    selIdx = idx;
    loadSel(mode);
    statusLine("");
    paint();
  }
  function addCombo() {
    var mode = MODES[0].id;
    if (lock) return;
    if (anySaving()) {
      statusLine("正在保存，稍等一下再新建。");
      return;
    }
    disarm();
    if (dirtyCol(mode)) {
      statusLine("有改动还没保存。先点「保存」或「撤销」，再新建。");
      return;
    }
    if (selIdx === combos.length) return; // already on the pending new combo
    conflict = "";
    selIdx = combos.length;
    loadSel(mode);
    statusLine("");
    paint();
    var chip = combosEl && combosEl.querySelector('[data-fk="combo-pending"]');
    if (chip) chip.focus();
  }
  /** The combo section: one chip per saved combo (derived call id as label,
   *  selected = on) plus the pending new combo and ＋ 新建组合. */
  function paintCombos() {
    if (!combosEl) return;
    if (lock || !providerConfirmed) {
      combosEl.hidden = true;
      return;
    }
    combosEl.hidden = false;
    var mode = MODES[0].id;
    var d = draft[mode];
    var sv = saved[mode];
    var newLabel = comboOf(d.lead, effWorker(d)) || "新组合";
    var selDirty = selIdx < combos.length && dirtyCol(mode);
    // A draft that derives no id (a hand-cleared Lead, a non-ASCII short name)
    // still edits the combo it came from: fall back to the saved derived id
    // (with the dirty dot) instead of claiming the combo is 未设置.
    var selDraftLabel = comboOf(d.lead, effWorker(d)) || comboOf(sv.lead, effWorker(sv)) || "未设置";
    var pending = selIdx >= combos.length;
    var draftClash = pending || selDirty ? slotClash(mode, d) : null;
    var chips = [];
    var sig = selIdx + "|" + newLabel + "|" + (selDirty ? "1" : "0") + "|" + selDraftLabel + "|" + combos.length + "|" + (draftClash ? "d" + draftClash.ord : "") + "|";
    for (var i = 0; i < combos.length; i += 1) {
      var p = combos[i];
      var on = i === selIdx;
      var changed = on && selDirty;
      var label = changed ? selDraftLabel : comboOf(p.lead, p.worker || p.lead) || "未设置";
      var dup = changed ? draftClash : null;
      if (!changed && shadowAt(combos, i)) dup = { kind: "dup-id", ord: dupOrdinal(combos, i, derivedId(p)) };
      // A light per-chip state word from the RAW pair (slotVerdict reads the
      // selected combo by index, so it cannot serve the other chips). A dup
      // row is admitted by definition, so this can never add 需修复 on top of
      // its 「· 重名」 mark — only 停用 can coincide. The word joins the sig:
      // a reload that only turns another row's workflowOptions bad (or its
      // enabled non-boolean) must repaint the strip, not early-return.
      var stWord = "";
      if (!changed) {
        var stSlot = slotFromPair(p, mode);
        if (p.enabled === false) stWord = "停用";
        else if (stSlot.enabled !== true || slotBad(stSlot)) stWord = "需修复";
      }
      chips.push({ on: on, changed: changed, label: label, dup: dup, stWord: stWord });
      sig += (p.lead || "") + "|" + (p.worker || "") + "|" + (p.enabled === false ? "0" : "1") + "|" + (dup ? "d" + dup.ord : "") + "|" + stWord + ";";
    }
    if (combosEl._sig === sig) return;
    combosEl._sig = sig;
    combosEl.textContent = "";
    var hd = el("div", "sec-hd");
    hd.appendChild(secTitle("组合管理"));
    hd.appendChild(
      el("span", "sec-x", combos.length > 1 ? "共 " + combos.length + " 个，点一下切换" : combos.length === 1 ? "共 1 个组合" : "还没有组合"),
    );
    combosEl.appendChild(hd);
    var strip = el("div", "combos");
    for (var j = 0; j < chips.length; j += 1) {
      var c = chips[j];
      var dupNote = c.dup ? "第 " + c.dup.ord + " 个同名组合：只有最早那个生效，这个不生效" : "";
      // The selected combo's state lives in its 状态 cell (stateWord); only the
      // other chips carry the word on the chip itself.
      var stText = c.stWord && !c.on ? c.stWord : "";
      var stAria = c.stWord === "停用" ? "已停用" : c.stWord;
      var b = el("button", "chip" + (c.on ? " on" : "") + (c.changed ? " dirty" : ""));
      b.type = "button";
      b.setAttribute("data-act", "pick-combo");
      b.setAttribute("data-idx", String(j));
      b.setAttribute("data-fk", "combo-" + j);
      b.setAttribute("aria-pressed", c.on ? "true" : "false");
      b.setAttribute("aria-label", "组合 " + c.label + (c.on ? (c.changed ? "（当前，改了还没保存）" : "（当前）") : "") + (dupNote ? "（" + dupNote + "）" : "") + (stText ? "（" + stAria + "）" : ""));
      b.setAttribute("title", "swarm/" + c.label + (dupNote ? " · " + dupNote : "") + (stText ? " · " + stAria : "") + (c.changed ? "（改了还没保存）" : ""));
      b.appendChild(el("span", "ct", c.label + (c.dup ? " · 重名" : "") + (stText ? " · " + stText : "")));
      strip.appendChild(b);
    }
    if (pending) {
      var bp = el("button", "chip on");
      bp.type = "button";
      bp.setAttribute("data-act", "pick-combo");
      bp.setAttribute("data-idx", String(combos.length));
      bp.setAttribute("data-fk", "combo-pending");
      bp.setAttribute("aria-pressed", "true");
      var pdup = draftClash ? "第 " + draftClash.ord + " 个同名组合：只有最早那个生效，这个不生效" : "";
      bp.setAttribute("aria-label", "新组合（还没保存）" + (pdup ? "（" + pdup + "）" : ""));
      bp.setAttribute("title", pdup ? "swarm/" + newLabel + " · " + pdup : "新组合：选好协调者和工人后点「保存」");
      bp.appendChild(el("span", "ct", newLabel + (draftClash ? " · 重名" : "")));
      strip.appendChild(bp);
    } else {
      var add = el("button", "addc", "＋ 新建组合");
      add.type = "button";
      add.setAttribute("data-act", "add-combo");
      add.setAttribute("data-fk", "add-combo");
      add.setAttribute("aria-label", "新建组合");
      strip.appendChild(add);
    }
    combosEl.appendChild(strip);
  }

  function setReady() {
    if (readyDone) return;
    readyDone = true;
    document.documentElement.setAttribute("data-swarm-ready", "1");
  }
  function statusLine(text) {
    statusEl.textContent = text;
  }
  function ctxOf(id) {
    return BY[id] && BY[id].context ? BY[id].context : 0;
  }
  function inputsOf(id) {
    return BY[id] ? BY[id].input.join("+") : "text";
  }

  /** Whether an edit moved the combo to another derived call id. */
  function idChangedOf(before, after) {
    var a = before && before.lead ? comboOf(before.lead, effWorker(before)) : "";
    var b = after && after.lead ? comboOf(after.lead, effWorker(after)) : "";
    return !!(a && b && a !== b);
  }

  /** What the host's model list needs after a column was written. The panel
   *  cannot observe the refresh, so every line says "会自动更新" — a
   *  statement about the host's behavior, never a confirmed state. */
  function noteAfter(mode, before, after, pairs, next, locatedRow, written) {
    var p = pairs || [];
    var nx = next || [];
    var servedBefore = servedIds(p);
    var servedAfter = servedIds(nx);
    var idBefore = before.lead ? comboOf(before.lead, effWorker(before)) : "";
    var idAfter = after.lead ? comboOf(after.lead, effWorker(after)) : "";
    var idChanged = !!(idBefore && idAfter && idBefore !== idAfter);
    if (idChanged) {
      // One save can remove the old id and register the new one at once: the
      // remark names both so "照常能用" is never claimed for a moved id.
      var oldGone = !!servedBefore[idBefore] && !servedAfter[idBefore];
      var newServed = !!servedAfter[idAfter];
      if (newServed && oldGone) {
        return {
          kind: "must",
          head: "调用 id 变了",
          text:
            callIdOfSlot(before) +
            " 换成了 " +
            callIdOfSlot(after) +
            "。模型列表会自动更新，下一条请求生效。更新完之前看不到新 id；再用旧 id 调用会收到报错。",
        };
      }
      if (newServed) {
        return {
          kind: "must",
          head: "新的调用 id",
          text: callIdOfSlot(after) + " 已保存。模型列表会自动更新，下一条请求生效；更新完之前客户端里暂时看不到它。",
        };
      }
      if (oldGone) {
        return {
          kind: "must",
          head: "调用 id 已停用",
          text: callIdOfSlot(before) + " 已失效；这个组合改成了停用，新 id 不会出现。模型列表会自动更新，在那之前调用会收到报错。",
        };
      }
      return null;
    }
    var wasServed = rowServed(p, locatedRow);
    var willServe = rowServed(nx, written);
    if (wasServed !== willServe) {
      if (willServe) {
        return {
          kind: "must",
          head: "新的调用 id",
          text: callIdOfSlot(after) + " 已保存。模型列表会自动更新，下一条请求生效；更新完之前客户端里暂时看不到它。",
        };
      }
      if (after.lead) {
        return {
          kind: "must",
          head: "调用 id 已停用",
          text: callIdOfSlot(after) + " 已停用。它会自动从模型列表里消失，在那之前调用会收到报错。",
        };
      }
      if (idBefore && servedAfter[idBefore]) {
        // The cleared row was the one being served: another row takes over.
        return {
          kind: "must",
          head: "调用 id 还能用",
          text: "删掉了 " + callIdOfSlot(before) + " 排在前面的那个组合，现在由另一个组合接着提供。",
        };
      }
      return {
        kind: "must",
        head: "调用 id 已删除",
        text: callIdOfSlot(before) + " 的设置已删除。模型列表会自动更新，在那之前调用会收到报错。",
      };
    }
    if (!willServe) {
      // Clearing a disabled row can let another row take over its id.
      if (!after.lead && before.lead && next) {
        var idB = idBefore;
        if (registered(before) && servedAfter[idB]) {
          return {
            kind: "must",
            head: "调用 id 还能用",
            text: "删掉了重名的组合，" + callIdOfSlot(before) + " 仍由另一个组合提供。",
          };
        }
        if (!servedBefore[idB] && servedAfter[idB]) {
          return {
            kind: "must",
            head: "新的调用 id",
            text: callIdOfSlot(before) + " 已保存。模型列表会自动更新，下一条请求生效；更新完之前客户端里暂时看不到它。",
          };
        }
      }
      return null;
    }
    var what = [];
    if (displayName(mode, before) !== displayName(mode, after)) what.push("显示名");
    var cb = ctxOf(before.lead);
    var ca = ctxOf(after.lead);
    if (cb !== ca) what.push("上下文长度（" + fmtCtx(cb) + "→" + fmtCtx(ca) + "）");
    if (inputsOf(before.lead) !== inputsOf(after.lead)) what.push("支持的输入类型");
    if (!what.length) return null; // only options changed: nothing in the host's list moves
    return {
      kind: "should",
      head: "模型列表稍后更新",
      text: "调用 id 照常能用，下一条请求就用新设置。模型列表里的" + what.join("、") + "会自动更新。",
    };
  }
  /** A newer apply replaces the column's remark, except that a pending
   *  must-refresh is never downgraded or dropped, and a should-note also
   *  survives an apply with nothing to say: the panel cannot observe the
   *  host's model-list refresh, so "the list will update shortly" stays
   *  until the next apply that has something to say replaces it. A changed
   *  derived id makes any earlier remark stale, so it is dropped. */
  function mergeNote(old, next, idChanged) {
    if (idChanged) return next;
    if (old && old.kind === "must" && (!next || next.kind === "should")) return old;
    if (!next && old && old.kind === "should") return old;
    return next;
  }
  /** must > pre (pending edits) > should > nothing. */
  function noteFor(mode) {
    var d = draft[mode];
    var dirty = dirtyCol(mode);
    var bad = invalidCol(mode);
    if (dirty && bad) return admissionNote(mode, bad);
    if (dirty && !d.cleared && !d.clearArm && d.storedBad && d.storedBad.workflow) return workflowNote();
    if (!dirty && savedRow && bad && !d.clearArm) return admissionNote(mode, bad);
    if (!dirty && savedRow && !d.clearArm && d.storedBad && d.storedBad.workflow) return workflowNote();
    var n = notes[mode];
    if (n && n.kind === "must") return n;
    // While the save runs the 保存 button is busy: the 还没保存 pointer would
    // send the user to a control that cannot fire, so the remark steps back.
    if (dirty && phase[mode] !== "saving") return PRE_NOTE;
    return n || null;
  }
  function workflowNote() {
    return {
      kind: "must",
      head: "保存时会改成 swarm",
      text: "这个组合的 workflow 写的不是 swarm。点「保存」会改成 swarm。",
    };
  }
  /** The remark for a draft the engine would refuse to serve (or a 删除 the
   *  empty-table guard would refuse). */
  function admissionNote(mode, bad) {
    var d = draft[mode];
    var id = comboOf(d.lead, effWorker(d));
    if (bad === "long-id") {
      return {
        kind: "must",
        head: "调用 id 太长",
        text: "swarm/" + id + " 超过 64 个字符，保存了也用不了。请换名字短一点的模型。",
      };
    }
    if (bad === "empty-id") {
      return {
        kind: "must",
        head: "生成不了调用 id",
        text: "模型名里没有英文字母、数字或 . _ + - 这些字符。请换一个模型或路由组。",
      };
    }
    if (bad === "last-combo") {
      return {
        kind: "must",
        head: "最后一个组合",
        text: "这是最后一个组合，不能删除。可以改成停用：设置会保留，调用 id 从模型列表里消失。",
      };
    }
    if (bad === "empty-lead") {
      return {
        kind: "must",
        head: "先选协调者",
        text: "先选协调者，再选工人和验证者，点「保存」后才会启用。",
      };
    }
    if (bad === "bad-id") {
      var parts = [];
      var selfOnly = true;
      var fields = [
        ["lead", MODE[mode].roles.lead],
        ["worker", MODE[mode].roles.worker],
        ["verifier", "验证者"],
      ];
      fields.forEach(function (f) {
        var label = f[1];
        var v = f[0] === "verifier" ? d.options.verifierModel : d[f[0]];
        if (v === undefined || v === null) return;
        if (typeof v !== "string") {
          parts.push(label + " 写法不对（要写成 provider/model 或路由组名）");
          selfOnly = false;
          return;
        }
        var raw = v.trim();
        if (!raw) return;
        if (!validId(raw)) {
          parts.push(label + "「" + raw + "」不是 provider/model 或路由组名");
          selfOnly = false;
        } else if (selfRef(raw)) {
          parts.push(label + "「" + raw + "」不能选 swarm 自己");
        }
      });
      var fix = selfOnly
        ? "请换一个模型，再点「保存」。"
        : "请改成 provider/model（如 dumate/kimi-k31）或路由组名（如 opus-anywhere），再点「保存」。";
      return {
        kind: "must",
        head: "模型写法不对",
        text: (parts.length ? parts.join("；") + "。" : "有模型写法不对。") + fix,
      };
    }
    if (bad === "bad-options") {
      return {
        kind: "must",
        head: "选项格式不对",
        text: "设置里的 workflowOptions 格式不对。请重新选一次「验证者」或「并发工人」，再点「保存」。",
      };
    }
    if (bad === "bad-workflow") {
      return {
        kind: "must",
        head: "workflow 写错了",
        text: "这个组合的 workflow 写的不是 swarm，现在不生效。先在「状态」里选「启用」或「停用」，再点「保存」，会按 swarm 保存。",
      };
    }
    if (bad === "bad-worker") {
      return {
        kind: "must",
        head: "没写工人模型",
        text: "设置文件里这个组合的工人是空的（面板上的 〃 只是显示方式），现在不生效。先选一个模型，再选回「〃 同协调者」（或直接点「改为同协调者」），然后点「保存」。",
        act: "confirm-follow",
      };
    }
    if (bad === "bad-enabled") {
      return {
        kind: "must",
        head: "状态写错了",
        text: "enabled 只能是 true 或 false，现在写的不是，所以这个组合不生效。请在「状态」里重新选「启用」或「停用」，再点「保存」。",
      };
    }
    if (bad === "dup-displace") {
      return {
        kind: "must",
        head: "调用 id 重名",
        text: "swarm/" + id + " 和另一个组合重名，只有排在前面的生效。本组合排在前面，保存后另一个会悄悄失效。请换模型或删除本组合。",
      };
    }
    if (bad === "dup-id") {
      return {
        kind: "must",
        head: "调用 id 重名",
        text: "swarm/" + id + " 已被另一个组合用了，只有排在前面的生效，本组合会被忽略。请换模型或删除本组合。",
      };
    }
    return {
      kind: "must",
      head: "这个组合有问题",
      text: "保存了也用不了，请改好后点「保存」。",
    };
  }

  // ---- what changed ----
  function dirtyCell(mode, k) {
    var d = draft[mode];
    var s = saved[mode];
    if (k === "st") {
      if (d.clearArm) return false; // a pending 删除确认 stages nothing yet
      // A hand-cleared Lead falls back to the saved word: the state itself is
      // not changing, so the status cell carries no dot for it.
      return (stateWord(mode, d) || stateWord(mode, s)) !== stateWord(mode, s) || !!d.stTouched !== !!s.stTouched;
    }
    if (d.cleared) return false; // a staged 删除 is carried by the 状态 cell alone
    if (k === "lead") return d.lead !== s.lead || !!d.storedBad.lead !== !!s.storedBad.lead;
    if (k === "worker") return d.worker !== s.worker || !!d.storedBad.worker !== !!s.storedBad.worker;
    var key = keyOf(mode, k);
    if (!key) return false;
    return String(d.options[key]) !== String(s.options[key]) || !!d.storedBad.options !== !!s.storedBad.options;
  }
  function dirtyCol(mode) {
    return DIRTY_SLOTS.some(function (k) {
      return dirtyCell(mode, k);
    });
  }
  /** How many combos other than the selected one the engine would admit. */
  function admittedOthers() {
    var count = 0;
    for (var j = 0; j < combos.length; j += 1) {
      if (j === selIdx) continue;
      if (admits(combos[j])) count += 1;
    }
    return count;
  }
  /** Whether writing `cand` in place of (or appended after) the selected combo
   *  keeps `cand` and every other kept row alive under the engine's first-wins
   *  dedupe. Returns "" | "dup-id" | "dup-displace". */
  function dupVerdict(cand, before, after, editedRow) {
    var keptBefore = keptRows(before);
    var keptAfter = keptRows(after);
    var keptCand = false;
    for (var i = 0; i < keptAfter.length; i += 1) {
      if (keptAfter[i].row === cand) {
        keptCand = true;
        break;
      }
    }
    if (!keptCand) return "dup-id";
    for (var j = 0; j < keptBefore.length; j += 1) {
      if (keptBefore[j].row === editedRow) continue;
      var still = false;
      for (var k = 0; k < keptAfter.length; k += 1) {
        if (keptAfter[k].row === keptBefore[j].row) {
          still = true;
          break;
        }
      }
      if (!still) return "dup-displace";
    }
    return "";
  }
  /** How the engine's first-wins dedupe would treat slot `s` as the selected
   *  combo: null when it is kept and displaces nothing, otherwise
   *  { kind: "dup-id", shadow: { index, enabled } | null } or
   *  { kind: "dup-displace", displaced: { index, id } | null }. */
  function slotVerdict(mode, s) {
    var raw = selIdx < combos.length ? combos[selIdx] : null;
    var cand = pairFor(mode, s, raw);
    if (!cand) return null;
    var next = combos.slice();
    if (selIdx < combos.length) next[selIdx] = cand;
    else next.push(cand);
    var v = dupVerdict(cand, combos, next, raw);
    if (!v) return null;
    if (v === "dup-id") {
      var id = derivedId(cand);
      var kept = keptRows(next);
      for (var i = 0; i < kept.length; i += 1) {
        if (kept[i].id === id && kept[i].index < selIdx) {
          return { kind: "dup-id", shadow: { index: kept[i].index, enabled: kept[i].row && kept[i].row.enabled !== false } };
        }
      }
      return { kind: "dup-id", shadow: null };
    }
    var keptBefore = keptRows(combos);
    var keptAfter = keptRows(next);
    for (var j = 0; j < keptBefore.length; j += 1) {
      if (keptBefore[j].row === raw) continue;
      var still = false;
      for (var k = 0; k < keptAfter.length; k += 1) {
        if (keptAfter[k].row === keptBefore[j].row) {
          still = true;
          break;
        }
      }
      if (!still) return { kind: "dup-displace", displaced: { index: keptBefore[j].index, id: keptBefore[j].id } };
    }
    return { kind: "dup-displace", displaced: null };
  }
  /** The earlier kept row that shadows rows[idx] (same derived id, first wins),
   *  or null when rows[idx] is not a dropped duplicate. */
  function shadowAt(rows, idx) {
    var row = rows[idx];
    if (!row || !admits(row)) return null;
    var id = derivedId(row);
    var kept = keptRows(rows);
    var first = null;
    for (var i = 0; i < kept.length; i += 1) {
      if (kept[i].index === idx) return null; // this row is the kept one
      if (kept[i].id === id && kept[i].index < idx && !first) first = kept[i];
    }
    return first;
  }
  /** 1-based occurrence number of `id` among the admitted rows up to and
   *  including the row at `idx` (rows[idx] itself counted as one). */
  function dupOrdinal(rows, idx, id) {
    var n = 0;
    for (var i = 0; i < rows.length && i <= idx; i += 1) {
      if (i === idx) continue;
      if (admits(rows[i]) && derivedId(rows[i]) === id) n += 1;
    }
    return n + 1;
  }
  /** For the selected dirty draft / pending new combo: its duplicate clash
   *  with an earlier kept row, if any. Only an earlier kept row can shadow the
   *  selected combo (a later same-id row is displaced, not a duplicate). */
  function slotClash(mode, d) {
    var v = slotVerdict(mode, d);
    if (!v || v.kind !== "dup-id" || !v.shadow || v.shadow.index >= selIdx) return null;
    return { kind: "dup-id", ord: dupOrdinal(combos, selIdx, comboOf(d.lead, effWorker(d))) };
  }
  /** "" when the column may be applied; otherwise why not. */
  function invalidCol(mode) {
    var d = draft[mode];
    if (d.cleared) return admittedOthers() === 0 ? "last-combo" : "";
    if (d.lead === undefined || d.lead === null || d.lead === "") return "empty-lead";
    if (typeof d.lead !== "string") return "bad-id";
    if (!d.lead) return "empty-lead";
    if (d.storedBad.options) return "bad-options";
    if (d.storedBad.worker) return "bad-worker";
    if (d.storedBad.workflow && !d.stTouched) return "bad-workflow";
    if (d.worker !== undefined && d.worker !== null && d.worker !== "" && typeof d.worker !== "string") return "bad-id";
    var vm = d.options.verifierModel;
    if (vm !== undefined && vm !== null && typeof vm !== "string") return "bad-id";
    if (validId(d.lead) && selfRef(d.lead)) return "bad-id";
    if (!validId(d.lead)) return "bad-id";
    if (typeof d.worker === "string" && d.worker) {
      if (selfRef(d.worker) || !validId(d.worker)) return "bad-id";
    }
    if (typeof vm === "string" && vm.trim()) {
      if (selfRef(vm) || !validId(vm)) return "bad-id";
    }
    if (typeof d.enabled !== "boolean") return "bad-enabled";
    // The engine derives the call id from the two models and refuses a row
    // whose id is not 1-64 of [A-Za-z0-9._+-], and deduplicates by that id
    // (first wins). Both are admission rules, so the panel refuses first.
    var id = comboOf(d.lead, effWorker(d));
    if (!id) return "empty-id";
    if (!ID_PATTERN.test(id)) return "long-id";
    var cand = pairFor(mode, d, selIdx < combos.length ? combos[selIdx] : null);
    if (!cand) return "bad-id";
    var next = combos.slice();
    if (selIdx < combos.length) next[selIdx] = cand;
    else next.push(cand);
    return dupVerdict(cand, combos, next, selIdx < combos.length ? combos[selIdx] : null);
  }
  function anySaving() {
    return MODES.some(function (m) {
      return phase[m.id] === "saving";
    });
  }
  function cooling() {
    return Date.now() < cooldownUntil;
  }
  function editable(td) {
    if (!td || lock) return false;
    var mode = td.getAttribute("data-mode");
    var k = td.getAttribute("data-k");
    if (phase[mode] === "saving") return false;
    var d = draft[mode];
    if (k === "st") return !!(d.lead || saved[mode].lead); // a hand-cleared Lead still leaves the 删除 path open
    if (d.cleared) return false; // struck until 启用 / 停用 or 撤销
    if (k === "lead") return true;
    if (!d.lead) return false; // the Lead comes first
    if (k === "worker") return true;
    // Option slots are whatever OPT maps for this mode (membership, not a/b).
    if (OPT[mode] && Object.prototype.hasOwnProperty.call(OPT[mode], k)) return !!OPT[mode][k];
    return false;
  }
  /** True when `n` can no longer hold focus: body, disabled, hidden (itself or
   *  an ancestor) or detached from the panel. In a real browser !offsetParent
   *  catches the rest (panel.html has no position:fixed elements); a layout-less
   *  fake DOM reports undefined, which reads as lost as well. */
  function focusLost(n) {
    if (!n || n === document.body || n.disabled || n.hidden) return true;
    if (!app.contains(n)) return true;
    for (var x = n; x && x.nodeType === 1; x = x.parentNode) if (x.hidden) return true;
    return !n.offsetParent;
  }

  // ---- build once; paint() only rewrites each cell's .box ----
  var cells = {};
  var table;
  var ntRow;
  var armRow;
  function build() {
    // 更新说明 — the folded update-notes bar. Built lazily by paintUpdates():
    // the section exists at the top of the panel, but no button/body is
    // created unless a newer release actually exists.
    updatesEl = el("section", "sec upd");
    updatesEl.id = "updates";
    updatesEl.setAttribute("aria-label", "更新说明");
    updatesEl.hidden = true;
    var updHd = el("div", "sec-hd");
    updHd.appendChild(secTitle("更新说明"));
    updatesEl.appendChild(updHd);
    app.insertBefore(updatesEl, hintEl);

    // 导语 — what the plugin does and that it costs more, above 组合管理.
    introEl = el("p", "intro", "让几个模型组队干活：一个拆任务，几个动手，一个检查。比只用一个模型更费额度。");
    introEl.hidden = true;
    app.insertBefore(introEl, hintEl);

    // 组合管理
    combosEl = el("section", "sec");
    combosEl.id = "combos";
    combosEl.setAttribute("role", "group");
    combosEl.setAttribute("aria-label", "组合");
    app.insertBefore(combosEl, hintEl);

    // 当前组合 — the ledger itself, inside a card
    ledgerEl = el("section", "sec");
    ledgerEl.setAttribute("aria-label", "当前组合");
    var ledgerHd = el("div", "sec-hd");
    ledgerHd.appendChild(secTitle("当前组合"));
    ledgerSecX = el("span", "sec-x", "点格子修改，改完点「保存」");
    ledgerHd.appendChild(ledgerSecX);
    ledgerEl.appendChild(ledgerHd);
    var card = el("div", "card");
    table = document.createElement("table");
    table.setAttribute("aria-label", "Swarm 设置");
    var thead = document.createElement("thead");
    var htr = document.createElement("tr");
    MODES.forEach(function (m) {
      var th = document.createElement("th");
      th.setAttribute("scope", "col");
      th.setAttribute("data-mode", m.id);
      th.setAttribute("data-k", "hd");
      th.appendChild(el("div", "box"));
      htr.appendChild(th);
      cells[m.id + ".hd"] = th;
    });
    thead.appendChild(htr);
    table.appendChild(thead);
    var tbody = document.createElement("tbody");
    ORDER.forEach(function (spec) {
      var tr = document.createElement("tr");
      if (spec.band) {
        // A section band inside the ledger. It carries no data-mode / data-k
        // on purpose: the harness addresses cells by those two attributes.
        tr.className = "r-sec";
        var band = document.createElement("th");
        band.className = "band";
        band.setAttribute("scope", "row");
        band.appendChild(secTitle(spec.band));
        tr.appendChild(band);
        tbody.appendChild(tr);
        return;
      }
      var k = spec.k;
      tr.className = "r-" + k;
      if (k === "nt" || k === "arm") tr.hidden = true;
      MODES.forEach(function (m) {
        var td = document.createElement("td");
        td.setAttribute("data-mode", m.id);
        td.setAttribute("data-k", k);
        if (k === "nt" || k === "arm") td.setAttribute("aria-live", "polite");
        td.appendChild(el("div", "box"));
        tr.appendChild(td);
        cells[m.id + "." + k] = td;
      });
      tbody.appendChild(tr);
      if (k === "nt") ntRow = tr;
      if (k === "arm") armRow = tr;
    });
    table.appendChild(tbody);
    card.appendChild(table);
    ledgerEl.appendChild(card);
    app.insertBefore(ledgerEl, hintEl);

    // 最近一次运行 — the best-effort `.generated/receipt-<mode>.js` snapshot
    receiptsEl = el("section", "sec rcpt");
    receiptsEl.id = "receipts";
    receiptsEl.setAttribute("aria-label", "最近一次运行");
    receiptsEl.hidden = true;

    // 选模型指南 — six short model-picking tips; folded
    helpEl = el("section", "sec");
    helpEl.setAttribute("aria-label", "选模型指南");
    var helpHd = el("div", "sec-hd");
    helpHd.appendChild(secTitle("选模型指南"));
    helpEl.appendChild(helpHd);
    var helpCard = el("div", "card");
    helpBody = el("div", "help");
    helpBody.hidden = true;
    var ul = document.createElement("ul");
    [
      "不想细挑就直接用默认：协调者 Claude Opus、工人 Claude Sonnet、验证者 GPT-5 mini，以后随时回「设置」改。想自己挑，再看下面各角色的说明。",
      "在「设置」里填各厂商的 API Key（到对应厂商官网申请，如 Anthropic、OpenAI 的控制台），改完点「保存」才生效。默认组合需要 Anthropic 和 OpenAI 两个账号；想只用一个账号，三个角色可以都选同一家。",
      "协调者：看懂需求、拆任务、派活，最后验收结果，动脑最多但不动手改文件。选推理最强的：Claude Opus、GPT-5、Gemini Pro、Kimi K2——这几个任选一个就行，推理能力都够；没有偏好就用 Claude Opus。",
      "工人是真正干活的：读文件、改文件、跑命令都靠它。「并发工人」决定同时开几个工人干活：开 3 个就同时跑 3 份任务，开得越多越快，API 调用费用也按比例涨（费用按用量计，开几倍并发大致花几倍钱）；在「设置」里调，新手建议先开 2 个。选型：默认 Claude Sonnet，想省钱换 Claude Haiku、GPT-5 mini、Kimi K2 或各家的 Flash（Gemini Flash、DeepSeek Flash、Qwen Flash）。",
      "验证者：单独检查工人的结果，判通过、返工，或交给你决定——验证者拿不准时会把任务停下来，在面板里标出来，等你亲自看过再继续。不用最强，但要稳。",
      "验证者要和工人不同厂商：工人是 Claude，验证者选 GPT 或 Gemini；工人是 DeepSeek，验证者选 Claude 或 GPT。验证者和协调者同不同厂商无所谓；同一型号可以跨角色使用，只要工人和验证者不同厂商。",
    ].forEach(function (line) {
      var li = document.createElement("li");
      li.textContent = line;
      ul.appendChild(li);
    });
    helpBody.appendChild(ul);
    helpCard.appendChild(helpBody);
    helpEl.appendChild(helpCard);

    // Feedback (#status) sits right under the ledger, before 选模型指南; the
    // unconfigured hint follows 当前组合. Both keep their mount points.
    app.insertBefore(statusEl, hintEl);
    app.appendChild(receiptsEl);
    app.appendChild(helpEl);

    table.addEventListener("pointerover", onPointerOver);
    table.addEventListener("focusin", onFocusIn);
    table.addEventListener("focusout", onFocusOut);
    app.addEventListener("click", onClick);
    app.addEventListener("keydown", onKeyDown);
  }

  /** Replace a cell's .box content only when the signature moved. render(box)
   *  builds with createElement/textContent only. */
  function setBox(cell, cls, sig, render) {
    if (cell.classList.contains("fl")) cls += (cls ? " " : "") + "fl";
    if (cell.classList.contains("focused")) cls += (cls ? " " : "") + "focused";
    if (cell._cls !== cls) {
      cell.className = cls;
      cell._cls = cls;
    }
    if (cell._sig !== sig) {
      var box = cell.firstElementChild;
      box.textContent = "";
      render(box);
      cell._sig = sig;
    }
  }

  function copySvg() {
    var svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    var rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    rect.setAttribute("x", "5.5");
    rect.setAttribute("y", "5.5");
    rect.setAttribute("width", "8.5");
    rect.setAttribute("height", "8.5");
    rect.setAttribute("rx", "1.6");
    rect.setAttribute("fill", "none");
    rect.setAttribute("stroke", "currentColor");
    rect.setAttribute("stroke-width", "1.4");
    var path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", "M10.5 3.6V3A1.5 1.5 0 0 0 9 1.5H3.5A1.5 1.5 0 0 0 2 3v5.5A1.5 1.5 0 0 0 3.5 10h.6");
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "currentColor");
    path.setAttribute("stroke-width", "1.4");
    svg.appendChild(rect);
    svg.appendChild(path);
    return svg;
  }

  function paint() {
    if (foreignShown) return;
    var active = document.activeElement;
    var fk = active && active.getAttribute ? active.getAttribute("data-fk") : null;
    paintBanner();
    paintCombos();
    var anyNote = false;
    var anyArm = false;
    MODES.forEach(function (m) {
      paintHead(m.id);
      ROWS.forEach(function (k) {
        paintCell(m.id, k);
      });
      var n = lock ? null : noteFor(m.id);
      if (n) anyNote = true;
      paintNote(m.id, n);
      if (draft[m.id].clearArm) anyArm = true;
      paintArm(m.id);
    });
    ntRow.hidden = !anyNote;
    armRow.hidden = !anyArm;
    paintReceipts();
    paintUpdates();
    if (ledgerEl) ledgerEl.hidden = !providerConfirmed;
    // The 当前组合 pointer promises editable cells: while locked (loading or a
    // failed read) every cell is a placeholder, so the pointer steps back.
    if (ledgerSecX) ledgerSecX.hidden = !!lock;
    if (introEl) introEl.hidden = !providerConfirmed;
    paintHelp();
    var none = !lock && combos.length === 0 && MODES.every(function (m) {
      return !draft[m.id].lead && !saved[m.id].lead;
    });
    hintEl.hidden = !providerConfirmed || !none;
    if (none) hintEl.textContent = "还没有设置 Swarm。先选协调者，再选工人和验证者，然后点「保存」。";
    if (fk && focusLost(document.activeElement)) {
      var again = app.querySelector('[data-fk="' + fk + '"]');
      if (!again) again = app.querySelector('[data-fk="hd-' + MODES[0].id + '"]');
      if (again) again.focus();
    }
    if (armed) {
      if (!editable(armed)) disarm();
      else if (!isOpen()) fill(armed);
    }
    if (armed && document.activeElement === roam) armed.classList.add("focused");
  }

  function fmtWhen(iso) {
    // Never let a snapshot's timestamp take the panel down: a host without a
    // usable Date constructor (or a malformed stamp) simply drops the time.
    try {
      var d = new Date(String(iso || ""));
      if (!d || typeof d.getTime !== "function" || isNaN(d.getTime())) return "";
      function p(n) {
        return (n < 10 ? "0" : "") + n;
      }
      return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
    } catch (err) {
      return "";
    }
  }
  /** Common verifier reason codes in the panel's language; unknown codes stay
   *  visible as-is so a new host code is never hidden. */
  function failureReasonText(reason) {
    var labels = {
      verifier_report_invalid: "验证者报告格式不对",
      no_shell_tool: "验证者没有命令工具",
      verifier_incomplete: "验证者没检查完",
      verifier_step_limit: "验证者步骤用完",
      verifier_error: "验证者出错",
    };
    return Object.prototype.hasOwnProperty.call(labels, reason) ? labels[reason] : reason;
  }
  /** One user-language line for a receipt snapshot: no internal field names. */
  function receiptSummary(r) {
    var phaseWord = String((r && r.phase) || "");
    var word =
      phaseWord === "COMPLETED"
        ? "已完成"
        : phaseWord === "DIRECT"
          ? "已直接回答"
          : phaseWord === "PAUSED"
            ? "已暂停"
            : phaseWord === "CANCELLED"
              ? "已取消"
              : phaseWord === "NEEDS_DECISION"
                ? "等你决定"
                : phaseWord === "STOPPING"
                  ? "正在停止"
                  : "进行中";
    var parts = [word];
    // The producing combination's short name (the pair id carried on the
    // receipt since 0.49.0): metadata, shown so the reader knows which combo
    // ran. Absent on snapshots written before the field existed.
    var combo = String((r && r.combo) || "").trim();
    if (combo) parts.push("组合 " + combo);
    var verification = String((r && r.verification) || "");
    var checks = r && r.checks && typeof r.checks === "object" ? r.checks : null;
    var total = checks ? Number(checks.total) || 0 : 0;
    // One check segment: with counts the verdict folds into the count line
    // instead of repeating "全部通过"/"没通过" ahead of it.
    if (verification === "verified") parts.push(total > 0 ? total + " 项检查全部通过" : "检查全部通过");
    else if (verification === "failed") parts.push(total > 0 ? total + " 项检查，通过 " + (Number(checks.passed) || 0) + " 项" : "有检查没通过");
    else if (phaseWord === "COMPLETED") parts.push("没做检查，或检查没做完");
    // The real failure cause (verification report reason: the batch outcome
    // plus failed-check ids or a batch reason code — never report text).
    var failureReason = String((r && r.failureReason) || "").trim();
    if (failureReason && verification !== "verified") parts.push("原因：" + failureReasonText(failureReason));
    var review = String((r && r.review) || "");
    if (review === "accept") parts.push("验收通过");
    else if (review === "rework") parts.push("要求返工");
    else if (review === "needs-decision") parts.push("验收结果需要你决定");
    var rounds = Number(r && r.reworkRounds) || 0;
    if (rounds > 0) parts.push("返工 " + rounds + " 轮");
    var when = fmtWhen(r && r.updatedAt);
    if (when) parts.push(when);
    return parts.join(" · ");
  }
  function paintReceipts() {
    if (!receiptsEl) return;
    var sig = "";
    MODES.forEach(function (m) {
      if (RECEIPTS[m.id]) sig += m.id + ":" + JSON.stringify(RECEIPTS[m.id]) + "|";
    });
    if (receiptsEl._sig === sig) return;
    receiptsEl.textContent = "";
    var rows = [];
    MODES.forEach(function (m) {
      var r = RECEIPTS[m.id];
      if (!r || typeof r !== "object") return;
      var row = el("div", "rcpt-row");
      row.setAttribute("data-mode", m.id);
      row.appendChild(el("span", "rcpt-k", "结果："));
      row.appendChild(el("span", "rcpt-v", receiptSummary(r)));
      rows.push(row);
    });
    if (rows.length) {
      var hd = el("div", "sec-hd");
      hd.appendChild(secTitle("最近一次运行"));
      receiptsEl.appendChild(hd);
      var card = el("div", "card");
      rows.forEach(function (row) {
        card.appendChild(row);
      });
      receiptsEl.appendChild(card);
    }
    receiptsEl.hidden = rows.length === 0 || !providerConfirmed;
    receiptsEl._sig = sig;
  }

  // ---- 更新说明: the folded release-notes bar (.generated/update.js) ----
  function verParts(v) {
    var m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v == null ? "" : v).trim());
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  }
  function verNewer(latest, current) {
    var a = verParts(latest);
    var b = verParts(current);
    if (!a || !b) return false;
    if (a[0] !== b[0]) return a[0] > b[0];
    if (a[1] !== b[1]) return a[1] > b[1];
    return a[2] > b[2];
  }
  function isoDay(iso) {
    var raw = String(iso || "").trim();
    if (!raw) return "";
    try {
      var d = new Date(raw);
      if (!d || typeof d.getTime !== "function" || isNaN(d.getTime())) return "";
      function p(n) {
        return (n < 10 ? "0" : "") + n;
      }
      return d.getUTCFullYear() + "-" + p(d.getUTCMonth() + 1) + "-" + p(d.getUTCDate());
    } catch (err) {
      return "";
    }
  }
  function updateShown() {
    return !!(
      providerConfirmed &&
      !lock &&
      !foreignShown &&
      UPD &&
      typeof UPD === "object" &&
      Array.isArray(UPD.releases) &&
      UPD.releases.length > 0 &&
      UPD.latest &&
      UPD.current &&
      UPD.upToDate !== true &&
      verNewer(UPD.latest, UPD.current)
    );
  }
  function releaseUrlOf(r) {
    var url = r && typeof r.url === "string" ? r.url : "";
    return url.indexOf("https://github.com/") === 0 ? url : RELEASES_PAGE_URL;
  }
  function paintUpdates() {
    if (!updatesEl) return;
    if (!updateShown()) {
      updatesEl.hidden = true;
      return;
    }
    updatesEl.hidden = false;
    var latest = String(UPD.latest);
    var current = String(UPD.current);
    var headText = "有新版本 v" + latest + "（现在是 v" + current + "）" + (updatesOpen ? "，点一下收起" : "，点开看改了什么");
    if (!updatesBuilt) {
      updatesBuilt = true;
      updatesBtn = el("button", "upd-hd");
      updatesBtn.type = "button";
      updatesBtn.setAttribute("data-act", "toggle-updates");
      updatesBtn.setAttribute("data-fk", "toggle-updates");
      updatesBtn.setAttribute("aria-expanded", "false");
      updatesEl.appendChild(updatesBtn);
      updatesBody = el("div", "upd-body");
      updatesBody.hidden = true;
      updatesEl.appendChild(updatesBody);
    }
    var expanded = updatesOpen ? "true" : "false";
    if (updatesBtn.getAttribute("aria-expanded") !== expanded) updatesBtn.setAttribute("aria-expanded", expanded);
    if (updatesBtn.textContent !== headText) updatesBtn.textContent = headText;
    var sig = JSON.stringify(UPD);
    if (updatesBody._sig !== sig) {
      updatesBody._sig = sig;
      updatesBody.textContent = "";
      for (var i = 0; i < UPD.releases.length; i += 1) {
        var r = UPD.releases[i];
        if (!r || typeof r !== "object") continue;
        var block = el("div", "upd-rel");
        var day = isoDay(r.publishedAt);
        block.appendChild(el("div", "upd-ver", "v" + String(r.version || "") + (day ? " · " + day : "")));
        block.appendChild(el("div", "upd-notes", String(r.notes || "")));
        updatesBody.appendChild(block);
      }
      updatesBody.appendChild(
        el(
          "p",
          "upd-how",
          "怎么更新：在 Magpie「插件」页点 Update，或运行 magpie plugin update magpie-swarm。从 GitHub 安装的插件默认不会自动更新，更不更新你来定。"
        )
      );
      var openBtn = el("button", "upd-open", "去 GitHub 看完整更新说明");
      openBtn.type = "button";
      openBtn.setAttribute("data-act", "open-release");
      updatesBody.appendChild(openBtn);
    }
    updatesBody.hidden = !updatesOpen;
  }

  // ---- 选模型指南: the folded six-tip list ----
  function paintHelp() {
    if (!helpEl) return;
    helpEl.hidden = !providerConfirmed;
    // Built only for the Swarm editor: another provider's page gets no button.
    if (!providerConfirmed) return;
    if (!helpBtn) {
      helpBtn = el("button", "help-hd");
      helpBtn.type = "button";
      helpBtn.setAttribute("data-act", "toggle-help");
      helpBtn.setAttribute("data-fk", "toggle-help");
      helpBody.parentNode.insertBefore(helpBtn, helpBody);
    }
    var expanded = helpOpen ? "true" : "false";
    var headText = helpOpen ? "收起选模型指南" : "展开选模型指南";
    if (helpBtn.getAttribute("aria-expanded") !== expanded) helpBtn.setAttribute("aria-expanded", expanded);
    if (helpBtn.textContent !== headText) helpBtn.textContent = headText;
    helpBody.hidden = !helpOpen;
  }

  function paintBanner() {
    var view = null;
    if (lock === "error-bridge") view = { kind: "alert", text: "面板没连上 Magpie。请在 Magpie 窗口里重新打开这一页。" };
    else if (lock === "error-ready") view = { kind: "alert", text: "连接 Magpie 失败：" + errorReason + "。请重新打开这一页。" };
    else if (lock === "error-load") view = { kind: "alert", text: "读取 Swarm 设置失败：" + errorReason + "。", act: "retry-load", actText: "重试" };
    else if (lock === "loading") view = { kind: "info", text: "正在读取设置和可选模型…" };
    else if (!lock && conflict) {
      // A refused write outranks the no-catalog hint: reload re-reads the
      // catalog too, so the retry entry returns once the conflict clears.
      view = { kind: "alert", text: conflict, act: anySaving() ? "" : "reload", actText: "重新读取（放弃我的改动）" };
    } else if (!lock && NO_CAT) {
      if (catalogRetrying) {
        // No act while the retry runs: the sig only covers kind|text|act, so
        // the text must change for the button to actually disappear.
        view = { kind: "info", text: "正在重新读取可选模型…" };
      } else {
        var catText =
          NO_CAT_REASON === "empty"
            ? "还没有可选的模型。点格子直接输入 provider/model 或路由组名，例如 dumate/kimi-k31。"
            : "可选模型还没准备好。点格子直接输入 provider/model 或路由组名，例如 dumate/kimi-k31。";
        view = { kind: "info", text: catText, act: "retry-catalog", actText: "重试" };
      }
    }
    var sig = view ? view.kind + "|" + view.text + "|" + (view.act || "") : "";
    if (bannerEl._sig !== sig) {
      bannerEl.textContent = "";
      if (view) {
        bannerEl.className = "banner" + (view.kind === "info" ? " info" : "");
        bannerEl.setAttribute("role", view.kind === "alert" ? "alert" : "status");
        bannerEl.appendChild(el("span", null, view.text));
        if (view.act) {
          var b = el("button", null, view.actText);
          b.type = "button";
          b.setAttribute("data-act", view.act);
          bannerEl.appendChild(b);
        }
        bannerEl.hidden = false;
      } else {
        bannerEl.hidden = true;
      }
      bannerEl._sig = sig;
    }
  }

  function paintHead(mode) {
    var cell = cells[mode + ".hd"];
    var m = MODE[mode];
    var acts = "";
    var title = "";
    if (!lock) {
      if (phase[mode] === "saving") acts = "busy";
      else if (dirtyCol(mode)) {
        var bad = invalidCol(mode);
        if (bad === "bad-id") title = "有模型写法不对";
        else if (bad === "empty-lead") title = "先选" + (/^[A-Za-z]/.test(m.roles.lead) ? " " : "") + m.roles.lead + "才能保存";
        else if (bad === "long-id") title = "调用 id 超过 64 个字符，保存了也用不了";
        else if (bad === "empty-id") title = "模型名里没有可用的字符，生成不了调用 id";
        else if (bad === "dup-id" || bad === "dup-displace") title = "和另一个组合重名，只有排在前面的生效";
        else if (bad === "last-combo") title = "最后一个组合不能删除，可以改成停用";
        else if (bad === "bad-options") title = "workflowOptions 格式不对，先重新选一次「验证者」或「并发工人」";
        else if (bad === "bad-workflow") title = "workflow 写的不是 swarm，先在「状态」里选「启用」或「停用」";
        else if (bad === "bad-worker") title = "设置文件里工人是空的，先选一个模型，再选回「〃 同协调者」";
        else if (bad === "bad-enabled") title = "状态写错了（enabled），请重新选「启用」或「停用」";
        else if (bad) title = "这个组合有问题，保存了也用不了";
        else if (anySaving() || cooling()) title = "每秒最多保存 1 次";
        acts = "apply:" + (title ? "off:" + title : "on");
      } else if (phase[mode] === "applied") acts = "done";
    }
    // The head's nodes stay in place across paints: a blur-triggered commit
    // must never replace the 保存 button under a mousedown (the click would
    // land on a dead node). Only visibility, disabled and the title change.
    var box = cell.firstElementChild;
    var parts = box._hd;
    if (!parts) {
      var hd = el("div", "hd");
      hd.setAttribute("tabindex", "-1");
      hd.setAttribute("data-fk", "hd-" + mode);
      hd.appendChild(el("span", "nm", m.name));
      var busy = el("span", "busy", "保存中…");
      busy.setAttribute("role", "status");
      hd.appendChild(busy);
      var wrap = el("span", "acts");
      var apply = el("button", "apply", "保存");
      apply.type = "button";
      apply.setAttribute("data-act", "apply");
      apply.setAttribute("data-mode", mode);
      apply.setAttribute("data-fk", "apply-" + mode);
      apply.setAttribute("aria-label", "保存 " + m.name);
      var undo = el("button", "undo", "撤销");
      undo.type = "button";
      undo.setAttribute("data-act", "undo");
      undo.setAttribute("data-mode", mode);
      undo.setAttribute("data-fk", "undo-" + mode);
      undo.setAttribute("aria-label", "撤销 " + m.name);
      wrap.appendChild(apply);
      wrap.appendChild(undo);
      hd.appendChild(wrap);
      var done = el("span", "done", "已保存");
      done.setAttribute("role", "status");
      hd.appendChild(done);
      box.appendChild(hd);
      parts = { hd: hd, busy: busy, wrap: wrap, apply: apply, undo: undo, done: done };
      box._hd = parts;
    }
    parts.busy.hidden = acts !== "busy";
    parts.wrap.hidden = acts.indexOf("apply:") !== 0;
    parts.done.hidden = acts !== "done";
    if (acts.indexOf("apply:") === 0) {
      var on = acts === "apply:on";
      parts.apply.disabled = !on;
      parts.apply.title = on ? "" : title;
    } else {
      parts.apply.disabled = true;
      parts.apply.title = "";
    }
  }

  function paintCell(mode, k) {
    var cell = cells[mode + "." + k];
    var d = draft[mode];
    var cls = [];
    if ((d.lead || saved[mode].lead) && (d.enabled === false || d.cleared) && k !== "st") cls.push("off");
    if (k === "id") {
      // While loading (a reload after a conflict) the old draft must not leak
      // into the skeleton frame: show the same placeholder as the first frame.
      var idText = lock ? "swarm/…" : callIdOf(d.lead, effWorker(d));
      var idCls = lock ? [] : cls.slice();
      if (!lock && dirtyCol(mode)) idCls.push("dirty");
      var hasLead = typeof d.lead === "string" && d.lead.trim() !== "";
      var combo = hasLead ? comboOf(d.lead, effWorker(d)) : "";
      var canCopy = !lock && hasLead && !!combo;
      var copyTitle =
        lock === "loading"
          ? "还在读取，稍后再复制"
          : lock
            ? "读取失败，暂时复制不了"
            : !hasLead
              ? "先选协调者并保存，才有调用 id 可复制"
              : !combo
                ? "这个模型名里没有字母或数字，生成不了调用 id，请换一个模型"
                : "";
      setBox(cell, idCls.join(" "), mode + "|id|" + idText + "|" + (!lock && copied[mode] ? "1" : "0") + "|" + idCls.join(",") + "|" + (canCopy ? "1" : "0") + "|" + copyTitle, function (box) {
        var b = el("button", "cid");
        b.type = "button";
        b.disabled = !canCopy;
        if (!canCopy) b.title = copyTitle;
        b.setAttribute("data-act", "copy");
        b.setAttribute("data-mode", mode);
        b.setAttribute("data-copy", idText);
        b.setAttribute("data-fk", "copy-" + mode);
        b.setAttribute("aria-label", "复制调用 id " + idText);
        // One text node on purpose: no zero-width break inside the id, so a
        // manual selection copies exactly the id.
        var t = el("span", "t", idText);
        b.appendChild(t);
        if (!lock && copied[mode]) {
          var ok = el("span", "ok", "已复制");
          ok.setAttribute("role", "status");
          b.appendChild(ok);
        } else if (canCopy) {
          // A disabled copy carries no icon: the greyed id alone reads as
          // "nothing to copy yet", the title says why.
          b.appendChild(copySvg());
        }
        box.appendChild(b);
      });
      return;
    }
    var key = keyOf(mode, k);
    if (lock) {
      // loading / terminal error: the call id row above stays; every other
      // cell is a placeholder ("…" while reading, "不可用" after a failure).
      // The 状态 cell keeps its caption like every other row, so the skeleton
      // matches the ready layout line for line.
      var word = lock === "loading" ? "…" : "不可用";
      setBox(cell, "", mode + "|" + k + "|" + lock, function (box) {
        var v = el("div", "v");
        if (k === "st") {
          v.appendChild(el("span", "cap", "状态"));
          v.appendChild(el("span", "m na", word));
        } else if (!key) {
          v.appendChild(el("span", "m na", "—"));
        } else {
          v.appendChild(el("span", "cap", capOf(mode, k)));
          v.appendChild(el("span", "m na", word));
          // The hint is static, so the skeleton matches the ready cell.
          var tip = tipOf(mode, k);
          if (tip) v.appendChild(el("span", "pv tip", tip));
        }
        box.appendChild(v);
      });
      return;
    }
    if (k === "st") {
      paintStatus(cell, mode, cls);
      return;
    }
    paintValue(cell, mode, k, key, cls);
  }

  /** cap + value + provider/explain line; bad ids keep the raw text and the red bar. */
  function modelView(cap, id, label) {
    var bad = !validId(id);
    var self = !bad && selfRef(id);
    return {
      cap: cap,
      main: bad || self ? id : short(id),
      pv: bad ? "要写成 provider/model 或路由组名" : self ? "不能选 swarm 自己" : prov(id),
      bad: bad || self,
      label: label + id,
    };
  }

  function paintValue(cell, mode, k, key, cls) {
    var d = draft[mode];
    var m = MODE[mode];
    var can = editable(cell);
    var dirty = dirtyCell(mode, k);
    if (can) cls.push("ed");
    if (dirty) cls.push("dirty");
    var cap = capOf(mode, k);
    var label = m.name + " " + cap + "：";
    var view = null;
    var bad = false;
    if (k === "lead") {
      if (!d.lead) {
        view = { cap: cap, main: can ? "选模型" : "未设置", mainCls: can ? "ph" : "na", pv: null };
        label += "未设置";
      } else {
        view = modelView(cap, d.lead, label);
        bad = view.bad;
        label = view.label;
      }
    } else if (k === "worker") {
      if (!d.worker && d.storedBad && d.storedBad.worker) {
        view = { cap: cap, main: "〃", mainCls: "ditto", pv: "设置文件里工人是空的：先选一个模型，再选回「〃 同协调者」", bad: true };
        bad = true;
        label += "〃 " + tong(m.roles.lead) + "（设置文件里工人是空的：先选一个模型，再选回「〃 同协调者」）";
      } else if (!d.worker) {
        view = { cap: cap, ditto: true, pv: tong(m.roles.lead) };
        label += "〃 " + tong(m.roles.lead) + (d.lead ? "，现在是 " + d.lead : "");
      } else {
        view = modelView(cap, d.worker, label);
        bad = view.bad;
        label = view.label;
      }
    } else if (!key) {
      view = { cap: null, main: "—", mainCls: "na", pv: null };
      label = m.name + " 没有这项选项";
    } else if (key === "verifierModel") {
      var vmRaw = d.options.verifierModel;
      var vm = typeof vmRaw === "string" ? vmRaw.trim() : vmRaw;
      if (!vm) {
        view = { cap: cap, ditto: true, pv: tong(m.roles.worker) };
        label += "〃 " + tong(m.roles.worker) + (effWorker(d) ? "，现在是 " + effWorker(d) : "");
      } else {
        view = modelView(cap, vm, label);
        bad = view.bad;
        label = view.label;
      }
    } else if (key === "maxWorkers") {
      view = { cap: cap, main: String(d.options.maxWorkers), pv: null };
      label += d.options.maxWorkers;
    } else {
      // A registered option key without a paint branch: fail loud with a
      // pointer to the touch-point list instead of a bare TypeError on
      // view.cap below.
      throw new Error("paintValue 未登记选项键 " + key + "：见 panel.js 触点清单新增选项行一节");
    }
    var tip = tipOf(mode, k);
    if (tip) label += "，" + tip;
    if (bad) cls.push("bad");
    if (dirty) label += "（改了还没保存）";
    var armedHere = armed === cell;
    var sig = [mode, k, cls.join(","), can ? "1" : "0", armedHere ? "1" : "0", label, view.cap || "", view.main || "", view.mainCls || "", view.pv || "", view.ditto ? "1" : "0", tip].join("|");
    setBox(cell, cls.join(" "), sig, function (box) {
      var v = el("div", "v");
      if (can) {
        v.setAttribute("role", "button");
        v.setAttribute("tabindex", armedHere ? "-1" : "0");
        v.setAttribute("aria-label", label);
      }
      if (view.cap) v.appendChild(el("span", "cap", view.cap));
      var main = el("span", "m" + (view.mainCls ? " " + view.mainCls : "") + (view.ditto ? " ditto" : ""));
      if (view.ditto) main.setAttribute("aria-hidden", "true");
      main.textContent = view.ditto ? "〃" : view.main;
      v.appendChild(main);
      if (view.pv) v.appendChild(el("span", "pv", view.pv));
      if (tip) v.appendChild(el("span", "pv tip", tip));
      if (can) {
        var chev = el("span", "chev", "▾");
        chev.setAttribute("aria-hidden", "true");
        v.appendChild(chev);
      }
      box.appendChild(v);
    });
  }

  function paintStatus(cell, mode, cls) {
    var d = draft[mode];
    // A hand-cleared Lead shows the saved word (the registration is still
    // there until saved) and keeps the cell clickable — 删除 stays the
    // sanctioned way out.
    var cur = stateWord(mode, d) || stateWord(mode, saved[mode]);
    var shown = d.lead ? d : saved[mode];
    var hint = null;
    if (d.clearArm) hint = "请在下面确认。"; // the confirm row below carries the full wording
    else if (!saved[mode].lead && savedRow) hint = "这个组合有问题，请改好后保存";
    else if (!saved[mode].lead && d.lead) hint = "还没保存，保存后才能删除";
    else if (cur === "需修复" && !slotBad(shown) && shown.enabled === true) {
      // Explain why a valid-looking row is not served: shadowed by an earlier
      // kept combo (first wins) or displacing a later one on save.
      var clash = slotVerdict(mode, shown);
      if (clash && clash.kind === "dup-id" && clash.shadow) {
        hint =
          "和第 " +
          (clash.shadow.index + 1) +
          " 个组合重名（" +
          (clash.shadow.enabled ? "它已启用，这个调用 id 归它" : "它已停用，这个调用 id 现在用不了") +
          "）。本组合不生效，请换模型或删除本组合。";
      } else if (clash && clash.kind === "dup-displace" && clash.displaced) {
        hint = "和第 " + (clash.displaced.index + 1) + " 个组合重名，保存后它会失效。请换模型或删除本组合。";
      }
    }
    if (!cur && !d.clearArm) {
      setBox(cell, "", mode + "|st|none|" + (hint || ""), function (box) {
        var v = el("div", "v");
        v.appendChild(el("span", "cap", "状态"));
        v.appendChild(el("span", "m na", "未设置"));
        if (hint) v.appendChild(el("span", "pv", hint));
        box.appendChild(v);
      });
      return;
    }
    // one word, like every other cell; the roaming list offers the other two
    var can = editable(cell);
    var dirty = dirtyCell(mode, "st");
    cls.push("stv");
    if (can) cls.push("ed");
    if (dirty) cls.push("dirty");
    if (d.clearArm) cur = "删除";
    var pv = hint;
    var label = MODE[mode].name + " 状态：" + cur + (pv ? "，" + pv : "") + (dirty ? "（改了还没保存）" : "");
    var armedHere = armed === cell;
    var sig = [mode, "st", cls.join(","), can ? "1" : "0", armedHere ? "1" : "0", label, pv || ""].join("|");
    setBox(cell, cls.join(" "), sig, function (box) {
      var v = el("div", "v");
      if (can) {
        v.setAttribute("role", "button");
        v.setAttribute("tabindex", armedHere ? "-1" : "0");
        v.setAttribute("aria-label", label);
      }
      v.appendChild(el("span", "cap", "状态"));
      v.appendChild(el("span", "m", cur));
      if (pv) v.appendChild(el("span", "pv", pv));
      if (can) {
        var chev = el("span", "chev", "▾");
        chev.setAttribute("aria-hidden", "true");
        v.appendChild(chev);
      }
      box.appendChild(v);
    });
  }

  /** The visible second step of 删除: a confirm button and a cancel button,
   *  outside the cell the roaming select covers. */
  function paintArm(mode) {
    var cell = cells[mode + ".arm"];
    var d = draft[mode];
    var on = !!d.clearArm;
    var idHere = comboOf(saved[mode].lead, effWorker(saved[mode]));
    var rest = combos.slice();
    if (selIdx < rest.length) rest.splice(selIdx, 1);
    var stillServed = !!(idHere && servedIds(rest)[idHere]);
    var servedBefore = !!(idHere && servedIds(combos)[idHere]);
    setBox(cell, "", mode + "|arm|" + (on ? "1" : "0") + "|" + (stillServed ? "still" : "") + "|" + (servedBefore ? "before" : ""), function (box) {
      if (!on) return;
      var s = el("span", "nt arm");
      s.appendChild(el("b", null, "删除这个组合？"));
      var line;
      if (stillServed && servedBefore) {
        line = "点「确认删除」后还要点「保存」才会真正删掉。删掉后，这个调用 id 仍由另一个组合提供。点「取消」或改选其他状态就保留。";
      } else if (stillServed) {
        line = "点「确认删除」后还要点「保存」才会真正删掉。删掉后，改由另一个组合提供这个调用 id（它会重新出现在模型列表里）。点「取消」或改选其他状态就保留。";
      } else if (servedBefore) {
        line = "点「确认删除」后还要点「保存」才会真正删掉。删掉后，这个调用 id 会从模型列表里消失。点「取消」或改选其他状态就保留。";
      } else {
        line = "点「确认删除」后还要点「保存」才会真正删掉。删掉后，这个调用 id 仍然不在模型列表里。点「取消」或改选其他状态就保留。";
      }
      s.appendChild(document.createTextNode(line));
      var acts = el("span", "nt-acts");
      var yes = el("button", "nt-btn danger", "确认删除");
      yes.type = "button";
      yes.setAttribute("data-act", "confirm-clear");
      yes.setAttribute("data-mode", mode);
      yes.setAttribute("data-fk", "confirm-clear-" + mode);
      var no = el("button", "nt-btn", "取消");
      no.type = "button";
      no.setAttribute("data-act", "cancel-clear");
      no.setAttribute("data-mode", mode);
      no.setAttribute("data-fk", "cancel-clear-" + mode);
      acts.appendChild(yes);
      acts.appendChild(no);
      s.appendChild(acts);
      box.appendChild(s);
    });
  }

  function paintNote(mode, n) {
    var cell = cells[mode + ".nt"];
    var sig = n ? n.kind + "|" + n.head + "|" + n.text + "|" + (n.act || "") : mode + "|none";
    setBox(cell, "", sig, function (box) {
      if (!n) return;
      var s = el("span", "nt " + n.kind);
      s.appendChild(el("b", null, n.head));
      s.appendChild(document.createTextNode(n.text));
      if (n.act === "confirm-follow") {
        var acts = el("span", "nt-acts");
        var btn = el("button", "nt-btn", "改为同协调者");
        btn.type = "button";
        btn.setAttribute("data-act", "confirm-follow");
        btn.setAttribute("data-mode", mode);
        btn.setAttribute("data-fk", "confirm-follow-" + mode);
        acts.appendChild(btn);
        s.appendChild(acts);
      }
      box.appendChild(s);
    });
  }

  // ---- the one roaming <select> ----
  var roam = document.createElement("select");
  roam.className = "roam";
  roam.hidden = true;
  park.appendChild(roam);
  var armed = null;
  var listKind = "";
  var catGroups = null;
  var catOpt = Object.create(null);
  var marked = [];
  function catalogGroups() {
    if (catGroups) return catGroups;
    var byProv = Object.create(null);
    var order = [];
    CAT.forEach(function (r) {
      var g = r.provider === "group" || r.provider === "auto" ? "路由组" : r.provider;
      if (!byProv[g]) {
        byProv[g] = [];
        order.push(g);
      }
      byProv[g].push(r);
    });
    order.sort(function (a, b) {
      if (a === "路由组") return -1;
      if (b === "路由组") return 1;
      return 0;
    });
    catGroups = order.map(function (p) {
      var g = document.createElement("optgroup");
      g.label = p;
      byProv[p].forEach(function (r) {
        var o = document.createElement("option");
        o.value = r.id;
        o.textContent = r.model + (r.context ? " · " + fmtCtx(r.context) : "");
        o._base = o.textContent;
        catOpt[r.id] = o;
        g.appendChild(o);
      });
      return g;
    });
    return catGroups;
  }
  /** The list one cell offers: head options, catalog marks, the value. */
  function listSpec(mode, k) {
    var d = draft[mode];
    var s = saved[mode];
    var m = MODE[mode];
    var key = keyOf(mode, k);
    var leadCap = m.roles.lead;
    var workerCap = m.roles.worker;
    var spec = { kind: "model", head: [], marks: {}, value: "" };
    if (k === "lead") {
      spec.value = d.lead;
      if (!d.lead) spec.head.push({ v: "", t: "选" + (/^[A-Za-z]/.test(leadCap) ? " " : "") + leadCap + "…", off: true });
      if (s.lead && s.lead !== d.lead) spec.marks[s.lead] = "（已保存）";
    } else if (k === "worker") {
      spec.value = d.worker;
      var badWorker = !!(d.storedBad && d.storedBad.worker);
      spec.head.push({
        v: "",
        t: "〃 " + tong(leadCap) + (d.lead ? "（" + short(d.lead) + "）" : "") + (badWorker ? "（暂时不能选：先选一个模型，再回来选这一项）" : ""),
        off: badWorker,
      });
      if (d.lead) spec.marks[d.lead] = "（和" + leadCap + "一样，显示为 〃，跟着" + leadCap + "变）";
      if (s.worker && s.worker !== d.worker && s.worker !== d.lead) spec.marks[s.worker] = "（已保存）";
    } else if (key === "verifierModel") {
      spec.value = typeof d.options.verifierModel === "string" ? d.options.verifierModel.trim() : d.options.verifierModel;
      spec.head.push({ v: "", t: "〃 " + tong(workerCap) + "（" + short(effWorker(d)) + "）" });
      if (effWorker(d)) spec.marks[effWorker(d)] = "（和" + workerCap + "一样，显示为 〃）";
    } else if (k === "st") {
      spec = {
        kind: "status",
        value: d.cleared || d.clearArm ? "删除" : d.enabled === false ? "停用" : d.enabled === true ? "启用" : "",
        items: [
          { v: "启用", t: "启用" },
          { v: "停用", t: "停用（保留设置）" },
          { v: "删除", t: "删除这个组合", off: !saved[mode].lead },
        ],
      };
    } else {
      var o = specOf(mode, key);
      var items = [];
      if (o.kind === "enum") {
        o.values.forEach(function (e) {
          items.push({ v: e.value, t: e.label + (e.value === o.default ? "（默认）" : "") });
        });
      } else {
        for (var n = o.min; n <= o.max; n += 1) {
          items.push({ v: String(n), t: n + " 个" + (n === o.default ? "（默认）" : "") });
        }
      }
      spec = { kind: key, value: String(d.options[key]), items: items };
    }
    spec.label = m.name + " " + (k === "st" ? "状态" : capOf(mode, k));
    return spec;
  }
  function fill(cell) {
    var mode = cell.getAttribute("data-mode");
    var k = cell.getAttribute("data-k");
    var spec = listSpec(mode, k);
    if (spec.kind === "model") {
      if (listKind !== "model") {
        roam.textContent = "";
        catalogGroups().forEach(function (g) {
          roam.appendChild(g);
        });
        listKind = "model";
      }
      while (roam.firstChild && roam.firstChild.tagName === "OPTION") roam.removeChild(roam.firstChild);
      marked.forEach(function (o) {
        o.textContent = o._base;
      });
      marked = [];
      var first = roam.firstChild;
      if (spec.value && !catOpt[spec.value]) spec.head.push({ v: spec.value, t: short(spec.value) + "（可选列表里没有）" });
      spec.head.forEach(function (h) {
        var o = new Option(h.t, h.v);
        if (h.off) o.disabled = true;
        roam.insertBefore(o, first);
      });
      Object.keys(spec.marks).forEach(function (id) {
        var o = catOpt[id];
        if (o) {
          o.textContent = o._base + spec.marks[id];
          marked.push(o);
        }
      });
    } else {
      var kindKey = spec.kind + "." + mode + "|" + spec.items.map(function (it) {
        return it.off ? "0" : "1";
      }).join("");
      if (listKind !== kindKey) {
        roam.textContent = "";
        spec.items.forEach(function (it) {
          var o = new Option(it.t, it.v);
          if (it.off) o.disabled = true;
          roam.appendChild(o);
        });
        listKind = kindKey;
      }
    }
    roam.value = spec.value;
    roam.setAttribute("aria-label", spec.label);
  }
  function arm(cell, focus) {
    if (armed !== cell) {
      disarm();
      armed = cell;
      var v = cell.querySelector(".v");
      if (v) v.tabIndex = -1; // Shift+Tab from the select must not land back on its own cell
      fill(cell);
      cell.appendChild(roam);
      roam.hidden = false;
    }
    if (focus) roam.focus();
  }
  function disarm() {
    if (!armed) return;
    armed.classList.remove("focused");
    var v = armed.querySelector(".v");
    if (v && v.hasAttribute("tabindex")) v.tabIndex = 0;
    roam.hidden = true;
    park.appendChild(roam);
    armed = null;
  }
  roam.addEventListener("change", function () {
    if (armed) commit(armed.getAttribute("data-mode"), armed.getAttribute("data-k"), roam.value);
  });

  function isOpen() {
    try {
      return roam.matches(":open");
    } catch (e) {
      return false;
    }
  }

  // ---- edits ----
  function flash(mode, k) {
    var cell = cells[mode + "." + k];
    if (!cell) return;
    cell.classList.remove("fl");
    void cell.offsetWidth; // restart the animation
    cell.classList.add("fl");
    setTimeout(function () {
      cell.classList.remove("fl");
    }, 420);
  }
  /** One cell's new value. Same-as-above is normalized to 〃 at once, so the
   *  screen already shows what a reopen would show. */
  function commit(mode, k, value) {
    var d = draft[mode];
    var follows = [];
    value = String(value == null ? "" : value).trim();
    if (k === "lead") {
      if (value === d.lead) return;
      d.lead = value;
      if (d.storedBad) d.storedBad.lead = false;
      if (d.worker === value) d.worker = "";
      if (!d.worker) follows.push("worker");
      if (mode === "swarm") {
        if (d.options.verifierModel === effWorker(d)) d.options.verifierModel = "";
        if (!d.options.verifierModel && !d.worker) follows.push("a");
      }
    } else if (k === "worker") {
      var w = value === d.lead ? "" : value;
      var repaired = false;
      if (d.storedBad && d.storedBad.worker) {
        d.storedBad.worker = false;
        repaired = true;
      }
      if (w === d.worker) {
        if (repaired) {
          if (phase[mode] === "applied") phase[mode] = "";
          paint();
        }
        return;
      }
      d.worker = w;
      if (mode === "swarm") {
        if (d.options.verifierModel === effWorker(d)) d.options.verifierModel = "";
        if (!d.options.verifierModel) follows.push("a");
      }
    } else if (k === "st") {
      if (value === "删除") {
        // Step one only: the visible 确认删除 button is the second step.
        if (d.cleared || d.clearArm) return;
        if (!saved[mode].lead) {
          // Nothing saved to remove yet: explain instead of silently ignoring.
          statusLine(
            savedRow
              ? "这个组合有问题，请先改好并保存，然后才能删除。"
              : "这个组合还没保存。先选协调者并保存，然后才能删除。",
          );
          paint();
          return;
        }
        if (admittedOthers() === 0) {
          // The last combo can never be cleared (the empty-table guard refuses
          // it): stop before arming instead of offering a doomed confirmation.
          statusLine("这是最后一个组合，不能删除，可以改成停用。");
          paint();
          return;
        }
        d.clearArm = true; // arms the confirmation, stages nothing
      } else {
        d.clearArm = false;
        d.cleared = false;
        d.enabled = value === "启用";
        if (d.storedBad && d.storedBad.workflow) d.stTouched = true; // explicit state choice normalizes workflow on save
      }
    } else {
      var key = keyOf(mode, k);
      if (!key) return;
      if (d.storedBad && d.storedBad.options) d.storedBad.options = false;
      // Dispatch on the registered spec kind (specOf): a model key stores the
      // id (verifierModel keeps its 〃-follow reset), an enum key stores the
      // string (value is already String().trim()ed above), an int key stays
      // numeric. Before this, any non-verifierModel key hit Number(value),
      // which mangled enum strings to NaN.
      var o = specOf(mode, key);
      var kind = o && o.kind ? o.kind : "";
      if (kind === "model") d.options[key] = key === "verifierModel" && value === effWorker(d) ? "" : value;
      else if (kind === "enum") d.options[key] = value;
      else d.options[key] = Number(value);
    }
    if (phase[mode] === "applied") phase[mode] = "";
    paint();
    follows.forEach(function (f) {
      flash(mode, f);
    });
  }
  function confirmClear(mode) {
    var d = draft[mode];
    if (!d.clearArm || !saved[mode].lead) return;
    d.clearArm = false;
    d.cleared = true;
    if (phase[mode] === "applied") phase[mode] = "";
    paint();
    if (focusLost(document.activeElement)) {
      var hd = app.querySelector('[data-fk="hd-' + mode + '"]');
      if (hd) hd.focus();
    }
  }
  function cancelClear(mode) {
    var d = draft[mode];
    if (!d.clearArm) return;
    d.clearArm = false;
    paint();
    if (focusLost(document.activeElement)) {
      var hd = app.querySelector('[data-fk="hd-' + mode + '"]');
      if (hd) hd.focus();
    }
  }

  // ---- apply one column (the ONLY write path) ----
  var CONFLICT_TEXT = "这个组合刚在别处被改过，所以没有保存，也没有覆盖任何内容。请点「重新读取（放弃我的改动）」拿最新设置。";
  /** A conflict is carried by the banner alone (one wording, one action). */
  function refuse(mode, conflictText) {
    phase[mode] = "";
    conflict = conflictText || "";
    statusLine("");
    paint();
  }
  /** 429 is a rate-limit only with rate-limit wording; a bare 429 number in
   *  an unrelated error must not be mislabelled 保存太快了. */
  function isRateLimitMessage(msg) {
    var text = String(msg || "");
    if (/once a second|每秒|rate[\s_-]*limit|too many requests|throttl|限流|per second/i.test(text)) return true;
    if (/\b429\b/.test(text) && /\blimit(?:ed|s|ing)?\b|throttl|too many requests|once a second|per second|每秒|限流/i.test(text)) return true;
    return false;
  }
  function apply(mode) {
    if (lock || anySaving() || cooling() || !dirtyCol(mode) || invalidCol(mode)) return;
    draft[mode].clearArm = false;
    var before = clone(saved[mode]);
    var after = draft[mode].cleared ? emptySlot(mode) : clone(draft[mode]);
    after.clearArm = false;
    var sel = selIdx;
    var row = savedRow;
    var rowId = row ? derivedId(row) : "";
    phase[mode] = "saving";
    disarm();
    paint();
    var hd = app.querySelector('[data-fk="hd-' + mode + '"]');
    if (hd && focusLost(document.activeElement)) hd.focus();
    (async function () {
      var current;
      var next;
      var located = -1;
      try {
        // A fresh snapshot first: the load-time rows are stale by definition
        // and options.set replaces the WHOLE object, so everything else has
        // to come from the read we are about to write back.
        current = (await api.options.get()) || {};
        var pairs = Array.isArray(current.pairs) ? current.pairs : [];
        next = pairs.slice();
        var swarmAt = [];
        for (var i = 0; i < next.length; i += 1) {
          if (workflowOf(next[i]) === "swarm") swarmAt.push(i);
        }
        if (rowId) {
          // Locate the row by the id derived from ITS SAVED models — never by
          // object identity (every get hands back a new deserialized object).
          // Stored duplicates can share a derived id: match the saved content
          // first, and if the candidates are still identical use this combo's
          // ordinal among the saved swarm rows, so the second duplicate is
          // editable/clearable instead of being locked forever.
          var cands = [];
          for (var j = 0; j < swarmAt.length; j += 1) {
            if (derivedId(next[swarmAt[j]]) === rowId) cands.push(swarmAt[j]);
          }
          if (cands.length === 1) {
            located = cands[0];
          } else if (cands.length > 1) {
            var matches = [];
            for (var c = 0; c < cands.length; c += 1) {
              if (sameValue(next[cands[c]], row)) matches.push(cands[c]);
            }
            if (matches.length === 1) {
              located = matches[0];
            } else if (matches.length > 1) {
              // Only same-content twins count toward this combo's rank: a
              // same-id row with different content is not this combo's twin.
              var rank = 0;
              for (var r0 = 0; r0 < selIdx && r0 < combos.length; r0 += 1) {
                if (derivedId(combos[r0]) === rowId && sameValue(combos[r0], row)) rank += 1;
              }
              if (rank < matches.length) located = matches[rank];
            }
          }
          if (located < 0 || !sameValue(next[located], row)) {
            refuse(mode, CONFLICT_TEXT);
            return;
          }
        } else if (row && sel < swarmAt.length && sameValue(next[swarmAt[sel]], row)) {
          // A stored row the engine already refuses (no lead, a malformed id…)
          // has no derived id to locate it by: its position plus an exact
          // content match is the only honest handle, and anything else is a
          // concurrent change.
          located = swarmAt[sel];
        } else if (row) {
          refuse(mode, CONFLICT_TEXT);
          return;
        }
        var written = pairFor(mode, after, located >= 0 ? next[located] : null);
        if (written && !admits(written)) {
          phase[mode] = "";
          paint();
          statusLine("这个组合有问题，没有保存。改好后再点「保存」。");
          return;
        }
        if (written) {
          if (located >= 0) next[located] = written;
          else next.push(written); // a new combo: the explicit append branch
          // The engine deduplicates by derived id (first wins) among the rows
          // it admits: a written row that would be silently dropped, or one
          // that would silently displace another kept row, must never be saved.
          var dup = dupVerdict(written, pairs, next, located >= 0 ? pairs[located] : null);
          if (dup) {
            var wid = derivedId(written);
            refuse(
              mode,
              dup === "dup-id"
                ? "swarm/" + wid + " 和另一个组合重名，没有保存。请点「重新读取（放弃我的改动）」拿最新设置。"
                : "swarm/" + wid + " 和另一个组合重名，保存会让那个组合失效，所以没有保存。请点「重新读取（放弃我的改动）」拿最新设置。",
            );
            return;
          }
        } else if (located >= 0) {
          next.splice(located, 1);
        }
        var admittedCount = 0;
        for (var n = 0; n < next.length; n += 1) {
          if (admits(next[n])) admittedCount += 1;
        }
        if (admittedCount === 0) {
          // No admitted row IS "unconfigured" to the engine: the panel never
          // saves a table the engine would read as empty (even if only rows
          // it drops remain).
          phase[mode] = "";
          paint();
          statusLine("这是最后一个组合，删掉就等于没设置，所以没有删除。想暂时不用，请选「停用」：设置会保留，调用 id 从模型列表里消失。");
          return;
        }
        // options.set replaces the WHOLE options object: carry every non-pairs
        // key back verbatim.
        await api.options.set(Object.assign({}, current, { pairs: next }));
      } catch (err) {
        phase[mode] = "";
        paint();
        var msg = String((err && err.message) || err || "未知错误");
        if (isRateLimitMessage(msg)) {
          statusLine("保存太快了，每秒最多 1 次，请稍等再试。你的改动还在。");
        } else {
          statusLine("保存失败：" + msg + "。你的改动还在，可以再点「保存」。");
        }
        return; // the draft stays as it was; never retried automatically
      }
      try {
        cooldownUntil = Date.now() + 1100;
        combos = swarmRows(next);
        var at = -1;
        for (var q = 0; q < combos.length; q += 1) {
          if (combos[q] === written) {
            at = q;
            break;
          }
        }
        selIdx = at >= 0 ? at : Math.min(sel, Math.max(0, combos.length - 1));
        var afterSlot = written ? slotFromPair(written, mode) : after;
        var idChanged = idChangedOf(before, afterSlot);
        if (!written) {
          // the current combo was removed: show the combo now at selIdx and
          // keep the 调用 id 已删除 remark that was computed for this apply.
          // loadSel runs first so a throwing remark cannot leave the old combo's
          // saved state behind ("保留已保存状态" must hold).
          loadSel(mode);
          notes[mode] = noteAfter(mode, before, afterSlot, pairs, next, located >= 0 ? pairs[located] : null, written);
        } else {
          saved[mode] = afterSlot;
          draft[mode] = clone(afterSlot);
          savedRow = written;
          notes[mode] = mergeNote(
            notes[mode],
            noteAfter(mode, before, afterSlot, pairs, next, located >= 0 ? pairs[located] : null, written),
            idChanged,
          );
        }
        conflict = "";
        phase[mode] = "applied";
        statusLine("已保存。模型列表会自动更新，下一条请求用新设置。");
        paint();
        setTimeout(function () {
          if (phase[mode] !== "applied") return;
          phase[mode] = "";
          paint();
        }, 2400);
        setTimeout(function () {
          paint(); // the 每秒最多保存 1 次 cooldown lifts the disabled 保存 buttons
        }, 1150);
      } catch (e) {
        // The write already succeeded: a throwing refresh step must never
        // leave the column stuck on 保存中… or a stale conflict banner.
        phase[mode] = "";
        conflict = "";
        statusLine("已保存，但面板没刷新成功，请重新打开这一页。");
        try {
          paint();
        } catch (e2) {}
      }
    })();
  }
  function undo(mode) {
    var changed = DIRTY_SLOTS.filter(function (k) {
      return dirtyCell(mode, k);
    });
    draft[mode] = clone(saved[mode]);
    conflict = "";
    statusLine("");
    paint();
    var hd = app.querySelector('[data-fk="hd-' + mode + '"]');
    if (hd && focusLost(document.activeElement)) hd.focus();
    changed.forEach(function (k) {
      flash(mode, k);
    });
  }
  /** Why a valid draft combo id is not served by the saved rows right now. */
  function liveReason(combo, s) {
    var kept = keptRows(combos);
    for (var i = 0; i < kept.length; i += 1) {
      if (kept[i].id === combo) {
        if (kept[i].row && kept[i].row.enabled === false) return "已停用";
        return "";
      }
    }
    for (var j = 0; j < combos.length; j += 1) {
      if (derivedId(combos[j]) === combo) return "设置有问题";
    }
    if (s && typeof s.lead === "string" && comboOf(s.lead, effWorker(s)) === combo) return "设置有问题";
    return "还没保存";
  }
  function copyId(mode) {
    var d = draft[mode];
    var s = saved[mode];
    if (lock) {
      statusLine("还在读取，稍后再复制。");
      return;
    }
    if (typeof d.lead !== "string" || !d.lead.trim()) {
      statusLine("还没有调用 id 可复制。先选协调者，再点「保存」。");
      return;
    }
    var combo = comboOf(d.lead, effWorker(d));
    if (!combo) {
      statusLine("这个模型名里没有字母或数字，生成不了调用 id。请换一个模型，再点「保存」。");
      return;
    }
    var id = callIdOf(d.lead, effWorker(d));
    var copiedOk = false;
    if (api && typeof api.copy === "function") {
      try {
        api.copy(id); // synchronous on purpose: the host reads the user gesture
        copiedOk = true;
      } catch (err) {
        copiedOk = false;
      }
    }
    if (copiedOk) {
      copied[mode] = true;
      // An id the client cannot call yet: say so, but keep the copy. The saved
      // rows decide whether the id is live — a stored row the engine drops is
      // not the whole story when another kept row serves the same id.
      if (!servedIds(combos)[combo]) {
        var bad = invalidCol(mode);
        var draftBad = !!bad && bad !== "dup-id" && bad !== "dup-displace" && bad !== "last-combo" && dirtyCol(mode);
        if (draftBad) {
          statusLine("已复制 " + id + "。但当前改动有问题，保存后也用不了。");
        } else {
          statusLine("已复制 " + id + "，但它现在还用不了（" + liveReason(combo, s) + "）。");
        }
      }
      paint();
      clearTimeout(copyTimers[mode]);
      copyTimers[mode] = setTimeout(function () {
        copied[mode] = false;
        paint();
      }, 1600);
      return;
    }
    // No copy bridge (or it threw): select the id and say how to copy it.
    var selected = false;
    try {
      var t = cells[mode + ".id"].querySelector(".t");
      var sel = window.getSelection();
      if (sel && t) {
        var range = document.createRange();
        range.selectNodeContents(t);
        sel.removeAllRanges();
        sel.addRange(range);
        selected = true;
      }
    } catch (err) {
      selected = false;
    }
    if (selected) {
      statusLine("没法自动复制，已选中 " + id + "，按 Ctrl+C（Mac 按 ⌘C）复制。");
    } else {
      statusLine("没法自动复制，请手动选中 " + id + " 复制。");
    }
  }

  // ---- events ----
  function cellOf(el) {
    var c = el && el.closest ? el.closest("td[data-k]") : null;
    return c && table.contains(c) ? c : null;
  }
  function usesTyper(td) {
    return (NO_CAT || CAT.length === 0) && isModelCell(td.getAttribute("data-mode"), td.getAttribute("data-k"));
  }
  function onPointerOver(e) {
    var td = cellOf(e.target);
    if (!td || td === armed || isOpen() || typing || !editable(td) || usesTyper(td)) return;
    arm(td, false);
  }
  function onFocusIn(e) {
    var t = e.target;
    if (t === roam) {
      // Class-based twin of td:has(>.roam:focus-visible): keeps the 2px ring
      // on kernels without :has().
      if (armed) armed.classList.add("focused");
      return;
    }
    if (t === typer || !t.classList || !t.classList.contains("v")) return;
    var td = cellOf(t);
    if (!td || !editable(td) || usesTyper(td)) return;
    arm(td, true);
  }
  function onFocusOut(e) {
    var t = e.target;
    if (t === roam) {
      if (armed) armed.classList.remove("focused");
      return;
    }
    var td = cellOf(t);
    if (td && td !== armed) td.classList.remove("focused");
  }
  function onClick(e) {
    var t = e.target.closest ? e.target.closest("[data-act]") : null;
    if (t) {
      var act = t.getAttribute("data-act");
      var mode = t.getAttribute("data-mode");
      if (act === "copy") copyId(mode);
      else if (act === "apply") apply(mode);
      else if (act === "undo") undo(mode);
      else if (act === "pick-combo") pickCombo(Number(t.getAttribute("data-idx")));
      else if (act === "add-combo") addCombo();
      else if (act === "confirm-clear") confirmClear(mode);
      else if (act === "cancel-clear") cancelClear(mode);
      else if (act === "confirm-follow") commit(mode, "worker", "");
      else if (act === "toggle-updates") {
        updatesOpen = !updatesOpen;
        paintUpdates();
      } else if (act === "toggle-help") {
        helpOpen = !helpOpen;
        paintHelp();
      } else if (act === "open-release") {
        var releaseUrl = UPD && UPD.releases && UPD.releases[0] ? releaseUrlOf(UPD.releases[0]) : RELEASES_PAGE_URL;
        var bridge = window.magpie;
        if (bridge && typeof bridge.open === "function") {
          try {
            bridge.open(releaseUrl); // synchronous on purpose: the host reads the user gesture
          } catch (err) {
            statusLine("打不开浏览器：" + (err && err.message ? err.message : err));
          }
        } else {
          statusLine("请在浏览器里打开：" + releaseUrl);
        }
      } else if (act === "retry-load" || act === "reload") startLoad();
      else if (act === "retry-catalog") retryCatalog();
      return;
    }
    // A press that hit the text, not the select (a touch, or a press with no
    // pointer move before it): arm the cell; the next press opens the list.
    var v = e.target.closest ? e.target.closest(".v") : null;
    var td = v && cellOf(v);
    if (!td) return;
    if (!editable(td)) {
      var mode = td.getAttribute("data-mode");
      var k = td.getAttribute("data-k");
      if (!lock && k !== "st" && !draft[mode].cleared && (typeof draft[mode].lead !== "string" || !draft[mode].lead)) {
        statusLine("请先选协调者，再选工人和验证者。");
      }
      return;
    }
    if (usesTyper(td)) openTyper(td);
    else arm(td, true);
  }
  function onKeyDown(e) {
    var t = e.target;
    if (!t.classList || !t.classList.contains("v")) return;
    var td = cellOf(t);
    if (td && editable(td) && usesTyper(td) && (e.key === "Enter" || e.key === " " || e.key === "F2")) {
      e.preventDefault();
      openTyper(td);
    }
  }

  // ---- no catalog: one roaming text field for the model cells ----
  var typer = document.createElement("input");
  typer.className = "typer";
  typer.type = "text";
  typer.spellcheck = false;
  typer.autocomplete = "off";
  var typing = null;
  function openTyper(td) {
    var mode = td.getAttribute("data-mode");
    var k = td.getAttribute("data-k");
    var d = draft[mode];
    var key = keyOf(mode, k);
    var leadCell = k === "lead";
    typing = td;
    typer.value = leadCell ? d.lead : k === "worker" ? d.worker : d.options[key] || "";
    typer.placeholder = leadCell ? "provider/model" : "留空 = 和上面一样";
    typer.setAttribute(
      "aria-label",
      MODE[mode].name + " " + capOf(mode, k) + "，填 provider/model 或路由组名" + (leadCell ? "" : "，留空就和上面一样")
    );
    td.appendChild(typer);
    typer.focus();
    typer.select();
  }
  function closeTyper(keep) {
    if (!typing) return null;
    var td = typing;
    typing = null;
    var val = typer.value;
    if (typer.parentNode) typer.parentNode.removeChild(typer);
    if (keep) commit(td.getAttribute("data-mode"), td.getAttribute("data-k"), val);
    return td;
  }
  typer.addEventListener("keydown", function (e) {
    if (e.key !== "Enter" && e.key !== "Escape") return;
    e.preventDefault();
    var td = closeTyper(e.key === "Enter");
    var v = td && td.querySelector(".v");
    if (v) v.focus();
  });
  typer.addEventListener("blur", function () {
    closeTyper(true);
  });

  // ---- the model catalog (.generated/models.js; the only source — Magpie
  // gives a panel no native way to read the model list) ----
  function loadScript(src, label) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = src;
      s.onload = function () {
        resolve();
      };
      s.onerror = function () {
        reject(new Error((label || "脚本") + " 加载失败"));
      };
      document.head.appendChild(s);
    });
  }
  function wait(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }
  function normalizeCatalog(rows) {
    var out = [];
    var seen = {};
    rows.forEach(function (r) {
      if (!r || typeof r.id !== "string") return;
      var id = r.id.trim();
      var cut = id.indexOf("/");
      if (cut <= 0 || cut === id.length - 1) return;
      var provider = id.slice(0, cut).trim();
      var model = id.slice(cut + 1).trim();
      if (!provider || !model) return;
      var seg = provider.toLowerCase();
      if (seg === "swarm" || seg === "weave" || seg === "fusion") return; // never offer ourselves
      if (seen[id]) return;
      seen[id] = true;
      out.push({
        id: id,
        provider: provider,
        model: model,
        name: String(r.name || model),
        context: Number(r.context) || 0,
        output: Number(r.output) || 0,
        input: Array.isArray(r.input) ? r.input.slice() : ["text"],
      });
    });
    return out;
  }
  function loadCatalog() {
    // 5 attempts over ~5 s: the plugin writes the catalog off the request
    // path, so a fresh install may need a moment before the first snapshot.
    var delays = [250, 750, 1500, 2500];
    var attempt = function (left) {
      return loadScript("./.generated/models.js?t=" + Date.now(), "models.js")
        .then(function () {
          var rows = window.MAGPIE_SWARM_MODELS;
          if (!Array.isArray(rows)) throw new Error("models.js 没有清单");
          CAT = normalizeCatalog(rows);
          BY = Object.create(null);
          CAT.forEach(function (r) {
            BY[r.id] = r;
          });
          // A reload must rebuild the option groups from the new catalog.
          catGroups = null;
          catOpt = Object.create(null);
          listKind = "";
          marked = [];
          if (CAT.length === 0) {
            NO_CAT = true;
            NO_CAT_REASON = "empty";
          }
        })
        .catch(function (err) {
          if (left.length === 0) throw err;
          var next = left.slice(1);
          return wait(left[0]).then(function () {
            return attempt(next);
          });
        });
    };
    return attempt(delays);
  }
  function loadReceipts() {
    return Promise.all(
      MODES.map(function (m) {
        return loadScript("./.generated/receipt-" + m.id + ".js?t=" + Date.now(), "receipt-" + m.id)
          .then(function () {
            var data = window["MAGPIE_SWARM_RECEIPT_" + m.id.toUpperCase()];
            if (data && typeof data === "object") RECEIPTS[m.id] = data;
          })
          .catch(function () {
            // No snapshot for this mode (first run, or not finished yet): its
            // row stays hidden.
          });
      })
    );
  }
  function loadUpdate() {
    // Optional: no snapshot (fresh install, check not yet run, failure) simply
    // leaves the 更新说明 bar hidden.
    return loadScript("./.generated/update.js?t=" + Date.now(), "update.js")
      .then(function () {
        var data = window.MAGPIE_SWARM_UPDATE;
        if (data && typeof data === "object" && !Array.isArray(data)) UPD = data;
      })
      .catch(function () {
        // Missing/failed: no update notes to show.
      });
  }
  function retryCatalog() {
    if (catalogRetrying) return;
    catalogRetrying = true;
    // paintBanner only runs inside paint, so the in-flight line needs an
    // explicit paint before the first fetch lands.
    paint();
    loadCatalog().then(
      function () {
        catalogRetrying = false;
        if (CAT.length > 0) {
          NO_CAT = false;
          NO_CAT_REASON = "";
        }
        paint();
      },
      function () {
        catalogRetrying = false;
        NO_CAT = true;
        NO_CAT_REASON = "missing";
        paint();
      }
    );
  }

  // ---- startup: bridge -> handshake -> foreign gate -> parallel catalog +
  // options read -> columns -> first full paint (ready signal last) ----
  var api = window.magpie;
  function startLoad() {
    var keepId = !lock && selIdx < combos.length ? derivedId(combos[selIdx]) : "";
    lock = "loading";
    NO_CAT = false;
    NO_CAT_REASON = "";
    conflict = "";
    UPD = null;
    updatesOpen = false;
    paint();
    Promise.all([
      loadCatalog().catch(function () {
        NO_CAT = true;
        NO_CAT_REASON = "missing";
      }),
      api.options.get(),
      loadReceipts(),
      loadUpdate(),
    ]).then(
      function (results) {
        var options = results[1] || {};
        var pairs = Array.isArray(options.pairs) ? options.pairs : [];
        combos = swarmRows(pairs);
        selIdx = 0;
        if (keepId) {
          for (var k0 = 0; k0 < combos.length; k0 += 1) {
            if (derivedId(combos[k0]) === keepId) {
              selIdx = k0;
              break;
            }
          }
        }
        MODES.forEach(function (m) {
          loadSel(m.id);
        });
        lock = null;
        paint();
        setReady();
      },
      function (err) {
        errorReason = String((err && err.message) || err || "未知错误");
        lock = "error-load";
        paint();
        setReady();
      }
    );
  }

  build();
  paint();
  if (!api || !api.options || typeof api.options.get !== "function" || typeof api.options.set !== "function") {
    lock = "error-bridge";
    paint();
    setReady();
  } else {
    Promise.resolve(api.ready).then(
      function () {
        if (!api.context || !api.context.provider || api.context.provider.id !== "swarm") {
          // The provider-slot panel is drawn into EVERY provider's editor:
          // this gate is the only structural guarantee that the panel never
          // writes another provider's options.
          foreignShown = true;
          lock = "foreign";
          bannerEl.hidden = true;
          table.hidden = true;
          if (ledgerEl) ledgerEl.hidden = true;
          if (combosEl) combosEl.hidden = true;
          if (receiptsEl) receiptsEl.hidden = true;
          if (introEl) introEl.hidden = true;
          if (helpEl) helpEl.hidden = true;
          if (updatesEl) updatesEl.hidden = true;
          hintEl.hidden = true;
          statusEl.hidden = true;
          var f = el("div", "foreign");
          f.appendChild(el("p", null, "这个面板只用来设置 Swarm。"));
          f.appendChild(el("p", "sub", "在 Magpie 里打开「供应商 → Swarm」就能设置。"));
          app.insertBefore(f, statusEl);
          setReady();
          return;
        }
        providerConfirmed = true;
        startLoad();
      },
      function (err) {
        errorReason = String((err && err.message) || err || "未知错误");
        lock = "error-ready";
        paint();
        setReady();
      }
    );
  }
})();
