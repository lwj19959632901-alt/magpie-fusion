import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { readControlMetadata, writeControlMetadata } from "../control-service.mjs";
import FusionPlugin, { PROVIDER_ID } from "../index.mjs";
import { EMPTY_PAIRS_REVISION, readPairsRevision, writePairsDocumentAtomic } from "../pairs.mjs";

const LEAD = "dumate/kimi-k31";
const WORKER = "workbuddy/hy4flash";

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "fusion-hot-index-"));
}

function cleanupPlugin(t, dir, plugin) {
  t.after(async () => {
    try {
      await plugin.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

async function reservePort() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitForFile(file, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${file}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function hotDoc(lead = LEAD, worker = WORKER, extra = []) {
  return {
    schemaVersion: 2,
    hot: true,
    pairs: [{ id: "fusion", lead, worker }, ...extra],
  };
}

async function makePlugin(t, { createEngine, service = true, servicePort = 0, options = {} } = {}) {
  const dir = tempDir();
  const pairsFile = path.join(dir, "pairs.json");
  const controlFile = path.join(dir, "control.js");
  const pairsFeedFile = path.join(dir, "pairs.js");
  writePairsDocumentAtomic(pairsFile, hotDoc());
  const plugin = await FusionPlugin({
    magpie: { log() {}, option: (_provider, name) => (name === "servicePort" ? servicePort : undefined) },
    pairsFile,
    controlFile,
    pairsFeedFile,
    modelsCatalogFile: path.join(dir, "models.js"),
    modelsCatalog: false,
    controlService: service,
    ...(createEngine ? { createEngine } : {}),
  }, { servicePort, ...options });
  cleanupPlugin(t, dir, plugin);
  return { dir, pairsFile, controlFile, pairsFeedFile, plugin };
}

async function installedFetch(plugin) {
  const installed = await plugin.auth.loader(async () => ({ type: "api", key: "local" }));
  return installed.fetch;
}

const ask = (fetchImpl, model = "fusion") => fetchImpl("http://127.0.0.1:1/weave/v1/messages", {
  method: "POST",
  body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content: "hi" }] }),
});

function spawnTracked(script, env) {
  const child = spawn(process.execPath, [script], { env, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const promise = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (status, signal) => resolve({ status, signal, stderr }));
  });
  return { child, promise };
}

async function stopTracked(run) {
  if (!run) return;
  if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill("SIGTERM");
  await run.promise;
}

