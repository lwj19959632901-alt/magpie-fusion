// Behavioural matrix for the Weave mode panel's three fixed cards: visibility
// per state, the derived chip states and transitions, validation and field
// errors, the hot-file error path, the migration banner, churn isolation and
// the focus rules. Runs panel.js against the fake DOM (fake-dom.mjs).
//
// Run with: node --test test/*.test.mjs (from gateway/plugin).
import test from "node:test";
import assert from "node:assert/strict";

import {
  runPanel,
  settle,
  walk,
  plainClone,
  deferred,
  click,
  fire,
  chipStateOf,
  chipTextOf,
  CATALOG,
  LEAD,
  WORKER,
} from "./fake-dom.mjs";

const MODES = ["fusion", "swarm", "advisor"];
const REV = "a".repeat(64);
const jsonResponse = (status, data) => ({ ok: status >= 200 && status < 300, status, json: async () => data });
const controlState = (pairs, extra = {}) => ({ ok: true, mode: "hot", hot: true, revision: REV, pairs, ...extra });
const FUSION_PAIR = { id: "fusion", name: "手工名", lead: LEAD, worker: WORKER };
const ADVISOR_OFF = { id: "advisor", workflow: "advisor", name: "Advisor · kimi-k3", lead: "dumate/kimi-k3", worker: "dumate/kimi-k3", enabled: false };

/** A control page whose POSTs are captured and echoed back as the new state. */
function controlRun(pairs, { fetchImpl, ...rest } = {}) {
  const posted = [];
  const run = runPanel({
    controlPage: true,
    models: CATALOG,
    ...rest,
    fetchImpl: fetchImpl ?? (async (path, init) => {
      if (path === "./state") return jsonResponse(200, controlState(plainClone(pairs)));
      if (path === "./pairs") {
        posted.push(JSON.parse(init.body));
        return jsonResponse(200, { revision: "b".repeat(64), pairs: posted.at(-1).pairs, requiresModelRefresh: true });
      }
      throw new Error(`unexpected ${path}`);
    }),
  });
  return { ...run, posted };
}

const pick = async (nodes, mode, role, value) => {
  const control = nodes.get(`${role}-${mode}`);
  control.value = value;
  fire(nodes, mode, "change", control);
  await settle();
};

// ---- visibility per state ---------------------------------------------------------

test("cards: visible in loading, ready, dead-token and hot-error; hidden only for foreign", async () => {
  // loading (state held pending)
  const gate = deferred();
  const loading = runPanel({
    controlPage: true,
    fetchImpl: async () => {
      await gate.promise;
      return jsonResponse(200, controlState([]));
    },
  });
  await settle(4);
  for (const mode of MODES) {
    assert.equal(loading.nodes.get(`mode-${mode}`).hidden, false);
    assert.equal(loading.nodes.get("modes").hidden, false);
  }
  gate.resolve();

  // ready
  const ready = controlRun([plainClone(FUSION_PAIR)]);
  await settle();
  for (const mode of MODES) assert.equal(ready.nodes.get(`mode-${mode}`).hidden, false);

  // dead token
  const dead = runPanel({
    controlPage: true,
    fetchImpl: async () => jsonResponse(401, { ok: false, error: "invalid or missing Fusion token" }),
  });
  await settle();
  for (const mode of MODES) assert.equal(dead.nodes.get(`mode-${mode}`).hidden, false, "dead token: sections stay visible");

  // hot-file error
  const hot = runPanel({
    controlPage: true,
    fetchImpl: async (path) => {
      if (path === "./state") return jsonResponse(200, controlState([], { error: "hot pairs 读取失败" }));
      throw new Error(`unexpected ${path}`);
    },
  });
  await settle();
  for (const mode of MODES) assert.equal(hot.nodes.get(`mode-${mode}`).hidden, false, "hot error: sections stay visible");

  // foreign: the only state that hides the sections
  const foreign = runPanel({ provider: { id: "dumate", name: "DuMate" }, models: CATALOG });
  await settle();
  assert.equal(foreign.nodes.get("modes").hidden, true);
  assert.equal(foreign.nodes.get("foot").hidden, true);
});

