// gateway/advisor.mjs — the Advisor workflow (0.15.0): one Main loop that owns
// every client tool, plus a tool-less Advisor that only reads a transcript
// snapshot and returns text advice.
//
// Two modes share the same Main loop:
//   * on_demand (default): Main's tool face gets the no-argument internal tool
//     fusion_consult_advisor. Calls to it are answered in-process from the
//     Advisor LLM and fed back as an internal tool_result — the client never
//     sees the internal call.
//   * proactive: Main's tool face has no consult tool. The runtime counts Main
//     LLM calls (parallel tool calls in one assistant message still count as
//     ONE step), calls the Advisor every reviewEverySteps steps and before
//     final delivery, and injects `<advisor-review>` only when there are
//     concerns. NO_CONCERNS is silent for mid-run reviews.
//
// The Advisor call is a plain text request with tools: [] and the transcript
// wrapped in <transcript>...</transcript>; the stage instruction sits after
// </transcript> to keep the prefix cacheable. Failures (timeout, upstream
// error, empty reply) fail open: the Main turn continues (or the candidate is
// delivered) and the status is recorded; the Main model is never used as a
// stand-in for the Advisor.
//
// The client protocol stays ordinary assistant text + client tool_use blocks.
// Responses are buffered through writeAssistantStream (SSE synthesis for
// parsed.stream === true); the engine keeps the SSE ping alive.

import { randomUUID } from "node:crypto";

import { fusionError } from "../src/paths.mjs";
import { callMessages, gatewayErrorResponse } from "./llm.mjs";
import { loadPrompts } from "./prompts.mjs";
import { isGatewayInternalTool } from "./coordinator.mjs";
import {
  buildToolResultBlocks,
  composeSystem,
  contentBlocks,
  createSessionBridge,
  deriveSessionKey,
  isCancellationResult,
  lastToolResults,
  sanitizeClientMessages,
  userTexts,
  writeAssistantStream,
} from "./session-bridge.mjs";

export const ADVISOR_WORKFLOW = "advisor";
export const CONSULT_TOOL_NAME = "fusion_consult_advisor";

/** No-argument internal tool Main gets in on_demand mode. */
export const CONSULT_TOOL_DEFINITION = Object.freeze({
  name: CONSULT_TOOL_NAME,
  description:
    "向无工具的顾问模型咨询当前对话快照（无参数；具体问题写在调用前的文本或对话里）。顾问返回文字建议作为内部工具结果，不会直接展示给用户；在动手前、卡住时、换方向前或认为完成时调用。",
  input_schema: { type: "object", properties: {} },
});

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function numericValue(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return NaN;
}

function clampInt(value, fallback, min, max) {
  const numeric = numericValue(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, Math.round(numeric)));
}

/**
 * Normalize the advisor workflowOptions. Unknown keys are dropped, numbers are
 * clamped into their documented ranges, an invalid/missing mode falls back to
 * on_demand. A nested `advisor` object is accepted as a convenience and merged
 * over the top-level keys.
 */
export function normalizeAdvisorOptions(raw = {}) {
  const source = isPlainObject(raw) ? raw : {};
  const nested = isPlainObject(source.advisor) ? source.advisor : null;
  const input = nested ? { ...source, ...nested } : source;
  const modeRaw = typeof input.mode === "string" ? input.mode.trim().toLowerCase() : "";
  return {
    mode: modeRaw === "proactive" ? "proactive" : "on_demand",
    reviewEverySteps: clampInt(input.reviewEverySteps, 10, 1, 50),
    autoOnFailures: clampInt(input.autoOnFailures, 0, 0, 10),
    maxConsultations: clampInt(input.maxConsultations, 30, 0, 999),
    advisorTimeoutMs: clampInt(input.advisorTimeoutMs, 300000, 10000, 600000),
    maxAdviceChars: clampInt(input.maxAdviceChars, 6000, 500, 20000),
    maxSnapshotChars: clampInt(input.maxSnapshotChars, 120000, 20000, 500000),
    maxDeliveryReviews: clampInt(input.maxDeliveryReviews, 2, 0, 5),
    maxMainSteps: clampInt(input.maxMainSteps, 64, 1, 200),
  };
}

/**
 * Length over which a post-NO_CONCERNS tail counts as substantive advice
 * instead of a ceremonial footnote: the first-line match alone used to swallow
 * real warnings ("NO_CONCERNS。另外 B 方案有越界写风险"), so the tail is read
 * now. Calibrated for the Chinese deployment case: polite one-liners
 * ("祝顺利！", "谢谢！") stay silent so good deliveries do not earn an extra
 * review round; anything longer is treated as advice.
 */
const NO_CONCERNS_TAIL_LIMIT = 12;

/**
 * Is the Advisor's answer a silent "no concerns"? The first non-empty line must
 * say NO_CONCERNS AND the remaining text must be substantively empty: a longer
 * tail after the marker is advice (XML tags are stripped before matching so
 * `<answer>NO_CONCERNS</answer>` and leading markdown punctuation still parse).
 */
