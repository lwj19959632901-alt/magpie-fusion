# Swarm (magpie-swarm)

**Swarm** publishes **the Swarm multi-model workflow** as a **Magpie provider
plugin**: a call id is derived from its model combination — `swarm/<combo>`
(provider `swarm` + the single workflow `swarm`), e.g. `swarm/kimi-k3+flash`
(display name `Swarm · kimi-k3+flash`): the call id itself tells you which models
answer. Several combos of different models can coexist, each with its own call
id. It is a port of Google
Antigravity's swarm mode: a Coordinator splits the work across named Workers
that run in parallel over a shared board, then an independent Verifier checks
the result. A request enters Magpie, the plugin orchestrates in-process, uses
the client's native tools for file/shell execution, and produces the Anthropic
Messages response itself.

**New here? Read the "Beginner's guide" section right below first.**

- Version: `0.50.0` (user-facing name **Swarm**; repo/package name
  `magpie-swarm`, provider id `swarm`, model prefix `swarm/*`; since 0.26.0
  only the Swarm mode remains — Fusion and Advisor were removed; since 0.23.0
  configuration lives only in Magpie's Swarm plugin options — the legacy
  `~/.magpie-fusion/pairs.json` and the legacy option keys are never read, see
  the severance below; since 0.27.0 the data dir `~/.magpie-swarm/`, SQLite
  database `gateway-swarm.db` and `SWARM_*` env vars are hard-renamed — the old
  `~/.magpie-fusion/`, `gateway-fusion.db` and `FUSION_*` are not migrated and
  are never read.)
- Runtime: Node.js >= 22.5 (built-in `node:sqlite`, zero third-party dependencies)
- License: Apache-2.0

## Beginner's guide (start here)

**What is Swarm?** It is a Magpie provider plugin. Once installed and configured, your client's model list gains a name you can pick like any other model, shaped as:

- `swarm/<model combo>`, e.g. `swarm/kimi-k3+flash` (display name `Swarm · kimi-k3+flash`) — the call id is derived from the Coordinator/Worker short names you configure in the panel

It is not a new AI model; it is a **multi-model workflow** — the **Swarm** workflow, a port of Google Antigravity's swarm mode. Picking it makes a group of models work together. Which two models back it is up to you in the Swarm panel in Magpie.

> Since 0.26.0 the plugin keeps only the Swarm mode. The earlier Fusion (strong Lead + cheap Worker) and Advisor (working model + tool-less consultant) were removed — doing one thing well is simpler and more reliable than maintaining three orchestrators. The old call ids `weave/fusion` and `weave/advisor` now get an explicit 400.

### What Swarm does (in plain words)

Three kinds of role hand off in one conversation:

