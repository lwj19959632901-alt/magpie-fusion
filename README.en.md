# Weave (magpie-weave)

**Weave** publishes **three multi-model workflows — Fusion, Swarm and Advisor** —
as a **Magpie provider plugin**: it serves exactly three fixed call ids,
`weave/fusion`, `weave/swarm` and `weave/advisor`, one Lead+Worker combo per
mode — the mode is the identity. A request
enters Magpie, the plugin orchestrates in-process (planning, delegation, shared
board, independent verification, tool-less advisor review), uses the client's
native tools for file/shell execution, and produces the Anthropic Messages
response itself.

**New here? Read the "Beginner's guide" section right below first.**

- Version: `0.25.1` (user-facing name **Weave**; repo/package name
  `magpie-weave`, provider id `weave`, model prefix `weave/*`; since 0.23.0
  configuration lives only in Magpie's Weave plugin options — the legacy
  `~/.magpie-fusion/pairs.json` and the legacy option keys are never read, see
  the severance below.)
- Runtime: Node.js >= 22.5 (built-in `node:sqlite`, zero third-party dependencies)
- License: Apache-2.0

## Beginner's guide (start here)

**What is Weave?** It is a Magpie provider plugin. Once installed and configured, your client's model list gains three names you can pick like any other model:

- `weave/fusion`
- `weave/swarm`
- `weave/advisor`

They are not three new AI models; they are three **multi-model workflows**. Picking one tells Weave how to make models work together. Which two models each mode uses is up to you in the Weave panel in Magpie.

### What is the difference between the three modes?

| | `weave/fusion` | `weave/swarm` | `weave/advisor` |
| --- | --- | --- | --- |
| In one line | A strong model plans and reviews; a cheaper model does the work | Split the work into pieces, run them in parallel, verify independently | The main model does the work; a tool-less advisor reviews |
| The two slots in the panel | Lead (plan/review, read-only) + Worker (executes) | Coordinator (read-only) + default Worker model (named workers) | Main (does the work) + Advisor (consultant, no tools) |
| Who edits files / runs commands | Worker | the named Workers (parallel, separate contexts) | Main itself |
| Who checks the result | Lead accepts; an optional Verifier runs the frozen checks | Coordinator judges; an independent Verifier checks each worker automatically | Advisor only gives advice from the transcript |
| Good for | One coding task: fix a bug, add a feature, refactor, write tests — strong model guards, cheap model works | Work that splits into independent parts (multiple files/modules) run in parallel and verified | Doing the work yourself while keeping a "second opinion": designs, writing, long tasks |
| Avoid when | Pure Q&A, one-line edits (a plain model is faster and cheaper) | Short or tightly coupled tasks (the splitting overhead does not pay off) | Simple tasks that need no second opinion |
| Extra models called | Lead + Worker (+ Verifier) | Coordinator + every Worker + Verifier | Main (+ Advisor per review) |

### What each mode does (in plain words)

