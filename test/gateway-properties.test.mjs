// Property-based invariants for the pure gateway layer.
//
// These tests do not check one scripted scenario each: they generate many
// inputs from a fixed seed (so every run is reproducible and a counterexample
// is printable) and assert the contract that must hold for ALL of them. They
// complement the scripted behaviour tests and turn past bug classes into
// permanent invariants:
//   - path-gate prefix semantics and traversal safety (0.23.3 path gate)
//   - user-requirement quotes (verbatim / whitespace-insensitive)
//   - delegation digest stability (0.24.0 brief)
//   - exploration trace budget/ordering (0.24.0)
//   - writer tool face exclusivity (Lead never sees writes, 0.25.0 MCP alias)
//   - codec stop_reason mapping (0.25.0 truncation passthrough)
//   - context elision bounds the transcript without dropping or rewriting recent/protected evidence
//   - event reducer guards (seq continuity, idempotency, terminal rejection)
import test from "node:test";
import assert from "node:assert/strict";

import {
  normalizePath,
  isPathAllowed,
  pathsOverlap,
  allowedPathsOverlap,
  extractWritePaths,
} from "../gateway/path-gate.mjs";
import {
  normalizeQuote,
  normalizeRequirements,
  assertRequirementQuotes,
  normalizeChecks,
  isWriteTool,
  isShellTool,
  isGatewayInternalTool,
  leadToolsFor,
  workerToolsFor,
} from "../gateway/tool-face.mjs";
import { verifierToolsFor } from "../gateway/swarm.mjs";
import { normalizeWorkerReport, normalizeVerificationReport } from "../gateway/worker.mjs";
import { elideOldToolResults, toolResultElisionPlaceholder } from "../gateway/context-budget.mjs";
import { openAiCompletionBody } from "../gateway/client-codec.mjs";
import { responsesResponseBody } from "../gateway/responses-codec.mjs";
import { reduce, GATEWAY_SCHEMA_VERSION, APPLIED_EVENT_IDS_LIMIT } from "../gateway/store.mjs";
import { normalizeWorkflowOptions, WORKFLOW_OPTION_SPECS } from "../gateway/plugin/pairs.mjs";

const OPTION_SPECS = Object.assign({}, ...Object.values(WORKFLOW_OPTION_SPECS));

// ---- deterministic generator ---------------------------------------------

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = (r, list) => list[Math.floor(r() * list.length) % list.length];
const int = (r, min, max) => min + Math.floor(r() * (max - min + 1));

/** Assert `fn` throws a SwarmError with the given stable code. */
function assertCode(fn, code) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `expected a throw with code ${code}`);
  assert.equal(caught.code, code, `expected code ${code}, got ${caught.code ?? caught.message}`);
}

function pathTokens(r) {
  const pool = ["src", "lib", "a", "a-b", "a.b", "b c", "..", ".", "", "node_modules", "文件", "C:", "C:", "x/../y", "..a"];
  return Array.from({ length: int(r, 0, 5) }, () => pick(r, pool));
}

function randomPath(r) {
  const sep = pick(r, ["/", "\\"]);
  let text = pathTokens(r).join(sep);
  const prefix = pick(r, ["", "", "", "/", "C:", "C:/", "./", "../"]);
  text = prefix + text;
  const pad = pick(r, ["", "", " ", "\t", "  "]);
  return pad + text + pad;
}

function hex(r, n) {
  let s = "";
  for (let i = 0; i < n; i += 1) s += Math.floor(r() * 16).toString(16);
  return s;
}

const WORDS = ["alpha", "beta", "gamma", "中文", "a-b", "x.y", "keep API", "不变 结构"];

function randomSentence(r, minWords = 1, maxWords = 5) {
  return Array.from({ length: int(r, minWords, maxWords) }, () => pick(r, WORDS)).join(pick(r, [" ", "  ", "\t", " "]));
}

// ---- path gate ------------------------------------------------------------

