// gateway/path-gate.mjs — pure path helpers for allowedPaths checks (0.15 §3.4).
//
// Zero dependencies, no filesystem access: these functions only normalize and
// compare path strings. They are intentionally conservative about what they
// accept, because the gateway has no client cwd and cannot resolve symlinks:
//
// Assumptions / limits (documented for callers):
//   * `/` and `\` are both separators; the canonical form always uses `/`.
//   * Relative paths are rooted at the (unknown) workspace; `.` is that root
//     and is treated as a prefix of every relative path.
//   * Absolute POSIX paths (`/foo`) and Windows drive paths (`C:/foo`) are
//     supported generically. Drive letters are upper-cased; the rest of the
//     path is compared CASE-SENSITIVELY (the helpers do not know the host
//     filesystem's case rules, so callers should not rely on case folding).
//     Exception: OVERLAP detection (pathsOverlap / allowedPathsOverlap) is
//     host-aware on win32, where the filesystem is case-insensitive and strips
//     trailing dots/spaces per segment, so `Src`/`src` and `src`/`src.` overlap
//     there; POSIX keeps the exact case-sensitive rule.
//   * UNC (`//server/share`) paths collapse to a single leading slash; they are
//     not distinguished from POSIX absolute paths.
//   * A relative path that would escape above its root (`../x`) normalizes to
//     null (invalid) rather than being kept: such a path must never be allowed
//     by a path gate. Absolute paths clamp `..` at their root.
//   * Matching is prefix-at-a-segment-boundary: `src` covers `src/a`, but not
//     `src2` or `src-other`. Equality also counts.
//   * This is a parameter-level check, not an OS sandbox: it inspects tool
//     arguments only. Native client permissions remain the real enforcement.

/** Common tool-input keys that carry target paths (shallow scan only). */
export const PATH_KEYS = Object.freeze([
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
]);

/**
 * Normalize one path string to its canonical form.
 * Returns the normalized string, or null when the input is not a non-empty
 * string or is a relative path escaping its root. Never touches the filesystem.
 */
export function normalizePath(raw) {
  if (typeof raw !== "string") return null;
  let text = raw.trim().replace(/\\/g, "/");
  if (!text) return null;

  let prefix = "";
  const drive = /^([A-Za-z]):\/?(.*)$/.exec(text);
  if (drive) {
    prefix = `${drive[1].toUpperCase()}:/`;
    text = drive[2];
  } else if (text.startsWith("/")) {
    prefix = "/";
    text = text.replace(/^\/+/, "");
  }

  const parts = [];
  for (const segment of text.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (parts.length && parts[parts.length - 1] !== "..") {
        parts.pop();
        continue;
      }
      if (prefix) continue; // absolute path: clamp at root
      return null; // relative path escaping above its root is invalid
    }
    parts.push(segment);
  }

  if (prefix) return `${prefix}${parts.join("/")}`;
  if (!parts.length) return ".";
  const relative = parts.join("/");
  // A relative path whose first segment looks like a drive spec ("C:") must
  // stay relative: without the explicit "./" prefix a second normalizePath()
  // call would re-read it as the drive root "C:/" (property-test counterexample).
  return /^[A-Za-z]:$/.test(parts[0]) ? `./${relative}` : relative;
}

function isRelativeNormalized(candidate) {
  return !candidate.startsWith("/") && !/^[A-Za-z]:\//.test(candidate);
}

/** Is `prefix` equal to or a segment-boundary prefix of `target`? */
function isPrefixOf(prefix, target) {
  if (prefix === target) return true;
  if (prefix === ".") return isRelativeNormalized(target);
  if (prefix.endsWith("/")) return target.startsWith(prefix);
  return target.startsWith(`${prefix}/`);
}

const OVERLAP_CASE_FOLD = process.platform === "win32";

