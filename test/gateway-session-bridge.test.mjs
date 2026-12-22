// gateway/session-bridge.mjs tests: attribution (which continuation belongs to
// whom), the Lead-transcript sanitizer, pending-map lifecycle (abort, timeout),
// session-key derivation and the synthesized SSE envelope.
import test from "node:test";
import assert from "node:assert/strict";

import {
  LEAD_TOOL_ID_PREFIX,
  SWARM_TOOL_ID_PREFIX,
  VERIFIER_TOOL_ID_PREFIX,
  WORKER_TOOL_ID_PREFIX,
  buildToolResultBlocks,
  composeSystem,
  createSessionBridge,
  createStreamWriter,
  deriveSessionKey,
  elideOldToolResults,
  isCancellationResult,
  isInjectedToolUseId,
  imageStubText,
  lastToolResults,
  messageText,
  sanitizeClientMessages,
  stripClientImages,
  toolResultBlocks,
  toolResultElisionPlaceholder,
  toolResultText,
  userTexts,
  writeAssistantStream,
} from "../gateway/session-bridge.mjs";

function fakeRes() {
  return {
    headersSent: false,
    written: [],
    status: null,
    headers: null,
    ended: false,
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
      this.headersSent = true;
    },
    write(chunk) {
      this.written.push(String(chunk));
      return true;
    },
    end(chunk) {
      if (chunk !== undefined) this.written.push(String(chunk));
      this.ended = true;
    },
    get body() {
      return this.written.join("");
    },
  };
}

function parseSse(text) {
  const events = [];
  let current = null;
  for (const line of text.split("\n")) {
    if (line === "") {
      if (current) events.push(current);
      current = null;
      continue;
    }
    const ev = /^event: (\S+)$/.exec(line);
    if (ev) {
      current = current ?? { event: null, data: null };
      current.event = ev[1];
      continue;
    }
    const data = /^data: (.*)$/.exec(line);
    if (data) {
      current = current ?? { event: null, data: null };
      current.data = JSON.parse(data[1]);
    }
  }
  return events;
}

// ---- message helpers ------------------------------------------------------

test("deriveSessionKey: metadata wins, otherwise stable across turn growth", () => {
  const first = { system: "sys", messages: [{ role: "user", content: "hi" }] };
  const grown = { system: "sys", messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "yo" }, { role: "user", content: "again" }] };
  assert.equal(deriveSessionKey(first), deriveSessionKey(grown));
  assert.match(deriveSessionKey(first), /^conv:[0-9a-f]{20}$/);
  assert.equal(deriveSessionKey({ ...first, metadata: { session_id: "abc" } }), "meta:abc");
  assert.notEqual(deriveSessionKey({ system: "sys", messages: [{ role: "user", content: "different" }] }), deriveSessionKey(first));
});

test("deriveSessionKey: textless first user folds block structure; text-bearing digest is unchanged", () => {
  const image = (data) => ({ type: "image", source: { type: "base64", media_type: "image/png", data } });
  const emptyText = { system: "sys", messages: [{ role: "user", content: "" }] };
  const emptyBlocks = { system: "sys", messages: [{ role: "user", content: [] }] };
  const oneImage = { system: "sys", messages: [{ role: "user", content: [image("AAA=")] }] };
  const longerImage = { system: "sys", messages: [{ role: "user", content: [image("AAAAAAA=")] }] };
  const keys = [emptyText, emptyBlocks, oneImage, longerImage].map((parsed) => deriveSessionKey(parsed));
  for (const key of keys) assert.match(key, /^conv:[0-9a-f]{20}$/);
  assert.equal(new Set(keys).size, 4, "empty text, empty blocks and different image payload lengths all diverge");
  // Same block structure/length is stable across different payload bytes (structure hash, not full payload).
  assert.equal(deriveSessionKey(oneImage), deriveSessionKey({ system: "sys", messages: [{ role: "user", content: [image("BBB=")] }] }));
  // Text-bearing first user keeps the exact legacy seed (system + "\n" + text), string or block form.
  const legacy = "conv:b0b4166a4e63e5971153";
  assert.equal(deriveSessionKey({ system: "sys", messages: [{ role: "user", content: "hi" }] }), legacy);
  assert.equal(deriveSessionKey({ system: "sys", messages: [{ role: "user", content: [{ type: "text", text: "hi" }, image("AAA=")] }] }), legacy);
});

