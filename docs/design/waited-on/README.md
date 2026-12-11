# A dispatched agent is always waited on (wait-and-notify delivery)

> Status: design, revised after review (2026-12-04; what changed is in "Review notes" at the end).
> Increment 1 (§14, terminal-only) implemented on 2026-12-04, increment 2 (lark-only) on
> 2026-12-05; what they do and where they differ from this text is in "Increment 1 as built" and
> "Increment 2 as built" at the end. The rest is not implemented. Written against the working tree of `feat/host-executor` (uncommitted
> host/executor work present); every `file:line` below was read then. Nothing was run.
> Builds on `docs/design/host-executor/` (sessions whose harness runs on another machine) and on the
> existing watches (`packages/protocol/src/watch.ts`, `packages/session/src/watch.ts`). The new
> invariant group is **WN** (wait and notify). Revised again on 2026-12-04 for the owner's boundary
> ruling (below; §3.2, §9, review notes).

**Boundary (owner ruling, 2026-12-04).** Knowing that an agent is blocked, stalled or done is
understanding what it is doing, so it belongs to agents-io; a terminal display tool's node keeps the
raw screen (the live terminal, herdr's pane tree, typing on a person's behalf) and never parses a
conversation. For agents in terminal panes, every wait event comes from what the executor itself
reads on that machine (observe mode: transcripts, plus the machine's herdr read directly through
herdr's own API, `docs/design/observe-only/` §3.2), so waits on them work with no display and no
node installed. Asking a node through a hub is only the fallback for a machine that has no
executor, and it is built outside the core, in a display's plugin (§9).

Whoever starts an agent must hear promptly when it needs someone or is done. agents-io already
carries agent input and output and owns the session log; this design makes "who is waiting on this
session" a first-class, durable record, and delivers the child's state changes to that waiter: an
agent session (as a queued system input) or a person (on their own channel route, and always in a
terminal feed). It needs no display, no scheduler and no other system. A deployment with only one
lark-bot channel can dispatch, be told, answer, list and stop waits from the chat; a deployment with
only a terminal can do all of it from `aio`. Both work with zero config.

## 0. Requirements and where they are met

| # | Requirement | Section |
|---|---|---|
| W1 | Every dispatch path that names a waiter registers it atomically with the dispatch (or does not dispatch); the CLI's and the chat's own dispatch paths (`aio run`, blocking or detached, `aio input --notify`, `/run`) always name one | §4.3 |
| W2 | Watch source for sessions agents-io hosts: local, on executors, observed | §3 |
| W3 | Registration is automatic when a session is created on someone's behalf (`run.start` with an upstream, a module, `aio run`, `/run`, `aio input --notify`) | §4.2 |
| W4 | Delivery to an upstream session: queued, never steered | §5 |
| W5 | Delivery to a person with no agent session: their route on lark-bot (or any channel), or the terminal (`aio wait`, `aio notify`); no display needed | §6 |
| W5a | Managing waits with only a chat (`/waits`, buttons, `/run`) or only a terminal (`aio wait …`) | §6.3, §6.2 |
| W6 | Loop safety: a notification is a system input, never a person; cause and hop carried; only `needs_you`, `turn`, `finished` | §7 |
| W7 | Durable fan-out from the committed log | §3.3 |
| W8 | A child blocked on a question: what the upstream gets; opt-in path for an upstream agent to answer | §8 |
| W9 | Agents the deployment does not host join through the executor's observe mode, which reads herdr directly for agents in panes; blocked, stalled and done never need a display; a node through a hub only as a no-executor fallback in a display's plugin; there is no separate external-state API | §3.2, §9 |
| W10 | agents-io never schedules and keeps no memory; other systems meet it through plugins | §10 |
| W11 | Config keys, defaults, CLI, chat commands, protocol changes additive and documented | §11 |
| W12 | Tests and small shippable increments | §13, §14 |

Decisions in one screen:

1. **A wait is its own record, not a watch.** `Wait {id, child, waiter, events, until, answerBy}` in a
   `waits` table next to the watch tables. A watch is a session's filter on outside traffic (triaged,
   counted against `watchLimit`, owned by whoever made it); a wait is the kernel's promise to a
   waiter (not triaged, own limit, cursor into the child's log, may target a person).
2. **Two waiter kinds.** `{session}`: an agent session of this deployment gets a queued system
   input. `{person, route?}`: a principal is told on `route` (`"owner"`: the owner's DM; `"none"`:
   the feed only; or a given route) and, always, by a row in a durable feed that `aio notify` /
   `aio wait` read.
3. **Events come from the committed log, by cursor.** The kernel reads the child's log after the
   wait's cursor and derives `needs_you` / `turn` / `finished`. Ids are deterministic and keyed on
   what happened (request id, turn id), not on log position, so a re-opened request or a repeated
   `turn.completed` is not a second event. Replayed at start. Nothing is fire-and-forget.
4. **Session waiters: queue, never steer** (as watch triggers already do,
   `packages/session/src/watch.ts:920-925`), retried until the lane takes it.
5. **Person waiters: the feed is the at-least-once record; the channel is told at most once.** On a
   channel the child's turn is rendered in place by the existing turn mirror (the path
   `run.start.observe` already uses), so a person gets one card per child turn with progress,
   buttons and the answer; the wait itself sends one plain line when it ends.
6. **A notice is `system` with a `cause`.** It never counts as a person; it carries the hop of the
   turn that dispatched the child (a return value, not a new message: D6), so sequential orchestration
   does not climb toward `maxHops`; ping-pong is bounded by a per-(waiter, child) rate limit and a
   persisted hard stop.
7. **A waited child's questions go to a person instead of being denied.** The waits resolver is a
   fallback after the policy, used only where the policy would answer "No reachable person"; an
   upstream agent answers only when the owner turned on `policy.answerOnBehalf` and the wait says
   `answerBy: "upstream"`.
8. **Standalone first.** Every wait can be listed, stopped and resumed from a chat (`/waits`, card
   buttons) and from a terminal (`aio wait list|remove|resume`); `/run <agent> <text>` dispatches
   from a chat. A display plugin may show waits; nothing needs one.

---

## 1. What exists today

| Aspect | State | Evidence |
|---|---|---|
| Watch schema | `{id, source, filter?, target:{sessionKey}, mode, digest?, once?, createdBy, createdAt, expiresAt?, note?}`; source `agentEvent {event?, agent?, sessionKey?, machineId?}` for `agent.finished`, `agent.needs_you`, `turn.completed`, `attention.changed` | `packages/protocol/src/watch.ts:3`, `:12-17`, `:88-105` |
| Local agent events | attention change and `needs_you` after commit; `turn.completed` (id `turn:<key>:<turnId>:<seq>`); `agent.finished` only when a task run ends | `packages/kernel/src/gateway.ts:826-834`, `:836-846`, `:5018-5034` |
| Fan-out | `emitAgentEvent` builds a synthetic envelope, origin `{kind:"system", principal:null, evidence:"daemon", via:"agent-event:<event>:<key>"}`, **no `cause`**; `void this.watches.fanout(…)`: fire-and-forget, nothing when no `agentEvent` watch exists, nothing once stopped; a failed delivery is unclaimed (`claimAndDeliver`, `watch.ts:873`) but nobody retries it | `gateway.ts:5037-5091` (early returns `:5038-5039`, fan-out `:5088`); `watch.ts:819-828`, `:864-877` |
| Delivery | trigger = `lane.command({type:"input", mode:"queue"})`; `Policy.triage` may drop; `self` and CF-5 downgrade to context | `watch.ts:893-898`, `:920-925` |
| Reply route of a watch turn | the route of the target's latest turn that had one, else only the stream | `gateway.ts:4792-4796` |
| Owner's chat | `ownerRoute()`: the latest routed turn of `ownerSessionKey`, or the recorded owner DM | `gateway.ts:4779-4785` |
| Sessions that end | only task runs: `RunStart` runs "one headless turn … closed when the turn ends"; `endSession` exists but nothing in `src` calls it | `packages/protocol/src/host.ts:419`; `gateway.ts:4999`, `:5018` |
| Cleanup | `endSession` / run end call `removeByTarget` (watches targeting or created by the session); a run's watches are removed *before* `agent.finished` is emitted; a watch whose *source* is the ended child stays | `gateway.ts:4999-5016`, `:5019`; `watch.ts:269-274` |
| Upstream | none recorded. `run.start` keeps an opaque `correlation`, shown to nobody; a re-sent `run.start` is answered from the first (the runId is the idempotency key) | `host.ts:420-459`; `packages/kernel/src/runs.ts:146-156`, `:189-198` |
| Unknown `run.start` fields | `RunStart` has no `additionalProperties:false`; the convention is "an older daemon ignores them" | `host.ts:420-458`, `:432-433` |
| Turn mirror | `run.start.observe.routes`: the first is the input's reply route, the rest get `Lane.mirror(turnId, route)` at `turn.started` (`turn.delivery_added {reason:"mirror"}`); the compositor renders the turn there | `host.ts:429`; `runs.ts:189-194`, `:399-402`; `packages/session/src/lane.ts:452-458` |
| Request cards on other routes | a `human` resolver's `routes` the turn does not reach are added as `turn.delivery_added {reason:"approval"}`; a route the turn already reaches is skipped; the compositor renders buttons there and sends question forms | `lane.ts:1972-1984`; `packages/session/src/compositor.ts:313-319`, `:646-653` |
| Loop guard | returns before the hop check for anything not `agent`/`peer`, so a system notice is never hop-checked; only an identified person clears pair counts; a turn's chain and `rootPrincipal` come from its highest-hop input | `packages/session/src/loop-guard.ts:125-133`, `:189-196`, `:219-236`; IN-8 `docs/INVARIANTS.md:156` |
| Child questions with no person | denied at once ("No reachable person can answer this question"); attention counts only `human` resolvers, so no `needs_you` ever fires | `packages/session/src/policy.ts:136-145`; `packages/protocol/src/attention.ts:11-17` |
| Resolver order | a connected host with `resolve`, then module resolvers, then the local policy | `gateway.ts:677`; `packages/protocol/src/module.ts:332-339` |
| Who may resolve | a `human` resolver needs the answering principal in `principals`; `onBehalfOf` only for host connections and only with `policy.answerOnBehalf` | `lane.ts:2097-2121`; RQ-1 `INVARIANTS.md:738`, RQ-3 `:752` |
| Clicks anywhere | a click on `req:<requestId>:<kind>` is located by request id; a question form's `ask:` id carries its session key and is located by that; both resolve as the clicker, whatever chat it came from | `packages/session/src/ingress.ts:35-49`, `:519-520`, `:544`; `packages/session/src/question.ts:13-14` |
| Event text to the model | `[event <name>] <json>`, cut at 4000 characters for Claude Code; Codex uncut | `harness/claude-code/src/content.ts:25`, `:93-96`; `harness/codex/src/map.ts:70-71` |
| Terminal | `aio input --wait` follows one turn while the CLI runs; `aio run` blocks to the run's end and connects with `hostClient` (the hello's features are not read); `aio attach` answers with `/approve`, `/deny`, `/choose` | `packages/daemon/src/cli.ts:318-343`, `:476-479`, `:207-221`; `packages/daemon/src/attach.ts:23-33` |
| Chat commands | the kernel's own table (`/help`, `/status`, `/stop`, `/answer`, …); `aio attach` parses its own `/…` lines | `packages/kernel/src/commands.ts:21-30`; `attach.ts:36-81` |
| Person notices through the outbox | schedules send a plain message to a route with kind `notice`. One operationId settles at most once: a known id returns its record and sends nothing; a mark an earlier process left is settled `unknown` and never resent; the outbox retries an attempt with its own backoff | `gateway.ts:4289-4311`; `packages/session/src/outbox.ts:195-200`, `:228-229`, `:234-236`, `:255`; recover at start `gateway.ts:1213` |
| Model tool modules | `watch_*` is the opt-in module `tools.watch` over `KernelContext.watches`, section `watchTools` | `packages/daemon/src/tool-modules.ts:38-44`; core-slimming §2 |

