// gateway/store.mjs + gateway/coordinator.mjs usage telemetry: the
// gateway_usage table, recordUsage/usageForTask, the per-step Lead/Worker rows
// written beside the existing receipts, and the fusion_read_state `usage` block.
// Telemetry is best-effort: no failure on this path may change a turn's result.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createCoordinator } from "../gateway/coordinator.mjs";
import { GATEWAY_SCHEMA_VERSION, createGatewayStore } from "../gateway/store.mjs";
import { loadPrompts } from "../gateway/prompts.mjs";

const LEAD_ROUTE = { providerId: "magpie", modelId: "opendesign/deepseek-v4.1-flash", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k" };
const WORKER_ROUTE = { providerId: "magpie", modelId: "kiro/claude-opus-5.5", baseUrl: "http://127.0.0.1:2/v1", apiKey: "k" };

function zeroBucket() {
  return { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

function zeroSummary() {
  return { lead: zeroBucket(), worker: zeroBucket(), total: zeroBucket() };
}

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

function usageRows(store) {
  return store.db
    .prepare(
      `SELECT task_id, session_key, role, provider, model, step, input_tokens, output_tokens,
              cache_read_tokens, cache_write_tokens, duration_ms, at
         FROM gateway_usage ORDER BY at, id`,
    )
    .all();
}

function toolUse(name, input, id) {
  return { type: "tool_use", id, name, input };
}

/** Scripted LLM: one queue of responses; every call carries the same usage. */
function scriptedLlm(scripts, usage) {
  const queue = [...scripts];
  const calls = [];
  const fn = async (request) => {
    calls.push(request);
    const next = queue.shift() ?? { content: [{ type: "text", text: "好" }] };
    const content = next.content ?? [];
    return {
      message: { content },
      content,
      text: content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join(""),
      toolUses: content.filter((block) => block.type === "tool_use"),
      usage,
      stopReason: content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn",
      durationMs: 77,
    };
  };
  fn.calls = calls;
  return fn;
}

const USAGE = { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 5 };

// ---- store -----------------------------------------------------------------

test("store: recordUsage rows aggregate into usageForTask (lead / worker / total)", () => {
  const store = createGatewayStore({ file: ":memory:" });
  try {
    assert.equal(
      store.recordUsage({
        taskId: "task-u1",
        sessionKey: "sess-u1",
        role: "lead",
        provider: "opendesign",
        model: "opendesign/deepseek-v4.1-flash",
        step: 1,
        usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 5 },
        durationMs: 12,
      }),
      true,
    );
    assert.equal(
      store.recordUsage({
        taskId: "task-u1",
        sessionKey: "sess-u1",
        role: "lead",
        provider: "opendesign",
        model: "opendesign/deepseek-v4.1-flash",
        step: 2,
        usage: { input_tokens: 50, output_tokens: 10 },
        durationMs: 8,
      }),
      true,
    );
    assert.equal(
      store.recordUsage({
        taskId: "task-u1",
        sessionKey: "sess-u1",
        role: "worker",
        provider: "kiro",
        model: "kiro/claude-opus-5.5",
        step: 1,
        usage: { input_tokens: 40, output_tokens: 8, cache_read_input_tokens: 10 },
        durationMs: 30,
      }),
      true,
    );

    const summary = store.usageForTask("task-u1");
    assert.deepEqual(summary.lead, { calls: 2, input: 150, output: 30, cacheRead: 30, cacheWrite: 5 });
    assert.deepEqual(summary.worker, { calls: 1, input: 40, output: 8, cacheRead: 10, cacheWrite: 0 });
    assert.deepEqual(summary.total, { calls: 3, input: 190, output: 38, cacheRead: 40, cacheWrite: 5 });

    const rows = usageRows(store);
    assert.equal(rows.length, 3);
    const firstLead = rows.find((row) => row.role === "lead" && row.step === 1);
    assert.equal(firstLead.task_id, "task-u1");
    assert.equal(firstLead.session_key, "sess-u1");
    assert.equal(firstLead.provider, "opendesign");
    assert.equal(firstLead.model, "opendesign/deepseek-v4.1-flash");
    assert.equal(firstLead.input_tokens, 100);
    assert.equal(firstLead.output_tokens, 20);
    assert.equal(firstLead.cache_read_tokens, 30);
    assert.equal(firstLead.cache_write_tokens, 5);
    assert.equal(firstLead.duration_ms, 12);
    assert.equal(typeof firstLead.at, "string");
    // Missing cache counters are stored as 0, not null (the column is a count).
    const secondLead = rows.find((row) => row.role === "lead" && row.step === 2);
    assert.equal(secondLead.cache_read_tokens, 0);
    assert.equal(secondLead.cache_write_tokens, 0);
  } finally {
    store.close();
  }
});

test("store: usageForTask is all-zero for empty/unknown/missing ids and never throws", () => {
  const store = createGatewayStore({ file: ":memory:" });
  try {
    assert.deepEqual(store.usageForTask("no-such-task"), zeroSummary());
    assert.deepEqual(store.usageForTask("   "), zeroSummary());
    assert.deepEqual(store.usageForTask(null), zeroSummary());
    assert.deepEqual(store.usageForTask(undefined), zeroSummary());
    // recordUsage without a task id is a no-op, not an exception.
    assert.equal(store.recordUsage({}), false);
    assert.equal(store.recordUsage(null), false);
    assert.equal(store.recordUsage({ taskId: "   ", role: "lead" }), false);
    assert.equal(usageRows(store).length, 0);
    // Non-finite counters degrade to 0; identity columns degrade to null.
    assert.equal(store.recordUsage({ taskId: "t-bad", role: "lead", usage: { input_tokens: "x", output_tokens: null } }), true);
    const row = usageRows(store)[0];
    assert.equal(row.input_tokens, 0);
    assert.equal(row.output_tokens, 0);
    assert.equal(row.step, null);
    assert.equal(row.duration_ms, null);
    assert.equal(row.provider, null);
    assert.equal(row.model, null);
  } finally {
    store.close();
  }
});

test("store: recordUsage/usageForTask stay silent on a closed database", () => {
  const store = createGatewayStore({ file: ":memory:" });
  store.close();
  assert.equal(store.recordUsage({ taskId: "t-closed", role: "lead", usage: USAGE }), false);
  assert.deepEqual(store.usageForTask("t-closed"), zeroSummary());
});

// ---- store hardening (2026-11-26) -------------------------------------------

test("store: gateway_usage carries the (session_key, at DESC) index", () => {
  const store = createGatewayStore({ file: ":memory:" });
  try {
    const indexes = store.db.prepare("PRAGMA index_list('gateway_usage')").all().map((row) => String(row.name));
    assert.ok(indexes.includes("gateway_usage_session"), `missing gateway_usage_session in ${JSON.stringify(indexes)}`);
    const columns = store.db
      .prepare("PRAGMA index_info('gateway_usage_session')")
      .all()
      .map((row) => String(row.name));
    assert.deepEqual(columns, ["session_key", "at"]);
  } finally {
    store.close();
  }
});

test("store: an existing schema_version is kept (with one warning), never overwritten", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-gateway-version-"));
  const file = path.join(dir, "gateway.db");
  const readVersion = (store) => String(store.db.prepare("SELECT value FROM gateway_meta WHERE key = 'schema_version'").get().value);
  try {
    const first = createGatewayStore({ file });
    assert.equal(readVersion(first), String(GATEWAY_SCHEMA_VERSION), "a fresh database gets the current constant");
    first.db.prepare("UPDATE gateway_meta SET value = '999' WHERE key = 'schema_version'").run();
    first.close();

    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.map(String).join(" "));
    let second;
    try {
      second = createGatewayStore({ file });
    } finally {
      console.warn = originalWarn;
    }
    try {
      assert.equal(readVersion(second), "999", "the stored value survives the reopen");
      assert.equal(warnings.length, 1, "exactly one warning");
      assert.match(warnings[0], /schema_version/);
      assert.match(warnings[0], /999/);
    } finally {
      second.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- coordinator: lead ------------------------------------------------------

test("coordinator: a Lead step records one gateway_usage row with the real route and cache counters", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const llm = scriptedLlm([{ content: [{ type: "text", text: "你好" }] }], USAGE);
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
    config: { maxLeadSteps: 4 },
  });
  const sessionKey = "usage-lead-turn";
  try {
    const turn = await coordinator.handleTurn({
      parsed: { model: "auto", stream: false, messages: [{ role: "user", content: [{ type: "text", text: "在吗？" }] }], tools: [] },
      res: fakeRes(),
      sessionKey,
    });
    assert.equal(turn.status, 200);
    const task = store.listTasks(1)[0];
    const rows = usageRows(store).filter((row) => row.task_id === task.taskId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].role, "lead");
    assert.equal(rows[0].session_key, sessionKey);
    // provider comes from the fully-qualified modelId, not the constant "magpie".
    assert.equal(rows[0].provider, "opendesign");
    assert.equal(rows[0].model, "opendesign/deepseek-v4.1-flash");
    assert.equal(rows[0].step, 1);
    assert.equal(rows[0].input_tokens, 100);
    assert.equal(rows[0].output_tokens, 20);
    assert.equal(rows[0].cache_read_tokens, 30);
    assert.equal(rows[0].cache_write_tokens, 5);
    assert.equal(rows[0].duration_ms, 77);

    const info = coordinator.stateInfo(coordinator.session(sessionKey));
    assert.equal(info.taskId, task.taskId);
    assert.deepEqual(info.usage.lead, { calls: 1, input: 100, output: 20, cacheRead: 30, cacheWrite: 5 });
    assert.deepEqual(info.usage.worker, zeroBucket());
    assert.deepEqual(info.usage.total, info.usage.lead);
  } finally {
    coordinator.close();
    store.close();
  }
});

