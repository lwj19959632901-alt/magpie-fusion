// Stat-gated IO caches: readPairsRevision() and readModelsSnapshotFile() must
// only re-read/re-hash/re-parse when the file's stat tuple changes. A counting
// fs wrapper is injected through the existing optional fsImpl seam.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { EMPTY_PAIRS_REVISION, PAIRS_REVISION_REVALIDATE_MS, pairsRevision, readPairsRevision } from "../pairs.mjs";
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

// ---- pairs revision --------------------------------------------------------

test("readPairsRevision: unchanged file is not re-read or re-hashed; stat changes refresh", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "pairs.json");
  const original = '{"pairs":[]}\n';
  const sameSize = '{"other":[]}\n';
  assert.equal(Buffer.byteLength(sameSize), Buffer.byteLength(original));
  fs.writeFileSync(file, original, "utf8");
  const { fsImpl, counts } = countingFs();

  const first = readPairsRevision(file, { fsImpl });
  assert.equal(first, pairsRevision(fs.readFileSync(file)));
  assert.equal(first, crypto.createHash("sha256").update(original).digest("hex"));
  assert.deepEqual(counts, { reads: 1, stats: 1 });

  assert.equal(readPairsRevision(file, { fsImpl }), first);
  assert.equal(readPairsRevision(file, { fsImpl }), first);
  assert.equal(counts.reads, 1, "unchanged file bytes were read once and then cached");
  assert.equal(counts.stats, 3, "each call still stats the path");

  // A same-size in-place rewrite within the same tick must be noticed.
  fs.writeFileSync(file, sameSize, "utf8");
  const rewritten = readPairsRevision(file, { fsImpl });
  assert.notEqual(rewritten, first, "same-size in-place rewrite changed the revision");
  assert.equal(rewritten, pairsRevision(fs.readFileSync(file)));
  assert.equal(counts.reads, 2);

  assert.equal(readPairsRevision(file, { fsImpl }), rewritten);
  assert.equal(counts.reads, 2, "cached again after the rewrite");

  // An atomic temp->rename replacement with the same size must be noticed.
  const tmp = path.join(dir, ".pairs.tmp");
  fs.writeFileSync(tmp, '{"third":[]}\n', "utf8");
  fs.renameSync(tmp, file);
  const replaced = readPairsRevision(file, { fsImpl });
  assert.notEqual(replaced, rewritten);
  assert.equal(replaced, pairsRevision(fs.readFileSync(file)));
  assert.equal(counts.reads, 3);
});

test("readPairsRevision: missing file keeps the empty sentinel and creation is picked up", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "pairs.json");
  const { fsImpl, counts } = countingFs();

  assert.equal(readPairsRevision(file, { fsImpl }), EMPTY_PAIRS_REVISION);
  assert.equal(counts.reads, 0, "stat ENOENT needs no read");
  assert.equal(readPairsRevision(file, { fsImpl }), EMPTY_PAIRS_REVISION);

  fs.writeFileSync(file, '{"pairs":[]}', "utf8");
  const created = readPairsRevision(file, { fsImpl });
  assert.notEqual(created, EMPTY_PAIRS_REVISION);
  assert.equal(created, pairsRevision('{"pairs":[]}'));
  assert.equal(counts.reads, 1, "the first sight of a real file reads it");

  fs.unlinkSync(file);
  assert.equal(readPairsRevision(file, { fsImpl }), EMPTY_PAIRS_REVISION, "deletion returns to the sentinel");
});

test("readPairsRevision: default signature and pairsRevision behavior are unchanged", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "pairs.json");
  fs.writeFileSync(file, "alpha", "utf8");
  assert.equal(readPairsRevision(file), pairsRevision(Buffer.from("alpha")));
  fs.writeFileSync(file, "bravo", "utf8");
  assert.equal(readPairsRevision(file), pairsRevision(Buffer.from("bravo")));
  assert.equal(pairsRevision(), pairsRevision(""));
});

test("readPairsRevision: an unchanged stat tuple is revalidated after the TTL window", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "pairs.json");
  let content = Buffer.from("aaaa");
  let mtimeMs = 10;
  const counts = { reads: 0, stats: 0 };
  const fsImpl = {
    statSync() {
      counts.stats += 1;
      return { mtimeMs, ctimeMs: mtimeMs, birthtimeMs: mtimeMs, size: content.length, ino: 1, dev: 1, isFile: () => true };
    },
    readFileSync() {
      counts.reads += 1;
      return Buffer.from(content);
    },
  };
  let clock = 1_000;
  const now = () => clock;

  const first = readPairsRevision(file, { fsImpl, now });
  assert.equal(first, pairsRevision("aaaa"));
  assert.deepEqual(counts, { reads: 1, stats: 1 });

  // Inside the window the same stat tuple serves the cached revision without a read.
  clock += PAIRS_REVISION_REVALIDATE_MS - 1;
  assert.equal(readPairsRevision(file, { fsImpl, now }), first);
  assert.equal(counts.reads, 1, "no read inside the revalidation window");
  assert.equal(counts.stats, 2, "every call still stats");

  // Same stat tuple, same-size in-place rewrite: discovered when the window expires.
  content = Buffer.from("bbbb");
  assert.equal(content.length, 4, "the rewrite keeps the file size");
  clock += 1;
  const second = readPairsRevision(file, { fsImpl, now });
  assert.notEqual(second, first, "TTL expiry re-reads the file and sees the same-size rewrite");
  assert.equal(second, pairsRevision("bbbb"));
  assert.equal(counts.reads, 2);

  // The revalidation refreshed checkedAt: inside the next window no read happens.
  clock += PAIRS_REVISION_REVALIDATE_MS - 1;
  assert.equal(readPairsRevision(file, { fsImpl, now }), second);
  assert.equal(counts.reads, 2);

  // Unchanged content at expiry is re-read, keeps the revision and refreshes checkedAt.
  clock += 1;
  assert.equal(readPairsRevision(file, { fsImpl, now }), second);
  assert.equal(counts.reads, 3, "an expired window re-reads even when the content is unchanged");
  clock += PAIRS_REVISION_REVALIDATE_MS - 1;
  assert.equal(readPairsRevision(file, { fsImpl, now }), second);
  assert.equal(counts.reads, 3, "the unchanged revalidation refreshed checkedAt");

  // A stat tuple change is picked up immediately, ignoring the TTL.
  content = Buffer.from("cccc");
  mtimeMs = 11;
  const third = readPairsRevision(file, { fsImpl, now });
  assert.notEqual(third, second);
  assert.equal(third, pairsRevision("cccc"));
  assert.equal(counts.reads, 4, "a stat change reads immediately regardless of TTL");

  // revalidateMs is configurable: 0 disables TTL caching entirely.
  const readsBefore = counts.reads;
  content = Buffer.from("dddd");
  assert.equal(readPairsRevision(file, { fsImpl, now, revalidateMs: 0 }), pairsRevision("dddd"));
  assert.equal(counts.reads, readsBefore + 1);
});

// ---- models snapshot -------------------------------------------------------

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
