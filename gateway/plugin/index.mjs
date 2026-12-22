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
// Three fixed modes: Weave serves exactly the three call ids weave/fusion,
// weave/swarm, weave/advisor — one Lead+Worker combo per mode, read from
// options.pairs by pairs.mjs. Only a mode that is both configured and enabled
// is registered with Magpie: the registered model map is EXACTLY the enabled
// modes (ghost ids from earlier edits are dropped), and a request for an
// unconfigured, disabled or unknown id gets an explicit 400 (code
// weave_mode_not_configured, x-should-retry: false) — never a silent fallback
// to another combo.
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
// Engine behavior constants (pairs.mjs): the per-lead-call fuse (180 s), the
// per-segment Lead step budget (8), the lead-route cooldown (60 s), the Lead
// context budget (1 MB) and the (absent) tool ceilings are built-in constants
// since 0.23.0 — no longer per-pair fields. The per-pair engine cache keys on
// the resolved route + those constants + the worker + the image-forwarding
// flag + workflow/workflowOptions, so an edit that changes a pair's lead
// rebuilds that pair's engine on the next request.
//
// Vision passthrough ("retina", 2026-11-25): when a pair's Lead is text-only
// and its Worker takes images, image blocks are forwarded from the Lead path to
// the Worker (coordinator.mjs strips + parks them, the Worker's first message
// carries them). The flag comes from the catalog snapshot's modality fields
// (models.mjs) and is OFF without one. See pairs.mjs resolveImageForward.

import fs from "node:fs";

import { adaptResponse, detectDialect, normalizeRequest, openAiErrorBody } from "../client-codec.mjs";
import { responsesErrorBody } from "../responses-codec.mjs";
import { createFusionEngine, resolveClientLabel } from "./engine.mjs";
import { createModelsCatalogRefresher, defaultModelsFile, deleteLegacyGeneratedFiles, readModelsSnapshotFile } from "./models.mjs";
import {
  DEFAULT_CONTEXT_LIMIT,
  DEFAULT_OUTPUT_LIMIT,
  MODE_ERROR_CODE,
  engineCacheKey,
  loadPairs,
  normalizePairId,
  resolveContextLimit,
  resolveImageForward,
  resolveInputModalities,
  resolveLeadCooldownMs,
  resolveLeadRoutes,
  resolveLeadTools,
  resolveMaxContext,
  resolveMaxLeadSteps,
  resolveModePair,
  resolveOutputLimit,
  resolvePairWorkerTools,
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
 * Minimum gap between unknown-model forced options reloads (ms). A known
 * (enabled) id's request always compares the options signature; only the
 * unknown-id forced reload is rate-limited.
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

/**
 * Magpie plugin factory.
 *
 * `input` is the host context ({ magpie, directory, ... }); `options` is the
 * plugin's configured option object at load time. Live reads go through
 * magpie.option() (see the header note); `options` is the fallback for hosts
 * without magpie.option and for tests.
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

  // The options.pairs state, re-resolved whenever the options signature
  // changes (see refreshPairsState) — no file lanes, no revisions (0.23.0).
  let pairsState = null;
  let optionsSignature = null;
  let lastUnknownRefreshAt = -Infinity;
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
   * needlessly. The cache is recomputed only when the options signature
   * changes; when only the catalog snapshot changed, just imageForward is
   * refreshed so a modality flip still rebuilds the engine (see
   * lead-failover.test.mjs (h)).
   */
  let routeCache = new Map();
  let routeCacheStateSignature = null;
  let routeCacheCatalog;
  const buildRouteCache = () => {
    // Only ENABLED pairs serve: a disabled mode's engine must retire at the
    // same refresh as removing it would.
    const pairs = servedPairs(pairsState?.pairs);
    const catalog = readCatalogSnapshot();
    const signature = optionsSignature ?? "";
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
    // a fallback to another combo. providerFetch maps it to the 400
    // weave_mode_not_configured contract.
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
    // Only ENABLED pairs keep their engines: disabling a mode retires its
    // engine at the same refresh as removing it would.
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
    // Workflow switching (0.15): every pair row picks one of fusion/swarm/
    // advisor plus its normalized options. workflowOptions (and the Swarm
    // verifier model) enter engineCacheKey through pairs.mjs, so changing a
    // row's workflow or options retires the cached engine after in-flight
    // requests drain.
    const workflow = resolveWorkflow(pair);
    const workflowOptions = resolveWorkflowOptions(pair);
    const verifierModel = workflow === "advisor" ? "" : resolveVerifierModel(pair);
    const configuredMaxVerifierSteps = workflowOptions.maxVerifierSteps;
    // The cache signature is the RESOLVED effective lead route list (0.23.0:
    // exactly the pair's own lead) plus the constant timeout / step budget /
    // cooldown / tool ceilings and the worker. Reuse the route list cached
    // for this pairsState: resolving it here would rebuild the list on every
    // request.
    const routeInfo = routeInfoFor(pair);
    const leadModels = routeInfo.routes;
    const maxLeadSteps = resolveMaxLeadSteps(pair);
    // The lead route cooldown reaches the coordinator ONLY through config and
    // enters the cache key, so a live pair edit rebuilds the engine.
    const leadCooldownMs = resolveLeadCooldownMs(pair);
    // The Lead/Worker tool ceilings (null = no ceiling) enter the cache key
    // through engineCacheKey.
    const leadTools = resolveLeadTools(pair);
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
        // leadCooldownMs benches a lead route that just failed switchably, so
        // a fresh turn does not re-pay it.
        // maxVerifierSteps is forwarded only when the pair's fusion
        // workflowOptions configured it, keeping the default config shape
        // byte-identical to 0.13.
        config: {
          maxLeadSteps,
          leadTools,
          workerTools,
          imageForward,
          leadCooldownMs,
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
      // Exact mode id ("weave/" stripped; legacy "fusion/" accepted too). An
      // unconfigured, disabled or unknown id throws the
      // weave_mode_not_configured refusal — never a fallback.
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
      config.provider[PROVIDER_ID] = {
        name: PROVIDER_NAME,
        npm: "@ai-sdk/anthropic",
        api: SENTINEL_BASE_URL,
        website: PROVIDER_WEBSITE,
        ...was,
        // Registry rule: the registered map is EXACTLY the enabled modes —
        // ghost/legacy ids from earlier edits (including Magpie's carried-over
        // was.models) are dropped.
        models,
      };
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
    dispose() {
      if (disposePromise) return disposePromise;
      disposed = true;
      disposePromise = (async () => {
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
      })();
      return disposePromise;
    },
  };
};

export default FusionPlugin;

export const _internal = { AUTO_MODEL, SENTINEL_BASE_URL, PROVIDER_ID };
