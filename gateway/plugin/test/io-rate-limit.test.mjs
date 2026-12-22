// Options re-read semantics (0.23.0, native options): an unknown call id
// forces a live options reload, rate-limited to UNKNOWN_REFRESH_MIN_INTERVAL_MS
// so repeated bad ids cannot amplify IO; a KNOWN id's request compares the
// options signature and picks a change up immediately. readOptionArray prefers
// magpie.option() (the host's live option store) and falls back to the factory
// options argument when the host has no option hook.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import FusionPlugin, { UNKNOWN_REFRESH_MIN_INTERVAL_MS } from "../index.mjs";

const LEAD = "opt/lead";
const WORKER = "opt/worker";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-io-rate-"));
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
  const magpie = { log() {} };
  if (live) magpie.option = (_provider, name) => live[name];
  const plugin = await FusionPlugin(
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
    installed.fetch("http://127.0.0.1:1/weave/v1/messages", {
      method: "POST",
      body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content: "hi" }] }),
    });
  return { plugin, builds, ask };
}

test("unknown-id force refresh is rate-limited; a known id picks an options change up immediately", async (t) => {
  assert.ok(UNKNOWN_REFRESH_MIN_INTERVAL_MS >= 500 && UNKNOWN_REFRESH_MIN_INTERVAL_MS <= 1000);
  const clockRef = { value: 100_000 };
  const live = { pairs: [{ id: "fusion", lead: LEAD, worker: WORKER }] };
  const { builds, ask } = await makePlugin(t, { clockRef, live, options: {} });

  // First unknown id performs the forced options reload once, then refuses
  // with the 400 contract: an unconfigured mode lists the configured ids.
  const first = await ask("swarm");
  assert.equal(first.status, 400);
  const firstBody = await first.json();
  assert.equal(firstBody.error.code, "weave_mode_not_configured");
  assert.match(firstBody.error.message, /swarm 模式还没有配置/);
  assert.match(firstBody.error.message, /已配置的调用 id：fusion/);

  // The saved options change (the host's options.set lands in the live cell):
  // inside the window the forced refresh is skipped, so the now-configured
  // swarm mode still refuses.
  live.pairs = [
    { id: "fusion", lead: LEAD, worker: WORKER },
    { id: "swarm", workflow: "swarm", lead: "p/lead-two", worker: "p/worker" },
  ];
  clockRef.value += 100;
  assert.equal((await ask("swarm")).status, 400);
  assert.equal((await ask("swarm")).status, 400);
  assert.equal(builds.length, 0, "refused ids never build an engine, refreshed or not");

  // Just before the window closes the guard still holds.
  clockRef.value = 100_000 + UNKNOWN_REFRESH_MIN_INTERVAL_MS - 1;
  assert.equal((await ask("swarm")).status, 400);
  assert.equal(builds.length, 0);

  // Once the interval elapses, the next unknown id forces a reload and the
  // saved options are picked up: swarm now serves.
  clockRef.value = 100_000 + UNKNOWN_REFRESH_MIN_INTERVAL_MS;
  assert.equal((await ask("swarm")).status, 200);
  assert.deepEqual(builds, [["p/lead-two"]]);

  // A KNOWN id compares the options signature per request: another options.set
  // inside a fresh window is picked up immediately (new lead -> new engine).
  live.pairs = [
    { id: "fusion", lead: LEAD, worker: WORKER },
    { id: "swarm", workflow: "swarm", lead: "p/lead-three", worker: "p/worker" },
  ];
  clockRef.value += 10;
  assert.equal((await ask("swarm")).status, 200);
  assert.equal(builds.length, 2, "the known-id signature check refreshed at the next request");
  assert.deepEqual(builds[1], ["p/lead-three"]);

  // The signature is structural, not referential: a deep-equal re-save (same
  // JSON, new array) does not rebuild the engine.
  live.pairs = [
    { id: "fusion", lead: LEAD, worker: WORKER },
    { id: "swarm", workflow: "swarm", lead: "p/lead-three", worker: "p/worker" },
  ];
  clockRef.value += 10;
  assert.equal((await ask("swarm")).status, 200);
  assert.equal(builds.length, 2, "a deep-equal options write keeps the engine");
});

test("readOptionArray: magpie.option() wins while it returns an array; the factory options are the fallback", async (t) => {
  const clockRef = { value: 100_000 };
  const live = { pairs: [{ id: "swarm", workflow: "swarm", lead: "p/live-lead", worker: "p/worker" }] };
  const options = { pairs: [{ id: "fusion", lead: LEAD, worker: WORKER }] };
  const { builds, ask } = await makePlugin(t, { clockRef, live, options });

  // The live cell wins over the factory options: swarm serves, fusion refuses.
  assert.equal((await ask("swarm")).status, 200);
  assert.deepEqual(builds, [["p/live-lead"]]);
  const fusion = await ask("fusion");
  assert.equal(fusion.status, 400, "the factory fallback is shadowed by the live array");

  // A host without a live array for the key (option() returns something else)
  // falls back to the factory options at the next refresh.
  delete live.pairs;
  clockRef.value += UNKNOWN_REFRESH_MIN_INTERVAL_MS;
  assert.equal((await ask("fusion")).status, 200, "no live array -> the factory options serve");
  assert.deepEqual(builds.at(-1), [LEAD]);
});
