# Self-Wake Timers: Autonomous Follow-Up Delivery, Loop Bounds, and Unified Timer Controls

> Status: Stage 0 design note (written against commit `6845d369`, revised after adversarial review).
> Scope: self-waking delivery for durable follow-up timers (`listen_timers`), runaway-loop bounds,
> agent and owner CLI / MCP / executor-RPC handles, additive pause/resume for timers and schedules,
> and the host-application / display-plugin relay contract.
> Related invariants: `WN-3`, `WN-9`, `RS-6`, `SC-1`, `SC-2`, `SC-3`, `OV-4`, `RF-16`, `RF-17`,
> `HX-2`, `HX-8`, `ID-10`, `PB-1`, `PB-7`.
>
> Superseded in part (decision 85, 2026-12-11): echo consent no longer gates typing into an observed
> terminal; a timer anyone armed for it is typed in as one framed line while its pane is idle on a live
> machine, within `linePerHour` (INVARIANTS RF-17). Where this note says "unconsented" or "echo-consented",
> read RF-17.

---

## 1. Current Behavior in the Code

### 1.1 Follow-up timers (`listen_timers`) today

Durable follow-up timers live in SQLite table `listen_timers` (`packages/session/src/listen.ts:363-375`)
with states `'armed' | 'fired' | 'cancelled'` (no `'paused'` state today). When due,
`ListenManager.fireDueTimers()` (`packages/session/src/listen.ts:1068-1119`) runs inside one
SQLite `SAVEPOINT` per timer:

1. Marks `listen_timers.state = 'fired'` and sets `fired_at = now` (`:1078`).
2. Evicts oldest `expect = 'none'` notices if `pendingCount >= pendingCap` (50) (`:1080-1086`).
3. Inserts a `listen_items` row (`kind: 'timer'`, `expect: 'none'`, `from_id: 'timer:' + id`,
   `summary: note`, `timer_id: id`, `client_id: 'timer:' + id`, `state: 'pending'`) (`:1087-1103`).
4. After the transaction, calls `triggerDelivery(target)` **only if** `selectPushDelivery(target)`
   finds an active `'input'` or `'line'` listener subscribing to `'timer'` (`:1113`, `:685-697`),
   and calls `wakePullers(target)` (`:1114`).

**Critical consequence:** without an active push listener (`listen.add --via input` or `line`), a
due timer **never wakes any session**—the item sits `'pending'` in `listen_items` until explicitly
pulled via `listen.next` or evicted by `pendingCap`.

| Target session kind | Without an active push listener | With an active push listener (`via: "input"` or `via: "line"`) |
|---|---|---|
| **(a) Host-launched local headless** | Sits `'pending'` in `listen_items`; session is never woken. | `via: "input"` calls `KernelListen.handlePushDeliver` (`packages/kernel/src/listen.ts:620-626`) → `Gateway.deliverListenSystemInput` (`packages/kernel/src/gateway.ts:8851-8898`). Admits one queued `system` input (`origin.principal.id = 'system:listen'`, `source.kind = 'inbox_wake'`, deterministic `inputId = wake:<itemId>` or SHA-256 hash) and commits `input.admitted` + `listen_items.state = 'delivered'` atomically inside `Hub.batch` (`WN-3`). Queues behind a running turn (`packages/session/src/lane.ts:1459-1472`) or starts a turn when idle. |
| **(b) Host-launched local pane (`observe.origin === 'pane'`)** | Sits `'pending'` in `listen_items`; session is never woken. | **Latent bug on `via: "input"`:** `Gateway.isObservedSession` (`gateway.ts:9764-9767`) returns `false` for `origin === 'pane'`, so `KernelListen` routes `via: "input"` to `deliverListenSystemInput`. However, `Gateway.lane` sets `observable: true` when `placeRecord(key)?.pane` exists (`gateway.ts:2887`), causing `Lane.input` (`lane.ts:1336`) to call `observedRefusal` (`lane.ts:1414-1430`). `observedRefusal` queries `policy.control({ op: 'interrupt', origin })` (wrapped in `gateway.ts:1048` to allow `isHostOrigin`, else `defaultPolicy.control` at `packages/session/src/policy.ts:171-180` requiring an `'owner'` label) and falls back to `paneCreator()`. Because `system:listen` has `adapter: 'listen'` and `labels: ['system']`, `Lane.input` records `input.inputId` in `this.known` (`:1333`), emits `input.rejected (terminal_owner_only)`, and returns `'deferred'`. On the next 30 s `retryDeferred()` sweep, the same deterministic `inputId` hits `this.known.has(inputId)` (`:1332`), returns `{ ok: true, disposition: 'duplicate' }`, and `runDeliveryLoop` (`listen.ts:978`) marks the item `'delivered'`—**silently dropping the wake**. `via: "line"` (with echo consent) uses `deliverListenPaneLine` (`gateway.ts:8905-8921`) with `localOrigin`, which passes as owner when idle (defers when busy, capped at 4/hr). |
| **(c) Host-launched remote executor (headless and pane)** | Sits `'pending'` in `listen_items`; session is never woken. | **Remote headless (`via: "input"`):** when online, `deliverListenSystemInput` commits atomically; `Lane.pump` calls `RemoteHarness.open` (`harness/remote/src/session.ts:254-324`) and `dispatchDurably` (`lane.ts:2126-2140`) → `prepareTurn` + `startTurn`. On the executor, `HostRuntime.startTurn` (`packages/executor/src/bindings.ts:2169-2269`) rebuilds with `resume: b.nativeId` if not live. **Remote pane (`via: "input"`):** hits the exact same `observedRefusal` (`terminal_owner_only` → second-try `duplicate` drop) bug once `session.bound.observe` (`origin: 'pane'`) is logged. When `startTurn` does reach the executor (`bindings.ts:2192-2197`), `PaneSession.startTurn` (`packages/executor/src/pane/session.ts:539-572`) either types into the live pane or opens a new tab with `--resume <nativeId>`. |
| **(d) Observed hand-opened (local and remote)** | Sits `'pending'` in `listen_items`; nothing is typed into the terminal. | `isObservedSession` is `true` (`gateway.ts:9764-9767`). Both `via: "line"` and `via: "input"` require echo-proved consent bound to the current pane (`listen.ts:353-366, 607-618`; `OV-4`, `RF-17`). Without consent, `listen.add` returns `consent_required` and delivery returns `'deferred'`. With consent and online in a supported pane, `deliverListenPaneLine` (`gateway.ts:8905-8921`) types one framed ≤ 200-char line when idle (returns `'deferred'` while busy, capped at `linePerHour = 4`, logs `observe.typed`). Note: `deliverListenPaneLine` currently does not pass a deterministic `inputId` or `CommandHooks.decided`, so a crash between admission and `runDeliveryLoop`'s `markDelivered` (`listen.ts:978`) can double-type. If `observe.input === 'none'`, `observedRefusal` rejects `read_only`. |
| **(e) Session that has ended** | Timer still fires into `listen_items` (`pending`) silently; no owner notice is emitted. | `notice { code: 'session_ended' }` sets `endedAt` (`packages/kernel/src/session-index.ts:1435-1445`) and calls `listen.markTargetDead(target)` (`gateway.ts:1386-1387`), marking active listeners `'dead'`. Both `deliverListenSystemInput` (`gateway.ts:8857-8858`) and `deliverListenPaneLine` (`:8906`) return `'dead'` when `endedAt !== undefined` (or `run:` without an open lane), marking the listener `'dead'` while leaving `listen_items` `'pending'` and never telling the owner. *(Note: a normal process exit on a non-observed hosted session emits `notice { code: 'other' }`, not `session_ended` (`bindings.ts:2478-2525`), so `endedAt` stays unset and the next turn resumes via `nativeIdOf`.)* |
| **(f) Session whose machine is offline (remote executor away)** | Sits `'pending'` in `listen_items`; never enters `Lane`. | **Hosted remote (headless or pane):** `RemoteHarness.availability.state()` returns `'away'` (`harness/remote/src/session.ts:141-168`, `AWAY_EXPIRE_MS = 7 days`) for approved offline machines. Once admitted into `Lane.queue` (assuming `observedRefusal` does not reject pane), `Lane.pump()` (`lane.ts:2034-2040`) puts the batch back onto `this.queue` without calling `open`/`startTurn`, waits via `waitWhileAway(av)` (`lane.ts:2150-2189`), emits at most one `executor_away` notice after 10 s grace, preserves the queue across daemon restarts (`keepsQueue: true`, `RS-6`), and pumps on `ExecutorHost.becameLive` (`harness/remote/src/host.ts:418-427`). **Observed remote (`o.observe`):** `RemoteHarness.availability` is `undefined` (`session.ts:142`); if consented and delivered while offline, `deliverListenPaneLine` bypasses any away gate and enqueues `startTurn` into `module_executors_outbox` while holding `Lane.turn` open until reconnect. |

