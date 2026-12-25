// gateway/client-codec.mjs — client dialect codec for the Swarm engine.
//
// Pure functions: no engine/store/pairs imports, no I/O. The engine's internal
// wire shape is Anthropic Messages; this file detects the caller's dialect,
// normalizes an OpenAI Chat Completions request into that internal shape, and
// adapts the internal response (JSON or SSE) back to the client dialect.
//
// Anthropic is the default and the identity dialect: requests without any
// OpenAI marker pass through untouched (the byte-equality invariant).
// An OpenAI client whose request carries NO marker (plain text chat, no
// tools) must self-identify — header `x-swarm-client: openai`,
// `x-swarm-dialect: openai`, or a body field `dialect`/`format` = "openai" —
// otherwise it is served as Anthropic (see gateway/UPSTREAM.md).

import {
  DIALECT_RESPONSES,
  hasResponsesMarkers,
  imageBlockFromUrl,
  normalizeResponsesRequest,
  responsesErrorBody,
  responsesResponseBody,
  responsesStreamFromAnthropic,
} from "./responses-codec.mjs";
import { pumpSseBody } from "./sse-pump.mjs";

export { DIALECT_RESPONSES, normalizeResponsesRequest };

/** Header that may carry either a dialect token or a free-form client label. */
export const CLIENT_HEADER = "x-swarm-client";
export const DIALECT_HEADER = "x-swarm-dialect";
/** Session-id headers, in precedence order (x-magpie-session stays first). */
export const SESSION_HEADERS = ["x-magpie-session", "x-swarm-session", "x-session-id", "x-client-session"];

export const DIALECT_ANTHROPIC = "anthropic";
export const DIALECT_OPENAI = "openai";

const DIALECT_TOKENS = new Set([DIALECT_ANTHROPIC, DIALECT_OPENAI, DIALECT_RESPONSES]);

/** is_error convention for OpenAI role:'tool' string content (P1-4). */
const TOOL_ERROR_PREFIX = "[error]";
const TOOL_CANCEL_PREFIX = "[cancelled]";

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Read one header case-insensitively from Headers | plain object | [name,value] pairs. */
export function headerValue(headers, name) {
  if (!headers) return "";
  const wanted = String(name).toLowerCase();
  if (typeof headers.get === "function") {
    const value = headers.get(name);
    return typeof value === "string" ? value.trim() : "";
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (Array.isArray(pair) && String(pair[0]).toLowerCase() === wanted) {
        return typeof pair[1] === "string" ? pair[1].trim() : "";
      }
    }
    return "";
  }
  if (typeof headers === "object") {
    for (const [key, value] of Object.entries(headers)) {
      if (String(key).toLowerCase() === wanted) {
        return typeof value === "string" ? value.trim() : "";
      }
    }
  }
  return "";
}

/** A header/body value that is a dialect token rather than a free-form label. */
export function dialectToken(value) {
  const token = String(value ?? "").trim().toLowerCase();
  return DIALECT_TOKENS.has(token) ? token : null;
}

/**
 * OpenAI-only shapes that cannot be produced by an Anthropic Messages client.
 * Deliberately does NOT include fields that exist in both dialects (model,
 * stream, temperature, top_p, max_tokens, metadata).
 */
function hasOpenAiMarkers(body) {
  if (!isPlainObject(body)) return false;
  if (body.max_completion_tokens !== undefined) return true;
  if (body.reasoning_effort !== undefined) return true;
  if (body.parallel_tool_calls !== undefined) return true;
  if (typeof body.user === "string" && body.user) return true;
  const tools = Array.isArray(body.tools) ? body.tools : [];
  if (tools.some((tool) => isPlainObject(tool) && (tool.type === "function" || isPlainObject(tool.function)))) return true;
  if (typeof body.tool_choice === "string" || (isPlainObject(body.tool_choice) && body.tool_choice.type === "function")) return true;
  const messages = Array.isArray(body.messages) ? body.messages : [];
  for (const message of messages) {
    if (!isPlainObject(message)) continue;
    if (message.role === "tool" || message.role === "developer") return true;
    if (Array.isArray(message.tool_calls)) return true;
    // OpenAI content parts (Anthropic never emits these type names).
    const parts = Array.isArray(message.content) ? message.content : [];
    if (parts.some((part) => isPlainObject(part) && (part.type === "image_url" || part.type === "refusal" || part.type === "input_text"))) return true;
  }
  return false;
}

