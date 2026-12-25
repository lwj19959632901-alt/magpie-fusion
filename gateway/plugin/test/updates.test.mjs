// The Swarm panel's update-notes checker (gateway/plugin/updates.mjs): the
// public GitHub Releases metadata -> .generated/update.js snapshot behind the
// folded 更新说明 bar. Every network call is faked; every file write lands in a
// mkdtemp directory cleaned up in t.after.
//
// Run with: node --test test/*.test.mjs (from gateway/plugin).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import SwarmPlugin from "../index.mjs";
import {
  RELEASES_API_URL,
  RELEASES_PAGE_URL,
  UPDATE_FILENAME,
  UPDATE_GLOBAL,
  UPDATE_INITIAL_DELAY_MS,
  UPDATE_MAX_BYTES,
  UPDATE_MAX_RELEASES,
  UPDATE_NOTES_MAX_CHARS,
  UPDATE_REQUEST_TIMEOUT_MS,
  UPDATE_RETRY_MS,
  UPDATE_TTL_MS,
  assertSafeUpdateUrl,
  compareVersions,
  createUpdateChecker,
  defaultUpdateFile,
  fetchReleasesJson,
  isPrivateOrReservedHostname,
  parseVersion,
  plainNotes,
  renderUpdateJs,
  selectUpdateInfo,
  writeUpdateFile,
} from "../updates.mjs";

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT_DIR = path.resolve(PLUGIN_DIR, "..", "..");
const ROOT_MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8"));

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-updates-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Deterministic scheduler: timers are captured and fired by hand. */
function fakeScheduler() {
  const scheduled = [];
  return {
    scheduled,
    scheduleImpl: (callback, delayMs) => {
      const entry = { callback, delayMs, cleared: false, fired: false };
      scheduled.push(entry);
      return entry;
    },
    clearImpl: (handle) => {
      if (handle) handle.cleared = true;
    },
    pending: () => scheduled.filter((entry) => !entry.cleared && !entry.fired),
    fireNext: () => {
      const entry = scheduled.find((item) => !item.cleared && !item.fired);
      if (!entry) throw new Error("no pending timer");
      entry.fired = true;
      entry.callback();
      return entry;
    },
  };
}

function release(overrides = {}) {
  return {
    tag_name: "v0.50.0",
    name: "Swarm 0.50.0",
    body: "## 更新\n- **新手说明**更清楚\n- 有新版本时面板顶部会提示",
    html_url: "https://github.com/lwj19959632901-alt/magpie-swarm/releases/tag/v0.50.0",
    published_at: "2026-12-26T00:00:00Z",
    draft: false,
    prerelease: false,
    ...overrides,
  };
}

/** Read the snapshot back out of an update.js file. */
function readSnapshot(file) {
  const text = fs.readFileSync(file, "utf8");
  const cut = text.indexOf("=");
  return JSON.parse(text.slice(cut + 1).trim().replace(/;$/, ""));
}

// ---- constants and defaults --------------------------------------------------