test("property: normalizePath is idempotent and refuses relative escapes", () => {
  const r = rng(1);
  for (let i = 0; i < 500; i += 1) {
    const raw = randomPath(r);
    const norm = normalizePath(raw);
    if (norm !== null) {
      assert.equal(normalizePath(norm), norm, `not idempotent for ${JSON.stringify(raw)}`);
    }
    // A normalized relative path has no escape: prepending ".." is refused.
    if (norm !== null && !norm.startsWith("/") && !/^[A-Z]:\//.test(norm) && norm !== ".") {
      assert.equal(normalizePath(`../${norm}`), null, `../${norm}`);
    }
  }
});

test("property: drive-relative paths are refused while normalized relative drive-like segments stay idempotent", () => {
  for (const raw of ["C:foo", "c:", "C:src/a", "C:./x", "C:..", "Z:\\x"]) {
    if (raw === "Z:\\x") assert.equal(normalizePath(raw), "Z:/x");
    else assert.equal(normalizePath(raw), null, raw);
  }
  for (const raw of ["./C:foo", "a/../C:foo", "./C:", "x/./C:foo", "a/../C:"]) {
    const norm = normalizePath(raw);
    assert.ok(norm, `${raw} should normalize`);
    assert.equal(normalizePath(norm), norm, `not idempotent for ${raw}`);
  }
});

test("property: relative paths escaping above root are always null and never allowed", () => {
  const r = rng(2);
  for (let i = 0; i < 300; i += 1) {
    const escapes = `../${Array.from({ length: int(r, 1, 4) }, () => pick(r, ["etc", "x", "..", "a/b"])).join("/")}`;
    assert.equal(normalizePath(escapes), null, escapes);
    assert.equal(isPathAllowed(["."], escapes), false, escapes);
    assert.equal(isPathAllowed([escapes], "a"), false, escapes);
  }
});

test("property: isPathAllowed is prefix-at-segment-boundary, reflexive and consistent with pathsOverlap", () => {
  const r = rng(3);
  const SEGMENTS = ["src", "lib", "a", "a-b", "a.b", "b c", "node_modules", "文件"];
  for (let i = 0; i < 500; i += 1) {
    const a = Array.from({ length: int(r, 1, 3) }, () => pick(r, SEGMENTS)).join("/");
    const b = Array.from({ length: int(r, 1, 3) }, () => pick(r, SEGMENTS)).join("/");
    assert.equal(isPathAllowed([a], a), true, `reflexive ${a}`);
    assert.equal(isPathAllowed([a], `${a}/${b}`), true, `${a} covers ${a}/${b}`);
    assert.equal(isPathAllowed([a], `${a}${b}`), false, `${a} must not cover ${a}${b} (no segment boundary)`);
    // overlap must be symmetric and must agree with allowedPathsOverlap on a pair.
    assert.equal(pathsOverlap(a, b), pathsOverlap(b, a));
    const overlap = allowedPathsOverlap([a, b]);
    if (overlap) assert.equal(pathsOverlap(overlap.a, overlap.b), true);
  }
});

test("property: a candidate inside an allowed root never carries a traversal escape", () => {
  const r = rng(4);
  for (let i = 0; i < 300; i += 1) {
    const root = pick(r, ["src", "src/lib", "C:/repo", "/abs"]);
    const inner = `${root}/${Array.from({ length: int(r, 1, 3) }, () => pick(r, ["a", "b", "c"])).join("/")}`;
    const evil = `${inner}/../../../outside`;
    const allowed = isPathAllowed([root], evil);
    const norm = normalizePath(evil);
    if (allowed) {
      // If it was allowed, its normalized form must still start with the root.
      assert.ok(norm === root || norm.startsWith(`${root}/`), `${evil} -> ${norm}`);
    }
  }
});

test("property: extractWritePaths reads only the known keys, strings or string arrays, deduped", () => {
  const r = rng(5);
  for (let i = 0; i < 200; i += 1) {
    const input = {
      path: randomPath(r),
      file_paths: [randomPath(r), randomPath(r), 42, null],
      unrelated: "definitely-unrelated-sentinel.txt",
      nested: { path: "nested-sentinel.txt" },
    };
    const paths = extractWritePaths("Write", input);
    const trimmed = paths.map((p) => p.trim());
    assert.deepEqual(paths, [...new Set(trimmed)]);
    assert.equal(paths.includes("definitely-unrelated-sentinel.txt"), false);
    assert.equal(paths.includes("nested-sentinel.txt"), false);
    assert.ok(paths.every((p) => typeof p === "string" && p === p.trim()));
    assert.equal(extractWritePaths("Write", null).length, 0);
    assert.equal(extractWritePaths("Write", "not-an-object").length, 0);
  }
});

