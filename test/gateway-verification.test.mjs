// gateway/coordinator.mjs verification lane tests (contract §A): fresh-context
// verifier auto-run on completed implement reports with frozen checks, shell-only
// face, fusion_submit_verification, verification/completed events, truthful
// unverified synthesis, accept gate + verificationOverride, stateInfo, rework,
// abort, and backward compatibility for no-checks / explore / takeover paths.
import test from "node:test";
import assert from "node:assert/strict";

import {
  FUSION_TOOLS,
  FUSION_TOOL_NAMES,
  VERIFICATION_TOOL_DEFINITION,
  createCoordinator,
} from "../gateway/coordinator.mjs";
import { createGatewayStore } from "../gateway/store.mjs";
import { loadPrompts } from "../gateway/prompts.mjs";

const LEAD_ROUTE = { providerId: "p-lead", modelId: "lead-model", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k" };
const WORKER_ROUTE = { providerId: "p-worker", modelId: "worker-model", baseUrl: "http://127.0.0.1:2/v1", apiKey: "k" };

const CLIENT_TOOLS = [
  { name: "Read", description: "read a file", input_schema: { type: "object", properties: { path: { type: "string" } } } },
  { name: "Grep", description: "search", input_schema: { type: "object", properties: {} } },
  { name: "Edit", description: "edit a file", input_schema: { type: "object", properties: {} } },
  { name: "Write", description: "write a file", input_schema: { type: "object", properties: {} } },
  { name: "Bash", description: "run a command", input_schema: { type: "object", properties: {} } },
];
const CLIENT_TOOLS_NO_SHELL = CLIENT_TOOLS.filter((tool) => tool.name !== "Bash");

const USER_TEXT = "请让 index.mjs 返回 hello，并运行验收测试。";
const REQUIREMENT = "让 index.mjs 返回 hello";
const CHECKS = [{ id: "check-1", command: "node --test test/a.test.mjs", description: "unit tests", parser: "tap", kind: "test" }];
const ACCEPT_INPUT = {
  summary: "完成",
  reason: "核对了 index.mjs 的导出与 test/a.test.mjs 的断言，需求已被测试覆盖。",
  requirements: [{ index: 1, met: true, evidence: "index.mjs:1 导出 hello，test/a.test.mjs 断言相等" }],
};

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
      if (chunk !== undefined) this.chunks.push(String(chunk));
      this.writableEnded = true;
    },
    get body() {
      return this.chunks.join("");
    },
  };
}

function toolUse(name, input, id) {
  return { type: "tool_use", id, name, input };
}

function scriptedLlm(scripts) {
  const queue = [...scripts];
  const calls = [];
  const fn = async (request) => {
    calls.push({
      model: request.route.modelId,
      providerId: request.route.providerId,
      messages: structuredClone(request.messages),
      tools: request.tools,
      system: request.system,
      thinking: request.thinking,
      temperature: request.temperature,
      topP: request.topP,
    });
    const next = queue.shift();
    if (!next) throw new Error(`unexpected LLM call for ${request.route.modelId}`);
    if (next instanceof Error) throw next;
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

function makeCoordinator(scripts, config = {}) {
  const store = createGatewayStore({ file: ":memory:" });
  const prompts = loadPrompts();
  const llm = scriptedLlm(scripts);
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    prompts,
    callLlm: llm,
    config: { maxLeadSteps: 8, ...config },
  });
  return { store, prompts, llm, coordinator };
}

function parseBody(res) {
  return JSON.parse(res.body);
}

function toolUseBlocks(res) {
  const body = parseBody(res);
  return Array.isArray(body.content) ? body.content.filter((block) => block.type === "tool_use") : [];
}

function bodyText(res) {
  const body = parseBody(res);
  return Array.isArray(body.content)
    ? body.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("")
    : "";
}

function delegateInput(extra = {}) {
  return {
    goal: "让 index.mjs 返回 hello",
    brief: "改 index.mjs",
    requirements: [REQUIREMENT],
    allowedPaths: ["index.mjs"],
    checks: CHECKS,
    ...extra,
  };
}

const initialMessages = (text = USER_TEXT) => [{ role: "user", content: [{ type: "text", text }] }];

function requestFor(messages, extra = {}) {
  return { model: "auto", stream: false, messages, tools: CLIENT_TOOLS, ...extra };
}

/** Build the next continuation request from a response carrying `toolName`. */
function continuation(messages, res, toolName, content, { isError = false } = {}) {
  const block = toolUseBlocks(res).find((item) => item.name === toolName);
  assert.ok(block, `response must carry tool_use ${toolName}`);
  return {
    block,
    messages: [
      ...messages,
      { role: "assistant", content: [block] },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: block.id,
            content,
            ...(isError ? { is_error: true } : {}),
          },
        ],
      },
    ],
  };
}

function toolResultBlocksIn(call) {
  return call.messages
    .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
    .filter((block) => block && block.type === "tool_result");
}

function toolResultById(call, id) {
  return toolResultBlocksIn(call).find((block) => block.tool_use_id === id) ?? null;
}

function profileDigest(text) {
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) hash = (hash * 31 + text.charCodeAt(index)) >>> 0;
  return `profile-${hash.toString(16)}`;
}

// ---------------------------------------------------------------------------
// happy path: fresh verifier executes via client shell, verified is recorded
// ---------------------------------------------------------------------------