async function standbyTakeover(t, { normal }) {
  const dir = tempDir();
  const port = await reservePort();
  const pairsFile = path.join(dir, "pairs.json");
  const controlFile = path.join(dir, "control.js");
  const disposeFile = path.join(dir, "dispose.signal");
  const disposedFile = path.join(dir, "disposed.signal");
  const standbyActiveFile = path.join(dir, "standby-active.json");
  const hostScript = path.join(dir, "plugin-host.mjs");
  const retryMs = 50;
  writePairsDocumentAtomic(pairsFile, hotDoc());
  fs.writeFileSync(hostScript, `
import fs from "node:fs";
import path from "node:path";
import FusionPlugin from ${JSON.stringify(new URL("../index.mjs", import.meta.url).href)};
const role = process.env.FUSION_TEST_ROLE;
const port = Number(process.env.FUSION_TEST_PORT);
const plugin = await FusionPlugin({
  magpie: { log() {}, option: (_provider, name) => name === "servicePort" ? port : undefined },
  pairsFile: process.env.FUSION_TEST_PAIRS,
  controlFile: process.env.FUSION_TEST_CONTROL,
  pairsFeedFile: path.join(path.dirname(process.env.FUSION_TEST_CONTROL), role + "-pairs.js"),
  modelsCatalogFile: path.join(path.dirname(process.env.FUSION_TEST_CONTROL), role + "-models.js"),
  modelsCatalog: false,
  controlService: true,
  controlServiceRetryMs: Number(process.env.FUSION_TEST_RETRY_MS),
}, { servicePort: port });
fs.writeFileSync(process.env.FUSION_TEST_READY, JSON.stringify({ pid: process.pid, port: plugin.controlService?.port ?? null }));
let activeWritten = false;
setInterval(() => {
  if (activeWritten || !plugin.controlService) return;
  activeWritten = true;
  fs.writeFileSync(process.env.FUSION_TEST_ACTIVE, JSON.stringify({ pid: process.pid, port: plugin.controlService.port }));
}, 20);
const keepalive = setInterval(() => {}, 1_000);
const disposeWatcher = setInterval(async () => {
  if (!fs.existsSync(process.env.FUSION_TEST_DISPOSE)) return;
  clearInterval(keepalive);
  clearInterval(disposeWatcher);
  await plugin.dispose();
  fs.writeFileSync(process.env.FUSION_TEST_DISPOSED, "done");
  process.exit(0);
}, 20);
`);
  const baseEnv = {
    ...process.env,
    FUSION_TEST_PORT: String(port),
    FUSION_TEST_PAIRS: pairsFile,
    FUSION_TEST_CONTROL: controlFile,
    FUSION_TEST_RETRY_MS: String(retryMs),
  };
  let standby = null;
  const owner = spawnTracked(hostScript, {
    ...baseEnv,
    FUSION_TEST_ROLE: "owner",
    FUSION_TEST_READY: path.join(dir, "owner-ready.json"),
    FUSION_TEST_ACTIVE: path.join(dir, "owner-active.json"),
    FUSION_TEST_DISPOSE: disposeFile,
    FUSION_TEST_DISPOSED: disposedFile,
  });
  t.after(async () => {
    await Promise.allSettled([stopTracked(owner), stopTracked(standby)]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await waitForFile(path.join(dir, "owner-ready.json"));
  standby = spawnTracked(hostScript, {
    ...baseEnv,
    FUSION_TEST_ROLE: "standby",
    FUSION_TEST_READY: path.join(dir, "standby-ready.json"),
    FUSION_TEST_ACTIVE: standbyActiveFile,
    FUSION_TEST_DISPOSE: path.join(dir, "standby-dispose.signal"),
    FUSION_TEST_DISPOSED: path.join(dir, "standby-disposed.signal"),
  });
  await waitForFile(path.join(dir, "standby-ready.json"));
  const readyRaw = fs.readFileSync(controlFile, "utf8");
  const readyMtime = fs.statSync(controlFile).mtimeMs;
  assert.equal(fs.readFileSync(controlFile, "utf8"), readyRaw, "standby startup cannot rewrite owner metadata");
  assert.equal(fs.statSync(controlFile).mtimeMs, readyMtime);

  const started = Date.now();
  if (normal) {
    fs.writeFileSync(disposeFile, "dispose");
    await waitForFile(disposedFile);
    const ownerResult = await owner.promise;
    assert.equal(ownerResult.status, 0, ownerResult.stderr);
  } else {
    owner.child.kill("SIGTERM");
    await owner.promise;
  }
  await waitForFile(standbyActiveFile, normal ? 1_000 : 5_000);
  const active = JSON.parse(fs.readFileSync(standbyActiveFile, "utf8"));
  assert.equal(active.pid, standby.child.pid);
  assert.equal(active.port, port);
  const elapsed = Date.now() - started;
  if (normal) assert.ok(elapsed < 1_000, `normal takeover should be prompt (${elapsed}ms)`);
  const metadata = readControlMetadata(controlFile);
  assert.equal(metadata.ready, true);
  assert.equal(metadata.port, port);
  assert.equal(metadata.hot, true);
  const ping = await fetch(`http://127.0.0.1:${port}/ping`);
  assert.equal(ping.status, 200);
  const state = await fetch(`http://127.0.0.1:${port}/state`);
  assert.equal(state.status, 401);
  return { elapsed };
}

test("index: external hot-file edit appears in provider.models without plugin reconstruction", async (t) => {
  const { plugin, pairsFile, pairsFeedFile } = await makePlugin(t);
  const config = {};
  await plugin.config(config);
  writePairsDocumentAtomic(pairsFile, hotDoc(LEAD, WORKER, [{ id: "swarm", lead: "p/late", worker: "p/worker", workflow: "swarm" }]));
  const models = await plugin.provider.models(config.provider[PROVIDER_ID]);
  assert.equal(models.swarm.name, "Swarm · late+worker");
  assert.match(fs.readFileSync(pairsFeedFile, "utf8"), /"id":"swarm"/);
});

test("index: external hot-file edit is picked up before the next request", async (t) => {
  const configs = [];
  const { plugin, pairsFile } = await makePlugin(t, {
    createEngine(options) {
      configs.push(options);
      return { respond: async () => new Response("ok"), close() {} };
    },
  });
  const fetchImpl = await installedFetch(plugin);
  assert.equal((await ask(fetchImpl)).status, 200);
  writePairsDocumentAtomic(pairsFile, hotDoc("p/new-lead", "p/new-worker"));
  assert.equal((await ask(fetchImpl)).status, 200);
  assert.deepEqual(configs.map((config) => config.leadModels), [[LEAD], ["p/new-lead"]]);
});

test("index: A to B to A before drain creates a new A generation", async (t) => {
  const configs = [];
  let closed = 0;
  let firstResponds = 0;
  const { plugin, pairsFile } = await makePlugin(t, {
    createEngine(options) {
      const generation = configs.length + 1;
      configs.push(options);
      return {
        respond: async () => {
          if (generation === 1 && firstResponds++ === 0) {
            return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("open")); } }));
          }
          return new Response(generation === 1 ? "reused" : "new");
        },
        close() { closed += 1; },
      };
    },
  });
  const fetchImpl = await installedFetch(plugin);
  const activeA = await ask(fetchImpl);
  assert.equal(activeA.status, 200);

  writePairsDocumentAtomic(pairsFile, hotDoc("p/b-lead", "p/b-worker"));
  await plugin.provider.models({ models: {} });
  assert.equal(configs.length, 1, "model refresh retires A but does not construct B");

  writePairsDocumentAtomic(pairsFile, hotDoc());
  const nextA = await ask(fetchImpl);
  assert.equal(await nextA.text(), "new", "the request must not join the retired A generation");
  assert.deepEqual(configs.map((config) => config.leadModels), [[LEAD], [LEAD]]);
  assert.equal(closed, 0, "retired A is still serving its active body");

  await activeA.body.cancel();
  assert.equal(closed, 1);
});

