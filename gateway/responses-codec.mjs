// gateway/responses-codec.mjs — OpenAI Responses API dialect codec.
//
// Pure functions only: no engine/store imports, no I/O, no third-party
// dependencies. Requests are normalized into the engine's internal Anthropic
// Messages shape; internal Anthropic messages, errors and SSE streams are
// adapted out to the Responses API shape (`/v1/responses`).
//
// The module is intentionally standalone (it must not import client-codec.mjs,
// which imports this file).

export const DIALECT_RESPONSES = "responses";

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function firstNonEmptyString(...values) {
  for (const value of values) {
    if (value === undefined || value === null) continue;
    const text = String(value);
    if (text !== "") return text;
  }
  return null;
}

function finiteNumber(value) {
  return Number.isFinite(value) ? value : 0;
}

function stringifyJsonSafe(value) {
  try {
    const json = JSON.stringify(value ?? {});
    return json === undefined ? "{}" : json;
  } catch {
    return "{}";
  }
}

function uniqueId(prefix, seed, used) {
  const clean = String(seed ?? "").trim() || "fusion";
  const base = `${prefix}_${clean}`;
  let id = base;
  let suffix = 1;
  while (used.has(id)) {
    id = `${base}_${suffix}`;
    suffix += 1;
  }
  used.add(id);
  return id;
}

const RESPONSES_MARKER_PART_TYPES = new Set(["input_text", "input_image", "output_text", "refusal"]);
const RESPONSES_ITEM_TYPES = new Set(["message", "function_call", "function_call_output", "reasoning"]);

/**
 * Shape heuristic for the OpenAI Responses API (`/v1/responses`). Callers
 * with an explicit dialect header/body field are detected before this runs;
 * this only recognizes Responses-only request fields and item shapes. A
 * top-level `messages` field marks a Chat/Anthropic body and suppresses the
 * input-item checks so those dialects are not misclassified.
 */
export function hasResponsesMarkers(body) {
  if (!isPlainObject(body)) return false;
  // A top-level messages field marks a Chat/Anthropic body; suppress every
  // Responses-only marker check so those dialects are never misclassified.
  if (body.messages !== undefined) return false;

  if (typeof body.input === "string" || Array.isArray(body.input)) return true;
  if (typeof body.instructions === "string" || Array.isArray(body.instructions)) return true;
  if (body.max_output_tokens !== undefined) return true;

  const tools = Array.isArray(body.tools) ? body.tools : [];
  if (tools.some((tool) => isPlainObject(tool) && tool.type === "function" && typeof tool.name === "string")) {
    return true;
  }

  const input = Array.isArray(body.input) ? body.input : [];
  for (const item of input) {
    if (!isPlainObject(item)) continue;
    if (RESPONSES_ITEM_TYPES.has(item.type)) return true;
    // A Responses message item may omit `type` and carry only role/content.
    if (item.type === undefined && typeof item.role === "string" && "content" in item) return true;
    const parts = Array.isArray(item.content) ? item.content : [];
    if (parts.some((part) => isPlainObject(part) && RESPONSES_MARKER_PART_TYPES.has(part.type))) return true;
  }
  return false;
}

// ---- inbound normalization: Responses request -> internal Anthropic ---------

const DATA_URL_RE = /^data:([^;,]+)?(;base64)?,(.*)$/s;

function imageBlockFromDataUrl(url) {
  const match = DATA_URL_RE.exec(String(url ?? ""));
  if (!match || !match[2]) return null;
  return {
    type: "image",
    source: {
      type: "base64",
      media_type: match[1] || "application/octet-stream",
      data: match[3],
    },
  };
}

function copyAnthropicBlock(block) {
  if (!isPlainObject(block)) return null;
  if (block.type === "text") return { ...block, type: "text", text: String(block.text ?? "") };
  if (block.type === "image") {
    const out = { ...block, type: "image" };
    if (isPlainObject(block.source)) out.source = { ...block.source };
    return out;
  }
  if (block.type === "tool_use") {
    const out = { ...block, type: "tool_use" };
    if (isPlainObject(block.input)) out.input = { ...block.input };
    return out;
  }
  if (block.type === "tool_result") {
    const out = { ...block, type: "tool_result" };
    if (Array.isArray(block.content)) {
      out.content = block.content.map(copyAnthropicBlock).filter(Boolean);
    }
    return out;
  }
  return null;
}

