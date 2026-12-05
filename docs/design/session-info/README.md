# What a display needs to show about a session: title, where and how it started, its background work

> Status: design (2026-12-05), reviewed once (§11). Nothing here is built. Written against `main` at `6850d4e`; every
> `file:line` below was read then. Nothing was run.
> Builds on docs/design/session-placement (§1 `placement`, §1.2.2 the session index and
> `session.placed`, §4 `sessions.past`, §5 pane-hosted agents, §5.7 `session.close`, PL-1 to PL-11)
> and docs/design/client-session-api (§0.1 `client.features`, §4 `item.get`, proposed CL-3). A launch-material
> feature is being built in parallel (a config `launchMaterial` answering `{ v, rev, instructions }`,
> its `rev` kept with the session); this page treats it as an optional field (§3.6).
> The proposed invariant group is **SI** (session info, §8).

A display built around the agent says it lacks basic information about each session. It asks agents-io
for four things:

1. **A title the person sets** (`session.rename`): kept, and shown everywhere a session is named: the
   session list, `sessions.past`, a chat's `/status`, a card's header.
2. **What a session was started with** (`session.origin`), for sessions agents-io hosts and for earlier
   native sessions where a transcript or agents-io's records hold it:
   - the harness and its version, the model, the effort, the folder;
   - the hosting kind: a tab agents-io opened (with its tab id), headless, a terminal opened by hand and
     adopted, or an earlier session that is not running;
   - the machine, when it started and when it was last active;
   - the launch-material revision, when there is one.
   A value that is not known says `"unknown"`; it is never left out.
3. **Cards in the stream** (`item.detail`, `session.tasks`, `item.get`):
   - subagents: start, what each was asked, state, end, and its result or a pointer to it;
   - background commands: the command, state, exit, and a tail of output on request;
   - files the session changed or read.
   Each is given as far as each harness's transcript carries it, and §5.5 says per harness what is
   and is not available.
4. **Every list entry carries machine and hosting kind** (`sessions.where`): every `sessions` entry and
   every `sessions.past` entry, so a display can group by computer and badge rows without a second
   request. Today they do not always carry them (§1.1).

Pins are out of scope: another component keeps them.

Every item works without any display: from the CLI (`aio rename`, `aio origin`, `aio sessions`,
`aio item --tail`), from a chat (`/rename`, `/status`), and over the client frames. A display's plugin
gets the same answers through `KernelContext` (§7).

**Architecture guard.** As in session-placement and client-session-api:
- **Additive only.** The changes are new optional fields, new frame types, new event bodies, and new
  executor and bridge features. A client that knows none of them sees what it sees today. The one
  closed union a new value would break (`PastSession.titleSource`) gets the new value only for a client
  that declares the feature (§2.2).
- **The log is the record (PL-6).** Everything new that is kept is a durable event in the session's log,
  folded into the session index, so a rebuild gives the same rows. Pin and place tables are read only
  where they already are.
- **agents-io never writes a harness's files.** A rename is agents-io's title. It never writes Claude
  Code's `custom-title` or Codex's `session_index.jsonl`.
- **Never-hosted native sessions stay metadata (PL-10, OV-8 as amended).** Their origin fields (version,
  model, effort, entrypoint, times) are read from the bytes a listing already reads: the first 64 KiB of
  each file (Claude Code also reads its last 64 KiB today; Codex reads no tail, and none is added).
  The last-active time is the file's mtime, as `PastSession.lastAt` already is. They are given only in
  the answer to the caller who may read native sessions, and never stored.
- **Two new executor reads need the owner's approval (OV-1 amendment, §6).** They are a background
  task's output file and a subagent's transcript, both for a session the executor already follows.
- **No scheduling, no memory.** Nothing here picks a machine or a model, and nothing is kept for a
  display beyond the session log.

**Who reads what.** Readers are the same as for the frames each item extends:
- `sessions` and `session.origin` of a hosted session: owner and host connections. Another principal
  sees only the sessions it holds.
- `sessions.past` and the origin of a native session: owners and hosts only (PL-10).
- `session.rename`: who may archive may rename (PL-11's rule, §2.3).
- `item.get` and its tail: as a `full`-tier subscription (proposed CL-3, client-session-api; not yet
  in docs/INVARIANTS.md).
- A backend key gets `forbidden` for every new frame (PB-1).

## 0. Summary

| # | Requirement | Feature | Wire | Kept as | CLI | Chat | § |
|---|---|---|---|---|---|---|---|
| 4 | machine and hosting on every list entry | `sessions.where` | `SessionInfo.placement` on every entry (its `hosting` union unchanged), `placement.running`, `placement.tab`; `SessionInfo.createdAt` / `.lastAt`; `PastSession.hosting` / `.running` | derived from the index and the tables already kept | `aio sessions` columns `machine`, `hosting` | `/status` "Where:" (already) | §1 |
| 1 | a title the person sets | `session.rename` | `session.rename` frame; `SessionInfo.title` / `.titleSource`; `PastSession.titleSource: "person"` (declared); event `session.renamed` | `session.renamed` → index `renamed_title` | `aio rename <key> <title>` / `--clear`; title column in `aio sessions` | `/rename <title>`, `/status` line 1, card header | §2 |
| 2 | what it was started with | `session.origin` | `SessionOrigin` on `SessionInfo.origin` and `PastSession.origin`; `session.origin` frame; event `session.started`; `session.ready.version`; `Placement.harness.version`; executor `ExecOpenValue.tab` / `.started`, `ExecObserved.version`, feature `past.origin` + query op `past.origin.get` | `session.started` (a start that differs from the last) → index `origin_json`, `start_json` | `aio origin <key>`; `aio origin --native <machine> <kind> <id>` | `/status` "Started:" line | §3 |
| 3 | subagents, background commands, files as cards | `item.detail`, `session.tasks`, `item.get` (+ `item.get.tail`) | `ItemSummary.detail { subagent \| command \| files }`; event `task.updated`; `item.get` with `taskId` and `output.tail`; `HarnessSession.taskOutput`; executor query `task.output` (executor feature `task.output`); bridge feature `taskOutput` | `item.completed` / `task.updated` in the log; output tails are never stored | `aio tasks <key>`; `aio item <key> <id> [--tail n]` | process card steps (existing), `/status` "Background:" line | §4, §5 |

Order (§9): §1 and §2 first, then §3, then §4 and §5 per harness. Every step is one PR and can be
checked live on a development daemon.

## 1. Machine and hosting on every list entry (`sessions.where`)

### 1.1 Today

- **`SessionInfo.placement` can be missing.** `sessionInfo` adds it only when `placementOf` returns one
  (`packages/kernel/src/gateway.ts:6643`). `placementOf` returns `undefined` when it finds no instance
  (`gateway.ts:6717-6720`). That happens when all of these hold:
  - there is no module agent (`providedOf` gives nothing);
  - `sessionRun` throws because the agent is no longer configured;
  - the snapshot's harness is `''` because the log never bound one (`packages/session/src/log.ts:74`).

  A prepared session whose agent was removed is one example (it is listed through
  `records.launchedSessions`, `gateway.ts:6610`). Such an entry has neither machine nor hosting.
- **`placement.machine` can be wrong.** It is `place?.machine ?? LOCAL_MACHINE` (`gateway.ts:6751`).
  `placeFor` swallows every error (`gateway.ts:6775-6777`), so `place` is `undefined` when:
  - the executors module is not running;
  - an adopted session's machine is no longer enrolled.

  Such a session, which ran on another machine, is listed as `local`. `sessions` never reads the
  index's `machine` (from `session.placed`) or the `place:` record's `machine`. `pastHosted` has the
  same flaw in part: its fallback `?? row.machine` (`gateway.ts:7727`) is reached only when
  `placement()` returns `undefined`. When `placementOf` succeeds after `placeFor` swallowed an error,
  its `local` shadows `row.machine`.
- **`hosting` has no "not running".** It is `headless`, `pane` or `terminal` (`gateway.ts:6745-6746`),
  a closed union (`packages/protocol/src/client.ts:516`); `headless` is the default for anything not
  pane or terminal:
  - A pane session that exited stays `pane`, with `placement.pane` left out (`gateway.ts:6749`).
  - An adopted session whose terminal ended stays `terminal`.
  - `SessionInfo.live` only says that a lane exists in this process.
- **The herdr tab id never reaches the host.** The executor journal keeps it
  (`tab.done { tab }`, `packages/executor/src/journal.ts:71`). `ExecOpenValue` carries only the pane
  (`packages/protocol/src/exec-wire.ts:808-821`), and `ExecPaneTab` has no tab id (`exec-wire.ts:857-869`).
- **Times are missing from `sessions`.** `SessionInfo` has no `createdAt` or `lastAt`
  (`packages/protocol/src/client.ts:830-858`). The index has both (`packages/kernel/src/session-index.ts:58-59`),
  but only `sessions.past` gives them.
- **`PastSession` has no hosting.** It has a required `machine` (`client.ts:708`), but no hosting and no
  running state (`client.ts:697-721`). `pastHosted` computes the whole `Placement` and drops `hosting`
  (`gateway.ts:7706-7736`). A native entry hints at a terminal only through `native.live`.
- **`AdminSession` (`KernelContext.sessions.list()`) has two flaws:**
  - It reads every session's whole log on each call, to find `lastEventAt` and the reply route
    (`gateway.ts:1903-1923`).
  - It never fills `topic`, although `AdminSession` declares it (`packages/protocol/src/admin.ts:295`).
    So the ACP server's session list, which shows `s.topic?.title` (`packages/daemon/src/acp-server.ts:359`),
    never has a title.
- `SessionInfo.observed.machine` is a machine **id** (`m_…`), not a name (`client.ts:846-851`).
  `placement.machine` is the name.

### 1.2 Change

**Every `sessions` entry has `placement`, and `placement.machine` is the session's machine.**
`placementOf` stops returning `undefined` for a listed session:

- **The instance.** It is the provided adapter's id, else the run's, else the bound harness, else the
  index's `session.placed.instance`. When none of these is known, `harness` is left out (it is already
  optional) and every other field is still given.
- **The machine.** The first of these that answers:
  1. `placeFor(…)` (`HarnessAdapter.placeOf`).
  2. The `place:` record's `machine` (`packages/kernel/src/session-create.ts:31-56`).
  3. The machine named in a placed instance `@<machine>/<target>` (`parsePlacedInstance`).
  4. The index's `machine`, folded from `session.placed`.
  5. `local`, only when none of the above names another machine and the session is not a module
     agent's. For a session agents-io's own lanes run, this is a fact, not a guess (PL-1): agents-io
     creates no other kind of session elsewhere.

  A module agent's session (`providedOf`) whose module is gone is the exception: its adapter's
  `placeOf` could have placed it anywhere. It takes `session.placed.machine` or the `place:` record
  (steps 2 and 4). When neither exists, it is listed as `local`. That is a known limit of PL-1, written
  down beside it, not a fact.

  When a fallback is used, `self` is false for a machine other than `local`, and `state` is left out:
  the machine's state cannot be read.
- `pastHosted` uses the same function, so its `machine` is the same as the entry's `placement.machine`.
- **`hosting` keeps its closed union** (`client.ts:516`): adding `unknown` to it would not be additive.
  `headless` stays the value for any session that is neither pane-hosted nor in a terminal. That is a
  fact about agents-io, not a default: such a session is run by agents-io's own adapter, with no
  terminal, whenever it runs (SI-1). `unknown` exists only on the new unions, `PastSession.hosting` and
  `SessionOrigin.hosting`.

