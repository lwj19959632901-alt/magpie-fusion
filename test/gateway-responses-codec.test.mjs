// Responses API codec tests: inbound normalization (instructions/input items,
// images, function calls/outputs, tools, tool_choice, params), outbound
// responses JSON/error envelopes, and the Anthropic SSE -> Responses SSE
// adapter (text, tool calls, error frames, truncation, cancel).
import test from "node:test";
import assert from "node:assert/strict";

import {
  DIALECT_RESPONSES,
  hasResponsesMarkers,
  imageBlockFromUrl,
  normalizeResponsesRequest,
  responsesErrorBody,
  responsesResponseBody,
  responsesStreamFromAnthropic,
} from "../gateway/responses-codec.mjs";

const encoder = new TextEncoder();

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function streamOf(bytes, chunkSize = 0) {
  return new ReadableStream({
    start(controller) {
      if (!chunkSize) {
        controller.enqueue(bytes);
        controller.close();
        return;
      }
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        controller.enqueue(bytes.slice(offset, offset + chunkSize));
      }
      controller.close();
    },
  });
}

function anthropicSse(frames) {
  return frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join("");
}

function parseResponsesSse(text) {
  return text
    .split("\n\n")
    .filter((frame) => frame.trim())
    .map((frame) => {
      const lines = frame.split("\n");
      const eventLine = lines.find((line) => line.startsWith("event: "));
      const dataLine = lines.find((line) => line.startsWith("data: "));
      return {
        event: eventLine ? eventLine.slice("event: ".length) : undefined,
        payload: JSON.parse(dataLine.slice("data: ".length)),
      };
    });
}

async function collectResponsesEvents(frames, { chunkSize = 0 } = {}) {
  const text = anthropicSse(frames);
  const out = await new Response(
    responsesStreamFromAnthropic(streamOf(encoder.encode(text), chunkSize)),
  ).text();
  return parseResponsesSse(out);
}

// ---- detection ----------------------------------------------------------------