test("coordinator: a null upstream usage writes no row (no zero rows)", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const llm = scriptedLlm([{ content: [{ type: "text", text: "好" }] }], null);
  const coordinator = createCoordinator({ store, leadRoute: LEAD_ROUTE, callLlm: llm, prompts: loadPrompts(), config: { maxLeadSteps: 2 } });
  const sessionKey = "usage-null-turn";
  try {
    const turn = await coordinator.handleTurn({
      parsed: { model: "auto", stream: false, messages: [{ role: "user", content: [{ type: "text", text: "在吗？" }] }], tools: [] },
      res: fakeRes(),
      sessionKey,
    });
    assert.equal(turn.status, 200);
    assert.equal(usageRows(store).length, 0);
    assert.deepEqual(coordinator.stateInfo(coordinator.session(sessionKey)).usage, zeroSummary());
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- coordinator: worker ----------------------------------------------------

test("coordinator: a delegated Worker step records a role:worker row beside the lead rows", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const llm = scriptedLlm(
    [
      {
        content: [
          toolUse(
            "fusion_delegate",
            { goal: "让 index.mjs 返回 hello", brief: "改 index.mjs", requirements: ["让 index.mjs 返回 hello"], mode: "implement" },
            "toolu_usage_delegate",
          ),
        ],
      },
      {
        content: [toolUse("fusion_submit_result", { summary: "已改好", status: "completed", unresolved: [] }, "toolu_usage_submit")],
      },
      { content: [{ type: "text", text: "完成了" }] },
    ],
    USAGE,
  );
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
    config: { maxLeadSteps: 4, workerTools: [] },
  });
  const sessionKey = "usage-worker-turn";
  try {
    const turn = await coordinator.handleTurn({
      parsed: {
        model: "auto",
        stream: false,
        messages: [{ role: "user", content: [{ type: "text", text: "让 index.mjs 返回 hello" }] }],
        tools: [],
      },
      res: fakeRes(),
      sessionKey,
    });
    assert.equal(turn.status, 200);
    const task = store.listTasks(1)[0];
    const rows = usageRows(store).filter((row) => row.task_id === task.taskId);
    const workerRows = rows.filter((row) => row.role === "worker");
    const leadRows = rows.filter((row) => row.role === "lead");
    assert.equal(leadRows.length, 2, "delegate step + final answer");
    assert.equal(workerRows.length, 1);
    assert.equal(workerRows[0].session_key, sessionKey);
    assert.equal(workerRows[0].provider, "kiro");
    assert.equal(workerRows[0].model, "kiro/claude-opus-5.5");
    assert.equal(workerRows[0].step, 1);
    assert.equal(workerRows[0].input_tokens, 100);
    assert.equal(workerRows[0].cache_read_tokens, 30);
    assert.equal(workerRows[0].cache_write_tokens, 5);

    const usage = coordinator.stateInfo(coordinator.session(sessionKey)).usage;
    assert.equal(usage.lead.calls, 2);
    assert.equal(usage.worker.calls, 1);
    assert.equal(usage.total.calls, 3);
    assert.equal(usage.total.input, 300);
    assert.equal(usage.total.cacheRead, 90);
    assert.equal(usage.total.cacheWrite, 15);
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- best-effort / stateInfo shape -----------------------------------------

test("coordinator: a throwing recordUsage never changes the turn result (200 + log line)", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  store.recordUsage = () => {
    throw new Error("usage boom");
  };
  const llm = scriptedLlm([{ content: [{ type: "text", text: "仍然回答" }] }], USAGE);
  const logs = [];
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
    log: (line) => logs.push(String(line)),
    config: { maxLeadSteps: 2 },
  });
  const sessionKey = "usage-best-effort";
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({
      parsed: { model: "auto", stream: false, messages: [{ role: "user", content: [{ type: "text", text: "在吗？" }] }], tools: [] },
      res,
      sessionKey,
    });
    assert.equal(turn.status, 200);
    assert.match(res.body, /仍然回答/);
    assert.ok(logs.some((line) => line.includes("usage record failed") && line.includes("usage boom")), logs.join("\n"));
    // The turn's own state is intact; only telemetry was skipped.
    assert.equal(store.listTasks(1)[0].phase, "DIRECT");
    assert.deepEqual(coordinator.stateInfo(coordinator.session(sessionKey)).usage, zeroSummary());
  } finally {
    coordinator.close();
    store.close();
  }
});

