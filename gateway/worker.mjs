// gateway/worker.mjs — the Worker LLM loop that lives inside the gateway.
//
// Apache-2.0. Semantics are adapted from dsh-model-fusion 0.2.11
// host/native-worker.ts:63-166 (start / continue / settle / stop): the Worker
// is an independent, persistent, continuable context whose turn ends only when
// it submits a report; feedback continues the same context instead of starting
// a new one. The execution body is entirely replaced — there is no
// ctx.subagents here. The Worker's tool calls are NOT executed by the gateway:
// step() returns them, the session bridge injects them into the current
// response, and ingest() feeds the client's tool_result back as the next
// observation. That is the "会话代理 v1" contract in the port plan.
//
// Deliberate v1 simplifications (recorded as deviations):
//   * `settle` (native-worker.ts:132-166) becomes "a swarm_submit_result ends
//     the Worker turn"; an implementation report is never awaited in-process
//     while a client tool call is outstanding.
//   * `stop` becomes abort(): the pending map is cleared and the next step()
//     reports {kind:'aborted'}; the loop is not restarted automatically.
//   * the Worker has no separate persistence handle: its message list is
//     in-memory for the life of the gateway process (a restart loses the
//     suspended Worker, which the session bridge reports as "unknown").

import { swarmError } from "../src/paths.mjs";
import { elideOldToolResults } from "./context-budget.mjs";

/** DEFAULT_POLICY from coordinator.ts:158-161 (commandMaxSeconds is unused in Stage 2). */
export const DEFAULT_POLICY = Object.freeze({ maxWorkerSteps: 150, maxReworkRounds: 3, commandMaxSeconds: 600 });

/** The internal tool that concludes a Worker turn (agent-facing name). */
export const SUBMIT_TOOL = "swarm_submit_result";
/** Worker-side read-only state tool (model-like prompt refers to it). */
export const READ_STATE_TOOL = "swarm_read_state";

/** The internal tool that submits a structured verification report (0.14 §A). */
export const VERIFICATION_SUBMIT_TOOL = "swarm_submit_verification";
/** Statuses a verifier may report for one frozen check (contract §A2). */
export const VERIFICATION_CHECK_STATUSES = Object.freeze(["passed", "failed", "error", "skipped"]);

/** statuses a Worker report may carry (contracts.ts:156-168). */
export const REPORT_STATUSES = Object.freeze(["completed", "blocked", "needs-decision"]);

const MAX_SUMMARY_CHARS = 16_000;
const MAX_UNRESOLVED = 30;
const MAX_UNRESOLVED_ITEM_CHARS = 500;
const TRUNCATION_SUFFIX = "…（已截断）";
const MAX_VERIFICATION_SUMMARY_CHARS = 2000;

/** Truncate bounded text with an explicit marker (idempotent). */
function clipText(text, maxChars) {
  if (typeof text !== "string" || text.length <= maxChars) return text;
  return text.slice(0, Math.max(0, maxChars - TRUNCATION_SUFFIX.length)) + TRUNCATION_SUFFIX;
}

/** Default transport retry budget per Worker step: 1 retry = 2 attempts. */
export const DEFAULT_MAX_TRANSPORT_RETRIES = 1;
/** Default base backoff for a transient transport retry (jittered 100-300 ms). */
export const DEFAULT_RETRY_DELAY_MS = 200;

/**
 * Is this a transient transport failure the Worker should retry once? Only
 * network unreachable, the per-call fuse timing out, and an HTTP status >= 500
 * qualify. Client aborts, malformed bodies, stream-protocol failures and 4xx
 * answers are deterministic and must never be retried (a 429 in particular
 * would just burn the rate limit again). A gateway X-Should-Retry: false or a
 * positive Retry-After also wins over the sub-second bounded retry: the
 * upstream asked not to be retried or named a wait this budget cannot honor.
 * Conservative by design: a llm_upstream_status without a numeric status is
 * not retried.
 */
function isTransientTransportError(err, signal) {
  if (signal?.aborted) return false;
  const code = err?.code;
  if (code === "AbortError" || code === "llm_aborted" || err?.name === "AbortError") return false;
  if (err?.details?.shouldRetry === false) return false;
  if (Number.isFinite(err?.details?.retryAfterMs) && err.details.retryAfterMs > 0) return false;
  if (code === "llm_upstream_unreachable" || code === "llm_timeout") return true;
  if (code === "llm_upstream_status") {
    const status = err?.details?.status ?? err?.status ?? null;
    return typeof status === "number" && status >= 500;
  }
  return false;
}