**New fields on `Placement`** (feature `sessions.where`):

```ts
// packages/protocol/src/client.ts, Placement (additions)
/**
 * Whether a process of its harness runs this session now, so a message is answered without starting
 * one. A listing is synchronous (`Gateway.sessions()` / `sessionInfo`, gateway.ts:6608-6645): this is
 * read only from what the host already holds, never queried (no `pane.tabs` call from a listing):
 *  - headless: its lane is open and the harness is open (`Lane.harnessOpen()`, session/src/lane.ts:649);
 *  - pane: the same `harnessOpen()` of its lane, or the remote adapter's binding state for it, as
 *    `paneShown` already reads (gateway.ts:6749);
 *  - terminal (adopted): the entry is in the machine's latest observed list (`ObservedEntry.live: true`,
 *    executor/src/observe/discover.ts:283), whatever its `state`. `state` (running / idle /
 *    requires_action) is the agent's activity, not whether its process is alive: an idle adopted
 *    terminal is running.
 * `"unknown"`: its machine is away, so the host's binding state is stale.
 */
running: Type.Optional(Type.Union([Type.Boolean(), Type.Literal('unknown')])),
/** Feature `sessions.where`: the herdr tab agents-io opened for a pane-hosted session, only while `running` (herdr may give its ids to another tab after). */
tab: Type.Optional(Type.Object({ mux: Type.Literal('herdr'), server: Type.String(), id: Type.String() })),
```

`tab` needs the executor to send the tab id, which is the additive `ExecOpenValue.tab` and
`ExecPaneTab.tab` under the executor feature `pane.tab` (§3.4). An older executor's pane session has
`pane` and no `tab`.

**New fields on `SessionInfo` and `PastSession`:**

```ts
// SessionInfo (additions, feature `sessions.where`): from the index row, the same values as its `sessions.past` entry
createdAt: Type.Optional(Type.Number()),  // its first durable event (epoch ms)
lastAt: Type.Optional(Type.Number()),     // its latest durable event, `session.archived` not counted

// PastSession (additions, feature `sessions.where`)
/**
 * hosted: its `placement.hosting`.
 * native: `terminal` while `native.live`; else inferred from its file (§3.5: Claude Code's
 * `entrypoint`, Codex's `source`, with `origin.basis.hosting: "inferred"`); else `"unknown"`.
 * A display badges a never-hosted native entry "earlier, not running" (or "live terminal"), never
 * "headless" (§7).
 */
hosting: Type.Optional(Type.Union([Type.Literal('headless'), Type.Literal('pane'), Type.Literal('terminal'), Type.Literal('unknown')])),
/** hosted: its `placement.running`. native: true while `native.live`, else false (no process holds it). */
running: Type.Optional(Type.Union([Type.Boolean(), Type.Literal('unknown')])),
```

- **The four hosting badges** a display draws (§7) come from `hosting` and `running`:
  - a tab agents-io opened: `pane`, with `tab` while it runs;
  - headless: `headless`;
  - a terminal opened by hand and adopted: `terminal`, with `observed: true`;
  - an earlier session that is not running: `running: false`.
- **`AdminSession`:**
  - `lastEventAt` comes from the index's `lastAt` instead of a full log read.
  - `topic` is filled from `topics.bySession` (the fix for ACP titles).
  - `conversation` keeps its log read for now, and it is the only one. A later step can add a
    `last_route` column to the index and drop that read too.
- `SessionInfo.observed.machine` stays a machine id (it is documented as such). A display uses
  `placement.machine`.

### 1.3 CLI and chat

- `aio sessions` gets `machine` and `hosting` columns (`pane·tab 3`, `headless`, `terminal`,
  `… (not running)`) and the title (§2). `--json` gives the frame's answer as is.
- `/status` already prints the "Where:" line (`whereLine`, `packages/kernel/src/placement.ts:63`). It
  gets the tab and "not running" from the new fields.

### 1.4 Tests

The tests below are tagged `#SI-1`.

- A prepared session whose agent was removed is listed with `placement.machine` and `hosting`.
- A remote session with the executors module stopped is listed with its machine (from `session.placed`),
  not `local`.
- `sessions.past` gives the same machine for a hosted session as `sessions` does.
- A pane session that exited has `hosting: "pane"`, `running: false`, and no `tab`. A listing sends no
  executor query (checked with a counting executor link).
- An idle adopted terminal (`state: "idle"`, still `live`) has `running: true`; one gone from the
  observed list has `running: false`.
- A native entry with `native.live` has `running: true` and `hosting: "terminal"`.
- `AdminSession.topic` is filled.
- `KernelContext.sessions.list()` reads no whole log, checked with a counting log.

## 2. A title the person sets (`session.rename`)

### 2.1 Today

- A title is given once, by `session.create` (`title`, `client.ts:140-141`; `aio new --title`), and
  written into `session.placed.title`. That event is "never written again" (`packages/protocol/src/events.ts:216-224`).
- Topics have their own title in their own table (`packages/session/src/topics.ts:145-180`), made by the
  model (`topic-title`, `setAutoTitle`) or given (`/new <title>`, `topic.switch`).
  `TopicRegistry.setTitle` (`topics.ts:338-347`) has no caller outside tests.
- There is no kernel rename: no frame, `KernelContext` call, chat command, CLI command or event. The
  persona-runtime module keeps a title of its own (`packages/persona-runtime/src/driver.ts:798-803`) that
  the kernel never sees.
- Shown titles disagree:

  | Where | Shows |
  |---|---|
  | `sessions.past` hosted | topic, then create title, then first line (`gateway.ts:7721-7722`) |
  | `/status` line 1 | topic only (`gateway.ts:5292`) |
  | card header | topic only (`gateway.ts:4314`) |
  | ACP list | nothing (§1.1) |
  | `SessionInfo` | no title |

### 2.2 Change

**One frame** (in `CLIENT_FRAME_TYPES`; `OpFrameType` in `packages/kernel/src/client-ops.ts:29` gains
`'session.rename'`):

```jsonc
{ "v": 1, "type": "session.rename", "id": "r1", "sessionKey": "coder:abc", "title": "Fix the README", "opId": "…" }
// title: 1-200 characters after trimming, newlines collapsed to spaces (as session.create's), and
//   control and bidi-override characters stripped;
// null: clear the person's title (the session falls back, below).
// →
{ "sessionKey": "coder:abc", "title": "Fix the README", "titleSource": "person" }   // SessionRenameAnswer
```

**One event, durable, card tier, never withheld.** It carries no content but the title the person
gave, as `session.placed.title`:

```ts
// packages/protocol/src/events.ts
T('session.renamed', { title: Type.Union([Type.String(), Type.Null()]), by: Type.String() }),
```

- Written by the daemon only. The lane drops one an adapter sends, as it does `session.placed` and
  `session.archived` (it joins that `case` list, `packages/session/src/lane.ts:2101`). A remote filter
  never passes it (it is not in `HARNESS_BODIES`).
- It does not place a session: it joins the first-event exclusion list beside `session.archived`
  (`gateway.ts:847`), so renaming a prepared session does not open it on a machine.
- One event per change. Renaming to the same title writes nothing.
- The index folds it into a new column `renamed_title`: the latest wins, and `null` clears it. The
  column is in `KEPT_GROUPS` (`session-index.ts:104`), so a trimmed log's rebuild keeps it (PL-6).
- It moves no time: `lastAt` stays, as for `session.archived` (`session-index.ts:316`). Renaming is
  not activity.
- Added to the card tier's whitelist (`packages/session/src/tier.ts:13-38`) beside `session.archived`,
  so every client's list follows.

**One title function** (`Gateway.titleOf(key)`), used everywhere a session is named. It takes the first
of these that exists:

| Source | `titleSource` |
|---|---|
| the person's title (`renamed_title`) | `person` |
| the topic's title | `topic` |
| the create title (`session.placed.title`) | `session` |
| the first line of the first input | `first_message` |

It feeds:
- `SessionInfo.title` and `.titleSource` (new; `titleSource` is a new field whose union includes `person`);
- hosted `sessions.past` entries;
- `/status` line 1;
- the card header (the compositor's `title()`, `gateway.ts:4314`);
- `AdminSession` and the ACP list;
- `aio sessions` and `aio sessions --past`;
- chat `/past`;
- `/topics`, `topic.list` and `topic.changed` for a topic session (below);
- the agent tool `session_list` (`packages/host-mcp/src/tools.ts:1315-1332`).

**A topic session's rename does not write the topic table.** Writing it (`TopicRegistry.setTitle`
marks the topic `explicit`, `topics.ts:338-347`) would make the topic table a second store of the
person's title, and `--clear` would change nothing visible: `titleOf` would fall back to the topic's
title, which would still hold the person's. Instead:
- `/topics`, `topic.list` and `topic.changed` name a topic session through `titleOf`, so they show the
  person's title while there is one, and the topic's own after a clear.
- `setAutoTitle` skips a session whose index row has `renamed_title`: the model does not spend a call
  on a title nobody sees. After a clear, the topic's own title (auto or given) shows again, and the
  auto-title may run again at the next turn as today.

So the person's title is kept only as `session.renamed` (SI-2), and a clear falls back as the
`titleOf` table above says.

**`PastSession.titleSource` is a closed union** (`client.ts:713`). A `sessions.past` frame that says
`declares: ["session.rename"]` gets `person`. Any other frame gets `session` for the same title. The
same goes for `KernelContext.sessions.past` with `declares`.

**U20.** A person's title is not model output, so the rename is always kept. But showing it on a card
or in `/status` of a conversation that an `outbound.scoped` host checks (`titleChecked`,
`gateway.ts:4174-4178`) is a send. It is asked of that host once per title (`titleAllowed`,
`kind: "title"`, `gateway.ts:4184-4191`). Frames and the CLI show the person's title at once: their
readers are never withheld. For a checked conversation:
- **Where the allow is kept.** The gate keeps an in-memory set of allowed (conversation, title) pairs.
  It is not in the log (a verdict is not the session's record, PL-6) and not in a table. After a
  daemon restart it is empty, and the host is asked again the first time that conversation would show
  the title.
- **Until `allow`,** that conversation shows `titleOf` without the person's title: the topic's, the
  create title or the first line, each under the check it has today. A `deny` or `hold` keeps it so;
  the person's title is still kept and still shown everywhere else.
- **A `/rename` typed in that same conversation is not asked:** the person sent the title there
  themselves. The gate adds the (conversation, title) pair at once.
- **The operation id.** Today's `title:` id uses the turn (`title:<sessionKey>:<turnId>`,
  `gateway.ts:4186`); a rename has no turn. A rename's is `title:<sessionKey>:rename:<seq>`, where
  `<seq>` is its `session.renamed` event's seq, and the request's `turnId` is `rename:<seq>` (the
  `Delivery` shape keeps a required `turnId`).

**Not done:**
- A rename does not relabel the herdr tab agents-io opened (PL-9 touches herdr only to open and to
  close; owner question §10).
- A rename does not write the harness's own title.
- The persona-runtime module's `session.rename` stays its own. A plugin that wants the shared title
  calls `KernelContext.sessions.rename` (§7).

### 2.3 Who may rename

Who may rename is the same as who may archive, decided by the same code as PL-11 (`archiveSession`,
`gateway.ts:5914-5925`). The kernel decides it: a deployment's `Policy.control` is not asked.

