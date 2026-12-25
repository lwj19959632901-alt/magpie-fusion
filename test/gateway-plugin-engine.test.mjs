// Magpie plugin engine tests: the self-produced Anthropic SSE envelope (ping
// first), non-stream JSON, the swarm self-loop refusals (lead, worker,
// runtime) and abort propagation through the LLM call and the session bridge.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { createSwarmEngine } from "../gateway/plugin/engine.mjs";
import { assertNotSwarmRoute, assertOutboundRoute, resolveMagpieRoute } from "../gateway/plugin/routes.mjs";
import { createGatewayStore } from "../gateway/store.mjs";

const LEAD = "dumate/kimi-k31";
const WORKER = "workbuddy/hy4flash";

function textLlm(text = "hello from swarm") {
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
  const engine = createSwarmEngine({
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
    assert.match(body.error.message, /Swarm coordinator 调用失败.*upstream refused/);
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
    // request.messages is the live session array: later assistant appends
    // mutate it, so pick the last USER message rather than the tail.
    const lastUser = [...request.messages].reverse().find((message) => message.role === "user");
    assert.ok(lastUser, "a user message reaches the coordinator");
    const toolResultIndex = lastUser.content.findIndex((block) => block.type === "tool_result");
    const hintIndex = lastUser.content.findIndex((block) => block.type === "text" && /上一回合的执行状态已丢失/.test(block.text ?? ""));
    assert.ok(toolResultIndex >= 0, "the orphaned tool_result survives into the Lead history");
    assert.ok(hintIndex > toolResultIndex, "the hint lands after the orphaned tool_result blocks");
  } finally {
    engine.close();
  }
});

