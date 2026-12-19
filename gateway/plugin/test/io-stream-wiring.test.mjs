// Streaming wiring (contract §4/§5): createFusionEngine injects
// createStreamWriter into createCoordinator, and respond() passes
// streamDeltas: parsed.stream === true to coordinator.handleTurn.
import test from "node:test";
import assert from "node:assert/strict";

import { createFusionEngine } from "../engine.mjs";
import { createStreamWriter } from "../../session-bridge.mjs";

const LEAD = "dumate/kimi-k31";
const WORKER = "workbuddy/hy4flash";

function fakeStore() {
  return { closed: 0, close() { this.closed += 1; } };
}

test("createFusionEngine: passes streamWriter === createStreamWriter to the coordinator factory", () => {
  let received = null;
  const engine = createFusionEngine({
    leadModel: LEAD,
    workerModel: WORKER,
    store: fakeStore(),
    callLlm: async () => ({ content: [] }),
    coordinatorFactory(options) {
      received = options;
      return { handleTurn: async () => {}, abortSession() {}, close() {} };
    },
    log: () => {},
  });
  try {
    assert.ok(received, "the coordinator factory was called");
    assert.equal(received.streamWriter, createStreamWriter, "the real session-bridge writer factory is injected");
    assert.equal(received.leadRoute.modelId, LEAD);
    assert.equal(received.workerRoute.modelId, WORKER);
  } finally {
    engine.close();
  }
});

test("respond(): passes streamDeltas true only when parsed.stream === true", async () => {
  const calls = [];
  const engine = createFusionEngine({
    leadModel: LEAD,
    workerModel: WORKER,
    store: fakeStore(),
    callLlm: async () => ({ content: [] }),
    coordinatorFactory: () => ({
      handleTurn: async (args) => {
        calls.push(args);
        return { status: 200 };
      },
      abortSession() {},
      close() {},
    }),
    log: () => {},
  });
  try {
    const streaming = await engine.respond({
      body: { model: "auto", stream: true, messages: [{ role: "user", content: "hi" }] },
      sessionKey: "wire-stream-1",
    });
    assert.equal(streaming.status, 200);
    assert.match(streaming.headers.get("content-type"), /text\/event-stream/);
    await streaming.text();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].streamDeltas, true);
    assert.equal(calls[0].stream, undefined, "stream flag is not forwarded under a different name");
    assert.equal(calls[0].parsed.stream, true);
    assert.equal(calls[0].sessionKey, "wire-stream-1");

    const nonStreaming = await engine.respond({
      body: { model: "auto", stream: false, messages: [{ role: "user", content: "hi" }] },
      sessionKey: "wire-json-1",
    });
    assert.equal(nonStreaming.status, 200);
    await nonStreaming.text();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].streamDeltas, false);

    const omitted = await engine.respond({
      body: { model: "auto", messages: [{ role: "user", content: "hi" }] },
      sessionKey: "wire-omitted-1",
    });
    assert.equal(omitted.status, 200);
    await omitted.text();
    assert.equal(calls.length, 3);
    assert.equal(calls[2].streamDeltas, false, "an omitted stream flag is false");
  } finally {
    engine.close();
  }
});