- An owner's or a host's call may rename any session.
- Any other principal may rename only a session it holds. This includes a display's plugin acting as
  its own `external:<name>` (`sessionHolder`, `ControlArgs.holder`'s rule).
- Anyone else gets `forbidden`.
- A task run's key (`run:`) gets `unsupported`. A session the daemon does not know gets `not_found`.
- A never-hosted native session cannot be renamed: it has no log, and keeping its title anywhere would
  store a value about it, which OV-8 forbids. It has no `sessionKey`, so the frame answers `not_found`.
- Renaming an archived session does not unarchive it (a rename is not activity: no `lastAt`, no
  `input.admitted`).
- A backend key gets `forbidden` on the frame (PB-1).
- `opId` makes a retry answer the first rename (PR-3).

### 2.4 CLI and chat

- `aio rename <key> <title…>` and `aio rename <key> --clear`. Exit codes: 65 for a refused value
  (`invalid_frame`, `not_found`, `unsupported`), 69 for an older daemon, 77 when not allowed.
- `aio sessions` shows the title column. `aio new --title` is unchanged.
- Chat `/rename <title>` and `/rename --clear` rename the chat's current topic session, as the sender,
  under the same rule. They are added to the owner-commands module (`packages/daemon/src/owner-commands.ts`,
  beside `/archive`), not to `KERNEL_COMMANDS`, so no module's command name is taken.
- `/status` line 1 shows `titleOf`.

### 2.5 Tests

The tests below are tagged `#SI-2`.

- A rename writes one `session.renamed`, and the same title again writes none.
- `null` clears it, and the title falls back to the topic's, then the create title, then the first line.
- The index is rebuilt after a trim, and the title stays.
- The same title shows in `sessions`, `sessions.past` (`person` only when declared), `/status`, the
  card header (`FakeChannel`) and `AdminSession`.
- A topic session's rename leaves the topic table unchanged. `/topics`, `topic.list` and `topic.changed`
  show the person's title, `setAutoTitle` skips the session, and `--clear` brings the topic's own
  title back.
- An outsider gets `forbidden`, and a holder plugin is allowed. A rename of an archived session leaves
  it archived.
- `opId` replay.
- A scoped host's `deny` keeps the old title on that conversation's card while the frame shows the new
  one. After a restart the host is asked again. A `/rename` typed in that conversation is not asked.
- Control and bidi characters are stripped.

## 3. What a session was started with (`session.origin`)

### 3.1 Today

What agents-io keeps, and where (details in the survey behind this page; the main points):

- **`session.placed`** (`events.ts:225-233`): `agent`, `machine`, `machineId`, `cwd`, `kind`, `instance`,
  `title`. It is written once, at the first open (`gateway.ts:6786-6810`) or at `session.create`. It has
  no model, effort, version, hosting or tab.
- **`place:<key>` records** (`session-create.ts:31-56`): `pane: {label}` is the only durable proof that a
  session was created in a tab, and it lives in a table, not in the log.
- **Model and effort as asked:** `config.changed` (`events.ts:244-254`) and `turn.started.run`
  (`packages/protocol/src/run.ts:8-16`). As reported: `session.ready.model` (Claude Code headless from
  `system/init`, a pane from its transcript), `permission.mode.model` (adopted), `model.fallback`.
  Codex, ACP and the bridge send no `session.ready`. Codex knows `res.model`, `res.reasoningEffort` and
  `res.thread.cliVersion` at open and keeps only model and effort in memory
  (`harness/codex/src/harness.ts:721-728`; `Thread.cliVersion`, `harness/codex/src/generated/v2/Thread.ts:76`).
- **Harness version is not recorded per session anywhere a client can read it.**

  | Where a version exists | What happens to it |
  |---|---|
  | each adapter's `probe()` (`HarnessAdapter.probe`, `packages/protocol/src/harness.ts:214`) | kept only as caps by the lane |
  | an executor's `hello` (each instance's version, `packages/executor/src/bindings.ts:1338`) | the remote adapter's "probe" source; not kept per session |
  | Claude Code `system/init` (`claude_code_version`, SDK `sdk.d.ts:5925`) | kept only inside an internal `native` event |
  | the Claude registry `version` (`packages/executor/src/observe/discover.ts:617`) | dropped: `ObservedEntry` has no field for it |
  | Claude transcript lines (`version`) | read by nothing |
  | Codex `session_meta.cli_version` | read by nothing |

- **Times:** the index's `createdAt` and `lastAt` are the first and the latest durable event
  (`session-index.ts:313-317`). For an adopted terminal that is the adoption, not when its agent began.
  The observed entry's process start (`ObservedEntry.startedAt`) shows only in `machines`.
- **Effort is never known** for an adopted Claude terminal (`placement.effort` is forced off,
  `gateway.ts:6742`) or for a Claude transcript (it carries none).
- **Launch material:** no code on this branch.
- **Native files are read only for listing:**
  - Claude (`harness/claude-code/src/past.ts`): `cwd`, `createdAt`, title, `lastAt`, `bytes`.
  - Codex (`harness/codex/src/past.ts:176-235`): `cwd`, `createdAt`, title, the subagent `source`.
  - Not read: version, model, `entrypoint`, `turn_context`.

### 3.2 The shape: `SessionOrigin`

A new object, on `SessionInfo.origin` and `PastSession.origin`, and as the `session.origin` frame's
answer. Every field is present but two: a value that is not known is the string `"unknown"`, never
left out. This differs on purpose from PL-1's "omitted", which stays the rule for `Placement`'s own
fields. `basis` says how each value is known.

The two allowed omissions:
- `harness.instance` is the host's instance name. A never-hosted native session has none, and there is
  nothing for it to be unknown about.
- `modelName` is the name a person chose. When nobody chose one (the agent's default), there is no name
  to give. `model` says the id either way.

```ts
// packages/protocol/src/client.ts (feature `session.origin`)
const Unknown = Type.Literal('unknown');
// recorded | reported | transcript | asked | probe | inferred | not_yet (an older executor or daemon cannot tell yet) — open set; §3.3, §3.5
export const OriginBasis = Type.String();
export const SessionOrigin = Type.Object(
  {
    /** The machine's name on this host (`local` for the daemon's own). */
    machine: Type.String(),
    /** How it was started: headless | pane (a tab agents-io opened) | terminal (a terminal a person started) | unknown. */
    hosting: Type.Union([Type.Literal('headless'), Type.Literal('pane'), Type.Literal('terminal'), Unknown]),
    /** A terminal a person started by hand that agents-io adopted (`observed`); false for one agents-io started. */
    adopted: Type.Union([Type.Boolean(), Unknown]),
    /** The herdr tab agents-io opened at that start (historic: compare with `placement.tab` before joining); `none` when not pane-hosted. */
    tab: Type.Union([Type.Object({ mux: Type.Literal('herdr'), server: Type.String(), id: Type.String(), pane: Type.Optional(Type.String()) }), Type.Literal('none'), Unknown]),
    harness: Type.Object({
      kind: Type.String(),                       // claude-code | codex | … | unknown
      instance: Type.Optional(Type.String()),    // the host's instance, hosted sessions only
      version: Type.String(),                    // e.g. "2.1.322"; unknown
      /** What started it, as the harness names it (Claude Code `entrypoint`: cli, sdk-ts…; Codex `originator` / `source`); unknown when its files do not say. */
      client: Type.Union([Type.String(), Unknown]),
    }),
    /** The model id it started on: the first the harness reported, else the first turn's planned one; unknown. */
    model: Type.String(),
    /** The name it was started with, when one was chosen (`placement.model` at the start: a preset, a catalog name). */
    modelName: Type.Optional(Type.String()),
    effort: Type.String(),                       // as the start asked or the harness reported; unknown
    /** The folder, the home shortened to `~` (PL-1); unknown. */
    cwd: Type.String(),
    /** When its agent's own session began (epoch ms): may be before `SessionInfo.createdAt` (adopted, resumed). */
    startedAt: Type.Union([Type.Number(), Unknown]),
    /** Its last activity (epoch ms): hosted, the index's `lastAt`; native, its file's mtime, the same value as its `PastSession.lastAt`. */
    lastActiveAt: Type.Union([Type.Number(), Unknown]),
    /** The launch material it was started with (§3.6): its `v` and `rev`; `none`: agents-io gave none; unknown: before the feature. */
    launchMaterial: Type.Union([Type.Object({ v: Type.Number(), rev: Type.String() }), Type.Literal('none'), Unknown]),
    /** How each field above is known, by field name. */
    basis: Type.Record(Type.String(), OriginBasis),
  },
  { additionalProperties: true },
);
```

- **Origin and placement answer different questions.** `origin` is "what it started with".
  `placement` is "where it runs now, and what its next turn runs". When a session's harness is started
  again (a reopen after a model change, a pane restarted after an exit, a daemon restart), `origin`
  stays the first start's. The latest start's version is `placement.harness.version` (new, optional).
- **`model` and `modelName`.** `model` is an id the harness used. `modelName` is the name chosen
  (session-placement §2.3).
- **What the four requested hosting kinds map to:**

  | Requested kind | `SessionOrigin` |
  |---|---|
  | tab agents-io opened | `hosting: "pane"`, `tab` |
  | headless | `hosting: "headless"` |
  | terminal opened by hand and adopted | `hosting: "terminal"`, `adopted: true` |
  | earlier session, not running | the entry's `running: false` (§1.2) with any of the above |

  For a never-hosted native session: `hosting` is inferred from its file (§3.5, `basis.hosting:
  "inferred"`), and `adopted: false`.
- **The `session.origin` frame's answer carries running state:** `{ origin: SessionOrigin, running:
  boolean | "unknown", placement?: Placement }`. `running` is the entry's (§1.2). `placement` is given
  for a hosted session. So "an earlier session, not running" needs no second request.

### 3.3 Where it is kept: `session.started`

**One new event**, written by the daemon (the lane drops one an adapter sends) when a harness start
differs from the session's last recorded one: the first open, an adoption, a pane started again in a
new tab, a new version, model or effort. Lanes are evicted when idle (`gateway.ts:6386`) and reopened
on the next message. A reopen whose fields all equal `start_json` writes nothing, so the log does not
grow with idle cycles. It is durable, card tier, never withheld, and carries no content:

```ts
T('session.started', {
  machine: Type.String(),
  machineId: Type.Optional(Type.String()),
  kind: Type.Optional(Type.String()),
  instance: Type.Optional(Type.String()),
  version: Type.Optional(Type.String()),
  versionFrom: Type.Optional(Type.Union([Type.Literal('reported'), Type.Literal('probe'), Type.Literal('transcript')])),
  client: Type.Optional(Type.String()),
  hosting: Type.Union([Type.Literal('headless'), Type.Literal('pane'), Type.Literal('terminal')]),
  adopted: Type.Optional(Type.Boolean()),
  tab: Type.Optional(Type.Object({ mux: Type.Literal('herdr'), server: Type.String(), id: Type.String(), pane: Type.Optional(Type.String()) })),
  cwd: Type.Optional(Type.String()),
  modelName: Type.Optional(Type.String()),          // the chosen name, as asked
  model: Type.Optional(Type.String()),              // the id: reported at open (Codex `res.model`), else as asked
  modelFrom: Type.Optional(Type.Union([Type.Literal('reported'), Type.Literal('asked')])),
  effort: Type.Optional(Type.String()),
  effortFrom: Type.Optional(Type.Union([Type.Literal('reported'), Type.Literal('asked')])),
  nativeStartedAt: Type.Optional(Type.Number()),    // the harness's own session began earlier (adopted, resumed): its first line / process start
  launchMaterial: Type.Optional(Type.Object({ v: Type.Number(), rev: Type.String() })),
  restart: Type.Optional(Type.Boolean()),           // not the first start
}),
```

- **Where its values come from.** The lane writes it after `open` answers, from:
  - what the gateway already derives for `session.placed` and `placement`: machine, cwd, kind,
    instance, hosting, the chosen name;
  - the run: model and effort as asked;
  - what the open itself reports: `HarnessSession.started`, below.
- **It is written at each start that differs, even after the first.** A pane restarted after an exit
  opens a new tab, and an upgrade can change the version, so each differing start is kept. The
  comparison leaves out `restart` and `nativeStartedAt`, which differ on every reopen.
- **It moves no time.** Like `session.archived` and `session.renamed`, it does not move `lastAt` (the
  rule at `session-index.ts:316` grows to these two). Otherwise a daemon restart, which reopens lanes,
  would re-order `sessions.past`.
- **It does not place a session.** It joins the first-event exclusion list (`gateway.ts:847`) and the
  lane's drop list (`lane.ts:2101`), beside `session.renamed`.
- **The index folds two columns:**
  - `origin_json`: the first `session.started`, then filled in by later reports. The first
    `session.ready.model` or `permission.mode.model` after it sets `model` when the start had none or
    had it only as asked. The first `session.ready.version` sets `version` the same way.
  - `start_json`: the latest `session.started`, for `placement.harness.version` and for
    `placement.tab`'s join.

  Both are in `KEPT_GROUPS`. A rebuild gives the same rows (PL-6).
- **Older sessions, with no `session.started`.** At the index's open, the migration fills `origin_json`
  from the log:
  - `session.placed` gives machine, cwd, kind and instance (`basis: recorded`).
  - The first `config.changed`, or the first `turn.started.run`, gives model and effort
    (`basis: asked`).
  - The first `session.ready.model` gives the model (`basis: reported`).
  - `session.bound.observe` gives `hosting: "terminal"` and `adopted: true` when not `origin: "pane"`.
    With `origin: "pane"` it gives `hosting: "pane"`.
  - Else `hosting` is `headless` when it ran on an in-process or remote harness agents-io drove.
  - Else `hosting` is `unknown`.
  - Version and launch material are `unknown`.

  The `place:` record's `pane` is read as today (it is not in the log). It makes `hosting: "pane"`
  for a pane session that has no `origin: "pane"` binding, with `basis.hosting: "recorded"`.

**Two harness seams** (additive):

```ts
// packages/protocol/src/harness.ts, HarnessSession (optional): what the open learned about the start
readonly started?: { version?: string; createdBy?: string; model?: string; effort?: string; client?: string; startedAt?: number; tab?: { server: string; id: string; pane?: string } };
// version: the harness running now; createdBy: the version that created the native session, when it differs (Codex `thread.cliVersion`)

