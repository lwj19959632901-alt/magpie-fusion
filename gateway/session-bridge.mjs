// gateway/session-bridge.mjs — the re-injection protocol layer (Stage 2, the
// documented core risk point).
//
// Apache-2.0. Original to this repository; the state transitions it exposes are
// the minimal set of dsh-model-fusion 0.2.11 host/coordinator.ts pause/resume
// (coordinator.ts:1764/1788) and native-worker.ts:63-166 start/continue/settle:
// a turn is either running, suspended awaiting the client's tool_result, or
// aborted (client gone / new user turn replaced the pending Worker).
//
// The client round trip this file implements:
//
//   client --POST /v1/messages--> gateway
//     gateway asks the Lead LLM; the Lead may call fusion_delegate (internal).
//     The gateway starts the Worker loop; the Worker's tool calls cannot be
//     executed in-process — they run through the client's own permission
//     surface. So the gateway emits them as `tool_use` blocks of the CURRENT
//     response (ids prefixed toolu_fusionw_) and ends the response with
//     stop_reason=tool_use.
//   The client executes, then --POST /v1/messages--> gateway with the tool_result.
//     classify() matches the tool_use ids against the pending map, the result
//     is fed back into the Worker loop as an observation, and the loop
//     continues (possibly emitting more tool_use, possibly submitting a report).
//
// Attribution rules (the plan's "续请求归属判定"):
//   * a request whose last user message carries tool_result blocks matching a
//     pending WORKER id  -> worker continuation (result becomes a Worker
//     observation);
//   * matching a pending LEAD id    -> lead continuation (the Lead called a
//     real read tool itself);
//   * no matching id but pending work exists for the session -> "waiting"
//     (partial results; the client must send the rest);
//   * no pending at all -> unknown (gateway restarted, or a foreign client).
//
// Session identity: anthropic-messages carries no session id, so a key is
// derived from the request (metadata first, then system + first user text). See
// deriveSessionKey.

import { createHash, randomUUID } from "node:crypto";

/** Worker-injected tool_use ids. Never appears in a client-native id. */
export const WORKER_TOOL_ID_PREFIX = "toolu_fusionw_";
/** Lead's own client-executed tool_use ids are the upstream ids; this prefix is
 * only used when the upstream id is missing (defensive). */
export const LEAD_TOOL_ID_PREFIX = "toolu_fusionl_";
/** Verifier-injected tool_use ids (fresh verification lane, 0.14 §A). */
export const VERIFIER_TOOL_ID_PREFIX = "toolu_fusionv_";
/** Swarm-injected tool_use ids (named worker / batch coordination, 0.15 §3.4). */
export const SWARM_TOOL_ID_PREFIX = "toolu_fusions_";

export const PENDING_TIMEOUT_DEFAULT_MS = 600_000;

const INTERNAL_TOOL_ID_PREFIXES = Object.freeze([
  LEAD_TOOL_ID_PREFIX,
  WORKER_TOOL_ID_PREFIX,
  VERIFIER_TOOL_ID_PREFIX,
  SWARM_TOOL_ID_PREFIX,
]);

/** True for every gateway-injected tool_use id prefix (lead/worker/verifier/swarm). */
export function isInjectedToolUseId(id) {
  if (typeof id !== "string") return false;
  return INTERNAL_TOOL_ID_PREFIXES.some((prefix) => id.startsWith(prefix));
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Normalize anthropic `content` (string | blocks[]) into an array of blocks. */
export function contentBlocks(content) {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (Array.isArray(content)) return content.filter(isPlainObject);
  return [];
}

/** Flatten a tool_result block's `content` into text. */
export function toolResultText(block) {
  const content = block?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && part.type === "text" && typeof part.text === "string") return part.text;
        return JSON.stringify(part);
      })
      .join("\n");
  }
  if (content === undefined || content === null) return "";
  return JSON.stringify(content);
}

/** All text blocks of a message (string content counts as one). */
export function messageText(message) {
  return contentBlocks(message?.content)
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
}

/** tool_result blocks of one message. */
export function toolResultBlocks(message) {
  return contentBlocks(message?.content).filter((block) => block && block.type === "tool_result" && typeof block.tool_use_id === "string");
}

/** The placeholder an elided tool_result's content becomes (stable per block). */
export function toolResultElisionPlaceholder(chars) {
  return `[已省略的历史工具输出：${chars} 字符；如仍需要请重新读取]`;
}

