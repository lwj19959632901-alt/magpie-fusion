// gateway/plugin/pairs.mjs — Swarm combos: each Coordinator+Worker combination
// is its own call id.
//
// Apache-2.0. Original to this repository.
//
// 0.23.0 ("native options"): the Magpie plugin option `pairs` is the ONLY
// source of truth. The panel (panel.js) writes it through the host's native
// options.set, which reloads the plugin and refreshes the model list on its
// own. Hard break with 0.22: the legacy ~/.magpie-fusion/pairs.json file, the
// legacy leadModel/workerModel option keys, the .generated/pairs.js feed, the
// hot-save schema, the cross-process lock, revisions, migrations and backups
// are all GONE — none of them is read, written or fallen back to (verified at
// the break: no user configuration needed preserving).
//
// 0.28.0: a combo's call id IS its model combination — `swarm/kimi-k3+flash`
// (the same short names the display name "Swarm · kimi-k3+flash" uses; a
// lone lead when both roles are the same model). Several combos can be
// configured at once in options.pairs and each gets its own call id, so
// `swarm/<lead>+<worker>` tells you which models answer. A raw `id` field
// in an options row is ignored (the id is always derived from lead/worker).
// Only a combo that is both configured (has a lead) and enabled is
// registered with Magpie and served; a request for an unconfigured, disabled
// or unknown id gets an explicit error, never a fallback to another combo
// (see resolveModePair).
//
// The engine and the panel share ONE admission rule (strictSwarmFilter):
// a row serves only when its workflow is swarm (the workflow defaulting to
// swarm when absent); every validated swarm row is admitted, deduplicated by
// its derived id (first wins). A hand-edited options.pairs row with another
// workflow is dropped with one log line here and is simply not shown by the
// panel — it can never be renamed into service behind the panel's back.
//
// Pair fields (0.23.0): id, lead, worker, enabled, workflow, workflowOptions.
// The per-pair strategy overrides of 0.22 (leadFallbacks, leadTimeoutMs,
// maxLeadSteps, leadCooldownMs, leadContextBudgetBytes, leadTools, workerTools,
// clientLabel, contextLimit, outputLimit) are pair fields NO MORE: the
// resolvers below return the built-in constants, so engine behavior is
// byte-identical to a 0.22 default pair. validatePair ignores those fields on
// input; they never reach a normalized pair.
//
// Worker cannot be empty in the file shape (validatePair): the panel writes
// "follow the Lead" as worker === lead, and reads worker === lead back as
// follow. The engine's `worker || lead` fallback (index.mjs) makes both
// shapes behave the same.
//
// 🔴 self-loop: a pair whose lead/worker provider segment is "swarm" (or the
// legacy "weave" 0.21-0.26 / "fusion" pre-0.21) would route the outbound call
// straight back into this plugin, so those entries are refused (routes.mjs
// refuses them again at request time).
//
// Model refs: a lead/worker may be a fully-qualified `provider/model` id, a
// routing-group ref (`group/<id>` / `auto/<model>`), or a bare name/id
// Magpie's GroupFor accepts (e.g. "Opus anywhere", "opus-anywhere"). A slash
// form must have a non-empty segment on both sides of the first "/"; bare
// refs are kept whole. Anything else is refused at load so one bad entry can
// only cost itself.
//
// Per-pair context/output limits: resolved from the catalog window of the
// pair's PRIMARY Lead, then the historical defaults 200000/8192 (see
// resolveContextLimit).
//
// Lead/Worker tool ceilings: none (null) — both client tool faces keep their
// historical shape; the internal tools are appended outside them.

import os from "node:os";
import path from "node:path";

export const SWARM_DATA_DIRNAME = ".magpie-swarm";
/** The plugin's data directory under `home` (engine store; pairs no longer live here). */
export function swarmDataDir(home) {
  return path.join(home, SWARM_DATA_DIRNAME);
}

/**
 * Shape of a derived call-id suffix (0.28.0: the model combination). `+`
 * joins the two short names; the pattern also admits the historical plain
 * ids, so it stays a superset of what the panel can write.
 */
