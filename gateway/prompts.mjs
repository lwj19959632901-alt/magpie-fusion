// gateway/prompts.mjs — loader + digest for the gateway prompt set.
//
// Apache-2.0. Since 0.26.0 (Swarm-only) the set is the three Swarm prompts:
// swarm-coordinator.md, swarm-worker.md, swarm-verifier.md.
//
// The digest block follows the promptDigests contract: a task's profile
// freezes the prompt text it ran with, so a prompt edit never silently changes
// an accepted task's semantics. Same shape: sha256 of the exact file bytes.

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

import { swarmError } from "../src/paths.mjs";

/** This module's directory; the prompts sit beside it. */
export function promptsDir() {
  return path.join(fileURLToPath(new URL(".", import.meta.url)), "prompts");
}

/** sha256 hex of the exact bytes (digest.ts:sha256Hex semantics). */
export function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

const PROMPT_FILES = Object.freeze({
  swarmCoordinator: "swarm-coordinator.md",
  swarmWorker: "swarm-worker.md",
  swarmVerifier: "swarm-verifier.md",
});

/**
 * Load the three Swarm prompts + their digests. Throws when a file is missing
 * or empty: a gateway that silently runs with an empty prompt would coordinate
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
      // Only the file's basename and a stable reason code reach the message:
      // Node fs errors embed the host's absolute path, which must never be
      // echoed to clients (the full path stays in details.file for logs).
      const reason = err?.code ?? err?.name ?? "read error";
      throw swarmError("prompt_unreadable", `cannot read ${path.basename(file)}: ${reason}`, { file });
    }
    if (typeof text !== "string" || text.trim() === "") {
      throw swarmError("prompt_empty", `prompt file is empty: ${path.basename(file)}`, { file });
    }
    texts[role] = text;
    digests[role] = sha256Hex(text);
    files[role] = file;
  }
  return { ...texts, digests, files, dir };
}
