// gateway primitives (0.14 §A4 + 0.15 shared base): verification report
// normalization, generic worker loop kit (custom submit/internal handlers/
// requireToolCallBeforeSubmit), and the 9-key prompt loader.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import {
  SUBMIT_TOOL,
  VERIFICATION_CHECK_STATUSES,
  VERIFICATION_SUBMIT_TOOL,
  createWorkerLoop,
  normalizeVerificationReport,
  normalizeWorkerReport,
} from "../gateway/worker.mjs";
import { loadPrompts, promptsDir, sha256Hex } from "../gateway/prompts.mjs";

const WORKER_ROUTE = { providerId: "p-worker", modelId: "worker-model", baseUrl: "http://127.0.0.1:3/v1", apiKey: "k" };

function toolUse(name, input, id) {
  return { type: "tool_use", id, name, input };
}

function llmResponse(toolUses, text = "") {
  return {
    content: [...(text ? [{ type: "text", text }] : []), ...toolUses],
    text,
    toolUses,
    usage: { input_tokens: 1, output_tokens: 1 },
    durationMs: 1,
  };
}

function makeLoop(responses, extra = {}) {
  const calls = [];
  const records = [];
  const queue = [...responses];
  const loop = createWorkerLoop({
    route: WORKER_ROUTE,
    system: "prompt",
    tools: [],
    maxTokens: 100,
    retryDelayMs: 0,
    callLlm: async (request) => {
      calls.push(structuredClone({ system: request.system, messages: request.messages, tools: request.tools }));
      const next = queue.shift();
      if (!next) throw new Error("script exhausted");
      if (next instanceof Error) throw next;
      return next;
    },
    onCall: (entry) => records.push(entry),
    ...extra,
  });
  loop.start("brief");
  return { loop, calls, records };
}

function lastUserResults(call) {
  const messages = call.messages;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === "user" && Array.isArray(message.content)) {
      const results = message.content.filter((block) => block.type === "tool_result");
      if (results.length) return results;
    }
  }
  return [];
}

// ---- verification report normalization -------------------------------------

const FROZEN = [
  { id: "check-1", command: "node --test test/a.test.mjs", description: "unit" },
  { id: "check-2", command: "node --test test/b.test.mjs", description: "more" },
];

function expectInvalid(input, checks, expectedDetails = {}) {
  let err = null;
  try {
    normalizeVerificationReport(input, checks);
  } catch (caught) {
    err = caught;
  }
  assert.ok(err, "expected normalizeVerificationReport to throw");
  assert.equal(err.code, "verification_report_invalid");
  for (const [key, value] of Object.entries(expectedDetails)) {
    assert.deepEqual(err.details?.[key], value, `details.${key}`);
  }
  return err;
}

test("verification constants are exported and frozen", () => {
  assert.equal(VERIFICATION_SUBMIT_TOOL, "fusion_submit_verification");
  assert.deepEqual([...VERIFICATION_CHECK_STATUSES], ["passed", "failed", "error", "skipped"]);
  assert.equal(Object.isFrozen(VERIFICATION_CHECK_STATUSES), true);
});

test("normalizeVerificationReport: returns frozen check order, trims summaries, optional exitCode", () => {
  const out = normalizeVerificationReport(
    {
      summary: "  全部验收完成  ",
      checks: [
        { id: "check-2", status: "failed", exitCode: 1, summary: "  断言失败  " },
        { id: "check-1", status: "passed", exitCode: 0, summary: "ok" },
      ],
    },
    FROZEN,
  );
  assert.deepEqual(out, {
    summary: "全部验收完成",
    checks: [
      { id: "check-1", status: "passed", exitCode: 0, summary: "ok" },
      { id: "check-2", status: "failed", exitCode: 1, summary: "断言失败" },
    ],
  });

  // exitCode omitted/null -> null; passed/skipped may omit summary; error needs one.
  const sparse = normalizeVerificationReport(
    {
      summary: "ok",
      checks: [
        { id: "check-1", status: "passed" },
        { id: "check-2", status: "skipped", exitCode: null, summary: "" },
      ],
    },
    FROZEN,
  );
  assert.deepEqual(sparse.checks[0], { id: "check-1", status: "passed", exitCode: null, summary: "" });
  assert.deepEqual(sparse.checks[1], { id: "check-2", status: "skipped", exitCode: null, summary: "" });

  const errCheck = normalizeVerificationReport(
    { summary: "x", checks: [{ id: "check-1", status: "error", summary: "denied by client" }] },
    [{ id: "check-1" }],
  );
  assert.deepEqual(errCheck.checks, [{ id: "check-1", status: "error", exitCode: null, summary: "denied by client" }]);

  // No frozen checks: empty checks array is valid.
  assert.deepEqual(normalizeVerificationReport({ summary: "none", checks: [] }, []), { summary: "none", checks: [] });
});

