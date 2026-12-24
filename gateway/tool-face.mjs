// gateway/tool-face.mjs — the small shared tool-face layer for the Swarm
// coordinator (0.26.0 dropped Fusion and Advisor; only Swarm remains).
//
// Contents:
//   * the gateway-internal Swarm tool names (submit, read-state,
//     verification-submit) and their MCP-alias-tolerant classifier;
//   * write/shell classification and the Lead / Worker tool-face filters;
//   * the requirement-quote and check-list normalizers used by swarm_spawn.

import { swarmError } from "../src/paths.mjs";
import { READ_STATE_TOOL, SUBMIT_TOOL, VERIFICATION_SUBMIT_TOOL } from "./worker.mjs";

/** Internal tool names that must never be forwarded to the client. */
export const INTERNAL_TOOL_NAMES = Object.freeze([
  SUBMIT_TOOL,
  READ_STATE_TOOL,
  VERIFICATION_SUBMIT_TOOL,
]);

/**
 * Gateway-internal tool names: the Swarm submit, read-state and verifier
 * submission tools. MCP clients expose every MCP tool as
 * mcp__<server>__<name>, so an MCP-aliased twin is classified the same way.
 */
const GATEWAY_INTERNAL_TOOL_NAMES = INTERNAL_TOOL_NAMES;

/** The bare tool name behind an MCP alias (mcp__<server>__<tool> -> <tool>). */
function mcpToolTail(text) {
  if (!text.startsWith("mcp__")) return text;
  return text.slice(text.lastIndexOf("__") + 2);
}

export function isGatewayInternalTool(name) {
  const text = String(name ?? "").trim();
  if (!text) return false;
  if (GATEWAY_INTERNAL_TOOL_NAMES.includes(text)) return true;
  if (!text.startsWith("mcp__")) return false;
  return GATEWAY_INTERNAL_TOOL_NAMES.includes(mcpToolTail(text));
}

/** The read-only state tool definition appended to Worker / Verifier faces. */
export const READ_STATE_TOOL_DEF = Object.freeze({
  name: READ_STATE_TOOL,
  description: "只读读取当前任务状态（冻结验收清单、worker 状态/步数/验证/返工轮数/失败原因/错误摘要、验收器批次、看板进度、用量）。压缩上下文后或不确定时再读。",
  input_schema: { type: "object", properties: {} },
});

// ---------------------------------------------------------------------------
// write-tool classification
// ---------------------------------------------------------------------------

const FILE_WRITE_TOOL_PATTERNS = Object.freeze([
  /^(edit|write|multiedit|notebookedit|todowrite|str_replace_based_edit_tool|write_to_file)$/i,
  /^(strreplace|str_replace_editor|apply_patch|patch|create_file|write_file|edit_file|delete_file|delete|move|rename)$/i,
  /^(move_file|rename_file|copy_file|copy|replace_string_in_file|multi_replace_string_in_file|replace_in_file|replace_file_content|replace_content|multi_edit|notebook_edit|create_directory|delete_directory)$/i,
]);

const SHELL_TOOL_PATTERNS = Object.freeze([
  /^(bash|shell|sh|zsh|fish|pwsh|powershell|cmd|terminal|local_shell|run_command|run_shell|run_terminal_cmd|execute|exec|code_execution|execute_command)$/i,
  /(^|_)(bash|shell|exec)(_|$)/i,
]);

// CamelCase client names (RunCommand, ExecuteCommand, StrReplaceBasedEditTool)
// are also tested in snake_case against the anchored exact-name patterns, so a
// PascalCase tool is not a blind spot. The generic shell pattern above stays
// raw-only: camelizing would turn BashTool/BashOutput into Bash_Tool/Bash_Output
// and misclassify them as shells.
function nameVariants(text) {
  const snake = text.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
  return snake === text ? [text] : [text, snake];
}

export function isShellTool(name) {
  // MCP clients expose every server tool as mcp__<server>__<tool>; classify
  // the bare tail so mcp__filesystem__write_file is not a blind spot.
  const text = mcpToolTail(String(name ?? "").trim());
  if (!text) return false;
  if (SHELL_TOOL_PATTERNS[1].test(text)) return true;
  return nameVariants(text).some((candidate) => SHELL_TOOL_PATTERNS[0].test(candidate));
}

export function isWriteTool(name) {
  const text = mcpToolTail(String(name ?? "").trim());
  if (!text) return false;
  return (
    nameVariants(text).some((candidate) => FILE_WRITE_TOOL_PATTERNS.some((pattern) => pattern.test(candidate))) ||
    isShellTool(text)
  );
}

