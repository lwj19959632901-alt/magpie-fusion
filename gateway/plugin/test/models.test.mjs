// The Swarm panel's model catalog (gateway/plugin/models.mjs): /v1/models ->
// .generated/models.js (served like a sibling of panel.html, but under a
// dot-prefixed directory the host's pathsStamp walk skips), generated off the
// request path.
//
// Run with: node --test test/*.test.mjs (from gateway/plugin).
import test, { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import SwarmPlugin, { AUTO_MODEL } from "../index.mjs";
import {
  MODELS_FAILURE_TTL_MS,
  MODELS_GLOBAL,
  MODELS_RETRY_BACKOFF_MS,
  MODELS_RETRY_INTERVAL_MS,
  MODELS_TTL_MS,
  MODELS_URL,
  catalogFromModelsPayload,
  createModelsCatalogRefresher,
  defaultModelsFile,
  deleteLegacyGeneratedFiles,
  maxContextOf,
  outputOf,
  readModelsSnapshotFile,
  renderModelsJs,
  splitModelId,
  writeModelsFile,
} from "../models.mjs";
import { pairComboId, resolveInputModalities } from "../pairs.mjs";

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-models-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * A deterministic scheduleImpl/clearImpl pair: timers are captured, never run
 * on their own, and fireNext() drives them by hand. Keeps the self-scheduled
 * retry/periodic timers (0.22.0) out of the assertions' way.
 */
function fakeScheduler() {
  const scheduled = [];
  return {
    scheduled,
    scheduleImpl: (callback, delayMs) => {
      const entry = { callback, delayMs, cleared: false, fired: false };
      scheduled.push(entry);
      return entry;
    },
    clearImpl: (handle) => {
      if (handle) handle.cleared = true;
    },
    pending: () => scheduled.filter((entry) => !entry.cleared && !entry.fired),
    fireNext: () => {
      const entry = scheduled.find((item) => !item.cleared && !item.fired);
      if (!entry) throw new Error("no pending timer");
      entry.fired = true;
      entry.callback();
    },
  };
}

/** A gateway-shaped /v1/models payload. */
function payload(models) {
  return { object: "list", data: models };
}

const sample = payload([
  { id: "workbuddy/hy4flash", display_name: "Hy4 flash", context_length: 960_000 },
  { id: "swarm/auto", display_name: "Swarm", context_window: 200_000 },
  { id: "weave/auto", display_name: "Legacy Weave", context_window: 100_000 },
  { id: "dumate/kimi-k31", display_name: "Kimi K3.1", context_length: 1_000_000 },
  { id: "dumate/kimi-k31", display_name: "duplicate", context_length: 5 },
  { id: "no-slash-model" },
  { id: "dumate/", context_length: 1 },
  { id: "opencode-zen-free/big/path", magpie_label: "Big · Zen", max_input_tokens: 128_000 },
  { id: "swarm/auto" },
  { id: "", display_name: "empty" },
  { id: "workbuddy/kimi-k3.1-pro", display_name: "Kimi-K3.1-Pro", context_length: 1_048_576 },
  { id: "fusion/auto", display_name: "Legacy Fusion", context_length: 100_000 },
]);

test("splitModelId: first slash only, both sides required", () => {
  assert.deepEqual(splitModelId("dumate/kimi-k31"), { provider: "dumate", model: "kimi-k31", id: "dumate/kimi-k31" });
  assert.deepEqual(splitModelId("a/b/c"), { provider: "a", model: "b/c", id: "a/b/c" });
  assert.equal(splitModelId("swarm"), null);
  assert.equal(splitModelId("weave"), null);
  assert.equal(splitModelId("fusion"), null);
  assert.equal(splitModelId("dumate/"), null);
  assert.equal(splitModelId("/x"), null);
  assert.equal(splitModelId(undefined), null);
});

test("catalogFromModelsPayload: drops swarm/*, legacy weave/* and fusion/*, and shapeless ids, dedupes, sorts by provider then model", () => {
  const catalog = catalogFromModelsPayload(sample);
  assert.deepEqual(
    catalog.map((entry) => entry.id),
    ["dumate/kimi-k31", "opencode-zen-free/big/path", "workbuddy/hy4flash", "workbuddy/kimi-k3.1-pro"],
  );
  assert.equal(catalog.some((entry) => entry.provider === "swarm" || entry.provider === "weave" || entry.provider === "fusion"), false);
  // First entry wins on a duplicate id.
  assert.equal(catalog[0].name, "Kimi K3.1");
  assert.equal(catalog[0].context, 1_000_000);
  // name falls back display_name -> magpie_label -> model; context falls back
  // context_length -> context_window -> max_input_tokens.
  assert.equal(catalog[1].name, "Big · Zen");
  assert.equal(catalog[1].context, 128_000);
  assert.equal(catalog[0].model, "kimi-k31");
  assert.equal(catalog[0].provider, "dumate");
});

test("catalogFromModelsPayload: accepts a bare array and garbage without throwing", () => {
  assert.deepEqual(catalogFromModelsPayload([{ id: "p/m" }]).map((entry) => entry.id), ["p/m"]);
  assert.deepEqual(catalogFromModelsPayload(null), []);
  assert.deepEqual(catalogFromModelsPayload({ data: "nope" }), []);
  assert.deepEqual(catalogFromModelsPayload({ data: [null, 1, "x", { id: 5 }] }), []);
});

test("outputOf: max_output_tokens wins, max_completion_tokens fallback, absent -> 0", () => {
  assert.equal(outputOf({ max_output_tokens: 64_000, max_completion_tokens: 32_000 }), 64_000);
  assert.equal(outputOf({ max_completion_tokens: 32_000 }), 32_000);
  assert.equal(outputOf({ max_output_tokens: "16000" }), 16_000);
  assert.equal(outputOf({ max_output_tokens: 0 }), 0);
  assert.equal(outputOf({ max_output_tokens: -5 }), 0);
  assert.equal(outputOf({}), 0);
  assert.equal(outputOf(null), 0);
});

test("maxContextOf: maxContext, max_context then max_context_window; positive finite only, rounded", () => {
  assert.equal(maxContextOf({ maxContext: 2_000_000, max_context: 1_000_000 }), 2_000_000);
  assert.equal(maxContextOf({ max_context: 1_500_000 }), 1_500_000);
  assert.equal(maxContextOf({ max_context_window: 2_000_000 }), 2_000_000);
  assert.equal(maxContextOf({ max_context: 1_500_000, max_context_window: 2_000_000 }), 1_500_000);
  assert.equal(maxContextOf({ maxContext: "16000" }), 16_000);
  assert.equal(maxContextOf({ maxContext: 1234.6 }), 1235);
  // A non-positive/invalid earlier spelling falls through to the next one.
  assert.equal(maxContextOf({ maxContext: 0, max_context: 1_000_000 }), 1_000_000);
  assert.equal(maxContextOf({ max_context: -1, max_context_window: 2_000_000 }), 2_000_000);
  assert.equal(maxContextOf({ max_context_window: "16000.4" }), 16_000);
  assert.equal(maxContextOf({ maxContext: -5 }), 0);
  assert.equal(maxContextOf({ maxContext: "abc" }), 0);
  assert.equal(maxContextOf({ max_context: -1 }), 0);
  assert.equal(maxContextOf({ max_context_window: 0 }), 0);
  assert.equal(maxContextOf({ max_context_window: "nope" }), 0);
  assert.equal(maxContextOf({}), 0);
  assert.equal(maxContextOf(null), 0);
});

test("catalogFromModelsPayload: routing-group rows keep max_context_window and metadata", () => {
  const catalog = catalogFromModelsPayload(
    payload([
      {
        id: "group/opus-anywhere",
        display_name: "Opus Anywhere",
        magpie_label: "Opus Anywhere · routing group",
        context_length: 1_000_000,
        max_output_tokens: 128_000,
        max_context_window: 2_000_000,
        modalities: { input: ["text", "image"] },
      },
      { id: "auto/glm-5.3", display_name: "GLM 5.3", context_length: 131_072, max_context_window: 262_144 },
    ]),
  );
  assert.deepEqual(catalog, [
    {
      id: "auto/glm-5.3",
      provider: "auto",
      model: "glm-5.3",
      name: "GLM 5.3",
      context: 131_072,
      output: 0,
      maxContext: 262_144,
      input: [],
    },
    {
      id: "group/opus-anywhere",
      provider: "group",
      model: "opus-anywhere",
      name: "Opus Anywhere",
      context: 1_000_000,
      output: 128_000,
      maxContext: 2_000_000,
      input: ["text", "image"],
    },
  ]);
});

test("catalogFromModelsPayload carries maxContext only when positive; absent/<=0 stays omitted", () => {
  const catalog = catalogFromModelsPayload(
    payload([
      { id: "p/with", context_length: 1_000_000, maxContext: 2_000_000 },
      { id: "p/fallback", context_length: 1_000_000, max_context: 1_500_000 },
      { id: "p/zero", context_length: 200_000, maxContext: 0 },
      { id: "p/negative", context_length: 200_000, maxContext: -5 },
      { id: "p/garbage", context_length: 200_000, maxContext: "nope" },
      { id: "p/none", context_length: 200_000 },
    ]),
  );
  const byId = Object.fromEntries(catalog.map((entry) => [entry.id, entry]));
  assert.equal(byId["p/with"].maxContext, 2_000_000);
  assert.equal(byId["p/fallback"].maxContext, 1_500_000);
  for (const id of ["p/zero", "p/negative", "p/garbage", "p/none"]) {
    assert.equal("maxContext" in byId[id], false, `${id} must omit maxContext`);
  }
});

test("catalogFromModelsPayload carries the output window", () => {
  const catalog = catalogFromModelsPayload(
    payload([
      { id: "p/out", context_length: 1_000_000, max_output_tokens: 64_000 },
      { id: "p/fallback", max_completion_tokens: 32_000 },
      { id: "p/unknown", context_length: 8_000 },
    ]),
  );
  assert.deepEqual(
    catalog.map((entry) => [entry.id, entry.output]),
    [
      ["p/fallback", 32_000],
      ["p/out", 64_000],
      ["p/unknown", 0],
    ],
  );
});

test("catalogFromModelsPayload captures modalities.input as a string array ([] when absent)", () => {
  const catalog = catalogFromModelsPayload(
    payload([
      { id: "p/vision", modalities: { input: ["text", "image"], output: ["text"] } },
      { id: "p/text", modalities: { input: ["text"] } },
      { id: "p/none" },
      { id: "p/empty", modalities: { input: [] } },
      { id: "p/malformed", modalities: { input: "image" } },
      { id: "p/noisy", modalities: { input: ["text", 42, "", null, "image"] } },
      { id: "p/no-input-key", modalities: { output: ["text"] } },
    ]),
  );
  assert.deepEqual(
    catalog.map((entry) => [entry.id, entry.input]),
    [
      ["p/empty", []],
      ["p/malformed", []],
      ["p/no-input-key", []],
      ["p/noisy", ["text", "image"]],
      ["p/none", []],
      ["p/text", ["text"]],
      ["p/vision", ["text", "image"]],
    ],
  );
});

test("catalogFromModelsPayload carries reasoningLevels: reasoning_levels (trimmed, ordered, deduped), else supported_reasoning_levels[].effort; none -> omitted", () => {
  const catalog = catalogFromModelsPayload(
    payload([
      { id: "p/direct", reasoning_levels: [" low ", "high", "low", "", 7, null, "max"] },
      {
        id: "p/supported",
        supported_reasoning_levels: [{ effort: "low" }, { effort: " high " }, null, { effort: 3 }, { effort: "high" }, { effort: "max" }],
      },
      { id: "p/both", reasoning_levels: ["medium"], supported_reasoning_levels: [{ effort: "low" }] },
      { id: "p/none", context_length: 8_000 },
      { id: "p/malformed", reasoning_levels: "high", supported_reasoning_levels: { effort: "high" } },
    ]),
  );
  const byId = Object.fromEntries(catalog.map((entry) => [entry.id, entry]));
  assert.deepEqual(byId["p/direct"].reasoningLevels, ["low", "high", "max"]);
  assert.deepEqual(byId["p/supported"].reasoningLevels, ["low", "high", "max"]);
  assert.deepEqual(byId["p/both"].reasoningLevels, ["medium"], "reasoning_levels wins over supported_reasoning_levels");
  for (const id of ["p/none", "p/malformed"]) {
    assert.equal("reasoningLevels" in byId[id], false, `${id} must omit reasoningLevels`);
  }
  // No levels: the rendered snapshot keeps the pre-reasoningLevels bytes.
  assert.equal(
    renderModelsJs(catalogFromModelsPayload(payload([{ id: "p/none", context_length: 8_000 }]))),
    renderModelsJs([{ id: "p/none", provider: "p", model: "none", name: "none", context: 8_000, output: 0, input: [] }]),
  );
});

test("readModelsSnapshotFile: write -> read round-trip keeps context+output+input; absent/garbage -> null", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "models.js");
  const catalog = catalogFromModelsPayload(
    payload([{ id: "dumate/kimi-k31", context_length: 1_000_000, max_output_tokens: 64_000, modalities: { input: ["text", "image"] } }]),
  );
  writeModelsFile(file, renderModelsJs(catalog));
  assert.deepEqual(readModelsSnapshotFile(file), catalog, "the reader takes the array after the first =");
  assert.deepEqual(readModelsSnapshotFile(file)[0], {
    id: "dumate/kimi-k31",
    provider: "dumate",
    model: "kimi-k31",
    name: "kimi-k31",
    context: 1_000_000,
    output: 64_000,
    input: ["text", "image"],
  });
  // The pair resolvers read the modality straight off the snapshot.
  const pair = { id: "auto", lead: "dumate/kimi-k31", worker: "dumate/kimi-k31" };
  assert.deepEqual(resolveInputModalities(pair, { catalog: readModelsSnapshotFile(file) }), ["text", "image"]);

  assert.equal(readModelsSnapshotFile(path.join(dir, "missing.js")), null, "a missing file is null, never a throw");
  fs.writeFileSync(file, "window.MAGPIE_SWARM_MODELS = not json;", "utf8");
  assert.equal(readModelsSnapshotFile(file), null, "unparsable content is null");
  fs.writeFileSync(file, "// no assignment here", "utf8");
  assert.equal(readModelsSnapshotFile(file), null, "a file without = is null");
  fs.writeFileSync(file, 'window.MAGPIE_SWARM_MODELS = {"id":"p/m"};', "utf8");
  assert.equal(readModelsSnapshotFile(file), null, "a non-array payload is not a catalog");
});