// ---- requirements / digest / brief / exploration --------------------------

test("property: requirement quotes are verbatim modulo whitespace, and normalizeRequirements dedupes", () => {
  const r = rng(6);
  for (let i = 0; i < 200; i += 1) {
    // Words are at least 4 chars so every generated quote clears the 4-char floor.
    const quote = Array.from({ length: int(r, 1, 3) }, () => pick(r, ["alpha", "beta", "gamma", "keep API", "结构 不变"])).join(pick(r, [" ", "  ", "\t"]));
    const userText = `please ${quote.replace(/\s+/g, "   ")}  now`;
    const normalized = normalizeRequirements([`  ${quote}  `]);
    assert.deepEqual(normalized, [quote.trim()]);
    assert.deepEqual(assertRequirementQuotes(normalized, [userText]), normalized);
    // A quote that never appears must be rejected.
    assertCode(() => assertRequirementQuotes(["totally absent phrase"], [userText]), "requirements_mismatch");
    // Over-long / too-short / too-many are rejected.
    assertCode(() => normalizeRequirements(["abc"]), "requirements_invalid");
    assertCode(() => normalizeRequirements(Array.from({ length: 21 }, (_, k) => `item number ${k}`)), "requirements_invalid");
  }
});

test("property: normalizeChecks is idempotent, fills ids in order and keeps timeouts only when finite", () => {
  const r = rng(8);
  for (let i = 0; i < 150; i += 1) {
    const raw = Array.from({ length: int(r, 0, 4) }, () => ({
      command: randomSentence(r),
      ...(r() < 0.5 ? { kind: "test" } : {}),
      ...(r() < 0.3 ? { parser: "exit-code" } : {}),
      ...(r() < 0.3 ? { timeoutSeconds: int(r, 1, 600) } : {}),
      ...(r() < 0.2 ? { timeoutSeconds: "bad" } : {}),
    }));
    const once = normalizeChecks(raw);
    assert.deepEqual(normalizeChecks(once), once);
    for (const check of once) {
      assert.ok(check.id.startsWith("check-"));
      assert.equal("timeoutSeconds" in check, Number.isFinite(check.timeoutSeconds));
    }
  }
});

test("property: isWriteTool/isShellTool classify MCP aliases by their bare tail", () => {
  const r = rng(11);
  const base = ["Bash", "shell", "Write", "write_file", "Edit", "apply_patch", "Read", "Grep", "hello"];
  for (let i = 0; i < 300; i += 1) {
    const name = pick(r, base);
    const alias = `mcp__${pick(r, ["fs", "x", "filesystem"])}__${name}`;
    assert.equal(isWriteTool(alias), isWriteTool(name), alias);
    assert.equal(isShellTool(alias), isShellTool(name), alias);
    assert.equal(isGatewayInternalTool(alias), isGatewayInternalTool(name), alias);
  }
  assert.equal(isWriteTool("mcp__filesystem__write_file"), true);
  assert.equal(isShellTool("mcp__x__bash"), true);
  assert.equal(isGatewayInternalTool("mcp__x__swarm_read_state"), true);
  assert.equal(isWriteTool("Read"), false);
  assert.equal(isWriteTool(""), false);
});

