// gateway/advisor.mjs tests (0.15.0): on-demand internal consultations,
// proactive mid-run and final-delivery reviews, fail-open behavior, budgets,
// truncation/elision, bridge continuation states, abort and session lifecycle.
import test from "node:test";
import assert from "node:assert/strict";

import {
  ADVISOR_WORKFLOW,
  CONSULT_TOOL_NAME,
  CONSULT_TOOL_DEFINITION,
  createAdvisorCoordinator,
  isNoConcerns,
  normalizeAdvisorOptions,
} from "../gateway/advisor.mjs";
import { createGatewayStore } from "../gateway/store.mjs";
import { loadPrompts } from "../gateway/prompts.mjs";
import { fusionError } from "../src/paths.mjs";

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

function textResponse(text, usage = { input_tokens: 10, output_tokens: 5 }, id = "msg_text") {
  const content = [{ type: "text", text }];
  return {
    message: { id, type: "message", role: "assistant", content },
    content,
    text,
    toolUses: [],
    usage,
    stopReason: "end_turn",
    durationMs: 2,
  };
}

function toolResponse(calls, text = "", usage = { input_tokens: 10, output_tokens: 5 }, id = "msg_tool") {
  const toolUses = calls.map((call) => ({
    type: "tool_use",
    id: call.id,
    name: call.name,
    input: call.input ?? {},
  }));
  const content = [...(text ? [{ type: "text", text }] : []), ...toolUses];
  return {
    message: { id, type: "message", role: "assistant", content },
    content,
    text,
    toolUses,
    usage,
    stopReason: "tool_use",
    durationMs: 2,
  };
}

/**
 * Scripted LLM. Each entry names the expected caller kind ("main" | "advisor")
 * and either text/calls/raw/handler/error. Calls are recorded with the full
 * request so tests can assert tool faces, snapshots, and injected reviews.
 */
function makeScriptedLlm(script) {
  const queue = [...script];
  const calls = [];
  const fn = async (request) => {
    const kind = request.route === ADVISOR_ROUTE || request.route?.modelId === ADVISOR_ROUTE.modelId ? "advisor" : "main";
    calls.push({
      kind,
      request: {
        ...request,
        messages: structuredClone(request.messages ?? []),
        ...(request.tools ? { tools: structuredClone(request.tools) } : {}),
      },
    });
    const next = queue.shift();
    if (!next) throw new Error(`unexpected ${kind} LLM call`);
    if (next.kind && next.kind !== kind) throw new Error(`script mismatch: expected ${next.kind}, got ${kind}`);
    if (typeof next.onCall === "function") await next.onCall(request, calls.length - 1);
    if (next.error) throw next.error;
    if (typeof next.handler === "function") return next.handler(request);
    if (next.raw !== undefined) return next.raw;
    if (kind === "advisor") return textResponse(next.text ?? "NO_CONCERNS", next.usage ?? { input_tokens: 20, output_tokens: 8 });
    if (next.calls) return toolResponse(next.calls, next.text ?? "", next.usage, next.id);
    return textResponse(next.text ?? "done", next.usage, next.id);
  };
  fn.calls = calls;
  fn.remaining = () => queue.length;
  fn.mainCalls = () => calls.filter((call) => call.kind === "main");
  fn.advisorCalls = () => calls.filter((call) => call.kind === "advisor");
  return fn;
}

function userParsed(text, { stream = false, tools = CLIENT_TOOLS, messages } = {}) {
  return {
    model: "auto",
    stream,
    tools,
    messages: messages ?? [{ role: "user", content: [{ type: "text", text }] }],
  };
}

function continuationParsed(results, { stream = false, tools = CLIENT_TOOLS } = {}) {
  return {
    model: "auto",
    stream,
    tools,
    messages: [{ role: "user", content: results }],
  };
}

function resultBlock(id, content = "ok", isError = false) {
  return { type: "tool_result", tool_use_id: id, content, ...(isError ? { is_error: true } : {}) };
}

function parseSse(body) {
  const events = [];
  for (const frame of body.split("\n\n")) {
    const lines = frame.split("\n");
    let name = null;
    let data = null;
    for (const line of lines) {
      if (line.startsWith("event: ")) name = line.slice(7);
      else if (line.startsWith("data: ")) data = JSON.parse(line.slice(6));
    }
    if (name) events.push({ name, data });
  }
  return events;
}

function makeCoordinator({ script, workflowOptions = {}, config, prompts = loadPrompts(), now } = {}) {
  const store = createGatewayStore({ file: ":memory:" });
  const callLlm = makeScriptedLlm(script);
  const coordinator = createAdvisorCoordinator({
    store,
    leadRoute: MAIN_ROUTE,
    workerRoute: ADVISOR_ROUTE,
    prompts,
    callLlm,
    workflowOptions,
    config,
    ...(now ? { now } : {}),
  });
  return { store, callLlm, coordinator, prompts };
}

function lastUserContent(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "user") return messages[index].content;
  }
  return null;
}

// ---- exports / option normalization / NO_CONCERNS -------------------------

test("exports: constants, consult definition and normalizeAdvisorOptions defaults/clamps", () => {
  assert.equal(ADVISOR_WORKFLOW, "advisor");
  assert.equal(CONSULT_TOOL_NAME, "fusion_consult_advisor");
  assert.equal(CONSULT_TOOL_DEFINITION.name, "fusion_consult_advisor");
  assert.equal(CONSULT_TOOL_DEFINITION.input_schema.type, "object");
  assert.deepEqual(CONSULT_TOOL_DEFINITION.input_schema.properties, {});
  assert.equal(CONSULT_TOOL_DEFINITION.input_schema.required, undefined);

  assert.deepEqual(normalizeAdvisorOptions({}), {
    mode: "on_demand",
    reviewEverySteps: 10,
    autoOnFailures: 0,
    maxConsultations: 30,
    advisorTimeoutMs: 300000,
    maxAdviceChars: 6000,
    maxSnapshotChars: 120000,
    maxDeliveryReviews: 2,
    maxMainSteps: 64,
  });

  const clamped = normalizeAdvisorOptions({
    mode: "PROACTIVE",
    reviewEverySteps: 0,
    autoOnFailures: 99,
    maxConsultations: 5000,
    advisorTimeoutMs: 1,
    maxAdviceChars: 1,
    maxSnapshotChars: 9999999,
    maxDeliveryReviews: 99,
    maxMainSteps: 0,
  });
  assert.deepEqual(clamped, {
    mode: "proactive",
    reviewEverySteps: 1,
    autoOnFailures: 10,
    maxConsultations: 999,
    advisorTimeoutMs: 10000,
    maxAdviceChars: 500,
    maxSnapshotChars: 500000,
    maxDeliveryReviews: 5,
    maxMainSteps: 1,
  });

  const strings = normalizeAdvisorOptions({ mode: "bogus", reviewEverySteps: "20", maxMainSteps: "200" });
  assert.equal(strings.mode, "on_demand");
  assert.equal(strings.reviewEverySteps, 20);
  assert.equal(strings.maxMainSteps, 200);

  // Unknown keys are dropped.
  const extra = normalizeAdvisorOptions({ unknownKey: 1 });
  assert.equal("unknownKey" in extra, false);
});

