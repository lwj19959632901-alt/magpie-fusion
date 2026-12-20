import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { createControlService, probeFusionService } from "../control-service.mjs";
import { loadPairs, pairsBackupFile, readPairsRevision, writePairsDocumentAtomic } from "../pairs.mjs";

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PANEL_HTML = fs.readFileSync(path.join(PLUGIN_DIR, "panel.html"), "utf8");
const LEAD = "dumate/kimi-k31";
const WORKER = "workbuddy/hy4flash";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-control-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t, { nonceTtlMs = 60_000, now = Date.now, panelHtml = PANEL_HTML } = {}) {
  const dir = tempDir(t);
  const pluginDir = path.join(dir, "plugin");
  fs.mkdirSync(path.join(pluginDir, ".generated"), { recursive: true });
  fs.writeFileSync(path.join(pluginDir, "panel.html"), panelHtml);
  fs.copyFileSync(path.join(PLUGIN_DIR, "panel.js"), path.join(pluginDir, "panel.js"));
  fs.writeFileSync(path.join(pluginDir, ".generated", "models.js"), "window.MAGPIE_FUSION_MODELS = [];\n");
  fs.writeFileSync(path.join(pluginDir, ".generated", "pairs.js"), "window.MAGPIE_FUSION_PAIRS = [];\n");
  const pairsFile = path.join(dir, "pairs.json");
  writePairsDocumentAtomic(pairsFile, {
    schemaVersion: 2,
    hot: true,
    pairs: [{ id: "fusion", lead: LEAD, worker: WORKER }],
  });
  return { dir, pluginDir, pairsFile, nonceTtlMs, now };
}

async function start(t, options = {}) {
  const f = fixture(t, options);
  const service = await createControlService({
    pairsFile: f.pairsFile,
    servicePort: 0,
    persistedHot: true,
    initialState: loadPairs({ file: f.pairsFile, hot: true }),
    pluginDir: f.pluginDir,
    nonceTtlMs: f.nonceTtlMs,
    now: f.now,
    log: options.log,
  });
  t.after(() => service.close());
  return { ...f, service, base: `http://127.0.0.1:${service.port}` };
}

async function localServer(t, handler = (_req, res) => res.end()) {
  const server = http.createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return server;
}

