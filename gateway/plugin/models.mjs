// gateway/plugin/models.mjs — the model catalog behind the Swarm panel.
//
// Apache-2.0. Original to this repository.
//
// The provider panel (panel.html, declared in package.json's magpie.panels)
// runs inside magpie's sandbox: `connect-src 'none'`, so it cannot ask the
// gateway for the model list itself. What it CAN load is a script from its own
// folder (pagePolicy in magpie's pluginpage.go allows the token directory).
// This module therefore writes that script — `models.js` — from the host side:
//
//   window.MAGPIE_SWARM_MODELS = [{ id, provider, model, name, context, output, input, reasoningLevels? }...]
//
// 🔴 Where it is written: magpie's `input.directory` is magpie's SETTINGS
// directory (host.go settings.Dir()), while a panel's files are served from
// filepath.Dir(panel.html) (page.go). The only path that is guaranteed to sit
// beside panel.html is under `import.meta.url` — hence the default below.
//
// 🔴 Why `.generated/`: magpie's pathsStamp() (internal/plugin/pathstamp.go,
// yetone/magpie#7198) walks every local plugin directory once per second,
// skipping only `node_modules` and dot-prefixed directories, and restarts the
// host on any mtime/size change. A runtime artifact written at the plugin
// ROOT therefore trips the restart loop every TTL refresh. Writing inside a
// dot-prefixed `.generated/` subdirectory keeps the file servable to the
// panel (page.go's FileIn/inside check refuses absolute paths, backslashes
// and `..`, but NOT dot-prefixed segments) while staying invisible to the
// stamp walk.
//
// 🔴 When it is refreshed: never inside provider.models(). That hook runs in
// magpie's provider-listing path, and fetching this gateway's /v1/models from
// there invites a wait loop. Instead the refresher is single-flight, TTL'd
// (60 s after success, ~60 s after a failure) and fire-and-forget: callers
// `touch()` it and move on; the fetch happens on a timer, never awaited.
// 0.22.0: the refresher also schedules ITSELF — after a failed fetch it
// retries with backoff (1 s, 2 s, 4 s, 8 s, 16 s, then every 30 s) and after
// a success it re-fetches at the TTL, so the snapshot is never more than
// about a minute old even with no traffic (measured 2026-12-21: the host's
// first fetch raced the gateway and failed, and with no retry a modality fix
// stayed invisible for 209+ s — Magpie re-reads provider.models() only at
// start, hourly, or on a manual refresh). Every timer is unref'd and close()
// drops them all. Each fetch carries an abort timeout, so a hung loopback
// socket cannot keep the refresher "running" forever.
//
// The catalog source is GET <gateway>/v1/models (MAGPIE_ADDR, default
// http://127.0.0.1:3425 — the same gateway the plugin already calls for every
// outbound request) through routes.mjs's httpJsonFetch — node:http, NOT
// globalThis.fetch, which magpie patches to strip x-magpie-* headers and proxy
// per account. magpie 0.1.7482 pages that list (internal/catalog/live.go):
// every request asks for limit=1000, and has_more:true is followed with
// after_id set to that page's last id, up to 20 pages, on the same abort
// signal. A bare array or a page without has_more:true is the whole catalog.
// Past the page cap the refresh fails and does not write a partial file.
//
// Rules for the catalog itself:
//   - keep only ids shaped `provider/model` (first "/" splits; model may
//     contain further "/"),
//   - drop the self-loop provider segments ("swarm", and legacy "weave"/
//     "fusion"): feeding swarm/auto back into the panel would let a user pick
//     this plugin as its own lead,
//   - one entry per id, sorted by provider then model, so the file's content is
//     stable and an unchanged catalog is never rewritten (the panel is a live
//     worktree file; needless writes churn git status and mtime),
//   - failure of any kind is a log line, never a throw: the panel then falls
//     back to a hand-typed input.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { MAGPIE_BASE_URL, httpJsonFetch, resolveMagpieBaseUrl } from "./routes.mjs";