test("normalizeVerificationReport: rejects bad shape, summary and checks array", () => {
  expectInvalid(null, FROZEN);
  expectInvalid("nope", FROZEN);
  expectInvalid({ summary: "x", checks: "nope" }, FROZEN, { missing: ["check-1", "check-2"] });

  expectInvalid({ checks: [] }, FROZEN, { badSummary: [{ field: "summary", length: 0 }] });
  expectInvalid({ summary: "   ", checks: [] }, FROZEN, { badSummary: [{ field: "summary", length: 0 }] });
  expectInvalid({ summary: "a".repeat(2001), checks: [] }, FROZEN, {
    badSummary: [{ field: "summary", length: 2001 }],
  });
  const tooLong = normalizeVerificationReport({ summary: "a".repeat(2000), checks: [] }, []);
  assert.equal(tooLong.summary.length, 2000);
});

test("normalizeVerificationReport: rejects missing/unknown/duplicate ids and bad status/summary/exitCode", () => {
  expectInvalid({ summary: "x", checks: [{ id: "check-1", status: "passed" }] }, FROZEN, { missing: ["check-2"] });
  expectInvalid(
    { summary: "x", checks: [{ id: "check-9", status: "passed" }] },
    FROZEN,
    { missing: ["check-1", "check-2"], unknown: ["check-9"] },
  );
  expectInvalid(
    {
      summary: "x",
      checks: [
        { id: "check-1", status: "passed" },
        { id: "check-1", status: "passed" },
        { id: "check-2", status: "passed" },
      ],
    },
    FROZEN,
    { duplicate: ["check-1"] },
  );
  expectInvalid(
    {
      summary: "x",
      checks: [
        { id: "check-1", status: "ok" },
        { id: "check-2", status: "passed" },
      ],
    },
    FROZEN,
    { badStatus: [{ id: "check-1", status: "ok" }] },
  );
  // failed / error require a non-empty per-check summary.
  expectInvalid(
    {
      summary: "x",
      checks: [
        { id: "check-1", status: "failed" },
        { id: "check-2", status: "error", summary: "  " },
      ],
    },
    FROZEN,
    {
      badSummary: [
        { id: "check-1", length: 0 },
        { id: "check-2", length: 0 },
      ],
    },
  );
  expectInvalid(
    {
      summary: "x",
      checks: [
        { id: "check-1", status: "passed", summary: "b".repeat(2001) },
        { id: "check-2", status: "passed", summary: 123 },
      ],
    },
    FROZEN,
    {
      badSummary: [
        { id: "check-1", length: 2001 },
        { id: "check-2", length: 0 },
      ],
    },
  );
  expectInvalid(
    {
      summary: "x",
      checks: [
        { id: "check-1", status: "passed", exitCode: 1.5 },
        { id: "check-2", status: "passed", exitCode: "0" },
      ],
    },
    FROZEN,
    {
      badExitCode: [
        { id: "check-1", exitCode: 1.5 },
        { id: "check-2", exitCode: "0" },
      ],
    },
  );
  // Several categories can be reported in one rejection.
  const combined = expectInvalid(
    {
      summary: "x",
      checks: [
        { id: "check-1", status: "weird" },
        { id: "check-1", status: "weird" },
        { id: "check-3", status: "passed" },
        { id: "check-2", status: "failed" },
      ],
    },
    FROZEN,
  );
  assert.deepEqual(combined.details.duplicate, ["check-1"]);
  assert.deepEqual(combined.details.unknown, ["check-3"]);
  assert.deepEqual(combined.details.badStatus, [{ id: "check-1", status: "weird" }]);
  assert.deepEqual(combined.details.badSummary, [{ id: "check-2", length: 0 }]);
});

