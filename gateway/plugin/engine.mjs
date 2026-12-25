// gateway/plugin/engine.mjs — the assembly layer between the Magpie plugin
// surface (index.mjs) and the existing Swarm gateway engine.
//
// Apache-2.0. Original to this repository.
//
// The engine is NOT forked: coordinator/worker/session-bridge/store/llm/prompts
// keep their business logic. Three adaptations happen here:
//
//   a. sink instead of Node `res` — the coordinator and writeAssistantStream
//      only ever call writeHead/write/end plus the headersSent / writableEnded /
//      destroyed flags. createSseSink() implements exactly that surface and
//      feeds a web ReadableStream, so the plugin can return a Response while
//      the turn is still running.
//   b. sessionKey injection — handleTurn now accepts an explicit key (the
//      plugin's x-magpie-session header, else metadata, else the old digest).
//   c. independent data directory — the plugin's SQLite file lives under
//      ~/.magpie-swarm/ (SWARM_MAGPIE_DATA_DIR overrides). The path is
//      computed at call time (ESM hoisting makes a late process.env write
//      useless).
//
// Abort: init.signal is threaded into handleTurn -> the LLM calls, and an
// abort listener runs coordinator.abortSession(sessionKey) ONLY for a turn
// that has already started and is still in flight (a queued or pre-aborted
// request never touches session state, so it cannot kill a running turn or
// clear a resumable step-limit pause).
//
// Lead failover (2026-11-18): the engine takes the whole effective lead route
// list (pairs.mjs resolveLeadRoutes) plus the per-pair leadTimeoutMs fuse, and
// hands both to createSwarmCoordinator, which walks the list on switchable
// upstream errors; a client abort never switches. Worker calls keep the
// single-route behavior.

import os from "node:os";
import path from "node:path";

import { SESSION_HEADERS, clientLabelFor } from "../client-codec.mjs";
import { createStreamWriter, deriveSessionKey } from "../session-bridge.mjs";
import { createSwarmCoordinator } from "../swarm.mjs";
import { loadPrompts } from "../prompts.mjs";
import { createGatewayStore } from "../store.mjs";
import { DEFAULT_WORKFLOW, WORKFLOWS, resolveModelOutputLimit, swarmDataDir, normalizeWorkflowOptions, resolveLeadTimeoutMs } from "./pairs.mjs";
import { createMagpieCallLlm, resolveMagpieRoute } from "./routes.mjs";
import { defaultReceiptFile, receiptFilename, writeReceiptForTask } from "./receipts.mjs";

/** The plugin's own data dir; M4 asserts it never equals the legacy one. */
export const PLUGIN_DATA_DIRNAME = ".magpie-swarm";
export const PLUGIN_DB_NAME = "gateway-swarm.db";

/** `${SWARM_MAGPIE_DATA_DIR}` or ~/.magpie-swarm, resolved per call. */
export function pluginDataDir(env = process.env) {
  const explicit = String(env?.SWARM_MAGPIE_DATA_DIR ?? "").trim();
  if (explicit) return path.resolve(explicit);
  const home = String(env?.USERPROFILE ?? "").trim() || os.homedir();
  return swarmDataDir(home);
}

/** The plugin database file; under ~/.magpie-swarm/ unless overridden. */
export function pluginDbFile(env = process.env) {
  return path.join(pluginDataDir(env), PLUGIN_DB_NAME);
}

/** Sample directory (kept beside the DB; the plugin does not write samples). */
export function pluginSamplesDir(env = process.env) {
  return path.join(pluginDataDir(env), "gateway-samples");
}

/**
 * Read one header case-insensitively from a Headers instance, a plain object
 * or a raw [name, value] array.
 */
export function headerValue(headers, name) {
  if (!headers) return "";
  const wanted = String(name).toLowerCase();
  if (typeof headers.get === "function") {
    const value = headers.get(name);
    return typeof value === "string" ? value.trim() : "";
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (Array.isArray(pair) && String(pair[0]).toLowerCase() === wanted) return String(pair[1] ?? "").trim();
    }
    return "";
  }
  if (typeof headers === "object") {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === wanted) return String(value ?? "").trim();
    }
  }
  return "";
}

/**
 * Session-key precedence (client-codec P1-5): every session header maps into
 * the shared hdr: space — x-magpie-session first (unchanged), then
 * x-swarm-session, x-session-id, x-client-session — then
 * metadata.session_id/user_id, the OpenAI `user` field, and the digest of
 * system + first user text. `onSource` (optional) is told which source won.
 */
