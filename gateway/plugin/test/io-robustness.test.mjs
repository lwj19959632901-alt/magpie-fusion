// Robustness tests for the F3 lifecycle/streaming boundaries:
//   - control metadata write failures never break plugin load, hot save or dispose;
//   - invalid servicePort fails fast without retrying;
//   - EADDRINUSE on a non-Fusion owner rewrites online metadata to disabled;
//   - options-only edits reload known pairs and rebuild engines;
//   - route derivation notices are emitted once per pair state;
//   - dispose drains active requests with a bounded deadline and aborts turns;
//   - onSettled releases leases even when a response body is never consumed;
//   - SSE sink boundary fixes (writeHead after destroy/end, late JSON error head);
//   - jsonResponse content-length is recomputed from the actual body;
//   - pre/mid-turn aborts return 499 JSON; post-header failures emit an SSE error frame;
//   - public 500 responses do not leak internal error messages.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import FusionPlugin from "../index.mjs";
import { createFusionEngine, createSseSink } from "../engine.mjs";
import { readControlMetadata, writeControlMetadata } from "../control-service.mjs";
import { readPairsRevision, writePairsDocumentAtomic } from "../pairs.mjs";

const LEAD = "dumate/kimi-k31";
const WORKER = "workbuddy/hy4flash";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-io-robust-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function hotDoc(lead = LEAD, worker = WORKER, extra = []) {
  return { schemaVersion: 2, hot: true, pairs: [{ id: "auto", lead, worker }, ...extra] };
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

function fakeStore() {
  return { closed: 0, close() { this.closed += 1; } };
}

function makeEngine(coordinator, extra = {}) {
  return createFusionEngine({
    leadModel: LEAD,
    workerModel: WORKER,
    store: fakeStore(),
    callLlm: async () => ({ content: [] }),
    coordinatorFactory: () => coordinator,
    log: () => {},
    ...extra,
  });
}

// ---- control metadata / port validation -----------------------------------

test("control metadata write failures never reject plugin creation, hot save or dispose", async (t) => {
  const dir = tempDir(t);
  const pairsFile = path.join(dir, "pairs.json");
  const controlFile = path.join(dir, "control-dir");
  writePairsDocumentAtomic(pairsFile, hotDoc());
  // A directory at the metadata path makes every atomic write fail.
  fs.mkdirSync(controlFile);
  const logs = [];
  const plugin = await FusionPlugin(
    {
      magpie: {
        log: (line) => logs.push(line),
        option: (_provider, name) => (name === "servicePort" ? 0 : undefined),
      },
      pairsFile,
      controlFile,
      pairsFeedFile: path.join(dir, "pairs.js"),
      modelsCatalogFile: path.join(dir, "models.js"),
      modelsCatalog: false,
      controlService: true,
    },
    { servicePort: 0 },
  );
  t.after(() => plugin.dispose());
  assert.ok(plugin.controlService, "the service still binds when metadata cannot be written");
  assert.ok(logs.some((line) => /control metadata write failed/.test(line)));
  assert.equal(logs.some((line) => line.includes(controlFile)), false, "failure logs do not expose local paths");

  const service = plugin.controlService;
  const saved = await fetch(`http://127.0.0.1:${service.port}/pairs`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-fusion-token": service.token },
    body: JSON.stringify({
      pairs: [{ id: "auto", lead: "p/new-lead", worker: "p/new-worker" }],
      expectedRevision: readPairsRevision(pairsFile),
    }),
  });
  assert.equal(saved.status, 200, "onApplied metadata failures must not turn a save into 500");
  await plugin.dispose();
});