test("property: the Lead face never contains a write/shell/internal tool, whatever the ceiling", () => {
  const r = rng(12);
  const NAMES = [
    "Read",
    "Grep",
    "Glob",
    "Write",
    "Edit",
    "Bash",
    "mcp__fs__write_file",
    "mcp__s__bash",
    "swarm_submit_result",
    "WebFetch",
    "str_replace_based_edit_tool",
    "execute_command",
    "RunCommand",
    "ExecuteCommand",
  ];
  for (let i = 0; i < 300; i += 1) {
    const clientTools = NAMES.filter(() => r() < 0.7).map((name) => ({ name, description: name, input_schema: { type: "object" } }));
    const ceiling = r() < 0.5 ? null : NAMES.filter(() => r() < 0.5);
    const lead = leadToolsFor(clientTools, ceiling);
    for (const tool of lead) {
      assert.equal(isWriteTool(tool.name), false, `${tool.name} leaked into the Lead face`);
      assert.equal(isGatewayInternalTool(tool.name), false, `${tool.name} leaked into the Lead face`);
    }
    const worker = workerToolsFor(clientTools, ceiling);
    for (const tool of worker) assert.equal(isGatewayInternalTool(tool.name), false);
    const verifier = verifierToolsFor(clientTools, ceiling);
    for (const tool of verifier) assert.equal(isShellTool(tool.name), true, `${tool.name} is not a shell tool`);
  }
});

// ---- worker / advisor normalizers ----------------------------------------

test("property: normalizeWorkerReport is idempotent and trims unresolved entries", () => {
  const r = rng(13);
  for (let i = 0; i < 150; i += 1) {
    const input = {
      status: pick(r, ["completed", "blocked", "needs-decision"]),
      summary: randomSentence(r),
      unresolved: Array.from({ length: int(r, 0, 3) }, () => randomSentence(r)).concat(["", "   "]),
    };
    const once = normalizeWorkerReport(input);
    assert.deepEqual(normalizeWorkerReport(once), once);
    for (const u of once.unresolved) assert.equal(u, u.trim());
    assertCode(() => normalizeWorkerReport({ status: "nope", summary: "x" }), "report_invalid_status");
    assertCode(() => normalizeWorkerReport({ status: "completed", summary: "   " }), "report_invalid_summary");
  }
});

test("property: normalizeVerificationReport covers frozen ids exactly and is idempotent", () => {
  const r = rng(14);
  for (let i = 0; i < 120; i += 1) {
    const checks = Array.from({ length: int(r, 1, 4) }, (_, k) => ({ id: `check-${k + 1}`, command: "true" }));
    const input = {
      summary: randomSentence(r),
      checks: checks.map((c) => ({
        id: c.id,
        status: pick(r, ["passed", "failed", "error", "skipped"]),
        ...(r() < 0.3 ? { exitCode: int(r, 0, 2) } : {}),
        summary: randomSentence(r),
      })),
    };
    const once = normalizeVerificationReport(input, checks);
    assert.deepEqual(once.checks.map((c) => c.id), checks.map((c) => c.id));
    assert.deepEqual(normalizeVerificationReport(once, checks), once);
    // Missing one frozen id is always rejected.
    assertCode(() => normalizeVerificationReport({ summary: "x", checks: input.checks.slice(1) }, checks), "verification_report_invalid");
  }
});

test("property: codec stop_reason mapping is total and truthful", () => {
  const reasons = ["end_turn", "tool_use", "max_tokens", "stop_sequence", undefined, "weird"];
  for (const stop of reasons) {
    const message = {
      id: "msg_1",
      model: "swarm/swarm",
      stop_reason: stop,
      content: [{ type: "text", text: "hi" }],
      usage: { input_tokens: 3, output_tokens: 2 },
    };
    const openai = openAiCompletionBody(message);
    assert.equal(openai.choices[0].finish_reason, stop === "tool_use" ? "tool_calls" : stop === "max_tokens" ? "length" : "stop");
    const resp = responsesResponseBody(message);
    assert.equal(resp.status, stop === "max_tokens" ? "incomplete" : "completed");
    if (stop === "max_tokens") assert.deepEqual(resp.incomplete_details, { reason: "max_output_tokens" });
    else assert.equal(resp.incomplete_details, null);
  }
});

// ---- event reducer guards -------------------------------------------------

