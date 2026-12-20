// gateway/llm.mjs — the internal anthropic-messages caller used by the Lead and
// Worker loops.
//
// Apache-2.0. Original to this repository. Why non-streaming by default: the
// gateway has to inspect the complete content block list before it can decide
// whether a tool_use is a gateway-internal Fusion tool (executed server-side,
// never sent to the client) or a client tool (injected into the response).
// Token-level passthrough would require buffering the stream anyway, so the
// default calls upstream with stream:false and synthesizes the client-facing
// SSE stream from the aggregated message (gateway/session-bridge.mjs
// writeAssistantStream). Recorded as a Stage 2 deviation in gateway/UPSTREAM.md
// / the port report.
//
// 0.13.0 adds an OPT-IN streaming mode (`stream: true` + `onTextDelta`): the
// upstream anthropic SSE is parsed event by event so a caller that already
// holds an open client stream can forward text as it arrives, while the SAME
// aggregated message is still rebuilt and returned — callers never branch on
// the mode. Not passing `stream` keeps the buffered behavior byte-identical.
//
// The configured baseURL already ends in /v1, so /messages is appended; one
// implementation for both dialects.

import { fusionError } from "../src/paths.mjs";

/** Per-call fuse; a hung upstream must not pin a session forever. */
export const DEFAULT_LLM_TIMEOUT_MS = 600_000;

/**
 * The mid-stream failure code: the upstream SSE broke after the headers
 * arrived (connection drop, EOF without `message_stop`, unparsable event JSON,
 * an upstream `error` event). It is deliberately NOT one of the coordinator's
 * SWITCHABLE_LEAD_ERROR_CODES — text already handed to the client cannot be
 * taken back, so a mid-stream failure must never be retried on another route.
 */
export const LLM_UPSTREAM_STREAM_ERROR = "llm_upstream_stream_error";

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

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The three retry headers Magpie's gateway contract (and vendor SDKs) read. */
const GATEWAY_RETRY_HEADERS = Object.freeze(["retry-after", "retry-after-ms", "x-should-retry"]);

function responseHeader(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") {
    const value = headers.get(name);
    return typeof value === "string" ? value.trim() : "";
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (Array.isArray(pair) && String(pair[0] ?? "").toLowerCase() === name) return String(pair[1] ?? "").trim();
    }
    return "";
  }
  if (typeof headers === "object") {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() !== name) continue;
      if (Array.isArray(value)) return String(value[0] ?? "").trim();
      return String(value ?? "").trim();
    }
  }
  return "";
}

function retryAfterMsOf(value, nowMs) {
  const raw = String(value ?? "").trim();
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  const date = Date.parse(raw);
  if (!Number.isFinite(date)) return undefined;
  return Math.max(0, date - nowMs);
}

/**
 * Parse the local Magpie gateway's retry contract out of response headers:
 * `Retry-After` (seconds or HTTP-date), `Retry-After-Ms` (preferred, as the
 * vendor SDKs read it first) and `X-Should-Retry`. Returns {} when none is
 * present; otherwise { retryAfterMs?, shouldRetry?, retryHeaders } where
 * retryHeaders keeps only the whitelisted raw values for forwarding.
 */
export function gatewayRetryHints(headers, { nowMs = Date.now() } = {}) {
  const retryHeaders = {};
  for (const name of GATEWAY_RETRY_HEADERS) {
    const value = responseHeader(headers, name);
    if (value) retryHeaders[name] = value;
  }
  if (!Object.keys(retryHeaders).length) return {};
  const hints = { retryHeaders };
  const fromMs = Number(retryHeaders["retry-after-ms"]);
  if (retryHeaders["retry-after-ms"] !== undefined && Number.isFinite(fromMs) && fromMs >= 0) {
    hints.retryAfterMs = Math.ceil(fromMs);
  } else {
    const after = retryAfterMsOf(retryHeaders["retry-after"], nowMs);
    if (after !== undefined) hints.retryAfterMs = after;
  }
  const should = String(retryHeaders["x-should-retry"] ?? "").trim().toLowerCase();
  if (should === "false") hints.shouldRetry = false;
  else if (should === "true") hints.shouldRetry = true;
  return hints;
}

