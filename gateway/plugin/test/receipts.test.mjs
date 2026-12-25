// gateway/plugin/receipts.mjs + the engine turn-end hook: metadata-only
// latest-run snapshots atomically written under .generated/receipt-<mode>.js
// (dedupe, privacy boundary, silent failure, and per-engine task routing).
//
// Run with: node --test test/*.test.mjs (from gateway/plugin).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  RECEIPT_MODES,
  buildReceiptMeta,
  defaultReceiptFile,
  receiptFilename,
  receiptGlobal,
  renderReceiptJs,
  writeReceiptFile,
  writeReceiptForTask,
} from "../receipts.mjs";
import { createSwarmEngine } from "../engine.mjs";

function taskWith(overrides = {}) {
  return {
    taskId: "task_secret_id",
    sessionKey: "hdr:session-secret",
    phase: "COMPLETED",
    updatedAt: "2026-12-23T00:15:00.000Z",
    state: {
      phase: "COMPLETED",
      verification: "verified",
      verificationReport: {
        outcome: "verified",
        summary: "SECRET REPORT SUMMARY",
        checks: [
          { id: "c1", status: "passed", summary: "passed" },
          { id: "c2", status: "failed", summary: "failed" },
          { id: "c3", status: "error", summary: "error" },
          { id: "c4", status: "skipped", summary: "skipped" },
        ],
      },
      review: { decision: "accept", reason: "SECRET REVIEW REASON", verdicts: [{ evidence: "SECRET EVIDENCE" }] },
      reworkRounds: 2,
      currentWorkOrder: { id: "wo1", goal: "SECRET GOAL", allowedPaths: ["secret/path"] },
      lastReport: { status: "completed", summary: "SECRET WORKER SUMMARY" },
      candidateReport: { summary: "SECRET CANDIDATE" },
    },
    ...overrides,
  };
}

test("buildReceiptMeta: fixed metadata shape only (no goal/summary/sessionKey/taskId/reasons)", () => {
  const meta = buildReceiptMeta("swarm", taskWith());
  assert.deepEqual(meta, {
    schemaVersion: 1,
    mode: "swarm",
    phase: "COMPLETED",
    verification: "verified",
    checks: { total: 4, passed: 1, failed: 2 },
    review: "accept",
    reworkRounds: 2,
    updatedAt: "2026-12-23T00:15:00.000Z",
  });
  assert.deepEqual(Object.keys(meta), [
    "schemaVersion",
    "mode",
    "phase",
    "verification",
    "checks",
    "review",
    "reworkRounds",
    "updatedAt",
  ]);
  const serialized = JSON.stringify(meta);
  for (const secret of ["SECRET", "session-secret", "task_secret_id", "hdr:", "secret/path"]) {
    assert.equal(serialized.includes(secret), false, `${secret} must never enter a receipt`);
  }
});

test("buildReceiptMeta: a verified report carries no failureReason; a failed report carries the real reason", () => {
  const verified = buildReceiptMeta(
    "swarm",
    taskWith({
      state: {
        phase: "COMPLETED",
        verification: "verified",
        verificationReport: { outcome: "verified", reason: "should-not-appear", summary: "S", checks: [] },
      },
    }),
  );
  assert.equal("failureReason" in verified, false, "a verified receipt omits failureReason even when the report has a reason");

  const failed = buildReceiptMeta(
    "swarm",
    taskWith({
      state: {
        phase: "COMPLETED",
        verification: "failed",
        verificationReport: {
          outcome: "failed",
          reason: "failed: w/check-1",
          summary: "SECRET REPORT SUMMARY",
          checks: [{ id: "check-1", status: "failed", summary: "SECRET CHECK SUMMARY" }],
        },
      },
    }),
  );
  assert.equal(failed.failureReason, "failed: w/check-1", "the real failure reason rides the receipt");
  const serialized = JSON.stringify(failed);
  assert.equal(serialized.includes("SECRET"), false, "no task/report/summary text enters the receipt");
});

test("buildReceiptMeta: comboId projects as combo; absent comboId omits the field", () => {
  const withCombo = buildReceiptMeta("swarm", taskWith(), { comboId: "kimi-k3+flash" });
  assert.equal(withCombo.combo, "kimi-k3+flash");
  const without = buildReceiptMeta("swarm", taskWith());
  assert.equal("combo" in without, false, "no comboId -> no combo field");
});