/** Jittered retry delay: base * [0.5, 1.5], never negative; 0 stays 0 (tests). */
function retryDelayFor(baseMs) {
  if (!(baseMs > 0)) return 0;
  return Math.max(1, Math.round(baseMs * (0.5 + Math.random())));
}

/**
 * Wait `delayMs`, but resolve "aborted" immediately when `signal` aborts or a
 * registered internal cancel (loop.abort()) fires — clearing the timer so
 * neither the timer nor the listener outlives a turn.
 */
function waitForRetryDelay(delayMs, signal, registerCancel) {
  if (!(delayMs > 0)) return Promise.resolve(signal?.aborted === true ? "aborted" : "elapsed");
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let unsubscribe = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      if (typeof unsubscribe === "function") {
        try {
          unsubscribe();
        } catch {
          // Already unregistered.
        }
      }
      resolve(result);
    };
    const onAbort = () => finish("aborted");
    if (signal?.aborted) {
      finish("aborted");
      return;
    }
    timer = setTimeout(() => finish("elapsed"), delayMs);
    timer.unref?.();
    signal?.addEventListener?.("abort", onAbort, { once: true });
    if (typeof registerCancel === "function") unsubscribe = registerCancel(onAbort);
  });
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Resolve the Worker route. `SWARM_GATEWAY_WORKER=provider/model` (split at the
 * first "/" so model ids may contain slashes); absent => the Lead route (v1
 * single-model fallback, recorded so the status page can warn about it).
 */
export function resolveWorkerRoute({ env = process.env, lead } = {}) {
  const spec = String(env.SWARM_GATEWAY_WORKER ?? "").trim();
  if (!spec) return { providerId: lead?.providerId ?? null, modelId: lead?.modelId ?? null, reason: "defaults_to_lead" };
  const cut = spec.indexOf("/");
  const providerId = cut > 0 ? spec.slice(0, cut).trim() : "";
  const modelId = cut > 0 ? spec.slice(cut + 1).trim() : "";
  if (!providerId || !modelId) {
    throw swarmError("worker_route_invalid", `SWARM_GATEWAY_WORKER 必须是 provider/model，收到 "${spec}"`, { got: spec });
  }
  return { providerId, modelId, reason: null };
}

/**
 * Worker tool ceiling from config. Absent/`*` => every tool the client offered
 * (Stage 2 default; Stage 3 narrows this). A comma-separated list intersects.
 */
export function resolveWorkerTools({ env = process.env } = {}) {
  const raw = String(env.SWARM_GATEWAY_WORKER_TOOLS ?? "").trim();
  if (!raw || raw === "*") return null;
  return raw
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
}

/** Validate + normalize a swarm_submit_result payload. Throws a SwarmError. */
export function normalizeWorkerReport(input) {
  if (!isPlainObject(input)) throw swarmError("report_invalid", "swarm_submit_result 需要对象参数");
  const status = typeof input.status === "string" ? input.status.trim() : "";
  if (!REPORT_STATUSES.includes(status)) {
    throw swarmError("report_invalid_status", `status 必须是 ${REPORT_STATUSES.join(" / ")}，收到 "${status}"`, { got: status });
  }
  const summary = typeof input.summary === "string" ? input.summary : "";
  if (!summary.trim()) throw swarmError("report_invalid_summary", "summary 不能为空");
  if (summary.length > MAX_SUMMARY_CHARS) {
    throw swarmError("report_too_large", `summary 超过 ${MAX_SUMMARY_CHARS} 字符`, { length: summary.length });
  }
  const unresolvedRaw = input.unresolved === undefined ? [] : input.unresolved;
  if (!Array.isArray(unresolvedRaw)) throw swarmError("report_invalid_unresolved", "unresolved 必须是字符串数组");
  const unresolved = unresolvedRaw
    .filter((item) => typeof item === "string" && item.trim() !== "")
    .map((item) => clipText(item.trim(), MAX_UNRESOLVED_ITEM_CHARS));
  if (unresolved.length > MAX_UNRESOLVED) {
    throw swarmError("report_too_large", `unresolved 超过 ${MAX_UNRESOLVED} 条`, { length: unresolved.length });
  }
  return { summary, status, unresolved };
}

/**
 * Validate + normalize a swarm_submit_verification payload (contract §A2/A4).
 *
 * `checks` is the frozen work-order check list. The submitted report must cover
 * every frozen check id exactly once (no unknown ids, no duplicates). Returns
 * `{ summary, checks: [{ id, status, exitCode, summary }] }` in frozen check
 * order; throws a SwarmError with code `verification_report_invalid` whose
 * details name the offending ids/fields otherwise.
 */
