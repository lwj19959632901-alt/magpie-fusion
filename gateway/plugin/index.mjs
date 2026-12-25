// gateway/plugin/index.mjs — the Magpie plugin surface for the Swarm engine.
//
// Apache-2.0. Original to this repository.
//
// Shape follows the Magpie plugin contract (see magpie-dumate and the
// magpie-community auth providers): config() registers one provider, auth
// declares a keyless api method and a loader whose custom fetch() becomes the
// provider transport. Requests arrive as Anthropic Messages (npm:
// "@ai-sdk/anthropic"), are executed in-process by the Swarm engine
// (gateway/plugin/engine.mjs), and the response is produced by this plugin:
// the provider's `api` is an unreachable sentinel and nothing ever connects to
// it.
//
// Configuration (0.23.0 — native options, hard break): the Magpie plugin
// option `pairs` is the ONLY source of truth. The panel (panel.js) writes it
// through the host's native options.set; the host persists it in its own
// plugins.json, reloads this plugin and refreshes the model list on its own
// (measured on Magpie 0.1.7042: set ~308 ms, the model list follows in ~558
// ms, in-flight streams finish on the old config, the next request uses the
// new one). The 0.22 control service, its hot pairs.json writes, the
// cross-process lock, revisions/409, the CLI, the migration/backup machinery,
// the servicePort option and the legacy leadModel/workerModel option keys are
// all GONE — none of them is read or fallen back to.
//
// Swarm-only, multi-combo (0.28.0): every configured Coordinator+Worker
// combination in options.pairs is served under its own call id
// `swarm/<combo>` — the combo suffix derives from the model short names
// (pairComboId in pairs.mjs; e.g. `swarm/kimi-k3+flash`). Only combos that are
// both configured and enabled are registered with Magpie: the registered
// model map is EXACTLY the enabled combos (ghost ids from earlier edits are
// dropped), and a request for an unconfigured, disabled or unknown id gets an
// explicit 400 (code swarm_mode_not_configured, x-should-retry: false) —
// never a silent fallback to another combo.
//
// Live option reads (2026-12-22): options.set reloads the plugin host, but
// whether the host editor's own 「保存」 reloads it too is UNMEASURED — so
// readOptionArray prefers magpie.option() (the host's live option store) over
// the factory `options` argument, an unknown id forces an options re-read
// (rate-limited to UNKNOWN_REFRESH_MIN_INTERVAL_MS), and a known id's request
// compares the options signature. Either way a pairs change made outside
// options.set reaches the engine within one request or one 500 ms window,
// without relying on the host reload assumption.
//
// The provider panel's model list lives in .generated/models.js (servable like
// a sibling of panel.html, but under a dot-prefixed directory the host's
// pathsStamp walk skips — yetone/magpie#7198), refreshed off the request path
// by models.mjs.
//
// The panel's update-notes bar lives in .generated/update.js (same directory
// rule), written by updates.mjs. That is the plugin's ONLY outbound network
// beyond the loopback Magpie gateway: one read-only GET to the public GitHub
// Releases API every 6 hours (1 hour after a failure), carrying no credentials
// and no local data — public release metadata only, URL validated/allowlisted,
// redirects never followed, 8 s timeout, 512 KiB cap, failures silent (one log
// line). It powers the folded 更新说明 bar: newer release -> notes + how to
// update; up to date -> bar hidden. Tests inject updateCheckFetch / updateFile
// or disable it with updateCheck:false; there is no user option for it.
//
// Engine behavior constants (pairs.mjs): the per-lead-call fuse (180 s), the
// per-segment Lead step budget (8), the lead-route cooldown (60 s), the Lead
// context budget (1 MB) and the (absent) tool ceilings are built-in constants
// since 0.23.0 — no longer per-pair fields. The per-pair engine cache keys on
// the resolved route + those constants + the worker + workflow/workflowOptions,
// so an edit that changes a pair's lead rebuilds that pair's engine on the next
// request.
//
// Image intake (0.26.1): the declared modalities.input mirrors the pair's Lead
// (Coordinator) catalog entry — ["text"] without one. There is no image
// forwarding lane (the removed legacy parking lane lived in the removed coordinator.mjs;
// Swarm workers receive text briefs), so the Worker's modality never widens
// the declaration.

import fs from "node:fs";

import { adaptResponse, applyMagpieEffort, detectDialect, normalizeRequest, openAiErrorBody } from "../client-codec.mjs";
import { errorTypeForStatus } from "../llm.mjs";
import { responsesErrorBody } from "../responses-codec.mjs";
import { createSwarmEngine, resolveClientLabel } from "./engine.mjs";
import { createModelsCatalogRefresher, defaultModelsFile, deleteLegacyGeneratedFiles, readModelsSnapshotFile } from "./models.mjs";
import { createUpdateChecker } from "./updates.mjs";
import {
  DEFAULT_CONTEXT_LIMIT,
  DEFAULT_OUTPUT_LIMIT,
  MODE_ERROR_CODE,
  PAIRS_ALL_INVALID_ERROR_CODE,
  catalogEntryFor,
  engineCacheKey,
  isRoutingGroupRef,
  loadPairs,
  normalizePairId,
  resolveContextLimit,
  resolveInputModalities,
  resolveLeadRoutes,
  resolveLeadTools,
  resolveMaxContext,
  resolveModePair,
  resolveModelOutputLimit,
  resolveOutputLimit,
  resolvePairWorkerTools,
  resolveRoleOutputBudgets,
  resolveVerifierModel,
  resolveWorkflow,
  resolveWorkflowOptions,
  servedPairs,
} from "./pairs.mjs";
import { runWithMagpieSession } from "./routes.mjs";

