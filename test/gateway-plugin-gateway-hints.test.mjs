// Plugin engine gateway retry-contract tests (0.18.0): a terminal upstream
// refusal keeps the real HTTP status and Retry-After / X-Should-Retry headers
// on both buffered and pre-stream JSON error Responses.
import test from "node:test";
import assert from "node:assert/strict";

import { createFusionEngine } from "../gateway/plugin/engine.mjs";
import { createGatewayStore } from "../gateway/store.mjs";
import { fusionError } from "../src/paths.mjs";

const LEAD = "dumate/kimi-k31";
const WORKER = "workbuddy/hy4flash";

function engineWith(callLlm) {
  const store = createGatewayStore({ file: ":memory:" });
  const engine = createFusionEngine({
    leadModel: LEAD,
    workerModel: WORKER,
    store,
    callLlm,
    log: () => {},
  });
  return engine;
}

test("respond surfaces the gateway HTTP status and retry headers on a terminal lead refusal", async () => {
  const refusal = () =>
    fusionError("llm_upstream_status", "dumate/kimi-k31 返回 HTTP 429", {
      status: 429,
      retryAfterMs: 45_000,
      shouldRetry: false,
      retryHeaders: { "retry-after": "45", "x-should-retry": "false" },
    });
  const engine = engineWith(async () => {
    throw refusal();
  });
  try {
    const nonStream = await engine.respond({
      body: { model: "auto", stream: false, max_tokens: 32, messages: [{ role: "user", content: "hi" }] },
      sessionKey: "test-hint-1",
    });
    assert.equal(nonStream.status, 429);
    assert.equal(nonStream.headers.get("retry-after"), "45");
    assert.equal(nonStream.headers.get("x-should-retry"), "false");
    assert.equal((await nonStream.json()).type, "error");

    const streamed = await engine.respond({
      body: { model: "auto", stream: true, max_tokens: 32, messages: [{ role: "user", content: "hi" }] },
      sessionKey: "test-hint-1",
    });
    assert.equal(streamed.status, 429);
    assert.equal(streamed.headers.get("retry-after"), "45");
    assert.equal(streamed.headers.get("x-should-retry"), "false");
    assert.ok(streamed.headers.get("content-type").includes("application/json"));
    assert.equal((await streamed.json()).type, "error");
  } finally {
    engine.close();
  }
});
