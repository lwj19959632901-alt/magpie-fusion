// gateway/path-gate.mjs unit tests: normalization, overlap, allowed-path
// checks, allowedPathsOverlap and tool-input path extraction. Pure string
// helpers — no filesystem access.
import test from "node:test";
import assert from "node:assert/strict";

import {
  PATH_KEYS,
  allowedPathsOverlap,
  extractWritePaths,
  findAllowedPathsOverlap,
  isPathAllowed,
  isPathLikeKey,
  normalizePath,
  pathsOverlap,
  schemaPathKeys,
  uncoveredPathKeys,
} from "../gateway/path-gate.mjs";

test("normalizePath: slashes, dot segments, traversal, roots and drives", () => {
  assert.equal(normalizePath("src\\lib\\a.mjs"), "src/lib/a.mjs");
  assert.equal(normalizePath("  ./src//./a/../b/  "), "src/b");
  assert.equal(normalizePath("src/"), "src");
  assert.equal(normalizePath("./"), ".");
  assert.equal(normalizePath("."), ".");
  assert.equal(normalizePath("a/./b/.."), "a");
  assert.equal(normalizePath("a/../../b"), null, "relative escape above root is invalid");
  assert.equal(normalizePath("../x"), null);
  assert.equal(normalizePath("/"), "/");
  assert.equal(normalizePath("///"), "/");
  assert.equal(normalizePath("/a/../b"), "/b");
  assert.equal(normalizePath("/../x"), "/x", "absolute paths clamp at root");
  assert.equal(normalizePath("C:\\Repo\\Src\\"), "C:/Repo/Src");
  assert.equal(normalizePath("c:/"), "C:/");
  assert.equal(normalizePath("C:\\Repo\\..\\Other"), "C:/Other");
  assert.equal(normalizePath("C:foo"), null, "drive-relative paths are refused");
  assert.equal(normalizePath("c:foo/bar"), null);
  assert.equal(normalizePath("C:"), null, "a bare drive is not a path");
  assert.equal(normalizePath("./C:foo"), "./C:foo", "a relative segment starting like a drive stays idempotent");
  assert.equal(normalizePath("a/../C:foo"), "./C:foo");
  assert.equal(normalizePath(""), null);
  assert.equal(normalizePath("   "), null);
  assert.equal(normalizePath(null), null);
  assert.equal(normalizePath(undefined), null);
  assert.equal(normalizePath(42), null);
});

test("pathsOverlap: equality and segment-boundary prefixes only", () => {
  assert.equal(pathsOverlap("src/a", "src/a/"), true);
  assert.equal(pathsOverlap("src", "src/a"), true);
  assert.equal(pathsOverlap("src/a", "src"), true);
  assert.equal(pathsOverlap("src/a", "src/ab"), false, "prefix must end at a / boundary");
  assert.equal(pathsOverlap("src/a", "src/b"), false);
  assert.equal(pathsOverlap("src/a", "src/a/b/c"), true);
  assert.equal(pathsOverlap(".", "src"), true, "'.' is the relative workspace root");
  assert.equal(pathsOverlap(".", "/src"), false, "relative root does not overlap absolute path");
  assert.equal(pathsOverlap("/", "/src/a"), true);
  assert.equal(pathsOverlap("C:/", "c:/repo"), true);
  assert.equal(pathsOverlap("C:/repo", "C:/repo2"), false);
  assert.equal(pathsOverlap("src\\a", "src/a"), true);
  assert.equal(pathsOverlap("", "src"), false);
  assert.equal(pathsOverlap("../escape", "../escape"), false, "invalid paths never overlap");
  assert.equal(pathsOverlap(null, "src"), false);
});

