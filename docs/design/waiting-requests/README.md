# Waiting Requests, Reminders, Parking, and Appointed Agents (`waiting-requests`)

> Status: Stage 0 Design Note (Revised)  
> 2026-12-11, decision 86: the appointed-agent machinery described here is merged into the ordinary answering tool. Who answers is decided by IO rules only; an appointment is an ordinary rule; review tokens, `request.appointed.reply`, MCP `reply_appointed_request`, `aio request reply` and `aio appoint` are removed (INVARIANTS RQ-8, IR-3, IR-5; docs/HOSTS.md §4.46).  
> Scope: Part A (`RQ-2`, `RQ-6`, `RQ-7`, `RS-7`, `FD-1`–`FD-5`, feature `requests.waiting`) and Part B (`RQ-8`, feature `requests.appointed`); builds directly on `survive-restart` (`docs/design/survive-restart/README.md`) and `two-slot` (`docs/design/two-slot/README.md`, `TS-7`)

## Goal

Replace the short deny-on-timeout approval model (`LaneOptions.requestTimeoutMs = 600_000` ms settling `{ kind: 'deny', message: 'request timed out' }` in `packages/session/src/lane.ts:3122-3132`) with a durable, crash-safe waiting lifecycle and bounded delegation to an appointed agent session:

