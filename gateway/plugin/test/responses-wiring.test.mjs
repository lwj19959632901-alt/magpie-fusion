// Responses API wiring through the Magpie provider surface: dialect detection
// (headers/body/path), request normalization into the internal Anthropic
// shape, JSON/SSE Responses adaptation, tool_use/function_call round-trips and
// dialect-shaped errors (including generic internal failures).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import FusionPlugin from "../index.mjs";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-responses-wiring-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function makePlugin(t, respond) {
  const dir = tempDir(t);
  const pairsFile = path.join(dir, "pairs.json");
  fs.writeFileSync(
    pairsFile,
    JSON.stringify({ pairs: [{ id: "fusion", lead: "x/a", worker: "x/w" }] }),
    "utf8",
  );
  const calls = [];
  const closed = [];
  const plugin = await FusionPlugin(
    {
      magpie: { log() {} },
      pairsFile,
      pairsFeed: false,
      modelsCatalog: false,
      controlService: false,
      createEngine: () => ({
        respond: async (args) => {
          calls.push(args);
          return respond(args, calls.length);
        },
        close() {
          closed.push(true);
        },
      }),
    },
    {},
  );
  t.after(() => plugin.dispose());
  const installed = await plugin.auth.loader(async () => ({ type: "api", key: "local" }));
  return { plugin, fetch: installed.fetch, calls, closed };
}

