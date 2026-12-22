// SQLite opening and transaction helpers for the Weave gateway.
//
// Uses node:sqlite (Node >= 22.5) so the plugin has zero third-party deps.
// The gateway's own tables and reducer live in gateway/store.mjs; this module
// only opens the file with the right pragmas and wraps BEGIN/COMMIT/ROLLBACK
// (with nested savepoints).

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { fusionError } from "./paths.mjs";

/** Open (and create) the database; WAL + a 5 s busy timeout. */
export function openDb(file) {
  if (typeof file !== "string" || file.trim() === "") {
    throw fusionError("db_path_required", "openDb requires a database file path");
  }
  const dbFile = file.trim();
  if (dbFile !== ":memory:") fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  const db = new DatabaseSync(dbFile);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA synchronous = NORMAL");
  return db;
}

const txDepth = new WeakMap();

/**
 * Run `fn` inside a transaction. Nested calls use savepoints so an inner write
 * cannot break the outer atomic unit. `fn` must be synchronous (node:sqlite is
 * synchronous by design).
 */
export function withTransaction(db, fn) {
  const depth = txDepth.get(db) ?? 0;
  const savepoint = `fusion_sp_${depth}`;
  if (depth === 0) db.exec("BEGIN IMMEDIATE");
  else db.exec(`SAVEPOINT ${savepoint}`);
  txDepth.set(db, depth + 1);
  try {
    const result = fn();
    if (depth === 0) db.exec("COMMIT");
    else db.exec(`RELEASE ${savepoint}`);
    return result;
  } catch (err) {
    try {
      if (depth === 0) db.exec("ROLLBACK");
      else db.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
    } catch {
      // The transaction may already be gone; keep the original error.
    }
    throw err;
  } finally {
    txDepth.set(db, depth);
  }
}