/** The gateway's OpenAI-style model list at the default gateway address. */
export const MODELS_URL = `${MAGPIE_BASE_URL}/v1/models`;
/** The gateway's OpenAI-style model list at MAGPIE_ADDR (default 127.0.0.1:3425). */
export function resolveModelsUrl({ env = process.env } = {}) {
  return `${resolveMagpieBaseUrl({ env })}/v1/models`;
}
/** The file the panel loads; its content is window.MAGPIE_SWARM_MODELS. */
export const MODELS_FILENAME = "models.js";
/**
 * The dot-prefixed subdirectory the runtime artifacts live in: magpie's
 * pathsStamp walk skips dot-prefixed directories (yetone/magpie#7198), so a
 * TTL refresh here can no longer restart the host in a loop.
 */
export const GENERATED_DIRNAME = ".generated";
/**
 * How long a SUCCESSFUL refresh is trusted before another try — and how soon
 * the refresher re-fetches on its own (0.22.0: down from 10 min, so a
 * snapshot is never more than about a minute old even with no traffic).
 */
export const MODELS_TTL_MS = 60 * 1000;
/** How long a FAILED refresh is trusted for manual refresh()/touch() gating. */
export const MODELS_FAILURE_TTL_MS = 60 * 1000;
/** Backoff steps after a failed fetch; afterwards the steady retry interval. */
export const MODELS_RETRY_BACKOFF_MS = Object.freeze([1_000, 2_000, 4_000, 8_000, 16_000]);
export const MODELS_RETRY_INTERVAL_MS = 30 * 1000;
/** Abort a catalog fetch that hangs (a loopback socket can stay open forever). */
export const MODELS_REQUEST_TIMEOUT_MS = 8 * 1000;
/** One /v1/models page. Matches magpie 0.1.7482 catalog.PageLimit. */
const MODELS_PAGE_LIMIT = 1000;
/**
 * How many pages one refresh will follow. Matches magpie 0.1.7482 modelPages.
 * The page after this, still marked has_more, fails the refresh: a truncated
 * catalog must not be written and then treated as complete.
 */
const MODELS_MAX_PAGES = 20;
/** The provider segment that means "this plugin" — never offered. */
export const SWARM_PROVIDER_SEGMENT = "swarm";
/** 0.21-0.26 provider id, also never offered. */
export const LEGACY_WEAVE_PROVIDER_SEGMENT = "weave";
/** Pre-0.21.0 provider id, also never offered. */
export const LEGACY_PROVIDER_SEGMENT = "fusion";
const SELF_PROVIDER_SEGMENTS = Object.freeze([
  SWARM_PROVIDER_SEGMENT,
  LEGACY_WEAVE_PROVIDER_SEGMENT,
  LEGACY_PROVIDER_SEGMENT,
]);
/** The global the panel reads (see panel.js). */
export const MODELS_GLOBAL = "MAGPIE_SWARM_MODELS";

/**
 * The default destination: models.js inside the plugin folder's `.generated/`
 * subdirectory (servable to the panel like a sibling of panel.html, but under
 * a dot-prefixed directory the pathsStamp walk never descends into — see the
 * header comment). fileURLToPath keeps Windows paths (D:\...) intact; new URL
 * alone would hand fs a file: URL.
 */
export function defaultModelsFile() {
  return fileURLToPath(new URL(`./${GENERATED_DIRNAME}/${MODELS_FILENAME}`, import.meta.url));
}

/**
 * One-time migration (2026-11-19): delete the legacy runtime artifacts that
 * predate the `.generated/` move — `models.js` and `pairs.js` directly at the
 * plugin root, next to panel.html. Only these two exact file names, only in
 * the default directory; an `input.*File` override never points there and
 * skips this cleanup. Failures are one log line, never a throw: the plugin
 * must load even on a read-only install. The deletion itself is a one-time
 * directory-mtime change and trips one host restart (pathsStamp hashes
 * `path:mtime:size`, so a removed file changes the stamp) — expected, and the
 * last one these two files can ever cause.
 */
export function deleteLegacyGeneratedFiles({ fsImpl = fs, log } = {}) {
  const emit = typeof log === "function" ? log : () => {};
  const pluginDir = fileURLToPath(new URL(".", import.meta.url));
  for (const name of [MODELS_FILENAME, "pairs.js"]) {
    const target = path.join(pluginDir, name);
    try {
      fsImpl.unlinkSync(target);
      emit(`models: 已删除旧位置的运行时产物 ${name}（现生成于 ${GENERATED_DIRNAME}/ 下）`);
    } catch (err) {
      if (err?.code === "ENOENT") continue;
      emit(`models: 删除旧位置的 ${name} 失败（不影响运行）：${err?.message ?? err}`);
    }
  }
}