export const PAIR_ID_PATTERN = /^[A-Za-z0-9._+-]{1,64}$/;
export const SWARM_PROVIDER_SEGMENT = "swarm";
/** 0.21-0.26 provider id; still refused as a self-route so old configs cannot loop. */
export const LEGACY_WEAVE_PROVIDER_SEGMENT = "weave";
/** Pre-0.21.0 provider id; still refused as a self-route so old configs cannot loop. */
export const LEGACY_PROVIDER_SEGMENT = "fusion";
const SELF_PROVIDER_SEGMENTS = Object.freeze([
  SWARM_PROVIDER_SEGMENT,
  LEGACY_WEAVE_PROVIDER_SEGMENT,
  LEGACY_PROVIDER_SEGMENT,
]);
/** Catalog provider prefixes Magpie gives routing-group entries. */
export const ROUTING_GROUP_PROVIDERS = Object.freeze(["group", "auto"]);
/** The lead-call fuse: 180 s — 120 s would cut healthy slow reasoners mid-turn. */
export const DEFAULT_LEAD_TIMEOUT_MS = 180_000;
/** Advertised model limits: the historical AUTO_MODEL values are the defaults. */
export const DEFAULT_CONTEXT_LIMIT = 200_000;
export const MIN_CONTEXT_LIMIT = 8_000;
export const MAX_CONTEXT_LIMIT = 4_000_000;
export const DEFAULT_OUTPUT_LIMIT = 8_192;
export const MIN_OUTPUT_LIMIT = 256;
export const MAX_OUTPUT_LIMIT = 65_536;

// Workflows (0.26.0): Swarm-only. A pair row's id is "swarm" and its workflow
// is "swarm" (or absent, which defaults to it).
export const WORKFLOWS = Object.freeze(["swarm"]);
export const DEFAULT_WORKFLOW = "swarm";
export const WORKFLOW_DISPLAY_NAMES = Object.freeze({ swarm: "Swarm" });

// Small per-workflow option schema. The coordinator also has its own clamp;
// these ranges document the public configuration surface and let validation
// report clamping. Unknown keys are ignored (and logged).
export const WORKFLOW_OPTION_SPECS = Object.freeze({
  swarm: Object.freeze({
    maxWorkers: Object.freeze({ kind: "int", min: 1, max: 4 }),
    verifierMode: Object.freeze({ kind: "enum", values: Object.freeze(["auto", "off"]) }),
    verifierModel: Object.freeze({ kind: "model" }),
    maxWorkerSteps: Object.freeze({ kind: "int", min: 1, max: 150 }),
    maxReverify: Object.freeze({ kind: "int", min: 0, max: 5 }),
    maxReworkRounds: Object.freeze({ kind: "int", min: 0, max: 10 }),
    maxCoordinatorSteps: Object.freeze({ kind: "int", min: 1, max: 200 }),
    workerMaxTokens: Object.freeze({ kind: "int", min: 256, max: 65_536 }),
    verifierMaxTokens: Object.freeze({ kind: "int", min: 256, max: 65_536 }),
  }),
});

/**
 * The provider segment of a model id: text before the first "/". An id without
 * a slash is its own segment, so "swarm" alone is refused like "swarm/auto".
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
 * entry from costing any pair but itself.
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
 * True when a ref routes back to this plugin's provider: a "swarm/..."
 * provider segment (or legacy "weave/..." / pre-0.21.0 "fusion/..."), or the
 * bare provider name (including a bare ref carrying the :<effort>/[1m] suffix
 * Magpie strips before provider lookup).
 */
export function isSwarmSelfRef(modelId) {
  if (typeof modelId !== "string") return false;
  const raw = modelId.trim();
  if (!raw) return false;
  if (raw.includes("/")) return SELF_PROVIDER_SEGMENTS.includes(providerSegment(raw).toLowerCase());
  return SELF_PROVIDER_SEGMENTS.includes(stripRoutingGroupRefSuffix(raw).toLowerCase());
}

/**
 * A requested model id as the mode key: trimmed, with one leading "swarm/"
 * provider prefix (or legacy "weave/" / pre-0.21.0 "fusion/" prefix) stripped.
 * No suffix stripping here on purpose: Magpie removes :<effort> and [1m] marks
 * before the plugin ever sees the id (measured 2026-12-21), so normalizePairId
 * must not invent a second stripper. The retired pre-0.22.0 "auto" call id is
 * NOT aliased to fusion: it refuses as unknown, so a stale client gets an
 * actionable error instead of a silent redirect (0.22.0 decision).
 */
