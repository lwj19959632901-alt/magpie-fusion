// gateway/plugin/pairs.mjs — three fixed modes, one Lead+Worker combo each.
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
// Weave serves exactly three call ids — weave/fusion, weave/swarm,
// weave/advisor — one combo per workflow, and the model id IS the workflow
// name (users cannot edit ids). Only a mode that is both configured (has a
// lead) and enabled is registered with Magpie and served; a request for an
// unconfigured, disabled or unknown id gets an explicit error, never a
// fallback to another combo (see resolveModePair).
//
// The engine and the panel share ONE admission rule (strictThreeModeFilter):
// a row serves only when its id IS its workflow (fusion/swarm/advisor, the
// workflow defaulting to fusion when absent). A hand-edited options.pairs row
// like { id: "auto", ... } is dropped with one log line here and is simply
// not shown by the panel — it can never be renamed into service behind the
// panel's back.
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
// 🔴 self-loop: a pair whose lead/worker provider segment is "weave" (or the
// legacy "fusion") would route the outbound call straight back into this
// plugin, so those entries are refused (routes.mjs refuses them again at
// request time).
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
// Lead step budget: the per-segment Lead loop budget driveLead burns in
// coordinator.mjs is the constant DEFAULT_MAX_LEAD_STEPS (8). 🔴 Same value,
// TWO layers: this constant and coordinator.mjs's clampLeadSteps default (the
// gateway root must not import plugin constants) — change both together.
//
// Lead route cooldown (Stage 2 cost guardrail): how long a lead route that
// just failed switchably is benched before the next turn may dial it again —
// the constant DEFAULT_LEAD_COOLDOWN_MS (60000). 🔴 Same default, TWO layers:
// coordinator.mjs's clampLeadCooldownMs. The resolved value enters
// engineCacheKey, because the coordinator reads it at construction.
//
// Lead context aging (Stage 3): the byte cap for the serialized Lead request
// is the constant DEFAULT_LEAD_CONTEXT_BUDGET_BYTES (1000000 — a cost cap,
// not a model window). Over budget the coordinator replaces the OLDEST
// tool_result contents with a stable placeholder. 🔴 Same default, TWO
// layers: coordinator.mjs's clampLeadContextBudgetBytes.
//
// Lead/Worker tool ceilings: none (null) — both client tool faces keep their
// historical shape; the fusion tools are appended outside them.

import os from "node:os";
import path from "node:path";

export const PAIRS_DIRNAME = ".magpie-fusion";
/** The plugin's data directory under `home` (engine store; pairs no longer live here). */
export function fusionDataDir(home) {
  return path.join(home, PAIRS_DIRNAME);
}

/**
 * Lenient id shape for reading option rows. Writes from the panel are
 * stricter: the id must equal its workflow name.
 */
export const PAIR_ID_PATTERN = /^[A-Za-z0-9._-]{1,40}$/;
export const WEAVE_PROVIDER_SEGMENT = "weave";
/** Pre-0.21.0 provider id; still refused as a self-route so old configs cannot loop. */
export const LEGACY_PROVIDER_SEGMENT = "fusion";
const SELF_PROVIDER_SEGMENTS = Object.freeze([WEAVE_PROVIDER_SEGMENT, LEGACY_PROVIDER_SEGMENT]);
/** Catalog provider prefixes Magpie gives routing-group entries. */
export const ROUTING_GROUP_PROVIDERS = Object.freeze(["group", "auto"]);
/** The lead-call fuse: 180 s — 120 s would cut healthy slow reasoners mid-turn. */
export const DEFAULT_LEAD_TIMEOUT_MS = 180_000;
/**
 * The per-segment Lead step budget. 🔴 Same value, TWO layers: this constant
 * and coordinator.mjs's clampLeadSteps default (the gateway root must not
 * import plugin constants). Change both together.
 */
export const DEFAULT_MAX_LEAD_STEPS = 8;
/**
 * Lead route cooldown: the 60 s bench after a switchable failure. 🔴 Same
 * default, TWO layers: this constant and coordinator.mjs's clampLeadCooldownMs
 * default (the gateway root must not import plugin constants). Change both
 * together.
 */
export const DEFAULT_LEAD_COOLDOWN_MS = 60_000;
/**
 * Lead context budget (Stage 3): a COST cap on the serialized Lead request
 * (not a model window — both supported Leads advertise 1M tokens). 🔴 Same
 * default, TWO layers: this constant and coordinator.mjs's
 * clampLeadContextBudgetBytes default (the gateway root must not import
 * plugin constants). Change both together.
 */
