// gateway/plugin/routes.mjs — the outbound route layer for the Magpie plugin.
//
// Apache-2.0. Original to this repository.
//
// The standalone gateway (gateway/server.mjs, deprecated) resolves lead/worker
// routes from provider_config.json. Inside the Magpie plugin there is no
// provider_config.json: a route is one Magpie model reference — a
// fully-qualified model id such as "dumate/kimi-k31", a routing-group ref
// ("group/<id>" / "auto/<model>"), or the bare name/id Magpie's GroupFor
// accepts (e.g. "Opus anywhere" or "opus-anywhere"). Every outbound call goes
// back into the local Magpie gateway (MAGPIE_ADDR, default 127.0.0.1:3425),
// which fans it out to the owning provider, account and routing group.
//
// Two hard rules live here:
//   1. 🔴 self-loop sentinel — the provider segment of an outbound model id
//      (or a bare "swarm", or the legacy "weave"/"fusion") must never mean this plugin.
//      "swarm/auto" would route the request straight back into this plugin (infinite recursion),
//      for the Lead and the Worker alike. assertOutboundRoute() re-checks
//      right before every HTTP write.
//   2. outbound HTTP uses node:http, never globalThis.fetch: the Magpie host
//      patches global fetch to strip x-magpie-* headers and to proxy per
//      account, so the plugin's internal calls must bypass that layer.

import { AsyncLocalStorage } from "node:async_hooks";
import http from "node:http";

import { swarmError } from "../../src/paths.mjs";
import { callMessages } from "../llm.mjs";

/** The default local Magpie gateway; MAGPIE_ADDR overrides it at runtime. */
export const MAGPIE_BASE_URL = "http://127.0.0.1:3425";
/** Magpie's routing/session header, passed to plugin fetch and on to internal calls. */
export const MAGPIE_SESSION_HEADER = "x-magpie-session";
/** Loopback is keyless; Magpie accepts any value, this one is self-describing. */
export const MAGPIE_API_KEY = "magpie";
/** The provider segment that means "this plugin". */
export const SWARM_PROVIDER_SEGMENT = "swarm";
/** 0.21-0.26 provider id; still refused as a self-route. */
export const LEGACY_WEAVE_PROVIDER_SEGMENT = "weave";
/** Pre-0.21.0 provider id; still refused as a self-route. */
export const LEGACY_PROVIDER_SEGMENT = "fusion";
const SELF_PROVIDER_SEGMENTS = Object.freeze([
  SWARM_PROVIDER_SEGMENT,
  LEGACY_WEAVE_PROVIDER_SEGMENT,
  LEGACY_PROVIDER_SEGMENT,
]);

/**
 * The local gateway base URL from MAGPIE_ADDR. The host sets it to the
 * gateway's listener address ("host:port", loopback when the listener is on
 * every interface; hostAddr in magpie's internal/plugin/host.go). Empty,
 * unsupported (anything but http) or malformed values keep the default.
 */
export function resolveMagpieBaseUrl({ env = process.env } = {}) {
  const fallback = MAGPIE_BASE_URL;
  let raw = "";
  try {
    raw = typeof env?.MAGPIE_ADDR === "string" ? env.MAGPIE_ADDR.trim() : "";
  } catch {
    raw = "";
  }
  if (!raw) return fallback;
  // "https://..." and other schemes are not served by httpJsonFetch (node:http).
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) && !/^http:\/\//i.test(raw)) return fallback;
  // ":3499" is Go's all-interfaces short form; reach it on loopback.
  const addr = /^:\d{1,5}$/.test(raw) ? `127.0.0.1${raw}` : raw;
  const candidate = /^http:\/\//i.test(addr) ? addr : `http://${addr}`;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    return fallback;
  }
  if (url.protocol !== "http:" || url.username || url.password || url.search || url.hash) return fallback;
  if (url.pathname !== "/" && url.pathname !== "") return fallback;
  let hostname = url.hostname;
  if (!hostname || hostname === "0.0.0.0" || hostname === "[::]" || hostname === "::") hostname = "127.0.0.1";
  const host = hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname;
  return `http://${host}${url.port ? `:${url.port}` : ""}`;
}

const magpieSession = new AsyncLocalStorage();

/** The x-magpie-session carried by the provider request in progress, or "". */
export function currentMagpieSession() {
  return magpieSession.getStore()?.session ?? "";
}

/**
 * Run fn with the incoming x-magpie-session in async context. createMagpieCallLlm
 * reads it and forwards the header on internal Lead/Worker calls, so Magpie's
 * route trace, conversation affinity and session-based routing groups see them
 * under the client's session. No session named -> fn runs untouched.
 */