test("property: the reducer is idempotent by event id, demands seq continuity and rejects terminal phases", () => {
  const r = rng(17);
  for (let i = 0; i < 60; i += 1) {
    const taskId = `task_${hex(r, 8)}`;
    const created = {
      schemaVersion: GATEWAY_SCHEMA_VERSION,
      id: `evt_${hex(r, 8)}`,
      taskId,
      seq: 1,
      revision: 1,
      type: "task/created",
      createdAt: new Date(1_800_000_000_000 + i).toISOString(),
      causeId: "gateway",
      payload: { parent: "sess", selection: null },
    };
    const state = reduce(undefined, created);
    assert.equal(state.seq, 1);
    assert.equal(state.phase, "READY");
    // Replay is a no-op (same object identity).
    assert.equal(reduce(state, created), state);
    // Wrong seq is rejected.
    assertCode(
      () => reduce(state, { ...created, id: `evt_${hex(r, 8)}`, seq: 3, type: "intent/chosen", payload: { intent: "DIRECT" } }),
      "event_conflict",
    );
    // A direct intent moves to DIRECT, then completing rejects every later event.
    const chosen = { ...created, id: `evt_${hex(r, 8)}`, seq: 2, type: "intent/chosen", payload: { intent: "DIRECT" } };
    const direct = reduce(state, chosen);
    assert.equal(direct.phase, "DIRECT");
    const done = { ...created, id: `evt_${hex(r, 8)}`, seq: 3, type: "task/completed", payload: { verification: "unverified" } };
    const completed = reduce(direct, done);
    assert.equal(completed.phase, "COMPLETED");
    const later = { ...created, id: `evt_${hex(r, 8)}`, seq: 4, type: "task/paused", payload: {} };
    assertCode(() => reduce(completed, later), "event_conflict");
    // The applied-id list stays bounded.
    assert.ok(completed.appliedEventIds.length <= APPLIED_EVENT_IDS_LIMIT);
  }
});

// ---- workflow options -----------------------------------------------------

test("property: normalizeWorkflowOptions is idempotent, drops unknown keys and clamps numbers", () => {
  const r = rng(18);
  const workflows = ["other", "swarm", "custom"];
  for (let i = 0; i < 200; i += 1) {
    const workflow = pick(r, workflows);
    const raw = {
      unknownField: "x",
      maxWorkers: int(r, -5, 20),
      verifierMode: pick(r, ["auto", "off", "bogus"]),
      mode: pick(r, ["on_demand", "proactive", "bogus"]),
      reviewEverySteps: int(r, -5, 99),
      verifierModel: pick(r, ["", "swarm/swarm", "p/m", 42]),
    };
    const once = normalizeWorkflowOptions(workflow, raw);
    assert.deepEqual(normalizeWorkflowOptions(workflow, once), once, "idempotent");
    assert.equal(Object.hasOwn(once, "unknownField"), false);
    for (const [key, value] of Object.entries(once)) {
      const spec = OPTION_SPECS[key];
      assert.ok(spec, `unexpected option ${key}`);
      if (spec.kind === "int") {
        assert.equal(typeof value, "number");
        assert.ok(Number.isFinite(value));
        assert.ok(value >= spec.min && value <= spec.max, `${key}=${value} out of clamps`);
      } else if (spec.kind === "enum") {
        assert.ok(spec.values.includes(value), `${key}=${value}`);
      } else {
        assert.equal(typeof value, "string");
        assert.ok(value.length > 0 && !value.startsWith("swarm/"), `${key}=${value}`);
      }
    }
  }
});

// ---- context budget -------------------------------------------------------

