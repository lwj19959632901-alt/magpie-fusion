// gateway/plugin/pairs.mjs — three fixed modes, one Lead+Worker combo each.
//
// Apache-2.0. Original to this repository.
//
// 0.22.0 ("three fixed modes"): Weave serves exactly three call ids —
// weave/fusion, weave/swarm, weave/advisor — one combo per workflow, and the
// model id IS the workflow name (users cannot edit ids). Only a mode that is
// both configured (has a lead) and enabled is registered with Magpie and
// served; a request for an unconfigured, disabled or unknown id gets an
// explicit error, never a fallback to another combo (see resolveModePair).
//
// The list lives at ~/.magpie-fusion/pairs.json (override: the
// FUSION_PAIRS_FILE environment variable) and is read fresh on every
// loadPairs() call, so editing it needs no code change. Nothing here throws on
// bad input: a missing, unreadable or malformed file falls back to the legacy
// plugin options leadModel/workerModel as one "fusion" combo ONLY when a lead
// is actually configured; otherwise the list is empty.
//
// Legacy migration (lazy, read-side only): older files may hold arbitrary ids
// (an "auto" row, up to 12 rows, several rows of one workflow). normalizePairsList
// folds every legacy document into the three-mode shape in memory — one kept
// combo per mode, dropped/renamed rows reported — and reads NEVER write. The
// first strict write (control-service save or the CLI) of a file that is
// non-empty and not already a valid three-mode document backs the old bytes up
// to <file>.legacy-<hash12>.bak (backupPairsFileIfNeeded) and rewrites the
// document. Writes keep the invariant: at most 3 entries, id === workflow,
// unique workflows, fixed order fusion, swarm, advisor, `enabled:false`
// written only when disabled.
//
// Option precedence, second tier (2026-11-19, pair manager): a NON-EMPTY
// plugin option `pairs` array is the runtime source of truth — the panel
// (panel.js) writes it, and while it holds entries it shadows the legacy
// pairs.json list (sanitizePairs is the list, and applyOptionOverrides is
// SKIPPED: the saved table wins wholesale; a divergence with legacy
// leadModel/workerModel options is logged). The file is still read on every
// loadPairs() call: its bytes provide the revision, and a schema-v2 hot
// document still outranks this option (see below). An empty array, a
// non-array value or an array that sanitizes to nothing all mean "not set":
// the file path applies unchanged. `pairs: []` in a hot document is a valid
// empty list (the user deleted every combination).
//
// Hot save (schemaVersion:2, hot:true) is the top-precedence source. It is read
// before options, validated strictly, and fails closed when missing/malformed.
// Legacy documents retain the sanitizing/fallback behavior described above.
//
// Host->panel feed (2026-11-19): index.mjs mirrors the resolved list into
// pairs.js under the plugin's `.generated/` subdirectory
// (window.MAGPIE_FUSION_PAIRS, see renderPairsJs/writePairsJs) after every
// config()/provider.models() refresh, so the panel can render the file side
// it cannot read from its sandbox. `.generated/` is dot-prefixed on purpose:
// magpie's pathsStamp walk (yetone/magpie#7198) skips dot-prefixed
// directories, so feed writes can no longer trip the host restart loop —
// models.mjs's header comment has the full story.
//
// Option precedence (2026-11-18, provider panel): a non-empty plugin option
// leadModel/workerModel overrides a FILE-defined "auto" pair's lead/worker
// (applyOptionOverrides), because the panel writes exactly those two keys and a
// file auto must not silently win over the user's pick. The overridden entry
// gets its name recomputed from the effective lead+worker; its
// contextLimit/outputLimit (which describe the lead) are kept when the lead is
// unchanged and dropped when the lead changes, because a limit derived from
// another model would make the client send more than the new model can take;
// the shadowing is logged. An option value that is not a routable model ref
// (provider/model, group/*, auto/*, or a bare routing-group name/id) is
// ignored with a log line — a hand-edited plugins.json must not 400 every
// request.
//
// 🔴 self-loop: a pair whose lead/worker provider segment is "fusion" would
// route the outbound call straight back into this plugin, so those entries are
// skipped (routes.mjs refuses them again at request time).
//
// Lead failover (2026-11-18; explicit-only 0.22.0): every pair may carry
// optional leadFallbacks (an ordered list of fully-qualified model ids tried
// after the pair's own lead fails with a switchable error) and leadTimeoutMs
// (the per-call fuse for lead calls). There is NO cross-mode derivation: a
// pair without explicit leadFallbacks has exactly one route, its own lead —
// silently dialing another mode's lead turned a one-mode failure into a
// two-mode bill. Sanitizing shares one rule set (sanitizeLeadFallbacks):
// dedupe, drop the pair's own lead, refuse the weave provider segment
// (self-loop), skip ids that are not routable model refs, cap at
// MAX_LEAD_FALLBACKS.
//
// Per-pair context/output limits (2026-11-18, catalog-aware 2026-11-25):
// contextLimit/outputLimit are optional integer overrides for the model entry
// Magpie advertises for that pair (the client budget/compaction uses the
// declared context). Resolution order: the pair's explicit value, then the
// catalog window of the pair's PRIMARY Lead, then the historical defaults
// 200000/8192. Only the primary Lead is reflected — leadFallbacks windows are
// not: the Lead is where the client's whole history lands, while the Worker
// receives briefs and never the client transcript, so the old min(lead, worker)
// rule only under-declared the Lead without protecting any real request.
//
// Lead step budget (2026-11-19): every pair may carry optional maxLeadSteps —
// the per-segment Lead loop budget driveLead burns in coordinator.mjs (worker
// continuation steps do not eat it; a worker report restarts the loop with a
// fresh budget). The E17 deadlock was a pair whose lead burned the whole
// budget inside ONE segment on refusals (mixing orchestration tools with
// client tools), so the budget is a pair field and the engine cache keys on
// it. The default 8 is duplicated in coordinator.mjs as a literal (the
// gateway root must not import plugin constants) — change both together.
//
// Lead route cooldown (2026-11-26, Stage 2 cost guardrail): every pair may
// carry optional leadCooldownMs — how long a lead route that just failed
// switchably (or soft-throttled and was switched away from) is benched before
// the next turn may dial it again. Default 60000, and 0 is a LEGAL value that
// turns the mechanism off entirely (byte-identical pre-cooldown behavior);
// clamp is [0, 600000] — deliberately NOT the leadTimeoutMs 5000 floor, which
// would make "off" unreachable. The resolved value enters engineCacheKey,
// because the coordinator reads it at construction: a live pair edit must
// rebuild the engine or the new value would silently never apply. The map is
// per engine, so one pair never benches another pair's routes.
//
// Lead context aging (2026-11-26, Stage 3): every pair may carry optional
// leadContextBudgetBytes — the byte cap for the serialized Lead request. Over
// budget the coordinator replaces the OLDEST tool_result contents with a
// stable placeholder (Worker reports, error results and the newest 12 results
// are never elided). Default 1000000 (a cost cap, not a model window: both
// supported Leads advertise 1M tokens), 0 = off, clamp [0, 20000000]. 0 is a
// LEGAL value like leadCooldownMs's off switch. The resolved value enters
// engineCacheKey for the same construction-time reason.
//
// Lead tool ceiling (2026-11-19, E17 §j): a pair may carry leadTools — an
// optional string array that NARROWS the Lead's client tool face (mirrors the
// coordinator's existing workerTools ceiling). Write tools and the
// gateway-internal fusion names stay excluded whatever the list says; the five
// fusion tools are appended on top of the face, never part of the ceiling. The
// resolved list also enters engineCacheKey, because the coordinator reads the
// ceiling from engine construction and a change must rebuild the engine. A
// non-array value is refused at resolve time instead of being ignored: a typo
// must not silently widen the face the protocol registered narrow.
//
// Worker tool ceiling (2026-11-19, E17 §k): a pair may carry workerTools — an
// optional string array that NARROWS the Worker's client tool face, wired to
// the coordinator's existing config.workerTools (the same ceiling
// FUSION_GATEWAY_WORKER_TOOLS sets through gateway/worker.mjs). Unlike the
// Lead, the Worker keeps its writes: the ceiling only intersects the client
// tools after the gateway-internal names are removed. The resolved list enters
// engineCacheKey for the same reason as leadTools. 🔴 The pair resolver is
// named resolvePairWorkerTools, not resolveWorkerTools: gateway/worker.mjs
// already exports an env-based resolveWorkerTools (re-exported by
// coordinator.mjs), and a wrong import between the two would resolve to null
// in silence — a dead ceiling.
//
// Model refs: a lead/worker/fallback may be a fully-qualified
// `provider/model` id, a routing-group ref (`group/<id>` / `auto/<model>`), or
// a bare name/id Magpie's GroupFor accepts (e.g. "Opus anywhere",
// "opus-anywhere"). A slash form must have a non-empty segment on both sides
// of the first "/"; bare refs are kept whole. Anything else is refused at
// load so one bad entry can only cost itself: a malformed sibling lead used to
// survive sanitizing and then fail the other pairs' engines at construction.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { fusionError } from "../../src/paths.mjs";

export const PAIRS_DIRNAME = ".magpie-fusion";
export const PAIRS_FILENAME = "pairs.json";
export const PAIRS_ENV = "FUSION_PAIRS_FILE";
/** The file the panel loads as its pair-list feed; host-written, like models.js. */
export const PAIRS_FEED_FILENAME = "pairs.js";
/** The global the feed assigns (see panel.js loadPairsFeed). */
export const PAIRS_FEED_GLOBAL = "MAGPIE_FUSION_PAIRS";
/**
 * The pre-0.22.0 "default lane" id. Migration-only: applyOptionOverrides
 * still shadows a legacy file's `auto` row before normalizePairsList renames
 * it to `fusion`; nothing ever SERVES an id named `auto` any more.
 */
export const LEGACY_AUTO_PAIR_ID = "auto";
/**
 * Lenient id shape for READING legacy files. Writes are stricter: the id must
 * equal its workflow name (validatePairsStrict).
 */
export const PAIR_ID_PATTERN = /^[A-Za-z0-9._-]{1,40}$/;
export const WEAVE_PROVIDER_SEGMENT = "weave";
/** Pre-0.21.0 provider id; still refused as a self-route so old configs cannot loop. */
export const LEGACY_PROVIDER_SEGMENT = "fusion";
const SELF_PROVIDER_SEGMENTS = Object.freeze([WEAVE_PROVIDER_SEGMENT, LEGACY_PROVIDER_SEGMENT]);
/** Catalog provider prefixes Magpie gives routing-group entries. */
export const ROUTING_GROUP_PROVIDERS = Object.freeze(["group", "auto"]);
/** At most this many fallback leads after the pair's own lead. */
export const MAX_LEAD_FALLBACKS = 4;
/** The lead-call fuse defaults to 180 s: 120 s would cut healthy slow reasoners mid-turn. */
export const DEFAULT_LEAD_TIMEOUT_MS = 180_000;
export const MIN_LEAD_TIMEOUT_MS = 5_000;
export const MAX_LEAD_TIMEOUT_MS = 600_000;
/**
 * The per-segment Lead step budget. 🔴 Same value, TWO layers: this constant
 * and coordinator.mjs's clampLeadSteps default (the gateway root must not
 * import plugin constants). Change both together.
 */
export const DEFAULT_MAX_LEAD_STEPS = 8;
export const MIN_MAX_LEAD_STEPS = 1;
export const MAX_MAX_LEAD_STEPS = 64;
/**
 * Lead route cooldown (2026-11-26): the default 60 s bench after a switchable
 * failure; 0 = off; clamp [0, 600000]. 🔴 Same default, TWO layers: this
 * constant and coordinator.mjs's clampLeadCooldownMs default (the gateway root
 * must not import plugin constants). Change both together.
 */