/** One Responses input content part -> one internal Anthropic block (or null). */
function responsesPartToBlock(part) {
  if (typeof part === "string") return { type: "text", text: part };
  if (!isPlainObject(part)) return null;
  const type = part.type;

  if (type === "input_text" || type === "output_text") {
    return { type: "text", text: String(part.text ?? "") };
  }
  if (type === "text") {
    return { ...part, type: "text", text: String(part.text ?? "") };
  }
  if (type === "refusal") {
    return { type: "text", text: String(part.refusal ?? part.text ?? "") };
  }
  if (type === "input_image" || type === "image_url") {
    const rawUrl = part.image_url;
    const url = typeof rawUrl === "string" ? rawUrl : isPlainObject(rawUrl) ? rawUrl.url : part.url;
    const image = imageBlockFromDataUrl(url);
    if (image) return image;
    if (url !== undefined && url !== null && String(url) !== "") {
      return { type: "text", text: "[image omitted: remote image_url is not fetched]" };
    }
    if (part.file_id !== undefined && part.file_id !== null && String(part.file_id) !== "") {
      return { type: "text", text: "[image omitted: file_id is not fetched]" };
    }
    return null;
  }
  if (type === "image" || type === "tool_use" || type === "tool_result") {
    return copyAnthropicBlock(part);
  }
  if (typeof part.text === "string") return { type: "text", text: part.text };
  return null;
}

function responsesContentToBlocks(content) {
  if (content === null || content === undefined) return [];
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (Array.isArray(content)) {
    const blocks = [];
    for (const part of content) {
      const block = responsesPartToBlock(part);
      if (block) blocks.push(block);
    }
    return blocks;
  }
  if (isPlainObject(content)) {
    const block = responsesPartToBlock(content);
    return block ? [block] : [];
  }
  return [{ type: "text", text: String(content) }];
}

function blocksToText(blocks) {
  return blocks
    .filter((block) => block && block.type === "text")
    .map((block) => String(block.text ?? ""))
    .join("");
}

function instructionsToText(instructions) {
  if (typeof instructions === "string") return instructions;
  if (Array.isArray(instructions)) {
    const parts = [];
    for (const item of instructions) {
      if (typeof item === "string") {
        parts.push(item);
      } else if (isPlainObject(item)) {
        if (typeof item.text === "string") parts.push(item.text);
        else if (typeof item.refusal === "string") parts.push(item.refusal);
      }
    }
    return parts.filter((part) => String(part).trim()).join("\n");
  }
  if (isPlainObject(instructions)) {
    if (typeof instructions.text === "string") return instructions.text;
    if (typeof instructions.refusal === "string") return instructions.refusal;
  }
  return "";
}

function anthropicSystemToText(system) {
  if (typeof system === "string") return system;
  if (Array.isArray(system)) {
    return system
      .map((block) => (isPlainObject(block) && typeof block.text === "string" ? block.text : ""))
      .join("\n");
  }
  if (isPlainObject(system) && typeof system.text === "string") return system.text;
  return "";
}

function parseResponsesArguments(raw) {
  if (raw === undefined || raw === null) return {};
  if (isPlainObject(raw)) return { ...raw };
  if (typeof raw === "string") {
    if (!raw.trim()) return {};
    try {
      const parsed = JSON.parse(raw);
      return isPlainObject(parsed) ? parsed : { _raw: parsed };
    } catch {
      return { _raw: raw };
    }
  }
  try {
    return { _raw: String(raw) };
  } catch {
    return { _raw: "" };
  }
}

function responsesToolOutputContent(output) {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    const blocks = [];
    for (const part of output) {
      const block = responsesPartToBlock(part);
      if (block) blocks.push(block);
    }
    return blocks;
  }
  if (output === undefined || output === null) return "";
  if (isPlainObject(output)) {
    try {
      const json = JSON.stringify(output);
      return json === undefined ? String(output) : json;
    } catch {
      return String(output);
    }
  }
  return String(output);
}

function normalizeResponsesTools(tools) {
  if (!Array.isArray(tools)) return tools;
  const out = [];
  for (const tool of tools) {
    if (!isPlainObject(tool)) continue;
    if (tool.type === "function" || isPlainObject(tool.function)) {
      const fn = isPlainObject(tool.function) ? tool.function : tool;
      const name = String(fn.name ?? tool.name ?? "");
      const description = fn.description ?? tool.description;
      const schemaSource = isPlainObject(fn.parameters) ? fn.parameters : tool.parameters;
      const entry = { name };
      if (typeof description === "string" && description !== "") entry.description = description;
      entry.input_schema = isPlainObject(schemaSource) ? { ...schemaSource } : { type: "object" };
      out.push(entry);
      continue;
    }
    // Built-in/non-function tools stay recognizable (inert passthrough).
    out.push({ ...tool });
  }
  return out;
}

