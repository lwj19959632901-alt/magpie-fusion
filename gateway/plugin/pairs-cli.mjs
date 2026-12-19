#!/usr/bin/env node
// gateway/plugin/pairs-cli.mjs — inspect and edit the preset pair list.
//
// Apache-2.0. Original to this repository.
//
// Usage:
//   node pairs-cli.mjs list
//   node pairs-cli.mjs set <id> --lead <provider/model> --worker <provider/model> [--name <label>]
//                          [--workflow <fusion|swarm|advisor>] [--workflow-options <json>]
//                          [--verifier-model <provider/model>]
//                          [--fallback <provider/model>]... [--timeout <ms>]
//                          [--lead-steps <n>] [--context <n>] [--output <n>]
//   node pairs-cli.mjs remove <id>
// --workflow selects the row's workflow (default fusion). --workflow-options
// is a JSON object of that workflow's options; --verifier-model is swarm
// sugar for workflowOptions.verifierModel.
//
// --fallback is repeatable (order preserved) and replaces the whole list;
// omitting it drops the explicit fallbacks (the pair then derives them from
// the other pairs' leads). --timeout is the lead-call fuse in ms (clamped
// 5000-600000; default 180000 when absent). --lead-steps is the Lead loop
// step budget per segment (clamped 1-64; default 8 when absent).
// --context/--output are the model limits Magpie advertises for the pair
// (clamped 8000-4000000 / 256-65536). Resolution order: an explicit value,
// then the Lead's catalog window, then the defaults 200000/8192; list marks a
// default with a trailing "*".
//
// The file is FUSION_PAIRS_FILE when set, else ~/.magpie-fusion/pairs.json.
// Exit codes: 0 success, 1 usage error, 2 IO/validation error.
//
// Defaults and validation are imported from pairs.mjs so the CLI and the plugin
// can never disagree about the file shape.

import fs from "node:fs";

import {
  DEFAULT_CONTEXT_LIMIT,
  DEFAULT_MAX_LEAD_STEPS,
  DEFAULT_PAIR_ID,
  DEFAULT_OUTPUT_LIMIT,
  HOT_SCHEMA_VERSION,
  MAX_CONTEXT_LIMIT,
  MAX_MAX_LEAD_STEPS,
  MAX_OUTPUT_LIMIT,
  MAX_PAIRS,
  MIN_CONTEXT_LIMIT,
  MIN_MAX_LEAD_STEPS,
  MIN_OUTPUT_LIMIT,
  PAIR_ID_PATTERN,
  WORKFLOWS,
  loadPairs,
  normalizeContextLimit,
  normalizeLeadTimeoutMs,
  normalizeMaxLeadSteps,
  normalizeOutputLimit,
  resolveLeadRoutes,
  resolveLeadTimeoutMs,
  resolvePairsFile,
  resolveWorkflow,
  validatePair,
  validatePairsStrict,
  withPairsLock,
  writePairsDocumentAtomic,
} from "./pairs.mjs";

function usage() {
  return `用法:
  node pairs-cli.mjs list
  node pairs-cli.mjs set <id> --lead <provider/model> --worker <provider/model> [--name <标签>]
                          [--workflow <${WORKFLOWS.join("|")}>] [--workflow-options <json>]
                          [--verifier-model <provider/model>]
                          [--fallback <provider/model>]... [--timeout <毫秒>]
                          [--lead-steps <n>] [--context <n>] [--output <n>]
  node pairs-cli.mjs remove <id>
  node pairs-cli.mjs --help

pairs 文件: $FUSION_PAIRS_FILE 或 ${resolvePairsFile({})}
id 规则: ${PAIR_ID_PATTERN.source}（1-40 字符），最多 ${MAX_PAIRS} 条，auto 不能删除
lead/worker: 必须是 provider/model 形式（如 dumate/kimi-k31）
workflow: ${WORKFLOWS.join("/")}，缺省 fusion；每条预设对选择一种工作流
workflow-options: JSON 对象，按工作流校验并钳制（如 swarm 的 maxWorkers；advisor 的 mode）
verifier-model: swarm 的验证者模型（等价于 workflowOptions.verifierModel，不能指向 fusion 自身）
fallback: 可重复，按给出顺序替换整条列表（不填 = 按文件里其它组合的 lead 依次派生）
timeout: lead 单次调用保险丝，毫秒，钳 5000-600000，默认 180000
lead-steps: Lead 单段内部循环的步数预算，钳 ${MIN_MAX_LEAD_STEPS}-${MAX_MAX_LEAD_STEPS}，默认 ${DEFAULT_MAX_LEAD_STEPS}
context: 模型声明的上下文窗口，钳 ${MIN_CONTEXT_LIMIT}-${MAX_CONTEXT_LIMIT}，默认 ${DEFAULT_CONTEXT_LIMIT}
output: 模型声明的输出上限，钳 ${MIN_OUTPUT_LIMIT}-${MAX_OUTPUT_LIMIT}，默认 ${DEFAULT_OUTPUT_LIMIT}
         （list 里数值后带 * 的是默认值，文件未显式设置）
优先级: schema-v2 hot:true 文件始终先检查并优先于 options.pairs；CLI 在 hot 模式
         直接编辑该文件，改动下一条请求生效。只有旧版 {pairs:[...]} 文件且
         options.pairs 非空时，文件才会被整体遮蔽。
退出码: 0 成功 / 1 用法错误 / 2 IO 或校验错误
`;
}