test("renderModelsJs: stable bytes for the same catalog, and the panel's global", () => {
  const catalog = catalogFromModelsPayload(sample);
  const first = renderModelsJs(catalog);
  assert.equal(renderModelsJs(catalogFromModelsPayload(sample)), first);
  assert.match(first, new RegExp(`window\\.${MODELS_GLOBAL} = \\[`));
  assert.match(first, /"id":"dumate\/kimi-k31"/);
  assert.doesNotMatch(first, /swarm\//);
  assert.doesNotMatch(first, /weave\//);
  assert.doesNotMatch(first, /fusion\//);
  assert.equal(renderModelsJs([]).includes("window.MAGPIE_SWARM_MODELS = [];"), true);
});

test("writeModelsFile: writes once, skips identical content, rewrites on change, leaves no temp files", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "models.js");
  const first = renderModelsJs(catalogFromModelsPayload(sample));

  assert.deepEqual(writeModelsFile(file, first), { changed: true, file: path.resolve(file) });
  assert.equal(fs.readFileSync(file, "utf8"), first);
  assert.deepEqual(writeModelsFile(file, first), { changed: false, file: path.resolve(file) });

  const second = renderModelsJs([]);
  assert.equal(writeModelsFile(file, second).changed, true);
  assert.equal(fs.readFileSync(file, "utf8"), second);

  const leftovers = fs.readdirSync(dir).filter((name) => name.startsWith(".models.js.tmp-"));
  assert.deepEqual(leftovers, [], "the atomic write must not leave temp files behind");
});

// ---- the .generated/ move (pathsStamp restart-loop fix, yetone/magpie#7198) --

test("defaultModelsFile lives under the plugin's .generated/ directory", () => {
  assert.equal(path.basename(defaultModelsFile()), "models.js");
  assert.equal(path.dirname(defaultModelsFile()), path.join(PLUGIN_DIR, ".generated"));
  // The directory must be dot-prefixed: that is the whole point (the stamp
  // walk skips dot-prefixed directories).
  assert.ok(path.basename(path.dirname(defaultModelsFile())).startsWith("."));
});

test(".generated is NOT in package.json files: runtime artifacts are never packed", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, "package.json"), "utf8"));
  const files = Array.isArray(pkg.files) ? pkg.files : [];
  assert.equal(files.some((entry) => String(entry).includes(".generated")), false, "files must not list .generated");
  assert.equal(files.includes("models.js"), false, "models.js is a runtime artifact, never packed");
});

