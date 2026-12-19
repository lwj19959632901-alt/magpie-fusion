// Lead context aging (Stage 3) wire check: the SIZE of the actual HTTP request
// body the gateway sends, measured against a local node:http stub through the
// real llm.mjs transport (global fetch -> callMessages), with the aging switch
// off (budget 0) and on (budget 8192). This is the metric the real-provider
// usage fields cannot give directly: input_tokens excludes cache reads, so a
// smaller wire body with a large cache hit can look "bigger" in usage.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { createCoordinator } from "../gateway/coordinator.mjs";
import { createGatewayStore } from "../gateway/store.mjs";
import { loadPrompts } from "../gateway/prompts.mjs";

const CLIENT_TOOLS = [{ name: "Read", description: "read a file", input_schema: { type: "object", properties: { file_path: { type: "string" } } } }];

function fakeRes() {
  return {
    headersSent: false,
    destroyed: false,
    writableEnded: false,
    writeHead() {
      this.headersSent = true;
    },
    write() {
      return true;
    },
    end() {
      this.writableEnded = true;
    },
  };
}

/** ~42 KB of history: 20 Read round trips + a trailing user text. */
function longHistory() {
  const messages = [{ role: "user", content: [{ type: "text", text: "开始长任务" }] }];
  for (let index = 0; index < 20; index += 1) {
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: `toolu_wire_${index}`, name: "Read", input: { file_path: `f${index}.mjs` } }] });
    messages.push({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: `toolu_wire_${index}`, content: `result ${index}: ${"x".repeat(2000)}` }],
    });
  }
  messages.push({ role: "user", content: [{ type: "text", text: "请继续" }] });
  return messages;
}

test("wire body shrinks with leadContextBudgetBytes=8192 vs 0 (real llm.mjs over a local stub)", async (t) => {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      seen.push({ bytes: raw.length, parsed: JSON.parse(raw.toString("utf8")) });
      const message = {
        id: "msg_stub",
        type: "message",
        role: "assistant",
        model: "stub-lead",
        content: [{ type: "text", text: "收到" }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      };
      const body = JSON.stringify(message);
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
      res.end(body);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();

  const history = longHistory();
  const runTurn = async (budget, sessionKey) => {
    const store = createGatewayStore({ file: ":memory:" });
    const coordinator = createCoordinator({
      store,
      leadRoute: { providerId: "stub", modelId: "stub-lead", baseUrl: `http://127.0.0.1:${port}`, apiKey: "stub-key" },
      prompts: loadPrompts(),
      config: { leadContextBudgetBytes: budget },
      log: () => {},
    });
    try {
      const turn = await coordinator.handleTurn({
        parsed: { model: "auto", stream: false, messages: history, tools: CLIENT_TOOLS },
        res: fakeRes(),
        sessionKey,
      });
      assert.equal(turn.status, 200);
    } finally {
      coordinator.close();
      store.close();
    }
  };

  await runTurn(0, "wire-off");
  await runTurn(8192, "wire-on");
  assert.equal(seen.length, 2, "one HTTP request per turn");

  const [off, on] = seen;
  assert.ok(on.bytes < off.bytes, `budget 8192 must shrink the wire body (${on.bytes} < ${off.bytes})`);
  t.diagnostic(`wire body: budget 0 = ${off.bytes} bytes; budget 8192 = ${on.bytes} bytes (-${off.bytes - on.bytes} bytes)`);

  // The elided request is still a valid anthropic-messages body: every
  // tool_use id still has exactly one tool_result, contents are strings.
  const useIds = on.parsed.messages.flatMap((message) =>
    Array.isArray(message.content) ? message.content.filter((block) => block.type === "tool_use").map((block) => block.id) : [],
  );
  const resultIds = on.parsed.messages.flatMap((message) =>
    Array.isArray(message.content) ? message.content.filter((block) => block.type === "tool_result").map((block) => block.tool_use_id) : [],
  );
  assert.deepEqual(resultIds, useIds);
  const elidedBlocks = on.parsed.messages
    .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
    .filter((block) => block.type === "tool_result" && String(block.content).startsWith("[已省略的历史工具输出："));
  assert.equal(elidedBlocks.length, 8, "20 results - keepRecent 12 = the eight oldest are elided");
  assert.equal(off.parsed.messages.length, on.parsed.messages.length, "no message was dropped");
});
