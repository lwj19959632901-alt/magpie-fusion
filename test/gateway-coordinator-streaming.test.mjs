// gateway/coordinator.mjs true-streaming tests (contract §4, 0.13.0).
//
// Uses an INJECTED fake stream writer and fake callLlm only — the coordinator
// module must never import the real session-bridge createStreamWriter, and the
// coordinator tests must not depend on its implementation.
import test from "node:test";
import assert from "node:assert/strict";

import { createCoordinator } from "../gateway/coordinator.mjs";
import { createGatewayStore } from "../gateway/store.mjs";
import { loadPrompts } from "../gateway/prompts.mjs";
import { fusionError } from "../src/paths.mjs";

const CLIENT_TOOLS = [
  { name: "Read", description: "read a file", input_schema: { type: "object", properties: { path: { type: "string" } } } },
  { name: "Grep", description: "search", input_schema: { type: "object", properties: {} } },
  { name: "Edit", description: "edit", input_schema: { type: "object", properties: {} } },
];

const ROUTE_A = { providerId: "p-a", modelId: "lead-a", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k" };
const ROUTE_B = { providerId: "p-b", modelId: "lead-b", baseUrl: "http://127.0.0.1:2/v1", apiKey: "k" };
const WORKER_ROUTE = { providerId: "p-worker", modelId: "worker-model", baseUrl: "http://127.0.0.1:3/v1", apiKey: "k" };

function fakeRes() {
  return {
    headersSent: false,
    destroyed: false,
    writableEnded: false,
    status: null,
    headers: null,
    chunks: [],
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
      this.headersSent = true;
    },
    write(chunk) {
      this.chunks.push(String(chunk));
      return true;
    },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) this.chunks.push(String(chunk));
      this.writableEnded = true;
    },
    get body() {
      return this.chunks.join("");
    },
  };
}

/**
 * Fake createStreamWriter-compatible factory. Records every call in a shared
 * event log so tests can assert ordering (deltas before finish, segment
 * boundaries, tool_use buffering) without touching the real writer.
 */
function makeWriterFactory(log) {
  const writers = [];
  const factory = (sink, options) => {
    const state = {
      sink,
      options,
      started: false,
      ended: false,
      streamedFlag: false,
      deltas: [],
      segments: [],
      current: "",
      toolUses: [],
      finishArgs: null,
      failErr: null,
    };
    const writer = {
      begin() {
        if (state.started) return;
        state.started = true;
        log.push({ event: "begin", model: options?.model, stream: options?.stream });
        if (sink && !sink.headersSent) sink.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      },
      textDelta(text) {
        state.deltas.push(text);
        state.streamedFlag = true;
        state.current += text;
        log.push({ event: "delta", text });
        if (sink && !sink.writableEnded) sink.write(`data: ${text}\n\n`);
      },
      endTextSegment() {
        log.push({ event: "endSegment" });
        if (state.current) {
          state.segments.push(state.current);
          state.current = "";
        }
      },
      addToolUse(call) {
        state.toolUses.push({ id: call.id, name: call.name, input: call.input });
        log.push({ event: "toolUse", id: call.id, name: call.name, input: call.input });
      },
      finish(finishOptions) {
        state.finishArgs = finishOptions;
        state.ended = true;
        log.push({ event: "finish", options: finishOptions });
        if (sink) sink.end();
        return {
          status: 200,
          events: ["message_start", "message_stop"],
          bytes: 42,
          blocks: [],
          stopReason: finishOptions?.stopReason ?? "end_turn",
        };
      },
      fail(err) {
        state.failErr = err;
        state.ended = true;
        log.push({ event: "fail", message: String(err?.message ?? err) });
        if (sink) sink.end();
        return { status: 200, events: ["message_start", "error", "message_stop"], bytes: 7, blocks: [], stopReason: null };
      },
      get streamed() {
        return state.streamedFlag;
      },
    };
    writers.push({ state, writer });
    return writer;
  };
  factory.writers = writers;
  return factory;
}

/** Fake callLlm whose response text is delivered as live deltas (in order). */
function streamingLlm({ deltas, response, calls = [], onRequest }) {
  return async (request) => {
    calls.push(request);
    onRequest?.(request);
    for (const text of deltas ?? []) {
      request.onTextDelta?.(text);
      // A microtask yield proves the delta reached the sink before the call
      // returns (mid-turn, not just at finish).
      await Promise.resolve();
    }
    return response;
  };
}