test("invalid servicePort fails fast without rejecting or scheduling retries", async (t) => {
  for (const badPort of ["not-a-port", 70_000, -1]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-io-robust-port-"));
    try {
      const pairsFile = path.join(dir, "pairs.json");
      const controlFile = path.join(dir, "control.js");
      writePairsDocumentAtomic(pairsFile, hotDoc());
      const logs = [];
      const plugin = await FusionPlugin(
        {
          magpie: {
            log: (line) => logs.push(line),
            option: (_provider, name) => (name === "servicePort" ? badPort : undefined),
          },
          pairsFile,
          controlFile,
          pairsFeedFile: path.join(dir, "pairs.js"),
          modelsCatalogFile: path.join(dir, "models.js"),
          modelsCatalog: false,
          controlService: true,
          controlServiceRetryMs: 25,
        },
        { servicePort: badPort },
      );
      assert.equal(plugin.controlService, null);
      assert.ok(logs.some((line) => /invalid servicePort/.test(line) && line.includes(String(badPort))));
      assert.deepEqual(readControlMetadata(controlFile), { ready: false, hot: true, port: null, bootstrapPath: "" });
      const before = logs.filter((line) => /invalid servicePort/.test(line)).length;
      await new Promise((resolve) => setTimeout(resolve, 70));
      assert.equal(
        logs.filter((line) => /invalid servicePort/.test(line)).length,
        before,
        "invalid ports never enter the retry loop",
      );
      await plugin.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("EADDRINUSE on a non-Fusion owner rewrites online metadata to conservative disabled", async (t) => {
  const blocker = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, service: "other-service", version: 1 }));
  });
  await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => blocker.close(resolve)));
  const port = blocker.address().port;
  const dir = tempDir(t);
  const pairsFile = path.join(dir, "pairs.json");
  const controlFile = path.join(dir, "control.js");
  writePairsDocumentAtomic(pairsFile, hotDoc());
  writeControlMetadata(controlFile, { ready: true, hot: true, port, bootstrapPath: "/ui/bootstrap" });
  const plugin = await FusionPlugin(
    {
      magpie: { log() {}, option: (_provider, name) => (name === "servicePort" ? port : undefined) },
      pairsFile,
      controlFile,
      pairsFeedFile: path.join(dir, "pairs.js"),
      modelsCatalogFile: path.join(dir, "models.js"),
      modelsCatalog: false,
      controlService: true,
      controlServiceRetryMs: 25,
    },
    { servicePort: port },
  );
  t.after(() => plugin.dispose());
  assert.equal(plugin.controlService, null);
  assert.deepEqual(
    readControlMetadata(controlFile),
    { ready: false, hot: true, port: null, bootstrapPath: "" },
    "online metadata must not survive a non-Fusion port owner",
  );
});

// ---- options-only hot reload + route cache --------------------------------

test("options-only change reloads a known pair and rebuilds its engine", async (t) => {
  const dir = tempDir(t);
  const pairsFile = path.join(dir, "pairs.json");
  fs.writeFileSync(pairsFile, JSON.stringify({ pairs: [{ id: "auto", lead: "file/lead", worker: "file/worker" }] }), "utf8");
  let optionLead = "opt/one";
  let optionWorker = "opt/w1";
  const builds = [];
  let closed = 0;
  const plugin = await FusionPlugin(
    {
      magpie: {
        log() {},
        option: (_provider, name) => {
          if (name === "leadModel") return optionLead;
          if (name === "workerModel") return optionWorker;
          return undefined;
        },
      },
      pairsFile,
      pairsFeedFile: path.join(dir, "pairs.js"),
      modelsCatalogFile: path.join(dir, "models.js"),
      modelsCatalog: false,
      controlService: false,
      createEngine(options) {
        builds.push(options.leadModels);
        return { respond: async () => new Response("ok"), close() { closed += 1; } };
      },
    },
    {},
  );
  t.after(() => plugin.dispose());
  const fetchImpl = await installedFetch(plugin);
  const first = await ask(fetchImpl, "auto");
  assert.equal(await first.text(), "ok");
  assert.deepEqual(builds, [["opt/one"]]);

  optionLead = "opt/two";
  optionWorker = "opt/w2";
  const second = await ask(fetchImpl, "auto");
  assert.equal(await second.text(), "ok");
  assert.deepEqual(builds, [["opt/one"], ["opt/two"]], "the options-only change rebuilt the known auto pair");
  assert.equal(closed, 1, "the replaced engine was retired and closed");
});

