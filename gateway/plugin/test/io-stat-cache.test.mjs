// Stat-gated IO cache: readModelsSnapshotFile() must only re-read/re-parse the
// catalog snapshot when the file's stat tuple changes (0.23.0: the pairs.json
// revision cache is gone with the file lane — the options signature in
// index.mjs is an in-memory compare). A counting fs wrapper is injected
// through the existing optional fsImpl seam.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readModelsSnapshotFile } from "../models.mjs";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-io-stat-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function countingFs() {
  const counts = { reads: 0, stats: 0 };
  const fsImpl = {
    statSync(...args) {
      counts.stats += 1;
      return fs.statSync(...args);
    },
    readFileSync(...args) {
      counts.reads += 1;
      return fs.readFileSync(...args);
    },
  };
  return { fsImpl, counts };
}

const SNAPSHOT_A = 'window.MAGPIE_FUSION_MODELS = [{"id":"p/a","provider":"p","model":"a","name":"a","context":100000,"output":8192,"input":["text"]}];\n';
const SNAPSHOT_B = 'window.MAGPIE_FUSION_MODELS = [{"id":"p/b","provider":"p","model":"b","name":"b","context":100000,"output":8192,"input":["text"]}];\n';

test("readModelsSnapshotFile: unchanged snapshot is not re-read; changed file is picked up", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "models.js");
  fs.writeFileSync(file, SNAPSHOT_A, "utf8");
  const { fsImpl, counts } = countingFs();

  const first = readModelsSnapshotFile(file, { fsImpl });
  assert.equal(first.length, 1);
  assert.equal(first[0].id, "p/a");
  assert.equal(counts.reads, 1);

  assert.deepEqual(readModelsSnapshotFile(file, { fsImpl }), first);
  assert.equal(counts.reads, 1, "unchanged snapshot was read once");
  assert.equal(counts.stats, 2, "each call stats the path");

  // Same-size in-place rewrite (a -> b) immediately after the cached read.
  fs.writeFileSync(file, SNAPSHOT_B, "utf8");
  const second = readModelsSnapshotFile(file, { fsImpl });
  assert.equal(second[0].id, "p/b");
  assert.equal(fs.statSync(file).size, Buffer.byteLength(SNAPSHOT_A), "same byte size as before");
  assert.equal(counts.reads, 2);

  assert.equal(readModelsSnapshotFile(file, { fsImpl })[0].id, "p/b");
  assert.equal(counts.reads, 2);

  // Atomic replacement with same-size content.
  const tmp = path.join(dir, ".models.tmp");
  fs.writeFileSync(tmp, SNAPSHOT_A, "utf8");
  fs.renameSync(tmp, file);
  assert.equal(readModelsSnapshotFile(file, { fsImpl })[0].id, "p/a");
  assert.equal(counts.reads, 3);
});

test("readModelsSnapshotFile: missing -> null without reading; creation and garbage changes are picked up", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "models.js");
  const { fsImpl, counts } = countingFs();

  assert.equal(readModelsSnapshotFile(file, { fsImpl }), null);
  assert.equal(counts.reads, 0);
  assert.equal(readModelsSnapshotFile(file, { fsImpl }), null);

  fs.writeFileSync(file, SNAPSHOT_A, "utf8");
  assert.equal(readModelsSnapshotFile(file, { fsImpl })[0].id, "p/a");
  assert.equal(counts.reads, 1);

  fs.writeFileSync(file, "window.MAGPIE_FUSION_MODELS = not json;", "utf8");
  assert.equal(readModelsSnapshotFile(file, { fsImpl }), null);
  assert.equal(counts.reads, 2);
  assert.equal(readModelsSnapshotFile(file, { fsImpl }), null);
  assert.equal(counts.reads, 2, "unchanged garbage is cached too");

  fs.unlinkSync(file);
  assert.equal(readModelsSnapshotFile(file, { fsImpl }), null);
  assert.equal(readModelsSnapshotFile(file, { fsImpl: { readFileSync: fs.readFileSync } }), null, "a statless fsImpl still works");
});