test("isNoConcerns: first non-empty line, optional XML tags/markdown decoration", () => {
  assert.equal(isNoConcerns("NO_CONCERNS"), true);
  assert.equal(isNoConcerns("\n\n  NO_CONCERNS  \nMORE TEXT"), true);
  assert.equal(isNoConcerns("<answer>NO_CONCERNS</answer>"), true);
  assert.equal(isNoConcerns("<verdict>\nNO_CONCERNS\n</verdict>"), true);
  assert.equal(isNoConcerns("**NO_CONCERNS**"), true);
  assert.equal(isNoConcerns("NO_CONCERNS."), true);
  assert.equal(isNoConcerns("问题：缺少对用户要求的验证"), false);
  assert.equal(isNoConcerns("NO_CONCERNS_NEXT"), false);
  assert.equal(isNoConcerns("不是 NO_CONCERNS"), false);
  assert.equal(isNoConcerns(""), false);
  assert.equal(isNoConcerns(null), false);
});

test("isNoConcerns: a substantive tail after NO_CONCERNS is advice, not silence", () => {
  // First line says NO_CONCERNS but the rest carries a real warning: the
  // old first-line short-circuit swallowed it and delivered without review.
  assert.equal(isNoConcerns("NO_CONCERNS。另外注意 B 方案有越界写风险，建议回滚"), false);
  assert.equal(isNoConcerns("<answer>NO_CONCERNS</answer>\n但 checks 2 实际失败了，建议先修复"), false);
  // Polite/ceremonial tails (below the threshold) stay silent: a good delivery
  // must not earn an extra review round just for saying thanks.
  assert.equal(isNoConcerns("NO_CONCERNS\n\n祝顺利！"), true);
  assert.equal(isNoConcerns("NO_CONCERNS. Nice work!"), true);
  // An empty tail (tags only) stays silent.
  assert.equal(isNoConcerns("<verdict>\nNO_CONCERNS\n</verdict>"), true);
});

// ---- on-demand flow -------------------------------------------------------