function usageError(message) {
  process.stderr.write(`pairs-cli: ${message}\n\n${usage()}`);
  process.exit(1);
  return undefined;
}

function fail(message) {
  process.stderr.write(`pairs-cli: ${message}\n`);
  process.exit(2);
  return undefined;
}

/** Read inside the shared lock without exiting before its finally release. */
function readDocForUpdate(file) {
  if (!fs.existsSync(file)) return { pairs: [] };
  const raw = fs.readFileSync(file, "utf8");
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.pairs)) {
    throw new Error("格式不正确（需要 { \"pairs\": [...] }）");
  }
  return parsed;
}

/** Every update locks before reading/deciding hot mode and before writing. */
function updateDoc(file, mutate) {
  const apply = (doc) => {
    const next = mutate(doc);
    if (doc.hot === true) {
      if (doc.schemaVersion !== HOT_SCHEMA_VERSION) throw new Error(`hot 文件需要 schemaVersion:${HOT_SCHEMA_VERSION}`);
      const strict = validatePairsStrict(next.pairs);
      if (strict.error) throw new Error(strict.error);
      return { ...next, pairs: strict.pairs };
    }
    return next;
  };
  try {
    return withPairsLock(file, () => writePairsDocumentAtomic(file, apply(readDocForUpdate(file))));
  } catch (err) {
    return fail(`写入 ${file} 失败：${err?.message ?? err}`);
  }
}

function renderTable(rows) {
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));
  return rows
    .map((row) => row.map((cell, column) => cell.padEnd(widths[column])).join("  ").replace(/\s+$/, ""))
    .join("\n");
}

function cmdList(args) {
  if (args.length > 0) usageError("list 不接受参数");
  const warnings = [];
  const loaded = loadPairs({ log: (message) => warnings.push(message) });
  for (const warning of warnings) process.stderr.write(`${warning}\n`);
  const shown = (value) => (value === "" ? "—" : value);
  // A trailing "*" marks a value the file did not set (the plugin default).
  const limitCell = (explicit, fallback) => (explicit === undefined ? `${fallback}*` : String(explicit));
  const rows = [
    ["id", "name", "workflow", "lead", "worker", "fallbacks", "timeout", "steps", "context", "output"],
    ...loaded.pairs.map((pair) => {
      // The effective chain the engine would walk: the pair's lead, then its
      // fallbacks (explicit, or derived from the other pairs when absent).
      const routes = resolveLeadRoutes(pair, loaded.pairs);
      return [
        pair.id,
        shown(pair.name),
        resolveWorkflow(pair),
        shown(pair.lead),
        shown(pair.worker),
        routes.length > 1 ? routes.slice(1).join(" → ") : "—",
        String(resolveLeadTimeoutMs(pair)),
        limitCell(pair.maxLeadSteps, DEFAULT_MAX_LEAD_STEPS),
        limitCell(pair.contextLimit, DEFAULT_CONTEXT_LIMIT),
        limitCell(pair.outputLimit, DEFAULT_OUTPUT_LIMIT),
      ];
    }),
  ];
  process.stdout.write(`${renderTable(rows)}\n\nfile:   ${loaded.file}\nsource: ${loaded.source}\n`);
  if (loaded.pairs.some((pair) => !pair.lead)) {
    process.stdout.write("注: 空值来自插件选项 leadModel/workerModel，CLI 读不到它们\n");
  }
}

function parseFlags(args) {
  const flags = { fallbacks: [] };
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (
      token === "--lead" ||
      token === "--worker" ||
      token === "--name" ||
      token === "--workflow" ||
      token === "--workflow-options" ||
      token === "--verifier-model" ||
      token === "--timeout" ||
      token === "--lead-steps" ||
      token === "--context" ||
      token === "--output"
    ) {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) return { error: `${token} 缺少取值` };
      flags[token.slice(2)] = value.trim();
      index += 1;
    } else if (token === "--fallback") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) return { error: `${token} 缺少取值` };
      flags.fallbacks.push(value.trim());
      index += 1;
    } else {
      return { error: `未知参数 ${token}` };
    }
  }
  return { flags };
}