export function normalizePairId(modelId) {
  const raw = String(modelId ?? "").trim();
  return raw.replace(/^(?:swarm|weave|fusion)\//i, "").trim();
}

/**
 * One integer clamp shared by the catalog windows: numbers and numeric strings
 * both work; null when the value is not a number, so callers can fall back to
 * the default.
 */
function normalizeLimit(value, min, max) {
  const numeric = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value.trim()) : NaN;
  if (!Number.isFinite(numeric)) return null;
  return Math.min(max, Math.max(min, Math.round(numeric)));
}

/** A catalog context window clamped into [8000, 4000000]; null when not a number. */
export function normalizeContextLimit(value) {
  return normalizeLimit(value, MIN_CONTEXT_LIMIT, MAX_CONTEXT_LIMIT);
}

/** A catalog output window clamped into [256, 65536]; null when not a number. */
export function normalizeOutputLimit(value) {
  return normalizeLimit(value, MIN_OUTPUT_LIMIT, MAX_OUTPUT_LIMIT);
}

/**
 * Normalize a workflow name. Missing/empty resolves to swarm; anything else
 * that is not an enum member also falls back to swarm with a log line (used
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
 * Numbers and numeric strings are both accepted (panel fields arrive as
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
      if (isSwarmSelfRef(candidate)) {
        emit(`pairs: ${wf} workflowOptions.${key} 不能指向 swarm 自身，已忽略`);
        continue;
      }
      out[key] = candidate;
    }
  }
  return out;
}

/** Effective workflow for a pair (invalid or absent -> swarm). */
export function resolveWorkflow(pair) {
  const raw = typeof pair?.workflow === "string" ? pair.workflow.trim() : "";
  return WORKFLOWS.includes(raw) ? raw : DEFAULT_WORKFLOW;
}

/** Effective normalized workflowOptions for a pair's workflow. */
export function resolveWorkflowOptions(pair) {
  return normalizeWorkflowOptions(resolveWorkflow(pair), pair?.workflowOptions);
}

/**
 * The optional verifier model override (a routable model ref), trimmed, or ""
 * (fall back to the pair's worker route).
 */