test("isPathAllowed: exact/prefix match, empty/invalid inputs are false", () => {
  const allowed = ["src", "test/fixtures"];
  assert.equal(isPathAllowed(allowed, "src"), true);
  assert.equal(isPathAllowed(allowed, "src/a/b.mjs"), true);
  assert.equal(isPathAllowed(allowed, "src\\a\\b.mjs"), true);
  assert.equal(isPathAllowed(allowed, "test/fixtures/data.json"), true);
  assert.equal(isPathAllowed(allowed, "test/fixtures2/x"), false);
  assert.equal(isPathAllowed(allowed, "src2/a"), false);
  assert.equal(isPathAllowed(allowed, "docs/readme.md"), false);
  assert.equal(isPathAllowed(allowed, "../outside"), false);
  assert.equal(isPathAllowed(allowed, ""), false);
  assert.equal(isPathAllowed(allowed, null), false);
  assert.equal(isPathAllowed([], "src/a"), false);
  assert.equal(isPathAllowed(null, "src/a"), false);
  assert.equal(isPathAllowed([""], "src/a"), false, "only invalid allowed entries => false");
  assert.equal(isPathAllowed(["."], "src/a"), true);
  assert.equal(isPathAllowed(["."], "/etc/passwd"), false);
  assert.equal(isPathAllowed(["/"], "/etc/passwd"), false, "the filesystem root is never an allowed root");
  assert.equal(isPathAllowed(["C:/"], "C:/Windows"), false, "a bare drive root is never an allowed root");
  assert.equal(isPathAllowed(["C:/repo/src"], "C:\\repo\\src\\a.mjs"), true);
  assert.equal(isPathAllowed(["c:/repo/src"], "C:/repo/src/a.mjs"), true);
  assert.equal(isPathAllowed(["C:/repo/src"], "C:/repo/other/a.mjs"), false);
});

test("allowedPathsOverlap returns the first overlapping normalized pair or null", () => {
  assert.equal(allowedPathsOverlap(["src/a", "src/b", "test"]), null);
  assert.deepEqual(allowedPathsOverlap(["src/a", "src", "test"]), { a: "src/a", b: "src" });
  assert.deepEqual(allowedPathsOverlap(["docs", "src\\a", "src/a/b"]), { a: "src/a", b: "src/a/b" });
  assert.deepEqual(allowedPathsOverlap(["src/a", "src/a"]), { a: "src/a", b: "src/a" });
  assert.deepEqual(allowedPathsOverlap([".", "src"]), { a: ".", b: "src" });
  assert.equal(allowedPathsOverlap(["src/a", "src/ab"]), null);
  assert.equal(allowedPathsOverlap([]), null);
  assert.equal(allowedPathsOverlap(null), null);
  assert.equal(allowedPathsOverlap(["../bad", "src"]), null, "invalid entries are ignored");
});

test("extractWritePaths scans only the known shallow keys, strings/arrays, deduped", () => {
  assert.deepEqual(
    PATH_KEYS,
    [
      "path",
      "file_path",
      "filePath",
      "filepath",
      "file_paths",
      "paths",
      "files",
      "notebook_path",
      "target_file",
      "filename",
      "source",
      "destination",
      "output_path",
      "new_path",
      "old_path",
    ],
  );
  assert.deepEqual(extractWritePaths("Write", { path: "a.txt" }), ["a.txt"]);
  assert.deepEqual(
    extractWritePaths("MultiEdit", { file_path: " a.txt ", filePath: ["a.txt", "b.txt"], paths: ["b.txt", "c.txt"] }),
    ["a.txt", "b.txt", "c.txt"],
  );
  assert.deepEqual(extractWritePaths("Edit", { file_paths: ["x", 42, null, "", "y"], files: [{ path: "ignored" }, "z"] }), ["x", "y", "z"]);
  assert.deepEqual(extractWritePaths("Write", { path: 123, filename: null, otherPath: "no" }), []);
  assert.deepEqual(extractWritePaths("Write", null), []);
  assert.deepEqual(extractWritePaths("Write", ["path"]), []);
  assert.deepEqual(extractWritePaths("Write", { nested: { path: "no" } }), []);
  assert.deepEqual(extractWritePaths("Read", { target_file: "t", notebook_path: "n" }), ["n", "t"]);
});

test("extractWritePaths covers structured move/copy keys (source/destination/output_path/new_path/old_path)", () => {
  assert.deepEqual(extractWritePaths("move", { source: "src/a", destination: "outside/b" }), ["src/a", "outside/b"]);
  assert.deepEqual(extractWritePaths("Edit", { path: "src/a", destination: "outside/b" }), ["src/a", "outside/b"]);
  assert.deepEqual(
    extractWritePaths("rename", { old_path: "src/a", new_path: "src/b", output_path: "out/c" }),
    ["out/c", "src/b", "src/a"],
  );
});

