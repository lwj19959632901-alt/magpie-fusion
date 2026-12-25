// gateway/plugin/updates.mjs — the update-notes snapshot behind the Swarm panel.
//
// Apache-2.0. Original to this repository.
//
// The provider panel (panel.html) runs inside magpie's sandbox:
// `connect-src 'none'`, so it cannot ask GitHub for release notes itself. What
// it CAN load is a script from its own folder (pagePolicy in magpie's
// pluginpage.go allows the token directory). This module therefore writes that
// script — `.generated/update.js` — from the host side:
//
//   window.MAGPIE_SWARM_UPDATE = { current, latest, upToDate, releases: [{ version, name, notes, url, publishedAt }...], checkedAt }
//
// 🔴 Where it is written: under `import.meta.url` (beside panel.html), inside
// the dot-prefixed `.generated/` subdirectory — the same path rule as
// models.mjs: servable to the panel, invisible to magpie's pathsStamp walk
// (yetone/magpie#7198), gitignored.
//
// 🔴 What leaves this machine: ONE read-only GET to the public GitHub Releases
// API (api.github.com), every 6 hours after a success / 1 hour after a failure,
// carrying no credentials and no local data — only the fixed public URL and a
// User-Agent naming the plugin version. The request gate is strict: https
// only, hostname exactly api.github.com, the exact releases path, no userinfo
// and no fragment, and a defense-in-depth private/loopback/reserved hostname
// rejection. Redirects are never followed; the response is capped at 512 KiB
// and the request times out after 8 s. A failed check is one log line and
// keeps the previous snapshot (never a false "up to date").
//
// Why this exists: GitHub-installed Magpie plugins are manual-update by
// default, and Magpie's community-plugin "What's new" (changes.json) does not
// cover them. The panel mirrors that fold with the plugin's own release notes:
// a folded 更新说明 bar appears only when a newer GitHub Release exists, opens
// to show every release newer than the installed version plus how to update,
// and disappears once the installed version catches up.
//
// 0.50.0: initial version.

import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { GENERATED_DIRNAME } from "./models.mjs";

/** The global the panel reads (see panel.js). */
export const UPDATE_GLOBAL = "MAGPIE_SWARM_UPDATE";
/** The file the panel loads; its content is window.MAGPIE_SWARM_UPDATE. */
export const UPDATE_FILENAME = "update.js";
/** The public GitHub Releases API list for this repository (newest first). */
export const RELEASES_API_URL = "https://api.github.com/repos/lwj19959632901-alt/magpie-swarm/releases?per_page=20";
/** The human-facing releases page (fallback link and "see all" target). */
export const RELEASES_PAGE_URL = "https://github.com/lwj19959632901-alt/magpie-swarm/releases";
/** How long a SUCCESSFUL check is trusted before the next one. */
export const UPDATE_TTL_MS = 6 * 60 * 60 * 1000;
/** How long a FAILED check waits before retrying. */
export const UPDATE_RETRY_MS = 60 * 60 * 1000;
/** Abort a release check that hangs. */
export const UPDATE_REQUEST_TIMEOUT_MS = 8 * 1000;
/** Hard cap on the response body (the release list is tiny; a runaway is refused). */
export const UPDATE_MAX_BYTES = 512 * 1024;
/** At most this many newer releases are carried into the snapshot. */
export const UPDATE_MAX_RELEASES = 10;
/** Per-release plain-text notes cap (the panel shows a readable excerpt). */
export const UPDATE_NOTES_MAX_CHARS = 4000;
/** Delay before the first check after the host starts (let config() return first). */
export const UPDATE_INITIAL_DELAY_MS = 1500;

/** The exact repository owner/name this build checks (pinned against package.json in tests). */
const REPO_OWNER = "lwj19959632901-alt";
const REPO_NAME = "magpie-swarm";
const RELEASES_PATH = `/repos/${REPO_OWNER}/${REPO_NAME}/releases`;
const RELEASES_QUERY = "?per_page=20";