export const DEFAULT_LEAD_CONTEXT_BUDGET_BYTES = 1_000_000;
/** Advertised model limits: the historical AUTO_MODEL values are the defaults. */
export const DEFAULT_CONTEXT_LIMIT = 200_000;
export const MIN_CONTEXT_LIMIT = 8_000;
export const MAX_CONTEXT_LIMIT = 4_000_000;
export const DEFAULT_OUTPUT_LIMIT = 8_192;
export const MIN_OUTPUT_LIMIT = 256;
export const MAX_OUTPUT_LIMIT = 65_536;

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
    verifierModel: Object.freeze({ kind: "model" }),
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
 * The optional verifier model override (a routable model ref), trimmed, or ""
 * (fall back to the pair's worker route). Fusion and swarm both accept the
 * option (normalizeWorkflowOptions drops it for other workflows and for
 * non-swarm/fusion pairs).
 */
export function resolveVerifierModel(pair) {
  const workflow = resolveWorkflow(pair);
  if (workflow !== "swarm" && workflow !== "fusion") return "";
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
 * Lead's input modalities (["text"] when unknown); image is added only when
 * forwarding is on, because then image blocks reach the pair through the
 * Worker path.
 */
export function resolveInputModalities(pair, { catalog } = {}) {
  const leadInput = catalogEntryFor(catalog, pair?.lead)?.input;
  const input = Array.isArray(leadInput) && leadInput.length ? [...new Set(leadInput)] : ["text"];
  if (resolveImageForward(pair, { catalog }) && !input.includes("image")) input.push("image");
  return input;
}

/**
 * Validate one raw pair entry (0.23.0 field set: id/lead/worker/workflow/
 * workflowOptions/enabled). lead and worker must be routable model refs:
 * provider/model, a routing-group ref, or a bare group name/id (an empty or
 * malformed slash id would crash engine construction). Strategy fields from
 * 0.22 (leadFallbacks, timeouts, budgets, tool ceilings, clientLabel,
 * contextLimit/outputLimit) are no longer pair fields: they are ignored here
 * and never carried into the normalized output. The display name is always
 * computed from the mode and the two models. Returns { pair } on success or
 * { error } with a human-readable reason.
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
  // and never carried into normalized output).
  const pair = { id, name: pairDisplayName(lead, worker, workflow), lead, worker };
  if (workflow !== DEFAULT_WORKFLOW) pair.workflow = workflow;
  if (raw.workflowOptions !== undefined && raw.workflowOptions !== null) {
    if (typeof raw.workflowOptions !== "object" || Array.isArray(raw.workflowOptions)) {
      return { error: `${id}: workflowOptions 必须是对象` };
    }
    if ((workflow === "swarm" || workflow === "fusion") && raw.workflowOptions.verifierModel !== undefined && raw.workflowOptions.verifierModel !== null) {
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
 * The ONE admission rule engine and panel share (0.23.0): a row serves only
 * when its id IS its workflow — id ∈ fusion/swarm/advisor and the workflow
 * (defaulting to fusion when absent) equals the id. Every other validated row
 * (a legacy "auto", an id naming another mode than its workflow, any custom
 * id) is dropped with one log line; a hand-edited options.pairs can never be
 * renamed into service behind the panel's back. Output keeps the fixed mode
 * order fusion, swarm, advisor; entries must already have passed validatePair
 * (sanitizePairs), which also deduplicates ids (first wins).
 */
export function strictThreeModeFilter(entries, { log } = {}) {
  const emit = typeof log === "function" ? log : () => {};
  const kept = new Map();
  for (const pair of Array.isArray(entries) ? entries : []) {
    const workflow = resolveWorkflow(pair);
    if (!WORKFLOWS.includes(pair.id) || pair.id !== workflow) {
      emit(`pairs: 丢弃组合 ${pair.id}（0.23 只服务三个固定模式：id 必须是 fusion/swarm/advisor 且等于它的 workflow）`);
      continue;
    }
    kept.set(pair.id, pair);
  }
  return WORKFLOWS.filter((mode) => kept.has(mode)).map((mode) => kept.get(mode));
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
 * Returns { pairs }. A missing, non-array, empty or fully-filtered option all
 * mean "not configured" — there is no fallback lane and no sentinel. Never
 * throws and never touches the disk.
 */
export function loadPairs({ pairs, log } = {}) {
  const emit = typeof log === "function" ? log : () => {};
  if (!Array.isArray(pairs)) {
    emit("pairs: options 中没有组合；三个调用 id 均未配置（0.23 起旧 pairs.json 不再读取）");
    return { pairs: [] };
  }
  const sanitized = sanitizePairs(pairs, { log: emit });
  const filtered = strictThreeModeFilter(sanitized, { log: emit });
  if (filtered.length === 0 && sanitized.length === 0 && pairs.length === 0) {
    emit("pairs: options 中没有组合；三个调用 id 均未配置（0.23 起旧 pairs.json 不再读取）");
  }
  return { pairs: filtered };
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

/** The pair's effective lead fuse: the constant 180 s default (0.23.0). */
export function resolveLeadTimeoutMs() {
  return DEFAULT_LEAD_TIMEOUT_MS;
}

/**
 * The pair's effective Lead step budget: the constant 8. 🔴 Same value, two
 * layers: coordinator.mjs's clampLeadSteps default is the engine side of this
 * default (the gateway root must not import plugin constants) — change both
 * together.
 */
export function resolveMaxLeadSteps() {
  return DEFAULT_MAX_LEAD_STEPS;
}

/**
 * The pair's effective lead route cooldown: the constant 60 s default.
 * 🔴 Same default, two layers: coordinator.mjs's clampLeadCooldownMs (see the
 * pairs.mjs DEFAULT_LEAD_COOLDOWN_MS comment).
 */
export function resolveLeadCooldownMs() {
  return DEFAULT_LEAD_COOLDOWN_MS;
}

/**
 * The pair's effective Lead context budget: the constant 1 MB default.
 * 🔴 Same default, two layers: coordinator.mjs's clampLeadContextBudgetBytes
 * (see the pairs.mjs DEFAULT_LEAD_CONTEXT_BUDGET_BYTES comment).
 */
export function resolveLeadContextBudgetBytes() {
  return DEFAULT_LEAD_CONTEXT_BUDGET_BYTES;
}

/**
 * The pair's Lead tool ceiling: always null (no ceiling) — 0.23.0 removed the
 * per-pair leadTools field, so the Lead keeps every non-write, non-internal
 * client tool and the five fusion tools are appended outside the face.
 */
export function resolveLeadTools() {
  return null;
}

/**
 * The pair's Worker tool ceiling: always null (no ceiling) — 0.23.0 removed
 * the per-pair workerTools field, so the Worker keeps every client tool
 * except the gateway-internal names (writes included: the Worker is the
 * writing role).
 *
 * 🔴 Named resolvePairWorkerTools on purpose: gateway/worker.mjs already
 * exports an env-based resolveWorkerTools (re-exported by coordinator.mjs),
 * and both resolve to null — a wrong import between the two would be silent,
 * so the names must not be interchangeable.
 */
export function resolvePairWorkerTools() {
  return null;
}

/**
 * The per-pair engine cache signature: the RESOLVED route list (the pair's
 * own lead) plus the constant timeout / step budget / cooldown / context
 * budget / tool ceilings (and the worker, which is still a construction
 * input), not the explicit pair config. The coordinator reads those from
 * engine construction (config), not per turn. index.mjs keys its engine Map
 * on this string. options.routes accepts a resolveLeadRoutes result already
 * computed by the caller, so a request does not resolve the list twice.
 * options.imageForward is the pair's image-forwarding flag
 * (resolveImageForward); it enters the key because the coordinator reads it
 * from engine construction, so a catalog flip that changes it must rebuild
 * the engine. 🔴 Every call site must pass the SAME resolved flag for the
 * same pair state: index.mjs computes it once from the catalog snapshot and
 * hands it to both ensureEngine and retireReplacedEngines — a mismatch would
 * retire every engine on each pairs edit.
 */
export function engineCacheKey(pair, { log, routes, imageForward } = {}) {
  const list = Array.isArray(routes) ? routes : resolveLeadRoutes(pair, { log });
  const leadTools = JSON.stringify(resolveLeadTools(pair));
  const workerTools = JSON.stringify(resolvePairWorkerTools(pair));
  const workflow = resolveWorkflow(pair);
  const workflowOptions = JSON.stringify(resolveWorkflowOptions(pair));
  return `${JSON.stringify(list)}\n${String(pair?.worker ?? "").trim()}\n${resolveLeadTimeoutMs(pair)}\n${resolveMaxLeadSteps(pair)}\n${resolveLeadCooldownMs(pair)}\n${resolveLeadContextBudgetBytes(pair)}\n${leadTools}\n${workerTools}\n${imageForward === true ? "1" : "0"}\n${workflow}\n${workflowOptions}`;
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
 */
export function resolveModePair(pairs, requestedId) {
  const enabledIds = servedPairs(pairs).map((pair) => pair.id);
  const configured = enabledIds.length ? enabledIds.join("、") : "无";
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
        `Weave 的 ${wanted} 模式还没有配置（调用 id weave/${wanted}）。已配置的调用 id：${configured}。请在 Weave 面板配置后再试；0.23 起配置只保存在 Magpie 的 Weave 插件选项里，旧 pairs.json 与旧选项键不再读取。`,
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