test("hasResponsesMarkers recognizes Responses shapes and not Chat/Anthropic", () => {
  assert.equal(DIALECT_RESPONSES, "responses");
  for (const body of [
    { model: "auto", input: "hello" },
    { input: "hello" },
    { input: [] },
    { instructions: "be terse" },
    { max_output_tokens: 64 },
    { messages: undefined, input: [{ role: "user", content: "hi" }] },
    { input: [{ type: "message", role: "user", content: "hi" }] },
    { input: [{ type: "function_call", call_id: "c", name: "f", arguments: "{}" }] },
    { input: [{ type: "function_call_output", call_id: "c", output: "ok" }] },
    { input: [{ type: "reasoning", summary: [] }] },
    { input: [{ type: "message", role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,AA==" }] }] },
    { tools: [{ type: "function", name: "Read", parameters: { type: "object" } }] },
  ]) {
    assert.equal(hasResponsesMarkers(body), true, `expected Responses marker: ${JSON.stringify(body)}`);
  }

  for (const body of [
    { model: "auto", messages: [{ role: "user", content: "hi" }] },
    { messages: [{ role: "user", content: "plain" }], system: "s", max_tokens: 32 },
    { messages: [], tools: [{ name: "Read", input_schema: { type: "object" } }] },
    { messages: [], tools: [{ type: "function", function: { name: "Read", parameters: { type: "object" } } }] },
    { messages: [{ role: "assistant", content: [{ type: "tool_use", id: "t", name: "Read", input: {} }] }] },
    { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://x/y.png" } }] }] },
    { messages: [{ role: "user", content: [{ type: "input_text", text: "x" }] }] },
    { messages: [], max_completion_tokens: 32 },
    { messages: [], max_output_tokens: 32 },
    { messages: [], instructions: "ignored when messages is present" },
    { messages: [], input: "ignored when messages is present" },
    null,
    "string",
  ]) {
    assert.equal(hasResponsesMarkers(body), false, `should not be a Responses marker: ${JSON.stringify(body)}`);
  }
});

// ---- normalization ------------------------------------------------------------

test("normalizeResponsesRequest merges instructions/system/developer and string input", () => {
  const body = {
    model: "auto",
    system: "base",
    instructions: "Be terse.",
    input: "hello",
  };
  const before = plain(body);
  const out = normalizeResponsesRequest(body);
  assert.deepEqual(body, before, "input must not be mutated");
  assert.equal(out.system, "base\nBe terse.");
  assert.deepEqual(out.messages, [{ role: "user", content: [{ type: "text", text: "hello" }] }]);
  assert.equal("input" in out, false);
  assert.equal("instructions" in out, false);

  const ordered = normalizeResponsesRequest({
    instructions: ["first", { type: "input_text", text: "second" }],
    input: [
      { type: "message", role: "system", content: "sys one" },
      { type: "message", role: "user", content: "hi" },
      { role: "developer", content: "dev two" },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
    ],
  });
  assert.equal(ordered.system, "first\nsecond\nsys one\ndev two");
  assert.deepEqual(ordered.messages, [
    { role: "user", content: [{ type: "text", text: "hi" }] },
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
  ]);
  assert.deepEqual(normalizeResponsesRequest({ instructions: "   " }).system, undefined);
});

test("normalizeResponsesRequest converts content parts and images without fetching", () => {
  const out = normalizeResponsesRequest({
    input: [
      {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "look " },
          { type: "input_text", text: "here" },
          { type: "input_image", image_url: "data:image/png;base64,AA==" },
          { type: "input_image", image_url: { url: "https://example.com/cat.png" } },
          { type: "refusal", refusal: "cannot" },
          { type: "unknown_part", text: "kept text" },
        ],
      },
      { type: "message", role: "assistant", content: "done" },
    ],
  });
  const blocks = out.messages[0].content;
  assert.deepEqual(blocks[0], { type: "text", text: "look " });
  assert.deepEqual(blocks[1], { type: "text", text: "here" });
  assert.deepEqual(blocks[2], {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: "AA==" },
  });
  assert.deepEqual(blocks[3], { type: "image", source: { type: "url", url: "https://example.com/cat.png" } });
  assert.deepEqual(blocks[4], { type: "text", text: "cannot" });
  assert.deepEqual(blocks[5], { type: "text", text: "kept text" });
  assert.deepEqual(out.messages[1], { role: "assistant", content: [{ type: "text", text: "done" }] });
});

// An IPv6 literal spelled from its 16-bit hextets, so the range a case tests
// (Teredo, benchmarking, 6to4) reads at a glance.
const v6 = (...hextets) => `[${hextets.map((hextet) => hextet.toString(16)).join(":")}]`;
// Userinfo is set at runtime so no credential-shaped URL literal sits in the source.
const withUserInfo = (href, username, password = "") => {
  const url = new URL(href);
  url.username = username;
  url.password = password;
  return url.href;
};
const NOT_PUBLIC = { type: "text", text: "[image omitted: image_url is not a public http(s) URL]" };

test("imageBlockFromUrl passes public http(s) URLs on as URL images, normalized", () => {
  for (const input of [
    "https://example.com/cat.png",
    "http://8.8.8.8/a.png",
    "https://[2606:4700:4700::1111]/a.png",
    "http://172.32.0.1/a.png", // just past 172.16.0.0/12
    "http://100.128.0.1/a.png", // just past 100.64.0.0/10
    // IPv4-mapped, NAT64 and 6to4 forms of the public 8.8.8.8 are judged by
    // that address, as Magpie's guard does.
    "http://[::ffff:8.8.8.8]/a.png",
    "http://[64:ff9b::808:808]/a.png",
    `http://${v6(0x2002, 0x0808, 0x0808, 0, 0, 0, 0, 1)}/a.png`,
  ]) {
    assert.deepEqual(imageBlockFromUrl(input), { type: "image", source: { type: "url", url: new URL(input).href } }, input);
  }
  // The forwarded URL is the normalized href that was checked.
  assert.deepEqual(imageBlockFromUrl("HTTPS://Example.COM/a.png"), {
    type: "image",
    source: { type: "url", url: "https://example.com/a.png" },
  });
  assert.equal(imageBlockFromUrl("http://[::ffff:8.8.8.8]/a.png").source.url, "http://[::ffff:808:808]/a.png");
});

test("imageBlockFromUrl refuses local, private and reserved hosts, other schemes and credentials", () => {
  for (const input of [
    "http://localhost/a.png",
    "http://localhost./a.png",
    "http://foo.localhost/a.png",
    // IPv4: one case per non-public range, plus the parser's shorthand forms.
    "http://0.0.0.0/a.png",
    "http://10.20.30.40/a.png",
    "http://100.64.1.2/a.png",
    "http://127.0.0.1/a.png",
    "http://127.0.0.2/a.png",
    "http://127.1/a.png",
    "http://2130706433/a.png",
    "http://0x7f000001/a.png",
    "http://169.254.169.254/latest/meta-data",
    "http://169.254.1.2/a.png",
    "http://172.16.5.4/a.png",
    "http://192.0.0.9/a.png",
    "http://192.0.2.9/a.png",
    "http://192.168.77.7/a.png",
    "http://198.18.0.9/a.png",
    "http://198.51.100.9/a.png",
    "http://203.0.113.9/a.png",
    "http://224.0.0.1/a.png",
    "http://255.255.255.255/a.png",
    // IPv6
    "http://[::1]/a.png",
    "http://[::]/a.png",
    "http://[::127.0.0.1]/a.png", // IPv4-compatible
    "http://[fd00::1]/a.png",
    "http://[fe80::1]/a.png",
    "http://[fec0::1]/a.png",
    "http://[ff02::1]/a.png",
    "http://[100::1]/a.png",
    "http://[2001:db8::1]/a.png",
    "http://[64:ff9b:1::1]/a.png",
    "http://[::ffff:127.0.0.1]/a.png",
    "http://[::ffff:10.20.30.40]/a.png",
    "http://[64:ff9b::7f00:1]/a.png", // NAT64 of 127.0.0.1
    `http://${v6(0x2001, 0x0000, 0, 0, 0, 0, 0, 1)}/a.png`, // Teredo
    `http://${v6(0x2001, 0x0002, 0x0000, 0, 0, 0, 0, 1)}/a.png`, // benchmarking
    `http://${v6(0x2002, 0x7f00, 0x0001, 0, 0, 0, 0, 1)}/a.png`, // 6to4 of 127.0.0.1
    // Schemes, credentials, garbage
    "ftp://example.com/a.png",
    "file:///etc/passwd",
    "javascript:alert(1)",
    withUserInfo("https://example.com/a.png", "user", "pw"),
    withUserInfo("https://example.com/a.png", "user"),
    "not a url",
  ]) {
    assert.deepEqual(imageBlockFromUrl(input), NOT_PUBLIC, input);
  }
});

test("imageBlockFromUrl keeps base64 data: URLs, marks other data: URLs, and returns null without a URL", () => {
  assert.deepEqual(imageBlockFromUrl("data:image/png;base64,AA=="), {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: "AA==" },
  });
  assert.deepEqual(imageBlockFromUrl("data:text/plain,hello"), {
    type: "text",
    text: "[image omitted: only base64 data: URLs are supported]",
  });
  for (const input of ["", undefined, null, 42, { url: "https://example.com/a.png" }]) {
    assert.equal(imageBlockFromUrl(input), null, JSON.stringify(input));
  }
});