/** Path-only fallback for requests whose body is unreadable or carries no dialect marker. */
function dialectFromPath(pathValue) {
  if (pathValue === undefined || pathValue === null) return null;
  let pathname = String(pathValue);
  try {
    pathname = new URL(pathname, "http://127.0.0.1").pathname;
  } catch {
    // Keep the raw value; the suffix checks still work for plain paths.
  }
  pathname = pathname.replace(/\/+$/, "");
  if (/\/responses$/i.test(pathname)) return DIALECT_RESPONSES;
  if (/\/chat\/completions$/i.test(pathname)) return DIALECT_OPENAI;
  return null;
}

/**
 * Resolve the request dialect (P1-1). An explicit override always wins; shape
 * detection only ever upgrades to openai/responses; a known endpoint path is
 * the last fallback; anything ambiguous stays anthropic.
 */
export function detectDialect({ headers, body, path } = {}) {
  const explicit =
    dialectToken(headerValue(headers, CLIENT_HEADER)) ??
    dialectToken(headerValue(headers, DIALECT_HEADER)) ??
    dialectToken(body?.dialect) ??
    dialectToken(body?.format);
  if (explicit) return explicit;
  if (hasResponsesMarkers(body)) return DIALECT_RESPONSES;
  if (hasOpenAiMarkers(body)) return DIALECT_OPENAI;
  return dialectFromPath(path) ?? DIALECT_ANTHROPIC;
}

/**
 * Sanitize a client label before it is interpolated into the Lead system
 * prompt. Control characters and line breaks are removed first (so a header
 * cannot inject a new prompt line), whitespace is collapsed, only Unicode
 * letters/digits and a small punctuation set survive (CJK labels and the
 * "客户端" default must stay valid), the result is truncated to 64 characters,
 * and an empty result lets the caller fall back to the pair/default label.
 */
export function normalizeClientLabel(raw) {
  const collapsed = String(raw ?? "")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!collapsed) return "";
  const cleaned = collapsed
    .replace(/[^\p{L}\p{N}._+ -]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  return [...cleaned].slice(0, 64).join("").trim();
}

/**
 * The Lead-facing client label (P1-6 input): an x-swarm-client value that is
 * a real name wins over the pair's configured clientLabel; a bare dialect
 * token in that header is not a name and does not become one.
 */
export function clientLabelFor({ headers, pair, dialect } = {}) {
  const fromHeader = normalizeClientLabel(headerValue(headers, CLIENT_HEADER));
  if (fromHeader && !dialectToken(fromHeader)) return fromHeader;
  const fromPair = normalizeClientLabel(pair?.clientLabel);
  if (fromPair) return fromPair;
  return dialect === DIALECT_OPENAI || dialect === DIALECT_RESPONSES ? "客户端" : "Anthropic";
}

// ---- inbound: OpenAI -> internal anthropic shape ----------------------------

/** One OpenAI content part -> one internal block (null = drop). */
function openAiPartToBlock(part) {
  if (typeof part === "string") return { type: "text", text: part };
  if (!isPlainObject(part)) return null;
  if (part.type === "text" || part.type === "input_text") return { type: "text", text: String(part.text ?? "") };
  if (part.type === "refusal") return { type: "text", text: String(part.refusal ?? part.text ?? "") };
  if (part.type === "image_url") {
    // Swarm never dereferences the URL: a base64 data: URL becomes an image, a
    // public http(s) URL is passed on as a URL image for the Magpie gateway to
    // fetch, and anything else leaves a text marker at the image's position.
    const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
    return imageBlockFromUrl(url) ?? { type: "text", text: "[image omitted: image_url is missing]" };
  }
  // Already-anthropic blocks (text/image/tool_use/tool_result) pass through.
  // A source.url here is NOT re-validated (unlike image_url above): shape
  // fidelity for mixed-dialect bodies. The codec's placeholder substitution
  // is an early courtesy for the fields it rewrites, not a security boundary
  // — the fetch-time gate is the Magpie host's netguard.
  if (typeof part.type === "string" && ["image", "tool_use", "tool_result"].includes(part.type)) return { ...part };
  return { type: "text", text: typeof part.text === "string" ? part.text : "" };
}