function answer(text, { id = "msg_up_1", usage = { input_tokens: 10, output_tokens: 5 } } = {}) {
  const content = [{ type: "text", text }];
  return {
    message: { id, content },
    content,
    text,
    toolUses: [],
    usage,
    stopReason: "end_turn",
    durationMs: 1,
  };
}

const userParsed = (text) => ({
  model: "auto",
  stream: true,
  messages: [{ role: "user", content: [{ type: "text", text }] }],
  tools: CLIENT_TOOLS,
});

test("streaming: deltas arrive in order during the turn before finish; finish gets usage/messageId/stopReason", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const log = [];
  const writerFactory = makeWriterFactory(log);
  const calls = [];
  const llm = streamingLlm({
    deltas: ["先", "读", "文件"],
    calls,
    response: answer("先读文件", { id: "msg_up_stream_1" }),
  });
  const coordinator = createCoordinator({
    store,
    leadRoute: ROUTE_A,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
    streamWriter: writerFactory,
  });
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({
      parsed: userParsed("你好"),
      res,
      sessionKey: "stream-basic",
      streamDeltas: true,
    });
    assert.equal(turn.status, 200);
    assert.equal(turn.aborted, false);
    assert.equal(turn.bytes, 42);
    assert.equal(writerFactory.writers.length, 1);
    const { state } = writerFactory.writers[0];
    assert.deepEqual(state.options, { model: "auto", stream: true });
    assert.equal(state.sink, res);
    assert.deepEqual(state.deltas, ["先", "读", "文件"]);
    assert.deepEqual(state.segments, ["先读文件"]);
    assert.deepEqual(state.finishArgs, {
      usage: { input_tokens: 10, output_tokens: 5 },
      messageId: "msg_up_stream_1",
      stopReason: "end_turn",
    });
    // Request carried stream:true + onTextDelta.
    assert.equal(calls[0].stream, true);
    assert.equal(typeof calls[0].onTextDelta, "function");
    // Event order: begin -> deltas -> endSegment -> finish, with deltas before finish.
    const names = log.map((entry) => entry.event);
    assert.equal(names[0], "begin");
    assert.ok(names.indexOf("delta") < names.indexOf("finish"));
    assert.ok(names.lastIndexOf("delta") < names.indexOf("endSegment"));
    assert.ok(names.indexOf("endSegment") < names.indexOf("finish"));
    assert.deepEqual(
      log.filter((entry) => entry.event === "delta").map((entry) => entry.text),
      ["先", "读", "文件"],
    );
    // The turn receipt is still recorded by the shared finalizer.
    const task = store.listTasks(1)[0];
    const receipt = store.listReceipts(task.taskId, 20).find((item) => item.kind === "turn");
    assert.ok(receipt, "turn receipt recorded in streaming mode");
    assert.equal(store.loadState(task.taskId).phase !== "FAILED", true);
  } finally {
    coordinator.close();
    store.close();
  }
});

test("streaming: multi-route engines keep the buffered path even with a writer + streamDeltas", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const log = [];
  const writerFactory = makeWriterFactory(log);
  const calls = [];
  const llm = streamingLlm({ deltas: ["x"], calls, response: answer("缓冲回答") });
  const coordinator = createCoordinator({
    store,
    leadRoute: ROUTE_A,
    leadRoutes: [ROUTE_A, ROUTE_B],
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
    streamWriter: writerFactory,
  });
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({
      parsed: userParsed("多路由"),
      res,
      sessionKey: "stream-multi",
      streamDeltas: true,
    });
    assert.equal(turn.status, 200);
    assert.equal(writerFactory.writers.length, 0, "no writer created for a multi-route engine");
    assert.equal(calls[0].stream, undefined, "buffered callLlm request carries no stream flag");
    assert.equal(calls[0].onTextDelta, undefined);
    assert.equal(res.headersSent, true);
    assert.match(res.body, /event: message_start/);
    assert.match(res.body, /缓冲回答/);
    assert.equal(res.writableEnded, true);
  } finally {
    coordinator.close();
    store.close();
  }
});