// ---- worker loop kit --------------------------------------------------------

test("worker loop defaults: fusion_submit_result validation and rejection message unchanged", async () => {
  const { loop, calls } = makeLoop(
    [
      llmResponse([toolUse(SUBMIT_TOOL, { status: "nope", summary: "x" }, "s1")]),
      llmResponse([toolUse(SUBMIT_TOOL, { status: "nope", summary: "x" }, "s2")]),
      llmResponse([toolUse(SUBMIT_TOOL, { status: "nope", summary: "x" }, "s3")]),
    ],
    { tools: [{ name: SUBMIT_TOOL }] },
  );
  const outcome = await loop.step();
  assert.equal(outcome.kind, "error");
  assert.equal(calls.length, 3);
  const rejected = lastUserResults(calls[1])[0];
  assert.equal(rejected.is_error, true);
  assert.match(rejected.content, /^您的 fusion_submit_result 被拒绝：/);
  // info() keeps every historical key.
  const info = loop.info();
  for (const key of ["steps", "maxSteps", "messages", "aborted", "finished", "route", "tools", "submitTool", "toolCalls"]) {
    assert.ok(key in info, `info() missing ${key}`);
  }
  assert.equal(info.submitTool, SUBMIT_TOOL);
  assert.equal(info.toolCalls, 0);
});

test("worker loop: custom submitTool + normalizeSubmit + generic rejection message", async () => {
  const { loop, calls } = makeLoop(
    [
      llmResponse([toolUse("custom_submit", { value: -1 }, "c1")]),
      llmResponse([toolUse("custom_submit", { value: 7 }, "c2")]),
    ],
    {
      tools: [{ name: "custom_submit" }],
      submitTool: "custom_submit",
      normalizeSubmit: (input) => {
        if (!(input?.value > 0)) {
          const err = new Error("value must be positive");
          err.code = "custom_invalid";
          throw err;
        }
        return { doubled: input.value * 2 };
      },
    },
  );
  const outcome = await loop.step();
  assert.equal(outcome.kind, "report");
  assert.deepEqual(outcome.report, { doubled: 14 });
  assert.equal(calls.length, 2);
  const rejected = lastUserResults(calls[1])[0];
  assert.equal(rejected.is_error, true);
  assert.match(rejected.content, /^您的 custom_submit 被拒绝：value must be positive/);
  assert.equal(loop.info().submitTool, "custom_submit");
});

test("worker loop: internalToolHandlers are answered in-process (sync, async, string, object)", async () => {
  const seen = [];
  const { loop, calls } = makeLoop(
    [
      llmResponse([toolUse("board_post", { text: "hello" }, "p1")]),
      llmResponse([toolUse("board_note", { text: "note" }, "p2")]),
      llmResponse([toolUse("Read", { path: "a.txt" }, "r1")]),
    ],
    {
      tools: [{ name: "Read" }, { name: "board_post" }, { name: "board_note" }],
      internalToolHandlers: {
        board_post: async (input) => {
          seen.push(input);
          return { posted: true, text: input.text };
        },
        board_note: (input) => `noted:${input.text}`,
      },
    },
  );
  const outcome = await loop.step();
  assert.equal(outcome.kind, "tools");
  assert.deepEqual(outcome.calls.map((call) => call.name), ["Read"]);
  assert.equal(outcome.calls[0].workerToolUseId, "r1");
  assert.equal(calls.length, 3);
  assert.deepEqual(seen, [{ text: "hello" }]);
  const firstResult = lastUserResults(calls[1])[0];
  assert.deepEqual(JSON.parse(firstResult.content), { posted: true, text: "hello" });
  assert.equal(firstResult.is_error, undefined);
  const secondResult = lastUserResults(calls[2])[0];
  assert.equal(secondResult.content, "noted:note");
  assert.equal(loop.info().toolCalls, 1, "only the emitted external call counts");
});

