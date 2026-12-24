// gateway/llm.mjs tests: the REAL error mapping over an injected fetchImpl —
// the fuse must surface llm_timeout (P0: the old catch re-wrapped every abort
// as llm_aborted, so the timeout code never reached the failover logic), a
// client mid-flight abort must surface llm_aborted, and the upstream
// status/JSON failures keep their llm_upstream_* codes. These run the real
// callMessages promise chain (timer + AbortController + catch), not a faked
// callLlm classification.
import test from "node:test";
import assert from "node:assert/strict";

import { swarmError } from "../src/paths.mjs";
import { DEFAULT_LLM_TIMEOUT_MS, callMessages, gatewayErrorResponse, gatewayRetryHints } from "../gateway/llm.mjs";

const ROUTE = { providerId: "p-lead", modelId: "lead-model", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k" };
const MESSAGES = [{ role: "user", content: "hi" }];

/** A fetch that hangs until the combined signal aborts, like a real transport. */
function hangingFetch() {
  return (url, init) =>
    new Promise((resolve, reject) => {
      init.signal.addEventListener(
        "abort",
        () => reject(new Error("The operation was aborted")),
        { once: true },
      );
    });
}

/**
 * The fuse timer is deliberately unref'd in llm.mjs (a hung upstream must not
 * pin the gateway process), so a bare test process would see its event loop
 * empty before the timer fires. This keeps the loop alive with a ref'd tick
 * chain until the callMessages promise settles.
 */
function keepAliveWhile(promise) {
  let done = false;
  promise.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  return new Promise((resolve) => {
    const tick = () => {
      if (done) resolve();
      else setTimeout(tick, 5);
    };
    tick();
  });
}

test("the fuse surfaces llm_timeout, never llm_aborted (real fetch mapping)", async () => {
  const promise = callMessages({
    route: ROUTE,
    messages: MESSAGES,
    fetchImpl: hangingFetch(),
    timeoutMs: 30,
  });
  const expectation = assert.rejects(promise, (err) =>
    err.code === "llm_timeout" &&
    err.message === "upstream did not answer within 30 ms" &&
    err.details?.provider === "p-lead" &&
    err.details?.model === "lead-model",
  );
  await keepAliveWhile(promise);
  await expectation;
});

test("a client mid-flight abort surfaces llm_aborted (the fuse did not fire)", async () => {
  const controller = new AbortController();
  const promise = callMessages({
    route: ROUTE,
    messages: MESSAGES,
    fetchImpl: hangingFetch(),
    signal: controller.signal,
    timeoutMs: 5_000,
  });
  const expectation = assert.rejects(promise, (err) => err.code === "llm_aborted" && /aborted/.test(err.message));
  setTimeout(() => controller.abort(), 20);
  await keepAliveWhile(promise);
  await expectation;
});

test("an aborted-before-start signal rejects immediately with llm_aborted", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    callMessages({ route: ROUTE, messages: MESSAGES, fetchImpl: hangingFetch(), signal: controller.signal }),
    (err) => err.code === "llm_aborted" && /aborted before it started/.test(err.message),
  );
});

test("a non-2xx upstream surfaces llm_upstream_status; a bad body llm_upstream_invalid_json", async () => {
  await assert.rejects(
    callMessages({
      route: ROUTE,
      messages: MESSAGES,
      fetchImpl: async () => ({ ok: false, status: 429, text: async () => "rate limited" }),
    }),
    (err) => err.code === "llm_upstream_status" && /HTTP 429/.test(err.message),
  );
  await assert.rejects(
    callMessages({
      route: ROUTE,
      messages: MESSAGES,
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => "not json" }),
    }),
    (err) => err.code === "llm_upstream_invalid_json",
  );
});

test("gatewayRetryHints: parses Retry-After seconds/date, prefers Retry-After-Ms, reads X-Should-Retry", () => {
  const nowMs = Date.UTC(2026, 11, 20, 0, 0, 0);
  assert.deepEqual(gatewayRetryHints(undefined), {});
  assert.deepEqual(gatewayRetryHints({}), {});
  assert.deepEqual(gatewayRetryHints({ "Retry-After": "120" }, { nowMs }), {
    retryHeaders: { "retry-after": "120" },
    retryAfterMs: 120_000,
  });
  assert.deepEqual(gatewayRetryHints({ "Retry-After": new Date(nowMs + 90_000).toUTCString() }, { nowMs }), {
    retryHeaders: { "retry-after": new Date(nowMs + 90_000).toUTCString() },
    retryAfterMs: 90_000,
  });
  assert.deepEqual(
    gatewayRetryHints(new Headers({ "retry-after": "120", "retry-after-ms": "8000", "x-should-retry": "false" }), { nowMs }),
    {
      retryHeaders: { "retry-after": "120", "retry-after-ms": "8000", "x-should-retry": "false" },
      retryAfterMs: 8000,
      shouldRetry: false,
    },
  );
  assert.deepEqual(gatewayRetryHints({ "x-should-retry": "TRUE" }, { nowMs }), {
    retryHeaders: { "x-should-retry": "TRUE" },
    shouldRetry: true,
  });
});

test("gatewayErrorResponse: keeps a real HTTP status and whitelisted retry headers only", () => {
  const err = swarmError("llm_upstream_status", "returned 404", {
    status: 404,
    retryHeaders: { "Retry-After": "45", "X-Should-Retry": "false", "set-cookie": "secret=1" },
  });
  assert.deepEqual(gatewayErrorResponse(err), {
    status: 404,
    headers: { "retry-after": "45", "x-should-retry": "false" },
  });
  assert.deepEqual(gatewayErrorResponse(swarmError("llm_timeout", "slow")), { status: 502, headers: {} });
  assert.deepEqual(gatewayErrorResponse(swarmError("llm_upstream_status", "bad", { status: 200 })), { status: 502, headers: {} });
});

test("callMessages non-2xx carries gateway retry hints on the error", async () => {
  await assert.rejects(
    callMessages({
      route: ROUTE,
      messages: MESSAGES,
      fetchImpl: async () => ({
        ok: false,
        status: 429,
        headers: new Headers({ "Retry-After": "30", "X-Should-Retry": "false" }),
        text: async () => "rate limited",
      }),
    }),
    (err) =>
      err.code === "llm_upstream_status" &&
      err.details?.status === 429 &&
      err.details?.retryAfterMs === 30_000 &&
      err.details?.shouldRetry === false &&
      err.details?.retryHeaders?.["retry-after"] === "30" &&
      err.details?.retryHeaders?.["x-should-retry"] === "false",
  );
});

test("a fetch rejecting on its own surfaces llm_upstream_unreachable; DEFAULT_LLM_TIMEOUT_MS unchanged", async () => {
  await assert.rejects(
    callMessages({
      route: ROUTE,
      messages: MESSAGES,
      fetchImpl: async () => {
        throw new Error("connect ECONNREFUSED");
      },
    }),
    (err) => err.code === "llm_upstream_unreachable" && /ECONNREFUSED/.test(err.message),
  );
  assert.equal(DEFAULT_LLM_TIMEOUT_MS, 600_000);
});