test("streaming: streamDeltas true without a streamWriter (or false with one) stays buffered", async () => {
  for (const variant of ["no-writer", "deltas-false"]) {
    const store = createGatewayStore({ file: ":memory:" });
    const log = [];
    const writerFactory = makeWriterFactory(log);
    const calls = [];
    const llm = streamingLlm({ deltas: [], calls, response: answer("普通回答") });
    const coordinator = createCoordinator({
      store,
      leadRoute: ROUTE_A,
      workerRoute: WORKER_ROUTE,
      callLlm: llm,
      prompts: loadPrompts(),
      ...(variant === "no-writer" ? {} : { streamWriter: writerFactory }),
    });
    try {
      const res = fakeRes();
      const turn = await coordinator.handleTurn({
        parsed: userParsed(variant),
        res,
        sessionKey: `stream-${variant}`,
        ...(variant === "deltas-false" ? {} : { streamDeltas: true }),
      });
      assert.equal(turn.status, 200);
      assert.equal(writerFactory.writers.length, 0, variant);
      assert.equal(calls[0].stream, undefined, variant);
      assert.equal(calls[0].onTextDelta, undefined, variant);
      assert.equal(res.headersSent, true);
      assert.match(res.body, /普通回答/, variant);
    } finally {
      coordinator.close();
      store.close();
    }
  }
});

test("streaming: error after deltas calls writer.fail and never retries/switches", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const log = [];
  const writerFactory = makeWriterFactory(log);
  const calls = [];
  const llm = async (request) => {
    calls.push(request);
    request.onTextDelta("已经吐出的半句");
    throw fusionError("llm_upstream_stream_error", "p-a/lead-a 流式响应中途失败：流在 message_stop 之前结束");
  };
  const coordinator = createCoordinator({
    store,
    leadRoute: ROUTE_A,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
    streamWriter: writerFactory,
  });
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({
      parsed: userParsed("中途失败"),
      res,
      sessionKey: "stream-fail",
      streamDeltas: true,
    });
    assert.equal(calls.length, 1, "no retry after a mid-stream failure");
    const { state } = writerFactory.writers[0];
    assert.ok(state.failErr, "writer.fail was called");
    assert.equal(state.failErr.code, "llm_upstream_stream_error");
    assert.equal(state.finishArgs, null, "finish must not run after fail");
    assert.equal(turn.status, 200);
    assert.equal(turn.aborted, false);
    assert.equal(res.writableEnded, true);
    assert.equal(res.status, 200);
    const task = store.listTasks(1)[0];
    const leadError = store.listReceipts(task.taskId, 20).find((receipt) => receipt.kind === "lead_error");
    assert.equal(leadError.payload.code, "llm_upstream_stream_error");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("streaming: an error before any byte written keeps the 502 JSON respondError path", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const log = [];
  const writerFactory = makeWriterFactory(log);
  const llm = async () => {
    throw fusionError("llm_upstream_unreachable", "p-a/lead-a 不可达：connect ECONNREFUSED");
  };
  const coordinator = createCoordinator({
    store,
    leadRoute: ROUTE_A,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
    streamWriter: writerFactory,
  });
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({
      parsed: userParsed("连接失败"),
      res,
      sessionKey: "stream-prebyte",
      streamDeltas: true,
    });
    assert.equal(turn.status, 502);
    assert.equal(turn.aborted, false);
    const { state } = writerFactory.writers[0];
    assert.equal(state.started, false, "nothing was begun on the writer");
    assert.equal(state.failErr, null, "writer.fail not called before any output");
    assert.equal(res.status, 502);
    assert.match(res.body, /Fusion lead 调用失败/);
  } finally {
    coordinator.close();
    store.close();
  }
});