// events.ts, `session.ready` gains an optional `version` (Claude Code: `system/init.claude_code_version`)
T('session.ready', { nativeId: Type.Optional(Type.String()), model: Type.Optional(Type.String()), version: Type.Optional(Type.String()) }),
```

- **Codex** fills `started` at open from `res.model`, `res.reasoningEffort` and the app-server's own
  version (`server.version`, `harness/codex/src/harness.ts:354`), which is what runs now. Two thread
  fields are kept apart:
  - `res.thread.cliVersion` is the version of the CLI that *created* the thread (`Thread.ts:76`). On a
    resume it is not the running harness. It is used only for the first-start origin's `version` (what
    the session was started with; `basis.version: "reported"`), never for `placement.harness.version`,
    which takes `server.version` from each start.
  - `res.thread.createdAt` is Unix **seconds** (`Thread.ts:56-58`). It is multiplied by 1000 into
    `startedAt` (ms).

  Today these are dropped (`harness.ts:721-728`). Codex is not made to send `session.ready`, because
  hosts time a turn's start by it (`events.ts:290-294`).
- **ACP** fills `version` from `agentInfo.version`, and `model` from the agent's `currentValue` config
  option when it has one (`harness/acp/src/session.ts:449-459`).
- **The bridge** gets an optional `started` in its open answer, under bridge feature `origin`.
- **The remote adapter** fills it from the executor's `ExecOpenValue.started` and `ExecOpenValue.tab`,
  new optional fields under executor features `origin` and `pane.tab`.
- **When an adapter has no `started`,** the lane writes the probe's version with `versionFrom: "probe"`.
  That is the instance's version when it was probed. It is shown as `basis.version: "probe"`, never as
  reported.

### 3.4 Pane-hosted and adopted sessions: from the transcript and the registry

The executor already reads, on the machine that runs the session:
- the Claude transcript (`packages/executor/src/observe/parse-claude.ts`);
- Claude's registry file, `sessions/<pid>.json`, with `version` and `entrypoint`
  (`discover.ts:610-618`);
- the herdr tab it opened (`tab.done`).

It gives those to the host as metadata only, the kind OV-8 allows:

- **Pane-hosted:**
  - `ExecOpenValue.started.version` comes from the first transcript line's `version` or the registry's.
  - `.startedAt` is the launch's.
  - `ExecOpenValue.tab` comes from `tab.done`.
  - The model comes from `--model` (asked), then the transcript's first main-thread assistant
    `message.model` (reported, through `session.ready`, `packages/executor/src/pane/session.ts:1106-1112`,
    which gains `version`).
  - Effort is as asked (`--effort`, `packages/executor/src/pane/command.ts:138-146`). The transcript does
    not carry effort, so a pane started without `--effort` has `effort: "unknown"`.
- **Adopted terminal:**
  - `ExecObserved` gains `version` and `client` (`entrypoint`): registry fields, not titles or content
    (OV-8's metadata list grows by these two).
  - At adoption, the observe binding's `started` carries them, plus `startedAt`: the transcript's first
    line's `timestamp`, else the process start.
  - The model comes from the transcript (`permission.mode.model`). Effort is `unknown`.
  - The process's argv is not read (the observe rules forbid a foreground argv), so a `--effort` typed
    by hand is never known.

### 3.5 Earlier native sessions, without storing anything

A never-hosted native session's origin is read from the same bytes a listing already reads (PL-10):
- Claude Code: each file's first 64 KiB, and its last 64 KiB as today;
- Codex: each rollout's first 64 KiB only. The Codex reader reads no tail (`harness/codex/src/past.ts:11-21`),
  and none is added.

The last-active time is not read from any line. It is the entry's mtime-based `lastAt`
(`harness/claude-code/src/past.ts:200`, `harness/codex/src/past.ts:130`), so `origin.lastActiveAt`
and `PastSession.lastAt` never disagree. It is returned in the `sessions.past` entry (`PastSession.origin`) to the
caller who may read native sessions. It is never written to the log, the index or the journal (OV-8 as
amended). The fields come from:

| Field | Claude Code transcript | Codex rollout |
|---|---|---|
| `harness.version` | the first line's `version` | `session_meta.payload.cli_version` |
| `harness.client` | `entrypoint` (`cli`, `sdk-ts`, `sdk-cli`, …) | `originator` and `source` |
| `hosting` (`basis: "inferred"`) | `native.live` → `terminal`; else `cli` → `terminal`, `sdk-*` → `headless`; else `unknown` | `native.live` → `terminal`; else `source: cli` → `terminal`, `exec` → `headless`; else `unknown` |
| `model` | the first main-thread assistant line's `message.model` in the head, skipping `<synthetic>` (as `harness/claude-code/src/session.ts:1041` does), else `unknown` | the first `turn_context` line's `model` in the head, else `unknown` |
| `effort` | `unknown` (not in Claude transcripts) | the first `turn_context`'s reasoning effort in the head, else `unknown` |
| `cwd` | the first line's `cwd` (already read) | `session_meta.cwd` (already read) |
| `startedAt` | the first line's `timestamp` (already read as `createdAt`) | `session_meta.timestamp` (already read) |
| `lastActiveAt` | the file's mtime (`PastSession.lastAt`) | the same |
| `launchMaterial` | `none` | `none` |
| `adopted` | false | false |

Field names in the Codex rollout come from Codex's format (the repo has no rollout fixture). Increment
§9 step 5 adds recorded fixtures before relying on them.

- **Codex's head is often all `session_meta`.** That line often exceeds 64 KiB (it carries the base
  instructions; `harness/codex/src/past.ts:140` already reads fields out of a cut line). Then no
  `turn_context` line is in the head, and `model` and `effort` are `unknown` for many Codex rollouts.
  `cli_version`, `originator` and `source` sit early in `session_meta` and are read from the cut line.
- **`hosting` here is an inference.** `sdk-*` or `exec` says the harness was scripted, not that
  agents-io's headless lane ran it. So `basis.hosting` is `"inferred"`, the raw `harness.client` is
  kept, and a display badges such a session "earlier, not running" (or "live terminal" while
  `native.live`), never "headless" (§7).

- **Another machine.** Its `past.list` answer carries the same fields under a new executor **feature**
  `past.origin` (a capability the executor's `hello` lists). `EXEC_PAST_LIMITS` (`exec-wire.ts:930`)
  gains `versionChars: 64`, `modelChars: 128` and `clientChars: 64`. An older executor's entries have `cwd`, `startedAt` and `lastActiveAt`. Every
  other field is `unknown`, with `basis: "not_yet"` saying why.
- **One session's origin on request.** A `session.origin` frame, `{ sessionKey }` or
  `{ machine, kind, nativeId }`, answers `{ origin: SessionOrigin, running, placement? }` (§3.2):
  - For a hosted session, it is the index's origin, with each `unknown` filled where the session's bound
    native file holds it (`basis: "transcript"`). The file is read by a new optional
    `HarnessAdapter.pastOrigin?(nativeId)` on this machine, or on another by a new executor **query op**
    `past.origin.get { kind, nativeId }` (in `EXEC_QUERY_OPS`, `exec-wire.ts:919`, offered under
    feature `past.origin`). The values are not stored.
  - For a native session, it is the same reader.

  This fills a version for sessions hosted before `session.started`. It is never done on a `sessions`
  listing: listings read no files.
- **Readers.** For a hosted session: as `sessions`. For a native session: as `sessions.past`'s native
  part (owner, host; a plugin under the owner's identity; anyone else `not_allowed`, and no executor is
  asked).

### 3.6 Launch material

When the parallel launch-material feature hands material to a start, `session.started.launchMaterial`
carries `{ v, rev }` (never `instructions`):
- the origin shows it;
- `/status` prints `launch material r<rev>`;
- `aio origin` prints it.

A session whose start had no material, from a daemon that has the feature, shows `none`. A session
started before the feature shows `unknown`. If the other branch keeps `rev` in a record outside the log,
`session.started` copies it there at the start, so the log stays the record (PL-6). This must be
settled when the two branches meet (§10).

### 3.7 CLI and chat

- `aio origin <key>` prints one field per line with its basis. For example:
  `version 2.1.322 (reported)`, `effort unknown (the transcript does not say)`.
  `aio origin --native <machine> <kind> <nativeId>` does the same for a native session (owner).
  `--json` gives `SessionOrigin`.
- `aio sessions --past` gets `version`, `model` and `hosting` columns from `PastSession.origin`.
- `/status` gets one line after "Where:":
  `Started: claude-code 2.1.322 · model <id> · effort high (asked) · in a tab (herdr default, tab 3) · 5 Dec 10:02 · active 10:41 · launch material r12`.
  It shows `unknown` where a value is unknown.

### 3.8 Tests

The tests below are tagged `#SI-3`.

