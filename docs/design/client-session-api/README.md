# What a client can rely on: capabilities, history, item output, unconfirmed sends, queue edits

> Status: design (2026-12-05), revised after review the same day. §1's first increment is built (2026-12-05;
> as built: §1.5, docs/HOSTS.md §4.18, INVARIANTS CL-1); nothing else here is implemented.
> Written against `origin/main` at `9677262`; every `file:line` below was read then. Nothing was run.
> Inputs: a study of two MIT-licensed agent clients (an open-source agent desktop and an open-source
> agent web app). Their mechanisms are described here in agents-io's own terms; no code is taken.
> The proposed invariant group is **CL** (client surface, §7).

agents-io's clients are the CLI (`aio attach`, `aio input`, `aio sessions`), the chat channels
(lark-bot cards and `/commands`), the console's `/ws` (the local socket's frames, `packages/console/src/console.ts:72`)
and any display plugin that speaks the client protocol (`packages/protocol/src/client.ts`). This page
designs six additive improvements to what they get from a session. Each works standalone, with zero
config, from the terminal and from a chat (one exception awaiting the owner's ruling: §2); a display
gets the same frames and needs nothing else.

**Architecture guard.** Nothing here moves ownership. The lane stays the only writer of a session's
log and the only owner of its queue (`packages/session/src/lane.ts:326-336`); channels render;
harness adapters translate; displays show. agents-io schedules nothing new (no "send later", no
"resume when the quota resets") and keeps no memory beyond the session log it already keeps: history
reads that log, item output is part of it and goes with it. Every wire change is additive: new
optional fields, new frame types, new event bodies; a client that knows none of them sees what it
sees today. Each improvement has a feature name; a client checks it before using it (§0.1).

**Who reads what (applies to every new frame below).** Client frames on the local socket and the
console's `/ws` serve the owner, hosts and the console. Those readers are never withheld (U20,
`packages/session/src/withhold.ts:1-28`: "The host's own subscription is never withheld"), and the new
frames give them exactly what `subscribe` gives them: the tier and visibility the caller names, never
`internal`. That is parity with `subscribe`, not protection: the caller chooses its tier. A backend key
gets `forbidden` for every new frame, as for every client frame today (PB-1, `packages/kernel/src/local-server.ts:363-368`).
Withholding applies only to external readers: `KernelContext`'s external view
(`packages/kernel/src/external-view.ts:30-50`) and the external MCP endpoint. Nothing on this page is
exposed to them. If a later step exposes history or item output through `KernelContext`, it must use
the `replay()` gate, which is ordered: after the first `checking` event everything waits
(`external-view.ts:44-47`). So an item is refused, or waits, while **any** event at or before its seq is
withheld, not only its own event. Chat paths (`/history`, the queue card, "Full output") are sends to a
conversation: they go through the normal outbound path (DL-5 destination, DL-7/U20 exit check) and show
only what that conversation already had (§3.3, §4.3, §6.3).

## 0. Summary

| # | Feature name | What changes on the wire | CLI | Chat (lark-bot) | What a display gets |
|---|---|---|---|---|---|
| 1 | `session.caps` | `SessionInfo.caps`, the same on `subscribe`'s answer; `client.features` frame | `aio sessions` column and new `--json`, `aio attach` header and `/help` | `/status` "Can:" line; buttons only where honoured | hides what cannot be done, from one typed object, never from harness names |
| 2 | (maintainer tool) | none | `aio debug record <session>`, `aio debug scan` | **none: exception to the "CLI and chat path" rule, awaiting the owner's ruling** (§2.3) | fixtures of real sessions for its own tests |
| 3 | `session.history` | `session.history` frame; `epoch`, `floor`, `start`, `reason` on `subscribe`'s answer | `aio history`, `aio attach --history <turns>`, `/more` | `/history [n]`: this chat's own turns, the rest as a count | pages back without holding the whole log; knows when its cache is void and why |
| 4 | `item.get` | `result.bytes` / `cut` / `kept` on items (also at card tier, `preview` blank); `item.get` frame | `aio item <id>`, `/output n` in attach | "Full output" button on the route the turn went to, `/output n` | small transcripts; whole output on demand |
| 5 | `input.status` | `input.status` frame; `now` on a replayed input answer | `aio input` prints `unconfirmed`, exit 75; `aio explain <inputId>` | the ack reaction is the confirmation; `/status` lists input states | a named third state for a send, and one call to settle it |
| 6 | `queue.ops` | `queue.list` frame; `input.edit`, `input.move`, `input.now`, `input.cancel` commands; `queue.reordered`, `input.steered` events; `replaces` on `input.admitted` | `aio queue list\|edit\|move\|now\|cancel` | one queue card per chat (this chat's inputs; the rest as a count); `/queue …` | a visible, editable queue under the composer |

Order of the increments: §1, then §3 (§2 reads through it), then §5, §6, §4, §2 (§8). Dependencies:
§2 needs §3's first step; §6's chat buttons need §1's caps; §4's first step must settle the `native`
budget (§4.2) in the same PR.

### 0.1 How a client finds out what the daemon speaks

Today the feature list goes only to a host that says `host.hello` (`packages/kernel/src/host.ts:951-988`,
`packages/protocol/src/host.ts:1083-1087`). A plain local client, the console's `/ws` and the CLI say no
hello, and learn of `client.opId` only by looking at an answer (docs/HOSTS.md §4.7, last bullet). This
page adds one frame, shipped with §1's increment:

```jsonc
{ "v": 1, "type": "client.features", "id": "f1" }
// → value: { "features": ["client.opId", "attention", "session.caps", "session.history", …] }
```

The value is the kernel's `FEATURES` plus the running modules' (as `host.hello` lists them). An older
daemon answers `invalid_frame` (`packages/kernel/src/frames.ts:17-21`): the client takes that as "none
of these" and behaves as today.

**Protocol bookkeeping, for every increment.** Each new client frame type goes into
`CLIENT_FRAME_TYPES` (`packages/protocol/src/client.ts:271`) and its answer into the value list in
`ServerFrame`'s doc (`client.ts:256-262`). Each new event body says which tier sets it joins (`CARD`,
`packages/session/src/tier.ts:13`); a body that carries input or output content joins `MAY_WITHHOLD`
(`external-view.ts:22`), as `input.admitted` does. Each is written down in docs/HOSTS.md §4 and its
changelog (§4.5).

## 1. Typed capability flags per session (`session.caps`)

### 1.1 Today

- The harness declares caps in `probe()` (`packages/protocol/src/harness.ts:128`): `HarnessCaps`
  (`packages/protocol/src/run.ts:19-34`): `steer` `native | tool_boundary | none`, `interrupt`,
  `approvals`, `questions`, `cancelQueued`, `injectWithoutTurn`, `resume`, model/profile switching.
  Claude Code: `steer: tool_boundary`, `cancelQueued: true` (`harness/claude-code/src/adapter.ts:23-37`);
  Codex: `steer: native`, `cancelQueued: false` (`harness/codex/src/caps.ts:68-79`).
- Static declarations sit beside them on the adapter: `attach` (`harness.ts:143`), `adopts` (`:180`),
  `compact` (`:192`), `modes` (`:198`), `ownerProfileSwitch` (`:204`), `keepsQueue` (`:261`).
- A probe can depend on the session, not only on the instance: a remote session's probe reads the
  inventory of the session's launch machine. Driven steer requires `steer.driven`. Without it,
  steer waits for the next turn. An observed terminal agent has `interrupt`, `approvals`, `questions`,
  `resume` false (`harness/remote/src/session.ts:170-181`) and says what it takes in its
  `ObserveDeclaration` (`input` `none | pane | native`, `answers`, `interrupt`; `packages/protocol/src/events.ts:70-88`).
- The gateway probes at start only instances whose kind sets `probeAtStart` (`packages/kernel/src/gateway.ts:1847-1857`).
  The lane reads the caps it probed for its session (`lane.ts:1579`) and degrades a steer to the queue
  when it cannot (`lane.ts:1247-1258`, a `detail` notice "steer degraded to queue: …").
- A client sees none of this. `SessionInfo` (`packages/protocol/src/client.ts:214-237`) has `state`,
  `queued` (a count), `attention`, and for observed sessions `observed.input`
  (`gateway.ts:5372-5417`). So `aio attach` lists `/steer` and `/interrupt` for
  every session (`packages/daemon/src/attach.ts:26-39`), and a display can only guess from the harness
  name.

### 1.2 Change

`SessionInfo` gains an optional `caps`; `subscribe`'s answer carries the same object.

