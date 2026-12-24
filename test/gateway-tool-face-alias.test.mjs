// gateway/tool-face.mjs tool-face alias test: gateway-internal Swarm tools
// (swarm_submit_result, swarm_read_state, swarm_submit_verification) must be
// excluded from the Lead/Worker faces under BOTH names a client can send — the
// bare tool name and the MCP alias (mcp__<server>__<name>). Also covers the
// pair ceilings (leadTools / workerTools) and the shell-only verifier face:
// the ceilings only REMOVE client tools — writes stay out of the Lead face,
// and the internal names stay out of every face whatever the ceiling lists.
import test from "node:test";
import assert from "node:assert/strict";

import {
  isGatewayInternalTool,
  isShellTool,
  isWriteTool,
  leadToolsFor,
  workerToolsFor,
} from "../gateway/tool-face.mjs";
import { verifierToolsFor } from "../gateway/swarm.mjs";

const MIXED_TOOLS = [
  { name: "swarm_submit_result", description: "bare internal name", input_schema: { type: "object", properties: {} } },
  {
    name: "mcp__plugin_other-host_swarm__swarm_submit_result",
    description: "the MCP alias of the same tool",
    input_schema: { type: "object", properties: {} },
  },
  { name: "mcp__x__swarm_read_state", description: "aliased internal tool", input_schema: { type: "object", properties: {} } },
  { name: "mcp__x__other_tool", description: "an unrelated MCP tool", input_schema: { type: "object", properties: {} } },
  { name: "swarm_submit_result_v2", description: "near-miss, not an internal name", input_schema: { type: "object", properties: {} } },
  { name: "Read", description: "read a file", input_schema: { type: "object", properties: {} } },
  { name: "Edit", description: "edit a file", input_schema: { type: "object", properties: {} } },
  { name: "Bash", description: "run a command", input_schema: { type: "object", properties: {} } },
];

test("isGatewayInternalTool: exact names and mcp__<server>__<name> aliases only", () => {
  for (const name of [
    "swarm_submit_result",
    "swarm_read_state",
    "swarm_submit_verification",
    "mcp__plugin_other-host_swarm__swarm_submit_result",
    "mcp__x__swarm_read_state",
    "mcp__x__swarm_submit_verification",
  ]) {
    assert.equal(isGatewayInternalTool(name), true, `${name} should be gateway-internal`);
  }
  for (const name of ["mcp__x__other_tool", "swarm_submit_result_v2", "Read", "mcp__x__", "", null, undefined, 42]) {
    assert.equal(isGatewayInternalTool(name), false, `${String(name)} should not be gateway-internal`);
  }
});

test("leadToolsFor: MCP-aliased Swarm internal tools never reach the Lead face", () => {
  const names = leadToolsFor(MIXED_TOOLS).map((tool) => tool.name);
  // Only the unrelated MCP tool, the near-miss and the read tool survive.
  assert.deepEqual(names, ["mcp__x__other_tool", "swarm_submit_result_v2", "Read"]);
  for (const forbidden of [
    "swarm_submit_result",
    "mcp__plugin_other-host_swarm__swarm_submit_result",
    "mcp__x__swarm_read_state",
    "Edit",
    "Bash",
  ]) {
    assert.equal(names.includes(forbidden), false, `${forbidden} must not reach the Lead`);
  }
});

test("leadToolsFor: the leadTools ceiling narrows the face and never re-admits writes or aliases", () => {
  const CLIENT = [
    { name: "Read", description: "read a file", input_schema: { type: "object", properties: {} } },
    { name: "Glob", description: "list paths", input_schema: { type: "object", properties: {} } },
    { name: "Bash", description: "run a command", input_schema: { type: "object", properties: {} } },
    { name: "mcp__x__other_tool", description: "an unrelated MCP tool", input_schema: { type: "object", properties: {} } },
  ];
  // The ceiling keeps only the listed client tool.
  assert.deepEqual(leadToolsFor(CLIENT, ["Read"]).map((tool) => tool.name), ["Read"]);
  // No ceiling keeps the historical behavior: reads + unrelated MCP tools, no writes.
  assert.deepEqual(leadToolsFor(CLIENT, null).map((tool) => tool.name), ["Read", "Glob", "mcp__x__other_tool"]);
  // An empty ceiling hides the whole client face (the Swarm internal tools are
  // appended by the coordinator, outside this helper).
  assert.deepEqual(leadToolsFor(CLIENT, []).map((tool) => tool.name), []);
  // The ceiling only removes: naming a write tool cannot re-admit it, nor can
  // naming a bare/aliased Swarm internal tool re-admit those.
  assert.deepEqual(leadToolsFor(CLIENT, ["Bash"]).map((tool) => tool.name), []);
  assert.deepEqual(leadToolsFor(CLIENT, ["Read", "Bash"]).map((tool) => tool.name), ["Read"]);
  const INTERNAL = [
    { name: "swarm_submit_result", input_schema: { type: "object", properties: {} } },
    { name: "mcp__plugin_other-host_swarm__swarm_submit_result", input_schema: { type: "object", properties: {} } },
  ];
  assert.deepEqual(
    leadToolsFor(INTERNAL, ["swarm_submit_result", "mcp__plugin_other-host_swarm__swarm_submit_result"]).map((tool) => tool.name),
    [],
  );
});