test("options-only pairs array change rebuilds the engine and direct options win over magpie.option", async (t) => {
  const dir = tempDir(t);
  const pairsFile = path.join(dir, "pairs.json");
  const options = {
    servicePort: 0,
    leadModel: "direct/lead",
    workerModel: "direct/worker",
  };
  const builds = [];
  const plugin = await FusionPlugin(
    {
      magpie: {
        log() {},
        option: (_provider, name) => {
          if (name === "leadModel") return "magpie/ignored";
          if (name === "workerModel") return "magpie/ignored-worker";
          return undefined;
        },
      },
      pairsFile,
      pairsFeedFile: path.join(dir, "pairs.js"),
      modelsCatalogFile: path.join(dir, "models.js"),
      modelsCatalog: false,
      controlService: false,
      createEngine(engineOptions) {
        builds.push(engineOptions.leadModels);
        return { respond: async () => new Response("ok"), close() {} };
      },
    },
    options,
  );
  t.after(() => plugin.dispose());
  const fetchImpl = await installedFetch(plugin);
  assert.equal(await (await ask(fetchImpl, "auto")).text(), "ok");
  assert.deepEqual(builds, [["direct/lead"]], "direct options outrank magpie.option");

  options.leadModel = "direct/two";
  assert.equal(await (await ask(fetchImpl, "auto")).text(), "ok");
  assert.deepEqual(builds, [["direct/lead"], ["direct/two"]]);

  options.pairs = [
    { id: "auto", lead: "pairs/lead", worker: "pairs/worker" },
    { id: "beta", lead: "pairs/beta", worker: "pairs/worker" },
  ];
  assert.equal(await (await ask(fetchImpl, "beta")).text(), "ok");
  assert.deepEqual(builds[2], ["pairs/beta", "pairs/lead"], "the options pairs array created beta with a derived fallback");
});

test("route derivation notices are emitted once per pair state and reused across requests", async (t) => {
  const dir = tempDir(t);
  const pairsFile = path.join(dir, "pairs.json");
  fs.writeFileSync(
    pairsFile,
    JSON.stringify({
      pairs: [
        { id: "auto", lead: "x/same", worker: "x/w" },
        { id: "beta", lead: "x/same", worker: "x/w" },
      ],
    }),
    "utf8",
  );
  const logs = [];
  const builds = [];
  const options = { leadModel: "x/same", workerModel: "x/w" };
  const plugin = await FusionPlugin(
    {
      magpie: { log: (line) => logs.push(line) },
      pairsFile,
      pairsFeedFile: path.join(dir, "pairs.js"),
      modelsCatalogFile: path.join(dir, "models.js"),
      modelsCatalog: false,
      controlService: false,
      createEngine(engineOptions) {
        builds.push(engineOptions.leadModels);
        return { respond: async () => new Response("ok"), close() {} };
      },
    },
    options,
  );
  t.after(() => plugin.dispose());
  const fetchImpl = await installedFetch(plugin);
  const noticeCount = () => logs.filter((line) => /自己的 lead/.test(line)).length;
  const initial = noticeCount();
  assert.ok(initial >= 2, "startup computed the derived routes once per pair");
  for (let i = 0; i < 3; i += 1) {
    assert.equal(await (await ask(fetchImpl, "auto")).text(), "ok");
  }
  assert.equal(noticeCount(), initial, "repeated requests never replay derivation notices");
  assert.equal(builds.length, 1, "the cached routes keep the engine cache key stable");

  options.leadModel = "x/other";
  assert.equal(await (await ask(fetchImpl, "auto")).text(), "ok");
  assert.deepEqual(builds.at(-1), ["x/other", "x/same"], "the options edit produced the new derived route list");
});

// ---- dispose / lease lifecycle --------------------------------------------

test("dispose drains with a bounded deadline, force-closes, rejects new requests and is idempotent", async (t) => {
  const dir = tempDir(t);
  const pairsFile = path.join(dir, "pairs.json");
  writePairsDocumentAtomic(pairsFile, hotDoc());
  let closes = 0;
  const plugin = await FusionPlugin(
    {
      magpie: { log() {} },
      pairsFile,
      pairsFeedFile: path.join(dir, "pairs.js"),
      modelsCatalogFile: path.join(dir, "models.js"),
      modelsCatalog: false,
      controlService: false,
      disposeDrainMs: 40,
      createEngine() {
        return {
          respond: async () =>
            new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode("open"));
                },
              }),
              { headers: { "content-type": "text/event-stream" } },
            ),
          close() { closes += 1; },
        };
      },
    },
    {},
  );
  const fetchImpl = await installedFetch(plugin);
  const active = await ask(fetchImpl, "auto");
  assert.equal(active.status, 200);

  const started = Date.now();
  await plugin.dispose();
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 25, `dispose waited for the bounded drain (${elapsed}ms)`);
  assert.ok(elapsed < 1_000, `dispose was bounded (${elapsed}ms)`);
  assert.equal(closes, 1, "an active legacy engine is force-closed at the deadline");

  const rejected = await ask(fetchImpl, "auto");
  assert.equal(rejected.status, 503, "a disposed plugin rejects new requests");
  const rejectedBody = await rejected.json();
  assert.equal(rejectedBody.type, "error");
  assert.ok(rejectedBody.error?.message);

  await active.body.cancel();
  assert.equal(closes, 1, "late lease release never double-closes");
  await plugin.dispose();
  assert.equal(closes, 1, "repeated/concurrent dispose is safe");
});

