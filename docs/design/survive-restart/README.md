# Crash-Safe Restart Recovery (`survive-restart`)

> Status: Stage 0 Design Note (Revised)  
> Scope: `RS-3`, `RS-6`, `RS-7`, `IN-1`, `RQ-1`/`RQ-2`/`FD-5`, `DL-1`/`DL-2`, `WN-3`

## Goal

Make the durable SQLite event log and records the single source of truth across both graceful stops (`Gateway.stop()`) and sudden process deaths (`SIGKILL`, container image updates, node reboots). After a restart, a replacement daemon continues from durable state:

- **Nothing admitted is refused** because the daemon restarted.
- **Nothing open is forgotten** while a harness still waits on it — and nothing dead stays open.
- **Nothing in flight is silently dropped** or duplicated where the platform can prevent it.

---

## 1. New Invariant Promises (`docs/INVARIANTS.md` Rewrite Targets)

### 1.1 `RS-6` (Queued Input), `IN-1`, and Wake Delivery (`WN-3`)

- **New `RS-6` promise**: Admitted, not-yet-started inputs in every interactive session (`snapshot.queued` excluding `snapshot.turn.inputIds`) survive both graceful daemon stops and crashes (`SIGKILL`).
  - On `Gateway.stop()`, both detaching (`Lane.detach`) and non-detaching (`Lane.close`) interactive lanes stop with `{ preserveQueue: !sessionKey.startsWith('run:') }`. When `preserveQueue === true`, `Lane.stopTimers` clears `this.queue = []` in memory **without** emitting `input.rejected` and calls `this.notifyIdle()` (so `whenIdle()` never hangs on the 3 s stop bound); `endTurn()` emits any requeue `input.admitted` (with full `InputRecord`) without pushing back onto `this.queue`. Permanent closes (`session.close`, `session.archive({ close: true })`, revoked executor, explicit `cancelQueue`) keep `preserveQueue: false` and reject queued inputs with `lane_closed: <reason>`.
  - On `Gateway.start()`, after dangling turns finish adoption or settlement (strictly gated by an adoption barrier, §5.1), every interactive non-ended session with leftover `snapshot.queued` restores its queue via `Lane.restoreQueued()` in first-admission `seq` order, preserving retry counts (`attempts = admissions - 1`, `IN-2`) and running each input once. (`mode: 'interrupt'` inputs that had been `unshift()`ed in memory restore in deterministic FIFO first-admission `seq` order after a crash.)
  - Explicit settlement (never leaving ghost IDs in `snapshot.queued`): `run:*` task runs (`Runs.settleAllDangling`), ended sessions (`session_ended`), sessions whose configured agent was removed (`agent_unavailable`, `FC-1`), observed (hand-opened) sessions whose observe adapter does not restore queued inputs when `modules.start()` rebinds them (`host_restarted`), and legacy pre-upgrade `input.admitted` records missing `InputRecord` (`host_restarted`).
- **`IN-1` update**: Every admitted input still reaches exactly one terminal state (`input.consumed`, `input.rejected`, `input.cancelled`), but host restart is no longer a rejection cause for unstarted queued inputs; it only settles unconsumed inputs of an unadopted running turn (`host_restarted`), non-restorable observed leftovers, or missing-payload legacy entries.
- **`WN-3` wake delivery update**: A wake pushed to a hosted session (`deliverListenSystemInput`) transitions `listen_items.state` to `'delivered'` atomically with `input.admitted` inside `Hub.batch` on the shared SQLite DB, using a deterministic `inputId`. A queued wake survives restart and runs once; a crash mid-delivery neither loses nor duplicates the wake.

### 1.2 `RS-7` (Open Requests & Restart State), `RQ-1`, `RQ-2`, and `FD-5`

- **New `RS-7` promise (requests)**: Open requests are no longer memory-only state lost on restart. This lays the durable-request foundation required for long-lived (e.g. 24 h) human waits, **without** changing `requestTimeoutMs` defaults or adding 24 h timeout policy here.
  - Every `request.opened` is durable in the session log (`SessionSnapshot.pendingRequests` + `pendingMeta`).
  - On restart, if the session's harness can adopt (`HarnessAdapter.adopts === true`: Codex Unix, Claude Code with hold, remote executor `HX-11`, adopting bridge/module harnesses) and still holds the request, the request is hydrated into `Lane.requests`, indexed in `Hub.where`, and remains open and **answerable on every surface**: `requests.list` (`answerable: true`), `feed.deliveries` (channel cards stay `sent`), channel interactive buttons (`req:...` and `ask:...`), plain-text numbered/quoted DM replies, local/remote clients, and `acp-server`.
  - If the harness cannot adopt, died, or confirms on reattach/rebind that the request is no longer held, the daemon immediately emits an explicit `request.resolved` with `decision: null`, `by: 'runtime_cancelled'`, and `reason` (e.g. `'host_restarted'`, `'harness_closed'`, `'executor_restarted'`, `'executor_revoked'`). On clean stop of a non-adopting lane (`Lane.close()`), idle open requests not owned by an active turn are also withdrawn immediately (`reason: 'host_restarted'` on gateway stop, `'lane_closed'` on permanent close). `FeedDeliverer` closes every open channel card/receipt as withdrawn (never answered or denied).
  - Remaining intentionally non-persistent state in `RS-7`: live voice sessions (`live.*`), in-memory provenance cache, streaming CoT progress bubbles, Lark post-ack download crash window, and in-memory loop-guard pair counters.
- **`RQ-1` & `RQ-2` updates**: `Lane` rebuilds `this.resolved` (as a map retaining the logged decision and `allowSessionAs`) from the durable log at open so a settled or withdrawn request can never be answered again after restart. `settleDangling()` and non-adopting idle-request cleanup always emit `request.resolved` (`decision: null`, `by: 'runtime_cancelled'`, `reason`) before `turn.completed`. Hydrated requests do **not** arm timeout timers until the harness confirms the request is still live, preventing a dead harness's request from being misclassified as `Denied (timeout)`.
- **`FD-5` update**: `FeedDeliverer.reconcileOpenRequests()` runs after `adoptRunningTurns()` (with adoptable pending requests hydrated in `Lane.requests`), so live/reconnecting adoptable requests stay open while withdrawn requests close with `[Withdrawn]` / `Withdrawn (<reason>)` instead of `[Resolved]` / `'Resolved'`.