test("workerToolsFor: the workerTools ceiling intersects the face after internal names, writes kept", () => {
  const CLIENT = [
    { name: "Read", description: "read a file", input_schema: { type: "object", properties: {} } },
    { name: "Edit", description: "edit a file", input_schema: { type: "object", properties: {} } },
    { name: "Bash", description: "run a command", input_schema: { type: "object", properties: {} } },
    { name: "LocalToolSearch", description: "tool discovery", input_schema: { type: "object", properties: {} } },
    { name: "mcp__x__other_tool", description: "an unrelated MCP tool", input_schema: { type: "object", properties: {} } },
  ];
  // The pair ceiling keeps the listed tools; the Worker keeps its writes
  // (only the Lead is write-blind), so Edit/Bash survive when listed.
  assert.deepEqual(workerToolsFor(CLIENT, ["Read", "Edit", "Bash"]).map((tool) => tool.name), ["Read", "Edit", "Bash"]);
  // No ceiling keeps the whole client face (still minus Swarm internals).
  assert.deepEqual(workerToolsFor(CLIENT, null).map((tool) => tool.name), [
    "Read",
    "Edit",
    "Bash",
    "LocalToolSearch",
    "mcp__x__other_tool",
  ]);
  // An empty ceiling hides the client face; naming a Swarm internal (bare or
  // aliased) cannot re-admit it.
  assert.deepEqual(workerToolsFor(CLIENT, []).map((tool) => tool.name), []);
  const INTERNAL = [
    { name: "swarm_submit_result", input_schema: { type: "object", properties: {} } },
    { name: "mcp__x__swarm_read_state", input_schema: { type: "object", properties: {} } },
    { name: "mcp__x__swarm_submit_verification", input_schema: { type: "object", properties: {} } },
  ];
  assert.deepEqual(
    workerToolsFor(INTERNAL, ["swarm_submit_result", "mcp__x__swarm_read_state", "mcp__x__swarm_submit_verification"]).map((tool) => tool.name),
    [],
  );
});

test("workerToolsFor: MCP-aliased Swarm internal tools never reach the Worker face (configured=null)", () => {
  const names = workerToolsFor(MIXED_TOOLS, null).map((tool) => tool.name);
  // The Worker keeps writes (only the Lead is write-blind) minus internal names.
  assert.deepEqual(names, ["mcp__x__other_tool", "swarm_submit_result_v2", "Read", "Edit", "Bash"]);
  for (const forbidden of [
    "swarm_submit_result",
    "mcp__plugin_other-host_swarm__swarm_submit_result",
    "mcp__x__swarm_read_state",
  ]) {
    assert.equal(names.includes(forbidden), false, `${forbidden} must not reach the Worker`);
  }
});

test("shell classifier split: isShellTool covers shell names/aliases, never file-write or read tools", () => {
  for (const name of [
    "Bash",
    "bash",
    "powershell",
    "pwsh",
    "local_shell",
    "run_command",
    "run_shell",
    "code_execution",
    "shell_exec",
    "execute_command",
    "run_terminal_cmd",
    "RunTerminalCmd",
    "RunCommand",
    "ExecuteCommand",
    "mcp__x__bash",
    "mcp__x__shell",
    "mcp__x__run_terminal_cmd",
    "mcp__srv__RunCommand",
    "mcp__srv__execute_command",
  ]) {
    assert.equal(isShellTool(name), true, `${name} should classify as a shell tool`);
  }
  for (const name of [
    "Edit",
    "Write",
    "MultiEdit",
    "write_to_file",
    "apply_patch",
    "create_file",
    "Read",
    "Grep",
    "Glob",
    "WebFetch",
    "swarm_submit_result",
    "BashTool",
    "BashOutput",
    "my_run_terminal_cmd",
    "run_terminal_cmd_v2",
    "mcp__x__other_tool",
    "",
    null,
  ]) {
    assert.equal(isShellTool(name), false, `${String(name)} should not classify as a shell tool`);
  }
  // isWriteTool keeps its historical union (file writes OR shell tools).
  for (const name of [
    "Edit",
    "Write",
    "MultiEdit",
    "write_to_file",
    "mcp__x__write_to_file",
    "apply_patch",
    "str_replace_based_edit_tool",
    "StrReplaceBasedEditTool",
    "mcp__srv__str_replace_based_edit_tool",
    "Bash",
    "run_command",
    "execute_command",
    "run_terminal_cmd",
    "mcp__x__run_terminal_cmd",
    "RunCommand",
    "mcp__srv__execute_command",
    "mcp__srv__RunCommand",
    "mcp__x__bash",
  ]) {
    assert.equal(isWriteTool(name), true, `${name} should stay a write tool`);
  }
  for (const name of [
    "Read",
    "Grep",
    "Glob",
    "WebFetch",
    "BashTool",
    "BashOutput",
    "my_write_to_file",
    "write_to_file_v2",
    "mcp__x__my_write_to_file",
    "mcp__x__write_to_file_v2",
    "mcp__x__other_tool",
  ]) {
    assert.equal(isWriteTool(name), false, `${name} should not be a write tool`);
  }
});

