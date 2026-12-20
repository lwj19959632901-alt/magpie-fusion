// Plugin engine stream-commit tests (0.19.0): a streaming request keeps its
// HTTP status open until the first real body byte or terminal outcome, so a
// pre-output refusal reaches Magpie with the real status and retry headers
// (#10269). Once output starts, the stream boundary is unchanged.
import test from "node:test";
import assert from "node:assert/strict";

import { createFusionEngine } from "../gateway/plugin/engine.mjs";
import { createGatewayStore } from "../gateway/store.mjs";
import { fusionError } from "../src/paths.mjs";

const LEAD = "dumate/kimi-k31";
const WORKER = "workbuddy/hy4flash";

function engineWith(callLlm) {
  const store = createGatewayStore({ file: ":memory:" });
  return createFusionEngine({
    leadModel: LEAD,
    workerModel: WORKER,
    store,
    callLlm,
    log: () => {},
  });
}

function parseSse(text) {
  const events = [];
  let current = null;
  for (const line of text.split("\n")) {
    if (line === "") {
      if (current) events.push(current);
      current = null;
      continue;
    }
    const ev = /^event: (\S+)$/.exec(line);
    if (ev) {
      current = current ?? { event: null, data: null };
      current.event = ev[1];
      continue;
    }
    const data = /^data: (.*)$/.exec(line);
    if (data) {
      current = current ?? { event: null, data: null };
      current.data = data[1];
    }
  }
  if (current) events.push(current);
  return events;
}

function waitFor(predicate, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error("waitFor timeout"));
      setTimeout(tick, 5);
    };
    tick();
  });
}

test("delayed pre-output streaming refusal returns JSON with real status and retry headers", async () => {
  const DELAY_MS = 30;
  const engine = engineWith(async () => {
    await new Promise((resolve) => setTimeout(resolve, DELAY_MS));
    throw fusionError("llm_upstream_status", "dumate/kimi-k31 返回 HTTP 429", {
      status: 429,
      retryAfterMs: 9_000,
      shouldRetry: false,
      retryHeaders: { "retry-after": "9", "retry-after-ms": "9000", "x-should-retry": "false" },
    });
  });
  try {
    const started = Date.now();
    const response = await engine.respond({
      body: { model: "auto", stream: true, max_tokens: 32, messages: [{ role: "user", content: "hi" }] },
      sessionKey: "stream-delayed-refusal",
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= DELAY_MS - 5, `respond resolved before the refusal (${elapsed} ms)`);
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("retry-after"), "9");
    assert.equal(response.headers.get("retry-after-ms"), "9000");
    assert.equal(response.headers.get("x-should-retry"), "false");
    assert.ok(response.headers.get("content-type").includes("application/json"));
    const body = await response.json();
    assert.equal(body.type, "error");
    assert.match(body.error.message, /Fusion lead 调用失败/);
  } finally {
    engine.close();
  }
});

test("streaming respond waits for the first delta, then commits ping-first SSE", async () => {
  let captured = null;
  let release = null;
  const engine = engineWith((request) => {
    captured = request;
    return new Promise((resolve) => {
      release = () => {
        const content = [{ type: "text", text: "首段" }];
        resolve({
          message: { content },
          content,
          text: "首段",
          toolUses: [],
          usage: { input_tokens: 3, output_tokens: 2 },
          stopReason: "end_turn",
          durationMs: 1,
        });
      };
    });
  });
  try {
    const pending = engine.respond({
      body: { model: "auto", stream: true, max_tokens: 32, messages: [{ role: "user", content: "hi" }] },
      sessionKey: "stream-hold-delta",
    });
    let resolved = false;
    pending.then(
      () => {
        resolved = true;
      },
      () => {
        resolved = true;
      },
    );
    await waitFor(() => typeof captured?.onTextDelta === "function", 1000);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(resolved, false, "stream:true must not commit 200 before any output");
    assert.equal(typeof release, "function");

    captured.onTextDelta("先出");
    const response = await pending;
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/event-stream/);
    release();
    const events = parseSse(await response.text());
    assert.equal(events[0].event, "ping", "the committed stream still starts with ping");
    assert.equal(events[1].event, "message_start");
    const delta = events.find((event) => event.event === "content_block_delta");
    assert.ok(delta, "the streamed delta is present");
    assert.equal(JSON.parse(delta.data).delta.text, "先出");
    assert.equal(events[events.length - 1].event, "message_stop");
  } finally {
    engine.close();
  }
});

test("failure after the first delta stays an SSE error frame inside a 200 stream", async () => {
  const engine = engineWith(async (request) => {
    request.onTextDelta("半段");
    throw fusionError("llm_upstream_status", "dumate/kimi-k31 返回 HTTP 503", {
      status: 503,
      retryHeaders: { "retry-after": "2", "x-should-retry": "false" },
    });
  });
  try {
    const response = await engine.respond({
      body: { model: "auto", stream: true, max_tokens: 32, messages: [{ role: "user", content: "hi" }] },
      sessionKey: "stream-hold-late-error",
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/event-stream/);
    const text = await response.text();
    assert.ok(text.includes("event: ping"));
    assert.ok(text.includes("半段"));
    const events = parseSse(text);
    assert.ok(events.some((event) => event.event === "error"), "the post-output failure is an SSE error frame");
    assert.ok(!text.includes("retry-after"), "HTTP retry headers cannot follow a committed SSE response");
  } finally {
    engine.close();
  }
});