test("streaming: external tool calls go through addToolUse and finish stops with tool_use", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const log = [];
  const writerFactory = makeWriterFactory(log);
  const calls = [];
  const toolCall = { type: "tool_use", id: "toolu_read_1", name: "Read", input: { file_path: "a.mjs" } };
  const response = {
    message: { id: "msg_up_tool_1", content: [{ type: "text", text: "先读文件" }, toolCall] },
    content: [{ type: "text", text: "先读文件" }, toolCall],
    text: "先读文件",
    toolUses: [toolCall],
    usage: { input_tokens: 12, output_tokens: 7 },
    stopReason: "tool_use",
    durationMs: 1,
  };
  const llm = streamingLlm({ deltas: ["先读", "文件"], calls, response });
  const coordinator = createCoordinator({
    store,
    leadRoute: ROUTE_A,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
    streamWriter: writerFactory,
  });
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({
      parsed: userParsed("读 a.mjs"),
      res,
      sessionKey: "stream-tool",
      streamDeltas: true,
    });
    assert.equal(turn.status, 200);
    const { state } = writerFactory.writers[0];
    assert.deepEqual(state.toolUses, [{ id: "toolu_read_1", name: "Read", input: { file_path: "a.mjs" } }]);
    assert.deepEqual(state.finishArgs, {
      usage: { input_tokens: 12, output_tokens: 7 },
      messageId: "msg_up_tool_1",
      stopReason: "tool_use",
    });
    const names = log.map((entry) => entry.event);
    assert.ok(names.indexOf("endSegment") < names.indexOf("toolUse"), "text segment closed before tool_use");
    assert.ok(names.indexOf("toolUse") < names.indexOf("finish"), "tool_use buffered before finish");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("streaming: fusion orchestration calls are never addToolUse; each step's text is its own segment", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const log = [];
  const writerFactory = makeWriterFactory(log);
  const calls = [];
  const step1 = {
    message: {
      id: "msg_step_1",
      content: [
        { type: "text", text: "先看状态" },
        { type: "tool_use", id: "toolu_state_1", name: "fusion_read_state", input: {} },
      ],
    },
    content: [
      { type: "text", text: "先看状态" },
      { type: "tool_use", id: "toolu_state_1", name: "fusion_read_state", input: {} },
    ],
    text: "先看状态",
    toolUses: [{ type: "tool_use", id: "toolu_state_1", name: "fusion_read_state", input: {} }],
    usage: { input_tokens: 4, output_tokens: 2 },
    stopReason: "tool_use",
    durationMs: 1,
  };
  const step2 = {
    message: { id: "msg_step_2", content: [{ type: "text", text: "再看结论" }] },
    content: [{ type: "text", text: "再看结论" }],
    text: "再看结论",
    toolUses: [],
    usage: { input_tokens: 6, output_tokens: 3 },
    stopReason: "end_turn",
    durationMs: 1,
  };
  let index = 0;
  const llm = async (request) => {
    calls.push(request);
    const response = index === 0 ? step1 : step2;
    index += 1;
    const text = response.text;
    for (const piece of [text.slice(0, 2), text.slice(2)]) {
      request.onTextDelta?.(piece);
      await Promise.resolve();
    }
    return response;
  };
  const coordinator = createCoordinator({
    store,
    leadRoute: ROUTE_A,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
    streamWriter: writerFactory,
  });
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({
      parsed: userParsed("两步"),
      res,
      sessionKey: "stream-steps",
      streamDeltas: true,
    });
    assert.equal(turn.status, 200);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].stream, true);
    assert.equal(calls[1].stream, true);
    const { state } = writerFactory.writers[0];
    assert.deepEqual(state.toolUses, [], "fusion_read_state is internal and never sent to the client");
    assert.deepEqual(state.segments, ["先看状态", "再看结论"]);
    assert.equal(state.finishArgs.messageId, "msg_step_2", "the last upstream message id is used");
    assert.equal(state.finishArgs.stopReason, "end_turn");
    assert.deepEqual(state.finishArgs.usage, { input_tokens: 10, output_tokens: 5 });
    assert.equal(log.filter((entry) => entry.event === "endSegment").length, 2, "one segment close per Lead step");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("streaming: fusion_delegate worker tool calls reach the client via addToolUse", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const log = [];
  const writerFactory = makeWriterFactory(log);
  const calls = [];
  const leadDelegate = {
    message: {
      id: "msg_lead_delegate",
      content: [
        { type: "text", text: "交给 Worker" },
        {
          type: "tool_use",
          id: "toolu_delegate_1",
          name: "fusion_delegate",
          input: { goal: "改 index.mjs 返回 hello", brief: "改 index.mjs", mode: "text", requirements: ["改 index.mjs 返回 hello"] },
        },
      ],
    },
    content: [
      { type: "text", text: "交给 Worker" },
      {
        type: "tool_use",
        id: "toolu_delegate_1",
        name: "fusion_delegate",
        input: { goal: "改 index.mjs 返回 hello", brief: "改 index.mjs", mode: "text", requirements: ["改 index.mjs 返回 hello"] },
      },
    ],
    text: "交给 Worker",
    toolUses: [
      {
        type: "tool_use",
        id: "toolu_delegate_1",
        name: "fusion_delegate",
        input: { goal: "改 index.mjs 返回 hello", brief: "改 index.mjs", mode: "text", requirements: ["改 index.mjs 返回 hello"] },
      },
    ],
    usage: { input_tokens: 10, output_tokens: 5 },
    stopReason: "tool_use",
    durationMs: 1,
  };
  const workerTool = {
    message: { id: "msg_worker_1", content: [{ type: "tool_use", id: "toolu_worker_read_1", name: "Read", input: { path: "index.mjs" } }] },
    content: [{ type: "tool_use", id: "toolu_worker_read_1", name: "Read", input: { path: "index.mjs" } }],
    text: "",
    toolUses: [{ type: "tool_use", id: "toolu_worker_read_1", name: "Read", input: { path: "index.mjs" } }],
    usage: { input_tokens: 3, output_tokens: 2 },
    stopReason: "tool_use",
    durationMs: 1,
  };
  let index = 0;
  const llm = async (request) => {
    calls.push(request);
    const response = index === 0 ? leadDelegate : workerTool;
    index += 1;
    if (response.text) request.onTextDelta?.(response.text);
    return response;
  };
  const coordinator = createCoordinator({
    store,
    leadRoute: ROUTE_A,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
    streamWriter: writerFactory,
    config: { workerTools: ["Read"], maxLeadSteps: 3 },
  });
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({
      parsed: { ...userParsed("改 index.mjs 返回 hello"), messages: [{ role: "user", content: [{ type: "text", text: "改 index.mjs 返回 hello" }] }] },
      res,
      sessionKey: "stream-worker",
      streamDeltas: true,
    });
    assert.equal(turn.status, 200);
    const { state } = writerFactory.writers[0];
    assert.deepEqual(state.segments, ["交给 Worker"]);
    assert.equal(state.toolUses.length, 1);
    assert.equal(state.toolUses[0].name, "Read");
    assert.match(state.toolUses[0].id, /^toolu_fusionw_/);
    assert.equal(state.finishArgs.stopReason, "tool_use");
    // Worker token usage goes to the usage table, not the client message's
    // aggregated usage (existing buffered semantics).
    assert.deepEqual(state.finishArgs.usage, { input_tokens: 10, output_tokens: 5 });
  } finally {
    coordinator.close();
    store.close();
  }
});