### 1.2 Schedules (`schedules` / `schedule_firing`) today (`SC-1`, `SC-2`, `SC-3`)

Schedules live in SQLite tables `schedules` and `schedule_firing` (`packages/session/src/schedule.ts:279-283`)
and are dispatched by `ScheduleDispatcher` (`:452-660`).

- **Firing shape (`action: 'turn'`, `:624-636`):**
  - `inputId`: `schedule:<id>:<scheduledAt>`
  - `origin`: `{ kind: 'system', principal: null, evidence: 'none', via: 'schedule:<id>', adapter: 'schedule' }`
  - `text`: `[schedule <id>] <text>` (plus `\nnote: <note>` when `note` is set)
  - `source`: `{ kind: 'timer' }`
  - `channelContext`: `{ schedule, scheduledAt, firedAt, missed?, createdBy, ...schedule.<k> }`
  - Emits a `'primary'` lane notice (`:651`) and calls `lane.command({ type: 'input', sessionKey, input, mode: 'queue' })` (`:652`).
- **Crash & restart (`SC-1`, `SC-2`):** `begin(id, scheduledAt)` writes a row to `schedule_firing` before delivery; `end()` / `fail()` removes it and advances `next_at` (or deletes a completed one-shot) inside `SAVEPOINT sc_end` (`:377-404`). On startup (`Gateway.start()` Step 10, `gateway.ts:1939`, after channels and modules start), `ScheduleDispatcher.start()` (`:480-503`) re-fires every `schedule_firing` row with the same `inputId` (deduplicated by `Lane.known` if `input.admitted` already committed) and handles due schedules past `LATE_MS` (60 s) per `missed: 'once' | 'skip'`. Transient errors retry with exponential backoff (`10 s` to `15 min`); `FinalFiringError` ends the firing and records `lastFailure` (preserving one-shots with `keep: true` under `SC-3`).
- **Busy / offline / ended / pane:**
  - *Busy:* queued via `mode: 'queue'`, survives restart (`RS-6`).
  - *Offline remote:* admitted into `Lane.queue`, held by `Lane.pump()`'s away gate up to 7 days, survives restart.
  - *Ended:* `ScheduleDispatcher` does not check `endedAt`; it calls `lanes(sessionKey)`, which reopens a lane and attempts resume (failing on `run:*` or `observe_gone`).
  - *Hosted pane (`origin: 'pane'`):* hits the same `observedRefusal` (`terminal_owner_only` on first try → `duplicate` silent drop on 10 s retry) bug as `system:listen`.
- **One-shot `{ at }` loophole:** `shortestMinutes({ at })` (`schedule.ts:246`) returns `Infinity` (bypassing `policy.scheduleMinMinutes`), and `ScheduleRegistry.end()` (`:389`) deletes completed one-shots (freeing `policy.scheduleLimit`), letting an agent chain 1-second `{ at }` schedules today.
- **Pause/resume:** not supported today on either schedules or timers.

---

## 2. The Rule to Build: Self-Wake Timer Delivery

### 2.1 Core rule

When a durable timer in `listen_timers` becomes due (`fire_at <= now` and `state === 'armed'`):

- If its target is a **hosted session** (local headless, local or remote pane with
  `observe.origin === 'pane'`, or remote headless), the kernel wakes that session automatically as
  one queued `system` input carrying the timer's note—**without requiring an active listener and
  without the session having to poll or ask again**.
- Existing timer authority is unchanged (`KernelListen.checkAccess`, `packages/kernel/src/listen.ts:725-734`):
  an agent in session-token mode may arm, list, cancel, and pause/resume (subject to §3.3) timers
  only for its own session; the owner, a host connection, or a caller allowed by
  `policy.control('interrupt')` may arm timers for a target session.
- **Shared sessions (`RF-16`):** `KernelListen.addTimer` refuses arming a timer targeting a shared
  conversation (`isSharedSession(target) === true`) with `code: 'shared_session'`. Delivery re-checks
  `isSharedSession(target)` in case the session later became shared; if so, the due timer settles as
  `'dropped'` (§2.3) and emits one owner notice instead of pushing into a shared room.
- **Hosted-pane `observedRefusal` fix:** In `Lane.observedRefusal` (`packages/session/src/lane.ts:1414-1430`),
  when `o.origin === 'pane'` and `o.input !== 'none'`, trusted kernel system inputs
  (`input.origin.kind === 'system'` with `adapter` in `'listen' | 'timer' | 'schedule' | 'host'`)
  MUST be allowed. A pane-hosted session is launched and owned by `agents-io` (as `isObservedSession`
  and `adoptRunningTurns` already treat it); only hand-opened observed sessions (`o.origin !== 'pane'`)
  remain restricted to `terminal_owner_only` / echo-proved consent.

### 2.2 Dedicated direct-timer delivery, state machine, and crash-safe exactly-once (`WN-3` + `RS-6`)

Timer delivery uses a **dedicated non-listener branch** in `ListenManager` (never overloading
`Listener` or `ListenChannelVia`) and two atomic SQLite commits on the shared `SqliteSessionLog.db`:

- **Target classification (`isHostedTarget` + defense-in-depth):**
  - Add `isHostedTarget?: (target: string) => boolean` to `ListenManagerOptions` (wired in `Gateway`
    to `this.knownListenTarget(target) && !this.isObservedSession(target)`).
  - `ListenManager` NEVER schedules direct timer delivery unless `isHostedTarget(target) === true`.
  - Defense-in-depth in `KernelListen`: if `onDeliverTimer` ever sees `info?.observed === true`,
    return `'deferred'` (never `{ settled: 'dropped' }`) so a pullable item for an observed
    terminal is never dropped; return `{ settled: 'dropped', reason: 'not_found' }` only when
    `!info`. Unconsented observed sessions (including after consent revocation) never enter the
    direct-timer path on any 30 s sweep.
- **Separation from generic `via: "input"` listener batching (crash-invariant `inputId`):**
  - On hosted targets (`isHostedTarget(target) === true`), `kind === 'timer'` items are **excluded**
    from generic `via: "input"` listener batching in `selectPushDelivery` (`i.kind !== 'timer'`) and
    ALWAYS flow through the dedicated single-item direct timer callback `onDeliverTimer` with
    deterministic `inputId = 'wake:timer:' + item.timerId`.
  - Because `wake:timer:<timerId>` depends solely on `timerId` and never on which listeners happen
    to be active, a listener being added, stopped, or expiring across a crash can NEVER change
    `inputId` or double-deliver.
  - On observed targets (`isHostedTarget(target) === false`), `kind === 'timer'` items remain
    eligible for an active echo-consented `line` (or observed `input`) listener, or sit `'pending'`
    in `listen_items` for pull (`listen.next`) if unconsented.
- **Dedicated callback & explicit settlement outcomes:**
  - Add `onDeliverTimer?: (item: ListenItem, timer: ListenTimer, markDelivered: () => number) => Promise<TimerDeliveryOutcome>`
    to `ListenManagerOptions`, where:
    ```ts
    export type TimerDeliveryOutcome =
      | 'delivered'
      | 'deferred'
      | { settled: 'dropped'; reason: string }
      | { paused: 'self_wake_limit' };
    ```
  - `ListenManager.runDeliveryLoop` remains serialized per `target` (`inFlight` Set) and handles
    direct timer items in its own branch without ever querying or updating `listeners`:
    - `'delivered'`: calls `markTimerDelivered(item.id, timer.id)` (marks `listen_items.state = 'delivered'`,
      `listen_timers.delivered_at = now` as an idempotent no-op if `decided` already ran, and closes
      the loop when `Lane.input` returned `duplicate` without invoking `decided`).
    - `{ settled: 'dropped', reason }`: inside one `SAVEPOINT`, marks `listen_items.state = 'dropped'`
      and records `listen_timers.delivery_error = reason`—never left `'pending'` to retry every 30 s.
    - `{ paused: 'self_wake_limit' }`: inside one `SAVEPOINT`, drops the pending item, sets the
      timer (and any remaining `armed` self-set timers for `target`) to
      `state = 'paused', pause_reason = 'self_wake_limit', paused_at = now`, and updates
      `listen_wake_streaks`.
    - `'deferred'`: leaves `'pending'` for retry on turn completion / executor reconnect / 30 s sweep.

**Timer states (`ListenTimer.state`):** `'armed' | 'paused' | 'fired' | 'cancelled'` (additive: only
`'paused'` is new). Additive optional columns on `listen_timers`: `paused_at`, `pause_reason`
(`'owner' | 'self_wake_limit'`), `delivered_at`, `delivery_error`.

**Two atomic SQLite commits:**

