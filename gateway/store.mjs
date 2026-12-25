// gateway/store.mjs — durable task state for the Swarm gateway.
//
// Apache-2.0. Two recorded influences, both from dsh-model-fusion 0.2.11
// (https://github.com/aa2246740/dsh-model-fusion) — see gateway/UPSTREAM.md:
//   * src/task/reducer.ts (679 lines): the event-sourced reduction
//     (task/created -> intent -> work-order/prepared -> child/accepted ->
//     report/submitted -> review/completed -> task/completed, plus the
//     pause/resume/abort subset) and its guards (seq continuity, terminal
//     phases reject later events, work-order identity conflicts).
//   * src/task/state.ts: the TaskState projection fields.
//
// I/O is this repository's own: the node:sqlite base (openDb/withTransaction)
// comes from src/state.mjs, but the tables are gateway-specific. src/state.mjs
// itself is NOT modified (Stage 2 constraint). Deliberately dropped from the
// DSH reducer because Stage 2 has no writer leases, approvals or review
// tickets: lease/acquired, approval/*, checkout/committed, review tickets. The
// remaining shape keeps the DSH phase vocabulary so Stage 3 can add them
// without a migration of meaning.
//
// Schema (2026-11-26): the DDL is purely additive (CREATE ... IF NOT EXISTS),
// and the stored schema_version is never overwritten — a database that already
// carries a different value keeps it and the store logs one warning, so an
// older gateway cannot silently downgrade a newer file's stamp.
//
// Every write goes through append(): load current state, reduce one event,
// persist event + state in one transaction. A reducer rejection (bad seq,
// terminal phase, conflicting work order) aborts the transaction and surfaces
// as a SwarmError with a stable code.

import path from "node:path";
import { randomUUID } from "node:crypto";

import { openDb, withTransaction } from "../src/state.mjs";
import { dataDir, swarmError } from "../src/paths.mjs";

export const GATEWAY_SCHEMA_VERSION = 1;

/** Phase vocabulary (contracts.ts:43-60, subset Stage 2 reaches). */
export const PHASES = Object.freeze([
  "READY",
  "PLANNING",
  "DIRECT",
  "WORKER_RUNNING",
  "REVIEWING",
  "REWORK",
  "WAITING_APPROVAL",
  "WAITING_USER",
  "WAITING_BUDGET",
  "RECOVERING",
  "PAUSED",
  "STOPPING",
  "NEEDS_DECISION",
  "FAILED",
  "COMPLETED",
  "CANCELLED",
]);

export const TERMINAL_PHASES = new Set(["COMPLETED", "CANCELLED", "FAILED"]);

/**
 * How many recent applied event ids `state.appliedEventIds` keeps. The list is
 * a bounded replay window (most recent ids, in application order) so a
 * long-running task's state_json cannot grow without limit. Ids that fall out
 * of the window merely lose the O(1) idempotency shortcut: seq continuity
 * still rejects their replay as an event conflict.
 */
export const APPLIED_EVENT_IDS_LIMIT = 512;

const WAITING_PHASES = new Set([
  "WAITING_APPROVAL",
  "WAITING_USER",
  "WAITING_BUDGET",
  "RECOVERING",
  "PAUSED",
  "STOPPING",
  "NEEDS_DECISION",
]);

/**
 * Stale-open prune eligibility (the pruneOldTasks includeStaleOpen opt-in):
 * neither terminal nor waiting — the phases a crashed or abandoned host leaves
 * behind mid-turn (READY / PLANNING / DIRECT / WORKER_RUNNING / REVIEWING /
 * REWORK). Waiting phases stay out: a task parked on a user, a budget or an
 * approval is deliberate, not stale.
 */
const STALE_OPEN_PHASES = PHASES.filter((phase) => !TERMINAL_PHASES.has(phase) && !WAITING_PHASES.has(phase));

function waiting(state, phase) {
  return { ...state, resumePhase: WAITING_PHASES.has(state.phase) ? state.resumePhase : state.phase, phase };
}

function runningControl(state) {
  return { ...state, phase: state.resumePhase ?? (state.intent === "DIRECT" ? "DIRECT" : "PLANNING"), resumePhase: undefined };
}

function eventConflict(message, details) {
  return swarmError("event_conflict", message, details);
}

/**
 * Idempotency index: `appliedEventIds` ARRAY -> Set of the ids in it.
 *
 * `state.appliedEventIds` stays an ARRAY in the persisted projection — that is
 * the shape existing databases hold, and an older gateway reading a newer
 * state_json must not hit `undefined.includes`. Only the membership CHECK
 * changes: it is an O(1) Set lookup instead of the old per-event
 * `.includes()` scan over the whole array.
 *
 * Keyed by the array, never by the state object, and every Set is built fresh
 * from its own array: the states derived from one event form a chain where
 * each array CONTAINS the previous one, so sharing one mutable Set between
 * them would leak a later event id into an earlier state. Building the Set is
 * O(n) per applied event — the same order as the array copy that the reducer
 * already does on that line — and a state loaded from state_json pays it once.
 */
const appliedIndex = new WeakMap();
const EMPTY_IDS = new Set();

/** The applied-id Set of one array, built once and cached on the array. */
function idsOf(ids) {
  let set = appliedIndex.get(ids);
  if (!set) {
    set = new Set(ids);
    appliedIndex.set(ids, set);
  }
  return set;
}

/** The state's applied ids as a Set — READ ONLY (never mutate the result). */
function appliedIds(state) {
  const ids = state?.appliedEventIds;
  return Array.isArray(ids) ? idsOf(ids) : EMPTY_IDS;
}

