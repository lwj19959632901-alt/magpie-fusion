// gateway/coordinator.mjs + gateway/store.mjs tests: the event reduction, the
// two hard invariants (Lead has no write tools, Worker face = request tools ∩
// configured workerTools), verbatim requirement quotes, and the full
// delegate -> work order -> worker tool -> submit -> review chain against a
// scripted provider layer (no HTTP).
import test from "node:test";
import assert from "node:assert/strict";

import {
  FUSION_TOOLS,
  FUSION_TOOL_NAMES,
  assertRequirementQuotes,
  assembleBrief,
  buildWorkOrder,
  cachedElideOldToolResults,
  createCoordinator,
  isWriteTool,
  leadToolsFor,
  normalizeQuote,
  normalizeRequirements,
  renderLeadExploration,
  waitInfo,
  workerFace,
  workerToolsFor,
  WORKER_VISION_PARAGRAPH,
} from "../gateway/coordinator.mjs";
import { createGatewayStore, reduce, reduceAll } from "../gateway/store.mjs";
import { createWorkerLoop } from "../gateway/worker.mjs";
import { elideOldToolResults, imageStubText, sanitizeClientMessages, toolResultElisionPlaceholder } from "../gateway/session-bridge.mjs";
import { loadPrompts } from "../gateway/prompts.mjs";

// ---- fixtures -------------------------------------------------------------

const CLIENT_TOOLS = [
  { name: "Read", description: "read a file", input_schema: { type: "object", properties: { path: { type: "string" } } } },
  { name: "Grep", description: "search", input_schema: { type: "object", properties: {} } },
  { name: "Edit", description: "edit a file", input_schema: { type: "object", properties: {} } },
  { name: "Write", description: "write a file", input_schema: { type: "object", properties: {} } },
  { name: "Bash", description: "run a command", input_schema: { type: "object", properties: {} } },
  { name: "MultiEdit", description: "edit many", input_schema: { type: "object", properties: {} } },
  { name: "StrReplace", description: "replace", input_schema: { type: "object", properties: {} } },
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
    end() {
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
    calls.push({
      model: request.route.modelId,
      messages: request.messages,
      tools: request.tools,
      system: request.system,
      thinking: request.thinking,
      temperature: request.temperature,
      topP: request.topP,
    });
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
      usage: { input_tokens: 10, output_tokens: 5 },
      stopReason: next.stopReason ?? (content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn"),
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

function streamedToolUse(res, name) {
  const body = res.body;
  const blocks = [];
  let current = null;
  for (const line of body.split("\n")) {
    const m = /^data: (\{.*\})$/.exec(line);
    if (!m) continue;
    const data = JSON.parse(m[1]);
    if (data.type === "content_block_start" && data.content_block?.type === "tool_use") {
      current = { id: data.content_block.id, name: data.content_block.name, json: "" };
      blocks.push(current);
    } else if (data.type === "content_block_delta" && data.delta?.type === "input_json_delta" && current) {
      current.json += data.delta.partial_json;
    }
  }
  return name ? blocks.find((block) => block.name === name) : blocks;
}

function streamedText(res) {
  let text = "";
  for (const line of res.body.split("\n")) {
    const m = /^data: (\{.*\})$/.exec(line);
    if (!m) continue;
    const data = JSON.parse(m[1]);
    if (data.type === "content_block_delta" && data.delta?.type === "text_delta") text += data.delta.text;
  }
  return text;
}

// ---- reducer / store ------------------------------------------------------

test("store reducer: created -> delegate -> report -> accept -> completed", () => {
  const store = createGatewayStore({ file: ":memory:" });
  try {
    const taskId = "task-reducer";
    let state = store.createTask({ taskId, sessionKey: "s1", selection: null });
    assert.equal(state.phase, "READY");
    state = store.append(taskId, "intent/chosen", { intent: "DELEGATE" }).state;
    assert.equal(state.phase, "PLANNING");
    const order = buildWorkOrder({ taskId, revision: state.revision, mode: "implement", goal: "g", brief: "b", requirements: [] });
    state = store.append(taskId, "work-order/prepared", { order, reservedChild: "child" }).state;
    assert.equal(state.currentWorkOrder.id, order.id);
    state = store.append(taskId, "child/accepted", { operationId: order.operationId, child: "child", messageId: "m1" }).state;
    assert.equal(state.phase, "WORKER_RUNNING");
    const report = { schemaVersion: 1, workOrderId: order.id, revision: order.revision, status: "completed", summary: "ok", unresolved: [], snapshot: "s" };
    state = store.append(taskId, "report/submitted", { operationId: order.operationId, report }).state;
    assert.equal(state.phase, "REVIEWING");
    state = store.append(taskId, "review/completed", { decision: "accept", reason: "看了 src/x.mjs:12 的实现并核对了要求", verdicts: [] }).state;
    assert.equal(state.review.decision, "accept");
    state = store.append(taskId, "task/completed", { snapshot: "s", verification: "unverified" }).state;
    assert.equal(state.phase, "COMPLETED");
    assert.equal(state.verification, "unverified");
    // Terminal phase rejects further events.
    assert.throws(() => store.append(taskId, "task/paused", { reason: "x" }), /terminal phase/);
    // Seq continuity: replaying the events reproduces the state.
    const events = store.listEvents(taskId, 100).reverse();
    assert.equal(events.length, 7);
    const replayed = reduceAll(
      events.map((event, index) => ({
        schemaVersion: 1,
        id: event.id,
        taskId,
        seq: index + 1,
        revision: 1,
        type: event.type,
        createdAt: event.at,
        payload: event.payload,
      })),
    );
    assert.equal(replayed.phase, "COMPLETED");
  } finally {
    store.close();
  }
});

test("store reducer: delegated completion requires an accepting review", () => {
  const store = createGatewayStore({ file: ":memory:" });
  try {
    const taskId = "task-guard";
    store.createTask({ taskId });
    store.append(taskId, "intent/chosen", { intent: "DELEGATE" });
    const order = buildWorkOrder({ taskId, revision: 1, mode: "implement", goal: "g", brief: "b" });
    store.append(taskId, "work-order/prepared", { order, reservedChild: "c" });
    const report = { schemaVersion: 1, workOrderId: order.id, revision: 1, status: "completed", summary: "ok", unresolved: [] };
    store.append(taskId, "report/submitted", { operationId: order.operationId, report });
    assert.throws(() => store.append(taskId, "task/completed", { snapshot: "s", verification: "verified" }), /accepting review/);
  } finally {
    store.close();
  }
});

test("reducer rejects out-of-order sequences (pure reduce)", () => {
  const base = {
    schemaVersion: 1,
    id: "e1",
    taskId: "t",
    seq: 1,
    revision: 1,
    type: "task/created",
    createdAt: new Date().toISOString(),
    payload: { parent: "s", selection: null },
  };
  const state = reduce(undefined, base);
  assert.throws(
    () => reduce(state, { ...base, id: "e9", seq: 9, type: "task/paused", payload: {} }),
    /expected seq 2/,
  );
});

// ---- invariants -----------------------------------------------------------

test("invariant 1: the Lead tool face never contains write tools", () => {
  const face = leadToolsFor(CLIENT_TOOLS);
  const names = face.map((tool) => tool.name);
  assert.deepEqual(names, ["Read", "Grep"]);
  for (const forbidden of ["Edit", "Write", "Bash", "MultiEdit", "StrReplace"]) {
    assert.equal(names.includes(forbidden), false, `${forbidden} must not reach the Lead`);
    assert.equal(CLIENT_TOOLS.some((tool) => tool.name === forbidden && isWriteTool(tool.name)), true);
  }
  // Classifier coverage for names hosts commonly use.
  for (const name of ["edit", "write_file", "edit_file", "str_replace_editor", "apply_patch", "run_command", "local_shell", "mcp__x__bash", "pwsh", "TodoWrite"]) {
    assert.equal(isWriteTool(name), true, `${name} should classify as a write tool`);
  }
  for (const name of ["Read", "Grep", "Glob", "WebFetch", "WebSearch", "TodoRead", "fusion_delegate"]) {
    assert.equal(isWriteTool(name), false, `${name} should not classify as a write tool`);
  }
});

test("invariant 2: the Worker client face is request tools ∩ configured workerTools", () => {
  assert.deepEqual(
    workerToolsFor(CLIENT_TOOLS, null).map((tool) => tool.name),
    ["Read", "Grep", "Edit", "Write", "Bash", "MultiEdit", "StrReplace"],
  );
  assert.deepEqual(workerToolsFor(CLIENT_TOOLS, ["Read", "Grep"]).map((tool) => tool.name), ["Read", "Grep"]);
  assert.deepEqual(workerToolsFor(CLIENT_TOOLS, ["Bash"]).map((tool) => tool.name), ["Bash"]);
  // The Loop's tool face adds exactly the two gateway-internal tools.
  const face = workerFace(workerToolsFor(CLIENT_TOOLS, ["Read"])).map((tool) => tool.name);
  assert.deepEqual(face, ["Read", "fusion_submit_result", "fusion_read_state"]);
  // The five v1 Lead tools are exactly the task-book set.
  assert.deepEqual([...FUSION_TOOL_NAMES].sort(), [
    "fusion_delegate",
    "fusion_finish_direct",
    "fusion_read_state",
    "fusion_submit_result",
    "fusion_takeover",
  ]);
  assert.deepEqual(FUSION_TOOLS.map((tool) => tool.name).sort(), [...FUSION_TOOL_NAMES].sort());
});

// ---- requirements ---------------------------------------------------------

test("requirements: verbatim quotes pass, whitespace-insensitive, paraphrases fail", () => {
  const texts = ["请把 README 的标题改成   Hello World", "并且保留原有段落结构"];
  const ok = normalizeRequirements(["把 README 的标题改成 Hello World"], { required: true });
  assert.doesNotThrow(() => assertRequirementQuotes(ok, texts));
  assert.equal(normalizeQuote("  a \n b  "), "a b");
  const bad = normalizeRequirements(["把 README 标题换成 Hello World"], { required: true });
  assert.throws(() => assertRequirementQuotes(bad, texts), (err) => err.code === "requirements_mismatch");
  assert.throws(() => normalizeRequirements([], { required: true }), /requirements/);
  assert.throws(() => normalizeRequirements(["abc"], { required: true }), /4-600/);
  assert.deepEqual(normalizeRequirements(undefined, { required: false }), []);
});

test("work order freezes user requirements as user-provenance constraints", () => {
  const order = buildWorkOrder({
    taskId: "t",
    revision: 3,
    mode: "implement",
    goal: "goal",
    brief: "brief",
    constraints: ["keep api stable"],
    requirements: ["必须返回 hello"],
    allowedPaths: ["src/"],
    checks: [{ command: "node --test", parser: "tap" }],
  });
  const user = order.constraints.filter((item) => item.provenance === "user");
  assert.equal(user.length, 1);
  assert.equal(user[0].text, "必须返回 hello");
  assert.equal(order.acceptance[0].id, "check-1");
  assert.equal(order.acceptance[0].verificationKind, "test");
  const brief = assembleBrief({ order, brief: "做这个", texts: ["用户原话"], requirements: ["必须返回 hello"], checks: order.checks });
  assert.match(brief, /Original user request \(verbatim/);
  assert.match(brief, /Hard requirements/);
  assert.match(brief, /Current stage brief/);
  assert.match(brief, /Frozen work order/);
  assert.match(brief, /node --test/);
});

test("renderLeadExploration renders the Lead's read-only exploration, skips user texts and fusion traffic, keeps the newest", () => {
  const messages = [
    { role: "user", content: [{ type: "text", text: "用户的原话不进探索轨迹" }] },
    {
      role: "assistant",
      content: [
        { type: "text", text: "我先看看 index.mjs 的现状。" },
        { type: "tool_use", id: "toolu_lead_read_1", name: "Read", input: { path: "index.mjs" } },
      ],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_lead_read_1", content: "export const hello = 1" }] },
    {
      role: "assistant",
      content: [
        { type: "text", text: "看过了，交给 Worker 改。" },
        { type: "tool_use", id: "toolu_lead_delegate_1", name: "fusion_delegate", input: { goal: "g", brief: "b" } },
      ],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_lead_delegate_1", content: "{\"status\":\"blocked\"}" }] },
  ];
  const trace = renderLeadExploration(messages);
  assert.match(trace, /我先看看 index\.mjs 的现状。/);
  assert.match(trace, /Lead tool Read/);
  assert.match(trace, /index\.mjs/);
  assert.match(trace, /export const hello = 1/);
  assert.match(trace, /看过了，交给 Worker 改。/);
  assert.equal(trace.includes("用户的原话不进探索轨迹"), false, "user texts belong to the original section");
  assert.equal(trace.includes("fusion_delegate"), false, "gateway-internal tool calls are not exploration");
  assert.equal(trace.includes("blocked"), false, "internal tool results never render");
  assert.equal(renderLeadExploration([{ role: "user", content: [{ type: "text", text: "hi" }] }]), "");
  assert.equal(renderLeadExploration([]), "");
  // Budget: the newest exploration survives, the oldest is dropped with a marker.
  const many = [];
  for (let index = 0; index < 40; index += 1) {
    many.push({
      role: "assistant",
      content: [{ type: "tool_use", id: `t${index}`, name: "Read", input: { path: `f${index}.mjs` } }],
    });
    many.push({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: `t${index}`, content: `result-${index} ` + "x".repeat(500) }],
    });
  }
  const capped = renderLeadExploration(many, { budgetBytes: 2000 });
  assert.match(capped, /已省略/);
  assert.match(capped, /result-39 /);
  assert.equal(capped.includes("result-0 "), false, "the oldest exploration is cut first");
});

test("assembleBrief places the exploration trace between the original request and hard requirements; empty keeps the brief byte-identical", () => {
  const order = buildWorkOrder({
    taskId: "t",
    revision: 1,
    mode: "implement",
    goal: "goal",
    brief: "brief",
    requirements: ["必须返回 hello"],
    checks: [],
  });
  const withTrace = assembleBrief({
    order,
    brief: "做这个",
    texts: ["用户原话"],
    requirements: ["必须返回 hello"],
    checks: [],
    exploration: "Lead: 已读 index.mjs\n→ Read: export const hello = 1",
  });
  const iOriginal = withTrace.indexOf("Original user request");
  const iTrace = withTrace.indexOf("Lead exploration trail");
  const iHard = withTrace.indexOf("Hard requirements");
  assert.ok(iOriginal >= 0 && iTrace > iOriginal && iHard > iTrace, "original -> exploration -> hard requirements");
  assert.match(withTrace, /已读 index\.mjs/);
  const plain = assembleBrief({ order, brief: "做这个", texts: ["用户原话"], requirements: ["必须返回 hello"], checks: [] });
  const plainExplicit = assembleBrief({
    order,
    brief: "做这个",
    texts: ["用户原话"],
    requirements: ["必须返回 hello"],
    checks: [],
    exploration: "",
  });
  assert.equal(plain.includes("Lead exploration trail"), false, "no exploration means no section");
  assert.equal(plainExplicit, plain, "an empty trace leaves the brief byte-identical");
});

// ---- full chain against a scripted provider --------------------------------

test("chain: delegate -> worker tool -> submit_result -> verifier checks -> review -> completed", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const prompts = loadPrompts();
  const llm = scriptedLlm([
    {
      model: "lead-model",
      content: [
        { type: "text", text: "我先把实现交给 Worker。" },
        toolUse(
          "fusion_delegate",
          {
            goal: "让 index.mjs 返回 hello",
            brief: "改 index.mjs",
            requirements: ["让 index.mjs 返回 hello"],
            allowedPaths: ["index.mjs"],
            checks: [{ command: "node --test test/index.test.mjs", parser: "tap" }],
          },
          "toolu_lead_delegate_1",
        ),
      ],
    },
    { model: "worker-model", content: [toolUse("Read", { path: "index.mjs" }, "toolu_worker_read_1")] },
    {
      model: "worker-model",
      content: [
        toolUse("fusion_submit_result", { summary: "index.mjs 现在导出 hello", status: "completed", unresolved: [] }, "toolu_worker_submit_1"),
      ],
    },
    {
      model: "worker-model",
      content: [toolUse("Bash", { command: "node --test test/index.test.mjs" }, "toolu_verifier_bash_1")],
    },
    {
      model: "worker-model",
      content: [
        toolUse(
          "fusion_submit_verification",
          { summary: "冻结验收命令通过", checks: [{ id: "check-1", status: "passed", exitCode: 0, summary: "1 passing" }] },
          "toolu_verifier_submit_1",
        ),
      ],
    },
    {
      model: "lead-model",
      content: [
        toolUse(
          "fusion_finish_direct",
          {
            summary: "完成",
            reason: "核对了 index.mjs 的导出与 index.test.mjs 的断言，需求已被测试覆盖。",
            requirements: [{ index: 1, met: true, evidence: "index.mjs:1 导出 hello，test/index.test.mjs 断言相等" }],
          },
          "toolu_lead_finish_1",
        ),
      ],
    },
    { model: "lead-model", content: [{ type: "text", text: "已完成：index.mjs 返回 hello。" }] },
  ]);
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    prompts,
    callLlm: llm,
    config: { maxLeadSteps: 6, workerTools: ["Read", "Bash"] },
  });
  try {
    const parsed1 = {
      model: "auto",
      stream: true,
      system: "你是 Anthropic 的主模型",
      messages: [{ role: "user", content: [{ type: "text", text: "让 index.mjs 返回 hello" }] }],
      tools: CLIENT_TOOLS,
    };
    const res1 = fakeRes();
    const turn1 = await coordinator.handleTurn({ parsed: parsed1, res: res1 });
    assert.equal(turn1.status, 200);
    const injected = streamedToolUse(res1, "Read");
    assert.ok(injected, "the worker's Read call must be injected as tool_use");
    assert.match(injected.id, /^toolu_fusionw_/);
    // Lead request carried the fusion tools and no write tools.
    const leadCall = llm.calls[0];
    const leadNames = leadCall.tools.map((tool) => tool.name);
    assert.equal(leadNames.includes("Edit"), false);
    assert.equal(leadNames.includes("Bash"), false);
    assert.equal(leadNames.includes("fusion_delegate"), true);
    // Worker request carried Read/Bash + the two internal tools.
    const workerCall = llm.calls[1];
    assert.deepEqual(workerCall.tools.map((tool) => tool.name), ["Read", "Bash", "fusion_submit_result", "fusion_read_state"]);

    const parsed2 = {
      model: "auto",
      stream: true,
      system: parsed1.system,
      messages: [
        ...parsed1.messages,
        { role: "assistant", content: [toolUse("Read", { path: "index.mjs" }, injected.id)] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: injected.id, content: "export const hello = 1" }] },
      ],
      tools: CLIENT_TOOLS,
    };
    const res2 = fakeRes();
    const turn2 = await coordinator.handleTurn({ parsed: parsed2, res: res2 });
    assert.equal(turn2.status, 200);
    // The completed report auto-starts the fresh verifier; its shell call is
    // emitted to the client with the verifier bridge-id prefix.
    const verifierTool = streamedToolUse(res2, "Bash");
    assert.ok(verifierTool, "the verifier's shell call must be injected as tool_use");
    assert.match(verifierTool.id, /^toolu_fusionv_/);
    assert.deepEqual(JSON.parse(verifierTool.json), { command: "node --test test/index.test.mjs" });
    // Fresh context: verifier sees prompts.verifier, shell-only face, no transcript.
    const verifierCall = llm.calls[3];
    assert.equal(verifierCall.model, "worker-model");
    assert.equal(verifierCall.system, prompts.verifier);
    assert.deepEqual(verifierCall.tools.map((tool) => tool.name), ["Bash", "fusion_submit_verification", "fusion_read_state"]);
    assert.equal(verifierCall.messages[0].role, "user");
    assert.equal(typeof verifierCall.messages[0].content, "string");
    assert.match(verifierCall.messages[0].content, /冻结 checks/);
    assert.match(verifierCall.messages[0].content, /node --test test\/index\.test\.mjs/);
    assert.equal(
      verifierCall.messages.some(
        (message) => Array.isArray(message.content) && message.content.some((block) => block.type === "tool_result"),
      ),
      false,
      "the verifier starts from its own fresh brief, not the Worker/Lead transcript",
    );

    const parsed3 = {
      ...parsed2,
      messages: [
        ...parsed2.messages,
        { role: "assistant", content: [toolUse("Bash", { command: "node --test test/index.test.mjs" }, verifierTool.id)] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: verifierTool.id, content: "1 passing" }] },
      ],
    };
    const res3 = fakeRes();
    const turn3 = await coordinator.handleTurn({ parsed: parsed3, res: res3 });
    assert.equal(turn3.status, 200);
    assert.match(streamedText(res3), /已完成/);
    const state = store.listTasks(1)[0];
    assert.equal(state.phase, "COMPLETED");
    assert.equal(state.state.verification, "verified");
    assert.equal(state.state.review.decision, "accept");
    assert.equal(state.state.verificationReport.outcome, "verified");
    assert.equal(state.state.reworkRounds, 0);
    assert.ok(store.listWorkerCalls(state.taskId, 10).length >= 2, "worker calls recorded");
    assert.ok(
      store.listWorkerCalls(state.taskId, 10).some((call) => call.role === "verifier"),
      "verifier calls recorded with role verifier",
    );
    const events = store.listEvents(state.taskId, 50).map((event) => event.type);
    for (const type of [
      "task/created",
      "work-order/prepared",
      "child/accepted",
      "report/submitted",
      "verification/completed",
      "review/completed",
      "task/completed",
    ]) {
      assert.ok(events.includes(type), `missing event ${type}`);
    }
    // The delegate tool_result handed to the Lead carried verification + report.
    const finishCall = llm.calls[5];
    const delegateResult = finishCall.messages
      .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
      .find((block) => block.type === "tool_result" && block.tool_use_id === "toolu_lead_delegate_1");
    assert.ok(delegateResult, "delegate tool_result must reach the Lead");
    const delegateContent = JSON.parse(delegateResult.content);
    assert.equal(delegateContent.verification, "verified");
    assert.equal(delegateContent.verificationReport.outcome, "verified");
    assert.equal(delegateContent.verificationReport.checks[0].id, "check-1");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("delegation brief carries the Lead's exploration trace: a client Read done before delegating reaches the Worker", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const prompts = loadPrompts();
  const llm = scriptedLlm([
    {
      model: "lead-model",
      content: [
        { type: "text", text: "我先读一下 index.mjs 的现状。" },
        toolUse("Read", { path: "index.mjs" }, "toolu_lead_read_1"),
      ],
    },
    {
      model: "lead-model",
      content: [
        { type: "text", text: "看过了，交给 Worker 改。" },
        toolUse(
          "fusion_delegate",
          {
            goal: "让 index.mjs 返回 hello",
            brief: "改 index.mjs",
            requirements: ["让 index.mjs 返回 hello"],
            allowedPaths: ["index.mjs"],
            checks: [],
          },
          "toolu_lead_delegate_1",
        ),
      ],
    },
    { model: "worker-model", content: [toolUse("fusion_submit_result", { summary: "完成", status: "completed", unresolved: [] }, "s1")] },
    {
      model: "lead-model",
      content: [
        toolUse(
          "fusion_finish_direct",
          { summary: "完成", reason: "已核对 index.mjs 导出", requirements: [{ index: 1, met: true, evidence: "index.mjs 返回 hello" }] },
          "f1",
        ),
      ],
    },
    { model: "lead-model", content: [{ type: "text", text: "已完成。" }] },
  ]);
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    prompts,
    callLlm: llm,
    config: { maxLeadSteps: 6, workerTools: ["Read", "Bash"] },
  });
  try {
    const parsed1 = {
      model: "auto",
      stream: true,
      messages: [{ role: "user", content: [{ type: "text", text: "让 index.mjs 返回 hello" }] }],
      tools: CLIENT_TOOLS,
    };
    const res1 = fakeRes();
    const turn1 = await coordinator.handleTurn({ parsed: parsed1, res: res1 });
    assert.equal(turn1.status, 200);
    const injected = streamedToolUse(res1, "Read");
    assert.ok(injected, "the Lead's Read call must be injected as tool_use");
    const parsed2 = {
      ...parsed1,
      messages: [
        ...parsed1.messages,
        { role: "assistant", content: [toolUse("Read", { path: "index.mjs" }, injected.id)] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: injected.id, content: "export const hello = 0" }] },
      ],
    };
    const res2 = fakeRes();
    const turn2 = await coordinator.handleTurn({ parsed: parsed2, res: res2 });
    assert.equal(turn2.status, 200);
    const workerCall = llm.calls.find((call) => call.model === "worker-model");
    assert.ok(workerCall, "the Worker ran");
    const opening = Array.isArray(workerCall.messages[0].content)
      ? workerCall.messages[0].content[0]?.text ?? ""
      : workerCall.messages[0].content ?? "";
    assert.match(opening, /Lead exploration trail/);
    assert.match(opening, /我先读一下 index\.mjs 的现状。/);
    assert.match(opening, /Lead tool Read/);
    assert.match(opening, /export const hello = 0/);
    assert.match(opening, /看过了，交给 Worker 改。/);
    assert.match(opening, /Original user request/);
    assert.match(opening, /Frozen work order/);
    const iOriginal = opening.indexOf("Original user request");
    const iTrace = opening.indexOf("Lead exploration trail");
    const iHard = opening.indexOf("Hard requirements");
    assert.ok(iOriginal >= 0 && iTrace > iOriginal && iHard > iTrace, "original -> exploration -> hard requirements");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("rework rebuilds the Worker with the exploration trace too (the rebuilt context loses nothing the Lead saw)", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const llm = scriptedLlm([
    {
      model: "lead-model",
      content: [
        { type: "text", text: "先读 index.mjs。" },
        toolUse("Read", { path: "index.mjs" }, "toolu_lead_read_1"),
      ],
    },
    {
      model: "lead-model",
      content: [
        { type: "text", text: "交给 Worker。" },
        toolUse(
          "fusion_delegate",
          { goal: "让 index.mjs 返回 hello", brief: "改 index.mjs", requirements: ["让 index.mjs 返回 hello"], allowedPaths: ["index.mjs"] },
          "d1",
        ),
      ],
    },
    { model: "worker-model", content: [toolUse("fusion_submit_result", { summary: "第一次", status: "completed", unresolved: [] }, "s1")] },
    { model: "lead-model", content: [toolUse("fusion_delegate", { reworkFeedback: "把返回值改成 world" }, "d2")] },
    { model: "worker-model", content: [toolUse("fusion_submit_result", { summary: "第二次", status: "completed", unresolved: [] }, "s2")] },
    {
      model: "lead-model",
      content: [
        toolUse(
          "fusion_finish_direct",
          { summary: "完成", reason: "已核对", requirements: [{ index: 1, met: true, evidence: "index.mjs 返回 world" }] },
          "f1",
        ),
      ],
    },
    { model: "lead-model", content: [{ type: "text", text: "已完成。" }] },
  ]);
  const coordinator = createCoordinator({ store, leadRoute: LEAD_ROUTE, workerRoute: WORKER_ROUTE, callLlm: llm, prompts: loadPrompts() });
  try {
    const parsed1 = {
      model: "auto",
      stream: true,
      messages: [{ role: "user", content: [{ type: "text", text: "让 index.mjs 返回 hello" }] }],
      tools: CLIENT_TOOLS,
    };
    const res1 = fakeRes();
    await coordinator.handleTurn({ parsed: parsed1, res: res1 });
    const injected = streamedToolUse(res1, "Read");
    assert.ok(injected, "the Lead's Read call must be injected");
    const parsed2 = {
      ...parsed1,
      messages: [
        ...parsed1.messages,
        { role: "assistant", content: [toolUse("Read", { path: "index.mjs" }, injected.id)] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: injected.id, content: "export const hello = 0" }] },
      ],
    };
    const res2 = fakeRes();
    await coordinator.handleTurn({ parsed: parsed2, res: res2 });
    const workerOpens = llm.calls
      .filter((call) => call.model === "worker-model")
      .map((call) => (Array.isArray(call.messages[0]?.content) ? call.messages[0].content[0]?.text ?? "" : call.messages[0]?.content ?? ""));
    assert.ok(workerOpens.length >= 2, "first run + rebuilt rework Worker");
    const reworkOpen = workerOpens[1];
    assert.match(reworkOpen, /把返回值改成 world/, "reworkFeedback is the stage brief");
    assert.match(reworkOpen, /Lead exploration trail/, "the rebuilt Worker gets the Lead's exploration again");
    assert.match(reworkOpen, /export const hello = 0/);
    assert.match(reworkOpen, /Frozen work order/);
  } finally {
    coordinator.close();
    store.close();
  }
});

