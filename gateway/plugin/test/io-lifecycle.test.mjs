// Plugin lifecycle / leak tests: engine.close() must always close its store,
// and plugin.dispose() must close every cached engine (including retired ones
// still draining) exactly once without letting one failure skip the others.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import FusionPlugin from "../index.mjs";
import { createFusionEngine } from "../engine.mjs";
import { writePairsDocumentAtomic } from "../pairs.mjs";

const LEAD = "dumate/kimi-k31";
const WORKER = "workbuddy/hy4flash";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-io-lifecycle-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function hotDoc(lead = LEAD, worker = WORKER, extra = []) {
  return { schemaVersion: 2, hot: true, pairs: [{ id: "auto", lead, worker }, ...extra] };
}

async function makePlugin(t, { createEngine, pairs = hotDoc(), input = {} } = {}) {
  const dir = tempDir(t);
  const pairsFile = path.join(dir, "pairs.json");
  writePairsDocumentAtomic(pairsFile, pairs);
  const plugin = await FusionPlugin(
    {
      magpie: { log() {} },
      pairsFile,
      pairsFeedFile: path.join(dir, "pairs.js"),
      modelsCatalogFile: path.join(dir, "models.js"),
      modelsCatalog: false,
      controlService: false,
      ...(createEngine ? { createEngine } : {}),
      ...input,
    },
    {},
  );
  t.after(() => plugin.dispose());
  return { dir, pairsFile, plugin };
}

async function installedFetch(plugin) {
  const installed = await plugin.auth.loader(async () => ({ type: "api", key: "local" }));
  return installed.fetch;
}

const ask = (fetchImpl, model = "auto") =>
  fetchImpl("http://127.0.0.1:1/fusion/v1/messages", {
    method: "POST",
    body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content: "hi" }] }),
  });

// ---- engine.close() --------------------------------------------------------

test("engine.close(): a throwing coordinator.close still closes the store and surfaces the error", () => {
  const store = { closed: 0, close() { this.closed += 1; } };
  const lines = [];
  const engine = createFusionEngine({
    leadModel: LEAD,
    workerModel: WORKER,
    store,
    callLlm: async () => ({ content: [] }),
    coordinatorFactory: () => ({
      close() {
        throw new Error("coordinator boom");
      },
    }),
    log: (line) => lines.push(line),
  });
  assert.throws(() => engine.close(), /coordinator boom/);
  assert.equal(store.closed, 1, "store.close() ran despite coordinator.close() throwing");
  assert.ok(lines.some((line) => /coordinator close failed.*coordinator boom/.test(line)));
});

test("engine.close(): both halves are attempted even when both throw; the first error is surfaced", () => {
  const store = {
    closes: 0,
    close() {
      this.closes += 1;
      throw new Error("store boom");
    },
  };
  const lines = [];
  let coordinatorClosed = 0;
  const engine = createFusionEngine({
    leadModel: LEAD,
    workerModel: WORKER,
    store,
    callLlm: async () => ({ content: [] }),
    coordinatorFactory: () => ({
      close() {
        coordinatorClosed += 1;
        throw new Error("coordinator boom");
      },
    }),
    log: (line) => lines.push(line),
  });
  assert.throws(() => engine.close(), /coordinator boom/);
  assert.equal(coordinatorClosed, 1);
  assert.equal(store.closes, 1, "store.close() was attempted");
  assert.ok(lines.some((line) => /store close failed.*store boom/.test(line)));
});

test("engine.close(): healthy coordinator reaches store.close()", () => {
  const store = { closed: 0, close() { this.closed += 1; } };
  let coordinatorClosed = 0;
  const engine = createFusionEngine({
    leadModel: LEAD,
    workerModel: WORKER,
    store,
    callLlm: async () => ({ content: [] }),
    coordinatorFactory: () => ({
      close() {
        coordinatorClosed += 1;
      },
    }),
  });
  engine.close();
  assert.equal(coordinatorClosed, 1);
  assert.equal(store.closed, 1);
});

// ---- plugin.dispose() engine cleanup --------------------------------------