export function resolveSessionKey({ headers, body, onSource } = {}) {
  for (const name of SESSION_HEADERS) {
    const value = headerValue(headers, name);
    if (value) {
      onSource?.(name);
      return `hdr:${value}`;
    }
  }
  const key = deriveSessionKey(body ?? {});
  onSource?.(key.startsWith("meta:") ? "metadata" : key.startsWith("usr:") ? "user" : "digest");
  return key;
}

/**
 * The Lead-facing client label for this request: the x-swarm-client header
 * (a real name, not a bare dialect token), else the pair's clientLabel, else
 * a dialect default ("Anthropic" / "客户端" openai).
 */
export function resolveClientLabel({ headers, pair, dialect } = {}) {
  return clientLabelFor({ headers, pair, dialect });
}

const PING_FRAME = `event: ping\ndata: ${JSON.stringify({ type: "ping" })}\n\n`;
/** Default keepalive period for an active SSE response (contract §5). */
export const SSE_PING_INTERVAL_MS = 15_000;

function errorFrame(raw) {
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  const error = parsed && typeof parsed === "object" ? parsed.error : null;
  const type =
    typeof error?.type === "string" && error.type
      ? error.type
      : typeof parsed?.type === "string" && parsed.type !== "error"
        ? parsed.type
        : "api_error";
  const message =
    typeof error?.message === "string" && error.message
      ? error.message
      : typeof error === "string" && error
        ? error
        : typeof parsed?.message === "string" && parsed.message
          ? parsed.message
          : "Swarm 插件错误";
  return `event: error\ndata: ${JSON.stringify({ type: "error", error: { type, message } })}\n\n`;
}

/**
 * A Node-res-shaped sink over a ReadableStream. Writes are buffered until
 * activate(), which prepends the `event: ping` frame so a long turn produces a
 * first byte as soon as the response commits. Once active, normal chunks flow
 * straight through. `onFirstWrite` fires once when the first body bytes arrive
 * (or a JSON error body is written), letting respond() hold the HTTP status
 * open until an outcome is known.
 *
 * A non-SSE JSON error (coordinator.respondError) written while active is
 * translated into an `event: error` frame instead of being spliced raw into
 * the SSE body. The frame is built ONLY from that JSON error body, never from
 * earlier buffered SSE chunks.
 */
