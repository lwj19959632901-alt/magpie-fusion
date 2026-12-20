// gateway/store.mjs + gateway/coordinator.mjs usage telemetry: the
// gateway_usage table, recordUsage/usageForTask, the per-step Lead/Worker rows
// written beside the existing receipts, and the fusion_read_state `usage` block.
// Telemetry is best-effort: no failure on this path may change a turn's result.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { createCoordinator } from "../gateway/coordinator.mjs";
import {
  DEFAULT_RETENTION_DAYS,
  GATEWAY_SCHEMA_VERSION,
  createGatewayStore,
  reduce,
  resolveRetentionDays,
} from "../gateway/store.mjs";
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

test("store: telemetry:false disables telemetry writes and hides read models while task state persists", () => {
  const store = createGatewayStore({ file: ":memory:", telemetry: false });
  try {
    assert.equal(store.telemetryEnabled, false);
    const task = store.createTask({ taskId: "task-notel", sessionKey: "sess-notel" });
    assert.equal(store.recordUsage({ taskId: task.taskId, role: "lead", usage: USAGE }), true);
    assert.equal(store.recordReceipt({ taskId: task.taskId, kind: "worker_report", payload: {} }), null);
    assert.equal(store.recordWorkerCall({ taskId: task.taskId, role: "worker", step: 1 }), null);
    assert.equal(usageRows(store).length, 0);
    for (const table of ["gateway_worker_calls", "gateway_receipts"]) {
      assert.equal(Number(store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n), 0, `${table} stays empty`);
    }
    assert.deepEqual(store.usageForTask(task.taskId), zeroSummary());
    assert.deepEqual(store.usageByRole(task.taskId), {});
    assert.deepEqual(store.listWorkerCalls(task.taskId), []);
    assert.deepEqual(store.listReceipts(task.taskId), []);
    assert.equal(store.getTask(task.taskId).taskId, task.taskId, "task persistence still works");
    assert.equal(store.recordUsage({ taskId: "task-other", role: "lead", usage: USAGE }), true);
    assert.equal(usageRows(store).length, 0, "disabled writes never reach the table");
  } finally {
    store.close();
  }
});