async function waitFor(predicate, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function withTimeout(promise, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out: ${label}`)), timeoutMs);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function request(base, pathname, { method = "GET", headers = {}, body, agent } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(pathname, base);
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method,
      headers,
      ...(agent ? { agent } : {}),
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const auth = (service, origin = "null") => ({
  "content-type": "application/json",
  "x-fusion-token": service.token,
  ...(origin === null ? {} : { origin }),
});

test("control service: exact Host/Origin gate, token auth and opaque-origin CORS", async (t) => {
  const { base, service } = await start(t);
  const missing = await request(base, "/state", { headers: { origin: "null" } });
  assert.equal(missing.status, 401);
  const wrong = await request(base, "/state", { headers: { origin: "null", "x-fusion-token": "0".repeat(64) } });
  assert.equal(wrong.status, 401);

  const ok = await request(base, "/state", { headers: auth(service) });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers["access-control-allow-origin"], "null");
  assert.equal(ok.headers.vary, "Origin");
  assert.equal(ok.headers["access-control-allow-credentials"], undefined);
  assert.equal(JSON.parse(ok.text).hot, true);

  const direct = await request(base, "/state", { headers: auth(service, null) });
  assert.equal(direct.status, 200, "absent Origin is allowed for direct CLI calls");
  const foreign = await request(base, "/state", { headers: auth(service, "https://evil.example") });
  assert.equal(foreign.status, 403);
  const host = await request(base, "/state", { headers: { ...auth(service), host: "evil.example" } });
  assert.equal(host.status, 403);

  const preflight = await request(base, "/state", {
    method: "OPTIONS",
    headers: { origin: "null", "access-control-request-method": "POST", "access-control-request-headers": "content-type,x-fusion-token" },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers["access-control-allow-origin"], "null");
  assert.equal(preflight.headers["access-control-allow-methods"], "GET, POST, OPTIONS");
  assert.equal(preflight.headers["access-control-allow-headers"], "Content-Type, X-Fusion-Token");
  assert.equal(preflight.headers["access-control-max-age"], "600");
  assert.equal(preflight.headers.vary, "Origin");
  assert.equal(preflight.headers["access-control-allow-credentials"], undefined);
});

test("control service: no-token /ping identifies Fusion and keeps Host/Origin gates", async (t) => {
  const { base } = await start(t);
  const ping = await request(base, "/ping");
  assert.equal(ping.status, 200);
  assert.deepEqual(JSON.parse(ping.text), { ok: true, service: "magpie-fusion", version: 1 });
  const opaque = await request(base, "/ping", { headers: { origin: "null" } });
  assert.equal(opaque.headers["access-control-allow-origin"], "null");
  const foreign = await request(base, "/ping", { headers: { origin: "https://evil.example" } });
  assert.equal(foreign.status, 403);
  const host = await request(base, "/ping", { headers: { host: "evil.example" } });
  assert.equal(host.status, 403);
});

test("control service: body cap returns 413 and strict validation returns 400", async (t) => {
  const { base, service } = await start(t);
  const oversized = await request(base, "/pairs", {
    method: "POST",
    headers: auth(service),
    body: JSON.stringify({ pairs: "x".repeat(70 * 1024), expectedRevision: "0".repeat(64) }),
  });
  assert.equal(oversized.status, 413);

  const state = JSON.parse((await request(base, "/state", { headers: auth(service) })).text);
  const invalid = await request(base, "/pairs", {
    method: "POST",
    headers: auth(service),
    body: JSON.stringify({ pairs: [{ id: "fusion", lead: LEAD, worker: WORKER }, { id: "fusion", lead: LEAD, worker: WORKER }], expectedRevision: state.revision }),
  });
  assert.equal(invalid.status, 400);
  assert.match(JSON.parse(invalid.text).error, /重复 id/);
});

test("control service: valid atomic save, revision conflict and reset reload", async (t) => {
  const { base, service, pairsFile } = await start(t);
  const first = JSON.parse((await request(base, "/state", { headers: auth(service) })).text);
  const saved = await request(base, "/pairs", {
    method: "POST",
    headers: auth(service),
    body: JSON.stringify({
      pairs: [{ id: "fusion", lead: LEAD, worker: "glm/glm-5.3" }],
      expectedRevision: first.revision,
    }),
  });
  assert.equal(saved.status, 200);
  const savedBody = JSON.parse(saved.text);
  assert.equal(savedBody.ok, true);
  assert.equal(savedBody.requiresModelRefresh, true);
  assert.equal(savedBody.revision, readPairsRevision(pairsFile));

  const conflict = await request(base, "/pairs", {
    method: "POST",
    headers: auth(service),
    body: JSON.stringify({ pairs: [{ id: "fusion", lead: LEAD, worker: WORKER }], expectedRevision: first.revision }),
  });
  assert.equal(conflict.status, 409);

  writePairsDocumentAtomic(pairsFile, {
    schemaVersion: 2,
    hot: true,
    pairs: [{ id: "fusion", lead: "file/new-lead", worker: "file/new-worker" }],
  });
  const reset = await request(base, "/reset", { method: "POST", headers: auth(service) });
  assert.equal(reset.status, 200);
  assert.equal(JSON.parse(reset.text).pairs[0].lead, "file/new-lead");
});

test("control service: bootstrap nonce is one-time and expires; unauthorized UI has no token", async (t) => {
  let clock = 1_000;
  const { base, service } = await start(t, { nonceTtlMs: 50, now: () => clock });
  const returned = "http://127.0.0.1:3425/weave";
  const corsBootstrap = await request(base, service.createBootstrapPath(returned), { headers: { "sec-fetch-mode": "cors" } });
  assert.equal(corsBootstrap.status, 403, "an opaque-origin fetch cannot mint a bootstrap nonce");
  const bootstrap = service.createBootstrapPath(returned);
  const opened = await request(base, bootstrap, { headers: { "sec-fetch-mode": "navigate" } });
  assert.equal(opened.status, 302);
  const location = opened.headers.location;
  assert.match(location, /^\/ui\?bootstrap=/);
  assert.match(location, /return=/);

  const corsUi = await request(base, location, { headers: { "sec-fetch-mode": "cors" } });
  assert.equal(corsUi.status, 403, "an opaque-origin fetch cannot read the token-bearing UI");
  assert.equal(corsUi.text.includes(service.token), false);

  const ui = await request(base, location, { headers: { "sec-fetch-mode": "navigate" } });
  assert.equal(ui.status, 200);
  assert.match(ui.text, /<meta name="fusion-control-page" content="true">/);
  assert.match(ui.text, /<meta name="fusion-token" content="[0-9a-f]{64}">/);
  assert.ok(ui.text.includes(service.token));
  assert.match(ui.text, /src="\.\/ui\/session\.js"/, "UI assets stay under a Magpie service proxy prefix");
  assert.match(ui.text, /src="\.\/ui\/panel\.js"/);
  assert.doesNotMatch(ui.text, /<script\b[^>]*\bsrc\s*=\s*["'](?:_magpie\/bridge\.js|panel\.js)["']/);
  assert.match(ui.headers["content-security-policy"], /script-src 'self'/);
  assert.equal(ui.headers["cache-control"], "no-store");

  const reused = await request(base, location);
  assert.equal(reused.status, 403);
  assert.doesNotMatch(reused.text, /fusion-token/);
  assert.equal(reused.text.includes(service.token), false);

  const expiring = await request(base, service.createBootstrapPath(returned));
  clock += 51;
  const expiredUi = await request(base, expiring.headers.location);
  assert.equal(expiredUi.status, 403);
  assert.equal(expiredUi.text.includes(service.token), false);

  const unauthorized = await request(base, "/ui");
  assert.equal(unauthorized.status, 403);
  assert.doesNotMatch(unauthorized.text, /fusion-token/);
  assert.equal(unauthorized.text.includes(service.token), false);
});

test("control service: fixed UI scripts and generated feeds are token-free", async (t) => {
  const { base, service } = await start(t);
  const session = await request(base, "/ui/session.js");
  assert.equal(session.status, 200);
  assert.match(session.text, /replaceState/);
  assert.match(session.text, /fusion-token/);
  assert.equal(session.text.includes(service.token), false);
  for (const name of ["panel.js", "models.js", "pairs.js"]) {
    const asset = await request(base, `/ui/${name}`);
    assert.equal(asset.status, 200);
    assert.equal(asset.text.includes(service.token), false);
  }
});

test("control service: concurrent POSTs serialize to one 200 and one 409", async (t) => {
  const { base, service } = await start(t);
  const state = JSON.parse((await request(base, "/state", { headers: auth(service) })).text);
  const post = (worker) => request(base, "/pairs", {
    method: "POST",
    headers: auth(service),
    body: JSON.stringify({ pairs: [{ id: "fusion", lead: LEAD, worker }], expectedRevision: state.revision }),
  });
  const results = await Promise.all([post("p/one"), post("p/two")]);
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
});

test("control service: EADDRINUSE rejects instead of choosing another port", async (t) => {
  const blocker = http.createServer();
  await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => blocker.close(resolve)));
  const f = fixture(t);
  await assert.rejects(
    createControlService({ pairsFile: f.pairsFile, servicePort: blocker.address().port, persistedHot: true, pluginDir: f.pluginDir }),
    (err) => err.code === "EADDRINUSE",
  );
});

test("control service: probe keeps its boolean contract and enforces a total deadline", async (t) => {
  const healthy = await localServer(t, (req, res) => {
    if (req.url !== "/ping") {
      res.statusCode = 404;
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, service: "magpie-fusion", version: 1 }));
  });
  assert.equal(await probeFusionService(healthy.address().port), true);
  assert.equal(await probeFusionService(0), false);
  assert.equal(await probeFusionService(70_000), false);

  let closed = false;
  const trickling = await localServer(t, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"ok":true,"service":"magpie-fusion","version":1');
    const ticker = setInterval(() => {
      if (!res.destroyed) res.write(" ");
    }, 15);
    res.on("close", () => {
      closed = true;
      clearInterval(ticker);
    });
  });
  const started = Date.now();
  const result = await withTimeout(
    probeFusionService(trickling.address().port, { timeoutMs: 120 }),
    1_000,
    "probe total deadline",
  );
  const elapsed = Date.now() - started;
  assert.equal(result, false);
  assert.ok(elapsed < 900, `probe exceeded its total deadline (${elapsed}ms)`);
  await waitFor(() => closed, 500);
});

test("control service: close is idempotent and ends half-open and keepalive connections", async (t) => {
  const { base, service } = await start(t);
  const agent = new http.Agent({ keepAlive: true });
  t.after(() => agent.destroy());
  const ping = await request(base, "/ping", { agent });
  assert.equal(ping.status, 200);
  await waitFor(() => Object.keys(agent.freeSockets).length > 0, 500);

  const pending = http.request({
    hostname: "127.0.0.1",
    port: service.port,
    path: "/pairs",
    method: "POST",
    headers: { ...auth(service), "content-length": "1000" },
  });
  pending.on("error", () => {});
  const connected = once(pending, "socket");
  pending.flushHeaders();
  pending.write('{"pairs":[');
  await connected;
  await delay(25);

  const first = service.close();
  const second = service.close();
  await withTimeout(Promise.all([first, second]), 1_000, "close with unfinished and keepalive requests");
  await withTimeout(service.close(), 1_000, "repeated close");
  pending.destroy();
  agent.destroy();
  await assert.rejects(request(base, "/ping"));
});

test("control service: exact same-origin requests can save while mismatches stay rejected", async (t) => {
  const { base, service, pairsFile } = await start(t);
  const host = `127.0.0.1:${service.port}`;
  const origin = `http://${host}`;
  const state = await request(base, "/state", { headers: auth(service, origin) });
  assert.equal(state.status, 200);
  assert.equal(state.headers["access-control-allow-origin"], undefined);
  const saved = await request(base, "/pairs", {
    method: "POST",
    headers: auth(service, origin),
    body: JSON.stringify({
      pairs: [{ id: "fusion", lead: LEAD, worker: "p/same-origin" }],
      expectedRevision: JSON.parse(state.text).revision,
    }),
  });
  assert.equal(saved.status, 200);
  assert.equal(JSON.parse(saved.text).pairs[0].worker, "p/same-origin");
  assert.equal(JSON.parse(saved.text).revision, readPairsRevision(pairsFile));

  const localhostHost = `localhost:${service.port}`;
  const localhostOrigin = `http://${localhostHost}`;
  const localhostState = await request(base, "/state", { headers: { ...auth(service, localhostOrigin), host: localhostHost } });
  assert.equal(localhostState.status, 200);
  const opaqueState = await request(base, "/state", { headers: auth(service, "null") });
  assert.equal(opaqueState.status, 200);
  assert.equal(opaqueState.headers["access-control-allow-origin"], "null");
  const missingOrigin = await request(base, "/state", { headers: auth(service, null) });
  assert.equal(missingOrigin.status, 200);

  const unauthenticated = await request(base, "/pairs", {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: "{}",
  });
  assert.equal(unauthenticated.status, 401);

  for (const [label, headers] of [
    ["foreign origin", { ...auth(service, "https://evil.example") }],
    ["wrong port origin", { ...auth(service, `http://127.0.0.1:${service.port + 1}`) }],
    ["wrong scheme origin", { ...auth(service, `https://${host}`) }],
    ["cross-host origin", { ...auth(service, localhostOrigin) }],
    ["cross-host request host", { ...auth(service, origin), host: localhostHost }],
    ["wrong request host", { ...auth(service, origin), host: `127.0.0.1:${service.port + 1}` }],
  ]) {
    const denied = await request(base, "/state", { headers });
    assert.equal(denied.status, 403, label);
    assert.equal(denied.headers["access-control-allow-origin"], undefined, label);
  }
});