test("streaming: step-limit path streams its synthetic notice and finishes through the writer", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const log = [];
  const writerFactory = makeWriterFactory(log);
  const llm = async (request) => {
    request.onTextDelta?.("");
    return {
      message: {
        id: "msg_limit_1",
        content: [{ type: "tool_use", id: "toolu_state_limit", name: "fusion_read_state", input: {} }],
      },
      content: [{ type: "tool_use", id: "toolu_state_limit", name: "fusion_read_state", input: {} }],
      text: "",
      toolUses: [{ type: "tool_use", id: "toolu_state_limit", name: "fusion_read_state", input: {} }],
      usage: { input_tokens: 1, output_tokens: 1 },
      stopReason: "tool_use",
      durationMs: 1,
    };
  };
  const coordinator = createCoordinator({
    store,
    leadRoute: ROUTE_A,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
    streamWriter: writerFactory,
    config: { maxLeadSteps: 1 },
  });
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({
      parsed: userParsed("循环"),
      res,
      sessionKey: "stream-limit",
      streamDeltas: true,
    });
    assert.equal(turn.status, 200);
    const { state } = writerFactory.writers[0];
    assert.equal(state.failErr, null);
    assert.ok(state.finishArgs, "writer.finish ran");
    assert.match(state.deltas.join(""), /内部步骤达到上限后暂停/);
    assert.equal(state.finishArgs.messageId, "msg_limit_1");
    assert.equal(state.finishArgs.stopReason, "end_turn");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("streaming: a final Lead step cut by max_tokens finishes the writer with stopReason max_tokens and marks the turn receipt", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const log = [];
  const writerFactory = makeWriterFactory(log);
  const calls = [];
  const truncated = { ...answer("写满上限的流式答复"), stopReason: "max_tokens" };
  const llm = streamingLlm({ deltas: ["写满上限的"], calls, response: truncated });
  const coordinator = createCoordinator({
    store,
    leadRoute: ROUTE_A,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
    streamWriter: writerFactory,
    log: (line) => log.push({ event: "log", line }),
  });
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({
      parsed: userParsed("写长一点"),
      res,
      sessionKey: "stream-max-tokens",
      streamDeltas: true,
    });
    assert.equal(turn.status, 200);
    const { state } = writerFactory.writers[0];
    assert.equal(state.finishArgs.stopReason, "max_tokens");
    assert.equal(turn.stopReason, "max_tokens");
    assert.ok(log.some((entry) => entry.event === "log" && /lead reply truncated: upstream stopReason=max_tokens/.test(entry.line)));
    const task = store.listTasks(1)[0];
    const receipt = store.listReceipts(task.taskId, 20).find((item) => item.kind === "turn");
    assert.equal(receipt.payload.truncated, true);
  } finally {
    coordinator.close();
    store.close();
  }
});
