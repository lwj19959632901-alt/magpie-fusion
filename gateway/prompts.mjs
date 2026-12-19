// gateway/prompts.mjs — loader + digest for the gateway prompt set.
//
// Apache-2.0. The three prompt files are Chinese rewrites of
// dsh-model-fusion 0.2.11 prompts/model-lead.md, prompts/model-worker.md and
// prompts/compact.md (see gateway/UPSTREAM.md). DSH host wording was removed:
// there is no DSH read-only sandbox, no native evidence tool and no frozen
// check runner in the gateway (Stage 2 executes no acceptance commands),
// so the prompts describe what this gateway actually enforces instead of what
// the DSH host enforced.
//
// The digest block is adapted from src/prompts.ts (~28 lines) + the
// profile/resolve.ts:71 promptDigests contract: a pair profile freezes the
// prompt text it ran with, so a prompt edit never silently changes an accepted
// task's semantics. Same shape: sha256 of the exact file bytes.

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

import { fusionError } from "../src/paths.mjs";

/** This module's directory; the prompts sit beside it. */
export function promptsDir() {
  return path.join(fileURLToPath(new URL(".", import.meta.url)), "prompts");
}

/** sha256 hex of the exact bytes (digest.ts:sha256Hex semantics). */
export function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

const PROMPT_FILES = Object.freeze({
  lead: "model-lead.md",
  worker: "model-worker.md",
  compact: "compact.md",
});

/**
 * Load the three prompts + their digests. Throws when a file is missing or
 * empty: a gateway that silently runs with an empty Lead prompt would delegate
 * without a role contract, which is worse than refusing to start.
 */
export function loadPrompts(options = {}) {
  const dir = options.dir ? path.resolve(options.dir) : promptsDir();
  const read = options.readFile ?? ((file) => fs.readFileSync(file, "utf8"));
  const texts = {};
  const digests = {};
  const files = {};
  for (const [role, name] of Object.entries(PROMPT_FILES)) {
    const file = path.join(dir, name);
    let text;
    try {
      text = read(file);
    } catch (err) {
      throw fusionError("prompt_unreadable", `cannot read ${file}: ${err?.message ?? err}`, { file });
    }
    if (typeof text !== "string" || text.trim() === "") {
      throw fusionError("prompt_empty", `prompt file is empty: ${file}`, { file });
    }
    texts[role] = text;
    digests[role] = sha256Hex(text);
    files[role] = file;
  }
  return { ...texts, digests, files, dir };
}