**Fusion — the strong Lead directs, the Worker acts.** Two models hand off in one conversation: the **Lead** (the panel's Lead slot) is read-only — it understands the request, splits it, delegates a work order to the Worker and finally accepts or rejects; the **Worker** (the Worker slot) calls your client's native tools (read/write files, run commands), does the work and submits a report. When a work order carries verification commands, an independent **Verifier** model runs them and reports `verified` / `failed` / `unverified` back to the Lead. **This is the most common mode — try it first.**

**Swarm — the Coordinator splits the work, named Workers run in parallel, a verifier checks them.** The **Coordinator** (the Lead slot) is read-only: it splits the task into named workers, coordinates them over a shared board and makes the final verdict. Every **Worker** has its own context and writable paths (`allowedPaths`), up to `maxWorkers` run at once, and when a worker finishes an independent **Verifier** checks it (pass / fix / needs_human; automatic rework when needed). Good for several unrelated pieces that can be done at the same time.

**Advisor — the Main model works, a tool-less advisor reviews.** **Main** (the Lead slot) owns every client tool (writes and shell included) and does the work itself; **Advisor** (the Worker slot) has no tools at all — it reads the conversation snapshot and returns text advice, stays silent by default (`NO_CONCERNS`), and never fails the turn on timeout or unavailability (fail-open). Two ways to use it: `on_demand` (default — Main consults the advisor when it needs to) and `proactive` (an automatic review every N steps plus a final review before delivery).

### Which one should I pick? (30-second decision)

1. Just a question / a one-line edit → **no Weave needed**; pick a plain model.
2. A coding task where a strong model should guard but not write → `weave/fusion`.
3. Work that splits into independent pieces and needs independent verification → `weave/swarm`.
4. You want the current model to do the work with a second opinion around → `weave/advisor` (turn on `proactive` for automatic reviews).
5. Not sure → start with `weave/fusion`.

### How to call it (5 steps)

> Requires Magpie running on this machine (gateway default `http://127.0.0.1:3425`) and your client connected to Magpie.

1. **Install (once)**: `magpie plugin add github:lwj19959632901-alt/magpie-weave`
2. **Sign in once**: `magpie plugin login weave`, or in the Magpie UI open Weave → "Local Weave (no key needed)".
3. **Restart Magpie once** (first install only).
4. **Configure a mode**: open the Weave panel in Magpie (the provider editor). The three columns are Fusion / Swarm / Advisor: pick a Lead and a Worker model in the column you want (they may be the same; shown as 〃 = follow), then click "Apply" in that column's header. **Only configured and enabled modes register in the model list.**
   - Note: in the `advisor` column, the **Lead slot is the working model (Main)** and the **Worker slot is the tool-less Advisor**.
5. **Call it**: pick `weave/fusion`, `weave/swarm` or `weave/advisor` in your client's model selector and chat as usual — or call the Magpie API directly with `model` set to one of the three ids:
   - Anthropic Messages: `POST http://127.0.0.1:3425/v1/messages`
   - OpenAI Chat compatible: `POST http://127.0.0.1:3425/v1/chat/completions`
   - OpenAI Responses: `POST http://127.0.0.1:3425/v1/responses`

   Check registration with `curl http://127.0.0.1:3425/v1/models | grep weave`.

> Editing a mode needs no restart: clicking "Apply" reloads the plugin and refreshes the model list automatically; an in-flight request finishes on the old config and the next one uses the new one.

### FAQ (for newcomers)

**Q: Are these three new models?** No. They are three fixed call ids of workflows. The actual models are the Lead / Worker pairs you assign per mode in the Weave panel.

**Q: Why don't I see `weave/fusion` in the model list?** Only configured and enabled modes register. Open the Weave panel and pick a Lead and Worker in that column, then click "Apply".

**Q: I picked `weave/fusion` and got a 400 (`weave_mode_not_configured`)?** The mode is not configured or is disabled — configure and enable it in the panel. Weave accepts only the three fixed call ids; old custom ids are gone.

**Q: Can Lead and Worker be the same model?** Yes — the Worker then follows the Lead (shown as 〃 in the panel).

**Q: Can all three modes be enabled at once?** Yes, they are independent. "Disabled" in the state row keeps the config and unregisters the call id; "Clear" (two-step confirm) removes the mode's config.

**Q: Is it slower or more expensive than a plain model?** Yes — a Weave turn calls several models (see the table above). To save cost: put stronger models in the thinking slots (Lead / Coordinator / Advisor) and a faster, cheaper model in the Worker slot; skip Swarm for short tasks.

**Q: Does Weave send my data anywhere else?** No. The plugin itself makes no outbound calls and has no telemetry; model calls go through your local Magpie gateway to the models you chose in the panel. Local state (tasks, events, board) lives in local SQLite (`~/.magpie-fusion/`).

**Q: Which clients and protocols are supported?** Any client connected to Magpie. Native support: Anthropic Messages (default), OpenAI Chat Completions compatible, and OpenAI Responses (`/v1/responses`). File/shell tools are executed by your client's native tools; the Weave plugin never runs commands itself.

**Q: Do images work?** Yes — public http(s) image URLs and base64 `data:` images reach the Lead; local/private/reserved addresses become placeholder text and are not forwarded. Whether a model accepts images also depends on the input modalities Magpie declares for it.

**Q: Where is the configuration stored?** Only in Magpie's Weave plugin option `options.pairs` (since 0.23.0). The old `~/.magpie-fusion/pairs.json` and old option keys are never read — re-pick the combos in the panel once after upgrading.

**Q: What do the words in the panel mean?** See the glossary below.

### Glossary

| Term | Meaning |
| --- | --- |
| Lead | The panel's Lead slot: planner/reviewer (Fusion's Lead, Swarm's Coordinator and Advisor's Main all go here) |
| Worker | The panel's Worker slot: executor (Fusion's Worker, Swarm's default worker model, Advisor's advisor model) |
| Coordinator | Swarm's Lead: splits the task, coordinates the board, owns the verdict |
| Main | Advisor's working model (the Lead slot) |
| Advisor | Advisor's tool-less consultant (the Worker slot) |
| Verifier | Independent verifier: shell tools only, runs the frozen verification commands (fusion/swarm optional `verifierModel`, defaults to the Worker route) |
| work order | The formal task brief from the Lead to the Worker (goal, allowed paths, verification commands, ...) |
| allowedPaths | Paths the Worker may write; out-of-scope writes are rejected at runtime, and repeated violations pause the task |
| frozen checks | Verification commands fixed at delegation time; the Worker cannot change them; the verifier runs them as-is |
| verification result | `verified` / `failed` / `unverified`, recorded by the Verifier and the Lead |
| routing group | A Magpie model-group reference (`group/<id>`, `auto/<model>` or a group name) usable in the Lead/Worker slots — keep weave itself out of groups you use as routes |

