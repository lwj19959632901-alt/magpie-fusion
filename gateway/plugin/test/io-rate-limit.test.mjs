// Options re-read semantics (0.23.0, native options; Swarm-only since 0.26.0):
// an unknown call id forces a live options reload, rate-limited to
// UNKNOWN_REFRESH_MIN_INTERVAL_MS so repeated bad ids cannot amplify IO; a
// KNOWN id's request compares the options signature and picks a change up
// immediately. readOptionArray prefers magpie.option() (the host's live option
// store) and falls back to the factory options argument when the host has no
// option hook.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import SwarmPlugin, { UNKNOWN_REFRESH_MIN_INTERVAL_MS } from "../index.mjs";
import { pairComboId } from "../pairs.mjs";

const LEAD = "opt/lead";
const WORKER = "opt/worker";
const COMBO = pairComboId(LEAD, WORKER);

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-io-rate-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * `live` is the host's live option cell: magpie.option() reads from it, so a
 * test flips the saved config the way the host's options.set would. When
 * `live` is null the magpie stub has no option hook and the factory options
 * argument is the fallback.
 */
async function makePlugin(t, { clockRef, live, options }) {
  const dir = tempDir(t);
  const builds = [];
  const reads = [];
  const magpie = { log() {} };
  if (live) magpie.option = (_provider, name) => {
    reads.push(name);
    return live[name];
  };
  const plugin = await SwarmPlugin(
    {
      magpie,
      modelsCatalogFile: path.join(dir, "models.js"),
      modelsCatalog: false,
      now: () => clockRef.value,
      createEngine(engineOptions) {
        builds.push(engineOptions.leadModels);
        return { respond: async () => new Response("ok"), close() {} };
      },
    },
    options,
  );
  t.after(() => plugin.dispose());
  const installed = await plugin.auth.loader(async () => ({ type: "api", key: "local" }));
  const ask = (model) =>
    installed.fetch("http://127.0.0.1:1/swarm/v1/messages", {
      method: "POST",
      body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content: "hi" }] }),
    });
  return { plugin, builds, ask, reads };
}

test("unknown-id force refresh is rate-limited; a known id picks an options change up immediately", async (t) => {
  assert.ok(UNKNOWN_REFRESH_MIN_INTERVAL_MS >= 500 && UNKNOWN_REFRESH_MIN_INTERVAL_MS <= 1000);
  const clockRef = { value: 100_000 };
  const live = { pairs: [{ lead: LEAD, worker: WORKER }] };
  const { builds, ask, reads } = await makePlugin(t, { clockRef, live, options: {} });

  // An unknown id performs the forced options reload once, then refuses with
  // the 400 contract: the refusal names the configured call id, and never
  // builds an engine.
  const first = await ask("swarm/fusion");
  assert.equal(first.status, 400);
  const firstBody = await first.json();
  assert.equal(firstBody.error.code, "swarm_mode_not_configured");
  assert.match(firstBody.error.message, /Swarm 没有这个调用 id 对应的组合/);
  assert.ok(firstBody.error.message.includes(`已配置的调用 id：${COMBO}`), "the configured derived id is named");
  assert.equal(builds.length, 0, "refused ids never build an engine");
  const readsAfterFirst = reads.length;

  // Inside the window repeated unknown ids do NOT force another options
  // reload: each request still does its one signature read, but no extra
  // forced read on top.
  clockRef.value += 100;
  assert.equal((await ask("swarm/fusion")).status, 400);
  assert.equal((await ask("nope")).status, 400);
  assert.equal(reads.length, readsAfterFirst + 2, "only the per-request signature reads inside the window");

  // Once the interval elapses, the next unknown id forces one extra reload.
  clockRef.value = 100_000 + UNKNOWN_REFRESH_MIN_INTERVAL_MS;
  const beforeWindowClose = reads.length;
  assert.equal((await ask("swarm/fusion")).status, 400);
  assert.equal(reads.length, beforeWindowClose + 3, "signature read + forced reload (signature + load)");
  assert.equal(builds.length, 0);

  // A known id compares the options signature per request: an options.set is
  // picked up immediately (new lead -> new engine). 0.28.0: a model change
  // also moves the derived call id, so the new combo id is unknown until the
  // next allowed forced reload (the window is the same one as above).
  live.pairs = [{ lead: "p/lead-two", worker: "p/worker" }];
  clockRef.value += UNKNOWN_REFRESH_MIN_INTERVAL_MS + 10;
  assert.equal((await ask("lead-two+worker")).status, 200);
  assert.deepEqual(builds, [["p/lead-two"]]);

  // The signature is structural, not referential: a deep-equal re-save (same
  // JSON, new array) does not rebuild the engine.
  live.pairs = [{ lead: "p/lead-two", worker: "p/worker" }];
  clockRef.value += 10;
  assert.equal((await ask("lead-two+worker")).status, 200);
  assert.equal(builds.length, 1, "a deep-equal options write keeps the engine");
});

test("mode ids: legacy weave/fusion prefixes and unknown modes refuse as unknown, never unconfigured", async (t) => {
  const clockRef = { value: 100_000 };
  const live = { pairs: [{ lead: LEAD, worker: WORKER }] };
  const { builds, ask } = await makePlugin(t, { clockRef, live, options: {} });
  for (const id of ["weave/fusion", "weave/advisor", "swarm/fusion", "swarm/advisor", "weave/whatever"]) {
    const res = await ask(id);
    assert.equal(res.status, 400, id);
    const body = await res.json();
    assert.equal(body.error.code, "swarm_mode_not_configured", id);
    assert.match(body.error.message, /Swarm 没有这个调用 id 对应的组合/, id);
    assert.doesNotMatch(body.error.message, /还没有配置|已停用/, id);
  }
  assert.equal(builds.length, 0, "refused ids never build an engine");
});

test("readOptionArray: magpie.option() wins while it returns an array; the factory options are the fallback", async (t) => {
  const clockRef = { value: 100_000 };
  const live = { pairs: [{ workflow: "swarm", lead: "p/live-lead", worker: "p/worker" }] };
  const options = { pairs: [{ lead: LEAD, worker: WORKER }] };
  const { builds, ask } = await makePlugin(t, { clockRef, live, options });

  // The live cell wins over the factory options.
  assert.equal((await ask("live-lead+worker")).status, 200);
  assert.deepEqual(builds, [["p/live-lead"]]);

  // A host without a live array for the key (option() returns something else)
  // falls back to the factory options at the next refresh.
  delete live.pairs;
  clockRef.value += UNKNOWN_REFRESH_MIN_INTERVAL_MS;
  assert.equal((await ask("nope")).status, 400); // unknown id forces the refresh
  assert.equal((await ask(COMBO)).status, 200, "no live array -> the factory options serve");
  assert.deepEqual(builds.at(-1), [LEAD]);
});