test("on_demand consult: advice feeds Main, internal tool_use never reaches the client, advisor request is tool-less", async () => {
  const prompts = loadPrompts();
  const clientTools = [
    ...CLIENT_TOOLS,
    { name: "fusion_delegate", description: "internal", input_schema: { type: "object", properties: {} } },
    { name: "mcp__srv__fusion_delegate", description: "aliased internal", input_schema: { type: "object", properties: {} } },
    { name: CONSULT_TOOL_NAME, description: "client-offered alias of consult", input_schema: { type: "object", properties: {} } },
  ];
  const { store, callLlm, coordinator } = makeCoordinator({
    prompts,
    workflowOptions: { mode: "on_demand" },
    script: [
      { kind: "main", calls: [{ name: CONSULT_TOOL_NAME, input: {}, id: "toolu_consult_1" }], text: "我先咨询顾问。" },
      { kind: "advisor", text: "建议：先读取配置并运行测试。" },
      { kind: "main", text: "已按建议完成。", usage: { input_tokens: 12, output_tokens: 6 } },
    ],
  });
  const res = fakeRes();
  const parsed = userParsed("帮我实现功能 X", { tools: clientTools });
  const result = await coordinator.handleTurn({ parsed, sink: res, sessionKey: "s1" });
  assert.equal(result.status, 200);
  assert.equal(result.aborted, false);
  assert.equal(res.status, 200);

  // Client sees only the final answer, never the internal consult tool_use.
  const body = JSON.parse(res.body);
  assert.equal(body.stop_reason, "end_turn");
  assert.deepEqual(body.content, [{ type: "text", text: "已按建议完成。" }]);
  assert.equal(JSON.stringify(body).includes(CONSULT_TOOL_NAME), false);

  const mainCalls = callLlm.mainCalls();
  const advisorCalls = callLlm.advisorCalls();
  assert.equal(mainCalls.length, 2);
  assert.equal(advisorCalls.length, 1);

  // Main tool face: writes/Bash retained, fusion internals removed, exactly one consult.
  const main1Tools = mainCalls[0].request.tools.map((tool) => tool.name);
  assert.deepEqual(main1Tools, ["Read", "Edit", "Write", "Bash", CONSULT_TOOL_NAME]);
  assert.equal(main1Tools.filter((name) => name === CONSULT_TOOL_NAME).length, 1);
  assert.equal(main1Tools.includes("fusion_delegate"), false);
  assert.equal(main1Tools.includes("mcp__srv__fusion_delegate"), false);
  assert.equal(mainCalls[0].request.route, MAIN_ROUTE);

  // Advisor request: worker route, tools=[], transcript snapshot + stage after </transcript>.
  const advisorReq = advisorCalls[0].request;
  assert.equal(advisorReq.route, ADVISOR_ROUTE);
  assert.equal(advisorReq.system, prompts.advisor);
  assert.deepEqual(advisorReq.tools, []);
  assert.equal(advisorReq.maxTokens, 2048);
  assert.equal(advisorReq.timeoutMs, 300000);
  assert.ok(advisorReq.signal);
  assert.equal(advisorReq.messages.length, 1);
  const advisorContent = advisorReq.messages[0].content;
  assert.ok(advisorContent.startsWith("<transcript>\n"));
  const closeIndex = advisorContent.indexOf("</transcript>");
  assert.ok(closeIndex > 0);
  assert.ok(advisorContent.indexOf("审阅阶段：按需咨询") > closeIndex);
  assert.ok(advisorContent.includes("帮我实现功能 X"));
  assert.ok(advisorContent.includes("我先咨询顾问。"));
  assert.ok(advisorContent.includes("[tool_use] name=fusion_consult_advisor"));

  // Second Main call sees the advice as a normal internal tool_result.
  const main2LastUser = lastUserContent(mainCalls[1].request.messages);
  assert.equal(main2LastUser.length, 1);
  assert.equal(main2LastUser[0].type, "tool_result");
  assert.equal(main2LastUser[0].tool_use_id, "toolu_consult_1");
  assert.equal(main2LastUser[0].is_error, undefined);
  assert.equal(main2LastUser[0].content, "建议：先读取配置并运行测试。");

  // Usage roles separated (lead = Main, advisor = Advisor) + worker call row.
  const session = coordinator.session("s1");
  assert.ok(session.taskId);
  const byRole = store.usageByRole(session.taskId);
  assert.deepEqual(byRole.lead, { calls: 2, input: 22, output: 11, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(byRole.advisor, { calls: 1, input: 20, output: 8, cacheRead: 0, cacheWrite: 0 });
  const advisorWorkerCalls = store.listWorkerCalls(session.taskId, 10).filter((call) => call.role === "advisor");
  assert.equal(advisorWorkerCalls.length, 1);
  assert.deepEqual(advisorWorkerCalls[0].tools, []);
  assert.equal(advisorWorkerCalls[0].status, "ok");

  // Receipts and task completion.
  const receipts = store.listReceipts(session.taskId, 20);
  const consultReceipts = receipts.filter((receipt) => receipt.kind === "advisor_consult");
  assert.equal(consultReceipts.length, 1);
  assert.equal(consultReceipts[0].payload.status, "ok");
  assert.equal(consultReceipts[0].payload.noConcerns, false);
  const task = store.getTask(session.taskId);
  assert.equal(task.phase, "COMPLETED");
  assert.equal(task.state.verification, "unverified");
  assert.equal(task.state.lastSnapshot, "direct");

  const info = coordinator.stateInfo("s1");
  assert.equal(info.workflow, "advisor");
  assert.equal(info.mode, "on_demand");
  assert.equal(info.mainSteps, 2);
  assert.equal(info.consultations, 1);
  assert.equal(info.lastAdviceStatus, "advice");
  assert.equal(info.usage.lead.calls, 2);
  assert.equal(info.usage.advisor.calls, 1);
  assert.equal(info.pending.total, 0);
});

test("on_demand mixed consult + external tool step is rejected whole; no advisor call and no client emission", async () => {
  const { callLlm, coordinator } = makeCoordinator({
    workflowOptions: { mode: "on_demand" },
    script: [
      {
        kind: "main",
        calls: [
          { name: CONSULT_TOOL_NAME, input: {}, id: "c1" },
          { name: "Read", input: { path: "a.txt" }, id: "r1" },
        ],
        text: "混合调用",
      },
      { kind: "main", text: "改为直接回答" },
    ],
  });
  const res = fakeRes();
  const result = await coordinator.handleTurn({ parsed: userParsed("任务"), sink: res, sessionKey: "s-mixed" });
  assert.equal(result.status, 200);
  const body = JSON.parse(res.body);
  assert.deepEqual(body.content, [{ type: "text", text: "改为直接回答" }]);

  assert.equal(callLlm.advisorCalls().length, 0);
  const mainCalls = callLlm.mainCalls();
  assert.equal(mainCalls.length, 2);
  const results = lastUserContent(mainCalls[1].request.messages);
  assert.equal(results.length, 2);
  assert.deepEqual(
    results.map((block) => block.tool_use_id),
    ["c1", "r1"],
  );
  assert.equal(results.every((block) => block.is_error === true), true);
  assert.match(results[0].content, /混用/);
  assert.match(results[1].content, /混用/);
  const session = coordinator.session("s-mixed");
  assert.equal(session.consultations, 0);
  assert.equal(coordinator.bridge.stats().total, 0);
});

test("on_demand maxConsultations budget: second consult gets 预算已用尽 error without calling advisor", async () => {
  const { callLlm, coordinator } = makeCoordinator({
    workflowOptions: { mode: "on_demand", maxConsultations: 1 },
    script: [
      { kind: "main", calls: [{ name: CONSULT_TOOL_NAME, input: {}, id: "c1" }] },
      { kind: "advisor", text: "建议 A" },
      { kind: "main", calls: [{ name: CONSULT_TOOL_NAME, input: {}, id: "c2" }] },
      { kind: "main", text: "完成" },
    ],
  });
  const res = fakeRes();
  const result = await coordinator.handleTurn({ parsed: userParsed("任务"), sink: res, sessionKey: "s-budget" });
  assert.equal(result.status, 200);
  assert.equal(callLlm.advisorCalls().length, 1);
  const mainCalls = callLlm.mainCalls();
  assert.equal(mainCalls.length, 3);
  const budgetResult = lastUserContent(mainCalls[2].request.messages);
  assert.equal(budgetResult.length, 1);
  assert.equal(budgetResult[0].tool_use_id, "c2");
  assert.equal(budgetResult[0].is_error, true);
  assert.match(budgetResult[0].content, /预算已用尽/);
  assert.deepEqual(JSON.parse(res.body).content, [{ type: "text", text: "完成" }]);
  assert.equal(coordinator.stateInfo("s-budget").consultations, 1);
});

test("on_demand unavailable/timeout fail open: tool_result explains why and Main continues", async () => {
  const timeoutError = Object.assign(new Error("upstream timed out"), { code: "llm_timeout" });
  const { store, callLlm, coordinator } = makeCoordinator({
    workflowOptions: { mode: "on_demand" },
    script: [
      { kind: "main", calls: [{ name: CONSULT_TOOL_NAME, input: {}, id: "c1" }] },
      { kind: "advisor", error: new Error("boom") },
      { kind: "main", text: "我自行完成" },
      { kind: "main", calls: [{ name: CONSULT_TOOL_NAME, input: {}, id: "c2" }] },
      { kind: "advisor", error: timeoutError },
      { kind: "main", text: "超时后继续" },
    ],
  });
  const res1 = fakeRes();
  const result1 = await coordinator.handleTurn({ parsed: userParsed("任务一"), sink: res1, sessionKey: "s-unavailable" });
  assert.equal(result1.status, 200);
  assert.deepEqual(JSON.parse(res1.body).content, [{ type: "text", text: "我自行完成" }]);
  const unavailableToolResult = lastUserContent(callLlm.mainCalls()[1].request.messages)[0];
  assert.match(unavailableToolResult.content, /顾问不可用/);
  assert.equal(unavailableToolResult.is_error, undefined);
  let info = coordinator.stateInfo("s-unavailable");
  assert.equal(info.lastAdviceStatus, "unavailable");
  assert.equal(info.consultations, 1);
  let receipts = store.listReceipts(info.taskId, 20).filter((receipt) => receipt.kind === "advisor_consult");
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].payload.status, "unavailable");

  const res2 = fakeRes();
  const result2 = await coordinator.handleTurn({ parsed: userParsed("任务二"), sink: res2, sessionKey: "s-timeout" });
  assert.equal(result2.status, 200);
  assert.deepEqual(JSON.parse(res2.body).content, [{ type: "text", text: "超时后继续" }]);
  const timeoutToolResult = lastUserContent(callLlm.mainCalls()[3].request.messages)[0];
  assert.match(timeoutToolResult.content, /顾问超时/);
  info = coordinator.stateInfo("s-timeout");
  assert.equal(info.lastAdviceStatus, "timeout");
  receipts = store.listReceipts(info.taskId, 20).filter((receipt) => receipt.kind === "advisor_consult");
  assert.equal(receipts[0].payload.status, "timeout");
});

// ---- proactive tool face / final review / mid-run review -----------------

test("proactive tool face retains write/Bash and hides consult; final review approves NO_CONCERNS with SSE synthesis", async () => {
  let resRef = null;
  const { store, callLlm, coordinator } = makeCoordinator({
    workflowOptions: { mode: "proactive", reviewEverySteps: 50, maxDeliveryReviews: 2 },
    script: [
      {
        kind: "main",
        text: "候选最终答案",
        onCall: (request) => {
          const names = request.tools.map((tool) => tool.name);
          assert.deepEqual(names, ["Read", "Edit", "Write", "Bash"]);
          assert.equal(names.includes(CONSULT_TOOL_NAME), false);
        },
      },
      {
        kind: "advisor",
        text: "NO_CONCERNS",
        onCall: () => {
          // The candidate is buffered: nothing has been written before review.
          assert.equal(resRef.headersSent, false);
          assert.equal(resRef.body, "");
        },
      },
    ],
  });
  const res = fakeRes();
  resRef = res;
  const parsed = userParsed("请交付", { stream: true, tools: [...CLIENT_TOOLS, { name: CONSULT_TOOL_NAME, input_schema: { type: "object", properties: {} } }] });
  const result = await coordinator.handleTurn({ parsed, sink: res, sessionKey: "s-final-ok" });
  assert.equal(result.status, 200);
  assert.equal(result.aborted, false);
  const eventNames = result.events;
  assert.deepEqual(eventNames, [
    "message_start",
    "content_block_start",
    "content_block_delta",
    "content_block_stop",
    "message_delta",
    "message_stop",
  ]);
  const events = parseSse(res.body);
  assert.deepEqual(events.map((event) => event.name), eventNames);
  const delta = events.find((event) => event.name === "content_block_delta").data;
  assert.equal(delta.delta.text, "候选最终答案");

  assert.equal(callLlm.mainCalls().length, 1);
  assert.equal(callLlm.advisorCalls().length, 1);
  const advisorReq = callLlm.advisorCalls()[0].request;
  assert.deepEqual(advisorReq.tools, []);
  const content = advisorReq.messages[0].content;
  assert.ok(content.indexOf("</transcript>") < content.indexOf("审阅阶段：最终审阅"));
  assert.ok(content.includes("候选最终答案"));

  const info = coordinator.stateInfo("s-final-ok");
  assert.equal(info.deliveryReviews, 0);
  assert.equal(info.lastAdviceStatus, "no_concerns");
  const receipts = store.listReceipts(info.taskId, 20);
  const review = receipts.find((receipt) => receipt.kind === "advisor_review");
  assert.equal(review.payload.stage, "final");
  assert.equal(review.payload.status, "no_concerns");
});