/**
 * The HTTP outcome a failed upstream call should present to its client: the
 * real upstream status when it is an HTTP error, else fallbackStatus, plus the
 * whitelisted retry headers (never arbitrary headers from another hop).
 */
export function gatewayErrorResponse(err, fallbackStatus = 502) {
  const details = isPlainObject(err?.details) ? err.details : {};
  const status =
    Number.isInteger(details.status) && details.status >= 400 && details.status <= 599 ? details.status : fallbackStatus;
  const headers = {};
  if (isPlainObject(details.retryHeaders)) {
    for (const name of GATEWAY_RETRY_HEADERS) {
      const value = responseHeader(details.retryHeaders, name);
      if (value) headers[name] = value;
    }
  }
  return { status, headers };
}

/** The one return shape both the buffered and the streaming path produce. */
function aggregateResult(message, { route, url, durationMs }) {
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

/**
 * Classify a failure that happened AFTER the response headers arrived.
 *
 * Precedence, in order:
 *   1. the fuse fired            -> llm_timeout  (same code/message as before)
 *   2. the caller aborted        -> llm_aborted
 *   3. an already classified error (the SSE parser's own stream error, or the
 *      caller's own onTextDelta throw)
 *   4. streaming                 -> llm_upstream_stream_error
 *   5. buffered                  -> llm_upstream_unreachable
 *
 * Point 5 is the fix for the old `res.text().catch(() => "")`: a network
 * body-read failure used to become an empty string and surface as
 * llm_upstream_invalid_json, i.e. "the upstream answered garbage" instead of
 * "the upstream could not be read".
 */
function classifyBodyFailure(err, { timedOut, aborted, streaming, route, url, timeoutMs }) {
  if (timedOut) {
    return fusionError("llm_timeout", `upstream did not answer within ${timeoutMs} ms`, {
      provider: route.providerId,
      model: route.modelId,
      url,
      durationMs: timeoutMs,
    });
  }
  if (aborted) {
    return fusionError("llm_aborted", `LLM call aborted: ${err?.message ?? err}`, { url });
  }
  // A throwing onTextDelta is the CALLER's own error (a dead client sink, a
  // bug in the writer): hand it back untouched instead of dressing it up as an
  // upstream failure the failover logic would then try to route around.
  if (err?.fusionCallerError === true) return err.cause ?? err;
  if (err && typeof err.code === "string" && err.name === "FusionError") return err;
  if (streaming) return streamFailure(route, url, String(err?.message ?? err));
  return fusionError("llm_upstream_unreachable", `${route.providerId}/${route.modelId} 不可达：${err?.message ?? err}`, {
    provider: route.providerId,
    model: route.modelId,
    url,
  });
}

function streamFailure(route, url, reason, extra) {
  return fusionError(LLM_UPSTREAM_STREAM_ERROR, `${route.providerId}/${route.modelId} 流式响应中途失败：${reason}`, {
    provider: route.providerId,
    model: route.modelId,
    url,
    ...(extra ?? {}),
  });
}

// ---------------------------------------------------------------------------
// anthropic SSE (stream:true)
// ---------------------------------------------------------------------------

/**
 * One SSE frame -> `{ name, data }`, or null for a frame that carries no
 * usable payload (a `: keepalive` comment, a bare `event:` line, an empty
 * `data:`). An unparsable payload is a mid-stream failure, never a silently
 * skipped frame: a truncated event would otherwise be read as a shorter answer.
 *
 * The `event:` LINE is the primary source of the event name — several real
 * upstreams (dumate / opencode-go / minimax-code) send a `message_start`
 * payload with no top-level `type` at all — and `data.type` is only the
 * fallback (contract §9.1).
 */
function parseSseFrame(frame, route, url) {
  let name = null;
  const data = [];
  for (const line of String(frame).split("\n")) {
    if (!line || line.startsWith(":")) continue; // comment / keepalive line
    if (line.startsWith("event:")) {
      const value = line.slice(6).trim();
      if (value) name = value;
      continue;
    }
    if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
  }
  const payload = data.join("\n");
  if (!payload.trim()) return null;
  let parsed;
  try {
    parsed = JSON.parse(payload);
  } catch (err) {
    throw streamFailure(route, url, `事件 JSON 解析失败：${err?.message ?? err}`, { frame: String(frame).slice(0, 2000) });
  }
  return { name, data: parsed };
}

/** The structural events; a known name with a non-object payload is a broken frame. */
const STRUCTURAL_EVENTS = new Set([
  "message_start",
  "content_block_start",
  "content_block_delta",
  "content_block_stop",
  "message_delta",
  "message_stop",
  "error",
]);

/**
 * Rebuild one aggregated anthropic message out of the streamed events.
 *
 * Everything the buffered path reads off a complete message is reconstructed
 * here: `message_start` seeds the envelope and the input usage, each
 * `content_block_start|delta|stop` triple rebuilds one content block (text,
 * tool_use with the concatenated `input_json_delta`, thinking with its
 * `signature`, redacted_thinking verbatim), `message_delta` carries the stop
 * reason and the FINAL usage, `message_stop` is the only proof the stream was
 * complete.
 */
function createStreamState({ route, url, onTextDelta }) {
  const blocks = new Map();
  let message = null;
  let usage = null;
  let done = false;

  const fail = (reason, extra) => streamFailure(route, url, reason, extra);

  function emitTextDelta(text) {
    if (!onTextDelta) return;
    try {
      onTextDelta(text);
    } catch (err) {
      const wrapped = new Error(String(err?.message ?? err), { cause: err });
      wrapped.fusionCallerError = true;
      throw wrapped;
    }
  }

  /**
   * Event name: the SSE `event:` line first, then `data.type`, and only when
   * BOTH are absent the payload's own shape.
   *
   * The shape fallback exists so a frame that carries content is never dropped
   * silently (an unknown EVENT is skipped, an unnamed content frame must not
   * be): `message` only before the envelope is known (a later one would reset
   * it), `content_block` / `delta`+index / `delta`+usage for the block and
   * message deltas.
   */
  function resolveName(sseName, data) {
    if (sseName) return sseName;
    if (!isPlainObject(data)) return null;
    if (typeof data.type === "string" && data.type) return data.type;
    if (!message && isPlainObject(data.message)) return "message_start";
    if (isPlainObject(data.content_block)) return "content_block_start";
    if (isPlainObject(data.delta)) {
      // A delta that carries an index key IS a block delta; a malformed index
      // must then fail loudly there rather than be misread as a message delta
      // and silently dropped.
      return "index" in data ? "content_block_delta" : "message_delta";
    }
    if (isPlainObject(data.usage)) return "message_delta";
    return null;
  }

  function entryFor(index, event) {
    // A block frame without an index would key every such frame on `undefined`
    // and silently merge two blocks into one; refuse it instead.
    if (!Number.isInteger(index)) throw fail(`${event} 缺少内容块 index`);
    const entry = blocks.get(index);
    if (!entry) throw fail(`${event} 指向未开启的内容块 ${index}`);
    return entry;
  }

  function finalizeBlock(entry) {
    if (entry.partial !== "") {
      try {
        entry.block.input = JSON.parse(entry.partial);
      } catch (err) {
        throw fail(`tool_use 入参 JSON 解析失败：${err?.message ?? err}`, { partial: entry.partial.slice(0, 2000) });
      }
      entry.partial = "";
    }
    return entry.block;
  }

  function handle(sseName, data) {
    const name = resolveName(sseName, data);
    // Unknown events, ping frames and non-events are skipped, never errors
    // (contract §9.2): a future event type must not break a live turn.
    if (!name) return;
    if (!isPlainObject(data)) {
      if (STRUCTURAL_EVENTS.has(name)) throw fail(`${name} 事件的 data 不是对象`);
      return;
    }
    switch (name) {
      case "message_start": {
        const started = data.message;
        if (!isPlainObject(started)) throw fail("message_start 缺少 message");
        message = { ...started };
        if (!Array.isArray(message.content)) message.content = [];
        if (isPlainObject(started.usage)) usage = { ...(usage ?? {}), ...started.usage };
        break;
      }
      case "content_block_start": {
        const block = data.content_block;
        if (!isPlainObject(block)) throw fail("content_block_start 缺少 content_block");
        if (!Number.isInteger(data.index)) throw fail("content_block_start 缺少内容块 index");
        if (blocks.has(data.index)) throw fail(`内容块 ${data.index} 被重复开启`);
        // Copied whole, so fields this parser does not know about survive.
        blocks.set(data.index, { block: { ...block }, partial: "" });
        break;
      }
      case "content_block_delta": {
        // A delta for a block whose content_block_start never arrived is a
        // broken frame sequence: inventing the block here would mean inventing
        // a tool_use id / index mapping, so it fails as a mid-stream error.
        const entry = entryFor(data.index, "content_block_delta");
        const delta = data.delta ?? {};
        if (delta.type === "text_delta") {
          const text = typeof delta.text === "string" ? delta.text : "";
          if (text) {
            entry.block.text = typeof entry.block.text === "string" ? entry.block.text + text : text;
            emitTextDelta(text);
          }
        } else if (delta.type === "input_json_delta") {
          // Tool arguments: accumulated, never forwarded as text.
          entry.partial += typeof delta.partial_json === "string" ? delta.partial_json : "";
        } else if (delta.type === "thinking_delta") {
          // Reasoning text: accumulated into the block, NEVER handed to
          // onTextDelta (only text_delta is client-visible text).
          const thinking = typeof delta.thinking === "string" ? delta.thinking : "";
          if (thinking) entry.block.thinking = typeof entry.block.thinking === "string" ? entry.block.thinking + thinking : thinking;
        } else if (delta.type === "signature_delta") {
          const signature = typeof delta.signature === "string" ? delta.signature : "";
          if (signature) entry.block.signature = typeof entry.block.signature === "string" ? entry.block.signature + signature : signature;
        } else if (delta.type === "citations_delta" && delta.citation) {
          entry.block.citations = Array.isArray(entry.block.citations) ? [...entry.block.citations, delta.citation] : [delta.citation];
        }
        break;
      }
      case "content_block_stop":
        finalizeBlock(entryFor(data.index, "content_block_stop"));
        break;
      case "message_delta": {
        if (message) {
          const delta = data.delta ?? {};
          if (delta.stop_reason !== undefined) message.stop_reason = delta.stop_reason;
          if (delta.stop_sequence !== undefined) message.stop_sequence = delta.stop_sequence;
        }
        // message_delta usage is authoritative and overwrites message_start's
        // placeholder values field by field; every extension field it carries
        // (cache_*, cost, credit, service_tier, opencode, …) is kept verbatim.
        if (isPlainObject(data.usage)) usage = { ...(usage ?? {}), ...data.usage };
        break;
      }
      case "message_stop":
        done = true;
        break;
      case "message": {
        // An upstream that ignores stream:true answers with ONE buffered
        // message object instead of an event sequence. Accepting it keeps such
        // a route answering; refusing it would turn a working upstream into a
        // non-retryable mid-stream failure.  under an
        //  line is the message_start shape instead.
        if (!Array.isArray(data.content) && isPlainObject(data.message)) {
          const started = data.message;
          message = { ...started };
          if (!Array.isArray(message.content)) message.content = [];
          if (isPlainObject(started.usage)) usage = { ...(usage ?? {}), ...started.usage };
          break;
        }
        if (!Array.isArray(data.content)) throw fail("message 事件缺少 content");
        message = { ...data };
        usage = isPlainObject(data.usage) ? { ...data.usage } : null;
        // No message_stop will follow a buffered answer.
        done = true;
        break;
      }
      case "error":
        throw fail(String(data.error?.message ?? "上游返回 error 事件"), { upstreamError: data.error ?? null });
      default:
        // ping and anything the protocol grows later: not a failure.
        break;
    }
  }

  function finish() {
    if (!message) throw fail("流缺少 message_start");
    if (!done) throw fail("流在 message_stop 之前结束");
    const content = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, entry]) => finalizeBlock(entry));
    return {
      ...message,
      type: typeof message.type === "string" ? message.type : "message",
      role: typeof message.role === "string" ? message.role : "assistant",
      content,
      stop_reason: message.stop_reason ?? null,
      stop_sequence: message.stop_sequence ?? null,
      usage: usage ?? null,
    };
  }

  return { handle, finish, isDone: () => done };
}