test("a well-formed thinking object is passed through to the upstream body", async () => {
  const seen = [];
  await callMessages({
    route: ROUTE,
    messages: MESSAGES,
    thinking: { type: "enabled", budget_tokens: 32000 },
    fetchImpl: async (url, init) => {
      seen.push(JSON.parse(init.body));
      return { ok: true, status: 200, text: async () => JSON.stringify({ content: [] }) };
    },
  });
  assert.deepEqual(seen[0].thinking, { type: "enabled", budget_tokens: 32000 });
});

test("a thinking object with an unknown type is dropped, not forwarded", async () => {
  const seen = [];
  await callMessages({
    route: ROUTE,
    messages: MESSAGES,
    thinking: { type: "weird" },
    fetchImpl: async (url, init) => {
      seen.push(JSON.parse(init.body));
      return { ok: true, status: 200, text: async () => JSON.stringify({ content: [] }) };
    },
  });
  assert.equal("thinking" in seen[0], false);
});

test("outputConfig.effort is sent as output_config:{effort} beside thinking; other keys and blank efforts are not", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push(JSON.parse(init.body));
    return { ok: true, status: 200, text: async () => JSON.stringify({ content: [] }) };
  };
  await callMessages({
    route: ROUTE,
    messages: MESSAGES,
    thinking: { type: "enabled" },
    outputConfig: { effort: "high", format: { type: "json_schema" } },
    fetchImpl,
  });
  assert.equal(seen[0].thinking.type, "enabled");
  assert.equal(seen[0].output_config.effort, "high");
  assert.deepEqual(seen[0].output_config, { effort: "high" }, "only effort is forwarded");
  for (const outputConfig of [undefined, null, {}, { effort: "" }, { effort: "  " }, { effort: 3 }, ["high"], "high"]) {
    await callMessages({ route: ROUTE, messages: MESSAGES, outputConfig, fetchImpl });
    assert.equal("output_config" in seen.at(-1), false, `no output_config for ${JSON.stringify(outputConfig)}`);
  }
});

// ---- body read: the fuse stays armed, read failures are not parse failures --

test("a body that never arrives after the headers still trips the fuse (llm_timeout)", async () => {
  const promise = callMessages({
    route: ROUTE,
    messages: MESSAGES,
    timeoutMs: 30,
    // Headers-first transport: the response resolves, the body stalls forever.
    fetchImpl: async () => ({ ok: true, status: 200, text: () => new Promise(() => {}) }),
  });
  const expectation = assert.rejects(promise, (err) => err.code === "llm_timeout" && err.message === "upstream did not answer within 30 ms");
  await keepAliveWhile(promise);
  await expectation;
});

test("a client abort during the body read surfaces llm_aborted, not a parse error", async () => {
  const controller = new AbortController();
  const promise = callMessages({
    route: ROUTE,
    messages: MESSAGES,
    signal: controller.signal,
    timeoutMs: 5_000,
    fetchImpl: async () => ({ ok: true, status: 200, text: () => new Promise(() => {}) }),
  });
  const expectation = assert.rejects(promise, (err) => err.code === "llm_aborted");
  setTimeout(() => controller.abort(), 20);
  await keepAliveWhile(promise);
  await expectation;
});

test("a rejected body read is llm_upstream_unreachable; an unparsable body is llm_upstream_invalid_json", async () => {
  await assert.rejects(
    callMessages({
      route: ROUTE,
      messages: MESSAGES,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => {
          throw new Error("ECONNRESET while reading the body");
        },
      }),
    }),
    (err) => err.code === "llm_upstream_unreachable" && /ECONNRESET/.test(err.message),
    "a transport failure while reading the body is not 'the upstream answered garbage'",
  );
  await assert.rejects(
    callMessages({
      route: ROUTE,
      messages: MESSAGES,
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => "not json" }),
    }),
    (err) => err.code === "llm_upstream_invalid_json",
    "a body that was read fine but is not JSON stays a parse failure",
  );
});

test("a non-2xx answer stays llm_upstream_status even when its body cannot be read", async () => {
  await assert.rejects(
    callMessages({
      route: ROUTE,
      messages: MESSAGES,
      fetchImpl: async () => ({
        ok: false,
        status: 500,
        text: async () => {
          throw new Error("socket hang up");
        },
      }),
    }),
    (err) => err.code === "llm_upstream_status" && /HTTP 500/.test(err.message),
  );
});

// ---- streaming (contract §1 + §9) ------------------------------------------

/** One SSE frame, `event:` line first (the shape every real upstream sends). */
function frame(name, data) {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** A complete anthropic SSE body for a text + tool_use answer. */
function streamBody() {
  return [
    frame("message_start", {
      type: "message_start",
      message: { id: "msg_1", type: "message", role: "assistant", model: "lead-model", content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 0 } },
    }),
    frame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "先" } }),
    frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "读文件" } }),
    frame("content_block_stop", { type: "content_block_stop", index: 0 }),
    frame("content_block_start", { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "Read", input: {} } }),
    frame("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"path":' } }),
    frame("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"a.mjs"}' } }),
    frame("content_block_stop", { type: "content_block_stop", index: 1 }),
    frame("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { input_tokens: 90, output_tokens: 24 } }),
    frame("message_stop", { type: "message_stop" }),
  ].join("");
}

/** A fetch that answers with the given SSE body, capturing the request. */
function sseFetch(body, { withBody = false } = {}) {
  const seen = [];
  const fn = async (url, init) => {
    seen.push({ url, body: JSON.parse(init.body), headers: init.headers, stream: init.stream });
    if (!withBody) return { ok: true, status: 200, text: async () => body };
    const encoded = new TextEncoder().encode(body);
    return {
      ok: true,
      status: 200,
      text: async () => body,
      body: new ReadableStream({
        start(controller) {
          // Byte by byte: every frame crosses a chunk boundary.
          for (const byte of encoded) controller.enqueue(new Uint8Array([byte]));
          controller.close();
        },
      }),
    };
  };
  fn.seen = seen;
  return fn;
}

/**
 * A fetch that answers with the given SSE chunks streamed in order (strings
 * are UTF-8 encoded; Uint8Array chunks are passed through verbatim). With
 * `iterable: true` the body is an async iterable instead of a ReadableStream,
 * which is the other transport branch pumpSseBody must feed identically.
 */
function chunkedSseFetch(chunks, { iterable = false } = {}) {
  const encoder = new TextEncoder();
  const payload = chunks.map((chunk) => (typeof chunk === "string" ? encoder.encode(chunk) : chunk));
  return async () => ({
    ok: true,
    status: 200,
    text: async () => chunks.map((chunk) => (typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))).join(""),
    body: iterable
      ? {
          async *[Symbol.asyncIterator]() {
            for (const chunk of chunks) yield chunk;
          },
        }
      : new ReadableStream({
          start(controller) {
            for (const chunk of payload) controller.enqueue(chunk);
            controller.close();
          },
        }),
  });
}