export function runWithMagpieSession(session, fn) {
  const value = typeof session === "string" ? session.trim() : "";
  if (!value) return fn();
  return magpieSession.run({ session: value }, fn);
}

function hasHeader(headers, wanted) {
  if (!headers) return false;
  const target = wanted.toLowerCase();
  if (typeof headers.get === "function") return headers.get(wanted) != null;
  if (Array.isArray(headers)) {
    return headers.some((pair) => Array.isArray(pair) && String(pair[0] ?? "").toLowerCase() === target);
  }
  if (typeof headers === "object") return Object.keys(headers).some((key) => key.toLowerCase() === target);
  return false;
}

function withMagpieSessionHeader(init, session) {
  if (!session || hasHeader(init?.headers, MAGPIE_SESSION_HEADER)) return init;
  if (typeof init?.headers?.set === "function") {
    const headers = new Headers(init.headers);
    headers.set(MAGPIE_SESSION_HEADER, session);
    return { ...init, headers };
  }
  return {
    ...init,
    headers: {
      ...(init?.headers && typeof init.headers === "object" ? init.headers : {}),
      [MAGPIE_SESSION_HEADER]: session,
    },
  };
}

/** The exact wording the plan requires in both the Lead and Worker refusals. */
export const SELF_ROUTE_MESSAGE = "lead/worker 不能指向 swarm 自身";

function nonEmpty(value) {
  return typeof value === "string" && value.trim() !== "";
}

/**
 * Split a Magpie model reference: a qualified id splits at the FIRST "/"
 * (provider ids never contain one, model ids may: "dm-auto-model/text.L0"),
 * while a bare reference has no provider segment. Magpie accepts a routing
 * group by its bare name/id ("Opus anywhere", "opus-anywhere") and a bare
 * model id, so those stay whole as `{ provider: "", model: raw, fullId: raw }`.
 * Slash forms with an empty side ("dumate/", "/x") are still invalid.
 */
export function splitMagpieModelId(modelId) {
  const raw = nonEmpty(modelId) ? modelId.trim() : "";
  if (!raw) {
    throw swarmError(
      "magpie_model_id_required",
      "lead/worker 必须是 Magpie 模型 id（provider/model 或路由组名，如 dumate/kimi-k31）",
      { got: modelId === null ? "null" : typeof modelId },
    );
  }
  const cut = raw.indexOf("/");
  if (cut < 0) return { provider: "", model: raw, fullId: raw };
  const provider = raw.slice(0, cut).trim();
  const model = raw.slice(cut + 1).trim();
  if (!provider || !model) {
    throw swarmError(
      "magpie_model_id_invalid",
      `lead/worker 必须是 provider/model 或路由组名（如 dumate/kimi-k31、opus-anywhere），收到 "${raw}"`,
      { got: raw },
    );
  }
  return { provider, model, fullId: `${provider}/${model}` };
}

const EFFORT_SUFFIX_PATTERN = /:(none|minimal|low|medium|high|xhigh|max|off)$/i;

/** Strip the suffix Magpie's askedAt() removes before provider lookup. */
function stripBareRouteSuffix(raw) {
  let value = raw.trim();
  if (value.endsWith("[1m]")) value = value.slice(0, -4).trim();
  return value.replace(EFFORT_SUFFIX_PATTERN, "").trim();
}

/**
 * 🔴 The self-loop sentinel. Throws when an outbound model reference names
 * this plugin: provider segment "swarm" (or legacy "weave" 0.21-0.26 /
 * pre-0.21.0 "fusion") or the bare reference itself (with any :<effort>/[1m]
 * suffix Magpie strips). role is only used to say which route was refused.
 */
export function assertNotSwarmRoute(modelId, { role = "lead" } = {}) {
  const { provider, fullId } = splitMagpieModelId(modelId);
  const segment = provider || stripBareRouteSuffix(fullId);
  if (SELF_PROVIDER_SEGMENTS.includes(segment.toLowerCase())) {
    throw swarmError("swarm_self_route", `${SELF_ROUTE_MESSAGE}（${role} 路由 ${modelId} 会以 swarm/<id> 回到本插件）`, {
      role,
      modelId,
    });
  }
  return { provider };
}

/**
 * Resolve a Magpie model reference into a coordinator route.
 *
 * `modelId` stays as Magpie's /v1/messages expects it on the wire —
 * "provider/model", "group/<id>", "auto/<model>", a routing group's bare
 * name/id, or a bare model id; `providerId` is only the receipt label.
 */