function anthropicMessage(overrides = {}) {
  return {
    id: "msg_fake",
    type: "message",
    role: "assistant",
    model: "fusion",
    content: [{ type: "text", text: "hello from weave" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 11, output_tokens: 4, cache_read_input_tokens: 2 },
    ...overrides,
  };
}

function jsonResponse(body, init = {}) {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
}

function sseResponse(frames) {
  const text = frames
    .map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`)
    .join("");
  const bytes = new TextEncoder().encode(text);
  const stream = new ReadableStream({
    start(controller) {
      // Split mid-frame so the adapter's incremental buffer is exercised.
      controller.enqueue(bytes.slice(0, 17));
      controller.enqueue(bytes.slice(17));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

function parseSse(text) {
  const events = [];
  for (const frame of text.split("\n\n")) {
    if (!frame.trim()) continue;
    let event = "";
    let data = "";
    for (const line of frame.split("\n")) {
      if (line.startsWith("event: ")) event = line.slice(7);
      else if (line.startsWith("data: ")) data += line.slice(6);
    }
    events.push({ event, data: data ? JSON.parse(data) : null });
  }
  return events;
}

const RESPONSES_URL = "http://127.0.0.1:1/weave/v1/responses";

test("providerFetch: Responses JSON request normalizes input/tools and returns a Responses body", async (t) => {
  const { fetch, calls } = await makePlugin(t, () => jsonResponse(anthropicMessage()));
  const requestBody = {
    model: "fusion",
    stream: false,
    instructions: "be brief",
    input: [
      { role: "user", content: [{ type: "input_text", text: "hi" }] },
      { type: "function_call", call_id: "call_1", name: "Read", arguments: "{\"file_path\":\"a.txt\"}" },
      { type: "function_call_output", call_id: "call_1", output: "file body" },
    ],
    tools: [{ type: "function", name: "Read", description: "read a file", parameters: { type: "object" } }],
    max_output_tokens: 128,
  };
  const before = JSON.parse(JSON.stringify(requestBody));
  const res = await fetch(RESPONSES_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(requestBody),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /application\/json/);
  const body = await res.json();

  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.dialect, "responses");
  assert.equal(call.clientLabel, "客户端");
  assert.equal(call.body.system, "be brief");
  assert.equal(call.body.max_tokens, 128);
  assert.deepEqual(call.body.tools, [
    { name: "Read", description: "read a file", input_schema: { type: "object" } },
  ]);
  assert.deepEqual(call.body.messages, [
    { role: "user", content: [{ type: "text", text: "hi" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "Read", input: { file_path: "a.txt" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "file body" }] },
  ]);
  assert.equal("input" in call.body, false);
  assert.equal("instructions" in call.body, false);
  assert.equal("max_output_tokens" in call.body, false);
  assert.deepEqual(requestBody, before, "the inbound request object is never mutated");

  assert.equal(body.object, "response");
  assert.equal(body.status, "completed");
  assert.equal(body.id, "msg_fake");
  assert.equal(body.output.length, 1);
  assert.deepEqual(body.output[0], {
    type: "message",
    id: body.output[0].id,
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text: "hello from weave", annotations: [] }],
  });
  assert.equal(body.usage.input_tokens, 11);
  assert.equal(body.usage.input_tokens_details.cached_tokens, 2);
  assert.equal(body.usage.output_tokens, 4);
  assert.equal(body.usage.total_tokens, 15);
  assert.equal(body.error, null);
  assert.equal(body.incomplete_details, null);
});

test("providerFetch: Responses tool_use output becomes function_call items with call_id preserved", async (t) => {
  const { fetch, calls } = await makePlugin(t, () =>
    jsonResponse(
      anthropicMessage({
        content: [
          { type: "text", text: "reading both" },
          { type: "tool_use", id: "call_arm", name: "Read", input: { file_path: "a.txt" } },
          { type: "tool_use", id: "call_b", name: "Glob", input: { pattern: "*.mjs" } },
        ],
        stop_reason: "tool_use",
        usage: { input_tokens: 5, output_tokens: 3 },
      }),
    ),
  );
  const res = await fetch(RESPONSES_URL, {
    method: "POST",
    headers: { "content-type": "application/json", "x-fusion-client": "codex-like" },
    body: JSON.stringify({
      model: "fusion",
      stream: false,
      input: [
        { type: "function_call", call_id: "call_a", name: "Read", arguments: "{\"file_path\":\"a.txt\"}" },
        { type: "function_call_output", call_id: "call_a", output: "ok" },
      ],
      tools: [{ type: "function", name: "Read", parameters: { type: "object" } }],
    }),
  });
  assert.equal(res.status, 200);
  assert.equal(calls[0].clientLabel, "codex-like");
  assert.equal(calls[0].dialect, "responses");
  const body = await res.json();
  assert.equal(body.status, "completed");
  const callsOut = body.output.filter((item) => item.type === "function_call");
  assert.equal(callsOut.length, 2);
  assert.equal(callsOut[0].call_id, "call_arm");
  assert.equal(callsOut[0].name, "Read");
  assert.equal(callsOut[0].arguments, "{\"file_path\":\"a.txt\"}");
  assert.equal(callsOut[1].call_id, "call_b");
  assert.equal(callsOut[1].name, "Glob");
  assert.equal(callsOut[1].arguments, "{\"pattern\":\"*.mjs\"}");
});

test("providerFetch: Responses streaming turns Anthropic SSE into Responses events", async (t) => {
  const { fetch, calls } = await makePlugin(t, () =>
    sseResponse([
      {
        type: "message_start",
        message: {
          id: "msg_stream",
          type: "message",
          role: "assistant",
          model: "fusion",
          content: [],
          stop_reason: null,
          usage: { input_tokens: 9, output_tokens: 0 },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
      { type: "message_stop" },
    ]),
  );
  const res = await fetch(RESPONSES_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "fusion", stream: true, input: "say hello" }),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/event-stream/);
  const raw = await res.text();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.stream, true);

  const events = parseSse(raw);
  const types = events.map((entry) => entry.event);
  assert.deepEqual(types, [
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
  ]);
  assert.deepEqual(events.map((entry) => entry.data.sequence_number), events.map((_, index) => index));
  assert.equal(events.filter((entry) => entry.event === "response.completed").length, 1);
  assert.equal(types.includes("message_start"), false, "no raw Anthropic event names leak");

  const created = events[0].data.response;
  assert.equal(created.id, "msg_stream");
  assert.equal(created.status, "in_progress");
  const itemAdded = events[2].data.item;
  assert.equal(itemAdded.type, "message");
  assert.equal(events[3].data.item_id, itemAdded.id, "content_part refers to the same item id");
  assert.equal(events[4].data.delta + events[5].data.delta, "Hello");
  const completed = events[9].data.response;
  assert.equal(completed.status, "completed");
  assert.equal(completed.output[0].id, itemAdded.id);
  assert.equal(completed.output[0].content[0].text, "Hello");
  assert.equal(completed.usage.input_tokens, 9);
  assert.equal(completed.usage.output_tokens, 2);
  assert.equal(completed.usage.total_tokens, 11);
});

test("providerFetch: Responses path is a dialect fallback and explicit headers still win", async (t) => {
  const { fetch, calls } = await makePlugin(t, () =>
    jsonResponse(anthropicMessage({ content: [{ type: "text", text: "path answer" }] })),
  );
  // No Responses markers in the body: the endpoint path identifies the dialect.
  const res = await fetch(RESPONSES_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "fusion", stream: false }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(calls[0].dialect, "responses");
  assert.equal(calls[0].body.messages.length, 0);
  assert.equal(body.object, "response");
  assert.equal(body.output[0].content[0].text, "path answer");

  // An explicit anthropic header overrides the /responses path.
  const res2 = await fetch(RESPONSES_URL, {
    method: "POST",
    headers: { "content-type": "application/json", "x-fusion-dialect": "anthropic" },
    body: JSON.stringify({ model: "fusion", stream: false, messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(res2.status, 200);
  assert.equal(calls[1].dialect, "anthropic");
  const body2 = await res2.json();
  assert.equal(body2.type, "message");
  assert.equal(body2.content[0].text, "path answer");
});

test("providerFetch: Responses errors use the Responses envelope and hide internal details", async (t) => {
  const { plugin, fetch } = await makePlugin(t, () => {
    throw new Error("secret sqlite failure at C:\\secret-data\\gateway-fusion.db");
  });

  // Malformed JSON on the /responses path (detected before the body parses).
  const bad = await fetch(RESPONSES_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{not json",
  });
  assert.equal(bad.status, 400);
  const badBody = await bad.json();
  assert.equal(badBody.type, undefined);
  assert.equal(badBody.error.type, "invalid_request_error");
  assert.equal(badBody.error.param, null);
  assert.equal(badBody.error.code, null);
  assert.match(badBody.error.message, /JSON/);

  // An engine failure becomes a generic 500 in the caller's dialect.
  const failed = await fetch(RESPONSES_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "fusion", stream: false, input: "boom" }),
  });
  assert.equal(failed.status, 500);
  const failedText = await failed.text();
  assert.equal(failedText.includes("secret sqlite"), false, "internal error text never reaches the client");
  const failedBody = JSON.parse(failedText);
  assert.equal(failedBody.error.message, "Weave 插件内部错误");
  assert.equal(failedBody.error.type, "api_error");
  assert.equal(failedBody.error.param, null);

  // Pre-aborted requests return 499 in the Responses error shape.
  const controller = new AbortController();
  controller.abort();
  const aborted = await fetch(RESPONSES_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "fusion", stream: false, input: "x" }),
    signal: controller.signal,
  });
  assert.equal(aborted.status, 499);
  const abortedBody = await aborted.json();
  assert.equal(abortedBody.error.message, "请求已中止");

  // After dispose the provider surface rejects with a 503 Responses envelope.
  await plugin.dispose();
  const disposed = await fetch(RESPONSES_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "fusion", stream: false, input: "x" }),
  });
  assert.equal(disposed.status, 503);
  const disposedBody = await disposed.json();
  assert.equal(disposedBody.error.type, "api_error");
  assert.match(disposedBody.error.message, /正在关闭/);
});