export const DEFAULT_LEAD_COOLDOWN_MS = 60_000;
export const MIN_LEAD_COOLDOWN_MS = 0;
export const MAX_LEAD_COOLDOWN_MS = 600_000;
/**
 * Lead context budget (2026-11-26, Stage 3): a COST cap on the serialized Lead
 * request (not a model window — both supported Leads advertise 1M tokens).
 * 0 = off; clamp [0, 20000000]. 🔴 Same default, TWO layers: this constant and
 * coordinator.mjs's clampLeadContextBudgetBytes default (the gateway root must
 * not import plugin constants). Change both together.
 */
export const DEFAULT_LEAD_CONTEXT_BUDGET_BYTES = 1_000_000;
export const MIN_LEAD_CONTEXT_BUDGET_BYTES = 0;
export const MAX_LEAD_CONTEXT_BUDGET_BYTES = 20_000_000;
/** Advertised model limits: the historical AUTO_MODEL values are the defaults. */
export const DEFAULT_CONTEXT_LIMIT = 200_000;
export const MIN_CONTEXT_LIMIT = 8_000;
export const MAX_CONTEXT_LIMIT = 4_000_000;
export const DEFAULT_OUTPUT_LIMIT = 8_192;
export const MIN_OUTPUT_LIMIT = 256;
export const MAX_OUTPUT_LIMIT = 65_536;
/** Schema-v2 makes the file authoritative for hot save, even when options.pairs is non-empty. */
export const HOT_SCHEMA_VERSION = 2;
export const EMPTY_PAIRS_REVISION = crypto.createHash("sha256").update("").digest("hex");
export const PAIRS_LOCK_STALE_MS = 30_000;

// Workflows (0.15): one pair row selects Fusion, Swarm or Advisor. Existing
// rows without a workflow field are Fusion and byte-compatible with 0.13.
export const WORKFLOWS = Object.freeze(["fusion", "swarm", "advisor"]);
export const DEFAULT_WORKFLOW = "fusion";
export const WORKFLOW_DISPLAY_NAMES = Object.freeze({ fusion: "Fusion", swarm: "Swarm", advisor: "Advisor" });

// Small per-workflow option schema. Each coordinator also has its own clamp;
// these ranges document the public configuration surface and let validation
// report clamping. Unknown keys are ignored (and logged) so an option added
// for another workflow never leaks into the wrong coordinator.
export const WORKFLOW_OPTION_SPECS = Object.freeze({
  fusion: Object.freeze({
    maxVerifierSteps: Object.freeze({ kind: "int", min: 1, max: 64 }),
  }),
  swarm: Object.freeze({
    maxWorkers: Object.freeze({ kind: "int", min: 1, max: 4 }),
    verifierMode: Object.freeze({ kind: "enum", values: Object.freeze(["auto", "off"]) }),
    verifierModel: Object.freeze({ kind: "model" }),
    maxWorkerSteps: Object.freeze({ kind: "int", min: 1, max: 150 }),
    maxReverify: Object.freeze({ kind: "int", min: 0, max: 5 }),
    maxReworkRounds: Object.freeze({ kind: "int", min: 0, max: 10 }),
    maxCoordinatorSteps: Object.freeze({ kind: "int", min: 1, max: 200 }),
  }),
  advisor: Object.freeze({
    mode: Object.freeze({ kind: "enum", values: Object.freeze(["on_demand", "proactive"]) }),
    reviewEverySteps: Object.freeze({ kind: "int", min: 1, max: 50 }),
    autoOnFailures: Object.freeze({ kind: "int", min: 0, max: 10 }),
    maxConsultations: Object.freeze({ kind: "int", min: 0, max: 999 }),
    advisorTimeoutMs: Object.freeze({ kind: "int", min: 10000, max: 600000 }),
    maxAdviceChars: Object.freeze({ kind: "int", min: 500, max: 20000 }),
    maxSnapshotChars: Object.freeze({ kind: "int", min: 20000, max: 500000 }),
    maxDeliveryReviews: Object.freeze({ kind: "int", min: 0, max: 5 }),
    maxMainSteps: Object.freeze({ kind: "int", min: 1, max: 200 }),
  }),
});

/** The plugin's data directory under `home`: ~/.magpie-fusion. */
export function fusionDataDir(home) {
  return path.join(home, PAIRS_DIRNAME);
}

/** ~/.magpie-fusion/pairs.json (USERPROFILE first, then os.homedir()). */
export function defaultPairsFile(env = process.env) {
  const home = String(env?.USERPROFILE ?? "").trim() || os.homedir();
  return path.join(fusionDataDir(home), PAIRS_FILENAME);
}

/** Explicit `file` wins, then FUSION_PAIRS_FILE (resolved), then the default. */
export function resolvePairsFile({ file, env = process.env } = {}) {
  const fromArg = typeof file === "string" ? file.trim() : "";
  if (fromArg) return path.resolve(fromArg);
  const fromEnv = String(env?.[PAIRS_ENV] ?? "").trim();
  if (fromEnv) return path.resolve(fromEnv);
  return defaultPairsFile(env);
}

/** SHA-256 of the exact bytes on disk; a missing file has the empty-byte sentinel. */
export function pairsRevision(bytes) {
  return crypto.createHash("sha256").update(bytes ?? "").digest("hex");
}

function readPairBytesWith(fsImpl, target) {
  try {
    return fsImpl.readFileSync(target);
  } catch (err) {
    if (err?.code === "ENOENT") return Buffer.alloc(0);
    throw err;
  }
}

export function readPairsBytes(file) {
  const target = path.resolve(file);
  try {
    return { bytes: fs.readFileSync(target), exists: true, file: target };
  } catch (err) {
    if (err?.code === "ENOENT") return { bytes: Buffer.alloc(0), exists: false, file: target };
    throw err;
  }
}

/** Per-fsImpl revision cache keyed by resolved path: { stamp, revision, checkedAt }. */
const revisionCaches = new WeakMap();

/**
 * How long an unchanged stat tuple is trusted before the bytes are re-read and
 * re-hashed. Windows can keep the same coarse stat tuple across a same-size
 * in-place write, so without this periodic revalidation the cached revision
 * would never change. Worst-case staleness is one window (1 s); steady-state
 * cost is one statSync per call plus one readFileSync per window per file.
 */
export const PAIRS_REVISION_REVALIDATE_MS = 1000;

/**
 * The stat identity tuple: a same-size in-place write changes mtimeMs/ctimeMs;
 * an atomic rename (temp file -> target) changes ino/ctime; Windows ino can be
 * 0 on some volumes so it is one component of the tuple, never the sole key.
 * Node reports sub-millisecond mtimeMs/ctimeMs on NTFS and ext4; birthtimeMs is
 * carried as belt-and-braces for coarse-clock filesystems.
 */
function revisionStamp(stat) {
  return `${stat.mtimeMs}\n${stat.ctimeMs}\n${stat.birthtimeMs}\n${stat.size}\n${stat.ino}\n${stat.dev}`;
}

function revisionCacheFor(fsImpl) {
  if (!fsImpl || (typeof fsImpl !== "object" && typeof fsImpl !== "function")) return null;
  let cache = revisionCaches.get(fsImpl);
  if (!cache) {
    cache = new Map();
    revisionCaches.set(fsImpl, cache);
  }
  return cache;
}

/**
 * SHA-256 revision of the pairs file, stat-gated with periodic revalidation:
 * every call still stats the path, and the file bytes are read and hashed
 * immediately when the stat tuple changes. When the tuple is unchanged the
 * cached revision is returned until revalidateMs has elapsed since the last
 * content confirmation (checkedAt), at which point the bytes are re-read and
 * re-hashed anyway so a same-size in-place write hidden behind an identical
 * stat tuple is discovered within one window. Signatures and the missing-file
 * (empty-byte) behavior are unchanged; fsImpl and now are optional test seams
 * defaulting to node:fs and Date.now.
 */
export function readPairsRevision(file, { fsImpl = fs, now = () => Date.now(), revalidateMs = PAIRS_REVISION_REVALIDATE_MS } = {}) {
  const target = path.resolve(file);
  const cache = revisionCacheFor(fsImpl);
  if (!cache || typeof fsImpl?.statSync !== "function") {
    return pairsRevision(readPairBytesWith(fsImpl, target));
  }
  let stamp = null;
  try {
    const stat = fsImpl.statSync(target);
    if (!stat || (typeof stat.isFile === "function" && !stat.isFile())) {
      // Directory or special file: let the historical read path surface its error.
      cache.delete(target);
      return pairsRevision(readPairBytesWith(fsImpl, target));
    }
    stamp = revisionStamp(stat);
    const hit = cache.get(target);
    if (hit && hit.stamp === stamp && now() - hit.checkedAt < revalidateMs) return hit.revision;
  } catch (err) {
    if (err?.code === "ENOENT") {
      cache.delete(target);
      return pairsRevision(Buffer.alloc(0));
    }
    // Stat failed for another reason: fall back to the direct read so the
    // historical success/error behavior is preserved.
    cache.delete(target);
    return pairsRevision(readPairBytesWith(fsImpl, target));
  }
  let bytes;
  try {
    bytes = fsImpl.readFileSync(target);
  } catch (err) {
    cache.delete(target);
    if (err?.code === "ENOENT") return pairsRevision(Buffer.alloc(0));
    throw err;
  }
  const revision = pairsRevision(bytes);
  cache.set(target, { stamp, revision, checkedAt: now() });
  return revision;
}

/**
 * Same-directory unique temp file, write + fsync + close, then rename over the
 * target. The caller owns serialization (see withPairsLock); this helper never
 * exposes a partially written target.
 */
