// The refusal contract through providerFetch (0.23.0, native options): an
// unconfigured, disabled or unknown call id is an explicit 400 in the caller's
// dialect — never a fallback to another combo — with x-should-retry: false and
// no Retry-After, so Magpie passes it to the client without failover and
// without benching the swarm account (a 404 or a "model not found" wording
// would bench it: yetone/magpie@5674a65 internal/gateway/fallback.go:2809,2826).
// The fixture seeds the plugin through the factory `options` argument — the
// same object magpie.option() would return live (0.23: options.pairs is the
// only source of truth; there is no file lane left to break, so the 0.22
// "unavailable" refusal kind is gone with the hot file).
//
// The word-list guard at the bottom pins the reason the messages look the way
// they do: none of the dialect body variants may match any of Magpie's
// failover/bench word lists (copied verbatim from yetone/magpie@5674a65 with
// the file:line each is defined at).
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

import SwarmPlugin from "../index.mjs";
import { MODE_ERROR_CODE, PAIRS_ALL_INVALID_ERROR_CODE } from "../pairs.mjs";
import { loadPrompts } from "../../prompts.mjs";

async function makePlugin(t, pairs) {
  const plugin = await SwarmPlugin(
    {
      magpie: { log() {} },
      modelsCatalog: false,
      createEngine: () => ({ respond: async () => new Response("ok"), close() {} }),
    },
    { pairs },
  );
  t.after(() => plugin.dispose());
  const installed = await plugin.auth.loader(async () => ({ type: "api", key: "local" }));
  return { fetch: installed.fetch };
}

const DISABLED_PAIRS = [{ id: "swarm", lead: "x/b", worker: "x/w", enabled: false }];
const MISSING_PROMPTS_DIR = path.join(os.tmpdir(), "magpie-swarm-missing-prompts-fixture");

/** A plugin whose engine construction always fails (setup-failure refusals). */
async function makeSetupFailPlugin(t, createEngine) {
  const plugin = await SwarmPlugin(
    {
      magpie: { log() {} },
      modelsCatalog: false,
      createEngine,
    },
    { pairs: [{ id: "swarm", lead: "x/b", worker: "x/w" }] },
  );
  t.after(() => plugin.dispose());
  const installed = await plugin.auth.loader(async () => ({ type: "api", key: "local" }));
  return { fetch: installed.fetch };
}

/** One refusal in each dialect: { dialect -> { status, headers, body } }. */
async function refuseInAllDialects(fetch, model) {
  const out = {};
  const anthropic = await fetch("http://127.0.0.1:1/swarm/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content: "hi" }] }),
  });
  out.anthropic = { status: anthropic.status, headers: anthropic.headers, body: await anthropic.json() };

  const openai = await fetch("http://127.0.0.1:1/swarm/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-swarm-dialect": "openai" },
    body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content: "hi" }] }),
  });
  out.openai = { status: openai.status, headers: openai.headers, body: await openai.json() };

  const responses = await fetch("http://127.0.0.1:1/swarm/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, input: "hi" }),
  });
  out.responses = { status: responses.status, headers: responses.headers, body: await responses.json() };
  return out;
}

/** The contract every dialect variant must satisfy. Returns the message. */
function assertContract(refusal, label) {
  assert.equal(refusal.status, 400, label);
  assert.equal(refusal.headers.get("x-should-retry"), "false", label);
  assert.equal(refusal.headers.get("retry-after"), null, `${label}: no Retry-After`);
  const error = refusal.body.error;
  assert.equal(error.type, "invalid_request_error", label);
  assert.equal(error.code, MODE_ERROR_CODE, label);
  return error.message;
}

test("contract: an unknown id refuses in every dialect and never echoes the raw requested id", async (t) => {
  const { fetch } = await makePlugin(t, DISABLED_PAIRS);
  const rawId = "voyager-7";
  const refusals = await refuseInAllDialects(fetch, rawId);
  for (const [dialect, refusal] of Object.entries(refusals)) {
    const message = assertContract(refusal, dialect);
    assert.match(message, /没有这个调用 id 对应的组合/, dialect);
    assert.equal(message.includes(rawId), false, `${dialect}: the raw requested id is never echoed`);
    assert.equal(JSON.stringify(refusal.body).includes(rawId), false, `${dialect}: nowhere in the body either`);
  }
  assert.equal(refusals.anthropic.body.type, "error", "the Anthropic body keeps its envelope");
  assert.equal("param" in refusals.openai.body.error, false, "the OpenAI body has no param key");
  assert.equal(refusals.responses.body.error.param, null, "the Responses body carries param: null");
});

