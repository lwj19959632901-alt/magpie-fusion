// scripts/verify-lead-context-aging.mjs — Stage 3 real-stack check (one call).
//
// Builds a long Lead transcript whose size is over a small aging budget
// (leadContextBudgetBytes=8192), with the newest tool_result carrying a secret
// marker, and asks the Lead for that marker. The older results are elided on
// the wire, the recent ones are not; a correct answer proves the elision did
// not touch the current working set. Usage is printed for the record.
//
// Run: node scripts/verify-lead-context-aging.mjs [provider/model]
// Default lead: opendesign/deepseek-v4.1-flash (a subscription lane, not a
// metered API). The local Magpie gateway must be up on 127.0.0.1:3425.
import assert from "node:assert/strict";

import { createFusionEngine } from "../gateway/plugin/engine.mjs";
import { createGatewayStore } from "../gateway/store.mjs";
import { loadPrompts } from "../gateway/prompts.mjs";

const MODEL = process.argv[2] ?? process.env.FUSION_VERIFY_MODEL ?? "opendesign/deepseek-v4.1-flash";
const BUDGET_BYTES = 8_192;
const SECRET = "蓝鲸-7411";
const OLD_RESULTS = 8;
const RECENT_RESULTS = 12;

const messages = [{ role: "user", content: [{ type: "text", text: "开始长任务，后面我会问最近一条工具结果里的细节。" }] }];
const total = OLD_RESULTS + RECENT_RESULTS;
for (let index = 0; index < total; index += 1) {
  messages.push({
    role: "assistant",
    content: [{ type: "tool_use", id: `toolu_verify_${index}`, name: "Read", input: { file_path: `notes/${index}.md` } }],
  });
  const paper = index < OLD_RESULTS ? "旧" : "新";
  const body = index === total - 1 ? `第 ${index} 条标记：暗号是 ${SECRET}。` : `${paper}工具输出 ${index}：${"占位正文".repeat(index < OLD_RESULTS ? 900 : 12)}`;
  messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_verify_${index}`, content: body }] });
}
messages.push({ role: "user", content: [{ type: "text", text: "最近一条工具结果里的暗号是什么？只回答暗号本身。" }] });

const historyBytes = Buffer.byteLength(JSON.stringify(messages));
assert.ok(historyBytes > BUDGET_BYTES * 2, `the fixture must be well over the budget (got ${historyBytes})`);

const store = createGatewayStore({ file: ":memory:" });
const lines = [];
const engine = createFusionEngine({
  leadModel: MODEL,
  workerModel: MODEL,
  store,
  prompts: loadPrompts(),
  config: { leadContextBudgetBytes: BUDGET_BYTES },
  log: (line) => lines.push(String(line)),
});

try {
  const response = await engine.respond({
    body: { model: "auto", stream: false, messages, tools: [] },
    sessionKey: `verify-lead-context-aging-${Date.now()}`,
  });
  assert.equal(response.status, 200, "the turn must answer 200");
  const message = await response.json();
  const text = (Array.isArray(message.content) ? message.content : [])
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
  console.log(`model: ${MODEL}`);
  console.log(`history: ${historyBytes} bytes (${total} tool results), budget: ${BUDGET_BYTES} bytes`);
  for (const line of lines.filter((entry) => entry.startsWith("lead context elided:"))) console.log(`log: ${line}`);
  console.log(`answer: ${text.trim()}`);
  const usage = message.usage ?? {};
  console.log(
    `usage: input_tokens=${usage.input_tokens ?? "n/a"} cache_read_input_tokens=${usage.cache_read_input_tokens ?? "n/a"} ` +
      `cache_creation_input_tokens=${usage.cache_creation_input_tokens ?? "n/a"} output_tokens=${usage.output_tokens ?? "n/a"}`,
  );
  assert.match(text, new RegExp(SECRET), `the answer must contain the recent result's marker (got: ${text})`);
  console.log("PASS: 200 and the recent tool_result's marker survived the elision");
} finally {
  engine.close();
}
