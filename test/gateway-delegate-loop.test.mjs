// gateway/coordinator.mjs delegation loop breaker tests (contract §B):
// exact canonical delegateDigest, per-session/per-task counters reset only in
// startTask, 3x warning merged into inline or pendingDelegate results, 5x
// breaker with zero side effects and receipts, plus fresh-turn reset and
// distinct-delegation isolation.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { createCoordinator, delegateDigest } from "../gateway/coordinator.mjs";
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

const USER_TEXT = "请让 index.mjs 返回 hello，并运行验收测试。";
const REQUIREMENT = "让 index.mjs 返回 hello";
const BASE_INPUT = {
  goal: "让 index.mjs 返回 hello",
  brief: "改 index.mjs",
  requirements: [REQUIREMENT],
  allowedPaths: ["index.mjs"],
};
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
      stopReason: content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn",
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
    config: { maxLeadSteps: 12, ...config },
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

function requestFor(messages, extra = {}) {
  return { model: "auto", stream: false, messages, tools: CLIENT_TOOLS, ...extra };
}

const initialMessages = (text = USER_TEXT) => [{ role: "user", content: [{ type: "text", text }] }];

function continuation(messages, res, toolName, content) {
  const block = toolUseBlocks(res).find((item) => item.name === toolName);
  assert.ok(block, `response must carry tool_use ${toolName}`);
  return {
    block,
    messages: [
      ...messages,
      { role: "assistant", content: [block] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: block.id, content }] },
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

function warningText(count, digest) {
  return `[循环警告] fusion_delegate 已第 ${count} 次收到完全相同的请求（digest ${digest}）。不要原样重试；请改变目标/简报，补充新的 reworkFeedback，或向用户说明阻碍。`;
}

function workerRead(id) {
  return { model: "worker-model", content: [toolUse("Read", { path: "index.mjs" }, id)] };
}

function workerSubmit(id, summary = "已改好 index.mjs") {
  return {
    model: "worker-model",
    content: [toolUse("fusion_submit_result", { status: "completed", summary, unresolved: [] }, id)],
  };
}

// ---------------------------------------------------------------------------
// B1: delegateDigest
// ---------------------------------------------------------------------------

test("delegateDigest: exact canonical sha256 and whitespace-collapse equivalence", () => {
  const input = {
    mode: "implement",
    goal: "  Fix   the bug  ",
    brief: "Edit\tindex.mjs",
    constraints: ["  keep   API ", ""],
    requirements: ["让 index.mjs 返回 hello"],
    allowedPaths: [" index.mjs "],
    checks: [
      {
        id: "check-1",
        command: "node  --test  test/a.test.mjs",
        kind: "test",
        parser: "tap",
        timeoutSeconds: 60,
        definitionPaths: ["test/a.test.mjs"],
      },
    ],
    reworkFeedback: " fix   tests ",
    block: false,
    unknownKey: { ignored: true },
  };
  const canonical = {
    mode: "implement",
    goal: "Fix the bug",
    brief: "Edit index.mjs",
    constraints: ["keep API"],
    requirements: ["让 index.mjs 返回 hello"],
    allowedPaths: ["index.mjs"],
    checks: [
      {
        id: "check-1",
        command: "node --test test/a.test.mjs",
        kind: "test",
        parser: "tap",
        timeoutSeconds: 60,
        definitionPaths: ["test/a.test.mjs"],
      },
    ],
    reworkFeedback: "fix tests",
  };
  const expected = createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex").slice(0, 16);
  assert.match(expected, /^[0-9a-f]{16}$/);
  assert.equal(delegateDigest(input), expected);

  // Whitespace / omitted-vs-empty / block / unknown keys normalize identically.
  const equivalent = {
    mode: "implement",
    goal: "Fix the bug",
    brief: "Edit index.mjs",
    constraints: ["keep API", "   "],
    requirements: ["让 index.mjs\t返回 hello"],
    allowedPaths: ["index.mjs", ""],
    checks: [
      {
        id: "check-1",
        command: " node --test test/a.test.mjs ",
        kind: "test",
        parser: "tap",
        timeoutSeconds: 60,
        definitionPaths: ["test/a.test.mjs"],
      },
    ],
    reworkFeedback: "fix tests",
    block: true, // ignored by v1
    somethingElse: 42,
  };
  assert.equal(delegateDigest(equivalent), expected);
  assert.equal(delegateDigest({ ...input, block: undefined, unknownKey: undefined }), expected);
  assert.equal(delegateDigest({}), delegateDigest({ mode: "bogus-mode", goal: "   ", brief: "", constraints: [], requirements: [], allowedPaths: [], checks: [], reworkFeedback: " " }));
  assert.equal(delegateDigest(null), delegateDigest(undefined));
});

test("delegateDigest: case sensitivity, mode default, list order, checks and reworkFeedback changes", () => {
  const base = delegateDigest({ goal: "Fix the bug", brief: "Edit index.mjs", allowedPaths: ["a", "b"] });
  // Case is preserved and changes the digest.
  assert.notEqual(base, delegateDigest({ goal: "fix the bug", brief: "Edit index.mjs", allowedPaths: ["a", "b"] }));
  assert.notEqual(delegateDigest({ goal: "Fix the bug", brief: "RUN node --test" }), delegateDigest({ goal: "Fix the bug", brief: "run node --test" }));
  assert.notEqual(
    delegateDigest({ goal: "g", brief: "b", checks: [{ id: "c", command: "npm test", kind: "test" }] }),
    delegateDigest({ goal: "g", brief: "b", checks: [{ id: "c", command: "NPM TEST", kind: "test" }] }),
  );
  // Mode defaults to implement; explicit implement matches; explore/text differ.
  assert.equal(base, delegateDigest({ mode: "implement", goal: "Fix the bug", brief: "Edit index.mjs", allowedPaths: ["a", "b"] }));
  assert.equal(base, delegateDigest({ mode: "not-a-mode", goal: "Fix the bug", brief: "Edit index.mjs", allowedPaths: ["a", "b"] }));
  assert.notEqual(base, delegateDigest({ mode: "explore", goal: "Fix the bug", brief: "Edit index.mjs", allowedPaths: ["a", "b"] }));
  assert.notEqual(base, delegateDigest({ mode: "text", goal: "Fix the bug", brief: "Edit index.mjs", allowedPaths: ["a", "b"] }));
  // List order is preserved.
  assert.notEqual(base, delegateDigest({ goal: "Fix the bug", brief: "Edit index.mjs", allowedPaths: ["b", "a"] }));
  assert.notEqual(
    delegateDigest({ goal: "g", brief: "b", constraints: ["one", "two"] }),
    delegateDigest({ goal: "g", brief: "b", constraints: ["two", "one"] }),
  );
  assert.notEqual(
    delegateDigest({ goal: "g", brief: "b", requirements: ["one", "two"] }),
    delegateDigest({ goal: "g", brief: "b", requirements: ["two", "one"] }),
  );
  // Checks and reworkFeedback are included.
  assert.notEqual(
    delegateDigest({ goal: "g", brief: "b", checks: [{ id: "c", command: "npm test", kind: "test" }] }),
    delegateDigest({ goal: "g", brief: "b", checks: [{ id: "c", command: "npm run lint", kind: "test" }] }),
  );
  assert.notEqual(delegateDigest({ goal: "g", brief: "b" }), delegateDigest({ goal: "g", brief: "b", reworkFeedback: "fix it" }));
  assert.notEqual(
    delegateDigest({ goal: "g", brief: "b", reworkFeedback: "fix A" }),
    delegateDigest({ goal: "g", brief: "b", reworkFeedback: "fix B" }),
  );
  // block is ignored even when it is the only difference.
  assert.equal(delegateDigest({ goal: "g", brief: "b", block: false }), delegateDigest({ goal: "g", brief: "b", block: true }));
});

// ---------------------------------------------------------------------------
// B2/B3: repeated identical delegate chain (counts 1..5)
// ---------------------------------------------------------------------------

test("repeated identical delegate: warning at 3-4, breaker at 5 with zero side effects, receipts once", async () => {
  const digest = delegateDigest(BASE_INPUT);
  const { store, llm, coordinator } = makeCoordinator([
    { model: "lead-model", content: [toolUse("fusion_delegate", BASE_INPUT, "toolu_lead_delegate_1")] },
    workerRead("toolu_worker_read_1"),
    workerSubmit("toolu_worker_submit_1"),
    { model: "lead-model", content: [toolUse("fusion_delegate", BASE_INPUT, "toolu_lead_delegate_2")] },
    { model: "lead-model", content: [toolUse("fusion_delegate", BASE_INPUT, "toolu_lead_delegate_3")] },
    { model: "lead-model", content: [toolUse("fusion_delegate", BASE_INPUT, "toolu_lead_delegate_4")] },
    { model: "lead-model", content: [toolUse("fusion_delegate", BASE_INPUT, "toolu_lead_delegate_5")] },
    { model: "lead-model", content: [{ type: "text", text: "已改变方案并说明阻碍。" }] },
  ]);
  try {
    const sessionKey = "loop-chain";
    let messages = initialMessages();
    let res = fakeRes();
    const turn1 = await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey });
    assert.equal(turn1.status, 200);
    const workerBlock = toolUseBlocks(res).find((block) => block.name === "Read");
    assert.ok(workerBlock, "count 1 executes and the Worker tool call reaches the client");
    assert.match(workerBlock.id, /^toolu_fusionw_/);

    const step2 = continuation(messages, res, "Read", "export const hello = 1");
    messages = step2.messages;
    res = fakeRes();
    const turn2 = await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey });
    assert.equal(turn2.status, 200);
    assert.match(bodyText(res), /已改变方案/);

    const task = store.listTasks(1)[0];
    const state = store.loadState(task.taskId);
    assert.equal(state.phase, "REVIEWING", "breaker leaves the task state unchanged");
    assert.equal(state.verification, "unverified");
    assert.equal(state.currentWorkOrder.id.length > 0, true);
    assert.equal(state.revision, 1);

    // Exactly the first delegate produced a work order / events; attempts 2-5 had no side effects.
    assert.equal(store.workOrders(task.taskId).length, 1);
    const events = store.listEvents(task.taskId, 100);
    const eventTypes = events.map((event) => event.type);
    assert.deepEqual(
      [...eventTypes].sort(),
      ["child/accepted", "intent/chosen", "profile/frozen", "report/submitted", "task/created", "work-order/prepared"],
    );
    assert.equal(eventTypes.filter((type) => type === "work-order/prepared").length, 1);
    assert.equal(eventTypes.filter((type) => type === "child/accepted").length, 1);
    assert.equal(eventTypes.filter((type) => type === "report/submitted").length, 1);
    assert.equal(eventTypes.includes("work-order/reworked"), false);
    assert.equal(store.listWorkerCalls(task.taskId, 50).length, 2);
    assert.equal(llm.calls.filter((call) => call.model === "worker-model").length, 2, "no extra Worker/verifier LLM calls");
    assert.equal(llm.calls.length, 8, "lead delegate + 2 worker calls + 4 repeated delegate attempts + final lead text");

    const receipts = store.listReceipts(task.taskId, 100);
    const warnings = receipts.filter((receipt) => receipt.kind === "delegate_loop_warning");
    assert.equal(warnings.length, 1, "delegate_loop_warning receipt exactly once");
    assert.deepEqual(warnings[0].payload, { digest, repeats: 3, mode: "implement" });
    const breakers = receipts.filter((receipt) => receipt.kind === "delegate_loop_breaker");
    assert.equal(breakers.length, 1, "delegate_loop_breaker receipt exactly once");
    assert.deepEqual(breakers[0].payload, { digest, repeats: 5, mode: "implement" });

    const finalCall = llm.calls[7];
    const first = JSON.parse(toolResultById(finalCall, "toolu_lead_delegate_1").content);
    assert.equal(first.status, "review-ready");

    const second = toolResultById(finalCall, "toolu_lead_delegate_2");
    assert.equal(second.is_error, true);
    assert.match(second.content, /已有 Worker 报告/);
    assert.equal(second.content.includes("循环警告"), false, "count 2 has no warning");
    assert.equal(second.content.includes("loopWarning"), false);

    const third = toolResultById(finalCall, "toolu_lead_delegate_3");
    assert.equal(third.is_error, true);
    assert.ok(third.content.includes(warningText(3, digest)), "count 3 merges the warning into the error result");
    assert.equal(third.content.includes(`已第 3 次`), true);
    assert.equal(third.content.endsWith(warningText(3, digest)), true, "plain-text result appends the warning after a blank line");
    assert.match(third.content, /已有 Worker 报告/);

    const fourth = toolResultById(finalCall, "toolu_lead_delegate_4");
    assert.equal(fourth.is_error, true);
    assert.ok(fourth.content.includes(warningText(4, digest)), "count 4 executes with warning but no extra receipt");
    assert.equal(fourth.content.includes(`已第 4 次`), true);

    const fifth = toolResultById(finalCall, "toolu_lead_delegate_5");
    assert.equal(fifth.is_error, true);
    const breaker = JSON.parse(fifth.content);
    assert.equal(breaker.status, "blocked");
    assert.equal(breaker.code, "delegate_loop_breaker");
    assert.equal(breaker.repeats, 5);
    assert.equal(breaker.digest, digest);
    assert.equal(
      breaker.message,
      "已拒绝第 5 次完全相同的 fusion_delegate（相同 goal/brief/约束/要求/路径/检查/reworkFeedback）；重复调用已熔断，未创建工单、未调用 Worker。请改变方案或向用户说明阻碍。",
    );
    assert.equal(breaker.next, "不要再原样调用 fusion_delegate；请换简报/反馈，或停下来向用户报告问题。");
  } finally {
    coordinator.close();
    store.close();
  }
});