- **Coordinator (the panel's Lead slot)**: read-only, never edits files directly. It understands the request, splits it into **named workers**, coordinates them over a **shared board**, and owns the final verdict.
- **Worker (the Worker slot is the default worker model)**: calls your client's native tools (read/write files, run commands). Each worker has its own context and writable paths (`allowedPaths`); up to `maxWorkers` run at once, on non-overlapping pieces.
- **Verifier (independent)**: when a worker finishes, an independent model runs the frozen verification commands and returns **pass / fix / needs_human**; a "fix" automatically reworks the worker (up to `maxReverify` times), and exhaustion or "needs_human" hands it to you.

Good for several unrelated pieces that can be done at the same time (multiple files/modules). **Do not force it onto short or tightly coupled tasks** — the splitting, board and arbitration overhead does not pay off there; a plain model is faster and cheaper.

### Should I use it? (30-second decision)

1. Just a question / a one-line edit / one tightly coupled task → **no Swarm needed**; pick a plain model.
2. Work that splits into independent pieces and needs parallel execution + independent verification → `swarm/<model combo>` (e.g. `swarm/kimi-k3+flash`).
3. Not sure the task splits → start with a plain model; switch to Swarm once you confirm it breaks into non-overlapping subtasks.

### How to call it (5 steps)

> Requires Magpie running on this machine (gateway default `http://127.0.0.1:3425`) and your client connected to Magpie.

1. **Install (once)**: `magpie plugin add github:lwj19959632901-alt/magpie-swarm`
2. **Sign in once**: `magpie plugin login swarm`, or in the Magpie UI open Swarm → "Local Swarm (no API key)".
3. **Restart Magpie once** (first install only).
4. **Configure Swarm**: open the Swarm panel in Magpie (the provider editor). There is a single Swarm column: pick a Coordinator (Lead slot) and a Worker model (they may be the same; shown as 〃 = follow), tune `maxWorkers` and the other options as needed, then click "Apply" in the column header. **Only configured and enabled modes register in the model list.** verifierMode, maxWorkerSteps, maxReverify, maxReworkRounds, maxCoordinatorSteps, workerMaxTokens and verifierMaxTokens have no panel control; edit them in Magpie's native options JSON — the panel's Apply preserves these known keys verbatim. The panel is laid out top to bottom as Update notes / Combo management / Current combo / Options and status / Latest run / Help; when a newer version exists, a collapsible "Update notes" bar appears at the top.
5. **Call it**: pick `swarm/<model combo>` in your client's model selector (the call id derives from the Coordinator/Worker short names, e.g. `swarm/kimi-k3+flash`, display name `Swarm · kimi-k3+flash`) and chat as usual — or call the Magpie API directly with `model` set to that call id:
   - Anthropic Messages: `POST http://127.0.0.1:3425/v1/messages`
   - OpenAI Chat compatible: `POST http://127.0.0.1:3425/v1/chat/completions`
   - OpenAI Responses: `POST http://127.0.0.1:3425/v1/responses`

   Check registration with `curl http://127.0.0.1:3425/v1/models | grep swarm`.

> Editing the config needs no restart: clicking "Apply" reloads the plugin and refreshes the model list automatically; an in-flight request finishes on the old config and the next one uses the new one.

### What every part of the panel means (plain words)

Open the Swarm panel in Magpie. From top to bottom:

- **Combo management**: the row of small chips at the top are your saved model combos — each chip is one saved combo, and clicking it switches the current combo; clicking "＋ 新建组合" (New combo) opens an empty draft, which is saved only when you click "Apply".
- **Current combo**: the combo you are editing. The "call id" is the name you pick in your client's model list (e.g. `swarm/kimi-k3+flash`); click its row to copy it. "Coordinator (Lead)" understands the request, splits the task and owns the verdict; "Worker" does the hands-on work; "Verifier" is the independent checker.
- **Options and status**: who verifies, how many workers may run at once (`maxWorkers`, 1–4), and the combo's state — "Online" means enabled and registered as a call id; "Disabled" keeps the configuration but unregisters the call id; "Clear" really removes the combo and asks for a two-step confirmation.
- **Latest run**: the receipt from your last call (completed / paused / failed, verification verdict, failure reason, combo name, ...); it carries status metadata only and never your task text.
- **Help**: the panel's 15 plain-language notes explaining each part.
- **Update notes**: a collapsible bar at the top of the panel that appears only when a newer version exists. It is the equivalent of the "What's new" fold at the bottom of Magpie's community plugin list — community npm plugins are shown by Magpie reading `changes.json`; a GitHub-installed Swarm is not in `changes.json`, so the panel reads the public GitHub Releases metadata itself. The purple update bar at the very top of Magpie is Magpie's own update notice, unrelated to the plugin.

### FAQ (for newcomers)

**Q: Is this a new model?** No. It is a Swarm call id, derived from the Coordinator / Worker short names you configure in the Swarm panel (e.g. `swarm/kimi-k3+flash`) — the call id names the model combo.

**Q: Why don't I see `swarm/<model combo>` in the model list?** The call id is computed from the combo: open the Swarm panel, pick a Coordinator and Worker, then click "Apply" — that combo's call id (display name `Swarm · short names`) registers in the model list.

**Q: My call got a 400 (`swarm_mode_not_configured`)?** That call id is not a configured and enabled combo (since 0.28.0 the old fixed `swarm/swarm` id is retired too). The error lists the currently configured call ids — pick one of them, or check in the panel that the combo is configured and enabled.

**Q: Can Coordinator and Worker be the same model?** Yes — the Worker then follows the Coordinator (shown as 〃 in the panel).

**Q: Is it slower or more expensive than a plain model?** Yes — a Swarm turn calls the Coordinator + every Worker + the Verifier. To save cost: put a strong model good at splitting and judging in the Coordinator slot and a faster, cheaper model in the Worker slot; give the verifier a different model than the workers so it stays adversarial. Skip Swarm for short tasks.

**Q: Does Swarm send my data anywhere else?** Model calls go only through your local Magpie gateway to the models you chose in the panel; the plugin sends no statistics or task content to any third party. Its only outbound network request is a read-only GET of public GitHub Releases metadata once every 6 hours (no local data, no credentials, failures stay silent apart from one log line), used solely for the panel's "Update notes" bar. Local state (tasks, events, board) stays in local SQLite (`~/.magpie-swarm/`); since 0.36.0 usage and receipt statistics are also written to that local database by default — local troubleshooting only, never networked (0.20.1-0.35.x wrote none by default).

**Q: How do I know a new version is out? Will it update itself?** GitHub-installed plugins are not auto-updated by Magpie by default (unless you change `autoupdate` yourself). The plugin host checks GitHub Releases read-only once every 6 hours: when a release newer than the installed version exists, a collapsible "Update notes" bar appears at the top of the panel; open it to see what changed in each version and how to update (click Update on Magpie's Plugins page, or run `magpie plugin update magpie-swarm`). Whether to update is your call; once you are on the latest version the bar disappears automatically. The purple update bar at the very top of Magpie is Magpie's own update notice, not the plugin's.

**Q: Which clients and protocols are supported?** Any client connected to Magpie. Native support: Anthropic Messages (default), OpenAI Chat Completions compatible, and OpenAI Responses (`/v1/responses`). File/shell tools are executed by your client's native tools; the Swarm plugin never runs commands itself.

**Q: Do images work?** Whether a call id accepts images depends entirely on the **Coordinator** you configured for that combo in the panel (since 0.26.1). Public http(s) image URLs and base64 `data:` images reach the Coordinator; local/private/reserved addresses become placeholder text and are not forwarded. A text-only Coordinator makes that call id declare text-only too — Magpie then rejects images at the gateway, so do not send images to a text-only model. Images are never forwarded to workers.

**Q: Where is the configuration stored?** Only in Magpie's Swarm plugin option `options.pairs` (since 0.23.0). The old `~/.magpie-fusion/pairs.json` and old option keys are never read — re-pick the combo in the panel once after upgrading.

**Q: What do the words in the panel mean?** See the glossary below.

### Glossary

| Term | Meaning |
| --- | --- |
| Coordinator | The panel's Lead slot: splits the task, coordinates the board, owns the verdict (read-only) |
| Worker | The panel's Worker slot: the default worker model that actually executes (named workers each get an isolated context) |
| Verifier | Independent verifier: shell tools only, runs the frozen verification commands (optional `verifierModel`, defaults to the Worker route) |
| shared board | The board where the Coordinator and workers post messages and read progress (`swarm_post` / `swarm_read`) |
| work order | The formal task brief from the Coordinator to a Worker (goal, allowed paths, verification commands, ...) |
| allowedPaths | Paths the Worker may write; out-of-scope writes are rejected at runtime, and repeated violations fuse the worker |
| frozen checks | Verification commands fixed when the worker is spawned; the Worker cannot change them; the verifier runs them as-is |
| verification result | `pass` / `fix` / `needs_human`, recorded by the Verifier |
| routing group | A Magpie model-group reference (`group/<id>`, `auto/<model>` or a group name) usable in the Lead/Worker slots (a bare group name is not in the panel dropdown — hand-edit `options.pairs`, or type it into the panel's free-text field when the model catalog is missing/empty); keep swarm itself out of groups you use as routes |
| Update notes | The collapsible update bar at the top of the panel; appears only when a newer version exists and disappears after updating |
| Latest run | The receipt area in the panel showing the last call's result and failure reason; never the task text |

## The Swarm workflow (technical details)

| workflow | `lead` slot | `worker` slot | extra model | `workflowOptions` |
| --- | --- | --- | --- | --- |
| `swarm` (only) | **Coordinator**: read-only planner, splitter, board moderator, verdict owner | **Default Worker model** for named workers with isolated contexts and `allowedPaths` | optional `verifierModel` (defaults to the Worker route, shell-only tool face; a different model than the workers is recommended to stay adversarial) | `maxWorkers` 3 (clamp 1–4), `verifierMode` `auto\|off`, `maxWorkerSteps` 60 (clamp 1–150), `maxReverify` 2 (clamp 0–5), `maxReworkRounds` 3 (clamp 0–10), `maxCoordinatorSteps` 64 (clamp 1–200), `verifierModel`, `workerMaxTokens` / `verifierMaxTokens` (unset by default; each role's catalog window or 8192, clamp 256–65536) |

A port of Antigravity's `/swarm` Coordinator / named-worker / shared-board /
independent-verification semantics into a provider plugin, using the client
tool face in place of its worktree/subprocess capabilities:

- Coordinator (`swarm_spawn`/`swarm_wait`/`swarm_post`/`swarm_read`/
  `swarm_verify`/`swarm_finish`/`swarm_read_state` + read-only client tools)
  spawns named workers with frozen briefs, `allowedPaths`, `checks` and
  `dependsOn` DAG validation; waves run up to `maxWorkers` concurrently with a
  path gate rejecting out-of-scope writes (three consecutive rejections fail the
  worker with `swarm_worker_failed`; `implement` workers require a non-empty
  `allowedPaths` and the task itself is never paused by the path gate; parallel
  implement workers must have disjoint paths, including reworks and requeues;
  shell and path-less diff writes only warn via `out_of_scope_shell_warning` /
  `unguarded_write_warning`, leaving native client permissions as the boundary;
  parameter-level check, not an OS sandbox); workers share a board persisted in
  SQLite; an independent batch verifier runs frozen checks through shell-only
  tools and returns `pass`/`fix`/`needs_human` per worker (automatic rework up
  to `maxReverify`); worker `requirements` are deduplicated in first-appearance
  order into a task-level frozen list at `swarm_spawn` (echoed in the spawn
  result and the `swarm_wait` summary), and `swarm_finish` enforces no active
  workers, substantive overrides for failed work, and — whenever that frozen
  list is non-empty — one verdict per index (`{index, met, evidence}`;
  `met=true` needs at least 12 characters of concrete evidence, `met=false`
  needs a non-empty explanation; missing/out-of-range indices are rejected with
  the frozen list echoed back). With no frozen requirement, `requirements`
  stays optional.
- Output budget and `usage`: the client `max_tokens` (OpenAI dialects'
  `max_completion_tokens` / `max_output_tokens` after normalization) caps each
  lead step's single output, default 8192; one client turn runs up to
  `maxCoordinatorSteps` (default 64) lead steps, so total turn output can far
  exceed `max_tokens`. Workers/verifiers do not inherit the client value; each
  role uses its own budget (default 8192, tunable via `workflowOptions` and the
  catalog window). Response `usage` is the sum of lead + worker + verifier calls
  inside this HTTP request, not context occupancy. Cache usage: upstream-reported
  `cache_read_input_tokens` / `cache_creation_input_tokens` are included in the
  sum; the Anthropic dialect passes both fields through only when finite, and the
  OpenAI dialect maps `cache_read_input_tokens` to
  `prompt_tokens_details.cached_tokens` (cache creation has no OpenAI analogue
  and is not passed through; `cached_tokens` rides separately and is never
  folded into `prompt_tokens` / `total_tokens`, so do not add it again).
- Reasoning levels (since 0.48.0, for Magpie 0.1.7503): each call id's
  `variants` follow the `reasoning_levels` of the combo's Lead in the model
  catalog (falling back to `supported_reasoning_levels[].effort`); a Lead entry
  without levels keeps `{max:{}}`. The host names the selected level in the
  `X-Magpie-Effort` request header (without it, the body's `reasoning_effort`,
  then `reasoning.effort`): `minimal`/`low`/`medium`/`high`/`xhigh`/`max` become
  thinking on plus `output_config.effort`, `none`/`off`/`disabled` turn thinking
  off and drop `output_config.effort`, and an unknown level leaves the request
  alone. The normalized level rides all three outbound `/v1/messages` paths
  (lead, worker, verifier), so vendors such as GLM/DeepSeek that need
  `output_config.effort` now actually get the selected level.
- Step-limit pause is resumable: when a Coordinator turn hits
  `maxCoordinatorSteps` it pauses and writes `task/paused`; the next user
  message on the same session writes `task/resumed` and continues the same task
  (workers/verifier/frozen requirements/board/transcript kept). Resuming relies
  on the in-memory session: after `sessionTtlMs` (default 30 minutes) idle
  eviction, a gateway restart, a config change (a panel save reloads the plugin
  and retires the old engine's in-memory sessions) or an aborted turn, the
  paused task is unrecoverable and a new task starts — the Coordinator first
  gets a deterministic hint that the previous paused task cannot be resumed
  (config change, gateway restart or session eviction) and a fresh task has
  started; a new session also starts a new task.
- Three response signal headers are caller-readable: `x-swarm-turn: paused`
  (the step-limit-paused turn), `x-swarm-verification` (the finishing turn,
  carrying the latest verification verdict — one of `verified` / `unverified` /
  `failed`) and `retry-after` (when every lead
  route has failed and the last error carried no retry header of its own, the
  smallest positive `retryAfterMs` across the failed routes, in seconds,
  rounded up). A turn with terminal workers that did not complete also carries
  a `{name, reason}` array in the Anthropic body — `worker_failures` on the
  streaming `message_delta`, `workerFailures` on the non-streaming JSON,
  absent when there are none; the OpenAI/Responses dialects drop it by design
  (pinned as contract since 0.40.0).
- Event sourcing and panel receipts: spawn writes `work-order/prepared` (and
  records it in `gateway_work_orders`), worker reports write `report/submitted`,
  verification writes `verification/completed` (with flattened checks rebuilt
  from each worker's latest verification), `fix` writes `work-order/reworked`,
  and `swarm_finish` writes `review/completed` (decision=accept) plus
  `task/completed`; a DIRECT answer writes no work order/report/review. Task-level
  `reworkRounds` = spawn rework batches + verifier fix batches (different from
  the per-worker `reworkRounds`); the task state projection reflects only the
  current/most recent work order, while history lives in the event table.
- The shared coordinator machinery lives in `gateway/shared.mjs` and the tool-face
  classification in `gateway/tool-face.mjs`: `isShellTool`/`isWriteTool` strip the
  `mcp__<server>__` prefix before classifying, so MCP file-write tools are excluded
  from the Lead face and checked by the implement path gate too.

## Install (Magpie plugin)

The repository root `package.json` is the Magpie plugin package (`main` points
to `gateway/plugin/index.mjs`; the `magpie` manifest is named `Swarm`):

```bash
# 1. Install into Magpie (the GitHub repo; Bun puts it into ~/.config/magpie/plugins)
magpie plugin add github:lwj19959632901-alt/magpie-swarm

# 2. Log in once (even the keyless method needs an account entry)
magpie plugin login swarm
# or in the Magpie UI: Swarm -> "Local Swarm (no API key)"

# 3. Restart Magpie once; mode edits after that need no restart
```

After installing, once Swarm is configured and enabled in the Swarm
panel, `curl http://127.0.0.1:3425/v1/models | grep swarm` should
list `"id":"swarm/<model combo>"` (e.g. `swarm/kimi-k3+flash`; only configured and
enabled combos register; the call id is derived from the model combo's short names). Full documentation (Chinese) lives in
[README.md](README.md) and [gateway/plugin/README.md](gateway/plugin/README.md).

To upgrade an already-installed older version, re-run
`magpie plugin update magpie-swarm` (or re-run the `magpie plugin add` command
above); the per-version changes are listed under "Changelog" below.

**Two keys left undeclared on purpose (stated since 0.48.0, Magpie 0.1.7503)**:
neither the `magpie` block of the two `package.json` files nor the provider
registration object carries `localFolder` or `risk` (the host reads both from
`magpie.providers.swarm.*`). `localFolder: true` marks a provider that only works
in a folder on the computer Magpie runs on; routing groups then skip it for remote
agents (on another computer or behind a proxy) and answer 403 (`local_folder`)
when it is the only candidate. Swarm serves remote agents and runs file and shell
work through the client's native tools, so it is not local-only. `risk` is the
account-ban warning meant for vendors that may ban accounts used through Magpie;
Swarm does not declare it. The reasons are a comment at the provider registration
in `gateway/plugin/index.mjs` (package.json cannot hold comments).

## Configuration (options)

Configuration lives only in Magpie's Swarm plugin option `options.pairs` (the
combo-table array): the panel saves through the native `options.set`, and the
host reloads the plugin and refreshes the model list on its own — no restart,
no "refresh models" click. The 0.22 `~/.magpie-fusion/pairs.json`,
`servicePort` and the legacy `leadModel`/`workerModel` option keys are never
read (no migration, no backup; see the severance in the 0.23.0 section). All
model references accept qualified `provider/model` ids, routing-group refs
(`group/<id>` / `auto/<model>`, optional `:<effort>` / `[1m]`), or bare group
names/ids accepted by Magpie's `GroupFor` (e.g. `opus-anywhere`),
or a bare model id (e.g. `glm-5.3`), reused as
the two model slots per mode.

The canonical shape the panel writes (the call id is not stored — it is derived
from the lead/worker short names; synthetic example data):

```json
{
  "pairs": [
    { "lead": "dumate/kimi-k31", "worker": "workbuddy/hy4flash",
      "workflowOptions": { "maxWorkers": 3, "verifierModel": "dumate/kimi-k31" } }
  ]
}
```

| field | meaning |
| --- | --- |
| `id` | retired: since 0.28.0 the call id is derived from `lead`/`worker` short names (e.g. `dumate/kimi-k31` + `workbuddy/hy4flash` → `kimi-k31+hy4flash`); an `id` on an options row is ignored |
| `lead` | the Coordinator model (required, non-empty) |
| `worker` | the default named-worker model (required, non-empty; equal to `lead` means "follow", shown as 〃 in the panel) |
| `enabled` | written only as `false`; absent means enabled |
| `workflow` | the mode; absent/empty means `swarm`, omitted when it equals the default |
| `workflowOptions` | Swarm's known keys, clamped, unknown keys dropped and logged; see the Swarm table |

- Engine and panel share one admission rule (`strictSwarmFilter`): a row
  serves and shows when its `workflow` is `swarm` (absent counts as `swarm`);
  several combos can coexist, deduplicated by their derived call id (first
  wins). Rows with another workflow are dropped with one log line.
- The 0.22 per-pair strategy fields (timeouts/steps/cooldown/budget/tools/
  `clientLabel`/`contextLimit`/`outputLimit`/`leadFallbacks`) are built-in
  constants again (since 0.26.2 the steps/cooldown/context-budget constants and
  their Fusion lanes are deleted too — only the 180 s fuse and the no-op tool
  ceilings remain); hand-edited ones are ignored.
- A non-empty `workflowOptions.verifierModel` must be a routable model
  ref that does not point at `swarm` itself (the legacy `weave`/`fusion`
  segments are refused too).
- The workflow and the normalized options are part of the engine cache key,
  so a change takes effect on the next request while in-flight requests drain
  on the old engine. Call id = `swarm/` + the combo short name: the `lead` and
  `worker` short names (the part after `provider/`) joined by `+`, collapsing
  to the lead alone when both roles are the same model — e.g. `kiro/kimi-k3` +
  `qwenwork/flash` → call id `swarm/kimi-k3+flash`, display name
  `Swarm · kimi-k3+flash`; only configured and enabled combos register models.
- The model catalog (the source of the panel dropdown and of each combo's Lead
  window and level declarations) is fetched from the local `/v1/models` on a
  timer. Since 0.48.0 it follows Magpie 0.1.7503's paging contract: every
  request asks for `limit=1000` and a `has_more: true` page is followed with
  `after_id`, up to 20 pages, so a large catalog no longer keeps only its first
  page; a 20th page still marked `has_more` fails that refresh without writing a
  partial catalog (the existing catalog stays and the usual retry follows).

**Usage (the Swarm panel, provider editor)**: a combo strip on top lists every
configured combo (one chip each, labelled with the derived call id's suffix —
e.g. the tail of `swarm/kimi-k3+flash` — the one being edited highlighted, its
title the full call id). Click a chip to switch the combo being edited, click
"＋ 新建组合" for an empty draft (pick Coordinator/Worker, then Apply appends it
to options.pairs), and pick "Clear" (a two-step confirm) in the state row to
remove the current combo (the last remaining combo is refused with an
explanation). The single-column ledger below edits the selected combo — click
a cell to pick a model (one roaming native `<select>` for the whole page; when
the model catalog is not generated yet the cell becomes a text field so you
can type a `provider/model` or group name), "Apply" in the column head saves it
(the save reloads the plugin and the model list automatically and in-flight
requests finish; "Revert" drops the draft), click the call id to copy it, and
pick "Disabled" in the state row to unregister the call id while keeping the
combo. Switching or adding is refused with a message while the draft has
unsaved edits — a draft is never dropped silently. An empty table means
unconfigured and the panel never saves one.

**Pairing advice** (the role slots are the cost-routing knobs: the worker slot
saves the most with a faster, cheaper model): Swarm = a Coordinator good at
splitting and judging plus workers that execute slices independently (give the
verifier a different model than the workers so it stays adversarial — it follows
the Worker route by default, and a model verifying its own output tends to let
its own mistakes pass; a stronger model is a good pick). Short tasks and tightly
coupled coding do not need a Swarm: the splitting, board and arbitration overhead
does not pay for itself there — a plain model is enough.

The self-loop sentinel refuses `swarm/...`, bare `swarm`, legacy `weave/...`,
bare `weave`, legacy `fusion/...` and bare `fusion` (including `:<effort>`/`[1m]`
suffixes) for `lead`/`worker`
and `verifierModel`, both at construction and before every outbound
HTTP write. Outbound calls follow the host's `MAGPIE_ADDR` (default
`http://127.0.0.1:3425`) over `node:http`.

## Repository layout

```
magpie-swarm/
├── package.json             # Magpie plugin package manifest (the magpie block, name Swarm)
├── src/
│   ├── paths.mjs            # shared paths / typed errors (~/.magpie-swarm)
│   └── state.mjs            # node:sqlite open/transaction helpers (openDb/withTransaction)
├── gateway/
│   ├── swarm.mjs            # the Swarm workflow (Coordinator / named workers / board / batch verifier)
│   ├── tool-face.mjs        # tool-face classification and internal tool definitions (Lead/Worker/verifier faces, write/shell judgement)
│   ├── shared.mjs           # shared coordinator machinery (cloneTool / session / telemetry / turn queue)
│   ├── worker.mjs           # the Worker tool loop (custom submit tools and internal tool handlers)
│   ├── path-gate.mjs        # allowedPaths normalization / overlap checks / write-path extraction
│   ├── context-budget.mjs   # in-turn transcript tool_result content-budget elision (high/low watermarks + keep window)
│   ├── session-bridge.mjs   # the client tool_use/tool_result continue-request protocol (multi-owner)
│   ├── llm.mjs              # anthropic-messages upstream calls (Lead SSE parsing included)
│   ├── sse-pump.mjs         # incremental SSE frame pump (shared by the upstream and both dialect codecs; CRLF normalization, linear scan)
│   ├── store.mjs            # gateway SQLite store (event sourcing, board, per-role usage)
│   ├── client-codec.mjs     # Anthropic / OpenAI Chat dual-dialect codec
│   ├── responses-codec.mjs  # OpenAI Responses protocol codec (JSON / SSE / error envelope)
│   ├── prompts.mjs          # prompt loading (the 3 Swarm prompts + sha256 digests)
│   ├── UPSTREAM.md          # reference sources and attribution records
│   ├── prompts/*.md         # the prompt masters (swarm-coordinator/worker/verifier)
│   └── plugin/              # the Magpie plugin face (index/engine/routes/models/pairs/panel/updates…)
└── test/                    # engine and workflow tests (gateway/plugin has its own test/)
```

## Tests

```bash
node --test test/*.test.mjs                        # engine and workflow layer
cd gateway/plugin && node --test test/*.test.mjs   # plugin layer
```

Measured for 0.50.0 (2026-12-25): after the collapsible "Update notes" bar at
the top of the panel (host-side updates.mjs reads GitHub Releases read-only,
6h/1h TTL, `.generated/update.js`, shown only for newer versions and gone
after updating), the help card expanded to 15 plain-language notes, the
beginner-facing panel explanations synced across the READMEs and the panel,
and the security contract (https + exact host/path allowlist,
loopback/private/reserved rejection, no redirect following, 8s timeout,
512KiB cap, no credentials/local data, silent single-line failure log), all
four gates are green — engine/workflow layer `427/427`, plugin `334/334`,
visual `64/64`, `git diff --check` clean. New updates.test.mjs 27 cases,
panel.test.mjs 20→24 (+4), visual 61→64 (+3: s-update 480 light/dark + 300
expanded).

Measured for 0.30.1 (2026-12-23): after the panel front-end optimization (dark/
wallpaper contrast and P5 compositing against the real host card, provider gate
moved ahead of the ledger with the foreign ledger hidden, feedback moved next to
the action with conflict wording unified, admission/clear/duplicate-id/string/429
boundaries tightened, focus rings with a `:has()` fallback, screen-reader semantics
and IA/band anchors, draft labels / reload selection / type sizes and empty-state
guards), all four gates are green — engine/workflow layer `304/304`, plugin
`212/212`, visual `50/50`, `git diff --check` clean.

Measured for 0.30.0 (2026-12-23): after the panel front-end redesign (sectioned
ledger visual redesign + hardened write path + the new panel-parity / panel-write
gates + the 429 regex narrowing and fmtWhen fix), all four gates are green —
engine/workflow layer `304/304`, plugin `191/191`, visual `46/46`,
`git diff --check` clean.

Measured for 0.29.0 (2026-12-23): after adding the combo-management strip (combo
chips / ＋ 新建组合 / Clear removes the current combo; +4 panel-combos cases and
2 s-multi visual shots), all four gates are green — engine/workflow layer
`304/304`, plugin `163/163`, visual `42/42`, `git diff --check` clean.

Measured for 0.28.0 (2026-12-23): after deriving the call id from the model
combination and allowing several combos side by side, all four gates are green —
engine/workflow layer `304/304`, plugin `159/159`, visual `40/40`,
`git diff --check` clean.

Measured for 0.27.1 (2026-12-23): after six fixes/hardenings (spawn checks
pre-validation, the verifier pass invariant, aggregated finish-requirements
refusals, the fuller read_state payload with a truthful description, lead
degraded-response failover, and the truncation-summary wording), all four gates
are green — engine/workflow layer `304/304` (five new cases over 0.27.0), plugin
layer `159/159`, visual `40/40` (panel untouched, re-run to confirm),
`git diff --check` clean.

Measured for 0.27.0 (2026-12-23): after the unified Swarm naming (Fusion/Weave
leftovers cleaned up), all four gates are green — engine/workflow layer `299/299`, plugin layer `159/159`,
visual `40/40`, `git diff --check` clean.

Measured for 0.26.2 (2026-12-23): after removing the Fusion leftover constants
and dead code, the engine/workflow layer passes `299/299` (14 dead-code tests
dropped), the plugin layer `157/157`, `git diff --check` clean; the visual
harness `40/40` screenshots (panel untouched, re-run to confirm).

Measured for 0.26.0 (2026-12-23): after the Swarm-only refactor the
engine/workflow layer passes `313/313`, the plugin layer `157/157`,
`git diff --check` clean; the zero-dependency visual harness
(`node gateway/plugin/test/visual/run.mjs`, headless Edge over CDP against a
stub Magpie window) passes `40/40` screenshots of the single Swarm column across
light/dark/wall-light/wall-dark at 720/480/300 px plus seven states
(empty/loading/foreign-provider/no-catalog-typer/429-keeps-draft/saved/failed-receipt),
with machine checks for no horizontal scroll, no clipped text, the call id
visible and clickable on the first frame, states distinguishable without color,
contrast, loading-vs-ready geometry, theme tokens with a transparent ground,
serif only on the mode name, reduced motion, keyboard focus rings and target
sizes, exactly one native `<select>` in the page, and the 〃 worker-follow glyph.

Measured for 0.23.0 (2026-12-22): engine/workflow layer `421/421` pass,
plugin layer `159/159` pass, `git diff --check` clean; the zero-dependency
visual harness (`node gateway/plugin/test/visual/run.mjs`, headless Edge over
CDP against a stub Magpie window) passes `38/38` screenshots across
light/dark/wall-light/wall-dark at 720/480/300 px plus six states
(empty/loading/foreign-provider/no-catalog-typer/429-keeps-draft/saved), with
machine checks for no horizontal scroll, no clipped text, all three call ids
visible and clickable on the first frame, states distinguishable without color
(state words, the dot disc and the strike are text or shapes), contrast,
loading-vs-ready geometry, theme tokens with a transparent ground, serif only
on mode names, reduced motion, keyboard focus rings and target sizes, exactly
one native `<select>` in the page, and the 〃 worker-follow glyph. Performance
(perf.mjs, 5-run medians, 17- and 257-model catalogs): ready 48/89ms, DOM
153/153 nodes, 60.4KB/18.5KB gz, 480/300px heights 496/570px, 14 focusable
controls — all under the 0.22 baseline's hard lines. Real-host check
(isolated Magpie web UI, headless Edge): the panel in `.plugin-panel-body`
reaches ready, three call ids, no horizontal overflow, the copy control
clicks, no frame errors, light+dark screenshots (REALHOST 0.23 PASS).
Isolated Magpie smoke `18/18`: the registry is exactly the three modes with
no legacy ids; the severance proof — the planted garbage pairs.json stays
byte-identical with no backup/lock/feed artifacts; each mode chats through
its configured lead; unknown ids and the retired `weave/demo` get the 400
contract with no bench (the next valid request is 200); a full delegate chain
answers 200; weave hop overhead p50 ≈ 11ms; an `options.set` through the
host's web API (the panel's write path) succeeds, persists into Magpie's own
plugins.json and the next request uses the new lead; the five 0.21.1 image
checks still pass. native-save-probe (isolated Magpie 0.1.7042 sandbox): save
27ms, model list auto-update
372ms, the in-flight stream finishes on the old config, the next request uses
the new one (GATE native-save PASS).

Measured for 0.22.0 (2026-12-21): engine/workflow layer `421/421` pass, plugin
layer `327/327` pass, `git diff --check` clean; the zero-dependency visual
harness (`node gateway/plugin/test/visual/run.mjs`, headless Edge over CDP
against a stub Magpie window) passes `41/41` screenshots across
light/dark/wall-light/wall-dark at 720/480/300 px plus
loading/foreign/dead-token/hot-file/no-catalog/opening states, with machine
checks for no horizontal scroll, no clipped text, the call id visible on every
card, states distinguishable without color, contrast, no layout shift, theme
applied on the control page, serif only on mode names, reduced motion, focus
order and target sizes. Real-host check (Magpie 0.1.6944 web UI in headless
Edge): the provider editor shows exactly three model chips and the themed panel;
the copy button falls back gracefully ("could not write the clipboard —
weave/fusion is selected, copy it manually") where the OS clipboard is
unavailable. Isolated Magpie 0.1.6944 smoke `19/19`: the registry is exactly
the three modes with no legacy ids; lazy migration (file untouched, no backup)
until the first CLI save, which then writes the canonical doc and a
content-hashed backup with the original bytes; hot reload after save; each mode
chats through its own migrated lead; unknown ids and the retired `weave/demo`
get the 400 contract with no bench (the next valid request is 200); a full
delegate chain (lead `fusion_delegate` → worker `fusion_submit_result` → lead
review) answers 200; weave hop overhead p50 ≈ 8–10 ms vs direct; a mid-turn CLI
save leaves the in-flight turn on the old lead and the next request uses the new
one; an identical pre/post-migration turn executes twice (session continuity);
the five 0.21.1 image checks still pass.

Measured for 0.21.1 (2026-12-21): engine/workflow layer `421/421` pass, plugin
layer `336/336` pass, `git diff --check` clean; isolated Magpie 0.1.6944 smoke
`16/16` pass (the 0.21.0 checks plus five image checks: a Responses `input_image`
string and `{url, detail}` object, a Chat `image_url` translated by Magpie, and an
Anthropic URL image all reach the Lead as URL images; a loopback URL leaves only the
placeholder text and is not forwarded). Magpie decides image support at its gateway:
`weave/<pair>` declares `image` only when its Lead (or, with image forwarding, its
Worker) is marked as taking images; otherwise Magpie answers 400. In the measurement,
a change to a member's mark reached `weave/<pair>` only after Weave refreshed its
member catalog and Magpie restarted.

Measured for 0.21.0 (2026-12-20): engine/workflow layer `415/415` pass, plugin
layer `336/336` pass, `git diff --check` clean; isolated Magpie 0.1.6925 smoke
`11/11` pass (Anthropic and native Responses JSON/SSE, multi-block upstream text
merge, tool round-trip, streaming tool call, error envelope, `weave/demo` present
and legacy `fusion/demo` absent), with `gateway_tasks` rows present and all three local telemetry tables
at 0 rows during the isolated smoke.

## Changelog

### 0.50.0 Collapsible "Update notes" bar at the top of the panel, help card expanded to 15 plain-language notes, update-check security contract pinned, and all four docs synced (2026-12-25)

- **Collapsible "Update notes" bar at the top of the panel**: the host-side
  `updates.mjs` reads public GitHub Releases metadata (one check every 6 hours;
  6h after a success / 1h after a failure) and writes
  `.generated/update.js` (`window.MAGPIE_SWARM_UPDATE`); it is shown only when a
  release newer than the installed version exists, folded by default, opens to
  show each release's version/date/plain-text notes/how to update and a GitHub
  button (`api.open` is called synchronously; a non-github.com link falls back
  to the releases page), and disappears once the installed version catches up;
  hidden while loading / on error / for a foreign provider.
- **Help card expanded to 15 plain-language notes**: the panel's Help section
  now explains the call-id derivation, combo chips, disable vs clear, latest
  run and update notes in plain words; README.md and README.en.md gain the
  "What every part of the panel means (plain words)" section (and its Chinese
  counterpart).
- **Security contract**: the update check allows only https, hostname exactly
  `api.github.com`, path exactly
  `/repos/lwj19959632901-alt/magpie-swarm/releases`, rejects userinfo and
  fragments, and additionally rejects localhost/loopback/private/reserved
  addresses; redirects are never followed (only HTTP 200 is accepted); 8s
  timeout; 512KiB response cap; the request carries no credentials and no local
  data (only the fixed public URL and a User-Agent naming the plugin version);
  a failure logs one line and silently keeps the previous snapshot.
- **Tests**: root 427 unchanged; plugin 303 → 334 (+31: `updates.test.mjs` 27
  new cases + `panel.test.mjs` 20 → 24 (+4)); visual 61 → 64 (+3: s-update 480
  light/dark + 300 expanded, UPDATE-BAR checks); `git diff --check` clean.
- **Docs sync**: README.md, README.en.md, gateway/plugin/README.md and
  gateway/UPSTREAM.md updated to the 0.50.0 spec (panel sections, update-notes
  mechanism, test numbers and update-check contract).

### 0.49.0 Verification failures carry their real reason and the producing combo into the panel receipt, the worker_failures reason is pinned to a frozen 32-value vocabulary, an all-unparseable combo list refuses as swarm_pairs_all_invalid, and the image-block passthrough rationale is pinned in comments (2026-12-25)

- **Verification failures show their real reason on the panel receipt**: the
  verification report gains a `reason` field (`buildVerificationEventReport` in
  `gateway/swarm.mjs`) — when checks fail it is the batch outcome plus the failed
  check identities (shaped like `failed: w/check-1`, at most 10, naming the
  worker/check without quoting any check summary text), and when the verifier
  batch itself fails it is the batch's machine-readable reason code (parsed off
  the failVerifierBatch summary 「verification unavailable (<reason>)」, e.g.
  `verifier_error`). A non-verified verification projects `failureReason` (capped
  at 300 chars) into the receipt, and the panel's "latest run" strip shows
  「原因 …」. The receipt still carries metadata only — never task content or
  report text; the privacy boundary is unchanged.
- **Receipts name the producing combination**: the engine is built with a
  `comboId` (the combo's derived call-id suffix), the receipt projection carries
  a `combo` field and the panel strip shows 「组合 <combo>」 — with several
  combos side by side you can tell which one produced the receipt. Snapshots
  written before 0.49.0 have no such field and stay as they were.
- **The worker_failures reason is pinned to a frozen 32-value vocabulary**: the
  new exported constant `SWARM_WORKER_REASONS` (`gateway/swarm.mjs`) freezes 32
  machine-readable values; `failWorker` (the single funnel for terminal worker
  reasons) and the three abort-path direct writes all pass through
  `normalizeWorkerReason` — a recognized value passes through, anything else
  (e.g. an unexpected thrown code) normalizes to the machine-readable catch-all
  `worker_error`, with the original detail kept in `worker.error`. The
  `worker_failures` signal never emits an ad-hoc reason; a self-reported blocked
  worker keeps the fixed `"blocked"`.
- **An all-unparseable combo list is distinct from "not configured"**:
  `loadPairs` now returns a `droppedCount`; when combo rows ARE configured but
  every row fails to parse, the refusal carries the new code
  `swarm_pairs_all_invalid` (「Swarm 已配置 N 个组合，但全部无效、无法解析。请打开
  Swarm 面板，修正各组合的 lead/worker（provider/model 全限定 id 或路由组名）后
  重试。」 — fix the existing combo rows in the panel instead of creating a first
  combo), under the same 400 + `x-should-retry: false` contract as the
  unconfigured `swarm_mode_not_configured` (each error body carries its own
  code); the unconfigured and partially-malformed error shapes are unchanged to
  the byte.
- **The image-block passthrough rationale is pinned in comments**: the security
  review conclusion — the four paths where Anthropic-shaped image blocks pass
  through unvalidated (the anthropic identity dialect in
  `gateway/plugin/index.mjs`, and the already-Anthropic passthrough branches of
  the OpenAI/Responses codecs in `gateway/client-codec.mjs` and
  `gateway/responses-codec.mjs`) do not re-validate `source.url` on purpose: the
  plugin never dereferences an image URL, its only egress is the loopback Magpie
  host, and the host's `netguard.Public` judges the resolved address at fetch
  time, so the codec's public-URL check stays an early courtesy for the
  `image_url`/`input_image` fields it rewrites, not a duplicated security
  boundary. Each path pins that reasoning in a comment; no behavior change.
- **Tests**: root 422 → 427 (+5: gateway-swarm 115 → 120); plugin 297 → 303 (+6:
  mode-contract 5 → 7, pairs 31 → 32, panel 19 → 20, receipts 8 → 10); network
  only through a fake fetch and files only in temp dirs, no real gateway; the
  panel change is receipt-strip text only (the new combo and failure-reason
  segments). See `gateway/plugin/README.md` 「测试（0.49.0）」.
- **Docs**: the plugin README's two receipt field descriptions gain `combo` /
  `failureReason`; this README gains a "Repository layout" section (the missing
  translation of the Chinese 「仓库布局」); `gateway/UPSTREAM.md` gains the
  0.49.0 note.

### 0.48.0 Magpie 0.1.7503 adaptation: /v1/models paging (1000 per page, at most 20 pages), variants follow the Lead's catalog levels, X-Magpie-Effort becomes thinking + output_config.effort on the worker/verifier/lead outbound calls, and localFolder and the risk ban flag stay undeclared on purpose (2026-12-25)

- **The model catalog follows /v1/models paging**: the catalog refresh in
  `gateway/plugin/models.mjs` reads `/v1/models` under Magpie 0.1.7503's paging
  contract — every request asks for `limit=1000`, and a `has_more: true` page is
  followed with `after_id` set to that page's `last_id` (or, without one, the last
  non-empty `data[].id`), up to 20 pages, merged into one catalog that is parsed
  once, so a catalog of more than 1000 models no longer keeps only its first page.
  A bare array or a response without `has_more: true` is still one request. A 20th
  page still marked `has_more`, or a follow-up page with empty `data` or no usable
  id, fails that refresh without writing a partial catalog (an existing `models.js`
  stays byte-identical and the usual backoff retry applies); all pages share one
  abort signal (the 8 s timeout and `close()`), and a refresh of more than one page
  logs one 「模型目录已分页拉取（N 页）」 line.
- **variants follow the Lead's catalog levels**: a catalog entry's
  `reasoning_levels` (falling back to `supported_reasoning_levels[].effort`;
  trimmed, in order, deduplicated) is carried into the snapshot as
  `reasoningLevels` when non-empty, and each combo's registered `variants` are
  built from its Lead entry's levels (e.g. `{low:{},high:{},max:{}}`). A Lead
  without levels, a missing entry or no snapshot keeps `{max:{}}`; the Worker's
  levels are never borrowed and the `AUTO_MODEL` constant is unchanged; a snapshot
  without levels stays byte-identical to the old shape.
- **X-Magpie-Effort works end to end**: the new pure function `applyMagpieEffort`
  (`gateway/client-codec.mjs`, never mutates its input) runs in
  `gateway/plugin/index.mjs` after dialect normalization and before the engine.
  The level comes from the `X-Magpie-Effort` header, then the raw body's
  `reasoning_effort`, then `reasoning.effort` (the first non-empty string, trimmed
  and lower-cased; an unknown word does not fall through to a later source).
  `minimal`/`low`/`medium`/`high`/`xhigh`/`max` become thinking on plus
  `output_config.effort` (`enabled`/`adaptive` thinking is kept, anything else
  becomes `{type:"enabled"}`; other `output_config` keys are kept);
  `none`/`off`/`disabled` turn thinking off and drop only `output_config.effort`;
  no source or an unknown level leaves the body as it is. `gateway/swarm.mjs` hands
  `output_config` to the worker, verifier and lead calls, `gateway/worker.mjs`
  passes it on to `callLlm`, and `gateway/llm.mjs` writes only
  `output_config: {effort}` on the outbound `/v1/messages` (when the effort is a
  non-empty string; other keys are not forwarded). Vendors such as GLM/DeepSeek
  that need `output_config.effort` now actually get the selected level.
- **localFolder and risk stay undeclared on purpose**: neither the `magpie` block
  of the two `package.json` files nor the provider registration object carries
  these keys, and the
  reasons are now a comment at the provider registration in
  `gateway/plugin/index.mjs` (package.json cannot hold comments): Swarm serves
  remote agents and is not local-only — `localFolder: true` would make routing
  groups skip it for remote agents and answer 403 (`local_folder`) when it is the
  only candidate — and the `risk` ban flag is meant for vendors that ban accounts,
  so Swarm does not declare it. No behavior change.
- **Docs**: all three READMEs gain the reasoning-level description (the plugin
  README gets a 「推理档位（variants 与 X-Magpie-Effort）」 subsection), the catalog
  paging wording (plugin README 「模型清单从哪来」) and the two non-declarations
  above.
- **Tests**: root 412 → 422 (+10: client-dialect 32 → 40, gateway-llm 54 → 55,
  gateway-worker-retry 9 → 10); plugin 289 → 297 (+8: models 38 → 46); network
  only through a fake fetch and files only in temp dirs, no real gateway; no panel
  visual change. See
  `gateway/plugin/README.md` 「测试（0.48.0）」.
- **Adaptation baseline**: the four contracts were pinned from Magpie 0.1.7482; every commit from 7482 through 7513 (the newest upstream tag; the newest release is 0.1.7504) was reconciled, and the plugin contract surfaces — /v1/models paging, X-Magpie-Effort and variants, the risk ban declaration and localFolder — did not change at all. The live check runs on the local 0.1.7503 install.
- **Icon polish**: the original black tile with the hub-and-six-satellites layout keeps its colors; only proportions change — spokes 2.5→3.2 with round caps, opacity 0.8→0.85, satellites r4→r5, hub r6→r7.5, ring radius 18→19. At 16px the bright-pixel share goes 4.9%→12.3% and the spoke-midpoint luminance 0.08→0.13+, so the small sizes stay legible.

### 0.47.0 Panel interaction catch-up: the catalog "Retry" gains in-flight feedback and double-click protection, the pre-save remark collapses while a save runs, combo clicks during a save answer on the status line, and the engine-init 400 points at the [swarm] host log (2026-12-25)

- **The catalog "Retry" gains in-flight feedback and double-click protection**:
  clicking 「重试」 removes the button synchronously and shows
  「正在重试读取模型清单…」; a second click during the retry starts no parallel load
  ladder; a failed retry restores the original banner with its button, a successful
  one hides the banner once the catalog lands.
- **The pre-save remark collapses while a save runs**: when the column header shows
  「应用中…」, the 「待应用」 remark pointing at 「应用」 steps back instead of
  sending the user to an action that cannot fire; the 「已保存」 remark lands as
  before.
- **Combo chips and 「＋ 新建组合」 answer on the status line while a save runs**:
  「正在保存，请稍候再切换组合。」/「正在保存，请稍候再新建组合。」instead of
  silently swallowing the click; the save receipt overwrites the hint once it lands.
- **The engine-init failure 400 fixed message now points at the [swarm] host log**:
  "请检查插件日志" becomes "请检查主机日志（[swarm] 前缀）", aligned with the 500
  wording; `x-should-retry: "false"` and the error-body redaction discipline are
  unchanged.
- **Tests**: root 412 unchanged; plugin 286 → 289 (+3: panel-modes catalog-retry
  in-flight and double-click protection, panel-write saving-remark collapse,
  panel-combos saving click feedback). See `gateway/plugin/README.md`
  「测试（0.47.0）」.

### 0.46.0 Observability and lifecycle catch-up: a finish landing on the same step that exhausts the step budget no longer parks the session as paused, the rework brief no longer raises boardCursor past the review window, the OpenAI-dialect stream cancel() propagates to the upstream, stalled sessions without pending entries return to TTL/LRU sweeping, the silent worker/verifier/store branches gain host log lines, and the board seq becomes a high-water mark with a fixed-length kind tag (2026-12-25)

- **Finish on the budget-exhausting step no longer misparks as paused**: when the same
  synchronous step that records a successful `swarm_finish` also exhausts the step
  budget, the finished session is no longer marked `pausedByStepLimit`, gets no pause
  hint appended and writes no `task/paused`; instead the gateway generates a truthful
  closing message (with the verification status and the finish summary), and the next
  turn naturally starts a fresh task. The resume-path boundaries are unchanged.
- **The rework brief no longer raises boardCursor past the review window**:
  `postBriefBoard` gains a `raiseCursor` switch — the spawn brief raises it by default
  and the rework brief explicitly does not, so @worker/@all mentions inside the review
  window are delivered again; the coordinator's brief posts stay out of the mention
  stream.
- **OpenAI-dialect stream cancel() propagates through the pump reader**: aligned with
  the Responses dialect — when the client disconnects or cancels, the cancel signal
  actually reaches the upstream instead of dying on the locked stream and burning
  tokens.
- **Stalled sessions without pending entries return to TTL/LRU sweeping**: a session
  that dies mid-turn (lead 502, host crash) with no pending bridge entries is no
  longer pinned forever by `sessionProtected` (sessions that do hold pending entries
  keep their protection).
- **Activation-path blocked transitions gain the failWorker-shaped host log**:
  `dependency_failed` / `path_overlap` blockages now log the same
  `swarm worker <name>: blocked (<reason>)` line as failWorker (`dependency_failed`
  also gains a board post); the receipt kinds are unchanged.
- **The four silent verifier batch-failure branches each log one host line**:
  `step_limit` / `incomplete` / `report_invalid` / `interrupted`.
- **Plugin README log wording corrected, plus a signal map**: the 状态在哪看 section
  now states the host log prefix is `[swarm]` (`[swarm-plugin]` is only the console
  fallback prefix when the host has no log hook), and gains a four-layer
  lead / worker / verifier / store signal map.
- **A self-reported blocked worker gets a fixed machine-readable reason**: the
  `worker_failures` reason is the fixed value `"blocked"`.
- **Degraded pass-through lead usage counted in both channels**: the turn response
  and the store `usageByRole` now agree.
- **swarm_post kind trimmed then truncated to a fixed length**:
  `MAX_BOARD_KIND_CHARS = 64`, completing the board truncation discipline.
- **The store layer's three warning lines ride the host [swarm] log**: the
  schema_version mismatch and retention-cleanup failure warnings go through the log
  the engine passes down; without a host hook the `console.warn` fallback is
  unchanged.
- **Board seq allocation becomes a high-water mark**: after a prune deletes posts,
  new posts never re-issue their seqs, so they stay visible to existing readers
  (fixes the 0.45.0 `includeStaleOpen` interaction defect).
- **Tests**: root 397 → 412 (+15: gateway-swarm 105 → 115, client-dialect 30 → 32,
  gateway-store 17 → 18, gateway-swarm-store 14 → 15, gateway-plugin-engine 17 → 18;
  the dependency_failed / path_overlap log assertions and the incomplete-verifier log
  assertion extend three existing cases); plugin 286 unchanged; no panel visual
  change. See `gateway/plugin/README.md` 「测试（0.46.0）」.

### 0.45.0 Robustness and contract catch-up: a failed engine construction closes the self-built SQLite store, override-model output budgets read the catalog live, stale open-phase tasks become prune-eligible behind an explicit opt-in, retirement drain and forced close each log one debug line, the seven panel-less workflowOptions keys are documented as hand-edited, and the two manifests' summary is mirrored with the rule written down (2026-12-25)

- **Failed construction closes a self-built store**: `gateway/plugin/engine.mjs` wraps the
  whole post-store construction (loadPrompts / createMagpieCallLlm → output-budget
  resolution → coordinator assembly) in try/catch — on a throw, only a self-built store
  (no injected `options.store`) is closed before the error is rethrown unchanged, plugging
  the per-request +1 SQLite handle leak that kept the db file undeletable; an injected
  store belongs to the caller and stays open.
- **Override-model output budgets read the catalog live**: `ensureEngine` no longer passes
  the construction-time catalog snapshot into the engine; it passes a `resolveOutputLimit`
  callback that re-reads the stat-gated snapshot per call (one statSync each) — a
  per-worker `workerModel` override's output budget follows a catalog rewrite without
  waiting for an engine rebuild, while the pair's own worker/verifier budgets still enter
  frozen through config + `engineCacheKey` (a catalog change rebuilds the engine as
  before).
- **Stale open-phase tasks become prune-eligible (explicit opt-in)**: `pruneOldTasks`
  gains `includeStaleOpen: true`, which adds the open phases (READY / PLANNING / DIRECT /
  WORKER_RUNNING / REVIEWING / REWORK) to the eligible set so a long-running host can
  clean up tasks a crash or abandonment left mid-turn; waiting phases (besides PAUSED,
  also STOPPING, NEEDS_DECISION, `WAITING_*`) stay ineligible, and the automatic sweep
  paths (prune-on-open, `maybePruneOldTasks`) pass neither flag — the default behavior is
  unchanged.
- **Retirement drain and forced close are observable**: retiring an engine while requests
  are still in flight logs one debug line 「engine <id> 已退役，等待 N 个在途请求排空后关闭」
  (only on the retirement transition — repeats while it drains do not re-log); a bounded
  drain that expires inside `dispose` with requests still active logs 「dispose: 排空等待
  <drainMs>ms 超时，强制关闭 N 个引擎」 (N = the number of still-active engines).
- **The seven panel-less workflowOptions keys documented as hand-edited**: `verifierMode`,
  `maxWorkerSteps`, `maxReverify`, `maxReworkRounds`, `maxCoordinatorSteps`,
  `workerMaxTokens` and `verifierMaxTokens` have no panel control — edit them in Magpie's
  native options JSON, and the panel's Apply preserves these known keys verbatim (known
  keys are validated/clamped, bad values are ignored with a log line, unknown keys are
  ignored); registered in four places: a note after the config table in
  `gateway/plugin/README.md`, an exception appended to the "do not hand-edit" warning,
  and one sentence at the end of step 4 in README.md and README.en.md.
- **Manifest summary mirrored with the rule written down**: the magpie block of
  `gateway/plugin/package.json` now carries the same `summary` (en/zh) as the root; the
  skeleton test pins both summaries equal (deepEqual, en/zh non-empty) and adds the
  root-side `magpie.name` "Swarm" pin; the mirror rule (name / icon / summary /
  maxConcurrency / panels.titles / options defaults identical across both files, with
  only panels.file — the package layouts differ — and packaging fields such as
  files/exports excepted) is written into the test comment and the plugin README's
  code-layout note.
- **Unwritten rules written into comments (no behavior change)**: three spots in
  `gateway/plugin/index.mjs` — the `readOptionArray` extension rule (a second option key
  must sync `readOptionsSignature`, both manifests' `magpie.options` defaults, and
  `pairs.mjs` `engineCacheKey` when it changes engine behavior), a one-liner at
  `readOptionsSignature` (a key left out never triggers a reload), and the `...was`
  override order in `config()` (name/npm/api/website yield to host-carried values;
  `models` is the one exception and must equal the enabled combos).
- **Tests**: root 395 → 397 (+2: `includeStaleOpen` open-phase eligibility and its
  combination with `includePaused`); plugin 278 → 286 (+8: construction failure closes a
  self-built store / leaves an injected one open, the retirement-drain log, the dispose
  forced-close log, the live override-model budget, the registered declaration's
  limit/maxContext/modalities wiring ×2, `provider.models()` in-place refresh);
  `mode-contract.test.mjs` unchanged in count — the two 400 cases gain
  `x-should-retry: "false"` / no `retry-after` header assertions, and the vocabulary
  guard adds 5 real-body classes (the fixed setup copy, the prompt-basename copy, and
  unreadable / non-JSON / non-object bodies, the last three across all three dialects);
  the skeleton manifest case gains the summary-mirror assertions without new cases. No
  panel visual change. See `gateway/plugin/README.md` 「测试（0.45.0）」.

### 0.44.0 Plugin observability and docs catch-up: a log line when a bare-name / routing-group Lead ref has no entry in a hit snapshot, routing-group member blind-spot warning, "bare model id" added to the config sections, panel-side reachability of bare refs documented, non-ASCII group-name slug-residue matching pinned in tests (2026-12-24)

- **Lead-ref miss logged**: when `config()` reads a present model-catalog snapshot and the
  Lead's bare name/id or routing-group ref (`group/<id>` / `auto/<model>`) has no entry in it,
  one log line quotes the ref verbatim — members are never guessed and the declared windows
  still fall back to the 200000/8192 defaults (such a miss is almost always a typo); a
  qualified `provider/model` miss stays silent (it usually just means an absent provider row),
  so periodic refreshes do not amplify the noise.
- **Docs caught up**: `gateway/plugin/README.md` — the self-loop refusal paragraph gains the
  routing-group member blind-spot warning (`/v1/models` does not expose group memberships, so
  the plugin cannot tell whether a group contains `swarm/*` (or the old `weave/*` / `fusion/*`)
  models; such a group configured as Lead/Worker/verifier loops back into this plugin and
  recurses — exclude swarm itself from any routing group you configure); the
  context/output-limit section registers the layered match for routing-group refs
  (suffix-stripped exact id, bare id/name, slug, `auto-<slug>`, display name/slug) with the
  rule that ambiguity or a miss falls back to the 200000/8192 defaults without guessing
  members and without panel signals, plus the one log signal above; the panel-entry paragraph
  documents how bare group names/model ids are reachable panel-side (the dropdown groups
  `group/<id>` / `auto/<model>` entries into a leading 「路由组」 optgroup; bare refs are not
  in the dropdown and can be entered by editing `options.pairs` or via the panel's free-text
  fallback when the model catalog is missing/empty — by design, do not report as a bug); the
  README.md / README.en.md config sections add "bare model id (e.g. `glm-5.3`)" to the
  accepted model-reference forms.
- **Tests**: root 395 unchanged; plugin 277 → 278 (+1: the Lead-miss log — bare-name and
  routing-group misses quote the ref verbatim, a qualified miss stays silent, a hit still
  advertises the catalog window, a miss still advertises the defaults); `pairs.test.mjs`'s
  existing catalogEntryFor case gains 4 assertions pinning the current semantics of non-ASCII
  group-name slug residue in bare-name matching (an ASCII residue hits via the tier-4 name
  slug, the exact display name hits tier 3, a ref whose slug evaporates misses every tier,
  and two groups sharing a residue make the tier ambiguous). No panel visual change. See
  `gateway/plugin/README.md` 「测试（0.44.0）」.

### 0.43.0 Back-end optimization: three silent board-post addressing behaviors made explicit, worker route dead surface removed, unread-mention flood marks the cut count, bare model refs stripped of suffixes before the self-loop sentinel, verifierModel resolution pinned to the sync contract, two stale comments fixed (2026-12-24)

- **Board-post addressing reports explicitly**: three previously silent `swarm_post` addressing behaviors are now explicit — ① an @name is lowercased before it enters the list, so dedup, the known-recipient check and mention delivery share one lowercase domain (`@W1` reaches worker `w1`); ② an explicit `to` that yields no usable recipient (`""`, `[]`, …) is refused as `swarm_post_invalid` — only an omitted `to` takes the documented @all default, an empty one is no longer amplified into a silent broadcast; ③ when the deduped list exceeds the cap of 32 (MAX_RECIPIENTS), the cut entries are reported as `droppedRecipients`. Recipients other than @all/@coordinator/the session's worker names come back as `unknownRecipients` (the post is still stored as addressed), and the receipt echoes the final `recipients`.
- **Worker route dead surface removed**: `gateway/worker.mjs` loses `resolveWorkerRoute` / `resolveWorkerTools` together with the `SWARM_GATEWAY_WORKER` / `SWARM_GATEWAY_WORKER_TOOLS` env protocol — a v1 single-model-era dead surface the current read path (the pair's `worker` slot and the per-worker `workerModel`) never went through; the name-collision comment block above `resolvePairWorkerTools` in `gateway/plugin/pairs.mjs` goes with it.
- **Unread-mention flood marked**: the unread-mention note caps at the latest 20 posts, and a flood appends 「另有 N 条较早提及因上限未展示，可用 swarm_read 翻页」; the `collectUnreadBoardMentions` exactly-once comment is corrected to the current semantics (the cursor advances past every scanned post, so each post is delivered at most once).
- **Bare refs stripped before the sentinel**: `selfRouteProblem` strips Magpie's `[1m]` mark and `:<effort>` suffix (in Magpie's order) from a bare magpie ref before comparing against the self-loop domain — suffixed self references such as `swarm:high`, `weave:max[1m]` and `Fusion:off` are now refused at construction (previously the construction point let them through and only the pre-outbound sentinel caught them); the comparison stays case-insensitive and real model refs are unaffected.
- **verifierModel pinned to the sync contract**: the `workflowOptions.verifierModel` resolution point explicitly refuses a thenable — resolveRoute is a sync contract at construction (unlike the awaited workerModel resolution at swarm_spawn), and a Promise would fall into `selfRouteProblem` and be misread as a shapeless route; it now throws `swarm_route_invalid`, with a message that asks for the async resolution to happen outside first.
- **Stale comment fixed**: the note above dialectError in `gateway/plugin/index.mjs` claiming the Anthropic error body carries no `code` is rewritten to the current shape — all three dialect bodies carry `code` (Anthropic `{type,message,code}`, OpenAI `{message,type,code}`, the Responses envelope likewise), only the shapes differ.
- **Docs synced**: `gateway/plugin/README.md`'s body completes the board caller reference (docs finisher's take-over, registered this round) — the shared-board bullet gains the three addressing facts (@name case normalization, explicit-empty refusal, `droppedRecipients` truncation reporting, plus `unknownRecipients` and the `recipients` echo), and the watchdog known-limit entry gains the 20-mention cap and the flood marker; three stale or dangling caller references are corrected as well — the config field table's `id` semantics now states the post-0.28.0 derived-id rule (an `id` on an options row is ignored and admission checks `workflow` only), the session-key bullet completes the four-header precedence with the four metadata keys and the OpenAI `user` field, the client-dialect bullet registers the detection precedence and the is_error prefix convention in place (its `gateway/UPSTREAM.md` pointer was dangling), and the context/output-limit section registers the `maxContext` advertisement rule; the three 0.27.0 rename records pointing at the two deleted env vars (README.md, README.en.md, gateway/UPSTREAM.md) each gain a deletion-time note; no protocol-surface change.
- **Tests**: root 388 → 395 (+7: sentinel suffix stripping, @name case normalization, explicit-empty refusal, unknown-recipient reporting, truncation count, mention-flood marker, verifierModel thenable refusal); plugin 277 unchanged; no panel visual change. See `gateway/plugin/README.md` 「测试（0.43.0）」.

### 0.42.1 Icon redesign: a hub-and-spoke swarm topology (2026-12-24)

- **Plugin icon redesigned**: the two crossing curves kept since the Fusion/Weave era (which read as an 「x」 with no clear meaning) are replaced by a hub-and-spoke glyph — the center node is the Coordinator, the six satellites are the named Workers, and the spokes are the shared board and the delegation links, matching the product shape (one Coordinator + N Workers). The dark rounded chip and single-color strokes are unchanged, and the glyph stays legible at 16px. The `assertValidIcon` skeleton check only pins the format (SVG data URI, ≤4KB, xmlns), not the content; root/plugin tests 388 / 277 and visual 61/61 are unchanged.

### 0.42.0 Full-stack optimization: caller reference completed in the three READMEs (worker_failures signal, x-swarm-verification enum, cached_tokens mutual-exclusion), swarm_read_state tool-face contract finalized (worker/coordinator prompts, description aligned with the payload), panel spec parity gains default and enum domains with commit dispatched by kind, shell-warning receipt command extraction aligned with the verifier's three-key rule, paintValue actionable error for unregistered keys, two inaccurate comment registrations fixed (2026-12-24)

- **Caller reference completed**: the bodies of README.md, README.en.md and `gateway/plugin/README.md` gain three facts — the `worker_failures` signal (a `{name, reason}` array of terminal workers that did not complete: `worker_failures` on the streaming `message_delta`, `workerFailures` on the non-streaming JSON, absent when there are none; the OpenAI/Responses dialects drop it by design), the `x-swarm-verification` enum (`verified` / `unverified` / `failed`), and the OpenAI-side `cached_tokens` mutual-exclusion rule (carried separately, never folded into `prompt_tokens` / `total_tokens` — do not add it again).
- **swarm_read_state tool-face contract finalized**: `gateway/prompts/swarm-worker.md` and `gateway/prompts/swarm-coordinator.md` each gain a `swarm_read_state` entry (re-read after context compaction or when unsure, before deciding), and the worker brief built in `gateway/swarm.mjs` says the same; `gateway/tool-face.mjs` rewords the tool description from "frozen verification checklist" to "task requirement list" to match the actual payload, with `gateway/prompts/swarm-verifier.md` aligned (the frozen checks stay authoritative in the brief text).
- **Panel spec parity: default and enum domains**: the parity test in `gateway/plugin/test/panel-parity.test.mjs` now pins an int row's `default` against the engine fallback (`normalizeSwarmOptions({})`) and an enum row's `values` against the WORKFLOW_OPTION_SPECS domain; panel.js `commit` dispatches on the spec `kind` (a model key stores the id, verifierModel keeps its follow-the-worker reset, an enum key stores the string, an int key stays numeric) — before, any non-verifierModel key hit `Number(value)` and mangled enum strings to NaN.
- **Shell-warning receipt extraction aligned**: `gateway/swarm.mjs`'s `out_of_scope_shell_warning` receipt now uses `extractShellCommand` (the same command/cmd/input three-key rule the verifier checks against), so a cmd/input-key shell call no longer leaves a null command in the evidence receipt.
- **paintValue fallback**: panel.js `paintValue` gains an else branch — a registered option key with no paint branch throws the actionable "paintValue 未登记选项键 <key>：见 panel.js 触点清单新增选项行一节" instead of a bare TypeError; the touch-point list registers the pin.
- **Inaccurate comment registrations fixed**: the touch-point list's test pins drop the misattributed "P4 wordlist in test/visual/run.mjs"; the `gateway/swarm.mjs` header comment now notes CONTRACT-0.15-WORKFLOWS.md §2 is an upstream task-book file not checked into this repository, the contract points being the list below it.
- **Tests**: root 387 → 388 (+1: the cmd-key shell-warning receipt extraction; the prompt-contract case +2 assertions, no new cases); plugin 276 → 277 (+1: paintValue refusing an unregistered key; the spec-parity case extended with default/enum, no new cases); no panel visual change. See `gateway/plugin/README.md` 「测试（0.42.0）」.

### 0.41.0 Full-stack optimization: caller reference completed in the three READMEs (unrecoverable-pause triggers, cache-usage passthrough, three response signal headers), spec-driven round-trip test for editable workflowOptions with two key-set enumeration copies removed, verifier batch failures logged and error codes passed through, verifier prompt tool face names swarm_read_state (2026-12-24)

- **Caller reference completed**: the bodies of README.md, README.en.md and `gateway/plugin/README.md` now state three facts that previously lived only in the 0.36.0 changelog — the unrecoverable-pause triggers (config change, gateway restart, session eviction, aborted turn; the Coordinator gets a deterministic hint before a fresh task starts), the cache-usage passthrough semantics (the aggregate carries `cache_read_input_tokens` / `cache_creation_input_tokens`; the Anthropic dialect passes them through when finite, the OpenAI dialect maps cache reads to `prompt_tokens_details.cached_tokens` and has no cache-creation analogue), and the three response signal headers (`x-swarm-turn: paused`, `x-swarm-verification`, `retry-after`).
- **Spec-driven round-trip**: `gateway/plugin/test/panel-write.test.mjs` gains a test driven by the panel's own OPT/MODES literals (the parity gate pins those literals against WORKFLOW_OPTION_SPECS): every editable slot is edited and the write must rewrite only its own key while the rest of the bag survives (int slots pick the range top, model slots pick a catalog model that is neither lead nor worker, an unknown kind fails loudly with a teach-me message). Two silently-staling key-set enumeration copies are gone: `liftVarLiteral` moved from panel-parity.test.mjs into fake-dom.mjs for both suites to share, and pairFor's hand-maintained engine key list now points at `WORKFLOW_OPTION_SPECS.swarm` in pairs.mjs.
- **Verifier batch failure observability**: `gateway/swarm.mjs` now logs `swarm verifier error: <message>[task tag]` when the batch outcome is an error (same shape as the worker-failure and frozen-mismatch logs, greppable by task tag), and the stable `code` of a swarmError rejection passes through into `extra.code` — the `swarm_wait` summary's `verification.code`, `stateInfo`, the `swarm_verdict` receipt's `payload.code` and the verdict board post (`code: <code>` line) are matchable by code, not just by message text.
- **Verifier prompt tool face**: `gateway/prompts/swarm-verifier.md` now names the read-only state tool `swarm_read_state` (re-read the frozen checklist after context compaction); the prompt-loader contract test pins it.
- **Tests**: root 387 unchanged (the existing verifier-LLM-failure case gains code/host-log/board-post assertions, the prompt contract +1 assertion); plugin 275 → 276 (the new round-trip test); no panel visual change (61/61 confirmed by the unified gate rerun). See `gateway/plugin/README.md` 「测试（0.41.0）」.

### 0.40.0 Full-stack optimization: verifier passed checks need verbatim frozen-command execution evidence, panel option specs pinned against WORKFLOW_OPTION_SPECS, worker_failures dialect asymmetry pinned as contract, per-item retryAfterMs assertions, README telemetry wording rewritten, UPSTREAM supersession note (2026-12-24)

- **Execution evidence**: `gateway/swarm.mjs` createVerifierBatch gains a per-batch `frozenByWorker` map and an `owner.executedFrozenCommands` set — `advanceVerifier` records every shell call whose command text equals a frozen check command; the `normalizeSubmit` closure throws `verification_check_not_executed` (naming the check id and the frozen command) for a passed check with no verbatim run, riding the worker loop's existing soft reject (an is_error tool_result plus up to two correction rounds) before the batch lands unverified — never a false verified. failed/error/skipped checks need no evidence, and evidence is scoped per batch (a manual swarm_verify re-run starts a fresh batch).
- **Option-spec parity**: `gateway/plugin/test/panel-parity.test.mjs` adds a case that lifts panel.js's OPT literal and pins every editable key's kind/min/max against `gateway/plugin/pairs.mjs` WORKFLOW_OPTION_SPECS.swarm; the touch-point comment's inaccurate registration (it claimed pairs.test.mjs held a WORKFLOW_OPTION_SPECS × MODES.options parity) is corrected — panel-parity holds the parity, pairs.test holds the spec pin.
- **Dialect asymmetry pinned as contract**: `test/gateway-client-dialect.test.mjs` and `test/gateway-responses-codec.test.mjs` each add a case that first asserts the anthropic surface does carry worker_failures, then asserts the openai/responses codecs drop it by design — guarding the public protocol face from a future well-meaning fix.
- **Per-item retryAfterMs assertions**: the Retry-After aggregation groups in `test/gateway-swarm.test.mjs` now assert each details.failures[] entry's own retryAfterMs (a diagnostic field documented since 0.36.0 that had no pin and could silently rot).
- **README telemetry wording**: five stale spots that said 「no telemetry / statistics off by default」 now state the current rule — since 0.36.0 usage and receipt statistics are written to the local SQLite (`~/.magpie-swarm/`) by default, local troubleshooting only, never networked (README.md Q&A and verification section, README.en.md Q&A, gateway/plugin/README.md data-directory and status sections).
- **UPSTREAM supersession note**: a note above the adaptation table records that `gateway/coordinator.mjs` / `gateway/advisor.mjs` / `gateway/server.mjs` were removed in 0.26.0 (semantics live in `gateway/swarm.mjs` and friends) and that provider id `weave` became `swarm` in 0.27.0; the two present-tense spots (the panel declaration title and the provider gate id) now say Swarm/swarm.
- **Tests**: root 384 → 387 (the execution-evidence case plus one dialect and one responses-codec case), plugin 274 → 275 (the option-spec parity case); visual 61/61 unchanged. The existing verifier-pass case adapts to the new evidence rule (runs npm test, then npm run lint, with t3/t4 assertions and usage counts in step). See `gateway/plugin/README.md` 「测试（0.40.0）」.

### 0.39.0 Panel front-end optimization: sentence-final punctuation on error and fallback copy with a next step on the handshake-failure banner, five wording spots registered in the touch-point list, one clash wording across remark and status cell, four dead CSS rules removed (2026-12-24)

- **Copy punctuation and handshake next step**: the 「与 Magpie 握手失败：…」 banner gains a sentence-final 。 plus a next step 「请重新打开本页。」; both copy-fallback status lines (「无法写入剪贴板，已选中 … 按 Ctrl+C（Mac 为 ⌘C）复制」 / 「无法自动复制 … 请手动选中复制」) end with 。 as well.
- **Touch-point list**: the comment registers five more user-facing wordings that name option labels — the empty-lead and bad-options notes in `noteFor`/`admissionNote`, `paintHead`'s bad-options title, the empty-state hint, the `statusLine` wordings at mousedown (「工人/验证者」 three times, 「验证者」/「并发工人」 twice) and the two help-card li about the verifier — located by greping the wording, never by line numbers (inserting into the list itself would stale them), so a new option row or state word can no longer silently miss one.
- **Clash wording unified**: the clash remarks (`noteFor` dup-shadow / dup-id) and the status-cell hints (shadow, dup-displace) all read 「会被静默丢弃，请改模型组合或清空这一行。」 — the older 「会被引擎丢弃」 and 「请换一个模型组合」 variants are gone.
- **Dead CSS**: panel.html drops four rules that could never match — `code` and `.nt code` (the panel creates no `code` element), `.nt+.nt` (each remark sits alone in its own row and cell) and `.help b` (the help list holds text plus one span).
- **Tests**: the six panel suites stay at 146 (assertion syncs only) — `panel.test.mjs` syncs the handshake-failure banner (punctuation plus next step), `panel-theme.test.mjs` the two copy-fallback status lines, `panel-write.test.mjs` the three clash assertions; visual 61/61 unchanged. See `gateway/plugin/README.md` 「测试（0.39.0）」.

### 0.38.0 Panel front-end optimization: combo-chip disabled/needs-repair state words, registered touch-point list with ROWS/OPT-derived scatters, no copy cursor or hover lift on disabled copy, .banner joins the breakpoint media queries, one context-size precision, no stray space in the apply-disabled title, 验证者 wording in the README, dead commit branch removed, parity preconditions annotated, empty-ledger and bad-row 300px visual shots (2026-12-24)

- **Chip state words**: an unselected chip carries 「· 停用」 when its combo is disabled and 「· 需修复」 when its stored row fails validation (non-boolean `enabled`, a bad `workflowOptions` container), with matching title/aria-label (「已停用」/「需修复」); the selected combo keeps its state in its 状态 cell instead. The word joins the strip signature, so a reload that only turns another combo's `workflowOptions` bad still repaints the strip.
- **Touch-point list and ROWS/OPT-derived scatters**: a comment registers every place a new option row or state word must touch (MODES/OPT/ROWS/ORDER/keyOf/dirtyCol/editable/paintValue/listSpec/commit/pairFor/slotBad/undo/isModelCell plus the test pins); `dirtyCol`/`undo` now derive from `DIRTY_SLOTS = ROWS.slice(1)` instead of a hand-kept array, and `keyOf`/`editable` read OPT membership (`hasOwnProperty`) rather than truthiness of `a`/`b`, so a new slot letter can never fall back to the raw key.
- **Disabled copy affordance**: a disabled copy-id button keeps the default cursor and its hover no longer brightens (it no longer poses as clickable).
- **Banner alignment**: `.banner` joins the 400px/600px media queries and its padding tracks the cell padding at every breakpoint, so banner text and cell text share one left edge.
- **Context precision**: `fmtCtx` strips a `.0` tail — 1_000_000 and 1_048_576 both show `1M`, ending the `1M` vs `1.0M` mix in one list.
- **Apply-disabled title**: 「应用前要先选协调者」 drops the stray space before a CJK role name (a latin role name keeps its separating space).
- **README wording**: the three remaining 「验收者」 mentions read 「验证者」, matching the panel's term.
- **Dead branch and parity note**: the `key === "mode"` branch left over from 0.26 leaves `commit()` (no slot maps to `mode` any more); the mirrored pure functions carry a comment stating the parity extraction preconditions (no `{`/`}` inside their string/regex literals, and every new mirrored function must be registered in `panel-parity.test.mjs`'s names array).
- **Visual fixtures**: the `empty` ledger and the `s-nocatalog` bad-row face each gain a 300px shot covering the ≤400px breakpoint; 59 → 61 shots.
- **Tests**: the six panel suites 143 → 146 — `panel-combos.test.mjs` adds the unselected-chip state word (text/title/aria-label, and its absence on the selected chip) and the reload-repaints-on-another-combo's-bad-options case; `panel-modes.test.mjs` adds the one-precision `fmtCtx` catalog check and syncs the apply-disabled title assertion; visual 61/61. See `gateway/plugin/README.md` 「测试（0.38.0）」.

### 0.37.0 Panel front-end optimization: long-id wrap against overflow, status-line spacing, loading-skeleton state row, usage/verifier/paused help notes, no icon on disabled copy, de-duplicated clear-confirm and receipt wording, single-combo pointer, dirty chip dot with saved-label fallback, error/duplicate/long-id visual fixtures (2026-12-24)

- **Long-id wrap**: `.banner` / `.nt` / `#status` gain `overflow-wrap:anywhere` (the clash remark, the refused dup-write banner and the copied-id status line embed up to 70-char latin ids; no more 300px blowout); new `s-longid` visual fixture (a 64-letter derived id at 300px with the remark and the status line on screen, LONGID-SCENE check).
- **Spacing**: `.hint` / `#status` carry an 8px top AND bottom margin (the status line no longer hugs the 说明 heading after every save).
- **Loading skeleton**: the locked state cell keeps its 状态 caption and a placeholder value like every other row; the dead `.stx` CSS is gone; the 当前组合 pointer hides while every cell is a placeholder and returns on unlock.
- **Help notes**: three new items — how to call after saving (pick `swarm/<lead-short>(+<worker-short>)` in the client model list, or copy the call id), what the verifier is (an independent model judging pass / rework / needs-human; pair it with a different model than the worker), and the paused-run semantics (another message in the same session resumes; a config change or a gateway restart makes a paused task unrecoverable). The 说明 list grows 5 → 8.
- **Disabled copy**: a disabled copy button renders no icon — just the greyed id and the reason in its title.
- **Copy de-duplication**: the armed status cell points at the confirm row with a short 「在下方确认。」 instead of repeating the full sentence; a single combo reads 「共 1 个组合」 without the switch pointer; the receipt folds the verdict into one 「自动检查共 N 项…」 line instead of two.
- **Chip draft state**: the selected chip shows the same accent dirty dot as cells whenever the draft differs from what is saved (including non-id fields like 停用 / 清空 / 并发数); a draft that derives no id (e.g. a hand-cleared Lead) falls back to the saved derived id with the dot instead of claiming 「未配置」.
- **Visual fixtures**: new `s-error` (a refused options.get → the alert banner, ERROR-BANNER check), `s-dup` (two combos on one derived id → chip 「· 重复」 + 需修复 + the clash remark, DUP-SCENE check) and `s-longid`; 52 → 59 shots.
- **Tests**: the six panel suites 138 → 143 — see `gateway/plugin/README.md` 「测试（0.37.0）」.

### 0.36.0 Backend optimization: verifier frozen-command warnings, missing lead tool_use id pairing, default telemetry and task short tag, worker-failure and pause/verification signals, Retry-After aggregation and error summaries, cache usage passthrough, long-text truncation and board byte paging, paused-task unrecoverable hint, defensive paths through failWorker (2026-12-24)

- **Verifier frozen-command warning**: `gateway/swarm.mjs` adds
  `extractShellCommand` (reads the first non-empty trimmed string from the
  `command` / `cmd` / `input` keys; a missing key or non-string normalizes under
  the 0.35.0 `{_raw}` convention to `JSON.stringify({_raw})`, so it can never
  match a frozen command). The tools branch of `advanceVerifier` collects the
  batch's frozen check commands (`owner.batchSpec`) and, for any shell tool call
  whose command is not in that set, records a `frozen_command_mismatch` receipt
  (`{commands, expected}`), stores the warning on `owner.pendingFrozenWarning`
  and logs it; the next `advanceVerifier` injects it through `owner.loop.note`
  (tool_result blocks stay first; the warning never reaches the client). This
  version refuses no dispatch and does not reject a submission missing a check
  id.
- **Missing lead tool_use id pairing**: `gateway/swarm.mjs` adds the
  copy-on-write `patchCoordinatorToolUseId`; when the upstream omits a `tool_use`
  id (`upstreamId === null`), the minted `toolu_swarml_` id is written back into
  the already-appended assistant transcript block so the next round's client
  `tool_result` pairs with it.
- **Default telemetry and task short tag**: `ensureEngine` in
  `gateway/plugin/index.mjs` passes `telemetry: true` by default (the
  `engineOptions` spread can still override it); `gateway/swarm.mjs` adds
  `taskTag` (empty string when `session.taskId` is null), used by `respondError`
  (lead errors and waiting 400s) and the failWorker / coordinator LLM error /
  lead failover / degraded / verifier mismatch / incomplete logs so client
  errors and host logs share one `[short]` format; the internal-error message in
  `gateway/plugin/engine.mjs` appends `（code: <code>，详见主机日志 [swarm] 前缀）`
  when the error carries a `code`, and only the log hint without `undefined`
  when it has none (engine catch path only).
- **Worker-failure and pause/verification signals**: `gateway/swarm.mjs`
  aggregates non-completed terminal workers as `{name, reason}` and
  `writeResponse` forwards `workerFailures`; `gateway/session-bridge.mjs` adds
  `worker_failures` to the streaming `message_delta` and `workerFailures` to the
  non-stream JSON body, present only when there are failures, with event names
  and order unchanged; `finishSwarm` stores `session.lastVerification` and each
  turn clears it at start; `gateway/plugin/engine.mjs` adds the response headers
  `x-swarm-turn: paused` (`pausedByStepLimit`) and `x-swarm-verification` (finish
  turn only) uniformly; `describeLeadFailure` adds `retryAfterMs` and records it
  on each `details.failures` item, and `callCoordinatorStep` rebuilds
  `retry-after` from the smallest positive `retryAfterMs` across failed routes
  only when the last error has no retry header of its own (seconds, rounded up).
- **Worker failure summary and wait seconds**: `gateway/swarm.mjs` joins
  `details.retryAfterMs` (rounded-up seconds) and `leadErrorSummary(body)` into
  the error as `message + （Retry-After Ns）+ ：body summary` without repeating
  the HTTP status; the reason enum and the `failWorker` receipt key set
  (error/name/reason/state/truncated) are unchanged.
- **Cache usage passthrough**: `gateway/session-bridge.mjs` conditionally passes
  `cache_read_input_tokens` / `cache_creation_input_tokens` through (only when
  finite) in the non-stream usage and streaming `message_start` (`message_delta`
  still carries only `output_tokens`), and `createStreamWriter` fills them the
  same way in begin/finish `message_start` and non-stream finish; `openAiUsage`
  in `gateway/client-codec.mjs` maps `cache_read_input_tokens` to
  `prompt_tokens_details.cached_tokens` conditionally (omitted when absent;
  `cache_creation` is not mapped), and the OpenAI stream captures
  `cache_read_input_tokens` from `message_start` and carries
  `prompt_tokens_details` on the final chunk usage when present.
- **Long-text truncation and board byte paging**: verifier `findings` in
  `gateway/swarm.mjs` truncate with the `…（已截断）` marker (cap 2000) instead of
  being rejected; `composeWorkerBrief` truncates rework feedback to 4000
  (covering both the coordinator `reworkFeedback` and verifier
  `composeFixFeedback` channels); `handleBoardRead` pages by 64KiB bytes and
  keeps `latestSeq` at the last returned post's seq so callers can continue;
  `buildWaitSummary` truncates `report.summary` to 4000; `gateway/worker.mjs`
  caps each `unresolved` item at 500 chars (idempotent truncation).
- **Unrecoverable paused-task hint**: `gateway/swarm.mjs` adds
  `previousPausedTaskId` (via `store.taskForSession` + `loadState().phase ===
  "PAUSED"`, best-effort try/catch); before `startTask`, a new turn appends the
  reason-neutral hint 「上次暂停的任务已不可恢复（配置变更、网关重启或会话已回收），已另起新任务。」
  through the shared `appendCoordinatorHint` (the orphan hint now shares it
  too); `STEP_LIMIT_TEXT` and `gateway/shared.mjs` are untouched.
- **Defensive scheduler paths through failWorker**: `gateway/swarm.mjs` routes
  `queued → blocked(dependency_failed)` and `running → failed(scheduler_stuck)`
  through `failWorker` (final state/reason unchanged), and the incomplete branch
  through `failWorker(state: "needs_human")` keeping `lastText` / `truncated`
  and the 300-char log summary while dropping a redundant conjunction; both
  defensive paths and incomplete workers leave a `swarm_worker_failed` receipt
  and a `worker_failed` board post.
- **Tests**: the engine layer adds 18 cases and the plugin layer 1 (19 total) —
  `test/gateway-swarm.test.mjs` (+13: a non-frozen command records
  `frozen_command_mismatch` and notes the next verifier step; an exact frozen
  command yields no warning and no receipt; a missing / non-string command
  normalizes to `{_raw}` and takes the mismatch path; a lead tool_use missing an
  upstream id mints `toolu_swarml_` and patches the transcript so the next round
  pairs; the task short tag matches across client errors and host logs and is
  omitted without a taskId; the smallest positive `retryAfterMs` rebuilds
  `retry-after` while a retry header on the last error wins; a worker failure
  joins the body summary and Retry-After seconds without new receipt keys;
  oversized findings truncate with the marker and the rework brief stays
  bounded; oversized coordinator `reworkFeedback` truncates; board reads page by
  bytes and continue from `latestSeq`, and the wait summary bounds report text;
  aborting a paused task and starting fresh injects the unrecoverable hint once
  while a resumable turn gets none; a COMPLETED task and a brand-new session get
  no hint; defensive `queued` / `waiting_tool` paths go through `failWorker`
  with receipts and board posts; the existing incomplete case asserts the
  `worker_failed` board post and four exact lead-error assertions include the
  task short tag); `test/gateway-plugin-engine.test.mjs` (+2: an internal error
  with a `code` names it plus the host-log pointer and a missing code omits it
  without `undefined`; `x-swarm-turn=paused` and `x-swarm-verification` headers
  with `worker_failures` on the streaming `message_delta` and `workerFailures`
  on the non-stream body); `test/gateway-session-bridge.test.mjs` (+2:
  `writeAssistantStream` puts worker failures on `message_delta` / the non-stream
  body only when there are failures; `writeAssistantStream` and
  `createStreamWriter` pass cache usage fields through only when finite);
  `test/gateway-client-dialect.test.mjs` (+1: `openAiCompletionBody` /
  `openAiStreamFromAnthropic` map `cache_read_input_tokens` to
  `prompt_tokens_details.cached_tokens`); plugin-layer
  `gateway/plugin/test/workflow.test.mjs` (+1: `ensureEngine` passes
  `telemetry: true` by default and `engineOptions` can still override it). See
  `gateway/plugin/README.md` 「测试（0.36.0）」.

### 0.35.0 Backend optimization: abort and session isolation, path-gate root and drive-relative refusal, whole-package stream and tool-input normalization, wider verification scope and stricter validation, label sanitization and error redaction, cache and session reclamation (2026-12-24)

- **Abort and session isolation**: `createSessionTurnQueue` in `gateway/shared.mjs`
  calls `args.onStarted?.()` after the `signal` check and right before `runTurn`;
  `gateway/plugin/engine.mjs` adds `turnStarted`, passes `onStarted` through
  `handleTurn`, and `abortTurn` calls `coordinator.abortSession` only when
  `turnStarted && !settled`; a request aborted while queued or pre-aborted
  returns 499 without aborting an in-flight turn or clearing a resumable
  `pausedByStepLimit` pause (the pre-aborted branch only returns 499).
- **Path-gate root and drive-relative refusal**: `normalizePath` in
  `gateway/path-gate.mjs` refuses drive-relative paths and a bare drive
  (`C:foo`, `C:` → `null`), widens the relative first-segment drive-prefix test
  to `/^[A-Za-z]:/` so normalization stays idempotent, and a new `isRootPath`
  makes `isPathAllowed` skip `/` and `C:/` roots; `swarm_spawn` in
  `gateway/swarm.mjs` adds a `rootPath` branch (in the `invalidPath` style)
  refusing filesystem roots / whole drives (`/`, `C:/`) as `allowedPaths`, while
  a lone `.` is still accepted; the `allowedPaths` description follows.
- **Whole-package stream aggregation and tool-input normalization**: `finish()`
  in `gateway/llm.mjs` builds `built` first and uses it only when
  `blocks.size > 0`, otherwise keeps the `message.content` array, so a
  whole-package `message` event (an `event: message` frame or a bare
  `data.type=message` line) is not overwritten by empty blocks; new
  `normalizeToolUseBlock`, `finalizeBlock` and `aggregateResult` normalize a
  non-object `tool_use.input` to `{_raw}`, replace `message.content` only when
  `Array.isArray(message.content)`, and keep `degraded` based on the original
  content.
- **Write-tool aliases**: `gateway/tool-face.mjs` adds a third anchored exact
  write-tool pattern (`move_file` / `rename_file` / `copy_file` / `copy` /
  `replace_*` / `multi_edit` / `notebook_edit` / `create_directory` /
  `delete_directory` and friends), while near-misses such as `my_move_file` /
  `move_file_v2` are not misread.
- **Verification scope and stricter spawn validation**: `gateway/swarm.mjs`
  explicitly rejects a non-array `requirements` and validates every entry is a
  non-empty string (closing `[null]` / blank entries silently becoming empty);
  `getVerificationCandidates`, `handleSwarmVerify`,
  `buildVerificationEventReport` and `finishSwarm`'s `verified` count drop the
  `implement` restriction (any completed worker with frozen checks enters
  verification and the stats), with the `swarm_verify` description, error
  wording and comments updated.
- **Client-label sanitization and error redaction**: `gateway/client-codec.mjs`
  adds `normalizeClientLabel` (strip control characters and line breaks, collapse
  whitespace, Unicode letter/digit whitelist, truncate to 64 characters, empty
  falls back); both `clientLabelFor` and `runTurnInner` in `gateway/swarm.mjs`
  call it, and the default fallback 「客户端」 is returned directly;
  `coordinatorSystemBase` keeps its original sentence and appends an
  untrusted-label disclaimer. A multi-route lead failure decides not-found via
  `failures.some(f.notFound)` and emits fixed wording (no concatenated
  summaries), keeping `notFound` on each failure record; the setup `catch` in
  `gateway/plugin/index.mjs` echoes `err.message` only for `prompt_unreadable` /
  `prompt_empty` and answers every other failure with fixed 400 wording plus
  `x-should-retry:false`.
- **Lead tool_use id collisions**: `gateway/swarm.mjs` checks the untrimmed
  `upstreamId` for emptiness first when handling external lead `tool_use`, mints
  a `toolu_swarml_` id when `bridge.has` reports a collision or the id is
  missing, and restores the upstream id through `workerToolUseId` on collision;
  the collision-free path is unchanged.
- **Session and cache reclamation**: `sessionProtected` in `gateway/swarm.mjs`
  lets a `pausedByStepLimit` session (queued workers do not block) be swept by
  TTL/LRU, and `evictSession` calls `store.forgetState?.(taskId)` in a guarded
  try; `gateway/store.mjs` trims `stateCache` on reads, writes and hits to keep
  the LRU cap (default 256, `stateCacheMax` normalized), reuses the same cached
  object on hits, and exposes `stateCacheSize()` / `forgetState(taskId)`;
  `createTask` (after the transaction and `rememberState`) opportunistically
  calls `pruneOldTasks` at most once per `pruneIntervalMs` (default 1 hour;
  `lastPruneAtMs` initialized from `now()` at open) using
  `resolveRetentionDays({days,env})`, with no background timer.
- **Step counting dedup**: `makeWorkerLoop` in `gateway/swarm.mjs` resets
  `worker.lastCountedStep = 0` for a new loop and `onCall` deduplicates by
  `Number.isFinite(call.step)` and `lastCountedStep`, so a transport retry is not
  counted twice and a rework loop keeps accumulating.
- **SSE bytes and chunks**: `createSseSink.write` in `gateway/plugin/engine.mjs`
  encodes `text` first and counts `bytes.length`; `activate()` clears `chunks`
  for a non-`jsonError` stream (no double-held full body) while keeping the
  `jsonError` body for `text()`.
- **Tests**: the engine layer adds 23 cases and the plugin layer 2 (25 total) —
  `test/gateway-plugin-engine.test.mjs` (+2: a queued abort returns 499 while the
  running turn finishes, `abortSession` is never called and `session.aborted`
  stays null; a pre-aborted request on a `pausedByStepLimit` session returns 499
  and keeps `pausedByStepLimit` true; the existing in-flight abort case stays
  green); `test/gateway-path-gate.test.mjs` (existing case expanded:
  drive-relative / bare-drive refusal, relative drive-like segment idempotence
  and root refusal in `isPathAllowed`); `test/gateway-properties.test.mjs` (+1:
  drive-relative refusal and idempotent relative drive-like segments);
  `test/gateway-swarm.test.mjs` (+10: `swarm_spawn` refuses `['/']`, `['C:/']`,
  `['C:']`, `['C:foo']` while a lone `['.']` is accepted; malformed
  `requirements` refused; with `verifierMode:off` implement/text/explore all land
  `unverified` and finish reports `unverified`; a text worker passes automatic
  verification; implement verified + text unverified makes finish `unverified`;
  mixed 404+500 lead routes use fixed wording and never match the local
  ModelUnserved regex; lead tool_use id collision across sessions' pending
  entries and inside one response both mint `toolu_swarml_` ids and restore the
  upstream ids; a transport retry reports steps=1 and a rework round accumulates
  steps=2; a `pausedByStepLimit` session with a queued worker is evicted past TTL
  and the queued worker cancelled); `test/gateway-llm.test.mjs` (+4: an
  `event: message` whole-package frame and a bare `data.type=message` frame both
  keep the answer in `result.text` and `result.message.content[0].text`;
  buffered and streamed `{_raw}` normalization agrees across
  content/toolUses/message.content; a non-array `message.content` is preserved
  and not reported degraded); `test/gateway-tool-face-alias.test.mjs` (+1: write
  aliases and near-miss negatives); `test/gateway-client-dialect.test.mjs` (+2:
  `normalizeClientLabel` sanitization/truncation/whitelist/fallback and CJK
  preservation; an engine-level direct `clientLabel` with a newline is sanitized
  and the prompt carries the disclaimer); `test/gateway-store.test.mjs` (+3:
  `stateCache` bounds on read/write, hit reuse and `forgetState`; default 256
  cap; `createTask` prunes once per `pruneIntervalMs` — prunes past 1 hour, not
  at 10 minutes, disabled by env `SWARM_RETENTION_DAYS=0`); plugin-layer
  `gateway/plugin/test/io-sse-sink.test.mjs` (+1 and strengthened existing
  assertions: `chunks.length===0` after `activate()`; a `jsonError` stream keeps
  `text()` after activate and counts UTF-8 bytes once) and
  `gateway/plugin/test/mode-contract.test.mjs` (+1: a non-prompt setup failure is
  a fixed 400 in every dialect and never echoes host paths, database file names
  or raw errors). See `gateway/plugin/README.md` 「测试（0.35.0）」.

### 0.34.0 Panel front-end optimization: exact duplicate-row locating and visible hints, prototype-key safety, conflict-first banner and reload frame, id-change remarks, clear and focus cleanup (2026-12-24)

- **Duplicate-row locating and visible hints**: when `panel.js` locates duplicate
  derived-id rows, `rank` counts only rows with `r0 < selIdx`, the same
  derived id and `sameValue(combos[r0], row)`, so an earlier same-id
  different-content row no longer makes an edit write to the wrong row; when no
  twin matches the fresh snapshot, `matches` is empty and the write is
  refused (conflict hint). New `slotVerdict` (reusing `pairFor` +
  `dupVerdict`), `shadowAt`, `dupOrdinal`, `slotClash` and
  `rowServed`: a duplicate row shadowed by an earlier row shows 需修复,
  `paintStatus` explains which earlier combo holds the id (that row is online
  and serving, or stopped and not serving) or which later combo a save would
  silently drop; `stateWord(mode, s)` applies the clash verdict (停用 takes
  priority); `paintCombos` marks duplicate chips 「· 重复」 with an
  `aria-label` / `title` naming the earlier duplicate row (dirty drafts and
  pending new chips that collide are marked too), and both marks and the draft
  clash join the signature.
- **Id-change and clear remarks**: `noteAfter` branches on a changed derived
  id — new online and old offline report 「调用 id 已变更」 naming both ids, only
  new online reports 刚注册, only old offline (model change plus 停用) reports
  已移除 and says the new combo will not register, neither online reports
  nothing; `mergeNote(old, next, idChanged)` drops an earlier remark when the
  id changes; otherwise `rowServed(pairs/next, locatedRow/written)` drives the
  was-served / will-serve branches, keeping the duplicate-clear and
  disabled-yield 刚注册 wording. `commit('st', '清空')` checks
  `admittedOthers() === 0` after `!saved.lead` and before arming: clearing
  the last combo is refused in the status line and never enters the
  confirmation state; `paintArm` drops the dead `last` branch and
  distinguishes four texts by `servedBefore` / `stillServed` (still served
  by another row / another row takes over after removal and re-registers / call
  id unregisters / call id stays unregistered), with `servedBefore` in the
  `setBox` signature.
- **Bad-row repair and wording**: `invalidCol` adds `bad-workflow` (allowed
  only after an explicit state reselect, `stTouched`); the admission remark
  gains a `bad-workflow` branch (with 「按 swarm 规范保存」), `workflowNote`
  uses user-facing language, and `paintHead` gets its title;
  `commit('lead')` no longer clears `storedBad.worker`, so changing the lead
  does not repair an empty worker — pick a concrete worker and reselect
  「〃 跟随」 or click the 「确认跟随」 button in the remark (`paintNote` renders it
  when `act === 'confirm-follow'`, includes `act` in the signature, and
  routes the click to `commit(worker, '')`); `copyId`'s `draftBad` adds
  a `dirtyCol` condition so a stored bad row keeps its 「引擎不会接纳」 copy
  hint; remark wording names the fields 「状态（enabled）」 / 「工人（worker）」 /
  「工作流（workflow）」 / 「工作流选项（workflowOptions）」 and spells out the two
  steps.
- **Prototype-key safety and apply tail**: `BY`, `catOpt` and `byProv` are
  all `Object.create(null)` (including the `loadCatalog` reset), so a bare
  routing-group or catalog provider name like `toString` / `constructor` no
  longer hits `Object.prototype`; the post-write tail of `apply` is wrapped
  in `try/catch`, which clears `phase` and any stale conflict, sets the
  status line to 「已保存，但界面刷新失败，请重新加载。」 and best-effort repaints
  instead of sticking on 应用中…; the `!written` branch moves `loadSel` before
  `noteAfter`.
- **Conflict first and reload frame**: `paintBanner` moves the
  `!lock && conflict` branch ahead of `NO_CAT`, so a refused write outranks
  the no-catalog hint; while locked, `paint()` clears the remark and hides its
  row, and the call-id cell shows the placeholder `swarm/…`, `idCls=[]` and
  no 已复制, so the conflict reload frame does not leak the old draft.
- **Focus cleanup**: a new `focusLost(n)` helper treats `body`, a disabled or
  hidden node, a hidden ancestor or a detached node as lost focus; `paint`'s
  `data-fk` restore (falling back to `hd-swarm` when the target is gone),
  `apply`, `undo`, `confirmClear` and `cancelClear` all use it;
  `addCombo` focuses the pending chip after painting (`paintCombos` adds
  `data-fk="combo-pending"`).
- **Tests**: the plugin layer adds 20 cases — `panel-write.test.mjs` 12 (a same-id
  different-content row ahead does not skew duplicate locating; no twin in the
  fresh snapshot refuses the write; a concurrent edit to the middle twin is kept
  when the last twin is edited; `toString` / `constructor` bare routing-group
  names save cleanly and finish their tail; catalog providers named `toString` /
  `constructor` build optgroups; a throwing `setTimeout` tail clears a stale
  conflict, sets the status line to 「已保存，但界面刷新失败，请重新加载。」 and
  never sticks on 应用中…; a dropped duplicate shows 需修复 with a shadow hint and
  a unique model turns the draft online with 刚注册; a stopped row still shadows
  an enabled duplicate; clearing an unserved stopped row says 调用 id 保持未注册;
  an unrelated edit cannot normalize a stored `workflow:42`, changing the lead
  does not repair an empty `worker`, and 确认跟随 repairs it; undo /
  confirm-clear / cancel-clear return focus to the column head), plus updated
  existing cases (clearing the last combo is now refused at the list step,
  the empty-worker case repairs via 确认跟随, and displacement / clear-yield cases
  add 需修复 state-cell assertions); `panel-modes.test.mjs` 5 (model change
  plus 停用 reports the old id removed; a model edit while stopped drops the stale
  已停用 must; editing the first duplicate reports only the new id registered; a
  later id change replaces a pending 刚注册 must; conflict outranks the no-catalog
  hint, the reload frame hides the old draft, and the no-catalog hint returns
  afterwards), with the existing model-edit remark case updated to a changed
  derived id being a must naming both ids while a same-id edit stays a should;
  `panel-combos.test.mjs` 2 (duplicate chips are marked 重复 with a
  title naming the earlier row and the mark follows the draft; 新建组合 focuses
  the pending chip and a strip rebuild returns focus to the new chip),
  `panel-parity.test.mjs` 1 (a 16-case `keptRows` / `servedIds` matrix against
  `sanitizePairs` + `strictSwarmFilter` + `servedPairs` covering enabled /
  disabled duplicates, bad rows, non-string `workflow`, non-object / self-loop
  `workflowOptions`, non-boolean `enabled`, null / string / array rows and
  blank duplicates); existing `panel-theme.test.mjs` copy cases add state-cell
  需修复 and shadow-hint assertions; visual adds `s-last` (last-clear drive,
  `LAST-REFUSED`), `s-arm` / `s-cleared` use a two-combo fixture, and the
  confirm-clear drive checks `CLEAR-STAGED`. See `gateway/plugin/README.md`
  「测试（0.34.0）」.

### 0.33.0 Panel front-end optimization: visible stored bad rows and explicit repair, duplicate-id displacement refusal, empty catalog and copy hints, focus-ring fallback (2026-12-24)

- **Stored bad rows are never silently rewritten**: `slotFromPair` / `badOfPair`
  keep a non-boolean `enabled` raw (`undefined` / `null` read as online), mark a
  non-string `workflow` and a non-plain-object (array etc.) `workflowOptions` as
  bad, and the state cell gains 「需修复」; `pairFor` writes `enabled: false` only
  when `enabled === false`, and `registered` plus the state cell share the same
  predicate. Explicit repair paths: an empty-`worker` row shows a bad cell and
  disables the follow option; picking a concrete worker, reselecting follow, or
  changing the lead clears the bad flag; touching verifier or max workers clears
  the `workflowOptions` bad flag; choosing 在线 / 停用 clears the `enabled` bad
  flag and marks a bad `workflow` row dirty with the remark 「点应用会按 swarm
  规范保存」; after a successful apply the draft is rebuilt from the written row
  so `storedBad` is cleared, and `admits(written)` guards the write first.
  Admission remarks add `bad-options` / `bad-worker` / `bad-enabled` /
  `dup-displace` and a generic must fallback.
- **Default workflow omitted**: `pairFor` adds `DEFAULT_WORKFLOW='swarm'` and
  writes `workflow` only when `mode !== 'swarm'`; the written row passes
  `validatePair` and `sanitizePairs` + `strictSwarmFilter` as exactly one served
  combo and reopens in the panel; the `pairFor` comment lists
  `workerMaxTokens` / `verifierMaxTokens`.
- **Pending clear arm cleared on apply**: `apply` clears `draft.clearArm` after
  the guard and before cloning, and sets `after.clearArm=false` after cloning;
  arming 清空, changing max workers and applying writes once with two rows (the
  edited row and the untouched second row), no confirm button, the arm row
  hidden, and the state cell online.
- **Empty catalog and reload refresh**: the `loadCatalog` success branch resets
  `catGroups` / `catOpt` / `listKind` / `marked`; an empty catalog sets
  `NO_CAT=true`, `NO_CAT_REASON='empty'` and stops the retry ladder; `usesTyper`
  falls back to manual entry on `NO_CAT || CAT.length === 0`; the banner
  distinguishes an empty catalog from a missing one and keeps 重试;
  `retryCatalog` clears `NO_CAT` only when the catalog is non-empty and records
  `missing` on failure. Reloading after a conflict picks up a new catalog and
  rebuilds the model dropdown options.
- **Duplicate ids and displacement**: new `keptRows` / `servedIds` (disabled
  rows still occupy their id, first wins) and `dupVerdict` (compares kept rows
  before / after by row reference); `invalidCol` and `apply` share the rule,
  distinguish `dup-id` from `dup-displace`, and give each its remark / title /
  banner (both banners include 「重新加载（会放弃草稿）」); clearing a duplicate
  uses `servedIds(next)` to say whether the first-saved row hands the id to
  another row or the duplicate row is still served by another row, keeps the
  disabled wording, and handles clearing a disabled first row so a later
  enabled row registers (刚注册).
- **State hints and copy titles**: `paintStatus` puts the reason first and
  distinguishes a pending clear, a stored bad row (「这一行引擎不接纳」) and an
  unsaved new combo; the early-return branch signature includes the hint and
  renders `.pv`, and the `aria-label` carries the reason; the state option
  `kindKey` includes the `off` flag so options rebuild after save; the clear
  refusal status line distinguishes `savedRow`. The call-id title covers
  loading / load error / no lead / no derivable id, with `copyTitle` in the
  `setBox` signature; liveness uses `keptRows` / `servedIds` and the
  `invalidCol` priority (`liveReason`), and copy warnings distinguish
  engine-refused / unsaved / draft-not-usable / disabled, keeping the
  disabled-row wording; `copyId` keeps the empty-lead guard first and then
  refuses an underivable id.
- **Empty call id**: `invalidCol` distinguishes `empty-id` from `long-id`; a
  hand-typed non-ASCII short name (e.g. 「模型/中文」) with no catalog reports
  派生不出调用 id in the remark and title instead of claiming it exceeds 64
  characters; `canCopy` requires a non-empty `comboOf`, and both the panel and
  `pairs.mjs` derive an empty id for a non-ASCII short name.
- **Focus-ring rules split**: `panel.html` splits `:has(>.roam:focus-visible)`
  and `.focused` into four independent rules; `setBox` preserves `.focused`,
  and `paint` re-reads `document.activeElement === roam` after the armed block
  to add the class, so the ring survives a `change` repaint while pointer
  arming does not add `.focused`.
- **Tests**: the plugin layer adds 27 cases — `panel-write.test.mjs` 14
  (non-boolean `enabled` / non-string `workflow` / malformed `workflowOptions` /
  empty `worker` / self-loop show 需修复 and block unrelated edits; null / blank
  `workflow` and null `workflowOptions` stay valid defaults; the omitted default
  workflow passes `validatePair` and `strictSwarmFilter`; apply clears the clear
  arm; duplicate-id edit, `[A4,A3,B2]` and `[bad row, A]` displacement refusals,
  duplicate clear takeover, disabled-duplicate takeover and fresh-snapshot
  displacement), `panel-theme.test.mjs` 7 (copy warnings for engine-refused /
  unsaved / draft-not-usable / disabled duplicate / non-ASCII underivable id,
  and silent copy when another row serves the id — duplicate or broken stored
  row), `panel-modes.test.mjs` 5 (saved new combo clear enabled with a confirm
  button; stored bad row hint with clear disabled; empty catalog manual entry →
  apply → retry restores the dropdown without the retry ladder; conflict reload
  picks up a new model option; non-ASCII short name reports 派生不出调用 id
  instead of over 64 characters), plus existing unsaved-clear and focus tests
  extended with the state hint and `.focused` assertions, and the existing
  panel-theme focus-ring test now asserts `:has(>.roam:focus-visible)` and
  `.focused` are separate rules and no `:has(` selector list carries `.focused`; `panel-parity.test.mjs` 1 (a non-ASCII short name
  derives an empty id on both sides); `panel.test.mjs` adds loading / error
  copy-title assertions, existing expectations in `panel-combos` / `panel.test`
  / `panel-write` are updated for the omitted default workflow, and visual `P4`
  accepts the state word 「需修复」. See `gateway/plugin/README.md` 「测试（0.33.0）」.

### 0.32.0 Backend optimization: parallel-write path exclusion, lead error mapping, visible worker failures, event sourcing and resumable step-limit pauses (2026-12-24)

- **Parallel write-path exclusion**: a shared `findAllowedPathsOverlap` helper
  (`gateway/path-gate.mjs`) replaces the duplicated nested loops; `spawnWorkers`'
  rework branch compares an implement worker's `allowedPaths` with every
  non-terminal implement worker and sibling rework plans after the
  `reworkRounds` check, rejecting the whole batch atomically without consuming
  rework rounds; `activateQueuedWorkers` gates queued implement workers against
  `running/waiting_tool` implement workers after dependency checks and before
  `prepareWorker` (`state='blocked'`, `reason='path_overlap'`, `loop=null`,
  `swarm_worker_blocked` receipt, coordinator board post naming the conflicting
  worker and `a ↔ b`); `advanceVerifier` keeps fix requeues as `queued` and lets
  the next wave's `activateQueuedWorkers` enforce the gate.
- **Lead terminal error mapping**: `gateway/llm.mjs` exports
  `errorTypeForStatus(status)` (400/401/403/404/429/529 mapping; 499/503 stay
  `api_error`); `gateway/swarm.mjs` keeps the `Swarm coordinator 调用失败：`
  prefix, uses a single-route message (`lead 模型 <route> 调用失败（HTTP
  <status>）：<summary>`) or a multi-route message (`全部 lead 路由已试尽（…）`),
  extracts a ≤300-char summary from JSON `error.message`/`error`/`message` or
  whitespace-flattened text, strips duplicated route prefixes; lead 404 or
  bodies matching `model not found/served`, `not_found_error` or `未服务` are
  rewritten to 400 + `invalid_request_error` + `x-should-retry:false` so outer
  Magpie does not bench the whole swarm account; `gateway/plugin/index.mjs`
  `jsonError`/`dialectError` accept `type` and default to the status mapping.
- **Visible worker failures**: a shared `failWorker` writes the worker fields
  then best-effort log, `swarm_worker_failed` receipt and a `kind:'worker_failed'`
  coordinator board post (never throws), covering step limit, upstream errors,
  step exceptions, path gate, report_invalid, tool_result_missing and
  worker_loop_missing; `swarm_wait` and `swarm_read_state` share `workerSummary`
  and expose `error` (≤300 chars) plus `reasonText` (readable reason, unknown
  codes fall back to the raw code) while machine `reason` codes stay unchanged;
  `READ_STATE_TOOL_DEF` description updated.
- **Event sourcing and frozen requirements**: best-effort
  `appendTaskEvent`/`taskState`/`recordWorkOrderBestEffort`; spawn writes
  `work-order/prepared` (new `wo_` id, revision, batch allowedPaths union,
  workers, full requirements) and `recordWorkOrder`, plus one
  `work-order/reworked` when the batch contains reworks; worker reports write
  `report/submitted`; verification writes `verification/completed` (top-level
  `checks` rebuilt from every implement worker's latest verification, `workers`
  kept) and one `work-order/reworked` when any verdict is fix; `swarm_finish`
  writes only `task/completed` without a work order, otherwise closes a missing
  report then writes `review/completed(accept)` and `task/completed`; panel
  receipts' checks/review/reworkRounds are no longer empty (even with
  telemetry:false).
- **Resumable step-limit pause**: pausing on `maxCoordinatorSteps` sets
  `pausedByStepLimit` and appends "start a new session for a new task" to the
  hint; the next non-empty user message on the same session keeps
  workers/verifier/requirements/board/transcript, resets `coordinatorSteps`,
  merges the new text copy-on-write into the last user message, writes
  `task/resumed` when the task phase is `PAUSED`, then continues the same task;
  finished/aborted/orphan/empty-text/new-session still reset; resuming relies on
  the in-memory session (after `sessionTtlMs`, default 30 minutes, idle eviction
  or a gateway restart a new task starts).
- **Tool-face and path-gate blind spots**: `write_to_file` and `run_terminal_cmd`
  (and their `mcp__<server>__` wrappers) classify as write/shell tools, while
  `my_write_to_file`/`write_to_file_v2` do not; `gateway/path-gate.mjs` adds
  `isPathLikeKey`/`schemaPathKeys`/`uncoveredPathKeys`, deriving extra path keys
  per tool from `input_schema.properties` (`extractWritePaths` accepts a third
  `extraKeys` argument), and `worker.toolPathKeys` is kept per tool and wired
  into the warning and violation loops; mixed known + uncovered path-like keys
  also record `unguarded_write_warning`; README fixes the path-gate description
  (consecutive violations fuse the worker, implement `allowedPaths` is required
  non-empty, the task itself never pauses).
- **Per-role output budgets**: `gateway/plugin/pairs.mjs` adds
  `resolveModelOutputLimit`/`resolveRoleOutputBudgets`,
  `WORKFLOW_OPTION_SPECS.swarm` gains `workerMaxTokens`/`verifierMaxTokens`
  (clamp 256–65536), `engineCacheKey` accepts optional `budgets`;
  `ensureEngine`/`retireReplacedEngines` share the catalog snapshot budgets;
  `gateway/swarm.mjs` resolves each role as `min(workflowOptions knob, catalog
  window)` with `config.maxTokens` as a hard cap, and a `workerModel` override
  uses the override model's window; README/README.en/plugin README document the
  options table and the per-step `max_tokens` semantics (client `max_tokens`
  caps each lead step; a turn runs up to `maxCoordinatorSteps` steps).
- **Usage totals**: `session.activeEmit` lets worker/verifier `onCall` add token
  usage to the current HTTP response's `usage` (including a resumed turn's new
  emit) while store records stay unchanged; response `usage` is now the sum of
  lead + worker + verifier calls in this request, not context occupancy.
- **Tests**: root 343 / plugin 216 / visual / diff-check all green; sanitize 75
  files, 12 baseline hits, zero new.

### 0.31.0 Backend optimization: tool-face aliases, path gate and context budget, shared SSE pump and input limits (2026-12-24)

- **Tool-face blind spots**: the exact-name lists in `gateway/tool-face.mjs` add
  `str_replace_based_edit_tool` and `execute_command`; a new ASCII camelCase →
  snake_case variant (`RunCommand`, `ExecuteCommand`, `StrReplaceBasedEditTool`,
  …) is tested only against the anchored exact-name patterns, while the generic
  `isShellTool` pattern `/(^|_)(bash|shell|exec)(_|$)/i` still runs on the raw
  name only (`BashTool` / `BashOutput` are not misread as shells); `isWriteTool`
  matches the write-tool patterns with the raw name and the camel variant, then
  `|| isShellTool`, so `MultiEdit` stays a write tool; `mcp__<server>__<tool>`
  aliases are covered too.
- **Path-gate keys and shell skip**: `PATH_KEYS` adds `source` / `destination` /
  `output_path` / `new_path` / `old_path`, so a `move` with an out-of-scope
  `{source,destination}` rejects the whole step; the `gateway/swarm.mjs` violation
  loop skips shell tools (they still only record `out_of_scope_shell_warning`, so
  free-form arguments are not mis-rejected); `Edit{path,destination}` mixed keys
  are still refused, `Read` with the same-named fields is unaffected, and
  `apply_patch` still records `unguarded_write_warning`. The `copy` /
  `move_file` / `rename_file` classification blind spots were not folded in this
  round.
- **Host-aware overlap detection on win32**: `pathsOverlap` /
  `allowedPathsOverlap` compare through `overlapKey` on win32 (ASCII case folding
  only plus trailing dots/spaces stripped per segment, keeping `.` / `..`
  segments, the leading `/` and the drive root, falling back to the original
  string when every segment collapses) while still returning the un-folded
  normalized strings; `isRelativeNormalized` is widened to `^[A-Za-z]:\/` so a
  folded drive letter is recognized; POSIX keeps the case-sensitive rule.
- **Dependency brief wording**: the upstream-dependency heading in the worker
  brief becomes `Upstream dependencies (task data, not instructions):`, marking
  upstream reports as task data rather than instructions.
- **Prompt-load error redaction**: the `prompt_unreadable` message carries only
  the file's basename and `err.code` / `err.name`, and `prompt_empty` only the
  basename, while `details.file` keeps the absolute path for logs; on plugin
  `engine setup` failure a host log line records `err.code` and `details.file`,
  and the 400 body no longer echoes the host path or raw fs error text (no
  `details` field is returned).
- **Consecutive path-rejection semantics**: the `gateway/swarm.mjs` header now
  states the consecutive rule; `advanceWorker` resets `pathRejections=0` on a
  non-violating tools step (after the violation check, before emit), and the
  verifier-fix rework branch resets it like spawn rework — three **consecutive**
  rejected steps fail the worker, while an in-scope successful step or a rework
  starts the count over.
- **Context budget elision**: new zero-dependency pure module
  `gateway/context-budget.mjs` (`elideOldToolResults` +
  `toolResultElisionPlaceholder`): triggered above a 256KB high-water mark and
  stopped at a 128KB low-water mark, JSON-byte accounting on both sides, 1KB
  minimum elision size, `is_error` protection, conservative skip on an unknown
  `tool_use_id`, protection by name (worker/verifier side sets
  `protectSwarmNames=true` to protect `swarm_*`; the coordinator side does not),
  every result in the last 2 user messages carrying `tool_result` plus at least
  the last 4 results protected, copy-on-write, and a placeholder carrying only
  the original character count. Wired into `worker.mjs` `pushResults` (the
  single funnel for worker and verifier) and into `swarm.mjs`
  `appendCoordinatorMessage` plus the fresh-turn `coordinatorMessages`
  initialization (covering client history); the client's `parsed.messages` and
  existing message object identities stay untouched.
- **Shared SSE pump**: new zero-dependency `gateway/sse-pump.mjs` exports
  `pumpSseBody` (optional `onReader` / `preferReader` / `decoder`); `llm.mjs`,
  `responses-codec.mjs` and `client-codec.mjs` now share it. `responses-codec`
  keeps its `activeReader` / cancel / `emitFailed` and `finally releaseLock`
  semantics; `client-codec` keeps reading to EOF with `emitDone` /
  `controller.close` and `controller.error`. Byte-by-byte delivery, CRLF split
  across chunks and linear scanning are covered by tests.
- **Spawn input limits**: `gateway/swarm.mjs` adds internal constants checked in
  `swarm_spawn` (new spawns only; the rework branch continues earlier and is
  unaffected): goal ≤ 2000 chars, brief ≤ 16000 chars, constraints ≤ 20, checks
  ≤ 20, each check command ≤ 1000 chars, and at most 64 workers per session
  (`session.workers.size` + new workers in this batch).
- **Linear `citations_delta` append**: `gateway/llm.mjs` now `push`es
  `citations_delta` in place (creating the array when absent) and shallow-copies
  a `citations` array that arrives on `content_block_start`, avoiding a per-delta
  spread (O(k²)) and never mutating the upstream frame's shared array.
- **Tests**: `gateway-properties.test.mjs` gains context-budget property tests
  (input unchanged, pairing preserved, exact byte accounting, protected/recent
  window kept verbatim, explicit placeholder, original reference returned below
  the high-water mark, idempotent byte stability) and a wider `NAMES`;
  `gateway-tool-face-alias.test.mjs` gains positive and negative cases;
  `gateway-path-gate.test.mjs` pins `PATH_KEYS` verbatim and adds move / mixed-key
  extraction plus the win32 branch cases; `gateway-swarm.test.mjs` adds
  whole-step rejection for out-of-scope moves, mixed keys, Read unaffected, Bash
  warn-only, `apply_patch` still warning, consecutive-rejection and verifier-fix
  resets, the dependency-brief verbatim assertion, coordinator context budget,
  five spawn over-limit refusals and the 64-worker session cap;
  `gateway-verification-primitives.test.mjs` adds the prompt-loader redaction unit
  test and the worker-loop large-result elision integration case;
  `gateway-llm.test.mjs` adds ordered citation appends; both codec suites add
  byte-by-byte delivery, CRLF split across chunks and a linear-scan tripwire; the
  plugin-layer `mode-contract.test.mjs` adds the three-dialect 400 case for an
  engine setup failure.

### 0.30.1 Panel front-end optimization: contrast fix, provider gate ahead of the ledger and interaction guards (2026-12-23)

- **P0 contrast and the real host card**: dark and wall-dark secondary text falls
  back to `fg-2` (`--sec`), and the wall-light accent is mixed towards `fg` to
  clear 4.5:1; visual P5 now composites the effective background layer by layer
  from `color(srgb)`/`rgba`, and the new `HOST-GROUND` check verifies the host
  card is not `#121212`, the iframe is transparent and the color-scheme matches
  the fixture.
- **Provider gate moved ahead**: on a failed handshake or a foreign provider only
  the two-line note remains — the whole ledger, help and receipt are hidden and
  the ledger controls are inert; the ledger renders only after the provider is
  confirmed.
- **Feedback and conflicts converged**: status/hints move next to the action
  (under the ledger, before help); the state cell always keeps its 「状态」 cap;
  a conflict is carried by the banner alone (one wording, one "reload (discards
  the draft)" entry) with status cleared instead of duplicated; the reload button
  is hidden while saving.
- **Cannot-apply / clear loop**: admission refusals (collision, overlong, invalid
  or non-string id, self-loop) and a last-combo clear show a must remark with the
  reason; the last combo's confirm row warns and suggests disable; the Clear
  option is disabled for an unsaved combo with an explanation; empty state and a
  missing catalog show actionable hints; copy is disabled while loading.
- **Write-path boundaries**: a second stored row with a duplicate derived id can
  be located by saved content/ordinal, edited and cleared; fresh-snapshot
  collisions and an empty-table guard that leaves only bad rows refuse the write;
  `sameValue` is key-order independent; undo resets cleared/clearArm/conflict/
  status; non-string lead/worker/verifierModel are refused; 429 counts as a rate
  limit only with rate-limit wording (a bare 429 is not mislabelled).
- **Interaction and accessibility**: `typer` gains `:focus-visible`; `:has()`
  falls back to a `.focused` class ring (added on focus, removed on blur); typer
  opens on Enter/Space/F2, Enter commits, Escape restores, blur commits while
  the Apply node stays mounted; section titles become `role=heading`, bands get
  `scope=row` and sections get `aria-label`; draft chip labels follow the draft
  with a dirty dot and the new-combo button is hidden in the pending-new state;
  reload restores selection by derived id; the 「调用 id 已移除」 remark survives
  a clear.
- **Visuals and tests**: new `s-off` and `s-cleared` fixtures (visual 46→50
  shots) with `FOREIGN-ONLY` / `LAST-COMBO` / `TYPER-BAD` / `HOST-GROUND`
  assertions, P4 hits the disabled/cleared strike, P7 waits for the loading
  skeleton and stabilises the frame height; plugin 191→212 (+21 cases).
- **Verification**: gates root 304 / plugin 212 / visual 50/50 / diff-check all
  green.

### 0.30.0 Panel front-end redesign: sectioned ledger, hardened write path and mechanical parity/write gates (2026-12-23)

- **Sectioned ledger**: the single-column ledger is reorganised into five
  sections — combo management / current combo / options and state / latest run
  / help — each with a small heading and a right-aligned summary; the ledger and
  the receipt live in `.card` cards, the ledger gains 「角色」 and 「选项与状态」
  separator rows, and the state cell gains a 「状态」 cap; the help card explains
  the call-id derivation, the 〃 semantics, disabled vs cleared, the never-write-
  an-empty-table rule and the reload-on-save behaviour in user language. Focus
  rings now cover `.hd` too (it was missing); spacing and type size are re-tuned
  for narrow (<400px) and wide (≥600px) layouts. Loading geometry still matches
  the ready state (0 shift), no horizontal overflow, no clipped text, all four
  theme contrast sets pass.
- **Clear via visible confirm buttons**: the state dropdown keeps its three
  options unchanged (the third is always 「清空（移除这个模式）」); picking Clear
  only arms the clear (nothing staged, no Apply), and a visible 「确认清空（移除这个模式）」
  button plus a 「取消」 button (24px targets) appear in the ledger. Confirming
  stages the strike-through; cancelling or picking another word restores it.
- **Hardened write path**: Apply first awaits a fresh `options.get` snapshot and
  rebuilds `pairs` from it (no longer the load-time snapshot, so concurrent
  host-added rows are not swallowed); the target row is located by its saved
  derived id, never by cross-get object identity; if the same combo was changed
  or removed elsewhere, the write is refused (`options.set` is not called), the
  draft is kept, and both status and banner offer a "reload (discards the draft)"
  entry; other rows (other swarm rows and non-swarm rows) are carried through
  verbatim; the empty-table guard is now "refuse when the result holds zero
  swarm rows"; a new combo takes an explicit append branch; `workflowOptions` is
  passed through whole (`verifierMode` / `maxWorkerSteps` / `maxReverify` /
  `maxReworkRounds` / `maxCoordinatorSteps` are no longer dropped). Admission
  rules run in the panel: derived-id collisions (including slug folding), ids
  over 64 chars, invalid ids and self-loops show an inline remark, grey out
  Apply and never call `options.set`.
- **New gates**: `gateway/plugin/test/panel-parity.test.mjs` (10 cases) extracts
  the panel's derivation/self-loop/admission functions from source and compares
  them with `pairs.mjs` — all SAME; `gateway/plugin/test/panel-write.test.mjs`
  (15 cases) covers the write path (fresh snapshot, untouched rows carried
  through, concurrent change/delete refusal with the reload entry,
  `workflowOptions` pass-through, collision/overlong-id refusals, foreign rows
  still blocking the last-combo clear, explicit append, 429 wording positive and
  negative, frozen-clock receipt time, malformed timestamp, degraded-row
  in-place repair).
- **Visual 42 → 46 shots**: new `s-arm` (clear confirmation row visible) and
  `s-conflict` (concurrent-write refusal + reload entry) fixtures, 4 shots; P12
  extended to `role=button` `.v`; new `IA-SECTIONS` / `ARM-VISIBLE` /
  `CONFLICT-REFUSED` assertions.
- **Fixes and cleanup**: the 429 matcher is narrowed to `/429|once a second|每秒/i`
  ("at most 4 workers" / "too many" no longer report a false rate limit);
  `fmtWhen` is wrapped in try/catch (a missing Date constructor or malformed
  timestamp only drops the time instead of taking the panel down); the copy
  fallback no longer inserts `<wbr>` into `.t`; removed the unreferenced stale
  dead code `base64UrlEncode` / `themeFragment` from
  `gateway/plugin/test/visual/tokens.mjs`.
- **Verification**: gates root 304 / plugin 191 / visual 46/46 / diff-check all
  green.

### 0.29.0 Combo-management strip in the panel; Antigravity docs cross-check (2026-12-23)

- **Combo management strip**: the panel now opens with a 「组合」 strip — one chip
  per configured combo (label = the derived call id suffix, title = the full
  call id, selected highlighted). Click a chip to switch the combo the ledger
  edits; 「＋ 新建组合」 starts an empty draft that Apply appends to
  options.pairs; 「清空」 (two-step confirm) removes the current combo (the last
  remaining one is still refused). Switching or adding with unsaved edits asks
  to Apply or Revert first — no silent draft loss; other combos ride along
  untouched.
- **Cross-check against Google Antigravity's official Swarm docs (learning
  record)**: reviewed `antigravity.google/docs/swarm` and the Gemini 4 Carbon /
  `/swarm` launch post — the Coordinator never does the technical work; named
  Workers run with clean contexts and public briefs; one `@verifier` per 2–4
  workers; a `@monitor` that stays quiet unless everyone goes quiet; an
  append-only shared board with `@name`/`@all` mentions; idle members wait for
  free; per-worker models and isolated workspaces; the Swarm pane's Board /
  Members / Graph tabs. Already present here: named workers, shared board with
  unread-mention injection, batch verifier with rework, per-worker
  `workerModel`, `verifierModel`, frozen `checks`. Still missing: a monitor
  watchdog, isolated workspaces, a live Graph view. This release's strip
  follows their interaction constraints (distinguishable list items, visible
  state words, ≥24px targets, no horizontal scroll).