export function resolveMagpieRoute(modelId, { role = "lead", env = process.env } = {}) {
  assertNotSwarmRoute(modelId, { role });
  const { provider, model, fullId } = splitMagpieModelId(modelId);
  return {
    providerId: "magpie",
    modelId: fullId,
    provider,
    model: model,
    baseUrl: resolveMagpieBaseUrl({ env }),
    apiKey: MAGPIE_API_KEY,
    role,
  };
}

/**
 * 🔴 The self-loop sentinel. Called immediately before an outbound HTTP write:
 * `createMagpieCallLlm` wraps the transport in a closure that re-runs this on
 * EVERY fetchImpl call, so the buffered path and the `stream: true` path — which
 * both go through the same callMessages → fetchImpl chain — are covered by the
 * same assertion and neither can skip it.
 */
export function assertOutboundRoute(route, { role } = {}) {
  if (!route || typeof route !== "object") {
    throw swarmError("magpie_route_required", "出站调用缺少解析后的 magpie 路由", { route: route ?? null });
  }
  return assertNotSwarmRoute(route.modelId, { role: role ?? route.role ?? "lead" });
}

/**
 * A minimal fetch() replacement over node:http. callMessages (gateway/llm.mjs)
 * consumes ok/status/text(), and the raw response headers ride along as
 * `headers` so the gateway's Retry-After / X-Should-Retry contract survives
 * this transport hop (both buffered and streamed paths).
 *
 * `init.stream === true` (contract §2) resolves as soon as the RESPONSE HEADERS
 * arrive and adds `body`, the node:http IncomingMessage itself: an async
 * iterable of Buffers, so callMessages can dispatch each SSE frame the moment
 * it lands. `text()` stays available and still buffers the whole body (the
 * caller may not need it, and a response nobody reads must not leak a socket).
 * Every other init behaves exactly as before — no `body` field at all.
 */
export function httpJsonFetch(url, init = {}) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch (err) {
      reject(err);
      return;
    }
    const headers = init.headers && typeof init.headers === "object" ? init.headers : {};
    const signal = init.signal;
    // One long-lived request signal may back many LLM calls (a Worker loop can
    // issue dozens); remove this call's listener when it settles.
    const onAbort = () => req.destroy(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
    const cleanup = () => {
      try {
        signal?.removeEventListener?.("abort", onAbort);
      } catch {
        // A plain {aborted} object is the caller's business.
      }
    };
    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port || 80,
        path: `${target.pathname}${target.search}`,
        method: init.method ?? "POST",
        headers,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const ok = status >= 200 && status < 300;
        if (init.stream === true) {
          // Headers-first: the promise settles now, the body stays a stream.
          // The response's own error/end/close events only release this call's
          // abort listener and keep an UNREAD body's failure from taking the
          // process down; a reader still sees the failure through the async
          // iterator (adding an 'error' listener does not swallow it).
          const settle = () => cleanup();
          res.on("error", settle);
          res.on("end", settle);
          res.on("close", settle);
          const text = async () => {
            const chunks = [];
            try {
              for await (const chunk of res) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
              return Buffer.concat(chunks).toString("utf8");
            } catch (err) {
              // A body read that fails because the caller's signal fired is
              // that abort, not a transport fault to report as a second error.
              if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : err;
              throw err;
            }
          };
          resolve({ ok, status, headers: res.headers, text, body: res });
          return;
        }
        const chunks = [];
        res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on("end", () => {
          cleanup();
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ ok, status, headers: res.headers, text: async () => text });
        });
        res.on("error", (err) => {
          cleanup();
          reject(err);
        });
      },
    );
    req.on("error", (err) => {
      cleanup();
      reject(err);
    });
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    if (init.body !== undefined && init.body !== null) req.end(init.body);
    else req.end();
  });
}

/**
 * Build the callLlm the coordinator/worker loops use: assert the sentinel,
 * then run the unchanged non-streaming anthropic-messages semantics of
 * gateway/llm.mjs over node:http.
 *
 * 🔴 The sentinel runs TWICE per outbound call, on purpose: once when the
 * route is handed in, and once inside the transport wrapper immediately before
 * the HTTP write. The second one is what "before every HTTP write" means for
 * BOTH paths — the buffered body and the `stream: true` headers-first body go
 * through the same wrapper, so a streaming call can never skip it.
 */
export function createMagpieCallLlm(options = {}) {
  const call = options.callMessages ?? callMessages;
  const transport = options.fetchImpl ?? httpJsonFetch;
  return async function magpieCallLlm(request = {}) {
    assertOutboundRoute(request.route, { role: request.route?.role });
    const fetchImpl = (url, init = {}) => {
      assertOutboundRoute(request.route, { role: request.route?.role });
      return transport(url, withMagpieSessionHeader(init, currentMagpieSession()));
    };
    return call({ ...request, fetchImpl });
  };
}