Conclusion: the pieces exist (watches, attention, request cards, turn mirror, outbox), but nobody is
*bound* to wait, the fan-out is lossy, a notice breaks the hop chain, a child started by an agent
cannot ask anything, and a person who dispatched from a terminal or a chat has no durable way to be
told.

---

## 2. Terms

| Term | Meaning |
|---|---|
| **child** | a session that was created or given work on someone's behalf: a session key of this deployment (local, pinned to an executor, or observed, §9) |
| **waiter** (upstream) | who must hear about the child: `{session: <key>}` (an agent session of this deployment) or `{person: <principal id>, route?: ReplyRoute \| "owner" \| "none"}` |
| **wait** | the durable record binding a child to one waiter, with a cursor into the child's log |
| **notice** | one delivery of a wait: a queued system input (session waiter), or a feed row plus, on a channel, the mirrored turn and an end line (person waiter) |
| **covered turn** | a child turn the wait reports on: every turn for `until:"end"`, the one that takes the input for `until:{inputId}`, the running or next turn for `until:"turn"` |

**Who counts as the waiter**, by how the child was made:

| How the child is made | Waiter | Registered by |
|---|---|---|
| `aio run --upstream <key>` / `run.start {upstream:{session}}` | that session | kernel, in `run.start` |
| `aio run --detach` (or `--upstream me`) | the local person (`local.principal`, `packages/kernel/src/config.ts:1151`), route per `waits.person.route` | kernel, in `run.start` |
| `aio run` (blocking) | the local person, `route:"none"` (feed only); the CLI marks the row read when it prints the end, so Ctrl-C loses nothing | kernel, in `run.start` |
| `/run <agent> <text>` in a chat (owner only, §6.3) | the owner, on this chat's route | kernel, in the command |
| `run.start` by a host with no `upstream` | the host, through `run.ended` (unchanged) | — |
| `aio input --session <key> --notify [me\|<key>]` | the local person, or the named session | the CLI, `wait.add` before the input |
| A module opens a session for someone (`KernelContext.lanes.open`, `module.ts:948`) | whom the module names | `KernelContext.waits.register` |
| A hosted agent starts another session (`agent_run`, `docs/ROADMAP.md:34`, not built) | the starting session | kernel, from the tool call's `cause.from` |
| A scheduler's run started on a session's behalf | that session | the scheduler's plugin, via `run.start.upstream` (§10) |

Plain `aio input` (no `--notify`) and a host's `run.start` without `upstream` still dispatch with no
wait: the first is a message, the second has `run.ended`.

---

## 3. The watch source for sessions agents-io hosts

### 3.1 Events, from the log

The kernel derives three events from a child's committed log, nothing else. The same three names are
used on every surface: frames, config, CLI flags, chat commands.

| Wait event | Derived from | Event id (deterministic) |
|---|---|---|
| `needs_you` | `request.opened` whose resolver is `human` (the attention rule, `attention.ts:21-33`; an observed child that is blocked with no card opens a choiceless request, so it is this rule too, §3.2); on any child also `session.state` `stalled` (§3.2; any origin since 2026-12-11, decision 68) | `needs_you:<child>:<requestId>`; stall: `needs_you:<child>:stalled:<seq>` |
| `turn` | `turn.completed` of a covered turn; **never for a `run:` child** (its one turn is its end) | `turn:<child>:<turnId>` |
| `finished` | new `notice {code:"session_ended"}` the kernel appends when a session ends (a run's end, `gateway.ts:5018`; `endSession`, `:4999`, which nothing calls today; an observed child's binding closing for good: its terminal agent exited, or `aio observe forget`, observe-only §2.5, §3.4) **before** any cleanup | `ended:<child>:<seq>` |

