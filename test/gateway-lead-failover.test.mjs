// gateway/coordinator.mjs lead-failover tests: driveLead walking the effective
// route list — a switchable upstream error (HTTP status / unreachable /
// invalid JSON / the llm_timeout fuse) switches to the next route with a log
// line and a lead_failover receipt; llm_aborted never switches; all routes
// failing is one 502 naming every route; the winning route is sticky for the
// rest of the turn and the turn receipt records the route actually used;
// leadTimeoutMs is handed to every lead call as timeoutMs.
import test from "node:test";
import assert from "node:assert/strict";

import { createCoordinator } from "../gateway/coordinator.mjs";
import { createGatewayStore } from "../gateway/store.mjs";
import { loadPrompts } from "../gateway/prompts.mjs";
import { fusionError } from "../src/paths.mjs";

const ROUTE_A = { providerId: "p-a", modelId: "lead-a", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k" };
const ROUTE_B = { providerId: "p-b", modelId: "lead-b", baseUrl: "http://127.0.0.1:2/v1", apiKey: "k" };
const WORKER_ROUTE = { providerId: "p-worker", modelId: "worker-model", baseUrl: "http://127.0.0.1:3/v1", apiKey: "k" };

/** Like the coordinator suite's fakeRes, but end(chunk) keeps the JSON error body. */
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
 * Scripted LLM keyed by route model id: an Error (always thrown), a single
 * script object, or a queue consumed in order. Records every request.
 */
function routeLlm(scripts) {
  const calls = [];
  const fn = async (request) => {
    calls.push(request);
    const script = scripts[request.route.modelId];
    if (script === undefined) throw new Error(`unexpected LLM call for ${request.route.modelId}`);
    if (script instanceof Error) throw script;
    const next = Array.isArray(script) ? script.shift() : script;
    if (next instanceof Error) throw next;
    if (!next) throw new Error(`script exhausted for ${request.route.modelId}`);
    const content = next.content ?? (next.text ? [{ type: "text", text: next.text }] : []);
    return {
      message: { content },
      content,
      text: content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join(""),
      toolUses: content.filter((block) => block.type === "tool_use"),
      usage: { input_tokens: 10, output_tokens: 5 },
      stopReason: content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn",
      durationMs: 1,
    };
  };
  fn.calls = calls;
  return fn;
}

function streamedText(res) {
  const parts = [];
  let current = null;
  for (const line of res.body.split("\n")) {
    const start = /^data: (\{.*\})$/.exec(line);
    if (!start) continue;
    const data = JSON.parse(start[1]);
    if (data.type === "content_block_start" && data.content_block?.type === "text") current = { text: "" };
    else if (data.type === "content_block_delta" && data.delta?.type === "text_delta" && current) current.text += data.delta.text;
    else if (data.type === "content_block_stop" && current) {
      parts.push(current.text);
      current = null;
    }
  }
  if (current) parts.push(current.text);
  return parts.join("");
}

function userTurn(text) {
  return {
    model: "auto",
    stream: true,
    messages: [{ role: "user", content: [{ type: "text", text }] }],
  };
}

function makeCoordinator({ llm, leadRoutes, leadTimeoutMs, leadCooldownMs, config, now, log }) {
  const store = createGatewayStore({ file: ":memory:" });
  const coordinator = createCoordinator({
    store,
    leadRoute: ROUTE_A,
    ...(leadRoutes ? { leadRoutes } : {}),
    ...(leadTimeoutMs !== undefined ? { leadTimeoutMs } : {}),
    ...(now ? { now } : {}),
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
    config: { ...(config ?? {}), ...(leadCooldownMs !== undefined ? { leadCooldownMs } : {}) },
    log,
  });
  return { coordinator, store };
}

// ---- switchable error -> next route ----------------------------------------

test("first route llm_upstream_status -> second route answers; receipt, log and timeoutMs recorded", async () => {
  const lines = [];
  const llm = routeLlm({
    "lead-a": fusionError("llm_upstream_status", "p-a/lead-a 返回 HTTP 429"),
    "lead-b": { text: "备用 lead 的回答" },
  });
  const { coordinator, store } = makeCoordinator({
    llm,
    leadRoutes: [ROUTE_A, ROUTE_B],
    leadTimeoutMs: 123_456,
    log: (line) => lines.push(line),
  });
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({ parsed: userTurn("你好"), res });
    assert.equal(turn.status, 200);
    assert.equal(streamedText(res), "备用 lead 的回答");
    assert.deepEqual(llm.calls.map((call) => call.route.modelId), ["lead-a", "lead-b"]);
    // The pair's leadTimeoutMs reaches every lead call as timeoutMs.
    assert.equal(llm.calls[0].timeoutMs, 123_456);
    assert.equal(llm.calls[1].timeoutMs, 123_456);
    // The exact failover log line.
    assert.ok(
      lines.some((line) => /^lead failover p-a\/lead-a → p-b\/lead-b after \d+ ms: p-a\/lead-a 返回 HTTP 429$/.test(line)),
      `missing failover log line in:\n${lines.join("\n")}`,
    );
    // The lead_failover receipt and the actually-used route in the turn receipt.
    const task = store.listTasks(1)[0];
    const receipts = store.listReceipts(task.taskId, 20);
    const failover = receipts.find((receipt) => receipt.kind === "lead_failover");
    assert.ok(failover, "a lead_failover receipt must be recorded when the task exists");
    assert.equal(failover.payload.from, "p-a/lead-a");
    assert.equal(failover.payload.to, "p-b/lead-b");
    assert.equal(failover.payload.code, "llm_upstream_status");
    const turnReceipt = receipts.find((receipt) => receipt.kind === "turn");
    assert.ok(turnReceipt, "the turn receipt must exist");
    assert.deepEqual(turnReceipt.payload.leadRoute, { provider: "p-b", model: "lead-b" });
  } finally {
    coordinator.close();
    store.close();
  }
});