test("deleteLegacyGeneratedFiles deletes exactly the two legacy names and never throws", (t) => {
  const lines = [];
  const calls = [];
  const fsImpl = {
    unlinkSync(target) {
      calls.push(target);
      if (String(target).endsWith("models.js")) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    },
  };
  deleteLegacyGeneratedFiles({ fsImpl, log: (line) => lines.push(line) });
  assert.equal(calls.length, 2, "exactly the two legacy names are deleted");
  assert.deepEqual(
    calls.map((target) => path.basename(target)).sort(),
    ["models.js", "pairs.js"],
    "only models.js and pairs.js, directly at the plugin root",
  );
  assert.ok(
    calls.every((target) => path.dirname(target) === PLUGIN_DIR),
    "the targets sit directly at the plugin root (never inside .generated/)",
  );
  assert.ok(lines.some((line) => /删除旧位置的 models\.js 失败/.test(line)), "a failure is one log line, never a throw");
  assert.ok(lines.some((line) => /已删除旧位置的运行时产物 pairs\.js/.test(line)), "a success is logged too");

  // The absent-file case is silent: no log lines at all.
  const quiet = [];
  deleteLegacyGeneratedFiles({
    fsImpl: {
      unlinkSync() {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
    },
    log: (line) => quiet.push(line),
  });
  assert.deepEqual(quiet, [], "nothing to migrate -> nothing logged");
});

/**
 * The pathsStamp-perspective regression test (yetone/magpie#7198): magpie's
 * stampPath walk hashes path:mtime:size of every file under the plugin
 * directory, SKIPPING dot-prefixed directories and node_modules. If any
 * runtime write lands outside those skips, the host restarts every TTL cycle.
 * This walk mirrors that rule and asserts the catalog/feed writes leave the
 * stamp-visible view untouched.
 */
function stampView(root) {
  const out = new Map();
  const walk = (dir, rel) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".")) continue; // the stamp walk skips dot dirs
        walk(full, relPath);
        continue;
      }
      const stat = fs.statSync(full);
      out.set(relPath, `${stat.mtimeMs}:${stat.size}`);
    }
  };
  walk(root, "");
  return out;
}

test("pathsStamp view: the TTL refresh leaves no stamp-visible trace", async (t) => {
  // A synthetic plugin root: config() writes its catalog artifact under
  // dir/.generated/, which the walk above skips. The stamp-visible view must
  // be byte-identical before and after the full refresh cycle.
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, "panel.html"), "<html></html>");
  fs.writeFileSync(path.join(dir, "index.mjs"), "// plugin");
  const before = stampView(dir);

  let calls = 0;
  const plugin = await SwarmPlugin(
    {
      magpie: {},
      modelsCatalogFetch: async () => {
        calls += 1;
        return { ok: true, status: 200, text: async () => JSON.stringify(sample) };
      },
      modelsCatalogFile: path.join(dir, ".generated", "models.js"),
      updateCheck: false,
    },
    {},
  );
  const config = {};
  await plugin.config(config);
  // Let the fire-and-forget catalog refresh finish.
  for (let i = 0; i < 100 && calls === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  for (let i = 0; i < 100 && !fs.existsSync(path.join(dir, ".generated", "models.js")); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(calls, 1, "the catalog refresh ran");

  // Force a second TTL refresh with CHANGED content (a new model arrives):
  // even a real write must stay inside .generated/.
  await plugin.catalog.refresh({ force: true });
  const after = stampView(dir);
  assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort(), "no stamp-visible file appeared or vanished");
  for (const [rel, stamp] of before) {
    assert.equal(after.get(rel), stamp, `${rel}: mtime/size unchanged (the stamp walk sees nothing)`);
  }
  // The artifacts themselves exist, under the skipped directory.
  assert.match(fs.readFileSync(path.join(dir, ".generated", "models.js"), "utf8"), /window\.MAGPIE_SWARM_MODELS = \[/);
});