test("proactive final review: concerns inject <advisor-review> and loop, maxDeliveryReviews cap records delivery_review_cap", async () => {
  const { store, callLlm, coordinator } = makeCoordinator({
    workflowOptions: { mode: "proactive", reviewEverySteps: 50, maxDeliveryReviews: 2 },
    script: [
      { kind: "main", text: "候选一" },
      { kind: "advisor", text: "缺少验证：请运行测试" },
      { kind: "main", text: "候选二" },
      { kind: "advisor", text: "仍有问题：未逐条核对要求" },
      { kind: "main", text: "候选三" },
    ],
  });
  const res = fakeRes();
  const result = await coordinator.handleTurn({ parsed: userParsed("请交付"), sink: res, sessionKey: "s-final-loop" });
  assert.equal(result.status, 200);
  assert.deepEqual(JSON.parse(res.body).content, [{ type: "text", text: "候选三" }]);

  const mainCalls = callLlm.mainCalls();
  const advisorCalls = callLlm.advisorCalls();
  assert.equal(mainCalls.length, 3);
  assert.equal(advisorCalls.length, 2);

  const main2Messages = mainCalls[1].request.messages;
  const main2Last = lastUserContent(main2Messages);
  assert.equal(main2Last.length, 1);
  assert.equal(main2Last[0].text, "<advisor-review>缺少验证：请运行测试</advisor-review>");

  const main3Messages = mainCalls[2].request.messages;
  const main3Last = lastUserContent(main3Messages);
  assert.equal(main3Last[0].text, "<advisor-review>仍有问题：未逐条核对要求</advisor-review>");
  const occurrences = JSON.stringify(main3Messages).split("<advisor-review>").length - 1;
  assert.equal(occurrences, 2);

  // Final review snapshot includes the candidate being reviewed.
  assert.ok(advisorCalls[0].request.messages[0].content.includes("候选一"));
  assert.ok(advisorCalls[1].request.messages[0].content.includes("候选二"));
  assert.ok(advisorCalls[1].request.messages[0].content.includes("候选一"));
  assert.ok(advisorCalls[1].request.messages[0].content.indexOf("</transcript>") < advisorCalls[1].request.messages[0].content.indexOf("审阅阶段：最终审阅"));

  const info = coordinator.stateInfo("s-final-loop");
  assert.equal(info.deliveryReviews, 2);
  assert.equal(info.lastAdviceStatus, "advice");
  const receipts = store.listReceipts(info.taskId, 30);
  const reviews = receipts.filter((receipt) => receipt.kind === "advisor_review");
  assert.equal(reviews.length, 2);
  assert.equal(reviews.every((receipt) => receipt.payload.stage === "final" && receipt.payload.status === "concerns"), true);
  const caps = receipts.filter((receipt) => receipt.kind === "delivery_review_cap");
  assert.equal(caps.length, 1);
  assert.equal(caps[0].payload.deliveryReviews, 2);
  assert.equal(caps[0].payload.maxDeliveryReviews, 2);
});

test("proactive final review fail-open on timeout/unavailable/empty delivers the candidate", async () => {
  const timeoutError = Object.assign(new Error("advisor timed out"), { code: "llm_timeout" });
  const { store, callLlm, coordinator } = makeCoordinator({
    workflowOptions: { mode: "proactive", reviewEverySteps: 50, maxDeliveryReviews: 2 },
    script: [
      { kind: "main", text: "候选超时" },
      { kind: "advisor", error: timeoutError },
      { kind: "main", text: "候选不可用" },
      { kind: "advisor", error: new Error("upstream boom") },
      { kind: "main", text: "候选为空" },
      { kind: "advisor", raw: { content: [], text: "", usage: null, durationMs: 1 } },
    ],
  });
  for (const [sessionKey, expectedText, expectedStatus, expectedReceipt] of [
    ["s-to", "候选超时", "timeout", "timeout"],
    ["s-un", "候选不可用", "unavailable", "unavailable"],
    ["s-empty", "候选为空", "unavailable", "unavailable"],
  ]) {
    const res = fakeRes();
    const result = await coordinator.handleTurn({ parsed: userParsed("任务"), sink: res, sessionKey });
    assert.equal(result.status, 200);
    assert.deepEqual(JSON.parse(res.body).content, [{ type: "text", text: expectedText }]);
    const info = coordinator.stateInfo(sessionKey);
    assert.equal(info.lastAdviceStatus, expectedStatus);
    assert.equal(info.deliveryReviews, 0);
    const receipts = store.listReceipts(info.taskId, 20).filter((receipt) => receipt.kind === "advisor_review");
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].payload.stage, "final");
    assert.equal(receipts[0].payload.status, expectedReceipt);
    assert.equal(store.getTask(info.taskId).phase, "COMPLETED");
  }
  // One Main call per turn: no retry loop on failure.
  assert.equal(callLlm.mainCalls().length, 3);
  assert.equal(callLlm.advisorCalls().length, 3);
});