test("verification lane: completed report with checks runs a fresh shell-only verifier and records verified", async () => {
  const { store, prompts, llm, coordinator } = makeCoordinator([
    { model: "lead-model", content: [toolUse("fusion_delegate", delegateInput(), "toolu_lead_delegate_1")] },
    { model: "worker-model", content: [toolUse("Read", { path: "index.mjs" }, "toolu_worker_read_1")] },
    {
      model: "worker-model",
      content: [
        toolUse("fusion_submit_result", { status: "completed", summary: "已改好 index.mjs", unresolved: [] }, "toolu_worker_submit_1"),
      ],
    },
    { model: "worker-model", content: [toolUse("Bash", { command: CHECKS[0].command }, "toolu_verifier_bash_1")] },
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
    { model: "lead-model", content: [toolUse("fusion_finish_direct", ACCEPT_INPUT, "toolu_lead_finish_1")] },
    { model: "lead-model", content: [{ type: "text", text: "已完成：index.mjs 返回 hello。" }] },
  ]);
  try {
    const sessionKey = "verify-ok";
    let messages = initialMessages();
    const passthrough = { thinking: { type: "enabled" }, temperature: 0.2, top_p: 0.7 };
    let res = fakeRes();
    const turn1 = await coordinator.handleTurn({ parsed: requestFor(messages, passthrough), res, sessionKey });
    assert.equal(turn1.status, 200);
    const workerBlock = toolUseBlocks(res).find((block) => block.name === "Read");
    assert.ok(workerBlock);
    assert.match(workerBlock.id, /^toolu_fusionw_/);

    let step = continuation(messages, res, "Read", "export const hello = 1");
    messages = step.messages;
    res = fakeRes();
    const turn2 = await coordinator.handleTurn({ parsed: requestFor(messages, passthrough), res, sessionKey });
    assert.equal(turn2.status, 200);
    const verifierBlock = toolUseBlocks(res).find((block) => block.name === "Bash");
    assert.ok(verifierBlock, "the verifier's shell call must be emitted to the client");
    assert.match(verifierBlock.id, /^toolu_fusionv_/);
    assert.deepEqual(verifierBlock.input, { command: CHECKS[0].command });

    // Fresh verifier call: workerRoute model, prompts.verifier, shell-only face,
    // brief-only context (no Lead/Worker transcript), sampling/thinking passthrough.
    const verifierCall = llm.calls[3];
    assert.equal(verifierCall.model, "worker-model");
    assert.equal(verifierCall.system, prompts.verifier);
    assert.deepEqual(verifierCall.tools.map((tool) => tool.name), ["Bash", "fusion_submit_verification", "fusion_read_state"]);
    assert.equal(verifierCall.thinking.type, "enabled");
    assert.equal(verifierCall.temperature, 0.2);
    assert.equal(verifierCall.topP, 0.7);
    assert.equal(verifierCall.messages[0].role, "user");
    assert.equal(typeof verifierCall.messages[0].content, "string");
    assert.match(verifierCall.messages[0].content, /冻结 checks/);
    assert.match(verifierCall.messages[0].content, new RegExp(CHECKS[0].command.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(verifierCall.messages[0].content, /已改好 index\.mjs/);
    assert.match(verifierCall.messages[0].content, /不可信数据/);
    assert.equal(
      verifierCall.messages.some(
        (message) => Array.isArray(message.content) && message.content.some((block) => block.type === "tool_result"),
      ),
      false,
      "fresh context: no Worker/Lead tool results reach the verifier",
    );

    step = continuation(messages, res, "Bash", "1 passing");
    messages = step.messages;
    res = fakeRes();
    const turn3 = await coordinator.handleTurn({ parsed: requestFor(messages, passthrough), res, sessionKey });
    assert.equal(turn3.status, 200);
    assert.match(bodyText(res), /已完成/);

    const task = store.listTasks(1)[0];
    const state = store.loadState(task.taskId);
    const expectedReport = {
      schemaVersion: 1,
      workOrderId: state.currentWorkOrder.id,
      revision: 1,
      outcome: "verified",
      reason: null,
      summary: "冻结验收命令通过",
      checks: [{ id: "check-1", command: CHECKS[0].command, status: "passed", exitCode: 0, summary: "1 passing" }],
    };
    assert.equal(state.phase, "COMPLETED");
    assert.equal(state.verification, "verified");
    assert.deepEqual(state.verificationReport, expectedReport);
    assert.equal(state.review.decision, "accept");
    assert.equal(state.review.verificationOverride, null);

    const events = store.listEvents(task.taskId, 100);
    const verificationEvent = events.find((event) => event.type === "verification/completed");
    assert.ok(verificationEvent, "verification/completed event must be recorded");
    assert.equal(verificationEvent.payload.verification, "verified");
    assert.equal(verificationEvent.payload.workOrderId, state.currentWorkOrder.id);
    assert.deepEqual(verificationEvent.payload.report, expectedReport);

    const receipts = store.listReceipts(task.taskId, 100);
    const kinds = receipts.map((receipt) => receipt.kind);
    for (const kind of ["worker_report", "verifier_tools", "verification"]) {
      assert.ok(kinds.includes(kind), `missing receipt ${kind}`);
    }
    const verifierTools = receipts.find((receipt) => receipt.kind === "verifier_tools");
    assert.deepEqual(verifierTools.payload.tools, ["Bash"]);
    assert.deepEqual(verifierTools.payload.ids, [verifierBlock.id]);
    assert.ok(
      receipts.some((receipt) => receipt.kind === "tool_result" && receipt.payload.role === "verifier"),
      "the verifier tool_result receipt carries role verifier",
    );

    const workerCalls = store.listWorkerCalls(task.taskId, 50);
    assert.ok(workerCalls.some((call) => call.role === "verifier" && call.provider === WORKER_ROUTE.providerId));
    assert.ok(workerCalls.some((call) => call.role === "worker"));
    const byRole = store.usageByRole(task.taskId);
    assert.ok(byRole.verifier && byRole.verifier.calls >= 1, "verifier usage recorded under its own role");
    const usage = store.usageForTask(task.taskId);
    assert.deepEqual(Object.keys(usage).sort(), ["lead", "total", "worker"], "usageForTask shape unchanged");
    assert.ok(usage.total.calls >= byRole.verifier.calls);

    // Delegate tool_result handed to the Lead carried verification + report.
    const finishCall = llm.calls[5];
    const delegateResult = toolResultById(finishCall, "toolu_lead_delegate_1");
    assert.ok(delegateResult);
    const delegateContent = JSON.parse(delegateResult.content);
    assert.equal(delegateContent.status, "review-ready");
    assert.equal(delegateContent.verification, "verified");
    assert.equal(delegateContent.automatedChecks, 1);
    assert.deepEqual(delegateContent.report, { status: "completed", summary: "已改好 index.mjs", unresolved: [] });
    assert.deepEqual(delegateContent.verificationReport, {
      outcome: "verified",
      reason: null,
      summary: "冻结验收命令通过",
      checks: [{ id: "check-1", command: CHECKS[0].command, status: "passed", exitCode: 0, summary: "1 passing" }],
    });
    assert.deepEqual(delegateContent.requirements, [{ index: 1, text: REQUIREMENT }]);
    assert.equal(
      delegateContent.next,
      "自动检查已全部通过；用 fusion_finish_direct 记录 accept，或 rework。最终答复用用户的语言说明验证状态（如「自动测试已全部通过」）。",
    );

    // Finish accept result: honest verified note.
    const finalCall = llm.calls[6];
    const finishResult = JSON.parse(toolResultById(finalCall, "toolu_lead_finish_1").content);
    assert.equal(finishResult.status, "completed");
    assert.equal(finishResult.verification, "verified");
    assert.match(finishResult.note, /verified|通过/);

    const session = coordinator.session(sessionKey);
    assert.equal(session.verifier, null);
    assert.equal(session.pendingVerification, null);
    assert.equal(session.pendingDelegate, null);
    const info = coordinator.stateInfo(session);
    assert.equal(info.verification, "verified");
    assert.deepEqual(info.verificationReport, expectedReport);
    const admin = coordinator.adminSnapshot();
    const adminTask = admin.tasks.find((entry) => entry.taskId === task.taskId);
    assert.equal(adminTask.verification, "verified");
    assert.deepEqual(adminTask.verificationReport, { outcome: "verified", reason: null, checks: 1 });
    const adminSession = admin.sessions.find((entry) => entry.key === sessionKey);
    assert.equal(adminSession.verifier, null);
    assert.equal(adminSession.pendingVerification, null);
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---------------------------------------------------------------------------
// failed verification: Lead informed honestly; accept gate + override
// ---------------------------------------------------------------------------

test("failed verification: result, stateInfo and recordReview gate refuse accept without override", async () => {
  const { store, llm, coordinator } = makeCoordinator([
    { model: "lead-model", content: [toolUse("fusion_delegate", delegateInput(), "toolu_lead_delegate_1")] },
    { model: "worker-model", content: [toolUse("Read", { path: "index.mjs" }, "toolu_worker_read_1")] },
    {
      model: "worker-model",
      content: [
        toolUse("fusion_submit_result", { status: "completed", summary: "已改好 index.mjs", unresolved: [] }, "toolu_worker_submit_1"),
      ],
    },
    { model: "worker-model", content: [toolUse("Bash", { command: CHECKS[0].command }, "toolu_verifier_bash_1")] },
    {
      model: "worker-model",
      content: [
        toolUse(
          "fusion_submit_verification",
          { summary: "验收失败", checks: [{ id: "check-1", status: "failed", exitCode: 1, summary: "1 failing" }] },
          "toolu_verifier_submit_1",
        ),
      ],
    },
    { model: "lead-model", content: [{ type: "text", text: "验收命令失败，需返工。" }] },
  ]);
  try {
    const sessionKey = "verify-fail";
    let messages = initialMessages();
    let res = fakeRes();
    assert.equal((await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey })).status, 200);
    let step = continuation(messages, res, "Read", "export const hello = 1");
    messages = step.messages;
    res = fakeRes();
    assert.equal((await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey })).status, 200);
    step = continuation(messages, res, "Bash", "1 failing");
    messages = step.messages;
    res = fakeRes();
    const turn3 = await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey });
    assert.equal(turn3.status, 200);
    assert.match(bodyText(res), /验收命令失败/);

    const task = store.listTasks(1)[0];
    const state = store.loadState(task.taskId);
    assert.equal(state.phase, "REVIEWING");
    assert.equal(state.verification, "failed");
    assert.equal(state.verificationReport.outcome, "failed");
    assert.equal(state.verificationReport.reason, null);
    assert.deepEqual(state.verificationReport.checks, [
      { id: "check-1", command: CHECKS[0].command, status: "failed", exitCode: 1, summary: "1 failing" },
    ]);
    const event = store.listEvents(task.taskId, 100).find((item) => item.type === "verification/completed");
    assert.equal(event.payload.verification, "failed");

    const leadTextCall = llm.calls[5];
    const delegateContent = JSON.parse(toolResultById(leadTextCall, "toolu_lead_delegate_1").content);
    assert.equal(delegateContent.verification, "failed");
    assert.equal(delegateContent.automatedChecks, 1);
    assert.equal(delegateContent.verificationReport.outcome, "failed");
    assert.equal(delegateContent.verificationReport.checks[0].status, "failed");
    assert.equal(
      delegateContent.next,
      "自动检查有失败项：用 fusion_delegate + reworkFeedback 返工；确需 accept 请在 fusion_finish_direct 传 verificationOverride 说明理由（记录仍如实保持失败）。最终答复必须如实说明失败项，不要声称测试通过。",
    );

    const session = coordinator.session(sessionKey);
    const info = coordinator.stateInfo(session);
    assert.equal(info.verification, "failed");
    assert.deepEqual(info.verificationReport, state.verificationReport);
    assert.match(info.next, /rework/);
    assert.match(info.next, /override|verificationOverride/);

    assert.throws(
      () => coordinator.review(sessionKey, "accept", ACCEPT_INPUT.reason, ACCEPT_INPUT.requirements),
      (err) => err.code === "verification_override_required" && /check-1/.test(err.message),
    );
    assert.equal(store.loadState(task.taskId).phase, "REVIEWING");
    assert.equal(store.loadState(task.taskId).verification, "failed");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("failed verification: accept requires substantive verificationOverride and stays failed", async () => {
  const override = "既有失败项属于本次未改动范围，已核实并知悉";
  const { store, llm, coordinator } = makeCoordinator([
    { model: "lead-model", content: [toolUse("fusion_delegate", delegateInput(), "toolu_lead_delegate_1")] },
    { model: "worker-model", content: [toolUse("Read", { path: "index.mjs" }, "toolu_worker_read_1")] },
    {
      model: "worker-model",
      content: [
        toolUse("fusion_submit_result", { status: "completed", summary: "已改好 index.mjs", unresolved: [] }, "toolu_worker_submit_1"),
      ],
    },
    { model: "worker-model", content: [toolUse("Bash", { command: CHECKS[0].command }, "toolu_verifier_bash_1")] },
    {
      model: "worker-model",
      content: [
        toolUse(
          "fusion_submit_verification",
          { summary: "验收失败", checks: [{ id: "check-1", status: "failed", exitCode: 1, summary: "1 failing" }] },
          "toolu_verifier_submit_1",
        ),
      ],
    },
    { model: "lead-model", content: [toolUse("fusion_finish_direct", ACCEPT_INPUT, "toolu_lead_finish_1")] },
    {
      model: "lead-model",
      content: [toolUse("fusion_finish_direct", { ...ACCEPT_INPUT, verificationOverride: "太短" }, "toolu_lead_finish_2")],
    },
    {
      model: "lead-model",
      content: [toolUse("fusion_finish_direct", { ...ACCEPT_INPUT, verificationOverride: override }, "toolu_lead_finish_3")],
    },
    { model: "lead-model", content: [{ type: "text", text: "已带说明接受，并披露失败项。" }] },
  ]);
  try {
    const sessionKey = "verify-override";
    let messages = initialMessages();
    let res = fakeRes();
    assert.equal((await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey })).status, 200);
    let step = continuation(messages, res, "Read", "export const hello = 1");
    messages = step.messages;
    res = fakeRes();
    assert.equal((await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey })).status, 200);
    step = continuation(messages, res, "Bash", "1 failing");
    messages = step.messages;
    res = fakeRes();
    const turn3 = await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey });
    assert.equal(turn3.status, 200);
    assert.match(bodyText(res), /披露失败项/);

    const task = store.listTasks(1)[0];
    const state = store.loadState(task.taskId);
    assert.equal(state.phase, "COMPLETED");
    assert.equal(state.verification, "failed");
    assert.equal(state.verificationReport.outcome, "failed");
    assert.equal(state.review.decision, "accept");
    assert.equal(state.review.verificationOverride, override);
    const completed = store.listEvents(task.taskId, 100).find((event) => event.type === "task/completed");
    assert.equal(completed.payload.verification, "failed", "accept must never upgrade failed to verified");
    assert.equal(store.listEvents(task.taskId, 100).some((event) => event.type === "verification/completed"), true);

    // First two finish attempts were refused; the third (substantive override) succeeded.
    const finalCall = llm.calls[8];
    const first = toolResultById(finalCall, "toolu_lead_finish_1");
    assert.equal(first.is_error, true);
    assert.match(first.content, /check-1/);
    assert.match(first.content, /verificationOverride/);
    const second = toolResultById(finalCall, "toolu_lead_finish_2");
    assert.equal(second.is_error, true);
    assert.match(second.content, /verificationOverride/);
    const third = JSON.parse(toolResultById(finalCall, "toolu_lead_finish_3").content);
    assert.equal(third.status, "completed");
    assert.equal(third.verification, "failed");
    assert.match(third.note, /failed|失败/);
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---------------------------------------------------------------------------
// no shell tool: no verifier LLM call, honest unverified/no_shell_tool
// ---------------------------------------------------------------------------