function need(state, event) {
  if (!state) throw eventConflict(`${event.type} requires an existing task`, { type: event.type });
  if (state.taskId !== event.taskId) throw eventConflict("taskId mismatch", { type: event.type });
  if (event.seq !== state.seq + 1) throw eventConflict(`expected seq ${state.seq + 1}, got ${event.seq}`, { type: event.type });
  if (event.revision < 1) throw eventConflict("revision must be >= 1", { type: event.type });
  if (TERMINAL_PHASES.has(state.phase)) {
    throw eventConflict(`terminal phase ${state.phase} rejects ${event.type}`, { phase: state.phase });
  }
  const appliedEventIds = [...(Array.isArray(state.appliedEventIds) ? state.appliedEventIds : []), event.id].slice(
    -APPLIED_EVENT_IDS_LIMIT,
  );
  return {
    ...state,
    seq: event.seq,
    revision: Math.max(state.revision, event.revision),
    appliedEventIds,
  };
}

function resetReviewForNewSubject(state) {
  return {
    ...state,
    candidateReport: undefined,
    review: undefined,
    lastReport: undefined,
    verification: "unverified",
    verificationReport: undefined,
    reviewGeneration: (state.reviewGeneration ?? 0) + 1,
  };
}

function initialControl() {
  return { mode: "running", pendingApprovalIds: [], budgetBlocked: false, recovering: false, outcomeUnknown: false };
}

/** Apply one event to `state` (undefined only for task/created). Pure. */
export function reduce(state, event) {
  if (!event || event.schemaVersion !== GATEWAY_SCHEMA_VERSION) {
    throw eventConflict(`unsupported schemaVersion ${event?.schemaVersion}`, { type: event?.type });
  }
  // O(1) idempotency: a replayed event is a no-op. (Seq continuity in need()
  // would also reject a replay, but as an error rather than a no-op — this
  // guard keeps the "already applied" semantics.)
  if (state && appliedIds(state).has(event.id)) return state;
  switch (event.type) {
    case "task/created": {
      if (state) throw eventConflict("task already exists", { taskId: event.taskId });
      if (event.seq !== 1) throw eventConflict("task/created must be seq 1", { seq: event.seq });
      const created = {
        schemaVersion: GATEWAY_SCHEMA_VERSION,
        taskId: event.taskId,
        revision: event.revision,
        seq: event.seq,
        phase: "READY",
        parent: event.payload.parent,
        selection: event.payload.selection ?? null,
        verification: "unverified",
        reviewGeneration: 0,
        reworkRounds: 0,
        control: initialControl(),
        outcomeUnknown: false,
        appliedEventIds: [event.id],
        createdAt: event.createdAt,
        updatedAt: event.createdAt,
      };
      appliedIndex.set(created.appliedEventIds, new Set(created.appliedEventIds));
      return created;
    }
    case "intent/chosen": {
      const next = need(state, event);
      return { ...next, intent: event.payload.intent, phase: event.payload.intent === "DIRECT" ? "DIRECT" : "PLANNING" };
    }
    case "work-order/prepared": {
      const next = need(state, event);
      const incoming = event.payload.order;
      const current = next.currentWorkOrder;
      if (current && current.taskId === incoming.taskId && current.id === incoming.id && current.revision === incoming.revision) {
        // Same frozen identity must not silently change content (reducer.ts:305).
        if (JSON.stringify(current) !== JSON.stringify(incoming)) {
          throw swarmError("work_order_conflict", "same work-order identity cannot change its frozen content", { workOrderId: incoming.id });
        }
        return { ...next, currentWorkOrder: incoming, reservedChild: event.payload.reservedChild, phase: "PLANNING" };
      }
      const reset = current || next.candidateReport || next.review ? resetReviewForNewSubject(next) : next;
      return {
        ...reset,
        currentWorkOrder: incoming,
        reservedChild: event.payload.reservedChild,
        phase: "PLANNING",
      };
    }
    case "work-order/reworked": {
      const next = need(state, event);
      const order = next.currentWorkOrder;
      if (!order || order.id !== event.payload.workOrderId) {
        throw swarmError("work_order_conflict", "rework requires the current work order", { workOrderId: event.payload.workOrderId });
      }
      return {
        ...resetReviewForNewSubject(next),
        reworkRounds: (next.reworkRounds ?? 0) + 1,
        phase: "REWORK",
      };
    }
    case "work-order/scope-expanded": {
      const next = need(state, event);
      const order = next.currentWorkOrder;
      const paths = Array.isArray(event.payload.allowedPaths) ? event.payload.allowedPaths : [];
      if (!order || order.id !== event.payload.workOrderId || order.allowedPaths.some((p) => !paths.includes(p))) {
        throw swarmError("work_order_conflict", "scope expansion requires the current work order and keeps every allowed path", {
          workOrderId: event.payload.workOrderId,
        });
      }
      return resetReviewForNewSubject({ ...next, currentWorkOrder: { ...order, allowedPaths: paths } });
    }
    case "child/accepted": {
      const next = need(state, event);
      return {
        ...next,
        acceptedChild: event.payload.child,
        acceptedMessageId: event.payload.messageId ?? null,
        phase: "WORKER_RUNNING",
      };
    }
    case "report/submitted": {
      const next = need(state, event);
      const report = event.payload.report;
      if (next.currentWorkOrder && report.workOrderId !== next.currentWorkOrder.id) {
        throw swarmError("work_order_conflict", "report does not belong to the current work order", { workOrderId: report.workOrderId });
      }
      if (report.revision < (next.revision ?? 1)) {
        throw swarmError("revision_stale", `report revision ${report.revision} cannot advance task revision ${next.revision}`);
      }
      const reset = next.candidateReport ? resetReviewForNewSubject(next) : next;
      return {
        ...reset,
        candidateReport: report,
        lastReport: report,
        phase: "REVIEWING",
        verification: "unverified",
        verificationReport: undefined,
      };
    }
    case "verification/completed": {
      const next = need(state, event);
      const order = next.currentWorkOrder;
      if (!order || order.id !== event.payload?.workOrderId) {
        throw swarmError("work_order_conflict", "verification does not belong to the current work order", {
          workOrderId: event.payload?.workOrderId,
        });
      }
      if (next.phase !== "REVIEWING") throw eventConflict(`verification requires REVIEWING (current ${next.phase})`, { type: event.type });
      const allowed = ["verified", "failed", "unverified"];
      const verification = allowed.includes(event.payload?.verification) ? event.payload.verification : "unverified";
      return { ...next, verification, verificationReport: event.payload?.report ?? null };
    }
    case "review/completed": {
      const next = need(state, event);
      if (!next.lastReport && !next.candidateReport) {
        throw eventConflict("review/completed requires a submitted report", {});
      }
      const decision = event.payload.decision;
      if (!["accept", "rework", "needs-decision"].includes(decision)) {
        throw eventConflict(`unknown review decision ${decision}`, { decision });
      }
      const review = {
        decision,
        reason: String(event.payload.reason ?? ""),
        verdicts: Array.isArray(event.payload.verdicts) ? event.payload.verdicts : [],
        verificationOverride:
          typeof event.payload?.verificationOverride === "string" ? event.payload.verificationOverride : null,
        workOrderId: next.currentWorkOrder?.id ?? null,
        at: event.createdAt,
      };
      if (decision === "rework") return { ...next, review, phase: "REWORK" };
      if (decision === "needs-decision") return { ...next, review, phase: "NEEDS_DECISION" };
      // An accept is a review result; the current verification status is
      // preserved (Stage 2 forced unverified here; 0.14 records it truthfully).
      return { ...next, review, phase: "REVIEWING" };
    }
    case "task/stop-requested": {
      const next = need(state, event);
      return { ...waiting(next, "STOPPING"), control: { ...next.control, mode: "stop-requested" } };
    }
    case "task/paused": {
      const next = need(state, event);
      return {
        ...waiting(next, "PAUSED"),
        control: { ...next.control, mode: "paused" },
        abortReason: event.payload.reason ?? null,
      };
    }
    case "task/resumed": {
      const next = need(state, event);
      if (next.control.mode !== "paused") {
        throw swarmError("control_blocked", "only a paused task can resume", { mode: next.control.mode });
      }
      return runningControl({ ...next, control: { ...next.control, mode: "running" }, abortReason: undefined });
    }
    case "task/completed": {
      const next = need(state, event);
      if (next.phase !== "REVIEWING" && next.phase !== "DIRECT") {
        throw eventConflict(`cannot complete from ${next.phase}`, { phase: next.phase });
      }
      if (event.payload.verification === "verified" && next.currentWorkOrder && next.review?.decision !== "accept") {
        throw swarmError("review_ticket_required", "delegated task cannot complete before an accepting review", {});
      }
      return {
        ...next,
        phase: "COMPLETED",
        verification: event.payload.verification ?? "unverified",
        lastSnapshot: event.payload.snapshot ?? next.lastSnapshot,
        control: { ...next.control, mode: "completed" },
      };
    }
    case "task/cancelled": {
      const next = need(state, event);
      return {
        ...next,
        phase: "CANCELLED",
        control: { ...next.control, mode: "cancelled" },
        cancelReason: event.payload.reason ?? null,
      };
    }
    // --- bookkeeping events: advance seq, never move the phase --------------
    case "profile/frozen": {
      const next = need(state, event);
      return { ...next, profileDigest: event.payload.digest ?? null, promptDigests: event.payload.prompts ?? null };
    }
    case "worker/call":
    case "receipt/recorded":
    case "worker/aborted": {
      const next = need(state, event);
      if (event.type === "worker/aborted") {
        return {
          ...next,
          abortReason: event.payload.reason ?? "aborted",
          control: { ...next.control, mode: "paused" },
          phase: next.phase === "COMPLETED" ? next.phase : "PAUSED",
        };
      }
      return next;
    }
    default:
      throw eventConflict(`unknown event ${event.type}`, { type: event.type });
  }
}