test("index: save during an active stream retires but does not close the old engine", async (t) => {
  const configs = [];
  let closed = 0;
  const { plugin, pairsFile, pairsFeedFile } = await makePlugin(t, {
    createEngine(options) {
      configs.push(options);
      const first = configs.length === 1;
      return {
        respond: async () => first
          ? new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("open")); } }), { headers: { "content-type": "text/event-stream" } })
          : new Response("new"),
        close() { closed += 1; },
      };
    },
  });
  const fetchImpl = await installedFetch(plugin);
  const active = await ask(fetchImpl);
  assert.equal(active.status, 200);
  assert.equal(configs.length, 1);
  assert.equal(closed, 0);

  const service = plugin.controlService;
  const saved = await fetch(`http://127.0.0.1:${service.port}/pairs`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-fusion-token": service.token },
    body: JSON.stringify({ pairs: [{ id: "fusion", lead: "p/new-lead", worker: "p/new-worker" }], expectedRevision: readPairsRevision(pairsFile) }),
  });
  assert.equal(saved.status, 200);
  assert.equal(closed, 0, "the old engine still owns an in-flight response body");
  assert.match(fs.readFileSync(pairsFeedFile, "utf8"), /p\/new-lead/);
  assert.equal(readControlMetadata(path.join(path.dirname(pairsFeedFile), "control.js")).hot, true);

  const next = await ask(fetchImpl);
  assert.equal(await next.text(), "new");
  assert.deepEqual(configs.map((config) => config.leadModels), [[LEAD], ["p/new-lead"]]);
  assert.equal(closed, 0);

  await active.body.cancel();
  assert.equal(closed, 1, "retired engine closes only after its last active body finishes");
});