test("coordinator: parsed.thinking/temperature/top_p reach BOTH lead and worker callLlm (slider passthrough)", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const prompts = loadPrompts();
  const llm = scriptedLlm([
    {
      model: "lead-model",
      content: [
        toolUse(
          "fusion_delegate",
          {
            goal: "让 index.mjs 返回 hello",
            brief: "改 index.mjs",
            requirements: ["让 index.mjs 返回 hello"],
          },
          "toolu_lead_delegate_1",
        ),
      ],
    },
    {
      model: "worker-model",
      content: [
        toolUse("fusion_submit_result", { summary: "index.mjs 现在导出 hello", status: "completed", unresolved: [] }, "toolu_worker_submit_1"),
      ],
    },
    {
      model: "lead-model",
      content: [
        toolUse(
          "fusion_finish_direct",
          {
            summary: "完成",
            reason: "核对了导出与断言。",
            requirements: [{ index: 1, met: true, evidence: "index.mjs:1 导出 hello" }],
          },
          "toolu_lead_finish_1",
        ),
      ],
    },
    { model: "lead-model", content: [{ type: "text", text: "已完成。" }] },
  ]);
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    prompts,
    callLlm: llm,
    config: { maxLeadSteps: 6 },
  });
  try {
    const thinking = { type: "enabled" };
    const parsed = {
      model: "auto",
      stream: true,
      system: "sys",
      messages: [{ role: "user", content: [{ type: "text", text: "让 index.mjs 返回 hello" }] }],
      tools: CLIENT_TOOLS,
      thinking,
      temperature: 0.4,
      top_p: 0.8,
    };
    const res = fakeRes();
    const turn = await coordinator.handleTurn({ parsed, res });
    assert.equal(turn.status, 200);
    assert.ok(llm.calls.length >= 2, "expected at least lead + worker calls");
    const leadCall = llm.calls[0];
    const workerCall = llm.calls[1];
    assert.equal(leadCall.thinking, thinking, "lead must see the client's thinking object");
    assert.equal(leadCall.temperature, 0.4);
    assert.equal(leadCall.topP, 0.8);
    assert.equal(workerCall.thinking, thinking, "worker must see the same thinking object (P1-2)");
    assert.equal(workerCall.temperature, 0.4);
    assert.equal(workerCall.topP, 0.8);
  } finally {
    coordinator.close();
    store.close();
  }
});

test("requirements mismatch is returned to the Lead as a tool_result error, not a crash", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const llm = scriptedLlm([
    {
      model: "lead-model",
      content: [toolUse("fusion_delegate", { goal: "g", brief: "b", requirements: ["用户没说过的要求"] }, "toolu_bad_req")],
    },
    { model: "lead-model", content: [{ type: "text", text: "我需要用户确认要求。" }] },
  ]);
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
  });
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({
      parsed: {
        model: "auto",
        stream: true,
        messages: [{ role: "user", content: [{ type: "text", text: "请把标题改成 Hello World" }] }],
        tools: CLIENT_TOOLS,
      },
      res,
    });
    assert.equal(turn.status, 200);
    assert.match(streamedText(res), /确认要求/);
    const state = store.listTasks(1)[0];
    assert.equal(state.state.currentWorkOrder, undefined);
    assert.equal(llm.calls.length, 2);
    const toolResult = llm.calls[1].messages.at(-1);
    assert.equal(toolResult.role, "user");
    assert.equal(toolResult.content[0].is_error, true);
    assert.match(toolResult.content[0].content, /逐字引用/);
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- lead external tool validation (E17 v7 §l) ------------------------------

test("lead external calls: a call inside the lead face is emitted to the client", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const llm = scriptedLlm([
    { model: "lead-model", content: [toolUse("Read", { file_path: "index.mjs" }, "toolu_lead_read_ok")] },
  ]);
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
  });
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({
      parsed: {
        model: "auto",
        stream: true,
        messages: [{ role: "user", content: [{ type: "text", text: "读一下 index.mjs" }] }],
        tools: CLIENT_TOOLS,
      },
      res,
    });
    assert.equal(turn.status, 200);
    const emitted = streamedToolUse(res, "Read");
    assert.ok(emitted, "an in-face Read call must be emitted to the client");
    assert.equal(emitted.id, "toolu_lead_read_ok");
    assert.equal(llm.calls.length, 1, "the turn returns after emitting; no extra LLM step");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("lead external calls: an off-face MCP-aliased call is answered in-process and the lead retries", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const alias = "mcp__plugin_other-host_fusion__fusion_delegate";
  const llm = scriptedLlm([
    { model: "lead-model", content: [toolUse(alias, { goal: "g", brief: "b" }, "toolu_alias_1")] },
    { model: "lead-model", content: [{ type: "text", text: "我直接用 Read 看代码。" }] },
  ]);
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
  });
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({
      parsed: {
        model: "auto",
        stream: true,
        messages: [{ role: "user", content: [{ type: "text", text: "读一下 index.mjs" }] }],
        tools: CLIENT_TOOLS,
      },
      res,
    });
    assert.equal(turn.status, 200);
    // Nothing crosses the gateway: the alias must not reach the client, which
    // would execute some other MCP server's tool.
    assert.deepEqual(streamedToolUse(res), []);
    assert.equal(res.body.includes("toolu_alias_1"), false);
    assert.match(streamedText(res), /Read 看代码/);
    assert.equal(llm.calls.length, 2, "the loop continues in-process for the retry");
    const blocks = llm.calls[1].messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []));
    const errorResult = blocks.find((block) => block.type === "tool_result" && block.tool_use_id === "toolu_alias_1");
    assert.equal(errorResult?.is_error, true);
    assert.match(errorResult.content, /不在本会话的工具面内/);
    assert.match(errorResult.content, /可用：/);
    assert.match(errorResult.content, /fusion_delegate/);
  } finally {
    coordinator.close();
    store.close();
  }
});