test("contract: an unconfigured mode and a disabled mode refuse in every dialect", async (t) => {
  const empty = await makePlugin(t, []);
  const unconfigured = await refuseInAllDialects(empty.fetch, "swarm");
  for (const [dialect, refusal] of Object.entries(unconfigured)) {
    const message = assertContract(refusal, dialect);
    assert.match(message, /Swarm 还没有配置任何组合/, dialect);
    assert.match(message, /已配置的调用 id：无/, dialect);
    assert.match(message, /旧 pairs\.json 与旧选项键不再读取/, dialect);
  }

  const { fetch } = await makePlugin(t, DISABLED_PAIRS);
  const disabled = await refuseInAllDialects(fetch, "swarm/b+w");
  for (const [dialect, refusal] of Object.entries(disabled)) {
    const message = assertContract(refusal, dialect);
    assert.match(message, /Swarm 组合 b\+w 已停用（调用 id swarm\/b\+w）/, dialect);
    assert.match(message, /已配置的调用 id：无/, dialect);
  }
});

test("contract: every configured row malformed refuses as all-invalid (distinct from unconfigured)", async (t) => {
  // Every option row fails validatePair (malformed lead/worker), so loadPairs
  // admits none: the refusal names the configured-but-unparseable state, NOT
  // the "not configured at all" wording, and carries its own code.
  const { fetch } = await makePlugin(t, [{ lead: "dumate/", worker: "/x" }, { lead: "swarm/auto", worker: "swarm/auto" }]);
  const refusals = await refuseInAllDialects(fetch, "swarm/anything");
  for (const [dialect, refusal] of Object.entries(refusals)) {
    assert.equal(refusal.status, 400, dialect);
    assert.equal(refusal.headers.get("x-should-retry"), "false", dialect);
    assert.equal(refusal.headers.get("retry-after"), null, `${dialect}: no Retry-After`);
    const error = refusal.body.error;
    assert.equal(error.code, PAIRS_ALL_INVALID_ERROR_CODE, dialect);
    assert.match(error.message, /已配置 2 个组合，但全部无效、无法解析/, dialect);
    assert.doesNotMatch(error.message, /Swarm 还没有配置任何组合/, dialect);
  }
  assert.equal(PAIRS_ALL_INVALID_ERROR_CODE, "swarm_pairs_all_invalid");
  assert.notEqual(PAIRS_ALL_INVALID_ERROR_CODE, MODE_ERROR_CODE);
});

test("contract: a partially malformed list still serves the valid rows (current behavior unchanged)", async (t) => {
  // One valid combo + one malformed row: the valid one is admitted, so the
  // refusal for an UNKNOWN id is the ordinary unknown-mode shape (never the
  // all-invalid one), and the configured list names the valid combo's id.
  const { fetch } = await makePlugin(t, [{ lead: "x/b", worker: "x/w" }, { lead: "dumate/", worker: "/x" }]);
  const refusals = await refuseInAllDialects(fetch, "swarm/not-the-combo");
  for (const [dialect, refusal] of Object.entries(refusals)) {
    const message = assertContract(refusal, dialect);
    assert.match(message, /没有这个调用 id 对应的组合/, dialect);
    assert.match(message, /已配置的调用 id：b\+w/, dialect);
    assert.doesNotMatch(message, /全部无效/, dialect);
  }
});

test("contract: an engine setup failure (unreadable prompts) is a 400 that never echoes the host path", async (t) => {
  const { fetch } = await makeSetupFailPlugin(t, () => {
    loadPrompts({ dir: MISSING_PROMPTS_DIR });
  });
  const refusals = await refuseInAllDialects(fetch, "swarm/b+w");
  for (const [dialect, refusal] of Object.entries(refusals)) {
    // The same retry-header contract assertContract pins for mode refusals.
    assert.equal(refusal.status, 400, dialect);
    assert.equal(refusal.headers.get("x-should-retry"), "false", dialect);
    assert.equal(refusal.headers.get("retry-after"), null, `${dialect}: no Retry-After`);
    const serialized = JSON.stringify(refusal.body);
    assert.equal(serialized.includes(MISSING_PROMPTS_DIR), false, `${dialect}: host path leaked`);
    assert.equal(serialized.includes(path.resolve(MISSING_PROMPTS_DIR)), false, `${dialect}: resolved host path leaked`);
    assert.equal(serialized.includes("open '"), false, `${dialect}: raw fs error text leaked`);
    assert.equal("details" in refusal.body.error, false, `${dialect}: details are never echoed to the client`);
    assert.match(refusal.body.error.message, /swarm-coordinator\.md/, dialect);
  }
});