test("control service: CORS is limited to JSON API while HTML and static assets keep safe headers", async (t) => {
  const { base, service } = await start(t);
  const port = service.port;
  const api = await request(base, "/state", { headers: auth(service) });
  assert.equal(api.status, 200);
  assert.equal(api.headers["access-control-allow-origin"], "null");
  assert.equal(api.headers["access-control-allow-methods"], "GET, POST, OPTIONS");
  assert.equal(api.headers["access-control-allow-headers"], "Content-Type, X-Fusion-Token");
  assert.equal(api.headers["access-control-max-age"], "600");
  assert.equal(api.headers.vary, "Origin");
  assert.equal(api.headers["access-control-allow-credentials"], undefined);
  assert.equal(api.headers["x-content-type-options"], "nosniff");
  assert.equal(api.headers["referrer-policy"], "no-referrer");
  assert.equal(api.headers["cache-control"], "no-store");

  const apiError = await request(base, "/state", { headers: { origin: "null" } });
  assert.equal(apiError.status, 401);
  assert.equal(apiError.headers["access-control-allow-origin"], "null");

  const preflight = await request(base, "/pairs", {
    method: "OPTIONS",
    headers: { origin: "null", "access-control-request-method": "POST", "access-control-request-headers": "content-type,x-fusion-token" },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers["access-control-allow-origin"], "null");
  assert.equal(preflight.headers["access-control-allow-methods"], "GET, POST, OPTIONS");
  assert.equal(preflight.headers["access-control-allow-headers"], "Content-Type, X-Fusion-Token");
  assert.equal(preflight.headers["access-control-max-age"], "600");
  assert.equal(preflight.headers.vary, "Origin");

  const denied = await request(base, "/state", { headers: { origin: "https://evil.example", "x-fusion-token": service.token } });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers["access-control-allow-origin"], undefined);

  const opened = await request(base, service.createBootstrapPath("http://127.0.0.1:3425/weave"), {
    headers: { origin: "null", "sec-fetch-mode": "navigate" },
  });
  assert.equal(opened.status, 302);
  assert.equal(opened.headers["access-control-allow-origin"], undefined);
  const ui = await request(base, opened.headers.location, {
    headers: { origin: "null", "sec-fetch-mode": "navigate" },
  });
  assert.equal(ui.status, 200);
  assert.equal(ui.headers["access-control-allow-origin"], undefined);
  assert.equal(ui.headers["access-control-allow-methods"], undefined);
  assert.equal(ui.headers.vary, undefined);
  assert.equal(ui.headers["x-content-type-options"], "nosniff");
  assert.equal(ui.headers["referrer-policy"], "no-referrer");
  assert.equal(ui.headers["cache-control"], "no-store");
  const csp = ui.headers["content-security-policy"];
  assert.match(csp, /^default-src 'self';/);
  assert.ok(csp.includes(`connect-src 'self' http://127.0.0.1:${port} http://localhost:${port}`));
  assert.ok(csp.includes("script-src 'self'"));
  assert.ok(csp.includes("style-src 'self' 'unsafe-inline'"));
  assert.ok(csp.includes("base-uri 'none'"));
  assert.ok(csp.includes("form-action 'none'"));
  assert.doesNotMatch(csp, /frame-ancestors/);
  assert.doesNotMatch(csp, /unsafe-eval|\*|https:/);

  for (const name of ["session.js", "panel.js", "models.js", "pairs.js"]) {
    const asset = await request(base, `/ui/${name}`, { headers: { origin: "null" } });
    assert.equal(asset.status, 200, name);
    for (const header of [
      "access-control-allow-origin",
      "access-control-allow-methods",
      "access-control-allow-headers",
      "access-control-max-age",
    ]) {
      assert.equal(asset.headers[header], undefined, `${name} must not expose ${header}`);
    }
    assert.equal(asset.headers.vary, undefined);
    assert.equal(asset.headers["x-content-type-options"], "nosniff");
    assert.equal(asset.headers["referrer-policy"], "no-referrer");
    assert.equal(asset.headers["cache-control"], "no-store");
    assert.equal(asset.text.includes(service.token), false);
  }

  const staticOptions = await request(base, "/ui/panel.js", { method: "OPTIONS", headers: { origin: "null" } });
  assert.equal(staticOptions.status, 204);
  assert.equal(staticOptions.headers["access-control-allow-origin"], undefined);
  const missing = await request(base, "/not-an-api", { headers: { origin: "null" } });
  assert.equal(missing.status, 404);
  assert.equal(missing.headers["access-control-allow-origin"], undefined);
  const reused = await request(base, opened.headers.location, { headers: { origin: "null" } });
  assert.equal(reused.status, 403);
  assert.equal(reused.headers["access-control-allow-origin"], undefined);
  assert.match(reused.headers["content-security-policy"], /base-uri 'none'/);
});