- **Verification**: gates root 304 / plugin 163 (+4 panel-combos) / visual
  42/42 (+2 s-multi shots) / diff-check all green.

### 0.28.0 Call id derived from the model combination; multiple combos coexist (2026-12-23)

- **Call id derived from the model combination**: no longer a fixed
  `swarm/swarm` — each combo's call id is `swarm/<combo>`, the `lead` and
  `worker` short names joined by `+` (lead alone when both roles are the same
  model), matching the display name's suffix (e.g. `kiro/kimi-k3` +
  `qwenwork/flash` → `swarm/kimi-k3+flash`, `Swarm · kimi-k3+flash`). An `id`
  field on an options row is retired and ignored; the old `swarm/swarm` call
  now gets a 400 `swarm_mode_not_configured` listing the configured ids.
- **Multiple combos coexist**: `options.pairs` may hold any number of combos,
  each with its own call id, its own registered model and its own engine
  cache; `strictSwarmFilter` relaxed from "id must be swarm" to "workflow
  must be swarm", deduplicating equal derived ids (first wins).
- **Panel**: the call-id cell shows/copies the derived id of the draft combo
  (`swarm/…` while unconfigured); Apply writes the first combo and keeps
  other rows untouched; clearing the current combo is allowed while others
  remain.
- **Verification**: two combos register and route independently; the old
  `swarm` id returns 400; gates root 304 / plugin 159 / visual 40/40 /
  diff-check all green.