test("proactive mid-run reviews: parallel tools count as one step, NO_CONCERNS silent, concerns injected once into last user message", async () => {
  const { store, callLlm, coordinator } = makeCoordinator({
    workflowOptions: { mode: "proactive", reviewEverySteps: 2, maxDeliveryReviews: 0 },
    script: [
      {
        kind: "main",
        calls: [
          { name: "Read", input: { path: "a" }, id: "p1" },
          { name: "Bash", input: { command: "ls" }, id: "p2" },
        ],
      },
      { kind: "main", calls: [{ name: "Read", input: { path: "b" }, id: "p3" }] },
      { kind: "advisor", text: "NO_CONCERNS" },
      { kind: "main", calls: [{ name: "Read", input: { path: "c" }, id: "p4" }] },
      { kind: "main", calls: [{ name: "Read", input: { path: "d" }, id: "p5" }] },
      { kind: "advisor", text: "风险：尚未验证用户要求的字符串" },
      { kind: "main", text: "最终答复" },
    ],
  });

  // Step 1: parallel tools in one assistant message -> one Main step, no review yet.
  const res1 = fakeRes();
  const r1 = await coordinator.handleTurn({ parsed: userParsed("任务"), sink: res1, sessionKey: "s-mid" });
  assert.equal(r1.status, 200);
  const body1 = JSON.parse(res1.body);
  assert.deepEqual(body1.content.filter((block) => block.type === "tool_use").map((block) => block.id), ["p1", "p2"]);
  assert.equal(coordinator.stateInfo("s-mid").stepsSinceReview, 1);

  // Both results in one continuation -> still 1 step, no advisor call; next Main call is call 2.
  const res2 = fakeRes();
  const r2 = await coordinator.handleTurn({
    parsed: continuationParsed([resultBlock("p1", "a"), resultBlock("p2", "b")]),
    sink: res2,
    sessionKey: "s-mid",
  });
  assert.equal(r2.status, 200);
  assert.equal(callLlm.advisorCalls().length, 0);
  const main2Last = lastUserContent(callLlm.mainCalls()[1].request.messages);
  assert.equal(main2Last.length, 2);
  assert.equal(main2Last.every((block) => block.type === "tool_result"), true);
  assert.equal(JSON.stringify(callLlm.mainCalls()[1].request.messages).includes("<advisor-review>"), false);
  assert.equal(coordinator.stateInfo("s-mid").stepsSinceReview, 2);

  // Continuation of step 2 -> stepsSinceReview reached 2 -> mid review #1 NO_CONCERNS, silent.
  const res3 = fakeRes();
  const r3 = await coordinator.handleTurn({
    parsed: continuationParsed([resultBlock("p3", "c")]),
    sink: res3,
    sessionKey: "s-mid",
  });
  assert.equal(r3.status, 200);
  assert.equal(callLlm.advisorCalls().length, 1);
  assert.equal(callLlm.advisorCalls()[0].request.messages[0].content.includes("审阅阶段：中途审阅"), true);
  const main3Messages = callLlm.mainCalls()[2].request.messages;
  assert.equal(lastUserContent(main3Messages).length, 1);
  assert.equal(JSON.stringify(main3Messages).includes("<advisor-review>"), false);
  assert.equal(coordinator.stateInfo("s-mid").stepsSinceReview, 1);

  // Step 3 continuation (p4) -> stepsSinceReview 1 < 2: no review; Main call 4 runs.
  const res4 = fakeRes();
  await coordinator.handleTurn({
    parsed: continuationParsed([resultBlock("p4", "d")]),
    sink: res4,
    sessionKey: "s-mid",
  });
  assert.equal(callLlm.advisorCalls().length, 1);

  // Step 4 continuation (p5) -> stepsSinceReview 2 -> mid review #2 with concerns -> injected once.
  const res5 = fakeRes();
  await coordinator.handleTurn({
    parsed: continuationParsed([resultBlock("p5", "e")]),
    sink: res5,
    sessionKey: "s-mid",
  });
  assert.equal(callLlm.advisorCalls().length, 2);
  assert.equal(callLlm.advisorCalls()[1].request.messages[0].content.includes("审阅阶段：中途审阅"), true);
  assert.equal(callLlm.advisorCalls()[1].request.messages[0].content.includes("审阅阶段：最终审阅"), false);

  const main5Messages = callLlm.mainCalls()[4].request.messages;
  const main5Last = lastUserContent(main5Messages);
  assert.equal(main5Last.length, 2);
  assert.equal(main5Last[0].type, "tool_result");
  assert.equal(main5Last[0].tool_use_id, "p5");
  assert.equal(main5Last[1].type, "text");
  assert.equal(main5Last[1].text, "<advisor-review>风险：尚未验证用户要求的字符串</advisor-review>");
  assert.equal(JSON.stringify(main5Messages).split("<advisor-review>").length - 1, 1);

  // Final candidate: maxDeliveryReviews=0 -> cap path, no advisor call, writes candidate.
  assert.equal(callLlm.mainCalls().length, 5);
  assert.equal(JSON.parse(res5.body).content[0].text, "最终答复");
  const info = coordinator.stateInfo("s-mid");
  const receipts = store.listReceipts(info.taskId, 30);
  const reviews = receipts.filter((receipt) => receipt.kind === "advisor_review");
  assert.equal(reviews.length, 2);
  assert.deepEqual(reviews.map((receipt) => receipt.payload.status).sort(), ["concerns", "no_concerns"]);
  assert.equal(reviews.every((receipt) => receipt.payload.stage === "mid" && receipt.payload.trigger === "steps"), true);
  assert.equal(receipts.filter((receipt) => receipt.kind === "delivery_review_cap").length, 1);
});

test("proactive autoOnFailures: threshold triggers once per consecutive-error streak, resets on success", async () => {
  const { store, callLlm, coordinator } = makeCoordinator({
    workflowOptions: { mode: "proactive", reviewEverySteps: 50, autoOnFailures: 2, maxDeliveryReviews: 0 },
    script: [
      { kind: "main", calls: [{ name: "Read", input: { path: "1" }, id: "r1" }] },
      { kind: "main", calls: [{ name: "Read", input: { path: "2" }, id: "r2" }] },
      { kind: "advisor", text: "NO_CONCERNS" },
      { kind: "main", calls: [{ name: "Read", input: { path: "3" }, id: "r3" }] },
      { kind: "main", calls: [{ name: "Read", input: { path: "4" }, id: "r4" }] },
      { kind: "main", calls: [{ name: "Read", input: { path: "5" }, id: "r5" }] },
      { kind: "main", calls: [{ name: "Read", input: { path: "6" }, id: "r6" }] },
      { kind: "advisor", text: "NO_CONCERNS" },
      { kind: "main", text: "done" },
    ],
  });
  const sessionKey = "s-failures";
  const res1 = fakeRes();
  await coordinator.handleTurn({ parsed: userParsed("任务"), sink: res1, sessionKey });
  assert.equal(JSON.parse(res1.body).content[0].id, "r1");

  // error 1 -> no review yet.
  await coordinator.handleTurn({ parsed: continuationParsed([resultBlock("r1", "err1", true)]), sink: fakeRes(), sessionKey });
  assert.equal(callLlm.advisorCalls().length, 0);

  // error 2 -> threshold reached -> review #1, then Main call 3.
  await coordinator.handleTurn({ parsed: continuationParsed([resultBlock("r2", "err2", true)]), sink: fakeRes(), sessionKey });
  assert.equal(callLlm.advisorCalls().length, 1);

  // error 3 -> same streak, already triggered: no second review.
  await coordinator.handleTurn({ parsed: continuationParsed([resultBlock("r3", "err3", true)]), sink: fakeRes(), sessionKey });
  assert.equal(callLlm.advisorCalls().length, 1);

  // success -> streak resets; no review, Main call 5.
  await coordinator.handleTurn({ parsed: continuationParsed([resultBlock("r4", "ok")]), sink: fakeRes(), sessionKey });
  assert.equal(callLlm.advisorCalls().length, 1);

  // error 1 of a new streak -> no review yet; Main call 6.
  await coordinator.handleTurn({ parsed: continuationParsed([resultBlock("r5", "err5", true)]), sink: fakeRes(), sessionKey });
  assert.equal(callLlm.advisorCalls().length, 1);

  // error 2 of the new streak -> review #2 and final "done".
  const resFinal = fakeRes();
  const finalResult = await coordinator.handleTurn({
    parsed: continuationParsed([resultBlock("r6", "err6", true)]),
    sink: resFinal,
    sessionKey,
  });
  assert.equal(finalResult.status, 200);
  assert.equal(callLlm.advisorCalls().length, 2);
  assert.deepEqual(JSON.parse(resFinal.body).content, [{ type: "text", text: "done" }]);
  assert.equal(callLlm.advisorCalls()[0].request.messages[0].content.includes("审阅阶段：中途审阅"), true);

  const info = coordinator.stateInfo(sessionKey);
  const reviews = store.listReceipts(info.taskId, 40).filter((receipt) => receipt.kind === "advisor_review");
  assert.equal(reviews.length, 2);
  assert.equal(reviews.every((receipt) => receipt.payload.stage === "mid" && receipt.payload.status === "no_concerns" && receipt.payload.trigger === "failures"), true);
});