test("onSettled releases the lease once when the turn settles even if the body is unread", async (t) => {
  const dir = tempDir(t);
  const pairsFile = path.join(dir, "pairs.json");
  writePairsDocumentAtomic(pairsFile, hotDoc());
  const reports = [];
  let settle = null;
  let closes = 0;
  const plugin = await FusionPlugin(
    {
      magpie: {
        log() {},
        load(_provider, loads) {
          reports.push(loads);
          return Object.keys(loads).length;
        },
      },
      pairsFile,
      pairsFeedFile: path.join(dir, "pairs.js"),
      modelsCatalogFile: path.join(dir, "models.js"),
      modelsCatalog: false,
      controlService: false,
      createEngine() {
        return {
          respond: async ({ onSettled }) => {
            settle = onSettled;
            return new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode("open"));
                },
              }),
              { headers: { "content-type": "text/event-stream" } },
            );
          },
          close() { closes += 1; },
        };
      },
    },
    {},
  );
  t.after(() => plugin.dispose());
  const fetchImpl = await installedFetch(plugin);
  const active = await ask(fetchImpl, "auto");
  assert.equal(active.status, 200);
  assert.deepEqual(reports, [{ auto: 50 }]);

  writePairsDocumentAtomic(pairsFile, hotDoc("p/new-lead", "p/new-worker"));
  await plugin.provider.models({ models: {} });
  assert.equal(closes, 0, "the old engine is still draining its open body");

  assert.equal(typeof settle, "function");
  settle();
  settle();
  assert.equal(closes, 1, "onSettled released the retired engine while the body stayed unread");
  assert.deepEqual(reports, [{ auto: 50 }, { auto: 0 }], "repeated onSettled never double-releases");
  await active.body.cancel();
  assert.equal(closes, 1);
});

test("dispose aborts an in-flight real-engine turn and the request settles with 499", async (t) => {
  const dir = tempDir(t);
  const pairsFile = path.join(dir, "pairs.json");
  writePairsDocumentAtomic(pairsFile, hotDoc());
  let startedResolve;
  const started = new Promise((resolve) => { startedResolve = resolve; });
  let abortedSignal = false;
  const store = fakeStore();
  const plugin = await FusionPlugin(
    {
      magpie: { log() {} },
      pairsFile,
      pairsFeedFile: path.join(dir, "pairs.js"),
      modelsCatalogFile: path.join(dir, "models.js"),
      modelsCatalog: false,
      controlService: false,
      disposeDrainMs: 500,
      createEngine(options) {
        return createFusionEngine({
          ...options,
          store,
          callLlm: async () => ({ content: [] }),
          coordinatorFactory: () => ({
            handleTurn({ signal }) {
              startedResolve();
              return new Promise((_resolve, reject) => {
                const onAbort = () => {
                  abortedSignal = true;
                  reject(Object.assign(new Error("aborted"), { code: "llm_aborted" }));
                };
                if (signal?.aborted) onAbort();
                else signal?.addEventListener("abort", onAbort, { once: true });
              });
            },
            abortSession() {},
            close() {},
          }),
        });
      },
    },
    {},
  );
  const fetchImpl = await installedFetch(plugin);
  const pending = ask(fetchImpl, "auto");
  await started;
  const disposeStarted = Date.now();
  await plugin.dispose();
  const elapsed = Date.now() - disposeStarted;
  assert.ok(elapsed < 450, `dispose did not wait out its full drain deadline (${elapsed}ms)`);
  assert.equal(abortedSignal, true, "dispose aborted the in-flight turn signal");
  assert.equal(store.closed, 1, "the drained engine was closed");

  const response = await pending;
  assert.equal(response.status, 499);
  assert.match(response.headers.get("content-type") ?? "", /application\/json/);
  const body = await response.json();
  assert.equal(body.type, "error");
  assert.ok(body.error?.message);
});