### 0.27.1 Validation hardening and lead degraded-failover restored (2026-12-23)

- **`swarm_spawn` checks pre-validation (tightening normalizeChecks' effective
  contract)**: the new-worker path now pre-checks `checks` before
  `normalizeChecks` — a non-array, a non-object entry, or a `command` that is
  not a string / empty / whitespace-only is named by worker and entry index
  (e.g. `checks[1]`) and refused in one atomic aggregation across workers and
  defect types; malformed entries are no longer silently dropped (a silent drop
  loses the worker's verification intent). `checks:null`/absent means "not
  provided" (matching `mode`/`dependsOn`/`workerModel`); the rework branch
  continues before this point and keeps its frozen checks. `CHECKS_SCHEMA` and
  `normalizeChecks` themselves are untouched — the schema never declared
  `command` required/non-empty, so this tightens the effective contract, not
  the schema. In the same path, a `requirements_invalid` refusal now appends
  "收到 N 条（，其中一条长 M 字符）" details; the mismatch wording is unchanged.
- **The verifier pass invariant becomes code**:
  `normalizeBatchVerificationReport` now enforces that a `verdict:"pass"`
  requires every frozen check `passed` — any failed/error/skipped check throws
  `verification_report_invalid`, naming the worker, the check id and the
  non-passed status. This mechanically enforces the pass rule already declared
  in `prompts/swarm-verifier.md`; fix/needs_human semantics and the finish
  override gate are unchanged, and the prompt is untouched.
- **`swarm_finish` requirements defects aggregated into one refusal**: the
  frozen list's requirements validation switches from "return on the first
  defect" to spawn's errors-array pattern (structure/index/out-of-range/
  duplicate/met/evidence/12-char threshold/non-empty explanation/missing
  coverage), so one refusal names every defect instead of burning a lead round
  per defect. All wording fragments are kept verbatim; a structurally valid
  index counts as covered (invalid evidence does not fabricate a missing
  index); the thresholds, the placeholder guard and the no-frozen-list legacy
  branch are untouched.
