// SQLite state layer: schema, migrations, tasks, events, transitions.
// Uses node:sqlite (Node >= 22.5) so the plugin has zero third-party deps.

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import { assertSafeSegment, fusionError } from "./paths.mjs";

export const SCHEMA_VERSION = 8;

/** Every state the task machine can be in (03-PLAN.md §7 + §12 F6/F7). */
export const STATES = Object.freeze([
  "IDLE",
  "PAIRED",
  "BRIEFED",
  "DELEGATED",
  "DISPATCHED",
  "REVIEWING",
  "ACCEPTED",
  "ACCEPTED_PARTIAL",
  "TIMEOUT",
  "NEEDS_DECISION",
  "REWORK",
  "PAUSED",
  "CANCELLED",
]);

export const TERMINAL_STATES = Object.freeze(["ACCEPTED", "ACCEPTED_PARTIAL", "CANCELLED"]);

/**
 * Work-order statuses that close an order: it is never reused, never the "latest
 * open order", and never judged again. `superseded` is a brief revision (v0.8.0);
 * `accepted_unverified` is a strict:false acceptance.
 */
export const CLOSED_ORDER_STATUSES = Object.freeze([
  "accepted",
  "accepted_partial",
  "accepted_unverified",
  "cancelled",
  "needs_decision",
  "superseded",
]);

export function isClosedOrderStatus(status) {
  return CLOSED_ORDER_STATUSES.includes(String(status ?? "").toLowerCase());
}

/**
 * P2-3: `state NOT IN (...)` built from TERMINAL_STATES, so adding or renaming a
 * terminal state cannot leave a query behind that still treats the old list as
 * the truth. Returns the SQL fragment plus the values to bind.
 */
function notTerminal() {
  return {
    sql: `state NOT IN (${TERMINAL_STATES.map(() => "?").join(", ")})`,
    params: [...TERMINAL_STATES],
  };
}

/**
 * Whitelisted edges. Deviations from the §7 diagram, all mandated by §12:
 *  - DELEGATED -> PAUSED / REVIEWING -> PAUSED        (F6: PAUSED needs inbound edges)
 *  - TIMEOUT -> DELEGATED | REVIEWING                 (F6: TIMEOUT needs outbound edges)
 *  - DELEGATED -> BRIEFED                             (F8: rejected confirmation window)
 *  - DELEGATED -> REVIEWING                           (receipts can arrive before a run is observed)
 *  - DELEGATED -> REWORK                              (v0.8.0: a brief revision while the round is
 *    still merely delegated opens a new order round through REWORK -> DELEGATED, which is also the
 *    edge that clears the stale run_id)
 *  - DELEGATED -> NEEDS_DECISION                      (§7 diagram / F7: Stop escalation
 *    and an unobservable run must be reachable from DELEGATED without a REVIEWING detour)
 *  - DISPATCHED -> NEEDS_DECISION                     (same F7 escalation: once read_state
 *    promotes a task to DISPATCHED the Stop hook still has to be able to escalate it)
 *  - DISPATCHED -> REWORK                             (rework can revise a brief while the
 *    round is in flight; listed first so the shortest path to DELEGATED is
 *    DISPATCHED -> REWORK -> DELEGATED and a rework never records a phantom TIMEOUT)
 *  - PAUSED -> CANCELLED                              (§7; supplied by the universal
 *    cancel edge below, so it is not repeated here)
 * "any -> CANCELLED" is added for every non-cancelled state (user /fusion off --cancel).
 */
const BASE_TRANSITIONS = Object.freeze({
  IDLE: ["PAIRED"],
  PAIRED: ["BRIEFED"],
  BRIEFED: ["DELEGATED"],
  DELEGATED: ["DISPATCHED", "REVIEWING", "BRIEFED", "TIMEOUT", "PAUSED", "NEEDS_DECISION", "REWORK"],
  DISPATCHED: ["REWORK", "NEEDS_DECISION", "REVIEWING", "TIMEOUT", "PAUSED"],
  REVIEWING: ["ACCEPTED", "ACCEPTED_PARTIAL", "REWORK", "NEEDS_DECISION", "TIMEOUT", "PAUSED"],
  REWORK: ["DELEGATED"],
  PAUSED: ["PAIRED"],
  TIMEOUT: ["DELEGATED", "REVIEWING"],
  NEEDS_DECISION: ["REWORK", "ACCEPTED_PARTIAL"],
  ACCEPTED: [],
  ACCEPTED_PARTIAL: [],
  CANCELLED: [],
});

/** Allowed targets for a state, including the universal cancel edge. */
export function allowedTransitions(from) {
  if (!STATES.includes(from)) {
    throw fusionError("unknown_state", `unknown state ${JSON.stringify(from)}`, { from });
  }
  const base = BASE_TRANSITIONS[from] ?? [];
  return from === "CANCELLED" ? [...base] : [...base, "CANCELLED"];
}

export function canTransition(from, to) {
  try {
    return allowedTransitions(from).includes(to);
  } catch {
    return false;
  }
}

export function nowIso() {
  return new Date().toISOString();
}

