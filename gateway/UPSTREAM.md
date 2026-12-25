# gateway/UPSTREAM.md — provenance record for the Swarm gateway (formerly the Weave and Fusion gateways; Stage 1 + 2)

Everything under `gateway/` is Apache-2.0, same as the rest of this repository.
This file records what was adapted, consulted, or written fresh, per the
Stage 1 and Stage 2 task books (PLAN-2026-11-18, sections "Stage 1"/"Stage 2" +
预审修订).

> **2026-12-25 (0.52.0) note.** Original to this repository; no upstream
> contract change: the panel received a full visual redesign (unified type
> scale, spacing, components and breakpoints) with functionality and text
> unchanged.
>
> **2026-12-25 (0.51.0) note.** Original to this repository; no upstream
> contract change. The local usage-record switch is renamed from its old
> name to `localUsageStats` (Magpie's plugin health check matched the old
> name; the SQLite schema and behavior are unchanged). The version history
> moved to CHANGELOG.md / CHANGELOG.en.md, the panel copy was rewritten in
> plainer words with its help list folded, and the READMEs gained a data and
> privacy section. No upstream code was copied, no new dependency was added
> and no attribution changes; the reference rows below remain records of the
> version at the time.
>
> **2026-12-25 (0.50.0) note.** Original to this repository; no upstream
> contract change. The panel's folded update-notes (更新说明) bar is driven by
> a host-side read-only GitHub Releases check in updates.mjs: one GET to
> api.github.com every 6 hours (6h TTL after a success, 1h after a failure),
> https plus an exact host/path allowlist, no redirect following, an 8s
> timeout, a 512 KiB response cap, no credentials and no local data, and a
> failed check logs one line and keeps the previous snapshot. The panel's
> help card grew to 15 plain-language notes. No upstream code was copied, no
> new dependency was added and no attribution changes; the reference rows
> below remain records of the version at the time.
>
> **2026-12-25 (0.49.0) note.** Verification failures now carry their real
> reason into the panel receipt — the batch outcome plus the failed
> worker/check identities, or the machine-readable batch reason code,
> never report or summary text (the receipts privacy boundary is
> unchanged) — and receipts name the producing combination. The
> worker_failures reason is pinned to a frozen 32-value vocabulary with
> off-vocabulary values normalized to worker_error (the detail survives
> in worker.error), and a combo list whose every row fails to parse
> refuses with the new swarm_pairs_all_invalid code, distinct from the
> unconfigured swarm_mode_not_configured but under the same 400 +
> x-should-retry: false contract. Security review: Anthropic-shaped
> image blocks pass through unvalidated on four paths (the anthropic
> identity dialect in plugin/index.mjs, and the already-Anthropic
> passthrough branches of the OpenAI/Responses codecs in
> client-codec.mjs and responses-codec.mjs); this is deliberate — the
> plugin never dereferences an image URL, its only egress is the
> loopback Magpie host, and the host's netguard.Public judges the
> resolved address at fetch time, so the codec's public-URL check stays
> an early courtesy for the image_url/input_image fields it rewrites,
> not a duplicated security boundary. Each path now pins that reasoning
> in a code comment. No upstream code was copied, no new dependency was
> added and no attribution changes; the reference rows below remain
> records of the version at the time.
>
> **2026-12-25 (0.48.0) note.** Magpie 0.1.7482-baseline adaptation and
> icon polish: the four plugin contracts were pinned from Magpie
> v0.1.7482 — `/v1/models` paging (PageLimit 1000, modelPages 20), the
> `X-Magpie-Effort` header, `variants` following the Lead entry's catalog
> `reasoning_levels`, and `risk` / `localFolder` deliberately left
> undeclared. Every commit from 7482 through 7513 (the newest upstream
> tag; the newest release is 0.1.7504) was reconciled —
> `internal/catalog`, `internal/provider/plugins.go`,
> `internal/plugin/risk.go`, `local_folder.go`,
> `internal/gui/assets/riskmark.js` and
> `docs/subsystems/provider-plugins.md` are all untouched, so the plugin
> contract surface did not change at all; the live check runs on the
> local 0.1.7503 install. The icon is a proportion polish on the original
> black-tile hub-and-six-satellites layout with the original colors kept
> (spokes 2.5→3.2 with round caps, opacity 0.8→0.85, satellites r4→r5,
> hub r6→r7.5, ring radius 18→19). No upstream code was copied, no new
> dependency was added and no attribution changes; the reference rows
> below remain records of the version at the time.
>
> **2026-12-25 (0.47.0) note.** Panel interaction catch-up: the model-catalog
> "retry" banner entry gains in-flight feedback and double-click protection
> (the button disappears synchronously, replaced by an in-flight line, a
> second click starts no parallel load ladder, and the original banner is
> restored when the retry lands); the pre-save remark pointing at 「应用」
> collapses while a save runs (the column header already shows 「应用中…」, so
> the panel no longer sends the user to an action that cannot fire); clicking
> a combo chip or 「＋ 新建组合」 while a save is in flight answers on the
> status line instead of being silently swallowed; and the fixed
> engine-initialization-failure 400 message now points at the host log with
> its [swarm] prefix, aligned with the 500 wording. No upstream code was
> copied, no new dependency was added and no attribution changes; the
> reference rows below remain records of the version at the time.
>
> **2026-12-25 (0.46.0) note.** Observability and lifecycle catch-up: a
> successful swarm_finish landing on the same synchronous step that exhausts
> the step budget no longer parks the finished session as paused (no
> pausedByStepLimit, no pause hint, no task/paused — the gateway writes a
> truthful closing message with the verification status and finish summary,
> and the resume-path boundaries are unchanged); postBriefBoard gains a
> raiseCursor switch so the rework brief no longer raises boardCursor past
> the review window and @worker/@all mentions inside it are delivered again
> (the coordinator's brief posts stay out of the mention stream); the
> OpenAI-dialect streaming writer's cancel() now propagates through the pump
> reader to the upstream, aligned with the Responses dialect; a session that
> stalls mid-turn with no pending bridge entries (lead 502, host crash)
> returns to TTL/LRU sweeping instead of being pinned forever by
> sessionProtected; the activation-path dependency_failed / path_overlap
> blocked transitions log the failWorker-shaped host line (dependency_failed
> also gains a board post) with the receipt kinds unchanged; the four silent
> verifier batch-failure branches (step_limit / incomplete / report_invalid /
> interrupted) each log one host line; a self-reported blocked worker carries
> the fixed machine-readable reason "blocked" in worker_failures; the
> degraded pass-through lead usage is counted in both channels (the turn
> response and the store usageByRole); swarm_post's kind is trimmed then
> truncated to MAX_BOARD_KIND_CHARS = 64; the store layer's three warning
> lines (schema_version mismatch, retention-cleanup failure) ride the host
> [swarm] log the engine passes down, with the console.warn fallback
> unchanged; and board seq allocation becomes a high-water mark so posts
> deleted by a prune are never re-issued and stay visible to existing
> readers. No upstream code was copied, no new dependency was added and no
> attribution changes; the reference rows below remain records of the
> version at the time.
>
> **2026-12-25 (0.45.0) note.** Robustness and contract catch-up: a failed
> engine construction now closes a self-built SQLite store before the error
> is rethrown unchanged (an injected options.store stays the caller's and
> remains open), plugging the per-request handle leak; an override worker
> model's output budget reads the stat-gated catalog snapshot live instead
> of the construction-time freeze, while the pair's own budgets still enter
> frozen through config + engineCacheKey; pruneOldTasks gains an explicit
> includeStaleOpen opt-in that adds the open-but-not-waiting phases to the
> eligible set (the automatic sweep paths pass neither flag, so the default
> behavior is unchanged); retiring an engine with in-flight requests and a
> bounded drain expiring in dispose each log one debug line; the seven
> workflowOptions keys without panel controls are documented as hand-edited
> in Magpie's native options JSON (the panel's Apply preserves them
> verbatim); the plugin package manifest carries the same magpie summary as
> the root and the mirror rule is written down; and two unwritten rules
> (the option-reader extension rule and the ...was override order) become
> comments. No upstream code was copied, no new dependency was added and no
> attribution changes; the reference rows below remain records of the
> version at the time.
>
> **2026-12-24 (0.44.0) note.** Plugin observability and docs catch-up:
> when the model-catalog snapshot is present but the Lead's bare name/id
> or routing-group ref has no entry in it, the plugin logs one line
> quoting the ref verbatim (members are never guessed and the declared
> windows stay the 200000/8192 defaults), while a qualified
> `provider/model` miss stays silent; the docs register the routing-group
> member blind spot (`/v1/models` does not expose memberships), the
> layered bare-ref match with its silent fallback to the defaults, the
> panel-side reachability of bare group names/model ids, and "bare model
> id" as an accepted reference form. No upstream code was copied, no new
> dependency was added and no attribution changes; the reference rows
> below remain records of the version at the time.
>
> **2026-12-24 (0.43.0) note.** Back-end optimization: three previously
> silent board-post addressing behaviors now report explicitly (recipient
> names are lowercased into the shared delivery domain, an explicit-but-empty
> `to` is refused as `swarm_post_invalid` instead of being amplified into a
> silent @all broadcast, truncation of the deduped recipient list past the
> cap of 32 is reported as `droppedRecipients`, unknown recipients surface
> as `unknownRecipients`, and the receipt echoes the final `recipients`);
> the v1-era worker route dead surface (`resolveWorkerRoute` /
> `resolveWorkerTools` and the `SWARM_GATEWAY_WORKER` /
> `SWARM_GATEWAY_WORKER_TOOLS` env protocol) is deleted; the unread-mention
> note caps at the latest 20 posts and marks how many earlier ones were
> cut; `selfRouteProblem` strips the `:<effort>` / `[1m]` suffixes from a
> bare model ref before the self-loop check; the
> `workflowOptions.verifierModel` resolution point explicitly refuses a
> thenable resolveRoute result; and two stale comments are corrected (the
> dialectError "no `code` in the Anthropic body" note and the mention
> exactly-once wording). No upstream code was copied, no new dependency
> was added and no attribution changes; the reference rows below remain
> records of the version at the time.
>
> **2026-12-24 (0.42.1) note.** Icon only: the plugin icon becomes a
> hub-and-spoke glyph (a center Coordinator node with six Worker satellites
> and the delegation spokes), replacing the two crossing curves kept since
> the Fusion/Weave era. No upstream code was copied, no new dependency was
> added and no attribution changes; the reference rows below remain records
> of the version at the time.
>
> **2026-12-24 (0.42.0) note.** Full-stack optimization, caller docs and
> contract cleanups: the three READMEs complete their caller reference —
> the `worker_failures` signal (`{name, reason}` on terminal workers that
> did not complete, anthropic surface only), the `x-swarm-verification`
> enum (`verified` / `unverified` / `failed`) and the OpenAI-side
> `cached_tokens` mutual-exclusion rule (never folded into
> `prompt_tokens` / `total_tokens`). The `swarm_read_state` tool face is
> finalized — the worker and coordinator prompts name it and its
> description now says "task requirement list" to match the payload. The
> panel parity test also pins int defaults and enum value domains, and
> the panel's commit dispatches on the spec kind (enum strings no longer
> mangled to NaN). The out-of-scope shell warning receipt extracts the
> command with the verifier's three-key rule (command/cmd/input), and
> paintValue throws an actionable error for a registered key with no
> paint branch. Two comment registrations were corrected: the P4
> wordlist attribution in the panel touch-point list, and the
> CONTRACT-0.15-WORKFLOWS.md reference marked as an upstream task-book
> file not checked into this repository. No upstream code was copied, no
> new dependency was added and no attribution changes; the reference
> rows below remain records of the version at the time.
>
> **2026-12-24 (0.41.0) note.** Full-stack optimization, caller docs and
> tests: the three READMEs' bodies now carry the caller reference that
> previously lived only in the 0.36.0 changelog — the unrecoverable-pause
> triggers (config change, gateway restart, session eviction, aborted
> turn), the cache-usage passthrough semantics, and the three response
> signal headers (`x-swarm-turn: paused`, `x-swarm-verification`,
> `retry-after`). The panel-write suite gains a spec-driven round-trip
> test over every editable workflowOption slot, driven by the panel's own
> OPT/MODES literals; two silently-staling key-set enumeration copies are
> gone (`liftVarLiteral` moved into fake-dom.mjs for the parity and write
> suites to share, and pairFor's hand-maintained engine key list now
> points at `WORKFLOW_OPTION_SPECS.swarm`). A verifier batch failure now
> writes a greppable host log line, and a swarmError rejection's stable
> `code` passes through into the swarm_wait summary, stateInfo, the
> verdict receipt payload and the verdict board post. The verifier
> prompt's tool-face enumeration names `swarm_read_state`. No upstream
> code was copied, no new dependency was added and no attribution
> changes; the reference rows below remain records of the version at the
> time.
>
> **2026-12-24 (0.40.0) note.** Full-stack optimization: a passed
> verification check now needs verbatim execution evidence —
> `advanceVerifier` records every shell call whose command text equals a
> frozen check command, and the submit normalizer throws
> `verification_check_not_executed` (the worker loop's soft reject rides
> before the batch lands unverified, never a false verified); evidence is
> scoped per batch. The panel-parity suite pins the panel's option rows
> against `WORKFLOW_OPTION_SPECS.swarm` (and the touch-point comment's
> inaccurate registration is corrected); the openai/responses codecs'
> dropping of `worker_failures` is pinned as an intentional contract (with a
> positive assertion that the anthropic surface carries it); the Retry-After
> aggregation tests assert each `details.failures[]` entry's own
> `retryAfterMs`; five README spots that said 「no telemetry / statistics
> off」 now state that since 0.36.0 the local SQLite statistics are written
> by default, local-only and never networked; and this file gains the
> supersession note above the adaptation table plus the two present-tense
> Swarm/swarm fixes. No upstream code was copied, no new dependency was
> added and no attribution changes; the reference rows below remain records
> of the version at the time.
>
> **2026-12-24 (0.39.0) note.** Panel front-end optimization only: the
> handshake-failure banner gains a sentence-final 。 and a next step
> （请重新打开本页。), and the two copy-fallback status lines end with 。 as
> well; the touch-point comment registers five more wording spots that name
> option labels (the empty-lead and bad-options notes, paintHead's
> bad-options title, the empty-state hint, the statusLine wordings at
> mousedown and the two help-card li), located by grep rather than line
> numbers; the clash remark and the status-cell hint share one wording
> （会被静默丢弃，请改模型组合或清空这一行。） instead of mixing 会被引擎丢弃 /
> 请换一个模型组合; four CSS rules that could never match (code, .nt+.nt,
> .nt code, .help b) leave panel.html; the panel suites stay at 146 and the
> visual suite at 61/61. No upstream code was copied, no new dependency was
> added and no attribution changes; the reference rows below remain records
> of the version at the time.
>
> **2026-12-24 (0.38.0) note.** Panel front-end optimization only: an unselected
> combo chip carries a 停用 / 需修复 state word (text, title and aria-label; the
> selected combo's state stays in its 状态 cell) and the word joins the strip
> signature so a reload that only turns another combo's `workflowOptions` bad
> still repaints; the touch points for adding an option row or a state word are
> registered in a comment, `dirtyCol`/`undo` derive from `ROWS` and
> `keyOf`/`editable` read OPT membership instead of `a`/`b` truthiness; a
> disabled copy-id button keeps the default cursor and no hover brightening;
> `.banner` joins the 400px/600px media queries so banner text and cell text
> share one left edge at every breakpoint; `fmtCtx` strips the `.0` tail so
> 1_000_000 and 1_048_576 both read `1M`; the apply-disabled title drops the
> stray space before a CJK role name; the README's three 验收者 mentions read
> 验证者; the `key === "mode"` dead branch from 0.26 leaves `commit()`; the
> mirrored pure functions carry a comment stating the parity extraction
> preconditions; visual fixtures add 300px shots of the empty ledger and the
> bad-row face (59 → 61 shots, panel suites 143 → 146). No upstream code was
> copied, no new dependency was added and no attribution changes; the reference
> rows below remain records of the version at the time.
>
> **2026-12-24 (0.37.0) note.** Panel front-end optimization only: `.banner` /
> `.nt` / `#status` wrap long unbreakable ids anywhere; the status line and the
> hint keep an 8px bottom margin; the locked state cell keeps its 状态 caption
> and the 当前组合 pointer hides while every cell is a placeholder; the 说明
> card answers how to call a saved combo, what the verifier is and how a paused
> run resumes (or cannot); a disabled copy button renders no icon; the armed
> status cell points at the confirm row instead of repeating it, a single combo
> drops the switch pointer and the receipt folds the verdict into one
> 「自动检查共 N 项…」 line; the selected chip shows a dirty dot for any
> unapplied draft and falls back to the saved derived id when the draft derives
> none; visual fixtures add s-error / s-dup / s-longid with named checks
> (ERROR-BANNER / DUP-SCENE / LONGID-SCENE). No upstream code was copied, no
> new dependency was added and no attribution changes; the reference rows below
> remain records of the version at the time.
>
> **2026-12-24 (0.36.0) note.** Backend optimization only: the verifier records a
> `frozen_command_mismatch` receipt and injects a warning before its next step
> (never a dispatch refusal) when a shell tool call's command is not among the
> batch's frozen check commands, with missing/non-string command keys
> normalized to `{_raw}`; a lead `tool_use` missing an upstream id gets a minted
> `toolu_swarml_` id patched back into the assistant transcript so the next
> round's `tool_result` pairs; `ensureEngine` passes `telemetry: true` by
> default (overridable through `engineOptions`), task short tags join client
> errors and host logs, and engine internal-error messages name `err.code` with
> a host-log pointer; terminal non-completed workers surface as
> `worker_failures` / `workerFailures` on streaming and non-stream responses,
> `x-swarm-turn: paused` and `x-swarm-verification` headers are emitted, and
> lead failover failures carry `retryAfterMs` with the smallest positive value
> rebuilding `retry-after`; worker failure errors join the body summary and
> Retry-After seconds; cache read/creation usage is passed through when finite
> and maps to OpenAI `prompt_tokens_details.cached_tokens`; long findings,
> rework feedback, wait summaries and unresolved items truncate with a marker,
> board reads page by 64KiB bytes, a new turn after an unrecoverable paused
> task gets a neutral hint, and defensive scheduler paths / incomplete workers
> go through `failWorker`. No upstream code was copied, no new dependency was
> added and no attribution changes; the reference rows below remain records of
> the version at the time.
>
> **2026-12-24 (0.35.0) note.** Backend optimization only: a queued or pre-aborted
> request returns 499 without calling `abortSession` (only a started, unsettled
> turn aborts its session; `onStarted` fires from the session turn queue);
> `normalizePath` refuses drive-relative / bare-drive paths and `isPathAllowed`
> skips `/` and `C:/` roots, while `swarm_spawn` rejects filesystem-root
> `allowedPaths`; the streaming aggregator keeps a whole-package `message`
> event's content when no content blocks opened, and non-object `tool_use`
> inputs normalize to `{_raw}` in content, toolUses and message.content;
> `swarm_spawn` rejects malformed `requirements` and verification covers every
> completed worker with frozen checks (not only implement); client labels are
> sanitized (control chars, line breaks, Unicode whitelist, 64-char cap) with an
> untrusted-label disclaimer, multi-route lead not-found uses fixed 400 wording,
> and non-prompt engine setup failures return fixed 400 wording with
> `x-should-retry:false`; lead tool_use id collisions mint `toolu_swarml_` ids
> and restore the upstream id; step-limit-paused sessions are evictable by TTL,
> `stateCache` is LRU-bounded (default 256) with `forgetState`, and `createTask`
> opportunistically prunes old tasks once per hour; worker step counts dedupe
> transport retries; and the SSE sink encodes before counting bytes and drops
> pre-activate chunks for non-error streams. No upstream code was copied, no new
> dependency was added and no attribution changes; the reference rows below
> remain records of the version at the time.
>
> **2026-12-24 (0.34.0) note.** Panel front-end optimization only: duplicate
> derived-id locating counts only same-content twins ahead of the selected row
> (no twin in the fresh snapshot refuses the write); `slotVerdict` /
> `shadowAt` / `dupOrdinal` / `slotClash` surface duplicate shadowing and
> displacement hints in the state cell and mark duplicate combo chips 「· 重复」;
> a changed derived id gets a remark naming both ids (已变更 / 刚注册 / 已移除)
> and drops stale remarks; `BY` / `catOpt` / `byProv` use
> `Object.create(null)` so prototype-key names like `toString` /
> `constructor` are safe; the post-write tail of `apply` is wrapped in
> `try/catch` with a reload hint and clears stale conflicts; a refused write
> outranks the no-catalog banner and the reload frame hides the old draft;
> clearing the last combo is refused at the list step and the confirm row
> distinguishes four served-state texts; bad rows need an explicit state reselect
> (`bad-workflow`) or the 确认跟随 button, and `focusLost` unifies focus
> fallback. No upstream code was copied, no new dependency was added and no
> attribution changes; the reference rows below remain records of the version at
> the time.
>
> **2026-12-24 (0.33.0) note.** Panel front-end optimization only: stored rows
> with malformed fields (non-boolean `enabled`, non-string `workflow`, non-plain
> `workflowOptions`, empty `worker`) show 需修复 and are repaired explicitly
> instead of silently rewritten, with a write-time `admits(written)` guard; the
> default `workflow` is omitted on write; a pending clear arm is cleared on
> apply; an empty catalog falls back to manual entry with its own banner and
> retry; duplicate derived ids distinguish `dup-id` from `dup-displace` and
> refuse displacement; state-cell hints and copy titles name loading, load
> error, unsaved, draft-not-usable, engine-refused and disabled states; a
> non-ASCII short name reports 派生不出调用 id; and the `.focused` focus-ring
> fallback is split into its own CSS rule. No upstream code was copied, no new
> dependency was added and no attribution changes; the reference rows below
> remain records of the version at the time.
>
> **2026-12-24 (0.32.0) note.** Backend optimization only: parallel implement
> workers must have disjoint `allowedPaths` across spawn, rework batches and
> queued (verifier-fix) requeues (`findAllowedPathsOverlap`, `path_overlap`
> blocked state + board post); lead terminal failures share one message prefix,
> single- vs multi-route wording, a ≤300-char body summary, status-derived error
> types (`errorTypeForStatus`) and a 404/model-not-found → 400 +
> `invalid_request_error` + `x-should-retry:false` rewrite so outer Magpie does
> not bench the account; worker failures flow through `failWorker` (log, receipt,
> coordinator board post) and expose `error`/`reasonText` in `swarm_wait` /
> `swarm_read_state`; spawn/report/verification/rework/finish write the existing
> task event-sourcing reducer events and `gateway_work_orders` rows; a
> step-limit pause is resumable by the next user message on the same in-memory
> session (`task/resumed`); tool-face gains `write_to_file` / `run_terminal_cmd`
> aliases and per-tool schema-derived path keys (`schemaPathKeys` /
> `uncoveredPathKeys`); worker/verifier output budgets resolve per role from the
> catalog window and `workflowOptions.workerMaxTokens` / `verifierMaxTokens`;
> and worker/verifier token usage is summed into the per-request response
> `usage`. No upstream code was copied, no new dependency was added.
>
> **2026-12-24 (0.31.0) note.** Backend optimization only: tool-face
> classification gains `str_replace_based_edit_tool` / `execute_command` and
> camelCase variants tested against the anchored exact-name patterns (the generic
> shell pattern still runs on the raw name only); `PATH_KEYS` adds `source` /
> `destination` / `output_path` / `new_path` / `old_path` and shell tools are
> skipped in the path-gate violation loop; overlap detection is host-aware on
> win32 (ASCII case fold + trailing dot/space strip per segment, POSIX
> unchanged); the worker dependency brief heading marks upstream reports as task
> data, not instructions; prompt-load error messages carry only the basename and
> a stable reason code (the absolute path stays in `details.file` for logs, and
> the plugin logs engine setup failures before returning a path-free 400); path
> rejections count three CONSECUTIVE rejected steps (reset on an in-scope tools
> step or rework); `gateway/context-budget.mjs` adds high/low-water transcript
> elision (`elideOldToolResults`) wired into the worker loop and the coordinator;
> `gateway/sse-pump.mjs` is the shared incremental SSE pump for `llm.mjs` and
> both client codecs; `swarm_spawn` enforces goal/brief/constraints/checks/command
> and per-session worker limits; and `citations_delta` appends in place with a
> copied start-frame citations array. No upstream code was copied, no new
> upstream sources and no attribution changes; the reference rows below remain
> records of the version at the time.

> **2026-12-23 (0.30.1) note.** Panel front-end optimization only: dark and
> wallpaper contrast fixes with visual P5 compositing against the real host
> card, the provider gate moved ahead of the ledger (foreign handshakes show
> only the two-line note), feedback moved next to the action with conflict
> wording unified, admission / clear / duplicate-id / string / 429 boundaries
> tightened, focus rings with a `:has()` fallback, screen-reader semantics and
> IA/band anchors, plus draft labels, reload selection, type sizes and
> empty-state guards. No upstream code was copied, no new upstream sources and
> no attribution changes; the reference rows below remain records of the
> version at the time.

> **2026-12-23 (0.30.0) note.** Panel front-end redesign only: the single-column
> ledger becomes a sectioned ledger (combo management / current combo / options
> and state / latest run / help, each with a heading and summary, ledger and
> receipt in cards, focus rings completed and narrow/wide spacing re-tuned);
> Clear now uses visible confirm/cancel buttons; the write path awaits a fresh
> `options.get` snapshot, locates the target row by its saved derived id and
> refuses concurrent changes; mechanical parity/write gates
> (`panel-parity.test.mjs`, `panel-write.test.mjs`) were added. This is a panel
> redesign — no upstream code was copied, no new upstream sources and no
> attribution changes; the reference rows below remain records of the version
> at the time.

> **2026-12-23 (0.29.0) note.** Panel-only change (combo-management strip:
> chips / 新建组合 / 清空). Design cross-checked against Google Antigravity's
> official Swarm documentation (antigravity.google/docs/swarm) and the Gemini 4
> Carbon / `/swarm` launch post; no upstream code was copied and no attribution
> changes — the reference rows below remain records of the version at the time.

> **2026-12-23 (0.28.0) note.** Plugin call-id scheme only: the Swarm call id
> is now derived from the model combination (`swarm/<lead>+<worker>`, e.g.
> `swarm/kimi-k3+flash`) and several combos may coexist in `options.pairs`;
> the fixed `swarm/swarm` id and the stored `id` field are retired. Engine,
> tools, prompts and the upstream-derived rows below are unchanged — no new
> upstream sources and no attribution changes.

> **2026-12-23 (0.27.1) note.** Internal hardening of the Swarm engine only:
> spawn-time `checks` pre-validation, the verifier pass invariant, aggregated
> `swarm_finish` requirements refusals, additive `swarm_read_state` payload
> fields with a truthful tool description, lead degraded-response failover
> (restoring the protection lost with Fusion in 0.26.0), and user-facing
> truncation wording. The upstream-derived `normalizeChecks` defaults recorded
> in row 8 are unchanged — malformed entries are now named and refused before
> normalization instead of silently dropped. No new upstream sources and no
> attribution changes; the history rows below remain records of the version at
> the time.

> **2026-12-23 (0.27.0) note.** This release finishes the Fusion/Weave → Swarm
> naming: error/function/plugin factory symbols (`FusionError`/`fusionError` →
> `SwarmError`/`swarmError`, `fusionCallerError` → `swarmCallerError`,
> `createFusionEngine` → `createSwarmEngine`, `FusionPlugin` → `SwarmPlugin`,
> `fusionDataDir` → `swarmDataDir`, `PAIRS_DIRNAME` → `SWARM_DATA_DIRNAME`),
> the data directory `~/.magpie-swarm/` and database `gateway-swarm.db` (hard
> rename, no migration, the old `~/.magpie-fusion/` is not read and is left
> as-is), the `SWARM_*` env vars
> (`SWARM_MAGPIE_DATA_DIR`, `SWARM_GATEWAY_DB`, `SWARM_RETENTION_DAYS`,
> `SWARM_GATEWAY_WORKER`, `SWARM_GATEWAY_WORKER_TOOLS`; the last two targets were
> later deleted with the 0.43.0 worker-route dead-surface removal), the model-visible
> internal tool names `swarm_submit_result` / `swarm_read_state` /
> `swarm_submit_verification`, the protocol headers `x-swarm-client` /
> `x-swarm-dialect` / `x-swarm-session`, the IDs `msg_swarm_*` /
> `toolu_swarm{w,l,v,s}_` / `chatcmpl-swarm` / `resp_swarm`, the generated
> globals `MAGPIE_SWARM_MODELS` / `MAGPIE_SWARM_RECEIPT_<MODE>`, the log
> prefixes `[swarm]` / `[swarm-plugin]` / `[swarm-gateway]` and the SQLite
> savepoint prefix `swarm_sp_`. The self-route refusal covers current `swarm`
> plus legacy `weave` and `fusion`, `normalizePairId` strips `swarm/` and the
> legacy `weave/`/`fusion/` prefixes, the retired call ids `weave/fusion` /
> `weave/advisor` (and the rest) still get a 400, and the old provider `weave`
> is no longer registered, so clients holding `weave/swarm` must re-select
> `swarm/swarm`. In the history rows below, `Fusion`, `Weave`, `fusion_*`,
> `weave_*`, `toolu_fusion*`, `~/.magpie-fusion`, etc. are records of the
> version at the time and upstream attribution: they are kept as provenance and
> do not name anything current. The upstream `dsh-model-fusion` attribution
> stays unchanged.

> **2026-11-18 note.** The standalone 127.0.0.1:3426 gateway was retired once the
> engine moved into the Magpie plugin (`gateway/plugin/`). Deleted:
> `server.mjs`, `admin.mjs`, `providers.mjs`, `lead-config.mjs`,
> `register-provider.mjs`, `serve.ps1`, `serve.vbs`, plus the six tests that
> covered them. Rows below naming those files are history: they record what was
> copied or consulted at the time, not files that still exist.
>
> **2026-12-19 note.** The ZCode-plugin-era surface was removed entirely
> (`.zcode-plugin/`, `hostpatch/`, `mcp/`, `hooks/`, `commands/`, `skills/`,
> `workflow/`, `recon/`, `bench/`, `docs/` and their tests; `src/` keeps only
> `paths.mjs` + `state.mjs`). This repository is now the Magpie plugin
> `magpie-fusion` alone.

## Adapted from upstream (code with a source)

> **2026-12-24 (0.40.0) note on the table below.** Rows whose "Where it lives
> now" column names `gateway/coordinator.mjs`, `gateway/advisor.mjs` or
> `gateway/server.mjs` point to files removed in 0.26.0 (the Swarm-only
> consolidation): their semantics live on in `gateway/swarm.mjs`,
> `gateway/worker.mjs` and `gateway/plugin/engine.mjs`. The provider id `weave`
> those rows mention became `swarm` in 0.27.0. The rows themselves are kept as
> the record of the version at the time.

| # | Source | Version | What was taken | Where it lives now | Why | What changed |
|---|--------|---------|----------------|--------------------|-----|--------------|
| 1 | `aa2246740/dsh-model-fusion` (https://github.com/aa2246740/dsh-model-fusion), `src/host/native-selection.ts:11-14` | 0.2.11 (npm package == GitHub HEAD, verified 2026-11-18) | The Fusion selection constants: `FUSION_PROVIDER` / `FUSION_MODEL` / `isFusionSelection` | `gateway/plugin/routes.mjs` (provider/model split) | These three lines are the whole "Fusion is a provider named X with a model named auto" contract; copying them keeps DSH semantics as the reference point | Provider id is now `weave` (the Magpie provider id; `fusion` through 0.20.1); predicate rewritten from TS arrow to plain JS function, same semantics |
| 2 | same repo, `src/dsh-model-fusion.ts:41-48` (apply() assembly line) | 0.2.11 | The startup shape: read config -> build store/routes -> install selection (as a commented skeleton, not literal code) | `gateway/server.mjs` `createGatewayServer()` (routes -> state -> listen order) | DSH's apply() shows what minimal fusion assembly needs; Stage 1 keeps only config + routes + call state | All Cordis `ctx.effect` / adapter registration replaced by a plain HTTP server; no store in Stage 1 (SQLite lands in Stage 2) |
| 5 | same repo, `src/host/coordinator.ts:1246-1385` (delegate) | 0.2.11 | Work-order construction, the `mode` split (`implement`/`explore`/`text`), allowedPaths/checks freeze, the "settle the current writer first" refusal | `gateway/coordinator.mjs` `buildWorkOrder()` + the `fusion_delegate` branch of `dispatchFusionTool()` | The order is the contract the Worker is briefed with and the Lead reviews against; the shape must stay recognisable | No write leases, no effects registry, no workspace snapshot (Stage 2 records `baseSnapshot: "gateway:v1-no-snapshot"`); dispatch goes to an in-gateway Worker loop instead of `ctx.subagents`; `block=false` accepted but logged as unsupported (blocking semantics always) |
| 6 | same repo, `src/host/coordinator.ts:1392-1405` (`#requirements`) | 0.2.11 | Verbatim-quote validation: 1-20 quotes, 4-600 chars, whitespace-insensitive containment in the user's own messages, paraphrase rejected with the missing quotes named | `gateway/coordinator.mjs` `normalizeRequirements()` + `assertRequirementQuotes()` | A Worker "personalising" a required literal is the failure mode this check exists for; the Lead must not paraphrase requirements | Throws a `FusionError` (`requirements_*`) instead of `Error`; the request text list comes from the sanitized client transcript instead of DSH session events; `implement` still requires at least one quote, `explore`/`text` do not |
| 7 | same repo, `src/host/coordinator.ts:1336-1346` (brief assembly) | 0.2.11 | Section order and wording: verbatim user request -> hard requirements -> stage brief -> frozen work order JSON -> acceptance commands; pre-existing-failure block omitted | `gateway/coordinator.mjs` `assembleBrief()` | The brief is the only thing the Worker sees; DSH tuned this composition against real cheap-model handoffs | The acceptance block says explicitly that this gateway records but does not execute commands (Stage 2); no baseline/allowedFailures block (Stage 3) |
| 8 | same repo, `src/host/coordinator.ts:1489-1500` (rework) + `:118-130` (`normalizeChecks`) | 0.2.11 | Rework continues the same Worker with new Lead-authored feedback; scope only ever expands; check normalization defaults (`check-N`, description = command, kind inferred from parser) | `gateway/coordinator.mjs` `applyRework()` + `normalizeChecks()` | The rework direction is what keeps the pair cheaper than re-delegating; the check defaults exist because a rejected call makes the expensive Lead regenerate its whole brief | Delivered through `fusion_delegate.reworkFeedback` (the five-tool v1 face has no `fusion_rework`); the rework limit is enforced from the order policy; added paths recorded as `work-order/scope-expanded` |
| 9 | same repo, `src/host/coordinator.ts:1716-1760` (review) + `#assertRequirementVerdicts` | 0.2.11 | Accept requires a substantive reason and one `{index, met, evidence}` verdict per user requirement (evidence names a file/line or test; spans missing from the diff must be addressed) | `gateway/coordinator.mjs` `recordReview()` + `assertRequirementVerdicts()`, reached through `fusion_finish_direct` | Without per-requirement verdicts the accept is a rubber stamp; the review is the Lead's only product | No `fusion_review_result` in v1 (Stage 3), no diff-span check (no snapshots), no review tickets/generations; `verification` stays `unverified` because no acceptance command runs |
| 10 | same repo, `src/host/coordinator.ts:1764-1860` (pause/reconcile) | 0.2.11 | The minimal abandon transitions: stop-requested -> paused, drop pending effects, record the reason | `gateway/coordinator.mjs` `abortSession()` + `gateway/session-bridge.mjs` `abortSession()` | A user Stop must not leave a Worker waiting on a tool_result that will never arrive | Reconcile/recovery events removed (no native effects to inspect); the reason strings are `client_aborted` / `client_write_failed` / `pending_timeout` / `worker_missing` / `gateway_closed` |
| 11 | same repo, `src/host/coordinator.ts:1875-2041` (tool surface) | 0.2.11 | Tool names, descriptions and parameter shape for delegate / submit_result / read_state / takeover / finish_direct | `gateway/coordinator.mjs` `FUSION_TOOLS` | Keeping names and argument semantics lets DSH prompt experience transfer | `ctx.tools.register` replaced by a plain anthropic tools array appended to the Lead's LLM request; exactly five v1 tools (no evidence/explore/delegate_text/rework/wait/review_result); `fusion_finish_direct` additionally carries the accept verdicts |
| 12 | same repo, `src/host/native-worker.ts:63-166` (start/continue/settle/stop) | 0.2.11 | Worker semantics: independent persistent context, a turn ends only on submit, feedback continues the same context, stop is explicit | `gateway/worker.mjs` `createWorkerLoop()` | These are the semantics that make "Lead decides, Worker persists" work at all | The execution body is a step machine in this process, not `ctx.subagents`; `settle` becomes "fusion_submit_result ends the turn"; `stop` becomes `abort()` with an in-memory (non-persistent) message list |
| 13 | same repo, `src/task/reducer.ts` (679 lines) + `src/task/state.ts` | 0.2.11 | The event-sourced reduction and its guards: seq continuity, terminal phases reject later events, work-order identity conflict, report -> REVIEWING, review decision -> COMPLETED/REWORK/NEEDS_DECISION, pause/resume | `gateway/store.mjs` `reduce()` + `reduceAll()` | A durable, replayable task record is the only way the state page and later stages can trust what happened | Leases, approvals, review tickets, checkpoints, recovery/effects events dropped; `report/submitted` goes straight to REVIEWING (no separate validation step); added gateway-only events `worker/call`, `receipt/recorded`, `worker/aborted`, `work-order/reworked`; I/O is node:sqlite via `src/state.mjs`'s openDb/withTransaction |
| 14 | same repo, `prompts/model-lead.md`, `prompts/model-worker.md`, `prompts/compact.md` | 0.2.11 | Role split, delegation discipline, verbatim requirement handling, review proportionality, submit contract, checkpoint template | `gateway/prompts/*.md` (Chinese rewrite) + `gateway/prompts.mjs` (loader + sha256 digests) | The prompts are half the behaviour; the digest block is the `profile/resolve.ts:71 promptDigests` contract | DSH host claims removed (no Host read-only sandbox, no native evidence tool, no frozen check runner); replaced with what this gateway actually enforces; `Sidekick` -> `Worker`; the Lead's five tools and the "accept is reviewed, not verified" rule stated explicitly |
| 15 | same repo, `src/host/workspace.ts:24-142` (`pathAllowed`/`workspacePath`) | 0.2.11 | Consulted for the Stage 3 path gate | not yet used | The allowlist logic was the planned resident of `gateway/guard.mjs` in Stage 3 | Not copied: `allowedPaths` was recorded in the order but enforced only by the client's native permissions; the port plan put the hard gate in Stage 3 (never built) |

Upstream license: Apache-2.0 (https://github.com/aa2246740/dsh-model-fusion — LICENSE preserved upstream; this repo ships the same license). No NOTICE file upstream at 0.2.11.

## Stage 2 deviations from the task book (explicit)

1. **Upstream calls default to non-streaming** (0.13.0 relaxed for the Lead).
   `gateway/llm.mjs` calls the worker routes with `stream:false` and buffers the
   complete message. Reason: the gateway must inspect the complete content block
   list to separate internal Fusion tools from client tools, and a failover walk
   cannot replay bytes already handed to the client. 0.13.0 adds an opt-in
   streaming path for the Lead (`stream:true` + `onTextDelta` in `callMessages`,
   the injected `createStreamWriter` in the coordinator) used when the client
   asked for SSE and the engine has exactly one lead route: the Lead's text
   reaches the client token by token, with no failover — a mid-stream failure
   closes the SSE via `writer.fail()` instead of switching routes. Worker calls
   and every multi-route engine stay buffered.
2. **No `fusion_review_result` / `fusion_rework` / `fusion_wait` tools in v1.**
   The five-tool face is the task book's set; rework is
   `fusion_delegate.reworkFeedback`, wait is the blocking default, and the accept
   decision rides on `fusion_finish_direct` (with requirement verdicts).
3. **No workspace snapshots, no acceptance-command execution.** The order
   records `baseSnapshot: "gateway:v1-no-snapshot"` and a normalized `checks`
   array (an extra field beside the contract's `acceptance` criteria, needed so
   the brief and Stage 3's runner share one normalized shape), but nothing runs
   them; an accept is recorded as `verification: unverified` and the Lead is
   told to say so. Snapshots, path gates and receipts are Stage 3.
4. **The Worker's in-memory context does not survive a gateway restart.** A
   later `tool_result` for a lost id is refused with a 400 that says the pending
   Worker is gone (tested); the durable task record keeps the history.
5. **`fusion_takeover` only records the intent.** v1 has no write tools in the
   Lead's face, so takeover cannot unlock writing until Stage 3; it does unlock
   `fusion_submit_result` for a Lead-authored correction.

## Consulted, not copied

| # | Source | What was consulted | Adopted | Explicitly NOT adopted |
|---|--------|--------------------|---------|------------------------|
| 3 | In-house `cloud-proxy.mjs` `loadZcodeProviders()` (:81-105), a local workspace utility not shipped in this repository | How to read provider_config.json's providerRules + modelConfigRules defensively | The defensive parse shape (asArray over numeric-key objects, enabled check, access.apiKey / api.baseUrl extraction) | The `^https:` baseUrl filter (:103) — the gateway's whole purpose is 127.0.0.1 upstreams; also its env-based path discovery in favor of explicit file order (PLAN P1-1) |
| 4 | same file, SSE aggregate/passthrough dual-mode (:128-149 area + `/v1/messages` block :809-875) | Dual-mode handling (stream vs non-stream), Anthropic SSE event envelope | lead mode pipes per-chunk; echo mode emits the same message_start/content_block_*/message_delta/message_stop envelope | The reasoning coalescer and WB-lane rt single-flight machinery (irrelevant here) |

## Original to this repository

* `gateway/server.mjs` — gateway HTTP surface (auth, echo synthesis with
  tool_use generation, lead forwarding with abort/truncation handling, sample
  capture + masking, /admin/state).
* `gateway/lead-config.mjs` — lead route storage (atomic write via
  `src/lock.mjs`, mirroring `src/config.mjs`'s tmp+rename).
* `gateway/providers.mjs` (rest of the file) — explicit-path resolution,
  anthropic-messages-only route flattening with counted skips.
* `gateway/register-provider.mjs` — the gate -> rolling-backup -> read-modify-
  write -> readback-assert -> gate procedure (exit code = step number).
* `gateway/serve.vbs` / `gateway/serve.ps1` — resident launcher (VBS one ASCII
  line + PS7 logic body, in-house scheduler precedent).
* `gateway/session-bridge.mjs` (original): the client round-trip protocol —
  pending map keyed by tool_use id, the three-way attribution (worker / lead /
  new turn / waiting / unknown), the Worker-block sanitizer that keeps the Lead's
  transcript clean, session-key derivation, and the synthesized SSE writer. The
  DSH side has no equivalent: DSH's subagents share a host session log, so this
  file is the port's own core risk point.
* `gateway/llm.mjs` (original): the anthropic-messages caller — non-streaming by
  default, opt-in SSE streaming since 0.13.0 — plus the single
  `upstreamMessagesUrl` implementation now shared with Stage 1.
* `gateway/admin.mjs` (original): the server-rendered `/admin` page; the fusion
  half of `/admin/state` is produced by `coordinator.adminSnapshot()`.
* `gateway/prompts.mjs` (original loader): files + sha256 digests.
* `test/gateway-coordinator.test.mjs`, `test/gateway-session-bridge.test.mjs`,
  `test/gateway-fusion-e2e.test.mjs` — Stage 2 tests (reducer, invariants,
  requirement quotes, full chain, attribution, abort/timeout, fake-client e2e).

## Magpie UI surface — provider panel (2026-11-18; sidebar page retired 2026-12-19)

Provenance for the Magpie-facing UI layer (`gateway/plugin/*.html|js`). The host
engine and routes predate this slice; this section records what was taken from
upstream Magpie / community plugins, what is original to this repo, and what was
checked against source versus what remains runtime-unverified. The standalone
sidebar page (`magpie.page` / `page.html` / `page-mode.js`) was removed in
0.11.5: Magpie's Extensions → Plugins list owns install/update, and the
provider panel is the model picker; only the `provider` panel remains.

### Pinned references

| Ref | Pin | What it was used for |
|---|---|---|
| `yetone/magpie` main | `8634c4ad0890f9159e0367873c357eaded61f714` | Manifest schema, sidebar mount, page bridge contract |
| `yetone/magpie` tag `v0.1.4454` | commit `3e66d25d84a2f346241da4eb0708469dfd5dc74a` | Tag-level snapshot of the same contracts; task-book target build |
| `magpie-community/plugins` | `63c2ff93f4f3c39630c94267c2d098a0e817142a` | Real community manifest shapes (page-only; page + panel together) — manifest shape only, not runtime proof |

Local source copies lived under `recon/2026-11-18-fusion-sidebar-page/cache/`
(`page-internal-plugin-page.go`, `bridge-assets-pluginpages.js`,
`bridge-pagebridge.js`, …); the recon directory was removed with the
ZCode-era code (2026-12-19), the pins above remain the reference.

### Exact manifest fields (source: `internal/plugin/page.go` `Window`)

- `magpie.page` is a **singular object** (there is no `magpie.pages` array):
  `{ title, titles?: {lang: string}, file, icon?, replaces?, service?, keepAlive? }`.
  `file` must be an `.html` inside the plugin folder; the page's files are served
  from the file's own directory.
- `magpie.panels` is an **array** of `{ slot, title, titles?, file, icon? }`;
  valid `slot` values are `agents`, `usage`, `settings`, `provider`; at most 8
  panels per plugin. This plugin keeps its existing `provider` panel unchanged.
- This plugin's declaration: `magpie.panels = [{ "slot": "provider", "file": "panel.html", "title": "Weave" }]`
  (title was `Fusion` through 0.13; 0.15 renamed the title to Weave while keeping
  provider id `fusion`; 0.21.0 renames provider id and model prefix to `weave` /
  `weave/*`; 0.27.0 renames the title, provider id and model prefix to `Swarm` /
  `swarm` / `swarm/*`).
  The former `magpie.page = { "title": "Fusion", "file": "page.html" }` is gone.

### Bridge / events / directory rules (source)

- Frame bridge (`internal/gui/pagebridge.js`): frames talk to the parent by
  `parent.postMessage({ magpie: 1, id, method, params }, "*")`; methods used by
  this UI are `ready`, `options.get`, `options.set`, `context`, `postSize`.
  `options.set` replaces the whole options map, is limited to 1 write/second
  (429 on overflow), and persists + restarts the plugin host.
- Provider-slot panels receive `context.provider = { id, name }`; a frame with
  no provider context is rejected by the panel gate (foreign note, no writable
  controls). The bridge exposes no page/panel mode flag; the panel is writable
  only when `context.provider.id === "weave"` (`"swarm"` since 0.27.0).
- Sidebar mount (`internal/gui/assets/pluginpages.js`) now has no plugin page
  to mount (see the retired sidebar page above); panels mount into Magpie's own
  pages and receive `magpie:contextchange` with the row's provider.
- All UI resource references are same-directory, forward-slash relative paths.
  The bridge script `_magpie/bridge.js` is host-provided; an absolute or remote
  script source is refused by the plugin-page policy. `models.js` is a runtime
  artifact written by the host `models.mjs` and injected dynamically by
  `panel.js`; it is never a static script tag and is not packaged in `files`.

### What is original to this repo

- `panel.html` / `panel.js` — the provider-slot pair-list manager: provider gate
  (Weave provider writable; missing/foreign provider read-only), control-service
  launcher navigation, catalog retry, text-input fallback, full get→merge→set,
  unchanged-pair no-op and restart wording. The retired `page.html` was a thin
  shell around the same `panel.js`; both it and `page-mode.js` are gone.

### Source-vs-runtime distinction

- **Source-verified** (pinned upstream cache + unit tests): manifest shape,
  provider gate states, relative paths, no static `models.js`.
- **Runtime-unverified in that session** (portions verified later): live
  sidebar entry (now retired), iframe token URL,
  `hello` ack, rendered catalog dropdown (or text fallback), live `options.get`
  and no-op save, and the `/api/plugin-panels` HTTP listing in the desktop
  window. The desktop GUI mux is served in-process to the WebView2 and was not
  reachable over an external channel from that session (the probe notes were
  removed with the recon directory). The live build observed was `0.1.4458`
  (task book targeted `0.1.4454`); the 0.1.4458 binary still contains the
  compiled `/api/plugin-pages` and `/api/plugin-panels` route strings.
- Community plugin `@magpie-community/page-day-card` (page-only) and the
  privacygate-style community entry declaring both `page` and `panels` were read
  for manifest shape only; their runtime behavior was not exercised.

## 0.15 Weave workflows — provenance (2026-12-20)

0.15.0 turns the plugin into **Weave** with three switchable workflows: Fusion
(Lead + Worker), Swarm (Coordinator + named workers + shared board + batch
verifier) and Advisor (Main + tool-less advisor). The engine, store, bridge,
prompt and panel changes in this release are original to this repository unless
listed below. The concepts were studied from public upstreams and community
implementations; **no source files were copied** for the Swarm or Advisor
modules (`gateway/swarm.mjs`, `gateway/advisor.mjs`) — only workflow semantics,
tool shapes and prompt principles were adopted.

| Source | Consulted for | Adopted | Explicitly not adopted / deviations |
|---|---|---|---|
| Google Antigravity native `/swarm` and `agy-ext-swarm` (public docs/community write-ups) | Coordinator/worker split, spawn/wait/finish lifecycle, per-worker briefs with owned paths, independent verification, shared board with `@name`/`@all` mentions, artifacts/reports | Named workers with isolated contexts, path ownership and non-overlapping implement scopes, shared board persisted in SQLite, batch verifier verdicts `pass`/`fix`/`needs_human`, finish gate over user requirements | No git worktrees or child processes: workers run on the client's native tool face; the path gate checks tool inputs only (client permissions remain the real boundary). Consensus/leader-election and monitor agent are out of scope for the provider-plugin shape. |
| MiniMax Code Advisor mode (on-demand `advisor()` tool + `proactive` review every N steps and before delivery, `NO_CONCERNS` silence, usage accounting) and community DSH advisor ports (`dsh-advisor`, `dsh-consult-advisor`, `@rayfinn/dsh-advisor-mode`) | Main/advisor separation, four consultation timings, transcript snapshot with stage instructions after the closing tag, silent `NO_CONCERNS`, timeout fail-open, separate advisor usage bucket, proactive delivery interception | `fusion_consult_advisor` internal no-arg tool in `on_demand`, automatic mid-run and final delivery reviews in `proactive`, `<transcript>` snapshot with truncation/elision, `NO_CONCERNS` parsing, `advisorTimeoutMs` fail-open, `role: "advisor"` usage | No provider-side special API and no fabricated advisor UI row: advisor calls are plain tool-less `callMessages` from the plugin; proactive mode buffers Main steps (no token-level streaming) so an unreviewed final answer is never streamed early. MiniMax's UI status row is represented only through control-service `/state` and logs. |
| Cognition Devin CLI/Desktop Fusion (frontier Lead + cost-efficient Sidekick, per-model billing, `/fusion` picker, `/session-stats` savings) | Lead/Sidekick wording and pairing guidance, model display prefixes, keeping budget/usage visibility | Pairing recommendation in docs, workflow-prefixed model names, per-role usage retention (`lead`/`worker`/`verifier`/`advisor`) | No billing/savings estimator or model picker UI: Magpie's own model list and provider panel remain the entry points. |
| `aa2246740/dsh-model-fusion` newer releases (0.2.x rework/scope growth, read-only Lead enforcement, requirement verdict evidence, baseline failures, model-fusion tests) and its docs `docs/EVIDENCE.md` | Comparison points for rework semantics, evidence-backed requirement verdicts, Lead read-only enforcement, and the idea of cache keep-alive while waiting on a Worker | Requirement verdicts with evidence in finish/review gates, only-grow `allowedPaths` rework, runtime write-tool exclusion for the Lead face (already present) | Cache keep-alive during Worker waits stays a post-0.15 optimization (explicitly deferred in `WORKFLOW-0.15.0.md`), not part of this release. |
| Community Magpie plugins index (`magpie-community/plugins`) and DSH fusion/advisor community plugins | Manifest/panel conventions, workflow-switching UX, option naming | Provider-panel workflow select with conditional per-workflow fields, `workflowOptions` small schemas, hot-save compatibility | No external plugin code was vendored; no host core patches. |

**Original additions in 0.15**: `gateway/path-gate.mjs` (path normalization /
overlap / write-path extraction), multi-owner session-bridge classification and
`toolu_fusionv_`/`toolu_fusions_` prefixes, `gateway_swarm_posts` board table and
`usageByRole`, verifier lane + delegation loop breaker in `gateway/coordinator.mjs`,
fresh-context verifier primitives in `gateway/worker.mjs`, the 9-key prompt loader
and new prompts (`model-verifier.md`, `advisor-main.md`, `advisor-advisor.md`,
`swarm-coordinator.md`, `swarm-worker.md`, `swarm-verifier.md`), pair
`workflow`/`workflowOptions` schema and CLI flags, panel P0 edit-version snapshot
and readiness gating, and the panel workflow editor.

**Explicitly deferred / known deviations**: no worktree isolation or subprocess
execution; proactive advisor cannot stream tokens; advisor has no client-visible
UI row; Swarm concurrency is LLM-wave concurrency, not concurrent tool execution;
cache keep-alive for waiting Leads is deferred; repo/package name remains
`magpie-fusion`; provider id was `fusion` in 0.15–0.20.1 and becomes `weave` in 0.21.0.

## 0.18 gateway retry-contract adaptation — provenance (2026-12-20)

No upstream source files were copied. The behavior was aligned with Magpie's
public gateway contract observed in 0.1.6860–0.1.6870 (`docs/subsystems/gateway-routing.md`,
#2780 model-unserved refusal caching, `far_reset.go` / `key_limit.go` / `session_cap.go`
`X-Should-Retry: false`, `retry_after_cap.go`, `Retry-After-Ms`). All parsing and
propagation code in `gateway/llm.mjs`, `gateway/plugin/routes.mjs`,
`gateway/coordinator.mjs`, `gateway/advisor.mjs`, `gateway/swarm.mjs`,
`gateway/worker.mjs` and `gateway/client-codec.mjs` is original to this repository.

## 0.19 gateway streaming-commit adaptation — provenance (2026-12-20)

No upstream source files were copied. The behavior was aligned with Magpie
0.1.6873 (#10269: honor an upstream `X-Should-Retry: false` per candidate,
including remote Magpie session-cap refusals #10166) and the documented
held-stream keepalive (`keepHeldAfter`, gateway-routing). `gateway/plugin/engine.mjs`
defers returning an SSE `Response` until the first real body byte or the turn
settles, and the tests in `test/gateway-plugin-stream-hold.test.mjs` are original.

## 0.20 full-stack optimization and native Responses — provenance (2026-12-20)

No upstream source files were copied. The provider contract was re-checked
against Magpie 0.1.6912–0.1.6923 (35 commits): the only plugin-discovery change
in that range is `dbc9a131` (a tagged repository's `magpie-plugin.json` may
point at its plugin subdirectory), documented in
`docs/subsystems/provider-plugins.md`; release 0.1.6923 is a TUI-only change
(tuidrive screen-read optimization).
Runtime plugin contracts, `also` protocol mapping and model configuration
stayed unchanged. The isolated smoke was run on Magpie 0.1.6923 (latest
release).

`gateway/responses-codec.mjs` and the Responses branches in
`gateway/client-codec.mjs` / `gateway/plugin/index.mjs` are original,
implemented from the public OpenAI Responses API request/response and SSE
event shapes and Magpie's documented `also` relay rule (the host relays listed
API packages to the plugin `fetch` unchanged). `gateway/plugin/panel.js` /
`panel.html` three-mode entry, control-service reliability, engine lifecycle,
and the backend hardening changes are original to this repository, as are the
new tests (`test/gateway-responses-codec.test.mjs`,
`gateway/plugin/test/responses-wiring.test.mjs`,
`gateway/plugin/test/io-robustness.test.mjs`, `test/gateway-store.test.mjs`).
No Magpie core files were modified.

## 0.21.0 provider-id rename — provenance (2026-12-20)

No upstream source files were copied. The provider id and model call-id prefix
were renamed from `fusion` to `weave` (`weave/<pair id>`, sentinel
`http://127.0.0.1:1/weave`, auth label "Local Weave (no API key)"). The
pre-0.21.0 `fusion/...` and bare `fusion` references remain refused as
self-routes, and incoming legacy `fusion/<pair id>` requests still normalize to
the same pair. The workflow enum (`fusion`/`swarm`/`advisor`), data directory
`~/.magpie-fusion/`, environment variables, SQLite database name/schema and
repo/package name `magpie-fusion` are unchanged. No Magpie core files were
modified.

## 0.21.1 image URL forwarding — provenance (2026-12-21)

No upstream source files were copied. The behavior follows Magpie v0.1.6940
commit `7a1c5d51` (#10872): a Responses `input_image` whose `image_url` is a
string or an object `{url, detail}` is translated, and a remote URL is carried
on as a URL image. Weave serves `/v1/responses` and Chat Completions natively
for `weave/<id>`, so its own codecs now do the same: `imageBlockFromUrl` in
`gateway/responses-codec.mjs` (shared with `gateway/client-codec.mjs`) turns a
public http(s) URL into an Anthropic `source.type: "url"` image and never
fetches it. The address rule is borrowed from yetone/magpie v0.1.6946
`internal/netguard/netguard.go` (`specialNets` and `Public`, lines 12-72, MIT):
only the list of non-public IPv4/IPv6 ranges and the rule that judges the IPv4
address inside an IPv4-mapped, NAT64 or 6to4 address were taken, reimplemented
in JavaScript. The tests are original. No Magpie core files were modified.

## 0.22.0 provenance (2026-12-21)

0.22.0 ("three fixed modes") reduces the plugin to exactly three call ids
(`weave/fusion`, `weave/swarm`, `weave/advisor`), one Lead+Worker combo per
mode, with lazy pairs.json migration, an explicit 400 contract for
unknown/disabled/unconfigured ids, explicit-only lead fallbacks, an async
control-service save lock, a self-refreshing member-model catalog, and a new
three-card themed panel. No upstream source files were copied; the code is
original to this repository. The ideas below were studied from public
upstreams:

1. **A fixed named slot per scenario** — the mode id IS the workflow name, and
   routing resolves one configured combo per named slot: studied from
   `musistudio/claude-code-router` @ `1a4462a92362e8c41d4539dc1a79fb85fccf9559`
   (`src/utils/router.ts` `getUseModel`, MIT) and from the fixed role sets of
   `Aider-AI/aider` @ `5dc9490bb35f9729ef2c95d00a19ccd30c26339c`
   (`aider/models.py`, `architect_coder.py`, Apache-2.0). Ideas only, no code.
2. **Content-hashed config backups** — the first strict write of a legacy
   pairs.json backs the original bytes up to
   `pairs.json.legacy-<first 12 hex of the bytes' SHA-256>.bak` (wx + fsync,
   never overwritten, a conflicting same-name backup aborts with
   `pairs_backup_conflict`): idea from `musistudio/claude-code-router` @
   `6b6ca0cbc47398fb95d55cf01cc5734d45da1130` (`config-repository.ts`, MIT).
   Idea only, no code.
3. **A fixed code-defined model id set** — the served id list is defined in
   code, not user data: idea from `magpie-community/plugins` @
   `282c9182f5af464aa9b0565d1194218c5ee0cd99`
   (`packages/openai-decisions/index.mjs`, MIT). Idea only, no code.
4. **The retry contract** — why an unserved mode answers 400 with
   `x-should-retry: false` and never "model not found" wording:
   `yetone/magpie` @ `5674a65bf175347b400ee65e589e4ad758e25948`
   (`internal/gateway/fallback.go` `retryable` ~L2826,
   `internal/provider/plugins.go` `ModelUnserved` ~L1156, MIT). Magpie consumes
   the header while re-serializing, so clients see a plain 400 with no failover
   and no model bench.
5. **Theme tokens / pane / wallpaper contract and the bridge behavior** —
   `yetone/magpie` @ `5674a65` (`internal/gui/pluginpages.js:33-66`,
   `internal/gui/pagebridge.js:134-144` + `271-298`,
   `internal/gui/assets/app.css`, MIT); the theme-across-navigation handoff idea
   from `magpie-community/plugins` window-warmup @ `282c918` (`page/boot.js` +
   `web/app.ts`, MIT) — we use a URL fragment because the 302 rebuilds the
   query, plus a live theme listener that re-applies changes on the control
   page.
6. **Measured host behaviors (2026-12-21)** — Magpie hands the plugin the bare
   mode id and strips `:effort`/`[1m]` suffixes before the plugin sees them; an
   unregistered `weave/*` id IS forwarded to the plugin (which is why the
   explicit 400 matters); image support for a mode is decided by Magpie at its
   gateway from the declared `modalities.input`; `provider.models()` is re-read
   only at start, hourly, or on a manual refresh; a contended save busy-wait
   froze the single Bun process that runs all plugins (~1.9 s for a 2 s lock
   hold); disconnect via `init.signal`; the Bun runtime was identified from
   state.json. These were measured in an isolated sandbox, not read from
   source.

No Magpie core files were modified.

## 0.23.0 provenance (2026-12-22)

0.23.0 ("native options and severance") moves the whole configuration chain onto
Magpie's native plugin options bridge: the three mode combos live only in
`options.pairs`, saved by the panel through `options.set`; the host then reloads
the plugin and refreshes the model list on its own. No upstream source files
were copied; the code is original to this repository.

1. **Native plugin options as the config store** — saving plugin configuration
   through the host's own `options.get`/`options.set` bridge (web equivalent:
   `POST /api/plugin-pages/options`), persisted by the host in its own
   plugins.json, with the host reloading the plugin and re-running
   `provider.models()` after a set: idea studied from `yetone/magpie` @
   `d6f224b` (Apache-2.0). Idea only, no code.
2. **The 0.22 control plane is deleted, not wrapped** — control-service.mjs,
   pairs-cli.mjs, the hot `~/.magpie-fusion/pairs.json` writes, the
   cross-process lock, the revision/409 protocol, the per-process token and the
   control-page navigation, the `servicePort` option, the legacy
   `leadModel`/`workerModel` option keys, the `.generated/pairs.js` feed and
   `.generated/control.js` metadata, plus their tests. Rationale: native
   `options.set` already covers everything that stack existed for — atomic
   hot writes, automatic plugin reload, automatic model-list refresh — so the
   self-built service was pure duplication with a wider attack surface (a
   loopback HTTP server with a bearer token) and a second source of truth.
   Measured on an isolated Magpie 0.1.7042 sandbox (evidence script
   `native-save-probe.mjs`, GATE native-save PASS): save 27 ms, model list
   updated automatically after 372 ms with no manual refresh click, a stream
   already in flight finished on the old config, the next request used the new
   lead, and the options were persisted in the host's own plugins.json.
3. **Hard severance, no migration, no backup** — 0.23 reads none of the deleted
   artifacts (it was verified there was no user configuration worth preserving:
   the live plugins.json had no options for this plugin and the pairs.json was
   an empty table). The unconfigured-mode 400 text and the loadPairs log line
   both point at the severance ("config lives in the Weave plugin options; the
   old pairs.json and option keys are no longer read") instead of pretending
   the mode was never configured. Sandbox proof (smoke 18/18): a garbage
   pairs.json planted at the old path stays byte-identical and no backup, lock,
   or feed artifacts appear.

No Magpie core files were modified.

## 0.24.0 provenance (2026-12-22)

No upstream source files were copied. Two changes:

1. **Public-name completion**: the GitHub repository and package name moved from
   `magpie-fusion` to `magpie-weave` (the 0.21.0 rename changed the provider and
   call-id surface to `weave` but kept the repo/package name, which read as a
   Fusion-only plugin). The data dir `~/.magpie-fusion/`, the env vars, the SQLite
   filename and the internal `fusion_*` tool names are protocol/data names and
   stay unchanged.
2. **Delegation exploration trace**: a Worker brief now also carries the Lead's
   pre-delegation read-only exploration (narration, client read tools and their
   results) rendered by `renderLeadExploration` — the Cognition "share full
   trajectories" principle and the Ask Devin exploration-injection recipe
   (cognition.com/blog/dont-build-multi-agents, read 2026-12-22). No code was
   taken; the new brief section is original.

## Reference headers

Files carrying adapted material carry a provenance comment in their header
pointing at the upstream file:line and this document (UPSTREAM.md), as required
by the Stage 1 task book ("gateway/ 内参考性文件头注明 Apache-2.0 出处").
