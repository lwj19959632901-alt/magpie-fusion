// gateway/worker.mjs bounded transport retry tests (0.13.0).
import test from "node:test";
import assert from "node:assert/strict";

import { createWorkerLoop } from "../gateway/worker.mjs";
import { swarmError } from "../src/paths.mjs";

const WORKER_ROUTE = { providerId: "p-worker", modelId: "worker-model", baseUrl: "http://127.0.0.1:3/v1", apiKey: "k" };

function textResponse(text = "ok") {
  return {
    content: [{ type: "text", text }],
    text,
    toolUses: [],
    usage: { input_tokens: 1, output_tokens: 1 },
    durationMs: 1,
  };
}

/** A loop whose callLlm runs the given scripted outcome list. */
function makeLoop(outcomes, extra = {}) {
  const calls = [];
  const onCallRecords = [];
  const loop = createWorkerLoop({
    route: WORKER_ROUTE,
    system: "worker prompt",
    tools: [],
    maxTokens: 100,
    retryDelayMs: 0,
    callLlm: async (request) => {
      calls.push(request);
      const next = outcomes.shift();
      if (!next) throw new Error("script exhausted");
      if (next instanceof Error) throw next;
      return next;
    },
    onCall: (entry) => onCallRecords.push(entry),
    ...extra,
  });
  loop.start("brief");
  return { loop, calls, onCallRecords };
}

test("worker retry: transient transport errors recover on the single default retry", async () => {
  const transient = [
    ["llm_upstream_unreachable", swarmError("llm_upstream_unreachable", "connect ECONNREFUSED")],
    ["llm_timeout", swarmError("llm_timeout", "upstream did not answer within 100 ms")],
    ["llm_upstream_status 503", swarmError("llm_upstream_status", "p-worker/worker-model 返回 HTTP 503", { status: 503 })],
  ];
  for (const [label, err] of transient) {
    const { loop, calls, onCallRecords } = makeLoop([err, textResponse(`recovered after ${label}`)]);
    const outcome = await loop.step();
    assert.equal(calls.length, 2, `${label}: one retry => two attempts`);
    assert.equal(outcome.kind, "incomplete", label);
    assert.equal(outcome.text, `recovered after ${label}`);
    assert.deepEqual(
      onCallRecords.map((entry) => entry.status),
      ["error", "text"],
      `${label}: the failed attempt and the successful attempt are both recorded`,
    );
  }
});

test("worker retry: exhausted retries return the final error kind after maxTransportRetries+1 attempts", async () => {
  const { loop, calls, onCallRecords } = makeLoop([
    swarmError("llm_timeout", "first timeout"),
    swarmError("llm_timeout", "second timeout"),
  ]);
  const outcome = await loop.step();
  assert.equal(calls.length, 2, "default maxTransportRetries 1 => 2 attempts");
  assert.equal(outcome.kind, "error");
  assert.equal(outcome.error.code, "llm_timeout");
  assert.match(outcome.message, /second timeout/);
  assert.equal(onCallRecords.length, 2);
  assert.ok(onCallRecords.every((entry) => entry.status === "error"));

  // Explicit budget of 2 retries => 3 attempts, final error wins.
  const explicit = makeLoop(
    [
      swarmError("llm_upstream_unreachable", "down 1"),
      swarmError("llm_upstream_unreachable", "down 2"),
      swarmError("llm_upstream_unreachable", "down 3"),
    ],
    { maxTransportRetries: 2 },
  );
  const outcome2 = await explicit.loop.step();
  assert.equal(explicit.calls.length, 3);
  assert.equal(outcome2.kind, "error");
  assert.match(outcome2.message, /down 3/);

  // maxTransportRetries: 0 disables retries entirely.
  const disabled = makeLoop([swarmError("llm_timeout", "no retry")], { maxTransportRetries: 0 });
  const outcome3 = await disabled.loop.step();
  assert.equal(disabled.calls.length, 1);
  assert.equal(outcome3.kind, "error");
});

test("worker retry: non-retryable errors are attempted exactly once", async () => {
  const cases = [
    ["llm_upstream_invalid_json", swarmError("llm_upstream_invalid_json", "返回的不是 JSON")],
    ["llm_upstream_stream_error", swarmError("llm_upstream_stream_error", "流中断")],
    ["llm_aborted", swarmError("llm_aborted", "LLM call aborted")],
    ["llm_upstream_status 429", swarmError("llm_upstream_status", "返回 HTTP 429", { status: 429 })],
    ["llm_upstream_status 404", swarmError("llm_upstream_status", "返回 HTTP 404", { status: 404 })],
    ["AbortError", Object.assign(new Error("aborted"), { name: "AbortError" })],
    ["generic error", new Error("boom")],
  ];
  for (const [label, err] of cases) {
    const { loop, calls } = makeLoop([err, textResponse("must not be reached")]);
    const outcome = await loop.step();
    assert.equal(calls.length, 1, `${label}: never retried`);
    assert.equal(outcome.kind, "error", label);
    assert.equal(outcome.message, String(err.message));
  }
});