test("lead external calls: a mixed batch emits the in-face call and answers the off-face one in-process", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const alias = "mcp__plugin_other-host_fusion__fusion_delegate";
  const llm = scriptedLlm([
    {
      model: "lead-model",
      content: [
        toolUse("Read", { file_path: "index.mjs" }, "toolu_known_1"),
        toolUse(alias, { goal: "g", brief: "b" }, "toolu_unknown_1"),
      ],
    },
    { model: "lead-model", content: [{ type: "text", text: "读到了 x。" }] },
  ]);
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
  });
  try {
    const parsed1 = {
      model: "auto",
      stream: true,
      messages: [{ role: "user", content: [{ type: "text", text: "读一下 index.mjs" }] }],
      tools: CLIENT_TOOLS,
    };
    const res1 = fakeRes();
    const turn1 = await coordinator.handleTurn({ parsed: parsed1, res: res1 });
    assert.equal(turn1.status, 200);
    const emitted = streamedToolUse(res1, "Read");
    assert.ok(emitted, "the known call is emitted");
    assert.equal(emitted.id, "toolu_known_1");
    assert.equal(res1.body.includes("toolu_unknown_1"), false, "the off-face call is never emitted");

    // The client answers the emitted Read; the off-face error rides on the same
    // user turn (one result per tool_use, Anthropic contract).
    const parsed2 = {
      model: "auto",
      stream: true,
      messages: [
        ...parsed1.messages,
        { role: "assistant", content: [toolUse("Read", { file_path: "index.mjs" }, "toolu_known_1")] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_known_1", content: "export const x = 1" }] },
      ],
      tools: CLIENT_TOOLS,
    };
    const res2 = fakeRes();
    const turn2 = await coordinator.handleTurn({ parsed: parsed2, res: res2 });
    assert.equal(turn2.status, 200);
    assert.match(streamedText(res2), /读到了/);
    const userTurn = llm.calls[1].messages.at(-1);
    assert.equal(userTurn.role, "user");
    assert.deepEqual(
      userTurn.content.map((block) => block.tool_use_id).sort(),
      ["toolu_known_1", "toolu_unknown_1"],
    );
    const offFace = userTurn.content.find((block) => block.tool_use_id === "toolu_unknown_1");
    assert.equal(offFace.is_error, true);
    assert.match(offFace.content, /不在本会话的工具面内/);
  } finally {
    coordinator.close();
    store.close();
  }
});

test("rework: same Worker continues and the round counter advances", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const llm = scriptedLlm([
    { model: "lead-model", content: [toolUse("fusion_delegate", { goal: "g", brief: "b", requirements: ["修好 rpc 重连"] }, "d1")] },
    { model: "worker-model", content: [toolUse("fusion_submit_result", { summary: "第一次", status: "completed", unresolved: [] }, "s1")] },
    { model: "lead-model", content: [toolUse("fusion_delegate", { goal: "g", brief: "b", reworkFeedback: "重连两次仍失败，补上退避并覆盖测试" }, "d2")] },
    { model: "worker-model", content: [toolUse("Read", { path: "rpc.mjs" }, "r1")] },
  ]);
  const coordinator = createCoordinator({ store, leadRoute: LEAD_ROUTE, workerRoute: WORKER_ROUTE, callLlm: llm, prompts: loadPrompts() });
  try {
    const parsed = {
      model: "auto",
      stream: true,
      messages: [{ role: "user", content: [{ type: "text", text: "修好 rpc 重连" }] }],
      tools: CLIENT_TOOLS,
    };
    const res = fakeRes();
    await coordinator.handleTurn({ parsed, res });
    const injected = streamedToolUse(res, "Read");
    assert.ok(injected, "the reworked Worker's Read call is injected");
    assert.match(injected.id, /^toolu_fusionw_/);
    const state = store.listTasks(1)[0];
    assert.equal(state.state.reworkRounds, 1);
    assert.equal(state.phase, "WORKER_RUNNING");
    assert.ok(store.listEvents(state.taskId, 50).some((event) => event.type === "work-order/reworked"));
  } finally {
    coordinator.close();
    store.close();
  }
});

test("rework rebuilds the Worker with the frozen work order, not just the feedback", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const llm = scriptedLlm([
    {
      model: "lead-model",
      content: [
        toolUse(
          "fusion_delegate",
          {
            goal: "修好 rpc 重连",
            brief: "只改 src/rpc.mjs",
            requirements: ["修好 rpc 重连"],
            constraints: ["不引入新依赖"],
            allowedPaths: ["src/rpc.mjs"],
          },
          "d1",
        ),
      ],
    },
    { model: "worker-model", content: [toolUse("fusion_submit_result", { summary: "第一次", status: "completed", unresolved: [] }, "s1")] },
    { model: "lead-model", content: [toolUse("fusion_delegate", { reworkFeedback: "重连两次仍失败，补上退避并覆盖测试" }, "d2")] },
    { model: "worker-model", content: [toolUse("Read", { path: "rpc.mjs" }, "r1")] },
  ]);
  const coordinator = createCoordinator({ store, leadRoute: LEAD_ROUTE, workerRoute: WORKER_ROUTE, callLlm: llm, prompts: loadPrompts() });
  try {
    const parsed = {
      model: "auto",
      stream: true,
      messages: [{ role: "user", content: [{ type: "text", text: "修好 rpc 重连" }] }],
      tools: CLIENT_TOOLS,
    };
    const res = fakeRes();
    // One turn carries the whole chain: the submitted report (no frozen
    // checks -> no verifier lane) returns the review-ready result, and the
    // Lead's rework delegate rebuilds the Worker in the same driveLead loop
    // (the rebuilt Worker's Read call suspends the turn).
    await coordinator.handleTurn({ parsed, res });
    // The first worker call is the pre-rework run; the rebuilt Worker's
    // opening message is the second.
    const workerOpens = llm.calls
      .filter((call) => call.model === "worker-model")
      .map((call) => (Array.isArray(call.messages[0]?.content) ? call.messages[0].content[0]?.text ?? "" : call.messages[0]?.content ?? ""));
    assert.equal(workerOpens.length, 2);
    const reworkOpen = workerOpens[1];
    // The feedback itself must be there...
    assert.match(reworkOpen, /重连两次仍失败/);
    // ...AND the frozen work order + verbatim user requirement ride along.
    assert.match(reworkOpen, /Frozen work order/);
    assert.match(reworkOpen, /修好 rpc 重连/);
    assert.match(reworkOpen, /不引入新依赖/);
    assert.match(reworkOpen, /src\/rpc\.mjs/);
  } finally {
    coordinator.close();
    store.close();
  }
});

test("review: requirement verdicts are mandatory for accept", () => {
  const store = createGatewayStore({ file: ":memory:" });
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    callLlm: async () => {
      throw new Error("no LLM expected");
    },
    prompts: loadPrompts(),
  });
  try {
    const taskId = "task-review";
    store.createTask({ taskId, sessionKey: "k" });
    store.append(taskId, "intent/chosen", { intent: "DELEGATE" });
    const order = buildWorkOrder({ taskId, revision: 1, mode: "implement", goal: "g", brief: "b", requirements: ["必须返回 hello"] });
    store.append(taskId, "work-order/prepared", { order, reservedChild: "c" });
    store.append(taskId, "child/accepted", { operationId: order.operationId, child: "c", messageId: "m" });
    store.append(taskId, "report/submitted", {
      operationId: order.operationId,
      report: { schemaVersion: 1, workOrderId: order.id, revision: 1, status: "completed", summary: "ok", unresolved: [] },
    });
    // Bind the in-memory session to this task so review() sees it.
    const session = coordinator.sessions.get("k") ?? { key: "k", taskId, leadMessages: [] };
    session.taskId = taskId;
    coordinator.sessions.set("k", session);
    assert.throws(
      () => coordinator.review("k", "accept", "我核对了 index.mjs 的实现和 test/index.test.mjs 的断言，需求已覆盖。", []),
      /没(有)?结论|需要为/,
    );
    assert.throws(
      () => coordinator.review("k", "accept", "短", [{ index: 1, met: true, evidence: "很长很长的证据文本内容" }]),
      /说明你查了什么/,
    );
    const accepted = coordinator.review("k", "accept", "我核对了 index.mjs 的实现和 test/index.test.mjs 的断言，需求已覆盖。", [
      { index: 1, met: true, evidence: "index.mjs:1 返回 hello，测试断言通过" },
    ]);
    assert.equal(accepted.review.decision, "accept");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("worker loop: unknown tool is answered with an error result and retried internally", async () => {
  const responses = [
    [toolUse("BashX", { command: "rm -rf /" }, "w1")],
    [toolUse("fusion_submit_result", { summary: "改好了", status: "completed", unresolved: [] }, "w2")],
  ];
  const seen = [];
  const loop = createWorkerLoop({
    route: WORKER_ROUTE,
    system: "worker prompt",
    tools: [{ name: "Read", input_schema: { type: "object" } }, FUSION_TOOLS.find((tool) => tool.name === "fusion_submit_result")],
    callLlm: async (request) => {
      seen.push(request);
      const content = responses.shift();
      return { content, text: "", toolUses: content.filter((block) => block.type === "tool_use"), usage: null, durationMs: 0 };
    },
  });
  loop.start("brief");
  const outcome = await loop.step();
  assert.equal(outcome.kind, "report");
  assert.equal(outcome.report.summary, "改好了");
  assert.equal(seen.length, 2);
  const secondMessages = seen[1].messages;
  const injected = secondMessages.flatMap((message) => (Array.isArray(message.content) ? message.content : []));
  const errorResult = injected.find((block) => block.type === "tool_result" && block.tool_use_id === "w1");
  assert.equal(errorResult.is_error, true);
  assert.match(errorResult.content, /不在本会话的工具面内/);
});

test("worker loop: forwards thinking/temperature/topP to callLlm (slider passthrough, P1-2)", async () => {
  const seen = [];
  const thinking = { type: "enabled" };
  const loop = createWorkerLoop({
    route: WORKER_ROUTE,
    tools: [{ name: "Read", input_schema: { type: "object" } }],
    temperature: 0.4,
    topP: 0.8,
    thinking,
    callLlm: async (request) => {
      seen.push(request);
      const content = [{ type: "text", text: "ok" }];
      return { content, text: "ok", toolUses: [], usage: null, durationMs: 0 };
    },
  });
  loop.start("brief");
  const outcome = await loop.step();
  assert.equal(outcome.kind, "incomplete");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].temperature, 0.4);
  assert.equal(seen[0].topP, 0.8);
  assert.equal(seen[0].thinking, thinking);
});

test("worker loop: thinking disabled reaches callLlm untouched (client slider off-rung)", async () => {
  const seen = [];
  const loop = createWorkerLoop({
    route: WORKER_ROUTE,
    tools: [],
    thinking: { type: "disabled" },
    callLlm: async (request) => {
      seen.push(request);
      const content = [{ type: "text", text: "ok" }];
      return { content, text: "ok", toolUses: [], usage: null, durationMs: 0 };
    },
  });
  loop.start("brief");
  await loop.step();
  assert.deepEqual(seen[0].thinking, { type: "disabled" });
});

test("worker loop: fusion_read_state is answered in-process, then the real tool is returned", async () => {
  const responses = [
    [toolUse("fusion_read_state", {}, "r1")],
    [toolUse("Read", { path: "a" }, "r2")],
  ];
  let stateReads = 0;
  const loop = createWorkerLoop({
    route: WORKER_ROUTE,
    tools: [{ name: "Read", input_schema: { type: "object" } }],
    callLlm: async () => {
      const content = responses.shift();
      return { content, text: "", toolUses: content.filter((block) => block.type === "tool_use"), usage: null, durationMs: 0 };
    },
    readState: () => {
      stateReads += 1;
      return { phase: "WORKER_RUNNING" };
    },
  });
  loop.start("brief");
  const outcome = await loop.step();
  assert.equal(outcome.kind, "tools");
  assert.deepEqual(outcome.calls.map((call) => call.name), ["Read"]);
  assert.equal(stateReads, 1);
});

test("worker loop: a text-only answer is WORKFLOW_INCOMPLETE, and the step budget is enforced", async () => {
  let calls = 0;
  const loop = createWorkerLoop({
    route: WORKER_ROUTE,
    tools: [],
    maxSteps: 2,
    callLlm: async () => {
      calls += 1;
      return { content: [{ type: "text", text: "我写完了" }], text: "我写完了", toolUses: [], usage: null, durationMs: 0 };
    },
  });
  loop.start("brief");
  const first = await loop.step();
  assert.equal(first.kind, "incomplete");
  const second = await loop.step();
  assert.equal(second.kind, "incomplete");
  const third = await loop.step();
  assert.equal(third.kind, "limit");
  assert.equal(calls, 2);
});

test("worker loop: start(brief, blocks) opens with [text, ...blocks]; no blocks keeps the string shape; start() resets", async () => {
  const seen = [];
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "AAA=" } };
  const loop = createWorkerLoop({
    route: WORKER_ROUTE,
    tools: [],
    callLlm: async (request) => {
      // Snapshot: request.messages is the loop's live list, which grows after the call.
      seen.push(structuredClone(request.messages));
      return { content: [{ type: "text", text: "done" }], text: "done", toolUses: [], usage: null, durationMs: 0 };
    },
  });

  // No blocks: today's string-content message, byte for byte.
  loop.start("简报");
  await loop.step();
  assert.deepEqual(seen[0], [{ role: "user", content: "简报" }], "backward compatible: string content");

  // With blocks: a block array, brief text first, then the blocks verbatim.
  loop.start("看这张图", [image]);
  await loop.step();
  assert.deepEqual(seen[1], [{ role: "user", content: [{ type: "text", text: "看这张图" }, image] }]);

  // start() RESETS the context: an empty array after a restart drops the blocks.
  loop.start("返工反馈");
  await loop.step();
  assert.deepEqual(seen[2], [{ role: "user", content: "返工反馈" }], "a restart without blocks loses them (why rework must re-attach)");
});

test("waitInfo: derived from phase + report, never polls", () => {
  assert.deepEqual(waitInfo(null), { phase: "READY", workerRunning: false, reportReady: false, reviewReady: false, reasonCode: null, next: "delegate" });
  assert.equal(waitInfo({ phase: "WORKER_RUNNING" }).workerRunning, true);
  const reviewing = waitInfo({ phase: "REVIEWING", candidateReport: { summary: "s" } });
  assert.equal(reviewing.reviewReady, true);
  assert.match(reviewing.next, /review/);
  assert.equal(waitInfo({ phase: "PAUSED", abortReason: "worker_ended_without_report" }).reasonCode, "WORKFLOW_INCOMPLETE");
  assert.equal(waitInfo({ phase: "PAUSED", abortReason: "worker-step-limit" }).reasonCode, "worker-step-limit");
});

test("lead tool definitions expose valid anthropic input schemas", () => {
  for (const tool of FUSION_TOOLS) {
    assert.equal(typeof tool.name, "string");
    assert.equal(typeof tool.description, "string");
    assert.equal(tool.input_schema.type, "object");
    assert.equal(typeof tool.input_schema.properties, "object");
  }
  assert.deepEqual(loadPrompts().digests && Object.keys(loadPrompts().digests).sort(), [
    "advisor",
    "advisorMain",
    "compact",
    "lead",
    "swarmCoordinator",
    "swarmVerifier",
    "swarmWorker",
    "verifier",
    "worker",
  ]);
});

// ---- vision passthrough ("retina") -----------------------------------------
//
// The pair's Lead is text-only and its Worker takes images. With
// config.imageForward the coordinator strips the turn's image blocks off the
// Lead path (a text stub marks the spot), parks them on the session, and the
// Worker's opening message carries them. Without the flag nothing changes.
// The modality derivation that yields the flag is tested at the plugin layer
// (gateway/plugin/test); here it is an input.

const IMAGE = (data) => ({ type: "image", source: { type: "base64", media_type: "image/png", data } });

/** Image blocks that are a message's OWN content blocks (tool_result interiors excluded). */
const ownImages = (messages) => messages.flatMap((message) => imageBlocksOf(message));

function imageBlocksOf(message) {
  return Array.isArray(message?.content) ? message.content.filter((block) => block.type === "image") : [];
}

// Script ENTRIES ({model, content}), the shape scriptedLlm consumes.
const delegate = (id, text, extra = {}) => ({
  model: "lead-model",
  content: [toolUse("fusion_delegate", { goal: "g", brief: "b", requirements: [text], mode: "text", ...extra }, id)],
});
const submit = (id, summary) => ({
  model: "worker-model",
  content: [toolUse("fusion_submit_result", { summary, status: "completed", unresolved: [] }, id)],
});
const answer = (text) => ({ model: "lead-model", content: [{ type: "text", text }] });
const workerCallOf = (llm) => llm.calls.find((call) => call.model === "worker-model");
const parkedOf = (coordinator) => [...coordinator.sessions.values()].map((session) => session.parkedImages);

/**
 * A coordinator on an in-memory store with a scripted LLM and the given config.
 * A Worker REPORT hands control back to driveLead, which always makes one more
 * Lead step (the review/answer). Rather than list that step in every script,
 * an exhausted queue answers as a plain Lead text reply — so each test scripts
 * only the steps it asserts on.
 */