test("constants: the API URL is derived from the root package.json repository owner/repo", () => {
  const url = new URL(ROOT_MANIFEST.repository.url.replace(/^git\+/, "").replace(/\.git$/, ""));
  const [owner, repo] = url.pathname.replace(/^\//, "").split("/");
  assert.equal(owner, "lwj19959632901-alt");
  assert.equal(repo, "magpie-swarm");
  assert.equal(RELEASES_API_URL, `https://api.github.com/repos/${owner}/${repo}/releases?per_page=20`);
  assert.equal(RELEASES_PAGE_URL, `https://github.com/${owner}/${repo}/releases`);
  assert.equal(UPDATE_GLOBAL, "MAGPIE_SWARM_UPDATE");
  assert.equal(UPDATE_FILENAME, "update.js");
  assert.equal(UPDATE_TTL_MS, 6 * 60 * 60 * 1000);
  assert.equal(UPDATE_RETRY_MS, 60 * 60 * 1000);
  assert.equal(UPDATE_REQUEST_TIMEOUT_MS, 8000);
  assert.equal(UPDATE_MAX_BYTES, 512 * 1024);
  assert.equal(UPDATE_MAX_RELEASES, 10);
  assert.equal(UPDATE_NOTES_MAX_CHARS, 4000);
  assert.equal(UPDATE_INITIAL_DELAY_MS, 1500);
});

test("defaultUpdateFile points at .generated/update.js beside the plugin module", () => {
  const file = defaultUpdateFile();
  assert.equal(path.basename(file), "update.js");
  assert.equal(path.basename(path.dirname(file)), ".generated");
  assert.equal(path.resolve(file), path.join(PLUGIN_DIR, ".generated", "update.js"));
});

// ---- versions ----------------------------------------------------------------

test("parseVersion: plain X.Y.Z with an optional leading v; rejects suffixes and garbage", () => {
  assert.deepEqual(parseVersion("0.50.0"), { major: 0, minor: 50, patch: 0 });
  assert.deepEqual(parseVersion("v1.2.3"), { major: 1, minor: 2, patch: 3 });
  assert.deepEqual(parseVersion("  v10.20.30  "), { major: 10, minor: 20, patch: 30 });
  for (const bad of ["", "v", "1.2", "1.2.3.4", "1.2.3-beta.1", "1.2.3+build", "v1.2.3-rc1", "abc", null, undefined, 42, {}]) {
    assert.equal(parseVersion(bad), null, `rejects ${JSON.stringify(bad)}`);
  }
});

test("compareVersions: -1 / 0 / 1 over strings and parsed objects", () => {
  assert.equal(compareVersions("0.49.0", "0.50.0"), -1);
  assert.equal(compareVersions("0.50.0", "0.49.0"), 1);
  assert.equal(compareVersions("v0.50.0", "0.50.0"), 0);
  assert.equal(compareVersions("0.10.0", "0.9.0"), 1);
  assert.equal(compareVersions("1.0.0", "1.0.1"), -1);
  assert.equal(compareVersions(parseVersion("2.0.0"), "1.99.99"), 1);
  assert.throws(() => compareVersions("0.49", "0.50.0"));
});

// ---- plainNotes --------------------------------------------------------------

test("plainNotes: strips heading markers, bold and backticks, normalizes newlines, trims", () => {
  const input = "## 更新\r\n\r\n\r\n- **新手说明**更清楚\r\n- 运行 `magpie plugin update`\r- 修复\n\n\n\n结束  \r\n";
  assert.equal(plainNotes(input), "更新\n\n- 新手说明更清楚\n- 运行 magpie plugin update\n- 修复\n\n结束");
  assert.equal(plainNotes(null), "");
  assert.equal(plainNotes(undefined), "");
});

test("plainNotes: truncates at UPDATE_NOTES_MAX_CHARS and appends an ellipsis", () => {
  const long = "a".repeat(UPDATE_NOTES_MAX_CHARS + 100);
  const notes = plainNotes(long);
  assert.equal(notes.length, UPDATE_NOTES_MAX_CHARS + 1);
  assert.equal(notes, "a".repeat(UPDATE_NOTES_MAX_CHARS) + "…");
  const exact = "b".repeat(UPDATE_NOTES_MAX_CHARS);
  assert.equal(plainNotes(exact), exact, "no ellipsis at exactly the cap");
});

// ---- selectUpdateInfo --------------------------------------------------------

test("selectUpdateInfo: skips drafts, prereleases, invalid and non-newer tags; sorts and dedupes", () => {
  const payload = [
    release({ tag_name: "v0.50.0", body: "first 0.50.0" }),
    release({ tag_name: "v0.51.0", name: "", body: "newest" }),
    release({ tag_name: "v0.52.0", draft: true }),
    release({ tag_name: "v0.53.0", prerelease: true }),
    release({ tag_name: "nightly" }),
    release({ tag_name: "v0.49.0" }),
    release({ tag_name: "v0.48.5" }),
    release({ tag_name: "v0.50.0", body: "duplicate 0.50.0" }),
  ];
  const info = selectUpdateInfo(payload, "0.49.0", Date.parse("2026-12-26T00:00:00Z"));
  assert.equal(info.current, "0.49.0");
  assert.equal(info.latest, "0.51.0");
  assert.equal(info.upToDate, false);
  assert.deepEqual(
    info.releases.map((entry) => entry.version),
    ["0.51.0", "0.50.0"],
    "newest first, deduped, drafts/prereleases/invalid/older skipped",
  );
  assert.equal(info.releases[0].name, "v0.51.0", "an empty name falls back to v<version>");
  assert.equal(info.releases[0].notes, "newest");
  assert.equal(info.releases[1].notes, "first 0.50.0", "the first duplicate wins");
  assert.equal(info.checkedAt, "2026-12-26T00:00:00.000Z");
});

test("selectUpdateInfo: url only survives when https://github.com/, publishedAt only when valid", () => {
  const payload = [
    release({
      tag_name: "v1.0.0",
      html_url: "https://evil.example/release",
      published_at: "not-a-date",
    }),
    release({
      tag_name: "v0.9.0",
      html_url: "http://github.com/foo/bar",
      published_at: "",
    }),
    release({
      tag_name: "v0.8.0",
      html_url: "https://github.com/lwj19959632901-alt/magpie-swarm/releases/tag/v0.8.0",
      published_at: "2026-12-01T10:00:00Z",
    }),
  ];
  const info = selectUpdateInfo(payload, "0.7.0", 0);
  const byVersion = Object.fromEntries(info.releases.map((entry) => [entry.version, entry]));
  assert.equal(byVersion["1.0.0"].url, RELEASES_PAGE_URL, "a non-github URL falls back to the releases page");
  assert.equal(byVersion["1.0.0"].publishedAt, "", "an invalid date becomes empty");
  assert.equal(byVersion["0.9.0"].url, RELEASES_PAGE_URL, "http:// is not https://github.com/");
  assert.equal(byVersion["0.8.0"].url, "https://github.com/lwj19959632901-alt/magpie-swarm/releases/tag/v0.8.0");
  assert.equal(byVersion["0.8.0"].publishedAt, "2026-12-01T10:00:00Z");
  assert.equal(info.checkedAt, "1970-01-01T00:00:00.000Z");
});

test("selectUpdateInfo: caps at UPDATE_MAX_RELEASES and reports up to date with no newer release", () => {
  const many = [];
  for (let index = 1; index <= UPDATE_MAX_RELEASES + 5; index += 1) {
    many.push(release({ tag_name: `v2.0.${index}`, body: `notes ${index}` }));
  }
  const capped = selectUpdateInfo(many, "1.0.0", 1000);
  assert.equal(capped.releases.length, UPDATE_MAX_RELEASES);
  assert.equal(capped.releases[0].version, `2.0.${UPDATE_MAX_RELEASES + 5}`);
  assert.equal(capped.latest, `2.0.${UPDATE_MAX_RELEASES + 5}`);

  const upToDate = selectUpdateInfo([release({ tag_name: "v0.50.0" }), release({ tag_name: "v0.49.0" })], "0.50.0", 1000);
  assert.equal(upToDate.upToDate, true);
  assert.equal(upToDate.latest, "0.50.0");
  assert.equal(upToDate.current, "0.50.0");
  assert.deepEqual(upToDate.releases, []);

  const empty = selectUpdateInfo([], "0.50.0", 1000);
  assert.equal(empty.upToDate, true);
  assert.equal(empty.latest, "0.50.0");
});

test("selectUpdateInfo: a non-array payload or an invalid current version throws", () => {
  for (const bad of [null, undefined, {}, "[]", 42, { message: "rate limited" }]) {
    assert.throws(() => selectUpdateInfo(bad, "0.49.0", 0), `non-array ${JSON.stringify(bad)} throws`);
  }
  assert.throws(() => selectUpdateInfo([], "0.49", 0));
  assert.throws(() => selectUpdateInfo([], "latest", 0));
});

// ---- renderUpdateJs ----------------------------------------------------------

test("renderUpdateJs: script-safe JSON escapes <, >, & and line separators; parses back identically", () => {
  const data = {
    current: "0.49.0",
    latest: "0.50.0",
    upToDate: false,
    releases: [
      {
        version: "0.50.0",
        name: "</script><script>alert('x')</script>",
        notes: "a < b && c > d\u2028line\u2029para",
        url: RELEASES_PAGE_URL,
        publishedAt: "2026-12-26T00:00:00Z",
      },
    ],
    checkedAt: "2026-12-26T00:00:00.000Z",
  };
  const js = renderUpdateJs(data);
  assert.ok(js.startsWith("window.MAGPIE_SWARM_UPDATE = "));
  assert.ok(js.endsWith(";\n"));
  const body = js.slice("window.MAGPIE_SWARM_UPDATE = ".length, -2);
  assert.ok(!/[<>&]/.test(body), "no raw <, > or &");
  assert.ok(!body.includes("\u2028") && !body.includes("\u2029"), "no raw line separators");
  assert.ok(body.includes("\\u003c") && body.includes("\\u003e") && body.includes("\\u0026"));
  assert.ok(body.includes("\\u2028") && body.includes("\\u2029"));
  const sandbox = { window: {} };
  vm.runInNewContext(js, sandbox);
  assert.deepEqual(JSON.parse(JSON.stringify(sandbox.window.MAGPIE_SWARM_UPDATE)), data);
});

// ---- writeUpdateFile ---------------------------------------------------------

test("writeUpdateFile: creates the directory, writes atomically, skips identical content", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "nested", ".generated", "update.js");
  const data = { current: "0.49.0", latest: null, upToDate: false, releases: [], checkedAt: null };
  assert.equal(writeUpdateFile(file, data), true, "first write");
  assert.ok(fs.existsSync(file));
  assert.deepEqual(readSnapshot(file), data);
  const leftovers = fs.readdirSync(path.dirname(file)).filter((name) => name.includes(".tmp-"));
  assert.deepEqual(leftovers, [], "no temp files left behind");
  assert.equal(writeUpdateFile(file, data), false, "identical bytes are not rewritten");
  const changed = { ...data, current: "0.50.0" };
  assert.equal(writeUpdateFile(file, changed), true, "changed content is rewritten");
  assert.deepEqual(readSnapshot(file), changed);
  assert.equal(writeUpdateFile(file, renderUpdateJs(changed)), false, "a string with the same bytes is unchanged");
});