// ---- SSE sink / response boundaries ---------------------------------------

test("createSseSink: writeHead after destroy/end does not record headers", async () => {
  const destroyed = createSseSink();
  destroyed.sink.destroy();
  destroyed.sink.writeHead(500, { "content-type": "application/json" });
  assert.equal(destroyed.sink.headersSent, false);
  assert.equal(destroyed.sink.status, null);
  assert.equal(destroyed.sink.headers, null);

  const ended = createSseSink();
  ended.sink.end("done");
  ended.sink.writeHead(200, { "content-type": "text/event-stream" });
  assert.equal(ended.sink.headersSent, false);
  assert.equal(ended.sink.status, null);
  assert.equal(ended.sink.headers, null);
});

test("createSseSink: a late JSON error head after activate emits a safe error frame without the SSE transcript", async () => {
  const sse = createSseSink({ pingIntervalMs: 0 });
  sse.sink.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
  sse.sink.write('event: message_start\ndata: {"type":"message_start"}\n\n');
  sse.activate();
  sse.sink.writeHead(502, { "content-type": "application/json; charset=utf-8" });
  sse.sink.end(JSON.stringify({ type: "error", error: { type: "api_error", message: "bad gateway" } }));
  const text = await new Response(sse.stream).text();
  assert.ok(text.includes("event: message_start"), "already-emitted SSE bytes stay intact");
  const frames = text
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)));
  const error = frames.find((frame) => frame.type === "error");
  assert.ok(error, "the late JSON error became an SSE error frame");
  assert.equal(error.error.type, "api_error");
  assert.equal(error.error.message, "bad gateway");
  assert.ok(!error.error.message.includes("message_start"), "the error frame never embeds the SSE transcript");
  assert.ok(text.length < 1_000, "the error frame stays small");
});

test("createSseSink: a JSON error body is the only source for the activated error frame", async () => {
  const sse = createSseSink({ pingIntervalMs: 0 });
  sse.sink.writeHead(500, { "content-type": "application/json; charset=utf-8" });
  sse.sink.end(JSON.stringify({ type: "error", error: { type: "api_error", message: "json only" } }));
  sse.activate();
  const text = await new Response(sse.stream).text();
  const errorLine = text.split("\n").find((line) => line.startsWith("data: ") && line.includes('"error"'));
  assert.ok(errorLine);
  const payload = JSON.parse(errorLine.slice(6));
  assert.equal(payload.error.message, "json only");
});

test("jsonResponse recomputes content-length from the actual body (case-insensitive)", async () => {
  const engine = makeEngine({
    async handleTurn({ sink }) {
      const body = JSON.stringify({ type: "message", content: [] });
      sink.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": "999",
      });
      sink.end(body);
    },
    abortSession() {},
    close() {},
  });
  try {
    const response = await engine.respond({
      body: { model: "auto", stream: false, messages: [] },
      sessionKey: "json-cl-1",
    });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.equal(text, JSON.stringify({ type: "message", content: [] }));
    assert.equal(Number(response.headers.get("content-length")), Buffer.byteLength(text));
  } finally {
    engine.close();
  }
});

test("respond: a pre-aborted signal returns 499 JSON without starting a turn", async () => {
  let turns = 0;
  let settled = 0;
  const engine = makeEngine({
    async handleTurn() {
      turns += 1;
    },
    abortSession() {},
    close() {},
  });
  const controller = new AbortController();
  controller.abort();
  try {
    const response = await engine.respond({
      body: { model: "auto", stream: true, messages: [] },
      sessionKey: "pre-abort-1",
      signal: controller.signal,
      onSettled: () => { settled += 1; },
    });
    assert.equal(response.status, 499);
    assert.match(response.headers.get("content-type") ?? "", /application\/json/);
    const body = await response.json();
    assert.equal(body.type, "error");
    assert.equal(typeof body.error?.message, "string");
    assert.equal(turns, 0, "no turn was started");
    assert.equal(settled, 1, "onSettled still fires once for the aborted request");
  } finally {
    engine.close();
  }
});