- Keyed on request id and turn id, not seq: a re-opened request (the attention rule upserts by
  `requestId`, `packages/session/src/attention.ts:85-87`; host-executor's re-offered approvals) and a
  late or repeated `turn.completed` (`:92-95`) are the same event, and the claim drops them.
- Only runs end today; observed children will too. A wait on any other session finishes with its
  covered turn (`until:"turn"` or `{inputId}`, the default there, §4.1), never with `finished`.
- For an observed child, `finished` means "that terminal process ended". A later `claude --resume`
  or `codex resume` of the same conversation re-opens the same host session (observe-only §3.4) but
  does not undo it: waits that ended stay ended, and a waiter who wants the new life waits again
  (Follow, `aio wait`).
- A run's `finished` carries what its single turn produced (`status`, `exitCode`, `lastText`), so a
  run is reported once, not as `turn` then `finished`.

`attention.changed` is never a wait event (§7.4). The delivered block keeps the existing event names
(`agent.needs_you`, `turn.completed`, `agent.finished`) so a model reads one vocabulary:

```json
{"type":"event","name":"agent.needs_you","data":{
  "event":"agent.needs_you","wait":"wt_run_r_42","child":{"sessionKey":"run:r_42","agent":"dev","title":"Fix the flaky test"},
  "request":{"requestId":"req_81","kind":"question","title":"Which branch?","expiresAt":1764800600000,
    "questions":[{"id":"0","text":"Rebase onto which branch?","options":[{"label":"main"},{"label":"release"}],"multiSelect":false}],
    "answerable":false},
  "lastText":"I found two candidate branches …"}}

{"type":"event","name":"turn.completed","data":{
  "event":"turn.completed","wait":"wt_7pq","child":{"sessionKey":"lark-bot:default:oc_7a1","agent":"main"},
  "turnId":"turn_q2","status":"completed","lastText":"Done: the test now waits for the server. 3 files changed."}}

{"type":"event","name":"agent.finished","data":{
  "event":"agent.finished","wait":"wt_run_r_42","child":{"sessionKey":"run:r_42","agent":"dev"},
  "status":"completed","exitCode":0,"lastText":"Done: the test now waits for the server. 3 files changed."}}
```

- `lastText`: the last `waits.lastTextChars` (1000) characters of the child's final (or current)
  answer, from `text.snapshot{final}`.
- Budget: the whole block fits `waits.eventBudgetChars` (3500) so Claude Code's 4000-character cut
  (`content.ts:25`) never splits the JSON. Cut order: `lastText`, `inputPreview` (800), option
  descriptions, options past the eighth.
- `lastText`, question text and options are the child's output: framed as untrusted data, as a
  digest's items are.
- A `secret` question carries its text, never an answer.

### 3.2 Local sessions, sessions on executors, observed sessions

The session host owns every log (`docs/design/host-executor/` §2.3): a session whose harness runs on
another machine has its log, its requests and its attention on the host, exactly like a local one.
So waits work unchanged for executor sessions, and for phase-3 observed sessions
(`observe:<machineId>/<native>`, host-executor §11.1) as soon as they exist.

- A child whose machine is away is not a wait event. Its queued input waits (host-executor §9.3).
  `aio wait` and `wait.list` show `away` from the `executor_away` notice; that code comes from the
  host-executor design (§9.3) and is not yet in `packages/protocol/src/events.ts:239-255`. The waiter
  hears again when the covered turn completes, or `finished` when the run's input expires and the run
  ends.
- `machineId` is carried in `child` when the session is pinned, so a waiter can tell where it ran.
- **Observed children: blocked, stalled and done come from the executor's own reading.** For an
  agent someone started in a terminal, the executor on that machine writes everything the waits
  need into the child's log (`docs/design/observe-only/`): its turns from the transcript (`turn`),
  menus on screen as `request.opened` cards (§6 there; `needs_you` as above), `session.state
  requires_action` when the agent is blocked, and `session.state stalled` (§7 there). For agents in
  herdr panes, "blocked" is herdr's own `agent_status`, read by the executor straight from the
  machine's herdr (observe-only §3.1, §3.2 step 2a); no display and no display's node is involved,
  so this works on a machine with only herdr, the harness and `aio-exec`. Blocked with no card
  (the menu was not parseable, or there is no pane) is not a new derivation: the executor opens a
  choiceless request ("waiting for an answer in its terminal", no options, `allowedDecisions:[]`,
  observe-only §6), resolved by the harness when the agent stops being blocked; the `request.opened`
  rule above makes it `needs_you`, with `"answerable":false`. (A harness `session.state
  requires_action` would not do: the lane drops it, `packages/session/src/lane.ts:1792-1797`.) One
  derivation is added for observed children only, still `needs_you` (WN-5 unchanged):
  `session.state stalled`, which the lane passes. Its block carries `"request":null` and
  `"state":"stalled"` with the session's last notice line ("no visible progress for 12 min"). When
  a card replaces a choiceless request, the choiceless one is resolved first, so a held notice for
  it is dropped by the re-check (§7.5) and the card's `needs_you` follows. When the terminal agent
  exits, the host appends `notice{code:"session_ended"}` as the binding closes (observe-only §2.5,
  §3.4), so waits see `finished` (§3.1). One line: an observed child's questions can only be
  answered where its card could be made; otherwise the request says where to answer.

### 3.3 Durable fan-out

```text
 child log (committed) ──► WaitDispatcher.pump(wait)
                              read child events after wait.cursor        (hub.log.read, as gateway.ts:4794)
                              derive events (§3.1), coalesce (§7.5)
   session waiter:            deliver: lane.command queue (inputId inwait_<sha256(waitId+eventId)[0:24]>)
                              then, in one transaction: claim (wait_id, event_id) + advance cursor
   person waiter:             in one transaction: feed row + claim + advance cursor
                              then, on a route: Lane.mirror once per covered turn, outbox.send once for the end line
```

- **Trigger.** The dispatcher keeps the set of children (and session waiters, §7.5) with active
  waits and listens to `hub.onEvent` (as `gateway.ts:837`); a committed event of such a session
  schedules a pump. The listener is only a wake-up: the pump reads the log, so a missed wake-up loses
  nothing.
- **Session waiters: at least once, exactly once in effect.** Deliver first, then claim and advance
  the cursor in one SQLite transaction (`wait_delivered(wait_id, event_id)`, as `watch_delivered`,
  `watch.ts:147`). A crash in between redelivers the same input id, which the lane answers
  `duplicate` (`lane.ts:1098`, and across a restart `lane.ts:1445`). A delivery that fails (lane
  unavailable) does not advance the cursor; it is retried after `waits.retry.firstMs` (5 s) doubling
  to `waits.retry.maxMs` (5 min) until the lane takes it or the wait ends.
- **Person waiters: the feed at least once, the channel at most once.** The feed row
  (`INSERT OR IGNORE` on `(wait_id, event_id)`), the claim and the cursor are written in one
  transaction; only then is the channel touched, once. The end line goes through `outbox.send` with
  `operationId: wait:<waitId>:<eventId>`; the outbox retries an attempt with its own backoff
  (`outbox.ts:199-200`), and whatever it settles (`delivered`, `rejected`, `unknown`) is final: a
  known operationId is never sent again (`outbox.ts:228-229`), and one an earlier process left in
  flight is settled `unknown` (`:234-236`, `recover` at `:255`, called at start, `gateway.ts:1213`).
  The mirror of a covered turn is claimed as `mirror:<turnId>` in the same way before `Lane.mirror`
  is called. One line: a crash between the transaction and the send loses that message on the
  channel; the feed (`aio notify`, `/waits`) still has it.
- **Start.** `WaitDispatcher.start()` (next to `WatchDispatcher.start()`, called at `gateway.ts:1210`)
  pumps every active wait from its cursor; this also covers what was committed while the gateway
  was stopping (the case `gateway.ts:5038` drops today).
- **Far behind.** A cursor more than `waits.replayWindowMs` (7 days) behind is not replayed event by
  event: only the child's current state is delivered.
- **Existing `agentEvent` watches** keep their current in-memory path in the first increments; the
  last increment moves them onto the same log-driven emitter (§14, step 6).

---

## 4. Registration

### 4.1 The record

```ts
// packages/protocol/src/wait.ts (new; exported from the index)
export const WaitEvent = Type.Union([Type.Literal('needs_you'), Type.Literal('turn'), Type.Literal('finished')]);
export const PersonRoute = Type.Union([ReplyRoute, Type.Literal('owner'), Type.Literal('none')]);
export const Waiter = Type.Union([
  Type.Object({ session: Type.String() }),
  Type.Object({ person: Type.String(), route: Type.Optional(PersonRoute) }),   // absent: `waits.person.route` (§6.1)
]);
export const Wait = Type.Object({
  id: Type.String(),                                   // wt_run_<runId> for run.start waits (§4.3); else wt_<random>
  child: Type.Object({ sessionKey: Type.String() }),
  waiter: Waiter,
  events: Type.Array(WaitEvent),                       // default: needs_you, turn, finished (a run never yields `turn`)
  until: Type.Union([Type.Literal('end'), Type.Literal('turn'), Type.Object({ inputId: Type.String() })]),
                                                       // default: 'end' for run: children, 'turn' for any other
  answerBy: Type.Union([Type.Literal('person'), Type.Literal('upstream')]),            // default 'person' (§8)
  madeBy: Type.String(),                               // 'run.start' | 'cli' | 'chat' | 'module:<id>' | 'agent:<sessionKey>' | 'host:<name>'
  createdAt: Type.Number(),
  state: Type.Union([Type.Literal('active'), Type.Literal('stopped'), Type.Literal('done')]),
  cursor: Type.Number(),                               // last child seq handled
});
```

On the child, for display and `explain`, a log notice (new code, additive):

```json
{"t":"notice","code":"waited_on","message":"main (agent session) waits on this session: needs_you, finished"}
```

`SessionInfo` (`packages/protocol/src/client.ts:182-197`) gains `waitedBy?: Waiter[]` and
`waiting?: number` (children this session waits on). `aio sessions` prints them; any display may.

### 4.2 Paths

| Path | Frame / call | Notes |
|---|---|---|
| Host `run.start` | `upstream?: Waiter`, `waitFor?: WaitEvent[]`, `answerBy?` (new optional fields on `RunStart`, `host.ts:420-459`); a host checks feature `waits` first (§11.1) | registered before the run's lane opens (`runs.ts:185`) |
| `aio run` | `--upstream <session key> \| me \| person:<id>`, `--detach` (= `--upstream me`, returns the run id at once), `--for needs_you,finished`, `--answer-by upstream`; blocking: a feed-only person wait | `runRequest`, `cli.ts:431-452`; `me` is CLI sugar: the CLI sends `{person: <local.principal>}` |
| `/run <agent> <text>` | chat command, owner only | §6.3 |
| Local `wait.add` | `{type:"wait.add", child:{sessionKey}, waiter?, until?, events?, answerBy?}`; `waiter` default: the local person, `route:"none"` | next to `watch.add` (`packages/kernel/src/local-server.ts:379-394`) |
| `aio input --notify` | `aio input --session <key> --notify [me\|<session>] <text>`: `wait.add {until:{inputId}}` with a client-chosen input id, then the input | the detached, durable form of `--wait` (`cli.ts:318-343`) |
| Host `wait.add` / `wait.remove` / `wait.resume` / `wait.list` | same body as local | a host may name any waiter (§4.4) |
| Module | `KernelContext.waits.register(child, waiter, o)` / `.remove(id)` / `.list(child?)` (new, next to `watches`, `module.ts:836-843`) | §4.4 |
| `agent_run` (when built) | the kernel registers `{session: caller}` from the tool call | no allowlist entry needed: the kernel registers it, not the model |

```json
→ {"v":1,"type":"run.start","id":"q1","runId":"r_42","agent":"dev","input":[{"type":"text","text":"Fix the flaky test"}],
   "upstream":{"session":"lark-bot:default:oc_7a1"},"waitFor":["needs_you","finished"]}
← {"v":1,"type":"result","id":"q1","ok":true,"value":{"runId":"r_42","sessionKey":"run:r_42","state":"started","wait":"wt_run_r_42"}}
```

### 4.3 Atomic with creation, idempotent when re-sent

- **Order in `run.start`.** After the existing checks and before `openRunLane` (`runs.ts:185`), the
  wait is upserted with id `wt_run_<runId>`. If it cannot be registered, the run is refused
  (`no_waiter`, with why) and no lane was opened. If `openRunLane` then fails, the wait is removed in
  the same `harness_unavailable` path. For `aio input --notify` the CLI does not send the input when
  `wait.add` fails.
- **Re-sent `run.start`.** The runId is the idempotency key (`runs.ts:146-156`): a running or ended
  run answers from the first request, and its answer carries the same `wait` id. As with the input,
  overrides and correlation, the first request's `upstream` holds; the upsert of an existing
  `wt_run_<runId>` changes nothing, so a re-send never makes a second wait.
- **`upstream` on the wire** is a `Waiter`, never `"me"`: a host connection must not be able to
  name "the local person" by a literal. The CLI turns `me` into `{person: local.principal}`
  (`config.ts:1151`). A person waiter needs nothing else: the feed always exists (§6.2), so a person
  wait never fails for lack of a route.
- `upstream.session` must exist (`not_found`) and must not be the child (`bad_upstream`), nor waited
  on, directly or transitively, by the child (`wait_cycle`; the graph walk stops at depth 16).

### 4.4 Who may name which waiter

| Caller | Child | Waiter |
|---|---|---|
| Local client (the local person) | any session | any session; `me`; any person (an owner's deployment) |
| Host connection | any session | any session; any person with a route the host may send to |
| Owner in a chat (`/run`, `/waits`) | runs they start; any session for `/waits stop\|resume` | themselves, on this chat |
| Module | only a session it opened itself (the kernel records the opener of `lanes.open`) | any session; the owner; a person whose route the module could `send` to (`module.ts:1040`) |
| Agent (model) | only through `agent_run`, its own children | itself |

One line: an agent cannot point notices at someone else, and a module cannot make itself the
waiter of sessions it did not open.

### 4.5 Ending, upstream ends first, limits

- **Covered turn done.** `until:{inputId}` and `until:"turn"` waits are `done` after that turn's
  `turn` (or the input's `input.rejected` / `input.cancelled`, delivered as `turn.completed` with
  `status:"failed"` and the reason). `until:"end"` waits are `done` after `finished`. Done waits are
  kept `waits.keepDoneMs` (7 days) for `wait.list` and `aio notify`, then pruned.
- **Upstream ends first.** In practice the upstream that ends is a run (`onRunEnded`,
  `gateway.ts:5018`; `endSession` has no callers). Its active waits, and any notice the dispatcher
  holds for it or that was still queued in its lane (the lane closes with its one turn, so a queued
  notice is cancelled, not consumed), go to the owner as a person waiter
  (`waits.onUpstreamEnded: "owner"`, default), with a `notice{code:"waiter_changed"}` in the child's
  log and a feed row for the owner. `"drop"` instead marks the wait `stopped` and puts
  `notice{code:"unwaited"}` in the child's log. A task run that must hear its child *inside* its one
  turn uses `child_status` (§8.3), not the queued notice.
- **Removal.** `aio wait remove <id>`, `/waits stop <id>`, a **Stop notices** button, `wait.remove`,
  or the module that registered it. Allowed to the waiter (the person, or the waiter session's owner),
  an owner, and the registrar.
- **Limits.** Waits do not count against `policy.watchLimit` (`packages/session/src/policy.ts`,
  unlimited by default; opt-in via config). `waits.maxChildren` is also unlimited by default; when
  configured, past it `run.start`, `wait.add`, and `wait.resume` answer `limit`. Because only runs
  end, an `until:"end"` wait on a persistent session stays active until removed; only modules that
  remove their own (§10) should make one.

---

## 5. Delivery to an upstream session

- **Queue, never steer.** `lane.command({type:"input", mode:"queue"})`: an idle upstream starts a
  turn; a busy one gets the notice after its current turn, as its own turn (IN-3,
  `INVARIANTS.md:111`). A steer would land in the middle of whatever the upstream is doing.
- **The input.** `inputId: inwait_<sha256(waitId+eventId)[0:24]>`, `content: [<event block, §3.1>]`,
  `replyRoute: homeRoute(upstream)` (`gateway.ts:4792`; null for an agent-only upstream, whose
  answer is then only in its stream), `channelContext: {wait, waitEvent, child}`, `origin` and
  `cause` as §7.1–§7.2.
- **Not triaged.** The kernel made this promise; `Policy.triage` is not asked and the `self` / CF-5
  downgrades (`watch.ts:893-898`) do not apply. A deployment that wants fewer notices sets
  `waitFor` or tells its agent to ignore them; nothing is dropped silently.
- **Profile (D5).** A notice never counts as the owner for identity, commands or resolving. Its turn's
  profile follows the chain's root: when `cause.rootPrincipal` (computed by `turnCause`,
  `loop-guard.ts:219-236`) is an owner, `Policy.plan` (`policy.ts:125-134`) plans the notice as it
  would plan that owner's input (`bypass` by default), so an orchestrator the owner started can act on
  what its child reported; otherwise `restricted` (ID-6 `INVARIANTS.md:514`), where tool approvals
  are auto-denied (`policy.ts:154`). `waits.noticeProfile: "root" | "restricted"` (default `"root"`).
  One line: with `"root"`, the child's text reaches a turn with the owner's tools; that child is one
  the owner's own chain dispatched.
- **Re-checked when it is delivered** (§7.5): a `needs_you` whose request is closed by the time the
  dispatcher would queue it is replaced by the child's current state.

---

## 6. Delivery to a person with no agent session

The common standalone case: someone types `aio run --detach …` in a terminal, or `/run dev …` in their
lark-bot DM, and walks away. They have no agent session that should be woken; they want a message.

### 6.1 On a channel (lark-bot, or any channel)

- **Route.** The waiter's `route`: a given route; `"owner"`: `ownerRoute()` (`gateway.ts:4779-4785`,
  the owner's DM with the bot); `"none"`: feed only. With no `route`, `waits.person.route` decides
  (default `"owner"`, which applies only when the person is an owner; anyone else is feed only).
- **The child's turn, in place, once.** Each covered turn is rendered on the route by the compositor,
  exactly as `run.start.observe` already does, with progress, request buttons, question forms and the
  final answer:
  - a `run:` child: `run.start` adds the route to the run's observe routes (`runs.ts:189-194`; the
    first is the input's reply route, the rest are mirrored at `:399-402`);
  - any other child: the dispatcher calls the existing `Lane.mirror(turnId, route)`
    (`lane.ts:452-458`) when it reads `turn.started` of a covered turn (claimed once, §3.3). No new
    lane seam.
- **`needs_you` is that card.** The child's request is on the mirrored card already. The waits
  resolver (§8.1) names the same route, and the lane does not add a route the turn already reaches
  (`lane.ts:1977-1984`), so there is exactly one card, rendered by the compositor with its buttons
  (`compositor.ts:313-319`) and question forms (`:646-653`). A tap on `req:` is located by request id,
  an `ask:` form by the session key inside its id (`question.ts:13-14`, `ingress.ts:519-520`); either
  resolves as the tapping person, and the lane re-checks eligibility (RQ-1). No new click handler, no
  bespoke card text.
- **The end line.** When the wait ends (the run's `finished`, or the covered turn's `turn` for
  `until:"turn"` / `{inputId}`), one plain line through the outbox as a `notice` (the schedules'
  path, `gateway.ts:4289-4311`), sent once (§3.3). It exists because an in-place card edit does not
  notify on most channels:

  ```text
  run:r_42 (dev) finished: completed. Done: the test now waits for the server. 3 files changed.
  ```

- **Digest line.** Past `waits.rate.perChild` (§7.6) the wait's events fold into one line per window,
  with a **Stop notices** button (`wait:<waitId>:stop`).
- **Rendering.** A channel without buttons shows the same text plus the command to type:
  `/waits stop wt_run_r_42`, or for a request, the `/answer` code the compositor already prints.

### 6.2 In a terminal

A durable feed per person, `wait_notices(principal, seq, at, wait_id, event_id, child, event json,
read_at)`, written for every person notice whatever the channel does. New CLI:

| Command | Does |
|---|---|
| `aio notify [--all] [--follow]` | prints unread notices (all with `--all`), oldest first, and marks them read; `--follow` keeps printing new ones |
| `aio wait <session key \| runId> [--for needs_you,turn,finished] [--timeout 30m] [--route owner]` | blocks until the child hits one of the events; prints it; exit 0 completed, 1 failed, 10 needs you, 124 timeout. Default `--for`: `needs_you,finished` for a run, `needs_you,turn` for any other session. Registers a person wait first unless one exists, so closing the terminal loses nothing; that wait is **feed only** unless `--route owner` is given, so watching in a terminal does not also ping the DM |
| `aio wait list [--child <key>] [--waiter <key\|me>]` | the waits, with state (`active`, `away`, `stopped`, `done`) |
| `aio wait remove <id>` / `aio wait resume <id>` | stop a wait; resume a stopped one (§7.3) |
| `aio answer <child> <requestId> (--allow \| --deny [why] \| --choose 1[,2] \| --text …)` | sends `resolve` as the local person (the same command `aio attach`'s `/approve`, `/deny`, `/choose` send, `attach.ts:27-29`) |
| `aio run` | blocking: a feed-only person wait; the CLI marks its rows read when it prints the end. `--detach`: a person wait on `waits.person.route`, returns at once |
| `aio input --notify` | §4.2 |

Inside `aio attach`, `/waits`, `/waits stop <id>` and `/waits resume <id>` work as in a chat (§6.3),
added to `ATTACH_HELP` and `parseAttachLine` (`attach.ts:23-33`, `:36-81`).

```text
$ aio run --agent dev --detach -- fix the flaky test
r_42 started; waiting: you (aio notify, aio wait r_42)
$ aio wait r_42
run:r_42 (dev) needs you: Rebase onto which branch?  1) main  2) release
  aio answer run:r_42 req_81 --choose 1
$ echo $?
10
```

Local frames: `notices.read {after?, all?}`, `notices.follow`, `notices.ack {upTo}` (feature
`waits` in hello). A display plugin may read the same frames; nothing requires one.

### 6.3 With only a chat (lark-bot)

Everything the terminal does for waits, a chat does too. The commands go in the kernel's table
(`commands.ts:21-30`), owner only (`Policy.control`); the buttons are kernel action ids handled where
`req:` clicks are (`ingress.ts:515-522`), allowed to an owner or the person waiter.

| Command / button | Does |
|---|---|
| `/run <agent> <text>` | starts a task run (`mode: task` agent) as the owner, with a person wait for the owner on this chat's route; the run's card appears here. With no agent named it lists the task agents; with none configured it says how to add one |
| `/waits` | the active waits whose waiter is you, and unread notices: child, events, state, id |
| `/waits stop <id>` | stop the wait (`state: stopped`, `notice{code:"unwaited"}` in the child) |
| `/waits resume <id>` | resume a stopped or tripped wait from its cursor |
| **Stop notices** (`wait:<waitId>:stop`) | on digest lines and the trip notice |
| **Resume** (`wait:<waitId>:resume`) | on the trip notice (§7.3) |

`/help` lists `/run` and `/waits`. A request on a mirrored card is answered by its own buttons, or
`/answer <code> <text>` where buttons do not render.

### 6.4 Dispatch and be told (the user-facing walkthrough)

This is the text `docs/CHANNELS.md` gains (with a pointer from `README.md` "Getting started").

Lark-bot only:

```text
you:  /run dev fix the flaky test
bot:  [card, updating]  dev · run:r_42 · working …
bot:  [same card]       Answer needed: Rebase onto which branch?  [main] [release]
you:  (tap) main
bot:  [same card]       Done: the test now waits for the server. 3 files changed.
bot:  run:r_42 (dev) finished: completed. Done: the test now waits for the server. 3 files changed.
you:  /waits
bot:  no active waits; 1 notice read today (run:r_42 finished)
```

Terminal only:

```text
$ aio run --agent dev --detach -- fix the flaky test
r_42 started; waiting: you (aio notify, aio wait r_42)
$ aio wait r_42                     # or come back later: aio notify
run:r_42 (dev) needs you: Rebase onto which branch?  1) main  2) release
  aio answer run:r_42 req_81 --choose 1
$ aio answer run:r_42 req_81 --choose 1
$ aio wait r_42
run:r_42 (dev) finished: completed. Done: the test now waits for the server. 3 files changed.
```

---

## 7. Loop safety

### 7.1 Never a person

A notice to a session is stamped by the kernel:

```json
{"kind":"system","principal":null,"evidence":"daemon","declared":"agent:dev",
 "via":"wait:wt_run_r_42:finished:run:r_42","adapter":"wait"}
```

It never clears pair counts (`isPersonHere`, `loop-guard.ts:194-196`), never counts as the owner for
identity (ID-6; its profile is D5, §5), and its text is an event block, not something someone said.
A person notice produces no input at all, so it cannot start a loop.

### 7.2 A cause, and which hop it carries

- The notice carries the child turn's chain (`causeFrom(childTurn, "internal")`,
  `loop-guard.ts:247-259`, for `chain`, `from`, `rootPrincipal`, `carried`), with **`hop` = the hop
  of the turn that dispatched the child**: the child turn's hop minus one, at least 0. A notice is the
  return of a call, not a new message (D6). An upstream that dispatches steps one after another, each
  on the previous notice, stays at its own hop; with +1 per leg (`causeFrom` adds one, `:253`) every
  round trip would add 2 and about 4 sequential steps would trip `maxHops` (8, `loop-guard.ts:54`)
  with no loop at all.
- Ping-pong (the upstream re-dispatches to the same child on every notice) is therefore bounded by
  the per-(waiter, child) rate limit and the persisted hard stop (§7.6), not by hops. A child that
  dispatches grandchildren still climbs: each dispatch is +1.
- `LoopGuard.check` (`loop-guard.ts:125-133`) hop-checks a `system` input only when
  `origin.adapter === "wait"` (today it returns before the hop check for every non-agent input).
  Other system inputs that carry a cause keep today's behaviour (core-slimming §5: defaults
  unchanged). IN-8's text changes accordingly.
- **Hop-checked, never pair-counted.** A notice's `peerKey` (`loop-guard.ts:60`) would be shared by
  all children of one agent; an orchestrator with many children would trip `pair.maxTurns` (10) on
  normal work. Rates are bounded per (waiter, child) instead (§7.6).
- One line: a chain that leaves agents-io (a host's `run.start` carries no cause) restarts at hop 0;
  the rate limit and hard stop bound it.
- This replaces agent-messaging's step-4 return (`docs/design/agent-messaging/README.md:236`:
  `RunEnded` comes back to the calling session as an input, one hop more): with waits, `agent_run`
  registers `{session: caller}` and the `finished` notice is that return, at the caller's hop.

### 7.3 A trip is visible, and undone with one tap

A notice stopped by the hop check or the hard stop is kept as context with a `loop_guard` notice
(as IN-8, `lane.ts:535-539`), the wait becomes `stopped`, the child's log gets
`notice{code:"unwaited"}`, and the owner gets a feed row and, on their DM, one line with buttons:

```text
Notices from run:r_42 to main stopped (loop guard: 30 in 60 min).  [Resume] [Stop notices]
```

**Resume** (`wait:<waitId>:resume`), `/waits resume <id>` and `aio wait resume <id>` do the same:
the wait is `active` again from its cursor and its rate counters restart. A person writing in either
session also resumes it. **Stop notices** leaves it `stopped`.

### 7.4 Which events

Only `needs_you`, `turn`, `finished`. `attention.changed` to `working` is produced by the upstream's
own input to the child; delivering it would answer every message with a notice.

### 7.5 Coalesce and re-check

- One delivery per `(wait, event id)`.
- **At most one undelivered notice per wait in the upstream's queue.** The pump holds the next one
  until the queued one is consumed or cancelled; while it holds, a newer event for the same wait
  replaces the held one (latest state wins; `needs_you` then `turn` becomes `turn`).
- **How the pump learns.** The dispatcher also follows each session waiter's log: `turn.started` whose
  `inputIds` contain the queued `inwait_…` id (consumed), or `input.cancelled` / `input.rejected`
  naming it (gone; for a run upstream that ended, §4.5). Either releases the held notice.
- **Re-check before queueing.** A `needs_you` whose request was answered, timed out or cancelled is
  dropped, or replaced by the child's state if it is now idle or done.
- One line: a `needs_you` already in the queue can be stale when the upstream's turn takes it (the
  person answered meanwhile); `child_answer` then returns `already_resolved` and the next notice
  carries the current state.