test("normalizeResponsesRequest input_image: object form drops detail; file_id and private hosts keep placeholders", () => {
  const out = normalizeResponsesRequest({
    input: [
      {
        role: "user",
        content: [
          { type: "input_image", image_url: { url: "https://example.com/x.png", detail: "high" } },
          { type: "input_image", image_url: "https://example.com/y.png", detail: "low" },
          { type: "input_image", image_url: "http://192.168.77.7/z.png" },
          { type: "input_image", file_id: "file_123" },
          { type: "input_image" },
        ],
      },
    ],
  });
  assert.deepEqual(out.messages[0].content, [
    { type: "image", source: { type: "url", url: "https://example.com/x.png" } },
    { type: "image", source: { type: "url", url: "https://example.com/y.png" } },
    NOT_PUBLIC,
    { type: "text", text: "[image omitted: file_id is not fetched]" },
  ]);
});

test("normalizeResponsesRequest merges function_call items into assistant tool_use blocks", () => {
  const body = {
    input: [
      { type: "message", role: "assistant", content: "checking" },
      { type: "function_call", call_id: "call_a", name: "Read", arguments: "{\"file_path\":\"a.txt\"}" },
      { type: "function_call", id: "fc_2", name: "Glob", arguments: "{bad json" },
      { type: "function_call", name: "Stat" },
      { type: "function_call", call_id: "call_obj", name: "Read", arguments: { file_path: "b" } },
      { type: "reasoning", summary: [{ type: "summary_text", text: "hidden" }] },
      { type: "unknown_item", foo: "bar" },
    ],
  };
  const before = plain(body);
  const out = normalizeResponsesRequest(body);
  assert.deepEqual(body, before, "input must not be mutated");
  assert.equal(out.messages.length, 1);
  assert.equal(out.messages[0].role, "assistant");
  const content = out.messages[0].content;
  assert.deepEqual(content[0], { type: "text", text: "checking" });
  assert.deepEqual(content[1], { type: "tool_use", id: "call_a", name: "Read", input: { file_path: "a.txt" } });
  assert.deepEqual(content[2], { type: "tool_use", id: "fc_2", name: "Glob", input: { _raw: "{bad json" } });
  assert.match(content[3].id, /^call_/);
  assert.deepEqual(content[3].input, {});
  assert.deepEqual(content[4], { type: "tool_use", id: "call_obj", name: "Read", input: { file_path: "b" } });
  assert.equal(content.length, 5, "reasoning and unknown items are skipped");
});