## Workflows (technical details)

| workflow | `lead` slot | `worker` slot | extra model | `workflowOptions` |
| --- | --- | --- | --- | --- |
| `fusion` (default) | **Lead**: strong model, read-only planning/delegation/review | **Worker**: persistent executor, submits reports | optional `verifierModel` (defaults to the Worker route, shell-only tool face; a strong verifier model is recommended) | `maxVerifierSteps` (default 12, clamp 1–64), `verifierModel` |
| `swarm` | **Coordinator**: read-only planner, splitter, board moderator, verdict owner | **Default Worker model** for named workers with isolated contexts and `allowedPaths` | optional `verifierModel` (defaults to the Worker route) | `maxWorkers` 3, `verifierMode` `auto\|off`, `maxWorkerSteps` 60, `maxReverify` 2, `maxReworkRounds` 3, `maxCoordinatorSteps` 64 |
| `advisor` | **Main**: owns all client tools (writes and shell included), does the work and delivers | **Advisor**: **tool-less**, reads a transcript snapshot and returns text advice | — | `mode` `on_demand\|proactive`, `reviewEverySteps` 10, and more (see below) |

- **Fusion**: keeps the five-tool Lead face (write tools excluded in code).
  0.15 adds a **fresh-context verifier lane** (on a completed `implement` report
  with non-empty frozen `checks`, a shell-only verifier executes the checks
  through client tools and submits `fusion_submit_verification`; Lead accepts
  read `verified`/`failed`/`unverified`, and a `failed` accept needs a
  substantive override while the recorded state stays `failed`) and a
  **delegation loop breaker** (3rd identical normalized digest warns, 5th is
  refused with zero side effects; reset only on a new user turn). Since 0.23.3
  a non-empty `allowedPaths` list on an `implement` order is enforced at
  runtime: out-of-scope write calls reject the whole step (the error result
  feeds the Worker loop), three consecutive rejections fuse the delegation with
  `task/paused(path_gate_violation)`; an empty list sets no gate, and
  `explore`/`text` orders get write tools stripped from the Worker face at
  construction. Parameter-level check, not an OS sandbox (same semantics as the
  Swarm path gate): shell commands and diff-style patches (apply_patch/patch)
  have no statically extractable path, so they are not blocked but leave an
  `out_of_scope_shell_warning` / `unguarded_write_warning` receipt and log
  line; native client permissions remain the real boundary.
  Since 0.24.0 the Worker brief also carries the Lead's pre-delegation exploration trace (narration, read-only client tool calls and their results; 12000-byte budget keeping the newest; re-sent when a rework rebuilds the Worker; no section when there was no exploration).