// ---- truncation / elision -------------------------------------------------

test("advice truncation appends [truncated] and records the cap", async () => {
  const { store, callLlm, coordinator } = makeCoordinator({
    workflowOptions: { mode: "on_demand", maxAdviceChars: 500 },
    script: [
      { kind: "main", calls: [{ name: CONSULT_TOOL_NAME, input: {}, id: "c1" }] },
      { kind: "advisor", text: "A".repeat(900) },
      { kind: "main", text: "done" },
    ],
  });
  const res = fakeRes();
  await coordinator.handleTurn({ parsed: userParsed("任务"), sink: res, sessionKey: "s-trunc" });
  assert.equal(JSON.parse(res.body).content[0].text, "done");
  const main2Last = lastUserContent(callLlm.mainCalls()[1].request.messages);
  assert.equal(main2Last[0].content, `${"A".repeat(500)}\n[truncated]`);
  assert.equal(main2Last[0].content.length, 500 + "\n[truncated]".length);
  const info = coordinator.stateInfo("s-trunc");
  assert.equal(info.lastAdviceStatus, "advice");
  assert.equal(info.lastAdvice.truncated, true);
  const receipt = store.listReceipts(info.taskId, 20).find((item) => item.kind === "advisor_consult");
  assert.equal(receipt.payload.truncated, true);
  assert.equal(receipt.payload.chars, 500 + "\n[truncated]".length);
});

test("snapshot elision keeps first user + newest messages with omission marker; main transcript untouched; images become [image]", async () => {
  const longMessages = [
    { role: "user", content: [{ type: "text", text: "首条任务描述：实现功能 Z" }] },
  ];
  for (let index = 1; index <= 8; index += 1) {
    const blocks = [{ type: "text", text: `消息${index}-${"x".repeat(4000)}` }];
    if (index === 8) blocks.push({ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } });
    longMessages.push({ role: index % 2 === 1 ? "assistant" : "user", content: blocks });
  }
  const { callLlm, coordinator } = makeCoordinator({
    workflowOptions: { mode: "on_demand", maxSnapshotChars: 20000 },
    script: [
      { kind: "main", calls: [{ name: CONSULT_TOOL_NAME, input: {}, id: "c1" }] },
      { kind: "advisor", text: "NO_CONCERNS" },
      { kind: "main", text: "done" },
    ],
  });
  const res = fakeRes();
  const parsed = { model: "auto", stream: false, tools: CLIENT_TOOLS, messages: longMessages };
  await coordinator.handleTurn({ parsed, sink: res, sessionKey: "s-elide" });
  const mainCalls = callLlm.mainCalls();
  assert.equal(mainCalls.length, 2);
  const advisorContent = callLlm.advisorCalls()[0].request.messages[0].content;
  assert.match(advisorContent, /\[\.\.\. 省略 \d+ 条较早消息 \.\.\.\]/);
  assert.ok(advisorContent.includes("首条任务描述：实现功能 Z"));
  assert.ok(advisorContent.includes("消息8-"));
  assert.ok(advisorContent.includes("[image]"));
  assert.equal(advisorContent.includes("消息2-"), false);
  assert.ok(advisorContent.indexOf("首条任务描述：实现功能 Z") < advisorContent.indexOf("[... 省略"));
  assert.ok(advisorContent.indexOf("[... 省略") < advisorContent.indexOf("消息8-"));

  // session.mainMessages (seen by the next Main call) is untouched: full text, no marker.
  const nextMessages = JSON.stringify(mainCalls[1].request.messages);
  assert.ok(nextMessages.includes("消息2-"));
  assert.equal(nextMessages.includes("[... 省略"), false);
  assert.ok(nextMessages.includes("消息8-"));
});

// ---- abort ----------------------------------------------------------------

test("abort during an in-flight advisor returns 499/aborted, cancels the advisor signal, and a fresh turn recovers", async () => {
  let advisorStartedResolve;
  const advisorStarted = new Promise((resolve) => {
    advisorStartedResolve = resolve;
  });
  let sawAdvisorAbort = false;
  const { coordinator } = makeCoordinator({
    workflowOptions: { mode: "on_demand" },
    script: [
      { kind: "main", calls: [{ name: CONSULT_TOOL_NAME, input: {}, id: "c1" }] },
      {
        kind: "advisor",
        handler: (request) => {
          advisorStartedResolve();
          return new Promise((_, reject) => {
            const fail = () => {
              sawAdvisorAbort = request.signal?.aborted === true;
              reject(Object.assign(new Error("aborted"), { code: "llm_aborted" }));
            };
            if (request.signal?.aborted) fail();
            else request.signal?.addEventListener("abort", fail, { once: true });
          });
        },
      },
      { kind: "main", text: "恢复了" },
    ],
  });
  const res = fakeRes();
  const turnPromise = coordinator.handleTurn({ parsed: userParsed("任务"), sink: res, sessionKey: "s-abort" });
  await advisorStarted;
  coordinator.abortSession("s-abort", "client_aborted");
  const result = await turnPromise;
  assert.deepEqual(result, { status: 499, events: [], bytes: 0, aborted: true });
  assert.equal(sawAdvisorAbort, true);
  assert.equal(res.headersSent, false);
  assert.equal(coordinator.bridge.stats().total, 0);
  assert.equal(coordinator.session("s-abort").aborted, "client_aborted");

  // A fresh user turn after the abort resets the session and works normally.
  const res2 = fakeRes();
  const result2 = await coordinator.handleTurn({ parsed: userParsed("继续"), sink: res2, sessionKey: "s-abort" });
  assert.equal(result2.status, 200);
  assert.equal(result2.aborted, false);
  assert.deepEqual(JSON.parse(res2.body).content, [{ type: "text", text: "恢复了" }]);
});

// ---- bridge pending: waiting / orphan / fresh supersede -------------------