test("buildReceiptMeta: defaults and projection normalization (review/rework/verification normalised)", () => {
  const paused = buildReceiptMeta("swarm", {
    updatedAt: "2026-12-22T08:05:00.000Z",
    state: { phase: "PAUSED", verification: "failed", review: { decision: "needs-decision" }, reworkRounds: 0 },
  });
  assert.deepEqual(paused, {
    schemaVersion: 1,
    mode: "swarm",
    phase: "PAUSED",
    verification: "failed",
    checks: { total: 0, passed: 0, failed: 0 },
    review: "needs-decision",
    reworkRounds: 0,
    updatedAt: "2026-12-22T08:05:00.000Z",
  });
  const bare = buildReceiptMeta("custom", { phase: "READY", state: {} });
  assert.equal(bare.phase, "READY");
  assert.equal(bare.verification, "unverified");
  assert.equal(bare.review, null);
  assert.equal(bare.updatedAt, null);
  // Unknown verification strings are coerced to unverified, never passed through.
  const odd = buildReceiptMeta("custom", { state: { verification: "SOMETHING_ELSE" }, updatedAt: 123 });
  assert.equal(odd.verification, "unverified");
  assert.equal(odd.updatedAt, null);
});

test("renderReceiptJs: one global per mode, deterministic bytes, parseable back", () => {
  assert.deepEqual([...RECEIPT_MODES], ["swarm"]);
  assert.equal(receiptGlobal("swarm"), "MAGPIE_SWARM_RECEIPT_SWARM");
  assert.equal(receiptFilename("swarm"), "receipt-swarm.js");
  const meta = buildReceiptMeta("swarm", taskWith());
  const js = renderReceiptJs("swarm", meta);
  assert.match(js, /^\/\/ Generated by the Swarm plugin/);
  assert.match(js, /window\.MAGPIE_SWARM_RECEIPT_SWARM = \{/);
  assert.equal(js, renderReceiptJs("swarm", meta), "content is deterministic");
  const eq = js.indexOf("=");
  const parsed = JSON.parse(js.slice(eq + 1).trim().replace(/;$/, ""));
  assert.deepEqual(parsed, meta);
});

test("writeReceiptFile: atomic write, content dedupe (no rewrite), and temp cleanup on failure", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-receipt-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "nested", "receipt-swarm.js");

  const first = writeReceiptFile(file, "window.X = 1;\n");
  assert.equal(first.changed, true);
  assert.equal(fs.readFileSync(file, "utf8"), "window.X = 1;\n");

  const second = writeReceiptFile(file, "window.X = 1;\n");
  assert.equal(second.changed, false, "identical content is not rewritten");

  const third = writeReceiptFile(file, "window.X = 2;\n");
  assert.equal(third.changed, true);
  assert.equal(fs.readFileSync(file, "utf8"), "window.X = 2;\n");
  assert.deepEqual(
    fs.readdirSync(path.dirname(file)).filter((name) => name.includes(".tmp-")),
    [],
    "no temp files remain",
  );

  // Failure cleanup: rename onto an existing directory fails, temp is removed.
  const target = path.join(dir, "target-dir");
  fs.mkdirSync(target);
  assert.throws(() => writeReceiptFile(target, "x"));
  assert.deepEqual(
    fs.readdirSync(dir).filter((name) => name.includes(".tmp-")),
    [],
    "the temp file is cleaned up when rename fails",
  );
});

test("writeReceiptForTask: writes the projection, skips tasks without state, and swallows write failures", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-receipt-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "receipt-swarm.js");
  const written = writeReceiptForTask({ mode: "swarm", task: taskWith(), file });
  assert.equal(written.changed, true);
  const text = fs.readFileSync(file, "utf8");
  assert.match(text, /MAGPIE_SWARM_RECEIPT_SWARM/);
  assert.equal(text.includes("SECRET"), false);

  assert.equal(writeReceiptForTask({ mode: "swarm", task: { state: null }, file }), null);
  assert.equal(writeReceiptForTask({ mode: "swarm", task: null, file }), null);

  const logs = [];
  const target = path.join(dir, "is-a-directory");
  fs.mkdirSync(target);
  const failed = writeReceiptForTask({
    mode: "swarm",
    task: taskWith(),
    file: target,
    log: (line) => logs.push(line),
  });
  assert.equal(failed, null);
  assert.ok(logs.some((line) => /receipt swarm write failed/.test(line)));
});

// ---- engine hook -----------------------------------------------------------