1. **Phase 1 (`fireDueTimers`, one `SAVEPOINT` per due timer):**
   - If `r.made_by === 'session:' + r.target`, check `streak.count >= maxConsecutiveSelfWakes` (§3.3).
     If already at cap, transition `r` (and all remaining `armed` self-set timers for `r.target`) to
     `state = 'paused', pause_reason = 'self_wake_limit', paused_at = now`, mark `paused_by_limit = 1, tripped_at = now`,
     and emit the single `WN-9` owner notice—do not insert a `listen_items` row.
   - Otherwise atomically run:
     - `UPDATE listen_timers SET state = 'fired', fired_at = ? WHERE id = ? AND state = 'armed'`
     - `INSERT INTO listen_items (..., kind = 'timer', expect = 'none', from_id = 'timer:' || id, summary = note, timer_id = id, client_id = 'timer:' || id, state = 'pending')`
   - **Protect `kind = 'timer'` from `pendingCap` eviction:** update BOTH `iOldestNotice`
     (`packages/session/src/listen.ts:416`) AND `iPendingNoticeCount` (`:414`) with
     `AND kind != 'timer'` so `enqueue()` counts droppable notices accurately and never evicts a
     pending timer item.

2. **Phase 2 (`onDeliverTimer`, serialized per target, atomic inside `Hub.batch`):**
   - **Re-check streak before calling `lane.command`:** because Phase 1 can fire multiple pre-armed
     timers synchronously before async Phase 2 finishes incrementing `streak.count`, `onDeliverTimer`
     MUST re-check `streak.count >= maxConsecutiveSelfWakes` for every self-set timer BEFORE calling
     `lane.command` (returning `{ paused: 'self_wake_limit' }` and emitting the single `WN-9` notice
     if the cap has been reached!).
   - Call `deliverSystemInput` with `inputId = 'wake:timer:' + item.timerId`,
     `origin = { kind: 'system', principal: { id: 'system:timer', labels: ['system'] }, evidence: 'device_only', via: 'timer:' + item.timerId, adapter: 'timer' }`,
     `source = { kind: 'timer' }`, and `mode: 'queue'`.
   - Inside `Hub.batch` (`SqliteSessionLog.transaction()`):
     1. `Lane.enqueue` appends `input.admitted` (with full `input` payload so `RS-6` restores it).
     2. `CommandHooks.decided` runs inside a nested `SAVEPOINT` on the same `db`:
        - Re-asserts `streak.count < maxConsecutiveSelfWakes` for self-set timers (throwing a typed
          `SelfWakeLimitError` on violation so `Hub.batch` / `admitting` rolls back `input.admitted`,
          and `onDeliverTimer` catches `SelfWakeLimitError` specifically to return
          `{ paused: 'self_wake_limit' }` rather than falling into `runDeliveryLoop`'s generic
          `'deferred'` catch).
        - Runs `UPDATE listen_items SET state = 'delivered', delivered_at = ? WHERE id = ? AND state = 'pending'`.
        - Runs `UPDATE listen_timers SET delivered_at = ? WHERE id = ?`.
        - If `madeBy === 'session:' + target`, increments `listen_wake_streaks.count` for `target`.
     3. SQLite `COMMIT` makes admission, delivery, and streak increment visible atomically.

**Crash-point proof (every `SIGKILL` point):**

| Crash / `SIGKILL` point | Durable state on disk after crash | Recovery on next `Gateway.start()` | Deliveries |
|---|---|---|---|
| **A.** Before Phase 1 commits | `listen_timers.state = 'armed'`, `fire_at <= now` | Step 10 (`gw.listen.start()`, after Step 6 `adoptRunningTurns` restores prior queued user inputs) calls `fireDueTimers()` → executes Phase 1 + Phase 2. | **1** |
| **B.** After Phase 1, before Phase 2 commits | `listen_timers.state = 'fired'`; `listen_items.state = 'pending'`; no `input.admitted` | Step 10 calls `retryDeferred()` → sees pending `kind = 'timer'` item on hosted target → executes Phase 2. | **1** |
| **C.** During Phase 2, before SQLite `COMMIT` | Transaction rolled back; `listen_items.state = 'pending'`; no `input.admitted` | Same as B: `retryDeferred()` executes Phase 2 cleanly. | **1** |
| **D.** After Phase 2 `COMMIT`, before `startTurn` or mid-turn | `listen_items.state = 'delivered'`; `input.admitted` (`wake:timer:<id>`) in `events` | Step 6 (`adoptRunningTurns`, `RS-6`) restores the queued input in FIFO order behind any queued user inputs and runs it once; Step 10 sees `listen_items.state = 'delivered'` and does nothing. | **1** |
| **E.** Hypothetical duplicate Phase 2 retry after commit | `input.admitted` already in `events` | `Lane.known` (hydrated from `events`) matches `wake:timer:<id>` and returns `{ ok: true, disposition: 'duplicate' }` **without** calling `CommandHooks.decided` (`lane.ts:1332`, `:229-230`); `deliverSystemInput` returns `'delivered'`, and `runDeliveryLoop` calls `markTimerDelivered(item.id, timer.id)` to mark `listen_items.state = 'delivered'` and `listen_timers.delivered_at = now`; no second turn starts. | **1** |

### 2.3 Behavior when the target cannot take input now

1. **Busy (running turn):**
   `deliverSystemInput` calls `lane.command({ type: 'input', ..., mode: 'queue' })`. `Lane.enqueue`
   appends `input.admitted { disposition: 'queued' }` atomically with `markDelivered` and pushes the
   wake onto `lane.queue`—it **never** steers or interrupts the active turn. If the host restarts
   mid-turn, `RS-6` restores the queued wake in FIFO order. When the active turn finishes,
   `Lane.endTurn` calls `pump()` (`lane.ts:2496`) and runs the wake turn once.

2. **Ended / closed / archived session (aligned with `adoptRunningTurns`):**
   Before opening a lane for a timer wake, `Gateway.canResumeForTimer(target)` classifies the target.
   To stay strictly aligned with `Gateway.adoptRunningTurns` (`packages/kernel/src/gateway.ts:5347-5353`,
   which rejects leftover queued inputs on any session with `endedAt !== undefined` as
   `session_ended`), `endedAt !== undefined` is ALWAYS treated as permanently ended:
   - **Resumable (auto-resume):** a hosted persistent session with `endedAt === undefined` (not
     `run:*`, not observed, not archived, not unknown, configured agent still exists, and if remote
     its machine is still `approved`) whose harness process exited or whose in-memory `Lane` was
     closed/evicted. *(A normal harness exit on a hosted session emits `notice { code: 'other' }`,
     not `session_ended` (`bindings.ts:2478-2525`), so `endedAt` stays unset.)*
     `laneAfterClose(target)` opens a fresh `Lane` and `Lane.ensureSession` resumes automatically:
     - `claude-code` (`caps.resume: true`): `--resume <nativeId>` (or reattach `aio-hold`).
     - `codex` (`caps.resume: true`): `thread/resume`.
     - `acp`: `session/load` when `caps.resume === true`, else new session with continuity notice.
     - `remote` headless: executor `rebuild()` with `resume: b.nativeId`.
     - `remote` / local pane (`origin: 'pane'`): `reopenPane` launches a new multiplexer tab with
       `--resume <nativeId>` on `startTurn`.
   - **Non-resumable (settle cleanly, notify owner once):**
     - any session with `endedAt !== undefined` (`session_ended`),
     - `run:*` task runs once closed/ended (`session_ended`),
     - archived sessions (`index.archivedAt(target) !== undefined`—a stale self-wake timer MUST NOT
       silently unarchive a session the owner archived, even though normal `input.admitted` would
       unarchive at `session-index.ts:1923-1928`),
     - sessions whose configured agent was removed (`agent_unavailable`),
     - sessions whose remote machine was revoked or deleted (`machine_revoked`),
     - sessions that became shared (`shared_session`, `RF-16`).
   - **Permanent `laneAfterClose` errors:** In `Gateway.deliverListenSystemInput`
     (`gateway.ts:8859-8864`), distinguish permanent `LaneUnavailableError` (`agent_unavailable`,
     `launch_conflict`, `not_found`) and return `{ settled: 'dropped', reason }` instead of
     `'deferred'`, preventing infinite 30 s retries if a race occurs after `canResumeForTimer`.
   - **Settlement for non-resumable targets:** return `{ settled: 'dropped', reason }` (marks
     `listen_items.state = 'dropped'` and `listen_timers.delivery_error = reason`) and write **one
     wait-free owner feed notice (`WN-9`)** via `waits.addOwnerNotice(eventId, block, target)` with
     deterministic `eventId = 'timer_undeliverable:' + timer.id`, code `'timer.undeliverable'`,
     naming the session key, timer id, note, and reason.