/**
 * Comparison key for OVERLAP detection only (pathsOverlap / allowedPathsOverlap).
 * On win32 the host filesystem is case-insensitive and strips trailing dots and
 * spaces from every segment, so `Src`, `src` and `src.` name the same entry;
 * POSIX keeps the exact normalized string. Only ASCII letters are folded (no
 * locale-aware toLowerCase), `.`/`..` segments are never stripped, and a path
 * whose segments all collapse keeps its original key so it can never turn into
 * an empty prefix that matches everything.
 */
function overlapKey(normalized) {
  if (!OVERLAP_CASE_FOLD) return normalized;
  if (normalized === "." || normalized === "/") return normalized;
  let prefix = "";
  let rest = normalized;
  const drive = /^([A-Za-z]):(?:\/(.*))?$/.exec(normalized);
  if (drive) {
    prefix = `${drive[1].toLowerCase()}:/`;
    rest = drive[2] ?? "";
  } else if (normalized.startsWith("/")) {
    prefix = "/";
    rest = normalized.replace(/^\/+/, "");
  }
  const parts = [];
  for (const segment of rest.split("/")) {
    if (!segment) continue;
    if (segment === "." || segment === "..") {
      parts.push(segment);
      continue;
    }
    const cleaned = segment.replace(/[. ]+$/, "");
    if (!cleaned) continue;
    parts.push(cleaned.replace(/[A-Z]/g, (letter) => letter.toLowerCase()));
  }
  if (!parts.length) return prefix && rest === "" ? prefix : normalized;
  return `${prefix}${parts.join("/")}`;
}

/**
 * True when two paths are equal or one contains the other at a `/` boundary.
 * Invalid or empty inputs never overlap.
 */
export function pathsOverlap(a, b) {
  const na = normalizePath(a);
  const nb = normalizePath(b);
  if (!na || !nb) return false;
  const ka = overlapKey(na);
  const kb = overlapKey(nb);
  return isPrefixOf(ka, kb) || isPrefixOf(kb, ka);
}

/**
 * True when `candidate` is equal to or inside one of `allowedPaths`.
 * Empty/invalid allowedPaths -> false; empty/invalid candidate -> false.
 */
export function isPathAllowed(allowedPaths, candidate) {
  const target = normalizePath(candidate);
  if (!target) return false;
  if (!Array.isArray(allowedPaths)) return false;
  for (const raw of allowedPaths) {
    const allowed = normalizePath(raw);
    if (!allowed) continue;
    if (isPrefixOf(allowed, target)) return true;
  }
  return false;
}

/**
 * Return the first overlapping pair among `allowedPaths` as
 * `{ a, b }` (both normalized strings), or null when none overlap.
 */
export function allowedPathsOverlap(allowedPaths) {
  if (!Array.isArray(allowedPaths)) return null;
  const normalized = allowedPaths.map((raw) => normalizePath(raw));
  for (let i = 0; i < normalized.length; i += 1) {
    if (!normalized[i]) continue;
    for (let j = i + 1; j < normalized.length; j += 1) {
      if (!normalized[j]) continue;
      const ka = overlapKey(normalized[i]);
      const kb = overlapKey(normalized[j]);
      if (isPrefixOf(ka, kb) || isPrefixOf(kb, ka)) {
        // Report the un-folded normalized strings so callers show the
        // original path casing in diagnostics.
        return { a: normalized[i], b: normalized[j] };
      }
    }
  }
  return null;
}

/**
 * Extract likely target path strings from a tool call's input (shallow scan).
 *
 * Looks only at the common top-level keys in PATH_KEYS; string values and
 * arrays of strings contribute, non-strings are ignored, and the result is
 * deduplicated in first-seen order. `toolName` is accepted for call-site
 * symmetry/future tool-specific rules and is not consulted today.
 */
export function extractWritePaths(toolName, input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return [];
  const out = [];
  const seen = new Set();
  const add = (value) => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  for (const key of PATH_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
    const value = input[key];
    if (typeof value === "string") add(value);
    else if (Array.isArray(value)) {
      for (const item of value) add(item);
    }
  }
  return out;
}