test("worker loop: a step mixing internal tools with external tools rejects the external calls exactly like read_state", async () => {
  const { loop, calls } = makeLoop(
    [
      llmResponse([toolUse("board_post", { text: "hi" }, "p1"), toolUse("Read", { path: "a.txt" }, "r1")]),
      llmResponse([toolUse("Read", { path: "b.txt" }, "r2")]),
    ],
    {
      tools: [{ name: "Read" }, { name: "board_post" }],
      internalToolHandlers: { board_post: () => ({ ok: true }) },
    },
  );
  const outcome = await loop.step();
  assert.equal(outcome.kind, "tools");
  assert.deepEqual(outcome.calls.map((call) => call.workerToolUseId), ["r2"]);
  assert.equal(calls.length, 2);
  const results = lastUserResults(calls[1]);
  assert.equal(results.length, 2);
  const internal = results.find((block) => block.tool_use_id === "p1");
  assert.deepEqual(JSON.parse(internal.content), { ok: true });
  assert.equal(internal.is_error, undefined);
  const external = results.find((block) => block.tool_use_id === "r1");
  assert.equal(external.is_error, true);
  assert.equal(external.content, "同一步里不要混用 board_post 和普通工具；请在下一步单独调用普通工具。");

  // Only read_state: the historical message stays byte-identical.
  const legacy = makeLoop(
    [
      llmResponse([toolUse("fusion_read_state", {}, "rs1"), toolUse("Read", { path: "a.txt" }, "r1")]),
      llmResponse([toolUse("Read", { path: "b.txt" }, "r2")]),
    ],
    { tools: [{ name: "Read" }], readState: () => ({ phase: "WORKER_RUNNING" }) },
  );
  const legacyOutcome = await legacy.loop.step();
  assert.equal(legacyOutcome.kind, "tools");
  const legacyResults = lastUserResults(legacy.calls[1]);
  assert.equal(
    legacyResults.find((block) => block.tool_use_id === "r1").content,
    "同一步里不要混用 fusion_read_state 和普通工具；请在下一步单独调用普通工具。",
  );
  assert.deepEqual(JSON.parse(legacyResults.find((block) => block.tool_use_id === "rs1").content), { phase: "WORKER_RUNNING" });
});

test("worker loop: a throwing internal handler yields an is_error tool_result and the loop continues", async () => {
  const { loop, calls } = makeLoop(
    [
      llmResponse([toolUse("board_post", { text: "x" }, "p1")]),
      llmResponse([toolUse("Read", { path: "a.txt" }, "r1")]),
    ],
    {
      tools: [{ name: "Read" }, { name: "board_post" }],
      internalToolHandlers: {
        board_post: () => {
          throw new Error("board offline");
        },
      },
    },
  );
  const outcome = await loop.step();
  assert.equal(outcome.kind, "tools");
  assert.equal(calls.length, 2);
  const result = lastUserResults(calls[1])[0];
  assert.equal(result.tool_use_id, "p1");
  assert.equal(result.is_error, true);
  assert.match(result.content, /board_post 执行失败：board offline/);
});