/**
 * Lead context aging (Stage 3, 2026-11-26): elide the CONTENT of old
 * tool_result blocks so a long task's Lead request stops growing linearly.
 *
 * Rules (deliberately conservative):
 *   - never drop a message, a tool_use id or a pairing: every tool_use keeps
 *     exactly one tool_result (the Anthropic contract), only `content` changes;
 *   - a tool_result is SKIPPED when its tool name starts with `fusion_` or is in
 *     protectedNames (the Worker report / orchestration result is the Lead's
 *     only evidence), when `is_error === true` (failures stay readable), and
 *     when it belongs to the most recent `keepRecent` tool_results. The window
 *     is counted over ALL tool_results in appearance order, protected entries
 *     included, so the last `keepRecent` results are the current task's working
 *     set whether or not any of them is protected on its own;
 *   - a result whose assistant `tool_use` cannot be found (no id -> name entry)
 *     is skipped conservatively: it might be a fusion_* report, and eliding the
 *     Lead's only evidence is worse than missing a saving;
 *   - candidates are elided oldest first until the serialized size of
 *     `messages` fits budgetBytes; a block whose original content is not larger
 *     than its placeholder is skipped (eliding would grow it);
 *   - bytes on BOTH sides of the decrement are JSON-encoded
 *     (JSON.stringify(content) / JSON.stringify(placeholder)), the same unit as
 *     `total`: raw UTF-8 lengths under-count the quotes/backslash escapes JSON
 *     adds (real tool output can be ~17% under-counted), which would let the
 *     loop over-elide;
 *   - the placeholder carries ONLY the block's own original character count
 *     (a string's length; for array/other content the length of its JSON
 *     serialization), so the same block always elides to the same bytes (no
 *     step counters — a moving placeholder would defeat prompt caching for no
 *     reason);
 *   - cloning preserves every other block field (is_error, cache_control, …);
 *     non-text content (images, …) is replaced whole; the input is never
 *     mutated and two calls with the same input are byte-identical.
 *
 * budgetBytes <= 0 is a ZERO BUDGET: every eligible block is elided (best
 * effort). This function has no "off" switch — the disabled semantics belong to
 * the caller (the coordinator short-circuits budget 0 and never calls it).
 *
 * Returns { messages, elided, freedBytes }. `messages` is the ORIGINAL array
 * reference when nothing was elided (elided 0), otherwise a new array whose
 * untouched messages keep their identity.
 *
 * 🔴 This module must not import coordinator.mjs (protectedNames is passed by
 * the caller): coordinator imports this file, and a cycle would break both.
 */
export function elideOldToolResults(messages, { budgetBytes, keepRecent = 12, protectedNames = [] } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  // No usable budget (hand-built caller): behave like the disabled switch.
  if (!Number.isFinite(budgetBytes)) return { messages: list, elided: 0, freedBytes: 0 };
  let total = Buffer.byteLength(JSON.stringify(list));
  if (total <= budgetBytes) return { messages: list, elided: 0, freedBytes: 0 };

  // tool_use id -> tool name, from the assistant messages (the only place the
  // name lives; a tool_result block carries just the id).
  const names = new Map();
  for (const message of list) {
    if (!message || message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block && block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
        names.set(block.id, block.name);
      }
    }
  }
  const protectedList = Array.isArray(protectedNames) ? protectedNames : [];
  const isProtectedName = (name) =>
    typeof name === "string" && (name.startsWith("fusion_") || protectedList.includes(name));

  // Every tool_result in appearance order; the trailing window is untouchable.
  const results = [];
  for (let messageIndex = 0; messageIndex < list.length; messageIndex += 1) {
    const message = list[messageIndex];
    if (!message || !Array.isArray(message.content)) continue;
    for (let blockIndex = 0; blockIndex < message.content.length; blockIndex += 1) {
      const block = message.content[blockIndex];
      if (!block || block.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
      results.push({ messageIndex, blockIndex, block });
    }
  }
  const keep = Number.isFinite(keepRecent) ? Math.max(0, Math.trunc(keepRecent)) : 12;
  const eligible = Math.max(0, results.length - keep);
  const out = list.slice();
  const clonedMessages = new Set();
  let elided = 0;
  let freedBytes = 0;
  for (let index = 0; index < eligible; index += 1) {
    if (total <= budgetBytes) break;
    const { messageIndex, blockIndex, block } = results[index];
    if (block.is_error === true) continue;
    const name = names.get(block.tool_use_id);
    // No assistant tool_use carries this id: the result cannot be classified,
    // and it might be a fusion_* report. Skip rather than risk the evidence.
    if (name === undefined) continue;
    if (isProtectedName(name)) continue;
    // Both sides in JSON-encoded bytes, the SAME unit `total` uses (see the
    // rule list above; raw UTF-8 lengths under-count JSON's escaping).
    const serialized = JSON.stringify(block.content) ?? "";
    const contentBytes = Buffer.byteLength(serialized);
    const originalChars = typeof block.content === "string" ? block.content.length : serialized.length;
    const placeholder = toolResultElisionPlaceholder(originalChars);
    const placeholderBytes = Buffer.byteLength(JSON.stringify(placeholder));
    if (contentBytes <= placeholderBytes) continue;
    if (!clonedMessages.has(messageIndex)) {
      const message = list[messageIndex];
      out[messageIndex] = { ...message, content: message.content.slice() };
      clonedMessages.add(messageIndex);
    }
    out[messageIndex].content[blockIndex] = { ...block, content: placeholder };
    const freed = contentBytes - placeholderBytes;
    total -= freed;
    freedBytes += freed;
    elided += 1;
  }
  if (!elided) return { messages: list, elided: 0, freedBytes: 0 };
  return { messages: out, elided, freedBytes };
}