// ---- assertSafeUpdateUrl -----------------------------------------------------

test("assertSafeUpdateUrl accepts the constant URL and rejects every off-allowlist shape", () => {
  assert.equal(assertSafeUpdateUrl(RELEASES_API_URL).hostname, "api.github.com");
  assert.equal(assertSafeUpdateUrl(RELEASES_API_URL).href, RELEASES_API_URL);
  const rejected = [
    "http://api.github.com/repos/lwj19959632901-alt/magpie-swarm/releases?per_page=20",
    "https://localhost/repos/lwj19959632901-alt/magpie-swarm/releases?per_page=20",
    "https://127.0.0.1/repos/lwj19959632901-alt/magpie-swarm/releases?per_page=20",
    "https://10.0.0.5/repos/lwj19959632901-alt/magpie-swarm/releases?per_page=20",
    "https://192.168.1.10/repos/lwj19959632901-alt/magpie-swarm/releases?per_page=20",
    "https://172.16.0.1/repos/lwj19959632901-alt/magpie-swarm/releases?per_page=20",
    "https://169.254.169.254/repos/lwj19959632901-alt/magpie-swarm/releases?per_page=20",
    "https://0.0.0.0/repos/lwj19959632901-alt/magpie-swarm/releases?per_page=20",
    "https://[::1]/repos/lwj19959632901-alt/magpie-swarm/releases?per_page=20",
    "https://[fc00::1]/repos/lwj19959632901-alt/magpie-swarm/releases?per_page=20",
    "https://[fe80::1]/repos/lwj19959632901-alt/magpie-swarm/releases?per_page=20",
    "https://example.com/repos/lwj19959632901-alt/magpie-swarm/releases?per_page=20",
    "https://api.github.com.evil.com/repos/lwj19959632901-alt/magpie-swarm/releases?per_page=20",
    "https://user:pw" + "@api.github.com/repos/lwj19959632901-alt/magpie-swarm/releases?per_page=20",
    "https://api.github.com/repos/other/repo/releases?per_page=20",
    "https://api.github.com/repos/lwj19959632901-alt/magpie-swarm/releases?per_page=100",
    "https://api.github.com/repos/lwj19959632901-alt/magpie-swarm/releases?per_page=20#frag",
    "not a url",
  ];
  for (const url of rejected) {
    assert.throws(() => assertSafeUpdateUrl(url), `rejects ${url}`);
  }
  assert.equal(assertSafeUpdateUrl("https://api.github.com/repos/lwj19959632901-alt/magpie-swarm/releases").hostname, "api.github.com");
});