test("refresher: a fetch failure logs and resolves null (never throws), and a later retry succeeds", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "models.js");
  const lines = [];
  let calls = 0;
  let fail = true;
  const scheduler = fakeScheduler();
  const refresher = createModelsCatalogRefresher({
    file,
    ttlMs: 0,
    log: (line) => lines.push(line),
    ...scheduler,
    fetchImpl: async () => {
      calls += 1;
      if (fail) throw new Error("ECONNREFUSED");
      return { ok: true, status: 200, text: async () => JSON.stringify(sample) };
    },
  });
  t.after(() => refresher.close());
  assert.equal(await refresher.refresh(), null);
  assert.equal(calls, 1);
  assert.equal(fs.existsSync(file), false);
  assert.ok(lines.some((line) => /模型清单刷新失败/.test(line)));
  assert.deepEqual(
    scheduler.pending().map((entry) => entry.delayMs),
    [MODELS_RETRY_BACKOFF_MS[0]],
    "the failure booked its own retry at the first backoff step",
  );

  fail = false;
  const result = await refresher.refresh({ force: true });
  assert.deepEqual(result, { changed: true, count: 4 });
  assert.match(fs.readFileSync(file, "utf8"), /"id":"workbuddy\/hy4flash"/);
});

test("refresher: TTL skips a second attempt; force overrides it", async (t) => {
  const dir = tempDir(t);
  let calls = 0;
  const hits = [];
  const scheduler = fakeScheduler();
  const refresher = createModelsCatalogRefresher({
    file: path.join(dir, "models.js"),
    ttlMs: MODELS_TTL_MS,
    ...scheduler,
    fetchImpl: async () => {
      calls += 1;
      hits.push(calls);
      return { ok: true, status: 200, text: async () => JSON.stringify(sample) };
    },
  });
  t.after(() => refresher.close());
  await refresher.refresh();
  assert.equal(await refresher.refresh(), null, "within the TTL nothing is fetched");
  assert.equal(calls, 1);
  assert.deepEqual(
    scheduler.pending().map((entry) => entry.delayMs),
    [MODELS_TTL_MS],
    "the success booked its periodic refresh at the TTL",
  );
  await refresher.refresh({ force: true });
  assert.equal(calls, 2);
});

test("refresher: single-flight folds concurrent refreshes into one fetch", async (t) => {
  const dir = tempDir(t);
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const refresher = createModelsCatalogRefresher({
    file: path.join(dir, "models.js"),
    fetchImpl: async () => {
      calls += 1;
      await gate;
      return { ok: true, status: 200, text: async () => JSON.stringify(sample) };
    },
  });
  t.after(() => refresher.close());
  const a = refresher.refresh();
  const b = refresher.refresh();
  assert.equal(a, b, "the second caller joins the in-flight run");
  release();
  await a;
  assert.equal(calls, 1);
});

test("refresher: a failure gates manual retries for the failure TTL, a success for the TTL", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "models.js");
  assert.deepEqual([MODELS_FAILURE_TTL_MS, MODELS_TTL_MS], [60_000, 60_000]);
  let clock = 1_000_000;
  let calls = 0;
  let fail = true;
  const scheduler = fakeScheduler();
  const refresher = createModelsCatalogRefresher({
    file,
    ttlMs: MODELS_TTL_MS,
    failureTtlMs: MODELS_FAILURE_TTL_MS,
    now: () => clock,
    ...scheduler,
    fetchImpl: async () => {
      calls += 1;
      if (fail) throw new Error("ECONNREFUSED");
      return { ok: true, status: 200, text: async () => JSON.stringify(sample) };
    },
  });
  t.after(() => refresher.close());
  assert.equal(await refresher.refresh(), null);
  assert.equal(calls, 1);

  clock += 30_000;
  assert.equal(await refresher.refresh(), null, "inside the failure TTL no manual retry runs");
  assert.equal(calls, 1);

  fail = false;
  clock += 31_000;
  assert.deepEqual(await refresher.refresh(), { changed: true, count: 4 }, "after ~60 s the manual retry runs");
  assert.equal(calls, 2);

  clock += 59_000;
  assert.equal(await refresher.refresh(), null, "a success gates manual refreshes for the 60 s TTL");
  assert.equal(calls, 2);
});

test("refresher: the fetch carries an abort timeout and a hung socket clears state", async (t) => {
  const dir = tempDir(t);
  // AbortSignal.timeout's timer is unref'd (it must not keep a host alive);
  // this stub has no socket handle, so the test keeps the loop alive itself.
  const keepAlive = setTimeout(() => {}, 5_000);
  t.after(() => clearTimeout(keepAlive));
  const seen = [];
  const scheduler = fakeScheduler();
  const refresher = createModelsCatalogRefresher({
    file: path.join(dir, "models.js"),
    timeoutMs: 30,
    ...scheduler,
    fetchImpl: (url, init) => {
      seen.push(init);
      return new Promise((resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason ?? new Error("aborted")), { once: true });
      });
    },
  });
  t.after(() => refresher.close());
  const started = Date.now();
  assert.equal(await refresher.refresh(), null, "a hung fetch resolves null, never hangs the refresher");
  assert.ok(Date.now() - started < 2000);
  assert.ok(seen[0].signal instanceof AbortSignal, "the fetch receives an AbortSignal");

  const before = seen.length;
  await refresher.refresh({ force: true });
  assert.equal(seen.length, before + 1, "a timed-out run must not leave `running` stuck");
});

test("refresher: close() aborts an in-flight fetch and never writes after close", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "models.js");
  fs.writeFileSync(file, "existing", "utf8");
  let signal;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const lines = [];
  const refresher = createModelsCatalogRefresher({
    file,
    log: (line) => lines.push(line),
    fetchImpl: async (url, init) => {
      calls += 1;
      signal = init.signal;
      await gate;
      return { ok: true, status: 200, text: async () => JSON.stringify(sample) };
    },
  });
  const pending = refresher.refresh({ force: true });
  assert.equal(calls, 1, "the fetch starts synchronously");
  assert.ok(signal instanceof AbortSignal, "the fetch receives an AbortSignal");
  assert.equal(signal.aborted, false);
  refresher.close();
  assert.equal(signal.aborted, true, "close() aborts the in-flight fetch signal");
  release();
  assert.equal(await pending, null, "the aborted run settles null, never rejects");
  assert.equal(fs.readFileSync(file, "utf8"), "existing", "close() must not overwrite the existing file");
  assert.equal(lines.some((line) => /模型清单已更新|模型清单刷新失败/.test(line)), false);
  refresher.close(); // idempotent
});

