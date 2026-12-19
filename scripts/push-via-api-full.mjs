#!/usr/bin/env node
// Push the local HEAD to GitHub by rebuilding the WHOLE tree through api.github.com.
// Used when `git push` cannot reach github.com:443 and the incremental
// (base_tree + diff) variant is rejected with "Invalid tree info".
//
// Usage: node push-via-api-full.mjs [--dry] [--release]
// The repo is small on purpose (tens of files); rebuilding the tree is simpler and
// strictly more reliable than diff bookkeeping.
//
// Run from the repo root (git commands use the current directory).

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const REPO_DIR = process.cwd();
const dry = process.argv.includes("--dry");
const wantRelease = process.argv.includes("--release");

const git = (...args) => execFileSync("git", args, { cwd: REPO_DIR, encoding: "utf8" }).trim();
const sh = (cmd, args = []) => execFileSync(cmd, args, { encoding: "utf8" }).trim();

const token = sh("gh", ["auth", "token"]);
const remote = git("remote", "get-url", "origin");
const m = /github\.com[:/]([^/]+)\/([^/.]+?)(?:\.git)?$/.exec(remote);
if (!m) throw new Error(`cannot parse origin: ${remote}`);
const owner = m[1];
const repo = m[2];

async function api(method, endpoint, body) {
  const res = await fetch(`https://api.github.com${endpoint}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "magpie-fusion-push-full",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text.slice(0, 400) };
  }
  if (!res.ok) {
    const err = new Error(`${method} ${endpoint} → ${res.status} ${json && json.message ? json.message : res.statusText}`);
    err.status = res.status;
    err.body = json;
    throw err;
  }
  return json;
}

const localHead = git("rev-parse", "HEAD");
const message = git("log", "-1", "--pretty=%B");
const version = JSON.parse(fs.readFileSync(path.join(REPO_DIR, "package.json"), "utf8")).version;

const remoteRef = await api("GET", `/repos/${owner}/${repo}/git/ref/heads/master`);
const baseSha = remoteRef.object.sha;
const localTree = git("rev-parse", "HEAD^{tree}");

// Files as the index sees them: "<mode> <sha> <stage>\t<path>".
const listed = git("ls-files", "-s")
  .split("\n")
  .filter(Boolean)
  .map((line) => {
    const [meta, file] = line.split("\t");
    const [mode, sha, stage] = meta.split(" ");
    return { mode, sha, stage, path: file };
  })
  .filter((f) => f.stage === "0");

console.log(`local ${localHead.slice(0, 8)} tree ${localTree.slice(0, 8)} · ${listed.length} files · remote ${baseSha.slice(0, 8)}`);
if (dry) {
  for (const f of listed) console.log(`  ${f.mode} ${f.path}`);
  process.exit(0);
}

const entries = [];
for (const f of listed) {
  // Read the BYTES GIT STORES, not the working-tree file: with core.autocrlf the
  // working copy is CRLF while the index/blob is LF, so reading the file would make
  // every blob sha different from the local tree and the pushed tree would never match.
  const content = execFileSync("git", ["cat-file", "blob", f.sha], { cwd: REPO_DIR, maxBuffer: 64 * 1024 * 1024 });
  const blob = await api("POST", `/repos/${owner}/${repo}/git/blobs`, {
    content: content.toString("base64"),
    encoding: "base64",
  });
  if (blob.sha !== f.sha) throw new Error(`blob mismatch for ${f.path}: local ${f.sha} remote ${blob.sha}`);
  entries.push({ path: f.path, mode: f.mode === "100755" ? "100755" : "100644", type: "blob", sha: blob.sha });
  process.stdout.write(`  blob ${f.path} ${content.length}B ${blob.sha.slice(0, 8)}\n`);
}

const tree = await api("POST", `/repos/${owner}/${repo}/git/trees`, { tree: entries });
const commit = await api("POST", `/repos/${owner}/${repo}/git/commits`, {
  message,
  tree: tree.sha,
  parents: [baseSha],
});
console.log(`commit ${commit.sha.slice(0, 8)} tree ${tree.sha.slice(0, 8)}`);

await api("PATCH", `/repos/${owner}/${repo}/git/refs/heads/master`, { sha: commit.sha, force: false });
console.log(`master → ${commit.sha.slice(0, 8)}`);

const tag = `v${version}`;
try {
  await api("POST", `/repos/${owner}/${repo}/git/refs`, { ref: `refs/tags/${tag}`, sha: commit.sha });
  console.log(`tag ${tag} → ${commit.sha.slice(0, 8)}`);
} catch (e) {
  if (e.status === 422) {
    await api("PATCH", `/repos/${owner}/${repo}/git/refs/tags/${tag}`, { sha: commit.sha, force: true });
    console.log(`tag ${tag} moved → ${commit.sha.slice(0, 8)}`);
  } else throw e;
}

if (wantRelease) {
  try {
    await api("GET", `/repos/${owner}/${repo}/releases/tags/${tag}`);
    console.log(`release ${tag} exists`);
  } catch (e) {
    if (e.status !== 404) throw e;
    const rel = await api("POST", `/repos/${owner}/${repo}/releases`, {
      tag_name: tag,
      name: tag,
      target_commitish: commit.sha,
      draft: false,
      prerelease: false,
      body: git("log", "-1", "--pretty=%s"),
    });
    console.log(`release ${tag}: ${rel.html_url}`);
  }
}

const remoteTree = await api("GET", `/repos/${owner}/${repo}/commits/${commit.sha}`);
console.log(`tree equal: local ${localTree} / remote ${remoteTree.commit.tree.sha} → ${localTree === remoteTree.commit.tree.sha}`);