test("coordinator: stateInfo.usage is all-zero (same shape) before any task exists", () => {
  const store = createGatewayStore({ file: ":memory:" });
  const coordinator = createCoordinator({ store, leadRoute: LEAD_ROUTE, callLlm: scriptedLlm([], USAGE), prompts: loadPrompts() });
  try {
    const info = coordinator.stateInfo({ key: "never-seen", taskId: null, worker: null });
    assert.equal(info.taskId, null);
    assert.deepEqual(info.usage, zeroSummary());
    // The pre-existing fields keep their values.
    assert.equal(info.phase, "READY");
    assert.equal(info.verification, "unverified");
    assert.equal(info.workOrder, null);
  } finally {
    coordinator.close();
    store.close();
  }
});

// ---- the three telemetry gaps (2026-11-26) ----------------------------------

test("coordinator: a degraded lead answer (200, nothing readable) writes no usage row", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  const llm = async () => ({
    content: [],
    text: "",
    toolUses: [],
    usage: USAGE,
    stopReason: "end_turn",
    durationMs: 9,
    degraded: true,
  });
  const coordinator = createCoordinator({ store, leadRoute: LEAD_ROUTE, callLlm: llm, prompts: loadPrompts(), config: { maxLeadSteps: 2 } });
  const sessionKey = "usage-degraded";
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({
      parsed: { model: "auto", stream: false, messages: [{ role: "user", content: [{ type: "text", text: "在吗？" }] }], tools: [] },
      res,
      sessionKey,
    });
    assert.equal(turn.status, 200, "an all-degraded turn is not an error");
    assert.equal(usageRows(store).length, 0, "a degraded response is a failed switch attempt, never a usage row");
    assert.deepEqual(coordinator.stateInfo(coordinator.session(sessionKey)).usage, zeroSummary());
  } finally {
    coordinator.close();
    store.close();
  }
});

