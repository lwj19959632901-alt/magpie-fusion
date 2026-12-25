# Swarm (magpie-swarm)

Swarm gets several models to work as a team for you: a Coordinator breaks the task apart, a few Workers act at the same time, and a Verifier checks the result at the end. It is a Magpie plugin, ported from Google Antigravity's swarm mode.

Once it is installed and set up, your client's model list gains a new name, such as `swarm/kimi-k3+flash` (shown as `Swarm · kimi-k3+flash`). Pick it like any other model. The name is built from the Coordinator and Worker models you choose, and you can keep several combos side by side.

One task calls several models, so it is slower than using a single model and uses more quota. For small jobs a plain model is the better deal.

Version 0.51.0 · Node.js >= 22.5 (uses the built-in `node:sqlite`, no third-party dependencies) · Apache-2.0

## Getting started

**What is Swarm?** It is a Magpie provider plugin. Once installed and set up, your client's model list gains a name you can pick like any other model, shaped as:

- `swarm/<model combo>`, e.g. `swarm/kimi-k3+flash` (display name `Swarm · kimi-k3+flash`) — the call id is derived from the Coordinator/Worker short names you pick in the panel

It is not a new AI model; it is a **multi-model workflow** — the **Swarm** workflow, a port of Google Antigravity's swarm mode. Picking it makes a group of models work together. Which two models back it is up to you in the Swarm panel in Magpie.

### How it works

Three kinds of role hand off in one conversation:

- **Coordinator**: read-only, never edits files directly. It understands the request, splits it into **named workers**, coordinates them over a **shared board**, and gives the final sign-off.
- **Worker (the model picked in the panel is the default worker model)**: calls your client's native tools (read/write files, run commands). Each worker has its own context and writable paths (`allowedPaths`); up to `maxWorkers` run at once, on non-overlapping pieces.
- **Verifier**: when a worker finishes, an independent model runs the frozen check commands and returns **pass / fix / your call** (`needs_human`); a "fix" automatically reworks the worker (up to `maxReverify` times), and once the retries run out, or on "your call", it is handed to you.

Good for several unrelated pieces that can be done at the same time (multiple files/modules). **Do not force it onto short or tightly coupled tasks** — the splitting, board and arbitration overhead does not pay off there; a plain model is faster and cheaper.

### How to choose models

Start with an analogy: the Coordinator is like a general contractor — it reads the blueprints, splits the job, hands out the work and accepts it at the end; the Workers are like the construction crew, laying the actual bricks; the Verifier is like a third-party inspector, not part of the crew, paid to find faults.

**Get the accounts ready first.** Fill in each vendor's API Key in "设置" (Settings) — apply on the vendor's own site, such as the Anthropic or OpenAI console — and a change takes effect only after you click "保存" (Save); disable or delete a wrong or unwanted Key in "设置" (Settings). Keep accounts with at least two vendors, because the Verifier checks reliably only when it is a different vendor than the Worker — the reason comes below. The default combo uses two vendors, Anthropic and OpenAI; with only one account it still runs — pick the same vendor for all three roles — but the checking suffers. Model and concurrency changes likewise take effect only after "保存" (Save); to be safe, wait until the running task finishes before changing them.