/**
 * Did the client report this call as interrupted by the user rather than as a
 * tool observation? Anthropic clients mark a Stop with `is_error: true` and a
 * fixed short notice ("Interrupted by user", "操作已取消", ...). The Worker
 * must not keep running on such a result: that is the user's stop, i.e. the
 * coordinator's pause transition (coordinator.ts:1764), not a tool failure the
 * Worker should adapt to.
 *
 * Matching is anchored to a whole trimmed line of a SHORT result (<= 512
 * chars). Ordinary tool output that merely mentions abort/cancel — a test log
 * such as `expected abort() to be called` or `操作已取消的次数应为 0` — must
 * stay an observation, never a Stop.
 */
const CANCELLATION_TEXT_MAX_CHARS = 512;

const CANCELLATION_PATTERNS = Object.freeze([
  // English client Stop notices.
  /^(?:request\s+)?interrupted(?:\s+by\s+(?:the\s+)?user)?(?:\s+for\s+tool\s+use)?[.!]?$/i,
  /^(?:the\s+)?user\s+(?:doesn'?t|does\s+not)\s+want\s+to\s+(?:proceed\s+with\s+this\s+tool\s+use|take\s+this\s+action\s+right\s+now)\b.*$/i,
  /^(?:the\s+)?user\s+(?:has\s+)?(?:rejected|cancell?ed|aborted|interrupted|stopped)(?:\s+(?:this|the))?(?:\s+(?:tool(?:\s+use)?|action|request|operation|call))?[.!]?$/i,
  /^(?:this\s+)?(?:tool(?:\s+use)?|action|request|operation|call)\s+(?:was\s+|has\s+been\s+)?(?:cancell?ed|aborted|interrupted|stopped)(?:\s+by\s+(?:the\s+)?user)?[.!]?$/i,
  /^stopped\s+by\s+(?:the\s+)?user[.!]?$/i,
  // Chinese client Stop notices.
  /^(?:用户|使用者)\s*(?:已)?\s*(?:拒绝|取消|中止|中断|打断|停止)(?:了)?\s*(?:这个|该|本次)?\s*(?:工具调用|操作|请求|调用)?[。.!]?$/,
  /^(?:这个|该|本次)?\s*(?:工具调用|操作|请求|调用)\s*(?:已|被)\s*(?:用户)?\s*(?:取消|中止|中断|打断|停止)(?:了)?[。.!]?$/,
  /^(?:操作已取消|已被中断|已按用户中止|用户已停止|请求已中断|请求已取消)[。.!]?$/,
]);

export function isCancellationResult(block) {
  if (!block || block.type !== "tool_result" || block.is_error !== true) return false;
  const text = toolResultText(block).trim();
  if (!text || text.length > CANCELLATION_TEXT_MAX_CHARS) return false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (CANCELLATION_PATTERNS.some((pattern) => pattern.test(line))) return true;
  }
  return false;
}

/** The last message must be the user's continuation; that is where results land. */
export function lastToolResults(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index];
    if (!message || message.role !== "user") continue;
    const blocks = toolResultBlocks(message);
    return blocks;
  }
  return [];
}

/** Every text block the user wrote, in order (requirements are checked against these). */
export function userTexts(messages) {
  const list = Array.isArray(messages) ? messages : [];
  return list
    .filter((message) => message && message.role === "user")
    .flatMap((message) => contentBlocks(message.content).filter((block) => block.type === "text").map((block) => block.text))
    .filter((text) => typeof text === "string" && text.trim() !== "");
}

function systemText(system) {
  if (typeof system === "string") return system;
  if (Array.isArray(system)) return system.map((block) => (block && typeof block.text === "string" ? block.text : "")).join("\n");
  return "";
}

/** Join the client system prompt with the gateway's role prompt. */
export function composeSystem(rolePrompt, clientSystem) {
  const client = systemText(clientSystem).trim();
  const role = String(rolePrompt ?? "").trim();
  if (!client) return role;
  if (!role) return client;
  return `${role}\n\n---\n\n${client}`;
}

/** Payload length used in the textless-first-user structural digest. */
function blockStructureLength(block) {
  if (typeof block.text === "string") return block.text.length;
  const source = block.source;
  if (isPlainObject(source)) {
    if (typeof source.data === "string") return source.data.length;
    if (typeof source.url === "string") return source.url.length;
  }
  if (typeof block.content === "string") return block.content.length;
  const serialized = JSON.stringify(block);
  return typeof serialized === "string" ? serialized.length : 0;
}

/**
 * Session key used to scope pending entries and the durable task.
 * `metadata.session_id` / `metadata.user_id` win when present, then the
 * OpenAI-style top-level `user` field; otherwise the digest of (system +
 * first user text) — stable for a conversation because both are fixed at
 * turn one. When the first user message carries no text (empty or image-only),
 * a structured digest of its blocks (type + length sequence) joins the seed
 * so different sessions do not collide; text-bearing seeds stay byte-identical
 * to the original digest.
 */