test("refresher: close() between fetch completion and write prevents the write", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "models.js");
  let releaseText;
  const textGate = new Promise((resolve) => {
    releaseText = resolve;
  });
  const refresher = createModelsCatalogRefresher({
    file,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: () => textGate,
    }),
  });
  const pending = refresher.refresh({ force: true });
  // Let the fetch promise resolve so readJson awaits res.text().
  await new Promise((resolve) => setTimeout(resolve, 0));
  refresher.close();
  releaseText(JSON.stringify(sample));
  assert.equal(await pending, null);
  assert.equal(fs.existsSync(file), false, "no write after close");
});

test("refresher: refresh() after close() resolves null without fetching; close() after a completed run is harmless", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "models.js");
  let calls = 0;
  const refresher = createModelsCatalogRefresher({
    file,
    fetchImpl: async () => {
      calls += 1;
      return { ok: true, status: 200, text: async () => JSON.stringify(sample) };
    },
  });
  const result = await refresher.refresh({ force: true });
  assert.deepEqual(result, { changed: true, count: 4 });
  const written = fs.readFileSync(file, "utf8");
  refresher.close();
  refresher.close();
  assert.equal(fs.readFileSync(file, "utf8"), written, "closing after a completed write leaves the file intact");
  assert.equal(await refresher.refresh({ force: true }), null);
  assert.equal(await refresher.refresh(), null);
  refresher.touch();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls, 1, "no fetch after close");
});

test("refresher: close() cancels a pending touch timer", async (t) => {
  const dir = tempDir(t);
  let calls = 0;
  const refresher = createModelsCatalogRefresher({
    file: path.join(dir, "models.js"),
    fetchImpl: async () => {
      calls += 1;
      return { ok: true, status: 200, text: async () => JSON.stringify(sample) };
    },
  });
  refresher.touch();
  refresher.close();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls, 0, "the scheduled timer was cleared by close()");
});

test("refresher: touch() schedules on a timer and never blocks the caller", async (t) => {
  const dir = tempDir(t);
  let calls = 0;
  const refresher = createModelsCatalogRefresher({
    file: path.join(dir, "models.js"),
    fetchImpl: async () => {
      calls += 1;
      return { ok: true, status: 200, text: async () => JSON.stringify(sample) };
    },
  });
  t.after(() => refresher.close());
  const returned = refresher.touch();
  assert.equal(returned, undefined, "touch is fire-and-forget");
  assert.equal(calls, 0, "the fetch is not started synchronously");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls, 1);
  // Inside the TTL a touch does not even schedule a timer.
  refresher.touch();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls, 1);
});

test("refresher: a failed start retries on its own backoff until the gateway answers (no touch needed)", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "models.js");
  let calls = 0;
  const scheduler = fakeScheduler();
  const refresher = createModelsCatalogRefresher({
    file,
    ...scheduler,
    fetchImpl: async () => {
      calls += 1;
      if (calls < 3) throw new Error("ECONNREFUSED");
      return { ok: true, status: 200, text: async () => JSON.stringify(sample) };
    },
  });
  t.after(() => refresher.close());

  assert.equal(await refresher.refresh(), null, "the gateway is not up yet");
  assert.deepEqual(
    scheduler.pending().map((entry) => entry.delayMs),
    [MODELS_RETRY_BACKOFF_MS[0]],
  );

  scheduler.fireNext();
  await refresher.refresh(); // joins the in-flight scheduled run
  assert.equal(calls, 2, "the scheduled retry ran without any touch()");
  assert.deepEqual(
    scheduler.pending().map((entry) => entry.delayMs),
    [MODELS_RETRY_BACKOFF_MS[1]],
    "the second failure stepped the backoff up",
  );

  scheduler.fireNext();
  await refresher.refresh();
  assert.equal(calls, 3);
  assert.match(fs.readFileSync(file, "utf8"), /window\.MAGPIE_SWARM_MODELS = \[/);
  assert.deepEqual(
    scheduler.pending().map((entry) => entry.delayMs),
    [MODELS_TTL_MS],
    "the recovered refresher went back to the periodic TTL",
  );
});

test("refresher: steady-state failures retry every 30 s after the backoff ladder", async (t) => {
  const dir = tempDir(t);
  let calls = 0;
  const scheduler = fakeScheduler();
  const refresher = createModelsCatalogRefresher({
    file: path.join(dir, "models.js"),
    ...scheduler,
    fetchImpl: async () => {
      calls += 1;
      throw new Error("ECONNREFUSED");
    },
  });
  t.after(() => refresher.close());

  assert.equal(await refresher.refresh(), null);
  const seen = [MODELS_RETRY_BACKOFF_MS[0]];
  for (let i = 0; i < MODELS_RETRY_BACKOFF_MS.length + 1; i += 1) {
    scheduler.fireNext();
    await refresher.refresh();
    seen.push(scheduler.pending().at(-1)?.delayMs);
  }
  assert.equal(calls, MODELS_RETRY_BACKOFF_MS.length + 2);
  assert.deepEqual(
    seen,
    [...MODELS_RETRY_BACKOFF_MS, MODELS_RETRY_INTERVAL_MS, MODELS_RETRY_INTERVAL_MS],
    "1s/2s/4s/8s/16s, then the 30 s steady state",
  );
});

test("refresher: a success re-fetches periodically without any touch()", async (t) => {
  const dir = tempDir(t);
  let calls = 0;
  const scheduler = fakeScheduler();
  const refresher = createModelsCatalogRefresher({
    file: path.join(dir, "models.js"),
    ...scheduler,
    fetchImpl: async () => {
      calls += 1;
      return { ok: true, status: 200, text: async () => JSON.stringify(sample) };
    },
  });
  t.after(() => refresher.close());

  await refresher.refresh();
  assert.equal(calls, 1);
  assert.deepEqual(
    scheduler.pending().map((entry) => entry.delayMs),
    [MODELS_TTL_MS],
  );

  scheduler.fireNext();
  await refresher.refresh();
  assert.equal(calls, 2, "the periodic timer refreshed without a config()/request touch");
  assert.deepEqual(
    scheduler.pending().map((entry) => entry.delayMs),
    [MODELS_TTL_MS],
    "each success books the next periodic refresh",
  );
});