test("index: malformed hot file fails closed instead of reviving stale options", async (t) => {
  const { plugin, pairsFile } = await makePlugin(t, {
    options: { pairs: [{ id: "stale", lead: "option/lead", worker: "option/worker" }] },
  });
  const config = {};
  await plugin.config(config);
  assert.equal(config.provider[PROVIDER_ID].models.fusion.name, "Fusion · kimi-k31+hy4flash");
  fs.writeFileSync(pairsFile, "{ broken", "utf8");
  const models = await plugin.provider.models(config.provider[PROVIDER_ID]);
  assert.equal(models.stale, undefined, "a broken hot file never revives the options table");
  assert.equal(models.fusion.name, "Fusion · kimi-k31+hy4flash", "hot error leaves the registered list untouched");
  const fetchImpl = await installedFetch(plugin);
  const response = await ask(fetchImpl);
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.match(body.error.message, /pairs 配置当前不可用/);
});

test("index: first hot save migrates legacy options without rewriting them", async (t) => {
  const dir = tempDir();
  const pairsFile = path.join(dir, "pairs.json");
  const controlFile = path.join(dir, "control.js");
  const legacyPairs = [{ id: "auto", lead: "option/old-lead", worker: "option/old-worker" }];
  const options = { pairs: legacyPairs, servicePort: 0 };
  const plugin = await FusionPlugin({
    magpie: { log() {}, option: (_provider, name) => name === "servicePort" ? 0 : undefined },
    pairsFile,
    controlFile,
    pairsFeedFile: path.join(dir, "pairs.js"),
    modelsCatalogFile: path.join(dir, "models.js"),
    modelsCatalog: false,
    controlService: true,
  }, options);
  cleanupPlugin(t, dir, plugin);
  const config = {};
  await plugin.config(config);
  assert.equal(config.provider[PROVIDER_ID].models.fusion.name, "Fusion · old-lead+old-worker");
  assert.equal(config.provider[PROVIDER_ID].models.auto, undefined, "the legacy auto id is migration material, never a served id");

  const service = plugin.controlService;
  const saved = await fetch(`http://127.0.0.1:${service.port}/pairs`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-fusion-token": service.token },
    body: JSON.stringify({ pairs: [{ id: "fusion", lead: "file/new-lead", worker: "file/new-worker" }], expectedRevision: EMPTY_PAIRS_REVISION }),
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(options.pairs, legacyPairs, "hot migration never rewrites Magpie options");
  assert.equal(readControlMetadata(controlFile).hot, true);
  const models = await plugin.provider.models(config.provider[PROVIDER_ID]);
  assert.equal(models.fusion.name, "Fusion · new-lead+new-worker");
});

test("index: dispose always closes the locally bound listener and disables metadata", async (t) => {
  const { plugin, controlFile } = await makePlugin(t);
  const port = plugin.controlService.port;
  assert.equal(readControlMetadata(controlFile).ready, true);
  await plugin.dispose();
  assert.deepEqual(readControlMetadata(controlFile), { ready: false, hot: true, port: null, bootstrapPath: "" });
  await assert.rejects(fetch(`http://127.0.0.1:${port}/ping`));
});

test("socket owner: standby leaves owner metadata and cleanup untouched", async (t) => {
  const { dir, pairsFile, controlFile, plugin: owner } = await makePlugin(t);
  const ready = { ready: false, hot: true, port: null, bootstrapPath: "" };
  writeControlMetadata(controlFile, ready);
  const readyRaw = fs.readFileSync(controlFile, "utf8");
  const readyMtime = fs.statSync(controlFile).mtimeMs;
  const exitListeners = process.listenerCount("exit");

  const second = await FusionPlugin({
    magpie: { log() {}, option: (_provider, name) => name === "servicePort" ? owner.controlService.port : undefined },
    pairsFile,
    controlFile,
    pairsFeedFile: path.join(dir, "second-pairs.js"),
    modelsCatalogFile: path.join(dir, "second-models.js"),
    modelsCatalog: false,
    controlService: true,
  }, { servicePort: owner.controlService.port });
  t.after(() => second.dispose());
  assert.equal(second.controlService, null);
  assert.equal(fs.readFileSync(controlFile, "utf8"), readyRaw, "the temporary host cannot rewrite metadata");
  assert.equal(fs.statSync(controlFile).mtimeMs, readyMtime);
  assert.equal(process.listenerCount("exit"), exitListeners, "the temporary host must not own shutdown cleanup");

  await second.dispose();
  assert.deepEqual(readControlMetadata(controlFile), ready, "temporary-host exit cannot clobber the owner's metadata");
  assert.equal(fs.readFileSync(controlFile, "utf8"), readyRaw);
  const ping = await fetch(`http://127.0.0.1:${owner.controlService.port}/ping`);
  assert.equal(ping.status, 200);
});


test("temporary host: healthy Weave on another port pauses service without side effects", async (t) => {
  const dir = tempDir();
  const pairsFile = path.join(dir, "pairs.json");
  const controlFile = path.join(dir, "control.js");
  const persistentPort = await reservePort();
  let temporaryPort = await reservePort();
  while (temporaryPort === persistentPort) temporaryPort = await reservePort();
  writePairsDocumentAtomic(pairsFile, hotDoc());
  writeControlMetadata(controlFile, { ready: true, hot: true, port: persistentPort, bootstrapPath: "/ui/bootstrap" });
  const beforeRaw = fs.readFileSync(controlFile, "utf8");
  const beforeMtime = fs.statSync(controlFile).mtimeMs;
  const exitListeners = process.listenerCount("exit");
  // The persistent host answers /ping on its own port.
  const owner = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, service: "magpie-fusion", version: 1 }));
  });
  await new Promise((resolve, reject) => {
    owner.once("error", reject);
    owner.listen(persistentPort, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve) => owner.close(resolve)));
  const plugin = await FusionPlugin({
    magpie: { log() {}, option: (_provider, name) => name === "servicePort" ? temporaryPort : undefined },
    pairsFile,
    controlFile,
    pairsFeedFile: path.join(dir, "pairs.js"),
    modelsCatalogFile: path.join(dir, "models.js"),
    modelsCatalog: false,
    controlService: true,
    controlServiceRetryMs: 25,
  }, { servicePort: temporaryPort });
  cleanupPlugin(t, dir, plugin);
  assert.equal(plugin.controlService, null);
  await new Promise((resolve) => setTimeout(resolve, 100));
  const probe = http.createServer();
  await new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(temporaryPort, "127.0.0.1", resolve);
  });
  await new Promise((resolve) => probe.close(resolve));
  assert.equal(fs.readFileSync(controlFile, "utf8"), beforeRaw);
  assert.equal(fs.statSync(controlFile).mtimeMs, beforeMtime);
  assert.equal(process.listenerCount("exit"), exitListeners);
  await plugin.dispose();
  assert.equal(fs.readFileSync(controlFile, "utf8"), beforeRaw);
  assert.equal(fs.statSync(controlFile).mtimeMs, beforeMtime);
});