export function normalizeVerificationReport(input, checks = []) {
  const frozen = Array.isArray(checks) ? checks : [];
  const frozenIds = [];
  for (const check of frozen) {
    if (check && typeof check.id === "string" && check.id && !frozenIds.includes(check.id)) frozenIds.push(check.id);
  }
  const frozenSet = new Set(frozenIds);
  const details = { missing: [], unknown: [], duplicate: [], badStatus: [], badSummary: [], badExitCode: [] };
  const reject = (message) => {
    const out = {};
    for (const [key, value] of Object.entries(details)) if (value.length) out[key] = value;
    throw swarmError("verification_report_invalid", message, out);
  };

  if (!isPlainObject(input)) reject("swarm_submit_verification 需要对象参数");

  const summary = typeof input.summary === "string" ? input.summary.trim() : "";
  if (!summary) details.badSummary.push({ field: "summary", length: 0 });
  else if (summary.length > MAX_VERIFICATION_SUMMARY_CHARS) details.badSummary.push({ field: "summary", length: summary.length });

  if (!Array.isArray(input.checks)) {
    for (const id of frozenIds) details.missing.push(id);
    reject("checks 必须是数组，并覆盖每个冻结 check id 恰好一次");
  }

  const seen = new Set();
  const byId = new Map();
  for (const entry of input.checks) {
    if (!isPlainObject(entry)) {
      details.unknown.push("");
      continue;
    }
    const id = typeof entry.id === "string" ? entry.id : "";
    if (!id || !frozenSet.has(id)) {
      details.unknown.push(id);
      continue;
    }
    if (seen.has(id)) {
      if (!details.duplicate.includes(id)) details.duplicate.push(id);
      continue;
    }
    seen.add(id);

    const status = typeof entry.status === "string" ? entry.status : "";
    if (!VERIFICATION_CHECK_STATUSES.includes(status)) details.badStatus.push({ id, status });

    let exitCode = null;
    if (entry.exitCode !== undefined && entry.exitCode !== null) {
      if (typeof entry.exitCode === "number" && Number.isInteger(entry.exitCode)) exitCode = entry.exitCode;
      else details.badExitCode.push({ id, exitCode: entry.exitCode });
    }

    let checkSummary = "";
    if (entry.summary !== undefined && entry.summary !== null) {
      if (typeof entry.summary !== "string") {
        details.badSummary.push({ id, length: 0 });
      } else {
        checkSummary = entry.summary.trim();
        if (checkSummary.length > MAX_VERIFICATION_SUMMARY_CHARS) details.badSummary.push({ id, length: checkSummary.length });
      }
    }
    if ((status === "failed" || status === "error") && !checkSummary) {
      details.badSummary.push({ id, length: 0 });
    }
    byId.set(id, { id, status, exitCode, summary: checkSummary });
  }

  for (const id of frozenIds) if (!seen.has(id)) details.missing.push(id);
  if (Object.values(details).some((list) => list.length > 0)) reject("swarm_submit_verification 校验失败");

  return {
    summary,
    checks: frozenIds.map((id) => byId.get(id)),
  };
}

/**
 * Create a Worker loop (a step machine, not a running promise):
 *
 *   start(brief, blocks)       -> messages = [user: [text: brief, ...blocks]] ([user: brief] when no blocks)
 *   step()                     -> {kind:'tools'|'report'|'incomplete'|'limit'|'aborted'|'error'}
 *   ingest(toolResults)        -> append the client's results as the next user message
 *   abort(reason)              -> drop the turn
 *
 * options:
 *   route            {providerId, modelId, baseUrl, apiKey}
 *   system           Worker role prompt (prompts/model-worker.md)
 *   tools            anthropic tool array the Worker may use (already narrowed)
 *   callLlm          async ({route, messages, system, tools, maxTokens, signal, temperature, topP, thinking}) => callMessages result
 *   maxSteps         Worker-step budget (DEFAULT_POLICY.maxWorkerSteps)
 *   maxTokens        per-call max_tokens
 *   temperature      passthrough from the client body (llm.mjs drops non-finite)
 *   topP             passthrough from the client body
 *   thinking         anthropic thinking object passthrough ({type:"enabled"|"disabled"});
 *                    the client slider's low/high/max all arrive as enabled today
 *   onCall           ({step, status, tools, durationMs, usage, error}) => void
 *   readState        () => object (swarm_read_state payload)
 *   internalToolNames Set of gateway-internal tool names (submit/read_state)
 *   submitTool       name of the internal submit tool (default SUBMIT_TOOL)
 *   normalizeSubmit  (input) => report; throws on invalid input (default normalizeWorkerReport)
 *   internalToolHandlers  { [toolName]: (input) => string | object | Promise<...> }
 *                    additional gateway-internal tools answered in-process
 *                    (never emitted to the client)
 *   requireToolCallBeforeSubmit  when true, a submitTool call is rejected
 *                    until at least one external tool call was emitted
 *   maxTransportRetries  bounded retry count for transient transport errors
 *                    (default 1 = 2 attempts; 0 disables)
 *   retryDelayMs     base backoff for that retry (default 200, jittered
 *                    [0.5, 1.5]; 0 = immediate, test-friendly)
 */
