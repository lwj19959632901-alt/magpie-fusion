#!/usr/bin/env node
// gateway/plugin/pairs-cli.mjs — inspect and edit the three fixed modes.
//
// Apache-2.0. Original to this repository.
//
// Usage:
//   node pairs-cli.mjs list
//   node pairs-cli.mjs set <fusion|swarm|advisor> --lead <provider/model> --worker <provider/model>
//                          [--workflow-options <json>]
//                          [--verifier-model <provider/model>]
//                          [--fallback <provider/model>]... [--timeout <ms>]
//                          [--lead-steps <n>] [--context <n>] [--output <n>]
//   node pairs-cli.mjs remove <fusion|swarm|advisor>
//   node pairs-cli.mjs enable <fusion|swarm|advisor>
//   node pairs-cli.mjs disable <fusion|swarm|advisor>
//
// 0.22.0 ("three fixed modes"): the set/remove/enable/disable target IS the
// mode — one combo per workflow, and the id equals the workflow name (there
// is no --workflow flag any more: `set swarm ...` writes the swarm mode). The
// file holds at most the three modes, written in the fixed order
// fusion, swarm, advisor. Legacy files (an `auto` row, extra rows of one
// workflow) are folded into the modes on the first write; the old bytes are
// backed up to pairs.json.legacy-<hash>.bak first.
//
// --fallback is repeatable (order preserved) and replaces the whole list;
// omitting it drops the explicit fallbacks (the pair then derives them from
// the other ENABLED modes' leads). --timeout is the lead-call fuse in ms
// (clamped 5000-600000; default 180000 when absent). --lead-steps is the Lead
// loop step budget per segment (clamped 1-64; default 8 when absent).
// --context/--output are the model limits Magpie advertises for the mode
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
  DEFAULT_OUTPUT_LIMIT,
  HOT_SCHEMA_VERSION,
  MAX_CONTEXT_LIMIT,
  MAX_MAX_LEAD_STEPS,
  MAX_OUTPUT_LIMIT,
  MIN_CONTEXT_LIMIT,
  MIN_MAX_LEAD_STEPS,
  MIN_OUTPUT_LIMIT,
  WORKFLOWS,
  backupPairsFileIfNeeded,
  isPairEnabled,
  loadPairs,
  normalizeContextLimit,
  normalizeLeadTimeoutMs,
  normalizeMaxLeadSteps,
  normalizeOutputLimit,
  normalizePairsList,
  resolveLeadRoutes,
  resolveLeadTimeoutMs,
  resolvePairsFile,
  resolveWorkflow,
  sanitizePairs,
  servedPairs,
  validatePair,
  validatePairEntries,
  validatePairsStrict,
  withPairsLock,
  writePairsDocumentAtomic,
} from "./pairs.mjs";

const MODES = WORKFLOWS.join("|");