test("stream: text deltas fire in order and the aggregate is the same shape as the buffered call", async () => {
  const deltas = [];
  const fetchImpl = sseFetch(streamBody());
  const result = await callMessages({
    route: ROUTE,
    messages: MESSAGES,
    stream: true,
    onTextDelta: (text) => deltas.push(text),
    fetchImpl,
  });
  assert.equal(fetchImpl.seen[0].body.stream, true, "the upstream request asks for a stream");
  assert.equal(fetchImpl.seen[0].headers.accept, "text/event-stream");
  assert.deepEqual(deltas, ["先", "读文件"], "one call per non-empty text_delta, in order");
  assert.deepEqual(Object.keys(result).sort(), ["content", "degraded", "durationMs", "message", "request", "stopReason", "text", "toolUses", "usage"]);
  assert.equal(result.text, "先读文件");
  assert.equal(result.stopReason, "tool_use");
  assert.equal(result.degraded, false);
  assert.deepEqual(result.content, [
    { type: "text", text: "先读文件" },
    { type: "tool_use", id: "toolu_1", name: "Read", input: { path: "a.mjs" } },
  ]);
  assert.deepEqual(result.toolUses, [{ type: "tool_use", id: "toolu_1", name: "Read", input: { path: "a.mjs" } }]);
  assert.equal(result.message.id, "msg_1");
  assert.equal(result.message.role, "assistant");
  assert.equal(result.message.type, "message");
  assert.deepEqual(result.request, { provider: "p-lead", model: "lead-model", url: "http://127.0.0.1:1/v1/messages" });
});

test("stream: input_json_delta never fires onTextDelta and is parsed at block stop", async () => {
  const deltas = [];
  const result = await callMessages({
    route: ROUTE,
    messages: MESSAGES,
    stream: true,
    onTextDelta: (text) => deltas.push(text),
    fetchImpl: sseFetch(streamBody()),
  });
  assert.deepEqual(deltas, ["先", "读文件"], "tool arguments are not client-visible text");
  assert.deepEqual(result.content[1].input, { path: "a.mjs" }, "the concatenated partial_json is parsed once, at block stop");
});

test("stream: a response body stream is read incrementally, across chunk boundaries", async () => {
  const deltas = [];
  const result = await callMessages({
    route: ROUTE,
    messages: MESSAGES,
    stream: true,
    onTextDelta: (text) => deltas.push(text),
    fetchImpl: sseFetch(streamBody(), { withBody: true }),
  });
  assert.deepEqual(deltas, ["先", "读文件"], "frames split across chunks are still dispatched once each");
  assert.deepEqual(result.content[1].input, { path: "a.mjs" });
});

test("stream: a frame split mid-JSON across chunks is still parsed", async () => {
  const body = streamBody();
  const half = Math.floor(body.length / 2);
  const result = await callMessages({
    route: ROUTE,
    messages: MESSAGES,
    stream: true,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => body,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(body.slice(0, half)));
          controller.enqueue(new TextEncoder().encode(body.slice(half)));
          controller.close();
        },
      }),
    }),
  });
  assert.equal(result.text, "先读文件");
  assert.equal(result.stopReason, "tool_use");
});

test("stream: the event: line decides the type; data.type is only the fallback (§9.1)", async () => {
  const body = [
    // dumate / opencode-go / minimax-code shape: no top-level type at all.
    "event: message_start\ndata: " + JSON.stringify({ message: { id: "msg_no_type", role: "assistant", model: "m", usage: { input_tokens: 3, output_tokens: 0 } } }) + "\n\n",
    "event: content_block_start\ndata: " + JSON.stringify({ index: 0, content_block: { type: "text", text: "" } }) + "\n\n",
    "event: content_block_delta\ndata: " + JSON.stringify({ index: 0, delta: { type: "text_delta", text: "无 type" } }) + "\n\n",
    "event: content_block_stop\ndata: " + JSON.stringify({ index: 0 }) + "\n\n",
    "event: message_delta\ndata: " + JSON.stringify({ delta: { stop_reason: "end_turn" }, usage: { input_tokens: 90, output_tokens: 24 } }) + "\n\n",
    "event: message_stop\ndata: " + JSON.stringify({}) + "\n\n",
  ].join("");
  const deltas = [];
  const result = await callMessages({
    route: ROUTE,
    messages: MESSAGES,
    stream: true,
    onTextDelta: (text) => deltas.push(text),
    fetchImpl: sseFetch(body),
  });
  assert.deepEqual(deltas, ["无 type"]);
  assert.equal(result.message.id, "msg_no_type");
  assert.equal(result.stopReason, "end_turn");
});

test("stream: a payload with neither event: line nor type is read by its message envelope", async () => {
  const body = [
    "data: " + JSON.stringify({ message: { id: "msg_bare", role: "assistant", model: "m", usage: { input_tokens: 7 } } }) + "\n\n",
    "data: " + JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) + "\n\n",
    "data: " + JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "bare" } }) + "\n\n",
    "data: " + JSON.stringify({ type: "content_block_stop", index: 0 }) + "\n\n",
    "data: " + JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }) + "\n\n",
    "data: " + JSON.stringify({ type: "message_stop" }) + "\n\n",
  ].join("");
  const result = await callMessages({ route: ROUTE, messages: MESSAGES, stream: true, fetchImpl: sseFetch(body) });
  assert.equal(result.message.id, "msg_bare");
  assert.equal(result.text, "bare");
  assert.deepEqual(result.usage, { input_tokens: 7, output_tokens: 2 });
});

test("stream: a whole turn with no event: lines and no type fields is read by shape", async () => {
  const body = [
    "data: " + JSON.stringify({ message: { id: "msg_shape", role: "assistant", model: "m", usage: { input_tokens: 3, output_tokens: 0 } } }) + "\n\n",
    "data: " + JSON.stringify({ index: 0, content_block: { type: "text", text: "" } }) + "\n\n",
    "data: " + JSON.stringify({ index: 0, delta: { type: "text_delta", text: "靠形状" } }) + "\n\n",
    "data: " + JSON.stringify({ index: 0 }) + "\n\n",
    "data: " + JSON.stringify({ delta: { stop_reason: "end_turn" }, usage: { input_tokens: 90, output_tokens: 24 } }) + "\n\n",
    "data: " + JSON.stringify({ type: "message_stop" }) + "\n\n",
  ].join("");
  const deltas = [];
  const result = await callMessages({
    route: ROUTE,
    messages: MESSAGES,
    stream: true,
    onTextDelta: (text) => deltas.push(text),
    fetchImpl: sseFetch(body),
  });
  assert.deepEqual(deltas, ["靠形状"]);
  assert.equal(result.text, "靠形状");
  assert.equal(result.stopReason, "end_turn");
  assert.deepEqual(result.usage, { input_tokens: 90, output_tokens: 24 });
});