function normalizeResponsesToolChoice(choice) {
  if (choice === undefined || choice === null) return undefined;
  if (typeof choice === "string") {
    if (choice === "auto") return { type: "auto" };
    if (choice === "none") return { type: "none" };
    if (choice === "required") return { type: "any" };
    return undefined;
  }
  if (!isPlainObject(choice)) return undefined;
  if (choice.type === "function") {
    const name = firstNonEmptyString(choice.name, choice.function?.name);
    return name ? { type: "tool", name: name.trim() } : undefined;
  }
  if (choice.type === "allowed_tools") {
    const tools = Array.isArray(choice.tools) ? choice.tools : [];
    if (tools.length === 1) {
      const only = tools[0];
      const name =
        typeof only === "string"
          ? only
          : isPlainObject(only)
            ? firstNonEmptyString(only.name, only.function?.name)
            : null;
      if (name && name.trim()) return { type: "tool", name: name.trim() };
    }
    const mode = String(choice.mode ?? "auto");
    if (mode === "auto") return { type: "auto" };
    if (mode === "required") return { type: "any" };
    if (mode === "none") return { type: "none" };
    return undefined;
  }
  // Tolerate already-Anthropic-style choices when a Responses body carries one.
  if (choice.type === "tool" && typeof choice.name === "string" && choice.name.trim()) {
    return { type: "tool", name: choice.name.trim() };
  }
  if (choice.type === "auto" || choice.type === "any" || choice.type === "none") {
    return { type: choice.type };
  }
  return undefined;
}

/**
 * Normalize a Responses request body into the internal Anthropic Messages
 * shape. Returns a fresh object; the input is never mutated.
 */
export function normalizeResponsesRequest(body) {
  const parsed = isPlainObject(body) ? body : {};
  const out = { ...parsed };
  delete out.input;
  delete out.instructions;
  delete out.max_output_tokens;

  const systemParts = [];
  const baseSystem = anthropicSystemToText(parsed.system);
  if (baseSystem.trim()) systemParts.push(baseSystem);
  const instructions = instructionsToText(parsed.instructions);
  if (instructions.trim()) systemParts.push(instructions);

  const messages = [];
  const appendMessage = (role, blocks, { keepEmpty = false } = {}) => {
    if (!Array.isArray(blocks)) return;
    if (blocks.length === 0 && !keepEmpty) return;
    const last = messages[messages.length - 1];
    if (last && last.role === role) {
      last.content.push(...blocks);
    } else {
      messages.push({ role, content: [...blocks] });
    }
  };

  let syntheticIndex = 1;
  const nextSyntheticCallId = () => `call_${syntheticIndex++}`;

  const input = parsed.input;
  if (typeof input === "string") {
    appendMessage("user", [{ type: "text", text: input }]);
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item === "string") {
        appendMessage("user", [{ type: "text", text: item }]);
        continue;
      }
      if (!isPlainObject(item)) continue;
      const type = item.type;
      const isMessage = type === "message" || (type === undefined && typeof item.role === "string");

      if (isMessage) {
        const role = String(item.role ?? "");
        if (role === "system" || role === "developer") {
          const text = blocksToText(responsesContentToBlocks(item.content));
          if (text.trim()) systemParts.push(text);
          continue;
        }
        if (role === "user" || role === "assistant") {
          appendMessage(role, responsesContentToBlocks(item.content), { keepEmpty: true });
        }
        continue;
      }

      if (type === "function_call") {
        const id = firstNonEmptyString(item.call_id, item.id) ?? nextSyntheticCallId();
        const name = String(item.name ?? item.function?.name ?? "");
        appendMessage("assistant", [
          { type: "tool_use", id, name, input: parseResponsesArguments(item.arguments) },
        ]);
        continue;
      }

      if (type === "function_call_output") {
        const toolUseId = firstNonEmptyString(item.call_id, item.id) ?? "";
        const block = {
          type: "tool_result",
          tool_use_id: toolUseId,
          content: responsesToolOutputContent(item.output),
        };
        if (item.is_error === true) block.is_error = true;
        appendMessage("user", [block]);
        continue;
      }

      if (type === "reasoning") continue;
      // Unknown item types are ignored safely.
    }
  }
  out.messages = messages;

  if (systemParts.length) out.system = systemParts.join("\n");
  else delete out.system;

  if (parsed.max_tokens === undefined && parsed.max_output_tokens !== undefined) {
    out.max_tokens = parsed.max_output_tokens;
  }

  if (parsed.tools !== undefined) out.tools = normalizeResponsesTools(parsed.tools);
  else delete out.tools;

  const choice = normalizeResponsesToolChoice(parsed.tool_choice);
  if (choice !== undefined) out.tool_choice = choice;
  else delete out.tool_choice;

  return out;
}