test("contract: a non-prompt engine setup failure is a fixed 400 in every dialect and never echoes host paths", async (t) => {
  // Built piecewise so the synthetic fixture never reads as a real host path in scans.
  const fakePath = "C:" + "\\" + "secret-data" + "\\" + "gateway-swarm.db";
  const { fetch } = await makeSetupFailPlugin(t, () => {
    throw new Error(`secret sqlite failure at ${fakePath}`);
  });
  const refusals = await refuseInAllDialects(fetch, "swarm/b+w");
  for (const [dialect, refusal] of Object.entries(refusals)) {
    assert.equal(refusal.status, 400, dialect);
    assert.equal(refusal.headers.get("x-should-retry"), "false", dialect);
    assert.equal(refusal.headers.get("retry-after"), null, `${dialect}: no Retry-After`);
    assert.equal(refusal.body.error.message, "Swarm 引擎初始化失败，请检查主机日志（[swarm] 前缀）", dialect);
    const serialized = JSON.stringify(refusal.body);
    assert.equal(serialized.includes("secret-data"), false, `${dialect}: host path leaked`);
    assert.equal(serialized.includes("gateway-swarm.db"), false, `${dialect}: database file name leaked`);
    assert.equal(serialized.includes("secret sqlite failure"), false, `${dialect}: raw setup error leaked`);
  }
});

// ---- the Magpie word-list guard --------------------------------------------
//
// Copied verbatim from yetone/magpie@5674a65 (Go raw strings; `(?i)` becomes
// the i flag, \x{2019} becomes the literal ’). A refusal body matching any of
// these would be failed over, benched, or account-benched by the host instead
// of reaching the client as our explicit 400.
const MAGPIE_WORD_LISTS = [
  [
    "ModelUnserved",
    "internal/provider/plugins.go:1156",
    String.raw`model.{0,80}(not (supported|accessible|available|found|enabled|allowed)|unsupported|does ?n[o']t exist|may not exist or you may not have access|unknown|invalid)|agy bridge: model [a-z0-9._:/-]+ is unavailable to this agy account|can only be used with token pass models|not_found_error.{0,40}"model: |(no such|unknown|invalid|unsupported) model|model_not_found|invalid_model|has no provider supported|deployment[ _]?not[ _]?found|deployment.{0,60}does ?n[o']t exist|模型.{0,12}(不存在|不支持|无权|未开通|不认识|无法识别)|(不认识|无法识别).{0,12}模型`,
  ],
  [
    "QuotaWords",
    "internal/provider/key_lacks_model.go:26",
    String.raw`quota|insufficient|balance|credit|billing|` + String.raw`\bastron points exhausted\b` + String.raw`|out of budget|budget (exceeded|exhausted)|exceeded|rate.?limit|usage.?limit|limit.?reached|(?:hit|reached) your .*limit|limit.{0,24}resets|too many requests|overloaded|余额|额度|欠费|限流|频率|频繁|速率|套餐|用量|上限`,
  ],
  [
    "creditWords",
    "internal/gateway/routing.go:394",
    String.raw`insufficient.?(balance|credit|fund)|balance|credit|billing|payment|arrear|overdue|suspended|` + String.raw`\bastron points exhausted\b` + String.raw`|余额|欠费|充值|账户.*(不足|停)`,
  ],
  [
    "claudeOffWords",
    "internal/gateway/routing.go:1289",
    "this organization has been disabled|account is on hold and can(?:'|’|no)t use Claude|organization has disabled Claude subscription access|OAuth authentication is currently not allowed for this organization|account can(?:'|’|no)t receive (?:replies|responses) from Claude",
  ],
  [
    "refusedWords",
    "internal/gateway/fallback.go:2490",
    String.raw`unapproved channel|illegal api invocation|system prompt carries another agent's identity line`,
  ],
  [
    "shapeWords",
    "internal/gateway/fallback.go:2559",
    String.raw`failed to deserialize|unknown (item |content |input )?(type|variant|field|parameter)|does not match any of the expected tags|unknown_parameter|unrecognized (request argument|field|parameter)|extra (inputs|fields) are not permitted|additional properties are not allowed|schema exceeds the maximum (nesting )?depth|schema[^"]{0,60}\bnesting depth\b|function_declarations\[\d+\]\.parameters\b|schema specified other fields alongside any_?of|InferHub\.001001005\.400`,
  ],
  [
    "unsaidWords",
    "internal/gateway/fallback.go:2576",
    String.raw`(^|"|\\"|: )invalid request error trace_id: [0-9a-f]{16,}(\\?"|\s*$)`,
  ],
  [
    "regionWords",
    "internal/gateway/fallback.go:2649",
    String.raw`\buser location is not supported for the api use\b|unsupported_country_region_territory|country, region,? or territory not supported`,
  ],
  [
    "retiredWords",
    "internal/gateway/fallback.go:2438",
    String.raw`"ModelDeprecated"|model_deprecated|model.{0,80}(has been|was|is now|is) (deprecated|retired|discontinued|decommissioned|sunset)`,
  ],
];