```jsonc
// SessionInfo (sessions → SessionInfo[]), feature `session.caps`
{
  "sessionKey": "lark-bot:default:oc_1", "harness": "claude", "state": "running", "head": 412,
  "queued": 2, "pendingRequests": [], "live": true,
  "caps": {
    "input": "full",            // full | limited | none
    "readOnly": false,          // input === "none"
    "observed": false,          // a terminal agent adopted through an executor
    "steer": "tool_boundary",   // native | tool_boundary | none, after the host's narrowing
    "interrupt": true,
    "cancelQueued": true,       // the lane's queue: true unless readOnly
    "approvals": true,
    "questions": true,
    "resume": true,             // HarnessCaps.resume
    "compact": true,            // HarnessAdapter.compact
    "plan": false,              // HarnessAdapter.modes includes "plan"
    "tui": "takeover",          // join | takeover | none (HarnessAdapter.attach / nativeClient)
    "ids": "per_open",          // stable | per_open: item and turn ids survive a reopen of the session
    "available": "ready"        // ready | away (HarnessAdapter.availabilityOf)
  }
}
```

`queueOps` and `cancelSteered` are added by §6's increments, not here: a field is listed only once the
daemon honours it. No `rewind` field: no harness offers it, and a field that is always `false` says
nothing (§9).

```jsonc
// subscribe's answer (today `{ head }`, packages/kernel/src/local-server.ts:523)
{ "v": 1, "type": "result", "id": "7", "ok": true, "value": { "head": 412, "caps": { … } } }
```

How each field is derived, in one place (`Gateway.sessionCaps(sessionKey)`), never guessed:

| Field | From |
|---|---|
| `input`, `readOnly`, `observed` | the session's latest `ObserveDeclaration`: `none` → `none`, `pane` → `limited` (typed into the pane, admitted through `policy.admit` as any session: decision 68), `native` → `full`; any other session `full` |
| `steer`, `interrupt`, `approvals`, `questions`, `resume` | the caps the lane probed for this session (`lane.ts:1579`). The gateway keeps the last probed caps **per sessionKey** (new: one small map, filled where the lane probes), so a session whose lane closed still answers. A session never probed since the daemon started: the instance's value only where the probe does not depend on the session (not `remote`, not observed; a `probeAtStart` probe, `gateway.ts:1847-1857`); otherwise `caps` is omitted. For an observed session, narrowed by its declaration (`interrupt: none` → false, `answers: none` → approvals and questions false) |
| `compact`, `plan`, `tui` | the instance's static declarations (`Gateway.declared`, `gateway.ts:1868`) |
| `ids` | a new optional static declaration `HarnessAdapter.stableIds?: true`; absent → `per_open`. Conservative on purpose. See below for how it is declared without breaking older daemons |
| `available` | `HarnessAdapter.availabilityOf(sessionKey).state()` when declared, else `ready` |

**Declaring `stableIds` safely.** A module descriptor whose `declares` has a key the daemon does not
know fails to load (`packages/kernel/src/module-loader.ts:265`, against `HARNESS_DECLARATION_KEYS`,
`packages/protocol/src/harness-module.ts:20`). So: `stableIds` is added to `HARNESS_DECLARATION_KEYS`,
`HarnessDeclarations` (`harness-module.ts:17`) and the bridge's `HarnessDeclares` (`packages/protocol/src/wire.ts:126`),
with a new `HARNESS_BRIDGE_FEATURES` entry `stableIds` (`wire.ts:258`). A bridge program sends it only
when the host's `probe.features` lists that entry; an in-process module sets it only on a daemon that
lists it. The step is recorded in the HOSTS changelog.

Rules:

- **Unknown is omitted, never guessed.** No probe for this session and no session-independent probe
  of its instance: `caps` is absent and the client behaves as today (CL-1).
- **Caps say what the session can do, not what the caller may do.** Permission stays where it is
  (`Policy.control`, answered at the action as `forbidden`). A later field `may` could carry the
  caller's view; not designed here.
- **Change while subscribed.** First increment: the client re-reads `sessions` on the events that
  already signal a change (`session.bound` with `observe`, `notice executor_away`, `turn.completed`
  of a takeover). Second increment: an **ephemeral** `session.caps { caps }` event (card tier, never
  written to the log), sent by the lane when the derived object differs from the last one it sent. An
  executor that flaps writes nothing into any session's log; a client that missed one re-reads
  `sessions`.

#### Tracking work across turns

`KernelContext.sessions.tasks(sessionKey)`, when present, returns the current head and a bounded snapshot
of reported subagents, workflows and background commands. Sessions with known work expose `tasks` counts
in the list, including per-kind counts, `awaited` and a `revision`. Refresh when the revision changes.
The snapshot keeps up to 256 live tasks and 24 recently ended tasks. With `partial:true`, live counts
are lower bounds. An absent count means unknown. A command can carry `execution` with an exit code,
duration in milliseconds and a separate background run state. A completed launch can still be running.

Use `placement.running` for the process when offered. A process waiting for input, a live turn and
background work are independent. Native child updates refer to the original launch by agent id. Control
calls such as sending a message to a child do not count as additional children.

The owner/host view of `agents.list` also returns `activity` for recorded sessions. It reuses the
session listing and includes the queue depth, the process report, the effective mid-turn input path
(`steerPath`), interrupt support and the hosting kind and pane coordinates when known. Prefer the
structured `tasks` counts. Only `runningChildren` is available for an estimate. An offline executor
has no current process or count report. Session-scoped directories keep their existing fields.
`aio agents --json` preserves the structured fields. No individual task text is part of the directory.

#### Sending into a turn

