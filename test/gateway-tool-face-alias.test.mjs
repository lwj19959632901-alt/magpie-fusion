// gateway/coordinator.mjs tool-face alias test: gateway-internal fusion tools
// must be excluded from the Lead/Worker faces under BOTH names a client can send —
// the bare tool name and the MCP alias (mcp__<server>__<name>). An exact-name
// check alone leaks an aliased fusion tool into the
// faces and shadows the gateway's own delegation flow (E17 v4 §i). Also covers
// the pair ceilings (leadTools §j / workerTools §k): they only REMOVE client
// tools — writes stay out of the Lead face, and fusion internals stay out of
// both whatever the ceiling lists.
import test from "node:test";
import assert from "node:assert/strict";

import {
  VERIFICATION_TOOL_DEFINITION,
  isGatewayInternalTool,
  isShellTool,
  isWriteTool,
  leadToolsFor,
  verifierFace,
  verifierToolsFor,
  workerToolsFor,
} from "../gateway/coordinator.mjs";

const MIXED_TOOLS = [
  { name: "fusion_delegate", description: "bare internal name", input_schema: { type: "object", properties: {} } },
  {
    name: "mcp__plugin_other-host_fusion__fusion_delegate",
    description: "the MCP alias of the same tool",
    input_schema: { type: "object", properties: {} },
  },
  { name: "mcp__x__fusion_finish_direct", description: "aliased internal tool", input_schema: { type: "object", properties: {} } },
  { name: "mcp__x__other_tool", description: "an unrelated MCP tool", input_schema: { type: "object", properties: {} } },
  { name: "fusion_delegate_v2", description: "near-miss, not an internal name", input_schema: { type: "object", properties: {} } },
  { name: "Read", description: "read a file", input_schema: { type: "object", properties: {} } },
  { name: "Edit", description: "edit a file", input_schema: { type: "object", properties: {} } },
  { name: "Bash", description: "run a command", input_schema: { type: "object", properties: {} } },
];

test("isGatewayInternalTool: exact names and mcp__<server>__<name> aliases only", () => {
  for (const name of [
    "fusion_delegate",
    "fusion_finish_direct",
    "mcp__plugin_other-host_fusion__fusion_delegate",
    "mcp__x__fusion_finish_direct",
    "mcp__x__fusion_read_state",
  ]) {
    assert.equal(isGatewayInternalTool(name), true, `${name} should be gateway-internal`);
  }
  for (const name of ["mcp__x__other_tool", "fusion_delegate_v2", "Read", "mcp__x__", "", null, undefined]) {
    assert.equal(isGatewayInternalTool(name), false, `${String(name)} should not be gateway-internal`);
  }
});