export function isNoConcerns(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  let firstLineIndex = -1;
  let bare = "";
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].replace(/<[^>]*>/g, "").trim();
    if (!line) continue;
    firstLineIndex = index;
    bare = line
      .replace(/^[\s>*#`"'\u3000\-]+/, "")
      .replace(/[\s*`"'\u3000]+$/, "")
      .trim();
    break;
  }
  if (firstLineIndex === -1 || !/^NO_CONCERNS\b/i.test(bare)) return false;
  // Substantive check: everything except the matched first line, tags stripped.
  const rest = lines
    .filter((_, index) => index !== firstLineIndex)
    .map((line) => line.replace(/<[^>]*>/g, "").trim())
    .filter(Boolean)
    .join(" ");
  // A one-line answer whose tags wrapped the marker (e.g.
  // "<answer>NO_CONCERNS</answer>") leaves no rest; the marker line itself
  // contributes nothing beyond the matched prefix.
  const withinLine = bare.slice(/^NO_CONCERNS\b/i.exec(bare)[0].length).trim();
  const tail = `${withinLine} ${rest}`.trim();
  return tail.length <= NO_CONCERNS_TAIL_LIMIT;
}

/** Cloned tool definition kept to the three fields the gateway needs. */
function cloneTool(tool) {
  return {
    name: tool.name,
    ...(tool.description === undefined ? {} : { description: tool.description }),
    ...(tool.input_schema === undefined ? {} : { input_schema: tool.input_schema }),
  };
}

/** Gateway-internal names: fusion internals, consult tool and MCP aliases of both. */
function isInternalToolName(name) {
  if (typeof name !== "string") return false;
  const text = name.trim();
  if (!text) return false;
  if (isGatewayInternalTool(text)) return true;
  if (text === CONSULT_TOOL_NAME) return true;
  if (text.startsWith("mcp__")) {
    const tail = text.slice(text.lastIndexOf("__") + 2);
    if (tail === CONSULT_TOOL_NAME) return true;
  }
  return false;
}

/** Main's client tool face: every client tool (writes/Bash retained), internals excluded. */
function mainToolsFor(clientTools, mode) {
  const list = (Array.isArray(clientTools) ? clientTools : [])
    .filter((tool) => tool && typeof tool.name === "string" && tool.name.trim() && !isInternalToolName(tool.name))
    .map(cloneTool);
  if (mode === "on_demand") list.push(CONSULT_TOOL_DEFINITION);
  return list;
}

// ---------------------------------------------------------------------------
// transcript snapshot
// ---------------------------------------------------------------------------

function renderToolResultContent(block) {
  const content = block?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && part.type === "text" && typeof part.text === "string") return part.text;
        if (part && part.type === "image") return "[image]";
        return JSON.stringify(part);
      })
      .join("\n");
  }
  if (content === undefined || content === null) return "";
  return JSON.stringify(content);
}

function renderBlock(block) {
  if (!block || typeof block !== "object") return "";
  switch (block.type) {
    case "text":
      return typeof block.text === "string" ? block.text : "";
    case "tool_use":
      return `[tool_use] name=${block.name ?? "?"} id=${block.id ?? "?"} input=${JSON.stringify(block.input ?? {})}`;
    case "tool_result":
      return `[tool_result] tool_use_id=${block.tool_use_id ?? "?"}${block.is_error === true ? " is_error=true" : ""}\n${renderToolResultContent(block)}`;
    case "image":
      return "[image]";
    case "thinking":
    case "redacted_thinking":
      return "";
    default:
      return typeof block.type === "string" && block.type ? `[${block.type}]` : "";
  }
}

function renderMessage(message) {
  const role = typeof message?.role === "string" ? message.role : "unknown";
  const blocks = contentBlocks(message?.content);
  const parts = blocks.map(renderBlock).filter((part) => part !== "");
  return `[${role}]\n${parts.join("\n")}`;
}

/**
 * Render the Main conversation for the Advisor without touching it. Over
 * maxChars: keep the first user message plus as many of the newest messages as
 * fit and insert `[... 省略 N 条较早消息 ...]` in the middle.
 */
function renderTranscript(messages, maxChars) {
  const list = Array.isArray(messages) ? messages : [];
  const rendered = list.map(renderMessage);
  const full = rendered.join("\n\n");
  if (full.length <= maxChars) return full;

  const firstUserIndex = list.findIndex((message) => message && message.role === "user");
  const markerFor = (omitted) => `[... 省略 ${omitted} 条较早消息 ...]`;
  const recent = [];
  let used = firstUserIndex >= 0 ? rendered[firstUserIndex].length + 2 : 0;
  const reserve = markerFor(list.length).length + 2;
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (index === firstUserIndex) continue;
    const add = rendered[index].length + 2;
    if (recent.length === 0) {
      // Always keep the newest message, even if it alone exceeds the budget.
      recent.unshift(index);
      used += add;
      continue;
    }
    if (used + reserve + add > maxChars) break;
    recent.unshift(index);
    used += add;
  }
  const omitted = list.length - recent.length - (firstUserIndex >= 0 ? 1 : 0);
  const pieces = [];
  if (firstUserIndex >= 0) pieces.push(rendered[firstUserIndex]);
  if (omitted > 0) pieces.push(markerFor(omitted));
  for (const index of recent) pieces.push(rendered[index]);
  return pieces.join("\n\n");
}

const STAGE_INSTRUCTIONS = Object.freeze({
  consult:
    "审阅阶段：按需咨询。主模型在任务进行中向你咨询（可能在动手前、卡住时、换方向前或认为完成时）。" +
    "请基于上面的对话快照判断当前进展是否满足用户要求，指出方向性错误、需求误解、遗漏的硬性约束、循环或跑偏，并给出下一步可执行的验证方法。" +
    "若没有值得打断的问题，回复 NO_CONCERNS。",
  mid:
    "审阅阶段：中途审阅。任务仍在进行中，请只在发现方向性错误、需求误解、循环或跑偏、遗漏硬性约束时才给出建议；" +
    "不要把尚未完成的步骤当成失败，也不要催促主模型提前结束或提前交付。默认保持沉默：若没有值得打断的问题，只回复 NO_CONCERNS。",
  final:
    "审阅阶段：最终审阅。主模型准备交付上面的候选最终答复。请对照用户原话逐条核对最终交付是否完整、正确、可验证；" +
    "若全部满足，只回复 NO_CONCERNS 或一句话确认；若仍有问题，给出具体缺口、风险与现在就能执行的验证命令。",
});

function buildAdvisorPrompt(stage, transcript) {
  const instruction = STAGE_INSTRUCTIONS[stage] ?? STAGE_INSTRUCTIONS.consult;
  return `<transcript>\n${transcript}\n</transcript>\n\n${instruction}`;
}

function truncateAdvice(text, maxChars) {
  const raw = typeof text === "string" ? text : String(text ?? "");
  if (raw.length <= maxChars) return { text: raw, truncated: false };
  return { text: `${raw.slice(0, maxChars)}\n[truncated]`, truncated: true };
}

function extractResponseText(response) {
  const content = Array.isArray(response?.content)
    ? response.content
    : Array.isArray(response?.message?.content)
      ? response.message.content
      : [];
  const fromContent = content
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
  if (fromContent) return fromContent;
  return typeof response?.text === "string" ? response.text : "";
}

function responseContentOf(response) {
  const content = Array.isArray(response?.content) ? response.content : [];
  if (content.length) return content;
  if (typeof response?.text === "string" && response.text) return [{ type: "text", text: response.text }];
  return [];
}

// ---------------------------------------------------------------------------
// response helpers
// ---------------------------------------------------------------------------

function sendAnthropicError(sink, status, type, message, headers = {}) {
  if (sink.headersSent) {
    try {
      sink.end();
    } catch {
      // Socket/stream gone.
    }
    return;
  }
  const body = JSON.stringify({ type: "error", error: { type, message } });
  const extra = headers && typeof headers === "object" ? headers : {};
  sink.writeHead(status, {
    ...extra,
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  sink.end(body);
}

// ---------------------------------------------------------------------------
// coordinator
// ---------------------------------------------------------------------------

/**
 * options:
 *   store           gateway/store.mjs store (required)
 *   leadRoute       resolved Main route (required)
 *   leadRoutes      accepted for engine parity (advisor currently dials leadRoute)
 *   leadTimeoutMs   per-call Main fuse
 *   workerRoute     resolved Advisor route (defaults to leadRoute)
 *   prompts         loadPrompts() result (advisorMain / advisor prompts)
 *   callLlm         injected LLM caller (default llm.mjs callMessages)
 *   config          optional {sessionTtlMs, maxSessions, pendingTimeoutMs, maxTokens}
 *   workflowOptions advisor options (normalized with normalizeAdvisorOptions)
 *   log, now, streamWriter (accepted; output is always buffered)
 */
export function createAdvisorCoordinator(options = {}) {
  const store = options.store;
  if (!store) throw fusionError("advisor_store_required", "createAdvisorCoordinator requires a store");
  const leadRoute = options.leadRoute;
  if (!leadRoute) throw fusionError("advisor_route_required", "createAdvisorCoordinator requires a resolved lead route");
  const leadTimeoutMs = Number.isFinite(options.leadTimeoutMs) && options.leadTimeoutMs > 0 ? options.leadTimeoutMs : undefined;
  const workerRoute = options.workerRoute ?? options.advisorRoute ?? leadRoute;
  const prompts = options.prompts ?? loadPrompts();
  const callLlm = options.callLlm ?? callMessages;
  const log = typeof options.log === "function" ? options.log : () => {};
  const nowMs = typeof options.now === "function" ? options.now : () => Date.now();
  const opts = normalizeAdvisorOptions(options.workflowOptions ?? options.advisorOptions ?? options.config?.advisor ?? {});
  const config = {
    maxTokens: options.config?.maxTokens ?? null,
    pendingTimeoutMs: options.config?.pendingTimeoutMs,
    sessionTtlMs: clampInt(options.config?.sessionTtlMs ?? options.sessionTtlMs, 1_800_000, 0, 86_400_000),
    maxSessions: clampInt(options.config?.maxSessions ?? options.maxSessions, 500, 1, 100_000),
  };

  const sessions = new Map();
  const coordinatorRef = { current: null };
  const bridge =
    options.bridge ??
    createSessionBridge({
      timeoutMs: config.pendingTimeoutMs,
      onAbandon: ({ sessionKey, reason }) => coordinatorRef.current?.abortSession(sessionKey, reason, { fromBridge: true }),
    });

  const abortedResult = () => ({ status: 499, events: [], bytes: 0, aborted: true });
  const isAborted = (session, signal) => session?.aborted != null || signal?.aborted === true;

  function respondError(sink, status, type, message, headers = {}) {
    sendAnthropicError(sink, status, type, message, headers);
    return { status, events: [], bytes: 0, aborted: false };
  }

  // ---- session map --------------------------------------------------------

  function touchSession(session, nowValue = nowMs()) {
    session.lastTurnAt = new Date(nowValue).toISOString();
    session.lastTurnAtMs = nowValue;
  }

  function newSession(key) {
    return {
      key,
      taskId: null,
      mainMessages: [],
      texts: [],
      mainSteps: 0,
      stepsSinceReview: 0,
      deliveryReviews: 0,
      consecutiveFailures: 0,
      failureReviewTriggered: false,
      consultations: 0,
      lastAdvice: null,
      lastAdviceStatus: "none",
      pendingLeadIds: [],
      pendingLeadUnknownResults: [],
      aborted: null,
      activeTurns: 0,
      lastTurnAt: null,
      lastTurnAtMs: nowMs(),
      abortController: null,
      clientLabel: "Anthropic",
    };
  }

  function sessionProtected(session, { includePending = true } = {}) {
    if (!session) return false;
    if ((session.activeTurns ?? 0) > 0) return true;
    if (!includePending) return false;
    try {
      return (bridge.forSession?.(session.key)?.length ?? 0) > 0;
    } catch {
      return false;
    }
  }

  function evictSession(sessionKey, session, reason) {
    if (sessions.get(sessionKey) === session) sessions.delete(sessionKey);
    try {
      session.abortController?.abort(new Error(reason));
    } catch {
      // Already gone.
    }
    try {
      bridge.abortSession?.(sessionKey, reason);
    } catch {
      // A custom bridge without abortSession has nothing to drop.
    }
    log(`advisor session evicted (${reason}): ${sessionKey}`);
  }

  function sweepSessions(excludeKey = null) {
    const nowValue = nowMs();
    if (config.sessionTtlMs > 0) {
      for (const [key, session] of [...sessions]) {
        if (sessions.get(key) !== session) continue;
        if (sessionProtected(session, { includePending: false })) continue;
        const last = Number.isFinite(session.lastTurnAtMs)
          ? session.lastTurnAtMs
          : typeof session.lastTurnAt === "string" && session.lastTurnAt
            ? Date.parse(session.lastTurnAt)
            : NaN;
        if (Number.isFinite(last) && nowValue - last >= config.sessionTtlMs) {
          evictSession(key, session, "session_ttl");
        }
      }
    }
    if (sessions.size > config.maxSessions) {
      const activity = (session) =>
        Number.isFinite(session.lastTurnAtMs)
          ? session.lastTurnAtMs
          : typeof session.lastTurnAt === "string" && session.lastTurnAt
            ? Date.parse(session.lastTurnAt) || 0
            : 0;
      const candidates = [...sessions.entries()]
        .filter(([key, session]) => key !== excludeKey && !sessionProtected(session, { includePending: true }))
        .sort((left, right) => activity(left[1]) - activity(right[1]));
      for (const [key, session] of candidates) {
        if (sessions.size <= config.maxSessions) break;
        evictSession(key, session, "session_lru");
      }
    }
  }

  function ensureSession(sessionKey) {
    sweepSessions();
    let session = sessions.get(sessionKey);
    if (!session) {
      session = newSession(sessionKey);
      sessions.set(sessionKey, session);
      if (sessions.size > config.maxSessions) sweepSessions(sessionKey);
    } else {
      touchSession(session);
    }
    return session;
  }

  // ---- telemetry ----------------------------------------------------------

  function usageIdentity(route) {
    const modelId = typeof route?.modelId === "string" && route.modelId.trim() ? route.modelId.trim() : null;
    const providerId = typeof route?.providerId === "string" && route.providerId.trim() ? route.providerId.trim() : null;
    if (!modelId) return { provider: providerId, model: null };
    const cut = modelId.indexOf("/");
    return { provider: cut > 0 ? modelId.slice(0, cut) : providerId, model: modelId };
  }

  function recordUsageBestEffort(entry) {
    try {
      const recorded = store.recordUsage(entry);
      if (recorded === false) log(`usage record failed: ${entry?.role ?? "unknown"} step ${entry?.step ?? "-"} not stored`);
    } catch (err) {
      log(`usage record failed: ${err?.message ?? err}`);
    }
  }

  function recordReceipt(session, kind, payload) {
    if (!session?.taskId) return;
    try {
      store.recordReceipt({ taskId: session.taskId, kind, payload });
    } catch (err) {
      log(`receipt ${kind} failed: ${err?.message ?? err}`);
    }
  }

  function recordMainUsage({ session, response, step, startedMs }) {
    if (!session?.taskId) return;
    if (!response?.usage || typeof response.usage !== "object") return;
    if (response.degraded === true) return;
    const identity = usageIdentity(response.route ?? leadRoute);
    recordUsageBestEffort({
      taskId: session.taskId,
      sessionKey: session.key,
      role: "lead",
      provider: identity.provider,
      model: identity.model,
      step,
      usage: response.usage,
      durationMs: Number.isFinite(response.durationMs) ? response.durationMs : Date.now() - startedMs,
    });
  }

  function recordAdvisorCall({ session, step, status, durationMs, response = null }) {
    if (!session?.taskId) return;
    const identity = usageIdentity(response?.route ?? workerRoute);
    try {
      store.recordWorkerCall({
        taskId: session.taskId,
        sessionKey: session.key,
        step: Number.isFinite(step) ? step : null,
        role: "advisor",
        provider: identity.provider,
        model: identity.model,
        tools: [],
        status,
        durationMs,
      });
    } catch (err) {
      log(`advisor worker call record failed: ${err?.message ?? err}`);
    }
    if (response?.usage && typeof response.usage === "object") {
      recordUsageBestEffort({
        taskId: session.taskId,
        sessionKey: session.key,
        role: "advisor",
        provider: identity.provider,
        model: identity.model,
        step,
        usage: response.usage,
        durationMs,
      });
    }
  }

  // ---- task lifecycle -----------------------------------------------------

  function startTask(session) {
    const taskId = `task_${randomUUID()}`;
    store.createTask({
      taskId,
      sessionKey: session.key,
      parent: session.key,
      selection: { kind: "model", route: { provider: leadRoute.providerId, model: leadRoute.modelId } },
    });
    try {
      store.append(taskId, "intent/chosen", { intent: "DIRECT" });
    } catch (err) {
      log(`intent/chosen record failed: ${err?.message ?? err}`);
    }
    session.taskId = taskId;
    session.mainSteps = 0;
    session.stepsSinceReview = 0;
    session.deliveryReviews = 0;
    session.consecutiveFailures = 0;
    session.failureReviewTriggered = false;
    session.lastAdvice = null;
    session.lastAdviceStatus = "none";
    session.pendingLeadIds = [];
    session.pendingLeadUnknownResults = [];
    session.aborted = null;
  }

  function finalizeDelivery(session) {
    if (!session?.taskId) return;
    try {
      store.append(session.taskId, "task/completed", { snapshot: "direct", verification: "unverified" });
    } catch (err) {
      log(`task/completed record failed: ${err?.message ?? err}`);
    }
  }

  function abortSession(sessionKey, reason = "aborted", meta = {}) {
    const session = sessions.get(sessionKey);
    const dropped = bridge.abortSession(sessionKey, reason);
    if (!session) return { dropped: dropped.length, reason };
    try {
      session.abortController?.abort(new Error(reason));
    } catch {
      // Controller already aborted/gone.
    }
    session.aborted = reason;
    session.pendingLeadIds = [];
    session.pendingLeadUnknownResults = [];
    if (!meta.fromBridge) log(`advisor session ${sessionKey} aborted (${reason}); dropped ${dropped.length} pending tool_use`);
    return { dropped: dropped.length, reason };
  }

  function canConsult(session) {
    return opts.maxConsultations === 0 || (session.consultations ?? 0) < opts.maxConsultations;
  }

  // ---- advisor call -------------------------------------------------------

  async function invokeAdvisor({ session, stage, signal }) {
    if (session.aborted || signal?.aborted) return { status: "aborted", durationMs: 0 };
    const transcript = renderTranscript(session.mainMessages, opts.maxSnapshotChars);
    const content = buildAdvisorPrompt(stage, transcript);
    const controller = new AbortController();
    let timer = null;
    let timedOut = false;
    let rejectAborted = null;
    const abortedPromise = new Promise((_, reject) => {
      rejectAborted = reject;
    });
    abortedPromise.catch(() => {});
    let onOuterAbort = null;
    if (signal) {
      onOuterAbort = () => {
        try {
          controller.abort(signal.reason ?? new Error("aborted"));
        } catch {
          // Ignore.
        }
        rejectAborted(fusionError("advisor_aborted", "Advisor 调用已中止"));
      };
      if (signal.aborted) onOuterAbort();
      else signal.addEventListener("abort", onOuterAbort, { once: true });
    }
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        const err = fusionError("advisor_timeout", `Advisor 超过 ${opts.advisorTimeoutMs} ms 未响应`);
        try {
          controller.abort(err);
        } catch {
          // Ignore.
        }
        reject(err);
      }, opts.advisorTimeoutMs);
    });
    const request = {
      route: workerRoute,
      system: prompts.advisor,
      messages: [{ role: "user", content }],
      tools: [],
      maxTokens: 2048,
      signal: controller.signal,
      timeoutMs: opts.advisorTimeoutMs,
    };
    const startedMs = Date.now();
    const step = session.consultations;
    try {
      const response = await Promise.race([Promise.resolve().then(() => callLlm(request)), timeoutPromise, abortedPromise]);
      if (session.aborted || signal?.aborted) return { status: "aborted", durationMs: Date.now() - startedMs };
      const rawText = extractResponseText(response);
      const durationMs = Number.isFinite(response?.durationMs) ? response.durationMs : Date.now() - startedMs;
      if (!rawText || !rawText.trim()) {
        recordAdvisorCall({ session, step, status: "empty", durationMs });
        return { status: "unavailable", reason: "empty", error: "顾问返回空内容", durationMs };
      }
      recordAdvisorCall({ session, step, status: "ok", durationMs, response });
      return { status: "ok", text: rawText, durationMs, usage: response?.usage ?? null };
    } catch (err) {
      const durationMs = Date.now() - startedMs;
      if (session.aborted || signal?.aborted || err?.code === "advisor_aborted") {
        return { status: "aborted", durationMs };
      }
      const isTimeout = timedOut || err?.code === "llm_timeout" || err?.code === "advisor_timeout";
      const reason = isTimeout ? "timeout" : "error";
      const error = String(err?.message ?? err);
      recordAdvisorCall({ session, step, status: reason, durationMs });
      return { status: "unavailable", reason, error, durationMs };
    } finally {
      if (timer) clearTimeout(timer);
      if (signal && onOuterAbort) signal.removeEventListener("abort", onOuterAbort);
    }
  }

  async function handleConsultCall({ session, call, signal }) {
    if (!canConsult(session)) {
      return {
        block: {
          type: "tool_result",
          tool_use_id: call.id,
          is_error: true,
          content: `顾问咨询预算已用尽（上限 ${opts.maxConsultations} 次）；请基于已有信息自行判断并继续。`,
        },
      };
    }
    session.consultations += 1;
    const result = await invokeAdvisor({ session, stage: "consult", signal });
    if (result.status === "aborted") return { aborted: true };
    if (result.status === "unavailable") {
      const status = result.reason === "timeout" ? "timeout" : "unavailable";
      session.lastAdviceStatus = status;
      recordReceipt(session, "advisor_consult", {
        stage: "consult",
        status,
        error: result.error,
        durationMs: result.durationMs,
      });
      const note =
        result.reason === "timeout"
          ? `顾问超时（${opts.advisorTimeoutMs} ms）：${result.error}`
          : `顾问不可用：${result.error}`;
      return {
        block: { type: "tool_result", tool_use_id: call.id, content: `${note}。请自行判断并继续。` },
      };
    }
    const noConcerns = isNoConcerns(result.text);
    const { text: advice, truncated } = truncateAdvice(result.text, opts.maxAdviceChars);
    session.lastAdvice = { stage: "consult", text: advice, chars: advice.length, truncated };
    session.lastAdviceStatus = noConcerns ? "no_concerns" : "advice";
    recordReceipt(session, "advisor_consult", {
      stage: "consult",
      status: "ok",
      chars: advice.length,
      truncated,
      noConcerns,
      durationMs: result.durationMs,
    });
    return { block: { type: "tool_result", tool_use_id: call.id, content: advice } };
  }

  function injectMidReview(session, advice) {
    const block = { type: "text", text: `<advisor-review>${advice}</advisor-review>` };
    for (let index = session.mainMessages.length - 1; index >= 0; index -= 1) {
      const message = session.mainMessages[index];
      if (!message || message.role !== "user") continue;
      // Copy-on-write: the user message may still be shared with
      // parsed.messages; replace the entry instead of mutating it in place.
      const content = Array.isArray(message.content) ? message.content : contentBlocks(message.content);
      session.mainMessages[index] = { ...message, content: [...content, block] };
      return;
    }
    session.mainMessages.push({ role: "user", content: [block] });
  }

  async function runMidReview({ session, trigger, signal }) {
    if (!canConsult(session)) {
      session.stepsSinceReview = 0;
      recordReceipt(session, "advisor_review", { stage: "mid", trigger, status: "budget" });
      return { status: "budget" };
    }
    session.consultations += 1;
    const result = await invokeAdvisor({ session, stage: "mid", signal });
    session.stepsSinceReview = 0;
    if (result.status === "aborted") return { aborted: true };
    if (result.status === "unavailable") {
      const status = result.reason === "timeout" ? "timeout" : "unavailable";
      session.lastAdviceStatus = status;
      recordReceipt(session, "advisor_review", {
        stage: "mid",
        trigger,
        status,
        error: result.error,
        durationMs: result.durationMs,
      });
      return { status };
    }
    if (isNoConcerns(result.text)) {
      session.lastAdviceStatus = "no_concerns";
      recordReceipt(session, "advisor_review", {
        stage: "mid",
        trigger,
        status: "no_concerns",
        durationMs: result.durationMs,
      });
      return { status: "no_concerns" };
    }
    const { text: advice, truncated } = truncateAdvice(result.text, opts.maxAdviceChars);
    session.lastAdvice = { stage: "mid", text: advice, chars: advice.length, truncated };
    session.lastAdviceStatus = "advice";
    injectMidReview(session, advice);
    recordReceipt(session, "advisor_review", {
      stage: "mid",
      trigger,
      status: "concerns",
      chars: advice.length,
      truncated,
      durationMs: result.durationMs,
    });
    return { status: "concerns", advice };
  }

  // ---- main loop ----------------------------------------------------------

  function raceWithAbort(promise, signal) {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(fusionError("advisor_aborted", "Main 调用已中止"));
    let onAbort = null;
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(fusionError("advisor_aborted", "Main 调用已中止"));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    return Promise.race([promise, aborted]).finally(() => {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    });
  }

  async function callMainLlm({ session, system, tools, parsed, signal }) {
    const request = {
      route: leadRoute,
      system,
      messages: session.mainMessages,
      tools,
      maxTokens: Number.isFinite(parsed.max_tokens) ? parsed.max_tokens : config.maxTokens ?? undefined,
      temperature: parsed.temperature,
      topP: parsed.top_p,
      thinking: parsed.thinking,
      signal,
      timeoutMs: leadTimeoutMs,
    };
    return raceWithAbort(callLlm(request), signal);
  }

  function writeTurnResponse({ session, parsed, sink, texts, toolUses, usage }) {
    let result;
    try {
      result = writeAssistantStream(sink, {
        model: typeof parsed?.model === "string" ? parsed.model : "auto",
        texts,
        toolUses,
        usage,
        stream: parsed?.stream === true,
      });
    } catch (err) {
      log(`WARN response write failed: ${err?.message ?? err}`);
      abortSession(session.key, "client_write_failed");
      return abortedResult();
    }
    if (sink?.destroyed && !sink.writableEnded) abortSession(session.key, "client_aborted");
    return { ...result, aborted: false };
  }

  async function runMainLoop({ session, parsed, sink, signal }) {
    const system = composeSystem(prompts.advisorMain, parsed.system);
    const tools = mainToolsFor(parsed.tools, opts.mode);
    const allowed = new Set(tools.map((tool) => tool.name).filter(Boolean));
    const emitUsage = { input_tokens: 0, output_tokens: 0 };
    const addEmitUsage = (usage) => {
      if (!usage || typeof usage !== "object") return;
      if (Number.isFinite(usage.input_tokens)) emitUsage.input_tokens += usage.input_tokens;
      if (Number.isFinite(usage.output_tokens)) emitUsage.output_tokens += usage.output_tokens;
    };

    for (let stepIndex = 0; stepIndex < opts.maxMainSteps; stepIndex += 1) {
      if (isAborted(session, signal)) return abortedResult();
      const startedMs = Date.now();
      let response;
      try {
        response = await callMainLlm({ session, system, tools, parsed, signal });
      } catch (err) {
        if (isAborted(session, signal) || err?.code === "llm_aborted" || err?.code === "advisor_aborted") {
          return abortedResult();
        }
        log(`advisor main LLM error: ${err?.message ?? err}`);
        recordReceipt(session, "advisor_error", {
          stage: "main",
          error: String(err?.message ?? err),
          code: err?.code ?? null,
        });
        const terminal = gatewayErrorResponse(err, 502);
        return respondError(sink, terminal.status, "api_error", `Advisor 主模型调用失败：${err?.message ?? err}`, terminal.headers);
      }
      if (isAborted(session, signal)) return abortedResult();
      session.mainSteps += 1;
      if (opts.mode === "proactive") session.stepsSinceReview += 1;
      addEmitUsage(response?.usage);
      recordMainUsage({ session, response, step: session.mainSteps, startedMs });

      const content = responseContentOf(response);
      const responseText = extractResponseText(response);
      const calls = content.filter((block) => block && block.type === "tool_use");
      const isConsultCall = (call) => opts.mode === "on_demand" && call.name === CONSULT_TOOL_NAME;
      const consultCalls = calls.filter(isConsultCall);
      const otherCalls = calls.filter((call) => !isConsultCall(call));

      if (consultCalls.length) {
        session.mainMessages.push({ role: "assistant", content });
        if (otherCalls.length) {
          session.mainMessages.push({
            role: "user",
            content: calls.map((call) => ({
              type: "tool_result",
              tool_use_id: call.id,
              is_error: true,
              content: `同一步里不要混用 ${CONSULT_TOOL_NAME} 和普通工具；请拆成两步：先调用 ${CONSULT_TOOL_NAME}，或先调用普通工具。`,
            })),
          });
          continue;
        }
        const results = [];
        let aborted = false;
        for (const call of consultCalls) {
          const outcome = await handleConsultCall({ session, call, signal });
          if (outcome.aborted) {
            aborted = true;
            break;
          }
          results.push(outcome.block);
        }
        if (aborted) return abortedResult();
        session.mainMessages.push({ role: "user", content: results });
        continue;
      }

      if (!calls.length) {
        session.mainMessages.push({ role: "assistant", content });
        let deliver = true;
        if (opts.mode === "proactive") {
          deliver = false;
          if (session.deliveryReviews < opts.maxDeliveryReviews) {
            if (!canConsult(session)) {
              recordReceipt(session, "advisor_review", { stage: "final", status: "budget" });
              deliver = true;
            } else {
              session.consultations += 1;
              const result = await invokeAdvisor({ session, stage: "final", signal });
              if (result.status === "aborted" || isAborted(session, signal)) return abortedResult();
              if (result.status === "unavailable") {
                const status = result.reason === "timeout" ? "timeout" : "unavailable";
                session.lastAdviceStatus = status;
                recordReceipt(session, "advisor_review", {
                  stage: "final",
                  status,
                  error: result.error,
                  durationMs: result.durationMs,
                });
                deliver = true;
              } else if (isNoConcerns(result.text)) {
                const { text: advice, truncated } = truncateAdvice(result.text, opts.maxAdviceChars);
                session.lastAdvice = { stage: "final", text: advice, chars: advice.length, truncated };
                session.lastAdviceStatus = "no_concerns";
                recordReceipt(session, "advisor_review", {
                  stage: "final",
                  status: "no_concerns",
                  durationMs: result.durationMs,
                });
                deliver = true;
              } else {
                const { text: advice, truncated } = truncateAdvice(result.text, opts.maxAdviceChars);
                session.lastAdvice = { stage: "final", text: advice, chars: advice.length, truncated };
                session.lastAdviceStatus = "advice";
                session.deliveryReviews += 1;
                session.mainMessages.push({
                  role: "user",
                  content: [{ type: "text", text: `<advisor-review>${advice}</advisor-review>` }],
                });
                recordReceipt(session, "advisor_review", {
                  stage: "final",
                  status: "concerns",
                  chars: advice.length,
                  truncated,
                  durationMs: result.durationMs,
                  deliveryReviews: session.deliveryReviews,
                });
                deliver = false;
              }
            }
          } else {
            recordReceipt(session, "delivery_review_cap", {
              deliveryReviews: session.deliveryReviews,
              maxDeliveryReviews: opts.maxDeliveryReviews,
            });
            deliver = true;
          }
        }
        if (!deliver) continue;
        finalizeDelivery(session);
        return writeTurnResponse({
          session,
          parsed,
          sink,
          texts: responseText ? [responseText] : [],
          toolUses: [],
          usage: emitUsage,
        });
      }

      // External tools (and any unknown/internal names the model should not use).
      session.mainMessages.push({ role: "assistant", content });
      const known = calls.filter((call) => allowed.has(call.name));
      const unknown = calls.filter((call) => !allowed.has(call.name));
      const face = [...allowed].join(", ") || "无";
      if (!known.length) {
        session.mainMessages.push({
          role: "user",
          content: calls.map((call) => ({
            type: "tool_result",
            tool_use_id: call.id,
            is_error: true,
            content:
              `工具 "${call.name}" 不在本会话的工具面内（可用：${face}）。不要发明或使用别名工具名。` +
              (opts.mode === "proactive" && call.name === CONSULT_TOOL_NAME
                ? "当前为主动审阅模式，顾问由运行时自动调用。"
                : ""),
          })),
        });
        continue;
      }
      session.pendingLeadUnknownResults = unknown.map((call) => ({
        type: "tool_result",
        tool_use_id: call.id,
        is_error: true,
        content: `工具 "${call.name}" 不在本会话的工具面内（可用：${face}）。`,
      }));
      const toolUses = [];
      const ids = [];
      for (const call of known) {
        const id = typeof call.id === "string" && call.id.trim() && !bridge.has(call.id) ? call.id : bridge.nextId("lead");
        bridge.register({ id, owner: "lead", sessionKey: session.key, name: call.name });
        ids.push(id);
        toolUses.push({ id, name: call.name, input: isPlainObject(call.input) ? call.input : {} });
      }
      session.pendingLeadIds = ids;
      return writeTurnResponse({
        session,
        parsed,
        sink,
        texts: responseText ? [responseText] : [],
        toolUses,
        usage: emitUsage,
      });
    }
    // Two channels (0.23.3), the Fusion/Swarm twin: the pause fact reaches the
    // USER as plain text, the guidance for Main's next turn rides a
    // main-transcript user block instead of the client-visible answer.
    session.mainMessages.push({
      role: "user",
      content: [{ type: "text", text: `[提示] 本轮主循环达到 ${opts.maxMainSteps} 步上限，已暂停；请继续对话以恢复。` }],
    });
    const stepLimitText = "本轮处理在内部步骤达到上限后暂停，进度已保留；请继续对话以恢复。";
    if (session.taskId) {
      try {
        store.append(session.taskId, "task/paused", { reason: "advisor_main_step_limit" });
      } catch (err) {
        log(`task/paused record failed: ${err?.message ?? err}`);
      }
    }
    return writeTurnResponse({
      session,
      parsed,
      sink,
      texts: [stepLimitText],
      toolUses: [],
      usage: emitUsage,
    });
  }

  // ---- turn entry ---------------------------------------------------------

  const sessionTurnTail = new Map();

  async function handleTurn(args = {}) {
    const { parsed, signal } = args;
    const sessionKey =
      typeof args.sessionKey === "string" && args.sessionKey.trim() ? args.sessionKey.trim() : deriveSessionKey(parsed);
    if (signal?.aborted) return abortedResult();
    const prior = sessionTurnTail.get(sessionKey) ?? Promise.resolve();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const tail = prior.then(() => gate, () => gate);
    sessionTurnTail.set(sessionKey, tail);
    await prior.catch(() => {});
    try {
      if (signal?.aborted) return abortedResult();
      return await runTurn({ ...args, parsed, sessionKey });
    } finally {
      release();
      if (sessionTurnTail.get(sessionKey) === tail) sessionTurnTail.delete(sessionKey);
    }
  }

  async function runTurn(args) {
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
  }

  async function runTurnInner(args, session) {
    const sink = args.sink ?? args.res;
    const parsed = isPlainObject(args.parsed) ? args.parsed : {};
    session.clientLabel =
      typeof args.clientLabel === "string" && args.clientLabel.trim()
        ? args.clientLabel.trim()
        : args.dialect === "openai"
          ? "客户端"
          : "Anthropic";
    touchSession(session);
    if (args.signal?.aborted) return abortedResult();

    const resultBlocks = lastToolResults(parsed.messages);
    const ids = resultBlocks.map((block) => block.tool_use_id);
    const classification = bridge.classify({ sessionKey: session.key, toolResultIds: ids });
    if (classification.kind === "waiting") {
      return respondError(
        sink,
        400,
        "invalid_request_error",
        `Advisor 仍在等待 ${classification.missing.length} 个 tool_result（${classification.missing.join(", ")}）；请把同一条 assistant 消息里的工具结果一次性返回。`,
      );
    }

    if (classification.kind !== "lead" && bridge.forSession(session.key).length) {
      // A fresh user turn (or a foreign/orphaned result batch) supersedes the
      // previous turn's unanswered tool_use. The controller from the previous
      // turn is already gone, so this only drops stale pending entries.
      abortSession(session.key, "client_aborted");
    }

    const controller = new AbortController();
    session.abortController = controller;
    session.aborted = null;
    let onCallerAbort = null;
    if (args.signal) {
      onCallerAbort = () => {
        try {
          controller.abort(args.signal.reason ?? new Error("aborted"));
        } catch {
          // Ignore.
        }
      };
      if (args.signal.aborted) onCallerAbort();
      else args.signal.addEventListener("abort", onCallerAbort, { once: true });
    }
    const signal = controller.signal;

    try {
      if (classification.kind === "lead") {
        if (signal.aborted || session.aborted) return abortedResult();
        const entries = bridge.take(classification.ids);
        const cancelled =
          entries.length > 0 &&
          entries.every((entry) => {
            const block = resultBlocks.find((item) => item.tool_use_id === entry.id);
            return isCancellationResult(block);
          });
        if (cancelled) {
          abortSession(session.key, "client_aborted");
          return writeTurnResponse({
            session,
            parsed,
            sink,
            texts: ["已按用户中止当前的 Advisor 工具调用；任务已暂停，可重新发起请求继续。"],
            toolUses: [],
            usage: { input_tokens: 0, output_tokens: 0 },
          });
        }
        const results = buildToolResultBlocks(entries, resultBlocks);
        const pendingUnknown = session.pendingLeadUnknownResults ?? [];
        session.pendingLeadUnknownResults = [];
        session.mainMessages.push({ role: "user", content: [...results, ...pendingUnknown] });
        session.pendingLeadIds = [];

        if (opts.mode === "proactive") {
          for (const block of [...results, ...pendingUnknown]) {
            if (block?.is_error === true) {
              session.consecutiveFailures += 1;
            } else {
              session.consecutiveFailures = 0;
              session.failureReviewTriggered = false;
            }
          }
          let failureTrigger = false;
          if (
            opts.autoOnFailures > 0 &&
            session.consecutiveFailures >= opts.autoOnFailures &&
            !session.failureReviewTriggered
          ) {
            session.failureReviewTriggered = true;
            failureTrigger = true;
          }
          const stepsDue = session.stepsSinceReview >= opts.reviewEverySteps;
          if (stepsDue || failureTrigger) {
            const trigger = failureTrigger && stepsDue ? "steps+failures" : failureTrigger ? "failures" : "steps";
            const review = await runMidReview({ session, trigger, signal });
            if (review.aborted || isAborted(session, signal)) return abortedResult();
          }
        }
        return await runMainLoop({ session, parsed, sink, signal });
      }

      if (classification.kind === "unknown") {
        log(
          `advisor orphaned tool_result (${classification.ids.length}) treated as a fresh turn: ${classification.ids
            .slice(0, 3)
            .join(", ")}`,
        );
      }
      const sanitized = sanitizeClientMessages(parsed.messages);
      // Shallow-copy the outer list: sanitizeClientMessages may return the
      // caller's own parsed.messages array, and the main loop appends to
      // session.mainMessages on every step.
      session.mainMessages = Array.isArray(sanitized) ? sanitized.slice() : [];
      session.texts = userTexts(parsed.messages);
      session.aborted = null;
      session.pendingLeadIds = [];
      session.pendingLeadUnknownResults = [];
      startTask(session);
      return await runMainLoop({ session, parsed, sink, signal });
    } finally {
      if (args.signal && onCallerAbort) args.signal.removeEventListener("abort", onCallerAbort);
      if (session.abortController === controller) session.abortController = null;
    }
  }

  // ---- read models --------------------------------------------------------

  function resolveSession(target) {
    if (typeof target === "string") {
      sweepSessions();
      return sessions.get(target) ?? null;
    }
    if (target && typeof target === "object") return target;
    return null;
  }

  function stateInfo(sessionKeyOrSession) {
    const session = resolveSession(sessionKeyOrSession);
    let state = null;
    try {
      if (session?.taskId) state = store.loadState(session.taskId);
    } catch {
      state = null;
    }
    let byRole = {};
    try {
      if (session?.taskId) byRole = store.usageByRole(session.taskId) ?? {};
    } catch {
      byRole = {};
    }
    const emptyBucket = () => ({ calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    const lastAdvice = session?.lastAdvice
      ? {
          stage: session.lastAdvice.stage,
          chars: session.lastAdvice.chars,
          truncated: session.lastAdvice.truncated === true,
          preview: String(session.lastAdvice.text ?? "").slice(0, 500),
        }
      : null;
    return {
      workflow: ADVISOR_WORKFLOW,
      mode: opts.mode,
      sessionKey: session?.key ?? (typeof sessionKeyOrSession === "string" ? sessionKeyOrSession : null),
      taskId: session?.taskId ?? null,
      phase: state?.phase ?? "READY",
      mainSteps: session?.mainSteps ?? 0,
      stepsSinceReview: session?.stepsSinceReview ?? 0,
      consultations: session?.consultations ?? 0,
      deliveryReviews: session?.deliveryReviews ?? 0,
      consecutiveFailures: session?.consecutiveFailures ?? 0,
      lastAdviceStatus: session?.lastAdviceStatus ?? "none",
      lastAdvice,
      advisor: { providerId: workerRoute.providerId, modelId: workerRoute.modelId },
      usage: { ...byRole, advisor: byRole.advisor ?? emptyBucket() },
      pending: bridge.stats(),
      pendingLead: session?.pendingLeadIds?.length ?? 0,
      aborted: session?.aborted ?? null,
    };
  }

  function adminSnapshot() {
    let tasks = [];
    try {
      tasks = store.listTasks(20).map((task) => ({
        taskId: task.taskId,
        sessionKey: task.sessionKey,
        phase: task.phase,
        updatedAt: task.updatedAt,
        usage: store.usageByRole(task.taskId),
      }));
    } catch (err) {
      log(`advisor admin snapshot tasks failed: ${err?.message ?? err}`);
    }
    return {
      workflow: ADVISOR_WORKFLOW,
      mode: opts.mode,
      options: { ...opts },
      mainRoute: { providerId: leadRoute.providerId, modelId: leadRoute.modelId },
      advisorRoute: { providerId: workerRoute.providerId, modelId: workerRoute.modelId },
      pending: bridge.stats(),
      sessions: [...sessions.values()].map((session) => ({
        key: session.key,
        taskId: session.taskId,
        mainSteps: session.mainSteps,
        consultations: session.consultations,
        deliveryReviews: session.deliveryReviews,
        lastAdviceStatus: session.lastAdviceStatus,
        aborted: session.aborted,
        activeTurns: session.activeTurns,
        pendingLead: session.pendingLeadIds.length,
      })),
      tasks,
    };
  }

  const coordinator = {
    workflow: ADVISOR_WORKFLOW,
    mode: opts.mode,
    options: { ...opts },
    workflowOptions: { ...opts },
    bridge,
    leadRoute,
    workerRoute,
    prompts,
    config,
    handleTurn,
    abortSession,
    stateInfo,
    adminSnapshot,
    session: (sessionKey) => {
      sweepSessions();
      const session = sessions.get(sessionKey) ?? null;
      if (session) touchSession(session);
      return session;
    },
    sessions,
    close: () => {
      for (const session of sessions.values()) {
        try {
          session.abortController?.abort(new Error("gateway_closed"));
        } catch {
          // Already aborted.
        }
      }
      bridge.clear();
      sessions.clear();
    },
  };
  coordinatorRef.current = coordinator;
  return coordinator;
}