function readRootManifest() {
  try {
    return JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  } catch {
    return {};
  }
}

const ROOT_MANIFEST = readRootManifest();

/** Public repository URL derived from root package.json repository.url. */
function providerWebsite() {
  const url = String(ROOT_MANIFEST?.repository?.url ?? "").trim().replace(/^git\+/, "").replace(/\.git$/, "");
  if (/^https:\/\//.test(url)) return url;
  return "https://github.com/lwj19959632901-alt/magpie-swarm";
}

export const PROVIDER_ID = "swarm";
export const PROVIDER_NAME = "Swarm";
export const PROVIDER_WEBSITE = providerWebsite();
/** Mirrors root package.json magpie.maxConcurrency; the load percentage is relative to it. */
export const PROVIDER_MAX_CONCURRENCY = (() => {
  const value = Number(ROOT_MANIFEST?.magpie?.maxConcurrency);
  return Number.isInteger(value) && value > 0 ? value : 2;
})();
/** Never connected to: loader.fetch produces every response in-process. */
export const SENTINEL_BASE_URL = "http://127.0.0.1:1/swarm";
/**
 * Minimum gap between unknown-model forced options reloads (ms). A known
 * (enabled) id's request always compares the options signature; only the
 * unknown-id forced reload is rate-limited.
 */
export const UNKNOWN_REFRESH_MIN_INTERVAL_MS = 500;

export const AUTO_MODEL = Object.freeze({
  name: "Swarm (Coordinator+Workers)",
  limit: { context: DEFAULT_CONTEXT_LIMIT, output: DEFAULT_OUTPUT_LIMIT },
  tool_call: true,
  reasoning: true,
  attachment: false,
  modalities: { input: ["text"], output: ["text"] },
  variants: { max: {} },
  // The provider's own API is Anthropic Messages (npm: @ai-sdk/anthropic).
  // also lists the extra API this model serves natively through providerFetch:
  // OpenAI Responses (/v1/responses), verified against an isolated Magpie
  // gateway before this declaration is kept. Never add compaction/seals here.
  also: ["@ai-sdk/openai"],
});

function jsonError(status, message, { code, headers, type } = {}) {
  return Response.json(
    { type: "error", error: { type: type ?? errorTypeForStatus(status), message, ...(code ? { code } : {}) } },
    { status, headers },
  );
}

/**
 * jsonError in the caller's dialect (P1-7): OpenAI Chat and Responses get
 * their own error shapes. `code` (e.g. swarm_mode_not_configured) is carried
 * in all three dialect bodies — Anthropic {type,message,code}, OpenAI
 * {message,type,code}, the Responses envelope likewise; only the shapes
 * differ. `headers` rides on the Response (the 400 mode refusal sends
 * x-should-retry: false so Magpie passes it to the client with no failover
 * and no bench — a 404 or a "model not found" wording would bench the whole
 * swarm account, yetone/magpie@5674a65 internal/gateway/fallback.go:2826).
 */
function dialectError(status, message, dialect, { code, headers, type } = {}) {
  const resolvedType = type ?? errorTypeForStatus(status);
  const body = { type: "error", error: { type: resolvedType, message, ...(code ? { code } : {}) } };
  if (dialect === "openai") {
    return Response.json(openAiErrorBody(body), { status, headers });
  }
  if (dialect === "responses") {
    return Response.json(responsesErrorBody(body), { status, headers });
  }
  return jsonError(status, message, { code, headers, type: resolvedType });
}

/** Deterministic JSON for option values (object keys sorted, arrays ordered). */
function stableJson(value) {
  if (Array.isArray(value)) {
    return `[${value
      .map((entry) => (entry === undefined || typeof entry === "function" || typeof entry === "symbol" ? "null" : stableJson(entry)))
      .join(",")}]`;
  }
  if (value && typeof value === "object") {
    const keys = Object.keys(value)
      .sort()
      .filter((key) => {
        const entry = value[key];
        return entry !== undefined && typeof entry !== "function" && typeof entry !== "symbol";
      });
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  if (typeof value === "number" && !Number.isFinite(value)) return "null";
  const encoded = JSON.stringify(value);
  return encoded === undefined ? "null" : encoded;
}

/**
 * Magpie plugin factory.
 *
 * `input` is the host context ({ magpie, directory, ... }); `options` is the
 * plugin's configured option object at load time. Live reads go through
 * magpie.option() (see the header note); `options` is the fallback for hosts
 * without magpie.option and for tests.
 */
export const SwarmPlugin = async (input = {}, options = {}) => {
  const magpie = input?.magpie ?? input ?? {};
  const log = typeof magpie?.log === "function" ? (message) => magpie.log(`[swarm] ${message}`) : (message) => console.log(`[swarm-plugin] ${message}`);
  const now = typeof input?.now === "function" ? input.now : () => Date.now();

  // Per-model concurrency reported to Magpie's magpie.load: 100% means
  // PROVIDER_MAX_CONCURRENCY requests are in flight at once. Magpie's "Busy
  // models last" routing reads it; a host without the hook is simply not told.
  const reportLoad = typeof magpie?.load === "function" ? (loads) => magpie.load(PROVIDER_ID, loads) : null;
  const activeByModel = new Map();
  let loadReportFailed = false;
  const bumpModelLoad = (modelId, delta) => {
    if (!reportLoad) return;
    const active = Math.max(0, (activeByModel.get(modelId) ?? 0) + delta);
    if (active === 0) activeByModel.delete(modelId);
    else activeByModel.set(modelId, active);
    const percent = Math.min(10000, Math.round((active / PROVIDER_MAX_CONCURRENCY) * 100));
    try {
      reportLoad({ [modelId]: percent });
    } catch (err) {
      if (!loadReportFailed) {
        loadReportFailed = true;
        log(`magpie.load failed: ${err?.message ?? err}`);
      }
    }
  };

  // One-time migration: the runtime artifacts moved into .generated/ — delete
  // the legacy models.js/pairs.js at the plugin root. Only when the catalog
  // file is not overridden (an override means a test or a custom setup owns
  // the paths, and the default directory is not ours to touch). The deletion
  // is a one-time stamp change and trips one host restart — expected, see
  // models.mjs deleteLegacyGeneratedFiles.
  if (!input?.modelsCatalogFile) {
    deleteLegacyGeneratedFiles({ log });
  }

  /**
   * One plugin option as an ARRAY, read LIVE: magpie.option() (the host's
   * option store) first, the factory `options` argument as the fallback for
   * hosts without magpie.option and for tests. Live-first because whether the
   * host editor's own 「保存」 reloads this host is unmeasured (see the header
   * note); null when neither side holds an array — loadPairs then reports
   * "not configured". An empty array is a real value ("not configured"), not
   * "absent".
   *
   * Extension rule for a SECOND plugin option key: extend readOptionsSignature
   * below with it (this reader is array-only — a non-array scalar needs its own
   * reader), add its default to magpie.options in BOTH package.json files
   * (root + gateway/plugin), and — when the value changes engine behavior —
   * pairs.mjs engineCacheKey.
   */
  const readOptionArray = (name) => {
    const viaMagpie = magpie?.option?.(PROVIDER_ID, name);
    if (Array.isArray(viaMagpie)) return viaMagpie;
    const direct = options?.[name];
    if (Array.isArray(direct)) return direct;
    return null;
  };

  // The panel's model catalog (.generated/models.js). Fire-and-forget:
  // touch() only schedules a timer, so neither config() nor a request ever
  // waits on the gateway. 🔴 Never call this from provider.models() — that
  // hook runs in magpie's provider-listing path and would deadlock against the
  // gateway it is fetching from. See models.mjs for the rules.
  const catalog = createModelsCatalogRefresher({
    log,
    fetchImpl: input?.modelsCatalogFetch,
    file: input?.modelsCatalogFile,
  });
  const touchCatalog = () => {
    if (input?.modelsCatalog === false) return;
    catalog.touch();
  };

  // The panel's update-notes snapshot (.generated/update.js). Fire-and-forget
  // like the catalog: touch() writes the baseline synchronously and schedules
  // one read-only GitHub Releases check on a timer; config() never waits on
  // it. See updates.mjs for the request gate, TTL and privacy rules.
  const updates = createUpdateChecker({
    log,
    fetchImpl: input?.updateCheckFetch,
    file: input?.updateFile,
    currentVersion: String(ROOT_MANIFEST?.version ?? ""),
    now,
  });
  const touchUpdates = () => {
    if (input?.updateCheck === false) return;
    updates.touch();
  };

  // The options.pairs state, re-resolved whenever the options signature
  // changes (see refreshPairsState) — no file lanes, no revisions (0.23.0).
  let pairsState = null;
  let optionsSignature = null;
  let lastUnknownRefreshAt = -Infinity;
  // Every plugin option key belongs in this signature (extension rule: see
  // readOptionArray's doc above) — a key left out never triggers a reload.
  const readOptionsSignature = () => stableJson(readOptionArray("pairs") ?? null);
  const loadPairState = () => loadPairs({ pairs: readOptionArray("pairs"), log });
  const readPairs = () => {
    pairsState ??= loadPairState();
    return pairsState;
  };

  /**
   * The catalog snapshot on disk (`.generated/models.js`, the same file the
   * panel loads): each entry carries the member's context/output window, which
   * is where the pair-limit resolver reads the Lead's real window from.
   * 🔴 A LOCAL synchronous file read ONLY. Fetching the gateway from config()
   * or provider.models() is the wait loop models.mjs's header forbids (those
   * hooks run inside magpie's own provider path); the refresher above owns the
   * fetch, off the request path. null when the snapshot is absent or
   * unreadable — pair limits then fall back to their defaults, and the next
   * TTL refresh plus host start picks the fresh windows up.
   */
  const readCatalogSnapshot = () => readModelsSnapshotFile(input?.modelsCatalogFile || defaultModelsFile());

  /**
   * Route cache for the current pairsState: pair id -> { routes }.
   * resolveLeadRoutes() emits derivation notices; resolving it per request (and
   * again in retireReplacedEngines) replayed those notices and rebuilt lists
   * needlessly. The cache is recomputed when the options signature changes.
   * (0.26.1: no imageForward entry any more — the forwarding flag left with
   * the removed image-forwarding lane, and a catalog modality flip no longer
   * changes engine behavior.)
   */
  let routeCache = new Map();
  let routeCacheStateSignature = null;
  const buildRouteCache = () => {
    // Only ENABLED pairs serve: a disabled mode's engine must retire at the
    // same refresh as removing it would.
    const pairs = servedPairs(pairsState?.pairs);
    const signature = optionsSignature ?? "";
    if (routeCacheStateSignature === signature) return;
    const next = new Map();
    for (const pair of pairs) {
      let routes = [];
      try {
        routes = resolveLeadRoutes(pair, { log });
      } catch (err) {
        log(`lead routes failed: ${err?.message ?? err}`);
      }
      next.set(pair.id, { routes });
    }
    routeCache = next;
    routeCacheStateSignature = signature;
  };
  const routeInfoFor = (pair) => {
    const id = pair?.id;
    const cached = routeCache.get(id);
    if (cached) return cached;
    let routes = [];
    try {
      routes = resolveLeadRoutes(pair, { log });
    } catch (err) {
      log(`lead routes failed: ${err?.message ?? err}`);
    }
    const entry = { routes };
    routeCache.set(id, entry);
    return entry;
  };

  const refreshPairsState = (force = false, { checkOptions = true } = {}) => {
    const nextOptionsSignature = readOptionsSignature();
    const optionsChanged = checkOptions && nextOptionsSignature !== optionsSignature;
    if (pairsState === null || force || optionsChanged) {
      optionsSignature = nextOptionsSignature;
      pairsState = loadPairState();
      buildRouteCache();
      retireReplacedEngines();
    } else {
      buildRouteCache();
    }
    return pairsState;
  };
  const pairForRequest = (model) => {
    const wanted = normalizePairId(model);
    // "known" means an ENABLED id: options changes are picked up on the next
    // request for one. Unknown/disabled ids keep the forced reload +
    // rate-limit behavior below, so repeated bad ids cannot amplify IO.
    const known = pairsState !== null && servedPairs(pairsState.pairs).some((pair) => pair?.id === wanted);
    refreshPairsState(false, { checkOptions: known });
    const first = resolveModePair(readPairs().pairs, wanted);
    if (first.pair) return first.pair;
    // Unknown (or renamed) id: options may have changed without a host reload
    // (the host editor's own 「保存」, see the header note). The forced reload
    // is a live options read + signature compare; rate-limit it so repeated
    // bad ids cannot amplify IO.
    const stamp = now();
    if (stamp < lastUnknownRefreshAt || stamp - lastUnknownRefreshAt >= UNKNOWN_REFRESH_MIN_INTERVAL_MS) {
      lastUnknownRefreshAt = stamp;
      refreshPairsState(true);
    }
    const second = resolveModePair(pairsState.pairs, wanted);
    if (second.pair) return second.pair;
    // An unconfigured, disabled or unknown mode is an explicit refusal, never
    // a fallback to another combo. providerFetch maps it to the 400 contract
    // (swarm_mode_not_configured / swarm_pairs_all_invalid).
    if (second.error.modeErrorKind === "unconfigured" && (pairsState?.droppedCount ?? 0) > 0) {
      // Combos ARE configured but every option row failed to parse: say so
      // distinctly (new code + message, same 400 + x-should-retry: false) —
      // the fix is repairing the existing rows, not creating a first combo.
      const allInvalid = new Error(
        `Swarm 已配置 ${pairsState.droppedCount} 个组合，但全部无效、无法解析。请打开 Swarm 面板，修正各组合的 lead/worker（provider/model 全限定 id 或路由组名）后重试。`,
      );
      allInvalid.code = PAIRS_ALL_INVALID_ERROR_CODE;
      allInvalid.modeErrorKind = "all-invalid";
      throw allInvalid;
    }
    throw second.error;
  };

  /** Map<pair id, engine record>; retired records stay alive for in-flight bodies. */
  const engines = new Map();
  /** Every engine record not yet closed (current or retired-with-drain), for dispose. */
  const liveRecords = new Set();
  const closeRecord = (record) => {
    if (!record || record.closed) return;
    record.closed = true;
    liveRecords.delete(record);
    try {
      record.engine.close?.();
    } catch (err) {
      log(`engine close failed: ${err?.message ?? err}`);
    }
  };
  const retireRecord = (id, record) => {
    // Log only on the retirement transition: a re-retire of an already-retired
    // record (each request while it drains) must not repeat the line.
    const freshlyRetired = !record.retired;
    record.retired = true;
    if (record.activeRequests === 0) {
      closeRecord(record);
      if (engines.get(id) === record) engines.delete(id);
    } else if (freshlyRetired) {
      log(`engine ${id} 已退役，等待 ${record.activeRequests} 个在途请求排空后关闭`);
    }
  };
  const retireReplacedEngines = () => {
    // Only ENABLED pairs keep their engines: disabling a mode retires its
    // engine at the same refresh as removing it would.
    const pairs = servedPairs(pairsState?.pairs);
    const catalogSnapshot = readCatalogSnapshot();
    for (const [id, record] of engines) {
      const pair = pairs.find((entry) => entry.id === id);
      if (!pair) {
        retireRecord(id, record);
        continue;
      }
      try {
        const info = routeInfoFor(pair);
        const budgets = resolveRoleOutputBudgets(pair, { catalog: catalogSnapshot });
        const key = engineCacheKey(pair, { routes: info.routes, budgets });
        if (key !== record.key) retireRecord(id, record);
      } catch (err) {
        retireRecord(id, record);
        log(`engine key failed: ${err?.message ?? err}`);
      }
    }
  };
  const ensureEngine = (pair) => {
    // pairForRequest only ever hands over an enabled, configured pair: lead
    // and id are always non-empty here (the old unconfigured-lead guard moved
    // to the 400 mode refusal).
    const id = pair.id;
    const workerModel = pair?.worker || pair.lead;
    // 0.26.0: Swarm-only. The pair row carries the workflow identity plus its
    // normalized options; workflowOptions (and the verifier model) enter
    // engineCacheKey through pairs.mjs, so a pair edit retires the cached
    // engine after in-flight requests drain.
    const workflow = resolveWorkflow(pair);
    const workflowOptions = resolveWorkflowOptions(pair);
    const verifierModel = resolveVerifierModel(pair);
    // The cache signature is the RESOLVED effective lead route list (0.23.0:
    // exactly the pair's own lead) plus the constant lead fuse / tool ceilings
    // and the worker. Reuse the route list cached for this pairsState:
    // resolving it here would rebuild the list on every request.
    const routeInfo = routeInfoFor(pair);
    const leadModels = routeInfo.routes;
    // The Lead/Worker tool ceilings (null = no ceiling) enter the cache key
    // through engineCacheKey.
    const leadTools = resolveLeadTools(pair);
    const workerTools = resolvePairWorkerTools(pair);
    const catalogSnapshot = readCatalogSnapshot();
    const budgets = resolveRoleOutputBudgets(pair, { catalog: catalogSnapshot });
    const key = engineCacheKey(pair, { routes: leadModels, budgets });
    let record = engines.get(id);
    if (record && (record.retired || record.key !== key)) {
      retireRecord(id, record);
      record = null;
    }
    if (!record) {
      const engine = (input?.createEngine ?? createSwarmEngine)({
        leadModels,
        workerModel,
        workflow,
        workflowOptions,
        verifierModel,
        // The pair's derived call-id suffix rides into the latest-run receipt
        // so the panel can name the combination that produced it.
        comboId: id,
        // Production troubleshooting relies on the local usage stats in SQLite
        // (usage / worker_calls / receipts); they stay local, never networked.
        localUsageStats: true,
        // config reaches the coordinator ONLY through options.config (engine.mjs
        // forwards it verbatim). leadTools/workerTools (null = no ceiling) narrow
        // the two client faces and are read by Swarm. (0.26.2 removed the
        // historical maxLeadSteps/leadCooldownMs config keys and their
        // cache-key components — Swarm never read them.)
        config: {
          leadTools,
          workerTools,
          ...(budgets.workerMaxTokens !== null ? { workerMaxTokens: budgets.workerMaxTokens } : {}),
          ...(budgets.verifierMaxTokens !== null ? { verifierMaxTokens: budgets.verifierMaxTokens } : {}),
        },
        // Per-role output budgets resolve through this LIVE reader: every call
        // re-reads the stat-gated catalog snapshot (one statSync per call), so
        // a catalog rewrite updates an OVERRIDE model's output budget without
        // waiting for an engine rebuild. The pair's own worker/verifier budgets
        // still enter frozen through config + engineCacheKey above, so a
        // catalog change for them rebuilds the engine as before.
        resolveOutputLimit: (modelId) => resolveModelOutputLimit(modelId, { catalog: readCatalogSnapshot() }),
        // input.engineOptions: extra createSwarmEngine options (tests only);
        // a key it sets overrides the pair-derived value, including config.
        ...(input?.engineOptions ?? {}),
        log,
      });
      record = { engine, key, modelId: id, activeRequests: 0, retired: false, closed: false };
      engines.set(id, record);
      liveRecords.add(record);
    }
    return record;
  };
  const acquireEngine = (pair) => {
    if (disposed) {
      const err = new Error("Swarm 插件正在关闭，已拒绝新请求");
      err.code = "plugin_disposed";
      throw err;
    }
    const record = ensureEngine(pair);
    record.activeRequests += 1;
    bumpModelLoad(record.modelId, 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      record.activeRequests = Math.max(0, record.activeRequests - 1);
      bumpModelLoad(record.modelId, -1);
      if (record.activeRequests === 0) notifyDrainWaiters();
      if (record.retired && record.activeRequests === 0) {
        closeRecord(record);
        if (engines.get(pair.id) === record) engines.delete(pair.id);
      }
    };
    return { record, release };
  };
  const trackResponse = (lease, response) => {
    if (!response.body) {
      lease.release();
      return response;
    }
    const reader = response.body.getReader();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      lease.release();
    };
    try {
      const body = new ReadableStream({
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (done) {
              release();
              controller.close();
            } else {
              controller.enqueue(value);
            }
          } catch (err) {
            release();
            controller.error(err);
          }
        },
        async cancel(reason) {
          try {
            await reader.cancel(reason);
          } finally {
            release();
          }
        },
      });
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    } catch (err) {
      release();
      throw err;
    }
  };

  /**
   * The provider transport. The AI SDK has already built an Anthropic
   * Messages request; parse it, run the engine, return its Response.
   *
   * Body is read from init.body first: constructing `new Request(existing,
   * init)` with a body is not portable across hosts/undici versions.
   */
  const providerFetch = async (requestInput, init = {}) => {
    const isRequest = requestInput instanceof Request;
    const requestUrl = isRequest
      ? requestInput.url
      : typeof requestInput === "string"
        ? requestInput
        : requestInput?.url ?? requestInput?.href ?? "";
    const headers = new Headers(isRequest ? requestInput.headers : undefined);
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => headers.set(key, value));
    }
    const signal = init?.signal ?? (isRequest ? requestInput.signal : undefined);
    // Header/path dialect for errors that fire before the body is readable.
    const dialectForErrors = detectDialect({ headers, path: requestUrl });
    if (disposed) return dialectError(503, "Swarm 插件正在关闭，已拒绝新请求", dialectForErrors);
    touchCatalog();
    try {
      signal?.throwIfAborted?.();
    } catch (err) {
      return dialectError(499, "请求已中止", dialectForErrors);
    }
    let raw = "";
    try {
      if (typeof init?.body === "string") raw = init.body;
      else if (init?.body && ArrayBuffer.isView(init.body)) raw = Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength).toString("utf8");
      else if (init?.body instanceof ArrayBuffer) raw = Buffer.from(init.body).toString("utf8");
      else if (isRequest) raw = await requestInput.clone().text();
      else raw = await new Request(requestInput, init).text();
    } catch (err) {
      if (signal?.aborted) return dialectError(499, "请求已中止", dialectForErrors);
      return dialectError(400, `Swarm 插件无法读取请求体：${err?.message ?? err}`, dialectForErrors);
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return dialectError(400, `Swarm 插件只接受 JSON 请求体：${err?.message ?? err}`, dialectForErrors);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return dialectError(400, "Swarm 插件只接受 JSON 对象请求体", dialectForErrors);
    }
    // The codec decides how this client speaks: anthropic (default,
    // byte-identical), openai (Chat Completions) or responses (OpenAI
    // Responses API), both normalized into the internal shape.
    const dialect = detectDialect({ headers, body: parsed, path: requestUrl });
    // Image blocks ride the anthropic identity path unvalidated on purpose:
    // byte-equality is the contract for the native dialect. Swarm never fetches
    // an image URL — the Magpie host's netguard judges the resolved address at
    // download time (see "Image URLs" in responses-codec.mjs).
    const normalized =
      dialect === "openai"
        ? normalizeRequest(parsed)
        : dialect === "responses"
          ? normalizeRequest(parsed, { dialect })
          : parsed;
    // Effort is applied after dialect normalization and before the engine sees
    // the body. The host's X-Magpie-Effort (then the raw body's reasoning
    // fields) wins; an absent or unknown level leaves the body untouched.
    const body = applyMagpieEffort(normalized, { headers, raw: parsed });
    let lease;
    let pair;
    try {
      // Exact mode id ("swarm/" stripped; legacy "weave/" and "fusion/" accepted too). An
      // unconfigured, disabled or unknown id throws the
      // swarm_mode_not_configured refusal — never a fallback.
      pair = pairForRequest(parsed.model);
      lease = acquireEngine(pair);
    } catch (err) {
      if (err?.code === "plugin_disposed") return dialectError(503, "Swarm 插件正在关闭，已拒绝新请求", dialect);
      if (err?.code === MODE_ERROR_CODE || err?.code === PAIRS_ALL_INVALID_ERROR_CODE) {
        // Plain 400, code in the OpenAI/Responses bodies, x-should-retry:
        // false, no Retry-After: Magpie passes it to the client untouched (no
        // failover, no bench — retryable() at yetone/magpie@5674a65
        // internal/gateway/fallback.go:2826 treats 404 as retryable and would
        // bench the whole swarm account). The all-invalid refusal shares the
        // exact same contract, only its code/message differ.
        return dialectError(400, String(err?.message ?? err), dialect, { code: err.code, headers: { "x-should-retry": "false" } });
      }
      // Local troubleshooting detail (absolute prompt path etc.) belongs in the
      // host log only. Prompt-file failures keep their basename-safe message;
      // any other setup failure answers with a fixed wording so a host path or
      // raw fs/sqlite error never reaches the client.
      log(`engine setup failed (${err?.code ?? "error"}): ${err?.details?.file ?? err?.message ?? err}`);
      const promptError = err?.code === "prompt_unreadable" || err?.code === "prompt_empty";
      return dialectError(
        400,
        promptError ? String(err?.message ?? err) : "Swarm 引擎初始化失败，请检查主机日志（[swarm] 前缀）",
        dialect,
        { headers: { "x-should-retry": "false" } },
      );
    }
    if (disposed) {
      lease.release();
      return dialectError(503, "Swarm 插件正在关闭，已拒绝新请求", dialect);
    }
    try {
      const clientLabel = resolveClientLabel({ headers, pair, dialect });
      const session = String(headers.get("x-magpie-session") ?? "").trim();
      const response = await runWithMagpieSession(session, () =>
        lease.record.engine.respond({
          body,
          headers,
          signal,
          dialect,
          clientLabel,
          // Real engines call this once when the turn settles, releasing the
          // lease even if the response body is never consumed. Legacy fake
          // engines that ignore it keep the trackResponse fallback below.
          onSettled: () => lease.release(),
        }),
      );
      return trackResponse(lease, await adaptResponse({ response, dialect }));
    } catch (err) {
      lease.release();
      log(`respond failed: ${err?.message ?? err}`);
      return dialectError(500, "Swarm 插件内部错误", dialect);
    }
  };

  /**
   * Pair list -> Magpie model map, shared by config() (registration at host
   * start) and provider.models() (the model-list refresh) so the two can
   * never drift. fromEntries keeps ids like "__proto__" as own keys instead
   * of hitting the prototype setter. Only actual pairs are registered.
   *
   * Every pair advertises ITS OWN context/output limits, resolved from the
   * catalog window of the pair's PRIMARY Lead, falling back to the historical
   * 200000/8192 defaults. The client sizes its budget and compaction from the
   * declared context, so one hardcoded 200k for a pair whose Lead takes ~1M
   * would compact far too early.
   *
   * modalities.input is likewise derived per pair from the data path
   * (pairs.mjs resolveInputModalities): exactly the Lead's (Coordinator's)
   * input modalities — there is no forwarding lane, so the Worker never widens
   * the declaration. Without a catalog (or with an old-format snapshot) every
   * pair declares ["text"] — as before.
   */
  const modelsFromPairs = (pairs, catalog) => {
    const modelFor = (pair) => {
      const context = resolveContextLimit(pair, { catalog });
      const maxContext = resolveMaxContext(pair, { catalog });
      const model = {
        ...AUTO_MODEL,
        limit: { context, output: resolveOutputLimit(pair, { catalog }) },
        modalities: { ...AUTO_MODEL.modalities, input: resolveInputModalities(pair, { catalog }) },
      };
      if (maxContext > 0) model.maxContext = maxContext;
      if (pair?.name) model.name = pair.name;
      // reasoning:true with no variants makes the host borrow the vendor's
      // effort ladder, so a Lead whose catalog lists low/high/max would
      // otherwise advertise only AUTO_MODEL's max. Levels come from that Lead
      // entry; without them the historical {max:{}} stays. AUTO_MODEL itself
      // is not rewritten.
      const levels = catalogEntryFor(catalog, pair?.lead)?.reasoningLevels;
      if (Array.isArray(levels) && levels.length > 0) {
        model.variants = Object.fromEntries(levels.map((level) => [level, {}]));
      }
      // A snapshot hit whose catalog has no entry for a bare name or routing-
      // group ref Lead is almost always a typo (a qualified provider/model
      // miss usually just means an absent provider row, so it stays silent —
      // that keeps periodic model refreshes from amplifying the noise). One
      // line quoting the ref verbatim, never guessing members; the declared
      // windows stay the defaults either way.
      const leadRef = typeof pair?.lead === "string" ? pair.lead.trim() : "";
      if (
        Array.isArray(catalog) &&
        leadRef &&
        (!leadRef.includes("/") || isRoutingGroupRef(leadRef)) &&
        catalogEntryFor(catalog, leadRef) === undefined
      ) {
        log(`models: Lead 引用 "${leadRef}" 在目录快照中查无条目，窗口回落默认（不猜成员，请核对路由组名/裸模型 id 拼写）`);
      }
      return model;
    };
    return Object.fromEntries(pairs.map((pair) => [pair.id, modelFor(pair)]));
  };

  /** Own-property assignment: an id of "__proto__" must not hit the setter. */
  const defineOwn = (target, id, value) => {
    Object.defineProperty(target, id, { value, enumerable: true, writable: true, configurable: true });
  };

  let disposed = false;
  let disposePromise = null;
  const drainWaiters = new Set();
  const notifyDrainWaiters = () => {
    for (const check of [...drainWaiters]) {
      try {
        check();
      } catch {
        // A waiter failure must never break lease release.
      }
    }
  };

  // Load once at startup.
  optionsSignature = readOptionsSignature();
  pairsState = loadPairState();
  buildRouteCache();

  return {
    config: async (config = {}) => {
      config.provider ??= {};
      const was = config.provider[PROVIDER_ID] ?? {};
      // Re-read here so an options edit appears on the next model refresh.
      refreshPairsState(true);
      // The Lead windows live in the locally written catalog snapshot; reading
      // it is a sync file read, never a gateway fetch (deadlock red line).
      const catalogSnapshot = readCatalogSnapshot();
      if (catalogSnapshot === null) log("models catalog snapshot unavailable; pair limits fall back to defaults");
      const models = modelsFromPairs(servedPairs(pairsState.pairs), catalogSnapshot);
      // 这两项故意不写（magpie 0.1.7482）：
      // - 不设 localFolder。Swarm 的出站虽是 127.0.0.1:3425 回环，但 provider 本身要应答远程 agent；
      //   localFolder:true 会让路由组对远程 agent 跳过它，只剩它时直接回 403（local_folder）。
      // - 不设 magpie.providers.swarm.risk。risk 封号标记面向会封号的风险供应商（TeleAgent 由宿主
      //   强制打标，与 Swarm 无关）。缺字段等于不声明；true 或一句不超过 300 字的纯文本才会打标。
      // package.json 不能写注释，所以记在这里，而不是往 manifest 里塞字段。
      config.provider[PROVIDER_ID] = {
        name: PROVIDER_NAME,
        npm: "@ai-sdk/anthropic",
        api: SENTINEL_BASE_URL,
        website: PROVIDER_WEBSITE,
        // name/npm/api/website deliberately precede ...was so a host-carried
        // value wins: host-side edits to those fields survive a reload. models
        // is the ONE exception and must follow ...was — the registered map is
        // EXACTLY the enabled modes: ghost/legacy ids from earlier edits
        // (including Magpie's carried-over was.models) are dropped.
        ...was,
        models,
      };
      // The panel's model list is refreshed off the request path.
      touchCatalog();
      touchUpdates();
    },

    auth: {
      provider: PROVIDER_ID,
      single: true,
      methods: [
        {
          type: "api",
          keyless: true,
          label: "本机 Swarm（无需密钥）",
          labels: {
            zh: "本机 Swarm（无需密钥）",
            "zh-TW": "本機 Swarm（無需金鑰）",
            en: "Local Swarm (no API key)",
          },
          authorize() {
            return { type: "success", key: "local" };
          },
        },
      ],

      /**
       * Magpie only runs loader when plugin-auth.json has a stored account
       * (keyless methods still need one login). With no account, return {}
       * so no transport is installed at all.
       */
      async loader(getAuth) {
        let auth;
        try {
          auth = await getAuth();
        } catch {
          return {};
        }
        if (!auth) return {};
        return {
          baseURL: SENTINEL_BASE_URL,
          apiKey: "local",
          fetch: providerFetch,
        };
      },
    },

    provider: {
      id: PROVIDER_ID,
      /**
       * Magpie's provider page calls this when it re-lists the provider's
       * models. config() only runs at host start, so re-read the options here
       * and refresh the registered map IN PLACE (Magpie keeps the same
       * object). The map becomes exactly the enabled modes: ids not in the
       * fresh enabled set are deleted and the fresh ones defined. A failure
       * never breaks model listing.
       *
       * The catalog is never touched/fetched here: this hook runs in magpie's
       * provider-listing path and would deadlock against the gateway (the
       * models.mjs red line).
       */
      async models(provider) {
        const target = provider && typeof provider === "object" ? (provider.models ??= {}) : {};
        try {
          refreshPairsState(true);
          const fresh = modelsFromPairs(servedPairs(pairsState.pairs), readCatalogSnapshot());
          for (const id of Object.keys(target)) {
            if (!Object.prototype.hasOwnProperty.call(fresh, id)) delete target[id];
          }
          for (const [id, model] of Object.entries(fresh)) defineOwn(target, id, model);
        } catch (err) {
          log(`models refresh failed: ${err?.message ?? err}`);
        }
        return target;
      },
    },

    /** Exposed for tests and host lifecycle integration. */
    catalog,
    updates,
    dispose() {
      if (disposePromise) return disposePromise;
      disposed = true;
      disposePromise = (async () => {
        // Drop the catalog refresher's pending timer (it is fire-and-forget, but
        // a disposed plugin must leave no scheduled fetch behind).
        catalog.close();
        // Same for the update-notes checker: drop its timer and abort any
        // in-flight release check.
        updates.close();
        // Stop new leases (disposed is already true) and actively abort
        // in-flight sessions before waiting for the bounded drain.
        for (const record of [...liveRecords]) {
          record.retired = true;
          if (record.activeRequests > 0) {
            try {
              if (typeof record.engine?.abortActive === "function") record.engine.abortActive();
              else if (typeof record.engine?.abort === "function") record.engine.abort();
            } catch (err) {
              log(`engine abort failed: ${err?.message ?? err}`);
            }
          } else {
            closeRecord(record);
          }
        }
        const parsedDrainMs = Number(input?.disposeDrainMs);
        const drainMs = Number.isFinite(parsedDrainMs) && parsedDrainMs >= 0 ? parsedDrainMs : 1_000;
        const hasActive = () => {
          for (const record of liveRecords) if (record.activeRequests > 0) return true;
          return false;
        };
        if (hasActive() && drainMs > 0) {
          await new Promise((resolve) => {
            let done = false;
            let timer = null;
            const finish = () => {
              if (done) return;
              done = true;
              drainWaiters.delete(check);
              if (timer) clearTimeout(timer);
              resolve();
            };
            const check = () => {
              if (!hasActive()) finish();
            };
            drainWaiters.add(check);
            timer = setTimeout(finish, drainMs);
            check();
          });
        }
        // Close every engine we ever constructed, including retired records
        // still draining after being replaced in the cache (they are no longer
        // in `engines` once a new generation overwrote the id) and any record
        // whose bounded drain expired. Close is guarded per record so one
        // failure never strands the others, and closeRecord marks the record
        // closed so a later lease release is a no-op and dispose() is safe to
        // call again or concurrently.
        if (hasActive()) {
          let forced = 0;
          for (const record of liveRecords) if (record.activeRequests > 0) forced += 1;
          log(`dispose: 排空等待 ${drainMs}ms 超时，强制关闭 ${forced} 个引擎`);
        }
        for (const record of [...liveRecords]) {
          record.retired = true;
          closeRecord(record);
        }
        engines.clear();
        liveRecords.clear();
      })();
      return disposePromise;
    },
  };
};

export default SwarmPlugin;

export const _internal = { AUTO_MODEL, SENTINEL_BASE_URL, PROVIDER_ID };