test("control service: renderUi self-check fails explicitly without disabling the service", async (t) => {
  const logs = [];
  const viewport = '<meta name="viewport" content="width=device-width, initial-scale=1">';
  const variants = [
    ["missing bridge", PANEL_HTML.replace('<script src="_magpie/bridge.js"></script>', "")],
    ["missing panel", PANEL_HTML.replace('<script src="panel.js" defer></script>', "")],
    ["missing viewport", PANEL_HTML.replace(viewport, "")],
    [
      "leftover launcher",
      PANEL_HTML.replace(
        '<script src="_magpie/bridge.js"></script>',
        '<script src="_magpie/bridge.js"></script>\n<script src="_magpie/bridge.js"></script>',
      ),
    ],
  ];
  for (const [label, panelHtml] of variants) {
    assert.notEqual(panelHtml, PANEL_HTML, label);
    const { base, service, dir } = await start(t, { panelHtml, log: (line) => logs.push(line) });
    const origin = `http://127.0.0.1:${service.port}`;
    assert.equal((await request(base, "/ping")).status, 200, `${label}: service stays available`);
    const opened = await request(base, service.createBootstrapPath("http://127.0.0.1:3425/weave"), {
      headers: { origin, "sec-fetch-mode": "navigate" },
    });
    assert.equal(opened.status, 302, label);
    const broken = await request(base, opened.headers.location, {
      headers: { origin, "sec-fetch-mode": "navigate" },
    });
    assert.equal(broken.status, 500, label);
    assert.match(JSON.parse(broken.text).error, /template mismatch/, label);
    assert.equal(broken.text.includes(service.token), false, label);
    assert.equal(broken.headers["access-control-allow-origin"], undefined, label);
    const state = await request(base, "/state", { headers: auth(service, origin) });
    assert.equal(state.status, 200, `${label}: control API remains available`);
    for (const line of logs) {
      assert.equal(line.includes(dir), false, label);
      assert.equal(line.includes(service.token), false, label);
    }
  }
  const { base, service, dir } = await start(t, { log: (line) => logs.push(line) });
  const origin = `http://127.0.0.1:${service.port}`;
  const state = await request(base, "/state", { headers: auth(service, origin) });
  assert.equal(state.status, 200);
  const saved = await request(base, "/pairs", {
    method: "POST",
    headers: auth(service, origin),
    body: JSON.stringify({
      pairs: [{ id: "fusion", lead: LEAD, worker: "p/after-template-error" }],
      expectedRevision: JSON.parse(state.text).revision,
    }),
  });
  assert.equal(saved.status, 200);
  assert.equal(JSON.parse(saved.text).pairs[0].worker, "p/after-template-error");
  for (const line of logs) assert.equal(line.includes(dir), false);
});