test("isPrivateOrReservedHostname covers loopback, private, link-local and IPv6 reserved ranges", () => {
  for (const host of [
    "localhost",
    "foo.localhost",
    "127.0.0.1",
    "10.1.2.3",
    "192.168.0.1",
    "172.16.0.1",
    "172.31.255.255",
    "169.254.169.254",
    "0.0.0.0",
    "::1",
    "[::1]",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "::ffff:127.0.0.1",
    "224.0.0.1",
    "2130706433",
  ]) {
    assert.equal(isPrivateOrReservedHostname(host), true, host);
  }
  for (const host of ["api.github.com", "github.com", "8.8.8.8", "172.32.0.1"]) {
    assert.equal(isPrivateOrReservedHostname(host), false, host);
  }
});

// ---- fetchReleasesJson -------------------------------------------------------

test("fetchReleasesJson: sends the documented headers and returns the parsed payload", async () => {
  let seen = null;
  const payload = [release()];
  const result = await fetchReleasesJson({
    userAgent: "magpie-swarm/0.50.0",
    requestImpl: async (url, opts) => {
      seen = { url, opts };
      return { status: 200, body: JSON.stringify(payload) };
    },
  });
  assert.deepEqual(result, payload);
  assert.equal(seen.url, RELEASES_API_URL);
  assert.equal(seen.opts.headers.Accept, "application/vnd.github+json");
  assert.equal(seen.opts.headers["User-Agent"], "magpie-swarm/0.50.0");
  assert.equal(seen.opts.headers["X-GitHub-Api-Version"], "2022-11-28");
  assert.ok(seen.opts.signal instanceof AbortSignal, "a signal is passed through");
});