function openAiContentToBlocks(content) {
  if (content == null) return [];
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  if (Array.isArray(content)) {
    const blocks = [];
    for (const part of content) {
      const block = openAiPartToBlock(part);
      if (block) blocks.push(block);
    }
    return blocks;
  }
  return [{ type: "text", text: String(content) }];
}

/**
 * tool_calls[].function.arguments is a JSON STRING. Parsed objects become the
 * tool_use input verbatim; an unparseable payload is kept under {_raw} so the
 * Lead can see what the model emitted instead of the call silently losing its
 * arguments ({} would fabricate "no arguments", which is worse — see P-notes).
 */
function toolCallInput(call) {
  const raw = call?.function?.arguments;
  if (raw === undefined || raw === null) return isPlainObject(call?.input) ? call.input : {};
  if (isPlainObject(raw)) return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return isPlainObject(parsed) ? parsed : { _raw: parsed };
  } catch {
    return { _raw: String(raw) };
  }
}

function toolCallToBlock(call) {
  if (!isPlainObject(call)) return null;
  const name = String(call.function?.name ?? call.name ?? "").trim();
  if (!name) return null;
  // The id round-trips verbatim: the pending map keys on it.
  return { type: "tool_use", id: String(call.id ?? ""), name, input: toolCallInput(call) };
}

/** role:'tool' message -> one tool_result block (is_error conventions: P1-4). */
function toolMessageToBlock(message) {
  const raw = message?.content;
  let content;
  let isError = message?.is_error === true;
  if (typeof raw === "string") {
    content = raw;
    if (raw.startsWith(TOOL_ERROR_PREFIX) || raw.startsWith(TOOL_CANCEL_PREFIX)) isError = true;
  } else if (Array.isArray(raw)) {
    // Block-array content passes through untouched — nested image blocks with
    // URL sources included. Not re-validated for the same reason as the
    // already-anthropic parts in openAiPartToBlock: the host's netguard is the
    // fetch-time gate; the codec never dereferences the URL.
    content = raw;
  } else if (isPlainObject(raw)) {
    if (raw.is_error === true || raw.error != null || raw.status === "error") isError = true;
    content = typeof raw.content === "string" ? raw.content : typeof raw.text === "string" ? raw.text : JSON.stringify(raw);
  } else {
    content = raw == null ? "" : String(raw);
  }
  return {
    type: "tool_result",
    tool_use_id: String(message?.tool_call_id ?? ""),
    content,
    ...(isError ? { is_error: true } : {}),
  };
}

/** tools[] OpenAI -> internal tool descriptors (type:'function' unwrapped). */
function normalizeTools(tools) {
  if (!Array.isArray(tools)) return tools;
  const out = [];
  for (const tool of tools) {
    if (!isPlainObject(tool)) continue;
    if (tool.type === "function" || isPlainObject(tool.function)) {
      const fn = tool.function ?? {};
      out.push({
        name: String(fn.name ?? tool.name ?? ""),
        ...(fn.description || tool.description ? { description: String(fn.description ?? tool.description) } : {}),
        input_schema: isPlainObject(fn.parameters) ? fn.parameters : { type: "object" },
      });
      continue;
    }
    out.push(tool);
  }
  return out;
}

function normalizeToolChoice(choice) {
  if (choice === undefined || choice === null) return undefined;
  if (typeof choice === "string") {
    if (choice === "none") return { type: "none" };
    if (choice === "auto") return { type: "auto" };
    if (choice === "required") return { type: "any" };
    return undefined;
  }
  if (isPlainObject(choice) && choice.type === "function") {
    const name = String(choice.function?.name ?? "").trim();
    return name ? { type: "tool", name } : undefined;
  }
  return undefined;
}