### 1.3 `DL-1` and `DL-2` (Outbox Crash Recovery)

- **New `DL-1` / `DL-2` promise**: `daemon_outbox_inflight` persists outbound recovery metadata (`msg`, `as`, `cause`, `preview`, optional `edit` replay payload, and internal `suppressUncertainNotice`) while an attempt is in flight (deleted atomically on settlement).
  - On restart, after channel adapters are initialized for outbound use (with inbound gated, §5.1) and before `FeedDeliverer.start()` / `Ingress.resolveDeferred()`, `Outbox.recoverAsync()` inspects each stale in-flight record:
    1. **Channel declares `ChannelCaps.outboundDedup` and `now - startedAt <= windowMs`** (or an idempotent `edit`/`finalize` on a known `providerMessageId` where `caps.edit === true`): Replay **once** with the exact same `operationId` (guarded by `attemptTimeoutMs`, respecting `DL-4` multi-account isolation). Settle `'delivered'` on success, `'rejected'` on non-retryable error, or `'unknown'` on timeout/retryable failure.
    2. **Channel cannot deduplicate, dedup window expired, channel offline/missing, or replay fails**: Settle `'unknown'` (never resend on non-deduplicating channels) **and** emit an idempotent owner feed notice (`eventId = 'delivery_uncertain:' + operationId`) stating that the message may not have arrived and summarizing what it was.
  - `Compositor.restore()` falls back to `outbox.get(`${base}:open`)?.providerMessageId` when `render.anchor` was not yet written before crash, adopting and finalizing a replayed `:open` card in place instead of sending a duplicate `:final` message.
  - Self-originated `delivery_uncertain` feed sends carry internal `suppressUncertainNotice: true` (keeping valid `kind: 'notice'`) so they never recursively emit another `delivery_uncertain` notice (bounded depth <= 1).

### 1.4 `RS-3` (Claude Code Running Turns)

- **New `RS-3` promise**: When configured with the detached hold supervisor (`hold` transport), a Claude Code turn running across a local `aio` daemon restart (`stop()` or `SIGKILL`) is **taken back** via Unix socket reattach + bounded stdout ring replay + live MCP endpoint refresh (`turn.adopted`), completing once with pending `can_use_tool` / `AskUserQuestion` requests still answerable.
- When a running turn **cannot** be taken back (hold disabled/stdio mode, `aio-hold` itself killed, whole container/node rebooted, or ring overflow after CLI exit): the daemon never auto-reruns the turn (`CLAUDE_CODE_RESUME_INTERRUPTED_TURN` remains scrubbed), immediately settles the turn `ambiguous (host_restarted)` (clearing busy state), withdraws any open requests as `runtime_cancelled` (`reason: 'host_restarted'`), posts an idempotent owner feed notice (`turn_cut:<turnId>`) explaining what was cut, runs any restored queued inputs (Part A), and resumes the same native Claude Code session (`--resume <sessionId>`) on the next turn.

---

## 2. The Four Forbidden Outcomes & Exact Prevention Mechanisms

### 2.1 Forbidden: An Input Run Twice

| Vector | Prevention Mechanism |
|---|---|
| **Pre-`startTurn` crash window** (daemon `SIGKILL`ed after sending prompt to a surviving harness, before `turn.started` hits SQLite) | `Lane.pump()` commits `turn.started { initiator: 'host', turnId, inputIds: [...ctx.records, ...inputs].map(i => i.inputId), ... }` to SQLite **before** calling `session.startTurn(...)`, keeping `t.context` excluded from `endTurn` consumed/rejected reconciliation (as `lane.ts:2108` already does) so `Lane.rebuildContext()` (`lane.ts:1625-1639`) accurately marks handed context and resets `ctxDropped`. `Lane.onHarnessEvent` `case 'turn.started'` drops duplicate harness `turn.started` when `ours && t.logged`. If `s.startTurn(...)` throws after `t.logged = true`, `Lane.pump()` marks `status: 'failed', retryable: true` **only** when the error explicitly sets `preSend === true` (synchronous validation before writing to transport); all transport/async errors settle `status: 'ambiguous', retryable: false` so already-dispatched inputs are never requeued. |
| **Adopted turn vs restored queue race** | `Lane.open()` awaits an explicit `adoptionBarrier` until the harness's initial synchronous events (`session.bound`, `turn.adopted`) drain through `consume()`; `Lane.restoreQueued()` unshifts restored items into `this.queue` and skips `this.pump()` whenever `this.dangling` is still pending adoption (`turn.adopted` keeps them queued behind the live turn; `settleLeftover()` pumps only if unadopted). |
| **Queued input replay & retry limit** (`IN-2`, `HX-9`) | `restoreQueued()` filters out `this.queue`, `this.turn.inputs`, and `snap.turn.inputIds`, sorts by first-admission `seq`, sets `attempts = admissions - 1`, and writes full `InputRecord` on requeue `input.admitted` (safe across compaction). |
| **Channel / client / schedule redelivery** | Deterministic IDs (`envelopeInputId`, `schedule:<id>:<scheduledAt>`, `client_ops` `opId`) deduplicated against `Lane.known` rebuilt from log (`IN-5`, `PR-3`). |
| **Wake delivery replay** | Atomic SQLite commit of `input.admitted` + `listen_items.state = 'delivered'` plus deterministic wake `inputId` (§4). |

### 2.2 Forbidden: A Request Answered Twice