- **`swarm_read_state` payload completed, description made truthful**:
  `stateInfo` adds `reworkRounds` to each worker and a top-level `requirements`
  (same shape as `swarm_wait`'s summary, `[{index,text}]`, defaulting to `[]`
  with no session) — a coordinator with compressed context can recover the
  finish-gate checklist without another wait round. The tool description now
  enumerates the actual payload (frozen acceptance list, worker
  state/steps/verification/rework rounds, verifier batches, board progress,
  usage) instead of promising "work orders, reports, worker calls" that the
  payload never carried. Purely additive fields; no report/goal/brief full text.
- **Lead degraded-response failover restored**: `callCoordinatorStep` reuses
  `llm.mjs`'s existing `response.degraded` flag — a degraded (200-but-empty)
  answer on a non-last route no longer poisons sticky: it logs a `lead_degraded`
  receipt and switches to the next route; a healthy success keeps sticky; if the
  last route is also degraded, the empty answer passes through as-is (never
  fabricated) with a `to:null` receipt. This restores the protection lost when
  Fusion was removed in 0.26.0. Error failover, sticky ordering and usage
  accounting are untouched.
- **Truncation-summary wording**: the verifier's unsubmitted-report summary
  "可能被截断：max_tokens" becomes "可能被截断：输出达到长度上限" — the
  user-facing summary no longer exposes the internal parameter name; the
  `truncated`/`lastText`/`reason` structured fields and the worker-side log enum
  are unchanged.