test("stream: an unnamed block delta with a malformed index fails loudly", async () => {
  const body = [
    "data: " + JSON.stringify({ message: { id: "msg_bad_index", role: "assistant", model: "m" } }) + "\n\n",
    "data: " + JSON.stringify({ index: 0, content_block: { type: "text", text: "" } }) + "\n\n",
    "data: " + JSON.stringify({ index: "0", delta: { type: "text_delta", text: "x" } }) + "\n\n",
    "data: " + JSON.stringify({ type: "message_stop" }) + "\n\n",
  ].join("");
  await assert.rejects(
    callMessages({ route: ROUTE, messages: MESSAGES, stream: true, fetchImpl: sseFetch(body) }),
    (err) => err.code === "llm_upstream_stream_error" && /index/.test(err.message),
    "a frame that carries an index key is never quietly re-read as a message delta",
  );
});

test("stream: keepalive comments and ping frames are skipped, never errors (§9.2)", async () => {
  const body = [
    ": keepalive\n\n",
    frame("ping", { type: "ping" }),
    frame("message_start", { type: "message_start", message: { id: "msg_p", role: "assistant", model: "m", usage: { input_tokens: 1, output_tokens: 0 } } }),
    ": opencode keepalive\n\n",
    frame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    frame("ping", { type: "ping" }),
    frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }),
    frame("content_block_stop", { type: "content_block_stop", index: 0 }),
    frame("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }),
    frame("message_stop", { type: "message_stop" }),
    ": trailing comment\n\n",
  ].join("");
  const deltas = [];
  const result = await callMessages({
    route: ROUTE,
    messages: MESSAGES,
    stream: true,
    onTextDelta: (text) => deltas.push(text),
    fetchImpl: sseFetch(body),
  });
  assert.deepEqual(deltas, ["ok"]);
  assert.equal(result.text, "ok");
  assert.equal(result.stopReason, "end_turn");
});

test("stream: thinking and signature deltas rebuild the block and never fire onTextDelta (§9.3)", async () => {
  const body = [
    frame("message_start", { type: "message_start", message: { id: "msg_t", role: "assistant", model: "m", usage: { input_tokens: 1, output_tokens: 0 } } }),
    frame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }),
    frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "先想" } }),
    frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "一步" } }),
    frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-" } }),
    frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "tail" } }),
    frame("content_block_stop", { type: "content_block_stop", index: 0 }),
    frame("content_block_start", { type: "content_block_start", index: 1, content_block: { type: "redacted_thinking", data: "opaque" } }),
    frame("content_block_stop", { type: "content_block_stop", index: 1 }),
    frame("content_block_start", { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } }),
    frame("content_block_delta", { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "答案" } }),
    frame("content_block_stop", { type: "content_block_stop", index: 2 }),
    frame("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } }),
    frame("message_stop", { type: "message_stop" }),
  ].join("");
  const deltas = [];
  const result = await callMessages({
    route: ROUTE,
    messages: MESSAGES,
    stream: true,
    onTextDelta: (text) => deltas.push(text),
    fetchImpl: sseFetch(body),
  });
  assert.deepEqual(deltas, ["答案"], "only text_delta reaches the client");
  assert.deepEqual(result.content[0], { type: "thinking", thinking: "先想一步", signature: "sig-tail" });
  assert.deepEqual(result.content[1], { type: "redacted_thinking", data: "opaque" }, "redacted_thinking rides through verbatim");
  assert.equal(result.text, "答案", "textOf still collects text blocks only");
  assert.equal(result.degraded, false);
});

test("stream: citations_delta appends in order and keeps a start-frame citations array", async () => {
  const body = [
    frame("message_start", { type: "message_start", message: { id: "msg_c", role: "assistant", model: "m", usage: { input_tokens: 1, output_tokens: 0 } } }),
    frame("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "", citations: [{ type: "char_location", cited_text: "seed" }] },
    }),
    frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "citations_delta", citation: { type: "char_location", cited_text: "one" } } }),
    frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "citations_delta", citation: { type: "char_location", cited_text: "two" } } }),
    frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "citations_delta", citation: { type: "char_location", cited_text: "three" } } }),
    frame("content_block_stop", { type: "content_block_stop", index: 0 }),
    frame("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } }),
    frame("message_stop", { type: "message_stop" }),
  ].join("");
  const result = await callMessages({ route: ROUTE, messages: MESSAGES, stream: true, fetchImpl: sseFetch(body) });
  assert.deepEqual(
    result.content[0].citations.map((citation) => citation.cited_text),
    ["seed", "one", "two", "three"],
  );

  // Without a start-frame citations array, deltas build one in order.
  const body2 = [
    frame("message_start", { type: "message_start", message: { id: "msg_c2", role: "assistant", model: "m", usage: { input_tokens: 1, output_tokens: 0 } } }),
    frame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "citations_delta", citation: { cited_text: "a" } } }),
    frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "citations_delta", citation: { cited_text: "b" } } }),
    frame("content_block_stop", { type: "content_block_stop", index: 0 }),
    frame("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }),
    frame("message_stop", { type: "message_stop" }),
  ].join("");
  const result2 = await callMessages({ route: ROUTE, messages: MESSAGES, stream: true, fetchImpl: sseFetch(body2) });
  assert.deepEqual(result2.content[0].citations, [{ cited_text: "a" }, { cited_text: "b" }]);
});

test("stream: message_delta usage overrides the message_start placeholder and keeps extension fields (§9.4)", async () => {
  const body = [
    frame("message_start", {
      type: "message_start",
      message: { id: "msg_u", role: "assistant", model: "m", usage: { input_tokens: 3, output_tokens: 0, cache_read_input_tokens: 1 } },
    }),
    frame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x" } }),
    frame("content_block_stop", { type: "content_block_stop", index: 0 }),
    frame("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: {
        input_tokens: 90,
        output_tokens: 24,
        cache_read_input_tokens: 60,
        cache_creation_input_tokens: 12,
        cost: 0.0123,
        credit: 4,
        service_tier: "standard",
        output_tokens_details: { reasoning_tokens: 7 },
        opencode: { provider: "dumate" },
      },
    }),
    frame("message_stop", { type: "message_stop" }),
  ].join("");
  const result = await callMessages({ route: ROUTE, messages: MESSAGES, stream: true, fetchImpl: sseFetch(body) });
  assert.deepEqual(result.usage, {
    input_tokens: 90,
    output_tokens: 24,
    cache_read_input_tokens: 60,
    cache_creation_input_tokens: 12,
    cost: 0.0123,
    credit: 4,
    service_tier: "standard",
    output_tokens_details: { reasoning_tokens: 7 },
    opencode: { provider: "dumate" },
  });
  assert.deepEqual(result.message.usage, result.usage, "the aggregated message carries the same usage");
});