test("respond: a mid-turn abort before any output returns 499 JSON, not a 200 empty body", async () => {
  let startedResolve;
  const started = new Promise((resolve) => { startedResolve = resolve; });
  const engine = makeEngine({
    handleTurn({ signal }) {
      startedResolve();
      return new Promise((_resolve, reject) => {
        const onAbort = () => reject(Object.assign(new Error("aborted"), { code: "llm_aborted" }));
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
    abortSession() {},
    close() {},
  });
  const controller = new AbortController();
  try {
    const pending = engine.respond({
      body: { model: "auto", stream: true, messages: [] },
      sessionKey: "mid-abort-1",
      signal: controller.signal,
    });
    await started;
    controller.abort();
    const response = await pending;
    assert.equal(response.status, 499);
    assert.match(response.headers.get("content-type") ?? "", /application\/json/);
    const body = await response.json();
    assert.equal(body.type, "error");
    assert.equal(typeof body.error?.message, "string");
  } finally {
    engine.close();
  }
});

test("respond: a turn failure after SSE headers emits an Anthropic error frame and hides internals", async () => {
  const lines = [];
  const engine = makeEngine(
    {
      async handleTurn({ sink }) {
        sink.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        sink.write('event: message_start\ndata: {"type":"message_start"}\n\n');
        throw new Error("sse secret detail");
      },
      abortSession() {},
      close() {},
    },
    { log: (line) => lines.push(line) },
  );
  try {
    const response = await engine.respond({
      body: { model: "auto", stream: true, messages: [] },
      sessionKey: "sse-error-1",
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
    const text = await response.text();
    assert.ok(text.includes("event: message_start"));
    const frames = text
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)));
    const error = frames.find((frame) => frame.type === "error");
    assert.ok(error, "the post-header failure is reported as an SSE error frame");
    assert.equal(error.error.type, "api_error");
    assert.ok(!text.includes("sse secret detail"), "the SSE error frame does not leak the internal message");
    assert.ok(lines.some((line) => line.includes("sse secret detail")), "the detail is logged instead");
  } finally {
    engine.close();
  }
});

test("respond: a pre-header turn failure returns a generic 500 JSON error without internal details", async () => {
  const lines = [];
  const engine = makeEngine(
    {
      async handleTurn() {
        throw new Error("statement has been finalized");
      },
      abortSession() {},
      close() {},
    },
    { log: (line) => lines.push(line) },
  );
  try {
    const response = await engine.respond({
      body: { model: "auto", stream: false, messages: [] },
      sessionKey: "internal-500-1",
    });
    assert.equal(response.status, 500);
    assert.match(response.headers.get("content-type") ?? "", /application\/json/);
    const body = await response.json();
    assert.equal(body.type, "error");
    assert.equal(body.error.message, "Fusion 插件内部错误");
    assert.ok(!body.error.message.includes("statement has been finalized"));
    assert.ok(lines.some((line) => line.includes("statement has been finalized")));
  } finally {
    engine.close();
  }
});

test("respond: onSettled fires exactly once when a streaming turn settles with an unread body", async () => {
  let releaseTurn;
  const gate = new Promise((resolve) => { releaseTurn = resolve; });
  let settled = 0;
  const engine = makeEngine({
    async handleTurn({ sink }) {
      sink.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      sink.write('event: message_start\ndata: {"type":"message_start"}\n\n');
      await gate;
      sink.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      sink.end();
    },
    abortSession() {},
    close() {},
  });
  try {
    const response = await engine.respond({
      body: { model: "auto", stream: true, messages: [] },
      sessionKey: "on-settled-1",
      onSettled: () => { settled += 1; },
    });
    assert.equal(response.status, 200);
    assert.equal(settled, 0, "the turn is still running while its body is held open");
    releaseTurn();
    const deadline = Date.now() + 1_000;
    while (settled === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(settled, 1, "the settled turn released its lease before the body was consumed");
    const text = await response.text();
    assert.ok(text.includes("message_stop"));
  } finally {
    engine.close();
  }
});