test("fetchReleasesJson: non-200 (3xx/404), oversized bodies and bad JSON throw", async () => {
  for (const status of [301, 302, 304, 403, 404, 500]) {
    await assert.rejects(
      fetchReleasesJson({ requestImpl: async () => ({ status, body: "[]" }) }),
      new RegExp(`HTTP ${status}`),
    );
  }
  await assert.rejects(
    fetchReleasesJson({ maxBytes: 10, requestImpl: async () => ({ status: 200, body: JSON.stringify([release()]) }) }),
    /exceeds 10 bytes/,
  );
  await assert.rejects(fetchReleasesJson({ requestImpl: async () => ({ status: 200, body: "{not json" }) }), /不是合法 JSON/);
});

test("fetchReleasesJson: a timeout or an outer abort rejects", async (t) => {
  // The request timeout is unref'd (a host process must be able to exit), so
  // keep this test's event loop alive while the timer fires.
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const hang = (url, { signal }) =>
    new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
    });
  await assert.rejects(fetchReleasesJson({ timeoutMs: 25, requestImpl: hang }), /timed out/);

  const controller = new AbortController();
  const pending = fetchReleasesJson({ timeoutMs: 5000, requestImpl: hang, signal: controller.signal });
  controller.abort(new Error("stop"));
  await assert.rejects(pending, /stop/);
});

// ---- createUpdateChecker -----------------------------------------------------