function cmdSet(args) {
  const id = (args[0] ?? "").trim();
  if (!id) usageError("set 缺少 id");
  const parsed = parseFlags(args.slice(1));
  if (parsed.error) usageError(parsed.error);
  const { flags } = parsed;
  if (!flags.lead || !flags.worker) usageError("set 必须同时给 --lead 与 --worker");

  const raw = { id, lead: flags.lead, worker: flags.worker, name: flags.name };
  if (flags.workflow !== undefined) raw.workflow = flags.workflow;
  let workflowOptions;
  if (flags["workflow-options"] !== undefined) {
    let parsed;
    try {
      parsed = JSON.parse(flags["workflow-options"]);
    } catch (err) {
      fail(`--workflow-options 不是合法 JSON：${err?.message ?? err}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      fail("--workflow-options 必须是 JSON 对象");
    }
    workflowOptions = parsed;
  }
  if (flags["verifier-model"] !== undefined) {
    if (flags.workflow !== "swarm") {
      fail("--verifier-model 只适用于 --workflow swarm");
    }
    workflowOptions = { ...(workflowOptions ?? {}), verifierModel: flags["verifier-model"] };
  }
  if (workflowOptions !== undefined) raw.workflowOptions = workflowOptions;
  if (flags.fallbacks.length) raw.leadFallbacks = flags.fallbacks;
  if (flags.timeout !== undefined) {
    if (normalizeLeadTimeoutMs(flags.timeout) === null) {
      fail(`--timeout 必须是毫秒数（收到 "${flags.timeout}"），会在 5000-600000 之间钳制`);
    }
    raw.leadTimeoutMs = Number(flags.timeout);
  }
  if (flags["lead-steps"] !== undefined) {
    if (normalizeMaxLeadSteps(flags["lead-steps"]) === null) {
      fail(`--lead-steps 必须是整数（收到 "${flags["lead-steps"]}"），会在 ${MIN_MAX_LEAD_STEPS}-${MAX_MAX_LEAD_STEPS} 之间钳制`);
    }
    raw.maxLeadSteps = Number(flags["lead-steps"]);
  }
  if (flags.context !== undefined) {
    if (normalizeContextLimit(flags.context) === null) {
      fail(`--context 必须是整数（收到 "${flags.context}"），会在 ${MIN_CONTEXT_LIMIT}-${MAX_CONTEXT_LIMIT} 之间钳制`);
    }
    raw.contextLimit = Number(flags.context);
  }
  if (flags.output !== undefined) {
    if (normalizeOutputLimit(flags.output) === null) {
      fail(`--output 必须是整数（收到 "${flags.output}"），会在 ${MIN_OUTPUT_LIMIT}-${MAX_OUTPUT_LIMIT} 之间钳制`);
    }
    raw.outputLimit = Number(flags.output);
  }
  const { pair, error } = validatePair(raw, { log: (message) => process.stderr.write(`${message}\n`) });
  if (error) fail(error);

  const file = resolvePairsFile({});
  let replaced = false;
  updateDoc(file, (doc) => {
    const next = doc.pairs.map((entry) => {
      if (entry && typeof entry === "object" && String(entry.id ?? "").trim() === pair.id) {
        replaced = true;
        return pair;
      }
      return entry;
    });
    if (!replaced) {
      if (next.length >= MAX_PAIRS) throw new Error(`pairs 最多 ${MAX_PAIRS} 条（当前 ${next.length}）`);
      next.push(pair);
    }
    return { ...doc, pairs: next };
  });
  process.stdout.write(`${replaced ? "updated" : "added"} ${pair.id} (${file})\n`);
}

function cmdRemove(args) {
  const id = (args[0] ?? "").trim();
  if (!id) usageError("remove 缺少 id");
  if (args.length > 1) usageError("remove 只接受一个 id");
  if (id === DEFAULT_PAIR_ID) fail("auto 是内置配对，不能删除");

  const file = resolvePairsFile({});
  updateDoc(file, (doc) => {
    const next = doc.pairs.filter(
      (entry) => !(entry && typeof entry === "object" && String(entry.id ?? "").trim() === id),
    );
    if (next.length === doc.pairs.length) throw new Error(`pairs 里没有 id ${id}`);
    return { ...doc, pairs: next };
  });
  process.stdout.write(`removed ${id} (${file})\n`);
}

const [command, ...rest] = process.argv.slice(2);
switch (command) {
  case undefined:
    usageError("缺少子命令");
    break;
  case "--help":
  case "-h":
  case "help":
    process.stdout.write(usage());
    break;
  case "list":
    cmdList(rest);
    break;
  case "set":
    cmdSet(rest);
    break;
  case "remove":
    cmdRemove(rest);
    break;
  default:
    usageError(`未知子命令 ${command}`);
}