3. **Machine offline (remote executor away / disconnected):**
   - For an **approved, currently offline** remote machine (`!host.isLive(machineId)`),
     `canResumeForTimer(target)` returns resumable (unlike a `revoked` machine, which settles as
     non-resumable above).
   - `deliverSystemInput` opens/gets the `Lane` (lazy: `Gateway.lane()` does not dial the executor)
     and runs `lane.command({ ..., mode: 'queue' })`.
   - `input.admitted` and `listen_items.state = 'delivered'` commit atomically (`WN-3`), and the
     item enters `lane.queue`.
   - `Lane.pump()` (`lane.ts:2034-2040`) sees `RemoteHarness.availability.state() === 'away'`, puts
     the wake back at the head of `lane.queue` without calling `open`/`startTurn`, calls
     `waitWhileAway(av)` (emitting at most one `executor_away` notice after 10 s grace), persists
     the queued input across daemon restarts (`RemoteHarness.keepsQueue === true`, `RS-6`), and
     pumps it **once** when `ExecutorHost.becameLive` (`host.ts:418-427`) fires `'ready'` (or
     expires with `input.rejected: executor_away_expired` after 7 days).

4. **Observed hand-opened session (Decision 27 / `OV-4` / `RF-17`):**
   - **Hard rule:** `agents-io` NEVER types into a hand-opened terminal without active echo-proved
     consent from inside that exact pane (`listen_consents.state === 'granted' && evidence === 'echo'`
     matching `info.pane`).
   - When a timer comes due for an observed session (`isHostedTarget(target) === false`):
     - **With an active `line` or observed `input` listener AND valid echo-proved consent for the
       current pane AND `linePerHour` quota:** deliver via `deliverListenPaneLine` (one framed
       ≤ 200-char line `[aio timer] ...` when idle; deferred while busy; logged via `observe.typed`).
       **Two fixes in Part A for `deliverListenPaneLine`:**
       1. Check `isMachineLive(info.machine)` for remote observed sessions and return `'deferred'`
          while the machine is offline rather than pushing `startTurn` into
          `module_executors_outbox` with no away gate.
       2. Invoke `lane.command({ type: 'input', ... }, { decided })` directly (mirroring
          `deliverListenSystemInput`, since `Gateway.command` does not accept `CommandHooks`) with
          a deterministic `inputId` (`wake:pane:<itemId>` / `wake:timer:<timerId>`),
          `CommandHooks.decided` (committing `markDelivered` + streak increment atomically), and
          `channelContext: { channel: 'listen', listenPaneLine: true }` so consented pane wakes
          neither double-type across a crash nor reset the self-wake streak (§3.3).
     - **Without echo consent or without an active push listener:** leave the item `'pending'` in
       `listen_items` so the agent can pull it with `aio listen next` / `aio listen wait` (and see
       it in `aio timer list`), and **do not type anything into the terminal**.
   - **Owner feed policy (Decision 27 + Decision 40):** keep the owner feed **quiet by default**
     while the observed session is alive—pull-only delivery for an unconsented terminal is normal,
     intended behavior. Emit a single `WN-9` `timer.undeliverable` notice **only** if the observed
     session has permanently ended (`endedAt !== undefined` / `observe_gone`) while a timer comes
     due, settling the item `'dropped'`.

### 2.4 Timers vs. Schedules

Existing schedule semantics (`SC-1`, `SC-2`, `SC-3`) remain unchanged except for:
1. Additive `paused` / `pausedAt` / `pauseReason` support (§4.4) for the owner's unified view.
2. Narrow anti-bypass hardening for **agent-created** self-turn schedules (§3.2–§3.3) so an agent
   cannot bypass `policy.timerMinSeconds` or `policy.maxConsecutiveSelfWakes` via one-shot `{ at }`
   schedules. Owner, host, and peer schedules are untouched.

**How a due timer and a due schedule look alike to the session:**
- Both arrive as queued `origin.kind = 'system'` inputs (`mode: 'queue'`, never steering).
- Both survive crash/restart (`WN-3` / `SC-1` + `RS-6`), queue behind running turns, and wait
  through remote executor disconnects.
- Both use parallel, minimal framing:
  - Schedule (`action: 'turn'`): `[schedule <id>] <text>` (optional `\nnote: <note>`)
  - Direct self-wake timer: `[timer <id>] <note>` (optional `\nset by: <madeBy>` when set by
    someone other than the session itself; plus a one-line footer on the final allowed consecutive
    self-wake, §3.3).
  - `channelContext` on a direct timer wake:
    `{ channel: 'timer', timerId, firedAt, madeBy, ...(selfWake ? { selfWakeCount, selfWakeMax } : {}) }`.

**Where they intentionally differ:**

| Dimension | Follow-up Timer (`listen_timers`) | Schedule (`schedules`) |
|---|---|---|
| **Purpose** | One-shot follow-up ("check build in 10m") | Recurring (`cron`, `everyMinutes`), calendar `at`, outbound `message`, or `host` queue |
| **Delivery actions** | Target session wake only (never outbound channel `message` or `host`) | `'turn'`, `'message'` (with outbound route check), `'host'` |
| **Shortest delay (agent)** | `60 s` default (`policy.timerMinSeconds`) | `5 min` for recurring (`policy.scheduleMinMinutes`); `60 s` for agent one-shot `{ at }` (`policy.timerMinSeconds`) |
| **Per-session cap** | `16` armed+paused timers (`policy.timerLimit`) | `20` schedules (`policy.scheduleLimit`) |
| **Runaway streak cap** | `5` consecutive self-wakes (`policy.maxConsecutiveSelfWakes`) | Agent-created self-turn schedules share the same streak cap; owner/host/peer schedules exempt |
| **Observed terminals** | Pull-only in `listen_items` unless echo-consented (`OV-4`) | Not applicable to hand-opened observed sessions |

---

## 3. Runaway-Loop Limits and the Cost of a No-Op Wake

### 3.1 What a no-op wake costs

Every wake that finds nothing to do still executes a full harness turn: hydrating conversation
history (tens of thousands to >100k cached input tokens—or full uncached prefill if the prompt cache
expired while idle), running one or more shell/status tool calls, and generating output tokens. Even
with warm prompt caching, a single empty check typically costs several cents to tens of cents; with
a cold cache on a long session it costs considerably more. An unattended 1-minute polling loop can
easily burn dollars per hour doing nothing. The bounds below stop accidental polling loops hard
before they run up a bill.

### 3.2 Concrete defaults and config

All limits live under `policy` in `packages/kernel/src/config.ts` (alongside `scheduleLimit` and
`scheduleMinMinutes`) and mirror into `LISTEN_LIMITS` (`packages/protocol/src/reach.ts`) /
`ListenManagerOptions.limits` so unit tests can override them (e.g. `minTimerDelayMs: 0`).

| Setting | Default | Scope & Enforcement | Error on violation |
|---|---|---|---|
| `policy.timerLimit` (`LISTEN_LIMITS.maxTimersPerTarget`) | **`16`** (refined from 32) | Max simultaneous `armed` + `paused` timers per target session (`tArmedCount` counts `state IN ('armed', 'paused')`). Deduplication on `(target, madeBy, clientId)` runs **before** checking the cap. | `code: 'limit'`, message naming current count and cap (`16`). |
| `policy.timerMinSeconds` (`LISTEN_LIMITS.minTimerDelayMs`) | **`60`** (`60_000 ms`) | Enforced on **agent-set** timers AND **agent-set one-shot `{ at }` schedules** (`putSchedule` / `handleSessionRpc`). Owner and host callers may set shorter delays (including immediate `0 ms` timers; `ListenTimerAddFields.delayMs` schema `minimum` is lowered from `100` to `0`). | `code: 'bad_request'`, `detail: { minDelayMs }`, message: `"timer delay must be at least 60s (got <N>s); wait longer before checking again"`. |
| `LISTEN_LIMITS.maxTimerDelayMs` | **`7 days`** (unchanged) | Maximum horizon from `now` for any timer. | `code: 'bad_request'`. |
| `policy.maxConsecutiveSelfWakes` (`LISTEN_LIMITS.maxConsecutiveSelfWakes`) | **`5`** | Max consecutive self-wakes (self-set timers or agent-created self-turn schedules) delivered to `target` with no intervening human or external-channel event. | `code: 'self_wake_limit'` (non-retryable, CLI exit `65`), actionable message telling the agent to stop re-arming and wait for a person or outside event. |

### 3.3 Consecutive self-wake streak accounting (durable in SQLite)

Store the counter in a dedicated table on the shared SQLite DB so daemon restarts never reset an
infinite loop:

```sql
CREATE TABLE IF NOT EXISTS listen_wake_streaks (
  target          TEXT PRIMARY KEY,
  count           INTEGER NOT NULL DEFAULT 0,
  last_wake_at    INTEGER NOT NULL DEFAULT 0,
  tripped_at      INTEGER,
  paused_by_limit INTEGER NOT NULL DEFAULT 0
);
```

- **What increments `count`:**
  1. Delivery of a timer where `madeBy === 'session:' + target` (inside the same Phase 2 SQLite
     transaction as `input.admitted` + `markDelivered`, or inside `deliverListenPaneLine`'s atomic
     `decided` transaction).
  2. Delivery of an agent-created self-turn schedule (`action === 'turn' && createdBy === 'session:' + target`).