test("the call id is weave/<mode> in every state, never editable, and pair ids never render", async () => {
  const { nodes, root } = controlRun([{ id: "auto", name: "旧组合", lead: LEAD, worker: WORKER }]);
  await settle();
  for (const mode of MODES) {
    const callid = nodes.get(`callid-${mode}`);
    assert.equal(callid.textContent, `weave/${mode}`);
    assert.equal(callid.tagName, "CODE");
    const row = callid.parentNode;
    assert.equal(walk(row, (n) => n.tagName === "INPUT" || n.tagName === "SELECT").length, 0, "the call id row has no editable control besides 复制");
  }
  // A pairs.json with legacy ids maps to no slot: nothing renders "auto".
  assert.equal(walk(root, (n) => n.textContent === "auto" || n.textContent === "旧组合").length, 0);
  for (const mode of MODES) assert.equal(chipStateOf(nodes, mode), "unconfigured");
});

test("the 未注册 tag follows the SAVED state, not the draft", async () => {
  const { nodes } = controlRun([plainClone(FUSION_PAIR)]);
  await settle();
  assert.equal(nodes.get("tag-fusion").hidden, true, "registered: no tag");

  // Draft 保存后停用: the saved state is still registered — no tag yet.
  click(nodes.get("switch-fusion"));
  await settle();
  assert.equal(chipStateOf(nodes, "fusion"), "draft");
  assert.equal(nodes.get("tag-fusion").hidden, true, "the tag still follows the saved state");

  // A fresh draft on an unconfigured card: not registered either way — tag.
  await pick(nodes, "swarm", "lead", "glm/glm-5.3");
  assert.equal(chipStateOf(nodes, "swarm"), "draft");
  assert.equal(nodes.get("tag-swarm").hidden, false, "未注册 follows the (absent) saved state");
});

// ---- state transitions --------------------------------------------------------------

test("未配置 -> pick Lead -> 草稿(保存后启用) -> save -> 已保存 with rail and no tag", async () => {
  const { nodes, posted } = controlRun([]);
  await settle();
  assert.equal(chipStateOf(nodes, "swarm"), "unconfigured");
  assert.equal(nodes.get("switch-swarm").getAttribute("aria-checked"), "false");

  await pick(nodes, "swarm", "lead", "glm/glm-5.3");
  assert.equal(chipStateOf(nodes, "swarm"), "draft");
  assert.equal(nodes.get("switch-swarm").getAttribute("aria-checked"), "true", "picking a Lead turns the switch on");
  assert.equal(nodes.get("chip-note-swarm").textContent, "保存后启用");
  assert.equal(nodes.get("chip-note-swarm").hidden, false);

  click(nodes.get("save"));
  await settle();
  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0].pairs.map((pair) => pair.id), ["swarm"]);
  assert.equal(chipStateOf(nodes, "swarm"), "saved");
  assert.equal(nodes.get("mode-swarm").dataset.rail, "1", "the accent rail is on");
  assert.equal(nodes.get("tag-swarm").hidden, true, "registered now: no 未注册");
  assert.equal(nodes.get("chip-note-swarm").hidden, true);
});

test("已保存 -> switch off -> 草稿(保存后停用) -> save -> 停用 with tag and editable values", async () => {
  const { nodes, posted } = controlRun([plainClone(FUSION_PAIR)]);
  await settle();
  click(nodes.get("switch-fusion"));
  await settle();
  assert.equal(chipStateOf(nodes, "fusion"), "draft");
  assert.equal(nodes.get("chip-note-fusion").textContent, "保存后停用");
  assert.equal(nodes.get("switch-fusion").getAttribute("aria-checked"), "false");

  click(nodes.get("save"));
  await settle();
  assert.equal(posted[0].pairs[0].enabled, false, "enabled:false is sent for the disabled mode");
  assert.equal(chipStateOf(nodes, "fusion"), "disabled");
  assert.equal(nodes.get("tag-fusion").hidden, false, "停用 means unregistered: 未注册");
  assert.equal(nodes.get("mode-fusion").dataset.rail, "0", "no rail on a disabled card");
  assert.equal(nodes.get("lead-fusion").disabled, false, "a disabled card's values stay editable");
  assert.equal(nodes.get("lead-fusion").value, LEAD);
  assert.equal(nodes.get("worker-fusion").value, WORKER);
});