test("refresher: close() clears both the retry and the periodic timer", async (t) => {
  const dir = tempDir(t);
  let calls = 0;
  let fail = true;
  const scheduler = fakeScheduler();
  const refresher = createModelsCatalogRefresher({
    file: path.join(dir, "models.js"),
    ...scheduler,
    fetchImpl: async () => {
      calls += 1;
      if (fail) throw new Error("ECONNREFUSED");
      return { ok: true, status: 200, text: async () => JSON.stringify(sample) };
    },
  });

  assert.equal(await refresher.refresh(), null);
  assert.equal(scheduler.pending().length, 1, "the retry is pending");
  refresher.close();
  assert.equal(scheduler.pending().length, 0, "close cleared the pending retry");
  assert.equal(scheduler.scheduled[0].cleared, true);

  fail = false;
  const again = createModelsCatalogRefresher({
    file: path.join(dir, "models.js"),
    ...scheduler,
    fetchImpl: async () => {
      calls += 1;
      return { ok: true, status: 200, text: async () => JSON.stringify(sample) };
    },
  });
  await again.refresh();
  const periodic = scheduler.pending().at(-1);
  assert.equal(periodic.delayMs, MODELS_TTL_MS);
  again.close();
  assert.equal(periodic.cleared, true, "close cleared the periodic timer");
  assert.equal(calls, 2);
});

test("refresher: unref'd self-retry timers never keep the host process alive", async (t) => {
  const dir = tempDir(t);
  const script = path.join(dir, "refresher-child.mjs");
  fs.writeFileSync(script, `
import { createModelsCatalogRefresher } from ${JSON.stringify(new URL("../models.mjs", import.meta.url).href)};
const refresher = createModelsCatalogRefresher({
  file: ${JSON.stringify(path.join(dir, "models.js"))},
  fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
  log() {},
});
await refresher.refresh({ force: true });
refresher.touch();
process.stdout.write("main-done\\n");
`);
  const child = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  const result = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      resolve({ timeout: true, status: null });
    }, 10_000);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ timeout: false, status });
    });
  });
  assert.equal(result.timeout, false, "the child exited on its own: pending retry timers are unref'd");
  assert.equal(result.status, 0);
  assert.match(stdout, /main-done/);
});

// ---- /v1/models paging (magpie 0.1.7482: limit=1000, after_id, 20 pages) ----

/**
 * A fetchImpl answering request n (1-based) with pages[n - 1], or pages(n)
 * when pages is a function. Records each request's URL and signal.
 */
function pagedFetch(pages) {
  const urls = [];
  const signals = [];
  const fn = async (url, init = {}) => {
    urls.push(new URL(url));
    signals.push(init.signal);
    const page = typeof pages === "function" ? pages(urls.length) : pages[urls.length - 1];
    if (page === undefined) throw new Error(`unexpected request ${urls.length}`);
    return { ok: true, status: 200, text: async () => JSON.stringify(page) };
  };
  fn.urls = urls;
  fn.signals = signals;
  return fn;
}

test("refresher: has_more pages are followed by after_id and merged into one catalog", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "models.js");
  const lines = [];
  const first = [
    { id: "p/alpha", display_name: "Alpha", context_length: 100_000 },
    { id: "p/beta", context_length: 200_000 },
  ];
  const second = [{ id: "q/gamma" }, { id: "q/delta", max_output_tokens: 8_000 }];
  const third = [{ id: "r/epsilon" }];
  const fetchImpl = pagedFetch([
    { object: "list", data: first, has_more: true, last_id: "p/beta" },
    // No last_id: the cursor is the last data entry's id.
    { object: "list", data: second, has_more: true },
    { object: "list", data: third, has_more: false, last_id: "r/epsilon" },
  ]);
  const refresher = createModelsCatalogRefresher({
    file,
    url: `${MODELS_URL}?scope=all`,
    log: (line) => lines.push(line),
    ...fakeScheduler(),
    fetchImpl,
  });
  t.after(() => refresher.close());

  assert.deepEqual(await refresher.refresh({ force: true }), { changed: true, count: 5 });
  assert.deepEqual(
    fetchImpl.urls.map((url) => url.searchParams.get("after_id")),
    [null, "p/beta", "q/delta"],
    "page 2 starts after last_id, page 3 after page 2's last data id",
  );
  assert.ok(fetchImpl.urls.every((url) => url.searchParams.get("limit") === "1000"), "every page asks for limit=1000");
  assert.ok(fetchImpl.urls.every((url) => url.searchParams.get("scope") === "all"), "the URL's other query parameters are kept");
  assert.ok(fetchImpl.signals[0] instanceof AbortSignal);
  assert.equal(new Set(fetchImpl.signals).size, 1, "all pages share one abort/timeout signal");
  assert.equal(
    fs.readFileSync(file, "utf8"),
    renderModelsJs(catalogFromModelsPayload({ data: [...first, ...second, ...third] })),
    "the pages merge into one {data} and are parsed once",
  );
  assert.ok(lines.some((line) => /分页拉取（3 页）/.test(line)), "a multi-page refresh logs its page count");
});

test("refresher: a bare array or an object without has_more:true is still one request", async (t) => {
  const dir = tempDir(t);
  const cases = [
    ["object without has_more", sample],
    ["has_more false", { ...sample, has_more: false, last_id: "workbuddy/kimi-k3.1-pro" }],
    ["has_more not boolean true", { ...sample, has_more: "true", last_id: "workbuddy/kimi-k3.1-pro" }],
    ["bare array", sample.data],
  ];
  for (const [label, body] of cases) {
    const file = path.join(dir, `${label.replace(/\W+/g, "-")}.js`);
    const lines = [];
    const fetchImpl = pagedFetch([body]);
    const refresher = createModelsCatalogRefresher({ file, log: (line) => lines.push(line), ...fakeScheduler(), fetchImpl });
    const result = await refresher.refresh({ force: true });
    refresher.close();
    assert.deepEqual(result, { changed: true, count: 4 }, label);
    assert.equal(fetchImpl.urls.length, 1, `${label}: exactly one request`);
    assert.equal(fetchImpl.urls[0].searchParams.get("after_id"), null, `${label}: no cursor`);
    assert.equal(fetchImpl.urls[0].searchParams.get("limit"), "1000", `${label}: limit=1000`);
    assert.equal(fs.readFileSync(file, "utf8"), renderModelsJs(catalogFromModelsPayload(body)), `${label}: the catalog is unchanged`);
    assert.equal(lines.some((line) => /分页拉取/.test(line)), false, `${label}: one page logs no page count`);
  }
});