- **What resets `count = 0, tripped_at = NULL, paused_by_limit = 0`:**
  1. Any `input.admitted` event on `target` where `isPersonHere(input)` (`packages/session/src/loop-guard.ts:194-196`:
     `origin.kind === 'human' && origin.principal !== null`) **AND** `!input.channelContext?.listenPaneLine`
     (so echo-consented pane-line wakes submitted with `localOrigin` NEVER reset their own streak).
  2. Any admitted **external** event from outside the agent network: webhook / external channel
     watch trigger, or a timer/schedule created by the owner or host (`madeBy`/`createdBy` not
     starting with `'session:'`).
  3. An owner or host explicitly calling `timer.resume` or `schedule.resume` on a paused item of
     `target`.
- **What does NOT reset `count`:**
  - Daemon restart (durable in SQLite),
  - The session's own turns or tool calls,
  - Self-set timers or agent-created self-turn schedules,
  - **Agent-to-agent `session.tell` / `session.ask` (`origin.kind === 'agent' | 'peer'` or `inbox_wake` from another session)**—preventing two autonomous sessions A and B from ping-ponging every few minutes to reset each other's streak indefinitely.
- **Three-point enforcement:**
  1. **Warning on the final allowed wake (`count === maxConsecutiveSelfWakes`):** append a one-line
     footer to the delivered wake text:
     `[self-wake 5/5: further self-wakes are blocked until a person or outside event arrives]`
     so a cooperating model stops re-arming cleanly.
  2. **Refusal at arm time:** if `streak.count >= maxConsecutiveSelfWakes` when an agent calls
     `listen.timer.add`, `timer_set`, or `schedule.put` (`action === 'turn'`, both one-shot `{ at }`
     and recurring self-turn schedules), refuse immediately with `code: 'self_wake_limit'`.
  3. **Circuit-breaker at both Phase 1 (`fireDueTimers`) AND Phase 2 (`onDeliverTimer`, serialized
     per target) and in `ScheduleDispatcher`:** even if an agent pre-armed 16 timers for the same
     `fireAt` (or multiple timers came due during downtime), Phase 2 re-checks
     `streak.count >= maxConsecutiveSelfWakes` before admitting each item and re-asserts inside the
     atomic transaction. Any excess due self-set timer is settled (`listen_items.state = 'dropped'`,
     `listen_timers.state = 'paused'`, `pause_reason = 'self_wake_limit'`, `paused_at = now`), all
     remaining `armed` self-set timers (and agent self-turn schedules) for `target` are paused with
     `pause_reason = 'self_wake_limit'`, `paused_by_limit = 1, tripped_at = now` is recorded, and
     **one wait-free owner feed notice (`WN-9`)** is emitted with
     `eventId = 'self_wake_limit:' + target + ':' + trippedAt`, code `'timer.self_wake_limit'`,
     reporting the session key, streak count, paused item count, and `aio timers resume <id>` /
     `aio timers cancel <id>`.
  4. **Agent cannot bypass its own circuit-breaker:** an agent calling `listen.timer.resume` on a
     timer with `pauseReason === 'self_wake_limit'` is refused with `code: 'forbidden'` (only the
     owner or host may resume a limit-paused timer or schedule, which also resets the streak).

---

## 4. The Agent's Handle and Owner / Display View

### 4.1 Primary CLI for agents (`aio timer`) and owner overview (`aio timers`)

**Primary agent command: `aio timer`** (keeping `aio listen timer ...` as a 100% compatible alias).

```text
# Inside a session (AIO_SESSION_PASS / session-token mode, local OR remote executor):
# No session key needed — automatically targets caller's own session.
aio timer set <delay|at> <note…> [--at <iso>] [--id <clientId>] [--json]
aio timer list [--all] [--json]
aio timer cancel <id> [--json]
aio timer pause <id> [--json]
aio timer resume <id> [--json]

# Owner / authorized cross-session usage (local owner socket):
aio timer set --target <session> <delay|at> <note…> [--id <clientId>] [--json]
aio timer list [--target <session>] [--all] [--json]
aio timer pause <id> [--json]
aio timer resume <id> [--json]
aio timer cancel <id> [--json]
```

Notes:
- `add` is accepted as an alias for `set`; `ls` for `list`; `rm` for `cancel`.
- Positional `<delay|at>`: parsed as duration (`90s`, `15m`, `2h`, `1d`) if it matches duration
  syntax, or as ISO-8601 timestamp if it parses as a date (or explicit `--at <iso>`).
- In session-token mode, `aio timer set 10m "check CI"` omits `target` on the wire (`LocalClient.listenTimerAdd`
  accepts `target?: string`); `Gateway.handleSessionRpc` fills `target = S` directly (zero extra
  `caller.whoami` round-trip).
- Exit codes follow existing CLI conventions (`packages/daemon/src/cli.ts:3055-3081` and
  `packages/executor/src/reach-cli.ts:53-86`): `0` success, `65` for `bad_request` /
  `self_wake_limit` / `expired` / `ambiguous`, `75` for `limit` / retryable, `77` for `forbidden` /
  `shared_session` / `unauthorized`.

**Owner overview command: `aio timers`**

```text
aio timers [--session <key>] [--all] [--json]
aio timers pause <id> [--kind timer|schedule] [--json]
aio timers resume <id> [--kind timer|schedule] [--json]
aio timers cancel <id> [--kind timer|schedule] [--json]   # alias: remove / rm
```

- `aio timers` connects via `hostClient(a)` (matching `aio schedule` at
  `packages/daemon/src/cli.ts:3909`) and sends host-protocol frames (`timers.list`, `timer.*`,
  `schedule.*`).
- `aio timers` prints every armed/paused follow-up timer AND every active/paused schedule across
  every session in one table (sorted by next due timestamp ascending, paused rows after active):
  `KIND  ID  TARGET  STATE  DUE  BY  TEXT` (appending `pauseReason` / `lastFailure` when present).
- **ID collision tie-breaking:** Because schedule IDs are user-chosen (`packages/session/src/schedule.ts:222`)
  and could collide with a timer ID (`lt_...`), when `--kind` is omitted `aio timers pause|resume|cancel <id>`
  looks up `<id>` in both lists: if found in exactly one, operates on it; if found in neither,
  returns `not_found`; if found in **both**, refuses with `code: 'ambiguous'` (exit `65`, message
  naming `--kind timer|schedule`).

### 4.2 Host MCP tools (`tools.timers`)

Where a host MCP endpoint is configured (`packages/host-mcp/`), add a built-in tool module
`tools.timers` (`packages/daemon/src/tool-modules.ts`, `needs: ['kernel:timers']`,
`defaultEnabled: true`, registered in `builtinModules` in `packages/daemon/src/bundle.ts`),
mirroring `tools.schedules` (and adding `'timers'` to `KERNEL_CAPABILITIES` in
`packages/kernel/src/modules.ts:226-230`):

- **Tool group `TOOL_GROUPS.timers` (`packages/host-mcp/src/defs.ts`):**
  - **`timer_set`** — `{ in?: string, delay_ms?: number, at?: string | number, note: string, id?: string }`
    (requires one of `in`, `delay_ms`, or `at`; `id` maps to `clientId`). Always targets the caller's
    own session.
  - **`timer_list`** (`readOnly: true`) — `{ include_ended?: boolean }`.
  - **`timer_cancel`** — `{ id: string }`.
- **Intentional CLI/protocol vs. MCP return shapes:**

| Operation | Wire / CLI `--json` shape | Host MCP tool result shape |
|---|---|---|
| Set / add | `ListenTimer` (`listen.timer.add`) | `{ ...ListenTimer, fireAtIso: string }` (`timer_set`) |
| List | `ListenTimer[]` (`listen.timer.list`, preserves backward compatibility) | `{ timers: ListenTimer[], streak: { count: number, max: number } }` (`timer_list`) |
| Cancel | `ListenTimer` (`listen.timer.cancel`) | `ListenTimer` (`timer_cancel`) |
| Pause / resume | `ListenTimer` (`listen.timer.{pause,resume}`) | Intentionally omitted from Host MCP (pause/resume is primarily an owner/CLI control; agents use `timer_cancel` or CLI `aio timer pause|resume`) |

- **`get_channel_context` `abilities` (`packages/host-mcp/src/tools.ts:567-571`):**
  add `timers: this.offers('timer_list') ? { mine, max } : null` alongside `schedules` and `watches`,
  populated via `Gateway.kept(sessionKey)` (`packages/kernel/src/gateway.ts:4467-4470`).
- **Single enforcement path:** every MCP tool calls the exact same `Gateway` / `KernelListen`
  methods (`addTimer`, `listTimers`, `cancelTimer`) with `agentOrigin(sessionKey, agent)`, so limits,
  `RF-16`, `self_wake_limit`, and error messages are identical to `aio timer` and `agent.rpc`.

### 4.3 Remote executor (`agent.rpc`)