### 7.6 Rate limit, then a hard stop

| Key | Default | Past it |
|---|---|---|
| `waits.rate.perChild` | `{count: 10, windowMs: 900000}` per (waiter, child) | folded into one digest notice per window |
| `waits.rate.stopAfter` | `{count: 30, windowMs: 3600000}` per (session waiter, child) | the wait trips (§7.3); person waiters only get digests (they cannot loop) |
| `waits.rate.perWaiter` | `{count: 60, windowMs: 900000}` across children | digest |

Counters live in the waits tables, so a restart does not reset them (the loop guard's pair counts
are in memory, `loop-guard.ts:76`).

---

## 8. A child blocked on a question

### 8.1 Who is asked, by default

Today a child started by an agent or a host has no person: its questions are denied at once
(`policy.ts:136-145`) and `needs_you` never fires. With a wait, a kernel step runs **after** the
policy (it wraps the resolve chain at `gateway.ts:677`; a connected host with `resolve` is still asked
first) and changes only one kind of answer: an `auto` deny of a question, which is the "No reachable
person" case. A tool approval is changed only when the wait says `answerBy:"upstream"` and
`waits.answerKinds` contains `tool_approval`. Everything else stands: bypass auto-allow
(`policy.ts:146`), restricted auto-deny (`:154`), live delegations, module resolvers.

