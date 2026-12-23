// gateway/context-budget.mjs — bounded transcript context for long Swarm runs.
//
// Pure functions only: no engine/store imports, no I/O, no third-party
// dependencies. elideOldToolResults() trims the CONTENT of old tool_result
// blocks once a transcript's serialized size crosses the high-water mark,
// stopping as soon as it falls to the low-water mark. High/low water marks give
// natural hysteresis (a transcript under the high mark is never touched, so
// prompt-cache bytes stay stable between elisions).

/** Trigger elision when the serialized transcript exceeds this size. */
export const CONTEXT_HIGH_WATER_BYTES = 256 * 1024;
/** Stop eliding once the serialized transcript is at or below this size. */
export const CONTEXT_LOW_WATER_BYTES = 128 * 1024;
/** Always protect at least this many most-recent tool_results. */
export const CONTEXT_KEEP_RECENT = 4;
/** Always protect every tool_result in the last N user messages carrying results. */
export const CONTEXT_KEEP_RECENT_MESSAGES = 2;
/** Never elide a block whose JSON-encoded content is this small or smaller. */
export const CONTEXT_MIN_ELIDE_BYTES = 1024;

/** The placeholder an elided tool_result's content becomes (stable per block). */
export function toolResultElisionPlaceholder(chars) {
  return `[网关因上下文预算省略，原 ${chars} 字符；如需请重新调用 swarm_read_state / swarm_wait]`;
}

/**
 * Elide the CONTENT of old tool_result blocks so a long task's transcript stops
 * growing without bound.
 *
 * Rules (deliberately conservative):
 *   - never drop a message, a tool_use id or a pairing: every tool_use keeps
 *     exactly one tool_result (the Anthropic contract), only `content` changes;
 *   - the input is never mutated and nothing is cloned unless it is elided:
 *     the ORIGINAL array reference is returned when nothing changed, and
 *     untouched messages keep their identity (copy-on-write), so a transcript
 *     shared with the client's parsed.messages stays byte-identical;
 *   - a tool_result is SKIPPED when `is_error === true` (gate errors, rejected
 *     submits and unknown-tool notices stay readable), when its assistant
 *     `tool_use` cannot be found (no id -> name entry; skip conservatively),
 *     when its tool name is protected (`protectedNames`, or any `swarm_*` name
 *     when `protectSwarmNames` is set — the worker/verifier side keeps its
 *     internal tool results; the coordinator side passes false so old large
 *     swarm_wait/swarm_read/swarm_read_state results can be elided and
 *     re-fetched), when it is in the recent window, or when its content is
 *     not large enough to be worth eliding (<= minElideBytes or not larger
 *     than its placeholder);
 *   - the recent window protects every tool_result in the last
 *     `keepRecentMessages` user messages that carry results (one step can
 *     return a whole batch at once) AND at least the last `keepRecent` results;
 *   - candidates are elided oldest first until the serialized size of
 *     `messages` fits `lowWaterBytes`; a block whose original content is not
 *     larger than its placeholder is skipped (eliding would grow it);
 *   - bytes on BOTH sides of the decrement are JSON-encoded
 *     (JSON.stringify(content) / JSON.stringify(placeholder)), the same unit as
 *     `total`: raw UTF-8 lengths under-count the quotes/backslash escapes JSON
 *     adds (real tool output can be ~17% under-counted), which would let the
 *     loop over-elide;
 *   - the placeholder carries ONLY the block's own original character count
 *     (a string's length; for array/other content the length of its JSON
 *     serialization), so the same block always elides to the same bytes (no
 *     step counters — a moving placeholder would defeat prompt caching).
 *
 * Returns { messages, elided, freedBytes }. `messages` is the ORIGINAL array
 * reference when nothing was elided (elided 0), otherwise a new array whose
 * untouched messages keep their identity.
 */
export function elideOldToolResults(messages, options = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const highWaterBytes = Number.isFinite(options.highWaterBytes) ? options.highWaterBytes : CONTEXT_HIGH_WATER_BYTES;
  const lowWaterBytes = Number.isFinite(options.lowWaterBytes) ? options.lowWaterBytes : CONTEXT_LOW_WATER_BYTES;
  const keepRecent = Number.isFinite(options.keepRecent) ? Math.max(0, Math.trunc(options.keepRecent)) : CONTEXT_KEEP_RECENT;
  const keepRecentMessages = Number.isFinite(options.keepRecentMessages)
    ? Math.max(0, Math.trunc(options.keepRecentMessages))
    : CONTEXT_KEEP_RECENT_MESSAGES;
  const minElideBytes = Number.isFinite(options.minElideBytes) ? options.minElideBytes : CONTEXT_MIN_ELIDE_BYTES;
  const protectedNames = Array.isArray(options.protectedNames) ? options.protectedNames : [];
  const protectSwarmNames = options.protectSwarmNames === true;
  const placeholderFor = typeof options.placeholder === "function" ? options.placeholder : toolResultElisionPlaceholder;

  let total = Buffer.byteLength(JSON.stringify(list));
  if (total <= highWaterBytes) return { messages: list, elided: 0, freedBytes: 0 };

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
  const isProtectedName = (name) =>
    typeof name === "string" && (protectedNames.includes(name) || (protectSwarmNames && name.startsWith("swarm_")));

  // Every tool_result in appearance order; the recent window is untouchable.
  const results = [];
  const userResultMessageIndexes = [];
  for (let messageIndex = 0; messageIndex < list.length; messageIndex += 1) {
    const message = list[messageIndex];
    if (!message || !Array.isArray(message.content)) continue;
    let hasResult = false;
    for (let blockIndex = 0; blockIndex < message.content.length; blockIndex += 1) {
      const block = message.content[blockIndex];
      if (!block || block.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
      results.push({ messageIndex, blockIndex, block });
      hasResult = true;
    }
    if (hasResult && message.role === "user") userResultMessageIndexes.push(messageIndex);
  }
  const protectedMessageIndexes = new Set(userResultMessageIndexes.slice(-keepRecentMessages));
  const keepFrom = Math.max(0, results.length - keepRecent);
  const out = list.slice();
  const clonedMessages = new Set();
  let elided = 0;
  let freedBytes = 0;
  for (let index = 0; index < results.length; index += 1) {
    if (total <= lowWaterBytes) break;
    if (index >= keepFrom) continue;
    const { messageIndex, blockIndex, block } = results[index];
    if (protectedMessageIndexes.has(messageIndex)) continue;
    if (block.is_error === true) continue;
    const name = names.get(block.tool_use_id);
    // No assistant tool_use carries this id: the result cannot be classified,
    // skip rather than risk losing the only evidence.
    if (name === undefined) continue;
    if (isProtectedName(name)) continue;
    // Both sides in JSON-encoded bytes, the SAME unit `total` uses (see the
    // rule list above; raw UTF-8 lengths under-count JSON's escaping).
    const serialized = JSON.stringify(block.content) ?? "";
    const contentBytes = Buffer.byteLength(serialized);
    if (contentBytes <= minElideBytes) continue;
    const originalChars = typeof block.content === "string" ? block.content.length : serialized.length;
    const placeholder = placeholderFor(originalChars);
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
