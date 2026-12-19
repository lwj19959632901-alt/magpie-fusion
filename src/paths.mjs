// Shared path resolution and typed errors for the magpie-fusion engine.
// Writes only ever go to the plugin data dir (~/.magpie-fusion or the
// FUSION_MAGPIE_DATA_DIR override); never into the install dir.

import path from "node:path";
import { homedir } from "node:os";

/**
 * Build an Error carrying a stable machine-readable `code`.
 * Every engine module surfaces failures with such an error so callers get
 * structured `{code, message, details}` bodies.
 */
export function fusionError(code, message, details) {
  const err = new Error(message);
  err.name = "FusionError";
  err.code = code;
  if (details !== undefined) err.details = details;
  return err;
}

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Reject anything that could escape the data dir when interpolated into a path. */
export function assertSafeSegment(value, label = "id") {
  if (typeof value !== "string" || !SAFE_SEGMENT.test(value)) {
    throw fusionError(
      "invalid_id",
      `${label} must match ${SAFE_SEGMENT} (got ${JSON.stringify(value)})`,
      { label, value },
    );
  }
  return value;
}

/**
 * Stable location for plugin data: the FUSION_MAGPIE_DATA_DIR override when
 * set, else ~/.magpie-fusion.
 */
export function dataDir() {
  const fromEnv = process.env.FUSION_MAGPIE_DATA_DIR;
  if (fromEnv && fromEnv.trim()) return path.resolve(fromEnv.trim());
  return path.join(homedir(), ".magpie-fusion");
}