test("stream: a turn with no content block at all returns empty content, not an error (§9.5)", async () => {
  const body = [
    frame("message_start", { type: "message_start", message: { id: "msg_empty", role: "assistant", model: "m", content: [], usage: { input_tokens: 3, output_tokens: 0 } } }),
    frame("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 90, output_tokens: 0 } }),
    frame("message_stop", { type: "message_stop" }),
  ].join("");
  const deltas = [];
  const result = await callMessages({
    route: ROUTE,
    messages: MESSAGES,
    stream: true,
    onTextDelta: (text) => deltas.push(text),
    fetchImpl: sseFetch(body),
  });
  assert.deepEqual(deltas, []);
  assert.deepEqual(result.content, []);
  assert.deepEqual(result.toolUses, []);
  assert.equal(result.text, "");
  assert.equal(result.stopReason, "end_turn");
  assert.equal(result.degraded, true, "an empty answer is reported as degraded, exactly like the buffered path");
});

test("stream: a mid-stream event: error raises llm_upstream_stream_error (§9.6)", async () => {
  const body = [
    frame("message_start", { type: "message_start", message: { id: "msg_e", role: "assistant", model: "m", usage: { input_tokens: 1 } } }),
    frame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "半句" } }),
    frame("error", { type: "error", error: { type: "overloaded_error", message: "上游过载" } }),
  ].join("");
  const deltas = [];
  await assert.rejects(
    callMessages({
      route: ROUTE,
      messages: MESSAGES,
      stream: true,
      onTextDelta: (text) => deltas.push(text),
      fetchImpl: sseFetch(body),
    }),
    (err) => err.code === "llm_upstream_stream_error" && /上游过载/.test(err.message) && err.details?.upstreamError?.type === "overloaded_error",
  );
  assert.deepEqual(deltas, ["半句"], "what was already streamed stays streamed");
});

test("stream: EOF without message_stop is llm_upstream_stream_error", async () => {
  const body = [
    frame("message_start", { type: "message_start", message: { id: "msg_cut", role: "assistant", model: "m", usage: { input_tokens: 1 } } }),
    frame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "截断" } }),
  ].join("");
  await assert.rejects(
    callMessages({ route: ROUTE, messages: MESSAGES, stream: true, fetchImpl: sseFetch(body) }),
    (err) => err.code === "llm_upstream_stream_error" && /message_stop/.test(err.message),
  );
});

test("stream: an unparsable event payload is llm_upstream_stream_error, never a silent skip", async () => {
  const body = [
    frame("message_start", { type: "message_start", message: { id: "msg_bad", role: "assistant", model: "m", usage: { input_tokens: 1 } } }),
    "event: content_block_delta\ndata: {\"index\":0,\"delta\":\n\n",
    frame("message_stop", { type: "message_stop" }),
  ].join("");
  await assert.rejects(
    callMessages({ route: ROUTE, messages: MESSAGES, stream: true, fetchImpl: sseFetch(body) }),
    (err) => err.code === "llm_upstream_stream_error" && /JSON/.test(err.message),
  );
});

test("stream: an upstream that ignored stream:true and answered one buffered message still works", async () => {
  // A route whose gateway does not stream answers a stream request with the
  // plain JSON message. Refusing it would turn a working upstream into a
  // non-retryable mid-stream failure; the aggregate is the same either way.
  const message = {
    id: "msg_buffered_answer",
    type: "message",
    role: "assistant",
    model: "m",
    content: [
      { type: "text", text: "整段回答" },
      { type: "tool_use", id: "toolu_x", name: "Read", input: { path: "a" } },
    ],
    stop_reason: "tool_use",
    stop_sequence: null,
    usage: { input_tokens: 7, output_tokens: 9 },
  };
  const deltas = [];
  const result = await callMessages({
    route: ROUTE,
    messages: MESSAGES,
    stream: true,
    onTextDelta: (text) => deltas.push(text),
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(message) }),
  });
  assert.deepEqual(deltas, [], "a buffered answer has no deltas to hand out");
  assert.deepEqual(result.content, message.content);
  assert.deepEqual(result.toolUses, [message.content[1]]);
  assert.equal(result.text, "整段回答");
  assert.equal(result.stopReason, "tool_use");
  assert.deepEqual(result.usage, { input_tokens: 7, output_tokens: 9 });
});

test("stream: an event: message whole-package frame keeps its content in text and message.content", async () => {
  const payload = {
    id: "msg_pkg_event",
    type: "message",
    role: "assistant",
    model: "m",
    content: [{ type: "text", text: "整包答案" }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 5, output_tokens: 7 },
  };
  const result = await callMessages({
    route: ROUTE,
    messages: MESSAGES,
    stream: true,
    fetchImpl: sseFetch(`event: message\ndata: ${JSON.stringify(payload)}\n\n`),
  });
  assert.equal(result.text, "整包答案");
  assert.deepEqual(result.content, [{ type: "text", text: "整包答案" }]);
  assert.equal(result.message.content[0].text, "整包答案");
  assert.equal(result.stopReason, "end_turn");
  assert.deepEqual(result.usage, { input_tokens: 5, output_tokens: 7 });
});

test("stream: a data.type=message frame with no event line also keeps its content", async () => {
  const payload = {
    id: "msg_pkg_bare",
    type: "message",
    role: "assistant",
    model: "m",
    content: [{ type: "text", text: "整包答案" }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 2, output_tokens: 3 },
  };
  const result = await callMessages({
    route: ROUTE,
    messages: MESSAGES,
    stream: true,
    fetchImpl: sseFetch(`data: ${JSON.stringify(payload)}\n\n`),
  });
  assert.equal(result.text, "整包答案");
  assert.equal(result.message.content[0].text, "整包答案");
  assert.equal(result.message.id, "msg_pkg_bare");
});

test("stream: a body that is neither an event stream nor a message is still a stream error", async () => {
  await assert.rejects(
    callMessages({
      route: ROUTE,
      messages: MESSAGES,
      stream: true,
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => "not a stream and not a message" }),
    }),
    (err) => err.code === "llm_upstream_stream_error" && /message_start/.test(err.message),
  );
  await assert.rejects(
    callMessages({
      route: ROUTE,
      messages: MESSAGES,
      stream: true,
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ error: { message: "nope" } }) }),
    }),
    (err) => err.code === "llm_upstream_stream_error",
    "a JSON error object is not a message and must not be accepted as one",
  );
});

test("stream: a connection drop mid-body is llm_upstream_stream_error", async () => {
  await assert.rejects(
    callMessages({
      route: ROUTE,
      messages: MESSAGES,
      stream: true,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => {
          throw new Error("ECONNRESET mid-stream");
        },
      }),
    }),
    (err) => err.code === "llm_upstream_stream_error" && /ECONNRESET/.test(err.message),
    "a mid-stream read failure is not a retryable transport failure: text was already handed out",
  );
});