- **For each adapter on a fake or recorded harness:**
  - `session.started` is written once per start that differs, and a harness's own copy is dropped.
  - Claude headless: `session.ready.version` from a recorded `system/init`.
  - Codex: `started` from a recorded `thread/start`, and from a `thread/resume` whose `cliVersion`
    differs from the app-server's: the origin keeps `cliVersion`, `placement.harness.version` the
    server's, and `startedAt` is in ms.
  - A lane evicted and reopened with nothing changed writes no second `session.started`, and
    `sessions.past`'s order is the same after a daemon restart.
  - Pane: `ExecOpenValue.tab` and transcript `version`.
  - Adopted: `ExecObserved.version`.
- **Index:**
  - Origin is the first start's, and `placement.harness.version` is the latest's.
  - A rebuild gives the same rows.
  - The migration of a log without `session.started` gives `unknown` for version and launch material,
    `asked` effort, and `reported` model.
- **Native listing on recorded Claude and Codex files:** every origin field or `unknown`.
  - Nothing new is in the data directory after a listing, under the `#OV-8` / `#PL-10` tests' scrub
    check.
  - An older executor gives `basis: "not_yet"`.
- **`session.origin`:**
  - It fills a hosted session's unknown version from its bound file and stores nothing.
  - A non-owner's native request is `not_allowed`, and no query is sent.

## 4. Cards in the stream: item detail, background tasks, output tails

### 4.1 Today

- **`ItemSummary`** (`events.ts:13-48`) has: `itemId`, `type` (`command`, `file_change`, `subagent`,
  `tool`, …), `title`, `status`, a one-line `inputSummary`, `result { preview, truncated, isError }`
  and `tool`. It has:
  - no subagent prompt, agent id or model;
  - no background flag, task id, exit code or duration;
  - no file list.

  Nesting is only `parentItemId` on the envelope (`events.ts:478-480`).
- **Background work after its launching item closed** is not in the participant stream:
  - **Claude Code headless:** `task_started`, `task_progress` and `task_notification` become
    `item.progress` only while the item is open (`harness/claude-code/src/session.ts:981-992`). After
    that they are `native` events (internal, `full` tier). Background Agent and Bash calls complete at
    once ("launched"), so their end state, summary and output file are only in `native`.
  - **Codex:** an `item/completed` after its turn ended becomes `native`. A still-running item is closed
    `skipped` at the turn's end (`harness/codex/src/session.ts:725-726`, `:775-783`).
  - **The Claude transcript reader** opens a turn titled "a background task finished" on a
    `task-notification` line and drops its task id, status, summary and output file
    (`parse-claude.ts:78`).
- **Card tier** drops `inputSummary` and `result` (`tier.ts:80-87`).
- **`native` never crosses from a remote executor** (`harness/remote/src/filter.ts:95-99`).
- **`item.get` is designed (client-session-api §4) and not built.** `CLIENT_FRAME_TYPES` has no `item.get`
  (`client.ts:908`).

### 4.2 Typed detail on items (`item.detail`)

`ItemSummary` gains one optional object. An adapter fills what its harness says and leaves out what it
does not. The availability tables say per harness what is filled (§5.5).

```ts
// packages/protocol/src/events.ts, ItemSummary (addition)
detail: Type.Optional(Type.Object({
  /** type `subagent` */
  subagent: Type.Optional(Type.Object({
    kind: Type.Optional(Type.String()),          // Claude `subagent_type`; Codex the collab tool
    description: Type.Optional(Type.String()),   // ≤ 200
    prompt: Type.Optional(Type.String()),        // what it was asked, ≤ 2000 characters (cut: `promptCut: true`)
    promptCut: Type.Optional(Type.Boolean()),
    agentId: Type.Optional(Type.String()),       // Claude `agentId`; Codex the child thread id
    model: Type.Optional(Type.String()),
    background: Type.Optional(Type.Boolean()),
    taskId: Type.Optional(Type.String()),        // its `task.updated` stream (§4.3), when it runs on after this item
  }, { additionalProperties: true })),
  /** type `command` */
  command: Type.Optional(Type.Object({
    command: Type.String(),                      // ≤ 1000
    cwd: Type.Optional(Type.String()),           // home as `~`
    background: Type.Optional(Type.Boolean()),
    taskId: Type.Optional(Type.String()),
    exitCode: Type.Optional(Type.Union([Type.Number(), Type.Literal('unknown')])),
    durationMs: Type.Optional(Type.Number()),
  }, { additionalProperties: true })),
  /** Files this item changed or read, at most 100 (then `filesCut: true`). */
  files: Type.Optional(Type.Array(Type.Object({
    path: Type.String(),                         // as the harness gave it, the session's cwd made relative where under it; ≤ 1024
    op: Type.Union([Type.Literal('read'), Type.Literal('list'), Type.Literal('search'), Type.Literal('create'), Type.Literal('edit'), Type.Literal('delete'), Type.Literal('move')]),
    to: Type.Optional(Type.String()),            // move
    added: Type.Optional(Type.Number()),
    removed: Type.Optional(Type.Number()),
  }))),
  filesCut: Type.Optional(Type.Boolean()),
}, { additionalProperties: true })),
```

- **It is no new data to agents-io, but it is new to some readers.** Every field is already in the
  harness event the adapter maps. Where that is the item's own input or result, `detail` has the
  item's visibility. Where today it is only in `native` (Claude's task messages, a launched result's
  ids, Codex's post-turn completions), the source is internal and `full` tier only. `detail` makes
  those fields participant-visible for the first time. That widening is deliberate: it is what the
  person asks to see. It is bounded by the card-tier rule below (SI-4).
- **Card tier keeps no text from `detail`.** `project()` today drops only `inputSummary` and `result`
  (`packages/session/src/tier.ts:80-87`). Card clients see an 80-character title
  (`harness/claude-code/src/tools.ts:81`). They must not get more content through `detail`. At card
  tier `project()` drops:
  - `command.command` and `command.cwd`;
  - `subagent.prompt` and `subagent.description`;
  - every `files[].path` and `.to`.

  It keeps `subagent.kind`, `.agentId`, `.model`, `.background` and `.taskId`; `command.background`,
  `.taskId`, `.exitCode` and `.durationMs`; and per file `op`, `added` and `removed`, with `filesCut`.
  Chat cards then get a step's kind, background flag, exit and file counts, and the title says the
  rest as today. `full` keeps all of it. `project()` is extended in the same PR that adds `detail`
  (§9 step 6), with its test.
- **The size budget.** An `item.completed` row stays within 8 KiB without `native` (proposed CL-3).
  The caps above keep `detail` within about 6 KiB in the worst case. The adapter cuts `files` first.
- **Remote and bridge.** It crosses with the item: the remote filter passes item bodies as they are, and
  a bridge program may set it.

### 4.3 Background tasks (`session.tasks`)

One new harness event body. It is durable on a change of state and ephemeral for progress text:

```ts
T('task.updated', {
  taskId: Type.String(),                        // Claude `task_id`; Codex the item id or `processId`
  itemId: Type.Optional(Type.String()),         // the item that launched it (Claude `tool_use_id`)
  kind: Type.Union([Type.Literal('command'), Type.Literal('subagent'), Type.Literal('workflow'), Type.Literal('other')]),
  state: Type.Union([Type.Literal('running'), Type.Literal('completed'), Type.Literal('failed'), Type.Literal('stopped'), Type.Literal('unknown')]),
  summary: Type.Optional(Type.String()),        // ≤ 500: Claude's `summary` / `description`; Codex an agent state's message head
  exitCode: Type.Optional(Type.Number()),
  durationMs: Type.Optional(Type.Number()),
  usage: Type.Optional(Type.Object({ tokens: Type.Optional(Type.Number()), toolUses: Type.Optional(Type.Number()) })),
  output: Type.Optional(Type.Object({ available: Type.Boolean(), bytes: Type.Optional(Type.Number()) })), // a tail can be asked (§4.4)
  reason: Type.Optional(Type.String()),         // `worker_restart`, `session_ended`, …
}),
```

- **One end per task.** A task gets at most one durable event with an end state (`completed`, `failed`,
  `stopped`, `unknown`).
- **States.** A harness's own states map onto these five. Claude's `killed` is `stopped`; its
  `pending` and `paused` are `running` (the task exists and has not ended); §5.1.
- **A task whose end never comes.** The adapter closes it with `state: "unknown",
  reason: "session_ended"` when the harness process that ran it ends: the session closes, the pane's
  agent exits, or the adopted terminal ends.
- **A display folds `task.updated` by `taskId`** into a card linked to its launching item (`itemId`).
- **Where it goes.** It is added to the card tier's whitelist (`summary` is dropped there). It is added
  to the remote filter's `HARNESS_BODIES` (`filter.ts:64-86`), so executors' sessions carry it, and to
  the bridge's pass-through.
- `SessionInfo.tasks { running: number }` (optional) lets a list badge "2 running" without a
  subscription. It comes from the snapshot fold. Where the harness gives a level signal of the whole
  set (Claude's `background_tasks_changed`, §5.1), that set replaces the fold's.
- **No double rendering.** While a task's launching item is still open, its progress goes on as
  `item.progress` on that item, as today, so a client that knows nothing of `task.updated` sees what
  it sees now (additive). The same progress also comes as an ephemeral `task.updated`. A display that
  declares `session.tasks` renders a task's progress from `task.updated` only, and ignores
  `item.progress` on an item whose `detail` names a `taskId`.
- **Not a scheduler.** agents-io starts no task and stops none. It reports what the harness does.
  Stopping stays the harness's (`TaskStop`) or a turn's interrupt.

### 4.4 A tail of output on request (`item.get`, `item.get.tail`)

This builds client-session-api §4's `item.get` (step 1: by `seq`, the item's own summary events) and
adds a tail for a running or ended background task, read where it runs:

```jsonc
{ "v": 1, "type": "item.get", "id": "g1", "sessionKey": "s", "taskId": "b7x…", "tier": "full", "output": { "tail": 16384 } }
// itemId or taskId; `output.tail` bytes, at most 65536 (default 16384)
// →
{ "task": { /* the latest task.updated fold */ }, "item": { /* the launching item, when known */ },
  "output": { "text": "…", "bytes": 120034, "complete": false, "running": true, "from": "file" } }
// `from`: file (the harness's own output file) | buffer (the adapter's memory) | preview (only the item's preview is left)
```

- **Seam:** `HarnessSession.taskOutput?(taskId, { tailBytes }): Promise<{ text: string; bytes?: number; complete: boolean; running: boolean } | undefined>`.
  - Bridge feature: `taskOutput`.
  - Remote: executor query `task.output { bid, taskId, tail }`, under executor feature `task.output`.
    The answer is within the query's answer cap and never journaled.