test("sanitizeClientMessages drops worker-injected blocks and keeps the Lead's own", () => {
  const messages = [
    { role: "user", content: [{ type: "text", text: "问题" }] },
    { role: "assistant", content: [{ type: "text", text: "worker 说的话" }, { type: "tool_use", id: `${WORKER_TOOL_ID_PREFIX}abc`, name: "Read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: `${WORKER_TOOL_ID_PREFIX}abc`, content: "文件内容" }] },
    { role: "assistant", content: [{ type: "text", text: "lead 说的话" }, { type: "tool_use", id: "toolu_lead_1", name: "Grep", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_lead_1", content: "grep 结果" }, { type: "text", text: "补充" }] },
  ];
  const clean = sanitizeClientMessages(messages);
  assert.equal(clean.length, 3);
  assert.equal(messageText(clean[0]), "问题");
  assert.equal(clean[1].content[1].id, "toolu_lead_1");
  assert.equal(clean[2].content.length, 2);
  // A user message with only injected results disappears entirely.
  assert.deepEqual(sanitizeClientMessages([messages[2]]), []);
});

test("sanitizeClientMessages: copy-on-write reuses references when clean and copies only filtered paths", () => {
  const text = { type: "text", text: "hi" };
  const leadToolUse = { type: "tool_use", id: "toolu_lead_1", name: "Read", input: {} };
  const leadResult = { type: "tool_result", tool_use_id: "toolu_lead_1", content: "ok" };
  const clean = [
    { role: "user", content: [text] },
    { role: "assistant", content: [leadToolUse] },
    { role: "user", content: [leadResult, { type: "text", text: "继续" }] },
  ];
  const same = sanitizeClientMessages(clean);
  assert.equal(same, clean, "no stripping: the outer array itself is reused");
  assert.equal(same[0], clean[0]);
  assert.equal(same[1], clean[1]);
  assert.equal(same[2], clean[2]);
  assert.equal(same[0].content, clean[0].content);
  assert.equal(same[0].content[0], text, "blocks keep their reference too");
  assert.equal(same[2].content[0], leadResult);

  const injectedUse = { type: "tool_use", id: `${WORKER_TOOL_ID_PREFIX}w1`, name: "Read", input: {} };
  const injectedResult = { type: "tool_result", tool_use_id: `${WORKER_TOOL_ID_PREFIX}w1`, content: "worker out" };
  const survivor = { type: "tool_result", tool_use_id: "toolu_lead_2", content: "lead out" };
  const dirty = [
    { role: "user", content: [text] },
    { role: "assistant", content: [injectedUse] },
    { role: "user", content: [injectedResult, survivor, { type: "text", text: "保留" }] },
  ];
  const filtered = sanitizeClientMessages(dirty);
  assert.notEqual(filtered, dirty, "filtering allocates a new outer array");
  assert.equal(filtered.length, 2);
  assert.equal(filtered[0], dirty[0], "untouched messages keep their reference");
  assert.equal(filtered[1].role, "user");
  assert.notEqual(filtered[1], dirty[2], "the filtered user message is rebuilt");
  assert.notEqual(filtered[1].content, dirty[2].content, "the filtered content array is rebuilt");
  assert.equal(filtered[1].content.length, 2);
  assert.equal(filtered[1].content[0], survivor, "surviving blocks are shared, not cloned");
  assert.equal(filtered[1].content[1].type, "text");
  assert.equal(dirty[2].content.length, 3, "the input message is never mutated");
});

// ---- vision passthrough (strip helper) -------------------------------------

const IMAGE = (data) => ({ type: "image", source: { type: "base64", media_type: "image/png", data } });

test("sanitizeClientMessages leaves image blocks untouched (default behavior unchanged)", () => {
  const image = IMAGE("AAA=");
  const clean = sanitizeClientMessages([{ role: "user", content: [{ type: "text", text: "看图" }, image] }]);
  assert.equal(clean.length, 1);
  assert.deepEqual(clean[0].content[1], image, "the image rides the Lead path verbatim");
});

test("stripClientImages: takes a user message's own images, leaves a stub, returns the blocks verbatim", () => {
  const a = IMAGE("AAA=");
  const b = IMAGE("BBB=");
  const messages = [
    { role: "user", content: [{ type: "text", text: "这两张图" }, a, { type: "text", text: "有什么区别？" }] },
    { role: "user", content: [b] },
    { role: "user", content: [{ type: "text", text: "没有图" }] },
    { role: "user", content: "纯字符串" },
  ];
  const { messages: stripped, images } = stripClientImages(messages);
  assert.deepEqual(images, [a, b], "stripped blocks in transcript order, source payload unchanged");
  assert.notEqual(images[0], a, "returned blocks are copies, not the client's objects");
  // First message: one stub replaces both positions — it sits where the FIRST image was.
  assert.deepEqual(
    stripped[0].content.map((block) => block.type),
    ["text", "text", "text"],
  );
  assert.equal(stripped[0].content[0].text, "这两张图");
  assert.equal(stripped[0].content[1].text, imageStubText(1));
  assert.equal(stripped[0].content[2].text, "有什么区别？", "text after the picture keeps its order");
  // A message that held only images is left with the stub alone.
  assert.equal(stripped[1].content.length, 1);
  assert.equal(stripped[1].content[0].type, "text");
  // Untouched messages are the same objects; the input list is not mutated.
  assert.equal(stripped[2], messages[2]);
  assert.equal(stripped[3], messages[3]);
  assert.equal(messages[0].content.length, 3);
});

test("stripClientImages: several images in one message count once in the stub", () => {
  const { messages: stripped, images } = stripClientImages([{ role: "user", content: [IMAGE("A="), IMAGE("B="), IMAGE("C=")] }]);
  assert.equal(images.length, 3);
  assert.equal(stripped[0].content.length, 1);
  assert.equal(stripped[0].content[0].text, imageStubText(3));
  assert.match(imageStubText(3), /^\[图片提示\] 用户本轮附了 3 张图片/);
});

test("stripClientImages: images inside tool_result blocks and assistant messages pass through untouched", () => {
  const nested = IMAGE("nested=");
  const assistantImage = IMAGE("assistant=");
  const messages = [
    { role: "assistant", content: [{ type: "text", text: "ok" }, assistantImage] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_lead_1", content: [{ type: "image", source: nested.source }] }] },
  ];
  const { messages: stripped, images } = stripClientImages(messages);
  assert.deepEqual(images, [], "nothing is forwarded");
  assert.equal(stripped[0], messages[0], "assistant message untouched");
  assert.equal(stripped[1], messages[1], "the tool_result observation stays whole for the Lead");
});

test("stripClientImages: a URL-source image is forwarded unchanged and leaves the stub", () => {
  const image = { type: "image", source: { type: "url", url: "https://example.com/cat.png" } };
  const { messages: stripped, images } = stripClientImages([{ role: "user", content: [{ type: "text", text: "看这张" }, image] }]);
  assert.deepEqual(images, [image], "the URL source rides to the Worker as is");
  assert.deepEqual(images[0].source, { type: "url", url: "https://example.com/cat.png" });
  assert.deepEqual(stripped[0].content, [
    { type: "text", text: "看这张" },
    { type: "text", text: imageStubText(1) },
  ]);
});

test("stripClientImages: no images or non-array input returns the list itself", () => {
  const list = [{ role: "user", content: [{ type: "text", text: "hi" }] }];
  const result = stripClientImages(list);
  assert.equal(result.messages, list, "no copy when nothing is stripped");
  assert.deepEqual(result.images, []);
  // A non-array is read as an empty transcript, like sanitizeClientMessages.
  assert.deepEqual(stripClientImages("nope"), { messages: [], images: [] });
});

test("toolResultBlocks/lastToolResults/userTexts read the anthropic shapes", () => {
  const messages = [
    { role: "user", content: [{ type: "text", text: "第一条" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "结果" }] }] },
  ];
  const results = lastToolResults(messages);
  assert.equal(results.length, 1);
  assert.equal(toolResultText(results[0]), "结果");
  assert.deepEqual(toolResultBlocks({ role: "user", content: "plain" }), []);
  assert.deepEqual(userTexts(messages), ["第一条"]);
  // A trailing text-only user turn is a new instruction, not a continuation.
  const trailing = [...messages, { role: "user", content: [{ type: "text", text: "第二条" }] }];
  assert.deepEqual(lastToolResults(trailing), []);
  assert.deepEqual(userTexts(trailing), ["第一条", "第二条"]);
});

test("composeSystem keeps both the role prompt and the client system", () => {
  assert.equal(composeSystem("role", ""), "role");
  assert.equal(composeSystem("", "client"), "client");
  assert.match(composeSystem("role", [{ type: "text", text: "client" }]), /^role\n\n---\n\nclient$/);
});

test("isCancellationResult recognises a user Stop result and ignores plain failures", () => {
  assert.equal(isCancellationResult({ type: "tool_result", is_error: true, content: "Interrupted by user" }), true);
  assert.equal(isCancellationResult({ type: "tool_result", is_error: true, content: "The user doesn't want to proceed with this tool use." }), true);
  assert.equal(isCancellationResult({ type: "tool_result", is_error: true, content: "用户拒绝了这个工具调用" }), true);
  assert.equal(isCancellationResult({ type: "tool_result", is_error: true, content: "ENOENT: no such file" }), false);
  assert.equal(isCancellationResult({ type: "tool_result", content: "Interrupted by user" }), false, "requires is_error");
  assert.equal(isCancellationResult({ type: "text", text: "Interrupted by user" }), false);
});

test("isCancellationResult: anchored short Stop notices only; mentions in tool output do not cancel", () => {
  const errorResult = (content) => ({ type: "tool_result", is_error: true, content });
  // Real client Stop notices (including the longer Claude Code rejection text) keep cancelling.
  for (const content of [
    "Interrupted by user",
    "Request interrupted by user",
    "Request interrupted by user for tool use",
    "The user doesn't want to proceed with this tool use.",
    "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.",
    "用户拒绝了这个工具调用",
    "操作已取消",
    "已按用户中止",
    "已被中断",
  ]) {
    assert.equal(isCancellationResult(errorResult(content)), true, content);
  }
  assert.equal(isCancellationResult(errorResult([{ type: "text", text: "操作已取消" }])), true, "content blocks flatten the same way");
  // Ordinary tool/test output that merely mentions abort/cancel is a normal observation.
  for (const content of [
    "expected abort() to be called",
    "操作已取消的次数应为 0",
    "AssertionError: cancel was not called\n  at test.mjs:10:3",
    "1) it aborts on timeout\n2) it cancels the pending request\n3) stopped by user input validation",
    "ENOENT: no such file or directory",
    "abort",
    `log line: abort() called\n${"x".repeat(600)}\n操作已取消`,
  ]) {
    assert.equal(isCancellationResult(errorResult(content)), false, JSON.stringify(content));
  }
});

// ---- pending map ----------------------------------------------------------

test("classify: new turn, worker continuation, lead continuation, waiting, unknown", () => {
  const bridge = createSessionBridge({ timeoutMs: 0 });
  assert.deepEqual(bridge.classify({ sessionKey: "s", toolResultIds: [] }), { kind: "new-turn" });

  const worker = bridge.register({ owner: "worker", sessionKey: "s", name: "Read", workerToolUseId: "upstream-1" });
  const lead = bridge.register({ owner: "lead", sessionKey: "s", name: "Grep" });
  assert.equal(bridge.classify({ sessionKey: "s", toolResultIds: [worker.id] }).kind, "worker");
  assert.equal(bridge.classify({ sessionKey: "s", toolResultIds: [lead.id] }).kind, "lead");
  assert.equal(bridge.classify({ sessionKey: "s", toolResultIds: ["toolu_unknown"] }).kind, "unknown");

  const worker2 = bridge.register({ owner: "worker", sessionKey: "s", name: "Glob" });
  const partial = bridge.classify({ sessionKey: "s", toolResultIds: [worker.id] });
  assert.equal(partial.kind, "waiting");
  assert.deepEqual(partial.missing, [worker2.id]);

  const taken = bridge.take([worker.id, lead.id, worker2.id]);
  assert.equal(taken.length, 3);
  assert.equal(bridge.stats().total, 0);
  assert.equal(bridge.classify({ sessionKey: "s", toolResultIds: [worker.id] }).kind, "unknown");
});

test("register rejects duplicate ids and take maps to the upstream worker id", () => {
  const bridge = createSessionBridge({ timeoutMs: 0 });
  const entry = bridge.register({ id: "fixed-id", owner: "worker", sessionKey: "s", name: "Read", workerToolUseId: "toolu_up_9" });
  assert.throws(() => bridge.register({ id: "fixed-id", owner: "worker", sessionKey: "s" }), /duplicate/);
  const blocks = buildToolResultBlocks([entry], [
    { type: "tool_result", tool_use_id: "fixed-id", content: "hello" },
  ]);
  assert.deepEqual(blocks, [{ type: "tool_result", tool_use_id: "toolu_up_9", content: "hello" }]);
});

test("abortSession clears the session's pending entries and reports them once", () => {
  const abandoned = [];
  const bridge = createSessionBridge({ timeoutMs: 0, onAbandon: (info) => abandoned.push(info) });
  bridge.register({ owner: "worker", sessionKey: "s", name: "Read" });
  bridge.register({ owner: "lead", sessionKey: "s", name: "Grep" });
  bridge.register({ owner: "worker", sessionKey: "other", name: "Read" });
  const dropped = bridge.abortSession("s", "client_aborted");
  assert.equal(dropped.length, 2);
  assert.equal(abandoned.length, 1);
  assert.equal(abandoned[0].reason, "client_aborted");
  assert.equal(bridge.stats().total, 1);
  assert.equal(bridge.forSession("other").length, 1);
});

test("pending timeout abandons the entry and fires onAbandon", async () => {
  const abandoned = [];
  const bridge = createSessionBridge({ timeoutMs: 25, onAbandon: (info) => abandoned.push(info) });
  const entry = bridge.register({ owner: "worker", sessionKey: "s", name: "Read" });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(bridge.has(entry.id), false);
  assert.equal(abandoned.length, 1);
  assert.equal(abandoned[0].reason, "pending_timeout");
});

// ---- response writer ------------------------------------------------------

test("writeAssistantStream: text + tool_use blocks, stop_reason tool_use", () => {
  const res = fakeRes();
  const out = writeAssistantStream(res, {
    model: "auto",
    stream: true,
    texts: ["先读文件"],
    toolUses: [{ id: "toolu_fusionw_1", name: "Read", input: { path: "a.mjs" } }],
    usage: { input_tokens: 12, output_tokens: 7 },
  });
  assert.equal(out.stopReason, "tool_use");
  assert.equal(res.status, 200);
  assert.match(res.headers["content-type"], /text\/event-stream/);
  const events = parseSse(res.body);
  assert.deepEqual(
    events.map((event) => event.event),
    ["message_start", "content_block_start", "content_block_delta", "content_block_stop", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"],
  );
  const start = events.find((event) => event.event === "message_start");
  assert.equal(start.data.message.model, "auto");
  assert.equal(start.data.message.usage.input_tokens, 12);
  const toolStart = events[4].data.content_block;
  assert.deepEqual({ id: toolStart.id, name: toolStart.name, type: toolStart.type }, { id: "toolu_fusionw_1", name: "Read", type: "tool_use" });
  assert.deepEqual(JSON.parse(events[5].data.delta.partial_json), { path: "a.mjs" });
  assert.equal(events[7].data.delta.stop_reason, "tool_use");
  assert.equal(events[7].data.usage.output_tokens, 7);
});

test("writeAssistantStream: non-stream request aggregates into one message", () => {
  const res = fakeRes();
  const out = writeAssistantStream(res, { model: "auto", stream: false, texts: ["答案"], toolUses: [] });
  assert.equal(out.stopReason, "end_turn");
  const body = JSON.parse(res.body);
  assert.equal(body.type, "message");
  assert.deepEqual(body.content, [{ type: "text", text: "答案" }]);
  assert.equal(body.stop_reason, "end_turn");
});

// ---- incremental writer (createStreamWriter, contract §3) ------------------

test("createStreamWriter: the event sequence matches writeAssistantStream exactly", () => {
  const res = fakeRes();
  const writer = createStreamWriter(res, { model: "auto", stream: true });
  assert.equal(writer.streamed, false, "nothing has been written before the first delta");
  writer.begin();
  writer.textDelta("先读文件");
  writer.addToolUse({ id: "toolu_fusionw_1", name: "Read", input: { path: "a.mjs" } });
  const out = writer.finish({ usage: { input_tokens: 12, output_tokens: 7 } });

  assert.equal(writer.streamed, true);
  assert.equal(out.stopReason, "tool_use");
  assert.equal(res.status, 200);
  assert.match(res.headers["content-type"], /text\/event-stream/);
  assert.equal(res.ended, true);
  const events = parseSse(res.body);
  assert.deepEqual(
    events.map((event) => event.event),
    ["message_start", "content_block_start", "content_block_delta", "content_block_stop", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"],
    "the same nine frames writeAssistantStream emits for text + tool_use",
  );
  assert.equal(events[0].data.message.model, "auto");
  assert.equal(events[0].data.message.role, "assistant");
  assert.deepEqual(events[0].data.message.content, []);
  assert.equal(events[1].data.content_block.type, "text");
  assert.equal(events[2].data.delta.type, "text_delta");
  assert.equal(events[2].data.delta.text, "先读文件");
  const toolStart = events[4].data.content_block;
  assert.deepEqual({ id: toolStart.id, name: toolStart.name, type: toolStart.type }, { id: "toolu_fusionw_1", name: "Read", type: "tool_use" });
  assert.deepEqual(JSON.parse(events[5].data.delta.partial_json), { path: "a.mjs" });
  assert.equal(events[7].data.delta.stop_reason, "tool_use");
  assert.equal(events[7].data.usage.output_tokens, 7);
});

test("createStreamWriter: one text_delta frame per delta, in order, inside one block", () => {
  const res = fakeRes();
  const writer = createStreamWriter(res, { model: "auto", stream: true });
  writer.begin();
  writer.textDelta("先");
  writer.textDelta("读");
  writer.textDelta("文件");
  writer.finish({ usage: { input_tokens: 1, output_tokens: 2 } });
  const events = parseSse(res.body);
  assert.deepEqual(
    events.map((event) => event.event),
    ["message_start", "content_block_start", "content_block_delta", "content_block_delta", "content_block_delta", "content_block_stop", "message_delta", "message_stop"],
  );
  assert.deepEqual(
    events.filter((event) => event.event === "content_block_delta").map((event) => [event.data.index, event.data.delta.text]),
    [
      [0, "先"],
      [0, "读"],
      [0, "文件"],
    ],
    "every delta is forwarded once, in order, on the same index",
  );
});

test("createStreamWriter: endTextSegment closes the block and the next delta opens a new one", () => {
  const res = fakeRes();
  const writer = createStreamWriter(res, { model: "auto", stream: true });
  writer.begin();
  writer.textDelta("第一段");
  writer.endTextSegment();
  writer.endTextSegment(); // no open block: a no-op
  writer.textDelta("第二段");
  const out = writer.finish({ stopReason: "end_turn" });
  const events = parseSse(res.body);
  assert.deepEqual(
    events.map((event) => event.event),
    ["message_start", "content_block_start", "content_block_delta", "content_block_stop", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"],
  );
  assert.deepEqual(
    events.filter((event) => event.event === "content_block_start").map((event) => event.data.index),
    [0, 1],
  );
  assert.equal(out.stopReason, "end_turn", "the caller's stop reason is used when there is no tool call");
  assert.deepEqual(out.blocks, [
    { type: "text", text: "第一段" },
    { type: "text", text: "第二段" },
  ]);
});

test("createStreamWriter: a tool call with no text still emits message_start first", () => {
  const res = fakeRes();
  const writer = createStreamWriter(res, { model: "auto", stream: true });
  writer.addToolUse({ id: "toolu_1", name: "Read", input: {} });
  assert.equal(writer.streamed, false, "buffered tool calls never count as streamed text");
  const out = writer.finish({ usage: { input_tokens: 3, output_tokens: 4 }, messageId: "msg_fixed" });
  const events = parseSse(res.body);
  assert.deepEqual(
    events.map((event) => event.event),
    ["message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"],
  );
  assert.equal(events[0].data.message.id, "msg_fixed", "finish()'s messageId reaches message_start when begin() never ran");
  assert.equal(events[0].data.message.usage.input_tokens, 3);
  assert.equal(out.stopReason, "tool_use", "tool calls force stop_reason tool_use");
});

test("createStreamWriter: begin() is idempotent and finish() is terminal", () => {
  const res = fakeRes();
  const writer = createStreamWriter(res, { model: "auto", stream: true });
  writer.begin();
  writer.begin();
  writer.textDelta("x");
  writer.textDelta(""); // empty deltas are not frames
  writer.finish({});
  const before = res.written.length;
  writer.textDelta("late");
  writer.finish({});
  writer.fail(new Error("late"));
  assert.equal(res.written.length, before, "nothing is written after finish()");
});

test("createStreamWriter: non-stream writes no SSE and finish() sends the aggregated JSON", () => {
  const res = fakeRes();
  const writer = createStreamWriter(res, { model: "auto", stream: false });
  writer.begin();
  writer.textDelta("答案");
  writer.endTextSegment();
  writer.textDelta("补充");
  writer.addToolUse({ id: "toolu_1", name: "Read", input: { path: "a" } });
  assert.equal(res.written.length, 0, "no frame is written before finish()");
  const out = writer.finish({ usage: { input_tokens: 5, output_tokens: 6 }, messageId: "msg_json" });
  assert.equal(writer.streamed, false, "nothing was streamed, so a buffered fallback is still possible");
  assert.equal(out.stopReason, "tool_use");
  assert.equal(res.status, 200);
  assert.match(res.headers["content-type"], /application\/json/);
  assert.equal(res.body.includes("event:"), false, "a non-stream turn never emits SSE");
  const body = JSON.parse(res.body);
  assert.equal(body.id, "msg_json");
  assert.equal(body.type, "message");
  assert.equal(body.role, "assistant");
  assert.equal(body.model, "auto");
  assert.deepEqual(body.content, [
    { type: "text", text: "答案\n\n补充" },
    { type: "tool_use", id: "toolu_1", name: "Read", input: { path: "a" } },
  ]);
  assert.deepEqual(body.usage, { input_tokens: 5, output_tokens: 6 });
  assert.equal(body.stop_reason, "tool_use");
  assert.equal(body.stop_sequence, null);
});

test("createStreamWriter: fail() emits event: error then message_stop and ends the sink", () => {
  const res = fakeRes();
  const writer = createStreamWriter(res, { model: "auto", stream: true });
  writer.begin();
  writer.textDelta("半句");
  writer.fail(new Error("上游流中断"));
  const events = parseSse(res.body);
  assert.deepEqual(
    events.map((event) => event.event),
    ["message_start", "content_block_start", "content_block_delta", "error", "message_stop"],
    "the open text block is left as is; the error frame closes the turn",
  );
  assert.equal(events[3].data.type, "error");
  assert.equal(events[3].data.error.message, "上游流中断");
  assert.equal(res.ended, true);
});

test("createStreamWriter: a non-stream fail() answers with an error JSON body", () => {
  const res = fakeRes();
  const writer = createStreamWriter(res, { model: "auto", stream: false });
  writer.begin();
  writer.fail(new Error("boom"));
  assert.equal(res.status, 502);
  const body = JSON.parse(res.body);
  assert.equal(body.type, "error");
  assert.equal(body.error.message, "boom");
  assert.equal(res.ended, true);
});

// ---- lead context aging (elideOldToolResults, 2026-11-26) -------------------

/**
 * A transcript of `count` assistant(tool_use Read) + user(tool_result) pairs.
 * Each result's content is ~2 KB of ASCII so the byte accounting is exact.
 */
function agedTranscript(count, { name = () => "Read", isError = () => false } = {}) {
  const messages = [];
  for (let index = 0; index < count; index += 1) {
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: `toolu_age_${index}`, name: name(index), input: { index } }] });
    messages.push({
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: `toolu_age_${index}`,
          content: `result ${index}: ${"x".repeat(2000)}`,
          ...(isError(index) ? { is_error: true } : {}),
        },
      ],
    });
  }
  return messages;
}

test("elideOldToolResults: under budget returns the same array reference; the input is untouched", () => {
  const messages = agedTranscript(3);
  const before = JSON.stringify(messages);
  const result = elideOldToolResults(messages, { budgetBytes: 10_000_000 });
  assert.equal(result.messages, messages, "under budget the original array comes back by reference");
  assert.equal(result.elided, 0);
  assert.equal(result.freedBytes, 0);
  assert.equal(JSON.stringify(messages), before);

  // No usable budget behaves like the disabled switch, never like zero.
  const noBudget = elideOldToolResults(messages, {});
  assert.equal(noBudget.messages, messages);
  assert.equal(noBudget.elided, 0);
});

test("elideOldToolResults: oldest first until under budget; the newest keepRecent results never change", () => {
  const messages = agedTranscript(20);
  const originalBytes = Buffer.byteLength(JSON.stringify(messages));
  const budgetBytes = originalBytes - 5_000; // a few 2 KB blocks must go
  const result = elideOldToolResults(messages, { budgetBytes, keepRecent: 12 });
  assert.ok(result.elided >= 1);
  // 20 results - 12 recent = the 8 oldest are the only eligible ones.
  assert.ok(result.elided <= 8, `never outside the eligible window (elided ${result.elided})`);
  const originalBlocks = messages.filter((message) => message.role === "user").map((message) => message.content[0]);
  const elidedBlocks = result.messages.filter((message) => message.role === "user").map((message) => message.content[0]);
  for (let index = 0; index < result.elided; index += 1) {
    assert.equal(elidedBlocks[index].content, toolResultElisionPlaceholder(originalBlocks[index].content.length));
  }
  for (let index = result.elided; index < 8; index += 1) {
    assert.match(elidedBlocks[index].content, /^result /, "candidates beyond the budget stay verbatim");
  }
  for (let index = 8; index < 20; index += 1) {
    assert.match(elidedBlocks[index].content, /^result /, "the newest 12 results are untouchable");
  }
  assert.equal(result.freedBytes > 0, true);
  assert.ok(Buffer.byteLength(JSON.stringify(result.messages)) <= budgetBytes, "the elided copy fits the budget");
  assert.equal(Buffer.byteLength(JSON.stringify(messages)), originalBytes, "the input transcript was not modified");
});

test("elideOldToolResults: fusion_*, protectedNames and is_error results are never elided", () => {
  const messages = agedTranscript(20, {
    name: (index) => (index === 0 ? "fusion_delegate" : index === 1 ? "Bash" : index === 3 ? "fusion_custom_tool" : "Read"),
    isError: (index) => index === 2,
  });
  // Budget 0 forces every eligible candidate; only protection can keep a block.
  const result = elideOldToolResults(messages, { budgetBytes: 0, keepRecent: 12, protectedNames: ["Bash"] });
  const blocks = result.messages.filter((message) => message.role === "user").map((message) => message.content[0]);
  // Eligible window = indices 0..7. 0 (fusion_ prefix), 1 (protectedNames),
  // 2 (is_error) and 3 (fusion_ prefix) must survive; 4..7 are elided.
  for (const index of [0, 1, 2, 3]) assert.match(blocks[index].content, /^result /, `index ${index} is protected`);
  for (const index of [4, 5, 6, 7]) assert.match(blocks[index].content, /^\[已省略的历史工具输出：/);
  for (let index = 8; index < 20; index += 1) assert.match(blocks[index].content, /^result /);
  assert.equal(result.elided, 4);
});

test("elideOldToolResults: string and blocks content both elide; images are replaced whole", () => {
  const longText = `text: ${"y".repeat(1000)}`;
  const blockContent = [
    { type: "text", text: longText, cache_control: { type: "ephemeral" } },
    { type: "text", text: "second part" },
  ];
  const imageContent = [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }];
  const messages = [
    { role: "assistant", content: [{ type: "tool_use", id: "toolu_s", name: "Read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_s", content: longText }] },
    { role: "assistant", content: [{ type: "tool_use", id: "toolu_b", name: "Read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_b", content: blockContent, cache_control: { type: "ephemeral" } }] },
    { role: "assistant", content: [{ type: "tool_use", id: "toolu_i", name: "Read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_i", content: imageContent }] },
  ];
  const result = elideOldToolResults(messages, { budgetBytes: 0, keepRecent: 0 });
  assert.equal(result.elided, 3);
  const [stringBlock, blocksBlock, imageBlock] = result.messages
    .filter((message) => message.role === "user")
    .map((message) => message.content[0]);
  assert.equal(stringBlock.content, toolResultElisionPlaceholder(longText.length));
  assert.equal(blocksBlock.content, toolResultElisionPlaceholder(JSON.stringify(blockContent).length));
  assert.equal(imageBlock.content, toolResultElisionPlaceholder(JSON.stringify(imageContent).length));
  // Every other block field survives (cache_control included); only content changed.
  assert.deepEqual(blocksBlock.cache_control, { type: "ephemeral" });
  assert.equal(typeof blocksBlock.content, "string");
});

test("elideOldToolResults: content not larger than its placeholder is skipped (eliding would grow it)", () => {
  const messages = [
    { role: "assistant", content: [{ type: "tool_use", id: "toolu_tiny", name: "Read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_tiny", content: "ok" }] },
  ];
  const result = elideOldToolResults(messages, { budgetBytes: 0, keepRecent: 0 });
  assert.equal(result.elided, 0);
  assert.equal(result.messages, messages);
  assert.equal(messages[1].content[0].content, "ok");
});

test("elideOldToolResults: a result with no assistant tool_use name is skipped conservatively", () => {
  const messages = agedTranscript(20);
  // Break the id -> name mapping for the oldest result only (a sanitized or
  // truncated transcript can lose the assistant block that carried the name).
  messages[0].content[0].id = "toolu_renamed_away";
  const result = elideOldToolResults(messages, { budgetBytes: 0, keepRecent: 12 });
  const blocks = result.messages.filter((message) => message.role === "user").map((message) => message.content[0]);
  assert.match(blocks[0].content, /^result 0:/, "an unclassifiable result is never elided");
  for (let index = 1; index < 8; index += 1) {
    assert.match(blocks[index].content, /^\[已省略的历史工具输出：/, `index ${index} is classifiable and elided`);
  }
  assert.equal(result.elided, 7);
});

test("elideOldToolResults: freedBytes matches the actual JSON delta even with escaped content", () => {
  // Reviewer case: raw UTF-8 lengths under-count JSON's escaping (quotes,
  // newlines, backslashes), which used to over-elide. Both sides of the
  // decrement are JSON-encoded now, so before - after == freedBytes exactly.
  const escaped = 'x"\n\\'.repeat(300);
  const messages = [];
  for (let index = 0; index < 20; index += 1) {
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: `toolu_esc_${index}`, name: "Read", input: {} }] });
    messages.push({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: `toolu_esc_${index}`, content: index < 8 ? escaped : `result ${index}` }],
    });
  }
  const before = Buffer.byteLength(JSON.stringify(messages));
  const budgetBytes = before - 100;
  const result = elideOldToolResults(messages, { budgetBytes, keepRecent: 12 });
  const after = Buffer.byteLength(JSON.stringify(result.messages));
  assert.equal(result.elided, 1, "one escaped block is enough to cover a 100-byte deficit");
  assert.equal(before - after, result.freedBytes, "the accounting is exact in JSON bytes");
  assert.ok(after <= budgetBytes);
});