| Vector | Prevention Mechanism |
|---|---|
| **Concurrent resolution across surfaces** | Every surface funnels through `Lane.resolveCommand()` under `Lane.serial()` (`RQ-1`). `Lane.settle()` commits `request.resolved` (atomically with `prepareRespond` in `Hub.batch` for `HX-11`), removes from `this.requests`, and records in `this.resolved` synchronously before awaiting `session.respond()`. Second callers get `already_resolved`. |
| **Post-restart late click / client retry** | `Lane` rebuilds `this.resolved: Map<string, { decision: Decision | null; allowSessionAs?: 'allow_once'; secret?: boolean }>` from the log at construction. Late clicks / `resolve` frames return `already_resolved` immediately. |
| **Crash between logging `request.resolved` and delivering `respond` to a surviving harness** | **Remote executor (`HX-11`)**: `request.resolved` + `respond` outbox row (`cid = r:<requestId>`, `esid`-fenced) commit atomically in `Hub.batch`; executor writes fsync'd `respond.intent` before invoking harness (`replayed` / `unknown` — never called twice). **Local adoptable harnesses (Codex Unix, Claude hold)**: If the harness already received `respond`, it does not re-offer `requestId`. If the daemon died before writing `respond` to the socket, the harness re-offers `requestId`; seeing `requestId` in `this.resolved`, `Lane` does **not** re-open to humans — it forwards the logged `Decision` once via `session.respond()` (applying `allowSessionAs: 'allow_once'` if recorded), or sends `{ kind: 'deny', message: 'request already cancelled or secret answer unavailable after restart' }` when `decision === null` so the harness never deadlocks. |
| **Early answer before re-offer / session open** | Inbound traffic and `LocalServer` stay gated until `adoptRunningTurns()` finishes (§5.1), so local adopting harnesses confirm or withdraw before any human can click. For remote executors (`HX-11`), `adoptRunningTurns()` opens the `RemoteSession` (with `prepareRespond`) before opening surfaces, so answers submitted while offline commit durably via `Hub.batch` instead of dropping on `this.session === undefined`. |
| **Duplicate `request.opened` on reattach** | Hydrated `Lane.requests` entries mark `confirmed = true` on harness re-offer without appending a duplicate `request.opened`. `feed_deliveries_dedupe` suppresses duplicate channel cards. |

### 2.3 Forbidden: A Message Sent Twice to a Person

- **Capability contract (`packages/protocol/src/channel.ts`)**: Add optional `outboundDedup?: { windowMs: number }` to `ChannelCaps`. Recovery replays an interrupted `outbox.send()` **only if**:
  1. `InFlightDelivery.msg` is present.
  2. The exact `(channel, account)` adapter is running (`DL-4` — never falls back to another bot).
  3. `adapter.caps.outboundDedup` is declared with `windowMs > 0`.
  4. `now - startedAt <= adapter.caps.outboundDedup.windowMs`.
  5. `recoverAsync()` registers `operationId` in `Outbox.inflight` synchronously before awaiting.
  - For interrupted `outbox.deliver()` calls that perform an idempotent `edit`/`finalize` on a known `providerMessageId` (`Compositor.finish`, `closeQuestion`, `deliver.update`), recovery may replay once when `caps.edit === true` and `InFlightDelivery.edit` is persisted; otherwise it settles `unknown` using the persisted `preview`.

- **Exact channel deduplication matrix**:

| Channel | Can Dedupe Across Restart? | Mechanism & Bounds | Notes / Caveats |
|---|---|---|---|
| `channel/lark-bot` | **Yes** (within TTL) | `uuidFor(account, op.operationId, part)` (50-char SHA-256 hex) passed as Lark `uuid` on `im.v1.message.reply` / `create`. Lark deduplicates `uuid` for **1 hour**; adapter declares `outboundDedup: { windowMs: 45 * 60_000 }` (15 min safety margin). | `sendOverflow()` accepts optional `dedupKey` (defaulting to `${id}:more` for `editProcess`, `${op.operationId}:overflow` from `sendProcess`). `sendProcess()` CardKit entity creation has no `uuid`, but the message send uses `uuidFor(...)` so the recipient still receives at most one message; `Compositor.restore()` adopts `:open` via `outbox.get()` fallback when `render.anchor` is absent. Past 45 min → do not resend. |
| `channel/persona` | **No by default** (opt-in) | Sends `client_msg_id` (`session`) and `X-Persona-Op-Id` (`assistant`, `push`, `card`). Defaults to `outboundDedupWindowMs: 0` (`outboundDedup` omitted); advertises `caps.outboundDedup` **only** when the deployment explicitly configures `outboundDedupWindowMs > 0` for a hub verified to enforce idempotency on all configured endpoints. | Fail-safe default avoids double-sends against custom hubs that ignore `X-Persona-Op-Id`. |
| `channel/mail` | **No** | SMTP relays do not deduplicate RFC `Message-ID` across separate transactions, and `MemoryMailStore` is in-memory. `outboundDedup` omitted. | Always settles `unknown` + owner feed notice on crash. |
| `channel/jsonl-bridge` & module channels | **No by default** (opt-in) | Forwards `op.operationId`; `outboundDedup` omitted unless peer/module explicitly declares `caps.outboundDedup` backed by a deduplicating platform. | Fail-safe default prevents duplicates on unknown transports. |
| `channel/mailbox` | **No** (N/A) | Buffers in-memory candidates until `turnCompleted`. | `outboundDedup` omitted. |
| `channel/http-webhook`, `channel/provider` | **N/A** (inbound-only) | `send()` always rejects non-retryable. | Never enters in-flight recovery. |