test("停用 -> 清空此模式 -> 草稿(保存后清空) -> save -> 未配置", async () => {
  const { nodes, posted } = controlRun([plainClone(ADVISOR_OFF)]);
  await settle();
  assert.equal(chipStateOf(nodes, "advisor"), "disabled");
  assert.equal(nodes.get("tag-advisor").hidden, false);

  click(nodes.get("clear-advisor"));
  await settle();
  assert.equal(nodes.get("status").textContent, "已清空 Advisor（保存后生效）");
  assert.equal(chipStateOf(nodes, "advisor"), "draft");
  assert.equal(nodes.get("chip-note-advisor").textContent, "保存后清空");

  click(nodes.get("save"));
  await settle();
  assert.deepEqual(posted[0].pairs, [], "the cleared mode drops out of the payload");
  assert.equal(chipStateOf(nodes, "advisor"), "unconfigured");
  assert.equal(nodes.get("lead-advisor").value, "", "the fields reset to the placeholder");
});

test("enabled without Lead -> save -> 错误 on that card only; picking a Lead clears it live", async () => {
  const { nodes, posted, activeElement } = controlRun([plainClone(FUSION_PAIR)]);
  await settle();
  click(nodes.get("switch-swarm")); // enable swarm with no 协调者
  await settle();
  assert.equal(chipStateOf(nodes, "swarm"), "draft");

  click(nodes.get("save"));
  await settle();
  assert.equal(posted.length, 0, "validation blocks the POST");
  assert.equal(chipStateOf(nodes, "swarm"), "error");
  assert.equal(nodes.get("chip-note-swarm").textContent, "1 处需修正");
  assert.equal(chipStateOf(nodes, "fusion"), "saved", "only the offending card turns 错误");
  assert.equal(chipStateOf(nodes, "advisor"), "unconfigured");
  const err = nodes.get("err-lead-swarm");
  assert.equal(err.hidden, false);
  assert.equal(err.textContent, "× 请选择协调者");
  assert.equal(err.getAttribute("role"), null, "no role=alert on field errors (one status summary at save)");
  const lead = nodes.get("lead-swarm");
  assert.equal(lead.getAttribute("aria-invalid"), "true");
  assert.equal(lead.getAttribute("aria-describedby"), "err-lead-swarm");
  assert.equal(nodes.get("status").textContent, "还有 1 处需要修正，已定位到第一处。");
  assert.equal(activeElement(), lead, "failed validation focuses the first invalid control");

  await pick(nodes, "swarm", "lead", "glm/glm-5.3");
  assert.equal(chipStateOf(nodes, "swarm"), "draft", "fixing the field clears the error live");
  assert.equal(err.hidden, true);
  assert.equal(lead.getAttribute("aria-invalid"), null);
  assert.equal(lead.getAttribute("aria-describedby"), null);

  click(nodes.get("save"));
  await settle();
  assert.equal(posted.length, 1, "the save goes through once fixed");
});

test("loading: 加载中 chips, dead controls, live copy, aria-disabled save", async () => {
  const gate = deferred();
  const { nodes } = runPanel({
    controlPage: true,
    fetchImpl: async () => {
      await gate.promise;
      return jsonResponse(200, controlState([]));
    },
  });
  await settle(4);
  for (const mode of MODES) {
    assert.equal(chipStateOf(nodes, mode), "loading");
    assert.equal(chipTextOf(nodes, mode), "加载中");
    assert.equal(nodes.get(`switch-${mode}`).disabled, true);
    assert.equal(nodes.get(`lead-${mode}`).disabled, true);
    assert.equal(nodes.get(`worker-${mode}`).disabled, true);
    assert.equal(nodes.get(`clear-${mode}`).disabled, true);
    assert.equal(nodes.get(`copy-${mode}`).disabled, false, "复制 works while loading");
  }
  assert.equal(nodes.get("save").getAttribute("aria-disabled"), "true");
  assert.equal(nodes.get("status").textContent, "正在读取 Weave 模式与模型清单…");
  gate.resolve();
});

