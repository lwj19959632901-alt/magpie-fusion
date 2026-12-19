// gateway/llm.mjs tests: the REAL error mapping over an injected fetchImpl —
// the fuse must surface llm_timeout (P0: the old catch re-wrapped every abort
// as llm_aborted, so the timeout code never reached the failover logic), a
// client mid-flight abort must surface llm_aborted, and the upstream
// status/JSON failures keep their llm_upstream_* codes. These run the real
// callMessages promise chain (timer + AbortController + catch), not a faked
// callLlm classification.
import test from "node:test";
import assert from "node:assert/strict";

import { DEFAULT_LLM_TIMEOUT_MS, callMessages } from "../gateway/llm.mjs";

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
