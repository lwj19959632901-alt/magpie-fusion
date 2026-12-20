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
// lead/worker must belong to a Magpie provider; "fusion/..." is refused
// (self-loop). The panel (panel.js) keeps leadModel/workerModel in step with
// the saved table's auto row.
//
// Magpie's plugin settings edit options as a raw JSON textarea (assets/
// plugins.js optionsEditor), so there is no model picker there. The provider
// panel (panel.html) is that picker. Besides it, every preset pair in
// ~/.magpie-fusion/pairs.json (override: FUSION_PAIRS_FILE) is registered
// as its own model id; choosing that model in Magpie's model list switches the
// pair. The built-in "auto" pair is exactly the two options above, so the
// legacy "fusion/auto" id keeps working. A non-empty option now also overrides
// a FILE-defined auto pair's lead/worker (pairs.mjs), which is what the
// provider panel (panel.html) writes. See pairs.mjs / pairs-cli.mjs.
//
// The provider panel's model list lives in .generated/models.js (servable like
// a sibling of panel.html, but under a dot-prefixed directory the host's
// pathsStamp walk skips — yetone/magpie#7198), refreshed off the request path
// by models.mjs.
//
// Lead failover (2026-11-18): a pair may set leadFallbacks (ordered fallback
// lead ids; absent = derived from the other pairs' leads) and leadTimeoutMs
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
import { createControlService, defaultControlFile, probeFusionService, readControlMetadata, writeControlMetadata } from "./control-service.mjs";
import { createFusionEngine, resolveClientLabel } from "./engine.mjs";
import { createModelsCatalogRefresher, defaultModelsFile, deleteLegacyGeneratedFiles, readModelsSnapshotFile } from "./models.mjs";
import {
  DEFAULT_CONTEXT_LIMIT,
  DEFAULT_OUTPUT_LIMIT,
  DEFAULT_PAIR_ID,
  engineCacheKey,
  loadPairs,
  normalizePairId,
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
  resolveOutputLimit,
  resolvePair,
  resolvePairWorkerTools,
  resolvePairsFile,
  resolveVerifierModel,
  resolveWorkflow,
  resolveWorkflowOptions,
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

export const PROVIDER_ID = "fusion";
export const PROVIDER_NAME = "Weave";
export const PROVIDER_WEBSITE = providerWebsite();
/** Mirrors root package.json magpie.maxConcurrency; the load percentage is relative to it. */
export const PROVIDER_MAX_CONCURRENCY = (() => {
  const value = Number(ROOT_MANIFEST?.magpie?.maxConcurrency);
  return Number.isInteger(value) && value > 0 ? value : 2;
})();
/** Never connected to: loader.fetch produces every response in-process. */
export const SENTINEL_BASE_URL = "http://127.0.0.1:1/fusion";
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
});

function jsonError(status, message) {
  return Response.json({ type: "error", error: { type: status === 400 ? "invalid_request_error" : "api_error", message } }, { status });
}

