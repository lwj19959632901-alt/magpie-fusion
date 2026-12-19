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
//   * `settle` (native-worker.ts:132-166) becomes "a fusion_submit_result ends
//     the Worker turn"; an implementation report is never awaited in-process
//     while a client tool call is outstanding.
//   * `stop` becomes abort(): the pending map is cleared and the next step()
//     reports {kind:'aborted'}; the loop is not restarted automatically.
//   * the Worker has no separate persistence handle: its message list is
//     in-memory for the life of the gateway process (a restart loses the
//     suspended Worker, which the session bridge reports as "unknown").

import { fusionError } from "../src/paths.mjs";

/** DEFAULT_POLICY from coordinator.ts:158-161 (commandMaxSeconds is unused in Stage 2). */
export const DEFAULT_POLICY = Object.freeze({ maxWorkerSteps: 150, maxReworkRounds: 3, commandMaxSeconds: 600 });

/** The internal tool that concludes a Worker turn (agent-facing name). */
export const SUBMIT_TOOL = "fusion_submit_result";
/** Worker-side read-only state tool (model-like prompt refers to it). */
export const READ_STATE_TOOL = "fusion_read_state";

/** statuses a Worker report may carry (contracts.ts:156-168). */
export const REPORT_STATUSES = Object.freeze(["completed", "blocked", "needs-decision"]);

const MAX_SUMMARY_CHARS = 16_000;
const MAX_UNRESOLVED = 30;

/** Default transport retry budget per Worker step: 1 retry = 2 attempts. */
export const DEFAULT_MAX_TRANSPORT_RETRIES = 1;
/** Default base backoff for a transient transport retry (jittered 100-300 ms). */
export const DEFAULT_RETRY_DELAY_MS = 200;

/**
 * Is this a transient transport failure the Worker should retry once? Only
 * network unreachable, the per-call fuse timing out, and an HTTP status >= 500
 * qualify. Client aborts, malformed bodies, stream-protocol failures and 4xx
 * answers are deterministic and must never be retried (a 429 in particular
 * would just burn the rate limit again). Conservative by design: a
 * llm_upstream_status without a numeric status is not retried.
 */