test("elideOldToolResults: deterministic, non-mutating, pairing-preserving, other fields kept", () => {
  const messages = agedTranscript(20);
  messages[1].content[0].cache_control = { type: "ephemeral" };
  const snapshot = structuredClone(messages);
  const first = elideOldToolResults(messages, { budgetBytes: 20_000, keepRecent: 12 });
  const second = elideOldToolResults(messages, { budgetBytes: 20_000, keepRecent: 12 });
  assert.deepEqual(messages, snapshot, "the input is never modified");
  assert.equal(JSON.stringify(first.messages), JSON.stringify(second.messages), "same input, byte-identical output");
  assert.deepEqual(first.freedBytes, second.freedBytes);
  // Every tool_use still has exactly one tool_result carrying its id.
  const toolUseIds = first.messages.flatMap((message) =>
    Array.isArray(message.content) ? message.content.filter((block) => block.type === "tool_use").map((block) => block.id) : [],
  );
  const resultIds = first.messages.flatMap((message) =>
    Array.isArray(message.content) ? message.content.filter((block) => block.type === "tool_result").map((block) => block.tool_use_id) : [],
  );
  assert.deepEqual(resultIds, toolUseIds, "pairing order and ids are intact");
  assert.deepEqual(first.messages[1].content[0].cache_control, { type: "ephemeral" });
});