export function deriveSessionKey(parsed) {
  const meta = isPlainObject(parsed?.metadata) ? parsed.metadata : {};
  for (const field of ["session_id", "sessionId", "user_id", "userId"]) {
    const value = meta[field];
    if (typeof value === "string" && value.trim()) return `meta:${value.trim()}`;
  }
  // The OpenAI `user` field is an explicit client-side identity hint; it sits
  // between metadata and the digest (client-codec session-key precedence).
  if (typeof parsed?.user === "string" && parsed.user.trim()) return `usr:${parsed.user.trim()}`;
  const firstUser = (Array.isArray(parsed?.messages) ? parsed.messages : []).find((message) => message && message.role === "user");
  const firstUserText = messageText(firstUser);
  let seed = `${systemText(parsed?.system)}\n${firstUserText}`;
  if (!firstUserText) {
    const shape = contentBlocks(firstUser?.content).map((block) => [
      typeof block.type === "string" ? block.type : "",
      blockStructureLength(block),
    ]);
    const structure = createHash("sha256").update(JSON.stringify(shape), "utf8").digest("hex");
    seed += `\n${structure}`;
  }
  return `conv:${createHash("sha256").update(seed, "utf8").digest("hex").slice(0, 20)}`;
}

/**
 * Strip Worker-injected blocks from a client transcript before it becomes the
 * Lead's context. The Lead never said the Worker's commentary and never called
 * the Worker's tools; showing them would corrupt its view of the conversation
 * and double-count the tool results on the next request.
 *
 * An assistant message that contains any injected tool_use is dropped whole
 * (a response is either Lead-authored or Worker-authored, never mixed). A user
 * message keeps its text and non-injected results; it is dropped when nothing
 * else remains.
 */
export function sanitizeClientMessages(messages) {
  const list = Array.isArray(messages) ? messages : [];
  // Copy-on-write: `out` is allocated only once a message is actually dropped,
  // a user tool_result is stripped, or a legacy string content is normalized
  // to blocks. A transcript already in clean block-array form with nothing to
  // strip is returned as the SAME array, and its messages/content/blocks keep
  // their original references (no per-turn deep clone).
  let out = null;
  const copyAt = (index) => {
    if (out === null) out = list.slice(0, index);
  };
  for (let index = 0; index < list.length; index += 1) {
    const message = list[index];
    if (!isPlainObject(message)) {
      copyAt(index);
      continue;
    }
    const rawContent = message.content;
    const blocks = contentBlocks(rawContent);
    const cleanArray = Array.isArray(rawContent) && rawContent.length === blocks.length;
    if (message.role === "assistant") {
      const injected = blocks.some((block) => block.type === "tool_use" && typeof block.id === "string" && isInjectedToolUseId(block.id));
      if (injected) {
        copyAt(index);
        continue;
      }
      if (!cleanArray) {
        // Legacy string content (or malformed entries) still normalizes to
        // block form exactly as before; only the clean-array path is CoW.
        copyAt(index);
        out.push({ role: "assistant", content: blocks.slice() });
        continue;
      }
      if (out !== null) out.push(message);
      continue;
    }
    if (message.role === "user") {
      const kept = blocks.filter(
        (block) => !(block.type === "tool_result" && typeof block.tool_use_id === "string" && isInjectedToolUseId(block.tool_use_id)),
      );
      if (kept.length !== blocks.length) {
        copyAt(index);
        // A user message whose every block was injected disappears entirely;
        // otherwise only its content array and wrapper are rebuilt.
        if (kept.length) out.push({ ...message, content: kept });
        continue;
      }
      if (!cleanArray) {
        copyAt(index);
        out.push({ role: "user", content: kept.slice() });
        continue;
      }
      if (out !== null) out.push(message);
      continue;
    }
    // system/tool roles do not appear in anthropic-messages; keep them verbatim.
    if (out !== null) out.push(message);
  }
  return out ?? list;
}

/**
 * Text stub left on the Lead path where image blocks were stripped, so a
 * text-only Lead is told about the images instead of silently losing them.
 */
export const IMAGE_STUB_PREFIX = "[图片提示]";

/**
 * The Lead-path stub for N stripped images (the "retina" forwarding notice).
 */
export function imageStubText(count) {
  return `${IMAGE_STUB_PREFIX} 用户本轮附了 ${count} 张图片，已转发给 Sidekick 视觉通道；需要视觉内容请通过 fusion_delegate 委派描述。`;
}

/**
 * Vision passthrough: remove top-level `image` blocks from the USER messages of
 * a (already sanitized) client transcript, and return them for the Worker path.
 * Sibling of sanitizeClientMessages, which stays the default and does not
 * touch images: a pair whose Lead takes images never calls this.
 *
 * Only a user message's own image blocks are taken. Images nested inside
 * tool_result blocks and images inside assistant messages are left exactly
 * where they are (the same exposure as without forwarding): a tool_result's
 * images belong to the tool observation the Lead must read, and re-sending an
 * assistant's own blocks back to it is its provider's business.
 *
 * Where images were removed the message keeps its position with a text stub in
 * their place (the Lead is informed, never silently blind). A message that
 * would become empty keeps the stub alone.
 *
 * Returns { messages, images }: a new message list (untouched messages are the
 * same objects), and the stripped blocks in transcript order (shallow copies,
 * the `source` payload is passed through unchanged).
 */