- **Where each harness's tail comes from:**
  - **Claude Code** (headless, and pane or adopted on the executor): the output file the harness named
    for that task (`task_notification.output_file`, Agent's `outputFile`; `sdk-tools.d.ts:179`, `:206`).
    The path is accepted only:
    - from a structured field: the SDK's `output_file` / `outputFile`, or, in a transcript, a line the
      reader classifies as `origin.kind === 'task-notification'` (`parse-claude.ts:78`). Never from
      free text (a prompt, a tool result, a model message);
    - when its real path (resolved, with no symlink in it) lies under Claude Code's own task-output
      directory for that session, and it is a regular file.

    It is kept per task id from the harness's own message, and read only from its tail, bounded.
    A spoofed path (outside that directory, a symlink, a path in free text) is refused; a `#OV-1` test
    checks it. **Unverified:** whether a running background Bash names its file
    before its end in the shapes the SDK sends. The increment checks it on a recorded transcript. If it
    does not, a running Bash's tail is `from: "preview"` until its end.
  - **Codex:** the adapter keeps the last 64 KiB of each command's `command_output` deltas in memory,
    while the app-server lives. After a restart: `from: "preview"`.
  - **ACP:** no background notion. An item's tail is its result preview.
- **Nothing is stored.** A tail is read on request, given to the caller, and kept nowhere: it is not
  `item_outputs`. It is content, so its readers are as a `full`-tier subscription (proposed CL-3):
  owner, hosts, console, a holder plugin through `KernelContext`; a backend key gets `forbidden`. A
  plugin that relays a tail to readers outside the daemon passes it through the same U20 gate as
  `subscribeExternal` (§7).
- **It depends on client-session-api.** `item.get` and its item-output storage are designed there and
  not built. §9 step 7 builds `item.get`'s step 1 first, or waits for it.
- **The CLI:** `aio item <key> <itemId|taskId> --tail [bytes]` and `aio tasks <key>` (the fold:
  running first, with state, exit and summary). In a chat, a "Full output" button is client-session-api
  §4.3's, unchanged.

## 5. How each harness fills §3 and §4

### 5.1 Claude Code headless (stream-json through the Agent SDK)

- **Classification:** `itemType` (`harness/claude-code/src/tools.ts:16-23`): Bash and PowerShell are
  `command`; Edit, Write, MultiEdit and NotebookEdit are `file_change`; Agent and Task are `subagent`.
- **`detail.subagent`:**
  - `kind`, `description` and `prompt` come from the tool input, and from `task_started`'s
    `subagent_type` and `prompt` when the input was not seen (`sdk.d.ts:6056-6085`).
  - `background` comes from the input's `run_in_background`, `task_started.is_backgrounded`, or a
    launched result.
  - `agentId` comes from `tool_use_result`.
  - `model` comes from `AgentOutput.resolvedModel` (`sdk-tools.d.ts:112`).
- **`detail.command`:**
  - `command` and `background` come from the input (`run_in_background`) and from the result: a
    command the person sent to the background (`backgroundedByUser`) or one that timed out into it
    (`timedOutAfterMs`) is background too (`sdk-tools.d.ts:3291-3300`).
  - `taskId` comes from `tool_use_result.backgroundTaskId` (`sdk-tools.d.ts:3291`).
  - `exitCode` is `"unknown"`: BashOutput carries no numeric code, only `returnCodeInterpretation`,
    `interrupted` and the error flag.
- **`detail.files`:**
  - Edit, Write and MultiEdit: from `tool_use_result` (`structuredPatch` counts; Write's create or
    update).
  - Read, NotebookRead, Glob, Grep and LS (`READ_TOOLS`, `tools.ts:7`): `read`, `list` or `search` with
    their path or pattern, as one entry.
- **`task.updated`:** `task_started`, `task_progress`, `task_updated` and `task_notification` are mapped
  by `task_id` (SDK `sdk.d.ts:5999-6105`), whether the item is open or not:
  - `task_type` gives `kind`: `local_bash` is `command`, `local_agent` is `subagent`, `local_workflow`
    is `workflow`;
  - `status` gives `state`. `task_updated.patch.status` also has `pending`, `killed` and `paused`
    (`sdk.d.ts:6092-6105`): `killed` is `stopped`; `pending` and `paused` are `running`;
  - `summary`, `usage`, `reason` and `output_file` are mapped (the last into `output.available`).
  - Tasks the SDK marks `ambient` or `skip_transcript` are mapped with `kind: "other"` and are not
    counted in `tasks.running`.
  - `background_tasks_changed` (`sdk.d.ts:3704-3725`) is a level signal: it gives the whole set of
    running tasks. It replaces `SessionInfo.tasks.running`, and a task that was open in the fold but
    is missing from the set is closed (`state: "unknown"`, `reason: "missed_end"`) when no end came
    for it. That closes a bookend the stream missed.
  - Progress: while the launching item is open, `item.progress` goes on as today, and the same text
    comes as an ephemeral `task.updated` (§4.3, no double rendering).
- **Nesting:** a subagent's inner calls already carry `parentItemId` (`session.ts:1032`, `:1083`).
- **Origin:** `system/init` gives `session.ready.version`.

### 5.2 Claude Code in a pane, or an adopted terminal (its transcript)

The same mapping functions as headless are applied to the transcript's `toolUseResult` (`parse-claude.ts`):

- **`detail` from `toolUseResult`:**
  - `backgroundTaskId` and `agentId`;
  - `structuredPatch` counts. This also brings `diff.updated`, which the reader sets nowhere today.
- **Background:** a `task-notification` line's content gives the task id, status, summary and output
  file. It becomes `task.updated`. The turn the reader opens for it (`parse-claude.ts:78`) is kept.
  The output file's path is taken only from such a line (`origin.kind === 'task-notification'`), under
  §4.4's path rule.
- **Subagents' own steps.**
  - Today sidechain lines are dropped (`parse-claude.ts:105`, `:232`), and the subagent's own
    transcript files are not read.
  - Step (§9 step 9b): read the session's `subagents/agent-*.jsonl` (named by `agentId`) with the same
    reader, mapping its tool calls as items with `parentItemId` = the Agent call. This is bounded by
    the same cursor rules and done only for a bound session. It is a new file the observer opens, so
    it needs the OV-1 amendment (§6): only that session's own `subagents/` directory, by the
    `agentId` the transcript named, never by listing.
  - Until then a subagent card has its start, prompt, end and result or summary, without its inner
    steps.
- **Not available:** `item.progress` for running tasks (the transcript has no progress lines), and an
  exit code.
- **Tail:** the executor answers `task.output` from the output file the transcript named, on its own
  machine (a new file the observer opens: OV-1 amendment, §6).
- **Origin:** §3.4.

### 5.3 Codex (app-server)

Mapped in `harness/codex/src/map.ts:185-232`:

- **`commandExecution` → `detail.command`:**
  - `command`, `cwd`, `exitCode` and `durationMs` are all on the item.
  - `background` is not read from `source`: unified exec (`unifiedExecStartup`,
    `unifiedExecInteraction`) can be the ordinary command path. A command is background when it is
    still open at its turn's end (closed `skipped` today, `harness/codex/src/session.ts:772-779`) or
    completes after its turn.
  - `taskId`: the `processId` when the item has one (`ThreadItem.ts:66`), else the item id.
- **`commandActions` → `detail.files`:** `read`, `listFiles` and `search` with their paths. This is
  Codex's only record of reads, "as far as the command says".
- **`fileChange` → `detail.files`:** add, update, delete and move with paths. The counts come from
  `turn/diff/updated` (already `diff.updated`).
- **`collabAgentToolCall` → `detail.subagent`:**
  - `prompt`, `model`, and `agentId` from `receiverThreadIds[0]`;
  - `agentsStates` gives each child's state and its message head, as `task.updated` (`kind: "subagent"`).
  - The `subAgentActivity` item (`map.ts:227`) is mapped onto the same task by its child thread id.
- **Child threads:**
  - Today their messages are buffered and expire (`harness/codex/src/harness.ts:435-463`). Their
    **server requests** (approvals) are refused at expiry (`harness.ts:458-462`).
  - New: notifications are routed to the parent session's stream with `parentItemId` = the collab
    call's id.
  - Server requests are routed too, to the parent session's approval path: a child's approval is
    asked of the person as the parent's, with the child's thread id in its detail. Routing only the
    notifications would leave a child's approvals failing at expiry, as today.
- **An `item/completed` after its turn ended:** it becomes `task.updated` (end state, exit, duration)
  for that item id instead of `native`. Only a `commandExecution` item closed `skipped` at the turn's
  end gets `detail.command.background: true` and its `taskId`. Other items closed `skipped` (an
  abandoned `agentMessage`) are unchanged.
- **Tail:** the adapter's `command_output` buffer (§4.4).
- **Origin:** `started` from `thread/start` or `thread/resume` (§3.3).
- **Not available:** a Codex transcript reader for panes or adopted terminals. Pane-hosted Codex is
  session-placement §5.6 step 4, and observe is Claude-only (`packages/executor/src/observe/bind.ts:20`).

### 5.4 ACP and the bridge

- **ACP** (`harness/acp/src/map.ts:239-302`):
  - `kind` `execute` → `detail.command` (from `rawInput`, no exit code). `edit`, `delete` and `move`
    → `files` with their `locations`. `read` and `search` → `files` with op `read` or `search`.
    `fetch` stays `web_search`.
  - `detail.subagent` comes only through a flavor that knows the agent's tool names (the Claude flavor's
    Agent and Task, `harness/acp/src/flavors.ts:128`).
  - There is no `parentItemId`, no background, no task stream and no exit code: the protocol does not
    carry them. The tail is the result preview.
  - Origin: `agentInfo.version`; the model when the agent says it.
- **The bridge:** whatever the program sends. `detail` and `task.updated` pass through unchanged. Bridge
  features `taskOutput` and `origin` are offered and are used only when the program lists them
  (`packages/protocol/src/wire.ts:267`).

### 5.5 Availability per harness

Legend:
- **R**: recorded by agents-io (exact);
- **H**: the harness reports it;
- **T**: read from its transcript or files;
- **A**: as asked (requested, not confirmed);
- **P**: the instance's probe;
- **U**: `unknown`, said as such;
- **—**: does not apply.

Each cell says what this design gives, and in parentheses what there is today when that differs.

**(2) What it was started with**