/** Split at the FIRST "/": provider ids never contain one, model ids may. */
export function splitModelId(modelId) {
  const raw = typeof modelId === "string" ? modelId.trim() : "";
  const cut = raw.indexOf("/");
  if (cut <= 0 || cut === raw.length - 1) return null;
  const provider = raw.slice(0, cut).trim();
  const model = raw.slice(cut + 1).trim();
  if (!provider || !model) return null;
  return { provider, model, id: `${provider}/${model}` };
}

/** A positive finite context length from the entry, else 0 (unknown). */
function contextOf(entry) {
  for (const key of ["context_length", "context_window", "max_input_tokens"]) {
    const value = Number(entry?.[key]);
    if (Number.isFinite(value) && value > 0) return Math.round(value);
  }
  return 0;
}

/** A positive finite output length from the entry, else 0 (unknown). */
export function outputOf(entry) {
  for (const key of ["max_output_tokens", "max_completion_tokens"]) {
    const value = Number(entry?.[key]);
    if (Number.isFinite(value) && value > 0) return Math.round(value);
  }
  return 0;
}

/**
 * A positive finite max context length from the entry (maxContext, then the
 * max_context payload spelling, then the gateway's max_context_window), else
 * 0 (unknown). Rounded like outputOf.
 */
export function maxContextOf(entry) {
  for (const key of ["maxContext", "max_context", "max_context_window"]) {
    const value = Number(entry?.[key]);
    if (Number.isFinite(value) && value > 0) return Math.round(value);
  }
  return 0;
}

/** The member's INPUT modalities as a string array; [] when the payload has none. */
function inputOf(entry) {
  const input = entry?.modalities?.input;
  if (!Array.isArray(input)) return [];
  return input.filter((item) => typeof item === "string" && item.trim() !== "");
}

/**
 * Non-empty trimmed strings, first occurrence wins. Empty after trim, and
 * anything that is not a string, are dropped. Order is the payload's order.
 */
function uniqueTrimmedStrings(values) {
  if (!Array.isArray(values)) return [];
  const seen = new Set();
  const out = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const level = value.trim();
    if (!level || seen.has(level)) continue;
    seen.add(level);
    out.push(level);
  }
  return out;
}

/**
 * Reasoning levels the host should advertise as variants. Prefer
 * reasoning_levels; otherwise supported_reasoning_levels[].effort. An empty
 * result is omitted so a snapshot with no levels stays byte-identical.
 */
function reasoningLevelsOf(entry) {
  const direct = uniqueTrimmedStrings(entry?.reasoning_levels);
  if (direct.length > 0) return direct;
  const supported = entry?.supported_reasoning_levels;
  if (!Array.isArray(supported)) return [];
  return uniqueTrimmedStrings(supported.map((item) => (item && typeof item === "object" ? item.effort : undefined)));
}