function retinaCoordinator(scripts, config) {
  const store = createGatewayStore({ file: ":memory:" });
  const llm = scriptedLlm(scripts);
  const scripted = llm;
  const tail = async (request) => {
    if (scripted.remaining() > 0) return scripted(request);
    if (request.route.modelId !== "lead-model") throw new Error(`unexpected LLM call for ${request.route.modelId}`);
    scripted.calls.push({ model: request.route.modelId, messages: request.messages, tools: request.tools, system: request.system });
    const content = [{ type: "text", text: "好的。" }];
    return { message: { content }, content, text: content[0].text, toolUses: [], usage: { input_tokens: 1, output_tokens: 1 }, stopReason: "end_turn", durationMs: 1 };
  };
  const coordinator = createCoordinator({ store, leadRoute: LEAD_ROUTE, workerRoute: WORKER_ROUTE, prompts: loadPrompts(), callLlm: tail, config });
  return { store, llm: scripted, coordinator };
}

const turn = (coordinator, text, ...images) =>
  coordinator.handleTurn({
    parsed: { model: "auto", stream: false, messages: [{ role: "user", content: [{ type: "text", text }, ...images] }], tools: CLIENT_TOOLS },
    res: fakeRes(),
  });

test("retina (a): text Lead + vision Worker -> strip + stub + park; the Worker's callLlm body carries the image blocks", async () => {
  const { store, llm, coordinator } = retinaCoordinator([delegate("d1", "读出图里的文字"), submit("s1", "图里写着 hello")], { imageForward: true });
  try {
    const image = IMAGE("retina-a=");
    const result = await turn(coordinator, "读出图里的文字", image);
    assert.equal(result.status, 200);

    // Lead path: no pixels; the stub sits where the image was.
    const leadUser = llm.calls[0].messages.find((message) => message.role === "user");
    assert.deepEqual(ownImages([leadUser]), [], "the text-only Lead is never sent the image");
    assert.deepEqual(leadUser.content.map((block) => block.type), ["text", "text"]);
    assert.equal(leadUser.content[0].text, "读出图里的文字");
    assert.equal(leadUser.content[1].text, imageStubText(1));
    assert.doesNotMatch(JSON.stringify(llm.calls[0].messages), /retina-a=/);

    // Park: this turn's image, source payload intact.
    assert.deepEqual(parkedOf(coordinator), [[image]]);

    // Worker: a block array, image blocks AFTER the brief text, verbatim.
    const opening = workerCallOf(llm).messages[0];
    assert.equal(opening.role, "user");
    assert.ok(Array.isArray(opening.content), "block array, not the string shape");
    assert.equal(opening.content[0].type, "text");
    assert.match(opening.content[0].text, /读出图里的文字/, "the brief text comes first");
    assert.deepEqual(opening.content.slice(1), [image]);
    assert.ok(workerCallOf(llm).system.endsWith(WORKER_VISION_PARAGRAPH), "the vision paragraph is appended to the Worker's system prompt");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("retina (b): vision Lead + text Worker -> no strip, images stay on the Lead path, no park, string brief, NO paragraph", async () => {
  // A vision Lead means the PAIR's flag is false, whatever the Worker can do.
  const { store, llm, coordinator } = retinaCoordinator([delegate("d1", "看这张截图"), submit("s1", "ok")], { imageForward: false });
  try {
    const image = IMAGE("retina-b=");
    assert.equal((await turn(coordinator, "看这张截图", image)).status, 200);

    const leadUser = llm.calls[0].messages.find((message) => message.role === "user");
    assert.deepEqual(leadUser.content[1], image, "no strip: the vision Lead sees the image verbatim");
    assert.doesNotMatch(JSON.stringify(llm.calls[0].messages), /\[图片提示\]/, "and no stub");
    assert.deepEqual(parkedOf(coordinator), [[]], "no park");

    assert.equal(typeof workerCallOf(llm).messages[0].content, "string", "today's string shape when no blocks are attached");
    assert.equal(workerCallOf(llm).system.includes(WORKER_VISION_PARAGRAPH), false, "no vision paragraph");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("retina (c): a no-delegate turn leaves its image parked, and a later turn WITHOUT an image forwards nothing", async () => {
  // The property is about the PARK: it is assigned per turn from that turn's
  // stripped images, never merged. Turn 1 parks an image nobody consumes;
  // turn 2 (no image) delegates -> the Worker must receive no image block.
  const { store, llm, coordinator } = retinaCoordinator([answer("我先直接回答。"), delegate("d1", "继续做这件事"), submit("s1", "ok")], {
    imageForward: true,
  });
  try {
    await turn(coordinator, "先看看这个", IMAGE("retina-c-stale="));
    assert.deepEqual(parkedOf(coordinator).map((park) => park.map((block) => block.source.data)), [["retina-c-stale="]], "turn 1 parked its image");

    // A different conversation (distinct first user text => distinct session key).
    assert.equal((await turn(coordinator, "继续做这件事")).status, 200);
    assert.deepEqual(parkedOf(coordinator).map((park) => park.length), [1, 0], "turn 2's park was ASSIGNED to empty, not merged with turn 1's");

    const opening = workerCallOf(llm).messages[0];
    assert.equal(typeof opening.content, "string", "no blocks -> the historical string shape");
    assert.doesNotMatch(JSON.stringify(workerCallOf(llm).messages), /retina-c-stale=/, "the stale image never reaches the Worker");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("retina (c'): within one session, a new turn's image replaces the park (assign, never append)", async () => {
  const { store, llm, coordinator } = retinaCoordinator([answer("先回答。"), delegate("d1", "看看第二张图"), submit("s1", "ok")], {
    imageForward: true,
  });
  try {
    await turn(coordinator, "看看这张图", IMAGE("retina-c2-first="));
    const second = await coordinator.handleTurn({
      parsed: {
        model: "auto",
        stream: false,
        messages: [
          { role: "user", content: [{ type: "text", text: "看看这张图" }, IMAGE("retina-c2-first=")] },
          { role: "assistant", content: [{ type: "text", text: "先回答。" }] },
          { role: "user", content: [{ type: "text", text: "看看第二张图" }, IMAGE("retina-c2-second=")] },
        ],
        tools: CLIENT_TOOLS,
      },
      res: fakeRes(),
    });
    assert.equal(second.status, 200);
    // The session key is derived from the FIRST user text, so this is the same
    // session: two images in this turn's transcript, assigned (not 1+2).
    assert.equal(coordinator.sessions.size, 1, "same conversation, same session");
    assert.deepEqual(parkedOf(coordinator)[0].map((block) => block.source.data), ["retina-c2-first=", "retina-c2-second="]);
    assert.deepEqual(
      workerCallOf(llm).messages[0].content.slice(1).map((block) => block.source.data),
      ["retina-c2-first=", "retina-c2-second="],
      "the Worker sees exactly this turn's images",
    );
  } finally {
    coordinator.close();
    store.close();
  }
});

test("retina (d): rework re-attaches the parked images (worker.start resets the context)", async () => {
  const { store, llm, coordinator } = retinaCoordinator(
    [delegate("d1", "看看这张图"), submit("s1", "第一次"), delegate("d2", "看看这张图", { reworkFeedback: "把图里的数字也写出来" }), submit("s2", "第二次")],
    { imageForward: true },
  );
  try {
    const image = IMAGE("retina-d=");
    assert.equal((await turn(coordinator, "看看这张图", image)).status, 200);
    const workerCalls = llm.calls.filter((call) => call.model === "worker-model");
    assert.equal(workerCalls.length, 2, "first run + one rework");
    for (const call of workerCalls) {
      const opening = call.messages[0];
      assert.deepEqual(opening.content.slice(1), [image], "the image rides the opening message again");
      assert.equal(opening.content[0].type, "text");
    }
    assert.match(workerCalls[1].messages[0].content[0].text, /把图里的数字也写出来/, "the rework feedback is the opening text");
    assert.equal(store.listTasks(1)[0].state.reworkRounds, 1);
  } finally {
    coordinator.close();
    store.close();
  }
});

test("retina (f): the park is reset on the abort path", async () => {
  const { store, coordinator } = retinaCoordinator([answer("好")], { imageForward: true });
  try {
    await turn(coordinator, "看看", IMAGE("retina-f="));
    const [session] = coordinator.sessions.values();
    assert.equal(session.parkedImages.length, 1, "the turn parked its image");
    coordinator.abortSession(session.key, "client_aborted");
    assert.deepEqual(session.parkedImages, [], "aborting drops the turn's forwarded images");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("retina (f'): a new user turn that aborts a suspended Worker does not carry the old park over", async () => {
  // The fresh-turn abort path (handleTurn: a pending Worker -> abortSession).
  // Turn 1 parks an image and suspends on a Worker tool call; turn 2 arrives
  // with NO image and aborts it. The park must end up empty.
  //
  // An explicit session key (what the engine injects from x-magpie-session)
  // keeps both turns in one session while letting turn 2's transcript be
  // image-free — with the digest key the resent history would re-park the
  // image, which is correct behavior but not what this test isolates.
  const { store, coordinator } = retinaCoordinator([delegate("d1", "看看这张图"), workerToolCall("Read", "r1"), answer("已停止。")], {
    imageForward: true,
  });
  const key = "hdr:retina-f2";
  const at = (messages) => coordinator.handleTurn({ parsed: { model: "auto", stream: false, messages, tools: CLIENT_TOOLS }, res: fakeRes(), sessionKey: key });
  try {
    const first = await at([{ role: "user", content: [{ type: "text", text: "看看这张图" }, IMAGE("retina-f2=")] }]);
    assert.equal(first.status, 200);
    assert.deepEqual(parkedOf(coordinator).map((park) => park.length), [1], "turn 1 parked its image");

    const second = await at([
      { role: "user", content: [{ type: "text", text: "看看这张图" }] },
      { role: "assistant", content: [{ type: "text", text: "（worker 挂起）" }] },
      { role: "user", content: [{ type: "text", text: "算了，停" }] },
    ]);
    assert.equal(second.status, 200);
    assert.equal(coordinator.sessions.size, 1, "same session");
    assert.deepEqual(parkedOf(coordinator)[0], [], "turn 2 brought no image, so nothing is parked: the old one was not carried over");
  } finally {
    coordinator.close();
    store.close();
  }
});

/** A Worker step that calls a client tool (suspends the turn on that tool_use). */
function workerToolCall(name, id) {
  return { model: "worker-model", content: [toolUse(name, { path: "x" }, id)] };
}

test("retina (g): vision Lead + vision Worker -> forwarding false, NO paragraph, images stay on the Lead", async () => {
  // The paragraph keys on the forwarding flag, NOT on "the Worker has vision".
  const { store, llm, coordinator } = retinaCoordinator([delegate("d1", "看看这张图"), submit("s1", "ok")], { imageForward: false });
  try {
    const image = IMAGE("retina-g=");
    assert.equal((await turn(coordinator, "看看这张图", image)).status, 200);
    assert.deepEqual(llm.calls[0].messages.find((message) => message.role === "user").content[1], image, "images stay on the Lead path verbatim");
    assert.equal(workerCallOf(llm).system.includes(WORKER_VISION_PARAGRAPH), false, "a vision+vision pair gets no vision paragraph");
    assert.equal(typeof workerCallOf(llm).messages[0].content, "string");
    assert.deepEqual(parkedOf(coordinator), [[]]);
  } finally {
    coordinator.close();
    store.close();
  }
});

test("retina: a tool_result's images are never forwarded to the Worker (lead continuation path is unchanged)", async () => {
  // Fresh turn: an image rides the user message (stripped, parked). The Lead
  // then calls its own Read tool; the client's tool_result carries an image.
  // That observation belongs to the Lead (it must read what its tool returned)
  // and is NOT added to the park — the Worker only ever gets the user's own.
  const nested = IMAGE("retina-tool-result=");
  const { store, llm, coordinator } = retinaCoordinator(
    [
      { model: "lead-model", content: [toolUse("Read", { file_path: "shot.png" }, "toolu_lead_read_1")] },
      delegate("d1", "读这个截图"),
      submit("s1", "ok"),
    ],
    { imageForward: true },
  );
  try {
    const res1 = fakeRes();
    const first = await coordinator.handleTurn({
      parsed: { model: "auto", stream: true, messages: [{ role: "user", content: [{ type: "text", text: "读这个截图" }, IMAGE("retina-user=")] }], tools: CLIENT_TOOLS },
      res: res1,
    });
    assert.equal(first.status, 200);
    const emitted = streamedToolUse(res1, "Read");
    assert.ok(emitted, "the Lead's own Read call is emitted");
    assert.deepEqual(parkedOf(coordinator).map((park) => park.map((block) => block.source.data)), [["retina-user="]]);

    // Lead continuation: the tool_result holds an image.
    const res2 = fakeRes();
    const second = await coordinator.handleTurn({
      parsed: {
        model: "auto",
        stream: false,
        messages: [
          { role: "user", content: [{ type: "text", text: "读这个截图" }, IMAGE("retina-user=")] },
          { role: "assistant", content: [toolUse("Read", { file_path: "shot.png" }, emitted.id)] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: emitted.id, content: [{ type: "image", source: nested.source }] }] },
        ],
        tools: CLIENT_TOOLS,
      },
      res: res2,
    });
    assert.equal(second.status, 200);
    // The observation reaches the Lead through the existing lead-continuation
    // path (buildToolResultBlocks -> toolResultText flattens a tool_result's
    // content to text) — unchanged by forwarding: the Lead is not sent an image
    // block here today, and this change does not alter that.
    const continuation = llm.calls.filter((call) => call.model === "lead-model")[1];
    const observation = continuation.messages
      .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
      .find((block) => block.type === "tool_result" && block.tool_use_id === emitted.id);
    assert.equal(typeof observation.content, "string", "the Lead's tool_result content is flattened to text, as before");
    assert.equal(ownImages(continuation.messages).length, 0, "no image block is placed on the Lead path from a tool_result");

    // The park still holds ONLY the user's own image: the Worker never gets the tool_result one.
    assert.deepEqual(parkedOf(coordinator).map((park) => park.map((block) => block.source.data)), [["retina-user="]]);
    assert.deepEqual(
      workerCallOf(llm).messages[0].content.slice(1).map((block) => block.source.data),
      ["retina-user="],
      "the Worker got the user's image and nothing from the tool_result",
    );
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- long-task visibility (warn-only guardrail, 2026-11-26) -------------------

test("long-task guardrail: one task_long_running receipt per threshold; the task's seq/phase never move", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  // Every answer is a client-tool step, so each client round trip is one more
  // successful response turn of the SAME task (no startTask in between).
  const scripts = [];
  for (let index = 1; index <= 6; index += 1) {
    scripts.push({ model: "lead-model", content: [toolUse("Read", { file_path: `f${index}.mjs` }, `toolu_long_${index}`)] });
  }
  const llm = scriptedLlm(scripts);
  const lines = [];
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
    config: { taskTurnWarnAt: [2, 4] },
    log: (line) => lines.push(String(line)),
  });
  const sessionKey = "long-task-session";
  const runTurn = async (messages) => {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({
      parsed: { model: "auto", stream: true, messages, tools: CLIENT_TOOLS },
      res,
      sessionKey,
    });
    return { status: turn.status, res };
  };
  const continuation = (id) => [
    { role: "user", content: [{ type: "text", text: "继续" }] },
    { role: "assistant", content: [toolUse("Read", { file_path: "x.mjs" }, id)] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] },
  ];
  try {
    const first = await runTurn([{ role: "user", content: [{ type: "text", text: "开始长任务" }] }]);
    assert.equal(first.status, 200);
    const taskId = store.listTasks(1)[0].taskId;
    let emitted = streamedToolUse(first.res, "Read");
    assert.equal(emitted.id, "toolu_long_1");
    const stateOf = () => {
      const state = store.loadState(taskId);
      return { seq: state.seq, phase: state.phase };
    };
    const longReceipts = () => store.listReceipts(taskId, 50).filter((receipt) => receipt.kind === "task_long_running");

    // Turn 2 crosses the [2] threshold: the receipt is bookkeeping only.
    const beforeTwo = stateOf();
    const second = await runTurn(continuation(emitted.id));
    assert.equal(second.status, 200);
    assert.deepEqual(stateOf(), beforeTwo, "the warn receipt must not advance seq or move the phase");
    emitted = streamedToolUse(second.res, "Read");
    assert.equal(longReceipts().length, 1);
    assert.deepEqual(
      longReceipts().map((receipt) => [receipt.payload.turns, receipt.payload.threshold]),
      [[2, 2]],
      "threshold 2 fires exactly once, on turn 2",
    );
    const atTwo = longReceipts()[0].payload;
    assert.equal(atTwo.usage.total.calls, 2, "the receipt carries the task's usage so far");
    assert.equal(typeof atTwo.usage.lead.input, "number");

    // Turn 3 stays inside the [2] step: no second receipt for the same rung.
    const third = await runTurn(continuation(emitted.id));
    assert.equal(third.status, 200);
    emitted = streamedToolUse(third.res, "Read");
    assert.equal(longReceipts().length, 1, "a threshold fires once, not every turn after it");

    // Turn 4 crosses [4] — again a receipt and nothing else.
    const beforeFour = stateOf();
    const fourth = await runTurn(continuation(emitted.id));
    assert.equal(fourth.status, 200);
    assert.deepEqual(stateOf(), beforeFour);
    emitted = streamedToolUse(fourth.res, "Read");
    assert.deepEqual(
      longReceipts()
        .map((receipt) => [receipt.payload.turns, receipt.payload.threshold])
        // listReceipts orders by `at DESC`; same-millisecond rows tie, so sort.
        .sort((left, right) => left[0] - right[0]),
      [
        [2, 2],
        [4, 4],
      ],
    );

    // Turns 5 and 6 cross nothing: still exactly two receipts and two log lines.
    const fifth = await runTurn(continuation(emitted.id));
    emitted = streamedToolUse(fifth.res, "Read");
    const sixth = await runTurn(continuation(emitted.id));
    assert.equal(sixth.status, 200);
    assert.equal(longReceipts().length, 2);
    assert.equal(lines.filter((line) => line.startsWith("task long-running:")).length, 2);
    assert.ok(lines.every((line) => !line.startsWith("task long-running:") || /warn-only/.test(line)));
    // The responses themselves are untouched: only the Tool use blocks were emitted.
    assert.equal(streamedToolUse(sixth.res, "Read").id, "toolu_long_6");
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- lead context aging (leadContextBudgetBytes, 2026-11-26) ----------------

/** A client transcript of `count` Read tool round trips, each `size` chars. */
function agedHistory(count, size = 2000) {
  const messages = [{ role: "user", content: [{ type: "text", text: "开始长任务" }] }];
  for (let index = 0; index < count; index += 1) {
    messages.push({ role: "assistant", content: [toolUse("Read", { file_path: `f${index}.mjs` }, `toolu_hist_${index}`)] });
    messages.push({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: `toolu_hist_${index}`, content: `result ${index}: ${"x".repeat(size)}` }],
    });
  }
  // End on a plain user text: a trailing unmatched tool_result would classify
  // as an orphan (fresh turn + hint), steering the test away from the wire body.
  messages.push({ role: "user", content: [{ type: "text", text: "请继续" }] });
  return messages;
}

test("lead context aging: budget 0 sends the pre-aging request byte for byte and logs nothing", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const history = agedHistory(4);
  const expected = sanitizeClientMessages(history);
  const llm = scriptedLlm([{ model: "lead-model", content: [{ type: "text", text: "直接回答" }] }]);
  const lines = [];
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    callLlm: llm,
    config: { leadContextBudgetBytes: 0 },
    log: (line) => lines.push(String(line)),
  });
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({
      parsed: { model: "auto", stream: false, messages: history, tools: CLIENT_TOOLS },
      res,
      sessionKey: "aging-off",
    });
    assert.equal(turn.status, 200);
    assert.equal(llm.calls.length, 1);
    // "Byte-identical" means the same serialized body, not just a deepEqual of objects.
    assert.equal(JSON.stringify(llm.calls[0].messages), JSON.stringify(expected));
    assert.deepEqual(llm.calls[0].messages, expected);
    assert.equal(lines.filter((line) => line.startsWith("lead context elided:")).length, 0, "the off switch is silent");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("lead context aging: a long history shrinks on the wire, pairing intact, stored leadMessages untouched", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const history = agedHistory(20);
  const unelided = sanitizeClientMessages(history);
  const llm = scriptedLlm([
    // Step 1: a direct client tool call (the Lead's own read); the turn ends
    // after emitting it, so the continuation below exercises the SAME session.
    { model: "lead-model", content: [toolUse("Read", { file_path: "next.mjs" }, "toolu_client_next")] },
    { model: "lead-model", content: [{ type: "text", text: "完成" }] },
  ]);
  const lines = [];
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    callLlm: llm,
    config: { leadContextBudgetBytes: 8192 },
    log: (line) => lines.push(String(line)),
  });
  const sessionKey = "aging-on";
  try {
    const first = fakeRes();
    const turn = await coordinator.handleTurn({
      parsed: { model: "auto", stream: true, messages: history, tools: CLIENT_TOOLS },
      res: first,
      sessionKey,
    });
    assert.equal(turn.status, 200);
    const emitted = streamedToolUse(first, "Read");
    assert.equal(emitted.id, "toolu_client_next");

    const firstBytes = Buffer.byteLength(JSON.stringify(llm.calls[0].messages));
    const offBytes = Buffer.byteLength(JSON.stringify(unelided));
    assert.ok(firstBytes < offBytes, `wire body must shrink (${firstBytes} < ${offBytes})`);
    assert.ok(
      llm.calls[0].messages.some(
        (message) =>
          Array.isArray(message.content) &&
          message.content.some((block) => block.type === "tool_result" && String(block.content).startsWith("[已省略的历史工具输出：")),
      ),
      "the oldest results were elided",
    );
    // Structure: every tool_use id still has exactly one tool_result.
    const pairCheck = (messages) => {
      const useIds = messages.flatMap((message) =>
        Array.isArray(message.content) ? message.content.filter((block) => block.type === "tool_use").map((block) => block.id) : [],
      );
      const resultIds = messages.flatMap((message) =>
        Array.isArray(message.content) ? message.content.filter((block) => block.type === "tool_result").map((block) => block.tool_use_id) : [],
      );
      assert.deepEqual(resultIds, useIds);
    };
    pairCheck(llm.calls[0].messages);

    // Continuation: driveLead re-sends the stored transcript to the Lead.
    const second = fakeRes();
    const continuation = await coordinator.handleTurn({
      parsed: {
        model: "auto",
        stream: true,
        messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_client_next", content: "read ok" }] }],
        tools: CLIENT_TOOLS,
      },
      res: second,
      sessionKey,
    });
    assert.equal(continuation.status, 200);
    assert.equal(llm.calls.length, 2);
    // The stored history was never rewritten: session.leadMessages still holds
    // the FULL text (the wire copy is a separate array, elided on purpose).
    const stored = coordinator.session(sessionKey).leadMessages;
    assert.deepEqual(stored.slice(0, unelided.length), unelided, "session.leadMessages keeps the full text");
    const secondBytes = Buffer.byteLength(JSON.stringify(llm.calls[1].messages));
    assert.ok(secondBytes < offBytes, `the continuation request is elided too (${secondBytes} < ${offBytes})`);
    assert.ok(
      llm.calls[1].messages !== stored,
      "the request is a copy: the coordinator never hands session.leadMessages itself to the LLM",
    );
    pairCheck(llm.calls[1].messages);
    // Call 1: 20 results - 12 recent = the 8 oldest are placeholders, the
    // newest 12 keep their full text. Call 2 adds the client's new result: 9
    // placeholders, the last 12 full (11 history + the new one).
    const wireResults = (messages) =>
      messages.flatMap((message) => (Array.isArray(message.content) ? message.content : [])).filter((block) => block.type === "tool_result");
    const firstResults = wireResults(llm.calls[0].messages);
    assert.equal(firstResults.length, 20);
    for (const block of firstResults.slice(0, 8)) assert.equal(block.content, toolResultElisionPlaceholder(`result ${block.tool_use_id.slice("toolu_hist_".length)}: ${"x".repeat(2000)}`.length));
    for (const block of firstResults.slice(-12)) assert.match(String(block.content), /^result \d+:/, "keepRecent results are never elided");
    const secondResults = wireResults(llm.calls[1].messages);
    assert.equal(secondResults.length, 21);
    for (const block of secondResults.slice(0, 9)) assert.match(String(block.content), /^\[已省略的历史工具输出：/);
    for (const block of secondResults.slice(-12)) {
      assert.ok(!String(block.content).startsWith("[已省略的历史工具输出："), "the newest 12 results are never elided");
    }
    assert.ok(lines.some((line) => /^lead context elided: \d+ tool results, -\d+ bytes \(budget 8192\)$/.test(line)));
  } finally {
    coordinator.close();
    store.close();
  }
});

test("lead context aging: the elision log fires once per count change, again on a fresh turn", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const history = agedHistory(20, 20_000);
  const fullBytes = Buffer.byteLength(JSON.stringify(history));
  // One 20 KB elision frees far more than the 2 KB deficit, so both steps of
  // the turn elide exactly one block and the line must fire only once.
  const budget = fullBytes - 2_000;
  const internalStep = { model: "lead-model", content: [toolUse("fusion_read_state", {}, "toolu_state_age")] };
  const finalStep = { model: "lead-model", content: [{ type: "text", text: "完成" }] };
  const llm = scriptedLlm([internalStep, finalStep, internalStep, finalStep]);
  const lines = [];
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    callLlm: llm,
    config: { leadContextBudgetBytes: budget },
    log: (line) => lines.push(String(line)),
  });
  const sessionKey = "aging-log";
  const runFreshTurn = async () => {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({
      parsed: { model: "auto", stream: false, messages: history, tools: CLIENT_TOOLS },
      res,
      sessionKey,
    });
    assert.equal(turn.status, 200);
    return turn;
  };
  try {
    await runFreshTurn();
    assert.equal(llm.calls.length, 2, "the internal fusion step kept the loop inside one turn");
    const elisionLines = () => lines.filter((line) => line.startsWith("lead context elided:"));
    assert.equal(elisionLines().length, 1, "same elided count on both steps => one line");
    // Both steps really were elided (the count is not zero).
    for (const call of llm.calls.slice(0, 2)) {
      assert.ok(JSON.stringify(call.messages).includes("[已省略的历史工具输出："), "each step sends an elided copy");
    }
    // A fresh turn resets the watermark, so the same state logs again.
    await runFreshTurn();
    assert.equal(llm.calls.length, 4);
    assert.equal(elisionLines().length, 2);
    assert.ok(elisionLines().every((line) => /^lead context elided: \d+ tool results, -\d+ bytes \(budget \d+\)$/.test(line)));
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- per-session turn serialization (0.13.0) -------------------------------

/** A manually resolved promise gate: await gate.promise, open with gate.open(). */
function makeGate() {
  let open;
  const promise = new Promise((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/** A scripted LLM whose calls can be held open at an injected gate. */
function gatedLlm(gateFor) {
  const calls = [];
  let active = 0;
  let maxActive = 0;
  let started = [];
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
        message: { content },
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

const directParsed = (text) => ({
  model: "auto",
  stream: true,
  messages: [{ role: "user", content: [{ type: "text", text }] }],
  tools: CLIENT_TOOLS,
});

test("turn serialization: two turns on the same sessionKey never overlap", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const firstGate = makeGate();
  const llm = gatedLlm((index) => (index === 0 ? firstGate : null));
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
  });
  try {
    const first = coordinator.handleTurn({ parsed: directParsed("第一问"), res: fakeRes(), sessionKey: "serial-same" });
    // Wait until the first turn actually reached the LLM.
    for (let i = 0; i < 100 && llm.started.length < 1; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(llm.started.length, 1, "first turn reached the LLM");
    const second = coordinator.handleTurn({ parsed: directParsed("第二问"), res: fakeRes(), sessionKey: "serial-same" });
    // The second turn must stay queued while the first is blocked.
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

test("turn serialization: different sessionKeys run concurrently", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const firstGate = makeGate();
  const llm = gatedLlm((index) => (index === 0 ? firstGate : null));
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
  });
  try {
    const first = coordinator.handleTurn({ parsed: directParsed("A"), res: fakeRes(), sessionKey: "serial-a" });
    for (let i = 0; i < 100 && llm.started.length < 1; i += 1) await new Promise((resolve) => setImmediate(resolve));
    const second = coordinator.handleTurn({ parsed: directParsed("B"), res: fakeRes(), sessionKey: "serial-b" });
    // The different-session turn must reach the LLM while the first is blocked.
    for (let i = 0; i < 100 && llm.started.length < 2; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(llm.started.length, 2, "different sessions are not serialized");
    assert.equal(llm.maxActive(), 2);
    firstGate.open();
    const [r1, r2] = await Promise.all([first, second]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
  } finally {
    firstGate.open();
    coordinator.close();
    store.close();
  }
});

test("turn serialization: a throwing turn does not poison the chain", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const llm = gatedLlm(() => null);
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
  });
  try {
    // Make the very first turn reject before driveLead (task creation throws).
    const originalCreateTask = store.createTask.bind(store);
    let failOnce = true;
    store.createTask = (input) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("boom in first turn");
      }
      return originalCreateTask(input);
    };
    await assert.rejects(
      coordinator.handleTurn({ parsed: directParsed("boom"), res: fakeRes(), sessionKey: "serial-throw" }),
      /boom in first turn/,
    );
    const next = await coordinator.handleTurn({ parsed: directParsed("ok"), res: fakeRes(), sessionKey: "serial-throw" });
    assert.equal(next.status, 200);
    assert.equal(llm.calls.length, 1, "the queued next turn still runs after a rejected predecessor");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("turn serialization: an aborted-while-queued turn never runs", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const firstGate = makeGate();
  const llm = gatedLlm((index) => (index === 0 ? firstGate : null));
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
  });
  try {
    const first = coordinator.handleTurn({ parsed: directParsed("first"), res: fakeRes(), sessionKey: "serial-abort" });
    for (let i = 0; i < 100 && llm.started.length < 1; i += 1) await new Promise((resolve) => setImmediate(resolve));
    const controller = new AbortController();
    const res2 = fakeRes();
    const queued = coordinator.handleTurn({
      parsed: directParsed("queued"),
      res: res2,
      sessionKey: "serial-abort",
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

// ---- session map TTL/LRU eviction (0.13.0) ---------------------------------

const plainAnswerLlm = () => async () => {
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
};

test("session map: idle-expired session is evicted on access and drops pending bridge entries", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  let clock = 1000;
  const llm = scriptedLlm([{ model: "lead-model", content: [toolUse("Read", { file_path: "a" }, "toolu_idle_1")] }]);
  const lines = [];
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
    config: { sessionTtlMs: 5000 },
    now: () => clock,
    log: (line) => lines.push(line),
  });
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({ parsed: directParsed("读文件"), res, sessionKey: "idle-key" });
    assert.equal(turn.status, 200);
    assert.equal(coordinator.bridge.forSession("idle-key").length, 1, "the emitted Read left a pending entry");
    assert.ok(coordinator.sessions.has("idle-key"));
    // Idle past the TTL: the next access evicts the session and its entries.
    clock += 6000;
    assert.equal(coordinator.session("idle-key"), null, "idle-expired session evicted on access");
    assert.equal(coordinator.sessions.has("idle-key"), false);
    assert.equal(coordinator.bridge.forSession("idle-key").length, 0, "pending bridge entries dropped with the session");
    assert.ok(lines.some((line) => line.startsWith("session evicted (session_ttl): idle-key")), "eviction is logged");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("session map: idle-expired session is replaced on the next create", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  let clock = 1000;
  let call = 0;
  const llm = async (request) => {
    call += 1;
    const content =
      call === 1
        ? [toolUse("Read", { file_path: "a" }, "toolu_idle_create_1")]
        : [{ type: "text", text: "new answer" }];
    return {
      message: { content },
      content,
      text: call === 1 ? "" : "new answer",
      toolUses: content.filter((block) => block.type === "tool_use"),
      usage: { input_tokens: 1, output_tokens: 1 },
      stopReason: "end_turn",
      durationMs: 1,
    };
  };
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
    config: { sessionTtlMs: 5000 },
    now: () => clock,
  });
  try {
    const first = await coordinator.handleTurn({ parsed: directParsed("第一问"), res: fakeRes(), sessionKey: "idle-create" });
    assert.equal(first.status, 200);
    const oldTaskId = coordinator.sessions.get("idle-create").taskId;
    assert.equal(coordinator.bridge.forSession("idle-create").length, 1);
    clock += 6000;
    const second = await coordinator.handleTurn({ parsed: directParsed("第二问"), res: fakeRes(), sessionKey: "idle-create" });
    assert.equal(second.status, 200);
    const fresh = coordinator.sessions.get("idle-create");
    assert.ok(fresh);
    assert.notEqual(fresh.taskId, oldTaskId, "the expired session was replaced by a fresh one");
    assert.equal(coordinator.bridge.forSession("idle-create").length, 0, "the old pending entry was dropped");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("session map: an in-flight session is never evicted even when over maxSessions", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const gate = makeGate();
  let callIndex = 0;
  let firstStarted;
  const started = new Promise((resolve) => {
    firstStarted = resolve;
  });
  const llm = async () => {
    const index = callIndex;
    callIndex += 1;
    if (index === 0) {
      firstStarted();
      await gate.promise;
    }
    const content = [{ type: "text", text: `ok-${index}` }];
    return {
      message: { content },
      content,
      text: `ok-${index}`,
      toolUses: [],
      usage: { input_tokens: 1, output_tokens: 1 },
      stopReason: "end_turn",
      durationMs: 1,
    };
  };
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
    config: { maxSessions: 1 },
  });
  try {
    const inflight = coordinator.handleTurn({ parsed: directParsed("慢"), res: fakeRes(), sessionKey: "in-flight" });
    await started;
    const other = await coordinator.handleTurn({ parsed: directParsed("快"), res: fakeRes(), sessionKey: "other" });
    assert.equal(other.status, 200);
    // Two sessions were created with maxSessions 1: the sweep must keep the
    // in-flight one and drop the idle one instead.
    assert.equal(coordinator.sessions.has("in-flight"), true, "in-flight session never evicted");
    assert.equal(coordinator.sessions.has("other"), false, "the idle session is evicted to stay within the cap");
    assert.equal(coordinator.sessions.size, 1);
    gate.open();
    const done = await inflight;
    assert.equal(done.status, 200);
    assert.equal(coordinator.sessions.has("in-flight"), true, "the finished turn's session stays");
    assert.equal(coordinator.sessions.size, 1);
  } finally {
    gate.open();
    coordinator.close();
    store.close();
  }
});

test("session map: maxSessions evicts the least recently used session by lastTurnAt (access promotes)", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  let clock = 1000;
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    callLlm: plainAnswerLlm(),
    prompts: loadPrompts(),
    config: { maxSessions: 2 },
    now: () => clock,
  });
  try {
    clock = 1000;
    assert.equal((await coordinator.handleTurn({ parsed: directParsed("A"), res: fakeRes(), sessionKey: "lru-a" })).status, 200);
    clock = 2000;
    assert.equal((await coordinator.handleTurn({ parsed: directParsed("B"), res: fakeRes(), sessionKey: "lru-b" })).status, 200);
    // Access A later than B: A is promoted, so B is the LRU entry.
    clock = 2500;
    assert.ok(coordinator.session("lru-a"));
    clock = 3000;
    assert.equal((await coordinator.handleTurn({ parsed: directParsed("C"), res: fakeRes(), sessionKey: "lru-c" })).status, 200);
    assert.equal(coordinator.sessions.size, 2);
    assert.equal(coordinator.sessions.has("lru-b"), false, "B (oldest lastTurnAt) was evicted");
    assert.equal(coordinator.sessions.has("lru-a"), true);
    assert.equal(coordinator.sessions.has("lru-c"), true);
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- per-step redundant work in driveLead (0.13.0) -------------------------

test("driveLead: the Lead system prompt is composed once per multi-step turn", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const basePrompts = loadPrompts();
  let leadReads = 0;
  const prompts = {
    ...basePrompts,
    get lead() {
      leadReads += 1;
      return basePrompts.lead;
    },
  };
  const llm = scriptedLlm([
    { model: "lead-model", content: [toolUse("fusion_read_state", {}, "toolu_sys_step_1")] },
    { model: "lead-model", content: [{ type: "text", text: "两步完成" }] },
  ]);
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts,
    config: { maxLeadSteps: 4 },
  });
  try {
    const turn = await coordinator.handleTurn({
      parsed: { ...directParsed("读状态"), system: "客户端系统提示" },
      res: fakeRes(),
      sessionKey: "system-once",
    });
    assert.equal(turn.status, 200);
    assert.equal(llm.calls.length, 2, "a two-step Lead turn");
    assert.equal(leadReads, 1, "leadSystemBase/composeSystem ran once, not once per step");
    assert.equal(llm.calls[0].system, llm.calls[1].system, "both steps got the same composed system prompt");
    assert.match(llm.calls[0].system, /客户端系统提示/);
  } finally {
    coordinator.close();
    store.close();
  }
});

test("lead context elision: the cached wire copy is reused while unchanged and recomputed after a push", () => {
  const messages = agedHistory(20, 500);
  const snapshot = JSON.stringify(messages);
  const session = { leadMessages: messages, leadMessagesVersion: 0, elisionCache: null };
  const options = { budgetBytes: 4096, keepRecent: 12, protectedNames: FUSION_TOOL_NAMES };
  const first = cachedElideOldToolResults(session, options);
  const fresh = elideOldToolResults(messages, options);
  assert.deepEqual(first, fresh, "the cached result equals a fresh elideOldToolResults call");
  assert.ok(first.elided > 0, "the fixture really exceeds the budget");
  assert.notEqual(first.messages, messages, "the wire copy is a separate array");
  assert.equal(JSON.stringify(messages), snapshot, "the stored transcript is never mutated by elision");
  // Unchanged transcript (same array / length / version): the SAME result object
  // is returned, proving elideOldToolResults was not recomputed.
  const again = cachedElideOldToolResults(session, options);
  assert.equal(again, first, "unchanged transcript reuses the cached copy");
  assert.equal(again.messages, first.messages);
  // A push changes the transcript: recompute, and the result must equal a fresh call.
  messages.push({ role: "assistant", content: [toolUse("Read", { file_path: "new.mjs" }, "toolu_new_1")] });
  messages.push({
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "toolu_new_1", content: `new result: ${"y".repeat(500)}` }],
  });
  const afterPush = cachedElideOldToolResults(session, options);
  assert.notEqual(afterPush, first, "a push invalidates the cache");
  assert.deepEqual(afterPush, elideOldToolResults(messages, options), "after a push the output equals a fresh elide call");
  // The version stamp (coordinator's touchLeadMessages path) also invalidates.
  session.leadMessagesVersion += 1;
  const afterTouch = cachedElideOldToolResults(session, options);
  assert.notEqual(afterTouch, afterPush);
  assert.deepEqual(afterTouch, elideOldToolResults(messages, options));
});

// ---- coordinator abort safety, session eviction, work-order rework ---------

test("advanceWorker: abort during worker.step that resolves with a report aborts the turn without a TypeError", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const key = "abort-during-worker-report";
  let coordinator;
  const llm = async (request) => {
    if (request.route.modelId === "worker-model") {
      // The stop lands while worker.step is awaiting the provider; the step
      // still resolves with a report afterwards.
      coordinator.abortSession(key, "user_stop");
      const content = [toolUse("fusion_submit_result", { summary: "改好了", status: "completed", unresolved: [] }, "s1")];
      return {
        message: { content },
        content,
        text: "",
        toolUses: content,
        usage: { input_tokens: 1, output_tokens: 1 },
        stopReason: "tool_use",
        durationMs: 1,
      };
    }
    const content = [toolUse("fusion_delegate", { goal: "g", brief: "b", requirements: ["修好 rpc 重连"] }, "d1")];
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
  coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
  });
  try {
    const result = await coordinator.handleTurn({ parsed: directParsed("修好 rpc 重连"), res: fakeRes(), sessionKey: key });
    assert.equal(result.status, 499);
    assert.equal(result.aborted, true);
    const session = coordinator.sessions.get(key);
    assert.equal(session.worker, null);
    assert.equal(session.aborted, "user_stop");
    assert.equal(session.workOrderHasReport, false, "the late report is discarded");
    assert.equal(coordinator.bridge.forSession(key).length, 0, "no pending bridge entries left after the abort");
    const events = store.listEvents(session.taskId, 50).map((event) => event.type);
    assert.equal(events.includes("report/submitted"), false);
    assert.equal(store.listReceipts(session.taskId, 50).some((receipt) => receipt.kind === "worker_report"), false);
  } finally {
    coordinator.close();
    store.close();
  }
});