function usage() {
  return `用法:
  node pairs-cli.mjs list
  node pairs-cli.mjs set <${MODES}> --lead <provider/model> --worker <provider/model>
                          [--workflow-options <json>]
                          [--verifier-model <provider/model>]
                          [--fallback <provider/model>]... [--timeout <毫秒>]
                          [--lead-steps <n>] [--context <n>] [--output <n>]
  node pairs-cli.mjs remove <${MODES}>
  node pairs-cli.mjs enable <${MODES}>
  node pairs-cli.mjs disable <${MODES}>
  node pairs-cli.mjs --help

pairs 文件: $FUSION_PAIRS_FILE 或 ${resolvePairsFile({})}
模式: ${WORKFLOWS.join("/")}，每种模式一条组合；id 就是模式名（调用 id weave/<模式>），
      文件最多 3 条、固定按 fusion/swarm/advisor 顺序写回；显示名由模式和
      lead/worker 自动计算（没有自定义 name 字段）
lead/worker: 必须是 provider/model 或路由组名形式（如 dumate/kimi-k31、opus-anywhere）
workflow-options: JSON 对象，按目标模式校验并钳制（如 swarm 的 maxWorkers；advisor 的 mode）
verifier-model: swarm 的验证者模型（等价于 workflowOptions.verifierModel，不能指向 weave 自身）
fallback: 可重复，按给出顺序替换整条列表（不填 = 只用模式自己的 lead，不再跨模式派生）
timeout: lead 单次调用保险丝，毫秒，钳 5000-600000，默认 180000
lead-steps: Lead 单段内部循环的步数预算，钳 ${MIN_MAX_LEAD_STEPS}-${MAX_MAX_LEAD_STEPS}，默认 ${DEFAULT_MAX_LEAD_STEPS}
context: 模型声明的上下文窗口，钳 ${MIN_CONTEXT_LIMIT}-${MAX_CONTEXT_LIMIT}，默认 ${DEFAULT_CONTEXT_LIMIT}
output: 模型声明的输出上限，钳 ${MIN_OUTPUT_LIMIT}-${MAX_OUTPUT_LIMIT}，默认 ${DEFAULT_OUTPUT_LIMIT}
         （list 里数值后带 * 的是默认值，文件未显式设置）
优先级: schema-v2 hot:true 文件始终先检查并优先于 options.pairs；CLI 在 hot 模式
         直接编辑该文件，改动下一条请求生效。只有旧版 {pairs:[...]} 文件且
         options.pairs 非空时，文件才会被整体遮蔽。
迁移: 旧文件（auto 行、多余行）首次写入时先备份到 pairs.json.legacy-<hash>.bak 再按
      三种模式重写；CLI 读不到插件选项，遇到 auto 行会提示 leadModel/workerModel
      选项覆盖未能套用。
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

/** One CLI log line: pair notices go to stderr, never stdout (list's output). */
const warn = (message) => process.stderr.write(`${message}\n`);

function modeArg(args, command) {
  const mode = (args[0] ?? "").trim();
  if (!mode) usageError(`${command} 缺少模式名（${MODES}）`);
  if (!WORKFLOWS.includes(mode)) {
    usageError(`${command} 的目标是模式名：${MODES}（0.22.0 起 id 就是模式名，收到 ${JSON.stringify(mode)}）`);
  }
  return mode;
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

/**
 * Fold a document's rows into the three-mode list, like the plugin's read
 * path: a hot doc validates per-entry strictly; a legacy doc sanitizes.
 * The CLI never sees the plugin options, so a file `auto` row is migrated
 * WITHOUT the leadModel/workerModel option override the plugin would apply —
 * warn, because the rewritten fusion mode then keeps the file's own roles.
 */
function docEntries(doc) {
  // sanitizePairs returns the bare list (lenient); validatePairEntries
  // returns { pairs, error } (strict, fail-closed like the plugin's hot read).
  const entries = doc.hot === true
    ? validatePairEntries(doc.pairs, { log: warn })
    : { pairs: sanitizePairs(doc.pairs, { log: warn }), error: "" };
  if (entries.error) throw new Error(entries.error);
  if (entries.pairs.some((pair) => pair.id === "auto")) {
    warn("pairs-cli: 文件里有 auto 组合；CLI 读不到插件选项，leadModel/workerModel 选项覆盖未能套用（auto 将按文件自身 lead/worker 迁移为 fusion 模式）");
  }
  return normalizePairsList(entries.pairs, { log: warn }).pairs;
}

/**
 * Every update locks before reading/deciding and before writing: normalize to
 * the three modes, mutate the list, validate WRITE-strict (hot and legacy
 * docs alike), back up a legacy document, then write the doc's own shape.
 */
function updateDoc(file, mutate) {
  const apply = (doc) => {
    const current = docEntries(doc);
    const next = mutate(current);
    const strict = validatePairsStrict(next, { log: warn });
    if (strict.error) throw new Error(strict.error);
    if (doc.hot === true && doc.schemaVersion !== HOT_SCHEMA_VERSION) {
      throw new Error(`hot 文件需要 schemaVersion:${HOT_SCHEMA_VERSION}`);
    }
    backupPairsFileIfNeeded(file, { log: warn });
    return { ...doc, pairs: strict.pairs };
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
  for (const warning of warnings) warn(warning);
  const shown = (value) => (value === "" ? "—" : value);
  // A trailing "*" marks a value the file did not set (the plugin default).
  const limitCell = (explicit, fallback) => (explicit === undefined ? `${fallback}*` : String(explicit));
  const rows = [
    ["id", "call-id", "workflow", "enabled", "lead", "worker", "fallbacks", "timeout", "steps", "context", "output"],
    ...loaded.pairs.map((pair) => {
      // The effective chain the engine would walk: the pair's lead, then its
      // explicit fallbacks (0.22.0: no cross-mode derivation any more).
      const routes = isPairEnabled(pair) ? resolveLeadRoutes(pair) : [];
      return [
        pair.id,
        `weave/${pair.id}`,
        resolveWorkflow(pair),
        isPairEnabled(pair) ? "yes" : "no",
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
}

function parseFlags(args) {
  const flags = { fallbacks: [] };
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === "--workflow") {
      return { error: "--workflow 已移除：set 的目标 id 就是模式名（例如 `set swarm --lead ... --worker ...`）" };
    }
    if (
      token === "--lead" ||
      token === "--worker" ||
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
  const mode = modeArg(args, "set");
  const parsed = parseFlags(args.slice(1));
  if (parsed.error) usageError(parsed.error);
  const { flags } = parsed;
  if (!flags.lead || !flags.worker) usageError("set 必须同时给 --lead 与 --worker");

  const raw = { id: mode, lead: flags.lead, worker: flags.worker };
  if (mode !== "fusion") raw.workflow = mode;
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
    if (mode !== "swarm") {
      fail("--verifier-model 只适用于 set swarm");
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
  const { pair, error } = validatePair(raw, { log: warn });
  if (error) fail(error);

  const file = resolvePairsFile({});
  let replaced = false;
  updateDoc(file, (current) => {
    // set replaces the mode's slot in place; the slot's enabled state is the
    // user's switch, not part of the combo, so it survives a set.
    const next = current.map((entry) => {
      if (entry.id !== mode) return entry;
      replaced = true;
      return entry.enabled === false ? { ...pair, enabled: false } : pair;
    });
    if (!replaced) next.push(pair);
    return next;
  });
  process.stdout.write(`${replaced ? "updated" : "added"} ${pair.id} (${file})\n`);
}

function cmdRemove(args) {
  const mode = modeArg(args, "remove");
  if (args.length > 1) usageError("remove 只接受一个模式名");

  const file = resolvePairsFile({});
  updateDoc(file, (current) => {
    const next = current.filter((entry) => entry.id !== mode);
    if (next.length === current.length) throw new Error(`pairs 里没有 ${mode} 模式`);
    return next;
  });
  process.stdout.write(`removed ${mode} (${file})\n`);
}

function cmdSetEnabled(args, enabled) {
  const command = enabled ? "enable" : "disable";
  const mode = modeArg(args, command);
  if (args.length > 1) usageError(`${command} 只接受一个模式名`);

  const file = resolvePairsFile({});
  updateDoc(file, (current) => {
    const index = current.findIndex((entry) => entry.id === mode);
    if (index < 0) throw new Error(`pairs 里没有 ${mode} 模式（先 set 配置它）`);
    const entry = current[index];
    const nextEntry = { ...entry };
    // Only `enabled:false` is ever written; enabling drops the key again.
    if (enabled) delete nextEntry.enabled;
    else nextEntry.enabled = false;
    const next = current.slice();
    next[index] = nextEntry;
    return next;
  });
  process.stdout.write(`${enabled ? "enabled" : "disabled"} ${mode} (${file})\n`);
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
  case "enable":
    cmdSetEnabled(rest, true);
    break;
  case "disable":
    cmdSetEnabled(rest, false);
    break;
  default:
    usageError(`未知子命令 ${command}`);
}