- **An unanswered request is not a refusal.** Human-resolvable requests stay quiet in out-of-band channels at open, send reminders (`10m`, `2h` by default) through `feed.routes`, and at `24h` **expire and park the turn** with explicit resume instructions rather than feeding a fake denial to the model.
- **High-risk requests remain strictly human-only (fail closed).** Neither a timeout, nor a declared default, nor an appointed agent can ever allow a high-risk request — including arbitrary shell execution and unclassified `defaultDeny` tool approvals.
- **Questions with a declared default can proceed honestly.** When the asker declares valid defaults for every question of an eligible non-high-risk `question` request, a shorter timer settles with those defaults and marks the outcome explicitly as an assumption in both the session log and the owner feed.
- **Appointed agents delegate bounded work without impersonating the owner.** A new `agent` resolver invokes a dedicated second agent session with an internal kernel watcher + `DispatchStore` record, a bounded timeout that always ends in passing up with findings, explicit identity attribution (`by.kind = 'agent'`, `appointedBy`, `appointmentId`), hard refusal rules, and honest post-hoc overturn semantics.
- **Zero regressions to crash recovery, `requestId` scoping, or rollback safety.** Every state transition survives `SIGKILL` (`RS-7`, `FD-5`), preserves turn+fingerprint+process-scoped `requestId` replay (`RQ-1`, `RQ-2`, `RS-7`, PR #138), stays strictly additive on the wire and in SQLite (`TS-7`, `MIN_READER_VERSION = 1`), and respects `scripts/boundaries.json` (zero vendor identifiers or harness imports in `packages/protocol`, `packages/session`, or `packages/kernel`).

---

## 1. Life of a Request That Waits

### 1.1 States and Transitions

Every request tracked by `Lane` and `RequestWaitStore` moves through a well-defined finite state machine (`RequestWaitState` contains only observable persistent states — escalation from an appointed agent transitions immediately into `open` with `passUp` metadata populated so clients checking `waitState === 'open'` never miss an escalated request):

```
                         policy.resolve()
                    ┌───────────┴────────────┐
                    ▼                        ▼
           ┌───────────────┐            ┌────────┐
           │ pending_agent │            │  open  │◄───────────────────────────┐
           └───────┬───────┘            └───┬────┘                            │
                   │                        │                                 │
     ┌─────────────┼─────────────────┐      ├── defaultAfterMs                │
     │ agent       │ pass_up /       │      │   (eligible `question`          │
     │ answers     │ timeout / error │      │    with full defaults)          │
     │ (scoped &   │ / no reply /    │      │   ▼                             │
     │  non-high)  │ host_restarted  │      │ ┌─────────────────┐             │
     │             └─────────────────┼──────┼─┤ (re-emits       ├─────────────┘
     │ (or owner                     │      │ │  request.opened │
     │  preempts)                    │      │ │  w/ human +     │
     ▼                               │      │ │  passUp; fresh  │
┌──────────┐                         │      │ │  waitingSince)  │
│ answered │                         │      │ └─────────────────┘
└──────────┘                         │      │   ▼
                                     │      │ ┌─────────────────┐
                                     │      │ │ default_assumed │
                                     │      │ └─────────────────┘
                                     │      │
                                     │      ├── remindAfterMs[0] (10m)
                                     │      ▼
                                     │ ┌──────────┐  remindAfterMs[1] (2h)
                                     │ │ reminded ├──► reminded (stage 2..N)
                                     │ └────┬─────┘
                                     │      │
            human answers            │      ├── expireAfterMs (24h)
            (any open/reminded/      │      ▼
             pending_agent preempt)  │ ┌────────────────┐
     ┌───────────────────────────────┴►│ expired_parked │
     ▼                                 └────────────────┘
┌──────────┐                           (interrupts turn,
│ answered │                            does NOT deny;
└──────────┘                            late answers refused
                                        with `request_expired`)
  Any non-terminal state on turn end / harness close / host restart (non-adopting) /
  executor revoke ──► `withdrawn` (`decision: null, by: 'runtime_cancelled', reason`)
```

| State (`RequestWaitState`) | Terminal? | Meaning | `nextAction` / `nextActionAt` |
|---|---|---|---|
| `pending_agent` | No | Delegated to an appointed agent session; asking lane waits on it (Part B). Owner may also preempt/answer directly. | `agent_timeout` at `openedAt + appointment.timeoutMs` |
| `open` | No | Waiting for a person (`resolver.kind === 'human'` or `'host'`); no reminder pushed yet (`reminderStage = 0`). If previously escalated from an appointed agent, `OpenRequest.passUp` carries findings and `waitingSince = escalatedAt`. | Earliest of `default_assume` (`defaultAt`), `remind` (`waitingSince + remindAfterMs[0]`, `nextReminderIndex = 1`), or `expire_park` (`effectiveExpireAt`); `undefined` for observed terminal screen cards |
| `reminded` | No | At least one reminder has been pushed (`reminderStage >= 1`). | `remind` (`nextReminderIndex = reminderStage + 1`, if another reminder is `< effectiveExpireAt`), `default_assume` (if `defaultAt` is later than the current reminder), or `expire_park` (`effectiveExpireAt`) |
| `answered` | Yes | Settled by a human, host, `auto`, `model`, `harness`, or appointed `agent` (`by.kind = 'agent'`). | `undefined` |
| `default_assumed` | Yes | Eligible non-high-risk `question` with declared defaults settled automatically at `defaultAt` (`by: { kind: 'default', where: 'timeout' }`, `reason: 'default_assumed'`). | `undefined` |
| `expired_parked` | Yes | Reached `effectiveExpireAt` (`24h` default) unanswered; turn was ended/parked (never denied); `request.resolved` logged with `decision: null, by: 'timeout', reason: 'expired_parked'`. | `undefined` |
| `withdrawn` | Yes | Harness ended turn, closed, restarted unadopted, or executor revoked before settlement (`decision: null, by: 'runtime_cancelled', reason`). | `undefined` |

**`Attention` (`LN-11`) interaction**: `foldAttention` (`packages/session/src/attention.ts`) remains a pure function of the durable session log and requires zero breaking fixture changes. While a request is in `pending_agent`, `request.opened` carries `resolver.kind === 'agent'`, so `Attention.state` stays `working` (identical to `resolver.kind === 'model'`). When an appointed agent passes up, `Lane` re-emits `request.opened` with `resolver.kind === 'human'`, which immediately moves `Attention.state` to `needs_you`. When a request expires and parks (`request.resolved` followed by `turn.completed`), `Attention` clears `needs_you` cleanly.

### 1.2 Policy, Timing Sources, and `openedAt` Stability

Today `requestTimeoutMs` exists only as an unwired `LaneOptions` field (`packages/session/src/lane.ts:114`) with a hardcoded `600_000` ms fallback (`lane.ts:3125`); `config.ts` exposes no request waiting knobs.

We introduce an additive `policy.requests` config block (resolved in `packages/kernel/src/config.ts`), overridable per agent (`agents.<name>.requests`) and per binding (`bindings[].requests`):

```ts
// Precedence (most specific wins; missing fields inherit from parent):
// 1. Harness-supplied `request.opened.expiresAt` (hard upper bound — never extended past harness expiry)
// 2. `HumanResolver.timeoutMs` (explicit per-request override from Policy.resolve / host callout)
// 3. Binding-level `bindings[].requests` (resolved via Gateway lookup of the triggering input's matched bindingId from Router/explain)
// 4. Agent-level `agents.<name>.requests`
// 5. Deployment-level `policy.requests`
// 6. Built-in defaults
```

**Binding plumbing**: `LaneOptions.requestWaitPolicy(req, ctx)` is invoked by `Lane` with `TurnContext` (`ctx.inputs`). `Gateway` looks up the matched `bindingId` for the turn's first triggering input (`ctx.inputs[0]?.inputId`) via `DaemonRecords` / `Router`'s existing route explanation index (`EX-1`) and resolves `binding.requests` from the effective binding table — zero new fields required on `InputRecord` or `TurnContext`.

**Built-in defaults**:
- `remindAfterMs`: `[600_000, 7_200_000]` (`10m`, `2h`; sorted strictly increasing positive integers, each strictly `< expireAfterMs`; `[]` disables reminders).
- `expireAfterMs`: `86_400_000` (`24h`; minimum `1_000` ms for tests, maximum `7 * 86_400_000` = `7d`).
- `questionDefaultAfterMs`: `600_000` (`10m`; applied only to eligible non-high-risk `question` requests whose questions all declare valid `defaultAnswer`; asker's `request.opened.defaultAfterMs`, if set, is clamped to `[1_000, expireAfterMs - 1]` and capped by `questionDefaultMaxMs` if configured).

**Timing clock and `openedAt` / `turnKey` immutability**:
- `openedAt`: timestamp of the **first** `request.opened` for this `(sessionKey, turnId, requestId)`.
- **Critical `log.ts` rule**: In `packages/session/src/log.ts:193-203`, when `foldSnapshot` upserts a re-emitted `request.opened` for an already-pending `requestId` in the same `turnId` (for example after `model` or `agent` escalation to `human`), it **MUST preserve the existing `pendingMeta[b.requestId].openedAt`** (recording any escalation timestamp separately as `waitingSince` in `request_wait_state` and optional `pendingMeta[b.requestId].escalatedAt`). This guarantees that for idle requests (`turnId === undefined`), `turnKey = idle:<openedAt>` in `request_wait_state` and `item_key = req:<sessionKey>/idle:<openedAt>/<requestId>` in `feed_deliveries` **never diverge** across escalation, and `OpenRequest.openedAt` never jumps forward.
- `waitingSince`: timestamp when the request entered `human`/`host` waiting (`openedAt` for direct human requests; `escalatedAt` when escalated from `pending_agent` or `model` review, so the owner always receives the full `10m` / `2h` / `24h` window after escalation).
- `effectiveExpireAt = req.expiresAt !== undefined ? Math.min(waitingSince + expireAfterMs, req.expiresAt) : waitingSince + expireAfterMs`. Any reminder milestone `>= effectiveExpireAt` is skipped.

### 1.3 What the Harness Sees at Expiry (Parked, Never Denied) & Mid-Expiry `SIGKILL` Safety

At `effectiveExpireAt`, `Lane` does **not** call `session.respond(id, { kind: 'deny', message: 'request timed out' })` and let the model keep running under the false impression that the owner rejected the operation.

Instead, `Lane.expireRequest(id)` executes an ordered **park sequence** under `Lane.serial`:
1. **Commit durable expiry first** (before any async harness I/O):
   - Emit `request.resolved { requestId: id, decision: null, by: 'timeout', reason: 'expired_parked' }` (on durable remote bindings, `request.resolved` does **not** enqueue a `respond(deny)` outbox row).
   - Update `request_wait_state` to `state = 'expired_parked'`, recording `parked_resume_hint`, `settled_at`, and `settled_reason = 'expired_parked'`.
   - Emit a durable `notice` event (`code: 'request_expired_parked'`) into the session log explaining which request expired unanswered and how to resume.
   - Remove the request from `this.requests`, record it in `this.resolvedIds` / `this.resolvedByTurn`, and record `expiredByRequest.set(id, { turnId: p.turnId, resumeHint })`.
   - If the request belongs to active turn `t`, set `t.parkReason = { code: 'request_expired_parked', message: resumeHint }` on `ActiveTurn` so `Lane.endTurn` attaches `error: { code: 'request_expired_parked', retryable: false, message: resumeHint }` to the harness's `turn.completed` event (keeping `TurnStatus` unchanged — zero wire break).
2. **End the turn cleanly without a denial**:
   - If the request belongs to active turn `t` and the harness supports `interrupt` (`this.harnessStops()`): call `await this.session.interrupt(t.turnId)`.
   - **Durable remote bindings (`this.isDurableBinding() === true`)**: `RemoteSession.interrupt(turnId)` (`harness/remote/src/session.ts:394-398`) durably enqueues an `interrupt` outbox command and returns immediately even when the executor is offline. Therefore, for durable remote bindings, `Lane.expireRequest` **does NOT arm a local 10 s `session.close()` fallback or synthesize a local `turn.completed`** ahead of the executor journal — the turn settles authoritatively when the executor executes the durable `interrupt` on reconnect (or settles via `executor_restarted` / `executor_revoked` if the binding is lost).
   - **Local harnesses (`!this.isDurableBinding()`)**: If the harness does not emit `turn.completed` within `PARK_INTERRUPT_GRACE_MS` (default `10_000` ms), call `session.close('request_expired_parked')` (so the turn terminates and the next user turn reopens cleanly via native resume) — **never** call `session.respond(id, { kind: 'deny' })` without turn termination.
3. **Mid-expiry `SIGKILL` safety on adopting harnesses (PR #138 `replayableResolved` fix)**:
   - If the daemon is `SIGKILL`ed **after** committing `request.resolved { decision: null, by: 'timeout', reason: 'expired_parked' }` and **before** the adopting harness (`claude-code` hold, `codex` Unix) finishes `turn.completed`:
   - Extend `ReplayableResolved` (`packages/session/src/lane.ts:397-407`) with `reason?: string` (populated from `b.reason` in `Lane.rebuildContext` at `lane.ts:1849-1865`).
   - When the adopting harness re-offers `requestId` on restart (`lane.ts:2872-2891`), if `already.reason === 'expired_parked'`:
     - **NEVER** call `s.respond(b.requestId, { kind: 'deny', ... })`!
     - Instead, set `t.parkReason` (if `this.turn?.turnId === reqTurnId`) and call `await s.interrupt(reqTurnId)` (with local `PARK_INTERRUPT_GRACE_MS` → `s.close('request_expired_parked')` fallback) so the adopting turn parks cleanly without ever feeding a fake denial to the model!
4. **Notify owner & close open channel deliveries**:
   - `FeedDeliverer.onRequestResolved` closes every open receipt across all reminder stages (`[Expired — turn parked] <title> — unanswered after 24h; send a message to resume`).
   - `Gateway` writes one idempotent wait-free owner feed notice (`eventId = 'request_parked:' + sessionKey + ':' + turnKey + ':' + requestId`, `code: 'request.expired_parked'`, never suppressed as `mirrored`) with concrete resume instructions.

**Late-answer refusal contract (end-to-end across EVERY surface)**:
- Extend `CommandResult` (`packages/session/src/lane.ts:214-216`) additively with `message?: string` on the error branch (`{ ok: false; reason: string; message?: string }`), and propagate `r.message` through `Gateway.command` (`gateway.ts:9554`: `fail(r.reason, r.message)`), `LocalServer`, `Ingress`, `FeedDeliverer.matchTextReply`, CLI (`aio answer`), and channel button toast handlers (e.g. `channel/lark-bot/src/adapter.ts:548-562` handling `request_expired` explicitly).
- Because channel clicks, `/answer`, and quoted DM replies have early-exit gates **before** `Lane.resolveCommand`, wire a shared `lookupExpiredRequest` helper (backed by `RequestWaitStore`, checking latest `(opened_at DESC, turn_key)` or exact receipt `turn_key`, and returning `undefined` if ambiguous across multiple sessions or if a live pending request currently exists for that `requestId`) into **every** gate:
  1. `Lane.resolveCommand` (`lane.ts:3189-3192`): returns `{ ok: false, reason: 'request_expired', message: resumeHint }` when `expiredByRequest.get(requestId)` matches. **PR #138 reused-`requestId` invariant**: `expiredByRequest.delete(requestId)` runs whenever a newer turn opens or settles non-expired for `requestId` (both live and during `rebuildContext`), so if Turn 1 expired (`"1"`) and Turn 2 reused `"1"` and was answered, a duplicate click on Turn 2 returns `already_resolved`, never `request_expired`.
  2. `Ingress.process` (`packages/session/src/ingress.ts:557-561`): for `req:` button clicks where `Hub.locate({ requestId })` returns `undefined`, query `lookupExpiredRequest({ requestId })` before falling back to `unknown_request`.
  3. `Ingress.process` (`ingress.ts:571-572`): for `ask:` question form clicks where `pendingRequests.find(...)` misses, query `lookupExpiredRequest({ sessionKey: owner, requestId: click.requestId })` before returning `already_resolved_or_unknown_request`.
  4. `Gateway` chat `/answer` handler (`packages/kernel/src/gateway.ts:6043-6044`): when `pendingRequests.find(...)` misses, query `lookupExpiredRequest({ sessionKey: ref.sessionKey, requestId: ref.requestId })`.
  5. `FeedDeliverer.matchTextReply` quoted-reply branch (`packages/kernel/src/feed-deliverer.ts:836-840`): look up the receipt's exact `(row.session_key, meta.turnId, row.request_id)` in `RequestWaitStore` (or `meta.settledReason === 'expired_parked'`); when expired, reply with `resumeHint` and return `{ ok: false, reason: 'request_expired', message: resumeHint }` instead of `"Already resolved (via timeout)."`.
- A late answer **never** auto-starts a turn or replays a stale decision onto a later turn (`RQ-1`).

### 1.4 Per-Harness Parking & Resume Matrix

| Harness / Mode | What Happens on Expiry (`24h`) | What "Parked" Means | How Work Is Resumed | Can Be Parked? |
|---|---|---|---|---|
| **Claude Code (`stdio` & `hold`)** (`harness/claude-code`) | `q.interrupt()` aborts the active turn (`session.ts:650-676`). Update `cancelRequest()` (`session.ts:2062-2065`) so when `this.turn?.interrupting` is true (or `by === 'timeout'`), pending `canUseTool` resolves with `{ behavior: 'deny', message: 'Turn parked while waiting for response (not refused).', interrupt: true }` (preventing inference from continuing if `q.interrupt()` did not abort before callback return). On `hold`, `HoldTurnSnapshot` clears on turn finish. Fallback if turn does not end within `10 s`: `session.close('request_expired_parked')`. | Turn ends `interrupted (request_expired_parked)`; native transcript remains on disk under `nativeSessionId`. | Next user input opens/continues with `--resume <nativeSessionId>` (`adapter.ts:646`). | **Yes** |
| **Codex (`stdio` & `unix`)** (`harness/codex`) | `session.interrupt(turnId)` sends RPC `turn/interrupt` (`session.ts:353-365`). Codex ends the turn and drops the open server request (`serverRequest/resolved` / `finishTurn`). **Never** fall back to `respond(..., { kind: 'deny', interruptTurn: true })` on `requestUserInput`/`permissions` (since `approvals.ts:251-275` sends `{ answers: {} }` / `{ permissions: {} }` before `turn/interrupt`); if `turn/interrupt` times out past `10 s`, call `session.close('request_expired_parked')` so the next turn reopens cleanly via `thread/resume`. | Turn ends `interrupted (request_expired_parked)`; Codex thread state remains persisted in `threadId`. | Next user input continues on the same thread (`thread/resume`, `harness.ts:720-722`). | **Yes** |
| **ACP** (`harness/acp`) | `session.interrupt(turnId)` calls `cancelRequests(t.turnId)` (sending wire `{ outcome: { outcome: 'cancelled' } }` or `{ action: 'cancel' }` — explicitly cancelled, never declined, `session.ts:856-863`) then `session/cancel` (`session.ts:498-512`), with `cancelTimeoutMs` (15 s) stale-reopen fallback. | Turn ends `interrupted (request_expired_parked)`. Session survives if agent supports `loadSession` (`caps.resume === true`); otherwise next turn opens a fresh session with a `continuity` notice (`harness.ts:339-350`). | Next user input continues via `session/load` (when supported) or starts a fresh session if the ACP agent has no `loadSession`. | **Yes** (continuity depends on `agentCapabilities.loadSession`) |
| **Remote executor (`use: 'remote'`)** (`harness/remote`) | `Lane.expireRequest` commits `request.resolved (expired_parked)`, sets `t.parkReason`, and calls `session.interrupt(turnId)` (enqueuing durable `interrupt` in the executor outbox, `session.ts:394-398`). If the executor is offline, **no** 10 s local `session.close()` fallback or synthetic local `turn.completed` runs — the turn stays bound to the executor journal and settles cleanly upon reconnect (or binding loss/revocation). | Request is immediately closed/refused (`request_expired`) on the host; turn settles `interrupted (request_expired_parked)` as soon as the executor executes `interrupt`; `<machineId>/<nativeId>` remains bound. | Next user input dispatches to the remote executor resuming `<machineId>/<nativeId>` (`session.ts:278-282`). | **Yes** |
| **Observed / hand-opened terminal (`observe.answers = 'screen' \| 'none'`)** (`packages/executor/src/observe`) | **No expiry / no parking.** No expiry timer is armed (`lane.ts:2966-2974, 3028-3045`). | N/A — the menu stays open in the human's terminal UI until the human answers, dismisses, or closes it there. | Human answers directly in the terminal or clicks the screen card. | **No (by design)** — host must never send Escape/Ctrl-C or synthetic keys into a hand-opened terminal on timeout. |
| **Task runs (`run:*`)** (`packages/kernel/src/runs.ts`) | At `effectiveExpireAt` (or `run.start.timeoutMs`, whichever fires first), `Lane` writes `notice (request_expired_parked)` and interrupts the turn; `packages/kernel/src/runs.ts` adds `request_expired_parked` to `CAUSES` (`runs.ts:405-424`, mapping to `status: 'timeout'`) so `run.ended` settles with `status: 'timeout'` and disposes the lane (`preserveQueue: false`). | **Cannot be parked for continuation.** `runId` is an idempotency key for a single-shot `mode: 'task'` execution (`runs.ts:168-179`). | Caller starts a **new** task run with a new `runId`. The `request_expired` refusal message explicitly states this for `run:*` sessions. | **No** — single-shot `runId` lifecycle cannot resume in place. |
| **Non-interruptible custom / `persona` / bridge harness (`caps.interrupt === false`)** | `Lane` cannot interrupt (`harnessStops() === false`). At expiry, `Lane` marks the request `expired_parked` (`reason: 'expired_unparkable'`), closes the harness session if `session.close` is available (avoiding an unbounded leak), and logs a notice stating the harness could not be cleanly interrupted. | Session is released (`ambiguous` / `interrupted`) rather than left hung indefinitely. | Next user input opens a fresh binding (resuming native ID if `caps.resume === true`). | **Partial** (close-and-reopen fallback; cannot soft-park mid-turn). |

---

## 2. Holding a Harness Process for 24 Hours vs. Early Parking

### 2.1 Real Cost of Holding a Live Process for 24 Hours

1. **Memory (RSS)**:
   - A held `claude-code` CLI worker consumes roughly `150–400 MiB` RSS.
   - A shared `codex app-server` (`unix` transport) consumes `~80–150 MiB` base plus `~10–30 MiB` per active thread.
   - An ACP stdio child process consumes `~100–300 MiB` RSS.
   - Holding 10–20 unattended waiting sessions simultaneously costs `2–6 GiB` of host/executor RAM.
2. **Open subprocesses, pipes, and provider connections**:
   - Each waiting session holds an open subprocess (or worker in `aio-hold` / thread in `codex app-server`), file descriptors, and SDK control-channel state.
   - Between tool-approval requests and tool results, HTTP/SSE inference streams are typically idle, though harnesses maintaining persistent WebSockets or server-side stateful connections may encounter provider idle disconnects (`5–60 min`) and must reconnect transparently or fail the turn when the delayed answer arrives.
3. **Prompt cache**:
   - Provider prompt caches expire in minutes (`5 min` to `1 hr`). After `10–60 min` unanswered, the prompt cache is **already cold** regardless of whether the process stays alive or exits. Holding the process for hours `2–24` buys zero prompt-cache savings.
4. **Effect of host or executor restarts today** (citing `docs/design/survive-restart/README.md` and `docs/design/two-slot/README.md` §1.7):
   - **Adopting harnesses** (`claude-code` with `hold.enabled: true` `RS-3`, `codex` `transport.kind: 'unix'` `RS-2`, remote `aio-exec` `HX-9`/`HX-11`) survive local `aio` daemon restarts, `SIGKILL`, and two-slot updates (`two-slot`). Pending requests stay open and answerable once the new daemon reattaches and confirms them (`RS-7`).
   - **However**, even adopting harnesses lose the live turn if the container/VM reboots, `aio-hold` / `codex app-server` is killed, or the remote `aio-exec` itself restarts (`survive-restart` §3.3).
   - **Non-adopting harnesses** (`claude-code` stdio, `codex` stdio, `acp`) lose the live turn on **every** daemon restart or two-slot handover; `adoptRunningTurns()` settles the turn `ambiguous (host_restarted)` and withdraws open requests (`by: 'runtime_cancelled', reason: 'host_restarted'`), never leaving ghost open requests (`survive-restart` §2.4).

### 2.2 Architectural Decision: Hold Live up to `expireAfterMs` (24h), Park at Expiry

We evaluated two strategies:
- **Option A (Early parking + synthetic auto-resume on click)**: Kill/interrupt the harness after e.g. `15–30 min`, keep the request "virtually open" in SQLite for 24h, and when the owner clicks Approve at hour 14, spawn a new harness process with `--resume` and inject a synthetic prompt (`"The user approved X; please continue"`).
- **Option B (Hold live during the waiting window; park at `expireAfterMs` = 24h; require explicit user resume after expiry)**: Keep the live harness waiting up to `expireAfterMs` (default `24h`, configurable per deployment/agent/binding), then cleanly interrupt and park at expiry and refuse late clicks with resume instructions.

**Decision: Choose Option B.**

**Why Option A is rejected for Stage 0 / Parts A–B**:
1. **No harness has checkpoint-and-continue at a pending approval boundary.** `--resume` (Claude Code), `thread/resume` (Codex), and `session/load` (ACP) resume conversation history for a *new* turn; none of them can replay an exact paused `canUseTool` / `requestApproval` continuation with the exact in-flight tool call, arguments, and sandbox token.
2. **Synthetic re-prompting breaks approval semantics.** In a `restricted` profile, telling the resumed model `"The user approved running <cmd>"` causes the model to invoke the tool *again*, triggering a **second** `request.opened` approval prompt — or worse, letting the model choose a different command under drifted workspace state 14 hours later.
3. **Stale approval safety.** After 12–24 hours, files, git branches, and external systems drift. Auto-executing a paused command from a stale button click after the turn was already killed violates least surprise.
4. **Operational levers already exist under Option B.** Deployments that want 24h waits to survive daemon restarts and two-slot updates enable adopting transports (`claude-code` `hold.enabled: true`, `codex` `unix`, or remote `aio-exec`). Memory-constrained deployments can lower `policy.requests.expireAfterMs` (or set tighter per-agent bounds) without protocol changes.

**Explicitly left out (non-goals for Parts A–B)**:
- Early process hibernation with transparent resume-on-button-click.
- Auto-retrying a turn cut by a non-adopting restart (`RS-3` / `survive-restart` §2.1 remains strictly enforced).
- A global RSS-based eviction reaper for held waiting processes.

---

## 3. Reminders Are Deliveries Through Existing `feed.routes` (Quiet by Default)

### 3.1 Interaction Between `feed.routes`, `RQ-5`, and Quiet-by-Default Reminders

There are two distinct delivery surfaces for a human request:

1. **Immediate in-band & inbox visibility (`t = 0`, unchanged per `RQ-5` & `LN-11`)**:
   - The request is immediately visible in `aio requests`, `requests.list`, `KernelContext.requests`, `Attention` (`needs_you`), northbound display clients, and—when the turn has an active channel `replyRoute` or mirror—on that conversation's live `Compositor` card (`RQ-5`).
2. **Out-of-band owner channel pushes via `feed.routes` (`FeedDeliverer`, `FD-1`–`FD-5`)**:
   - **Quiet by default**: Under the default waiting policy, an out-of-band `feed.routes` rule does **not** immediately push at `t = 0`. If the owner answers within 10 minutes on their main display, terminal, CLI, or originating chat, zero out-of-band channel noise is produced.
   - **At `10m` unanswered (`remindAfterMs[0]`)**: `FeedDeliverer` pushes Reminder 1 once to every matching enabled `feed.routes` destination (full interactive card with buttons on `caps.buttons` channels, or numbered plain-text choices on buttonless channels — identical resolution UX to `FD-4`).
   - **At `2h` unanswered (`remindAfterMs[1]`)**: If still unanswered, `FeedDeliverer` pushes Reminder 2 once to every matching enabled `feed.routes` destination (clearly prefixed e.g. `Reminder (2h waiting): ` and noting when the turn will park).
   - **At `24h` unanswered (`expireAfterMs`)**: The turn parks; all open `feed_deliveries` receipts close, and one idempotent `request.expired_parked` owner feed notice is delivered with resume instructions.

### 3.2 Explicit Config, Backwards-Compatible Default & Headless Guard (`FeedRouteRule.push`)

Add one optional field on `FeedRouteRule` (`packages/kernel/src/config.ts:528-546`):

```ts
push?: 'immediate' | 'on_reminder'; // default: 'immediate'
```

| `rule.push` | `t = 0` (`request.opened`) | `t = 10m` (Reminder 1) | `t = 2h` (Reminder 2) | Use Case |
|---|---|---|---|---|
| `'immediate'` **(default)** | Push immediately (`stage: 'initial'`), respecting `isMirrored` suppression (`FD-1`). | Push once (`:rem:1`) if still open (and `remindAfterMs` non-empty). | Push once (`:rem:2`) if still open. | Backwards-compatible default for existing `feed.routes` rules (`when: ['request']`), plus follow-up reminders while unanswered (or immediate-only when `remindAfterMs: []`). |
| `'on_reminder'` | Quiet (no out-of-band push at `t = 0`). | Push once (`:rem:1`) if still open. | Push once (`:rem:2`) if still open. | Quiet-at-`t = 0` owner channel notifications that deliver only on reminders (`10m`, `2h`) and terminal notices (`request.expired_parked`, `request.default_assumed`). |

**Backwards-compatible default & quiet-at-open opt-in (`FD-1`, `FD-3`, `FD-4`, `FD-5`, `docs/HOSTS.md`)**:
- Defaulting `FeedRouteRule.push` to `'immediate'` keeps existing `feed.routes` deployments and tests with `when: ['request']` 100% backwards-compatible while automatically gaining follow-up reminders when requests remain unanswered.
- Deployments wanting quiet-at-`t = 0` out-of-band routing set `push: 'on_reminder'` on those rules (documented in `docs/HOSTS.md`).
- In Part A, update `FD-1`, `FD-3`, `FD-4`, `FD-5` in `docs/INVARIANTS.md` and cover both `'immediate'` (default) and `'on_reminder'` thoroughly in `feed-deliveries.test.ts`, `owner-principals.test.ts`, and `restart-requests.e2e.test.ts`.
- **Headless black-hole guard (`FeedDeliverer.resolveStep`, `feed-deliverer.ts:437-456`)**: A rule with `push === 'on_reminder'` counts as an active delivery path for headless owner upgrades **only when** effective `remindAfterMs.length > 0`. If `push === 'on_reminder'` AND `remindAfterMs` is empty (`[]`), `resolveStep` does **not** treat that rule as delivering headless requests (and `FeedDeliverer.start()` logs a startup warning) so headless requests never silently hang for 24h with zero channel path.

**Interaction with `isMirrored` (`FD-1`) & observed terminal screen cards**:
- At `t = 0` (`push: 'immediate'`): `isMirrored` suppression works as today (`feed-deliverer.ts:535-582`).
- At `10m` and `2h` (Reminders): `isMirrored` does **not** suppress the reminder push — re-notifying after 10 minutes / 2 hours unanswered is the purpose of a reminder even if the turn's original card scrolled out of view.
- Owner-eligible observed screen cards (`answers === 'screen'`, `allowedDecisions.length > 0`) still have **no expiry (`expiresAt = undefined`)**, but **may** receive the `10m` and `2h` reminders through `feed.routes` (with `"or answer it in its terminal"` and no parking countdown).

### 3.3 Idempotency Across Restarts, Overdue Precedence, DM Reply Dedup & Cross-Surface Closing (`FD-5`)

1. **Atomic, once-at-each-time reminder delivery (even across `SIGKILL`)**:
   - Stage-scoped `item_key` in `feed_deliveries`:
     - Initial (`push: 'immediate'`): `req:<sessionKey>/<turnKey>/<requestId>` (unchanged)
     - Reminder `k` (`k = 1, 2, ...`): `req:<sessionKey>/<turnKey>/<requestId>:rem:<k>`
   - Existing unique index `feed_deliveries_dedupe (item_key, channel, account, conversation_id, IFNULL(thread_id, ''))` guarantees at most one row per `(request, stage, destination)` with **zero DDL changes** to `feed_deliveries` (`TS-7`).
   - **No lost-reminder crash window**: `FeedDeliverer.deliverReminder(...)` inserts the `'sending'` row(s) in `feed_deliveries` AND advances `request_wait_state.reminder_stage = stage` inside a **single SQLite transaction** (both share `log.sqlite` / `records.db`), then dispatches `outbox.send` after commit. A `SIGKILL` before commit rolls back both (next boot fires Reminder `k`); a `SIGKILL` after commit leaves `'sending'` + `reminder_stage = k`, which `Outbox.recoverAsync()` (`DL-1`/`DL-2`) + `FeedDeliverer.reconcileSending()` settle without creating a duplicate `:rem:<k>` row.
   - Because `turnKey` is `turnId` (or immutable `idle:<openedAt>`), a reused `requestId` in Turn 2 gets a distinct `item_key` and fresh reminder stages (`RQ-1`, `RS-7`).
2. **Overdue-milestone catch-up precedence on restart/confirmation (zero reminder bursts)**:
   - When an adopting harness confirms a hydrated request after downtime, evaluate overdue milestones in strict priority order:
     1. If `expiresAt !== undefined && now >= expiresAt`: **expire & park immediately** (`0` reminders sent).
     2. Else if `defaultAt !== undefined && now >= defaultAt`: **assume default immediately** (`0` reminders sent).
     3. Else if multiple reminder stages are overdue (`remindAt[i] <= now` for `i >= reminderStage`): advance `reminder_stage` directly to the **highest** overdue stage and send **at most one** reminder for that stage, then arm the next future milestone.
3. **Buttonless DM multi-reminder reply deduplication (`FeedDeliverer.matchTextReply`, `feed-deliverer.ts:863-875`)**:
   - When rendering `:rem:1` / `:rem:2` in a buttonless DM conversation, `nextShortNum` **reuses the existing `shortNum`** already assigned to any open receipt for the same `(session_key, request_id, turnId)` in that conversation.
   - In `matchTextReply`, deduplicate `openInConv` candidates by `(session_key, request_id, turnId)` before checking `candidates.length === 1` vs `> 1`, so a single open request with two sent reminders (`:rem:1` and `:rem:2`) still resolves cleanly on a bare `"1"` reply instead of falsely saying `"Multiple open requests"`.
4. **Owner feed notice routing & recovery backfill (`classifyNotice`, `isCriticalRecoveryNotice`, `backfillCriticalNotices`)**:
   - The three new wait-free owner notices carry `requestKind?: RequestKind` (additive optional field on `FeedNoticeBlock`, `packages/protocol/src/wait.ts:106-111`) and use deterministic `eventId` prefixes:
     - `request_parked:<sessionKey>:<turnKey>:<requestId>` (`code: 'request.expired_parked'`)
     - `default_assumed:<sessionKey>:<turnKey>:<requestId>` (`code: 'request.default_assumed'`)
     - `agent_answered:<sessionKey>:<turnKey>:<requestId>` (`code: 'request.answered_by_agent'`)
   - In `FeedDeliverer.classifyNotice` (`feed-deliverer.ts:1480-1490`), map all three to `'question'` (when `requestKind` is `'question'` / `'elicitation'`) or `'approval'` (otherwise), so standard `feed.routes` rules (`when: ['request', 'failed', 'letter', 'finished']`, where `'request'` matches `'approval'` and `'question'`) deliver them reliably without requiring `'notice'`.
   - Add all three prefixes (`request_parked:`, `default_assumed:`, `agent_answered:`) to `isCriticalRecoveryNotice` (anti-`mirrored` suppression) and to `backfillCriticalNotices`'s SQL `WHERE` filter (`feed-deliverer.ts:1234`).
5. **Closed everywhere when settled anywhere (`FD-5`)**:
   - Both `FeedDeliverer.onRequestResolved` **and** `FeedDeliverer.reconcileOpenRequests` (`feed-deliverer.ts:1271-1283`) match all open receipts for `(session_key, request_id, turnId)` across all stages (`initial`, `:rem:1`, `:rem:2`).
   - On editable channels (`caps.edit === true`): every open receipt is edited in place to remove buttons/actions and show the final summary.
   - On non-editable channels (`caps.edit === false`): **both** `onRequestResolved` and `reconcileOpenRequests` group open receipts by `(session_key, request_id, turnId, channel, account, conversationId, threadId)` and send **at most one** concise settlement follow-up line per destination conversation, then mark all grouped rows `closed`.
   - Explicit `outcomeSummary` branches (clean wording, no `(via timeout)` noise):
     - `reason === 'expired_parked'` (or `'expired_unparkable'`): `"Expired — turn parked"` (`closedWhere: 'expired_parked'`, `withdrawn: true` styling or dedicated `[Expired — turn parked]` header).
     - `by.kind === 'default'`: `"Assumed default: <values>"` (or `"Assumed default"` if redacted; `closedWhere: 'default_assumed'`).
     - `by.kind === 'agent'`: `"<Core decision> — answered for you by <by.id> (appointed by <by.appointedBy>)"` (`closedWhere: by.where ?? by.id`).

---

## 4. Risk Classification & Questions with Declared Defaults

### 4.1 What Marks a Request High-Risk Today

Direct audit of the codebase shows how harnesses populate `request.opened.risk` (`{ writes?: boolean; network?: boolean; elevated?: boolean }`), `kind`, `defaultDeny`, and `questions[].secret` today:

| Source | `kind` | `risk` Set Today | `defaultDeny` Today |
|---|---|---|---|
| **Claude Code** (`harness/claude-code/src/tools.ts:193-207`, `session.ts:508-513`) | `tool_approval` / `file_change` / `question` | `SHELL_TOOLS` (`Bash`, etc.): `writes: true`, plus `elevated: true` **only** on a narrow `sudo/doas/su` regex and `network: true` **only** on a narrow `curl/wget/...` regex (arbitrary commands like `rm -rf ~`, `python3 -c ...`, `git reset --hard` get `{ writes: true }` only). `FILE_TOOLS` & unknown tools: `writes: true`. `NETWORK_TOOLS` & `mcp__*`: `network: true`. `opts.blockedPath`: `elevated: true`. `AskUserQuestion`: `{}`. | `opts.defaultToNo === true` (`false` for questions) |
| **Codex** (`harness/codex/src/approvals.ts:79-165`) | `tool_approval` (`commandExecution`), `file_change`, `permissions`, `question` (`requestUserInput`), `elicitation` | `commandExecution`: `elevated: true`, `network` if `networkApprovalContext`. `fileChange`: `writes: true`, `elevated` if `grantRoot`. `permissions`: `elevated: true`, `network`/`writes` per requested grants. `question`/`elicitation`: `{}`. | `true` for approvals, permissions & elicitation; `false` for questions |
| **ACP** (`harness/acp/src/map.ts:167-171`, called from `harness/acp/src/session.ts:808, 843`) | `tool_approval` / `file_change` / `question` | `edit`/`delete`/`move`/`execute` → `{ writes: true }` (arbitrary shell `execute` has `elevated` unset!); `fetch` → `{ network: true }`; unknown/other tool kinds → `{}`. Form `elicitation/create` (`question`): `{}`. | `true` for permissions; `false` for questions |
| **Bridge / custom / module harnesses** (`harness/jsonl-bridge`, `use: 'module'`) | Any | May omit `risk` flags (`{}`). | Typically `true` for approvals |
| **Observed screen cards** (`packages/executor/src/observe/cards.ts:114-138`) | `tool_approval` / `file_change` / `question` | `{ writes?, elevated? }` inferred from menu; `heldOptions` marks `kept_beyond_session`, `free_text`, `permission_mode`. | `false` |

**Current gap**: Neither `defaultPolicy` (`packages/session/src/policy.ts`) nor `Lane` (`packages/session/src/lane.ts`) evaluates `risk` or `defaultDeny` when choosing resolvers or settling timeouts. Moreover, because Claude Code `Bash` and ACP `execute` currently set `{ writes: true }` without `elevated: true`, and unknown ACP/bridge tools emit `{}` with `defaultDeny: true`, any classifier that treats `tool_approval + writes` as `medium` or `defaultDeny + {}` as `low` would fail open!

### 4.2 Fail-Closed `RiskLevel` Floor (`classifyRequestRisk`) & Harness Mapper Fixes

Define a pure, fail-closed function `classifyRequestRisk(req): 'low' | 'medium' | 'high'` in `packages/protocol/src/requests.ts`:

- **`high`** if ANY of:
  1. `req.risk.elevated === true` (privilege escalation, blocked path outside workspace, `grantRoot`, Codex command execution, Claude Code `SHELL_TOOLS`, ACP `execute`).
  2. `req.kind === 'permissions'` (always expands runtime capability boundaries).
  3. **`req.kind === 'tool_approval' && req.risk.writes === true`** (arbitrary command/shell execution or mutating non-`file_change` tool — fail-closed even for bridges/harnesses that did not set `elevated: true`).
  4. `req.risk.writes === true && req.risk.network === true` (combined local mutation + remote/network exfiltration surface).
  5. `req.questions?.some(q => q.secret === true)` (credential / secret collection).
  6. `req.defaultDeny === true && req.risk.network === true` (default-deny network access / MCP side effect).
  7. **`req.defaultDeny === true && !req.risk.writes && !req.risk.network && !req.risk.elevated && (req.kind === 'tool_approval' || req.kind === 'file_change')`** (fail-closed for bridge/module/ACP harnesses that emit `defaultDeny: true` with empty/omitted `risk: {}` — **never** classified as `low`!).
- **`medium`** if not `high` and ANY of:
  1. `req.kind === 'file_change' && req.risk.writes === true` (scoped workspace file edit with `!elevated && !network`).
  2. `req.risk.network === true` (non-`defaultDeny`, non-writing network fetch).
  3. `req.kind === 'elicitation' && req.defaultDeny === true`.
- **`low`** otherwise (non-secret `question` requests with `risk: {}`, and explicitly low-risk `tool_approval` requests with `defaultDeny: false` and `risk: {}`, e.g. read-only inspection or plan review).

**Defense-in-depth harness updates (Part A)**:
- `harness/claude-code/src/tools.ts:195`: set `risk.elevated = true` on `SHELL_TOOLS` (arbitrary shell execution is always elevated regardless of command regex).
- `harness/acp/src/map.ts:168`: set `{ writes: true, elevated: true }` on `toolKind === 'execute'` (keeping `edit`/`delete`/`move` as `{ writes: true }`, which maps to `kind: 'file_change'` → `medium`).

**Monotonic policy promotion**: `Policy.resolve` or deployment rules may promote a request's risk to `high`, **never** demote a protocol-`high` request below `high`.

### 4.3 Hard High-Risk Invariant (`RQ-6`)

> **No timeout, no declared default, and no appointed agent can ever allow or answer a `high`-risk request.**

Enforced at three independent checkpoints (defense in depth):
1. **Config & appointment validation**: `maxRisk` only accepts `'low' | 'medium'`; `'permissions'` is forbidden in appointment `kinds`.
2. **Routing (`Lane.openRequest`)**: If `Policy.resolve` (local or host callout) returns `resolver.kind === 'agent'` for a `high`-risk request, `Lane` **refuses** delegation, logs a `notice` (`code: 'request_appointed_escalated'`), and escalates immediately to `human`.
3. **Settlement (`Lane.settle` & `Lane.expireRequest`)**:
   - `Lane.settle` rejects any non-`deny` decision (`allow_once`, `allow_session`, `answer`, `native`) when `classifyRequestRisk(p.body) === 'high'` and `by` is `'timeout'`, `{ kind: 'default' }`, or `{ kind: 'agent' }` (`reason: 'high_risk_human_only'`).
   - `Lane.expireRequest` never emits an allow decision on any request, and never assumes a default on any `high`-risk or `secret` question.

**Clarification on `defaultPolicy` `bypass` profile**: `RQ-6` constrains **timeouts, declared defaults, and appointed agents**. When an owner explicitly configures a session or turn to run under `profile: 'bypass'` (where `defaultPolicy` returns `{ kind: 'auto', decision: { kind: 'allow_once' } }` or the harness runs in `bypassPermissions`), that is an explicit owner execution posture (`ID-6`), not a timeout or an appointed agent. Any `high`-risk request that is routed to a human, host, or appointed agent (including all non-bypass turns and any `bypass` turn where `Policy.resolve` asks a person or delegates) is strictly bound by `RQ-6`.

### 4.4 Questions with a Declared Default

**Where defaults are declared**:
- Additive optional field on `RequestQuestion` (`packages/protocol/src/requests.ts:91-99`):
  `defaultAnswer?: string | string[]`
- Additive optional field on `request.opened` (`packages/protocol/src/events.ts:580-619`):
  `defaultAfterMs?: number` (integer `>= 1000`, optional asker-requested timeout, clamped by deployment policy).
- **Harness population (strictly for `kind === 'question'` only)**:
  - **ACP `elicitation/create` (`harness/acp/src/session.ts:823-853`, `map.ts:186-190`)** (which emits `kind: 'question'`): Extract JSON Schema `properties[k].default` from `requestedSchema` when `!secret`, mapping enum/`oneOf`/`anyOf` defaults through the exact same `title ?? const` label resolution used by `elicitationQuestions` so `defaultAnswer` always matches `options[].label`.
  - **Claude Code `AskUserQuestion` (`harness/claude-code/src/session.ts:493-501`)**: Map an explicit `default` property on a question item (when non-secret and matching `options[].label` if options exist) to `RequestQuestion.defaultAnswer`.
  - **External MCP server `elicitation` (`kind: 'elicitation'`, e.g. Codex `mcpServer/elicitation/request`)**: Intentionally **excluded** from auto-assuming defaults because external MCP server elicitations carry `defaultDeny: true` and are not first-party agent `question` requests.
  - **Note on `packages/host-mcp` `ask_choice`**: `ask_choice` (`defs.ts:30-38`, `tools.ts:775-804`) is **non-blocking** today (returns immediately and ends the turn; does not emit `request.opened`). Blocking defaults apply strictly to `request.opened` (`kind === 'question'`).

**Eligibility & validation rules** (all must hold, validated server-side in `Lane`):
1. `req.kind === 'question'`.
2. `classifyRequestRisk(req) !== 'high'` and no question has `secret === true`.
3. `req.questions` is non-empty and **every** question declares a valid `defaultAnswer`:
   - If `q.multiSelect === true`: `defaultAnswer` MUST be a **non-empty `string[]`** (empty `[]` is rejected), and when `q.options?.length` is non-zero, **every** element MUST match an `options[].label`.
   - If `!q.multiSelect`: `defaultAnswer` MUST be a **non-empty `string`**, and when `q.options?.length` is non-zero, it MUST match an `options[].label`.
   - Partial defaults (only some questions in a multi-question request declare a valid default) are ignored and fall back to normal `24h` wait + park.
4. `decisionAllowed(req, { kind: 'answer', answers })` returns `true`.
5. **Short harness `expiresAt` guard**: If `waitingSince + effectiveDefaultAfterMs >= effectiveExpireAt` (for instance when a harness sets a very short `request.opened.expiresAt`), **skip `default_assume`** and let the request expire/park at `effectiveExpireAt` rather than compressing the owner's window to override the default.

**Runtime behavior**:
- At open (or escalation to `human`), `defaultAt = waitingSince + effectiveDefaultAfterMs` (default `600_000` ms = `10m`, strictly `< effectiveExpireAt`).
- `OpenRequest` exposes `defaultAt` and `declaredDefaults` so `aio requests`, display clients, and any earlier reminder clearly show what will be assumed and when.
- If unanswered when `now >= defaultAt`:
  1. `Lane` settles with `decision: { kind: 'answer', answers: declaredDefaults }`, `by: { kind: 'default', where: 'timeout' }`, `reason: 'default_assumed'`.
  2. `Lane` writes a durable `notice` (`code: 'request_default_assumed'`) in the session log listing the question(s) and assumed value(s).
  3. `Gateway` writes an idempotent owner feed notice (`code: 'request.default_assumed'`, `eventId: 'default_assumed:' + sessionKey + ':' + turnKey + ':' + requestId`, `requestKind: 'question'`) routed through `feed.routes` (`when: ['request']` / `['question']`, never suppressed as `mirrored`) so the owner sees the assumption and can correct the agent if needed.
  4. `FeedDeliverer` closes any open receipts with `[Assumed default] <title> — Assumed default: <value>`.
- **Restart safety**: `defaultAt` is persisted in `request_wait_state`. On restart of an adopting harness, `defaultAt` only fires *after* the harness confirms the request is still live (`RS-7`). On a non-adopting harness, the request is withdrawn (`host_restarted`) before `defaultAt` can ever fire.

---

## 5. The Appointed Agent (Part B)

### 5.1 New Resolver Kind Beside `model`

`Resolver` (`packages/protocol/src/requests.ts:51-67`) currently has four kinds: `auto`, `model`, `human`, and `host`.
- `model` is a single stateless judgment callout (`Gateway.modelReviewer` → `HostService.reviewCallout`, 15 s timeout, no tools, no session state).
- `agent` is a **real interactive `agents-io` agent session** appointed by the owner to review and answer bounded low/medium-risk requests using whatever tools, workspace, and knowledge bases that session already has.

**Knowledge-base boundary**: `agents-io` gives the appointed agent **nothing** except the structured request and its safe context (`title`, `kind`, `risk`, non-secret `inputPreview`/`questions`, `allowedDecisions`, asking session/agent identity, and scope limits). Any knowledge base, search tool, documentation repo, or MCP server belongs strictly to the appointed agent's own session configuration.

**Additive `AgentResolver` schema** (`packages/protocol/src/requests.ts`):
```ts
export const AgentResolver = Type.Object({
  kind: Type.Literal('agent'),
  sessionKey: Type.String({ minLength: 1 }),
  appointedBy: Type.String({ minLength: 1 }),
  appointmentId: Type.String({ minLength: 1 }),
  timeoutMs: Type.Integer({ minimum: 5_000, maximum: 900_000 }),
  kinds: Type.Array(RequestKind, { minItems: 1 }),
  maxRisk: Type.Union([Type.Literal('low'), Type.Literal('medium')]),
  chain: Type.Optional(Type.Array(Type.String())),
  escalate: Type.Optional(HumanResolver),
});
```

### 5.2 Who Appoints It and For What

- **Who may appoint**: Strictly an **owner** principal (via static config `policy.appointments` or runtime owner commands `appointments.add` / `aio appoint add`, or the authenticated `host` acting on admin/config authority). Agents (`origin.kind === 'agent'`), peers (`origin.kind === 'peer'`), and backend keys are unconditionally refused (`forbidden`).
- **Appointment definition** (config & SQLite `request_appointments`):
  - `id`: stable identifier (`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`).
  - `appointedBy`: owner principal ID (in config: defaults to the primary configured owner; at runtime: stamped from `origin.principal.id`, never client-spoofable per `ID-3`).
  - `delegate`: `{ sessionKey: string }` — must reference a private owner-accessible interactive session. **Explicitly forbidden** at both appointment creation and dispatch time:
    - `run:*` task run sessions,
    - observed terminal sessions,
    - shared/group conversations (`isSharedSession`, `RF-16` — prevents leaking asking-session command previews/questions to non-owner group members),
    - isolated module sessions (`moduleSessionIsolated`).
  - `scope`:
    - `sessions?: string[]` (exact session keys or prefix patterns ending in `*`) and/or `agents?: string[]` (agent names). **At least one of `sessions` or `agents` must be non-empty** (fail-closed; no implicit global wildcard).
    - `kinds`: non-empty array drawn from `['tool_approval', 'file_change', 'question', 'elicitation']` (`'permissions'` rejected at validation because it is always `high`-risk).
    - `maxRisk`: `'low' | 'medium'` (default `'low'`; `'high'` rejected at schema & validation).
  - `timeoutMs?: number` (default `120_000` = `2m`, bounds `[5_000, 900_000]`).
  - `expiresAt?: number` (optional TTL for temporary runtime appointments).
  - `enabled?: boolean` (default `true`).
- **Precedence**: Runtime appointments are evaluated before static config appointments (most specific session match before agent match, then declaration order). Host `resolve` callouts (`RQ-4`) may override to `human` or `auto (deny)`, and may return `agent` only when referencing a valid active appointment and passing all refusal guards.

### 5.3 How the Appointed Agent Is Asked (Internal Waiter, Clean Cycle Propagation, Structured Reply, Timeout)

The asking session's request **expects a result and needs a waiter** — the asking lane waits on the appointed session's review turn without injecting spurious wake turns into the asking session:

1. **Direct kernel invocation + internal turn watcher + `DispatchStore` record**:
   - Why NOT `session.ask` (`packages/kernel/src/listen.ts:219-328`) and NOT `KernelWaits.add({ waiter: { session: askingSessionKey } })`?
     - `session.ask` requires an active `listen.add` push listener on the delegate and uses `until: 'turn'` (which races with unrelated turns).
     - `KernelWaits.add` with `waiter: { session: askingSessionKey }` would inject a wake/notice **user turn** into `askingSessionKey` via `WaitDispatcher` when the delegate finishes — which is wrong because `askingSessionKey`'s `Lane` is waiting on the open `request.opened` settlement, not a new turn!
   - Instead, `AppointedAgentManager` (`packages/kernel/src/appointed.ts`, wired into `Lane` via `LaneOptions.agentReviewer` mirroring `modelReviewer` to keep `packages/session` cleanly decoupled per `scripts/boundaries.json`):
     1. Verifies the delegate session is interactive, non-observed, non-shared (`!isSharedSession`), and non-isolated (`!moduleSessionIsolated`).
     2. **Serializes active reviews per `delegateSessionKey`** (an in-memory queue per delegate, so at most one review token is active on a given delegate session at a time, preventing concurrent queued reviews from confusing tokens or prematurely activating a token before its turn executes).
     3. Generates a single-use opaque `reviewToken` (`rv_<24-byte-hex>`) and persists **only its SHA-256 hash** (`review_token_hash`) together with `review_input_id` and `dispatch_id` in `request_wait_state` (never storing the raw bearer capability token in SQLite tables).
     4. Submits a structured review input via `Gateway.command({ type: 'input', sessionKey: delegateSessionKey, mode: 'queue', input }, systemOrigin)` with:
        - deterministic `inputId = 'appoint:' + sha256(askingSessionKey + ':' + turnKey + ':' + requestId + ':' + appointmentId).slice(0, 24)`,
        - **kernel-stamped `InputRecord.delegationChain: nextChain`** (dedicated additive optional `string[]` field on `InputRecord` in `packages/protocol/src/inbound.ts`, **never** placed in scalar `channelContext`, never accepted from `ClientInput` or untrusted origins, and never rendered in `packages/protocol/src/preface.ts`),
        - **clean `channelContext`** (only standard `{ channel: 'local' }` — zero arrays, zero raw `reviewToken`, zero spoofable keys),
        - review prompt text containing the structured request context (`askingSessionKey`, `agent`, `turnId`, `requestId`, `kind`, `title`, `risk`, `riskLevel`, non-secret `inputPreview` / `questions`, `allowedDecisions`, appointment scope limits, `timeoutMs`) and the single-use `reviewToken` + reply command syntax.
     5. Records a `DispatchStore` entry (`kind: 'request'`, `dispatch_id`) for observability and orphan tracking (`EX-9`), and attaches an **internal `Hub.onEvent` watcher** scoped strictly to `review_input_id` (observing `input.rejected`, `input.cancelled`, the `turn.started` that consumes `review_input_id`, and that turn's `turn.completed`).
2. **Structured reply / pass-up mechanism (universal session-RPC primary, optional static MCP tool)**:
   - **Primary mechanism (works everywhere — local & remote executors `HX-12`, zero `agent.tools` or MCP caching issues)**:
     - Session-scoped RPC `request.appointed.reply` in `Gateway.handleSessionRpc` (`packages/kernel/src/gateway.ts:8546-8741`), exposed via CLI subcommand `aio request reply --token <rv_...> (--allow | --deny [msg] | --choose <n> | --text <ans> | --pass-up) [--note <text>] [--json]` using the session's bearer token.
     - Payload:
       ```ts
       {
         reviewToken: string;
         action: 'answer' | 'pass_up';
         decision?: Decision; // required when action === 'answer'; restricted to allow_once | deny | answer
         note?: string;       // rationale or pass-up findings (max 1000 chars, sanitized)
       }
       ```
   - **Optional `host-mcp` tool (`reply_appointed_request`)**: Because `HostTools.withheld()` (`packages/host-mcp/src/tools.ts:409`) and `ModuleInstance.offeredTools()` (`packages/kernel/src/modules.ts:793`) are global (zero-argument) and `HostMcpServer` (`server.ts:75-78`) is stateless HTTP without `notifications/tools/list_changed`, dynamic per-review tool revelation is intentionally **not** used. Instead, operators who want MCP-native reply access for a delegate agent statically include `reply_appointed_request` in that delegate's `agent.tools` config at session open; every call still enforces the exact same server-side `sha256(reviewToken) === review_token_hash` and `callingSessionKey === delegateSessionKey` validation.
   - **Server-side validation on `request.appointed.reply`**:
     - `sha256(reviewToken)` must match an active `pending_agent` review owned by `S === delegateSessionKey`.
     - If `action === 'answer'`:
       - Re-verify `classifyRequestRisk(req) <= appointment.maxRisk` and `!== 'high'`.
       - Re-verify `req.kind` in `appointment.kinds`.
       - **Forbid `allow_session` and `native`**: Appointed agents may only issue `allow_once`, `deny`, or `answer`.
       - Validate `decisionAllowed(req, decision)`.
     - Consume and clear `review_token_hash` atomically on first valid call (`RQ-1`).
3. **Pass-up, turn completion without reply, failure, timeout, owner preemption, and deterministic cleanup**:
   - **Explicit `pass_up`**: Invalidates `review_token_hash`, marks `dispatch_id` settled (`passed_up`), records `passUp = { by: delegateSessionKey, at, reason: 'agent_pass_up', note }`, and escalates to `human` (`resolver.escalate ?? policy.escalate`).
   - **Delegate turn finishes without calling `request.appointed.reply`**: Internal `Hub` watcher sees `turn.completed` for the turn that consumed `review_input_id`, invalidates `review_token_hash`, captures the delegate's final answer text (clipped to `1000` chars) as `passUp.note` with `reason: 'agent_no_reply'`, and escalates to `human`.
   - **Delegate turn fails / input rejected / delegate unavailable**: Invalidates `review_token_hash` and escalates to `human` (`reason: 'agent_turn_failed'`).
   - **Time limit (`resolver.timeoutMs`) expires**: **Always ends in passing up, NEVER in an answer!** The watcher aborts, clears `review_token_hash` (any late reply returns `review_expired`), marks `dispatch_id` settled, withdraws `review_input_id` if still queued on `delegateSessionKey`, records `passUp = { by: delegateSessionKey, at, reason: 'agent_timeout', note }`, and escalates to `human` with a fresh human waiting clock (`waitingSince = now`).
   - **Owner preemption**: An owner (or host acting on an owner's behalf) **may directly answer a `pending_agent` request** via `Lane.resolveCommand` (never locked out for up to `15m`). Preemption or withdrawal/turn-end on the asking session runs deterministic cleanup: stops the internal `Hub` watcher, marks `dispatch_id` `'cancelled'` (`EX-9`), clears `review_token_hash`, and withdraws `review_input_id` if still queued on `delegateSessionKey`.
   - **Deterministic restart rule (`SIGKILL` mid-delegation)**: On restart confirmation of an adopting asking session, any previously `pending_agent` request **immediately passes up to `human` (`reason: 'host_restarted'`)**, marks `dispatch_id` `'cancelled'`, and clears `review_token_hash`. If `RS-6` restores the queued review input on `delegateSessionKey`, any attempt to call `request.appointed.reply` cleanly receives `review_expired` — zero double-answers and zero stranded `pending_agent` requests.
4. **Pass-up note travels to the owner**:
   - Escalation re-emits `request.opened` with `resolver: human` (preserving original `pendingMeta[requestId].openedAt` per §1.2!), attaches `passUp` on `OpenRequest` (full bounded `1000`-char findings stored in `request_wait_state.pass_up_note`), and includes a bounded summary in `HumanResolver.note` (capped at `500` chars) so `aio requests`, display clients, and `feed.routes` cards all show what the appointed agent found.

### 5.4 Identity and Standing (`ResolvedBy`)

An appointed agent **always answers as itself, never with the owner's standing**:
- `ResolvedBy` gains additive object `kind: 'agent'` and optional `appointedBy?: string`, `appointmentId?: string`:
  ```ts
  by = {
    kind: 'agent',
    id: delegateAgent ? `agent:${delegateAgent}` : `session:${delegateSessionKey}`,
    where: `appointed:${delegateSessionKey}`,
    appointedBy: resolver.appointedBy,
    appointmentId: resolver.appointmentId,
  };
  ```
- It **never** sets `by.kind = 'human'`, never sets `by.id` to an owner principal, and never uses `onBehalfOf` (`RQ-3` stays strictly for host-relayed human answers).
- On every appointed-agent settlement, the kernel writes:
  1. The `request.resolved` event in the asking session's log.
  2. A durable audit row in `appointed_decisions`.
  3. An owner feed notice (`code: 'request.answered_by_agent'`, `eventId: 'agent_answered:' + sessionKey + ':' + turnKey + ':' + requestId`, `requestKind`) routed through `feed.routes` (`when: ['request']` / specific category, never suppressed as `mirrored`) summarizing what was asked, who answered, on whose appointment, the decision, the rationale `note`, and how to inspect or overturn it.

### 5.5 Listing and Overturning Appointed-Agent Answers (Honest Per-Kind Semantics)

Owners inspect answers made for them via `aio requests --by-agent [--json]` (local frame `requests.appointed.list`) and owner feed notices.

**Honesty rule**: Once `request.resolved` is committed and `session.respond(requestId, decision)` is dispatched (locally or appended to the remote `module_executors_outbox` journal, which is append-only per `HX-9`/`HX-11` and `RQ-1`), **`agents-io` cannot cancel an already-committed outbox entry or claim it "undid" a command or file mutation that already executed.** Overturning via `requests.overturn` / `aio requests overturn` therefore behaves strictly honestly according to `(requestKind, decisionKind, executionState)`:

| Request Kind & Appointed Decision | Reversible Before Effect? | What `requests.overturn` Actually Does | Reported `overturnStatus` |
|---|---|---|---|
| `tool_approval` / `file_change` → **`deny`** | **Yes** (the tool never ran) | Records `overturned` in `appointed_decisions` + `request_overturned` notice in session log; injects an owner follow-up input authorizing the action (`--allow` / `--note`) so the agent can proceed cleanly on the next turn. | `'overturned'` |
| `tool_approval` / `file_change` → **`allow_once`**, **tool still in flight** (active turn running, `activeItems` open) | **Partially** (stops further work; prior side effects not auto-reverted) | Interrupts the active turn (`session.interrupt`, enqueuing a durable remote `interrupt` when applicable), records `overturned_interrupted` + `request_overturned` notice, optionally injects a corrective/revert instruction and/or revokes the appointment (`--revoke-appointment`). | `'overturned_interrupted'` |
| `tool_approval` / `file_change` → **`allow_once`**, **tool already completed (or execution state uncertain on offline remote)** | **No** (cannot guarantee tool did not execute) | Refuses to pretend the effect was undone. Records the owner's objection (`post_hoc_correction_only`), surfaces any `session.diff` pointer for file changes, optionally revokes the appointment (`--revoke-appointment`), and optionally injects a follow-up corrective turn (`--note`). | `'post_hoc_correction_only'` |
| `question` / `elicitation` → **`answer`** | **Conversation-level yes** (unless downstream external side effects already ran) | If the turn is still running and `--interrupt` (default `true` while running), interrupts it; injects an owner correction input (`"Owner overrode appointed agent's answer to '<title>': use <new answer> instead"`) and records `overturned`. Explicitly warns if side-effecting tools already ran after the answer. | `'overturned'` or `'post_hoc_correction_only'` |
| `permissions` | **N/A** | Always `high`-risk — an appointed agent can never answer it. | Refused at delegation |

Because appointed agents are forbidden from issuing `allow_session`, they can never leave behind sticky harness-level session permission grants.

### 5.6 Screen Cards Follow the Same Answer Rules as Every Request

**Decision 68 (a followed terminal and a session the host started are one kind of session)**: who answers a
card is not a physical limit of the pane; how the answer arrives is (keystrokes in the pane), and the host
already sends those when the owner answers.
- `Lane.openRequest` opens a pane card as any request: the policy's resolver is kept as it is (`auto`, `model`,
  `host`, an appointed **`agent`** under the same `Lane` guards as any request, a person); only a `human`
  resolver that names nobody gets the turn's owner and the owners (who may type there).
- `expire` and `default_answer` arm on it as on any request. In `Lane.settle`, every settling decision is pressed
  as keys (a person, the host with or without `onBehalfOf`, the agent, the policy's automatic or model answer, a
  declared default; the agent's decision already held to `allow_once` / `deny` / `answer`); a cancelled card
  presses nothing; an expiry parks the turn through the pane's interrupt (`interrupt: 'keys'`), never a fake deny.
- The one physical limit: a request answered in its terminal only (`answers: 'none'`, or a card without
  choices) is nobody's here, with no deadline, no default and no agent.
- High-risk, `permissions`, `secret` and `requireHuman` requests stay human-only for every session.

### 5.7 Mandatory Refusal Rules (Enforced Server-Side)

| Refusal Case | Enforcement Point(s) | Outcome |
|---|---|---|
| **1. High-risk request** | Appointment schema (`maxRisk: 'low' \| 'medium'`, no `'permissions'`), fail-closed `classifyRequestRisk`, `Lane.openRequest`, `request.appointed.reply`, `Lane.settle` | Never delegated; escalates directly to `human` (`high_risk_human_only`). |
| **2. Out-of-scope request** (session/agent/kind/risk/expired appointment, or shared/isolated delegate) | `AppointmentMatcher`, `Lane.openRequest`, `request.appointed.reply` | Never delegated; stale or mismatched reply returns `out_of_appointment_scope`. |
| **3. Self-appointment** | `Gateway` (`appointments.add` / `appointments.remove` require owner/host origin; absent from `handleSessionRpc`) | Refused with `forbidden` (`only owners may manage appointments`). |
| **4. Answering its own session's requests** | Appointment matcher & `Lane.openRequest` (`delegateSessionKey === askingSessionKey`) & `request.appointed.reply` | Refused (`self_resolution_forbidden`); escalates immediately to `human`. |
| **5. Delegation cycle or excessive chain depth** | Two checks: (a) **Causal chain**: `InputRecord.delegationChain` propagated by `Lane` onto `TurnContext.delegationChain` (`effectiveChain = [...(ctx.delegationChain ?? []), askingSessionKey]`); refuse if `effectiveChain.includes(delegateSessionKey)` or `effectiveChain.length >= MAX_DELEGATION_DEPTH` (default `3`). (b) **Live wait-graph reachability**: `RequestWaitStore.hasPendingAgentPath(delegateSessionKey, askingSessionKey)` detects simultaneous mutual deadlocks (`A → B` while `B → A` opens concurrently). | Refused (`delegation_cycle` / `delegation_depth_exceeded`), logged via `notice`, escalates immediately to `human`. |

---

## 6. Part A Implementation Plan (Waiting Policy, Reminders, Parking, Risk Floor, Declared Defaults)

### 6.1 Protocol & Schema Changes (Strictly Additive)

1. **`packages/protocol/src/requests.ts`**:
   - Add `RequestRiskLevel = 'low' | 'medium' | 'high'` and exported fail-closed `classifyRequestRisk(...)`.
   - Add `RequestWaitState = 'open' | 'pending_agent' | 'reminded' | 'expired_parked' | 'default_assumed' | 'answered' | 'withdrawn'`.
   - Add `RequestNextAction = 'agent_timeout' | 'default_assume' | 'remind' | 'expire_park'`.
   - Add optional `defaultAnswer?: string | string[]` on `RequestQuestion`.
   - Add `'default'` to `ResolvedBy` object `kind` union.
   - Extend `OpenRequest` (`additionalProperties: true`) with optional fields: `riskLevel?`, `waitState?`, `reminderStage?`, `nextAction?`, `nextActionAt?`, `nextReminderIndex?`, `waitingSince?`, `defaultAt?`, `declaredDefaults?`, `passUp?`.
   - Add `ParkedRequest` schema (`sessionKey`, `turnId?`, `requestId`, `kind`, `title`, `openedAt`, `expiredAt`, `resumeHint`, `agent?`, `machine?`) and extend `RequestsListAnswer` (`additionalProperties: true`) with optional `parked?: ParkedRequest[]`.
   - Keep `RequestChangeEvent` as a 2-variant union (`type: 'opened' | 'resolved'`) for backwards compatibility with existing `KernelContext.requests.onChange` consumers; add optional `updated?: boolean` to the `'opened'` variant and emit `{ type: 'opened', updated: true, sessionKey, seq, ts, turnId?, request }` when wait state / reminder stage / `nextAction` advances (preserving the original `request.opened` `seq` so later `'resolved'` events always have `resolved.seq >= opened.seq`).
2. **`packages/protocol/src/events.ts`**:
   - Extend `request.opened` with optional `defaultAfterMs?: number` (integer `>= 1000`).
   - Extend `notice.code` union with `'request_expired_parked' | 'request_default_assumed'`.
3. **`packages/protocol/src/wait.ts`**:
   - Extend `FeedNoticeBlock` with optional `requestKind?: RequestKind` (so `classifyNotice` routes request lifecycle notices accurately).
4. **`packages/protocol/src/deliveries.ts`**:
   - Extend `FeedDelivery` (`additionalProperties: true`) with optional `stage?: 'initial' | 'reminder'`, `reminderIndex?: number`, `waitState?: RequestWaitState`, `nextAction?: RequestNextAction`, `nextActionAt?: number`, `answeredBy?: ResolvedBy`.
5. **`packages/protocol/src/client.ts`**:
   - Extend `requests.list` request frame with optional `includeParked?: boolean`.
6. **Feature flag & schemas**:
   - Add `'requests.waiting'` to `FEATURES` (`packages/kernel/src/host.ts`).
   - Regenerate JSON schemas (`pnpm schema` → `packages/protocol/schema/*`) and update `docs/HOSTS.md`.

### 6.2 Config Schema (`packages/kernel/src/config.ts`)

- Additive `RequestWaitPolicyConfig` (validated strictly: `remindAfterMs` sorted ascending positive ints `< expireAfterMs`; `expireAfterMs` in `[1_000, 7 * 86_400_000]`; `questionDefaultAfterMs` in `[1_000, expireAfterMs - 1]`):
  - `policy.requests?: { remindAfterMs?: number[]; expireAfterMs?: number; questionDefaultAfterMs?: number }` (defaults: `[600_000, 7_200_000]`, `86_400_000`, `600_000`).
  - `agents.<name>.requests?: Partial<RequestWaitPolicyConfig>`.
  - `bindings[].requests?: Partial<RequestWaitPolicyConfig>`.
- Additive `FeedRouteRule.push?: 'immediate' | 'on_reminder'` (default `'immediate'` for backwards compatibility; `'on_reminder'` suppresses the `t = 0` push and delivers only on reminders and terminal notices; startup warning if `push === 'on_reminder'` while `policy.requests.remindAfterMs` is empty).

### 6.3 SQLite Changes (Rollback-Safe per `TS-7`)

- Bump `SCHEMA_VERSION` from `1` to `2` in `packages/session/src/sqlite-log.ts` (updating the pinned constant test in `packages/session/test/schema-compat.test.ts:25`); **keep `MIN_READER_VERSION = 1`** so two-slot step-back to a `v1` binary succeeds with zero data loss.
- **`feed_deliveries`**: Zero DDL column changes. Store `stage`, `reminderIndex`, `settledReason`, and `answeredBy` inside existing `meta_json`. Use stage-scoped `item_key` (`req:<sessionKey>/<turnKey>/<requestId>:rem:<k>`) against the existing `feed_deliveries_dedupe` index.
- **New additive table `request_wait_state`** (owned by new `packages/kernel/src/request-wait.ts` `RequestWaitStore`, sharing `log.sqlite` DB handle):
  ```sql
  CREATE TABLE IF NOT EXISTS request_wait_state (
    session_key TEXT NOT NULL,
    turn_key TEXT NOT NULL,
    request_id TEXT NOT NULL,
    state TEXT NOT NULL,
    opened_at INTEGER NOT NULL,
    waiting_since INTEGER NOT NULL,
    risk_level TEXT NOT NULL,
    next_action TEXT,
    next_action_at INTEGER,
    reminder_stage INTEGER NOT NULL DEFAULT 0,
    reminded_at_json TEXT,
    default_at INTEGER,
    expires_at INTEGER,
    agent_session_key TEXT,
    appointment_id TEXT,
    appointed_by TEXT,
    agent_deadline_at INTEGER,
    review_token_hash TEXT,
    review_input_id TEXT,
    dispatch_id TEXT,
    pass_up_note TEXT,
    pass_up_reason TEXT,
    parked_resume_hint TEXT,
    settled_at INTEGER,
    settled_reason TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (session_key, turn_key, request_id)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS request_wait_state_next
    ON request_wait_state (next_action_at) WHERE next_action_at IS NOT NULL;
  CREATE INDEX IF NOT EXISTS request_wait_state_state
    ON request_wait_state (state, updated_at);
  ```
  - Nullable Part B columns (`agent_*`, `appointment_*`, `review_token_hash`, `review_input_id`, `dispatch_id`, `pass_up_*`) are included upfront so Part B needs zero `ALTER TABLE` migrations on `request_wait_state`.
  - Primary key `(session_key, turn_key, request_id)` preserves strict isolation across reused `requestId` values (`RQ-1`, `RS-7`).
  - Terminal rows older than `retainMs` (default `30d`) prune alongside `feed_deliveries`; active rows are never pruned.

### 6.4 Runtime Mechanics & Startup Recovery (`Gateway` + `Lane` + `FeedDeliverer` + `Ingress` + `Runs`)

1. **`Lane` (`packages/session/src/lane.ts`) & `log.ts`**:
   - Preserve original `pendingMeta[requestId].openedAt` on `request.opened` upserts within the same `turnId` (`packages/session/src/log.ts:195-202`).
   - Add optional `message?: string` to `CommandResult` error branch (`lane.ts:214-216`).
   - Add `reason?: string` on `ReplayableResolved` (`lane.ts:397-407`, rebuilt in `rebuildContext` at `1849-1865`) so a mid-expiry `SIGKILL` re-offer calls `session.interrupt(reqTurnId)` and never replays `{ kind: 'deny' }`.
   - Add `t.parkReason` on `ActiveTurn` so `Lane.endTurn` attaches `error: { code: 'request_expired_parked', retryable: false, message: resumeHint }` to `turn.completed`.
   - Replace single deny timer in `arm(id, p)` with the milestone scheduler (`default_assume`, `remind`, `expire_park`) implementing §3.3 overdue catch-up precedence on restart confirmation.
   - High-risk settlement guard in `settle()` (`high_risk_human_only`) and PR #138-safe `expiredByRequest` clearing on newer open/non-expired settle.
   - Skip local `10 s` `session.close()` fallback in `expireRequest` when `this.isDurableBinding() === true`.
2. **`Ingress` (`packages/session/src/ingress.ts`) & `Gateway` (`packages/kernel/src/gateway.ts`)**:
   - Wire `lookupExpiredRequest` into `Ingress.process` (`req:` and `ask:`), `Gateway` `/answer`, and `FeedDeliverer.matchTextReply` quoted replies; propagate `CommandResult.message` everywhere (and add `request_expired` toast handling in interactive channel adapters such as `channel/lark-bot/src/adapter.ts:548-562`).
   - Wire `binding.requests` lookup into `LaneOptions.requestWaitPolicy(req, ctx)`.
   - Wire `RequestWaitStore` before `adoptRunningTurns()` (Step 6 of `Gateway.start()`).
3. **`FeedDeliverer` (`packages/kernel/src/feed-deliverer.ts`)**:
   - Implement `rule.push` (`'immediate'` default vs `'on_reminder'` quiet-at-`t = 0`), headless `remindAfterMs.length > 0` guard in `resolveStep`, atomic single-transaction `feed_deliveries` insert + `reminder_stage` update in `deliverReminder`, `shortNum` reuse + logical-request dedup in `matchTextReply`, destination-grouped `!caps.edit` close deduplication in both `onRequestResolved` and `reconcileOpenRequests`, clean `outcomeSummary` branches, and `classifyNotice` / `isCriticalRecoveryNotice` / `backfillCriticalNotices` updates for `request_parked:` / `default_assumed:` / `agent_answered:`.
4. **`Runs` (`packages/kernel/src/runs.ts`)**:
   - Add `request_expired_parked` to `CAUSES` (`runs.ts:405-424`) mapping to `status: 'timeout'` so expiring a `run:*` request settles `run.ended` as `timeout`.

### 6.5 CLI Changes (Part A)

- `aio requests [--session <key>] [--parked] [--json]` (`packages/daemon/src/cli.ts`):
  - Plain format: `<sessionKey>\t<requestId>\t<waitState>\t<next>\t<meta>\t<title>` (e.g. `reminded (1/2)\tnext: remind #2 in 1h48m`). With `--parked`, appends parked requests with `resumeHint`.
  - `--json`: returns `RequestsListAnswer` (`{ requests, parked? }`).
- `aio answer <session key | run id> <request id> ... [--json]`:
  - Surfaces `request_expired` with its `resumeHint` cleanly (exit code `65`; JSON `{ ok: false, code: 'request_expired', message, resumeHint }`).
- `aio deliveries [...] [--json]`:
  - Plain format adds stage tag (`rem#1` / `rem#2`) and settled actor/state; `--json` carries the additive `FeedDelivery` fields.

### 6.6 Exact Files Touched (Part A)

- `packages/protocol/src/requests.ts`, `events.ts`, `wait.ts`, `deliveries.ts`, `client.ts`, `schema/*`
- `packages/session/src/sqlite-log.ts` (`SCHEMA_VERSION = 2`, `MIN_READER_VERSION = 1`), `lane.ts`, `log.ts`, `ingress.ts`
- `packages/kernel/src/request-wait.ts` *(new)*, `config.ts`, `feed-deliverer.ts`, `gateway.ts`, `host.ts`, `local-server.ts`, `client.ts`, `runs.ts`
- `harness/claude-code/src/tools.ts`, `session.ts` (`SHELL_TOOLS` `elevated: true`, `AskUserQuestion` default extraction, `cancelRequest` `interrupt: true` when interrupting)
- `harness/acp/src/map.ts`, `session.ts` (`execute` `elevated: true`, `elicitation/create` `question` default extraction with label mapping)
- `channel/lark-bot/src/adapter.ts` (`request_expired` toast)
- `packages/daemon/src/cli.ts`
- `docs/INVARIANTS.md` (rewrite `RQ-2`, extend `RS-7`/`FD-1`/`FD-3`/`FD-4`/`FD-5`, add `RQ-6`, `RQ-7`), `docs/HOSTS.md`

### 6.7 Part A Test Plan (Including Mandatory `SIGKILL` Tests)

1. **Unit tests (`packages/protocol`, `packages/session`, `packages/kernel`)**:
   - Fail-closed `classifyRequestRisk` matrix: Claude Code `Bash` (`rm -rf ~`, `python3 -c ...`), ACP `execute`, ACP/bridge omitted-risk `defaultDeny: true`, `permissions`, `writes && network`, `secret` question, workspace `file_change` (`medium`), plain `question` (`low`).
   - `RQ-6`: timeout, declared default, and policy errors can never allow a `high`-risk request; a pane card expires and parks as any request (decision 68); only a request answered in its terminal only has no deadline.
   - `RQ-7`: milestone progression `open → reminded (1) → reminded (2) → expired_parked`; overdue catch-up precedence (past `24h` → 0 reminders + park; past both `10m` & `2h` → single Reminder 2); declared defaults validation (`multiSelect` non-empty & option-checked, short `expiresAt` skips default, `elicitation` excluded); late-answer `request_expired` + `resumeHint` across ALL 5 entry points (`resolveCommand`, `req:` click, `ask:` click, `/answer`, quoted DM reply) + reused-`requestId` Turn 2 non-collision (`RQ-1`); `run:*` settles `status: 'timeout'`.
   - `FD-1`–`FD-5`: default `push: 'immediate'` initial + follow-up reminders, `push: 'on_reminder'` quiet at `t = 0`, single `:rem:1` / `:rem:2`, `remindAfterMs: []` headless guard, buttonless DM bare `"1"` reply after 2 reminders, destination-grouped `!caps.edit` close dedup in both `onRequestResolved` and `reconcileOpenRequests`, and `request.expired_parked` / `request.default_assumed` delivery under standard `when: ['request', ...]`.
   - `TS-7`: rollback compatibility test (`SCHEMA_VERSION = 2`, `MIN_READER_VERSION = 1` opened cleanly by a `v1` reader; updated `schema-compat.test.ts`).
2. **Per-harness expiry/park tests**:
   - Claude Code (`stdio` & `hold`, verifying `interrupt: true` in `cancelRequest`), Codex (`stdio` & `unix`, verifying `turn/interrupt` without fake `{ answers: {} }` / `{ permissions: {} }`), ACP, Remote (online & offline executor — verifying offline does NOT run local `session.close`), Observed screen card (no expiry), `run:*` task run.
3. **Mandatory `SIGKILL` (`kill -9`) child-process E2E tests** (fast test timers e.g. `remindAfterMs: [300, 700]`, `expireAfterMs: 1400`):
   - **Scenario A1 (`SIGKILL` between Reminder 1 and Reminder 2 on adoptable harness)**: Assert Reminder 1 is NOT re-sent (atomic `feed_deliveries` + `reminder_stage`), Reminder 2 fires once, expiry parks turn cleanly, all cards close, late click/DM/`aio answer` returns `request_expired` + `resumeHint`, and next input resumes.
   - **Scenario A2 (`SIGKILL` mid-expiry between `request.resolved (expired_parked)` and `turn.completed` on adoptable harness)**: Restart and verify adopting harness re-offer calls `session.interrupt(turnId)` and **never** replays `{ kind: 'deny' }` via `replayableResolved`.
   - **Scenario A3 (`SIGKILL` on non-adopting harness past `defaultAt` / `remindAfterMs[0]`)**: Assert request withdraws with `host_restarted` before `turn.completed` — never assumes default or sends reminder for a dead harness.
   - **Scenario A4 (`SIGKILL` + reused `requestId` across turns)**: Turn 1 expires & parks `requestId = "1"`; Turn 2 reuses `"1"` and settles answered; verify Turn 2 starts fresh at stage 0 and a duplicate click on Turn 2 returns `already_resolved` (never Turn 1's `request_expired`).

---

## 7. Part B Implementation Plan (Appointed Agent Resolver, Internal Watcher, Identity, Overturn)

### 7.1 Protocol & Schema Changes (Strictly Additive)

1. **`packages/protocol/src/requests.ts`**:
   - Add `AgentResolver` to `Resolver` union; widen `OpenRequest.resolverKind` to include `'agent'`.
   - Add `'agent'` to `ResolvedBy` object `kind` union, plus optional `appointedBy?: string` and `appointmentId?: string`.
   - Extend `OpenRequest` with optional `appointed?: { sessionKey: string; agent?: string; appointmentId: string; appointedBy: string; deadlineAt: number }`.
   - Add `AppointmentScope`, `Appointment`, `AppointmentDraft`, `AppointmentsListAnswer`.
   - Add `AppointedDecision`, `AppointedDecisionsListQuery`, `AppointedDecisionsListAnswer`.
   - Add `OverturnStatus = 'overturned' | 'overturned_interrupted' | 'post_hoc_correction_only'`, `RequestOverturnArgs`, `RequestOverturnResult`.
2. **`packages/protocol/src/inbound.ts` & `packages/protocol/src/policy.ts`**:
   - Add optional kernel-only `delegationChain?: string[]` to `InputRecord` (`inbound.ts`, never on `ClientInput`, never in `channelContext`, never rendered in `preface.ts`) and optional `delegationChain?: string[]` to `TurnContext` (`policy.ts`).
3. **`packages/protocol/src/events.ts`**:
   - Extend `notice.code` union with `'request_appointed_escalated' | 'request_overturned'`.
4. **`packages/protocol/src/client.ts`**:
   - Add owner/host-only frames (`forbidden` for agents/peers/backends): `appointments.list`, `appointments.add`, `appointments.remove`, `requests.appointed.list`, `requests.overturn`.
   - Add session-scoped RPC frame `request.appointed.reply` (strictly for the session holding the matching `review_token_hash`).
5. **Feature flag & schemas**:
   - Add `'requests.appointed'` to `FEATURES` (`packages/kernel/src/host.ts`).
   - Regenerate JSON schemas (`packages/protocol/schema/*`) and update `docs/HOSTS.md`.

### 7.2 Config Schema & SQLite Tables (Rollback-Safe per `TS-7`)

- **Config (`packages/kernel/src/config.ts`)**:
  - `policy.appointments?: AppointmentConfig[]` (validated at load: unique `id`, non-empty `scope.sessions` or `scope.agents`, `kinds` excludes `'permissions'`, `maxRisk` is `'low' | 'medium'`, `timeoutMs` in `[5_000, 900_000]`).
  - `policy.maxDelegationDepth?: number` (default `3`, bounds `[1, 6]`).
- **Additive SQLite tables** (`CREATE TABLE IF NOT EXISTS`, `MIN_READER_VERSION = 1`):
  - `request_appointments` (`id`, `source`, `appointed_by`, `delegate_session_key`, `scope_json`, `timeout_ms`, `created_at`, `expires_at`, `revoked_at`, `revoked_by`).
  - `appointed_decisions` (`id`, `session_key`, `turn_key`, `request_id`, `request_kind`, `request_title`, `risk_level`, `appointment_id`, `appointed_by`, `delegate_session_key`, `delegate_agent`, `decision_json`, `note`, `decided_at`, `overturn_status`, `overturned_at`, `overturned_by`, `overturn_note`, `overturn_input_id`).
- **Two-slot rollback safety (`TS-7`)**: In `Gateway.stop({ handover: true })` / `prepareHandover`, pass up any open `pending_agent` requests to `human` (`reason: 'host_handover'`) before cutover so a `v1` binary after a two-slot step-back never encounters an unrecognized `resolver.kind === 'agent'` in `Lane.openRequest`.

### 7.3 Runtime Mechanics (`AppointedAgentManager` + `Lane` + Optional Static MCP Tool)

1. **`Lane` (`packages/session/src/lane.ts`)**:
   - Propagate triggering input `delegationChain` onto `TurnContext.delegationChain`.
   - Add optional `LaneOptions.agentReviewer?: AgentReviewer` (mirroring `modelReviewer`, keeping zero kernel imports in `packages/session`).
   - In `openRequest()`:
     - Reject `resolver.kind === 'agent'` on `high`-risk requests (`RQ-6`), self-session (`resolver.sessionKey === this.sessionKey`), causal cycles (`effectiveChain.includes(resolver.sessionKey)`), and depth overflow — immediately escalating to `human` with a `notice`.
     - Otherwise emit `request.opened` (`resolver.kind === 'agent'`), persist `pending_agent` state, arm `agent_timeout` (`resolver.timeoutMs`), and invoke `agentReviewer`.
     - Allow owner preemption in `resolveCommand()` while `resolver.kind === 'agent'` (cancelling the review via `p.abort?.abort()` and running deterministic cleanup).
     - On `agentReviewer` pass-up / timeout / error / restart confirmation (`host_restarted`): clear agent timer, build escalated `HumanResolver` carrying `passUp`, re-emit `request.opened` with `resolver: human` (preserving original `openedAt` in `log.ts`), start fresh human waiting clock (`waitingSince = now`), and arm Part A milestones.
2. **`AppointedAgentManager` (`packages/kernel/src/appointed.ts`, new)**:
   - Merges runtime (`request_appointments`) + static (`config.policy.appointments`) appointments; forbids shared/group/isolated/observed/`run:*` delegates; checks live wait-graph reachability (`RequestWaitStore.hasPendingAgentPath`); serializes reviews per `delegateSessionKey`; invokes delegate with `InputRecord.delegationChain` and SHA-256-hashed `review_token_hash`; tracks the review turn via an internal `Hub.onEvent` watcher + `DispatchStore` (`kind: 'request'`); runs deterministic cleanup on timeout/withdrawal/preemption/restart; validates `request.appointed.reply`; records `appointed_decisions`; emits `request.answered_by_agent` owner feed notices; executes honest per-kind `overturn(...)`.
3. **Optional static `host-mcp` tool (`packages/host-mcp`)**:
   - Register `reply_appointed_request` in `TOOL_DEFS` (`defs.ts`) forwarding to `request.appointed.reply`; available only when explicitly listed in a delegate agent's `agent.tools` config (`CF-6`), while `aio request reply` (`handleSessionRpc`) remains the universal zero-config reply surface.

### 7.4 CLI Changes (Part B)

- `aio appoint add --delegate <sessionKey> (--agent <name>... | --session <key>...) --kinds <k1,k2> [--max-risk low|medium] [--timeout <dur>] [--for <dur>] [--id <id>] [--json]`
- `aio appoint list [--all] [--json]`
- `aio appoint remove <id> [--json]`
- `aio request reply --token <rv_...> (--allow | --deny [msg] | --choose <n> | --text <ans> | --pass-up) [--note <text>] [--json]` (session-token CLI for appointed delegates)
- `aio requests --by-agent [--session <key>] [--since <dur>] [--limit <n>] [--json]`
- `aio requests overturn <sessionKey> <requestId> [--allow | --deny | --answer <text> | --note <text>] [--interrupt] [--revoke-appointment] [--json]`

### 7.5 Exact Files Touched (Part B)

- `packages/protocol/src/requests.ts`, `inbound.ts`, `policy.ts`, `events.ts`, `client.ts`, `module.ts`, `schema/*`
- `packages/session/src/lane.ts` (`AgentReviewer`, `startAgentReview`, `TurnContext.delegationChain`, owner preemption, high-risk/self/cycle/screen-card guards)
- `packages/host-mcp/src/defs.ts`, `tools.ts` (optional static `reply_appointed_request` tool for opted-in `agent.tools`)
- `packages/kernel/src/appointed.ts` *(new)*, `config.ts`, `gateway.ts`, `host.ts`, `local-server.ts`, `client.ts`, `feed-deliverer.ts`, `modules.ts`
- `packages/daemon/src/cli.ts` (`aio appoint ...`, `aio request reply`, `aio requests --by-agent`, `aio requests overturn`)
- `docs/INVARIANTS.md` (add `RQ-8`, update `RQ-6`), `docs/HOSTS.md`

### 7.6 Part B Test Plan (Including Real Second-Session & `SIGKILL` Tests)

1. **Refusal & security matrix tests**:
   - High-risk (`elevated`, `permissions`, `tool_approval` with `writes`, omitted-risk `defaultDeny: true`, `writes && network`, `secret` question) refused at validation, routing, and settlement.
   - Out-of-scope session, agent, kind, risk, expired/revoked appointment, and shared/group/isolated/observed/`run:*` delegate refused.
   - Self-appointment by agent/peer/backend key refused (`forbidden`).
   - Answering own session (`askingSessionKey === delegateSessionKey`) refused and escalated to `human`.
   - Cycle & depth detection: `A → B → A`, `A → B → C → B`, simultaneous `A ↔ B` mutual wait deadlock, and chain depth `> maxDelegationDepth` all refused and escalated to `human`; `InputRecord.delegationChain` never accepted from `ClientInput` and never rendered in `preface.ts`.
   - A screen card (followed terminal or pane) is answered by the appointed agent, its answer pressed in the pane (decision 68).
   - Appointed agent attempting `allow_session` or `native` is refused (`decision_not_allowed`); raw `reviewToken` never stored in `request_wait_state` or `events`.
2. **Real second-session appointed-agent E2E tests** (real `Gateway`, two real interactive `Lane` sessions `worker` and `delegate`, internal `Hub` watcher + `DispatchStore`, real `request.appointed.reply` session RPC):
   - **B1 (Scoped answer)**: `worker` opens a low-risk `question` (and a medium-risk workspace `file_change`); `delegate` receives the review turn, calls `request.appointed.reply { action: 'answer', decision, note }`; `worker` resumes and completes without receiving any spurious wake turn; log shows `by: { kind: 'agent', id, appointedBy, appointmentId }`; `appointed_decisions` and `feed.routes` (`when: ['request']`) receive the `request.answered_by_agent` notice; `aio requests --by-agent --json` lists it.
   - **B2 (Pass-up with findings & `openedAt` stability)**: `delegate` calls `request.appointed.reply { action: 'pass_up', note: '...' }`; `worker`'s request escalates to `human` with `passUp.note` visible in `aio requests`, `OpenRequest` (`waitState: 'open'`), and `feed.routes` cards; `pendingMeta[requestId].openedAt` and `turnKey` stay unchanged while `waitingSince` resets to escalation time.
   - **B3 (Timeout always passes up, no-reply fallback, & owner preemption)**: (a) `delegate` hangs past `timeoutMs` → watcher aborts, clears `review_token_hash`, withdraws queued review input if unstarted, marks dispatch settled, escalates to `human`, late reply returns `review_expired`; (b) `delegate` finishes turn without replying → escalates to `human` with clipped output; (c) owner directly answers while `pending_agent` → settles immediately as human and cleans up delegate wait/dispatch/token.
   - **B4 (Honest overturn)**: (a) overturn a `deny` → `overturned` + follow-up approval turn; (b) overturn an answered `question` while turn runs → interrupts and injects owner correction; (c) overturn a completed `allow_once` → returns `post_hoc_correction_only` (honest warning, optional `--revoke-appointment`).
   - **B5 (`SIGKILL` mid-delegation)**: `SIGKILL` daemon while `worker` is `pending_agent` waiting on `delegate`; restart on adoptable harness → `worker` deterministically passes up to `human` (`reason: 'host_restarted'`), clears `review_token_hash` and `dispatch_id`, and any `RS-6`-restored review turn on `delegate` cleanly gets `review_expired` (zero double-answers, zero hangs).

---

## 8. External Display Plugin / Client Integration Checklist

Any external display plugin, web console, mobile app, or northbound UI consuming `requests.list`, `KernelContext.requests`, `deliveries.list`, `KernelContext.deliveries`, or `notices.read` should handle the following additive fields and states:

1. **Request state & next-event display**:
   - Read `OpenRequest.waitState` (`open`, `pending_agent`, `reminded`, `expired_parked`, `default_assumed`) and `reminderStage`.
   - Render a live countdown or timestamp from `OpenRequest.nextAction` (`remind`, `default_assume`, `expire_park`, `agent_timeout`), `nextReminderIndex`, and `nextActionAt`.
   - Handle `RequestChangeEvent` `{ type: 'opened', updated: true, ... }` upserts (preserving the 2-variant `'opened' | 'resolved'` union) to update state badges and countdowns in place without polling.
2. **Declared defaults on questions**:
   - When `OpenRequest.declaredDefaults` and `defaultAt` are present, show which option/value will be assumed automatically and when.
   - When `request.resolved` carries `by: { kind: 'default' }` / `reason: 'default_assumed'`, display an explicit **"Assumed default"** badge (never styled as a human answer).
3. **Parked turns & late-click handling**:
   - Pass `includeParked: true` to `requests.list` (or read `request.expired_parked` owner notices) to surface recently parked turns alongside their `resumeHint`.
   - When a user clicks a stale button and receives `reason: 'request_expired'`, replace the card actions with the parked state and show the server's `message` / `resumeHint` with a one-click jump to the conversation to resume.
4. **"Answered for you by" attribution & pass-up notes**:
   - On `request.resolved`, `FeedDelivery.answeredBy`, and `requests.appointed.list`, when `by.kind === 'agent'`, render **"Answered for you by `<by.id>` (appointed by `<by.appointedBy>`)"** with the rationale `note` and a link to the delegate session.
   - When `OpenRequest.passUp` is present on an escalated `open` request, show the appointed agent's findings note (`passUp.note` and `passUp.reason`) above the owner's decision controls.
5. **Honest overturn controls**:
   - Query `requests.appointed.list` to render an "Answered for you" review feed with an Overturn action.
   - Display `overturnStatus` honestly (`overturned`, `overturned_interrupted`, or `post_hoc_correction_only` — clearly stating when an approved tool already executed or cannot be guaranteed unexecuted) and offer an optional "Revoke appointment" toggle.
6. **Observed terminal screen cards**:
   - A pane card shows the countdown-to-park and appointed-agent UI as any request (decision 68); only a request answered in its terminal only (`expiresAt === undefined` with the terminal note) shows neither.

---

## 9. Verification Gates & Boundary Checklist

Before merging either Part A or Part B:
- `pnpm build` — full workspace TypeScript build succeeds.
- `pnpm schema` — regenerated JSON schemas in `packages/protocol/schema/` are clean and committed.
- `pnpm boundaries:check` — zero violations of `scripts/boundaries.json` (no vendor words or module IDs in `packages/protocol`, `packages/session`, `packages/host-mcp`, `packages/kernel`, `packages/console`, or `packages/daemon` outside `bundle.ts`).
- `pnpm invariants:check` — all updated/new invariants (`RQ-2`, `RQ-6`, `RQ-7`, `RQ-8`, `RS-7`, `FD-1`–`FD-5`, `TS-7`) match test tags with zero drift.
- Targeted unit, conformance, rollback-compatibility (`TS-7`), real second-session appointed-agent, and child-process `SIGKILL` E2E test suites pass deterministically.