test("breaker at 5 with validation-failing input: zero work order, zero worker calls, warnings attach to errors", async () => {
  const badInput = {
    goal: "让 index.mjs 返回 hello",
    brief: "改 index.mjs",
    requirements: ["不存在的要求"],
    allowedPaths: ["index.mjs"],
  };
  const digest = delegateDigest(badInput);
  const { store, llm, coordinator } = makeCoordinator([
    { model: "lead-model", content: [toolUse("fusion_delegate", badInput, "toolu_lead_bad_1")] },
    { model: "lead-model", content: [toolUse("fusion_delegate", badInput, "toolu_lead_bad_2")] },
    { model: "lead-model", content: [toolUse("fusion_delegate", badInput, "toolu_lead_bad_3")] },
    { model: "lead-model", content: [toolUse("fusion_delegate", badInput, "toolu_lead_bad_4")] },
    { model: "lead-model", content: [toolUse("fusion_delegate", badInput, "toolu_lead_bad_5")] },
    { model: "lead-model", content: [{ type: "text", text: "无法按该要求委派。" }] },
  ]);
  try {
    const sessionKey = "loop-validation";
    const res = fakeRes();
    const turn = await coordinator.handleTurn({ parsed: requestFor(initialMessages()), res, sessionKey });
    assert.equal(turn.status, 200);
    assert.match(bodyText(res), /无法按该要求委派/);
    assert.equal(llm.calls.length, 6);
    assert.equal(llm.calls.some((call) => call.model === "worker-model"), false, "validation failures never call the Worker");

    const task = store.listTasks(1)[0];
    assert.equal(store.workOrders(task.taskId).length, 0);
    const events = store.listEvents(task.taskId, 100).map((event) => event.type);
    assert.equal(events.includes("work-order/prepared"), false);
    assert.equal(events.includes("child/accepted"), false);
    const state = store.loadState(task.taskId);
    assert.equal(state.currentWorkOrder, undefined);
    assert.equal(state.phase === "COMPLETED", false);

    const receipts = store.listReceipts(task.taskId, 100);
    const warnings = receipts.filter((receipt) => receipt.kind === "delegate_loop_warning");
    assert.equal(warnings.length, 1);
    assert.deepEqual(warnings[0].payload, { digest, repeats: 3, mode: "implement" });
    const breakers = receipts.filter((receipt) => receipt.kind === "delegate_loop_breaker");
    assert.equal(breakers.length, 1);
    assert.deepEqual(breakers[0].payload, { digest, repeats: 5, mode: "implement" });

    const finalCall = llm.calls[5];
    for (const id of ["toolu_lead_bad_1", "toolu_lead_bad_2"]) {
      const block = toolResultById(finalCall, id);
      assert.equal(block.is_error, true);
      assert.equal(block.content.includes("循环警告"), false);
    }
    for (const [id, count] of [
      ["toolu_lead_bad_3", 3],
      ["toolu_lead_bad_4", 4],
    ]) {
      const block = toolResultById(finalCall, id);
      assert.equal(block.is_error, true);
      assert.ok(block.content.includes(warningText(count, digest)), `validation error count ${count} carries the warning`);
      assert.match(block.content, /要求/);
    }
    const fifth = toolResultById(finalCall, "toolu_lead_bad_5");
    assert.equal(fifth.is_error, true);
    const breaker = JSON.parse(fifth.content);
    assert.equal(breaker.code, "delegate_loop_breaker");
    assert.equal(breaker.repeats, 5);
    assert.equal(breaker.digest, digest);
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---------------------------------------------------------------------------
// B2: fresh user turn resets the counter
// ---------------------------------------------------------------------------

test("fresh user turn resets delegateLoops: identical delegate on the next task starts at count 1", async () => {
  const { store, llm, coordinator } = makeCoordinator([
    { model: "lead-model", content: [toolUse("fusion_delegate", BASE_INPUT, "toolu_lead_delegate_1")] },
    workerRead("toolu_worker_read_1"),
    { model: "lead-model", content: [toolUse("fusion_delegate", BASE_INPUT, "toolu_lead_delegate_2")] },
    workerRead("toolu_worker_read_2"),
    workerSubmit("toolu_worker_submit_2"),
    { model: "lead-model", content: [{ type: "text", text: "第二个任务完成。" }] },
  ]);
  try {
    const sessionKey = "loop-fresh";
    let messages = initialMessages();
    let res = fakeRes();
    const turn1 = await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey });
    assert.equal(turn1.status, 200);
    const firstWorkerBlock = toolUseBlocks(res).find((block) => block.name === "Read");
    assert.ok(firstWorkerBlock);
    const oldTask = store.listTasks(10)[0];

    // Second fresh user turn on the same sessionKey: abort old Worker, new task,
    // delegateLoops reset so the identical input counts as 1 with no warning.
    messages = initialMessages();
    res = fakeRes();
    const turn2 = await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey });
    assert.equal(turn2.status, 200);
    const secondWorkerBlock = toolUseBlocks(res).find((block) => block.name === "Read");
    assert.ok(secondWorkerBlock, "count 1 executes on the fresh task");
    assert.notEqual(secondWorkerBlock.id, firstWorkerBlock.id);

    const tasks = store.listTasks(10);
    assert.equal(tasks.length, 2);
    const freshTask = tasks.find((task) => task.taskId !== oldTask.taskId);
    assert.ok(freshTask);
    assert.equal(store.loadState(oldTask.taskId).phase, "PAUSED");
    assert.equal(store.loadState(oldTask.taskId).abortReason, "client_aborted");
    assert.equal(store.loadState(freshTask.taskId).phase, "WORKER_RUNNING");
    const session = coordinator.session(sessionKey);
    assert.equal(session.delegateLoops.size, 1);
    const [[digest, entry]] = [...session.delegateLoops.entries()];
    assert.equal(digest, delegateDigest(BASE_INPUT));
    assert.deepEqual(entry, { count: 1, warned: false, broke: false });

    const step3 = continuation(messages, res, "Read", "export const hello = 1");
    messages = step3.messages;
    res = fakeRes();
    const turn3 = await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey });
    assert.equal(turn3.status, 200);
    assert.match(bodyText(res), /第二个任务完成/);
    const finalCall = llm.calls[5];
    const freshDelegateResult = JSON.parse(toolResultById(finalCall, "toolu_lead_delegate_2").content);
    assert.equal(freshDelegateResult.status, "review-ready");
    assert.equal("loopWarning" in freshDelegateResult, false);

    for (const task of tasks) {
      const loopReceipts = store
        .listReceipts(task.taskId, 100)
        .filter((receipt) => receipt.kind === "delegate_loop_warning" || receipt.kind === "delegate_loop_breaker");
      assert.equal(loopReceipts.length, 0, "no loop receipts before the reset threshold");
    }
    assert.equal(store.listEvents(freshTask.taskId, 100).filter((event) => event.type === "work-order/prepared").length, 1);
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---------------------------------------------------------------------------
// B3: warning on the suspended delegate path (pendingDelegate.loopWarning)
// ---------------------------------------------------------------------------