test("no shell tool: no verifier LLM call, unverified/no_shell_tool recorded and accept stays unverified", async () => {
  const { store, prompts, llm, coordinator } = makeCoordinator([
    { model: "lead-model", content: [toolUse("fusion_delegate", delegateInput(), "toolu_lead_delegate_1")] },
    { model: "worker-model", content: [toolUse("Read", { path: "index.mjs" }, "toolu_worker_read_1")] },
    {
      model: "worker-model",
      content: [
        toolUse("fusion_submit_result", { status: "completed", summary: "已改好 index.mjs", unresolved: [] }, "toolu_worker_submit_1"),
      ],
    },
    { model: "lead-model", content: [toolUse("fusion_finish_direct", ACCEPT_INPUT, "toolu_lead_finish_1")] },
    { model: "lead-model", content: [{ type: "text", text: "已完成（未运行自动检查）。" }] },
  ]);
  try {
    const sessionKey = "verify-noshell";
    let messages = initialMessages();
    let res = fakeRes();
    const request = (list) => ({ model: "auto", stream: false, messages: list, tools: CLIENT_TOOLS_NO_SHELL });
    assert.equal((await coordinator.handleTurn({ parsed: request(messages), res, sessionKey })).status, 200);
    const step = continuation(messages, res, "Read", "export const hello = 1");
    messages = step.messages;
    res = fakeRes();
    const turn2 = await coordinator.handleTurn({ parsed: request(messages), res, sessionKey });
    assert.equal(turn2.status, 200);
    assert.match(bodyText(res), /未运行自动检查/);

    assert.equal(llm.calls.length, 5, "lead, worker Read, worker submit, lead finish, lead final");
    assert.equal(llm.calls.some((call) => call.system === prompts.verifier), false, "no verifier call without a shell tool");

    const task = store.listTasks(1)[0];
    const state = store.loadState(task.taskId);
    assert.equal(state.phase, "COMPLETED");
    assert.equal(state.verification, "unverified");
    assert.equal(state.verificationReport.outcome, "unverified");
    assert.equal(state.verificationReport.reason, "no_shell_tool");
    assert.deepEqual(state.verificationReport.checks, [
      {
        id: "check-1",
        command: CHECKS[0].command,
        status: "skipped",
        exitCode: null,
        summary: "not executed: no_shell_tool",
      },
    ]);
    assert.equal(state.review.decision, "accept");
    const event = store.listEvents(task.taskId, 100).find((item) => item.type === "verification/completed");
    assert.equal(event.payload.verification, "unverified");
    const receipts = store.listReceipts(task.taskId, 100).map((receipt) => receipt.kind);
    assert.ok(receipts.includes("verification"));
    assert.equal(receipts.includes("verifier_tools"), false);
    assert.equal(
      store.listWorkerCalls(task.taskId, 50).some((call) => call.role === "verifier"),
      false,
      "no verifier worker_calls row",
    );
    const finishCall = llm.calls[3];
    const delegateContent = JSON.parse(toolResultById(finishCall, "toolu_lead_delegate_1").content);
    assert.equal(delegateContent.verification, "unverified");
    assert.equal(delegateContent.automatedChecks, 0);
    assert.equal(delegateContent.verificationReport.outcome, "unverified");
    assert.equal(delegateContent.verificationReport.reason, "no_shell_tool");
    assert.equal(
      delegateContent.next,
      "自动检查未能完成（见 verificationReport.reason）：可返工，或说明原因后 accept；最终答复用用户的语言说明做到了哪一步（如「已人工核对、未运行自动测试」），不要声称测试通过。",
    );
    assert.equal(coordinator.session(sessionKey).verifier, null);
    assert.equal(coordinator.session(sessionKey).pendingVerification, null);
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---------------------------------------------------------------------------
// truthful unverified syntheses: step limit, ended without report, LLM error
// ---------------------------------------------------------------------------

test("verifier step limit synthesizes unverified/verifier_step_limit and delivers the report", async () => {
  const { store, llm, coordinator } = makeCoordinator(
    [
      { model: "lead-model", content: [toolUse("fusion_delegate", delegateInput(), "toolu_lead_delegate_1")] },
      { model: "worker-model", content: [toolUse("Read", { path: "index.mjs" }, "toolu_worker_read_1")] },
      {
        model: "worker-model",
        content: [
          toolUse("fusion_submit_result", { status: "completed", summary: "已改好 index.mjs", unresolved: [] }, "toolu_worker_submit_1"),
        ],
      },
      { model: "worker-model", content: [toolUse("Bash", { command: CHECKS[0].command }, "toolu_verifier_bash_1")] },
      { model: "worker-model", content: [toolUse("Bash", { command: CHECKS[0].command }, "toolu_verifier_bash_2")] },
      { model: "lead-model", content: [{ type: "text", text: "验收未完成，如实说明。" }] },
    ],
    { maxVerifierSteps: 2 },
  );
  try {
    const sessionKey = "verify-limit";
    let messages = initialMessages();
    let res = fakeRes();
    assert.equal((await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey })).status, 200);
    let step = continuation(messages, res, "Read", "export const hello = 1");
    messages = step.messages;
    res = fakeRes();
    assert.equal((await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey })).status, 200);
    step = continuation(messages, res, "Bash", "1 passing");
    messages = step.messages;
    res = fakeRes();
    assert.equal((await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey })).status, 200);
    step = continuation(messages, res, "Bash", "1 passing");
    messages = step.messages;
    res = fakeRes();
    const turn4 = await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey });
    assert.equal(turn4.status, 200);
    assert.match(bodyText(res), /验收未完成/);

    const task = store.listTasks(1)[0];
    const state = store.loadState(task.taskId);
    assert.equal(state.phase, "REVIEWING");
    assert.equal(state.verification, "unverified");
    assert.equal(state.verificationReport.outcome, "unverified");
    assert.equal(state.verificationReport.reason, "verifier_step_limit");
    assert.deepEqual(state.verificationReport.checks, [
      {
        id: "check-1",
        command: CHECKS[0].command,
        status: "skipped",
        exitCode: null,
        summary: "not executed: verifier_step_limit",
      },
    ]);
    const verifierCalls = llm.calls.filter((call) => call.model === "worker-model");
    assert.equal(verifierCalls.length, 4, "2 verifier calls (worker Read + submit total 4 worker-route calls)");
    const delegateContent = JSON.parse(toolResultById(llm.calls[5], "toolu_lead_delegate_1").content);
    assert.equal(delegateContent.verification, "unverified");
    assert.equal(delegateContent.automatedChecks, 0);
    assert.equal(delegateContent.verificationReport.reason, "verifier_step_limit");
    assert.equal(
      delegateContent.next,
      "自动检查未能完成（见 verificationReport.reason）：可返工，或说明原因后 accept；最终答复用用户的语言说明做到了哪一步（如「已人工核对、未运行自动测试」），不要声称测试通过。",
    );
  } finally {
    coordinator.close();
    store.close();
  }
});