test("schemaPathKeys derives extra path keys from input_schema properties by word whitelist", () => {
  assert.equal(isPathLikeKey("target"), true);
  assert.equal(isPathLikeKey("file_path"), true);
  assert.equal(isPathLikeKey("filePath"), true);
  assert.equal(isPathLikeKey("output_file"), true);
  assert.equal(isPathLikeKey("new_path"), true);
  assert.equal(isPathLikeKey("target_branch"), false);
  assert.equal(isPathLikeKey("old_string"), false);
  assert.equal(isPathLikeKey("command"), false);
  assert.equal(isPathLikeKey("input"), false);
  const schema = {
    type: "object",
    properties: {
      path: { type: "string" },
      target: { type: "string" },
      output_file: { type: "string" },
      target_branch: { type: "string" },
      mode: { type: "string" },
      count: { type: "integer" },
    },
  };
  assert.deepEqual(schemaPathKeys(schema), ["target", "output_file"]);
  assert.deepEqual(schemaPathKeys({ name: "Write", input_schema: schema }), ["target", "output_file"]);
  assert.deepEqual(schemaPathKeys({ properties: {} }), []);
  assert.deepEqual(schemaPathKeys(null), []);
  // extraKeys extend extraction without changing the static PATH_KEYS table.
  assert.deepEqual(extractWritePaths("Write", { path: "a.txt", target: "outside/b" }), ["a.txt"]);
  assert.deepEqual(extractWritePaths("Write", { path: "a.txt", target: "outside/b" }, ["target"]), ["a.txt", "outside/b"]);
  assert.deepEqual(extractWritePaths("Write", { target: ["x", "y"] }, ["target"]), ["x", "y"]);
});

test("uncoveredPathKeys reports path-like input keys outside PATH_KEYS/extraKeys", () => {
  assert.deepEqual(uncoveredPathKeys({ file_path: "src/a", target: "outside/b" }), ["target"]);
  assert.deepEqual(uncoveredPathKeys({ file_path: "src/a", target: "outside/b" }, ["target"]), []);
  assert.deepEqual(uncoveredPathKeys({ path: "src/a", mode: "x", target_branch: "main" }), []);
  assert.deepEqual(uncoveredPathKeys({ target: "" }), []);
  assert.deepEqual(uncoveredPathKeys({ target: [42] }), []);
  assert.deepEqual(uncoveredPathKeys(null), []);
});

test("findAllowedPathsOverlap returns the first overlapping pair or null", () => {
  assert.deepEqual(findAllowedPathsOverlap(["src/a", "src/b"], ["src/c", "src/b/x"]), { a: "src/b", b: "src/b/x" });
  assert.equal(findAllowedPathsOverlap(["src/a"], ["src/b"]), null);
  assert.equal(findAllowedPathsOverlap(["src/a"], []), null);
  assert.equal(findAllowedPathsOverlap(null, ["src"]), null);
});

test("pathsOverlap/allowedPathsOverlap fold host case and trailing dots/spaces only on win32", () => {
  if (process.platform === "win32") {
    assert.equal(pathsOverlap("Src", "src"), true);
    assert.equal(pathsOverlap("src", "src."), true);
    assert.equal(pathsOverlap("src/ /a", "src/a"), true);
    assert.equal(pathsOverlap("C:/Repo", "c:/repo\\src"), true);
    assert.equal(pathsOverlap(".", "C:/repo"), false, "relative root never overlaps an absolute drive path");
    assert.equal(pathsOverlap("/src", "src"), false, "POSIX absolute never overlaps a relative path");
    assert.equal(pathsOverlap("...", "/"), false, "all-stripped segments keep a non-matching key");
    assert.deepEqual(allowedPathsOverlap(["Src", "src"]), { a: "Src", b: "src" });
    assert.deepEqual(allowedPathsOverlap(["src", "src."]), { a: "src", b: "src." });
  } else {
    assert.equal(pathsOverlap("Src", "src"), false);
    assert.equal(pathsOverlap("src", "src."), false);
    assert.equal(pathsOverlap("src/ /a", "src/a"), false);
    assert.equal(allowedPathsOverlap(["src", "src."]), null);
  }
});