test("advanceWorker: abort during worker.step that resolves with tool calls hangs no bridge entries", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const key = "abort-during-worker-tools";
  let coordinator;
  const llm = async (request) => {
    if (request.route.modelId === "worker-model") {
      coordinator.abortSession(key, "user_stop");
      const content = [toolUse("Read", { path: "x.mjs" }, "r1")];
      return {
        message: { content },
        content,
        text: "",
        toolUses: content,
        usage: { input_tokens: 1, output_tokens: 1 },
        stopReason: "tool_use",
        durationMs: 1,
      };
    }
    const content = [toolUse("fusion_delegate", { goal: "g", brief: "b", requirements: ["修好 rpc 重连"] }, "d1")];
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
  coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
  });
  try {
    const res = fakeRes();
    const result = await coordinator.handleTurn({ parsed: directParsed("修好 rpc 重连"), res, sessionKey: key });
    assert.equal(result.status, 499);
    assert.equal(coordinator.bridge.forSession(key).length, 0, "aborted tool calls must not be registered in the bridge");
    assert.equal(streamedToolUse(res, "Read"), undefined);
    const session = coordinator.sessions.get(key);
    assert.equal(store.listReceipts(session.taskId, 50).some((receipt) => receipt.kind === "worker_tools"), false);
  } finally {
    coordinator.close();
    store.close();
  }
});

