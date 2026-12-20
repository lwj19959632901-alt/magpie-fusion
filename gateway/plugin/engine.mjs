// gateway/plugin/engine.mjs — the assembly layer between the Magpie plugin
// surface (index.mjs) and the existing Fusion gateway engine.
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
//      ~/.magpie-fusion/ (FUSION_MAGPIE_DATA_DIR overrides). The path is
//      computed at call time (ESM hoisting makes a late process.env write
//      useless).
//
// Abort: init.signal is threaded into handleTurn -> the LLM calls, and an
// abort listener runs coordinator.abortSession(sessionKey) so the suspended
// Worker and its pending tool_use map are dropped instead of waiting for the
// 600000 ms fuse.
//
// Lead failover (2026-11-18): the engine takes the whole effective lead route
// list (the pair's own lead first, then its fallbacks — pairs.mjs
// resolveLeadRoutes) plus the per-pair leadTimeoutMs fuse, and hands both to
// createCoordinator. driveLead walks the list on switchable upstream errors;
// a client abort never switches. Worker calls keep the single-route behavior.

import os from "node:os";
import path from "node:path";

import { SESSION_HEADERS, clientLabelFor } from "../client-codec.mjs";
import { createAdvisorCoordinator } from "../advisor.mjs";
import { createCoordinator } from "../coordinator.mjs";
import { createStreamWriter, deriveSessionKey } from "../session-bridge.mjs";
import { createSwarmCoordinator } from "../swarm.mjs";
import { loadPrompts } from "../prompts.mjs";
import { createGatewayStore } from "../store.mjs";
import {
  DEFAULT_WORKFLOW,
  WORKFLOWS,
  fusionDataDir,
  normalizeWorkflowOptions,
  resolveLeadTimeoutMs,
} from "./pairs.mjs";
import { createMagpieCallLlm, resolveMagpieRoute } from "./routes.mjs";

/** The plugin's own data dir; M4 asserts it never equals the legacy one. */
export const PLUGIN_DATA_DIRNAME = ".magpie-fusion";
export const PLUGIN_DB_NAME = "gateway-fusion.db";

/** `${FUSION_MAGPIE_DATA_DIR}` or ~/.magpie-fusion, resolved per call. */
export function pluginDataDir(env = process.env) {
  const explicit = String(env?.FUSION_MAGPIE_DATA_DIR ?? "").trim();
  if (explicit) return path.resolve(explicit);
  const home = String(env?.USERPROFILE ?? "").trim() || os.homedir();
  return fusionDataDir(home);
}

/** The plugin database file; under ~/.magpie-fusion/ unless overridden. */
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
 * x-fusion-session, x-session-id, x-client-session — then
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
 * The Lead-facing client label for this request: the x-fusion-client header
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
  const error = parsed?.error ?? {};
  return `event: error\ndata: ${JSON.stringify({
    type: "error",
    error: { type: typeof error.type === "string" ? error.type : "api_error", message: String(error.message ?? raw ?? "Fusion 插件错误") },
  })}\n\n`;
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
 * the SSE body.
 */