test("verification submit tool is gateway-internal (bare + MCP alias) and excluded from Lead/Worker faces", () => {
  for (const name of [
    "swarm_submit_verification",
    "mcp__plugin_other-host_swarm__swarm_submit_verification",
    "mcp__x__swarm_submit_verification",
  ]) {
    assert.equal(isGatewayInternalTool(name), true, `${name} should be gateway-internal`);
  }
  const CLIENT = [
    { name: "Bash", description: "run", input_schema: { type: "object", properties: {} } },
    { name: "swarm_submit_verification", description: "bare internal", input_schema: { type: "object", properties: {} } },
    {
      name: "mcp__x__swarm_submit_verification",
      description: "aliased internal",
      input_schema: { type: "object", properties: {} },
    },
    { name: "Read", description: "read", input_schema: { type: "object", properties: {} } },
  ];
  assert.deepEqual(leadToolsFor(CLIENT).map((tool) => tool.name), ["Read"]);
  assert.deepEqual(workerToolsFor(CLIENT, null).map((tool) => tool.name), ["Bash", "Read"]);
  // A ceiling naming the internal tool cannot re-admit it.
  assert.deepEqual(
    leadToolsFor(CLIENT, ["swarm_submit_verification", "mcp__x__swarm_submit_verification", "Read"]).map((tool) => tool.name),
    ["Read"],
  );
  assert.deepEqual(
    workerToolsFor(CLIENT, ["swarm_submit_verification", "mcp__x__swarm_submit_verification", "Bash"]).map((tool) => tool.name),
    ["Bash"],
  );
});

test("verifierToolsFor: shell-only client face, intersected with workerTools ceiling, internals excluded", () => {
  const CLIENT = [
    { name: "Read", description: "read", input_schema: { type: "object", properties: {} } },
    { name: "Edit", description: "edit", input_schema: { type: "object", properties: {} } },
    { name: "Write", description: "write", input_schema: { type: "object", properties: {} } },
    { name: "Bash", description: "run bash", input_schema: { type: "object", properties: {} } },
    { name: "run_command", description: "run command", input_schema: { type: "object", properties: {} } },
    { name: "mcp__x__shell", description: "aliased shell", input_schema: { type: "object", properties: {} } },
    { name: "mcp__x__other_tool", description: "unrelated", input_schema: { type: "object", properties: {} } },
    { name: "swarm_submit_verification", description: "internal submit", input_schema: { type: "object", properties: {} } },
    { name: "mcp__x__swarm_read_state", description: "internal read state", input_schema: { type: "object", properties: {} } },
  ];
  assert.deepEqual(verifierToolsFor(CLIENT).map((tool) => tool.name), ["Bash", "run_command", "mcp__x__shell"]);
  assert.deepEqual(verifierToolsFor(CLIENT, ["Read", "Bash"]).map((tool) => tool.name), ["Bash"]);
  assert.deepEqual(verifierToolsFor(CLIENT, ["Read", "Edit", "Write"]).map((tool) => tool.name), []);
  assert.deepEqual(
    verifierToolsFor(CLIENT, ["swarm_submit_verification", "mcp__x__swarm_read_state", "mcp__x__shell"]).map((tool) => tool.name),
    ["mcp__x__shell"],
  );
  assert.deepEqual(verifierToolsFor(CLIENT, []).map((tool) => tool.name), []);
  // Cloned tools keep description/input_schema shape.
  const [bash] = verifierToolsFor(CLIENT, ["Bash"]);
  assert.equal(bash.description, "run bash");
  assert.deepEqual(bash.input_schema, { type: "object", properties: {} });
});