/** jsonError in the caller's dialect (P1-7): OpenAI gets the chat error shape. */
function dialectError(status, message, dialect) {
  if (dialect === "openai") {
    return Response.json(openAiErrorBody({ type: "error", error: { type: status === 400 ? "invalid_request_error" : "api_error", message } }), { status });
  }
  return jsonError(status, message);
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
  const log = typeof magpie?.log === "function" ? (message) => magpie.log(`[fusion] ${message}`) : (message) => console.log(`[fusion-plugin] ${message}`);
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
  const configuredServicePort = Number(readOption("servicePort") || 39427);
  let persistedHot = controlMetadata.hot === true;
  let controlService = null;
  let controlRetryTimer = null;
  let controlDisposed = false;
  let controlAttemptRunning = false;
  let standbyLogged = false;
  let temporaryHostLogged = false;
  let exitHandler = null;
  const publishControl = (ready, port = null, bootstrapPath = "") => {
    if (!controlRequested || !controlService) return false;
    writeControlMetadata(controlFile, { ready: Boolean(ready), hot: persistedHot, port, bootstrapPath });
    return true;
  };

  // Preset pairs are read at startup, on model refresh and whenever the file's
  // content hash changes. A hot document outranks options; a broken hot document
  // stays an explicit error instead of reviving stale options.
  let pairsState = null;
  let pairsStamp = null;
  let lastUnknownRefreshAt = -Infinity;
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
   * The pair's image-forwarding flag, resolved from the catalog snapshot on
   * disk (a local sync read; absent/old-format snapshot => false). 🔴 The ONLY
   * place the engine cache key gets the flag from: ensureEngine and
   * retireReplacedEngines both call it, and they must agree for the same pair
   * state — the key ends in the flag, so a call site that resolved it
   * differently would retire every engine on each pairs edit.
   */
  const imageForwardFor = (pair) => {
    try {
      return resolveImageForward(pair, { catalog: readCatalogSnapshot() });
    } catch {
      return false;
    }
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
  const refreshPairsState = (force = false) => {
    let revision = null;
    try {
      revision = readPairsRevision(pairsFile);
    } catch (err) {
      log(`pairs stamp read failed: ${err?.message ?? err}`);
    }
    if (pairsState === null || force || revision !== pairsStamp) {
      const wasHot = persistedHot;
      pairsState = loadPairState();
      pairsStamp = pairsState.revision ?? revision;
      retireReplacedEngines();
      writePairsFeed();
      if (persistedHot !== wasHot) publishControl(Boolean(controlService), controlService?.port ?? null, "/ui/bootstrap");
    }
    return pairsState;
  };
  const pairForRequest = (model) => {
    refreshPairsState();
    const wanted = normalizePairId(model);
    const pair = resolvePair(readPairs().pairs, wanted);
    if (pair && pair.id === wanted) return pair;
    // Unknown (or renamed) id: options may have changed without a file edit.
    // The forced reload is a full read + hash; rate-limit it so repeated bad
    // ids cannot amplify IO. A real file change has already been picked up by
    // refreshPairsState() above, independent of this window.
    const stamp = now();
    if (stamp < lastUnknownRefreshAt || stamp - lastUnknownRefreshAt >= UNKNOWN_REFRESH_MIN_INTERVAL_MS) {
      lastUnknownRefreshAt = stamp;
      refreshPairsState(true);
    }
    return resolvePair(pairsState.pairs, wanted);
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
    const pairs = pairsState?.pairs ?? [];
    for (const [id, record] of engines) {
      const pair = pairs.find((entry) => entry.id === id);
      if (!pair) {
        retireRecord(id, record);
        continue;
      }
      try {
        const key = engineCacheKey(pair, pairs, { log, imageForward: imageForwardFor(pair) });
        if (key !== record.key) retireRecord(id, record);
      } catch (err) {
        retireRecord(id, record);
        log(`engine key failed: ${err?.message ?? err}`);
      }
    }
  };
  const ensureEngine = (pair) => {
    const leadModel = pair?.lead ?? "";
    if (!leadModel) {
      throw new Error(
        "Fusion 插件未配置 leadModel：请在 magpie 插件设置里填全限定模型 id（如 dumate/kimi-k31），或在 ~/.magpie-fusion/pairs.json 里定义配对",
      );
    }
    const id = pair?.id || DEFAULT_PAIR_ID;
    const workerModel = pair?.worker || leadModel;
    // 0.15 workflow switching: every pair row picks one of fusion/swarm/
    // advisor plus its normalized options. workflowOptions (and the Swarm
    // verifier model) enter engineCacheKey through pairs.mjs, so changing a
    // row's workflow or options retires the cached engine after in-flight
    // requests drain.
    const workflow = resolveWorkflow(pair);
    const workflowOptions = resolveWorkflowOptions(pair);
    const verifierModel = workflow === "swarm" ? resolveVerifierModel(pair) : "";
    const configuredMaxVerifierSteps = workflowOptions.maxVerifierSteps;
    // The cache signature is the RESOLVED effective lead route list (this
    // pair's lead + its fallbacks, derived from the other pairs when the pair
    // configures none) plus leadTimeoutMs, maxLeadSteps and the worker — not
    // the explicit pair config, so changing ANOTHER pair's lead rebuilds this
    // pair's engine, and so does a step-budget change (the coordinator reads
    // maxLeadSteps from engine construction, not per turn).
    const pairs = readPairs().pairs;
    // Resolve the route list ONCE and hand it to engineCacheKey: resolving it
    // again there would replay the derivation notices twice per request.
    const leadModels = resolveLeadRoutes(pair, pairs, { log });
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
    // and hands them to the Worker. Resolved from the catalog snapshot through
    // the SAME helper retireReplacedEngines uses, so both cache-key call sites
    // agree (see imageForwardFor).
    const imageForward = imageForwardFor(pair);
    const key = engineCacheKey(pair, pairs, { routes: leadModels, imageForward });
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
    const record = ensureEngine(pair);
    record.activeRequests += 1;
    bumpModelLoad(record.modelId, 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      record.activeRequests = Math.max(0, record.activeRequests - 1);
      bumpModelLoad(record.modelId, -1);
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
    touchCatalog();
    const isRequest = requestInput instanceof Request;
    const headers = new Headers(isRequest ? requestInput.headers : undefined);
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => headers.set(key, value));
    }
    const signal = init?.signal ?? (isRequest ? requestInput.signal : undefined);
    // Header-only dialect for errors that fire before the body is readable.
    const dialectForErrors = detectDialect({ headers });
    try {
      signal?.throwIfAborted?.();
    } catch (err) {
      return dialectError(400, `请求已中止：${err?.message ?? err}`, dialectForErrors);
    }
    let raw = "";
    try {
      if (typeof init?.body === "string") raw = init.body;
      else if (init?.body && ArrayBuffer.isView(init.body)) raw = Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength).toString("utf8");
      else if (init?.body instanceof ArrayBuffer) raw = Buffer.from(init.body).toString("utf8");
      else if (isRequest) raw = await requestInput.clone().text();
      else raw = await new Request(requestInput, init).text();
    } catch (err) {
      return dialectError(400, `Fusion 插件无法读取请求体：${err?.message ?? err}`, dialectForErrors);
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return dialectError(400, `Fusion 插件只接受 JSON 请求体：${err?.message ?? err}`, dialectForErrors);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return dialectError(400, "Fusion 插件只接受 JSON 对象请求体", dialectForErrors);
    }
    // The codec decides how this client speaks: anthropic (default,
    // byte-identical) or openai (normalized into the internal shape).
    const dialect = detectDialect({ headers, body: parsed });
    const body = dialect === "openai" ? normalizeRequest(parsed) : parsed;
    let lease;
    let pair;
    try {
      // "auto" (optionally "fusion/auto"), or the id of any preset pair.
      pair = pairForRequest(parsed.model);
      lease = acquireEngine(pair);
    } catch (err) {
      return dialectError(400, String(err?.message ?? err), dialect);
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
        }),
      );
      return trackResponse(lease, await adaptResponse({ response, dialect }));
    } catch (err) {
      lease.release();
      log(`respond failed: ${err?.message ?? err}`);
      return dialectError(500, `Fusion 插件内部错误：${err?.message ?? err}`, dialect);
    }
  };

  /**
   * Pair list -> Magpie model map, shared by config() (registration at host
   * start) and provider.models() (the 「重新获取模型」 refresh) so the two can
   * never drift. fromEntries keeps ids like "__proto__" as own keys instead of
   * hitting the prototype setter. The legacy id is always present, under its
   * historical name when no pair name exists.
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
    const models = Object.fromEntries(pairs.map((pair) => [pair.id, modelFor(pair)]));
    models[DEFAULT_PAIR_ID] ??= { ...AUTO_MODEL, limit: { ...AUTO_MODEL.limit } };
    return models;
  };

  /** Own-property assignment: an id of "__proto__" must not hit the setter. */
  const defineOwn = (target, id, value) => {
    Object.defineProperty(target, id, { value, enumerable: true, writable: true, configurable: true });
  };

  // Load once before publishing control metadata: hot mode must survive a
  // failed bind, and the service needs the authoritative startup snapshot.
  pairsState = loadPairState();
  pairsStamp = pairsState.revision;
  if (controlRequested) {
    const retryMs = Math.max(25, Number(input?.controlServiceRetryMs) || 2_000);
    const stopControlRetry = () => {
      if (controlRetryTimer) clearTimeout(controlRetryTimer);
      controlRetryTimer = null;
    };
    const scheduleControlRetry = () => {
      if (controlDisposed || controlService || controlRetryTimer) return;
      controlRetryTimer = setTimeout(() => {
        controlRetryTimer = null;
        void attemptControlService();
      }, retryMs);
      controlRetryTimer.unref();
    };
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
            if (!temporaryHostLogged) {
              log(`control service paused: healthy Fusion on port ${metadata.port} owns the metadata (this host's port ${configuredServicePort})`);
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
              refreshPairsState(true);
              persistedHot = true;
              publishControl(true, controlService?.port ?? null, "/ui/bootstrap");
              touchCatalog();
            },
            log,
          });
        } catch (err) {
          if (controlDisposed) return;
          if (err?.code !== "EADDRINUSE") {
            writeControlMetadata(controlFile, { ready: false, hot: persistedHot, port: null, bootstrapPath: "" });
            log(`control service disabled: ${err?.message ?? err}`);
            return;
          }
          const healthy = await probeFusionService(configuredServicePort);
          if (controlDisposed) return;
          if (!standbyLogged) {
            log(`port 127.0.0.1:${configuredServicePort} is occupied${healthy ? " by healthy Fusion" : " (ping unavailable)"}; read-only standby retry enabled`);
            standbyLogged = true;
          }
          // EADDRINUSE never proves the existing owner is gone. Probe is
          // logging-only; only a future successful bind may publish metadata.
          scheduleControlRetry();
          return;
        }
        if (controlDisposed) {
          await service.close();
          return;
        }
        controlService = service;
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
      const models = modelsFromPairs(pairsState.pairs, catalog);
      config.provider[PROVIDER_ID] = {
        name: PROVIDER_NAME,
        npm: "@ai-sdk/anthropic",
        api: SENTINEL_BASE_URL,
        website: PROVIDER_WEBSITE,
        ...was,
        models: {
          // P1-1: was.models first, the freshly computed entries last — a stale
          // registered limit (the historical 200000) must never shadow a fresh
          // catalog-derived one. Ids no pair produces any more still linger
          // here until the next host start (documented behavior).
          ...(was.models ?? {}),
          ...models,
        },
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
          label: "本机 Fusion（无需密钥）",
          labels: {
            zh: "本机 Fusion（无需密钥）",
            "zh-TW": "本機 Fusion（無需金鑰）",
            en: "Local Fusion (no API key)",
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
       * runs at host start, so re-read the pairs file here and merge the fresh
       * ids into the registered map: file pairs win on an id collision, and an
       * already-registered model is never dropped. A broken pairs file must
       * never break model listing, so any failure keeps the old map.
       *
       * The map is mutated in place and the same object is returned, which is
       * what Magpie (and the skeleton test) expects.
       */
      async models(provider) {
        const target = provider && typeof provider === "object" ? (provider.models ??= {}) : {};
        try {
          refreshPairsState(true);
          const fresh = modelsFromPairs(pairsState.pairs, readCatalogSnapshot());
          for (const [id, model] of Object.entries(fresh)) defineOwn(target, id, model);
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
    async dispose() {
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
      // Close every engine we ever constructed, including retired records that
      // are still draining after being replaced in the cache (they are no
      // longer in `engines` once a new generation overwrote the id). Close is
      // guarded per record so one failure never strands the others, and
      // closeRecord marks the record closed so a later lease release is a
      // no-op and a second dispose() is safe.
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
    },
  };
};

export default FusionPlugin;

export const _internal = { AUTO_MODEL, SENTINEL_BASE_URL, PROVIDER_ID };