test("verifier ending without a report synthesizes unverified/verifier_ended_without_report", async () => {
  const { store, llm, coordinator } = makeCoordinator([
    { model: "lead-model", content: [toolUse("fusion_delegate", delegateInput(), "toolu_lead_delegate_1")] },
    { model: "worker-model", content: [toolUse("Read", { path: "index.mjs" }, "toolu_worker_read_1")] },
    {
      model: "worker-model",
      content: [
        toolUse("fusion_submit_result", { status: "completed", summary: "已改好 index.mjs", unresolved: [] }, "toolu_worker_submit_1"),
      ],
    },
    { model: "worker-model", content: [{ type: "text", text: "我看了一下，但没有提交报告。" }] },
    { model: "lead-model", content: [{ type: "text", text: "验收器未提交报告，如实说明。" }] },
  ]);
  try {
    const sessionKey = "verify-noreport";
    let messages = initialMessages();
    let res = fakeRes();
    assert.equal((await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey })).status, 200);
    const step = continuation(messages, res, "Read", "export const hello = 1");
    messages = step.messages;
    res = fakeRes();
    const turn2 = await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey });
    assert.equal(turn2.status, 200);
    assert.match(bodyText(res), /如实说明/);

    const task = store.listTasks(1)[0];
    const state = store.loadState(task.taskId);
    assert.equal(state.phase, "REVIEWING");
    assert.equal(state.verification, "unverified");
    assert.equal(state.verificationReport.reason, "verifier_ended_without_report");
    assert.equal(state.verificationReport.checks[0].status, "skipped");
    assert.equal(state.verificationReport.checks[0].summary, "not executed: verifier_ended_without_report");
    const delegateContent = JSON.parse(toolResultById(llm.calls[4], "toolu_lead_delegate_1").content);
    assert.equal(delegateContent.verificationReport.reason, "verifier_ended_without_report");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("verifier LLM error synthesizes unverified/verifier_error:... and the Lead turn continues", async () => {
  const { store, llm, coordinator } = makeCoordinator([
    { model: "lead-model", content: [toolUse("fusion_delegate", delegateInput(), "toolu_lead_delegate_1")] },
    { model: "worker-model", content: [toolUse("Read", { path: "index.mjs" }, "toolu_worker_read_1")] },
    {
      model: "worker-model",
      content: [
        toolUse("fusion_submit_result", { status: "completed", summary: "已改好 index.mjs", unresolved: [] }, "toolu_worker_submit_1"),
      ],
    },
    new Error("upstream boom"),
    { model: "lead-model", content: [{ type: "text", text: "验收器出错，如实说明。" }] },
  ]);
  try {
    const sessionKey = "verify-error";
    let messages = initialMessages();
    let res = fakeRes();
    assert.equal((await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey })).status, 200);
    const step = continuation(messages, res, "Read", "export const hello = 1");
    messages = step.messages;
    res = fakeRes();
    const turn2 = await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey });
    assert.equal(turn2.status, 200);
    assert.match(bodyText(res), /验收器出错/);

    const task = store.listTasks(1)[0];
    const state = store.loadState(task.taskId);
    assert.equal(state.phase, "REVIEWING");
    assert.equal(state.verification, "unverified");
    assert.equal(state.verificationReport.outcome, "unverified");
    assert.match(state.verificationReport.reason, /^verifier_error:/);
    assert.match(state.verificationReport.reason, /upstream boom/);
    assert.equal(state.verificationReport.checks[0].status, "skipped");
    const delegateContent = JSON.parse(toolResultById(llm.calls[4], "toolu_lead_delegate_1").content);
    assert.match(delegateContent.verificationReport.reason, /^verifier_error:/);
    assert.equal(store.listEvents(task.taskId, 100).some((event) => event.type === "verification/completed"), true);
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---------------------------------------------------------------------------
// abort / cancellation / missing verifier
// ---------------------------------------------------------------------------

