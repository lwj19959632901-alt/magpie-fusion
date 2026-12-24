// gateway/store.mjs 0.15 shared-layer tests: verification/completed reducer
// transitions, swarm board persistence (gateway_swarm_posts) and usageByRole.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { GATEWAY_SCHEMA_VERSION, createGatewayStore, reduce } from "../gateway/store.mjs";

const T0 = "2026-12-20T00:00:00.000Z";

function event(seq, type, payload = {}, taskId = "t-1") {
  return { schemaVersion: GATEWAY_SCHEMA_VERSION, id: `ev-${taskId}-${seq}`, taskId, seq, revision: 1, type, createdAt: T0, payload };
}

function workOrder(id = "wo_1", allowedPaths = ["src"]) {
  return { id, taskId: "t-1", revision: 1, mode: "implement", goal: "g", allowedPaths };
}

function toReviewing() {
  let state = reduce(undefined, event(1, "task/created", { parent: "s", selection: null }));
  state = reduce(state, event(2, "intent/chosen", { intent: "DELEGATE" }));
  state = reduce(state, event(3, "work-order/prepared", { order: workOrder(), reservedChild: null }));
  state = reduce(
    state,
    event(4, "report/submitted", { report: { workOrderId: "wo_1", revision: 1, status: "completed", summary: "done" } }),
  );
  return state;
}

const VERIFIED_REPORT = {
  schemaVersion: 1,
  workOrderId: "wo_1",
  revision: 1,
  outcome: "verified",
  reason: null,
  summary: "所有检查通过",
  checks: [{ id: "check-1", command: "node --test", status: "passed", exitCode: 0, summary: "ok" }],
};

function verifiedReviewing() {
  const state = toReviewing();
  return reduce(state, event(5, "verification/completed", { workOrderId: "wo_1", verification: "verified", report: VERIFIED_REPORT }));
}

// ---- verification reducer ---------------------------------------------------

test("reducer: task starts unverified; verification/completed records report; accept preserves verification", () => {
  let state = reduce(undefined, event(1, "task/created", { parent: "s", selection: null }));
  assert.equal(state.verification, "unverified");
  state = reduce(state, event(2, "intent/chosen", { intent: "DELEGATE" }));
  state = reduce(state, event(3, "work-order/prepared", { order: workOrder(), reservedChild: null }));
  state = reduce(
    state,
    event(4, "report/submitted", { report: { workOrderId: "wo_1", revision: 1, status: "completed", summary: "done" } }),
  );
  assert.equal(state.phase, "REVIEWING");
  assert.equal(state.verification, "unverified");
  assert.equal(state.verificationReport, undefined);

  state = reduce(state, event(5, "verification/completed", { workOrderId: "wo_1", verification: "verified", report: VERIFIED_REPORT }));
  assert.equal(state.verification, "verified");
  assert.deepEqual(state.verificationReport, VERIFIED_REPORT);

  state = reduce(
    state,
    event(6, "review/completed", {
      decision: "accept",
      reason: "核对完成",
      verdicts: [{ index: 1, met: true, evidence: "test/index.test.mjs" }],
    }),
  );
  assert.equal(state.phase, "REVIEWING");
  assert.equal(state.verification, "verified", "accept no longer forces unverified");
  assert.deepEqual(state.verificationReport, VERIFIED_REPORT);
  assert.equal(state.review.decision, "accept");
  assert.equal(state.review.verificationOverride, null);

  state = reduce(state, event(7, "task/completed", { snapshot: "s", verification: state.verification }));
  assert.equal(state.phase, "COMPLETED");
  assert.equal(state.verification, "verified");
  assert.deepEqual(state.verificationReport, VERIFIED_REPORT);
});

test("reducer: verification/completed accepts failed/unverified and coerces unknown values to unverified", () => {
  const failedReport = { ...VERIFIED_REPORT, outcome: "failed", summary: "check-1 failed" };
  let state = reduce(toReviewing(), event(5, "verification/completed", { workOrderId: "wo_1", verification: "failed", report: failedReport }));
  assert.equal(state.verification, "failed");
  assert.deepEqual(state.verificationReport, failedReport);

  state = reduce(toReviewing(), event(5, "verification/completed", { workOrderId: "wo_1", verification: "unverified", report: null }));
  assert.equal(state.verification, "unverified");
  assert.equal(state.verificationReport, null);

  state = reduce(toReviewing(), event(5, "verification/completed", { workOrderId: "wo_1", verification: "bogus", report: failedReport }));
  assert.equal(state.verification, "unverified");
});