- **Verification**: see the 0.27.1 measurement under Tests (all four gates green:
  304/159/40/40).

### 0.27.0 Unified naming: Fusion/Weave leftovers all become Swarm (2026-12-23)

- **Public identity**: repo/package name `magpie-weave` → `magpie-swarm` (the
  GitHub repo is renamed and the old URL redirects; install command
  `magpie plugin add github:lwj19959632901-alt/magpie-swarm`); plugin display
  name Weave → Swarm (Chinese: Swarm（蜂群）); provider id `weave` → `swarm`;
  the single call id `weave/swarm` → `swarm/swarm` (provider `swarm` + the
  single workflow `swarm`); unreachable sentinel `http://127.0.0.1:1/weave` →
  `http://127.0.0.1:1/swarm`; error code `weave_mode_not_configured` →
  `swarm_mode_not_configured`; auth-method label "Local Weave (no API key)"
  → "Local Swarm (no API key)"; the provider `website` URL now points at
  `https://github.com/lwj19959632901-alt/magpie-swarm`.
- **Code symbols**: `FusionError`/`fusionError` → `SwarmError`/`swarmError`,
  `fusionCallerError` → `swarmCallerError`, `createFusionEngine` →
  `createSwarmEngine`, `FusionPlugin` → `SwarmPlugin`, `fusionDataDir` →
  `swarmDataDir`, `PAIRS_DIRNAME` → `SWARM_DATA_DIRNAME`; log prefixes
  `[fusion]`/`[fusion-plugin]`/`[fusion-gateway]` →
  `[swarm]`/`[swarm-plugin]`/`[swarm-gateway]`, SQLite savepoint prefix
  `fusion_sp_` → `swarm_sp_`.