// ---- verifier/swarm owners + multi-owner classification (0.15 shared base) --

test("pending ids: lead/worker/verifier/swarm prefixes and register owner sanitizing", () => {
  const bridge = createSessionBridge({ timeoutMs: 0 });
  assert.match(bridge.nextId("lead"), /^toolu_fusionl_[0-9a-f]+$/);
  assert.match(bridge.nextId("worker"), /^toolu_fusionw_[0-9a-f]+$/);
  assert.match(bridge.nextId("verifier"), /^toolu_fusionv_[0-9a-f]+$/);
  assert.match(bridge.nextId("swarm:alpha"), /^toolu_fusions_[0-9a-f]+$/);
  assert.match(bridge.nextId("custom-owner"), /^toolu_fusions_[0-9a-f]+$/);

  const verifier = bridge.register({ owner: "verifier", sessionKey: "s", name: "Bash" });
  assert.equal(verifier.owner, "verifier");
  assert.match(verifier.id, /^toolu_fusionv_/);

  const swarm = bridge.register({ owner: "  swarm:alpha  ", sessionKey: "s", name: "Read" });
  assert.equal(swarm.owner, "swarm:alpha");
  assert.match(swarm.id, /^toolu_fusions_/);

  const lead = bridge.register({ owner: " lead ", sessionKey: "s", name: "Grep" });
  assert.equal(lead.owner, "lead");
  assert.match(lead.id, /^toolu_fusionl_/);

  // Missing or invalid owners fall back to "worker" (and its prefix).
  const missing = bridge.register({ sessionKey: "s", name: "Read" });
  assert.equal(missing.owner, "worker");
  assert.match(missing.id, /^toolu_fusionw_/);
  const invalid = bridge.register({ owner: "BAD OWNER!", sessionKey: "s", name: "Read", id: "fixed-invalid-owner" });
  assert.equal(invalid.owner, "worker");
  assert.equal(invalid.id, "fixed-invalid-owner");
  const absurd = bridge.register({ owner: "a".repeat(65), sessionKey: "s", name: "Read" });
  assert.equal(absurd.owner, "worker");

  const stats = bridge.stats();
  assert.deepEqual(stats, {
    total: 6,
    byOwner: { lead: 1, worker: 3, verifier: 1, "swarm:alpha": 1 },
    sessions: { s: 6 },
  });
  assert.deepEqual(createSessionBridge({ timeoutMs: 0 }).stats(), {
    total: 0,
    byOwner: { lead: 0, worker: 0, verifier: 0 },
    sessions: {},
  });
});

