// gateway/advisor.mjs behaviour-baseline tests (0.23.3 engine-merge safety net).
// These pin the CURRENT observable behaviour of the Advisor coordinator's
// shared machinery — the per-session turn queue, the queued-abort contract,
// the injected clock, the activeTurns latch, the 400 waiting sentence, the
// step-limit dual channel, the abort-event asymmetry (NO task/stop-requested /
// task/paused) and the usage read model — so the "one engine, three faces"
// refactor must keep every byte identical. Mirrors gateway-advisor.test.mjs's
// harness (makeScriptedLlm / fakeRes / userParsed).
import test from "node:test";
import assert from "node:assert/strict";

import { createAdvisorCoordinator, CONSULT_TOOL_NAME } from "../gateway/advisor.mjs";
import { createGatewayStore } from "../gateway/store.mjs";
import { loadPrompts } from "../gateway/prompts.mjs";

// ---- fixtures -------------------------------------------------------------

const MAIN_ROUTE = { providerId: "p-main", modelId: "main-model", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k" };
const ADVISOR_ROUTE = { providerId: "p-advisor", modelId: "advisor-model", baseUrl: "http://127.0.0.1:2/v1", apiKey: "k" };

const CLIENT_TOOLS = [
  { name: "Read", description: "read a file", input_schema: { type: "object", properties: { path: { type: "string" } } } },
  { name: "Edit", description: "edit a file", input_schema: { type: "object", properties: {} } },
  { name: "Write", description: "write a file", input_schema: { type: "object", properties: {} } },
  { name: "Bash", description: "run a command", input_schema: { type: "object", properties: {} } },
];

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

function textResponse(text, usage = { input_tokens: 10, output_tokens: 5 }) {
  const content = [{ type: "text", text }];
  return {
    content,
    text,
    toolUses: [],
    usage,
    stopReason: "end_turn",
    durationMs: 1,
  };
}

function toolResponse(calls, usage = { input_tokens: 10, output_tokens: 5 }) {
  const toolUses = calls.map((call) => ({
    type: "tool_use",
    id: call.id,
    name: call.name,
    input: call.input ?? {},
  }));
  const content = [...(calls.text ? [{ type: "text", text: calls.text }] : []), ...toolUses];
  return { content, text: "", toolUses, usage, stopReason: "tool_use", durationMs: 1 };
}

/** A manually resolved promise gate. */
function makeGate() {
  let open;
  const promise = new Promise((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/**
 * Gated scripted LLM for the serialization/abort pins: every main call is
 * held at an injected gate; advisor calls answer NO_CONCERNS.
 */
function gatedMainLlm(gateFor) {
  const calls = [];
  let active = 0;
  let maxActive = 0;
  const started = [];
  const fn = async (request) => {
    const kind = request.route?.modelId === ADVISOR_ROUTE.modelId ? "advisor" : "main";
    const index = calls.length;
    calls.push({ kind, request });
    started.push({ index, kind });
    if (kind === "advisor") {
      return textResponse("NO_CONCERNS", { input_tokens: 2, output_tokens: 2 });
    }
    active += 1;
    maxActive = Math.max(maxActive, active);
    try {
      const gate = gateFor(index, request);
      if (gate) await gate.promise;
      return textResponse(`answer-${index}`);
    } finally {
      active -= 1;
    }
  };
  fn.calls = calls;
  fn.started = started;
  fn.maxActive = () => maxActive;
  return fn;
}

function makeCoordinator({ callLlm, workflowOptions = { mode: "on_demand" }, config, now, log } = {}) {
  const store = createGatewayStore({ file: ":memory:" });
  const coordinator = createAdvisorCoordinator({
    store,
    leadRoute: MAIN_ROUTE,
    workerRoute: ADVISOR_ROUTE,
    prompts: loadPrompts(),
    callLlm,
    workflowOptions,
    ...(config ? { config } : {}),
    ...(now ? { now } : {}),
    ...(log ? { log } : {}),
  });
  return { store, coordinator };
}

const userParsed = (text) => ({
  model: "auto",
  stream: false,
  tools: CLIENT_TOOLS,
  messages: [{ role: "user", content: [{ type: "text", text }] }],
});

// ---- 1. per-session serialization: a throwing turn does not poison the chain

test("baseline advisor serialization: same sessionKey queues, and a throwing turn does not poison the chain", async () => {
  // Pins advisor.mjs handleTurn: prior.then(() => gate, () => gate) — a
  // rejected first turn never wedges the session's queue.
  const llm = gatedMainLlm(() => null);
  const { store, coordinator } = makeCoordinator({ callLlm: llm });
  try {
    const originalCreateTask = store.createTask.bind(store);
    let failOnce = true;
    store.createTask = (input) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("boom in first advisor turn");
      }
      return originalCreateTask(input);
    };
    await assert.rejects(
      coordinator.handleTurn({ parsed: userParsed("boom"), sink: fakeRes(), sessionKey: "adv-serial-throw" }),
      /boom in first advisor turn/,
    );
    const next = await coordinator.handleTurn({ parsed: userParsed("ok"), sink: fakeRes(), sessionKey: "adv-serial-throw" });
    assert.equal(next.status, 200, "the queued next turn still runs after a rejected predecessor");
    assert.equal(next.aborted, false);
  } finally {
    coordinator.close();
    store.close();
  }
});

test("baseline advisor serialization: two same-session turns never overlap and run in order", async () => {
  // Pins the queue itself: one slot per sessionKey, strictly sequential.
  const firstGate = makeGate();
  const llm = gatedMainLlm((index) => (index === 0 ? firstGate : null));
  const { store, coordinator } = makeCoordinator({ callLlm: llm });
  try {
    const first = coordinator.handleTurn({ parsed: userParsed("第一问"), sink: fakeRes(), sessionKey: "adv-serial-same" });
    for (let i = 0; i < 100 && llm.started.length < 1; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(llm.started.length, 1, "first turn reached the LLM");
    const second = coordinator.handleTurn({ parsed: userParsed("第二问"), sink: fakeRes(), sessionKey: "adv-serial-same" });
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(llm.calls.length, 1, "the second same-session turn waits");
    assert.equal(llm.maxActive(), 1);
    firstGate.open();
    const [r1, r2] = await Promise.all([first, second]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(llm.calls.length, 2);
    assert.equal(llm.maxActive(), 1, "strictly sequential: no overlap for one session");
  } finally {
    firstGate.open();
    coordinator.close();
    store.close();
  }
});

// ---- 2. queued abort contract

test("baseline advisor abort: a turn aborted while queued returns the exact 499 object and never runs", async () => {
  // Pins advisor.mjs abortedResult: exactly {status:499, events:[], bytes:0,
  // aborted:true}, no response headers, and no model call for the aborted turn.
  const firstGate = makeGate();
  const llm = gatedMainLlm((index) => (index === 0 ? firstGate : null));
  const { store, coordinator } = makeCoordinator({ callLlm: llm });
  try {
    const first = coordinator.handleTurn({ parsed: userParsed("first"), sink: fakeRes(), sessionKey: "adv-queued-abort" });
    for (let i = 0; i < 100 && llm.started.length < 1; i += 1) await new Promise((resolve) => setImmediate(resolve));
    const controller = new AbortController();
    const res2 = fakeRes();
    const queued = coordinator.handleTurn({
      parsed: userParsed("queued"),
      sink: res2,
      sessionKey: "adv-queued-abort",
      signal: controller.signal,
    });
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    firstGate.open();
    const [r1, r2] = await Promise.all([first, queued]);
    assert.equal(r1.status, 200);
    assert.deepEqual(r2, { status: 499, events: [], bytes: 0, aborted: true });
    assert.equal(llm.calls.length, 1, "the queued aborted turn never called the LLM");
    assert.equal(res2.headersSent, false, "the aborted queued turn wrote nothing");
  } finally {
    firstGate.open();
    coordinator.close();
    store.close();
  }
});

// ---- 3. injected clock

test("baseline advisor clock: options.now drives lastTurnAtMs and the lastTurnAt ISO string", async () => {
  // Pins touchSession: the turn-end touch uses the injected clock, so
  // lastTurnAtMs === clock and lastTurnAt === new Date(clock).toISOString()
  // (never Date.now()).
  let clock = 123_456_789;
  const { store, coordinator } = makeCoordinator({
    callLlm: async () => textResponse("ok"),
    now: () => clock,
  });
  try {
    const turn = await coordinator.handleTurn({ parsed: userParsed("任务"), sink: fakeRes(), sessionKey: "adv-clock" });
    assert.equal(turn.status, 200);
    const session = coordinator.sessions.get("adv-clock");
    assert.ok(session, "the turn installed a session");
    assert.equal(session.lastTurnAtMs, clock, "lastTurnAtMs comes from the injected clock");
    assert.equal(session.lastTurnAt, new Date(clock).toISOString(), "lastTurnAt is the ISO twin of the injected clock");
    assert.notEqual(session.lastTurnAtMs, Date.now());
    // A fresh user turn replaces the session object; the fresh one still runs
    // on the injected (moved) clock.
    clock = 987_654_321;
    const turn2 = await coordinator.handleTurn({ parsed: userParsed("第二问"), sink: fakeRes(), sessionKey: "adv-clock" });
    assert.equal(turn2.status, 200);
    const fresh = coordinator.sessions.get("adv-clock");
    assert.ok(fresh);
    assert.notEqual(fresh, session, "a fresh user turn replaced the session object");
    assert.equal(fresh.lastTurnAtMs, clock, "the fresh turn's touch uses the moved clock");
    assert.equal(fresh.lastTurnAt, new Date(clock).toISOString());
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- 4. activeTurns latch

test("baseline advisor latch: activeTurns is >0 mid-turn, 0 after, and pins the session against the idle TTL", async () => {
  // Pins runTurn's finally: activeTurns = Math.max(0, (activeTurns ?? 1) - 1)
  // with touch+sweep only when it reaches 0, and sessionProtected's
  // activeTurns guard, so an in-flight session is never TTL-evicted.
  const gate = makeGate();
  const llm = gatedMainLlm(() => gate);
  const { store, coordinator } = makeCoordinator({
    callLlm: llm,
    config: { sessionTtlMs: 1 },
  });
  try {
    const turn = coordinator.handleTurn({ parsed: userParsed("长任务"), sink: fakeRes(), sessionKey: "adv-latch" });
    for (let i = 0; i < 100 && llm.started.length < 1; i += 1) await new Promise((resolve) => setImmediate(resolve));
    const mid = coordinator.sessions.get("adv-latch");
    assert.ok(mid, "session exists mid-turn");
    assert.ok(mid.activeTurns > 0, "activeTurns is pinned above zero while the turn is in flight");
    gate.open();
    const result = await turn;
    assert.equal(result.status, 200);
    assert.equal(mid.activeTurns, 0, "activeTurns returns to 0 after the turn settles");
    // adminSnapshot also exposes activeTurns: back to 0 there as well.
    const snap = coordinator.adminSnapshot();
    const entry = snap.sessions.find((item) => item.key === "adv-latch");
    assert.ok(entry, "the admin snapshot lists the session");
    assert.equal(entry.activeTurns, 0);
  } finally {
    gate.open();
    coordinator.close();
    store.close();
  }
});

test("baseline advisor latch: an idle session past the TTL is evicted once activeTurns is 0", async () => {
  // The inverse pin: unpinned + idle past TTL => evicted on access.
  let clock = 1_000_000;
  const { store, coordinator } = makeCoordinator({
    callLlm: async () => textResponse("ok"),
    now: () => clock,
    config: { sessionTtlMs: 5000 },
  });
  try {
    const turn = await coordinator.handleTurn({ parsed: userParsed("任务"), sink: fakeRes(), sessionKey: "adv-ttl" });
    assert.equal(turn.status, 200);
    assert.ok(coordinator.sessions.has("adv-ttl"));
    clock += 6000;
    assert.equal(coordinator.session("adv-ttl"), null, "idle-expired session evicted on access once unpinned");
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- 5. 400 waiting sentence (full text, per-mode)

test("baseline advisor waiting: the 400 sentence is the exact Advisor wording", async () => {
  // Pins advisor.mjs runTurnInner's waiting branch byte-for-byte (the prefix
  // names the workflow) plus status/type. A partial tool_result batch is
  // answered this way; the main model is never called for it.
  let call = 0;
  const mainCalls = [];
  const callLlm = async (request) => {
    const kind = request.route?.modelId === ADVISOR_ROUTE.modelId ? "advisor" : "main";
    if (kind === "advisor") return textResponse("NO_CONCERNS");
    call += 1;
    mainCalls.push(request);
    if (call === 1) {
      return toolResponse([
        { id: "toolu_adv_wait_1", name: "Read", input: { path: "a" } },
        { id: "toolu_adv_wait_2", name: "Bash", input: { command: "ls" } },
      ]);
    }
    return textResponse("done");
  };
  const { store, coordinator } = makeCoordinator({ callLlm });
  try {
    const res1 = fakeRes();
    const turn1 = await coordinator.handleTurn({ parsed: userParsed("读文件"), sink: res1, sessionKey: "adv-waiting" });
    assert.equal(turn1.status, 200);
    const emitted = JSON.parse(res1.body).content.filter((block) => block.type === "tool_use");
    assert.equal(emitted.length, 2, "the main model asked for two client tools");
    const pendingId2 = emitted.find((block) => block.name === "Bash").id;

    const res2 = fakeRes();
    // Partial batch: only one of the two pending ids is answered.
    const answered = emitted.find((block) => block.name === "Read").id;
    const turn2 = await coordinator.handleTurn({
      parsed: {
        model: "auto",
        stream: false,
        tools: CLIENT_TOOLS,
        messages: [
          { role: "user", content: [{ type: "text", text: "读文件" }] },
          { role: "assistant", content: emitted },
          { role: "user", content: [{ type: "tool_result", tool_use_id: answered, content: "partial" }] },
        ],
      },
      sink: res2,
      sessionKey: "adv-waiting",
    });
    assert.equal(turn2.status, 400);
    assert.equal(turn2.aborted, false);
    assert.equal(res2.status, 400);
    const body = JSON.parse(res2.body);
    assert.equal(body.type, "error");
    assert.equal(body.error.type, "invalid_request_error");
    // The exact Advisor sentence: prefix + count + id + the fixed tail.
    assert.equal(
      body.error.message,
      `Advisor 仍在等待 1 个 tool_result（${pendingId2}）；请把同一条 assistant 消息里的工具结果一次性返回。`,
    );
    assert.equal(call, 1, "the waiting 400 never called the model again");
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- 6. step limit: dual channel

test("baseline advisor step limit: user text is the shared sentence, the transcript hint is Advisor-only (no fusion_read_state), the event reason is advisor_main_step_limit", async () => {
  // Pins the 0.23.3 dual channel AND low-③'s current behaviour: the
  // user-visible text is the shared plain sentence; the main-transcript
  // [提示] block is the SHORT Advisor form (「已暂停；请继续对话以恢复」)
  // with NO fusion_read_state pointer (advisor has no such tool — an
  // intentional difference from Fusion/Swarm); task/paused reason is
  // advisor_main_step_limit; and a FAILED task/paused write is logged
  // (advisor logs, Fusion/Swarm swallow).
  let call = 0;
  const requests = [];
  const lines = [];
  const callLlm = async (request) => {
    call += 1;
    requests.push(request);
    // Every step calls a tool OFF the face: the loop answers it in-process
    // with an error result and continues, so it runs to the cap (a known
    // client tool would suspend the turn instead).
    return toolResponse([{ id: `r-${call}`, name: "NoSuchTool", input: {} }]);
  };
  const { store, coordinator } = makeCoordinator({
    callLlm,
    workflowOptions: { mode: "on_demand", maxMainSteps: 2 },
    log: (line) => lines.push(String(line)),
  });
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({ parsed: userParsed("长任务"), sink: res, sessionKey: "adv-step-limit" });
    assert.equal(turn.status, 200);
    // User channel: exactly the shared sentence, nothing else.
    const texts = JSON.parse(res.body).content.filter((block) => block.type === "text").map((block) => block.text);
    assert.deepEqual(texts, ["本轮处理在内部步骤达到上限后暂停，进度已保留；请继续对话以恢复。"]);
    assert.equal(call, 2, "the main loop ran exactly the capped number of steps");
    // Internal channel: the LAST main request's last user message carries the
    // SHORT Advisor hint — no fusion_read_state, no 工作流配置/组合配置.
    const lastMessages = requests[requests.length - 1].messages;
    const lastUser = [...lastMessages].reverse().find((message) => message.role === "user");
    assert.ok(lastUser, "the last request had a user message");
    const blocks = Array.isArray(lastUser.content) ? lastUser.content : [];
    const hint = blocks.find((block) => block.type === "text" && String(block.text).startsWith("[提示]"));
    assert.ok(hint, "the transcript carries the [提示] hint block");
    assert.equal(hint.text, "[提示] 本轮主循环达到 2 步上限，已暂停；请继续对话以恢复。");
    assert.equal(hint.text.includes("fusion_read_state"), false, "advisor's hint must not point at a tool it lacks");
    // Event channel: task/paused with the Advisor reason string.
    const task = store.listTasks(1)[0];
    const paused = store.listEvents(task.taskId, 100).find((event) => event.type === "task/paused");
    assert.ok(paused, "task/paused was written");
    assert.equal(paused.payload.reason, "advisor_main_step_limit");
    assert.equal(store.loadState(task.taskId).phase, "PAUSED");
    // The advisor's task/paused catch LOGS failures (unlike Fusion/Swarm's
    // empty catch) — nothing failed here, so no such line, but the happy-path
    // write went through: the event exists above.
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- 6b. step-limit task/paused write failure: the Advisor catch LOGS

test("baseline advisor step limit: a failing task/paused write is logged and the turn still 200s", async () => {
  // Pins advisor.mjs:1055-1056's LOGGING catch: unlike Fusion/Swarm's empty
  // catch, a task/paused write failure here produces a log line naming the
  // error, and the pause text still reaches the user.
  let call = 0;
  const callLlm = async () => {
    call += 1;
    return toolResponse([{ id: `r-${call}`, name: "NoSuchTool", input: {} }]);
  };
  const lines = [];
  const { store, coordinator } = makeCoordinator({
    callLlm,
    workflowOptions: { mode: "on_demand", maxMainSteps: 1 },
    log: (line) => lines.push(String(line)),
  });
  let pausedAttempts = 0;
  const originalAppend = store.append.bind(store);
  store.append = (taskId, type, payload) => {
    if (type === "task/paused") {
      pausedAttempts += 1;
      throw new Error("paused write boom");
    }
    return originalAppend(taskId, type, payload);
  };
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({ parsed: userParsed("长任务"), sink: res, sessionKey: "adv-pause-fail" });
    assert.equal(turn.status, 200, "the logging catch swallowed the write failure");
    const texts = JSON.parse(res.body).content.filter((block) => block.type === "text").map((block) => block.text);
    assert.deepEqual(texts, ["本轮处理在内部步骤达到上限后暂停，进度已保留；请继续对话以恢复。"]);
    assert.equal(pausedAttempts, 1, "the task/paused write really was attempted (and threw)");
    assert.equal(
      lines.some((line) => line.includes("task/paused record failed") && line.includes("paused write boom")),
      true,
      "Advisor logs the failed task/paused write with the error message",
    );
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- 7. abort events (the Advisor side of the asymmetry)

test("baseline advisor abort events: abortSession writes NO task/stop-requested and NO task/paused", async () => {
  // Pins the documented asymmetry (low-③ adjacent): Fusion and Swarm write
  // task/stop-requested + task/paused on abort; Advisor writes NEITHER — its
  // abortSession only aborts the controller and clears pending bridge
  // entries. The task's event list must stay free of both types.
  const gate = makeGate();
  const llm = gatedMainLlm(() => gate);
  const { store, coordinator } = makeCoordinator({ callLlm: llm });
  try {
    const turn = coordinator.handleTurn({ parsed: userParsed("长任务"), sink: fakeRes(), sessionKey: "adv-abort-events" });
    for (let i = 0; i < 100 && llm.started.length < 1; i += 1) await new Promise((resolve) => setImmediate(resolve));
    const info = coordinator.stateInfo("adv-abort-events");
    assert.ok(info.taskId, "the in-flight turn had a task");
    coordinator.abortSession("adv-abort-events", "client_disconnected");
    gate.open();
    const result = await turn;
    assert.ok(result.status === 499 || result.status === 200, `turn settled with ${result.status}`);
    const events = store.listEvents(info.taskId, 200);
    assert.equal(
      events.some((event) => event.type === "task/stop-requested"),
      false,
      "advisor abortSession never writes task/stop-requested",
    );
    assert.equal(
      events.some((event) => event.type === "task/paused"),
      false,
      "advisor abortSession never writes task/paused",
    );
    assert.equal(coordinator.session("adv-abort-events").aborted, "client_disconnected");
  } finally {
    gate.open();
    coordinator.close();
    store.close();
  }
});

// ---- 11. usage read-model shape

test("baseline advisor usage: stateInfo.usage is usageByRole plus a zero-filled advisor bucket", async () => {
  // Pins advisor.mjs stateInfo: usage is the per-role object from
  // store.usageByRole with the advisor bucket ALWAYS present (zero-filled
  // when no advisor call happened) — never the Fusion lead/worker/total
  // three-bucket summary.
  const calls = [];
  const callLlm = async (request) => {
    const kind = request.route?.modelId === ADVISOR_ROUTE.modelId ? "advisor" : "main";
    calls.push(kind);
    if (kind === "advisor") return textResponse("NO_CONCERNS", { input_tokens: 5, output_tokens: 3 });
    if (calls.length === 1) {
      return toolResponse([{ id: "c1", name: CONSULT_TOOL_NAME, input: {} }]);
    }
    return textResponse("done", { input_tokens: 11, output_tokens: 7 });
  };
  const { store, coordinator } = makeCoordinator({ callLlm });
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({ parsed: userParsed("任务"), sink: res, sessionKey: "adv-usage" });
    assert.equal(turn.status, 200);
    assert.equal(calls.filter((kind) => kind === "advisor").length, 1, "one advisor call happened");
    const info = coordinator.stateInfo("adv-usage");
    // Per-role shape: lead + advisor, NO total/worker buckets.
    assert.equal("total" in info.usage, false, "no Fusion total bucket in Advisor");
    assert.equal("worker" in info.usage, false, "no Fusion worker bucket in Advisor");
    assert.equal(info.usage.lead.calls, 2, "both main steps landed in the lead role");
    assert.equal(info.usage.lead.input, 21);
    assert.equal(info.usage.lead.output, 12);
    assert.equal(info.usage.advisor.calls, 1);
    assert.equal(info.usage.advisor.input, 5);
    assert.equal(info.usage.advisor.output, 3);
  } finally {
    coordinator.close();
    store.close();
  }
});

test("baseline advisor usage: with no advisor call the advisor bucket is zero-filled, and an unknown session reads all-zero buckets", async () => {
  // The missing-bucket pin: usageByRole returns only lead, but stateInfo
  // still surfaces advisor with a zero bucket; an unknown session key reads
  // the zero shape, never {} (advisor always fills).
  const callLlm = async () => textResponse("done", { input_tokens: 4, output_tokens: 2 });
  const { store, coordinator } = makeCoordinator({ callLlm });
  try {
    const turn = await coordinator.handleTurn({ parsed: userParsed("任务"), sink: fakeRes(), sessionKey: "adv-usage-zero" });
    assert.equal(turn.status, 200);
    const info = coordinator.stateInfo("adv-usage-zero");
    assert.deepEqual(Object.keys(info.usage).sort(), ["advisor", "lead"]);
    assert.deepEqual(info.usage.advisor, { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    // Unknown session: both buckets zero-filled, not {}.
    const unknown = coordinator.stateInfo("adv-usage-none");
    assert.deepEqual(unknown.usage, {
      advisor: { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
    assert.deepEqual(unknown.usage.advisor, { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  } finally {
    coordinator.close();
    store.close();
  }
});