test("normalizeResponsesRequest merges parallel function_call_output into one user tool_result message", () => {
  const out = normalizeResponsesRequest({
    input: [
      { type: "function_call_output", call_id: "call_a", output: "file text" },
      { type: "function_call_output", call_id: "call_b", output: [
        { type: "input_text", text: "list" },
        { type: "input_image", image_url: "data:image/png;base64,AA==" },
      ] },
      { type: "function_call_output", call_id: "call_c", output: { ok: true } },
      { type: "function_call_output", id: "call_d", output: "denied", is_error: true },
    ],
  });
  assert.equal(out.messages.length, 1);
  assert.equal(out.messages[0].role, "user");
  const blocks = out.messages[0].content;
  assert.deepEqual(blocks[0], { type: "tool_result", tool_use_id: "call_a", content: "file text" });
  assert.deepEqual(blocks[1], {
    type: "tool_result",
    tool_use_id: "call_b",
    content: [
      { type: "text", text: "list" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } },
    ],
  });
  assert.deepEqual(blocks[2], { type: "tool_result", tool_use_id: "call_c", content: "{\"ok\":true}" });
  assert.deepEqual(blocks[3], { type: "tool_result", tool_use_id: "call_d", content: "denied", is_error: true });
});

test("normalizeResponsesRequest maps flat/nested function tools and tool_choice", () => {
  const out = normalizeResponsesRequest({
    input: [],
    tools: [
      { type: "function", name: "Read", description: "read a file", parameters: { type: "object", properties: { path: { type: "string" } } } },
      { type: "function", function: { name: "Write", parameters: { type: "object" } } },
      { type: "web_search" },
    ],
    tool_choice: { type: "allowed_tools", mode: "required", tools: [{ type: "function", name: "Read" }] },
    max_output_tokens: 128,
    temperature: 0.2,
    metadata: { trace: "t1" },
  });
  assert.deepEqual(out.tools[0], {
    name: "Read",
    description: "read a file",
    input_schema: { type: "object", properties: { path: { type: "string" } } },
  });
  assert.deepEqual(out.tools[1], { name: "Write", input_schema: { type: "object" } });
  assert.deepEqual(out.tools[2], { type: "web_search" });
  assert.deepEqual(out.tool_choice, { type: "tool", name: "Read" });
  assert.equal(out.max_tokens, 128);
  assert.equal(out.temperature, 0.2);
  assert.deepEqual(out.metadata, { trace: "t1" });
  assert.equal("max_output_tokens" in out, false);
  assert.equal("input" in out, false);

  assert.deepEqual(normalizeResponsesRequest({ input: [], tools: [] }).tools, []);
  assert.deepEqual(normalizeResponsesRequest({ input: [], tool_choice: "auto" }).tool_choice, { type: "auto" });
  assert.deepEqual(normalizeResponsesRequest({ input: [], tool_choice: "none" }).tool_choice, { type: "none" });
  assert.deepEqual(normalizeResponsesRequest({ input: [], tool_choice: "required" }).tool_choice, { type: "any" });
  assert.deepEqual(
    normalizeResponsesRequest({ input: [], tool_choice: { type: "function", function: { name: "Read" } } }).tool_choice,
    { type: "tool", name: "Read" },
  );
  assert.deepEqual(
    normalizeResponsesRequest({ input: [], tool_choice: { type: "allowed_tools", mode: "auto", tools: [{ type: "function", name: "A" }, { type: "function", name: "B" }] } }).tool_choice,
    { type: "auto" },
  );
  assert.deepEqual(
    normalizeResponsesRequest({ input: [], tool_choice: { type: "allowed_tools", mode: "none", tools: [] } }).tool_choice,
    { type: "none" },
  );
  assert.equal("tool_choice" in normalizeResponsesRequest({ input: [], tool_choice: { type: "weird" } }), false);
});

test("normalizeResponsesRequest max_output_tokens fallback, stable non-object shape", () => {
  const out = normalizeResponsesRequest({ input: [], max_tokens: 9, max_output_tokens: 128 });
  assert.equal(out.max_tokens, 9, "explicit max_tokens wins");
  assert.equal("max_output_tokens" in out, false);
  assert.deepEqual(normalizeResponsesRequest(null), { messages: [] });
  assert.deepEqual(normalizeResponsesRequest(["not", "object"]), { messages: [] });
});

// ---- outbound JSON / errors ----------------------------------------------------

