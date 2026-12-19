// gateway/plugin/control-service.mjs — authenticated loopback hot-save service.
//
// Apache-2.0. Original to this repository.
//
// The Magpie page sandbox cannot fetch, so it navigates its own iframe here.
// A one-time bootstrap nonce unlocks the editor HTML; the per-process token is
// returned only in a non-executable meta tag. Fixed scripts and generated feeds
// never contain the token. All writes use the shared pairs lock, raw-byte
// revision check and same-directory atomic rename from pairs.mjs.

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  HOT_SCHEMA_VERSION,
  atomicWriteFileSync,
  loadPairs,
  readPairsRevision,
  validatePairsStrict,
  withPairsLock,
  writePairsDocumentAtomic,
} from "./pairs.mjs";

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const CONTROL_FILENAME = "control.js";
const CONTROL_GLOBAL = "MAGPIE_FUSION_CONTROL";
const SERVICE_ID = "magpie-fusion";
const SERVICE_VERSION = 1;
const BODY_LIMIT = 64 * 1024;
const TOKEN_HEADER = ["x", "fusion", "token"].join("-");
const PROCESS_TOKEN = crypto.randomBytes(32).toString("hex");

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function defaultControlFile() {
  return fileURLToPath(new URL(`./.generated/${CONTROL_FILENAME}`, import.meta.url));
}

export function readControlMetadata(file) {
  try {
    const text = fs.readFileSync(file, "utf8");
    const cut = text.indexOf("=");
    if (cut < 0) return {};
    const parsed = JSON.parse(text.slice(cut + 1).trim().replace(/;$/, ""));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function writeControlMetadata(file, metadata) {
  atomicWriteFileSync(file, `window.${CONTROL_GLOBAL} = ${JSON.stringify(metadata)};\n`);
}

/** Loopback-only identity probe used to distinguish an owning Fusion host. */
export function probeFusionService(port, { timeoutMs = 500 } = {}) {
  const targetPort = Number(port);
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65_535) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const req = http.get({
      hostname: "127.0.0.1",
      port: targetPort,
      path: "/ping",
      headers: { host: `127.0.0.1:${targetPort}` },
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on("data", (chunk) => {
        size += chunk.length;
        if (size > 4 * 1024) {
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          finish(res.statusCode === 200 && body.ok === true && body.service === SERVICE_ID && body.version === SERVICE_VERSION);
        } catch {
          finish(false);
        }
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy());
    req.on("error", () => finish(false));
  });
}

const SESSION_JS = `(() => {
  "use strict";
  const params = new URLSearchParams(window.location.search);
  const returned = params.get("return");
  if (returned) window.FUSION_RETURN_URL = returned;
  params.delete("bootstrap");
  params.delete("return");
  const query = params.toString();
  window.history.replaceState(null, "", window.location.pathname + (query ? "?" + query : "") + window.location.hash);
  const meta = document.querySelector('meta[name="fusion-token"]');
  window.FUSION_TOKEN = meta && meta.content ? meta.content : "";
})();\n`;

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

function safeReturnUrl(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    if (parsed.username || parsed.password) return "";
    return parsed.href;
  } catch {
    return "";
  }
}

function pairSignature(pairs) {
  return JSON.stringify(Array.isArray(pairs) ? pairs : []);
}

function readJsonBody(req, { allowEmpty = false } = {}) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"] ?? 0);
    if (declared > BODY_LIMIT) {
      req.resume();
      reject(new HttpError(413, "request body exceeds 64 KiB"));
      return;
    }
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("error", onError);
      req.resume();
      reject(err);
    };
    const onData = (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        fail(new HttpError(413, "request body exceeds 64 KiB"));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      req.removeListener("error", onError);
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        if (allowEmpty && !raw.trim()) {
          resolve({});
          return;
        }
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("body must be a JSON object");
        resolve(parsed);
      } catch (err) {
        reject(new HttpError(400, `invalid JSON body: ${err?.message ?? err}`));
      }
    };
    const onError = (err) => fail(new HttpError(400, `request body failed: ${err?.message ?? err}`));
    req.on("data", onData);
    req.once("end", onEnd);
    req.once("error", onError);
  });
}