test("store: telemetry:false keeps pre-existing telemetry rows but returns empty read models", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-telemetry-rows-"));
  const file = path.join(dir, "gateway.db");
  try {
    const writer = createGatewayStore({ file, telemetry: true });
    const task = writer.createTask({ taskId: "task-hist", sessionKey: "sess-historical" });
    assert.equal(writer.recordUsage({ taskId: task.taskId, role: "lead", step: 1, usage: USAGE }), true);
    writer.recordReceipt({ taskId: task.taskId, kind: "worker_report", payload: { summary: "old" } });
    writer.recordWorkerCall({ taskId: task.taskId, role: "worker", step: 1 });
    writer.close();

    const reader = createGatewayStore({ file, telemetry: false });
    try {
      assert.equal(reader.telemetryEnabled, false);
      assert.equal(usageRows(reader).length, 1, "historical rows are not deleted");
      assert.equal(Number(reader.db.prepare("SELECT COUNT(*) AS n FROM gateway_worker_calls").get().n), 1);
      assert.equal(Number(reader.db.prepare("SELECT COUNT(*) AS n FROM gateway_receipts").get().n), 1);
      assert.deepEqual(reader.usageForTask(task.taskId), zeroSummary());
      assert.deepEqual(reader.usageByRole(task.taskId), {});
      assert.deepEqual(reader.listWorkerCalls(task.taskId), []);
      assert.deepEqual(reader.listReceipts(task.taskId), []);
      assert.equal(reader.recordUsage({ taskId: task.taskId, role: "lead", usage: USAGE }), true);
      assert.equal(usageRows(reader).length, 1, "no new row is appended");
    } finally {
      reader.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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

// ---- retention (pruneOldTasks) ----------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;
const PRUNE_BASE = Date.parse("2026-12-19T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();

function countRows(store, table) {
  return Number(store.db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c);
}

/**
 * One task of each kind the prune must treat differently, all with their
 * child rows: an OLD terminal one (must go), a RECENT terminal one (must
 * stay) and an OLD NON-terminal one (must stay).
 */
function seedRetentionFixture(store) {
  const complete = (taskId) => {
    store.append(taskId, "intent/chosen", { intent: "DIRECT" });
    store.append(taskId, "task/completed", { snapshot: "s", verification: "unverified" });
  };
  const children = (taskId) => {
    store.recordReceipt({ taskId, kind: "worker_report", payload: { summary: "ok" } });
    store.recordWorkerCall({ taskId, sessionKey: `sess-${taskId}`, role: "worker", step: 1 });
    store.recordUsage({ taskId, sessionKey: `sess-${taskId}`, role: "worker", usage: { input_tokens: 7, output_tokens: 3 } });
    store.recordWorkOrder({ id: `wo-${taskId}`, taskId, mode: "implement", goal: "g", revision: 1, allowedPaths: ["src"] });
  };

  store.createTask({ taskId: "old-terminal", sessionKey: "sess-old" });
  complete("old-terminal");
  children("old-terminal");

  store.createTask({ taskId: "recent-terminal", sessionKey: "sess-recent" });
  complete("recent-terminal");
  children("recent-terminal");

  store.createTask({ taskId: "old-live", sessionKey: "sess-live" });
  store.append("old-live", "intent/chosen", { intent: "DELEGATE" });
  children("old-live");

  store.createTask({ taskId: "old-paused", sessionKey: "sess-paused" });
  store.append("old-paused", "intent/chosen", { intent: "DIRECT" });
  store.append("old-paused", "task/paused", { reason: "user" });
  children("old-paused");

  // Age everything except the recent terminal task by 60 days.
  store.db
    .prepare("UPDATE gateway_tasks SET updated_at = ? WHERE task_id != 'recent-terminal'")
    .run(iso(PRUNE_BASE - 60 * DAY_MS));
}

function retentionStore() {
  return createGatewayStore({ file: ":memory:", pruneOnOpen: false, now: () => iso(PRUNE_BASE) });
}

test("retention: an old TERMINAL task is pruned with every child row; a recent one and non-terminal ones survive", () => {
  const store = retentionStore();
  try {
    seedRetentionFixture(store);
    assert.equal(countRows(store, "gateway_tasks"), 4);

    const result = store.pruneOldTasks({ olderThanDays: 30, now: () => iso(PRUNE_BASE) });
    assert.equal(result.enabled, true);
    assert.equal(result.cutoff, iso(PRUNE_BASE - 30 * DAY_MS));
    assert.equal(result.tasks, 1, "exactly the one old terminal task is deleted");

    // The old terminal task is gone from EVERY table.
    for (const table of ["gateway_tasks", "gateway_events", "gateway_receipts", "gateway_worker_calls", "gateway_work_orders", "gateway_usage"]) {
      const left = store.db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE task_id = 'old-terminal'`).get().c;
      assert.equal(Number(left), 0, `${table} still holds rows of the pruned task`);
    }
    assert.equal(store.getTask("old-terminal"), null);
    assert.equal(store.listEvents("old-terminal", 10).length, 0);
    assert.equal(store.usageForTask("old-terminal").total.calls, 0);

    // A RECENT terminal task survives whole (the cutoff is enforced).
    const recent = store.getTask("recent-terminal");
    assert.equal(recent.phase, "COMPLETED");
    assert.equal(store.listEvents("recent-terminal", 50).length, 3);
    assert.equal(store.listReceipts("recent-terminal", 50).length, 1);
    assert.equal(store.listWorkerCalls("recent-terminal", 50).length, 1);
    assert.equal(store.workOrders("recent-terminal", 10).length, 1);
    assert.equal(store.usageForTask("recent-terminal").total.calls, 1);

    // Non-terminal tasks survive even when they are older than the cutoff.
    assert.equal(store.getTask("old-live").phase, "PLANNING");
    assert.equal(store.getTask("old-paused").phase, "PAUSED");
    assert.equal(store.listEvents("old-live", 50).length, 2);
    assert.equal(store.listReceipts("old-paused", 50).length, 1);
    assert.equal(store.listWorkerCalls("old-live", 50).length, 1);
    assert.equal(store.workOrders("old-paused", 10).length, 1);
    assert.equal(store.usageForTask("old-live").total.calls, 1);

    // Sessions: only the pruned task's session row goes.
    assert.equal(store.taskForSession("sess-old"), null);
    assert.equal(store.taskForSession("sess-recent"), "recent-terminal");
    assert.equal(store.taskForSession("sess-live"), "old-live");
    assert.equal(store.taskForSession("sess-paused"), "old-paused");
  } finally {
    store.close();
  }
});

test("retention: the cutoff is strict — a task exactly AT the cutoff is kept", () => {
  const store = retentionStore();
  try {
    store.createTask({ taskId: "at-cutoff", sessionKey: "s-at" });
    store.append("at-cutoff", "intent/chosen", { intent: "DIRECT" });
    store.append("at-cutoff", "task/completed", { snapshot: "s", verification: "unverified" });
    const cutoff = iso(PRUNE_BASE - 30 * DAY_MS);
    store.db.prepare("UPDATE gateway_tasks SET updated_at = ? WHERE task_id = 'at-cutoff'").run(cutoff);
    const result = store.pruneOldTasks({ olderThanDays: 30, now: () => iso(PRUNE_BASE) });
    assert.equal(result.tasks, 0, "updated_at == cutoff is not older than the cutoff");
    assert.equal(store.getTask("at-cutoff").phase, "COMPLETED");

    // One millisecond older and it goes.
    store.db.prepare("UPDATE gateway_tasks SET updated_at = ? WHERE task_id = 'at-cutoff'").run(iso(PRUNE_BASE - 30 * DAY_MS - 1));
    assert.equal(store.pruneOldTasks({ olderThanDays: 30, now: () => iso(PRUNE_BASE) }).tasks, 1);
    assert.equal(store.getTask("at-cutoff"), null);
  } finally {
    store.close();
  }
});

test("retention: a session key still used by a SURVIVING task keeps its session row", () => {
  const store = retentionStore();
  try {
    // The same session key, one old terminal task and one live task.
    store.createTask({ taskId: "shared-old", sessionKey: "shared" });
    store.append("shared-old", "intent/chosen", { intent: "DIRECT" });
    store.append("shared-old", "task/completed", { snapshot: "s", verification: "unverified" });
    store.createTask({ taskId: "shared-live", sessionKey: "shared" });
    store.append("shared-live", "intent/chosen", { intent: "DIRECT" });
    // The session row currently points at the OLD task (bindSession overwrites).
    assert.equal(store.taskForSession("shared"), "shared-live");
    store.db.prepare("UPDATE gateway_tasks SET updated_at = ? WHERE task_id = 'shared-old'").run(iso(PRUNE_BASE - 90 * DAY_MS));
    store.pruneOldTasks({ olderThanDays: 30, now: () => iso(PRUNE_BASE) });
    assert.equal(store.getTask("shared-old"), null, "the old terminal task is pruned");
    assert.equal(store.getTask("shared-live").phase, "DIRECT", "the live task survives");
    assert.equal(store.taskForSession("shared"), "shared-live", "its session row survives too");
  } finally {
    store.close();
  }
});

test("retention: a CANCELLED and a FAILED task are terminal too; a WAITING one is not", () => {
  const store = retentionStore();
  try {
    store.createTask({ taskId: "old-cancelled" });
    store.append("old-cancelled", "task/cancelled", { reason: "user" });
    store.createTask({ taskId: "old-waiting" });
    store.append("old-waiting", "task/stop-requested", { intent: "pause" });
    store.db.prepare("UPDATE gateway_tasks SET updated_at = ?").run(iso(PRUNE_BASE - 90 * DAY_MS));
    const result = store.pruneOldTasks({ olderThanDays: 30, now: () => iso(PRUNE_BASE) });
    assert.equal(result.tasks, 1);
    assert.equal(store.getTask("old-cancelled"), null);
    assert.equal(store.getTask("old-waiting").phase, "STOPPING");
  } finally {
    store.close();
  }
});

test("retention: resolveRetentionDays — 30 by default, env override, and every invalid value DISABLES", () => {
  assert.equal(DEFAULT_RETENTION_DAYS, 30);
  assert.equal(resolveRetentionDays({ env: {} }), 30, "an unset env keeps the 30-day default");
  assert.equal(resolveRetentionDays({ env: { FUSION_RETENTION_DAYS: "7" } }), 7);
  assert.equal(resolveRetentionDays({ env: { FUSION_RETENTION_DAYS: " 14 " } }), 14);
  // "0" is the documented kill switch; so is anything that is not a positive
  // number. An EMPTY value keeps the default (an unset variable is not a
  // disable — `FUSION_RETENTION_DAYS=` in a shell is treated as unset).
  for (const raw of ["0", "-1", "abc", "NaN", "Infinity", "0.0", "-0.5"]) {
    assert.equal(resolveRetentionDays({ env: { FUSION_RETENTION_DAYS: raw } }), null, `${JSON.stringify(raw)} must disable pruning`);
  }
  assert.equal(resolveRetentionDays({ env: { FUSION_RETENTION_DAYS: "" } }), 30, "an empty value is unset, not a disable");
  // An explicit argument wins over the env; a non-positive one disables.
  assert.equal(resolveRetentionDays({ days: 3, env: { FUSION_RETENTION_DAYS: "90" } }), 3);
  assert.equal(resolveRetentionDays({ days: 0 }), null);
  assert.equal(resolveRetentionDays({ days: -5 }), null);
  assert.equal(resolveRetentionDays({ days: false }), null);
  assert.equal(resolveRetentionDays({ days: "x" }), null);
});

test("retention: a disabled window deletes NOTHING (FUSION_RETENTION_DAYS=0)", () => {
  const store = createGatewayStore({ file: ":memory:", pruneOnOpen: false, now: () => iso(PRUNE_BASE), env: { FUSION_RETENTION_DAYS: "0" } });
  try {
    seedRetentionFixture(store);
    const before = ["gateway_tasks", "gateway_events", "gateway_receipts", "gateway_worker_calls", "gateway_work_orders", "gateway_usage"].map((t) => countRows(store, t));
    const result = store.pruneOldTasks({ env: { FUSION_RETENTION_DAYS: "0" } });
    assert.equal(result.enabled, false);
    assert.equal(result.tasks, 0);
    const after = ["gateway_tasks", "gateway_events", "gateway_receipts", "gateway_worker_calls", "gateway_work_orders", "gateway_usage"].map((t) => countRows(store, t));
    assert.deepEqual(after, before, "a disabled prune is a complete no-op");
    assert.equal(store.getTask("old-terminal").phase, "COMPLETED");
  } finally {
    store.close();
  }
});

test("retention: opening the store prunes once; a successful prune logs nothing", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-gateway-prune-"));
  const file = path.join(dir, "gateway.db");
  const logs = [];
  try {
    const first = createGatewayStore({ file, pruneOnOpen: false, now: () => iso(PRUNE_BASE) });
    seedRetentionFixture(first);
    first.close();

    // Reopening prunes the old terminal task (the default 30-day window).
    const second = createGatewayStore({ file, now: () => iso(PRUNE_BASE), log: (line) => logs.push(String(line)) });
    try {
      assert.equal(second.getTask("old-terminal"), null, "the reopen pruned it");
      assert.equal(second.getTask("recent-terminal").phase, "COMPLETED");
      assert.equal(second.getTask("old-live").phase, "PLANNING");
      assert.equal(second.getTask("old-paused").phase, "PAUSED");
    } finally {
      second.close();
    }
    assert.deepEqual(logs, [], "a successful prune logs nothing");

    // A second open is a no-op: nothing is left to prune.
    const third = createGatewayStore({ file, now: () => iso(PRUNE_BASE), log: (line) => logs.push(String(line)) });
    try {
      assert.equal(third.getTask("recent-terminal").phase, "COMPLETED");
    } finally {
      third.close();
    }
    assert.deepEqual(logs, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("retention: a prune failure on open is logged and the store still works", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-gateway-prune-fail-"));
  const file = path.join(dir, "gateway.db");
  const logs = [];
  try {
    const first = createGatewayStore({ file, pruneOnOpen: false, now: () => iso(PRUNE_BASE) });
    seedRetentionFixture(first);
    first.close();
    // Make the prune's own DELETE impossible: a BEFORE DELETE trigger that
    // aborts. It is not part of the additive DDL, so it survives the reopen.
    const raw = new DatabaseSync(file);
    raw.exec("CREATE TRIGGER fusion_prune_boom BEFORE DELETE ON gateway_events BEGIN SELECT RAISE(ABORT, 'prune blocked'); END");
    raw.close();

    const store = createGatewayStore({ file, now: () => iso(PRUNE_BASE), log: (line) => logs.push(String(line)) });
    try {
      assert.equal(typeof store.append, "function");
      assert.equal(store.getTask("old-terminal").phase, "COMPLETED", "the failed transaction deleted nothing");
      assert.equal(logs.length, 1, "exactly one log line");
      assert.match(logs[0], /保留清理失败/);
      // The store keeps serving: a new task can still be created.
      const created = store.createTask({ taskId: "after-failure", sessionKey: "s-after" });
      assert.equal(created.phase, "READY");
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- reducer idempotency -----------------------------------------------------

test("reducer: a replayed event is a no-op (O(1) index) and appliedEventIds stays an array", () => {
  const event = (seq, id, type, payload = {}) => ({
    schemaVersion: GATEWAY_SCHEMA_VERSION,
    id,
    taskId: "t-idem",
    seq,
    revision: 1,
    type,
    createdAt: iso(PRUNE_BASE),
    payload,
  });
  let state = reduce(undefined, event(1, "e1", "task/created", { parent: "p", selection: null }));
  state = reduce(state, event(2, "e2", "intent/chosen", { intent: "DIRECT" }));
  assert.deepEqual(state.appliedEventIds, ["e1", "e2"]);
  assert.equal(Array.isArray(state.appliedEventIds), true, "the persisted shape is unchanged");

  // Replaying the last event returns the SAME state (no seq advance, no throw).
  const replayed = reduce(state, event(2, "e2", "intent/chosen", { intent: "DIRECT" }));
  assert.equal(replayed, state);
  assert.equal(replayed.seq, 2);

  // The index survives a JSON round trip of the persisted projection.
  const roundTripped = JSON.parse(JSON.stringify(state));
  assert.equal(reduce(roundTripped, event(2, "e2", "intent/chosen", { intent: "DIRECT" })), roundTripped);
  // …and an OLD state_json without appliedEventIds does not crash the reducer.
  const legacy = { ...roundTripped };
  delete legacy.appliedEventIds;
  const next = reduce(legacy, event(3, "e3", "profile/frozen", { digest: "d" }));
  assert.deepEqual(next.appliedEventIds, ["e3"]);
  assert.equal(next.seq, 3);

  // A NEW event id is still applied (the guard is membership, not "any event").
  const advanced = reduce(state, event(3, "e3", "profile/frozen", { digest: "d" }));
  assert.equal(advanced.seq, 3);
  assert.deepEqual(advanced.appliedEventIds, ["e1", "e2", "e3"]);

  // The index must not leak between a state and a state DERIVED from it: the
  // parent never learned the child's event id, so the parent still applies it.
  const parentAgain = reduce(state, event(3, "e3", "profile/frozen", { digest: "d" }));
  assert.notEqual(parentAgain, state, "a fresh id on the parent is not a no-op");
  assert.equal(parentAgain.seq, 3);
  // …while the child (which did apply e3) still treats it as already applied.
  assert.equal(reduce(advanced, event(3, "e3", "profile/frozen", { digest: "d" })), advanced);
  // The arrays themselves stay independent.
  assert.deepEqual(state.appliedEventIds, ["e1", "e2"]);
  assert.deepEqual(advanced.appliedEventIds, ["e1", "e2", "e3"]);
});

test("reducer: an out-of-order seq is still rejected (the idempotency index never weakens it)", () => {
  const base = {
    schemaVersion: GATEWAY_SCHEMA_VERSION,
    id: "e1",
    taskId: "t",
    seq: 1,
    revision: 1,
    type: "task/created",
    createdAt: iso(PRUNE_BASE),
    payload: { parent: "s", selection: null },
  };
  const state = reduce(undefined, base);
  assert.throws(() => reduce(state, { ...base, id: "e9", seq: 9, type: "task/paused", payload: {} }), /expected seq 2/);
  // A brand-new id at the wrong seq is still a conflict, not a silent no-op.
  assert.throws(() => reduce(state, { ...base, id: "e2", seq: 5, type: "profile/frozen", payload: {} }), /expected seq 2/);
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