Executor-only machines continue to work without any host MCP endpoint (`HX-2` preserved):
- `ReachServer` (`packages/executor/src/reach-server.ts:250-312`) and `Dialer.callRpc`
  (`packages/executor/src/link.ts:129-151`) already forward arbitrary `op` strings over `reach.sock`
  → executor WebSocket → `Gateway.handleSessionRpc`.
- Add `'timer'` to `REACH_CLI_COMMANDS` and implement the `timer` (`set|add`, `list|ls`,
  `cancel|rm`, `pause`, `resume`) subcommand in `packages/executor/src/reach-cli.ts`, calling
  `listen.timer.add`, `listen.timer.list`, `listen.timer.cancel`, `listen.timer.pause`, and
  `listen.timer.resume`, and map `'self_wake_limit'`, `'expired'`, `'ambiguous'` to exit `65` in
  `mapCodeToExit` (`reach-cli.ts:53-86`).
- Add `listen.timer.pause` and `listen.timer.resume` to the `Gateway.handleSessionRpc` allowlist
  (`packages/kernel/src/gateway.ts:8632-8647`), enforcing `cur.target === S && cur.madeBy === 'session:' + S`
  and refusing agent resume of `pauseReason === 'self_wake_limit'`.

### 4.4 Additive protocol schemas, disjoint frame routing, and pause/resume semantics

Add feature flag **`'timers.wake'`** to `FEATURES` (`packages/kernel/src/host.ts:987-1059`).

**Extended records:**

```ts
// packages/protocol/src/reach.ts (additive fields on ListenTimer; delayMs minimum lowered 100 -> 0)
export const ListenTimerState = Type.Union([
  Type.Literal('armed'),
  Type.Literal('paused'),
  Type.Literal('fired'),
  Type.Literal('cancelled'),
]);
export const TimerPauseReason = Type.Union([
  Type.Literal('owner'),
  Type.Literal('self_wake_limit'),
]);
// Added optional fields on ListenTimer:
//   pausedAt?: number
//   pauseReason?: TimerPauseReason
//   deliveredAt?: number
//   deliveryError?: string

// packages/protocol/src/host.ts (additive fields on ScheduleView)
//   paused?: boolean
//   pausedAt?: number
//   pauseReason?: TimerPauseReason
```

**Disjoint frame routing (`LocalServer` checks `HOST_TYPES` before `parseClientFrame`, `local-server.ts:477, 485`):**

Every frame belongs to **strictly one** frame set—zero overlap between `HOST_REQUEST_FRAME_TYPES`
and `CLIENT_FRAME_TYPES`:

| Frame type | Exclusive frame set | Dispatch path | Request fields | Result shape |
|---|---|---|---|---|
| `listen.timer.pause` | `CLIENT_FRAME_TYPES` (+ `handleSessionRpc`) | `LocalServer` → `listenFrames` / `handleSessionRpc` | `{ timerId: string }` | `ListenTimer` |
| `listen.timer.resume` | `CLIENT_FRAME_TYPES` (+ `handleSessionRpc`) | `LocalServer` → `listenFrames` / `handleSessionRpc` | `{ timerId: string }` | `ListenTimer` |
| `timers.list` | `HOST_REQUEST_FRAME_TYPES` | `HostService.handle` (requires `host.hello`; used by host apps & `aio timers` via `hostClient`) | `{ sessionKey?: string, includeEnded?: boolean }` | `{ timers: ListenTimer[], schedules: ScheduleView[] }` |
| `timer.pause` | `HOST_REQUEST_FRAME_TYPES` | `HostService.handle` | `{ timerId: string }` | `{ timer: ListenTimer }` |
| `timer.resume` | `HOST_REQUEST_FRAME_TYPES` | `HostService.handle` | `{ timerId: string }` | `{ timer: ListenTimer }` |
| `timer.cancel` | `HOST_REQUEST_FRAME_TYPES` | `HostService.handle` | `{ timerId: string }` | `{ timer: ListenTimer }` |
| `schedule.pause` | `HOST_REQUEST_FRAME_TYPES` | `HostService.handle` | `{ scheduleId: string }` | `{ schedule: ScheduleView }` |
| `schedule.resume` | `HOST_REQUEST_FRAME_TYPES` | `HostService.handle` | `{ scheduleId: string }` | `{ schedule: ScheduleView }` |

*(All six new host frames remain excluded from `BACKEND_FRAMES` and `READ_FRAMES` in
`packages/kernel/src/host.ts:1079-1110`, preserving `PB-1` and `PB-7`.)*

**Complete pause/resume semantics:**

- **Timers (`packages/session/src/listen.ts`):**
  - `tArmedCount` (`:433`) counts `state IN ('armed', 'paused')`.
  - `tCancel` (`:437`) and `cancelTimer` (`:1057`) accept `state IN ('armed', 'paused')` so paused
    timers can always be cancelled.
  - `listTimers` (`:1051`) includes `'armed'` and `'paused'` when `includeEnded !== true`.
  - `pauseTimer(id, reason)`: transitions `'armed' → 'paused'`, sets `paused_at = now`,
    `pause_reason = reason`, and calls `scheduleNextTimer()`.
  - `resumeTimer(id, { resetStreak })`: inside one `SAVEPOINT`, transitions `'paused' → 'armed'`,
    clears `paused_at = NULL, pause_reason = NULL`, and (when `resetStreak === true`, i.e. owner/host)
    resets `listen_wake_streaks` for `cur.target`. If `cur.fireAt <= now` (e.g. a timer that was
    auto-paused at fire time by `self_wake_limit` or stayed paused past its due time), calls
    `fireDueTimers()` immediately so resuming delivers it once right away; otherwise calls
    `scheduleNextTimer()`.
- **Schedules (`packages/session/src/schedule.ts`):**
  - `ScheduleRegistry.pause(id, reason?)`: inside one `SAVEPOINT`, sets
    `paused: true, pausedAt: now, pauseReason` in `def` and runs
    `DELETE FROM schedule_firing WHERE id = ?` (clearing any crash-recovery or retry marker so a
    paused schedule cannot fire after restart or on a pending retry). `ScheduleDispatcher.pause(id)`
    clears `this.retries.delete(id)` and `this.kept.delete(id)` and calls `arm()`.
  - `due()` (`:349`) and `nearest()` (`:343`) exclude paused schedules, AND `ScheduleDispatcher.start()`
    (`:485-496`), `tick()` (`:527-540`), and `fireOnce()` (`:590-615`) all guard `if (s.paused) return`
    as defense-in-depth.
  - `ScheduleRegistry.resume(id)`: computes `next = this.upcoming(s, now)`.
    - If `next !== null` (recurring schedule or future `{ at }` before `until`): clears `paused`,
      `pausedAt`, `pauseReason`, sets `next_at = next`, and re-arms `ScheduleDispatcher` (never
      firing stale missed occurrences from while paused).
    - If `next === null` (a one-shot `{ at }` whose time already passed while paused, or a recurring
      schedule past `until`): **refuses** with `ScheduleError('expired', ...)` (`code: 'expired'`),
      leaving the row paused so the owner sees why it could not be re-armed and can remove or
      replace it—never silently deleting it, leaving a dead `next_at = NULL` row, or firing a stale
      one-shot unexpectedly.

### 4.5 One sentence for a harness's instructions (no new skill)

> To follow up later, set a one-shot timer (`aio timer set <delay> "<note>"` or `timer_set`) with a realistic delay (at least 60s), cancel timers you no longer need (`aio timer cancel <id>` / `timer_cancel`), and stop re-arming when nothing is pending.

---

## 5. Implementation Plan (Contract PR + Parallel Parts A & B)

### Stage 0.5 — Shared Contract PR (small, fast prerequisite)

Lands the shared type/interface boundary so Parts A and B compile and test independently with zero
merge conflicts in `packages/protocol/` or `packages/kernel/src/gateway.ts`:
- `packages/protocol/src/{reach,host,client,module}.ts` + regenerated `packages/protocol/schema/*.json`
  (additive `ListenTimer` / `ScheduleView` fields, `delayMs` `minimum: 0`, new disjoint host/client
  frames, `KernelTimers` interface).
- `packages/kernel/src/gateway.ts` interface touchpoints declared cleanly:
  - `HostServiceDeps` callbacks for `timers.list`, `timer.{pause,resume,cancel}`, `schedule.{pause,resume}`,
  - `LocalHost` interface (`listenFrames` adding `pauseTimer`/`resumeTimer`),
  - `KernelBackend.timers` interface in `Gateway.kernelBackend()` (`gateway.ts:1584-1750`),
  - `Gateway.kept(sessionKey)` (`gateway.ts:4467-4470`) returning `{ watches, schedules, timers }`.

### Part A — Core Self-Wake Delivery, Crash Safety, Resumption, Limits & Schedule Pause

