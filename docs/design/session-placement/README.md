# Where a session runs, on which model, and its earlier sessions: placement, create, run config, past sessions

> Status: design (2026-12-05), revised after review. Increment 1 (§6 item 1, placement) is built:
> see the as-built notes under §1.5. Increment 2 (§6 item 2, create with agents-io's own config)
> is built: see the as-built notes under §2.6. Steps 1a and 1b of §5 (a pane, read only, from the
> CLI; placement, the default, chat and `local`) are built: see the as-built notes under §5.6.
> Increment 5 (§7 item 5, run config) is built, the remote reopen for catalog names with the host
> half of §2.6 step 2: see the as-built notes under §3.5. Steps 1 and 2 of §4.5 (listing earlier
> sessions, hosted and this machine's own; another machine's over the executor link, `live`, the
> OV-8 amendment as decided) are built: see the as-built notes under §4.5. §2.6 step 2 (the
> resolver) is built, both halves (an executor's, then the host's: the daemon's own `models`
> section, catalog names in listing, create, run config and turns), except
> `ModuleManifest.models`: see the as-built notes under §2.6. §5.7 (closing what agents-io opened:
> `session.close`, archive closing, the exit grace, `aio panes clean`) is built: see its as-built
> notes. The rest is not implemented. Written against
> `main` at `fbca31b`; every `file:line` below was read then. Nothing was run.
> Builds on docs/design/client-session-api (§1 `session.caps`, §0.1 `client.features`, §3
> `session.history`; the caps increment is being implemented now: this page adds fields to its
> `SessionCaps`, it does not redo it), docs/design/host-executor (machines, the pin, the executor
> config), docs/design/observe-only (observed sessions, panes, §10.5 `held_by_terminal`, §10.8
> `resume_missing`) and docs/design/session-launch (`SessionLaunch`, `sessionParams`). The proposed
> invariant group is **PL** (placement, §6).
> Revised 2026-12-05 for the owner's ruling on agents in panes: a session created with a place may
> run its harness's own terminal UI in a new herdr tab that agents-io's executor opens on that
> machine (§5, "Pane-hosted agents"); the herdr facts were read from the installed herdr 0.9.3
> (`herdr api schema --json`, protocol 22, and its `--help`), field and method names only.
> Revised again after a review of §5: a pane is the default for a create on a machine where herdr
> answers (from §5.6 step 2), the launcher replaces the environment and is bound by its own report,
> startup screens wait instead of failing, and the start, exit and restart paths never put a second
> process on one native id.

A display that is built around the agent needs four things from the io, in this order:

1. on every session (driven, remote, or a terminal agent a person started by hand): **where it runs**
   (machine, directory), **the pane** it lives in when it has one (so a conversation and a pane's live
   terminal can be joined), **the harness**, and **the model** (or the named settings) in use;
2. **create a session somewhere with something**: a machine, a directory, a model name and the first
   message, with a clear error when one of them is not available;
3. **read and change** a session's model and effort where the harness allows, with a capability flag
   where it does not;
4. **the earlier sessions** of an agent, or of a directory on a machine, with titles and times, and a
   way to open one (resume it, or read it), with history paging;
5. **an agent in a pane**: a session created with a place can run in a new herdr tab on that machine,
   started by agents-io with the chosen model and a session id it knows, so the person sees and can
   use the agent's own terminal while every client follows the same conversation (§5).

Every item works standalone, from the terminal and from a chat, with zero config. A display gets the
same frames (or, for its plugin, the same `KernelContext` calls, §2.2 "Plugins") and needs nothing else.

**Architecture guard.** agents-io executes and hosts; it never schedules and keeps no memory.
- **No scheduling.** agents-io never picks a machine or a model. A session runs where its caller or
  its config says (host-executor §2.3 "No scheduling"); `machine` absent means the agent's configured
  place, never "the first machine where the model is ready". No failover.
- **No memory.** What is kept is the session log, the pin and launch tables it already keeps, and
  what is derived from them (the session index of §1.2.2 is rebuilt from the log plus those tables).
  A model catalog's entries are never stored: agents-io keeps a model's *name* with the session and
  asks the machine again when it needs the settings.
- **The catalog stays the display's.** agents-io knows model names through a **model source** (§2.3):
  its own config (presets, harness instances), or a resolver. On the host a display's catalog meets
  agents-io through a plugin (`ModuleManifest.models`); on an executor machine, where no plugin host
  exists, the owner points the executor at a catalog's command (`aio exec models set …`). agents-io
  does not copy, edit or merge a catalog, and a display's installer never edits agents-io's config.
- **Sign-ins and keys never leave their machine.** A model name is turned into harness settings on the
  machine that runs the harness (§2.3); the settings (which may hold a key) go into that harness's
  process environment only, and never cross the link, the log, the journal, argv or a listing.
- **Additive only.** New optional fields, new frame types, new event bodies, new executor features. A
  client that knows none of them sees what it sees today. Each item has a feature name, listed in
  `client.features` (client-session-api §0.1).

**Who reads what.** As in client-session-api ("Who reads what"): the new client frames serve the
owner, hosts and the console; a backend key gets `forbidden` (PB-1, `packages/kernel/src/local-server.ts:362-368`);
nothing here is exposed to external readers. Titles of earlier sessions and pages of their
transcripts (§4) are conversation content: owner principals, host connections and the console only;
in a chat, only to an owner in a one-to-one chat (§4.3).

## 0. Summary

| # | Feature | Wire | CLI | Chat | What a display gets |
|---|---|---|---|---|---|
| 1 | `session.placement` | `SessionInfo.placement`; `machines` frame; `session.placed` event; `ObserveDeclaration.cwd`; `ExecOpenValue.cwd` | `aio sessions` "where" column (and `--json`); `aio executor list --json` | `/status` "Where:" line | machine, directory, pane, harness, model, effort on every session, from one typed object; observed agents with their pane, native id and model before adoption |
| 2 | `session.create` | `session.create` frame; `models` frame; `SessionLaunch.machine` / `.model` / `.harness` / `.resume`; errors with `detail`; executor `q`/`qr` query frames; model source seam; `open.namedModel` | `aio new --on <m> --cwd <d> --model <name> "…"`; `aio models [--on <m>]`; `aio exec models set …` | `/new @agent --on <m> --cwd <d> --model <name> title`; `/model list` | a create dialog: where (computer, directory), with what (a model name), first message; a named error per field |
| 3 | `session.config` | `session.config` / `session.config.set` frames; `control set_model` / `set_effort` implemented; `config.changed` event; `SessionCaps.modelSwitch` / `.effortSwitch` / `.efforts` | `aio model [name]`, `aio effort [level]` | `/model`, `/effort` (same validation, same event) | a model and effort picker that is shown only where it works and says when a change applies |
| 4 | `sessions.past` | `sessions.past`, `sessions.open` frames; `HarnessAdapter.pastSessions` / `readPast`; executor queries `past.list`, `past.read`, `held.check` | `aio sessions --past --on <m> --cwd <d>`; `aio open <n> [--view]` | `/past` (owner, one-to-one) with Resume and View buttons | an agent's or a directory's earlier sessions with titles and times, resumable or readable, paged back to the first turn |
| 5 | `session.pane` | `session.create.pane` (`true` / `"required"` / `false`, default by machine); answer `hosting`, `paneStart`, `paneSkipped`; `placement.hosting`; `machines[].pane`; executor feature `pane` (`open.pane`, `ExecOpenValue.pane`, `place.check` with `pane`), pane-only instances on `local`; `session.bound.observe.origin`; errors `herdr_unavailable`, `pane_unsupported`, `pane_start_failed` | `aio new … --pane \| --pane-required \| --headless`; `aio exec pane default pane\|headless` | `/new … --pane \| --headless` | "open it in a tab on that machine": the harness's own terminal UI in a new herdr tab, on the chosen model, joined to its conversation by pane id |

Order (§7): §1, then §2 with agents-io's own config as the model source, then §5's read-only pane
start, then the pluggable model source, then §3, then §4's listing, then §4's open, with §5's input
and cards as observe-only increments 4 and 5 land. §1 needs the caps increment's `client.features`
and `sessions --json`; §4's open needs observe-only §10.5 and §10.8; §5's input and cards need
observe-only increments 4 and 5; nothing else here waits on another design.

## 1. Placement on every session (`session.placement`)

### 1.1 Today

- `SessionInfo` (`packages/protocol/src/client.ts:214-237`) has `harness` (the **instance** name),
  `launch` (`cwd` and env keys of a pinned launch, `:226`) and, for an observed terminal agent,
  `observed { machine, input, where?, pane?, note? }` (`:234-236`). There is no machine for driven or
  remote sessions, no cwd unless a launch was pinned, no harness kind, no model.
- `observed.machine` is the part of the native id before `/` (`packages/kernel/src/gateway.ts:5524-5530`),
  which is the machine **id** (`m_…`, host-executor §2.2), not its name; and `observedInfo` reads the
  session's whole log on every `sessions` call (`gateway.ts:5517-5519`).
- The gateway knows the rest, scattered: the lane's cwd (`laneInfo`, `gateway.ts:572`, set at `:2084`
  from the launch, a module's pinned cwd, the agent's, the instance's or the top-level cwd, `:2006`);
  what the next turn runs (`sessionRun`, `gateway.ts:4849-4873`: instance, kind, preset, model,
  effort); the native id (`nativeIdOf`, `gateway.ts:3735-3741`, also a full log read). `/status`
  prints these as lines (`gateway.ts:4760-4775`). Agent, launch and pin live in tables
  (`daemon_session_agents`, `daemon_session_launch`, the executor pin rows), not in events:
  `session.bound` carries only `nativeId` and `observe` (`packages/protocol/src/events.ts:76-88`).
- A remote instance's machine and working directory are the instance's `RemoteLaunch { machine, target, remoteCwd? }`
  (`harness/remote/src/session.ts:46-53`); its `displayName` is `"<target> on <machine>"` (`:96`). The
  executor's answer to `open` returns no path (`packages/protocol/src/exec-wire.ts:586-593`); the
  default cwd is in `hello.defaults.cwd` (`exec-wire.ts:393`).
- The model a harness actually used reaches the log as `session.ready.model` (`events.ts:213`),
  `turn.started.run` (`events.ts:134`), `model.fallback` (`events.ts:219`); for an observed Claude
  Code agent, `permission.mode.model` (`events.ts:227`, written by `packages/executor/src/observe/parse-claude.ts:420`, `:432`).
- The bound pane of an observed agent: `session.bound.observe.pane`, shape `ObservePane { mux, server?, id }`
  (`events.ts:67`, `:83`). The executor's observed entry names the pane differently,
  `ExecObservedWhere { mux, server?, pane?, terminal? }` (`exec-wire.ts:344-347`).
  `ObserveDeclaration` has no cwd (`events.ts:76-88`); the executor's observed entry does
  (`ExecObserved.cwd`, `exec-wire.ts:356-371`, home shortened to `~`).
- The host machine has no name of its own except the local observe child's machine row `local`
  (observe-only §8.4).
- Session logs can be retention-bounded (`packages/session/src/log.ts:347-365`, `retain`).
- `aio sessions` prints key, state, seq, turn, requests, launch cwd/env keys and attention
  (`packages/daemon/src/cli.ts:681-685`).

### 1.2 Change

`SessionInfo` gains an optional `placement`; `subscribe`'s answer carries it too (beside `caps`).

```jsonc
// SessionInfo.placement, feature `session.placement`
"placement": {
  "machine": "box-a",                 // the machine's name on this host; "local" for the host's own
  "self": false,                      // true: the host's own machine (in-process harness, or the local observe child)
  "hostname": "box-a.example",        // what the machine said at join (host-executor §4.1); for a display's own join
  "state": "ready",                   // ready | away: the same function as caps.available (§1.2, "One source")
  "cwd": "~/src/app",                 // home shortened to `~` on every machine; absent: not known yet
  "hosting": "pane",                  // headless | pane (agents-io started it in a herdr tab, §5) | terminal (started by hand, observed)
  "pane": { "mux": "herdr", "server": "default", "id": "w1:p1" },   // ObservePane shape; only when it lives in a pane
  "harness": { "kind": "claude-code", "instance": "@box-a/claude", "target": "claude" },  // target: the executor's instance
  "model": "fast",                    // the chosen name, as in session.config (§3.2); absent: the agent's own
  "modelSource": "catalog",           // catalog | preset | instance | id (§2.3)
  "profile": "claude-code/default",   // the named settings the name came from
  "modelId": "<model id the harness last reported>",
  "effort": "high",
  "nativeId": "5b1e…",                // without the machine prefix
  "observed": false                   // a terminal agent a person started by hand
}
```

- **`model`, `modelSource`, `profile`** are what the session's next turn runs, as it was chosen
  (flat, the same fields as `session.config` and `config.changed`, §3.2): `model` the name,
  `modelSource` where it came from (§2.3), `profile` the named settings the name came from (a
  catalog's profile, or the preset's name). `profile` is **not** `RunSpec.profile`, the permission
  profile, which stays out of placement. `modelId` is what the harness last reported running
  (`session.ready.model`, else `turn.started.run.model`, else `model.fallback.to`, else
  `permission.mode.model` for an observed agent); absent until it reported one. An observed agent
  has only `modelId` (its settings are the terminal's own).
- **A pane's model comes from agents-io.** A pane-hosted session (§5) has `model`, `modelSource`,
  `profile` and `effort` like a headless one: the name it was created with, resolved on its machine
  and given to the terminal UI at its start, with an environment agents-io sets (§5.2). `modelId`
  comes from its transcript (the last main-thread assistant line's model, `isSidechain` false). When a
  person types `/model` in the pane, the transcript records that command and the session writes
  `config.changed { model: "id:<id>", modelSource: "id", by: "terminal" }` (§5.2), so placement never
  shows a name the pane no longer runs; a fallback model or a subagent's model is not a switch.
- **`hosting`** says what runs the harness, the physical fact only (decision 68): `headless`
  (agents-io's adapter, no terminal), `pane` (the harness's own terminal UI in a pane the executor
  reports, whoever started it: in a herdr tab agents-io opened, §5, or one a person opened), `terminal`
  (its terminal UI with no pane in reach: `aio tui`, a terminal outside a multiplexer). Who started it
  is `startedBy` (`host` | `person`), display only. An older host said `terminal` and `observed: true`
  for a person's.
- **`machine`** is always a name. `self` and `hostname` let a display join its own notion of a
  computer to agents-io's without agents-io knowing the display.
- **`cwd`** is never an absolute home path from another machine: the executor shortens it, as it does
  for `ExecObserved.cwd`. A local session's cwd is shortened the same way.
- **`pane`** has the `ObservePane` shape everywhere (here, `machines.observed[].pane`, §1.2.3, and
  `sessions.past` `live.pane`, §4.2). **The join key of a conversation and a pane is
  `(machine, pane.server, pane.id)`.**
- **One source.** `placement.state` and `caps.available` (client-session-api §1) are both derived by
  the same function (the adapter's `availability`); neither is computed on its own.

**Where each field comes from** (one function, `Gateway.placement(sessionKey)`, beside `sessionCaps`):

| Field | Driven, host machine | Remote (executor) | Observed, other machine | Observed, host machine (local observe child) |
|---|---|---|---|---|
| `machine`, `self`, `hostname`, `state` | `local`, true, `os.hostname()`, `ready` | the adapter's new optional `placeOf(sessionKey)` (§1.2.1): machine name and id from the pin, `hostname` from the machine row, `state` from `availability` | the same, through the observe adapter's `placeOf` (the adoption row has the machine) | `local`, true, `os.hostname()`, `state` from the local child's `availability` |
| `cwd` | `laneInfo` cwd, else the launch's, else what `lane()` would choose (`gateway.ts:2006`) | the executor's answer: `ExecOpenValue.cwd` (new, shortened), else the launch's or `remoteCwd`, else `hello.defaults.cwd` | `session.bound.observe.cwd` (new, from `ExecObserved.cwd`) | the same |
| `pane` | none for a headless harness; a TUI in a pane once observe-only §10.1 reports it; a pane-hosted session: `session.bound.observe.pane` from the local child's pane-only instance (§5.3) | none (headless); a pane-hosted session: `ExecOpenValue.pane`, then `session.bound.observe.pane` (§5.3) | `session.bound.observe.pane` | the same |
| `hosting` | `headless`; `pane` for a pane-hosted session (`terminal` while a process another hand started holds its id, §5.2) | the same | `terminal` | `terminal`; `pane` for a pane-hosted session |
| `harness` | `sessionRun` kind and instance | kind from the machine's inventory entry (`exec-wire.ts:279-294`), `target` from the launch | `claude-code` / `codex` from the inventory entry of the observe instance | the same, from the local child's inventory |
| `model`, `modelSource`, `profile`, `effort` | `sessionRun` plus the session's chosen name (`KernelRunOverrides.named`, §2.3) | the same | none | none |
| `modelId` | from the session's events | the same | the same | the same |
| `nativeId` | `nativeIdOf` | `nativeIdOf` without the `<machineId>/` prefix | the same | the same |

**1.2.1 The generic seam.** The kernel knows no executor. A harness adapter that runs sessions
elsewhere says where, per session:

```ts
// packages/protocol/src/harness.ts, HarnessAdapter (optional, static per adapter, called per session)
placeOf?(sessionKey: string): { machine: string; machineId?: string; hostname?: string; cwd?: string; target?: string; kind?: string; self?: boolean } | undefined;
```

`RemoteHarness` implements it from its launch and the pin row (`host.bindingOf`); the observe
adapter from its adoption row (the local observe child answers `machine: "local"`, `self: true`). An
adapter without it is on the host's machine.

**1.2.2 The session index.** Placement is read on every `sessions` call, and §4 lists ended sessions
by machine, directory and agent; reading every log for that does not scale (`observedInfo` and
`nativeIdOf` already read whole logs). New table in the log's database:

```sql
session_index (session_key PRIMARY KEY, agent, machine, machine_id, cwd, kind, instance, native_id,
               pane_json, model_name, model_source, profile, model_id, effort, mode, title,
               created_at, last_at)
```

So that the index is derived from the log rather than from tables alone, one new durable event
carries what today lives only in the pin and launch tables:

```jsonc
// session.placed, durable, card tier, never withheld (no content beyond the title the creator gave)
{ "t": "session.placed", "agent": "coder", "machine": "box-a", "machineId": "m_…", "cwd": "~/src/app",
  "kind": "claude-code", "instance": "@box-a/claude", "title": "Fix the README" }
```

written at `session.create` (§2.2), at a session's first open (from what `lane()` chose), and at
every rebind that changes one of its fields (a harness switch, a view turned into a resume, §4.2).
`config.changed` (§3.2) carries the model fields, `profile` and `mode`.

- Written by the gateway in the transaction of the events that change it (`session.placed`,
  `session.bound`, `session.ready`, `turn.started`, `model.fallback`, `permission.mode`,
  `config.changed`, `topic.changed`, the first and the last durable event's `ts`), through the
  existing `onHarnessEvent` hook (`gateway.ts:2068-2073`) and the hub's append.
- Built at open by one scan of each session's log when the table is new (the same migration pattern
  as client-session-api §3.2's epochs), so no read path writes. A session older than this change has
  no `session.placed` and maybe no `config.changed`: the migration fills its row from the pin and
  launch tables and `sessionRun` (`modelSource: "id"` for a stored `run:<key>` model, `"preset"` for a
  stored preset).
- **Trimming.** A log trimmed by retention keeps its index row: trimming never deletes index rows, and
  a rebuild only fills rows that are missing. So `createdAt` and `title` survive a trim.
- `title` follows the single session title rule (SI-2). The source is `explicit`, `topic`,
  `session`, `native`, or `first_message`, in that order, and is omitted when no title is known.

**1.2.3 Machines, for the "where" of a create dialog.** One new client frame:

```jsonc
{ "v": 1, "type": "machines", "id": "m1" }
// →
{ "machines": [
  { "name": "local", "self": true, "hostname": "host.example", "state": "ready",
    "kinds": ["claude-code", "codex"], "defaultCwd": "~",
    "observed": [ /* from the local observe child, same entry shape as below */ ] },
  { "name": "box-a", "self": false, "hostname": "box-a.example", "state": "away", "lastSeen": 1764900000000,
    "kinds": ["claude-code"], "defaultCwd": "~", "features": ["query", "models", "past", "pane"],
    "instances": [ { "target": "claude", "kind": "claude-code" } ],
    "pane": { "mux": "herdr", "state": "ready", "servers": ["default"], "default": "pane",
              "kinds": ["claude-code"] },   // §5.3; absent: this machine cannot host panes
    "observed": [ { "ref": "d_k3q…", "kind": "claude-code", "cwd": "~/src/app", "startedAt": 1764830000000,
                    "where": { "mux": "herdr", "server": "default", "pane": "w1:p1" },
                    "pane": { "mux": "herdr", "server": "default", "id": "w1:p1" },
                    "nativeId": "9c2a…", "modelId": "<id>", "state": "running",
                    "bound": true, "sessionKey": "observe:…" } ] } ] }
```

- `observed[].pane` is the `ObservePane` shape, the join key with `placement.pane` (§1.2);
  `where` stays as the executor sends it. An agent agents-io started in a pane (§5) is listed bound,
  with its `sessionKey`, never as a new hand-started agent. `nativeId` (when bound) lets a display open the agent
  (`sessions.open`, §4.2) before adoption; `modelId` is the model the agent last reported, when the
  executor read one (metadata, as OV-8 allows; never a title).
- Answered by the kernel for `local` (its configured instances' kinds) and by a **placement
  provider** for the others: a new optional module seam (at most one provider, like `runDefaults`,
  `packages/protocol/src/module.ts:168-173`):

  ```ts
  // ModuleManifest.placement (the executors module provides it)
  interface ModulePlacement {
    machines(): PlacementMachine[];        // other machines, and the local observe child's `observed` for `local`
    adapterFor(machine: string, kind: string, opts: { cwd?: string; target?: string }): HarnessAdapter; // §2.2
    query(machine: string, op: 'place.check' | 'models.list' | 'past.list' | 'past.read' | 'held.check',
          args: unknown, signal: AbortSignal): Promise<unknown>; // §2.3, §4.2
  }
  ```

  Without a provider (no `executors` section) the answer is `local` alone. The executors module
  fills it from its machine rows (`harness/remote/src/enroll.ts:46-56`), the cached inventory
  (`host.inventory`, `harness/remote/src/host.ts:372`) and the last `observed` lists (unadopted
  entries are the "hand-started agents you observe" before adoption; adopted ones carry their
  `sessionKey`). Metadata only, as the observed list already is (OV-8).
- **`local` is one entry.** The local observe child's machine row is named `local` (observe-only
  §8.4); the provider merges that child's observed list into the kernel's `local` entry instead of
  listing a second machine, and sessions observed through it have `placement.machine: "local"`,
  `self: true`. `local` is reserved: `aio executor invite local` is refused ("`local` is this host's
  own machine").
- Machines are per tenant, as their rows already are (tenants §2.4).

**Changes while subscribed.** First step: the client re-reads `sessions` on the events that change
placement (`session.placed`, `session.bound`, `config.changed`, `notice executor_away`). Later, with
client-session-api §1's ephemeral `session.caps` event: an ephemeral `session.placement { placement }`
event (card tier, never logged) when the derived object differs, for example a herdr `pane move`
(observe-only §3.4).

### 1.3 CLI and chat

- `aio sessions`: a "where" column before attention: `box-a:~/src/app claude-code fast/high`, or
  `local:~/repo codex (preset deep)`, or `box-a:~/src/app claude (observed, herdr w1:p1)`, or
  `box-a:~/src/app claude-code fast · pane herdr w1:p3` (pane-hosted, §5). `--json`
  (from the caps increment) prints `placement` as is.
- `aio executor list` (`harness/remote/src/feature.ts:124-129`) gains the kinds, default cwd and
  `--json` (the `machines` value).
- Chat: `/status` gets one line, `Where: box-a ~/src/app · claude-code (claude) · model fast (catalog, claude-code/default) · effort high`,
  replacing the separate `cwd` line (`gateway.ts:4769`); an observed one adds `· pane herdr w1:p1`,
  a pane-hosted one `· in herdr w1:p3 (started by agents-io)`.

### 1.4 Tests

- Gateway: `placement` for a driven local session (launch cwd, agent cwd, preset, `/model` set), a
  remote session (machine name not id; `state: away` equal to `caps.available`; cwd from
  `ExecOpenValue.cwd`, from `remoteCwd`, from `defaults.cwd`), an observed session on another machine
  (pane, cwd from the declaration, model id from `permission.mode`), an observed session through the
  local observe child (`machine: "local"`, `self: true`), a session never opened (no `modelId`, cwd
  from the agent).
- Index: built at open from existing logs; equal to a rebuild from the log plus the pin and launch
  tables after random event sequences (property test); a session with an old `run:<key>` flag and no
  `config.changed` falls back to `sessionRun` with `modelSource: "id"`; a trimmed log keeps its row
  (`createdAt`, `title`); `sessions` never reads a whole log (a spy on `log.read`).
- `machines` without the executors module (`local` alone), with it (away machine with `lastSeen`,
  observed entries with `pane`, `nativeId`, `modelId` and without titles; the local child's observed
  agents under `local`, no second `local`), a backend key `forbidden`; `aio executor invite local`
  refused.
- Executor: `ExecOpenValue.cwd` and `observe.cwd` never contain the home path (#PL-1).
- CLI line and `--json`; `/status` line on `FakeChannel`.

### 1.5 Increment

One PR: `placeOf` on the remote and observe adapters, `ObserveDeclaration.cwd`, `ExecOpenValue.cwd`,
`session.placed`, the session index with its migration, `Gateway.placement`, `SessionInfo.placement`
and on `subscribe`, the `machines` frame with `ModulePlacement.machines` (local child merged;
`pane`, `nativeId`, `modelId` on observed entries), `KernelContext.placement.of` and `.machines`
(§2.2 "Plugins"), `aio sessions` column, `aio executor list --json`, `/status` line. Then the
ephemeral `session.placement` event.

**As built (increment 1, 2026-12-05).** As above (docs/HOSTS.md §4.19; INVARIANTS PL-1, PL-6),
with these differences:

- `ObserveDeclaration.cwd` and `ExecOpenValue.cwd` are not added yet (no executor change in this
  increment). An observed session's `cwd` comes from its entry in the machine's last `observed`
  list (`ExecObserved.cwd`, already shortened by the executor); the index also takes a `cwd` an
  `observe` declaration carries, when one does. A remote session's `cwd` is the instance's
  `remoteCwd`, else the machine's default from its last `hello` (kept in a new column
  `module_executors_machines.exec_json` with its `features`), both as written in config; the host
  does not know that machine's home, so PL-1's "home shortened" holds for the host's own machine
  only until `ExecOpenValue.cwd` exists.
- The placement provider is `ModuleInstance.placement` (the running instance knows its machines),
  not a manifest field; it has `machines()` only. `adapterFor` and `query` come with §2.
- `model` / `modelSource` / `profile` come from the session's `run:<key>` (there is no
  `KernelRunOverrides.named` yet): `/model <x>` is `id`, `/preset <p>` is `preset` with `profile: p`.
  Absent when nothing is set for the session (the agent's own), and a preset no longer given
  (`stalePreset`: the agent's own model runs) is not said. `mode` is there when set.
  `modelId` is the latest of `session.ready.model`, `model.fallback.to`, `permission.mode.model`;
  a turn whose `run.model` differs from the turn before's (`/model`: Claude Code switches with
  `setModel` and reports nothing) replaces it until the next report; the same plan again keeps the
  report. Only while it was reported on the instance the session runs on now (after `/preset` to
  another instance the old one's is not said).
- A closed local session's `cwd` is where a lane would open now (launch, `cwd:` pin, the agent's),
  not what its first open chose; `session.placed`'s `cwd` is used only when the session's agent is
  gone. A task run (`run:`) has a `cwd` only while it runs (its lane's); none is guessed after.
- `harness.instance` is the host's instance name (`remote` instances keep their configured name;
  `@<machine>/<target>` comes with §2's per-session placement). An observed session's instance is
  the module agent (`observe`).
- `session.placed` is written once per session, right after the first event its first lane
  records (a lane opened by a stray command on an unknown key records none and leaves no session),
  never again, and without `title` (the field is not in the event yet: it comes with
  `session.create`). Only the daemon writes it: the lane drops one a harness or an executor's relay
  sends. The index marks rows built from logs that ran as placed, so no old session gets one
  written later. It is `level: detail`, card tier.
- The index keeps only what placement reads: `cwd`, the native id per instance (`natives_json`),
  the latest observe declaration, its native id and pane, the reported model with its instance and
  the last planned model, the last folded `seq`, `placed` and `dirty`. Machine, kind, instance,
  title and times are not kept until something reads them (§4's past sessions); what is set for a
  session stays in `run:<key>` only (no copy to drift). Events are folded through a new
  `Hub.onAppend` hook (in the append's transaction), not `onHarnessEvent`, so the kernel's own
  `session.placed` is folded too. The first build runs in one transaction; a session whose row
  cannot be built is left `dirty` (warned, the daemon starts); a fold that fails at append marks
  the row `dirty`, and the next start rebuilds it from its log, keeping what only the old row knew
  of a trimmed part.
- `machines`: `local` also lists its `instances` (each configured instance that is not `remote`
  and whose adapter has no `placeOf`); the provider's `local` entry (its observe child, or an
  executor enrolled as `local` before the name was reserved) is merged in whole: observed agents,
  kinds and instances; such an executor on another host is warned about at start (revoke and
  invite it under another name). An observed entry's `where` carries `mux`, `server`, `pane`,
  `terminal` only. Only approved machines are listed; `features` is what the executor's last `hello`
  said. `aio executor list --json` prints the whole `machines` answer (with `local`); the text list
  adds `<kinds> in <defaultCwd>`. `invite local` is refused `reserved`.
- `/status`'s `Where:` line falls back to the old `cwd …` line only when no placement can be made.
  It does not repeat the chosen model and effort (the line above says them, a preset as
  `preset <name>`); it says what the harness reported running (`running <modelId>`).
- Not yet: the ephemeral `session.placement` event (first step as designed: re-read `sessions` on
  `session.placed`, `session.bound`, `executor_away`).

## 2. Creating a session on a machine, in a directory, with a model (`session.create`)

### 2.1 Today

- No client frame creates a session. A session exists when an input opens it (`lane()`,
  `gateway.ts:1990-2090`); `session.prepare` (a **host** frame, `packages/protocol/src/host.ts:585`)
  pins an agent and a `SessionLaunch { cwd?, env? }` (`host.ts:156-162`) to a key, checked against
  the agent's `sessionParams` (fail closed; `packages/kernel/src/launch.ts`, `gateway.ts:2136-2160`).
- `SessionLaunch.machine` is reserved by host-executor §9.2 ("Caller placement"), not in the schema.
- A remote session's machine comes from its instance only (`harness/remote/src/module.ts:15-22`);
  a session on another machine needs one configured instance per (machine, harness).
- `remote` opens already fail with named codes: `machine_unknown`, `machine_revoked`,
  `machine_pending`, `unavailable` (`harness/remote/src/session.ts:196-200`); the executor answers
  `cwd_refused`, `cwd_missing`, `harness_unknown` (`exec-wire.ts:464-503`). They surface as a failed
  turn, after the input was admitted, not as an answer to the caller.
- A model is a free string: `/model <x>` stores it for the session (`packages/daemon/src/owner-commands.ts:113-120`),
  the lane's plan puts it over the agent's (`withRunOverride`, `gateway.ts:4714-4735`), the harness
  gets it as `RunSpec.model` (`packages/protocol/src/run.ts:8-17`). Named model settings exist as
  presets (`packages/daemon/src/presets.ts:20-50`: instance + model + effort) through the
  `runDefaults` seam (`module.ts:146-173`). Nothing turns a name into a harness's environment or
  arguments.
- A preset replaces the run's **instance** (`withRunOverride`, `sessionRun`, `gateway.ts:4714`,
  `:4849`), and the lane switches adapters through `harnessFor(run.harness)` (`lane.ts:1566-1574`),
  which is the agent's local `wrapAdapter` (`gateway.ts:2018-2045`, `:2057`). `/preset` already
  warns that context is lost when the harness kind changes.
- The executor builds open arguments from its own config plus closed lists of host fields
  (`EXEC_OPEN_FIELDS`, `EXEC_START_TURN_FIELDS`, `EXEC_RUN_FIELDS`, `exec-wire.ts:620-625`; refused:
  `env`, … `:632`). Its `hello.exec.features` is empty (`packages/executor/src/bindings.ts:360`).
- The result frame's error is `{ code, message, retryable? }` (`packages/protocol/src/wire.ts:18-25`),
  shared by the client wire (`ClientResultFrame`, `client.ts:248-252`), the host wire
  (`host.ts:1046`) and the bridge.
- `KernelContext.sessions` has `list`, `known`, `agentOf` (`module.ts:785-792`); a plugin cannot
  create or place a session.

### 2.2 Change: the frame

```jsonc
{ "v": 1, "type": "session.create", "id": "c1", "opId": "7d1e…",
  "agent": "coder",                 // optional: the default agent
  "machine": "box-a",               // optional: the agent's configured place
  "cwd": "~/src/app",               // optional: the agent's / the machine's default
  "harness": "claude",              // optional: the machine's driven instance (executor target) to use
  "model": "fast",                  // optional: a model name (§2.3); "preset:deep", "instance:claude", "id:<model id>" also
  "effort": "high",                 // optional
  "aliases": { "subagent": "claude-haiku-4-5", "opus": "claude-opus-4-5" },
                                    // optional (feature `session.create.aliases`): the models the harness uses inside
                                    //   the session for its own roles; Claude Code's subagent and alias variables
                                    //   (`runAliasEnv`), over the catalog's and the person's settings; another harness
                                    //   refuses them (`unsupported`), as does an executor that does not list `run.aliases`;
                                    //   a caller that is not the owner names only ids granted as `id:<model id>`
  "settings": { "permissions.defaultMode": "acceptEdits" },
  "env": { "ANTHROPIC_BASE_URL": "https://gw.example", "ANTHROPIC_API_KEY": { "secret": "gw-key" } },
                                    // optional (feature `session.create.settings`, owner only): the harness's own settings
                                    //   by the dotted keys of its settings file and its variables (a secret by its name in
                                    //   the store of the machine that runs it), over the saved defaults (`settings.defaults`:
                                    //   all machines < the machine < its provider there); merged into `run.settings` and
                                    //   `run.env`, laid over every layer the harness reads (Claude Code's private settings
                                    //   overlay and its process; Codex's `-c` and thread config; agy's `--settings`); a key
                                    //   set nowhere is not written (the harness's own default, `harness.settings` says it);
                                    //   an executor that does not list `run.settings` refuses (`unsupported`). The saved
                                    //   defaults apply only to a session the owner creates (no client key); a change of
                                    //   provider or harness merges that one's again. Only a turn whose inputs are all the
                                    //   owner's carries them (as the profile): another turn reopens the harness without
                                    //   them (not a terminal tab: launched once). A credential the schema marks takes a
                                    //   secret's name only; `{secret}` may name any secret of that machine's store. A
                                    //   headless Codex (variables) or ACP agent (both) leaves out what it cannot take and
                                    //   says so (`notice`); `turn.started` shows settings by key, values `…` (`shownRun`)
  "preset": "fast",                 // optional (feature `session.create.preset`, owner only; §2.2.1): a saved preset by its
                                    //   name: it fills model, harness, provider, effort and aliases where the create gives
                                    //   none, and its settings and env lie under the create's own, key by key
  "pane": true,                     // optional (feature `session.pane`, §5.3): true: in a new herdr tab there when it can,
                                    //   else headless (paneSkipped); "required": a tab or refused; false: headless;
                                    //   absent: the machine's default for a client that declared session.pane, else headless
  "title": "Fix the README",        // optional, ≤ 200 characters
  "sessionKey": "s:coder:readme",   // optional: else minted `s:<agent>:<12 base32>`
  "whenAway": "fail",               // fail (default) | queue
  "input": { "content": [ { "type": "text", "text": "Fix the README" } ] } }   // optional first message
// →
{ "v": 1, "type": "result", "id": "c1", "ok": true, "opId": "7d1e…", "value": {
    "sessionKey": "s:coder:readme", "created": true, "checked": true,
    "placement": { /* §1.2, modelId absent; a pane-hosted one has placement.pane { mux, server, id } */ },
    "hosting": "pane",                 // headless | pane (§5.3); only for a client that declared session.pane
    "paneStart": { "state": "started" },   // started | waiting | pending | failed (+ error); when a pane was asked for or
                                           //   defaulted; or "paneSkipped": { "reason", "message" } when it ran headless
    "input": { "inputId": "in_…", "disposition": "new_turn" } } }
```

- In `CLIENT_FRAME_TYPES` (`client.ts:271`), honours `opId` (PR-3): the same `opId` again answers the
  kept answer, so a retried create never makes two sessions. Feature `session.create`.
- **Steps, in this order, each failing with its code before anything is written:**
  1. agent: `no_agent` (existing code) when named and unknown;
  2. machine: `machine_unknown` (no such machine, or pending, or revoked: `detail.state`),
     `machine_away` (approved, not connected; `detail.lastSeen`) unless `whenAway: "queue"`;
  3. harness kind on that machine: the kind is the model's harness when a model is named (§2.3), else
     the agent's instance kind. `harness_unavailable` when the machine has no driven instance of that
     kind (`detail.kinds`: the kinds it has; `detail.harness` when `harness` named a target that is
     not there or of another kind). `machine: "local"` with an agent whose instance is remote uses
     the host's first configured in-process instance of that kind (config order) and says so in
     `placement.harness`; none: `harness_unavailable`;
     **hosting** (§5.3): `pane_unsupported` (`detail.reason: "executor_too_old"`) when the machine's
     executor does not list the feature `pane`, or (`detail.reason: "kind"`, `detail.kind`) when that
     kind or instance cannot run in a pane there; these refuse only `pane: "required"`: `pane: true`
     and a machine default of `pane` fall back to headless with `paneSkipped` in the answer (a default
     never fails a create);
  4. cwd and model, checked **on the machine that will run the harness** (`place.check`, §2.3):
     `cwd_refused` (`detail.reason`: `outside_roots` | `missing` | `not_a_directory`, and the path as
     sent), `model_unknown` (no source knows the name; `detail.sources` lists which were asked),
     `model_unavailable` (known, not ready there: `detail.why` from the source, for example "not
     signed in" or "no claude-code on box-a"), `model_source_failed` (the resolver timed out, exited
     non-zero or printed something unparsable: `detail.source`, its one stderr line), so a display
     can tell "not signed in" from "the resolver broke"; when a pane is wanted, `place.check` also asks
     the machine's herdr (§5.3): `herdr_unavailable` (`detail.reason`: `not_installed` |
     `not_running` | `off` | `server_unknown`), a refusal for `"required"` and `paneSkipped` otherwise;
  5. key: `session_exists` when `sessionKey` is given and in use;
  6. then, in one transaction: for a `resume` (§4.2), the native id is looked up in `session_index`
     by `(machine_id, kind, native_id)`, and another key holding it refuses `native_in_use`
     (`detail.sessionKey`; #PL-7); the agent pin (`daemon_session_agents`), the launch
     `{ machine?, cwd?, harness?, model?, resume? }` (`daemon_session_launch`, session-launch §5.3),
     the effort and the chosen name as the session's run override (`run:<key>`, `gateway.ts:4960-4969`,
     §2.3 `named`), a `session.placed` event (§1.2.2), a `config.changed` event (§3.2), and the
     `session_index` row;
  7. the first input, if any, through the normal `input` path (admission, opId receipt).
  8. a pane-hosted create opens its binding at once (the tab appears even without a first input)
     and answers once the terminal UI is up, waits at a startup screen, or has failed (at most the
     machine's start timeout, 30 s by default, plus 15 s for the tab and the shell): `paneStart.state`
     `started`, `waiting` (the person answers a startup screen in the tab, §5.2 step 6), `failed`
     with `paneStart.error` (`pane_start_failed`, §5.3), or `pending` for an unchecked create (below).
     A failed start keeps the session (the values were checked; like a first open's `start_failed`);
     its next input tries again in a new tab (not in step 1a: see "As built (step 1a)" in §5.6).

  **Unchecked creates.** Step 4 needs the machine to answer. It is skipped, and the answer says
  `"checked": false`, in two cases: `whenAway: "queue"` with the machine away (the session is pinned
  and its input waits in the host's queue, host-executor §9.3), and a machine whose executor does
  not list the `query` feature (an older executor). A cwd or model refusal then ends the first turn
  `start_failed` with the same code. Steps 1-3, 5 and 6 always run.
- The error object gains an optional `detail` **on the client wire only**: `ClientResultFrame`'s
  `error` is redefined as `{ code, message, retryable?, detail? }`; the shared `ResultFrame`
  (`wire.ts:18-25`, also the host wire's and the bridge's) is unchanged, so bridge frames neither
  carry nor read it, and a host gets the code and message. Codes are stable; `message` is one human
  line naming the value and what to do ("box-a is offline since 10:02; add --queue-if-away to start
  when it is back").
- **Who may.** Owner principals (local socket, console, a module acting for an owner through
  `KernelContext`) may name any machine, any cwd the machine's roots allow, any model the source
  lists. Host connections and channel callouts go through the agent's `sessionParams`
  (session-launch §5.2), extended with `machines: string[] | "*"` (absent: `machine` refused
  `launch_not_allowed`) and `models: string[] | "*"` (absent: `"*"`), and `panes: boolean` (absent:
  false: a host's create is headless, and `pane: "required"` is refused `launch_not_allowed`, §5.2).
  A backend key: `forbidden`.
- **Owner's cwd on the host machine.** The owner's own create on `local` checks only that the path,
  after `~` expansion and realpath, is an existing directory: the owner can start a harness there by
  hand anyway. Hosts stay inside `sessionParams.cwdRoots` (fail closed, unchanged).
- **Plugins.** A display's plugin serves its own clients through `KernelContext`, so every feature
  here has a call there, with the same arguments, answers and codes as the frame:

  ```ts
  // KernelContext, additive
  placement: { of(sessionKey: string): Placement | undefined; machines(): PlacementMachine[] };
  models: { list(q: { machine?: string; kind?: string; sessionKey?: string }): Promise<ModelsAnswer> };
  sessions: { /* existing list, known, agentOf */
    create(args: SessionCreateArgs, origin: Origin): Promise<SessionCreateAnswer>;
    past(q: SessionsPastQuery, origin: Origin): Promise<SessionsPastAnswer>;
    open(args: SessionsOpenArgs, origin: Origin): Promise<SessionsOpenAnswer> };
  ```

  `KernelContext.runConfig.set` is routed through the same validating function as
  `session.config.set` (§3.2), so a plugin's set is checked, mapped and announced (`config.changed`)
  the same way.

**What runs it.** The agent's config (instructions, tools, policy) applies; its harness instance is
replaced for this session only:
- `local` or no `machine` (and the agent's instance is local): the agent's own instance (a model of
  the same kind may name another local instance, §2.3), with the launch's cwd and the model's
  settings through the existing launch adapters (`withLaunch`, `ownProcess`, `gateway.ts:2016-2041`).
- another machine: `ModulePlacement.adapterFor(machine, kind, { cwd, target })`, a per-session
  `RemoteHarness` whose launch comes from the session's launch row (as the observe adapter's does,
  `harness/remote/src/session.ts:74-78`, `:190`). `target` is the one `harness` names, else the
  machine's first driven instance of that kind in its config order. Its adapter id is deterministic,
  **`@<machine>/<target>`**, so `nativeIdOf` and `resumeFor` (keyed on the adapter id,
  `gateway.ts:2061`) find the native session again after a daemon restart. The pin rules of
  host-executor §9.2 hold (first value wins; `machine_mismatch` after).
- **A placed session's later runs stay placed.** Today a preset or an `instance:` name replaces the
  run's instance with a local one (`withRunOverride`, `sessionRun`) and the lane would reopen the
  session on the host machine. For a session whose launch names a machine, config-source names
  contribute **kind, model and effort only**: the instance is mapped to that machine's target of that
  kind (the session's current target when the kind is unchanged). `instance:<name>` naming an
  instance on another machine is refused `machine_mismatch`. A name of another kind is §3.2's
  cross-kind switch. `wrapAdapter` of a placed session resolves `@<machine>/<target>` names through
  `ModulePlacement.adapterFor`, never through `agentHarness`.
- **In a pane** (§5): the same per-session `@<machine>/<target>` remote adapter, whose `open` carries
  `pane`; the executor runs the target's kind as its terminal UI in a new herdr tab and binds it as
  a pane binding. On `local` it is the local child's pane-only instance that does so (§5.3, amending
  observe-only §8.4), never the daemon in-process, so the host machine and another machine take one
  path.

`SessionLaunch` (`host.ts:156`) gains `machine?`, `harness?` (a target), `model?` (a name), `pane?`
(§5) and `resume?` (§4.2), so `session.prepare`, route callout answers and `inbound.redispatch` place sessions
the same way and run the same checks (steps 1-6, including `native_in_use`); a host sees the feature
`session.create` (and `session.launch` as today) in `host.hello`.

### 2.2.1 Named presets (`presets`, `session.create.preset`)

A preset is what New agent chooses, saved under a name with one action and picked to fill
everything: a harness kind, and any of an instance, a provider, a model name, an effort, the models of
the harness's own roles, its settings and its variables (a credential only by reference to the secret
store, `{secret}`, as `session.create` and the saved defaults take it). It is not a saved default
(`settings.defaults`, which lays keys under every session the owner creates): a preset applies only
when a create names it.

```jsonc
// Preset (protocol `Preset`)
{ "name": "快速",                        // 1-64 characters, any language, no control characters; unique in its scope
  "scope": { "machine": "box-a" },       // absent machine: all machines
  "kind": "claude-code",                 // the harness kind (an ACP flavor such as agy too)
  "model": "fast",                       // optional: a models name (instance:…, catalog, id:…, preset:…)
  "instance": "claude",                  // optional: session.create's harness
  "provider": "claude-code:~/.claude",   // optional, only with scope.machine (decision 84)
  "effort": "low",                       // optional
  "aliases": { "subagent": "claude-haiku-4-5" },
  "settings": { "permissions.defaultMode": "acceptEdits" },
  "env": { "ANTHROPIC_API_KEY": { "secret": "gw-key" } },
  "default": true,                       // optional: its scope's default (at most one per scope)
  "at": 1765400000000 }                  // when it was saved
```

- `presets {}` → `{ presets: Preset[], unreadable? }`. `presets.save { preset, from? }` → the same:
  the same name in the same scope is replaced whole, in its place; `from { name, scope? }` names the
  one it replaces instead (a rename or a move, in one change; `not_found` when it is not there,
  `preset_exists` when another already has the new name there); `default: true` clears `default` from
  the other presets of its scope. `presets.remove { name, scope? }` → the same (`not_found`). All
  three are the owner's and the host's (`forbidden` otherwise); in the method catalog with the owner
  audience, so a display's plugin relays them for the owner.
- Refused: a credential of the kind's schema in clear (`invalid_frame`, naming the key, never a
  value), a provider without a machine, a machine `machines` does not list (`machine_unknown`), more
  than 200 presets or 256 KiB (`limit`).
- Kept in the daemon's state beside the saved defaults (the `presets` flag), written as one value;
  what is kept and does not read is listed as none with `unreadable` (why, never a value), applied
  as none, and nothing is saved over it (`state_unreadable`).
- The default of a scope is what a new session uses when nothing is picked (feature
  `session.create.preset.default`; decided in one place, so `aio new`, a workflow tool, a chat's
  `/new` and New agent start alike): an owner's `session.create` (no client key) that names no
  `preset`, `harness`, `provider` or `model` is filled from the default preset of its machine (`machine`, else
  where the agent runs), else the all-machines one (`defaultPresetFor`), as if it had named it; what
  it gives itself (`effort`, `aliases`, `settings`, `env`) wins as with a named one. Anyone else's
  create, a client key's, and one naming any of the four, is never filled from a default; presets
  that do not read apply none (the create goes on). The answer says it (`preset { name, machine?,
  default: true }`); a display shows which default will apply and why, and sends nothing for it.
- `session.create` `preset` (the owner's alone, as a session's own settings: `forbidden` for anyone
  else and any client key): the preset of that name for the create's machine (that machine's first,
  else the all-machines one; a create that names no machine and finds neither takes the machine of
  the one preset of that name saved for another machine). It fills `model`, `harness` (not over an
  `instance:` model the create names), `provider`, `effort` and `aliases` where the create gives
  none; its `settings` and `env` lie under the create's own, key by key; everything then is checked
  as if the create had given it. Its kind picks the instance when nothing else does. Refused:
  `preset_unknown` (no preset of that name), `preset_other_machine` (only another machine's, the
  create naming its machine, or several), `preset_other_harness` (the create runs an instance of
  another kind), `state_unreadable`.
- CLI: `aio presets list | save <name> [--on <machine>] --kind <k> [--model] [--harness] [--provider]
  [--effort] [--alias role=model]… [--set key=value]… [--env NAME=value | NAME=@secret]… [--default]
  [--from <old> [--from-on <machine | all>]] | rm <name> [--on <machine>]`, `--json` on each;
  `aio new --preset <name>`.

### 2.3 The model source seam

**A model name** is what a person picks. It resolves on a machine, for a harness kind, to **harness
settings**: environment to set, variables to unset, arguments, and (for display) the model id, effort
and profile name. Two kinds of source, both kept working:

| Source | Names | Resolves to | Where it runs |
|---|---|---|---|
| **agents-io's own config** (`config`, always there) | presets (`preset:<name>`; `presets.ts`), harness instances (`instance:<name>`, the instance's own `run.model`; on another machine `instance:<target>`, the executor's own instance with its own config, model and env), and `id:<model id>` (a harness's own model id, passed through as today's `/model <x>`) | `RunSpec.harness`, `.model`, `.effort` (no env; an executor instance's env stays its own) | the host, from its config, as today; an executor's instances from its inventory |
| **a resolver** (`catalog`, optional) | what its list command prints | `{ harness, env, unset, args, warn, model?, effort?, profile? }` | **on the machine that runs the harness**: the executor for a remote session, the daemon (through a plugin, or its own `models` section) for `local` |

A bare name looks in the resolver first when one is configured for that machine, then in presets,
then instances. A collision is listed once with its `source`; the preset stays reachable as
`preset:<name>`. A bare name nobody knows is `model_unknown` on the protocol (strict, so a misspelling
is never sent to a harness); `/model <x>` in a chat keeps today's behaviour and reads it as `id:<x>`,
saying so (§3.3). Both the lookup order and the strict/lenient split are open questions (§9): the same
input does different things in a display and in a chat until the owner decides.

**The chosen name is kept beside the id.** `KernelRunOverrides` (`module.ts:670-675`, the `run:<key>`
flag) gains `named?: { name: string; source: 'catalog' | 'preset' | 'instance' | 'id'; profile?: string } | null`,
distinct from `model` (the id handed to the harness). Existing readers of `run:<key>` keep reading
`model` as before; `named` is what placement, `session.config` and the executor's `namedModel` use.

**Why the resolver runs on the harness's machine.** The settings depend on the machine: a model can
be a sign-in on one machine and an endpoint on another, a machine can override single fields, and
an endpoint's key is given to that machine only. Running the resolver there means a key is read
where it is used and goes into the harness's process environment only. The host sends a **name**,
never settings; the executor never sends settings back, only the display fields.

**Configuration.** On the host a display's catalog meets agents-io through a plugin:
`ModuleManifest.models` (`list()`, `resolve(name, { kind, machine: 'local', env })`), at most one
provider, like `runDefaults`. On a machine with no plugin host (an executor), and for an owner who
wants a resolver on the host without a plugin, the same thing is a config section the **owner** sets
(`aio exec models set --list "<program> <args…> --json" --resolve "<program> <args…> {name} --json"`
on an executor; `aio config` on the host). That command form is the only seam where no plugin host
exists; a display's installer does not write it.

```jsonc
"models": {
  "list":    ["<program>", "<args…>", "--json"],          // prints [{name, harness, ready?, why?, description?, profile?}]
  "resolve": ["<program>", "<args…>", "{name}", "--json"],  // prints {harness, env?, unset?, args?, warn?, model?, effort?, profile?}
  "timeoutMs": 5000
}
```

- A catalog's command (one that turns a model name into harness settings) is used as is when its
  output has this shape; another shape is adapted by a wrapper; a wrong shape answers
  `model_source_invalid` naming the field. A timeout, a non-zero exit or unparsable output is
  `model_source_failed`.
- `{name}` is replaced by the name as one argv element (no shell); names match
  `^[A-Za-z0-9][A-Za-z0-9._/:-]{0,127}$`. Output capped at 64 KiB. Its stderr is logged as one line,
  never its stdout.
- **The resolver runs in the environment the harness will get**: the process environment plus the
  instance's env, minus the instance's own unset list, so a sign-in check sees the address and key
  variables the harness would see (an instance env that sets `ANTHROPIC_BASE_URL` or
  `OPENAI_BASE_URL` is what the resolver judges, not the bare process env). The plugin form gets
  that environment's **key names** only (`env` above), never values, and answers `model_unavailable`
  when it cannot judge.
- **Tenants.** A tenant's kernel runs no host command (TN rules), so `models` on the host is refused
  for a tenant not in `tenants.local`, as `executors.listen` is (`harness/remote/src/feature.ts:116-120`);
  its machines' executors resolve.
- **Cached per binding.** A resolution is kept in memory per open binding and re-run only at `open`,
  at a rebuild and at `session.config.set`; `startTurn` sends the name and the executor uses the
  cached settings, so a turn never waits on the command.

**What the resolver may set** (#PL-8). The resolved `args` are not passed through: each adapter has a
closed allowlist with a mapping, in the spirit of `execRefusedField` (`exec-wire.ts:638`):

| Adapter | Argument | Becomes |
|---|---|---|
| Claude Code | `--settings <file>` | passed to the CLI (the file stays on that machine) |
| Claude Code | `--model <id>` | `RunSpec.model` |
| Claude Code | `--effort <level>` | `RunSpec.effort`; the session's own effort override wins |
| Codex | `-m <id>` / `--model <id>` | `RunSpec.model` (not an app-server flag) |
| Codex | `-c model_reasoning_effort=<level>` | `RunSpec.effort`; the session's override wins |
| Codex | `-c <other key>=<value>` | the app-server's command line (`harness/codex/src/harness.ts:251`) |
| any | permission mode, allowed/disallowed tools, MCP config, system prompt, anything else | refused `model_source_invalid` naming the argument |

So a resolver can never weaken `RunSpec.profile`, `isolatedPosture` (`harness/claude-code/src/adapter.ts:218`)
or the session's tools. The refusal of secret-looking values (today Codex's `-c`, `harness.ts:228`)
applies to every resolved argument of every adapter: a key goes in `env`, never in `args`. The
resolver's `warn` lines reach the session as one `notice` (`model_warn`) at open.

**Listing** (new client frame, feature `models`):

```jsonc
{ "v": 1, "type": "models", "id": "l1", "machine": "box-a", "kind": "claude-code", "sessionKey": "s" }   // all optional
// →
{ "machine": "box-a", "at": 1764900000000, "stale": false,
  "sources": [ { "source": "catalog", "state": "ok" }, { "source": "config", "state": "ok" } ],
  "models": [
    { "name": "fast", "source": "catalog", "harness": "claude-code", "profile": "claude-code/default", "ready": true },
    { "name": "deep", "source": "catalog", "harness": "codex", "ready": false, "why": "not signed in",
      "otherHarness": true },
    { "name": "instance:claude", "source": "instance", "harness": "claude-code", "model": "<id>", "effort": "medium",
      "ready": true },
    { "name": "preset:review", "source": "preset", "harness": "claude-code", "model": "<id>", "effort": "high",
      "description": "…", "ready": true } ] }
```

- `machine` absent: `local`, or the session's machine when `sessionKey` is given. With `sessionKey`,
  a name of another harness kind than the session's is marked `otherHarness: true` (§3.2's
  cross-kind switch).
- **Every machine lists its own driven instances** as `instance:<target>` (source `instance`, with
  their model and effort), with or without a resolver, so a machine's own config is a choice in the
  standalone path; `session.create` and `session.config.set` accept them.
- For an away machine: the last answer, `stale: true` with its `at` (kept in memory, never on disk).
  A failed resolver shows `state: "failed"` with its one line, and the config names are still listed.
  Per machine only: "where is this name ready" across machines is a scheduler's question, not
  agents-io's.

**Executor link** (additive, gated by executor features):

```jsonc
// host → executor: an unbound, read-only query (not journaled, not in the outbox; deadline 10 s)
{ "t": "q", "qid": "q_7", "op": "place.check",
  "args": { "kind": "claude-code", "cwd": "~/src/app", "namedModel": "fast", "bid": "b_3" } }   // bid: optional
// executor → host
{ "t": "qr", "qid": "q_7", "ok": true, "value": {
    "cwd": "~/src/app", "target": "claude",
    "model": { "name": "fast", "harness": "claude-code", "model": "<id>", "effort": "high",
               "profile": "claude-code/default", "ready": true, "envKeys": ["ANTHROPIC_MODEL", "…"] },
    "process": "differs" } }          // with bid: same | differs (the binding's process settings vs the name's)
{ "t": "qr", "qid": "q_8", "ok": false, "error": { "code": "model_unavailable", "message": "…", "retryable": false } }
```

- `EXEC_HOST_FRAMES` gains `q`, `EXEC_EXECUTOR_FRAMES` gains `qr` (`exec-wire.ts:659-661`). Ops and
  their features: `place.check` (feature `query`; cwd only without `models`), `models.list` and
  `place.check` with `namedModel` (`models`), `past.list`, `past.read`, `held.check` (`past`, §4.2),
  `place.check` with `pane` (`pane`, §5.3).
  The executor lists them in `hello.exec.features`; the host never sends an op whose feature is
  missing: without `query` a create is unchecked (§2.2); without `models` a catalog name is
  `model_unavailable` "box-a's executor is too old to resolve model names; update it"; without
  `past`, `unsupported`.
- `place.check` uses the same cwd check as `open` (`cwd_refused` / `cwd_missing`, host-executor
  §4.7) and the same resolution as `open`. `envKeys` are names only, never values (#PL-2). With a
  `bid`, `process` tells the host whether a switch to that name needs a new process; the executor
  compares the settings itself, the host never sees them or a hash of them.
- **`namedModel` is a top-level command field**, not a `RunSpec` field: `EXEC_OPEN_FIELDS` and
  `EXEC_START_TURN_FIELDS` gain `namedModel` (`exec-wire.ts:620-622`), sent only to a machine that
  lists `models`; `EXEC_RUN_FIELDS` and `RunSpec` are unchanged. The executor resolves it at `open`
  (and again at a rebuild: the journal keeps the name, never the settings), and builds the harness's
  open arguments from its config **plus** the resolved settings: `env` over the instance env, `unset`
  removed after all layers, `args` through the allowlist above, `model`/`effort` into `RunSpec`.
- A `startTurn` whose `namedModel` has the same process settings as the binding sets only
  `model`/`effort` (a switch within the session); one whose process settings differ is answered
  `reopen_needed` (new code, not retryable). The host normally avoids it by asking `place.check`
  with the `bid` at set time (§3.2); when it does get `reopen_needed` (the catalog changed between
  set and turn), it closes the binding and reopens with `resume` once, then runs the turn; a second
  `reopen_needed` ends the turn `start_failed`.
- **A name that no longer resolves.** A rebuild or reopen whose name is now unknown or unavailable
  ends the turn `start_failed` with `model_unknown` / `model_unavailable` (not retried, never replaced
  by another model, #PL-3); the session keeps its name until someone sets another.

**Harness seam for process settings.** `HarnessOpenArgs` (`packages/protocol/src/harness.ts:7-40`)
gains `unsetEnv?: string[]` and `launchArgs?: string[]` (already filtered through the allowlist);
`HarnessAdapter` declares `modelLaunch?: 'open' | 'own-process'` (a new key in
`HARNESS_DECLARATION_KEYS` and a bridge feature, the same procedure as client-session-api §1.2's
`stableIds`) and its allowlist. Claude Code: `'open'` (one CLI per session; env is its top per-open
layer, `harness/claude-code/src/adapter.ts:186-188`, `:260`; allowed `launchArgs` go to `extraArgs`,
`:74`, after `filterExtraArgs`, `:335-343`); Codex: `'own-process'` (`ownProcess({ env, cwd, args })`,
its `-c` flags are on the app-server's command line, `harness/codex/src/harness.ts:251`); an adapter
without it accepts config-source models only (`model_unavailable` "codex on box-a cannot take a
resolved model's settings").

### 2.4 CLI and chat

```text
$ aio new --on box-a --cwd ~/src/app --model fast "Fix the README"
s:coder:k3q7xa2m4b1e  box-a:~/src/app  claude-code (claude)  fast (catalog, claude-code/default)
… the first turn, as aio input --wait shows it …
$ aio new --on box-b --model fast "…"
aio: machine_away: box-b is offline since 10:02. Start when it is back: add --queue-if-away
$ aio models --on box-a
  fast             catalog   claude-code  claude-code/default  ready
  deep             catalog   codex                             not ready: not signed in
  instance:claude  instance  claude-code  <id> · medium        ready
  preset:review    preset    claude-code  <id> · high          ready
```

- `aio new [--agent <a>] [--on <machine>] [--cwd <dir>] [--harness <target>] [--model <name>]
  [--effort <e>] [--pane | --pane-required | --headless] [--title <t>] [--key <k>] [--queue-if-away]
  [--detach | --attach] [<first message…>]` (the pane flags: §5.4; none: the machine's default):
  creates, prints the key and the placement line (and "not checked: box-a's executor is older" when
  `checked: false`), then follows the first turn like `aio input --wait` (`--attach` stays attached,
  `--detach` returns at once). Exit codes: 65 for a refused value (with the code as the first word on
  stderr), 69 no daemon, 75 machine away. Without a message it creates and attaches.
- `aio models [--on <m>] [--kind <k>] [--session <k>] [--json]`.
- `aio exec models set --list "<cmd>" --resolve "<cmd>"` / `aio exec models clear` on an executor
  machine (the executor's config; owner only). The default config's section is the machine's resolver:
  whatever runs there with no `models` of its own takes it, followed live (an executor run with another
  `--config`, the one `aio serve` starts for its own machine, the daemon's own sessions there). A
  machine with no executor config yet gets a file with that section alone (`join` adds the rest), so a
  tool that sets up machines has one command on every machine, whoever runs its executor.
- Chat (`/new`, `packages/session/src/ingress.ts:882`): `/new @coder --on box-a --cwd ~/src/app
  [--harness claude] --model fast [--pane | --headless] Fix the README` starts a new topic of this conversation placed so
  (the topic's session gets the launch; later topics inherit it, session-launch §5.5). The flags are
  the owner's (`Policy.control`); anyone else's flags are refused with one line. `/new --on` alone
  lists the machines (with "pane: herdr" on those that can host one, §5.4). The errors are the same
  codes, as one line each.
- Chat: `/model list [--on <m>]` lists the names (owner-commands module, `owner-commands.ts:33`).

### 2.5 Tests

- Frame: each error code in step order (§2.2), with `detail`; `harness_unavailable` with
  `detail.kinds`; `harness` naming a missing target; `machine: "local"` with a remote-instance agent
  (local instance of the kind, or `harness_unavailable`); `opId` replay makes one session;
  `session_exists`; `whenAway: queue` pins and queues, then a refused cwd ends the first turn
  `start_failed cwd_refused`; an executor without `query`: `checked: false`, then a refused model ends
  the first turn `start_failed`; a host connection outside `sessionParams.machines` refused; a
  backend key `forbidden`; `detail` present on the client wire, absent from bridge frames.
- `session.prepare`, a route callout and `inbound.redispatch` with `SessionLaunch.machine` / `.model`
  / `.harness` run the same checks.
- Model source matrix, each with and without the other ("keep both working"): config only (presets,
  instances, `id:`, a remote machine's `instance:<target>` without a resolver); resolver on the
  daemon (plugin and config section); resolver on an executor only; both, with a name collision
  (`fast` → catalog, `preset:fast` → preset); a failing resolver (`model_source_failed`, listing still
  has config names); a resolver printing a wrong shape (`model_source_invalid`).
- Resolver environment: an instance env setting a base-URL variable is visible to the resolver; the
  plugin form gets key names only.
- Arguments (#PL-8): `--permission-mode`, `--allowedTools`, `--mcp-config`, `--system-prompt` refused
  `model_source_invalid`; `--effort` and `-c model_reasoning_effort` become `RunSpec.effort` and lose
  to the session's override; `-m` becomes `RunSpec.model`, never an app-server flag; a secret-looking
  value in any adapter's args refused; `isolatedPosture` holds with a resolver; `warn` → one `notice`.
- Secrets (#PL-2): a resolver printing `env: { KEY: "sk-…" }`: the value is in the fake harness
  child's environment and nowhere else: not in the log, the journal, `qr`, `aio models`, argv, the
  daemon log (a scan of all of them for the value).
- Executor: `q`/`qr` only with the feature; `namedModel` as a top-level field, refused by an executor
  without `models`, never in `run`; a rebuild re-resolves by name, and a name gone ends the turn
  `start_failed model_unavailable` without retry; `unset` removes a variable the instance env set;
  `startTurn` with a cached resolution runs no command (spy); `reopen_needed` → one close and reopen
  with `resume`.
- Remote placement: a session created `--on box-a` with an agent whose instance is local runs on a
  per-session remote adapter `@box-a/claude`; after a daemon restart the native id resumes; the pin
  holds; a second create with another machine and the same key is `launch_conflict`; `/preset deep`
  on it keeps it on box-a (target mapped); `instance:<host instance>` on it is `machine_mismatch`.
- `KernelContext.sessions.create` / `.placement.of` / `.models.list` answer as the frames;
  `runConfig.set` with an unknown name is refused as `session.config.set` is.
- CLI exit codes; `/new --on --cwd --harness --model` on `FakeChannel` (owner and non-owner);
  `aio exec models set` writes the executor's config.

### 2.6 Increments

1. `session.create` with `machine` (`local` and existing remote instances), `cwd`, `harness`, `model`
   from agents-io's own config (`preset:`, `instance:` including a machine's `instance:<target>`,
   `id:`), `effort`, `title`, first input; the codes (including `harness_unavailable`,
   `native_in_use` for later resumes, `checked: false`); `ClientResultFrame.error.detail`;
   `SessionLaunch.machine` / `.harness` / `.model`; `KernelRunOverrides.named`;
   `ModulePlacement.adapterFor` (per-session remote adapter `@<machine>/<target>`) and placed-session
   mapping of config names; the executor `q`/`qr` frames with the `query` feature and `place.check`
   for cwd only (without `query`: unchecked); `models` frame (config source, `instance:<target>`
   entries); `KernelContext.sessions.create`, `.models.list`; `aio new`, `aio models`, `/new` flags,
   `/model list`.
2. The resolver: `ModuleManifest.models` on the host, the `models` config section on the daemon and
   the executor with `aio exec models set`, the executor feature `models`, `models.list` and
   `place.check` with `namedModel` and `bid`, `namedModel` on `open` / `startTurn`, the per-binding
   cache, the argument allowlist, `HarnessOpenArgs.unsetEnv` / `launchArgs`, `modelLaunch` for Claude
   Code and Codex, `model_source_failed`, `reopen_needed` handling.

`pane` on the frame, `SessionLaunch.pane` and its codes come with §5.6 step 1a, after step 1 here.

**As built (increment 2, step 1 above, 2026-12-05).** As above (docs/HOSTS.md §4.20; INVARIANTS
PL-3, PL-5), with these differences:

- The feature is named `session.create.place` (with `models`), not `session.create`.
- The frame is `{ opId, agent?, machine?, cwd?, harness?, model?, effort?, title?, input? }`:
  `opId` is required; there is no `whenAway` (an away machine is always `machine_away`; nothing
  is queued at create). `sessionKey` came after (below). The key is minted from the
  principal and `opId` (`s:<agent>:<12 base32>`), and so is the first input's id, so a retry after
  a crash between the writes and the kept answer finds the first session (`created: false`) and a
  duplicate input. A first message that is not taken leaves the session created and answers
  `input: { disposition: "rejected", error }`.
- The order the codes are checked in is `no_agent`, `machine_unknown`, `machine_away`,
  `cwd_refused`, `harness_unavailable`, `model_unknown`, `model_unavailable`: the directory before
  the harness (the harness is decided first, from the model's kind, and refused after the
  directory). `machine_unknown` does not tell pending or revoked machines apart (the placement
  provider lists approved machines only). `cwd_refused`'s `detail.reason` is one of
  `not_absolute`, `outside_roots`, `missing`, `not_a_directory`, `unreadable`.
- The owner's directory on this machine: any existing directory after `~` expansion and realpath
  that can be read and entered (§8's recommendation; `unreadable` as the executor says it). A host
  connection may create on this machine only, within the agent's `sessionParams.cwdRoots`, and
  may not choose `harness`, `model` or `effort` (`launch_not_allowed`, `detail.fields`), unless
  the agent's `sessionParams.machines` / `.models` grant it (below).
- The key is minted once the agent is known; when a session with a `place:` row is already there
  (a retry after a crash, before the receipt was kept), nothing is checked again: `created: false`,
  `checked` as the first time said (`place.unchecked`), the first input sent again with its fixed
  id. Refusals that may pass later (`machine_away`, `timeout`, `aborted`, `unavailable`,
  `place_check_failed`) are not kept against the `opId` (`ClientOps.run`'s `undecided`); every
  other refusal is (PR-3).
- No harness named: the agent's own instance, never another of its kind when it is unavailable
  (`harness_unavailable`); on this machine only config instances count (not the local executor's
  targets). The agent's `model` / `effort` go only to an instance of the agent's kind.
- `SessionLaunch.machine` / `.harness` / `.model` / `.resume` are not added: `session.prepare`, route
  callouts and `inbound.redispatch` do not place sessions yet. A created session's place is kept
  in the flag `place:<key>` (`{ machine, instance, kind, target?, cwd?, shown? }`), not in
  `daemon_session_launch`; a local directory is the session's launch (configured agents) or its
  `cwd:` flag (the unconfigured default agent), as before.
- `ModulePlacement.adapterFor(machine, target, { cwdOf })`: one adapter per `(machine, target)`,
  `@<machine>/<target>`, built and kept by the gateway's `harness()` like an instance (so
  `adopts`, `keepsQueue`, `availability` and caps read through), each session's directory from
  `cwdOf` (the place record). `ModulePlacement.query(machine, 'place.check', args)` rejects with
  `{ code, message, detail? }`. No `query` op but `place.check`; it checks the directory and the
  target (`harness_unknown` → `harness_unavailable`), no `namedModel` or `bid` (§2.6 step 2).
- On another machine, a created session with no model sends the agent's own `model` (if its
  config sets one) or none, so that machine's instance runs its own model; not the host instance's
  `run.model`. No directory on the agent's own machine: its instance's directory there.
- `placement.cwd` of a session created on another machine is the directory as its executor
  answered `place.check` (home shortened), else as written.
- `session.placed` of a created session is written at the create, with `title`; none is written
  again at its first open.
- `id:<x>` keeps `named: { name: x, source: "id" }`, so `placement.model` is the id. A bare
  `/model <x>` in a chat keeps setting a model id (no `named`); the names `/model list` shows are
  taken as shown (`/model preset:<p>` is `/preset <p>`, `/preset preset:<p>` too; `/model
  instance:<i>` sets `named`; `/model id:<x>` the id). Setting `preset` or `model` without `named`
  clears it.
- `runConfig.set` already refuses, for a session created somewhere: a preset or `instance:` name
  running on another machine (`machine_mismatch`), a preset whose kind the session's machine does
  not drive (`harness_unavailable`), an unknown `instance:` name (`model_unknown`). A preset of
  another kind that the machine drives maps to that kind's target (no `newContext` yet, §3).
- `models`: instances first (on this machine also those that cannot be built, `ready: false` with
  why), then presets; `at` is when the list was made, `stale` is true for an away machine (from its
  last `hello`); `sources` is `config` only.
- `aio new` has no `--key`, `--queue-if-away`, `--attach`; without a message it creates, prints the
  key and how to attach, and returns. `aio models` has `--on`, `--kind`, `--session`, `--json`.
  Exit codes: 65 a refused value, 75 machine away, 69 no daemon or one without the feature (read
  from `client.features`, not from `invalid_frame`), 77 unauthorized, 2 a value the frame's schema
  refuses. A relative `--cwd` is resolved against the current directory when the machine is this one.
- Chat: `/new [@agent] [--on] [--cwd] [--harness] [--model] [--effort] [title]` (flags before the
  title; the owner's only; also after `/new @agent`); `/new --on` alone lists the machines. `/model list [--on <machine>]`.
  The topic is made, then placed: two steps, not one transaction; a failed write of the place is
  said in the reply (the topic runs where its agent runs), never thrown.
- `runConfig.set`'s "another machine" is an instance whose sessions run elsewhere: `remote`, or an
  adapter with `placeOf` (the same test `machines` and `models` use).

**As built (who may, and `sessionKey`, after increment 2, 2026-12-05).** §2.2's "Who may" and step 5,
for any caller that is not the owner: a host connection, or a display's plugin calling
`KernelContext.sessions.create` as its own principal (`external:<name>`). Differences from §2.2:

- The grant is the agent's `sessionParams` (session-launch §5.2): `machines: string[] | "*"`
  (absent: this machine only; another machine named or defaulted is `launch_not_allowed`,
  `detail.machine`, `detail.fields: ["machine"]`) and `models: string[] | "*"`. **`models` absent
  refuses** every `model`, `effort` and `harness` (`launch_not_allowed`, `detail.fields`), as
  before: fail closed, not §2.2's absent-is-`"*"`. A name is matched as given (`fast` and
  `preset:fast` are two names); `"*"` is every name the model source lists, every
  `instance:<x>` on every granted machine included (with that instance's options, env and
  credentials), never a free `id:<model id>` (list `id:<x>` to allow one); a name outside the grant is `launch_not_allowed`
  with `detail.model`, before `model_unknown`. With `models`, `effort` and `harness` are allowed;
  `harness` with a model must be of the model's kind (`harness_unavailable`, unchanged); with a
  listed grant, `harness` must be the instance the create runs on without naming one (the agent's
  own, or the granted model's) or `instance:<harness>` must be listed, an `id:` model included,
  else `launch_not_allowed` (`detail.harness`). No `sessionParams`: unchanged. `panes` is not added (§5.6).
- The directory of a non-owner: on this machine within `sessionParams.cwdRoots` (unchanged); on a
  granted other machine its executor's own roots (`place.check`, the checks `open` makes), not
  `cwdRoots`. An executor's `cwdRoots` default to `/`: granting a machine gives the caller the
  owner's directory reach there (an executor too old for `place.check` is not asked: `checked:
  false`, refused only at `open`).
- `sessionKey` (optional, frame and `KernelContext`): who may name which key is the rule the daemon
  already applies to that caller when a key opens a session: `session.prepare` (host connections),
  an input (`command`), `lanes.open` (modules) open any key but a task run's, so any caller that
  may create may name any key but `run:…` (`invalid_frame`, `detail.sessionKey`); the owner too.
  A key that is a session already (its log, lane, agent or launch) is `session_exists`
  (`detail.sessionKey`), checked after every other value (step 5), nothing written; kept against
  the `opId` (PR-3), so the same `opId` again is the kept answer. A retry after a crash (no receipt
  kept) finds the session only for the same principal and `opId` (the place record keeps `by`, a
  hash of both); anyone else's create is `session_exists`. A minted key someone else opened first
  (an input) is `session_exists` too, never placed over or sent into. An agent without an agent
  row (the unconfigured default) may only name a key that leads back to it: one a module's or
  another agent's prefix would claim is `invalid_frame` (`detail.agent`). The first input's id is
  derived from the key, as for a minted one.

**As built (step 2, the executor half: the resolver on an executor machine, 2026-12-05).** As
above for an executor (docs/HOSTS.md §4.24; INVARIANTS PL-2, PL-8, PL-3), with these differences.
The host half came next (its as-built notes follow these); `ModuleManifest.models` is still not
built.

- **The contract an owner implements.** `aio exec models set --list "<cmd>" --resolve "<cmd> {name}"
  [--timeout <ms>]` (shell-style word splitting, no shell run); `{name}` one whole argv element.
  stdin is `/dev/null`. `list` prints `[{ name, harness, ready?, why?, description?, profile?,
  model?, effort? }]`; `resolve` prints `{ harness, env?, unset?, args?, warn?, model?, effort?,
  profile? }`. Exit 0 is an answer; anything else, a timeout, a spawn error, over 64 KiB or non-JSON
  is `model_source_failed` (`detail.reason`: `exit` | `timeout` | `spawn` | `too_large` |
  `unparsable`, `detail.stderr`: the last stderr line, secret-looking words redacted); stderr is not
  logged on success. `timeoutMs` (100 to 9000, default 5000) is the budget of one resolution, the
  list (when not cached) and the resolve together, so a `place.check` answers within the host's
  10 s query deadline; at the deadline the command's whole process group is killed and the answer is
  given at once.
- **Environment.** The resolver runs in the instance's environment (process env, the instance's
  `env` over it); only `models.list` without an instance runs in the executor's own. The list is
  cached 10 s per environment; `models.list` asks again when its answer is over 1 s old, one run at
  a time.
- **Allowlist.** Claude Code takes `--model` and `--effort` only: **no `--settings`** (a file or
  inline JSON can set permissions, hooks and a key helper; the endpoint and key come through `env`).
  Since then: a routing-only settings file, laid over the instance's own (see "Settings overlay"
  under the host half below).
  Codex takes `-m` / `--model` / `-c model=`, `-c model_reasoning_effort=`, and for its own
  app-server `-c model_provider=`, `-c model_providers.<id>.{name, base_url, env_key,
  env_key_instructions, wire_api, requires_openai_auth, request_max_retries, stream_max_retries,
  stream_idle_timeout_ms}`, `.query_params.<k>`, `.env_http_headers.<header>` and a few other
  `model_*` keys, not "any other key" (§2.3's table), no `http_headers`, no inline table or array.
  A rule's `key` matches dotted segments with `*` for one segment.
- **Variables (new).** `env` and `unset` may not touch what picks the program, loads code or points
  at its config: `PATH`, `HOME`, `NODE_OPTIONS`, `LD_*`, `DYLD_*`, `XDG_*`, `GIT_*`, `SSH_*`,
  `CLAUDE_CONFIG_DIR`, `CODEX_*`, `CLAUDE_CODE_*` but the provider ones, `AIO_*`, `AGENTS_IO_*` and a
  few more (`model_source_invalid`, `detail.field: "env.<KEY>"`). `unset` may remove a variable the
  instance's `env` set.
- **Secrets in values.** Every value is checked, a key whose value names a variable (`env_key`,
  `env_http_headers.<h>`) included; known prefixes, `Bearer` / `Basic` credentials, JWTs, `key=` in a
  URL and long tokens are refused. A refusal names the argument, never its value, and never a name
  that looks like a secret.
- **`bypassModels`.** An instance with a profile that bypasses permissions by model id refuses a
  resolution that changes the process (`model_unavailable`, `detail.reason: "bypass_models"`): its
  env could send a bypass id to another endpoint.
- **Names.** A name must be in the list (in the instance's environment), ready, of the instance's
  kind, before `resolve` runs (`model_unknown`, `model_unavailable` with `why`). `place.check` with
  `namedModel` and no `kind` / `target` takes the kind from the list.
- **`modelLaunch`.** Claude Code `'open'`; Codex `'own-process'` over stdio only (declared by the
  adapter, not in `CODEX_DECLARATIONS`, as `sessionEnv`); a bridge declares it in its hello. An
  adapter that declares `'own-process'` without `ownProcess` is refused at load (`badStatic`) and at
  open (`model_unavailable`, `detail.reason: "model_launch"`).
- **Turns.** A `startTurn` takes the binding's resolution, or the last `place.check` with its `bid`
  (one per binding, dropped at close and exit), without a command. A new name with the same process
  settings sets the turn's model and effort (the binding's open `run` when the turn sends none); other
  settings are `reopen_needed`; on a pane binding `model_unavailable` (`detail.reason: "pane"`). The
  host's `run.effort` wins over the resolver's (the host should send one only for a session's own
  override: §2.3 says only that override wins; the executor cannot tell them apart). The journal keeps
  the open's name only: after a same-process switch a rebuild resolves the open's name until the next
  turn names the new one.
- **Listing.** The executor lists `models` in `hello.exec.features` whether or not a resolver is
  configured; without one `models.list` answers `source.state: "none"`. A failed list answers
  `state: "failed"` with `message` and `stderr`.
- **Notice.** `warn` lines become one `notice` with the new code `model_warn` at the open or rebuild
  that resolved the name.
- **Where the code is.** The checks are in `packages/protocol/src/model-source.ts` (pure); running
  the command is the executor's (`packages/executor/src/models.ts`), not the protocol package's.
  (Moved with the host half, below: running is `packages/protocol/src/model-runner.ts`, node-only
  like `keyfile.ts`, so the daemon's own section runs the same code.)

**As built (step 2, the host half, 2026-12-05).** As above for the host (docs/HOSTS.md §4.24 "宿主这一半";
INVARIANTS PL-2, PL-3, PL-4, PL-8), with these differences:

- **One implementation.** `runModelCommand` and the resolver (`CommandModelSource`: the list cache,
  the entry check, `resolve` with `checkModelEnv`, `applyModelArgs`, the secret checks, the
  `bypassModels` refusal, the process-group deadline) moved to `packages/protocol/src/model-runner.ts`;
  the executor's `ModelSource` is it bound to its config. The daemon's `models` section (the kernel
  config's, same shape, checked by `badModelSource`) runs it for sessions in its own process, in the
  instance's environment, with the instance adapter's `modelLaunch` / `modelArgs` read after a
  probe. `ModuleManifest.models` (a display's plugin as the provider) is **not built**: a display
  reaches agents-io through a command the owner configures (on an executor, or in the daemon's
  config), as §2.3 allows; `aio config` does not set the section (the owner edits the file).
- **Tenants.** `models` is one of the keys `tenantRefusals` refuses for a tenant not in
  `tenants.local` (TN-3).
- **Lookup order (§9 open question).** agents-io's own names first: a bare name is a preset, else an
  instance, else a catalog name; `preset:` / `instance:` / `id:` never ask a resolver; `catalog:<name>`
  asks only the catalog. So every config name means what it did, with or without a resolver, and a
  config name never waits on a command. A catalog name a config name shares is listed (and taken) as
  `catalog:<name>` (§2.3's "resolver first" inverted; the collision rule is the same). The frame stays
  strict, the chat lenient (a bare `model_unknown` name is an id), but never lenient over a failed
  resolver.
- **Listing.** Config names first (instances, presets), then the catalog's, with `sources` gaining
  `{ source: "catalog", state: "ok" | "failed", message? }` only where there is a resolver
  (this daemon's section for `local`; an executor that lists `models` and does not answer
  `state: "none"`); without one the answer is as before. With `sessionKey`, a session that takes no
  catalog name (below) is listed none. Another machine's last answer is kept in memory and is what an away machine lists
  (`stale`); a machine never asked lists none.
- **An older executor, or none configured.** A bare name is `model_unknown` as before (`sources:
  ["config"]`, the message does not blame the executor for a misspelt config name); `catalog:<name>`
  on an older executor is `model_unavailable` (`detail.reason: "executor_too_old"`). Neither is sent.
- **Sessions on a configured instance elsewhere.** A session that runs on another machine through an
  instance of the daemon's config (a `remote` one, an adapter with `placeOf`) has no `session.create`
  place and its binding carries no name, so a catalog name set on it is refused `model_unavailable`
  (`detail.reason: "configured_instance"`), never resolved or run on this machine instead (PL-3);
  a session created there with `session.create` takes them.
- **Kept with the session.** `named: { name, source: "catalog", kind, profile? }` (`KernelNamedModel.kind`
  added: the kind the list gave, so the instance or target is chosen without asking again). The
  catalog name runs on the session's instance (another machine: target) when it is of that kind, else
  the agent's, else the first of that kind (config order). A remote session's run carries no model id
  or effort of the host's (`model: ""`), only the session's own effort override when set.
- **Turns.** `namedModel` is the latest plan's name (`ModulePlacement.adapterFor`'s `namedOf`, read at
  `open` and at each `prepareTurn`, never stored by the remote module). On `local` the plan resolves
  once per (name, instance) per lane and again at a set (a closed lane drops it: the next lane
  resolves again, so a rotated short-lived key is taken; a reopen inside one lane reuses it); the
  lane gets an adapter object per process settings (`ModelLaunchHarness` for `'open'`, innermost so
  the resolved env wins over the session's launch env as on an executor; the session's own
  `ownProcess` for `'own-process'`), so a change reopens through the lane's existing switch.
- **Reopen.** Set time: `place.check` with the name, `sessionKey` and `instance` (the executors module
  turns them into the binding's `bid`; never sent); `process: "differs"` answers `next_turn_reopen`
  and the next turn opens on another object of `@<machine>/<target>` (the lane closes and resumes);
  a later `same` cancels it.
  Turn time: `reopen_needed` is handled in the executors module (`ExecutorHost.reopenFor`), not the
  lane: a `close` and an `open` with `resume`, the turn's name and the turn's run (not the last
  open's) under cids of their own (no native id known: a new context, said so), then the
  same turn's `startTurn` again (cid `t:<turnId>:r`), once; a second `reopen_needed`, or a reopen the
  executor refuses (the name gone), ends the turn with that code. In memory only: a host restart in
  between leaves the turn to the restart's handling (ambiguous).
- **Panes.** `executors.local`'s child config carries the daemon's `models` section, so a pane on
  this machine resolves the same names; on another machine `place.check` carries `pane` and
  `namedModel` together.
- **Settings overlay (2026-12-05).** A catalog may hand Claude Code a settings file holding only its
  routing `env` (`--settings <absolute path>`, checked at resolution, PL-8), so its endpoint wins over
  the person's own settings. On the machine that runs the harness the adapter (headless) or the pane
  command reads the instance's own `settings` (none, an object, inline JSON, or a file path: that
  JSON), keeps everything but `env` exactly (permissions, hooks), lays the catalog's `env` over its
  `env`, sets the resolution's `unset` variables empty in it (the flag layer wins over the user,
  project and local settings the CLI also loads, so an empty value hides theirs; Claude Code reads
  them by truthiness), sets the credential helpers (`apiKeyHelper`, `awsAuthRefresh`,
  `awsCredentialExport`, `gcpAuthRefresh`) empty when the catalog's env routes the model (anything
  but the model-choice variables), so no helper of the person's in any layer hands its key to the
  catalog's endpoint, and writes the result to a private session file
  (`HarnessFactoryInit.sessionFiles`: `<dataDir>/session-files/<pid>` on the daemon, only with a
  persistent log; `<stateDir>/session-files` on an executor; 0700, files 0600, named
  `claude-code~<session key>~<random>.json` headless, `pane-<host>~<binding>.json` for a pane: every
  host's runtime shares the directory, a binding id is only its host's). A headless
  session's base is `options.sdk.settings` when the open options set it (it wins over the instance's
  anyway), and the overlay goes over it. Its path is the flag-layer settings (SDK `settings`,
  the pane's `--settings`); the content is never on a command line, in a log, an error or a notice
  (PL-2). The file goes when the session's CLI ends (headless: `ClaudeCodeSession.onEnded`) or the
  pane session ends (`PaneSession.finish`). The executor empties the directory at start, under its
  lock. The daemon has no lock of its data directory (a second one fails at its listen, after it
  opened sessions), so each writes under its own pid: at start it removes its own pid's directory, a
  dead pid's and stray entries, keeping a live pid's (one starting at the same time); once it listens
  on its socket it removes every other (a reused pid's too). An executor following a live pane again
  writes its file anew (the terminal UI reads it again later). In the isolated posture the instance's settings are left out and the
  catalog's routing alone is given (before: neither, so the routing was lost). An instance object's
  merge, which went inline on the pane's command line, is a file too. What cannot be done is refused
  when the name is resolved (`HarnessAdapter.modelLaunchRefused`, asked by the daemon's
  `localResolve` and the executor's `resolveFor`, so at the create's check and `place.check`):
  `model_unavailable`, `detail.reason: "settings_overlay"` (kept on a turn's plan too), a reason
  naming no value: the instance's settings are not a readable JSON object, or there is no session
  files directory while there is something to lay over or hide (the catalog's file itself is given
  only with no instance settings, or the isolated posture, and no user, project or local settings
  loaded: `settingSources: []`). The check is asked with the instance's options, so it reads the
  settings its opens will (`options.sdk.settings` first). The posture is not known at the check, so
  the instance's settings are checked as a non-isolated open reads them. The open
  checks again (the file may have changed) and refuses the same way. `models.list` is not per
  instance and does not resolve names, so it cannot mark such an entry. A pane's file goes when its
  binding closes although the terminal UI may keep running in its tab, and a restarted executor
  writes it again only once it resolved the model again; whether Claude Code drops a flag settings
  file that disappears mid-session is not verified. Rollback: revert the change; a model with a
  settings file over an instance's settings file is refused at its first message again, and an
  object's merge goes inline again.
- **Not built.** `ModuleManifest.models`; `SessionLaunch.model` with catalog names (`session.prepare`,
  callouts; as for config names, §2.6 step 1 as built); a durable catalog cache.

## 3. Reading and changing a session's model and effort (`session.config`)

### 3.1 Today

- Chat: `/model [name]`, `/effort [level]`, `/preset [name]` set the session's next turns
  (`owner-commands.ts:86-120`) through `KernelContext.runConfig.set` (`module.ts:1053-1067`), stored as
  the flag `run:<key>` (`gateway.ts:4960-4969`; `KernelRunOverrides { preset, model, effort, mode, … }`,
  `module.ts:670-675`) and applied over the agent's plan (`gateway.ts:4714-4735`). Any string is
  accepted; nothing is written to the log, so no other client learns of a change.
- Protocol: `control { op: "set_model" | "set_effort" }` exists (`client.ts:47-52`) and the lane
  answers `unsupported` (`packages/session/src/lane.ts:1119-1120`).
- Harness support: `HarnessCaps.switchModelMidSession` (`run.ts:30`): Claude Code true
  (`adapter.ts:34`; `setModel` per turn, `harness/claude-code/src/session.ts:540-552`), Codex true
  (`harness/codex/src/caps.ts:77`; `turn/start.model`), ACP false (`harness/acp/src/harness.ts:306`),
  the Claude TUI false (`harness/claude-code/src/tui.ts:59`), an observed session false
  (`harness/remote/src/session.ts:172`). Effort has no flag: Claude Code applies it per turn
  (`session.ts:554-561`, levels `low`…`max`, `:144`), Codex per turn (`reasoning_effort`,
  `harness/codex/src/session.ts:271`, `:1058`).
- A turn whose run names another instance switches the binding (`lane.ts:1566-1574`, a
  `runtime_restart` notice); the native id resumes because the adapter id is the instance name
  (`resumeFor`, `gateway.ts:2061`). The adapter cache is keyed on the instance name only
  (`gateway.ts:2015-2045`), so a plain model-id change on a harness without
  `switchModelMidSession` opens nothing new.
- A display's plugin already projects run configuration to its clients as `session.config` with a
  flat `model`, `effort`, `mode` (`default` / `plan`), `preset`, `presets` and `harness { kind, plan,
  compact }`, over `KernelContext.runConfig`; the shape below matches it.

### 3.2 Change

**Caps** (fields added to client-session-api §1's `SessionCaps`, the same derivation function; the
answer below carries them only inside `caps`):

```jsonc
"modelSwitch":  "turn",    // turn | reopen | none   (same-kind switches; another kind: below)
"effortSwitch": "turn",    // turn | reopen | none
"efforts": ["low", "medium", "high", "xhigh", "max"]   // when the adapter declares them
```

- `turn`: the next turn runs the new value in the same harness process (Claude Code `setModel` /
  `applyFlagSettings`, Codex per-turn overrides). `reopen`: the next turn reopens the harness on the
  same native session first (`resume`), so the conversation continues. `none`: refused `unsupported`.
- `modelSwitch` describes switches to a name of the **same harness kind** only.
- Derivation: `modelSwitch` from `switchModelMidSession` (true → `turn`; false and `resume` true →
  `reopen` once the reopen path below exists with model and effort in the adapter cache key, else
  `none`, CL-1); observed sessions, a TUI takeover and a pane-hosted session → `none` (a pane's
  model is changed in its terminal until §5.6 step 4 types `/model` through the input path).
  `effortSwitch` from a new optional `HarnessCaps.switchEffortMidSession` (Claude Code and Codex true; absent → `none`). `efforts` from a
  new static declaration `HarnessAdapter.efforts`. Remote: from the machine's inventory caps
  (`exec-wire.ts:291`), unknown → omitted (CL-1).

**Frames** (feature `session.config`; in `CLIENT_FRAME_TYPES`):

```jsonc
{ "v": 1, "type": "session.config", "id": "g1", "sessionKey": "s" }
// →
{ "model": "fast", "modelSource": "catalog", "profile": "claude-code/default", "modelId": "<id>",
  "effort": "high", "mode": "default", "preset": null, "overridden": true,
  "presets": [ { "name": "review", "model": "<id>", "effort": "high", "description": "…" } ],
  "harness": { "kind": "claude-code", "plan": true, "compact": true },
  "caps": { "modelSwitch": "turn", "effortSwitch": "turn", "efforts": ["low", "medium", "high", "xhigh", "max"] },
  "machine": "box-a" }

{ "v": 1, "type": "session.config.set", "id": "s1", "opId": "…", "sessionKey": "s",
  "model": "fast-2", "effort": null, "mode": "plan" }          // optional: "newContext": true (below)
// → the same object as `session.config`, plus
  "applies": "next_turn"          // next_turn | next_turn_reopen | next_turn_new_context
```

- `null` clears (back to the agent's own), a key not given stays. `mode` is `default` | `plan`, as
  `KernelRunOverrides.mode`. Same names as §2.3; the model is resolved on the session's machine **at
  set time** (`place.check` with the name and the binding's `bid`), so a wrong name is
  `model_unknown` / `model_unavailable` / `model_source_failed` now, not at the next turn, and
  `process` says whether it is `next_turn` or `next_turn_reopen`. On a placed session, config-source
  names are mapped to the machine's target as in §2.2 ("A placed session's later runs stay placed").
- **Another harness kind.** A name whose harness is another kind (a codex name on a claude-code
  session) can neither switch per turn nor reopen into the same native session. It is refused
  `model_other_harness` (`detail.kind`, `detail.sessionKind`), unless the set says
  `"newContext": true`: then it applies from the next turn on a new harness process of that kind on
  the same machine, with a new native session (the host session and its log continue; the harness
  starts without the earlier context), `applies: "next_turn_new_context"`. This is today's `/preset`
  behaviour across kinds, made explicit.
- Errors: `unsupported` (caps `none`, with one reason from what the session declares, whoever
  started its terminal (decision 68): "it is read only: change it in its terminal", or a terminal
  whose older executor declares no `paneCaps`), `model_unknown`, `model_unavailable`, `model_source_failed`,
  `model_other_harness`, `machine_mismatch` (`instance:` on another machine), `effort_unknown` (not
  in `efforts`, when declared), `forbidden` (`Policy.control`, op `set_model` / `set_effort`),
  `machine_away` (only for a catalog name, which must be checked there; `id:` and presets need no
  machine).
- `control set_model` / `set_effort` (`client.ts:50`) and `KernelContext.runConfig.set` are answered
  by the same function, so the existing protocol stops answering `unsupported` (recorded in the HOSTS
  changelog).
- **When it applies: from the next turn, always.** A running turn keeps its model; queued inputs not
  yet started take the new one (the plan is made at a batch's start, `gateway.ts:4714`).
- **Reopen.** A switch that needs a new process closes the old binding and opens a new one with the
  same native id (`resume`), never inside a turn:
  - `local`: the launch adapter is cached per (instance, process-settings digest) instead of per
    instance (`gateway.ts:2015-2045`), so the lane's existing switch (`lane.ts:1566-1574`) does it;
    `resumeFor` keys on the instance name, unchanged. For a harness without
    `switchModelMidSession` (ACP), model and effort are part of the cache key, which gives it
    `reopen`.
  - remote: the host cannot see the settings, so it uses `place.check`'s `process` answer at set
    time (and `reopen_needed` at turn time, §2.3) to close and reopen the `@<machine>/<target>`
    binding with `resume`.

**Event.** `config.changed` (durable, card tier, never withheld: no content):

```jsonc
{ "t": "config.changed", "model": "fast-2", "modelSource": "catalog", "profile": "claude-code/default",
  "modelId": "<id>", "effort": null, "mode": "plan", "preset": null,
  "applies": "next_turn", "by": "local:owner" }
```

written by every path that changes it (`session.config.set`, `control`, `/model`, `/effort`,
`/preset`, `/plan`, `KernelContext.runConfig.set`, `session.create`), so every client of the session
follows without polling, and the session index (§1.2.2) is rebuilt from it. `modelId` is the resolved
display id when the source gave one (never settings). `turn.started.run` already carries what each
turn ran.

### 3.3 CLI and chat

- `aio model [<name> | default] [--new-context] [--session <k>]` and
  `aio effort [<level> | default] [--session <k>]`: without a value, the current one and what is
  available (`aio models` for that session's machine); with one, the answer line including when it
  applies.
- Chat, aligned: `/model` and `/effort` call the same gateway function as the frame. Differences kept
  on purpose: a bare unknown name in chat is taken as `id:<name>` with the line "not a listed model
  name; passed to claude-code as its model id" (today's behaviour, `owner-commands.ts:117-119`); on a
  session whose caps say `none`, the reply says so instead of storing a value that will never apply;
  a name of another kind answers with the line and a **Start fresh with it** button (the
  `newContext` set); `/model` without a value adds "Models here: fast, deep, preset:review (/model
  list)". The replies name when it applies ("from the next turn" / "from the next turn, restarting
  claude-code on the same conversation" / "from the next turn, in a new codex conversation").
- `/model list` is the listing; a model id literally named `list` is reached as `/model id:list`.

### 3.4 Tests

- Caps per harness: Claude Code, Codex, ACP (`none` before the reopen path, `reopen` with model and
  effort in the cache key), Claude TUI, observed, remote with and without inventory; `efforts` only
  inside `caps`.
- `session.config` matches the plugin's projection fields (`model`, `effort`, `mode`, `preset`,
  `presets`, `harness`).
- `session.config.set` on a running turn: the running turn's `turn.started.run.model` is the old one,
  the next the new one; a queued input takes the new one.
- Reopen: local, a catalog switch across process settings closes and reopens with the same native id
  (fake adapter records `resume`), one `runtime_restart` notice, no input lost; remote, `place.check`
  `process: "differs"` reopens `@box-a/claude` with `resume`; ACP model change reopens.
- Cross kind: refused `model_other_harness`; with `newContext` a new native session of the other
  kind on the same machine, same host session key.
- `config.changed` written by each path (including `runConfig.set` and `/plan`), once, with `mode`
  and `profile`; `control set_model` no longer `unsupported`.
- `/model x` (unknown name) stores `id:x` and says so; `/model id:list` sets the id `list`; `/model`
  on an observed session refuses.

### 3.5 Increment

One PR: caps fields and `switchEffortMidSession` / `efforts`, the two frames (with `mode`, `presets`,
flat model fields), `control` and `runConfig.set` answered by the same function, `config.changed`,
`model_other_harness` and `newContext`, `/model` `/effort` `/preset` `/plan` aligned, `aio model`,
`aio effort`. Then the reopen path: the per-digest launch adapter on `local` (model and effort in the
key for harnesses without `switchModelMidSession`), `place.check` `process` and `reopen_needed`
handling for remote, which need §2.6 step 2 for catalog names.

**As built (increment 5, run config, 2026-12-05).** As above (docs/HOSTS.md §4.22; INVARIANTS
PL-4), local reopen included, with these differences:

- **The remote reopen came with §2.6 step 2's host half** (as built there): a catalog name set on a
  remote session is checked with the binding's `bid` and `process: "differs"` answers
  `next_turn_reopen` (the next turn resumes on a new binding object); a turn-time `reopen_needed`
  is reopened once by the executors module. A session on another machine still takes its caps from
  the executor's inventory: `switchModelMidSession` true is `turn`, false is `none` (refused), never
  `reopen`. Config names (presets, `instance:`, `id:`) on a remote session switch per turn as before.
- `efforts` and the effort flag are `HarnessCaps.efforts` / `.switchEffortMidSession` (beside
  `HarnessCaps.models`), not a static `HarnessAdapter.efforts`: caps already reach the host through
  every probe path (in process, bridges, an executor's inventory) without new wrappers.
  `switchEffortMidSession` absent is **left out** (`effortSwitch` not said, a change taken), not
  `none`: an older executor's inventory says nothing, and its sessions' `/effort` kept working
  (CL-1). Adapters that cannot (ACP, the Claude TUI, persona, observed) say `false` explicitly.
  Where the model reopens (`reopen`) and the harness does not say about effort, `effortSwitch` is
  `reopen` too: an effort change alone reopens, and its answer says `next_turn_reopen`.
- ACP declares `switchModelMidSession: true`: it already passes each turn's model to the agent's
  model config option (`session/set_config_option`; an agent without one gets one notice and runs
  its own). So `/model` on an ACP session never restarts its process and works without
  `loadSession`.
- `modelSwitch: "reopen"` is for an instance of this daemon (in its config, not `remote`, not
  `@<machine>/<target>`, not a module's agent) whose probe says `switchModelMidSession: false` and
  `resume: true`, and whose adapter does not say `resumeAppliesRun: false` (new optional static
  `HarnessAdapter` member: Persona's resume attaches to the Hub session as it is and ignores the
  run's model, so a Persona session says `none`). The digest is not an adapter cache key: the lane's `harnessFor(name, run)` gets the
  turn's run, and the gateway answers the same adapter under another object identity (a `Proxy`,
  same id) when the model or effort differs from what the binding opened with, so the lane's
  existing switch closes and reopens with `resume` (`resumeFor` unchanged). One `runtime_restart`
  notice says "reopening harness X on the same session". Caps not probed yet at the first open: the
  first turn's settings are remembered and a later change reopens once caps say so.
- **The one function** is `Gateway.changeRun` over `KernelRunOverrides` (what is set, the checks,
  the flag and `config.changed` in one transaction); `runConfigChange` turns a frame's name into
  overrides (`resolveName` on the session's machine), checks `Policy.control` (`set_model` for a
  model, mode or `newContext`; `set_effort` for an effort) and the non-owner grant, then calls it.
  `session.config.set`, `control`, `KernelContext.runConfig.change` and the chat's `/model` and
  `/effort` go through `runConfigChange`; `runConfig.set` (the chat's `/preset`, `/plan`, `/bypass`,
  `/model instance:`, `/model default`) calls `changeRun` directly.
- **Who may** (§3 does not say): the create rule. A caller that is not the owner is limited by the
  agent's `sessionParams.models` (absent: no `model` or `effort`, `launch_not_allowed`; a list: the
  names as written; `"*"`: listed names, no free `id:`); `null` (back to the agent's own) and `mode`
  need no grant. `Policy.control` first (`forbidden`).
- **Who holds a session** (added after increment 5): for a non-owner's `set_model` / `set_effort`,
  `runConfigChange` passes `Policy.control` the session's holder (`ControlArgs.holder`, one
  principal id, additive): the principal every turn in the session's log was started for
  (`turn.started.owner`), provided it created the session (`session.create`, kept in its place
  record as `PlaceRecord.creator`; it holds it before any turn) or has had a turn there. Any turn
  of someone else (the owner, another principal, a turn without an owner such as one its terminal
  started, a `turn.adopted` whose `turn.started` is not in the log), a trimmed log (earlier turns
  unknown) or an owner id gives nobody; a later input of the plugin does not give it back. So the
  owner's chat, and a plugin's session the owner has talked in, stay `forbidden` to the plugin;
  "the last turn" alone was not enough, since a plugin can put one peer input into any session
  (`KernelContext.lanes.input`). The log is the source because the lane forgets a finished turn
  and the snapshot clears `turn`; it survives restarts. The scan reads back from the head and
  stops at the first other turn; only a plugin's own session is read to its start; an owner's call
  skips it. The default policy allows the holder, also while the session is idle, within the
  grant; `mode` (`default` / `plan`) and `newContext` need no grant. Interrupt, the queue, reset
  and resume are unchanged. A deployment's `Policy.control` decides for itself; host connections
  are allowed as before. `KernelContext.runConfig.change` takes the origin the plugin gives
  (unlike `lanes.input` it does not refuse an owner's label or id), so this guards plugins that
  keep to the rules.
- `model_other_harness` only once the session has a native session (`session.bound` in its index):
  before that there is no context to lose. Also for another instance **of the same kind** that has
  no native session of this host session yet (it would start the conversation anew;
  `detail.kind` equals `detail.sessionKind`, `detail.harness` names it); one that has a native
  session resumes it and needs no `newContext`. `KernelContext.runConfig.set` without `newContext` keeps
  taking another kind, as it always did (additive: existing module callers do not break); the
  frame and `change` default to `false`. `applies` on a change of instance (any kind) is
  `next_turn_reopen` when that instance has a native session of this host session already (it
  resumes that one), else `next_turn_new_context`.
- Plan mode on a harness without it is `unsupported` on the frame and `change`; `runConfig.set`
  still stores it (the harness ignores it), as before.
- `SessionConfig.model` is the name chosen, else the agent's run's model id (no `modelSource`),
  else null; `modelId` is the id the next turn passes (not what the harness last reported:
  `placement.modelId` says that). `presets` are `KernelPreset`s (`harness`, `kind` too).
- Chat: no **Start fresh with it** button (a command's reply is text only): the reply says
  `/model <name> --new`. A bare listed name now resolves as listed (a preset of another kind needs
  `--new`); a bare unlisted one is an id, said in the reply. `/preset`, `/model preset:`,
  `/model instance:` across kinds switch as before (their reply already says the contexts are not
  shared); `/model default` clears only the model id (a preset set here stays), as before, while
  the frame's `model: null` clears the chosen name, preset and id.
- A change that changes nothing (the stored overrides equal) writes nothing: no flag, no
  `config.changed`; it answers `applies: "next_turn"`. persona-runtime sets the mode on every
  message: without this every message wrote one more durable event. persona-runtime also catches
  a refusal (`effort_unknown`, `unsupported`): it drops the effort and sets the rest, the message
  goes on (before, an unknown effort was dropped by the harness; now the check refuses it).
- The checks use the caps of the instance the next turn runs on: the session's own when bound to
  it, else that instance's latest probe by any lane (`capsKnown`); while it was never probed nothing
  is checked and `caps` is `{}` (not guessed).
- `lenient` (a bare unlisted name taken as a model id) is the owner's only: a caller that is not the
  owner never gets a free `id:` through it, whatever its grant.
- `control set_model` / `set_effort` on an unknown session answer `not_found` and write nothing (as
  the frame). A key whose log has only `config.changed` does not count as existing for
  `session.create`'s `session_exists` (like `topic.changed`). `aio model` on a session that has not
  run yet is `not_found` too (the frame's rule); the chat's `/model` works before the first message.
- `config.changed.by` is the principal id; `module:<id>` when a module calls `runConfig.set`
  without an `origin`. `session.create` writes one with `session.placed` when a model or effort was
  chosen (none otherwise). It is not folded into the session index: placement reads `run:<key>`
  (§1.2.2's rule), and `config.changed` never places a session (excluded like `topic.changed`).
- `control set_model` / `set_effort`: `arg` absent or empty clears; the answer is `SessionConfig`
  with `applies` (was `unsupported`); no lane is opened for them.
- CLI exit codes for `aio model` / `aio effort`: 65 for a refused value and for `unsupported`,
  `not_found`, `model_other_harness`, `effort_unknown`; 77 for `forbidden` / `unauthorized`; 69 no
  daemon or one without `session.config`.

## 4. Earlier sessions: listing and opening (`sessions.past`)

### 4.1 Today

- `sessions` lists every session the log knows, with no time, title, agent or place, and no filter or
  paging (`gateway.ts:5490-5512`). Topics have titles and times (`topic.ts:20-32`), `aio` has no
  list of them across conversations.
- Native sessions are on each machine in the harness's own files: Claude Code
  `<config dir>/projects/<slug(cwd)>/<id>.jsonl` (slug rule `packages/executor/src/observe/discover.ts:226-227`,
  config dirs `:229-245`, lookup by id `:348-360`); Codex `<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl`
  with a `session_meta` line (`id`, `cwd`, `timestamp`, `originator`) and `session_index.jsonl`
  (`id`, `thread_name`, `updated_at`) (observe-only §1, `README.md:155`). The executor reads these
  for observing only; its observed list is live processes only and has no titles (OV-8).
- A driven `open` may already resume any native id of that harness on the machine (host-executor §4.7,
  `exec-wire.ts:536-541`). Observe-only §10.5 (refuse while a terminal process holds it,
  `held_by_terminal`, OV-7) and §10.8 (check the transcript first, `resume_missing`) are **design
  only**: no code refuses either today. Local driven resumes run in the daemon, not through the local
  observe child, so they would get no check even then.
- Nothing stops two host sessions from being bound to the same native id: a resume from another
  create, `session.prepare`, a callout or a redispatch would drive it twice.
- Importing a transcript's last turns into a host session exists for observed sessions (observe-only
  §4.2); the Claude parser is built (`parse-claude.ts`), Codex's is observe-only increment 3.

### 4.2 Change

**Listing** (client frame, feature `sessions.past`; readers as at the top):

```jsonc
{ "v": 1, "type": "sessions.past", "id": "p1",
  "machine": "box-a", "cwd": "~/src/app", "under": false,     // directory filter; under: include subdirectories
  "agent": "coder", "kind": "claude-code",                     // optional filters
  "before": "c_…", "limit": 30 }                               // limit ≤ 100; before: the last answer's cursor
// →
{ "sessions": [
    { "hosted": { "sessionKey": "s:coder:k3q…", "agent": "coder", "state": "idle" },
      "machine": "box-a", "cwd": "~/src/app", "kind": "claude-code", "nativeId": "5b1e…",
      "title": "Fix the README", "titleSource": "topic", "createdAt": 1764800000000, "lastAt": 1764830000000 },
    { "native": { "live": { "ref": "d_k3q…", "pane": { "mux": "herdr", "server": "default", "id": "w1:p1" } } },
      "machine": "box-a", "cwd": "~/src/app", "kind": "claude-code", "nativeId": "9c2a…",
      "title": "Refactor the parser", "titleSource": "native", "createdAt": …, "lastAt": …, "bytes": 812345 } ],
  "next": "c_…",                                  // absent: no more
  "partial": [ { "machine": "box-b", "reason": "away" } ] }
```

- **Two sources, merged by `lastAt` descending, deduplicated by machine-qualified native id** (a
  native session a hosted session is bound to is listed once, as hosted, with its `nativeId`):
  1. **hosted**: the session index (§1.2.2), filtered by machine, cwd, agent, kind;
  2. **native**: the harness adapters of that machine list their own sessions, through new optional
     adapter methods (the adapter knows its config dir or home):

     ```ts
     pastSessions?(q: { cwd?: string; under?: boolean; before?: { lastAt: number; id: string }; limit: number }):
       Promise<{ sessions: NativePast[]; next?: { lastAt: number; id: string } }>;
     readPast?(nativeId: string, q: { before?: number; limit: number }):          // before: a turn index
       Promise<{ turns: ForeignTurn[]; first: number; more: boolean }>;          // oldest-first; more: older turns exist
     ```

     on `local` by the daemon's in-process instances; on another machine by the executor, for the
     query ops `past.list` and `past.read` (§2.3's `q`/`qr`, feature `past`), over its driven
     instances' kinds. `readPast` uses the observe parsers (observe-only §4.2).
- **What a native entry reads.** Claude Code: the project folder of the cwd (and its realpath; the
  slug is lossy, so each file's own `cwd` field is checked) or every project folder without a cwd;
  files are `stat`ed and sorted by mtime; only the page's files are opened: at most 64 KiB from the start
  (created time, cwd, the first user line) and 64 KiB from the end (the harness's own title line when
  it writes one). Side chains and subagent transcripts are skipped. Codex: `session_index.jsonl` for
  names and times, the rollout's first line for `cwd` and `originator`. Without a cwd filter the
  scan is bounded (the newest 2000 files by mtime).
- **Titles**: the harness's own title when it wrote one (`titleSource: "native"`), else the first
  line of the first user message, 80 characters (`"first_message"`); hosted: the topic's or session's
  title (`"topic"` / `"session"`), else the first input's first line. Titles are content: this amends
  **OV-8** (decided by the owner 2026-12-05, §9): the pushed `observed` list still carries no titles; a
  title, or a page of a transcript, crosses the link only in a `qr` answer to a `past.list` or
  `past.read` the host sent for an owner, host or console reader (or a display plugin's request the
  owner's identity covers: the caller must already be allowed native sessions by `sessions.past`'s
  own rule), and is never written to the host's log, index or journal for a session that is not
  hosted.
- `live`: the entry's native id is held by a terminal process the machine observes (its `ref` and
  pane, `ObservePane` shape), so a display can offer Follow instead of Resume.
- `agent` filter: the agent's hosted sessions, plus native sessions of its harness kind in its cwd on
  its machine (the sessions it could resume); `kind` filters both.
- The cursor is opaque (`c_` + base64url of `{ lastAt, id }` per source); a page asks each source with
  it; an away machine's native part is left out and named in `partial`, never guessed.

**Opening** (client frame, feature `sessions.past`, honours `opId`):

```jsonc
{ "v": 1, "type": "sessions.open", "id": "o1", "opId": "…",
  "machine": "box-a", "nativeId": "9c2a…", "kind": "claude-code",   // or "sessionKey": "s:coder:k3q…" (hosted)
  "mode": "resume",                                                 // resume | view
  "agent": "coder", "history": 20 }                                 // turns to import; "all" up to 16 MiB
// → { "sessionKey": "s:coder:9c2a…", "placement": { … }, "mode": "resume", "imported": { "turns": 20, "more": true } }
```

- **Hosted** (`sessionKey`): nothing is created; the answer is its `SessionInfo`; its lane reopens on
  the next input as today. `mode: "resume"` on a hosted view session (below) turns it into a driven
  one in the same host session (closes the view binding, opens a driven one with `resume`), after the
  same checks as a native resume (`native_in_use`, the held check) and with a `session.placed` event.
- **Native already bound.** A native id that `session_index` has under another key
  (`(machine_id, kind, native_id)`) is never opened twice: `resume` is refused `native_in_use` with
  `detail.sessionKey` (#PL-7); `view` answers that key's `SessionInfo` with `mode: "hosted"`.
- **Native, `resume`**: a `session.create` with `SessionLaunch.resume = <machineId>/<nativeId>` and the
  entry's machine, cwd and kind (the same steps, including `native_in_use` inside the transaction);
  the driven `open` resumes it (host-executor §4.7). The executor also refuses `open { resume: X }`
  while another of its live bindings holds X (`native_in_use`), for opens that reach it some other way.
  Before opening, the last `history` turns are imported into the new session's log as `foreign`
  turns (the observe parsers, observe-only §4.2), so the chat view shows what came before.
- **Paging past the import.** `session.history` (client-session-api §3) on a resumed or view session
  pages the imported turns, and before the first imported one falls through to the transcript
  (`readPast` locally, `past.read` on the executor): those older pages are read on demand,
  read-only, never written to the log, and served to the same readers as §4's listing (owner, host,
  console). So the whole conversation is reachable without importing it, and no turn lands out of
  seq order.
- **Held by a terminal** (needs observe-only §10.5 and §10.8). Before a native resume the machine
  checks that no terminal process holds the native id:
  - another machine: the executor's own §10.5 check at `open` (`held_by_terminal`, with the
    `live.ref`: Follow it, or `aio observe takeover`) and §10.8 (`resume_missing`, the transcript is
    gone);
  - `local`: the daemon asks the local observe child (`q` op `held.check { kind, cwd, nativeId }`), or
    uses its last observed list when fresh; the transcript check is the daemon's own;
  - **fail closed**: a live process of that kind in that cwd whose native id is unknown refuses
    `held_unknown` ("a claude-code process in ~/src/app may hold it; close it or Follow it"); with no
    observe on that machine (no local observe child, or an executor without `past`), a native session
    that is not hosted is refused `held_unknown` ("enable observing on this machine to resume
    sessions started elsewhere"). A resume never goes ahead blindly.
- **Instructions.** Resuming a hand-started native session drives it as the chosen agent: that
  agent's instructions, tools and policy apply to that conversation from the next turn on (the
  answer and `aio open` say so in one line).
- **Native, `view`**: a read-only host session (`caps.readOnly`, `input: "none"`) on the observe
  instance with the same import, no harness process started; the observe instance accepts `open`
  with `resume` and `view: true` for a native id no process holds (today it requires a live one,
  `observe_gone`). Later `resume` continues it in the same host session.
- Codex native sessions: listed from the first step; imported once the Codex parser exists
  (observe-only increment 3); until then `resume` opens with `imported: { "turns": 0, "reason": "no parser" }`
  and `readPast` answers no turns.
- The default `agent` is the one whose harness kind matches on that machine (the configured default
  agent if it matches, else refused `no_agent` naming the kinds that would): agents-io never invents
  an agent's instructions or tools.

### 4.3 CLI and chat

```text
$ aio sessions --past --on box-a --cwd ~/src/app
  #  when           agent  kind         title                    state
  1  today 10:02    coder  claude-code  Fix the README           idle (hosted)
  2  yesterday      –      claude-code  Refactor the parser      live in herdr w1:p1
  3  12-01 16:40    –      codex        Add retries              –
  (more: aio sessions --past … --before c_…)
$ aio open 3                  # resume into a host session, then attach
$ aio open 2 --view           # read only
```

- `aio sessions --past [--on <m>] [--cwd <d> [--under]] [--agent <a>] [--kind <k>] [--limit n]
  [--before <cursor>] [--json]`; numbers resolve against the listing the terminal was last shown, as
  `aio observe` does (observe-only §8.1: a changed entry is refused, a native id always works).
- `aio open <n | machine/nativeId | session key> [--view] [--history <turns|all>] [--agent <a>]
  [--detach]`: opens and attaches (`aio attach --history` with the imported turns; scrolling back
  further pages through `readPast`).
- Chat (owner-commands module, so no `KERNEL_COMMANDS` change): `/past [--on <m>] [--cwd <d>]` for an
  owner in a one-to-one chat only (titles of other conversations; as `/history all`,
  client-session-api §3.3), one line each with **Resume here** (a new topic of this chat whose session
  resumes it; the topic keeps the placement) and **View** (follow read only, as observe-only §8.2's
  Follow) buttons; an "Earlier" button pages by cursor. Elsewhere `/past` answers with one line saying
  where it works.

### 4.4 Tests

- Listing: hosted only (no executor); native only on a fixture config dir (Claude projects with a slug
  collision, a side chain, a title line, no title; Codex index and rollouts); dedup of a hosted
  session's native id; `under`; cursor paging across both sources equals one big page; an away machine
  in `partial`; the file reads bounded (spy: at most 128 KiB per listed file, none for unlisted).
- OV-8 as amended: no title in `observed`; titles and pages only in `qr` to `past.list` / `past.read`;
  nothing written to the log for a native entry that is not opened, nor for a `readPast` page.
- Opening: `resume` imports N turns then resumes (fake executor records `resume`); `held_by_terminal`;
  `resume_missing`; `held_unknown` for an unknown live process and without observe; local resume asks
  `held.check`; `native_in_use` from `sessions.open`, from `session.prepare` with `SessionLaunch.resume`,
  from a view turned into a resume, and from the executor for a second `open { resume }`; `view` of a
  bound native id answers the hosted key; `view` starts no harness process and refuses input
  `read_only`; view → resume in the same session key; `opId` replay opens once.
- Paging: `session.history` before the first imported turn returns `readPast` pages back to turn 0,
  read-only, with no log append (spy).
- `/past` refused in a group; buttons on `FakeChannel` create a topic with the launch.

### 4.5 Increments

1. `sessions.past` over the session index (hosted) and the local adapters' `pastSessions` (Claude Code,
   Codex), `KernelContext.sessions.past`, `aio sessions --past`, `/past` (list only).
2. `past.list` over the executor link; `live` from the observed lists; the OV-8 amendment.
3. `sessions.open` resume (with `SessionLaunch.resume`) and view, after observe-only §10.5 and §10.8:
   `native_in_use` (#PL-7) in the create transaction and in the executor, the held check (executor
   §10.5, `held.check` on the local observe child, `held_unknown` fail-closed), the import, `readPast`
   / `past.read` and `session.history` falling through to the transcript, `KernelContext.sessions.open`,
   `aio open`, the chat buttons; Codex import after observe-only increment 3.

**As built (step 1, 2026-12-05).** As above (docs/HOSTS.md §4.23; INVARIANTS PL-10, PL-6), with
these differences and the choices the design left open:

- **Feature `sessions.past`**, the frame `{ machine?, cwd?, under?, agent?, kind?, before?, limit? }`
  (`limit` 1-100, default 30), answer `SessionsPastAnswer` (`sessions`, `next?`, `partial?`).
  `native` is `{}` (its `live` comes with step 2).
- **The cursor** is one position, not one per source: the listing has one order for every source
  (`lastAt` descending, then an id ascending: `h:<session key>` for a hosted entry,
  `n:<kind>:<native id>` for a native one), and `next` is the last entry's position (`c_` +
  base64url of `{ t, i }`). Each source is asked from it (a harness adapter gets its own native id
  when the cursor is one of its kind's, else "all" or "none" at that `lastAt`), so pages together
  are the one big page. An entry whose `lastAt` changes between two pages moves to an earlier page.
  A source is done only when it says so: one that gives nothing (all it looked at filtered out:
  hosted rows of another agent or holder, native sessions a hosted one was bound to) is asked
  again from where it stopped, so a filtered run never cuts the listing short (each source moves
  on with every fill; a guard fails one that gives nothing 10 000 times in a row).
- **The seam** is `HarnessAdapter.pastSessions(q: PastQuery): Promise<{ sessions: NativePast[]; next?: PastCursor }>`
  (`PastQuery { cwd?, under?, before?, limit }`, `cwd` absolute on that machine; `NativePast
  { nativeId, kind, cwd?, title?, titleSource?, createdAt?, lastAt, bytes? }`, `cwd` as the file
  says, shortened by the host). `readPast` is not added (step 3). Claude Code's and Codex's adapters
  implement it from their instance's config dir (`configDir`, else the instance env's or the
  process's `CLAUDE_CONFIG_DIR`, else `~/.claude`) and home (`codexHome`, `CODEX_HOME`,
  `~/.codex`). The host asks every in-process instance that has it (not `remote`, not one whose
  adapter places its sessions elsewhere, not a bridge); two instances on one directory list each
  session once.
- **What a native entry reads.** Claude Code: the cwd's project folder and its realpath's (with
  `under`, every folder whose name starts with the slug and `-`), each file's own `cwd` checked;
  only the top level of a project folder (a session's own folder holds its subagents); `agent-*`
  files and a file whose first message line is a side chain are skipped, and so is one in which
  nothing was said (only summary or snapshot lines). Title: `custom-title` (a rename) over
  `ai-title` over `summary`, else the first line a person typed (command records, meta lines,
  instruction files, interruptions and compaction summaries passed over). Codex: rollouts under
  `sessions/` (not `archived_sessions/`), a `session_meta` whose `source` is a subagent's skipped;
  a `session_meta` line longer than the 64 KiB read still gives its `cwd` and time (its leading
  fields); the title is the index's latest `thread_name`, else the first `user_message` event or
  user `input_text` that is not the instructions or the environment context; a `session_meta`
  line cut by the read is checked for a subagent `source` as far as it goes. Files past the page
  are not opened; with a directory filter Codex reads each candidate's first 4 KiB to know its
  directory (there is no folder per directory), remembered by path, size and mtime (20 000 at
  most), and the rest of the 64 KiB only for a listed one. Both read nothing else. A file that
  cannot be read (removed by the harness's cleanup meanwhile, not readable) is passed over; a
  `failed` partial's message shows this machine's home as `~`. Each adapter yields to the event
  loop every 64 files, and remembers for a minute where a page stopped (its sorted candidates by
  the `next` it gave) so the next fill or page goes on without walking the folders again.
- **Hosted entries** are the session index's rows, newest first by a new `last_at` column. The
  index gains `agent`, `machine`, `kind`, `title` (from `session.placed`), `first_line` (the first
  input that asked for a turn, not one kept as context), `created_at` and `last_at` (the first and
  latest durable event); a table from before them gets them added at open and filled by one read
  of each log (a trimmed log from what is left); `listed_seq` says how far they are folded, so a
  row an older daemon moved on after a rollback is caught up at the next open. The entry's place is `SessionInfo.placement`'s
  (a closed local session's directory is where a lane would open now, PL-1), else what
  `session.placed` said. Its title follows SI-2, including any explicit rename. The agent is the lane's or pin's,
  else `session.placed.agent`, else the one its key leads to. Task runs (`run:…`) and keys with
  only topic bookkeeping (never placed) are not listed.
- **Deduplication**: every native id a session was ever bound to (a new `bound_json` column,
  appended to and never replaced: Claude Code may bind a session to a new native id mid-way), with
  `natives_json` and the observed one, bare, or with an executor's `<machine id>/` prefix taken off
  when that session was placed on `local` (`session.placed`'s machine, else its placement), is
  left out of the native part (step 2: with the prefix taken off, on every machine).
- **A hosted entry's filters**: `cwd` and `kind` match the place it is listed with (where it would
  open now) or what `session.placed` said (where it ran): its native session is left out as
  hosted, so it is found by either directory after an agent's directory changes.
- **Other machines** (step 1): their hosted sessions are listed; their own sessions are
  `partial: [{ machine, reason: "not_yet", message }]`, one per other approved machine when no
  `machine` is given, the named one when it is, the agent's when `agent` is given. `failed` (with
  the instance and the error) when a local harness's files cannot be read.
- **Who may**: owner principals and host connections get everything; a backend key `forbidden`.
  §4 is silent for other callers; built: a principal that is not an owner (a display's plugin
  calling `KernelContext.sessions.past` as its own `external:<name>`) gets only the hosted
  sessions it holds (`sessionHolder`, §3.5's rule: every turn its own, and it created the session
  or had one), and `partial: [{ machine: "local", reason: "not_allowed" }]`; an origin without a
  principal is `forbidden`. That check reads each candidate's log back from its head, until a page
  is full. `KernelContext.sessions.past` takes the `origin` from its caller, as
  `KernelContext.sessions.create` does: a plugin is trusted code in the daemon's process, and the
  restriction holds for a plugin that calls with its own principal, not against one that claims
  an owner's or a host's origin.
- **Refusals**: `machine_unknown` (`detail.machines`), `no_agent` (`detail.agents`: interactive
  agents only), `invalid_frame` for a cursor this daemon did not give (`detail.before`), a
  directory that is not absolute after `~` (`detail.cwd`) and a `limit` out of range.
- **CLI**: `aio sessions --past …` prints a header and one line per entry (number, when, agent,
  kind, `machine:dir`, title, `idle (hosted <key>)` / `not hosted`), `partial` on stderr, and
  `(more: aio sessions --past … --before c_…)`; numbers are this page's only (no saved listing yet:
  `aio open` comes with step 3). Exit codes as `aio new`: 65, 69, 2.
- **Chat**: `/past [--on] [--cwd [--under]] [--agent] [--kind] [--before]` (owner-commands module),
  ten a page, `Earlier: /past … --before c_…` instead of an "Earlier" button (a command's reply is
  text only); no Resume or View buttons (step 3). An owner in a one-to-one (`dm`) conversation
  only; elsewhere, or for anyone else, one line saying where it works.

**As built (step 2, 2026-12-05).** Another machine's own sessions over the executor link, `live`,
and the OV-8 amendment as decided (docs/HOSTS.md §4.23 "另一台机器", §4.14; INVARIANTS PL-10, OV-8):

- **Executor feature `past`, query op `past.list`** (`EXEC_FEATURES.past`, `EXEC_QUERY_OPS`):
  `{ cwd?, under?, kind?, before?: { lastAt, id }, limit }` (`limit` 1-100, `EXEC_PAST_LIMITS`)
  answers `{ sessions: NativePast[], next?: { lastAt, id }, failed?: [{ harness, message }] }`. The
  executor asks each of its driven and pane-only instances' adapters (`pastSessions`, the same code
  step 1 runs on the host's machine: metadata and the title line only, the same byte bounds, the
  same 2000-file scan) and merges them itself, so one cursor pages every instance: its order is the
  host's (`lastAt` descending, then `<kind>:<native id>` ascending, which sorts as the host's
  `n:<kind>:<native id>`); each instance is asked from the cursor (its own native id when the
  cursor is of its kind, else all or none at that time, as `nativeBefore`), and a page holds what
  every instance said up to the earliest place one with more stopped at, which is then `next`. The
  native ids its bindings for this host hold are left out (`boundNatives`); `cwd` arrives as the
  caller wrote it (`~` is that machine's home; relative is `cwd_refused`), leaves with that home
  shortened, titles cut to 200 characters, a failed harness's message with the home as `~`; every
  field and the whole answer stay within `EXEC_PAST_LIMITS` (a `cwd` over 4096 characters left out,
  a native id over 256 not listed, a message cut to 1024, the answer's JSON within 512 KiB: a page
  ends early there, `next` after its last entry), far below a frame's limit, so a page of long
  directories cannot close the link; bad arguments are `invalid_args` (`detail.field`). Not journaled, not logged. An instance's adapter
  is built (not started) to ask it: listing needs no harness process, so an instance whose
  executable is missing still lists its files.
- **The host** asks one source per connected machine in scope (`pastRemoteSource`, merged by step
  1's `mergePast` in the one cursor): the listing's cursor becomes the machine's (`n:` cut off; a
  hosted cursor's time: `""`, every native session of that time comes after it); each answer is
  checked field by field, passed to the caller, never stored; an executor that gives a `next` not
  after where it was asked from is taken as done. The directory is the caller's as written, else
  (with `agent`) the agent's there, else that machine's default; `kind` the caller's, else the
  agent's there; with `agent` and neither known, that machine is `partial` `failed` (never all of
  it). A hosted session's native ids (an executor's `<machine id>/` prefix taken off) are left out
  on every machine (`hostedNatives`): a native id is a UUID, so it is not filed by machine, and a
  session that moved, or whose machine is not known any more, still has its old ids left out; a
  native session is listed once even when the executor's journal no longer has the binding. A
  remote source is asked at most 16 times in one call and not after 15 s from its start
  (`PAST_REMOTE_BUDGET`; each ask waits at most the 10 s query deadline), past which it is
  `failed`; sources with nothing buffered are filled side by side, so machines that do not answer
  cost one deadline, not one each. Not done: the cursor carries no machine, so the same
  `<kind>:<native id>` at the same time on two machines (one machine enrolled twice, or a shared
  home: the same file) is listed twice, or once when a page ends between the two.
- **`partial`**: `not_yet` when the machine's executor does not list `past` (an older `aio-exec`;
  the provider without `query` too), `away` when it is not connected (or the link dropped while
  asked, `machine_away`), `failed` for any other error and for each `failed` harness it reports;
  every machine once per reason and message. A caller that is not an owner or a host gets
  `not_allowed` for every machine in scope (also `local`), and no executor is asked (OV-8).
- **`live`**: `native.live { ref, pane? }` for an entry whose native id and kind a bound entry of
  its machine's `observed` list holds (the `machines` view, so `local` gets the local observe
  child's), not for an away machine. `aio sessions --past` and `/past` say `not hosted, live in
  herdr w1:p1` (or `live d_…` without a pane). Its `ref` is what `aio observe adopt|follow` takes.
- Not done here: `past.read` and opening (step 3). The executor lists only for the host that asks
  (its own bindings left out; another host's bindings on that machine are listed, as any session
  the asking host does not host).
- Rollback: revert the change; an older host never sends `past.list`, an older executor does not
  list `past` (the host says `not_yet`), and nothing was stored on either side.

## 5. Pane-hosted agents (`session.pane`)

**Ruling (owner, 2026-12-05).** Starting an agent in a herdr tab is agents-io's job, not a display's
node's. A `session.create` with a place (machine, directory, model) means: agents-io's executor on
that machine opens a **new** herdr tab, starts the harness's own terminal UI in it with the resolved
model and a native session id the executor chose, and reports the pane in the session's placement.
The pane's model comes from agents-io (§1.2, §2.3). A display's node starts only plain terminals (a
narrow `terminal.start` of its own); it never starts an agent, and agents-io never starts a plain
terminal. Without herdr on the machine the session runs headless, as today.

So a pane is the **default** for a create that names a machine where herdr answers (§5.3
"Default"); a caller opts out with `pane: false` (`--headless`), a machine's owner with
`pane.default: "headless"`. One timing choice: until pane input lands (§5.6 step 2) a pane-hosted
session is read only from clients while its terminal UI runs, which would make a create from the CLI
or a chat worse than headless is today. So the default takes effect with step 2; in steps 1a-1c a
pane is opt-in (`pane: true`, `--pane`). The owner may move it earlier (§9).

The boundary is observe-only's: understanding the conversation (the transcript, menus, state, the
steps of an input) is the executor's; the raw screen, the pane tree, the live terminal and a person's
typing are the display's node's. agents-io reads herdr directly (OV-9) and creates nothing but the
new tab: it never moves, resizes, splits, focuses or closes a tab or pane, its own included, and never
gives herdr a command to run for it (#PL-9; *amended with §5.7, built:* it closes only panes of tabs it
opened itself). Standalone: herdr plus agents-io on a machine is enough;
nothing here needs a display.

### 5.1 Today

- `aio tui` (Claude Code takeover) runs the TUI on a host session in the caller's own terminal:
  `--session-id <id>` for a new native session or `--resume <id>`, `--settings` (hooks), `--mcp-config`
  (the bridge), `--model` (`harness/claude-code/src/takeover.ts:83-102`, `:98`), parent-session
  markers unset (`:40-48`, `:100`); events from hooks (`tui.ts`); no interrupt, no model switch
  (`tui.ts:48-61`). Local sessions only (§9).
- Codex's TUI joins a thread on a shared app-server as one more client:
  `codex --remote unix://… resume <thread>` (`nativeClient`, `harness/codex/src/harness.ts:556-568`).
- The executor reads herdr itself, read only (`packages/executor/src/observe/herdr.ts`: `session
  list`, `agent list`, `pane list`, `pane process-info`). `native-dispatch` sends text with `agent
  prompt` or `pane run`, without a guard (`packages/native-dispatch/src/herdr.ts:62-78`). Observe-only
  increments 1a-1c are built (the Claude transcript parser, adopted sessions with their pane, the
  choiceless request on herdr `blocked`); its increment 4 (pane input) and 5 (cards, Esc) are design.
- herdr 0.9.3 (protocol 22): `tab.create { cwd, env, label, workspace_id, focus }` answers `.tab` and
  `.root_pane`; it takes no command: the root pane runs the person's shell, and `env` sets variables
  for that shell. `pane run <pane> <command>` (CLI only, over `pane.send_input { text, keys }`) sends
  a command line and Enter as one call and checks nothing about the pane. `agent.start { name, kind,
  pane_id, args }` runs a kind's **canonical** executable (arguments after `--`) and requires the
  pane's shell at its prompt, in the foreground, with no foreground command; it returns once herdr
  detects the agent ready. `pane process-info` gives `shell_pid`, `foreground_process_group_id` and
  `foreground_processes`. `agent.get` (`agent`, `agent_status`, `interactive_ready`, `launch_pending`,
  `terminal_id`); `PaneInfo.terminal_id`; `pane.read`, `pane.send_text` (literal), `pane.send_keys`
  (`esc`, `enter`, arrows); events `pane.exited`, `pane.closed`, `pane.moved` (socket only).
- herdr puts `HERDR_PANE_ID`, `HERDR_TAB_ID` and `HERDR_WORKSPACE_ID` into every pane's
  environment. A pane moved to another workspace gets a **new pane id** (`PaneMoveResult.previous_pane_id`).
- `pane.report_agent_session { pane_id, source, agent, agent_session_id, agent_session_path?,
  resume_argv?, … }`: `resume_argv` is a command herdr runs again after a herdr restart; reports carry
  lifecycle authority per source (`seq`, `release_agent`, `clear_agent_authority`). herdr's own
  Claude integration, when installed, reports the pane's `agent_session` itself.
- A herdr restart or update ends the panes' processes unless herdr's live handoff is on. An error or
  timeout from a write (`tab create`) does not prove that nothing was created.
- Nothing starts an agent in a pane from a create; `placement.pane` is only an observed session's.

### 5.2 Change: what a pane-hosted session is

An ordinary host session of the chosen agent (its key, log, queue, policy, waits, placement, §2.2)
whose executor binding is a **pane binding**: the harness's terminal UI runs in a herdr tab the
executor opened, and the binding is the observe machinery (observe-only §2.2) bound to the id the
executor chose and the process its launcher became, so nothing is guessed (OV-2). How it is driven:

| What | How | From |
|---|---|---|
| Events | the transcript parser (`parse-claude.ts`, observe-only §4.3); turns typed in the pane are `foreign` `o:` turns of the same session; a host input's turn is matched by its receipt (observe-only §5.3 step 6), takes the host's turn id and answers the sender's route | step 1a |
| Input | through herdr with the exact-box rule (observe-only §5.3): `pane read`, bracketed paste with `pane send-text`, Enter with `pane send-keys` only while the box holds exactly our text and no dialog shows, each step journaled before its bytes; never `agent prompt` (it submits without the check) | step 2 (observe-only increment 4) |
| Approvals, questions | an on-screen menu is a `request.opened` card (observe-only §6), answered key by key, each after a fresh read that matches its fingerprint (OV-5); herdr `blocked` without a readable menu, or a startup screen (step 6 below), is the choiceless request ("answer in its terminal") | step 3 (increment 5); the choiceless request from step 1a (built in observe-only 1c) |
| Stop | `interrupt` sends the harness's own interrupt key, `esc`, with `pane send-keys` after a screen read (observe-only §5.7); the turn ends by the transcript's own line | step 3 |
| Model | given at start (`--model`, the resolved settings, §2.3); `modelId` from the transcript's main-thread assistant lines; a `/model` typed in the pane (its command line in the transcript) becomes `config.changed { by: "terminal" }` (§1.2) | at start: step 1a; `/model`: step 1b |

**The command line is agents-io's** (HX-2: built on the executor from its own instance config and
the session's resolved name, never sent by the host). Claude Code:
`claude --session-id <uuid> [--model <id>] [--effort <e>] [--settings <file>] [--permission-mode <m>]
[--disallowedTools …] [--append-system-prompt <the agent's instructions>] [<first message>]`, or
`--resume <id>` to continue. The uuid is minted by the executor (v4) before the process starts, so
the transcript path and the registry `sessionId` are known in advance. The resolved arguments pass
the §2.3 allowlist (#PL-8); the posture flags are the ones the headless adapter derives from the same
`open` fields **(check each flag on the interactive CLI)**; a field the TUI cannot take is left out
and named in the session's `note`. No hooks, no bridge and no host MCP (MCP is refused over the
link, `EXEC_REFUSED_FIELDS`). The instructions go by file where the interactive CLI takes one
(`--append-system-prompt-file` **(check)**); the first message stays in argv, where `ps` and herdr
`pane process-info` show it to users of that machine: accepted, it is conversation content on the
machine that runs it, never a key or a setting (#PL-2 is about those).

**The environment is agents-io's too.** The launcher does not keep the pane shell's environment
(the person's rc files may set `ANTHROPIC_*`, `CLAUDE_CONFIG_DIR` or a proxy that would override the
resolved model or account). It `exec`s the harness with the environment the headless adapter would
get on that machine (the executor's base environment plus the resolved settings, §2.3), keeping from
the pane only `TERM`, `COLORTERM`, `LANG`, `LC_*` and `HERDR_*`, with the parent-session markers
unset as `takeover.ts` does.

Codex (step 4): with an instance on a shared app-server (unix transport), the executor starts the
thread itself (`thread/start` with cwd, model, effort: the id is known) and the tab runs
`nativeClient`'s `codex --remote … resume <thread>`. The binding is then the ordinary driven Codex
binding (events, `turn/start`, native approvals, `turn/interrupt`; `fidelity: "appserver"`), and the
terminal UI is one more client of the thread **(check which client gets a server request for a turn
started from the terminal UI; external-holder §10.1)**. A Codex instance without a shared app-server
answers `pane_unsupported`.

**Starting it** (on the executor, for an `open` with `pane`, §5.3):

1. **Check.** herdr answers on this machine (`session list --json`), the server exists (`pane.server`,
   default the default server), the instance's kind is in `pane.kinds`. Else `herdr_unavailable` or
   `pane_unsupported`, nothing created (§5.3 says when that refuses and when it falls back to headless).
2. **Tab.** Journal the step `tab` (fsync), then `herdr [--session <server>] tab create --cwd <the
   checked cwd> --label <label> --no-focus [--workspace <id>]`, with its own timeout (10 s) and outside
   the read-only scan client's 1 s / 2 s budget; journal `tab.done` with the tab, pane and terminal
   ids. An explicit label stays fixed, including a label identical to the agent's name. A new
   untitled standalone tab starts as `Untitled` (see below). The workspace is the
   one labelled `pane.workspace` when that is set and exists, else herdr's choice **(check which
   workspace `tab.create` without one picks when no client is attached)**. Never `--env`, `--machine`
   or `--remote`; never `--focus`. An error or a timeout from `tab create` may still have opened a
   tab: no retry, `pane_start_failed` (`detail.step: "tab"`, "a tab may have opened on box-a; close
   it if it is empty").
3. **Shell.** Poll `pane process-info <pane>` (every 250 ms, up to 10 s) until the shell (`shell_pid`)
   is the foreground process group with no other foreground process, as `agent.start` requires, so
   the line is not typed while an rc file or a prompt framework still reads input. Timeout:
   `pane_start_failed` (`detail.step: "tab"`, "the new tab's shell never reached its prompt").
4. **Launch.** Mint the uuid and a launch id (single use, good while the executor waits for the
   launcher, from its report to its `exec`: 10 s). Journal the step `launch` with the
   uuid, pane, terminal id and launch id (fsync); from that record on the uuid is in the bindings'
   exclusion set (observe-only §3.5), so the observe scan never offers the new process as a
   hand-started agent and an `open` resuming that uuid is refused `native_in_use` by the executor.
   Then `herdr pane run <pane> " exec <state>/aio-launch <launchId>"` (the leading space
   keeps it out of a shell's history where `ignorespace` is on; `exec` replaces the shell, so the tab
   ends when the agent ends and no plain shell is left behind). The launcher connects to the
   executor's local socket (0600, in its state dir), presents the id, reports its pid, start time,
   parent pid and `HERDR_PANE_ID`, receives the argv, the environment and the unset list, changes to
   the cwd and `exec`s the harness (`exec` keeps the pid). So the pane's process is the harness, a
   model's keys are only in its environment, and herdr, the shell line and the launcher's argv carry
   only the id (#PL-2). A second use of the id is refused: a repeated line never starts a second
   agent. If the launcher fails before its `exec` (socket gone, id expired or used), it prints the
   reason in the tab and waits for Enter; the open ends `pane_start_failed` (`detail.step: "launch"`).
   `agent.start` is not used: it runs only the kind's canonical executable (not the instance's) and
   could take settings only through herdr.
5. **Bind.** The executor accepts the launcher's report only when `HERDR_PANE_ID` is the root pane of
   step 2 and the pid is that pane's `shell_pid` (the shell `exec`'d into the launcher). The binding is
   then bound by explicit id before the harness starts: the transcript path from the uuid and cwd,
   pane `{ mux: "herdr", server, id }`, owner key `pid:<pid>:<start>`, terminal id. herdr's agent
   detection is not needed for this (the instance's own executable may be one herdr does not know).
6. **Ready.** Poll (every 250 ms, up to `pane.startTimeoutMs`, 30 s) until the Claude registry file
   for that pid has `sessionId == uuid`. herdr's `agent get` status is a hint only. The interactive
   UI can stop at a **startup screen** that the headless `-p` path never shows (folder trust, the
   bypass-permissions warning, a sign-in, first-run screens): when herdr reports `blocked`, or the pid
   is alive at the timeout without its registry file, the binding stays `starting`, the choiceless
   request opens ("answer it in its terminal, herdr w1:p3"), the open answers `paneStart.state:
   "waiting"`, and nothing is launched again while that pid lives; once the person answers, the same
   binding becomes ready on the same uuid. Only a process gone before it was ready is
   `pane_start_failed` (`detail.step: "exited"`). The pane's `agent_session`, when herdr's own
   integration reports one, is a cross-check (a different id: a notice; the binding keeps its id).
   agents-io does **not** report to herdr (`report-agent-session`): a second source could take the
   pane's lifecycle authority from herdr's own integration, whose `blocked` the choiceless request
   relies on, and a report could carry a `resume_argv` (below). If reporting is ever added, it carries
   no `resume_argv` and is sent again after a `/clear`.
7. **Answer** `open` with `hosting: "pane"`, `pane`, `nativeId`, `cwd` and `paneStart`. A failure after
   step 2 is `pane_start_failed` with `detail.step` (`tab` | `launch` | `exited`) and, when a tab
   exists, `detail.pane`; the tab is left as it is (its output says why) and the message says "the
   tab herdr w1:p3 stays open; close it when you have read it".

**The first message** goes as the terminal UI's initial prompt (the positional `<first message>`
above, rendered as observe-only §5.3 step 1, ≤ 16 KiB, handed to the launcher over the socket, never
through herdr) **(check that an initial prompt is written as a typed user line)**. So in step 1a a
create with a message works before pane input exists; its receipt maps the native turn to the host
turn. The host asks for it with `pane.start: "turn"`: the executor opens the tab at `open` and starts
the terminal UI at the first `startTurn`, with that turn's input.

**Identity and restarts.** The pane is not the identity: a pane moved to another workspace gets a new
id. A pane binding is keyed by its native id, owner key `pid:<pid>:<start>` and herdr `terminal_id`
(journaled at `tab.done`); each scan looks up the pane's current id by terminal id, else by pid
**(check that a move keeps `terminal_id`)**, and a move writes `session.placed` with the new pane,
as observe-only §3.4's "pane moved" row does. The terminal UI is herdr's child, not the executor's: it
outlives an executor or a daemon restart. A bound pane binding reopens from its cursor like an
observed one (observe-only §4.6), found again by native id and owner key; the lane reopens on it. From
the journal: `tab` without `tab.done` never opens a second tab (`pane_start_failed`, `detail.step:
"tab"`, "a tab may have opened; close it if it is empty"); `launch` without a bound binding: the
executor looks for the launcher's pid in that pane (by terminal id) and the uuid's registry file for
one more start timeout, then runs the held check below, then answers `pane_start_failed`.

**herdr restarts, and resumes by other hands.** A herdr restart or update ends the pane's process
unless herdr's live handoff is on: the binding ends as on an exit (below). agents-io never gives
herdr a `resume_argv`, but an installed herdr Claude integration may have reported one, and herdr may
then restore the pane with `claude --resume <id>`, outside the launcher and without the resolved
environment (so possibly on another model or account); a person may run the same by hand. So
**before any new tab** (a start after an exit, an `open` that resumes the id) the executor runs the
held check on the native id (observe-only §10.5). When a live process holds it, the executor binds to
that process instead of starting a second one (observe-only §3.4 "Resume in another process"
re-binds such a process on its own when the session has no live binding). A process agents-io did not
launch makes the session's `hosting` `terminal` while it runs, with one notice "running in herdr
w2:p1 without agents-io's settings (model, environment)"; after it exits, the next input starts a
pane-hosted run again.

**When the terminal UI exits** (the person typed `/exit`, closed the tab, herdr restarted, or it
crashed): the transcript is drained and an open turn ends as observe-only §3.4 says; the binding
closes ("the agent in herdr w1:p3 exited"); a `session.placed` with `pane: null` follows; the tab ends
with it (its shell `exec`'d into the agent). The host session stays (this is the agent's session, not
an observed child): `hosting` stays `pane` (how it next starts), `caps.readOnly` is false (the next
input starts it), and no `session_ended` is written, so a wait on a turn ends with that turn and a
wait for the session to finish is not ended by the exit. One notice: "your next message starts it
again in a new tab". The next input runs the held check, then starts it with `--resume <its id>`
(the session's own conversation: a `/clear` or `/resume` in the tab ended this session instead, see
below) and that input as the prompt, in a **new** tab (steps 1-7).

**What the person does in the pane.** It is their terminal too; nothing they do is refused:

- typing a message: a `foreign` `o:` turn of the same session, shown in every client like any turn;
- typing while a host input waits (step 2): the exact-box rule refuses the paste (`agent_blocked`,
  "someone is typing in the terminal"); the lane ends that turn `not_started` and keeps the input
  queued, held until the agent is free (its next `session.state idle`, or the end of the turn the
  person typed), however long that takes, until it is delivered or withdrawn (HOSTS §4.50,
  INVARIANTS IN-10);
- answering a menu in the pane: its card resolves `by: harness`, and every client's card closes;
- `esc`: the running turn ends `interrupted` from the transcript, whoever started it;
- `/model`: Claude records the command in the transcript (a `<command-name>/model</command-name>`
  line, then its output) **(check the exact lines)**; on that line, and only on it, the session writes
  `config.changed { model: "id:<id>", modelSource: "id", by: "terminal" }` (§1.2). `modelId` follows
  main-thread assistant lines only (`isSidechain` false), so a fallback model, a subagent's lines or
  a plan mode's model never count as a switch;
- `/clear`, or `/resume` of another conversation in the same process: one rule with a terminal the
  host follows (decision 68; `observe/conversation.ts` decides for both). Once the process proves
  another conversation (its registry, its session hook, herdr's report: `proveProcess` says the id it
  holds now), the session reads what the old transcript holds, ends an open turn `interrupted
  conversation_cleared` and a pending typed input `conversation_cleared`, and ends; the host writes
  `session_ended` naming the pane's new conversation's session key. The binding forgets the tab
  (`tab.gone` with `left`): the process and its tab are the new conversation's, so an archive or
  close of the old session ends nothing, and the old session's next message starts it again with
  `--resume` in one new tab (step 1c, after the PL-7 held check). The observe list shows the process
  under its new id like any terminal (it is hidden only while it holds the launched id, or none
  yet), so the new conversation is followed when adopted, typed into through its pane;
- exiting or closing the tab: as above.

agents-io sends bytes into the pane only for a host-dispatched input, a card answer or an interrupt,
each after a fresh screen read (OV-4, OV-5, OV-10), and the one launch line of step 4 into the tab it
just opened; it never mirrors the screen or passes keystrokes.

**Who may.** Create with a pane: as `session.create` (§2.2); host connections need
`sessionParams.panes: true` (else a host's create is headless, and `pane: "required"` is refused
`launch_not_allowed`). Input to the session and answers to its cards: owners (`Policy.control`), as
for observed sessions (`terminal_owner_only`, observe-only §5.5): it types into a terminal on
someone's screen (§9).

#### Automatic titles and owned tab labels

New standalone user sessions opt in through `session.placed.autoTitle`. An existing conversation
never opts in by matching an agent name or tab string. Topic and channel naming, supplied worker
titles, roles and hand-opened terminal sessions keep their existing paths. The index folds the
first useful heading from a direct human input. It waits for a queued draft to be used, taking
edits and cancellations into account. A setup message, command, transcript echo, progress indicator
or likely credential cannot supply the heading. No model, history query or periodic job is needed.

The gateway passes the registered harness modules to the index (`IndexSources.harnesses`).
`automaticTitleFor(modules)` takes a snapshot of the declared display names, programs in
`defaults.skillDirs` and any extra `defaults.titleAliases`. The executor uses the same filter with
its pane harnesses. Embedders rebuilding an index should supply the same modules used for live
events. An empty registry applies only the general title checks. Explicit names bypass automatic
selection and still go through the tab label safety checks.

The first verified name from the bound harness can replace this fallback once. Claude Code supplies
`ai-title` or `custom-title` for that same native id in the existing tail. Codex uses a single read
of at most 64 KiB from the matching rollout home's thread index at turn settlement. Without such
evidence the fallback remains. A person can override either and clear back to the automatic name.
These names use the existing `title` and `titleSource` fields. A session's role and the agent's
own name stay separate.

For an unlabeled new tab the executor journals a random `labelId` in `tab.done` and declares it on
the live `session.bound`. A verified `session.ready.nativeTitle` is tied to that identity, generation
and native id. On an older executor the host supplies a fixed neutral label. Only an executor that
advertises `pane.label` receives a one-way label hint, with the title event sequence and a maximum
of 40 UTF-16 units. A disconnect never queues an operation. The next live declaration can carry the
current title again. Listing, opening history and reading session info perform no label writes.

The executor serializes a write with other tab operations on that server. It checks the live link,
binding, launch, server identity when available, native conversation, process start, root shell pid,
terminal, pane and tab. A split, move or custom label relinquishes ownership. A fresh `tab list`
must show exactly the previous journaled label before `tab rename`. A successful change records
both label and sequence in `tab.label`. Duplicate and superseded changes do no work. A timed-out
rename relinquishes ownership. Other clients can still race the last read and the write because
the two herdr CLI operations are separate.

### 5.3 Wire, config and seams (additive)

**Client** (feature `session.pane` in `client.features`):

- `session.create.pane?: boolean | "required"` and `SessionLaunch.pane?` (§2.2). `true`: in a new
  herdr tab when that machine can host one, else headless with `"paneSkipped": { "reason":
  "not_running", "message": "herdr is not running on box-a" }` in the answer; `"required"`: in a new
  herdr tab or refused (the codes below); `false`: headless.
- **Default** (`pane` absent): for a create that names a `machine`, from a client that declared
  `session.pane` (the CLI and the chat paths do), the machine's `pane.default`: `pane` acts as `true`,
  `headless` as `false`. `pane.default` is `pane` from §5.6 step 2 on (the ruling); in steps 1a-1c it
  is `headless` unless the machine's owner set it. A client that did not declare `session.pane`, a
  create without `machine`, and a `KernelContext` call without `pane` get headless and an answer
  without the new fields (N0: such a client is never given a read-only session or fields it did not
  declare). A default never fails a create. *Amended in step 1b:* a client declares it per create
  (`session.create.declares: ["session.pane"]`), and a `KernelContext.sessions.create` call that
  declares it takes the machine's default too (a plugin that reads the answer); one that does not
  stays headless as above.
- The answer gains `hosting` and, when a pane was asked for or defaulted, `paneStart { state:
  "started" | "waiting" | "pending" | "failed", error? }` or `paneSkipped`; the pane itself is
  `placement.pane`. `waiting`: started, at a startup screen the person answers in the tab (§5.2
  step 6; the choiceless request is open). `pending`: an unchecked create (machine away with
  `whenAway: "queue"`, or an executor without `query`): the tab opens when the first input starts it.
  `failed`: `error` is the `pane_start_failed` error; the session is kept.
- `placement.hosting` and `placement.pane` (§1.2); `machines[].pane`
  `{ mux: "herdr", state: "ready" | "not_running" | "not_installed" | "off", servers, default, kinds }`
  (§1.2.3), absent for a machine whose executor does not list `pane`.
- `SessionCaps` of a pane-hosted session derive from its `session.bound.observe` (`input`, `answers`,
  `interrupt` per step) and `modelSwitch: "none"` (§3.2). `readOnly` is true in steps 1a-1c while the
  terminal UI runs (typed input is refused `read_only: "type in herdr w1:p3; input from here comes
  next"`), and while it is `starting` at a startup screen ("answer the screen in herdr w1:p3 first");
  false while no terminal UI runs (the next input starts it, §5.2).
- `session.bound.observe` gains `origin?: "pane"` (agents-io started it in that pane; absent: started
  by hand). Lane admission and the caps derivation read `session.bound.observe` for any session whose
  binding declares it, not only the `observe` agent's (observe-only §11 "As built (1b)").
- Codes, with `detail` (§2.2): `herdr_unavailable` (`detail.reason`: `not_installed` | `not_running`
  | `off` | `server_unknown`; "herdr is not running on box-a; start it there, or drop --pane-required
  to run headless"), `pane_unsupported` (`detail.reason`: `kind`, with `detail.kind`, "codex on box-a
  has no shared app-server"; or `executor_too_old`, "box-a's aio-exec cannot open panes; update it"),
  `pane_start_failed` (`detail.step`, `detail.pane?`). `herdr_unavailable` and `pane_unsupported`
  refuse only `pane: "required"`; `true` and a default fall back to headless with `paneSkipped`
  carrying the same reason. `pane_start_failed` is `paneStart.error`, not a refusal of the create.
- `KernelContext.sessions.create` takes `pane` and answers the same.

**Executor link** (feature `pane` in `hello.exec.features`, `packages/executor/src/bindings.ts:360`):

- `open` gains a top-level `pane?: { server?: string; label?: string; start: "now" | "turn" }`
  (`EXEC_OPEN_FIELDS`, `exec-wire.ts:621`, gains `pane`), sent only to a machine that lists `pane`.
  `harness` names a driven or pane-only target (never an `observe-` instance); `resume` as for a
  driven open, with OV-7's check (a native id a live terminal holds is `held_by_terminal`, except the
  re-bind of §5.2 "resumes by other hands", which is the executor's own).
- `ExecOpenValue` (`exec-wire.ts:587-593`) gains `hosting?`, `pane?` (`ObservePane`), `cwd?` (§1.2) and
  `paneStart?`.
- `startTurn` on a pane binding: the first turn of `start: "turn"`, and the first after the terminal
  UI exited, start it with the input as its prompt (§5.2); while it is `starting`, `input_unavailable`
  ("answer the screen in herdr w1:p3 first"); otherwise steps 1a-1c answer `input_unavailable` ("read
  only: type in herdr w1:p3"), step 2 runs the pane procedure. `interrupt` and `respond` as
  observe-only §5.7 and §6 (step 3).
- `q` op `place.check` takes `pane: true` and answers `pane: { state, server }`, or
  `herdr_unavailable`.
- `ExecHello.pane?` and the `observed` frame's `pane?`: `{ state, servers, default, kinds }`, sent
  again when herdr starts or stops (within one scan).
- `EXEC_ERRORS` gains `herdr_unavailable`, `pane_unsupported`, `pane_start_failed` (not retryable).
- Journal: the steps `tab`, `tab.done` (tab, pane, terminal id), `launch` (uuid, pane, terminal id,
  launch id) under the open's `cid` (HX-5 extended to tabs: at most one tab per open).
- The `observed` list shows a pane binding's process as bound, with its session key, never as a new
  hand-started agent: the launcher's `exec` leaves no agents-io ancestor, so this is by native id,
  in the exclusion set from the `launch` record on (§5.2 step 4, observe-only §3.5). The host writes
  the native id into `session_index` when the open answers; nobody can name the uuid before that (it
  is in no listing), and the executor refuses it meanwhile (`native_in_use`).

**Pane-only instances** (the `local` machine). observe-only §8.4's local child runs `--observe-only`:
no driven instances. It gains a third instance class, **pane-only**: an instance that accepts `open`
only with `pane` (never headless; without herdr a create on `local` is headless in the daemon, as
today) and is listed in the inventory with `pane: true`. `aio serve` gives the local child pane-only
instances from the host's own Claude Code and Codex instances (`executable`, config dir; on the same
machine, file 0600) and writes its `pane` section from the host config's `pane`. observe-only §8.4 is
amended in the same PR.

**Executor config** (every key optional; `observe.herdr` and `observe.herdrPath` apply, and
`observe.herdr: "off"` turns panes off, reason `off`):

```jsonc
"pane": {
  "default": "pane",          // pane | headless: what a create that does not say gets on this machine
                              //   (§5.3 "Default"; until §5.6 step 2 the built-in default is headless)
  "server": "default",        // the herdr server (session name) new tabs open in
  "workspace": null,          // the label of a workspace to open tabs in, when one has it
  "kinds": ["claude-code"],   // driven kinds that may run in a pane (default: every kind that can)
  "startTimeoutMs": 30000
}
```

`aio exec pane default pane|headless` sets the default (owner, on that machine).

### 5.4 CLI and chat

```text
$ aio new --on box-a --cwd ~/src/app --model fast --pane "Fix the README"
s:coder:k3q7xa2m4b1e  box-a:~/src/app  claude-code (claude)  fast  in herdr w1:p3 (new tab "Fix the README")
… the first turn, as aio attach shows it …
$ aio new --on box-c --pane "…"
s:coder:p2m9xq4c7d1a  box-c:~  claude-code (claude)  headless (herdr is not running on box-c)
$ aio new --on box-c --pane-required "…"
aio: herdr_unavailable: herdr is not running on box-c. Start herdr there, or drop --pane-required to run headless
```

- `aio new … [--pane | --pane-required | --headless]`; none: the machine's default, and the placement
  line says which it got and, when a pane was wanted, why it is headless. Exit 65 for
  `herdr_unavailable` and `pane_unsupported` (only with `--pane-required`), 70 for `pane_start_failed`
  (the session key is printed first; the next input tries again in a new tab; step 1a: the
  machine's message says whether it does, §5.6 as built). `waiting` prints
  "waiting in herdr w1:p3: answer its startup screen there" and follows the first turn once it starts.
- `aio sessions` "where" column `· pane herdr w1:p3` (§1.3); `aio attach` on it behaves as on an
  observed session (typed input refused with the reason in steps 1a-1c; `/interrupt`, `/choose` from
  step 3).
- `aio executor list` shows `pane: herdr ready (default pane)` per machine; `aio exec pane default`.
- Chat: `/new @coder --on box-a --cwd ~/src/app --model fast [--pane | --headless] Fix the README` (the
  owner's flags); the reply names the pane ("started in a new tab on box-a: herdr w1:p3"), the
  fallback ("herdr is not running on box-a; started headless") or the startup screen ("waiting in
  herdr w1:p3: answer it there"); the session's turns are mirrored to the chat as for any session.
  `/new --on` lists machines with "pane: herdr" where they can; `/status` shows `· in herdr w1:p3
  (started by agents-io)`.

### 5.5 Tests

With a fake `herdr` binary (as observe-only §12's herdr row) and a fake terminal agent:

- Create: `pane: "required"` with an executor without the feature (`pane_unsupported
  executor_too_old`), herdr missing, not running, `off`, an unknown server; `pane_unsupported` (Codex
  without a shared app-server); `pane: true` and the default `pane` with herdr down give headless and
  `paneSkipped`; default headless; a client that did not declare `session.pane` gets headless and no
  `hosting`, `paneStart` or `paneSkipped` even where the machine's default is `pane`; a create without
  `machine` is headless; a host connection without `sessionParams.panes` gets headless, and
  `"required"` is refused.
- Executor: the argv sequence `session list`, `tab create --cwd --label --no-focus` on the configured
  `--session`, `pane process-info` until the shell is in the foreground, `pane run` with only `exec`
  and the launch id; never `--env`, `--machine`, `--remote`, `--focus`, `agent start`,
  `report-agent-session`, and never `tab close`, `pane close`, `pane move`, `pane resize`, `pane
  split`, `tab focus` (a spawn spy, #PL-9); a resolver key's value in the fake harness's environment
  and in no herdr argv, journal record, frame or log line (#PL-2); a variable set in the pane's shell
  (`ANTHROPIC_MODEL`, `CLAUDE_CONFIG_DIR`) absent from the harness's environment, `TERM` and
  `HERDR_PANE_ID` kept; the launch id refused a second time; a launcher report from another pane or
  another pid refused; a `tab create` that times out gives `pane_start_failed tab` and no second
  `tab create`; a shell that never reaches its prompt gives `pane_start_failed tab`; a launcher that
  fails before `exec` waits for Enter and gives `pane_start_failed launch`.
- Start: a fake agent that shows a startup screen (herdr `blocked`, no registry file) at the timeout
  gives `paneStart.state: "waiting"` and the choiceless request, no second launch while its pid lives,
  and the binding becomes ready on the same uuid once the screen is answered; a process that exits
  before ready gives `pane_start_failed exited`; an instance executable herdr does not recognise still
  binds and becomes ready; an observe scan during the start window lists the new process bound, never
  adoptable.
- Session: a first message as the initial prompt is the host turn (receipt) and answers the sender's
  route; a turn typed in the pane is a foreign `o:` turn; a `/model` command line writes
  `config.changed by terminal`, a fallback or sidechain model line does not; `/clear` or `/resume`
  ends the session as a followed terminal's does (decision 68), the new conversation listed and
  followed like any terminal; an exit writes `session.placed
  pane:null` and the next input opens a new tab with `--resume`; a `pane move` writes
  `session.placed` with the new pane id and keeps the binding; the process is listed bound with its
  session key, never as a new terminal agent.
- Restarts: an executor restart after `tab` opens no second tab; one with a bound pane binding
  reopens from its cursor with no duplicate rows; after an exit, a live `claude --resume <id>` started
  by hand (or restored by herdr) is bound instead of a new tab, with `hosting: "terminal"` and its
  notice, and no second process on that id.
- Steps 2-3: observe-only §12's input, screen and card tests against a pane binding; a person typing
  keeps a host input queued and held until the agent is free, or until it is withdrawn (IN-10).

### 5.6 Increments

- **Step 1a. A pane, read only, from the CLI** (after §2.6 step 1; uses observe-only 1a-1c, built): executor
  feature `pane`, `open.pane`, the check, the tab (own timeout, no retry), the shell wait, the
  launcher with its local socket and replaced environment, the bind from the launcher's report, the
  ready check with `waiting` and the choiceless request, the `launch` journal record and the
  exclusion, `ExecOpenValue.pane` / `.paneStart`, `session.bound.observe.origin`, the first message
  as the initial prompt, `session.create.pane` (`true`, `"required"`, `false`; the default stays
  headless), the three codes and `paneSkipped`, `aio new --pane | --pane-required | --headless`;
  against a remote executor; Claude Code only; config-source model names, and catalog names once
  §2.6 step 2 is in (the launcher carries the resolved environment). Done when, with herdr and
  agents-io alone on a machine, `aio new --on <m> --cwd <d> --model <name> --pane "…"` opens one new
  tab there running Claude Code on that model with the executor's session id, and its turns show in
  `aio attach` on the host.
- **Step 1b. Placement, chat and `local`**: `placement.hosting` and `.pane`, `machines[].pane`, the
  `pane.default` key and `aio exec pane default` (applied to declared clients only), `/new --pane`,
  `/status`, the `aio sessions` column, the local child's pane-only instances (with observe-only
  §8.4's amendment), `/model`, `/clear` and `/resume` in the pane, moves by terminal id. Done when the
  same create works on `local` and from a chat, and `aio sessions` shows the pane.
- **Step 1c. Exit and restarts**: the exit path, the start again with `--resume <current id>` in a new tab,
  the held check before any new tab and the re-bind to a process another hand started (with its
  notice), herdr restarts, the executor-restart cases from the journal. Built (as built below).
- **Step 2. Input, and the default** (needs observe-only increment 4: `pane.ts` over herdr, `input.ts` with
  the exact-box rule, receipts, step records): pane sessions declare `input: "pane"`; the queued
  retry; `/to`. From here `pane.default` is `pane`: a create that names a machine where herdr answers
  runs in a new tab there unless it says headless (for clients that declared `session.pane`, the CLI
  and the chat paths).
- **Step 3. Cards and stop** (needs observe-only increment 5: `screen.ts`, `respond`, `esc`):
  `answers: "screen"`, `interrupt: "keys"`; the Interrupt button and `/interrupt`.
- **Step 4. Codex in a pane** (the shared app-server join; or the rollout parser after observe-only
  increment 3) and a model switch by a `/model` typed through the input path
  (`modelSwitch: "turn"` for pane sessions).

**As built (step 1a, 2026-12-05).** As above (docs/HOSTS.md §4.21; INVARIANTS PL-9), with these
differences and the choices the design left open:

- **Who sees the new fields.** The daemon lists `session.pane` in `client.features`; clients do not
  declare it. A create that says `pane` gets `hosting` and `paneStart` or `paneSkipped`; one that
  does not gets an answer without them and runs headless (there is no `pane.default` yet: §5.6
  step 1b). `paneStart` also carries the `pane` (as `placement.pane` does once it is bound).
- **Where the codes come from.** The pane is decided last, after every §2.6 check passed (so the
  order is §2.6's, then `pane_unsupported`, `herdr_unavailable`). The host refuses or skips itself:
  `local` (`detail.reason: "local"`, the pane-only instances are step 1b), an executor without the
  feature `pane` or one that could not be asked (`executor_too_old`), a host connection
  (`"required"` → `launch_not_allowed`; `true` → headless, `reason: "not_allowed"`; there is no
  `sessionParams.panes` yet). The kind is the executor's to judge: `place.check` with `pane: true`
  answers `pane_unsupported` (`reason: "kind"`) for a kind not in its `pane.kinds` (Claude Code
  only), so the kernel names no harness kind. `herdr_unavailable` comes from the same `place.check`
  (herdr `session list` only).
- **When the tab opens.** The host always sends `start: "turn"`, and a lane opens with its first
  input, so the tab opens when the first message is sent. A create without a first message answers
  `paneStart: { state: "pending" }` and opens the tab with the first message (§2.2 step 8's "the tab
  appears even without a first input" is not built). The create waits for the start by reading the
  session's log, at most 60 s: `session.bound` with `origin: "pane"` (`started`, or `waiting` when
  the declaration says `starting`), else the first message rejected or its turn failing (`failed`,
  with `pane_start_failed` unless the error says `herdr_unavailable` or `pane_unsupported`); past
  60 s, `pending`. `start: "now"` is built on the executor (the open waits for ready or waiting, its
  deadline the open's plus the start timeout) and not used by the host.
- **The start on the executor.** `pane:<instance>` is a `PaneHarness` served like an instance (not in
  the inventory); its steps journal `tab` and `launch` (fsync) and `tab.done` under the open's `cid`
  (`Journal.panes`). `pane.workspace` is not built: herdr picks the workspace. The shell wait polls
  every 250 ms for 10 s; ready when the registry file of the launcher's pid names the uuid (its
  `procStart` is not compared); `agent list` (`blocked`) is asked every second, before ready (a
  startup screen) and after (the choiceless request, as observe-only 1c). The owner key and the
  terminal id are journaled only as far as `tab.done` / `launch` say (the pid's start, for restarts,
  comes with step 1c).
- **The launch line** carries the launcher's script and the id: ` exec <state>/aio-launch <id>`
  (quoted only when the path needs it). `aio-launch` is a sh script (0700) the executor writes into
  its state directory at each start: it `exec`s ` '<node>' [<node flags>] '<aio-exec>' 'pane-launch'
  '--socket' '<path>' "$@"` (a compiled binary: itself alone), or, when that program is gone, says so
  in the tab and waits for Enter. So the typed line a person sees, and the title a shell makes of it,
  never name node or a release's paths. The socket path is in the script because the launcher runs
  in the pane's environment, which need not name the executor's state directory; it is not a
  setting (PL-2 holds). The socket is `<state>/pane.sock` (0600), or one in a private temporary
  directory when that path is too long for a socket. The launcher `exec`s with `process.execve`
  (Node ≥ 24, where it always exists on POSIX), after telling the executor `exec` on the socket;
  the socket closing with the old image is the bind's success. Right before the `exec` it titles the
  terminal (OSC 2) with the harness's name (`claude`, `codex`, `agy`) and clears the screen and its
  scrollback: the tab shows the agent from its first frame, also for a terminal UI that sets no title
  of its own (a shell left its title as the typed line).
- **The command line.** `claude --session-id <uuid> [--model <id>] --permission-mode <m>
  [--disallowedTools …] [--append-system-prompt <instructions>] [-- <first message>]`: the model is
  `run.model` as the executor reads it for the headless adapter (the host's, else the instance's
  `run.model`); the permission mode is the instance profile's as the headless adapter derives it
  (the default agent's `bypass` profile gives `bypassPermissions`, whose warning is a startup
  screen); the instructions go inline (no file); the first message after `--`, at most 16 KiB
  (more: `pane_start_failed launch`). The effort goes as `--effort <level>` when it is a level
  Claude Code takes (checked against `claude --help` of 2.1.322, which has the flag; another level is
  left out and the declaration's note names it). Checked against the real tools on 2026-12-05
  without starting anything: herdr 0.9.3's `session list --json`, `pane process-info --pane`,
  `agent list` and its API schema's `tab_created` (`tab.tab_id`, `root_pane.pane_id`,
  `.terminal_id`) are what the client reads, and `pane run <pane> <command>…` takes the line;
  Claude Code takes `--session-id`, `--model`, `--effort`, `--permission-mode`,
  `--disallowedTools <tools...>` and `--append-system-prompt`. Still to see on a real start: the
  initial prompt's transcript line, and how the `bypassPermissions` warning screen surfaces.
- **What the host sees.** `session.bound` with the declaration is sent at ready (or at a startup
  screen with `starting: true`, then again without it once ready), not at the bind; `session.ready
  { model }` whenever the transcript's main-thread model changes, so `placement.modelId` follows it.
  The first turn the transcript opens after the launch takes the host turn's id (its receipt; no
  text comparison). A pane-hosted session has `placement.hosting: "pane"` and `startedBy: "host"`, its model
  fields, the pane, `caps.readOnly`, as a terminal a person started has them with `startedBy:
  "person"` (decision 68; `placement.observed` and `caps.observed` are gone). Its lane reads its declaration from the log
  after a daemon restart (`observable`, from the `place:` record's `pane`), so typed input is refused
  `read_only: type in herdr w1:p3; input from here comes next` before it reaches the machine; the
  executor answers any later `startTurn` `input_unavailable`.
- **The observed list** lists the launched process as every terminal is, bound to the conversation
  it was launched on (decision 68: `placement.running` of every terminal UI comes from this list;
  the host joins the entry to its session, `sessionKey`, as the session that drives that
  conversation), and never offers it: the binder never makes it a candidate or adopts it (discovery
  hides it from the binder (`launched`, from the journals' `launch` records: the uuid and
  the pid it runs as, the tab's shell pid, which the launcher and the terminal UI keep) when a
  process of that pid names the uuid by its argv (`--session-id`, there from the start, so also at a
  startup screen before any registry file) or by its explicit id, and while it has no explicit id
  yet. This holds across an executor restart. Once its explicit id names another conversation (a
  `/clear`, a `/resume`) it is listed as any process is (decision 68). Another process holding the uuid (a `claude --resume <uuid>` typed by hand once
  the pane's agent exited) is the person's, as for any excluded id.
- **A failed start.** The first message must be text (a turn whose input has an image, a file or
  no text is refused `input_unavailable` and nothing starts: the next message starts it); a first
  message over 16 KiB or no `claude` on the PATH is `pane_start_failed` with nothing typed, and the
  next message tries again in the same tab. Once the launch line is typed, a launch that fails
  (herdr did not take the line, the launcher's report refused or late, the launcher failed before
  its `exec`) ends the pane session: the binding closes ("the agent in herdr w1:p3 did not start"),
  its harness slot is free, a later input is `input_unavailable` ("did not start; this session
  cannot start again: create a new one"), and a reopen is `pane_start_failed` (`step: "tab"`) with
  no second tab. `aio new` prints the machine's message as it is (exit 70). Starting again in a new
  tab is step 1c.
- **Rebind.** An `open` naming the esid of a pane binding this executor follows (a host restart, a
  lane reopened) is `rebound` like any live binding: no tab, no launch.
- **The launch id** is good from the launch line until the launcher's `exec`, at most the pane
  session's `reportMs` (10 s); a launch the executor gives up on or calls off (the binding closed
  while it launched, the startTurn deadline) is refused to a launcher that comes later, and a
  launcher that had its answer loses its connection and fails in the tab before its `exec`.
- **Where panes are on.** The executor lists `pane` only when `process.execve` exists (Node 24, or
  22.15+ / 23.11+) and the launcher's socket listens; otherwise it says why in its log once and runs
  headless sessions as before (an `open` with `pane` is `pane_unsupported`, `executor_too_old`).
- **Refusals a retry may pass.** `herdr_unavailable` is not kept against a create's `opId` (herdr
  may be started in the meantime): the same create retried asks again. A `place.check` refused for
  the pane only says the directory it checked first (`detail.cwd`, home shortened), so a create
  that falls back to headless keeps it for its placement and log line.
- **What the host reads of the open's answer.** `ExecOpenValue.hosting`, `.pane`, `.cwd` and
  `.paneStart` are sent but not read by the host in step 1a: the pane reaches `placement.pane` from
  `session.bound`, and the create's `paneStart` comes from the session log. Between the tab and the
  launch (`paneStart: pending`) the host does not know the pane yet.
- **Exit and restarts (step 1c).** When the terminal UI exits, the binding closes with one notice
  ("the agent in herdr w1:p3 exited") and the host session ends its binding as for any remote
  harness that ended. A pane binding is never rebuilt: a `startTurn` while it is not followed here is
  `input_unavailable`, and an open of a binding whose pane start is journaled (a copy, a reopen, an
  executor restart) is `pane_start_failed` (`step: "tab"`) without a second tab; `open` with
  `resume` and `pane` is `pane_unsupported` (`reason: "resume"`).
- **CLI.** `aio new --pane | --pane-required | --headless` (two of them: usage error 2); the line
  ends `in herdr w1:p3 (new tab)`, `in a new herdr tab with the first message`, or `headless (<why>)`;
  `waiting` prints a line on stderr and follows the turn; `failed` exits 70 after the key; a daemon
  without `session.pane` (the answer has no `hosting`) is said on stderr.

**As built (step 1b, 2026-12-05).** As above (docs/HOSTS.md §4.21 "第 1b 步"; INVARIANTS PL-9),
with these differences and the choices the design left open:

- **How a client declares `session.pane`.** Per create, not per connection: `session.create`
  gains `declares: string[]`; `declares: ["session.pane"]` with a `machine` and no `pane` takes that
  machine's `pane.default`. `aio new` and the chat `/new` always declare it; a `KernelContext` call
  may (a plugin that reads the answer). A create without `machine` never takes a default (as
  designed). The built-in default stays `headless` (the owner's ruling: opt-in until pane input).
  A default `headless` answers `hosting: "headless"` with no `paneSkipped` and asks no herdr; a
  default `pane` that cannot be had answers `paneSkipped` and never fails. `aio new` without a pane
  flag does not print a plain `headless` (only a skipped default's reason).
- **`machines[].pane`** comes from a new `ExecHello.pane { state, servers?, default, kinds }` (one
  `session list` at each hello; `pane.default` read from the config file at each hello, so
  `aio exec pane default` needs no restart, only a reconnect). It is not sent again when herdr
  starts or stops (the `observed` frame does not carry it): `state` is as of the last hello, and a
  create asks again (`place.check`), so a stale state never decides one. The host keeps it with the
  machine's `exec_json`, only from an executor that lists the feature `pane`.
- **`aio exec pane default pane|headless`** writes `pane.default` into that machine's executor config
  (0600, every other key kept, through a temporary file renamed over it); without a value it prints
  the current one. The local child's default is `executors.local.pane.default` in the host's config
  (`aio serve` rewrites the child's config at every start); `aio exec pane default` reached through
  the daemon's `aio exec` says so on stderr.
- **`sessionParams.panes: boolean`** (absent: false), checked in the same `placePlan` as `machines`
  and `models`: without it a non-owner's `pane: true` (and a default `pane`) is headless with
  `paneSkipped.reason: "not_allowed"`, `"required"` is `launch_not_allowed`
  (`detail.fields: ["pane"]`). It applies to host connections and to a plugin's
  `KernelContext.sessions.create` under its own principal alike.
- **`local` and the local child.** observe-only increment 2's local child was not built, so this
  step builds the part a pane needs, opt-in: `executors.local: true | { pane?, observe? }` (the
  `executors` section must be on: the child connects to its listener over loopback). At the
  module's start the host makes the machine row `local` approved without an invite or a join
  (`Enrollment.localMachine`; a `local` the owner revoked stays off until `aio executor approve
  local`, which lets it in again and starts the child at once; `aio executor revoke local` stops a
  running child at once), mints its token (a fresh one at each start, which a running child reads
  at its next dial), writes the child's state and config under `<dataDir>/local-exec/` (0600), and
  starts `aio-exec run` (found as `aio exec` finds it; the daemon's composition root passes it in,
  `executorsModuleWith`; restarted after an exit with a delay doubling up to 60 s that starts over
  after a run of a minute; stopped with the module). The child's stdin is a pipe from the daemon
  (`AIO_EXEC_WITH_PARENT=stdin`, removed before any harness starts): `run` stops when it closes,
  so a daemon killed with SIGKILL leaves no executor holding the state directory; a child that
  finds the directory locked by another `aio-exec` (`LockError`) is not restarted, and the log
  says which pid holds it. Its config has one **pane-only** instance per Claude Code instance of
  the host's config as resolved (`harnesses`, the older `harness` block's `claude-code`, or none:
  Claude Code is the default kind), of the same name (`mode: "pane"` on an executor instance
  entry: listed with inventory mode `pane`, an `open` without `pane` is `pane_unsupported`
  `reason: "pane_only"`, `place.check` answers it only with `pane: true`), carrying what the
  headless session of that name gets: `executable`, `configDir`, `settings`, `settingSources`,
  `plugins`, `additionalDirectories`, `mcpServers`, `skills`, `extraArgs` (paths made absolute),
  `run`, `profiles` and `env`. An `env` value `null` is kept and unsets the variable there too (the
  executor's instance `env` takes `null` from this step); an `"env:NAME"` stays a reference (no
  value is written to the file), and a variable such a reference names that the daemon has only
  from its env file (`.env.live`) is put into the child's environment; for the older block, the
  env-file keys its headless session gets (`ANTHROPIC_*`, `CLAUDE_*`, proxies) likewise. The pane's
  command line gives the terminal UI the instance's `settings` (`--settings`), `settingSources`
  (`--setting-sources`), `plugins` (`--plugin-dir`) and `additionalDirectories` (`--add-dir`), as
  the headless adapter passes them (none in the isolated posture; on every machine, not only
  `local`); its `mcpServers`, `skills` and `extraArgs` are not given to it yet. Codex comes with
  step 4. The
  child observes this machine's terminal agents too unless `executors.local.observe` is false (the
  §8.4 behaviour; its `/terminals` and the not-installed hint stay observe-only increment 2's).
  A create on `local` that wants a pane asks the child's `place.check` with the directory a lane
  would open in (the create's `cwd`, else the agent's, the instance's, the top-level `cwd`) and
  runs on `@local/<instance>` (the same placed-adapter path as another machine; the session is
  `machine: "local"`, `self: true`); without the child (not configured, `aio-exec` not installed,
  not connected) `"required"` is `pane_unsupported` (`reason: "local"`) and `true` runs in the
  daemon's process with `paneSkipped`. A create on `local` without a pane still runs in the
  daemon's process. Because the child is opt-in, `aio serve` without `executors.local` behaves as
  before (the owner may make it the default later, with observe-only increment 2).
- **Chat.** `/new [--on <m>] [--pane | --pane-required | --headless] [title]` (owner's flags): the
  reply says the topic's session opens in a new tab on that machine with the next message (the
  tab opens at the first input, as for `aio new` without a message: §5.6 1a's "start: turn"), or
  why it runs headless; the tab's label is the topic's title (else the agent's name). `/new --on` lists `pane: herdr` (with its state when not ready, `by default` when the
  machine's default is `pane`). `/status`'s `Where:` line ends `· in herdr w1:p3 (started by
  agents-io)`.
- **`aio sessions`** ends the "where" column with `· pane herdr w1:p3` while the agent runs in that
  tab, else `· pane (not running)` (before its first message, after it exited or did not start);
  `/status` likewise `· in herdr w1:p3 (started by agents-io)` or `· in a herdr tab (not
  running)`. `aio executor list` adds `pane: herdr ready (default headless)`.
- **`placement.hosting`** (decision 68: the physical fact, whoever started it): `pane` for a
  terminal UI in a pane the executor reports (a session created in a tab, its `place:` record or the
  binding the host launched; a terminal a person opened in herdr; a hand resume in either, which
  changes nothing); `terminal` for a terminal UI with no reachable pane (`aio tui` holds it now, a
  terminal outside a multiplexer); else `headless`. Who started it is `placement.startedBy`
  (`host` | `person`), for display only. **`placement.running`** of every terminal UI is its
  machine's latest `observed` list (above), not the lane: a lane closed by its idle timeout while
  the agent still runs in its tab is `running: true`. **`placement.pane`** is said only
  while the terminal runs there (PL-1): the index's
  pane of one that exited or never started is not shown, as herdr may have given that id to
  another tab (step 1c's `session.placed` with `pane: null` makes the closed state durable). After
  a host restart it shows again once the lane reopens. The `terminal` case of a pane session held
  by another process is step 1c's.
- **Moves by terminal id.** The pane session asks herdr `pane list` every 4 s (`moveMs`) for the
  tab's terminal id (from `tab.done`); a new pane id is declared again with `session.bound` (new
  `observe.pane`, `where`, `note`), which the index folds into `placement.pane`. It writes no
  `session.placed` (the index reads the pane from `session.bound`, as observe-only 1c's moves do).
  The journal keeps the first pane id (closing notices name it); a moved pane's later notices may
  name the old id. `pane list` joins herdr's allowed verbs (read only).
- **Not built in 1b** (open points): `/model` typed in the pane (`/clear` and `/resume` were built
  later, decision 68: see "What the person does in the pane"). Writing
  `config.changed { by: "terminal" }` on a `/model` command line needs the `config.changed` event
  of §3 (run config), which another increment is building, so it is left to that increment
  (`modelId` already follows the transcript's main-thread model through `session.ready`).

**As built (step 2, input only, 2026-12-05).** docs/HOSTS.md §4.21 "第 2 步"; INVARIANTS OV-4,
PL-9; observe-only §11 "As built (4)", the same code (`observe/input.ts`). Differences and choices:

- A pane session declares `input: "pane"` once it is ready (note "messages are typed into herdr
  w1:p3"); before that a `startTurn` is `agent_blocked` while it starts (the session says
  `session.state idle` once its box is empty) and `input_unavailable` at a startup screen, as before.
  Its caps follow (`input: "limited"`, `readOnly: false`).
- The queued retry: the lane keeps an input the pane refused (`agent_blocked`) for the session's next
  `session.state idle` and tries it at each one for 10 minutes (`LaneOptions.blockedRetryMs`), then
  rejects it with the reason; an observed session tries once. (Superseded 2026-12-10, IN-10: the turn
  ends `not_started` and the input is held, with no attempt or time cap, until delivered or withdrawn.)
- The first message's turn now carries `input.consumed` (before, the host requeued the first message
  once after its turn, which typed input would have pasted a second time).
- Not in this step: the default (`pane.default` stays `headless`: the owner decides that separately),
  `/to`, cards and stop (step 3), Codex (step 4). A pane binding is still not followed after an
  executor restart (step 1c): its open turn ends `executor_restarted`, nothing is typed.
- After review (same day): before the paste and each Enter the pane must still hold the terminal UI
  this session launched (its pid alive, its tab's terminal id still under the pane id the session
  types into; PL-9), checked fresh since `followMove` runs every 4 s; the other fixes are observe-only
  §11 "As built (4)" "After review".
- Rollback: revert; an older executor declares `input: "none"` again and the host refuses typed
  input to pane sessions with `read_only:` as in step 1b.

**As built (step 3, cards and stop, 2026-12-05).** docs/HOSTS.md §4.21 "第 3 步"; INVARIANTS OV-5,
PL-9; observe-only §11 "As built (5)", the same code (`observe/cards.ts`, `observe/screen.ts`
`readClaudeMenu`). Differences and choices:

- A pane session that takes typed input also declares `answers: "screen"` and `interrupt: "keys"`
  (so its caps say approvals, questions and stop), on a host whose `welcome.features` lists
  `respond` (declared again when that changes with the link; an older host gets no cards and no
  keys). While herdr says `blocked` (polled every
  `herdrMs`), a Claude Code menu read the same on two reads opens a card on the turn it belongs to
  (the host's turn where the native turn is one); the choiceless request waits about 1.6 s into a
  blocked period for a card, is resolved when one opens, is not opened beside a card, and opens
  again (a new id) once a card closes with herdr still blocked. A card closes when its turn ends or
  a tool result is read after it opened (two identical menus are told apart that way). Options
  left to the terminal (a "don't ask again" Claude Code keeps beyond its session, free text, a
  permission-mode change) are named in the card's preview and never pressed. A startup screen stays the choiceless request (the session is not ready, so
  no key is pressed there).
- Answers arrive as the executor command `respond` (feature `respond`), pressed key by key (OV-5);
  Stop is `interrupt` of the turn the transcript has open: Escape once after a read that shows it
  working or the open card's menu (else a notice, nothing pressed). Every refusal closes the card
  and gives the menu a fresh one. Each key is journaled under its command's cid first; a command with a
  journaled key never runs again.
- The lane never answers a screen card automatically (no `auto` or `model` resolver, no deadline;
  any owner may answer it, as any owner may type there), and a card cancelled or timed out is not
  pressed.
- Not in this step: the lark-bot Interrupt button and `/interrupt` (a later change), tmux, Codex.
  A pane binding is still not followed after an executor restart (step 1c), so its cards end with
  it; an adopted session's open card rides in its cursor and is kept by its reopen.
- Rollback: revert, the executor first; an older executor declares `answers: "none"` and
  `interrupt: "none"` again, lists no `respond`, so the host refuses an answer as before ("not
  carried yet") and a stop presses nothing; journal `key` records are skipped by an older
  executor's reducer. A new executor under an older host sees no `respond` in `welcome` and
  declares neither.

**As built (step 1c, exit and restarts, 2026-12-05).** docs/HOSTS.md §4.21 "第 1c 步"; INVARIANTS
PL-9, PL-7 (its executor half). It supersedes step 1a's "a pane binding is never rebuilt" and the
step 2 and 3 notes that a pane binding is not followed after an executor restart. Differences and
choices:

- **Following the same process again.** The `launch` record carries the shell's pid start time
  (`start`, epoch seconds, from `ps -o lstart`; 1a deferred it). At the executor's start, and on a
  host's `resume`, every pane binding that has not ended is followed again when that pid is alive
  with that start time (a journal from before: the pid's registry file `procStart`, `ps lstart` text
  read as UTC) and runs the harness (a registry file whose `procStart` matches, or its command is
  `claude`), else it is taken as gone. When that cannot be told (`ps` silent, or an old journal with
  no registry start to compare) it is never taken for an exit: the executor's own reopen leaves it
  (no event, not ended) for the host's `open`, where the held check decides (its own pid, with the
  journaled start when there is one). Its pane now: by its terminal id, counted only when that pane's
  `process-info` shows the process (a herdr restart reuses terminal ids), else by its pid (`pane
  list`, then `pane process-info` of each pane, read only: a herdr restart with live handoff that
  renumbered panes and terminals). Typed input, a card's keys and Stop check the pane the same way
  first (`herdrPane.holds` with the pid: its shell or its foreground). A pane session's
  events now carry the observe cursor (`native.obs`: restart point, count, owner key, the choiceless
  request and the card open then), so a follow reads the transcript from there and sends nothing
  twice; without a usable cursor it reads on from the transcript's end. The binding keeps its esid;
  the host's `open` with `pane` of a binding followed here answers `rebound` whatever esid or model
  name it carries, now with `hosting`, `pane` (as its last `session.bound` declared it) and
  `paneStart: started`. Gone
  meanwhile: what it wrote is read, then it ends as an exit does.
- **Deliveries across a restart.** The first message is journaled as an `input` delivery (`intent`,
  `entered`, before the launch line) and its receipt (the first turn) as its `res`, so a follow maps
  it again; open turns with a delivery are left to the follow by `settleOrphans`, as an observe
  binding's are. Nothing is typed or pressed again (OV-4, OV-5).
- **The daemon restarting.** The kernel opens, at start, the lane of every session whose `place:`
  record has a pane on an executor's machine, that has a native id and is not archived
  (`reopenPaneSessions`), so the transcript's events reach the session without a new input. With
  `executors.local` the local child restarts with the daemon and follows the process itself; the
  lane's `open` (with the binding's `esid` and `resume: <id>`) is then answered `rebound`. A session
  whose agent exited is opened too: the executor answers `pending` with no session (a `bind` with
  `paneAgain`), so such reopens never take `maxConcurrentHarnesses` slots, and the executor's own
  reopen at start skips it.
- **Exit, then the next message.** After an exit the binding ends as in 1a (one notice, `closed`).
  A later `open` with `pane` (it may carry `resume` naming the binding's own native id; another id is
  still `pane_unsupported resume`) opens no tab and answers `paneStart: pending`; the next
  `startTurn` runs steps 1-6 in **one** new tab with `--resume <native id>` (every other argument and
  the environment as the first launch: model, permission mode, instructions, a resolved model's
  settings) and its input as the initial prompt, reading the transcript from where it ended. The
  tab's `tab`, `tab.done` and `launch` (`resume: true`) are journaled under that `startTurn`'s `cid`,
  so a copy of the command gets its stored answer and never a second tab. At most one such tab per
  open (PL-9): a tab create that times out fails that message (`pane_start_failed tab`), and every
  later message of that open is `pane_start_failed` too ("asks at most once per open": run `claude
  --resume <id>` in that tab, which the next message follows, or open the session again); a start
  again that did not launch is closed, holding no harness slot. The count is in memory: an executor
  restart is a new open. A start that never wrote a transcript (its launch failed) still cannot start again
  (`input_unavailable` / `pane_start_failed`, "create a new one"). The id is the binding's native
  id (a session is one conversation: a `/clear` or `/resume` in the tab ends it, decision 68).
- **The held check.** Before the new tab (at the `open`, and again right before the tab at the
  `startTurn`): the observer's scan, or a `Discovery` of its own where observing is off, lists every
  live process holding the id by its live registry file or argv (`--resume`, `--session-id`), listed
  or hidden, with a terminal or without one (a headless `claude -p --resume`: a script, the SDK)
  (`Discovery.heldBy`); the `open`'s check may share a scan up to 3 s old (a daemon's burst of
  reopens runs one), the one before the tab is always new. Not seen: a process whose registry file is
  stale or missing and whose argv names no id (a known gap, PL-7). The binding's own pid (with its
  journaled start time when there is one): followed. Exactly one holder in a herdr pane, not under
  agents-io: followed instead of a new tab (`hand`), with a notice ("…runs on this
  session's conversation without agents-io's settings (model, environment); after it exits, the next
  message starts it again in a new tab"), its declaration without `origin`, input and cards as any
  pane binding's. Any other holder: `native_in_use` (new executor error code, `detail.nativeId`,
  `pid`, `where`); the check could not run: `held_unknown` (new). Neither opens or launches anything.
- **Not built in 1c:** `session.placed` with `pane: null` at an exit (the pane is shown only while the
  binding is live, so nothing points at a stale id); `placement.hosting: "terminal"` while a
  hand-started process is followed (it stays `pane`); following `/clear` and `/resume` in the pane;
  the 1a design's "one more start timeout" for a `launch` record without a bound binding (a
  restarted executor decides at once: the process runs the harness, or it is gone, or it cannot
  tell and leaves it to the host's `open`); an executor without an observer runs `ps` once per held
  check (shared for 3 s at an `open`).
- Rollback: revert, the executor first. An older executor ignores the `launch` record's `start` and
  `resume` (and a `bind` record's `paneAgain`) and answers a pane binding it does not follow as
  before (`pane_start_failed` / `input_unavailable`, no tab); a first message's `input` records are
  settled `executor_restarted` by it, never typed. Only the host: no lane is opened at its start (a pane session's events wait
  in the executor's journal for its next input), nothing else changes.

### 5.7 Closing what agents-io opened (`session.close`)

**Ruling (owner, 2026-12-05).** agents-io closes only its own: a tab it opened itself. A hand-opened
terminal it adopted is never closed, moved or resized. Archiving a session whose tab agents-io
opened ends its terminal UI cleanly and closes that tab; a person can ask for the same without
archiving, and for a clean-up of agents-io's leftover tabs; a tab whose agent exited by itself is
closed after a short grace. Closing never deletes the harness's transcript: the session stays in
`sessions.past`, and its next message starts it again with `--resume` in a new tab (§5.6 step 1c).
A hook point (an event before the close) is added; nothing is built on it. Status: built (the
three increments below in one change; as-built notes at the end), revised after the design review
of 2026-12-05 (how each finding was taken, at the end).

**What "its own" is.** Only the executor's journal proves it; never a label, a cwd, a process name
or herdr's agent detection:

- the **tab**: a `tab.done` record of a binding of this executor (server, the server's identity
  when herdr says one, tab id, root pane id, terminal id, label, time). A record without a tab id
  or a terminal id (`tabCreate` may answer none) is never closed;
- the **process**: that start's `launch` record (pid and start time: the tab's shell, `exec`'d into
  the launcher, then into the harness). A launch without a start time (an older journal) is never
  ours to signal. A `hand` follow (§5.6 1c) and an adopted terminal have no launch of ours: their
  process is never signalled, their tab never closed.

The journal knows every tab, not only a binding's last start (`Journal.panes`): `Journal.tabs` (by
binding and the start's `cid`), from `tab.done` and `launch`, kept across `forget`, moved by
`tab.moved` (the process found again under a new terminal id after a herdr restart that kept it:
the same rule as `followMove`), removed only by a `close.done` that found the pane closed or gone.
Each executor reads only its own state directory (its journals are per host); `aio exec panes
clean` takes only that directory's lock.

**The own check**, fresh before every signal and every herdr write of a close, on one `pane list`
snapshot (`pane/close.ts`):

- `live`: the journaled pid is alive and not a zombie (`ps` state `Z` has ended), has the
  journaled start time (±1 s), runs the harness (Claude Code by its command line or the
  instance's executable, or the registry file of that pid with the same start) or agents-io's
  launcher (`pane-launch`, or the `aio-launch` script before its `exec`), never a shell (an `exec` that failed leaves an interactive shell at its
  prompt, with the same pid and start, that a person may be using), and is the root process
  (`shell_pid`) of the pane herdr lists under the journaled terminal id, or, when herdr renumbered,
  of a pane listed under another terminal id (journaled as `tab.moved`);
- `exited`: not `live`, and herdr lists the journaled terminal id with an explicit exited flag, on
  a server whose identity equals the one journaled at `tab.done`. herdr not saying either: never
  `exited` (a herdr restart may have renumbered, and that terminal id may name a person's pane
  whose command ended) **(check what herdr 0.9.3 says: an exited flag in `pane list`, an id or pid
  and start in `session list`)**;
- `gone`: not `live`, and herdr lists no pane under that terminal id: nothing to close;
- `no` with why: anything else (a shell or another process at the pane's root, another server
  identity): `unproven`, never closed;
- herdr not answering, or an answer that cannot be read: `herdr_unavailable`, never "no process".

Only `pane close <pane>` is ever sent, with the pane id from the same snapshot; herdr closes a tab
with its last pane **(check)**. `tab close` is never used: between a check and a tab close a
person may split the tab, and a tab id may be positional (closing several renumbers the rest).
Closes on one herdr server run one at a time, each with a fresh list (`PaneHerdr.serial`), whether
asked, an exit's grace or the clean-up. Between the check and the write there is no lock in herdr;
the window is one call.

**The clean end** (executor command `paneClose { why, by?, force?, tab? }`, feature `pane.close`,
cid `c:<id>`): on the binding's command order, never beside its typed input, a card's keys or a
Stop; a `startTurn` behind it waits, and one that comes while a close is pending is refused
(`input_unavailable`: "herdr w1:p3 is being closed"), so no second process starts on the native id
while the old one ends.

1. **Refusals, before anything is touched.** Its agent in no terminal: `pane_unsupported`
   (`detail.reason: "headless"`). A tab the own check cannot prove its own, or a process it cannot
   prove the session's harness: `pane_unsupported` (`unproven`). (Amended 2026-12-11, decision 68:
   an agent in a terminal another hand opened, which the session follows or adopted, is ended the
   same way, its process proven by its `hand` record or its cursor's `owner` (alive, the same start
   time, running the session's harness); that terminal is never closed: the answer says `tab:
   "kept"` and the person's shell returns.) herdr not answering: `herdr_unavailable` (no signal either). For a live harness of
   a session this process follows: a turn running (the transcript has one open, typed input under
   way (`intent` or `pasted` without its Enter), a card or the choiceless request open, the
   registry's `busy`) is `session_busy`; one read of the screen (the exact-box reader) that shows
   anything but an empty input box is `input_pending` ("someone may be typing in herdr w1:p3":
   text in the box, a dialog the session did not open, a screen that cannot be read), `working` is
   `session_busy`; a startup screen (`starting`: a sign-in, a trust question, someone may be pasting
   a key) is `input_pending`. A launch under way never meets a close: both run on the binding's
   command order, so the close waits for the open or message that launches (at most its report
   time); should one, it is `session_busy`. A tab agents-io opened that the own check cannot prove
   its own now: `pane_unsupported` (`unproven`). With `tab` (the clean-up), a live agent is refused
   `session_busy` (only a launcher, before its `exec`, is ended): only its session's close ends a
   live agent. A live agent of ours this process
   does not follow (an earlier start's, a binding the host stopped following): its registry's
   `busy` and one screen read decide the same; a launcher's own failure text is not read.
2. **`force: true`** stops a running turn first through the Stop path (§5.6 step 3: Escape after a
   read, OV-5, the key journaled under the close's cid) and waits up to 15 s for the transcript to
   end it (else `session_busy`, nothing else done); the box and a startup screen are then not
   checked (what was typed ends with the process).
3. **Journal** `close { bid, cid, tab, why, by, pid, start, force }` (fsync), then the event
   `session.closing` (class A: fsynced before it is sent): the hook point, written only once the
   close passed every refusal. From this record the binding's end is a close, not an exit: its
   notice says so and no exit grace runs.
4. **End the process.** The own check (`live`) again, then `close.sig SIGTERM` (fsync), SIGTERM to
   the journaled pid; wait while it lives, up to `pane.closeWaitMs` (default 60 s: Claude Code runs
   its SessionEnd hooks and writes its last lines on SIGTERM as on `/exit` **(check how long its
   hooks run, and what it does with background shells and MCP servers)**). Still alive: without
   `force` the answer is `{ state: "closing" }` and the close is watched: its pane closes when the
   agent ends (given up as `close.done failed process` after a second wait, with a notice); with
   `force`, once its transcript has not grown for 2 s (its file's size, read whether or not a
   session follows it; waited for at most 10 s, and a transcript still growing then gets no
   SIGKILL: `closing`), the own check again, `close.sig SIGKILL`, SIGKILL, 2 s. `pane.closeWaitMs`
   is at most 60 s, so the executor answers within the host's 150 s. Typing `/exit` is not used: it needs an empty box and collides with a person
   typing, cannot pass a startup screen, and is a command on someone's screen.
5. **Close the pane**: the own check again. `gone` (herdr removed the pane when its process
   ended): done, nothing sent. `exited`: `herdr [--session <s>] pane close <pane>`, then the list
   again: gone is `closed`; still there, or not `exited` (a person ran something there meanwhile,
   another server identity): `close_failed` (`detail.step: "tab"`: "the agent ended; herdr w1:p3
   stayed open: …"). Never retried in the same command. `close.done { result }`.
6. **Answer** `{ state: "closed", pane, server }`; `{ state: "not_running" }` when nothing of ours
   is left (no tab, or herdr no longer lists it). The binding's notice: "closed herdr w1:p3 (asked
   by <who>); nothing is deleted: the next message starts it again in a new tab"; the next message
   does that (§5.6 step 1c: the held check, `--resume`, one new tab).

**Exit by itself** (`/exit` typed, a crash, herdr ending it), detected as today by the pane
session's liveness poll. Only an agent that was up and ended cleanly (Claude Code removed the
registry file of its pid; a crash leaves it **(check that `/exit` and SIGTERM remove it)**): the
executor journals `close` with `why: "exited"` and `at` (the exit plus `pane.closeExitedMs`,
default 10 s; `false` keeps such tabs), writes `session.closing` (`exited`), and runs step 5 at
`at`. A crash and a start that failed keep their tab (the screen says why) until a close or the
clean-up. Where herdr removes a pane whose process ended, there is nothing left to close.

**Restarts.** At its start the executor reads every `close` without `close.done`: `exited` is
armed again (at once when past). A requested close without `close.sig` is given up (`close.done
abandoned` and a notice "the close of herdr w1:p3 was given up: the executor restarted before it
ended the agent; nothing was ended (close it again)"): the refusals are never skipped by a restart
hours later. One with `close.sig` is watched: no second signal, its pane closes once the agent
ended, nothing is ever typed. A copy of the command (same `cid`) gets its stored result, else the
answer `close.done` gives (`abandoned`: `unknown`).

**Host side** (feature `session.close` in `client.features`; only to executors that list
`pane.close`):

- Client frame `session.close { sessionKey, force? }` closes without archiving; answer
  `SessionCloseAnswer { sessionKey, state: "closed" | "not_running" | "closing" | "pending", pane? }`.
  `pending`: the machine did not answer within 150 s (the link dropped, or the executor did not
  answer: it may still finish there; 150 s is above its worst case): the command is then never
  sent or resent (`abandoned` in the outbox), and `aio panes clean` shows what is left. Errors:
  `not_found`, `forbidden`, `unsupported` (`detail.reason`: `headless` | `unproven` |
  `executor_too_old`), `session_busy`, `input_pending`, `herdr_unavailable`, `close_failed`
  (`detail.step`), and `unreachable` for a machine away (refused, never queued: a tab closing later
  on someone's screen is a surprise), unknown, revoked, or an earlier enrolment of it (its executor
  cannot be asked). The host answers `not_running` itself only for a session that never had a
  binding there (rows are never deleted: agents-io opened nothing for it).
- `session.archive` gains `close?: boolean` (default `true` with `archived: true`) and `force?`:
  the archive is done first, unchanged (PL-11), then the close above; the answer gains `close:
  SessionArchiveClose { state, pane?, code?, message? }` (absent for a session never created in a
  tab). An archive never fails because of its close: headless or another hand's is `skipped`;
  busy, typed, herdr down, away, an older executor, `unproven` `refused` with the code and message
  (the CLI and chat say it). It closes only while the session is archived now, and a replay of the
  archive's `opId` answers the receipt only (no `close`): by then a message may have put it back
  and started it in a new tab, which an old request must not end. `close: false` archives and
  leaves the agent running. Unarchive never opens a tab (the next message does).
- Who may: as PL-11 (owners, host connections, the holder by `sessionHolder`); the clean-up:
  whoever reaches the daemon's local socket (the owner).
- `KernelContext.sessions.close(key, { force }, origin)`; `KernelContext.sessions.archive` takes
  `{ close, force }`; `ModulePlacement.paneClose` (the executors module) sends `paneClose` on the
  session's binding and waits for its answer.
- **The hook point**: event `session.closing { t, why: "archive" | "close" | "clean" | "exited",
  by?, transcript: { machine, instance, nativeId }, pane }`, durable, card tier, no content,
  written by the executor (step 3), the machine added by the host as it names it (the executor
  filter); names only (no path, PL-1), enough for `sessions.past` and a later `past.read`. It
  cannot delay or veto the close; a plugin reads it from the log or `Hub.onAppend`. Nothing is built
  on it.
- Its first consumer (design): the brief store of `docs/design/session-references/` §7.
- **What a display sees**: `session.closing`; `session.archived` when archived; the binding's
  closing notice; `placement.pane` gone (PL-1); the session in `sessions.past`.

**Clean-up.** Executor `q` op `pane.tabs` (read only) lists its journal's tabs herdr still lists,
with their state now: `running`, `exited`, `closing` (a pending close), `kept` (with why: not
ours now), `current` (the binding's live start) and `closable` (an earlier start's live agent is
not: only its launcher is). A tab herdr no longer lists, with nothing of ours running, is
forgotten (journal `tab.gone`) so it is not asked about again. The executors module joins this
host's sessions: a candidate is an `exited` tab or an earlier start's launcher still waiting for
Enter (both with `tab`), or a `running` current one whose session is archived (ending the agent:
the same refusals as `aio close`); with `--unknown` also a `running` current one whose session
this host does not know; `--force` only passes the refusals (it never widens what is closed); one
in use, an earlier start's live agent, `kept` and `closing` are kept and said why; a tab whose
binding this host no longer has is kept ("aio exec panes clean on that machine"). A person's tab
is never listed (no record of it).

```text
$ aio panes clean --dry-run
box-a  herdr w1:p7  "Fix the README"  s:coder:k3q7…  exited             close
box-a  herdr w1:p9  "probe"           s:coder:p2m9…  running, archived  close (ends the agent)
box-a  herdr w1:p4  "scratch"         s:coder:x8c1…  running            kept: in use
box-a  herdr w1:p2  "old"             s:coder:z4a1…  kept               kept: a shell or a process agents-io did not start runs there
```

- CLI: `aio close <key>… [--force]` (exit 65 refused, 69 away or too old, 70 `close_failed`, 77);
  `aio archive <key>… [--keep-open] [--force]` (`archived s1 (…); closed herdr w1:p3`, or `…; herdr
  w1:p3 left open: … (aio close s1 --force)`; the archive's exit code); `aio panes clean [--on
  <machine>] [--dry-run] [--unknown] [--force] [--json]` (exit 1 when a close failed). A refusal on
  stderr starts with its code (`session_busy: box-a: …`).
- Standalone, no daemon: `aio exec panes clean [--dry-run]` on the machine while its executor is
  stopped (under its state lock; exit 75 while it runs: the host's `aio panes clean` reaches it):
  journal and herdr only, so only tabs without a live agent (`exited`); a live one is said and kept.
  `--dry-run` reads the journal only (`Journal.read`: not even a torn last record is cut); its
  closes are no session's, so a restart that finds one unfinished tells no session.
- Chat: `/close [--force]` closes the topic's session's tab; `/archive [--keep-open | --force]`
  closes it too and its reply says so or why not.

**PL-9 amendment** (replaces "never moves, resizes, splits, focuses or closes a tab or pane"; in
docs/INVARIANTS.md): "… it never moves, resizes, splits or focuses a tab or pane, and closes only a
pane of a tab it opened itself: one its journal records (`tab.done`: tab id and terminal id; the
`launch` pid with its start time), after re-checking on a fresh `pane list`, before each signal and
each write, that the terminal id is listed and its root process is that pid with that start
running the harness or its launcher (never a shell), or that herdr says that pane exited on the
same server; it closes only by `pane close <pane>` (closing our pane of a tab a person split lets
herdr resize the panes left: allowed); it signals only the process it launched (SIGTERM; SIGKILL
only when forced), never one in a terminal it adopted or one a person started. It closes when the
session is archived or closed on request (refused while a turn runs, someone may be typing, or at
a startup screen, unless forced: Stop first), when that agent exited cleanly by itself (after
`pane.closeExitedMs`), and on the owner's clean-up. A close never deletes the harness's transcript
or the session (PL-11)." PL-11 gains: "archiving a pane-hosted session closes its tab (PL-9) unless
asked not to; the archive itself never fails because of it."

**Increments** (planned as three PRs; built together):

- **Close 1, executor**: `pane close <id>` in the allowlist (one id, no flags); `Journal.tabs`,
  `tab.moved`, `close` / `close.sig` / `close.done`, `tab.done.label` / `.serverId` / `.at`;
  `paneClose`, feature `pane.close`, the own check, the signals, the exit grace, restarts. Fake
  herdr: `pane close`, `tab close`, a server identity, an exited flag (an ended pane kept until
  closed); claude-stub ends on SIGTERM as on `/exit` (and a mode that ignores it, and a crash).
- **Close 2, host**: `session.close`, `session.archive.close` / `.force`, `session.closing` through
  the executor filter, the KernelContext calls, `aio close`, `aio archive --keep-open`, `/close`,
  `/archive`'s reply; HOSTS §4.26, CHANNELS, INVARIANTS PL-9 and PL-11.
- **Close 3, clean-up**: `pane.tabs`, `aio panes clean`, `aio exec panes clean`.

**Tests** (fake herdr and stub claude only; a test signals only processes it started, the
in-process ones record their signals and send none): executor (`pane.local.test.ts`, "closing what
it opened"): archive-like close ends the launched pid (SIGTERM, `close.sig` first) and closes its
pane by id, `session.closing` first, one notice, the transcript kept, the next message `--resume`
in one new tab, a copy of the command answered from the journal; `session_busy` (registry busy),
`input_pending` (text in the box, an unreadable screen) with nothing written or sent, `force` over
typed text; `force` presses Escape on a working screen and SIGKILLs a stub that ignores SIGTERM
only once its transcript is quiet; without force a stub that outlives the wait is `closing`, its
pane closes once it ends, a message meanwhile is refused; in a terminal another hand started its
agent is ended and the tab kept (`tab: "kept"`, decision 68), typed text there is refused and a pid
with another start time is never signalled; a headless binding is `headless`, nothing signalled; a clean exit closes after the grace,
a crash keeps the tab, a terminal id given to another process on another server identity is never
closed; a restart before the signal gives the close up (notice, nothing ended, copy `unknown`), one
after it finishes once the agent ended with no second signal; `pane.tabs`; `aio exec panes clean`
(dry run, then close; a live agent kept). End to end (`pane-close.e2e.test.ts`, daemon and
`aio-exec` from source): `aio archive` ends the stub by SIGTERM and closes `w1:p2` only, the hook
event in the host log with `machine`, the transcript kept, unarchive and a message `--resume` in
`w1:p3`, `aio close`; a crashed stub's tab listed by `aio panes clean --dry-run` (nothing closed),
then closed, a person's tab in the same herdr never listed or closed. Protocol (`exec-wire.test.ts`):
the command, cid, answer, tab listing, error codes, the event.

**Failures, in short**: herdr down: refused, nothing done (a pending exit close waits for the next
start). Pane already gone: done. Process won't end: `closing`, then `close_failed process` after a
second wait, the tab left. Pane close fails: the agent has ended, the tab is left for `aio panes
clean`. Machine away: refused (`unreachable`), an archive still archives.

**Design review (2026-12-05), how each finding was taken.** (1) Taken: the own check needs the root
`shell_pid` to be the journaled pid, a journaled start time, and a command line that is the harness
or the launcher (`holdsPid`'s foreground match and a missing start no longer pass). (2) Taken: a
shell at the root is never ours, not even by default in the clean-up; the `idle` and `failed`
classes are gone (a failed start whose launcher waits for Enter is ours by its launcher; one whose
`exec` failed shows a shell and is kept). (3) Taken: `tab.done` journals herdr's server identity;
`exited` only on herdr's explicit flag and the same identity; herdr not answering is never "no
process". (4) Taken: identity is the terminal id plus the root process; the pane id comes from the
same snapshot; only `pane close`; a record without tab or terminal id is never closed; one close at
a time per server with a fresh list. (5) Taken (the first option): `close.sig` before each signal;
a restart gives up a close that has none. (6) Taken: SIGTERM, then a wait of `pane.closeWaitMs` (60
s) answered `closing` beyond it; SIGKILL only with `force` and a quiet transcript; a zombie counts
as ended. (7) Partly: the close runs on the binding's command order, typed input under way is
`session_busy`, a message during a pending close is refused, a launch waiting for its launcher is
called off first; **not taken**: refusing while the harness has live child processes, because
Claude Code's MCP servers are children of every session, so every close would be refused; SIGTERM
lets Claude Code end its background shells as `/exit` does, and what it does with them is in the
checks below. (8) Taken: a startup screen is `input_pending` unless `force` (the simpler of the two
options). (9) Taken: `session.closing` is written by the executor after the refusals, with `close`;
the host writes nothing before. (10) Taken: a terminal found again by its process is `tab.moved`;
a record goes only when a close finds its pane closed or gone. (11) Taken: only a clean exit (its
registry file removed) closes after the grace; a crash keeps its tab; §9 (b) stays open for the
owner. (12) Taken: a running agent whose session this host does not know is kept unless `--force`,
and listed. (13) Taken: one state directory per executor, its own lock (written above). (14)
Taken: the PL-9 text allows the resize of a split tab's other panes; `input_pending` replaces
`agent_blocked` for a close; a close the host did not hear back is `pending`.

**Code review (2026-12-05), how each finding was taken.** (1) Taken: a replay of
`session.archive`'s `opId` answers the receipt only and closes nothing (the session may have been
put back and started in a new tab since); a close runs only while the session is archived now. (2)
Taken: a forced close with no session following the agent reads its transcript's size from the
file (journaled uuid, the instance's Claude Code directories); a transcript still growing after 10
s gets no SIGKILL (`closing`), as PL-9 says. (3) Taken: with `tab` a live agent is refused
`session_busy` (a launcher is ended), `pane.tabs` marks an earlier start's live agent `closable:
false`, and the host sends `tab` only for those; the adopted-terminal check stays for closes
without `tab` (a `tab` names a start in the journal, never a hand's terminal, and the own check
proves it). (4) Taken: `aio panes clean --unknown` widens what is closed, `--force` only passes
refusals. (5) Taken: `pane.closeWaitMs` is at most 60 s and the host waits 150 s (above the
executor's worst case); `pending` says the close may still finish there. (6) Partly: an unknown or
revoked machine, or an earlier enrolment of it, is `unreachable`; a session with no binding row
there stays `not_running`, because rows are never deleted, so no open (and no tab) was ever sent
for it. (7) Taken as a notice: `session.closing` means a close began; when it then ends nothing
(the process not ours by then, an agent that does not end; a restart before the signal already had
one) a notice in the session says so; no new event type. (8) Taken: a close that ended nothing
(`step: "process"`, `abandoned`) is no reason for a later exit, which is an exit with its grace.
(9) Taken: `aio exec panes clean`'s unfinished closes tell no session at a restart; its
`--dry-run` reads with `Journal.read` (nothing cut, created or appended). (10) Taken: a tab herdr no
longer lists with nothing of ours running is forgotten (`tab.gone`) by `pane.tabs`, a close and
the standalone clean-up. (11) Taken: the own check's refusal is `detail.reason: "unproven"`,
`refused` in an archive's answer and said by the CLI and chat; (amended 2026-12-11, decision 68)
another hand's terminal is no refusal any more: its agent is ended and its tab kept. (12) Taken: `aio close` prints `<code>: <message>` on stderr. (13) **Not
taken**: a close cannot meet a launch under way, because both run on the binding's command order
(the close waits behind the open or message that launches); the cancel the first review asked
for was unreachable and is gone, and `closeRefusal` answers `session_busy` should a launch ever be
under way. The two notes (SIGKILL reaches only the one pid, so Claude Code's children may be
orphaned; "clean exit = registry file removed" unverified) are in the checks below.

**Checks still open** (herdr 0.9.3 and Claude Code, on a real machine): whether `pane list` says a
pane's process exited, and how; whether herdr keeps such a pane or removes it (the latter makes
the exit grace a no-op); whether closing a tab's last pane closes the tab; whether `session list`
gives a server id or pid and start; whether tab and pane ids are positional; how long Claude Code's
SessionEnd hooks run on SIGTERM, and what it does with background shells and MCP servers; whether
`/exit` and SIGTERM remove its registry file (`sessions/<pid>.json`) and a crash leaves it; that
an older session reader skips the unknown durable event type `session.closing` (rollback); what
happens to Claude Code's child processes (MCP servers, background shells) after a forced SIGKILL,
which reaches only the journaled pid.

**As built (2026-12-05).** Executor: `pane/close.ts` (the own check, `endProcess`, `closePane`),
`pane/clean.ts` (`aio exec panes clean`), `HostRuntime.paneClose` / `runClose` / `exitClose` /
`resumeCloses` / `paneTabs` in `bindings.ts`, `PaneSession.closeRefusal` and the `ended` / `moved`
hooks, `PaneHerdr.paneClose` / `serial` and the server identity, config `pane.closeExitedMs` /
`pane.closeWaitMs` (also in `executors.local.pane`). Host: `ExecutorHost.bindingByBid` /
`lastGen` / `abandonCommand`, `closeOnMachine` and `panesClean` in the executors module (its CLI
`aio panes`), `session.closing` through the executor filter (machine added), `Gateway.closeSession`
/ `withArchiveClose`, the frame in `local-server.ts`, `LocalClient.closeSession`, `aio close`,
`aio archive --keep-open --force`, `/close`, `/archive [--keep-open | --force]`. Not built:
`aio exec panes clean` through a running executor's socket (it refuses with exit 75 while one
runs); `opId` on `session.close` (a second close answers `not_running`); a refusal on live child
processes (above); anything on the hook point.

Rollback: revert, the executor first. An older executor lists no `pane.close`: the host answers
`unsupported` (`executor_too_old`) and an archive's close `refused`, nothing is closed, as before;
its journal reducer skips `close`, `close.sig`, `close.done`, `tab.moved`, `tab.gone` and the new `tab.done`
fields, and its allowlist refuses `pane close` again. Reverting the host: `session.close` is an
unknown frame, `session.archive.close` / `.force` are ignored (archive only), `aio close` and `aio
panes` are unknown commands, and `session.closing` events already in a log are an event type an
older reader skips **(check)**.

## 6. Proposed invariants (PL)

Added to docs/INVARIANTS.md with the increments that make them true:

- **PL-1** Placement never claims what is not known: a field the host cannot derive is omitted, never
  guessed; `machine` is a name; no absolute home path of any machine crosses the executor link or
  reaches a client (cwd shortened to `~`).
- **PL-2** A model's resolved settings exist only on the machine that runs the harness and in that
  harness's process environment and arguments: never in a frame, the log, the index, the executor
  journal, a listing, argv of agents-io's own processes, or a log line. Only names, the display fields
  and env **keys** leave the machine.
- **PL-3** agents-io never chooses a machine or a model: a session runs where its caller or its config
  says, and stays there (a later preset or model name never moves it to another machine); a name that
  does not resolve there is refused (`model_unknown` / `model_unavailable`), never replaced by another.
- **PL-4** A model or effort change applies from the next turn, never inside one; a same-kind change
  that needs a new process reopens the same native session (`resume`), and the session's caps say
  beforehand whether it can (`turn` / `reopen` / `none`); a change of harness kind happens only when
  the caller asks for a new context.
- **PL-5** `session.create` and `sessions.open` act at most once per `opId`, check before writing
  anything every refusable value that can be checked then (a value only an away or older machine can
  check is refused at the first open, `start_failed`, and the answer says `checked: false`), and pin
  agent, launch and placement in one transaction.
- **PL-6** The session index is rebuilt from the log plus the pin and launch tables: rebuilding gives
  the same rows for every session whose log is whole; trimming a log never removes its row.
- **PL-7** A native session is driven by at most one host session: a resume of a native id another
  host session is bound to is refused (`native_in_use`) by the host in the create transaction and by
  the executor at `open`; a resume whose holder cannot be checked is refused (`held_unknown`).
- **PL-8** A resolver can only choose a model: its arguments pass through a closed per-adapter
  allowlist, so it never sets permissions, tools, MCP or the system prompt, and never weakens
  `RunSpec.profile` or an isolated posture.
- **PL-9** agents-io starts an agent in a pane only by opening a new herdr tab on the machine that
  runs it, at most once per open, for a create that asked for a pane or took that machine's pane
  default, and only for a client that declared `session.pane` (or the CLI and chat paths), or (step
  1c) to start that pane session again after its agent exited, at most once per open (by the next
  input after it), after the held check (PL-7); after an executor or daemon restart it follows the
  same process again (pid and start time), never a second tab for it; it never
  moves, resizes, splits, focuses or closes a tab or pane, never starts a plain terminal, never gives
  herdr a command to run (no `agent.start`, no `resume_argv`), never starts a second process on a
  native id a live process holds, and sends keys only into a pane it bound (its own, or an adopted
  observed one) under OV-4 and OV-5, plus the one launch line into the tab it just opened. A model's
  settings and the harness's environment reach that harness only through the executor's local
  launcher: never through herdr, a shell line or the launcher's arguments (PL-2). (*Amended with
  §5.7, built:* it closes only panes of tabs it opened itself, after the own check; docs/INVARIANTS.md
  has the amended text.)
- **PL-10** (added with §4.5 step 1, another machine's with step 2) A listing of earlier sessions
  serves titles only to whom may read them (owners and hosts; another principal only the hosted
  sessions it holds, and no executor is asked for it), reads only metadata (each listed native
  file's first and last 64 KiB at most, never a transcript's body, on every machine), lists a native
  session a hosted one is bound to once (as hosted), and says what it left out (`partial`) instead
  of guessing.

## 7. Increments, in order of what a display needs first

1. **Placement** (§1.5): `SessionInfo.placement` (flat model fields), `session.placed`, the index
   (with `profile`, `mode`; migration from pin, launch and `run:<key>`; kept across trimming),
   `machines` (local child merged into `local`; observed `pane`, `nativeId`, `modelId`),
   `KernelContext.placement`, `aio sessions` column, `aio executor list --json`, `/status` line.
   Needs the caps increment's `client.features` and `sessions --json`.
2. **Create, own config** (§2.6 step 1): `session.create` with `machine`, `cwd`, `harness`, config
   names (including a machine's `instance:<target>`), the codes and `ClientResultFrame.error.detail`,
   per-session remote placement `@<machine>/<target>` and placed-session name mapping,
   `KernelRunOverrides.named`, executor `q`/`qr` with `query` and `place.check` for cwd (unchecked
   fallback), `models` (config source), `KernelContext.sessions.create` / `.models.list`, `aio new`,
   `aio models`, `/new` flags, `/model list`.
3. **A pane, read only** (§5.6 steps 1a-1c, one PR each): 1a, executor feature `pane`, a new herdr
   tab with the terminal UI on the chosen model and the executor's session id, launched with
   agents-io's environment and bound from the launcher's report, startup screens as `waiting`; events
   from the transcript; the first message as its initial prompt; `session.create.pane` (opt-in), the
   codes, `aio new --pane`. 1b, `placement.hosting` / `.pane`, `machines[].pane`, `pane.default`,
   `/new --pane`, `/status`, `local` through pane-only instances. 1c, exit, start again in a new tab,
   the held check before any new tab, herdr and executor restarts. Then **input, and the pane
   default** (§5.6 step 2) when observe-only increment 4 lands, and **cards and stop** (§5.6 step 3)
   with its increment 5; Codex panes last (§5.6 step 4).
4. **Model source** (§2.6 step 2): `ModuleManifest.models` on the host, the `models` section and
   `aio exec models set` on executors, `namedModel` on `open` / `startTurn`, the per-binding cache,
   the argument allowlist (#PL-8), the harness seam, `model_source_failed`, `reopen_needed`. From here
   a display's catalog names work end to end (a pane's launcher carries the resolved settings).
5. **Run config** (§3.5): `session.config` frames (with `mode`, `presets`), caps fields,
   `config.changed`, `control` and `runConfig.set` through one function, `model_other_harness` and
   `newContext`, `/model` `/effort` `/preset` `/plan` aligned, `aio model` `aio effort`; then the
   reopen path (local digest cache with model and effort for ACP; remote `place.check` `process`).
6. **Past sessions, listing** (§4.5 steps 1-2), `KernelContext.sessions.past`.
7. **Past sessions, opening** (§4.5 step 3): after observe-only §10.5 and §10.8; `native_in_use`
   (#PL-7), the held check with `held_unknown`, the import, `readPast` / `past.read` paging,
   `KernelContext.sessions.open`.

Steps 3, 5 and 6 do not depend on 4 (config-source names work without a resolver) and can go in
parallel with it; step 5's remote reopen for catalog names needs 4. Step 3 needs step 2 only; its
input and cards follow observe-only's increments 4 and 5. Each is one PR with its docs:
docs/HOSTS.md §4 (frames, the §4.5 changelog: the `control` answer change, `SessionLaunch` fields,
`ClientResultFrame.error.detail`), the executor section (`q`/`qr`, features, `namedModel`,
`ExecOpenValue.cwd`, `native_in_use`, the `pane` feature, `open.pane`, the pane errors),
docs/CHANNELS.md (`/new` flags including `--pane`, `/model list`, `/past`), the config reference
(`models`, `pane`, `sessionParams.machines` / `.models` / `.panes`), docs/INVARIANTS.md (PL-9 with
step 3), observe-only §8.4 (pane-only instances, with §5.6 step 1b), this page's status line.

## 8. Not adopted

- **Picking a machine or a model for the caller** ("first ready", failover, "where is this model
  ready" across machines): scheduling (PL-3). A display or a scheduler asks `models` per machine.
- **Storing or syncing a catalog**: the catalog stays the display's; agents-io keeps names.
- **Settings or keys from the host**: the host never sends env, args or keys for a model; a host-side
  catalog would put a key on the wire (R14, host-executor §4.8).
- **Passing a resolver's arguments through unchecked**: they could weaken the posture (PL-8).
- **A live terminal stream of a pane**: the display's node (observe-only §9, OV-10); agents-io gives
  the pane id for the join.
- **Rename and archive of sessions**: a title is set at create; renaming is a separate feature.
- **Plain terminals from agents-io, agents from a display's node**: a plain terminal is the display's
  node's (its narrow `terminal.start`); an agent in a pane is agents-io's (§5). Neither starts the
  other's.
- **Arranging or reusing tabs**: agents-io opens a new tab and leaves layout and focus to the person
  and the display, and closing too except for its own tabs (§5.7); a restart after an exit opens another new tab rather than typing into the
  old one (§5.2).
- **herdr's `agent.start` and `agent prompt` for pane sessions**: `agent.start` runs only the kind's
  canonical executable and could take a model's settings only through herdr; `agent prompt` submits
  without the exact-box check (observe-only §5.2).
- **Hooks for pane sessions** (as `aio tui` uses): they would need a per-launch settings file with an
  endpoint on that machine; the transcript and screen cards serve hand-started and pane-hosted
  agents alike. Revisit if screen cards prove too coarse for approvals.

## 9. Open questions for the owner

- **Owner's cwd on the host machine** (§2.2): any existing directory for an owner's own create
  (recommended, function first), or the agent's `sessionParams.cwdRoots` as for hosts.
- **Name lookup and strictness** (§2.3, §3.3): a bare name looks in the resolver before presets, and
  a bare unknown name is `model_unknown` for frames but `id:<name>` in chat, so the same input does
  different things in a display and in a chat. Alternatives: presets before the resolver; strict
  everywhere once a resolver is configured; lenient everywhere with the answer saying "passed as an
  id".
- **OV-8 amendment** (§4.2): titles and transcript pages of not-hosted native sessions cross the link
  on an owner's explicit listing or paging. **Decided (owner, 2026-12-05)**: they may cross the
  executor link only in a `qr` answer to a `past.list` (or later `past.read`) query the host sent for
  an owner, host or console reader (or a display plugin's request the owner's identity covers: the
  caller must already be allowed native sessions by `sessions.past`'s own rule); never written to
  the host's log, index or journal; the pushed `observed` list still carries no titles. Written into
  docs/INVARIANTS.md OV-8 with §4.5 step 2.
- **Resume without observe** (§4.2): refusing `held_unknown` when a machine has no observe is the
  safe default; the alternative is a forced resume flag for the owner.
- **A driven session's terminal view on another machine**: `tui.attach` answers only for local
  sessions today (`gateway.ts:4576-4600`); a display that wants the harness's own TUI of a remote
  session in a pane needs it run on that machine (an executor op, or the display's node running the
  command `tui.attach` returns). §5 answers it for a session **created** in a pane (by the ruling:
  agents-io's executor starts it, not the display's node); moving an existing headless session into a
  pane (close the headless binding, start the terminal UI with `--resume` in a new tab) is not
  designed yet.
- **When the pane default starts** (§5.3): by the ruling, a create that names a machine where herdr
  answers runs in a new tab there (a caller says `--headless`, a machine's owner `pane.default:
  headless`). Recommended: the default takes effect with §5.6 step 2 (pane input), so that a create
  from the CLI or a chat is never read only by default; the alternative is from step 1a, accepting
  read-only sessions (typing only in the tab) until step 2.
- **An explicit pane where herdr is down** (§5.3): `pane: true` / `--pane` falls back to headless and
  says so (`paneSkipped`; recommended, as the ruling says "without herdr, headless"), and
  `"required"` / `--pane-required` refuses; the alternative is that `--pane` refuses.
- **The first message in argv** (§5.2): visible through `ps` and herdr `pane process-info` to users
  of that machine while the terminal UI runs. Accepted as conversation content on the machine that
  runs it (recommended); the alternative is to start without it and type it through pane input,
  which needs §5.6 step 2.
- **Who may type into a pane-hosted session** (§5.2): owners only, as for observed sessions
  (recommended: it types into a terminal on someone's screen), or whoever the agent's policy lets
  send input.
- **After an exit** (§5.2): a new tab with `--resume` (recommended; the old tab ends with the agent,
  since its shell `exec`'d into it), after the held check, binding a process that already holds the
  id instead of starting a second one.
- **Closing (§5.7; built with the recommended answers, each easy to change)**, for the owner: (a) who may close, or archive and so close, a tab on the
  person's screen: as PL-11 (owners, host connections and the session's holder, so a display's
  plugin may close the tabs of the sessions it holds; recommended), or owners only; (b) the exit
  grace, 10 s by default, and failed starts keeping their tab until a close or the clean-up
  (recommended: their screen says why), or closing those after the grace too; (c) `--force`
  discarding text a person left in the input box (recommended: one flag that also stops a running
  turn), or a running turn only, never typed text.