test("control service: /state reports a pending migration and the first save backs the legacy file up", async (t) => {
  const logs = [];
  const f = fixture(t);
  writePairsDocumentAtomic(f.pairsFile, {
    schemaVersion: 2,
    hot: true,
    pairs: [
      { id: "auto", lead: LEAD, worker: WORKER },
      { id: "voyager", workflow: "swarm", lead: "p/v-lead", worker: "p/v-worker" },
    ],
  });
  const legacyBytes = fs.readFileSync(f.pairsFile);
  const service = await createControlService({
    pairsFile: f.pairsFile,
    servicePort: 0,
    persistedHot: true,
    initialState: loadPairs({ file: f.pairsFile, hot: true }),
    pluginDir: f.pluginDir,
    nonceTtlMs: f.nonceTtlMs,
    now: f.now,
    log: (line) => logs.push(line),
  });
  t.after(() => service.close());
  const base = `http://127.0.0.1:${service.port}`;

  const state = JSON.parse((await request(base, "/state", { headers: auth(service) })).text);
  assert.deepEqual(state.migration, {
    pending: true,
    dropped: [],
    renamed: [{ from: "auto", to: "fusion" }, { from: "voyager", to: "swarm" }],
  });
  assert.deepEqual(state.pairs.map((pair) => pair.id), ["fusion", "swarm"]);

  const saved = await request(base, "/pairs", {
    method: "POST",
    headers: auth(service),
    body: JSON.stringify({
      pairs: [
        { id: "fusion", lead: LEAD, worker: WORKER },
        { id: "swarm", workflow: "swarm", lead: "p/v-lead", worker: "p/v-worker" },
      ],
      expectedRevision: state.revision,
    }),
  });
  assert.equal(saved.status, 200);
  const backupFile = pairsBackupFile(f.pairsFile, legacyBytes);
  assert.equal(fs.readFileSync(backupFile).equals(legacyBytes), true, "the backup preserves the exact replaced bytes");

  const after = JSON.parse((await request(base, "/state", { headers: auth(service) })).text);
  assert.equal(after.migration, undefined, "the strict write cleared the pending migration");

  const second = await request(base, "/pairs", {
    method: "POST",
    headers: auth(service),
    body: JSON.stringify({
      pairs: [{ id: "fusion", lead: LEAD, worker: "p/second" }],
      expectedRevision: after.revision,
    }),
  });
  assert.equal(second.status, 200);
  assert.deepEqual(
    fs.readdirSync(f.dir).filter((name) => name.endsWith(".bak")),
    [path.basename(backupFile)],
    "a second strict write never writes a second backup",
  );
  for (const line of logs) {
    assert.equal(line.includes(f.dir), false, "log lines carry no local paths");
    assert.equal(line.includes(service.token), false);
  }
});