test("isInjectedToolUseId covers all four internal prefixes", () => {
  for (const prefix of [LEAD_TOOL_ID_PREFIX, WORKER_TOOL_ID_PREFIX, VERIFIER_TOOL_ID_PREFIX, SWARM_TOOL_ID_PREFIX]) {
    assert.equal(isInjectedToolUseId(`${prefix}abc123`), true, prefix);
  }
  assert.equal(isInjectedToolUseId("toolu_01native"), false);
  assert.equal(isInjectedToolUseId("toolu_fusion_abc"), false);
  assert.equal(isInjectedToolUseId(""), false);
  assert.equal(isInjectedToolUseId(null), false);
  assert.equal(isInjectedToolUseId(42), false);
});

test("sanitizeClientMessages strips verifier and swarm injected blocks too", () => {
  const messages = [
    { role: "assistant", content: [{ type: "text", text: "verifier said" }, { type: "tool_use", id: `${VERIFIER_TOOL_ID_PREFIX}abc`, name: "Bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: `${VERIFIER_TOOL_ID_PREFIX}abc`, content: "out" }] },
    { role: "assistant", content: [{ type: "tool_use", id: `${SWARM_TOOL_ID_PREFIX}d1`, name: "Read", input: {} }] },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: `${SWARM_TOOL_ID_PREFIX}d1`, content: "out" },
        { type: "text", text: "保留" },
      ],
    },
    { role: "assistant", content: [{ type: "tool_use", id: "toolu_lead_1", name: "Grep", input: {} }] },
  ];
  const clean = sanitizeClientMessages(messages);
  assert.equal(clean.length, 2);
  assert.equal(clean[0].role, "user");
  assert.deepEqual(clean[0].content, [{ type: "text", text: "保留" }]);
  assert.equal(clean[1].content[0].id, "toolu_lead_1");
  // Lead-prefixed injected blocks are internal too.
  assert.deepEqual(
    sanitizeClientMessages([{ role: "assistant", content: [{ type: "tool_use", id: `${LEAD_TOOL_ID_PREFIX}x`, name: "Read", input: {} }] }]),
    [],
  );
});