/**
 * Pump one response body through the SSE parser.
 *
 * `body` may be a node:http IncomingMessage (async iterable of Buffers — the
 * httpJsonFetch stream extension) or a web ReadableStream (global fetch); both
 * are read incrementally, so a frame is dispatched the moment its terminating
 * blank line arrives instead of after the whole answer. A throw from onFrame
 * tears the transport down through the iterator's return()/cancel().
 *
 * The pending text is scanned incrementally instead of rebuilding the whole
 * buffer per chunk: the old `(buffer + text).replace(/\r\n/g, "\n")` re-copied
 * and re-scanned every unframed byte on every chunk (O(n²) on fragmented
 * streams, e.g. byte-per-chunk transports). The cursor rules, byte-identical
 * to that whole-buffer pass:
 *   - each chunk is CRLF-normalized and scanned on its own (a flat string, so
 *     String#indexOf never re-walks the accumulated buffer);
 *   - a frame boundary can straddle a chunk seam only as the pending buffer's
 *     last byte ("\n", tracked in `tail`) plus the chunk's leading "\n";
 *   - a CR at a chunk tail is held in `pendingCr` until the next chunk decides
 *     whether it pairs with a leading LF into CRLF or stays a literal CR; a
 *     lone CR anywhere else is literal content, exactly as before;
 *   - the buffer is only appended to, and sliced once per dispatched frame.
 * Frame semantics (strict blank-line boundaries, message_stop early exit, EOF
 * residual frame, buffered-JSON fallback) are unchanged.
 */