test("stream: an async-iterable body that breaks mid-stream is llm_upstream_stream_error", async () => {
  const body = {
    async *[Symbol.asyncIterator]() {
      const encoder = new TextEncoder();
      yield encoder.encode(frame("message_start", { type: "message_start", message: { id: "msg_it", role: "assistant", model: "m" } }));
      yield encoder.encode(frame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
      yield encoder.encode(frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "半" } }));
      throw new Error("socket hang up");
    },
  };
  const deltas = [];
  await assert.rejects(
    callMessages({
      route: ROUTE,
      messages: MESSAGES,
      stream: true,
      onTextDelta: (text) => deltas.push(text),
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => "", body }),
    }),
    (err) => err.code === "llm_upstream_stream_error" && /socket hang up/.test(err.message),
  );
  assert.deepEqual(deltas, ["半"], "the deltas before the drop were delivered");
});

test("stream: a non-2xx answer is still llm_upstream_status, not a stream error", async () => {
  await assert.rejects(
    callMessages({
      route: ROUTE,
      messages: MESSAGES,
      stream: true,
      fetchImpl: async () => ({ ok: false, status: 429, text: async () => "rate limited" }),
    }),
    (err) => err.code === "llm_upstream_status" && /HTTP 429/.test(err.message),
  );
});

test("stream: a stalling stream body trips the fuse (llm_timeout), never a hang", async () => {
  const promise = callMessages({
    route: ROUTE,
    messages: MESSAGES,
    stream: true,
    timeoutMs: 30,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => "",
      body: {
        async *[Symbol.asyncIterator]() {
          yield new TextEncoder().encode(frame("message_start", { type: "message_start", message: { id: "msg_s", role: "assistant", model: "m" } }));
          await new Promise(() => {}); // the upstream stalls after the first frame
        },
      },
    }),
  });
  const expectation = assert.rejects(promise, (err) => err.code === "llm_timeout");
  await keepAliveWhile(promise);
  await expectation;
});

test("stream: no text delta reaches the caller after the call has already failed", async () => {
  // A transport that ignores the teardown and keeps pushing frames after the
  // read failed must not hand the caller text for a turn it already reported
  // as broken.
  const deltas = [];
  let push = null;
  const body = {
    async *[Symbol.asyncIterator]() {
      const encoder = new TextEncoder();
      yield encoder.encode(frame("message_start", { type: "message_start", message: { id: "msg_late", role: "assistant", model: "m" } }));
      yield encoder.encode(frame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
      yield encoder.encode(frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "早" } }));
      push = encoder.encode(frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "晚" } }));
      throw new Error("socket hang up");
    },
  };
  await assert.rejects(
    callMessages({
      route: ROUTE,
      messages: MESSAGES,
      stream: true,
      onTextDelta: (text) => deltas.push(text),
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => "", body }),
    }),
    (err) => err.code === "llm_upstream_stream_error",
  );
  assert.deepEqual(deltas, ["早"], "the delta after the failure never fires");
  assert.ok(push, "the late frame really was queued by the transport");
});

test("stream: a block frame without an index is a stream error, never a merged block", async () => {
  const body = [
    frame("message_start", { type: "message_start", message: { id: "msg_no_index", role: "assistant", model: "m" } }),
    frame("content_block_start", { type: "content_block_start", content_block: { type: "text", text: "" } }),
    frame("message_stop", { type: "message_stop" }),
  ].join("");
  await assert.rejects(
    callMessages({ route: ROUTE, messages: MESSAGES, stream: true, fetchImpl: sseFetch(body) }),
    (err) => err.code === "llm_upstream_stream_error" && /index/.test(err.message),
  );
});

test("stream: a throwing onTextDelta is the caller's own error, not an upstream failure", async () => {
  await assert.rejects(
    callMessages({
      route: ROUTE,
      messages: MESSAGES,
      stream: true,
      onTextDelta: () => {
        throw new Error("client sink is gone");
      },
      fetchImpl: sseFetch(streamBody()),
    }),
    (err) => err.message === "client sink is gone" && err.code === undefined,
  );
});

// ---- incremental SSE parsing: chunk-boundary edge cases --------------------

test("stream: CRLF frame terminators split across chunks collapse like in-chunk CRLF", async () => {
  const crlfBody = streamBody().replace(/\n/g, "\r\n");
  // Cut after every CR: every CRLF in the body (line endings and the
  // "\r\n\r\n" blank line between frames) spans two chunks, with "\r" at the
  // tail of one chunk and "\n" at the head of the next.
  const chunks = crlfBody.split(/(?<=\r)/);
  assert.ok(chunks.length > 20 && chunks.some((c) => c.endsWith("\r")) && chunks.some((c) => c.startsWith("\n")));
  const deltas = [];
  const result = await callMessages({
    route: ROUTE,
    messages: MESSAGES,
    stream: true,
    onTextDelta: (text) => deltas.push(text),
    fetchImpl: chunkedSseFetch(chunks),
  });
  assert.deepEqual(deltas, ["先", "读文件"]);
  assert.equal(result.text, "先读文件");
  assert.equal(result.stopReason, "tool_use");
  assert.deepEqual(result.content, [
    { type: "text", text: "先读文件" },
    { type: "tool_use", id: "toolu_1", name: "Read", input: { path: "a.mjs" } },
  ]);
});