test("createUpdateChecker: touch writes the baseline, schedules once at initialDelayMs, and keeps a matching file", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, ".generated", "update.js");
  const scheduler = fakeScheduler();
  const checker = createUpdateChecker({
    file,
    currentVersion: "0.49.0",
    now: () => 1000,
    scheduleImpl: scheduler.scheduleImpl,
    clearImpl: scheduler.clearImpl,
  });
  t.after(() => checker.close());
  checker.touch();
  assert.deepEqual(readSnapshot(file), {
    current: "0.49.0",
    latest: null,
    upToDate: false,
    releases: [],
    checkedAt: null,
  });
  assert.equal(scheduler.scheduled.length, 1);
  assert.equal(scheduler.scheduled[0].delayMs, UPDATE_INITIAL_DELAY_MS);
  checker.touch();
  assert.equal(scheduler.scheduled.length, 1, "a pending timer is not duplicated");
  assert.deepEqual(checker.read(), { current: "0.49.0", latest: null, upToDate: false, releases: [], checkedAt: null });

  // An existing file for the same version is left alone.
  fs.writeFileSync(file, renderUpdateJs({ current: "0.49.0", latest: "9.9.9", upToDate: false, releases: [], checkedAt: null, keep: true }));
  const same = createUpdateChecker({ file, currentVersion: "0.49.0", now: () => 1000, scheduleImpl: scheduler.scheduleImpl, clearImpl: scheduler.clearImpl });
  t.after(() => same.close());
  same.touch();
  assert.equal(readSnapshot(file).keep, true, "matching current version: no baseline rewrite");
  assert.equal(readSnapshot(file).latest, "9.9.9");

  // A version change rewrites the baseline.
  const bumped = createUpdateChecker({ file, currentVersion: "0.50.0", now: () => 1000, scheduleImpl: scheduler.scheduleImpl, clearImpl: scheduler.clearImpl });
  t.after(() => bumped.close());
  bumped.touch();
  assert.deepEqual(readSnapshot(file), {
    current: "0.50.0",
    latest: null,
    upToDate: false,
    releases: [],
    checkedAt: null,
  });
});

test("createUpdateChecker: a successful check writes the snapshot, logs once, reschedules at the TTL", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "update.js");
  const scheduler = fakeScheduler();
  const logs = [];
  let fetches = 0;
  const checker = createUpdateChecker({
    file,
    currentVersion: "0.49.0",
    now: () => 5000,
    log: (line) => logs.push(line),
    fetchImpl: async (url) => {
      fetches += 1;
      assert.equal(url, RELEASES_API_URL);
      return [release()];
    },
    scheduleImpl: scheduler.scheduleImpl,
    clearImpl: scheduler.clearImpl,
  });
  t.after(() => checker.close());
  checker.touch();
  assert.equal(scheduler.pending().length, 1);
  scheduler.fireNext();
  await checker.check(); // the timer's check is already in flight: single-flight returns it
  const snapshot = readSnapshot(file);
  assert.equal(snapshot.current, "0.49.0");
  assert.equal(snapshot.latest, "0.50.0");
  assert.equal(snapshot.upToDate, false);
  assert.equal(snapshot.releases.length, 1);
  assert.equal(snapshot.releases[0].version, "0.50.0");
  assert.equal(snapshot.releases[0].notes, "更新\n- 新手说明更清楚\n- 有新版本时面板顶部会提示");
  assert.equal(snapshot.checkedAt, new Date(5000).toISOString());
  assert.equal(fetches, 1, "single-flight: one fetch");
  assert.deepEqual(logs, ["update check: v0.49.0 -> v0.50.0 (1 new release(s))"]);
  assert.equal(scheduler.pending().length, 1, "a follow-up timer is booked");
  assert.equal(scheduler.pending()[0].delayMs, UPDATE_TTL_MS);
  assert.deepEqual(checker.read(), snapshot);
  // Same outcome again: no duplicate log line.
  scheduler.fireNext();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(logs.length, 1, "an unchanged outcome is not logged twice");
});

test("createUpdateChecker: an up-to-date check writes latest=current, logs and reschedules at the TTL", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "update.js");
  const scheduler = fakeScheduler();
  const logs = [];
  const checker = createUpdateChecker({
    file,
    currentVersion: "0.50.0",
    now: () => 9000,
    log: (line) => logs.push(line),
    fetchImpl: async () => [release({ tag_name: "v0.50.0" }), release({ tag_name: "v0.49.0" })],
    scheduleImpl: scheduler.scheduleImpl,
    clearImpl: scheduler.clearImpl,
  });
  t.after(() => checker.close());
  const data = await checker.check();
  assert.equal(data.upToDate, true);
  assert.equal(data.latest, "0.50.0");
  assert.deepEqual(data.releases, []);
  assert.deepEqual(readSnapshot(file), data);
  assert.deepEqual(logs, ["update check: v0.50.0 is up to date"]);
  assert.equal(scheduler.pending()[0].delayMs, UPDATE_TTL_MS);
});