test("advanceWorker: clearing session.worker right after worker.step returns aborts without a TypeError", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const key = "clear-worker-after-step";
  const llm = scriptedLlm([
    delegate("d1", "修好 rpc 重连"),
    workerToolCall("Read", "r1"),
    submit("s1", "改好了"),
  ]);
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
  });
  try {
    const parsed1 = directParsed("修好 rpc 重连");
    const res1 = fakeRes();
    const turn1 = await coordinator.handleTurn({ parsed: parsed1, res: res1, sessionKey: key });
    assert.equal(turn1.status, 200);
    const injected = streamedToolUse(res1, "Read");
    assert.ok(injected);
    const session = coordinator.sessions.get(key);
    const worker = session.worker;
    const originalStep = worker.step.bind(worker);
    worker.step = async (signal) => {
      const outcome = await originalStep(signal);
      // session.worker is cleared between step's resolution and advanceWorker
      // reading it again (e.g. an abort racing the continuation).
      session.worker = null;
      return outcome;
    };
    const parsed2 = {
      ...parsed1,
      messages: [
        ...parsed1.messages,
        { role: "assistant", content: [toolUse("Read", { path: "x" }, injected.id)] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: injected.id, content: "ok" }] },
      ],
    };
    const res2 = fakeRes();
    const turn2 = await coordinator.handleTurn({ parsed: parsed2, res: res2, sessionKey: key });
    assert.equal(turn2.status, 499);
    assert.equal(turn2.aborted, true);
    assert.equal(session.worker, null);
    assert.equal(session.workOrderHasReport, false);
    assert.equal(coordinator.bridge.forSession(key).length, 0);
    const events = store.listEvents(session.taskId, 50).map((event) => event.type);
    assert.equal(events.includes("report/submitted"), false);
    assert.equal(llm.calls.filter((call) => call.model === "lead-model").length, 1, "no Lead call after the aborted continuation");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("session map: a REVIEWING session whose Worker already reported is evictable by TTL; an unreported Worker is not", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  let clock = 1000;
  const lines = [];
  const llm = scriptedLlm([
    delegate("d1", "修好 rpc 重连"),
    submit("s1", "第一次"),
    answer("完成"),
    delegate("w1", "补上测试"),
    workerToolCall("Read", "r1"),
  ]);
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
    config: { sessionTtlMs: 5000 },
    now: () => clock,
    log: (line) => lines.push(line),
  });
  try {
    const reported = await coordinator.handleTurn({ parsed: directParsed("修好 rpc 重连"), res: fakeRes(), sessionKey: "ttl-review" });
    assert.equal(reported.status, 200);
    const reviewSession = coordinator.sessions.get("ttl-review");
    assert.ok(reviewSession.worker, "the reported Worker lingers for rework");
    assert.equal(reviewSession.workOrderHasReport, true);
    assert.equal(store.listTasks(1)[0].phase, "REVIEWING");

    clock = 1500;
    const running = await coordinator.handleTurn({ parsed: directParsed("补上测试"), res: fakeRes(), sessionKey: "ttl-worker" });
    assert.equal(running.status, 200);
    const workerSession = coordinator.sessions.get("ttl-worker");
    assert.ok(workerSession.worker);
    assert.equal(workerSession.workOrderHasReport, false, "the Worker has not submitted its report yet");
    assert.equal(coordinator.bridge.forSession("ttl-worker").length, 1);

    clock = 8000;
    assert.equal(coordinator.session("ttl-review"), null, "idle REVIEWING session evicted despite its lingering Worker");
    assert.equal(coordinator.sessions.has("ttl-review"), false);
    assert.equal(coordinator.sessions.has("ttl-worker"), true, "unreported Worker session stays protected");
    assert.equal(coordinator.bridge.forSession("ttl-worker").length, 1);
    assert.ok(lines.some((line) => line.startsWith("session evicted (session_ttl): ttl-review")));
  } finally {
    coordinator.close();
    store.close();
  }
});

test("session map: maxSessions evicts a REVIEWING session by LRU but keeps an unreported Worker session", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  let clock = 1000;
  const lines = [];
  const llm = scriptedLlm([
    delegate("d1", "修好 rpc 重连"),
    submit("s1", "第一次"),
    answer("完成"),
    delegate("w1", "补上测试"),
    workerToolCall("Read", "r1"),
    answer("好的"),
  ]);
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
    config: { maxSessions: 2 },
    now: () => clock,
    log: (line) => lines.push(line),
  });
  try {
    assert.equal(
      (await coordinator.handleTurn({ parsed: directParsed("修好 rpc 重连"), res: fakeRes(), sessionKey: "lru-review" })).status,
      200,
    );
    assert.equal(store.listTasks(1)[0].phase, "REVIEWING");
    clock = 2000;
    assert.equal(
      (await coordinator.handleTurn({ parsed: directParsed("补上测试"), res: fakeRes(), sessionKey: "lru-worker" })).status,
      200,
    );
    assert.equal(coordinator.sessions.get("lru-worker").workOrderHasReport, false);
    assert.equal(coordinator.sessions.size, 2);

    clock = 3000;
    assert.equal(
      (await coordinator.handleTurn({ parsed: directParsed("好的"), res: fakeRes(), sessionKey: "lru-plain" })).status,
      200,
    );
    assert.equal(coordinator.sessions.size, 2);
    assert.equal(coordinator.sessions.has("lru-review"), false, "the older REVIEWING session was evicted");
    assert.equal(coordinator.sessions.has("lru-worker"), true, "the unreported Worker session was not evicted");
    assert.equal(coordinator.sessions.has("lru-plain"), true);
    assert.equal(coordinator.bridge.forSession("lru-worker").length, 1);
    assert.ok(lines.some((line) => line.startsWith("session evicted (session_lru): lru-review")));
  } finally {
    coordinator.close();
    store.close();
  }
});

test("hot path telemetry: throwing recordReceipt/recordWorkerCall is logged once and never fails the step", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const originalReceipt = store.recordReceipt.bind(store);
  const failedKinds = [];
  store.recordReceipt = (receipt) => {
    if (receipt?.kind === "worker_tools" || receipt?.kind === "worker_report") {
      failedKinds.push(receipt.kind);
      throw new Error(`${receipt.kind} boom`);
    }
    return originalReceipt(receipt);
  };
  store.recordWorkerCall = () => {
    throw new Error("worker call boom");
  };
  const lines = [];
  const llm = scriptedLlm([
    delegate("d1", "修好 rpc 重连"),
    workerToolCall("Read", "r1"),
    submit("s1", "改好了"),
    answer("已完成"),
  ]);
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
    log: (line) => lines.push(line),
  });
  try {
    const parsed1 = directParsed("修好 rpc 重连");
    const res1 = fakeRes();
    const turn1 = await coordinator.handleTurn({ parsed: parsed1, res: res1, sessionKey: "best-effort-hot" });
    assert.equal(turn1.status, 200);
    const injected = streamedToolUse(res1, "Read");
    assert.ok(injected, "the Worker's tool call is still emitted when telemetry writes throw");
    const parsed2 = {
      ...parsed1,
      messages: [
        ...parsed1.messages,
        { role: "assistant", content: [toolUse("Read", { path: "x" }, injected.id)] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: injected.id, content: "ok" }] },
      ],
    };
    const turn2 = await coordinator.handleTurn({ parsed: parsed2, res: fakeRes(), sessionKey: "best-effort-hot" });
    assert.equal(turn2.status, 200);
    assert.deepEqual(failedKinds, ["worker_tools", "worker_report"]);
    assert.equal(lines.filter((line) => /receipt failed/.test(line)).length, 2, "one log line per failed receipt");
    assert.ok(lines.some((line) => /worker call record failed/.test(line)), "worker call telemetry failure is logged");
    const task = store.listTasks(1)[0];
    assert.equal(task.phase, "REVIEWING");
    assert.equal(task.state.candidateReport?.summary, "改好了");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("advanceWorker: duplicate call objects in one tools outcome get distinct step numbers", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const key = "duplicate-call-steps";
  const llm = scriptedLlm([delegate("d1", "修好 rpc 重连"), workerToolCall("Read", "r1")]);
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
  });
  try {
    const parsed1 = directParsed("修好 rpc 重连");
    const res1 = fakeRes();
    const turn1 = await coordinator.handleTurn({ parsed: parsed1, res: res1, sessionKey: key });
    assert.equal(turn1.status, 200);
    const injected = streamedToolUse(res1, "Read");
    assert.ok(injected);
    const session = coordinator.sessions.get(key);
    const duplicate = { workerToolUseId: "toolu_dup", name: "Read", input: { path: "x.mjs" } };
    session.worker = {
      ingest() {},
      async step() {
        return { kind: "tools", calls: [duplicate, duplicate], text: "" };
      },
      info() {
        return { steps: 0 };
      },
      abort() {},
    };
    const parsed2 = {
      ...parsed1,
      messages: [
        ...parsed1.messages,
        { role: "assistant", content: [toolUse("Read", { path: "x" }, injected.id)] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: injected.id, content: "ok" }] },
      ],
    };
    const res2 = fakeRes();
    const turn2 = await coordinator.handleTurn({ parsed: parsed2, res: res2, sessionKey: key });
    assert.equal(turn2.status, 200);
    const entries = coordinator.bridge.forSession(key, "worker");
    assert.equal(entries.length, 2);
    assert.deepEqual(entries.map((entry) => entry.step).sort((a, b) => a - b), [1, 2]);
  } finally {
    coordinator.close();
    store.close();
  }
});