test("worker retry: gateway no-retry and positive Retry-After hints suppress the bounded retry", async () => {
  const hinted = [
    ["X-Should-Retry:false on 503", swarmError("llm_upstream_status", "返回 HTTP 503", { status: 503, shouldRetry: false })],
    ["Retry-After on 503", swarmError("llm_upstream_status", "返回 HTTP 503", { status: 503, retryAfterMs: 120_000 })],
    ["Retry-After on 429", swarmError("llm_upstream_status", "返回 HTTP 429", { status: 429, retryAfterMs: 1_000 })],
    ["timeout with Retry-After", swarmError("llm_timeout", "timed out", { retryAfterMs: 500 })],
  ];
  for (const [label, err] of hinted) {
    const { loop, calls } = makeLoop([err, textResponse("must not be reached")]);
    const outcome = await loop.step();
    assert.equal(calls.length, 1, label);
    assert.equal(outcome.kind, "error", label);
  }
  const { loop, calls } = makeLoop([swarmError("llm_upstream_status", "返回 HTTP 503", { status: 503, shouldRetry: true }), textResponse("ok")]);
  const outcome = await loop.step();
  assert.equal(calls.length, 2, "explicit X-Should-Retry:true does not suppress the retry");
  assert.equal(outcome.text, "ok");
});

test("worker retry: abort during backoff stops immediately without a second attempt", async () => {
  const controller = new AbortController();
  let callCount = 0;
  const loop = createWorkerLoop({
    route: WORKER_ROUTE,
    system: "worker prompt",
    tools: [],
    // A long backoff that would make the test time out if abort did not cut it.
    retryDelayMs: 10_000,
    maxTransportRetries: 1,
    callLlm: async () => {
      callCount += 1;
      throw swarmError("llm_upstream_unreachable", "connect ECONNREFUSED");
    },
  });
  loop.start("brief");
  const startedAt = Date.now();
  const abortTimer = setTimeout(() => controller.abort(), 20);
  try {
    const outcome = await loop.step(controller.signal);
    const elapsed = Date.now() - startedAt;
    assert.equal(callCount, 1, "no retry call after the abort");
    assert.equal(outcome.kind, "error");
    assert.ok(elapsed < 1000, `abort cut the 10s backoff short (elapsed ${elapsed} ms)`);
  } finally {
    clearTimeout(abortTimer);
  }
});

test("worker retry: no retry when the signal is already aborted", async () => {
  const controller = new AbortController();
  controller.abort();
  const { loop, calls } = makeLoop([
    swarmError("llm_upstream_unreachable", "connect ECONNREFUSED"),
    textResponse("must not run"),
  ]);
  const outcome = await loop.step(controller.signal);
  assert.equal(calls.length, 1, "a pre-aborted signal disables the retry");
  assert.equal(outcome.kind, "error");
});

test("worker retry: loop.abort() during backoff resolves as aborted", async () => {
  let callCount = 0;
  const loop = createWorkerLoop({
    route: WORKER_ROUTE,
    system: "worker prompt",
    tools: [],
    retryDelayMs: 10_000,
    maxTransportRetries: 1,
    callLlm: async () => {
      callCount += 1;
      throw swarmError("llm_timeout", "slow upstream");
    },
  });
  loop.start("brief");
  const startedAt = Date.now();
  setTimeout(() => loop.abort("user stopped"), 20);
  const outcome = await loop.step();
  const elapsed = Date.now() - startedAt;
  assert.equal(callCount, 1, "aborted wait never retries");
  assert.equal(outcome.kind, "aborted");
  assert.equal(outcome.reason, "user stopped");
  assert.ok(elapsed < 1000, `abort cut the backoff short (elapsed ${elapsed} ms)`);
});

test("worker telemetry: a max_tokens step records status truncated; stopReason is not invented", async () => {
  // llm.mjs returns stopReason/degraded verbatim; the loop encodes truncation
  // through the status column (no gateway_worker_calls migration).
  const { loop, onCallRecords } = makeLoop([
    {
      content: [{ type: "text", text: "答案被截断的前半…" }],
      text: "答案被截断的前半…",
      toolUses: [],
      usage: { input_tokens: 10, output_tokens: 100 },
      stopReason: "max_tokens",
      degraded: false,
      durationMs: 5,
    },
  ]);
  const outcome = await loop.step();
  assert.equal(outcome.kind, "incomplete");
  assert.equal(onCallRecords.length, 1);
  assert.equal(onCallRecords[0].status, "truncated", "max_tokens encodes as status truncated");
  assert.equal(onCallRecords[0].degraded, false);
});

test("worker telemetry: degraded (answered-but-empty) and normal text keep their statuses", async () => {
  // Degraded: stop_reason end_turn but no text blocks — status stays "text",
  // degraded rides the record so metrics can tell the two apart.
  const { loop, onCallRecords } = makeLoop([
    { content: [{ type: "thinking", thinking: "只想到这里" }], text: "", toolUses: [], usage: null, stopReason: "end_turn", degraded: true, durationMs: 3 },
  ]);
  await loop.step();
  assert.deepEqual(onCallRecords.map((entry) => entry.status), ["text"]);
  assert.equal(onCallRecords[0].degraded, true, "degraded rides the record without changing status");

  const { loop: loop2, onCallRecords: records2 } = makeLoop([textResponse("完整回答")]);
  await loop2.step();
  assert.deepEqual(records2.map((entry) => entry.status), ["text"]);
  assert.equal(records2[0].degraded, false);
});

test("worker passthrough: thinking and outputConfig reach the callLlm request", async () => {
  const thinking = { type: "enabled" };
  const outputConfig = { effort: "high" };
  const { loop, calls } = makeLoop([textResponse("ok")], { thinking, outputConfig });
  await loop.step();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].thinking, thinking);
  assert.equal(calls[0].outputConfig, outputConfig);
});