| Field | Claude headless | Claude pane (agents-io's tab) | adopted Claude terminal | Codex app-server | ACP | bridge | native Claude (not hosted) | native Codex (not hosted) |
|---|---|---|---|---|---|---|---|---|
| kind | R | R | R | R | R | R | T | T |
| version | H `system/init` (U) | T transcript/registry (U) | T registry (U) | H origin: `thread.cliVersion` (the creator); latest: `server.version` (U) | H `agentInfo` (U) | H if the program says, else P (U) | T first line (U) | T `cli_version` (U) |
| model | H `session.ready`, else A | A `--model`, then H/T | T | H `res.model` (A) | H if offered, else A | A | T head, else U | T `turn_context` in the head, else U (often U: `session_meta` fills the head) |
| effort | A | A when passed, else U | U | H `reasoningEffort` (A) | A | A | U | T `turn_context` in the head, else U (often U) (U) |
| cwd | R | R | R | R | R | R | T | T |
| hosting | R `headless` | R `pane` (table only) | R `terminal`, adopted | R `headless` | R `headless` | R `headless` | `native.live` → `terminal`; else T `entrypoint`, inferred; else U | `native.live` → `terminal`; else T `source`, inferred; else U |
| tab id | — | R from `tab.done` (U) | — (pane id only) | — | — | — | — | — |
| machine | R | R | R | R | R | R | R (listing machine) | R |
| started | R (first event) | R | T first line / process start (adoption time) | R; H `thread.createdAt` (seconds, made ms) when resumed | R | R | T | T |
| last active | R (today: `sessions.past` only) | R | R | R | R | R | T file mtime (`PastSession.lastAt`) | T file mtime (`PastSession.lastAt`) |
| launch material | R when present, else `none` / U | same | `none` | same as headless | same | same | `none` | `none` |

Remote (executor) sessions are the same as their kind, carried by `ExecOpenValue.started` and `.tab`. On
an older executor, version, client and tab are U, with `basis: "not_yet"`.

**(3) Cards in the stream**

| | Claude headless | Claude pane / adopted (transcript) | Codex app-server | ACP | bridge |
|---|---|---|---|---|---|
| subagent start, title | yes | yes | yes | Claude flavor only | as sent |
| subagent model | `resolvedModel` | when the result carries it | `model` | — | as sent |
| what it was asked | `prompt` ≤ 2000 (today: description only) | `prompt` from the transcript's input | `prompt` | flavor: from `rawInput` | as sent |
| state while running | `task.updated` (today: only while the item is open) | start and end only | `agentsStates` | — | as sent |
| end | `task.updated` from `task_notification` (today: `native` only) | from the `task-notification` line (today: dropped) | `agentsStates` / item status | item end | as sent |
| result or pointer | foreground: the item result (head) and `item.get`; background: `summary` + output tail | the same | the child's message head + child thread id | result tail | as sent |
| inner steps nested | yes (`parentItemId`) | after step 9b, with the OV-1 amendment (today: dropped) | after routing (today: buffered, lost) | no | as sent |
| background command: command | yes | yes | yes | `execute` only | as sent |
| background flag, task id | yes (today: `native` only) | yes (today: ignored) | yes: open at its turn's end or completed after it; task id `processId` (today: `skipped`, then `native`) | no | as sent |
| state | `task.updated` | start and end | `task.updated` (today: `skipped`, then `native`) | — | as sent |
| exit code | U (Claude gives none) | U | yes | U | as sent |
| output tail on request | the output file (running Bash: to verify) | the output file, through the executor, with the OV-1 amendment | the in-memory buffer while the app-server lives | the result preview | `taskOutput` if offered |
| files changed | path, op, counts (today: counts in `diff.updated`) | path, op, counts (today: preview text only) | path, op; counts per turn | path, op; estimated counts | as sent |
| files read | Read/NotebookRead/Glob/Grep/LS paths (today: `tool` items) | the same | from `commandActions` (today: dropped) | `read`/`search` `locations` | as sent |

At card tier (chat cards), every cell above that is text (a command, a prompt, a description, a path)
is dropped by `project()` (§4.2). Kinds, states, flags, ids, exit codes, durations and file counts stay.

## 6. Invariants: what stays, what is amended

- **PL-1** stays for `Placement`'s existing fields. The new fields (`running`, `tab`) and `SessionOrigin`
  say `"unknown"` explicitly (SI-1, SI-3). `Placement.hosting` keeps its closed union. One known limit
  is written beside PL-1: a module agent's session whose module is gone and that left no
  `session.placed` machine or `place:` record is listed as `local` (§1.2).
- **PL-6:** every new kept value is folded from the log (`session.renamed`, `session.started`). The
  index rebuild is checked by the existing rebuild tests, extended. The U20 allow for a rename's title
  is gate memory, not a record (§2.2).
- **PL-9:** nothing here touches herdr. The tab id is read from the executor's own journal.
- **PL-10 and OV-8:** native origin fields are read within the bytes a listing already reads (Claude
  Code: the 64 KiB head and tail; Codex: the 64 KiB head only, no tail added). The last-active time is
  the file's mtime. The fields are given only to the caller who may read native sessions, and never
  stored. `ExecObserved` gains only `version` and `client`, which are registry metadata, never titles.
- **OV-1, amended (needs the owner's approval).** OV-1 limits the observer to the registry
  `sessions/<pid>.json`, the transcript `projects/<slug>/<id>.jsonl` and its own config
  (docs/INVARIANTS.md §12b). This design adds two reads, which widen what a host can make the
  executor read:
  - **a background task's output file** (`task.output`, §4.4, §5.2). Its path comes only from a
    structured field (the SDK's `output_file` / `outputFile`, or a transcript line classified
    `origin.kind === 'task-notification'`), never from free text. Its real path must lie under
    Claude Code's own task-output directory for that session, with no symlink, and be a regular file.
    It is read only from its tail, bounded, on request.
  - **a subagent's transcript** `subagents/agent-*.jsonl` of a bound session (§5.2, step 9b), opened
    by the `agentId` its parent transcript named, never by listing the directory.

  Tests tagged `#OV-1` extend the existing "opens only…" test with these two paths, and check that a
  spoofed output path is refused (outside the directory, a symlink, a path from free text).
- **Proposed CL-3** (client-session-api; not yet in docs/INVARIANTS.md): `detail`, `task.updated` and
  tails follow the item's tier. A row stays within 8 KiB. At card tier `detail` keeps no text (§4.2).

## 7. For a display's plugin

**Features to check** (`KernelContext.features()`, or `client.features`): `sessions.where`,
`session.rename`, `session.origin`, `item.detail`, `session.tasks`, `item.get`, `item.get.tail`. A plugin
relays a feature to its own clients only when the daemon lists it.

**Methods** (`packages/protocol/src/module.ts`, `KernelContext.sessions`, and a new `items` namespace):

```ts
sessions.list(): AdminSession[]                    // unchanged signature; each entry gains placement (machine, hosting, running, tab), title, titleSource, createdAt, lastAt, origin, tasks
sessions.rename(sessionKey: string, title: string | null, origin: Origin, opts?: { opId?: string })
  : Promise<{ ok: true; value: SessionRenameAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>
sessions.past(q: SessionsPastQuery, origin: Origin, declares?: readonly string[])   // the existing signature (module.ts:901) gains a third argument; entries: machine, hosting, running, title (`person` when declared), origin
sessions.origin(q: { sessionKey: string } | { machine: string; kind: string; nativeId: string }, origin: Origin)
  : Promise<{ ok: true; value: SessionOriginAnswer } | { ok: false; code: string; message: string }>
  // SessionOriginAnswer = { origin: SessionOrigin; running: boolean | 'unknown'; placement?: Placement }
placement.of(sessionKey): Placement | undefined    // unchanged; now never undefined for a listed session
subscribe(sessionKey, fromSeq?)                    // for the plugin's own use: `full` tier, everything the log has
subscribeExternal(sessionKey, fromSeq?)            // for what the plugin shows outside the daemon (U20, DL-7, module.ts:846-860)

// new namespace on KernelContext
items: {
  get(q: { sessionKey: string; itemId?: string; taskId?: string; seq?: number; output?: { tail?: number } }, origin: Origin)
    : Promise<{ ok: true; value: ItemGetAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  // ItemGetAnswer = { task?: TaskFold; item?: ItemSummary; output?: { text: string; bytes?: number; complete: boolean; running: boolean; from: 'file' | 'buffer' | 'preview' } }
}
```

**Which subscription.** A plugin that shows sessions to readers outside the daemon (a display on
another machine) uses `subscribeExternal`, not `subscribe`: it passes U20's gate. A tail it relays
outside goes through the same gate (the plugin waits until the item's turn is past the host's exit
check, as `subscribeExternal` would give it).

**No all-sessions feed.** `KernelContext` has no event feed across sessions. A rename or a start
reaches the plugin only on the sessions it subscribes to. For the rest, it re-reads `sessions.list()`,
which after §1.2 reads no whole log and is cheap. This design proposes no feed; one can be added later,
additively, if re-reading proves too slow.

**Who the plugin is.** As its own `external:<name>` principal, it may:
- rename the sessions it holds;
- read their origin;
- get their items' tails.

Under the owner's identity (a request the owner's identity covers, as OV-8 amended says), it also lists
and reads native sessions' origins. Anything else is `forbidden` or `not_allowed`, and no executor is
asked.

The "holder only" rule applies to the frames and to `sessions.past`, `sessions.origin`,
`sessions.rename` and `items.get`. It does not apply to `sessions.list()`, which takes no `origin` and
returns every session, as today: a plugin that shows that list to an outside reader filters it itself.

**Field shapes a display draws from:**

| Display element | Source |
|---|---|
| group by computer | `placement.machine` (a name); `placement.self` and `.hostname` to join its own notion of a computer |
| row badge | `placement.hosting` + `.running` + `.tab` (sessions); `hosting` + `running` (past). A never-hosted native entry (no `hosted`) is badged "earlier, not running", or "live terminal" while `running`, never "headless": its `hosting` is only inferred (`origin.basis.hosting: "inferred"`) |
| title | `title` + `titleSource` (`person` → "renamed") |
| started-with panel | `session.origin` answer (`origin`, `running`, `placement`): each field with `basis`; `"unknown"` shown as such, with the basis saying why when it is `not_yet` (an older machine) |
| subagent card | `item.started` / `item.completed` with `detail.subagent`, then `task.updated` by `detail.subagent.taskId` |
| background command card | `detail.command` + `task.updated` (state, exit, duration); "show output" → `items.get({ taskId, output: { tail } })` |
| files card | `detail.files` per item; a turn's totals from `diff.updated` |

**What the plugin relays and nothing more:**
- the frames' answers;
- `session.renamed` and `session.started` on the sessions it subscribes to, which its list re-reads;
- items and tasks as cards.

It keeps no copy of titles or origins beyond its view. agents-io's log is the record. A rename made in
the display goes through `sessions.rename`. A rename made in a chat or the CLI reaches the display as
`session.renamed` on a subscribed session, else at its next `sessions.list()` read.

## 8. Proposed invariants (SI)

These are added to docs/INVARIANTS.md as each increment lands, each with its tests:

- **SI-1** Every `sessions` entry carries `placement` with `machine` (a name) and `hosting`, and every
  `sessions.past` entry carries `machine` and `hosting`. A machine is never given as `local` when the
  session's log or records name another (a module agent's session that left neither is the one known
  limit, written beside PL-1). `Placement.hosting` keeps its closed union: `headless` is the documented
  fact for any session that is neither pane-hosted nor in a terminal, because agents-io's own adapter
  runs it with no terminal whenever it runs. `unknown` exists only on `PastSession.hosting` and
  `SessionOrigin.hosting`, and a running state that cannot be told (its machine away) is `"unknown"`.
  Listing reads no whole log, no native file, and sends no executor query.
- **SI-2** A person's title is kept only as `session.renamed` in the session's log, written by the
  daemon once per change; the topic table is not written. One function names a session everywhere,
  topic lists included (the person's title, then the topic's, then the create title, then the first
  line). Rebuilding or trimming keeps it. A rename moves no time and does not unarchive. Only an
  owner, a host or the session's holder renames; a never-hosted native session cannot be renamed.
  agents-io never writes a harness's own title.
- **SI-3** What a session was started with is kept only as `session.started`, written by the daemon
  at a harness start that differs from the last recorded one, never by a harness; it moves no time.
  Every `SessionOrigin` field is present except `harness.instance` and `modelName`, and an unknown one
  is `"unknown"` with its basis. A value from a harness's probe is never shown as reported, and an
  inferred hosting is never shown as recorded. A never-hosted native session's origin is read within
  PL-10's bounds (no new tail read), given only to a caller who may read native sessions, and never
  stored (OV-8).