export function resolveVerifierModel(pair) {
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
 * The advertised context limit, in two steps (0.23.0 dropped the explicit
 * pair-field step): the catalog window of the pair's primary Lead (only),
 * then DEFAULT_CONTEXT_LIMIT. The catalog value must be a POSITIVE finite
 * number to count; it is clamped into the context range.
 */
export function resolveContextLimit(pair, { catalog } = {}) {
  const window = Number(catalogEntryFor(catalog, pair?.lead)?.context);
  if (Number.isFinite(window) && window > 0) return normalizeContextLimit(window);
  return DEFAULT_CONTEXT_LIMIT;
}

/** The advertised output limit: same two steps, clamped [256, 65536]. */
export function resolveOutputLimit(pair, { catalog } = {}) {
  const window = Number(catalogEntryFor(catalog, pair?.lead)?.output);
  if (Number.isFinite(window) && window > 0) return normalizeOutputLimit(window);
  return DEFAULT_OUTPUT_LIMIT;
}

/**
 * The catalog output window for one model id (worker/verifier role budget),
 * clamped [256, 65536]; null when the catalog has no positive output window.
 */
export function resolveModelOutputLimit(modelId, { catalog } = {}) {
  const window = Number(catalogEntryFor(catalog, modelId)?.output);
  return Number.isFinite(window) && window > 0 ? normalizeOutputLimit(window) : null;
}

/**
 * Per-role output budgets for a pair: the worker model's catalog window and
 * the verifier model's (defaults to the worker model) catalog window.
 */
export function resolveRoleOutputBudgets(pair, { catalog } = {}) {
  const workerModel = String(pair?.worker || pair?.lead || "").trim();
  const verifierModel = resolveVerifierModel(pair) || workerModel;
  return {
    workerMaxTokens: workerModel ? resolveModelOutputLimit(workerModel, { catalog }) : null,
    verifierMaxTokens: verifierModel ? resolveModelOutputLimit(verifierModel, { catalog }) : null,
  };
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

/**
 * The advertised INPUT modalities of a swarm model, derived from the data
 * path: the client's content all flows to the Coordinator (Lead slot), so
 * the declaration is exactly the PRIMARY Lead's input modalities
 * (["text"] when unknown). Since 0.26.1 there is no image-forwarding lane
 * (the removed legacy Lead->Worker parking lived in the removed coordinator.mjs
 * and Swarm workers only receive text briefs), so the Worker's modality never
 * augments the declaration — advertising an image intake the engine cannot
 * route would invite clients to send images to a text-only Coordinator.
 */
export function resolveInputModalities(pair, { catalog } = {}) {
  const leadInput = catalogEntryFor(catalog, pair?.lead)?.input;
  return Array.isArray(leadInput) && leadInput.length ? [...new Set(leadInput)] : ["text"];
}

/**
 * Validate one raw pair entry (fields: lead, worker, workflow,
 * workflowOptions, enabled). lead and worker must be routable model refs:
 * provider/model, a routing-group ref, or a bare group name/id (an empty or
 * malformed slash id would crash engine construction). 0.28.0: the call id
 * is DERIVED from the model combination (pairComboId) — a raw `id` field on
 * an options row is ignored. The display name is always computed from the
 * mode and the two models. Strategy fields from 0.22 (leadFallbacks,
 * timeouts, budgets, tool ceilings, clientLabel, contextLimit/outputLimit)
 * are no longer pair fields: they are ignored here and never carried into
 * the normalized output. Returns { pair } on success or { error } with a
 * human-readable reason.
 */
export function validatePair(raw, { log } = {}) {
  const emit = typeof log === "function" ? log : () => {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "条目必须是对象" };
  const lead = typeof raw.lead === "string" ? raw.lead.trim() : "";
  const worker = typeof raw.worker === "string" ? raw.worker.trim() : "";
  if (!lead) return { error: "lead 必须是非空模型 id" };
  if (!worker) return { error: `${lead} 的 worker 必须是非空模型 id` };
  if (!isRoutableModelId(lead)) return { error: `lead ${lead} 不是 provider/model 或路由组名形式（如 dumate/kimi-k31、opus-anywhere）` };
  if (!isRoutableModelId(worker)) return { error: `worker ${worker} 不是 provider/model 或路由组名形式（如 workbuddy/hy4flash、opus-anywhere）` };
  if (isSwarmSelfRef(lead) || isSwarmSelfRef(worker)) {
    return { error: `${lead}+${worker}: lead/worker 不能指向 swarm 自身` };
  }
  const id = pairComboId(lead, worker);
  if (!PAIR_ID_PATTERN.test(id)) {
    return { error: `模型组合 ${JSON.stringify(id)} 不能作为调用 id（只允许 1-64 个 [A-Za-z0-9._+-]）` };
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
  // and never carried into normalized output).
  const pair = { id, name: pairDisplayName(lead, worker, workflow), lead, worker };
  if (workflow !== DEFAULT_WORKFLOW) pair.workflow = workflow;
  if (raw.workflowOptions !== undefined && raw.workflowOptions !== null) {
    if (typeof raw.workflowOptions !== "object" || Array.isArray(raw.workflowOptions)) {
      return { error: `${id}: workflowOptions 必须是对象` };
    }
    if (raw.workflowOptions.verifierModel !== undefined && raw.workflowOptions.verifierModel !== null) {
      const rawVerifier = raw.workflowOptions.verifierModel;
      if (typeof rawVerifier !== "string") {
        return { error: `${id}: workflowOptions.verifierModel 必须是 provider/model 或路由组名字符串` };
      }
      const verifier = rawVerifier.trim();
      if (verifier && !isRoutableModelId(verifier)) {
        return { error: `${id}: workflowOptions.verifierModel ${verifier} 不是 provider/model 或路由组名形式` };
      }
      if (verifier && isSwarmSelfRef(verifier)) {
        return { error: `${id}: workflowOptions.verifierModel 不能指向 swarm 自身` };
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
  return { pair };
}

/**
 * Validate a raw list leniently: bad entries are skipped+logged, ids
 * deduplicated (first wins).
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
 * Strict per-entry validation: every row must validate and ids must be unique
 * (no skipping). One bad row fails the whole list.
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
 * The ONE admission rule engine and panel share (0.28.0): every validated
 * row whose workflow is swarm is served — any number of combos can coexist,
 * each identified by its derived call id (pairComboId). A row with another
 * workflow is dropped with one log line; entries must already have passed
 * validatePair (sanitizePairs), which also deduplicates derived ids (first
 * wins).
 */
export function strictSwarmFilter(entries, { log } = {}) {
  const emit = typeof log === "function" ? log : () => {};
  const kept = [];
  for (const pair of Array.isArray(entries) ? entries : []) {
    const raw = typeof pair?.workflow === "string" ? pair.workflow.trim() : "";
    if (raw && !WORKFLOWS.includes(raw)) {
      emit(`pairs: 丢弃组合 ${pair.id}（workflow 必须是 swarm）`);
      continue;
    }
    kept.push(pair);
  }
  return kept;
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
 * Load the configured pairs from the plugin options (0.23.0: the ONLY source
 * of truth — the legacy pairs.json file and the legacy leadModel/workerModel
 * option keys are never read).
 *
 * options:
 *   pairs  the plugin option array (anything else means "not configured")
 *   log    one-line logger for dropped/skipped entries
 *
 * Returns { pairs, droppedCount }: pairs is the admitted list; droppedCount is
 * how many option rows failed validation and were skipped. A missing,
 * non-array or empty option means "not configured" — there is no fallback
 * lane and no sentinel. A non-empty option whose EVERY row failed to parse
 * (pairs empty, droppedCount > 0) is "configured but all invalid" — callers
 * distinguish that from "not configured" (see index.mjs pairForRequest).
 * Never throws and never touches the disk.
 */
export function loadPairs({ pairs, log } = {}) {
  const emit = typeof log === "function" ? log : () => {};
  if (!Array.isArray(pairs)) {
    emit("pairs: options 中没有组合；Swarm 未配置（0.23 起旧 pairs.json 不再读取）");
    return { pairs: [], droppedCount: 0 };
  }
  const sanitized = sanitizePairs(pairs, { log: emit });
  const filtered = strictSwarmFilter(sanitized, { log: emit });
  if (filtered.length === 0 && sanitized.length === 0 && pairs.length === 0) {
    emit("pairs: options 中没有组合；Swarm 未配置（0.23 起旧 pairs.json 不再读取）");
  }
  return { pairs: filtered, droppedCount: pairs.length - filtered.length };
}

/**
 * The effective lead route model ids for one pair, tried in this order by
 * driveLead: exactly the pair's own lead (0.23.0 removed the per-pair
 * leadFallbacks field — no cross-mode derivation existed before either). A
 * hand-built pair with an empty lead yields no route.
 */
export function resolveLeadRoutes(pair) {
  const ownLead = String(pair?.lead ?? "").trim();
  return ownLead ? [ownLead] : [];
}

/** Sanitized short name for a call id: invalid characters collapse to "-". */
function comboSlugPart(modelId) {
  return pairShortName(modelId)
    .replace(/[^A-Za-z0-9._+-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * The call-id suffix for one model combination (0.28.0): the same short
 * names the display name uses — "kimi-k3+flash", or just the lead's short
 * name when both roles are the same model. The id is derived, never stored.
 */
export function pairComboId(lead, worker) {
  const leadName = comboSlugPart(lead);
  const workerName = comboSlugPart(worker);
  if (!leadName) return "";
  return workerName && workerName !== leadName ? `${leadName}+${workerName}` : leadName;
}

/**
 * The display name both roles: "Swarm · k3+hy4flash". When both roles are the
 * same model the second part adds nothing, so it collapses to "Swarm · k3".
 */
export function pairDisplayName(lead, worker, workflow = DEFAULT_WORKFLOW) {
  const combo = pairComboId(lead, worker);
  if (!combo) return "";
  const prefix = WORKFLOW_DISPLAY_NAMES[WORKFLOWS.includes(workflow) ? workflow : DEFAULT_WORKFLOW];
  return `${prefix} · ${combo}`;
}

/** The pair's effective lead fuse: the constant 180 s default (0.23.0). */
export function resolveLeadTimeoutMs() {
  return DEFAULT_LEAD_TIMEOUT_MS;
}

/**
 * The pair's Lead tool ceiling: always null (no ceiling) — 0.23.0 removed the
 * per-pair leadTools field, so the Lead keeps every non-write, non-internal
 * client tool and the Swarm internal tools are appended outside the face.
 */
export function resolveLeadTools() {
  return null;
}

/**
 * The pair's Worker tool ceiling: always null (no ceiling) — 0.23.0 removed
 * the per-pair workerTools field, so the Worker keeps every client tool
 * except the gateway-internal names (writes included: the Worker is the
 * writing role).
 */
export function resolvePairWorkerTools() {
  return null;
}

/**
 * The per-pair engine cache signature: the RESOLVED route list (the pair's
 * own lead) plus the constant lead fuse / tool ceilings (and the worker, which
 * is still a construction input), not the explicit pair config. The
 * coordinator reads those from engine construction (config), not per turn.
 * index.mjs keys its engine Map on this string. options.routes accepts a
 * resolveLeadRoutes result already computed by the caller, so a request does
 * not resolve the list twice. (0.26.1: the imageForward flag left the key;
 * 0.26.2: the historical lead step/cooldown/context-budget constants left the
 * key with their removed legacy lanes.)
 */
export function engineCacheKey(pair, { log, routes, budgets } = {}) {
  const list = Array.isArray(routes) ? routes : resolveLeadRoutes(pair, { log });
  const leadTools = JSON.stringify(resolveLeadTools(pair));
  const workerTools = JSON.stringify(resolvePairWorkerTools(pair));
  const workflow = resolveWorkflow(pair);
  const workflowOptions = JSON.stringify(resolveWorkflowOptions(pair));
  const base = `${JSON.stringify(list)}\n${String(pair?.worker ?? "").trim()}\n${resolveLeadTimeoutMs(pair)}\n${leadTools}\n${workerTools}\n${workflow}\n${workflowOptions}`;
  if (budgets === undefined) return base;
  return `${base}\n${JSON.stringify(budgets)}`;
}

/**
 * The error code for every "this mode cannot serve" refusal. Magpie's retry
 * engine never matches it (it is not a status and names no upstream), and
 * index.mjs maps it to a plain 400 with x-should-retry: false — no failover,
 * no model bench.
 */
export const MODE_ERROR_CODE = "swarm_mode_not_configured";

/**
 * The error code for "combos ARE configured but every row failed to parse"
 * (loadPairs dropped every option row): a distinct refusal from the
 * unconfigured swarm_mode_not_configured so the user is told to fix the
 * existing rows, not to create a combo. Same 400 + x-should-retry: false
 * contract (index.mjs providerFetch maps it identically).
 */
export const PAIRS_ALL_INVALID_ERROR_CODE = "swarm_pairs_all_invalid";

/** A swarm_mode_not_configured Error: refusal kind + user-facing message. */
function modeError(kind, message) {
  const error = new Error(message);
  error.code = MODE_ERROR_CODE;
  error.modeErrorKind = kind;
  return error;
}

/**
 * The pair for a requested call id — ENABLED pairs only, no fallback to
 * another combo (0.22.0). 0.28.0: the id is the combo's derived suffix
 * (pairComboId), e.g. `kimi-k3+flash` for call id `swarm/kimi-k3+flash`.
 * resolution: an exact enabled hit wins; otherwise the refusal is `disabled`
 * (the row exists with enabled:false), `unconfigured` (no pairs configured at
 * all) or `unknown` (a call id that is not a configured combo).
 * Returns { pair, error: null } on a hit, else { pair: null, error }.
 */
export function resolveModePair(pairs, requestedId) {
  const enabledIds = servedPairs(pairs).map((pair) => pair.id);
  const configured = enabledIds.length ? enabledIds.join("、") : "无";
  const wanted = normalizePairId(requestedId);
  const enabled = servedPairs(pairs);
  const hit = enabled.find((pair) => pair.id === wanted);
  if (hit) return { pair: hit, error: null };
  const list = Array.isArray(pairs) ? pairs : [];
  const row = list.find((pair) => pair && pair.id === wanted);
  if (row) {
    return {
      pair: null,
      error: modeError(
        "disabled",
        `Swarm 组合 ${wanted} 已停用（调用 id swarm/${wanted}）。已配置的调用 id：${configured}。请在 Swarm 面板启用后再试。`,
      ),
    };
  }
  if (list.length === 0) {
    return {
      pair: null,
      error: modeError(
        "unconfigured",
        `Swarm 还没有配置任何组合。已配置的调用 id：${configured}。请在 Swarm 面板配置后再试；0.23 起配置只保存在 Magpie 的 Swarm 插件选项里，旧 pairs.json 与旧选项键不再读取。`,
      ),
    };
  }
  return {
    pair: null,
    error: modeError(
      "unknown",
      `Swarm 没有这个调用 id 对应的组合。已配置的调用 id：${configured}。调用 id 由组合的模型短名自动组成（如 swarm/kimi-k3+flash）。`,
    ),
  };
}