test("control service: session.js applies the weave-theme fragment and survives sandbox failures", async (t) => {
  const { base } = await start(t);
  const sessionJs = (await request(base, "/ui/session.js")).text;
  const theme = {
    v: 1,
    dark: true,
    wall: true,
    copy: true,
    tokens: { bg: "#101418", card: 42, "fg-2": "#abcdef", bogus: "#ffffff" },
  };
  const encode = (value) => `#weave-theme=${Buffer.from(JSON.stringify(value), "utf8").toString("base64url")}`;

  const run = (hash = encode(theme), { replaceStateThrows = false } = {}) => {
    const attrs = new Map();
    const styleProps = new Map();
    const root = {
      setAttribute: (name, value) => attrs.set(name, value),
      style: { setProperty: (name, value) => styleProps.set(name, value) },
      dataset: {},
    };
    const calls = [];
    const sandbox = {
      document: {
        documentElement: root,
        querySelector: (selector) => (selector === 'meta[name="fusion-token"]' ? { content: "tok-abc" } : null),
      },
      window: {
        location: {
          hash,
          search: "?bootstrap=secret&return=http%3A%2F%2Fexample%2Fweave",
          pathname: "/ui",
        },
        history: {
          replaceState: (...args) => {
            if (replaceStateThrows) throw new Error("sandboxed");
            calls.push(args);
          },
        },
      },
      URLSearchParams,
      atob,
      escape,
      decodeURIComponent,
    };
    vm.runInNewContext(sessionJs, sandbox);
    return { attrs, styleProps, root, calls, window: sandbox.window };
  };

  const themed = run();
  assert.equal(themed.attrs.get("data-theme"), "dark");
  assert.equal(themed.root.style.colorScheme, "dark");
  assert.equal(themed.attrs.get("data-magpie-wall"), "");
  assert.equal(themed.root.dataset.weaveCopy, "1");
  assert.equal(themed.styleProps.get("--magpie-bg"), "#101418");
  assert.equal(themed.styleProps.get("--magpie-fg-2"), "#abcdef");
  assert.equal(themed.styleProps.has("--magpie-card"), false, "non-string token values are ignored");
  assert.equal(themed.styleProps.has("--magpie-bogus"), false, "unknown token keys are ignored");
  assert.deepEqual(themed.calls[0][2], `/ui${encode(theme)}`, "the query is scrubbed; the theme fragment stays");
  assert.equal(themed.window.FUSION_TOKEN, "tok-abc");
  assert.equal(themed.window.FUSION_RETURN_URL, "http://example/weave");

  const wrongVersion = run(encode({ ...theme, v: 2 }));
  assert.equal(wrongVersion.attrs.has("data-theme"), false, "an unknown theme version is ignored wholesale");
  const garbage = run("#weave-theme=!!!not-base64!!!");
  assert.equal(garbage.attrs.has("data-theme"), false, "a broken fragment is ignored, not fatal");
  assert.equal(garbage.window.FUSION_TOKEN, "tok-abc");

  const sandboxed = run(encode(theme), { replaceStateThrows: true });
  assert.equal(sandboxed.window.FUSION_TOKEN, "tok-abc", "a replaceState refusal cannot kill the token read");
});