/** Human name for the option label: display_name, then magpie_label, then id. */
function nameOf(entry, model) {
  for (const key of ["display_name", "magpie_label"]) {
    const value = entry?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return model;
}

/** Locale-independent ordering: the output must never depend on the host. */
function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * /v1/models payload -> the panel catalog.
 * Accepts { data: [...] } (the gateway's shape) or a bare array. Never throws.
 */
export function catalogFromModelsPayload(payload, { swarmProvider = SWARM_PROVIDER_SEGMENT } = {}) {
  const list = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : [];
  const byId = new Map();
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const split = splitModelId(entry.id);
    if (!split) continue;
    if (split.provider === swarmProvider || SELF_PROVIDER_SEGMENTS.includes(split.provider.toLowerCase())) continue;
    if (byId.has(split.id)) continue;
    const maxContext = maxContextOf(entry);
    const reasoningLevels = reasoningLevelsOf(entry);
    byId.set(split.id, {
      id: split.id,
      provider: split.provider,
      model: split.model,
      name: nameOf(entry, split.model),
      context: contextOf(entry),
      output: outputOf(entry),
      // Only positive values are carried, keeping snapshots without one
      // byte-identical to the pre-maxContext shape.
      ...(maxContext > 0 ? { maxContext } : {}),
      // Input modalities (e.g. ["text"] or ["text","image"]): the pair resolver
      // derives the model's declared input from the pair's Lead
      // (pairs.mjs resolveInputModalities).
      input: inputOf(entry),
      // Only a non-empty list is carried. A missing field keeps the rendered
      // snapshot byte-identical to the pre-reasoningLevels shape; the registrar
      // then keeps AUTO_MODEL's single max variant.
      ...(reasoningLevels.length > 0 ? { reasoningLevels } : {}),
    });
  }
  return [...byId.values()].sort(
    (a, b) => compareStrings(a.provider, b.provider) || compareStrings(a.model, b.model) || compareStrings(a.id, b.id),
  );
}

/**
 * The exact file content. No timestamps: identical catalogs produce identical
 * bytes, which is what makes the "unchanged -> no rewrite" rule possible.
 */
export function renderModelsJs(models) {
  const entries = Array.isArray(models) ? models : [];
  return `// Generated by the Swarm plugin (gateway/plugin/models.mjs). Do not edit.\nwindow.${MODELS_GLOBAL} = ${JSON.stringify(entries)};\n`;
}

/**
 * Atomic write: a sibling temp file, then rename over the target. A panel
 * reading mid-write sees either the old file or the new one, never half of
 * either. Returns { changed } — false when the file already had these bytes.
 */
export function writeModelsFile(file, content, { fsImpl = fs } = {}) {
  const target = path.resolve(file);
  try {
    if (fsImpl.readFileSync(target, "utf8") === content) return { changed: false, file: target };
  } catch {
    // Missing or unreadable: write it.
  }
  const dir = path.dirname(target);
  fsImpl.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(target)}.tmp-${process.pid}-${Date.now().toString(36)}`);
  try {
    fsImpl.writeFileSync(tmp, content, "utf8");
    fsImpl.renameSync(tmp, target);
  } catch (err) {
    try {
      fsImpl.unlinkSync(tmp);
    } catch {
      // The rename may already have consumed it.
    }
    throw err;
  }
  return { changed: true, file: target };
}

/** Per-fsImpl snapshot cache keyed by resolved path: { stamp, value }. */
const snapshotCaches = new WeakMap();

/** The stat identity tuple (mtime/ctime/birthtime/size/ino/dev): a same-size in-place write changes it. */
function snapshotStamp(stat) {
  return `${stat.mtimeMs}\n${stat.ctimeMs}\n${stat.birthtimeMs}\n${stat.size}\n${stat.ino}\n${stat.dev}`;
}

function snapshotCacheFor(fsImpl) {
  if (!fsImpl || (typeof fsImpl !== "object" && typeof fsImpl !== "function")) return null;
  let cache = snapshotCaches.get(fsImpl);
  if (!cache) {
    cache = new Map();
    snapshotCaches.set(fsImpl, cache);
  }
  return cache;
}

function parseModelsSnapshotText(text) {
  try {
    const cut = String(text).indexOf("=");
    if (cut < 0) return null;
    const body = String(text).slice(cut + 1).trim().replace(/;$/, "").trim();
    const parsed = JSON.parse(body);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Read a snapshot back: the JSON array from the file renderModelsJs wrote
 * (`window.MAGPIE_SWARM_MODELS = [...]`) — everything after the FIRST "=",
 * with a trailing ";" tolerated. Returns null for a missing file, unparsable
 * content, non-array payload or any other failure: the pair-limit resolver
 * then falls back to its defaults, never to a throw.
 *
 * Stat-gated (index.mjs readCatalogSnapshot runs it on every request): the
 * file is re-read and re-parsed only when the stat tuple changes, so an
 * unchanged `.generated/models.js` costs one statSync per request. A rewritten
 * or atomically replaced snapshot changes the tuple and is picked up
 * immediately; a missing file returns null as before.
 */
export function readModelsSnapshotFile(filePath, { fsImpl = fs } = {}) {
  const target = path.resolve(filePath);
  const cache = snapshotCacheFor(fsImpl);
  const canStat = Boolean(cache) && typeof fsImpl?.statSync === "function";
  let stamp = null;
  if (canStat) {
    try {
      const stat = fsImpl.statSync(target);
      if (stat && (typeof stat.isFile !== "function" || stat.isFile())) {
        stamp = snapshotStamp(stat);
        const hit = cache.get(target);
        if (hit && hit.stamp === stamp) return hit.value;
      } else {
        cache?.delete(target);
      }
    } catch (err) {
      if (err?.code === "ENOENT") {
        cache?.delete(target);
        return null;
      }
      // Other stat failures: fall through to the historical direct read.
      cache?.delete(target);
    }
  }
  let value = null;
  try {
    value = parseModelsSnapshotText(fsImpl.readFileSync(target, "utf8"));
  } catch {
    value = null;
  }
  if (stamp) cache?.set(target, { stamp, value });
  else cache?.delete(target);
  return value;
}

/** A trimmed non-empty string id, or "". */
function nonEmptyId(value) {
  if (typeof value !== "string") return "";
  const id = value.trim();
  return id;
}

/** Cursor pages only. A bare array, or an object without has_more:true, is the whole list. */
function pageHasMore(payload) {
  return Boolean(payload) && !Array.isArray(payload) && payload.has_more === true;
}

/**
 * last_id when it is a non-empty string; otherwise the last data entry whose
 * id is a non-empty string. "" when neither exists.
 */
function pageLastId(payload) {
  const fromField = nonEmptyId(payload?.last_id);
  if (fromField) return fromField;
  const data = payload?.data;
  if (!Array.isArray(data)) return "";
  for (let index = data.length - 1; index >= 0; index -= 1) {
    const id = nonEmptyId(data[index]?.id);
    if (id) return id;
  }
  return "";
}

/** Parse an httpJsonFetch response body into the payload object. */
async function readJson(res, url) {
  const text = await res.text();
  if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`);
  const payload = JSON.parse(text);
  if (!payload || typeof payload !== "object") throw new Error("模型目录响应不是 JSON 对象");
  return payload;
}