export function stripClientImages(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const images = [];
  let touched = false;
  const out = list.map((message) => {
    if (!isPlainObject(message) || message.role !== "user" || !Array.isArray(message.content)) return message;
    const taken = message.content.filter((block) => isPlainObject(block) && block.type === "image");
    if (!taken.length) return message;
    touched = true;
    for (const block of taken) images.push({ ...block });
    // One pass: each image becomes the stub the first time, nothing after.
    // The stub keeps the FIRST image's position, so text around the pictures
    // (a question asked after them) keeps its order; a message that held only
    // images is left with the stub alone.
    let stubbed = false;
    const content = message.content.flatMap((block) => {
      if (!(isPlainObject(block) && block.type === "image")) return [block];
      if (stubbed) return [];
      stubbed = true;
      return [{ type: "text", text: imageStubText(taken.length) }];
    });
    return { ...message, content };
  });
  return { messages: touched ? out : list, images };
}

// ---------------------------------------------------------------------------
// pending map
// ---------------------------------------------------------------------------

const OWNER_PATTERN = /^[a-z0-9:_-]{1,64}$/;

/** Accept any non-empty trimmed owner token; fall back to "worker" when invalid. */
function normalizeOwner(owner) {
  if (typeof owner !== "string") return "worker";
  const trimmed = owner.trim();
  if (!trimmed || !OWNER_PATTERN.test(trimmed)) return "worker";
  return trimmed;
}

function pendingId(owner) {
  const prefix =
    owner === "worker"
      ? WORKER_TOOL_ID_PREFIX
      : owner === "verifier"
        ? VERIFIER_TOOL_ID_PREFIX
        : owner === "lead"
          ? LEAD_TOOL_ID_PREFIX
          : SWARM_TOOL_ID_PREFIX;
  return `${prefix}${randomUUID().replace(/-/g, "")}`;
}

/**
 * Create the pending registry.
 *
 * options:
 *   timeoutMs   how long a suspended tool_use may wait for the client before it
 *               is abandoned (default PENDING_TIMEOUT_DEFAULT_MS; 0 disables)
 *   onAbandon   ({sessionKey, reason, ids}) => void — the coordinator marks the
 *               session aborted/worker stopped
 *   now         clock injection for tests
 */