test("cancelled verifier tool_result aborts the session to PAUSED with no verification event", async () => {
  const { store, llm, coordinator } = makeCoordinator([
    { model: "lead-model", content: [toolUse("fusion_delegate", delegateInput(), "toolu_lead_delegate_1")] },
    { model: "worker-model", content: [toolUse("Read", { path: "index.mjs" }, "toolu_worker_read_1")] },
    {
      model: "worker-model",
      content: [
        toolUse("fusion_submit_result", { status: "completed", summary: "已改好 index.mjs", unresolved: [] }, "toolu_worker_submit_1"),
      ],
    },
    { model: "worker-model", content: [toolUse("Bash", { command: CHECKS[0].command }, "toolu_verifier_bash_1")] },
  ]);
  try {
    const sessionKey = "verify-cancel";
    let messages = initialMessages();
    let res = fakeRes();
    assert.equal((await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey })).status, 200);
    let step = continuation(messages, res, "Read", "export const hello = 1");
    messages = step.messages;
    res = fakeRes();
    assert.equal((await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey })).status, 200);
    step = continuation(messages, res, "Bash", "Interrupted by user", { isError: true });
    messages = step.messages;
    res = fakeRes();
    const turn3 = await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey });
    assert.equal(turn3.status, 200);
    assert.match(bodyText(res), /已按用户中止当前的验收命令；任务已暂停，可重新发起请求继续。/);
    assert.equal(llm.calls.length, 4, "no verifier LLM call after cancellation");

    const task = store.listTasks(1)[0];
    const state = store.loadState(task.taskId);
    assert.equal(state.phase, "PAUSED");
    assert.equal(state.abortReason, "client_aborted");
    assert.equal(state.verification, "unverified");
    assert.equal(state.verificationReport, undefined);
    assert.equal(
      store.listEvents(task.taskId, 100).some((event) => event.type === "verification/completed"),
      false,
      "no verification/completed event on abort",
    );
    const session = coordinator.session(sessionKey);
    assert.equal(session.aborted, "client_aborted");
    assert.equal(session.verifier, null);
    assert.equal(session.pendingVerification, null);
    assert.equal(session.pendingDelegate, null);
    assert.equal(coordinator.bridge.forSession(sessionKey).length, 0);
  } finally {
    coordinator.close();
    store.close();
  }
});

