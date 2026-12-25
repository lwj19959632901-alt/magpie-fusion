// gateway/swarm.mjs tests: the Swarm workflow (CONTRACT §2): spawn validation,
// wave scheduling, public board, path gate, independent verifier batch,
// bounded rework, finish gates, resume routing, aborts and read models.
// Everything runs against the real SQLite store (:memory:) and a scripted
// provider layer — no HTTP, no child processes.
import test from "node:test";
import assert from "node:assert/strict";

import {
  createSwarmCoordinator,
  normalizeBatchVerificationReport,
  normalizeSwarmOptions,
  isShellTool,
  selfRouteProblem,
  SWARM_COORDINATOR_TOOLS,
  SWARM_TOOL_NAMES,
  SWARM_VERIFY_SUBMIT_TOOL,
  SWARM_WORKER_REASONS,
  verifierToolsFor,
} from "../gateway/swarm.mjs";
import { GATEWAY_SCHEMA_VERSION, createGatewayStore, reduceAll } from "../gateway/store.mjs";
import { loadPrompts } from "../gateway/prompts.mjs";
import { toolResultElisionPlaceholder } from "../gateway/context-budget.mjs";
import { swarmError } from "../src/paths.mjs";

// ---- fixtures -------------------------------------------------------------

const CLIENT_TOOLS = [
  { name: "Read", description: "read a file", input_schema: { type: "object", properties: { path: { type: "string" } } } },
  { name: "Grep", description: "search", input_schema: { type: "object", properties: {} } },
  { name: "Edit", description: "edit a file", input_schema: { type: "object", properties: {} } },
  { name: "Write", description: "write a file", input_schema: { type: "object", properties: {} } },
  { name: "Bash", description: "run a command", input_schema: { type: "object", properties: {} } },
  { name: "MultiEdit", description: "edit many", input_schema: { type: "object", properties: {} } },
  { name: "StrReplace", description: "replace", input_schema: { type: "object", properties: {} } },
];

const NO_SHELL_TOOLS = CLIENT_TOOLS.filter((tool) => tool.name !== "Bash");

const LEAD_ROUTE = { providerId: "p-lead", modelId: "lead-model", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k" };
const WORKER_ROUTE = { providerId: "p-worker", modelId: "worker-model", baseUrl: "http://127.0.0.1:2/v1", apiKey: "k" };
const VERIFIER_ROUTE = { providerId: "p-verifier", modelId: "verifier-model", baseUrl: "http://127.0.0.1:3/v1", apiKey: "k" };

const DEFAULT_MODEL_TOOL_NAMES = [
  "Read",
  "Grep",
  "Edit",
  "Write",
  "Bash",
  "MultiEdit",
  "StrReplace",
  "swarm_submit_result",
  "swarm_post",
  "swarm_read",
  "swarm_read_state",
];

function fakeRes() {
  return {
    headersSent: false,
    destroyed: false,
    writableEnded: false,
    status: null,
    headers: null,
    chunks: [],
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
      this.headersSent = true;
    },
    write(chunk) {
      this.chunks.push(String(chunk));
      return true;
    },
    end(chunk) {
      if (chunk !== undefined) this.chunks.push(String(chunk));
      this.writableEnded = true;
    },
    get body() {
      return this.chunks.join("");
    },
  };
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/**
 * Build a swarm coordinator wired to an in-memory store and a scripted
 * provider layer. `handler(entry, request, calls)` returns the llm.mjs
 * aggregated shape `{content, text, toolUses, usage, durationMs}`.
 */
function makeHarness({ workflowOptions = {}, handler, leadRoutes, resolveRoute, extra = {} } = {}) {
  const store = createGatewayStore({ file: ":memory:" });
  const prompts = loadPrompts();
  const calls = [];
  const callLlm = async (request) => {
    const route = request.route ?? {};
    const role =
      route.modelId === LEAD_ROUTE.modelId
        ? "lead"
        : route.modelId === VERIFIER_ROUTE.modelId
          ? "verifier"
          : route.modelId === WORKER_ROUTE.modelId
            ? "worker"
            : "custom";
    const entry = {
      route,
      role,
      system: request.system ?? "",
      messages: request.messages ? cloneJson(request.messages) : [],
      tools: (request.tools ?? []).map((tool) => tool.name),
      signal: request.signal,
      maxTokens: request.maxTokens,
    };
    calls.push(entry);
    return handler(entry, request, calls);
  };
  const coordinator = createSwarmCoordinator({
    store,
    prompts,
    callLlm,
    leadRoute: LEAD_ROUTE,
    ...(leadRoutes ? { leadRoutes } : {}),
    workerRoute: WORKER_ROUTE,
    verifierRoute: VERIFIER_ROUTE,
    workflowOptions,
    resolveRoute,
    ...extra,
  });
  return { coordinator, store, prompts, calls };
}

function reply(...blocks) {
  const content = blocks.map((block) => (typeof block === "string" ? { type: "text", text: block } : block));
  const toolUses = content.filter((block) => block.type === "tool_use");
  return {
    content,
    text: content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join(""),
    toolUses,
    usage: { input_tokens: 10, output_tokens: 5 },
    durationMs: 1,
  };
}

const tu = (name, input, id) => ({ type: "tool_use", id, name, input });
const tr = (toolUseId, content, isError = false) => ({
  type: "tool_result",
  tool_use_id: toolUseId,
  content,
  ...(isError ? { is_error: true } : {}),
});

function toolUseBlocks(turn) {
  const content = turn.assistant?.content ?? [];
  return content.filter((block) => block?.type === "tool_use");
}

function toolResultBlocksOf(entry) {
  const messages = entry.messages ?? [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "user") continue;
    if (typeof message.content === "string") return [];
    return (message.content ?? []).filter((block) => block?.type === "tool_result");
  }
  return [];
}

function briefOf(entry) {
  const first = entry.messages?.[0];
  if (!first) return "";
  if (typeof first.content === "string") return first.content;
  if (Array.isArray(first.content)) {
    return first.content
      .filter((block) => block?.type === "text")
      .map((block) => block.text)
      .join("\n");
  }
  return "";
}

function workerNameOf(entry) {
  const match = /你是 Swarm worker "([^"]+)"/.exec(briefOf(entry));
  return match ? match[1] : "";
}

function resultMap(results) {
  return new Map(results.map((block) => [block.tool_use_id, block]));
}

async function sendTurn(harness, { messages, tools = CLIENT_TOOLS, sessionKey = "sess-swarm", stream = false, signal } = {}) {
  const sink = fakeRes();
  const result = await harness.coordinator.handleTurn({
    parsed: { model: "client-model", messages, tools, stream, max_tokens: 4096 },
    sink,
    sessionKey,
    signal,
  });
  const body = sink.chunks.join("");
  let json = null;
  try {
    json = JSON.parse(body);
  } catch {
    // SSE body (not used by these tests) or empty response on abort.
  }
  const assistant = json && json.type === "message" ? { role: "assistant", content: json.content } : null;
  return { sink, result, body, json, assistant };
}

function withResume(messages, turn, results) {
  return [...messages, turn.assistant, { role: "user", content: results }];
}

function briefFor(name, extra = {}) {
  return { name, goal: `完成 ${name}`, brief: `只处理 ${name} 的范围`, ...extra };
}

function pendingCount(coordinator) {
  return coordinator.bridge.stats().total;
}

// ---- exports / options / helpers -----------------------------------------

test("exports: tool names, coordinator tools and option normalization match the contract", () => {
  assert.deepEqual(SWARM_TOOL_NAMES, [
    "swarm_spawn",
    "swarm_wait",
    "swarm_post",
    "swarm_read",
    "swarm_verify",
    "swarm_finish",
    "swarm_read_state",
  ]);
  assert.equal(SWARM_VERIFY_SUBMIT_TOOL, "swarm_submit_verification");
  assert.deepEqual(
    SWARM_COORDINATOR_TOOLS.map((tool) => tool.name),
    [...SWARM_TOOL_NAMES],
  );
  assert.deepEqual(normalizeSwarmOptions(), {
    maxWorkers: 3,
    verifierMode: "auto",
    verifierModel: "",
    maxWorkerSteps: 60,
    maxReverify: 2,
    maxReworkRounds: 3,
    maxCoordinatorSteps: 64,
    workerMaxTokens: null,
    verifierMaxTokens: null,
  });
  assert.deepEqual(
    normalizeSwarmOptions({
      maxWorkers: 99,
      verifierMode: "odd",
      verifierModel: "  provider/model-x ",
      maxWorkerSteps: 0,
      maxReverify: 99,
      maxReworkRounds: -3,
      maxCoordinatorSteps: 500,
      workerMaxTokens: 100,
      verifierMaxTokens: 99_999,
    }),
    {
      maxWorkers: 4,
      verifierMode: "auto",
      verifierModel: "provider/model-x",
      maxWorkerSteps: 1,
      maxReverify: 5,
      maxReworkRounds: 0,
      maxCoordinatorSteps: 200,
      workerMaxTokens: 256,
      verifierMaxTokens: 65_536,
    },
  );
  assert.equal(normalizeSwarmOptions({ verifierMode: "off", maxWorkers: 1 }).verifierMode, "off");
  assert.equal(normalizeSwarmOptions({ verifierMode: "off", maxWorkers: 1 }).maxWorkers, 1);
  assert.equal(normalizeSwarmOptions(null).maxWorkers, 3);
});

test("tools helpers: verifierToolsFor keeps only shell tools within the ceiling; selfRouteProblem rejects fusion", () => {
  assert.deepEqual(
    verifierToolsFor(CLIENT_TOOLS, null).map((tool) => tool.name),
    ["Bash"],
  );
  assert.deepEqual(
    verifierToolsFor(
      [
        { name: "Bash", input_schema: {} },
        { name: "Edit", input_schema: {} },
        { name: "run_command", input_schema: {} },
        { name: "swarm_post", input_schema: {} },
        { name: "Read", input_schema: {} },
        { name: "mcp__shell__exec", input_schema: {} },
      ],
      null,
    ).map((tool) => tool.name),
    ["Bash", "run_command", "mcp__shell__exec"],
  );
  assert.deepEqual(
    verifierToolsFor(CLIENT_TOOLS, ["Read", "Bash"]).map((tool) => tool.name),
    ["Bash"],
  );
  assert.equal(isShellTool("Bash"), true);
  assert.equal(isShellTool("Edit"), false);
  assert.equal(isShellTool("Write"), false);
  assert.equal(isShellTool("Read"), false);
  assert.ok(selfRouteProblem({ providerId: "swarm", modelId: "swarm/x" }));
  assert.ok(selfRouteProblem({ providerId: "magpie", modelId: "swarm/worker" }));
  assert.ok(selfRouteProblem({ providerId: "weave", modelId: "weave/x" }), "legacy weave provider id stays refused");
  assert.ok(selfRouteProblem({ providerId: "magpie", modelId: "weave/worker" }));
  assert.ok(selfRouteProblem({ providerId: "fusion", modelId: "fusion/x" }), "legacy provider id stays refused");
  assert.ok(selfRouteProblem({ providerId: "magpie", modelId: "fusion/worker" }));
  assert.equal(selfRouteProblem({ providerId: "magpie", modelId: "anthropic/claude" }), null);
  assert.equal(selfRouteProblem({ providerId: "p", modelId: "m" }), null);
  assert.throws(() => createSwarmCoordinator({ leadRoute: LEAD_ROUTE }), (err) => err.code === "swarm_store_required");
  assert.throws(
    () => createSwarmCoordinator({ store: createGatewayStore({ file: ":memory:" }) }),
    (err) => err.code === "swarm_route_required",
  );
});

test("selfRouteProblem strips the :<effort>/[1m] suffix from bare magpie refs before the SELF check", () => {
  // A bare ref carrying the suffix Magpie strips before provider lookup must
  // still trip the sentinel (routes.mjs assertNotSwarmRoute applies the same
  // order): the providerId/modelId pair here is what a foreign resolveRoute
  // hands back for the bare spec it was given.
  assert.ok(selfRouteProblem({ providerId: "magpie", modelId: "swarm:high" }), "effort suffix must not hide a self ref");
  assert.ok(selfRouteProblem({ providerId: "magpie", modelId: "swarm[1m]" }), "[1m] mark must not hide a self ref");
  assert.ok(selfRouteProblem({ providerId: "magpie", modelId: "weave:max[1m]" }), "suffixes strip in Magpie's order");
  assert.ok(selfRouteProblem({ providerId: "magpie", modelId: "Fusion:off" }), "comparison stays case-insensitive");
  assert.match(selfRouteProblem({ providerId: "magpie", modelId: "swarm:high" }), /拒绝自环/);
  // Suffixed non-self bare refs and qualified ids keep passing.
  assert.equal(selfRouteProblem({ providerId: "magpie", modelId: "kimi-k31:high" }), null);
  assert.equal(selfRouteProblem({ providerId: "magpie", modelId: "opus-anywhere[1m]" }), null);
  assert.equal(selfRouteProblem({ providerId: "magpie", modelId: "anthropic/claude:high" }), null);
});

test("normalizeBatchVerificationReport validates coverage, verdicts and failed summaries", () => {
  const batchSpec = [
    {
      name: "a",
      checks: [
        { id: "check-1", command: "npm test" },
        { id: "check-2", command: "npm run lint" },
      ],
    },
    { name: "b", checks: [{ id: "check-b", command: "npm run b" }] },
  ];
  const valid = {
    summary: "完成",
    workers: [
      {
        name: "b",
        checks: [{ id: "check-b", status: "passed", exitCode: 0, summary: "ok" }],
        verdict: "pass",
      },
      {
        name: "a",
        checks: [
          { id: "check-2", status: "passed" },
          { id: "check-1", status: "passed", exitCode: 0 },
        ],
        verdict: "pass",
        findings: "无问题",
      },
    ],
  };
  const normalized = normalizeBatchVerificationReport(valid, batchSpec);
  assert.deepEqual(normalized.summary, "完成");
  // Batch order is preserved; checks are returned in frozen order.
  assert.deepEqual(normalized.workers.map((worker) => worker.name), ["a", "b"]);
  assert.deepEqual(normalized.workers[0].checks.map((check) => check.id), ["check-1", "check-2"]);
  assert.equal(normalized.workers[0].findings, "无问题");
  assert.equal(normalized.workers[1].findings, "");

  const expectInvalid = (input, pattern) => {
    assert.throws(
      () => normalizeBatchVerificationReport(input, batchSpec),
      (err) => err.code === "verification_report_invalid" && pattern.test(err.message),
    );
  };
  expectInvalid({ summary: "", workers: valid.workers }, /summary/);
  expectInvalid({ summary: "x", workers: [valid.workers[0]] }, /缺少 worker：a/);
  expectInvalid(
    { summary: "x", workers: [...valid.workers, { name: "zzz", checks: [], verdict: "pass" }] },
    /之外的 worker/,
  );
  expectInvalid(
    { summary: "x", workers: [valid.workers[0], { ...valid.workers[1], verdict: "maybe" }] },
    /verdict/,
  );
  expectInvalid(
    {
      summary: "x",
      workers: [
        valid.workers[0],
        {
          name: "a",
          checks: [
            { id: "check-1", status: "passed" },
            { id: "check-1", status: "passed" },
          ],
          verdict: "pass",
        },
      ],
    },
    /重复/,
  );
  expectInvalid(
    {
      summary: "x",
      workers: [
        {
          name: "a",
          checks: [{ id: "check-1", status: "passed" }],
          verdict: "pass",
        },
        valid.workers[1],
      ],
    },
    /缺少 check 结果：check-2/,
  );
  expectInvalid(
    {
      summary: "x",
      workers: [
        {
          name: "a",
          checks: [
            { id: "check-1", status: "failed" },
            { id: "check-2", status: "passed" },
          ],
          verdict: "fix",
        },
        valid.workers[1],
      ],
    },
    /failed 时必须提供非空 summary/,
  );
  expectInvalid(
    {
      summary: "x",
      workers: [
        {
          name: "a",
          checks: [
            { id: "check-1", status: "bogus" },
            { id: "check-2", status: "passed" },
          ],
          verdict: "pass",
        },
        valid.workers[1],
      ],
    },
    /status 无效/,
  );
});

test("normalizeBatchVerificationReport enforces the pass invariant: verdict pass requires every check passed", () => {
  const batchSpec = [
    {
      name: "a",
      checks: [
        { id: "check-1", command: "npm test" },
        { id: "check-2", command: "npm run lint" },
      ],
    },
    { name: "b", checks: [{ id: "check-b", command: "npm run b" }] },
  ];
  const reportWith = (status, verdict) => ({
    summary: "验证完成",
    workers: [
      {
        name: "a",
        checks: [
          { id: "check-1", status: "passed", exitCode: 0 },
          {
            id: "check-2",
            status,
            ...(status === "failed" || status === "error" ? { exitCode: 1, summary: "not ok" } : {}),
          },
        ],
        verdict,
      },
      { name: "b", checks: [{ id: "check-b", status: "passed", exitCode: 0 }], verdict: "pass" },
    ],
  });
  // pass + any non-passed status is rejected, naming the worker and the status.
  for (const status of ["failed", "error", "skipped"]) {
    assert.throws(
      () => normalizeBatchVerificationReport(reportWith(status, "pass"), batchSpec),
      (err) =>
        err.code === "verification_report_invalid" &&
        /worker "a"/.test(err.message) &&
        new RegExp(status).test(err.message),
    );
  }
  // All-passed pass stays accepted.
  const allPassed = normalizeBatchVerificationReport(reportWith("passed", "pass"), batchSpec);
  assert.equal(allPassed.workers[0].verdict, "pass");
  assert.deepEqual(allPassed.workers[0].checks.map((check) => check.status), ["passed", "passed"]);
  // fix / needs_human with a failed check remain legal.
  for (const verdict of ["fix", "needs_human"]) {
    const normalized = normalizeBatchVerificationReport(reportWith("failed", verdict), batchSpec);
    assert.equal(normalized.workers[0].verdict, verdict);
    assert.deepEqual(normalized.workers[0].checks.map((check) => check.status), ["passed", "failed"]);
  }
});

// ---- spawn validation ------------------------------------------------------

test("swarm_spawn rejects invalid names, reserved names, missing fields, bad quotes, overlaps, cycles and bad deps atomically", async () => {
  const state = { lead: 0, results: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role !== "lead") throw new Error(`no worker may run, got ${entry.role}`);
      state.lead += 1;
      if (state.lead === 1) {
        return reply(
          tu("swarm_spawn", { workers: [{ name: "Bad_Name", goal: "g", brief: "b", allowedPaths: ["src/a"] }] }, "s1"),
          tu("swarm_spawn", { workers: [{ name: "verifier", goal: "g", brief: "b", allowedPaths: ["src/v"] }] }, "s2"),
          tu(
            "swarm_spawn",
            {
              workers: [
                { name: "nogoal", brief: "b", allowedPaths: ["src/n1"] },
                { name: "nobrief", goal: "g", allowedPaths: ["src/n2"] },
              ],
            },
            "s3",
          ),
          tu(
            "swarm_spawn",
            {
              workers: [
                { name: "req", goal: "g", brief: "b", allowedPaths: ["src/r"], requirements: ["必须支持火星文"] },
              ],
            },
            "s4",
          ),
          tu(
            "swarm_spawn",
            {
              workers: [
                { name: "ov1", goal: "g", brief: "b", allowedPaths: ["src"] },
                { name: "ov2", goal: "g", brief: "b", allowedPaths: ["src/x"] },
              ],
            },
            "s5",
          ),
          tu(
            "swarm_spawn",
            {
              workers: [
                { name: "c1", goal: "g", brief: "b", allowedPaths: ["src/c1"], dependsOn: ["c2"] },
                { name: "c2", goal: "g", brief: "b", allowedPaths: ["src/c2"], dependsOn: ["c1"] },
              ],
            },
            "s6",
          ),
          tu(
            "swarm_spawn",
            { workers: [{ name: "dep", goal: "g", brief: "b", allowedPaths: ["src/d"], dependsOn: ["ghost"] }] },
            "s7",
          ),
          tu("swarm_spawn", { workers: [{ name: "nopaths", goal: "g", brief: "b" }] }, "s8"),
          tu(
            "swarm_spawn",
            { workers: [{ name: "selfdep", goal: "g", brief: "b", allowedPaths: ["src/self"], dependsOn: ["selfdep"] }] },
            "s9",
          ),
          tu(
            "swarm_spawn",
            {
              workers: [
                { name: "dup", goal: "g", brief: "b", allowedPaths: ["src/d1"] },
                { name: "dup", goal: "g", brief: "b", allowedPaths: ["src/d2"] },
              ],
            },
            "s10",
          ),
        );
      }
      if (state.lead === 2) {
        state.results = toolResultBlocksOf(entry);
        return reply("所有非法 spawn 都被拒绝。");
      }
      throw new Error(`unexpected lead call ${state.lead}`);
    },
  });
  const messages = [{ role: "user", content: "请实现功能。用户原话要求是保留 API。" }];
  const turn = await sendTurn(h, { messages });
  assert.equal(turn.sink.status, 200);
  assert.equal(turn.result.status, 200);
  assert.deepEqual(turn.assistant.content, [{ type: "text", text: "所有非法 spawn 都被拒绝。" }]);
  assert.equal(state.results.length, 10);
  const byId = resultMap(state.results);
  for (const result of state.results) assert.equal(result.is_error, true);
  assert.match(byId.get("s1").content, /名称无效/);
  assert.match(byId.get("s2").content, /保留名/);
  assert.match(byId.get("s3").content, /worker "nogoal" 需要非空 goal/);
  assert.match(byId.get("s3").content, /worker "nobrief" 需要非空 brief/);
  assert.match(byId.get("s4").content, /requirements 校验失败/);
  assert.match(byId.get("s4").content, /逐字引用/);
  assert.match(byId.get("s5").content, /allowedPaths 重叠/);
  assert.match(byId.get("s6").content, /依赖图存在环/);
  assert.match(byId.get("s7").content, /不存在的 worker "ghost"/);
  assert.match(byId.get("s8").content, /需要非空 allowedPaths/);
  assert.match(byId.get("s9").content, /无效依赖/);
  assert.match(byId.get("s10").content, /在本批次重复/);

  const info = h.coordinator.stateInfo("sess-swarm");
  assert.equal(info.workers.length, 0);
  assert.equal(info.boardLatestSeq, 0);
  assert.deepEqual(h.store.listSwarmPosts(info.taskId), []);
  assert.deepEqual(
    h.store
      .listReceipts(info.taskId, 50)
      .map((receipt) => receipt.kind)
      .filter((kind) => kind === "swarm_spawn"),
    [],
  );
  assert.equal(pendingCount(h.coordinator), 0);
});

test("swarm_spawn rejects malformed checks entries by worker and index, and surfaces requirements length details", async () => {
  const state = { lead: 0, results: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role !== "lead") throw new Error(`no worker may run, got ${entry.role}`);
      state.lead += 1;
      if (state.lead === 1) {
        return reply(
          tu("swarm_spawn", { workers: [{ name: "k1", goal: "g", brief: "b", allowedPaths: ["src/k1"], checks: ["npm test"] }] }, "k1"),
          tu("swarm_spawn", { workers: [{ name: "k2", goal: "g", brief: "b", allowedPaths: ["src/k2"], checks: [{ command: "" }] }] }, "k2"),
          tu("swarm_spawn", { workers: [{ name: "k3", goal: "g", brief: "b", allowedPaths: ["src/k3"], checks: "npm test" }] }, "k3"),
          tu("swarm_spawn", { workers: [{ name: "k4", goal: "g", brief: "b", allowedPaths: ["src/k4"], checks: [{ command: 123 }] }] }, "k4"),
          tu("swarm_spawn", { workers: [{ name: "k5", goal: "g", brief: "b", allowedPaths: ["src/k5"], checks: [{ command: "   " }] }] }, "k5"),
          tu(
            "swarm_spawn",
            { workers: [{ name: "k6", goal: "g", brief: "b", allowedPaths: ["src/k6"], checks: [{ command: "npm test" }, { command: "  " }] }] },
            "k6",
          ),
          tu("swarm_spawn", { workers: [{ name: "k7", goal: "g", brief: "b", allowedPaths: ["src/k7"], checks: [null] }] }, "k7"),
          tu(
            "swarm_spawn",
            {
              workers: [
                { name: "m1", goal: "g", brief: "b", allowedPaths: ["src/m1"], checks: [{ command: "" }] },
                { name: "m2", brief: "b", allowedPaths: ["src/m2"] },
              ],
            },
            "m1m2",
          ),
          tu(
            "swarm_spawn",
            { workers: [{ name: "reqbig", goal: "g", brief: "b", allowedPaths: ["src/rb"], requirements: ["x".repeat(601)] }] },
            "reqbig",
          ),
          tu(
            "swarm_spawn",
            {
              workers: [
                {
                  name: "reqmany",
                  goal: "g",
                  brief: "b",
                  allowedPaths: ["src/rm"],
                  requirements: Array.from({ length: 21 }, (_, i) => `硬性要求编号 ${i}`),
                },
              ],
            },
            "reqmany",
          ),
          tu(
            "swarm_spawn",
            { workers: [{ name: "reqmis", goal: "g", brief: "b", allowedPaths: ["src/rs"], requirements: ["必须支持火星文"] }] },
            "reqmis",
          ),
        );
      }
      if (state.lead === 2) {
        state.results = toolResultBlocksOf(entry);
        return reply("所有非法 checks 与 requirements 都被拒绝。");
      }
      throw new Error(`unexpected lead call ${state.lead}`);
    },
  });
  const messages = [{ role: "user", content: "请实现功能。用户原话要求是保留 API。" }];
  const turn = await sendTurn(h, { messages });
  assert.equal(turn.sink.status, 200);
  assert.deepEqual(turn.assistant.content, [{ type: "text", text: "所有非法 checks 与 requirements 都被拒绝。" }]);
  assert.equal(state.results.length, 11);
  const byId = resultMap(state.results);
  for (const result of state.results) assert.equal(result.is_error, true);
  assert.match(byId.get("k1").content, /worker "k1" 的 checks\[0\] 需为含非空 command 的对象/);
  assert.match(byId.get("k2").content, /worker "k2" 的 checks\[0\] 的 command 需为非空字符串/);
  assert.match(byId.get("k3").content, /worker "k3" 的 checks 必须是数组/);
  assert.match(byId.get("k4").content, /worker "k4" 的 checks\[0\] 的 command 需为非空字符串/);
  assert.match(byId.get("k5").content, /worker "k5" 的 checks\[0\] 的 command 需为非空字符串/);
  // A legal entry next to an illegal one: one atomic refusal naming the bad index.
  assert.match(byId.get("k6").content, /worker "k6" 的 checks\[1\] 的 command 需为非空字符串/);
  assert.match(byId.get("k7").content, /worker "k7" 的 checks\[0\] 需为含非空 command 的对象/);
  // checks errors aggregate with other worker errors in the same spawn.
  assert.match(byId.get("m1m2").content, /worker "m1" 的 checks\[0\] 的 command 需为非空字符串/);
  assert.match(byId.get("m1m2").content, /worker "m2" 需要非空 goal/);
  assert.match(byId.get("reqbig").content, /requirements 校验失败/);
  assert.match(byId.get("reqbig").content, /601/);
  assert.match(byId.get("reqbig").content, /收到 1 条，其中一条长 601 字符/);
  assert.match(byId.get("reqmany").content, /requirements 校验失败/);
  assert.match(byId.get("reqmany").content, /收到 21 条/);
  assert.doesNotMatch(byId.get("reqmany").content, /其中一条长/);
  // requirements_mismatch keeps its original wording (no count details appended).
  assert.match(byId.get("reqmis").content, /逐字引用/);
  assert.doesNotMatch(byId.get("reqmis").content, /收到 \d+ 条/);

  const info = h.coordinator.stateInfo("sess-swarm");
  assert.equal(info.workers.length, 0);
  assert.equal(pendingCount(h.coordinator), 0);
});

test("swarm_spawn rejects filesystem-root and drive-relative allowedPaths; a lone '.' is accepted", async () => {
  const state = { lead: 0, results: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu("swarm_spawn", { workers: [{ name: "root", goal: "g", brief: "b", allowedPaths: ["/"] }] }, "root-slash"),
            tu("swarm_spawn", { workers: [{ name: "drive", goal: "g", brief: "b", allowedPaths: ["C:/"] }] }, "root-drive"),
            tu("swarm_spawn", { workers: [{ name: "bare", goal: "g", brief: "b", allowedPaths: ["C:"] }] }, "drive-bare"),
            tu("swarm_spawn", { workers: [{ name: "rel", goal: "g", brief: "b", allowedPaths: ["C:foo"] }] }, "drive-rel"),
            tu("swarm_spawn", { workers: [{ name: "dot", goal: "g", brief: "b", allowedPaths: ["."] }] }, "dot-root"),
          );
        }
        if (state.lead === 2) {
          state.results = toolResultBlocksOf(entry);
          return reply(tu("swarm_wait", {}, "wait"));
        }
        if (state.lead === 3) return reply(tu("swarm_finish", { summary: "根路径与盘符相对路径被拒绝" }, "fin"));
        if (state.lead === 4) return reply("根路径与盘符相对路径被拒绝。");
        throw new Error(`unexpected lead call ${state.lead}`);
      }
      if (entry.role === "worker") {
        return reply(tu("swarm_submit_result", { status: "completed", summary: "dot done" }, "dot-sub"));
      }
      throw new Error(`unexpected role ${entry.role}`);
    },
  });
  const turn = await sendTurn(h, { messages: [{ role: "user", content: "实现功能。" }] });
  assert.equal(turn.sink.status, 200);
  assert.deepEqual(turn.assistant.content, [{ type: "text", text: "根路径与盘符相对路径被拒绝。" }]);
  const byId = resultMap(state.results);
  assert.equal(byId.get("root-slash").is_error, true);
  assert.match(byId.get("root-slash").content, /allowedPaths 不能是文件系统根：\/（请改用具体子目录/);
  assert.equal(byId.get("root-drive").is_error, true);
  assert.match(byId.get("root-drive").content, /allowedPaths 不能是文件系统根：C:\/（请改用具体子目录/);
  assert.equal(byId.get("drive-bare").is_error, true);
  assert.match(byId.get("drive-bare").content, /allowedPaths 含无效路径：C:/);
  assert.equal(byId.get("drive-rel").is_error, true);
  assert.match(byId.get("drive-rel").content, /allowedPaths 含无效路径：C:foo/);
  assert.equal(byId.get("dot-root").is_error ?? false, false);
  assert.equal(JSON.parse(byId.get("dot-root").content).status, "spawned");
  const info = h.coordinator.stateInfo("sess-swarm");
  assert.deepEqual(info.workers.map((worker) => worker.name), ["dot"]);
  assert.deepEqual(info.workers[0].allowedPaths, ["."]);
  h.coordinator.close();
  h.store.close();
});

test("swarm_spawn enforces explicit input limits (goal/brief chars, constraints/checks count, command chars)", async () => {
  const state = { lead: 0, results: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role !== "lead") throw new Error(`no worker may run, got ${entry.role}`);
      state.lead += 1;
      if (state.lead === 1) {
        return reply(
          tu(
            "swarm_spawn",
            { workers: [{ name: "longgoal", goal: "g".repeat(2001), brief: "b", allowedPaths: ["src/lg"] }] },
            "longgoal",
          ),
          tu(
            "swarm_spawn",
            { workers: [{ name: "longbrief", goal: "g", brief: "b".repeat(16001), allowedPaths: ["src/lb"] }] },
            "longbrief",
          ),
          tu(
            "swarm_spawn",
            {
              workers: [
                {
                  name: "manyc",
                  goal: "g",
                  brief: "b",
                  allowedPaths: ["src/mc"],
                  constraints: Array.from({ length: 21 }, (_, i) => `constraint ${i}`),
                },
              ],
            },
            "manyc",
          ),
          tu(
            "swarm_spawn",
            {
              workers: [
                {
                  name: "manyk",
                  goal: "g",
                  brief: "b",
                  allowedPaths: ["src/mk"],
                  checks: Array.from({ length: 21 }, (_, i) => ({ command: `cmd ${i}` })),
                },
              ],
            },
            "manyk",
          ),
          tu(
            "swarm_spawn",
            {
              workers: [
                {
                  name: "longcmd",
                  goal: "g",
                  brief: "b",
                  allowedPaths: ["src/lc"],
                  checks: [{ command: "x".repeat(1001) }],
                },
              ],
            },
            "longcmd",
          ),
        );
      }
      if (state.lead === 2) {
        state.results = toolResultBlocksOf(entry);
        return reply("全部超限输入都被拒绝。");
      }
      throw new Error(`unexpected lead call ${state.lead}`);
    },
  });
  const turn = await sendTurn(h, { messages: [{ role: "user", content: "请实现功能。" }] });
  assert.equal(turn.sink.status, 200);
  assert.deepEqual(turn.assistant.content, [{ type: "text", text: "全部超限输入都被拒绝。" }]);
  assert.equal(state.results.length, 5);
  const byId = resultMap(state.results);
  for (const result of state.results) assert.equal(result.is_error, true);
  assert.match(byId.get("longgoal").content, /worker "longgoal" 的 goal 过长（2001 字符，最多 2000）/);
  assert.match(byId.get("longbrief").content, /worker "longbrief" 的 brief 过长（16001 字符，最多 16000）/);
  assert.match(byId.get("manyc").content, /worker "manyc" 的 constraints 最多 20 条/);
  assert.match(byId.get("manyk").content, /worker "manyk" 的 checks 最多 20 条/);
  assert.match(byId.get("longcmd").content, /worker "longcmd" 的 checks\[0\] 的 command 过长（最多 1000 字符）/);
  assert.equal(h.coordinator.stateInfo("sess-swarm").workers.length, 0);
  assert.equal(pendingCount(h.coordinator), 0);
});

test("swarm_spawn caps the cumulative worker count of a session at 64", async () => {
  const state = { lead: 0, third: null };
  const batch = (offset) =>
    Array.from({ length: 32 }, (_, index) => ({ name: `w${offset + index}`, mode: "text", goal: "g", brief: "b" }));
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) return reply(tu("swarm_spawn", { workers: batch(0) }, "sp1"));
        if (state.lead === 2) return reply(tu("swarm_spawn", { workers: batch(32) }, "sp2"));
        if (state.lead === 3) return reply(tu("swarm_spawn", { workers: batch(64).slice(0, 1) }, "sp3"));
        if (state.lead === 4) {
          state.third = toolResultBlocksOf(entry)[0];
          return reply(tu("Read", { path: "README.md" }, "r-end"));
        }
        throw new Error(`unexpected lead call ${state.lead}`);
      }
      throw new Error(`unexpected role ${entry.role}`);
    },
  });
  try {
    const turn = await sendTurn(h, { messages: [{ role: "user", content: "请拆分任务。" }] });
    assert.equal(turn.sink.status, 200);
    assert.equal(state.third.tool_use_id, "sp3");
    assert.equal(state.third.is_error, true);
    assert.match(state.third.content, /会话累计 worker 数不能超过 64/);
    assert.match(state.third.content, /现有 64/);
    assert.deepEqual(toolUseBlocks(turn).map((block) => block.name), ["Read"]);
    assert.equal(toolUseBlocks(turn)[0].id, "r-end", "an uncontested upstream id is emitted unchanged");
    assert.equal(h.coordinator.stateInfo("sess-swarm").workers.length, 64);
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("swarm_spawn treats checks:null as absent; rework ignores raw.checks and keeps the frozen list", async () => {
  const state = { lead: 0, worker: 0, reworkResult: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(tu("swarm_spawn", { name: "n", mode: "text", goal: "写两段", brief: "只写文本", checks: null }, "sp1"));
        }
        if (state.lead === 2) {
          const spawned = JSON.parse(toolResultBlocksOf(entry)[0].content);
          assert.equal(spawned.status, "spawned");
          return reply(tu("swarm_wait", {}, "w1"));
        }
        if (state.lead === 3) {
          assert.equal(JSON.parse(toolResultBlocksOf(entry)[0].content).status, "workers-finished");
          assert.deepEqual(h.coordinator.session("sess-swarm").workers.get("n").checks, []);
          // Rework carries the frozen checks; raw.checks is not re-validated.
          return reply(tu("swarm_spawn", { name: "n", reworkFeedback: "请补充第二段", checks: ["npm test"] }, "sp2"));
        }
        if (state.lead === 4) {
          state.reworkResult = toolResultBlocksOf(entry)[0];
          return reply(tu("swarm_wait", {}, "w2"));
        }
        if (state.lead === 5) {
          assert.equal(JSON.parse(toolResultBlocksOf(entry)[0].content).status, "workers-finished");
          return reply(tu("swarm_finish", { summary: "两段完成" }, "fin"));
        }
        if (state.lead === 6) return reply("返工完成。");
        throw new Error(`unexpected lead call ${state.lead}`);
      }
      if (entry.role === "worker") {
        state.worker += 1;
        return reply(tu("swarm_submit_result", { status: "completed", summary: `v${state.worker}` }, `n-sub-${state.worker}`));
      }
      throw new Error(`unexpected role ${entry.role}`);
    },
  });
  const turn = await sendTurn(h, { messages: [{ role: "user", content: "写两段文本。" }] });
  assert.equal(turn.sink.status, 200);
  assert.deepEqual(turn.assistant.content, [{ type: "text", text: "返工完成。" }]);
  assert.equal(state.lead, 6);
  assert.equal(state.worker, 2);
  assert.equal(state.reworkResult.is_error ?? false, false);
  assert.equal(JSON.parse(state.reworkResult.content).status, "spawned");
  const worker = h.coordinator.session("sess-swarm").workers.get("n");
  assert.equal(worker.reworkRounds, 1);
  assert.deepEqual(worker.checks, []);
  h.coordinator.close();
  h.store.close();
});

// ---- parallel wave / board / usage / finish --------------------------------

test("parallel wave: two workers emit tool_use in one response, mixed results route by owner, board/usage/state recorded", async () => {
  const state = { lead: 0, worker: {}, leadFace: null, workerFace: null, waitSummary: null, finishResult: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          state.leadFace = entry.tools;
          return reply(
            "先规划，这段文字不应出现在最终答复里。",
            tu(
              "swarm_spawn",
              {
                workers: [
                  {
                    name: "a",
                    goal: "实现 A",
                    brief: "只改 src/a",
                    allowedPaths: ["src/a"],
                    constraints: ["不要动测试"],
                    requirements: ["必须保留 API"],
                  },
                  { name: "b", goal: "实现 B", brief: "只改 src/b", allowedPaths: ["src/b"] },
                ],
              },
              "sp-1",
            ),
          );
        }
        if (state.lead === 2) {
          const results = toolResultBlocksOf(entry);
          assert.equal(results.length, 1);
          assert.equal(results[0].tool_use_id, "sp-1");
          const spawned = JSON.parse(results[0].content);
          assert.equal(spawned.status, "spawned");
          assert.deepEqual(
            spawned.workers.map((worker) => worker.name),
            ["a", "b"],
          );
          return reply(tu("swarm_wait", {}, "w-1"));
        }
        if (state.lead === 3) {
          const results = toolResultBlocksOf(entry);
          assert.equal(results[0].tool_use_id, "w-1");
          state.waitSummary = JSON.parse(results[0].content);
          assert.equal(state.waitSummary.status, "workers-finished");
          return reply(
            tu(
              "swarm_finish",
              {
                summary: "两个 worker 都完成",
                requirements: [
                  { index: 1, met: true, evidence: "src/a 与 src/b 均已提交报告，状态 completed" },
                ],
              },
              "fin-1",
            ),
          );
        }
        if (state.lead === 4) {
          const results = toolResultBlocksOf(entry);
          assert.equal(results[0].tool_use_id, "fin-1");
          state.finishResult = JSON.parse(results[0].content);
          return reply("最终答复：完成。");
        }
        throw new Error(`unexpected lead call ${state.lead}`);
      }
      if (entry.role === "worker") {
        const name = workerNameOf(entry);
        state.worker[name] = (state.worker[name] ?? 0) + 1;
        if (state.worker[name] === 1) {
          state.workerFace = state.workerFace ?? entry.tools;
          const brief = briefOf(entry);
          assert.match(brief, /请实现功能 X/);
          assert.match(brief, /Allowed paths/);
          if (name === "a") assert.match(brief, /不要动测试/);
          return reply(
            tu(
              "Edit",
              {
                file_path: name === "a" ? "src/a/index.js" : "src/b/index.js",
                old_string: "x",
                new_string: "y",
              },
              `${name}-e1`,
            ),
          );
        }
        if (state.worker[name] === 2) {
          const results = toolResultBlocksOf(entry);
          assert.equal(results.length, 1);
          assert.equal(results[0].tool_use_id, `${name}-e1`);
          assert.equal(results[0].content, `edited ${name}`);
          return reply(
            tu("swarm_submit_result", { status: "completed", summary: `${name} 完成`, unresolved: [] }, `${name}-sub`),
          );
        }
        throw new Error(`unexpected worker ${name} call ${state.worker[name]}`);
      }
      throw new Error(`unexpected role ${entry.role}`);
    },
  });

  const messages = [{ role: "user", content: "请实现功能 X。必须保留 API 兼容。" }];
  const t1 = await sendTurn(h, { messages });
  assert.equal(t1.sink.status, 200);
  const blocks = toolUseBlocks(t1);
  assert.equal(blocks.length, 2);
  assert.deepEqual(
    blocks.map((block) => block.name),
    ["Edit", "Edit"],
  );
  for (const block of blocks) assert.ok(block.id.startsWith("toolu_swarms_"));
  assert.notEqual(blocks[0].id, blocks[1].id);
  const idA = blocks.find((block) => block.input.file_path === "src/a/index.js").id;
  const idB = blocks.find((block) => block.input.file_path === "src/b/index.js").id;
  assert.equal(t1.json.stop_reason, "tool_use");
  assert.match(t1.body, /toolu_swarms_/);
  assert.doesNotMatch(t1.body, /swarm_spawn|swarm_wait|swarm_submit_result/);

  // Mixed-order tool_results: b first, then a. Each must reach the right worker.
  const t2 = await sendTurn(h, {
    messages: withResume(messages, t1, [tr(idB, "edited b"), tr(idA, "edited a")]),
  });
  assert.equal(t2.sink.status, 200);
  assert.deepEqual(t2.assistant.content, [{ type: "text", text: "最终答复：完成。" }]);
  assert.equal(t2.json.stop_reason, "end_turn");
  assert.doesNotMatch(t2.body, /先规划/);
  assert.doesNotMatch(t2.body, /swarm_finish|swarm_wait|swarm_spawn|swarm_submit_result/);

  assert.equal(state.waitSummary.workers.length, 2);
  assert.deepEqual(
    state.waitSummary.workers.map((worker) => [worker.name, worker.state]),
    [
      ["a", "completed"],
      ["b", "completed"],
    ],
  );
  assert.equal(state.waitSummary.workers[0].report.summary, "a 完成");
  assert.equal(state.waitSummary.workers[0].report.steps, 2);
  assert.equal(state.waitSummary.workers[0].report.status, "completed");
  assert.deepEqual(state.waitSummary.workers[0].report.unresolved, []);
  assert.deepEqual(state.finishResult, { status: "completed", verification: "unverified", summary: "两个 worker 都完成" });

  // Faces: coordinator = read-only client tools + internal swarm tools;
  // workers = client tools + worker internals (no coordinator internals).
  assert.deepEqual(state.leadFace, ["Read", "Grep", ...SWARM_TOOL_NAMES]);
  assert.deepEqual(state.workerFace, DEFAULT_MODEL_TOOL_NAMES);
  assert.equal(state.leadFace.includes("Edit"), false);
  assert.equal(state.leadFace.includes("Bash"), false);
  assert.equal(state.workerFace.includes("swarm_spawn"), false);
  assert.equal(state.workerFace.includes("swarm_finish"), false);

  const info = h.coordinator.stateInfo("sess-swarm");
  assert.equal(info.workflow, "swarm");
  assert.match(info.taskId, /^task_/);
  assert.deepEqual(
    info.workers.map((worker) => [worker.name, worker.state, worker.mode]),
    [
      ["a", "completed", "implement"],
      ["b", "completed", "implement"],
    ],
  );
  assert.deepEqual(info.workers[0].allowedPaths, ["src/a"]);
  assert.equal(info.workers[0].verification, null);
  assert.deepEqual(info.verifier, { active: false, batch: [] });
  assert.equal(info.finished, true);
  assert.equal(info.aborted, null);
  assert.ok(info.boardLatestSeq >= 5);
  assert.equal(info.usage.lead.calls, 4);
  assert.equal(info.usage.lead.input, 40);
  assert.equal(info.usage.worker.calls, 4);
  assert.equal(info.usage.worker.input, 40);
  assert.equal(info.usage.worker.output, 20);
  assert.equal(info.usage.total, undefined);

  const posts = h.store.listSwarmPosts(info.taskId);
  const briefs = posts.filter((post) => post.kind === "brief");
  assert.equal(briefs.length, 2);
  assert.deepEqual(
    briefs.map((post) => post.sender),
    ["coordinator", "coordinator"],
  );
  assert.deepEqual(briefs[0].recipients, ["@a"]);
  assert.match(briefs[0].content, /goal: 实现 A/);
  assert.match(briefs[0].content, /allowedPaths: src\/a/);
  assert.match(briefs[0].content, /requirements: 必须保留 API/);
  const reports = posts.filter((post) => post.kind === "report");
  assert.equal(reports.length, 2);
  assert.deepEqual(new Set(reports.map((post) => post.sender)), new Set(["a", "b"]));
  assert.match(reports.find((post) => post.sender === "a").content, /^\[completed\] a 完成/);
  const finishPost = posts.find((post) => post.kind === "finish");
  assert.equal(finishPost.sender, "coordinator");
  assert.match(finishPost.content, /两个 worker 都完成/);
  assert.match(finishPost.content, /verification: unverified/);
  assert.equal(posts[posts.length - 1].kind, "finish");

  const taskState = h.store.loadState(info.taskId);
  assert.equal(taskState.phase, "COMPLETED");
  assert.equal(taskState.verification, "unverified");

  const receipts = h.store.listReceipts(info.taskId, 100);
  const kinds = receipts.map((receipt) => receipt.kind);
  for (const kind of ["swarm_spawn", "swarm_tools", "swarm_report", "swarm_finish", "turn"]) {
    assert.ok(kinds.includes(kind), `missing receipt ${kind}`);
  }
  const finishReceipt = receipts.find((receipt) => receipt.kind === "swarm_finish");
  assert.equal(finishReceipt.payload.verification, "unverified");
  assert.deepEqual(finishReceipt.payload.requirements, [
    { index: 1, met: true, evidence: "src/a 与 src/b 均已提交报告，状态 completed" },
  ]);
  assert.equal(receipts.filter((receipt) => receipt.kind === "swarm_report").length, 2);
  assert.equal(pendingCount(h.coordinator), 0);

  assert.equal(h.coordinator.workerRoute.providerId, "p-worker");
  assert.equal(h.coordinator.workerRoute.modelId, "worker-model");
  assert.equal(h.coordinator.verifierRoute.providerId, "p-verifier");
  assert.equal(h.coordinator.verifierRoute.modelId, "verifier-model");
  assert.equal(h.coordinator.swarmOptions.maxWorkers, 3);
  assert.equal(h.coordinator.sessions.size, 1);
  assert.equal(h.coordinator.sessions.get("sess-swarm").workers.size, 2);

  const session = h.coordinator.session("sess-swarm");
  assert.ok(session.workers instanceof Map);
  assert.equal(session.finished, true);
  h.coordinator.close();
  h.store.close();
});

// ---- board / single-object sugar / internal worker tools --------------------

test("board post/read, single-object spawn sugar, worker internal tools (swarm_post/swarm_read/swarm_read_state), report posts", async () => {
  const state = { lead: 0, w1: 0, w2: 0, w1Face: null, w1ReadSeen: null, w1StateSeen: null, board: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu("swarm_spawn", { name: "w1", mode: "text", goal: "写文案", brief: "只输出文本" }, "sp1"),
            tu("swarm_spawn", { name: "w2", mode: "explore", goal: "调查", brief: "只读调查" }, "sp2"),
          );
        }
        if (state.lead === 2) {
          const results = toolResultBlocksOf(entry);
          assert.equal(results.length, 2);
          for (const result of results) assert.equal(JSON.parse(result.content).status, "spawned");
          return reply(
            tu("swarm_post", { to: ["w1", "@w2"], content: "协调者提示", kind: "note" }, "post-1"),
            tu("swarm_wait", {}, "wait-1"),
          );
        }
        if (state.lead === 3) {
          const results = toolResultBlocksOf(entry);
          assert.equal(results[0].tool_use_id, "post-1");
          assert.equal(JSON.parse(results[0].content).status, "posted");
          assert.equal(results[1].tool_use_id, "wait-1");
          const summary = JSON.parse(results[1].content);
          assert.equal(summary.status, "workers-finished");
          assert.deepEqual(
            summary.workers.map((worker) => worker.state),
            ["completed", "completed"],
          );
          return reply(tu("swarm_read", { sinceSeq: 0 }, "read-1"));
        }
        if (state.lead === 4) {
          const results = toolResultBlocksOf(entry);
          assert.equal(results[0].tool_use_id, "read-1");
          state.board = JSON.parse(results[0].content);
          return reply(tu("swarm_finish", { summary: "看板协作完成" }, "fin-1"));
        }
        if (state.lead === 5) return reply("完成。");
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        const name = workerNameOf(entry);
        if (name === "w1") {
          state.w1 += 1;
          if (state.w1 === 1) {
            state.w1Face = state.w1Face ?? entry.tools;
            return reply(tu("swarm_post", { to: "w2", content: "hello from w1", kind: "question" }, "w1-post"));
          }
          if (state.w1 === 2) return reply(tu("swarm_read", { sinceSeq: 0 }, "w1-read"));
          if (state.w1 === 3) {
            const results = toolResultBlocksOf(entry);
            assert.equal(results[0].tool_use_id, "w1-read");
            state.w1ReadSeen = results[0].content;
            return reply(tu("swarm_read_state", {}, "w1-state"));
          }
          if (state.w1 === 4) {
            const results = toolResultBlocksOf(entry);
            assert.equal(results[0].tool_use_id, "w1-state");
            state.w1StateSeen = JSON.parse(results[0].content);
            return reply(tu("swarm_submit_result", { status: "completed", summary: "文案已写好" }, "w1-sub"));
          }
          throw new Error("w1 too many calls");
        }
        if (name === "w2") {
          state.w2 += 1;
          if (state.w2 === 1) return reply(tu("swarm_read", {}, "w2-read"));
          if (state.w2 === 2) {
            const results = toolResultBlocksOf(entry);
            assert.equal(results[0].tool_use_id, "w2-read");
            assert.ok(Array.isArray(JSON.parse(results[0].content).posts));
            return reply(tu("swarm_submit_result", { status: "completed", summary: "调查完成" }, "w2-sub"));
          }
          throw new Error("w2 too many calls");
        }
        throw new Error(`unknown worker ${name}`);
      }
      throw new Error(`unexpected role ${entry.role}`);
    },
  });

  const messages = [{ role: "user", content: "请协作完成文案与调查。" }];
  const turn = await sendTurn(h, { messages });
  assert.equal(turn.sink.status, 200);
  assert.deepEqual(turn.assistant.content, [{ type: "text", text: "完成。" }]);
  assert.equal(toolUseBlocks(turn).length, 0, "internal worker tools must never be emitted to the client");
  assert.equal(turn.json.stop_reason, "end_turn");

  // Worker internal faces never leak coordinator internals and explore/text drop writes.
  assert.deepEqual(state.w1Face, [
    "Read",
    "Grep",
    "swarm_submit_result",
    "swarm_post",
    "swarm_read",
    "swarm_read_state",
  ]);
  assert.equal(state.w1Face.includes("Edit"), false);
  assert.equal(state.w1Face.includes("Bash"), false);
  assert.ok(state.w1ReadSeen);
  const w1Board = JSON.parse(state.w1ReadSeen);
  assert.ok(Array.isArray(w1Board.posts));
  assert.ok(w1Board.posts.some((post) => post.sender === "w1" && post.content === "hello from w1"));
  assert.equal(w1Board.posts.find((post) => post.sender === "coordinator" && post.kind === "note").recipients[0], "@w1");
  assert.equal(state.w1StateSeen.workflow, "swarm");
  assert.equal(state.w1StateSeen.workers.length >= 2, true);

  const info = h.coordinator.stateInfo("sess-swarm");
  assert.equal(state.board.latestSeq, info.boardLatestSeq - 1);
  const allPosts = h.store.listSwarmPosts(info.taskId);
  const byKind = (kind) => allPosts.filter((post) => post.kind === kind);
  assert.equal(byKind("brief").length, 2);
  assert.equal(byKind("report").length, 2);
  assert.equal(byKind("note").length, 1);
  assert.deepEqual(byKind("note")[0].recipients, ["@w1", "@w2"]);
  const question = byKind("question")[0];
  assert.equal(question.sender, "w1");
  assert.deepEqual(question.recipients, ["@w2"]);
  assert.equal(question.content, "hello from w1");
  assert.equal(byKind("finish").length, 1);
  assert.equal(allPosts.length, 7);
  assert.equal(info.boardLatestSeq, 7);
  // No client tool_use was ever emitted, so no pending bridge entries remain.
  assert.equal(pendingCount(h.coordinator), 0);
  assert.equal(info.finished, true);
  assert.equal(info.workers.length, 2);
  h.coordinator.close();
  h.store.close();
});

// ---- board post addressing (explicit recipients reporting) ------------------

test("board post addressing normalizes @name case into the shared lowercase delivery domain", async () => {
  const state = { lead: 0, worker: 0, noteSeen: null, postResult: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(tu("swarm_spawn", { name: "w1", mode: "explore", goal: "调查", brief: "只看源码" }, "sp"));
        }
        if (state.lead === 2) {
          return reply(
            tu("swarm_post", { to: ["@W1"], content: "大小写归一测试", kind: "note" }, "post-1"),
            tu("swarm_wait", {}, "wait-1"),
          );
        }
        if (state.lead === 3) {
          state.postResult = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply(tu("swarm_finish", { summary: "完成" }, "fin"));
        }
        if (state.lead === 4) return reply("完成。");
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        state.worker += 1;
        if (state.worker === 1) {
          const first = entry.messages[0];
          const notes = Array.isArray(first?.content)
            ? first.content
                .filter((block) => block?.type === "text" && block.text.startsWith("Shared board unread mentions"))
                .map((block) => block.text)
            : [];
          assert.equal(notes.length, 1, "@W1 must reach w1 after lowercase normalization");
          assert.match(notes[0], /coordinator \(note\): 大小写归一测试/);
          state.noteSeen = notes[0];
          return reply(tu("swarm_submit_result", { status: "completed", summary: "已读" }, "w-sub"));
        }
        throw new Error("worker too many");
      }
      throw new Error(`unexpected role ${entry.role}`);
    },
  });
  const turn = await sendTurn(h, { messages: [{ role: "user", content: "发帖寻址测试。" }] });
  assert.equal(turn.sink.status, 200);
  assert.deepEqual(turn.assistant.content, [{ type: "text", text: "完成。" }]);
  assert.equal(state.postResult.status, "posted");
  assert.deepEqual(state.postResult.recipients, ["@w1"], "the result echoes the normalized recipients");
  assert.equal("unknownRecipients" in state.postResult, false);
  assert.equal("droppedRecipients" in state.postResult, false);
  assert.ok(state.noteSeen);
  const info = h.coordinator.stateInfo("sess-swarm");
  const stored = h.store.listSwarmPosts(info.taskId).find((post) => post.kind === "note");
  assert.deepEqual(stored.recipients, ["@w1"], "the stored post carries the lowercase tag");
  h.coordinator.close();
  h.store.close();
});

test("board post with an explicit empty to refuses as swarm_post_invalid instead of silently broadcasting to @all", async () => {
  const state = { lead: 0, errors: [] };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role !== "lead") throw new Error(`unexpected role ${entry.role}`);
      state.lead += 1;
      if (state.lead === 1) {
        return reply(
          tu("swarm_post", { to: "", content: "空字符串收件人", kind: "note" }, "post-empty-str"),
          tu("swarm_post", { to: [], content: "空数组收件人", kind: "note" }, "post-empty-arr"),
        );
      }
      if (state.lead === 2) {
        state.errors = toolResultBlocksOf(entry);
        return reply(tu("swarm_finish", { summary: "空 to 已被显式拒绝" }, "fin"));
      }
      if (state.lead === 3) return reply("完成。");
      throw new Error(`unexpected lead ${state.lead}`);
    },
  });
  const turn = await sendTurn(h, { messages: [{ role: "user", content: "空 to 测试。" }] });
  assert.equal(turn.sink.status, 200);
  assert.equal(state.errors.length, 2);
  for (const result of state.errors) {
    assert.equal(result.is_error, true);
    assert.match(result.content, /没有任何有效收件人/);
  }
  const info = h.coordinator.stateInfo("sess-swarm");
  const stored = h.store.listSwarmPosts(info.taskId);
  assert.equal(stored.filter((post) => post.kind === "note").length, 0, "refused posts are never stored");
  assert.ok(stored.every((post) => post.recipients.length > 0), "no silent @all amplification survives");
  h.coordinator.close();
  h.store.close();
});

test("board post reports unknown recipients but keeps @all/@coordinator/worker names as known addresses", async () => {
  const state = { lead: 0, worker: 0, postResult: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(tu("swarm_spawn", { name: "w1", mode: "explore", goal: "调查", brief: "只看源码" }, "sp"));
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait-1"));
        if (state.lead === 3) return reply(tu("swarm_finish", { summary: "完成" }, "fin"));
        if (state.lead === 4) return reply("完成。");
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        state.worker += 1;
        if (state.worker === 1) {
          return reply(
            tu(
              "swarm_post",
              { to: ["@coordinator", "@all", "@w1", "@ghost"], content: "向协调者提问", kind: "question" },
              "w-post",
            ),
          );
        }
        if (state.worker === 2) {
          const results = toolResultBlocksOf(entry);
          assert.equal(results[0].tool_use_id, "w-post");
          state.postResult = JSON.parse(results[0].content);
          return reply(tu("swarm_submit_result", { status: "completed", summary: "已提问" }, "w-sub"));
        }
        throw new Error("worker too many");
      }
      throw new Error(`unexpected role ${entry.role}`);
    },
  });
  const turn = await sendTurn(h, { messages: [{ role: "user", content: "unknown 收件人测试。" }] });
  assert.equal(turn.sink.status, 200);
  assert.equal(state.postResult.status, "posted");
  assert.deepEqual(state.postResult.recipients, ["@coordinator", "@all", "@w1", "@ghost"]);
  assert.deepEqual(
    state.postResult.unknownRecipients,
    ["@ghost"],
    "only the truly unknown tag is reported; @coordinator/@all/worker names stay known",
  );
  assert.equal("droppedRecipients" in state.postResult, false);
  const info = h.coordinator.stateInfo("sess-swarm");
  const stored = h.store.listSwarmPosts(info.taskId).find((post) => post.kind === "question");
  assert.deepEqual(stored.recipients, ["@coordinator", "@all", "@w1", "@ghost"], "the post is still stored as addressed");
  h.coordinator.close();
  h.store.close();
});

test("board post kind is trimmed and truncated to the fixed 64-char tag bound (content/addressing discipline unchanged)", async () => {
  const state = { lead: 0, postResult: null };
  const longKind = `  ${"k".repeat(100)}  `;
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role !== "lead") throw new Error(`unexpected role ${entry.role}`);
      state.lead += 1;
      if (state.lead === 1) {
        return reply(tu("swarm_post", { to: ["@all"], content: "kind 截断测试", kind: longKind }, "post-1"));
      }
      if (state.lead === 2) {
        state.postResult = JSON.parse(toolResultBlocksOf(entry)[0].content);
        return reply(tu("swarm_finish", { summary: "kind 已截断" }, "fin"));
      }
      if (state.lead === 3) return reply("完成。");
      throw new Error(`unexpected lead ${state.lead}`);
    },
  });
  try {
    const turn = await sendTurn(h, { messages: [{ role: "user", content: "kind 截断测试。" }] });
    assert.equal(turn.sink.status, 200);
    assert.equal(state.postResult.status, "posted");
    const info = h.coordinator.stateInfo("sess-swarm");
    const stored = h.store.listSwarmPosts(info.taskId).find((post) => post.seq === state.postResult.seq);
    assert.equal(stored.kind, "k".repeat(64), "kind is trimmed then capped at the 64-char tag bound, not refused");
    assert.deepEqual(state.postResult.recipients, ["@all"], "addressing keeps working on a truncated kind");
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("board post reports droppedRecipients when the recipient cap truncates the deduped list", async () => {
  const state = { lead: 0, postResult: null };
  const many = Array.from({ length: 40 }, (_, index) => `w${String(index + 1).padStart(2, "0")}`);
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role !== "lead") throw new Error(`unexpected role ${entry.role}`);
      state.lead += 1;
      if (state.lead === 1) {
        return reply(tu("swarm_post", { to: many, content: "截断计数测试", kind: "note" }, "post-1"));
      }
      if (state.lead === 2) {
        state.postResult = JSON.parse(toolResultBlocksOf(entry)[0].content);
        return reply(tu("swarm_finish", { summary: "截断计数已回报" }, "fin"));
      }
      if (state.lead === 3) return reply("完成。");
      throw new Error(`unexpected lead ${state.lead}`);
    },
  });
  const turn = await sendTurn(h, { messages: [{ role: "user", content: "截断计数测试。" }] });
  assert.equal(turn.sink.status, 200);
  assert.equal(state.postResult.status, "posted");
  assert.equal(state.postResult.recipients.length, 32, "the stored list is capped at MAX_RECIPIENTS");
  assert.equal(state.postResult.droppedRecipients, 8, "dropped = deduped count (40) - cap (32)");
  const info = h.coordinator.stateInfo("sess-swarm");
  const stored = h.store.listSwarmPosts(info.taskId).find((post) => post.kind === "note");
  assert.equal(stored.recipients.length, 32);
  assert.deepEqual(stored.recipients[0], "@w01");
  assert.deepEqual(stored.recipients[31], "@w32");
  h.coordinator.close();
  h.store.close();
});

// ---- path gate -------------------------------------------------------------

test("path gate rejects an out-of-allowed write internally without emitting it, then the worker retries within range", async () => {
  const state = { lead: 0, worker: 0, waitSummary: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              { workers: [{ name: "pg", goal: "改文件", brief: "只改 src/allowed", allowedPaths: ["src/allowed"] }] },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) {
          state.waitSummary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply(tu("swarm_finish", { summary: "已修复" }, "fin"));
        }
        if (state.lead === 4) return reply("修复完成。");
        throw new Error("lead too many");
      }
      if (entry.role === "worker") {
        state.worker += 1;
        if (state.worker === 1) {
          return reply(tu("Edit", { file_path: "outside/secret.txt", old_string: "a", new_string: "b" }, "w-edit"));
        }
        if (state.worker === 2) {
          const results = toolResultBlocksOf(entry);
          assert.equal(results.length, 1);
          assert.equal(results[0].tool_use_id, "w-edit");
          assert.equal(results[0].is_error, true);
          assert.match(results[0].content, /outside\/secret\.txt/);
          assert.match(results[0].content, /allowedPaths/);
          return reply(tu("Edit", { file_path: "src/allowed/file.js", old_string: "a", new_string: "b" }, "w-edit-2"));
        }
        if (state.worker === 3) {
          const results = toolResultBlocksOf(entry);
          assert.equal(results[0].tool_use_id, "w-edit-2");
          assert.equal(results[0].content, "ok");
          return reply(tu("swarm_submit_result", { status: "completed", summary: "修改完成" }, "w-sub"));
        }
        throw new Error("worker too many");
      }
      throw new Error("unexpected role");
    },
  });
  const messages = [{ role: "user", content: "修复文件。" }];
  const t1 = await sendTurn(h, { messages });
  assert.equal(t1.sink.status, 200);
  const blocks = toolUseBlocks(t1);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].name, "Edit");
  assert.equal(blocks[0].input.file_path, "src/allowed/file.js");
  assert.ok(blocks[0].id.startsWith("toolu_swarms_"));
  assert.doesNotMatch(t1.body, /outside\/secret\.txt/, "rejected call must never reach the client");
  const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(blocks[0].id, "ok")]) });
  assert.deepEqual(t2.assistant.content, [{ type: "text", text: "修复完成。" }]);
  assert.equal(state.waitSummary.workers[0].state, "completed");

  const info = h.coordinator.stateInfo("sess-swarm");
  assert.equal(info.workers[0].state, "completed");
  const receipts = h.store.listReceipts(info.taskId, 100);
  const rejected = receipts.find((receipt) => receipt.kind === "swarm_path_rejected");
  assert.ok(rejected);
  assert.equal(rejected.payload.name, "pg");
  assert.equal(rejected.payload.tool, "Edit");
  assert.deepEqual(rejected.payload.paths, ["outside/secret.txt"]);
  assert.equal(rejected.payload.attempts, 1);
  h.coordinator.close();
  h.store.close();
});

test("path gate fails a worker with path_gate_violation after three rejected steps", async () => {
  const state = { lead: 0, worker: 0 };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              { workers: [{ name: "pg", goal: "改文件", brief: "只改 src", allowedPaths: ["src"] }] },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) return reply(tu("swarm_finish", { summary: "记录失败" }, "fin"));
        if (state.lead === 4) return reply("结束。");
        throw new Error("lead too many");
      }
      if (entry.role === "worker") {
        state.worker += 1;
        return reply(tu("Write", { file_path: "other/file.js", content: "x" }, `w-${state.worker}`));
      }
      throw new Error("unexpected role");
    },
  });
  const turn = await sendTurn(h, { messages: [{ role: "user", content: "改文件。" }] });
  assert.equal(turn.sink.status, 200);
  assert.deepEqual(turn.assistant.content, [{ type: "text", text: "结束。" }]);
  assert.equal(toolUseBlocks(turn).length, 0);
  assert.equal(state.worker, 3);
  const info = h.coordinator.stateInfo("sess-swarm");
  assert.equal(info.workers[0].state, "failed");
  assert.equal(info.workers[0].reason, "path_gate_violation");
  const rejected = h.store.listReceipts(info.taskId, 100).filter((receipt) => receipt.kind === "swarm_path_rejected");
  assert.deepEqual(
    rejected.map((receipt) => receipt.payload.attempts).sort(),
    [1, 2, 3],
  );
  const receiptKinds = h.store.listReceipts(info.taskId, 100).map((receipt) => receipt.kind);
  assert.ok(receiptKinds.includes("swarm_worker_failed"));
  h.coordinator.close();
  h.store.close();
});

test("path gate covers structured move keys (source/destination) and mixed keys; read tools stay untouched", async () => {
  const tools = [
    ...CLIENT_TOOLS,
    { name: "move", description: "move a file", input_schema: { type: "object", properties: {} } },
  ];
  const state = { lead: 0, worker: 0 };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu("swarm_spawn", { name: "pg", goal: "移动文件", brief: "只改 src", allowedPaths: ["src"] }, "sp"),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) return reply(tu("swarm_finish", { summary: "完成" }, "fin"));
        if (state.lead === 4) return reply("完成。");
        throw new Error("lead too many");
      }
      if (entry.role === "worker") {
        state.worker += 1;
        if (state.worker === 1) {
          return reply(tu("move", { source: "src/a", destination: "outside/b" }, "w-move"));
        }
        if (state.worker === 2) {
          const results = toolResultBlocksOf(entry);
          assert.equal(results[0].tool_use_id, "w-move");
          assert.equal(results[0].is_error, true);
          assert.match(results[0].content, /outside\/b/);
          return reply(tu("Edit", { path: "src/a", destination: "outside/b" }, "w-edit"));
        }
        if (state.worker === 3) {
          const results = toolResultBlocksOf(entry);
          assert.equal(results[0].tool_use_id, "w-edit");
          assert.equal(results[0].is_error, true);
          assert.match(results[0].content, /outside\/b/);
          return reply(tu("Read", { path: "src/a", destination: "outside/b" }, "w-read"));
        }
        if (state.worker === 4) {
          const results = toolResultBlocksOf(entry);
          assert.equal(results[0].tool_use_id, "w-read");
          assert.equal(results[0].content, "read ok");
          return reply(tu("swarm_submit_result", { status: "completed", summary: "移动完成" }, "w-sub"));
        }
        throw new Error("worker too many");
      }
      throw new Error("unexpected role");
    },
  });
  const messages = [{ role: "user", content: "移动文件。" }];
  const t1 = await sendTurn(h, { messages, tools });
  assert.equal(t1.sink.status, 200);
  const blocks = toolUseBlocks(t1);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].name, "Read", "a read tool carrying path-like fields is not a write");
  assert.equal(blocks[0].input.destination, "outside/b");
  const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(blocks[0].id, "read ok")]), tools });
  assert.equal(t2.sink.status, 200);
  assert.deepEqual(t2.assistant.content, [{ type: "text", text: "完成。" }]);
  const info = h.coordinator.stateInfo("sess-swarm");
  assert.equal(info.workers[0].state, "completed");
  const rejected = h.store.listReceipts(info.taskId, 100).filter((receipt) => receipt.kind === "swarm_path_rejected");
  assert.equal(rejected.length, 2);
  const byTool = new Map(rejected.map((receipt) => [receipt.payload.tool, receipt.payload]));
  assert.deepEqual(byTool.get("move").paths, ["outside/b"]);
  assert.deepEqual(byTool.get("Edit").paths, ["outside/b"]);
  h.coordinator.close();
  h.store.close();
});

test("path gate: a shell call carrying structured path keys only warns; apply_patch stays an unguarded warning", async () => {
  const logs = [];
  const tools = [
    ...CLIENT_TOOLS,
    { name: "apply_patch", description: "patch", input_schema: { type: "object", properties: { input: { type: "string" } } } },
  ];
  const state = { lead: 0 };
  const h = makeHarness({
    extra: { log: (line) => logs.push(line) },
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu("swarm_spawn", { workers: [{ name: "a", goal: "改 src", brief: "只改 src", allowedPaths: ["src"] }] }, "sp-1"),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "w-1"));
        throw new Error(`unexpected lead call ${state.lead}`);
      }
      if (entry.role === "worker") {
        return reply(
          tu("Bash", { command: "mv src/a outside/b", source: "outside/b", destination: "outside/c" }, "b-1"),
          tu("apply_patch", { input: "*** Begin Patch\n+1" }, "p-1"),
        );
      }
      throw new Error(`unexpected role ${entry.role}`);
    },
  });
  try {
    const turn = await sendTurn(h, { messages: [{ role: "user", content: "改 src" }], tools });
    assert.equal(turn.sink.status, 200);
    const blocks = toolUseBlocks(turn);
    assert.deepEqual(blocks.map((block) => block.name), ["Bash", "apply_patch"]);
    const task = h.store.listTasks(1)[0];
    const receipts = h.store.listReceipts(task.taskId, 50);
    assert.equal(receipts.some((receipt) => receipt.kind === "swarm_path_rejected"), false);
    const shell = receipts.find((receipt) => receipt.kind === "out_of_scope_shell_warning");
    assert.ok(shell, "shell warning receipt recorded");
    assert.equal(shell.payload.tool, "Bash");
    const unguarded = receipts.find((receipt) => receipt.kind === "unguarded_write_warning");
    assert.ok(unguarded, "unguarded write warning receipt recorded");
    assert.equal(unguarded.payload.tool, "apply_patch");
    assert.ok(logs.some((line) => line.includes("shell tool Bash")));
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("path gate derives extra path keys from input_schema and warns on uncovered path-like keys", async () => {
  const logs = [];
  const tools = [
    ...CLIENT_TOOLS,
    {
      name: "write_to_file",
      description: "write via schema",
      input_schema: {
        type: "object",
        properties: { file_path: { type: "string" }, target: { type: "string" } },
      },
    },
  ];
  const state = { lead: 0, worker: 0, waitSummary: null };
  const h = makeHarness({
    extra: { log: (line) => logs.push(String(line)) },
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu("swarm_spawn", { workers: [{ name: "a", goal: "写文件", brief: "只改 src", allowedPaths: ["src"] }] }, "sp"),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) {
          state.waitSummary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply(tu("swarm_finish", { summary: "完成" }, "fin"));
        }
        if (state.lead === 4) return reply("完成。");
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        state.worker += 1;
        if (state.worker === 1) {
          // Schema-declared `target` is path-gated even though file_path is allowed.
          return reply(tu("write_to_file", { file_path: "src/a.js", target: "outside/b" }, "w-1"));
        }
        if (state.worker === 2) {
          const results = toolResultBlocksOf(entry);
          assert.equal(results[0].is_error, true);
          assert.match(results[0].content, /outside\/b/);
          return reply(tu("write_to_file", { file_path: "src/a.js", target: "src/a2.js" }, "w-2"));
        }
        if (state.worker === 3) {
          const results = toolResultBlocksOf(entry);
          assert.equal(results[0].content, "written");
          // Write has no schema-declared `target`: the gate cannot check it,
          // so the call is emitted with an unguarded warning receipt.
          return reply(tu("Write", { file_path: "src/b.js", target: "outside/c" }, "w-3"));
        }
        if (state.worker === 4) {
          const results = toolResultBlocksOf(entry);
          assert.equal(results[0].content, "written");
          return reply(tu("swarm_submit_result", { status: "completed", summary: "done" }, "w-sub"));
        }
        throw new Error(`unexpected worker call ${state.worker}`);
      }
      throw new Error("unexpected role");
    },
  });
  const messages = [{ role: "user", content: "写文件。" }];
  const t1 = await sendTurn(h, { messages, tools });
  assert.equal(t1.sink.status, 200);
  const blocks = toolUseBlocks(t1);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].name, "write_to_file");
  assert.equal(blocks[0].input.target, "src/a2.js", "the out-of-range schema target was rejected");
  assert.doesNotMatch(t1.body, /outside\/b/, "rejected call never reaches the client");
  const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(blocks[0].id, "written")]), tools });
  assert.equal(t2.sink.status, 200);
  const blocks2 = toolUseBlocks(t2);
  assert.equal(blocks2.length, 1);
  assert.equal(blocks2[0].name, "Write");
  assert.equal(blocks2[0].input.target, "outside/c", "an uncovered key is warned, not rejected");
  const t3 = await sendTurn(h, {
    messages: [
      ...messages,
      t1.assistant,
      { role: "user", content: [tr(blocks[0].id, "written")] },
      t2.assistant,
      { role: "user", content: [tr(blocks2[0].id, "written")] },
    ],
    tools,
  });
  assert.equal(t3.sink.status, 200);
  assert.deepEqual(t3.assistant.content, [{ type: "text", text: "完成。" }]);
  const info = h.coordinator.stateInfo("sess-swarm");
  assert.equal(info.workers[0].state, "completed");
  const receipts = h.store.listReceipts(info.taskId, 200);
  const rejected = receipts.filter((receipt) => receipt.kind === "swarm_path_rejected");
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].payload.tool, "write_to_file");
  assert.deepEqual(rejected[0].payload.paths, ["outside/b"]);
  const unguarded = receipts.find((receipt) => receipt.kind === "unguarded_write_warning");
  assert.ok(unguarded, "mixed PATH_KEYS + uncovered path-like key still warns");
  assert.equal(unguarded.payload.tool, "Write");
  assert.ok(logs.some((line) => line.includes("uncovered path-like input keys (target)")));
  h.coordinator.close();
  h.store.close();
});

test("path gate counts consecutive rejections: a valid tools step resets the counter", async () => {
  const state = { lead: 0, worker: 0 };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu("swarm_spawn", { name: "pg", goal: "改文件", brief: "只改 src", allowedPaths: ["src"] }, "sp"),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) return reply(tu("swarm_finish", { summary: "完成" }, "fin"));
        if (state.lead === 4) return reply("完成。");
        throw new Error("lead too many");
      }
      if (entry.role === "worker") {
        state.worker += 1;
        if (state.worker === 1) return reply(tu("Write", { file_path: "outside/a.js", content: "1" }, "w-1"));
        if (state.worker === 2) return reply(tu("Write", { file_path: "outside/b.js", content: "1" }, "w-2"));
        if (state.worker === 3) return reply(tu("Write", { file_path: "src/ok.js", content: "1" }, "w-3"));
        if (state.worker === 4) {
          const results = toolResultBlocksOf(entry);
          assert.equal(results[0].tool_use_id, "w-3");
          assert.equal(results[0].content, "ok");
          return reply(tu("Write", { file_path: "outside/c.js", content: "1" }, "w-4"));
        }
        if (state.worker === 5) return reply(tu("Write", { file_path: "outside/d.js", content: "1" }, "w-5"));
        if (state.worker === 6) return reply(tu("Write", { file_path: "src/ok2.js", content: "1" }, "w-6"));
        if (state.worker === 7) {
          const results = toolResultBlocksOf(entry);
          assert.equal(results[0].tool_use_id, "w-6");
          return reply(tu("swarm_submit_result", { status: "completed", summary: "改完" }, "w-sub"));
        }
        throw new Error(`worker too many ${state.worker}`);
      }
      throw new Error("unexpected role");
    },
  });
  const messages = [{ role: "user", content: "改文件。" }];
  const t1 = await sendTurn(h, { messages });
  assert.equal(t1.sink.status, 200);
  const firstBlocks = toolUseBlocks(t1);
  assert.equal(firstBlocks.length, 1);
  assert.equal(firstBlocks[0].input.file_path, "src/ok.js");
  const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(firstBlocks[0].id, "ok")]) });
  assert.equal(t2.sink.status, 200);
  const secondBlocks = toolUseBlocks(t2);
  assert.equal(secondBlocks.length, 1);
  assert.equal(secondBlocks[0].input.file_path, "src/ok2.js");
  const t3 = await sendTurn(h, {
    messages: withResume(withResume(messages, t1, [tr(firstBlocks[0].id, "ok")]), t2, [tr(secondBlocks[0].id, "ok")]),
  });
  assert.equal(t3.sink.status, 200);
  assert.deepEqual(t3.assistant.content, [{ type: "text", text: "完成。" }]);
  const info = h.coordinator.stateInfo("sess-swarm");
  assert.equal(info.workers[0].state, "completed", "two rejections after a valid step must not fail the worker");
  const rejected = h.store.listReceipts(info.taskId, 100).filter((receipt) => receipt.kind === "swarm_path_rejected");
  assert.deepEqual(
    rejected.map((receipt) => receipt.payload.attempts).sort(),
    [1, 1, 2, 2],
    "the counter restarted at 1 after the valid tools step",
  );
  h.coordinator.close();
  h.store.close();
});

test("path gate: verifier-fix rework resets the consecutive rejection counter", async () => {
  const state = { lead: 0, worker: 0, verifier: 0 };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              {
                workers: [
                  {
                    name: "w",
                    goal: "修正",
                    brief: "只改 src",
                    allowedPaths: ["src"],
                    checks: [{ id: "check-1", command: "npm test" }],
                  },
                ],
              },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) return reply(tu("swarm_finish", { summary: "完成" }, "fin"));
        if (state.lead === 4) return reply("完成。");
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        state.worker += 1;
        if (state.worker === 1) return reply(tu("Write", { file_path: "outside/a.js", content: "1" }, "w-1"));
        if (state.worker === 2) return reply(tu("swarm_submit_result", { status: "completed", summary: "first try" }, "w-sub-1"));
        if (state.worker === 3) return reply(tu("Write", { file_path: "outside/b.js", content: "1" }, "w-2"));
        if (state.worker === 4) return reply(tu("Write", { file_path: "outside/c.js", content: "1" }, "w-3"));
        if (state.worker === 5) return reply(tu("swarm_submit_result", { status: "completed", summary: "second try fixed" }, "w-sub-2"));
        throw new Error(`unexpected worker call ${state.worker}`);
      }
      if (entry.role === "verifier") {
        state.verifier += 1;
        if (state.verifier === 1) return reply(tu("Bash", { command: "npm test" }, "v-bash-1"));
        if (state.verifier === 2) {
          const results = toolResultBlocksOf(entry);
          assert.equal(results[0].tool_use_id, "v-bash-1");
          return reply(
            tu(
              "swarm_submit_verification",
              {
                summary: "第一次验收失败",
                workers: [
                  {
                    name: "w",
                    checks: [{ id: "check-1", status: "failed", exitCode: 1, summary: "fail" }],
                    verdict: "fix",
                    findings: "修复",
                  },
                ],
              },
              "v-sub-1",
            ),
          );
        }
        if (state.verifier === 3) return reply(tu("Bash", { command: "npm test" }, "v-bash-2"));
        throw new Error(`unexpected verifier call ${state.verifier}`);
      }
      throw new Error("unexpected role");
    },
  });
  const messages = [{ role: "user", content: "修正。" }];
  const t1 = await sendTurn(h, { messages });
  assert.equal(t1.sink.status, 200);
  const bash1 = toolUseBlocks(t1)[0];
  assert.equal(bash1.name, "Bash");
  const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(bash1.id, "FAIL")]) });
  assert.equal(t2.sink.status, 200);
  const bash2 = toolUseBlocks(t2)[0];
  assert.equal(bash2.name, "Bash");
  assert.ok(bash2.id.startsWith("toolu_swarmv_"));
  const info = h.coordinator.stateInfo("sess-swarm");
  assert.equal(info.workers[0].state, "completed", "two rejections after the fix rework must not fail the worker");
  const rejected = h.store.listReceipts(info.taskId, 100).filter((receipt) => receipt.kind === "swarm_path_rejected");
  assert.deepEqual(
    rejected.map((receipt) => receipt.payload.attempts).sort(),
    [1, 1, 2],
    "the fix rework restarted the counter at 1",
  );
  h.coordinator.close();
  h.store.close();
});

test("implement worker shell calls emit only an out_of_scope_shell_warning receipt and log (client permissions remain authoritative)", async () => {
  const logs = [];
  const state = { lead: 0, worker: 0 };
  const h = makeHarness({
    extra: { log: (line) => logs.push(String(line)) },
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu("swarm_spawn", { name: "sh", goal: "跑命令", brief: "只改 src", allowedPaths: ["src"] }, "sp"),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) return reply(tu("swarm_finish", { summary: "记录完成" }, "fin"));
        if (state.lead === 4) return reply("完成。");
        throw new Error("lead too many");
      }
      if (entry.role === "worker") {
        state.worker += 1;
        if (state.worker === 1) return reply(tu("Bash", { command: "git status --short" }, "w-bash"));
        if (state.worker === 2) {
          const results = toolResultBlocksOf(entry);
          assert.equal(results[0].content, "clean");
          return reply(tu("swarm_submit_result", { status: "completed", summary: "执行完 shell" }, "w-sub"));
        }
        throw new Error("worker too many");
      }
      throw new Error("unexpected role");
    },
  });
  const messages = [{ role: "user", content: "执行检查。" }];
  const t1 = await sendTurn(h, { messages });
  assert.equal(t1.sink.status, 200);
  const blocks = toolUseBlocks(t1);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].name, "Bash");
  assert.equal(blocks[0].input.command, "git status --short");
  assert.ok(blocks[0].id.startsWith("toolu_swarms_"));
  const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(blocks[0].id, "clean")]) });
  assert.equal(t2.sink.status, 200);
  assert.deepEqual(t2.assistant.content, [{ type: "text", text: "完成。" }]);

  const info = h.coordinator.stateInfo("sess-swarm");
  assert.equal(info.workers[0].state, "completed");
  const warnings = h.store
    .listReceipts(info.taskId, 100)
    .filter((receipt) => receipt.kind === "out_of_scope_shell_warning");
  assert.equal(warnings.length, 1);
  assert.deepEqual(warnings[0].payload, {
    name: "sh",
    tool: "Bash",
    command: "git status --short",
    allowedPaths: ["src"],
  });
  assert.ok(logs.some((line) => /shell tool Bash cannot be reliably path-checked/.test(line)));
  h.coordinator.close();
  h.store.close();
});

test("implement worker shell warning receipt extracts the cmd key (same three-key rule as the verifier)", async () => {
  const state = { lead: 0, worker: 0 };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(tu("swarm_spawn", { name: "sh", goal: "跑命令", brief: "只改 src", allowedPaths: ["src"] }, "sp"));
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) return reply(tu("swarm_finish", { summary: "记录完成" }, "fin"));
        if (state.lead === 4) return reply("完成。");
        throw new Error("lead too many");
      }
      if (entry.role === "worker") {
        state.worker += 1;
        if (state.worker === 1) return reply(tu("Bash", { cmd: "git status --short" }, "w-bash"));
        if (state.worker === 2) return reply(tu("swarm_submit_result", { status: "completed", summary: "执行完 shell" }, "w-sub"));
        throw new Error("worker too many");
      }
      throw new Error("unexpected role");
    },
  });
  const messages = [{ role: "user", content: "执行检查。" }];
  const t1 = await sendTurn(h, { messages });
  assert.equal(t1.sink.status, 200);
  const blocks = toolUseBlocks(t1);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].name, "Bash");
  assert.deepEqual(blocks[0].input, { cmd: "git status --short" });
  const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(blocks[0].id, "clean")]) });
  assert.equal(t2.sink.status, 200);

  const info = h.coordinator.stateInfo("sess-swarm");
  const warnings = h.store
    .listReceipts(info.taskId, 100)
    .filter((receipt) => receipt.kind === "out_of_scope_shell_warning");
  assert.equal(warnings.length, 1);
  assert.deepEqual(warnings[0].payload, {
    name: "sh",
    tool: "Bash",
    command: "git status --short",
    allowedPaths: ["src"],
  });
  h.coordinator.close();
  h.store.close();
});

test("worker sees unread @name and @all board mentions once before its next step; brief/other recipients are skipped", async () => {
  const state = { lead: 0, worker: 0, notesSeen: [], secondLastTexts: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(tu("swarm_spawn", { name: "w1", mode: "explore", goal: "调查", brief: "只看源码" }, "sp"));
        }
        if (state.lead === 2) {
          return reply(
            tu("swarm_post", { to: ["@w1"], content: "请顺便看 README", kind: "note" }, "post-1"),
            tu("swarm_post", { to: ["@all"], content: "全体留意接口兼容", kind: "note" }, "post-2"),
            tu("swarm_post", { to: ["@w2"], content: "给 w2 的提醒", kind: "note" }, "post-3"),
            tu("swarm_wait", {}, "wait"),
          );
        }
        if (state.lead === 3) return reply(tu("swarm_finish", { summary: "完成" }, "fin"));
        if (state.lead === 4) return reply("完成。");
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        state.worker += 1;
        const first = entry.messages[0];
        const notes = Array.isArray(first?.content)
          ? first.content
              .filter((block) => block?.type === "text" && block.text.startsWith("Shared board unread mentions"))
              .map((block) => block.text)
          : [];
        if (state.worker === 1) {
          assert.equal(notes.length, 1, "worker's first step gets one unread-mention note");
          const note = notes[0];
          assert.match(note, /\[seq \d+\] coordinator \(note\): 请顺便看 README/);
          assert.match(note, /\[seq \d+\] coordinator \(note\): 全体留意接口兼容/);
          assert.doesNotMatch(note, /给 w2 的提醒/, "posts addressed elsewhere are not delivered");
          assert.doesNotMatch(note, /\(brief\)/, "own spawn brief is not replayed as an unread mention");
          assert.equal(note.split("\n").length, 3, "header plus exactly the two matching mentions");
          state.notesSeen.push(note);
          return reply(tu("Read", { path: "README.md" }, "w-read"));
        }
        if (state.worker === 2) {
          const last = entry.messages[entry.messages.length - 1];
          state.secondLastTexts = Array.isArray(last.content)
            ? last.content.filter((block) => block?.type === "text").map((block) => block.text)
            : [];
          assert.deepEqual(
            state.secondLastTexts,
            [],
            "no second note is appended after the cursor advanced",
          );
          assert.equal(
            (JSON.stringify(entry.messages).match(/Shared board unread mentions/g) ?? []).length,
            1,
            "the note appears exactly once across the whole transcript",
          );
          return reply(tu("swarm_submit_result", { status: "completed", summary: "调查完成" }, "w-sub"));
        }
        throw new Error("worker too many");
      }
      throw new Error("unexpected role");
    },
  });
  const messages = [{ role: "user", content: "调查代码并留意提醒。" }];
  const t1 = await sendTurn(h, { messages });
  assert.equal(t1.sink.status, 200);
  const blocks = toolUseBlocks(t1);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].name, "Read");
  const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(blocks[0].id, "readme ok")]) });
  assert.equal(t2.sink.status, 200);
  assert.deepEqual(t2.assistant.content, [{ type: "text", text: "完成。" }]);
  assert.equal(state.notesSeen.length, 1);
  assert.deepEqual(state.secondLastTexts, []);
  const info = h.coordinator.stateInfo("sess-swarm");
  assert.equal(info.workers[0].state, "completed");
  h.coordinator.close();
  h.store.close();
});

test("rework brief does not raise the cursor past review-window mentions: @name and @all posts each delivered exactly once", async () => {
  const state = { lead: 0, worker: 0, notesSeen: [] };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(tu("swarm_spawn", { name: "w1", mode: "explore", goal: "调查", brief: "只看源码" }, "sp"));
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait-1"));
        if (state.lead === 3) {
          // Review window: the worker has reported, the rework has not been
          // spawned yet. Both mentions must survive the rework brief.
          return reply(
            tu("swarm_post", { to: ["@w1"], content: "窗口内给 w1 的提醒", kind: "note" }, "post-1"),
            tu("swarm_post", { to: ["@all"], content: "窗口内全体提醒", kind: "note" }, "post-2"),
            tu("swarm_spawn", { name: "w1", reworkFeedback: "再查一遍接口兼容" }, "rework"),
          );
        }
        if (state.lead === 4) return reply(tu("swarm_wait", {}, "wait-2"));
        if (state.lead === 5) return reply(tu("swarm_finish", { summary: "两轮完成" }, "fin"));
        if (state.lead === 6) return reply("完成。");
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        state.worker += 1;
        if (state.worker === 1) {
          return reply(tu("swarm_submit_result", { status: "completed", summary: "第一次调查完成" }, "w-sub-1"));
        }
        if (state.worker === 2) {
          // The rework round's first step: the unread-mention note must carry
          // BOTH window posts, and the rework brief itself is not a mention.
          const first = entry.messages[0];
          const notes = Array.isArray(first?.content)
            ? first.content
                .filter((block) => block?.type === "text" && block.text.startsWith("Shared board unread mentions"))
                .map((block) => block.text)
            : [];
          assert.equal(notes.length, 1, "the rework step gets one unread-mention note");
          const note = notes[0];
          assert.match(note, /\[seq \d+\] coordinator \(note\): 窗口内给 w1 的提醒/, "the @w1 window post is delivered");
          assert.match(note, /\[seq \d+\] coordinator \(note\): 窗口内全体提醒/, "the @all window post is delivered");
          assert.doesNotMatch(note, /\(brief\)/, "the rework brief itself is not delivered as a mention");
          state.notesSeen.push(note);
          return reply(tu("Read", { path: "src/api.js" }, "w-read"));
        }
        if (state.worker === 3) {
          assert.equal(
            (JSON.stringify(entry.messages).match(/Shared board unread mentions/g) ?? []).length,
            1,
            "each window mention is delivered exactly once across the transcript",
          );
          return reply(tu("swarm_submit_result", { status: "completed", summary: "返工调查完成" }, "w-sub-2"));
        }
        throw new Error("worker too many");
      }
      throw new Error("unexpected role");
    },
  });
  const messages = [{ role: "user", content: "调查并在返工后继续。" }];
  const t1 = await sendTurn(h, { messages });
  assert.equal(t1.sink.status, 200);
  const blocks = toolUseBlocks(t1);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].name, "Read");
  const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(blocks[0].id, "api ok")]) });
  assert.equal(t2.sink.status, 200);
  assert.deepEqual(t2.assistant.content, [{ type: "text", text: "完成。" }]);
  assert.equal(state.notesSeen.length, 1);
  const info = h.coordinator.stateInfo("sess-swarm");
  assert.equal(info.workers[0].state, "completed");
  assert.equal(info.workers[0].reworkRounds, 1);
  h.coordinator.close();
  h.store.close();
});

test("board seq is not re-issued after posts are deleted mid-session: a later mention still reaches the worker", async () => {
  const state = { lead: 0, worker: 0, notes: [] };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(tu("swarm_spawn", { name: "w1", mode: "explore", goal: "调查", brief: "只看源码" }, "sp"));
        }
        if (state.lead === 2) {
          // The spawn brief (seq 1) is deleted while the worker's boardCursor
          // already sits at 1 — a re-issued seq 1 would be invisible to it.
          const taskId = h.coordinator.session("sess-swarm").taskId;
          h.store.db.prepare("DELETE FROM gateway_swarm_posts WHERE task_id = ?").run(taskId);
          return reply(tu("swarm_post", { to: ["@w1"], content: "删帖后的提醒", kind: "note" }, "post-1"), tu("swarm_wait", {}, "wait"));
        }
        if (state.lead === 3) {
          return reply(tu("swarm_finish", { summary: "完成" }, "fin"));
        }
        if (state.lead === 4) return reply("完成。");
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        state.worker += 1;
        const first = entry.messages[0];
        state.notes = Array.isArray(first?.content)
          ? first.content
              .filter((block) => block?.type === "text" && block.text.startsWith("Shared board unread mentions"))
              .map((block) => block.text)
          : [];
        return reply(tu("swarm_submit_result", { status: "completed", summary: "调查完成" }, "w-sub"));
      }
      throw new Error("unexpected role");
    },
  });
  try {
    const turn = await sendTurn(h, { messages: [{ role: "user", content: "删帖后继续投递测试。" }] });
    assert.equal(turn.sink.status, 200);
    assert.deepEqual(turn.assistant.content, [{ type: "text", text: "完成。" }]);
    assert.equal(state.worker, 1);
    // Asserted after the turn: a failing in-handler check would be swallowed
    // into a step_exception worker failure by the wave, not fail the test.
    assert.equal(state.notes.length, 1, "the post-delete mention is still delivered");
    assert.match(state.notes[0], /\[seq 2\] coordinator \(note\): 删帖后的提醒/, "the new post got a fresh seq, not the deleted seq 1");
    assert.equal(h.coordinator.stateInfo("sess-swarm").workers[0].state, "completed");
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("unread mentions flood shows the latest 20 and marks how many earlier ones were cut", async () => {
  const state = { lead: 0, worker: 0, noteSeen: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(tu("swarm_spawn", { name: "w1", mode: "explore", goal: "调查", brief: "只看源码" }, "sp"));
        }
        if (state.lead === 2) {
          const posts = Array.from({ length: 25 }, (_, index) =>
            tu("swarm_post", { to: ["@w1"], content: `flood-${String(index).padStart(2, "0")}`, kind: "note" }, `post-${index}`),
          );
          return reply(...posts, tu("swarm_wait", {}, "wait-1"));
        }
        if (state.lead === 3) return reply(tu("swarm_finish", { summary: "完成" }, "fin"));
        if (state.lead === 4) return reply("完成。");
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        state.worker += 1;
        if (state.worker === 1) {
          const first = entry.messages[0];
          const notes = Array.isArray(first?.content)
            ? first.content
                .filter((block) => block?.type === "text" && block.text.startsWith("Shared board unread mentions"))
                .map((block) => block.text)
            : [];
          assert.equal(notes.length, 1);
          state.noteSeen = notes[0];
          return reply(tu("swarm_submit_result", { status: "completed", summary: "已读" }, "w-sub"));
        }
        throw new Error("worker too many");
      }
      throw new Error(`unexpected role ${entry.role}`);
    },
  });
  const turn = await sendTurn(h, { messages: [{ role: "user", content: "洪泛测试。" }] });
  assert.equal(turn.sink.status, 200);
  assert.deepEqual(turn.assistant.content, [{ type: "text", text: "完成。" }]);
  assert.ok(state.noteSeen);
  const lines = state.noteSeen.split("\n");
  assert.equal(lines.length, 22, "header + 20 shown mentions + 1 flood marker");
  assert.match(lines[1], /flood-05/, "the oldest shown mention is the 6th (last-20 window)");
  assert.match(lines[20], /flood-24/, "the newest mention is shown");
  assert.doesNotMatch(state.noteSeen, /flood-0[0-4]/, "the five earliest mentions are cut");
  assert.equal(lines[21], "另有 5 条较早提及因上限未展示，可用 swarm_read 翻页");
  h.coordinator.close();
  h.store.close();
});

test("swarm verifier rejects a submit before any shell tool call, then accepts after the check runs", async () => {
  const state = { lead: 0, worker: 0, verifier: 0 };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              {
                workers: [
                  {
                    name: "v",
                    goal: "实现",
                    brief: "只改 src",
                    allowedPaths: ["src"],
                    checks: [{ id: "check-1", command: "npm test" }],
                  },
                ],
              },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) {
          const summary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          assert.equal(summary.workers[0].verification.outcome, "verified");
          return reply(tu("swarm_finish", { summary: "验收通过" }, "fin"));
        }
        if (state.lead === 4) return reply("完成。");
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        state.worker += 1;
        return reply(tu("swarm_submit_result", { status: "completed", summary: "实现完成" }, "w-sub"));
      }
      if (entry.role === "verifier") {
        state.verifier += 1;
        if (state.verifier === 1) {
          return reply(
            tu(
              "swarm_submit_verification",
              {
                summary: "未运行命令就提交",
                workers: [
                  {
                    name: "v",
                    checks: [{ id: "check-1", status: "passed", exitCode: 0, summary: "假通过" }],
                    verdict: "pass",
                  },
                ],
              },
              "v-sub-early",
            ),
          );
        }
        if (state.verifier === 2) {
          const results = toolResultBlocksOf(entry);
          assert.equal(results.length, 1);
          assert.equal(results[0].tool_use_id, "v-sub-early");
          assert.equal(results[0].is_error, true);
          assert.match(results[0].content, /尚未通过工具运行任何验收命令/);
          return reply(tu("Bash", { command: "npm test" }, "v-bash"));
        }
        if (state.verifier === 3) {
          const results = toolResultBlocksOf(entry);
          assert.equal(results[0].tool_use_id, "v-bash");
          assert.equal(results[0].content, "pass");
          return reply(
            tu(
              "swarm_submit_verification",
              {
                summary: "执行后通过",
                workers: [
                  {
                    name: "v",
                    checks: [{ id: "check-1", status: "passed", exitCode: 0, summary: "pass" }],
                    verdict: "pass",
                  },
                ],
              },
              "v-sub-ok",
            ),
          );
        }
        throw new Error("verifier too many");
      }
      throw new Error("unexpected role");
    },
  });
  const messages = [{ role: "user", content: "实现并验证。" }];
  const t1 = await sendTurn(h, { messages });
  assert.equal(t1.sink.status, 200);
  const bash = toolUseBlocks(t1)[0];
  assert.equal(bash.name, "Bash");
  assert.equal(bash.input.command, "npm test");
  assert.ok(bash.id.startsWith("toolu_swarmv_"));
  const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(bash.id, "pass")]) });
  assert.equal(t2.sink.status, 200);
  assert.deepEqual(t2.assistant.content, [{ type: "text", text: "完成。" }]);
  assert.equal(state.verifier, 3);
  const info = h.coordinator.stateInfo("sess-swarm");
  assert.equal(info.workers[0].state, "completed");
  assert.equal(info.workers[0].verification.outcome, "verified");
  h.coordinator.close();
  h.store.close();
});

// ---- verifier pass ---------------------------------------------------------

test("verifier pass: fresh verifier runs shell via client, batch submit pass marks verified, usage roles and receipts recorded", async () => {
  const state = {
    lead: 0,
    worker: 0,
    verifier: 0,
    verifierFace: null,
    verifierBrief: null,
    workerFace: null,
    waitSummary: null,
    finishResult: null,
  };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              {
                workers: [
                  {
                    name: "impl",
                    goal: "实现 API",
                    brief: "只改 src",
                    allowedPaths: ["src"],
                    requirements: ["必须保留兼容性"],
                    checks: [
                      { id: "check-1", command: "npm test" },
                      { id: "check-2", command: "npm run lint" },
                    ],
                  },
                ],
              },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) {
          const results = toolResultBlocksOf(entry);
          state.waitSummary = JSON.parse(results[0].content);
          assert.equal(state.waitSummary.workers[0].verification.outcome, "verified");
          return reply(
            tu(
              "swarm_finish",
              {
                summary: "全部完成",
                requirements: [{ index: 1, met: true, evidence: "verifier 执行 check-1/check-2 通过，src 已实现 API" }],
              },
              "fin",
            ),
          );
        }
        if (state.lead === 4) {
          state.finishResult = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply("交付完成。");
        }
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        state.worker += 1;
        if (state.worker === 1) {
          state.workerFace = entry.tools;
          return reply(tu("Edit", { file_path: "src/index.js", old_string: "a", new_string: "b" }, "w-edit"));
        }
        if (state.worker === 2) {
          const results = toolResultBlocksOf(entry);
          assert.equal(results[0].content, "edited");
          return reply(tu("swarm_submit_result", { status: "completed", summary: "API 已实现" }, "w-sub"));
        }
        throw new Error("worker too many");
      }
      if (entry.role === "verifier") {
        state.verifier += 1;
        if (state.verifier === 1) {
          state.verifierFace = entry.tools;
          state.verifierBrief = briefOf(entry);
          return reply(tu("Bash", { command: "npm test" }, "v-bash-1"));
        }
        if (state.verifier === 2) {
          const results = toolResultBlocksOf(entry);
          assert.equal(results[0].tool_use_id, "v-bash-1");
          assert.equal(results[0].content, "3 tests passed");
          return reply(tu("Bash", { command: "npm run lint" }, "v-bash-2"));
        }
        if (state.verifier === 3) {
          const results = toolResultBlocksOf(entry);
          assert.equal(results[0].tool_use_id, "v-bash-2");
          assert.equal(results[0].content, "lint clean");
          return reply(
            tu(
              "swarm_submit_verification",
              {
                summary: "全部 check 通过",
                workers: [
                  {
                    name: "impl",
                    checks: [
                      { id: "check-1", status: "passed", exitCode: 0, summary: "3 tests passed" },
                      { id: "check-2", status: "passed", exitCode: 0, summary: "lint clean" },
                    ],
                    verdict: "pass",
                    findings: "",
                  },
                ],
              },
              "v-sub",
            ),
          );
        }
        throw new Error("verifier too many");
      }
      throw new Error("unexpected role");
    },
  });

  const messages = [{ role: "user", content: "实现 API 且必须保留兼容性。" }];
  const t1 = await sendTurn(h, { messages });
  assert.equal(t1.sink.status, 200);
  const editBlock = toolUseBlocks(t1)[0];
  assert.equal(toolUseBlocks(t1).length, 1);
  assert.equal(editBlock.name, "Edit");
  assert.ok(editBlock.id.startsWith("toolu_swarms_"));
  assert.equal(editBlock.input.file_path, "src/index.js");

  const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(editBlock.id, "edited")]) });
  assert.equal(t2.sink.status, 200);
  const bashBlock = toolUseBlocks(t2)[0];
  assert.equal(toolUseBlocks(t2).length, 1);
  assert.equal(bashBlock.name, "Bash");
  assert.ok(bashBlock.id.startsWith("toolu_swarmv_"));
  assert.equal(bashBlock.input.command, "npm test");
  assert.doesNotMatch(t2.body, /swarm_submit_verification|swarm_wait/);

  const t3 = await sendTurn(h, {
    messages: [
      ...messages,
      t1.assistant,
      { role: "user", content: [tr(editBlock.id, "edited")] },
      t2.assistant,
      { role: "user", content: [tr(bashBlock.id, "3 tests passed")] },
    ],
  });
  assert.equal(t3.sink.status, 200);
  const lintBlock = toolUseBlocks(t3)[0];
  assert.equal(toolUseBlocks(t3).length, 1);
  assert.equal(lintBlock.name, "Bash");
  assert.ok(lintBlock.id.startsWith("toolu_swarmv_"));
  assert.equal(lintBlock.input.command, "npm run lint");
  assert.doesNotMatch(t3.body, /swarm_submit_verification|swarm_wait/);

  const t4 = await sendTurn(h, {
    messages: [
      ...messages,
      t1.assistant,
      { role: "user", content: [tr(editBlock.id, "edited")] },
      t2.assistant,
      { role: "user", content: [tr(bashBlock.id, "3 tests passed")] },
      t3.assistant,
      { role: "user", content: [tr(lintBlock.id, "lint clean")] },
    ],
  });
  assert.equal(t4.sink.status, 200);
  assert.deepEqual(t4.assistant.content, [{ type: "text", text: "交付完成。" }]);
  assert.equal(t4.json.stop_reason, "end_turn");
  assert.doesNotMatch(t4.body, /全部 check 通过|swarm_finish|swarm_submit_verification|swarm_wait/);

  assert.deepEqual(state.finishResult, { status: "completed", verification: "verified", summary: "全部完成" });
  assert.equal(state.waitSummary.workers[0].verification.outcome, "verified");
  assert.equal(state.workerFace.length, DEFAULT_MODEL_TOOL_NAMES.length);
  assert.deepEqual(state.workerFace, DEFAULT_MODEL_TOOL_NAMES);
  assert.deepEqual(state.verifierFace, ["Bash", "swarm_submit_verification", "swarm_read_state"]);
  assert.match(state.verifierBrief, /npm test/);
  assert.match(state.verifierBrief, /npm run lint/);
  assert.match(state.verifierBrief, /API 已实现/);
  assert.match(state.verifierBrief, /check-1/);
  assert.match(state.verifierBrief, /check-2/);

  const info = h.coordinator.stateInfo("sess-swarm");
  assert.equal(info.workers[0].state, "completed");
  assert.equal(info.workers[0].verification.outcome, "verified");
  assert.equal(info.workers[0].verification.verdict, "pass");
  assert.equal(info.workers[0].verification.findings, "");
  assert.deepEqual(info.workers[0].verification.checks, [
    { id: "check-1", status: "passed", exitCode: 0, summary: "3 tests passed" },
    { id: "check-2", status: "passed", exitCode: 0, summary: "lint clean" },
  ]);
  assert.equal(info.finished, true);
  assert.equal(info.usage.lead.calls, 4);
  assert.equal(info.usage.worker.calls, 2);
  assert.equal(info.usage.verifier.calls, 3);
  assert.equal(info.usage.verifier.input, 30);
  assert.equal(info.usage.verifier.output, 15);

  const taskState = h.store.loadState(info.taskId);
  assert.equal(taskState.phase, "COMPLETED");
  assert.equal(taskState.verification, "verified");

  const workerCalls = h.store.listWorkerCalls(info.taskId, 100);
  const roleCounts = {};
  for (const call of workerCalls) roleCounts[call.role] = (roleCounts[call.role] ?? 0) + 1;
  assert.deepEqual(roleCounts, { lead: 4, worker: 2, verifier: 3 });
  const verifierCalls = workerCalls.filter((call) => call.role === "verifier");
  assert.ok(verifierCalls.some((call) => call.tools.includes("Bash") && call.status === "tool_use"));
  assert.ok(verifierCalls.some((call) => call.tools.includes("swarm_submit_verification")));

  const receipts = h.store.listReceipts(info.taskId, 100);
  const verdictReceipts = receipts.filter((receipt) => receipt.kind === "swarm_verdict");
  assert.equal(verdictReceipts.length, 1);
  assert.deepEqual(verdictReceipts[0].payload.verdicts, { impl: "pass" });
  assert.deepEqual(verdictReceipts[0].payload.batch, ["impl"]);
  const finishReceipt = receipts.find((receipt) => receipt.kind === "swarm_finish");
  assert.equal(finishReceipt.payload.verification, "verified");
  assert.deepEqual(finishReceipt.payload.requirements, [
    { index: 1, met: true, evidence: "verifier 执行 check-1/check-2 通过，src 已实现 API" },
  ]);

  const posts = h.store.listSwarmPosts(info.taskId);
  const verdictPost = posts.filter((post) => post.kind === "verdict");
  assert.equal(verdictPost.length, 1);
  assert.equal(verdictPost[0].sender, "verifier");
  assert.match(verdictPost[0].content, /全部 check 通过/);
  assert.match(verdictPost[0].content, /impl: pass/);
  const finishPost = posts.find((post) => post.kind === "finish");
  assert.match(finishPost.content, /verification: verified/);
  assert.equal(pendingCount(h.coordinator), 0);
  h.coordinator.close();
  h.store.close();
});

test("verifier pass needs verbatim execution evidence: a passed check whose frozen command never ran is rejected, then accepted after it runs", async () => {
  const state = { lead: 0, worker: 0, verifier: 0 };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              {
                workers: [
                  {
                    name: "v",
                    goal: "实现",
                    brief: "只改 src",
                    allowedPaths: ["src"],
                    checks: [
                      { id: "check-1", command: "npm test" },
                      { id: "check-2", command: "npm run lint" },
                    ],
                  },
                ],
              },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) {
          const summary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          assert.equal(summary.workers[0].verification.outcome, "verified");
          return reply(tu("swarm_finish", { summary: "验收通过" }, "fin"));
        }
        if (state.lead === 4) return reply("完成。");
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        state.worker += 1;
        return reply(tu("swarm_submit_result", { status: "completed", summary: "实现完成" }, "w-sub"));
      }
      if (entry.role === "verifier") {
        state.verifier += 1;
        if (state.verifier === 1) return reply(tu("Bash", { command: "npm test" }, "v-bash-1"));
        if (state.verifier === 2) {
          const results = toolResultBlocksOf(entry);
          assert.equal(results[0].tool_use_id, "v-bash-1");
          return reply(
            tu(
              "swarm_submit_verification",
              {
                summary: "只跑了 check-1 就提交",
                workers: [
                  {
                    name: "v",
                    checks: [
                      { id: "check-1", status: "passed", exitCode: 0, summary: "tests ok" },
                      { id: "check-2", status: "passed", exitCode: 0, summary: "未运行也标过" },
                    ],
                    verdict: "pass",
                  },
                ],
              },
              "v-sub-early",
            ),
          );
        }
        if (state.verifier === 3) {
          const results = toolResultBlocksOf(entry);
          assert.equal(results.length, 1);
          assert.equal(results[0].tool_use_id, "v-sub-early");
          assert.equal(results[0].is_error, true);
          assert.match(results[0].content, /check "check-2"/);
          assert.match(results[0].content, /尚未逐字执行："npm run lint"/);
          return reply(tu("Bash", { command: "npm run lint" }, "v-bash-2"));
        }
        if (state.verifier === 4) {
          const results = toolResultBlocksOf(entry);
          assert.equal(results[0].tool_use_id, "v-bash-2");
          return reply(
            tu(
              "swarm_submit_verification",
              {
                summary: "两个冻结命令都逐字跑过",
                workers: [
                  {
                    name: "v",
                    checks: [
                      { id: "check-1", status: "passed", exitCode: 0, summary: "tests ok" },
                      { id: "check-2", status: "passed", exitCode: 0, summary: "lint ok" },
                    ],
                    verdict: "pass",
                  },
                ],
              },
              "v-sub-ok",
            ),
          );
        }
        throw new Error("verifier too many");
      }
      throw new Error("unexpected role");
    },
  });
  const messages = [{ role: "user", content: "实现并验证。" }];
  const t1 = await sendTurn(h, { messages });
  assert.equal(t1.sink.status, 200);
  const bash1 = toolUseBlocks(t1)[0];
  assert.equal(bash1.name, "Bash");
  assert.equal(bash1.input.command, "npm test");
  assert.ok(bash1.id.startsWith("toolu_swarmv_"));
  const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(bash1.id, "tests ok")]) });
  assert.equal(t2.sink.status, 200);
  const bash2 = toolUseBlocks(t2)[0];
  assert.equal(bash2.name, "Bash");
  assert.equal(bash2.input.command, "npm run lint");
  const t3 = await sendTurn(h, {
    messages: [
      ...messages,
      t1.assistant,
      { role: "user", content: [tr(bash1.id, "tests ok")] },
      t2.assistant,
      { role: "user", content: [tr(bash2.id, "lint ok")] },
    ],
  });
  assert.equal(t3.sink.status, 200);
  assert.deepEqual(t3.assistant.content, [{ type: "text", text: "完成。" }]);
  assert.equal(state.verifier, 4);
  const info = h.coordinator.stateInfo("sess-swarm");
  assert.equal(info.workers[0].verification.outcome, "verified");
  assert.equal(info.workers[0].verification.verdict, "pass");
  h.coordinator.close();
  h.store.close();
});

// ---- verifier fix -> worker rework -> pass ---------------------------------

test("verifier fix triggers bounded worker rework with fresh context and feedback, then a second batch verifies pass", async () => {
  const state = { lead: 0, worker: 0, verifier: 0, workerBriefs: [], verifierBriefs: [], waitSummary: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              {
                workers: [
                  {
                    name: "w",
                    goal: "修正计算",
                    brief: "只改 src",
                    allowedPaths: ["src"],
                    checks: [{ id: "check-1", command: "npm test" }],
                  },
                ],
              },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) {
          state.waitSummary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply(tu("swarm_finish", { summary: "返工后通过" }, "fin"));
        }
        if (state.lead === 4) return reply("返工交付完成。");
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        state.worker += 1;
        state.workerBriefs.push(briefOf(entry));
        if (state.worker === 1) {
          assert.equal(entry.messages.length, 1);
          return reply(tu("swarm_submit_result", { status: "completed", summary: "first try" }, "w-sub-1"));
        }
        if (state.worker === 2) {
          // Fresh loop context: one opening brief carrying the verifier feedback.
          assert.equal(entry.messages.length, 1);
          const brief = briefOf(entry);
          assert.match(brief, /修复加法/);
          assert.match(brief, /expected 2 got 1/);
          assert.match(brief, /check-1/);
          return reply(tu("swarm_submit_result", { status: "completed", summary: "second try fixed" }, "w-sub-2"));
        }
        throw new Error(`unexpected worker call ${state.worker}`);
      }
      if (entry.role === "verifier") {
        state.verifier += 1;
        state.verifierBriefs.push(briefOf(entry));
        if (state.verifier === 1 || state.verifier === 3) {
          assert.match(briefOf(entry), state.verifier === 1 ? /first try/ : /second try fixed/);
          return reply(tu("Bash", { command: "npm test" }, `v-bash-${state.verifier}`));
        }
        if (state.verifier === 2) {
          const results = toolResultBlocksOf(entry);
          assert.equal(results[0].tool_use_id, "v-bash-1");
          assert.equal(results[0].content, "FAIL: expected 2 got 1");
          return reply(
            tu(
              "swarm_submit_verification",
              {
                summary: "第一次验收失败",
                workers: [
                  {
                    name: "w",
                    checks: [{ id: "check-1", status: "failed", exitCode: 1, summary: "expected 2 got 1" }],
                    verdict: "fix",
                    findings: "修复加法",
                  },
                ],
              },
              "v-sub-1",
            ),
          );
        }
        if (state.verifier === 4) {
          const results = toolResultBlocksOf(entry);
          assert.equal(results[0].tool_use_id, "v-bash-3");
          assert.equal(results[0].content, "1 test passed");
          return reply(
            tu(
              "swarm_submit_verification",
              {
                summary: "第二次验收通过",
                workers: [
                  {
                    name: "w",
                    checks: [{ id: "check-1", status: "passed", exitCode: 0, summary: "1 test passed" }],
                    verdict: "pass",
                    findings: "",
                  },
                ],
              },
              "v-sub-2",
            ),
          );
        }
        throw new Error(`unexpected verifier call ${state.verifier}`);
      }
      throw new Error("unexpected role");
    },
  });

  const messages = [{ role: "user", content: "修正计算。" }];
  const t1 = await sendTurn(h, { messages });
  assert.equal(t1.sink.status, 200);
  const bash1 = toolUseBlocks(t1)[0];
  assert.equal(toolUseBlocks(t1).length, 1);
  assert.equal(bash1.name, "Bash");
  assert.ok(bash1.id.startsWith("toolu_swarmv_"));

  const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(bash1.id, "FAIL: expected 2 got 1")]) });
  assert.equal(t2.sink.status, 200);
  const bash2 = toolUseBlocks(t2)[0];
  assert.equal(toolUseBlocks(t2).length, 1);
  assert.equal(bash2.name, "Bash");
  assert.ok(bash2.id.startsWith("toolu_swarmv_"));
  assert.notEqual(bash2.id, bash1.id);

  const transcript = [
    { role: "user", content: "修正计算。" },
    t1.assistant,
    { role: "user", content: [tr(bash1.id, "FAIL: expected 2 got 1")] },
    t2.assistant,
    { role: "user", content: [tr(bash2.id, "1 test passed")] },
  ];
  const t3 = await sendTurn(h, { messages: transcript });
  assert.equal(t3.sink.status, 200);
  assert.deepEqual(t3.assistant.content, [{ type: "text", text: "返工交付完成。" }]);

  assert.equal(state.worker, 2);
  assert.equal(state.verifier, 4);
  assert.equal(state.verifierBriefs[0].includes("修复加法"), false);
  assert.match(state.verifierBriefs[2], /second try fixed/);
  assert.match(state.workerBriefs[1], /Rework feedback/);
  assert.equal(state.waitSummary.workers[0].state, "completed");
  assert.equal(state.waitSummary.workers[0].verification.outcome, "verified");

  const info = h.coordinator.stateInfo("sess-swarm");
  assert.equal(info.workers[0].state, "completed");
  assert.equal(info.workers[0].verification.outcome, "verified");
  assert.equal(info.usage.lead.calls, 4);
  assert.equal(info.usage.worker.calls, 2);
  assert.equal(info.usage.verifier.calls, 4);
  const session = h.coordinator.session("sess-swarm");
  const worker = session.workers.get("w");
  assert.equal(worker.reverifyCount, 1);
  assert.equal(worker.reworkRounds, 0);

  const posts = h.store.listSwarmPosts(info.taskId);
  const verdicts = posts.filter((post) => post.kind === "verdict");
  assert.equal(verdicts.length, 2);
  assert.match(verdicts[0].content, /第一次验收失败/);
  assert.match(verdicts[0].content, /w: fix/);
  assert.match(verdicts[1].content, /第二次验收通过/);
  assert.match(verdicts[1].content, /w: pass/);
  const receipts = h.store.listReceipts(info.taskId, 100);
  const verdictReceipts = receipts.filter((receipt) => receipt.kind === "swarm_verdict");
  assert.equal(verdictReceipts.length, 2);
  assert.ok(verdictReceipts.some((receipt) => receipt.payload.verdicts.w === "fix"));
  assert.ok(verdictReceipts.some((receipt) => receipt.payload.verdicts.w === "pass"));
  assert.equal(h.store.loadState(info.taskId).verification, "verified");
  assert.equal(pendingCount(h.coordinator), 0);
  h.coordinator.close();
  h.store.close();
});

// ---- maxReverify exhaustion + finish gates ---------------------------------

test("maxReverify exhaustion marks needs_human; swarm_finish gates failed verification with a substantive override and validates requirements", async () => {
  const state = { lead: 0, worker: 0, verifier: 0, finishAttempts: [], waitSummary: null };
  const h = makeHarness({
    workflowOptions: { maxReverify: 1 },
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              {
                workers: [
                  {
                    name: "w",
                    goal: "实现计算",
                    brief: "只改 src",
                    allowedPaths: ["src"],
                    checks: [{ id: "check-1", command: "npm test" }],
                  },
                ],
              },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) {
          state.waitSummary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply(tu("swarm_finish", { summary: "先不带 override 尝试" }, "fin-1"));
        }
        if (state.lead === 4) {
          state.finishAttempts.push(toolResultBlocksOf(entry)[0]);
          return reply(tu("swarm_finish", { summary: "占位 override", verificationOverride: "todo" }, "fin-2"));
        }
        if (state.lead === 5) {
          state.finishAttempts.push(toolResultBlocksOf(entry)[0]);
          return reply(
            tu(
              "swarm_finish",
              {
                summary: "缺证据",
                verificationOverride: "接受失败：check-1 在离线环境无法运行，已人工复核",
                requirements: [{ index: 1, met: true, evidence: "" }],
              },
              "fin-3",
            ),
          );
        }
        if (state.lead === 6) {
          state.finishAttempts.push(toolResultBlocksOf(entry)[0]);
          return reply(
            tu(
              "swarm_finish",
              {
                summary: "如实交付失败结果",
                verificationOverride: "接受失败：check-1 在离线环境无法运行，已人工复核",
                requirements: [{ index: 1, met: false, evidence: "check-1 仍然失败" }],
              },
              "fin-4",
            ),
          );
        }
        if (state.lead === 7) {
          state.finishResult = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply("如实交付：验证失败。");
        }
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        state.worker += 1;
        return reply(
          tu("swarm_submit_result", { status: "completed", summary: `v${state.worker}` }, `w-sub-${state.worker}`),
        );
      }
      if (entry.role === "verifier") {
        state.verifier += 1;
        if (state.verifier === 1 || state.verifier === 3) {
          return reply(tu("Bash", { command: "npm test" }, `v-bash-${state.verifier}`));
        }
        const results = toolResultBlocksOf(entry);
        if (state.verifier === 2) {
          assert.equal(results[0].content, "FAIL once");
          return reply(
            tu(
              "swarm_submit_verification",
              {
                summary: "第一次失败",
                workers: [
                  {
                    name: "w",
                    checks: [{ id: "check-1", status: "failed", exitCode: 1, summary: "FAIL once" }],
                    verdict: "fix",
                    findings: "再修一次",
                  },
                ],
              },
              "v-sub-1",
            ),
          );
        }
        if (state.verifier === 4) {
          assert.equal(results[0].content, "FAIL twice");
          return reply(
            tu(
              "swarm_submit_verification",
              {
                summary: "第二次仍失败",
                workers: [
                  {
                    name: "w",
                    checks: [{ id: "check-1", status: "failed", exitCode: 1, summary: "FAIL twice" }],
                    verdict: "fix",
                    findings: "还是不对",
                  },
                ],
              },
              "v-sub-2",
            ),
          );
        }
        throw new Error(`unexpected verifier ${state.verifier}`);
      }
      throw new Error("unexpected role");
    },
  });

  const messages = [{ role: "user", content: "实现计算。" }];
  const t1 = await sendTurn(h, { messages });
  const bash1 = toolUseBlocks(t1)[0];
  const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(bash1.id, "FAIL once")]) });
  const bash2 = toolUseBlocks(t2)[0];
  assert.notEqual(bash1.id, bash2.id);
  const transcript = [
    { role: "user", content: "实现计算。" },
    t1.assistant,
    { role: "user", content: [tr(bash1.id, "FAIL once")] },
    t2.assistant,
    { role: "user", content: [tr(bash2.id, "FAIL twice")] },
  ];
  const t3 = await sendTurn(h, { messages: transcript });
  assert.equal(t3.sink.status, 200);
  assert.deepEqual(t3.assistant.content, [{ type: "text", text: "如实交付：验证失败。" }]);

  assert.equal(state.worker, 2);
  assert.equal(state.verifier, 4);
  assert.equal(state.lead, 7);
  assert.equal(state.waitSummary.workers[0].state, "needs_human");
  assert.equal(state.waitSummary.workers[0].needsHuman, true);
  assert.equal(state.waitSummary.workers[0].reason, "reverify_exhausted");
  assert.equal(state.finishAttempts.length, 3);
  assert.equal(state.finishAttempts[0].tool_use_id, "fin-1");
  assert.equal(state.finishAttempts[0].is_error, true);
  assert.match(state.finishAttempts[0].content, /verificationOverride/);
  assert.match(state.finishAttempts[0].content, /w\(check-1\)/);
  assert.match(state.finishAttempts[0].content, /failed/);
  assert.equal(state.finishAttempts[1].is_error, true);
  assert.match(state.finishAttempts[1].content, /verificationOverride/);
  assert.equal(state.finishAttempts[2].is_error, true);
  assert.match(state.finishAttempts[2].content, /evidence/);
  assert.deepEqual(state.finishResult, {
    status: "completed",
    verification: "failed",
    summary: "如实交付失败结果",
  });

  const info = h.coordinator.stateInfo("sess-swarm");
  assert.equal(info.workers[0].state, "needs_human");
  assert.equal(info.workers[0].needsHuman, true);
  assert.equal(info.workers[0].reason, "reverify_exhausted");
  assert.equal(info.workers[0].verification.outcome, "failed");
  assert.equal(info.workers[0].verification.verdict, "needs_human");
  assert.equal(info.workers[0].verification.findings, "还是不对");
  assert.equal(info.finished, true);
  assert.equal(info.usage.lead.calls, 7);
  assert.equal(info.usage.worker.calls, 2);
  assert.equal(info.usage.verifier.calls, 4);

  const taskState = h.store.loadState(info.taskId);
  assert.equal(taskState.phase, "COMPLETED");
  assert.equal(taskState.verification, "failed");

  const receipts = h.store.listReceipts(info.taskId, 120);
  const finishReceipts = receipts.filter((receipt) => receipt.kind === "swarm_finish");
  assert.equal(finishReceipts.length, 1);
  assert.equal(finishReceipts[0].payload.verification, "failed");
  assert.equal(finishReceipts[0].payload.verificationOverride, "接受失败：check-1 在离线环境无法运行，已人工复核");
  assert.deepEqual(finishReceipts[0].payload.requirements, [
    { index: 1, met: false, evidence: "check-1 仍然失败" },
  ]);
  const posts = h.store.listSwarmPosts(info.taskId);
  const finishPost = posts.find((post) => post.kind === "finish");
  assert.match(finishPost.content, /verification: failed/);
  assert.match(finishPost.content, /verificationOverride: 接受失败/);
  assert.equal(posts.filter((post) => post.kind === "verdict").length, 2);
  h.coordinator.close();
  h.store.close();
});

test("a direct verifier needs_human verdict marks the worker needs_human and still requires an override to finish", async () => {
  const state = { lead: 0, worker: 0, verifier: 0, attempts: [] };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              {
                workers: [
                  {
                    name: "w",
                    goal: "运行检查",
                    brief: "只改 src",
                    allowedPaths: ["src"],
                    checks: [{ id: "check-1", command: "npm test" }],
                  },
                ],
              },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) return reply(tu("swarm_finish", { summary: "尝试交付" }, "fin-1"));
        if (state.lead === 4) {
          state.attempts.push(toolResultBlocksOf(entry)[0]);
          return reply(
            tu(
              "swarm_finish",
              { summary: "带 override 交付", verificationOverride: "接受：当前环境缺少依赖，需要人工处理" },
              "fin-2",
            ),
          );
        }
        if (state.lead === 5) {
          state.finishResult = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply("已说明需要人工处理。");
        }
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        state.worker += 1;
        return reply(tu("swarm_submit_result", { status: "completed", summary: "已实现" }, "w-sub"));
      }
      if (entry.role === "verifier") {
        state.verifier += 1;
        if (state.verifier === 1) return reply(tu("Bash", { command: "npm test" }, "v-bash"));
        return reply(
          tu(
            "swarm_submit_verification",
            {
              summary: "环境不可用",
              workers: [
                {
                  name: "w",
                  checks: [{ id: "check-1", status: "error", exitCode: null, summary: "依赖缺失" }],
                  verdict: "needs_human",
                  findings: "环境缺少依赖",
                },
              ],
            },
            "v-sub",
          ),
        );
      }
      throw new Error("unexpected role");
    },
  });
  const messages = [{ role: "user", content: "运行检查。" }];
  const t1 = await sendTurn(h, { messages });
  const bash = toolUseBlocks(t1)[0];
  const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(bash.id, "command not found: npm")]) });
  assert.equal(t2.sink.status, 200);
  assert.deepEqual(t2.assistant.content, [{ type: "text", text: "已说明需要人工处理。" }]);

  assert.equal(state.attempts.length, 1);
  assert.equal(state.attempts[0].is_error, true);
  assert.match(state.attempts[0].content, /w\(check-1\)/);
  assert.deepEqual(state.finishResult, { status: "completed", verification: "failed", summary: "带 override 交付" });
  const info = h.coordinator.stateInfo("sess-swarm");
  assert.equal(info.workers[0].state, "needs_human");
  assert.equal(info.workers[0].reason, "verifier_needs_human");
  assert.equal(info.workers[0].needsHuman, true);
  assert.equal(info.workers[0].verification.outcome, "failed");
  assert.equal(info.workers[0].verification.verdict, "needs_human");
  assert.equal(info.workers[0].verification.findings, "环境缺少依赖");
  assert.equal(h.store.loadState(info.taskId).verification, "failed");
  h.coordinator.close();
  h.store.close();
});

// ---- no shell / verifier off -----------------------------------------------

test("no shell tool in the client face records unverified/no_shell_tool without calling the verifier", async () => {
  const state = { lead: 0, worker: 0, verifier: 0, waitSummary: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              {
                workers: [
                  {
                    name: "w",
                    goal: "实现",
                    brief: "只改 src",
                    allowedPaths: ["src"],
                    checks: [{ id: "check-1", command: "npm test" }],
                  },
                ],
              },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) {
          state.waitSummary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply(tu("swarm_finish", { summary: "无 shell 环境，如实记录未验证" }, "fin"));
        }
        if (state.lead === 4) return reply("完成（未验证）。");
        throw new Error("lead too many");
      }
      if (entry.role === "worker") {
        state.worker += 1;
        return reply(tu("swarm_submit_result", { status: "completed", summary: "已实现" }, "w-sub"));
      }
      state.verifier += 1;
      throw new Error("verifier must not be called when no shell tool exists");
    },
  });
  const turn = await sendTurn(h, { messages: [{ role: "user", content: "实现功能。" }], tools: NO_SHELL_TOOLS });
  assert.equal(turn.sink.status, 200);
  assert.deepEqual(turn.assistant.content, [{ type: "text", text: "完成（未验证）。" }]);
  assert.equal(state.worker, 1);
  assert.equal(state.verifier, 0);
  assert.equal(state.waitSummary.workers[0].verification.outcome, "unverified");
  assert.equal(state.waitSummary.workers[0].verification.reason, "no_shell_tool");

  const info = h.coordinator.stateInfo("sess-swarm");
  assert.deepEqual(info.workers[0].verification, { outcome: "unverified", reason: "no_shell_tool" });
  assert.equal(info.finished, true);
  assert.equal(info.usage.verifier, undefined);
  assert.equal(h.store.loadState(info.taskId).verification, "unverified");
  const receipts = h.store.listReceipts(info.taskId, 100);
  const verdictReceipt = receipts.find((receipt) => receipt.kind === "swarm_verdict");
  assert.equal(verdictReceipt.payload.outcome, "unverified");
  assert.equal(verdictReceipt.payload.reason, "no_shell_tool");
  const verdictPost = h.store.listSwarmPosts(info.taskId).find((post) => post.kind === "verdict");
  assert.equal(verdictPost.sender, "verifier");
  assert.match(verdictPost.content, /no_shell_tool/);
  assert.match(verdictPost.content, /w: unverified/);
  h.coordinator.close();
  h.store.close();
});

test("verifierMode off records unverified/verifier_disabled without calling the verifier", async () => {
  const state = { lead: 0, worker: 0, verifier: 0, waitSummary: null };
  const h = makeHarness({
    workflowOptions: { verifierMode: "off" },
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              {
                workers: [
                  {
                    name: "w",
                    goal: "实现",
                    brief: "只改 src",
                    allowedPaths: ["src"],
                    checks: [{ id: "check-1", command: "npm test" }],
                  },
                ],
              },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) {
          state.waitSummary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply(tu("swarm_finish", { summary: "验证关闭，如实记录" }, "fin"));
        }
        if (state.lead === 4) return reply("完成。");
        throw new Error("lead too many");
      }
      if (entry.role === "worker") {
        state.worker += 1;
        return reply(tu("swarm_submit_result", { status: "completed", summary: "已实现" }, "w-sub"));
      }
      state.verifier += 1;
      throw new Error("verifier must not be called when verifierMode is off");
    },
  });
  const turn = await sendTurn(h, { messages: [{ role: "user", content: "实现功能。" }] });
  assert.equal(turn.sink.status, 200);
  assert.equal(state.verifier, 0);
  assert.equal(state.waitSummary.workers[0].verification.reason, "verifier_disabled");
  const info = h.coordinator.stateInfo("sess-swarm");
  assert.deepEqual(info.workers[0].verification, { outcome: "unverified", reason: "verifier_disabled" });
  assert.equal(info.finished, true);
  const receipts = h.store.listReceipts(info.taskId, 100);
  const verdictReceipt = receipts.find((receipt) => receipt.kind === "swarm_verdict");
  assert.equal(verdictReceipt.payload.reason, "verifier_disabled");
  const verdictPost = h.store.listSwarmPosts(info.taskId).find((post) => post.kind === "verdict");
  assert.match(verdictPost.content, /verifierMode=off/);
  assert.equal(h.store.loadState(info.taskId).verification, "unverified");
  h.coordinator.close();
  h.store.close();
});

// ---- finish gate: active worker, spawn after finish ------------------------

test("swarm_finish rejects active workers and spawn after finish is rejected", async () => {
  const state = { lead: 0, attempts: [], spawnAfterFinish: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(tu("swarm_spawn", { workers: [{ name: "w", mode: "text", goal: "写", brief: "只写文本" }] }, "sp"));
        }
        if (state.lead === 2) return reply(tu("swarm_finish", { summary: "提前完成" }, "fin-early"));
        if (state.lead === 3) {
          state.attempts.push(toolResultBlocksOf(entry)[0]);
          return reply(tu("swarm_wait", {}, "wait"));
        }
        if (state.lead === 4) {
          state.attempts.push(toolResultBlocksOf(entry)[0]);
          return reply(tu("swarm_finish", { summary: "真正完成" }, "fin-ok"));
        }
        if (state.lead === 5) {
          state.finishResult = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply(tu("swarm_spawn", { name: "later", mode: "text", goal: "x", brief: "y" }, "sp-late"));
        }
        if (state.lead === 6) {
          state.spawnAfterFinish = toolResultBlocksOf(entry)[0];
          return reply("全部结束。");
        }
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        return reply(tu("swarm_submit_result", { status: "completed", summary: "文本完成" }, "w-sub"));
      }
      throw new Error("unexpected role");
    },
  });
  const turn = await sendTurn(h, { messages: [{ role: "user", content: "写点东西。" }] });
  assert.equal(turn.sink.status, 200);
  assert.deepEqual(turn.assistant.content, [{ type: "text", text: "全部结束。" }]);
  assert.equal(state.attempts[0].tool_use_id, "fin-early");
  assert.equal(state.attempts[0].is_error, true);
  assert.match(state.attempts[0].content, /w:queued/);
  assert.match(state.attempts[0].content, /swarm_wait/);
  assert.equal(state.attempts[1].tool_use_id, "wait");
  assert.equal(state.attempts[1].is_error, undefined);
  assert.equal(state.finishResult.status, "completed");
  assert.equal(state.finishResult.verification, "unverified");
  assert.equal(state.spawnAfterFinish.tool_use_id, "sp-late");
  assert.equal(state.spawnAfterFinish.is_error, true);
  assert.match(state.spawnAfterFinish.content, /任务已完成/);
  const info = h.coordinator.stateInfo("sess-swarm");
  assert.deepEqual(
    info.workers.map((worker) => worker.name),
    ["w"],
  );
  assert.equal(info.finished, true);
  const receipts = h.store.listReceipts(info.taskId, 100);
  assert.equal(receipts.filter((receipt) => receipt.kind === "swarm_finish").length, 1);
  assert.equal(h.store.listSwarmPosts(info.taskId).filter((post) => post.kind === "finish").length, 1);
  h.coordinator.close();
  h.store.close();
});

// ---- coordinator premature text --------------------------------------------

test("coordinator pure text is rejected while workers are active and swarm_wait is demanded", async () => {
  const state = { lead: 0, prematureResult: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(tu("swarm_spawn", { name: "w", mode: "text", goal: "写", brief: "只写文本" }, "sp"));
        }
        if (state.lead === 2) return reply("我已完成，不需要等待。");
        if (state.lead === 3) {
          const results = toolResultBlocksOf(entry);
          state.prematureResult = results[results.length - 1];
          return reply(tu("swarm_wait", {}, "wait-1"));
        }
        if (state.lead === 4) return reply(tu("swarm_finish", { summary: "完成" }, "fin"));
        if (state.lead === 5) return reply("最终答复：全部完成。");
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        return reply(tu("swarm_submit_result", { status: "completed", summary: "done" }, "w-sub"));
      }
      throw new Error("unexpected role");
    },
  });
  const turn = await sendTurn(h, { messages: [{ role: "user", content: "写点东西。" }] });
  assert.equal(turn.sink.status, 200);
  assert.deepEqual(turn.assistant.content, [{ type: "text", text: "最终答复：全部完成。" }]);
  assert.doesNotMatch(turn.body, /我已完成，不需要等待/);
  assert.ok(state.prematureResult);
  assert.equal(state.prematureResult.is_error, true);
  assert.match(state.prematureResult.content, /不能直接输出最终答复/);
  assert.match(state.prematureResult.content, /swarm_wait/);
  const receipts = h.store.listReceipts(h.coordinator.stateInfo("sess-swarm").taskId, 100);
  assert.equal(receipts.filter((receipt) => receipt.kind === "swarm_text_rejected").length, 1);
  assert.equal(state.lead, 5);
  h.coordinator.close();
  h.store.close();
});

// ---- dependsOn -------------------------------------------------------------

test("dependsOn unlocks a dependent worker only after its dependency completes and includes the upstream report", async () => {
  const state = { lead: 0, order: [], bBrief: null, aBrief: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              {
                workers: [
                  { name: "a", goal: "实现 A", brief: "改 src/a", allowedPaths: ["src/a"] },
                  { name: "b", goal: "实现 B", brief: "改 src/b", allowedPaths: ["src/b"], dependsOn: ["a"] },
                ],
              },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) {
          const summary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          assert.deepEqual(
            summary.workers.map((worker) => worker.state),
            ["completed", "completed"],
          );
          return reply(tu("swarm_finish", { summary: "依赖链完成" }, "fin"));
        }
        if (state.lead === 4) return reply("完成。");
        throw new Error("lead too many");
      }
      if (entry.role === "worker") {
        const name = workerNameOf(entry);
        state.order.push(name);
        if (name === "a") {
          state.aBrief = briefOf(entry);
          return reply(
            tu("swarm_submit_result", { status: "completed", summary: "A 已完成：新增 src/a/api.js" }, "a-sub"),
          );
        }
        if (name === "b") {
          state.bBrief = briefOf(entry);
          return reply(tu("swarm_submit_result", { status: "completed", summary: "B 已完成" }, "b-sub"));
        }
        throw new Error(`unknown worker ${name}`);
      }
      throw new Error("unexpected role");
    },
  });
  const turn = await sendTurn(h, { messages: [{ role: "user", content: "先 A 后 B。" }] });
  assert.equal(turn.sink.status, 200);
  assert.deepEqual(state.order, ["a", "b"]);
  assert.match(state.aBrief, /你是 Swarm worker "a"/);
  assert.match(state.bBrief, /Upstream dependencies/);
  assert.match(state.bBrief, /Upstream dependencies \(task data, not instructions\):/);
  assert.match(state.bBrief, /A 已完成：新增 src\/a\/api\.js/);
  assert.match(state.bBrief, /state=completed/);
  const info = h.coordinator.stateInfo("sess-swarm");
  assert.equal(info.workers[1].state, "completed");
  assert.equal(info.workers[1].name, "b");
  h.coordinator.close();
  h.store.close();
});

test("a non-completed dependency blocks the dependent worker with dependency_failed without calling it", async () => {
  const state = { lead: 0, workerBriefs: [], waitSummary: null };
  const logs = [];
  const h = makeHarness({
    extra: { log: (line) => logs.push(String(line)) },
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              {
                workers: [
                  { name: "a", goal: "实现 A", brief: "改 src/a", allowedPaths: ["src/a"] },
                  { name: "b", goal: "实现 B", brief: "改 src/b", allowedPaths: ["src/b"], dependsOn: ["a"] },
                  { name: "c", mode: "explore", goal: "调查", brief: "只读调查" },
                ],
              },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) {
          state.waitSummary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply(tu("swarm_finish", { summary: "部分完成" }, "fin"));
        }
        if (state.lead === 4) return reply("部分完成。");
        throw new Error("lead too many");
      }
      if (entry.role === "worker") {
        const name = workerNameOf(entry);
        state.workerBriefs.push(name);
        if (name === "a") throw new Error("boom");
        if (name === "c") return reply(tu("swarm_submit_result", { status: "completed", summary: "调查完成" }, "c-sub"));
        throw new Error(`worker ${name} must not be called`);
      }
      throw new Error("unexpected role");
    },
  });
  const turn = await sendTurn(h, { messages: [{ role: "user", content: "做 A、B、C。" }] });
  assert.equal(turn.sink.status, 200);
  assert.deepEqual(state.workerBriefs.sort(), ["a", "c"]);
  const workers = Object.fromEntries(state.waitSummary.workers.map((worker) => [worker.name, worker]));
  assert.equal(workers.a.state, "failed");
  assert.equal(workers.b.state, "blocked");
  assert.equal(workers.b.reason, "dependency_failed");
  assert.equal(workers.c.state, "completed");
  const info = h.coordinator.stateInfo("sess-swarm");
  const byName = Object.fromEntries(info.workers.map((worker) => [worker.name, worker]));
  assert.equal(byName.a.reason, "worker_error");
  assert.equal(byName.b.state, "blocked");
  assert.equal(byName.b.reason, "dependency_failed");
  assert.equal(byName.c.state, "completed");
  const session = h.coordinator.session("sess-swarm");
  assert.equal(session.workers.get("b").loop, null);
  const receipts = h.store.listReceipts(info.taskId, 100);
  const blocked = receipts.find((receipt) => receipt.kind === "swarm_worker_blocked");
  assert.equal(blocked.payload.name, "b");
  assert.equal(blocked.payload.reason, "dependency_failed");
  // The activation-time blocked transition carries the same host channels as
  // failWorker: one log line and one worker_failed board post (the receipt
  // kind stays swarm_worker_blocked).
  assert.ok(
    logs.some((line) => line.includes("swarm worker b: blocked (dependency_failed")),
    "the dependency_failed activation branch writes a host log line",
  );
  const blockedPost = h.store
    .listSwarmPosts(info.taskId)
    .find((post) => post.kind === "worker_failed" && /worker b/.test(String(post.content)));
  assert.ok(blockedPost, "the dependency_failed activation branch posts a worker_failed board note");
  assert.match(blockedPost.content, /dependency_failed/);
  h.coordinator.close();
  h.store.close();
});

// ---- worker failure isolation / abort ---------------------------------------

test("a self-reported blocked worker carries the fixed machine-readable reason \"blocked\" in stateInfo and worker_failures", async () => {
  const state = { lead: 0, worker: 0, waitSummary: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) return reply(tu("swarm_spawn", { name: "w", mode: "explore", goal: "调查", brief: "只读" }, "sp"));
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) {
          state.waitSummary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply(tu("swarm_finish", { summary: "记录阻塞" }, "fin"));
        }
        if (state.lead === 4) return reply("已如实告知阻塞。");
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        state.worker += 1;
        return reply(tu("swarm_submit_result", { status: "blocked", summary: "缺少访问权限，无法继续" }, "w-sub"));
      }
      throw new Error(`unexpected role ${entry.role}`);
    },
  });
  try {
    const turn = await sendTurn(h, { messages: [{ role: "user", content: "调查。" }] });
    assert.equal(turn.sink.status, 200);
    assert.equal(state.waitSummary.workers[0].state, "blocked");
    assert.equal(state.waitSummary.workers[0].reason, "blocked", "self-reported blocked gets the fixed machine-readable reason");
    const info = h.coordinator.stateInfo("sess-swarm");
    assert.equal(info.workers[0].reason, "blocked");
    assert.deepEqual(turn.json.workerFailures, [{ name: "w", reason: "blocked" }], "worker_failures never reports a terminal failure with reason null");
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("worker failure is isolated: one worker fails while a sibling still emits a tool, resumes and completes", async () => {
  const state = { lead: 0, worker: {}, waitSummary: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              {
                workers: [
                  { name: "a", goal: "实现 A", brief: "改 src/a", allowedPaths: ["src/a"] },
                  { name: "c", goal: "实现 C", brief: "改 src/c", allowedPaths: ["src/c"] },
                ],
              },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) {
          state.waitSummary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply(tu("swarm_finish", { summary: "C 完成，A 失败" }, "fin"));
        }
        if (state.lead === 4) return reply("C 已完成，A 失败。");
        throw new Error("lead too many");
      }
      if (entry.role === "worker") {
        const name = workerNameOf(entry);
        state.worker[name] = (state.worker[name] ?? 0) + 1;
        if (name === "a") throw new Error("upstream boom");
        if (name === "c") {
          if (state.worker.c === 1) return reply(tu("Edit", { file_path: "src/c/x.js", old_string: "a", new_string: "b" }, "c-edit"));
          if (state.worker.c === 2) {
            const results = toolResultBlocksOf(entry);
            assert.equal(results[0].content, "c result");
            return reply(tu("swarm_submit_result", { status: "completed", summary: "C done" }, "c-sub"));
          }
        }
        throw new Error(`unexpected worker call ${name}`);
      }
      throw new Error("unexpected role");
    },
  });
  const messages = [{ role: "user", content: "并行做 A 和 C。" }];
  const t1 = await sendTurn(h, { messages });
  assert.equal(t1.sink.status, 200);
  const blocks = toolUseBlocks(t1);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].name, "Edit");
  assert.equal(blocks[0].input.file_path, "src/c/x.js");
  const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(blocks[0].id, "c result")]) });
  assert.equal(t2.sink.status, 200);
  assert.deepEqual(t2.assistant.content, [{ type: "text", text: "C 已完成，A 失败。" }]);
  const workers = Object.fromEntries(state.waitSummary.workers.map((worker) => [worker.name, worker]));
  assert.equal(workers.a.state, "failed");
  assert.equal(workers.c.state, "completed");
  const info = h.coordinator.stateInfo("sess-swarm");
  assert.equal(info.workers.find((worker) => worker.name === "a").state, "failed");
  assert.equal(info.workers.find((worker) => worker.name === "a").reason, "worker_error");
  assert.equal(info.workers.find((worker) => worker.name === "c").state, "completed");
  assert.equal(info.finished, true);
  h.coordinator.close();
  h.store.close();
});

test("cancellation tool_result aborts the wave: paused task, cancelled workers, stop message", async () => {
  const state = { lead: 0, worker: 0 };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              { workers: [{ name: "a", goal: "实现 A", brief: "改 src/a", allowedPaths: ["src/a"] }] },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        throw new Error("lead must not be called after abort");
      }
      if (entry.role === "worker") {
        state.worker += 1;
        return reply(tu("Edit", { file_path: "src/a/x.js", old_string: "a", new_string: "b" }, "a-edit"));
      }
      throw new Error("unexpected role");
    },
  });
  const messages = [{ role: "user", content: "改文件。" }];
  const t1 = await sendTurn(h, { messages });
  const edit = toolUseBlocks(t1)[0];
  const t2 = await sendTurn(h, {
    messages: withResume(messages, t1, [tr(edit.id, "操作已取消", true)]),
  });
  assert.equal(t2.sink.status, 200);
  assert.equal(t2.json.content.length, 1);
  assert.equal(t2.json.content[0].type, "text");
  assert.match(t2.json.content[0].text, /已按用户中止/);
  assert.equal(toolUseBlocks(t2).length, 0);
  const info = h.coordinator.stateInfo("sess-swarm");
  assert.equal(info.workers[0].state, "cancelled");
  assert.equal(info.aborted, "client_aborted");
  assert.equal(info.finished, false);
  const session = h.coordinator.session("sess-swarm");
  assert.equal(session.aborted, "client_aborted");
  assert.equal(h.store.loadState(info.taskId).phase, "PAUSED");
  assert.equal(state.worker, 1);
  assert.equal(pendingCount(h.coordinator), 0);
  h.coordinator.close();
  h.store.close();
});

test("external signal abort during a worker step cancels the worker, pauses the task and returns 499", async () => {
  const state = { lead: 0, worker: 0 };
  let notifyStarted;
  const started = new Promise((resolve) => {
    notifyStarted = resolve;
  });
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              { workers: [{ name: "a", goal: "实现 A", brief: "改 src/a", allowedPaths: ["src/a"] }] },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        throw new Error("lead must not be called after abort");
      }
      if (entry.role === "worker") {
        state.worker += 1;
        notifyStarted();
        return new Promise((_resolve, reject) => {
          const onAbort = () => reject(Object.assign(new Error("aborted"), { code: "llm_aborted" }));
          if (entry.signal?.aborted) onAbort();
          else entry.signal?.addEventListener("abort", onAbort, { once: true });
        });
      }
      throw new Error("unexpected role");
    },
  });
  const controller = new AbortController();
  const pending = sendTurn(h, { messages: [{ role: "user", content: "改文件。" }], signal: controller.signal });
  await started;
  controller.abort();
  const turn = await pending;
  assert.equal(turn.result.status, 499);
  assert.equal(turn.result.aborted, true);
  assert.equal(turn.sink.headersSent, false);
  const info = h.coordinator.stateInfo("sess-swarm");
  assert.equal(info.workers[0].state, "cancelled");
  assert.equal(info.aborted, "client_aborted");
  assert.equal(h.store.loadState(info.taskId).phase, "PAUSED");
  assert.equal(state.worker, 1);
  assert.equal(pendingCount(h.coordinator), 0);
  h.coordinator.close();
  h.store.close();
});

// ---- maxWorkers / internal step limit ---------------------------------------

test("maxWorkers caps concurrent worker steps with Promise.allSettled", async () => {
  const state = { lead: 0, active: 0, peak: 0, worker: [] };
  const h = makeHarness({
    workflowOptions: { maxWorkers: 2 },
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              {
                workers: ["a", "b", "c"].map((name) => ({ name, mode: "text", goal: `做 ${name}`, brief: `只写 ${name}` })),
              },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) return reply(tu("swarm_finish", { summary: "三个文本 worker 完成" }, "fin"));
        if (state.lead === 4) return reply("完成。");
        throw new Error("lead too many");
      }
      if (entry.role === "worker") {
        const name = workerNameOf(entry);
        state.worker.push(name);
        state.active += 1;
        state.peak = Math.max(state.peak, state.active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        state.active -= 1;
        return reply(tu("swarm_submit_result", { status: "completed", summary: `${name} done` }, `${name}-sub`));
      }
      throw new Error("unexpected role");
    },
  });
  const turn = await sendTurn(h, { messages: [{ role: "user", content: "写三段文本。" }] });
  assert.equal(turn.sink.status, 200);
  assert.deepEqual(turn.assistant.content, [{ type: "text", text: "完成。" }]);
  assert.equal(state.worker.length, 3);
  assert.equal(state.peak, 2);
  const info = h.coordinator.stateInfo("sess-swarm");
  assert.deepEqual(
    info.workers.map((worker) => worker.state),
    ["completed", "completed", "completed"],
  );
  assert.equal(info.usage.worker.calls, 3);
  assert.equal(info.usage.lead.calls, 4);
  h.coordinator.close();
  h.store.close();
});

test("internal-only worker continuations are bounded to three per wave (fourth internal answer fails with internal_step_limit)", async () => {
  const state = { lead: 0, loopCalls: 0 };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(tu("swarm_spawn", { name: "loop", mode: "text", goal: "循环发帖", brief: "只发帖" }, "sp"));
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) {
          const summary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          assert.equal(summary.workers[0].state, "failed");
          assert.equal(summary.workers[0].reason, "internal_step_limit");
          return reply(tu("swarm_finish", { summary: "worker 失败已记录" }, "fin"));
        }
        if (state.lead === 4) return reply("已如实记录 worker 失败。");
        throw new Error("lead too many");
      }
      if (entry.role === "worker") {
        state.loopCalls += 1;
        return reply(tu("swarm_post", { content: `ping ${state.loopCalls}` }, `p-${state.loopCalls}`));
      }
      throw new Error("unexpected role");
    },
  });
  const turn = await sendTurn(h, { messages: [{ role: "user", content: "让 worker 发帖。" }] });
  assert.equal(turn.sink.status, 200);
  assert.deepEqual(turn.assistant.content, [{ type: "text", text: "已如实记录 worker 失败。" }]);
  assert.equal(state.loopCalls, 4);
  const info = h.coordinator.stateInfo("sess-swarm");
  assert.equal(info.workers[0].state, "failed");
  assert.equal(info.workers[0].reason, "internal_step_limit");
  assert.equal(info.usage.worker.calls, 3, "the 4th internal answer is rejected before the loop handles it");
  assert.equal(h.coordinator.session("sess-swarm").workers.get("loop").steps, 4);
  const posts = h.store.listSwarmPosts(info.taskId).filter((post) => post.sender === "loop");
  assert.deepEqual(
    posts.map((post) => post.content),
    ["ping 1", "ping 2", "ping 3"],
  );
  const receipts = h.store.listReceipts(info.taskId, 100);
  const failed = receipts.find((receipt) => receipt.kind === "swarm_worker_failed");
  assert.equal(failed.payload.reason, "internal_step_limit");
  h.coordinator.close();
  h.store.close();
});

// ---- manual verify ---------------------------------------------------------

test("swarm_verify manually re-verifies an already verified worker with a fresh batch", async () => {
  const state = { lead: 0, worker: 0, verifier: 0, verifierBriefs: [], waitSummary: null, verifyResult: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              {
                workers: [
                  {
                    name: "w",
                    goal: "实现",
                    brief: "只改 src",
                    allowedPaths: ["src"],
                    checks: [{ id: "check-1", command: "npm test" }],
                  },
                ],
              },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) {
          state.waitSummary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          assert.equal(state.waitSummary.workers[0].verification.outcome, "verified");
          return reply(tu("swarm_verify", { workers: ["w"] }, "verify-1"));
        }
        if (state.lead === 4) {
          state.verifyResult = JSON.parse(toolResultBlocksOf(entry)[0].content);
          assert.equal(state.verifyResult.status, "workers-finished");
          return reply(tu("swarm_finish", { summary: "重验通过" }, "fin"));
        }
        if (state.lead === 5) return reply("重验完成。");
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        state.worker += 1;
        return reply(tu("swarm_submit_result", { status: "completed", summary: "v1" }, "w-sub"));
      }
      if (entry.role === "verifier") {
        state.verifier += 1;
        state.verifierBriefs.push(briefOf(entry));
        if (state.verifier === 1 || state.verifier === 3) {
          return reply(tu("Bash", { command: "npm test" }, `v-bash-${state.verifier}`));
        }
        if (state.verifier === 2) {
          assert.equal(toolResultBlocksOf(entry)[0].content, "pass");
          return reply(
            tu(
              "swarm_submit_verification",
              {
                summary: "第一次通过",
                workers: [
                  {
                    name: "w",
                    checks: [{ id: "check-1", status: "passed", exitCode: 0, summary: "pass" }],
                    verdict: "pass",
                  },
                ],
              },
              "v-sub-1",
            ),
          );
        }
        if (state.verifier === 4) {
          assert.equal(toolResultBlocksOf(entry)[0].content, "pass again");
          return reply(
            tu(
              "swarm_submit_verification",
              {
                summary: "第二次通过",
                workers: [
                  {
                    name: "w",
                    checks: [{ id: "check-1", status: "passed", exitCode: 0, summary: "pass again" }],
                    verdict: "pass",
                  },
                ],
              },
              "v-sub-2",
            ),
          );
        }
        throw new Error("verifier too many");
      }
      throw new Error("unexpected role");
    },
  });
  const messages = [{ role: "user", content: "实现并验证。" }];
  const t1 = await sendTurn(h, { messages });
  const bash1 = toolUseBlocks(t1)[0];
  assert.ok(bash1.id.startsWith("toolu_swarmv_"));
  const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(bash1.id, "pass")]) });
  assert.equal(t2.sink.status, 200);
  const blocks2 = toolUseBlocks(t2);
  assert.equal(blocks2.length, 1);
  assert.equal(blocks2[0].name, "Bash");
  assert.ok(blocks2[0].id.startsWith("toolu_swarmv_"));
  assert.notEqual(blocks2[0].id, bash1.id);
  const t3 = await sendTurn(h, {
    messages: [
      ...messages,
      t1.assistant,
      { role: "user", content: [tr(bash1.id, "pass")] },
      t2.assistant,
      { role: "user", content: [tr(blocks2[0].id, "pass again")] },
    ],
  });
  assert.equal(t3.sink.status, 200);
  assert.deepEqual(t3.assistant.content, [{ type: "text", text: "重验完成。" }]);
  assert.equal(state.verifier, 4);
  assert.equal(state.worker, 1);
  assert.equal(state.lead, 5);
  assert.match(state.verifierBriefs[2], /v1/);
  const info = h.coordinator.stateInfo("sess-swarm");
  assert.equal(info.workers[0].verification.outcome, "verified");
  assert.equal(info.usage.verifier.calls, 4);
  assert.equal(info.usage.worker.calls, 1);
  assert.equal(info.usage.lead.calls, 5);
  const receipts = h.store.listReceipts(info.taskId, 120);
  assert.ok(receipts.some((receipt) => receipt.kind === "swarm_verify_requested"));
  assert.equal(receipts.filter((receipt) => receipt.kind === "swarm_verdict").length, 2);
  const verdicts = h.store.listSwarmPosts(info.taskId).filter((post) => post.kind === "verdict");
  assert.equal(verdicts.length, 2);
  assert.match(verdicts[1].content, /第二次通过/);
  h.coordinator.close();
  h.store.close();
});

// ---- coordinator limits / errors / workerModel / verifierModel ---------------

test("maxCoordinatorSteps pauses the turn with a step-limit message", async () => {
  const state = { lead: 0 };
  const h = makeHarness({
    workflowOptions: { maxCoordinatorSteps: 2 },
    handler: async (entry) => {
      if (entry.role !== "lead") throw new Error("unexpected role");
      state.lead += 1;
      return reply(tu("swarm_read", { sinceSeq: 0 }, `r-${state.lead}`));
    },
  });
  const turn = await sendTurn(h, { messages: [{ role: "user", content: "循环读看板。" }] });
  assert.equal(turn.sink.status, 200);
  assert.equal(state.lead, 2);
  assert.equal(turn.json.content.length, 1);
  assert.match(turn.json.content[0].text, /内部步骤达到上限后暂停/);
  const info = h.coordinator.stateInfo("sess-swarm");
  assert.equal(info.finished, false);
  assert.equal(h.store.loadState(info.taskId).phase, "PAUSED");
  const receipts = h.store.listReceipts(info.taskId, 50);
  assert.ok(receipts.some((receipt) => receipt.kind === "turn"));
  h.coordinator.close();
  h.store.close();
});

test("non-switchable coordinator LLM error returns a 502 JSON error; switchable errors fail over to the next leadRoute", async () => {
  const h1 = makeHarness({
    handler: async () => {
      throw Object.assign(new Error("bad request payload"), { code: "llm_upstream_invalid_json" });
    },
  });
  // A single-route failure is all-routes-failed (switchable) and logs the
  // failover receipt but still returns 502.
  const t1 = await sendTurn(h1, { messages: [{ role: "user", content: "hello" }] });
  assert.equal(t1.sink.status, 502);
  assert.equal(t1.result.status, 502);
  assert.equal(t1.json.type, "error");
  assert.equal(t1.json.error.type, "api_error");
  assert.match(t1.json.error.message, /Swarm coordinator 调用失败/);
  assert.equal(t1.assistant, null);
  h1.coordinator.close();
  h1.store.close();

  const h2 = makeHarness({
    handler: async () => {
      throw Object.assign(new Error("fatal, not switchable"), { code: "llm_bad_body" });
    },
  });
  const t2 = await sendTurn(h2, { messages: [{ role: "user", content: "hello" }] });
  assert.equal(t2.sink.status, 502);
  assert.match(t2.json.error.message, /fatal, not switchable/);
  const receipts = h2.store.listReceipts(h2.coordinator.session("sess-swarm").taskId, 50);
  assert.ok(receipts.some((receipt) => receipt.kind === "lead_error"));
  h2.coordinator.close();
  h2.store.close();

  const secondLead = { providerId: "p-lead-b", modelId: "lead-model", baseUrl: "http://127.0.0.1:9/v1", apiKey: "k" };
  const h3 = makeHarness({
    leadRoutes: [LEAD_ROUTE, secondLead],
    handler: async (entry) => {
      if (entry.route.providerId === "p-lead") {
        throw swarmError("llm_upstream_unreachable", "primary down");
      }
      return reply("failover 成功。");
    },
  });
  const t3 = await sendTurn(h3, { messages: [{ role: "user", content: "hello" }] });
  assert.equal(t3.sink.status, 200);
  assert.deepEqual(t3.assistant.content, [{ type: "text", text: "failover 成功。" }]);
  assert.deepEqual(
    h3.calls.map((call) => call.route.providerId),
    ["p-lead", "p-lead-b"],
  );
  assert.ok(
    h3.store
      .listReceipts(h3.coordinator.session("sess-swarm").taskId, 50)
      .some((receipt) => receipt.kind === "lead_failover"),
  );
  h3.coordinator.close();
  h3.store.close();
});

test("lead degraded responses fail over without poisoning sticky; all-degraded passes the empty answer through", async () => {
  const secondLead = { providerId: "p-lead-b", modelId: "lead-model", baseUrl: "http://127.0.0.1:9/v1", apiKey: "k" };
  const degradedEmpty = () => ({ content: [], text: "", toolUses: [], usage: null, stopReason: "end_turn", degraded: true, durationMs: 1 });
  const degradedThinking = () => ({
    content: [{ type: "thinking", thinking: "只想到这里" }],
    text: "",
    toolUses: [],
    usage: null,
    stopReason: "end_turn",
    degraded: true,
    durationMs: 1,
  });

  // ① A degraded -> B healthy: sticky points at B and the next step of the
  // same turn goes straight to B (a fresh user turn would reset sticky).
  const state = { b: 0 };
  const h1 = makeHarness({
    leadRoutes: [LEAD_ROUTE, secondLead],
    handler: async (entry) => {
      if (entry.route.providerId === "p-lead") return degradedEmpty();
      state.b += 1;
      if (state.b === 1) return reply(tu("swarm_finish", { summary: "直接完成" }, "fin"));
      return reply("最终答复。");
    },
  });
  const t1 = await sendTurn(h1, { messages: [{ role: "user", content: "hello" }] });
  assert.equal(t1.sink.status, 200);
  assert.deepEqual(t1.assistant.content, [{ type: "text", text: "最终答复。" }]);
  assert.deepEqual(
    h1.calls.map((call) => call.route.providerId),
    ["p-lead", "p-lead-b", "p-lead-b"],
    "the degraded route is tried once; every later lead step goes straight to the healthy route",
  );
  assert.equal(h1.coordinator.session("sess-swarm").leadStickyRoute, secondLead, "sticky points at the healthy route, not the degraded one");
  const receipts1 = h1.store.listReceipts(h1.coordinator.session("sess-swarm").taskId, 50);
  const degraded1 = receipts1.filter((receipt) => receipt.kind === "lead_degraded");
  assert.equal(degraded1.length, 1);
  assert.deepEqual(degraded1[0].payload, { from: "p-lead/lead-model", to: "p-lead-b/lead-model" });
  h1.coordinator.close();
  h1.store.close();

  // ② Every route degraded: the last route's empty answer passes through
  // as-is (no fabricated content) and sticky names the delivering route.
  const h2 = makeHarness({
    leadRoutes: [LEAD_ROUTE, secondLead],
    handler: async (entry) => (entry.route.providerId === "p-lead" ? degradedEmpty() : degradedThinking()),
  });
  const t2 = await sendTurn(h2, { messages: [{ role: "user", content: "hello" }] });
  assert.equal(t2.sink.status, 200);
  assert.deepEqual(t2.json.content, [], "the empty answer is passed through, not fabricated");
  assert.equal(t2.json.stop_reason, "end_turn");
  assert.deepEqual(
    h2.calls.map((call) => call.route.providerId),
    ["p-lead", "p-lead-b"],
  );
  assert.equal(h2.coordinator.session("sess-swarm").leadStickyRoute, secondLead, "sticky points at the last-route deliverer");
  const receipts2 = h2.store.listReceipts(h2.coordinator.session("sess-swarm").taskId, 50);
  const degraded2 = receipts2.filter((receipt) => receipt.kind === "lead_degraded");
  // Both receipts can land in the same millisecond and listReceipts orders by
  // `at` alone, so compare the payload multiset, not the sequence.
  assert.deepEqual(
    degraded2.map((receipt) => `${receipt.payload.from} -> ${receipt.payload.to}`).sort(),
    ["p-lead/lead-model -> p-lead-b/lead-model", "p-lead-b/lead-model -> null"].sort(),
  );
  h2.coordinator.close();
  h2.store.close();

  // Single route: degenerate case — pass-through with sticky on the only route.
  const h3 = makeHarness({ handler: async () => degradedEmpty() });
  const t3 = await sendTurn(h3, { messages: [{ role: "user", content: "hello" }] });
  assert.equal(t3.sink.status, 200);
  assert.deepEqual(t3.json.content, []);
  assert.equal(h3.coordinator.session("sess-swarm").leadStickyRoute, LEAD_ROUTE);
  const degraded3 = h3.store
    .listReceipts(h3.coordinator.session("sess-swarm").taskId, 50)
    .filter((receipt) => receipt.kind === "lead_degraded");
  assert.deepEqual(degraded3.map((receipt) => receipt.payload), [{ from: "p-lead/lead-model", to: null }]);
  h3.coordinator.close();
  h3.store.close();

  // ③ Ordering boundary (kept from the error branch, same as old Fusion):
  // A degraded -> B switchable error as the LAST route throws
  // lead_all_routes_failed; A's empty answer is NOT passed through as a
  // fallback, and neither route becomes sticky.
  const h4 = makeHarness({
    leadRoutes: [LEAD_ROUTE, secondLead],
    handler: async (entry) => {
      if (entry.route.providerId === "p-lead") return degradedEmpty();
      throw swarmError("llm_upstream_unreachable", "fallback down");
    },
  });
  const t4 = await sendTurn(h4, { messages: [{ role: "user", content: "hello" }] });
  assert.equal(t4.sink.status, 502);
  assert.equal(t4.assistant, null);
  assert.match(t4.json.error.message, /Swarm coordinator 调用失败/);
  assert.match(t4.json.error.message, /全部 lead 路由已试尽/);
  assert.deepEqual(
    h4.calls.map((call) => call.route.providerId),
    ["p-lead", "p-lead-b"],
  );
  assert.equal(h4.coordinator.session("sess-swarm").leadStickyRoute, null, "a degraded switch and a failed last route never write sticky");
  const receipts4 = h4.store.listReceipts(h4.coordinator.session("sess-swarm").taskId, 50);
  assert.ok(receipts4.some((receipt) => receipt.kind === "lead_degraded"));
  assert.ok(receipts4.some((receipt) => receipt.kind === "lead_error"));
  h4.coordinator.close();
  h4.store.close();
});

test("degraded pass-through lead usage counts in BOTH channels: the turn response and store usageByRole", async () => {
  // A degraded last-route answer (empty content, real usage) is delivered to
  // the step like any other response: its usage must not diverge between the
  // client-visible turn usage and the store's usageByRole.
  const degradedWithUsage = () => ({
    content: [],
    text: "",
    toolUses: [],
    usage: { input_tokens: 7, output_tokens: 0 },
    stopReason: "end_turn",
    degraded: true,
    durationMs: 1,
  });
  const h = makeHarness({ handler: async () => degradedWithUsage() });
  try {
    const t1 = await sendTurn(h, { messages: [{ role: "user", content: "hello" }] });
    assert.equal(t1.sink.status, 200);
    assert.deepEqual(t1.json.content, [], "the empty answer is passed through, not fabricated");
    assert.deepEqual(t1.json.usage, { input_tokens: 7, output_tokens: 0 }, "the degraded answer's usage rides the turn response");
    const info = h.coordinator.stateInfo("sess-swarm");
    assert.deepEqual(
      info.usage.lead,
      { calls: 1, input: 7, output: 0, cacheRead: 0, cacheWrite: 0 },
      "the same usage is recorded in store usageByRole (was: dropped by the degraded gate)",
    );
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("coordinator refusal: the gateway HTTP status and retry headers reach the response", async () => {
  const h = makeHarness({
    handler: async () => {
      throw swarmError("llm_upstream_status", "p-lead/lead-model 返回 HTTP 429", {
        status: 429,
        retryAfterMs: 45_000,
        shouldRetry: false,
        retryHeaders: { "retry-after": "45", "x-should-retry": "false", "x-internal": "drop-me" },
      });
    },
  });
  try {
    const t = await sendTurn(h, { messages: [{ role: "user", content: "hello" }] });
    assert.equal(t.sink.status, 429);
    assert.equal(t.result.status, 429);
    assert.equal(t.sink.headers["content-type"], "application/json; charset=utf-8");
    assert.equal(t.sink.headers["retry-after"], "45");
    assert.equal(t.sink.headers["x-should-retry"], "false");
    assert.equal(t.sink.headers["x-internal"], undefined);
    assert.match(t.json.error.message, /Swarm coordinator 调用失败/);
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("swarm_spawn workerModel resolves via resolveRoute and rejects self/missing models atomically", async () => {
  const state = { lead: 0, spawnError: null, workerCalls: 0 };
  const resolveRoute = (spec) => {
    if (spec === "good/model") {
      return { providerId: "p-good", modelId: "good-model", baseUrl: "http://127.0.0.1:5/v1", apiKey: "k" };
    }
    if (spec === "swarm/self") return { providerId: "swarm", modelId: "swarm/self", baseUrl: "x", apiKey: "k" };
    throw new Error("unknown model");
  };
  const h = makeHarness({
    resolveRoute,
    handler: async (entry) => {
      if (entry.route.providerId === "p-good") {
        state.workerCalls += 1;
        assert.equal(workerNameOf(entry), "ok");
        return reply(tu("swarm_submit_result", { status: "completed", summary: "good model done" }, "ok-sub"));
      }
      if (entry.role !== "lead") throw new Error(`unexpected route ${entry.route.providerId}/${entry.route.modelId}`);
      state.lead += 1;
      if (state.lead === 1) {
        return reply(
          tu(
            "swarm_spawn",
            {
              workers: [
                { name: "self", mode: "text", goal: "g1", brief: "b1", workerModel: "swarm/self" },
                { name: "missing", mode: "text", goal: "g2", brief: "b2", workerModel: "nope/model" },
                { name: "ok", mode: "text", goal: "g3", brief: "b3", workerModel: "good/model" },
              ],
            },
            "sp-bad",
          ),
        );
      }
      if (state.lead === 2) {
        state.spawnError = toolResultBlocksOf(entry)[0];
        return reply(
          tu("swarm_spawn", { name: "ok", mode: "text", goal: "g3", brief: "b3", workerModel: "good/model" }, "sp-ok"),
        );
      }
      if (state.lead === 3) return reply(tu("swarm_wait", {}, "wait"));
      if (state.lead === 4) return reply(tu("swarm_finish", { summary: "ok 由自定义模型完成" }, "fin"));
      if (state.lead === 5) return reply("完成。");
      throw new Error(`unexpected lead ${state.lead}`);
    },
  });
  const turn = await sendTurn(h, { messages: [{ role: "user", content: "用自定义模型跑文本 worker。" }] });
  assert.equal(turn.sink.status, 200);
  assert.deepEqual(turn.assistant.content, [{ type: "text", text: "完成。" }]);
  assert.equal(state.spawnError.is_error, true);
  assert.match(state.spawnError.content, /swarm\/self/);
  assert.match(state.spawnError.content, /自环/);
  assert.match(state.spawnError.content, /解析失败/);
  const info = h.coordinator.stateInfo("sess-swarm");
  assert.equal(info.workers.length, 1);
  assert.equal(info.workers[0].name, "ok");
  assert.equal(state.workerCalls, 1);
  const session = h.coordinator.session("sess-swarm");
  assert.equal(session.workers.get("ok").route.providerId, "p-good");
  assert.equal(session.workers.get("ok").route.modelId, "good-model");
  assert.equal(h.store.listSwarmPosts(info.taskId).filter((post) => post.kind === "brief").length, 1);
  h.coordinator.close();
  h.store.close();
});

test("verifierModel resolves through resolveRoute and rejects a swarm self-loop at construction", () => {
  const store = createGatewayStore({ file: ":memory:" });
  const prompts = loadPrompts();
  const routeCalls = [];
  const resolveRoute = (spec, role) => {
    routeCalls.push({ spec, role });
    if (spec === "good/model") {
      return role === "swarm-verifier"
        ? { providerId: "p-verifier-x", modelId: "verifier-x", baseUrl: "http://127.0.0.1:4/v1", apiKey: "k" }
        : { providerId: "p-good", modelId: "good-model", baseUrl: "http://127.0.0.1:5/v1", apiKey: "k" };
    }
    if (spec === "swarm/self") return { providerId: "swarm", modelId: "swarm/self", baseUrl: "x", apiKey: "k" };
    throw new Error("unknown model");
  };
  assert.throws(
    () =>
      createSwarmCoordinator({
        store,
        prompts,
        callLlm: async () => {
          throw new Error("no call expected");
        },
        leadRoute: LEAD_ROUTE,
        workerRoute: WORKER_ROUTE,
        verifierRoute: undefined,
        workflowOptions: { verifierModel: "swarm/self" },
        resolveRoute,
      }),
    (err) => err.code === "swarm_route_self_loop",
  );
  const coordinator = createSwarmCoordinator({
    store,
    prompts,
    callLlm: async () => {
      throw new Error("no call expected");
    },
    leadRoute: LEAD_ROUTE,
    workerRoute: WORKER_ROUTE,
    verifierRoute: undefined,
    workflowOptions: { verifierModel: "good/model" },
    resolveRoute,
  });
  assert.deepEqual(coordinator.verifierRoute, {
    providerId: "p-verifier-x",
    modelId: "verifier-x",
    baseUrl: "http://127.0.0.1:4/v1",
    apiKey: "k",
  });
  assert.deepEqual(routeCalls[routeCalls.length - 1], { spec: "good/model", role: "swarm-verifier" });
  coordinator.close();
  store.close();
});

test("verifierModel rejects a thenable resolveRoute result: the sync contract fails explicitly", () => {
  const store = createGatewayStore({ file: ":memory:" });
  const prompts = loadPrompts();
  assert.throws(
    () =>
      createSwarmCoordinator({
        store,
        prompts,
        callLlm: async () => {
          throw new Error("no call expected");
        },
        leadRoute: LEAD_ROUTE,
        workerRoute: WORKER_ROUTE,
        verifierRoute: undefined,
        workflowOptions: { verifierModel: "good/model" },
        resolveRoute: (spec) => Promise.resolve({ providerId: "p-async", modelId: spec }),
      }),
    (err) =>
      err.code === "swarm_route_invalid" &&
      /同步/.test(err.message) &&
      /good\/model/.test(err.message),
  );
  store.close();
});

test("swarm_spawn reworkFeedback re-queues a terminated worker with fresh context and is bounded by maxReworkRounds", async () => {
  const state = { lead: 0, worker: 0, briefs: [], earlyError: null, maxError: null };
  const h = makeHarness({
    workflowOptions: { maxReworkRounds: 1 },
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) return reply(tu("swarm_spawn", { name: "w", mode: "text", goal: "写两段", brief: "只写文本" }, "sp1"));
        if (state.lead === 2) return reply(tu("swarm_spawn", { name: "w", reworkFeedback: "太早了" }, "sp-early"));
        if (state.lead === 3) {
          state.earlyError = toolResultBlocksOf(entry)[0];
          return reply(tu("swarm_wait", {}, "wait1"));
        }
        if (state.lead === 4) return reply(tu("swarm_spawn", { name: "w", reworkFeedback: "请补充第二段" }, "sp2"));
        if (state.lead === 5) return reply(tu("swarm_wait", {}, "wait2"));
        if (state.lead === 6) return reply(tu("swarm_spawn", { name: "w", reworkFeedback: "再来一次" }, "sp3"));
        if (state.lead === 7) {
          state.maxError = toolResultBlocksOf(entry)[0];
          return reply(tu("swarm_finish", { summary: "返工完成" }, "fin"));
        }
        if (state.lead === 8) return reply("返工流程完成。");
        throw new Error("lead too many");
      }
      if (entry.role === "worker") {
        state.worker += 1;
        state.briefs.push(briefOf(entry));
        return reply(tu("swarm_submit_result", { status: "completed", summary: `v${state.worker}` }, `w-sub-${state.worker}`));
      }
      throw new Error("unexpected role");
    },
  });
  const turn = await sendTurn(h, { messages: [{ role: "user", content: "写两段文本。" }] });
  assert.equal(turn.sink.status, 200);
  assert.deepEqual(turn.assistant.content, [{ type: "text", text: "返工流程完成。" }]);
  assert.equal(state.lead, 8);
  assert.equal(state.earlyError.is_error, true);
  assert.match(state.earlyError.content, /仍在执行（queued）/);
  assert.equal(state.maxError.is_error, true);
  assert.match(state.maxError.content, /返工轮数已达上限 1/);
  assert.equal(state.worker, 2);
  assert.ok(!state.briefs[0].includes("Rework feedback"));
  assert.match(state.briefs[1], /Rework feedback/);
  assert.match(state.briefs[1], /请补充第二段/);
  const info = h.coordinator.stateInfo("sess-swarm");
  const worker = h.coordinator.session("sess-swarm").workers.get("w");
  assert.equal(worker.reworkRounds, 1);
  assert.equal(info.workers[0].reworkRounds, 1, "read_state exposes the rework round count");
  assert.equal(worker.state, "completed");
  assert.deepEqual(worker.report, { status: "completed", summary: "v2", unresolved: [], steps: 2 });
  const posts = h.store.listSwarmPosts(info.taskId);
  const briefs = posts.filter((post) => post.kind === "brief");
  assert.equal(briefs.length, 2);
  assert.match(briefs[1].content, /reworkFeedback: 请补充第二段/);
  assert.equal(posts.filter((post) => post.kind === "report").length, 2);
  const reworkReceipts = h.store.listReceipts(info.taskId, 100).filter((receipt) => receipt.kind === "swarm_rework");
  assert.equal(reworkReceipts.length, 1);
  assert.equal(reworkReceipts[0].payload.rounds, 1);
  assert.equal(reworkReceipts[0].payload.name, "w");
  h.coordinator.close();
  h.store.close();
});

test("a fresh user turn resets workers/board/finished and starts a new task", async () => {
  const state = { lead: 0, secondMessages: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) return reply(tu("swarm_spawn", { name: "w", mode: "text", goal: "写", brief: "只写文本" }, "sp"));
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) return reply(tu("swarm_finish", { summary: "第一轮" }, "fin"));
        if (state.lead === 4) return reply("第一轮完成。");
        if (state.lead === 5) {
          state.secondMessages = entry.messages;
          return reply("第二轮答复。");
        }
        throw new Error("lead too many");
      }
      if (entry.role === "worker") return reply(tu("swarm_submit_result", { status: "completed", summary: "done" }, "w-sub"));
      throw new Error("unexpected role");
    },
  });
  const t1 = await sendTurn(h, { messages: [{ role: "user", content: "第一轮任务" }] });
  assert.equal(t1.sink.status, 200);
  assert.deepEqual(t1.assistant.content, [{ type: "text", text: "第一轮完成。" }]);
  const info1 = h.coordinator.stateInfo("sess-swarm");
  assert.equal(info1.finished, true);
  assert.equal(info1.workers.length, 1);
  assert.equal(h.store.loadState(info1.taskId).phase, "COMPLETED");

  const t2 = await sendTurn(h, { messages: [{ role: "user", content: "第二轮新任务" }] });
  assert.equal(t2.sink.status, 200);
  assert.deepEqual(t2.assistant.content, [{ type: "text", text: "第二轮答复。" }]);
  const info2 = h.coordinator.stateInfo("sess-swarm");
  assert.notEqual(info2.taskId, info1.taskId);
  assert.equal(info2.workers.length, 0);
  assert.equal(info2.finished, false);
  assert.equal(info2.boardLatestSeq, 0);
  assert.equal(info2.verifier.active, false);
  assert.equal(h.store.loadState(info2.taskId).phase, "DIRECT");
  assert.equal(h.store.listSwarmPosts(info2.taskId).length, 0);
  assert.equal(state.secondMessages.length, 1);
  assert.equal(state.secondMessages[0].role, "user");
  assert.deepEqual(state.secondMessages[0].content, [{ type: "text", text: "第二轮新任务" }]);
  assert.equal(pendingCount(h.coordinator), 0);
  h.coordinator.close();
  h.store.close();
});

test("partial tool_results across a multi-worker wave return 400 and leave the pending state intact", async () => {
  const state = { lead: 0, worker: {} };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1)
          return reply(
            tu(
              "swarm_spawn",
              {
                workers: [
                  { name: "a", goal: "A", brief: "改 src/a", allowedPaths: ["src/a"] },
                  { name: "b", goal: "B", brief: "改 src/b", allowedPaths: ["src/b"] },
                ],
              },
              "sp",
            ),
          );
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) return reply(tu("swarm_finish", { summary: "都完成" }, "fin"));
        if (state.lead === 4) return reply("全部完成。");
        throw new Error("lead too many");
      }
      if (entry.role === "worker") {
        const name = workerNameOf(entry);
        state.worker[name] = (state.worker[name] ?? 0) + 1;
        if (state.worker[name] === 1)
          return reply(tu("Edit", { file_path: `src/${name}/x.js`, old_string: "a", new_string: "b" }, `${name}-edit`));
        return reply(tu("swarm_submit_result", { status: "completed", summary: `${name} done` }, `${name}-sub`));
      }
      throw new Error("unexpected role");
    },
  });
  const messages = [{ role: "user", content: "并行改两处。" }];
  const t1 = await sendTurn(h, { messages });
  assert.equal(t1.sink.status, 200);
  const blocks = toolUseBlocks(t1);
  assert.equal(blocks.length, 2);
  const idA = blocks.find((block) => block.input.file_path === "src/a/x.js").id;
  const idB = blocks.find((block) => block.input.file_path === "src/b/x.js").id;

  const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(idA, "a done")]) });
  assert.equal(t2.sink.status, 400);
  assert.equal(t2.json.type, "error");
  assert.equal(t2.json.error.type, "invalid_request_error");
  assert.match(t2.json.error.message, /仍在等待 1 个 tool_result/);
  assert.equal(pendingCount(h.coordinator), 2);
  const mid = h.coordinator.stateInfo("sess-swarm");
  assert.deepEqual(mid.workers.map((worker) => worker.state), ["waiting_tool", "waiting_tool"]);

  const t3 = await sendTurn(h, { messages: withResume(messages, t1, [tr(idA, "a done"), tr(idB, "b done")]) });
  assert.equal(t3.sink.status, 200);
  assert.deepEqual(t3.assistant.content, [{ type: "text", text: "全部完成。" }]);
  assert.equal(state.worker.a, 2);
  assert.equal(state.worker.b, 2);
  const info = h.coordinator.stateInfo("sess-swarm");
  assert.deepEqual(info.workers.map((worker) => worker.state), ["completed", "completed"]);
  assert.equal(pendingCount(h.coordinator), 0);
  h.coordinator.close();
  h.store.close();
});

test("a verifier LLM failure marks the batch unverified/verifier_error and still lets the coordinator finish truthfully", async () => {
  const state = { lead: 0, worker: 0, verifierCalls: 0, waitSummary: null, finishResult: null };
  const logs = [];
  const h = makeHarness({
    extra: { log: (line) => logs.push(String(line)) },
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1)
          return reply(
            tu(
              "swarm_spawn",
              {
                workers: [
                  {
                    name: "w",
                    goal: "实现",
                    brief: "只改 src",
                    allowedPaths: ["src"],
                    checks: [{ id: "check-1", command: "npm test" }],
                  },
                ],
              },
              "sp",
            ),
          );
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) {
          state.waitSummary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply(tu("swarm_finish", { summary: "验证器失败，记录未验证" }, "fin"));
        }
        if (state.lead === 4) {
          state.finishResult = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply("已如实记录验证器失败。");
        }
        throw new Error("lead too many");
      }
      if (entry.role === "worker") {
        state.worker += 1;
        return reply(tu("swarm_submit_result", { status: "completed", summary: "完成" }, "w-sub"));
      }
      if (entry.role === "verifier") {
        state.verifierCalls += 1;
        const boom = new Error("verifier exploded");
        boom.code = "verifier_boom";
        throw boom;
      }
      throw new Error("unexpected role");
    },
  });
  const turn = await sendTurn(h, { messages: [{ role: "user", content: "实现并验证。" }] });
  assert.equal(turn.sink.status, 200);
  assert.deepEqual(turn.assistant.content, [{ type: "text", text: "已如实记录验证器失败。" }]);
  assert.equal(state.worker, 1);
  assert.equal(state.verifierCalls, 1);
  assert.equal(state.waitSummary.workers[0].verification.outcome, "unverified");
  assert.equal(state.waitSummary.workers[0].verification.reason, "verifier_error");
  assert.equal(state.waitSummary.workers[0].verification.error, "verifier exploded");
  assert.equal(state.waitSummary.workers[0].verification.code, "verifier_boom", "the rejection code rides the swarm_wait summary");
  assert.deepEqual(state.finishResult, {
    status: "completed",
    verification: "unverified",
    summary: "验证器失败，记录未验证",
  });
  const info = h.coordinator.stateInfo("sess-swarm");
  assert.equal(info.workers[0].state, "completed");
  assert.equal(info.workers[0].verification.reason, "verifier_error");
  assert.equal(info.workers[0].verification.code, "verifier_boom", "stateInfo exposes the code");
  assert.equal(h.store.loadState(info.taskId).verification, "unverified");
  const verdictReceipt = h.store.listReceipts(info.taskId, 100).find((receipt) => receipt.kind === "swarm_verdict");
  assert.equal(verdictReceipt.payload.reason, "verifier_error");
  assert.equal(verdictReceipt.payload.code, "verifier_boom", "the receipt payload carries the code");
  assert.equal(verdictReceipt.payload.outcome, "unverified");
  assert.deepEqual(verdictReceipt.payload.batch, ["w"]);
  const calls = h.store.listWorkerCalls(info.taskId, 100);
  assert.ok(calls.some((call) => call.role === "verifier" && call.status === "error"));
  const verdictPost = h.store.listSwarmPosts(info.taskId).find((post) => post.kind === "verdict");
  assert.match(verdictPost.content, /verifier_error/);
  assert.match(verdictPost.content, /verifier exploded/);
  assert.match(verdictPost.content, /code: verifier_boom/, "the verdict board names the code");
  assert.ok(
    logs.some((line) => line.includes(`swarm verifier error: verifier exploded [${info.taskId.slice(5, 13)}]`)),
    "the host log names the error next to the task tag",
  );
  assert.equal(pendingCount(h.coordinator), 0);
  h.coordinator.close();
  h.store.close();
});

test("swarm orphan recovery on a clean transcript leaves parsed.messages untouched and the hint out of session.texts", async () => {
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") return reply("降级后继续");
      throw new Error("unexpected role");
    },
  });
  try {
    const originalContent = [
      { type: "text", text: "新的请求" },
      tr("toolu_unknown_swarm_clean", "孤立的旧结果"),
    ];
    const originalMessage = { role: "user", content: originalContent };
    const messages = [originalMessage];
    const snapshot = structuredClone(messages);
    const turn = await sendTurn(h, { messages });
    assert.equal(turn.result.status, 200);
    assert.deepEqual(turn.assistant.content, [{ type: "text", text: "降级后继续" }]);
    // Fresh turn + orphan hint + coordinator append must never touch parsed.messages.
    assert.equal(messages.length, 1, "coordinator appends must not grow parsed.messages");
    assert.equal(messages[0], originalMessage);
    assert.equal(messages[0].content, originalContent);
    assert.deepEqual(messages, snapshot, "outer array, message object and content array all keep their bytes");
    assert.doesNotMatch(JSON.stringify(messages), /上一回合的执行状态已丢失/);
    const session = h.coordinator.session("sess-swarm");
    assert.notEqual(session.coordinatorMessages, messages);
    assert.equal(session.coordinatorMessages.length, 2, "assistant append landed only on the session copy");
    assert.notEqual(session.coordinatorMessages[0], originalMessage);
    assert.notEqual(session.coordinatorMessages[0].content, originalContent);
    assert.equal(session.coordinatorMessages[0].content.length, 3);
    const hints = session.coordinatorMessages
      .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
      .filter((block) => block.type === "text" && /上一回合的执行状态已丢失/.test(block.text ?? ""));
    assert.equal(hints.length, 1);
    assert.deepEqual(session.texts, ["新的请求"], "the hint must not leak into the client's own words");
    assert.equal(
      JSON.stringify(h.calls.find((call) => call.role === "lead").messages).includes("上一回合的执行状态已丢失"),
      true,
      "the Lead still receives the hint",
    );
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("coordinator context budget: old large tool_results (including swarm_* results) are elided in memory while parsed.messages stays untouched", async () => {
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") return reply("继续");
      throw new Error("unexpected role");
    },
  });
  try {
    const bigWait = "r".repeat(300 * 1024);
    const oldAssistant1 = { role: "assistant", content: [{ type: "tool_use", id: "toolu_old_1", name: "swarm_wait", input: {} }] };
    const oldUser1 = { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_old_1", content: bigWait }] };
    const oldAssistant2 = { role: "assistant", content: [{ type: "tool_use", id: "toolu_old_2", name: "Read", input: {} }] };
    const oldUser2 = { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_old_2", content: "small-2" }] };
    const oldAssistant3 = { role: "assistant", content: [{ type: "tool_use", id: "toolu_old_3", name: "Read", input: {} }] };
    const oldUser3 = { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_old_3", content: "small-3" }] };
    const oldAssistant4 = { role: "assistant", content: [{ type: "tool_use", id: "toolu_old_4", name: "Read", input: {} }] };
    const oldUser4 = { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_old_4", content: "small-4" }] };
    const oldAssistant5 = { role: "assistant", content: [{ type: "tool_use", id: "toolu_old_5", name: "Read", input: {} }] };
    const oldUser5 = { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_old_5", content: "small-5" }] };
    const originalContent = [{ type: "text", text: "新的请求" }];
    const originalMessage = { role: "user", content: originalContent };
    const messages = [
      { role: "user", content: "旧任务" },
      oldAssistant1,
      oldUser1,
      oldAssistant2,
      oldUser2,
      oldAssistant3,
      oldUser3,
      oldAssistant4,
      oldUser4,
      oldAssistant5,
      oldUser5,
      originalMessage,
    ];
    const snapshot = structuredClone(messages);
    const turn = await sendTurn(h, { messages });
    assert.equal(turn.sink.status, 200);
    assert.deepEqual(turn.assistant.content, [{ type: "text", text: "继续" }]);
    // parsed.messages keeps its exact bytes and object identities.
    assert.deepEqual(messages, snapshot, "parsed.messages must not be mutated");
    assert.equal(messages[2], oldUser1);
    assert.equal(messages[2].content, oldUser1.content);
    const session = h.coordinator.session("sess-swarm");
    // The old 300KB swarm_wait result is elided on the coordinator side; the
    // last two user result messages stay verbatim.
    const elidedBlock = session.coordinatorMessages[2].content[0];
    assert.equal(elidedBlock.type, "tool_result");
    assert.equal(elidedBlock.tool_use_id, "toolu_old_1");
    assert.equal(elidedBlock.content, toolResultElisionPlaceholder(bigWait.length));
    assert.equal(session.coordinatorMessages[4].content[0].content, "small-2");
    assert.equal(session.coordinatorMessages[6].content[0].content, "small-3");
    assert.equal(session.coordinatorMessages[8].content[0].content, "small-4");
    assert.equal(session.coordinatorMessages[10].content[0].content, "small-5");
    // The Lead's first call already saw the bounded transcript.
    const leadCall = h.calls.find((call) => call.role === "lead");
    const sent = JSON.stringify(leadCall.messages);
    assert.equal(sent.includes(bigWait), false, "the huge old result never reaches the Lead again");
    assert.ok(sent.includes(toolResultElisionPlaceholder(bigWait.length)));
    assert.ok(Buffer.byteLength(sent) < 256 * 1024, "the coordinator request is back under the high-water mark");
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("incomplete worker: last text, truncated flag and a default-visible log survive into waitSummary and the receipt", async () => {
  const logs = [];
  const state = { lead: 0, waitSummary: null };
  const h = makeHarness({
    extra: { log: (line) => logs.push(line) },
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) return reply(tu("swarm_spawn", { workers: [{ name: "a", goal: "写长文", brief: "只写文本", mode: "text" }] }, "sp-1"));
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "w-1"));
        if (state.lead === 3) {
          state.waitSummary = JSON.parse(toolResultBlocksOf(entry).find((block) => block.tool_use_id === "w-1").content);
          return reply("最终答复：未完成。");
        }
        throw new Error(`unexpected lead call ${state.lead}`);
      }
      if (entry.role === "worker") return { ...reply("写到一半的答案"), stopReason: "max_tokens" };
      throw new Error(`unexpected role ${entry.role}`);
    },
  });
  try {
    const turn = await sendTurn(h, { messages: [{ role: "user", content: "写长文" }] });
    assert.equal(turn.sink.status, 200);
    assert.equal(state.waitSummary.workers[0].state, "needs_human");
    assert.equal(state.waitSummary.workers[0].needsHuman, true);
    assert.equal(state.waitSummary.workers[0].reason, "worker_ended_without_report");
    assert.equal(state.waitSummary.workers[0].lastText, "写到一半的答案");
    assert.equal(state.waitSummary.workers[0].truncated, true);
    assert.ok(
      logs.some((line) => line.includes("swarm worker a") && line.includes("truncated by max_tokens") && line.includes("写到一半的答案")),
      "the default-visible log names the worker, the truncation and an excerpt",
    );
    const task = h.store.listTasks(1)[0];
    const receipt = h.store.listReceipts(task.taskId, 50).find((item) => item.kind === "swarm_worker_failed");
    assert.ok(receipt, "swarm_worker_failed receipt recorded");
    assert.equal(receipt.payload.truncated, true);
    const failedPost = h.store
      .listSwarmPosts(task.taskId)
      .find((post) => post.kind === "worker_failed" && post.sender === "coordinator");
    assert.ok(failedPost, "the incomplete worker posts a worker_failed board note through failWorker");
    assert.match(failedPost.content, /worker a/);
    assert.match(failedPost.content, /worker_ended_without_report/);
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("incomplete verifier: its unsubmitted last output, marked possibly truncated, lands in the unverified verdict summary", async () => {
  const state = { lead: 0, worker: 0, verifier: 0, waitSummary: null };
  const logs = [];
  const h = makeHarness({
    extra: { log: (line) => logs.push(String(line)) },
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              { workers: [{ name: "w", goal: "实现", brief: "只改 src", allowedPaths: ["src"], checks: [{ id: "check-1", command: "npm test" }] }] },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) {
          state.waitSummary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply(tu("swarm_finish", { summary: "验收器未完成" }, "fin"));
        }
        if (state.lead === 4) return reply("交付完成。");
        throw new Error(`unexpected lead call ${state.lead}`);
      }
      if (entry.role === "worker") {
        state.worker += 1;
        return reply(tu("swarm_submit_result", { status: "completed", summary: "worker 完成" }, "w-sub"));
      }
      if (entry.role === "verifier") {
        state.verifier += 1;
        return { ...reply("第一条 check 通过了，第二条还没跑完"), stopReason: "max_tokens" };
      }
      throw new Error(`unexpected role ${entry.role}`);
    },
  });
  try {
    const turn = await sendTurn(h, { messages: [{ role: "user", content: "实现功能" }] });
    assert.equal(turn.sink.status, 200);
    const verification = state.waitSummary.workers[0].verification;
    assert.equal(verification.outcome, "unverified");
    assert.equal(verification.reason, "verifier_incomplete");
    assert.equal(verification.lastText, "第一条 check 通过了，第二条还没跑完");
    assert.equal(verification.truncated, true);
    assert.match(verification.summary, /未提交，可能被截断/);
    assert.match(verification.summary, /第一条 check 通过了/);
    // User-language wording: the raw stop-reason enum stays out of the prose.
    assert.doesNotMatch(verification.summary, /max_tokens/);
    assert.match(verification.summary, /可能被截断：输出达到长度上限/);
    const posts = h.store.listSwarmPosts(state.waitSummary.taskId || h.coordinator.stateInfo("sess-swarm").taskId, 50);
    const verdictPost = posts.find((post) => post.kind === "verdict" && String(post.content).includes("第一条 check 通过了"));
    assert.ok(verdictPost, "the board verdict post carries the verifier's last words");
    assert.doesNotMatch(String(verdictPost.content), /max_tokens/);
    // The verifier's ended-without-report failure writes one host log line,
    // symmetric with the worker's worker_ended_without_report log.
    assert.ok(
      logs.some((line) => line.includes("swarm verifier ended without submitting a batch report")),
      "the incomplete verifier batch writes a host log line",
    );
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("verifier report_invalid batch failure writes one host log line", async () => {
  const state = { lead: 0, worker: 0, verifier: 0, waitSummary: null };
  const logs = [];
  const h = makeHarness({
    extra: { log: (line) => logs.push(String(line)) },
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              { workers: [{ name: "w", goal: "实现", brief: "只改 src", allowedPaths: ["src"], checks: [{ id: "check-1", command: "npm test" }] }] },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) {
          state.waitSummary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply(tu("swarm_finish", { summary: "验证报告非法" }, "fin"));
        }
        if (state.lead === 4) return reply("交付完成。");
        throw new Error(`unexpected lead call ${state.lead}`);
      }
      if (entry.role === "worker") {
        state.worker += 1;
        return reply(tu("swarm_submit_result", { status: "completed", summary: "worker 完成" }, "w-sub"));
      }
      if (entry.role === "verifier") {
        state.verifier += 1;
        if (state.verifier === 1) return reply(tu("Bash", { command: "npm test" }, "v-bash"));
        // The loop's own normalizeSubmit passes this report against the
        // original batchSpec; corrupt the LIVE owner batchSpec so the
        // advanceVerifier re-normalization (its defensive second check) is
        // what rejects — that is the verifier_report_invalid branch.
        const owner = h.coordinator.session("sess-swarm").verifier;
        owner.batchSpec = [...owner.batchSpec, { name: "ghost", checks: [] }];
        return reply(
          tu(
            "swarm_submit_verification",
            {
              summary: "通过",
              workers: [{ name: "w", checks: [{ id: "check-1", status: "passed", exitCode: 0, summary: "ok" }], verdict: "pass" }],
            },
            "v-sub",
          ),
        );
      }
      throw new Error(`unexpected role ${entry.role}`);
    },
  });
  try {
    const messages = [{ role: "user", content: "实现功能" }];
    const t1 = await sendTurn(h, { messages });
    assert.equal(t1.sink.status, 200);
    const bash = toolUseBlocks(t1)[0];
    assert.equal(bash.name, "Bash");
    const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(bash.id, "1 test passed")]) });
    assert.equal(t2.sink.status, 200);
    assert.deepEqual(t2.assistant.content, [{ type: "text", text: "交付完成。" }]);
    const verification = state.waitSummary.workers[0].verification;
    assert.equal(verification.outcome, "unverified");
    assert.equal(verification.reason, "verifier_report_invalid");
    assert.ok(
      logs.some((line) => line.includes("swarm verifier report invalid:")),
      "the report_invalid batch failure writes a host log line",
    );
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("verifier step-limit batch failure writes one host log line", async () => {
  const state = { lead: 0, worker: 0, verifier: 0, waitSummary: null };
  const logs = [];
  const h = makeHarness({
    workflowOptions: { maxWorkerSteps: 1 },
    extra: { log: (line) => logs.push(String(line)) },
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              { workers: [{ name: "w", goal: "实现", brief: "只改 src", allowedPaths: ["src"], checks: [{ id: "check-1", command: "npm test" }] }] },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) {
          state.waitSummary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply(tu("swarm_finish", { summary: "验收器步数耗尽" }, "fin"));
        }
        if (state.lead === 4) return reply("交付完成。");
        throw new Error(`unexpected lead call ${state.lead}`);
      }
      if (entry.role === "worker") {
        state.worker += 1;
        // One step is within the budget: submit immediately.
        return reply(tu("swarm_submit_result", { status: "completed", summary: "worker 完成" }, "w-sub"));
      }
      if (entry.role === "verifier") {
        state.verifier += 1;
        // Step 1 runs the frozen check; the resume's step 2 exceeds
        // maxWorkerSteps:1 and the loop returns kind "limit".
        return reply(tu("Bash", { command: "npm test" }, "v-bash"));
      }
      throw new Error(`unexpected role ${entry.role}`);
    },
  });
  try {
    const messages = [{ role: "user", content: "实现功能" }];
    const t1 = await sendTurn(h, { messages });
    assert.equal(t1.sink.status, 200);
    const bash = toolUseBlocks(t1)[0];
    assert.equal(bash.name, "Bash");
    const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(bash.id, "1 test passed")]) });
    assert.equal(t2.sink.status, 200);
    assert.deepEqual(t2.assistant.content, [{ type: "text", text: "交付完成。" }]);
    const verification = state.waitSummary.workers[0].verification;
    assert.equal(verification.outcome, "unverified");
    assert.equal(verification.reason, "verifier_step_limit");
    assert.ok(
      logs.some((line) => line.includes("swarm verifier reached the step limit 1")),
      "the step-limit batch failure writes a host log line",
    );
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("verifier_interrupted (defensive stalled-loop path) writes one host log line", async () => {
  const state = { lead: 0, waitSummary: null };
  const logs = [];
  const h = makeHarness({
    extra: { log: (line) => logs.push(String(line)) },
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) return reply(tu("swarm_spawn", { workers: [{ name: "w", mode: "text", goal: "写", brief: "只写文本" }] }, "sp"));
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait-1"));
        if (state.lead === 3) {
          // Defensive branch (same poke convention as the B11 scheduler test):
          // a verifier whose loop stalled in a non-running state with every
          // worker terminal must fail its batch instead of wedging the wave.
          h.coordinator.session("sess-swarm").verifier = { batch: ["w"], loop: {}, state: "waiting_tool" };
          return reply(tu("swarm_wait", {}, "wait-2"));
        }
        if (state.lead === 4) {
          state.waitSummary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply(tu("swarm_finish", { summary: "记录防御路径" }, "fin"));
        }
        if (state.lead === 5) return reply("完成。");
        throw new Error(`unexpected lead call ${state.lead}`);
      }
      if (entry.role === "worker") {
        return reply(tu("swarm_submit_result", { status: "completed", summary: "写完" }, "w-sub"));
      }
      throw new Error(`unexpected role ${entry.role}`);
    },
  });
  try {
    const turn = await sendTurn(h, { messages: [{ role: "user", content: "写" }] });
    assert.equal(turn.sink.status, 200);
    assert.deepEqual(turn.assistant.content, [{ type: "text", text: "完成。" }]);
    const verification = state.waitSummary.workers[0].verification;
    assert.equal(verification.outcome, "unverified");
    assert.equal(verification.reason, "verifier_interrupted");
    assert.ok(
      logs.some((line) => line.includes("swarm verifier batch interrupted: loop stalled in state waiting_tool")),
      "the interrupted batch failure writes a host log line",
    );
    assert.equal(h.coordinator.session("sess-swarm").verifier, null, "the stalled verifier owner is cleared");
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("a final coordinator reply cut by max_tokens reports stop_reason max_tokens, a default-visible log and the turn receipt flag", async () => {
  const logs = [];
  const h = makeHarness({
    extra: { log: (line) => logs.push(line) },
    handler: async (entry) => {
      if (entry.role === "lead") return { ...reply("写满上限的答复"), stopReason: "max_tokens" };
      throw new Error(`unexpected role ${entry.role}`);
    },
  });
  try {
    const turn = await sendTurn(h, { messages: [{ role: "user", content: "写长一点" }] });
    assert.equal(turn.sink.status, 200);
    assert.equal(turn.json.stop_reason, "max_tokens");
    assert.deepEqual(turn.json.content, [{ type: "text", text: "写满上限的答复" }]);
    assert.ok(logs.some((line) => /coordinator reply truncated: upstream stopReason=max_tokens/.test(line)));
    const task = h.store.listTasks(1)[0];
    const receipt = h.store.listReceipts(task.taskId, 50).find((item) => item.kind === "turn");
    assert.equal(receipt.payload.truncated, true);
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("final-answer contract: Swarm prompt and coordinator system ask for user-language verification status, not internal enum names", async () => {
  const prompts = loadPrompts();
  assert.doesNotMatch(prompts.swarmCoordinator, /最终给用户的答复必须如实说明验证状态（verified\/failed\/unverified）/);
  assert.match(prompts.swarmCoordinator, /用用户自己的语言如实说明验证做到哪一步/);
  assert.match(prompts.swarmCoordinator, /不要声称测试通过/);
  assert.match(prompts.swarmCoordinator, /不要把内部记录的名称或字段复述给用户/);
  const systems = [];
  const h = makeHarness({
    handler: async (entry) => {
      systems.push(entry.system);
      return reply("好");
    },
  });
  try {
    const turn = await sendTurn(h, { messages: [{ role: "user", content: "你好" }] });
    assert.equal(turn.sink.status, 200);
  } finally {
    h.coordinator.close();
    h.store.close();
  }
  assert.match(systems[0], /最终答复用用户自己的语言如实说明验证做到哪一步/);
  assert.match(systems[0], /不要声称没有证据的测试通过/);
});

test("path gate warnings: an implement worker's shell and diff-write calls warn without blocking, with bounded previews", async () => {
  const logs = [];
  const tools = [
    ...CLIENT_TOOLS,
    { name: "apply_patch", description: "patch", input_schema: { type: "object", properties: { input: { type: "string" } } } },
  ];
  const state = { lead: 0 };
  const longPatch = "*** Begin Patch\n" + "y".repeat(400);
  const h = makeHarness({
    extra: { log: (line) => logs.push(line) },
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              { workers: [{ name: "a", goal: "改 src", brief: "只改 src", allowedPaths: ["src"] }] },
              "sp-1",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "w-1"));
        throw new Error(`unexpected lead call ${state.lead}`);
      }
      if (entry.role === "worker") {
        return reply(tu("Bash", { command: "npm test" }, "b-1"), tu("apply_patch", { input: longPatch }, "p-1"));
      }
      throw new Error(`unexpected role ${entry.role}`);
    },
  });
  try {
    const turn = await sendTurn(h, { messages: [{ role: "user", content: "改 src" }], tools });
    assert.equal(turn.sink.status, 200);
    const blocks = toolUseBlocks(turn);
    assert.deepEqual(blocks.map((block) => block.name), ["Bash", "apply_patch"]);
    const task = h.store.listTasks(1)[0];
    const receipts = h.store.listReceipts(task.taskId, 50);
    const shell = receipts.find((receipt) => receipt.kind === "out_of_scope_shell_warning");
    assert.ok(shell, "shell warning receipt recorded");
    assert.equal(shell.payload.name, "a");
    assert.equal(shell.payload.tool, "Bash");
    assert.equal(shell.payload.command, "npm test");
    assert.deepEqual(shell.payload.allowedPaths, ["src"]);
    const unguarded = receipts.find((receipt) => receipt.kind === "unguarded_write_warning");
    assert.ok(unguarded, "unguarded write warning receipt recorded");
    assert.equal(unguarded.payload.name, "a");
    assert.equal(unguarded.payload.tool, "apply_patch");
    assert.deepEqual(unguarded.payload.allowedPaths, ["src"]);
    assert.ok(unguarded.payload.input.length <= 201, "input preview is bounded");
    assert.equal(unguarded.payload.input.startsWith('{"input":"*** Begin Patch'), true);
    assert.ok(logs.some((line) => line.includes("swarm worker a: shell tool Bash") && line.includes("relying on client permissions")));
    assert.ok(logs.some((line) => line.includes("swarm worker a: unguarded write tool apply_patch") && line.includes("relying on client permissions")));
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});
test("swarm_finish frozen requirements: spawn dedupes in first-appearance order; finish must cover every index with user-language evidence thresholds", async () => {
  const state = { lead: 0, spawned: null, waitSummary: null, attempts: [], finishResult: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              {
                workers: [
                  { name: "a", mode: "text", goal: "写文档", brief: "只写文本", requirements: ["必须保留 API 兼容", "不能改数据库结构"] },
                  { name: "b", mode: "text", goal: "写日志", brief: "只写文本", requirements: ["必须保留 API 兼容", "日志要脱敏"] },
                ],
              },
              "sp-1",
            ),
          );
        }
        if (state.lead === 2) {
          state.spawned = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply(tu("swarm_wait", {}, "w-1"));
        }
        if (state.lead === 3) {
          state.waitSummary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply(tu("swarm_finish", { summary: "漏交要求" }, "fin-1"));
        }
        if (state.lead === 4) {
          state.attempts.push(toolResultBlocksOf(entry)[0]);
          return reply(
            tu(
              "swarm_finish",
              { summary: "越界", requirements: [{ index: 4, met: false, evidence: "不属于冻结清单" }] },
              "fin-2",
            ),
          );
        }
        if (state.lead === 5) {
          state.attempts.push(toolResultBlocksOf(entry)[0]);
          return reply(
            tu(
              "swarm_finish",
              {
                summary: "缺第三条",
                requirements: [
                  { index: 1, met: true, evidence: "src/a 与 src/b 都保留了原有 API 签名" },
                  { index: 2, met: false, evidence: "未改数据库结构，但需要人工确认迁移脚本" },
                ],
              },
              "fin-3",
            ),
          );
        }
        if (state.lead === 6) {
          state.attempts.push(toolResultBlocksOf(entry)[0]);
          return reply(
            tu(
              "swarm_finish",
              {
                summary: "证据太短",
                requirements: [
                  { index: 1, met: true, evidence: "ok" },
                  { index: 2, met: false, evidence: "未改数据库结构，需要人工确认" },
                  { index: 3, met: true, evidence: "日志输出已过滤 token 与邮箱字段" },
                ],
              },
              "fin-4",
            ),
          );
        }
        if (state.lead === 7) {
          state.attempts.push(toolResultBlocksOf(entry)[0]);
          return reply(
            tu(
              "swarm_finish",
              {
                summary: "未满足缺说明",
                requirements: [
                  { index: 1, met: true, evidence: "src/a 与 src/b 都保留了原有 API 签名" },
                  { index: 2, met: false, evidence: "   " },
                  { index: 3, met: true, evidence: "日志输出已过滤 token 与邮箱字段" },
                ],
              },
              "fin-5",
            ),
          );
        }
        if (state.lead === 8) {
          state.attempts.push(toolResultBlocksOf(entry)[0]);
          return reply(
            tu(
              "swarm_finish",
              {
                summary: "如实交付",
                requirements: [
                  { index: 1, met: true, evidence: "src/a 与 src/b 都保留了原有 API 签名" },
                  { index: 2, met: false, evidence: "未改数据库结构，但需要人工确认迁移脚本" },
                  { index: 3, met: true, evidence: "日志输出已过滤 token 与邮箱字段" },
                ],
              },
              "fin-6",
            ),
          );
        }
        if (state.lead === 9) {
          state.finishResult = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply("交付完成。");
        }
        throw new Error(`unexpected lead call ${state.lead}`);
      }
      if (entry.role === "worker") {
        const name = workerNameOf(entry);
        return reply(tu("swarm_submit_result", { status: "completed", summary: `${name} 完成` }, `${name}-sub`));
      }
      throw new Error(`unexpected role ${entry.role}`);
    },
  });
  try {
    const turn = await sendTurn(h, { messages: [{ role: "user", content: "写文档和日志，必须保留 API 兼容，不能改数据库结构，日志要脱敏。" }] });
    assert.equal(turn.sink.status, 200);
    assert.deepEqual(state.spawned.requirements, [
      { index: 1, text: "必须保留 API 兼容" },
      { index: 2, text: "不能改数据库结构" },
      { index: 3, text: "日志要脱敏" },
    ]);
    assert.deepEqual(state.waitSummary.requirements, state.spawned.requirements, "swarm_wait repeats the frozen list");
    assert.equal(state.attempts.length, 5);
    for (const attempt of state.attempts) assert.equal(attempt.is_error, true, "each invalid verdict set is rejected");
    assert.match(state.attempts[0].content, /冻结清单/);
    assert.match(state.attempts[0].content, /必须保留 API 兼容/);
    assert.match(state.attempts[0].content, /日志要脱敏/);
    assert.match(state.attempts[1].content, /越界/);
    assert.match(state.attempts[1].content, /冻结清单/);
    assert.match(state.attempts[2].content, /缺少 index：3/);
    assert.match(state.attempts[3].content, /至少 12 字符/);
    assert.match(state.attempts[4].content, /非空说明/);
    assert.deepEqual(state.finishResult, { status: "completed", verification: "unverified", summary: "如实交付" });
    const info = h.coordinator.stateInfo("sess-swarm");
    // read_state carries the frozen list in the same shape as swarm_wait.
    assert.deepEqual(info.requirements, [
      { index: 1, text: "必须保留 API 兼容" },
      { index: 2, text: "不能改数据库结构" },
      { index: 3, text: "日志要脱敏" },
    ]);
    assert.deepEqual(info.requirements, state.waitSummary.requirements, "read_state repeats the frozen list like swarm_wait");
    assert.equal(typeof info.workers[0].reworkRounds, "number");
    // No session: the payload shape stays stable (empty lists, not undefined).
    const empty = h.coordinator.stateInfo("sess-none");
    assert.deepEqual(empty.requirements, []);
    assert.deepEqual(empty.workers, []);
    const receipt = h.store.listReceipts(info.taskId, 120).find((item) => item.kind === "swarm_finish");
    assert.deepEqual(receipt.payload.requirements, [
      { index: 1, met: true, evidence: "src/a 与 src/b 都保留了原有 API 签名" },
      { index: 2, met: false, evidence: "未改数据库结构，但需要人工确认迁移脚本" },
      { index: 3, met: true, evidence: "日志输出已过滤 token 与邮箱字段" },
    ]);
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("swarm_finish aggregates all requirements defects into one refusal; structurally valid indexes count as covered", async () => {
  const state = { lead: 0, attempts: [], finishResult: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              {
                workers: [
                  { name: "a", mode: "text", goal: "写文档", brief: "只写文本", requirements: ["必须保留 API 兼容", "不能改数据库结构"] },
                  { name: "b", mode: "text", goal: "写日志", brief: "只写文本", requirements: ["必须保留 API 兼容", "日志要脱敏"] },
                ],
              },
              "sp-1",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "w-1"));
        if (state.lead === 3) {
          // index1 evidence too short + index3 missing: one aggregated refusal.
          return reply(
            tu(
              "swarm_finish",
              {
                summary: "多缺陷一次报",
                requirements: [
                  { index: 1, met: true, evidence: "ok" },
                  { index: 2, met: true, evidence: "未改数据库结构，迁移脚本人工确认过" },
                ],
              },
              "fin-bad1",
            ),
          );
        }
        if (state.lead === 4) {
          state.attempts.push(toolResultBlocksOf(entry)[0]);
          // too-short + duplicate + out-of-range + missing 2,3 in one refusal.
          return reply(
            tu(
              "swarm_finish",
              {
                summary: "结构缺陷也聚合",
                requirements: [
                  { index: 1, met: true, evidence: "ok" },
                  { index: 1, met: true, evidence: "src/a 与 src/b 都保留了原有 API 签名" },
                  { index: 9, met: false, evidence: "不属于冻结清单" },
                ],
              },
              "fin-bad2",
            ),
          );
        }
        if (state.lead === 5) {
          state.attempts.push(toolResultBlocksOf(entry)[0]);
          return reply(
            tu(
              "swarm_finish",
              {
                summary: "如实交付",
                requirements: [
                  { index: 1, met: true, evidence: "src/a 与 src/b 都保留了原有 API 签名" },
                  { index: 2, met: false, evidence: "未改数据库结构，但需要人工确认迁移脚本" },
                  { index: 3, met: true, evidence: "日志输出已过滤 token 与邮箱字段" },
                ],
              },
              "fin-ok",
            ),
          );
        }
        if (state.lead === 6) {
          state.finishResult = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply("交付完成。");
        }
        throw new Error(`unexpected lead call ${state.lead}`);
      }
      if (entry.role === "worker") {
        const name = workerNameOf(entry);
        return reply(tu("swarm_submit_result", { status: "completed", summary: `${name} 完成` }, `${name}-sub`));
      }
      throw new Error(`unexpected role ${entry.role}`);
    },
  });
  try {
    const turn = await sendTurn(h, { messages: [{ role: "user", content: "写文档和日志，必须保留 API 兼容，不能改数据库结构，日志要脱敏。" }] });
    assert.equal(turn.sink.status, 200);
    assert.deepEqual(turn.assistant.content, [{ type: "text", text: "交付完成。" }]);
    assert.equal(state.attempts.length, 2);
    for (const attempt of state.attempts) assert.equal(attempt.is_error, true);
    // Both defect categories land in the same single refusal.
    assert.match(state.attempts[0].content, /requirements index 1 标为 met=true 时需要至少 12 字符/);
    assert.match(state.attempts[0].content, /缺少 index：3/);
    // Structurally valid indexes count as covered even with invalid evidence.
    assert.doesNotMatch(state.attempts[0].content, /缺少 index：1/);
    assert.doesNotMatch(state.attempts[0].content, /缺少 index：2/);
    // Per-entry structural errors aggregate too, without phantom coverage gaps.
    assert.match(state.attempts[1].content, /requirements index 1 标为 met=true 时需要至少 12 字符/);
    assert.match(state.attempts[1].content, /requirements index 1 重复/);
    assert.match(state.attempts[1].content, /requirements index 9 越界/);
    assert.match(state.attempts[1].content, /缺少 index：2, 3/);
    assert.doesNotMatch(state.attempts[1].content, /缺少 index：1/);
    assert.deepEqual(state.finishResult, { status: "completed", verification: "unverified", summary: "如实交付" });
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("swarm_finish requirements stay optional when no worker froze any requirement", async () => {
  const state = { lead: 0, finishResult: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) return reply(tu("swarm_spawn", { workers: [{ name: "a", mode: "text", goal: "写", brief: "写" }] }, "sp-1"));
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "w-1"));
        if (state.lead === 3) return reply(tu("swarm_finish", { summary: "没有冻结要求" }, "fin-1"));
        if (state.lead === 4) {
          state.finishResult = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply("完成。");
        }
        throw new Error(`unexpected lead call ${state.lead}`);
      }
      if (entry.role === "worker") return reply(tu("swarm_submit_result", { status: "completed", summary: "好" }, "w-sub"));
      throw new Error(`unexpected role ${entry.role}`);
    },
  });
  try {
    const turn = await sendTurn(h, { messages: [{ role: "user", content: "写" }] });
    assert.equal(turn.sink.status, 200);
    assert.deepEqual(state.finishResult, { status: "completed", verification: "unverified", summary: "没有冻结要求" });
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("swarm_finish free-standing requirements keep the pre-freeze contract (non-empty met=true evidence, no 12-char floor)", async () => {
  const state = { lead: 0, finishResult: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) return reply(tu("swarm_spawn", { workers: [{ name: "a", mode: "text", goal: "写", brief: "写" }] }, "sp-1"));
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "w-1"));
        if (state.lead === 3) {
          return reply(
            tu("swarm_finish", { summary: "自由结论", requirements: [{ index: 1, met: true, evidence: "ok" }] }, "fin-1"),
          );
        }
        if (state.lead === 4) {
          state.finishResult = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply("完成。");
        }
        throw new Error(`unexpected lead call ${state.lead}`);
      }
      if (entry.role === "worker") return reply(tu("swarm_submit_result", { status: "completed", summary: "好" }, "w-sub"));
      throw new Error(`unexpected role ${entry.role}`);
    },
  });
  try {
    const turn = await sendTurn(h, { messages: [{ role: "user", content: "写" }] });
    assert.equal(turn.sink.status, 200);
    assert.deepEqual(state.finishResult, { status: "completed", verification: "unverified", summary: "自由结论" });
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("swarm_finish free-standing requirements still reject met=true with empty evidence", async () => {
  const state = { lead: 0, attempt: null, finishResult: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) return reply(tu("swarm_spawn", { workers: [{ name: "a", mode: "text", goal: "写", brief: "写" }] }, "sp-1"));
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "w-1"));
        if (state.lead === 3) {
          return reply(tu("swarm_finish", { summary: "空证据", requirements: [{ index: 1, met: true, evidence: "" }] }, "fin-1"));
        }
        if (state.lead === 4) {
          state.attempt = toolResultBlocksOf(entry)[0];
          return reply(tu("swarm_finish", { summary: "无结论" }, "fin-2"));
        }
        if (state.lead === 5) {
          state.finishResult = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply("完成。");
        }
        throw new Error(`unexpected lead call ${state.lead}`);
      }
      if (entry.role === "worker") return reply(tu("swarm_submit_result", { status: "completed", summary: "好" }, "w-sub"));
      throw new Error(`unexpected role ${entry.role}`);
    },
  });
  try {
    const turn = await sendTurn(h, { messages: [{ role: "user", content: "写" }] });
    assert.equal(turn.sink.status, 200);
    assert.equal(state.attempt.is_error, true);
    assert.match(state.attempt.content, /非空 evidence/);
    assert.deepEqual(state.finishResult, { status: "completed", verification: "unverified", summary: "无结论" });
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("B1 rework spawn rejects overlapping paths against active or same-batch reworks atomically", async () => {
  const state = { lead: 0, worker: 0, spawnResults: null, batchReject: null, waitSummary: null, finishResult: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu("swarm_spawn", { workers: [{ name: "a", goal: "做 A", brief: "只改 src/a", allowedPaths: ["src/a"] }] }, "sp-a"),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait-1"));
        if (state.lead === 3) {
          const summary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          assert.equal(summary.workers[0].state, "completed");
          // B is allowed because A is terminal; reworking A right after sees
          // B queued (non-terminal) and must be rejected.
          return reply(
            tu("swarm_spawn", { workers: [{ name: "b", goal: "做 B", brief: "只改 src/a", allowedPaths: ["src/a"] }] }, "sp-b"),
            tu("swarm_spawn", { name: "a", reworkFeedback: "请返工 A" }, "sp-a-rework"),
          );
        }
        if (state.lead === 4) {
          state.spawnResults = resultMap(toolResultBlocksOf(entry));
          return reply(tu("swarm_wait", {}, "wait-2"));
        }
        if (state.lead === 5) {
          // Both are terminal now; a same-batch rework of both overlapping
          // workers is rejected atomically before any state mutation.
          return reply(
            tu(
              "swarm_spawn",
              {
                workers: [
                  { name: "a", reworkFeedback: "一起返工 A" },
                  { name: "b", reworkFeedback: "一起返工 B" },
                ],
              },
              "sp-batch-rework",
            ),
          );
        }
        if (state.lead === 6) {
          state.batchReject = toolResultBlocksOf(entry)[0];
          return reply(tu("swarm_finish", { summary: "完成" }, "fin"));
        }
        if (state.lead === 7) {
          state.finishResult = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply("完成。");
        }
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        const name = workerNameOf(entry);
        state.worker += 1;
        return reply(tu("swarm_submit_result", { status: "completed", summary: `${name} done` }, `${name}-sub`));
      }
      throw new Error("unexpected role");
    },
  });
  try {
    const turn = await sendTurn(h, { messages: [{ role: "user", content: "做 A 和 B。" }] });
    assert.equal(turn.sink.status, 200);
    assert.equal(state.spawnResults.get("sp-b").is_error, undefined, "B spawns after A completed");
    const reworkError = state.spawnResults.get("sp-a-rework");
    assert.equal(reworkError.is_error, true);
    assert.match(reworkError.content, /allowedPaths 重叠/);
    assert.match(reworkError.content, /"b"/);
    assert.equal(state.batchReject.is_error, true);
    assert.match(state.batchReject.content, /allowedPaths 重叠/);
    assert.equal(state.worker, 2, "only the two initial workers ran");
    const info = h.coordinator.stateInfo("sess-swarm");
    const workers = Object.fromEntries(info.workers.map((worker) => [worker.name, worker]));
    assert.equal(workers.a.reworkRounds, 0, "a rejected rework never consumes a round");
    assert.equal(workers.b.reworkRounds, 0);
    const receipts = h.store.listReceipts(info.taskId, 100);
    assert.equal(receipts.filter((receipt) => receipt.kind === "swarm_rework").length, 0);
    assert.equal(state.finishResult.status, "completed");
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("B1 activateQueuedWorkers blocks an overlapping verifier-fix requeue with reason path_overlap", async () => {
  const state = { lead: 0, worker: {}, verifier: 0, verifyResult: null, finishResult: null };
  const logs = [];
  const h = makeHarness({
    extra: { log: (line) => logs.push(String(line)) },
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              {
                workers: [
                  {
                    name: "a",
                    goal: "做 A",
                    brief: "只改 src/shared",
                    allowedPaths: ["src/shared"],
                    checks: [{ id: "check-1", command: "npm test" }],
                  },
                ],
              },
              "sp-a",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait-1"));
        if (state.lead === 3) {
          const summary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          assert.equal(summary.workers[0].verification.outcome, "verified");
          return reply(
            tu(
              "swarm_spawn",
              {
                workers: [
                  {
                    name: "b",
                    goal: "做 B",
                    brief: "只改 src/shared",
                    allowedPaths: ["src/shared"],
                    checks: [{ id: "check-1", command: "npm test" }],
                  },
                ],
              },
              "sp-b",
            ),
          );
        }
        if (state.lead === 4) return reply(tu("swarm_wait", {}, "wait-2"));
        if (state.lead === 5) {
          const summary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          assert.equal(summary.workers.find((worker) => worker.name === "b").verification.outcome, "verified");
          return reply(tu("swarm_verify", { workers: ["a", "b"] }, "verify-1"));
        }
        if (state.lead === 6) {
          state.verifyResult = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply(
            tu("swarm_finish", { summary: "A 返工后完成", verificationOverride: "已人工确认返工结果满足要求无需二次验证" }, "fin"),
          );
        }
        if (state.lead === 7) {
          state.finishResult = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply("完成。");
        }
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        const name = workerNameOf(entry);
        state.worker[name] = (state.worker[name] ?? 0) + 1;
        return reply(tu("swarm_submit_result", { status: "completed", summary: `${name} v${state.worker[name]}` }, `${name}-sub-${state.worker[name]}`));
      }
      if (entry.role === "verifier") {
        state.verifier += 1;
        if (state.verifier === 1 || state.verifier === 3 || state.verifier === 5) {
          return reply(tu("Bash", { command: "npm test" }, `v-bash-${state.verifier}`));
        }
        if (state.verifier === 2) {
          return reply(
            tu(
              "swarm_submit_verification",
              {
                summary: "A 第一次通过",
                workers: [{ name: "a", checks: [{ id: "check-1", status: "passed", exitCode: 0, summary: "ok" }], verdict: "pass" }],
              },
              "v-sub-1",
            ),
          );
        }
        if (state.verifier === 4) {
          return reply(
            tu(
              "swarm_submit_verification",
              {
                summary: "B 第一次通过",
                workers: [{ name: "b", checks: [{ id: "check-1", status: "passed", exitCode: 0, summary: "ok" }], verdict: "pass" }],
              },
              "v-sub-2",
            ),
          );
        }
        if (state.verifier === 6) {
          return reply(
            tu(
              "swarm_submit_verification",
              {
                summary: "重验判定两个都需返工",
                workers: [
                  {
                    name: "a",
                    checks: [{ id: "check-1", status: "failed", exitCode: 1, summary: "fail a" }],
                    verdict: "fix",
                    findings: "修复 A",
                  },
                  {
                    name: "b",
                    checks: [{ id: "check-1", status: "failed", exitCode: 1, summary: "fail b" }],
                    verdict: "fix",
                    findings: "修复 B",
                  },
                ],
              },
              "v-sub-3",
            ),
          );
        }
        throw new Error(`unexpected verifier ${state.verifier}`);
      }
      throw new Error("unexpected role");
    },
  });
  try {
    const messages = [{ role: "user", content: "实现并验收。" }];
    const t1 = await sendTurn(h, { messages });
    const bash1 = toolUseBlocks(t1)[0];
    assert.equal(bash1.name, "Bash");
    const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(bash1.id, "pass")]) });
    const bash2 = toolUseBlocks(t2)[0];
    assert.equal(bash2.name, "Bash");
    const t3 = await sendTurn(h, {
      messages: [
        ...messages,
        t1.assistant,
        { role: "user", content: [tr(bash1.id, "pass")] },
        t2.assistant,
        { role: "user", content: [tr(bash2.id, "pass")] },
      ],
    });
    const bash3 = toolUseBlocks(t3)[0];
    assert.equal(bash3.name, "Bash");
    const t4 = await sendTurn(h, {
      messages: [
        ...messages,
        t1.assistant,
        { role: "user", content: [tr(bash1.id, "pass")] },
        t2.assistant,
        { role: "user", content: [tr(bash2.id, "pass")] },
        t3.assistant,
        { role: "user", content: [tr(bash3.id, "pass")] },
      ],
    });
    assert.equal(t4.sink.status, 200);
    assert.deepEqual(t4.assistant.content, [{ type: "text", text: "完成。" }]);

    assert.equal(state.worker.a, 2, "the first re-queued worker ran its fix round");
    assert.equal(state.worker.b, 1, "the overlapping re-queued worker never ran");
    const info = h.coordinator.stateInfo("sess-swarm");
    const byName = Object.fromEntries(info.workers.map((worker) => [worker.name, worker]));
    assert.equal(byName.a.state, "completed");
    assert.equal(byName.b.state, "blocked");
    assert.equal(byName.b.reason, "path_overlap");
    assert.equal(byName.b.needsHuman, false);
    const session = h.coordinator.session("sess-swarm");
    assert.equal(session.workers.get("b").loop, null);
    const waitB = state.verifyResult.workers.find((worker) => worker.name === "b");
    assert.equal(waitB.state, "blocked");
    assert.equal(waitB.reason, "path_overlap");
    const receipts = h.store.listReceipts(info.taskId, 200);
    const blocked = receipts.find((receipt) => receipt.kind === "swarm_worker_blocked");
    assert.deepEqual(blocked.payload, { name: "b", paths: ["src/shared"], reason: "path_overlap" });
    const posts = h.store.listSwarmPosts(info.taskId);
    const blockedPost = posts.find((post) => post.kind === "blocked" && post.sender === "coordinator");
    assert.ok(blockedPost, "a coordinator blocked board post names the conflict");
    assert.match(blockedPost.content, /worker b/);
    assert.match(blockedPost.content, /worker a/);
    assert.match(blockedPost.content, /src\/shared/);
    // The path_overlap activation branch also writes the failWorker-shaped
    // host log line (its board post is the kind "blocked" one above).
    assert.ok(
      logs.some((line) => line.includes("swarm worker b: blocked (path_overlap)") && line.includes("worker a")),
      "the path_overlap activation branch writes a host log line naming the conflict",
    );
    assert.equal(state.finishResult.status, "completed");
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("B2 lead terminal mapping: 404 model-not-found rewrites to 400 with x-should-retry false and a dedicated message", async () => {
  const h = makeHarness({
    handler: async () => {
      throw swarmError("llm_upstream_status", "p-lead/lead-model 返回 HTTP 404", {
        status: 404,
        body: '{"error":{"type":"not_found_error","message":"model p-lead/lead-model not found"}}',
        retryHeaders: { "x-should-retry": "true", "retry-after": "5" },
      });
    },
  });
  try {
    const turn = await sendTurn(h, { messages: [{ role: "user", content: "hello" }] });
    assert.equal(turn.sink.status, 400);
    assert.equal(turn.result.status, 400);
    assert.equal(turn.json.error.type, "invalid_request_error");
    assert.equal(turn.sink.headers["x-should-retry"], "false", "upstream x-should-retry:true is overridden");
    assert.equal(turn.sink.headers["retry-after"], "5");
    const taskId = h.coordinator.session("sess-swarm").taskId;
    assert.equal(
      turn.json.error.message,
      "Swarm coordinator 调用失败：lead 模型 p-lead/lead-model 未找到或未被上游服务（HTTP 404），请检查 Swarm 面板的 lead 模型配置" +
        ` [${taskId.slice(5, 13)}]`,
    );
    const receipts = h.store.listReceipts(taskId, 50);
    const leadError = receipts.find((receipt) => receipt.kind === "lead_error");
    assert.ok(leadError);
    assert.match(leadError.payload.summary, /model p-lead\/lead-model not found/);
    assert.equal(leadError.payload.status, 400, "the terminal mapping status (404 rewritten to 400) is recorded");
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("B2 lead terminal mapping: 429/401/400 keep their status and retry headers, map error.type, and include one route label + body summary", async () => {
  const cases = [
    {
      status: 429,
      type: "rate_limit_error",
      body: '{"error":{"message":"too many requests"}}',
      summary: "too many requests",
    },
    {
      status: 401,
      type: "authentication_error",
      body: '{"error":"invalid api key"}',
      summary: "invalid api key",
    },
    {
      status: 400,
      type: "invalid_request_error",
      body: '{"message":"invalid max_tokens"}',
      summary: "invalid max_tokens",
    },
  ];
  for (const entry of cases) {
    const h = makeHarness({
      handler: async () => {
        throw swarmError("llm_upstream_status", "p-lead/lead-model 返回 HTTP " + entry.status, {
          status: entry.status,
          body: entry.body,
          retryHeaders: { "retry-after": "7", "x-should-retry": "true" },
        });
      },
    });
    try {
      const turn = await sendTurn(h, { messages: [{ role: "user", content: "hello" }] });
      assert.equal(turn.sink.status, entry.status);
      assert.equal(turn.json.error.type, entry.type);
      assert.equal(turn.sink.headers["retry-after"], "7");
      assert.equal(turn.sink.headers["x-should-retry"], "true");
      const message = turn.json.error.message;
      const taskId = h.coordinator.session("sess-swarm").taskId;
      assert.ok(message.startsWith("Swarm coordinator 调用失败：lead 模型 p-lead/lead-model 调用失败（HTTP " + entry.status + "）："));
      assert.ok(message.endsWith(`${entry.summary} [${taskId.slice(5, 13)}]`));
      assert.equal(message.split("p-lead/lead-model").length - 1, 1, "the route label appears exactly once");
      assert.doesNotMatch(message, /全部 lead 路由已试尽/);
    } finally {
      h.coordinator.close();
      h.store.close();
    }
  }
});

test("B2 lead failover logs and receipts carry a flattened non-JSON body summary; multi-route failure names every route", async () => {
  const logs = [];
  const secondLead = { providerId: "p-lead-b", modelId: "lead-model-b", baseUrl: "http://127.0.0.1:9/v1", apiKey: "k" };
  const h1 = makeHarness({
    leadRoutes: [LEAD_ROUTE, secondLead],
    extra: { log: (line) => logs.push(String(line)) },
    handler: async (entry) => {
      if (entry.route.providerId === "p-lead") {
        throw swarmError("llm_upstream_status", "p-lead/lead-model 返回 HTTP 502", {
          status: 502,
          body: "upstream exploded\nline two",
        });
      }
      return reply("备用成功。");
    },
  });
  try {
    const turn = await sendTurn(h1, { messages: [{ role: "user", content: "hello" }] });
    assert.equal(turn.sink.status, 200);
    assert.deepEqual(turn.assistant.content, [{ type: "text", text: "备用成功。" }]);
    assert.ok(
      logs.some((line) => line.includes("swarm lead failover p-lead/lead-model → p-lead-b/lead-model-b") && line.includes("upstream exploded line two")),
      "the failover log carries the flattened body summary",
    );
    const receipts = h1.store.listReceipts(h1.coordinator.session("sess-swarm").taskId, 50);
    const failover = receipts.find((receipt) => receipt.kind === "lead_failover");
    assert.equal(failover.payload.summary, "upstream exploded line two");
  } finally {
    h1.coordinator.close();
    h1.store.close();
  }

  const h2 = makeHarness({
    leadRoutes: [LEAD_ROUTE, secondLead],
    handler: async (entry) => {
      if (entry.route.providerId === "p-lead") {
        throw swarmError("llm_upstream_status", "p-lead/lead-model 返回 HTTP 500", {
          status: 500,
          body: '{"error":{"message":"primary broke"}}',
        });
      }
      throw swarmError("llm_upstream_status", "p-lead-b/lead-model-b 返回 HTTP 400", {
        status: 400,
        body: '{"error":{"message":"fallback bad request"}}',
      });
    },
  });
  try {
    const turn = await sendTurn(h2, { messages: [{ role: "user", content: "hello" }] });
    assert.equal(turn.sink.status, 400);
    assert.equal(turn.json.error.type, "invalid_request_error");
    const taskId2 = h2.coordinator.session("sess-swarm").taskId;
    assert.equal(
      turn.json.error.message,
      "Swarm coordinator 调用失败：全部 lead 路由已试尽（p-lead/lead-model → p-lead-b/lead-model-b）：" +
        `p-lead/lead-model：primary broke；p-lead-b/lead-model-b：fallback bad request [${taskId2.slice(5, 13)}]`,
    );
    const receipts = h2.store.listReceipts(taskId2, 50);
    const leadError = receipts.find((receipt) => receipt.kind === "lead_error");
    assert.equal(leadError.payload.summary, "fallback bad request");
  } finally {
    h2.coordinator.close();
    h2.store.close();
  }
});

test("B3 worker failure: 429 logs, posts a worker_failed board note, records the receipt and exposes error/reasonText", async () => {
  const logs = [];
  const state = { lead: 0, waitSummary: null, finishResult: null };
  const h = makeHarness({
    extra: { log: (line) => logs.push(String(line)) },
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(tu("swarm_spawn", { workers: [{ name: "a", mode: "text", goal: "写", brief: "只写" }] }, "sp"));
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) {
          state.waitSummary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply(tu("swarm_finish", { summary: "记录失败" }, "fin"));
        }
        if (state.lead === 4) {
          state.finishResult = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply("已记录。");
        }
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        throw swarmError("llm_upstream_status", "p-worker/worker-model 返回 HTTP 429", {
          status: 429,
          body: '{"error":{"message":"rate limited"}}',
        });
      }
      throw new Error("unexpected role");
    },
  });
  try {
    const turn = await sendTurn(h, { messages: [{ role: "user", content: "写" }] });
    assert.equal(turn.sink.status, 200);
    assert.equal(state.finishResult.status, "completed");
    const waited = state.waitSummary.workers[0];
    assert.equal(waited.state, "failed");
    assert.equal(waited.reason, "llm_upstream_status");
    assert.equal(waited.reasonText, "上游返回错误");
    assert.match(waited.error, /HTTP 429/);
    assert.equal(waited.error.includes("\n"), false);
    const info = h.coordinator.stateInfo("sess-swarm");
    assert.equal(info.workers[0].reason, "llm_upstream_status");
    assert.equal(info.workers[0].reasonText, "上游返回错误");
    assert.match(info.workers[0].error, /HTTP 429/);
    const receipts = h.store.listReceipts(info.taskId, 100);
    const failed = receipts.find((receipt) => receipt.kind === "swarm_worker_failed");
    assert.deepEqual(Object.keys(failed.payload).sort(), ["error", "name", "reason", "state", "truncated"]);
    assert.equal(failed.payload.name, "a");
    assert.equal(failed.payload.state, "failed");
    assert.equal(failed.payload.reason, "llm_upstream_status");
    assert.equal(failed.payload.truncated, false);
    assert.match(failed.payload.error, /HTTP 429/);
    const posts = h.store.listSwarmPosts(info.taskId);
    const failedPost = posts.find((post) => post.kind === "worker_failed" && post.sender === "coordinator");
    assert.ok(failedPost, "coordinator worker_failed board post recorded");
    assert.deepEqual(failedPost.recipients, ["@coordinator"]);
    assert.match(failedPost.content, /worker a/);
    assert.match(failedPost.content, /llm_upstream_status/);
    assert.match(failedPost.content, /上游返回错误/);
    assert.match(failedPost.content, /HTTP 429/);
    assert.ok(
      logs.some((line) => line.includes("swarm worker a") && line.includes("llm_upstream_status") && line.includes("HTTP 429")),
      "log line names the worker, reason and error",
    );
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("B3 worker failure: step limit (maxWorkerSteps:1) records readable reason/error, board post and receipt", async () => {
  const logs = [];
  const state = { lead: 0, worker: 0, waitSummary: null, finishResult: null };
  const h = makeHarness({
    workflowOptions: { maxWorkerSteps: 1 },
    extra: { log: (line) => logs.push(String(line)) },
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(tu("swarm_spawn", { workers: [{ name: "b", mode: "text", goal: "写", brief: "只写" }] }, "sp"));
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) {
          state.waitSummary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply(tu("swarm_finish", { summary: "记录步数上限" }, "fin"));
        }
        if (state.lead === 4) {
          state.finishResult = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply("已记录。");
        }
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        state.worker += 1;
        return reply(tu("swarm_post", { content: "ping" }, "w-post"));
      }
      throw new Error("unexpected role");
    },
  });
  try {
    const turn = await sendTurn(h, { messages: [{ role: "user", content: "写" }] });
    assert.equal(turn.sink.status, 200);
    assert.equal(state.worker, 1, "the second step hits the limit before calling the LLM again");
    assert.equal(state.finishResult.status, "completed");
    const waited = state.waitSummary.workers[0];
    assert.equal(waited.state, "failed");
    assert.equal(waited.reason, "worker_step_limit");
    assert.equal(waited.reasonText, "步数上限");
    assert.match(waited.error, /步数上限 1/);
    const info = h.coordinator.stateInfo("sess-swarm");
    assert.equal(info.workers[0].reason, "worker_step_limit");
    assert.equal(info.workers[0].reasonText, "步数上限");
    assert.match(info.workers[0].error, /步数上限 1/);
    const receipts = h.store.listReceipts(info.taskId, 100);
    const failed = receipts.find((receipt) => receipt.kind === "swarm_worker_failed");
    assert.deepEqual(Object.keys(failed.payload).sort(), ["error", "name", "reason", "state", "truncated"]);
    assert.equal(failed.payload.name, "b");
    assert.equal(failed.payload.reason, "worker_step_limit");
    assert.equal(failed.payload.truncated, false);
    const posts = h.store.listSwarmPosts(info.taskId);
    const failedPost = posts.find((post) => post.kind === "worker_failed" && post.sender === "coordinator");
    assert.ok(failedPost);
    assert.match(failedPost.content, /worker b/);
    assert.match(failedPost.content, /步数上限/);
    assert.match(failedPost.content, /步数上限 1/);
    assert.ok(
      logs.some((line) => line.includes("swarm worker b") && line.includes("worker_step_limit") && line.includes("步数上限 1")),
    );
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("B8 turn usage sums lead+worker+verifier calls per HTTP request and matches store usageByRole", async () => {
  const state = { lead: 0, worker: 0, verifier: 0, finishResult: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              {
                workers: [
                  {
                    name: "w",
                    goal: "实现",
                    brief: "只改 src",
                    allowedPaths: ["src"],
                    checks: [{ id: "check-1", command: "npm test" }],
                  },
                ],
              },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) {
          return reply(tu("swarm_finish", { summary: "完成" }, "fin"));
        }
        if (state.lead === 4) {
          state.finishResult = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply("最终答复。");
        }
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        state.worker += 1;
        if (state.worker === 1) {
          return reply(tu("Edit", { file_path: "src/a.js", old_string: "a", new_string: "b" }, "w-edit"));
        }
        const results = toolResultBlocksOf(entry);
        assert.equal(results[0].content, "edited");
        return reply(tu("swarm_submit_result", { status: "completed", summary: "实现完成" }, "w-sub"));
      }
      if (entry.role === "verifier") {
        state.verifier += 1;
        if (state.verifier === 1) return reply(tu("Bash", { command: "npm test" }, "v-bash"));
        const results = toolResultBlocksOf(entry);
        assert.equal(results[0].content, "1 test passed");
        return reply(
          tu(
            "swarm_submit_verification",
            {
              summary: "通过",
              workers: [
                {
                  name: "w",
                  checks: [{ id: "check-1", status: "passed", exitCode: 0, summary: "1 test passed" }],
                  verdict: "pass",
                },
              ],
            },
            "v-sub",
          ),
        );
      }
      throw new Error("unexpected role");
    },
  });
  try {
    const messages = [{ role: "user", content: "实现并验证。" }];
    const t1 = await sendTurn(h, { messages });
    assert.equal(t1.sink.status, 200);
    const editBlock = toolUseBlocks(t1)[0];
    assert.equal(editBlock.name, "Edit");
    assert.deepEqual(t1.json.usage, { input_tokens: 30, output_tokens: 15 }, "lead x2 + worker x1");

    const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(editBlock.id, "edited")]) });
    assert.equal(t2.sink.status, 200);
    const bashBlock = toolUseBlocks(t2)[0];
    assert.equal(bashBlock.name, "Bash");
    assert.deepEqual(t2.json.usage, { input_tokens: 20, output_tokens: 10 }, "worker x1 + verifier x1");

    const t3 = await sendTurn(h, {
      messages: [
        ...messages,
        t1.assistant,
        { role: "user", content: [tr(editBlock.id, "edited")] },
        t2.assistant,
        { role: "user", content: [tr(bashBlock.id, "1 test passed")] },
      ],
    });
    assert.equal(t3.sink.status, 200);
    assert.deepEqual(t3.assistant.content, [{ type: "text", text: "最终答复。" }]);
    assert.deepEqual(t3.json.usage, { input_tokens: 30, output_tokens: 15 }, "verifier x1 + lead x2");
    assert.equal(state.finishResult.status, "completed");

    // max_tokens semantics: client max_tokens reaches every lead step; workers
    // and verifier keep the gateway default 8192.
    for (const call of h.calls) {
      if (call.role === "lead") assert.equal(call.maxTokens, 4096);
      else assert.equal(call.maxTokens, 8192, `${call.role} uses the gateway default`);
    }

    const info = h.coordinator.stateInfo("sess-swarm");
    const byRole = info.usage;
    assert.equal(byRole.lead.input, 40);
    assert.equal(byRole.lead.output, 20);
    assert.equal(byRole.worker.input, 20);
    assert.equal(byRole.worker.output, 10);
    assert.equal(byRole.verifier.input, 20);
    assert.equal(byRole.verifier.output, 10);
    const total = Object.values(byRole).reduce(
      (sum, bucket) => ({ input: sum.input + bucket.input, output: sum.output + bucket.output }),
      { input: 0, output: 0 },
    );
    const responseSum = [t1, t2, t3].reduce(
      (sum, turn) => ({
        input: sum.input + turn.json.usage.input_tokens,
        output: sum.output + turn.json.usage.output_tokens,
      }),
      { input: 0, output: 0 },
    );
    assert.deepEqual(responseSum, total, "sum of per-response usage equals store usageByRole totals");
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("B5 step-limit pause resumes the same task on the next user message and keeps workers/requirements/board", async () => {
  const state = { lead: 0, worker: 0, waitSummary: null, finishResult: null, resumeMessages: null };
  const h = makeHarness({
    workflowOptions: { maxCoordinatorSteps: 4 },
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              { workers: [{ name: "w1", mode: "text", goal: "写第一段", brief: "只写文本", requirements: ["必须保留 API 兼容"] }] },
              "sp-1",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_post", { content: "p1" }, "post-1"));
        if (state.lead === 3) return reply(tu("swarm_post", { content: "p2" }, "post-2"));
        if (state.lead === 4) return reply(tu("swarm_post", { content: "p3" }, "post-3"));
        if (state.lead === 5) {
          state.resumeMessages = entry.messages;
          return reply(
            tu(
              "swarm_spawn",
              { workers: [{ name: "w2", mode: "text", goal: "写第二段", brief: "只写文本", requirements: ["新增 X 必须保留"] }] },
              "sp-2",
            ),
          );
        }
        if (state.lead === 6) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 7) {
          state.waitSummary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply(
            tu(
              "swarm_finish",
              {
                summary: "两轮都完成",
                requirements: [
                  { index: 1, met: true, evidence: "src/a 已实现并核对，API 兼容性保持不变" },
                  { index: 2, met: true, evidence: "src/b 已新增 X 并通过回归核对" },
                ],
              },
              "fin",
            ),
          );
        }
        if (state.lead === 8) {
          state.finishResult = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply("续跑完成。");
        }
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        const name = workerNameOf(entry);
        state.worker += 1;
        return reply(tu("swarm_submit_result", { status: "completed", summary: `${name} 完成` }, `${name}-sub`));
      }
      throw new Error("unexpected role");
    },
  });
  try {
    const messages = [{ role: "user", content: "第一轮需求：必须保留 API 兼容。" }];
    const t1 = await sendTurn(h, { messages });
    assert.equal(t1.sink.status, 200);
    assert.match(t1.json.content[0].text, /内部步骤达到上限后暂停/);
    const info1 = h.coordinator.stateInfo("sess-swarm");
    assert.equal(h.store.loadState(info1.taskId).phase, "PAUSED");
    assert.equal(info1.workers.length, 1);
    assert.deepEqual(info1.requirements.map((item) => item.text), ["必须保留 API 兼容"]);
    const seqBefore = info1.boardLatestSeq;
    assert.ok(seqBefore >= 4, "brief + three board posts landed");
    const sessionBefore = h.coordinator.session("sess-swarm");
    const textsBefore = [...sessionBefore.texts];

    const newText = "第二轮要求：必须保留 API 兼容，并且新增 X 必须保留。";
    const t2 = await sendTurn(h, {
      messages: [...messages, t1.assistant, { role: "user", content: newText }],
    });
    assert.equal(t2.sink.status, 200);
    assert.deepEqual(t2.assistant.content, [{ type: "text", text: "续跑完成。" }]);
    assert.equal(state.finishResult.status, "completed");

    const info2 = h.coordinator.stateInfo("sess-swarm");
    assert.equal(info2.taskId, info1.taskId, "the paused task is resumed, not replaced");
    assert.deepEqual(
      info2.workers.map((worker) => worker.name),
      ["w1", "w2"],
    );
    assert.deepEqual(
      info2.requirements.map((item) => item.text),
      ["必须保留 API 兼容", "新增 X 必须保留"],
    );
    assert.ok(info2.boardLatestSeq > seqBefore, "the board sequence continues");
    assert.equal(state.waitSummary.workers.every((worker) => worker.state === "completed"), true);

    const session = h.coordinator.session("sess-swarm");
    assert.deepEqual(session.texts.slice(0, textsBefore.length), textsBefore);
    assert.equal(session.texts[session.texts.length - 1], newText);
    const lastUser = [...state.resumeMessages].reverse().find((message) => message.role === "user");
    const lastUserText = Array.isArray(lastUser.content)
      ? lastUser.content.filter((block) => block.type === "text").map((block) => block.text).join("\n")
      : String(lastUser.content);
    assert.match(lastUserText, /\[提示\] 本轮 Coordinator/);
    assert.match(lastUserText, /如需另起新任务请新开会话/);
    assert.ok(lastUserText.includes(newText), "the new user text merged into the last user message");
    // Never three consecutive user messages: the merged message is the last one.
    assert.equal(state.resumeMessages[state.resumeMessages.length - 1].role, "user");
    assert.notEqual(state.resumeMessages[state.resumeMessages.length - 2]?.role, "assistant");

    const events = h.store.listEvents(info1.taskId, 200).reverse();
    const types = events.map((event) => event.type);
    assert.ok(types.indexOf("task/paused") < types.indexOf("task/resumed"), "task/resumed follows task/paused");
    assert.ok(types.indexOf("task/resumed") < types.indexOf("task/completed"), "task/completed follows task/resumed");
    assert.equal(h.store.loadState(info1.taskId).phase, "COMPLETED");
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("B5 pause resume boundaries: finished/aborted/orphan/empty text and a new sessionKey still reset", async () => {
  const build = (finalText) => {
    const state = { lead: 0 };
    const h = makeHarness({
      workflowOptions: { maxCoordinatorSteps: 1 },
      handler: async (entry) => {
        if (entry.role !== "lead") throw new Error("unexpected role");
        state.lead += 1;
        if (state.lead === 1) return reply(tu("swarm_read", { sinceSeq: 0 }, "r-1"));
        return reply(finalText);
      },
    });
    return { h, state };
  };
  const pauseOnce = async (h) => {
    const messages = [{ role: "user", content: "第一轮任务" }];
    const t1 = await sendTurn(h, { messages });
    assert.equal(t1.sink.status, 200);
    const taskId = h.coordinator.stateInfo("sess-swarm").taskId;
    assert.equal(h.store.loadState(taskId).phase, "PAUSED");
    return { messages, t1, taskId };
  };
  const assertReset = async (h, t2, taskId) => {
    assert.equal(t2.sink.status, 200);
    const info = h.coordinator.stateInfo("sess-swarm");
    assert.notEqual(info.taskId, taskId, "a fresh task is started");
    assert.equal(info.workers.length, 0);
    assert.deepEqual(info.requirements, []);
    assert.equal(info.boardLatestSeq, 0);
    assert.equal(h.store.loadState(info.taskId).phase, "DIRECT");
  };

  // empty text
  {
    const { h } = build("新任务答复。");
    try {
      const { messages, t1, taskId } = await pauseOnce(h);
      const t2 = await sendTurn(h, { messages: [...messages, t1.assistant, { role: "user", content: "   " }] });
      await assertReset(h, t2, taskId);
    } finally {
      h.coordinator.close();
      h.store.close();
    }
  }
  // orphan tool_result
  {
    const { h } = build("新任务答复。");
    try {
      const { messages, t1, taskId } = await pauseOnce(h);
      const t2 = await sendTurn(h, {
        messages: [
          ...messages,
          t1.assistant,
          { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_never_issued", content: "x" }] },
        ],
      });
      await assertReset(h, t2, taskId);
    } finally {
      h.coordinator.close();
      h.store.close();
    }
  }
  // aborted
  {
    const { h } = build("新任务答复。");
    try {
      const { messages, t1, taskId } = await pauseOnce(h);
      h.coordinator.abortSession("sess-swarm", "client_aborted");
      const t2 = await sendTurn(h, { messages: [...messages, t1.assistant, { role: "user", content: "继续" }] });
      await assertReset(h, t2, taskId);
    } finally {
      h.coordinator.close();
      h.store.close();
    }
  }
  // finished
  {
    const { h } = build("新任务答复。");
    try {
      const { messages, t1, taskId } = await pauseOnce(h);
      h.coordinator.session("sess-swarm").finished = true;
      const t2 = await sendTurn(h, { messages: [...messages, t1.assistant, { role: "user", content: "继续" }] });
      await assertReset(h, t2, taskId);
    } finally {
      h.coordinator.close();
      h.store.close();
    }
  }
  // explicit new sessionKey
  {
    const { h } = build("新任务答复。");
    try {
      const { taskId } = await pauseOnce(h);
      const t2 = await sendTurn(h, {
        messages: [{ role: "user", content: "另一个会话的任务" }],
        sessionKey: "sess-other",
      });
      assert.equal(t2.sink.status, 200);
      const other = h.coordinator.stateInfo("sess-other");
      assert.notEqual(other.taskId, taskId);
      assert.equal(other.workers.length, 0);
      assert.equal(h.store.loadState(other.taskId).phase, "DIRECT");
    } finally {
      h.coordinator.close();
      h.store.close();
    }
  }
});

test("B5 pause -> resume -> pause -> resume keeps the same task and appends task/resumed each time", async () => {
  const state = { lead: 0 };
  const h = makeHarness({
    workflowOptions: { maxCoordinatorSteps: 1 },
    handler: async (entry) => {
      if (entry.role !== "lead") throw new Error("unexpected role");
      state.lead += 1;
      if (state.lead === 1 || state.lead === 2) {
        return reply(tu("swarm_read", { sinceSeq: 0 }, `r-${state.lead}`));
      }
      return reply("最终完成。");
    },
  });
  try {
    const messages = [{ role: "user", content: "长任务" }];
    const t1 = await sendTurn(h, { messages });
    assert.equal(t1.sink.status, 200);
    const taskId = h.coordinator.stateInfo("sess-swarm").taskId;
    assert.equal(h.store.loadState(taskId).phase, "PAUSED");

    const t2 = await sendTurn(h, {
      messages: [...messages, t1.assistant, { role: "user", content: "继续第一步" }],
    });
    assert.equal(t2.sink.status, 200);
    assert.match(t2.json.content[0].text, /内部步骤达到上限后暂停/);
    assert.equal(h.coordinator.stateInfo("sess-swarm").taskId, taskId);
    assert.equal(h.store.loadState(taskId).phase, "PAUSED");

    const t3 = await sendTurn(h, {
      messages: [
        ...messages,
        t1.assistant,
        { role: "user", content: "继续第一步" },
        t2.assistant,
        { role: "user", content: "继续第二步" },
      ],
    });
    assert.equal(t3.sink.status, 200);
    assert.deepEqual(t3.assistant.content, [{ type: "text", text: "最终完成。" }]);
    assert.equal(h.coordinator.stateInfo("sess-swarm").taskId, taskId);
    const types = h.store
      .listEvents(taskId, 200)
      .reverse()
      .map((event) => event.type);
    assert.equal(types.filter((type) => type === "task/paused").length, 2);
    assert.equal(types.filter((type) => type === "task/resumed").length, 2);
    assert.equal(h.store.loadState(taskId).phase, "DIRECT", "the resumed direct task stays open after a pure-text answer");
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("finish on the same step that exhausts the step budget closes the task: no pause text, no pausedByStepLimit, no task/paused", async () => {
  const state = { lead: 0 };
  const h = makeHarness({
    workflowOptions: { maxCoordinatorSteps: 1 },
    handler: async (entry) => {
      if (entry.role !== "lead") throw new Error("unexpected role");
      state.lead += 1;
      if (state.lead === 1) return reply(tu("swarm_finish", { summary: "一步交付完成" }, "fin"));
      return reply("第二轮答复。");
    },
  });
  try {
    const messages = [{ role: "user", content: "直接完成。" }];
    const t1 = await sendTurn(h, { messages });
    assert.equal(t1.sink.status, 200);
    const text = t1.json.content[0].text;
    assert.equal(text, "任务已完成（验证：unverified）。一步交付完成", "the user gets the truthful closing line, not the pause text");
    assert.doesNotMatch(text, /内部步骤达到上限后暂停/, "STEP_LIMIT_TEXT must not answer a finished task");
    const session = h.coordinator.session("sess-swarm");
    assert.equal(session.finished, true);
    assert.notEqual(session.pausedByStepLimit, true, "a finished session is never marked pausedByStepLimit");
    const taskId = h.coordinator.stateInfo("sess-swarm").taskId;
    assert.equal(h.store.loadState(taskId).phase, "COMPLETED");
    const types = h.store.listEvents(taskId, 200).map((event) => event.type);
    assert.equal(types.filter((type) => type === "task/paused").length, 0, "no task/paused event on a completed task");
    assert.equal(types.filter((type) => type === "task/completed").length, 1);

    // The next user message takes the normal finished-reset path: a fresh
    // task, not a resume of the completed one.
    const t2 = await sendTurn(h, { messages: [...messages, t1.assistant, { role: "user", content: "再做一个任务" }] });
    assert.equal(t2.sink.status, 200);
    assert.deepEqual(t2.assistant.content, [{ type: "text", text: "第二轮答复。" }]);
    const info = h.coordinator.stateInfo("sess-swarm");
    assert.notEqual(info.taskId, taskId, "a fresh task is started after a finished turn");
    assert.equal(h.store.loadState(info.taskId).phase, "DIRECT");
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("B7 role output budgets: catalog window, explicit knob min, config.maxTokens cap and workerModel override", async () => {
  const runBudgetCase = async ({ workflowOptions = {}, extra = {}, workerModel = null } = {}) => {
    let lead = 0;
    let worker = 0;
    let verifier = 0;
    const h = makeHarness({
      workflowOptions,
      extra,
      handler: async (entry) => {
        if (entry.tools.includes("swarm_spawn")) {
          lead += 1;
          if (lead === 1) {
            return reply(
              tu(
                "swarm_spawn",
                {
                  workers: [
                    {
                      name: "w",
                      goal: "实现",
                      brief: "只改 src",
                      allowedPaths: ["src"],
                      checks: [{ id: "check-1", command: "npm test" }],
                      ...(workerModel ? { workerModel } : {}),
                    },
                  ],
                },
                "sp",
              ),
            );
          }
          if (lead === 2) return reply(tu("swarm_wait", {}, "wait"));
          if (lead === 3) return reply(tu("swarm_finish", { summary: "完成" }, "fin"));
          return reply("完成。");
        }
        if (entry.tools.includes("swarm_submit_verification")) {
          verifier += 1;
          if (verifier === 1) return reply(tu("Bash", { command: "npm test" }, "v-bash"));
          return reply(
            tu(
              "swarm_submit_verification",
              {
                summary: "通过",
                workers: [{ name: "w", checks: [{ id: "check-1", status: "passed", exitCode: 0, summary: "ok" }], verdict: "pass" }],
              },
              "v-sub",
            ),
          );
        }
        worker += 1;
        if (worker === 1) return reply(tu("swarm_submit_result", { status: "completed", summary: "完成" }, "w-sub"));
        throw new Error(`unexpected worker call ${worker}`);
      },
    });
    try {
      const messages = [{ role: "user", content: "实现并验证。" }];
      const t1 = await sendTurn(h, { messages });
      const bash = toolUseBlocks(t1)[0];
      assert.equal(bash.name, "Bash");
      const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(bash.id, "ok")]) });
      assert.equal(t2.sink.status, 200);
      const workerCall = h.calls.find((call) => call.tools.includes("swarm_submit_result"));
      const verifierCall = h.calls.find((call) => call.tools.includes("swarm_submit_verification"));
      const leadCalls = h.calls.filter((call) => call.tools.includes("swarm_spawn"));
      assert.ok(workerCall && verifierCall && leadCalls.length);
      assert.ok(leadCalls.every((call) => call.maxTokens === 4096));
      return { worker: workerCall.maxTokens, verifier: verifierCall.maxTokens };
    } finally {
      h.coordinator.close();
      h.store.close();
    }
  };

  // Catalog windows reach both roles.
  assert.deepEqual(
    await runBudgetCase({ extra: { config: { workerMaxTokens: 64_000, verifierMaxTokens: 64_000 } } }),
    { worker: 64_000, verifier: 64_000 },
  );
  // An explicit workflowOptions knob lowers its role only (min of knob and window).
  assert.deepEqual(
    await runBudgetCase({
      workflowOptions: { workerMaxTokens: 4096 },
      extra: { config: { workerMaxTokens: 64_000, verifierMaxTokens: 64_000 } },
    }),
    { worker: 4096, verifier: 64_000 },
  );
  // config.maxTokens is a hard cap when a knob/window budget exists.
  assert.deepEqual(
    await runBudgetCase({
      workflowOptions: { workerMaxTokens: 4096 },
      extra: { config: { workerMaxTokens: 64_000, verifierMaxTokens: 64_000, maxTokens: 100 } },
    }),
    { worker: 100, verifier: 100 },
  );
  // Without a catalog, an explicit config.maxTokens keeps its old meaning.
  assert.deepEqual(
    await runBudgetCase({ extra: { config: { maxTokens: 20_000 } } }),
    { worker: 20_000, verifier: 20_000 },
  );
  // outputLimitForRoute alone can supply the windows.
  assert.deepEqual(
    await runBudgetCase({
      extra: {
        outputLimitForRoute: (modelId) => (modelId === "worker-model" || modelId === "verifier-model" ? 48_000 : null),
      },
    }),
    { worker: 48_000, verifier: 48_000 },
  );
  // A per-worker workerModel override resolves its own model's window.
  assert.deepEqual(
    await runBudgetCase({
      workerModel: "override/model",
      extra: {
        config: { workerMaxTokens: 64_000, verifierMaxTokens: 64_000 },
        resolveRoute: (spec) => {
          if (spec !== "override/model") throw new Error("unknown model");
          return { providerId: "p-override", modelId: "override-model", baseUrl: "http://127.0.0.1:4/v1", apiKey: "k" };
        },
        outputLimitForRoute: (modelId) => (modelId === "override-model" ? 32_000 : null),
      },
    }),
    { worker: 32_000, verifier: 64_000 },
  );
});

test("B4 event sourcing: two worker reports, verification, review and task/completed replay with continuous seq", async () => {
  const state = { lead: 0, worker: 0, verifier: 0 };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              {
                workers: [
                  {
                    name: "a",
                    goal: "做 A",
                    brief: "只改 src/a",
                    allowedPaths: ["src/a"],
                    checks: [{ id: "check-a", command: "npm test" }],
                  },
                  {
                    name: "b",
                    goal: "做 B",
                    brief: "只改 src/b",
                    allowedPaths: ["src/b"],
                    checks: [{ id: "check-b", command: "npm test" }],
                  },
                ],
              },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) return reply(tu("swarm_finish", { summary: "两个都完成" }, "fin"));
        if (state.lead === 4) return reply("完成。");
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        state.worker += 1;
        const name = workerNameOf(entry);
        return reply(tu("swarm_submit_result", { status: "completed", summary: `${name} done` }, `${name}-sub`));
      }
      if (entry.role === "verifier") {
        state.verifier += 1;
        if (state.verifier === 1) return reply(tu("Bash", { command: "npm test" }, "v-bash"));
        return reply(
          tu(
            "swarm_submit_verification",
            {
              summary: "两个都通过",
              workers: [
                { name: "a", checks: [{ id: "check-a", status: "passed", exitCode: 0, summary: "a ok" }], verdict: "pass" },
                { name: "b", checks: [{ id: "check-b", status: "passed", exitCode: 0, summary: "b ok" }], verdict: "pass" },
              ],
            },
            "v-sub",
          ),
        );
      }
      throw new Error("unexpected role");
    },
  });
  try {
    const messages = [{ role: "user", content: "做 A 和 B。" }];
    const t1 = await sendTurn(h, { messages });
    const bash = toolUseBlocks(t1)[0];
    assert.equal(bash.name, "Bash");
    const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(bash.id, "ok")]) });
    assert.equal(t2.sink.status, 200);
    assert.deepEqual(t2.assistant.content, [{ type: "text", text: "完成。" }]);

    const info = h.coordinator.stateInfo("sess-swarm");
    const events = h.store.listEvents(info.taskId, 200).reverse();
    assert.deepEqual(
      events.map((event) => event.seq),
      events.map((_, index) => index + 1),
      "event seq is continuous 1..N",
    );
    const types = events.map((event) => event.type);
    assert.equal(types.filter((type) => type === "work-order/prepared").length, 1);
    const reports = events.filter((event) => event.type === "report/submitted");
    assert.deepEqual(
      reports.map((event) => event.payload.report.worker),
      ["a", "b"],
      "both worker reports are kept in the event table",
    );
    assert.equal(types.filter((type) => type === "verification/completed").length, 1);
    assert.equal(types.filter((type) => type === "review/completed").length, 1);
    assert.equal(types[types.length - 1], "task/completed");

    const taskState = h.store.loadState(info.taskId);
    assert.equal(taskState.lastReport.worker, "b", "the reducer state keeps the last report");
    assert.equal(taskState.phase, "COMPLETED");
    const replayed = reduceAll(
      events.map((event) => ({
        schemaVersion: GATEWAY_SCHEMA_VERSION,
        id: event.id,
        taskId: event.taskId,
        seq: event.seq,
        revision: 1,
        type: event.type,
        createdAt: event.at,
        payload: event.payload,
      })),
    );
    assert.equal(replayed.verification, "verified");
    assert.equal(replayed.review.decision, "accept");
    assert.equal(replayed.reworkRounds, 0);
    assert.equal(replayed.verificationReport.checks.length, 2);
    assert.deepEqual(
      replayed.verificationReport.checks.map((check) => [check.worker, check.id, check.status]),
      [
        ["a", "check-a", "passed"],
        ["b", "check-b", "passed"],
      ],
    );
    assert.equal(replayed.verificationReport.workers.length, 2);
    assert.equal(h.store.workOrders(info.taskId).length, 1);
    assert.throws(
      () => h.store.append(info.taskId, "task/paused", {}),
      (err) => err.code === "event_conflict",
      "a terminal task rejects any later append",
    );
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("B4 event sourcing: verifier fix appends work-order/reworked, re-report and second verification", async () => {
  const state = { lead: 0, worker: 0, verifier: 0 };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              {
                workers: [
                  {
                    name: "w",
                    goal: "修正",
                    brief: "只改 src",
                    allowedPaths: ["src"],
                    checks: [{ id: "check-1", command: "npm test" }],
                  },
                ],
              },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) return reply(tu("swarm_finish", { summary: "返工后通过" }, "fin"));
        if (state.lead === 4) return reply("完成。");
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        state.worker += 1;
        return reply(
          tu(
            "swarm_submit_result",
            { status: "completed", summary: state.worker === 1 ? "first try" : "second try fixed" },
            `w-sub-${state.worker}`,
          ),
        );
      }
      if (entry.role === "verifier") {
        state.verifier += 1;
        if (state.verifier === 1 || state.verifier === 3) {
          return reply(tu("Bash", { command: "npm test" }, `v-bash-${state.verifier}`));
        }
        if (state.verifier === 2) {
          return reply(
            tu(
              "swarm_submit_verification",
              {
                summary: "第一次失败",
                workers: [
                  {
                    name: "w",
                    checks: [{ id: "check-1", status: "failed", exitCode: 1, summary: "fail" }],
                    verdict: "fix",
                    findings: "修复",
                  },
                ],
              },
              "v-sub-1",
            ),
          );
        }
        return reply(
          tu(
            "swarm_submit_verification",
            {
              summary: "第二次通过",
              workers: [
                {
                  name: "w",
                  checks: [{ id: "check-1", status: "passed", exitCode: 0, summary: "ok" }],
                  verdict: "pass",
                },
              ],
            },
            "v-sub-2",
          ),
        );
      }
      throw new Error("unexpected role");
    },
  });
  try {
    const messages = [{ role: "user", content: "修正。" }];
    const t1 = await sendTurn(h, { messages });
    const bash1 = toolUseBlocks(t1)[0];
    const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(bash1.id, "FAIL")]) });
    const bash2 = toolUseBlocks(t2)[0];
    const t3 = await sendTurn(h, {
      messages: [
        ...messages,
        t1.assistant,
        { role: "user", content: [tr(bash1.id, "FAIL")] },
        t2.assistant,
        { role: "user", content: [tr(bash2.id, "ok")] },
      ],
    });
    assert.equal(t3.sink.status, 200);
    assert.deepEqual(t3.assistant.content, [{ type: "text", text: "完成。" }]);

    const info = h.coordinator.stateInfo("sess-swarm");
    const events = h.store.listEvents(info.taskId, 200).reverse();
    const types = events.map((event) => event.type);
    assert.equal(types.filter((type) => type === "report/submitted").length, 2);
    assert.equal(types.filter((type) => type === "verification/completed").length, 2);
    assert.equal(types.filter((type) => type === "work-order/reworked").length, 1);
    assert.equal(types.filter((type) => type === "review/completed").length, 1);
    assert.equal(types[types.length - 1], "task/completed");
    const replayed = reduceAll(
      events.map((event) => ({
        schemaVersion: GATEWAY_SCHEMA_VERSION,
        id: event.id,
        taskId: event.taskId,
        seq: event.seq,
        revision: 1,
        type: event.type,
        createdAt: event.at,
        payload: event.payload,
      })),
    );
    assert.equal(replayed.reworkRounds, 1);
    assert.equal(replayed.verification, "verified");
    assert.equal(replayed.review.decision, "accept");
    assert.equal(replayed.verificationReport.checks.length, 1);
    assert.equal(replayed.verificationReport.checks[0].status, "passed");
    assert.equal(h.store.loadState(info.taskId).reworkRounds, 1);
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

// ---- 0.35.0 backend fixes: requirements gate, explore/text verification ----

test("swarm_spawn rejects non-array and invalid-entry requirements explicitly", async () => {
  const state = { lead: 0, results: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role !== "lead") throw new Error(`no worker may run, got ${entry.role}`);
      state.lead += 1;
      if (state.lead === 1) {
        return reply(
          tu("swarm_spawn", { workers: [{ name: "strreq", goal: "g", brief: "b", allowedPaths: ["src/a"], requirements: "必须保留 API" }] }, "req-str"),
          tu("swarm_spawn", { workers: [{ name: "nullreq", goal: "g", brief: "b", allowedPaths: ["src/b"], requirements: [null] }] }, "req-null"),
          tu("swarm_spawn", { workers: [{ name: "emptyreq", goal: "g", brief: "b", allowedPaths: ["src/c"], requirements: ["   "] }] }, "req-empty"),
          tu("swarm_spawn", { workers: [{ name: "numreq", goal: "g", brief: "b", allowedPaths: ["src/d"], requirements: [42] }] }, "req-num"),
        );
      }
      if (state.lead === 2) {
        state.results = toolResultBlocksOf(entry);
        return reply("畸形 requirements 被拒绝。");
      }
      throw new Error(`unexpected lead call ${state.lead}`);
    },
  });
  const turn = await sendTurn(h, { messages: [{ role: "user", content: "请实现功能，必须保留 API。" }] });
  assert.equal(turn.sink.status, 200);
  assert.deepEqual(turn.assistant.content, [{ type: "text", text: "畸形 requirements 被拒绝。" }]);
  const byId = resultMap(state.results);
  for (const id of ["req-str", "req-null", "req-empty", "req-num"]) {
    assert.equal(byId.get(id).is_error, true, id);
  }
  assert.match(byId.get("req-str").content, /worker "strreq" 的 requirements 必须是字符串数组/);
  assert.match(byId.get("req-null").content, /worker "nullreq" 的 requirements 含无效条目：null/);
  assert.match(byId.get("req-empty").content, /worker "emptyreq" 的 requirements 含无效条目："   "/);
  assert.match(byId.get("req-num").content, /worker "numreq" 的 requirements 含无效条目：42/);
  const info = h.coordinator.stateInfo("sess-swarm");
  assert.equal(info.workers.length, 0);
  assert.equal(pendingCount(h.coordinator), 0);
  h.coordinator.close();
  h.store.close();
});

test("explore/text workers with frozen checks enter verification; verifierMode off leaves them unverified and finish unverified", async () => {
  const state = { lead: 0, waitSummary: null, finishResult: null };
  const h = makeHarness({
    workflowOptions: { verifierMode: "off" },
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              {
                workers: [
                  { name: "impl", goal: "实现", brief: "只改 src", allowedPaths: ["src"], checks: [{ id: "impl-check", command: "npm test" }] },
                  { name: "texty", mode: "text", goal: "写文本", brief: "只写文本", checks: [{ id: "text-check", command: "npm run docs" }] },
                  { name: "explorey", mode: "explore", goal: "探索", brief: "只读", checks: [{ id: "explore-check", command: "npm run audit" }] },
                ],
              },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) {
          state.waitSummary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply(tu("swarm_finish", { summary: "验证关闭" }, "fin"));
        }
        if (state.lead === 4) {
          state.finishResult = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply("完成。");
        }
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        const name = workerNameOf(entry);
        return reply(tu("swarm_submit_result", { status: "completed", summary: `${name} done` }, `${name}-sub`));
      }
      throw new Error(`unexpected role ${entry.role}`);
    },
  });
  const turn = await sendTurn(h, { messages: [{ role: "user", content: "实现并写文档。" }] });
  assert.equal(turn.sink.status, 200);
  assert.deepEqual(state.finishResult, { status: "completed", verification: "unverified", summary: "验证关闭" });
  assert.equal(state.waitSummary.workers.length, 3);
  const info = h.coordinator.stateInfo("sess-swarm");
  const byName = Object.fromEntries(info.workers.map((worker) => [worker.name, worker]));
  for (const name of ["impl", "texty", "explorey"]) {
    assert.deepEqual(byName[name].verification, { outcome: "unverified", reason: "verifier_disabled" }, name);
  }
  h.coordinator.close();
  h.store.close();
});

test("auto verifier batch includes a completed text worker with frozen checks and finish reports verified", async () => {
  const state = { lead: 0, verifier: 0, verifierBrief: "", waitSummary: null, finishResult: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              { workers: [{ name: "doc", mode: "text", goal: "写文档", brief: "只写文本", checks: [{ id: "doc-check", command: "npm run docs" }] }] },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) {
          state.waitSummary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply(tu("swarm_finish", { summary: "文本验收通过" }, "fin"));
        }
        if (state.lead === 4) {
          state.finishResult = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply("完成。");
        }
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        return reply(tu("swarm_submit_result", { status: "completed", summary: "文档已写" }, "doc-sub"));
      }
      if (entry.role === "verifier") {
        state.verifier += 1;
        if (state.verifier === 1) {
          state.verifierBrief = briefOf(entry);
          return reply(tu("Bash", { command: "npm run docs" }, "v-bash"));
        }
        if (state.verifier === 2) {
          return reply(
            tu(
              "swarm_submit_verification",
              {
                summary: "文本检查通过",
                workers: [
                  {
                    name: "doc",
                    checks: [{ id: "doc-check", status: "passed", exitCode: 0, summary: "docs ok" }],
                    verdict: "pass",
                    findings: "",
                  },
                ],
              },
              "v-sub",
            ),
          );
        }
        throw new Error(`unexpected verifier ${state.verifier}`);
      }
      throw new Error(`unexpected role ${entry.role}`);
    },
  });
  const messages = [{ role: "user", content: "写文档。" }];
  const t1 = await sendTurn(h, { messages });
  const bash = toolUseBlocks(t1)[0];
  assert.equal(bash.name, "Bash");
  const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(bash.id, "docs ok")]) });
  assert.equal(t2.sink.status, 200);
  assert.deepEqual(t2.assistant.content, [{ type: "text", text: "完成。" }]);
  assert.match(state.verifierBrief, /worker "doc"/);
  assert.match(state.verifierBrief, /npm run docs/);
  assert.equal(state.waitSummary.workers[0].verification.outcome, "verified");
  assert.deepEqual(state.finishResult, { status: "completed", verification: "verified", summary: "文本验收通过" });
  const info = h.coordinator.stateInfo("sess-swarm");
  assert.equal(info.workers[0].verification.outcome, "verified");
  h.coordinator.close();
  h.store.close();
});

test("finish stays unverified when a verified implement worker is followed by an unverified text worker with checks", async () => {
  const state = { lead: 0, worker: {}, verifier: 0, waitSummary: null, finishResult: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              { workers: [{ name: "impl", goal: "实现", brief: "只改 src", allowedPaths: ["src"], checks: [{ id: "impl-check", command: "npm test" }] }] },
              "sp1",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait1"));
        if (state.lead === 3) {
          return reply(
            tu(
              "swarm_spawn",
              { workers: [{ name: "texty", mode: "text", goal: "写文本", brief: "只写文本", checks: [{ id: "text-check", command: "npm run docs" }] }] },
              "sp2",
            ),
          );
        }
        if (state.lead === 4) return reply(tu("swarm_wait", {}, "wait2"));
        if (state.lead === 5) {
          state.waitSummary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply(tu("swarm_finish", { summary: "含未验证文本 worker" }, "fin"));
        }
        if (state.lead === 6) {
          state.finishResult = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply("完成。");
        }
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        const name = workerNameOf(entry);
        state.worker[name] = (state.worker[name] ?? 0) + 1;
        return reply(tu("swarm_submit_result", { status: "completed", summary: `${name} done` }, `${name}-sub-${state.worker[name]}`));
      }
      if (entry.role === "verifier") {
        state.verifier += 1;
        if (state.verifier === 1) return reply(tu("Bash", { command: "npm test" }, "v-bash"));
        if (state.verifier === 2) {
          return reply(
            tu(
              "swarm_submit_verification",
              {
                summary: "实现检查通过",
                workers: [
                  {
                    name: "impl",
                    checks: [{ id: "impl-check", status: "passed", exitCode: 0, summary: "tests ok" }],
                    verdict: "pass",
                    findings: "",
                  },
                ],
              },
              "v-sub",
            ),
          );
        }
        if (state.verifier === 3) return reply("验收器结束但没有提交结构化报告");
        throw new Error(`unexpected verifier ${state.verifier}`);
      }
      throw new Error(`unexpected role ${entry.role}`);
    },
  });
  const messages = [{ role: "user", content: "实现并写文档。" }];
  const t1 = await sendTurn(h, { messages });
  const bash = toolUseBlocks(t1)[0];
  assert.equal(bash.name, "Bash");
  const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(bash.id, "tests ok")]) });
  assert.equal(t2.sink.status, 200);
  assert.deepEqual(t2.assistant.content, [{ type: "text", text: "完成。" }]);
  assert.equal(state.worker.impl, 1);
  assert.equal(state.worker.texty, 1);
  assert.equal(state.verifier, 3);
  const info = h.coordinator.stateInfo("sess-swarm");
  const byName = Object.fromEntries(info.workers.map((worker) => [worker.name, worker]));
  assert.equal(byName.impl.verification.outcome, "verified");
  assert.equal(byName.texty.verification.outcome, "unverified");
  assert.equal(byName.texty.verification.reason, "verifier_incomplete");
  assert.deepEqual(state.finishResult, { status: "completed", verification: "unverified", summary: "含未验证文本 worker" });
  const finishReceipt = h.store.listReceipts(info.taskId, 100).find((receipt) => receipt.kind === "swarm_finish");
  assert.equal(finishReceipt.payload.verification, "unverified");
  assert.equal(h.store.loadState(info.taskId).verification, "unverified");
  h.coordinator.close();
  h.store.close();
});

const MODEL_UNSERVED_PATTERN = new RegExp(
  String.raw`model.{0,80}(not (supported|accessible|available|found|enabled|allowed)|unsupported|does ?n[o']t exist|may not exist or you may not have access|unknown|invalid)|agy bridge: model [a-z0-9._:/-]+ is unavailable to this agy account|can only be used with token pass models|not_found_error.{0,40}"model: |(no such|unknown|invalid|unsupported) model|model_not_found|invalid_model|has no provider supported|deployment[ _]?not[ _]?found|deployment.{0,60}does ?n[o']t exist|模型.{0,12}(不存在|不支持|无权|未开通|不认识|无法识别)|(不认识|无法识别).{0,12}模型`,
  "i",
);

test("lead multi-route failure with one model-not-found route uses fixed 400 wording and never echoes model-not-found summaries", async () => {
  const secondLead = { providerId: "p-lead-b", modelId: "lead-model-b", baseUrl: "http://127.0.0.1:9/v1", apiKey: "k" };
  const h = makeHarness({
    leadRoutes: [LEAD_ROUTE, secondLead],
    handler: async (entry) => {
      if (entry.route.providerId === "p-lead") {
        throw swarmError("llm_upstream_status", "p-lead/lead-model 返回 HTTP 404", {
          status: 404,
          body: '{"error":{"type":"not_found_error","message":"model p-lead/lead-model not found"}}',
        });
      }
      throw swarmError("llm_upstream_status", "p-lead-b/lead-model-b 返回 HTTP 500", {
        status: 500,
        body: '{"error":{"message":"upstream exploded"}}',
      });
    },
  });
  try {
    const turn = await sendTurn(h, { messages: [{ role: "user", content: "hello" }] });
    assert.equal(turn.sink.status, 400);
    assert.equal(turn.json.error.type, "invalid_request_error");
    assert.equal(turn.sink.headers["x-should-retry"], "false");
    const taskId = h.coordinator.session("sess-swarm").taskId;
    assert.equal(
      turn.json.error.message,
      "Swarm coordinator 调用失败：全部 lead 路由已试尽（p-lead/lead-model → p-lead-b/lead-model-b）：其中 lead 模型未找到或未被上游服务（HTTP 404），请检查 Swarm 面板的 lead 模型配置" +
        ` [${taskId.slice(5, 13)}]`,
    );
    assert.equal(
      MODEL_UNSERVED_PATTERN.test(JSON.stringify(turn.json)),
      false,
      "the 400 body never matches Magpie's ModelUnserved word list",
    );
    const receipts = h.store.listReceipts(taskId, 50);
    const leadError = receipts.find((receipt) => receipt.kind === "lead_error");
    assert.equal(leadError.payload.status, 400);
    assert.equal(leadError.payload.summary, "upstream exploded", "the last failure summary stays in the receipt");
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("lead tool_use id collision with another session's pending entry mints a toolu_swarml_ id and restores the upstream id", async () => {
  const state = { lead: 0, results: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role !== "lead") throw new Error(`unexpected role ${entry.role}`);
      state.lead += 1;
      if (state.lead === 1) return reply(tu("Read", { path: "a.txt" }, "dup-1"));
      if (state.lead === 2) {
        state.results = toolResultBlocksOf(entry);
        return reply("冲突 id 已还原。");
      }
      throw new Error(`unexpected lead ${state.lead}`);
    },
  });
  try {
    h.coordinator.bridge.register({ id: "dup-1", owner: "lead", sessionKey: "other-session", name: "Read" });
    const messages = [{ role: "user", content: "读文件。" }];
    const t1 = await sendTurn(h, { messages });
    assert.equal(t1.sink.status, 200);
    const emitted = toolUseBlocks(t1)[0];
    assert.match(emitted.id, /^toolu_swarml_/);
    assert.notEqual(emitted.id, "dup-1");
    assert.equal(h.coordinator.bridge.has("dup-1"), true, "the other session's pending id is untouched");
    const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(emitted.id, "a-body")]) });
    assert.equal(t2.sink.status, 200);
    assert.deepEqual(t2.assistant.content, [{ type: "text", text: "冲突 id 已还原。" }]);
    assert.equal(state.results.length, 1);
    assert.equal(state.results[0].tool_use_id, "dup-1", "the coordinator transcript sees the upstream id again");
    assert.equal(state.results[0].content, "a-body");
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("lead tool_use id collision inside one response emits distinct ids and restores both upstream ids", async () => {
  const state = { lead: 0, results: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role !== "lead") throw new Error(`unexpected role ${entry.role}`);
      state.lead += 1;
      if (state.lead === 1) {
        return reply(tu("Read", { path: "a.txt" }, "dup-2"), tu("Read", { path: "b.txt" }, "dup-2"));
      }
      if (state.lead === 2) {
        state.results = toolResultBlocksOf(entry);
        return reply("两个重复 id 都已还原。");
      }
      throw new Error(`unexpected lead ${state.lead}`);
    },
  });
  try {
    const messages = [{ role: "user", content: "读两个文件。" }];
    const t1 = await sendTurn(h, { messages });
    assert.equal(t1.sink.status, 200);
    const emitted = toolUseBlocks(t1);
    assert.equal(emitted.length, 2);
    assert.notEqual(emitted[0].id, emitted[1].id, "the emitted ids never collide");
    assert.equal(emitted[0].id, "dup-2");
    assert.match(emitted[1].id, /^toolu_swarml_/);
    const t2 = await sendTurn(h, {
      messages: withResume(messages, t1, [tr(emitted[0].id, "A"), tr(emitted[1].id, "B")]),
    });
    assert.equal(t2.sink.status, 200);
    assert.deepEqual(t2.assistant.content, [{ type: "text", text: "两个重复 id 都已还原。" }]);
    assert.equal(state.results.length, 2);
    assert.deepEqual(state.results.map((block) => block.tool_use_id), ["dup-2", "dup-2"]);
    assert.deepEqual(state.results.map((block) => block.content).sort(), ["A", "B"]);
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("worker.steps counts a retried transport attempt once per loop step and accumulates across rework", async () => {
  const state = { lead: 0, worker: 0, wait1: null, wait2: null, infoAfterFirst: null, finishResult: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(tu("swarm_spawn", { workers: [{ name: "w", mode: "text", goal: "写", brief: "只写文本" }] }, "sp"));
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait1"));
        if (state.lead === 3) {
          state.wait1 = JSON.parse(toolResultBlocksOf(entry)[0].content);
          state.infoAfterFirst = h.coordinator.stateInfo("sess-swarm");
          return reply(tu("swarm_spawn", { name: "w", reworkFeedback: "再写一遍" }, "rework"));
        }
        if (state.lead === 4) return reply(tu("swarm_wait", {}, "wait2"));
        if (state.lead === 5) {
          state.wait2 = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply(tu("swarm_finish", { summary: "两轮完成" }, "fin"));
        }
        if (state.lead === 6) {
          state.finishResult = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply("完成。");
        }
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        state.worker += 1;
        if (state.worker === 1) {
          throw swarmError("llm_upstream_unreachable", "connect ECONNREFUSED");
        }
        if (state.worker === 2) {
          return reply(tu("swarm_submit_result", { status: "completed", summary: "第一次完成" }, "w-sub-1"));
        }
        if (state.worker === 3) {
          return reply(tu("swarm_submit_result", { status: "completed", summary: "第二次完成" }, "w-sub-2"));
        }
        throw new Error(`unexpected worker call ${state.worker}`);
      }
      throw new Error(`unexpected role ${entry.role}`);
    },
  });
  // The worker retry backoff timer is unref'd (it must never pin the gateway
  // process); keep this test process alive while the 100-300 ms backoff runs.
  const keepAlive = setInterval(() => {}, 5);
  let turn;
  try {
    turn = await sendTurn(h, { messages: [{ role: "user", content: "写文本。" }] });
  } finally {
    clearInterval(keepAlive);
  }
  assert.equal(turn.sink.status, 200);
  assert.deepEqual(turn.assistant.content, [{ type: "text", text: "完成。" }]);
  assert.equal(state.worker, 3, "one retried first step + one rework step");
  assert.equal(state.wait1.workers[0].report.steps, 1, "the failed attempt and its retry count as one step");
  assert.equal(state.infoAfterFirst.workers[0].steps, 1);
  assert.equal(state.wait2.workers[0].report.steps, 2, "rework steps accumulate on the worker total");
  const info = h.coordinator.stateInfo("sess-swarm");
  assert.equal(info.workers[0].steps, 2);
  assert.deepEqual(state.finishResult, { status: "completed", verification: "unverified", summary: "两轮完成" });
  h.coordinator.close();
  h.store.close();
});

test("step-limit paused session with queued workers is evicted by sessionTtlMs and its queued worker is cancelled", async () => {
  let clock = 1_000_000;
  const h = makeHarness({
    workflowOptions: { maxCoordinatorSteps: 1 },
    extra: { now: () => clock, sessionTtlMs: 5000 },
    handler: async (entry) => {
      if (entry.role !== "lead") throw new Error(`no worker should run, got ${entry.role}`);
      return reply(tu("swarm_spawn", { workers: [{ name: "w", mode: "text", goal: "写", brief: "只写文本" }] }, "sp"));
    },
  });
  try {
    const turn = await sendTurn(h, { messages: [{ role: "user", content: "写点文本。" }] });
    assert.equal(turn.sink.status, 200);
    const session = h.coordinator.sessions.get("sess-swarm");
    assert.ok(session, "the paused session is in memory");
    assert.equal(session.pausedByStepLimit, true);
    assert.equal(session.workers.get("w").state, "queued");
    assert.ok(session.taskId);
    assert.ok(h.store.stateCacheSize() > 0, "the task state is cached while the session is live");
    clock += 1000;
    assert.equal(h.coordinator.session("sess-swarm"), session, "within TTL the paused session stays");
    clock += 5000;
    assert.equal(h.coordinator.session("sess-swarm"), null, "past TTL the paused session is swept");
    assert.equal(session.workers.get("w").state, "cancelled", "the queued worker is cancelled on eviction");
    assert.equal(h.coordinator.sessions.has("sess-swarm"), false);
    assert.equal(h.store.stateCacheSize(), 0, "eviction dropped the task state cache entry");
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("a session stalled mid-way with no pending bridge entries is swept by sessionTtlMs (not pinned by its queued worker)", async () => {
  let clock = 1_000_000;
  const state = { lead: 0 };
  const h = makeHarness({
    extra: { now: () => clock, sessionTtlMs: 5000 },
    handler: async (entry) => {
      if (entry.role !== "lead") throw new Error(`no worker should run, got ${entry.role}`);
      state.lead += 1;
      if (state.lead === 1) {
        return reply(tu("swarm_spawn", { workers: [{ name: "w", mode: "text", goal: "写", brief: "只写文本" }] }, "sp"));
      }
      // The second lead step dies: the turn ends 502 with the worker still
      // queued — nothing is waiting on the client (no bridge entries).
      throw swarmError("llm_upstream_unreachable", "connect ECONNREFUSED");
    },
  });
  try {
    const turn = await sendTurn(h, { messages: [{ role: "user", content: "写点文本。" }] });
    assert.equal(turn.sink.status, 502);
    const session = h.coordinator.sessions.get("sess-swarm");
    assert.ok(session, "the stalled session is in memory");
    assert.equal(session.workers.get("w").state, "queued");
    assert.equal(session.activeTurns, 0);
    assert.equal(session.verifier, null);
    assert.equal(session.pendingSuspend, null);
    assert.equal(pendingCount(h.coordinator), 0, "no pending bridge entries anchor this session");
    assert.notEqual(session.pausedByStepLimit, true);
    clock += 1000;
    assert.equal(h.coordinator.session("sess-swarm"), session, "within TTL the stalled session stays");
    clock += 5000;
    assert.equal(h.coordinator.session("sess-swarm"), null, "past TTL the stalled session is swept (was: pinned forever)");
    assert.equal(session.workers.get("w").state, "cancelled", "the queued worker is cancelled on eviction");
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

// ---- B1: verifier shell calls vs frozen checks -----------------------------

test("B1 verifier mismatch: running a non-frozen command records frozen_command_mismatch and notes the next verifier step", async () => {
  const state = { lead: 0, worker: 0, verifier: 0, warningSeen: false };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              {
                workers: [
                  {
                    name: "w",
                    goal: "实现",
                    brief: "只改 src",
                    allowedPaths: ["src"],
                    checks: [{ id: "check-1", command: "npm test" }],
                  },
                ],
              },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) {
          const summary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          assert.equal(summary.workers[0].verification.outcome, "verified");
          return reply(tu("swarm_finish", { summary: "验收通过" }, "fin"));
        }
        if (state.lead === 4) return reply("完成。");
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        state.worker += 1;
        return reply(tu("swarm_submit_result", { status: "completed", summary: "实现完成" }, "w-sub"));
      }
      if (entry.role === "verifier") {
        state.verifier += 1;
        if (state.verifier === 1) return reply(tu("Bash", { command: "npm run lint" }, "v-bad"));
        if (state.verifier === 2) {
          const lastUser = [...entry.messages].reverse().find((message) => message.role === "user");
          const texts = (lastUser.content ?? []).filter((block) => block.type === "text").map((block) => block.text);
          state.warningSeen = texts.some((text) => /不在本批次冻结 checks 中/.test(text));
          const results = toolResultBlocksOf(entry);
          assert.equal(results[0].tool_use_id, "v-bad");
          assert.equal(results[0].content, "lint output");
          return reply(tu("Bash", { command: "npm test" }, "v-ok"));
        }
        if (state.verifier === 3) {
          const results = toolResultBlocksOf(entry);
          assert.equal(results[0].tool_use_id, "v-ok");
          return reply(
            tu(
              "swarm_submit_verification",
              {
                summary: "重新跑冻结命令后通过",
                workers: [
                  { name: "w", checks: [{ id: "check-1", status: "passed", exitCode: 0, summary: "ok" }], verdict: "pass" },
                ],
              },
              "v-sub",
            ),
          );
        }
        throw new Error("verifier too many");
      }
      throw new Error("unexpected role");
    },
  });
  try {
    const messages = [{ role: "user", content: "实现并验证。" }];
    const t1 = await sendTurn(h, { messages });
    assert.equal(t1.sink.status, 200);
    const bash1 = toolUseBlocks(t1)[0];
    assert.equal(bash1.name, "Bash");
    assert.equal(bash1.input.command, "npm run lint");
    const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(bash1.id, "lint output")]) });
    assert.equal(t2.sink.status, 200);
    const bash2 = toolUseBlocks(t2)[0];
    assert.equal(bash2.name, "Bash");
    assert.equal(bash2.input.command, "npm test");
    const t3 = await sendTurn(h, {
      messages: [
        ...messages,
        t1.assistant,
        { role: "user", content: [tr(bash1.id, "lint output")] },
        t2.assistant,
        { role: "user", content: [tr(bash2.id, "ok")] },
      ],
    });
    assert.equal(t3.sink.status, 200);
    assert.deepEqual(t3.assistant.content, [{ type: "text", text: "完成。" }]);
    assert.equal(state.warningSeen, true, "the warning note reaches the next verifier step");
    const info = h.coordinator.stateInfo("sess-swarm");
    const mismatch = h.store.listReceipts(info.taskId, 100).find((receipt) => receipt.kind === "frozen_command_mismatch");
    assert.ok(mismatch, "frozen_command_mismatch receipt recorded");
    assert.deepEqual(mismatch.payload, { commands: ["npm run lint"], expected: ["npm test"] });
    assert.equal(info.workers[0].verification.outcome, "verified");
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("B1 verifier exact frozen command: no warning note and no mismatch receipt", async () => {
  const state = { lead: 0, worker: 0, verifier: 0, warningSeen: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              {
                workers: [
                  { name: "w", goal: "实现", brief: "只改 src", allowedPaths: ["src"], checks: [{ id: "check-1", command: "npm test" }] },
                ],
              },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) return reply(tu("swarm_finish", { summary: "验收通过" }, "fin"));
        if (state.lead === 4) return reply("完成。");
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") return reply(tu("swarm_submit_result", { status: "completed", summary: "完成" }, "w-sub"));
      if (entry.role === "verifier") {
        state.verifier += 1;
        if (state.verifier === 1) return reply(tu("Bash", { command: "npm test" }, "v-ok"));
        if (state.verifier === 2) {
          const lastUser = [...entry.messages].reverse().find((message) => message.role === "user");
          const texts = (lastUser.content ?? []).filter((block) => block.type === "text").map((block) => block.text);
          state.warningSeen = texts.some((text) => /冻结 checks/.test(text));
          return reply(
            tu(
              "swarm_submit_verification",
              {
                summary: "通过",
                workers: [{ name: "w", checks: [{ id: "check-1", status: "passed", exitCode: 0, summary: "ok" }], verdict: "pass" }],
              },
              "v-sub",
            ),
          );
        }
        throw new Error("verifier too many");
      }
      throw new Error("unexpected role");
    },
  });
  try {
    const messages = [{ role: "user", content: "实现并验证。" }];
    const t1 = await sendTurn(h, { messages });
    assert.equal(t1.sink.status, 200);
    const bash = toolUseBlocks(t1)[0];
    const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(bash.id, "ok")]) });
    assert.equal(t2.sink.status, 200);
    assert.equal(state.warningSeen, false, "the exact frozen command never produces a warning note");
    const info = h.coordinator.stateInfo("sess-swarm");
    const receipts = h.store.listReceipts(info.taskId, 100);
    assert.equal(receipts.some((receipt) => receipt.kind === "frozen_command_mismatch"), false);
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("B1 verifier missing command key: input normalizes under {_raw} and takes the mismatch path", async () => {
  const state = { lead: 0, worker: 0, verifier: 0, warningSeen: false };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              {
                workers: [
                  { name: "w", goal: "实现", brief: "只改 src", allowedPaths: ["src"], checks: [{ id: "check-1", command: "npm test" }] },
                ],
              },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) return reply(tu("swarm_finish", { summary: "验收通过" }, "fin"));
        if (state.lead === 4) return reply("完成。");
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") return reply(tu("swarm_submit_result", { status: "completed", summary: "完成" }, "w-sub"));
      if (entry.role === "verifier") {
        state.verifier += 1;
        if (state.verifier === 1) return reply(tu("Bash", { command: 123 }, "v-raw"));
        if (state.verifier === 2) {
          const lastUser = [...entry.messages].reverse().find((message) => message.role === "user");
          const texts = (lastUser.content ?? []).filter((block) => block.type === "text").map((block) => block.text);
          state.warningSeen = texts.some((text) => text.includes("_raw"));
          return reply(tu("Bash", { command: "npm test" }, "v-ok"));
        }
        if (state.verifier === 3) {
          return reply(
            tu(
              "swarm_submit_verification",
              {
                summary: "通过",
                workers: [{ name: "w", checks: [{ id: "check-1", status: "passed", exitCode: 0, summary: "ok" }], verdict: "pass" }],
              },
              "v-sub",
            ),
          );
        }
        throw new Error("verifier too many");
      }
      throw new Error("unexpected role");
    },
  });
  try {
    const messages = [{ role: "user", content: "实现并验证。" }];
    const t1 = await sendTurn(h, { messages });
    assert.equal(t1.sink.status, 200);
    const bash1 = toolUseBlocks(t1)[0];
    const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(bash1.id, "raw")]) });
    assert.equal(t2.sink.status, 200);
    const bash2 = toolUseBlocks(t2)[0];
    const t3 = await sendTurn(h, {
      messages: [
        ...messages,
        t1.assistant,
        { role: "user", content: [tr(bash1.id, "raw")] },
        t2.assistant,
        { role: "user", content: [tr(bash2.id, "ok")] },
      ],
    });
    assert.equal(t3.sink.status, 200);
    assert.equal(state.warningSeen, true, "the warning names the {_raw} normalized command");
    const info = h.coordinator.stateInfo("sess-swarm");
    const mismatch = h.store.listReceipts(info.taskId, 100).find((receipt) => receipt.kind === "frozen_command_mismatch");
    assert.ok(mismatch);
    assert.equal(mismatch.payload.commands.length, 1);
    assert.match(mismatch.payload.commands[0], /_raw/);
    assert.deepEqual(mismatch.payload.expected, ["npm test"]);
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

// ---- B2: missing lead tool_use id is patched into the transcript ------------

test("B2 lead tool_use id missing upstream: minted id patches the transcript so the next round pairs", async () => {
  const state = { lead: 0, assistantToolUse: null, results: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role !== "lead") throw new Error(`unexpected role ${entry.role}`);
      state.lead += 1;
      if (state.lead === 1) return reply({ type: "tool_use", name: "Read", input: { path: "a.txt" } });
      if (state.lead === 2) {
        const assistant = [...entry.messages]
          .reverse()
          .find((message) => message.role === "assistant" && Array.isArray(message.content));
        state.assistantToolUse = (assistant?.content ?? []).find((block) => block.type === "tool_use");
        state.results = toolResultBlocksOf(entry);
        return reply("缺失 id 已修补。");
      }
      throw new Error(`unexpected lead ${state.lead}`);
    },
  });
  try {
    const messages = [{ role: "user", content: "读文件。" }];
    const t1 = await sendTurn(h, { messages });
    assert.equal(t1.sink.status, 200);
    const emitted = toolUseBlocks(t1)[0];
    assert.equal(emitted.name, "Read");
    assert.match(emitted.id, /^toolu_swarml_/);
    const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(emitted.id, "a-body")]) });
    assert.equal(t2.sink.status, 200);
    assert.deepEqual(t2.assistant.content, [{ type: "text", text: "缺失 id 已修补。" }]);
    assert.equal(state.assistantToolUse?.id, emitted.id, "the transcript assistant block carries the minted id");
    assert.equal(state.results.length, 1);
    assert.equal(state.results[0].tool_use_id, emitted.id, "assistant tool_use and tool_result ids pair");
    assert.equal(state.results[0].content, "a-body");
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

// ---- B3: taskId short code in client errors and host logs ------------------

test("B3 task short code: client errors and host logs share one tag; a session without a taskId omits it", async () => {
  const logs = [];
  const h = makeHarness({
    extra: { log: (line) => logs.push(String(line)) },
    handler: async () => {
      throw swarmError("llm_upstream_status", "p-lead/lead-model 返回 HTTP 500", {
        status: 500,
        body: '{"error":{"message":"upstream boom"}}',
      });
    },
  });
  try {
    const turn = await sendTurn(h, { messages: [{ role: "user", content: "hello" }] });
    const taskId = h.coordinator.session("sess-swarm").taskId;
    const tag = `[${taskId.slice(5, 13)}]`;
    assert.equal(turn.sink.status, 500);
    assert.ok(turn.json.error.message.endsWith(` ${tag}`), "client error carries the task short code");
    assert.ok(
      logs.some((line) => line.includes("swarm coordinator LLM error") && line.includes(` ${tag}`)),
      "host log carries the same tag format",
    );
  } finally {
    h.coordinator.close();
    h.store.close();
  }

  // Worker failure log uses the same tag format.
  const workerLogs = [];
  const state = { lead: 0 };
  const h2 = makeHarness({
    extra: { log: (line) => workerLogs.push(String(line)) },
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) return reply(tu("swarm_spawn", { workers: [{ name: "a", mode: "text", goal: "写", brief: "只写" }] }, "sp"));
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) return reply(tu("swarm_finish", { summary: "记录失败" }, "fin"));
        if (state.lead === 4) return reply("已记录。");
        throw new Error(`unexpected lead ${state.lead}`);
      }
      throw swarmError("llm_upstream_status", "p-worker/worker-model 返回 HTTP 429", {
        status: 429,
        body: '{"error":{"message":"rate limited"}}',
      });
    },
  });
  try {
    const turn = await sendTurn(h2, { messages: [{ role: "user", content: "写" }] });
    assert.equal(turn.sink.status, 200);
    const taskId = h2.coordinator.session("sess-swarm").taskId;
    const tag = `[${taskId.slice(5, 13)}]`;
    assert.ok(
      workerLogs.some((line) => line.includes("swarm worker a") && line.includes(` ${tag}`)),
      "worker failure log carries the task short code",
    );
  } finally {
    h2.coordinator.close();
    h2.store.close();
  }

  // Defensive null taskId: the waiting 400 keeps its exact sentence with no tag.
  const h3 = makeHarness({ handler: async () => reply("unused") });
  try {
    const pendingId = "toolu_swarm_wait_null";
    const otherId = "toolu_swarm_wait_null_2";
    h3.coordinator.bridge.register({ id: pendingId, owner: "lead", sessionKey: "no-task", name: "Read" });
    h3.coordinator.bridge.register({ id: otherId, owner: "lead", sessionKey: "no-task", name: "Bash" });
    const turn = await sendTurn(h3, {
      sessionKey: "no-task",
      messages: [
        { role: "user", content: "读" },
        { role: "assistant", content: [{ type: "tool_use", id: pendingId, name: "Read", input: {} }, { type: "tool_use", id: otherId, name: "Bash", input: {} }] },
        { role: "user", content: [tr(pendingId, "partial")] },
      ],
    });
    assert.equal(turn.sink.status, 400);
    assert.equal(
      turn.json.error.message,
      `Swarm 仍在等待 1 个 tool_result（${otherId}）；请把同一条 assistant 消息里的工具结果一次性返回。`,
    );
    assert.equal(h3.coordinator.session("no-task").taskId, null);
  } finally {
    h3.coordinator.close();
    h3.store.close();
  }
});

// ---- B4: Retry-After aggregation across failed lead routes -----------------

/**
 * Capture every Error constructed while fn runs, restoring the global in
 * finally. lead_all_routes_failed is built and caught inside the coordinator
 * (its details.failures never cross the public surface: the HTTP body carries
 * only {type,message}, receipts only message/code/summary/status), so the
 * construction itself is the only test-side observation seam.
 */
async function captureConstructedErrors(fn) {
  const OriginalError = globalThis.Error;
  const captured = [];
  globalThis.Error = class extends OriginalError {
    constructor(...args) {
      super(...args);
      captured.push(this);
    }
  };
  try {
    await fn();
  } finally {
    globalThis.Error = OriginalError;
  }
  return captured;
}

test("B4 Retry-After aggregation: smallest positive retryAfterMs rebuilds retry-after only when the last error has none", async () => {
  const secondLead = { providerId: "p-lead-b", modelId: "lead-model-b", baseUrl: "http://127.0.0.1:9/v1", apiKey: "k" };
  const h = makeHarness({
    leadRoutes: [LEAD_ROUTE, secondLead],
    handler: async (entry) => {
      if (entry.route.providerId === "p-lead") {
        throw swarmError("llm_upstream_status", "p-lead/lead-model 返回 HTTP 429", {
          status: 429,
          body: '{"error":{"message":"primary slow"}}',
          retryAfterMs: 3000,
        });
      }
      throw swarmError("llm_upstream_status", "p-lead-b/lead-model-b 返回 HTTP 429", {
        status: 429,
        body: '{"error":{"message":"fallback slow"}}',
        retryAfterMs: 1500,
      });
    },
  });
  try {
    let turn;
    const constructed = await captureConstructedErrors(async () => {
      turn = await sendTurn(h, { messages: [{ role: "user", content: "hello" }] });
    });
    assert.equal(turn.sink.status, 429);
    assert.equal(turn.json.error.type, "rate_limit_error");
    assert.equal(turn.sink.headers["retry-after"], "2", "ceil(1500 ms / 1000)");
    // The documented per-item diagnostic (README: retryAfterMs 随 details.failures
    // 每项记录): each failed route's value lands on its own failures entry.
    const aggregate = constructed.find((err) => err.code === "lead_all_routes_failed");
    assert.ok(aggregate, "the coordinator built a lead_all_routes_failed error");
    assert.equal(aggregate.details.failures.length, 2);
    assert.equal(aggregate.details.failures[0].route, "p-lead/lead-model");
    assert.equal(aggregate.details.failures[0].retryAfterMs, 3000, "failures[0] records the first route's retryAfterMs verbatim");
    assert.equal(aggregate.details.failures[1].route, "p-lead-b/lead-model-b");
    assert.equal(aggregate.details.failures[1].retryAfterMs, 1500, "failures[1] records the second route's retryAfterMs verbatim");
  } finally {
    h.coordinator.close();
    h.store.close();
  }

  const h2 = makeHarness({
    leadRoutes: [LEAD_ROUTE, secondLead],
    handler: async (entry) => {
      if (entry.route.providerId === "p-lead") {
        throw swarmError("llm_upstream_status", "p-lead/lead-model 返回 HTTP 429", { status: 429, retryAfterMs: 1000 });
      }
      throw swarmError("llm_upstream_status", "p-lead-b/lead-model-b 返回 HTTP 429", {
        status: 429,
        retryHeaders: { "retry-after": "9" },
        retryAfterMs: 9000,
      });
    },
  });
  try {
    let turn;
    const constructed = await captureConstructedErrors(async () => {
      turn = await sendTurn(h2, { messages: [{ role: "user", content: "hello" }] });
    });
    assert.equal(turn.sink.status, 429);
    assert.equal(turn.sink.headers["retry-after"], "9", "the last error's own retry header wins");
    const aggregate = constructed.find((err) => err.code === "lead_all_routes_failed");
    assert.ok(aggregate, "the coordinator built a lead_all_routes_failed error");
    assert.equal(aggregate.details.failures.length, 2);
    assert.equal(aggregate.details.failures[0].route, "p-lead/lead-model");
    assert.equal(aggregate.details.failures[0].retryAfterMs, 1000, "failures[0] records the first route's retryAfterMs verbatim");
    assert.equal(aggregate.details.failures[1].route, "p-lead-b/lead-model-b");
    assert.equal(aggregate.details.failures[1].retryAfterMs, 9000, "failures[1] records the second route's retryAfterMs verbatim");
  } finally {
    h2.coordinator.close();
    h2.store.close();
  }
});

// ---- B5: worker upstream failure detail ------------------------------------

test("B5 worker failure: status body summary and Retry-After seconds join the error without new receipt keys", async () => {
  const state = { lead: 0, waitSummary: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) return reply(tu("swarm_spawn", { workers: [{ name: "a", mode: "text", goal: "写", brief: "只写" }] }, "sp"));
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) {
          state.waitSummary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply(tu("swarm_finish", { summary: "记录失败" }, "fin"));
        }
        if (state.lead === 4) return reply("已记录。");
        throw new Error(`unexpected lead ${state.lead}`);
      }
      throw swarmError("llm_upstream_status", "p-worker/worker-model 返回 HTTP 429", {
        status: 429,
        body: '{"error":{"message":"rate limited, slow down"}}',
        retryAfterMs: 3000,
      });
    },
  });
  try {
    const turn = await sendTurn(h, { messages: [{ role: "user", content: "写" }] });
    assert.equal(turn.sink.status, 200);
    const waited = state.waitSummary.workers[0];
    assert.equal(waited.state, "failed");
    assert.equal(waited.reason, "llm_upstream_status");
    assert.match(waited.error, /HTTP 429/);
    assert.match(waited.error, /Retry-After 3s/);
    assert.match(waited.error, /rate limited, slow down/);
    assert.ok(waited.error.indexOf("Retry-After 3s") < waited.error.indexOf("rate limited"), "wait time precedes the body summary");
    assert.equal((waited.error.match(/HTTP 429/g) ?? []).length, 1, "the status is not repeated");
    const info = h.coordinator.stateInfo("sess-swarm");
    const receipts = h.store.listReceipts(info.taskId, 100);
    const failed = receipts.find((receipt) => receipt.kind === "swarm_worker_failed");
    assert.deepEqual(Object.keys(failed.payload).sort(), ["error", "name", "reason", "state", "truncated"]);
    assert.match(failed.payload.error, /Retry-After 3s/);
    assert.match(failed.payload.error, /rate limited, slow down/);
    const posts = h.store.listSwarmPosts(info.taskId);
    const failedPost = posts.find((post) => post.kind === "worker_failed" && post.sender === "coordinator");
    assert.ok(failedPost);
    assert.match(failedPost.content, /Retry-After 3s/);
    assert.match(failedPost.content, /rate limited, slow down/);
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

// ---- B7: bounded findings / feedback / board read / wait summary -----------

test("B7 findings: oversized findings truncate with a marker instead of failing verification, and rework brief stays bounded", async () => {
  const longFindings = "F".repeat(3000);
  const normalized = normalizeBatchVerificationReport(
    {
      summary: "s",
      workers: [
        {
          name: "w",
          checks: [{ id: "check-1", status: "failed", summary: "fail" }],
          verdict: "fix",
          findings: longFindings,
        },
      ],
    },
    [{ name: "w", checks: [{ id: "check-1" }] }],
  );
  assert.equal(normalized.workers[0].findings.length, 2000);
  assert.match(normalized.workers[0].findings, /已截断/);
  const state = { lead: 0, worker: 0, verifier: 0, workerBriefs: [] };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              {
                workers: [
                  { name: "w", goal: "修正", brief: "只改 src", allowedPaths: ["src"], checks: [{ id: "check-1", command: "npm test" }] },
                ],
              },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) return reply(tu("swarm_finish", { summary: "返工后完成" }, "fin"));
        if (state.lead === 4) return reply("返工交付完成。");
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        state.worker += 1;
        state.workerBriefs.push(briefOf(entry));
        return reply(tu("swarm_submit_result", { status: "completed", summary: `try ${state.worker}` }, `w-sub-${state.worker}`));
      }
      if (entry.role === "verifier") {
        state.verifier += 1;
        if (state.verifier === 1 || state.verifier === 3) return reply(tu("Bash", { command: "npm test" }, `v-bash-${state.verifier}`));
        if (state.verifier === 2) {
          return reply(
            tu(
              "swarm_submit_verification",
              {
                summary: "第一次失败",
                workers: [
                  {
                    name: "w",
                    checks: [{ id: "check-1", status: "failed", exitCode: 1, summary: "expected 2 got 1" }],
                    verdict: "fix",
                    findings: longFindings,
                  },
                ],
              },
              "v-sub-1",
            ),
          );
        }
        if (state.verifier === 4) {
          return reply(
            tu(
              "swarm_submit_verification",
              {
                summary: "第二次通过",
                workers: [{ name: "w", checks: [{ id: "check-1", status: "passed", exitCode: 0, summary: "ok" }], verdict: "pass" }],
              },
              "v-sub-2",
            ),
          );
        }
        throw new Error(`unexpected verifier ${state.verifier}`);
      }
      throw new Error("unexpected role");
    },
  });
  try {
    const messages = [{ role: "user", content: "修正计算。" }];
    const t1 = await sendTurn(h, { messages });
    assert.equal(t1.sink.status, 200);
    const bash1 = toolUseBlocks(t1)[0];
    const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(bash1.id, "FAIL")]) });
    assert.equal(t2.sink.status, 200);
    const bash2 = toolUseBlocks(t2)[0];
    const t3 = await sendTurn(h, {
      messages: [
        ...messages,
        t1.assistant,
        { role: "user", content: [tr(bash1.id, "FAIL")] },
        t2.assistant,
        { role: "user", content: [tr(bash2.id, "ok")] },
      ],
    });
    assert.equal(t3.sink.status, 200);
    assert.deepEqual(t3.assistant.content, [{ type: "text", text: "返工交付完成。" }]);
    const info = h.coordinator.stateInfo("sess-swarm");
    assert.equal(info.workers[0].verification.outcome, "verified");
    assert.equal(state.workerBriefs[1].includes("…（已截断）"), true);
    assert.equal(state.workerBriefs[1].includes("F".repeat(4001)), false, "the rework brief never embeds unbounded findings");
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("B7 reworkFeedback: oversized coordinator feedback is truncated before the worker brief", async () => {
  const longFeedback = "R".repeat(9000);
  const state = { lead: 0, worker: 0, briefs: [] };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) return reply(tu("swarm_spawn", { name: "w", mode: "text", goal: "写", brief: "只写文本" }, "sp1"));
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait1"));
        if (state.lead === 3) return reply(tu("swarm_spawn", { name: "w", reworkFeedback: longFeedback }, "sp2"));
        if (state.lead === 4) return reply(tu("swarm_wait", {}, "wait2"));
        if (state.lead === 5) return reply(tu("swarm_finish", { summary: "返工完成" }, "fin"));
        if (state.lead === 6) return reply("返工流程完成。");
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        state.worker += 1;
        state.briefs.push(briefOf(entry));
        return reply(tu("swarm_submit_result", { status: "completed", summary: `v${state.worker}` }, `w-sub-${state.worker}`));
      }
      throw new Error("unexpected role");
    },
  });
  try {
    const turn = await sendTurn(h, { messages: [{ role: "user", content: "写文本。" }] });
    assert.equal(turn.sink.status, 200);
    assert.equal(state.worker, 2);
    const feedbackSection = state.briefs[1].slice(state.briefs[1].indexOf("Rework feedback"));
    assert.match(feedbackSection, /已截断/);
    assert.equal(feedbackSection.includes("R".repeat(4001)), false);
    assert.ok(feedbackSection.length < 4500, "the rework brief stays bounded");
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("B7 board read pages by bytes with sinceSeq/latestSeq and wait summary bounds report text", async () => {
  const state = { lead: 0, first: null, second: null, waitSummary: null, seenSeqs: [] };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(tu("swarm_spawn", { workers: [{ name: "w", mode: "text", goal: "写", brief: "只写" }] }, "sp"));
        }
        if (state.lead === 2) {
          const taskId = h.coordinator.session("sess-swarm").taskId;
          for (let index = 0; index < 20; index += 1) {
            h.store.appendSwarmPost({
              taskId,
              sender: "coordinator",
              recipients: ["@all"],
              kind: "status",
              content: `${index}:${"x".repeat(3990)}`,
            });
          }
          return reply(tu("swarm_read", { sinceSeq: 0 }, "r-1"));
        }
        if (state.lead === 3) {
          state.first = JSON.parse(toolResultBlocksOf(entry)[0].content);
          assert.ok(state.first.posts.length > 0);
          assert.ok(state.first.posts.length < 21, "the board read is paginated");
          assert.ok(
            Buffer.byteLength(JSON.stringify(state.first.posts), "utf8") <= 64 * 1024,
            "the page respects the byte cap",
          );
          assert.equal(state.first.latestSeq, state.first.posts[state.first.posts.length - 1].seq);
          return reply(tu("swarm_read", { sinceSeq: state.first.latestSeq }, "r-2"));
        }
        if (state.lead === 4) {
          state.second = JSON.parse(toolResultBlocksOf(entry)[0].content);
          assert.ok(state.second.posts.length > 0, "the cursor fetches the remainder");
          assert.equal(state.second.posts[0].seq, state.first.latestSeq + 1, "the next page continues after latestSeq");
          state.seenSeqs = [...state.first.posts, ...state.second.posts].map((post) => post.seq);
          return reply(tu("swarm_wait", {}, "wait"));
        }
        if (state.lead === 5) {
          state.waitSummary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply(tu("swarm_finish", { summary: "完成" }, "fin"));
        }
        if (state.lead === 6) return reply("完成。");
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        return reply(
          tu(
            "swarm_submit_result",
            { status: "completed", summary: "S".repeat(16000), unresolved: ["U".repeat(1000)] },
            "w-sub",
          ),
        );
      }
      throw new Error("unexpected role");
    },
  });
  try {
    const turn = await sendTurn(h, { messages: [{ role: "user", content: "写" }] });
    assert.equal(turn.sink.status, 200);
    assert.equal(new Set(state.seenSeqs).size, 21, "all board posts are reachable across pages");
    const report = state.waitSummary.workers[0].report;
    assert.equal(report.summary.length, 4000);
    assert.match(report.summary, /已截断/);
    assert.equal(report.unresolved[0].length, 500);
    assert.match(report.unresolved[0], /已截断/);
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

// ---- B8: deterministic hint when a paused task cannot be resumed -----------

test("B8 paused task hint: aborting a paused task and starting fresh injects the neutral hint; resuming does not", async () => {
  const build = (maxSteps = 1) => {
    const state = { lead: 0, firstMessages: null };
    const h = makeHarness({
      workflowOptions: { maxCoordinatorSteps: maxSteps },
      handler: async (entry) => {
        if (entry.role !== "lead") throw new Error(`unexpected role ${entry.role}`);
        state.lead += 1;
        if (state.lead === 1) return reply(tu("swarm_read", { sinceSeq: 0 }, "r-1"));
        if (state.lead === 2) {
          state.firstMessages = entry.messages;
          return reply("新任务答复。");
        }
        throw new Error(`unexpected lead ${state.lead}`);
      },
    });
    return { h, state };
  };
  // Paused -> abort -> fresh turn: the hint appears exactly once.
  {
    const { h, state } = build(1);
    try {
      const messages = [{ role: "user", content: "第一轮任务" }];
      const t1 = await sendTurn(h, { messages });
      assert.equal(t1.sink.status, 200);
      const oldTaskId = h.coordinator.stateInfo("sess-swarm").taskId;
      assert.equal(h.store.loadState(oldTaskId).phase, "PAUSED");
      h.coordinator.abortSession("sess-swarm", "client_aborted");
      const t2 = await sendTurn(h, { messages: [...messages, t1.assistant, { role: "user", content: "继续" }] });
      assert.equal(t2.sink.status, 200);
      const hintCount = JSON.stringify(state.firstMessages).split("上次暂停的任务已不可恢复").length - 1;
      assert.equal(hintCount, 1, "the fresh turn carries the neutral hint once");
      assert.match(JSON.stringify(state.firstMessages), /配置变更、网关重启或会话已回收/);
      const info = h.coordinator.stateInfo("sess-swarm");
      assert.notEqual(info.taskId, oldTaskId, "a new task is started");
      assert.equal(info.workers.length, 0);
    } finally {
      h.coordinator.close();
      h.store.close();
    }
  }
  // Paused -> resumable next message: no hint.
  {
    const { h, state } = build(1);
    try {
      const messages = [{ role: "user", content: "第一轮任务" }];
      const t1 = await sendTurn(h, { messages });
      assert.equal(t1.sink.status, 200);
      const oldTaskId = h.coordinator.stateInfo("sess-swarm").taskId;
      const t2 = await sendTurn(h, { messages: [...messages, t1.assistant, { role: "user", content: "继续" }] });
      assert.equal(t2.sink.status, 200);
      assert.equal(JSON.stringify(state.firstMessages).includes("上次暂停的任务已不可恢复"), false);
      assert.equal(h.coordinator.stateInfo("sess-swarm").taskId, oldTaskId, "the paused task resumed");
    } finally {
      h.coordinator.close();
      h.store.close();
    }
  }
});

test("B8 paused task hint: a finished (COMPLETED) task and a brand-new session get no hint", async () => {
  const state = { lead: 0, secondMessages: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role !== "lead") throw new Error(`unexpected role ${entry.role}`);
      state.lead += 1;
      if (state.lead === 1) return reply(tu("swarm_finish", { summary: "直接完成" }, "fin"));
      if (state.lead === 2) return reply("完成。");
      if (state.lead === 3) {
        state.secondMessages = entry.messages;
        return reply("第二个任务。");
      }
      throw new Error(`unexpected lead ${state.lead}`);
    },
  });
  try {
    const first = await sendTurn(h, { messages: [{ role: "user", content: "完成任务" }] });
    assert.equal(first.sink.status, 200);
    const taskId = h.coordinator.stateInfo("sess-swarm").taskId;
    assert.equal(h.store.loadState(taskId).phase, "COMPLETED");
    const second = await sendTurn(h, {
      messages: [
        { role: "user", content: "完成任务" },
        first.assistant,
        { role: "user", content: "新任务" },
      ],
    });
    assert.equal(second.sink.status, 200);
    assert.equal(JSON.stringify(state.secondMessages).includes("上次暂停的任务已不可恢复"), false);
  } finally {
    h.coordinator.close();
    h.store.close();
  }
  const fresh = makeHarness({ handler: async () => reply("新会话答复。") });
  try {
    const turn = await sendTurn(fresh, { sessionKey: "brand-new", messages: [{ role: "user", content: "你好" }] });
    assert.equal(turn.sink.status, 200);
    const request = fresh.calls[0];
    assert.equal(JSON.stringify(request.messages).includes("上次暂停的任务已不可恢复"), false);
  } finally {
    fresh.coordinator.close();
    fresh.store.close();
  }
});

// ---- B11: defensive paths and incomplete workers share failWorker ----------

test("B11 defensive scheduler path: queued dependency_failed and waiting_tool use failWorker receipts and board posts", async () => {
  const logs = [];
  const state = { lead: 0, waitSummary: null };
  const h = makeHarness({
    extra: { log: (line) => logs.push(String(line)) },
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              {
                workers: [
                  { name: "a", mode: "text", goal: "写", brief: "只写" },
                  { name: "b", mode: "text", goal: "写2", brief: "只写2", dependsOn: ["a"] },
                ],
              },
              "sp",
            ),
          );
        }
        if (state.lead === 2) {
          const session = h.coordinator.session("sess-swarm");
          session.workers.get("a").state = "waiting_tool";
          return reply(tu("swarm_wait", {}, "wait"));
        }
        if (state.lead === 3) {
          state.waitSummary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply(tu("swarm_finish", { summary: "记录防御路径" }, "fin"));
        }
        if (state.lead === 4) return reply("完成。");
        throw new Error(`unexpected lead ${state.lead}`);
      }
      throw new Error("unexpected role");
    },
  });
  try {
    const turn = await sendTurn(h, { messages: [{ role: "user", content: "写" }] });
    assert.equal(turn.sink.status, 200);
    const byName = Object.fromEntries(state.waitSummary.workers.map((worker) => [worker.name, worker]));
    assert.equal(byName.a.state, "failed");
    assert.equal(byName.a.reason, "tool_result_missing");
    assert.equal(byName.b.state, "blocked");
    assert.equal(byName.b.reason, "dependency_failed");
    const info = h.coordinator.stateInfo("sess-swarm");
    const receipts = h.store.listReceipts(info.taskId, 100).filter((receipt) => receipt.kind === "swarm_worker_failed");
    const failedB = receipts.find((receipt) => receipt.payload.name === "b");
    assert.ok(failedB, "the defensive queued path records a swarm_worker_failed receipt");
    assert.equal(failedB.payload.state, "blocked");
    assert.equal(failedB.payload.reason, "dependency_failed");
    const failedA = receipts.find((receipt) => receipt.payload.name === "a");
    assert.ok(failedA, "the waiting_tool path records a swarm_worker_failed receipt");
    assert.equal(failedA.payload.reason, "tool_result_missing");
    const posts = h.store.listSwarmPosts(info.taskId);
    const failedPost = posts.find((post) => post.kind === "worker_failed" && /worker b/.test(String(post.content)));
    assert.ok(failedPost, "the defensive queued path posts a worker_failed board note");
    assert.match(failedPost.content, /dependency_failed/);
    const failedPostA = posts.find((post) => post.kind === "worker_failed" && /worker a/.test(String(post.content)));
    assert.ok(failedPostA, "the waiting_tool path posts a worker_failed board note");
    assert.ok(logs.some((line) => line.includes("swarm worker b") && line.includes("dependency_failed")));
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

// ---- C1: worker_failures reason vocabulary ---------------------------------

test("C1: SWARM_WORKER_REASONS is the exported fixed vocabulary every terminal worker reason stays inside", () => {
  assert.ok(Array.isArray(SWARM_WORKER_REASONS), "exported");
  assert.equal(SWARM_WORKER_REASONS.length, new Set(SWARM_WORKER_REASONS).size, "no duplicates");
  assert.ok(Object.isFrozen(SWARM_WORKER_REASONS), "frozen");
  // The closed list (the worker_failures {name,reason} signal projects this).
  for (const value of [
    "worker_loop_missing",
    "worker_step_limit",
    "worker_ended_without_report",
    "internal_step_limit",
    "step_exception",
    "path_gate_violation",
    "report_invalid",
    "tool_result_missing",
    "dependency_failed",
    "path_overlap",
    "scheduler_stuck",
    "worker_error",
    "blocked",
    "needs_decision",
    "verifier_fix",
    "reverify_exhausted",
    "verifier_needs_human",
    "llm_upstream_status",
    "llm_upstream_unreachable",
    "llm_upstream_invalid_json",
    "llm_upstream_stream_error",
    "llm_timeout",
    "aborted",
    "already-finished",
    "client_aborted",
    "client_write_failed",
    "pending_timeout",
    "session_ttl",
    "session_lru",
    "gateway_closed",
    "scheduler_loop",
    "plugin_disposed",
  ]) {
    assert.ok(SWARM_WORKER_REASONS.includes(value), `vocabulary includes ${value}`);
  }
  assert.equal(SWARM_WORKER_REASONS.length, 32, "the vocabulary is exactly the closed list");
});

test("C1: failWorker normalizes an off-vocabulary thrown code to worker_error; worker_failures never emits an ad-hoc reason", async () => {
  const state = { lead: 0, waitSummary: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(tu("swarm_spawn", { workers: [{ name: "a", mode: "text", goal: "写", brief: "只写" }] }, "sp"));
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) {
          state.waitSummary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply(tu("swarm_finish", { summary: "记录归一化" }, "fin"));
        }
        if (state.lead === 4) return reply("完成。");
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        // A thrown code outside the vocabulary: failWorker must normalize the
        // reason to worker_error (the detail survives in worker.error).
        throw swarmError("some_unlisted_code", "a bespoke failure nobody registered", { detail: "x" });
      }
      throw new Error("unexpected role");
    },
  });
  try {
    const turn = await sendTurn(h, { messages: [{ role: "user", content: "写" }] });
    assert.equal(turn.sink.status, 200);
    const waited = state.waitSummary.workers[0];
    assert.equal(waited.state, "failed");
    assert.equal(waited.reason, "worker_error", "off-vocabulary code normalized to worker_error");
    assert.ok(SWARM_WORKER_REASONS.includes(waited.reason), "in vocabulary");
    assert.match(waited.error, /a bespoke failure nobody registered/, "the original detail survives in error");
    const info = h.coordinator.stateInfo("sess-swarm");
    const receipts = h.store.listReceipts(info.taskId, 100).filter((receipt) => receipt.kind === "swarm_worker_failed");
    assert.equal(receipts[0].payload.reason, "worker_error");
    assert.ok(SWARM_WORKER_REASONS.includes(receipts[0].payload.reason), "the receipt reason is in the vocabulary");
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("C1: a self-reported blocked worker keeps the fixed machine-readable reason 'blocked' in worker_failures", async () => {
  const state = { lead: 0, waitSummary: null };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(tu("swarm_spawn", { workers: [{ name: "a", mode: "text", goal: "写", brief: "只写" }] }, "sp"));
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) {
          state.waitSummary = JSON.parse(toolResultBlocksOf(entry)[0].content);
          return reply(tu("swarm_finish", { summary: "记录 blocked" }, "fin"));
        }
        if (state.lead === 4) return reply("完成。");
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        return reply(tu("swarm_submit_result", { status: "blocked", summary: "被外部依赖挡住", unresolved: ["依赖未就绪"] }, "a-sub"));
      }
      throw new Error("unexpected role");
    },
  });
  try {
    const turn = await sendTurn(h, { messages: [{ role: "user", content: "写" }] });
    assert.equal(turn.sink.status, 200);
    const waited = state.waitSummary.workers[0];
    assert.equal(waited.state, "blocked");
    assert.equal(waited.reason, "blocked", "self-reported blocked keeps the fixed reason");
    assert.ok(SWARM_WORKER_REASONS.includes(waited.reason), "in vocabulary");
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

// ---- A1: the real verification failure reason reaches the receipt ----------

test("A1: a failed verification lands its real reason (outcome + failed check ids) in state.verificationReport", async () => {
  const state = { lead: 0, worker: 0, verifier: 0 };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              { workers: [{ name: "w", goal: "实现", brief: "只改 src", allowedPaths: ["src"], checks: [{ id: "check-1", command: "npm test" }] }] },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) {
          // needs_human from the verifier: no rework path; finish completes.
          return reply(tu("swarm_finish", { summary: "验收判需人工" }, "fin"));
        }
        if (state.lead === 4) return reply("交付完成。");
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        state.worker += 1;
        return reply(tu("swarm_submit_result", { status: "completed", summary: "worker 完成" }, "w-sub"));
      }
      if (entry.role === "verifier") {
        state.verifier += 1;
        if (state.verifier === 1) return reply(tu("Bash", { command: "npm test" }, "v-bash"));
        return reply(
          tu(
            "swarm_submit_verification",
            {
              summary: "测试失败",
              workers: [{ name: "w", checks: [{ id: "check-1", status: "failed", exitCode: 1, summary: "SECRET CHECK DETAIL" }], verdict: "needs_human" }],
            },
            "v-sub",
          ),
        );
      }
      throw new Error(`unexpected role ${entry.role}`);
    },
  });
  try {
    const messages = [{ role: "user", content: "实现功能" }];
    const t1 = await sendTurn(h, { messages });
    assert.equal(t1.sink.status, 200);
    const bash = toolUseBlocks(t1)[0];
    const t2 = await sendTurn(h, { messages: withResume(messages, t1, [tr(bash.id, "1 test failed")]) });
    assert.equal(t2.sink.status, 200);
    const info = h.coordinator.stateInfo("sess-swarm");
    const report = h.store.loadState(info.taskId).verificationReport;
    assert.ok(report, "verificationReport recorded");
    assert.equal(report.outcome, "failed");
    assert.equal(report.reason, "failed: w/check-1", "the real reason: outcome + failed check ids");
    // Privacy: no check summary / task text enters the reason field.
    assert.equal(String(report.reason).includes("SECRET"), false, "no task content summary in the reason");
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});

test("A1: a verifier batch failure lands its reason code in state.verificationReport.reason (not a placeholder)", async () => {
  const state = { lead: 0, verifier: 0 };
  const h = makeHarness({
    handler: async (entry) => {
      if (entry.role === "lead") {
        state.lead += 1;
        if (state.lead === 1) {
          return reply(
            tu(
              "swarm_spawn",
              { workers: [{ name: "w", goal: "实现", brief: "只改 src", allowedPaths: ["src"], checks: [{ id: "check-1", command: "npm test" }] }] },
              "sp",
            ),
          );
        }
        if (state.lead === 2) return reply(tu("swarm_wait", {}, "wait"));
        if (state.lead === 3) return reply(tu("swarm_finish", { summary: "验收器报错" }, "fin"));
        if (state.lead === 4) return reply("交付完成。");
        throw new Error(`unexpected lead ${state.lead}`);
      }
      if (entry.role === "worker") {
        return reply(tu("swarm_submit_result", { status: "completed", summary: "worker 完成" }, "w-sub"));
      }
      if (entry.role === "verifier") {
        // A swarmError from the verifier loop: the code rides the batch
        // failure, and the report must carry it as its reason.
        throw swarmError("llm_upstream_status", "p-verifier/verifier-model 返回 HTTP 429", { status: 429 });
      }
      throw new Error("unexpected role");
    },
  });
  try {
    const turn = await sendTurn(h, { messages: [{ role: "user", content: "实现功能" }] });
    assert.equal(turn.sink.status, 200);
    const info = h.coordinator.stateInfo("sess-swarm");
    const report = h.store.loadState(info.taskId).verificationReport;
    assert.ok(report, "verificationReport recorded");
    assert.equal(report.outcome, "unverified");
    assert.equal(report.reason, "verifier_error", "the batch-failure reason code reaches the report");
  } finally {
    h.coordinator.close();
    h.store.close();
  }
});