test("createUpdateChecker: a failed check logs one line, keeps the baseline and retries after retryMs", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "update.js");
  const scheduler = fakeScheduler();
  const logs = [];
  let clock = 10_000;
  let mode = "fail";
  const checker = createUpdateChecker({
    file,
    currentVersion: "0.49.0",
    now: () => clock,
    log: (line) => logs.push(line),
    fetchImpl: async () => {
      if (mode === "fail") throw new Error("boom");
      if (mode === "non-array") return { message: "rate limited" };
      return [release()];
    },
    scheduleImpl: scheduler.scheduleImpl,
    clearImpl: scheduler.clearImpl,
  });
  t.after(() => checker.close());
  checker.touch();
  const before = fs.readFileSync(file, "utf8");
  scheduler.fireNext();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(logs, ["update check failed: boom"]);
  assert.equal(fs.readFileSync(file, "utf8"), before, "the baseline file is untouched");
  assert.equal(scheduler.pending().length, 1);
  assert.equal(scheduler.pending()[0].delayMs, UPDATE_RETRY_MS);

  // Within the retry window touch() does nothing.
  clock += UPDATE_RETRY_MS - 1;
  checker.touch();
  assert.equal(scheduler.pending().length, 1, "still the pending retry timer");

  // A non-array payload is a failed check too (never a false up-to-date).
  mode = "non-array";
  scheduler.fireNext();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(logs.length, 2);
  assert.match(logs[1], /^update check failed: /);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.equal(scheduler.pending().length, 1);

  // Recovery after the retry window.
  mode = "ok";
  clock += UPDATE_RETRY_MS + 1;
  scheduler.fireNext();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(readSnapshot(file).latest, "0.50.0");
  assert.equal(logs.length, 3);
  assert.equal(scheduler.pending()[0].delayMs, UPDATE_TTL_MS);
});

test("createUpdateChecker: single-flight shares one fetch; close clears the timer and aborts in flight", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "update.js");
  const scheduler = fakeScheduler();
  let fetches = 0;
  let releaseGate;
  const gate = new Promise((resolve) => {
    releaseGate = resolve;
  });
  const checker = createUpdateChecker({
    file,
    currentVersion: "0.49.0",
    fetchImpl: async () => {
      fetches += 1;
      return gate;
    },
    scheduleImpl: scheduler.scheduleImpl,
    clearImpl: scheduler.clearImpl,
  });
  checker.touch();
  const first = checker.check();
  const second = checker.check();
  assert.equal(first, second, "single-flight returns the same promise");
  releaseGate([release()]);
  await Promise.all([first, second]);
  assert.equal(fetches, 1);
  assert.equal(scheduler.pending().length, 1);

  checker.close();
  assert.equal(scheduler.pending().length, 0, "close clears the pending timer");
  checker.close(); // idempotent
  assert.equal(await checker.check(), null, "no check after close");
  assert.equal(fetches, 1);
});

test("createUpdateChecker: close aborts an in-flight check and a late result is never written", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "update.js");
  const scheduler = fakeScheduler();
  let seenSignal = null;
  let settleFetch;
  const checker = createUpdateChecker({
    file,
    currentVersion: "0.49.0",
    fetchImpl: (url, { signal }) => {
      seenSignal = signal;
      return new Promise((resolve) => {
        settleFetch = resolve;
      });
    },
    scheduleImpl: scheduler.scheduleImpl,
    clearImpl: scheduler.clearImpl,
  });
  checker.touch();
  const before = fs.readFileSync(file, "utf8");
  const pending = checker.check();
  assert.equal(seenSignal.aborted, false);
  checker.close();
  assert.equal(seenSignal.aborted, true, "close aborts the in-flight request");
  settleFetch([release()]);
  assert.equal(await pending, null, "a late result resolves null after close");
  assert.equal(fs.readFileSync(file, "utf8"), before, "nothing is written after close");
});