- **Owner feed fallback, anti-suppression, and loop prevention**:
  - When an interrupted send cannot be safely replayed (or replay fails/times out), `Outbox` settles `status: 'unknown'` and emits `waits.addOwnerNotice('delivery_uncertain:' + r.operationId, block)` with channel/conversation, session/turn reference, and sanitized `r.preview` (≤ 240 chars, never secrets).
  - **Bypass `mirrored` suppression**: `FeedDeliverer.onOwnerNotice()` (`feed-deliverer.ts:662-696`) must **not** suppress `delivery_uncertain` or `turn_cut` notices as `mirrored: true` even when the owner's DM matches `turnRoutesForNotice()` (a subsequent restored turn starting on the owner DM must never hide a notice that an earlier send failed or turn was cut).
  - **Startup crash durability**: `FeedDeliverer.start()` backfills any recent wait-free `delivery_uncertain:` / `turn_cut:` rows in `wait_notices` lacking a `feed_deliveries` entry (deduped via `feed_deliveries_dedupe`), closing the crash window between `addOwnerNotice` (Steps 4/6) and `startupBuffer` drain (Step 7).
  - **Zero infinite loops**: Keep valid `kind: 'notice'` (never mutating the closed `OutboundKind` union in `packages/protocol/src/host.ts:362`); tag `delivery_uncertain` sends with internal non-protocol `suppressUncertainNotice: true` on `Delivery` / `InFlightDelivery` so a crashed `delivery_uncertain` push settles `unknown`, marks its `feed_deliveries` row `'failed'` (visible in `deliveries.list` / `notices.read`), and never emits a nested notice (depth <= 1).

### 2.4 Forbidden: A Request Shown as Open That No Harness Waits On

| Harness State on Restart | Action at `Gateway.start()` | Log & Surface Result |
|---|---|---|
| **Non-adopting harness** (Codex stdio, ACP, Claude Code without hold, non-adopting bridge/module) — turn open | `adoptRunningTurns()` calls `lane.settleLeftover()` → `settleDangling()` emits `request.resolved { requestId, decision: null, by: 'runtime_cancelled', reason: 'host_restarted' }` for every open request, then `turn.completed { status: 'ambiguous', error: { code: 'host_restarted' } }`. | `snapshot.pendingRequests` is empty; `requests.list` omits it; `FeedDeliverer` closes cards with `[Withdrawn]` / `Withdrawn (host restarted)`, never answered, denied, or generic `Resolved`. |
| **Non-adopting harness** — idle (`!snap.turn`) with open `pendingRequests` | `adoptRunningTurns()` calls `lane.withdrawLeftoverRequests('host_restarted')`. (On clean `Gateway.stop()`, `Lane.close()` already withdraws idle open requests immediately.) | Explicit `request.resolved` (`decision: null`, `by: 'runtime_cancelled'`, `reason: 'host_restarted'`) emitted; channel cards closed as withdrawn. |
| **Local adopting harness** (Codex Unix, Claude Code with hold) — reattach succeeds | Hydrate `snap.pendingRequests` into `Lane.requests` (and `Hub.where`) with `confirmed = false` and **no timeout timer armed yet**; open session and confirm via `thread/resume` + `afterResume()` (Codex) or `reattach` + initial `initialize` response (Claude hold). Confirmed requests arm remaining timeout from `openedAt` and stay open & answerable; unconfirmed requests after confirmation / 2 s grace are withdrawn with `reason: 'host_restarted'`. | Only requests the harness actually waits on remain open; dead requests are withdrawn, never falsely timed-out as `Denied`. |
| **Local adopting harness** — server/hold process died | `open()` fails to reattach or reports worker gone → `settleLeftover()` / `withdrawLeftoverRequests('harness_closed')`. | Open requests withdrawn immediately; never left dangling. |
| **Remote executor (`HX-11`)** — offline at host restart | Hydrate `snap.pendingRequests` into `Lane.requests` (no timeout timer while away) and open `RemoteSession` (with `prepareRespond`) so `FeedDeliverer.reconcileOpenRequests()` keeps valid cards open and humans can answer durably. On reconnect, `open` response (`rebound` with `openRequests`, or `opened`/`rebuilt` with `∅`) runs `withdrawOpenRequests(r, held)` with structured `reason` (`'harness_closed'` / `'executor_restarted'`). Revocation immediately withdraws with `reason: 'executor_revoked'`. | Open while remote binding may still be alive; withdrawn immediately on reconnect/rebind if gone or on revoke. |

---

## 3. Claude Code Analysis & `aio-hold` Design (`RS-3`)

### 3.1 What Native `--resume <sessionId>` Does and Does Not Give

- **Gives**: Conversation transcript persistence on disk (under `CLAUDE_CONFIG_DIR`). Starting a fresh `claude` CLI with `resume: <sessionId>` loads prior turns so the **next** input continues the conversation seamlessly.
- **Does NOT give**:
  - Does **not** keep an in-flight turn running when the `claude` CLI process exits (on daemon `stop()` or `SIGKILL`, the stdio child dies, terminating the active API stream and tool calls mid-flight).
  - Does **not** preserve or replay blocked `can_use_tool` / `AskUserQuestion` control requests after CLI exit.
  - `CLAUDE_CODE_RESUME_INTERRUPTED_TURN` remains **scrubbed** (`adapter.ts:263`, `#RS-3 #SE-1`): auto-replaying an interrupted turn can double-execute side effects (`git push`, external calls).
  - Claude Code's own `--bg` mode exposes only terminal UI, not a structured SDK transport.

### 3.2 `aio-hold` Architecture & Verified Agent SDK (`0.3.x`) Integration

Uses two public `@anthropic-ai/claude-agent-sdk` `0.3.x` interfaces (`spawnClaudeCodeProcess` + `Query.setMcpServers` / `Query.reinitialize`) verified directly against `sdk.mjs` and mirrors `CodexHarness` Unix-socket lifecycle (`adopts = true`, `detach()`):

```
aio daemon (ClaudeCodeHarness, hold enabled)
  └─ SDK query({ spawnClaudeCodeProcess })
       └─ HoldProcessClient (SpawnedProcess over Unix socket JSONL)
            │   dir 0700 / socket 0600, same UID
            ▼
aio-hold (small detached supervisor, rarely upgraded)
  ├─ spawns & holds `claude` CLI child stdio pipes
  ├─ bounded per-worker stdout ring buffer (default 4 MiB / 4096 lines)
  ├─ epoch fencing (rejects stale writers with `stale_epoch`)
  └─ keeps exited worker ring + exit status for grace TTL (5 min)
```