/** Replay an event list (used by tests and the admin read model). */
export function reduceAll(events) {
  let state;
  for (const event of events) state = reduce(state, event);
  if (!state) throw eventConflict("no events", {});
  return state;
}

// ---------------------------------------------------------------------------
// store
// ---------------------------------------------------------------------------

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS gateway_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS gateway_sessions (
  session_key TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS gateway_tasks (
  task_id TEXT PRIMARY KEY,
  session_key TEXT,
  phase TEXT NOT NULL,
  seq INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  state_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS gateway_tasks_phase ON gateway_tasks(phase, updated_at DESC);
CREATE INDEX IF NOT EXISTS gateway_tasks_updated_at ON gateway_tasks(updated_at DESC);
CREATE TABLE IF NOT EXISTS gateway_events (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS gateway_events_task ON gateway_events(task_id, seq);
CREATE TABLE IF NOT EXISTS gateway_work_orders (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  mode TEXT,
  goal TEXT,
  revision INTEGER,
  allowed_paths_json TEXT NOT NULL,
  order_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS gateway_work_orders_task ON gateway_work_orders(task_id, created_at DESC);
CREATE TABLE IF NOT EXISTS gateway_receipts (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS gateway_receipts_task ON gateway_receipts(task_id, at DESC);
CREATE TABLE IF NOT EXISTS gateway_worker_calls (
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
  error TEXT,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS gateway_worker_calls_task ON gateway_worker_calls(task_id, at DESC);
CREATE TABLE IF NOT EXISTS gateway_usage (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  session_key TEXT,
  role TEXT NOT NULL,
  provider TEXT,
  model TEXT,
  step INTEGER,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  duration_ms INTEGER,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS gateway_usage_task ON gateway_usage(task_id, at DESC);
CREATE INDEX IF NOT EXISTS gateway_usage_session ON gateway_usage(session_key, at DESC);
CREATE TABLE IF NOT EXISTS gateway_swarm_posts (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  sender TEXT NOT NULL,
  recipients_json TEXT NOT NULL,
  kind TEXT,
  content TEXT NOT NULL,
  at TEXT NOT NULL,
  UNIQUE(task_id, seq)
);
`;

function parseJson(raw, fallback = null) {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/**
 * How long a FINISHED task's rows are kept before the prune deletes them.
 * SWARM_RETENTION_DAYS overrides it; "0", a negative number or anything that
 * is not a number DISABLES pruning entirely (nothing is ever deleted). An
 * unset variable keeps this default.
 */
export const DEFAULT_RETENTION_DAYS = 30;

/**
 * Resolve the retention window in days, or null when pruning is off.
 *
 * SWARM_RETENTION_DAYS is the kill switch: "0", a negative number or anything
 * that is not a number means "never delete". An explicit `days` argument wins
 * over the env (tests need a fixed window); `false` also disables. An unset
 * (or empty) env value keeps the DEFAULT_RETENTION_DAYS window.
 */
export function resolveRetentionDays({ days, env = process.env } = {}) {
  if (days === undefined || days === null) {
    const raw = String(env?.SWARM_RETENTION_DAYS ?? "").trim();
    if (raw === "") return DEFAULT_RETENTION_DAYS;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  if (days === false) return null;
  const parsed = Number(days);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Open (and migrate) the gateway database. `file` defaults to
 * ~/.magpie-swarm/gateway-swarm.db; env SWARM_GATEWAY_DB overrides
 * (tests use ":memory:" or a temp file).
 */
export function gatewayDbFile(env = process.env) {
  const explicit = String(env.SWARM_GATEWAY_DB ?? "").trim();
  if (explicit) return explicit === ":memory:" ? ":memory:" : path.resolve(explicit);
  return path.join(dataDir(), "gateway-swarm.db");
}

export function createGatewayStore(options = {}) {
  const file = options.file ? (options.file === ":memory:" ? ":memory:" : path.resolve(options.file)) : gatewayDbFile(options.env);
  const now = options.now ?? (() => new Date().toISOString());
  // Local usage stats (gateway_usage / gateway_worker_calls /
  // gateway_receipts). They are written to this SQLite file only, never sent.
  // The Swarm engine passes localUsageStats:false by default: the durable
  // task/session tables stay active, but these three tables accept no new rows
  // and read back empty. Direct store callers keep the historical on default.
  const localUsageStatsEnabled = options.localUsageStats !== false;
  // Operational warnings (schema_version mismatch, retention sweep failures)
  // ride the host log when one is injected (the plugin passes its [swarm]
  // log); without a host hook they keep the historical console.warn fallback.
  const warn = typeof options.log === "function" ? options.log : (line) => console.warn(line);
  // Bounded parsed-state cache: every loadState/getTask read and every write
  // touches it, so both hit and miss paths must keep it at or below the cap.
  const stateCacheMax =
    Number.isFinite(options.stateCacheMax) && options.stateCacheMax >= 1 ? Math.floor(options.stateCacheMax) : 256;
  // Opportunistic retention sweep on the createTask path (no background
  // timer). lastPruneAtMs starts at open time so a fixed injected clock does
  // not trigger a prune on the very first createTask after pruneOnOpen.
  const pruneIntervalMs =
    Number.isFinite(options.pruneIntervalMs) && options.pruneIntervalMs >= 0 ? Math.floor(options.pruneIntervalMs) : 3_600_000;
  const initialPruneMs = Date.parse(now());
  let lastPruneAtMs = Number.isFinite(initialPruneMs) ? initialPruneMs : 0;
  const db = openDb(file);
  db.exec(SCHEMA_SQL);
  // Additive column migration (2026-12-20): `error` records the failure text of
  // a Worker/Verifier/Advisor call next to the existing columns. New files get
  // it from SCHEMA_SQL above; files written before the column existed get one
  // ALTER TABLE, guarded by PRAGMA table_info so reopening is idempotent. The
  // stored schema_version is not touched (the column is purely additive; old
  // rows read back error = null).
  const workerCallColumns = new Set(
    db.prepare("PRAGMA table_info(gateway_worker_calls)").all().map((row) => String(row.name)),
  );
  if (!workerCallColumns.has("error")) {
    db.exec("ALTER TABLE gateway_worker_calls ADD COLUMN error TEXT");
  }
  // schema_version guard (2026-11-26): the additive DDL above runs either way,
  // but an EXISTING value is never overwritten. INSERT OR IGNORE makes the
  // first write atomic (one statement, no SELECT->INSERT race between two
  // processes opening the same file); the row is then read back to compare.
  // A database written by a newer gateway (or a hand-edited meta row) keeps
  // its own value and gets a warning instead of a silent downgrade stamp.
  const currentVersion = String(GATEWAY_SCHEMA_VERSION);
  db.prepare("INSERT OR IGNORE INTO gateway_meta (key, value) VALUES ('schema_version', ?)").run(currentVersion);
  const versionRow = db.prepare("SELECT value FROM gateway_meta WHERE key = 'schema_version'").get();
  if (versionRow && String(versionRow.value) !== currentVersion) {
    warn(`[swarm-gateway] 数据库 ${file} 的 schema_version 是 ${versionRow.value}，本代码为 ${currentVersion}；保留原值，不覆盖`);
  }

  const statements = new Map();
  const sql = (text) => {
    let stmt = statements.get(text);
    if (!stmt) {
      stmt = db.prepare(text);
      statements.set(text, stmt);
    }
    return stmt;
  };

  // Task-scoped child tables, in deletion order. Every one of them keys on
  // task_id and is joined to the pruned task set, so a row can only be removed
  // when its OWN task is terminal and older than the cutoff.
  const TASK_CHILD_TABLES = [
    "gateway_events",
    "gateway_receipts",
    "gateway_worker_calls",
    "gateway_work_orders",
    "gateway_usage",
    "gateway_swarm_posts",
  ];

  // Parsed-state cache keyed by taskId. Every loadState/getTask read still
  // queries the row's (seq, state_json) and reuses the cached object only when
  // both match the current DB values, so a direct SQL edit (same or another
  // connection) is observed on the next read. Writes below update the entry;
  // prune/close drop it. State objects are shared read-only within the store.
  const stateCache = new Map();
  const cacheKey = (taskId) => String(taskId);

  function trimStateCache() {
    while (stateCache.size > stateCacheMax) stateCache.delete(stateCache.keys().next().value);
  }

  function rememberStateEntry(key, entry) {
    stateCache.delete(key);
    stateCache.set(key, entry);
    trimStateCache();
  }

  function cachedState(taskId, seq, stateJson) {
    const key = cacheKey(taskId);
    const cached = stateCache.get(key);
    if (cached && cached.seq === Number(seq) && cached.stateJson === stateJson) {
      // Refresh LRU order while reusing the same cached entry/state object.
      rememberStateEntry(key, cached);
      return cached.state;
    }
    const state = parseJson(stateJson);
    rememberStateEntry(key, { seq: Number(seq), stateJson, state });
    return state;
  }

  // Cache the parsed persisted projection (not the in-memory reducer result):
  // JSON drops undefined-valued fields, and readers of loadState/getTask have
  // always seen that persisted shape. Storing the parse result also saves one
  // parse on the first read after a write.
  function rememberState(taskId, seq, stateJson) {
    const state = parseJson(stateJson);
    rememberStateEntry(cacheKey(taskId), { seq: Number(seq), stateJson, state });
  }

  /** Drop one task's cached state (session eviction / explicit cleanup). */
  function forgetState(taskId) {
    if (taskId === null || taskId === undefined) return;
    stateCache.delete(cacheKey(taskId));
  }

  function loadState(taskId) {
    const row = sql("SELECT seq, state_json FROM gateway_tasks WHERE task_id = ?").get(taskId);
    if (!row) {
      stateCache.delete(cacheKey(taskId));
      return null;
    }
    return cachedState(taskId, row.seq, row.state_json);
  }

  function bindSession(sessionKey, taskId) {
    const at = now();
    sql(
      `INSERT INTO gateway_sessions (session_key, task_id, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(session_key) DO UPDATE SET task_id = excluded.task_id, updated_at = excluded.updated_at`,
    ).run(sessionKey, taskId, at);
  }

  function taskForSession(sessionKey) {
    const row = sql("SELECT task_id FROM gateway_sessions WHERE session_key = ?").get(sessionKey);
    return row ? String(row.task_id) : null;
  }

  /**
   * Append one event and persist the reduced state atomically. Returns
   * {state, event}. Unknown task => reducer rejects; callers create first.
   */
  function append(taskId, type, payload = {}, meta = {}) {
    let stateJson = null;
    const result = withTransaction(db, () => {
      const state = loadState(taskId);
      if (!state) throw swarmError("task_missing", `task ${taskId} does not exist`, { taskId });
      const event = {
        schemaVersion: GATEWAY_SCHEMA_VERSION,
        id: randomUUID(),
        taskId,
        seq: state.seq + 1,
        revision: meta.revision ?? state.revision,
        type,
        createdAt: now(),
        causeId: meta.causeId ?? "gateway",
        payload,
      };
      const next = reduce(state, event);
      sql("INSERT INTO gateway_events (id, task_id, seq, type, at, payload_json) VALUES (?, ?, ?, ?, ?, ?)").run(
        event.id,
        taskId,
        event.seq,
        event.type,
        event.createdAt,
        JSON.stringify(event.payload),
      );
      stateJson = JSON.stringify(next);
      sql(
        `UPDATE gateway_tasks SET phase = ?, seq = ?, revision = ?, state_json = ?, updated_at = ? WHERE task_id = ?`,
      ).run(next.phase, next.seq, next.revision, stateJson, event.createdAt, taskId);
      return { state: next, event };
    });
    rememberState(taskId, result.state.seq, stateJson);
    return result;
  }

  /** Create the task row + task/created event. */
  function createTask({ taskId = randomUUID(), sessionKey, parent, selection } = {}) {
    const id = String(taskId);
    const at = now();
    const event = {
      schemaVersion: GATEWAY_SCHEMA_VERSION,
      id: randomUUID(),
      taskId: id,
      seq: 1,
      revision: 1,
      type: "task/created",
      createdAt: at,
      causeId: "gateway",
      payload: { parent: parent ?? sessionKey ?? "unknown", selection: selection ?? null },
    };
    const state = reduce(undefined, event);
    const stateJson = JSON.stringify(state);
    withTransaction(db, () => {
      sql(
        `INSERT INTO gateway_tasks (task_id, session_key, phase, seq, revision, state_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, sessionKey ?? null, state.phase, state.seq, state.revision, stateJson, at, at);
      sql("INSERT INTO gateway_events (id, task_id, seq, type, at, payload_json) VALUES (?, ?, ?, ?, ?, ?)").run(
        event.id,
        id,
        event.seq,
        event.type,
        at,
        JSON.stringify(event.payload),
      );
      if (sessionKey) bindSession(sessionKey, id);
    });
    rememberState(id, state.seq, stateJson);
    maybePruneOldTasks();
    return state;
  }

  function recordWorkOrder(order) {
    sql(
      `INSERT INTO gateway_work_orders (id, task_id, mode, goal, revision, allowed_paths_json, order_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET order_json = excluded.order_json, allowed_paths_json = excluded.allowed_paths_json`,
    ).run(
      order.id,
      order.taskId,
      order.mode ?? null,
      order.goal ?? null,
      order.revision ?? null,
      JSON.stringify(order.allowedPaths ?? []),
      JSON.stringify(order),
      now(),
    );
  }

  function recordWorkerCall(call = {}) {
    if (!localUsageStatsEnabled) return null;
    const at = now();
    const error = call.error === undefined || call.error === null ? null : String(call.error);
    sql(
      `INSERT INTO gateway_worker_calls (id, task_id, session_key, step, role, provider, model, tools_json, status, duration_ms, error, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      randomUUID(),
      call.taskId ?? "",
      call.sessionKey ?? null,
      Number.isFinite(call.step) ? call.step : null,
      call.role ?? "worker",
      call.provider ?? null,
      call.model ?? null,
      JSON.stringify(call.tools ?? []),
      call.status ?? null,
      Number.isFinite(call.durationMs) ? Math.round(call.durationMs) : null,
      error,
      at,
    );
  }

  /**
   * Best-effort per-call token usage row. NEVER throws (a local usage row must
   * not turn a successful Lead/Worker step into an error): any failure —
   * missing task, closed database, bad values — returns false and the caller
   * decides whether to log. Token columns default to 0, identity columns to
   * null.
   */
  function recordUsage(entry = {}) {
    if (!localUsageStatsEnabled) return true; // disabled: skipped quietly, never a failure log
    try {
      const source = entry && typeof entry === "object" ? entry : {};
      const taskId = typeof source.taskId === "string" ? source.taskId.trim() : "";
      if (!taskId) return false;
      const usage = source.usage && typeof source.usage === "object" ? source.usage : {};
      const count = (value) => (Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0);
      const optionalInt = (value) => (Number.isFinite(value) ? Math.round(value) : null);
      const role = typeof source.role === "string" && source.role.trim() ? source.role.trim() : "worker";
      sql(
        `INSERT INTO gateway_usage
           (id, task_id, session_key, role, provider, model, step, input_tokens, output_tokens,
            cache_read_tokens, cache_write_tokens, duration_ms, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        randomUUID(),
        taskId,
        typeof source.sessionKey === "string" && source.sessionKey ? source.sessionKey : null,
        role,
        typeof source.provider === "string" && source.provider ? source.provider : null,
        typeof source.model === "string" && source.model ? source.model : null,
        optionalInt(source.step),
        count(usage.input_tokens),
        count(usage.output_tokens),
        count(usage.cache_read_input_tokens ?? usage.cache_read_tokens),
        count(usage.cache_creation_input_tokens ?? usage.cache_write_tokens),
        optionalInt(source.durationMs),
        now(),
      );
      return true;
    } catch {
      return false;
    }
  }

  function emptyUsage() {
    return { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  }

  function emptyUsageSummary() {
    return { lead: emptyUsage(), worker: emptyUsage(), total: emptyUsage() };
  }

  /**
   * Per-task token usage aggregation for swarm_read_state / diagnostics.
   * Read-side tolerance: a missing task, an empty table or a broken query all
   * return the same all-zero shape instead of throwing.
   */
  function usageForTask(taskId) {
    if (!localUsageStatsEnabled) return emptyUsageSummary();
    try {
      const id = typeof taskId === "string" ? taskId.trim() : taskId == null ? "" : String(taskId).trim();
      if (!id) return emptyUsageSummary();
      const rows = sql(
        `SELECT role, COUNT(*) AS calls,
                COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
                COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens
           FROM gateway_usage WHERE task_id = ? GROUP BY role`,
      ).all(id);
      const summary = emptyUsageSummary();
      for (const row of rows) {
        const bucket = row.role === "lead" ? summary.lead : row.role === "worker" ? summary.worker : null;
        const calls = Number(row.calls) || 0;
        const input = Number(row.input_tokens) || 0;
        const output = Number(row.output_tokens) || 0;
        const cacheRead = Number(row.cache_read_tokens) || 0;
        const cacheWrite = Number(row.cache_write_tokens) || 0;
        if (bucket) {
          bucket.calls += calls;
          bucket.input += input;
          bucket.output += output;
          bucket.cacheRead += cacheRead;
          bucket.cacheWrite += cacheWrite;
        }
        summary.total.calls += calls;
        summary.total.input += input;
        summary.total.output += output;
        summary.total.cacheRead += cacheRead;
        summary.total.cacheWrite += cacheWrite;
      }
      return summary;
    } catch {
      return emptyUsageSummary();
    }
  }

  /**
   * Token usage grouped by role (lead/worker/verifier/advisor/swarm:...).
   * Additive read model for the 0.15 workflows; `usageForTask` keeps its exact
   * lead/worker/total shape. Missing task or broken query => {}.
   */
  function usageByRole(taskId) {
    if (!localUsageStatsEnabled) return {};
    try {
      const id = typeof taskId === "string" ? taskId.trim() : taskId == null ? "" : String(taskId).trim();
      if (!id) return {};
      const rows = sql(
        `SELECT role, COUNT(*) AS calls,
                COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
                COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens
           FROM gateway_usage WHERE task_id = ? GROUP BY role`,
      ).all(id);
      const byRole = {};
      for (const row of rows) {
        const role = typeof row.role === "string" && row.role ? row.role : "worker";
        byRole[role] = {
          calls: Number(row.calls) || 0,
          input: Number(row.input_tokens) || 0,
          output: Number(row.output_tokens) || 0,
          cacheRead: Number(row.cache_read_tokens) || 0,
          cacheWrite: Number(row.cache_write_tokens) || 0,
        };
      }
      return byRole;
    } catch {
      return {};
    }
  }

  // In-memory per-task board-seq high-water mark. pruneOldTasks
  // (includeStaleOpen) can delete a live session's posts; MAX(seq)+1 alone
  // would then re-issue seqs the session's readers (worker.boardCursor,
  // session.boardLatestSeq) already passed, making every new post invisible
  // to them. The mark keeps allocation monotonic for the store instance's
  // lifetime. It deliberately needs no persistence: those cursors are
  // in-memory too and never outlive the store that issued the seqs (a gateway
  // restart drops the sessions, and a fresh session always starts a fresh
  // task). Entries are never removed — forgetting one would reopen the reuse
  // window for a live session, and the map grows only by one small entry per
  // task that ever posts.
  const postSeqHighWater = new Map();

  /**
   * Append one public swarm-board post. The per-task sequence number is
   * allocated atomically inside the transaction (MAX(seq)+1, floored by the
   * in-memory high-water mark above so deleted posts are never re-issued), so
   * concurrent appends never collide on the UNIQUE(task_id, seq) constraint.
   */
  function appendSwarmPost(post = {}) {
    const source = post && typeof post === "object" ? post : {};
    const taskId = typeof source.taskId === "string" ? source.taskId.trim() : "";
    const sender = typeof source.sender === "string" ? source.sender.trim() : "";
    const content = typeof source.content === "string" ? source.content : "";
    if (!taskId) throw swarmError("swarm_post_invalid", "appendSwarmPost requires a non-empty taskId", { field: "taskId" });
    if (!sender) throw swarmError("swarm_post_invalid", "appendSwarmPost requires a non-empty sender", { field: "sender" });
    if (!content.trim()) throw swarmError("swarm_post_invalid", "appendSwarmPost requires non-empty content", { field: "content" });
    if (!Array.isArray(source.recipients) || source.recipients.some((item) => typeof item !== "string")) {
      throw swarmError("swarm_post_invalid", "recipients must be an array of strings", { field: "recipients" });
    }
    const recipients = source.recipients.slice();
    let kind = null;
    if (source.kind !== undefined && source.kind !== null) {
      if (typeof source.kind !== "string") {
        throw swarmError("swarm_post_invalid", "kind must be a string or null", { field: "kind" });
      }
      kind = source.kind;
    }
    const appended = withTransaction(db, () => {
      const nextRow = sql("SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM gateway_swarm_posts WHERE task_id = ?").get(taskId);
      const seq = Math.max(Number(nextRow?.next_seq) || 1, (postSeqHighWater.get(taskId) ?? 0) + 1);
      const id = randomUUID();
      const at = now();
      sql(
        `INSERT INTO gateway_swarm_posts (id, task_id, seq, sender, recipients_json, kind, content, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, taskId, seq, sender, JSON.stringify(recipients), kind, content, at);
      return { id, taskId, seq, sender, recipients, kind, content, at };
    });
    // Advance the mark only after the insert committed: a rolled-back
    // transaction allocated nothing, so its seq stays available.
    postSeqHighWater.set(taskId, appended.seq);
    return appended;
  }

  /** List board posts for one task in ascending seq order (seq > sinceSeq). */
  function listSwarmPosts(taskId, options = {}) {
    const id = typeof taskId === "string" ? taskId.trim() : "";
    if (!id) return [];
    const rawSince = options?.sinceSeq;
    const sinceSeq = Number.isFinite(rawSince) ? Math.max(0, Math.trunc(rawSince)) : 0;
    const rawLimit = options?.limit;
    const limit = Number.isFinite(rawLimit) ? Math.min(500, Math.max(1, Math.trunc(rawLimit))) : 200;
    return sql(
      `SELECT id, task_id, seq, sender, recipients_json, kind, content, at
         FROM gateway_swarm_posts WHERE task_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
    )
      .all(id, sinceSeq, limit)
      .map((row) => ({
        id: row.id,
        taskId: row.task_id,
        seq: Number(row.seq),
        sender: row.sender,
        recipients: parseJson(row.recipients_json, []),
        kind: row.kind ?? null,
        content: row.content,
        at: row.at,
      }));
  }

  function recordReceipt(receipt = {}) {
    if (!localUsageStatsEnabled) return null;
    const id = randomUUID();
    sql("INSERT INTO gateway_receipts (id, task_id, kind, at, payload_json) VALUES (?, ?, ?, ?, ?)").run(
      id,
      receipt.taskId ?? "",
      receipt.kind ?? "unknown",
      now(),
      JSON.stringify(receipt.payload ?? receipt),
    );
    return id;
  }

  function listEvents(taskId, limit = 50) {
    return sql("SELECT id, task_id, seq, type, at, payload_json FROM gateway_events WHERE task_id = ? ORDER BY seq DESC LIMIT ?")
      .all(taskId, limit)
      .map((row) => ({
        id: row.id,
        taskId: row.task_id,
        seq: Number(row.seq),
        type: row.type,
        at: row.at,
        payload: parseJson(row.payload_json, {}),
      }));
  }

  function listTasks(limit = 20) {
    return sql("SELECT task_id, session_key, phase, seq, revision, state_json, created_at, updated_at FROM gateway_tasks ORDER BY updated_at DESC LIMIT ?")
      .all(limit)
      .map((row) => ({
        taskId: row.task_id,
        sessionKey: row.session_key,
        phase: row.phase,
        seq: Number(row.seq),
        revision: Number(row.revision),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        state: parseJson(row.state_json, {}),
      }));
  }

  function getTask(taskId) {
    const row = sql("SELECT task_id, session_key, phase, seq, revision, state_json, created_at, updated_at FROM gateway_tasks WHERE task_id = ?").get(taskId);
    if (!row) {
      stateCache.delete(cacheKey(taskId));
      return null;
    }
    return {
      taskId: row.task_id,
      sessionKey: row.session_key,
      phase: row.phase,
      seq: Number(row.seq),
      revision: Number(row.revision),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      state: cachedState(row.task_id, row.seq, row.state_json),
    };
  }

  function listWorkerCalls(taskId, limit = 100) {
    if (!localUsageStatsEnabled) return [];
    return sql("SELECT step, role, provider, model, tools_json, status, duration_ms, error, at FROM gateway_worker_calls WHERE task_id = ? ORDER BY at DESC LIMIT ?")
      .all(taskId, limit)
      .map((row) => ({
        step: row.step === null ? null : Number(row.step),
        role: row.role,
        provider: row.provider,
        model: row.model,
        tools: parseJson(row.tools_json, []),
        status: row.status,
        durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
        error: row.error ?? null,
        at: row.at,
      }));
  }

  function listReceipts(taskId, limit = 50) {
    if (!localUsageStatsEnabled) return [];
    return sql("SELECT id, kind, at, payload_json FROM gateway_receipts WHERE task_id = ? ORDER BY at DESC LIMIT ?")
      .all(taskId, limit)
      .map((row) => ({ id: row.id, kind: row.kind, at: row.at, payload: parseJson(row.payload_json, {}) }));
  }

  function workOrders(taskId, limit = 20) {
    return sql("SELECT id, mode, goal, revision, created_at FROM gateway_work_orders WHERE task_id = ? ORDER BY created_at DESC LIMIT ?")
      .all(taskId, limit)
      .map((row) => ({ id: row.id, mode: row.mode, goal: row.goal, revision: Number(row.revision), createdAt: row.created_at }));
  }

  /**
   * Delete the persisted rows of tasks that are FINISHED and OLD.
   *
   * This is the only DELETE in the store: gateway_events / gateway_receipts /
   * gateway_worker_calls / gateway_work_orders / gateway_usage /
   * gateway_swarm_posts used to grow forever. It is deliberately conservative:
   *   * a task is eligible only when its `phase` is TERMINAL (COMPLETED /
   *     CANCELLED / FAILED) — a running or paused task is never touched
   *     unless the caller explicitly passes `includePaused: true`, which adds
   *     PAUSED to the eligible set (the opt-in default keeps paused tasks,
   *     and every other waiting phase — STOPPING, NEEDS_DECISION, WAITING_* —
   *     is never eligible), or `includeStaleOpen: true`, which adds the
   *     STALE_OPEN_PHASES (open but not waiting: READY / PLANNING / DIRECT /
   *     WORKER_RUNNING / REVIEWING / REWORK) so a long-running host can clean
   *     up tasks a crash or abandonment left mid-turn. The automatic sweep
   *     paths (prune-on-open, maybePruneOldTasks) pass neither flag, so the
   *     default eligible set is unchanged;
   *   * and only when its `updated_at` is strictly older than the cutoff
   *     (julianday comparison, so it does not depend on the timestamp format
   *     as long as it is a comparable ISO string);
   *   * every child row is deleted through a join on that same task set, so a
   *     row can never be removed because of a neighbouring task;
   *   * the whole thing is one transaction: either everything goes or nothing.
   *
   * The session row is dropped only when it still points at a deleted task and
   * no surviving task uses that session key.
   *
   * @param {{olderThanDays?: number, includePaused?: boolean, includeStaleOpen?: boolean, now?: () => string}} [options]
   * @returns {{enabled: boolean, cutoff: string|null, tasks: number, rows: object}}
   */
  function pruneOldTasks(options = {}) {
    const days = resolveRetentionDays({ days: options.olderThanDays, env: options.env });
    if (days === null) return { enabled: false, cutoff: null, tasks: 0, rows: {} };
    const at = typeof options.now === "function" ? options.now() : now();
    const base = Date.parse(at);
    if (!Number.isFinite(base)) return { enabled: false, cutoff: null, tasks: 0, rows: {} };
    const cutoff = new Date(base - days * 24 * 60 * 60 * 1000).toISOString();
    const includePaused = options.includePaused === true;
    // includeStaleOpen is a caller opt-in (the automatic sweep paths never pass
    // it): stale open-phase tasks join the eligible set on the same cutoff.
    const includeStaleOpen = options.includeStaleOpen === true;
    const phases = [
      ...TERMINAL_PHASES,
      ...(includePaused ? ["PAUSED"] : []),
      ...(includeStaleOpen ? STALE_OPEN_PHASES : []),
    ];
    let prunedTaskIds = [];

    const result = withTransaction(db, () => {
      const eligible =
        `SELECT task_id FROM gateway_tasks
          WHERE phase IN (${phases.map(() => "?").join(", ")})
            AND julianday(updated_at) < julianday(?)`;
      const params = [...phases, cutoff];
      prunedTaskIds = sql(`SELECT task_id FROM gateway_tasks WHERE task_id IN (${eligible})`)
        .all(...params)
        .map((row) => String(row.task_id));
      const rows = {};
      for (const table of TASK_CHILD_TABLES) {
        const result = sql(`DELETE FROM ${table} WHERE task_id IN (${eligible})`).run(...params);
        rows[table] = Number(result?.changes ?? 0);
      }
      const sessionResult = sql(
        `DELETE FROM gateway_sessions
          WHERE task_id IN (${eligible})
            AND NOT EXISTS (
              SELECT 1 FROM gateway_tasks t
               WHERE t.session_key = gateway_sessions.session_key
                 AND t.task_id NOT IN (${eligible})
            )`,
      ).run(...params, ...params);
      rows.gateway_sessions = Number(sessionResult?.changes ?? 0);
      const taskResult = sql(`DELETE FROM gateway_tasks WHERE task_id IN (${eligible})`).run(...params);
      rows.gateway_tasks = Number(taskResult?.changes ?? 0);
      return { enabled: true, cutoff, tasks: rows.gateway_tasks, rows };
    });
    for (const id of prunedTaskIds) stateCache.delete(id);
    return result;
  }

  /**
   * Opportunistic retention sweep: at most once per pruneIntervalMs, called
   * after a task is created (never on a read path and never via a timer). The
   * due timestamp is advanced before pruning so a persistent failure (locked
   * database, read-only volume) cannot retry and log on every createTask.
   */
  function maybePruneOldTasks() {
    const at = Date.parse(now());
    if (!Number.isFinite(at)) return;
    if (at - lastPruneAtMs < pruneIntervalMs) return;
    lastPruneAtMs = at;
    try {
      const days = resolveRetentionDays({ days: options.retentionDays, env: options.env });
      if (days === null) return;
      pruneOldTasks({ olderThanDays: days });
    } catch (err) {
      warn(`[swarm-gateway] 保留清理失败（不影响本次请求）：${err?.message ?? err}`);
    }
  }

  function close() {
    stateCache.clear();
    try {
      db.close();
    } catch {
      // Already closed.
    }
  }

  // Retention runs once per open, never on a request path. A prune failure
  // (locked file, read-only volume, a schema a newer gateway owns) must never
  // take the gateway down: log it and serve.
  if (options.pruneOnOpen !== false) {
    try {
      const days = resolveRetentionDays({ days: options.retentionDays, env: options.env });
      if (days !== null) pruneOldTasks({ olderThanDays: days });
    } catch (err) {
      warn(`[swarm-gateway] 保留清理失败（不影响本次请求）：${err?.message ?? err}`);
    }
  }

  return {
    file,
    db,
    localUsageStatsEnabled,
    append,
    createTask,
    loadState,
    getTask,
    listTasks,
    listEvents,
    bindSession,
    taskForSession,
    recordWorkOrder,
    recordWorkerCall,
    recordUsage,
    usageForTask,
    usageByRole,
    appendSwarmPost,
    listSwarmPosts,
    recordReceipt,
    listWorkerCalls,
    listReceipts,
    workOrders,
    pruneOldTasks,
    stateCacheSize: () => stateCache.size,
    forgetState,
    close,
  };
}