async function pumpSseBody(body, onFrame, isDone, onRaw) {
  const decoder = new TextDecoder();
  let buffer = ""; // normalized text of the unframed tail; appended to, sliced per frame
  let tail = ""; // last character of buffer ("" when empty), so the rope is never re-read
  let pendingCr = false; // the previous chunk ended on CR: CRLF half or literal, next chunk decides
  const emit = (frame) => {
    if (!isDone()) onFrame(frame); // frames after message_stop are not ours
  };
  const feed = (text) => {
    if (!text) return;
    onRaw?.(text);
    let piece = text;
    if (pendingCr) {
      // The held-back CR is half a CRLF when this chunk starts with its LF;
      // with anything else it was a literal CR.
      piece = text.charCodeAt(0) === 10 ? "\n" + text.slice(1) : "\r" + text;
      pendingCr = false;
    }
    let rest = piece.replace(/\r\n/g, "\n");
    if (rest.charCodeAt(rest.length - 1) === 13) {
      // A CR at the chunk tail: hold it until the next chunk tells whether an
      // LF follows, so a CRLF split across chunks collapses like an in-chunk
      // pair (the old accumulated-buffer replace did the same).
      pendingCr = true;
      rest = rest.slice(0, -1);
    }
    if (tail === "\n" && rest.charCodeAt(0) === 10) {
      // Blank line across the chunk seam: the pending buffer's last "\n" plus
      // this chunk's leading "\n" terminate a frame.
      emit(buffer.slice(0, -1));
      buffer = "";
      rest = rest.slice(1);
    }
    for (;;) {
      const cut = rest.indexOf("\n\n");
      if (cut < 0) break;
      emit(buffer + rest.slice(0, cut));
      buffer = "";
      rest = rest.slice(cut + 2);
    }
    if (rest) {
      buffer += rest;
      tail = rest[rest.length - 1];
    }
    if (!buffer) tail = "";
  };
  const decode = (chunk) =>
    typeof chunk === "string" ? chunk : decoder.decode(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk), { stream: true });

  if (typeof body[Symbol.asyncIterator] === "function") {
    // A generator/stream that is abandoned mid-iteration must be closed, or a
    // node:http socket stays open; for-await does that through return(), this
    // wrapper only makes it explicit and immune to a transport that ignores it.
    const iterator = body[Symbol.asyncIterator]();
    try {
      for (;;) {
        const { done, value } = await iterator.next();
        if (done) break;
        feed(decode(value));
        // message_stop is the end of the message: do not wait for the server
        // to close the connection.
        if (isDone()) break;
      }
    } finally {
      try {
        await iterator.return?.();
      } catch {
        // Already closed.
      }
    }
  } else if (typeof body.getReader === "function") {
    const reader = body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        feed(decode(value));
        if (isDone()) break;
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // Already closed or errored.
      }
    }
  } else {
    throw new Error("response body is neither async iterable nor a readable stream");
  }
  feed(decoder.decode());
  if (pendingCr) {
    // EOF is not an LF: the held-back CR was a literal character, exactly as
    // the old accumulated-buffer replace left it for the residual frame.
    buffer += "\r";
  }
  if (buffer.trim() && !isDone()) onFrame(buffer);
}

