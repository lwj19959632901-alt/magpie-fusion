// gateway/plugin/index.mjs — the Magpie plugin surface for the Fusion engine.
//
// Apache-2.0. Original to this repository.
//
// Shape follows the Magpie plugin contract (see magpie-dumate and the
// magpie-community auth providers): config() registers one provider, auth
// declares a keyless api method and a loader whose custom fetch() becomes the
// provider transport. Requests arrive as Anthropic Messages (npm:
// "@ai-sdk/anthropic"), are executed in-process by the existing Fusion engine
// (gateway/plugin/engine.mjs), and the response is produced by this plugin:
// the provider's `api` is an unreachable sentinel and nothing ever connects to
// it.
//
// Options (magpie plugin settings, second factory argument or magpie.option):
//   leadModel    fully-qualified Magpie model id, e.g. "dumate/kimi-k31"
//   workerModel  same; defaults to leadModel
//   pairs        legacy panel table. A non-empty array shadows legacy
//                pairs.json, but schema-v2 `hot:true` outranks it (see pairs.mjs).
//   servicePort  loopback control-service port (default 39427; 0 in tests).
// lead/worker must belong to a Magpie provider; "weave/..." (and legacy
// "fusion/...") is refused (self-loop). The panel (panel.js) saves the pair table and clears the
// legacy leadModel/workerModel options.
//
// Three fixed modes (0.22.0): Weave serves exactly the three call ids
// weave/fusion, weave/swarm, weave/advisor — one Lead+Worker combo per mode,
// configured in ~/.magpie-fusion/pairs.json (override: FUSION_PAIRS_FILE) and
// lazily migrated from legacy files by pairs.mjs. Only a mode that is both
// configured and enabled is registered with Magpie: while the pairs state is
// healthy the registered model map is EXACTLY the enabled modes (ghost ids
// from earlier edits are dropped), and a request for an unconfigured, disabled
// or unknown id gets an explicit 400 (code weave_mode_not_configured,
// x-should-retry: false) — never a silent fallback to another combo. Degraded
// states (hot-file error, unreadable file) keep the historical additive
// behavior instead. Legacy leadModel/workerModel options still synthesize the
// fusion combo when nothing usable exists (pairs.mjs). See pairs.mjs /
// pairs-cli.mjs.
//
// The provider panel's model list lives in .generated/models.js (servable like
// a sibling of panel.html, but under a dot-prefixed directory the host's
// pathsStamp walk skips — yetone/magpie#7198), refreshed off the request path
// by models.mjs.
//
// Lead failover (2026-11-18; explicit-only 0.22.0): a pair may set
// leadFallbacks (ordered fallback lead ids; absent = the pair's own lead
// only, no cross-mode derivation) and leadTimeoutMs
// (the per-lead-call fuse, default 180 s). A pair may also set maxLeadSteps
// (2026-11-19): the per-segment Lead loop budget handed to the coordinator as
// config.maxLeadSteps (default 8; a lead that burns it mid-segment pauses the
// turn with task/paused(lead_step_limit) — the E17 deadlock made it a pair
// field). A pair may also set leadTools (E17 §j): the Lead-side client tool
// ceiling handed to the coordinator as config.leadTools (null = the whole
// non-write client face; writes and fusion-internal names stay excluded
// either way). A pair may also set workerTools (E17 §k): the same kind of
// ceiling for the Worker face, handed over as config.workerTools (null = the
// whole client face minus fusion-internal names; the Worker keeps its writes).
// The per-pair engine cache keys on the RESOLVED route list + timeout + step
// budget + leadTools + workerTools + the image-forwarding flag + the two cost
// guardrails (leadCooldownMs, leadContextBudgetBytes), so edits that change
// another pair's lead rebuild this pair's engine on the next request.
// driveLead (coordinator.mjs) walks the list on switchable upstream errors;
// llm_aborted never switches.
// A pair may also set contextLimit/outputLimit: the `limit` Magpie advertises
// for its model id, resolved explicit value -> the Lead's catalog window ->
// the historical 200000/8192 defaults (see pairs.mjs resolveContextLimit).
//
// Cost guardrails (2026-11-26): a pair may set leadCooldownMs (default 60000,
// 0 = off, clamp [0, 600000]) — a lead route that just failed switchably is
// skipped for that window, so a fresh turn no longer re-pays the primary that
// was just rate-limited (it is pair state, so it enters the engine cache key).
// Independently of any pair field, the coordinator counts successful response
// turns per task and records one warn-only task_long_running receipt per
// crossed threshold (80/160/320); responses and task state are never changed.
// A pair may also set leadContextBudgetBytes (Stage 3, default 1000000, 0 =
// off, clamp [0, 20000000]): a COST cap on the serialized Lead request, not a
// model window — over budget the coordinator elides the oldest tool_result
// contents (Worker reports, errors and the newest 12 are never touched).
//
// Vision passthrough ("retina", 2026-11-25): when a pair's Lead is text-only
// and its Worker takes images, image blocks are forwarded from the Lead path to
// the Worker (coordinator.mjs strips + parks them, the Worker's first message
// carries them). The flag comes from the catalog snapshot's modality fields
// (models.mjs) and is OFF without one. See pairs.mjs resolveImageForward.