/**
 * Normalize an OpenAI Chat Completions body into the internal Anthropic
 * Messages shape. Returns a NEW object; the input is never mutated.
 *
 * - Consecutive role:'tool' messages merge into ONE role:'user' message whose
 *   content holds every tool_result (P1-2: without the merge a parallel round
 *   deadlocks on the waiting-400, since only the last message is read).
 * - role:'system'/'developer' messages fold into the top-level `system`
 *   param (composeSystem and the session-key seed read only that).
 * - assistant content AND tool_calls are both preserved on one message.
 * - max_completion_tokens falls back into max_tokens; every other
 *   OpenAI-only parameter is left on the body (inert — nothing reads it).
 */
export function normalizeRequest(body, options = {}) {
  const dialect = typeof options === "string" ? options : options?.dialect;
  if (dialect === DIALECT_RESPONSES) return normalizeResponsesRequest(body);
  const parsed = isPlainObject(body) ? body : {};
  const out = { ...parsed };
  const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
  const systemParts = [];
  const normalized = [];
  let pendingToolRun = null;
  const flushToolRun = () => {
    if (!pendingToolRun) return;
    normalized.push({ role: "user", content: pendingToolRun });
    pendingToolRun = null;
  };
  for (const message of messages) {
    if (!isPlainObject(message)) continue;
    if (message.role === "system" || message.role === "developer") {
      flushToolRun();
      const text =
        typeof message.content === "string" ? message.content : openAiContentToBlocks(message.content).map((block) => block.text ?? "").join("");
      if (text.trim()) systemParts.push(text);
      continue;
    }
    if (message.role === "tool") {
      (pendingToolRun ??= []).push(toolMessageToBlock(message));
      continue;
    }
    flushToolRun();
    if (message.role === "assistant") {
      const content = [...openAiContentToBlocks(message.content)];
      if (Array.isArray(message.tool_calls)) {
        for (const call of message.tool_calls) {
          const block = toolCallToBlock(call);
          if (block) content.push(block);
        }
      }
      normalized.push({ role: "assistant", content });
      continue;
    }
    if (message.role === "user") {
      normalized.push({ role: "user", content: openAiContentToBlocks(message.content) });
      continue;
    }
    normalized.push(message);
  }
  flushToolRun();
  out.messages = normalized;

  if (systemParts.length) {
    const existing = parsed.system;
    const base =
      typeof existing === "string"
        ? existing
        : Array.isArray(existing)
          ? existing.map((block) => (block && typeof block.text === "string" ? block.text : "")).join("\n")
          : "";
    out.system = [base, ...systemParts].filter((part) => String(part).trim()).join("\n");
  }
  if (parsed.max_tokens === undefined && parsed.max_completion_tokens !== undefined) {
    out.max_tokens = parsed.max_completion_tokens;
  }
  const choice = normalizeToolChoice(parsed.tool_choice);
  if (choice !== undefined) out.tool_choice = choice;
  const tools = normalizeTools(parsed.tools);
  if (tools !== undefined) out.tools = tools;
  return out;
}

const OPEN_EFFORTS = new Set(["minimal", "low", "medium", "high", "xhigh", "max"]);
const CLOSED_EFFORTS = new Set(["none", "off", "disabled"]);

/** trim + lower-case of a string effort; "" for anything else, including blank. */
function effortToken(value) {
  if (typeof value !== "string") return "";
  return value.trim().toLowerCase();
}

/**
 * First non-empty effort string, in source order. An unrecognized token still
 * counts as the hit: it does not fall through to a later source, and the
 * caller treats it as "no effort" so a bad header cannot be replaced by the
 * client's reasoning_effort.
 */
function givenEffort(headers, raw) {
  const body = isPlainObject(raw) ? raw : {};
  const sources = [
    headerValue(headers, "x-magpie-effort"),
    body.reasoning_effort,
    isPlainObject(body.reasoning) ? body.reasoning.effort : undefined,
  ];
  for (const source of sources) {
    const token = effortToken(source);
    if (token) return token;
  }
  return "";
}

/**
 * Stamp the host's reasoning effort onto a dialect-normalized Messages body.
 *
 * The body a plugin receives is not what the vendor sees (magpie 0.1.7482
 * pluginFetch). The host passes the selected variant in X-Magpie-Effort, and
 * GLM/DeepSeek/GPT only honor output_config.effort — without thinking enabled
 * or adaptive, that effort never turns thinking on. So an open level sets
 * both. Returns a new object when a known level applies, and the same object
 * otherwise. The input is never mutated.
 *
 * Sources, first non-empty string wins (trim + lower-case):
 *   1. header x-magpie-effort
 *   2. raw body reasoning_effort
 *   3. raw body reasoning.effort
 * No source, or an unrecognized token: return the body unchanged.
 *
 * `raw` is the pre-normalization body. Omit it to read effort fields from
 * `body` itself (the anthropic path, where they are the same object).
 */