export function createSessionBridge(options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : PENDING_TIMEOUT_DEFAULT_MS;
  const onAbandon = typeof options.onAbandon === "function" ? options.onAbandon : () => {};
  const pending = new Map();
  const bySession = new Map();

  const indexAdd = (sessionKey, id) => {
    let set = bySession.get(sessionKey);
    if (!set) {
      set = new Set();
      bySession.set(sessionKey, set);
    }
    set.add(id);
  };
  const indexRemove = (sessionKey, id) => {
    const set = bySession.get(sessionKey);
    if (!set) return;
    set.delete(id);
    if (!set.size) bySession.delete(sessionKey);
  };

  function drop(id) {
    const entry = pending.get(id);
    if (!entry) return null;
    pending.delete(id);
    indexRemove(entry.sessionKey, id);
    if (entry.timer) clearTimeout(entry.timer);
    return entry;
  }

  return {
    /** Reserve a tool_use id before it is written to the response stream. */
    register(entry = {}) {
      const owner = normalizeOwner(entry.owner);
      const id = typeof entry.id === "string" && entry.id ? entry.id : pendingId(owner);
      if (pending.has(id)) throw new Error(`duplicate tool_use id ${id}`);
      const record = {
        id,
        owner,
        sessionKey: String(entry.sessionKey ?? ""),
        name: typeof entry.name === "string" ? entry.name : "",
        workerToolUseId: typeof entry.workerToolUseId === "string" ? entry.workerToolUseId : null,
        step: Number.isFinite(entry.step) ? entry.step : null,
        createdAt: Date.now(),
        timer: null,
      };
      pending.set(id, record);
      indexAdd(record.sessionKey, id);
      if (timeoutMs > 0) {
        record.timer = setTimeout(() => {
          const gone = drop(id);
          if (gone) onAbandon({ sessionKey: gone.sessionKey, reason: "pending_timeout", ids: [gone.id] });
        }, timeoutMs);
        record.timer.unref?.();
      }
      return record;
    },

    /** Generate an id without registering (the caller registers with it). */
    nextId(owner) {
      return pendingId(owner);
    },

    has(id) {
      return pending.has(id);
    },

    entry(id) {
      return pending.get(id) ?? null;
    },

    /**
     * Attribute one client continuation.
     * Returns one of:
     *   {kind:'new-turn'}
     *   {kind:'worker'|'lead'|'verifier'|'swarm:<name>', ids, entries}
     *   {kind:'multi', owner:'mixed', owners, groups, ids, entries}
     *   {kind:'waiting', missing, owners}
     *   {kind:'unknown', ids}
     */
    classify({ sessionKey, toolResultIds = [] } = {}) {
      if (!Array.isArray(toolResultIds) || !toolResultIds.length) return { kind: "new-turn" };
      const key = String(sessionKey ?? "");
      // Only pending entries of THIS session may be attributed. An id that
      // belongs to another session is unknown here (the coordinator degrades
      // unknown to a fresh turn) and never borrows that session's entry.
      const matched = toolResultIds
        .map((id) => pending.get(id))
        .filter((entry) => entry && entry.sessionKey === key);
      if (!matched.length) {
        // No pending entry of this session owns these ids: a gateway restart,
        // a foreign session's id or a foreign client. Never guess an owner.
        return { kind: "unknown", ids: [...new Set(toolResultIds)] };
      }
      const resultIdSet = new Set(toolResultIds);
      const owners = new Set(matched.map((entry) => entry.owner));
      const ownerList = [...owners];
      if (ownerList.length > 1) {
        // Multi-owner continuation (Swarm wave): wait until every pending id
        // of every matched owner in this session has arrived, then group.
        const sessionIds = [...(bySession.get(key) ?? [])].filter((id) => owners.has(pending.get(id)?.owner));
        const missing = sessionIds.filter((id) => !resultIdSet.has(id));
        if (missing.length) return { kind: "waiting", missing, owners: ownerList };
        const groups = ownerList.map((owner) => {
          const entries = matched.filter((entry) => entry.owner === owner);
          return { owner, ids: entries.map((entry) => entry.id), entries };
        });
        return {
          kind: "multi",
          owner: "mixed",
          owners: ownerList,
          groups,
          ids: matched.map((entry) => entry.id),
          entries: matched,
        };
      }
      const owner = ownerList[0];
      const sessionIds = new Set([...(bySession.get(key) ?? [])].filter((id) => pending.get(id)?.owner === owner));
      const missing = [...sessionIds].filter((id) => !resultIdSet.has(id));
      if (missing.length) return { kind: "waiting", missing, owners: owner };
      return { kind: owner, ids: matched.map((entry) => entry.id), entries: matched };
    },

    /** Consume entries (resolve their timers). */
    take(ids = []) {
      const out = [];
      for (const id of ids) {
        const entry = drop(id);
        if (entry) out.push(entry);
      }
      return out;
    },

    /** Pending entries for one session (admin/diagnostics). */
    forSession(sessionKey, owner) {
      const ids = [...(bySession.get(sessionKey) ?? [])];
      return ids
        .map((id) => pending.get(id))
        .filter(Boolean)
        .filter((entry) => !owner || entry.owner === owner);
    },

    /**
     * Drop every pending entry of a session (client Abort / a new user turn
     * replaced a suspended Worker) and report them in one callback.
     */
    abortSession(sessionKey, reason = "aborted") {
      const entries = this.forSession(sessionKey);
      for (const entry of entries) drop(entry.id);
      if (entries.length) onAbandon({ sessionKey, reason, ids: entries.map((entry) => entry.id), entries });
      return entries;
    },

    clear() {
      for (const id of [...pending.keys()]) drop(id);
    },

    stats() {
      const byOwner = { lead: 0, worker: 0, verifier: 0 };
      const sessions = {};
      for (const entry of pending.values()) {
        byOwner[entry.owner] = (byOwner[entry.owner] ?? 0) + 1;
        sessions[entry.sessionKey] = (sessions[entry.sessionKey] ?? 0) + 1;
      }
      return { total: pending.size, byOwner, sessions };
    },
  };
}

// ---------------------------------------------------------------------------
// response writing
// ---------------------------------------------------------------------------

function approxTokens(text) {
  return Math.max(1, Math.ceil(String(text ?? "").length / 4));
}

function sendJson(sink, status, payload) {
  if (sink.headersSent) return 0;
  const body = JSON.stringify(payload);
  sink.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) });
  sink.end(body);
  return Buffer.byteLength(body);
}

/**
 * Write one assistant message to the client: SSE when the request asked to
 * stream, otherwise a single JSON body. `sink` is the minimal response surface
 * shared by Node's ServerResponse (standalone gateway) and the Magpie plugin's
 * ReadableStream adapter (gateway/plugin/engine.mjs):
 *
 *   { headersSent, writeHead(status, headers), write(chunk), end(chunk?) }
 *
 * Blocks are emitted in order: one aggregated text block (when there is text),
 * then each tool_use block.
 *
 * `toolUses` entries: {id, name, input}. `usage`: {input_tokens, output_tokens}
 * is reported as given (aggregated across the internal calls), because the
 * client only needs a plausible number for its own display and budget line.
 */