test("rework after abort rebuilds the Worker from the persisted work order", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const key = "rework-after-abort";
  const llm = scriptedLlm([
    delegate("d1", "修好 rpc 重连"),
    submit("s1", "第一次"),
    answer("完成"),
    {
      model: "lead-model",
      content: [
        toolUse(
          "fusion_delegate",
          { goal: "g", brief: "b", requirements: ["修好 rpc 重连"], mode: "text", reworkFeedback: "补上退避测试" },
          "d2",
        ),
      ],
    },
    submit("s2", "第二次"),
    answer("返工完成"),
  ]);
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
  });
  try {
    const parsed1 = directParsed("修好 rpc 重连");
    const first = await coordinator.handleTurn({ parsed: parsed1, res: fakeRes(), sessionKey: key });
    assert.equal(first.status, 200);
    const session = coordinator.sessions.get(key);
    const oldWorker = session.worker;
    assert.ok(oldWorker);
    assert.equal(session.workOrderHasReport, true);
    assert.equal(store.listTasks(1)[0].phase, "REVIEWING");

    coordinator.abortSession(key, "user_stop");
    assert.equal(session.worker, null, "abort clears the live Worker");
    assert.equal(oldWorker.info().aborted, "user_stop");
    assert.equal(session.workOrderHasReport, true);
    assert.equal(store.listTasks(1)[0].phase, "PAUSED");
    assert.ok(store.listTasks(1)[0].state.currentWorkOrder, "the work order stays persisted");

    // Continue the same session's Lead transcript (a lead tool_result
    // continuation does not start a fresh task) with a rework request.
    coordinator.bridge.register({ id: "toolu_resume_lead", owner: "lead", sessionKey: key, name: "Read" });
    const parsed2 = {
      model: "auto",
      stream: true,
      tools: CLIENT_TOOLS,
      messages: [
        { role: "user", content: [{ type: "text", text: "修好 rpc 重连" }] },
        { role: "assistant", content: [toolUse("Read", { path: "x" }, "toolu_resume_lead")] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_resume_lead", content: "ok" }] },
      ],
    };
    const res2 = fakeRes();
    const second = await coordinator.handleTurn({ parsed: parsed2, res: res2, sessionKey: key });
    assert.equal(second.status, 200);
    const rebuilt = session.worker;
    assert.ok(rebuilt, "the Worker was rebuilt on the persisted work order");
    assert.notEqual(rebuilt, oldWorker);
    const state = store.listTasks(1)[0];
    assert.equal(state.state.reworkRounds, 1);
    assert.equal(state.phase, "REVIEWING");
    assert.ok(store.listEvents(state.taskId, 50).some((event) => event.type === "work-order/reworked"));
    const workerCalls = llm.calls.filter((call) => call.model === "worker-model");
    assert.equal(workerCalls.length, 2, "first run + one rebuilt rework run");
    assert.match(workerCalls[1].messages[0].content, /补上退避测试/, "the rework feedback is the rebuilt Worker's stage brief");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("rework without a persisted work order returns a clear error instead of a null dereference", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const key = "rework-without-order";
  const llm = scriptedLlm([
    {
      model: "lead-model",
      content: [
        toolUse(
          "fusion_delegate",
          { goal: "g", brief: "b", requirements: ["请重做"], mode: "text", reworkFeedback: "补上测试" },
          "d1",
        ),
      ],
    },
    answer("好的"),
  ]);
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
  });
  try {
    const turn = await coordinator.handleTurn({ parsed: directParsed("请重做"), res: fakeRes(), sessionKey: key });
    assert.equal(turn.status, 200);
    assert.equal(llm.calls.filter((call) => call.model === "worker-model").length, 0, "no Worker was created");
    const session = coordinator.sessions.get(key);
    assert.equal(session.worker, null);
    assert.equal(store.listEvents(session.taskId, 50).some((event) => event.type.startsWith("work-order/")), false);
    const secondLead = llm.calls.filter((call) => call.model === "lead-model")[1];
    assert.ok(secondLead, "the Lead got the tool_result error back");
    const blocks = secondLead.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []));
    const errorResult = blocks.find((block) => block.type === "tool_result" && block.tool_use_id === "d1");
    assert.ok(errorResult);
    assert.equal(errorResult.is_error, true);
    assert.match(errorResult.content, /没有可返工的工单/);
  } finally {
    coordinator.close();
    store.close();
  }
});

test("orphan recovery on a clean transcript leaves parsed.messages untouched and keeps the hint out of session.texts", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const llm = scriptedLlm([answer("降级后继续")]);
  const coordinator = createCoordinator({ store, leadRoute: LEAD_ROUTE, callLlm: llm });
  try {
    const originalContent = [
      { type: "text", text: "新的请求" },
      { type: "tool_result", tool_use_id: "toolu_unknown_clean_1", content: "孤立的旧结果" },
    ];
    const originalMessage = { role: "user", content: originalContent };
    const messages = [originalMessage];
    const snapshot = structuredClone(messages);
    const turn = await coordinator.handleTurn({
      parsed: { model: "auto", stream: false, messages, tools: CLIENT_TOOLS },
      res: fakeRes(),
      sessionKey: "clean-orphan",
    });
    assert.equal(turn.status, 200);
    // The caller's clean transcript is untouched at every level (no CoW leak).
    assert.equal(messages.length, 1, "setLeadMessages must not share the outer array with parsed.messages");
    assert.equal(messages[0], originalMessage);
    assert.equal(messages[0].content, originalContent);
    assert.deepEqual(messages, snapshot, "outer array, message object and content array all keep their bytes");
    assert.doesNotMatch(JSON.stringify(messages), /上一回合的执行状态已丢失/);
    // The hint lives only in the session's internal copy, via copy-on-write.
    const session = coordinator.session("clean-orphan");
    assert.notEqual(session.leadMessages, messages);
    assert.notEqual(session.leadMessages[0], originalMessage);
    assert.notEqual(session.leadMessages[0].content, originalContent);
    const hints = session.leadMessages
      .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
      .filter((block) => block.type === "text" && /上一回合的执行状态已丢失/.test(block.text ?? ""));
    assert.equal(hints.length, 1);
    assert.equal(session.leadMessages.at(-1).content.at(-1), hints[0]);
    assert.deepEqual(session.texts, ["新的请求"], "the hint must not leak into the client's own words");
    assert.equal(JSON.stringify(llm.calls[0].messages).includes("上一回合的执行状态已丢失"), true, "the Lead still receives the hint");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("fresh turn with a Lead client tool call never grows parsed.messages on appendLeadMessage", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const llm = scriptedLlm([
    { model: "lead-model", content: [toolUse("Read", { path: "a.mjs" }, "toolu_lead_clean_1")] },
  ]);
  const coordinator = createCoordinator({ store, leadRoute: LEAD_ROUTE, callLlm: llm });
  try {
    const originalContent = [{ type: "text", text: "读文件" }];
    const originalMessage = { role: "user", content: originalContent };
    const messages = [originalMessage];
    const snapshot = structuredClone(messages);
    const turn = await coordinator.handleTurn({
      parsed: { model: "auto", stream: false, messages, tools: CLIENT_TOOLS },
      res: fakeRes(),
      sessionKey: "clean-tool-turn",
    });
    assert.equal(turn.status, 200);
    assert.equal(messages.length, 1, "appendLeadMessage must not push into parsed.messages");
    assert.equal(messages[0], originalMessage);
    assert.equal(messages[0].content, originalContent);
    assert.deepEqual(messages, snapshot);
    const session = coordinator.session("clean-tool-turn");
    assert.notEqual(session.leadMessages, messages);
    assert.equal(session.leadMessages.length, 2, "the session transcript received the Lead tool_use message");
    assert.equal(session.leadMessages[0], originalMessage, "untouched messages still share their reference");
    assert.equal(session.leadMessages[1].role, "assistant");
    assert.equal(session.leadMessages[1].content[0].id, "toolu_lead_clean_1");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("advanceWorker: an incomplete Worker outcome carries its last text into the Lead's needs-decision content", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const llm = scriptedLlm([
    { model: "lead-model", content: [toolUse("fusion_delegate", { goal: "g", brief: "b", mode: "text" }, "d1")] },
    { model: "worker-model", content: [{ type: "text", text: "我把方案的前半部分写完了，后半部分被截断…" }] },
    { model: "lead-model", content: [{ type: "text", text: "收尾回答" }] },
  ]);
  const coordinator = createCoordinator({ store, leadRoute: LEAD_ROUTE, workerRoute: WORKER_ROUTE, callLlm: llm, prompts: loadPrompts() });
  try {
    const turn = await coordinator.handleTurn({ parsed: directParsed("随便写点什么"), res: fakeRes(), sessionKey: "incomplete-text" });
    assert.equal(turn.status, 200);
    const state = store.listTasks(1)[0];
    assert.equal(store.loadState(state.taskId).phase, "PAUSED");
    // The Lead's next request must see the Worker's truncated text, not just
    // the bare reasonCode: the discarded text was the whole point of the
    // blind-eval failure (Lead narrates instead of delivering).
    const nextLead = llm.calls.filter((call) => call.model === "lead-model")[1];
    assert.ok(nextLead, "the Lead drove another step");
    const results = nextLead.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []));
    const decision = results.find((block) => block.type === "tool_result" && block.tool_use_id === "d1");
    assert.ok(decision);
    const payload = JSON.parse(decision.content);
    assert.equal(payload.status, "needs-decision");
    assert.equal(payload.reasonCode, "WORKFLOW_INCOMPLETE");
    assert.match(payload.reason, /我把方案的前半部分写完了/);
    // end_turn (not max_tokens): the wording must not claim a truncation that
    // the upstream never signalled.
    assert.match(payload.reason, /上游未标记截断/);
    assert.doesNotMatch(payload.reason, /可能被截断/);
  } finally {
    coordinator.close();
    store.close();
  }
});

test("path gate: an implement worker writing outside allowedPaths is rejected whole-step and fused after three tries", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const writes = [
    [toolUse("Write", { path: "other/evil.mjs", content: "x" }, "w1")],
    [toolUse("Edit", { path: "elsewhere/also-outside.mjs" }, "w2")],
    [toolUse("Write", { path: "again/outside.mjs" }, "w3")],
  ];
  const llm = scriptedLlm([
    {
      model: "lead-model",
      content: [toolUse("fusion_delegate", { goal: "g", brief: "b", requirements: ["只改 src"], allowedPaths: ["src"], mode: "implement" }, "d1")],
    },
    { model: "worker-model", content: writes[0] },
    { model: "worker-model", content: writes[1] },
    { model: "worker-model", content: writes[2] },
    { model: "lead-model", content: [{ type: "text", text: "收到结果。" }] },
  ]);
  const coordinator = createCoordinator({ store, leadRoute: LEAD_ROUTE, workerRoute: WORKER_ROUTE, callLlm: llm, prompts: loadPrompts() });
  try {
    const turn = await coordinator.handleTurn({ parsed: directParsed("只改 src 里的文件"), res: fakeRes(), sessionKey: "path-gate-1" });
    assert.equal(turn.status, 200);
    // Three consecutive violations -> the breaker ends the delegation in the
    // same turn (the fourth attempt never runs, mirroring Swarm).
    const state = store.listTasks(1)[0];
    const taskState = store.loadState(state.taskId);
    assert.equal(taskState.phase, "PAUSED", "the breaker ended the delegation");
    assert.match(String(taskState.abortReason ?? ""), /path_gate_violation/, "the pause reason names the gate");
    const workerModels = llm.calls.filter((call) => call.model === "worker-model").length;
    assert.equal(workerModels, 3, "three rejected steps, then fused");
    // The Lead's tool_result explains the rejection with the offending path.
    const nextLead = llm.calls.filter((call) => call.model === "lead-model")[1];
    const results = nextLead.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []));
    const decision = results.find((block) => block.type === "tool_result" && block.tool_use_id === "d1");
    assert.ok(decision, "the Lead got the fused gate result");
    assert.match(decision.content, /路径门/);
    assert.match(decision.content, /again\/outside\.mjs/);
  } finally {
    coordinator.close();
    store.close();
  }
});

test("path gate: the rejection counter resets when the Worker is rebuilt for a rework", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const llm = scriptedLlm([
    {
      model: "lead-model",
      content: [toolUse("fusion_delegate", { goal: "g", brief: "b", requirements: ["只改 src"], allowedPaths: ["src"], mode: "implement" }, "d1")],
    },
    { model: "worker-model", content: [toolUse("Write", { path: "other/evil.mjs", content: "x" }, "w1")] },
    { model: "worker-model", content: [toolUse("Write", { path: "also/outside.mjs", content: "x" }, "w2")] },
    { model: "worker-model", content: [toolUse("fusion_submit_result", { summary: "第一次", status: "completed", unresolved: [] }, "s1")] },
    { model: "lead-model", content: [toolUse("fusion_delegate", { reworkFeedback: "返工重写" }, "d2")] },
    { model: "worker-model", content: [toolUse("Write", { path: "again/outside.mjs", content: "x" }, "w3")] },
    { model: "worker-model", content: [toolUse("fusion_submit_result", { summary: "第二次", status: "completed", unresolved: [] }, "s2")] },
    { model: "lead-model", content: [{ type: "text", text: "收尾。" }] },
  ]);
  const coordinator = createCoordinator({ store, leadRoute: LEAD_ROUTE, workerRoute: WORKER_ROUTE, callLlm: llm, prompts: loadPrompts() });
  try {
    const turn = await coordinator.handleTurn({ parsed: directParsed("只改 src 里的文件"), res: fakeRes(), sessionKey: "{{SECRET_d3jdo6j9}}" });
    assert.equal(turn.status, 200);
    // Two rejections in the first delegation, one more after the rework: the
    // streak must RESTART with the rebuilt Worker (the swarm.mjs:1483 twin),
    // so the third rejection is attempt 1 again, never a fuse.
    const workerCalls = llm.calls.filter((call) => call.model === "worker-model");
    assert.equal(workerCalls.length, 5, "the rebuilt Worker survived its first rejection and reported");
    const state = store.listTasks(1)[0];
    const taskState = store.loadState(state.taskId);
    assert.notEqual(taskState.phase, "PAUSED", "no fuse: the rework restarted the streak");
    assert.doesNotMatch(String(taskState.abortReason ?? ""), /path_gate_violation/);
    assert.match(JSON.stringify(workerCalls[4].messages), /路径门拒绝/, "the rebuilt Worker was told its write was rejected");
    const rejects = store.listReceipts(state.taskId, 50).filter((receipt) => receipt.kind === "worker_path_rejected");
    assert.equal(rejects.length, 3);
    assert.equal(rejects[0].payload.attempts, 1, "the post-rework rejection counts from 1 again");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("path gate: in-scope writes pass and an empty allowedPaths work order sets no gate", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  // allowedPaths omitted entirely (like a text order): the gate must stay off.
  const llm = scriptedLlm([
    { model: "lead-model", content: [toolUse("fusion_delegate", { goal: "g", brief: "b", requirements: ["写一个新文件"], mode: "implement" }, "d1")] },
    { model: "worker-model", content: [toolUse("Write", { path: "anywhere/okay.mjs" }, "w1")] },
    { model: "lead-model", content: [{ type: "text", text: "收到。" }] },
  ]);
  const coordinator = createCoordinator({ store, leadRoute: LEAD_ROUTE, workerRoute: WORKER_ROUTE, callLlm: llm, prompts: loadPrompts() });
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({ parsed: directParsed("写一个新文件"), res, sessionKey: "{{SECRET_t8jq5o63}}" });
    assert.equal(turn.status, 200);
    // The Write call is forwarded to the client (suspended turn).
    const blocks = streamedToolUse(res, "Write");
    assert.ok(blocks, "an in-scope write (empty allowedPaths) reaches the client");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("path gate: explore workers get write tools removed from their face", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const llm = scriptedLlm([
    { model: "lead-model", content: [toolUse("fusion_delegate", { goal: "g", brief: "b", requirements: ["只读代码不改动"], mode: "explore" }, "d1")] },
    { model: "worker-model", content: [{ type: "text", text: "探索结果" }] },
    { model: "lead-model", content: [{ type: "text", text: "好的。" }] },
  ]);
  const coordinator = createCoordinator({ store, leadRoute: LEAD_ROUTE, workerRoute: WORKER_ROUTE, callLlm: llm, prompts: loadPrompts() });
  try {
    const res = fakeRes();
    await coordinator.handleTurn({ parsed: directParsed("只读代码不改动"), res, sessionKey: "{{SECRET_z3b90l6s}}" });
    const workerCall = llm.calls.find((call) => call.model === "worker-model");
    const names = workerCall.tools.map((tool) => tool.name);
    assert.equal(names.includes("Write"), false, "explore face has no write tool");
    assert.equal(names.includes("Read"), true, "explore face keeps read tools");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("DIRECT finish: the Lead's tool result no longer carries verification:\"unverified\"", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const llm = scriptedLlm([
    { model: "lead-model", content: [toolUse("fusion_finish_direct", { reason: "纯问答，直接回答" }, "f1")] },
    { model: "lead-model", content: [{ type: "text", text: "这是答案。" }] },
  ]);
  const coordinator = createCoordinator({ store, leadRoute: LEAD_ROUTE, workerRoute: WORKER_ROUTE, callLlm: llm, prompts: loadPrompts() });
  try {
    const turn = await coordinator.handleTurn({ parsed: directParsed("一个纯问答"), res: fakeRes(), sessionKey: "{{SECRET_bkz3scw9}}" });
    assert.equal(turn.status, 200);
    const task = store.listTasks(1)[0];
    // The audit record keeps the honest unverified marker.
    const completed = store.listEvents(task.taskId, 50).find((event) => event.type === "task/completed");
    assert.equal(completed.payload.verification, "unverified");
    // But the tool_result the Lead reads has no verification semantics at all:
    // a pure-QA turn must not teach the model the word "unverified".
    const finishCall = llm.calls[1];
    const results = finishCall.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []));
    const decision = results.find((block) => block.type === "tool_result" && block.tool_use_id === "f1");
    const payload = JSON.parse(decision.content);
    assert.equal(payload.status, "completed");
    assert.equal("verification" in payload, false, "no verification field on the DIRECT result");
    assert.equal(JSON.stringify(payload).includes("unverified"), false);
  } finally {
    coordinator.close();
    store.close();
  }
});

test("accept note for unverified verification speaks the user-facing wording, not the orchestration word alone", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const llm = scriptedLlm([
    { model: "lead-model", content: [toolUse("fusion_delegate", { goal: "g", brief: "b", requirements: ["修好 rpc 重连"], mode: "text" }, "d1")] },
    { model: "worker-model", content: [toolUse("fusion_submit_result", { summary: "第一次", status: "completed", unresolved: [] }, "s1")] },
    { model: "lead-model", content: [toolUse("fusion_finish_direct", { reason: "核对了改动与报告一致；本工单没有冻结检查也没有 shell 工具，未运行自动测试", requirements: [{ index: 1, met: true, evidence: "worker 报告与改动说明一致，src/rpc.mjs 已更新" }] }, "f1")] },
    { model: "lead-model", content: [{ type: "text", text: "完成。" }] },
  ]);
  const coordinator = createCoordinator({ store, leadRoute: LEAD_ROUTE, workerRoute: WORKER_ROUTE, callLlm: llm, prompts: loadPrompts() });
  try {
    const turn = await coordinator.handleTurn({ parsed: directParsed("修好 rpc 重连"), res: fakeRes(), sessionKey: "{{SECRET_9v0yswkb}}" });
    assert.equal(turn.status, 200);
    const finishCall = llm.calls.filter((call) => call.model === "lead-model")[1];
    const results = finishCall.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []));
    const decision = results.find((block) => block.type === "tool_result" && block.tool_use_id === "f1");
    const payload = JSON.parse(decision.content);
    assert.equal(payload.verification, "unverified", "the structured field stays for the Lead");
    assert.match(payload.note, /用户的语言/);
    assert.match(payload.note, /不要复述内部记录/);
    assert.doesNotMatch(payload.note, /编排词汇/);
    assert.doesNotMatch(payload.note, /verification/);
    assert.match(payload.note, /不要声称测试通过/);
  } finally {
    coordinator.close();
    store.close();
  }
});