test("refresher: still has_more on page 20 fails the refresh: null, and no file is created or changed", async (t) => {
  const dir = tempDir(t);
  const pageAt = (n) => ({ object: "list", data: [{ id: `p/model-${n}` }], has_more: true, last_id: `p/model-${n}` });
  for (const existing of [null, "window.MAGPIE_SWARM_MODELS = [];\n"]) {
    const file = path.join(dir, existing === null ? "fresh.js" : "existing.js");
    if (existing !== null) fs.writeFileSync(file, existing, "utf8");
    const lines = [];
    const fetchImpl = pagedFetch(pageAt);
    const refresher = createModelsCatalogRefresher({ file, log: (line) => lines.push(line), ...fakeScheduler(), fetchImpl });
    assert.equal(await refresher.refresh({ force: true }), null, "a truncated catalog resolves null, never rejects");
    refresher.close();
    assert.equal(fetchImpl.urls.length, 20, "20 pages are asked, never a 21st");
    assert.equal(fetchImpl.urls[19].searchParams.get("after_id"), "p/model-19");
    if (existing === null) assert.equal(fs.existsSync(file), false, "no partial catalog is written");
    else assert.equal(fs.readFileSync(file, "utf8"), existing, "the previous file stays byte-identical");
    assert.ok(
      lines.some((line) => /模型清单刷新失败/.test(line) && /页数上限（20 页）/.test(line)),
      "the failure names the page cap",
    );
  }
});

test("refresher: a has_more page with empty data or no usable id fails without writing page 1", async (t) => {
  const dir = tempDir(t);
  const firstPage = { object: "list", data: [{ id: "p/first" }], has_more: true, last_id: "p/first" };
  const cases = [
    ["empty data", { object: "list", data: [], has_more: true, last_id: "p/next" }],
    ["no usable id", { object: "list", data: [{ id: 42 }, { display_name: "id-less" }], has_more: true }],
  ];
  for (const [label, secondPage] of cases) {
    const file = path.join(dir, `${label.replace(/\W+/g, "-")}.js`);
    const lines = [];
    const fetchImpl = pagedFetch([firstPage, secondPage]);
    const refresher = createModelsCatalogRefresher({ file, log: (line) => lines.push(line), ...fakeScheduler(), fetchImpl });
    assert.equal(await refresher.refresh({ force: true }), null, `${label}: resolves null`);
    refresher.close();
    assert.equal(fetchImpl.urls.length, 2, `${label}: paging stops at the broken page`);
    assert.equal(fs.existsSync(file), false, `${label}: page 1 is not written as a partial catalog`);
    assert.ok(lines.some((line) => /模型清单刷新失败/.test(line)), `${label}: the failure is logged`);
  }
});

test("refresher: close() before page 2 sends no further request and writes nothing", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "models.js");
  let releaseText;
  const textGate = new Promise((resolve) => {
    releaseText = resolve;
  });
  const urls = [];
  const signals = [];
  const lines = [];
  const refresher = createModelsCatalogRefresher({
    file,
    log: (line) => lines.push(line),
    ...fakeScheduler(),
    fetchImpl: async (url, init) => {
      urls.push(url);
      signals.push(init.signal);
      return { ok: true, status: 200, text: () => textGate };
    },
  });
  const pending = refresher.refresh({ force: true });
  // Let page 1's fetch resolve so the run waits on its body.
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(urls.length, 1);
  refresher.close();
  assert.equal(signals[0].aborted, true, "close() aborts the shared paging signal");
  releaseText(JSON.stringify({ object: "list", data: [{ id: "p/first" }], has_more: true, last_id: "p/first" }));
  assert.equal(await pending, null, "the closed run settles null");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(urls.length, 1, "page 2 is never requested after close()");
  assert.equal(fs.existsSync(file), false, "nothing is written after close()");
  assert.equal(lines.some((line) => /模型清单已更新|分页拉取|模型清单刷新失败/.test(line)), false);
});

test("plugin wiring: config() touches the catalog, provider.models() does NOT fetch (P1-3)", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "models.js");

  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return { ok: true, status: 200, text: async () => JSON.stringify(sample) };
  };
  const plugin = await SwarmPlugin({ magpie: {}, modelsCatalogFetch: fetchImpl, modelsCatalogFile: file, updateCheck: false }, {});

  // The provider-listing hook runs inside magpie's own provider path; fetching
  // the gateway from there is the wait loop P1-3 forbids.
  const provider = { models: {} };
  await plugin.provider.models(provider);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls, 0, "provider.models() must not start a catalog fetch");
  assert.equal(fs.existsSync(file), false);

  // config() only SCHEDULES the refresh; the call returns without waiting.
  const config = {};
  await plugin.config(config);
  assert.equal(calls, 0, "config() must not await the fetch");
  for (let i = 0; i < 50 && calls === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls, 1, "the scheduled refresh runs after config() returned");
  for (let i = 0; i < 50 && !fs.existsSync(file); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.match(fs.readFileSync(file, "utf8"), /window\.MAGPIE_SWARM_MODELS = \[/);
  assert.equal(config.provider.swarm.name, "Swarm");
});

test("plugin wiring: modelsCatalog:false disables the refresher entirely", async (t) => {
  const dir = tempDir(t);
  let calls = 0;
  const plugin = await SwarmPlugin(
    {
      magpie: {},
      modelsCatalog: false,
      modelsCatalogFetch: async () => {
        calls += 1;
        return { ok: true, status: 200, text: async () => JSON.stringify(sample) };
      },
      modelsCatalogFile: path.join(dir, "models.js"),
      updateCheck: false,
    },
    {},
  );
  await plugin.config({});
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls, 0);
});

test("plugin wiring: provider.models() refreshes the map IN PLACE — ghost ids deleted, new ids defined, same reference", async (t) => {
  const dir = tempDir(t);
  // The live options cell: the host's options.set lands here between calls.
  const live = { pairs: [{ lead: "dumate/kimi-k31", worker: "workbuddy/hy4flash" }] };
  const plugin = await SwarmPlugin(
    {
      magpie: { log() {}, option: (_provider, name) => live[name] },
      modelsCatalog: false,
      modelsCatalogFile: path.join(dir, "models.js"),
      updateCheck: false,
    },
    {},
  );
  t.after(async () => {
    await plugin.dispose();
  });
  const firstCombo = pairComboId("dumate/kimi-k31", "workbuddy/hy4flash");
  const target = { models: { [firstCombo]: { stale: true }, "ghost/old-combo": { stale: true } } };
  const first = await plugin.provider.models(target);
  assert.equal(first, target.models, "the return value IS the passed-in models object (in-place refresh)");
  assert.equal(Object.prototype.hasOwnProperty.call(target.models, "ghost/old-combo"), false, "a ghost id is deleted");
  assert.equal(target.models[firstCombo].stale, undefined, "the enabled combo is redefined, not merged with the stale entry");
  assert.equal(target.models[firstCombo].reasoning, true);

  // The host flips the live options: the first combo goes away, a new one is
  // enabled. The old id must be deleted and the new one defined — still the
  // same object reference throughout.
  live.pairs = [{ lead: "p/new-lead", worker: "p/new-worker" }];
  const secondCombo = pairComboId("p/new-lead", "p/new-worker");
  const second = await plugin.provider.models(target);
  assert.equal(second, target.models, "still the same reference after the options flip");
  assert.deepEqual(Object.keys(target.models), [secondCombo], "exactly the fresh enabled set remains");
  assert.equal(target.models[secondCombo].reasoning, true);
});