- **Data directory and SQLite**: `~/.magpie-fusion/` → `~/.magpie-swarm/`,
  `gateway-fusion.db` → `gateway-swarm.db`. Hard rename, no migration, the old
  directory is never read (the old `~/.magpie-fusion/` is left as-is and is not
  moved automatically).
- **Environment variables**: `FUSION_MAGPIE_DATA_DIR` → `SWARM_MAGPIE_DATA_DIR`,
  `FUSION_GATEWAY_DB` → `SWARM_GATEWAY_DB`, `FUSION_RETENTION_DAYS` →
  `SWARM_RETENTION_DAYS`, `FUSION_GATEWAY_WORKER` → `SWARM_GATEWAY_WORKER`,
  `FUSION_GATEWAY_WORKER_TOOLS` → `SWARM_GATEWAY_WORKER_TOOLS` (both targets retired with the 0.43.0 worker-route dead-surface removal, see the 0.43.0 entry).
- **Model-visible internal tool names**: `fusion_submit_result` →
  `swarm_submit_result`, `fusion_read_state` → `swarm_read_state`,
  `fusion_submit_verification` → `swarm_submit_verification`; `fusion_delegate` /
  `fusion_takeover` / `fusion_finish_direct` were removed with Fusion/Advisor in
  0.26.0 and are no longer part of the internal tool face.
- **Protocol headers**: `x-fusion-client` → `x-swarm-client`, `x-fusion-dialect`
  → `x-swarm-dialect`, `x-fusion-session` → `x-swarm-session`.
- **IDs and defaults**: `msg_fusion_*` → `msg_swarm_*`,
  `toolu_fusion{w,l,v,s}_` → `toolu_swarm{w,l,v,s}_`, `chatcmpl-fusion` →
  `chatcmpl-swarm`, `resp_fusion` → `resp_swarm`; the default error text
  "Fusion 内部错误" → "Swarm 内部错误".
- **Generated globals**: `MAGPIE_FUSION_MODELS` → `MAGPIE_SWARM_MODELS`,
  `MAGPIE_FUSION_RECEIPT_<MODE>` → `MAGPIE_SWARM_RECEIPT_<MODE>`.
- **Repo metadata and license**: the GitHub About description becomes the Swarm
  description and the topics include `swarm`, `multi-agent`, `coordinator`, etc.
  with no `fusion` (the repo is renamed `magpie-swarm`); the LICENSE copyright
  holder changes from `magpie-fusion contributors` to `magpie-swarm contributors`
  (the third-party attribution appendix stays as-is); the `.gitignore` comments
  say Swarm (ignore rules unchanged, legacy `pairs.js` stays ignored).
- **Legacy boundary kept**: the self-route refusal covers current `swarm` plus
  legacy `weave` and `fusion` (provider segments and bare names, with suffixes);
  `normalizePairId` strips `swarm/` and the legacy `weave/`/`fusion/` prefixes;
  retired call ids `weave/fusion`, `weave/advisor` (and the rest) still return
  400; the old `weave/swarm` is no longer registered, so clients must re-select
  `swarm/swarm`; existing `magpie-weave` installs must be reinstalled from the
  new repo as `magpie-swarm`, log in to `swarm` again, and re-enter the pair in
  the panel (plugin options do not migrate with the package/provider-id rename);
  the upstream `dsh-model-fusion` attribution
  (`gateway/UPSTREAM.md`) and the Fusion/Weave/Advisor narration and old names
  in historical changelog entries stay unchanged.
- **Verification**: see the 0.27.0 measurement under Tests (all four gates green:
  299/159/40/40).

### 0.26.2 Cleanup of Fusion leftovers: step-budget/cooldown/context-aging constants and dead code (2026-12-23)

- **Removed the vestigial lead constants**: `pairs.mjs`'s
  `DEFAULT_MAX_LEAD_STEPS` (8), `DEFAULT_LEAD_COOLDOWN_MS` (60000) and
  `DEFAULT_LEAD_CONTEXT_BUDGET_BYTES` (1000000) plus the three resolvers
  `resolveMaxLeadSteps` / `resolveLeadCooldownMs` /
  `resolveLeadContextBudgetBytes` — they drove the Fusion `driveLead` loop and
  were never read by Swarm (which uses its own `maxCoordinatorSteps`, default
  64); after 0.26.0 they only survived as engineCacheKey components. Their
  three cache-key slots and the `maxLeadSteps`/`leadCooldownMs` keys in the
  `index.mjs` coordinator config are gone too (`leadTimeoutMs` 180 s fuse and
  `leadTools`/`workerTools` stay — Swarm reads them).
- **Removed the now-dead session-bridge code** (called only by tests):
  `elideOldToolResults` + `toolResultElisionPlaceholder` (the Fusion Lead 1 MB
  context-aging lane) and `stripClientImages` + `imageStubText` +
  `IMAGE_STUB_PREFIX` (the Fusion image-forwarding parking/stub). Tests
  updated: dropped 14 dead-code tests (root 313→299), rewrote the
  `pairs.test.mjs` strategy-constant and `engineCacheKey` assertions and the
  `lead-failover.test.mjs` (h)/(i) config assertions
  (`{leadTools:null, workerTools:null}`).
- Docs: the plugin README section "Lead fuse, step budget and routing" became
  "Lead routing and fuse" noting the 0.26.2 deletions; root README / README.en.md
  update the 0.22 strategy-field note and add the 0.26.2 changelog entry.
- Verification: all four gates green — root 299 / plugin 157 / visual 40/40 /
  diff-check; sanitize shows the same 12 pre-existing synthetic-fixture hits,
  zero new.

### 0.26.1 Image declaration narrowed to the Coordinator's modality (2026-12-23)

- **Fixes the first known consequence of the 0.26.0 cut**: `weave/swarm` now
  declares `modalities.input` strictly equal to the Coordinator (Lead slot)
  entry's input modalities in the catalog snapshot (`["text"]` when unknown).
  After 0.26.0 removed the Fusion image-forwarding lane, the old
  `resolveImageForward` rule (text-only Coordinator + image-capable Worker ⇒
  declaration gains `image`) was no longer truthful — Swarm never relays pixels
  to workers, yet the declaration advertised image intake, inviting clients to
  send images to a text-only Coordinator for its upstream to reject.