import fs from "node:fs";

import { adaptResponse, detectDialect, normalizeRequest, openAiErrorBody } from "../client-codec.mjs";
import { responsesErrorBody } from "../responses-codec.mjs";
import { createControlService, defaultControlFile, probeFusionService, readControlMetadata, writeControlMetadata } from "./control-service.mjs";
import { createFusionEngine, resolveClientLabel } from "./engine.mjs";
import { createModelsCatalogRefresher, defaultModelsFile, deleteLegacyGeneratedFiles, readModelsSnapshotFile } from "./models.mjs";
import {
  DEFAULT_CONTEXT_LIMIT,
  DEFAULT_OUTPUT_LIMIT,
  MODE_ERROR_CODE,
  engineCacheKey,
  loadPairs,
  normalizePairId,
  publicPairsError,
  readPairsRevision,
  resolveContextLimit,
  resolveImageForward,
  resolveInputModalities,
  resolveLeadCooldownMs,
  resolveLeadContextBudgetBytes,
  resolveLeadRoutes,
  resolveLeadTimeoutMs,
  resolveLeadTools,
  resolveMaxContext,
  resolveMaxLeadSteps,
  resolveModePair,
  resolveOutputLimit,
  resolvePairWorkerTools,
  resolvePairsFile,
  resolveVerifierModel,
  resolveWorkflow,
  resolveWorkflowOptions,
  servedPairs,
  writePairsJs,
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
  return "https://github.com/lwj19959632901-alt/magpie-fusion";
}

export const PROVIDER_ID = "weave";
export const PROVIDER_NAME = "Weave";
export const PROVIDER_WEBSITE = providerWebsite();
/** Mirrors root package.json magpie.maxConcurrency; the load percentage is relative to it. */
export const PROVIDER_MAX_CONCURRENCY = (() => {
  const value = Number(ROOT_MANIFEST?.magpie?.maxConcurrency);
  return Number.isInteger(value) && value > 0 ? value : 2;
})();
/** Never connected to: loader.fetch produces every response in-process. */
export const SENTINEL_BASE_URL = "http://127.0.0.1:1/weave";
/**
 * Minimum gap between unknown-model forced pairs reloads (ms). A real file
 * change is still picked up immediately by the stat-gated revision check in
 * refreshPairsState(); only the options-only forced reload is rate-limited.
 */
export const UNKNOWN_REFRESH_MIN_INTERVAL_MS = 500;

