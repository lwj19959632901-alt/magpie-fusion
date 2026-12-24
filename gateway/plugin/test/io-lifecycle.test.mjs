// Plugin lifecycle / leak tests: engine.close() must always close its store,
// and plugin.dispose() must close every cached engine (including retired ones
// still draining) exactly once without letting one failure skip the others.
// 0.23.0: the fixtures seed the plugin through a LIVE options cell (the object
// magpie.option() reads), the same shape the host's options.set persists.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import SwarmPlugin from "../index.mjs";
import { createSwarmEngine } from "../engine.mjs";
import { currentMagpieSession } from "../routes.mjs";
import { pairComboId } from "../pairs.mjs";

const LEAD = "dumate/kimi-k31";
const WORKER = "workbuddy/hy4flash";
const COMBO = pairComboId(LEAD, WORKER);

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-io-lifecycle-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function pairsDoc(lead = LEAD, worker = WORKER, extra = []) {
  return [{ lead, worker }, ...extra];
}

async function makePlugin(t, { createEngine, pairs = pairsDoc(), input = {} } = {}) {
  const dir = tempDir(t);
  // The live options cell: magpie.option() reads it, and tests flip it the way
  // the host's options.set would.
  const live = { pairs };
  const magpie = { log() {}, option: (_provider, name) => live[name], ...(input.magpie ?? {}) };
  const plugin = await SwarmPlugin(
    {
      ...input,
      magpie,
      modelsCatalogFile: path.join(dir, "models.js"),
      modelsCatalog: false,
      ...(createEngine ? { createEngine } : {}),
    },
    {},
  );
  t.after(() => plugin.dispose());
  return { dir, live, plugin };
}

async function installedFetch(plugin) {
  const installed = await plugin.auth.loader(async () => ({ type: "api", key: "local" }));
  return installed.fetch;
}

const ask = (fetchImpl, model = COMBO) =>
  fetchImpl("http://127.0.0.1:1/swarm/v1/messages", {
    method: "POST",
    body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content: "hi" }] }),
  });

// ---- engine.close() --------------------------------------------------------