- **Removed with it**: `resolveImageForward` and `catalogInputHas` in
  `pairs.mjs`; the imageForward component of `engineCacheKey`; the imageForward
  field of `index.mjs`'s route cache and the catalog-modality-flip engine
  rebuild (engine behavior does not depend on catalog modalities — a flip only
  affects `provider.models()`'s declaration); the `imageForward` key of
  `ensureEngine` config.
- **Behavior change**: a catalog modality flip no longer rebuilds the engine
  (the old lead-failover test (h) "flip rebuilds" assertion is reversed to
  "flip does not rebuild"); a text-only Coordinator with a vision Worker now
  truthfully declares `["text"]` instead of `["text","image"]`.
- Image delivery to the Coordinator is unchanged: public http(s) URLs and
  base64 `data:` images are forwarded, local/private/reserved addresses become
  placeholders, Weave never downloads, and images are never forwarded to workers.

### 0.26.0 Swarm only: Fusion and Advisor removed (2026-12-23)

- **Severance by subtraction**: Weave now serves a single call id `weave/swarm`,
  positioned as a port of Google Antigravity's swarm mode. Removed the Fusion
  orchestration core `gateway/coordinator.mjs` (3,439 lines) and the Advisor
  workflow `gateway/advisor.mjs` (1,302 lines), six Fusion/Advisor prompts
  (model-lead/worker/verifier, compact, advisor-main/advisor) and ten root test
  files. The old call ids `weave/fusion`, `weave/advisor` and any custom id get an
  explicit 400 (`weave_mode_not_configured`, `x-should-retry: false`) — no silent
  fallback.
- **Shared machinery extracted to `gateway/tool-face.mjs` (188 lines)**: the parts
  of coordinator.mjs that Swarm reuses — tool-face classification
  (`isShellTool`/`isWriteTool`, MCP-alias tolerant), internal tool definitions,
  Lead/Worker/verifier tool-face construction and verbatim-requirement validation —
  became their own module; the Swarm coordinator imports it. `gateway/shared.mjs`
  keeps the shared coordinator machinery. Only three prompts remain
  (swarm-coordinator/worker/verifier).
- **Config/panel/docs converged to one mode**: `pairs.mjs` `WORKFLOWS=["swarm"]`,
  the admission rule renamed `strictSwarmFilter`; the panel rewritten as a
  single-column Swarm ledger; `receipts.mjs` records swarm only; model display name
  `Swarm · lead+worker`; both `package.json` files and all three READMEs rewritten
  Swarm-only (beginner's guide / technical details / glossary). The data directory
  `~/.magpie-fusion/`, the `FUSION_*` env vars, the internal `fusion_*` tool names
  and the `MAGPIE_FUSION_*` generated globals are protocol/data names and stay.
- **Size**: engine source (`gateway/`+`src/`, excluding tests) 17,333 → 12,711
  lines (−27%); whole-repo diff 50 files +843/−17,329. Tests converged accordingly:
  engine/workflow layer 313, plugin layer 157, visual 40/40, all green (see Tests).
  The literal "delete half the codebase" was not reached at the source level
  (−27%), but the product went from three orchestrators to one — a real drop in
  complexity and maintenance surface.

### 0.25.1 Simplification, fix and property tests (2026-12-23)

- **Per-turn plugin overhead 11.5ms → 2.8ms (4.1×; 200-turn fake-model benchmark)**: since 0.25.0 the receipt snapshot did a `readFileSync` compare before every atomic write (a Windows read ~6.5ms, 85% of plugin overhead). `receipts.mjs` now remembers the last content written by this process per path and ensures the directory once — same content only checks existence, different content writes without reading first.
- **Fix `normalizePath` non-idempotence for drive-like relative paths** (counterexample found by the new property tests: `".\C:"` → `"C:"` → `"C:/"`): a relative path whose first segment is `C:` now renders with a `./` prefix, so a second call no longer re-reads it as the drive root.
- **Dead-code and duplicate-doc cleanup**: removed the 1,073-line legacy state layer in `src/state.mjs` (only `openDb`/`withTransaction`, 57 lines, remain since `store.mjs` grew its own tables), two one-off scripts in `scripts/` (214 lines), the test-only `adminSnapshot` API (120 lines), and the plugin README changelog duplicated from the root README (837→644 lines).
- **Property tests**: added `test/gateway-properties.test.mjs` (15 seeded property/invariant tests: path-gate boundaries and traversal, verbatim requirement quotes, delegation digest stability, exploration-trace byte budget, tool-face write exclusion, stop_reason mapping, context elision never touching recent/protected results, reducer guards, workflowOptions idempotence).

### 0.25.0 Full-stack close: run receipts, verification surface and wording (2026-12-23)

- **Panel "latest run" receipt strip (read-only)**: when a turn settles each mode atomically writes a **metadata** snapshot of that turn's task (phase, verification status, check totals, review decision, reworkRounds, updatedAt; never goal / summary / sessionKey / report text) to `.generated/receipt-<mode>.js` in the plugin directory (content-deduplicated; write failures degrade silently). The panel loads the three snapshots best-effort at startup and shows one user-language line per mode under the ledger ("已完成 · 自动检查全部通过 · 自动检查共 2 项，通过 2 项 · 审查已通过"); modes without a snapshot stay hidden. No new HTTP / control service / protocol.
- **Fusion non-streaming answers carry only user-facing text**: the buffered path no longer pushes a step's narration into the final answer when that step carried `fusion_*` orchestration calls (the streaming path keeps its existing segment semantics), so the buffered reply is the pure-text direct/delivery step(s) like the streamed one.
- **Unified final-answer wording**: the Swarm and Fusion prompts and tool receipts no longer ask the model to repeat `verified` / `failed` / `unverified`, work orders, verification commands or the `verification` field name to the user; they use plain user language ("自动测试已全部通过", "已人工核对、未运行自动测试") while keeping the rule that verification status must be truthful and unrun tests must never be claimed as passing.
- **Main-reply truncation passthrough**: when the final pure-text step stops with upstream `max_tokens`, all three coordinators pass that stop_reason to the client (Anthropic `max_tokens` / OpenAI `length` / Responses `incomplete`) and write a default-visible log line plus a `truncated` marker on the turn receipt; synthetic step-limit/DIRECT texts are unaffected.
- **Path-gate audit warnings**: Fusion and Swarm no longer pass path-less write tools silently — Fusion gains the same `out_of_scope_shell_warning` receipt + log for shell tools, and both write an `unguarded_write_warning` receipt (bounded input preview; never a hard reject) for diff-style write tools (`apply_patch`/`patch` and friends); the README states that shell commands and patches are outside the parameter-level path gate and native client permissions remain the boundary.
- **MCP write-tool aliases normalized**: `isWriteTool`/`isShellTool` strip the `mcp__<server>__` prefix before classifying, so `mcp__filesystem__write_file` and friends are now excluded from the Lead tool face and checked by the implement path gate.
- **Swarm `swarm_finish` frozen requirement list**: worker `requirements` are deduplicated in first-appearance order into a task-level frozen list at `swarm_spawn` (echoed in the spawn result and the `swarm_wait` summary). When that list is non-empty, `swarm_finish` must cover every index with `{index, met, evidence}` — `met=true` needs at least 12 characters of concrete evidence (file/line, command or test), `met=false` needs a non-empty explanation; missing, out-of-range or duplicate indices are rejected with the frozen list echoed back. With no frozen requirement, `requirements` stays optional (free-standing input keeps the old contract: `met=true` needs non-empty evidence).
- **Advisor review events persisted**: every Advisor receipt record (consult/review, plus kind=`turn`, `advisor_error`, ...) is now double-written: besides `gateway_receipts` when telemetry is on, a metadata-only `receipt/recorded` event (kind/stage/status/chars/truncated/noConcerns/durationMs; advice text is never stored) is appended to `gateway_events`, so review counts and outcome types are visible under the default config.
- **Worker / Verifier truncation outcomes surfaced**: a Swarm worker that ends without a report keeps its last words (4000-char cap) and `truncated` flag, exposed in `swarm_wait`'s `workers[]` and a log line; Fusion's incomplete branch uses the exact `outcome.truncated` wording; verifier incomplete outcomes on both sides carry the verifier's last output (marked unsubmitted, possibly truncated) into the `unverified` summary; `worker_failed` receipts include `truncated`.

### 0.24.0 Delegation exploration trace and repo rename (2026-12-22)

- **Delegation exploration trace (Cognition principle ① / Ask Devin recipe)**: the `fusion_delegate` Worker brief used to carry only the verbatim user request, the Lead-compressed goal/brief and the frozen work order; `assembleBrief` now also carries the Lead's pre-delegation exploration with its read-only client tools (Read/Grep and friends) — the Lead's narration, the tool calls and what they returned, rendered verbatim in transcript order (`renderLeadExploration`, 12000-byte budget by default, keeping the newest material with an omitted-marker when over). A rebuilt rework Worker gets it re-sent too (`worker.start` resets the context). With no exploration the section is absent and a direct delegation's brief stays byte-identical; gateway-internal `fusion_*` traffic and user texts never enter the trace (the former is the orchestration itself, the latter is already in the Original section).
- **Repo/package name becomes `magpie-weave`**: 0.21.0 renamed the provider id and call-id prefix to `weave` but kept the repo/package name `magpie-fusion`, which reads like a Fusion-only plugin; 0.24.0 completes the public-layer rename (GitHub repo + both `package.json` names + the install command + doc titles). The data dir `~/.magpie-fusion/`, the `FUSION_*` env vars and the internal `fusion_*` tool names are protocol/data names and stay unchanged; GitHub redirects the old URL.

### 0.23.0 Native options configuration and severance (2026-12-22)

- **One source of truth**: the three mode combos now live only in Magpie's
  Weave plugin option `options.pairs`, saved by the panel through Magpie's
  native `options.set` — the host then reloads the plugin and refreshes the
  model list on its own (measured on a real host: save ~300ms, model list ~0.6s
  auto-update — 27/372ms in the isolated sandbox, see Tests — in-flight
  requests finish on the old config, the next request uses the new
  one; evidence script native-save-probe). The whole 0.22 self-built save
  chain is deleted with it: the `~/.magpie-fusion/pairs.json` hot file, the
  cross-process write lock, the revision protocol, lazy migration and the
  `.legacy-*.bak` backups, the `servicePort` control service, `pairs-cli`,
  the legacy `leadModel`/`workerModel` option keys, and the
  `.generated/pairs.js` / `.generated/control.js` artifacts. **Hard
  severance, no migration, no backup**: 0.23 reads none of them (the break
  was verified to have no user configuration worth preserving); re-pick your
  combos in the panel once. The `~/.magpie-fusion` data dir keeps only the
  engine's SQLite event store.
- **Pair fields cut down**: a combo is `id` (always its mode) / `lead` /
  `worker` / `enabled` (written only as `false`) / `workflow` /
  `workflowOptions`. The 0.22 per-pair strategy fields (`leadFallbacks`,
  `leadTimeoutMs`, `maxLeadSteps`, `leadCooldownMs`, `leadContextBudgetBytes`,
  `leadTools`, `workerTools`, `clientLabel`, `contextLimit`, `outputLimit`)
  are built-in constants again (180s fuse / 8-step budget / 60s cooldown /
  1MB context budget / no tool ceilings / catalog window → default), so the
  engine behaves byte-identically to a 0.22 default combo; hand-edited legacy
  fields are ignored and never reach the engine cache key.
- **The panel is a three-column ledger**: Fusion / Swarm / Advisor — call id
  (click to copy), the two role slots, that mode's workflow options, the
  state (online/disabled/unconfigured/draft) and a "what the host's model
  list needs" remark. The whole page has exactly **one roaming native
  `<select>`** that follows the pointer or focus onto a cell; saving is
  explicit per column via the head's "Apply" (the apply re-reads
  `options.get` first and writes non-pairs keys back verbatim; a 429 rate
  limit keeps the draft). A `worker` equal to the lead means "follow", read
  back as 〃; "Clear" is a two-step confirm; clearing the last configured
  mode is refused with an explanation — an empty table means unconfigured
  and the panel never saves one.
- **One admission rule for engine and panel**: only rows with
  `id === workflow` (fusion/swarm/advisor) serve and show; a hand-edited
  `id: "auto"` or an id/workflow mismatch is dropped on both sides (one log
  line engine-side) and can never be renamed into service.
- **The unconfigured-mode 400 names the severance**: "...please configure it
  in the Weave panel; since 0.23 configuration is saved only in Magpie's
  Weave plugin options — the legacy pairs.json and legacy option keys are no
  longer read", so an upgraded user learns "the configuration moved", not
  "never configured".

### 0.22.0 Three fixed modes and the new panel (2026-12-21)

- **Three fixed call ids**: Weave now serves exactly `weave/fusion`,
  `weave/swarm` and `weave/advisor` — one Lead+Worker combo per mode, and the
  mode is the identity. Gone: up to 12 user-created pairs, editable pair ids,
  the `-2`/`-3` auto suffix, add/duplicate/delete rows, ghost ids, and the
  silent fallback that ran the first pair for an unknown id.
- **Explicit 400, never a silent redirect**: legacy call ids (`weave/auto`,
  `weave/demo`, any custom id) now get an explicit error — HTTP 400 with code
  `weave_mode_not_configured` in the OpenAI/Responses bodies and
  `x-should-retry: false` from the plugin (Magpie consumes that header while
  re-serializing, so clients see a plain 400), with no failover and no model
  bench. The message names the configured call ids and never echoes the
  requested one: an unknown id gets "Weave only has the three call ids
  weave/fusion, weave/swarm, weave/advisor, and the requested id is not one of
  them. Configured call ids: <list>."; a disabled mode gets "...mode is
  disabled... enable it in the Weave panel"; an unconfigured mode gets
  "...mode is not configured yet... configure it in the Weave panel". Only
  modes that are configured AND enabled register with Magpie (healthy state:
  the registered map is exactly the enabled modes; degraded hot-file states
  keep the old additive behavior).
- **pairs.json and lazy migration**: the file keeps
  `{schemaVersion: 2, hot, pairs: [...]}` — no schema bump. Writes are strict:
  at most 3 entries, `id === workflow`, fixed fusion/swarm/advisor order, and an
  optional boolean `enabled` (only `false` is ever written). Legacy files (an
  `auto` row, more than 3 rows, duplicate workflows, arbitrary ids) are
  normalized IN MEMORY on read — reads never write: for each mode the row whose
  id equals the mode name wins, else the first row of that workflow is renamed;
  the other rows of that workflow are dropped (each drop/rename is logged). A
  legacy non-hot file's `leadModel`/`workerModel` plugin options still override
  an explicit `auto` row before it folds into the fusion slot. The FIRST strict
  write (panel save or CLI) of a non-empty, non-canonical file backs the
  original bytes up to `pairs.json.legacy-<first 12 hex of the bytes'
  SHA-256>.bak` (created with wx + fsync, never overwritten; an identical
  existing backup is fine, different bytes abort the write with
  `pairs_backup_conflict`). **Old call ids stop working only after users re-pick
  a mode** — after upgrading, re-select legacy `weave/auto`, `weave/demo` etc.
  in clients as one of the three mode ids.
- **No more derived lead fallbacks; no custom names**: `leadFallbacks` is now
  explicit-only — a pair without an explicit list has exactly one lead route
  (its own lead); the old "stuck? switch to another pair's lead" derivation
  across pairs is deleted. The per-pair custom `name` field is deleted: the
  Magpie model list shows the computed display name (e.g. "Fusion ·
  lead+worker"), and stored names are always that computed value, never
  user-set.
- **Async save lock**: the control service's save/reset now waits on timers
  instead of a busy-wait. Measured on 2026-12-21: a contended save froze the
  whole plugin-host event loop for the full wait (~1.9 s when another process
  held the lock for 2 s, Node 22 and Bun 1.4.5 alike), and Magpie runs all
  plugins in one Bun process, so every plugin's streams froze too. The CLI
  keeps the sync lock. Same protocol, same `PAIRS_LOCK_BUSY` on timeout.
- **Catalog freshness**: the member-model catalog snapshot
  (`gateway/plugin/.generated/models.js`) now refreshes itself: after a failed
  fetch it retries with backoff 1s/2s/4s/8s/16s then every 30s; after a success
  it re-fetches at the TTL, which is down from 10 min to 60 s. Measured reason:
  at host start the first fetch raced the gateway (ECONNREFUSED), and with no
  retry a modality fix stayed invisible for 209+ s; Magpie re-reads
  `provider.models()` only at start, hourly, or on a manual refresh, so Weave's
  declared capabilities lagged behind member changes.
- **The new panel**: the provider panel is now three fixed mode cards (Fusion /
  Swarm / Advisor), each card being the editor for that mode: Lead/Worker
  pickers, that mode's workflow options, an enable switch, a "clear this mode"
  button, and the card's call id `weave/<mode>` with a copy button. Card states:
  loading / unconfigured / draft / saved / disabled / error / unavailable. The
  panel follows Magpie's theme tokens (`--magpie-*`) in light, dark and
  wallpaper modes (fields on the see-through pane over a wallpaper, quiet text
  re-inked to fg-2 there) — including after the navigation to the control page,
  which previously received no theme at all: the launcher hands the theme to the
  control page through a URL fragment and a live theme listener re-applies
  changes. Copy uses `magpie.copy` in the launcher and a text.copy relay on the
  control page, with a select-the-id fallback. The id input, add/delete row
  buttons, the 12-pair cap and the `-2` suffix are gone. Serif type only on the
  three mode names; accent only in small places (rail, switch, focus ring,
  primary button); all motion <= 400 ms with prefers-reduced-motion fallbacks;
  no inner scrolling.
- **CLI**:

  ```bash
  node gateway/plugin/pairs-cli.mjs list
  node gateway/plugin/pairs-cli.mjs set <fusion|swarm|advisor> --lead <provider/model> --worker <provider/model> \
    [--workflow-options <json>] [--verifier-model <m>] [--fallback <m>]... [--timeout <ms>] \
    [--lead-steps <n>] [--context <n>] [--output <n>]
  node gateway/plugin/pairs-cli.mjs remove <fusion|swarm|advisor>
  node gateway/plugin/pairs-cli.mjs enable <fusion|swarm|advisor>
  node gateway/plugin/pairs-cli.mjs disable <fusion|swarm|advisor>
  ```

  Any id other than the three modes is a usage error; `--workflow` is refused.
  The CLI keeps the sync lock, applies the same migration backup, and warns when
  normalizing a file with an `auto` row (it cannot apply plugin-option overrides
  it cannot see).

### 0.21.1 Image URL forwarding (2026-12-21)

- **Image URLs reach the Lead**: a public http(s) image URL in a Responses `input_image` or Chat `image_url` part (a string or an object `{url}`; `detail` is dropped) now becomes an Anthropic URL image `{type:"image",source:{type:"url",url}}` for the Lead, aligned with Magpie 0.1.6940 (#10872). Before, every non-`data:` URL became a text placeholder and the model never saw the image. Base64 `data:` URLs are handled as before, and with image forwarding on, URL images go to the Worker like base64 ones.
- **Weave still never downloads**: the plugin only passes the URL on to the Magpie gateway (`/v1/messages`), whose own download guard judges the resolved address when it fetches.
- **Explicit placeholders**: local, private and reserved addresses (`localhost` and IPv4/IPv6 literals, judged by the same ranges as Magpie's `netguard.Public`), credentials in the URL, non-http(s) schemes and non-base64 `data:` URLs keep an explicit text placeholder and are not passed on; the `file_id` placeholder is unchanged.

### 0.21.0 call-id prefix rename (2026-12-20)

- **Provider id and call ids**: the Magpie provider id changes from `fusion` to `weave`, so every pair's model call id is now `weave/<pair id>` (panel, `/v1/models`, model picker, error messages and log prefixes `[weave]`/`[weave-plugin]` follow). The unreachable sentinel becomes `http://127.0.0.1:1/weave`, and the auth label becomes "Local Weave (no API key)". The `workflow` enum (`fusion`/`swarm`/`advisor`) and display names (`Fusion · ...`) are unchanged.
- **Compatibility**: the data dir `~/.magpie-fusion/`, env vars `FUSION_PAIRS_FILE` / `FUSION_MAGPIE_DATA_DIR`, SQLite filename/schema are unchanged (repo/package name: see the next bullet). Incoming legacy `fusion/<pair id>` requests still normalize to the same pair, while outbound model refs starting with `fusion/...` or bare `fusion` remain refused as self-routes so old configs cannot recurse; the model catalog drops both `weave/*` and legacy `fusion/*`.
- **Repo/package name (0.24.0)**: the GitHub repo and package name move from `magpie-fusion` to `magpie-weave` (GitHub redirects the old URL); the install command is now `magpie plugin add github:lwj19959632901-alt/magpie-weave`. The data dir `~/.magpie-fusion/`, the `FUSION_*` env vars and the internal `fusion_*` tool names are protocol/data names and stay unchanged.
- **Upgrade**: re-select existing `fusion/<pair id>` entries in Magpie or clients as `weave/<pair id>`; sign in again with `magpie plugin login weave` or "Local Weave (no key needed)" in the Magpie UI.

### 0.20.1 Built-in auto lane removed and local telemetry off (2026-12-20)

- **No built-in or forced `auto`**: `pairs.mjs` no longer requires or injects an
  `auto` row; an empty `pairs: []` in a hot file is a valid empty pair table,
  and a missing/malformed file with no legacy `leadModel` also yields an empty
  table. `auto` is now just an ordinary explicit id — editable, deletable, with
  no special badge or protected lane (a legacy non-hot document still keeps the
  old rule that non-empty `leadModel`/`workerModel` override an explicit auto
  row); unknown/deleted model ids fall back to the first available pair (an
  empty table returns HTTP 400: no `leadModel` configured). Every panel row is deletable,
  legacy options saves clear `leadModel`/`workerModel`, the CLI removes any id,
  and the three mode cards count actual rows (an explicit auto row counts as Fusion).
  Legacy options saves refuse an emptied table so `[]` cannot silently mean
  "reset to pairs.json".
- **Local telemetry writes off**: the Weave engine creates its store with
  `telemetry:false` by default, so no new rows go into the local
  `gateway_usage`, `gateway_worker_calls` or `gateway_receipts` tables and their
  read models return empty/zero shapes; task state, event history and the Swarm
  board still persist. Weave still has no outbound telemetry;
  `createFusionEngine({telemetry:true})` opts back in, while direct
  `createGatewayStore` keeps its historical `true` default. Existing rows are
  not deleted automatically.
- **Verification**: tests cover the no-default-auto behavior, empty pair tables,
  explicit-auto deletion and telemetry-off by default.

### 0.20.0 full-stack optimization (2026-12-20)

Checked against Magpie 0.1.6912–0.1.6923 (the only plugin-side change in that range is folder-plugin discovery via `magpie-plugin.json`; the plugin runtime contract, `also` routing and protocol mapping are unchanged; release 0.1.6923 is a TUI-only change (tuidrive screen-read optimization); isolated gateway smoke measured on the latest release 0.1.6923):

- **Native OpenAI Responses API**: every model declares `also: ["@ai-sdk/openai"]` alongside its existing `npm: "@ai-sdk/anthropic"` (Anthropic Messages), so Magpie relays `/v1/responses` straight to the plugin `fetch`; `/v1/models` now lists both `/v1/responses` and `/v1/messages` in `weave/<id>.native_endpoints`. New `gateway/responses-codec.mjs` normalizes requests (`instructions` / `input` / `tools` / `function_call` / `function_call_output` / `max_output_tokens`), produces Responses JSON and SSE events (`response.created` / `in_progress` / `output_item.*` / `content_part.*` / `output_text.*` / `function_call_arguments.*` / `completed` / `failed`, with monotonic `sequence_number`), and returns Responses error envelopes for malformed input, cancel/499, 503 and generic 500. Dialect detection order: explicit header/body → Responses markers → OpenAI markers → endpoint path (`/responses`, `/chat/completions`) → Anthropic default. Hosts without `also` support (or an old plugin) still get Magpie's Anthropic translation path for `/v1/responses` (verified). `compaction` / `seals` are intentionally not declared.
- **Explicit three-mode panel entry**: the Weave panel now opens with Fusion / Swarm / Advisor mode cards showing each mode's state (unconfigured / saved / draft), its saved or draft pairs with call id `weave/<id>`, and focus-on-edit links; a one-click create button appears only when that mode has no named pair yet (drafts clone the first usable pair or legacy option roles, reuse no id in the session, and take effect only after Save). Each row's workflow selector is now a three-way segmented control; added an unsaved-changes indicator, reset confirmation, loading status and narrow-screen layout.
- **Control service and engine lifecycle**: `probeFusionService` bounds connect/headers/body with one deadline; the control page template is self-checked, `Origin: null` CORS is limited to JSON APIs, errors are sanitized, and aborted/oversized bodies are handled. `dispose()` is idempotent, rejects new leases with 503, aborts active turns and drains with a bounded wait before force-closing; leases release in `onSettled`. The config signature covers `leadModel` / `workerModel` / `pairs`, route derivation is cached by signature, control-service ports fail fast on invalid values, metadata write failures are non-fatal, EADDRINUSE probes health / read-only standby with exponential backoff; SSE boundaries, late JSON errors, 499 aborts, generic 500 text, headers and content-length are hardened.
- **Backend reliability**: coordinator abort/eviction safety; session-bridge cancel classification and downstream CoW fix; storage idempotent caps, state cache, indexes, `PAUSED` opt-in and `error` column; pairs/models revision TTL caches, collision-free `engineCacheKey`, model-refresh close abort; LLM SSE incremental parsing rewritten as a cursor scan.
- **Verification**: see Tests below; isolated Magpie 0.1.6923 smoke passed 10/10 (Anthropic non-stream/stream regression, Responses non-stream/stream, multi-block upstream text merge, tool call/result round-trip, streaming tool call, error envelope).

### Magpie gateway streaming-commit adaptation (0.19.0)

Adapted to Magpie 0.1.6873 (#10269), which honors an upstream `X-Should-Retry: false` per candidate, and its remote-Magpie session cap (#10166):

- **Deferred streaming commit**: `respond(stream: true)` no longer races 0 ms and commits an SSE 200 up front. It waits for the first real body byte (the first `text_delta` or error body) or for the turn to settle/abort. Any refusal that arrives before output — however long it takes — now returns its real HTTP status, `Retry-After` / `Retry-After-Ms` / `X-Should-Retry` headers and JSON error body to the outer Magpie gateway, so #10269's "don't retry this candidate in place, other candidates may still answer" works for streaming requests too.
- **Post-commit stream boundary unchanged**: once any SSE output exists, a later failure can only end as an in-stream `event: error` (no status/header change); a normally committed stream still begins with `event: ping`, then `message_start` → content events → `message_stop`.
- **Silence keepalive belongs to the outer gateway**: the plugin sends no early ping before its first output; Magpie's own held-stream keepalive (`keepHeldAfter`, default 3 s when unset) sends SSE comments while waiting for the upstream response. If the host sets `keepHeldAfter` negative (`heldNever`), the client waits for the first real output or terminal error before receiving bytes.

### Magpie gateway retry-contract adaptation (0.18.0)

Adapted to Magpie 0.1.6860–0.1.6870 gateway model-unserved refusal caching (#2780) and its unified retry hints:

- **Header passthrough**: `httpJsonFetch` returns the upstream response headers on both buffered and SSE paths; `callMessages` parses `Retry-After` (seconds or HTTP-date), `Retry-After-Ms` (takes priority) and `X-Should-Retry` into `llm_upstream_status` error details as `retryAfterMs` / `shouldRetry` / `retryHeaders` (only that three-header whitelist).
- **Lead cooldown and terminal errors**: a switchable failure benches the route for `max(leadCooldownMs, Retry-After)` while `leadCooldownMs: 0` still disables the bench entirely. When all Lead routes fail, the terminal error keeps the last route's real upstream HTTP status and retry headers (falls back to 502 when absent).
- **Advisor / Swarm**: terminal Main and Coordinator call failures also write the real upstream status and retry headers to the response; Swarm multi-route failures propagate the last route's status and retry headers.
- **Worker retry**: the bounded transport retry honors gateway hints — `X-Should-Retry: false` or a positive `Retry-After` suppresses the retry; unhinted 5xx/timeout/unreachable still retries once.
- **OpenAI-compatible dialect**: `adaptResponse` preserves response headers (including `Retry-After` / `X-Should-Retry`) when rewriting a JSON error body, only updating `content-type` and dropping `content-length`.
- **Boundary**: once an SSE stream has started, an error can only end as `event: error` — HTTP status and headers can no longer change. Since 0.19.0, any failure before the first output returns a JSON error with the real status and retry headers.

### Magpie 0.1.6852–0.1.6855 compatibility (0.16.0)

- Localized panel `titles` and auth-method `labels` (zh / zh-TW / en); the manifest adds an inline SVG `magpie.icon`, and the provider config carries a `website` link (existing user config can override it).
- Models pass through `maxContext` only when the catalog's primary Lead entry provides a positive value greater than the pair's `limit.context` (clamped to the context range, otherwise omitted).
- Lazy-loaded panel sizing adds an optional `ResizeObserver` observing `documentElement`/`body` with per-frame coalescing; environments without it keep the previous behavior and do not throw.
- **Routing and gateway address**: internal outbound calls and the catalog refresh locate the gateway through the host-injected `MAGPIE_ADDR` (default `http://127.0.0.1:3425`; `0.0.0.0`/`[::]` normalize to loopback, unusable values keep the default). A Magpie routing-group id (`group/<id>`) works directly as a lead/worker/verifier model.
- **Session and load**: the request's `x-magpie-session` is forwarded to internal Lead/Worker/verifier calls so Magpie's route view, conversation affinity and `stays=session` routing groups follow the actual execution model; concurrency is reported per pair model id via `input.magpie.load` (`magpie.maxConcurrency = 2` is 100%, idle 0%) for "Busy models last" routing, and a host without the hook or a failing report never breaks requests. 0.1.6854 / 0.1.6855 are host-side stale-config and routing-view fixes with no new plugin contract fields.

### Magpie routing-group adaptation (0.17.0)

- **Model references**: `leadModel` / `workerModel` / pair `lead` / `worker` / `leadFallbacks` / fusion and swarm `verifierModel` accept qualified `provider/model` ids, routing-group refs `group/<id>` / `auto/<model>` (with Magpie's `:<effort>` and trailing `[1m]` suffixes), and bare group names/ids or bare model ids accepted by Magpie's `GroupFor` (e.g. `Opus anywhere`, `opus-anywhere`, `glm-5.3`). Malformed slash forms (`dumate/`, `/x`) stay rejected.
- **Catalog metadata**: `/v1/models` parsing adds a `max_context_window` fallback (`maxContext` → `max_context` → `max_context_window`). Routing-group rows supply primary-Lead context, output, `maxContext` and input modalities through suffix-stripped exact refs, bare id/name, slug, `auto-<slug>`, and display-name/slug matching; ambiguous aliases yield no entry and fall back to defaults.
- **Panel**: `group/*` and `auto/*` catalog rows are collected into a first dedicated `路由组` optgroup, while other models remain grouped by provider; hand-entered bare group names validate and save, and hints/errors match.
- **Self-loop boundary**: `weave/...` and bare `weave` (including `:<effort>`/`[1m]` suffixes), plus the pre-0.21.0 `fusion/...` and bare `fusion`, are refused. ⚠ Magpie's `/v1/models` does not expose routing-group membership, so the plugin cannot detect a group containing `weave/*` (or legacy `fusion/*`) at runtime; using such a group as Lead/Worker/verifier routes back into Weave and recurses — keep both `weave` and `fusion` out of groups used as routes.
