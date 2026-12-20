// Lazy-migration backup specifics (backupPairsFileIfNeeded +
// isThreeModeDocument + pairsBackupFile): the first strict write of a legacy
// pairs.json preserves its exact bytes under a content-addressed
// .legacy-<hash12>.bak name, reads never write, and a conflicting existing
// backup aborts with pairs_backup_conflict instead of overwriting.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  backupPairsFileIfNeeded,
  isThreeModeDocument,
  pairsBackupFile,
  writePairsDocumentAtomic,
} from "../pairs.mjs";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-backup-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const THREE_MODE_DOC = {
  schemaVersion: 2,
  hot: true,
  pairs: [
    { id: "fusion", lead: "x/a", worker: "x/w" },
    { id: "swarm", workflow: "swarm", lead: "x/b", worker: "x/w" },
  ],
};

const LEGACY_DOC = {
  schemaVersion: 2,
  hot: true,
  pairs: [
    { id: "auto", lead: "x/a", worker: "x/w" },
    { id: "voyager", workflow: "swarm", lead: "x/b", worker: "x/w" },
  ],
};

test("isThreeModeDocument: strict three-mode docs pass, everything else is migration material", () => {
  const threeMode = Buffer.from(JSON.stringify(THREE_MODE_DOC));
  assert.equal(isThreeModeDocument(threeMode), true);
  // enabled:false on a mode is part of the strict shape.
  assert.equal(
    isThreeModeDocument(JSON.stringify({ schemaVersion: 2, hot: true, pairs: [{ id: "swarm", workflow: "swarm", lead: "x/b", worker: "x/w", enabled: false }] })),
    true,
  );
  assert.equal(isThreeModeDocument(JSON.stringify(LEGACY_DOC)), false, "a legacy id is not a mode id");
  assert.equal(isThreeModeDocument(JSON.stringify({ schemaVersion: 2, hot: true, pairs: [{ id: "fusion", lead: "x/a" }, { id: "fusion", lead: "x/b" }] })), false, "duplicate modes fail strict");
  assert.equal(isThreeModeDocument(JSON.stringify({ pairs: [{ id: "fusion", lead: "x/a" }] })), false, "no hot flag");
  assert.equal(isThreeModeDocument("{ broken"), false, "garbage");
  assert.equal(isThreeModeDocument(""), false, "empty");
});

test("pairsBackupFile: the name is content-addressed in the same directory", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "pairs.json");
  const bytes = Buffer.from(JSON.stringify(LEGACY_DOC));
  const expected = `${file}.legacy-${crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 12)}.bak`;
  assert.equal(pairsBackupFile(file, bytes), expected);
  assert.notEqual(pairsBackupFile(file, Buffer.from("other bytes")), expected, "different bytes never collide under one name");
});

test("backupPairsFileIfNeeded: missing, empty and already-three-mode files need no backup", (t) => {
  const dir = tempDir(t);
  const logs = [];
  const log = (line) => logs.push(line);

  const missing = path.join(dir, "missing.json");
  assert.equal(backupPairsFileIfNeeded(missing, { log }), null);
  assert.equal(fs.readdirSync(dir).length, 0, "no backup for a missing file");

  const empty = path.join(dir, "empty.json");
  fs.writeFileSync(empty, "");
  assert.equal(backupPairsFileIfNeeded(empty, { log }), null);
  assert.deepEqual(fs.readdirSync(dir), ["empty.json"], "no backup for an empty file");

  const threeMode = path.join(dir, "pairs.json");
  writePairsDocumentAtomic(threeMode, THREE_MODE_DOC);
  assert.equal(backupPairsFileIfNeeded(threeMode, { log }), null);
  assert.equal(fs.readdirSync(dir).filter((name) => name.endsWith(".bak")).length, 0, "no backup for a three-mode document");
  assert.deepEqual(logs, [], "nothing to migrate logs nothing");
});

test("backupPairsFileIfNeeded: a legacy file is preserved byte-exact, once, and the source is untouched", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "pairs.json");
  const logs = [];
  const log = (line) => logs.push(line);
  writePairsDocumentAtomic(file, LEGACY_DOC);
  const bytes = fs.readFileSync(file);
  const before = fs.statSync(file).mtimeMs;

  const backup = backupPairsFileIfNeeded(file, { log });
  assert.equal(backup, pairsBackupFile(file, bytes), "the content-addressed name");
  assert.equal(fs.readFileSync(backup).equals(bytes), true, "the backup holds the exact replaced bytes");
  assert.equal(fs.readFileSync(file).equals(bytes), true, "the source is never rewritten by the backup");
  assert.equal(fs.statSync(file).mtimeMs, before);

  // A second migration of the same bytes finds its own backup already there.
  const again = backupPairsFileIfNeeded(file, { log });
  assert.equal(again, backup);
  assert.deepEqual(
    fs.readdirSync(dir).filter((name) => name.endsWith(".bak")),
    [path.basename(backup)],
    "never a second backup for the same bytes",
  );
  assert.ok(logs.some((line) => /旧配置已备份/.test(line)));
  for (const line of logs) {
    assert.equal(line.includes(dir), false, "the log line carries no local path");
    assert.equal(line.includes(backup), false, "not even the backup path");
  }
});

test("backupPairsFileIfNeeded: an existing backup with different bytes aborts with pairs_backup_conflict", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "pairs.json");
  writePairsDocumentAtomic(file, LEGACY_DOC);
  const bytes = fs.readFileSync(file);
  const backup = pairsBackupFile(file, bytes);
  fs.writeFileSync(backup, "somebody else's preserved file");

  assert.throws(
    () => backupPairsFileIfNeeded(file, { log() {} }),
    (err) => err?.code === "pairs_backup_conflict",
  );
  assert.equal(fs.readFileSync(backup, "utf8"), "somebody else's preserved file", "the foreign backup is never overwritten");
  assert.equal(fs.readFileSync(file).equals(bytes), true, "and the source stays put");

  // Identical bytes are fine: that migration already happened.
  fs.writeFileSync(backup, bytes);
  assert.equal(backupPairsFileIfNeeded(file, { log() {} }), backup);
});