test("createUpdateChecker: an invalid current version logs once and schedules nothing", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "update.js");
  const scheduler = fakeScheduler();
  const logs = [];
  const checker = createUpdateChecker({
    file,
    currentVersion: "not-a-version",
    log: (line) => logs.push(line),
    fetchImpl: async () => [release()],
    scheduleImpl: scheduler.scheduleImpl,
    clearImpl: scheduler.clearImpl,
  });
  t.after(() => checker.close());
  checker.touch();
  checker.touch();
  assert.equal(scheduler.scheduled.length, 0);
  assert.equal(fs.existsSync(file), false);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /invalid current version/);
  assert.equal(await checker.check(), null);
});

test("createUpdateChecker: a baseline write failure logs once and does not throw", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "update.js");
  const scheduler = fakeScheduler();
  const logs = [];
  const failingFs = {
    readFileSync: () => {
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    },
    mkdirSync: () => {},
    writeFileSync: () => {
      throw new Error("disk full");
    },
    renameSync: () => {},
    unlinkSync: () => {},
  };
  const checker = createUpdateChecker({
    file,
    currentVersion: "0.49.0",
    log: (line) => logs.push(line),
    fsImpl: failingFs,
    scheduleImpl: scheduler.scheduleImpl,
    clearImpl: scheduler.clearImpl,
  });
  t.after(() => checker.close());
  checker.touch();
  checker.touch();
  assert.equal(logs.length, 1);
  assert.match(logs[0], /baseline write failed: disk full/);
  assert.equal(scheduler.pending().length, 1, "the scheduled check still runs");
});

// ---- SwarmPlugin integration -------------------------------------------------

test("SwarmPlugin: config() writes the baseline and exposes updates; check() uses the injected fetch; dispose() closes", async (t) => {
  const dir = tempDir(t);
  const updateFile = path.join(dir, ".generated", "update.js");
  const logs = [];
  let fetchCalls = 0;
  const plugin = await SwarmPlugin(
    {
      magpie: { log: (line) => logs.push(line) },
      modelsCatalogFile: path.join(dir, "models.js"),
      modelsCatalog: false,
      updateFile,
      updateCheckFetch: async () => {
        fetchCalls += 1;
        return [release({ tag_name: `v${ROOT_MANIFEST.version}` })];
      },
    },
    {},
  );
  assert.ok(plugin.updates, "the plugin exposes the update checker");
  assert.equal(typeof plugin.updates.touch, "function");
  assert.equal(typeof plugin.updates.check, "function");
  assert.equal(typeof plugin.updates.close, "function");
  const config = {};
  await plugin.config(config);
  assert.deepEqual(readSnapshot(updateFile), {
    current: ROOT_MANIFEST.version,
    latest: null,
    upToDate: false,
    releases: [],
    checkedAt: null,
  });
  const data = await plugin.updates.check();
  assert.equal(fetchCalls, 1);
  assert.equal(data.current, ROOT_MANIFEST.version);
  assert.equal(data.upToDate, true);
  assert.equal(readSnapshot(updateFile).upToDate, true);
  assert.ok(logs.some((line) => line.includes("is up to date")), "the checker logs through the host log");
  await plugin.dispose();
  assert.equal(await plugin.updates.check(), null, "dispose closes the checker");
});

test("SwarmPlugin: updateCheck:false disables the baseline write and the check", async (t) => {
  const dir = tempDir(t);
  const updateFile = path.join(dir, ".generated", "update.js");
  let fetchCalls = 0;
  const plugin = await SwarmPlugin(
    {
      magpie: {},
      modelsCatalogFile: path.join(dir, "models.js"),
      modelsCatalog: false,
      updateFile,
      updateCheck: false,
      updateCheckFetch: async () => {
        fetchCalls += 1;
        return [];
      },
    },
    {},
  );
  await plugin.config({});
  assert.equal(fs.existsSync(updateFile), false, "no baseline file");
  assert.equal(fetchCalls, 0, "no check was triggered by config()");
  await plugin.dispose();
});