test("coordinator: a throwing recordUsage on the WORKER side still yields 200 and a recorded report", async () => {
  const store = createGatewayStore({ file: ":memory:" });
  // Only the worker row write throws: the worker's onCall telemetry sits inside
  // the delegation flow, so this is the path that must not fail the turn.
  store.recordUsage = (entry) => {
    if (entry?.role === "worker") throw new Error("worker usage boom");
    return true;
  };
  const llm = scriptedLlm(
    [
      {
        content: [
          toolUse(
            "fusion_delegate",
            { goal: "让 index.mjs 返回 hello", brief: "改 index.mjs", requirements: ["让 index.mjs 返回 hello"], mode: "implement" },
            "toolu_usage_worker_delegate",
          ),
        ],
      },
      {
        content: [toolUse("fusion_submit_result", { summary: "已改好", status: "completed", unresolved: [] }, "toolu_usage_worker_submit")],
      },
      { content: [{ type: "text", text: "完成了" }] },
    ],
    USAGE,
  );
  const logs = [];
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    callLlm: llm,
    prompts: loadPrompts(),
    log: (line) => logs.push(String(line)),
    config: { maxLeadSteps: 4, workerTools: [] },
  });
  const sessionKey = "usage-worker-boom";
  try {
    const res = fakeRes();
    const turn = await coordinator.handleTurn({
      parsed: {
        model: "auto",
        stream: false,
        messages: [{ role: "user", content: [{ type: "text", text: "让 index.mjs 返回 hello" }] }],
        tools: [],
      },
      res,
      sessionKey,
    });
    assert.equal(turn.status, 200);
    assert.ok(logs.some((line) => line.includes("usage record failed") && line.includes("worker usage boom")), logs.join("\n"));
    const task = store.listTasks(1)[0];
    assert.equal(task.phase, "REVIEWING", "the worker report was recorded despite the telemetry failure");
    assert.ok(store.listReceipts(task.taskId, 20).some((receipt) => receipt.kind === "worker_report"));
  } finally {
    coordinator.close();
    store.close();
  }
});

test("coordinator: a throwing usageForTask degrades stateInfo.usage to the same all-zero shape", () => {
  const store = createGatewayStore({ file: ":memory:" });
  store.usageForTask = () => {
    throw new Error("usage agg boom");
  };
  const logs = [];
  const coordinator = createCoordinator({
    store,
    leadRoute: LEAD_ROUTE,
    callLlm: scriptedLlm([], USAGE),
    prompts: loadPrompts(),
    log: (line) => logs.push(String(line)),
  });
  try {
    const info = coordinator.stateInfo({ key: "aggregate-boom", taskId: "task-aggregate", worker: null });
    assert.equal(info.taskId, "task-aggregate");
    assert.equal(info.phase, "READY");
    assert.deepEqual(info.usage, zeroSummary());
    assert.ok(logs.some((line) => line.includes("usage summarize failed") && line.includes("usage agg boom")));
  } finally {
    coordinator.close();
    store.close();
  }
});