export function applyMagpieEffort(body, { headers, raw } = {}) {
  if (!isPlainObject(body)) return body;
  const token = givenEffort(headers, raw === undefined ? body : raw);
  if (CLOSED_EFFORTS.has(token)) {
    const next = { ...body, thinking: { type: "disabled" } };
    if (isPlainObject(body.output_config)) {
      const rest = {};
      for (const [key, value] of Object.entries(body.output_config)) {
        if (key === "effort") continue;
        rest[key] = value;
      }
      if (Object.keys(rest).length > 0) next.output_config = rest;
      else delete next.output_config;
    }
    return next;
  }
  if (!OPEN_EFFORTS.has(token)) return body;
  const next = { ...body };
  const thinkingType = isPlainObject(body.thinking) ? body.thinking.type : undefined;
  // enabled/adaptive already open thinking; disabled (or anything else)
  // conflicts with an open level and would leave the vendor on budget-only.
  if (thinkingType === "enabled" || thinkingType === "adaptive") next.thinking = body.thinking;
  else next.thinking = { type: "enabled" };
  const base = isPlainObject(body.output_config) ? body.output_config : {};
  next.output_config = { ...base, effort: token };
  return next;
}

// ---- outbound: internal anthropic shape -> OpenAI ----------------------------

function openAiFinishReason(stopReason) {
  if (stopReason === "tool_use") return "tool_calls";
  if (stopReason === "max_tokens") return "length";
  return "stop";
}

function openAiUsage(usage) {
  const input = Number.isFinite(usage?.input_tokens) ? usage.input_tokens : 0;
  const output = Number.isFinite(usage?.output_tokens) ? usage.output_tokens : 0;
  const out = { prompt_tokens: input, completion_tokens: output, total_tokens: input + output };
  // OpenAI has no cache-creation analogue; cache reads map to cached_tokens and
  // the field is omitted when the upstream reported none.
  if (Number.isFinite(usage?.cache_read_input_tokens)) {
    out.prompt_tokens_details = { cached_tokens: usage.cache_read_input_tokens };
  }
  return out;
}

/** {type:'error',error:{type,message}} -> {error:{message,type,code}}. */
export function openAiErrorBody(anthropicError) {
  const error = isPlainObject(anthropicError?.error) ? anthropicError.error : {};
  return { error: { message: String(error.message ?? "Swarm 内部错误"), type: String(error.type ?? "api_error"), code: error.code ?? null } };
}

/** Internal anthropic message JSON -> OpenAI chat.completion JSON. */
export function openAiCompletionBody(message) {
  const blocks = Array.isArray(message?.content) ? message.content : [];
  const text = blocks.filter((block) => block && block.type === "text").map((block) => block.text).join("");
  const calls = blocks.filter((block) => block && block.type === "tool_use");
  const toolCalls = calls.length
    ? calls.map((call, index) => ({
        id: String(call.id ?? `call_${index}`),
        type: "function",
        function: { name: String(call.name ?? ""), arguments: JSON.stringify(call.input ?? {}) },
      }))
    : undefined;
  return {
    id: String(message?.id ?? "chatcmpl-swarm"),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: String(message?.model ?? "auto"),
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: text || null,
          ...(toolCalls ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: openAiFinishReason(message?.stop_reason),
      },
    ],
    usage: openAiUsage(message?.usage),
  };
}

const sseLine = (data) => `data: ${JSON.stringify(data)}\n\n`;

/**
 * Transform the engine's Anthropic SSE body into an OpenAI
 * chat.completion.chunk stream (`delta` chunks, then `data: [DONE]`).
 * Events the dialect has no analogue for (ping, content_block_stop) are
 * skipped; an `error` frame becomes one error object chunk then [DONE].
 */