test("the dirty line names the edited modes; only the edited card turns 草稿", async () => {
  const { nodes } = controlRun([plainClone(FUSION_PAIR)]);
  await settle();
  assert.equal(nodes.get("dirty").className, "dirty");

  await pick(nodes, "swarm", "lead", "glm/glm-5.3");
  assert.equal(nodes.get("dirty").className, "dirty on");
  assert.equal(nodes.get("dirty-modes").textContent, "Swarm");
  assert.equal(chipStateOf(nodes, "fusion"), "saved", "an untouched card stays 已保存");
  assert.equal(chipStateOf(nodes, "advisor"), "unconfigured");
  assert.equal(nodes.get("discard").hidden, false);

  await pick(nodes, "advisor", "lead", "dumate/kimi-k3");
  assert.equal(nodes.get("dirty-modes").textContent, "Swarm、Advisor");
  assert.equal(chipStateOf(nodes, "fusion"), "saved");

  click(nodes.get("save"));
  await settle();
  assert.equal(nodes.get("dirty").className, "dirty", "a clean panel hides the line");
  assert.equal(nodes.get("discard").hidden, true);
});

// ---- dead token / hot-file error --------------------------------------------------------

test("dead token: a 401 on the discard refetch freezes everything with drafts visible", async () => {
  let stateReads = 0;
  const { nodes } = runPanel({
    controlPage: true,
    models: CATALOG,
    fetchImpl: async (path) => {
      if (path === "./state") {
        stateReads += 1;
        if (stateReads === 1) return jsonResponse(200, controlState([plainClone(FUSION_PAIR)]));
        return jsonResponse(401, { ok: false, error: "invalid or missing Fusion token" });
      }
      throw new Error(`unexpected ${path}`);
    },
  });
  await settle();
  await pick(nodes, "fusion", "worker", "glm/glm-5.3");
  click(nodes.get("discard"));
  await settle();
  click(nodes.get("confirm-discard"));
  await settle();
  assert.equal(nodes.get("banner-text").textContent, "控制令牌已失效，本页不能再保存；未保存的更改会丢失。");
  assert.equal(nodes.get("actions").hidden, true, "Save and 放弃 hidden");
  assert.equal(nodes.get("worker-fusion").value, "glm/glm-5.3", "the draft stays visible");
  assert.equal(nodes.get("worker-fusion").disabled, true);
  assert.equal(nodes.get("switch-fusion").disabled, true);
  assert.equal(nodes.get("copy-fusion").disabled, false, "复制 still works");
});

test("hot-file error: banner + 不可用 chips; 重新读取 refetches state AND models.js", async () => {
  let broken = true;
  const scriptLoads = [];
  const { nodes, calls, scripts, activeElement } = runPanel({
    controlPage: true,
    models: CATALOG, // a cached catalog exists before 重新读取
    scriptLoader: (child, sandbox) => {
      scriptLoads.push(child.src);
      sandbox.MAGPIE_FUSION_MODELS = CATALOG;
      child.onload();
    },
    fetchImpl: async (path) => {
      if (path === "./state") {
        if (broken) return jsonResponse(200, controlState([], { error: "hot pairs 读取失败" }));
        return jsonResponse(200, controlState([plainClone(FUSION_PAIR)]));
      }
      throw new Error(`unexpected ${path}`);
    },
  });
  await settle();
  assert.equal(nodes.get("banner").hidden, false);
  assert.equal(nodes.get("banner-text").textContent, "无法读取 Weave 的 pairs.json（hot pairs 读取失败），本页暂不能保存。修好文件后点「重新读取」。");
  assert.equal(nodes.get("banner-action").textContent, "重新读取");
  assert.equal(nodes.get("reopen").hidden, false);
  for (const mode of MODES) {
    assert.equal(chipStateOf(nodes, mode), "unavailable");
    assert.equal(nodes.get(`lead-${mode}`).disabled, true);
    assert.equal(nodes.get(`lead-${mode}`).value, "", "empty while the file is broken");
  }
  assert.equal(nodes.get("foot").hidden, true, "the footer is hidden");
  assert.equal(scripts.filter((s) => String(s.src).includes("models.js")).length, 0, "the cached catalog needed no script");

  broken = false;
  const stateCalls = calls.fetch.filter((f) => f.path === "./state").length;
  click(nodes.get("banner-action"));
  await settle();
  assert.ok(scriptLoads.some((src) => String(src).includes("./ui/models.js")), "重新读取 refetches models.js even with a cached catalog");
  assert.ok(calls.fetch.filter((f) => f.path === "./state").length > stateCalls, "重新读取 refetches ./state");
  assert.equal(nodes.get("banner").hidden, true);
  assert.equal(chipStateOf(nodes, "fusion"), "saved");
  assert.equal(nodes.get("foot").hidden, false);
  assert.equal(activeElement(), nodes.get("switch-fusion"));
});