test("suspended delegate path carries pendingDelegate.loopWarning into the resolved tool_result JSON", async () => {
  const feedback = "请修复失败断言并重新运行验收测试";
  const reworkInput = { ...BASE_INPUT, reworkFeedback: feedback };
  const reworkDigest = delegateDigest(reworkInput);
  const { store, llm, coordinator } = makeCoordinator([
    { model: "lead-model", content: [toolUse("fusion_delegate", BASE_INPUT, "toolu_lead_delegate_1")] },
    workerRead("toolu_worker_read_1"),
    workerSubmit("toolu_worker_submit_1"),
    { model: "lead-model", content: [toolUse("fusion_delegate", reworkInput, "toolu_lead_rework_1")] },
    workerRead("toolu_worker_read_2"),
    workerSubmit("toolu_worker_submit_2"),
    { model: "lead-model", content: [toolUse("fusion_delegate", reworkInput, "toolu_lead_rework_2")] },
    workerRead("toolu_worker_read_3"),
    workerSubmit("toolu_worker_submit_3"),
    { model: "lead-model", content: [toolUse("fusion_delegate", reworkInput, "toolu_lead_rework_3")] },
    workerRead("toolu_worker_read_4"),
    workerSubmit("toolu_worker_submit_4"),
    { model: "lead-model", content: [{ type: "text", text: "已收到循环警告并停止原样重试。" }] },
  ]);
  try {
    const sessionKey = "loop-suspend-warning";
    let messages = initialMessages();
    let res = fakeRes();
    // Turn 1: delegate #1 -> worker Read
    assert.equal((await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey })).status, 200);
    let step = continuation(messages, res, "Read", "export const hello = 1");
    // Turn 2: worker report -> rework #1 (count 1) -> worker Read
    messages = step.messages;
    res = fakeRes();
    assert.equal((await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey })).status, 200);
    step = continuation(messages, res, "Read", "export const hello = 1");
    // Turn 3: worker report -> rework #2 (count 2) -> worker Read
    messages = step.messages;
    res = fakeRes();
    assert.equal((await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey })).status, 200);
    step = continuation(messages, res, "Read", "export const hello = 1");
    // Turn 4: worker report -> rework #3 (count 3 warning) -> worker Read suspended
    messages = step.messages;
    res = fakeRes();
    const turn4 = await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey });
    assert.equal(turn4.status, 200);
    assert.ok(toolUseBlocks(res).find((block) => block.name === "Read"), "rework #3 executes and suspends on Worker Read");

    const task = store.listTasks(1)[0];
    const session = coordinator.session(sessionKey);
    assert.ok(session.pendingDelegate);
    assert.equal(session.pendingDelegate.toolUseId, "toolu_lead_rework_3");
    assert.equal(session.pendingDelegate.loopWarning, warningText(3, reworkDigest));
    const afterTurn4Receipts = store.listReceipts(task.taskId, 100);
    const warnings = afterTurn4Receipts.filter((receipt) => receipt.kind === "delegate_loop_warning");
    assert.equal(warnings.length, 1);
    assert.deepEqual(warnings[0].payload, { digest: reworkDigest, repeats: 3, mode: "implement" });
    assert.equal(afterTurn4Receipts.some((receipt) => receipt.kind === "delegate_loop_breaker"), false);
    assert.equal(store.loadState(task.taskId).reworkRounds, 3);

    step = continuation(messages, res, "Read", "export const hello = 1");
    messages = step.messages;
    res = fakeRes();
    const turn5 = await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey });
    assert.equal(turn5.status, 200);
    assert.match(bodyText(res), /已收到循环警告/);
    assert.equal(session.pendingDelegate, null);

    const finalCall = llm.calls[12];
    const warned = JSON.parse(toolResultById(finalCall, "toolu_lead_rework_3").content);
    assert.equal(warned.status, "review-ready");
    assert.equal(warned.verification, "unverified");
    assert.equal(warned.loopWarning, warningText(3, reworkDigest));
    assert.match(warned.loopWarning, /已第 3 次/);
    for (const id of ["toolu_lead_rework_1", "toolu_lead_rework_2"]) {
      const earlier = JSON.parse(toolResultById(finalCall, id).content);
      assert.equal(earlier.status, "review-ready");
      assert.equal("loopWarning" in earlier, false, "counts 1-2 carry no warning");
    }
    const loopMap = session.delegateLoops;
    assert.equal(loopMap.get(delegateDigest(BASE_INPUT)).count, 1);
    assert.deepEqual(loopMap.get(reworkDigest), { count: 3, warned: true, broke: false });
    assert.equal(
      store.listReceipts(task.taskId, 100).some((receipt) => receipt.kind === "delegate_loop_breaker"),
      false,
    );
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---------------------------------------------------------------------------
// B2: distinct delegations / distinct rework feedback are unaffected
// ---------------------------------------------------------------------------