test("classify: verifier and swarm single-owner continuations", () => {
  const bridge = createSessionBridge({ timeoutMs: 0 });
  const v1 = bridge.register({ owner: "verifier", sessionKey: "s", name: "Bash" });
  const v2 = bridge.register({ owner: "verifier", sessionKey: "s", name: "Bash" });
  const partial = bridge.classify({ sessionKey: "s", toolResultIds: [v1.id] });
  assert.equal(partial.kind, "waiting");
  assert.deepEqual(partial.missing, [v2.id]);
  const both = bridge.classify({ sessionKey: "s", toolResultIds: [v1.id, v2.id] });
  assert.equal(both.kind, "verifier");
  assert.deepEqual(both.ids, [v1.id, v2.id]);
  bridge.take([v1.id, v2.id]);

  const s1 = bridge.register({ owner: "swarm:alpha", sessionKey: "s", name: "Read" });
  const single = bridge.classify({ sessionKey: "s", toolResultIds: [s1.id] });
  assert.equal(single.kind, "swarm:alpha");
  assert.deepEqual(single.entries.map((entry) => entry.id), [s1.id]);
});

test("classify: multi-owner results group by owner and wait for missing ids of matched owners", () => {
  const bridge = createSessionBridge({ timeoutMs: 0 });
  const w1 = bridge.register({ owner: "worker", sessionKey: "s", name: "Read" });
  const w2 = bridge.register({ owner: "swarm:alpha", sessionKey: "s", name: "Read" });
  const v1 = bridge.register({ owner: "verifier", sessionKey: "s", name: "Bash" });
  const other = bridge.register({ owner: "swarm:beta", sessionKey: "s", name: "Read" });
  const foreign = bridge.register({ owner: "worker", sessionKey: "other", name: "Read" });

  // Only worker + verifier results; swarm:alpha is not matched and does not block.
  const multi = bridge.classify({ sessionKey: "s", toolResultIds: [v1.id, w1.id] });
  assert.equal(multi.kind, "multi");
  assert.equal(multi.owner, "mixed");
  assert.deepEqual(multi.owners, ["verifier", "worker"]);
  assert.deepEqual(multi.ids, [v1.id, w1.id]);
  assert.deepEqual(multi.entries.map((entry) => entry.id), [v1.id, w1.id]);
  assert.deepEqual(
    multi.groups.map((group) => ({ owner: group.owner, ids: group.ids })),
    [
      { owner: "verifier", ids: [v1.id] },
      { owner: "worker", ids: [w1.id] },
    ],
  );
  assert.equal(multi.groups[0].entries[0], v1, "groups carry the pending entry records");

  // A second worker id in the same session makes a partial result wait.
  const w1b = bridge.register({ owner: "worker", sessionKey: "s", name: "Grep" });
  const partial = bridge.classify({ sessionKey: "s", toolResultIds: [v1.id, w1.id, w2.id] });
  assert.equal(partial.kind, "waiting");
  assert.deepEqual(partial.missing, [w1b.id]);
  assert.deepEqual(partial.owners, ["verifier", "worker", "swarm:alpha"]);
  assert.equal(partial.missing.includes(foreign.id), false, "foreign session entries are not expected");
  assert.equal(partial.missing.includes(other.id), false, "unmatched owners do not block");

  // Once every pending id of the matched owners is present, multi returns them in result order.
  const full = bridge.classify({ sessionKey: "s", toolResultIds: [v1.id, w1.id, w1b.id] });
  assert.equal(full.kind, "multi");
  assert.deepEqual(full.ids, [v1.id, w1.id, w1b.id]);
  const workerGroup = full.groups.find((group) => group.owner === "worker");
  assert.deepEqual(workerGroup.entries.map((entry) => entry.id), [w1.id, w1b.id]);

  const taken = bridge.take(full.ids);
  assert.equal(taken.length, 3);
  assert.equal(bridge.has(v1.id), false);
  assert.equal(bridge.has(w2.id), true);
  assert.equal(bridge.has(other.id), true);
});