test("stream: a lone CR at a chunk tail stays literal content when no LF follows", async () => {
  // CR is legal JSON whitespace; the chunk cut lands right after it. If the
  // held-back CR were dropped or turned into a line break, the payload would
  // split across lines and fail to parse.
  const deltaFrame = 'event: content_block_delta\ndata: {"index":0,\r"delta":{"type":"text_delta","text":"尾"}}\n\n';
  const cut = deltaFrame.indexOf("\r") + 1;
  const chunks = [
    frame("message_start", { type: "message_start", message: { id: "msg_cr_tail", role: "assistant", model: "m", usage: { input_tokens: 1, output_tokens: 0 } } }),
    frame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    deltaFrame.slice(0, cut),
    deltaFrame.slice(cut),
    frame("content_block_stop", { type: "content_block_stop", index: 0 }),
    frame("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }),
    frame("message_stop", { type: "message_stop" }),
  ];
  for (const iterable of [false, true]) {
    const deltas = [];
    const result = await callMessages({
      route: ROUTE,
      messages: MESSAGES,
      stream: true,
      onTextDelta: (text) => deltas.push(text),
      fetchImpl: chunkedSseFetch(chunks, { iterable }),
    });
    assert.deepEqual(deltas, ["尾"], `the literal CR survives the chunk seam (iterable=${iterable})`);
    assert.equal(result.text, "尾");
    assert.equal(result.stopReason, "end_turn");
  }
});

test("stream: a lone CR inside a line is not a line terminator", async () => {
  const body = [
    frame("message_start", { type: "message_start", message: { id: "msg_cr_mid", role: "assistant", model: "m", usage: { input_tokens: 1, output_tokens: 0 } } }),
    frame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    'event: content_block_delta\ndata: {"index":0,\r"delta":{"type":"text_delta","text":"中"}}\n\n',
    frame("content_block_stop", { type: "content_block_stop", index: 0 }),
    frame("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }),
    frame("message_stop", { type: "message_stop" }),
  ].join("");
  const deltas = [];
  const result = await callMessages({
    route: ROUTE,
    messages: MESSAGES,
    stream: true,
    onTextDelta: (text) => deltas.push(text),
    fetchImpl: chunkedSseFetch([body]),
  });
  assert.deepEqual(deltas, ["中"]);
  assert.equal(result.text, "中");
});

test("stream: a large frame spanning many chunks is reassembled intact", async () => {
  const big = "大".repeat(50_000);
  const body = [
    frame("message_start", { type: "message_start", message: { id: "msg_big", role: "assistant", model: "m", usage: { input_tokens: 1, output_tokens: 0 } } }),
    frame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    "event: content_block_delta\ndata: " + JSON.stringify({ index: 0, delta: { type: "text_delta", text: big } }) + "\n\n",
    frame("content_block_stop", { type: "content_block_stop", index: 0 }),
    frame("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 20_000 } }),
    frame("message_stop", { type: "message_stop" }),
  ].join("");
  const chunks = [];
  for (let i = 0; i < body.length; i += 101) chunks.push(body.slice(i, i + 101));
  assert.ok(chunks.length > 500);
  const deltas = [];
  const result = await callMessages({
    route: ROUTE,
    messages: MESSAGES,
    stream: true,
    onTextDelta: (text) => deltas.push(text),
    fetchImpl: chunkedSseFetch(chunks),
  });
  assert.equal(deltas.length, 1);
  assert.equal(deltas[0], big);
  assert.equal(result.text, big);
});

test("stream: a chunk carrying several complete frames dispatches every frame in order", async () => {
  const frames = [
    frame("message_start", { type: "message_start", message: { id: "msg_multi", role: "assistant", model: "m", usage: { input_tokens: 1, output_tokens: 0 } } }),
    frame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "一" } }),
    frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "二" } }),
    frame("content_block_stop", { type: "content_block_stop", index: 0 }),
    frame("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }),
    frame("message_stop", { type: "message_stop" }),
  ];
  const layouts = [
    [frames.join("")], // one chunk carrying the whole turn
    [frames.slice(0, 4).join(""), frames.slice(4).join("")], // two chunks, several frames each
  ];
  for (const chunks of layouts) {
    const deltas = [];
    const result = await callMessages({
      route: ROUTE,
      messages: MESSAGES,
      stream: true,
      onTextDelta: (text) => deltas.push(text),
      fetchImpl: chunkedSseFetch(chunks),
    });
    assert.deepEqual(deltas, ["一", "二"]);
    assert.equal(result.text, "一二");
    assert.equal(result.stopReason, "end_turn");
  }
});

test("stream: an EOF residual frame without a terminating blank line is still dispatched", async () => {
  // The final message_stop frame arrives without its trailing blank line;
  // EOF flushes the residual buffer as one last frame (existing fallback).
  const body = streamBody().replace(/\n\n$/, "\n");
  assert.ok(body.endsWith("\n") && !body.endsWith("\n\n"));
  const deltas = [];
  const result = await callMessages({
    route: ROUTE,
    messages: MESSAGES,
    stream: true,
    onTextDelta: (text) => deltas.push(text),
    fetchImpl: chunkedSseFetch([body.slice(0, -7), body.slice(-7)]),
  });
  assert.deepEqual(deltas, ["先", "读文件"]);
  assert.equal(result.text, "先读文件");
  assert.equal(result.stopReason, "tool_use");
});

test("stream: an EOF residual frame with unparsable JSON is still a mid-stream error", async () => {
  const body =
    frame("message_start", { type: "message_start", message: { id: "msg_res_bad", role: "assistant", model: "m", usage: { input_tokens: 1 } } }) +
    'event: content_block_delta\ndata: {"index":0,"delta":\n';
  await assert.rejects(
    callMessages({
      route: ROUTE,
      messages: MESSAGES,
      stream: true,
      fetchImpl: chunkedSseFetch([body]),
    }),
    (err) => err.code === "llm_upstream_stream_error" && /JSON/.test(err.message),
  );
});

test("stream: frames after message_stop are ignored within a chunk and later chunks are never read", async () => {
  const frames = [
    frame("message_start", { type: "message_start", message: { id: "msg_early", role: "assistant", model: "m", usage: { input_tokens: 1, output_tokens: 0 } } }),
    frame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "前" } }),
    frame("content_block_stop", { type: "content_block_stop", index: 0 }),
    frame("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }),
    frame("message_stop", { type: "message_stop" }),
  ];
  const late = frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "后" } });
  const chunks = [
    frames.join("") + late, // message_stop and the late frame in the same chunk
    late + frame("message_stop", { type: "message_stop" }), // a later chunk that must never be read
  ];
  const deltas = [];
  const result = await callMessages({
    route: ROUTE,
    messages: MESSAGES,
    stream: true,
    onTextDelta: (text) => deltas.push(text),
    fetchImpl: chunkedSseFetch(chunks),
  });
  assert.deepEqual(deltas, ["前"]);
  assert.equal(result.text, "前");
});

test("stream: a no-frame buffered JSON answer delivered as body chunks still takes the fallback", async () => {
  const message = {
    id: "msg_buffered_stream",
    type: "message",
    role: "assistant",
    model: "m",
    content: [{ type: "text", text: "分段缓冲" }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 2, output_tokens: 4 },
  };
  const raw = JSON.stringify(message);
  const chunks = [];
  for (let i = 0; i < raw.length; i += 37) chunks.push(raw.slice(i, i + 37));
  const deltas = [];
  const result = await callMessages({
    route: ROUTE,
    messages: MESSAGES,
    stream: true,
    onTextDelta: (text) => deltas.push(text),
    fetchImpl: chunkedSseFetch(chunks),
  });
  assert.deepEqual(deltas, []);
  assert.equal(result.text, "分段缓冲");
  assert.equal(result.stopReason, "end_turn");
  assert.deepEqual(result.usage, { input_tokens: 2, output_tokens: 4 });
});