test("all routes fail -> 502 names every route tried and each error", async () => {
  const llm = routeLlm({
    "lead-a": fusionError("llm_upstream_status", "p-a/lead-a 返回 HTTP 429"),
    "lead-b": fusionError("llm_timeout", "upstream did not answer within 123456 ms"),
  });
  const { coordinator, store } = makeCoordinator({ llm, leadRoutes: [ROUTE_A, ROUTE_B] });
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({ parsed: userTurn("你好"), res });
    assert.equal(turn.status, 502);
    assert.match(res.body, /Fusion lead 调用失败/);
    assert.match(res.body, /全部 lead 路由已试尽/);
    assert.match(res.body, /lead-a/);
    assert.match(res.body, /lead-b/);
    assert.match(res.body, /HTTP 429/);
    assert.match(res.body, /did not answer within 123456 ms/);
    assert.deepEqual(llm.calls.map((call) => call.route.modelId), ["lead-a", "lead-b"]);
    const task = store.listTasks(1)[0];
    const leadError = store.listReceipts(task.taskId, 20).find((receipt) => receipt.kind === "lead_error");
    assert.ok(leadError);
    assert.equal(leadError.payload.code, "lead_all_routes_failed");
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- non-switchable errors ---------------------------------------------------

test("llm_aborted: no failover beyond the first route, current 502 behavior", async () => {
  const llm = routeLlm({
    "lead-a": fusionError("llm_aborted", "LLM call aborted: client stopped the turn"),
    "lead-b": { text: "must not be called" },
  });
  const { coordinator, store } = makeCoordinator({ llm, leadRoutes: [ROUTE_A, ROUTE_B] });
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({ parsed: userTurn("你好"), res });
    assert.equal(turn.status, 502);
    assert.match(res.body, /Fusion lead 调用失败：LLM call aborted: client stopped the turn/);
    assert.doesNotMatch(res.body, /全部 lead 路由已试尽/);
    assert.deepEqual(llm.calls.map((call) => call.route.modelId), ["lead-a"]);
    const task = store.listTasks(1)[0];
    const receipts = store.listReceipts(task.taskId, 20);
    assert.equal(receipts.some((receipt) => receipt.kind === "lead_failover"), false);
    const leadError = receipts.find((receipt) => receipt.kind === "lead_error");
    assert.equal(leadError.payload.code, "llm_aborted");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("an unexpected non-switchable code also stops at the first route", async () => {
  const llm = routeLlm({
    "lead-a": fusionError("llm_route_required", "callMessages requires a resolved provider route"),
    "lead-b": { text: "must not be called" },
  });
  const { coordinator, store } = makeCoordinator({ llm, leadRoutes: [ROUTE_A, ROUTE_B] });
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({ parsed: userTurn("你好"), res });
    assert.equal(turn.status, 502);
    assert.match(res.body, /Fusion lead 调用失败：callMessages requires a resolved provider route/);
    assert.deepEqual(llm.calls.map((call) => call.route.modelId), ["lead-a"]);
    const task = store.listTasks(1)[0];
    const leadError = store.listReceipts(task.taskId, 20).find((receipt) => receipt.kind === "lead_error");
    assert.equal(leadError.payload.code, "llm_route_required");
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- stickiness --------------------------------------------------------------

test("sticky: after a fallback answers, the next step of the SAME turn uses it first", async () => {
  const llm = routeLlm({
    "lead-a": fusionError("llm_upstream_unreachable", "p-a/lead-a 不可达：connect ECONNREFUSED"),
    "lead-b": [
      { content: [{ type: "tool_use", id: "toolu_state_1", name: "fusion_read_state", input: {} }] },
      { text: "粘性路由的第二步回答" },
    ],
  });
  const { coordinator, store } = makeCoordinator({ llm, leadRoutes: [ROUTE_A, ROUTE_B] });
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({ parsed: userTurn("读一下状态"), res });
    assert.equal(turn.status, 200);
    assert.equal(streamedText(res), "粘性路由的第二步回答");
    // Step 1 pays the primary's failure, step 2 goes straight to the winner.
    assert.deepEqual(llm.calls.map((call) => call.route.modelId), ["lead-a", "lead-b", "lead-b"]);
    const task = store.listTasks(1)[0];
    const failovers = store.listReceipts(task.taskId, 20).filter((receipt) => receipt.kind === "lead_failover");
    assert.equal(failovers.length, 1, "the failed primary is not retried within the turn");
    const turnReceipt = store.listReceipts(task.taskId, 20).find((receipt) => receipt.kind === "turn");
    assert.deepEqual(turnReceipt.payload.leadRoute, { provider: "p-b", model: "lead-b" });
  } finally {
    coordinator.close();
    store.close();
  }
});

test("stickiness resets on a fresh user turn: the primary is paid again first", async () => {
  // leadCooldownMs: 0 pins the OLD pure-stickiness semantics (2026-11-26): with
  // the cooldown on (the production default) a fresh turn skips the primary
  // that just answered 429 — see the cooldown tests below.
  const llm = routeLlm({
    "lead-a": fusionError("llm_upstream_status", "p-a/lead-a 返回 HTTP 429"),
    "lead-b": [{ text: "第一轮回答" }, { text: "第二轮回答" }],
  });
  const { coordinator } = makeCoordinator({ llm, leadRoutes: [ROUTE_A, ROUTE_B], leadCooldownMs: 0 });
  try {
    const res1 = fakeRes();
    const turn1 = await coordinator.handleTurn({ parsed: userTurn("第一问"), res: res1, sessionKey: "sticky-reset" });
    assert.equal(turn1.status, 200);
    assert.equal(streamedText(res1), "第一轮回答");
    assert.deepEqual(llm.calls.map((call) => call.route.modelId), ["lead-a", "lead-b"]);

    const res2 = fakeRes();
    const turn2 = await coordinator.handleTurn({ parsed: userTurn("第二问"), res: res2, sessionKey: "sticky-reset" });
    assert.equal(turn2.status, 200);
    assert.equal(streamedText(res2), "第二轮回答");
    // The new turn starts from the primary (failover again), not from the sticky winner.
    assert.deepEqual(llm.calls.map((call) => call.route.modelId), ["lead-a", "lead-b", "lead-a", "lead-b"]);
  } finally {
    coordinator.close();
  }
});

// ---- lead route cooldown (2026-11-26) ---------------------------------------

test("cooldown: a fresh turn skips the primary that just returned 429 and dials the route that answered", async () => {
  const lines = [];
  const llm = routeLlm({
    "lead-a": fusionError("llm_upstream_status", "p-a/lead-a 返回 HTTP 429"),
    "lead-b": [{ text: "第一轮回答" }, { text: "第二轮回答" }],
  });
  const { coordinator, store } = makeCoordinator({ llm, leadRoutes: [ROUTE_A, ROUTE_B], log: (line) => lines.push(line) });
  try {
    const res1 = fakeRes();
    const turn1 = await coordinator.handleTurn({ parsed: userTurn("第一问"), res: res1, sessionKey: "cooldown-cross-turn" });
    assert.equal(turn1.status, 200);
    assert.equal(streamedText(res1), "第一轮回答");
    assert.deepEqual(llm.calls.map((call) => call.route.modelId), ["lead-a", "lead-b"]);
    // Each fresh turn creates its own task; keep turn 1's for its receipts.
    const task1 = coordinator.session("cooldown-cross-turn").taskId;

    const res2 = fakeRes();
    const turn2 = await coordinator.handleTurn({ parsed: userTurn("第二问"), res: res2, sessionKey: "cooldown-cross-turn" });
    assert.equal(turn2.status, 200);
    assert.equal(streamedText(res2), "第二轮回答");
    // The production default (60000 ms) benches lead-a: the same 429 is not
    // paid a second time, lead-b is dialed directly.
    assert.deepEqual(llm.calls.map((call) => call.route.modelId), ["lead-a", "lead-b", "lead-b"]);
    assert.ok(
      lines.some((line) => /^lead cooldown skip p-a\/lead-a \(\d+ms\)$/.test(line)),
      `missing cooldown skip line in:\n${lines.join("\n")}`,
    );
    assert.equal(
      store.listReceipts(task1, 20).filter((receipt) => receipt.kind === "lead_failover").length,
      1,
      "only the first turn failed over",
    );
    const task2 = coordinator.session("cooldown-cross-turn").taskId;
    assert.notEqual(task2, task1);
    const turn2Receipts = store.listReceipts(task2, 20);
    assert.equal(
      turn2Receipts.some((receipt) => receipt.kind === "lead_failover"),
      false,
      "the benched primary produced no second failover",
    );
    // The turn receipt names the route that actually answered (the sticky
    // fallback), not the benched primary.
    const turnReceipt = turn2Receipts.find((receipt) => receipt.kind === "turn");
    assert.deepEqual(turnReceipt.payload.leadRoute, { provider: "p-b", model: "lead-b" });
  } finally {
    coordinator.close();
    store.close();
  }
});

test("cooldown: mutable clock — skip inside the window, all-cooled falls back to the original order, success clears the bench", async () => {
  // One scripted queue per route with a controllable clock:
  //   turn1 (t=0)    A 429, B answers            -> A benched until 1000
  //   turn2 (t=500)  A skipped, B answers
  //   turn3 (t=1200) A's bench expired: A 429 again, B answers
  //   turn4 (t=1300) A still benched, B 429      -> 502 (B benched until 2300)
  //   turn5 (t=1400) BOTH benched -> original order A,B (A 429, B 429) -> 502
  //   turn6 (t=1500) both benched -> original order A,B (A 429, B answers)
  //                  B's success CLEARS its bench
  //   turn7 (t=1600) A still benched, B alive    -> only B is dialed
  // Without the success-clear, turn7 would find both routes benched and dial
  // A again.
  let clock = 0;
  const lines = [];
  const llm = routeLlm({
    "lead-a": fusionError("llm_upstream_status", "p-a/lead-a 返回 HTTP 429"),
    "lead-b": [
      { text: "t1" },
      { text: "t2" },
      { text: "t3" },
      fusionError("llm_upstream_status", "p-b/lead-b 返回 HTTP 429"),
      fusionError("llm_upstream_status", "p-b/lead-b 返回 HTTP 429"),
      { text: "t6" },
      { text: "t7" },
    ],
  });
  const { coordinator } = makeCoordinator({
    llm,
    leadRoutes: [ROUTE_A, ROUTE_B],
    leadCooldownMs: 1000,
    now: () => clock,
    log: (line) => lines.push(line),
  });
  const run = async (text) => {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({ parsed: userTurn(text), res, sessionKey: "cooldown-clock" });
    return { status: turn.status, text: streamedText(res) };
  };
  const modelsAsOf = (mark) => llm.calls.slice(mark).map((call) => call.route.modelId);
  try {
    let mark = 0;
    clock = 0;
    const t1 = await run("第一问");
    assert.equal(t1.status, 200);
    assert.deepEqual(modelsAsOf(mark), ["lead-a", "lead-b"], "turn1 pays the primary once");
    mark = llm.calls.length;

    clock = 500;
    const t2 = await run("第二问");
    assert.equal(t2.status, 200);
    assert.deepEqual(modelsAsOf(mark), ["lead-b"], "turn2 skips the benched primary");
    mark = llm.calls.length;

    clock = 1200;
    const t3 = await run("第三问");
    assert.equal(t3.status, 200);
    assert.deepEqual(modelsAsOf(mark), ["lead-a", "lead-b"], "the expired bench is dialed again");
    mark = llm.calls.length;

    clock = 1300;
    const t4 = await run("第四问");
    assert.equal(t4.status, 502);
    assert.deepEqual(modelsAsOf(mark), ["lead-b"], "A is benched, only the fallback is tried");
    mark = llm.calls.length;

    clock = 1400;
    const t5 = await run("第五问");
    assert.equal(t5.status, 502);
    assert.deepEqual(modelsAsOf(mark), ["lead-a", "lead-b"], "an all-cooled list falls back to the ORIGINAL order");
    mark = llm.calls.length;

    clock = 1500;
    const t6 = await run("第六问");
    assert.equal(t6.status, 200);
    assert.deepEqual(modelsAsOf(mark), ["lead-a", "lead-b"], "all-cooled again: A first, then B answers");
    mark = llm.calls.length;

    clock = 1600;
    const t7 = await run("第七问");
    assert.equal(t7.status, 200);
    assert.deepEqual(modelsAsOf(mark), ["lead-b"], "B's success cleared its bench: A is still skipped, no all-cooled fallback");
    assert.ok(lines.some((line) => line.includes("lead cooldown skip p-a/lead-a")), "skips are logged");
  } finally {
    coordinator.close();
  }
});

test("cooldown: gateway Retry-After extends the lead bench past leadCooldownMs", async () => {
  let clock = 0;
  const llm = routeLlm({
    "lead-a": [
      fusionError("llm_upstream_status", "p-a/lead-a 返回 HTTP 429", {
        status: 429,
        retryAfterMs: 60_000,
        retryHeaders: { "retry-after": "60" },
      }),
      { text: "a recovered" },
    ],
    "lead-b": [{ text: "b1" }, { text: "b2" }],
  });
  const { coordinator } = makeCoordinator({
    llm,
    leadRoutes: [ROUTE_A, ROUTE_B],
    leadCooldownMs: 1000,
    now: () => clock,
  });
  try {
    clock = 0;
    let res = fakeRes();
    let turn = await coordinator.handleTurn({ parsed: userTurn("t1"), res, sessionKey: "hint-cooldown" });
    assert.equal(turn.status, 200);
    assert.deepEqual(llm.calls.map((call) => call.route.modelId), ["lead-a", "lead-b"]);

    clock = 30_000;
    res = fakeRes();
    turn = await coordinator.handleTurn({ parsed: userTurn("t2"), res, sessionKey: "hint-cooldown" });
    assert.equal(turn.status, 200);
    assert.deepEqual(llm.calls.slice(2).map((call) => call.route.modelId), ["lead-b"], "A stays benched past the base 1000 ms");

    clock = 60_001;
    res = fakeRes();
    turn = await coordinator.handleTurn({ parsed: userTurn("t3"), res, sessionKey: "hint-cooldown" });
    assert.equal(turn.status, 200);
    assert.deepEqual(llm.calls.slice(3).map((call) => call.route.modelId), ["lead-a"], "after Retry-After expires A is dialed first again");
  } finally {
    coordinator.close();
  }
});

test("cooldown: Retry-After does not revive the bench when leadCooldownMs is 0", async () => {
  let clock = 0;
  const llm = routeLlm({
    "lead-a": [
      fusionError("llm_upstream_status", "p-a/lead-a 返回 HTTP 429", { status: 429, retryAfterMs: 60_000 }),
      { text: "a again" },
    ],
    "lead-b": [{ text: "b1" }],
  });
  const { coordinator } = makeCoordinator({
    llm,
    leadRoutes: [ROUTE_A, ROUTE_B],
    leadCooldownMs: 0,
    now: () => clock,
  });
  try {
    clock = 0;
    await coordinator.handleTurn({ parsed: userTurn("t1"), res: fakeRes(), sessionKey: "hint-off" });
    clock = 10;
    await coordinator.handleTurn({ parsed: userTurn("t2"), res: fakeRes(), sessionKey: "hint-off" });
    assert.deepEqual(llm.calls.map((call) => call.route.modelId), ["lead-a", "lead-b", "lead-a"]);
  } finally {
    coordinator.close();
  }
});

test("all routes fail: the last route's HTTP status and gateway retry headers reach the client", async () => {
  const llm = routeLlm({
    "lead-a": fusionError("llm_upstream_status", "p-a/lead-a 返回 HTTP 503", {
      status: 503,
      retryAfterMs: 30_000,
      retryHeaders: { "retry-after": "30" },
    }),
    "lead-b": fusionError("llm_upstream_status", "p-b/lead-b 返回 HTTP 429", {
      status: 429,
      retryAfterMs: 45_000,
      shouldRetry: false,
      retryHeaders: { "retry-after": "45", "x-should-retry": "false", "content-type": "text/plain" },
    }),
  });
  const { coordinator } = makeCoordinator({ llm, leadRoutes: [ROUTE_A, ROUTE_B], leadCooldownMs: 0 });
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({ parsed: userTurn("你好"), res, sessionKey: "hint-terminal" });
    assert.equal(turn.status, 429);
    assert.equal(res.status, 429);
    assert.equal(res.headers["content-type"], "application/json; charset=utf-8");
    assert.equal(res.headers["retry-after"], "45");
    assert.equal(res.headers["x-should-retry"], "false");
    assert.equal(res.headers["x-other"], undefined);
    assert.match(res.body, /Fusion lead 调用失败/);
    assert.match(res.body, /lead-a/);
    assert.match(res.body, /lead-b/);
  } finally {
    coordinator.close();
  }
});

// ---- fuse plumbing -------------------------------------------------------------

test("without leadTimeoutMs the lead call carries no timeoutMs (llm.mjs's own default applies)", async () => {
  const llm = routeLlm({ "lead-a": { text: "无保险丝配置的回答" } });
  const { coordinator } = makeCoordinator({ llm });
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({ parsed: userTurn("你好"), res });
    assert.equal(turn.status, 200);
    assert.equal(llm.calls.length, 1);
    assert.equal(llm.calls[0].timeoutMs, undefined);
    assert.equal(coordinator.leadTimeoutMs, undefined);
    assert.deepEqual(coordinator.leadRoutes.map((route) => route.modelId), ["lead-a"]);
    assert.equal(coordinator.leadRoute.modelId, "lead-a");
  } finally {
    coordinator.close();
  }
});

// ---- request passthrough ---------------------------------------------------

test("the request's anthropic thinking param reaches every lead call untouched", async () => {
  const llm = routeLlm({
    "lead-a": fusionError("llm_upstream_status", "p-a/lead-a 返回 HTTP 500"),
    "lead-b": { text: "带 thinking 参数的回答" },
  });
  const { coordinator } = makeCoordinator({ llm, leadRoutes: [ROUTE_A, ROUTE_B] });
  try {
    const res = fakeRes();
    const thinking = { type: "enabled", budget_tokens: 8192 };
    const turn = await coordinator.handleTurn({ parsed: { ...userTurn("你好"), thinking }, res });
    assert.equal(turn.status, 200);
    assert.equal(streamedText(res), "带 thinking 参数的回答");
    // Each lead call (the failed primary and the fallback) carries the same
    // thinking object the client sent, exactly like timeoutMs does.
    assert.deepEqual(llm.calls[0].thinking, thinking);
    assert.deepEqual(llm.calls[1].thinking, thinking);
  } finally {
    coordinator.close();
  }
});