test("bridge pending: partial tool_result -> 400 waiting; full batch resumes; orphan/fresh turn drops stale pending and starts a new task", async () => {
  const { callLlm, coordinator } = makeCoordinator({
    workflowOptions: { mode: "on_demand" },
    script: [
      {
        kind: "main",
        calls: [
          { name: "Read", input: { path: "a" }, id: "r1" },
          { name: "Bash", input: { command: "ls" }, id: "b1" },
        ],
      },
      { kind: "main", text: "完成" },
    ],
  });
  const res1 = fakeRes();
  const turn1 = await coordinator.handleTurn({ parsed: userParsed("任务"), sink: res1, sessionKey: "s-wait" });
  assert.equal(turn1.status, 200);
  const body1 = JSON.parse(res1.body);
  assert.deepEqual(body1.content.map((block) => block.id), ["r1", "b1"]);
  assert.equal(body1.stop_reason, "tool_use");
  assert.equal(coordinator.bridge.stats().total, 2);

  const res2 = fakeRes();
  const partial = await coordinator.handleTurn({
    parsed: continuationParsed([resultBlock("r1", "res-r1")]),
    sink: res2,
    sessionKey: "s-wait",
  });
  assert.equal(partial.status, 400);
  assert.equal(res2.status, 400);
  assert.equal(JSON.parse(res2.body).type, "error");
  assert.match(JSON.parse(res2.body).error.message, /仍在等待/);
  assert.match(JSON.parse(res2.body).error.message, /b1/);
  assert.equal(callLlm.mainCalls().length, 1);
  assert.equal(coordinator.bridge.stats().total, 2);

  const res3 = fakeRes();
  const full = await coordinator.handleTurn({
    parsed: continuationParsed([resultBlock("r1", "res-r1"), resultBlock("b1", "res-b1")]),
    sink: res3,
    sessionKey: "s-wait",
  });
  assert.equal(full.status, 200);
  assert.deepEqual(JSON.parse(res3.body).content, [{ type: "text", text: "完成" }]);
  assert.equal(callLlm.mainCalls().length, 2);
  assert.equal(coordinator.bridge.stats().total, 0);
  const main2Last = lastUserContent(callLlm.mainCalls()[1].request.messages);
  assert.deepEqual(main2Last.map((block) => block.tool_use_id), ["r1", "b1"]);
  assert.deepEqual(main2Last.map((block) => block.content), ["res-r1", "res-b1"]);

  // Orphan tool_result after a pending tool_use: fresh turn, stale pending dropped, new task.
  const orphanRun = makeCoordinator({
    workflowOptions: { mode: "on_demand" },
    script: [
      { kind: "main", calls: [{ name: "Read", input: { path: "old" }, id: "toolu_stale_1" }] },
      { kind: "main", text: "新答复" },
    ],
  });
  const ores1 = fakeRes();
  await orphanRun.coordinator.handleTurn({ parsed: userParsed("旧任务"), sink: ores1, sessionKey: "s-orphan" });
  const oldTaskId = orphanRun.coordinator.session("s-orphan").taskId;
  assert.equal(orphanRun.coordinator.bridge.stats().total, 1);

  const orphanParsed = {
    model: "auto",
    stream: false,
    tools: CLIENT_TOOLS,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "新的请求" },
          { type: "tool_result", tool_use_id: "toolu_unknown_9", content: "孤立的旧结果" },
        ],
      },
    ],
  };
  const ores2 = fakeRes();
  const orphanResult = await orphanRun.coordinator.handleTurn({
    parsed: orphanParsed,
    sink: ores2,
    sessionKey: "s-orphan",
  });
  assert.equal(orphanResult.status, 200);
  assert.deepEqual(JSON.parse(ores2.body).content, [{ type: "text", text: "新答复" }]);
  assert.equal(orphanRun.coordinator.bridge.stats().total, 0);
  const orphanSession = orphanRun.coordinator.session("s-orphan");
  assert.notEqual(orphanSession.taskId, oldTaskId);
  assert.equal(storePhase(orphanRun.store, orphanSession.taskId), "COMPLETED");
  const orphanMain2 = orphanRun.callLlm.mainCalls()[1];
  const orphanLastUser = lastUserContent(orphanMain2.request.messages);
  assert.equal(orphanLastUser.length, 2);
  assert.equal(orphanLastUser[0].text, "新的请求");
  assert.equal(orphanLastUser[1].tool_use_id, "toolu_unknown_9");
  assert.equal(JSON.stringify(orphanMain2.request.messages).includes("toolu_stale_1"), false);
});

function storePhase(store, taskId) {
  return store.getTask(taskId)?.phase ?? null;
}

// ---- session lifecycle ----------------------------------------------------

test("session fresh turn resets turn-scoped state and creates a new task; stateInfo/adminSnapshot report workflow info", async () => {
  const { store, callLlm, coordinator } = makeCoordinator({
    workflowOptions: { mode: "on_demand" },
    script: [
      { kind: "main", calls: [{ name: CONSULT_TOOL_NAME, input: {}, id: "c1" }] },
      { kind: "advisor", text: "建议" },
      { kind: "main", text: "第一轮完成" },
      { kind: "main", text: "第二轮完成" },
    ],
  });
  const res1 = fakeRes();
  await coordinator.handleTurn({ parsed: userParsed("第一轮任务"), sink: res1, sessionKey: "s-session" });
  const session = coordinator.session("s-session");
  const taskId1 = session.taskId;
  assert.ok(taskId1);
  assert.equal(session.mainSteps, 2);
  assert.equal(session.consultations, 1);
  assert.equal(session.deliveryReviews, 0);
  assert.equal(store.getTask(taskId1).phase, "COMPLETED");

  const info = coordinator.stateInfo("s-session");
  assert.equal(info.workflow, "advisor");
  assert.equal(info.mode, "on_demand");
  assert.equal(info.mainSteps, 2);
  assert.equal(info.consultations, 1);
  assert.equal(info.deliveryReviews, 0);
  assert.equal(info.lastAdviceStatus, "advice");
  assert.equal(info.usage.lead.calls, 2);
  assert.equal(info.usage.advisor.calls, 1);
  assert.equal(info.phase, "COMPLETED");
  assert.equal(coordinator.stateInfo(session).taskId, taskId1);

  const snapshot = coordinator.adminSnapshot();
  assert.equal(snapshot.workflow, "advisor");
  assert.equal(snapshot.mode, "on_demand");
  assert.equal(snapshot.sessions.length, 1);
  assert.equal(snapshot.sessions[0].key, "s-session");
  assert.equal(snapshot.sessions[0].consultations, 1);
  assert.equal(snapshot.mainRoute.modelId, "main-model");
  assert.equal(snapshot.advisorRoute.modelId, "advisor-model");
  assert.equal(snapshot.tasks.length, 1);
  assert.equal(snapshot.tasks[0].taskId, taskId1);

  // Fresh user turn: reset transcript, counters and task; keep the per-session consult budget count.
  const res2 = fakeRes();
  await coordinator.handleTurn({ parsed: userParsed("第二轮任务"), sink: res2, sessionKey: "s-session" });
  assert.equal(JSON.parse(res2.body).content[0].text, "第二轮完成");
  const after = coordinator.session("s-session");
  assert.notEqual(after.taskId, taskId1);
  assert.equal(store.getTask(after.taskId).phase, "COMPLETED");
  assert.equal(after.mainMessages.length, 2);
  assert.equal(after.mainMessages[0].role, "user");
  assert.deepEqual(after.mainMessages[0].content, [{ type: "text", text: "第二轮任务" }]);
  assert.equal(after.mainMessages[1].role, "assistant");
  assert.deepEqual(after.mainMessages[1].content, [{ type: "text", text: "第二轮完成" }]);
  assert.deepEqual(after.texts, ["第二轮任务"]);
  assert.equal(after.mainSteps, 1);
  assert.equal(after.stepsSinceReview, 0);
  assert.equal(after.deliveryReviews, 0);
  assert.equal(after.consecutiveFailures, 0);
  assert.equal(after.lastAdvice, null);
  assert.equal(after.lastAdviceStatus, "none");
  assert.equal(after.consultations, 1);
  const main3Messages = callLlm.mainCalls()[2].request.messages;
  assert.deepEqual(main3Messages, [{ role: "user", content: [{ type: "text", text: "第二轮任务" }] }]);
  assert.equal(JSON.stringify(main3Messages).includes("第一轮"), false);
});

