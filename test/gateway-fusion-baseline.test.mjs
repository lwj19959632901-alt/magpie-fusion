// gateway/coordinator.mjs (Fusion) + cross-workflow behaviour-baseline tests
// (0.23.3 engine-merge safety net). These pin the CURRENT observable Fusion
// behaviour the shared-engine refactor must keep byte-identical: the 400
// waiting sentence, the step-limit dual channel, the path-gate receipts/fuse,
// the takeover/DIRECT tool-result bytes, the profile digest, the usage read
// model, and the isShellTool/verifierToolsFor classifier twins. Mirrors
// gateway-coordinator.test.mjs's harness (scriptedLlm / createCoordinator /
// fakeRes).
import test from "node:test";
import assert from "node:assert/strict";

import { createCoordinator, isShellTool, verifierToolsFor } from "../gateway/coordinator.mjs";
import { isShellTool as swarmIsShellTool, verifierToolsFor as swarmVerifierToolsFor } from "../gateway/swarm.mjs";
import { createGatewayStore } from "../gateway/store.mjs";
import { loadPrompts } from "../gateway/prompts.mjs";

// ---- fixtures -------------------------------------------------------------

const CLIENT_TOOLS = [
  { name: "Read", description: "read a file", input_schema: { type: "object", properties: { path: { type: "string" } } } },
  { name: "Grep", description: "search", input_schema: { type: "object", properties: {} } },
  { name: "Edit", description: "edit a file", input_schema: { type: "object", properties: {} } },
  { name: "Write", description: "write a file", input_schema: { type: "object", properties: {} } },
  { name: "Bash", description: "run a command", input_schema: { type: "object", properties: {} } },
];

const LEAD_ROUTE = { providerId: "p-lead", modelId: "lead-model", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k" };
const WORKER_ROUTE = { providerId: "p-worker", modelId: "worker-model", baseUrl: "http://127.0.0.1:2/v1", apiKey: "k" };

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

/** Scripted LLM: one queue of responses, each tagged with the model it answers. */
function scriptedLlm(scripts) {
  const queue = [...scripts];
  const calls = [];
  const fn = async (request) => {
    calls.push({ model: request.route.modelId, messages: request.messages, tools: request.tools });
    const next = queue.shift();
    if (!next) throw new Error(`unexpected LLM call for ${request.route.modelId}`);
    if (next.model && next.model !== request.route.modelId) {
      throw new Error(`script mismatch: expected ${next.model}, called ${request.route.modelId}`);
    }
    const content = next.content ?? [];
    return {
      message: { content },
      content,
      text: content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join(""),
      toolUses: content.filter((block) => block.type === "tool_use"),
      usage: next.usage ?? { input_tokens: 10, output_tokens: 5 },
      stopReason: content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn",
      durationMs: 1,
    };
  };
  fn.calls = calls;
  fn.remaining = () => queue.length;
  return fn;
}

function toolUse(name, input, id) {
  return { type: "tool_use", id, name, input };
}

const directParsed = (text) => ({
  model: "auto",
  stream: false,
  tools: CLIENT_TOOLS,
  messages: [{ role: "user", content: [{ type: "text", text }] }],
});

function makeCoordinator({ llm, config, now, log } = {}) {
  const store = createGatewayStore({ file: ":memory:" });
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
    ...(config ? { config } : {}),
    ...(now ? { now } : {}),
    ...(log ? { log } : {}),
  });
  return { store, coordinator };
}

/** Extract the tool_result block the Lead saw for `id` in the call AFTER it was dispatched. */
function toolResultFor(call, id) {
  const results = call.messages
    .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
    .filter((block) => block?.type === "tool_result" && block.tool_use_id === id);
  return results[0] ?? null;
}