test("lead step limit: the pause text the user sees is free of orchestration vocabulary, the Lead keeps the guidance", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  // A lead that always mixes a fusion tool with a client tool burns every step
  // (the E17 deadlock path) and lands on the step-limit branch.
  const llm = scriptedLlm(
    Array.from({ length: 9 }, () => ({
      model: "lead-model",
      content: [toolUse("fusion_read_state", {}, "toolu_limit_s"), toolUse("Read", { path: "x" }, "toolu_limit_r")],
    })),
  );
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
    config: { maxLeadSteps: 2 },
  });
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({ parsed: directParsed("循环"), res, sessionKey: "{{SECRET_bk5y8d2j}}" });
    assert.equal(turn.status, 200);
    const text = streamedText(res);
    // User-visible: the pause fact, no tool names, no config knobs, no [weave].
    assert.match(text, /本轮处理在内部步骤达到上限后暂停/);
    assert.doesNotMatch(text, /fusion_read_state/);
    assert.doesNotMatch(text, /\[weave\]/);
    assert.doesNotMatch(text, /组合配置/);
    // The Lead's transcript keeps the operational guidance for the next turn.
    const guidance = llm.calls
      .flatMap((call) => call.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : [])))
      .filter((block) => block.type === "text" && String(block.text).includes("步上限"));
    assert.ok(guidance.length, "the Lead transcript carries the step-limit guidance");
    assert.match(guidance[0].text, /fusion_read_state 查看状态后继续/);
    const task = store.listTasks(1)[0];
    assert.equal(store.loadState(task.taskId).phase, "PAUSED");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("worker-provider-error: a text order authorizes the Lead to finish directly and the guidance lands on the Lead face", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const boom = Object.assign(new Error("返回 HTTP 429"), { code: "llm_upstream_status", details: { status: 429 } });
  const leadScripts = [
    { model: "lead-model", content: [toolUse("fusion_delegate", { goal: "g", brief: "把用户要的总结写出来", requirements: ["修好 rpc 重连"], mode: "text" }, "d1")] },
    { model: "lead-model", content: [{ type: "text", text: "工人暂不可用，本次由我直接完成。以下是总结……" }] },
  ];
  const workerCall = { model: "worker-model", content: [] };
  const calls = [];
  const llm = async (request) => {
    calls.push({ model: request.route.modelId, messages: request.messages });
    const scripted = request.route.modelId === "worker-model" ? workerCall : leadScripts.shift();
    if (request.route.modelId === "worker-model") throw boom;
    if (!scripted) throw new Error("script exhausted");
    const content = scripted.content ?? [];
    return { message: { content }, content, text: "", toolUses: content.filter((b) => b.type === "tool_use"), usage: { input_tokens: 10, output_tokens: 5 }, stopReason: "tool_use", durationMs: 1 };
  };
  const coordinator = createCoordinator({ store, leadRoute: LEAD_ROUTE, workerRoute: WORKER_ROUTE, callLlm: llm, prompts: loadPrompts() });
  try {
    const turn = await coordinator.handleTurn({ parsed: directParsed("修好 rpc 重连"), res: fakeRes(), sessionKey: "{{SECRET_4wmpb06j}}" });
    assert.equal(turn.status, 200);
    const task = store.listTasks(1)[0];
    assert.equal(store.loadState(task.taskId).phase, "PAUSED");
    const nextLead = calls.filter((call) => call.model === "lead-model")[1];
    const results = nextLead.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []));
    const decision = results.find((block) => block.type === "tool_result" && block.tool_use_id === "d1");
    const payload = JSON.parse(decision.content);
    assert.equal(payload.status, "needs-decision");
    assert.equal(payload.reasonCode, "worker-provider-error");
    // The next text authorizes the bounded fallback for text orders.
    assert.match(payload.next, /工人暂不可用，本次由我直接完成/);
    // The visible-failure guidance also rides a Lead transcript block so a
    // turn truncation cannot erase it.
    const guidance = results.filter((block) => block.type === "text" && String(block.text).includes("委派未完成"));
    assert.ok(guidance.length, "a [提示] block names the unfinished delegation");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("worker-provider-error: an implement order keeps the no-fallback contract", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const boom = Object.assign(new Error("返回 HTTP 429"), { code: "llm_upstream_status", details: { status: 429 } });
  const leadScripts2 = [
    { model: "lead-model", content: [toolUse("fusion_delegate", { goal: "g", brief: "b", requirements: ["修好 rpc 重连"], mode: "implement" }, "d1")] },
    { model: "lead-model", content: [{ type: "text", text: "工人调用失败，等待用户决定。" }] },
  ];
  const llm2 = async (request) => {
    realCalls2.push({ model: request.route.modelId, messages: request.messages });
    if (request.route.modelId === "worker-model") throw boom;
    const scripted = leadScripts2.shift();
    if (!scripted) throw new Error("script exhausted");
    const content = scripted.content ?? [];
    return { message: { content }, content, text: "", toolUses: content.filter((b) => b.type === "tool_use"), usage: { input_tokens: 10, output_tokens: 5 }, stopReason: "tool_use", durationMs: 1 };
  };
  llm2.calls = [];
  const realCalls2 = llm2.calls;
  const coordinator = createCoordinator({ store, leadRoute: LEAD_ROUTE, workerRoute: WORKER_ROUTE, callLlm: llm2, prompts: loadPrompts() });
  try {
    const turn = await coordinator.handleTurn({ parsed: directParsed("修好 rpc 重连"), res: fakeRes(), sessionKey: "{{SECRET_8zmfhq73}}" });
    assert.equal(turn.status, 200);
    const nextLead = realCalls2.filter((call) => call.model === "lead-model")[1];
    const results = nextLead.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []));
    const decision = results.find((block) => block.type === "tool_result" && block.tool_use_id === "d1");
    const payload = JSON.parse(decision.content);
    assert.doesNotMatch(payload.next, /由我直接完成/, "implement orders keep Worker-only delivery");
    assert.match(payload.next, /最终答复必须可见地说明哪里没完成与原因/);
  } finally {
    coordinator.close();
    store.close();
  }
});

function jsonSink() {
  const res = fakeRes();
  res.end = function end(chunk) {
    if (chunk !== undefined && chunk !== null) this.chunks.push(String(chunk));
    this.writableEnded = true;
  };
  return res;
}

test("non-streaming Fusion answers keep only the final text: a fusion_* step's narration is not glued into the answer", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const llm = scriptedLlm([
    {
      model: "lead-model",
      content: [
        { type: "text", text: "我先看一下当前任务状态，再决定怎么回答。" },
        toolUse("fusion_read_state", {}, "s1"),
      ],
    },
    { model: "lead-model", content: [{ type: "text", text: "最终答案：42。" }] },
  ]);
  const coordinator = createCoordinator({ store, leadRoute: LEAD_ROUTE, workerRoute: WORKER_ROUTE, callLlm: llm, prompts: loadPrompts() });
  try {
    const res = jsonSink();
    const turn = await coordinator.handleTurn({
      parsed: { ...directParsed("答案是什么？"), stream: false },
      res,
      sessionKey: "non-stream-final-text",
    });
    assert.equal(turn.status, 200);
    const payload = JSON.parse(res.body);
    assert.deepEqual(payload.content, [{ type: "text", text: "最终答案：42。" }]);
    assert.equal(res.body.includes("我先看一下当前任务状态"), false, "the orchestration step's narration stays out of the answer");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("non-streaming Fusion: a direct pure-text step is still the whole answer", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const llm = scriptedLlm([{ model: "lead-model", content: [{ type: "text", text: "直接回答。" }] }]);
  const coordinator = createCoordinator({ store, leadRoute: LEAD_ROUTE, workerRoute: WORKER_ROUTE, callLlm: llm, prompts: loadPrompts() });
  try {
    const res = jsonSink();
    const turn = await coordinator.handleTurn({
      parsed: { ...directParsed("你好"), stream: false },
      res,
      sessionKey: "non-stream-direct-text",
    });
    assert.equal(turn.status, 200);
    const payload = JSON.parse(res.body);
    assert.deepEqual(payload.content, [{ type: "text", text: "直接回答。" }]);
  } finally {
    coordinator.close();
    store.close();
  }
});

test("advanceWorker: a max_tokens incomplete Worker is labelled truncated exactly, logged, and its receipt carries truncated", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const logs = [];
  const llm = scriptedLlm([
    { model: "lead-model", content: [toolUse("fusion_delegate", { goal: "g", brief: "b", mode: "text" }, "d1")] },
    { model: "worker-model", content: [{ type: "text", text: "写到一半被截断的正文" }], stopReason: "max_tokens" },
    { model: "lead-model", content: [{ type: "text", text: "收尾回答" }] },
  ]);
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
    log: (line) => logs.push(line),
  });
  try {
    const turn = await coordinator.handleTurn({ parsed: directParsed("写长文"), res: fakeRes(), sessionKey: "incomplete-max-tokens" });
    assert.equal(turn.status, 200);
    const task = store.listTasks(1)[0];
    const nextLead = llm.calls.filter((call) => call.model === "lead-model")[1];
    const results = nextLead.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []));
    const decision = results.find((block) => block.type === "tool_result" && block.tool_use_id === "d1");
    const payload = JSON.parse(decision.content);
    assert.match(payload.reason, /写到一半被截断的正文/);
    assert.match(payload.reason, /因 max_tokens 被截断/);
    assert.doesNotMatch(payload.reason, /上游未标记截断/);
    assert.ok(logs.some((line) => /truncated=true/.test(line)), "default-visible log records the truncation flag");
    const receipt = store.listReceipts(task.taskId, 50).find((item) => item.kind === "worker_failed");
    assert.ok(receipt, "worker_failed receipt recorded");
    assert.equal(receipt.payload.truncated, true);
  } finally {
    coordinator.close();
    store.close();
  }
});

test("Fusion main reply truncated by max_tokens: client stop_reason, default-visible log and turn receipt agree", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const logs = [];
  const llm = scriptedLlm([{ model: "lead-model", content: [{ type: "text", text: "写满上限的答复" }], stopReason: "max_tokens" }]);
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
    log: (line) => logs.push(line),
  });
  try {
    const res = jsonSink();
    const turn = await coordinator.handleTurn({
      parsed: { ...directParsed("写长一点"), stream: false },
      res,
      sessionKey: "truncated-direct",
    });
    assert.equal(turn.status, 200);
    const payload = JSON.parse(res.body);
    assert.equal(payload.stop_reason, "max_tokens");
    assert.deepEqual(payload.content, [{ type: "text", text: "写满上限的答复" }]);
    assert.ok(logs.some((line) => /lead reply truncated: upstream stopReason=max_tokens/.test(line)));
    const task = store.listTasks(1)[0];
    const turnReceipt = store.listReceipts(task.taskId, 20).find((item) => item.kind === "turn");
    assert.equal(turnReceipt.payload.truncated, true);
  } finally {
    coordinator.close();
    store.close();
  }
});

test("Fusion synthetic step-limit text never carries max_tokens: end_turn stays", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const llm = scriptedLlm(
    Array.from({ length: 4 }, () => ({
      model: "lead-model",
      content: [toolUse("fusion_read_state", {}, "toolu_limit_s"), toolUse("Read", { path: "x" }, "toolu_limit_r")],
      stopReason: "max_tokens",
    })),
  );
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
    config: { maxLeadSteps: 2 },
  });
  try {
    const res = jsonSink();
    const turn = await coordinator.handleTurn({
      parsed: { ...directParsed("循环"), stream: false },
      res,
      sessionKey: "truncated-step-limit",
    });
    assert.equal(turn.status, 200);
    const payload = JSON.parse(res.body);
    assert.equal(payload.stop_reason, "end_turn");
    assert.match(payload.content[0].text, /本轮处理在内部步骤达到上限后暂停/);
  } finally {
    coordinator.close();
    store.close();
  }
});

test("path gate warnings: shell calls and path-less diff writes warn instead of passing silently, and still reach the client", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const logs = [];
  const tools = [
    ...CLIENT_TOOLS,
    { name: "apply_patch", description: "patch", input_schema: { type: "object", properties: { input: { type: "string" } } } },
  ];
  const longPatch = "*** Begin Patch\n" + "x".repeat(400);
  const llm = scriptedLlm([
    {
      model: "lead-model",
      content: [toolUse("fusion_delegate", { goal: "g", brief: "b", requirements: ["只改 src 里的文件"], allowedPaths: ["src"], mode: "implement" }, "d1")],
    },
    {
      model: "worker-model",
      content: [toolUse("Bash", { command: "npm test" }, "w1"), toolUse("apply_patch", { input: longPatch }, "w2")],
    },
    { model: "lead-model", content: [{ type: "text", text: "收尾。" }] },
  ]);
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
    log: (line) => logs.push(line),
  });
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({
      parsed: { ...directParsed("只改 src 里的文件"), tools },
      res,
      sessionKey: "path-warnings",
    });
    assert.equal(turn.status, 200);
    assert.ok(streamedToolUse(res, "Bash"), "shell call still forwarded (warning only)");
    assert.ok(streamedToolUse(res, "apply_patch"), "diff write still forwarded (warning only)");
    const task = store.listTasks(1)[0];
    const receipts = store.listReceipts(task.taskId, 50);
    const shell = receipts.find((receipt) => receipt.kind === "out_of_scope_shell_warning");
    assert.ok(shell, "shell warning receipt recorded");
    assert.deepEqual(shell.payload, { tool: "Bash", command: "npm test", allowedPaths: ["src"] });
    const unguarded = receipts.find((receipt) => receipt.kind === "unguarded_write_warning");
    assert.ok(unguarded, "unguarded write warning receipt recorded");
    assert.equal(unguarded.payload.tool, "apply_patch");
    assert.deepEqual(unguarded.payload.allowedPaths, ["src"]);
    assert.ok(unguarded.payload.input.length <= 201, "input preview is bounded");
    assert.equal(unguarded.payload.input.startsWith('{"input":"*** Begin Patch'), true);
    assert.ok(logs.some((line) => line.includes("shell tool Bash") && line.includes("allowedPaths") && line.includes("relying on client permissions")));
    assert.ok(logs.some((line) => line.includes("unguarded write tool apply_patch") && line.includes("relying on client permissions")));
  } finally {
    coordinator.close();
    store.close();
  }
});