/**
 * Read one streamed anthropic response and return the aggregated message.
 *
 * The response body is preferred (`res.body`, contract §2); a fetchImpl whose
 * response has no body (the fake fetches the tests inject) falls back to
 * buffering `res.text()` and parsing it as one SSE body — both routes must
 * work, and both must produce the same aggregate.
 */
async function readAnthropicStream(res, { route, url, onTextDelta }) {
  const state = createStreamState({ route, url, onTextDelta });
  let sawEvent = false;
  let raw = "";
  const onFrame = (frame) => {
    if (state.isDone()) return;
    const parsed = parseSseFrame(frame, route, url);
    if (!parsed) return;
    sawEvent = true;
    state.handle(parsed.name, parsed.data);
  };
  // The raw text is kept only until the first event: a body that never frames
  // an event may still turn out to be one buffered JSON answer, and the prefix
  // is all that is needed to tell.
  const onRaw = (text) => {
    if (!sawEvent) raw += text;
  };
  const body = res.body ?? null;
  if (body && (typeof body[Symbol.asyncIterator] === "function" || typeof body.getReader === "function")) {
    await pumpSseBody(body, onFrame, state.isDone, onRaw);
  } else {
    const text = await res.text();
    onRaw(String(text ?? ""));
    const buffer = String(text ?? "").replace(/\r\n/g, "\n");
    let rest = buffer;
    let cut;
    while ((cut = rest.indexOf("\n\n")) >= 0) {
      const frame = rest.slice(0, cut);
      rest = rest.slice(cut + 2);
      onFrame(frame);
    }
    if (rest.trim()) onFrame(rest);
  }
  if (!sawEvent) {
    // No SSE framing at all: an upstream that ignored stream:true and answered
    // with one buffered message. Anything else is a mid-stream failure, which
    // finish() reports.
    const buffered = readBufferedMessage(raw);
    if (buffered) return buffered;
  }
  return state.finish();
}