test("standby: automatically takes over after an owner exits without dispose", async (t) => {
  await standbyTakeover(t, { normal: false });
});

test("standby: normal owner dispose enables near-immediate takeover", async (t) => {
  const { elapsed } = await standbyTakeover(t, { normal: true });
  assert.ok(elapsed < 1_000);
});

test("EADDRINUSE: slow healthy ping cannot overwrite metadata and retry continues", async (t) => {
  let pings = 0;
  const blocker = http.createServer((_req, res) => {
    pings += 1;
    setTimeout(() => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, service: "magpie-fusion", version: 1 }));
    }, 700);
  });
  await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => blocker.close(resolve)));
  const port = blocker.address().port;
  const dir = tempDir();
  const pairsFile = path.join(dir, "pairs.json");
  const controlFile = path.join(dir, "control.js");
  writePairsDocumentAtomic(pairsFile, hotDoc());
  writeControlMetadata(controlFile, { ready: true, hot: true, port, bootstrapPath: "/ui/bootstrap" });
  const beforeRaw = fs.readFileSync(controlFile, "utf8");
  const beforeMtime = fs.statSync(controlFile).mtimeMs;
  const exitListeners = process.listenerCount("exit");
  const plugin = await FusionPlugin({
    magpie: { log() {}, option: (_provider, name) => name === "servicePort" ? port : undefined },
    pairsFile,
    controlFile,
    pairsFeedFile: path.join(dir, "pairs.js"),
    modelsCatalogFile: path.join(dir, "models.js"),
    modelsCatalog: false,
    controlService: true,
    controlServiceRetryMs: 25,
  }, { servicePort: port });
  cleanupPlugin(t, dir, plugin);
  assert.equal(plugin.controlService, null);
  const deadline = Date.now() + 2_500;
  while (pings < 2) {
    if (Date.now() > deadline) throw new Error("standby retry was not scheduled");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(fs.readFileSync(controlFile, "utf8"), beforeRaw);
  assert.equal(fs.statSync(controlFile).mtimeMs, beforeMtime);
  assert.equal(process.listenerCount("exit"), exitListeners);
  await plugin.dispose();
  const stoppedAt = pings;
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(pings, stoppedAt, "dispose stops standby retry");
  assert.equal(fs.readFileSync(controlFile, "utf8"), beforeRaw);
  assert.equal(fs.statSync(controlFile).mtimeMs, beforeMtime);
});