export function createSseSink({ pingIntervalMs = SSE_PING_INTERVAL_MS, onFirstWrite, retainBytes = true } = {}) {
  const encoder = new TextEncoder();
  let controller = null;
  let active = false;
  let closed = false;
  let closedBeforeActivate = false;
  let jsonError = false;
  let jsonErrorBody = "";
  let firstWriteSeen = false;
  let pingTimer = null;
  const buffered = [];
  const stopPing = () => {
    if (!pingTimer) return;
    clearInterval(pingTimer);
    pingTimer = null;
  };

  const stream = new ReadableStream({
    start(next) {
      controller = next;
    },
    cancel() {
      sink.destroyed = true;
      close();
    },
  });

  function close() {
    if (closed) return;
    closed = true;
    stopPing();
    try {
      controller?.close();
    } catch {
      // Already closed or errored by the consumer.
    }
  }

  const enqueue = (bytes) => {
    if (closed) return false;
    try {
      controller?.enqueue(bytes);
      return true;
    } catch {
      close();
      return false;
    }
  };

  const sink = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    status: null,
    headers: null,
    chunks: [],
    bytes: 0,
    writeHead(status, headers = {}) {
      // A destroyed, ended or closed response has no writable headers left;
      // recording them would fabricate a response for an aborted request.
      if (this.destroyed || this.writableEnded || closed) return;
      const nextStatus = Number.isInteger(status) ? status : 200;
      const nextHeaders = headers && typeof headers === "object" ? headers : {};
      const contentType = String(nextHeaders["content-type"] ?? nextHeaders["Content-Type"] ?? "");
      const nextJsonError = nextStatus >= 400 && contentType.includes("application/json");
      if (this.headersSent) {
        // Status/headers are already committed. A late JSON error head must
        // not rewrite them nor splice raw JSON into the SSE body: switch the
        // remaining body to a safe error frame built from that body alone.
        if (nextJsonError && !jsonError) {
          jsonError = true;
          jsonErrorBody = "";
        }
        return;
      }
      this.headersSent = true;
      this.status = nextStatus;
      this.headers = nextHeaders;
      if (nextJsonError) jsonError = true;
    },
    write(chunk) {
      if (this.destroyed || this.writableEnded || closed) return false;
      if (!firstWriteSeen) {
        firstWriteSeen = true;
        try {
          onFirstWrite?.();
        } catch {
          // The hook only signals respond(); it must never break a write.
        }
      }
      const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      const bytes = encoder.encode(text);
      this.bytes += bytes.length;
      if (jsonError) {
        jsonErrorBody += text;
        if (!active) this.chunks.push(text);
        return true;
      }
      if (active) {
        // Streaming: hand the chunk straight to the web stream. Retaining it in
        // this.chunks as well would grow without bound for the whole turn.
        enqueue(bytes);
      } else {
        // Before activate() the body is still buffered for text()/errorFrame().
        this.chunks.push(text);
        if (retainBytes) buffered.push(bytes);
      }
      return true;
    },
    end(chunk) {
      if (this.writableEnded || this.destroyed) return;
      if (chunk !== undefined && chunk !== null) this.write(chunk);
      this.writableEnded = true;
      if (active) {
        if (jsonError) enqueue(encoder.encode(errorFrame(jsonErrorBody)));
        close();
      } else {
        closedBeforeActivate = true;
      }
    },
    destroy() {
      this.destroyed = true;
      buffered.length = 0;
      close();
    },
  };

  return {
    sink,
    stream,
    text: () => sink.chunks.join(""),
    closed: () => closed,
    /** Turn the sink into an SSE producer: ping first, then buffered output. */
    activate() {
      if (active || closed) return;
      active = true;
      // An SSE response streams straight through after activate(); keeping the
      // pre-activate text copy in chunks[] would double-hold the whole body.
      // A JSON error body still relies on text(), so it is kept.
      if (!jsonError) sink.chunks.length = 0;
      enqueue(encoder.encode(PING_FRAME));
      for (const bytes of buffered.splice(0)) enqueue(bytes);
      if (closedBeforeActivate) {
        if (jsonError) enqueue(encoder.encode(errorFrame(jsonErrorBody)));
        close();
        return;
      }
      if (!jsonError && Number.isFinite(pingIntervalMs) && pingIntervalMs > 0) {
        pingTimer = setInterval(() => {
          if (closed || jsonError) return;
          if (!enqueue(encoder.encode(PING_FRAME))) stopPing();
        }, pingIntervalMs);
        // Keepalive must never keep the host process alive.
        pingTimer.unref?.();
      }
    },
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * options:
 *   leadModel / workerModel   fully-qualified Magpie model ids (required lead)
 *   leadModels                the effective lead route list, [primary, ...fallbacks]
 *                             (pairs.mjs resolveLeadRoutes); leadModel alone
 *                             means a single-route list
 *   leadTimeoutMs             (gone in 0.23.0) the per-call lead fuse is the
 *                             constant pairs.mjs resolveLeadTimeoutMs (180 s);
 *                             no engine or pair option overrides it anymore
 *   dataDir / dbFile          explicit data locations (tests, overrides)
 *   localUsageStats           opt in to local usage stats: usage/worker_calls/
 *                             receipts rows in SQLite, never sent anywhere
 *                             (default false; task/session persistence stays on)
 *   store                     injected gateway store (tests)
 *   callLlm                   injected LLM caller (tests)
 *   callMessages / fetchImpl  pass-through for routes.createMagpieCallLlm
 *   prompts / log / config    forwarded to createSwarmCoordinator (config carries
 *                             leadTools and workerTools — the engine never
 *                             rewrites it, so index.mjs is the single place pair
 *                             fields become coordinator config; Swarm reads both)
 */
export function createSwarmEngine(options = {}) {
  const requestedLeads = (Array.isArray(options.leadModels) ? options.leadModels : [])
    .map((id) => String(id ?? "").trim())
    .filter(Boolean);
  // Dedupe here as well as in resolveLeadRoutes: an engine caller that passes
  // leadModels directly could otherwise hand the coordinator two routes for
  // the same model, and its identity-based sticky filter would dial both in one
  // step.
  const leadModels = [...new Set(requestedLeads)];
  if (!options.leadModel && !leadModels.length) {
    throw new Error(
      "Swarm 插件未配置 Lead：请在 Magpie 的 Swarm 面板为该组合选择 Lead 模型（provider/model 全限定 id）",
    );
  }
  const primaryLeadModel = leadModels[0] ?? options.leadModel;
  // 0.26.0: Swarm-only. The lead slot is the Coordinator, the worker slot is
  // the default Worker model. The workflow field stays in options.pairs as the
  // mode identity ("swarm").
  const requestedWorkflow =
    options.workflow === undefined || options.workflow === null
      ? DEFAULT_WORKFLOW
      : typeof options.workflow === "string"
        ? options.workflow.trim() || DEFAULT_WORKFLOW
        : options.workflow;
  if (!WORKFLOWS.includes(requestedWorkflow)) {
    throw new Error(
      `Swarm 插件 workflow 不合法：${JSON.stringify(options.workflow ?? null)}（只支持 ${WORKFLOWS.join("/")}）`,
    );
  }
  const workflow = requestedWorkflow;
  // The producing combo's derived call-id suffix (the pair id, e.g.
  // "kimi-k3+flash"), carried into the latest-run receipt so the panel can
  // name the combination that produced it.
  const comboId = typeof options.comboId === "string" ? options.comboId.trim() || null : null;
  const workflowOptions = normalizeWorkflowOptions(workflow, options.workflowOptions);
  const leadRoute = resolveMagpieRoute(primaryLeadModel, { role: "lead" });
  // Every route in the list gets the self-loop sentinel again at resolution
  // (and once more per outbound write). Duplicates never reach this point:
  // resolveLeadRoutes and the Set above both remove them.
  const leadRoutes = (leadModels.length ? leadModels : [primaryLeadModel]).map((modelId) =>
    resolveMagpieRoute(modelId, { role: "lead" }),
  );
  const leadTimeoutMs = resolveLeadTimeoutMs();
  const workerRoute = resolveMagpieRoute(options.workerModel ?? primaryLeadModel, { role: "worker" });
  const verifierModelId = String(options.verifierModel ?? workflowOptions.verifierModel ?? "").trim();
  const verifierRoute = verifierModelId
    ? resolveMagpieRoute(verifierModelId, { role: "verifier" })
    : workerRoute;
  const env = options.env ?? process.env;
  const dataDir = options.dataDir ? path.resolve(options.dataDir) : pluginDataDir(env);
  const dbFile = options.dbFile ? path.resolve(options.dbFile) : path.join(dataDir, PLUGIN_DB_NAME);
  const store =
    options.store ??
    createGatewayStore({
      file: dbFile,
      // Local usage stats (usage / worker_calls / receipts) are off by default;
      // task and session persistence remains active in the same database.
      localUsageStats: options.localUsageStats === true,
      // Store operational warnings (schema_version mismatch, retention sweep
      // failures) ride the host [swarm] log when the plugin host gave one;
      // without it the store keeps its console.warn fallback.
      ...(typeof options.log === "function" ? { log: options.log } : {}),
    });
  // A throw anywhere in the construction below (bad prompts, a failing
  // swarmFactory) must not leak a SELF-BUILT store's SQLite handle: callers
  // only ever close engines they received, so the engine closes the store it
  // opened here and rethrows unchanged. An injected options.store belongs to
  // the caller and stays open.
  let log;
  let receiptFileFor;
  let coordinator;
  try {
    const prompts = options.prompts ?? loadPrompts();
    const callLlm =
      options.callLlm ?? createMagpieCallLlm({ callMessages: options.callMessages, fetchImpl: options.fetchImpl });
    log = typeof options.log === "function" ? options.log : () => {};

    // Per-role output budgets from the model catalog (or an injected resolver):
    // the coordinator receives the resolved numbers through config and the
    // resolver itself so a per-worker workerModel override can use its own
    // model's window.
    const catalog = options.catalog ?? null;
    const resolveOutputLimitForRoute =
      typeof options.resolveOutputLimit === "function"
        ? (modelId) => {
            try {
              const numeric = Number(options.resolveOutputLimit(modelId));
              return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : null;
            } catch {
              return null;
            }
          }
        : (modelId) => resolveModelOutputLimit(modelId, { catalog });
    const workerRoleLimit = resolveOutputLimitForRoute(workerRoute.modelId);
    const verifierRoleLimit = resolveOutputLimitForRoute(verifierRoute.modelId);
    const baseConfig = options.config && typeof options.config === "object" ? options.config : {};
    const coordinatorConfig = {
      ...baseConfig,
      ...(baseConfig.workerMaxTokens === undefined && workerRoleLimit !== null
        ? { workerMaxTokens: workerRoleLimit }
        : {}),
      ...(baseConfig.verifierMaxTokens === undefined && verifierRoleLimit !== null
        ? { verifierMaxTokens: verifierRoleLimit }
        : {}),
    };

    /**
     * Where this engine's latest-run receipt lands: `.generated/receipt-<mode>.js`
     * beside the panel by default; optional overrides for tests/deployments
     * (options.receiptFile string or function(mode), options.receiptsDir).
     * options.receipts === false turns the snapshot off entirely.
     */
    receiptFileFor = (mode) => {
      if (typeof options.receiptFile === "function") {
        const resolved = options.receiptFile(mode);
        if (typeof resolved === "string" && resolved) return resolved;
      } else if (typeof options.receiptFile === "string" && options.receiptFile) {
        return options.receiptFile;
      }
      if (typeof options.receiptsDir === "string" && options.receiptsDir) {
        return path.join(path.resolve(options.receiptsDir), receiptFilename(mode));
      }
      return defaultReceiptFile(mode);
    };

    // Swarm-only since 0.26.0. options.swarmFactory stays as the internal test seam.
    const makeCoordinator = options.swarmFactory ?? createSwarmCoordinator;
    coordinator = makeCoordinator({
      store,
      leadRoute,
      leadRoutes,
      leadTimeoutMs,
      workerRoute,
      verifierRoute,
      resolveRoute: (modelId, role = "worker") => resolveMagpieRoute(modelId, { role }),
      prompts,
      callLlm,
      streamWriter: createStreamWriter,
      config: coordinatorConfig,
      outputLimitForRoute: resolveOutputLimitForRoute,
      workflowOptions,
      log,
    });
  } catch (err) {
    if (!options.store) {
      try {
        store.close();
      } catch {
        // Best effort only: the construction error is the one worth surfacing.
      }
    }
    throw err;
  }

  function jsonResponse(sse, extraHeaders = {}) {
    const status = Number.isInteger(sse.sink.status) ? sse.sink.status : 200;
    const body = sse.text();
    const headers = new Headers();
    const source =
      sse.sink.headers && typeof sse.sink.headers === "object"
        ? sse.sink.headers
        : { "content-type": "application/json; charset=utf-8" };
    for (const [key, value] of Object.entries(source)) {
      if (key.toLowerCase() === "content-length") continue;
      if (value === undefined || value === null) continue;
      headers.set(key, String(value));
    }
    for (const [key, value] of Object.entries(extraHeaders)) {
      if (value === undefined || value === null) continue;
      headers.set(key, String(value));
    }
    if (!headers.has("content-type")) headers.set("content-type", "application/json; charset=utf-8");
    // Recompute from the actual body: a stale sink content-length (e.g. from
    // a head that was written before the body was dropped) would corrupt the
    // Response.
    headers.set("content-length", String(Buffer.byteLength(body)));
    return new Response(body, { status, headers });
  }

  const activeTurns = new Set();

  /**
   * Run one anthropic-messages turn and return the plugin-facing Response.
   *
   * stream:true  -> SSE Response (ping first, then the turn), committed when
   *                 the first body byte is written or the turn settles. Until
   *                 then the HTTP status stays open, so a pre-output refusal
   *                 reaches Magpie as a JSON error with its real status and
   *                 retry headers (Magpie's held-stream keepalive covers the
   *                 wait on the client side).
   * stream:false -> the coordinator's aggregated JSON body.
   * Errors before any SSE byte -> a JSON error Response with the real status.
   */
  async function respond({ body, sessionKey, signal, headers, dialect, clientLabel, onSettled } = {}) {
    const parsed = isPlainObject(body) ? body : {};
    const effectiveKey =
      typeof sessionKey === "string" && sessionKey.trim()
        ? sessionKey.trim()
        : resolveSessionKey({
            headers,
            body: parsed,
            onSource: (source) => log(`session key source: ${source}`),
          });
    let settledNotified = false;
    const notifySettled = () => {
      if (settledNotified) return;
      settledNotified = true;
      try {
        onSettled?.();
      } catch (err) {
        log(`onSettled failed: ${err?.message ?? err}`);
      }
    };
    const errorBody = (message, type = "api_error") =>
      JSON.stringify({ type: "error", error: { type, message } });
    const genericErrorMessage = "Swarm 插件内部错误";
    const genericErrorDetail = (err) => {
      const code = typeof err?.code === "string" && err.code.trim() ? err.code.trim() : null;
      return code
        ? `${genericErrorMessage}（code: ${code}，详见主机日志 [swarm] 前缀）`
        : `${genericErrorMessage}（详见主机日志 [swarm] 前缀）`;
    };
    const swarmSignalHeaders = () => {
      const out = {};
      try {
        const session = coordinator.session?.(effectiveKey);
        if (session?.pausedByStepLimit === true) out["x-swarm-turn"] = "paused";
        if (typeof session?.lastVerification === "string" && session.lastVerification) {
          out["x-swarm-verification"] = session.lastVerification;
        }
      } catch {
        // A coordinator without a session accessor: no turn signal headers.
      }
      return out;
    };
    const abortMessage = "请求已中止";
    /**
     * Latest-run receipt (best effort, after the turn settles): resolve THIS
     * turn's task through this engine's own session -> taskId relation (never
     * a global "newest task" guess, which would cross modes on a shared
     * sessionKey), project metadata only and atomically write the panel's
     * `.generated/receipt-<mode>.js`. Every failure is logged and swallowed:
     * a receipt must never affect the turn or its response.
     */
    const writeTurnReceipt = () => {
      if (options.receipts === false) return;
      let task = null;
      try {
        let taskId = null;
        try {
          const session = coordinator.session?.(effectiveKey);
          if (session && typeof session.taskId === "string" && session.taskId) taskId = session.taskId;
        } catch {
          // A coordinator without a session accessor: fall back below.
        }
        if (!taskId) {
          try {
            taskId = store.taskForSession?.(effectiveKey) ?? null;
          } catch {
            taskId = null;
          }
        }
        if (taskId && typeof store.getTask === "function") task = store.getTask(taskId);
      } catch (err) {
        log(`receipt ${workflow} task lookup failed: ${err?.message ?? err}`);
        return;
      }
      if (!task) return;
      writeReceiptForTask({ mode: workflow, task, file: receiptFileFor(workflow), comboId, fsImpl: options.receiptFs, log });
    };

    // A pre-aborted signal must never start a normal turn or produce a 200
    // empty body: answer with an explicit 499 JSON error without touching the
    // session (a queued/pre-aborted request must not abort another turn).
    if (signal?.aborted) {
      notifySettled();
      return new Response(errorBody(abortMessage), {
        status: 499,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }

    let markOutput;
    const output = new Promise((resolve) => {
      markOutput = resolve;
    });
    const sse = createSseSink({ onFirstWrite: markOutput, retainBytes: parsed.stream === true });
    let settled = false;
    const internalController = new AbortController();
    const turnSignal = signal
      ? typeof AbortSignal.any === "function"
        ? AbortSignal.any([signal, internalController.signal])
        : signal
      : internalController.signal;
    let abortHandled = false;
    let resolveAbortSettled;
    const abortSettled = new Promise((resolve) => {
      resolveAbortSettled = resolve;
    });
    let turnEntry = null;
    let turnStarted = false;

    const sinkContentType = () =>
      String(sse.sink.headers?.["content-type"] ?? sse.sink.headers?.["Content-Type"] ?? "");
    const finish = () => {
      if (settled) return;
      settled = true;
      if (!sse.sink.writableEnded && !sse.sink.destroyed) sse.sink.end();
    };
    const abortTurn = (reason = "client_aborted") => {
      if (abortHandled) return;
      abortHandled = true;
      try {
        if (turnStarted && !settled) {
          try {
            coordinator.abortSession?.(effectiveKey, reason);
          } catch (err) {
            log(`abortSession failed: ${err?.message ?? err}`);
          }
        }
        try {
          internalController.abort();
        } catch {
          // Already aborted or unsupported signal.
        }
        if (sse.sink.destroyed || sse.sink.writableEnded) return;
        if (sse.sink.headersSent) {
          if (!sinkContentType().includes("application/json")) {
            sse.sink.write(errorFrame(errorBody(abortMessage)));
          } else if (sse.sink.bytes === 0) {
            // A JSON head was committed before any body arrived: still finish
            // with a valid JSON error body rather than an empty one.
            sse.sink.write(errorBody(abortMessage));
          }
          sse.sink.end();
          return;
        }
        // Headers not committed yet: return an explicit 499 JSON error instead
        // of a 200 empty/truncated body.
        const payload = errorBody(abortMessage);
        sse.sink.writeHead(499, {
          "content-type": "application/json; charset=utf-8",
          "content-length": Buffer.byteLength(payload),
        });
        sse.sink.end(payload);
      } finally {
        resolveAbortSettled?.();
      }
    };
    const abortListener = () => abortTurn("client_aborted");
    if (signal && typeof signal.addEventListener === "function") {
      signal.addEventListener("abort", abortListener, { once: true });
    }

    turnEntry = {
      abort: (reason) => abortTurn(reason),
    };
    activeTurns.add(turnEntry);

    const turn = (async () => {
      try {
        await coordinator.handleTurn({
          parsed,
          sink: sse.sink,
          sessionKey: effectiveKey,
          signal: turnSignal,
          dialect,
          clientLabel,
          streamDeltas: parsed.stream === true,
          onStarted: () => {
            turnStarted = true;
          },
        });
      } catch (err) {
        log(`turn failed: ${err?.message ?? err}`);
        const detail = genericErrorDetail(err);
        if (!sse.sink.headersSent) {
          const payload = errorBody(detail);
          sse.sink.writeHead(500, { "content-type": "application/json; charset=utf-8" });
          sse.sink.end(payload);
        } else if (!sse.sink.writableEnded && !sse.sink.destroyed) {
          if (!sinkContentType().includes("application/json")) {
            // An SSE response that already committed bytes must not be
            // silently truncated: append an Anthropic-style error frame.
            sse.sink.write(errorFrame(errorBody(detail)));
          }
          finish();
        } else {
          finish();
        }
      } finally {
        finish();
        activeTurns.delete(turnEntry);
        try {
          signal?.removeEventListener?.("abort", abortListener);
        } catch {
          // A non-EventTarget signal is the caller's business.
        }
        writeTurnReceipt();
        notifySettled();
      }
    })();

    if (parsed.stream !== true) {
      await Promise.race([turn, abortSettled]);
      return jsonResponse(sse, swarmSignalHeaders());
    }

    // Hold the HTTP status until the turn produces its first body byte or
    // settles. Magpie's gateway runs its own held-stream keepalive beside each
    // streaming try (past keepHeldAfter), so waiting here loses no client
    // liveness while letting a pre-output refusal reach Magpie with the real
    // status and Retry-After / X-Should-Retry headers (#10269).
    await Promise.race([turn, output]);
    const contentType = sinkContentType();
    if (sse.sink.headersSent && contentType.includes("application/json")) {
      // respondError writes head + body synchronously; finish the turn so
      // text() holds the complete error payload before snapshotting it. An
      // abort path already committed its JSON body, so never wait on a turn
      // that may ignore its signal.
      await Promise.race([turn, abortSettled]);
      return jsonResponse(sse, swarmSignalHeaders());
    }
    if (settled && contentType.includes("application/json")) return jsonResponse(sse, swarmSignalHeaders());

    sse.activate();
    return new Response(sse.stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        ...swarmSignalHeaders(),
      },
    });
  }

  function abortActive(reason = "plugin_disposed") {
    for (const entry of [...activeTurns]) {
      try {
        entry.abort(reason);
      } catch (err) {
        log(`abort active failed: ${err?.message ?? err}`);
      }
    }
  }

  return {
    leadRoute,
    leadRoutes,
    leadTimeoutMs,
    workerRoute,
    verifierRoute,
    workflow,
    workflowOptions,
    dataDir,
    dbFile,
    samplesDir: options.samplesDir ?? path.join(dataDir, "gateway-samples"),
    store,
    coordinator,
    respond,
    abortActive,
    close() {
      // Both halves always get their close attempt: a throwing coordinator
      // close must not leave the store (SQLite handle) open. The first error is
      // logged and surfaced after both attempts; callers (index dispose /
      // retire) catch it per engine.
      let failure = null;
      try {
        coordinator.close();
      } catch (err) {
        failure = err;
        log(`coordinator close failed: ${err?.message ?? err}`);
      }
      try {
        store.close();
      } catch (err) {
        if (!failure) failure = err;
        log(`store close failed: ${err?.message ?? err}`);
      }
      if (failure) throw failure;
    },
  };
}
