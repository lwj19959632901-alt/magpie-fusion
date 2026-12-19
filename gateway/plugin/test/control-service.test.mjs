import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createControlService } from "../control-service.mjs";
import { loadPairs, readPairsRevision, writePairsDocumentAtomic } from "../pairs.mjs";

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LEAD = "dumate/kimi-k31";
const WORKER = "workbuddy/hy4flash";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-control-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t, { nonceTtlMs = 60_000, now = Date.now } = {}) {
  const dir = tempDir(t);
  const pluginDir = path.join(dir, "plugin");
  fs.mkdirSync(path.join(pluginDir, ".generated"), { recursive: true });
  fs.copyFileSync(path.join(PLUGIN_DIR, "panel.html"), path.join(pluginDir, "panel.html"));
  fs.copyFileSync(path.join(PLUGIN_DIR, "panel.js"), path.join(pluginDir, "panel.js"));
  fs.writeFileSync(path.join(pluginDir, ".generated", "models.js"), "window.MAGPIE_FUSION_MODELS = [];\n");
  fs.writeFileSync(path.join(pluginDir, ".generated", "pairs.js"), "window.MAGPIE_FUSION_PAIRS = [];\n");
  const pairsFile = path.join(dir, "pairs.json");
  writePairsDocumentAtomic(pairsFile, {
    schemaVersion: 2,
    hot: true,
    pairs: [{ id: "auto", lead: LEAD, worker: WORKER }],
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
  });
  t.after(() => service.close());
  return { ...f, service, base: `http://127.0.0.1:${service.port}` };
}

function request(base, pathname, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(pathname, base);
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method,
      headers,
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
    body: JSON.stringify({ pairs: [{ id: "auto", lead: LEAD, worker: WORKER }, { id: "auto", lead: LEAD, worker: WORKER }], expectedRevision: state.revision }),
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
      pairs: [{ id: "auto", lead: LEAD, worker: "glm/glm-5.3" }],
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
    body: JSON.stringify({ pairs: [{ id: "auto", lead: LEAD, worker: WORKER }], expectedRevision: first.revision }),
  });
  assert.equal(conflict.status, 409);

  writePairsDocumentAtomic(pairsFile, {
    schemaVersion: 2,
    hot: true,
    pairs: [{ id: "auto", lead: "file/new-lead", worker: "file/new-worker" }],
  });
  const reset = await request(base, "/reset", { method: "POST", headers: auth(service) });
  assert.equal(reset.status, 200);
  assert.equal(JSON.parse(reset.text).pairs[0].lead, "file/new-lead");
});

test("control service: bootstrap nonce is one-time and expires; unauthorized UI has no token", async (t) => {
  let clock = 1_000;
  const { base, service } = await start(t, { nonceTtlMs: 50, now: () => clock });
  const returned = "http://127.0.0.1:3425/fusion";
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
  assert.match(ui.text, /<meta name="fusion-token" content="[0-9a-f]{64}">/);
  assert.ok(ui.text.includes(service.token));
  assert.match(ui.text, /src="\.\/ui\/session\.js"/, "UI assets stay under a Magpie service proxy prefix");
  assert.match(ui.text, /src="\.\/ui\/panel\.js"/);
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
    body: JSON.stringify({ pairs: [{ id: "auto", lead: LEAD, worker }], expectedRevision: state.revision }),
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
