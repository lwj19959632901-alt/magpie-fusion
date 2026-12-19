# magpie-fusion

Fusion's Lead + Worker engine published as a **Magpie provider plugin**: every
preset pair is exposed as one model id (built-in `fusion/auto`). A request
enters Magpie, the plugin runs the full Fusion orchestration in-process — a
strong **Lead** model plans, delegates and reviews, a cheap **Worker** model
executes — then produces the Anthropic Messages response itself.

- Version: `0.13.0` (see [README.md](README.md) for the changelog, Chinese)
- Runtime: Node.js >= 22.5 (uses the built-in `node:sqlite`, zero third-party
  dependencies)
- License: Apache-2.0

## Install (Magpie plugin)

The repository root `package.json` is the Magpie plugin package (`main` points
to `gateway/plugin/index.mjs`; the `magpie` manifest declares the Fusion panel
and options):

```bash
# 1. Install into Magpie (the GitHub repo; Bun puts it into ~/.config/magpie/plugins)
magpie plugin add github:lwj19959632901-alt/magpie-fusion

# 2. Log in once (even the keyless method needs an account entry)
magpie plugin login fusion
# or in the Magpie UI: Fusion -> "Local Fusion (no key needed)"

# 3. Restart Magpie once; pair edits after that need no restart
```

You can also find Fusion in Magpie's Plugins -> Discover -> "Unofficial, on
GitHub" (the repo carries the `magpie-plugin` topic).

After installing, `curl http://127.0.0.1:3425/v1/models | grep fusion` should
list `"id":"fusion/auto"`. Full documentation (Chinese) lives in
[README.md](README.md) and [gateway/plugin/README.md](gateway/plugin/README.md).

## What it is

Fusion answers with two models instead of one: the Lead owns judgment,
briefs and review; the Worker (a persistent, cheaper model with its own
context) does the actual work. The Lead's tool face excludes write tools —
all workspace changes go through `fusion_delegate` to the Worker, enforced
by the runtime, not by prompting.

Highlights of 0.13.0: true token-by-token Lead streaming (single-route
engines), an upstream SSE parser hardened against every real provider shape
measured through the Magpie gateway (missing `data.type`, keepalive comments,
thinking/signature blocks, `message_delta` usage overrides, empty bodies,
mid-stream errors, chunk-boundary splits), per-session turn serialization,
session TTL/LRU eviction, stat-gated config reads, 15-second SSE keepalive
pings, full engine disposal on plugin teardown, bounded Worker transport
retry, a dead-token-frozen panel with row-level DOM reuse and a11y labels,
and a 30-day SQLite retention prune.

## Configuration (options)

| option | meaning | default |
| --- | --- | --- |
| `leadModel` | Lead model, e.g. `dumate/kimi-k31` | empty (required; requests 400 until set) |
| `workerModel` | Worker model, e.g. `workbuddy/hy4flash` | empty (falls back to `leadModel`) |
| `pairs` | legacy panel-saved pair table; a non-empty array is the legacy runtime source of truth, overridden by a `hot:true` file | `[]` (file side active) |
| `servicePort` | loopback control-service port; binds `127.0.0.1` only | `39427` |

The self-loop sentinel: `fusion/...` is always refused, both at construction
and right before every outbound HTTP write. Outbound calls go to
`http://127.0.0.1:3425` (the local Magpie gateway) over `node:http`.

## Tests

```bash
node --test test/*.test.mjs                        # engine layer (216)
cd gateway/plugin && node --test test/*.test.mjs   # plugin layer (213)
```