test("classify: cross-session ids are unknown and never borrow another session's pending", () => {
  const bridge = createSessionBridge({ timeoutMs: 0 });
  const foreignLead = bridge.register({ owner: "lead", sessionKey: "other", name: "Read" });
  const foreignWorker = bridge.register({ owner: "worker", sessionKey: "other", name: "Grep" });

  // Cross-session ids alone: unknown (the coordinator degrades unknown to a fresh turn).
  assert.deepEqual(bridge.classify({ sessionKey: "s", toolResultIds: [foreignLead.id] }), { kind: "unknown", ids: [foreignLead.id] });
  assert.deepEqual(bridge.classify({ sessionKey: "s", toolResultIds: [foreignWorker.id] }), { kind: "unknown", ids: [foreignWorker.id] });

  // Same-session match ignores foreign ids mixed into the batch (no multi-owner leak).
  const own = bridge.register({ owner: "worker", sessionKey: "s", name: "Read" });
  const mixed = bridge.classify({ sessionKey: "s", toolResultIds: [own.id, foreignLead.id] });
  assert.equal(mixed.kind, "worker");
  assert.deepEqual(mixed.ids, [own.id]);
  assert.deepEqual(mixed.entries.map((entry) => entry.id), [own.id]);

  // The foreign session's entries remain pending and untouched.
  assert.equal(bridge.has(foreignLead.id), true);
  assert.equal(bridge.has(foreignWorker.id), true);
  assert.deepEqual(bridge.forSession("other").map((entry) => entry.id).sort(), [foreignLead.id, foreignWorker.id].sort());
});