export const AUTO_MODEL = Object.freeze({
  name: "Fusion (Lead+Worker)",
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

function jsonError(status, message, { code, headers } = {}) {
  return Response.json(
    { type: "error", error: { type: status === 400 ? "invalid_request_error" : "api_error", message, ...(code ? { code } : {}) } },
    { status, headers },
  );
}

/**
 * jsonError in the caller's dialect (P1-7): OpenAI Chat and Responses get
 * their own error shapes. `code` (e.g. weave_mode_not_configured) is carried
 * in the OpenAI and Responses bodies; the Anthropic body stays type + message.
 * `headers` rides on the Response (the 400 mode refusal sends
 * x-should-retry: false so Magpie passes it to the client with no failover
 * and no bench — a 404 or a "model not found" wording would bench the whole
 * weave account, yetone/magpie@5674a65 internal/gateway/fallback.go:2826).
 */
function dialectError(status, message, dialect, { code, headers } = {}) {
  const body = { type: "error", error: { type: status === 400 ? "invalid_request_error" : "api_error", message, ...(code ? { code } : {}) } };
  if (dialect === "openai") {
    return Response.json(openAiErrorBody(body), { status, headers });
  }
  if (dialect === "responses") {
    return Response.json(responsesErrorBody(body), { status, headers });
  }
  return jsonError(status, message, { code, headers });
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

/** Keep local paths out of operator-facing error log lines. */
function sanitizeLogText(value) {
  return String(value ?? "")
    .replace(/(?:[A-Za-z]:)?[\\/][^\s'"]+/g, "<path>")
    .slice(0, 200);
}

/**
 * Magpie plugin factory.
 *
 * `input` is the host context ({ magpie, directory, ... }); `options` is the
 * plugin's configured option object. Read at first request so a settings edit
 * is picked up without re-importing the module.
 */
export const FusionPlugin = async (input = {}, options = {}) => {
  const magpie = input?.magpie ?? input ?? {};
  const log = typeof magpie?.log === "function" ? (message) => magpie.log(`[weave] ${message}`) : (message) => console.log(`[weave-plugin] ${message}`);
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
  // the legacy models.js/pairs.js at the plugin root. Only when NEITHER file
  // is overridden (an override means a test or a custom setup owns the paths,
  // and the default directory is not ours to touch). The deletion is a
  // one-time stamp change and trips one host restart — expected, see
  // models.mjs deleteLegacyGeneratedFiles.
  if (!input?.modelsCatalogFile && !input?.pairsFeedFile) {
    deleteLegacyGeneratedFiles({ log });
  }

  const readOption = (name) => {
    const direct = options?.[name];
    if (typeof direct === "number" && Number.isFinite(direct)) return String(direct);
    if (typeof direct === "string" && direct.trim()) return direct.trim();
    const viaMagpie = magpie?.option?.(PROVIDER_ID, name);
    if (typeof viaMagpie === "string" && viaMagpie.trim()) return viaMagpie.trim();
    if (typeof viaMagpie === "number") return String(viaMagpie);
    return "";
  };

  /**
   * One plugin option as an ARRAY: the direct options value first, then
   * magpie.option() (the user's saved value, else the declared package.json
   * default). null when neither side holds an array — loadPairs then treats
   * the option as absent and serves the pairs.json path. An empty array is a
   * real value (「回到 pairs.json」), not "absent".
   */
  const readOptionArray = (name) => {
    const direct = options?.[name];
    if (Array.isArray(direct)) return direct;
    const viaMagpie = magpie?.option?.(PROVIDER_ID, name);
    if (Array.isArray(viaMagpie)) return viaMagpie;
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

  // One fixed file for the service, CLI and content-hash stamp. Tests and
  // probes redirect it; production resolves FUSION_PAIRS_FILE or the default.
  const pairsFile = input?.pairsFile || resolvePairsFile({});
  const controlFile = input?.controlFile || defaultControlFile();
  const controlRequested = input?.controlService === true ||
    (input?.controlService !== false && (Boolean(input?.controlFile) || typeof magpie.option === "function"));
  const controlMetadata = controlRequested ? readControlMetadata(controlFile) : {};
  const rawServicePort = readOption("servicePort");
  const parsedServicePort = rawServicePort === "" ? 39427 : Number(rawServicePort);
  const servicePortValid =
    Number.isInteger(parsedServicePort) && parsedServicePort >= 0 && parsedServicePort <= 65_535;
  const configuredServicePort = parsedServicePort;
  let persistedHot = controlMetadata.hot === true;
  let controlService = null;
  let controlRetryTimer = null;
  let controlDisposed = false;
  let controlAttemptRunning = false;
  let standbyLogged = false;
  let temporaryHostLogged = false;
  let exitHandler = null;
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
  const safeMetadataWrite = (metadata) => {
    try {
      writeControlMetadata(controlFile, metadata);
      return true;
    } catch (err) {
      const code = typeof err?.code === "string" && err.code ? ` (${err.code})` : "";
      log(`control metadata write failed${code}`);
      return false;
    }
  };
  const publishControl = (ready, port = null, bootstrapPath = "") => {
    if (!controlRequested || !controlService) return false;
    return safeMetadataWrite({ ready: Boolean(ready), hot: persistedHot, port, bootstrapPath });
  };
  const publishDisabledControl = () => {
    if (!controlRequested) return false;
    return safeMetadataWrite({ ready: false, hot: persistedHot, port: null, bootstrapPath: "" });
  };
  const isConservativeDisabledMetadata = (metadata, hot) => {
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false;
    return (
      Object.keys(metadata).length === 4 &&
      metadata.ready === false &&
      metadata.hot === hot &&
      metadata.port === null &&
      metadata.bootstrapPath === ""
    );
  };

  // Preset pairs are read at startup, on model refresh and whenever the file's
  // content hash changes. A hot document outranks options; a broken hot document
  // stays an explicit error instead of reviving stale options.
  let pairsState = null;
  let pairsStamp = null;
  let optionsSignature = null;
  let lastUnknownRefreshAt = -Infinity;
  const readOptionsSignature = () =>
    stableJson({
      leadModel: readOption("leadModel"),
      workerModel: readOption("workerModel"),
      pairs: readOptionArray("pairs"),
    });
  const loadPairState = () => {
    const loaded = loadPairs({
      file: pairsFile,
      leadModel: readOption("leadModel"),
      workerModel: readOption("workerModel"),
      pairs: readOptionArray("pairs"),
      hot: persistedHot,
      log,
    });
    if (loaded.hot) persistedHot = true;
    return loaded;
  };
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
   * The pair's image-forwarding flag, resolved from a catalog snapshot (absent
   * or old-format snapshot => false). The route cache below computes it once
   * per pair state/catalog snapshot and hands the SAME value to ensureEngine
   * and retireReplacedEngines, so the engine cache key's trailing flag can
   * never disagree between the two call sites.
   */
  const imageForwardForPair = (pair, catalog) => {
    try {
      return resolveImageForward(pair, { catalog });
    } catch {
      return false;
    }
  };

  /**
   * Route cache for the current pairsState: pair id -> { routes, imageForward }.
   * resolveLeadRoutes() emits derivation notices; resolving it per request (and
   * again in retireReplacedEngines) replayed those notices and rebuilt lists
   * needlessly. The cache is recomputed only when the resolved state signature
   * (options + revision + source/error) changes; when only the catalog snapshot
   * changed, just imageForward is refreshed so a modality flip still rebuilds
   * the engine (see lead-failover.test.mjs (h)).
   */
  let routeCache = new Map();
  let routeCacheStateSignature = null;
  let routeCacheCatalog;
  const currentRouteStateSignature = () =>
    `${optionsSignature ?? ""}\n${pairsState?.revision ?? ""}\n${pairsState?.source ?? ""}\n${pairsState?.error ?? ""}`;
  const buildRouteCache = () => {
    // Only ENABLED pairs serve (0.22.0): a disabled mode's engine must retire
    // at the same refresh as removing it would.
    const pairs = servedPairs(pairsState?.pairs);
    const catalog = readCatalogSnapshot();
    const signature = currentRouteStateSignature();
    if (routeCacheStateSignature === signature) {
      if (routeCacheCatalog !== catalog) {
        for (const pair of pairs) {
          const entry = routeCache.get(pair.id);
          if (entry) entry.imageForward = imageForwardForPair(pair, catalog);
        }
        routeCacheCatalog = catalog;
      }
      return;
    }
    const next = new Map();
    for (const pair of pairs) {
      let routes = [];
      try {
        routes = resolveLeadRoutes(pair, { log });
      } catch (err) {
        log(`lead routes failed: ${err?.message ?? err}`);
      }
      next.set(pair.id, { routes, imageForward: imageForwardForPair(pair, catalog) });
    }
    routeCache = next;
    routeCacheStateSignature = signature;
    routeCacheCatalog = catalog;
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
    const entry = { routes, imageForward: imageForwardForPair(pair, readCatalogSnapshot()) };
    routeCache.set(id, entry);
    return entry;
  };

  /**
   * The panel's pair-list feed (.generated/pairs.js — servable like a sibling
   * of panel.html, but under a dot-prefixed directory the host's pathsStamp
   * walk skips, like models.js). Mirrors the RESOLVED list after every
   * pairsState refresh in config()/provider.models(): a local atomic write,
   * and never a fetch — the provider.models() dead-lock red line in models.mjs
   * is about waiting on the gateway, which a local file write never does. Failures
   * are swallowed inside writePairsJs. input.pairsFeedFile redirects the
   * destination (tests); input.pairsFeed:false disables the writes entirely.
   */
  const writePairsFeed = () => {
    if (input?.pairsFeed === false) return;
    writePairsJs(pairsState?.pairs ?? [], input?.pairsFeedFile, { log });
  };
  const refreshPairsState = (force = false, { checkOptions = true } = {}) => {
    let revision = null;
    try {
      revision = readPairsRevision(pairsFile);
    } catch (err) {
      log(`pairs stamp read failed: ${err?.message ?? err}`);
    }
    const nextOptionsSignature = readOptionsSignature();
    const optionsChanged = checkOptions && nextOptionsSignature !== optionsSignature;
    if (pairsState === null || force || revision !== pairsStamp || optionsChanged) {
      const wasHot = persistedHot;
      optionsSignature = nextOptionsSignature;
      pairsState = loadPairState();
      pairsStamp = pairsState.revision ?? revision;
      buildRouteCache();
      retireReplacedEngines();
      writePairsFeed();
      if (persistedHot !== wasHot) publishControl(Boolean(controlService), controlService?.port ?? null, "/ui/bootstrap");
    } else {
      buildRouteCache();
    }
    return pairsState;
  };
  /** The path-free degraded reason: a hot-file error, or an unreadable legacy file. */
  const pairsUnavailableReason = (state) => {
    if (!state || typeof state !== "object") return "";
    if (state.error) return publicPairsError(state.error);
    if (state.readError) return "pairs 文件读取失败";
    return "";
  };
  const pairForRequest = (model) => {
    const wanted = normalizePairId(model);
    // "known" means an ENABLED id (0.22.0): options-only changes are picked up
    // on the next request for one. Unknown/disabled ids keep the forced reload
    // + rate-limit behavior below, so repeated bad ids cannot amplify IO.
    const known = pairsState !== null && servedPairs(pairsState.pairs).some((pair) => pair?.id === wanted);
    refreshPairsState(false, { checkOptions: known });
    const first = resolveModePair(readPairs().pairs, wanted, { unavailable: pairsUnavailableReason(pairsState) });
    if (first.pair) return first.pair;
    // Unknown (or renamed) id: options may have changed without a file edit.
    // The forced reload is a full read + hash; rate-limit it so repeated bad
    // ids cannot amplify IO. A real file change has already been picked up by
    // refreshPairsState() above, independent of this window.
    const stamp = now();
    if (stamp < lastUnknownRefreshAt || stamp - lastUnknownRefreshAt >= UNKNOWN_REFRESH_MIN_INTERVAL_MS) {
      lastUnknownRefreshAt = stamp;
      refreshPairsState(true);
    }
    const second = resolveModePair(pairsState.pairs, wanted, { unavailable: pairsUnavailableReason(pairsState) });
    if (second.pair) return second.pair;
    // 0.22.0: an unconfigured, disabled or unknown mode is an explicit
    // refusal, never a fallback to another combo. providerFetch maps it to
    // the 400 weave_mode_not_configured contract.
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
    record.retired = true;
    if (record.activeRequests === 0) {
      closeRecord(record);
      if (engines.get(id) === record) engines.delete(id);
    }
  };
  const retireReplacedEngines = () => {
    // Only ENABLED pairs keep their engines (0.22.0): disabling a mode
    // retires its engine at the same refresh as removing it would.
    const pairs = servedPairs(pairsState?.pairs);
    for (const [id, record] of engines) {
      const pair = pairs.find((entry) => entry.id === id);
      if (!pair) {
        retireRecord(id, record);
        continue;
      }
      try {
        const info = routeInfoFor(pair);
        const key = engineCacheKey(pair, { routes: info.routes, imageForward: info.imageForward });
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
    // 0.15 workflow switching: every pair row picks one of fusion/swarm/
    // advisor plus its normalized options. workflowOptions (and the Swarm
    // verifier model) enter engineCacheKey through pairs.mjs, so changing a
    // row's workflow or options retires the cached engine after in-flight
    // requests drain.
    const workflow = resolveWorkflow(pair);
    const workflowOptions = resolveWorkflowOptions(pair);
    const verifierModel = workflow === "swarm" ? resolveVerifierModel(pair) : "";
    const configuredMaxVerifierSteps = workflowOptions.maxVerifierSteps;
    // The cache signature is the RESOLVED effective lead route list (the
    // pair's own lead plus its explicit fallbacks — 0.22.0 removed the
    // cross-mode derivation) plus leadTimeoutMs, maxLeadSteps and the worker.
    // Reuse the route list cached for this pairsState: resolving it here
    // would rebuild the list on every request.
    const routeInfo = routeInfoFor(pair);
    const leadModels = routeInfo.routes;
    const leadTimeoutMs = resolveLeadTimeoutMs(pair);
    const maxLeadSteps = resolveMaxLeadSteps(pair);
    // The pair's lead route cooldown (2026-11-26): 0 = off, default 60000. It
    // reaches the coordinator ONLY through config and enters the cache key, so
    // a live pair edit rebuilds the engine.
    const leadCooldownMs = resolveLeadCooldownMs(pair);
    // Lead context aging (2026-11-26, Stage 3): 0 = off, default 1000000. Same
    // cache rule — a budget edit rebuilds the engine. The key carries the
    // RESOLVED value (so unset and explicit 1 MB are one engine); the config
    // key is passed only when the pair configures it, leaving an unset pair's
    // config object byte-identical to the pre-aging shape (the coordinator's
    // own clamp default applies otherwise).
    const leadContextBudgetBytes = resolveLeadContextBudgetBytes(pair);
    const configuredContextBudget = pair?.leadContextBudgetBytes !== undefined;
    // The pair's Lead tool ceiling (E17 §j): null = no ceiling. It enters the
    // cache key through engineCacheKey, so a ceiling change rebuilds the engine.
    const leadTools = resolveLeadTools(pair);
    // The pair's Worker tool ceiling (E17 §k): null = no ceiling. Same cache
    // rule — a ceiling change rebuilds the engine.
    const workerTools = resolvePairWorkerTools(pair);
    // Image forwarding ("retina"): the pair's Lead is text-only and its Worker
    // takes images, so the coordinator strips image blocks off the Lead path
    // and hands them to the Worker. Taken from the same route cache entry
    // retireReplacedEngines uses, so both cache-key call sites agree.
    const imageForward = routeInfo.imageForward;
    const key = engineCacheKey(pair, { routes: leadModels, imageForward });
    let record = engines.get(id);
    if (record && (record.retired || record.key !== key)) {
      retireRecord(id, record);
      record = null;
    }
    if (!record) {
      const engine = (input?.createEngine ?? createFusionEngine)({
        leadModels,
        workerModel,
        leadTimeoutMs,
        workflow,
        workflowOptions,
        verifierModel,
        // The step budget reaches the coordinator ONLY through options.config
        // (engine.mjs forwards config verbatim and reads nothing else — a flat
        // maxLeadSteps key would have no consumer anywhere in this repo).
        // Default 8 pairs with coordinator.mjs's own clampLeadSteps default
        // (see pairs.mjs DEFAULT_MAX_LEAD_STEPS for the cross-layer note).
        // leadTools/workerTools (null = no ceiling) narrow the two client
        // faces; the coordinator appends the five fusion tools outside both.
        // leadCooldownMs (0 = off, default 60000) benches a lead route that
        // just failed switchably, so a fresh turn does not re-pay it.
        // leadContextBudgetBytes (0 = off, default 1000000) caps the serialized
        // Lead request; only a configured value is forwarded (see above).
        // maxVerifierSteps is forwarded only when the pair's fusion
        // workflowOptions configured it, keeping the default config shape
        // byte-identical to 0.13.
        config: {
          maxLeadSteps,
          leadTools,
          workerTools,
          imageForward,
          leadCooldownMs,
          ...(configuredContextBudget ? { leadContextBudgetBytes } : {}),
          ...(workflow === "fusion" && configuredMaxVerifierSteps !== undefined
            ? { maxVerifierSteps: configuredMaxVerifierSteps }
            : {}),
        },
        // input.engineOptions: extra createFusionEngine options (tests only);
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
      const err = new Error("Weave 插件正在关闭，已拒绝新请求");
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
    if (disposed) return dialectError(503, "Weave 插件正在关闭，已拒绝新请求", dialectForErrors);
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
      return dialectError(400, `Weave 插件无法读取请求体：${err?.message ?? err}`, dialectForErrors);
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return dialectError(400, `Weave 插件只接受 JSON 请求体：${err?.message ?? err}`, dialectForErrors);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return dialectError(400, "Weave 插件只接受 JSON 对象请求体", dialectForErrors);
    }
    // The codec decides how this client speaks: anthropic (default,
    // byte-identical), openai (Chat Completions) or responses (OpenAI
    // Responses API), both normalized into the internal shape.
    const dialect = detectDialect({ headers, body: parsed, path: requestUrl });
    const body =
      dialect === "openai"
        ? normalizeRequest(parsed)
        : dialect === "responses"
          ? normalizeRequest(parsed, { dialect })
          : parsed;
    let lease;
    let pair;
    try {
      // Exact mode id ("weave/" stripped; legacy "fusion/" and the pre-0.22.0
      // "auto" accepted too). An unconfigured, disabled or unknown id throws
      // the weave_mode_not_configured refusal — never a fallback.
      pair = pairForRequest(parsed.model);
      lease = acquireEngine(pair);
    } catch (err) {
      if (err?.code === "plugin_disposed") return dialectError(503, "Weave 插件正在关闭，已拒绝新请求", dialect);
      if (err?.code === MODE_ERROR_CODE) {
        // Plain 400, code in the OpenAI/Responses bodies, x-should-retry:
        // false, no Retry-After: Magpie passes it to the client untouched (no
        // failover, no bench — retryable() at yetone/magpie@5674a65
        // internal/gateway/fallback.go:2826 treats 404 as retryable and would
        // bench the whole weave account).
        return dialectError(400, String(err?.message ?? err), dialect, { code: MODE_ERROR_CODE, headers: { "x-should-retry": "false" } });
      }
      return dialectError(400, String(err?.message ?? err), dialect);
    }
    if (disposed) {
      lease.release();
      return dialectError(503, "Weave 插件正在关闭，已拒绝新请求", dialect);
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
      return dialectError(500, "Weave 插件内部错误", dialect);
    }
  };

  /**
   * Pair list -> Magpie model map, shared by config() (registration at host
   * start) and provider.models() (the 「重新获取模型」 refresh) so the two can
   * never drift. fromEntries keeps ids like "__proto__" as own keys instead of
   * hitting the prototype setter. Only actual pairs are registered; ids keep
   * their historical naming when no pair name exists.
   *
   * Every pair advertises ITS OWN context/output limits, resolved in three
   * steps: the pair's explicit contextLimit/outputLimit, then the catalog
   * window of the pair's PRIMARY Lead from the snapshot (leadFallbacks are not
   * reflected), then the historical 200000/8192 defaults. The client sizes its
   * budget and compaction from the declared context, so one hardcoded 200k for
   * a pair whose Lead takes ~1M would compact far too early.
   *
   * modalities.input is likewise derived per pair from the data path
   * (pairs.mjs resolveInputModalities): the Lead's input modalities, plus
   * image when the pair forwards images to its Worker. Without a catalog (or
   * with an old-format snapshot) every pair declares ["text"] — as before.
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
      return model;
    };
    return Object.fromEntries(pairs.map((pair) => [pair.id, modelFor(pair)]));
  };

  /** Own-property assignment: an id of "__proto__" must not hit the setter. */
  const defineOwn = (target, id, value) => {
    Object.defineProperty(target, id, { value, enumerable: true, writable: true, configurable: true });
  };

  // Load once before publishing control metadata: hot mode must survive a
  // failed bind, and the service needs the authoritative startup snapshot.
  optionsSignature = readOptionsSignature();
  pairsState = loadPairState();
  pairsStamp = pairsState.revision;
  buildRouteCache();
  if (controlRequested) {
    if (!servicePortValid) {
      const shown = JSON.stringify(String(rawServicePort ?? "").slice(0, 64));
      log(`control service disabled: invalid servicePort ${shown} (expected an integer in 0..65535)`);
      publishDisabledControl();
    } else {
      const retryMs = Math.max(25, Number(input?.controlServiceRetryMs) || 2_000);
      let controlRetryDelayMs = retryMs;
      const resetControlRetry = () => {
        controlRetryDelayMs = retryMs;
      };
      const stopControlRetry = () => {
        if (controlRetryTimer) clearTimeout(controlRetryTimer);
        controlRetryTimer = null;
      };
      const scheduleControlRetry = () => {
        if (controlDisposed || controlService || controlRetryTimer) return;
        const delay = controlRetryDelayMs;
        controlRetryDelayMs = Math.min(30_000, controlRetryDelayMs * 2);
        controlRetryTimer = setTimeout(() => {
          controlRetryTimer = null;
          void attemptControlService();
        }, delay);
        controlRetryTimer.unref();
      };
      const retryableBindLogged = new Set();
      const retryableBindCodes = new Set(["EACCES", "EPERM", "EADDRNOTAVAIL"]);
      const attemptControlService = async () => {
        if (controlDisposed || controlService || controlAttemptRunning) return;
        controlAttemptRunning = true;
        try {
          // A command that serves no pages (magpie plugin add/update …, host.go
          // hostOptions) gets a fresh free servicePort, while the persistent
          // host publishes its own port in the shared metadata. When a healthy
          // Fusion on another port owns the metadata, this is a temporary host:
          // stay quiet and keep retrying, so a temporary host that wrote the
          // metadata first (fresh install race) heals once it exits.
          const metadata = readControlMetadata(controlFile);
          if (metadata.ready === true && Number.isInteger(metadata.port) && metadata.port > 0 && metadata.port !== configuredServicePort) {
            const healthy = await probeFusionService(metadata.port);
            if (controlDisposed) return;
            if (healthy) {
              resetControlRetry();
              if (!temporaryHostLogged) {
                log(`control service paused: healthy Weave on port ${metadata.port} owns the metadata (this host's port ${configuredServicePort})`);
                temporaryHostLogged = true;
              }
              scheduleControlRetry();
              return;
            }
          }
          let service;
          try {
            service = await createControlService({
              pairsFile,
              servicePort: configuredServicePort,
              persistedHot,
              initialState: pairsState,
              onApplied() {
                if (disposed) return;
                refreshPairsState(true);
                persistedHot = true;
                publishControl(true, controlService?.port ?? null, "/ui/bootstrap");
                touchCatalog();
              },
              log,
            });
          } catch (err) {
            if (controlDisposed) return;
            if (err?.code === "EADDRINUSE") {
              // A long deadline keeps a slow healthy owner (e.g. 700 ms ping)
              // from being misjudged as unhealthy and its metadata overwritten.
              const healthy = await probeFusionService(configuredServicePort, { timeoutMs: 1500 });
              if (controlDisposed) return;
              if (healthy) {
                resetControlRetry();
                if (!standbyLogged) {
                  log(`port 127.0.0.1:${configuredServicePort} is occupied by healthy Weave; read-only standby retry enabled`);
                  standbyLogged = true;
                }
              } else {
                if (!standbyLogged) {
                  log(`port 127.0.0.1:${configuredServicePort} is occupied (ping unavailable); read-only standby retry enabled`);
                  standbyLogged = true;
                }
                // The port is occupied by a non-Fusion process: write the
                // conservative disabled metadata so launchers do not treat the
                // control plane as online, unless that shape is already there.
                const current = readControlMetadata(controlFile);
                if (!isConservativeDisabledMetadata(current, persistedHot)) {
                  publishDisabledControl();
                }
              }
              // EADDRINUSE never proves the existing owner is gone. Only a
              // future successful bind may publish the online metadata.
              scheduleControlRetry();
              return;
            }
            if (retryableBindCodes.has(err?.code)) {
              if (!retryableBindLogged.has(err.code)) {
                retryableBindLogged.add(err.code);
                log(`control service bind failed (${err.code}); retrying with backoff`);
              }
              scheduleControlRetry();
              return;
            }
            publishDisabledControl();
            const code = typeof err?.code === "string" && err.code ? ` (${err.code})` : "";
            log(`control service disabled${code}: ${sanitizeLogText(err?.message ?? err ?? "unknown error")}`);
            return;
          }
          if (controlDisposed) {
            await service.close();
            return;
          }
          controlService = service;
          resetControlRetry();
          stopControlRetry();
          publishControl(true, service.port, "/ui/bootstrap");
          exitHandler = () => {
            if (controlService === service) publishControl(false);
          };
          process.once("exit", exitHandler);
        } finally {
          controlAttemptRunning = false;
        }
      };
      await attemptControlService();
    }
  }

  return {
    config: async (config = {}) => {
      config.provider ??= {};
      const was = config.provider[PROVIDER_ID] ?? {};
      // Re-read here so a pairs.json edit appears on the next model refresh.
      refreshPairsState(true);
      // The Lead windows live in the locally written catalog snapshot; reading
      // it is a sync file read, never a gateway fetch (deadlock red line).
      const catalog = readCatalogSnapshot();
      if (catalog === null) log("models catalog snapshot unavailable; pair limits fall back to defaults");
      const models = modelsFromPairs(servedPairs(pairsState.pairs), catalog);
      config.provider[PROVIDER_ID] = {
        name: PROVIDER_NAME,
        npm: "@ai-sdk/anthropic",
        api: SENTINEL_BASE_URL,
        website: PROVIDER_WEBSITE,
        ...was,
        // 0.22.0 registry rule: while the pairs state is healthy the
        // registered map is EXACTLY the enabled modes — ghost/legacy ids from
        // earlier edits (including Magpie's carried-over was.models) are
        // dropped. Degraded states keep the historical additive merge (P1-1:
        // fresh entries last, so a stale registered limit never shadows a
        // fresh catalog-derived one).
        models: pairsUnavailableReason(pairsState)
          ? {
              ...(was.models ?? {}),
              ...models,
            }
          : models,
      };
      // The panel's pair-list feed mirrors the just-resolved list (local disk
      // only; failures are swallowed inside writePairsJs).
      writePairsFeed();
      // The panel's model list is refreshed off the request path.
      touchCatalog();
    },

    auth: {
      provider: PROVIDER_ID,
      single: true,
      methods: [
        {
          type: "api",
          keyless: true,
          label: "本机 Weave（无需密钥）",
          labels: {
            zh: "本机 Weave（无需密钥）",
            "zh-TW": "本機 Weave（無需金鑰）",
            en: "Local Weave (no API key)",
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
       * Magpie's provider page calls this for 「重新获取模型」. config() only
       * runs at host start, so re-read the pairs file here and refresh the
       * registered map IN PLACE (Magpie keeps the same object). 0.22.0
       * registry rule: while the pairs state is healthy, ids not in the fresh
       * enabled set are deleted and the fresh ones defined — the map becomes
       * exactly the enabled modes. A degraded state keeps the historical
       * additive behavior: hot-error leaves the list untouched, readError
       * merges only. A failure never breaks model listing.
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
          if (!pairsUnavailableReason(pairsState)) {
            for (const id of Object.keys(target)) {
              if (!Object.prototype.hasOwnProperty.call(fresh, id)) delete target[id];
            }
          }
          if (!pairsState.error) {
            // readError still merges the (options- or legacy-derived) fresh
            // set; a hot error leaves the registered list untouched.
            for (const [id, model] of Object.entries(fresh)) defineOwn(target, id, model);
          }
        } catch (err) {
          log(`models refresh failed: ${err?.message ?? err}`);
        }
        return target;
      },
    },

    /** Exposed for tests and host lifecycle integration. */
    catalog,
    get controlService() {
      return controlService;
    },
    dispose() {
      if (disposePromise) return disposePromise;
      disposed = true;
      disposePromise = (async () => {
        controlDisposed = true;
        if (controlRetryTimer) clearTimeout(controlRetryTimer);
        controlRetryTimer = null;
        if (exitHandler) {
          process.removeListener("exit", exitHandler);
          exitHandler = null;
        }
        // Drop the catalog refresher's pending timer (it is fire-and-forget, but
        // a disposed plugin must leave no scheduled fetch behind).
        catalog.close();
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
        for (const record of [...liveRecords]) {
          record.retired = true;
          closeRecord(record);
        }
        engines.clear();
        liveRecords.clear();
        const service = controlService;
        if (service) {
          try {
            publishControl(false);
          } finally {
            try {
              await service.close();
            } finally {
              controlService = null;
            }
          }
        }
      })();
      return disposePromise;
    },
  };
};

export default FusionPlugin;

export const _internal = { AUTO_MODEL, SENTINEL_BASE_URL, PROVIDER_ID };