test("worker loop: requireToolCallBeforeSubmit rejects submits until an external tool call is emitted", async () => {
  const frozen = [{ id: "check-1" }];
  const validSubmit = { summary: "passed", checks: [{ id: "check-1", status: "passed", exitCode: 0, summary: "ok" }] };
  const { loop, calls } = makeLoop(
    [
      llmResponse([toolUse(VERIFICATION_SUBMIT_TOOL, validSubmit, "s1")]),
      llmResponse([toolUse("Bash", { command: "node --test test/a.test.mjs" }, "b1")]),
      llmResponse([toolUse(VERIFICATION_SUBMIT_TOOL, validSubmit, "s2")]),
    ],
    {
      tools: [{ name: "Bash" }, { name: VERIFICATION_SUBMIT_TOOL }],
      submitTool: VERIFICATION_SUBMIT_TOOL,
      normalizeSubmit: (input) => normalizeVerificationReport(input, frozen),
      requireToolCallBeforeSubmit: true,
    },
  );
  const outcome = await loop.step();
  // First step emits the shell tool call (not a report) after rejecting the early submit.
  assert.equal(outcome.kind, "tools");
  assert.deepEqual(outcome.calls.map((call) => call.name), ["Bash"]);
  // The first submit was rejected with a corrective message naming the tool and checks.
  const rejected = lastUserResults(calls[1])[0];
  assert.equal(rejected.tool_use_id, "s1");
  assert.equal(rejected.is_error, true);
  assert.match(rejected.content, /fusion_submit_verification/);
  assert.match(rejected.content, /checks/);

  loop.ingest([
    { type: "tool_result", tool_use_id: outcome.calls[0].workerToolUseId, content: "1 passing" },
  ]);
  const second = await loop.step();
  assert.equal(second.kind, "report");
  assert.equal(second.report.checks[0].status, "passed");
  assert.equal(calls.length, 3);

  // After the tool call, the second submit is accepted.
  const info = loop.info();
  assert.equal(info.toolCalls, 1);
  assert.equal(info.submitTool, VERIFICATION_SUBMIT_TOOL);
});

test("worker loop: requireToolCallBeforeSubmit exhausts the 2-retry allowance on repeated early submits", async () => {
  const validSubmit = { summary: "passed", checks: [{ id: "check-1", status: "passed" }] };
  const { loop, calls } = makeLoop(
    [
      llmResponse([toolUse(VERIFICATION_SUBMIT_TOOL, validSubmit, "s1")]),
      llmResponse([toolUse(VERIFICATION_SUBMIT_TOOL, validSubmit, "s2")]),
      llmResponse([toolUse(VERIFICATION_SUBMIT_TOOL, validSubmit, "s3")]),
    ],
    {
      tools: [{ name: VERIFICATION_SUBMIT_TOOL }],
      submitTool: VERIFICATION_SUBMIT_TOOL,
      normalizeSubmit: (input) => normalizeVerificationReport(input, [{ id: "check-1" }]),
      requireToolCallBeforeSubmit: true,
    },
  );
  const outcome = await loop.step();
  assert.equal(outcome.kind, "error");
  assert.equal(outcome.error.code, "submit_requires_tool_call");
  assert.equal(calls.length, 3);
});

test("worker loop: requireToolCallBeforeSubmit ignores internal tool calls (they are not external)", async () => {
  const validSubmit = { summary: "passed", checks: [{ id: "check-1", status: "passed" }] };
  const { loop, calls } = makeLoop(
    [
      llmResponse([toolUse("notify", { text: "hi" }, "n1")]),
      llmResponse([toolUse(VERIFICATION_SUBMIT_TOOL, validSubmit, "s1")]),
      llmResponse([toolUse("Bash", { command: "true" }, "b1")]),
    ],
    {
      tools: [{ name: "Bash" }, { name: "notify" }, { name: VERIFICATION_SUBMIT_TOOL }],
      internalToolHandlers: { notify: () => "ok" },
      submitTool: VERIFICATION_SUBMIT_TOOL,
      normalizeSubmit: (input) => normalizeVerificationReport(input, [{ id: "check-1" }]),
      requireToolCallBeforeSubmit: true,
    },
  );
  const outcome = await loop.step();
  assert.equal(outcome.kind, "tools", "submit was rejected after only an internal tool call");
  assert.equal(calls.length, 3);
  const rejected = lastUserResults(calls[2]).find((block) => block.tool_use_id === "s1");
  assert.equal(rejected.is_error, true);
  assert.match(rejected.content, /fusion_submit_verification 被拒绝/);
  assert.equal(loop.info().toolCalls, 1);
});