test("session TTL sweep evicts idle sessions (basic TTL/LRU)", async () => {
  let clock = 1_000_000;
  const store = createGatewayStore({ file: ":memory:" });
  const callLlm = makeScriptedLlm([{ kind: "main", text: "ok" }]);
  const coordinator = createAdvisorCoordinator({
    store,
    leadRoute: MAIN_ROUTE,
    workerRoute: ADVISOR_ROUTE,
    prompts: loadPrompts(),
    callLlm,
    workflowOptions: { mode: "on_demand" },
    now: () => clock,
    config: { sessionTtlMs: 1000 },
  });
  const res = fakeRes();
  await coordinator.handleTurn({ parsed: userParsed("任务"), sink: res, sessionKey: "s-ttl" });
  assert.ok(coordinator.session("s-ttl"));
  clock += 2000;
  assert.equal(coordinator.session("s-ttl"), null);
  assert.equal(coordinator.adminSnapshot().sessions.length, 0);
  coordinator.close();
});

test("main model refusal: the gateway HTTP status and retry headers reach the response", async () => {
  const { coordinator } = makeCoordinator({
    script: [
      {
        kind: "main",
        error: fusionError("llm_upstream_status", "p-main/main-model 返回 HTTP 404", {
          status: 404,
          retryAfterMs: 60_000,
          shouldRetry: false,
          retryHeaders: { "retry-after": "60", "x-should-retry": "false", "x-internal": "drop-me" },
        }),
      },
    ],
  });
  try {
    const res = fakeRes();
    const result = await coordinator.handleTurn({ parsed: userParsed("任务"), sink: res, sessionKey: "s-main-refusal" });
    assert.equal(result.status, 404);
    assert.equal(res.status, 404);
    assert.equal(res.headers["retry-after"], "60");
    assert.equal(res.headers["x-should-retry"], "false");
    assert.equal(res.headers["x-internal"], undefined);
    assert.equal(JSON.parse(res.body).type, "error");
  } finally {
    coordinator.close();
  }
});

test("advisor fresh turn shallow-copies mainMessages so appends never modify parsed.messages", async () => {
  const { coordinator } = makeCoordinator({
    script: [{ kind: "main", text: "新答复" }],
  });
  try {
    const originalContent = [{ type: "text", text: "新的请求" }];
    const originalMessage = { role: "user", content: originalContent };
    const messages = [originalMessage];
    const snapshot = structuredClone(messages);
    const res = fakeRes();
    const result = await coordinator.handleTurn({
      parsed: { model: "auto", stream: false, tools: CLIENT_TOOLS, messages },
      sink: res,
      sessionKey: "s-clean-copy",
    });
    assert.equal(result.status, 200);
    assert.deepEqual(JSON.parse(res.body).content, [{ type: "text", text: "新答复" }]);
    assert.equal(messages.length, 1, "mainMessages appends must not grow parsed.messages");
    assert.equal(messages[0], originalMessage);
    assert.equal(messages[0].content, originalContent);
    assert.deepEqual(messages, snapshot, "outer array, message object and content array all keep their bytes");
    const session = coordinator.session("s-clean-copy");
    assert.notEqual(session.mainMessages, messages);
    assert.equal(session.mainMessages.length, 2, "the assistant reply landed only on the session copy");
    assert.equal(session.mainMessages[0], originalMessage, "clean message references stay shared");
    assert.deepEqual(session.mainMessages[1], { role: "assistant", content: [{ type: "text", text: "新答复" }] });
    assert.deepEqual(session.texts, ["新的请求"]);
  } finally {
    coordinator.close();
  }
});

test("advisor consult/review outcomes append metadata-only receipt/recorded events even with telemetry off", async () => {
  const store = createGatewayStore({ file: ":memory:", telemetry: false });
  const callLlm = makeScriptedLlm([
    { kind: "main", calls: [{ name: CONSULT_TOOL_NAME, input: {}, id: "c1" }], text: "先咨询。" },
    { kind: "advisor", text: "建议：先读取配置并运行测试。" },
    { kind: "main", text: "已按建议完成。" },
  ]);
  const coordinator = createAdvisorCoordinator({
    store,
    leadRoute: MAIN_ROUTE,
    workerRoute: ADVISOR_ROUTE,
    prompts: loadPrompts(),
    callLlm,
    workflowOptions: { mode: "on_demand" },
  });
  try {
    const res = fakeRes();
    const result = await coordinator.handleTurn({ parsed: userParsed("帮我实现功能 X"), sink: res, sessionKey: "event-s1" });
    assert.equal(result.status, 200);
    const task = store.listTasks(1)[0];
    assert.equal(store.telemetryEnabled, false, "telemetry really is off for this store");
    assert.deepEqual(store.listReceipts(task.taskId, 20), [], "the telemetry receipts table stays empty");
    const events = store
      .listEvents(task.taskId, 100)
      .filter((event) => event.type === "receipt/recorded" && event.payload?.kind === "advisor_consult");
    assert.equal(events.length, 1, "one metadata receipt event was appended for the consult");
    const payload = events[0].payload;
    assert.deepEqual(Object.keys(payload).sort(), ["chars", "durationMs", "kind", "noConcerns", "stage", "status", "truncated"]);
    assert.equal(payload.kind, "advisor_consult");
    assert.equal(payload.stage, "consult");
    assert.equal(payload.status, "ok");
    assert.equal(payload.chars, "建议：先读取配置并运行测试。".length);
    assert.equal(payload.truncated, false);
    assert.equal(payload.noConcerns, false);
    assert.equal(payload.durationMs, 2);
    assert.equal(JSON.stringify(payload).includes("先读取配置"), false, "advice body never enters the event log");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("advisor main reply cut by max_tokens reports stop_reason max_tokens, logs it and marks the turn receipt", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const logs = [];
  const callLlm = makeScriptedLlm([{ kind: "main", raw: { ...textResponse("写满上限的答复"), stopReason: "max_tokens" } }]);
  const coordinator = createAdvisorCoordinator({
    store,
    leadRoute: MAIN_ROUTE,
    workerRoute: ADVISOR_ROUTE,
    prompts: loadPrompts(),
    callLlm,
    workflowOptions: { mode: "on_demand" },
    log: (line) => logs.push(line),
  });
  try {
    const res = fakeRes();
    const result = await coordinator.handleTurn({ parsed: userParsed("写长一点"), sink: res, sessionKey: "truncated-main" });
    assert.equal(result.status, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.stop_reason, "max_tokens");
    assert.deepEqual(body.content, [{ type: "text", text: "写满上限的答复" }]);
    assert.ok(logs.some((line) => /main reply truncated: upstream stopReason=max_tokens/.test(line)));
    const task = store.listTasks(1)[0];
    const receipt = store.listReceipts(task.taskId, 20).find((item) => item.kind === "turn");
    assert.equal(receipt.payload.truncated, true);
  } finally {
    coordinator.close();
    store.close();
  }
});