- **Swarm**: Coordinator (`swarm_spawn`/`swarm_wait`/`swarm_post`/`swarm_read`/
  `swarm_verify`/`swarm_finish`/`fusion_read_state` + read-only client tools)
  spawns named workers with frozen briefs, `allowedPaths`, `checks` and
  `dependsOn` DAG validation; waves run up to `maxWorkers` concurrently with a
  path gate rejecting out-of-scope writes (shell and path-less diff writes only
  warn via `out_of_scope_shell_warning` / `unguarded_write_warning`, leaving
  native client permissions as the boundary); workers share a board persisted in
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
- **Advisor**: Main keeps every native client tool (writes and shell included).
  `on_demand` (default) adds a no-argument internal tool
  `fusion_consult_advisor`; calls are intercepted, a transcript snapshot is sent
  to the tool-less Advisor, and its advice returns as an internal `tool_result`.
  `proactive` hides the tool and instead triggers a mid-run review every
  `reviewEverySteps` Main steps (parallel tool calls count as one) plus a final
  delivery review; delivery is buffered so an unreviewed final answer is never
  streamed early, and concerns are injected as `<advisor-review>` until
  `maxDeliveryReviews` is reached. Advisor calls send no tools, default to
  silent `NO_CONCERNS`, fail open on timeout/unavailable, truncate oversized
  snapshots/advice, and record usage in the separate `advisor` bucket.

## Install (Magpie plugin)

The repository root `package.json` is the Magpie plugin package (`main` points
to `gateway/plugin/index.mjs`; the `magpie` manifest is named `Weave`):

```bash
# 1. Install into Magpie (the GitHub repo; Bun puts it into ~/.config/magpie/plugins)
magpie plugin add github:lwj19959632901-alt/magpie-weave

# 2. Log in once (even the keyless method needs an account entry)
magpie plugin login weave
# or in the Magpie UI: Weave -> "Local Weave (no key needed)"

# 3. Restart Magpie once; mode edits after that need no restart
```

After installing, once at least one mode is configured and enabled in the Weave
panel, `curl http://127.0.0.1:3425/v1/models | grep weave` should
list the corresponding fixed call ids such as `"id":"weave/fusion"` (only the
three mode ids exist; only configured and enabled modes register). Full documentation (Chinese) lives in
[README.md](README.md) and [gateway/plugin/README.md](gateway/plugin/README.md).

## Configuration (options)

Configuration lives only in Magpie's Weave plugin option `options.pairs` (the
combo-table array): the panel saves through the native `options.set`, and the
host reloads the plugin and refreshes the model list on its own — no restart,
no "refresh models" click. The 0.22 `~/.magpie-fusion/pairs.json`,
`servicePort` and the legacy `leadModel`/`workerModel` option keys are never
read (no migration, no backup; see the severance in the 0.23.0 section). All
model references accept qualified `provider/model` ids, routing-group refs
(`group/<id>` / `auto/<model>`, optional `:<effort>` / `[1m]`), or bare group
names/ids accepted by Magpie's `GroupFor` (e.g. `opus-anywhere`), reused as
the two model slots per mode.

The canonical shape the panel writes (`id` always equals its mode, fixed
order; synthetic example data):

```json
{
  "pairs": [
    { "id": "fusion", "lead": "dumate/kimi-k31", "worker": "workbuddy/hy4flash" },
    { "id": "swarm", "lead": "dumate/kimi-k31", "worker": "workbuddy/hy4flash",
      "workflow": "swarm",
      "workflowOptions": { "maxWorkers": 3, "verifierModel": "dumate/kimi-k31" } },
    { "id": "advisor", "lead": "workbuddy/hy4flash", "worker": "dumate/kimi-k31",
      "workflow": "advisor",
      "workflowOptions": { "mode": "proactive", "reviewEverySteps": 10 },
      "enabled": false }
  ]
}
```

| field | meaning |
| --- | --- |
| `id` | always the mode name (`fusion`/`swarm`/`advisor`); not user-editable |
| `lead` | the Lead / Coordinator / Main model (required, non-empty) |
| `worker` | the Worker / default named-worker / Advisor model (required, non-empty; equal to `lead` means "follow", shown as 〃 in the panel) |
| `enabled` | written only as `false`; absent means enabled |
| `workflow` | the mode; absent/empty means `fusion`, only non-fusion rows write it |
| `workflowOptions` | per-workflow known keys, clamped, unknown keys dropped and logged; see the Workflows table |