test("distinct rework feedback gets independent counters and never triggers warnings", async () => {
  const { store, llm, coordinator } = makeCoordinator([
    { model: "lead-model", content: [toolUse("fusion_delegate", BASE_INPUT, "toolu_lead_delegate_1")] },
    workerRead("toolu_worker_read_1"),
    workerSubmit("toolu_worker_submit_1"),
    {
      model: "lead-model",
      content: [toolUse("fusion_delegate", { ...BASE_INPUT, reworkFeedback: "先修复断言 A" }, "toolu_lead_rework_1")],
    },
    workerRead("toolu_worker_read_2"),
    workerSubmit("toolu_worker_submit_2"),
    {
      model: "lead-model",
      content: [toolUse("fusion_delegate", { ...BASE_INPUT, reworkFeedback: "再修复断言 B" }, "toolu_lead_rework_2")],
    },
    workerRead("toolu_worker_read_3"),
    workerSubmit("toolu_worker_submit_3"),
    { model: "lead-model", content: [toolUse("fusion_finish_direct", ACCEPT_INPUT, "toolu_lead_finish_1")] },
    { model: "lead-model", content: [{ type: "text", text: "完成。" }] },
  ]);
  try {
    const sessionKey = "loop-distinct";
    let messages = initialMessages();
    let res = fakeRes();
    assert.equal((await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey })).status, 200);
    let step = continuation(messages, res, "Read", "export const hello = 1");
    messages = step.messages;
    res = fakeRes();
    assert.equal((await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey })).status, 200);
    step = continuation(messages, res, "Read", "export const hello = 1");
    messages = step.messages;
    res = fakeRes();
    assert.equal((await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey })).status, 200);
    step = continuation(messages, res, "Read", "export const hello = 1");
    messages = step.messages;
    res = fakeRes();
    const turn4 = await coordinator.handleTurn({ parsed: requestFor(messages), res, sessionKey });
    assert.equal(turn4.status, 200);
    assert.match(bodyText(res), /完成/);

    const task = store.listTasks(1)[0];
    const state = store.loadState(task.taskId);
    assert.equal(state.phase, "COMPLETED");
    assert.equal(state.reworkRounds, 2);
    const receipts = store.listReceipts(task.taskId, 100);
    assert.equal(receipts.some((receipt) => receipt.kind === "delegate_loop_warning"), false);
    assert.equal(receipts.some((receipt) => receipt.kind === "delegate_loop_breaker"), false);

    const finalCall = llm.calls[10];
    for (const id of ["toolu_lead_rework_1", "toolu_lead_rework_2"]) {
      const content = JSON.parse(toolResultById(finalCall, id).content);
      assert.equal(content.status, "review-ready");
      assert.equal("loopWarning" in content, false);
    }
    const session = coordinator.session(sessionKey);
    assert.equal(session.delegateLoops.size, 3);
    assert.equal(session.delegateLoops.get(delegateDigest(BASE_INPUT)).count, 1);
    assert.equal(session.delegateLoops.get(delegateDigest({ ...BASE_INPUT, reworkFeedback: "先修复断言 A" })).count, 1);
    assert.equal(session.delegateLoops.get(delegateDigest({ ...BASE_INPUT, reworkFeedback: "再修复断言 B" })).count, 1);
  } finally {
    coordinator.close();
    store.close();
  }
});
