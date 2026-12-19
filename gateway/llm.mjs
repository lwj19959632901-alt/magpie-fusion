// gateway/llm.mjs — the internal non-streaming anthropic-messages caller used by
// the Lead and Worker loops.
//
// Apache-2.0. Original to this repository. Why non-streaming: the gateway has to
// inspect the complete content block list before it can decide whether a
// tool_use is a gateway-internal Fusion tool (executed server-side, never sent
// to the client) or a client tool (injected into the response). Token-level
// passthrough would require buffering the stream anyway, so v1 calls upstream
// with stream:false and synthesizes the client-facing SSE stream from the
// aggregated message (gateway/session-bridge.mjs writeAssistantStream). Recorded
// as a Stage 2 deviation in gateway/UPSTREAM.md / the port report.
//
// The configured baseURL already ends in /v1, so /messages is appended; one
// implementation for both dialects.

import { fusionError } from "../src/paths.mjs";

/** Per-call fuse; a hung upstream must not pin a session forever. */
export const DEFAULT_LLM_TIMEOUT_MS = 600_000;

/**
 * Upstream /messages URL from a provider baseUrl: a base ending in /v1 gets
 * "/messages" appended; a bare base gets "/v1/messages".
 */
export function upstreamMessagesUrl(baseUrl) {
  const base = String(baseUrl ?? "").trim().replace(/\/+$/, "");
  if (!base) throw fusionError("lead_route_invalid", "lead 路由的 baseUrl 为空", { baseUrl });
  return base.endsWith("/v1") ? `${base}/messages` : `${base}/v1/messages`;
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
}

/**
 * Degraded (soft-throttle) detection: the upstream answered HTTP 200 but the
 * aggregated message carries nothing the client can read — no text blocks —
 * while the stop reason is not tool_use, and either a thinking block is present
 * (the model spent its budget on reasoning and returned an empty body) or the
 * content array is empty outright. Both shapes mean "answered but effectively
 * empty", so the caller may treat the response as a switchable lead failure.
 * `textOf` semantics stay untouched: it keeps collecting only text blocks.
 */
function isDegradedContent(content, stopReason) {
  if (stopReason === "tool_use") return false;
  if (typeof content === "string") return !content.trim();
  if (!Array.isArray(content)) return true;
  const hasText = content.some((block) => block && block.type === "text" && typeof block.text === "string" && block.text);
  if (hasText) return false;
  if (!content.length) return true;
  return content.some((block) => block && block.type === "thinking");
}

/**
 * Call one anthropic-messages upstream and return the aggregated message.
 *
 * options:
 *   route      {baseUrl, apiKey, providerId, modelId} (providers.mjs route)
 *   messages   anthropic messages array
 *   system     string | blocks[] | undefined
 *   tools      anthropic tools array | undefined
 *   maxTokens  number | undefined
 *   temperature/topP  passthrough when the client sent them
 *   thinking    anthropic thinking object, passed through when well-formed
 *   signal     AbortSignal
 *   fetchImpl  injected for tests
 *   timeoutMs  per-call fuse (default DEFAULT_LLM_TIMEOUT_MS)
 *
 * Returns {message, text, toolUses, usage, stopReason, durationMs, request, degraded}.
 * Throws fusionError("llm_upstream_*") — never a bare Error, so the caller can
 * decide between "provider failure" and "gateway bug".
 * `degraded` is true when the upstream answered 200 but the message carries no
 * usable text (soft-throttle shapes like an empty thinking block or an empty
 * content array with a non-tool_use stop); the caller decides whether to treat
 * it as a switchable failure — it is NOT thrown from here.
 */
export async function callMessages(options = {}) {
  const route = options.route;
  if (!route || typeof route !== "object") {
    throw fusionError("llm_route_required", "callMessages requires a resolved provider route");
  }
  const url = upstreamMessagesUrl(route.baseUrl);
  const body = {
    model: route.modelId,
    messages: Array.isArray(options.messages) ? options.messages : [],
    max_tokens: Number.isFinite(options.maxTokens) && options.maxTokens > 0 ? Math.floor(options.maxTokens) : 8192,
    stream: false,
  };
  if (options.system !== undefined && options.system !== null && options.system !== "") body.system = options.system;
  if (Array.isArray(options.tools) && options.tools.length) body.tools = options.tools;
  if (Number.isFinite(options.temperature)) body.temperature = options.temperature;
  if (Number.isFinite(options.topP)) body.top_p = options.topP;
  if (options.thinking && typeof options.thinking === "object" && (options.thinking.type === "enabled" || options.thinking.type === "disabled")) body.thinking = options.thinking;

  const headers = {
    "content-type": "application/json",
    accept: "application/json",
    "anthropic-version": options.anthropicVersion || "2023-06-01",
    "x-api-key": typeof route.apiKey === "string" ? route.apiKey : "",
  };
  if (options.anthropicBeta) headers["anthropic-beta"] = options.anthropicBeta;

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw fusionError("llm_fetch_unavailable", "no fetch implementation available for the gateway LLM calls");
  }

  // Combine the caller's signal with a per-call fuse. The timer sets timedOut
  // BEFORE aborting so the catch below can tell the fuse from a client abort:
  // both surface as an abort inside fetch, but only the fuse is llm_timeout.
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_LLM_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(options.signal?.reason);
  if (options.signal) {
    if (options.signal.aborted) throw fusionError("llm_aborted", "LLM call aborted before it started");
    options.signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(fusionError("llm_timeout", `upstream did not answer within ${timeoutMs} ms`));
  }, timeoutMs);
  timer.unref?.();

  const startedMs = Date.now();
  let res;
  try {
    res = await fetchImpl(url, { method: "POST", headers, body: JSON.stringify(body), signal: controller.signal });
  } catch (err) {
    if (timedOut) {
      throw fusionError("llm_timeout", `upstream did not answer within ${timeoutMs} ms`, {
        provider: route.providerId,
        model: route.modelId,
        url,
        durationMs: timeoutMs,
      });
    }
    if (controller.signal.aborted) {
      throw fusionError("llm_aborted", `LLM call aborted: ${err?.message ?? err}`, { url });
    }
    throw fusionError("llm_upstream_unreachable", `${route.providerId}/${route.modelId} 不可达：${err?.message ?? err}`, {
      provider: route.providerId,
      model: route.modelId,
      url,
    });
  } finally {
    clearTimeout(timer);
    if (options.signal) options.signal.removeEventListener("abort", onAbort);
  }

  const durationMs = Date.now() - startedMs;
  const raw = await res.text().catch(() => "");
  if (!res.ok) {
    throw fusionError("llm_upstream_status", `${route.providerId}/${route.modelId} 返回 HTTP ${res.status}`, {
      status: res.status,
      provider: route.providerId,
      model: route.modelId,
      body: raw.slice(0, 2000),
      durationMs,
    });
  }
  let message;
  try {
    message = JSON.parse(raw);
  } catch (err) {
    throw fusionError("llm_upstream_invalid_json", `${route.providerId}/${route.modelId} 返回的不是 JSON：${err?.message ?? err}`, {
      provider: route.providerId,
      model: route.modelId,
      body: raw.slice(0, 2000),
    });
  }
  const content = Array.isArray(message.content) ? message.content : [];
  return {
    message,
    content,
    text: textOf(content),
    toolUses: content.filter((block) => block && block.type === "tool_use"),
    usage: message.usage ?? null,
    stopReason: message.stop_reason ?? null,
    degraded: isDegradedContent(message.content, message.stop_reason ?? null),
    durationMs,
    request: { provider: route.providerId, model: route.modelId, url },
  };
}