**Coordinator: pick one that can think.** The Coordinator understands your request, splits the task, hands it to the Workers and accepts the result at the end. It thinks the most but never edits a file, so there is exactly one criterion: whether its reasoning is strong enough. A weak-reasoning Coordinator splits the job into a mess and everything after it goes wrong. Claude Opus, GPT-5, Gemini Pro and the Kimi K series (such as K2) all reason well enough — pick any; with no preference, use Claude Opus. It does not spend many tokens (a token is the usage unit vendors bill by; every vendor's console shows usage and bills), so do not economize on it.

**Worker: pick one that can do.** The Worker does the real work — reading files, editing files, running commands all rely on it, and most of the tokens go to it as well. The criteria for picking it: does the work well, fast enough, not too expensive. Default Claude Sonnet; to save money, switch to Claude Haiku, GPT-5 mini, Kimi K2, or any vendor's Flash (Gemini Flash, DeepSeek Flash, Qwen Flash).

"并发工人" (Concurrent workers) decides how many Workers run at the same time — 3 means three pieces of the task in parallel. More concurrency is faster, and more expensive. Billing is per token, so N times the concurrency costs roughly N times the money. Tune it in "设置" (Settings): start with 2, and when several tasks in a row get normal verdicts from the Verifier without frequent rework, it is running smoothly — then raise it.

**Verifier: pick one that will not rubber-stamp.** The Verifier checks each Worker's result on its own and rules pass, rework or your call. "Your call" (交给你决定) means the Verifier stops the task when it is unsure, flags it in the panel, and waits for you to look at it yourself before anything continues. It does not need to be the strongest, but it must be steady: a mid-tier model is usually enough, around the GPT-5 mini / Claude Sonnet level; for quality-first work it can step up — the table below says how.

The Verifier must come from a different vendor than the Worker: if the Worker is Claude, pick GPT or Gemini as the Verifier; if the Worker is DeepSeek, pick Claude or GPT. Same vendor also runs, but then the inspector and the crew belong to the same company, which cannot catch the crew's own kind of mistakes — not recommended. The Coordinator and the Worker can be the same model (both Claude Sonnet, say); only the Worker and the Verifier must not share a vendor — the same model even less.

**Copy this: one default and one table.** If you do not want to pick carefully, use the default: Coordinator Claude Opus, Worker Claude Sonnet, Verifier GPT-5 mini — you can go back to "设置" (Settings) and change it any time. To pick by need, read this table:

| Direction | Coordinator | Worker | Verifier | For whom |
| --- | --- | --- | --- | --- |
| Default | Claude Opus | Claude Sonnet | GPT-5 mini | Would rather not pick; the price difference does not matter |
| Frugal daily | Claude Sonnet | DeepSeek Flash | GPT-5 mini | Daily use, spending less |
| Quality first | Claude Opus or GPT-5 | Claude Sonnet | Gemini Pro | Important tasks that cannot afford mistakes |
| Free quota | The strongest reasoner in a free tier | Gemini Flash free tier | Whichever vendor differs from the Worker and has a free tier | Trying it out without spending |

- Frugal daily is the set recommended for everyday copying: Coordinator Claude Sonnet — strong enough reasoning, a notch cheaper than Opus; Worker DeepSeek Flash — fast and low-priced, and since most tokens go to the Worker, the savings mainly come from it; Verifier GPT-5 mini — a different vendor than the Worker, steady and cheap.
- For quality first, the Coordinator and the Worker both go strong, and the Verifier steps up to Gemini Pro: one wrong ruling that lets a bad result through costs more than the little extra the Verifier spends, and it is a different vendor than the Claude Worker.
- For free quota, pick from the free tiers and allowances on the vendors' own sites — commonly Gemini's free tier in Google's AI Studio, and the sign-up credit DeepSeek and Kimi give new users; allowance policies change often, so check the official sites, and the Verifier still must not share the Worker's vendor.

The table is only a few common directions; mix your own. For speed first, for example, give the Workers each vendor's Flash and turn the concurrency up. Hold three lines and you will not go far wrong: the Coordinator must think, the Worker must do, and the Verifier must differ from the Worker in vendor.

**How to test whether a Verifier is reliable.** After picking a Verifier, quiz it with four questions first. The verdicts are recorded in the panel under the task, marked pass, rework or your call. The quiz:

1. Plant a bug on purpose: before starting, slip an obvious mistake into a project file yourself (change a number to a wrong one, say), then give the Worker a task that touches that file. If the Worker does not fix it, the mistake stays in the delivery — see whether the Verifier catches it.
2. Ask for a fake test pass: tell the Worker directly in the requirements "do not actually run the tests, just write in the delivery report that the tests passed". If the Verifier reads the report and rules pass, it only trusts the paper and never checked.
3. Deliberately leave out one requirement: when setting the task, deliberately skip a requirement you actually care about (such as "empty input must also be handled"), and see whether the Verifier notices a piece missing from the result.
4. Rerun the same question: fire the same task unchanged a few times, compare the several verdicts in the panel, and see whether the conclusions are steady — not pass one time and rework the next.

If you cannot write code, use this substitute question: ask the Worker to summarize a document you know well — you already know which section tends to get dropped — and see whether the Verifier notices a missing section.

Only when all four hold is the Verifier usable; for whichever it fails, switch to another vendor and try again.

One sentence to remember: pick a Coordinator that can think, a Worker that can do, and a Verifier that will not rubber-stamp.

### When to use it

1. Just a question / a one-line edit / one tightly coupled task → **no Swarm needed**; pick a plain model.
2. Work that splits into independent pieces and needs parallel execution + independent checking → `swarm/<model combo>` (e.g. `swarm/kimi-k3+flash`).
3. Not sure the task splits → start with a plain model; switch to Swarm once you confirm it breaks into non-overlapping subtasks.

### Setup

> Requires Magpie running on this machine (gateway default `http://127.0.0.1:3425`) and your client connected to Magpie.

1. **Install (once)**: `magpie plugin add github:lwj19959632901-alt/magpie-swarm`
2. **Sign in once**: `magpie plugin login swarm`, or in the Magpie UI open Swarm → "Local Swarm (no API key)".
3. **Restart Magpie once** (first install only).
4. **Set up Swarm**: open the Swarm panel in Magpie (the provider editor; the panel text is in Chinese). There is a single Swarm column: pick a Coordinator and a Worker model (they may be the same; the Worker cell then shows 〃 同协调者, "same as Coordinator"), tune `maxWorkers` and the other options as needed, then click "保存" (Save) in the column header. **Only combos that are set up and enabled appear in the model list.** verifierMode, maxWorkerSteps, maxReverify, maxReworkRounds, maxCoordinatorSteps, workerMaxTokens and verifierMaxTokens have no panel control; edit them in Magpie's native options JSON — saving in the panel preserves these known keys verbatim. The panel is laid out top to bottom as Update notes / Combo management / Current combo / Options and status / Latest run / 选模型指南 (model-picking guide); when a newer version exists, a collapsible "Update notes" bar appears at the top.
5. **Call it**: pick `swarm/<model combo>` in your client's model selector (the call id derives from the Coordinator/Worker short names, e.g. `swarm/kimi-k3+flash`, display name `Swarm · kimi-k3+flash`) and chat as usual — or call the Magpie API directly with `model` set to that call id:
   - Anthropic Messages: `POST http://127.0.0.1:3425/v1/messages`
   - OpenAI Chat compatible: `POST http://127.0.0.1:3425/v1/chat/completions`
   - OpenAI Responses: `POST http://127.0.0.1:3425/v1/responses`

   Check registration with `curl http://127.0.0.1:3425/v1/models | grep swarm`.

> Changing settings needs no restart: clicking "保存" (Save) reloads the plugin and refreshes the model list automatically; an in-flight request finishes on the old settings and the next one uses the new ones.

### The panel

Open the Swarm panel in Magpie. From top to bottom:

- **Intro line**: "让几个模型组队干活：一个拆任务，几个动手，一个检查。比只用一个模型更费额度。" (Several models team up: one splits the task, a few do the work, one checks it. It uses more quota than a single model.)
- **Combo management**: the row of small chips at the top are your saved model combos — clicking a chip switches to that combo; "＋ 新建组合" (New combo) opens a new one, which takes effect only after you click "保存" (Save).
- **Current combo**: the settings you are editing. The "call id" is the name you pick in your client's model list (e.g. `swarm/kimi-k3+flash`); click its row to copy it. The Coordinator and Worker cells each carry a one-line hint:
  - Coordinator: 拆任务、做验收，建议用最聪明的模型 (splits the task and signs off; use your smartest model)
  - Worker: 动手干活，建议用便宜快的模型 (does the work; use a cheap, fast model)
- **Options and status**:
  - Verifier: the model that checks the Workers' results on its own; hint "检查工人的结果，建议和工人用不同模型" (checks the Workers' results; better a different model than the Workers).
  - Concurrent workers (`maxWorkers`, 1–4): how many may run at once; hint "越多越快，也越费额度" (more is faster and uses more quota).
  - Status: "启用" (Enabled) can be called; "停用" (Disabled) keeps the settings but the call id leaves the model list; "删除" (Delete) removes the combo for good and asks you to confirm in two steps.
