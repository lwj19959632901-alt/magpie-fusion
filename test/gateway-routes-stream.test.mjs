// gateway/plugin/routes.mjs transport tests: the node:http fetch replacement
// and the self-loop sentinel, over a REAL local server.
//
// The contract these pin (contract §2):
//   * init.stream !== true  -> the promise settles only after the whole body is
//     buffered and the resolved object has NO body field (unchanged behavior);
//   * init.stream === true  -> the promise settles on the response HEADERS and
//     the resolved object adds `body`, an async iterable of Buffers, while
//     text() still returns the full body;
//   * the self-loop sentinel runs before EVERY HTTP write, streaming included.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { MAGPIE_API_KEY, createMagpieCallLlm, httpJsonFetch, resolveMagpieRoute } from "../gateway/plugin/routes.mjs";
import { callMessages } from "../gateway/llm.mjs";

const ROUTE = { providerId: "magpie", modelId: "dumate/kimi-k31", baseUrl: "http://127.0.0.1:1", apiKey: MAGPIE_API_KEY, role: "lead" };

/** Start a server with the given handler; returns { url, port }. */
async function startServer(t, handler) {
  const server = http.createServer(handler);
  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        // A deliberately stalled response would keep server.close() waiting.
        for (const socket of sockets) socket.destroy();
        server.close(resolve);
      }),
  );
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}/v1/messages`, port };
}

/** Keep the loop alive while an unref'd fuse is the only pending timer. */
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

/** Read a request body to completion. */
function readRequest(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function frame(name, data) {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

const SSE_ANSWER = [
  frame("message_start", { type: "message_start", message: { id: "msg_http", role: "assistant", model: "dumate/kimi-k31", usage: { input_tokens: 3, output_tokens: 0 } } }),
  frame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
  frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "第一块" } }),
  frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "第二块" } }),
  frame("content_block_stop", { type: "content_block_stop", index: 0 }),
  frame("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 90, output_tokens: 24 } }),
  frame("message_stop", { type: "message_stop" }),
].join("");

test("httpJsonFetch: without stream the body is buffered and no body field is exposed", async (t) => {
  const { url } = await startServer(t, (req, res) => {
    readRequest(req).then(() => {
      const raw = JSON.stringify({ id: "msg_json", content: [{ type: "text", text: "ok" }] });
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(raw), "x-gateway-probe": "buffered" });
      res.end(raw);
    });
  });
  const res = await httpJsonFetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(res.ok, true);
  assert.equal(res.status, 200);
  assert.equal("body" in res, false, "the buffered path exposes no stream");
  assert.equal(res.headers["x-gateway-probe"], "buffered", "buffered responses carry the gateway headers");
  assert.deepEqual(JSON.parse(await res.text()), { id: "msg_json", content: [{ type: "text", text: "ok" }] });
});

test("httpJsonFetch: with stream the promise settles on the headers and body is an async iterable", async (t) => {
  let release = null;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const { url } = await startServer(t, async (req, res) => {
    await readRequest(req);
    res.writeHead(200, { "content-type": "text/event-stream", "retry-after": "7", "x-should-retry": "false" });
    res.write(frame("message_start", { type: "message_start", message: { id: "msg_headers_first", role: "assistant", model: "m" } }));
    // The first frame is out, the rest is withheld: a headers-first promise
    // must already have settled by now.
    await gate;
    res.end(frame("message_stop", { type: "message_stop" }));
  });

  const res = await httpJsonFetch(url, { method: "POST", headers: {}, body: "{}", stream: true });
  assert.equal(res.ok, true);
  assert.equal(res.status, 200);
  assert.equal(typeof res.body?.[Symbol.asyncIterator], "function", "body is the IncomingMessage");
  assert.equal(res.headers["retry-after"], "7", "headers-first responses carry the gateway headers");
  assert.equal(res.headers["x-should-retry"], "false");
  assert.equal(typeof res.text, "function");

  const first = await res.body[Symbol.asyncIterator]().next();
  assert.match(Buffer.from(first.value).toString("utf8"), /message_start/, "the first frame is readable before the response ends");

  release();
  const rest = await res.text();
  assert.match(rest, /message_stop/, "text() still buffers whatever is left of the body");
});

test("httpJsonFetch: a streamed response is fully readable through body", async (t) => {
  const { url } = await startServer(t, async (req, res) => {
    await readRequest(req);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(SSE_ANSWER);
  });
  const res = await httpJsonFetch(url, { method: "POST", headers: {}, body: "{}", stream: true });
  const chunks = [];
  for await (const chunk of res.body) chunks.push(Buffer.from(chunk));
  assert.equal(Buffer.concat(chunks).toString("utf8"), SSE_ANSWER);
});

test("httpJsonFetch: a non-2xx streamed response still reports ok/status", async (t) => {
  const { url } = await startServer(t, async (req, res) => {
    await readRequest(req);
    res.writeHead(429, { "content-type": "application/json", "retry-after": "9", "x-should-retry": "false" });
    res.end("rate limited");
  });
  const res = await httpJsonFetch(url, { method: "POST", headers: {}, body: "{}", stream: true });
  assert.equal(res.ok, false);
  assert.equal(res.status, 429);
  assert.equal(res.headers["retry-after"], "9", "non-2xx streamed responses keep retry headers");
  assert.equal(res.headers["x-should-retry"], "false");
  assert.equal(await res.text(), "rate limited");
});

test("callMessages over httpJsonFetch: a gateway refusal carries status and retry hints", async (t) => {
  const { url } = await startServer(t, async (req, res) => {
    await readRequest(req);
    res.writeHead(404, {
      "content-type": "application/json",
      "retry-after": "42",
      "x-should-retry": "false",
    });
    res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "model not served" } }));
  });
  await assert.rejects(
    callMessages({
      route: { ...ROUTE, baseUrl: url.replace("/v1/messages", "") },
      messages: [{ role: "user", content: "hi" }],
      fetchImpl: httpJsonFetch,
    }),
    (err) =>
      err.code === "llm_upstream_status" &&
      err.details?.status === 404 &&
      err.details?.retryAfterMs === 42_000 &&
      err.details?.shouldRetry === false &&
      err.details?.retryHeaders?.["retry-after"] === "42" &&
      err.details?.retryHeaders?.["x-should-retry"] === "false",
  );
});

test("callMessages over httpJsonFetch: stream:true delivers deltas and the same aggregate", async (t) => {
  const seen = [];
  const { url } = await startServer(t, async (req, res) => {
    const body = JSON.parse(await readRequest(req));
    seen.push({ stream: body.stream, accept: req.headers.accept });
    res.writeHead(200, { "content-type": "text/event-stream" });
    // One frame per write, so the client sees them arrive one by one.
    for (const part of SSE_ANSWER.split(/(?<=\n\n)/)) res.write(part);
    res.end();
  });
  const deltas = [];
  const result = await callMessages({
    route: { ...ROUTE, baseUrl: url.replace(/\/v1\/messages$/, "") },
    messages: [{ role: "user", content: "hi" }],
    stream: true,
    onTextDelta: (text) => deltas.push(text),
    fetchImpl: httpJsonFetch,
  });
  assert.deepEqual(seen, [{ stream: true, accept: "text/event-stream" }]);
  assert.deepEqual(deltas, ["第一块", "第二块"]);
  assert.equal(result.text, "第一块第二块");
  assert.equal(result.stopReason, "end_turn");
  assert.deepEqual(result.usage, { input_tokens: 90, output_tokens: 24 });
  assert.equal(result.message.id, "msg_http");
});

test("callMessages over httpJsonFetch: the buffered path is unchanged", async (t) => {
  const seen = [];
  const { url } = await startServer(t, async (req, res) => {
    const body = JSON.parse(await readRequest(req));
    seen.push({ stream: body.stream, accept: req.headers.accept });
    const raw = JSON.stringify({
      id: "msg_buffered",
      type: "message",
      role: "assistant",
      model: body.model,
      content: [{ type: "text", text: "缓冲回答" }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 4, output_tokens: 3 },
    });
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(raw) });
    res.end(raw);
  });
  const result = await callMessages({
    route: { ...ROUTE, baseUrl: url.replace(/\/v1\/messages$/, "") },
    messages: [{ role: "user", content: "hi" }],
    fetchImpl: httpJsonFetch,
  });
  assert.deepEqual(seen, [{ stream: false, accept: "application/json" }]);
  assert.equal(result.text, "缓冲回答");
  assert.deepEqual(result.usage, { input_tokens: 4, output_tokens: 3 });
});

test("createMagpieCallLlm: the sentinel runs before the HTTP write on the streaming path too", async () => {
  const writes = [];
  let sentinelRuns = 0;
  const callLlm = createMagpieCallLlm({
    callMessages: async (request) => {
      // Stand in for callMessages: hand the transport a streaming request and
      // record whether the sentinel ran before the transport was reached.
      const fetchImpl = request.fetchImpl;
      await fetchImpl("http://127.0.0.1:1/v1/messages", { method: "POST", body: "{}", stream: true });
      return { content: [] };
    },
    fetchImpl: async (url, init) => {
      writes.push({ url, stream: init.stream });
      return { ok: true, status: 200, text: async () => "", body: null };
    },
  });

  // A self-loop route is refused before the route is even handed to the LLM
  // caller, and again inside the transport wrapper.
  await assert.rejects(
    callLlm({ route: { providerId: "magpie", modelId: "fusion/auto", baseUrl: "http://127.0.0.1:3425", apiKey: MAGPIE_API_KEY, role: "lead" } }),
    /lead\/worker 不能指向 fusion 自身/,
  );
  // The sentinel is case-insensitive: a mixed-case provider segment is still fusion itself.
  await assert.rejects(
    callLlm({ route: { providerId: "magpie", modelId: "Fusion/auto", baseUrl: "http://127.0.0.1:3425", apiKey: MAGPIE_API_KEY, role: "lead" } }),
    /lead\/worker 不能指向 fusion 自身/,
  );
  assert.deepEqual(writes, [], "no HTTP write for a self-loop route");

  // A route that only becomes self-referential between the two checks is still
  // caught right before the write.
  const route = resolveMagpieRoute("dumate/kimi-k31");
  const mutable = { ...route };
  const llm = createMagpieCallLlm({
    callMessages: async (request) => {
      mutable.modelId = "FUSION/auto";
      sentinelRuns += 1;
      await request.fetchImpl("http://127.0.0.1:1/v1/messages", { method: "POST", body: "{}", stream: true });
      return { content: [] };
    },
    fetchImpl: async () => {
      writes.push({ url: "http://127.0.0.1:1/v1/messages", stream: true });
      return { ok: true, status: 200, text: async () => "", body: null };
    },
  });
  await assert.rejects(llm({ route: mutable }), /lead\/worker 不能指向 fusion 自身/);
  assert.equal(sentinelRuns, 1, "the caller's own LLM step ran once");
  assert.deepEqual(writes, [], "the sentinel refused the write after the route changed");

  // The normal route reaches the transport with the streaming flag intact.
  const ok = createMagpieCallLlm({
    callMessages: async (request) => {
      await request.fetchImpl("http://127.0.0.1:1/v1/messages", { method: "POST", body: "{}", stream: true });
      return { content: [] };
    },
    fetchImpl: async (url, init) => {
      writes.push({ url, stream: init.stream });
      return { ok: true, status: 200, text: async () => "", body: null };
    },
  });
  await ok({ route: resolveMagpieRoute("dumate/kimi-k31") });
  assert.deepEqual(writes, [{ url: "http://127.0.0.1:1/v1/messages", stream: true }]);
});

test("callMessages over httpJsonFetch: a socket destroyed mid-stream is llm_upstream_stream_error", async (t) => {
  const { url } = await startServer(t, async (req, res) => {
    await readRequest(req);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(frame("message_start", { type: "message_start", message: { id: "msg_drop", role: "assistant", model: "m" } }));
    res.write(frame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
    res.write(frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "半句" } }));
    // No message_stop: the connection dies under the reader.
    setTimeout(() => res.socket.destroy(), 20);
  });
  const deltas = [];
  await assert.rejects(
    callMessages({
      route: { ...ROUTE, baseUrl: url.replace(/\/v1\/messages$/, "") },
      messages: [{ role: "user", content: "hi" }],
      stream: true,
      onTextDelta: (text) => deltas.push(text),
      fetchImpl: httpJsonFetch,
    }),
    (err) => err.code === "llm_upstream_stream_error",
  );
  assert.deepEqual(deltas, ["半句"], "what was already delivered stays delivered");
});

test("callMessages over httpJsonFetch: a stalled stream body trips the fuse (llm_timeout)", async (t) => {
  const { url } = await startServer(t, async (req, res) => {
    await readRequest(req);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(frame("message_start", { type: "message_start", message: { id: "msg_stall", role: "assistant", model: "m" } }));
    // Headers and one frame are out; the body never finishes.
  });
  const promise = callMessages({
    route: { ...ROUTE, baseUrl: url.replace(/\/v1\/messages$/, "") },
    messages: [{ role: "user", content: "hi" }],
    stream: true,
    timeoutMs: 60,
    fetchImpl: httpJsonFetch,
  });
  const expectation = assert.rejects(promise, (err) => err.code === "llm_timeout");
  await keepAliveWhile(promise);
  await expectation;
});

test("callMessages over httpJsonFetch: a client abort mid-stream surfaces llm_aborted", async (t) => {
  const { url } = await startServer(t, async (req, res) => {
    await readRequest(req);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(frame("message_start", { type: "message_start", message: { id: "msg_abort", role: "assistant", model: "m" } }));
  });
  const controller = new AbortController();
  const promise = callMessages({
    route: { ...ROUTE, baseUrl: url.replace(/\/v1\/messages$/, "") },
    messages: [{ role: "user", content: "hi" }],
    stream: true,
    signal: controller.signal,
    timeoutMs: 5_000,
    fetchImpl: httpJsonFetch,
  });
  const expectation = assert.rejects(promise, (err) => err.code === "llm_aborted");
  setTimeout(() => controller.abort(), 40);
  await keepAliveWhile(promise);
  await expectation;
});