function isTransientTransportError(err, signal) {
  if (signal?.aborted) return false;
  const code = err?.code;
  if (code === "AbortError" || code === "llm_aborted" || err?.name === "AbortError") return false;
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
 * Resolve the Worker route. `FUSION_GATEWAY_WORKER=provider/model` (split at the
 * first "/" so model ids may contain slashes); absent => the Lead route (v1
 * single-model fallback, recorded so the status page can warn about it).
 */
export function resolveWorkerRoute({ env = process.env, lead } = {}) {
  const spec = String(env.FUSION_GATEWAY_WORKER ?? "").trim();
  if (!spec) return { providerId: lead?.providerId ?? null, modelId: lead?.modelId ?? null, reason: "defaults_to_lead" };
  const cut = spec.indexOf("/");
  const providerId = cut > 0 ? spec.slice(0, cut).trim() : "";
  const modelId = cut > 0 ? spec.slice(cut + 1).trim() : "";
  if (!providerId || !modelId) {
    throw fusionError("worker_route_invalid", `FUSION_GATEWAY_WORKER 必须是 provider/model，收到 "${spec}"`, { got: spec });
  }
  return { providerId, modelId, reason: null };
}

/**
 * Worker tool ceiling from config. Absent/`*` => every tool the client offered
 * (Stage 2 default; Stage 3 narrows this). A comma-separated list intersects.
 */
export function resolveWorkerTools({ env = process.env } = {}) {
  const raw = String(env.FUSION_GATEWAY_WORKER_TOOLS ?? "").trim();
  if (!raw || raw === "*") return null;
  return raw
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
}

/** Validate + normalize a fusion_submit_result payload. Throws a FusionError. */
export function normalizeWorkerReport(input) {
  if (!isPlainObject(input)) throw fusionError("report_invalid", "fusion_submit_result 需要对象参数");
  const status = typeof input.status === "string" ? input.status.trim() : "";
  if (!REPORT_STATUSES.includes(status)) {
    throw fusionError("report_invalid_status", `status 必须是 ${REPORT_STATUSES.join(" / ")}，收到 "${status}"`, { got: status });
  }
  const summary = typeof input.summary === "string" ? input.summary : "";
  if (!summary.trim()) throw fusionError("report_invalid_summary", "summary 不能为空");
  if (summary.length > MAX_SUMMARY_CHARS) {
    throw fusionError("report_too_large", `summary 超过 ${MAX_SUMMARY_CHARS} 字符`, { length: summary.length });
  }
  const unresolvedRaw = input.unresolved === undefined ? [] : input.unresolved;
  if (!Array.isArray(unresolvedRaw)) throw fusionError("report_invalid_unresolved", "unresolved 必须是字符串数组");
  const unresolved = unresolvedRaw.filter((item) => typeof item === "string" && item.trim() !== "").map((item) => item.trim());
  if (unresolved.length > MAX_UNRESOLVED) {
    throw fusionError("report_too_large", `unresolved 超过 ${MAX_UNRESOLVED} 条`, { length: unresolved.length });
  }
  return { summary, status, unresolved };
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
 *   readState        () => object (fusion_read_state payload)
 *   internalToolNames Set of gateway-internal tool names (submit/read_state)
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

  let messages = [];
  let steps = 0;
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
      record({
        status: toolUses.length ? "tool_use" : "text",
        tools: toolUses.map((call) => call.name),
        durationMs: response.durationMs,
        usage: response.usage,
      });
      if (!toolUses.length) {
        pushAssistant(content);
        return { kind: "incomplete", text, usage: response.usage };
      }

      const submit = toolUses.find((call) => call.name === SUBMIT_TOOL);
      if (submit) {
        pushAssistant(content);
        try {
          const report = normalizeWorkerReport(submit.input);
          finished = true;
          return { kind: "report", report, text, usage: response.usage };
        } catch (err) {
          retries += 1;
          if (retries > 2) return { kind: "error", error: err, message: String(err?.message ?? err) };
          pushResults([
            {
              type: "tool_result",
              tool_use_id: submit.id,
              is_error: true,
              content: `您的 fusion_submit_result 被拒绝：${err?.message ?? err}。请修正后重新提交。`,
            },
          ]);
          continue;
        }
      }

      // Internal read-only state tool: answered in-process, never emitted.
      const stateCalls = toolUses.filter((call) => call.name === READ_STATE_TOOL);
      const external = toolUses.filter((call) => call.name !== READ_STATE_TOOL);
      if (stateCalls.length) {
        pushAssistant(content);
        // Every tool_use of one assistant message needs a result before the
        // next request. A mixed step cannot emit the external calls (that would
        // be half a step), so they get an explicit error and are retried.
        pushResults(
          toolUses.map((call) =>
            call.name === READ_STATE_TOOL
              ? { type: "tool_result", tool_use_id: call.id, content: JSON.stringify(readState()) }
              : {
                  type: "tool_result",
                  tool_use_id: call.id,
                  is_error: true,
                  content: "同一步里不要混用 fusion_read_state 和普通工具；请在下一步单独调用普通工具。",
                },
          ),
        );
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
                    `不要发明工具名：改用可用工具，或用 fusion_submit_result 汇报你无法完成的部分。`,
                },
          ),
        );
        if (retries > 2) {
          return {
            kind: "error",
            message: `Worker 连续使用未知工具：${unknown.map((call) => call.name).join(", ")}`,
            error: fusionError("worker_unknown_tool", "Worker 请求了会话工具面之外的名称"),
          };
        }
        continue;
      }

      pushAssistant(content);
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
      };
    },
  };
}