test("an orphan turn whose only user message is filtered still gets the recovery hint", async () => {
  // A tool_result for a toolu_swarmw_* id is dropped by sanitize (worker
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
          { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_swarmw_dead", content: "x" }] },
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

test("self-loop: leadModel swarm/auto is refused at construction", () => {
  assert.throws(
    () =>
      createSwarmEngine({
        leadModel: "swarm/auto",
        store: createGatewayStore({ file: ":memory:" }),
        callLlm: textLlm(),
        log: () => {},
      }),
    (err) => /lead\/worker 不能指向 swarm 自身/.test(err.message) && err.code === "swarm_self_route",
  );
});

test("self-loop: workerModel swarm/auto is refused at construction", () => {
  assert.throws(
    () =>
      createSwarmEngine({
        leadModel: LEAD,
        workerModel: "swarm/auto",
        store: createGatewayStore({ file: ":memory:" }),
        callLlm: textLlm(),
        log: () => {},
      }),
    (err) => /lead\/worker 不能指向 swarm 自身/.test(err.message) && err.code === "swarm_self_route",
  );
});

test("self-loop: runtime assertion runs before every outbound HTTP write", () => {
  assert.throws(
    () => assertOutboundRoute({ modelId: "swarm/auto" }),
    /lead\/worker 不能指向 swarm 自身/,
  );
  assert.throws(
    () => assertNotSwarmRoute("swarm/auto", { role: "worker" }),
    /lead\/worker 不能指向 swarm 自身/,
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
test("abort: a queued request aborted before it starts returns 499 without aborting the running turn", async () => {
  let release = null;
  const calls = [];
  const slowLlm = (request) => {
    calls.push(request);
    return new Promise((resolve) => {
      release = () => {
        const content = [{ type: "text", text: "first turn done" }];
        resolve({
          message: { content },
          content,
          text: "first turn done",
          toolUses: [],
          usage: { input_tokens: 1, output_tokens: 1 },
          stopReason: "end_turn",
          durationMs: 1,
        });
      };
    });
  };
  const engine = engineWith(slowLlm);
  const abortCalls = [];
  const originalAbort = engine.coordinator.abortSession;
  engine.coordinator.abortSession = (...args) => {
    abortCalls.push(args);
    return originalAbort.apply(engine.coordinator, args);
  };
  const controller = new AbortController();
  try {
    const first = engine.respond({
      body: { model: "auto", stream: false, max_tokens: 32, messages: [{ role: "user", content: "A" }] },
      sessionKey: "queued-abort",
    });
    await waitFor(() => calls.length === 1, 1000);
    const second = engine.respond({
      body: { model: "auto", stream: false, max_tokens: 32, messages: [{ role: "user", content: "B" }] },
      sessionKey: "queued-abort",
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(calls.length, 1, "B waits behind A in the session queue");
    controller.abort();
    const secondResponse = await second;
    assert.equal(secondResponse.status, 499);
    const secondBody = await secondResponse.json();
    assert.equal(secondBody.error.message, "请求已中止");
    release();
    const firstResponse = await first;
    assert.equal(firstResponse.status, 200);
    const firstBody = await firstResponse.json();
    assert.deepEqual(firstBody.content, [{ type: "text", text: "first turn done" }]);
    assert.equal(calls.length, 1, "the queued request never reached the LLM");
    assert.equal(abortCalls.length, 0, "the queued abort never called coordinator.abortSession");
    assert.equal(engine.coordinator.session("queued-abort")?.aborted, null);
  } finally {
    release?.();
    engine.close();
  }
});
test("pre-aborted request returns 499 and leaves a step-limit paused session resumable", async () => {
  const toolLlm = async () => {
    const content = [{ type: "tool_use", id: "r-1", name: "swarm_read", input: { sinceSeq: 0 } }];
    return {
      message: { content },
      content,
      text: "",
      toolUses: content,
      usage: { input_tokens: 1, output_tokens: 1 },
      stopReason: "tool_use",
      durationMs: 1,
    };
  };
  const engine = engineWith(toolLlm, { workflowOptions: { maxCoordinatorSteps: 1 } });
  try {
    const first = await engine.respond({
      body: { model: "auto", stream: false, max_tokens: 32, messages: [{ role: "user", content: "读看板" }] },
      sessionKey: "paused-preabort",
    });
    assert.equal(first.status, 200);
    const session = engine.coordinator.session("paused-preabort");
    assert.equal(session?.pausedByStepLimit, true);
    const controller = new AbortController();
    controller.abort();
    const response = await engine.respond({
      body: { model: "auto", stream: false, max_tokens: 32, messages: [{ role: "user", content: "继续" }] },
      sessionKey: "paused-preabort",
      signal: controller.signal,
    });
    assert.equal(response.status, 499);
    const body = await response.json();
    assert.equal(body.error.message, "请求已中止");
    assert.equal(session.pausedByStepLimit, true, "the pre-aborted request did not clear the resumable pause");
    assert.equal(session.aborted, null);
  } finally {
    engine.close();
  }
});
test("engine-created store disables local usage stats by default (opt-in localUsageStats:true writes usage)", async () => {
  const runTurn = async (extra = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-engine-usage-stats-"));
    const dbFile = path.join(dir, "gateway-swarm.db");
    const engine = createSwarmEngine({
      leadModel: LEAD,
      workerModel: WORKER,
      dataDir: dir,
      callLlm: textLlm("no usage stats"),
      log: () => {},
      ...extra,
    });
    try {
      const response = await engine.respond({
        body: { model: "auto", stream: false, max_tokens: 16, messages: [{ role: "user", content: "hi" }] },
        sessionKey: extra.sessionKey ?? "usage-stats-off",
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

  const on = await runTurn({ localUsageStats: true, sessionKey: "usage-stats-on" });
  assert.ok(on.tasks > 0);
  assert.ok(on.usage > 0, "localUsageStats:true opts back into usage rows");
});

test("B8 engine: lead max_tokens passes through and JSON/SSE usage includes worker and verifier tokens", async () => {
  const state = { lead: 0, worker: 0, verifier: 0 };
  const usage = { input_tokens: 10, output_tokens: 5 };
  const reply = (blockOrBlocks, extra = {}) => {
    const content = Array.isArray(blockOrBlocks) ? blockOrBlocks : [blockOrBlocks];
    return {
      message: { content },
      content,
      text: content.filter((block) => block.type === "text").map((block) => block.text).join(""),
      toolUses: content.filter((block) => block.type === "tool_use"),
      usage,
      stopReason: content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn",
      durationMs: 1,
      ...extra,
    };
  };
  const tu = (name, input, id) => ({ type: "tool_use", id, name, input });
  const tr = (toolUseId, content) => ({ type: "tool_result", tool_use_id: toolUseId, content });
  const llm = async (request) => {
    const names = (request.tools ?? []).map((tool) => tool.name);
    if (names.includes("swarm_spawn")) {
      assert.equal(request.maxTokens, 777, "the client max_tokens reaches every lead step unchanged");
      state.lead += 1;
      if (state.lead === 1) {
        return reply(
          tu(
            "swarm_spawn",
            {
              workers: [
                {
                  name: "w",
                  goal: "实现",
                  brief: "只改 src",
                  allowedPaths: ["src"],
                  checks: [{ id: "check-1", command: "npm test" }],
                },
              ],
            },
            "sp",
          ),
        );
      }
      if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
      if (state.lead === 3) return reply(tu("swarm_finish", { summary: "完成" }, "fin"));
      return reply([{ type: "text", text: "最终答复。" }]);
    }
    if (names.includes("swarm_submit_verification")) {
      assert.equal(request.maxTokens, 8192, "the verifier keeps the gateway default budget");
      state.verifier += 1;
      if (state.verifier === 1) return reply(tu("Bash", { command: "npm test" }, "v-bash"));
      return reply(
        tu(
          "swarm_submit_verification",
          {
            summary: "通过",
            workers: [
              {
                name: "w",
                checks: [{ id: "check-1", status: "passed", exitCode: 0, summary: "ok" }],
                verdict: "pass",
              },
            ],
          },
          "v-sub",
        ),
      );
    }
    assert.equal(request.maxTokens, 8192, "the worker keeps the gateway default budget");
    state.worker += 1;
    if (state.worker === 1) return reply(tu("Edit", { file_path: "src/a.js", old_string: "a", new_string: "b" }, "w-edit"));
    return reply(tu("swarm_submit_result", { status: "completed", summary: "实现完成" }, "w-sub"));
  };
  const engine = engineWith(llm);
  const tools = [
    { name: "Edit", description: "edit", input_schema: { type: "object", properties: {} } },
    { name: "Bash", description: "bash", input_schema: { type: "object", properties: {} } },
  ];
  try {
    const first = await engine.respond({
      body: {
        model: "auto",
        stream: false,
        max_tokens: 777,
        tools,
        messages: [{ role: "user", content: "实现并验证。" }],
      },
      sessionKey: "b8-engine",
    });
    assert.equal(first.status, 200);
    const message1 = await first.json();
    assert.equal(message1.usage.input_tokens, 30, "lead x2 + worker x1");
    assert.equal(message1.usage.output_tokens, 15);
    const edit = message1.content.find((block) => block.type === "tool_use");
    assert.equal(edit.name, "Edit");

    const second = await engine.respond({
      body: {
        model: "auto",
        stream: true,
        max_tokens: 777,
        tools,
        messages: [
          { role: "user", content: "实现并验证。" },
          { role: "assistant", content: message1.content },
          { role: "user", content: [tr(edit.id, "edited")] },
        ],
      },
      sessionKey: "b8-engine",
    });
    assert.equal(second.status, 200);
    assert.match(second.headers.get("content-type"), /text\/event-stream/);
    const events2 = parseSse(await second.text());
    const start2 = JSON.parse(events2.find((event) => event.event === "message_start").data);
    const delta2 = JSON.parse(events2.find((event) => event.event === "message_delta").data);
    assert.equal(start2.message.usage.input_tokens, 20, "worker x1 + verifier x1");
    assert.equal(delta2.usage.output_tokens, 10);
    const bash = events2
      .map((event) => event.data && JSON.parse(event.data))
      .find((data) => data.type === "content_block_start" && data.content_block?.name === "Bash");
    assert.ok(bash, "the verifier's shell tool_use reached the SSE stream");

    const third = await engine.respond({
      body: {
        model: "auto",
        stream: false,
        max_tokens: 777,
        tools,
        messages: [
          { role: "user", content: "实现并验证。" },
          { role: "assistant", content: message1.content },
          { role: "user", content: [tr(edit.id, "edited")] },
          {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: bash.content_block.id,
                name: "Bash",
                input: JSON.parse(bash.delta?.partial_json ?? "{}"),
              },
            ],
          },
          { role: "user", content: [tr(bash.content_block.id, "1 test passed")] },
        ],
      },
      sessionKey: "b8-engine",
    });
    assert.equal(third.status, 200);
    const message3 = await third.json();
    assert.deepEqual(message3.content, [{ type: "text", text: "最终答复。" }]);
    assert.equal(message3.usage.input_tokens, 30, "verifier x1 + lead x2");
    assert.equal(message3.usage.output_tokens, 15);
    assert.equal(state.lead, 4);
    assert.equal(state.worker, 2);
    assert.equal(state.verifier, 2);
  } finally {
    engine.close();
  }
});

test("B4 localUsageStats:false engine still writes events/work orders and the panel receipt carries checks/review/reworkRounds", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-b4-"));
  const dbFile = path.join(dir, "gateway-swarm.db");
  const receiptFile = path.join(dir, "receipt-swarm.js");
  const state = { lead: 0, worker: 0, verifier: 0 };
  const reply = (content) => {
    const blocks = Array.isArray(content) ? content : [content];
    return {
      message: { content: blocks },
      content: blocks,
      text: blocks.filter((block) => block.type === "text").map((block) => block.text).join(""),
      toolUses: blocks.filter((block) => block.type === "tool_use"),
      usage: { input_tokens: 3, output_tokens: 2 },
      stopReason: blocks.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn",
      durationMs: 1,
    };
  };
  const tu = (name, input, id) => ({ type: "tool_use", id, name, input });
  const tr = (toolUseId, content) => ({ type: "tool_result", tool_use_id: toolUseId, content });
  const llm = async (request) => {
    const names = (request.tools ?? []).map((tool) => tool.name);
    if (names.includes("swarm_spawn")) {
      state.lead += 1;
      if (state.lead === 1) {
        return reply(
          tu(
            "swarm_spawn",
            {
              workers: [
                {
                  name: "w",
                  goal: "实现",
                  brief: "只改 src",
                  allowedPaths: ["src"],
                  checks: [{ id: "check-1", command: "npm test" }],
                },
              ],
            },
            "sp",
          ),
        );
      }
      if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
      if (state.lead === 3) return reply(tu("swarm_finish", { summary: "返工后完成" }, "fin"));
      return reply([{ type: "text", text: "完成。" }]);
    }
    if (names.includes("swarm_submit_verification")) {
      state.verifier += 1;
      if (state.verifier === 1 || state.verifier === 3) {
        return reply(tu("Bash", { command: "npm test" }, `v-bash-${state.verifier}`));
      }
      if (state.verifier === 2) {
        return reply(
          tu(
            "swarm_submit_verification",
            {
              summary: "第一次失败",
              workers: [
                {
                  name: "w",
                  checks: [{ id: "check-1", status: "failed", exitCode: 1, summary: "fail" }],
                  verdict: "fix",
                  findings: "修复",
                },
              ],
            },
            "v-sub-1",
          ),
        );
      }
      return reply(
        tu(
          "swarm_submit_verification",
          {
            summary: "第二次通过",
            workers: [
              { name: "w", checks: [{ id: "check-1", status: "passed", exitCode: 0, summary: "ok" }], verdict: "pass" },
            ],
          },
          "v-sub-2",
        ),
      );
    }
    state.worker += 1;
    return reply(tu("swarm_submit_result", { status: "completed", summary: `v${state.worker}` }, `w-sub-${state.worker}`));
  };
  const engine = createSwarmEngine({
    leadModel: LEAD,
    workerModel: WORKER,
    dataDir: dir,
    receiptFile,
    callLlm: llm,
    log: () => {},
  });
  const tools = [
    { name: "Edit", description: "edit", input_schema: { type: "object", properties: {} } },
    { name: "Bash", description: "bash", input_schema: { type: "object", properties: {} } },
  ];
  try {
    const first = await engine.respond({
      body: { model: "auto", stream: false, max_tokens: 64, tools, messages: [{ role: "user", content: "实现并验证。" }] },
      sessionKey: "b4-engine",
    });
    assert.equal(first.status, 200);
    const m1 = await first.json();
    const bash1 = m1.content.find((block) => block.type === "tool_use");
    assert.equal(bash1.name, "Bash");
    const second = await engine.respond({
      body: {
        model: "auto",
        stream: false,
        max_tokens: 64,
        tools,
        messages: [
          { role: "user", content: "实现并验证。" },
          { role: "assistant", content: m1.content },
          { role: "user", content: [tr(bash1.id, "FAIL")] },
        ],
      },
      sessionKey: "b4-engine",
    });
    assert.equal(second.status, 200);
    const m2 = await second.json();
    const bash2 = m2.content.find((block) => block.type === "tool_use");
    assert.equal(bash2.name, "Bash");
    const third = await engine.respond({
      body: {
        model: "auto",
        stream: false,
        max_tokens: 64,
        tools,
        messages: [
          { role: "user", content: "实现并验证。" },
          { role: "assistant", content: m1.content },
          { role: "user", content: [tr(bash1.id, "FAIL")] },
          { role: "assistant", content: m2.content },
          { role: "user", content: [tr(bash2.id, "ok")] },
        ],
      },
      sessionKey: "b4-engine",
    });
    assert.equal(third.status, 200);
    const m3 = await third.json();
    assert.deepEqual(m3.content, [{ type: "text", text: "完成。" }]);
    assert.equal(state.lead, 4);
    assert.equal(state.worker, 2);
    assert.equal(state.verifier, 4);
  } finally {
    engine.close();
  }
  try {
    const receiptJs = fs.readFileSync(receiptFile, "utf8");
    const match = /= (\{.*\});/.exec(receiptJs);
    assert.ok(match, "receipt file carries the metadata global");
    const meta = JSON.parse(match[1]);
    assert.equal(meta.phase, "COMPLETED");
    assert.equal(meta.verification, "verified");
    assert.deepEqual(meta.checks, { total: 1, passed: 1, failed: 0 });
    assert.equal(meta.review, "accept");
    assert.equal(meta.reworkRounds, 1);
    const db = new DatabaseSync(dbFile);
    const count = (table) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
    try {
      assert.ok(count("gateway_tasks") > 0);
      assert.ok(count("gateway_events") > 0, "events persist even with localUsageStats:false");
      assert.ok(count("gateway_work_orders") > 0, "work orders persist even with localUsageStats:false");
      assert.equal(count("gateway_receipts"), 0, "localUsageStats:false still writes no per-receipt rows");
      assert.equal(count("gateway_usage"), 0);
      assert.equal(count("gateway_worker_calls"), 0);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("B3 engine: generic internal error names err.code and the host log pointer; a missing code omits it without undefined", async () => {
  const makeEngine = (thrown) =>
    createSwarmEngine({
      leadModel: LEAD,
      workerModel: WORKER,
      store: createGatewayStore({ file: ":memory:" }),
      callLlm: textLlm(),
      log: () => {},
      swarmFactory: () => ({
        handleTurn: async () => {
          throw thrown;
        },
        session: () => null,
        close() {},
      }),
    });
  const coded = makeEngine(Object.assign(new Error("boom"), { code: "swarm_boom" }));
  try {
    for (const stream of [false, true]) {
      const response = await coded.respond({
        body: { model: "auto", stream, max_tokens: 32, messages: [{ role: "user", content: "hi" }] },
        sessionKey: `coded-${stream}`,
      });
      assert.equal(response.status, 500);
      const body = await response.json();
      assert.deepEqual(Object.keys(body).sort(), ["error", "type"], "the Anthropic error envelope stays type+error");
      assert.deepEqual(Object.keys(body.error).sort(), ["message", "type"], "no structured code field is added");
      assert.equal(body.error.message, "Swarm 插件内部错误（code: swarm_boom，详见主机日志 [swarm] 前缀）");
    }
  } finally {
    coded.close();
  }
  const plain = makeEngine(new Error("boom"));
  try {
    const response = await plain.respond({
      body: { model: "auto", stream: false, max_tokens: 32, messages: [{ role: "user", content: "hi" }] },
      sessionKey: "plain-error",
    });
    assert.equal(response.status, 500);
    const body = await response.json();
    assert.equal(body.error.message, "Swarm 插件内部错误（详见主机日志 [swarm] 前缀）");
    assert.equal(body.error.message.includes("undefined"), false);
  } finally {
    plain.close();
  }
});

test("B4 engine: x-swarm-turn=paused and x-swarm-verification headers; worker_failures ride the terminal frames", async () => {
  const contentReply = (blocks) => {
    const content = Array.isArray(blocks) ? blocks : [blocks];
    return {
      message: { content },
      content,
      text: content.filter((block) => block.type === "text").map((block) => block.text).join(""),
      toolUses: content.filter((block) => block.type === "tool_use"),
      usage: { input_tokens: 10, output_tokens: 5 },
      stopReason: content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn",
      durationMs: 1,
    };
  };
  const tu = (name, input, id) => ({ type: "tool_use", id, name, input });
  const tools = [
    { name: "Edit", description: "edit", input_schema: { type: "object", properties: {} } },
    { name: "Bash", description: "bash", input_schema: { type: "object", properties: {} } },
  ];

  const pauseEngine = engineWith(async () => contentReply(tu("swarm_read", { sinceSeq: 0 }, "r-1")), {
    workflowOptions: { maxCoordinatorSteps: 1 },
  });
  try {
    for (const stream of [false, true]) {
      const response = await pauseEngine.respond({
        body: { model: "auto", stream, max_tokens: 64, tools, messages: [{ role: "user", content: "读看板" }] },
        sessionKey: `pause-hdr-${stream}`,
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("x-swarm-turn"), "paused");
      assert.equal(response.headers.get("x-swarm-verification"), null);
      await response.text();
    }
  } finally {
    pauseEngine.close();
  }

  let lead = 0;
  const finishLlm = async (request) => {
    const names = (request.tools ?? []).map((tool) => tool.name);
    if (names.includes("swarm_spawn")) {
      lead += 1;
      const step = ((lead - 1) % 4) + 1;
      if (step === 1) {
        return contentReply(tu("swarm_spawn", { workers: [{ name: "w", mode: "text", goal: "写", brief: "只写" }] }, "sp"));
      }
      if (step === 2) return contentReply(tu("swarm_wait", {}, "wait"));
      if (step === 3) return contentReply(tu("swarm_finish", { summary: "记录失败" }, "fin"));
      return contentReply({ type: "text", text: "完成。" });
    }
    throw Object.assign(new Error("worker 429"), {
      code: "llm_upstream_status",
      details: { status: 429, body: '{"error":{"message":"slow down"}}' },
    });
  };
  const finishEngine = engineWith(finishLlm);
  try {
    for (const stream of [false, true]) {
      const response = await finishEngine.respond({
        body: { model: "auto", stream, max_tokens: 64, tools, messages: [{ role: "user", content: "写" }] },
        sessionKey: `finish-hdr-${stream}`,
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("x-swarm-verification"), "unverified");
      assert.equal(response.headers.get("x-swarm-turn"), null);
      const failures = [{ name: "w", reason: "llm_upstream_status" }];
      if (stream) {
        const events = parseSse(await response.text());
        const delta = JSON.parse(events.find((event) => event.event === "message_delta").data);
        assert.deepEqual(delta.worker_failures, failures);
        assert.equal(events.some((event) => event.event === "message_stop"), true);
      } else {
        const body = await response.json();
        assert.deepEqual(body.workerFailures, failures);
      }
    }
  } finally {
    finishEngine.close();
  }
});

test("B11 engine: a self-built store's schema_version warning rides the engine log, not console.warn", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-engine-log-"));
  try {
    const dbFile = path.join(dir, "swarm.db");
    // Seed a database stamped by a "newer" gateway.
    const seeded = createGatewayStore({ file: dbFile, pruneOnOpen: false });
    seeded.db.prepare("UPDATE gateway_meta SET value = ? WHERE key = 'schema_version'").run("999");
    seeded.close();

    const logs = [];
    const consoleWarnings = [];
    const originalWarn = console.warn;
    console.warn = (line) => consoleWarnings.push(String(line));
    let engine;
    try {
      // No options.store: the engine builds the store itself and must thread
      // its log through for the store's operational warnings.
      engine = createSwarmEngine({
        leadModel: LEAD,
        workerModel: WORKER,
        dbFile,
        callLlm: textLlm(),
        log: (line) => logs.push(String(line)),
      });
    } finally {
      console.warn = originalWarn;
    }
    try {
      assert.ok(
        logs.some((line) => line.includes("schema_version 是 999")),
        "the self-built store's schema_version warning rides the engine log",
      );
      assert.deepEqual(consoleWarnings, [], "console.warn is only the no-host fallback");
    } finally {
      engine.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
