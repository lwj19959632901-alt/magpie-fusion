// gateway/shared.mjs — the machinery the Swarm coordinator (swarm.mjs) shares
// with the rest of the Swarm gateway.
//
// The 0.22 audit found the session / local usage stats / serialization machinery
// triplicated across the three coordinators that existed then (Fusion, Swarm,
// Advisor), and drift between the copies had already produced one real bug.
// This file is the merge destination for the pieces that are identical today;
// anything that differs per workflow stays in its own coordinator, so a real
// difference can never be silently averaged away. Since 0.26.0 Swarm is the
// only workflow; the legacy Fusion and Advisor coordinators are gone. Scope
// rule: pure helpers and per-engine factories only — no module-level mutable
// state, no session maps, no store singletons. Each engine's closure builds its
// own instances (createSwarmCoordinator calls the factories once per engine),
// because the clock (the options.now injection) and the per-session turn queue
// are engine-scoped.

import { deriveSessionKey } from "./session-bridge.mjs";

/** Cloned tool definition kept to the three fields the gateway needs. */
export function cloneTool(tool) {
  return {
    name: tool.name,
    ...(tool.description === undefined ? {} : { description: tool.description }),
    ...(tool.input_schema === undefined ? {} : { input_schema: tool.input_schema }),
  };
}

/**
 * Bounded string form of a tool call's input, for warning receipts/logs only.
 * Keeps audit lines readable and prevents a large patch body from flooding
 * the task receipt.
 */
export function toolInputPreview(input, maxChars = 200) {
  let text = "";
  try {
    text = typeof input === "string" ? input : JSON.stringify(input ?? {});
  } catch {
    return "";
  }
  if (typeof text !== "string") return "";
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

/**
 * The real provider behind a resolved route, for the usage table. A Magpie
 * route's providerId is the constant "magpie" and its modelId is the
 * fully-qualified "provider/model", so the first model segment is the actual
 * vendor; a plain route (providerId/modelId separate) falls back to its
 * providerId.
 */
export function usageIdentity(route) {
  const modelId = typeof route?.modelId === "string" && route.modelId.trim() ? route.modelId.trim() : null;
  const providerId = typeof route?.providerId === "string" && route.providerId.trim() ? route.providerId.trim() : null;
  if (!modelId) return { provider: providerId, model: null };
  const cut = modelId.indexOf("/");
  return { provider: cut > 0 ? modelId.slice(0, cut) : providerId, model: modelId };
}

/**
 * Best-effort local usage stats write: a failure is logged, never rethrown. The
 * store and log are the caller's closure values, so each engine keeps its own.
 */
export function createRecordUsageBestEffort({ store, log }) {
  return function recordUsageBestEffort(entry) {
    try {
      const recorded = store.recordUsage(entry);
      if (recorded === false) log(`usage record failed: ${entry?.role ?? "unknown"} step ${entry?.step ?? "-"} not stored`);
    } catch (err) {
      log(`usage record failed: ${err?.message ?? err}`);
    }
  };
}

// ---------------------------------------------------------------------------
// session machinery
//
// Only the pieces that are byte-identical across the coordinators live here.
// The clock stays the caller's nowMs (the options.now injection — never a
// Date.now() default in shared code), and sweepSessions / ensureSession /
// evictSession stay in the Swarm coordinator because their protection and
// eviction semantics belong to that workflow.
// ---------------------------------------------------------------------------

/** Promote one session to "most recently used" (LRU key + idle TTL anchor). */
export function createTouchSession(nowMs) {
  return function touchSession(session, nowValue = nowMs()) {
    session.lastTurnAt = new Date(nowValue).toISOString();
    session.lastTurnAtMs = nowValue;
  };
}

/**
 * Turn lifecycle wrapper: pins activeTurns for the whole turn (so eviction
 * never drops a session mid-turn), promotes the session on turn start and
 * sweeps again on turn end (idle TTL / LRU). A thrown turn still releases the
 * pin in finally.
 */
export function createRunTurn({ ensureSession, touchSession, sweepSessions, runTurnInner }) {
  return async function runTurn(args) {
    const session = ensureSession(args.sessionKey);
    session.activeTurns = (session.activeTurns ?? 0) + 1;
    try {
      return await runTurnInner(args, session);
    } finally {
      session.activeTurns = Math.max(0, (session.activeTurns ?? 1) - 1);
      if (session.activeTurns === 0) {
        touchSession(session);
        sweepSessions();
      }
    }
  };
}

/**
 * Test/diagnostic accessor: the in-memory session for a key. Sweeps idle
 * sessions first (an idle-expired key returns null) and promotes the returned
 * session (LRU/access).
 */
export function createSessionAccessor({ sessions, sweepSessions, touchSession }) {
  return (sessionKey) => {
    sweepSessions();
    const session = sessions.get(sessionKey) ?? null;
    if (session) touchSession(session);
    return session;
  };
}

// ---------------------------------------------------------------------------
// user-facing wording
// ---------------------------------------------------------------------------

/**
 * The one user-visible sentence for a step-limit pause (0.23.3 dual channel):
 * plain narration with no orchestration vocabulary. The per-workflow [提示]
 * transcript hint and the task/paused reason stay in the Swarm coordinator.
 */
export const STEP_LIMIT_TEXT = "本轮处理在内部步骤达到上限后暂停，进度已保留；请继续对话以恢复。";

// ---------------------------------------------------------------------------
// per-session turn serialization
// ---------------------------------------------------------------------------

/**
 * Per-session serialization: a request waiting here holds one slot in its
 * session's promise chain and starts only after the previous turn of the SAME
 * sessionKey has fully settled. Different sessions never wait for each other.
 * The chain entry is deleted once its last queued turn settles, so the map
 * stays bounded by the number of concurrently active sessions. The map is
 * created per engine (one factory call per engine closure): a module-level
 * map would serialize the same sessionKey across different engines.
 */
export function createSessionTurnQueue({ runTurn, abortResult }) {
  const sessionTurnTail = new Map();
  return async function handleTurn(args = {}) {
    const { parsed, signal } = args;
    const sessionKey =
      typeof args.sessionKey === "string" && args.sessionKey.trim() ? args.sessionKey.trim() : deriveSessionKey(parsed);
    // Already stopped before the turn even reaches the queue: run nothing.
    if (signal?.aborted) return abortResult();
    const prior = sessionTurnTail.get(sessionKey) ?? Promise.resolve();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    // Never let a failed predecessor poison the chain: the tail settles when
    // BOTH the predecessor settled (either way) and this turn released.
    const tail = prior.then(() => gate, () => gate);
    sessionTurnTail.set(sessionKey, tail);
    await prior.catch(() => {});
    try {
      // A turn aborted while it was queued never touches session state.
      if (signal?.aborted) return abortResult();
      args.onStarted?.();
      return await runTurn({ ...args, sessionKey });
    } finally {
      release();
      if (sessionTurnTail.get(sessionKey) === tail) sessionTurnTail.delete(sessionKey);
    }
  };
}