export function openAiStreamFromAnthropic(source, decoder = new TextDecoder()) {
  const encoder = new TextEncoder();
  // Downstream-cancel plumbing (same pattern as responsesStreamFromAnthropic):
  // the pump reads through getReader(), so the source is LOCKED for the whole
  // pump and cancel() on it would reject with TypeError instead of reaching
  // the engine's SSE body. The pump hands us its reader via onReader, and
  // cancel() below propagates through that reader (reader.cancel(reason)
  // reaches the source exactly once), falling back to source.cancel only when
  // no reader exists yet.
  let activeReader = null;
  let cancelledByDownstream = false;
  return new ReadableStream({
    async start(controller) {
      let reader = null;
      let messageId = "chatcmpl-swarm";
      let model = "auto";
      let promptTokens = 0;
      let cachedTokens = null;
      let toolIndex = -1;
      let doneSent = false;
      // Emit the OpenAI stream terminator exactly once, even when the upstream
      // Anthropic stream is cut short without a message_stop frame.
      const emitDone = () => {
        if (doneSent) return;
        doneSent = true;
        try {
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        } catch {
          // Controller already closed/errored — nothing left to terminate.
        }
      };
      const blockToolIndex = new Map();
      const chunk = (delta, finishReason = null, extra = {}) =>
        encoder.encode(
          sseLine({
            id: messageId,
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [{ index: 0, delta, finish_reason: finishReason }],
            ...extra,
          }),
        );
      const flush = (frame) => {
        const data = /^data: (.*)$/m.exec(frame);
        if (!data) return;
        let payload;
        try {
          payload = JSON.parse(data[1]);
        } catch {
          return; // Not a JSON event (comment line, keepalive) — skip.
        }
        if (payload.type === "ping") return;
        if (payload.type === "message_start") {
          messageId = String(payload.message?.id ?? messageId);
          model = String(payload.message?.model ?? model);
          promptTokens = Number.isFinite(payload.message?.usage?.input_tokens) ? payload.message.usage.input_tokens : 0;
          if (Number.isFinite(payload.message?.usage?.cache_read_input_tokens)) {
            cachedTokens = payload.message.usage.cache_read_input_tokens;
          }
          controller.enqueue(chunk({ role: "assistant", content: "" }));
          return;
        }
        if (payload.type === "content_block_start") {
          const block = payload.content_block;
          if (block?.type === "tool_use") {
            toolIndex += 1;
            blockToolIndex.set(payload.index, toolIndex);
            controller.enqueue(
              chunk({
                tool_calls: [
                  {
                    index: toolIndex,
                    id: String(block.id ?? `call_${toolIndex}`),
                    type: "function",
                    function: { name: String(block.name ?? ""), arguments: "" },
                  },
                ],
              }),
            );
          }
          return;
        }
        if (payload.type === "content_block_delta") {
          const delta = payload.delta ?? {};
          if (delta.type === "text_delta") {
            controller.enqueue(chunk({ content: String(delta.text ?? "") }));
            return;
          }
          if (delta.type === "input_json_delta" && blockToolIndex.has(payload.index)) {
            controller.enqueue(
              chunk({ tool_calls: [{ index: blockToolIndex.get(payload.index), function: { arguments: String(delta.partial_json ?? "") } }] }),
            );
          }
          return;
        }
        if (payload.type === "message_delta") {
          // Anthropic splits usage: input_tokens on message_start,
          // output_tokens on message_delta. OpenAI reports both on one chunk.
          const output = Number.isFinite(payload.usage?.output_tokens) ? payload.usage.output_tokens : 0;
          controller.enqueue(
            chunk({}, openAiFinishReason(payload.delta?.stop_reason), {
              usage: {
                prompt_tokens: promptTokens,
                completion_tokens: output,
                total_tokens: promptTokens + output,
                ...(cachedTokens !== null ? { prompt_tokens_details: { cached_tokens: cachedTokens } } : {}),
              },
            }),
          );
          return;
        }
        if (payload.type === "message_stop") {
          emitDone();
          return;
        }
        if (payload.type === "error") {
          controller.enqueue(encoder.encode(sseLine(openAiErrorBody(payload))));
          emitDone();
          return;
        }
        // content_block_start(text) / content_block_stop / anything else: no
        // OpenAI analogue — the deltas they frame still arrive.
      };
      try {
        // Read to EOF (never stop at message_stop): the OpenAI stream always
        // terminates with exactly one [DONE], emitted below / by emitDone.
        await pumpSseBody(source, flush, () => false, undefined, {
          decoder,
          preferReader: true,
          onReader: (value) => {
            reader = value;
            activeReader = value;
          },
        });
      } catch (err) {
        if (cancelledByDownstream) return;
        controller.error(err);
        return;
      } finally {
        if (activeReader === reader) activeReader = null;
        try {
          reader?.releaseLock();
        } catch {
          // Reader already cancelled/released downstream.
        }
      }
      // A downstream cancel mid-pump resolves the pump's pending read as done;
      // nothing may be enqueued or closed on a cancelled stream (both throw
      // TypeError), and no [DONE] is owed to a cancelled reader.
      if (cancelledByDownstream) return;
      emitDone();
      controller.close();
    },

    cancel(reason) {
      cancelledByDownstream = true;
      const reader = activeReader;
      activeReader = null;
      let pending;
      try {
        if (reader) pending = reader.cancel(reason);
      } catch {
        // Ignore cancellation races.
      }
      try {
        if (reader) reader.releaseLock();
      } catch {
        // Pending read/cancel operation still owns the lock.
      }
      try {
        // No reader (pump not started or already finished): cancel the source
        // directly. While the reader existed this throws synchronously
        // (locked) — caught, the reader's cancel already carried the reason.
        const sourceCancel = source.cancel(reason);
        if (sourceCancel && typeof sourceCancel.catch === "function") {
          sourceCancel.catch(() => {});
        }
      } catch {
        // Locked/already-cancelled source: reader.cancel already propagated.
      }
      return pending && typeof pending.catch === "function" ? pending.catch(() => {}) : undefined;
    },
  });
}