export function atomicWriteFileSync(file, content) {
  const target = path.resolve(file);
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(target)}.tmp-${process.pid}-${crypto.randomBytes(8).toString("hex")}`);
  let fd;
  try {
    fd = fs.openSync(tmp, "wx");
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, target);
    return target;
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Preserve the original write/rename error.
      }
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      // The rename may already have consumed it.
    }
    throw err;
  }
}

export function writePairsDocumentAtomic(file, document) {
  const bytes = Buffer.from(`${JSON.stringify(document, null, 2)}\n`, "utf8");
  atomicWriteFileSync(file, bytes);
  return { file: path.resolve(file), bytes, revision: pairsRevision(bytes) };
}

export function pairsLockFile(file) {
  return `${path.resolve(file)}.lock`;
}

/**
 * Shared cooperative lock for the service and CLI. A dead owner's lock is
 * recovered after 30 seconds. Manual/non-cooperating edits are protected only
 * by the caller's revision comparison, not by this lock.
 *
 * The sync (CLI) and async (control service) variants share ONE protocol
 * implementation (createPairsLockSession): wx create, owner token, stale
 * recovery with the .recovery sentinel, PAIRS_LOCK_BUSY on timeout. The only
 * difference is the WAIT between retries: withPairsLock busy-waits with
 * Atomics.wait (fine for the one-shot CLI), while withPairsLockAsync waits on
 * a timer and never blocks the host's event loop (measured 2026-12-21: the
 * sync wait froze the loop ~1.9 s of a 2 s foreign hold, on Node and Bun
 * alike — and Magpie runs every plugin in one Bun process, so a panel save
 * behind a slow CLI used to freeze every other plugin's streams).
 */
const PAIRS_LOCK_STEP_RETRY = 0;
const PAIRS_LOCK_STEP_WAIT = 1;

function createPairsLockSession(file, { owner, staleMs = PAIRS_LOCK_STALE_MS, timeoutMs = 5_000 } = {}) {
  const target = path.resolve(file);
  const lock = pairsLockFile(target);
  const recovery = `${lock}.recovery`;
  const token = typeof owner === "string" && owner ? owner : crypto.randomBytes(16).toString("hex");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  const releaseOwned = (filePath, ownerToken) => {
    try {
      const current = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (current.token === ownerToken) fs.unlinkSync(filePath);
    } catch {
      // Another cooperating writer may already have recovered/replaced it.
    }
  };
  const busyError = () => {
    const error = new Error(`pairs lock busy: ${lock}`);
    error.code = "PAIRS_LOCK_BUSY";
    return error;
  };
  const recoverStale = () => {
    let fd;
    try {
      fd = fs.openSync(recovery, "wx");
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      // A crash between creating and releasing .recovery orphans the sentinel,
      // and every later stale recovery would hit this EEXIST forever
      // (PAIRS_LOCK_BUSY until manual cleanup). Recover the orphan with the
      // same stat -> revalidate -> unlink pattern the stale main lock gets
      // below. INVARIANT: main-lock mutual exclusion NEVER depends on
      // .recovery — the sentinel only serializes the stale-recovery action,
      // and the main lock itself is always acquired atomically via wx — so
      // the worst possible race here (two waiters both acting on the orphan)
      // costs a transient recovery-serialization delay, never main-lock
      // breakage.
      try {
        if (Date.now() - fs.statSync(recovery).mtimeMs >= staleMs) {
          // Revalidate right before the unlink: another waiter may have
          // recovered this same orphan a moment ago and recreated .recovery
          // with a fresh mtime; a live holder's sentinel must survive.
          if (Date.now() - fs.statSync(recovery).mtimeMs >= staleMs) fs.unlinkSync(recovery);
        }
      } catch (probeErr) {
        // ENOENT covers both stats (the orphan is already gone) and the
        // unlink itself (two waiters raced the orphan unlink; the loser's
        // is a no-op).
        if (probeErr?.code !== "ENOENT") throw probeErr;
      }
      // One retry of the exclusive acquire; a second EEXIST means a live
      // holder owns the slot — the caller's busy/backoff path takes over.
      try {
        fd = fs.openSync(recovery, "wx");
      } catch (retryErr) {
        if (retryErr?.code === "EEXIST") return false;
        throw retryErr;
      }
    }
    const recoveryToken = `${token}:recovery`;
    try {
      fs.writeFileSync(fd, JSON.stringify({ token: recoveryToken, pid: process.pid, createdAt: Date.now() }));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      // Revalidate while holding the sole recovery slot. A waiter that saw the
      // old stale stat cannot unlink a fresh lock acquired by another waiter.
      const currentAge = Date.now() - fs.statSync(lock).mtimeMs;
      if (currentAge >= staleMs) fs.unlinkSync(lock);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    } finally {
      releaseOwned(recovery, recoveryToken);
    }
    return true;
  };
  // One loop iteration minus the retry wait. Returns the held lock, or
  // PAIRS_LOCK_STEP_RETRY (retry immediately) / PAIRS_LOCK_STEP_WAIT (retry
  // after retryMs). Throws PAIRS_LOCK_BUSY at the deadline.
  const step = () => {
    let fd;
    try {
      fd = fs.openSync(lock, "wx");
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      try {
        const age = Date.now() - fs.statSync(lock).mtimeMs;
        if (age >= staleMs) {
          if (recoverStale()) return PAIRS_LOCK_STEP_RETRY;
          if (Date.now() >= deadline) throw busyError();
          return PAIRS_LOCK_STEP_WAIT;
        }
      } catch (statErr) {
        if (statErr?.code === "ENOENT") return PAIRS_LOCK_STEP_RETRY;
        throw statErr;
      }
      if (Date.now() >= deadline) throw busyError();
      return PAIRS_LOCK_STEP_WAIT;
    }
    try {
      fs.writeFileSync(fd, JSON.stringify({ token, pid: process.pid, createdAt: Date.now() }));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return { token, target, release: () => releaseOwned(lock, token) };
  };
  return { step };
}

export function withPairsLock(file, fn, { owner, staleMs = PAIRS_LOCK_STALE_MS, timeoutMs = 5_000, retryMs = 25 } = {}) {
  const session = createPairsLockSession(file, { owner, staleMs, timeoutMs });
  for (;;) {
    const outcome = session.step();
    if (outcome === PAIRS_LOCK_STEP_RETRY) continue;
    if (outcome === PAIRS_LOCK_STEP_WAIT) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, retryMs);
      continue;
    }
    try {
      return fn(outcome.token, outcome.target);
    } finally {
      outcome.release();
    }
  }
}

/**
 * The same lock as withPairsLock for async callers (the control service's
 * save/reset paths): waiting never blocks the event loop. fn may be sync or
 * async; its value (or rejection) is awaited inside the held lock.
 */
export async function withPairsLockAsync(file, fn, { owner, staleMs = PAIRS_LOCK_STALE_MS, timeoutMs = 5_000, retryMs = 25 } = {}) {
  const session = createPairsLockSession(file, { owner, staleMs, timeoutMs });
  for (;;) {
    const outcome = session.step();
    if (outcome === PAIRS_LOCK_STEP_RETRY) continue;
    if (outcome === PAIRS_LOCK_STEP_WAIT) {
      await new Promise((resolve) => setTimeout(resolve, retryMs));
      continue;
    }
    try {
      return await fn(outcome.token, outcome.target);
    } finally {
      outcome.release();
    }
  }
}

/**
 * The default feed destination: pairs.js inside the plugin folder's
 * `.generated/` subdirectory — beside panel.html for serving purposes, but
 * under a dot-prefixed directory the pathsStamp walk never descends into
 * (yetone/magpie#7198; see models.mjs for the full story). 🔴 NOT
 * input.directory — that is magpie's SETTINGS directory, the trap models.mjs
 * documents. fileURLToPath keeps Windows paths intact; new URL alone hands fs
 * a file: URL.
 */
export function defaultPairsFeedFile() {
  return fileURLToPath(new URL(`./.generated/${PAIRS_FEED_FILENAME}`, import.meta.url));
}

/**
 * The exact feed content. No timestamps: identical pairs produce identical
 * bytes, which is what makes the "unchanged -> no rewrite" rule possible.
 */
export function renderPairsJs(pairs) {
  const entries = Array.isArray(pairs) ? pairs : [];
  return `// Generated by the Weave plugin (gateway/plugin/pairs.mjs). Do not edit.\nwindow.${PAIRS_FEED_GLOBAL} = ${JSON.stringify(entries)};\n`;
}

/**
 * Atomic write, the writeModelsFile pattern: a sibling temp file, then rename
 * over the target; a panel reading mid-write sees either the old file or the
 * new one. Identical content is skipped (a live worktree file must not churn
 * git status and mtime). 🔴 Unlike writeModelsFile this NEVER throws: the feed
 * is a convenience channel for the panel, never a request-path obligation — a
 * failure is one log line and { changed: false }.
 */