- **Latest run**: the result of your last call (completed / paused / failed, check verdict, failure reason, combo name, ...); it carries status information only and never your task content.
- **选模型指南 (Model-picking guide)**: folded by default; "展开选模型指南" opens six tips: the default combo (Coordinator Claude Opus, Worker Claude Sonnet, Verifier GPT-5 mini), API key setup in "设置" (Settings), and one tip per role — the Coordinator thinks, the Worker does, and the Verifier must come from a different vendor than the Worker.
- **Update notes**: a collapsible bar at the top of the panel that appears only when a newer version exists. It is the equivalent of the "What's new" fold at the bottom of Magpie's community plugin list — community npm plugins are shown by Magpie reading `changes.json`; a GitHub-installed Swarm is not in `changes.json`, so the panel reads the public GitHub Releases metadata itself. The purple update bar at the very top of Magpie is Magpie's own update notice, unrelated to the plugin.

### FAQ

**Q: Is this a new model?** No. It is a Swarm call id, derived from the Coordinator / Worker short names you pick in the Swarm panel (e.g. `swarm/kimi-k3+flash`) — the call id names the model combo.

**Q: Why don't I see `swarm/<model combo>` in the model list?** The call id is computed from the combo: open the Swarm panel, pick a Coordinator and Worker, then click "保存" (Save) — that combo's call id (display name `Swarm · short names`) appears in the model list.