test("leadToolsFor: MCP-aliased fusion tools never reach the Lead face", () => {
  const names = leadToolsFor(MIXED_TOOLS).map((tool) => tool.name);
  // Only the unrelated MCP tool, the near-miss and the read tool survive.
  assert.deepEqual(names, ["mcp__x__other_tool", "fusion_delegate_v2", "Read"]);
  for (const forbidden of [
    "fusion_delegate",
    "mcp__plugin_other-host_fusion__fusion_delegate",
    "mcp__x__fusion_finish_direct",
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
  // An empty ceiling hides the whole client face (the five fusion tools are
  // appended by driveLead, outside this helper).
  assert.deepEqual(leadToolsFor(CLIENT, []).map((tool) => tool.name), []);
  // The ceiling only removes: naming a write tool cannot re-admit it, nor can
  // naming a bare/aliased fusion tool re-admit those.
  assert.deepEqual(leadToolsFor(CLIENT, ["Bash"]).map((tool) => tool.name), []);
  const INTERNAL = [
    { name: "fusion_delegate", input_schema: { type: "object", properties: {} } },
    { name: "mcp__plugin_other-host_fusion__fusion_delegate", input_schema: { type: "object", properties: {} } },
  ];
  assert.deepEqual(
    leadToolsFor(INTERNAL, ["fusion_delegate", "mcp__plugin_other-host_fusion__fusion_delegate"]).map((tool) => tool.name),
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
  // No ceiling keeps the whole client face (still minus fusion internals).
  assert.deepEqual(workerToolsFor(CLIENT, null).map((tool) => tool.name), [
    "Read",
    "Edit",
    "Bash",
    "LocalToolSearch",
    "mcp__x__other_tool",
  ]);
  // An empty ceiling hides the client face; naming a fusion internal (bare or
  // aliased) cannot re-admit it.
  assert.deepEqual(workerToolsFor(CLIENT, []).map((tool) => tool.name), []);
  const INTERNAL = [
    { name: "fusion_submit_result", input_schema: { type: "object", properties: {} } },
    { name: "mcp__x__fusion_read_state", input_schema: { type: "object", properties: {} } },
  ];
  assert.deepEqual(
    workerToolsFor(INTERNAL, ["fusion_submit_result", "mcp__x__fusion_read_state"]).map((tool) => tool.name),
    [],
  );
});

test("workerToolsFor: MCP-aliased fusion tools never reach the Worker face (configured=null)", () => {
  const names = workerToolsFor(MIXED_TOOLS, null).map((tool) => tool.name);
  // The Worker keeps writes (only the Lead is write-blind) minus internal names.
  assert.deepEqual(names, ["mcp__x__other_tool", "fusion_delegate_v2", "Read", "Edit", "Bash"]);
  for (const forbidden of [
    "fusion_delegate",
    "mcp__plugin_other-host_fusion__fusion_delegate",
    "mcp__x__fusion_finish_direct",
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
    "mcp__x__bash",
    "mcp__x__shell",
  ]) {
    assert.equal(isShellTool(name), true, `${name} should classify as a shell tool`);
  }
  for (const name of ["Edit", "Write", "MultiEdit", "apply_patch", "create_file", "Read", "Grep", "Glob", "WebFetch", "fusion_delegate", "BashTool", "", null]) {
    assert.equal(isShellTool(name), false, `${String(name)} should not classify as a shell tool`);
  }
  // isWriteTool keeps its historical union (file writes OR shell tools).
  for (const name of ["Edit", "Write", "apply_patch", "Bash", "run_command", "mcp__x__bash"]) {
    assert.equal(isWriteTool(name), true, `${name} should stay a write tool`);
  }
  for (const name of ["Read", "Grep", "BashTool"]) {
    assert.equal(isWriteTool(name), false, `${name} should not be a write tool`);
  }
});

test("verification submit tool is gateway-internal (bare + MCP alias) and excluded from Lead/Worker faces", () => {
  for (const name of [
    "fusion_submit_verification",
    "mcp__plugin_other-host_fusion__fusion_submit_verification",
    "mcp__x__fusion_submit_verification",
  ]) {
    assert.equal(isGatewayInternalTool(name), true, `${name} should be gateway-internal`);
  }
  const CLIENT = [
    { name: "Bash", description: "run", input_schema: { type: "object", properties: {} } },
    { name: "fusion_submit_verification", description: "bare internal", input_schema: { type: "object", properties: {} } },
    {
      name: "mcp__x__fusion_submit_verification",
      description: "aliased internal",
      input_schema: { type: "object", properties: {} },
    },
    { name: "Read", description: "read", input_schema: { type: "object", properties: {} } },
  ];
  assert.deepEqual(leadToolsFor(CLIENT).map((tool) => tool.name), ["Read"]);
  assert.deepEqual(workerToolsFor(CLIENT, null).map((tool) => tool.name), ["Bash", "Read"]);
  // A ceiling naming the internal tool cannot re-admit it.
  assert.deepEqual(
    leadToolsFor(CLIENT, ["fusion_submit_verification", "mcp__x__fusion_submit_verification", "Read"]).map((tool) => tool.name),
    ["Read"],
  );
  assert.deepEqual(
    workerToolsFor(CLIENT, ["fusion_submit_verification", "mcp__x__fusion_submit_verification", "Bash"]).map((tool) => tool.name),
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
  ];
  assert.deepEqual(verifierToolsFor(CLIENT).map((tool) => tool.name), ["Bash", "run_command", "mcp__x__shell"]);
  assert.deepEqual(verifierToolsFor(CLIENT, ["Read", "Bash"]).map((tool) => tool.name), ["Bash"]);
  assert.deepEqual(verifierToolsFor(CLIENT, ["Read", "Edit", "Write"]).map((tool) => tool.name), []);
  assert.deepEqual(verifierToolsFor(CLIENT, []).map((tool) => tool.name), []);
  // Cloned tools keep description/input_schema shape.
  const [bash] = verifierToolsFor(CLIENT, ["Bash"]);
  assert.equal(bash.description, "run bash");
  assert.deepEqual(bash.input_schema, { type: "object", properties: {} });
});

test("verifierFace: shell tools + fusion_submit_verification + read_state only (no read/write/edit)", () => {
  const shell = [{ name: "Bash", description: "run", input_schema: { type: "object", properties: {} } }];
  const face = verifierFace(shell);
  assert.deepEqual(face.map((tool) => tool.name), ["Bash", "fusion_submit_verification", "fusion_read_state"]);
  assert.equal(face[1], VERIFICATION_TOOL_DEFINITION);
  for (const forbidden of ["Read", "Edit", "Write", "Grep", "Glob"]) {
    assert.equal(face.some((tool) => tool.name === forbidden), false, `${forbidden} must not reach the verifier`);
  }
  const schema = VERIFICATION_TOOL_DEFINITION.input_schema;
  assert.equal(schema.type, "object");
  assert.ok(schema.properties.summary);
  assert.equal(schema.properties.checks.type, "array");
  assert.deepEqual(schema.properties.checks.items.properties.status.enum, ["passed", "failed", "error", "skipped"]);
  assert.equal(face[2].name, "fusion_read_state");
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