test("fresh user turn aborts an active verifier and starts a new task with no verification event", async () => {
  const { store, llm, coordinator } = makeCoordinator([
    { model: "lead-model", content: [toolUse("fusion_delegate", delegateInput(), "toolu_lead_delegate_1")] },
    { model: "worker-model", content: [toolUse("Read", { path: "index.mjs" }, "toolu_worker_read_1")] },
    {
      model: "worker-model",
      content: [
        toolUse("fusion_submit_result", { status: "completed", summary: "已改好 index.mjs", unresolved: [] }, "toolu_worker_submit_1"),
      ],
    },
    { model: "worker-model", content: [toolUse("Bash", { command: CHECKS[0].command }, "toolu_verifier_bash_1")] },
    { model: "lead-model", content: [{ type: "text", text: "新请求回答。" }] },
  ]);
  try {
    const sessionKey = "verify-fresh-abort";
    let messages = initialMessages();
    let res = fakeRes();
    assert.equal((await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey })).status, 200);
    const step = continuation(messages, res, "Read", "export const hello = 1");
    messages = step.messages;
    res = fakeRes();
    assert.equal((await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey })).status, 200);
    const verifierBlock = toolUseBlocks(res).find((block) => block.name === "Bash");
    assert.ok(verifierBlock);
    assert.match(verifierBlock.id, /^toolu_fusionv_/);
    const oldTask = store.listTasks(10)[0];
    assert.equal(coordinator.session(sessionKey).verifier !== null, true);

    // Fresh human turn while the verifier is suspended: abort old execution,
    // reset session state, create a new task; no verification event on the old task.
    res = fakeRes();
    const turn3 = await coordinator.handleTurn({
      parsed: requestFor(initialMessages("新请求：先回答这个。")),
      res,
      sessionKey,
    });
    assert.equal(turn3.status, 200);
    assert.match(bodyText(res), /新请求回答/);
    assert.equal(llm.calls.length, 5, "fresh turn does not feed the verifier result or call the verifier again");

    const oldState = store.loadState(oldTask.taskId);
    assert.equal(oldState.phase, "PAUSED");
    assert.equal(oldState.abortReason, "client_aborted");
    assert.equal(oldState.verification, "unverified");
    assert.equal(oldState.verificationReport, undefined);
    assert.equal(
      store.listEvents(oldTask.taskId, 100).some((event) => event.type === "verification/completed"),
      false,
      "no verification/completed event on fresh-turn abort",
    );
    const tasks = store.listTasks(10);
    assert.equal(tasks.length, 2);
    const newTask = tasks.find((task) => task.taskId !== oldTask.taskId);
    assert.ok(newTask);
    assert.equal(store.listEvents(newTask.taskId, 100).some((event) => event.type === "verification/completed"), false);
    const session = coordinator.session(sessionKey);
    assert.equal(session.taskId, newTask.taskId);
    assert.equal(session.aborted, null);
    assert.equal(session.verifier, null);
    assert.equal(session.pendingVerification, null);
    assert.equal(session.pendingDelegate, null);
    assert.equal(coordinator.bridge.forSession(sessionKey).length, 0);
  } finally {
    coordinator.close();
    store.close();
  }
});