/** Open (and create) the database; WAL + a 5 s busy timeout per §4. */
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
 * Run `fn` inside a transaction. Nested calls use savepoints so that helpers like
 * transition() can call appendEvent() without breaking the outer atomic unit.
 * `fn` must be synchronous (node:sqlite is synchronous by design).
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

function migration1(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS prompts (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      cwd        TEXT,
      prompt     TEXT NOT NULL,
      offset     INTEGER NOT NULL DEFAULT 0,
      digest     TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_prompts_session ON prompts(session_id, id);

    CREATE TABLE IF NOT EXISTS tasks (
      task_id    TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      state      TEXT NOT NULL,
      pair_json  TEXT,
      objective  TEXT,
      run_id     TEXT,
      created_run_call_id TEXT,
      created_run_id      TEXT,
      wait_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_session ON tasks(session_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS briefs (
      task_id            TEXT PRIMARY KEY,
      prompt_digest      TEXT,
      requirements_json  TEXT,
      acceptance_json    TEXT,
      acceptance_commands_json TEXT,
      allowed_paths_json TEXT,
      forbidden_json     TEXT,
      cwd                TEXT,
      digest             TEXT,
      created_at         TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS work_orders (
      order_id     TEXT PRIMARY KEY,
      task_id      TEXT NOT NULL,
      revision     INTEGER NOT NULL DEFAULT 1,
      status       TEXT NOT NULL,
      gaps_json    TEXT,
      brief_digest TEXT,
      created_at   TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_orders_task ON work_orders(task_id, status);

    CREATE TABLE IF NOT EXISTS receipts (
      receipt_id   TEXT PRIMARY KEY,
      task_id      TEXT,
      order_id     TEXT,
      session_id   TEXT,
      tool_call_id TEXT,
      tool_name    TEXT,
      input_digest TEXT,
      cwd          TEXT,
      exit_code    INTEGER,
      status       TEXT,
      source       TEXT,
      duplicate    INTEGER NOT NULL DEFAULT 0,
      created_at   TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_receipts_order ON receipts(order_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_receipts_call ON receipts(tool_call_id);

    CREATE TABLE IF NOT EXISTS reviews (
      review_id  INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id   TEXT NOT NULL,
      idx        INTEGER NOT NULL,
      met        INTEGER NOT NULL DEFAULT 0,
      evidence   TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_reviews_order ON reviews(order_id, idx);

    CREATE TABLE IF NOT EXISTS events (
      event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id      TEXT,
      seq          INTEGER NOT NULL,
      type         TEXT NOT NULL,
      payload_json TEXT,
      created_at   TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_events_task_seq ON events(task_id, seq);

    CREATE TABLE IF NOT EXISTS budget (
      session_id  TEXT PRIMARY KEY,
      cap_tokens  INTEGER,
      used_tokens INTEGER NOT NULL DEFAULT 0,
      updated_at  TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS leases (
      shard      TEXT PRIMARY KEY,
      device     TEXT,
      expires_at TEXT,
      status     TEXT
    );
  `);
}

/**
 * v2 (P1-3/P1-7): the frozen brief remembers the workspace it was resolved
 * against, and the work order remembers which brief digest it was dispatched
 * with. Guarded so a fresh v1-schema database (created with both columns above)
 * migrates cleanly.
 */
function migration2(db) {
  const columns = (table) => new Set(
    db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name),
  );
  const tableExists = (table) =>
    Boolean(db.prepare("SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
  if (tableExists("briefs") && !columns("briefs").has("cwd")) {
    db.exec("ALTER TABLE briefs ADD COLUMN cwd TEXT");
  }
  if (tableExists("work_orders") && !columns("work_orders").has("brief_digest")) {
    db.exec("ALTER TABLE work_orders ADD COLUMN brief_digest TEXT");
  }
}

/**
 * v3 (P0-B): remember which CreateWorkflow call created this task's run, so run
 * attribution never guesses from the parent session's newest run.
 */
function migration3(db) {
  const exists = db
    .prepare("SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = 'tasks'")
    .get();
  if (!exists) return;
  const columns = new Set(
    db.prepare("PRAGMA table_info(tasks)").all().map((row) => row.name),
  );
  if (!columns.has("created_run_call_id")) db.exec("ALTER TABLE tasks ADD COLUMN created_run_call_id TEXT");
  if (!columns.has("created_run_id")) db.exec("ALTER TABLE tasks ADD COLUMN created_run_id TEXT");
}

/**
 * v4 (P0-A): receipts remember the session that produced them, so the gate can
 * hit `tool_usage(session_id, tool_call_id)`'s unique index instead of scanning.
 */
function migration4(db) {
  const exists = db
    .prepare("SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = 'receipts'")
    .get();
  if (!exists) return;
  const columns = new Set(
    db.prepare("PRAGMA table_info(receipts)").all().map((row) => row.name),
  );
  if (!columns.has("session_id")) db.exec("ALTER TABLE receipts ADD COLUMN session_id TEXT");
}

/**
 * v5 (v0.4): the frozen brief also carries MACHINE-CHECKABLE acceptance commands
 * ({cmd, args} with a whitelisted executable), separate from the human-readable
 * `acceptance` text the reviewer reads. Rows written before v0.4 have no column:
 * NULL reads back as [] and the gate falls back to the legacy rule.
 */
function migration5(db) {
  const exists = db
    .prepare("SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = 'briefs'")
    .get();
  if (!exists) return;
  const columns = new Set(db.prepare("PRAGMA table_info(briefs)").all().map((row) => row.name));
  if (!columns.has("acceptance_commands_json")) {
    db.exec("ALTER TABLE briefs ADD COLUMN acceptance_commands_json TEXT");
  }
}

/**
 * v6 (v0.8.0): sidekick continuity + pair tuning are stored on the brief archive
 * row. `handoff` is the lead-supplied compressed context (truncated to whole
 * segments by brief.mjs), `pair_profile` is the resolved instruction style. Both
 * are kept OUT of computeBriefDigest: a handoff rewrite or a profile flip is not
 * a brief change. Guarded ALTERs keep every existing fusion.db readable.
 */
function migration6(db) {
  const exists = db
    .prepare("SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = 'briefs'")
    .get();
  if (!exists) return;
  const columns = new Set(db.prepare("PRAGMA table_info(briefs)").all().map((row) => row.name));
  if (!columns.has("handoff")) db.exec("ALTER TABLE briefs ADD COLUMN handoff TEXT");
  if (!columns.has("handoff_bytes")) db.exec("ALTER TABLE briefs ADD COLUMN handoff_bytes INTEGER");
  if (!columns.has("handoff_omitted")) db.exec("ALTER TABLE briefs ADD COLUMN handoff_omitted INTEGER");
  if (!columns.has("pair_profile")) db.exec("ALTER TABLE briefs ADD COLUMN pair_profile TEXT");
}

/**
 * v7 (v0.8.0 fix): `relaxed_verbatim` records that a brief was admitted by the
 * relaxed (post-BRIEFED) prompt-substring rule. Without it an identical
 * re-delegation of a relaxed brief re-ran the strict check and threw
 * brief_not_in_prompt. Guarded ALTER keeps older fusion.db files readable;
 * the default 0 means "this row was frozen strictly".
 */
function migration7(db) {
  const exists = db
    .prepare("SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = 'briefs'")
    .get();
  if (!exists) return;
  const columns = new Set(db.prepare("PRAGMA table_info(briefs)").all().map((row) => row.name));
  if (!columns.has("relaxed_verbatim")) {
    db.exec("ALTER TABLE briefs ADD COLUMN relaxed_verbatim INTEGER NOT NULL DEFAULT 0");
  }
}

/**
 * v8 (P0-5/P0-7/P0-8): the brief gains `definition_paths` (paths whose sha256 is
 * frozen at freeze time and re-checked at accept — `definition_tamper`) with
 * `definition_digests` (the frozen digests themselves), `forbidden_actions`
 * (entries the gate judges sidekick receipts against), and a `receipt_bodies`
 * side table. The side table is written forward by the PostToolUse hooks
 * (64 KiB cap per column, `truncated` marks the cut) so `fusion_read_evidence`
 * can quote the original tool_response/tool_input without hitting the host
 * database; receipts recorded before v8 have no body row and read back as
 * `unavailable_body` (never faked). Guarded ALTERs keep older fusion.db files
 * readable and leave every default at "previous behavior".
 */
function migration8(db) {
  const tableExists = (table) =>
    Boolean(db.prepare("SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
  if (tableExists("briefs")) {
    const columns = new Set(db.prepare("PRAGMA table_info(briefs)").all().map((row) => row.name));
    if (!columns.has("definition_paths_json")) db.exec("ALTER TABLE briefs ADD COLUMN definition_paths_json TEXT");
    if (!columns.has("definition_digests_json")) db.exec("ALTER TABLE briefs ADD COLUMN definition_digests_json TEXT");
    if (!columns.has("forbidden_actions_json")) db.exec("ALTER TABLE briefs ADD COLUMN forbidden_actions_json TEXT");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS receipt_bodies (
      receipt_id    TEXT PRIMARY KEY,
      tool_response TEXT,
      tool_input    TEXT,
      truncated     INTEGER NOT NULL DEFAULT 0
    );
  `);
}

const MIGRATIONS = Object.freeze([
  { version: 1, up: migration1 },
  { version: 2, up: migration2 },
  { version: 3, up: migration3 },
  { version: 4, up: migration4 },
  { version: 5, up: migration5 },
  { version: 6, up: migration6 },
  { version: 7, up: migration7 },
  { version: 8, up: migration8 },
]);

/** Apply pending migrations. Idempotent: safe to call on every process start. */
export function migrate(db) {
  return withTransaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS schema_meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    const row = db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get();
    let current = row ? Number(row.value) : 0;
    if (!Number.isFinite(current)) current = 0;
    for (const migration of MIGRATIONS) {
      if (migration.version > current) {
        migration.up(db);
        current = migration.version;
      }
    }
    db.prepare(
      `INSERT INTO schema_meta (key, value) VALUES ('schema_version', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(String(current));
    return current;
  });
}

export function schemaVersion(db) {
  const row = db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get();
  return row ? Number(row.value) : 0;
}

function parseJson(text, fallback = null) {
  if (text === null || text === undefined || text === "") return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function mapTask(row) {
  if (!row) return null;
  return {
    task_id: row.task_id,
    session_id: row.session_id,
    state: row.state,
    pair: parseJson(row.pair_json, null),
    objective: row.objective,
    run_id: row.run_id,
    created_run_call_id: row.created_run_call_id ?? null,
    created_run_id: row.created_run_id ?? null,
    wait_count: row.wait_count,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function mapOrder(row) {
  if (!row) return null;
  return {
    order_id: row.order_id,
    task_id: row.task_id,
    revision: row.revision,
    status: row.status,
    gaps: parseJson(row.gaps_json, []),
    brief_digest: row.brief_digest ?? null,
    created_at: row.created_at,
  };
}

/** Next per-task event sequence number (1-based; global events use taskId=null). */
export function nextSeq(db, taskId = null) {
  const row = db
    .prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM events WHERE task_id IS ?")
    .get(taskId);
  return Number(row?.next ?? 1);
}

/** Append an event and return the stored row. */
export function appendEvent(db, options = {}) {
  const type = options.type;
  if (typeof type !== "string" || type.trim() === "") {
    throw fusionError("invalid_event", "appendEvent requires a non-empty type");
  }
  const taskId = options.taskId ?? options.task_id ?? null;
  const payload = options.payload ?? null;
  const createdAt = options.createdAt ?? nowIso();
  // P1-13: causeId is PAYLOAD-LEVEL ONLY (no new column, no ALTER TABLE). It
  // points at another event_id and is stored under payload.cause_id. A missing
  // causeId is a legal "no cause" (old rows read back with no key).
  const causeId = options.causeId ?? options.cause_id;
  const storedPayload =
    payload === null
      ? causeId !== undefined && causeId !== null
        ? { cause_id: causeId }
        : null
      : causeId !== undefined && causeId !== null
        ? { ...payload, cause_id: causeId }
        : payload;
  return withTransaction(db, () => {
    const seq = nextSeq(db, taskId);
    const result = db
      .prepare(
        `INSERT INTO events (task_id, seq, type, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(taskId, seq, type, storedPayload === null ? null : JSON.stringify(storedPayload), createdAt);
    return {
      event_id: Number(result.lastInsertRowid),
      task_id: taskId,
      seq,
      type,
      payload: storedPayload,
      cause_id: causeId !== undefined && causeId !== null ? causeId : null,
      created_at: createdAt,
    };
  });
}

export function tailEvents(db, taskId, limit = 20) {
  const rows = db
    .prepare(
      `SELECT event_id, task_id, seq, type, payload_json, created_at
         FROM events WHERE task_id IS ? ORDER BY seq DESC LIMIT ?`,
    )
    .all(taskId, limit);
  return rows
    .map((row) => {
      const payload = parseJson(row.payload_json, null);
      return {
        event_id: row.event_id,
        task_id: row.task_id,
        seq: row.seq,
        type: row.type,
        payload,
        // P1-13: missing key = no cause (never 0). Old rows read back null.
        cause_id: payload && payload.cause_id !== undefined ? payload.cause_id : null,
        created_at: row.created_at,
      };
    })
    .reverse();
}

/**
 * P1-13: the most recent event id of one of `types` for a task (by seq), or null.
 * Used to thread payload-level `cause_id` through the dispatch→accept→rework
 * chain when the caller did not carry an explicit event id across MCP calls.
 */
export function lastEventIdOfTypes(db, taskId, types) {
  const list = Array.isArray(types) ? types.filter((t) => typeof t === "string") : [];
  if (!list.length || typeof taskId !== "string" || taskId === "") return null;
  const marks = list.map(() => "?").join(", ");
  try {
    const row = db
      .prepare(
        `SELECT event_id FROM events WHERE task_id = ? AND type IN (${marks}) ORDER BY seq DESC LIMIT 1`,
      )
      .get(taskId, ...list);
    return row ? Number(row.event_id) : null;
  } catch {
    return null;
  }
}

/**
 * P2-18: the most recent event payload of one of `types` for a task, or null.
 * The delegation mode (workflow vs explore) travels in the delegation_prepared
 * payload — the event log is the source of truth, like takeoverState.
 */
export function lastEventPayloadOfTypes(db, taskId, types) {
  const list = Array.isArray(types) ? types.filter((t) => typeof t === "string") : [];
  if (!list.length || typeof taskId !== "string" || taskId === "") return null;
  const marks = list.map(() => "?").join(", ");
  try {
    const row = db
      .prepare(
        `SELECT payload_json FROM events WHERE task_id = ? AND type IN (${marks}) ORDER BY seq DESC LIMIT 1`,
      )
      .get(taskId, ...list);
    return row ? parseJson(row.payload_json, null) : null;
  } catch {
    return null;
  }
}

/**
 * P1-13: recent causal chains for a task. Scans the tail window and emits only
 * events that carry a `cause_id` (payload-level), resolving each cause to its
 * event type/seq when that ancestor is within the same window. Old rows with no
 * cause are skipped — "no cause" is not a chain link.
 */
export function causalChains(db, taskId, limit = 50) {
  const events = tailEvents(db, taskId, limit);
  const byId = new Map(events.map((e) => [e.event_id, e]));
  return events
    .filter((e) => e.cause_id !== null && e.cause_id !== undefined)
    .map((e) => {
      const cause = byId.get(e.cause_id) ?? null;
      return {
        event_id: e.event_id,
        seq: e.seq,
        type: e.type,
        cause_id: e.cause_id,
        cause_type: cause ? cause.type : null,
        cause_seq: cause ? cause.seq : null,
        cause_in_window: Boolean(cause),
      };
    });
}

/**
 * v0.8.0 event-based takeover. The ONLY source of truth is the event log: the
 * last `takeover` / `takeover_end` event of the task by `seq`. Task state is
 * deliberately not consulted — `fusion_takeover` never transitions, and every
 * other PAUSED writer (fusion_off in particular) must not read as a takeover.
 *
 * @returns {{active: boolean, reason: string|null, at: string|null,
 *            order_id: string|null, seq: number|null, type: string|null}}
 */
export function takeoverState(db, taskId) {
  const inactive = { active: false, reason: null, at: null, order_id: null, seq: null, type: null };
  if (typeof taskId !== "string" || taskId === "") return inactive;
  let row;
  try {
    row = db
      .prepare(
        `SELECT seq, type, payload_json, created_at FROM events
          WHERE task_id = ? AND type IN ('takeover', 'takeover_end')
          ORDER BY seq DESC LIMIT 1`,
      )
      .get(taskId);
  } catch {
    return inactive;
  }
  if (!row) return inactive;
  const payload = parseJson(row.payload_json, {}) ?? {};
  const active = row.type === "takeover";
  return {
    active,
    reason: active && typeof payload.reason === "string" && payload.reason.trim() !== "" ? payload.reason.trim() : null,
    at: row.created_at ?? null,
    order_id: typeof payload.order_id === "string" ? payload.order_id : null,
    seq: Number(row.seq),
    type: row.type,
  };
}

/** Number of brief revisions (brief_refrozen events); independent of max_rework. */
export function countBriefRevisions(db, taskId) {
  try {
    const row = db
      .prepare("SELECT COUNT(*) AS n FROM events WHERE task_id = ? AND type = 'brief_refrozen'")
      .get(taskId);
    return Number(row?.n ?? 0);
  } catch {
    return 0;
  }
}

/**
 * Number of REAL rework rounds for a task (v0.8.0 fix).
 *
 * `beginBriefRevision` writes an `order_rework` event too, but marks it
 * `consumes_max_rework:false` because a brief revision is paid for by its own
 * counter (`brief_refrozen`). Those do not count here, so the rework budget is
 * judged on real `fusion_rework` rounds and never on the order's global
 * `revision` number. Legacy rows (no flag) are real reworks and count.
 */
export function countReworkRounds(db, taskId) {
  try {
    const rows = db
      .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'order_rework'")
      .all(taskId);
    let rounds = 0;
    for (const row of rows) {
      const payload = parseJson(row.payload_json, {}) ?? {};
      if (payload && payload.consumes_max_rework === false) continue;
      rounds += 1;
    }
    return rounds;
  } catch {
    return 0;
  }
}

/**
 * ISO timestamp of the newest recorded transition INTO `to` for a task, or null.
 *
 * Used as the dispatch-epoch floor: a task re-enters DELEGATED at the start of
 * every round (REWORK -> DELEGATED, TIMEOUT -> DELEGATED, BRIEFED -> DELEGATED),
 * so anything matched before that instant belongs to an older round. Reading the
 * event log keeps this true for databases written by earlier versions (no
 * schema change, no new column).
 */
export function lastTransitionInto(db, taskId, to) {
  if (typeof to !== "string" || to === "") return null;
  const row = db
    .prepare(
      `SELECT created_at FROM events
        WHERE task_id = ? AND type = 'transition' AND payload_json LIKE ?
        ORDER BY seq DESC LIMIT 1`,
    )
    .get(taskId, `%"to":${JSON.stringify(to)}%`);
  return row ? row.created_at : null;
}

/**
 * How many transitions INTO `to` the task has recorded. The dispatch epoch needs
 * the COUNT, not just the latest instant: `lastTransitionInto(DELEGATED)` is newer
 * than the task's own `created_at` even for the very first dispatch, so "the epoch
 * is after creation" cannot tell round 1 from a rework. Two or more DELEGATED
 * entries can (REWORK/TIMEOUT/BRIEFED -> DELEGATED is the second round).
 */
export function countTransitionsInto(db, taskId, to) {
  if (typeof to !== "string" || to === "") return 0;
  try {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS n FROM events
          WHERE task_id = ? AND type = 'transition' AND payload_json LIKE ?`,
      )
      .get(taskId, `%"to":${JSON.stringify(to)}%`);
    return Number(row?.n ?? 0);
  } catch {
    return 0;
  }
}

/**
 * Number of captured prompts for a session, optionally only those captured up to
 * `atIso` (inclusive). The bounded form answers "how many turns does the frozen
 * brief cover" without re-freezing anything.
 */
export function countPrompts(db, sessionId, atIso = null) {
  if (typeof sessionId !== "string" || sessionId.trim() === "") return 0;
  const row =
    typeof atIso === "string" && atIso.trim() !== ""
      ? db
          .prepare("SELECT COUNT(*) AS n FROM prompts WHERE session_id = ? AND created_at <= ?")
          .get(sessionId, atIso.trim())
      : db.prepare("SELECT COUNT(*) AS n FROM prompts WHERE session_id = ?").get(sessionId);
  return Number(row?.n ?? 0);
}

/** Create a task in IDLE (call transition() to advance it). */
export function createTask(db, options = {}) {
  const sessionId = options.sessionId ?? options.session_id;
  if (typeof sessionId !== "string" || sessionId.trim() === "") {
    throw fusionError("invalid_session", "createTask requires a non-empty session_id");
  }
  const taskId = options.taskId ?? options.task_id ?? `task_${randomUUID()}`;
  assertSafeSegment(taskId, "task_id");
  const state = options.state ?? "IDLE";
  if (!STATES.includes(state)) {
    throw fusionError("unknown_state", `unknown state ${JSON.stringify(state)}`, { state });
  }
  const pair = options.pair ?? null;
  const objective = options.objective ?? null;
  const at = nowIso();
  return withTransaction(db, () => {
    db.prepare(
      `INSERT INTO tasks (task_id, session_id, state, pair_json, objective, run_id, wait_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, 0, ?, ?)`,
    ).run(taskId, sessionId.trim(), state, pair === null ? null : JSON.stringify(pair), objective, at, at);
    appendEvent(db, { taskId, type: "task_created", payload: { session_id: sessionId.trim(), state, pair } });
    return getTask(db, taskId);
  });
}

export function getTask(db, taskId) {
  return mapTask(db.prepare("SELECT * FROM tasks WHERE task_id = ?").get(taskId));
}

/** Active = not in a terminal state. Newest update wins. */
export function getActiveTask(db, sessionId) {
  const terminal = notTerminal();
  const row = db
    .prepare(
      `SELECT * FROM tasks
        WHERE session_id = ? AND ${terminal.sql}
        ORDER BY updated_at DESC, rowid DESC LIMIT 1`,
    )
    .get(sessionId, ...terminal.params);
  return mapTask(row);
}

/** Newest task for a session regardless of state (used for status/read_state). */
export function getLatestTask(db, sessionId) {
  const row = db
    .prepare("SELECT * FROM tasks WHERE session_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1")
    .get(sessionId);
  return mapTask(row);
}

/**
 * Non-terminal tasks across all sessions, newest first. Used by tools to
 * resolve "the active task" when the host injected no session id (and to decide
 * that the answer is ambiguous rather than guessing).
 */
export function listActiveTasks(db, limit = 2) {
  const terminal = notTerminal();
  return db
    .prepare(
      `SELECT * FROM tasks
        WHERE ${terminal.sql}
        ORDER BY updated_at DESC, rowid DESC LIMIT ?`,
    )
    .all(...terminal.params, limit)
    .map(mapTask);
}

export function listTasks(db, sessionId, limit = 20) {
  return db
    .prepare(
      "SELECT * FROM tasks WHERE session_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?",
    )
    .all(sessionId, limit)
    .map(mapTask);
}

const TASK_PATCH_COLUMNS = new Map([
  ["pair", "pair_json"],
  ["pair_json", "pair_json"],
  ["objective", "objective"],
  ["run_id", "run_id"],
  ["runId", "run_id"],
  ["created_run_call_id", "created_run_call_id"],
  ["createdRunCallId", "created_run_call_id"],
  ["created_run_id", "created_run_id"],
  ["createdRunId", "created_run_id"],
  ["wait_count", "wait_count"],
  ["waitCount", "wait_count"],
]);

/** Patch the mutable task columns; pair objects are JSON-encoded. */
export function updateTask(db, taskId, patch = {}) {
  const sets = [];
  const values = [];
  for (const [key, value] of Object.entries(patch)) {
    const column = TASK_PATCH_COLUMNS.get(key);
    if (!column) {
      throw fusionError("invalid_task_patch", `cannot patch task field "${key}"`, { key });
    }
    let stored = value;
    if (column === "pair_json") stored = value === null || value === undefined ? null : JSON.stringify(value);
    if (column === "wait_count") {
      if (!Number.isInteger(value) || value < 0) {
        throw fusionError("invalid_task_patch", "wait_count must be a non-negative integer");
      }
    }
    sets.push(`${column} = ?`);
    values.push(stored ?? null);
  }
  if (!sets.length) return getTask(db, taskId);
  sets.push("updated_at = ?");
  values.push(nowIso(), taskId);
  const result = db.prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE task_id = ?`).run(...values);
  if (Number(result.changes) === 0) {
    throw fusionError("task_not_found", `no task ${JSON.stringify(taskId)}`, { task_id: taskId });
  }
  return getTask(db, taskId);
}

export function incrementWaitCount(db, taskId) {
  const result = db
    .prepare("UPDATE tasks SET wait_count = wait_count + 1, updated_at = ? WHERE task_id = ?")
    .run(nowIso(), taskId);
  if (Number(result.changes) === 0) {
    throw fusionError("task_not_found", `no task ${JSON.stringify(taskId)}`, { task_id: taskId });
  }
  return getTask(db, taskId);
}

/**
 * Transition a task along a whitelisted edge and record the event.
 * Throws code `invalid_transition` (with the allowed targets) or `task_not_found`.
 */
export function transition(db, taskId, to, options = {}) {
  if (!STATES.includes(to)) {
    throw fusionError("unknown_state", `unknown state ${JSON.stringify(to)}`, { to });
  }
  return withTransaction(db, () => {
    const row = db
      .prepare("SELECT state, run_id, created_run_id, created_run_call_id FROM tasks WHERE task_id = ?")
      .get(taskId);
    if (!row) throw fusionError("task_not_found", `no task ${JSON.stringify(taskId)}`, { task_id: taskId });
    const from = row.state;
    const allowed = allowedTransitions(from);
    if (!allowed.includes(to)) {
      throw fusionError("invalid_transition", `cannot transition ${from} -> ${to}`, {
        task_id: taskId,
        from,
        to,
        allowed,
      });
    }
    db.prepare("UPDATE tasks SET state = ?, updated_at = ? WHERE task_id = ?").run(to, nowIso(), taskId);
    // v0.7.1 P0: REWORK -> DELEGATED opens a new dispatch epoch. A finished run
    // from the previous round must not survive it: the next read would re-adopt it
    // as "in flight" and reset wait_count, so the TIMEOUT rule could never fire.
    // P3-a: TIMEOUT -> DELEGATED is the same re-entry into DELEGATED (fusion_delegate
    // retries the frozen brief), so the stale id is cleared there too — otherwise the
    // retried round starts hint-less about a run it can never adopt.
    // Cleared in the SAME transaction as the state change.
    // P3-b: the value removed is recorded on the transition event (auditability);
    // every existing payload field is untouched.
    const runIdCleared = to === "DELEGATED" && (from === "REWORK" || from === "TIMEOUT") && row.run_id ? row.run_id : null;
    if (runIdCleared) updateTask(db, taskId, { run_id: null });
    // v0.8.3: a REWORK round must not be able to replay the CreateWorkflow pointers
    // of the round it replaces. `tasks.run_id` alone is not enough: the gate falls
    // back to `created_run_id` (verified directly against dwf_run) and then to
    // `created_run_call_id` -> `dwf_run.tool_call_id`, so a stale pair restored a
    // round-1 run id after the rework (task_635dd244: seq17 cleared run_id, seq23
    // promoted the OLD run). Both pointers die with the same transition, in the
    // SAME transaction.
    // v0.8.3 fix: TIMEOUT -> DELEGATED clears the pair too. The call-id join is not
    // epoch-bounded (`tool_call_id = ?` alone), so a TIMEOUT retry re-persisted the
    // run that just timed out; the retried round's CreateWorkflow call supplies a
    // new pair. Clearing here (same transaction, same `created_run_cleared` payload)
    // is the chosen fix; bounding the join to the epoch instead would have to trust
    // a clockless host's run times.
    const createdCleared =
      to === "DELEGATED" && (from === "REWORK" || from === "TIMEOUT") && (row.created_run_id || row.created_run_call_id)
        ? { created_run_id: row.created_run_id ?? null, created_run_call_id: row.created_run_call_id ?? null }
        : null;
    if (createdCleared) updateTask(db, taskId, { created_run_id: null, created_run_call_id: null });
    const event = appendEvent(db, {
      taskId,
      type: "transition",
      payload: {
        from,
        to,
        ...(options.payload ?? {}),
        ...(runIdCleared ? { run_id_cleared: runIdCleared } : {}),
        ...(createdCleared ? { created_run_cleared: createdCleared } : {}),
      },
    });
    return { task_id: taskId, from, to, seq: event.seq };
  });
}

export function getBrief(db, taskId) {
  const row = db.prepare("SELECT * FROM briefs WHERE task_id = ?").get(taskId);
  if (!row) return null;
  return {
    task_id: row.task_id,
    prompt_digest: row.prompt_digest,
    requirements: parseJson(row.requirements_json, []),
    acceptance: parseJson(row.acceptance_json, []),
    acceptance_commands: parseJson(row.acceptance_commands_json, []),
    allowed_paths: parseJson(row.allowed_paths_json, []),
    forbidden: parseJson(row.forbidden_json, []),
    cwd: row.cwd ?? null,
    digest: row.digest,
    // v0.8.0 (v6 columns): additive, and both stay out of the digest.
    handoff: row.handoff ?? null,
    handoff_bytes:
      row.handoff_bytes === null || row.handoff_bytes === undefined ? null : Number(row.handoff_bytes),
    handoff_omitted: Number.isFinite(Number(row.handoff_omitted)) ? Number(row.handoff_omitted) : 0,
    pair_profile: row.pair_profile ?? null,
    // v7: a brief admitted by the relaxed verbatim rule stays relaxed when the
    // identical digest is delegated again.
    relaxed_verbatim: Number(row.relaxed_verbatim) === 1,
    // v8 (P0): definition_paths + frozen digests and forbidden_actions. NULL on
    // rows written before v8 reads back as [] / null — previous behavior.
    definition_paths: parseJson(row.definition_paths_json, []),
    definition_digests: parseJson(row.definition_digests_json, null),
    forbidden_actions: parseJson(row.forbidden_actions_json, []),
    created_at: row.created_at,
  };
}

export function listWorkOrders(db, taskId) {
  return db
    .prepare("SELECT * FROM work_orders WHERE task_id = ? ORDER BY revision ASC, created_at ASC")
    .all(taskId)
    .map(mapOrder);
}

export function getWorkOrder(db, orderId) {
  return mapOrder(db.prepare("SELECT * FROM work_orders WHERE order_id = ?").get(orderId));
}

export function listReviews(db, orderId) {
  return db
    .prepare("SELECT review_id, order_id, idx, met, evidence, created_at FROM reviews WHERE order_id = ? ORDER BY idx ASC")
    .all(orderId)
    .map((row) => ({
      review_id: row.review_id,
      order_id: row.order_id,
      index: row.idx,
      met: Boolean(row.met),
      evidence: row.evidence,
      created_at: row.created_at,
    }));
}

export function receiptStats(db, taskId) {
  const rows = db
    .prepare("SELECT status, COUNT(*) AS n FROM receipts WHERE task_id = ? GROUP BY status")
    .all(taskId);
  const stats = { total: 0, ok: 0, failed: 0, other: 0 };
  for (const row of rows) {
    const n = Number(row.n);
    stats.total += n;
    if (row.status === "ok" || row.status === "success") stats.ok += n;
    else if (row.status === "failed" || row.status === "error") stats.failed += n;
    else stats.other += n;
  }
  return stats;
}

/**
 * P0-7: per-column cap for the forwarded receipt body written by PostToolUse.
 * 64 KiB is far above a real tool response yet bounds the host database; on
 * truncation the `truncated` flag is set so readers never mistake a cut body for
 * the original text.
 */
export const RECEIPT_BODY_MAX_BYTES = 64 * 1024;

function cutUtf8(value, maxBytes) {
  const source = value === null || value === undefined ? null : String(value);
  if (source === null) return { text: null, truncated: false };
  if (Buffer.byteLength(source, "utf8") <= maxBytes) return { text: source, truncated: false };
  let out = "";
  let used = 0;
  const budget = Math.max(0, maxBytes - 3);
  for (const char of source) {
    const bytes = Buffer.byteLength(char, "utf8");
    if (used + bytes > budget) break;
    out += char;
    used += bytes;
  }
  return { text: `${out}...`, truncated: true };
}

/**
 * P0-7: write the original tool_response / tool_input of a receipt into the
 * `receipt_bodies` side table, capped at RECEIPT_BODY_MAX_BYTES per column. The
 * hooks call this forward (after the receipt row is inserted); a missing row is
 * handled by getReceiptBody as `unavailable_body`, never faked. Idempotent on
 * receipt_id (upsert) so a duplicate hook cannot create two bodies.
 */
export function writeReceiptBody(db, { receiptId, receipt_id, toolResponse, tool_response, toolInput, tool_input } = {}) {
  const id = typeof receiptId === "string" ? receiptId : receipt_id;
  if (typeof id !== "string" || id.trim() === "") {
    throw fusionError("invalid_receipt_body", "writeReceiptBody requires a receipt_id");
  }
  const response = cutUtf8(toolResponse !== undefined ? toolResponse : tool_response, RECEIPT_BODY_MAX_BYTES);
  const input = cutUtf8(toolInput !== undefined ? toolInput : tool_input, RECEIPT_BODY_MAX_BYTES);
  const truncated = response.truncated || input.truncated ? 1 : 0;
  db.prepare(
    `INSERT INTO receipt_bodies (receipt_id, tool_response, tool_input, truncated)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(receipt_id) DO UPDATE SET
       tool_response = excluded.tool_response,
       tool_input = excluded.tool_input,
       truncated = excluded.truncated`,
  ).run(id, response.text, input.text, truncated);
  return getReceiptBody(db, id);
}

/** Read a forwarded receipt body. Returns null when the row does not exist. */
export function getReceiptBody(db, receiptId) {
  const row = db.prepare("SELECT receipt_id, tool_response, tool_input, truncated FROM receipt_bodies WHERE receipt_id = ?").get(receiptId);
  if (!row) return null;
  return {
    receipt_id: row.receipt_id,
    tool_response: row.tool_response ?? null,
    tool_input: row.tool_input ?? null,
    truncated: Boolean(row.truncated),
  };
}

export function getBudgetRow(db, sessionId) {
  const row = db.prepare("SELECT * FROM budget WHERE session_id = ?").get(sessionId);
  if (!row) return null;
  return {
    session_id: row.session_id,
    cap_tokens: row.cap_tokens,
    used_tokens: row.used_tokens,
    updated_at: row.updated_at,
  };
}

export function upsertBudget(db, sessionId, patch = {}) {
  const existing = getBudgetRow(db, sessionId);
  const cap = patch.cap_tokens ?? patch.capTokens ?? existing?.cap_tokens ?? null;
  const used = patch.used_tokens ?? patch.usedTokens ?? existing?.used_tokens ?? 0;
  db.prepare(
    `INSERT INTO budget (session_id, cap_tokens, used_tokens, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       cap_tokens = excluded.cap_tokens,
       used_tokens = excluded.used_tokens,
       updated_at = excluded.updated_at`,
  ).run(sessionId, cap, used, nowIso());
  return getBudgetRow(db, sessionId);
}

/** Close the database, ignoring double-close errors. */
export function closeDb(db) {
  try {
    db.close();
  } catch {
    // Already closed.
  }
}
