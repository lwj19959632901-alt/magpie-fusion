import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { pairsLockFile, readPairsRevision, withPairsLock, writePairsDocumentAtomic } from "../pairs.mjs";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "pairs-cli.mjs");
const LEAD = "dumate/kimi-k31";
const WORKER = "workbuddy/hy4flash";

function fixture(t, pairs = [{ id: "auto", lead: LEAD, worker: WORKER }]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-cli-hot-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "pairs.json");
  writePairsDocumentAtomic(file, { schemaVersion: 2, hot: true, pairs });
  const controlFile = path.join(dir, "control.js");
  fs.writeFileSync(controlFile, "window.MAGPIE_FUSION_CONTROL = {ready:true,hot:true,port:1,bootstrapPath:'/sentinel'};\n");
  return { dir, file, controlFile, env: { ...process.env, FUSION_PAIRS_FILE: file } };
}

function run(env, ...args) {
  return spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8" });
}

function spawnAsync(env, nodeArgs, args) {
  let done = false;
  const child = spawn(process.execPath, [...nodeArgs, CLI, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const promise = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (status) => {
      done = true;
      resolve({ status, stdout, stderr });
    });
  });
  return { child, promise, isDone: () => done };
}

function runAsync(env, ...args) {
  return spawnAsync(env, [], args).promise;
}

test("pairs-cli hot set uses the shared lock, preserves schema-v2 and never reads control metadata", (t) => {
  const { file, controlFile, env } = fixture(t);
  const before = readPairsRevision(file);
  const metadata = fs.readFileSync(controlFile, "utf8");
  const result = run(env, "set", "swarm", "--lead", LEAD, "--worker", WORKER);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /auto 将按文件自身 lead\/worker 迁移为 fusion 模式/, "the auto-row warning names the missing option override");
  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(doc.schemaVersion, 2);
  assert.equal(doc.hot, true);
  assert.deepEqual(doc.pairs.map((pair) => pair.id), ["fusion", "swarm"], "the legacy auto row folds into fusion, the new mode lands in fixed order");
  assert.notEqual(readPairsRevision(file), before);
  assert.equal(fs.existsSync(pairsLockFile(file)), false);
  assert.equal(fs.readFileSync(controlFile, "utf8"), metadata);
});

test("pairs-cli hot mode folds a legacy row into its mode slot and keeps the new mode", (t) => {
  const { file, env } = fixture(t, [{ id: "other", lead: LEAD, worker: WORKER }]);
  const result = run(env, "set", "swarm", "--lead", LEAD, "--worker", WORKER);
  assert.equal(result.status, 0, result.stderr);
  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(doc.pairs.map((pair) => pair.id), ["fusion", "swarm"]);
  assert.deepEqual(doc.pairs[0].lead, LEAD, "the folded fusion row keeps its models");
  assert.equal(fs.existsSync(pairsLockFile(file)), false);
});

test("pairs-cli concurrent hot writers serialize through the shared lock", async (t) => {
  const { file, env } = fixture(t);
  const [one, two] = await Promise.all([
    runAsync(env, "set", "swarm", "--lead", LEAD, "--worker", WORKER),
    runAsync(env, "set", "advisor", "--lead", LEAD, "--worker", WORKER),
  ]);
  assert.equal(one.status, 0, one.stderr);
  assert.equal(two.status, 0, two.stderr);
  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(doc.pairs.map((pair) => pair.id), ["fusion", "swarm", "advisor"]);
  assert.equal(fs.existsSync(pairsLockFile(file)), false);
});

test("pairs-cli locks before its first read, so service migration cannot be overwritten", async (t) => {
  const { dir, file, env } = fixture(t);
  writePairsDocumentAtomic(file, { pairs: [{ id: "auto", lead: LEAD, worker: WORKER }] });
  const signal = path.join(dir, "pre-read.signal");
  const release = path.join(dir, "pre-read.release");
  const hook = path.join(dir, "pause-unlocked-read.mjs");
  fs.writeFileSync(hook, `
import fs from "node:fs";
import path from "node:path";
const target = path.resolve(process.env.FUSION_PAIRS_FILE);
const lock = target + ".lock";
const original = fs.readFileSync;
let paused = false;
fs.readFileSync = function(file, ...args) {
  const value = original.call(this, file, ...args);
  if (!paused && typeof file === "string" && path.resolve(file) === target && !fs.existsSync(lock)) {
    paused = true;
    fs.writeFileSync(process.env.FUSION_CLI_TEST_SIGNAL, "paused");
    const wait = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(process.env.FUSION_CLI_TEST_RELEASE)) {
      if (Date.now() > deadline) throw new Error("test release timeout");
      Atomics.wait(wait, 0, 0, 5);
    }
  }
  return value;
};
`);
  const task = spawnAsync(
    { ...env, FUSION_CLI_TEST_SIGNAL: signal, FUSION_CLI_TEST_RELEASE: release },
    ["--import", pathToFileURL(hook).href],
    ["set", "swarm", "--lead", LEAD, "--worker", WORKER],
  );
  try {
    const deadline = Date.now() + 5_000;
    while (!fs.existsSync(signal) && !fs.existsSync(pairsLockFile(file)) && !task.isDone()) {
      if (Date.now() > deadline) throw new Error("CLI did not reach its first read");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    // Simulate the service's cooperating migration at the old pre-read/write
    // boundary. With the fix this waits for the CLI lock; without it, the CLI
    // is paused unlocked and overwrites this hot document afterward.
    withPairsLock(file, () => {
      const doc = JSON.parse(fs.readFileSync(file, "utf8"));
      writePairsDocumentAtomic(file, { ...doc, schemaVersion: 2, hot: true });
    });
  } finally {
    fs.writeFileSync(release, "go");
  }
  const result = await task.promise;
  assert.equal(result.status, 0, result.stderr);
  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(doc.hot, true);
  assert.equal(doc.schemaVersion, 2);
  assert.equal(fs.existsSync(signal), false, "the CLI's first pairs read happened under the shared lock");
  assert.deepEqual(doc.pairs.map((pair) => pair.id), ["fusion", "swarm"]);
  assert.equal(fs.existsSync(pairsLockFile(file)), false);
});