- Engine and panel share one admission rule: only rows with `id === workflow`
  serve and show; anything else (a hand-edited `auto`, an id/workflow
  mismatch, an unknown id) is dropped with one log line.
- The 0.22 per-pair strategy fields (timeouts/steps/cooldown/budget/tools/
  `clientLabel`/`contextLimit`/`outputLimit`/`leadFallbacks`) are built-in
  constants again; hand-edited ones are ignored.
- A non-empty fusion/swarm `workflowOptions.verifierModel` must be a routable model
  ref that does not point at `weave` itself.
- The workflow and the normalized options are part of the engine cache key,
  so a change takes effect on the next request while in-flight requests drain
  on the old engine. Model display names use the workflow prefix
  (`Fusion · ...`, `Swarm · ...`, `Advisor · ...`); only configured and
  enabled modes register models.

**Usage (the Weave panel, provider editor)**: the three-column ledger — click
a cell to pick a model (one roaming native `<select>` for the whole page;
when the model catalog is not generated yet the cell becomes a text field so
you can type a `provider/model` or group name), "Apply" in a column head
saves that column (the save reloads the plugin and the model list
automatically and in-flight requests finish; "Revert" drops the draft),
click a call id to copy it, pick "Disabled" in the state row to unregister a
call id while keeping the combo, and "Clear" (a two-step confirm) removes the
mode — clearing the last configured mode is refused with an explanation. An
empty table means unconfigured and the panel never saves one.

**Pairing advice** (the role slots are the cost-routing knobs: the worker and
advisor slots save the most with a faster, cheaper model): Fusion = a strong
Lead with a much cheaper Worker; Swarm = a Coordinator good at splitting and
judging plus workers that execute slices independently (give the verifier a
different model than the workers so it stays adversarial — it follows the
Worker route by default, and a model verifying its own output tends to let
its own mistakes pass; a stronger model is a good pick); Advisor = a fast
Main doing the work plus a strong tool-less Advisor reviewing it (the two can
swap price/capability, depending on who should act and who should judge).
Short tasks and tightly coupled coding do not need a Swarm: the splitting,
board and arbitration overhead does not pay for itself there — Fusion or
Advisor is enough.

The self-loop sentinel refuses `weave/...`, bare `weave`, legacy `fusion/...`
and bare `fusion` (including `:<effort>`/`[1m]` suffixes) for `lead`/`worker`
and a fusion/swarm `verifierModel`, both at construction and before every outbound
HTTP write. Outbound calls follow the host's `MAGPIE_ADDR` (default
`http://127.0.0.1:3425`) over `node:http`.

## Tests

```bash
node --test test/*.test.mjs                        # engine and workflow layer
cd gateway/plugin && node --test test/*.test.mjs   # plugin layer
```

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

### 0.25.1 Simplification, fix and property tests (2026-12-23)

- **Per-turn plugin overhead 11.5ms → 2.8ms (4.1×; 200-turn fake-model benchmark)**: since 0.25.0 the receipt snapshot did a `readFileSync` compare before every atomic write (a Windows read ~6.5ms, 85% of plugin overhead). `receipts.mjs` now remembers the last content written by this process per path and ensures the directory once — same content only checks existence, different content writes without reading first.
- **Fix `normalizePath` non-idempotence for drive-like relative paths** (counterexample found by the new property tests: `".\C:"` → `"C:"` → `"C:/"`): a relative path whose first segment is `C:` now renders with a `./` prefix, so a second call no longer re-reads it as the drive root.
- **Dead-code and duplicate-doc cleanup**: removed the 1,073-line legacy state layer in `src/state.mjs` (only `openDb`/`withTransaction`, 57 lines, remain since `store.mjs` grew its own tables), two one-off scripts in `scripts/` (214 lines), the test-only `adminSnapshot` API (120 lines), and the plugin README changelog duplicated from the root README (837→644 lines).
- **Property tests**: added `test/gateway-properties.test.mjs` (19 seeded property/invariant tests: path-gate boundaries and traversal, verbatim requirement quotes, delegation digest stability, exploration-trace byte budget, tool-face write exclusion, stop_reason mapping, context elision never touching recent/protected results, reducer guards, workflowOptions idempotence).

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