test("index: non-Fusion occupancy remains read-only and retries", async (t) => {
  let pings = 0;
  const blocker = http.createServer((_req, res) => {
    pings += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, service: "other-service", version: 1 }));
  });
  await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => blocker.close(resolve)));
  const port = blocker.address().port;
  const dir = tempDir();
  const pairsFile = path.join(dir, "pairs.json");
  const controlFile = path.join(dir, "control.js");
  writePairsDocumentAtomic(pairsFile, hotDoc());
  const disabled = { ready: false, hot: true, port: null, bootstrapPath: "" };
  writeControlMetadata(controlFile, disabled);
  const beforeRaw = fs.readFileSync(controlFile, "utf8");
  const beforeMtime = fs.statSync(controlFile).mtimeMs;
  const exitListeners = process.listenerCount("exit");
  const plugin = await FusionPlugin({
    magpie: { log() {}, option: (_provider, name) => name === "servicePort" ? port : undefined },
    pairsFile,
    controlFile,
    pairsFeedFile: path.join(dir, "pairs.js"),
    modelsCatalogFile: path.join(dir, "models.js"),
    modelsCatalog: false,
    controlService: true,
    controlServiceRetryMs: 25,
  }, { servicePort: port });
  cleanupPlugin(t, dir, plugin);
  assert.equal(plugin.controlService, null);
  const deadline = Date.now() + 1_000;
  while (pings < 2) {
    if (Date.now() > deadline) throw new Error("unknown occupancy did not schedule retry");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(fs.readFileSync(controlFile, "utf8"), beforeRaw);
  assert.equal(fs.statSync(controlFile).mtimeMs, beforeMtime);
  assert.equal(process.listenerCount("exit"), exitListeners);
  await plugin.dispose();
  assert.equal(fs.readFileSync(controlFile, "utf8"), beforeRaw);
  assert.equal(fs.statSync(controlFile).mtimeMs, beforeMtime);
});