test("worker loop: default behavior allows an immediate submit with zero tool calls", async () => {
  const { loop, calls } = makeLoop([llmResponse([toolUse(SUBMIT_TOOL, { status: "completed", summary: "done" }, "s1")])], {
    tools: [{ name: SUBMIT_TOOL }],
  });
  const outcome = await loop.step();
  assert.equal(outcome.kind, "report");
  assert.deepEqual(outcome.report, normalizeWorkerReport({ status: "completed", summary: "done" }));
  assert.equal(calls.length, 1);
});

test("worker loop: an invalid submit answers every tool_use in the same assistant message", async () => {
  const { loop, calls } = makeLoop(
    [
      llmResponse([
        toolUse(SUBMIT_TOOL, { status: "bad", summary: "x" }, "s1"),
        toolUse("Read", { path: "a" }, "r1"),
      ]),
      llmResponse([toolUse(SUBMIT_TOOL, { status: "completed", summary: "done" }, "s2")]),
    ],
    { tools: [{ name: "Read" }, { name: SUBMIT_TOOL }] },
  );
  const outcome = await loop.step();
  assert.equal(outcome.kind, "report");
  const results = lastUserResults(calls[1]);
  assert.deepEqual(results.map((block) => block.tool_use_id), ["s1", "r1"]);
  assert.equal(results.every((block) => block.is_error === true), true);
  assert.match(results[0].content, /^您的 fusion_submit_result 被拒绝：/);
  assert.match(results[1].content, /其余工具调用未执行/);
});

// ---- prompt loader (9 keys) --------------------------------------------------

test("prompt loader: exposes all nine prompt texts, digests and files", () => {
  const prompts = loadPrompts();
  const expected = [
    "advisor",
    "advisorMain",
    "compact",
    "lead",
    "swarmCoordinator",
    "swarmVerifier",
    "swarmWorker",
    "verifier",
    "worker",
  ];
  assert.deepEqual(Object.keys(prompts.digests).sort(), expected);
  assert.deepEqual(Object.keys(prompts).filter((key) => !["digests", "files", "dir"].includes(key)).sort(), expected);
  assert.deepEqual(Object.keys(prompts.files).sort(), expected);
  // Top-level spread keeps historical access (`prompts.lead`, `prompts.worker`, ...).
  for (const role of expected) {
    assert.equal(typeof prompts[role], "string");
    assert.ok(prompts[role].trim().length > 0);
    assert.match(prompts.digests[role], /^[0-9a-f]{64}$/);
    assert.equal(prompts.digests[role], sha256Hex(prompts[role]));
    assert.equal(prompts.files[role], path.join(promptsDir(), path.basename(prompts.files[role])));
  }
});

test("prompt loader: prompt files carry the key role contracts", () => {
  const prompts = loadPrompts();
  assert.match(prompts.verifier, /fusion_submit_verification/);
  assert.match(prompts.verifier, /passed/);
  assert.match(prompts.verifier, /skipped/);
  assert.match(prompts.lead, /verificationReport/);
  assert.match(prompts.lead, /verificationOverride/);
  assert.match(prompts.lead, /verified/);
  assert.match(prompts.worker, /独立/);
  assert.match(prompts.advisor, /NO_CONCERNS/);
  assert.match(prompts.advisor, /提示注入/);
  assert.match(prompts.advisor, /需求核对/);
  assert.match(prompts.advisorMain, /fusion_consult_advisor/);
  assert.match(prompts.advisorMain, /动手前/);
  assert.match(prompts.swarmCoordinator, /swarm_spawn/);
  assert.match(prompts.swarmCoordinator, /swarm_wait/);
  assert.match(prompts.swarmCoordinator, /swarm_finish/);
  assert.match(prompts.swarmWorker, /fusion_submit_result/);
  assert.match(prompts.swarmWorker, /swarm_post/);
  assert.match(prompts.swarmVerifier, /fusion_submit_verification/);
  assert.match(prompts.swarmVerifier, /needs_human/);
});