**Owned files:**
- `packages/session/src/listen.ts` — SQLite additive migrations (`paused_at`, `pause_reason`, `delivery_error` on `listen_timers`; `listen_wake_streaks` table); `tArmedCount`/`tCancel`/`listTimers` including `'paused'`; `iOldestNotice` and `iPendingNoticeCount` excluding `kind = 'timer'`; `pauseTimer`/`resumeTimer`; `isHostedTarget` predicate + dedicated `onDeliverTimer` non-listener branch excluding `kind = 'timer'` from generic `via: "input"` batching on hosted targets; `minTimerDelayMs` + `maxConsecutiveSelfWakes` enforcement in both Phase 1 and Phase 2; atomic streak increment.
- `packages/session/src/lane.ts` — allow trusted kernel `system` origins (`listen`, `timer`, `schedule`, `host`) through `observedRefusal` when `o.origin === 'pane'` and `o.input !== 'none'`.
- `packages/session/src/schedule.ts` — `paused` / `pausedAt` / `pauseReason`, `pause(id)` (clearing `schedule_firing`, `retries`, `kept`), `resume(id)` (refusing `expired` when `upcoming === null`), `if (s.paused) return` guards in `start()`, `tick()`, `fireOnce()`.
- `packages/kernel/src/listen.ts` — `onDeliverTimer` direct self-wake handler (`[timer <id>] <note>`, `wake:timer:<id>`); defense-in-depth observed refusal; `canResumeForTimer` / `isMachineLive` deps; `RF-16` refusal at `addTimer`; `WN-9` notices (`timer.undeliverable`, `timer.self_wake_limit`); `pauseTimer` / `resumeTimer` (owner-only override for `self_wake_limit`); streak reset method.
- `packages/kernel/src/gateway.ts` — implement the Part A backend methods: `isHostedTarget`, `canResumeForTimer` (aligned with `adoptRunningTurns` on `endedAt`), `isMachineLive`, `onExternalInput` streak reset (`isPersonHere(input) && !channelContext?.listenPaneLine`, never resetting on agent-to-agent tells/asks), `deliverListenSystemInput` permanent `LaneUnavailableError` settlement + timer framing, `deliverListenPaneLine` offline deferral + deterministic `inputId` + `decided` + `listenPaneLine: true` tag, agent `{ at }` schedule minimum delay & shared streak accounting in `putSchedule`/`ScheduleDispatcher`, `pauseSchedule`/`resumeSchedule`, `listAllTimersAndSchedules`, `handleSessionRpc` cases for `listen.timer.{pause,resume}`, and `kept()` timer count.
- `packages/kernel/src/config.ts` — `policy.timerLimit` (default 16), `policy.timerMinSeconds` (default 60), `policy.maxConsecutiveSelfWakes` (default 5).
- **Existing tests to update & new tests:**
  - Update `packages/daemon/test/listen-tell.test.ts:286-304` (previously asserted `s:later` hosted headless session left timer in `listen_items` for `listenNext` after restart): split into (a) unconsented observed session keeps timer pullable via `listenNext` across restart, and (b) hosted `s:later` auto-wakes on restart without a listener.
  - Unit tests in `packages/session/test/listen.test.ts`, `packages/session/test/schedule.test.ts`, `packages/session/test/observed-admission.local.test.ts`.
  - End-to-end tests in `packages/daemon/test/self-wake.e2e.test.ts` covering:
    1. Self-wake without any active listener on local headless, hosted pane (`origin: 'pane'`), and remote headless (plus schedule firing on hosted pane).
    2. `SIGKILL` at Crash Points A, B, C, D, and duplicate retry E (`WN-3` + `RS-6` exactly-once), including listener expiry across a crash.
    3. Busy target queues wake behind running turn (never steers) and runs once on completion.
    4. Resumable exited hosted session resumes automatically; non-resumable (`endedAt` set, `run:*`, archived, revoked machine, removed agent, ended observed, `RF-16` shared) settles `'dropped'` and emits one `WN-9` owner notice.
    5. Offline remote executor holds wake in `Lane`'s away gate across restart and delivers once on reconnect.
    6. Observed hand-opened session: never types without echo consent (stays pending in `listen_items`, quiet owner feed); delivers single framed line with echo consent without resetting streak; defers while offline.
    7. Runaway-loop bounds: `minTimerDelayMs` enforced for agent timers AND agent one-shot `{ at }` schedules (bypassed by owner), `maxTimersPerTarget = 16` counting `armed + paused`, `maxConsecutiveSelfWakes = 5` enforced against pre-armed simultaneous batches AND agent `{ at }` schedules, survives restart, does not reset on agent-to-agent `tell`/`ask`, pauses remaining self-set timers, emits one `WN-9` owner notice, cannot be resumed by agent, resets on human/external input or owner resume.
    8. Schedule pause/resume (pausing retrying/crashed schedule stops firing; resuming expired one-shot returns `expired`).

### Part B — Agent CLI, Owner Overview CLI, Executor Reach CLI, Host MCP Tools & Plugin Surface

**Owned files:**
- `packages/kernel/src/host.ts` — add `'timers.wake'` to `FEATURES`; dispatch `timers.list`, `timer.pause`, `timer.resume`, `timer.cancel`, `schedule.pause`, `schedule.resume` in `HostService.handle` (keeping them out of `BACKEND_FRAMES`/`READ_FRAMES`).
- `packages/kernel/src/local-server.ts` — dispatch `listen.timer.pause` and `listen.timer.resume` to `listenFrames`.
- `packages/kernel/src/client.ts` — allow `target?: string` in `LocalClient.listenTimerAdd`; add `listenTimerPause`, `listenTimerResume`, `timersList`, `timerPause`, `timerResume`, `timerCancel`, `schedulePause`, `scheduleResume`.
- `packages/kernel/src/modules.ts` — add `'timers'` to `KERNEL_CAPABILITIES` (`:226-230`); expose `KernelContext.timers` with `ID-10` `moduleOriginRefusal` gating on owner methods and `code: 'ambiguous'` tie-breaking when `kind` is omitted.
- `packages/host-mcp/src/defs.ts`, `packages/host-mcp/src/tools.ts`, `packages/host-mcp/src/server.ts` — `TOOL_GROUPS.timers` (`timer_set`, `timer_list`, `timer_cancel`), handlers, `abilities.timers` in `get_channel_context`.
- `packages/daemon/src/tool-modules.ts`, `packages/daemon/src/bundle.ts` — built-in `timerToolsModule` (`id: 'tools.timers'`, `needs: ['kernel:timers']`, `defaultEnabled: true`).
- `packages/daemon/src/cli.ts` — `aio timer set|add|list|ls|cancel|rm|pause|resume`, `aio timers [list|pause|resume|cancel]` (via `hostClient(a)` with `--kind` / `ambiguous` handling), keeping `aio listen timer ...` as alias; map `'self_wake_limit'`, `'expired'`, `'ambiguous'` to exit `65` in `listenErrorExit`.
- `packages/executor/src/reach-cli.ts` — add `'timer'` to `REACH_CLI_COMMANDS`, implement `aio timer ...` over `reach.sock` → `agent.rpc`, and map `'self_wake_limit'`, `'expired'`, `'ambiguous'` to exit `65` in `mapCodeToExit`.
- **Existing tests to update & new tests:**
  - Update `packages/executor/test/remote-reach.e2e.test.ts:510-516` (`listen timer add s:alpha 30s` under session token `alphaEnv` → `60s`, plus add test asserting `30s` returns exit `65` `bad_request` for agent callers).
  - New tests for `aio timer`, `aio timers`, `aio listen timer` alias, `ambiguous` ID collision, executor `reach-cli` e2e over `reach.sock`, `host-mcp` `timer_*` tools + `abilities.timers`, `HostService` frames (`PB-1`/`PB-7` backend refusal), and `ID-10` `KernelContext.timers` gating.

---

## 6. Host Application and Display Plugin Relay Contract

This section defines the public interface for any host application, display plugin, or channel
plugin that shows and controls timers and schedules on the owner's behalf.

### 6.1 Capability discovery

Check `FEATURES` from `host.hello` or `client.features` for **`'timers.wake'`**. When present:
- Follow-up timers automatically wake hosted sessions without requiring `listen.add`.
- Unified listing and pause/resume frames below are available.

### 6.2 Host-protocol frames (for host applications)

Authenticated over a host connection (`host.hello`; excluded from `BACKEND_FRAMES`/`READ_FRAMES`
per `PB-1`/`PB-7`):

- **`timers.list`** `{ sessionKey?: string, includeEnded?: boolean }` →
  `{ timers: ListenTimer[], schedules: ScheduleView[] }`
  Returns all armed/paused follow-up timers and all active/paused schedules (filtered to
  `sessionKey` when given; include `fired`/`cancelled` timers when `includeEnded: true`).
- **`timer.pause`** `{ timerId: string }` → `{ timer: ListenTimer }`
- **`timer.resume`** `{ timerId: string }` → `{ timer: ListenTimer }`
  Resumes a paused timer (including one with `pauseReason: 'self_wake_limit'`), resets the target
  session's consecutive self-wake streak, and fires immediately if `fireAt <= now`.