- **Configuration** (`harness/claude-code/src/module.ts`, additive): `hold?: { enabled?: boolean; spawn?: 'own' | 'daemon' | 'none'; socketPath?: string; stateDir?: string; ringMaxBytes?: number }`. `adopts = true` and `detach()` are enabled when `hold.enabled` is true; otherwise plain stdio (`adopts = false`).
- **Wire protocol (Unix socket JSONL)**:
  - `hello { protocolVersion, clientId }` → `hello.ok { holdPid, workers: [...] }`
  - `spawn { holdId, sessionId, command, args, cwd, env }` → `spawn.ok { holdId, pid, epoch }` (env passed only over `0600` socket to child, never logged or in argv)
  - `reattach { holdId, afterSeq }` → `reattach.ok { holdId, epoch, alive, exitCode, signalCode, gap, buffered: [{ seq, data }] }` (increments `epoch`, detaches prior client, replays `seq > afterSeq`)
  - `stdin { holdId, epoch, data }` / `detach { holdId, epoch }` / `kill { holdId, epoch, signal }`
  - Push: `stdout { holdId, seq, data }`, `exit { holdId, code, signal }`
  - Security: `0700` dir, `0600` socket, same UID; `aio-hold` never writes stdout payloads to disk.
- **Four concrete SDK integration invariants (verified against `sdk.mjs` & `packages/host-mcp`)**:
  1. **Host MCP continuity across restarts**: `McpHttpEndpoint` binds ephemeral port `0` (`packages/host-mcp/src/http.ts:68`) and `HostMcpServer` holds bearer tokens in memory (`server.ts:81,117`). A surviving `claude` CLI's initial `--mcp-config` points to the dead daemon's port/token. On reattach, once `Query.initialization` resolves, `ClaudeCodeSession` immediately calls `await query.setMcpServers(...)` (`sdk.mjs` `subtype: 'mcp_set_servers'`, sent over the `0600` Unix socket, never in argv) to update `agents_io` with the new daemon's loopback URL and freshly minted bearer token (preserving any user-configured `mcpServers`). *(Optional deployment hardening: fixed loopback `hostMcp.port` + persisted token hashes can eliminate even the brief restart-window MCP refusal.)*
  2. **Detaching cleanly without triggering SDK process-kill traps**: `ProcessTransport.close()` (`sdk.mjs`) calls `processStdin.end()` and schedules `kill('SIGTERM')` → `SIGKILL` after 2 s unless `process.killed` is true, and the SDK's global `process.on('exit')` tracker (`i_.killAll()`) calls `e.kill('SIGTERM')` on every tracked `SpawnedProcess` with `!e.killed`. Therefore `ClaudeCodeHarness.detach()` calls `holdClient.detach()` **before** closing `Query`: `HoldProcessClient.detach()` sends `{ t: 'detach', holdId, epoch }`, closes the socket, and flips into detached mode where `killed` returns `true` and `stdin.end()`, `stdin.write()`, `kill()`, and `SpawnOptions.signal` are all no-ops — guaranteeing neither `ProcessTransport.close()` nor `i_.killAll()` ever EOFs or kills the held CLI.
  3. **Ordered adoption, `initialize` vs `reinitialize`, and ring deduplication**:
     - Construct `ClaudeCodeSession` with `adopt: HoldTurnSnapshot` **before** calling `query()` / `session.attach(q)`: populate `this.turn` immediately and emit `turn.adopted` right after `session.bound` (before `pump()` reads any replayed frames), mirroring `CodexSession`.
     - Because `new Query(...)` immediately sends `initialize({ first: true })`, whose response already returns `pending_permission_requests` and `pending_user_dialog_requests`, **do not** call `query.reinitialize()` immediately after `new Query()` on restart (doing so is redundant and triggers a second `PreToolUse` hook cancel/retry on isolated sessions per `sdk.d.ts:2987-2994`). Reserve `query.reinitialize()` strictly for in-process mid-session socket reconnects.
     - During `reattach`, `HoldProcessClient` filters/suppresses historical `control_request` frames from `buffered` (relying on `initialize({ first: true })` for the authoritative live pending requests). To prevent duplicate log entries when `lastSeq` lags behind a `SIGKILL` while keeping `harness/claude-code` strictly within `scripts/boundaries.json` (`may: ["packages/protocol"]`), `ClaudeCodeSession` persists `lastSeq` together with bounded `seenMessageUuids` / `seenToolUseIds` in `HoldTurnSnapshot` on durable message/item emissions and seeds its dedup sets from that snapshot at adopt construction.
  4. **Draining already-exited workers (`alive: false` with buffered `result`)**: When `reattach.ok` reports `alive: false` with buffered stdout, `HoldProcessClient` keeps `exitCode === null` and `signalCode === null`, silently absorbs `stdin.write()` (the SDK's initial `initialize` write, since `Query.readMessages()` yields stdout messages concurrently without blocking on `initialize`), drains all non-`control_request` buffered lines to `stdout` + EOF, and **only then** populates `exitCode`/`signalCode` and emits `'exit'`.

### 3.3 Take-Back Matrix & Local vs Remote Executor Behavior

| Case | Hold / Worker Alive? | Taken Back? | Recovery Behavior |
|---|---|---|---|
| Local `aio` restart (`stop` or `SIGKILL`) with `hold` (`own` / `daemon`), turn still running | Yes | **Yes** | `reattach` + ring replay + `initialize` pending requests + `setMcpServers` → `turn.adopted` → completes once |
| Local `aio` restart with `hold`, turn finished while daemon was down, `result` in ring | Yes | **Yes** | `reattach` drains buffered `result` before emitting `exit` → `turn.adopted` → `turn.completed (completed)` once |
| Local `aio` restart with `hold`, pending `can_use_tool` / `AskUserQuestion` | Yes | **Yes** | `initialize` response re-offers live pending control requests → answerable on all surfaces, answered once |
| **Remote executor (`aio-exec`)** running Claude Code; **host (`aio`)** restarts or pod reboots | Remote `aio-exec` alive | **Yes** | Already handled by `HX-9` + `HX-11`: `aio-exec` keeps `claude` CLI alive; host rebinds (`turn.adopted`, `openRequests`) |
| **Remote executor (`aio-exec`)** itself restarts while running Claude Code | `aio-exec` died (`settleOrphans`) | **No** (Phase 1) | `aio-exec` `settleOrphans()` settles `ambiguous (executor_restarted)` and withdraws `openRequests` (`HX-11`); host clears busy state, posts owner feed notice, next turn `--resume`s. (Executor-side `aio-hold` adoption can follow later via the same `hold` option.) |
| Whole pod / container / node reboot killing both `aio` and `aio-hold` | No | **No** | Honest cut recovery (below) |
| `aio-hold` killed (`SIGKILL`) mid-turn | No | **No** | Honest cut recovery (below) |
| `hold` disabled (plain stdio) + daemon `stop` or `SIGKILL` | No | **No** | Honest cut recovery (below) |
| `hold` alive, ring overflowed (`gap: true`) and CLI already exited before `reattach` | Partial (final result lost) | **No** | Honest cut recovery (below) |

**Honest unrecoverable cut recovery**: Turn settles `ambiguous (host_restarted)` (or `interrupted` on clean stdio stop); open requests withdraw (`decision: null`, `by: 'runtime_cancelled'`, `reason: 'host_restarted'`); session busy state clears (`snapshot.turn === undefined`); `Gateway` posts an idempotent owner feed notice (`eventId = 'turn_cut:' + turnId`, never suppressed as `mirrored`) naming the session, agent, and cut turn; restored queued inputs (Part A) start automatically on a fresh CLI with `--resume <nativeSessionId>`.

---

## 4. Wake Delivery Bug Analysis & Fix

### 4.1 Root Cause

In `packages/kernel/src/gateway.ts:8678-8706` (`deliverListenSystemInput`) and `packages/session/src/listen.ts:930-975` (`ListenManager.runDeliveryLoop`):

1. **Loss window**: `deliverListenSystemInput` submits `inputId: 'in_' + randomUUID()` with `mode: 'queue'`. When the lane is busy, `lane.command` returns `{ ok: true, disposition: 'queued' }`, `deliverListenSystemInput` returns `'delivered'`, and `runDeliveryLoop` marks `listen_items.state = 'delivered'`. Previously, stop/`SIGKILL` rejected the queued input (`lane_closed` / `host_restarted`) while `listen_items` stayed `'delivered'` — **wake permanently lost**.
2. **Duplicate window**: If `SIGKILL` lands *after* `input.admitted` commits with random `in_<uuid1>` and *before* `iMarkDelivered` runs, then on restart `in_<uuid1>` runs from the restored queue **and** `ListenManager.start()` sees `state === 'pending'` and calls `retryDeferred()` with a **new random** `in_<uuid2>` — bypassing `Lane.known` and **running the wake twice**.
3. **Startup ordering hazard**: `Gateway.start()` currently calls `gw.listen.start()` (`L1891`) before `startChannels()` and `adoptRunningTurns()`, letting pending wakes race ahead of restored queued inputs and before channels are ready.

### 4.2 Exact Fix

1. **Atomic SQLite commit**: `KernelListen` shares `log.db` with `SqliteSessionLog` (`gateway.ts:1308`), and `ListenManager.tx()` (`packages/session/src/listen.ts:1252`) already uses `SAVEPOINT`, making it safely nestable inside `Hub.batch`. Pass `hooks: { decided: (res) => { if (res.ok) markDelivered(items); } }` into `lane.command(...)` so `input.admitted` and `UPDATE listen_items SET state = 'delivered', delivered_at = ? WHERE id IN (...) AND state = 'pending'` commit in **one** SQLite transaction. `runDeliveryLoop`'s post-call `iMarkDelivered` becomes a conditional no-op (`WHERE state = 'pending'`).
2. **Deterministic `inputId`**: Replace `in_${randomUUID()}` with `wake:${sha256(`${target}:${sortedItemIds.join(',')}`).slice(0, 24)}` (or `wake:${item.id}` for single-item wakes). On SQLite, the atomic commit guarantees exact-once delivery with zero partial-batch re-selection; on non-SQLite/in-memory stores (where a newly arrived item before retry could alter the batch set), same-batch retries still deduplicate via `Lane.known`.
3. **Startup ordering**: Start `gw.listen.start()` **after** `startChannels()`, `outbox.recoverAsync()`, `adoptRunningTurns()`, `restoreQueued()`, and `feedDeliverer.start()`.

---

## 5. Implementation Plan, Part Ordering & Verification

### 5.1 Part Ordering, Parallelism & Gated Startup Sequence

```
Part A (Input + Wake)  ──►  Part B (Open Requests)     [sequential: shared edits in lane.ts & gateway.ts]
Part C (Outbox + Channels)                             [parallel with A, B, D]
Part D (Claude Code Hold)                              [parallel with A, B, C]
```

**Unified `Gateway.start()` recovery sequence (inbound gated until recovery completes)**:
1. Set `this.refusingInbound = true` (`error: 'gateway starting'` — retryable per `IN-7`, never `permanent: true`).
2. `runs.settleAllDangling()`, `dispatches.settleDanglingRuns()`, `waits.start()`, `healObservedAgents()`, `loadConfigWatches()`, `loadConfigSchedules()`.
3. `startChannels()` — adapters initialize for outbound use; any inbound events arriving during Steps 3–7 receive retryable `{ accepted: false, error: 'gateway starting' }` (`IN-7`) and are not acked/checkpointed yet.
4. `await outbox.recoverAsync(...)` (Part C: bounded replay of eligible `outboundDedup` / `edit` sends; settle rest `unknown` + `delivery_uncertain` owner notice).
5. `ingress.resolveDeferred()` (`PB-8` echoes now see final settled outbox records).
6. `Hub.rebuildIndex()` + `await adoptRunningTurns()` + `restoreQueued()` (Parts A, B, D: seed `Hub.where`; hydrate adoptable requests without arming timers; open adopting lanes and await `adoptionBarrier` before pumping restored queues; settle unadopted turns + withdraw unheld requests + emit `turn_cut` owner notices; restore queued inputs).
7. `feedDeliverer.start()` (reconciles `sending` receipts against replayed outbox results; keeps hydrated open requests open; closes withdrawn requests with `[Withdrawn]` + reason; backfills any un-delivered `delivery_uncertain:` / `turn_cut:` rows from `wait_notices`; drains `startupBuffer`).
8. Set `this.refusingInbound = false` (inbound traffic and card clicks now enter a fully recovered gateway).
9. `LocalServer.listen()`, `startConsole()`, `modules.start()` (including observed-session rebind & leftover queue settlement), `reopenPaneSessions()`.
10. `listen.start()`, `schedules.start()` (timers, wakes, and schedules fire only once queues, requests, channels, and modules are ready).

### 5.2 Exact Files Touched Per Part

> **Boundary rule (`scripts/boundaries.json`)**: Core files (`packages/session/*`, `packages/kernel/*`) must remain free of vendor-specific words and dispatch strictly on protocol capabilities (`adopts`, `outboundDedup`, `edit`).

- **Part A (Input + Wake)**:
  - `packages/session/src/lane.ts` (`close`/`detach` `{ preserveQueue?: boolean }` with `this.queue = []` + `notifyIdle()`, `adoptionBarrier` in `open()`/`consume()`, `restoreQueued()` gating `pump()` on `!this.dangling`, pre-`startTurn` durable `turn.started` including handed context IDs + `preSend` check + duplicate `turn.started` drop, requeue `input` payload)
  - `packages/session/src/listen.ts` (`WHERE state = 'pending'` in `iMarkDelivered`, callback-driven atomic mark)
  - `packages/kernel/src/listen.ts` & `packages/kernel/src/gateway.ts` (startup `refusingInbound` gate, `deliverListenSystemInput` atomic `CommandHooks.decided` + deterministic `inputId`, `stop()` `{ preserveQueue: !run }`, `adoptRunningTurns()`/`restoreQueued()` + observed leftover cleanup, move `listen.start()` to Step 10)
  - `docs/INVARIANTS.md` (`RS-6`, `IN-1`, `WN-3`), tests
- **Part B (Open Requests)**:
  - `packages/protocol/src/events.ts` (additive `request.resolved.reason?: string`), `packages/protocol/src/module.ts` (`RequestChangeEvent.reason?`), `packages/protocol/schema/*`, `docs/HOSTS.md`
  - `packages/session/src/hub.ts` (`rebuildIndex()` seeding `Hub.where` from snapshots at startup / lazy miss)
  - `packages/session/src/lane.ts` (`this.resolved` map rebuilt with decision/`allowSessionAs`, hydrate `snap.pendingRequests` with deferred timer arming until confirmed, `resendRespond` on post-commit crash re-offer, explicit `request.resolved` in `settleDangling`, `withdrawLeftoverRequests`, and non-detach `close()` for idle requests)
  - `packages/kernel/src/gateway.ts` (`adoptRunningTurns` request hydration & non-adopting withdrawal, `onRequestResolved` / `RequestChangeEvent` `reason` plumbing, `buildOpenRequest`, `hasPendingRequest`)
  - `packages/kernel/src/feed-deliverer.ts` (`reason` plumbing in `onRequestResolved` / `outcomeSummary` / `lookupResolvedOutcome` / `closeReceipt`, `[Withdrawn]` formatting, keeping hydrated adoptable receipts open in `reconcileOpenRequests`)
  - `harness/remote/src/host.ts` (`withdrawOpenRequests` passing structured `reason`)
  - `docs/INVARIANTS.md` (`RS-7`, `RQ-1`, `RQ-2`, `FD-5`), tests
- **Part C (Outbox + Channels)**:
  - `packages/protocol/src/channel.ts` (additive `ChannelCaps.outboundDedup?: { windowMs: number }`), `packages/protocol/schema/*`, `docs/HOSTS.md`
  - `packages/session/src/outbox.ts` (`InFlightDelivery` additive `msg`/`as`/`cause`/`preview`/`edit`/`suppressUncertainNotice`, `recoverAsync()` with bounded replay + `onUncertain` hook)
  - `packages/session/src/compositor.ts` (`restore()` `outbox.get(':open')` anchor fallback, `preview` / `edit` metadata on `finish()` and `closeQuestion()`)
  - `channel/lark-bot/src/adapter.ts` (`caps.outboundDedup: { windowMs: 45 * 60_000 }`, `sendOverflow` optional `dedupKey`)
  - `channel/persona/src/adapter.ts` (`outboundDedupWindowMs` opt-in config, default `0`)
  - `packages/kernel/src/gateway.ts` (move outbox recovery to Step 4 after `startChannels()`, wire `onUncertain` → `waits.addOwnerNotice('delivery_uncertain:' + opId, ...)`, `deliver.update` preview)
  - `packages/kernel/src/feed-deliverer.ts` (bypass `mirrored` suppression for `delivery_uncertain` / `turn_cut`, backfill `wait_notices` on `start()`, set `suppressUncertainNotice: true` on `delivery_uncertain` sends)
  - `docs/INVARIANTS.md` (`DL-1`, `DL-2`), tests
- **Part D (Claude Code Hold)**:
  - `harness/claude-code/src/hold-protocol.ts`, `hold-daemon.ts`, `hold-client.ts` (Unix socket JSONL `aio-hold` supervisor + `HoldProcessClient` with detached-mode `killed=true`/no-op `stdin.end()`/`kill()`, `control_request` replay filter, `alive: false` drain-before-exit, bounded ring, epoch fencing)
  - `harness/claude-code/src/types.ts` (add `reinitialize` and `setMcpServers` to `QueryLike`, `HoldOptions`), `module.ts` (additive `hold` schema), `adapter.ts` (`adopts`, `detach()`, `HoldTurnSnapshot`, `spawnClaudeCodeProcess`), `session.ts` (pre-attach `adopt` construction + `turn.adopted`, `setMcpServers` refresh after `initialization`, snapshot-seeded `seenMessageUuids`/`seenToolUseIds` dedup, unconfirmed request withdrawal)
  - `packages/kernel/src/gateway.ts` (emit idempotent `turn_cut:<turnId>` owner feed notice when an unadopted running turn settles `ambiguous (host_restarted)`)
  - `docs/INVARIANTS.md` (`RS-3`), `docs/HOSTS.md`, tests

### 5.3 Additive Protocol & Verification Checklist

- **Additive protocol changes only** (zero breaking wire changes; `OutboundKind` union unchanged):
  1. `request.resolved.reason?: string` (`packages/protocol/src/events.ts`) & `RequestChangeEvent.reason?: string` (`packages/protocol/src/module.ts`)
  2. `ChannelCaps.outboundDedup?: { windowMs: number }` (`packages/protocol/src/channel.ts`)
  3. `ClaudeCodeHarness` optional `hold` config block (`harness/claude-code/src/module.ts`)
  4. Regenerate JSON schemas (`packages/protocol/schema/`) and document host-visible additions in `docs/HOSTS.md`.
- **Required gates per part**: `pnpm build`, targeted unit + `SIGKILL` e2e tests, `pnpm invariants:check`, `pnpm boundaries:check`.

### 5.4 Mandatory `SIGKILL` (`kill -9`) Test Scenarios

All four run a real child `aio` daemon process in a temporary `dataDir` and send `process.kill(pid, 'SIGKILL')` at the worst moment (never a clean `stop()`):

1. **Part A (`SIGKILL` mid-turn with queued input & queued wake, plus adopted turn + queued input)**:
   - Start daemon with a session running Turn 1; enqueue User Input B (`disposition: 'queued'`) **and** trigger a durable timer/listen wake W behind Turn 1. Verify `input.admitted` committed for B and W (and `listen_items.state === 'delivered'` atomically for W); also test killing on an adopting harness with Turn 1 running + Input B queued behind it (verifying the `adoptionBarrier` does not destroy Turn 1).
   - `SIGKILL` the daemon and restart on the same `dataDir`: assert unadopted Turn 1 settles `ambiguous (host_restarted)` (or adopting Turn 1 completes once via `turn.adopted`), Input B and Wake W each execute **exactly once** in admission order, zero `lane_closed` or `host_restarted` rejection notices are sent for B or W, and `listen_items` triggers no duplicate wake.
2. **Part B (`SIGKILL` with open approval/question on both adoptable & non-adopting harnesses)**:
   - **Adoptable harness**: open `tool_approval` (and `question`), deliver channel card (`feed_deliveries` `status = 'sent'`), `SIGKILL`, restart: assert request is in `requests.list` with `answerable: true`, channel card stays `sent`, clicking the channel button (or `resolve`) settles **once** (`RQ-1`) and edits card closed (`FD-5`), and a second click returns `already_resolved`.
   - **Non-adopting harness** (including when restart occurs past `requestTimeoutMs`): open `tool_approval`, deliver channel card, `SIGKILL`, restart: assert `request.resolved { decision: null, by: 'runtime_cancelled', reason: 'host_restarted' }` is written (never `Denied (timeout)`), `requests.list` is empty, and the channel card closes with `[Withdrawn]` + reason.
3. **Part C (`SIGKILL` mid-send on deduplicating vs non-deduplicating channels + compositor `:open` anchor)**:
   - Delay fake channel HTTP response so `daemon_outbox_inflight` is on disk, then `SIGKILL` before `settle()`.
   - **Case C1 (`outboundDedup` channel, e.g. `lark-bot` stub, including compositor `:open` card)**: restart within `windowMs` → assert outbox replays **once** with identical `operationId`/`uuid`, person receives exactly **1** message, `Compositor.restore()` adopts the replayed `:open` card via `outbox.get()` fallback (no duplicate `:final`), `delivery.settled` records `delivered`, and `feed_deliveries` transitions `'sending'` → `'sent'`.
   - **Case C2 (non-dedup channel, e.g. `mail` / default `persona` / bridge without `outboundDedup`, AND `lark-bot` past `windowMs`)**: restart → assert 0 resends, `delivery.settled` records `unknown`, owner feed (`notices.read` AND `feed.routes` owner DM, even with a restored turn running) receives **one** `"may not have arrived"` notice with preview, and killing again during feed delivery causes **no** recursive notice loop.
4. **Part D (`SIGKILL` mid-turn on Claude Code with `aio-hold` vs `aio-hold` killed)**:
   - **Case D1 (`hold` enabled, daemon `SIGKILL`ed)**: fake `claude` CLI streams part of Turn 1, opens a `can_use_tool` request, and later invokes a host MCP tool; `SIGKILL` the `aio` daemon while `aio-hold` stays alive. Restart `aio` daemon: assert `turn.adopted` is emitted before replay, pending `can_use_tool` is re-offered via `initialize` (with zero duplicate events from ring replay) and answered once, `setMcpServers` refreshes the host MCP URL/token so the subsequent host tool call succeeds, and Turn 1 completes **once** (`status: 'completed'`). Also cover `alive: false` with buffered `result` draining cleanly before `exit`.
   - **Case D2 (`aio-hold` AND daemon both `SIGKILL`ed)**: restart `aio` daemon: assert Turn 1 settles `ambiguous (host_restarted)`, session is **not** left busy, open request is withdrawn (`runtime_cancelled`, `reason: 'host_restarted'`), owner feed receives `turn_cut` notice (not suppressed as `mirrored`), and the next input runs on a fresh CLI with `--resume <nativeSessionId>`.
