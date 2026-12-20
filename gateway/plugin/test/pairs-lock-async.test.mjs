// withPairsLockAsync acceptance: the control-service save/reset lock waits on
// TIMERS, never on Atomics.wait (the sync wait froze the whole Bun process for
// every plugin's streams when a CLI held the lock — measured 2026-12-21). The
// two variants share one createPairsLockSession step() so the wire protocol
// (wx create, owner token, stale recovery, PAIRS_LOCK_BUSY) cannot drift.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { pairsLockFile, withPairsLock, withPairsLockAsync } from "../pairs.mjs";

const PAIRS_MJS = new URL("../pairs.mjs", import.meta.url).href;

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-lock-async-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function spawnModule(t, script) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  });
  const done = new Promise((resolve) => child.on("close", (status) => resolve({ status, stdout, stderr })));
  return { child, done, stdout: () => stdout, stderr: () => stderr };
}

test("withPairsLockAsync: waits on timers behind a child holder and acquires within 150 ms of release", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "pairs.json");
  fs.writeFileSync(file, "{}\n");
  const acquiredFile = path.join(dir, "child-acquired");
  const releasedFile = path.join(dir, "child-released");
  const child = spawnModule(t, `
import fs from "node:fs";
import { withPairsLock } from ${JSON.stringify(PAIRS_MJS)};
withPairsLock(${JSON.stringify(file)}, () => {
  fs.writeFileSync(${JSON.stringify(acquiredFile)}, String(Date.now()));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
  fs.writeFileSync(${JSON.stringify(releasedFile)}, String(Date.now()));
});
`);

  const deadline = Date.now() + 5_000;
  while (!fs.existsSync(acquiredFile)) {
    if (Date.now() > deadline) throw new Error(`child never acquired: ${child.stderr()}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  // The wait must not freeze the loop: a 10 ms ticker keeps ticking through it.
  let ticks = 0;
  const ticker = setInterval(() => {
    ticks += 1;
  }, 10);
  const waitStarted = Date.now();
  const acquiredAt = await withPairsLockAsync(file, () => Date.now(), { retryMs: 10, timeoutMs: 5_000 });
  clearInterval(ticker);
  const releasedAt = Number(fs.readFileSync(releasedFile, "utf8"));
  assert.ok(
    acquiredAt - waitStarted >= 1_200,
    `the host actually waited out the child's ~1.5 s hold (${acquiredAt - waitStarted} ms)`,
  );
  assert.ok(acquiredAt - releasedAt < 150, `worst gap after release ${acquiredAt - releasedAt} ms (10 ms interval)`);
  // Liveness proof, not a throughput benchmark: an Atomics.wait-blocked loop
  // would show 0 ticks over the ~1.5 s hold; an alive loop shows some even
  // under full-suite load.
  assert.ok(ticks >= 5, `the event loop stayed alive behind the wait (${ticks} ticks)`);

  const result = await child.done;
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(pairsLockFile(file)), false, "the lock file is gone after both holders");
});

test("withPairsLockAsync: an async contender times out with PAIRS_LOCK_BUSY behind a sync holder", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "pairs.json");
  fs.writeFileSync(file, "{}\n");
  const heldFile = path.join(dir, "child-held");
  const run = spawnModule(t, `
import fs from "node:fs";
import { withPairsLock } from ${JSON.stringify(PAIRS_MJS)};
withPairsLock(${JSON.stringify(file)}, () => {
  fs.writeFileSync(${JSON.stringify(heldFile)}, "held");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
});
`);
  const deadline = Date.now() + 5_000;
  while (!fs.existsSync(heldFile)) {
    if (Date.now() > deadline) throw new Error(`child never acquired: ${run.stderr()}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const started = Date.now();
  await assert.rejects(
    withPairsLockAsync(file, () => "never", { retryMs: 10, timeoutMs: 200 }),
    (err) => err?.code === "PAIRS_LOCK_BUSY",
  );
  assert.ok(Date.now() - started >= 180, "the timeout window was honored before throwing");
  const result = await run.done;
  assert.equal(result.status, 0, result.stderr);
});

test("withPairsLockAsync: mutual exclusion with a sync holder in the same process", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "pairs.json");
  fs.writeFileSync(file, "{}\n");
  await withPairsLockAsync(file, async () => {
    assert.throws(
      () => withPairsLock(file, () => "never", { timeoutMs: 120, retryMs: 10 }),
      (err) => err?.code === "PAIRS_LOCK_BUSY",
      "the sync contender sees the async hold as busy",
    );
    await assert.rejects(
      withPairsLockAsync(file, () => "never", { timeoutMs: 120, retryMs: 10 }),
      (err) => err?.code === "PAIRS_LOCK_BUSY",
      "a nested async contender sees the same hold as busy",
    );
  });
  assert.equal(fs.existsSync(pairsLockFile(file)), false);
});

test("withPairsLockAsync: awaits fn, propagates value and rejection, and always releases", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "pairs.json");
  fs.writeFileSync(file, "{}\n");
  const value = await withPairsLockAsync(file, async (token, target) => {
    assert.equal(typeof token, "string");
    assert.equal(target, path.resolve(file));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(fs.existsSync(pairsLockFile(file)), true, "the lock is held for fn's whole await");
    return "ok";
  });
  assert.equal(value, "ok");
  assert.equal(fs.existsSync(pairsLockFile(file)), false, "released after fn settled");

  await assert.rejects(
    withPairsLockAsync(file, async () => {
      throw new Error("fn boom");
    }),
    /fn boom/,
  );
  assert.equal(fs.existsSync(pairsLockFile(file)), false, "released after a rejection");
});