function renderErrorPage(message) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Fusion</title></head><body><p>${escapeHtml(message)}</p></body></html>`;
}

function renderUi(panelHtml, token, port) {
  const withMeta = panelHtml.replace(
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">\n<meta name="fusion-control-page" content="true">\n<meta name="fusion-token" content="' + escapeHtml(token) + '">',
  );
  return withMeta
    .replace('<script src="_magpie/bridge.js"></script>', '<script src="./ui/session.js"></script>')
    .replace('<script src="panel.js" defer></script>', '<script src="./ui/panel.js" defer></script>');
}

export async function createControlService({
  pairsFile,
  servicePort = 39427,
  persistedHot = false,
  initialState = null,
  onApplied,
  pluginDir = PLUGIN_DIR,
  nonceTtlMs = 60_000,
  now = Date.now,
  log = () => {},
} = {}) {
  if (!pairsFile) throw new Error("control service requires pairsFile");
  const port = Number(servicePort);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error("servicePort must be an integer in 0..65535");
  const token = PROCESS_TOKEN;
  const tokenBytes = Buffer.from(token, "utf8");
  const nonces = new Map();
  const panelHtml = fs.readFileSync(path.join(pluginDir, "panel.html"), "utf8");
  const panelJs = fs.readFileSync(path.join(pluginDir, "panel.js"), "utf8");
  let runtime = {
    hot: Boolean(persistedHot || initialState?.hot),
    revision: initialState?.revision ?? readPairsRevision(pairsFile),
    pairs: Array.isArray(initialState?.pairs) ? initialState.pairs : [],
    error: initialState?.error ?? "",
  };
  let actualPort = port;
  let closed = false;

  const reload = (forceHot = runtime.hot) => {
    const loaded = loadPairs({ file: pairsFile, hot: forceHot, log });
    runtime = {
      hot: loaded.hot,
      revision: loaded.revision,
      pairs: loaded.pairs,
      error: loaded.error ?? "",
    };
    return runtime;
  };
  const state = () => ({
    ok: true,
    mode: runtime.hot ? "hot" : "legacy",
    hot: runtime.hot,
    revision: runtime.revision,
    pairs: runtime.pairs,
    ...(runtime.error ? { error: runtime.error } : {}),
  });

  const createNonce = () => {
    const timestamp = now();
    for (const [key, expiry] of nonces) if (expiry <= timestamp) nonces.delete(key);
    const nonce = crypto.randomBytes(24).toString("hex");
    nonces.set(nonce, timestamp + nonceTtlMs);
    return nonce;
  };
  const consumeNonce = (nonce) => {
    const expiry = nonces.get(nonce);
    if (!nonce || expiry === undefined || expiry < now()) {
      nonces.delete(nonce);
      return false;
    }
    nonces.delete(nonce);
    return true;
  };

  const cors = (origin) => origin === "null" ? {
    "access-control-allow-origin": "null",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "Content-Type, X-Fusion-Token",
    "access-control-max-age": "600",
    vary: "Origin",
  } : {};
  const send = (res, status, body, headers = {}, origin) => {
    if (closed || res.destroyed) return;
    res.writeHead(status, { "cache-control": "no-store", ...cors(origin), ...headers });
    res.end(body);
  };
  const sendJson = (res, status, value, origin) => send(res, status, JSON.stringify(value), { "content-type": "application/json; charset=utf-8" }, origin);
  const sendHtml = (res, status, html, origin) => send(res, status, html, {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": `default-src 'self'; connect-src 'self' http://127.0.0.1:${actualPort} http://localhost:${actualPort}; script-src 'self'; style-src 'unsafe-inline'`,
  }, origin);

  const validateHostOrigin = (req) => {
    const host = String(req.headers.host ?? "");
    const allowed = new Set([`127.0.0.1:${actualPort}`, `localhost:${actualPort}`]);
    if (!allowed.has(host)) throw new HttpError(403, "Host not allowed");
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== "null") throw new HttpError(403, "Origin not allowed");
  };
  const authorizeNavigation = (req) => {
    const mode = String(req.headers["sec-fetch-mode"] ?? "");
    if (mode && mode !== "navigate") throw new HttpError(403, "bootstrap is navigation-only");
  };
  const authorize = (req) => {
    const supplied = String(req.headers[TOKEN_HEADER] ?? "");
    const suppliedBytes = Buffer.from(supplied, "utf8");
    if (suppliedBytes.length !== tokenBytes.length || !crypto.timingSafeEqual(suppliedBytes, tokenBytes)) {
      throw new HttpError(401, "invalid or missing Fusion token");
    }
  };

  let writeQueue = Promise.resolve();
  const enqueue = (task) => {
    const run = writeQueue.then(task, task);
    writeQueue = run.catch(() => {});
    return run;
  };
  const savePairs = (body) => enqueue(() => {
    if (typeof body.expectedRevision !== "string" || !/^[0-9a-f]{64}$/.test(body.expectedRevision)) {
      throw new HttpError(400, "expectedRevision must be a SHA-256 hex string");
    }
    const strict = validatePairsStrict(body.pairs);
    if (strict.error) throw new HttpError(400, strict.error);
    return withPairsLock(pairsFile, () => {
      const currentRevision = readPairsRevision(pairsFile);
      if (currentRevision !== body.expectedRevision) throw new HttpError(409, "pairs changed; refetch state and retry");
      const before = pairSignature(runtime.pairs);
      writePairsDocumentAtomic(pairsFile, { schemaVersion: HOT_SCHEMA_VERSION, hot: true, pairs: strict.pairs });
      reload(true);
      if (typeof onApplied === "function") onApplied(runtime);
      return {
        ok: true,
        revision: runtime.revision,
        pairs: runtime.pairs,
        requiresModelRefresh: before !== pairSignature(runtime.pairs),
      };
    });
  });
  const resetPairs = () => enqueue(() => withPairsLock(pairsFile, () => {
    if (!runtime.hot) throw new HttpError(400, "hot mode is not active; save once before reset");
    reload(true);
    if (runtime.error) throw new HttpError(500, runtime.error);
    if (typeof onApplied === "function") onApplied(runtime);
    return state();
  }));

  const server = http.createServer((req, res) => {
    void (async () => {
      const origin = req.headers.origin;
      try {
        validateHostOrigin(req);
        if (req.method === "OPTIONS") {
          send(res, 204, "", {}, origin);
          return;
        }
        const url = new URL(req.url ?? "/", `http://127.0.0.1:${actualPort}`);
        if (req.method === "GET" && url.pathname === "/ping") {
          sendJson(res, 200, { ok: true, service: SERVICE_ID, version: SERVICE_VERSION }, origin);
          return;
        }
        if (req.method === "GET" && url.pathname === "/ui/bootstrap") {
          authorizeNavigation(req);
          const returned = safeReturnUrl(url.searchParams.get("return"));
          if (!returned) throw new HttpError(400, "return must be an http(s) URL");
          const nonce = createNonce();
          const location = `/ui?bootstrap=${encodeURIComponent(nonce)}&return=${encodeURIComponent(returned)}`;
          send(res, 302, "", { location }, origin);
          return;
        }
        if (req.method === "GET" && url.pathname === "/ui") {
          authorizeNavigation(req);
          if (!consumeNonce(String(url.searchParams.get("bootstrap") ?? ""))) {
            sendHtml(res, 403, renderErrorPage("引导已失效或已使用，请返回 Magpie 重新打开。"), origin);
            return;
          }
          if (!safeReturnUrl(url.searchParams.get("return"))) {
            sendHtml(res, 400, renderErrorPage("return 必须是有效的 http(s) 地址。"), origin);
            return;
          }
          sendHtml(res, 200, renderUi(panelHtml, token, actualPort), origin);
          return;
        }
        if (req.method === "GET" && url.pathname === "/ui/session.js") {
          send(res, 200, SESSION_JS, { "content-type": "application/javascript; charset=utf-8" }, origin);
          return;
        }
        if (req.method === "GET" && url.pathname === "/ui/panel.js") {
          send(res, 200, panelJs, { "content-type": "application/javascript; charset=utf-8" }, origin);
          return;
        }
        if (req.method === "GET" && (url.pathname === "/ui/models.js" || url.pathname === "/ui/pairs.js")) {
          const name = url.pathname === "/ui/models.js" ? "models.js" : "pairs.js";
          const file = path.join(pluginDir, ".generated", name);
          try {
            send(res, 200, fs.readFileSync(file), { "content-type": "application/javascript; charset=utf-8" }, origin);
          } catch {
            throw new HttpError(404, "generated asset not ready");
          }
          return;
        }
        if (req.method === "GET" && url.pathname === "/state") {
          authorize(req);
          if (runtime.hot) reload(true);
          sendJson(res, 200, state(), origin);
          return;
        }
        if (req.method === "POST" && url.pathname === "/pairs") {
          authorize(req);
          const body = await readJsonBody(req);
          sendJson(res, 200, await savePairs(body), origin);
          return;
        }
        if (req.method === "POST" && url.pathname === "/reset") {
          authorize(req);
          await readJsonBody(req, { allowEmpty: true });
          sendJson(res, 200, await resetPairs(), origin);
          return;
        }
        throw new HttpError(404, "not found");
      } catch (err) {
        const status = err instanceof HttpError ? err.status : err?.code === "PAIRS_LOCK_BUSY" ? 409 : 500;
        const message = err instanceof HttpError ? err.message : err?.code === "PAIRS_LOCK_BUSY" ? err.message : `internal error: ${err?.message ?? err}`;
        if (status === 500) log(`control service error: ${message}`);
        sendJson(res, status, { ok: false, error: message }, origin);
      }
    })();
  });

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      actualPort = server.address().port;
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });

  return {
    token,
    port: actualPort,
    pairsFile: path.resolve(pairsFile),
    createBootstrapPath(returnUrl = "") {
      const returned = safeReturnUrl(returnUrl);
      return `/ui/bootstrap?return=${encodeURIComponent(returned || `http://127.0.0.1:${actualPort}/`)}`;
    },
    getState: state,
    async close() {
      if (closed) return;
      closed = true;
      nonces.clear();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