/**
 * The host-side catalog refresher.
 *
 *   touch()             schedule a refresh (fire-and-forget, never awaited)
 *   refresh({force})    run one now; resolves { changed, count } or null when
 *                       skipped/failed/closed — never rejects
 *   close()             drop every pending timer and abort an in-flight
 *                       fetch; after close nothing is fetched or written
 *
 * Single-flight: touch()s while a fetch is in flight are folded into it, and
 * touch() while a self-scheduled retry/refresh is pending folds into that
 * timer. TTL: after a SUCCESS another manual refresh()/touch() within ttlMs
 * does nothing; after a FAILURE another one within failureTtlMs does nothing.
 * Self-scheduling (0.22.0): every settled run books its own follow-up — a
 * success re-fetches at ttlMs, a failure retries after backoff
 * (MODELS_RETRY_BACKOFF_MS, then MODELS_RETRY_INTERVAL_MS steady state) —
 * until close(). Scheduled runs bypass the TTL gate (the timer IS the gate).
 * All timers are unref'd: a refresher never keeps a process alive.
 * scheduleImpl/clearImpl are the test seam for driving timers by hand.
 */
export function createModelsCatalogRefresher({
  log,
  fetchImpl = httpJsonFetch,
  file = defaultModelsFile(),
  url = resolveModelsUrl(),
  ttlMs = MODELS_TTL_MS,
  failureTtlMs = MODELS_FAILURE_TTL_MS,
  timeoutMs = MODELS_REQUEST_TIMEOUT_MS,
  swarmProvider = SWARM_PROVIDER_SEGMENT,
  now = () => Date.now(),
  writeImpl = writeModelsFile,
  scheduleImpl = (callback, delayMs) => {
    const handle = setTimeout(callback, delayMs);
    handle.unref?.();
    return handle;
  },
  clearImpl = (handle) => clearTimeout(handle),
} = {}) {
  const emit = typeof log === "function" ? log : () => {};
  let running = null;
  let activeController = null;
  let lastAttempt = 0;
  let lastFailed = false;
  let failureRetryIndex = 0;
  let timer = null;
  let closed = false;

  /** Within the window appropriate to the last attempt's outcome. */
  const withinTtl = () => Boolean(lastAttempt) && now() - lastAttempt < (lastFailed ? failureTtlMs : ttlMs);

  const scheduleNext = (delayMs) => {
    if (closed || timer) return;
    timer = scheduleImpl(() => {
      timer = null;
      // A scheduled run is itself the gate: skip the TTL check.
      void refresh({ force: true });
    }, delayMs);
  };

  const run = async (controller) => {
    if (closed) return null;
    lastAttempt = now();
    // One fuse for every page. A new timeout per page would let a large catalog
    // stall for 20 times the budget, and close() would only abort the latest one.
    const signal =
      timeoutMs > 0 ? AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]) : controller.signal;
    const pageUrl = new URL(url);
    pageUrl.searchParams.set("limit", String(MODELS_PAGE_LIMIT));
    const chunks = [];
    let pageCount = 0;
    let payload = null;
    for (;;) {
      if (closed) return null;
      pageCount += 1;
      const requestUrl = pageUrl.toString();
      const res = await fetchImpl(requestUrl, { method: "GET", headers: { authorization: "Bearer magpie" }, signal });
      if (closed) return null;
      payload = await readJson(res, requestUrl);
      if (closed) return null;
      if (!pageHasMore(payload)) break;
      if (pageCount >= MODELS_MAX_PAGES) {
        throw new Error(
          `模型目录分页达到页数上限（${MODELS_MAX_PAGES} 页），has_more 仍为 true，目录被截断，拒绝写入半截目录`,
        );
      }
      if (!Array.isArray(payload.data) || payload.data.length === 0) {
        throw new Error("模型目录分页的 data 不是非空数组，拒绝写入半截目录");
      }
      const lastId = pageLastId(payload);
      if (!lastId) throw new Error("模型目录分页缺少 last id，拒绝写入半截目录");
      chunks.push(payload.data);
      pageUrl.searchParams.set("after_id", lastId);
      pageUrl.searchParams.set("limit", String(MODELS_PAGE_LIMIT));
    }
    // One page keeps the payload's own shape (a bare array stays a bare array).
    // Later pages only ever contribute their data arrays.
    let catalogPayload = payload;
    if (pageCount > 1) {
      const merged = [];
      for (const data of chunks) merged.push(...data);
      if (Array.isArray(payload)) merged.push(...payload);
      else if (Array.isArray(payload?.data)) merged.push(...payload.data);
      catalogPayload = { data: merged };
    }
    if (closed) return null;
    const models = catalogFromModelsPayload(catalogPayload, { swarmProvider });
    if (closed) return null;
    const { changed } = writeImpl(file, renderModelsJs(models));
    if (pageCount > 1) emit(`models: 模型目录已分页拉取（${pageCount} 页）`);
    if (changed) emit(`models: 模型清单已更新（${models.length} 个）`);
    return { changed, count: models.length };
  };

  const refresh = ({ force = false } = {}) => {
    if (closed) return Promise.resolve(null);
    if (running) return running;
    if (!force && withinTtl()) return Promise.resolve(null);
    const controller = new AbortController();
    activeController = controller;
    running = run(controller)
      .then((result) => {
        if (!closed) {
          lastFailed = false;
          failureRetryIndex = 0;
          // Periodic refresh: the snapshot is never more than about one TTL
          // old, even when no config()/request ever touches the refresher.
          scheduleNext(ttlMs);
        }
        return result;
      })
      .catch((err) => {
        if (closed) return null;
        lastFailed = true;
        emit(`models: 模型清单刷新失败（面板将退化为手填）：${err?.message ?? err}`);
        // Self-retry with backoff: the host start's first fetch races the
        // gateway, and without a retry a dead start stranded the panel on
        // text inputs until the next request (measured 2026-12-21).
        const delay =
          failureRetryIndex < MODELS_RETRY_BACKOFF_MS.length ? MODELS_RETRY_BACKOFF_MS[failureRetryIndex] : MODELS_RETRY_INTERVAL_MS;
        failureRetryIndex += 1;
        scheduleNext(delay);
        return null;
      })
      .finally(() => {
        if (activeController === controller) activeController = null;
        running = null;
      });
    return running;
  };

  const touch = () => {
    if (closed || timer || running) return;
    // Within the TTL there is nothing to do: skip the timer as well, so a
    // request-heavy host does not schedule one no-op timer per request.
    if (withinTtl()) return;
    // 0 ms: the fetch starts on its own tick, after the caller (config() or a
    // request) has returned.
    scheduleNext(0);
  };

  const close = () => {
    if (closed) return;
    closed = true;
    if (timer) {
      clearImpl(timer);
      timer = null;
    }
    if (activeController) {
      const controller = activeController;
      activeController = null;
      controller.abort();
    }
  };

  return { touch, refresh, close };
}