// ---- config() model declarations -------------------------------------------

describe("config() model declarations", () => {
  it("declares each configured pair model with reasoning and a single max variant", async (t) => {
    const dir = tempDir(t);
    // modelsCatalog:false keeps config() free of side effects.
    const plugin = await SwarmPlugin(
      {
        magpie: {},
        modelsCatalog: false,
        modelsCatalogFile: path.join(dir, "models.js"),
        updateCheck: false,
      },
      { pairs: [{ lead: "dumate/kimi-k31", worker: "workbuddy/hy4flash" }] },
    );
    const config = {};
    await plugin.config(config);
    const models = config.provider.swarm.models;
    const combo = pairComboId("dumate/kimi-k31", "workbuddy/hy4flash");
    assert.deepEqual(Object.keys(models), [combo], "the configured combo registers under its derived call id");
    const swarm = models[combo];
    assert.equal(swarm.reasoning, true);
    assert.deepEqual(swarm.variants, { max: {} });
  });

  it("logs a bare-name / routing-group Lead miss against a hit snapshot; qualified misses stay silent", async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "models.js");
    fs.writeFileSync(
      file,
      renderModelsJs([
        { id: "group/team-pool", provider: "group", model: "team-pool", name: "Team Pool", context: 2_000_000, output: 32_000, input: ["text"] },
        { id: "p/known", provider: "p", model: "known", name: "Known", context: 100_000, output: 4_000, input: ["text"] },
      ]),
      "utf8",
    );
    const logs = [];
    const plugin = await SwarmPlugin(
      { magpie: { log: (message) => logs.push(message) }, modelsCatalog: false, modelsCatalogFile: file, updateCheck: false },
      {
        pairs: [
          { lead: "team-pol", worker: "p/known" },
          { lead: "group/nope", worker: "p/known" },
          { lead: "p/absent", worker: "p/known" },
          { lead: "team-pool", worker: "p/known" },
        ],
      },
    );
    const config = {};
    await plugin.config(config);
    const misses = logs.filter((message) => message.includes("查无条目"));
    assert.deepEqual(
      misses.map((message) => message.match(/"([^"]+)"/)?.[1]).sort(),
      ["group/nope", "team-pol"],
      "bare-name and routing-group ref misses log the ref verbatim; a qualified miss and a hit stay silent",
    );
    const models = config.provider.swarm.models;
    assert.deepEqual(models[pairComboId("team-pol", "p/known")].limit, { context: 200_000, output: 8_192 }, "a miss still declares the defaults");
    assert.deepEqual(models[pairComboId("team-pool", "p/known")].limit, { context: 2_000_000, output: 32_000 }, "a hit still declares the catalog window");
  });

  const declaredModel = async (t, modelsCatalogFile) => {
    const plugin = await SwarmPlugin(
      { magpie: {}, modelsCatalog: false, modelsCatalogFile, updateCheck: false },
      { pairs: [{ lead: "dumate/kimi-k31", worker: "workbuddy/hy4flash" }] },
    );
    t.after(async () => {
      await plugin.dispose();
    });
    const config = {};
    await plugin.config(config);
    return config.provider.swarm.models[pairComboId("dumate/kimi-k31", "workbuddy/hy4flash")];
  };

  it("wires limit/maxContext/modalities from the Lead's catalog entry into the registered declaration", async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "models.js");
    writeModelsFile(
      file,
      renderModelsJs([
        {
          id: "dumate/kimi-k31",
          provider: "dumate",
          model: "kimi-k31",
          name: "kimi-k31",
          context: 1_000_000,
          output: 64_000,
          maxContext: 2_000_000,
          input: ["text", "image"],
        },
      ]),
    );
    const model = await declaredModel(t, file);
    assert.deepEqual(model.limit, { context: 1_000_000, output: 64_000 }, "limit.context/limit.output come from the Lead's catalog window");
    assert.equal(model.maxContext, 2_000_000, "maxContext comes from the catalog entry (greater than the context limit)");
    assert.deepEqual(model.modalities.input, ["text", "image"], "modalities.input comes from the Lead's catalog input");
  });

  it("falls back to 200000/8192, no maxContext key and text-only input without a snapshot", async (t) => {
    const dir = tempDir(t);
    const model = await declaredModel(t, path.join(dir, "absent.js"));
    assert.deepEqual(model.limit, { context: 200_000, output: 8_192 }, "no snapshot -> the historical defaults");
    assert.equal("maxContext" in model, false, "no snapshot -> the declaration carries no maxContext key");
    assert.deepEqual(model.modalities.input, ["text"], "no snapshot -> text-only input");
  });

  it("derives variants from the Lead catalog entry's reasoning levels", async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "models.js");
    // The snapshot the refresher writes from /v1/models rows.
    writeModelsFile(
      file,
      renderModelsJs(
        catalogFromModelsPayload(
          payload([
            { id: "dumate/kimi-k31", context_length: 1_000_000, reasoning: true, reasoning_levels: ["low", " high ", "low", "max"] },
            { id: "workbuddy/hy4flash", reasoning: true, reasoning_levels: ["minimal"] },
          ]),
        ),
      ),
    );
    const model = await declaredModel(t, file);
    assert.equal(model.reasoning, true);
    assert.deepEqual(model.variants, { low: {}, high: {}, max: {} }, "the Lead's levels become the variants");
    assert.deepEqual(Object.keys(model.variants), ["low", "high", "max"], "in the catalog's order");
    assert.deepEqual(AUTO_MODEL.variants, { max: {} }, "AUTO_MODEL itself is not rewritten");
  });

  it("keeps the single max variant when the Lead's catalog entry has no reasoning levels", async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "models.js");
    writeModelsFile(
      file,
      renderModelsJs([
        { id: "dumate/kimi-k31", provider: "dumate", model: "kimi-k31", name: "kimi-k31", context: 1_000_000, output: 64_000, input: ["text"] },
        {
          id: "workbuddy/hy4flash",
          provider: "workbuddy",
          model: "hy4flash",
          name: "hy4flash",
          context: 100_000,
          output: 8_000,
          input: ["text"],
          reasoningLevels: ["low", "high"],
        },
      ]),
    );
    const model = await declaredModel(t, file);
    assert.deepEqual(model.limit, { context: 1_000_000, output: 64_000 }, "the Lead entry is a catalog hit");
    assert.deepEqual(model.variants, { max: {} }, "no Lead levels -> {max:{}}; the Worker's levels are not used");
  });
});