// ---- focus rules ---------------------------------------------------------------------------

test("focus: initial load never moves focus; a successful save keeps focus on 保存", async () => {
  const { nodes, activeElement, body } = controlRun([plainClone(FUSION_PAIR)]);
  await settle();
  assert.equal(activeElement(), body, "nothing grabs focus on load");

  await pick(nodes, "fusion", "worker", "glm/glm-5.3");
  nodes.get("save").focus();
  click(nodes.get("save"));
  await settle();
  assert.equal(activeElement(), nodes.get("save"), "focus stays on 保存 after a successful save");
  assert.equal(nodes.get("save").disabled, false, "保存 is never disabled");
});

test("focus: the save button is never disabled mid-flight (aria-disabled/aria-busy only)", async () => {
  const gate = deferred();
  const { nodes } = runPanel({
    controlPage: true,
    models: CATALOG,
    fetchImpl: async (path, init) => {
      if (path === "./state") return jsonResponse(200, controlState([plainClone(FUSION_PAIR)]));
      if (path === "./pairs") {
        await gate.promise;
        return jsonResponse(200, { revision: "b".repeat(64), pairs: JSON.parse(init.body).pairs, requiresModelRefresh: true });
      }
      throw new Error(`unexpected ${path}`);
    },
  });
  await settle();
  await pick(nodes, "fusion", "worker", "glm/glm-5.3");
  nodes.get("save").focus();
  click(nodes.get("save"));
  await settle(4);
  assert.equal(nodes.get("save").disabled, false, "the button stays enabled-attribute during the POST");
  assert.equal(nodes.get("save").getAttribute("aria-busy"), "true");
  assert.equal(nodes.get("save").getAttribute("aria-disabled"), "true");
  gate.resolve();
  await settle();
  assert.equal(nodes.get("save").getAttribute("aria-busy"), null);
});

// ---- a11y names --------------------------------------------------------------------------------