// ---- outbound: internal Anthropic -> Responses JSON/errors ------------------

function responsesUsage(usage) {
  const input = finiteNumber(usage?.input_tokens);
  const output = finiteNumber(usage?.output_tokens);
  const cached = finiteNumber(usage?.cache_read_input_tokens);
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: cached },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: input + output,
  };
}

/**
 * Internal Anthropic error -> Responses/OpenAI error envelope. Accepts
 * `{type:'error',error:{...}}`, `{error:{...}}`, plain Error instances and
 * `{message,...}` objects.
 */
export function responsesErrorBody(anthropicError) {
  let source = {};
  if (anthropicError instanceof Error) {
    source = anthropicError;
  } else if (isPlainObject(anthropicError)) {
    if (isPlainObject(anthropicError.error)) source = anthropicError.error;
    else if (typeof anthropicError.error === "string") {
      source = {
        message: anthropicError.error,
        type: anthropicError.type,
        code: anthropicError.code,
      };
    } else source = anthropicError;
  } else if (typeof anthropicError === "string") {
    source = { message: anthropicError };
  }

  const error = isPlainObject(source) || source instanceof Error ? source : {};
  const message =
    error.message !== undefined && error.message !== null
      ? String(error.message)
      : "Fusion 内部错误";
  const type = String(error.type ?? "api_error");
  const rawCode = error.code;
  const code =
    (typeof rawCode === "string" && rawCode !== "") || typeof rawCode === "number" ? rawCode : null;
  return { error: { message, type, param: null, code } };
}

/** Internal Anthropic message JSON -> Responses API response JSON. */
export function responsesResponseBody(message) {
  const blocks = Array.isArray(message?.content) ? message.content : [];
  const text = blocks
    .filter((block) => block && block.type === "text")
    .map((block) => String(block.text ?? ""))
    .join("");
  const toolBlocks = blocks.filter((block) => block && block.type === "tool_use");
  const usedIds = new Set();
  const output = [];

  if (text !== "" || toolBlocks.length === 0) {
    output.push({
      type: "message",
      id: uniqueId("msg", message?.id ?? "response", usedIds),
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text, annotations: [] }],
    });
  }

  toolBlocks.forEach((block, index) => {
    const callId = String(block.id ?? "");
    const args =
      typeof block.input === "string" ? block.input : stringifyJsonSafe(block.input ?? {});
    output.push({
      type: "function_call",
      id: uniqueId("fc", callId || String(index), usedIds),
      call_id: callId,
      name: String(block.name ?? ""),
      arguments: args,
      status: "completed",
    });
  });

  const status = message?.stop_reason === "max_tokens" ? "incomplete" : "completed";
  return {
    id: String(message?.id ?? "resp_fusion"),
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status,
    model: String(message?.model ?? "auto"),
    output,
    parallel_tool_calls: true,
    tool_choice: "auto",
    tools: [],
    usage: responsesUsage(message?.usage),
    incomplete_details: status === "incomplete" ? { reason: "max_output_tokens" } : null,
    error: null,
  };
}

// ---- outbound: internal Anthropic SSE -> Responses SSE ---------------------