export function writeAssistantStream(sink, options = {}) {
  const model = typeof options.model === "string" && options.model ? options.model : "auto";
  const texts = (Array.isArray(options.texts) ? options.texts : []).filter((text) => typeof text === "string" && text !== "");
  const text = texts.join("\n\n");
  const toolUses = Array.isArray(options.toolUses) ? options.toolUses : [];
  const blocks = [];
  if (text) blocks.push({ type: "text", text });
  for (const call of toolUses) {
    blocks.push({ type: "tool_use", id: call.id, name: call.name, input: call.input ?? {} });
  }
  // A response carrying tool_use blocks MUST stop with tool_use; without tool
  // calls the caller's upstream stop reason wins (max_tokens passes through so
  // OpenAI/Responses clients see length/incomplete instead of a fake end_turn).
  const stopReason = toolUses.length
    ? "tool_use"
    : typeof options.stopReason === "string" && options.stopReason
      ? options.stopReason
      : "end_turn";
  const usage = {
    input_tokens: Number.isFinite(options.usage?.input_tokens) ? options.usage.input_tokens : approxTokens(JSON.stringify(options.messages ?? "")),
    output_tokens: Number.isFinite(options.usage?.output_tokens) ? options.usage.output_tokens : approxTokens(text),
  };
  const messageId = options.messageId ?? `msg_fusion_${randomUUID().replace(/-/g, "").slice(0, 20)}`;

  if (options.stream !== true) {
    const message = {
      id: messageId,
      type: "message",
      role: "assistant",
      model,
      content: blocks,
      stop_reason: stopReason,
      stop_sequence: null,
      usage,
    };
    const bytes = sendJson(sink, 200, message);
    return { status: 200, events: ["aggregated_non_stream"], bytes, blocks, stopReason };
  }

  sink.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
  const events = [];
  let wireBytes = 0;
  const emit = (name, data) => {
    const payload = `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
    events.push(name);
    wireBytes += Buffer.byteLength(payload);
    sink.write(payload);
  };
  emit("message_start", {
    type: "message_start",
    message: {
      id: messageId,
      type: "message",
      role: "assistant",
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: usage.input_tokens, output_tokens: 0 },
    },
  });
  blocks.forEach((block, index) => {
    if (block.type === "text") {
      emit("content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } });
      emit("content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
    } else {
      emit("content_block_start", {
        type: "content_block_start",
        index,
        content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
      });
      emit("content_block_delta", {
        type: "content_block_delta",
        index,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
      });
    }
    emit("content_block_stop", { type: "content_block_stop", index });
  });
  emit("message_delta", {
    type: "message_delta",
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: usage.output_tokens },
  });
  emit("message_stop", { type: "message_stop" });
  sink.end();
  return { status: 200, events, bytes: wireBytes, blocks, stopReason };
}

/**
 * The incremental counterpart of writeAssistantStream: a writer the caller
 * feeds while the upstream answer is still arriving (contract §3).
 *
 *   const writer = createStreamWriter(sink, { model, stream: true });
 *   writer.begin();                      // message_start (idempotent)
 *   writer.textDelta("先");              // opens the text block, then deltas
 *   writer.textDelta("读文件");
 *   writer.endTextSegment();             // content_block_stop; next delta opens a new block
 *   writer.addToolUse({ id, name, input });   // buffered, emitted by finish()
 *   writer.finish({ usage, messageId, stopReason });
 *
 * Event names, field shapes and ordering are the ones writeAssistantStream
 * emits — message_start, then each block's content_block_start /
 * content_block_delta / content_block_stop (text blocks in arrival order, then
 * the buffered tool_use blocks), then message_delta and message_stop. The
 * frames are produced by this function, NOT by wrapping writeAssistantStream:
 * that function stays byte-for-byte unchanged (gateway-client-dialect.test.mjs
 * pins its sequence and delta text), so the two implementations have to be
 * kept in step by review, and the writer's tests pin the same shapes.
 *
 * `stream !== true` writes no SSE at all: begin/textDelta/addToolUse only
 * buffer, and finish() emits the same aggregated JSON body as
 * writeAssistantStream's non-stream branch.
 *
 * Two things cannot be known before finish(): the upstream message id and the
 * final usage. message_start is written when begin() (or the first textDelta)
 * runs, so it carries a generated `msg_fusion_*` id and input_tokens 0 unless
 * begin({ messageId, usage }) supplied them; finish()'s values then land in
 * message_delta / the aggregated JSON. begin() therefore takes an optional
 * seed for callers that DO know them up front.
 *
 * `streamed` reports whether a text delta has already reached the sink: once
 * it is true the caller must not fall back to a buffered write, because the
 * client already holds part of the answer.
 */
export function createStreamWriter(sink, { model, stream = true, messages } = {}) {
  const modelId = typeof model === "string" && model ? model : "auto";
  const streaming = stream === true;
  const events = [];
  let wireBytes = 0;
  let headWritten = false;
  let begun = false;
  let ended = false;
  let streamedFlag = false;
  let nextIndex = 0;
  let openSegment = null;
  const segments = [];
  const toolUses = [];

  const writeHead = () => {
    if (headWritten) return;
    headWritten = true;
    if (sink.headersSent) return;
    sink.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
  };

  const emit = (name, data) => {
    const payload = `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
    events.push(name);
    wireBytes += Buffer.byteLength(payload);
    sink.write(payload);
  };

  function begin(seed = {}) {
    if (begun || ended) return;
    begun = true;
    if (!streaming) return;
    writeHead();
    emit("message_start", {
      type: "message_start",
      message: {
        id: seed.messageId ?? `msg_fusion_${randomUUID().replace(/-/g, "").slice(0, 20)}`,
        type: "message",
        role: "assistant",
        model: modelId,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: Number.isFinite(seed.usage?.input_tokens) ? seed.usage.input_tokens : 0, output_tokens: 0 },
      },
    });
  }

  function closeSegment() {
    if (!openSegment) return;
    const segment = openSegment;
    openSegment = null;
    segments.push(segment);
    if (streaming) emit("content_block_stop", { type: "content_block_stop", index: segment.index });
  }

  function textDelta(text) {
    if (ended || typeof text !== "string" || text === "") return;
    if (!openSegment) {
      begin();
      openSegment = { index: nextIndex, text: "" };
      nextIndex += 1;
      if (streaming) {
        emit("content_block_start", { type: "content_block_start", index: openSegment.index, content_block: { type: "text", text: "" } });
      }
    }
    openSegment.text += text;
    if (!streaming) return;
    emit("content_block_delta", { type: "content_block_delta", index: openSegment.index, delta: { type: "text_delta", text } });
    streamedFlag = true;
  }

  function endTextSegment() {
    if (ended) return;
    closeSegment();
  }

  function addToolUse(call) {
    if (ended || !call || typeof call !== "object") return;
    toolUses.push({ id: call.id, name: call.name, input: call.input ?? {} });
  }

  function finish(options = {}) {
    if (ended) return { status: 200, events, bytes: wireBytes, blocks: [], stopReason: null };
    ended = true;
    closeSegment();
    const text = segments.map((segment) => segment.text).join("\n\n");
    const blocks = [];
    if (streaming) {
      for (const segment of segments) blocks.push({ type: "text", text: segment.text });
    } else if (text) {
      blocks.push({ type: "text", text });
    }
    for (const call of toolUses) blocks.push({ type: "tool_use", id: call.id, name: call.name, input: call.input ?? {} });
    // A response carrying tool_use blocks MUST stop with tool_use, whatever
    // the caller passed; without tool calls the caller's own reason wins.
    const stopReason = toolUses.length
      ? "tool_use"
      : typeof options.stopReason === "string" && options.stopReason
        ? options.stopReason
        : "end_turn";
    const usage = {
      input_tokens: Number.isFinite(options.usage?.input_tokens) ? options.usage.input_tokens : approxTokens(JSON.stringify(messages ?? "")),
      output_tokens: Number.isFinite(options.usage?.output_tokens) ? options.usage.output_tokens : approxTokens(text),
    };
    const messageId = options.messageId ?? `msg_fusion_${randomUUID().replace(/-/g, "").slice(0, 20)}`;

    if (!streaming) {
      const message = {
        id: messageId,
        type: "message",
        role: "assistant",
        model: modelId,
        content: blocks,
        stop_reason: stopReason,
        stop_sequence: null,
        usage,
      };
      const bytes = sendJson(sink, 200, message);
      return { status: 200, events: ["aggregated_non_stream"], bytes, blocks, stopReason };
    }

    // begin() may never have run (a turn that only buffered tool calls): the
    // envelope is written here, with the id and usage finish() finally knows.
    if (!begun) {
      begun = true;
      writeHead();
      emit("message_start", {
        type: "message_start",
        message: {
          id: messageId,
          type: "message",
          role: "assistant",
          model: modelId,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: usage.input_tokens, output_tokens: 0 },
        },
      });
    }
    for (const call of toolUses) {
      const index = nextIndex;
      nextIndex += 1;
      emit("content_block_start", {
        type: "content_block_start",
        index,
        content_block: { type: "tool_use", id: call.id, name: call.name, input: {} },
      });
      emit("content_block_delta", {
        type: "content_block_delta",
        index,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(call.input ?? {}) },
      });
      emit("content_block_stop", { type: "content_block_stop", index });
    }
    emit("message_delta", {
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: usage.output_tokens },
    });
    emit("message_stop", { type: "message_stop" });
    sink.end();
    return { status: 200, events, bytes: wireBytes, blocks, stopReason };
  }

  function fail(err) {
    if (ended) return { status: streaming ? 200 : 502, events, bytes: wireBytes, blocks: [], stopReason: null };
    ended = true;
    const message = String(err?.message ?? err ?? "stream failed");
    if (!streaming) {
      const bytes = sendJson(sink, 502, { type: "error", error: { type: "api_error", message } });
      if (!bytes && !sink.writableEnded) sink.end();
      return { status: 502, events: ["aggregated_non_stream_error"], bytes, blocks: [], stopReason: null };
    }
    writeHead();
    emit("error", { type: "error", error: { type: "api_error", message } });
    emit("message_stop", { type: "message_stop" });
    sink.end();
    return { status: 200, events, bytes: wireBytes, blocks: [], stopReason: null };
  }

  return {
    begin,
    textDelta,
    endTextSegment,
    addToolUse,
    finish,
    fail,
    get streamed() {
      return streamedFlag;
    },
  };
}

/** Tool_result content blocks for a matched batch of pending entries. */
export function buildToolResultBlocks(entries, resultBlocks) {
  const byId = new Map(resultBlocks.map((block) => [block.tool_use_id, block]));
  return entries.map((entry) => {
    const block = byId.get(entry.id);
    return {
      type: "tool_result",
      tool_use_id: entry.workerToolUseId ?? entry.id,
      content: block ? toolResultText(block) : "(no result content)",
      ...(block?.is_error === true ? { is_error: true } : {}),
    };
  });
}