test("verifier continuation with no verifier in session returns 409 verifier_missing", async () => {
  const { store, coordinator } = makeCoordinator([]);
  try {
    const sessionKey = "verify-missing";
    const id = coordinator.bridge.nextId("verifier");
    coordinator.bridge.register({ id, owner: "verifier", sessionKey, name: "Bash" });
    const res = fakeRes();
    const result = await coordinator.handleTurn({
      parsed: requestFor([
        { role: "assistant", content: [toolUse("Bash", { command: "true" }, id)] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] },
      ]),
      res,
      sessionKey,
    });
    assert.equal(result.status, 409);
    assert.match(parseBody(res).error.message, /Fusion 验收器已不在/);
    assert.equal(coordinator.session(sessionKey).aborted, "verifier_missing");
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---------------------------------------------------------------------------
// rework: reset verification, fresh verifier runs again
// ---------------------------------------------------------------------------

test("rework after failed verification resets verification and a second verifier run can verify", async () => {
  const reworkFeedback = "请修复失败断言并重新运行验收测试";
  const { store, prompts, llm, coordinator } = makeCoordinator([
    { model: "lead-model", content: [toolUse("fusion_delegate", delegateInput(), "toolu_lead_delegate_1")] },
    { model: "worker-model", content: [toolUse("Read", { path: "index.mjs" }, "toolu_worker_read_1")] },
    {
      model: "worker-model",
      content: [
        toolUse("fusion_submit_result", { status: "completed", summary: "第一版已改好 index.mjs", unresolved: [] }, "toolu_worker_submit_1"),
      ],
    },
    { model: "worker-model", content: [toolUse("Bash", { command: CHECKS[0].command }, "toolu_verifier_bash_1")] },
    {
      model: "worker-model",
      content: [
        toolUse(
          "fusion_submit_verification",
          { summary: "验收失败", checks: [{ id: "check-1", status: "failed", exitCode: 1, summary: "1 failing" }] },
          "toolu_verifier_submit_1",
        ),
      ],
    },
    {
      model: "lead-model",
      content: [toolUse("fusion_delegate", delegateInput({ reworkFeedback }), "toolu_lead_delegate_2")],
    },
    { model: "worker-model", content: [toolUse("Read", { path: "index.mjs" }, "toolu_worker_read_2")] },
    {
      model: "worker-model",
      content: [
        toolUse("fusion_submit_result", { status: "completed", summary: "第二版已修复断言", unresolved: [] }, "toolu_worker_submit_2"),
      ],
    },
    { model: "worker-model", content: [toolUse("Bash", { command: CHECKS[0].command }, "toolu_verifier_bash_2")] },
    {
      model: "worker-model",
      content: [
        toolUse(
          "fusion_submit_verification",
          { summary: "冻结验收命令通过", checks: [{ id: "check-1", status: "passed", exitCode: 0, summary: "1 passing" }] },
          "toolu_verifier_submit_2",
        ),
      ],
    },
    { model: "lead-model", content: [toolUse("fusion_finish_direct", ACCEPT_INPUT, "toolu_lead_finish_1")] },
    { model: "lead-model", content: [{ type: "text", text: "返工后验收通过，已完成。" }] },
  ]);
  try {
    const sessionKey = "verify-rework";
    let messages = initialMessages();
    let res = fakeRes();
    assert.equal((await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey })).status, 200);
    let step = continuation(messages, res, "Read", "export const hello = 1");
    messages = step.messages;
    res = fakeRes();
    assert.equal((await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey })).status, 200);
    step = continuation(messages, res, "Bash", "1 failing");
    messages = step.messages;
    res = fakeRes();
    const turn3 = await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey });
    assert.equal(turn3.status, 200);
    const reworkWorkerCall = toolUseBlocks(res).find((block) => block.name === "Read");
    assert.ok(reworkWorkerCall, "rework restarts the Worker and suspends on its tool call");
    assert.match(reworkWorkerCall.id, /^toolu_fusionw_/);

    const task = store.listTasks(1)[0];
    const afterRework = store.loadState(task.taskId);
    assert.equal(afterRework.phase, "WORKER_RUNNING");
    assert.equal(afterRework.verification, "unverified");
    assert.equal(afterRework.verificationReport, undefined);
    assert.equal(store.listEvents(task.taskId, 100).some((event) => event.type === "work-order/reworked"), true);

    step = continuation(messages, res, "Read", "export const hello = 1");
    messages = step.messages;
    res = fakeRes();
    assert.equal((await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey })).status, 200);
    const secondVerifierCall = llm.calls[8];
    assert.equal(secondVerifierCall.system, prompts.verifier);
    assert.equal(secondVerifierCall.messages[0].role, "user");
    assert.equal(typeof secondVerifierCall.messages[0].content, "string");
    assert.match(secondVerifierCall.messages[0].content, /第二版已修复断言/);
    assert.doesNotMatch(secondVerifierCall.messages[0].content, /第一版已改好/);
    step = continuation(messages, res, "Bash", "1 passing");
    messages = step.messages;
    res = fakeRes();
    const turn5 = await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey });
    assert.equal(turn5.status, 200);
    assert.match(bodyText(res), /返工后验收通过/);

    const state = store.loadState(task.taskId);
    assert.equal(state.phase, "COMPLETED");
    assert.equal(state.verification, "verified");
    assert.equal(state.verificationReport.outcome, "verified");
    assert.equal(state.review.decision, "accept");
    const verificationEvents = store
      .listEvents(task.taskId, 100)
      .filter((event) => event.type === "verification/completed")
      .reverse();
    assert.deepEqual(
      verificationEvents.map((event) => event.payload.verification),
      ["failed", "verified"],
    );
    const finishCall = llm.calls[10];
    const firstResult = JSON.parse(toolResultById(finishCall, "toolu_lead_delegate_1").content);
    assert.equal(firstResult.verification, "failed");
    const reworkResult = JSON.parse(toolResultById(finishCall, "toolu_lead_delegate_2").content);
    assert.equal(reworkResult.verification, "verified");
    assert.equal(reworkResult.verificationReport.checks[0].status, "passed");
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---------------------------------------------------------------------------
// backward compatibility: no checks, explore mode, takeover (v1 limitation)
// ---------------------------------------------------------------------------

test("no checks and explore mode keep the legacy report result shape and never start a verifier", async () => {
  const scenarios = [
    { key: "no-checks", input: delegateInput({ checks: undefined }) },
    { key: "explore-checks", input: { goal: "读一下 index.mjs", brief: "只读探索", mode: "explore", checks: CHECKS } },
  ];
  for (const scenario of scenarios) {
    const { store, prompts, llm, coordinator } = makeCoordinator([
      { model: "lead-model", content: [toolUse("fusion_delegate", scenario.input, "toolu_lead_delegate_1")] },
      { model: "worker-model", content: [toolUse("Read", { path: "index.mjs" }, "toolu_worker_read_1")] },
      {
        model: "worker-model",
        content: [
          toolUse("fusion_submit_result", { status: "completed", summary: "已改好 index.mjs", unresolved: [] }, "toolu_worker_submit_1"),
        ],
      },
      { model: "lead-model", content: [{ type: "text", text: "已完成。" }] },
    ]);
    try {
      const sessionKey = `verify-legacy-${scenario.key}`;
      let messages = initialMessages();
      let res = fakeRes();
      assert.equal((await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey })).status, 200);
      const step = continuation(messages, res, "Read", "export const hello = 1");
      messages = step.messages;
      res = fakeRes();
      const turn2 = await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey });
      assert.equal(turn2.status, 200);
      assert.match(bodyText(res), /已完成/);
      assert.equal(llm.calls.length, 4, "no verifier LLM call");
      assert.equal(llm.calls.some((call) => call.system === prompts.verifier), false);

      const task = store.listTasks(1)[0];
      const state = store.loadState(task.taskId);
      assert.equal(state.verification, "unverified");
      assert.equal(state.verificationReport, undefined);
      assert.equal(
        store.listEvents(task.taskId, 100).some((event) => event.type === "verification/completed"),
        false,
      );
      const delegateContent = JSON.parse(toolResultById(llm.calls[3], "toolu_lead_delegate_1").content);
      assert.equal("verificationReport" in delegateContent, false);
      assert.equal(delegateContent.verification, "unverified");
      assert.equal(delegateContent.automatedChecks, 0);
      assert.equal(
        delegateContent.next,
        "用 fusion_finish_direct 记录 accept（带 requirements 结论），或用 fusion_delegate + reworkFeedback 返工。",
      );
      assert.equal(
        store.listReceipts(task.taskId, 50).some((receipt) => receipt.kind === "verification" || receipt.kind === "verifier_tools"),
        false,
      );
    } finally {
      coordinator.close();
      store.close();
    }
  }
});