| Waiter | Resolver it substitutes |
|---|---|
| `{person}` | `{kind:"human", principals:[person], routes:[the person's route, if any]}` |
| `{session}`, `answerBy:"person"` | `{kind:"human", principals: owners, routes:[homeRoute(upstream) or ownerRoute()]}` |
| `{session}`, `answerBy:"upstream"` (opt-in, §8.3) | as above, plus `agents:["session:<upstream>"]` |

A person waiter whose route is the run's reply route is often already asked by the policy itself
(`policy.ts:139-143`: the input's principal on the reply route); the step only fills the gap. A
feed-only person waiter gets `routes:[]`, which `aio answer` and `aio attach` can answer. So the
child's question becomes `needs_you` (attention counts it, `attention.ts:24`), a person sees the card
(§6.1) or the feed row (§6.2), and a session upstream gets `agent.needs_you` with `answerable:false`:
it may tell its own person, or wait for the end.

### 8.2 What the upstream gets

The `agent.needs_you` block of §3.1: request id, kind, title, `expiresAt`, questions (text, header,
options, `multiSelect`), a short `inputPreview` for an approval, the child's last text, and
`answerable`. Within the 3500-character budget.

### 8.3 Opt-in: the upstream agent answers

Only when the owner set `policy.answerOnBehalf: true` (`config.ts:463`; the one switch for answering
in another's name, RQ-3) **and** the wait says `answerBy: "upstream"`.

- `HumanResolver` gains `agents?: string[]` (sessions whose agent may also answer); `ResolvedBy.kind`
  gains `"agent"` (`packages/protocol/src/requests.ts:51-66`, `:69-84`; both additive).
- `Lane.resolveCommand` (`lane.ts:2097-2121`) accepts an origin `{kind:"agent", declared:"session:<key>"}`
  when `<key>` is in `resolver.agents`, and records `by: {kind:"agent", id:"agent:<name>",
  via:"session:<key>"}`. A person may still answer; the first answer wins (RQ-1).
- **Tool module `tools.children`** (like `tools.watch`, `packages/daemon/src/tool-modules.ts:38-44`,
  registered by `bundle.ts`), config section `childTools: {enabled}` (default on, as the other tool
  modules), over new `KernelContext.waits.status` / `.answer`; the kernel keeps the mechanism.
  Tools: `child_status {child?}` (the caller's waited children: state, open requests, last text) and
  `child_answer {child, requestId, decision}`. `child_status` lets an upstream that waits on its child
  inside one turn (a task run, §4.5) see the question without the queued notice. Only questions by
  default; approvals too with `waits.answerKinds: ["question","tool_approval"]`.
- **Timeouts (RQ-2 unchanged).** A person's request times out after 10 minutes by default
  (`lane.ts:2062`). For `answerBy:"upstream"`, `waits.answerTimeoutMs` (30 min) becomes the
  request's timeout; the notice carries `expiresAt`; a late answer gets `already_resolved` or
  `unknown_request` (`lane.ts:2099`) and the tool says so. Timeout still means deny.

One line: an agent answering for a person is a decision only the owner can turn on, and the log
says an agent answered.

---

## 9. Agents the deployment does not host

There is no external-state API. An agent running somewhere agents-io does not host joins the way
host-executor phase 3 defines (§11.1, observe-only executor mode): the executor on that machine
announces the native session, and the host maps it to a hosted session `observe:<machineId>/<native>`
with its own log. From then on it is a child like any other (§3.2): waits, `aio wait`, `/waits` and
the feed work on it unchanged, with only a terminal or a chat.

- One line: until phase 3 ships, an agent the deployment does not host cannot be waited on; nothing
  is lost by waiting for the general mechanism, and the core gains no API whose only user would be a
  display.
- **Agents in terminal panes.** The executor's observe mode reads the machine's herdr directly
  (which session a pane holds, the agent's state, the screen, keys; observe-only §3.2 step 2a,
  OV-9), so blocked, stalled and done for those agents reach waits with no display installed
  (§3.2). It exposes the bound pane id (`session.bound.observe.pane`), so a display can put its own
  live terminal of that pane next to the session; it never provides that terminal or the pane tree
  itself (observe-only §9).
- **A machine with no executor (fallback only).** There, a display's plugin may ask its own node
  through a hub about the agents in that machine's panes and bring them in itself, outside the
  core: as a harness kind of its own (`HarnessModule`, `packages/protocol/src/harness-module.ts:113`)
  whose sessions are ordinary sessions with logs, on which it may register waits
  (`KernelContext.waits.register`, §4.2, §4.4). The wait machinery then sees an ordinary child; the core
  gains no external-state API and no knowledge of nodes or hubs. Where an executor runs, this path
  is not used.
- A display plugin that shows panes of its own keeps that view to itself; where an executor runs it
  does not feed waits.

---

## 10. Other systems and other designs

- **agents-io never schedules.** It does not decide when anything runs, retries runs, or picks
  machines. A scheduler (another system) that starts runs on a session's behalf passes
  `run.start.upstream` from its own plugin, or keeps waiting itself through `run.ended` as today.
  Either way the scheduler's code lives in its plugin; the core gains no scheduler concept. `/run`
  starts a run now, on the owner's word; it never schedules one.
- **agents-io keeps no memory.** Waits, cursors, claims and the feed are delivery state, pruned after
  `waits.keepDoneMs` (7 days); nothing is summarized or remembered for the agent.
- **Displays are optional.** A display plugin may show `waitedBy` / `waiting` from `SessionInfo`,
  read the person feed, or register waits for sessions it creates (`KernelContext.waits.register`).
  Everything in this design works with only lark-bot, or only a terminal; knowing that an agent in a
  terminal pane is blocked, stalled or done needs no display either (§3.2, §9).
- **The mailbox** (`docs/design/agent-mailbox/`) has `aio mail wait` (its §13, "block until something
  needs you"). One feed: the mailbox module registers `{person: owner, route:"none"}` waits with
  `events:["needs_you"]`, `until:"end"` on the `mailbox:<pal>` sessions it opens, and removes them
  when a pal is removed. Their requests then show in `aio notify` and `/waits`; `aio mail wait`
  returns on those feed rows and on its own items (drafts, held letters), which stay mailbox state.
  The mailbox keeps its own DM lines and cards, so `route:"none"` avoids a second ping.
- **agent-messaging** step 4 (`docs/design/agent-messaging/README.md:236`): its "`RunEnded` returns
  to the calling session as an input" is replaced by the `{session: caller}` wait (§7.2).

---

## 11. Protocol, config, CLI and chat commands

### 11.1 Protocol changes (all additive)

| Where | Change |
|---|---|
| `packages/protocol/src/wait.ts` (new) | `Wait`, `Waiter`, `PersonRoute`, `WaitEvent` |
| `host.ts:420-459` `RunStart` | `upstream?: Waiter`, `waitFor?`, `answerBy?`; `RunStartResult.wait?` |
| `client.ts` | frames `wait.add`, `wait.remove`, `wait.resume`, `wait.list`, `notices.read`, `notices.follow`, `notices.ack`; `SessionInfo.waitedBy?`, `waiting?` |
| `events.ts` `notice.code` | `session_ended`, `waited_on`, `waiter_changed`, `unwaited` |
| `requests.ts` | `HumanResolver.agents?`; `ResolvedBy.kind` `"agent"` |
| `module.ts` `KernelContext` | `waits {register, remove, list, status, answer}` |
| Action ids | `wait:<waitId>:stop`, `wait:<waitId>:resume` (kernel-owned, like `req:`) |
| Feature | `waits` in the daemon's hello features. An older daemon **ignores** unknown `run.start` fields (`host.ts:432-433`) and would run the work with no waiter, so the client checks the feature: the CLI reads it from `hostClientHello` (`cli.ts:211-221`; `runCmd` switches to it from `hostClient`, `:479`) and `aio run --detach`, `--upstream`, `aio input --notify` and `aio wait` refuse on a daemon without it ("this daemon has no waits; upgrade it"); blocking `aio run` runs as today with a one-line note. A host does the same before sending `upstream` |
| Docs | `docs/HOSTS.md` (run.start fields, wait frames, the feature check), `docs/CHANNELS.md` (person notices, `/run`, `/waits`, the §6.4 walkthrough "Dispatch and be told"), `README.md` (a pointer from "Getting started"), `docs/INVARIANTS.md` (WN group, IN-8 and RQ-3 amended) |

### 11.2 Config (section `waits`, every key optional)

```jsonc
"waits": {
  "events": ["needs_you", "turn", "finished"],               // default for a wait that names none (a run never yields `turn`)
  "person": { "route": "owner" },                            // "owner": an owner's notices go to their DM; "none": feed only
  "noticeProfile": "root",                                   // or "restricted" (§5, D5)
  "onUpstreamEnded": "owner",                                // or "drop"
  "answerTimeoutMs": 1800000,                                // answerBy "upstream" only
  "answerKinds": ["question"],                               // add "tool_approval" to let an upstream approve
  "maxChildren": 100,
  "lastTextChars": 1000,
  "eventBudgetChars": 3500,
  "retry": { "firstMs": 5000, "maxMs": 300000 },             // session waiters only
  "rate": {
    "perChild":  { "count": 10, "windowMs": 900000 },
    "stopAfter": { "count": 30, "windowMs": 3600000 },
    "perWaiter": { "count": 60, "windowMs": 900000 }
  },
  "replayWindowMs": 604800000,
  "keepDoneMs": 604800000
},
"childTools": { "enabled": true }                            // the tools.children module (§8.3)
```

`policy.answerOnBehalf` (existing, default false) gates §8.3. With no `waits` section, every default
above applies: zero config.

### 11.3 CLI and chat summary

- CLI: `aio run [--upstream <key|me|person:id> | --detach] [--for …] [--answer-by upstream]`,
  `aio input --notify [me|<key>]`, `aio wait <child> [--for …] [--timeout …] [--route owner]`,
  `aio wait list|remove|resume`, `aio notify [--all] [--follow]`, `aio answer <child> <requestId> …`.
  `aio sessions` gains a `waited by` column.
- Chat (owner only) and `aio attach`: `/run <agent> <text>` (chat), `/waits`, `/waits stop <id>`,
  `/waits resume <id>`; buttons **Stop notices** and **Resume**.

---

## 12. Invariants (new group WN)

| Id | Promise |
|---|---|
| WN-1 | A session created through `run.start {upstream}`, `aio run`, `/run`, `wait.add`, `KernelContext.waits.register` or `agent_run` has an active wait from before its first input is queued, or is not created (`no_waiter`). A re-sent `run.start` makes no second wait |
| WN-2 | Every event of §3.1 committed in a waited child's log reaches its waiter, across crashes and restarts, unless the wait is removed, stopped or done: a session waiter exactly once in effect (deterministic input ids; cursor advanced only after delivery); a person waiter as exactly one feed row, and on a channel at most once |
| WN-3 | A notice to a session is queued, never steered, and is `system` with a `cause`; it never counts as a person, nor as the owner for identity, commands or resolving |
| WN-4 | A notice carries the dispatching turn's hop, is hop-checked (IN-8) and never pair-counted; past the rate hard stop the wait stops, visibly, and one tap resumes it (§7.3) |
| WN-5 | Only `needs_you`, `turn`, `finished` are delivered; a run yields no `turn` |
| WN-6 | A waited child's question is never auto-denied for lack of a person; other policy answers are unchanged; an agent answers only with `policy.answerOnBehalf` and `answerBy:"upstream"`, recorded as `by.kind:"agent"` |
| WN-7 | A person waiter on a route gets one rendering of each covered child turn there (no second card for a request) and one end line |
| WN-8 | Every wait can be listed, stopped and resumed from a chat (`/waits`, buttons) and from a terminal (`aio wait …`), with no display |

---

## 13. Tests

Targeted, from source; the full suite runs in hosted CI.

- **Unit, `packages/session/test/wait.test.ts`.** Derivation: `request.opened` with a `human`
  resolver → one `needs_you`, with `auto` → none; a second `request.opened` for the same request →
  no second notice; `turn.completed` → `turn`, repeated → one; a `run:` child yields `finished` with
  `lastText` and `exitCode`, no `turn`; `notice session_ended` → `finished`. Coalesce: `needs_you` then
  `turn` while one is held → one `turn`. Re-check: request resolved before queueing → dropped. Budget:
  a 20 kB last text and 30 options fit 3500 characters, valid JSON.
- **Durability.** Session waiter: crash after delivery before the cursor → the same input id, lane
  answers `duplicate`; crash before delivery → delivered after restart; lane unavailable → retried
  with backoff, cursor unchanged; gateway stopping mid-event → delivered at the next start; cursor
  older than `replayWindowMs` → one current-state notice. Person waiter: an outbox settlement
  `rejected` or `unknown` (and an in-flight mark recovered at start) → the feed row exists and the
  send is not repeated.
- **Loop guard, `packages/session/test/agent-messaging.test.ts` (new cases, `#WN-4 #IN-8`).**
  Sequential orchestration (an upstream dispatching 10 steps, each on the previous notice) never
  trips `maxHops`; parent ↔ child ping-pong trips `stopAfter`, the trip persists across a restart;
  a notice whose chain is already past `maxHops` is stopped; a non-wait system input with a cause is
  not hop-checked; 50 children of one agent do not trip `pair.maxTurns`.
- **Registration, `packages/daemon/test/waits.test.ts`.** `run.start {upstream}` → wait before the
  lane opens (`#WN-1`); a re-sent `run.start` → one wait, same id; `openRunLane` failing → no wait
  left; unknown upstream → `not_found`; self → `bad_upstream`; A waits on B waits on A →
  `wait_cycle`; over `maxChildren` → `limit`; `"me"` in a host frame → `bad_request`.
- **Upstream ends.** A `run:` upstream ending with a notice queued in its lane → the wait and the
  notice go to the owner (`waiter_changed`, feed row); `onUpstreamEnded: "drop"` → `stopped`,
  `unwaited`.
- **Person delivery.** With a fake channel: the owner's DM gets the mirrored card for the run's turn
  and one end line; the request on it has one card, not two; its buttons and question form resolve
  the child's request as the tapping person; a non-owner's tap → `not_eligible`; a persistent child
  with `until:"turn"` is mirrored once and the wait is `done` after that turn; `waits.person.route:
  "none"` → feed only; past `perChild` → one digest line with **Stop notices**.
- **Chat and buttons.** `/run dev …` → a run with a person wait on this route; `/waits` lists it;
  `/waits stop` → `stopped`; trip → the line with **Resume**, the tap and `/waits resume` resume from
  the cursor; a non-owner's `/waits` is an ordinary message; the same `/waits` lines in `aio attach`.
- **CLI.** `aio wait` exit codes 0, 1, 10, 124; `aio wait` registers a feed-only wait (no DM) unless
  `--route owner`; blocking `aio run` registers a feed-only wait and marks it read at the end; `aio
  notify` marks read; `aio answer --choose` resolves; `aio input --notify` registers before sending;
  `until:{inputId}` with a rejected input → `turn` with `status:"failed"` and the wait `done`; a daemon
  without feature `waits` → `aio run --detach` refuses.
- **Questions.** A run child's question with a session waiter is asked of the owner (not denied); a
  restricted-profile approval with a waiter stays auto-denied; with `answerOnBehalf` off,
  `child_answer` → `not_eligible`; on with `answerBy:"upstream"` → resolved, `by.kind:"agent"`; late
  answer → `already_resolved`.
- **Executors.** With the two-process setup of host-executor §12.3: a child on the executor completes
  → the waiter is told; the executor link cut mid-turn → one notice after resume, no duplicate.
- **Observed children (with observe-only increment 1c).** With the observe e2e setup and a fake
  `herdr` binary, no display and no node: the herdr status turning `blocked` with no parseable menu →
  one `needs_you` for the executor's choiceless request (`answerable:false`, no options); a card
  opening afterwards → the choiceless request resolved, its held notice dropped, the card's
  `needs_you`; `session.state stalled` → one `needs_you` with `request:null`, `state:"stalled"`; the
  terminal agent exiting → `finished`; a resume of it afterwards → no notice on the ended wait;
  replay after a restart → no second notice.

---

## 14. Increments

Each ships alone and is useful alone; the first two make the terminal-only and the lark-only
deployments complete.

1. **Terminal-only, complete.** `wait.ts` schema, `waits` / `wait_delivered` / `wait_notices`
   tables, `WaitDispatcher` with the log cursor (`turn` and `finished`, the `session_ended` notice),
   `wait.add` / `wait.list` / `wait.remove` / `wait.resume`, feature `waits` and the CLI's check,
   `aio wait`, `aio notify`, `aio wait list|remove|resume`, `aio run --detach`, blocking `aio run`
   with a feed-only wait, `aio input --notify`, `run.start` wait ids `wt_run_<runId>`, `/waits` in
   `aio attach`. Docs: the terminal half of §6.4. WN-1 (CLI paths), WN-2 (person), WN-8 (terminal).
2. **Lark-only, complete.** Owner's DM default, the run observe route and `Lane.mirror` for other
   children, the end line through the outbox (at most once), `needs_you` derivation, the waits
   resolver step for person waiters (questions), `/run`, `/waits`, digest lines with **Stop notices**,
   `aio answer`; the observed-child derivation of §3.2 (`stalled` as `needs_you`), which pays off
   once observe-only increment 6 (stalled) ships; blocked children need nothing here beyond the
   request rule, once observe-only increments 1b and 1c ship. Docs: the lark half of §6.4, `CHANNELS.md`. WN-6 (person), WN-7, WN-8 (chat).
3. **Session waiters.** `run.start.upstream`, queued system notices with `cause` at the dispatching
   turn's hop, the hop check for `adapter:"wait"` inputs, the notice profile (D5), event restriction,
   hold/coalesce/re-check by following the upstream's log, rate limit and hard stop with **Resume**,
   `SessionInfo.waitedBy`, hand-over to the owner when a run upstream ends. IN-8 amended, WN-3..WN-5.
4. **Modules.** `KernelContext.waits.register` with the opener check; the mailbox registers its
   sessions; `agent_run` registers when it is built.
5. **Upstream answers (opt-in).** `HumanResolver.agents`, `ResolvedBy` `agent`, the `tools.children`
   module, `answerTimeoutMs`. RQ-3 amended, WN-6 complete.
6. **One emitter.** Existing `agentEvent` watches read from the same log-driven emitter; the
   fire-and-forget fan-out in `emitAgentEvent` (`gateway.ts:5037-5091`) is retired.

---

## 15. Decisions (taken under the ease-of-use direction)

Taken as recommended (2026-12-04): function and ease of use first.

| # | Question | Decision |
|---|---|---|
| D1 | Does `aio run` (blocking) also register a person wait, so a killed terminal still gets told? | Yes, feed only (no DM); the CLI marks its rows read when it prints the end. One line: one row per blocking run, and Ctrl-C loses nothing. |
| D2 | Default person route for an owner: their DM, or the feed only? | DM (`waits.person.route: "owner"`), except waits `aio wait` registers, which are feed only. One line: an owner who dispatches a lot gets a card per run in the DM; `--for` / `/waits stop` trims it. |
| D3 | When the upstream ends first: hand to the owner, or drop? | Hand to the owner. |
| D4 | Should `answerBy:"upstream"` also allow tool approvals by default? | No: questions only; approvals by `waits.answerKinds`. |
| D5 | What profile does a notice turn run under? | The chain root's (`waits.noticeProfile: "root"`): an owner-rooted orchestrator keeps the owner's tools when its child reports. One line: the child's text reaches a turn with the owner's tools; `"restricted"` makes it text-only. |
| D6 | Which hop does a notice carry? | (a) The dispatching turn's hop (a return value); ping-pong is bounded by `stopAfter`. One line: the alternative, +1 per leg with a higher hop limit for wait chains, stops honest sequential work sooner and still needs the rate limit. |
| D7 | Add `/run` to the kernel's chat commands now, or wait for `agent_run`? | Now (increment 2): without it a lark-only deployment can be told but cannot dispatch. |

---

## Review notes (2026-12-04)

Every finding of the review was checked against the code and applied, except where noted.

| Finding | Change |
|---|---|
| H1 retries never resend | §3.3: person waiters write feed row, claim and cursor in one transaction, then send once; backoff only for session waiters; WN-2, §13 |
| H2 card posted twice | §6.1: the turn mirror (`run.start.observe`, `Lane.mirror`) renders the child's turn; the lane skips a route the turn reaches; bespoke card removed; WN-7 |
| H3 external sources need a display | §9 rewritten: observe mode only; `waitSources`, `wait_external`, old WN-7 and old increment 6 dropped |
| H4 lark-only cannot manage waits | §6.3: `/run`, `/waits`, **Resume** / **Stop notices**; §7.3, §11.3, §13, WN-8, D7 |
| H5 older daemon "refuses" | §11.1: it ignores the fields; the CLI and hosts check feature `waits` |
| M1 re-sent `run.start` | §4.3: `wt_run_<runId>`, idempotent upsert before `openRunLane`. Deviation: no waiter hash in the id; the first request's `upstream` holds, as its input does (`runs.ts:148`). The review's `runs.ts:301-302` is the ended-run frame reader; the idempotent paths are `runs.ts:146-156` |
| M2 runs notify twice | §3.1: a run yields no `turn`; `finished` carries `status`, `exitCode`, `lastText` |
| M3 persistent sessions never end | §3.1, §4.1, §4.5, §6.2: `until:"turn"` default off runs; `aio wait` defaults per child kind |
| M4 ids re-notify | §3.1: `needs_you:<child>:<requestId>`, `turn:<child>:<turnId>` |
| M5 resolver ahead of policy | §8.1: a fallback after the policy, only for the "No reachable person" deny (approvals only with `answerKinds`) |
| M6 `maxHops` vs sequential work | §7.2, D6: the dispatching turn's hop; hop check only for `adapter:"wait"` |
| M7 `run:` upstream | §4.5: hand-over at the run's end; `child_status` inside one turn |
| M8 queued notice staleness | §7.5: follow the upstream's log; staleness accepted in one line |
| M9 `"me"` on the wire | §4.2, §4.3: CLI-only sugar |
| E1–E5 | D1 flipped and W1 rephrased; `aio wait` feed only; one event vocabulary; D5; `{count, windowMs}` |
| Architecture | `tools.children` module (§8.3); mailbox and agent-messaging overlap (§10, §7.2) |
| Docs, tests, references | §6.4 walkthrough; §13 cases added; `lane.ts:1098`, `module.ts:948`, `ingress.ts:519-520` / `question.ts:13-14`, `watch.ts:873`, `executor_away` origin, plain session key in §4.2 |
| Owner boundary ruling (2026-12-04) | Boundary paragraph; W9; §3.1 `needs_you` row and §3.2 observed children (blocked via herdr read by the executor, stalled, exit → `finished`; no display needed); §9 rewritten (pane agents through observe mode and herdr, the pane-id join, the node-through-a-hub path only as a no-executor fallback in a display's plugin); §10 displays bullet; §13 observed-children cases; §14 increment 2 |
| Review of the boundary revision (2026-12-04) | §3.1, §3.2: blocked with no card is a choiceless request from the executor (the lane drops a harness `requires_action`), so the `requires_action` derivation, its `request:null` shape and "durable" are gone; only `stalled` is derived. §3.1: `finished` also from an observed binding closing (exit, forget); a later resume does not undo it. §13 observed-children cases and §14 increment 2 follow |

## Increment 1 as built (2026-12-04)

Terminal-only, complete (§14 item 1). Invariants WN-1 (CLI paths), WN-2 (person), WN-8 (terminal)
in `docs/INVARIANTS.md` §14b; protocol in `docs/HOSTS.md` §4.15; the walkthrough in
`docs/CHANNELS.md` §4.

| What | Where |
|---|---|
| Schema `Wait`, `Waiter`, `PersonRoute`, `WaitEvent`, `WaitUntil`, `WaitNotice`, `NoticesReadResult` | `packages/protocol/src/wait.ts` |
| Tables `waits`, `wait_delivered`, `wait_notices`; `WaitDispatcher` (log cursor, `turn`, `finished`) | `packages/session/src/wait.ts` |
| Who may name and manage a waiter, frames, `session_ended`, settling runs of an older daemon | `packages/kernel/src/waits.ts`; `runs.ts` (`registerWait` before `openRunLane`, `runWaitId`, `settled`) |
| CLI: `aio wait`, `aio wait list\|remove\|resume`, `aio notify`, `aio run --detach`, blocking `aio run`, `aio input --notify`; `/waits` in `aio attach` | `packages/daemon/src/cli.ts`, `attach.ts`, `wait-format.ts` |

Where it differs from the text above, and why:

- **No `notices.follow` frame.** `notices.read` takes `waitMs` (a long poll, at most 60 s), which
  `aio notify --follow` and `aio wait` loop on: nothing is pushed on a connection that may be gone,
  and a reconnect needs nothing but `after`.
- **`aio input --notify` is a flag** (the local person); naming a session waiter comes with session
  waiters (increment 3). A session waiter anywhere (`run.start.upstream`, `wait.add`) is answered
  `unsupported` and nothing runs, rather than accepted and never delivered.
- **The CLI learns who "me" is from the daemon** (`notices.read { limit: 0 }` answers `person`), not
  from its own config, which may differ from the daemon's.
- **`aio wait` shows unread rows first, where they answer the question.** A run started with
  `--detach` that ended before `aio wait` ran is printed from the run's own wait (and marked read),
  not told twice; so is the turn of an input sent with `--notify`. An older unread turn of a session
  is not "this" turn: `aio wait` waits for the next one and leaves that row to `aio notify`. A row
  told more than a minute ago is printed with a line saying when. A wait on a run that ended earlier
  reads the run's log from its start, so it is told how the run ended.
- **`aio wait` reuses your active wait on the child**; a `--route` or `--for` that differs is named
  on stderr (they apply to a new wait only).
- **A daemon restart is not a failure.** `aio wait` and `aio notify --follow` reconnect (for up to a
  minute) and go on with the same wait after the last row seen. Exit codes: 0 completed, 1 failed,
  124 `--timeout`, 69 no daemon or one without feature `waits`, 75 `limit`.
- **Unread rows are not pruned.** `keepDoneMs` applies to read rows (from when they were read) and to
  done waits with no unread row; an unread row, and its wait, stay until read, so a person away
  longer than a week still finds how the run went. Read, it is delivery state like the rest.
- **A blocking `aio run` never fails for want of a wait.** Past `maxChildren` it runs without
  `upstream`, with one line on stderr (blocking runs had no limit before waits).
- **`aio input --notify` whose input is refused before the log** (`client.input` fails: no
  `input.rejected` would end the wait) stops the wait it registered.
- **`aio run --detach` on a run that is going already** gives you a wait of your own (`wait.add`)
  when you are not an active waiter on it: the first `run.start`'s waiter holds for `wt_run_<runId>`.
- **The event that ends a wait is always told**, whatever `events` says (the end line of §6.1 is
  sent for the same reason); other events not asked for only move the cursor.
- **Additive fields** beyond §4.1: `Wait.endedAt` (for pruning after `keepDoneMs`), `WaitNotice.final`
  (the wait ended with it) and a `rejected:<child>:<inputId>` event id (an input refused before any
  turn, delivered as `turn` with `status: "failed"`).
- **No `waits` config section yet**: every default of §11.2 that increment 1 uses is built in
  (7 days kept, 100 active waits per waiter, 1000 characters of `lastText`). `waits.person.route`
  matters only once a channel is told (increment 2); a person waiter's absent `route` is stored as
  absent and resolved then.
- **No `waited_on` / `unwaited` notices in the child's log yet**: writing to a `run:` log before
  its run starts would make it look as if it ran (`runs.ts`: a non-empty log means "ran before").
- **`needs_you` is not derived yet** (increment 2), so `aio wait` never exits 10 today; the far-behind
  rule (`replayWindowMs`) is not applied: a person's feed gets every event, one row each.

## Increment 2 as built (2026-12-05)

Lark-only, complete (§14 item 2). Invariants WN-6 (person), WN-7, and the chat paths of WN-1, WN-2
(`needs_you`) and WN-8 in `docs/INVARIANTS.md` §14b; protocol in `docs/HOSTS.md` §4.15; the lark
half of the walkthrough in `docs/CHANNELS.md` §2 ("Dispatch and be told, lark only"), the terminal's
`needs_you` / `aio answer` lines in §4.

| What | Where |
|---|---|
| `WaitNoticeBlock.request` / `state` / `message`, `waitActionId`, `parseWaitActionId` | `packages/protocol/src/wait.ts` |
| `needs_you` (`request.opened` with a `human` resolver; any child's `stalled`), `WaitChannel` (mirror once, end line once, digest past the rate), table `wait_rates`, `waitNoticeLine` | `packages/session/src/wait.ts` |
| Route resolution (`waits.person.route`), the resolver step, `/waits` and the `wait:` buttons, a wait added mid-turn covering that turn | `packages/kernel/src/waits.ts` |
| The run's mirror route (`registerRun` answers `route`, `Runs.start` mirrors it), `/run`, `mirrorForWait`, `sendWaitLine`, the lanes' `routeOf`, `onAction` for `wait:`, command replies with buttons | `packages/kernel/src/runs.ts`, `gateway.ts`, `commands.ts` |
| Config section `waits` (`person.route`, `rate.perChild`) | `packages/kernel/src/config.ts` |
| `aio answer`, `aio wait` exit 10 with the line saying how to answer | `packages/daemon/src/cli.ts`, `wait-format.ts` |

Where it differs from the text above, and why:

- **The person route of a run is a mirror, never the input's reply route.** `aio run --detach`
  gives the run no reply route; making the owner's DM its reply route would make the input's
  principal (the local person) the one the policy asks, and a local person whose id is not the
  owner's chat identity could not answer the card. As a mirror, the policy finds nobody and the
  waits step asks the waiter, and every owner when the waiter is one (next point).
- **An owner who waits answers as any owner.** The resolver step's `principals` are the person
  waiters, plus every owner (`policy.owners` and the local person when labelled owner) when a
  waiter is an owner: the local person and the owner's chat identity are often different ids.
- **The resolver step names routes by key; the lanes resolve them.** A lane's `routeOf` (and a run
  lane's, which had none) knows the owner's DM and the routes of the person waits on its session,
  so a question the step asks gets its card where the turn does not reach yet. Where the turn is
  mirrored there already, the lane still adds an `approval` delivery (`Lane.mirror` does not enter
  the lane's own turn deliveries; changing that would widen what output tools may reach); the
  compositor tracks one rendering per (turn, route), so there is one card (WN-7).
- **A wait added while the child's turn runs reads from that turn's start** (`until` `turn` or
  `end`, not `{inputId}`): the running turn is the covered one, so it is mirrored at once and a
  question it already asks is told. Looked for among the child's last 4000 events.
- **`needs_you` does not move the cursor**; the claim deduplicates it. A request already resolved
  in the part of the log a pump reads is not told (the re-check of §7.5, for person waiters).
- **Digest: one line per window, when the window is first exceeded**, saying how many and with
  **Stop notices**; the folded events themselves are in the feed (`/waits`, `aio notify`), not
  listed in the line. A line at the window's end would need a timer per (waiter, child); the feed
  has every row. Only `waits.rate.perChild` is applied; `perWaiter` and `stopAfter` come with session
  waiters (increment 3). The end line is never folded.
- **On a channel, `needs_you` with a request is the mirrored card, not a line**; a stalled observed
  child (no card) gets a line (within the rate).
- **`answerable` is computed**: `true` when the waiter is among the request's `principals` (the
  resolver step lists the person waiters, and every owner when one is an owner), the only case
  where the lane lets it answer. `aio wait` prints the `aio answer` line only then; otherwise it
  says the question is answered on its card where it was asked (a `/run` from a chat asks that
  chat identity, not the local person).
- **A person who is neither an owner nor a host** waits only as themselves, in the feed only (a
  route object is `forbidden`), and only on a session they may operate (`Policy.control`, else
  `forbidden`): a route would mirror the child's turns and send its end there, and a person waiter
  is asked the child's questions (WN-6). Owners and hosts name any waiter and route, as in
  increment 1; the end and digest lines on such a route are not checked by the outbound policy.
- **The local `wait.add` default stays feed only** (`route:"none"`, §4.2): `aio input --notify`
  does not ping the DM. `aio run --detach` on a run that is going already registers you with no
  route, so `waits.person.route` applies as it does for the run's own wait.
- **Stopping a run's wait does not take its card off the DM**: the run's mirror route is set once
  when the run starts (`Runs.start`); stopping stops the end line and the question routing only.
  Taking a mirror back off a lane is a larger change, left for later.
- **A Stop button on a wait that already ended** (an old digest line or `/waits` reply) answers
  "Wait <id> already ended." and changes nothing.
- **`/waits` lists stopped waits too** (with **Resume**), marks the unread rows it shows read (as
  `aio notify` does), and for an owner shows every owner's and the local person's waits.
- **No trip notice yet**: a wait stops only when someone stops it (button, `/waits stop`, `aio wait
  remove`); the hop check and the hard stop that trip a wait, and their line with **Resume**, come
  with session waiters (increment 3). The **Resume** button is on `/waits`'s stopped waits.
- **`/run` makes run ids `r_<10 hex>`** and gives its `run.ended` to no host: the run was not a
  host's, and the chat hears its end from the wait.
- **`aio answer --choose`** takes `;` between questions (`1;2,3`); `--text` is the answer to a single
  question, or a JSON object by question id for several. It reads the request from the child's
  log; one already resolved is exit 1.
- **Not done here**: `SessionInfo.waitedBy`, the `waited_on` / `unwaited` notices in the child's log
  (as increment 1), `replayWindowMs`.