const sseFrame = (type, payload) => `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;

/**
 * Adapt the engine's Anthropic SSE ReadableStream into a Responses API SSE
 * ReadableStream (one `event:`/`data:` frame per Responses event, incrementing
 * `sequence_number`, terminal `response.completed` or `response.failed`).
 */
export function responsesStreamFromAnthropic(source, decoder = new TextDecoder()) {
  const encoder = new TextEncoder();
  let activeReader = null;
  let cancelledByDownstream = false;
  let closed = false;

  return new ReadableStream({
    async start(controller) {
      const reader = source.getReader();
      activeReader = reader;
      let buffer = "";
      let sequence = 0;
      let terminal = false;

      let responseId = "resp_fusion";
      let model = "auto";
      const createdAt = Math.floor(Date.now() / 1000);
      let stopReason = null;
      let inputTokens = 0;
      let cachedTokens = 0;
      let outputTokens = 0;

      let nextOutputIndex = 0;
      const usedItemIds = new Set();
      const blockStates = new Map();
      const toolStates = [];
      let messageItem = null;
      let messageItemDone = false;

      const buildResponse = ({
        status,
        output = [],
        usage = null,
        incompleteDetails = null,
        error = null,
      }) => ({
        id: responseId,
        object: "response",
        created_at: createdAt,
        status,
        model,
        output,
        parallel_tool_calls: true,
        tool_choice: "auto",
        tools: [],
        usage,
        incomplete_details: incompleteDetails,
        error,
      });

      const inProgressSnapshot = () => buildResponse({ status: "in_progress", usage: null });

      const closeStream = () => {
        if (closed) return;
        closed = true;
        if (cancelledByDownstream) return;
        try {
          controller.close();
        } catch {
          // Already closed/cancelled by the downstream consumer.
        }
      };

      const emit = (type, fields = {}) => {
        if (closed || cancelledByDownstream) return null;
        const payload = { type, sequence_number: sequence, ...fields };
        sequence += 1;
        try {
          controller.enqueue(encoder.encode(sseFrame(type, payload)));
        } catch {
          cancelledByDownstream = true;
          return null;
        }
        return payload;
      };

      const emitFailed = (message) => {
        if (terminal || closed || cancelledByDownstream) return;
        terminal = true;
        const text = String(message ?? "").trim() || "Fusion 内部错误";
        emit("response.failed", {
          response: buildResponse({
            status: "failed",
            output: [],
            usage: null,
            error: { code: "server_error", message: text },
          }),
        });
        closeStream();
      };

      const messageContent = (item, onlyCompleted) =>
        item.parts
          .filter((part) => !onlyCompleted || part.completed)
          .map((part) => ({ type: "output_text", text: part.text, annotations: [] }));

      const messageItemSnapshot = (item, onlyCompleted) => ({
        type: "message",
        id: item.id,
        status: "completed",
        role: "assistant",
        content: messageContent(item, onlyCompleted),
      });

      const toolItemSnapshot = (state) => ({
        type: "function_call",
        id: state.itemId,
        call_id: state.callId,
        name: state.name,
        arguments: state.arguments,
        status: "completed",
      });

      const ensureTextState = (blockIndex) => {
        if (!messageItem) {
          messageItem = {
            id: uniqueId("msg", responseId, usedItemIds),
            outputIndex: nextOutputIndex++,
            parts: [],
          };
          emit("response.output_item.added", {
            output_index: messageItem.outputIndex,
            item: {
              type: "message",
              id: messageItem.id,
              status: "in_progress",
              role: "assistant",
              content: [],
            },
          });
        }

        const contentIndex = messageItem.parts.length;
        const part = { text: "", completed: false };
        messageItem.parts.push(part);
        emit("response.content_part.added", {
          item_id: messageItem.id,
          output_index: messageItem.outputIndex,
          content_index: contentIndex,
          part: { type: "output_text", text: "", annotations: [] },
        });
        const state = {
          kind: "text",
          blockIndex,
          item: messageItem,
          contentIndex,
          part,
          done: false,
        };
        blockStates.set(blockIndex, state);
        return state;
      };

      const getTextState = (blockIndex) => {
        const existing = blockStates.get(blockIndex);
        if (existing) return existing.kind === "text" ? existing : null;
        return ensureTextState(blockIndex);
      };

      const finalizeTextState = (state) => {
        if (!state || state.done) return;
        state.done = true;
        state.part.completed = true;
        const item = state.item;
        const text = state.part.text;
        emit("response.output_text.done", {
          item_id: item.id,
          output_index: item.outputIndex,
          content_index: state.contentIndex,
          text,
        });
        emit("response.content_part.done", {
          item_id: item.id,
          output_index: item.outputIndex,
          content_index: state.contentIndex,
          part: { type: "output_text", text, annotations: [] },
        });
      };

      // A single message item can collect several text blocks as content
      // parts, so close it only once at turn end after every part is done.
      const finalizeMessageItem = () => {
        if (!messageItem || messageItemDone) return;
        messageItemDone = true;
        emit("response.output_item.done", {
          output_index: messageItem.outputIndex,
          item: messageItemSnapshot(messageItem, true),
        });
      };

      const ensureToolState = (blockIndex, block) => {
        const callId = String(block.id ?? "");
        const name = String(block.name ?? "");
        const outputIndex = nextOutputIndex++;
        const itemId = uniqueId("fc", callId || `call_${outputIndex}`, usedItemIds);
        const state = {
          kind: "tool",
          blockIndex,
          itemId,
          callId,
          name,
          outputIndex,
          arguments: "",
          receivedDelta: false,
          initialInput: block.input,
          done: false,
        };
        blockStates.set(blockIndex, state);
        toolStates.push(state);
        emit("response.output_item.added", {
          output_index: outputIndex,
          item: {
            type: "function_call",
            id: itemId,
            call_id: callId,
            name,
            arguments: "",
            status: "in_progress",
          },
        });
        return state;
      };

      const finalizeToolState = (state) => {
        if (!state || state.done) return;
        state.done = true;
        if (
          (!state.receivedDelta || state.arguments === "") &&
          state.initialInput !== undefined &&
          state.initialInput !== null
        ) {
          state.arguments =
            typeof state.initialInput === "string"
              ? state.initialInput
              : stringifyJsonSafe(state.initialInput);
        }
        emit("response.function_call_arguments.done", {
          item_id: state.itemId,
          output_index: state.outputIndex,
          arguments: state.arguments,
        });
        emit("response.output_item.done", {
          output_index: state.outputIndex,
          item: toolItemSnapshot(state),
        });
      };

      const finalOutput = () => {
        const items = [];
        if (messageItem) {
          items.push({
            outputIndex: messageItem.outputIndex,
            item: messageItemSnapshot(messageItem, false),
          });
        }
        for (const state of toolStates) {
          items.push({ outputIndex: state.outputIndex, item: toolItemSnapshot(state) });
        }
        items.sort((left, right) => left.outputIndex - right.outputIndex);
        return items.map((entry) => entry.item);
      };

      const finalUsage = () =>
        responsesUsage({
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          cache_read_input_tokens: cachedTokens,
        });

      const completeTurn = () => {
        if (terminal || closed || cancelledByDownstream) return;
        for (const state of blockStates.values()) {
          if (state.kind === "text") finalizeTextState(state);
          else if (state.kind === "tool") finalizeToolState(state);
        }
        finalizeMessageItem();
        const status = stopReason === "max_tokens" ? "incomplete" : "completed";
        const response = buildResponse({
          status,
          output: finalOutput(),
          usage: finalUsage(),
          incompleteDetails: status === "incomplete" ? { reason: "max_output_tokens" } : null,
        });
        terminal = true;
        emit("response.completed", { response });
        closeStream();
      };

      const flushFrame = (frame) => {
        const match = /^data:\s?(.*)$/m.exec(frame);
        if (!match) return;
        const raw = match[1].trim();
        if (!raw) return;
        let payload;
        try {
          payload = JSON.parse(raw);
        } catch {
          return;
        }
        if (!isPlainObject(payload)) return;
        if (payload.type === "ping") return;

        if (payload.type === "message_start") {
          const message = isPlainObject(payload.message) ? payload.message : {};
          if (message.id !== undefined && message.id !== null && String(message.id) !== "") {
            responseId = String(message.id);
          }
          if (message.model !== undefined && message.model !== null && String(message.model) !== "") {
            model = String(message.model);
          }
          const usage = isPlainObject(message.usage) ? message.usage : {};
          if (Number.isFinite(usage.input_tokens)) inputTokens = usage.input_tokens;
          if (Number.isFinite(usage.cache_read_input_tokens)) {
            cachedTokens = usage.cache_read_input_tokens;
          }
          if (Number.isFinite(usage.output_tokens)) outputTokens = usage.output_tokens;
          emit("response.created", { response: inProgressSnapshot() });
          emit("response.in_progress", { response: inProgressSnapshot() });
          return;
        }

        if (payload.type === "content_block_start") {
          const index = payload.index;
          const block = payload.content_block;
          if (isPlainObject(block) && block.type === "text") {
            const existing = blockStates.get(index);
            if (existing && existing.kind !== "text") return;
            const state = existing ?? ensureTextState(index);
            const initial = String(block.text ?? "");
            if (initial && !state.done) {
              state.part.text += initial;
              emit("response.output_text.delta", {
                item_id: state.item.id,
                output_index: state.item.outputIndex,
                content_index: state.contentIndex,
                delta: initial,
              });
            }
            return;
          }
          if (isPlainObject(block) && block.type === "tool_use") {
            if (!blockStates.has(index)) ensureToolState(index, block);
            return;
          }
          // thinking/redacted_thinking/unknown blocks: ignored with their deltas.
          blockStates.set(index, { kind: "ignored" });
          return;
        }

        if (payload.type === "content_block_delta") {
          const index = payload.index;
          const delta = isPlainObject(payload.delta) ? payload.delta : {};
          if (delta.type === "text_delta") {
            const state = getTextState(index);
            if (!state || state.done) return;
            const text = String(delta.text ?? "");
            state.part.text += text;
            emit("response.output_text.delta", {
              item_id: state.item.id,
              output_index: state.item.outputIndex,
              content_index: state.contentIndex,
              delta: text,
            });
            return;
          }
          if (delta.type === "input_json_delta") {
            const state = blockStates.get(index);
            if (!state || state.kind !== "tool" || state.done) return;
            const partial = String(delta.partial_json ?? "");
            state.receivedDelta = true;
            state.arguments += partial;
            emit("response.function_call_arguments.delta", {
              item_id: state.itemId,
              output_index: state.outputIndex,
              delta: partial,
            });
            return;
          }
          return;
        }

        if (payload.type === "content_block_stop") {
          const state = blockStates.get(payload.index);
          if (!state) return;
          if (state.kind === "text") finalizeTextState(state);
          else if (state.kind === "tool") finalizeToolState(state);
          return;
        }

        if (payload.type === "message_delta") {
          if (payload.delta?.stop_reason !== undefined && payload.delta?.stop_reason !== null) {
            stopReason = payload.delta.stop_reason;
          }
          if (Number.isFinite(payload.usage?.output_tokens)) {
            outputTokens = payload.usage.output_tokens;
          }
          return;
        }

        if (payload.type === "message_stop") {
          completeTurn();
          return;
        }

        if (payload.type === "error") {
          const err = payload.error;
          const message =
            typeof err === "string"
              ? err
              : isPlainObject(err) && err.message !== undefined && err.message !== null
                ? String(err.message)
                : payload.message !== undefined && payload.message !== null
                  ? String(payload.message)
                  : "Fusion 内部错误";
          emitFailed(message);
        }
      };

      try {
        for (;;) {
          if (terminal || closed || cancelledByDownstream) {
            return;
          }
          let result;
          try {
            result = await reader.read();
          } catch (err) {
            if (cancelledByDownstream || terminal || closed) return;
            emitFailed(err instanceof Error ? err.message : String(err ?? "Fusion 内部错误"));
            return;
          }
          if (result.done) break;
          if (cancelledByDownstream || terminal || closed) return;
          const value = result.value;
          buffer += typeof value === "string" ? value : decoder.decode(value, { stream: true });
          buffer = buffer.replace(/\r\n/g, "\n");
          let split;
          while ((split = buffer.indexOf("\n\n")) >= 0) {
            const frame = buffer.slice(0, split);
            buffer = buffer.slice(split + 2);
            if (frame.trim()) flushFrame(frame);
            if (terminal || closed || cancelledByDownstream) return;
          }
        }

        if (terminal || closed || cancelledByDownstream) return;
        buffer += decoder.decode();
        buffer = buffer.replace(/\r\n/g, "\n");
        let split;
        while ((split = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, split);
          buffer = buffer.slice(split + 2);
          if (frame.trim()) flushFrame(frame);
          if (terminal || closed || cancelledByDownstream) return;
        }
        if (buffer.trim()) flushFrame(buffer);
        if (terminal || closed || cancelledByDownstream) return;
        emitFailed("Responses 流在 response.completed 之前结束");
      } catch (err) {
        if (cancelledByDownstream || terminal || closed) return;
        emitFailed(err instanceof Error ? err.message : String(err ?? "Fusion 内部错误"));
      } finally {
        if (activeReader === reader) activeReader = null;
        try {
          reader.releaseLock();
        } catch {
          // Reader already cancelled/released downstream.
        }
      }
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