/**
 * Lead tool face: client tools minus writes minus gateway-internal names,
 * narrowed further by the optional leadTools ceiling (null = no ceiling). The
 * ceiling only ever REMOVES tools: whatever it lists, writes and the
 * gateway-internal names stay out.
 */
export function leadToolsFor(clientTools = [], configured = null) {
  const ceiling = Array.isArray(configured) ? configured : null;
  return (Array.isArray(clientTools) ? clientTools : [])
    .filter(
      (tool) =>
        tool &&
        typeof tool.name === "string" &&
        !isWriteTool(tool.name) &&
        !isGatewayInternalTool(tool.name) &&
        (!ceiling || ceiling.includes(tool.name)),
    )
    .map(cloneTool);
}

/**
 * Worker client tool face: request tools ∩ configured workerTools (null = all).
 * Gateway-internal names are excluded here; the loop gets them separately.
 */
export function workerToolsFor(clientTools = [], configured = null) {
  const ceiling = Array.isArray(configured) ? new Set(configured) : null;
  return (Array.isArray(clientTools) ? clientTools : [])
    .filter((tool) => {
      if (!tool || typeof tool.name !== "string" || !tool.name.trim()) return false;
      if (isGatewayInternalTool(tool.name)) return false;
      return !ceiling || ceiling.has(tool.name);
    })
    .map(cloneTool);
}

function cloneTool(tool) {
  return {
    name: tool.name,
    ...(tool.description === undefined ? {} : { description: tool.description }),
    ...(tool.input_schema === undefined ? {} : { input_schema: tool.input_schema }),
  };
}

// ---------------------------------------------------------------------------
// requirement quotes + check lists
// ---------------------------------------------------------------------------

export function normalizeQuote(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

/**
 * Validate the quote list: 1-20 items, each 4-600 characters, unique.
 */
export function normalizeRequirements(raw, { required = false } = {}) {
  const list = [...new Set((Array.isArray(raw) ? raw : []).map((item) => String(item ?? "").trim()).filter(Boolean))];
  if (!list.length) {
    if (!required) return [];
    throw swarmError(
      "requirements_missing",
      "requirements 需要逐字引用用户的硬性要求（1-20 条用户原话：必需行为、名字、字符串、格式、验收标准）",
    );
  }
  const bad = list.find((text) => text.length < 4 || text.length > 600);
  if (list.length > 20 || bad !== undefined) {
    throw swarmError("requirements_invalid", "requirements 必须是 1-20 条、每条 4-600 字符的引用", {
      count: list.length,
      badLength: bad === undefined ? null : bad.length,
    });
  }
  return list;
}

/** Every quote must occur verbatim (whitespace-insensitive) in the user's words. */
export function assertRequirementQuotes(requirements, texts) {
  const haystack = normalizeQuote((Array.isArray(texts) ? texts : []).join("\n"));
  const missing = (Array.isArray(requirements) ? requirements : []).filter((text) => !haystack.includes(normalizeQuote(text)));
  if (missing.length) {
    throw swarmError(
      "requirements_mismatch",
      `requirements 必须是用户原话的逐字引用；以下内容没有在用户消息中逐字出现：${JSON.stringify(missing.slice(0, 3))}。` +
        "请照抄原文（空白可以不同，其他必须一致）；你自己的解读写进 brief 或 constraints。",
      { missing: missing.slice(0, 3) },
    );
  }
  return requirements;
}

/** normalizeChecks: fill the defaults a spawner may omit. */
export function normalizeChecks(raw) {
  return (Array.isArray(raw) ? raw : [])
    .filter((check) => check && typeof check.command === "string" && check.command.trim())
    .map((check, index) => {
      const parser = check.parser ?? (check.kind === "test" ? undefined : "exit-code");
      const kind = check.kind ?? (parser && parser !== "exit-code" ? "test" : "static-check");
      return {
        id: typeof check.id === "string" && check.id.trim() ? check.id.trim() : `check-${index + 1}`,
        description: typeof check.description === "string" && check.description.trim() ? check.description.trim() : check.command,
        command: check.command,
        kind,
        parser,
        definitionPaths: Array.isArray(check.definitionPaths) ? check.definitionPaths.filter((p) => typeof p === "string") : [],
        ...(Number.isFinite(check.timeoutSeconds) ? { timeoutSeconds: check.timeoutSeconds } : {}),
      };
    });
}