test("dispose: closes every cached engine once, in parallel-safe order, and is idempotent", async (t) => {
  const closes = new Map();
  const { plugin } = await makePlugin(t, {
    pairs: hotDoc(LEAD, WORKER, [{ id: "beta", lead: "p/b-lead", worker: "p/b-worker" }]),
    createEngine(options) {
      const id = options.leadModels[0];
      closes.set(id, 0);
      return {
        respond: async () => new Response("ok"),
        close() {
          closes.set(id, (closes.get(id) ?? 0) + 1);
        },
      };
    },
  });
  const fetchImpl = await installedFetch(plugin);
  assert.equal((await ask(fetchImpl, "auto")).status, 200);
  assert.equal((await ask(fetchImpl, "beta")).status, 200);
  assert.equal(closes.size, 2);
  assert.deepEqual([...closes.values()], [0, 0]);

  await plugin.dispose();
  assert.deepEqual([...closes.values()], [1, 1], "each cached engine closed exactly once");
  await plugin.dispose();
  await plugin.dispose();
  assert.deepEqual([...closes.values()], [1, 1], "repeated dispose does not close engines again");
});

test("dispose: one engine.close() throwing does not prevent the others from closing", async (t) => {
  const closed = [];
  const { plugin } = await makePlugin(t, {
    pairs: hotDoc(LEAD, WORKER, [{ id: "beta", lead: "p/b-lead", worker: "p/b-worker" }]),
    createEngine(options) {
      const id = options.leadModels[0];
      return {
        respond: async () => new Response("ok"),
        close() {
          closed.push(id);
          if (id === LEAD) throw new Error("auto close boom");
        },
      };
    },
  });
  const fetchImpl = await installedFetch(plugin);
  assert.equal((await ask(fetchImpl, "auto")).status, 200);
  assert.equal((await ask(fetchImpl, "beta")).status, 200);
  await plugin.dispose();
  assert.deepEqual(closed.sort(), [LEAD, "p/b-lead"].sort(), "both engines were attempted");
  await plugin.dispose();
  assert.equal(closed.length, 2, "second dispose is a no-op");
});

test("dispose: closes retired engines still draining even after a newer generation replaced the cache entry", async (t) => {
  const closes = new Map();
  let generation = 0;
  const { plugin, pairsFile } = await makePlugin(t, {
    createEngine() {
      generation += 1;
      const gen = generation;
      closes.set(gen, 0);
      return {
        respond: async () =>
          gen === 1
            ? new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("open")); } }), {
                headers: { "content-type": "text/event-stream" },
              })
            : new Response("new"),
        close() {
          closes.set(gen, (closes.get(gen) ?? 0) + 1);
        },
      };
    },
  });
  const fetchImpl = await installedFetch(plugin);
  const active = await ask(fetchImpl, "auto");
  assert.equal(active.status, 200);
  assert.equal(generation, 1);

  // New generation replaces the cache entry while gen 1 is still draining.
  writePairsDocumentAtomic(pairsFile, hotDoc("p/new-lead", "p/new-worker"));
  const next = await ask(fetchImpl, "auto");
  assert.equal(await next.text(), "new");
  assert.equal(generation, 2);
  assert.equal(closes.get(1), 0, "retired gen 1 still owns an active body before dispose");

  await plugin.dispose();
  assert.equal(closes.get(1), 1, "dispose closes the retired gen 1 too");
  assert.equal(closes.get(2), 1, "and the current gen 2");
  await active.body.cancel();
  assert.equal(closes.get(1), 1, "lease release after dispose never double-closes");
  await plugin.dispose();
  assert.equal(closes.get(1), 1);
  assert.equal(closes.get(2), 1);
});

test("dispose: cancels the catalog refresher's pending timer", async (t) => {
  let fetched = 0;
  const { plugin } = await makePlugin(t, {
    input: {
      modelsCatalog: true,
      modelsCatalogFetch: async () => {
        fetched += 1;
        return { ok: true, status: 200, text: async () => JSON.stringify({ data: [] }) };
      },
    },
  });
  plugin.catalog.touch();
  await plugin.dispose();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(fetched, 0, "dispose dropped the scheduled catalog refresh");
});