test("engine.close(): a throwing coordinator.close still closes the store and surfaces the error", () => {
  const store = { closed: 0, close() { this.closed += 1; } };
  const lines = [];
  const engine = createSwarmEngine({
    leadModel: LEAD,
    workerModel: WORKER,
    store,
    callLlm: async () => ({ content: [] }),
    swarmFactory: () => ({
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
  const engine = createSwarmEngine({
    leadModel: LEAD,
    workerModel: WORKER,
    store,
    callLlm: async () => ({ content: [] }),
    swarmFactory: () => ({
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
  const engine = createSwarmEngine({
    leadModel: LEAD,
    workerModel: WORKER,
    store,
    callLlm: async () => ({ content: [] }),
    swarmFactory: () => ({
      close() {
        coordinatorClosed += 1;
      },
    }),
  });
  engine.close();
  assert.equal(coordinatorClosed, 1);
  assert.equal(store.closed, 1);
});

// ---- engine construction failure -------------------------------------------

test("engine construction failure closes a self-built store so the db file stays deletable", (t) => {
  const dir = tempDir(t);
  const dbFile = path.join(dir, "construction-failure.db");
  assert.throws(
    () =>
      createSwarmEngine({
        leadModel: LEAD,
        workerModel: WORKER,
        dbFile,
        callLlm: async () => ({ content: [] }),
        swarmFactory() {
          throw new Error("swarmFactory boom");
        },
      }),
    /swarmFactory boom/,
  );
  // A leaked SQLite handle keeps the db file locked (Windows): the delete must
  // succeed right here, without force — the tempDir force:true cleanup would
  // otherwise mask the leak.
  fs.rmSync(dbFile);
  assert.equal(fs.existsSync(dbFile), false, "store handle was released on construction failure");
});

test("engine construction failure leaves an injected options.store open (the caller owns it)", () => {
  const store = {
    closed: 0,
    close() {
      this.closed += 1;
    },
  };
  assert.throws(
    () =>
      createSwarmEngine({
        leadModel: LEAD,
        workerModel: WORKER,
        store,
        callLlm: async () => ({ content: [] }),
        swarmFactory() {
          throw new Error("swarmFactory boom");
        },
      }),
    /swarmFactory boom/,
  );
  assert.equal(store.closed, 0, "an injected store is never closed by a failed construction");
});

// ---- plugin.dispose() engine cleanup --------------------------------------

test("dispose: closes retired engines still draining even after a newer generation replaced the cache entry", async (t) => {
  const closes = new Map();
  let generation = 0;
  const { plugin, live } = await makePlugin(t, {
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
  const active = await ask(fetchImpl, COMBO);
  assert.equal(active.status, 200);
  assert.equal(generation, 1);

  // New generation replaces the cache entry while gen 1 is still draining:
  // the host's options.set lands in the live cell; a new combo id is unknown
  // to the stale pairsState, so the forced reload refreshes it immediately.
  live.pairs = pairsDoc("p/new-lead", "p/new-worker");
  const next = await ask(fetchImpl, "new-lead+new-worker");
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

test("retire: an engine retired with in-flight requests logs one drain line naming the id and count", async (t) => {
  const logs = [];
  const streams = [];
  const { plugin, live } = await makePlugin(t, {
    input: {
      magpie: {
        log(line) {
          logs.push(line);
        },
      },
    },
    createEngine() {
      return {
        async respond() {
          const encoder = new TextEncoder();
          return new Response(
            new ReadableStream({
              start(controller) {
                streams.push(() => {
                  controller.enqueue(encoder.encode("ok"));
                  controller.close();
                });
              },
            }),
            { status: 200, headers: { "content-type": "text/plain" } },
          );
        },
        close() {},
      };
    },
  });
  const fetchImpl = await installedFetch(plugin);
  const active = await ask(fetchImpl, COMBO);
  assert.equal(active.status, 200);

  // The options flip retires gen 1 while its response body is still open.
  live.pairs = pairsDoc("p/new-lead", "p/new-worker");
  const next = await ask(fetchImpl, "new-lead+new-worker");
  assert.equal(next.status, 200);
  const drainLines = logs.filter((line) => /已退役，等待 1 个在途请求排空后关闭/.test(line));
  assert.equal(drainLines.length, 1, "exactly one drain line per retirement (re-requests while draining do not repeat it)");
  assert.ok(drainLines[0].includes(COMBO), "the line names the retired engine id");

  streams[0]();
  assert.equal(await active.text(), "ok");
  streams[1]();
  assert.equal(await next.text(), "ok");
  // Everything drained before dispose: no forced-close line.
  await plugin.dispose();
  assert.equal(logs.filter((line) => /强制关闭/.test(line)).length, 0);
});

test("dispose: a bounded drain that expires with in-flight requests logs the forced close", async (t) => {
  const logs = [];
  const { plugin } = await makePlugin(t, {
    input: {
      disposeDrainMs: 30,
      magpie: {
        log(line) {
          logs.push(line);
        },
      },
    },
    createEngine() {
      return {
        async respond() {
          // Never enqueues: the body stays open, so the lease never releases.
          return new Response(new ReadableStream({ start() {} }), {
            status: 200,
            headers: { "content-type": "text/plain" },
          });
        },
        abortActive() {},
        close() {},
      };
    },
  });
  const fetchImpl = await installedFetch(plugin);
  const active = await ask(fetchImpl, COMBO);
  assert.equal(active.status, 200);
  await plugin.dispose();
  const lines = logs.filter((line) => /排空等待 30ms 超时，强制关闭 1 个引擎/.test(line));
  assert.equal(lines.length, 1, "the expired bounded drain logs the forced close once");
  await active.body.cancel();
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

// ---- Magpie routing adaptation ---------------------------------------------

test("routing load: reports per-model concurrency percentage while responses are open", async (t) => {
  const reports = [];
  const streams = [];
  const OTHER = "b-lead+b-worker";
  const { plugin } = await makePlugin(t, {
    pairs: pairsDoc(LEAD, WORKER, [{ workflow: "swarm", lead: "p/b-lead", worker: "p/b-worker" }]),
    input: {
      magpie: {
        log() {},
        load(provider, loads) {
          reports.push({ provider, loads });
          return Object.keys(loads).length;
        },
      },
    },
    createEngine() {
      return {
        async respond() {
          const encoder = new TextEncoder();
          const stream = new ReadableStream({
            start(controller) {
              streams.push(() => {
                controller.enqueue(encoder.encode("ok"));
                controller.close();
              });
            },
          });
          return new Response(stream, { status: 200, headers: { "content-type": "text/plain" } });
        },
        close() {},
      };
    },
  });
  const fetchImpl = await installedFetch(plugin);
  const first = await ask(fetchImpl, COMBO);
  const second = await ask(fetchImpl, COMBO);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual(reports, [
    { provider: "swarm", loads: { [COMBO]: 50 } },
    { provider: "swarm", loads: { [COMBO]: 100 } },
  ]);

  streams[0]();
  assert.equal(await first.text(), "ok");
  assert.deepEqual(reports[2], { provider: "swarm", loads: { [COMBO]: 50 } });
  streams[1]();
  assert.equal(await second.text(), "ok");
  assert.deepEqual(reports[3], { provider: "swarm", loads: { [COMBO]: 0 } });

  // Another combo reports under its own derived model id.
  const swarm = await ask(fetchImpl, OTHER);
  assert.equal(swarm.status, 200);
  assert.deepEqual(reports[4], { provider: "swarm", loads: { [OTHER]: 50 } });
  streams[2]();
  assert.equal(await swarm.text(), "ok");
  assert.deepEqual(reports[5], { provider: "swarm", loads: { [OTHER]: 0 } });
});

test("routing load: an engine failure releases the slot and reports idle", async (t) => {
  const reports = [];
  let fail = true;
  const { plugin } = await makePlugin(t, {
    input: {
      magpie: {
        log() {},
        load(_provider, loads) {
          reports.push(loads);
          return Object.keys(loads).length;
        },
      },
    },
    createEngine() {
      return {
        async respond() {
          if (fail) throw new Error("engine boom");
          return new Response("ok", { status: 200 });
        },
        close() {},
      };
    },
  });
  const fetchImpl = await installedFetch(plugin);
  const failed = await ask(fetchImpl, COMBO);
  assert.equal(failed.status, 500);
  assert.deepEqual(reports, [{ [COMBO]: 50 }, { [COMBO]: 0 }]);

  fail = false;
  const served = await ask(fetchImpl, COMBO);
  assert.equal(served.status, 200);
  assert.equal(await served.text(), "ok");
  assert.deepEqual(reports.slice(2), [{ [COMBO]: 50 }, { [COMBO]: 0 }]);
});

test("routing load: a throwing magpie.load does not break requests and logs once", async (t) => {
  const logs = [];
  let calls = 0;
  const { plugin } = await makePlugin(t, {
    input: {
      magpie: {
        log(line) {
          logs.push(line);
        },
        load() {
          calls += 1;
          throw new TypeError("bad load");
        },
      },
    },
    createEngine() {
      return {
        async respond() {
          return new Response("ok", { status: 200 });
        },
        close() {},
      };
    },
  });
  const fetchImpl = await installedFetch(plugin);
  const res = await ask(fetchImpl, COMBO);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "ok");
  assert.equal(calls, 2, "acquire and release both attempted the report");
  assert.equal(logs.filter((line) => /magpie\.load failed/.test(line)).length, 1);
  assert.equal(logs.filter((line) => /bad load/.test(line)).length, 1);
});

test("routing session: the incoming x-magpie-session reaches engine.respond async context", async (t) => {
  const seen = [];
  const { plugin } = await makePlugin(t, {
    createEngine() {
      return {
        async respond() {
          const before = currentMagpieSession();
          await Promise.resolve();
          seen.push([before, currentMagpieSession()]);
          return new Response("ok", { status: 200 });
        },
        close() {},
      };
    },
  });
  const fetchImpl = await installedFetch(plugin);
  const withSession = await fetchImpl("http://127.0.0.1:1/swarm/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-magpie-session": "sess-plugin-1" },
    body: JSON.stringify({ model: COMBO, stream: false, messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(withSession.status, 200);
  await withSession.text();

  const withoutSession = await ask(fetchImpl, COMBO);
  assert.equal(withoutSession.status, 200);
  await withoutSession.text();
  assert.deepEqual(seen, [
    ["sess-plugin-1", "sess-plugin-1"],
    ["", ""],
  ]);
});