test("reducer: verification/completed requires REVIEWING and the current work order", () => {
  const planning = reduce(
    reduce(reduce(undefined, event(1, "task/created", { parent: "s", selection: null })), event(2, "intent/chosen", { intent: "DELEGATE" })),
    event(3, "work-order/prepared", { order: workOrder(), reservedChild: null }),
  );
  assert.throws(
    () => reduce(planning, event(4, "verification/completed", { workOrderId: "wo_1", verification: "verified", report: VERIFIED_REPORT })),
    (err) => err.code === "event_conflict" && /verification requires REVIEWING/.test(err.message),
  );
  const reviewing = toReviewing();
  assert.throws(
    () => reduce(reviewing, event(5, "verification/completed", { workOrderId: "wo_other", verification: "verified", report: VERIFIED_REPORT })),
    (err) => err.code === "work_order_conflict" && /does not belong to the current work order/.test(err.message),
  );
  const noOrder = reduce(
    reduce(undefined, event(1, "task/created", { parent: "s", selection: null })),
    event(2, "intent/chosen", { intent: "DIRECT" }),
  );
  assert.throws(
    () => reduce(noOrder, event(3, "verification/completed", { workOrderId: "wo_1", verification: "verified", report: null })),
    (err) => err.code === "work_order_conflict",
  );
});

test("reducer: failed verification cannot complete as verified without an accept review", () => {
  const failedReport = { ...VERIFIED_REPORT, outcome: "failed" };
  let state = reduce(toReviewing(), event(5, "verification/completed", { workOrderId: "wo_1", verification: "failed", report: failedReport }));
  assert.throws(() => reduce(state, event(6, "task/completed", { snapshot: "s", verification: "verified" })), /review_ticket_required|accepting review/);
  state = reduce(
    state,
    event(6, "review/completed", {
      decision: "accept",
      reason: "override",
      verdicts: [],
      verificationOverride: "失败项是既有问题，本次不需要新增通过",
    }),
  );
  assert.equal(state.verification, "failed", "accept still preserves failed");
  assert.equal(state.review.verificationOverride, "失败项是既有问题，本次不需要新增通过");
  state = reduce(state, event(7, "task/completed", { snapshot: "s", verification: state.verification }));
  assert.equal(state.phase, "COMPLETED");
  assert.equal(state.verification, "failed", "task/completed records the truthful failed verification");
  assert.deepEqual(state.verificationReport, failedReport);
});

test("reducer: report/submitted resets verification and clears the report", () => {
  let state = verifiedReviewing();
  state = reduce(
    state,
    event(6, "report/submitted", { report: { workOrderId: "wo_1", revision: 1, status: "completed", summary: "second pass" } }),
  );
  assert.equal(state.phase, "REVIEWING");
  assert.equal(state.verification, "unverified");
  assert.equal(state.verificationReport, undefined);
});

test("reducer: reworked / scope-expanded / new work order reset verification and clear the report", () => {
  const reworked = reduce(verifiedReviewing(), event(6, "work-order/reworked", { workOrderId: "wo_1" }));
  assert.equal(reworked.phase, "REWORK");
  assert.equal(reworked.verification, "unverified");
  assert.equal(reworked.verificationReport, undefined);
  assert.equal(reworked.review, undefined);

  const expanded = reduce(
    verifiedReviewing(),
    event(6, "work-order/scope-expanded", { workOrderId: "wo_1", allowedPaths: ["src", "test"] }),
  );
  assert.equal(expanded.verification, "unverified");
  assert.equal(expanded.verificationReport, undefined);
  assert.deepEqual(expanded.currentWorkOrder.allowedPaths, ["src", "test"]);

  const replaced = reduce(
    verifiedReviewing(),
    event(6, "work-order/prepared", { order: workOrder("wo_2"), reservedChild: null }),
  );
  assert.equal(replaced.phase, "PLANNING");
  assert.equal(replaced.verification, "unverified");
  assert.equal(replaced.verificationReport, undefined);
  assert.equal(replaced.currentWorkOrder.id, "wo_2");
});

test("reducer: rework / needs-decision reviews store verificationOverride and preserve current verification", () => {
  let state = verifiedReviewing();
  const rework = reduce(
    state,
    event(6, "review/completed", { decision: "rework", reason: "补齐边界", verdicts: [], verificationOverride: "ignored for rework" }),
  );
  assert.equal(rework.phase, "REWORK");
  assert.equal(rework.verification, "verified");
  assert.equal(rework.review.verificationOverride, "ignored for rework");

  const decision = reduce(
    state,
    event(6, "review/completed", { decision: "needs-decision", reason: "要用户决定", verdicts: [] }),
  );
  assert.equal(decision.phase, "NEEDS_DECISION");
  assert.equal(decision.verification, "verified");
  assert.equal(decision.review.verificationOverride, null);
});