test("word-list guard: no refusal body variant matches Magpie's failover/bench word lists", async (t) => {
  const disabledPlugin = await makePlugin(t, DISABLED_PAIRS);
  const emptyPlugin = await makePlugin(t, []);
  const setupPlugin = await makeSetupFailPlugin(t, () => {
    throw new Error("secret sqlite failure");
  });
  const promptPlugin = await makeSetupFailPlugin(t, () => {
    loadPrompts({ dir: MISSING_PROMPTS_DIR });
  });

  // The three body-parse 400s (unreadable body, non-JSON body, non-object
  // JSON body) fire before the model id is even read, so any plugin instance
  // serves. Each is captured as the ACTUAL body in all three dialects.
  const ANTHROPIC_URL = "http://127.0.0.1:1/swarm/v1/messages";
  const RESPONSES_URL = "http://127.0.0.1:1/swarm/v1/responses";
  const snapshot = async (res) => {
    assert.equal(res.status, 400, "body-parse/setup refusals stay 400");
    return { status: res.status, headers: res.headers, body: await res.json() };
  };
  const rawPost = (body) => ({
    anthropic: emptyPlugin.fetch(ANTHROPIC_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    }).then(snapshot),
    openai: emptyPlugin.fetch(ANTHROPIC_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "x-swarm-dialect": "openai" },
      body,
    }).then(snapshot),
    responses: emptyPlugin.fetch(RESPONSES_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    }).then(snapshot),
  });
  // An already-consumed Request body makes providerFetch's clone().text()
  // throw — the unreadable-body branch.
  const unreadablePost = async (url, headers = {}) => {
    const req = new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: "{}",
    });
    await req.text();
    return snapshot(await emptyPlugin.fetch(req));
  };
  const bodyParse = async (body) => {
    const posts = rawPost(body);
    return { anthropic: await posts.anthropic, openai: await posts.openai, responses: await posts.responses };
  };

  const variants = {
    unknown: await refuseInAllDialects(disabledPlugin.fetch, "voyager-7"),
    unconfigured: await refuseInAllDialects(emptyPlugin.fetch, "swarm"),
    disabled: await refuseInAllDialects(disabledPlugin.fetch, "swarm/b+w"),
    setupFixed: await refuseInAllDialects(setupPlugin.fetch, "swarm/b+w"),
    promptBasename: await refuseInAllDialects(promptPlugin.fetch, "swarm/b+w"),
    bodyUnreadable: {
      anthropic: await unreadablePost(ANTHROPIC_URL),
      openai: await unreadablePost(ANTHROPIC_URL, { "x-swarm-dialect": "openai" }),
      responses: await unreadablePost(RESPONSES_URL),
    },
    bodyNonJson: await bodyParse("not json"),
    bodyNonObject: await bodyParse(JSON.stringify([1, 2])),
  };

  const lists = MAGPIE_WORD_LISTS.map(([name, source, pattern]) => ({
    name,
    source,
    regex: new RegExp(pattern, "i"),
  }));
  // Sanity: the lists are real — each one matches the wording it exists for.
  assert.ok(lists.find((list) => list.name === "ModelUnserved").regex.test("model x does not exist"));
  assert.ok(lists.find((list) => list.name === "QuotaWords").regex.test("too many requests"));
  assert.ok(lists.find((list) => list.name === "creditWords").regex.test("余额不足"));
  assert.ok(lists.find((list) => list.name === "claudeOffWords").regex.test("This organization has been disabled"));
  assert.ok(lists.find((list) => list.name === "retiredWords").regex.test("model exo-free has been deprecated"));

  for (const [kind, refusals] of Object.entries(variants)) {
    for (const [dialect, refusal] of Object.entries(refusals)) {
      const haystacks = [JSON.stringify(refusal.body), refusal.body.error.message];
      for (const { name, source, regex } of lists) {
        for (const haystack of haystacks) {
          assert.equal(
            regex.test(haystack),
            false,
            `${kind}/${dialect} must not match ${name} (yetone/magpie@5674a65 ${source})`,
          );
        }
      }
    }
  }
});
