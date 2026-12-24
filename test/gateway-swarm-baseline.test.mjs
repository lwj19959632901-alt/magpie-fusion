// gateway/swarm.mjs behaviour-baseline tests (0.23.3 engine-merge safety net).
// These pin the CURRENT observable behaviour of the Swarm coordinator's shared
// machinery — the per-session turn queue, the queued-abort contract, the
// injected clock, the activeTurns latch, the 400 waiting sentence, the
// step-limit dual channel, the path-gate receipts/fuse and the digest/usage
// read models — so the "one engine, three faces" refactor must keep every
// byte identical. Everything runs against the real SQLite store (:memory:)
// and a scripted provider layer, mirroring gateway-swarm.test.mjs's harness.
import test from "node:test";
import assert from "node:assert/strict";

import { createSwarmCoordinator } from "../gateway/swarm.mjs";
import { createGatewayStore } from "../gateway/store.mjs";
import { loadPrompts } from "../gateway/prompts.mjs";

// ---- fixtures -------------------------------------------------------------

const CLIENT_TOOLS = [
  { name: "Read", description: "read a file", input_schema: { type: "object", properties: { path: { type: "string" } } } },
  { name: "Edit", description: "edit a file", input_schema: { type: "object", properties: {} } },
  { name: "Write", description: "write a file", input_schema: { type: "object", properties: {} } },
  { name: "Bash", description: "run a command", input_schema: { type: "object", properties: {} } },
];