test("reducer: legacy state without verification fields still accepts reviews and completes", () => {
  const legacy = JSON.parse(JSON.stringify(verifiedReviewing()));
  delete legacy.verification;
  delete legacy.verificationReport;
  let state = reduce(
    legacy,
    event(6, "review/completed", { decision: "accept", reason: "legacy", verdicts: [] }),
  );
  assert.equal(state.review.decision, "accept");
  assert.equal(state.verification, undefined);
  state = reduce(state, event(7, "task/completed", { snapshot: "s", verification: "unverified" }));
  assert.equal(state.verification, "unverified");
  assert.equal(state.phase, "COMPLETED");
});

test("store: verification/completed + accept persist through append/getTask and clear on rework", () => {
  const store = createGatewayStore({ file: ":memory:" });
  try {
    store.createTask({ taskId: "t-ver", sessionKey: "s-ver" });
    store.append("t-ver", "intent/chosen", { intent: "DELEGATE" });
    store.append("t-ver", "work-order/prepared", { order: workOrder(), reservedChild: null });
    store.append("t-ver", "report/submitted", { report: { workOrderId: "wo_1", revision: 1, status: "completed", summary: "done" } });
    store.append("t-ver", "verification/completed", { workOrderId: "wo_1", verification: "verified", report: VERIFIED_REPORT });
    assert.equal(store.loadState("t-ver").verification, "verified");
    assert.deepEqual(store.loadState("t-ver").verificationReport, VERIFIED_REPORT);
    assert.ok(store.listEvents("t-ver", 20).some((row) => row.type === "verification/completed"));

    store.append("t-ver", "review/completed", {
      decision: "accept",
      reason: "ok",
      verdicts: [{ index: 1, met: true, evidence: "x" }],
      verificationOverride: null,
    });
    assert.equal(store.getTask("t-ver").state.verification, "verified");

    store.append("t-ver", "work-order/reworked", { workOrderId: "wo_1" });
    const after = store.getTask("t-ver").state;
    assert.equal(after.phase, "REWORK");
    assert.equal(after.verification, "unverified");
    assert.equal("verificationReport" in after, false, "cleared report is not persisted");
  } finally {
    store.close();
  }
});

// ---- swarm board -------------------------------------------------------------

test("store: appendSwarmPost assigns per-task seq and listSwarmPosts filters/clamps", () => {
  const store = createGatewayStore({ file: ":memory:" });
  try {
    const a1 = store.appendSwarmPost({ taskId: "task-a", sender: "coordinator", recipients: ["@all"], kind: "status", content: "start" });
    assert.equal(a1.seq, 1);
    assert.equal(a1.taskId, "task-a");
    assert.equal(a1.sender, "coordinator");
    assert.deepEqual(a1.recipients, ["@all"]);
    assert.equal(a1.kind, "status");
    assert.equal(a1.content, "start");
    assert.equal(typeof a1.id, "string");
    assert.equal(typeof a1.at, "string");

    const a2 = store.appendSwarmPost({ taskId: "task-a", sender: "worker-1", recipients: ["coordinator"], content: "question" });
    assert.equal(a2.seq, 2);
    assert.equal(a2.kind, null);

    const b1 = store.appendSwarmPost({ taskId: "task-b", sender: "coordinator", recipients: [], kind: null, content: "other" });
    assert.equal(b1.seq, 1, "seq is scoped per task");

    const a3 = store.appendSwarmPost({ taskId: "task-a", sender: "coordinator", recipients: ["worker-1"], kind: "answer", content: "reply" });
    assert.equal(a3.seq, 3);

    const all = store.listSwarmPosts("task-a");
    assert.deepEqual(all.map((post) => post.seq), [1, 2, 3]);
    assert.deepEqual(all.map((post) => post.content), ["start", "question", "reply"]);
    assert.deepEqual(all[0].recipients, ["@all"]);
    assert.equal(all[1].kind, null);
    assert.equal(all[0].at, a1.at);
    assert.equal(all[2].id, a3.id);

    assert.deepEqual(store.listSwarmPosts("task-a", { sinceSeq: 1 }).map((post) => post.seq), [2, 3]);
    assert.deepEqual(store.listSwarmPosts("task-a", { sinceSeq: 1, limit: 1 }).map((post) => post.seq), [2]);
    assert.deepEqual(store.listSwarmPosts("task-a", { limit: 0 }).map((post) => post.seq), [1], "limit clamps to 1");
    assert.equal(store.listSwarmPosts("task-a", { limit: 9999 }).length, 3);
    assert.equal(store.listSwarmPosts("task-a", { limit: "x" }).length, 3, "non-finite limit falls back to 200");
    assert.deepEqual(store.listSwarmPosts("missing"), []);
    assert.deepEqual(store.listSwarmPosts(""), []);
    assert.deepEqual(store.listSwarmPosts(null), []);
  } finally {
    store.close();
  }
});