test("stream: a large frame delivered byte by byte touches linear characters, not the whole buffer per chunk", async () => {
  // Regression tripwire for the old per-chunk whole-buffer replace/rescan
  // (O(n²) on fragmented streams): count the characters handed to the SSE
  // parser's String#replace(/\r\n/g) and String#indexOf("\n\n") calls — a
  // whole-buffer rescan per chunk sums to ~n², an incremental scan to ~2n.
  const big = "x".repeat(30_000);
  const body = [
    frame("message_start", { type: "message_start", message: { id: "msg_perf", role: "assistant", model: "m", usage: { input_tokens: 1, output_tokens: 0 } } }),
    frame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    "event: content_block_delta\ndata: " + JSON.stringify({ index: 0, delta: { type: "text_delta", text: big } }) + "\n\n",
    frame("content_block_stop", { type: "content_block_stop", index: 0 }),
    frame("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 30_000 } }),
    frame("message_stop", { type: "message_stop" }),
  ].join("");
  const encoded = new TextEncoder().encode(body);
  const originalReplace = String.prototype.replace;
  const originalIndexOf = String.prototype.indexOf;
  let scanned = 0;
  String.prototype.replace = function (pattern, ...rest) {
    if (pattern instanceof RegExp && pattern.source === "\\r\\n" && pattern.flags === "g") scanned += this.length;
    return originalReplace.call(this, pattern, ...rest);
  };
  String.prototype.indexOf = function (search, fromIndex) {
    if (search === "\n\n") scanned += this.length;
    return originalIndexOf.call(this, search, fromIndex);
  };
  let result;
  try {
    result = await callMessages({
      route: ROUTE,
      messages: MESSAGES,
      stream: true,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => body,
        // An async-iterable transport (the node:http branch of pumpSseBody):
        // every byte is its own chunk of one growing unframed frame.
        body: {
          async *[Symbol.asyncIterator]() {
            for (let i = 0; i < encoded.length; i++) yield encoded.subarray(i, i + 1);
          },
        },
      }),
    });
  } finally {
    String.prototype.replace = originalReplace;
    String.prototype.indexOf = originalIndexOf;
  }
  assert.equal(result.text, big);
  assert.ok(
    scanned < 20 * encoded.length,
    `SSE scan touched ${scanned} characters for a ${encoded.length}-byte byte-per-chunk frame (quadratic rescan?)`,
  );
});

test("non-stream: nothing about the buffered path changed (byte-identical request and result)", async () => {
  const seen = [];
  const message = {
    id: "msg_buffered",
    type: "message",
    role: "assistant",
    model: "lead-model",
    content: [
      { type: "text", text: "缓冲" },
      { type: "tool_use", id: "toolu_b", name: "Read", input: { path: "b" } },
    ],
    stop_reason: "tool_use",
    stop_sequence: null,
    usage: { input_tokens: 4, output_tokens: 5 },
  };
  const result = await callMessages({
    route: ROUTE,
    messages: MESSAGES,
    system: "sys",
    tools: [{ name: "Read", input_schema: { type: "object" } }],
    maxTokens: 64,
    temperature: 0.2,
    topP: 0.9,
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      return { ok: true, status: 200, text: async () => JSON.stringify(message) };
    },
  });
  assert.equal(seen[0].init.body, JSON.stringify({
    model: "lead-model",
    messages: MESSAGES,
    max_tokens: 64,
    stream: false,
    system: "sys",
    tools: [{ name: "Read", input_schema: { type: "object" } }],
    temperature: 0.2,
    top_p: 0.9,
  }), "the buffered request body is unchanged");
  assert.equal(seen[0].init.headers.accept, "application/json");
  assert.equal("stream" in seen[0].init, false, "the buffered path does not ask the transport for a stream");
  assert.deepEqual(result.message, message);
  assert.deepEqual(result.content, message.content);
  assert.equal(result.text, "缓冲");
  assert.deepEqual(result.toolUses, [message.content[1]]);
  assert.deepEqual(result.usage, { input_tokens: 4, output_tokens: 5 });
  assert.equal(result.stopReason, "tool_use");
  assert.equal(result.degraded, false);
});

test("non-object tool_use inputs normalize to {_raw} in content, toolUses and message.content (buffered and streamed)", async () => {
  const bufferedMessage = {
    id: "msg_raw_buffered",
    type: "message",
    role: "assistant",
    model: "lead-model",
    content: [
      { type: "tool_use", id: "toolu_raw", name: "Read", input: "raw string" },
      { type: "tool_use", id: "toolu_null", name: "Read", input: null },
      { type: "tool_use", id: "toolu_arr", name: "Read", input: [1, 2] },
    ],
    stop_reason: "tool_use",
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  const buffered = await callMessages({
    route: ROUTE,
    messages: MESSAGES,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(bufferedMessage) }),
  });
  assert.deepEqual(buffered.content[0].input, { _raw: "raw string" });
  assert.deepEqual(buffered.toolUses[0].input, { _raw: "raw string" });
  assert.deepEqual(buffered.message.content[0].input, { _raw: "raw string" });
  assert.deepEqual(buffered.content[1].input, { _raw: null });
  assert.deepEqual(buffered.toolUses[1].input, { _raw: null });
  assert.deepEqual(buffered.message.content[1].input, { _raw: null });
  assert.deepEqual(buffered.content[2].input, { _raw: [1, 2] });
  assert.deepEqual(buffered.toolUses[2].input, { _raw: [1, 2] });
  assert.deepEqual(buffered.message.content[2].input, { _raw: [1, 2] });

  const streamBody = [
    frame("message_start", { type: "message_start", message: { id: "msg_raw_stream", role: "assistant", model: "m", usage: { input_tokens: 1, output_tokens: 0 } } }),
    frame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_stream", name: "Read", input: {} } }),
    frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "\"stream raw\"" } }),
    frame("content_block_stop", { type: "content_block_stop", index: 0 }),
    frame("content_block_start", { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_start_raw", name: "Read", input: "start raw" } }),
    frame("content_block_stop", { type: "content_block_stop", index: 1 }),
    frame("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } }),
    frame("message_stop", { type: "message_stop" }),
  ].join("");
  const streamed = await callMessages({ route: ROUTE, messages: MESSAGES, stream: true, fetchImpl: sseFetch(streamBody) });
  assert.deepEqual(streamed.content[0].input, { _raw: "stream raw" });
  assert.deepEqual(streamed.toolUses[0].input, { _raw: "stream raw" });
  assert.deepEqual(streamed.message.content[0].input, { _raw: "stream raw" });
  assert.deepEqual(streamed.content[1].input, { _raw: "start raw" });
  assert.deepEqual(streamed.toolUses[1].input, { _raw: "start raw" });
  assert.deepEqual(streamed.message.content[1].input, { _raw: "start raw" });
});

test("a non-array message content is preserved and not misreported as degraded", async () => {
  const message = {
    id: "msg_string_content",
    type: "message",
    role: "assistant",
    model: "m",
    content: "plain body",
    stop_reason: "end_turn",
    usage: null,
  };
  const result = await callMessages({
    route: ROUTE,
    messages: MESSAGES,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(message) }),
  });
  assert.equal(result.message.content, "plain body");
  assert.deepEqual(result.content, []);
  assert.equal(result.degraded, false);
});