test("takeover fusion_submit_result does not trigger verification and resets to unverified", async () => {
  const { store, llm, coordinator } = makeCoordinator([
    { model: "lead-model", content: [toolUse("fusion_delegate", delegateInput(), "toolu_lead_delegate_1")] },
    { model: "worker-model", content: [toolUse("Read", { path: "index.mjs" }, "toolu_worker_read_1")] },
    {
      model: "worker-model",
      content: [
        toolUse("fusion_submit_result", { status: "blocked", summary: "被阻塞", unresolved: ["需要接管"] }, "toolu_worker_submit_1"),
      ],
    },
    { model: "lead-model", content: [toolUse("fusion_takeover", { reason: "Lead 接管修正" }, "toolu_lead_takeover_1")] },
    {
      model: "lead-model",
      content: [
        toolUse(
          "fusion_submit_result",
          { status: "completed", summary: "Lead 修正已完成", unresolved: [] },
          "toolu_lead_submit_1",
        ),
      ],
    },
    { model: "lead-model", content: [toolUse("fusion_finish_direct", ACCEPT_INPUT, "toolu_lead_finish_1")] },
    { model: "lead-model", content: [{ type: "text", text: "接管后完成（未运行自动验收）。" }] },
  ]);
  try {
    const sessionKey = "verify-takeover";
    let messages = initialMessages();
    let res = fakeRes();
    assert.equal((await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey })).status, 200);
    const step = continuation(messages, res, "Read", "export const hello = 1");
    messages = step.messages;
    res = fakeRes();
    const turn2 = await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey });
    assert.equal(turn2.status, 200);
    assert.match(bodyText(res), /接管后完成/);

    const task = store.listTasks(1)[0];
    const state = store.loadState(task.taskId);
    assert.equal(state.phase, "COMPLETED");
    assert.equal(state.verification, "unverified");
    assert.equal(state.verificationReport, undefined);
    assert.equal(state.review.decision, "accept");
    assert.equal(
      store.listEvents(task.taskId, 100).some((event) => event.type === "verification/completed"),
      false,
      "takeover never auto-verifies (documented v1 limitation)",
    );
    const submitResult = JSON.parse(toolResultById(llm.calls[5], "toolu_lead_submit_1").content);
    assert.deepEqual(submitResult, { status: "review-ready", actor: "lead" });
    assert.equal(
      store.listWorkerCalls(task.taskId, 50).some((call) => call.role === "verifier"),
      false,
    );
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---------------------------------------------------------------------------
// profile digest / schema pins
// ---------------------------------------------------------------------------

test("startTask profile digest includes the verifier prompt digest; finish schema gains verificationOverride", async () => {
  const { store, prompts, coordinator } = makeCoordinator([
    { model: "lead-model", content: [{ type: "text", text: "你好" }] },
  ]);
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({
      parsed: requestFor(initialMessages("你好"), { tools: CLIENT_TOOLS }),
      res,
      sessionKey: "verify-profile",
    });
    assert.equal(turn.status, 200);
    const task = store.listTasks(1)[0];
    const profile = store.listEvents(task.taskId, 20).find((event) => event.type === "profile/frozen");
    assert.ok(profile);
    const digests = prompts.digests;
    assert.equal(profile.payload.prompts.verifier, digests.verifier);
    assert.equal(
      profile.payload.digest,
      profileDigest(`${digests.lead}:${digests.worker}:${digests.verifier}:${digests.compact}`),
    );
    assert.notEqual(profile.payload.digest, profileDigest(`${digests.lead}:${digests.worker}:${digests.compact}`));

    // The Lead face stays exactly five tools; finish carries verificationOverride.
    assert.equal(FUSION_TOOL_NAMES.length, 5);
    assert.equal(FUSION_TOOL_NAMES.includes("fusion_submit_verification"), false);
    assert.equal(VERIFICATION_TOOL_DEFINITION.name, "fusion_submit_verification");
    const finish = FUSION_TOOLS.find((tool) => tool.name === "fusion_finish_direct");
    assert.equal(finish.input_schema.properties.verificationOverride.type, "string");
    const delegate = FUSION_TOOLS.find((tool) => tool.name === "fusion_delegate");
    assert.match(delegate.input_schema.properties.checks.description, /独立验收器|shell/);
  } finally {
    coordinator.close();
    store.close();
  }

  // maxVerifierSteps clamp: default 12, clamped [1, 64].
  const store2 = createGatewayStore({ file: ":memory:" });
  try {
    const prompts = loadPrompts();
    const llm = async () => ({ content: [{ type: "text", text: "ok" }], text: "ok", toolUses: [], usage: { input_tokens: 1, output_tokens: 1 } });
    const mk = (value) =>
      createCoordinator({
        store: store2,
        leadRoute: LEAD_ROUTE,
        workerRoute: WORKER_ROUTE,
        prompts,
        callLlm: llm,
        config: value === undefined ? {} : { maxVerifierSteps: value },
      });
    const defaults = mk(undefined);
    const high = mk(100);
    const low = mk(0);
    try {
      assert.equal(defaults.config.maxVerifierSteps, 12);
      assert.equal(high.config.maxVerifierSteps, 64);
      assert.equal(low.config.maxVerifierSteps, 1);
    } finally {
      defaults.close();
      high.close();
      low.close();
    }
  } finally {
    store2.close();
  }
});

test("verification lane: an incomplete verifier carries its unsubmitted last output into the unverified summary", async () => {
  const { store, coordinator } = makeCoordinator([
    { model: "lead-model", content: [toolUse("fusion_delegate", delegateInput(), "toolu_lead_delegate_1")] },
    { model: "worker-model", content: [toolUse("fusion_submit_result", { status: "completed", summary: "已改好 index.mjs", unresolved: [] }, "toolu_worker_submit_1")] },
    { model: "worker-model", content: [{ type: "text", text: "第一条命令通过了，第二条还没跑完" }], stopReason: "max_tokens" },
    { model: "lead-model", content: [{ type: "text", text: "收尾回答" }] },
  ]);
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({ parsed: requestFor(initialMessages()), res, sessionKey: "verify-incomplete" });
    assert.equal(turn.status, 200);
    const task = store.listTasks(1)[0];
    const state = store.loadState(task.taskId);
    assert.equal(state.verification, "unverified");
    assert.equal(state.verificationReport.outcome, "unverified");
    assert.equal(state.verificationReport.reason, "verifier_ended_without_report");
    assert.match(state.verificationReport.summary, /第一条命令通过了，第二条还没跑完/);
    assert.match(state.verificationReport.summary, /未提交，可能被截断/);
    assert.match(bodyText(res), /收尾回答/);
  } finally {
    coordinator.close();
    store.close();
  }
});