test("store: appendSwarmPost validates taskId/sender/content/recipients/kind", () => {
  const store = createGatewayStore({ file: ":memory:" });
  try {
    const invalid = (input) => assert.throws(() => store.appendSwarmPost(input), (err) => err.code === "swarm_post_invalid");
    invalid({ taskId: "", sender: "s", recipients: [], content: "x" });
    invalid({ taskId: "   ", sender: "s", recipients: [], content: "x" });
    invalid({ sender: "s", recipients: [], content: "x" });
    invalid({ taskId: "t", sender: "", recipients: [], content: "x" });
    invalid({ taskId: "t", sender: "s", recipients: [], content: "" });
    invalid({ taskId: "t", sender: "s", recipients: [], content: "   " });
    invalid({ taskId: "t", sender: "s", content: "x" });
    invalid({ taskId: "t", sender: "s", recipients: "all", content: "x" });
    invalid({ taskId: "t", sender: "s", recipients: ["ok", 5], content: "x" });
    invalid({ taskId: "t", sender: "s", recipients: [], content: "x", kind: 7 });
    assert.deepEqual(store.listSwarmPosts("t"), [], "no invalid post was written");
  } finally {
    store.close();
  }
});

test("store: swarm posts persist across reopen and keep incrementing seq", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-store-"));
  const file = path.join(dir, "gateway.db");
  try {
    const first = createGatewayStore({ file, pruneOnOpen: false });
    try {
      first.appendSwarmPost({ taskId: "task-p", sender: "coordinator", recipients: ["@all"], kind: "brief", content: "first" });
      first.appendSwarmPost({ taskId: "task-p", sender: "worker-1", recipients: ["coordinator"], kind: "report", content: "second" });
    } finally {
      first.close();
    }
    const second = createGatewayStore({ file, pruneOnOpen: false });
    try {
      const posts = second.listSwarmPosts("task-p");
      assert.equal(posts.length, 2);
      assert.deepEqual(posts.map((post) => post.seq), [1, 2]);
      assert.deepEqual(posts[0].recipients, ["@all"]);
      assert.equal(posts[0].kind, "brief");
      const appended = second.appendSwarmPost({ taskId: "task-p", sender: "coordinator", recipients: ["worker-1"], content: "third" });
      assert.equal(appended.seq, 3);
      assert.deepEqual(second.listSwarmPosts("task-p").map((post) => post.seq), [1, 2, 3]);
    } finally {
      second.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("store: retention prunes swarm posts of old terminal tasks only", () => {
  const store = createGatewayStore({ file: ":memory:", pruneOnOpen: false, now: () => T0 });
  try {
    store.createTask({ taskId: "old-posts" });
    store.append("old-posts", "intent/chosen", { intent: "DIRECT" });
    store.append("old-posts", "task/completed", { snapshot: "s", verification: "unverified" });
    store.appendSwarmPost({ taskId: "old-posts", sender: "coordinator", recipients: [], content: "old" });

    store.createTask({ taskId: "live-posts" });
    store.append("live-posts", "intent/chosen", { intent: "DIRECT" });
    store.appendSwarmPost({ taskId: "live-posts", sender: "coordinator", recipients: [], content: "live" });

    store.db.prepare("UPDATE gateway_tasks SET updated_at = ? WHERE task_id = 'old-posts'").run("2020-01-01T00:00:00.000Z");
    const result = store.pruneOldTasks({ olderThanDays: 30, now: () => T0 });
    assert.equal(result.tasks, 1);
    assert.equal(result.rows.gateway_swarm_posts, 1);
    assert.deepEqual(store.listSwarmPosts("old-posts"), []);
    assert.equal(store.listSwarmPosts("live-posts").length, 1);
  } finally {
    store.close();
  }
});

test("store: board seq is never re-issued after a stale-open prune deleted the posts", () => {
  const store = createGatewayStore({ file: ":memory:", pruneOnOpen: false, now: () => T0 });
  try {
    store.createTask({ taskId: "stale-open", sessionKey: "s-stale-open" });
    store.append("stale-open", "intent/chosen", { intent: "DIRECT" });
    const p1 = store.appendSwarmPost({ taskId: "stale-open", sender: "coordinator", recipients: ["@w1"], kind: "brief", content: "first" });
    const p2 = store.appendSwarmPost({ taskId: "stale-open", sender: "coordinator", recipients: ["@all"], content: "second" });
    assert.deepEqual([p1.seq, p2.seq], [1, 2]);

    // A stale-open prune deletes the task and its posts while an in-memory
    // session may still hold board cursors (worker.boardCursor, boardLatestSeq)
    // at seq 2 — the scenario this guard exists for.
    store.db.prepare("UPDATE gateway_tasks SET updated_at = ? WHERE task_id = 'stale-open'").run("2020-01-01T00:00:00.000Z");
    const result = store.pruneOldTasks({ olderThanDays: 30, includeStaleOpen: true, now: () => T0 });
    assert.equal(result.tasks, 1);
    assert.deepEqual(store.listSwarmPosts("stale-open"), [], "the prune deleted every post");

    const p3 = store.appendSwarmPost({ taskId: "stale-open", sender: "coordinator", recipients: ["@w1"], content: "after prune" });
    assert.equal(p3.seq, 3, "seq allocation survives post deletion (was: re-issued seq 1, invisible to every reader)");
    assert.deepEqual(store.listSwarmPosts("stale-open", { sinceSeq: 2 }).map((post) => post.seq), [3], "a reader at the old cursor sees the new post");
    assert.deepEqual(store.listSwarmPosts("stale-open", { sinceSeq: 1 }).map((post) => post.seq), [3]);
    const p4 = store.appendSwarmPost({ taskId: "stale-open", sender: "coordinator", recipients: ["@all"], content: "third after prune" });
    assert.equal(p4.seq, 4, "allocation stays monotonic after the gap");
  } finally {
    store.close();
  }
});

// ---- usageByRole -------------------------------------------------------------

test("store: usageByRole groups by role without changing usageForTask", () => {
  const store = createGatewayStore({ file: ":memory:" });
  try {
    const add = (role, usage, extra = {}) => store.recordUsage({ taskId: "task-u", sessionKey: "s", role, usage, ...extra });
    add("lead", { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 });
    add("worker", { input_tokens: 40, output_tokens: 8 });
    add("verifier", { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 1 });
    add("verifier", { input_tokens: 12, output_tokens: 3 });
    add("advisor", { input_tokens: 7, output_tokens: 2 });
    add("swarm:alpha", { input_tokens: 30, output_tokens: 6, cache_write_tokens: 4 });

    assert.deepEqual(store.usageByRole("task-u"), {
      lead: { calls: 1, input: 100, output: 20, cacheRead: 5, cacheWrite: 2 },
      worker: { calls: 1, input: 40, output: 8, cacheRead: 0, cacheWrite: 0 },
      verifier: { calls: 2, input: 22, output: 7, cacheRead: 1, cacheWrite: 0 },
      advisor: { calls: 1, input: 7, output: 2, cacheRead: 0, cacheWrite: 0 },
      "swarm:alpha": { calls: 1, input: 30, output: 6, cacheRead: 0, cacheWrite: 4 },
    });

    const summary = store.usageForTask("task-u");
    assert.deepEqual(Object.keys(summary).sort(), ["lead", "total", "worker"], "usageForTask shape is unchanged");
    assert.deepEqual(summary.lead, { calls: 1, input: 100, output: 20, cacheRead: 5, cacheWrite: 2 });
    assert.deepEqual(summary.worker, { calls: 1, input: 40, output: 8, cacheRead: 0, cacheWrite: 0 });
    assert.deepEqual(summary.total, { calls: 6, input: 199, output: 43, cacheRead: 6, cacheWrite: 6 });

    assert.deepEqual(store.usageByRole("missing"), {});
    assert.deepEqual(store.usageByRole(""), {});
    assert.deepEqual(store.usageByRole(null), {});
    assert.deepEqual(store.usageByRole(undefined), {});
  } finally {
    store.close();
  }
  assert.deepEqual(store.usageByRole("task-u"), {}, "closed database degrades to an empty object");
});