export function writePairsJs(pairs, file = defaultPairsFeedFile(), { fsImpl = fs, log } = {}) {
  const emit = typeof log === "function" ? log : () => {};
  const target = path.resolve(file);
  const content = renderPairsJs(pairs);
  try {
    try {
      if (fsImpl.readFileSync(target, "utf8") === content) return { changed: false, file: target };
    } catch {
      // Missing or unreadable: write it.
    }
    const dir = path.dirname(target);
    fsImpl.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.${path.basename(target)}.tmp-${process.pid}-${Date.now().toString(36)}`);
    try {
      fsImpl.writeFileSync(tmp, content, "utf8");
      fsImpl.renameSync(tmp, target);
    } catch (err) {
      try {
        fsImpl.unlinkSync(tmp);
      } catch {
        // The rename may already have consumed it.
      }
      throw err;
    }
    return { changed: true, file: target };
  } catch (err) {
    emit(`pairs: 组合 feed 写入失败（${err?.message ?? err}）`);
    return { changed: false, file: target };
  }
}

/**
 * The provider segment of a model id: text before the first "/". An id without
 * a slash is its own segment, so "weave" alone is refused like "weave/auto".
 */
export function providerSegment(modelId) {
  const raw = String(modelId ?? "").trim();
  const cut = raw.indexOf("/");
  return cut > 0 ? raw.slice(0, cut).trim() : raw;
}

/** "dumate/kimi-k31" -> "kimi-k31"; used for a default pair name. */
export function pairShortName(modelId) {
  const raw = String(modelId ?? "").trim();
  const cut = raw.indexOf("/");
  return cut >= 0 ? raw.slice(cut + 1).trim() : raw;
}

/**
 * True when the id is `provider/model` shaped: both sides of the FIRST "/" are
 * non-empty after trimming ("kimi-k31" and "dumate/" are not). Routes.mjs
 * refuses anything else at construction time; checking here too keeps one bad
 * file entry from costing any pair but itself.
 */
export function isQualifiedModelId(modelId) {
  const raw = String(modelId ?? "").trim();
  const cut = raw.indexOf("/");
  if (cut <= 0) return false;
  return raw.slice(0, cut).trim() !== "" && raw.slice(cut + 1).trim() !== "";
}

/**
 * True for every model reference Magpie can route: a qualified
 * `provider/model` id or a bare routing-group name/id (no "/"). Malformed
 * slash forms ("dumate/", "/x") still fail.
 */
export function isRoutableModelId(modelId) {
  if (typeof modelId !== "string") return false;
  const raw = modelId.trim();
  if (!raw) return false;
  if (!raw.includes("/")) return true;
  return isQualifiedModelId(raw);
}

/** True for `group/<id>` and `auto/<model>` catalog refs (effort suffix allowed). */
export function isRoutingGroupRef(modelId) {
  if (typeof modelId !== "string") return false;
  const raw = modelId.trim();
  const cut = raw.indexOf("/");
  if (cut <= 0 || cut === raw.length - 1) return false;
  return ROUTING_GROUP_PROVIDERS.includes(raw.slice(0, cut).trim().toLowerCase());
}

// Magpie's askedAt() strips a trailing Claude [1m] mark, then a known
// :<effort> level before it. "off" is accepted there as a spelling of "none".
const EFFORT_SUFFIX_PATTERN = /:(none|minimal|low|medium|high|xhigh|max|off)$/i;

/**
 * The catalog lookup key for a routing-group ref or bare alias: a trailing
 * "[1m]" mark and an effort level before it are removed, matching Magpie's
 * request parser. Plain strings without a suffix are returned trimmed.
 */
export function stripRoutingGroupRefSuffix(ref) {
  let value = typeof ref === "string" ? ref.trim() : "";
  if (!value) return "";
  if (value.endsWith("[1m]")) value = value.slice(0, -4).trim();
  return value.replace(EFFORT_SUFFIX_PATTERN, "").trim();
}

/** Lowercase ASCII slug: non-alphanumerics collapse to "-", edges trimmed. */
function groupSlug(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * True when a ref routes back to this plugin's provider: a "weave/..."
 * provider segment (or the pre-0.21.0 legacy "fusion/..."), or the bare
 * provider name (including a bare ref carrying the :<effort>/[1m] suffix
 * Magpie strips before provider lookup).
 */
export function isWeaveSelfRef(modelId) {
  if (typeof modelId !== "string") return false;
  const raw = modelId.trim();
  if (!raw) return false;
  if (raw.includes("/")) return SELF_PROVIDER_SEGMENTS.includes(providerSegment(raw).toLowerCase());
  return SELF_PROVIDER_SEGMENTS.includes(stripRoutingGroupRefSuffix(raw).toLowerCase());
}

/**
 * A requested model id as the mode key: trimmed, with one leading "weave/"
 * provider prefix (or the pre-0.21.0 legacy "fusion/" prefix) stripped. No
 * suffix stripping here on purpose: Magpie removes :<effort> and [1m] marks
 * before the plugin ever sees the id (measured 2026-12-21), so normalizePairId
 * must not invent a second stripper. The retired pre-0.22.0 "auto" call id is
 * NOT aliased to fusion: it refuses as unknown, so a stale client gets an
 * actionable error instead of a silent redirect (0.22.0 decision).
 */
export function normalizePairId(modelId) {
  const raw = String(modelId ?? "").trim();
  return raw.replace(/^(?:weave|fusion)\//i, "").trim();
}

/**
 * The rule set for an explicit fallback list: trim, drop empty and non-string
 * entries, dedupe (first wins), drop the pair's own lead, refuse the weave
 * provider segment (self-loop), skip ids that are not routable model refs, cap
 * at MAX_LEAD_FALLBACKS.
 * Returns the sanitized list; an empty result means "no fallback routes".
 */
export function sanitizeLeadFallbacks(rawList, ownLead, { log } = {}) {
  const emit = typeof log === "function" ? log : () => {};
  const own = String(ownLead ?? "").trim();
  const seen = new Set();
  const out = [];
  let capped = 0;
  for (const entry of Array.isArray(rawList) ? rawList : []) {
    if (typeof entry !== "string") continue;
    const id = entry.trim();
    if (!id) continue;
    if (seen.has(id)) continue;
    if (id === own) {
      emit(`pairs: fallback ${id} 是本组合自己的 lead，已跳过`);
      continue;
    }
    if (isWeaveSelfRef(id)) {
      emit(`pairs: fallback ${id} 指向 weave 自身，已跳过`);
      continue;
    }
    if (!isRoutableModelId(id)) {
      emit(`pairs: fallback ${id} 不是 provider/model 或路由组名形式，已跳过`);
      continue;
    }
    if (out.length >= MAX_LEAD_FALLBACKS) {
      capped += 1;
      continue;
    }
    seen.add(id);
    out.push(id);
  }
  if (capped > 0) emit(`pairs: fallback 超过 ${MAX_LEAD_FALLBACKS} 条，其余 ${capped} 条已忽略`);
  return out;
}

/**
 * leadTimeoutMs as an integer clamped into [MIN, MAX]; null when the value is
 * absent or not a number (the caller then applies DEFAULT_LEAD_TIMEOUT_MS).
 * Numbers and numeric strings are both accepted (CLI flags arrive as strings).
 */
export function normalizeLeadTimeoutMs(value) {
  const numeric = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value.trim()) : NaN;
  if (!Number.isFinite(numeric)) return null;
  const clamped = Math.min(MAX_LEAD_TIMEOUT_MS, Math.max(MIN_LEAD_TIMEOUT_MS, Math.round(numeric)));
  return clamped;
}

/**
 * maxLeadSteps as an integer clamped into [1, 64]; null when the value is
 * absent or not a number (the caller then applies DEFAULT_MAX_LEAD_STEPS —
 * the same 8 coordinator.mjs defaults to on its own side of the layer split).
 * Numbers and numeric strings are both accepted (CLI flags arrive as strings).
 */
export function normalizeMaxLeadSteps(value) {
  const numeric = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value.trim()) : NaN;
  if (!Number.isFinite(numeric)) return null;
  return Math.min(MAX_MAX_LEAD_STEPS, Math.max(MIN_MAX_LEAD_STEPS, Math.round(numeric)));
}

/**
 * leadCooldownMs as an integer clamped into [0, 600000]; null when the value is
 * absent or not a number (the caller then applies DEFAULT_LEAD_COOLDOWN_MS).
 * 0 is a LEGAL value meaning "cooldown off" — do not copy the leadTimeoutMs
 * 5000 floor here, it would silently turn the off switch into a 5 s bench.
 * Numbers and numeric strings are both accepted (CLI flags arrive as strings).
 */
export function normalizeLeadCooldownMs(value) {
  const numeric = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value.trim()) : NaN;
  if (!Number.isFinite(numeric)) return null;
  return Math.min(MAX_LEAD_COOLDOWN_MS, Math.max(MIN_LEAD_COOLDOWN_MS, Math.round(numeric)));
}

/**
 * leadContextBudgetBytes as an integer clamped into [0, 20000000]; null when
 * the value is absent or not a number (the caller then applies
 * DEFAULT_LEAD_CONTEXT_BUDGET_BYTES). 0 is a LEGAL value meaning "aging off" —
 * do not copy the leadTimeoutMs 5000 floor here. Numbers and numeric strings
 * are both accepted (CLI flags arrive as strings).
 */
export function normalizeLeadContextBudgetBytes(value) {
  const numeric = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value.trim()) : NaN;
  if (!Number.isFinite(numeric)) return null;
  return Math.min(MAX_LEAD_CONTEXT_BUDGET_BYTES, Math.max(MIN_LEAD_CONTEXT_BUDGET_BYTES, Math.round(numeric)));
}

/**
 * One integer clamp shared by contextLimit/outputLimit: numbers and numeric
 * strings both work (CLI flags arrive as strings); null when the value is not
 * a number, so callers can fall back to the default.
 */
function normalizeLimit(value, min, max) {
  const numeric = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value.trim()) : NaN;
  if (!Number.isFinite(numeric)) return null;
  return Math.min(max, Math.max(min, Math.round(numeric)));
}

/** contextLimit clamped into [8000, 4000000]; null when absent/not a number. */
export function normalizeContextLimit(value) {
  return normalizeLimit(value, MIN_CONTEXT_LIMIT, MAX_CONTEXT_LIMIT);
}

/** outputLimit clamped into [256, 65536]; null when absent/not a number. */
export function normalizeOutputLimit(value) {
  return normalizeLimit(value, MIN_OUTPUT_LIMIT, MAX_OUTPUT_LIMIT);
}

/**
 * Normalize a workflow name. Missing/empty resolves to fusion; anything else
 * that is not an enum member also falls back to fusion with a log line (used
 * by lenient paths like resolveWorkflow on hand-built pairs).
 */
export function normalizeWorkflow(raw, { log } = {}) {
  const emit = typeof log === "function" ? log : () => {};
  if (raw === undefined || raw === null) return DEFAULT_WORKFLOW;
  if (typeof raw !== "string") {
    emit(`pairs: workflow ${JSON.stringify(raw ?? null)} 不合法，按 ${DEFAULT_WORKFLOW} 处理`);
    return DEFAULT_WORKFLOW;
  }
  const value = raw.trim();
  if (!value) return DEFAULT_WORKFLOW;
  if (WORKFLOWS.includes(value)) return value;
  emit(`pairs: workflow ${JSON.stringify(raw)} 不合法（只支持 ${WORKFLOWS.join("/")}），按 ${DEFAULT_WORKFLOW} 处理`);
  return DEFAULT_WORKFLOW;
}

/**
 * Normalize workflowOptions for one workflow: keep only the workflow's known
 * keys, clamp integers into their documented range, validate enum strings and
 * verifierModel ids, and log/ignore anything invalid. Returns a fresh plain
 * object with only the keys the caller actually supplied (defaults are the
 * coordinators' job, so an empty object and an absent field behave the same).
 * Numbers and numeric strings are both accepted (panel/CLI fields arrive as
 * strings).
 */
export function normalizeWorkflowOptions(workflow, raw, { log } = {}) {
  const emit = typeof log === "function" ? log : () => {};
  const wf = WORKFLOWS.includes(workflow) ? workflow : DEFAULT_WORKFLOW;
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    emit(`pairs: ${wf} workflowOptions 必须是对象，已忽略`);
    return {};
  }
  const spec = WORKFLOW_OPTION_SPECS[wf];
  const out = {};
  for (const key of Object.keys(raw)) {
    if (!Object.prototype.hasOwnProperty.call(spec, key)) {
      emit(`pairs: ${wf} workflowOptions 忽略未知字段 ${key}`);
      continue;
    }
    const field = spec[key];
    const value = raw[key];
    if (value === undefined || value === null) continue;
    if (field.kind === "int") {
      const numeric = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value.trim()) : NaN;
      if (!Number.isFinite(numeric)) {
        emit(`pairs: ${wf} workflowOptions.${key} 不是数字，已忽略`);
        continue;
      }
      const clamped = Math.min(field.max, Math.max(field.min, Math.round(numeric)));
      if (clamped !== numeric) emit(`pairs: ${wf} workflowOptions.${key} ${numeric} 已钳制到 ${clamped}`);
      out[key] = clamped;
    } else if (field.kind === "enum") {
      const candidate = typeof value === "string" ? value.trim() : "";
      if (!field.values.includes(candidate)) {
        emit(`pairs: ${wf} workflowOptions.${key} 必须是 ${field.values.join("/")}，已忽略`);
        continue;
      }
      out[key] = candidate;
    } else if (field.kind === "model") {
      const candidate = typeof value === "string" ? value.trim() : "";
      if (!candidate) continue;
      if (!isRoutableModelId(candidate)) {
        emit(`pairs: ${wf} workflowOptions.${key} ${candidate} 不是 provider/model 或路由组名形式，已忽略`);
        continue;
      }
      if (isWeaveSelfRef(candidate)) {
        emit(`pairs: ${wf} workflowOptions.${key} 不能指向 weave 自身，已忽略`);
        continue;
      }
      out[key] = candidate;
    }
  }
  return out;
}

/** Effective workflow for a pair (invalid or absent -> fusion). */
export function resolveWorkflow(pair) {
  const raw = typeof pair?.workflow === "string" ? pair.workflow.trim() : "";
  return WORKFLOWS.includes(raw) ? raw : DEFAULT_WORKFLOW;
}

/** Effective normalized workflowOptions for a pair's workflow. */
export function resolveWorkflowOptions(pair) {
  return normalizeWorkflowOptions(resolveWorkflow(pair), pair?.workflowOptions);
}

/**
 * The optional Swarm verifier model override (a routable model ref), trimmed,
 * or "" (fall back to the pair's worker route). Non-swarm pairs have no such
 * option (normalizeWorkflowOptions drops it).
 */
export function resolveVerifierModel(pair) {
  if (resolveWorkflow(pair) !== "swarm") return "";
  const options = resolveWorkflowOptions(pair);
  return typeof options.verifierModel === "string" ? options.verifierModel : "";
}

function routingGroupEntryForBareId(catalog, modelId) {
  const lower = modelId.toLowerCase();
  const slug = groupSlug(modelId);
  const groups = catalog.filter((entry) => entry && isRoutingGroupRef(entry.id));
  if (!groups.length) return undefined;
  const tiers = [
    (entry) => String(entry.model ?? "").trim().toLowerCase() === lower,
    (entry) => {
      const modelSlug = groupSlug(entry.model);
      return Boolean(modelSlug) && (slug === modelSlug || lower === `auto-${modelSlug}`);
    },
    (entry) => String(entry.name ?? "").trim().toLowerCase() === lower,
    (entry) => {
      const nameSlug = groupSlug(entry.name);
      return Boolean(nameSlug) && slug === nameSlug;
    },
  ];
  for (const matches of tiers) {
    const hits = groups.filter(matches);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) return undefined;
  }
  return undefined;
}

/**
 * The catalog entry for one model reference. Exact catalog id first;
 * routing-group refs also match after stripping :<effort>/[1m]; bare names
 * match routing-group entries by id/model, slug/auto-slug, display name, then
 * name slug (an ambiguous tier yields undefined, like Magpie's GroupFor).
 */
export function catalogEntryFor(catalog, modelId) {
  if (!Array.isArray(catalog)) return undefined;
  const id = typeof modelId === "string" ? modelId.trim() : "";
  if (!id) return undefined;
  const exact = catalog.find((entry) => entry && entry.id === id);
  if (exact) return exact;
  if (isRoutingGroupRef(id)) {
    const base = stripRoutingGroupRefSuffix(id);
    if (!base) return undefined;
    return catalog.find((entry) => entry && entry.id === base);
  }
  if (id.includes("/")) return undefined;
  const base = stripRoutingGroupRefSuffix(id);
  return base ? routingGroupEntryForBareId(catalog, base) : undefined;
}

/**
 * The advertised context limit, in three steps: the pair's explicit
 * contextLimit, then the catalog window of the pair's primary Lead (only —
 * leadFallbacks are not reflected), then DEFAULT_CONTEXT_LIMIT. The catalog
 * value must be a POSITIVE finite number to count; it is clamped like an
 * explicit one.
 */
export function resolveContextLimit(pair, { catalog } = {}) {
  const explicit = normalizeContextLimit(pair?.contextLimit);
  if (explicit !== null) return explicit;
  const window = Number(catalogEntryFor(catalog, pair?.lead)?.context);
  if (Number.isFinite(window) && window > 0) return normalizeContextLimit(window);
  return DEFAULT_CONTEXT_LIMIT;
}

/** The advertised output limit: same three steps, clamped [256, 65536]. */
export function resolveOutputLimit(pair, { catalog } = {}) {
  const explicit = normalizeOutputLimit(pair?.outputLimit);
  if (explicit !== null) return explicit;
  const window = Number(catalogEntryFor(catalog, pair?.lead)?.output);
  if (Number.isFinite(window) && window > 0) return normalizeOutputLimit(window);
  return DEFAULT_OUTPUT_LIMIT;
}

/**
 * The advertised maxContext for a pair: the PRIMARY Lead's catalog maxContext
 * only when it is a positive finite number GREATER than the pair's resolved
 * context limit (pairs.mjs resolveContextLimit), clamped into the context
 * range. 0 (omitted from the model entry) otherwise — including when clamping
 * brings it back to or below the context limit.
 */
export function resolveMaxContext(pair, { catalog } = {}) {
  const raw = Number(catalogEntryFor(catalog, pair?.lead)?.maxContext);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  const context = resolveContextLimit(pair, { catalog });
  if (raw <= context) return 0;
  const clamped = normalizeContextLimit(raw);
  if (clamped === null || clamped <= context) return 0;
  return clamped;
}

/** True when the catalog entry for `modelId` lists an input modality. */
function catalogInputHas(catalog, modelId, modality) {
  const input = catalogEntryFor(catalog, modelId)?.input;
  return Array.isArray(input) && input.includes(modality);
}

/**
 * Whether the client's image blocks are forwarded from the Lead path to the
 * Worker: true only when the pair's PRIMARY Lead is KNOWN to be text-only (its
 * catalog entry lists input modalities and image is not one of them) AND the
 * Worker has image. Knowledge is required on the Lead side on purpose:
 * stripping pixels off a Lead whose modality is unknown could send them to a
 * text-only model, so an entry without an `input` array (an absent or
 * old-format snapshot) never forwards. Without a catalog both sides read as
 * text-only and this is false — the conservative, pre-forwarding behavior.
 */
export function resolveImageForward(pair, { catalog } = {}) {
  const leadInput = catalogEntryFor(catalog, pair?.lead)?.input;
  const leadKnownTextOnly = Array.isArray(leadInput) && leadInput.length > 0 && !leadInput.includes("image");
  return leadKnownTextOnly && catalogInputHas(catalog, pair?.worker, "image");
}

/**
 * The advertised INPUT modalities of a fusion model, derived from the data
 * path: the client's content all flows to the Lead, so the base is the PRIMARY
 * Lead's input modalities (["text"] when unknown — leadFallbacks are not
 * reflected); image is added only when forwarding is on, because then image
 * blocks reach the pair through the Worker path.
 */
export function resolveInputModalities(pair, { catalog } = {}) {
  const leadInput = catalogEntryFor(catalog, pair?.lead)?.input;
  const input = Array.isArray(leadInput) && leadInput.length ? [...new Set(leadInput)] : ["text"];
  if (resolveImageForward(pair, { catalog }) && !input.includes("image")) input.push("image");
  return input;
}

/**
 * Validate one raw pair entry.
 * options.log receives the skip notices for invalid leadFallbacks entries,
 * leadTimeoutMs clamping, contextLimit/outputLimit clamping and skipped
 * malformed model ids; validatePair itself never rejects on those (the pair
 * stays usable with the sane subset / the default timeout / the defaults).
 * lead and worker must be routable model refs: provider/model, a routing-group
 * ref, or a bare group name/id (an empty or malformed slash id would crash
 * engine construction and, worse, poison every sibling's derived fallback
 * list).
 * Returns { pair } on success or { error } with a human-readable reason.
 * An invalid leadTools or workerTools (non-array, or a non-string entry) is the
 * one kind of field that refuses the whole entry: dropping it would silently
 * widen the tool face the protocol registered narrow.
 */
export function validatePair(raw, { log } = {}) {
  const emit = typeof log === "function" ? log : () => {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "条目必须是对象" };
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!PAIR_ID_PATTERN.test(id)) {
    return { error: `id 不合法（${JSON.stringify(raw.id ?? null)}），只允许 1-40 个 [A-Za-z0-9._-]` };
  }
  const lead = typeof raw.lead === "string" ? raw.lead.trim() : "";
  const worker = typeof raw.worker === "string" ? raw.worker.trim() : "";
  if (!lead) return { error: `${id}: lead 必须是非空模型 id` };
  if (!worker) return { error: `${id}: worker 必须是非空模型 id` };
  if (!isRoutableModelId(lead)) return { error: `${id}: lead ${lead} 不是 provider/model 或路由组名形式（如 dumate/kimi-k31、opus-anywhere）` };
  if (!isRoutableModelId(worker)) return { error: `${id}: worker ${worker} 不是 provider/model 或路由组名形式（如 workbuddy/hy4flash、opus-anywhere）` };
  if (isWeaveSelfRef(lead) || isWeaveSelfRef(worker)) {
    return { error: `${id}: lead/worker 不能指向 weave 自身` };
  }
  let workflow = DEFAULT_WORKFLOW;
  if (raw.workflow !== undefined && raw.workflow !== null && !(typeof raw.workflow === "string" && raw.workflow.trim() === "")) {
    if (typeof raw.workflow !== "string" || !WORKFLOWS.includes(raw.workflow.trim())) {
      return { error: `${id}: workflow 必须是 ${WORKFLOWS.join("/")}` };
    }
    workflow = raw.workflow.trim();
  }
  // The display name is always computed from the mode and the two models
  // (0.22.0 dropped the per-pair custom `name` field: a raw one is ignored
  // and never carried into normalized output or strict writes).
  const pair = { id, name: pairDisplayName(lead, worker, workflow), lead, worker };
  if (workflow !== DEFAULT_WORKFLOW) pair.workflow = workflow;
  if (raw.workflowOptions !== undefined && raw.workflowOptions !== null) {
    if (typeof raw.workflowOptions !== "object" || Array.isArray(raw.workflowOptions)) {
      return { error: `${id}: workflowOptions 必须是对象` };
    }
    if (workflow === "swarm" && raw.workflowOptions.verifierModel !== undefined && raw.workflowOptions.verifierModel !== null) {
      const rawVerifier = raw.workflowOptions.verifierModel;
      if (typeof rawVerifier !== "string") {
        return { error: `${id}: workflowOptions.verifierModel 必须是 provider/model 或路由组名字符串` };
      }
      const verifier = rawVerifier.trim();
      if (verifier && !isRoutableModelId(verifier)) {
        return { error: `${id}: workflowOptions.verifierModel ${verifier} 不是 provider/model 或路由组名形式` };
      }
      if (verifier && isWeaveSelfRef(verifier)) {
        return { error: `${id}: workflowOptions.verifierModel 不能指向 weave 自身` };
      }
    }
    const options = normalizeWorkflowOptions(workflow, raw.workflowOptions, { log: emit });
    if (Object.keys(options).length > 0) pair.workflowOptions = options;
  }
  // enabled (0.22.0): only a real boolean is meaningful, and only `false` is
  // carried on the pair (an enabled mode is the default shape). A non-boolean
  // refuses the whole entry: silently treating "false" as true would revive a
  // mode the user parked.
  if (raw.enabled !== undefined && raw.enabled !== null) {
    if (typeof raw.enabled !== "boolean") return { error: `${id}: enabled 必须是 true 或 false` };
    if (raw.enabled === false) pair.enabled = false;
  }
  if (Array.isArray(raw.leadFallbacks)) {
    const fallbacks = sanitizeLeadFallbacks(raw.leadFallbacks, lead, { log: emit });
    // An explicit list that sanitizes to nothing means the entries were all
    // invalid: fall back to derivation instead of silently disabling failover.
    if (fallbacks.length) pair.leadFallbacks = fallbacks;
  }
  if (raw.leadTimeoutMs !== undefined && raw.leadTimeoutMs !== null) {
    const timeout = normalizeLeadTimeoutMs(raw.leadTimeoutMs);
    if (timeout !== null) {
      const wanted = typeof raw.leadTimeoutMs === "number" ? raw.leadTimeoutMs : Number(String(raw.leadTimeoutMs).trim());
      if (wanted !== timeout) emit(`pairs: ${id} leadTimeoutMs ${wanted} 已钳制到 ${timeout}`);
      pair.leadTimeoutMs = timeout;
    } else {
      emit(`pairs: ${id} leadTimeoutMs 不是数字，已忽略（使用默认 ${DEFAULT_LEAD_TIMEOUT_MS}）`);
    }
  }
  if (raw.maxLeadSteps !== undefined && raw.maxLeadSteps !== null) {
    const steps = normalizeMaxLeadSteps(raw.maxLeadSteps);
    if (steps !== null) {
      const wanted = typeof raw.maxLeadSteps === "number" ? raw.maxLeadSteps : Number(String(raw.maxLeadSteps).trim());
      if (wanted !== steps) emit(`pairs: ${id} maxLeadSteps ${wanted} 已钳制到 ${steps}`);
      pair.maxLeadSteps = steps;
    } else {
      emit(`pairs: ${id} maxLeadSteps 不是数字，已忽略（使用默认 ${DEFAULT_MAX_LEAD_STEPS}）`);
    }
  }
  if (raw.leadCooldownMs !== undefined && raw.leadCooldownMs !== null) {
    const cooldown = normalizeLeadCooldownMs(raw.leadCooldownMs);
    if (cooldown !== null) {
      const wanted = typeof raw.leadCooldownMs === "number" ? raw.leadCooldownMs : Number(String(raw.leadCooldownMs).trim());
      if (wanted !== cooldown) emit(`pairs: ${id} leadCooldownMs ${wanted} 已钳制到 ${cooldown}`);
      // 0 is a real value (off), never "absent": keep it on the pair.
      pair.leadCooldownMs = cooldown;
    } else {
      emit(`pairs: ${id} leadCooldownMs 不是数字，已忽略（使用默认 ${DEFAULT_LEAD_COOLDOWN_MS}）`);
    }
  }
  if (raw.leadContextBudgetBytes !== undefined && raw.leadContextBudgetBytes !== null) {
    const budget = normalizeLeadContextBudgetBytes(raw.leadContextBudgetBytes);
    if (budget !== null) {
      const wanted =
        typeof raw.leadContextBudgetBytes === "number" ? raw.leadContextBudgetBytes : Number(String(raw.leadContextBudgetBytes).trim());
      // A negative value is a typo territory: say it turned aging OFF instead
      // of leaving only the generic clamp line (never silently disable it).
      if (wanted < 0) emit(`pairs: ${id} leadContextBudgetBytes ${wanted} 为负数，按 0（关闭老化）处理`);
      else if (wanted !== budget) emit(`pairs: ${id} leadContextBudgetBytes ${wanted} 已钳制到 ${budget}`);
      // 0 is a real value (off), never "absent": keep it on the pair.
      pair.leadContextBudgetBytes = budget;
    } else {
      emit(`pairs: ${id} leadContextBudgetBytes 不是数字，已忽略（使用默认 ${DEFAULT_LEAD_CONTEXT_BUDGET_BYTES}）`);
    }
  }
  if (raw.leadTools !== undefined && raw.leadTools !== null) {
    // The ceiling narrows the Lead face (§j). An invalid value must not
    // silently widen it: the whole entry is refused (sanitizePairs logs the
    // reason and skips it) instead of dropping the field.
    try {
      pair.leadTools = resolveLeadTools({ leadTools: raw.leadTools });
    } catch (err) {
      return { error: `${id}: ${err?.message ?? err}` };
    }
  }
  if (raw.workerTools !== undefined && raw.workerTools !== null) {
    // Same rule for the Worker ceiling (§k): refuse the entry, never drop the
    // field and silently widen the face.
    try {
      pair.workerTools = resolvePairWorkerTools({ workerTools: raw.workerTools });
    } catch (err) {
      return { error: `${id}: ${err?.message ?? err}` };
    }
  }
  const readLimit = (key, normalize, fallback) => {
    if (raw[key] === undefined || raw[key] === null) return;
    const limit = normalize(raw[key]);
    if (limit !== null) {
      const wanted = typeof raw[key] === "number" ? raw[key] : Number(String(raw[key]).trim());
      if (wanted !== limit) emit(`pairs: ${id} ${key} ${wanted} 已钳制到 ${limit}`);
      pair[key] = limit;
    } else {
      emit(`pairs: ${id} ${key} 不是数字，已忽略（使用默认 ${fallback}）`);
    }
  };
  readLimit("contextLimit", normalizeContextLimit, DEFAULT_CONTEXT_LIMIT);
  readLimit("outputLimit", normalizeOutputLimit, DEFAULT_OUTPUT_LIMIT);
  // clientLabel (2026-11-26): the Lead-facing harness name for this pair —
  // an openai/foreign client's own word replacing the default client literals in
  // the Lead system block (x-fusion-client header still wins per request).
  if (raw.clientLabel !== undefined && raw.clientLabel !== null) {
    const label = String(raw.clientLabel).trim();
    if (label && label.length <= 40) pair.clientLabel = label;
    else if (label) emit(`pairs: ${id} clientLabel 超过 40 字符，已忽略`);
  }
  return { pair };
}

/**
 * Validate a raw list leniently: bad entries are skipped+logged, ids
 * deduplicated (first wins). No count cap — normalizePairsList keeps at most
 * one combo per mode, so a longer legacy file simply feeds more drops.
 */
export function sanitizePairs(rawList, { log } = {}) {
  const emit = typeof log === "function" ? log : () => {};
  const seen = new Set();
  const pairs = [];
  for (const raw of Array.isArray(rawList) ? rawList : []) {
    const { pair, error } = validatePair(raw, { log: emit });
    if (error) {
      emit(`pairs: 跳过一条：${error}`);
      continue;
    }
    if (seen.has(pair.id)) {
      emit(`pairs: 跳过重复 id ${pair.id}（首个生效）`);
      continue;
    }
    seen.add(pair.id);
    pairs.push(pair);
  }
  return pairs;
}

/**
 * Strict per-entry validation for the hot read path: every row must validate
 * and ids must be unique (no skipping, no truncation, no mode rules). One bad
 * row fails the whole document — a hot file fails closed, never half-serves.
 */
export function validatePairEntries(rawList, { log } = {}) {
  if (!Array.isArray(rawList)) return { pairs: [], error: "pairs 必须是数组" };
  const seen = new Set();
  const pairs = [];
  for (const raw of rawList) {
    const { pair, error } = validatePair(raw, { log });
    if (error) return { pairs: [], error };
    if (seen.has(pair.id)) return { pairs: [], error: `重复 id ${pair.id}` };
    seen.add(pair.id);
    pairs.push(pair);
  }
  return { pairs, error: "" };
}

/**
 * Strict WRITE validation (control service save, the CLI): at most one combo
 * per mode, and the id IS the workflow name (fusion/swarm/advisor). Returns
 * the list re-sorted into the fixed mode order so every writer persists the
 * same byte shape. The id/workflow tie is what makes "one combo per mode"
 * verifiable from the file alone.
 */
export function validatePairsStrict(rawList, { log } = {}) {
  if (!Array.isArray(rawList)) return { pairs: [], error: "pairs 必须是数组" };
  if (rawList.length > WORKFLOWS.length) return { pairs: [], error: "pairs 最多 3 条（每种模式一条）" };
  const entries = validatePairEntries(rawList, { log });
  if (entries.error) return { pairs: [], error: entries.error };
  for (const pair of entries.pairs) {
    const workflow = resolveWorkflow(pair);
    if (pair.id !== workflow) {
      return { pairs: [], error: `${pair.id}: id 必须等于它的模式名 ${workflow}（fusion/swarm/advisor）` };
    }
  }
  const pairs = [];
  for (const mode of WORKFLOWS) {
    const kept = entries.pairs.find((pair) => pair.id === mode);
    if (kept) pairs.push(kept);
  }
  return { pairs, error: "" };
}

/** The pair's enabled state: absent means enabled (only `false` is written). */
export function isPairEnabled(pair) {
  return pair?.enabled !== false;
}

/** The pairs that may serve and register: configured AND enabled, list order. */
export function servedPairs(pairs) {
  return (Array.isArray(pairs) ? pairs : []).filter(isPairEnabled);
}

/**
 * Fold a validated entry list into the three-mode shape (0.22.0): one kept
 * combo per mode in the fixed order fusion, swarm, advisor; every other row is
 * dropped or renamed, with a log line each. entries must already have passed
 * per-entry validation (validatePair), in file order.
 *
 * Mode assignment: an entry claims the slot of its workflow (a missing
 * workflow is fusion — legacy rows were all fusion). Within one mode the row
 * whose id equals the mode name wins; otherwise the first row in file order
 * wins and is renamed to the mode. A row whose id names ANOTHER mode never
 * claims that mode's slot (an `swarm` id with a fusion/no workflow stays
 * fusion material, so it cannot evict a real swarm row).
 *
 * Legacy auto step, only for a non-hot file that is the active source: when
 * options leadModel/workerModel are non-empty and an `auto` row exists,
 * applyOptionOverrides runs FIRST (the panel's legacy options must shadow the
 * file row before the row is renamed to fusion).
 *
 * Returns { pairs, dropped, renamed }; dropped/renamed entries are
 * {id, workflow, lead} (dropped) / {from, to} (renamed) for the migration
 * report. Never throws on validated input.
 */
export function normalizePairsList(entries, { leadModel, workerModel, log } = {}) {
  const emit = typeof log === "function" ? log : () => {};
  const list = (Array.isArray(entries) ? entries : []).filter((pair) => pair && typeof pair === "object" && !Array.isArray(pair));
  const optionLead = typeof leadModel === "string" ? leadModel.trim() : "";
  const optionWorker = typeof workerModel === "string" ? workerModel.trim() : "";
  let rows = list;
  if ((optionLead || optionWorker) && list.some((pair) => pair.id === LEGACY_AUTO_PAIR_ID)) {
    rows = applyOptionOverrides(list, { leadModel: optionLead, workerModel: optionWorker, log: emit });
  }
  const dropped = [];
  const renamed = [];
  const pairs = [];
  for (const mode of WORKFLOWS) {
    const candidates = rows.filter((pair) => resolveWorkflow(pair) === mode);
    if (!candidates.length) continue;
    const exact = candidates.find((pair) => pair.id === mode);
    const kept = exact ?? candidates[0];
    for (const candidate of candidates) {
      if (candidate === kept) continue;
      emit(`pairs: 迁移丢弃组合 ${candidate.id}（${resolveWorkflow(candidate)}，lead ${candidate.lead}）：${mode} 模式保留 ${kept.id}`);
      dropped.push({ id: candidate.id, workflow: resolveWorkflow(candidate), lead: candidate.lead });
    }
    if (kept.id !== mode) {
      emit(`pairs: 组合 ${kept.id} 迁移为 ${mode} 模式（调用 id weave/${mode}）`);
      renamed.push({ from: kept.id, to: mode });
    }
    pairs.push({ ...kept, id: mode });
  }
  return { pairs, dropped, renamed };
}

/**
 * True when the bytes hold a valid three-mode document: a hot schema-v2 doc
 * whose pairs pass WRITE-strict validation (id === workflow, unique, at most
 * the three modes). A legacy doc (no hot flag, arbitrary ids) is never a
 * three-mode document — it is what backupPairsFileIfNeeded preserves before
 * the first strict write rewrites it.
 */
export function isThreeModeDocument(bytes) {
  let doc;
  try {
    doc = JSON.parse(Buffer.isBuffer(bytes) ? bytes.toString("utf8") : String(bytes ?? ""));
  } catch {
    return false;
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return false;
  if (doc.schemaVersion !== HOT_SCHEMA_VERSION || doc.hot !== true || !Array.isArray(doc.pairs)) return false;
  return validatePairsStrict(doc.pairs).error === "";
}

/**
 * The backup path for one lazy migration: the pairs file plus
 * ".legacy-<first 12 hex of the SHA-256 of the replaced bytes>.bak", in the
 * same directory. Content-addressed: a second migration of the same bytes
 * finds its own backup already there, and two different legacy contents can
 * never collide under one name.
 */
export function pairsBackupFile(file, bytes) {
  const hash = crypto.createHash("sha256").update(bytes ?? "").digest("hex").slice(0, 12);
  return `${path.resolve(file)}.legacy-${hash}.bak`;
}

/**
 * Lazy-migration backup, run INSIDE the pairs lock right before a strict
 * write replaces the file: when the current bytes are non-empty and not
 * already a valid three-mode document, they are copied to the content-addressed
 * backup (created with flag `wx` and fsync — never overwritten). An existing
 * backup with identical bytes is fine (that migration already happened);
 * different bytes abort with code pairs_backup_conflict so a hand edit never
 * silently destroys somebody else's preserved file. The log line carries no
 * path (operator logs must not leak local paths). Returns the backup path when
 * one was written, null when the file needs none.
 */
export function backupPairsFileIfNeeded(file, { log } = {}) {
  const emit = typeof log === "function" ? log : () => {};
  const target = path.resolve(file);
  let bytes;
  try {
    bytes = fs.readFileSync(target);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  if (bytes.length === 0) return null;
  if (isThreeModeDocument(bytes)) return null;
  const backup = pairsBackupFile(target, bytes);
  let fd;
  try {
    fd = fs.openSync(backup, "wx");
  } catch (err) {
    if (err?.code !== "EEXIST") throw err;
    if (fs.readFileSync(backup).equals(bytes)) return backup;
    const conflict = new Error("pairs 旧配置备份已存在但内容不同；已中止写入，请手工对比备份后再试");
    conflict.code = "pairs_backup_conflict";
    throw conflict;
  }
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  emit("pairs: 旧配置已备份（pairs.json.legacy-*.bak），pairs.json 将按三种模式重写");
  return backup;
}

/** A public, path-free rendering of a loadPairs error (control service /state). */
export function publicPairsError(error) {
  const text = String(error ?? "");
  if (!text) return "";
  if (text.includes("不存在")) return "hot pairs 文件不存在";
  if (text.includes("读取失败")) return "hot pairs 读取失败";
  if (text.includes("格式不正确") || text.includes("文档必须是对象")) return "hot pairs 格式不正确";
  return "hot pairs 校验失败";
}

/**
 * The error code for every "this mode cannot serve" refusal. Magpie's retry
 * engine never matches it (it is not a status and names no upstream), and
 * index.mjs maps it to a plain 400 with x-should-retry: false — no failover,
 * no model bench.
 */
export const MODE_ERROR_CODE = "weave_mode_not_configured";

/** A weave_mode_not_configured Error: refusal kind + user-facing message. */
function modeError(kind, message) {
  const error = new Error(message);
  error.code = MODE_ERROR_CODE;
  error.modeErrorKind = kind;
  return error;
}

/**
 * The pair for a requested call id — ENABLED pairs only, no fallback to
 * another combo (0.22.0). resolution: an exact enabled hit wins; otherwise the
 * refusal is `unknown` (not one of the three mode ids), `disabled` (the mode's
 * row exists with enabled:false) or `unconfigured` (a mode id with no row).
 * Returns { pair, error: null } on a hit, else { pair: null, error }.
 *
 * options.unavailable is the path-free pairs-unavailable reason (a hot file
 * error or a readError): it makes EVERY id refuse with the hot-error wording,
 * because serving a stale in-memory list behind a broken hot file is exactly
 * the silent fallback 0.22.0 removed.
 */
export function resolveModePair(pairs, requestedId, { unavailable } = {}) {
  const enabledIds = servedPairs(pairs).map((pair) => pair.id);
  const configured = enabledIds.length ? enabledIds.join("、") : "无";
  const unavailableMessage = String(unavailable ?? "").trim();
  if (unavailableMessage) {
    return {
      pair: null,
      error: modeError(
        "unavailable",
        `Weave 的 pairs 配置当前不可用（${unavailableMessage}），所有调用 id 暂停服务。请在 Weave 面板重试加载或修复 pairs.json 后再试。`,
      ),
    };
  }
  const wanted = normalizePairId(requestedId);
  const enabled = servedPairs(pairs);
  const hit = enabled.find((pair) => pair.id === wanted);
  if (hit) return { pair: hit, error: null };
  if (WORKFLOWS.includes(wanted)) {
    const row = (Array.isArray(pairs) ? pairs : []).find((pair) => pair && pair.id === wanted);
    if (row) {
      return {
        pair: null,
        error: modeError(
          "disabled",
          `Weave 的 ${wanted} 模式已停用（调用 id weave/${wanted}）。已配置的调用 id：${configured}。请在 Weave 面板启用后再试。`,
        ),
      };
    }
    return {
      pair: null,
      error: modeError(
        "unconfigured",
        `Weave 的 ${wanted} 模式还没有配置（调用 id weave/${wanted}）。已配置的调用 id：${configured}。请在 Weave 面板配置后再试。`,
      ),
    };
  }
  return {
    pair: null,
    error: modeError(
      "unknown",
      `Weave 只有 weave/fusion、weave/swarm、weave/advisor 三个调用 id，请求里的 id 不是其中之一。已配置的调用 id：${configured}。`,
    ),
  };
}

/**
 * One plugin option as a usable model ref: trimmed when it is provider/model
 * or routing-group shaped, "" (with a log line) otherwise. A hand-edited
 * plugins.json must not turn every request into a 400 for a value the rest of
 * the file cannot use.
 *
 * A weave/... (or bare "weave", or legacy fusion/...) value is NOT dropped here: it is routable
 * shaped, and routes.mjs refuses it (with the exact self-loop message) before
 * every outbound write. Silently ignoring it would leave the pair using some
 * other lead — a dead configuration nobody notices.
 */
export function readOptionModel(name, value, { log } = {}) {
  const emit = typeof log === "function" ? log : () => {};
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return "";
  if (!isRoutableModelId(raw)) {
    emit(`pairs: 插件选项 ${name} ${raw} 不是 provider/model 或路由组名形式，已忽略`);
    return "";
  }
  return raw;
}

/**
 * Apply the plugin options to the pair list.
 *
 * A non-empty options leadModel/workerModel overrides the FILE-defined "auto"
 * pair's lead/worker — the provider panel writes exactly these two keys, and a
 * pairs.json `auto` must not silently win over what the user picked. When it
 * does override:
 *   - the display name is recomputed from the EFFECTIVE lead AND worker
 *     (pairDisplayName), so the model list names both roles the user gets,
 *   - contextLimit/outputLimit describe the lead: they are kept when the lead
 *     did not change (the limits still belong to that model) and dropped when
 *     it did — a limit derived from a different model is how a client ends up
 *     declaring (and sending) more than the new model can take,
 *   - leadFallbacks/leadTimeoutMs/maxLeadSteps/leadCooldownMs/leadTools/
 *     workerTools are kept as the file wrote them (they are loop/failover/tool-
 *     face policy, not model identity),
 *   - one log line records the shadowing, so a file value that no longer has
 *     any effect is never silent.
 * Options that are empty (or invalid, see readOptionModel) leave the file
 * values untouched.
 */
export function applyOptionOverrides(pairs, { leadModel, workerModel, log } = {}) {
  const emit = typeof log === "function" ? log : () => {};
  const list = Array.isArray(pairs) ? pairs : [];
  const optionLead = typeof leadModel === "string" ? leadModel.trim() : "";
  const optionWorker = typeof workerModel === "string" ? workerModel.trim() : "";
  if (!optionLead && !optionWorker) return list;
  const index = list.findIndex((pair) => pair && pair.id === LEGACY_AUTO_PAIR_ID);
  if (index < 0) return list;
  const auto = list[index];
  const lead = optionLead || auto.lead;
  const worker = optionWorker || auto.worker;
  if (lead === auto.lead && worker === auto.worker) return list;
  const leadChanged = lead !== auto.lead;
  emit(
    `pairs: 插件选项覆盖 pairs.json 的 auto（lead ${auto.lead} → ${lead}，worker ${auto.worker} → ${worker}）；` +
      `name 按生效的 lead+worker 重算，` +
      (leadChanged
        ? "contextLimit/outputLimit 不再沿用文件值（limit 描述的是旧 lead）"
        : "lead 未变，保留文件里的 contextLimit/outputLimit"),
  );
  const autoWorkflow = resolveWorkflow(auto);
  const overridden = { id: auto.id, name: pairDisplayName(lead, worker, autoWorkflow), lead, worker };
  if (autoWorkflow !== DEFAULT_WORKFLOW) overridden.workflow = autoWorkflow;
  if (auto.workflowOptions !== undefined) overridden.workflowOptions = auto.workflowOptions;
  if (!leadChanged) {
    if (auto.contextLimit !== undefined) overridden.contextLimit = auto.contextLimit;
    if (auto.outputLimit !== undefined) overridden.outputLimit = auto.outputLimit;
  }
  if (Array.isArray(auto.leadFallbacks)) overridden.leadFallbacks = auto.leadFallbacks;
  if (auto.leadTimeoutMs !== undefined) overridden.leadTimeoutMs = auto.leadTimeoutMs;
  if (auto.maxLeadSteps !== undefined) overridden.maxLeadSteps = auto.maxLeadSteps;
  if (auto.leadCooldownMs !== undefined) overridden.leadCooldownMs = auto.leadCooldownMs;
  if (auto.leadContextBudgetBytes !== undefined) overridden.leadContextBudgetBytes = auto.leadContextBudgetBytes;
  if (Array.isArray(auto.leadTools)) overridden.leadTools = auto.leadTools;
  if (Array.isArray(auto.workerTools)) overridden.workerTools = auto.workerTools;
  if (auto.clientLabel !== undefined) overridden.clientLabel = auto.clientLabel;
  const next = list.slice();
  next[index] = overridden;
  return next;
}

/**
 * Load the preset pairs.
 *
 * options:
 *   file         explicit pairs file (default: FUSION_PAIRS_FILE or
 *                ~/.magpie-fusion/pairs.json)
 *   leadModel    legacy plugin option; overrides a file auto's lead when
 *                non-empty, and is the fallback "auto" pair's lead when no
 *                usable file exists (ignored when no auto pair exists)
 *   workerModel  legacy plugin option; same for the worker (fallback default: lead)
 *   pairs        plugin option (the panel's saved table). A NON-EMPTY array
 *                is the runtime source of truth: sanitizePairs is the list, the
 *                file is not read, and applyOptionOverrides is skipped (a
 *                divergent legacy option pair is logged, not applied).
 *                An empty array, a non-array or a sanitize-to-empty array all
 *                mean "not set" and leave the historical file path untouched.
 *   log          one-line logger for fallbacks and skipped entries
 *
 * Returns { pairs, source, file, hot, revision, error?, readError?,
 * normalization? }. A schema-v2 `{schemaVersion:2, hot:true, pairs:[...]}`
 * document outranks every option. Missing/malformed hot documents fail closed
 * instead of using stale options. readError marks a degraded NON-hot state
 * (an existing file that cannot be read or parsed). normalization is the
 * migration report { dropped, renamed } when the read folded legacy rows.
 * Never throws, and NEVER writes: migration is lazy (backupPairsFileIfNeeded
 * runs inside the first strict WRITE, not here).
 */
export function loadPairs({ file, leadModel, workerModel, pairs, hot = false, log } = {}) {
  const emit = typeof log === "function" ? log : () => {};
  const resolvedFile = resolvePairsFile({ file });
  const optionLead = readOptionModel("leadModel", leadModel, { log: emit });
  const optionWorker = readOptionModel("workerModel", workerModel, { log: emit });
  // The legacy options-only lane: a missing/unusable file and a configured
  // leadModel synthesize the fusion mode's combo. 0.22.0 gives it the FIXED
  // mode id — the old "auto" lane is migration material, never a served id.
  const builtIn = optionLead
    ? {
        id: DEFAULT_WORKFLOW,
        name: pairDisplayName(optionLead, optionWorker || optionLead, DEFAULT_WORKFLOW),
        lead: optionLead,
        worker: optionWorker || optionLead,
      }
    : null;

  let disk = { bytes: Buffer.alloc(0), exists: false, file: resolvedFile };
  let parseError = "";
  try {
    disk = readPairsBytes(resolvedFile);
  } catch (err) {
    if (hot) {
      return { pairs: [], source: "hot-error", file: resolvedFile, hot: true, revision: EMPTY_PAIRS_REVISION, error: `读取失败（${err?.message ?? err}）` };
    }
    parseError = `读取失败（${err?.message ?? err}）`;
  }
  const revision = pairsRevision(disk.bytes);
  let doc = null;
  if (disk.exists) {
    try {
      doc = JSON.parse(disk.bytes.toString("utf8"));
    } catch (err) {
      parseError = `读取失败（${err?.message ?? err}）`;
    }
  }
  const fileHot = doc && typeof doc === "object" && !Array.isArray(doc) && doc.hot === true;
  if (hot || fileHot) {
    let error = parseError;
    if (!disk.exists) error = "hot pairs 文件不存在";
    else if (!error && (!doc || typeof doc !== "object" || Array.isArray(doc))) error = "hot pairs 文档必须是对象";
    else if (!error && (doc.schemaVersion !== HOT_SCHEMA_VERSION || doc.hot !== true || !Array.isArray(doc.pairs))) {
      error = `hot pairs 格式不正确（需要 schemaVersion:${HOT_SCHEMA_VERSION}, hot:true, pairs:[...]）`;
    }
    if (!error) {
      const strict = validatePairEntries(doc.pairs, { log: emit });
      if (strict.error) error = strict.error;
      else {
        const normalized = normalizePairsList(strict.pairs, { log: emit });
        return { pairs: normalized.pairs, source: "hot", file: resolvedFile, hot: true, revision, normalization: { dropped: normalized.dropped, renamed: normalized.renamed } };
      }
    }
    emit(`pairs: ${resolvedFile} ${error}；hot 模式拒绝回退到旧选项`);
    return { pairs: [], source: "hot-error", file: resolvedFile, hot: true, revision, error };
  }

  // The panel's saved table wins wholesale (see the header comment). Only a
  // NON-EMPTY array counts: `pairs: []` is the explicit 「回到 pairs.json」
  // action and must fall through to the file.
  if (Array.isArray(pairs) && pairs.length > 0) {
    const list = sanitizePairs(pairs, { log: emit });
    if (list.length > 0) {
      const normalized = normalizePairsList(list, { log: emit });
      return { pairs: normalized.pairs, source: "options", file: resolvedFile, hot: false, revision, normalization: { dropped: normalized.dropped, renamed: normalized.renamed } };
    }
    // A non-empty array that sanitizes to nothing is hand-edited garbage:
    // fall through to the file.
  }

  if (!disk.exists || parseError) {
    const reason = !disk.exists ? "文件不存在" : parseError;
    // readError: an EXISTING file that could not be read/parsed is degraded
    // state — reported separately from the option fallback so every mode
    // refuses with the unavailable wording instead of serving stale options.
    const readError = disk.exists && parseError ? parseError : "";
    if (builtIn) {
      emit(`pairs: ${resolvedFile} ${reason}，使用插件选项 leadModel/workerModel 组成的 fusion 配对`);
      return { pairs: [builtIn], source: "default", file: resolvedFile, hot: false, revision, readError };
    }
    emit(`pairs: ${resolvedFile} ${reason}，且未配置 leadModel；组合列表为空`);
    return { pairs: [], source: "empty", file: resolvedFile, hot: false, revision, readError };
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc) || !Array.isArray(doc.pairs)) {
    const reason = `格式不正确（需要 { "pairs": [...] }）`;
    if (builtIn) {
      emit(`pairs: ${resolvedFile} ${reason}，使用插件选项 leadModel/workerModel 组成的 fusion 配对`);
      return { pairs: [builtIn], source: "default", file: resolvedFile, hot: false, revision, readError: reason };
    }
    emit(`pairs: ${resolvedFile} ${reason}，且未配置 leadModel；组合列表为空`);
    return { pairs: [], source: "empty", file: resolvedFile, hot: false, revision, readError: reason };
  }

  const sanitized = sanitizePairs(doc.pairs, { log: emit });
  // Lazy migration: legacy option overrides shadow a file `auto` row inside
  // normalizePairsList (and only there — hot reads and the options table never
  // apply them), then every legacy id folds into its mode's slot. Reads NEVER
  // write: the first strict write backs up and rewrites (backupPairsFileIfNeeded).
  const normalized = normalizePairsList(sanitized, { leadModel: optionLead, workerModel: optionWorker, log: emit });
  return { pairs: normalized.pairs, source: "file", file: resolvedFile, hot: false, revision, normalization: { dropped: normalized.dropped, renamed: normalized.renamed } };
}

/**
 * The effective lead route model ids for one pair, tried in this order by
 * driveLead: the pair's own lead first, then its EXPLICIT leadFallbacks
 * (already sanitized by validatePair, re-sanitized here — the helper is
 * idempotent). 0.22.0 removed the cross-mode derivation: no leadFallbacks
 * means exactly one route, the pair's own lead — a stuck mode must be
 * configured out of its hole explicitly, never rescued by silently dialing
 * another mode's lead. Duplicates are removed here as the last line of
 * defence, so a hand-built pair (or a hand-built engine call) cannot dial the
 * same route twice in one step; the healthy file path never hits this branch.
 */
export function resolveLeadRoutes(pair, { log } = {}) {
  const emit = typeof log === "function" ? log : () => {};
  const ownLead = String(pair?.lead ?? "").trim();
  const explicit = Array.isArray(pair?.leadFallbacks) ? pair.leadFallbacks : [];
  const fallbacks = sanitizeLeadFallbacks(explicit, ownLead, { log: emit });
  const routes = [];
  for (const id of [ownLead, ...fallbacks]) {
    const trimmed = String(id ?? "").trim();
    if (!trimmed) continue;
    if (routes.includes(trimmed)) {
      emit(`pairs: lead 路由 ${trimmed} 重复，已去重`);
      continue;
    }
    routes.push(trimmed);
  }
  return routes;
}

/**
 * The display name both roles: "Fusion · k3+hy4flash". When both roles are the
 * same model the second part adds nothing, so it collapses to "Fusion · k3".
 */
export function pairDisplayName(lead, worker, workflow = DEFAULT_WORKFLOW) {
  const leadName = pairShortName(lead);
  const workerName = pairShortName(worker);
  if (!leadName) return "";
  const prefix = WORKFLOW_DISPLAY_NAMES[WORKFLOWS.includes(workflow) ? workflow : DEFAULT_WORKFLOW];
  return workerName && workerName !== leadName ? `${prefix} · ${leadName}+${workerName}` : `${prefix} · ${leadName}`;
}

/** The pair's effective lead fuse: its leadTimeoutMs or the 180 s default. */
export function resolveLeadTimeoutMs(pair) {
  const timeout = normalizeLeadTimeoutMs(pair?.leadTimeoutMs);
  return timeout ?? DEFAULT_LEAD_TIMEOUT_MS;
}

/**
 * The pair's effective Lead step budget: its maxLeadSteps or the default 8.
 * 🔴 Same value, two layers: coordinator.mjs's clampLeadSteps default is the
 * engine side of this default (the gateway root must not import plugin
 * constants) — change both together.
 */
export function resolveMaxLeadSteps(pair) {
  const steps = normalizeMaxLeadSteps(pair?.maxLeadSteps);
  return steps ?? DEFAULT_MAX_LEAD_STEPS;
}

/**
 * The pair's effective lead route cooldown: its leadCooldownMs or the 60 s
 * default. 0 is "off" and survives this resolver unchanged (normalize returns
 * 0, and `0 ?? default` is 0). 🔴 Same default, two layers: coordinator.mjs's
 * clampLeadCooldownMs (see the pairs.mjs DEFAULT_LEAD_COOLDOWN_MS comment).
 */
export function resolveLeadCooldownMs(pair) {
  const cooldown = normalizeLeadCooldownMs(pair?.leadCooldownMs);
  return cooldown ?? DEFAULT_LEAD_COOLDOWN_MS;
}

/**
 * The pair's effective Lead context budget: its leadContextBudgetBytes or the
 * 1 MB default. 0 is "off" and survives this resolver unchanged (`0 ?? default`
 * is 0). 🔴 Same default, two layers: coordinator.mjs's
 * clampLeadContextBudgetBytes (see the pairs.mjs
 * DEFAULT_LEAD_CONTEXT_BUDGET_BYTES comment).
 */
export function resolveLeadContextBudgetBytes(pair) {
  const budget = normalizeLeadContextBudgetBytes(pair?.leadContextBudgetBytes);
  return budget ?? DEFAULT_LEAD_CONTEXT_BUDGET_BYTES;
}

/**
 * The pair's Lead tool ceiling (E17 §j): null when the pair sets no leadTools
 * (the Lead keeps every non-write, non-internal client tool), else the
 * normalized list — trimmed, empties dropped, de-duplicated (first wins). The
 * ceiling only REMOVES client tools: writes and the gateway-internal fusion
 * names stay excluded whatever it lists, and the five fusion tools are
 * appended outside it. A non-array (or a non-string entry) is a configuration
 * error, never a silent "no ceiling": a typo must not widen the face the
 * protocol registered narrow.
 */
export function resolveLeadTools(pair) {
  const raw = pair?.leadTools;
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) {
    throw fusionError("lead_tools_invalid", `leadTools 必须是字符串数组，收到 ${JSON.stringify(raw ?? null)}`, { got: raw ?? null });
  }
  const out = [];
  for (const entry of raw) {
    if (typeof entry !== "string") {
      throw fusionError("lead_tools_invalid", `leadTools 的条目必须是字符串，收到 ${JSON.stringify(entry ?? null)}`, { got: entry ?? null });
    }
    const name = entry.trim();
    if (!name || out.includes(name)) continue;
    out.push(name);
  }
  return out;
}

/**
 * The pair's Worker tool ceiling (E17 §k): null when the pair sets no
 * workerTools (the Worker keeps every client tool except the gateway-internal
 * names — writes included: the Worker is the writing role), else the normalized
 * list — trimmed, empties dropped, de-duplicated (first wins). The ceiling only
 * REMOVES client tools; the gateway-internal fusion names stay excluded
 * whatever it lists. A non-array (or a non-string entry) is a configuration
 * error, never a silent "no ceiling".
 *
 * 🔴 Named resolvePairWorkerTools on purpose: gateway/worker.mjs already
 * exports an env-based resolveWorkerTools (re-exported by coordinator.mjs), and
 * both resolve to null-or-a-list — a wrong import between the two would be
 * silent (a dead ceiling), so the names must not be interchangeable.
 */
export function resolvePairWorkerTools(pair) {
  const raw = pair?.workerTools;
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) {
    throw fusionError("worker_tools_invalid", `workerTools 必须是字符串数组，收到 ${JSON.stringify(raw ?? null)}`, { got: raw ?? null });
  }
  const out = [];
  for (const entry of raw) {
    if (typeof entry !== "string") {
      throw fusionError("worker_tools_invalid", `workerTools 的条目必须是字符串，收到 ${JSON.stringify(entry ?? null)}`, { got: entry ?? null });
    }
    const name = entry.trim();
    if (!name || out.includes(name)) continue;
    out.push(name);
  }
  return out;
}

/**
 * The per-pair engine cache signature: the RESOLVED effective route list (the
 * pair's own lead plus its explicit fallbacks) plus leadTimeoutMs,
 * maxLeadSteps, leadCooldownMs, leadContextBudgetBytes, leadTools and
 * workerTools (and the worker, which is still a construction input), not the
 * explicit pair config. A maxLeadSteps change must rebuild too: the
 * coordinator reads it from engine construction (config), not per turn; the
 * same holds for leadCooldownMs, leadContextBudgetBytes and the leadTools and
 * workerTools ceilings. index.mjs keys its engine Map on this string.
 * options.routes accepts a resolveLeadRoutes result already computed by the
 * caller, so a request does not resolve the list twice.
 * options.imageForward is the pair's image-forwarding flag
 * (resolveImageForward); it enters the key because the coordinator reads it
 * from engine construction, so a catalog flip that changes it must rebuild the
 * engine. 🔴 Every call site must pass the SAME resolved flag for the same
 * pair state: index.mjs computes it once from the catalog snapshot and hands
 * it to both ensureEngine and retireReplacedEngines — a mismatch would retire
 * every engine on each pairs edit.
 */
export function engineCacheKey(pair, { log, routes, imageForward } = {}) {
  const list = Array.isArray(routes) ? routes : resolveLeadRoutes(pair, { log });
  const leadTools = JSON.stringify(resolveLeadTools(pair));
  const workerTools = JSON.stringify(resolvePairWorkerTools(pair));
  const workflow = resolveWorkflow(pair);
  const workflowOptions = JSON.stringify(resolveWorkflowOptions(pair));
  return `${JSON.stringify(list)}\n${String(pair?.worker ?? "").trim()}\n${resolveLeadTimeoutMs(pair)}\n${resolveMaxLeadSteps(pair)}\n${resolveLeadCooldownMs(pair)}\n${resolveLeadContextBudgetBytes(pair)}\n${leadTools}\n${workerTools}\n${imageForward === true ? "1" : "0"}\n${workflow}\n${workflowOptions}`;
}