/** A manually resolved promise gate: await gate.promise, open with gate.open(). */
function makeGate() {
  let open;
  const promise = new Promise((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

// ---- 4. activeTurns latch (Fusion side)

test("baseline fusion latch: activeTurns is >0 mid-turn, 0 after, and pins the session against the idle TTL", async () => {
  // Pins runTurn's finally (coordinator.mjs:3056-3065): activeTurns =
  // Math.max(0, (activeTurns ?? 1) - 1) with touch+sweep only when it reaches
  // 0, and sessionProtected's activeTurns guard, so an in-flight session is
  // never TTL-evicted.
  const gate = makeGate();
  const calls = [];
  const llm = {
    calls,
    fn: async (request) => {
      calls.push(request);
      await gate.promise;
      const content = [{ type: "text", text: "ok" }];
      return {
        message: { content },
        content,
        text: "ok",
        toolUses: [],
        usage: { input_tokens: 1, output_tokens: 1 },
        stopReason: "end_turn",
        durationMs: 1,
      };
    },
  };
  const { store, coordinator } = makeCoordinator({
    llm: llm.fn,
    config: { sessionTtlMs: 1 },
  });
  try {
    const turn = coordinator.handleTurn({ parsed: directParsed("长任务"), res: fakeRes(), sessionKey: "fuse-latch" });
    for (let i = 0; i < 100 && calls.length < 1; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 1, "the turn reached the LLM");
    const mid = coordinator.sessions.get("fuse-latch");
    assert.ok(mid, "session exists mid-turn");
    assert.ok(mid.activeTurns > 0, "activeTurns is pinned above zero while the turn is in flight");
    // The accessor sweeps first: with TTL=1ms and real time passed, the
    // session survives ONLY because activeTurns > 0.
    const seen = coordinator.session("fuse-latch");
    assert.ok(seen, "the sweeping accessor did not evict the in-flight session");
    assert.ok(seen.activeTurns > 0);
    gate.open();
    const result = await turn;
    assert.equal(result.status, 200);
    assert.equal(mid.activeTurns, 0, "activeTurns returns to 0 after the turn settles");
  } finally {
    gate.open();
    coordinator.close();
    store.close();
  }
});

// ---- 5. 400 waiting sentence (Fusion side, full text)

test("baseline fusion waiting: the 400 sentence is the exact Fusion wording", async () => {
  // Pins coordinator.mjs runTurnInner's waiting branch byte-for-byte (the
  // prefix names the workflow) plus status/type. Only a partial tool_result
  // batch is answered this way; the Lead model must not be called for it.
  const llm = scriptedLlm([
    { model: "lead-model", content: [toolUse("Read", { file_path: "a" }, "toolu_lead_wait_1"), toolUse("Grep", {}, "toolu_lead_wait_2")] },
    { model: "lead-model", content: [{ type: "text", text: "done" }] },
  ]);
  const { store, coordinator } = makeCoordinator({ llm });
  try {
    const res1 = fakeRes();
    const turn1 = await coordinator.handleTurn({ parsed: directParsed("读文件"), res: res1, sessionKey: "fuse-waiting" });
    assert.equal(turn1.status, 200);
    const emitted = JSON.parse(res1.body).content.filter((block) => block.type === "tool_use");
    assert.equal(emitted.length, 2, "the Lead asked for two client tools");
    const answered = emitted.find((block) => block.name === "Read").id;
    const pendingId2 = emitted.find((block) => block.name === "Grep").id;

    const res2 = fakeRes();
    // Partial batch: only one of the two pending ids is answered.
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
      res: res2,
      sessionKey: "fuse-waiting",
    });
    assert.equal(turn2.status, 400);
    assert.equal(turn2.aborted, false);
    assert.equal(res2.status, 400);
    const body = JSON.parse(res2.body);
    assert.equal(body.type, "error");
    assert.equal(body.error.type, "invalid_request_error");
    // The exact Fusion sentence: prefix + count + id + the fixed tail.
    assert.equal(
      body.error.message,
      `Fusion 仍在等待 1 个 tool_result（${pendingId2}）；请把同一条 assistant 消息里的工具结果一次性返回。`,
    );
    assert.equal(llm.calls.length, 1, "the waiting 400 never called the model again");
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- 6. step limit: dual channel (Fusion side)

test("baseline fusion step limit: user text is the shared sentence, the transcript hint is Fusion-only, the event reason is lead_step_limit", async () => {
  // Pins the 0.23.3 dual channel: the USER-visible text is the shared plain
  // sentence, while the Lead transcript gets the Fusion-flavoured [提示]
  // block (fusion_read_state / 组合配置), and task/paused carries reason
  // lead_step_limit.
  const llm = scriptedLlm([
    { model: "lead-model", content: [toolUse("fusion_read_state", {}, "st-1")] },
    { model: "lead-model", content: [toolUse("fusion_read_state", {}, "st-2")] },
  ]);
  const { store, coordinator } = makeCoordinator({ llm, config: { maxLeadSteps: 2 } });
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({ parsed: directParsed("长任务"), res, sessionKey: "fuse-step-limit" });
    assert.equal(turn.status, 200);
    // User channel: exactly the shared sentence, nothing else.
    const texts = JSON.parse(res.body).content.filter((block) => block.type === "text").map((block) => block.text);
    assert.deepEqual(texts, ["本轮处理在内部步骤达到上限后暂停，进度已保留；请继续对话以恢复。"]);
    assert.equal(llm.calls.length, 2, "the Lead loop ran exactly the capped number of steps");
    // Internal channel: the LAST Lead request's last user message carries the
    // Fusion-flavoured hint block.
    const lastMessages = llm.calls[llm.calls.length - 1].messages;
    const lastUser = [...lastMessages].reverse().find((message) => message.role === "user");
    assert.ok(lastUser, "the last request had a user message");
    const blocks = Array.isArray(lastUser.content) ? lastUser.content : [];
    const hint = blocks.find((block) => block.type === "text" && String(block.text).startsWith("[提示]"));
    assert.ok(hint, "the transcript carries the [提示] hint block");
    assert.match(hint.text, /\[提示\] 本轮 Lead 内部循环达到 2 步上限，已暂停。/);
    assert.ok(hint.text.includes("可用 fusion_read_state 查看状态后继续"), "the Fusion hint names fusion_read_state");
    assert.ok(hint.text.includes("组合配置"), "the Fusion hint says 组合配置");
    assert.equal(hint.text.includes("工作流配置"), false, "the Swarm wording must not leak into Fusion");
    assert.equal(hint.text.includes("swarm_read"), false, "the Swarm tool name must not leak into Fusion");
    // Event channel: task/paused with the Fusion reason string.
    const task = store.listTasks(1)[0];
    const paused = store.listEvents(task.taskId, 100).find((event) => event.type === "task/paused");
    assert.ok(paused, "task/paused was written");
    assert.equal(paused.payload.reason, "lead_step_limit");
    assert.equal(store.loadState(task.taskId).phase, "PAUSED");
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- 6b. step-limit task/paused write failure: the Fusion catch is SILENT

test("baseline fusion step limit: a failing task/paused write is swallowed silently (empty catch, turn still 200)", async () => {
  // Pins coordinator.mjs:1847's EMPTY catch: a task/paused write failure must
  // neither fail the turn nor log — the pause text still reaches the user.
  // (The Advisor twin LOGS the failure; pinned in the advisor baseline.)
  const llm = scriptedLlm([{ model: "lead-model", content: [toolUse("fusion_read_state", {}, "st-1")] }]);
  const lines = [];
  const { store, coordinator } = makeCoordinator({
    llm,
    config: { maxLeadSteps: 1 },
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
    const turn = await coordinator.handleTurn({ parsed: directParsed("长任务"), res, sessionKey: "fuse-xfzq" });
    assert.equal(turn.status, 200, "the empty catch swallowed the write failure");
    const texts = JSON.parse(res.body).content.filter((block) => block.type === "text").map((block) => block.text);
    assert.deepEqual(texts, ["本轮处理在内部步骤达到上限后暂停，进度已保留；请继续对话以恢复。"]);
    assert.equal(pausedAttempts, 1, "the task/paused write really was attempted (and threw)");
    assert.equal(
      lines.some((line) => line.includes("paused write boom")),
      false,
      "Fusion's task/paused catch is silent — no log line",
    );
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- 8. path gate: receipt payload keys + fuse consequence (Fusion side)

test("baseline fusion path gate: receipt payload keys are tool/paths/attempts (no name); the third rejection writes task/paused path_gate_violation", async () => {
  // Pins the Fusion gate receipts: kind worker_path_rejected with payload
  // {tool, paths, attempts} ONLY (no Swarm `name` key — the documented
  // asymmetry), and the fuse consequence: the DELEGATION is paused with
  // task/paused reason path_gate_violation (unlike Swarm, which only fails
  // the worker).
  const llm = scriptedLlm([
    {
      model: "lead-model",
      content: [toolUse("fusion_delegate", { goal: "g", brief: "b", requirements: ["只改 src"], allowedPaths: ["src"], mode: "implement" }, "d1")],
    },
    { model: "worker-model", content: [toolUse("Write", { path: "other/evil.mjs", content: "x" }, "w1")] },
    { model: "worker-model", content: [toolUse("Write", { path: "elsewhere/out.mjs", content: "x" }, "w2")] },
    { model: "worker-model", content: [toolUse("Write", { path: "again/out.mjs", content: "x" }, "w3")] },
    { model: "lead-model", content: [{ type: "text", text: "收到。" }] },
  ]);
  const { store, coordinator } = makeCoordinator({ llm });
  try {
    const turn = await coordinator.handleTurn({ parsed: directParsed("只改 src"), res: fakeRes(), sessionKey: "fuse-path-gate" });
    assert.equal(turn.status, 200);
    const task = store.listTasks(1)[0];
    const taskState = store.loadState(task.taskId);
    assert.equal(taskState.phase, "PAUSED", "the breaker ended the delegation");
    assert.match(String(taskState.abortReason ?? ""), /path_gate_violation/);
    assert.equal(llm.calls.filter((call) => call.model === "worker-model").length, 3, "three rejected steps, then fused");
    const rejected = store.listReceipts(task.taskId, 100).filter((receipt) => receipt.kind === "worker_path_rejected");
    assert.equal(rejected.length, 3);
    // Payload keys are exactly the Fusion set — no Swarm `name` key.
    for (const receipt of rejected) {
      assert.deepEqual(Object.keys(receipt.payload).sort(), ["attempts", "paths", "tool"]);
      assert.equal(receipt.payload.tool, "Write");
      assert.equal(Array.isArray(receipt.payload.paths), true);
      assert.equal(typeof receipt.payload.attempts, "number");
    }
    assert.deepEqual(
      rejected.map((receipt) => receipt.payload.attempts).sort(),
      [1, 2, 3],
    );
    // The fuse consequence: task/paused path_gate_violation (the Swarm twin
    // never writes this).
    const paused = store.listEvents(task.taskId, 100).find((event) => event.type === "task/paused");
    assert.ok(paused, "task/paused was written");
    assert.equal(paused.payload.reason, "path_gate_violation");
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- 9. tool-result current bytes: takeover vs DIRECT

test("baseline fusion tool bytes: takeover fusion_submit_result returns {status:review-ready, actor:lead} with no verification placeholder (low ① actioned)", async () => {
  // Low ① (0.23.3 engine merge): the takeover return body dropped the
  // verification:"unverified" placeholder, aligning with the DIRECT branch's
  // external convention (no verification semantics in Lead tool results — the
  // audit event below keeps the honest marker). The store's report/submitted
  // record is unchanged.
  const llm = scriptedLlm([
    { model: "lead-model", content: [toolUse("fusion_delegate", { goal: "g", brief: "b", requirements: ["修好 x"], mode: "text" }, "d1")] },
    { model: "worker-model", content: [toolUse("fusion_submit_result", { status: "blocked", summary: "被阻塞", unresolved: ["需要接管"] }, "s1")] },
    { model: "lead-model", content: [toolUse("fusion_takeover", { reason: "Lead 接管修正" }, "t1")] },
    { model: "lead-model", content: [toolUse("fusion_submit_result", { status: "completed", summary: "Lead 修正完成", unresolved: [] }, "s2")] },
    { model: "lead-model", content: [toolUse("fusion_finish_direct", { reason: "接管后完成，未运行自动验收" }, "f1")] },
    { model: "lead-model", content: [{ type: "text", text: "接管后完成。" }] },
  ]);
  const { store, coordinator } = makeCoordinator({ llm });
  try {
    const turn = await coordinator.handleTurn({ parsed: directParsed("修好 x"), res: fakeRes(), sessionKey: "fuse-takeover" });
    assert.equal(turn.status, 200);
    const submitCall = llm.calls[llm.calls.length - 2]; // the call after fusion_submit_result
    const block = toolResultFor(submitCall, "s2");
    assert.ok(block, "the Lead saw the takeover submit result");
    assert.deepEqual(JSON.parse(block.content), { status: "review-ready", actor: "lead" });
    assert.equal("verification" in JSON.parse(block.content), false, "no verification field on the takeover result");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("baseline fusion tool bytes: DIRECT fusion_finish_direct returns {status:completed} with no verification field, while task/completed still records unverified", async () => {
  // Pins the 0.23.3 DIRECT branch: the Lead's tool result has NO verification
  // semantics at all ({"status":"completed"} exactly, no "unverified"
  // anywhere in the payload), while the audit event task/completed keeps
  // payload.verification === "unverified".
  const llm = scriptedLlm([
    { model: "lead-model", content: [toolUse("fusion_finish_direct", { reason: "纯问答，直接回答" }, "f1")] },
    { model: "lead-model", content: [{ type: "text", text: "这是答案。" }] },
  ]);
  const { store, coordinator } = makeCoordinator({ llm });
  try {
    const turn = await coordinator.handleTurn({ parsed: directParsed("一个纯问答"), res: fakeRes(), sessionKey: "fuse-direct" });
    assert.equal(turn.status, 200);
    const finishCall = llm.calls[1];
    const block = toolResultFor(finishCall, "f1");
    assert.ok(block, "the Lead saw the DIRECT finish result");
    const payload = JSON.parse(block.content);
    assert.deepEqual(payload, { status: "completed" });
    assert.equal("verification" in payload, false, "no verification field on the DIRECT result");
    assert.equal(JSON.stringify(payload).includes("unverified"), false, "no unverified word anywhere in the DIRECT result");
    // The audit event keeps the honest unverified marker.
    const task = store.listTasks(1)[0];
    const completed = store.listEvents(task.taskId, 50).find((event) => event.type === "task/completed");
    assert.ok(completed, "task/completed was written");
    assert.equal(completed.payload.verification, "unverified");
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- 3. injected clock (Fusion side)

test("baseline fusion clock: options.now drives lastTurnAtMs and the lastTurnAt ISO string", async () => {
  // Pins touchSession: the turn-end touch uses the injected clock (never
  // Date.now()).
  let clock = 123_456_789;
  const llm = scriptedLlm([{ model: "lead-model", content: [{ type: "text", text: "ok" }] }]);
  const { store, coordinator } = makeCoordinator({ llm, now: () => clock });
  try {
    const turn = await coordinator.handleTurn({ parsed: directParsed("任务"), res: fakeRes(), sessionKey: "fuse-clock" });
    assert.equal(turn.status, 200);
    const session = coordinator.sessions.get("fuse-clock");
    assert.ok(session, "the turn installed a session");
    assert.equal(session.lastTurnAtMs, clock, "lastTurnAtMs comes from the injected clock");
    assert.equal(session.lastTurnAt, new Date(clock).toISOString(), "lastTurnAt is the ISO twin of the injected clock");
    assert.notEqual(session.lastTurnAtMs, Date.now());
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- 10. profile digest (Fusion side; the nine-file digests are pinned in
//         gateway-verification-primitives.test.mjs:526 and stay untouched)

test("baseline fusion digest: profile/frozen.digest is digestText(lead:worker:verifier:compact) and prompts is the full digests map", async () => {
  // Pins coordinator.mjs startTask's profile event: the exact 4-way
  // profile-<hash> fingerprint (NOT the Swarm swarm-<16> form), plus the
  // whole prompts.digests map.
  const prompts = loadPrompts();
  const profileDigest = (text) => {
    let hash = 0;
    for (let index = 0; index < text.length; index += 1) hash = (hash * 31 + text.charCodeAt(index)) >>> 0;
    return `profile-${hash.toString(16)}`;
  };
  const llm = scriptedLlm([{ model: "lead-model", content: [{ type: "text", text: "ok" }] }]);
  const { store, coordinator } = makeCoordinator({ llm });
  try {
    const turn = await coordinator.handleTurn({ parsed: directParsed("任务"), res: fakeRes(), sessionKey: "fuse-digest" });
    assert.equal(turn.status, 200);
    const task = store.listTasks(1)[0];
    const profile = store.listEvents(task.taskId, 20).find((event) => event.type === "profile/frozen");
    assert.ok(profile, "profile/frozen was written");
    const digests = prompts.digests;
    assert.equal(profile.payload.digest, profileDigest(`${digests.lead}:${digests.worker}:${digests.verifier}:${digests.compact}`));
    assert.deepEqual(profile.payload.prompts, digests);
    assert.equal(profile.payload.digest.startsWith("swarm-"), false, "the Swarm digest form must not appear in Fusion");
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- 11. usage read-model shape (Fusion side)

test("baseline fusion usage: stateInfo.usage is the lead/worker/total three-bucket summary (never a per-role object, no lead worker_call)", async () => {
  // Pins coordinator.mjs usageSummary: stateInfo.usage is store.usageForTask's
  // {lead, worker, total} shape even for a lead-only task, and the
  // read-failure fallback is the same all-zero three buckets (never {} and
  // never a per-role map). Also pins that Fusion records NO lead
  // worker_call row (the Swarm twin does) — listWorkerCalls stays empty on a
  // lead-only task.
  const usage = { input_tokens: 11, output_tokens: 7 };
  const llm = scriptedLlm([{ model: "lead-model", content: [{ type: "text", text: "ok" }], usage }]);
  const { store, coordinator } = makeCoordinator({ llm });
  try {
    const turn = await coordinator.handleTurn({ parsed: directParsed("任务"), res: fakeRes(), sessionKey: "fuse-usage" });
    assert.equal(turn.status, 200);
    const session = coordinator.sessions.get("fuse-usage");
    assert.ok(session);
    const info = coordinator.stateInfo(session);
    // The exact three-bucket shape.
    assert.deepEqual(Object.keys(info.usage).sort(), ["lead", "total", "worker"]);
    assert.equal(info.usage.lead.calls, 1);
    assert.equal(info.usage.lead.input, 11);
    assert.equal(info.usage.lead.output, 7);
    assert.equal(info.usage.total.calls, 1);
    assert.equal(info.usage.total.input, 11);
    assert.deepEqual(info.usage.worker, { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    // No lead worker_call row (the Swarm engine records one; Fusion must not).
    const task = store.listTasks(1)[0];
    const workerCalls = store.listWorkerCalls(task.taskId, 50);
    assert.equal(workerCalls.length, 0, "Fusion records no worker_call for a lead-only turn");
    // Read failure (no task) degrades to the same three zero buckets, not {}.
    const empty = coordinator.stateInfo({ key: "none", taskId: null });
    assert.deepEqual(Object.keys(empty.usage).sort(), ["lead", "total", "worker"]);
    assert.deepEqual(empty.usage.lead, { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- 12. isShellTool / verifierToolsFor: the classifier twins

test("baseline classifier twins: both isShellTool copies classify identically, and both verifierToolsFor filters keep their per-engine semantics", () => {
  // Pins the classification behaviour across the two current copies: today
  // swarm.mjs defines its OWN isShellTool (gateway/swarm.mjs:389) beside
  // coordinator.mjs's (gateway/coordinator.mjs:309) — two functions with the
  // same regex list. The merge is EXPECTED to collapse them to one shared
  // function (swarm re-exporting coordinator's); until then, this baseline
  // pins that the two copies agree on every classification, so the collapse
  // cannot change any observable answer. Bash true; Edit/Write/Read false.
  for (const name of ["Bash", "bash", "run_command", "mcp__x__bash", "powershell", "code_execution"]) {
    assert.equal(swarmIsShellTool(name), isShellTool(name), `both copies agree on ${name}`);
    assert.equal(isShellTool(name), true, `${name} is a shell tool`);
  }
  for (const name of ["Edit", "Write", "Read", "Grep", "BashTool", "", null]) {
    assert.equal(swarmIsShellTool(name), isShellTool(name), `both copies agree on ${name}`);
    assert.equal(isShellTool(name), false, `${String(name)} is not a shell tool`);
  }

  // Fusion's verifierToolsFor: shell-only face, minus gateway-internal names
  // (including the MCP-alias unwrapping), intersected with the ceiling.
  assert.deepEqual(
    verifierToolsFor(CLIENT_TOOLS, null).map((tool) => tool.name),
    ["Bash"],
  );
  assert.deepEqual(verifierToolsFor(CLIENT_TOOLS, ["Read", "Bash"]).map((tool) => tool.name), ["Bash"]);
  assert.deepEqual(
    verifierToolsFor(
      [{ name: "mcp__x__bash" }, { name: "mcp__plugin_fusion__fusion_delegate" }, { name: "run_command" }],
      null,
    ).map((tool) => tool.name),
    ["mcp__x__bash", "run_command"],
  );

  // Swarm's verifierToolsFor: same shell-only idea, but its internal-name
  // check is the EXACT-NAME swarm set (no MCP-alias unwrapping) — the
  // documented filter difference that must survive the move. No internal
  // name is shell-classified, so the difference is observable only via the
  // exact-output pins on each module's face.
  assert.deepEqual(
    swarmVerifierToolsFor(CLIENT_TOOLS, null).map((tool) => tool.name),
    ["Bash"],
  );
  assert.deepEqual(swarmVerifierToolsFor(CLIENT_TOOLS, ["Read", "Bash"]).map((tool) => tool.name), ["Bash"]);
  assert.deepEqual(
    swarmVerifierToolsFor(
      [{ name: "Bash" }, { name: "run_command" }, { name: "mcp__x__bash" }, { name: "swarm_post" }, { name: "Edit" }],
      null,
    ).map((tool) => tool.name),
    ["Bash", "run_command", "mcp__x__bash"],
    "swarm keeps every shell-classified name (its exact-name internal set never matches a shell tool)",
  );
});