/**
 * A whole body that is one JSON message object rather than an event stream.
 * Returns null when the text is not such a message; the caller's own "stream
 * ended without message_start" error then stands.
 */
function readBufferedMessage(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.content)) return null;
  return {
    ...parsed,
    type: typeof parsed.type === "string" ? parsed.type : "message",
    role: typeof parsed.role === "string" ? parsed.role : "assistant",
    stop_reason: parsed.stop_reason ?? null,
    stop_sequence: parsed.stop_sequence ?? null,
    usage: isPlainObject(parsed.usage) ? parsed.usage : null,
  };
}

/**
 * Release the transport when the reader gave up (abort / mid-stream failure).
 *
 * Only called on failure paths: a body that was read to the end is already
 * released, and destroying an ended node:http response would throw away a
 * keep-alive socket for nothing. `cancel()` on a web stream returns a promise
 * that REJECTS when the stream is locked (the reader still owns it), so the
 * rejection is swallowed here instead of surfacing as an unhandled rejection.
 */
function teardownBody(res) {
  const body = res?.body;
  if (!body) return;
  if (body.readableEnded === true || body.complete === true || body.closed === true) return;
  try {
    const pending = typeof body.cancel === "function" ? body.cancel() : null;
    if (pending && typeof pending.catch === "function") pending.catch(() => {});
  } catch {
    // Locked by a reader that cancels itself.
  }
  try {
    if (typeof body.destroy === "function") body.destroy();
  } catch {
    // Already destroyed.
  }
}

/**
 * Resolve with `promise`, or reject as soon as `signal` aborts.
 *
 * The body read must not outlive the fuse: a headers-first transport (global
 * fetch, the streaming httpJsonFetch) hands back the response BEFORE the body
 * exists, and a body reader that ignores the signal — a fake fetch in a test,
 * a stalled node:http response — would otherwise hang the call forever.
 */