function fakeResponseCoordinator(store, sessionTaskId) {
  let seenKey = null;
  return {
    handleTurn: async ({ sink, sessionKey }) => {
      seenKey = sessionKey;
      sink.writeHead(200, { "content-type": "application/json" });
      sink.end(
        JSON.stringify({
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "auto",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      );
    },
    session: (key) => (key === seenKey ? { key, taskId: sessionTaskId } : null),
    close: () => {},
  };
}

function fakeStore(tasks, sessionMap = {}) {
  return {
    taskForSession: (key) => sessionMap[key] ?? null,
    getTask: (id) => tasks[id] ?? null,
    close: () => {},
  };
}

test("engine hook: writes .generated/receipt-<mode>.js from THIS engine's session task (never taskForSession or newest task)", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-receipt-engine-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ourTask = taskWith({ taskId: "task-ours", updatedAt: "2026-12-23T01:00:00.000Z" });
  const otherTask = taskWith({
    taskId: "task-other",
    updatedAt: "2026-12-23T02:00:00.000Z",
    state: { phase: "PAUSED", verification: "failed", checks: [], reworkRounds: 0 },
  });
  const store = fakeStore(
    { "task-ours": ourTask, "task-other": otherTask },
    // The same sessionKey was bound to another mode's task later: the engine
    // must follow its OWN coordinator session, not the shared table or a
    // global "newest" guess.
    { "shared-session": "task-other" },
  );
  const engine = createSwarmEngine({
    leadModel: "provider/lead",
    workerModel: "provider/worker",
    workflow: "swarm",
    store,
    callLlm: async () => {
      throw new Error("not called");
    },
    swarmFactory: () => fakeResponseCoordinator(store, "task-ours"),
    receiptsDir: dir,
  });
  try {
    const response = await engine.respond({
      body: { model: "auto", messages: [{ role: "user", content: "hi" }], stream: false },
      sessionKey: "shared-session",
    });
    assert.equal(response.status, 200);
    const file = path.join(dir, "receipt-swarm.js");
    assert.equal(fs.existsSync(file), true, "receipt-swarm.js written beside the plugin (or receiptsDir)");
    const text = fs.readFileSync(file, "utf8");
    assert.match(text, /window\.MAGPIE_SWARM_RECEIPT_SWARM = /);
    const meta = JSON.parse(text.slice(text.indexOf("=") + 1).trim().replace(/;$/, ""));
    assert.equal(meta.mode, "swarm");
    assert.equal(meta.phase, "COMPLETED");
    assert.equal(meta.verification, "verified", "the engine's own task won, not the shared/newest task");
    assert.equal(meta.reworkRounds, 2);
    assert.equal(text.includes("SECRET"), false);

    // Second turn with identical state: content is deduped (mtime unchanged).
    const before = fs.statSync(file).mtimeMs;
    await engine.respond({
      body: { model: "auto", messages: [{ role: "user", content: "again" }], stream: false },
      sessionKey: "shared-session",
    });
    assert.equal(fs.statSync(file).mtimeMs, before, "unchanged snapshot is not rewritten");
  } finally {
    engine.close();
  }
});

test("engine hook: falls back to store.taskForSession when the coordinator exposes no session, and a write failure never breaks the turn", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-receipt-engine-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const task = taskWith({ taskId: "task-fallback" });
  const store = fakeStore({ "task-fallback": task }, { "fallback-session": "task-fallback" });
  const logs = [];
  const engine = createSwarmEngine({
    leadModel: "provider/lead",
    workerModel: "provider/worker",
    workflow: "swarm",
    store,
    callLlm: async () => {
      throw new Error("not called");
    },
    swarmFactory: () => ({
      handleTurn: async ({ sink }) => {
        sink.writeHead(200, { "content-type": "application/json" });
        sink.end(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: "auto", content: [], stop_reason: "end_turn", usage: {} }));
      },
      close: () => {},
    }),
    receiptFile: path.join(dir, "receipt-swarm.js"),
    log: (line) => logs.push(line),
  });
  try {
    const response = await engine.respond({
      body: { model: "auto", messages: [{ role: "user", content: "hi" }], stream: false },
      sessionKey: "fallback-session",
    });
    assert.equal(response.status, 200);
    assert.equal(fs.existsSync(path.join(dir, "receipt-swarm.js")), true);
  } finally {
    engine.close();
  }

  // A failing receipt write (target is a directory) is logged and swallowed:
  // the turn still answers 200.
  const brokenLogs = [];
  const broken = createSwarmEngine({
    leadModel: "provider/lead",
    workerModel: "provider/worker",
    workflow: "swarm",
    store,
    callLlm: async () => {
      throw new Error("not called");
    },
    swarmFactory: () => fakeResponseCoordinator(store, "task-fallback"),
    receiptFile: dir,
    log: (line) => brokenLogs.push(line),
  });
  try {
    const response = await broken.respond({
      body: { model: "auto", messages: [{ role: "user", content: "hi" }], stream: false },
      sessionKey: "fallback-session",
    });
    assert.equal(response.status, 200);
    assert.ok(brokenLogs.some((line) => /receipt swarm write failed/.test(line)));
  } finally {
    broken.close();
  }
});

test("defaultReceiptFile: lands under the plugin's .generated directory as receipt-<mode>.js", () => {
  for (const mode of RECEIPT_MODES) {
    const file = defaultReceiptFile(mode);
    assert.equal(path.basename(file), `receipt-${mode}.js`);
    assert.equal(path.basename(path.dirname(file)), ".generated");
  }
});