export function createSseSink({ pingIntervalMs = SSE_PING_INTERVAL_MS, onFirstWrite } = {}) {
  const encoder = new TextEncoder();
  let controller = null;
  let active = false;
  let closed = false;
  let closedBeforeActivate = false;
  let jsonError = false;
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

  const sink = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    status: null,
    headers: null,
    chunks: [],
    bytes: 0,
    writeHead(status, headers = {}) {
      this.headersSent = true;
      this.status = Number.isInteger(status) ? status : 200;
      this.headers = headers && typeof headers === "object" ? headers : {};
      const contentType = String(this.headers["content-type"] ?? this.headers["Content-Type"] ?? "");
      if (this.status >= 400 && contentType.includes("application/json")) jsonError = true;
    },
    write(chunk) {
      if (this.destroyed || this.writableEnded) return false;
      if (!firstWriteSeen) {
        firstWriteSeen = true;
        try {
          onFirstWrite?.();
        } catch {
          // The hook only signals respond(); it must never break a write.
        }
      }
      const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      this.bytes += Buffer.byteLength(text);
      const bytes = encoder.encode(text);
      if (active && !jsonError) {
        // Streaming: hand the chunk straight to the web stream. Retaining it in
        // this.chunks as well would grow without bound for the whole turn.
        controller?.enqueue(bytes);
      } else {
        // Before activate() the body is still buffered for text()/errorFrame().
        this.chunks.push(text);
        buffered.push(bytes);
      }
      return true;
    },
    end(chunk) {
      if (this.writableEnded || this.destroyed) return;
      if (chunk !== undefined && chunk !== null) this.write(chunk);
      this.writableEnded = true;
      if (active) {
        if (jsonError) controller?.enqueue(encoder.encode(errorFrame(this.chunks.join(""))));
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
      controller?.enqueue(encoder.encode(PING_FRAME));
      if (jsonError) buffered.length = 0;
      else for (const bytes of buffered.splice(0)) controller?.enqueue(bytes);
      if (closedBeforeActivate) {
        close();
        return;
      }
      if (!jsonError && Number.isFinite(pingIntervalMs) && pingIntervalMs > 0) {
        pingTimer = setInterval(() => {
          if (closed || jsonError) return;
          try {
            controller?.enqueue(encoder.encode(PING_FRAME));
          } catch {
            stopPing();
          }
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
 *   leadTimeoutMs             per-call fuse for lead calls (default: the
 *                             180 s pair default, clamped 5000-600000)
 *   dataDir / dbFile          explicit data locations (tests, overrides)
 *   store                     injected gateway store (tests)
 *   callLlm                   injected LLM caller (tests)
 *   callMessages / fetchImpl  pass-through for routes.createMagpieCallLlm
 *   prompts / log / config    forwarded to createCoordinator (config carries
 *                             maxLeadSteps, leadTools, workerTools, imageForward,
 *                             leadCooldownMs and leadContextBudgetBytes — the
 *                             engine never rewrites it, so index.mjs is the
 *                             single place pair fields become coordinator config)
 */
export function createFusionEngine(options = {}) {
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
      "Fusion 插件未配置 leadModel：请在 magpie 插件设置里填全限定模型 id（如 dumate/kimi-k31）",
    );
  }
  const primaryLeadModel = leadModels[0] ?? options.leadModel;
  // 0.15 workflow selection: Fusion (Lead + Worker), Swarm (Coordinator +
  // named workers) or Advisor (Main + tool-less advisor). The slot mapping is
  // shared across workflows: lead slot -> Lead / Coordinator / Main, worker
  // slot -> Worker / default Swarm worker / Advisor.
  const requestedWorkflow =
    options.workflow === undefined || options.workflow === null
      ? DEFAULT_WORKFLOW
      : typeof options.workflow === "string"
        ? options.workflow.trim() || DEFAULT_WORKFLOW
        : options.workflow;
  if (!WORKFLOWS.includes(requestedWorkflow)) {
    throw new Error(
      `Fusion 插件 workflow 不合法：${JSON.stringify(options.workflow ?? null)}（只支持 ${WORKFLOWS.join("/")}）`,
    );
  }
  const workflow = requestedWorkflow;
  const workflowOptions = normalizeWorkflowOptions(workflow, options.workflowOptions);
  const leadRoute = resolveMagpieRoute(primaryLeadModel, { role: "lead" });
  // Every route in the list gets the self-loop sentinel again at resolution
  // (and once more per outbound write). Duplicates never reach this point:
  // resolveLeadRoutes and the Set above both remove them.
  const leadRoutes = (leadModels.length ? leadModels : [primaryLeadModel]).map((modelId) =>
    resolveMagpieRoute(modelId, { role: "lead" }),
  );
  const leadTimeoutMs = resolveLeadTimeoutMs({ leadTimeoutMs: options.leadTimeoutMs });
  const workerRole = workflow === "advisor" ? "advisor" : "worker";
  const workerRoute = resolveMagpieRoute(options.workerModel ?? primaryLeadModel, { role: workerRole });
  const verifierModelId =
    workflow === "swarm" ? String(options.verifierModel ?? workflowOptions.verifierModel ?? "").trim() : "";
  const verifierRoute = verifierModelId
    ? resolveMagpieRoute(verifierModelId, { role: "verifier" })
    : workerRoute;
  const env = options.env ?? process.env;
  const dataDir = options.dataDir ? path.resolve(options.dataDir) : pluginDataDir(env);
  const dbFile = options.dbFile ? path.resolve(options.dbFile) : path.join(dataDir, PLUGIN_DB_NAME);
  const store = options.store ?? createGatewayStore({ file: dbFile });
  const prompts = options.prompts ?? loadPrompts();
  const callLlm =
    options.callLlm ?? createMagpieCallLlm({ callMessages: options.callMessages, fetchImpl: options.fetchImpl });
  const log = typeof options.log === "function" ? options.log : () => {};

  // Factory seams are internal test hooks; production dispatches on workflow
  // to the real coordinator (fusion -> createCoordinator, advisor ->
  // createAdvisorCoordinator, swarm -> createSwarmCoordinator). All three
  // receive the same public option surface, including the self-loop-checked
  // routes and resolveRoute for per-worker model overrides.
  const makeCoordinator =
    workflow === "advisor"
      ? options.advisorFactory ?? createAdvisorCoordinator
      : workflow === "swarm"
        ? options.swarmFactory ?? createSwarmCoordinator
        : options.coordinatorFactory ?? createCoordinator;
  const coordinator = makeCoordinator({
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
    config: options.config,
    workflowOptions,
    log,
  });

  function jsonResponse(sse) {
    const status = Number.isInteger(sse.sink.status) ? sse.sink.status : 200;
    const headers = sse.sink.headers ?? { "content-type": "application/json; charset=utf-8" };
    return new Response(sse.text(), { status, headers });
  }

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
  async function respond({ body, sessionKey, signal, headers, dialect, clientLabel } = {}) {
    const parsed = isPlainObject(body) ? body : {};
    const effectiveKey =
      typeof sessionKey === "string" && sessionKey.trim()
        ? sessionKey.trim()
        : resolveSessionKey({
            headers,
            body: parsed,
            onSource: (source) => log(`session key source: ${source}`),
          });
    let markOutput;
    const output = new Promise((resolve) => {
      markOutput = resolve;
    });
    const sse = createSseSink({ onFirstWrite: markOutput });
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (!sse.sink.writableEnded && !sse.sink.destroyed) sse.sink.end();
    };

    const onAbort = () => {
      try {
        coordinator.abortSession(effectiveKey, "client_aborted");
      } catch (err) {
        log(`abortSession failed: ${err?.message ?? err}`);
      }
      sse.sink.destroy();
    };

    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }

    const turn = (async () => {
      try {
        await coordinator.handleTurn({
          parsed,
          sink: sse.sink,
          sessionKey: effectiveKey,
          signal,
          dialect,
          clientLabel,
          streamDeltas: parsed.stream === true,
        });
      } catch (err) {
        log(`turn failed: ${err?.message ?? err}`);
        if (!sse.sink.headersSent) {
          const payload = JSON.stringify({
            type: "error",
            error: { type: "api_error", message: `Fusion 插件内部错误：${err?.message ?? err}` },
          });
          sse.sink.writeHead(500, { "content-type": "application/json; charset=utf-8" });
          sse.sink.end(payload);
        } else {
          finish();
        }
      } finally {
        finish();
        try {
          signal?.removeEventListener?.("abort", onAbort);
        } catch {
          // A non-EventTarget signal is the caller's business.
        }
      }
    })();

    if (parsed.stream !== true) {
      await turn;
      return jsonResponse(sse);
    }

    // Hold the HTTP status until the turn produces its first body byte or
    // settles. Magpie's gateway runs its own held-stream keepalive beside each
    // streaming try (past keepHeldAfter), so waiting here loses no client
    // liveness while letting a pre-output refusal reach Magpie with the real
    // status and Retry-After / X-Should-Retry headers (#10269).
    await Promise.race([turn, output]);
    const contentType = String(sse.sink.headers?.["content-type"] ?? sse.sink.headers?.["Content-Type"] ?? "");
    if (sse.sink.headersSent && contentType.includes("application/json")) {
      // respondError writes head + body synchronously; finish the turn so
      // text() holds the complete error payload before snapshotting it.
      await turn;
      return jsonResponse(sse);
    }
    if (settled && contentType.includes("application/json")) return jsonResponse(sse);

    sse.activate();
    return new Response(sse.stream, {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
    });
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