/**
 * The default destination: update.js inside the plugin folder's `.generated/`
 * subdirectory (same directory as models.js; fileURLToPath keeps Windows
 * paths intact).
 */
export function defaultUpdateFile() {
  return fileURLToPath(new URL(`./${GENERATED_DIRNAME}/${UPDATE_FILENAME}`, import.meta.url));
}

/**
 * Parse a plain semantic version `X.Y.Z` (a single leading `v` tolerated).
 * Pre-release suffixes, build metadata and anything else return null.
 */
export function parseVersion(raw) {
  if (typeof raw !== "string") return null;
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(raw.trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

/** Coerce a string or parsed version to {major, minor, patch}; throws when invalid. */
function parsedVersion(value) {
  const parsed = typeof value === "string" ? parseVersion(value) : value;
  if (
    !parsed ||
    typeof parsed !== "object" ||
    !Number.isInteger(parsed.major) ||
    !Number.isInteger(parsed.minor) ||
    !Number.isInteger(parsed.patch)
  ) {
    throw new Error(`无效的版本号：${JSON.stringify(value)}`);
  }
  return parsed;
}

/** -1 / 0 / 1 comparing two versions (strings or parsed objects). */
export function compareVersions(a, b) {
  const left = parsedVersion(a);
  const right = parsedVersion(b);
  if (left.major !== right.major) return left.major < right.major ? -1 : 1;
  if (left.minor !== right.minor) return left.minor < right.minor ? -1 : 1;
  if (left.patch !== right.patch) return left.patch < right.patch ? -1 : 1;
  return 0;
}

/**
 * Release-body markdown -> plain text for the panel: CRLF/CR normalized to LF,
 * heading markers and bold/backtick markup stripped, 3+ blank lines collapsed
 * to one blank line, trimmed, then capped at UPDATE_NOTES_MAX_CHARS with a
 * trailing ellipsis. Bullets and plain lines stay readable (textContent +
 * white-space: pre-wrap renders them as written).
 */
export function plainNotes(markdown) {
  let text = String(markdown == null ? "" : markdown).replace(/\r\n?/g, "\n");
  text = text.replace(/^#{1,6}\s+/gm, "");
  text = text.replace(/\*\*/g, "").replace(/`/g, "");
  text = text.replace(/\n{3,}/g, "\n\n").trim();
  if (text.length > UPDATE_NOTES_MAX_CHARS) {
    text = text.slice(0, UPDATE_NOTES_MAX_CHARS) + "…";
  }
  return text;
}

/** A trimmed non-empty string, or "". */
function trimmedString(value) {
  return typeof value === "string" ? value.trim() : "";
}

/** A valid ISO timestamp string, or "" (never throws on garbage). */
function isoPublishedAt(value) {
  const text = trimmedString(value);
  if (!text) return "";
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? text : "";
}

/**
 * The releases payload (GitHub's array) -> the panel snapshot.
 *
 * - a non-array payload throws: the caller treats it as a failed check and
 *   never writes a false "up to date";
 * - drafts and prereleases are skipped, as are invalid or non-newer tags;
 * - releases are sorted newest-first, deduped by version (first wins), capped
 *   at UPDATE_MAX_RELEASES;
 * - a link only survives when it is an https://github.com/ URL, otherwise the
 *   releases page is used.
 */
export function selectUpdateInfo(payload, currentVersion, nowMs) {
  if (!Array.isArray(payload)) throw new Error("GitHub Releases 响应不是数组");
  const current = parsedVersion(currentVersion);
  const currentText = typeof currentVersion === "string" ? currentVersion.trim() : `${current.major}.${current.minor}.${current.patch}`;
  const newer = [];
  for (const release of payload) {
    if (!release || typeof release !== "object") continue;
    if (release.draft === true || release.prerelease === true) continue;
    const version = parseVersion(release.tag_name);
    if (!version) continue;
    if (compareVersions(version, current) <= 0) continue;
    const versionText = `${version.major}.${version.minor}.${version.patch}`;
    const rawUrl = typeof release.html_url === "string" ? release.html_url : typeof release.url === "string" ? release.url : "";
    const url = rawUrl.startsWith("https://github.com/") ? rawUrl : RELEASES_PAGE_URL;
    newer.push({
      version: versionText,
      name: trimmedString(release.name) || `v${versionText}`,
      notes: plainNotes(release.body),
      url,
      publishedAt: isoPublishedAt(release.published_at),
    });
  }
  newer.sort((a, b) => compareVersions(b.version, a.version));
  const seen = new Set();
  const releases = [];
  for (const release of newer) {
    if (seen.has(release.version)) continue;
    seen.add(release.version);
    releases.push(release);
    if (releases.length >= UPDATE_MAX_RELEASES) break;
  }
  const latest = releases.length > 0 ? releases[0].version : currentText;
  return {
    current: currentText,
    latest,
    upToDate: releases.length === 0,
    releases,
    checkedAt: new Date(nowMs).toISOString(),
  };
}

/** JSON that is safe inside an external script (no `</script>` break-out, no line separators). */
function scriptSafeJson(value) {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/** The exact update.js file content. */
export function renderUpdateJs(data) {
  return `window.${UPDATE_GLOBAL} = ${scriptSafeJson(data)};\n`;
}

let tempCounter = 0;

/**
 * Atomic write: a sibling temp file, then rename over the target. Returns true
 * when the file changed, false when it already had these bytes. Throws on fs
 * errors (the caller logs one line and keeps the previous snapshot).
 */
export function writeUpdateFile(file, data, fsImpl = fs) {
  const impl = fsImpl && typeof fsImpl === "object" && fsImpl.fsImpl ? fsImpl.fsImpl : fsImpl;
  const content = typeof data === "string" ? data : renderUpdateJs(data);
  const target = path.resolve(file);
  try {
    if (impl.readFileSync(target, "utf8") === content) return false;
  } catch {
    // Missing or unreadable: write it.
  }
  const dir = path.dirname(target);
  impl.mkdirSync(dir, { recursive: true });
  tempCounter += 1;
  const tmp = path.join(dir, `.${path.basename(target)}.tmp-${process.pid}-${Date.now().toString(36)}-${tempCounter}`);
  try {
    impl.writeFileSync(tmp, content, "utf8");
    impl.renameSync(tmp, target);
  } catch (err) {
    try {
      impl.unlinkSync(tmp);
    } catch {
      // The rename may already have consumed it.
    }
    throw err;
  }
  return true;
}

/** Strip IPv6 brackets and lowercase; "" when not a string. */
function bareHostname(hostname) {
  let host = String(hostname == null ? "" : hostname).trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  return host;
}

/**
 * Defense in depth: true when a hostname is a loopback, private, link-local or
 * otherwise reserved literal/name that a server-side request must never reach.
 * Hostnames are compared after lowercasing and bracket stripping.
 */
export function isPrivateOrReservedHostname(hostname) {
  const host = bareHostname(hostname);
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  // IPv6 literals.
  if (host.includes(":")) {
    if (host === "::" || host === "::1") return true;
    if (/^0{0,4}:{1,2}0{0,4}:?0{0,4}:?0{0,4}:?0{0,4}:?0{0,4}:?0{0,4}:?0{0,4}1$/.test(host)) return true; // expanded ::1
    if (/^f[cd][0-9a-f]{2}:/.test(host)) return true; // fc00::/7 unique-local
    if (/^fe[89ab][0-9a-f]:/.test(host)) return true; // fe80::/10 link-local
    if (/^ff[0-9a-f]{2}:/.test(host)) return true; // multicast
    if (host.startsWith("::ffff:")) {
      // IPv4-mapped IPv6: judge the embedded IPv4 address.
      const mapped = host.slice("::ffff:".length);
      if (/^\d+\.\d+\.\d+\.\d+$/.test(mapped)) return isPrivateOrReservedHostname(mapped);
      return true;
    }
    return false;
  }
  // IPv4 literals (plain dotted-quad; odd numeric forms are rejected as unsafe).
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const octets = v4.slice(1).map(Number);
    if (octets.some((part) => part > 255)) return true;
    const [a, b] = octets;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 127) return true; // loopback
    if (a === 169 && b === 254) return true; // link-local
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a >= 224) return true; // multicast + reserved + broadcast
    return false;
  }
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return true; // bare integer / hex IPv4 form
  return false;
}

/**
 * The server-side request gate. Accepts only the exact public GitHub Releases
 * URL this module was built for:
 *   - https:, no username/password, no fragment;
 *   - hostname exactly api.github.com (case-insensitive);
 *   - pathname exactly /repos/<owner>/<repo>/releases;
 *   - query exactly ?per_page=20 (or none);
 *   - plus the private/loopback/reserved hostname check as defense in depth.
 * Throws on rejection; returns the parsed URL.
 */
export function assertSafeUpdateUrl(url) {
  let parsed;
  try {
    parsed = url instanceof URL ? new URL(url.href) : new URL(String(url));
  } catch {
    throw new Error(`无效的更新检查地址：${String(url)}`);
  }
  if (parsed.protocol !== "https:") throw new Error(`更新检查只允许 https：${parsed.protocol}`);
  if (parsed.username || parsed.password) throw new Error("更新检查地址不能带用户名或密码");
  if (parsed.hash) throw new Error("更新检查地址不能带 fragment");
  const host = bareHostname(parsed.hostname);
  if (isPrivateOrReservedHostname(host)) throw new Error(`更新检查拒绝内网/回环/保留地址：${host}`);
  if (host !== "api.github.com") throw new Error(`更新检查只允许 api.github.com：${host}`);
  if (parsed.pathname !== RELEASES_PATH) throw new Error(`更新检查只允许 ${RELEASES_PATH}：${parsed.pathname}`);
  if (parsed.search !== "" && parsed.search !== RELEASES_QUERY) {
    throw new Error(`更新检查只允许查询 ${RELEASES_QUERY}：${parsed.search}`);
  }
  return parsed;
}

/** The request headers: public metadata only, no credentials, no local data. */
function requestHeaders(userAgent) {
  return {
    Accept: "application/vnd.github+json",
    "User-Agent": String(userAgent || "magpie-swarm"),
    "X-GitHub-Api-Version": "2022-11-28",
  };
}

/**
 * Default transport: node:https GET (NOT global fetch — Magpie patches global
 * fetch to strip x-magpie-* headers and proxy per account). Only HTTP 200 is
 * accepted; redirects are never followed; the body is capped; timeout and the
 * optional signal destroy the request. Resolves { status, body }.
 */
function httpsGetJson(url, { headers, signal, timeoutMs = UPDATE_REQUEST_TIMEOUT_MS, maxBytes = UPDATE_MAX_BYTES }) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    let settled = false;
    let timer = null;
    let req = null;
    const settle = (err, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        signal?.removeEventListener?.("abort", onAbort);
      } catch {
        // A plain {aborted} object is the caller's business.
      }
      if (err) reject(err);
      else resolve(value);
    };
    const onAbort = () => {
      const reason = signal?.reason instanceof Error ? signal.reason : new Error("aborted");
      try {
        req?.destroy(reason);
      } catch {
        // Already destroyed.
      }
      settle(reason);
    };
    req = https.request(
      {
        hostname: target.hostname,
        port: target.port || 443,
        path: `${target.pathname}${target.search}`,
        method: "GET",
        headers,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status !== 200) {
          res.resume();
          req.destroy();
          settle(new Error(`GitHub Releases API returned HTTP ${status}`));
          return;
        }
        const chunks = [];
        let total = 0;
        res.on("data", (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.length;
          if (total > maxBytes) {
            res.destroy();
            req.destroy();
            settle(new Error(`GitHub Releases response exceeds ${maxBytes} bytes`));
            return;
          }
          chunks.push(buf);
        });
        res.on("end", () => settle(null, { status, body: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", (err) => settle(err));
      },
    );
    req.on("error", (err) => settle(err));
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        const err = new Error(`GitHub Releases request timed out after ${timeoutMs}ms`);
        try {
          req.destroy(err);
        } catch {
          // Already destroyed.
        }
        settle(err);
      }, timeoutMs);
      timer.unref?.();
    }
    req.end();
  });
}

/**
 * Fetch and parse the GitHub Releases payload.
 *
 * `requestImpl` is the test seam:
 *   (url, { headers, signal, timeoutMs }) => Promise<{ status, body: string }>
 * The default is the node:https GET above. Any status other than 200, an
 * oversized body, a timeout/abort or invalid JSON throws.
 */
export async function fetchReleasesJson({
  url = RELEASES_API_URL,
  userAgent = "magpie-swarm",
  timeoutMs = UPDATE_REQUEST_TIMEOUT_MS,
  maxBytes = UPDATE_MAX_BYTES,
  requestImpl = httpsGetJson,
  signal,
} = {}) {
  const safe = assertSafeUpdateUrl(url);
  const headers = requestHeaders(userAgent);
  const controller = new AbortController();
  let timedOut = false;
  let timer = null;
  const onOuterAbort = () => {
    controller.abort(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
  };
  if (signal) {
    if (signal.aborted) onOuterAbort();
    else signal.addEventListener("abort", onOuterAbort, { once: true });
  }
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`GitHub Releases request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
  }
  try {
    if (controller.signal.aborted) throw controller.signal.reason ?? new Error("aborted");
    const res = await requestImpl(safe.href, { headers, signal: controller.signal, timeoutMs });
    if (!res || typeof res !== "object") throw new Error("GitHub Releases 请求没有返回响应");
    const status = Number(res.status) || 0;
    if (status !== 200) throw new Error(`GitHub Releases API returned HTTP ${status}`);
    const body = typeof res.body === "string" ? res.body : res.body == null ? "" : String(res.body);
    if (Buffer.byteLength(body, "utf8") > maxBytes) throw new Error(`GitHub Releases response exceeds ${maxBytes} bytes`);
    try {
      return JSON.parse(body);
    } catch (err) {
      throw new Error(`GitHub Releases 响应不是合法 JSON：${err?.message ?? err}`);
    }
  } catch (err) {
    if (timedOut) throw new Error(`GitHub Releases request timed out after ${timeoutMs}ms`);
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    try {
      signal?.removeEventListener?.("abort", onOuterAbort);
    } catch {
      // A plain {aborted} object is the caller's business.
    }
  }
}

/** The baseline snapshot: installed version known, no check has landed yet. */
function baselineFor(currentVersion) {
  return { current: currentVersion, latest: null, upToDate: false, releases: [], checkedAt: null };
}

/** Read back the `current` field from an existing update.js, or null. */
function readCurrentFromFile(file, fsImpl) {
  try {
    const text = fsImpl.readFileSync(file, "utf8");
    const cut = String(text).indexOf("=");
    if (cut < 0) return null;
    const body = String(text).slice(cut + 1).trim().replace(/;$/, "").trim();
    const parsed = JSON.parse(body);
    return parsed && typeof parsed === "object" && typeof parsed.current === "string" ? parsed.current : null;
  } catch {
    return null;
  }
}

/**
 * The host-side update-notes checker.
 *
 *   touch()    write the baseline when missing/for a new version, and schedule
 *              one check when none is due soon (fire-and-forget, never awaited)
 *   check()    run one check now; resolves the snapshot or null — never rejects
 *   read()     the last snapshot written (baseline or checked), or null
 *   close()    drop the pending timer, abort an in-flight request, ignore late
 *              results; idempotent
 *
 * Single-flight; success re-checks after ttlMs, failure retries after retryMs
 * (one log line, previous snapshot untouched); every timer is unref'd.
 * scheduleImpl/clearImpl are the test seam for driving timers by hand.
 */
export function createUpdateChecker({
  log,
  fetchImpl,
  file = defaultUpdateFile(),
  currentVersion,
  now = () => Date.now(),
  ttlMs = UPDATE_TTL_MS,
  retryMs = UPDATE_RETRY_MS,
  scheduleImpl = (callback, delayMs) => {
    const handle = setTimeout(callback, delayMs);
    handle.unref?.();
    return handle;
  },
  clearImpl = (handle) => clearTimeout(handle),
  initialDelayMs = UPDATE_INITIAL_DELAY_MS,
  requestTimeoutMs = UPDATE_REQUEST_TIMEOUT_MS,
  maxBytes = UPDATE_MAX_BYTES,
  fsImpl = fs,
} = {}) {
  const emit = typeof log === "function" ? log : () => {};
  const version = typeof currentVersion === "string" ? currentVersion.trim() : "";
  const versionValid = parseVersion(version) !== null;
  const transport =
    typeof fetchImpl === "function"
      ? fetchImpl
      : (url, opts = {}) =>
          fetchReleasesJson({
            url,
            userAgent: `magpie-swarm/${version}`,
            timeoutMs: requestTimeoutMs,
            maxBytes,
            signal: opts.signal,
          });

  let closed = false;
  let inFlight = null;
  let activeController = null;
  let timer = null;
  let lastSuccessAt = 0;
  let lastFailureAt = 0;
  let lastLoggedSig = "";
  let lastData = null;
  let invalidLogged = false;
  let baselineWriteLogged = false;

  const scheduleNext = (delayMs) => {
    if (closed || timer) return;
    timer = scheduleImpl(() => {
      timer = null;
      void check();
    }, delayMs);
  };

  const due = () => {
    const stamp = now();
    if (lastSuccessAt && stamp - lastSuccessAt < ttlMs) return false;
    if (lastFailureAt && stamp - lastFailureAt < retryMs) return false;
    return true;
  };

  const writeBaseline = () => {
    const existing = readCurrentFromFile(file, fsImpl);
    if (existing === version) return;
    const baseline = baselineFor(version);
    try {
      writeUpdateFile(file, baseline, fsImpl);
      lastData = baseline;
    } catch (err) {
      if (!baselineWriteLogged) {
        baselineWriteLogged = true;
        emit(`update check: baseline write failed: ${err?.message ?? err}`);
      }
    }
  };

  const check = () => {
    if (closed) return Promise.resolve(null);
    if (inFlight) return inFlight;
    if (!versionValid) return Promise.resolve(null);
    const controller = new AbortController();
    activeController = controller;
    inFlight = (async () => {
      try {
        const payload = await transport(RELEASES_API_URL, { signal: controller.signal });
        if (closed) return null;
        const data = selectUpdateInfo(payload, version, now());
        if (closed) return null;
        writeUpdateFile(file, data, fsImpl);
        lastData = data;
        lastSuccessAt = now();
        lastFailureAt = 0;
        const sig = `${data.current}|${data.latest}|${data.releases.map((release) => release.version).join(",")}`;
        if (sig !== lastLoggedSig) {
          lastLoggedSig = sig;
          if (data.upToDate) emit(`update check: v${data.current} is up to date`);
          else emit(`update check: v${data.current} -> v${data.latest} (${data.releases.length} new release(s))`);
        }
        scheduleNext(ttlMs);
        return data;
      } catch (err) {
        if (closed) return null;
        lastFailureAt = now();
        emit(`update check failed: ${err?.message ?? err}`);
        scheduleNext(retryMs);
        return null;
      } finally {
        if (activeController === controller) activeController = null;
        inFlight = null;
      }
    })();
    return inFlight;
  };

  const touch = () => {
    if (closed) return;
    if (!versionValid) {
      if (!invalidLogged) {
        invalidLogged = true;
        emit(`update check: invalid current version ${JSON.stringify(currentVersion)}`);
      }
      return;
    }
    writeBaseline();
    if (inFlight || timer) return;
    if (!due()) return;
    scheduleNext(initialDelayMs);
  };

  const read = () => lastData;

  const close = () => {
    if (closed) return;
    closed = true;
    if (timer) {
      clearImpl(timer);
      timer = null;
    }
    if (activeController) {
      const controller = activeController;
      activeController = null;
      controller.abort(new Error("update checker closed"));
    }
  };

  return { touch, check, read, close };
}