test("property: elideOldToolResults bounds the transcript without dropping or rewriting recent/protected evidence", () => {
  const r = rng(21);
  for (let i = 0; i < 60; i += 1) {
    const steps = int(r, 1, 6);
    const messages = [{ role: "user", content: "brief" }];
    const entries = [];
    for (let step = 0; step < steps; step += 1) {
      const blockCount = int(r, 1, 5);
      const toolUses = [];
      const toolResults = [];
      for (let b = 0; b < blockCount; b += 1) {
        const id = `toolu_${step}_${b}`;
        const name = pick(r, ["Read", "Bash", "swarm_read_state", "swarm_wait", "apply_patch"]);
        const isError = r() < 0.2;
        const size = pick(r, [0, 12, 600, 1500, 4000, 9000]);
        const content = isError ? `error-${step}-${b}` : "x".repeat(size);
        toolUses.push({ type: "tool_use", id, name, input: {} });
        toolResults.push({ type: "tool_result", tool_use_id: id, ...(isError ? { is_error: true } : {}), content });
        entries.push({ id, name, isError, content, ordinal: entries.length });
      }
      messages.push({ role: "assistant", content: toolUses });
      messages.push({ role: "user", content: toolResults });
    }
    const snapshot = structuredClone(messages);
    const highWaterBytes = int(r, 1500, 16000);
    const options = {
      highWaterBytes,
      lowWaterBytes: Math.floor(highWaterBytes / 2),
      keepRecent: 4,
      keepRecentMessages: 2,
      minElideBytes: 1024,
      protectSwarmNames: r() < 0.5,
    };
    const beforeBytes = Buffer.byteLength(JSON.stringify(messages));
    const result = elideOldToolResults(messages, options);
    assert.deepEqual(messages, snapshot, "the input transcript is never mutated");
    if (beforeBytes <= highWaterBytes) {
      assert.equal(result.messages, messages, "under the high-water mark the original array reference is returned");
      assert.equal(result.elided, 0);
      assert.equal(result.freedBytes, 0);
      continue;
    }
    if (result.elided === 0) {
      assert.equal(result.messages, messages, "no elision returns the original array reference");
      assert.equal(result.freedBytes, 0);
      continue;
    }
    assert.notEqual(result.messages, messages, "elision returns a new array");
    // Pairing: every tool_use keeps exactly one tool_result, in order.
    const outIds = result.messages.flatMap((message) =>
      Array.isArray(message.content)
        ? message.content.filter((block) => block?.type === "tool_result").map((block) => block.tool_use_id)
        : [],
    );
    assert.deepEqual(outIds, entries.map((entry) => entry.id), "tool_use/tool_result pairing is preserved");
    // Byte accounting: the serialized transcript shrinks by exactly freedBytes.
    const afterBytes = Buffer.byteLength(JSON.stringify(result.messages));
    assert.equal(afterBytes, beforeBytes - result.freedBytes, "JSON-encoded byte accounting is exact");
    assert.ok(afterBytes < beforeBytes, "elision always shrinks the transcript");
    // Protected evidence is untouched: errors, swarm_* names (when protected),
    // the last 2 user result messages (a whole batch) and the last 4 results.
    const userResultMessages = [];
    result.messages.forEach((message, messageIndex) => {
      if (
        message?.role === "user" &&
        Array.isArray(message.content) &&
        message.content.some((block) => block?.type === "tool_result")
      ) {
        userResultMessages.push(messageIndex);
      }
    });
    const protectedMessageIndexes = new Set(userResultMessages.slice(-2));
    const keptOrdinals = new Set(entries.slice(-4).map((entry) => entry.ordinal));
    let cursor = 0;
    let elidedBlocks = 0;
    result.messages.forEach((message, messageIndex) => {
      if (!Array.isArray(message.content)) return;
      for (const block of message.content) {
        if (block?.type !== "tool_result") continue;
        const entry = entries[cursor];
        cursor += 1;
        const mustKeep =
          entry.isError ||
          (options.protectSwarmNames && entry.name.startsWith("swarm_")) ||
          protectedMessageIndexes.has(messageIndex) ||
          keptOrdinals.has(entry.ordinal);
        if (mustKeep) {
          assert.equal(block.content, entry.content, `${entry.id} protected evidence must stay verbatim`);
        } else if (block.content !== entry.content) {
          elidedBlocks += 1;
          assert.equal(
            block.content,
            toolResultElisionPlaceholder(entry.content.length),
            "elided content is the explicit, count-only placeholder",
          );
        }
      }
    });
    assert.equal(elidedBlocks, result.elided, "the reported elided count matches the rewritten blocks");
    // Byte-stable and idempotent: the same transcript elides to the same bytes
    // and a second pass is a no-op returning the same array reference.
    const again = elideOldToolResults(result.messages, options);
    assert.equal(again.elided, 0);
    assert.equal(again.freedBytes, 0);
    assert.equal(again.messages, result.messages, "elision is idempotent and byte-stable");
  }
});