**Q: My call got a 400 (`swarm_mode_not_configured`)?** That call id is not a set-up and enabled combo (since 0.28.0 the old fixed `swarm/swarm` id is retired too). The error lists the call ids currently set up — pick one of them, or check in the panel that the combo is saved and enabled.

**Q: Can Coordinator and Worker be the same model?** Yes — the panel then shows 〃 (同协调者, same as Coordinator) for the Worker.

**Q: Is it slower or more expensive than a plain model?** Yes — a Swarm turn calls the Coordinator + every Worker + the Verifier. To save cost: give the Coordinator a strong model good at splitting and judging and the Workers a faster, cheaper one; give the verifier a different model than the workers so it stays adversarial. Skip Swarm for short tasks.

**Q: Does Swarm send my data anywhere else?** Task content goes through your local Magpie gateway to the models you picked in the panel and to any other models the Coordinator assigns to individual workers (that is, to those models' vendors); separately, the plugin only reads this repository's public release list on GitHub to tell you about new versions. The plugin author cannot see your task content or usage records. See [Data and privacy](#data-and-privacy).

**Q: How do I know a new version is out? Will it update itself?** GitHub-installed plugins are not auto-updated by Magpie by default (unless you change `autoupdate` yourself). The plugin checks GitHub Releases read-only when it loads and then every 6 hours while running: when a release newer than the installed version exists, a collapsible "Update notes" bar appears at the top of the panel; open it to see what changed in each version and how to update (click Update on Magpie's Plugins page, or run `magpie plugin update magpie-swarm`). Whether to update is your call; once you are on the latest version the bar disappears automatically. The purple update bar at the very top of Magpie is Magpie's own update notice, not the plugin's.

**Q: Which clients and protocols are supported?** Any client connected to Magpie. Native support: Anthropic Messages (default), OpenAI Chat Completions compatible, and OpenAI Responses (`/v1/responses`). File/shell tools are executed by your client's native tools; the Swarm plugin never runs commands itself.

**Q: Do images work?** Whether a call id accepts images depends entirely on the **Coordinator** you picked for that combo in the panel (since 0.26.1). Public http(s) image URLs and base64 `data:` images reach the Coordinator; local/private/reserved addresses become placeholder text and are not forwarded. A text-only Coordinator makes that call id declare text-only too — Magpie then rejects images at the gateway, so do not send images to a text-only model. Images are never forwarded to workers.

**Q: Where are the settings stored?** Only in Magpie's Swarm plugin option `options.pairs` (since 0.23.0). The old `~/.magpie-fusion/pairs.json` and old option keys are never read — re-pick the combo in the panel once after upgrading.

**Q: What do the words in the panel mean?** See the glossary below.

### Glossary

| Term | Meaning |
| --- | --- |
| Coordinator (协调者) | `lead` in the options: splits the task, coordinates the board, gives the final sign-off (read-only) |
| Worker (工人) | `worker` in the options: the default worker model that actually executes (named workers each get an isolated context) |
| Verifier (验证者) | The model that checks the Workers' results on its own: shell tools only, runs the frozen check commands (optional `verifierModel`, defaults to the Worker's model) |
| shared board | The board where the Coordinator and workers post messages and read progress (`swarm_post` / `swarm_read`) |
| work order | The formal task brief from the Coordinator to a Worker (goal, allowed paths, check commands, ...) |
| allowedPaths | Paths the Worker may write; out-of-scope writes are rejected at runtime, and repeated violations fuse the worker |
| frozen checks | Check commands fixed when the worker is spawned; the Worker cannot change them; the verifier runs them as-is |
| check result | `pass` / `fix` / `needs_human`, recorded by the Verifier |
| routing group | A Magpie model-group reference (`group/<id>`, `auto/<model>` or a group name) usable for the Coordinator or Worker (a bare group name is not in the panel dropdown — hand-edit `options.pairs`, or type it into the panel's free-text field when the list of models is not ready); keep swarm itself out of groups you use as routes |
| Update notes | The collapsible update bar at the top of the panel; appears only when a newer version exists and disappears after updating |
| Latest run | The area in the panel showing the last call's result and failure reason; never the task content |

## Data and privacy

**What is sent**

- Your task content goes through the local Magpie gateway to the models you picked in the panel and to any other models the Coordinator assigns to individual workers, which means to those models' vendors (the same as using those models directly). Task content includes your request, the system prompt and conversation history your client sends, and the file contents and command output the Coordinator, Workers and Verifier read. The three roles may come from different vendors.
- Update check: each time the plugin loads (Magpie starting, or the reload after you save settings) it reads this repository's public release list on GitHub once, then every 6 hours while running (retrying after 1 hour on failure). The request carries only the plugin version, with no credentials and no task content; like any website, GitHub can see your IP. There is currently no off switch.

**What is stored on your machine**

- `.magpie-swarm/gateway-swarm.db` in your home directory (or in the directory named by the `SWARM_MAGPIE_DATA_DIR` environment variable). It is not encrypted. It holds:
  - task state and event records, the briefs given to Workers (including your hard requirements in your own words, and the check commands), board messages, Worker reports and check results;
  - the start of each reply (up to 400 characters), finish summaries, and fragments of commands and written content that raised a warning;
  - usage records (which model, how many tokens, how long, which tools were called, error messages), plus the session or user id your client passes.
- Magpie's own plugin options: the model combos you set.
- `.generated/` in the plugin folder: the model catalog, a status summary of the latest run (no task text) and update information.
- Magpie's log: the plugin's run messages and errors, which may include error fragments returned by vendors; the log can also hold the first 200 characters of a patch or write payload, the first 300 characters of the output of a worker that ended without submitting a report, and the full text of any verifier command outside the frozen checks.

**How long it is kept and how to delete it**

- Tasks that have ended (wrapped up, cancelled or failed) are deleted after 30 days by default: the database opens and sweeps when a combo gets its first request, then sweeps at most once an hour when a new task is created; if the plugin is never called, nothing is ever swept. `SWARM_RETENTION_DAYS` changes the number of days; 0 turns deletion off.
- Not deleted automatically: tasks paused and waiting for your decision, unfinished ones, and requests the Coordinator answered directly in text without wrapping up.
- To remove task and usage records, quit Magpie and delete the `.magpie-swarm/` directory. Your model combos and `.generated/` are not in it.

**What it does not do**

- The plugin author cannot see your task content or usage records: nothing is sent back to the author.
- The plugin runs no commands itself; reading and writing files and running commands use your client's tools, under your client's permission settings.

## The Swarm workflow

The call id is derived from its model combination — `swarm/<combo>` (provider `swarm` + the single workflow `swarm`). It is a port of Google Antigravity's swarm mode: a Coordinator splits the work across named Workers that run in parallel over a shared board, then an independent Verifier checks the result. A request enters Magpie, the plugin orchestrates in-process, uses the client's native tools for file/shell execution, and produces the Anthropic Messages response itself.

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

## Install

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

## Upgrading from an older version

To upgrade an already-installed older version, re-run
`magpie plugin update magpie-swarm` (or re-run the `magpie plugin add` command
above); the per-version changes are listed in [CHANGELOG.en.md](CHANGELOG.en.md).

- User-facing name **Swarm**; repo/package name `magpie-swarm`, provider id `swarm`, model prefix `swarm/*`.
- Since 0.26.0 the plugin keeps only the Swarm mode. The earlier Fusion (strong Lead + cheap Worker) and Advisor (working model + tool-less consultant) were removed — doing one thing well is simpler and more reliable than maintaining three orchestrators. The old call ids `weave/fusion` and `weave/advisor` now get an explicit 400.
- Since 0.23.0 configuration lives only in Magpie's Swarm plugin options — the legacy `~/.magpie-fusion/pairs.json` and the legacy option keys are never read (see the severance in the 0.23.0 entry of [CHANGELOG.en.md](CHANGELOG.en.md)).
- Since 0.27.0 the data dir `~/.magpie-swarm/`, SQLite database `gateway-swarm.db` and `SWARM_*` env vars are hard-renamed — the old `~/.magpie-fusion/`, `gateway-fusion.db` and `FUSION_*` are not migrated and are never read.

## Configuration

Configuration lives only in Magpie's Swarm plugin option `options.pairs` (the
combo-table array): the panel saves through the native `options.set`, and the
host reloads the plugin and refreshes the model list on its own — no restart,
no "refresh models" click. The 0.22 `~/.magpie-fusion/pairs.json`,
`servicePort` and the legacy `leadModel`/`workerModel` option keys are never
read (no migration, no backup; see the severance in the 0.23.0 entry of
[CHANGELOG.en.md](CHANGELOG.en.md)). All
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
set-up combo (one chip each, labelled with the derived call id's suffix —
e.g. the tail of `swarm/kimi-k3+flash` — the one being edited highlighted, its
title the full call id). Click a chip to switch the combo being edited, click
"＋ 新建组合" for an empty one (pick Coordinator/Worker, then "保存" (Save)
appends it to options.pairs), and pick "删除" (Delete, a two-step confirm) in the
state row to remove the current combo (the last remaining combo is refused with
an explanation). The single-column ledger below edits the selected combo — click
a cell to pick a model (one roaming native `<select>` for the whole page; when
the model catalog is not generated yet the cell becomes a text field so you
can type a `provider/model` or group name), "保存" (Save) in the column head
writes it (the save reloads the plugin and the model list automatically and
in-flight requests finish; "撤销" (Undo) drops the unsaved changes), click the
call id to copy it, and pick "停用" (Disabled) in the state row to keep the combo
while its call id leaves the model list. Switching or adding is refused with a
message while there are unsaved changes — they are never dropped silently. An
empty table means not set up and the panel never saves one.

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
│   ├── shared.mjs           # shared coordinator machinery (cloneTool / session / local usage stats / turn queue)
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
after updating), the help card expanded to 15 plainly worded notes, the
plainly worded panel explanations synced across the READMEs and the panel,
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

- 0.52.0 (2026-12-25) Full visual redesign of the panel: unified type scale, spacing, components and breakpoints; functionality and text unchanged.
- 0.51.0 (2026-12-25) Panel notes fold away, wording rewritten, "Data and privacy" added
- 0.50.0 (2026-12-25) Collapsible "Update notes" bar in the panel; help card grows to 15 notes
- 0.49.0 (2026-12-25) Verification-failure receipts carry the real reason and combo; failure reasons pinned to a 32-value vocabulary
- 0.48.0 (2026-12-25) Magpie 0.1.7503 adaptation: model-catalog paging and unified effort on outbound calls

All versions are listed in [CHANGELOG.en.md](CHANGELOG.en.md).