/**
 * Adapt the engine Response to the client dialect. Anthropic returns the
 * response untouched (identity). OpenAI: a JSON body is rewritten as
 * chat.completion or the chat error shape; an event-stream body is pumped
 * through openAiStreamFromAnthropic. Any other content type fails loudly
 * rather than leaking Anthropic bytes to an OpenAI client.
 */
export async function adaptResponse({ response, dialect } = {}) {
  if (dialect === DIALECT_RESPONSES) {
    const contentType = String(response.headers.get("content-type") ?? "");
    if (contentType.includes("text/event-stream")) {
      return new Response(responsesStreamFromAnthropic(response.body), {
        status: response.status,
        headers: response.headers,
      });
    }
    if (contentType.includes("application/json")) {
      const fallback = response.clone();
      let body;
      try {
        body = await response.json();
      } catch {
        return fallback;
      }
      const out =
        body?.type === "error" || body?.error ? responsesErrorBody(body) : responsesResponseBody(body);
      // Preserve the gateway's retry headers (Retry-After, X-Should-Retry) on
      // the rewritten JSON body; its length and content-type are ours now.
      const headers = new Headers(response.headers);
      headers.delete("content-length");
      headers.set("content-type", "application/json; charset=utf-8");
      return new Response(JSON.stringify(out), { status: response.status, headers });
    }
    throw new Error(
      `responses dialect cannot adapt response content-type ${contentType || "(none)"}`,
    );
  }
  if (dialect !== DIALECT_OPENAI) return response;
  const contentType = String(response.headers.get("content-type") ?? "");
  if (contentType.includes("text/event-stream")) {
    return new Response(openAiStreamFromAnthropic(response.body), {
      status: response.status,
      headers: response.headers,
    });
  }
  if (contentType.includes("application/json")) {
    const fallback = response.clone();
    let body;
    try {
      body = await response.json();
    } catch {
      return fallback;
    }
    const out = body?.type === "error" ? openAiErrorBody(body) : openAiCompletionBody(body);
    // Preserve the gateway's retry headers (Retry-After, X-Should-Retry) on
    // the rewritten JSON body; its length and content-type are ours now.
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.set("content-type", "application/json; charset=utf-8");
    return new Response(JSON.stringify(out), { status: response.status, headers });
  }
  throw new Error(`openai dialect cannot adapt response content-type ${contentType || "(none)"}`);
}