- **SI-4** `detail` and `task.updated` carry only what the harness event they map already carried.
  Where that event was the item's own input or result, they have the item's visibility. Where it was
  only in `native`, which is internal, they make it participant-visible: that widening is deliberate
  and limited to these fields. At card tier `project()` keeps no text of `detail` (no command, cwd,
  prompt, description or path) and no `task.updated.summary`. A task has at most one durable end. A
  task whose harness process ended without one is closed `unknown`.
- **SI-5** An output tail is read only on request, only from the file the harness named for that task
  in a structured field (under its own task-output directory, no symlink, a regular file; OV-1 as
  amended) or the adapter's own buffer, bounded (64 KiB), only for a reader of `full` tier, and never
  stored. A remote tail crosses only as the answer to the host's `task.output` query.

## 9. Increments, in order

Each increment is one PR with its docs (docs/HOSTS.md §4 frames and the changelog, docs/CHANNELS.md for
chat, the executor section for executor features, docs/INVARIANTS.md for its SI id, this page's status
line). Each can be checked live on a development daemon with the CLI alone, before any display uses it.

1. **List entries (§1)**, feature `sessions.where`, in three PRs:
   - **1a** (answers request (4)): `placementOf` for every listed session, with the machine fallbacks;
     `pastHosted` on the same function; `PastSession.hosting` and `.running`; `aio sessions` columns
     `machine` and `hosting`.

     Live check: `aio sessions --all --json` shows `placement.machine` and `.hosting` on every entry;
     `aio sessions --past --json` shows `machine` and `hosting` on every entry; stopping the executors
     module (by config) leaves remote sessions on their machine.
   - **1b**: `placement.running` (from what the host holds, §1.2) and `placement.tab` (when the
     executor sends it, else left out until step 4b); `SessionInfo.createdAt` and `.lastAt`.

     Live check: a pane session whose agent exited shows `running: false`; an idle adopted terminal
     shows `running: true`.
   - **1c**: the `AdminSession` fixes (`topic` filled, `lastEventAt` from the index).

     Live check: the ACP server's session list shows titles; a counting log shows no whole-log read.
2. **Rename (§2)**, feature `session.rename`:
   - the frame (`OpFrameType` gains it), the `session.renamed` event, the index column, `titleOf`
     everywhere, topic lists included;
   - `SessionInfo.title`, and `titleSource: person` when declared;
   - `setAutoTitle` skipping a renamed session;
   - the U20 path (in-memory allow per conversation and title);
   - `KernelContext.sessions.rename`, `aio rename`, `/rename`.

   Live check: `aio rename <key> "…"`, then the title appears in `aio sessions`,
   `aio sessions --past`, `/status`, `/topics` and the chat card header. Then `--clear` falls back to
   the topic's own title.
3. **Origin, recorded (§3.3)**, feature `session.origin`, in three PRs:
   - **3a**: the `session.started` event (written only when a start differs; no `lastAt`; in the
     placement exclusion and lane drop lists) from what agents-io knows (probe version marked
     `probe`), and the index columns `origin_json` and `start_json`; `placement.harness.version`.

     Live check: a new headless session shows one `session.started` in `aio attach --json`; idling
     until its lane is evicted and sending again adds none.
   - **3b**: the index migration that fills `origin_json` for older logs.

     Live check: an older session's origin has every field, with `unknown` explicit.
   - **3c**: `SessionInfo.origin`, `PastSession.origin` for hosted entries, the `session.origin` frame
     (index only, with `running` and `placement`), `aio origin`, `/status` "Started:"; launch material
     when the parallel feature is in, else `unknown` / `none`.

     Live check: `aio origin <key>` on a new headless session, an older session and a pane session.
4. **Origin, reported (§3.3, §3.4)**, one PR per harness group:
   - a: Claude Code headless (`session.ready.version`) and Codex (`HarnessSession.started`);
   - b: the executor (`ExecOpenValue.started` and `.tab`, executor features `origin` and `pane.tab`,
     `placement.tab`, `ExecObserved.version` and `client`, the pane transcript's version);
   - c: ACP and the bridge's `origin` feature.

   Live check: `aio origin` says `reported` and `transcript` where §5.5 says H or T, and a pane
   session shows its tab id in `aio sessions`.
5. **Origin of native sessions (§3.5)**:
   - the Claude and Codex readers' extra fields, with recorded fixtures for both formats;
   - executor feature `past.origin` (fields on `past.list` entries) and its query op
     `past.origin.get` (one session's fields);
   - `session.origin` for native ids, and filling a hosted session's unknowns from its bound file
     (`HarnessAdapter.pastOrigin`, `past.origin.get`).

   Live check: `aio sessions --past --on <machine> --json` shows version, model and hosting.
   `aio origin --native …` works. A scrub check finds no title or origin value in the data directory.
6. **Cards, Claude Code headless (§4.2, §4.3, §5.1)**:
   - `ItemSummary.detail`, `task.updated` (protocol, remote filter, bridge pass-through), and
     `project()` extended for card tier in the same PR (§4.2);
   - the Claude headless mapping;
   - `SessionInfo.tasks`, `aio tasks`.

   Live check: a turn that starts a background Agent and a background Bash shows both in
   `aio tasks <key>` running, then completed, with the subagent's prompt and summary in
   `aio attach --json`.
7. **Tails (§4.4)**:
   - `item.get` (client-session-api §4.5 step 1, by `seq`; built here if that branch has not built it
     yet, with its item-output storage) with `taskId` and `output.tail`;
   - `KernelContext.items.get`;
   - `HarnessSession.taskOutput` for Claude headless;
   - `aio item --tail`;
   - confirm on a recorded run whether a running Bash names its output file.

   Live check: `aio item <key> <taskId> --tail` while a `sleep`-and-print background command runs.
8. **Cards, Codex (§5.3)**: `detail`, post-turn completions as `task.updated`, child-thread routing,
   the output buffer for tails.

   Live check: a Codex turn with a long-running terminal and a collab agent, through `aio tasks` and
   `aio attach`.
9. **Cards, the Claude transcript (§5.2)**:
   - a: `detail` from `toolUseResult`, `diff.updated`, `task-notification` as `task.updated`, executor
     query `task.output` (needs the OV-1 amendment for the output file);
   - b: subagent transcripts nested (needs the OV-1 amendment for `subagents/`).

   Live check: the same turn as step 6, typed into a pane session and into an adopted terminal.
10. **Cards, ACP and bridge (§5.4)**: ACP `detail` from `kind` and `locations`, and the bridge's
    `taskOutput`.

Steps 1 and 2 are independent of each other. Step 3 needs step 1 (`running`, the machine fallbacks).
Steps 4 and 5 need step 3. Step 6 needs nothing from steps 3 to 5. Step 7 needs step 6 and
client-session-api's `item.get` (and its item-output storage), built there or in step 7 itself.
Steps 8 to 10 need step 6. Step 9 also needs the owner's approval of the OV-1 amendment (§6).

## 10. Open questions for the owner

- **The OV-1 amendment** (§6): the executor may open a background task's output file (structured
  path only, under Claude Code's task-output directory for that session, no symlink) and a bound
  session's `subagents/agent-*.jsonl`. Recommended: yes; without it, pane and adopted sessions get no
  output tails and no nested subagent steps (§5.5 says so).
- **A topic session's rename and the topic table.** Recommended: the topic table is not written;
  topic lists read `titleOf`, and the auto-title skips a renamed session, so a clear brings the
  topic's own title back. The alternative writes the topic's title too and restores the previous one
  on a clear, which makes the topic table a second store (SI-2 would be amended).
- **Relabelling agents-io's own herdr tab on rename.** Recommended: no. PL-9 lets agents-io touch herdr
  only to open and close its own tabs, and the tab label is set once at create. The alternative amends
  PL-9 to rename only a tab agents-io opened.
- **Who may rename.** Recommended: as archive (owners, hosts and the session's holder, so a display's
  plugin may rename what it holds). The alternative is owners and hosts only.
- **Launch-material `rev`.** Recommended: copied into `session.started` at each start, so the log is the
  record. This needs agreement with the parallel branch on where it keeps `rev` today.
- **Subagent prompts on the participant stream** (up to 2000 characters, `full` tier; dropped at card
  tier). Recommended: yes, it is what the person asks for. The alternative is description only, with the
  prompt through `item.get`.
- **Codex child threads.** Recommended: nested in the parent session (`parentItemId`). The alternative
  lists them as sessions of their own.
- **Effort of hand-started Claude terminals.** It stays `unknown`. Reading their argv is against the
  observe rules, and transcripts do not carry it. Not adopted unless the owner wants argv read for that
  one flag.

## 11. Review

One review of this page (against `6850d4e`) was applied. Every must-change was taken:
- `placement.running` is read only from what the host holds (`harnessOpen()`, the remote binding),
  never queried from a listing; an adopted terminal runs while it is `live`, whatever its `state` (§1.2).
- `Placement.hosting` keeps its closed union; `headless` is stated as a fact in SI-1, and `unknown` is
  only on the new unions (§1.2, §8).
- Native origins read no new bytes: Codex reads no tail, and `lastActiveAt` is the mtime-based
  `lastAt` for both harnesses (§3.5, §6).
- The OV-1 amendment for task output files and subagent transcripts is listed, with the path rule and
  a `#OV-1` spoof test, as an owner question (§4.4, §5.2, §6, §10).
- Card tier drops every text field of `detail`; `project()` is extended in the same PR; SI-4 says
  plainly that fields from `native` are a deliberate widening (§4.2, §8).
- Codex: the running version is `server.version`, `cliVersion` only for the origin; `createdAt` is
  seconds, made ms (§3.3).
- A rename does not write the topic table; topic lists read `titleOf`, and the auto-title skips a
  renamed session, so `--clear` works and SI-2 holds (§2.2).
- U20 for renames: an in-memory allow per (conversation, title), asked again after a restart; a
  `/rename` in the same conversation is not asked; the operation id is
  `title:<sessionKey>:rename:<seq>` (§2.2).
- §1.1's statements on `?? row.machine`, the index's `machine` and the "all of" conditions are
  corrected.

Should-changes taken: the module-agent machine limit (§1.2); `session.started` only on a differing
start, moving no time, and in both exclusion lists (§3.3, §2.2); the schema's omissions,
`client: String | unknown` and `not_yet` (§3.2); `{ origin, running, placement? }` (§3.2, §3.5);
inferred native hosting, `<synthetic>` skipped, Codex's large `session_meta` (§3.5, §7); the Claude
task states, `background_tasks_changed`, the background flags, `task_started` fields and
`resolvedModel`, and progress without double rendering (§4.3, §5.1); Codex background by turn end,
`processId`, `skipped` limited to commands, child-thread approvals and `subAgentActivity` (§5.3);
rename scope (§2.2, §2.3); "proposed CL-3" and the `item.get` dependency (§9); the plugin section
(§7); split increments 1 and 3 and the `past.origin` feature and query op names (§9); NotebookRead,
the executor `hello` version, and "today" on §5.5's last-active cell.

One should-change was taken in a different form than suggested:
- **Progress while an item is open (should-change 6, last point).** Making `task.updated` replace
  `item.progress` would change what a client that knows nothing of `task.updated` sees, which breaks
  the additive rule. So `item.progress` goes on as today, the same text also comes as an ephemeral
  `task.updated`, and a display that declares `session.tasks` renders from `task.updated` only (§4.3).