test("classify: large pending batches compute missing via Set membership, not Array.includes", () => {
  const bridge = createSessionBridge({ timeoutMs: 0 });
  const count = 2000;
  const ids = [];
  for (let index = 0; index < count; index += 1) {
    ids.push(bridge.register({ owner: "worker", sessionKey: "s", name: "Read" }).id);
  }
  let includesCalls = 0;
  const probe = (list) => {
    const copy = list.slice();
    Object.defineProperty(copy, "includes", {
      value(...args) {
        includesCalls += 1;
        return Array.prototype.includes.apply(this, args);
      },
    });
    return copy;
  };

  const all = bridge.classify({ sessionKey: "s", toolResultIds: probe(ids) });
  assert.equal(all.kind, "worker");
  assert.equal(all.ids.length, count);
  assert.equal(all.entries.length, count);
  assert.equal(includesCalls, 0, "full-batch classification must not call Array.includes");

  const partial = bridge.classify({ sessionKey: "s", toolResultIds: probe(ids.slice(0, -1)) });
  assert.equal(partial.kind, "waiting");
  assert.deepEqual(partial.missing, [ids[ids.length - 1]]);
  assert.equal(includesCalls, 0, "waiting missing calculation must not call Array.includes either");
});

test("writeAssistantStream: upstream stopReason passes through without tool_use, tool_use still wins", () => {
  const res = fakeRes();
  const out = writeAssistantStream(res, {
    model: "auto",
    stream: false,
    texts: ["截断的答复"],
    toolUses: [],
    stopReason: "max_tokens",
  });
  assert.equal(out.stopReason, "max_tokens");
  assert.equal(JSON.parse(res.body).stop_reason, "max_tokens");

  const sse = fakeRes();
  const sseOut = writeAssistantStream(sse, {
    model: "auto",
    stream: true,
    texts: ["截断的答复"],
    toolUses: [],
    stopReason: "max_tokens",
  });
  assert.equal(sseOut.stopReason, "max_tokens");
  const delta = parseSse(sse.body).find((event) => event.event === "message_delta");
  assert.equal(delta.data.delta.stop_reason, "max_tokens");

  // A turn that forwards tool calls MUST keep stop_reason tool_use.
  const forced = writeAssistantStream(fakeRes(), {
    model: "auto",
    stream: false,
    texts: [],
    toolUses: [{ id: "toolu_1", name: "Read", input: {} }],
    stopReason: "max_tokens",
  });
  assert.equal(forced.stopReason, "tool_use");
});