export function createWorkerLoop(options = {}) {
  const route = options.route ?? null;
  const system = options.system ?? "";
  const callLlm = options.callLlm;
  const onCall = typeof options.onCall === "function" ? options.onCall : () => {};
  const readState = typeof options.readState === "function" ? options.readState : () => ({ phase: "unknown" });
  const submitTool = typeof options.submitTool === "string" && options.submitTool ? options.submitTool : SUBMIT_TOOL;
  const normalizeSubmit = typeof options.normalizeSubmit === "function" ? options.normalizeSubmit : normalizeWorkerReport;
  const internalToolHandlers = isPlainObject(options.internalToolHandlers) ? options.internalToolHandlers : {};
  const requireToolCallBeforeSubmit = options.requireToolCallBeforeSubmit === true;
  const maxSteps = Number.isFinite(options.maxSteps) && options.maxSteps > 0 ? Math.floor(options.maxSteps) : DEFAULT_POLICY.maxWorkerSteps;
  const maxTokens = Number.isFinite(options.maxTokens) && options.maxTokens > 0 ? Math.floor(options.maxTokens) : 8192;
  // Sampling/thinking passthrough, aligned with the coordinator's lead call:
  // llm.mjs itself validates (finite numbers; thinking.type enabled|disabled),
  // so the worker just forwards whatever the client sent.
  const temperature = options.temperature;
  const topP = options.topP;
  const thinking = options.thinking;
  // Bounded transport retry (0.13.0): one retry by default for transient
  // errors only; tests can set retryDelayMs: 0 to run without backoff.
  const maxTransportRetries = Number.isFinite(options.maxTransportRetries)
    ? Math.min(10, Math.max(0, Math.floor(options.maxTransportRetries)))
    : DEFAULT_MAX_TRANSPORT_RETRIES;
  const retryDelayMs = Number.isFinite(options.retryDelayMs)
    ? Math.max(0, Math.floor(options.retryDelayMs))
    : DEFAULT_RETRY_DELAY_MS;
  let tools = Array.isArray(options.tools) ? options.tools : [];
  const allowed = new Set(tools.map((tool) => tool.name).filter(Boolean));
  const internalNames = new Set([READ_STATE_TOOL, ...Object.keys(internalToolHandlers).filter((name) => typeof internalToolHandlers[name] === "function")]);

  let messages = [];
  let steps = 0;
  let toolCallsEmitted = 0;
  let aborted = null;
  let finished = false;
  // Cancels a pending retry backoff when abort() is called mid-wait.
  const abortWaiters = new Set();

  function record(entry) {
    onCall({ step: steps, route, ...entry });
  }

  function pushAssistant(content) {
    messages.push({ role: "assistant", content });
  }

  function pushResults(blocks) {
    messages.push({ role: "user", content: blocks });
    // Bound the transcript (worker AND verifier share this loop): old large
    // tool results are elided once the context crosses the high-water mark.
    // Internal swarm_* results stay protected by name on this side.
    messages = elideOldToolResults(messages, { protectSwarmNames: true }).messages;
  }

  /** Answer one gateway-internal tool call in-process (never emitted to the client). */
  async function answerInternalCall(call) {
    try {
      const input = call.input ?? {};
      if (call.name === READ_STATE_TOOL && typeof internalToolHandlers[READ_STATE_TOOL] !== "function") {
        return { type: "tool_result", tool_use_id: call.id, content: JSON.stringify(readState()) };
      }
      const handler = internalToolHandlers[call.name];
      const value = await handler(input);
      const content = typeof value === "string" ? value : JSON.stringify(value ?? null);
      return { type: "tool_result", tool_use_id: call.id, content };
    } catch (err) {
      return {
        type: "tool_result",
        tool_use_id: call.id,
        is_error: true,
        content: `内部工具 ${call.name} 执行失败：${err?.message ?? err}`,
      };
    }
  }

  /** Internal retry budget per step: an invalid submit or unknown tool gets corrected by the model. */
  async function stepWithRetries(signal) {
    let retries = 0;
    for (;;) {
      if (aborted) return { kind: "aborted", reason: aborted };
      if (finished) return { kind: "aborted", reason: "already-finished" };
      if (steps >= maxSteps) return { kind: "limit", maxSteps };
      steps += 1;
      let response;
      let transportRetries = 0;
      for (;;) {
        try {
          response = await callLlm({ route, system, messages, tools, maxTokens, signal, temperature, topP, thinking });
          break;
        } catch (err) {
          record({ status: "error", tools: [], error: String(err?.message ?? err) });
          const canRetry =
            transportRetries < maxTransportRetries &&
            !aborted &&
            !signal?.aborted &&
            isTransientTransportError(err, signal);
          if (!canRetry) return { kind: "error", error: err, message: String(err?.message ?? err) };
          transportRetries += 1;
          const waited = await waitForRetryDelay(retryDelayFor(retryDelayMs), signal, (cancel) => {
            abortWaiters.add(cancel);
            return () => abortWaiters.delete(cancel);
          });
          if (aborted) return { kind: "aborted", reason: aborted };
          if (waited === "aborted" || signal?.aborted) {
            return { kind: "error", error: err, message: String(err?.message ?? err) };
          }
        }
      }
      const content = Array.isArray(response.content) ? response.content : [];
      const text = typeof response.text === "string" ? response.text : "";
      const toolUses = Array.isArray(response.toolUses) ? response.toolUses : [];
      // Truncation signal (0.23.3): llm.mjs passes the upstream stop_reason
      // through; max_tokens means the output was cut mid-answer. Encoded as a
      // distinct status so gateway_worker_calls needs no new column; degraded
      // (answered-but-empty) rides the record unchanged — a transport error is
      // a different beast and keeps its own status.
      const truncated = response.stopReason === "max_tokens";
      record({
        status: toolUses.length ? "tool_use" : truncated ? "truncated" : "text",
        tools: toolUses.map((call) => call.name),
        durationMs: response.durationMs,
        usage: response.usage,
        degraded: response.degraded === true,
      });
      if (!toolUses.length) {
        pushAssistant(content);
        return { kind: "incomplete", text, truncated, usage: response.usage };
      }

      const submit = toolUses.find((call) => call.name === submitTool);
      if (submit) {
        pushAssistant(content);
        let rejection = null;
        let report = null;
        if (requireToolCallBeforeSubmit && toolCallsEmitted === 0) {
          rejection = swarmError(
            "submit_requires_tool_call",
            `尚未通过工具运行任何验收命令；请先运行冻结的 checks，再调用 ${submitTool}`,
          );
        }
        if (!rejection) {
          try {
            report = normalizeSubmit(submit.input);
          } catch (err) {
            rejection = err;
          }
        }
        if (!rejection) {
          finished = true;
          return { kind: "report", report, text, usage: response.usage };
        }
        retries += 1;
        if (retries > 2) return { kind: "error", error: rejection, message: String(rejection?.message ?? rejection) };
        const message = `您的 ${submitTool} 被拒绝：${rejection?.message ?? rejection}。请修正后重新提交。`;
        pushResults(
          toolUses.map((call) =>
            call === submit || call.id === submit.id
              ? { type: "tool_result", tool_use_id: call.id, is_error: true, content: message }
              : {
                  type: "tool_result",
                  tool_use_id: call.id,
                  is_error: true,
                  content: `本步包含被拒绝的 ${submitTool} 调用，其余工具调用未执行；请修正后重新提交。`,
                },
          ),
        );
        continue;
      }

      // Internal tools: answered in-process, never emitted to the client.
      const internalCalls = toolUses.filter((call) => internalNames.has(call.name));
      const external = toolUses.filter((call) => !internalNames.has(call.name));
      if (internalCalls.length) {
        pushAssistant(content);
        // Every tool_use of one assistant message needs a result before the
        // next request. A mixed step cannot emit the external calls (that would
        // be half a step), so they get an explicit error and are retried.
        const names = [...new Set(internalCalls.map((call) => call.name))];
        const mixedMessage = `同一步里不要混用 ${names.join("、")} 和普通工具；请在下一步单独调用普通工具。`;
        const results = await Promise.all(
          toolUses.map(async (call) => {
            if (internalNames.has(call.name)) return answerInternalCall(call);
            return {
              type: "tool_result",
              tool_use_id: call.id,
              is_error: true,
              content: mixedMessage,
            };
          }),
        );
        pushResults(results);
        continue;
      }

      const unknown = external.filter((call) => !allowed.has(call.name));
      if (unknown.length) {
        retries += 1;
        pushAssistant(content);
        // Answer every call so the transcript stays valid; the known ones are
        // recorded as skipped rather than silently dropped.
        pushResults(
          external.map((call) =>
            allowed.has(call.name)
              ? {
                  type: "tool_result",
                  tool_use_id: call.id,
                  is_error: true,
                  content: "本步包含不可用的工具调用，整步被拒绝；请在下一步重新调用。",
                }
              : {
                  type: "tool_result",
                  tool_use_id: call.id,
                  is_error: true,
                  content:
                    `工具 "${call.name}" 不在本会话的工具面内（可用：${[...allowed].join(", ") || "无"}）。` +
                    `不要发明工具名：改用可用工具，或用 ${submitTool} 汇报你无法完成的部分。`,
                },
          ),
        );
        if (retries > 2) {
          return {
            kind: "error",
            message: `Worker 连续使用未知工具：${unknown.map((call) => call.name).join(", ")}`,
            error: swarmError("worker_unknown_tool", "Worker 请求了会话工具面之外的名称"),
          };
        }
        continue;
      }

      pushAssistant(content);
      toolCallsEmitted += external.length;
      return {
        kind: "tools",
        calls: external.map((call) => ({
          workerToolUseId: call.id,
          name: call.name,
          input: call.input ?? {},
        })),
        text,
        usage: response.usage,
      };
    }
  }

  return {
    /**
     * Reset the context to one opening user message: the brief, optionally
     * followed by `blocks` (the images forwarded off the Lead path). With no
     * blocks the content stays the historical plain string, so a pair without
     * image forwarding sends byte-identical requests. start() REPLACES the
     * message list: a caller restarting the same Worker (rework) must pass the
     * blocks again or the Worker loses sight of them.
     */
    start(brief, blocks = []) {
      const text = String(brief ?? "");
      messages = Array.isArray(blocks) && blocks.length
        ? [{ role: "user", content: [{ type: "text", text }, ...blocks.map((block) => ({ ...block }))] }]
        : [{ role: "user", content: text }];
      steps = 0;
      toolCallsEmitted = 0;
      aborted = null;
      finished = false;
      abortWaiters.clear();
    },

    step: stepWithRetries,

    ingest(toolResults = []) {
      if (!toolResults.length) return;
      pushResults(toolResults);
      // A result arrival means the Worker is continuing the same turn.
      finished = false;
    },

    /**
     * Attach an in-process note (e.g. unread board mentions) as a text block
     * on the pending user message; keeps tool_result blocks first. Used by
     * Swarm before a worker's next step so the note never reaches the client.
     */
    note(text) {
      const value = String(text ?? "").trim();
      if (!value) return;
      const last = messages[messages.length - 1];
      if (!last || last.role !== "user") {
        messages.push({ role: "user", content: [{ type: "text", text: value }] });
        return;
      }
      if (typeof last.content === "string") {
        last.content = [
          { type: "text", text: last.content },
          { type: "text", text: value },
        ];
      } else if (Array.isArray(last.content)) {
        last.content.push({ type: "text", text: value });
      } else {
        last.content = [{ type: "text", text: value }];
      }
    },

    abort(reason) {
      aborted = typeof reason === "string" && reason ? reason : "aborted";
      // Wake a retry backoff immediately: an aborted Worker never waits out
      // the delay or tries the upstream again.
      for (const cancel of [...abortWaiters]) {
        try {
          cancel();
        } catch {
          // A waiter that already settled unregistered itself.
        }
      }
      abortWaiters.clear();
    },

    setTools(nextTools) {
      tools = Array.isArray(nextTools) ? nextTools : [];
      allowed.clear();
      for (const tool of tools) if (tool?.name) allowed.add(tool.name);
    },

    info() {
      return {
        steps,
        maxSteps,
        messages: messages.length,
        aborted,
        finished,
        route: route ? { providerId: route.providerId, modelId: route.modelId } : null,
        tools: [...allowed],
        submitTool,
        toolCalls: toolCallsEmitted,
      };
    },
  };
}
