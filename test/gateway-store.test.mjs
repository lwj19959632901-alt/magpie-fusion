// B3 store hardening: the appliedEventIds sliding window, the seq/state_json
// validated loadState cache, the gateway_tasks(updated_at DESC) index, terminal
// phases rejecting task/cancelled, the includePaused and includeStaleOpen prune
// opt-ins, and the additive gateway_worker_calls.error column.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  APPLIED_EVENT_IDS_LIMIT,
  GATEWAY_SCHEMA_VERSION,
  createGatewayStore,
  reduce,
} from "../gateway/store.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;
const BASE_MS = Date.parse("2026-12-20T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const OLD_AT = iso(BASE_MS - 60 * DAY_MS);

function memStore(options = {}) {
  return createGatewayStore({ file: ":memory:", pruneOnOpen: false, now: () => iso(BASE_MS), ...options });
}

function eventFor(state, { id, seq, type = "profile/frozen", payload = {} }) {
  return {
    schemaVersion: GATEWAY_SCHEMA_VERSION,
    id,
    taskId: state.taskId,
    seq,
    revision: state.revision,
    type,
    createdAt: iso(BASE_MS),
    payload,
  };
}

function countTaskRows(store, table, taskId) {
  return Number(store.db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE task_id = ?`).get(taskId).c);
}

// ---- 1. appliedEventIds sliding window -------------------------------------

test("store: appliedEventIds keeps only the most recent 512 ids across >512 appends", () => {
  const store = memStore();
  try {
    store.createTask({ taskId: "t-window", sessionKey: "s-window" });
    const totalAppends = APPLIED_EVENT_IDS_LIMIT + 88; // 601 events incl. task/created
    let lastEvent = null;
    let lastState = null;
    for (let i = 0; i < totalAppends; i += 1) {
      const result = store.append("t-window", "profile/frozen", { digest: `d-${i}` });
      lastEvent = result.event;
      lastState = result.state;
      assert.equal(result.state.appliedEventIds.length, Math.min(i + 2, APPLIED_EVENT_IDS_LIMIT));
    }
    assert.equal(lastState.seq, totalAppends + 1);
    assert.equal(Array.isArray(lastState.appliedEventIds), true);

    const allIds = store.db
      .prepare("SELECT id FROM gateway_events WHERE task_id = ? ORDER BY seq ASC")
      .all("t-window")
      .map((row) => String(row.id));
    assert.equal(allIds.length, totalAppends + 1);
    const expected = allIds.slice(-APPLIED_EVENT_IDS_LIMIT);
    assert.deepEqual(lastState.appliedEventIds, expected);

    // The persisted JSON still stores an array, with the same recent window.
    const raw = store.db.prepare("SELECT state_json FROM gateway_tasks WHERE task_id = ?").get("t-window").state_json;
    const parsed = JSON.parse(raw);
    assert.equal(Array.isArray(parsed.appliedEventIds), true);
    assert.equal(parsed.appliedEventIds.length, APPLIED_EVENT_IDS_LIMIT);
    assert.deepEqual(parsed.appliedEventIds, expected);

    // The newest event replayed through the reducer is still a no-op.
    const loaded = store.loadState("t-window");
    assert.equal(loaded.seq, totalAppends + 1);
    assert.equal(reduce(loaded, lastEvent), loaded);

    // An id evicted from the window is no longer recognised by the idempotency
    // shortcut, and seq continuity still rejects its replay (never accepted).
    const evictedId = allIds[0];
    assert.equal(expected.includes(evictedId), false, "the first id must have been evicted");
    const staleReplay = {
      schemaVersion: GATEWAY_SCHEMA_VERSION,
      id: evictedId,
      taskId: "t-window",
      seq: 1,
      revision: 1,
      type: "profile/frozen",
      createdAt: iso(BASE_MS),
      payload: {},
    };
    assert.throws(
      () => reduce(loaded, staleReplay),
      (err) => err?.code === "event_conflict" && /expected seq/.test(String(err?.message)),
    );
    assert.equal(loaded.seq, totalAppends + 1, "the rejected replay did not advance the state");
  } finally {
    store.close();
  }
});

test("store: a legacy state with 600 appliedEventIds loads and truncates on the next append", () => {
  const store = memStore();
  try {
    store.createTask({ taskId: "t-legacy" });
    const base = store.loadState("t-legacy");
    const legacyIds = Array.from({ length: 600 }, (_, i) => `legacy-${i}`);
    const legacyState = { ...base, seq: 5, appliedEventIds: legacyIds };
    store.db
      .prepare("UPDATE gateway_tasks SET seq = ?, state_json = ? WHERE task_id = ?")
      .run(5, JSON.stringify(legacyState), "t-legacy");

    const loaded = store.loadState("t-legacy");
    assert.equal(loaded.appliedEventIds.length, 600, "loading does not mutate the old list");

    // reduce itself accepts the oversized list and caps the derived state.
    const probe = reduce(loaded, eventFor(loaded, { id: "probe-id", seq: 6 }));
    assert.equal(probe.appliedEventIds.length, APPLIED_EVENT_IDS_LIMIT);
    assert.deepEqual(probe.appliedEventIds, [...legacyIds, "probe-id"].slice(-APPLIED_EVENT_IDS_LIMIT));
    assert.equal(loaded.appliedEventIds.length, 600, "reduce is pure: the loaded state is untouched");

    // The next append truncates the persisted array to the recent 512 ids.
    const appended = store.append("t-legacy", "profile/frozen", { digest: "next" });
    assert.equal(appended.state.seq, 6);
    assert.equal(appended.state.appliedEventIds.length, APPLIED_EVENT_IDS_LIMIT);
    assert.deepEqual(appended.state.appliedEventIds, [...legacyIds, appended.event.id].slice(-APPLIED_EVENT_IDS_LIMIT));
    const raw = store.db.prepare("SELECT seq, state_json FROM gateway_tasks WHERE task_id = 't-legacy'").get();
    assert.equal(raw.seq, 6);
    const persisted = JSON.parse(raw.state_json);
    assert.equal(Array.isArray(persisted.appliedEventIds), true);
    assert.equal(persisted.appliedEventIds.length, APPLIED_EVENT_IDS_LIMIT);
    assert.deepEqual(persisted.appliedEventIds, appended.state.appliedEventIds);

    // A missing appliedEventIds field loads and reduces without throwing.
    const missing = { ...legacyState, seq: 6 };
    delete missing.appliedEventIds;
    store.db
      .prepare("UPDATE gateway_tasks SET seq = ?, state_json = ? WHERE task_id = ?")
      .run(6, JSON.stringify(missing), "t-legacy");
    assert.equal(store.loadState("t-legacy").appliedEventIds, undefined);
    assert.deepEqual(reduce(missing, eventFor(missing, { id: "fresh-id", seq: 7 })).appliedEventIds, ["fresh-id"]);
    const afterMissing = store.append("t-legacy", "profile/frozen", { digest: "m" });
    assert.equal(afterMissing.state.seq, 7);
    assert.deepEqual(afterMissing.state.appliedEventIds, [afterMissing.event.id]);

    // A non-array appliedEventIds value is tolerated the same way.
    const wrongType = { ...legacyState, seq: 7, appliedEventIds: "not-an-array" };
    store.db
      .prepare("UPDATE gateway_tasks SET seq = ?, state_json = ? WHERE task_id = ?")
      .run(7, JSON.stringify(wrongType), "t-legacy");
    const loadedWrong = store.loadState("t-legacy");
    assert.equal(loadedWrong.appliedEventIds, "not-an-array");
    assert.deepEqual(reduce(wrongType, eventFor(wrongType, { id: "fresh-2", seq: 8 })).appliedEventIds, ["fresh-2"]);
    const afterWrong = store.append("t-legacy", "profile/frozen", { digest: "w" });
    assert.equal(afterWrong.state.seq, 8);
    assert.deepEqual(afterWrong.state.appliedEventIds, [afterWrong.event.id]);
  } finally {
    store.close();
  }
});

// ---- 2. loadState cache validated by seq/state_json -------------------------

test("store: loadState caches by task and re-reads when seq/state_json change externally", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-gateway-cache-"));
  const file = path.join(dir, "gateway.db");
  try {
    const store = createGatewayStore({ file, pruneOnOpen: false });
    try {
      store.createTask({ taskId: "t-cache", sessionKey: "s-cache" });
      const cached = store.loadState("t-cache");
      assert.equal(cached.phase, "READY");
      assert.equal(store.loadState("t-cache"), cached, "an unchanged row returns the cached object");
      assert.equal(store.loadState("t-cache"), cached);
      assert.equal(store.getTask("t-cache").state, cached, "getTask reuses the cached parse");

      // append refreshes the cache so readers observe the new state object.
      const appended = store.append("t-cache", "intent/chosen", { intent: "DIRECT" });
      const afterAppend = store.loadState("t-cache");
      assert.equal(afterAppend.phase, "DIRECT");
      assert.equal(afterAppend.seq, appended.state.seq);
      assert.equal(store.loadState("t-cache"), afterAppend, "the cache is reused after a write");
      assert.equal(store.getTask("t-cache").state, afterAppend);
      assert.equal(store.getTask("t-cache").state.phase, "DIRECT");

      // A direct SQL UPDATE on another connection is observed on the next read.
      const external = new DatabaseSync(file);
      try {
        const changed = { ...appended.state, seq: 3, phase: "PAUSED", marker: "external-edit" };
        external
          .prepare("UPDATE gateway_tasks SET seq = ?, phase = ?, state_json = ? WHERE task_id = ?")
          .run(changed.seq, changed.phase, JSON.stringify(changed), "t-cache");
      } finally {
        external.close();
      }
      const refreshed = store.loadState("t-cache");
      assert.notEqual(refreshed, appended.state, "the state_json change invalidated the cached object");
      assert.equal(refreshed.phase, "PAUSED");
      assert.equal(refreshed.seq, 3);
      assert.equal(refreshed.marker, "external-edit");
      assert.equal(store.loadState("t-cache"), refreshed, "the refreshed object is cached again");
      assert.equal(store.getTask("t-cache").state, refreshed);
      assert.equal(store.getTask("t-cache").phase, "PAUSED");

      // The refreshed seq is what the next append builds on.
      const afterExternal = store.append("t-cache", "profile/frozen", { digest: "x" });
      assert.equal(afterExternal.state.seq, 4);
      assert.equal(afterExternal.state.marker, "external-edit");
      const afterSecondAppend = store.loadState("t-cache");
      assert.equal(afterSecondAppend.seq, 4);
      assert.equal(afterSecondAppend.marker, "external-edit");
      assert.equal(store.loadState("t-cache"), afterSecondAppend);

      // Changing only the row's seq also invalidates the cache object.
      const beforeSeqBump = store.loadState("t-cache");
      store.db.prepare("UPDATE gateway_tasks SET seq = seq + 1 WHERE task_id = 't-cache'").run();
      const afterSeqBump = store.loadState("t-cache");
      assert.notEqual(afterSeqBump, beforeSeqBump, "a seq mismatch forces a fresh parse");
      assert.deepEqual(afterSeqBump, beforeSeqBump, "the JSON itself is unchanged");
      assert.equal(store.loadState("t-cache"), afterSeqBump);

      // pruneOldTasks drops the cached entries of pruned tasks.
      store.createTask({ taskId: "t-pruned", sessionKey: "s-pruned" });
      store.append("t-pruned", "intent/chosen", { intent: "DIRECT" });
      store.append("t-pruned", "task/completed", { snapshot: "s", verification: "unverified" });
      const stale = store.loadState("t-pruned");
      store.db.prepare("UPDATE gateway_tasks SET updated_at = ? WHERE task_id = 't-pruned'").run(OLD_AT);
      const result = store.pruneOldTasks({ olderThanDays: 30, now: () => iso(BASE_MS) });
      assert.equal(result.tasks, 1);
      assert.equal(store.loadState("t-pruned"), null, "a pruned task no longer resolves to a cached state");

      // Re-insert the exact same seq/state_json directly: a cleared cache must
      // reparse rather than hand back the pruned object.
      const staleJson = JSON.stringify(stale);
      store.db
        .prepare(
          `INSERT INTO gateway_tasks (task_id, session_key, phase, seq, revision, state_json, created_at, updated_at)
           VALUES (?, NULL, ?, ?, ?, ?, ?, ?)`,
        )
        .run("t-pruned", stale.phase, stale.seq, stale.revision, staleJson, iso(BASE_MS), iso(BASE_MS));
      const reparsed = store.loadState("t-pruned");
      assert.notEqual(reparsed, stale, "prune dropped the cached object");
      assert.deepEqual(reparsed, JSON.parse(staleJson));

      // Recreating a pruned task id yields its fresh state, never the old one.
      store.createTask({ taskId: "t-recreated" });
      store.append("t-recreated", "intent/chosen", { intent: "DIRECT" });
      store.append("t-recreated", "task/completed", { snapshot: "s", verification: "unverified" });
      const oldState = store.loadState("t-recreated");
      store.db.prepare("UPDATE gateway_tasks SET updated_at = ? WHERE task_id = 't-recreated'").run(OLD_AT);
      assert.equal(store.pruneOldTasks({ olderThanDays: 30, now: () => iso(BASE_MS) }).tasks, 1);
      const recreated = store.createTask({ taskId: "t-recreated" });
      assert.equal(recreated.seq, 1);
      const reloaded = store.loadState("t-recreated");
      assert.equal(store.loadState("t-recreated"), reloaded);
      assert.notEqual(reloaded, oldState);
      assert.equal(reloaded.phase, "READY");
      assert.equal(reloaded.seq, 1);
    } finally {
      store.close();
    }

    // A new store instance reads the persisted state from disk.
    const reopened = createGatewayStore({ file, pruneOnOpen: false });
    try {
      const fresh = reopened.loadState("t-cache");
      assert.equal(fresh.marker, "external-edit");
      assert.equal(fresh.phase, "PAUSED");
      assert.equal(fresh.seq, 4);
    } finally {
      reopened.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 3. gateway_tasks(updated_at DESC) index -------------------------------

test("store: a fresh database has the gateway_tasks(updated_at DESC) index and listTasks is unchanged", () => {
  const store = memStore();
  try {
    const indexes = store.db.prepare("PRAGMA index_list('gateway_tasks')").all().map((row) => String(row.name));
    assert.ok(indexes.includes("gateway_tasks_updated_at"), `missing index in ${JSON.stringify(indexes)}`);
    const columns = store.db.prepare("PRAGMA index_info('gateway_tasks_updated_at')").all().map((row) => String(row.name));
    assert.deepEqual(columns, ["updated_at"]);
    const ddl = store.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'gateway_tasks_updated_at'")
      .get();
    assert.match(String(ddl?.sql ?? ""), /updated_at\s+DESC/i);

    store.createTask({ taskId: "t-older" });
    store.createTask({ taskId: "t-newer" });
    store.db.prepare("UPDATE gateway_tasks SET updated_at = ? WHERE task_id = 't-older'").run(iso(BASE_MS - 5000));
    store.db.prepare("UPDATE gateway_tasks SET updated_at = ? WHERE task_id = 't-newer'").run(iso(BASE_MS));
    assert.deepEqual(
      store.listTasks(10).map((task) => task.taskId),
      ["t-newer", "t-older"],
    );
  } finally {
    store.close();
  }
});

test("store: opening an older database without the index creates it idempotently", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-gateway-index-"));
  const file = path.join(dir, "gateway.db");
  try {
    // A database that predates the index: only gateway_tasks with its legacy shape.
    const raw = new DatabaseSync(file);
    try {
      raw.exec(`
        CREATE TABLE gateway_tasks (
          task_id TEXT PRIMARY KEY,
          session_key TEXT,
          phase TEXT NOT NULL,
          seq INTEGER NOT NULL,
          revision INTEGER NOT NULL,
          state_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      const state = { taskId: "legacy-task", seq: 1, revision: 1, phase: "READY", appliedEventIds: [] };
      raw
        .prepare(
          `INSERT INTO gateway_tasks (task_id, session_key, phase, seq, revision, state_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("legacy-task", "legacy-sess", "READY", 1, 1, JSON.stringify(state), iso(BASE_MS - 1000), iso(BASE_MS));
    } finally {
      raw.close();
    }

    const store = createGatewayStore({ file, pruneOnOpen: false });
    try {
      const indexes = store.db.prepare("PRAGMA index_list('gateway_tasks')").all().map((row) => String(row.name));
      assert.ok(indexes.includes("gateway_tasks_updated_at"), `missing index in ${JSON.stringify(indexes)}`);
      const tasks = store.listTasks(10);
      assert.equal(tasks.length, 1);
      assert.equal(tasks[0].taskId, "legacy-task");
      assert.equal(tasks[0].state.seq, 1);
    } finally {
      store.close();
    }

    // Reopening does not fail or duplicate the index.
    const again = createGatewayStore({ file, pruneOnOpen: false });
    try {
      const names = again.db
        .prepare("PRAGMA index_list('gateway_tasks')")
        .all()
        .map((row) => String(row.name))
        .filter((name) => name === "gateway_tasks_updated_at");
      assert.equal(names.length, 1);
      assert.equal(again.listTasks(10).length, 1);
    } finally {
      again.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 4. terminal phases reject task/cancelled ------------------------------

test("store: terminal phases reject task/cancelled and keep their state and seq", () => {
  const store = memStore();
  try {
    store.createTask({ taskId: "t-completed" });
    store.append("t-completed", "intent/chosen", { intent: "DIRECT" });
    store.append("t-completed", "task/completed", { snapshot: "s", verification: "unverified" });

    store.createTask({ taskId: "t-cancelled" });
    store.append("t-cancelled", "task/cancelled", { reason: "user" });

    // No reducer event produces FAILED, so persist a FAILED projection directly.
    store.createTask({ taskId: "t-failed" });
    const readyFailed = store.loadState("t-failed");
    const failedState = { ...readyFailed, phase: "FAILED", control: { ...readyFailed.control, mode: "failed" } };
    store.db
      .prepare("UPDATE gateway_tasks SET phase = 'FAILED', state_json = ? WHERE task_id = 't-failed'")
      .run(JSON.stringify(failedState));

    for (const taskId of ["t-completed", "t-cancelled", "t-failed"]) {
      const before = store.getTask(taskId);
      const eventsBefore = store.listEvents(taskId, 100).length;
      assert.throws(
        () => store.append(taskId, "task/cancelled", { reason: "late" }),
        (err) => err?.code === "event_conflict" && /terminal phase/.test(String(err?.message)),
        `${taskId} must reject task/cancelled`,
      );
      const after = store.getTask(taskId);
      assert.equal(after.phase, before.phase, `${taskId} phase changed`);
      assert.equal(after.seq, before.seq, `${taskId} seq changed`);
      assert.equal(after.state.phase, before.state.phase);
      assert.equal(store.listEvents(taskId, 100).length, eventsBefore, `${taskId} wrote an event row`);
    }
    assert.equal(store.getTask("t-cancelled").state.control.mode, "cancelled");
  } finally {
    store.close();
  }
});

test("store: non-terminal tasks can still be cancelled", () => {
  const store = memStore();
  try {
    store.createTask({ taskId: "t-ready" });
    const readyCancelled = store.append("t-ready", "task/cancelled", { reason: "user" }).state;
    assert.equal(readyCancelled.phase, "CANCELLED");
    assert.equal(readyCancelled.control.mode, "cancelled");

    store.createTask({ taskId: "t-direct" });
    store.append("t-direct", "intent/chosen", { intent: "DIRECT" });
    const directCancelled = store.append("t-direct", "task/cancelled", { reason: "user" }).state;
    assert.equal(directCancelled.phase, "CANCELLED");

    store.createTask({ taskId: "t-paused" });
    store.append("t-paused", "intent/chosen", { intent: "DIRECT" });
    store.append("t-paused", "task/paused", { reason: "pause" });
    const pausedCancelled = store.append("t-paused", "task/cancelled", {}).state;
    assert.equal(pausedCancelled.phase, "CANCELLED");
  } finally {
    store.close();
  }
});

// ---- 5. pruneOldTasks includePaused opt-in ---------------------------------

function addChildren(store, taskId) {
  store.recordReceipt({ taskId, kind: "worker_report", payload: { summary: "ok" } });
  store.recordWorkerCall({ taskId, sessionKey: `sess-${taskId}`, role: "worker", step: 1 });
  store.recordUsage({ taskId, sessionKey: `sess-${taskId}`, role: "worker", usage: { input_tokens: 7, output_tokens: 3 } });
  store.recordWorkOrder({ id: `wo-${taskId}`, taskId, mode: "implement", goal: "g", revision: 1, allowedPaths: ["src"] });
  store.appendSwarmPost({ taskId, sender: "coordinator", recipients: [], content: `post-${taskId}` });
}

function seedPausedFixture(store) {
  const paused = (taskId) => {
    store.createTask({ taskId, sessionKey: `sess-${taskId}` });
    store.append(taskId, "intent/chosen", { intent: "DIRECT" });
    store.append(taskId, "task/paused", { reason: "user" });
    addChildren(store, taskId);
  };
  paused("old-paused");
  paused("recent-paused");

  store.createTask({ taskId: "old-completed", sessionKey: "sess-old-completed" });
  store.append("old-completed", "intent/chosen", { intent: "DIRECT" });
  store.append("old-completed", "task/completed", { snapshot: "s", verification: "unverified" });
  addChildren(store, "old-completed");

  store.createTask({ taskId: "old-stopping", sessionKey: "sess-old-stopping" });
  store.append("old-stopping", "intent/chosen", { intent: "DIRECT" });
  store.append("old-stopping", "task/stop-requested", { intent: "pause" });

  store.createTask({ taskId: "old-planning", sessionKey: "sess-old-planning" });
  store.append("old-planning", "intent/chosen", { intent: "DELEGATE" });

  store.db.prepare("UPDATE gateway_tasks SET updated_at = ? WHERE task_id != 'recent-paused'").run(OLD_AT);
}

const CHILD_TABLES = [
  "gateway_events",
  "gateway_receipts",
  "gateway_worker_calls",
  "gateway_work_orders",
  "gateway_usage",
  "gateway_swarm_posts",
];

test("store: pruneOldTasks keeps PAUSED tasks, children and sessions by default", () => {
  const store = memStore();
  try {
    seedPausedFixture(store);
    const result = store.pruneOldTasks({ olderThanDays: 30, now: () => iso(BASE_MS) });
    assert.equal(result.enabled, true);
    assert.equal(result.tasks, 1, "only the old terminal task is pruned");
    assert.equal(store.getTask("old-completed"), null);

    assert.equal(store.getTask("old-paused").phase, "PAUSED");
    assert.equal(store.getTask("recent-paused").phase, "PAUSED");
    assert.equal(store.getTask("old-stopping").phase, "STOPPING");
    assert.equal(store.getTask("old-planning").phase, "PLANNING");

    // The old PAUSED task keeps every child row and its session mapping.
    for (const table of CHILD_TABLES) {
      assert.ok(countTaskRows(store, table, "old-paused") > 0, `${table} lost old-paused rows`);
    }
    assert.equal(store.taskForSession("sess-old-paused"), "old-paused");
    assert.equal(store.taskForSession("sess-old-stopping"), "old-stopping");
    assert.equal(store.taskForSession("sess-old-planning"), "old-planning");

    // An explicit false is the same default.
    const again = store.pruneOldTasks({ olderThanDays: 30, includePaused: false, now: () => iso(BASE_MS) });
    assert.equal(again.tasks, 0);
    assert.equal(store.getTask("old-paused").phase, "PAUSED");
  } finally {
    store.close();
  }
});

test("store: pruneOldTasks includePaused:true prunes old PAUSED tasks with their children and sessions", () => {
  const store = memStore();
  try {
    seedPausedFixture(store);
    const disabled = store.pruneOldTasks({ olderThanDays: 0, includePaused: true, now: () => iso(BASE_MS) });
    assert.equal(disabled.enabled, false);
    assert.equal(store.getTask("old-paused").phase, "PAUSED");

    const result = store.pruneOldTasks({ olderThanDays: 30, includePaused: true, now: () => iso(BASE_MS) });
    assert.equal(result.enabled, true);
    assert.equal(result.cutoff, iso(BASE_MS - 30 * DAY_MS));
    assert.equal(result.tasks, 2, "the old PAUSED and the old terminal task are pruned");
    assert.equal(store.getTask("old-paused"), null);
    assert.equal(store.getTask("old-completed"), null);

    for (const taskId of ["old-paused", "old-completed"]) {
      for (const table of ["gateway_tasks", ...CHILD_TABLES]) {
        assert.equal(countTaskRows(store, table, taskId), 0, `${table} still holds rows of ${taskId}`);
      }
      assert.equal(store.loadState(taskId), null);
    }
    assert.equal(store.taskForSession("sess-old-paused"), null);
    assert.equal(store.taskForSession("sess-old-completed"), null);

    // Recent PAUSED and old non-terminal waiting/running phases survive.
    assert.equal(store.getTask("recent-paused").phase, "PAUSED");
    assert.equal(store.taskForSession("sess-recent-paused"), "recent-paused");
    assert.ok(countTaskRows(store, "gateway_receipts", "recent-paused") > 0);
    assert.equal(store.getTask("old-stopping").phase, "STOPPING");
    assert.equal(store.taskForSession("sess-old-stopping"), "old-stopping");
    assert.equal(store.getTask("old-planning").phase, "PLANNING");
    assert.equal(store.taskForSession("sess-old-planning"), "old-planning");
  } finally {
    store.close();
  }
});

test("store: includePaused prune keeps a session still used by a surviving task", () => {
  const store = memStore();
  try {
    // The live task comes first, so the old PAUSED task owns the session row.
    store.createTask({ taskId: "live-shared", sessionKey: "shared-paused" });
    store.append("live-shared", "intent/chosen", { intent: "DIRECT" });
    store.createTask({ taskId: "paused-shared", sessionKey: "shared-paused" });
    store.append("paused-shared", "intent/chosen", { intent: "DIRECT" });
    store.append("paused-shared", "task/paused", { reason: "user" });
    assert.equal(store.taskForSession("shared-paused"), "paused-shared");
    store.db.prepare("UPDATE gateway_tasks SET updated_at = ? WHERE task_id = 'paused-shared'").run(OLD_AT);

    const result = store.pruneOldTasks({ olderThanDays: 30, includePaused: true, now: () => iso(BASE_MS) });
    assert.equal(result.tasks, 1);
    assert.equal(store.getTask("paused-shared"), null);
    assert.equal(store.getTask("live-shared").phase, "DIRECT");
    const sessionRow = store.db.prepare("SELECT task_id FROM gateway_sessions WHERE session_key = 'shared-paused'").get();
    assert.ok(sessionRow, "a session key still referenced by a surviving task keeps its row");
  } finally {
    store.close();
  }
});

// ---- 5b. pruneOldTasks includeStaleOpen opt-in ------------------------------

test("store: pruneOldTasks includeStaleOpen:true prunes stale open-phase tasks; waiting phases stay parked", () => {
  const store = memStore();
  try {
    seedPausedFixture(store);
    // A recent open-phase task: inside the retention window it must survive
    // even the opt-in (the fixture backdates every task it seeds).
    store.createTask({ taskId: "recent-open", sessionKey: "sess-recent-open" });
    store.append("recent-open", "intent/chosen", { intent: "DELEGATE" });
    assert.equal(store.getTask("recent-open").phase, "PLANNING");

    // The default path (what the automatic sweeps call) never touches open
    // phases: only the old terminal task goes.
    const defaults = store.pruneOldTasks({ olderThanDays: 30, now: () => iso(BASE_MS) });
    assert.equal(defaults.tasks, 1);
    assert.equal(store.getTask("old-planning").phase, "PLANNING");

    const result = store.pruneOldTasks({ olderThanDays: 30, includeStaleOpen: true, now: () => iso(BASE_MS) });
    assert.equal(result.enabled, true);
    assert.equal(result.tasks, 1, "only the stale open task is pruned");
    assert.equal(store.getTask("old-planning"), null);
    assert.equal(store.loadState("old-planning"), null);
    assert.equal(store.taskForSession("sess-old-planning"), null);
    assert.equal(countTaskRows(store, "gateway_events", "old-planning"), 0);

    // Waiting phases are parked deliberately, and the recent open task is
    // inside the retention window: all survive the opt-in.
    assert.equal(store.getTask("old-stopping").phase, "STOPPING");
    assert.equal(store.getTask("old-paused").phase, "PAUSED");
    assert.equal(store.getTask("recent-paused").phase, "PAUSED");
    assert.equal(store.getTask("recent-open").phase, "PLANNING");
    assert.equal(store.taskForSession("sess-recent-open"), "recent-open");
  } finally {
    store.close();
  }
});

test("store: includeStaleOpen combines with includePaused; non-PAUSED waiting phases stay ineligible", () => {
  const store = memStore();
  try {
    seedPausedFixture(store);
    const result = store.pruneOldTasks({
      olderThanDays: 30,
      includePaused: true,
      includeStaleOpen: true,
      now: () => iso(BASE_MS),
    });
    assert.equal(result.tasks, 3, "old terminal + old PAUSED + old open");
    assert.equal(store.getTask("old-completed"), null);
    assert.equal(store.getTask("old-paused"), null);
    assert.equal(store.getTask("old-planning"), null);
    assert.equal(store.getTask("old-stopping").phase, "STOPPING", "STOPPING is waiting, never stale-open");
    assert.equal(store.getTask("recent-paused").phase, "PAUSED");
  } finally {
    store.close();
  }
});

// ---- 6. gateway_worker_calls.error additive column -------------------------

function createOldWorkerCallsDb(file, rows) {
  const raw = new DatabaseSync(file);
  try {
    raw.exec(`
      CREATE TABLE gateway_worker_calls (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        session_key TEXT,
        step INTEGER,
        role TEXT,
        provider TEXT,
        model TEXT,
        tools_json TEXT,
        status TEXT,
        duration_ms INTEGER,
        at TEXT NOT NULL
      );
    `);
    const insert = raw.prepare(
      `INSERT INTO gateway_worker_calls (id, task_id, session_key, step, role, provider, model, tools_json, status, duration_ms, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const row of rows) insert.run(...row);
  } finally {
    raw.close();
  }
}

test("store: an old gateway_worker_calls table gains error without losing rows; recording stores it", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-gateway-wcall-"));
  const file = path.join(dir, "gateway.db");
  try {
    const oldRow = [
      "old-call",
      "t-legacy-calls",
      "sess-old",
      2,
      "worker",
      "kiro",
      "kiro/claude-opus-5.5",
      JSON.stringify(["Read"]),
      "error",
      41,
      "2020-01-01T00:00:00.000Z",
    ];
    createOldWorkerCallsDb(file, [oldRow]);

    const store = createGatewayStore({ file, pruneOnOpen: false });
    try {
      const columns = store.db.prepare("PRAGMA table_info(gateway_worker_calls)").all().map((row) => String(row.name));
      assert.ok(columns.includes("error"), `missing error column in ${JSON.stringify(columns)}`);

      const legacyCalls = store.listWorkerCalls("t-legacy-calls", 10);
      assert.equal(legacyCalls.length, 1);
      assert.deepEqual(legacyCalls[0], {
        step: 2,
        role: "worker",
        provider: "kiro",
        model: "kiro/claude-opus-5.5",
        tools: ["Read"],
        status: "error",
        durationMs: 41,
        error: null,
        at: "2020-01-01T00:00:00.000Z",
      });

      store.recordWorkerCall({
        taskId: "t-legacy-calls",
        sessionKey: "sess-new",
        step: 3,
        role: "worker",
        provider: "kiro",
        model: "m",
        tools: ["Bash"],
        status: "error",
        durationMs: 12.6,
        error: "boom",
      });
      store.recordWorkerCall({
        taskId: "t-legacy-calls",
        sessionKey: "sess-new",
        step: 4,
        role: "worker",
        provider: "kiro",
        model: "m",
        status: "ok",
      });
      store.recordWorkerCall({
        taskId: "t-legacy-calls",
        sessionKey: "sess-new",
        step: 5,
        role: "worker",
        provider: "kiro",
        model: "m",
        status: "error",
        error: new Error("kaboom"),
      });

      const calls = store.listWorkerCalls("t-legacy-calls", 10);
      assert.equal(calls.length, 4);
      const byStep = new Map(calls.map((call) => [call.step, call]));
      assert.equal(byStep.get(2).error, null);
      assert.equal(byStep.get(3).error, "boom");
      assert.equal(byStep.get(3).status, "error");
      assert.equal(byStep.get(3).durationMs, 13);
      assert.equal(byStep.get(4).error, null);
      assert.equal(byStep.get(5).error, "Error: kaboom");
    } finally {
      store.close();
    }

    // Reopening the migrated file is idempotent and keeps the data.
    const reopened = createGatewayStore({ file, pruneOnOpen: false });
    try {
      const columns = reopened.db.prepare("PRAGMA table_info(gateway_worker_calls)").all().map((row) => String(row.name));
      assert.equal(columns.filter((name) => name === "error").length, 1);
      const calls = reopened.listWorkerCalls("t-legacy-calls", 10);
      assert.equal(calls.length, 4);
      assert.equal(calls.find((call) => call.step === 3)?.error, "boom");
    } finally {
      reopened.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("store: a fresh database creates gateway_worker_calls with error and returns null when unset", () => {
  const store = memStore();
  try {
    const columns = store.db.prepare("PRAGMA table_info(gateway_worker_calls)").all().map((row) => String(row.name));
    assert.ok(columns.includes("error"));
    store.recordWorkerCall({ taskId: "t-fresh-calls", role: "verifier", status: "ok" });
    store.recordWorkerCall({ taskId: "t-fresh-calls", role: "verifier", status: "error", error: null });
    store.recordWorkerCall({ taskId: "t-fresh-calls", role: "verifier", status: "error", error: "timed out" });
    const calls = store.listWorkerCalls("t-fresh-calls", 10);
    assert.equal(calls.length, 3);
    assert.equal(calls.filter((call) => call.error === null).length, 2);
    assert.equal(calls.filter((call) => call.error === "timed out").length, 1);
  } finally {
    store.close();
  }
});

// ---- 7. bounded stateCache + periodic retention on createTask -------------

test("store: stateCache stays bounded on read and write paths, refreshes LRU on hits and exposes forgetState", () => {
  const store = memStore({ stateCacheMax: 2 });
  try {
    store.createTask({ taskId: "t-a" });
    store.createTask({ taskId: "t-b" });
    assert.equal(store.stateCacheSize(), 2);
    const stateA = store.loadState("t-a");
    assert.equal(store.loadState("t-a"), stateA, "a cache hit returns the same state object");
    store.createTask({ taskId: "t-c" });
    assert.equal(store.stateCacheSize(), 2, "a third task evicts the LRU entry");
    assert.equal(store.loadState("t-a"), stateA, "the recently used task stayed cached");
    const stateC = store.getTask("t-c").state;
    assert.equal(store.getTask("t-c").state, stateC, "getTask reuses the cached parse");
    assert.equal(store.stateCacheSize(), 2);
    // A miss on the read path also trims the cache.
    store.getTask("t-b");
    assert.equal(store.stateCacheSize(), 2);
    store.loadState("t-missing");
    assert.equal(store.stateCacheSize(), 2);
    store.forgetState("t-c");
    assert.equal(store.stateCacheSize(), 1);
    store.forgetState(null);
    store.forgetState(undefined);
    assert.equal(store.stateCacheSize(), 1, "null/undefined forgetState are no-ops");
  } finally {
    store.close();
  }
});

test("store: the default stateCache cap bounds a long-lived store at 256 entries", () => {
  const store = memStore();
  try {
    for (let i = 0; i < 300; i += 1) store.createTask({ taskId: `t-${i}` });
    assert.equal(store.stateCacheSize(), 256);
    for (let i = 0; i < 300; i += 1) store.loadState(`t-${i}`);
    assert.equal(store.stateCacheSize(), 256);
  } finally {
    store.close();
  }
});

test("store: createTask prunes old terminal tasks at most once per pruneIntervalMs using store retentionDays/env", () => {
  let clock = BASE_MS;
  const store = createGatewayStore({
    file: ":memory:",
    pruneOnOpen: false,
    retentionDays: 30,
    pruneIntervalMs: 60 * 60 * 1000,
    now: () => iso(clock),
  });
  try {
    const seedOld = (taskId) => {
      store.createTask({ taskId, sessionKey: `s-${taskId}` });
      store.append(taskId, "intent/chosen", { intent: "DIRECT" });
      store.append(taskId, "task/completed", { snapshot: "s", verification: "unverified" });
      store.db.prepare("UPDATE gateway_tasks SET updated_at = ? WHERE task_id = ?").run(OLD_AT, taskId);
    };
    seedOld("old-1");
    seedOld("old-2");
    // The store opened at BASE_MS: a createTask at the same instant is not due.
    store.createTask({ taskId: "new-1", sessionKey: "s-new-1" });
    assert.equal(store.getTask("old-1").phase, "COMPLETED", "no prune before the interval elapses");
    // Advancing past the interval triggers one prune.
    clock = BASE_MS + 60 * 60 * 1000 + 1;
    store.createTask({ taskId: "new-2", sessionKey: "s-new-2" });
    assert.equal(store.getTask("old-1"), null, "the old terminal task was pruned");
    assert.equal(store.getTask("old-2"), null, "every old terminal task was pruned");
    // Within the interval nothing is pruned even though old-3 is old.
    seedOld("old-3");
    clock += 10 * 60 * 1000;
    store.createTask({ taskId: "new-3", sessionKey: "s-new-3" });
    assert.equal(store.getTask("old-3").phase, "COMPLETED", "10 minutes is inside the 1-hour interval");
    // After another interval it is pruned.
    clock += 60 * 60 * 1000;
    store.createTask({ taskId: "new-4", sessionKey: "s-new-4" });
    assert.equal(store.getTask("old-3"), null);
  } finally {
    store.close();
  }

  // options.env drives the retention kill switch (pruneOldTasks itself reads
  // process.env when no explicit env is passed).
  let clock2 = BASE_MS;
  const disabled = createGatewayStore({
    file: ":memory:",
    pruneOnOpen: false,
    env: { SWARM_RETENTION_DAYS: "0" },
    pruneIntervalMs: 1000,
    now: () => iso(clock2),
  });
  try {
    disabled.createTask({ taskId: "old-disabled", sessionKey: "s-disabled" });
    disabled.append("old-disabled", "intent/chosen", { intent: "DIRECT" });
    disabled.append("old-disabled", "task/completed", { snapshot: "s", verification: "unverified" });
    disabled.db.prepare("UPDATE gateway_tasks SET updated_at = ? WHERE task_id = ?").run(OLD_AT, "old-disabled");
    clock2 += 2000;
    disabled.createTask({ taskId: "new-disabled", sessionKey: "s-new-disabled" });
    assert.equal(disabled.getTask("old-disabled").phase, "COMPLETED", "retention env 0 keeps old tasks");
  } finally {
    disabled.close();
  }
});

// ---- operational warnings ride options.log ---------------------------------

test("store: schema_version and retention warnings ride options.log, console.warn only without a host log", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-store-log-"));
  const file = path.join(dir, "gateway.db");
  try {
    // Seed a database stamped by a "newer" gateway.
    const seeded = createGatewayStore({ file, pruneOnOpen: false });
    seeded.db.prepare("UPDATE gateway_meta SET value = ? WHERE key = 'schema_version'").run("999");
    seeded.close();

    const warnings = [];
    const consoleWarnings = [];
    const originalWarn = console.warn;
    console.warn = (line) => consoleWarnings.push(String(line));
    let store;
    try {
      // pruneIntervalMs: 0 makes the retention sweep due on every createTask.
      store = createGatewayStore({ file, pruneOnOpen: false, pruneIntervalMs: 0, log: (line) => warnings.push(String(line)) });
    } finally {
      console.warn = originalWarn;
    }
    try {
      assert.equal(warnings.length, 1, "the schema_version warning rides the injected log");
      assert.match(warnings[0], /schema_version 是 999/);
      assert.deepEqual(consoleWarnings, [], "console.warn is only the no-host fallback");
      // The stored value is still never overwritten.
      assert.equal(store.db.prepare("SELECT value FROM gateway_meta WHERE key = 'schema_version'").get().value, "999");

      // The retention-sweep failure line shares the same warn helper: a prune
      // that throws behind a successful createTask is logged, not rethrown.
      store.db.prepare("DROP TABLE gateway_receipts").run();
      assert.throws(() => store.db.prepare("SELECT * FROM gateway_receipts").all(), "receipts table is really gone");
      const before = warnings.length;
      store.createTask({ taskId: "t-after-drop", sessionKey: "s-after-drop" });
      assert.equal(warnings.length, before + 1, "the failed prune behind createTask logs one warning");
      assert.match(warnings[warnings.length - 1], /保留清理失败/);
      assert.deepEqual(consoleWarnings, [], "the retention warning also stays off console.warn");
    } finally {
      store.close();
    }

    // Without an injected log the console.warn fallback stays.
    const consoleWarnings2 = [];
    const originalWarn2 = console.warn;
    console.warn = (line) => consoleWarnings2.push(String(line));
    let fallback;
    try {
      fallback = createGatewayStore({ file, pruneOnOpen: false });
    } finally {
      console.warn = originalWarn2;
    }
    try {
      assert.equal(consoleWarnings2.length, 1, "without options.log the warning keeps the console.warn fallback");
      assert.match(consoleWarnings2[0], /schema_version 是 999/);
    } finally {
      fallback.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
