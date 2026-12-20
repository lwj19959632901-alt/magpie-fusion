// Magpie plugin engine tests: the self-produced Anthropic SSE envelope (ping
// first), non-stream JSON, the fusion self-loop refusals (lead, worker,
// runtime) and abort propagation through the LLM call and the session bridge.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { createFusionEngine } from "../gateway/plugin/engine.mjs";
import { assertNotFusionRoute, assertOutboundRoute, resolveMagpieRoute } from "../gateway/plugin/routes.mjs";
import { createGatewayStore } from "../gateway/store.mjs";

const LEAD = "dumate/kimi-k31";
const WORKER = "workbuddy/hy4flash";

function textLlm(text = "hello from fusion") {
  const calls = [];
  const fn = async (request) => {
    calls.push(request);
    const content = [{ type: "text", text }];
    return {
      message: { content },
      content,
      text,
      toolUses: [],
      usage: { input_tokens: 3, output_tokens: 2 },
      stopReason: "end_turn",
      durationMs: 1,
    };
  };
  fn.calls = calls;
  return fn;
}

function engineWith(callLlm, extra = {}) {
  const store = createGatewayStore({ file: ":memory:" });
  const engine = createFusionEngine({
    leadModel: LEAD,
    workerModel: WORKER,
    store,
    callLlm,
    log: () => {},
    ...extra,
  });
  return engine;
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

// ---- streaming envelope ---------------------------------------------------

test("respond(stream:true) produces ping -> message_start -> ... -> message_stop", async () => {
  const engine = engineWith(textLlm("流式回答"));
  try {
    const response = await engine.respond({
      body: { model: "auto", stream: true, max_tokens: 32, messages: [{ role: "user", content: "hi" }] },
      sessionKey: "stream-1",
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/event-stream/);
    const events = parseSse(await response.text());

    assert.equal(events[0].event, "ping", "the first frame must be the keepalive ping");
    assert.equal(events[1].event, "message_start");
    const types = events.slice(1).map((event) => event.event);
    assert.deepEqual(types, [
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]);
    const delta = JSON.parse(events[3].data);
    assert.deepEqual(delta.delta, { type: "text_delta", text: "流式回答" });
    const stop = JSON.parse(events[events.length - 1].data);
    assert.equal(stop.type, "message_stop");
    assert.equal(engine.coordinator.leadRoute.modelId, LEAD);
    assert.equal(engine.coordinator.workerRoute.modelId, WORKER);
  } finally {
    engine.close();
  }
});

test("respond(stream:false) returns one Anthropic JSON message without SSE frames", async () => {
  const engine = engineWith(textLlm("非流式"));
  try {
    const response = await engine.respond({
      body: { model: "auto", stream: false, max_tokens: 32, messages: [{ role: "user", content: "hi" }] },
      sessionKey: "json-1",
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /application\/json/);
    const message = await response.json();
    assert.equal(message.type, "message");
    assert.equal(message.role, "assistant");
    assert.deepEqual(message.content, [{ type: "text", text: "非流式" }]);
    assert.equal(message.stop_reason, "end_turn");
  } finally {
    engine.close();
  }
});

test("respond(stream:true) surfaces a pre-stream LLM failure as a JSON error Response", async () => {
  const engine = engineWith(async () => {
    throw new Error("upstream refused before any byte");
  });
  try {
    const response = await engine.respond({
      body: { model: "auto", stream: true, max_tokens: 32, messages: [{ role: "user", content: "hi" }] },
      sessionKey: "bad-1",
    });
    assert.equal(response.status, 502);
    assert.match(response.headers.get("content-type"), /application\/json/);
    const body = await response.json();
    assert.equal(body.type, "error");
    assert.match(body.error.message, /Fusion lead 调用失败.*upstream refused/);
  } finally {
    engine.close();
  }
});

test("an orphaned tool_result degrades into a fresh turn instead of refusing the request", async () => {
  const lines = [];
  const llm = textLlm("降级后继续");
  const engine = engineWith(llm, { log: (line) => lines.push(line) });
  try {
    const body = {
      model: "auto",
      stream: true,
      messages: [
        { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_never_issued", content: "x" }] },
      ],
    };
    const response = await engine.respond({ body, sessionKey: "unknown-1" });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/event-stream/);
    const events = parseSse(await response.text());
    assert.equal(events[0].event, "ping", "the degraded turn still streams the normal envelope");
    assert.equal(events[events.length - 1].event, "message_stop");
    const delta = events.map((event) => event.data && JSON.parse(event.data)).find((data) => data.delta?.type === "text_delta");
    assert.equal(delta.delta.text, "降级后继续");
    assert.ok(
      lines.some((line) => /orphaned tool_result/.test(line) && /toolu_never_issued/.test(line)),
      "the degrade logs the orphaned ids",
    );
    // The recovery hint rides the Lead path: appended AFTER the orphaned
    // tool_result inside the last surviving user message.
    const request = llm.calls[0];
    const lastUser = request.messages[request.messages.length - 1];
    assert.equal(lastUser.role, "user");
    const toolResultIndex = lastUser.content.findIndex((block) => block.type === "tool_result");
    const hintIndex = lastUser.content.findIndex((block) => block.type === "text" && /上一回合的执行状态已丢失/.test(block.text ?? ""));
    assert.ok(toolResultIndex >= 0, "the orphaned tool_result survives into the Lead history");
    assert.ok(hintIndex > toolResultIndex, "the hint lands after the orphaned tool_result blocks");
  } finally {
    engine.close();
  }
});

test("an orphan turn whose only user message is filtered still gets the recovery hint", async () => {
  // A tool_result for a toolu_fusionw_* id is dropped by sanitize (worker
  // commentary); when that was the ONLY user block, no user message survives
  // and the hint becomes a fresh user message on the Lead path.
  const llm = textLlm("只剩提示");
  const engine = engineWith(llm);
  try {
    const response = await engine.respond({
      body: {
        model: "auto",
        stream: false,
        messages: [
          { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_fusionw_dead", content: "x" }] },
        ],
      },
      sessionKey: "filtered-1",
    });
    assert.equal(response.status, 200);
    const request = llm.calls[0];
    const userMessages = request.messages.filter((message) => message.role === "user");
    assert.equal(userMessages.length, 1);
    assert.equal(userMessages[0].content.length, 1);
    assert.equal(userMessages[0].content[0].type, "text");
    assert.match(userMessages[0].content[0].text, /^\[提示\] 上一回合的执行状态已丢失/);
  } finally {
    engine.close();
  }
});

test("a partial tool_result batch still refuses with the waiting 400", async () => {
  const engine = engineWith(textLlm());
  try {
    // Two worker-owned pending ids under one session: answering only one is a
    // partial batch, and the "waiting" refusal must survive the degrade.
    const bridge = engine.coordinator.bridge;
    bridge.register({ id: "toolu_wait_a", owner: "worker", sessionKey: "wait-1", name: "Read" });
    bridge.register({ id: "toolu_wait_b", owner: "worker", sessionKey: "wait-1", name: "Glob" });
    const response = await engine.respond({
      body: {
        model: "auto",
        stream: false,
        messages: [
          { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_wait_a", content: "x" }] },
        ],
      },
      sessionKey: "wait-1",
    });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.type, "error");
    assert.equal(body.error.type, "invalid_request_error");
    assert.match(body.error.message, /仍在等待 1 个 tool_result.*toolu_wait_b/);
    // The refusal consumes nothing: both ids stay pending for the full batch.
    assert.deepEqual(
      bridge.forSession("wait-1").map((entry) => entry.id).sort(),
      ["toolu_wait_a", "toolu_wait_b"],
    );
  } finally {
    engine.close();
  }
});

test("mixed-owner tool_result ids degrade like other orphans and drop the residual pending", async () => {
  const lines = [];
  const llm = textLlm("混属降级");
  const engine = engineWith(llm, { log: (line) => lines.push(line) });
  try {
    // One lead-owned and one worker-owned id: classify reports unknown with
    // reason mixed-owners, which degrades through the same fresh-turn tail.
    const bridge = engine.coordinator.bridge;
    bridge.register({ id: "toolu_mix_lead", owner: "lead", sessionKey: "mixed-1", name: "Read" });
    bridge.register({ id: "toolu_mix_worker", owner: "worker", sessionKey: "mixed-1", name: "Glob" });
    const response = await engine.respond({
      body: {
        model: "auto",
        stream: false,
        messages: [
          {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "toolu_mix_lead", content: "x" },
              { type: "tool_result", tool_use_id: "toolu_mix_worker", content: "y" },
            ],
          },
        ],
      },
      sessionKey: "mixed-1",
    });
    assert.equal(response.status, 200);
    const message = await response.json();
    assert.deepEqual(message.content, [{ type: "text", text: "混属降级" }]);
    const degrade = lines.find((line) => /orphaned tool_result/.test(line));
    assert.ok(degrade, "the degrade logs the mixed batch");
    assert.match(degrade, /\(mixed-owners\)/);
    // The fresh-turn tail's abortSession dropped the residual pending entries.
    assert.equal(bridge.forSession("mixed-1").length, 0);
    // The recovery hint lands after BOTH tool_result blocks of that message.
    const request = llm.calls[0];
    const lastUser = request.messages[request.messages.length - 1];
    assert.deepEqual(
      lastUser.content.map((block) => block.type),
      ["tool_result", "tool_result", "text"],
      "the hint is appended after the surviving tool_result blocks",
    );
    assert.match(lastUser.content[2].text, /上一回合的执行状态已丢失/);
  } finally {
    engine.close();
  }
});

// ---- 🔴 self-loop sentinel ------------------------------------------------

test("self-loop: leadModel fusion/auto is refused at construction", () => {
  assert.throws(
    () =>
      createFusionEngine({
        leadModel: "fusion/auto",
        store: createGatewayStore({ file: ":memory:" }),
        callLlm: textLlm(),
        log: () => {},
      }),
    (err) => /lead\/worker 不能指向 fusion 自身/.test(err.message) && err.code === "fusion_self_route",
  );
});

test("self-loop: workerModel fusion/auto is refused at construction", () => {
  assert.throws(
    () =>
      createFusionEngine({
        leadModel: LEAD,
        workerModel: "fusion/auto",
        store: createGatewayStore({ file: ":memory:" }),
        callLlm: textLlm(),
        log: () => {},
      }),
    (err) => /lead\/worker 不能指向 fusion 自身/.test(err.message) && err.code === "fusion_self_route",
  );
});

test("self-loop: runtime assertion runs before every outbound HTTP write", () => {
  assert.throws(
    () => assertOutboundRoute({ modelId: "fusion/auto" }),
    /lead\/worker 不能指向 fusion 自身/,
  );
  assert.throws(
    () => assertNotFusionRoute("fusion/auto", { role: "worker" }),
    /lead\/worker 不能指向 fusion 自身/,
  );
  assert.doesNotThrow(() => assertOutboundRoute(resolveMagpieRoute(LEAD)));
});

// ---- abort ----------------------------------------------------------------

test("abort: signal aborts the in-flight LLM call and the pending session, not a 600s wait", async () => {
  let llmAborted = false;
  let calls = 0;
  const hangingLlm = (request) =>
    new Promise((resolve, reject) => {
      calls += 1;
      const onAbort = () => {
        llmAborted = true;
        reject(Object.assign(new Error("aborted by client"), { code: "llm_aborted" }));
      };
      if (!request.signal) return; // deliberately hang: the test then fails on timeout, not on a lie
      if (request.signal.aborted) return onAbort();
      request.signal.addEventListener("abort", onAbort, { once: true });
      // Silence the unused-variable warning without resolving.
      void resolve;
    });

  const engine = engineWith(hangingLlm);
  const controller = new AbortController();
  try {
    const pending = engine.respond({
      body: { model: "auto", stream: true, max_tokens: 32, messages: [{ role: "user", content: "hi" }] },
      sessionKey: "abort-1",
      signal: controller.signal,
    });
    await waitFor(() => calls > 0, 1000);
    const started = Date.now();
    controller.abort();
    const response = await pending;
    if (response.body) {
      const reader = response.body.getReader();
      while (!(await reader.read()).done) {
        // Drain; the sink closes on abort.
      }
    }
    const elapsed = Date.now() - started;

    assert.equal(llmAborted, true, "the LLM call must receive the abort signal");
    assert.ok(elapsed < 3000, `abort must be quick, took ${elapsed} ms`);
    const session = engine.coordinator.session("abort-1");
    assert.equal(session?.aborted, "client_aborted");
  } finally {
    engine.close();
  }
});
test("engine-created store disables local telemetry by default (opt-in telemetry:true writes usage)", async () => {
  const runTurn = async (extra = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-engine-telemetry-"));
    const dbFile = path.join(dir, "gateway-fusion.db");
    const engine = createFusionEngine({
      leadModel: LEAD,
      workerModel: WORKER,
      dataDir: dir,
      callLlm: textLlm("no telemetry"),
      log: () => {},
      ...extra,
    });
    try {
      const response = await engine.respond({
        body: { model: "auto", stream: false, max_tokens: 16, messages: [{ role: "user", content: "hi" }] },
        sessionKey: extra.sessionKey ?? "telemetry-off",
      });
      assert.equal(response.status, 200);
      await response.text();
    } finally {
      engine.close();
    }
    const db = new DatabaseSync(dbFile);
    const count = (table) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
    try {
      return {
        tasks: count("gateway_tasks"),
        usage: count("gateway_usage"),
        workerCalls: count("gateway_worker_calls"),
        receipts: count("gateway_receipts"),
      };
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  const off = await runTurn();
  assert.ok(off.tasks > 0, "task persistence still runs");
  assert.equal(off.usage, 0, "usage is not written by default");
  assert.equal(off.workerCalls, 0, "worker calls are not written by default");
  assert.equal(off.receipts, 0, "receipts are not written by default");

  const on = await runTurn({ telemetry: true, sessionKey: "telemetry-on" });
  assert.ok(on.tasks > 0);
  assert.ok(on.usage > 0, "telemetry:true opts back into usage rows");
});