test("responsesResponseBody converts text, tools, usage and incomplete status", () => {
  const text = responsesResponseBody({
    id: "msg_1",
    model: "auto",
    content: [{ type: "text", text: "done" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 3 },
  });
  assert.equal(text.id, "msg_1");
  assert.equal(text.object, "response");
  assert.equal(text.status, "completed");
  assert.equal(text.model, "auto");
  assert.equal(text.output.length, 1);
  assert.equal(text.output[0].type, "message");
  assert.match(text.output[0].id, /^msg_/);
  assert.deepEqual(text.output[0].content, [{ type: "output_text", text: "done", annotations: [] }]);
  assert.deepEqual(text.usage, {
    input_tokens: 10,
    input_tokens_details: { cached_tokens: 3 },
    output_tokens: 4,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 14,
  });
  assert.equal(text.incomplete_details, null);
  assert.equal(text.error, null);

  const tools = responsesResponseBody({
    id: "msg_2",
    model: "auto",
    content: [
      { type: "text", text: "calling" },
      { type: "tool_use", id: "toolu_a", name: "Read", input: { file_path: "a" } },
      { type: "tool_use", id: "toolu_b", name: "Glob", input: {} },
    ],
    stop_reason: "tool_use",
    usage: { input_tokens: 5, output_tokens: 2 },
  });
  assert.equal(tools.output.length, 3);
  assert.equal(tools.output[1].type, "function_call");
  assert.match(tools.output[1].id, /^fc_/);
  assert.equal(tools.output[1].call_id, "toolu_a");
  assert.equal(tools.output[1].name, "Read");
  assert.equal(tools.output[1].arguments, "{\"file_path\":\"a\"}");
  assert.equal(tools.output[1].status, "completed");
  assert.notEqual(tools.output[1].id, tools.output[2].id, "item ids are unique");
  assert.equal(tools.output[2].call_id, "toolu_b");

  const incomplete = responsesResponseBody({
    id: "msg_3",
    model: "auto",
    content: [],
    stop_reason: "max_tokens",
    usage: null,
  });
  assert.equal(incomplete.status, "incomplete");
  assert.deepEqual(incomplete.incomplete_details, { reason: "max_output_tokens" });
  assert.equal(incomplete.output.length, 1, "empty reply still yields an empty text message item");
  assert.deepEqual(incomplete.output[0].content, [{ type: "output_text", text: "", annotations: [] }]);
  assert.equal(incomplete.usage.total_tokens, 0);
});

test("responsesErrorBody accepts anthropic error envelopes and Error shapes", () => {
  assert.deepEqual(
    responsesErrorBody({ type: "error", error: { type: "invalid_request_error", message: "bad" } }),
    { error: { message: "bad", type: "invalid_request_error", param: null, code: null } },
  );
  assert.deepEqual(
    responsesErrorBody({ error: { type: "rate_limit_error", message: "slow down", code: "rate_limit" } }),
    { error: { message: "slow down", type: "rate_limit_error", param: null, code: "rate_limit" } },
  );
  assert.deepEqual(
    responsesErrorBody({ error: { message: "numeric", code: 429 } }),
    { error: { message: "numeric", type: "api_error", param: null, code: 429 } },
  );
  assert.deepEqual(
    responsesErrorBody({ error: { message: "empty", code: "" } }),
    { error: { message: "empty", type: "api_error", param: null, code: null } },
  );
  assert.deepEqual(responsesErrorBody({}), {
    error: { message: "Swarm 内部错误", type: "api_error", param: null, code: null },
  });
  const err = new TypeError("boom");
  err.code = "E_BOOM";
  assert.deepEqual(responsesErrorBody(err), {
    error: { message: "boom", type: "api_error", param: null, code: "E_BOOM" },
  });
});

// ---- outbound SSE --------------------------------------------------------------

test("responsesStreamFromAnthropic adapts a text turn (chunked UTF-8) into Responses events", async () => {
  const frames = [
    { type: "message_start", message: { id: "msg_s1", model: "auto", usage: { input_tokens: 7, cache_read_input_tokens: 3 } } },
    { type: "ping" },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "你" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "好" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } },
    { type: "message_stop" },
  ];
  const events = await collectResponsesEvents(frames, { chunkSize: 11 });
  assert.deepEqual(
    events.map((entry) => entry.event),
    [
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.content_part.added",
      "response.output_text.delta",
      "response.output_text.delta",
      "response.output_text.done",
      "response.content_part.done",
      "response.output_item.done",
      "response.completed",
    ],
  );
  events.forEach((entry, index) => {
    assert.equal(entry.payload.type, entry.event);
    assert.equal(entry.payload.sequence_number, index, "sequence_number increments from 0");
  });

  const created = events[0].payload.response;
  assert.equal(created.id, "msg_s1");
  assert.equal(created.object, "response");
  assert.equal(created.status, "in_progress");
  assert.equal(created.model, "auto");
  assert.deepEqual(created.output, []);
  assert.equal(events[1].payload.response.status, "in_progress");

  const deltas = events.filter((entry) => entry.event === "response.output_text.delta");
  assert.equal(deltas.map((entry) => entry.payload.delta).join(""), "你好");
  const addedItem = events[2].payload;
  assert.equal(addedItem.item.type, "message");
  assert.equal(addedItem.item.status, "in_progress");
  assert.equal(addedItem.item.role, "assistant");
  assert.equal(deltas[0].payload.item_id, addedItem.item.id);
  assert.equal(deltas[0].payload.output_index, addedItem.output_index);
  assert.equal(deltas[0].payload.content_index, 0);
  assert.equal(events[6].payload.text, "你好");
  assert.deepEqual(events[7].payload.part, { type: "output_text", text: "你好", annotations: [] });
  assert.equal(events[8].payload.item.status, "completed");
  assert.deepEqual(events[8].payload.item.content, [{ type: "output_text", text: "你好", annotations: [] }]);

  const completed = events[9].payload.response;
  assert.equal(completed.status, "completed");
  assert.equal(completed.id, "msg_s1");
  assert.equal(completed.output.length, 1);
  assert.deepEqual(completed.output[0].content, [{ type: "output_text", text: "你好", annotations: [] }]);
  assert.deepEqual(completed.usage, {
    input_tokens: 7,
    input_tokens_details: { cached_tokens: 3 },
    output_tokens: 2,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 9,
  });
  assert.equal(completed.incomplete_details, null);
  assert.equal(completed.error, null);
});

