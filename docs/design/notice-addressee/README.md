# Direct-Upstream Notice Addressing & Unified Item Record (`notice-addressee`)

> Status: Stage 0 Design Note (Revised after adversarial review)  
> Scope: Routes every session notice to its direct upstream (or nobody when none exists), treats harness-spawned subagents/side-chains via generic parent/kind signals, and exposes a composed record of every item (owners and hosts see all of it; a session caller only its own session's items, RF-23) received or produced and where it went (`io.items`, `items.list`, `KernelContext.items`, `aio items`).  
> Related invariants: `IR-1`–`IR-5`, `WN-1`–`WN-9`, `EX-9`, `OV-8`, `FD-1`–`FD-5`, `RQ-1`–`RQ-8`, `ID-10`, `PB-1`, `PB-7`, `TS-7` (`MIN_READER_VERSION = 1`).

---

## 1. Problem & Goal

Today, `default:owner-inbox` and `Gateway.maybeWriteTurnFeedNotice` treat the owner's inbox (`wait_notices`) as the catch-all destination for session `turn.failed` notices that are not covered by an active wait or excluded as a known subagent. On a machine whose hand-opened sessions are followed, failures of unowned sessions or workflow subagents flood the owner's inbox; meanwhile, notices routed only to an agent, dropped channel messages, unmatched webhooks, fired schedules, and notices delivered to nobody lack a unified owner-visible audit record.

Four guarantees must hold:

1. **Direct-upstream addressing**: A notice about a session (`turn.failed`, `turn.completed`, `stalled`, `session_ended`, `turn_cut`) goes to its direct upstream (the agent session, run, or person that dispatched it or waits on it). The owner is the addressee only when the owner IS that upstream (started the hosted session, watches it via a `Wait`, holds a request to answer, or is the target of a `tell` letter) or an explicit operator rule names `inbox`. A session with no upstream has no addressee: the item is recorded and delivered to nobody. Requests keep their existing chain (`default:request-lifecycle`) untouched.
2. **Harness-started subagent / side-chain upstream**: Any conversation a harness started as part of its own work has that harness's parent conversation as its direct upstream via general signals (`parent`, `sessionKind: 'subagent'`, `DispatchStore`, `ExecObserved.children`) — never by naming a harness in core.
3. **Unified item record (`io.items`)**: Every item received from outside (channel message, webhook, tell/ask, fired timer/schedule) or produced by the host (notice, request, reminder) is queryable by the owner and host (a session caller: only its own session's items, RF-23) (`items.list`, `KernelContext.items`, `aio items`), showing what it is, where it came from, which rule(s) decided, and each destination + outcome — including items that went to nobody.
4. **Channel ingress isolation**: An inbound message on a channel account that matches no binding/watch (or only `drop`) goes to nobody, never becomes an owner notice, and is visible in `items.list` (`--nobody`).

---

## 2. Composition Map & Added vs Removed Accounting

| Capability | Composed From (Existing General Primitives) | Added (Minimal & General) |
|---|---|---|
| Direct-upstream rule target | `IoRuleTarget`, `planIoEvent` (`io-rules-plan.ts`), `IoRuleEngine` (`io-rules.ts`), `ListenManager.enqueueRuleItem` (`WN-3`), `WaitDispatcher` | `{ kind: 'upstream' }` variant on `IoRuleTarget` + `IoRuleTestMatch.skippedSteps[].targetKind`; `upstream?: IoNoticeUpstream` on `IoRuleTestSample`; replace `default:owner-inbox` with `default:notice-upstream` |
| Direct-upstream resolution | `WaitRegistry` (`waits`), `DispatchStore` (`dispatches`), `PlaceRecord.creator` (`daemon_flags`), `SessionIndex` (`observe`, `origin`), `ExecObserved.children` | `Gateway.resolveSessionUpstream(sessionKey)` injected into `IoRuleStore` & `IoRuleEngine` so live routing, `rules.test`, `FeedDeliverer.backfillCriticalNotices`, and `drainStartupBuffer` agree |
| Subagent / side-chain parent signal | `DispatchStore` (`kind: 'subagent'`, `parent`), `ExecObservedChild`, `packages/executor/src/observe/discover.ts`, `observe/session.ts` | Additive optional `parent?: string` and `sessionKind?: 'subagent'` on `ObserveDeclaration`; fix sticky self-binding race & strengthen `agyTranscriptMeta` / `header()` in observer |
| Unified item record (`io.items`) | `router_explain` (+ additive redacted `channel`/`account`/`conversationId`/`sender`/`summary` in `Explanation` JSON), `listen_items` (`tell`/`ask`/`request`), `listen_timers`, `request_wait_state` + `session_requests`, `feed_deliveries`, `wait_notices` | One minimal strictly-additive SQLite table `io_item_outcomes` (ONLY for notice routing outcomes, run-end outcomes, and schedule firings that existing tables cannot reconstruct) + additive indexes; read-model composer `IoItemStore` (`packages/kernel/src/io-items.ts`); `items.list` frame, `KernelContext.items`, `aio items` CLI |

**Removed / replaced**:
- Replaced `default:owner-inbox` (which unconditionally sent unmatched notices to `{ kind: 'inbox' }`) with `default:notice-upstream` (`target: { kind: 'upstream' }`).
- Replaced the silent-drop special case `if (this.isSubagentSession(e.sessionKey)) return;` in `Gateway.maybeWriteTurnFeedNotice` (keeping `run:*` handled solely on `onRunEnded`/`WaitDispatcher` so task runs never double-notify!) with unified direct-upstream resolution and durable recording.

---

## 3. Detailed Design

### 3.1 Direct-Upstream Resolution (`resolveSessionUpstream`)

```ts
export type IoNoticeUpstream =
  | { kind: 'owner'; principal?: string; basis: 'wait' | 'dispatch' | 'starter' | 'letter' | 'request' | 'system' }
  | { kind: 'agent'; sessionKey: string; basis: 'wait' | 'dispatch' | 'subagent_parent' }
  | { kind: 'none'; reason: 'no_upstream' | 'untracked_parent' | 'non_owner_starter' | 'orphaned' };
```

For any session-scoped notice (`turn.failed`, `turn.completed`, `stalled`, `session_ended`, `turn_cut`) on `sessionKey`:

1. **Active waits (`WaitRegistry`)**:
   - At event time, if an active `Wait` already covers and will deliver this exact event via `WaitDispatcher`, do NOT emit a duplicate wait-free notice (`WaitDispatcher` delivers it and records/merges the `io_item_outcomes` row with `rules: ['wait:' + wait.id]`).
   - For upstream classification (e.g. `rules.test` or notices outside the wait's event mask): active `{ session }` wait → `{ kind: 'agent', sessionKey: w.waiter.session, basis: 'wait' }`; active `{ person }` wait for an owner → `{ kind: 'owner', principal: w.waiter.person, basis: 'wait' }`.
2. **Subagent / side-chain parent (generic, harness-agnostic)**:
   - Check `DispatchStore.subagentParents().get(sessionKey)`, `SessionIndex.get(sessionKey)?.observe?.parent` / `observe?.sessionKind === 'subagent'`, and live `m.observed[].children[]` matching `sessionKey` or its native IDs.
   - Resolve `parent` to a known `sessionKey` (direct sessionKey match, or matching native ID on the same machine):
     - Found known session `P` (`P !== sessionKey`): `{ kind: 'agent', sessionKey: P, basis: 'subagent_parent' }`.
     - Parent untracked or `sessionKind === 'subagent'` without resolvable parent: `{ kind: 'none', reason: 'untracked_parent' }` — **never falls through to the owner**.
3. **Dispatch records (`DispatchStore`, rows where `target_session === sessionKey`, excluding `kind === 'request'`)**:
   - Inspect active/orphaned rows first (newest first), then most recent settled row:
     - If `row.orphaned || row.state === 'orphaned'`:
       - If `row.by.sessionKey` is set and NOT ended (and `!== sessionKey`), `{ kind: 'agent', sessionKey: row.by.sessionKey, basis: 'dispatch' }` ONLY when no wait was explicitly stopped/deleted; otherwise **`{ kind: 'none', reason: 'orphaned' }`** (never resurrects a stopped owner wait!).
     - If `row.by.sessionKey` is set (`!== sessionKey`): `{ kind: 'agent', sessionKey: row.by.sessionKey, basis: 'dispatch' }`.
     - Else if `row.waiter` is `{ session }` (`!== sessionKey`): `{ kind: 'agent', sessionKey: row.waiter.session, basis: 'dispatch' }`.
     - Else if `row.waiter` is `{ person }`: owner → `{ kind: 'owner', principal: row.waiter.person, basis: 'dispatch' }`; non-owner → `{ kind: 'none', reason: 'non_owner_starter' }`.
     - Else if `row.by.principal` is set: owner → `{ kind: 'owner', principal: row.by.principal, basis: 'dispatch' }`; non-owner → `{ kind: 'none', reason: 'non_owner_starter' }`.
4. **Starter (not subagent, not agent-dispatched, nobody waiting)**: a session the host started and a terminal it follows (`observe:*` or `observe.origin !== 'pane'`) resolve through one path (decision 68). Nobody dispatched or waits on it, so whoever started it is upstream; for a terminal that is the person at it.
   - If `sessionKey.startsWith('run:')` with no active wait/dispatch: `{ kind: 'none', reason: 'no_upstream' }` (a task run is not started by a person).
   - If `PlaceRecord.creator` exists: owner → `{ kind: 'owner', principal: creator, basis: 'starter' }`; non-owner → `{ kind: 'none', reason: 'non_owner_starter' }`.
   - Else (session opened by channel binding / local CLI / host input / a person at a followed terminal):
     - Module-isolated, `isSharedListenSession(sessionKey)`, or a non-owner `sessionHolder` → `{ kind: 'none', reason: 'non_owner_starter' }`.
     - Otherwise → `{ kind: 'owner', basis: 'starter' }`.

**Task runs (`run:*`)**: Stay excluded from wait-free `turn.completed` notices (preventing double-notification with `WaitDispatcher`'s `agent.finished` on `session_ended` and preventing synchronous `aio run` failures from spamming the owner's inbox). `onRunEnded` records the run's outcome in `io_item_outcomes` with its actual addressee (its `Wait` waiter if any, the connected caller/host if delivered via `run.ended`, or `nobody`).

**Wait-free `stalled` and `session_ended` triggers**:
- `session.state { state: 'stalled' }` in `hub.onEvent`: when an observed session transitions to `stalled` and no active wait covers `needs_you`, routes through `dispatchSessionNotice` (`category: 'stalled'`, `eventId: 'stalled:' + sessionKey + ':' + e.seq`) → goes to its upstream like any session's: the owner for a terminal the owner opened, the parent or dispatching agent for a subagent or dispatched terminal, nobody (recorded in `io_item_outcomes`) when it has none.
- `notice { code: 'session_ended' }` in `hub.onEvent`: for non-`run:*` sessions that have a non-owner upstream (dispatched child or subagent) and no active wait covering `finished`, routes through `dispatchSessionNotice` (`category: 'notice'`, `code: 'session.ended'`, `eventId: 'ended:' + sessionKey + ':' + e.seq`) → notifies its upstream agent (or records `nobody` if parent ended/ineligible), never creating unsolicited owner inbox items for ordinary ended sessions.

Non-session notices:
- `session.tell` with `target: 'owner'` → `{ kind: 'owner', basis: 'letter' }`.
- Request lifecycle notices (`request.expired_parked`, `request.default_assumed`, `request.answered_by_agent`) → `{ kind: 'owner', basis: 'request' }` (Decision 49 untouched).
- Host operational notices (`delivery_uncertain`, `schedule.undeliverable`, `timer.undeliverable`, `timer.self_wake_limit`, `listen.consent.*`) → `{ kind: 'owner', basis: 'system' }`.

### 3.2 IO Rules Planner & Default Rule (`default:notice-upstream`)

1. **Protocol (`packages/protocol/src/rules.ts`)**:
   - Add `{ kind: 'upstream' }` to `IoRuleTarget` AND `Type.Literal('upstream')` to `IoRuleTestMatch.skippedSteps[].targetKind`.
   - Add `IoNoticeUpstream` schema and optional `upstream?: IoNoticeUpstream` on `IoRuleTestSample`.
   - Validation: `{ kind: 'upstream' }` is allowed on notice rules (`after === 0`, `standing` omitted or `'observe'`, no `timeout`/`burst`), rejected (`bad_request`) on request-only rules / `after > 0` / `standing: 'answer'`, and skipped with `notice_only_target` on request events in mixed rules.
2. **Built-in default rules (`buildDefaultRules`)**:
   - `default:request-lifecycle` — **unchanged**.
   - `default:notice-upstream` — **replaces `default:owner-inbox`**:
     - `on`: `turnNoticeAfterMs > 0 ? ['failed', 'letter', 'stalled', 'notice', 'finished'] : ['failed', 'letter', 'stalled', 'notice']`
     - `when`: `turnNoticeAfterMs > 0 ? { minDurationMs: turnNoticeAfterMs } : undefined`
     - `steps`: `[{ after: 0, target: { kind: 'upstream' }, standing: 'observe' }]`
3. **Planner resolution (`planIoEvent`)**:
   - On notice events when `sample.isOwner === false`: owner-authored rules (`config`/`runtime`/`legacy`) are skipped (`ID-10`), while `default:notice-upstream` still evaluates `{ kind: 'upstream' }` for `{ kind: 'agent' }` or `{ kind: 'none' }` (never `{ kind: 'inbox' }`).
   - When evaluating `{ kind: 'upstream' }`:
     - `upstream.kind === 'owner'` (and `ownerEligible`): resolves to `inbox` (`plan.inbox = true`).
     - `upstream.kind === 'agent'`: refuses `self_target` (`upstream.sessionKey === sample.sessionKey`), checks `checkDelegateSession(upstream.sessionKey, 'observe')`, and adds to `agentObserveSteps` (on failure/ineligibility, skips without falling back to owner!).
     - `upstream.kind === 'none'`: skips with `code: 'no_upstream'` (`plan.inbox` stays `false`).
   - Also enforce `self_target` guard on explicit `agent` `observe` steps.
   - **Legacy `feed.routes` (`source: 'legacy'`)**: on notice events where `upstream.kind !== 'owner'`, skipped with `code: 'not_owner_upstream'`.
   - **No origin-keyed default**: a `failed` event of a followed (`observed`) session gets the same channel steps as a hosted session's (decision 68). Rules do not select by origin: `when.origin` is accepted and dropped when a rule is validated or loaded. The skip code `observed_failure_no_channel_push` is no longer emitted.
   - **Dry-run inference**: when a sample omits `upstream`, an observed session is inferred exactly like a hosted one (`ownerEligible` → `{ kind: 'owner', basis: 'starter' }`, else `non_owner_starter`).
   - **`resolveSessionUpstream` injected into `IoRuleStore` & `IoRuleEngine`**: used consistently by `rules.test`, `planNotice`, `planFinishedTurn`, `planNoticeSteps` (including `FeedDeliverer.backfillCriticalNotices` and `drainStartupBuffer`), and `dispatchAgentObserveForNotice`.
4. **Runtime notice dispatch (`Gateway.dispatchSessionNotice`)**:
   - Works even when `ownerPrincipals().length === 0` (so agent-upstream notices and `io_item_outcomes` always run).
   - Plans once via `ioRuleEngine.planNotice(...)`, executes `inbox` (`addOwnerNotice` when `owners.size > 0`), `channel` (`syntheticNoInbox: true` when `!plan.inbox`), and `agentObserveSteps` (`enqueueRuleItem`, recording exact `queued`/`dropped` outcome per target), and writes one durable upserted row to `io_item_outcomes`.
   - `validateRuleDelegateSession` checks `key.startsWith('run:') && !this.lanes.has(key)` when `checkEnded: true`.
   - Silent `turn.completed` (when `waits.turnNoticeAfterMs === 0` and no `finished` rule matches and no wait covers it) is NOT a notice and writes nothing to `io_item_outcomes`.

### 3.3 Harness-Started Subagent / Side-Chain Signals (Item 2)

| Follower Harness Kind | Parent / Subagent Signals Read | Fixes & Behavior |
|---|---|---|
| `claude-code` | Path/ID `<parentId>/subagents/agent-*.jsonl` or `agent-*.jsonl`; header first `user`/`assistant` `isSidechain: true` + `parentSessionId`/`sessionId`; registry `entrypoint !== 'cli'` or `kind !== 'interactive'`; process `ancestry().parentSame` | Skip `api-request`/metadata lines before counting `HEADER_LINES`; prevent sticky self-binding (`prevBound.nativeId !== subInfo.id`) |
| `codex` | Rollout `session_meta.payload`: `thread_source === 'subagent'`, `source === 'subagent'`, `source.subagent`/`source.subAgent`, explicit `parent_thread_id`/`parentThreadId`/`thread_spawn.parent_thread_id` (plus `forked_from_id` only when subagent); process `ancestry().parentSame` | Prevent sticky self-binding (`prevBound.nativeId !== codexSub.id`) |
| `agy` | Bounded multi-line header scan (up to 16 non-empty lines within 64 KiB): `parentConversationId`/`parent_conversation_id`/`parentId`/`parent_id`, `isSubagent`/`is_subagent`, `source: 'SUBAGENT' \| 'WORKFLOW'`, `SYSTEM_MESSAGE` with `[Message] ... sender=<parentId>`, truncated-line-0 `AGY_SENDER` fallback even when `"type"` follows `"content"`; process `ancestry().parentSame` | Prevent sticky self-binding (`prevBound.nativeId !== agySub.id`) |
| Any harness with **no** signal | None | Resolved as a terminal the person at it started (step 4): the owner's own terminal reaches the owner like a hosted session |

Core (`protocol`, `session`, `kernel`) never names any harness. `ObserveDeclaration` carries only optional `parent?: string` and `sessionKind?: 'subagent'`, populated by `packages/executor/src/observe/session.ts` whenever present.

### 3.4 Unified Item Record (`io.items`) — Composing Proof & Schema

- **Composed directly from existing tables (zero duplication)**:
  - `router_explain` (+ additive redacted `channel`, `account`, `conversationId`, `sender`, `summary <= 240 chars` in `Explanation` JSON; classifies `webhook` strictly via `source.kind === 'webhook' || source.webhook !== undefined`, never hardcoding channel names; treats `redispatched?.length > 0` as delivered, `wentToNobody: false`) → `channel_message` / `webhook` (id prefix `in:`).
  - `listen_items` (`kind IN ('tell', 'ask')`) → `tell` / `ask` (id prefix `li:`).
  - `listen_timers` (`state IN ('fired', 'dropped')`) → follow-up `timer` (id prefix `lt:`).
  - `request_wait_state` (left-enriched with `session_requests`, `feed_deliveries` `kind = 'request'`, `listen_items` `kind = 'request' AND request_id IS NOT NULL`) → `request` (id prefix `req:`).
  - `feed_deliveries` (`kind = 'request'` with `stage = 'reminder'` / `:rem:` / timed `:step:`, excluding `burst:%`, grouped by `item_key`) → `reminder` (id prefix `rem:`).
  - Pre-upgrade `wait_notices` fallback (deduplicated by `(IFNULL(wait_id, ''), event_id)` when absent from `io_item_outcomes`) → `notice` (id prefix `wn:`).
- **One minimal strictly-additive SQLite table (`io_item_outcomes`)** (`SCHEMA_VERSION = 4`, `MIN_READER_VERSION = 1`, `TS-7` rollback-safe, 30-day retention) + additive `CREATE INDEX IF NOT EXISTS` on `listen_items(created_at DESC)`, `listen_timers(fired_at DESC)`, `request_wait_state(opened_at DESC)`, `feed_deliveries(kind, sent_at DESC)`, `wait_notices(at DESC)`:
  - Stores ONLY: (1) notice/run-end routing outcomes (`out:`) — capturing `nobody`, agent-only, channel-only, multi-waiter merged `ON CONFLICT(id)`, and deciding `rule_ids`, and (2) historical schedule firings (`sched:`), because `schedules` overwrites `last_fired_at`.
  - Supports separate DB handles (when `MemorySessionLog` is used in tests) and chunked advancing scans so selective post-filters (`--nobody`, `--session`, `--addressee`) never starve pagination.
- **Surfaces (`feature: 'io.items'`, owners and hosts; a session caller only its own session's items, RF-23; excluded from `BACKEND_FRAMES`/`READ_FRAMES`)**:
  - Client frame `items.list` (`since?`, `until?`, `kind?`, `kinds?`, `sessionKey?`, `addressee?`, `nobody?`, `limit?` `1..500` default `50`, `cursor?`) → `{ items: IoItemRecord[], nextCursor?: string, hasMore: boolean }`.
  - `IoItemDestination` includes `inbox`, `channel` (`sending`/`delivered`/`closed`/`failed`/`folded`/`skipped`), `agent`, `host` (`backend?`), and `nobody`.
  - `KernelContext.items: { list(origin, opts?), onChange(origin, fn) }` enforcing `ID-10` `moduleOriginRefusal` + `origin.kind === 'human'` for external modules.
  - CLI: `aio items [--since ...] [--until ...] [--kind ...] [--session ...] [--addressee ...] [--nobody] [--limit ...] [--cursor ...] [--json]`.

### 3.5 Channel Account Isolation (Item 4)

- Under default config (`policy.strangers: 'drop'`), an inbound channel message or webhook matching no binding/watch (or only `drop`) is recorded in `router_explain` with `dropped: 'no_match' | 'drop_rule'` and additive redacted metadata, goes to **nobody** (`wentToNobody: true`), and NEVER writes a `wait_notices` owner inbox item. (When opt-in `policy.strangers: 'ask'` is enabled, addressed non-owner humans on non-openInbox chat channels still send an outbox approval DM via `Strangers.undispatched`, never `wait_notices`.)

### 3.6 Migration Matrix (Item 5)

- **Unchanged**: requests & request lifecycle notices (`default:request-lifecycle`), `tell` letters to `'owner'`, watched completions/failures/stalls/ends (`wait.add` for owner), failures/cuts of owner-started hosted sessions (including hosted panes `observe.origin === 'pane'`), host operational notices (`delivery_uncertain`, `schedule.undeliverable`, `timer.undeliverable`, `timer.self_wake_limit`, `listen.consent.*`), and anything matched by an operator-authored rule targeting `{ kind: 'inbox' }`.
- **Arrives like a hosted session's (decision 68)**: `turn.failed`, `turn_cut`, `stalled`, notices and (`turnNoticeAfterMs > 0`) `turn.completed` of terminal sessions the owner opened and the host follows (`observe:*`, `observe.origin !== 'pane'`) that nobody dispatched, parented or waits on: owner inbox and the same channel steps.
- **Stops arriving in owner's inbox (and legacy `feed.routes` channels)**:
  1. `turn.failed`, `stalled`, `session_ended`, and `turn_cut` of harness-spawned subagent / side-chain / workflow worker conversations (routed strictly to their parent conversation or nobody).
  2. `turn.failed`, `turn_cut`, and (`turnNoticeAfterMs > 0`) `turn.completed` of sessions/runs dispatched by an agent session (`dispatches.by_session` set, no owner wait — routed to the dispatching agent session).
  3. `turn.failed`, `turn_cut`, and (`turnNoticeAfterMs > 0`) `turn.completed` of sessions started by a non-owner principal or in shared non-owner rooms (routed to nobody unless explicitly ruled).