test("MCP file-write aliases are write tools: excluded from the Lead face, kept for workers, caught by the path gate", () => {
  // Clients expose MCP filesystem servers as mcp__<server>__<tool>; the tail
  // name is the same write verb the bare classifier already knows.
  for (const name of [
    "mcp__filesystem__write_file",
    "mcp__filesystem__edit_file",
    "mcp__x__apply_patch",
    "mcp__x__str_replace_editor",
    "mcp__x__delete_file",
    "mcp__x__create_file",
  ]) {
    assert.equal(isWriteTool(name), true, `${name} should be a write tool`);
    assert.equal(isShellTool(name), false, `${name} should not be a shell tool`);
  }
  for (const name of ["mcp__x__run_command", "mcp__x__run_shell", "mcp__x__powershell"]) {
    assert.equal(isShellTool(name), true, `${name} should classify as a shell tool`);
    assert.equal(isWriteTool(name), true, `${name} should stay a write tool`);
  }
  const CLIENT = [
    { name: "Read", description: "read", input_schema: { type: "object", properties: {} } },
    { name: "mcp__filesystem__write_file", description: "write via MCP", input_schema: { type: "object", properties: {} } },
    { name: "mcp__x__edit_file", description: "edit via MCP", input_schema: { type: "object", properties: {} } },
    { name: "mcp__x__apply_patch", description: "patch via MCP", input_schema: { type: "object", properties: {} } },
    { name: "mcp__x__other_tool", description: "unrelated MCP", input_schema: { type: "object", properties: {} } },
  ];
  // The Lead never sees an MCP file write; the Worker keeps it (its own face
  // is the path gate's responsibility).
  assert.deepEqual(leadToolsFor(CLIENT).map((tool) => tool.name), ["Read", "mcp__x__other_tool"]);
  assert.deepEqual(workerToolsFor(CLIENT, null).map((tool) => tool.name), [
    "Read",
    "mcp__filesystem__write_file",
    "mcp__x__edit_file",
    "mcp__x__apply_patch",
    "mcp__x__other_tool",
  ]);
  // The verifier face is shell-only: MCP file writes stay out, MCP shell stays in.
  const VERIFIER_CLIENT = [
    ...CLIENT,
    { name: "mcp__x__bash", description: "shell via MCP", input_schema: { type: "object", properties: {} } },
  ];
  assert.deepEqual(verifierToolsFor(VERIFIER_CLIENT).map((tool) => tool.name), ["mcp__x__bash"]);
});

test("write aliases: move/rename/copy/replace_* and snake_case variants are writes; near-misses stay non-writes", () => {
  for (const name of [
    "move_file",
    "rename_file",
    "copy_file",
    "copy",
    "replace_string_in_file",
    "multi_replace_string_in_file",
    "replace_in_file",
    "replace_file_content",
    "replace_content",
    "multi_edit",
    "notebook_edit",
    "create_directory",
    "delete_directory",
    "MoveFile",
    "ReplaceStringInFile",
    "MultiEdit",
    "NotebookEdit",
    "mcp__filesystem__move_file",
    "mcp__x__replace_string_in_file",
  ]) {
    assert.equal(isWriteTool(name), true, `${name} should be a write tool`);
  }
  for (const name of [
    "my_write_to_file",
    "write_to_file_v2",
    "my_move_file",
    "move_file_v2",
    "copycat",
    "replaceable",
    "rename_file_preview",
    "mcp__x__my_write_to_file",
    "mcp__x__write_to_file_v2",
    "mcp__x__move_file_v2",
  ]) {
    assert.equal(isWriteTool(name), false, `${name} should not be a write tool`);
  }
  const CLIENT = [
    { name: "Read", description: "read", input_schema: { type: "object", properties: {} } },
    { name: "move_file", description: "move", input_schema: { type: "object", properties: {} } },
    { name: "replace_string_in_file", description: "replace", input_schema: { type: "object", properties: {} } },
    { name: "multi_edit", description: "multi", input_schema: { type: "object", properties: {} } },
    { name: "notebook_edit", description: "notebook", input_schema: { type: "object", properties: {} } },
    { name: "copy", description: "copy", input_schema: { type: "object", properties: {} } },
  ];
  assert.deepEqual(leadToolsFor(CLIENT).map((tool) => tool.name), ["Read"]);
  assert.deepEqual(workerToolsFor(CLIENT, null).map((tool) => tool.name), [
    "Read",
    "move_file",
    "replace_string_in_file",
    "multi_edit",
    "notebook_edit",
    "copy",
  ]);
});