const LEAD_ROUTE = { providerId: "p-lead", modelId: "lead-model", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k" };
const WORKER_ROUTE = { providerId: "p-worker", modelId: "worker-model", baseUrl: "http://127.0.0.1:2/v1", apiKey: "k" };
const VERIFIER_ROUTE = { providerId: "p-verifier", modelId: "verifier-model", baseUrl: "http://127.0.0.1:3/v1", apiKey: "k" };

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

/** A manually resolved promise gate: await gate.promise, open with gate.open(). */
function makeGate() {
  let open;
  const promise = new Promise((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/**
 * Scripted LLM whose calls can be held open at an injected gate; call 0 is the
 * coordinator (lead route), later calls answer whatever route asks.
 */
function gatedLlm(gateFor) {
  const calls = [];
  let active = 0;
  let maxActive = 0;
  const started = [];
  const fn = async (request) => {
    const index = calls.length;
    calls.push(request);
    active += 1;
    maxActive = Math.max(maxActive, active);
    started.push({ index, key: request.route.modelId });
    try {
      const gate = gateFor(index, request);
      if (gate) await gate.promise;
      const content = [{ type: "text", text: `answer-${index}` }];
      return {
        content,
        text: `answer-${index}`,
        toolUses: [],
        usage: { input_tokens: 1, output_tokens: 1 },
        stopReason: "end_turn",
        durationMs: 1,
      };
    } finally {
      active -= 1;
    }
  };
  fn.calls = calls;
  fn.started = started;
  fn.maxActive = () => maxActive;
  fn.active = () => active;
  return fn;
}

function makeCoordinator({ callLlm, workflowOptions, config, now, log, sessionTtlMs } = {}) {
  const store = createGatewayStore({ file: ":memory:" });
  const coordinator = createSwarmCoordinator({
    store,
    prompts: loadPrompts(),
    callLlm,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    verifierRoute: VERIFIER_ROUTE,
    ...(workflowOptions ? { workflowOptions } : {}),
    ...(config ? { config } : {}),
    ...(now ? { now } : {}),
    ...(log ? { log } : {}),
    ...(sessionTtlMs !== undefined ? { sessionTtlMs } : {}),
  });
  return { store, coordinator };
}

const freshParsed = (text) => ({
  model: "auto",
  stream: false,
  tools: CLIENT_TOOLS,
  messages: [{ role: "user", content: [{ type: "text", text }] }],
});

async function settle(times = 20) {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

// ---- 1. per-session serialization: a throwing turn does not poison the chain

test("baseline swarm serialization: same sessionKey queues, and a throwing turn does not poison the chain", async () => {
  // Pins swarm.mjs handleTurn: prior.then(() => gate, () => gate) — the tail
  // settles only when BOTH the (possibly rejected) predecessor settled and
  // this turn released, so a rejected first turn never wedges the session.
  const { store, coordinator } = makeCoordinator({ callLlm: gatedLlm(() => null) });
  try {
    const originalCreateTask = store.createTask.bind(store);
    let failOnce = true;
    store.createTask = (input) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("boom in first swarm turn");
      }
      return originalCreateTask(input);
    };
    await assert.rejects(
      coordinator.handleTurn({ parsed: freshParsed("boom"), sink: fakeRes(), sessionKey: "swarm-serial-throw" }),
      /boom in first swarm turn/,
    );
    const next = await coordinator.handleTurn({ parsed: freshParsed("ok"), sink: fakeRes(), sessionKey: "swarm-serial-throw" });
    assert.equal(next.status, 200, "the queued next turn still runs after a rejected predecessor");
    assert.equal(next.aborted, false);
  } finally {
    coordinator.close();
    store.close();
  }
});

test("baseline swarm serialization: two same-session turns never overlap and run in order", async () => {
  // Pins the queue itself: the second same-session handleTurn must not reach
  // the LLM until the first fully settles (one slot per sessionKey).
  const firstGate = makeGate();
  const llm = gatedLlm((index) => (index === 0 ? firstGate : null));
  const { store, coordinator } = makeCoordinator({ callLlm: llm });
  try {
    const first = coordinator.handleTurn({ parsed: freshParsed("第一问"), sink: fakeRes(), sessionKey: "swarm-serial-same" });
    for (let i = 0; i < 100 && llm.started.length < 1; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(llm.started.length, 1, "first turn reached the LLM");
    const second = coordinator.handleTurn({ parsed: freshParsed("第二问"), sink: fakeRes(), sessionKey: "swarm-serial-same" });
    await settle(20);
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

test("baseline swarm abort: a turn aborted while queued returns the exact 499 object and never runs", async () => {
  // Pins the queued-abort contract (swarm.mjs abortTurnResult): exactly
  // {status:499, events:[], bytes:0, aborted:true}, no response headers, and
  // the model is never called for the aborted turn.
  const firstGate = makeGate();
  const llm = gatedLlm((index) => (index === 0 ? firstGate : null));
  const { store, coordinator } = makeCoordinator({ callLlm: llm });
  try {
    const first = coordinator.handleTurn({ parsed: freshParsed("first"), sink: fakeRes(), sessionKey: "swarm-queued-abort" });
    for (let i = 0; i < 100 && llm.started.length < 1; i += 1) await new Promise((resolve) => setImmediate(resolve));
    const controller = new AbortController();
    const res2 = fakeRes();
    const queued = coordinator.handleTurn({
      parsed: freshParsed("queued"),
      sink: res2,
      sessionKey: "swarm-queued-abort",
      signal: controller.signal,
    });
    await settle(20);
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

test("baseline swarm clock: options.now drives lastTurnAtMs and the lastTurnAt ISO string", async () => {
  // Pins touchSession: the turn-end touch uses the injected clock, so
  // lastTurnAtMs === clock and lastTurnAt === new Date(clock).toISOString()
  // (never Date.now()).
  let clock = 123_456_789;
  const { store, coordinator } = makeCoordinator({
    callLlm: async () => ({ content: [], text: "ok", toolUses: [], usage: { input_tokens: 1, output_tokens: 1 }, durationMs: 1 }),
    now: () => clock,
  });
  try {
    const turn = await coordinator.handleTurn({ parsed: freshParsed("任务"), sink: fakeRes(), sessionKey: "swarm-clock" });
    assert.equal(turn.status, 200);
    const session = coordinator.sessions.get("swarm-clock");
    assert.ok(session, "the turn installed a session");
    assert.equal(session.lastTurnAtMs, clock, "lastTurnAtMs comes from the injected clock");
    assert.equal(session.lastTurnAt, new Date(clock).toISOString(), "lastTurnAt is the ISO twin of the injected clock");
    assert.notEqual(session.lastTurnAtMs, Date.now());
    // A fresh user turn replaces the session object (a fresh task), and the
    // new session's clock fields still come from the injected clock — the
    // moved value, never Date.now().
    clock = 987_654_321;
    const turn2 = await coordinator.handleTurn({ parsed: freshParsed("第二问"), sink: fakeRes(), sessionKey: "swarm-clock" });
    assert.equal(turn2.status, 200);
    const fresh = coordinator.sessions.get("swarm-clock");
    assert.ok(fresh, "the fresh turn installed a session");
    assert.notEqual(fresh, session, "a fresh user turn replaced the session object");
    assert.equal(fresh.lastTurnAtMs, clock, "the fresh turn's touch uses the moved clock");
    assert.equal(fresh.lastTurnAt, new Date(clock).toISOString());
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- 4. activeTurns latch

test("baseline swarm latch: activeTurns is >0 mid-turn, 0 after, and pins the session against the idle TTL", async () => {
  // Pins runTurn's finally: activeTurns = Math.max(0, (activeTurns ?? 1) - 1)
  // with touch+sweep only when it reaches 0, and sessionProtected's
  // activeTurns guard, so an in-flight session is never TTL-evicted.
  const gate = makeGate();
  const llm = gatedLlm(() => gate);
  const { store, coordinator } = makeCoordinator({
    callLlm: llm,
    sessionTtlMs: 1,
  });
  try {
    const turn = coordinator.handleTurn({ parsed: freshParsed("长任务"), sink: fakeRes(), sessionKey: "swarm-latch" });
    for (let i = 0; i < 100 && llm.started.length < 1; i += 1) await new Promise((resolve) => setImmediate(resolve));
    const mid = coordinator.sessions.get("swarm-latch");
    assert.ok(mid, "session exists mid-turn");
    assert.ok(mid.activeTurns > 0, "activeTurns is pinned above zero while the turn is in flight");
    gate.open();
    const result = await turn;
    assert.equal(result.status, 200);
    assert.equal(mid.activeTurns, 0, "activeTurns returns to 0 after the turn settles");
    // TTL=1ms and real time has passed: the session survives purely because
    // activeTurns is back to 0 (touch happened) — assert the accessor still
    // resolves it (it was NOT evicted mid-turn; post-turn it may be swept on
    // the next access, which is the documented opportunistic behaviour).
    const after = coordinator.session("swarm-latch");
    assert.ok(after === null || after.activeTurns === 0, "no lingering pin after the turn");
  } finally {
    gate.open();
    coordinator.close();
    store.close();
  }
});

test("baseline swarm latch: an idle session past the TTL is evicted once activeTurns is 0", async () => {
  // The inverse pin: with activeTurns back at 0, an idle session IS swept by
  // the TTL (so the latch is what protected it during the turn, nothing else).
  let clock = 1_000_000;
  const { store, coordinator } = makeCoordinator({
    callLlm: async () => ({ content: [], text: "ok", toolUses: [], usage: { input_tokens: 1, output_tokens: 1 }, durationMs: 1 }),
    now: () => clock,
    sessionTtlMs: 5000,
  });
  try {
    const turn = await coordinator.handleTurn({ parsed: freshParsed("任务"), sink: fakeRes(), sessionKey: "swarm-ttl" });
    assert.equal(turn.status, 200);
    assert.ok(coordinator.sessions.has("swarm-ttl"));
    clock += 6000;
    assert.equal(coordinator.session("swarm-ttl"), null, "idle-expired session evicted on access once unpinned");
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- 5. 400 waiting sentence (full text, per-mode)

test("baseline swarm waiting: the 400 sentence is the exact Swarm wording", async () => {
  // Pins swarm.mjs runTurnInner's waiting branch byte-for-byte (the prefix
  // names the workflow) plus status/type. Only a partial tool_result batch is
  // answered this way; the coordinator LLM must not be called for it.
  let call = 0;
  const callLlm = async () => {
    call += 1;
    return { content: [{ type: "text", text: "done" }], text: "done", toolUses: [], usage: { input_tokens: 1, output_tokens: 1 }, durationMs: 1 };
  };
  const { store, coordinator } = makeCoordinator({ callLlm });
  try {
    // Install a two-call pending wave directly on the shared bridge (the
    // gateway's own registry), exactly like a coordinator step that asked for
    // two client tools at once.
    const pendingId = "toolu_swarm_wait_1";
    const pendingId2 = "toolu_swarm_wait_2";
    for (const [id, name] of [
      [pendingId, "Read"],
      [pendingId2, "Bash"],
    ]) {
      coordinator.bridge.register({ id, owner: "lead", sessionKey: "swarm-waiting", name });
    }

    const res2 = fakeRes();
    // A PARTIAL batch of the two-call wave: answering only one pending id
    // hits the waiting branch ({kind:"waiting", missing:[the other id]}).
    const turn2 = await coordinator.handleTurn({
      parsed: {
        model: "auto",
        stream: false,
        tools: CLIENT_TOOLS,
        messages: [
          { role: "user", content: [{ type: "text", text: "读文件" }] },
          {
            role: "assistant",
            content: [
              { type: "tool_use", id: pendingId, name: "Read", input: { path: "a" } },
              { type: "tool_use", id: pendingId2, name: "Bash", input: {} },
            ],
          },
          { role: "user", content: [{ type: "tool_result", tool_use_id: pendingId, content: "partial" }] },
        ],
      },
      sink: res2,
      sessionKey: "swarm-waiting",
    });
    assert.equal(turn2.status, 400);
    assert.equal(turn2.aborted, false);
    assert.equal(res2.status, 400);
    const body = JSON.parse(res2.body);
    assert.equal(body.type, "error");
    assert.equal(body.error.type, "invalid_request_error");
    // The exact Swarm sentence: prefix + count + id + the fixed tail.
    assert.equal(
      body.error.message,
      `Swarm 仍在等待 1 个 tool_result（${pendingId2}）；请把同一条 assistant 消息里的工具结果一次性返回。`,
    );
    assert.equal(call, 0, "the waiting 400 never called the model");
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- 6. step limit: dual channel (user text + internal transcript + event)

test("baseline swarm step limit: user text is the shared sentence, the transcript hint is Swarm-only, the event reason is coordinator_step_limit", async () => {
  // Pins the 0.23.3 dual channel: the USER-visible text is the shared plain
  // sentence (no orchestration vocabulary), while the coordinator transcript
  // gets the Swarm-flavoured [提示] block (swarm_read_state 或 swarm_read /
  // 工作流配置), and task/paused carries reason coordinator_step_limit.
  let call = 0;
  const callLlm = async (request) => {
    call += 1;
    requests.push(request);
    const content = [{ type: "tool_use", id: `c-${call}`, name: "swarm_read", input: { sinceSeq: 0 } }];
    return { content, toolUses: content, text: "", usage: { input_tokens: 1, output_tokens: 1 }, durationMs: 1 };
  };
  const requests = [];
  const { store, coordinator } = makeCoordinator({
    callLlm,
    workflowOptions: { maxCoordinatorSteps: 2 },
  });
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({ parsed: freshParsed("长任务"), sink: res, sessionKey: "swarm-step-limit" });
    assert.equal(turn.status, 200);
    // User channel: exactly the shared sentence, nothing else.
    const texts = JSON.parse(res.body).content.filter((block) => block.type === "text").map((block) => block.text);
    assert.deepEqual(texts, ["本轮处理在内部步骤达到上限后暂停，进度已保留；请继续对话以恢复。"]);
    // The coordinator LLM ran exactly the capped number of steps.
    assert.equal(call, 2);
    // Internal channel: the LAST request's last user message carries the
    // Swarm-flavoured [提示] hint block.
    const lastMessages = requests[requests.length - 1].messages;
    const lastUser = [...lastMessages].reverse().find((message) => message.role === "user");
    assert.ok(lastUser, "the last request had a user message");
    const blocks = Array.isArray(lastUser.content) ? lastUser.content : [];
    const hint = blocks.find((block) => block.type === "text" && String(block.text).startsWith("[提示]"));
    assert.ok(hint, "the transcript carries the [提示] hint block");
    assert.match(hint.text, /\[提示\] 本轮 Coordinator 内部循环达到 2 步上限，已暂停。/);
    assert.ok(hint.text.includes("swarm_read_state 或 swarm_read"), "the Swarm hint names both read tools");
    assert.ok(hint.text.includes("工作流配置"), "the Swarm hint says 工作流配置");
    assert.equal(hint.text.includes("组合配置"), false, "the Fusion wording must not leak into Swarm");
    // Event channel: task/paused with the Swarm reason string.
    const task = store.listTasks(1)[0];
    const paused = store.listEvents(task.taskId, 100).find((event) => event.type === "task/paused");
    assert.ok(paused, "task/paused was written");
    assert.equal(paused.payload.reason, "coordinator_step_limit");
    assert.equal(store.loadState(task.taskId).phase, "PAUSED");
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- 6b. step-limit task/paused write failure: the Swarm catch is SILENT

test("baseline swarm step limit: a failing task/paused write is swallowed silently (empty catch, turn still 200)", async () => {
  // Pins swarm.mjs:2606's EMPTY catch: a task/paused write failure must
  // neither fail the turn nor log — the pause text still reaches the user.
  // (The Advisor twin LOGS the failure; pinned in the advisor baseline.)
  const lines = [];
  let call = 0;
  const callLlm = async () => {
    call += 1;
    const content = [{ type: "tool_use", id: `c-${call}`, name: "swarm_read", input: { sinceSeq: 0 } }];
    return { content, toolUses: content, text: "", usage: { input_tokens: 1, output_tokens: 1 }, durationMs: 1 };
  };
  const { store, coordinator } = makeCoordinator({
    callLlm,
    workflowOptions: { maxCoordinatorSteps: 1 },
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
    const turn = await coordinator.handleTurn({ parsed: freshParsed("长任务"), sink: res, sessionKey: "swarm-paused-write" });
    assert.equal(turn.status, 200, "the empty catch swallowed the write failure");
    const texts = JSON.parse(res.body).content.filter((block) => block.type === "text").map((block) => block.text);
    assert.deepEqual(texts, ["本轮处理在内部步骤达到上限后暂停，进度已保留；请继续对话以恢复。"]);
    assert.equal(pausedAttempts, 1, "the task/paused write really was attempted (and threw)");
    assert.equal(
      lines.some((line) => line.includes("paused write boom")),
      false,
      "Swarm's task/paused catch is silent — no log line",
    );
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- 8. path gate receipts + fuse consequences

test("baseline swarm path gate: receipt payload keys are name/tool/paths/attempts; three strikes fail the worker with swarm_worker_failed and no task/paused", async () => {
  // Pins the Swarm gate receipts: kind swarm_path_rejected with payload
  // {name, tool, paths, attempts} (name is the Swarm-only extra over Fusion),
  // and the fuse consequence — the WORKER is marked failed with a
  // swarm_worker_failed receipt, but the task itself is NOT paused (the
  // coordinator keeps running; only Fusion writes task/paused
  // path_gate_violation).
  let lead = 0;
  let worker = 0;
  const callLlm = async (request) => {
    const model = request.route?.modelId;
    if (model === "lead-model") {
      lead += 1;
      if (lead === 1) {
        const content = [
          {
            type: "tool_use",
            id: "sp",
            name: "swarm_spawn",
            input: { workers: [{ name: "pg", goal: "改文件", brief: "只改 src", allowedPaths: ["src"] }] },
          },
        ];
        return { content, toolUses: content, text: "", usage: { input_tokens: 1, output_tokens: 1 }, durationMs: 1 };
      }
      if (lead === 2) {
        const content = [{ type: "tool_use", id: "wait", name: "swarm_wait", input: {} }];
        return { content, toolUses: content, text: "", usage: { input_tokens: 1, output_tokens: 1 }, durationMs: 1 };
      }
      if (lead === 3) {
        const content = [{ type: "tool_use", id: "fin", name: "swarm_finish", input: { summary: "记录失败" } }];
        return { content, toolUses: content, text: "", usage: { input_tokens: 1, output_tokens: 1 }, durationMs: 1 };
      }
      return { content: [{ type: "text", text: "结束。" }], text: "结束。", toolUses: [], usage: { input_tokens: 1, output_tokens: 1 }, durationMs: 1 };
    }
    if (model === "worker-model") {
      worker += 1;
      const content = [
        { type: "tool_use", id: `w-${worker}`, name: "Write", input: { file_path: "other/file.js", content: "x" } },
      ];
      return { content, toolUses: content, text: "", usage: { input_tokens: 1, output_tokens: 1 }, durationMs: 1 };
    }
    throw new Error(`unexpected route ${model}`);
  };
  const { store, coordinator } = makeCoordinator({ callLlm });
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({ parsed: freshParsed("改文件"), sink: res, sessionKey: "swarm-path-gate" });
    assert.equal(turn.status, 200);
    assert.equal(worker, 3, "three rejected steps, then the worker fused");
    const info = coordinator.stateInfo("swarm-path-gate");
    assert.equal(info.workers[0].state, "failed");
    assert.equal(info.workers[0].reason, "path_gate_violation");

    const receipts = store.listReceipts(info.taskId, 200);
    const rejected = receipts.filter((receipt) => receipt.kind === "swarm_path_rejected");
    assert.equal(rejected.length, 3);
    // Payload keys are exactly the Swarm set (name is the extra over the
    // Fusion worker_path_rejected payload).
    for (const receipt of rejected) {
      assert.deepEqual(Object.keys(receipt.payload).sort(), ["attempts", "name", "paths", "tool"]);
      assert.equal(receipt.payload.name, "pg");
      assert.equal(receipt.payload.tool, "Write");
      assert.deepEqual(receipt.payload.paths, ["other/file.js"]);
    }
    assert.deepEqual(
      rejected.map((receipt) => receipt.payload.attempts).sort(),
      [1, 2, 3],
    );
    // The fuse consequence: a swarm_worker_failed receipt exists, and NO
    // task/paused was written for the gate (the Fusion twin pauses; Swarm
    // only fails the worker).
    const failed = receipts.find((receipt) => receipt.kind === "swarm_worker_failed");
    assert.ok(failed, "the fuse wrote swarm_worker_failed");
    assert.deepEqual(Object.keys(failed.payload).sort(), ["error", "name", "reason", "state"]);
    assert.equal(failed.payload.name, "pg");
    assert.equal(failed.payload.reason, "path_gate_violation");
    const events = store.listEvents(info.taskId, 200);
    assert.equal(
      events.some((event) => event.type === "task/paused" && event.payload.reason === "path_gate_violation"),
      false,
      "Swarm never writes task/paused for the path gate",
    );
    assert.equal(store.loadState(info.taskId).phase, "COMPLETED", "the coordinator still finished the task");
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- 10. profile digest

test("baseline swarm digest: profile/frozen is swarm- + first 16 of the swarmCoordinator digest, prompts field is prompts.digests", async () => {
  // Pins swarm.mjs startTask: digest = `swarm-${digests.swarmCoordinator
  // .slice(0,16)}` and the prompts field carries the WHOLE prompts.digests
  // map (not the Fusion 4-way profile-<hash>).
  const prompts = loadPrompts();
  const { store, coordinator } = makeCoordinator({
    callLlm: async () => ({ content: [{ type: "text", text: "ok" }], text: "ok", toolUses: [], usage: { input_tokens: 1, output_tokens: 1 }, durationMs: 1 }),
  });
  try {
    const turn = await coordinator.handleTurn({ parsed: freshParsed("任务"), sink: fakeRes(), sessionKey: "swarm-digest" });
    assert.equal(turn.status, 200);
    const task = store.listTasks(1)[0];
    const profile = store.listEvents(task.taskId, 20).find((event) => event.type === "profile/frozen");
    assert.ok(profile, "profile/frozen was written");
    assert.equal(profile.payload.digest, `swarm-${prompts.digests.swarmCoordinator.slice(0, 16)}`);
    assert.deepEqual(profile.payload.prompts, prompts.digests);
    assert.notEqual(profile.payload.digest.startsWith("profile-"), true, "the Fusion profile-<hash> form must not appear here");
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- 11. usage read-model shape

test("baseline swarm usage: stateInfo.usage is the per-role object (no lead/worker/total Fusion buckets)", async () => {
  // Pins swarm.mjs usageSummary: stateInfo.usage is store.usageByRole's
  // grouped-by-role object — a "lead" key for coordinator steps, never the
  // Fusion {lead, worker, total} three-bucket summary.
  const usage = { input_tokens: 11, output_tokens: 7 };
  const callLlm = async (request) => {
    const content = [{ type: "text", text: "完成" }];
    return {
      content,
      text: "完成",
      toolUses: [],
      usage: request.route?.modelId === "lead-model" ? usage : { input_tokens: 2, output_tokens: 2 },
      durationMs: 1,
    };
  };
  const { store, coordinator } = makeCoordinator({ callLlm });
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({ parsed: freshParsed("任务"), sink: res, sessionKey: "swarm-usage" });
    assert.equal(turn.status, 200);
    const info = coordinator.stateInfo("swarm-usage");
    // Per-role object shape, not the Fusion three buckets.
    assert.equal(typeof info.usage, "object");
    assert.equal("total" in info.usage, false, "no Fusion total bucket in Swarm");
    assert.equal("lead" in info.usage, true, "the coordinator step landed in the lead role bucket");
    assert.deepEqual(Object.keys(info.usage), ["lead"]);
    assert.equal(info.usage.lead.calls, 1);
    assert.equal(info.usage.lead.input, 11);
    assert.equal(info.usage.lead.output, 7);
    // No session (unknown key) reads as the empty object, not the Fusion zeros.
    assert.deepEqual(coordinator.stateInfo("swarm-usage-none").usage, {});
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- 7. abort events (Swarm side of the asymmetry)

test("baseline swarm abort events: a non-terminal task gets task/stop-requested then task/paused with the caller's reason", async () => {
  // Pins swarm.mjs abortSession: when the task phase is not
  // COMPLETED/CANCELLED/FAILED/PAUSED, the abort writes task/stop-requested
  // {intent:pause} first, then task/paused with the CALLER's reason string.
  // (The Advisor twin writes neither — pinned in the advisor baseline.)
  const gate = makeGate();
  const llm = gatedLlm(() => gate);
  const { store, coordinator } = makeCoordinator({ callLlm: llm });
  try {
    const turn = coordinator.handleTurn({ parsed: freshParsed("长任务"), sink: fakeRes(), sessionKey: "swarm-abort-events" });
    for (let i = 0; i < 100 && llm.started.length < 1; i += 1) await new Promise((resolve) => setImmediate(resolve));
    coordinator.abortSession("swarm-abort-events", "client_disconnected");
    gate.open();
    const result = await turn;
    assert.ok(result.status === 499 || result.status === 200, `turn settled with ${result.status}`);
    const info = coordinator.stateInfo("swarm-abort-events");
    assert.ok(info.taskId, "the aborted turn had a task");
    const events = store.listEvents(info.taskId, 200);
    const stop = events.find((event) => event.type === "task/stop-requested");
    const paused = events.find((event) => event.type === "task/paused");
    assert.ok(stop, "task/stop-requested was written");
    assert.deepEqual(stop.payload, { intent: "pause" });
    assert.ok(paused, "task/paused was written");
    assert.equal(paused.payload.reason, "client_disconnected");
    // Order: stop-requested precedes paused (seq ascending when read reversed).
    assert.ok(stop.seq < paused.seq, "stop-requested precedes paused");
  } finally {
    gate.open();
    coordinator.close();
    store.close();
  }
});