- **`timer.cancel`** `{ timerId: string }` → `{ timer: ListenTimer }`
  Cancels an `'armed'` or `'paused'` timer.
- **`schedule.pause`** `{ scheduleId: string }` → `{ schedule: ScheduleView }`
- **`schedule.resume`** `{ scheduleId: string }` → `{ schedule: ScheduleView }`
  Resumes a paused schedule (returning `code: 'expired'` if a one-shot `{ at }` or `until` already
  passed while paused). Alongside existing `schedule.put`, `schedule.remove`, and `schedule.list`.

### 6.3 `KernelContext.timers` (for display and channel plugins)

Exposed to modules declaring `needs: ['kernel:timers']` in `packages/protocol/src/module.ts` and
implemented in `packages/kernel/src/modules.ts`:

```ts
export interface KernelTimers {
  // Agent-scoped (used by built-in tool modules such as tools.timers):
  add(sessionKey: string, draft: { delayMs?: number; fireAt?: number; note: string; clientId?: string }): Promise<ListenTimer>;
  list(sessionKey: string, opts?: { includeEnded?: boolean }): { timers: ListenTimer[]; streak: { count: number; max: number } };
  cancel(sessionKey: string, timerId: string): Promise<ListenTimer>;

  // Owner-scoped (strictly gated by ID-10 `moduleOriginRefusal` + `origin.kind === 'human'`):
  // When `kind` is omitted and `id` matches both a timer and a schedule, rejects with `code: 'ambiguous'`.
  listAll(origin: Origin, filter?: { sessionKey?: string; includeEnded?: boolean }): { timers: ListenTimer[]; schedules: ScheduleView[] };
  pause(origin: Origin, id: string, kind?: 'timer' | 'schedule'): Promise<{ kind: 'timer'; timer: ListenTimer } | { kind: 'schedule'; schedule: ScheduleView }>;
  resume(origin: Origin, id: string, kind?: 'timer' | 'schedule'): Promise<{ kind: 'timer'; timer: ListenTimer } | { kind: 'schedule'; schedule: ScheduleView }>;
  cancelAs(origin: Origin, id: string, kind?: 'timer' | 'schedule'): Promise<{ kind: 'timer'; timer: ListenTimer } | { kind: 'schedule'; scheduleId: string; removed: boolean }>;
}
```

Every owner-scoped method runs `moduleOriginRefusal` (`ID-10`) and requires `origin.kind === 'human'`
with a verified owner principal, matching `KernelContext.notices` and `KernelContext.waits`.

### 6.4 Owner feed notices (`WN-9`) to relay

No new host event frame is required. Both exception conditions emit standard wait-free owner feed
rows (`WN-9`) delivered through existing `notices.read` / `KernelContext.notices.onChange` /
`FeedDeliverer`:

| Notice `code` | Deterministic `eventId` | When emitted | Suggested UI / relay action |
|---|---|---|---|
| `timer.undeliverable` | `timer_undeliverable:<timerId>` | A due timer's target cannot be resumed (`session_ended`, `session_archived`, `machine_revoked`, `agent_unavailable`, `shared_session`), a non-owner wake mismatches a stronger fixed open profile (`profile_mismatch`), or the admitted wake turn fails to start (`start_failed` / `input.rejected`). | Show one-line status with session key, timer note, and reason; no retry action needed (timer is settled with `deliveryError`). |
| `schedule.undeliverable` | `schedule_undeliverable:<scheduleId>:<scheduledAt>` | A due turn-schedule cannot start (profile mismatch on a fixed-profile session, or post-admission `start_failed` / `input.rejected`). | Show one-line status with session key, schedule id, and reason. |
| `timer.self_wake_limit` | `self_wake_limit:<sessionKey>:<trippedAt>` | A session reached `maxConsecutiveSelfWakes` without human or external-channel input and its remaining self-set timers (and agent self-turn schedules) were auto-paused. | Show session key, streak count, paused count, and quick actions for **Resume** (`timer.resume` / `schedule.resume`) or **Cancel** (`timer.cancel` / `schedule.remove`). |

---

## 7. Wake Standing, Fixed-Profile Harnesses, and Start-Failure Visibility

### 7.1 The standing rule (timers and turn schedules)

Some harnesses fix tool permissions at process launch (`HarnessCaps.switchProfileMidSession === false`,
e.g. Claude Code) and refuse any later turn whose planned `RunSpec.profile` differs from the open
session's launch profile (`start_failed`). A wake input (`system:timer` or `schedule:<id>`) must
therefore carry the standing of whoever set it, **never more**, while keeping `origin.kind === 'system'`
so `ID-1`, `ID-2`, `ID-7`, `HC-4`, `observedRefusal`, and self-wake streak accounting remain honest:

1. **Owner / host / config (`wakeStanding: { kind: 'owner' }`):**
   Wakes with owner standing (`defaultPolicy.plan` → `'bypass'`, `Gateway.withRunOverride` applies
   session/preset/agent owner profile overrides while still respecting `forcedIsolated`, and
   `defaultPolicy.outbound` treats it as owner standing).
2. **Self (`wakeStanding: { kind: 'self', profile }`):**
   A timer or turn schedule set by a session for itself captures the session's open/last profile at
   arm time (stored durably in `listen_timers.wake_standing` / `wake_profile` and
   `Schedule.wakeStanding`; `'restricted'` if no turn has run yet or `forcedIsolated` is active).
   It wakes under that captured profile — adding no power (the session already runs there and the
   note is its own text) and never escalating if a restricted session later receives an owner turn
   on a switchable harness.
3. **Anyone else (`wakeStanding: { kind: 'other', profile }`):**
   Never lets a non-owner's text run under a stronger profile than that party has (`defaultPolicy.plan`
   always resolves `'restricted'`, `withRunOverride` never applies owner overrides).
   - **Arm-time refusal on fixed-profile sessions:** if the target session is currently open on a
     harness with `switchProfileMidSession === false` under a different profile than the caller's
     standing allows, `addTimer` and `putSchedule` (`action: 'turn'`) refuse immediately with
     `code: 'profile_mismatch'` (CLI exit `65`), stating both profiles, why it is refused, and what
     to do (ask the owner, reopen under the weaker profile, or send a notice without starting a turn).
   - **Delivery-time defense-in-depth:** if a non-owner timer or turn schedule was armed while the
     session was closed and the session later opened under a stronger fixed profile before firing,
     delivery refuses starting a turn (`profile_mismatch`), settles the timer as `'dropped'` with
     `deliveryError` (or fails the schedule firing with `FinalFiringError` + `lastFailure`), and
     emits one owner feed notice.
   - **Switchable harnesses (`switchProfileMidSession === true`):** allowed at arm time and runs
     the wake turn under the caller's weaker profile (`'restricted'`).
4. **Isolation & anti-spoofing:**
   - `InputRecord.wakeStanding` is strictly kernel-stamped (never accepted from `ClientInput` or
     `InboundEnvelope`) and honored by `trustedWakeStanding` **only** when `origin.kind === 'system'`
     and `origin.adapter` is `'timer'` or `'schedule'`.
   - `Lane.batchKey` returns `null` for timer and schedule wakes so each wake runs as its own turn
     and never mixes standing with another input.

### 7.2 Start-failure visibility and self-wake streak accounting

If an admitted wake (`wake:timer:<id>` or `schedule:<id>:<scheduledAt>`) still cannot start for any
reason after Phase 2 admission (e.g. `start_failed` locally or on a remote executor, `ensureSession` /
`policy.plan` error, or `input.rejected` with `not_consumed` / `ambiguous`):

- **Durable state updated:** `ListenManager.recordTimerStartFailure(timerId, reason)` records the
  sanitized error in `listen_timers.delivery_error`, clears `delivered_at`, and marks the
  corresponding `listen_items` row `'dropped'` (idempotently). For turn schedules,
  `ScheduleRegistry.recordWakeFailure` records `lastFailure` (when the schedule row still exists)
  and logs a `notice` on `schedule:<id>`.
- **Single owner feed notice:** `Gateway` correlates the failed/ambiguous `turn.completed.error`
  with the immediately following `input.rejected`, suppresses the generic `turn.failed` notice when
  every input of the failed turn was an unconsumed wake, and emits **exactly one** idempotent `WN-9`
  notice (`timer.undeliverable` / `schedule.undeliverable`) naming the timer/schedule, target, and
  reason.
- **Self-wake streak decision:** A failed self-wake **still counts** toward `maxConsecutiveSelfWakes`
  (it is not refunded). Keeping the counter monotonic guarantees that a broken harness or
  misconfigured session with pre-armed timers or a recurring self-turn schedule still trips the
  circuit-breaker after `maxConsecutiveSelfWakes` attempts instead of looping forever and flooding
  the owner's feed; any human message or owner `resume` resets the streak cleanly.