test("a11y: switch names, copy names and section labelling", async () => {
  const { nodes } = controlRun([plainClone(FUSION_PAIR)]);
  await settle();
  const names = { fusion: "Fusion", swarm: "Swarm", advisor: "Advisor" };
  for (const mode of MODES) {
    assert.equal(nodes.get(`switch-${mode}`).getAttribute("aria-label"), `启用 ${names[mode]}`);
    assert.equal(nodes.get(`switch-${mode}`).getAttribute("role"), "switch");
    assert.match(nodes.get(`copy-${mode}`).getAttribute("aria-label"), /复制调用 id weave\//);
    assert.equal(nodes.get(`mode-${mode}`).getAttribute("aria-labelledby"), `mode-name-${mode}`);
  }
});

// ---- churn isolation -----------------------------------------------------------------------------

function sectionSignature(section) {
  return walk(section, () => true)
    .map((n) => [n.id, n.className, n.textContent, n.value, n.disabled, n.hidden].join("|"))
    .join("\n");
}

test("churn: a keystroke in a text-fallback Lead touches only that card", async () => {
  const { nodes } = runPanel({
    controlPage: true,
    fetchImpl: async (path, init) => {
      if (path === "./state") return jsonResponse(200, controlState([plainClone(FUSION_PAIR)]));
      if (path === "./pairs") return jsonResponse(200, { revision: "b".repeat(64), pairs: JSON.parse(init.body).pairs, requiresModelRefresh: true });
      throw new Error(`unexpected ${path}`);
    },
    // no models: text fallback
  });
  await settle();
  assert.equal(nodes.get("lead-swarm").tagName, "INPUT");
  const fusionBefore = sectionSignature(nodes.get("mode-fusion"));
  const advisorBefore = sectionSignature(nodes.get("mode-advisor"));
  const fusionLead = nodes.get("lead-fusion");
  const statusBefore = nodes.get("status").textContent;

  const lead = nodes.get("lead-swarm");
  lead.value = "glm/glm-5.3";
  fire(nodes, "swarm", "input", lead);
  await settle();

  assert.equal(sectionSignature(nodes.get("mode-fusion")), fusionBefore, "fusion is untouched");
  assert.equal(sectionSignature(nodes.get("mode-advisor")), advisorBefore, "advisor is untouched");
  assert.equal(nodes.get("lead-fusion"), fusionLead, "no rebuild of another card's controls");
  assert.equal(nodes.get("status").textContent, statusBefore, "the status line is not touched");
  assert.equal(chipStateOf(nodes, "swarm"), "draft");
});

// ---- migration banner -----------------------------------------------------------------------------

test("the one-time migration banner lists retired call ids", async () => {
  const { nodes } = controlRun([], {
    fetchImpl: async (path, init) => {
      if (path === "./state") {
        return jsonResponse(200, controlState([], {
          migration: { pending: true, dropped: [{ id: "auto", workflow: "fusion", lead: LEAD }], renamed: [{ from: "k3pro", to: "swarm" }] },
        }));
      }
      if (path === "./pairs") return jsonResponse(200, { revision: "b".repeat(64), pairs: JSON.parse(init.body).pairs, requiresModelRefresh: true });
      throw new Error(`unexpected ${path}`);
    },
  });
  await settle();
  assert.equal(nodes.get("banner").hidden, false);
  assert.equal(nodes.get("banner").dataset.kind, "info");
  assert.equal(
    nodes.get("banner-text").textContent,
    "旧调用 id weave/auto、weave/k3pro 已不再可用，请在 Agent 里改用 weave/fusion、weave/swarm、weave/advisor。",
  );
  assert.equal(nodes.get("banner-action").hidden, true, "the info banner has no action");

  // A later save does not retrigger or duplicate it.
  await pick(nodes, "swarm", "lead", "glm/glm-5.3");
  click(nodes.get("save"));
  await settle();
  assert.match(nodes.get("banner-text").textContent, /^旧调用 id weave\/auto、weave\/k3pro /);
});

// ---- workflow options ------------------------------------------------------------------------------

test("advisor: 每 N 步 stays visible but disabled unless 定期, and 按需 omits it from the payload", async () => {
  const proactive = { ...plainClone(ADVISOR_OFF), enabled: true, workflowOptions: { mode: "proactive", reviewEverySteps: 10 } };
  const { nodes, posted } = controlRun([proactive]);
  await settle();
  assert.equal(nodes.get("opt-advisor-reviewEverySteps").disabled, false, "定期: the interval is editable");
  assert.equal(nodes.get("opt-advisor-reviewEverySteps").value, "10");

  const mode = nodes.get("opt-advisor-mode");
  mode.value = "on_demand";
  fire(nodes, "advisor", "change", mode);
  await settle();
  assert.equal(nodes.get("opt-advisor-reviewEverySteps").disabled, true, "按需: the interval is disabled");
  assert.equal(nodes.get("opt-advisor-reviewEverySteps").hidden, false, "...but stays visible");
  assert.equal(nodes.get("opts-values-advisor").textContent, "按需咨询");

  click(nodes.get("save"));
  await settle();
  const advisor = posted[0].pairs.find((pair) => pair.id === "advisor");
  assert.deepEqual(advisor.workflowOptions, { mode: "on_demand" }, "reviewEverySteps is 定期-only");
});

test("swarm: 验证者模型 is a catalog select with （同工人）; the summary tracks the options", async () => {
  const catalog = [...CATALOG, { id: "group/opus-anywhere", provider: "group", model: "opus-anywhere", name: "Opus Anywhere", context: 0 }];
  const { nodes, posted } = controlRun([plainClone(FUSION_PAIR)], {
    fetchImpl: async (path, init) => {
      if (path === "./state") return jsonResponse(200, controlState([plainClone(FUSION_PAIR)]));
      if (path === "./pairs") {
        posted.push(JSON.parse(init.body));
        return jsonResponse(200, { revision: "b".repeat(64), pairs: posted.at(-1).pairs, requiresModelRefresh: true });
      }
      throw new Error(`unexpected ${path}`);
    },
    models: catalog,
  });
  await settle();
  const verifier = nodes.get("opt-swarm-verifierModel");
  assert.equal(verifier.tagName, "SELECT");
  assert.equal(verifier.children[0].value, "");
  assert.equal(verifier.children[0].textContent, "（同工人）");
  const groups = walk(verifier, (n) => n.tagName === "OPTGROUP");
  assert.equal(groups[0].label, "路由组", "routing groups render first");

  assert.equal(nodes.get("opts-values-swarm").textContent, "并发 3 · 验证者同工人");
  await pick(nodes, "swarm", "lead", "glm/glm-5.3");
  verifier.value = "dumate/kimi-k3";
  fire(nodes, "swarm", "change", verifier);
  await settle();
  assert.equal(nodes.get("opts-values-swarm").textContent, "并发 3 · 验证者 kimi-k3");

  const workers = nodes.get("opt-swarm-maxWorkers");
  workers.value = "4";
  fire(nodes, "swarm", "change", workers);
  await settle();
  assert.equal(nodes.get("opts-values-swarm").textContent, "并发 4 · 验证者 kimi-k3");

  click(nodes.get("save"));
  await settle();
  const swarm = posted[0].pairs.find((pair) => pair.id === "swarm");
  assert.deepEqual(swarm.workflowOptions, { maxWorkers: 4, verifierModel: "dumate/kimi-k3" });
});

test("advisor summary values: 按需咨询 by default, 定期 · 每 N 步 when proactive", async () => {
  const { nodes } = controlRun([plainClone(ADVISOR_OFF)]);
  await settle();
  assert.equal(nodes.get("opts-values-advisor").textContent, "按需咨询");
  const run2 = controlRun([{ ...plainClone(ADVISOR_OFF), workflowOptions: { mode: "proactive", reviewEverySteps: 12 } }]);
  await settle();
  assert.equal(run2.nodes.get("opts-values-advisor").textContent, "定期 · 每 12 步");
});

// ---- payload shape ------------------------------------------------------------------------------------

test("the save payload carries at most the three modes, fixed order, id === workflow", async () => {
  const { nodes, posted } = controlRun([plainClone(FUSION_PAIR)]);
  await settle();
  await pick(nodes, "swarm", "lead", "glm/glm-5.3");
  await pick(nodes, "advisor", "lead", "dumate/kimi-k3");
  click(nodes.get("save"));
  await settle();
  assert.equal(posted.length, 1);
  const ids = posted[0].pairs.map((pair) => pair.id);
  assert.deepEqual(ids, ["fusion", "swarm", "advisor"]);
  for (const pair of posted[0].pairs) {
    assert.ok(MODES.includes(pair.id), `${pair.id} is a mode id`);
    assert.equal("name" in pair, false, `${pair.id} carries no name (names are backend-computed)`);
    if (pair.id !== "fusion") assert.equal(pair.workflow, pair.id, "id === workflow");
  }
  assert.equal("enabled" in posted[0].pairs[0], false, "enabled pairs omit the flag");
});