test("control service: responses and logs do not expose request bodies, tokens or local paths", async (t) => {
  const logs = [];
  const { base, service, dir, pairsFile } = await start(t, { log: (line) => logs.push(line) });
  const secret = "body-secret-9f3c";
  const bad = await request(base, "/pairs", {
    method: "POST",
    headers: auth(service),
    body: `{"pairs": "${secret}"`,
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.text.includes(secret), false);
  assert.equal(bad.text.includes(service.token), false);
  assert.equal(bad.text.includes(dir), false);

  fs.writeFileSync(pairsFile, "{ broken", "utf8");
  const state = await request(base, "/state", { headers: auth(service) });
  assert.equal(state.status, 200);
  assert.equal(state.text.includes(dir), false);
  assert.equal(state.text.includes(service.token), false);
  assert.equal(JSON.parse(state.text).error.includes(dir), false);
  const reset = await request(base, "/reset", { method: "POST", headers: auth(service) });
  assert.equal(reset.status, 500);
  assert.equal(reset.text.includes(dir), false);
  assert.equal(reset.text.includes(service.token), false);
  assert.equal(reset.text.includes(secret), false);
  assert.ok(logs.length > 0, "broken hot pairs should be logged");
  for (const line of logs) {
    assert.equal(line.includes(dir), false);
    assert.equal(line.includes(service.token), false);
    assert.equal(line.includes(secret), false);
  }
});
