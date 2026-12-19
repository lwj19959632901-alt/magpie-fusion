// Unknown-model force-refresh rate limit: repeated bad model ids must not
// trigger a full pairs reload per request, while a real pairs-file change is
// still picked up immediately through the stat-gated revision check.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import FusionPlugin, { UNKNOWN_REFRESH_MIN_INTERVAL_MS } from "../index.mjs";
import { writePairsDocumentAtomic } from "../pairs.mjs";

const LEAD = "file/lead";
const WORKER = "file/worker";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-io-rate-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function makePlugin(t, { clockRef, options }) {
  const dir = tempDir(t);
  const pairsFile = path.join(dir, "pairs.json");
  fs.writeFileSync(pairsFile, JSON.stringify({ pairs: [{ id: "auto", lead: LEAD, worker: WORKER }] }), "utf8");
  const builds = [];
  const plugin = await FusionPlugin(
    {
      magpie: { log() {} },
      pairsFile,
      pairsFeedFile: path.join(dir, "pairs.js"),
      modelsCatalogFile: path.join(dir, "models.js"),
      modelsCatalog: false,
      controlService: false,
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
    installed.fetch("http://127.0.0.1:1/fusion/v1/messages", {
      method: "POST",
      body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content: "hi" }] }),
    });
  return { plugin, pairsFile, builds, ask };
}

test("unknown-id force refresh is rate-limited but a real file change refreshes immediately", async (t) => {
  assert.ok(UNKNOWN_REFRESH_MIN_INTERVAL_MS >= 500 && UNKNOWN_REFRESH_MIN_INTERVAL_MS <= 1000);
  const clockRef = { value: 100_000 };
  const options = { leadModel: "p/lead-one", workerModel: "p/worker" };
  const { pairsFile, builds, ask } = await makePlugin(t, { clockRef, options });

  // First unknown id performs the forced options reload once.
  assert.equal((await ask("ghost")).status, 200);
  assert.deepEqual(builds, [["p/lead-one"]]);

  // Options change without a file edit: inside the window the forced refresh
  // is skipped, so repeated unknown ids never rebuild the engine.
  options.leadModel = "p/lead-two";
  clockRef.value += 100;
  assert.equal((await ask("ghost")).status, 200);
  assert.equal((await ask("another-ghost")).status, 200);
  assert.equal((await ask("third-ghost")).status, 200);
  assert.equal(builds.length, 1, "repeated unknown-id requests inside the window performed no forced refresh");

  // Just before the window closes the guard still holds.
  clockRef.value = 100_000 + UNKNOWN_REFRESH_MIN_INTERVAL_MS - 1;
  assert.equal((await ask("still-ghost")).status, 200);
  assert.equal(builds.length, 1);

  // Once the interval elapses, the next unknown id forces a reload and the
  // options change is picked up.
  clockRef.value = 100_000 + UNKNOWN_REFRESH_MIN_INTERVAL_MS;
  assert.equal((await ask("ghost")).status, 200);
  assert.equal(builds.length, 2);
  assert.deepEqual(builds[1], ["p/lead-two"]);

  // A real file change inside a fresh window refreshes immediately: the new
  // "ghost" pair resolves directly through the stat change, no wait needed.
  clockRef.value += 10;
  writePairsDocumentAtomic(pairsFile, {
    schemaVersion: 2,
    hot: true,
    pairs: [
      { id: "auto", lead: LEAD, worker: WORKER },
      { id: "ghost", lead: "p/file-lead", worker: "p/file-worker" },
    ],
  });
  assert.equal((await ask("ghost")).status, 200);
  assert.equal(builds.length, 3, "the file change was detected at the next request");
  assert.equal(builds[2][0], "p/file-lead", "the new pair's lead is the primary route");
});