async function raceAbort(promise, signal) {
  if (!signal) return promise;
  const reason = () => (signal.reason instanceof Error ? signal.reason : new Error("aborted"));
  let onAbort = null;
  const aborted = new Promise((_, reject) => {
    if (signal.aborted) {
      reject(reason());
      return;
    }
    onAbort = () => reject(reason());
    signal.addEventListener("abort", onAbort, { once: true });
  });
  // The loser of the race must not surface later as an unhandled rejection.
  Promise.resolve(promise).catch(() => {});
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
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
 *   stream     true -> upstream stream:true, the SSE is parsed event by event
 *   onTextDelta  (text) => void, one call per non-empty text_delta, in order
 *
 * Returns {message, content, text, toolUses, usage, stopReason, durationMs,
 * request, degraded} — identical for both modes.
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
  const wantStream = options.stream === true;
  const onTextDelta = typeof options.onTextDelta === "function" ? options.onTextDelta : null;
  const body = {
    model: route.modelId,
    messages: Array.isArray(options.messages) ? options.messages : [],
    max_tokens: Number.isFinite(options.maxTokens) && options.maxTokens > 0 ? Math.floor(options.maxTokens) : 8192,
    stream: wantStream,
  };
  if (options.system !== undefined && options.system !== null && options.system !== "") body.system = options.system;
  if (Array.isArray(options.tools) && options.tools.length) body.tools = options.tools;
  if (Number.isFinite(options.temperature)) body.temperature = options.temperature;
  if (Number.isFinite(options.topP)) body.top_p = options.topP;
  if (options.thinking && typeof options.thinking === "object" && (options.thinking.type === "enabled" || options.thinking.type === "disabled")) body.thinking = options.thinking;

  const headers = {
    "content-type": "application/json",
    accept: wantStream ? "text/event-stream" : "application/json",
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

  // 🔴 The fuse and the caller's abort stay ARMED until the BODY has been read,
  // not just until fetchImpl resolves: with a headers-first fetch (global
  // fetch, and the streaming httpJsonFetch) the body arrives after the promise
  // settles, so a server that sends headers and then stalls used to hang the
  // call forever — no timeout, no abort.
  const dispose = () => {
    clearTimeout(timer);
    if (options.signal) options.signal.removeEventListener("abort", onAbort);
  };
  const classify = (err, streaming) =>
    classifyBodyFailure(err, { timedOut, aborted: controller.signal.aborted, streaming, route, url, timeoutMs });
  const read = (promise) => raceAbort(promise, controller.signal);

  const startedMs = Date.now();
  let res;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
      // Read by httpJsonFetch (contract §2); global fetch ignores it.
      ...(wantStream ? { stream: true } : {}),
    });
  } catch (err) {
    dispose();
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
  }

  const durationMs = Date.now() - startedMs;

  // A non-2xx status is the answer whatever the body turned out to be; only
  // the fuse and the caller's abort outrank it.
  if (!res.ok) {
    const retryHints = gatewayRetryHints(res.headers);
    let raw = "";
    try {
      raw = await read(res.text());
    } catch (err) {
      const mapped = classify(err, false);
      if (mapped.code !== "llm_upstream_unreachable") {
        teardownBody(res);
        dispose();
        throw mapped;
      }
      raw = "";
    }
    dispose();
    throw fusionError("llm_upstream_status", `${route.providerId}/${route.modelId} 返回 HTTP ${res.status}`, {
      status: res.status,
      provider: route.providerId,
      model: route.modelId,
      body: raw.slice(0, 2000),
      durationMs,
      ...retryHints,
    });
  }

  if (wantStream) {
    // Once this call has settled (returned or thrown) the pump may still be
    // draining a body the transport ignored our teardown for; a delta that
    // arrives after that must NOT reach the caller, which has already been
    // told the turn failed.
    let settled = false;
    const guardedDelta = onTextDelta
      ? (text) => {
          if (!settled) onTextDelta(text);
        }
      : null;
    let message;
    try {
      message = await read(readAnthropicStream(res, { route, url, onTextDelta: guardedDelta }));
    } catch (err) {
      settled = true;
      teardownBody(res);
      dispose();
      throw classify(err, true);
    }
    settled = true;
    dispose();
    // The stream IS the response, so the duration covers all of it.
    return aggregateResult(message, { route, url, durationMs: Date.now() - startedMs });
  }

  let raw;
  try {
    raw = await read(res.text());
  } catch (err) {
    teardownBody(res);
    dispose();
    throw classify(err, false);
  }
  dispose();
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
  return aggregateResult(message, { route, url, durationMs });
}