When `lanes.inputTurn` is true, modules can pass the displayed turn id as the fourth argument of
`lanes.input`. A changed turn queues the input instead of interrupting or steering the successor.
An adapter can return `unconfirmed` if a write may have reached it. The lane keeps the original input id
until its own receipt arrives or the turn ends. A refusal before dispatch can still queue the message.
See [the executor protocol](../host-executor/README.md#93-the-away-gate) for remote steering.

### 1.3 CLI and chat

- `aio sessions`: a column `can steer,stop,queue` or `read only` before the attention column
  (`packages/daemon/src/cli.ts:674-678`). New: `--json` prints `SessionInfo[]` as is (there is no
  `--json` today).
- `aio attach`: one header line on attach (`can: steer at tool boundaries, stop, approvals`; or
  `read only: <note>`); `/help` leaves out `/steer` when `steer` is `none` and `/interrupt` when
  `interrupt` is false; typing `/steer` there prints "this session cannot steer; queued instead" and
  sends a `queue` input, which is what the lane does anyway.
- Chat: `/status` gets a `Can:` line (same words). The stop button (`interruptActionId`,
  `packages/session/src/ingress.ts:51-63`) and the queue card's buttons (§6) are drawn only where the
  caps say so; a click on a stale card still gets the lane's answer (`unsupported`, `forbidden`).

### 1.4 Tests

- Gateway: `sessionCaps` for a Claude Code session, a Codex session, a remote session (steer forced
  `none`; no `caps` before its first probe), an observed session for each `input` value, a bridge
  instance whose probe says `steer: none`, a session with no probe yet (no `caps`), a session whose
  lane closed (the per-session value stays).
- Local server: `subscribe` answers `caps`; `client.features` lists `session.caps`; a backend key gets
  `forbidden` for `client.features`.
- Kernel scenario `kernel/session-caps.ndjson` (jsonl-harness transcript whose probe says
  `steer: none`): `sessions` shows `steer: "none"`, and a `mode: "steer"` input is admitted `queued`,
  never `steer` (CL-1).
- Module loader: a descriptor declaring `stableIds` loads; a bridge program does not send it to a
  host whose `features` lacks it.
- CLI: the `aio sessions` line, `--json`, and the attach header for a read-only session.

### 1.5 Increment

One PR: `SessionCaps` schema, `client.features`, `Gateway.sessionCaps` with the per-session probe
map, `caps` on `sessions` and `subscribe`, `aio sessions` (column and `--json`) / `aio attach` /
`/status`. Then the ephemeral `session.caps` event; then the `stableIds` declaration (key, bridge
feature, adapters).

**As built (first increment, 2026-12-05).** As above, with these differences:

- Every `SessionCaps` field is optional in the schema: a field the daemon cannot tell is left out
  (an observed session's `input` value it does not know, and the fields below), not only the whole
  object.
- `ids` is not sent yet: nothing declares `stableIds`, so it would always say `per_open`; it comes
  with the `stableIds` step.
- `tui` is `takeover` or `none` only. Whether a harness can `join` depends on its transport and on a
  running session (Codex over unix, a bridge program's `nativeClient`), which `sessions` cannot tell
  without asking the harness; until then it is left out for those.
- The lane honours `interrupt: false` (CL-1 needs it; before, the interrupt went to the harness
  anyway: the Claude Code terminal's adapter throws, an observed session's does nothing and the
  command answered success): a plain `interrupt` is answered `unsupported`; with `cancelQueue` the
  queue is cleared and the turn goes on (the chat `/stop --clear` says so); a `mode: "interrupt"`
  input is queued. Each writes a `notice`. (Lane commands are serial with a turn's start, so an
  interrupt always meets a turn whose binding, and so its caps, is settled.)
- Caps are never guessed: a probe answer may say `assumed` (the remote harness's fallback before its
  machine reported the target); the lane goes by it and probes again each turn, the gateway keeps
  nothing meanwhile. Kept caps carry the instance probed; while it is not the one the session is
  bound to and runs next (after `/preset`, before the next turn) `caps` is left out, so one
  instance's probe never goes with another's `compact` and `plan`.
- `aio attach` sends a `/steer` as a steer even where the caps say `steer: none` (the lane queues
  it; the client's caps may be stale) and keeps `/interrupt --clear` in `/help` where the session
  cannot be stopped. It reads `sessions` again after `turn.started` too: `session.bound` reaches
  only tier `full`. Each such read lists every session (there is no one-session read yet), one at
  a time per attach. The chat `/status` names `compact` and `plan mode` only where the chat has
  those commands, and builds only its own session's `SessionInfo`.
- `available` reads the live lane's adapter, else the instance's (or the launched session's).
- No kernel scenario `kernel/session-caps.ndjson`: the steer-degrade and interrupt cases are daemon
  tests (`packages/daemon/test/session-caps.test.ts`), the observed derivation a unit test
  (`packages/kernel/test/session-caps.test.ts`).
- The chat stop button is still drawn for every session (a click where `interrupt` is false is now
  answered `unsupported`); drawing it only where the caps say so is a later step, with §6's queue card.

## 2. Recorded harness transcripts replayed in tests

### 2.1 Today

Most of the machinery exists (docs/design/conformance-fixtures):

- Format, recorder and scrubber: `packages/testkit/src/conformance/transcript.ts` (`ScrubOptions`
  `:149-169`, `scrubTranscript` `:179`, `TranscriptRecorder` `:228-252`). The scrubber replaces the home
  directory, a string equal to the host name, the working directory, made-up ids, and volatile values.
- Replay: `TranscriptReplay` (`conformance/replay.ts`), the stdio program `aio-transcript-replay`
  (`packages/testkit/src/transcript-replay.ts:1-86`), and `TranscriptHarness`, an in-process adapter
  that plays an `aio.jsonl-harness` transcript (`conformance/transcript-harness.ts:26-35`).
- Recorded wire fixtures: Codex 0.171 and an ACP agent (`packages/testkit/conformance/transcripts/codex/`,
  `…/acp/`), each recorded by a script that runs the real adapter against a one-off process
  (`harness/codex/scripts/record-transcripts.ts`, `harness/acp/scripts/record-transcripts.ts`).

Missing:

- No path from a **real session** to a fixture. A maintainer who hits a rendering or lane bug in a
  live session cannot turn that session into a test without rebuilding it by hand.
- The scrubber knows only the home directory, host name and working directory. It has no rules for
  user names, e-mail addresses, private addresses, chat and user ids, or secrets, and it never
  **refuses**: what it does not know passes into the file.
- Claude Code has no wire recording at all; its tests use a hand-written fake (`harness/claude-code/test/fake-query.ts`).

### 2.2 Change

**(a) `aio debug record`: a session log as an event-level fixture.**

```sh
aio debug record [--session <key>] [--last <n turns> | --from <seq> --to <seq>] \
                 [--out <file.ndjson>] [--keep-native] [--keep-text] [--deny-file <path>]
```

Local owner only (like `tui.attach`, `local-server.ts:402-404`). It reads the session through
`session.history` at `full` tier (§3; so it ships after §3's increment) and writes an
`aio.jsonl-harness` transcript, the bridge's own frames (`packages/protocol/src/wire.ts`), which
`TranscriptHarness` and `aio-transcript-replay` already play. `--out` defaults to a file in the
system's temporary directory (printed), never into the repository; the maintainer moves it in after
reading it.

```jsonc
{"type":"transcript_start","provider":"session-log","protocol":"aio.jsonl-harness","version":"<harness version from session.ready, else unknown>","scenario":"<name>","metadata":{"description":"…","match":"subset","harness":"claude-code"}}
{"type":"expect_outbound","label":"startTurn","frame":{"type":"startTurn","turnId":"<$turn-1>","inputs":[{"content":[{"type":"text","text":"<$input-1-text>"}]}]}}
{"type":"emit_inbound","label":"event:item.started","frame":{"type":"event","generation":"<any>","event":{"ts":0,"turnId":"<$turn-1>","itemId":"<$item-1>","level":"detail","audience":"commentary","durability":"durable","body":{"t":"item.started","item":{…}}}}}
{"type":"emit_inbound","label":"event:turn.completed","frame":{"type":"event","generation":"<any>","event":{…,"body":{"t":"turn.completed","turnId":"<$turn-1>","status":"completed"}}}}
{"type":"runtime_exit","status":"success"}
```

- Only the bodies an adapter emits go in (turn, text, item, plan, diff, request, usage, notice codes
  an adapter writes, `input.consumed`, `session.bound` / `ready`); what the session layer writes
  (`input.admitted`/`rejected`/`cancelled`, `delivery.settled`, `render.anchor`, `topic.changed`,
  `turn.delivery_added`, `executor_away`, `loop_guard`) does not, because the replay regenerates it.
  The session layer's fields (`seq`, `sessionKey`, `harness`, `generation`, `visibility`, `src`) are
  dropped. `native` is dropped unless `--keep-native` (it holds raw harness payloads, the largest
  privacy risk). A `respond` or `interrupt` the lane sent becomes an `expect_outbound` line.
- Recorded `startTurn` inputs keep only `content` (and `mode`); `channelContext`, `channelRef`,
  `origin` and `replyRoute` are dropped explicitly, whatever the input's source.
- `ts` becomes relative (`afterMs` between lines, capped at 50 ms) so replays are fast.

**(b) A scrubber that refuses.** `scrubTranscript` gains rules, and a separate check decides whether
anything is written at all:

1. **Free prose is replaced by default.** Detectors cannot judge it, so every free-text string is
   replaced by a placeholder of the same length (`<$input-1-text>` padded, `<$answer-1>`, …): input
   text, answer and reasoning text, item titles, `inputSummary` (shell commands included), result
   previews, plan steps, question and request text. Lengths stay, so rendering and budget tests keep
   their shape. `--keep-text` keeps the prose; it is then scanned like everything else.
2. Built-in rewrites of what remains (in testkit, public, generic): the recording machine's home
   directory, user name (as a word) and host name; the working directory → `<$workspace>`; e-mail
   addresses → `user@example.com`; non-loopback IPv4/IPv6 → documentation ranges (`192.0.2.x`,
   `2001:db8::x`); URL hosts → `example.com` unless in a short allowlist (`localhost`, `example.com`);
   chat, user and message ids of the channels in the config (by prefix and by value) → `<$chat-N>`,
   `<$user-N>`; session keys → `<$session-N>`; secret shapes (provider API key prefixes, bearer tokens,
   JWTs, long hex or base64 runs) → `<redacted>`.
3. The operator's own deny list, never in the repo: `--deny-file`, else `$AIO_SCRUB_DENY`, else
   `<config dir>/scrub-deny` (one literal or `/regex/` per line). The command adds the values its own
   config knows to be private: owner ids, channel account names, executor machine names, tenant
   names, `env:` values it resolves.
4. **Refusal.** After scrubbing, every string of the result is scanned with (2)'s detectors and (3)'s
   list. The rewrite targets and placeholders themselves (`user@example.com`, `192.0.2.0/24`,
   `2001:db8::/32`, `example.com`, `<$…>`, `<redacted>`) are exempt, so a clean file passes. Any other
   hit: nothing is written, exit 65, and stderr lists `line <n> <json path>: <pattern name>` for each
   hit, never the matched value. There is no flag to write anyway; the fix is a narrower range
   (`--last`), `--keep-native` / `--keep-text` off, or a rewrite rule (CL-6).
5. **Nothing half-written.** The file is written to a temporary file beside `--out` and renamed into
   place only after the scan passed; a crash leaves no partial fixture at `--out`.

**(c) The same scan in CI: `aio debug scan`.** `aio debug scan [paths…]` runs (2)'s detectors (and the
deny list when one is found) over files; without paths, over every committed fixture
(`packages/testkit/conformance/**`, `harness/*/test/fixtures/**`). CI calls it; CI has no deny list, a
maintainer runs it with theirs before pushing. One command, no second entry point.

**(d) Later: Claude Code on the wire.** A `record` tap around the SDK message stream (protocol
`claude-code.sdk`, the SDK's messages in and out), a record script like Codex's, and a replaying
query in place of `fake-query.ts`.

How tests use the two levels:

- **Wire level** (existing, plus (d)): an adapter's own tests replay what its harness said and check
  the events it maps (HC-1 and the per-scenario checks in `harness/codex/test/transcripts.test.ts`).
- **Event level** (new, from (a)): everything above the adapter: the lane (queue, steer, interrupt,
  attention), the compositor and lark-bot cards on the testkit `FakeChannel`, the CLI renderer
  (`packages/daemon/src/render.ts`), the ACP and AG-UI projections. A kernel scenario's
  `harness{transcript}` plays it (conformance-fixtures §3).
- **Both at once**: a record script that drives a real harness can write both files from one run;
  the adapter test then checks that replaying the wire file through the adapter yields the event
  file's bodies, a golden mapping per recorded harness version.

### 2.3 CLI and chat

`aio debug record` and `aio debug scan` only. **Exception to the owner rule "every capability has a
CLI and a lark-bot path", proposed and awaiting the owner's ruling** (also in §0 and §8): this is a
maintainer tool, and a chat path would put a session's content into a chat file for the purpose of
moving it into a repository. If the owner rules against the exception, the chat path is `/debug
record` for the owner in a one-to-one chat, answering only with the hit list or "written to <path>
on the daemon's machine", never with the file.

### 2.4 Tests

- Scrubber: each rewrite rule on synthetic values; prose replaced by same-length placeholders by
  default; `startTurn` chat fields dropped; a clean scrubbed file passes the scan (placeholders
  exempt); a deny-list value that survives the rewrites → nothing written, exit 65, the path in
  stderr and the value nowhere in stdout or stderr; a crash before rename leaves nothing at `--out`.
- Round trip: a `FakeHarness` session through the kernel → `aio debug record` → the fixture replayed
  by `TranscriptHarness` in a fresh kernel gives the same adapter-level bodies in the same order.
- `aio debug scan` passes on the current fixtures and fails on a planted one.

### 2.5 Increment

One PR after §3.5's first step: the converter and the refusing scrubber as testkit functions,
`aio debug record`, `aio debug scan` in CI, and one fixture recorded from a scripted local session.

## 3. History paging with an epoch and a cursor (`session.history`)

### 3.1 Today

- `subscribe { fromSeq }` (`client.ts:53-63`): replay `seq > fromSeq`, then live. Without `fromSeq`,
  behind the log's floor, or ahead of its head (another log), the subscriber gets a snapshot first
  (`packages/session/src/hub.ts:318-334`); a slow subscriber that falls behind the floor mid-stream
  gets one too (`hub.ts:366-378`). The answer is `{ head }` only (`local-server.ts:512-524`) and the
  snapshot event does not say why it came.
- The log reads forward only: `read(sessionKey, fromSeq, limit)` (`packages/session/src/log.ts:196-205`;
  SQLite `seq > ? ORDER BY seq LIMIT ?`, `packages/session/src/sqlite-log.ts:50`). The floor is the seq
  of a stored compaction snapshot (`sqlite-log.ts:89-91`, `compact` `:129-141`; no daemon path calls
  `compact` today, so in practice the floor is 0).
- `seq` is per session and gapless (`events.ts:410-414`), but nothing names *which* log it counts in.
  A session key whose log was made again (a tenant removed and added back under the same name; an
  in-memory log after a restart) counts from 1 again. A client whose cursor is behind the new head
  replays the new log's events as if they followed the old ones, silently.
- No client can read backwards: `aio attach` shows a snapshot and then what comes (`cli.ts:570-585`).
- The host protocol's `history.read` (feature `history`) is the *channel's* message history
  (`packages/protocol/src/host.ts:511-518`), not the session log; hence the different name below.

### 3.2 Change

**Epoch on the log.** `SessionLog.epoch(sessionKey): string`. SQLite: a table
`log_epochs (session_key PRIMARY KEY, epoch TEXT, at INTEGER)`, written in the transaction of a
session's first append. Sessions that existed before the upgrade get theirs in the schema migration
when the database opens (one row per session key in the log), so no read path ever writes; none of
their cursors carried an epoch. In-memory log: minted per process. An epoch changes when the store a
session's events live in is new (a new database, a tenant's data recreated, a future explicit
`aio debug log-reset`). It does not change on compaction: that is a cut window, said separately.

**Backward reads.** `SessionLog.readBefore(sessionKey, beforeSeq, limit)` (SQLite
`seq < ? ORDER BY seq DESC LIMIT ?`, returned oldest first).

**A client frame** (in `CLIENT_FRAME_TYPES`; readers as in "Who reads what" above: owner, hosts,
console; backends `forbidden`; no withholding, as `subscribe`).

```jsonc
{ "v": 1, "type": "session.history", "id": "h1", "sessionKey": "s", "tier": "card",
  "before": 120, "limit": 50, "epoch": "e_7f3a" }          // or "after": 70; neither: the tail
// →
{ "v": 1, "type": "result", "id": "h1", "ok": true, "value": {
    "epoch": "e_7f3a", "floor": 0, "head": 180,
    "events": [ /* SessionEvent, durable only, oldest first, seq 70…119 that pass the tier */ ],
    "from": 70, "to": 119,
    "more": { "before": true, "after": true } } }
```

- Events pass the same tier, filter and visibility rules a subscriber of that tier gets
  (`passes`, `project`, `packages/session/src/tier.ts:47-82`), so a page and a subscription agree
  (CL-2). `internal` events are never returned.
- Only durable events: deltas and progress never had a seq of their own (`log.ts:24-35`); the final
  `text.snapshot` of each answer is durable, so pages show answers.
- `limit` default 100, at most 500; a page also stops at 1 MiB of JSON (`more` says so). The scan is
  bounded (10 × `limit` rows) so a tier that filters most rows still answers fast.
- `epoch` given and different: `{ "epoch": "<new>", "reset": { "reason": "epoch_changed" }, "events": [] }`;
  the client drops what it holds for the session and pages again. `before`/`after` under the floor:
  `"reset": { "reason": "window_cut", "floor": 40 }` and the events from the floor on.

**Subscribe says how it started.** The command takes an optional `epoch`; the answer adds:

```jsonc
{ "head": 412, "epoch": "e_7f3a", "floor": 0,
  "start": "snapshot",            // replay | snapshot
  "reason": "ahead_of_head" }     // only with snapshot: no_cursor | window_cut | ahead_of_head | epoch_changed
```

A snapshot that comes mid-stream (the subscriber fell behind the floor) carries
`resetReason: "lagged_past_window"` in the snapshot object it already carries in `native`
(`hub.ts:7-30`). The wording follows the executor link's epochs (docs/design/host-executor §4.4): a
new epoch means "ask again from the start", never "continue".

### 3.3 CLI and chat

- `aio history [--session <key>] [--before <seq> | --after <seq>] [--limit n] [--tier card] [--json]`:
  one page, rendered by the attach renderer, or raw with `--json`.
- `aio attach --history <n>`: the last n **turns** before going live (default 0, today's behaviour),
  the same unit as chat's `/history n`. In attach, `/more [n]` prints the n turns before the earliest
  shown, under a `── earlier (seq a–b) ──` banner. (`/more` is an attach command, not a chat command.)
- Chat: `/history [n]` (default 5 turns) answers with this conversation's last turns, condensed: the
  input's head and the answer's head per turn, with an "Earlier" button that pages by `before`.
  - **Only this conversation's turns**: a turn is listed only when its reply route, or one of its
    `turn.delivery_added` routes, is this conversation. Turns from elsewhere (the CLI, the console,
    another chat bound to the same session) appear only as a count: "3 turns from elsewhere". Their
    content was never shown here and is not shown now, in a group or anywhere.
  - A whole-session view (`/history all`) is allowed only to an owner in a one-to-one chat.
  - The answer is a send to the chat like any other: it goes through the normal outbound path (DL-5
    destination, DL-7/U20 exit check), and a turn whose answer is still withheld on this route is
    left out until it is released.

### 3.4 Tests

- Log: `readBefore` on SQLite and memory; the epoch is stable across reopening the database and
  different for a new one; the migration gives pre-existing sessions an epoch at open (no write on
  read); compaction keeps the epoch and moves the floor.
- Hub: pages concatenated from the tail back to seq 1 equal a `fromSeq: 0` subscription at the same
  tier (property test over a recorded fixture, §2).
- Local server: `subscribe`'s `start` and `reason` for each of the four cases; `session.history`
  across a restart keeps the epoch; a tenant removed and added back gives a new epoch and
  `epoch_changed` to a client that sends the old one (daemon test); a backend key gets `forbidden`.
- Kernel scenario `kernel/history-paging.ndjson`.
- lark-bot on `FakeChannel`: in a group bound to a session that also took CLI turns, `/history` shows
  only the group's turns and "n turns from elsewhere"; `/history all` refused outside an owner's
  one-to-one chat; a withheld turn left out.

### 3.5 Increment

One PR: epoch table and its migration, `readBefore`, `session.history`, the subscribe answer's
`epoch`/`floor`/`start`/`reason`, `aio history`, `aio attach --history`. Then `/more`, the chat
`/history` (this conversation only, outbound path) and the mid-stream `resetReason`.

## 4. Reduced item state: large output cut to a head, the whole fetched by id (`item.get`)

### 4.1 Today

- An item carries `result { preview, truncated, isError }` (`events.ts:38-40`; `preview` is a required
  string). Each adapter cuts its own way: Claude Code the head, 400 characters by default
  (`harness/claude-code/src/session.ts:1101-1108`, `harness/claude-code/src/tools.ts:296-298`); Codex
  and ACP the tail, 2000 characters (`harness/codex/src/map.ts:138-144`, `harness/acp/src/map.ts:235,283-284`).
  Nobody says how large the whole was, or which end was kept.
- The compositor clips again to 2000 (`packages/session/src/compositor.ts:71,122`); the `card` tier
  drops `result` altogether (`tier.ts:72-82`); withholding blanks `preview` to `""` until a checked
  turn is checked (`withhold.ts:275`).
- What the log keeps beyond the preview depends on the adapter: Claude Code puts the SDK's structured
  tool result in the `item.completed` event's `native` (`claude-code/src/session.ts:1110-1117`), so its
  whole output is often in the log already, readable only at `full` tier and in a harness-specific
  shape; Codex keeps nothing beyond the tail (`codex/src/session.ts:757`).
- No frame fetches one item. A client that wants one tool's details reads the whole log at `full`.

### 4.2 Change

`ItemSummary.result` gains three optional fields:

```jsonc
"result": { "preview": "…last 2000 characters…", "truncated": true, "isError": false,
            "bytes": 5242880,       // the whole output's UTF-8 length
            "cut": "tail",          // head | tail | both: which part `preview` is
            "kept": true }          // the whole output can be fetched (item.get)
```

**Card tier.** Today `project` drops `result` at card tier (`tier.ts:72-82`), so card readers would never
see the new fields. New: at card tier `result` is kept with `preview: ""` (the required string blanked,
as withholding already does, `withhold.ts:275`) and `truncated`, `isError`, `bytes`, `cut`, `kept`
intact; `inputSummary` is still dropped. Additive: a card reader gets an optional field it never had;
recorded in the HOSTS changelog. Only this lets a card-tier display draw "5.0 MiB, show all".

A client frame (in `CLIENT_FRAME_TYPES`; readers as in "Who reads what": owner, hosts, console;
backends `forbidden`; no withholding, as `subscribe`):

```jsonc
{ "v": 1, "type": "item.get", "id": "g1", "sessionKey": "s", "itemId": "toolu_01", "seq": 412,
  "tier": "full", "output": { "offset": 0, "length": 262144 } }
// →
{ "item": { /* ItemSummary as the tier shows it */ }, "turnId": "t_9", "seq": 412,
  "output": { "text": "…", "offset": 0, "bytes": 5242880, "next": 262144, "complete": false } }
```

- `seq` (the `item.completed` the client saw) makes the lookup one row; without it the daemon scans
  the last 5000 events and answers `not_found` beyond.
- The same tier and visibility as a subscription of that tier (CL-3): an `operators` item is not
  returned to a `card` reader; an `internal` one never. `output` is returned only at `full` tier.
- Exposure to external readers is not part of this design; if added, it goes through the `replay()`
  gate as said at the top (refused or waiting while any event at or before the item's seq is withheld).

**Where the whole output comes from: a side channel, never the event body.** A `result.full` field in
the event would not cross the bridge (out-of-process adapters, `use: "bridge"`), and an append path that
forgot to strip it would write megabytes into a log row. Instead:

- `HarnessSession.itemOutput?(itemId): Promise<string | undefined>`: the adapter keeps the whole
  output of its recent items (bounded, the same 4 MiB cap) and hands it over on request.
- Bridge: a new request frame `itemOutput { itemId }` and its answer, gated by a new
  `HARNESS_BRIDGE_FEATURES` entry `itemOutput` (`wire.ts:258`); a program that does not list it is never asked.
- The lane, on an `item.completed` with `truncated: true` from an adapter that has `itemOutput`, asks for
  it inside its serial chain (bounded wait, 2 s), and writes the output, in the same transaction as the
  `item.completed`, to a table of the log's own database, `item_outputs (session_key, item_id, seq, bytes)`,
  and sets `kept`. No answer in time: `kept: false`, the event is written as today.

**Limits and data at rest.**

- 4 MiB per item (beyond: the first and last 2 MiB, `cut: "both"`, `complete: false`); 64 MiB per
  session and 1 GiB per daemon, oldest dropped first (then `item.get` answers `gone` for that output;
  the summary stays).
- Config: `sessions.itemOutputs: "keep" | "off"` (default `"keep"`). `"off"` asks no adapter, stores
  nothing, and every `kept` is false.
- The in-memory log keeps no outputs (`kept: false` always): memory is not a store for megabytes.
- Whole outputs are new data at rest: a `cat .env` in a tool call now sits in the database whole, not
  only its tail. It lives in the same database file, with the same permissions, and is deleted with the
  session's log. docs/HOSTS.md says so next to the switch. (Claude Code's structured result in `native`
  is already such data today.)
- Remote sessions keep their tail only until the executor link can carry a bounded fetch.

**Budgets, enforced by tests (the "size budget test").** An `item.completed` row stays within 8 KiB
whatever the output, **not counting `native`** in the first step: Claude Code's structured result in
`native` (`claude-code/src/session.ts:1117`) is what full-tier readers get today, and cutting it would
not be additive. A later step may move that structured result into `item_outputs`; it then keeps a
`native` stub behind a feature (full-tier readers that need the old shape read it through `item.get`),
and the move is recorded as a change in the HOSTS changelog. A `card`-tier subscription of a turn
with a 5 MiB output stays within 32 KiB; the snapshot of a 500-turn fixture stays within 256 KiB.

The study's other half, "send reduced item state in batches instead of deltas", is not adopted (§9).

### 4.3 CLI and chat

- The attach renderer's tool line (`render.ts:78`) gets the size and an index:
  `→ …tail of output (5.0 MiB, /output 7)`. `/output <n|itemId>` in attach prints the whole output
  (paged through `$PAGER` when stdout is a terminal). `aio item <itemId> [--session k] [--out file]`
  writes it.
- Chat: a tool step whose output was cut and `kept` gets a "Full output" button on the process card
  (`channel/lark-bot/src/cot.ts:391`). It is a send like the `send_file` tool, not a side door:
  - offered only on the route(s) the turn was delivered to (its reply route and `turn.delivery_added`
    routes), never on a card copied elsewhere;
  - refused (and not drawn) while the turn is withheld on that route;
  - a click, checked like any card action, sends the output as a `.txt` file (the blob store and
    attachments the bot already uses) with an `operationId` and a `delivery.settled`, through the DL-5
    destination check and the DL-7/U20 exit check, like any outbound.
  - `/output <step n>` in that chat does the same, under the same rules.

### 4.4 Tests

- The three budgets above, with a fake harness that emits a 5 MiB result (`native` excluded from the
  row budget, and a test that full-tier readers still get Claude Code's `native` unchanged).
- Card tier: `result` with `preview: ""` and `bytes`/`cut`/`kept`.
- `item.get` round trip; the cap at 4 MiB with `cut: "both"`; `gone` after the per-session and
  per-daemon caps; `itemOutputs: "off"`; the in-memory log answers `kept: false`; `operators`
  visibility; a backend key `forbidden`.
- `itemOutput` over the bridge only when the feature is listed; a slow adapter gives `kept: false`.
- Adapters: Claude Code, Codex and ACP set `bytes` and `cut` (unit, on recorded transcripts).
- lark-bot on `FakeChannel`: the button only when `kept` and only on the turn's route; a click sends one
  file with a `delivery.settled`; a click while the turn is withheld refused; an exit check `deny`
  sends nothing.

### 4.5 Increment

One PR: `bytes`/`cut` from the three adapters, `result` at card tier with `preview` blank, `item.get`
returning the item's own summary events by `seq` (no stored output yet), and the budget tests with the
`native` rule above. Then `itemOutput` (in-process and bridge feature), `item_outputs` with its caps and
switch; then the chat button and `/output`.

## 5. A named "delivery unconfirmed" state (`input.status`)

### 5.1 Today

- Client op receipts (feature `client.opId`, INVARIANTS PR-3): an `input` command with `opId` acts
  once; the same `opId` again answers the kept answer with `replayed: true`, also after a restart
  (`packages/kernel/src/client-ops.ts:5-26`, `client.ts:89-99`, `:241-252`; docs/HOSTS.md §4.7).
  Receipts are unique per principal (`client-ops.ts:8-13`), and refusals are kept too. Retrying is safe.
- But `aio input` sends no `opId` (`LocalClient.input`, `packages/kernel/src/client.ts:211-218`; called
  at `cli.ts:609`), and its own `inputId` only with `--notify` (`cli.ts:598`). When the connection
  drops after the frame left, it exits with an error and the person cannot tell whether the input
  landed.
- The lane answers `duplicate` for an `inputId` it already knows (`lane.ts:441`, `:894`, `:1129`).
- Some inputs are refused before the lane and write nothing to the log: `bad_choice`, `no_run`,
  `no_agent` (`gateway.ts:5304-5323`).
- `aio explain <inputId>` answers from routing records (`gateway.ts:2705-2718`). A local input has
  none: `unknown_input`, whether or not it was admitted.
- The outbound direction already names this state: `delivery.settled { result: "unknown" }`
  (`events.ts:306-323`). The inbound direction has no name for it.
- In a chat, the bot's acknowledgement reaction is the confirmation: `working` when admitted,
  `failed` when rejected, cleared when cancelled (`compositor.ts:606-625`).

### 5.2 Change

**The states of a sent input, as a client names them:** `sending` → `unconfirmed` (the frame left;
no answer arrived: the connection dropped, or the confirm timeout passed) → `admitted` (`new_turn`,
`queued`, `steer`) or `rejected`; later `running`, `consumed`, `cancelled`. `unconfirmed` lives only
in the client; the daemon never writes it. It ends in one of two ways: the same `opId` sent again
(it acts at most once), or a status lookup.

**A lookup frame** (in `CLIENT_FRAME_TYPES`; owner, hosts, console; backends `forbidden`).

```jsonc
{ "v": 1, "type": "input.status", "id": "q1", "sessionKey": "s", "opId": "3f0c…" }
// or by the input: { …, "inputId": "in_cli_4b1e…" }
// →
{ "inputId": "in_cli_4b1e…", "state": "queued", "position": 2, "seq": 481 }
// state: unknown | acting | queued | running | consumed | rejected | cancelled
//   unknown: see "What unknown means" below
//   acting:  the op's first attempt is still running (its receipt is pending), by opId only
//   running carries "turnId"; rejected and cancelled carry "reason"
```

- **By `opId`** (the reliable way): the receipt of **the caller's principal** for that `opId`
  (`client_ops`, which keeps the event's `seq`); another principal's receipt is never read, so the
  answer is `unknown` for it. A refusal before the lane (`bad_choice`, `no_agent`, …) has a receipt and
  answers `rejected` with its code.
- **By `inputId`**: the lane (queue, running turn), then an index `input_index (session_key, input_id, seq)`
  that the lane writes in the transaction of the admission or rejection, so no log scan is needed.
- **What `unknown` means.** By `opId`: no receipt for this principal, so the op never arrived;
  resending with the same `opId` is safe. By `inputId`: no admission or rejection was written, which
  also covers an input refused before the lane and an admission still waiting on a policy hook. So
  clients that need certainty ask by `opId`; `aio input` always does.

**Retry answers say where it is now.** A replayed answer to an `input` command (feature
`input.status`) adds `now`:

```jsonc
{ "v": 1, "type": "result", "id": "9", "ok": true, "opId": "3f0c…", "seq": 481, "replayed": true,
  "value": { "inputId": "in_cli_4b1e…", "disposition": "queued" },
  "now": { "state": "consumed", "turnId": "t_12" } }
```

### 5.3 CLI and chat

- `aio input` always sends an `opId` (a UUID) and its own `inputId`. If the connection drops after
  sending, or no answer comes within `--confirm-timeout` (default 10 s per attempt), it reconnects
  and sends the same frame again: **at most 3 attempts in all, within 30 s in total**. Against a
  daemon without `client.opId` (an older one), the retry relies on the `inputId`: an answer
  `disposition: "duplicate"` means the first attempt landed, and the CLI reports it as confirmed.
  Still no answer after the last attempt:

  ```
  in_cli_4b1e… unconfirmed
  aio: delivery unconfirmed: the daemon may or may not have it. Check: aio explain in_cli_4b1e…
       Resend safely (acts at most once): aio input --op 3f0c… <same text>
  ```

  and exit 75 (temporary failure). Exit 69 stays "no daemon at connect": then nothing was sent and
  nothing is unconfirmed.
- `aio explain <inputId>`: with no routing record, it falls back to `input.status` (`--session` to
  name the session; else the local default; `--op <opId>` to ask by op) and prints
  `local input in_cli_…: queued #2 in s`. For a channel input, explain adds the same state line under
  its routing record.
- `aio attach`: a line typed while the socket is down is shown `[unconfirmed]` and sent again with its
  `opId` once reconnected (attach gains reconnect with §3's `epoch` and cursor).
- Chat: a person's message is confirmed by the ack reaction (no reaction = not admitted yet); the
  channel's inbound dedup (IN-5) means a redelivered message never runs twice. `/status` lists this
  chat's inputs that are queued or running. The meaning of the reactions goes into docs/CHANNELS.md.

### 5.4 Tests

- A test hook that drops the next N client answers on the local socket (beside the existing channel
  fault hooks, docs/HOSTS.md §4.3): `aio input` prints `unconfirmed` after 3 attempts and exits 75;
  a second `aio input --op` replays with `replayed: true` and `now`; the input ran once (PR-3, IN-1).
- Against a daemon without `client.opId` (feature list cut by a test option): a retry answered
  `duplicate` is reported confirmed.
- `input.status` for each state, by `inputId` and by `opId`; `acting` while the first attempt waits on a
  policy hook; `unknown` for an id never sent; another principal's `opId` answers `unknown`; a
  `bad_choice` refusal answers `rejected` by `opId` and `unknown` by `inputId`.
- `aio explain` on a local input.

### 5.5 Increment

One PR: `input.status`, `input_index`, `now` on replayed input answers, `aio input` with `opId`,
retry and `unconfirmed`, the `aio explain` fallback. Attach reconnect comes with §3's second step.

## 6. Editing, reordering, send-now and cancel for queued input (`queue.ops`)

### 6.1 Today

- The lane owns the queue: `Queued { input, attempts, at }` (`lane.ts:207-212`, `:336`). Turns take
  batches of consecutive inputs with the same principal and reply route, and "never let a later input
  jump ahead of someone else's" (`batchKey` `lane.ts:306-314`, `takeBatch` `:1554-1564`).
- The only client cancel is `interrupt { cancelQueue: true }` (`client.ts:38`): all queued inputs for a
  principal the policy allows `cancel_queue`, otherwise only the caller's own (`lane.ts:1299-1325`).
  There is no per-input cancel, no edit, no reorder, no "send now".
- `HarnessSession.cancelQueued(inputIds): Promise<void>` (`harness.ts:370`) is not the lane's queue: the
  lane never calls it. It withdraws a *steered* input the harness has not read yet, returns no outcome,
  and only Claude Code implements it (`claude-code/src/session.ts:456-470`).
- `trySteer` compares the **input's** sender with the turn's owner (`lane.ts:1257`).
- Clients see the queue as ids in the snapshot (`log.ts:62`, folded at `:104-115`), a count in
  `SessionInfo.queued` (`client.ts:221`) and the ids in `attention`. `lane.take` moves queued inputs to
  another session (`lane.ts:639-648`) and records `input.cancelled`.
- A queue restored from the log (`restoreQueued`, `lane.ts:1813`, `keepsQueue`) is sorted by the seq of
  each input's **first** admission (`lane.ts:1838-1841`), so a requeued input goes back to the head.
- In a chat: `/stop --clear` (`packages/kernel/src/commands.ts:24`), and the ack reaction on the queued
  message.

### 6.2 Change

**List** (in `CLIENT_FRAME_TYPES`; owner, hosts, console; backends `forbidden`).

```jsonc
{ "v": 1, "type": "queue.list", "id": "1", "sessionKey": "s" }
// →
{ "turn": { "turnId": "t_4", "owner": "local:me" },
  "queued": [
    { "inputId": "in_a", "position": 1, "principalId": "local:me", "mine": true, "at": 1764900000000,
      "preview": "also check the tests…", "bytes": 812, "batchWithPrev": false },
    { "inputId": "in_b", "position": 2, "principalId": "lark-bot:ou_…", "mine": false, "at": 1764900004000,
      "batchWithPrev": false } ] }
```

`preview` (first 200 characters) only for the caller's own inputs, or for a principal the policy
allows `cancel_queue`. `batchWithPrev` says the input will run in the same turn as the one before it.
(Chat shows less; §6.3.)

**Commands** (in the `command` frame, `Command` and `ClientCommand` unions; additive; all may carry `opId`):

```jsonc
{ "type": "input.edit",   "sessionKey": "s", "inputId": "in_a", "content": [{ "type": "text", "text": "also check the e2e tests" }] }
{ "type": "input.move",   "sessionKey": "s", "inputId": "in_a", "after": null }      // null: to the front; or an inputId
{ "type": "input.now",    "sessionKey": "s", "inputId": "in_a", "interrupt": false }
{ "type": "input.cancel", "sessionKey": "s", "inputIds": ["in_a"] }
```

Answers: `input.edit` → `{ "inputId": "<new id>", "replaces": "in_a" }`; `input.move` → `{ "order": [ids] }`;
`input.now` → `{ "result": "steered" | "next" | "interrupting" }`; `input.cancel` →
`{ "cancelled": [ids], "requested": [ids] }` (`requested`: steered inputs whose withdrawal was asked of
the harness, see below). Errors: `not_queued` (with `state`, as `input.status` names it: it started,
ended or never existed; for an edited input also `replacedBy`), `forbidden`, `would_jump`,
`unsupported` (a read-only session; `caps.queueOps` false).

Retries: `input.move` names an absolute place and `input.cancel` is idempotent. `input.edit` cannot
lose an update: each edit replaces the input by a new one (below), so a second edit naming the old
`inputId` answers `not_queued` with `replacedBy`, and the editor re-reads. `input.now` on an input that
has left the queue answers `not_queued` with its state. With `opId`, every one of them acts once.

**Rules** (CL-5):

- Only inputs still in the lane's queue, inside the lane's serial chain (`lane.ts:425-428`), so an op
  and the start of a turn never race: whichever runs first wins and the other sees the result.
- Who: **edit** only the input's sender (its principal): an owner never puts new words into another
  person's input under that person's name. **Cancel, move, now**: the sender, or a principal the
  policy allows `cancel_queue` (owners), the same check as today's queue cancel (`lane.ts:1311-1316`).
- Fairness: a principal without `cancel_queue` may reorder only among its own inputs and never moves
  one ahead of another principal's (`would_jump`). This keeps `takeBatch`'s rule.
- `input.now`: steer into the running turn when the lane would steer it (`trySteer`: **the input's
  sender owns the turn**, `caps.steer` is not `none`, the profile does not change, `lane.ts:1247-1300`).
  For the queued input this writes only `input.steered`, once the harness took the steer; no second
  `input.admitted` is written, and the snapshot and attention folds drop the input from `queued` on
  `input.steered`. A refused steer leaves it where it was and goes on as below. Otherwise it moves to
  the front for a `cancel_queue` principal (`next`); for a principal without it, to just after the last
  other principal's input ahead of it (`next`), or `would_jump` when that is where it already is.
  `interrupt: true` stops the running turn and runs this input next, with the same `interrupt`
  permission as `mode: "interrupt"` (`lane.ts:1144-1162`).
- `input.edit` is a cancel plus a re-admission in one transaction: `input.cancelled { inputIds: [old],
  reason: "edited" }` and `input.admitted { inputId: <new>, disposition: "queued", replaces: <old> }`
  (`replaces` is a new optional field). The new input keeps the origin, principal and reply route;
  its content goes through the same normalization and admission checks as an `input` command
  (`gateway.ts:5317-5324`, the policy's input hooks); a refusal leaves the old input queued and
  answers the refusal. A chat input that is edited drops its `channelRef` (its content no longer
  matches what `input.verify` returns for that message, EX-4) and carries `edited: true`; the
  sender line the model reads says "(edited)". Nothing is re-planned at edit time; the turn's plan
  happens when it starts, as now. An older daemon folds both events correctly (one input cancelled,
  one queued) and never runs the original text.
- **Restoring the queue** (`restoreQueued`) combines the orders in this way: start from today's order
  (first admission; a requeued input at the head, `lane.ts:1838-1841`); an input with `replaces` takes
  the place of the input it replaces (following the chain); then the last `queue.reordered` sets the
  relative order of the inputs it names; an input requeued **after** that reorder goes back to the head
  as today; inputs admitted after it follow in admission order.
- `input.cancel` on an input that was steered but not read yet is **a request, not a queue op**: the
  input is no longer in the lane's queue, so the lane's chain does not order the cancel against the
  harness reading it. When `caps.cancelSteered` (added in that increment) is true, the lane calls
  `HarnessSession.cancelQueued` and answers `requested`; the outcome is the adapter's
  `input.cancelled` or `input.consumed`, whichever comes. Otherwise `not_queued` (`running`).

**Events, so every client and the compositor see the change** (durable; both new bodies join `CARD`):

```jsonc
{ "t": "queue.reordered", "order": ["in_a", "in_b"], "by": "local:me" }       // the whole order: folds idempotently
{ "t": "input.steered",   "inputId": "in_a", "turnId": "t_4", "by": "local:me" } // left the queue into the running turn
{ "t": "input.cancelled", "inputIds": ["in_a"], "reason": "cancelled", "by": "local:me" }  // existing body, `by` added
{ "t": "input.admitted",  "inputId": "in_c", "disposition": "queued", "replaces": "in_a", … } // existing body, `replaces` added
```

There is no `input.edited` body: an edit is the two existing bodies above, which already carry content
where they did (`input.admitted` is in `MAY_WITHHOLD`). Neither new body carries content, so neither
joins `MAY_WITHHOLD`. IN-1 (exactly one end per input) is unchanged: an edited input ends `cancelled`,
its replacement is a new input; `input.steered` is followed by `input.consumed` as any steer is. The
snapshot fold keeps `queued` in `queue.reordered` order.

**Downgrade.** An older daemon ignores `queue.reordered` (first-admission order comes back) and
`input.steered`: it drops the input from `queued` at its `input.consumed`, but if it restarts between
the steer and the consumption it would restore the input as queued and run it once more. This is
recorded in the HOSTS changelog with the feature.

### 6.3 CLI and chat

- `aio queue [list] [--session k]`: position, who, age, preview. `aio queue edit <#n|inputId> <text…>`,
  `aio queue move <#n|inputId> --front | --after <#n|inputId> | --back`,
  `aio queue now <#n|inputId> [--interrupt]`, `aio queue cancel <#n|inputId>… | --all`
  (`--all` is today's `interrupt { cancelQueue }` without the interrupt).
- `aio attach`: `/queue`, `/queue edit 2 <text>`, `/now 2`, `/cancel 2` (attach commands, not chat
  commands); the renderer prints the new events (`queued #2 edited by you`, `#3 moved to the front by
  an owner`).
- Chat: one queue card per conversation, shown while that chat has queued inputs and updated in place
  on the events above. A group card looks the same to every member, so the card shows **only what
  this conversation already has**:
  - a row per input whose reply route is this conversation (position, sender, and a preview only of a
    message already in this chat); inputs from elsewhere (the CLI, the console, another chat) appear
    only as "2 queued from elsewhere", with no sender and no text;
  - buttons [Send now] [Move up] [Edit] [Cancel] as `caps` allow; every click is checked against the
    clicker (Edit only for the sender), so a member who may not act gets `forbidden`;
  - the card is a send to the chat: it goes through the normal outbound path (DL-5, DL-7/U20).
  Edit opens a form card prefilled with the text (the form machinery lark-bot uses for questions).
  Commands: `/queue` (the same view as the card), `/queue edit <n> <text>`, `/queue now <n>`,
  `/queue cancel <n>`. Button clicks go through the kernel ingress as the stop button does
  (`ingress.ts:51-63`). The original chat message keeps its text; the card says "edited".

### 6.4 Tests

- Lane: each op on a queued input; an op racing a turn start (`not_queued`); ownership (an owner's
  edit of another's input `forbidden`; an owner's cancel and move allowed) and `would_jump`;
  `input.now` steering (only `input.steered` written, no second admission, dropped from `queued`)
  vs. going next (with and without `cancel_queue`) vs. interrupting; batches merging and splitting
  after a move; an edit refused by the input checks leaves the old input; a second edit on the old id
  answers `replacedBy`; `restoreQueued` with an edit, a reorder, and a requeue after the reorder
  (`keepsQueue`); the snapshot fold.
- A cancel of a steered unread input answers `requested`, then the adapter's outcome.
- Kernel scenario `kernel/queue-ops.ndjson` on the existing `queue-behind-turn` transcript.
- Daemon: `aio queue` lines; lark-bot on `FakeChannel`: one card per chat with only that chat's
  inputs and "n queued from elsewhere"; buttons by caps; a click by a non-sender non-owner refused;
  an edited chat input has no `channelRef` and is marked edited.

### 6.5 Increment

One PR: `queue.list`, per-input `input.cancel` (with `by`), `caps.queueOps`, `aio queue list|cancel`,
`/queue` and `/queue cancel` (this chat's inputs only). Then `input.move` and `input.now`
(`queue.reordered`, `input.steered`, the restore order); then `input.edit` as cancel plus re-admit;
then the queue card (needs §1's caps). Cancelling unread steers (`caps.cancelSteered`, `requested`)
is its own last step.

## 7. Proposed invariants (CL)

Added to docs/INVARIANTS.md as each increment lands, each with its tests:

- **CL-1** `caps` never claims more than the lane honours: an action a cap says is `false` or `none`
  is answered `unsupported` or degraded as documented, every time; an unknown cap is omitted.
- **CL-2** Within one epoch a seq names one event forever. A history page and a subscription of the
  same tier and visibility return the same events for the same seq range; when that cannot hold the
  answer says `reset` with its reason.
- **CL-3** An item's log row stays within 8 KiB whatever its output, `native` not counted until its
  move is recorded (§4.2); when `kept`, `item.get` returns exactly the kept bytes and says when they
  are not complete. `item.get` and `session.history` give a client reader what a subscription of the
  same tier gives it (owner, hosts, console: never withheld; backends: `forbidden`; `internal`: never);
  any exposure to an external reader goes through the `replay()` gate, refused or waiting while any
  event at or before the item's seq is withheld. A chat path that shows history, queue or output is a
  send through the outbound path and shows only what that conversation already had.
- **CL-4** `unconfirmed` exists only in the client; resending with the same `opId` never acts twice
  (PR-3). `input.status` by `opId` reads only the caller's principal's receipt and answers `unknown`
  only when it has none; by `inputId`, `unknown` means no admission or rejection was written (which
  includes refusals before the lane and admissions still waiting on a hook).
- **CL-5** Queue ops act only on inputs still in the lane's queue, inside the lane's single writer;
  each writes its durable events in one transaction; only the sender edits; only the sender or a
  `cancel_queue` principal cancels, moves or sends now; a principal without it never moves an input
  ahead of another principal's. Withdrawing a steered input the harness has not read is a request
  (`requested`), not a queue op; its outcome is the adapter's event.
- **CL-6** `aio debug record` writes nothing that matches a built-in private pattern or the operator's
  deny list after scrubbing (placeholders exempt); on a match, or a crash, nothing is at `--out`.

## 8. Increments, in order

1. §1.5: `client.features`, `SessionInfo.caps` (per-session probe map), caps on `subscribe`,
   `aio sessions` (column, new `--json`), `aio attach`, `/status`.
2. §3.5: epoch table with its migration, `readBefore`, `session.history`, the subscribe answer's
   reason, `aio history`, `aio attach --history <turns>`.
3. §5.5: `input.status` (by `opId` per principal, by `inputId`), `now` on replays, `aio input`
   unconfirmed (3 attempts in 30 s), `aio explain` fallback.
4. §6.5: `queue.list`, per-input cancel, `caps.queueOps`, `aio queue list|cancel`, `/queue` (this
   chat's inputs only).
5. §4.5: `bytes`/`cut`, `result` at card tier, `item.get` by seq, budget tests with `native` outside
   the row budget (settled in this PR).
6. §2.5: `aio debug record`, the refusing scrubber, `aio debug scan`. **Exception awaiting the
   owner's ruling: no chat path (§2.3).**

Later steps, each its own PR: §1's ephemeral `session.caps` and `stableIds`; §3's `/more`, chat
`/history`, `resetReason`, attach reconnect; §6's move/now, edit, queue card (after §1), steered-cancel;
§4's `itemOutput` and `item_outputs`, then the chat button.

Each is one PR with its docs (docs/HOSTS.md §4 for frames and the §4.5 changelog, docs/CHANNELS.md for
chat behaviour, this page's status line) and tests; none depends on a display. **Compatibility for
modules:** the new kernel chat commands `/queue`, `/history` and `/output` join `KERNEL_COMMANDS`; a
module that already registers one of those names stops loading (`packages/kernel/src/commands.ts:57`
throws). Each such PR lists this in the HOSTS changelog. `/more`, `/now`, `/cancel` are attach-only and
touch no module.

## 9. Not adopted

Study items that do not belong to agents-io, or that agents-io already has:

- **Item state sent as reduced batches instead of deltas.** agents-io's model is the event log plus a
  folded snapshot; replacing the wire with item batches is not additive. Only the cut-and-fetch half
  is adopted (§4).
- **A client-side write-ahead journal of sends.** The client keeps its own `opId`s; agents-io keeps
  receipts (PR-3) and keeps nothing on a client's behalf.
- **Resume with a separate retry owner, transport health apart from data freshness.** How a client
  reconnects is the client's job; agents-io gives it the cursor, the epoch and the reason (§3). Only
  `aio attach` gets reconnect, as a client of its own.
- **Terminal streams with snapshot-then-live, input acks and credit-based output pause.** Live
  terminals belong to a display's machine-side component and to the executor link
  (docs/design/host-executor), not to the session API.
- **Quiet list projections, keyed stores, virtualised long lists, keymaps, ranked status unions.**
  Display internals.
- **One module for every subprocess.** Harness adapters already own their processes; not a client API.
- **Rules against auto-continuing an interrupted turn.** Already so: `ambiguous` is never retried
  (`events.ts:58`), and continuing is the explicit `resume_interrupted` control (`client.ts:50`).
- **Usage windows and "resume when the quota resets".** Usage is already reported (`usage` events,
  `run.ended.usage`); resuming at a time is scheduling, which agents-io does not do.
- **Per-module capability strings and a protocol version.** Modules already contribute features
  (`packages/protocol/src/module.ts:486-490,535-536`); only the client-side discovery frame is added (§0.1).
- **Rewind and fork.** Need harness support no adapter declares; no `caps` field until one does.
- **A work-orchestration database, a project or worktree as the central unit, an app that owns
  sessions next to its UI.** Against the ownership split above.
- **Ratchets, per-state component fixtures, "hit every surface" checklists.** Repository process;
  agents-io already ratchets module boundaries (`scripts/boundaries.baseline.json`).

## 10. Open questions

- **Decided (2026-12-05, under the ease-of-use direction):** `aio debug record` (§2.3) is a maintainer
  tool, not a user capability, and has no chat path on purpose: a chat path would invite copying session
  content out through a chat. It is the one documented exception to "every capability has a CLI and a
  lark-bot path".
- **Decided:** `sessions.itemOutputs` defaults to `"keep"` (function first), within the size caps of §4.
- A database restored from a copy keeps its epochs, so a client whose cursor lies between the restore
  point and the new head is not told. Bumping every epoch at a restore needs the restore to go
  through `aio` (or a marker outside the database); not designed.
- Whether `caps` should also carry `may` (what this caller may do), to spare a display one refusal.
- Whether remote sessions should keep whole item output on the executor and serve `item.get` over the
  link (bounded), or keep only the tail.
- Whether the chat queue card should be on by default for every channel with buttons, or only after
  the first queued input in a conversation.