test("responses dialect drops worker_failures by design: neither the response JSON nor the SSE events carry it", async () => {
  // Intended dialect trade-off (pinned, not accidental): worker_failures is an
  // Anthropic-face signal (session-bridge.mjs); the Responses adapters rebuild
  // the body/events from content + usage only, so the field never crosses.
  const workerFailures = [{ name: "w2", reason: "worker_error" }];
  const body = responsesResponseBody({
    id: "msg_1",
    model: "auto",
    content: [{ type: "text", text: "done" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 3, output_tokens: 2 },
    workerFailures,
  });
  assert.doesNotMatch(JSON.stringify(body), /worker_?[Ff]ailures/, "the aggregated response JSON drops workerFailures");

  const frames = [
    { type: "message_start", message: { id: "msg_wf", model: "auto", usage: { input_tokens: 3 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 2 },
      worker_failures: workerFailures,
    },
    { type: "message_stop" },
  ];
  assert.match(JSON.stringify(frames[4]), /"worker_failures"/, "the anthropic source message_delta does carry worker_failures");
  const events = await collectResponsesEvents(frames);
  assert.doesNotMatch(JSON.stringify(events), /worker_?[Ff]ailures/, "no Responses event carries worker_failures");
  const completed = events.find((entry) => entry.event === "response.completed");
  assert.equal(completed.payload.response.status, "completed", "the stream still completes normally");
});

test("responsesStreamFromAnthropic adapts tool_use blocks (parallel + input_json_delta) and initial input fallback", async () => {
  const frames = [
    { type: "message_start", message: { id: "msg_t1", model: "auto", usage: { input_tokens: 9, cache_read_input_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_a", name: "Read", input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"file" } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "\":\"a\"}" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_b", name: "Glob", input: { pattern: "*.mjs" } } },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 12 } },
    { type: "message_stop" },
  ];
  const events = await collectResponsesEvents(frames);
  const types = events.map((entry) => entry.event);
  assert.equal(types[0], "response.created");
  assert.equal(types[1], "response.in_progress");
  assert.equal(types[types.length - 1], "response.completed");
  events.forEach((entry, index) => assert.equal(entry.payload.sequence_number, index));

  const added = events.filter((entry) => entry.event === "response.output_item.added");
  assert.equal(added.length, 2);
  assert.equal(added[0].payload.item.type, "function_call");
  assert.equal(added[0].payload.item.call_id, "toolu_a");
  assert.equal(added[0].payload.item.arguments, "");
  assert.equal(added[0].payload.item.status, "in_progress");
  assert.equal(added[1].payload.item.call_id, "toolu_b");

  const argDeltas = events.filter((entry) => entry.event === "response.function_call_arguments.delta");
  assert.equal(argDeltas.length, 2);
  assert.equal(argDeltas[0].payload.item_id, added[0].payload.item.id);
  assert.equal(argDeltas.map((entry) => entry.payload.delta).join(""), "{\"file\":\"a\"}");

  const argDone = events.filter((entry) => entry.event === "response.function_call_arguments.done");
  assert.equal(argDone.length, 2);
  assert.equal(argDone[0].payload.arguments, "{\"file\":\"a\"}");
  assert.equal(argDone[1].payload.arguments, "{\"pattern\":\"*.mjs\"}", "start input is the fallback without deltas");

  const itemDone = events.filter((entry) => entry.event === "response.output_item.done");
  assert.equal(itemDone.length, 2);
  assert.equal(itemDone[0].payload.item.arguments, "{\"file\":\"a\"}");
  assert.equal(itemDone[1].payload.item.status, "completed");

  const completed = events[events.length - 1].payload.response;
  assert.equal(completed.status, "completed");
  assert.equal(completed.output.length, 2);
  assert.deepEqual(
    completed.output.map((item) => [item.type, item.call_id, item.name, item.arguments]),
    [
      ["function_call", "toolu_a", "Read", "{\"file\":\"a\"}"],
      ["function_call", "toolu_b", "Glob", "{\"pattern\":\"*.mjs\"}"],
    ],
  );
  assert.deepEqual(completed.usage, {
    input_tokens: 9,
    input_tokens_details: { cached_tokens: 1 },
    output_tokens: 12,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 21,
  });
});

test("responsesStreamFromAnthropic ignores unknown/thinking blocks and handles max_tokens", async () => {
  const events = await collectResponsesEvents([
    { type: "message_start", message: { id: "msg_think", model: "auto", usage: { input_tokens: 2 } } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "internal" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "visible" } },
    { type: "content_block_stop", index: 1 },
    { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "!" } },
    { type: "content_block_stop", index: 2 },
    { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ]);
  assert.equal(events.some((entry) => JSON.stringify(entry.payload).includes("internal")), false);
  const completed = events[events.length - 1];
  assert.equal(completed.event, "response.completed");
  assert.equal(completed.payload.response.status, "incomplete");
  assert.deepEqual(completed.payload.response.incomplete_details, { reason: "max_output_tokens" });
  assert.equal(completed.payload.response.output.length, 1);
  assert.deepEqual(
    completed.payload.response.output[0].content.map((part) => part.text),
    ["visible", "!"],
    "multiple text blocks land as content parts of the same message item",
  );
  assert.equal(completed.payload.response.usage.output_tokens, 5);
});

test("responsesStreamFromAnthropic closes a multi-part message item once after all text blocks", async () => {
  const events = await collectResponsesEvents([
    { type: "message_start", message: { id: "msg_multi", model: "auto", usage: { input_tokens: 4 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "A" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "B" } },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
    { type: "message_stop" },
  ]);
  const types = events.map((entry) => entry.event);
  assert.deepEqual(types, [
    "response.created",
    "response.in_progress",
    "response.output_item.added",
    "response.content_part.added",
    "response.output_text.delta",
    "response.output_text.done",
    "response.content_part.done",
    "response.content_part.added",
    "response.output_text.delta",
    "response.output_text.done",
    "response.content_part.done",
    "response.output_item.done",
    "response.completed",
  ]);
  events.forEach((entry, index) => assert.equal(entry.payload.sequence_number, index));

  const itemDone = events.filter((entry) => entry.event === "response.output_item.done");
  assert.equal(itemDone.length, 1, "the shared message item closes exactly once");
  assert.deepEqual(
    itemDone[0].payload.item.content.map((part) => part.text),
    ["A", "B"],
    "both text blocks are parts of the same message item before it closes",
  );
  const doneIndex = events.indexOf(itemDone[0]);
  assert.equal(
    events.slice(doneIndex + 1).some((entry) => entry.event === "response.content_part.added"),
    false,
    "no content part is added after the item is closed",
  );
  const completed = events[events.length - 1].payload.response;
  assert.deepEqual(
    completed.output[0].content.map((part) => part.text),
    ["A", "B"],
  );
});

test("responsesStreamFromAnthropic turns an error frame into response.failed and closes", async () => {
  const events = await collectResponsesEvents([
    { type: "message_start", message: { id: "msg_err", model: "auto", usage: { input_tokens: 2 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "par" } },
    { type: "error", error: { type: "overloaded_error", message: "upstream overloaded" } },
  ]);
  const last = events[events.length - 1];
  assert.equal(last.event, "response.failed");
  assert.equal(events.some((entry) => entry.event === "response.completed"), false);
  const response = last.payload.response;
  assert.equal(response.status, "failed");
  assert.equal(response.id, "msg_err");
  assert.equal(response.object, "response");
  assert.equal(response.model, "auto");
  assert.equal(typeof response.created_at, "number");
  assert.equal(response.parallel_tool_calls, true);
  assert.equal(response.tool_choice, "auto");
  assert.deepEqual(response.tools, []);
  assert.deepEqual(response.error, { code: "server_error", message: "upstream overloaded" });
});

test("responsesStreamFromAnthropic fails a truncated stream (EOF before message_stop)", async () => {
  const events = await collectResponsesEvents([
    { type: "message_start", message: { id: "msg_trunc", model: "auto", usage: { input_tokens: 4 } } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } },
  ]);
  const last = events[events.length - 1];
  assert.equal(last.event, "response.failed");
  assert.equal(last.payload.response.error.message, "Responses 流在 response.completed 之前结束");
  assert.equal(last.payload.response.status, "failed");
  assert.equal(events.some((entry) => entry.event === "response.completed"), false);
});

test("responsesStreamFromAnthropic handles a source read error as response.failed", async () => {
  let pulls = 0;
  const source = new ReadableStream({
    pull(controller) {
      pulls += 1;
      if (pulls === 1) {
        controller.enqueue(
          encoder.encode(anthropicSse([{ type: "message_start", message: { id: "msg_read_err", model: "auto", usage: {} } }])),
        );
        return;
      }
      controller.error(new Error("socket exploded"));
    },
  });
  const events = parseResponsesSse(await new Response(responsesStreamFromAnthropic(source)).text());
  const last = events[events.length - 1];
  assert.equal(last.event, "response.failed");
  assert.equal(last.payload.response.error.message, "socket exploded");
  assert.equal(last.payload.response.id, "msg_read_err");
});

test("responsesStreamFromAnthropic forwards downstream cancellation to the source", async () => {
  let cancelReason = null;
  let cancelCalls = 0;
  const source = new ReadableStream({
    start(controller) {
      controller.enqueue(
        encoder.encode(
          anthropicSse([
            { type: "message_start", message: { id: "msg_cancel", model: "auto", usage: { input_tokens: 1 } } },
            { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          ]),
        ),
      );
      // Keep the upstream open so the consumer must cancel it.
    },
    cancel(reason) {
      cancelCalls += 1;
      cancelReason = reason;
    },
  });
  const out = responsesStreamFromAnthropic(source);
  const reader = out.getReader();
  const first = await reader.read();
  assert.ok(first.value && first.value.length > 0);
  await reader.cancel("client gone");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cancelReason, "client gone", "cancel reason reaches the source");
  assert.equal(cancelCalls, 1, "source cancel is forwarded exactly once");
});

test("responsesStreamFromAnthropic reassembles frames delivered byte by byte", async () => {
  const frames = [
    { type: "message_start", message: { id: "msg_b1", model: "auto", usage: { input_tokens: 2 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "逐字节" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  const events = await collectResponsesEvents(frames, { chunkSize: 1 });
  const deltas = events.filter((entry) => entry.event === "response.output_text.delta");
  assert.equal(deltas.map((entry) => entry.payload.delta).join(""), "逐字节");
  assert.equal(events[events.length - 1].event, "response.completed");
});

test("responsesStreamFromAnthropic normalizes CRLF frames, including a CR/LF split across chunks", async () => {
  const frames = [
    { type: "message_start", message: { id: "msg_crlf", model: "auto", usage: { input_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "crlf ok" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  const bytes = encoder.encode(anthropicSse(frames).replace(/\n/g, "\r\n"));
  // 7-byte chunks force CR/LF pairs and blank lines to straddle chunk seams.
  const out = await new Response(responsesStreamFromAnthropic(streamOf(bytes, 7))).text();
  const events = parseResponsesSse(out);
  const deltas = events.filter((entry) => entry.event === "response.output_text.delta");
  assert.equal(deltas.map((entry) => entry.payload.delta).join(""), "crlf ok");
  assert.equal(events[events.length - 1].event, "response.completed");
});

test("responsesStreamFromAnthropic scans a large frame linearly, not the whole buffer per chunk", async () => {
  const big = "z".repeat(30_000);
  const frames = [
    { type: "message_start", message: { id: "msg_perf", model: "auto", usage: { input_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: big } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  const bytes = encoder.encode(anthropicSse(frames));
  const originalReplace = String.prototype.replace;
  const originalIndexOf = String.prototype.indexOf;
  let scanned = 0;
  String.prototype.replace = function (pattern, ...rest) {
    if (pattern instanceof RegExp && pattern.source === "\\r\\n" && pattern.flags === "g") scanned += this.length;
    return originalReplace.call(this, pattern, ...rest);
  };
  String.prototype.indexOf = function (search, fromIndex) {
    if (search === "\n\n") scanned += this.length;
    return originalIndexOf.call(this, search, fromIndex);
  };
  let out;
  try {
    out = await new Response(responsesStreamFromAnthropic(streamOf(bytes, 1))).text();
  } finally {
    String.prototype.replace = originalReplace;
    String.prototype.indexOf = originalIndexOf;
  }
  const events = parseResponsesSse(out);
  const deltas = events.filter((entry) => entry.event === "response.output_text.delta");
  assert.equal(deltas.map((entry) => entry.payload.delta).join(""), big);
  assert.ok(
    scanned < 20 * bytes.length,
    `SSE scan touched ${scanned} characters for ${bytes.length} byte-per-chunk bytes (quadratic rescan?)`,
  );
});
