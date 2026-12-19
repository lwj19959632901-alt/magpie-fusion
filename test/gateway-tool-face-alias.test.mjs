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

import { isGatewayInternalTool, leadToolsFor, workerToolsFor } from "../gateway/coordinator.mjs";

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
