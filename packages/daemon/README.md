# @agents-io/daemon (`aio`)

The agents-io daemon and its CLI. `aio serve` runs everything in one long-lived
process: channels (Lark, mail, JSONL bridges, in-process plugin modules), the binding-table router, one lane
per session, the hub (SQLite session log), compositors + outbox, the host MCP
output tools, watches, the durable host inbound queue, and a local Unix socket
that speaks both the client frames (`packages/protocol/src/client.ts`) and the
host frames (`packages/protocol/src/host.ts`, spec in `docs/HOSTS.md`).

This package is the composition root: `src/bundle.ts` registers the built-in channel types,
harness kinds and feature modules (the module packages under `channel/` and `harness/`, and the
feature modules in `src/`), on the kernel, `@agents-io/kernel` (`packages/kernel`: the gateway,
config resolution, the module host and registries, the local socket, the host and client
protocol, records, the seam to the console), which depends on no module package, and wires in
the console, `@agents-io/console` (`packages/console`: the admin HTTP API and `/ws`, config
editing), which depends on the protocol and the kernel only. The package's API is the kernel's
and the console's, with the built-in registries as the defaults where theirs are empty and the
console served by the gateway (`src/defaults.ts`), and the built-in modules ("Library" below).

It grew out of `examples/dev-gateway`; that example is now a thin `aio-dev`
wrapper around this CLI.

From a clone, after `pnpm install && pnpm build`, `aio` is `node packages/daemon/dist/cli.js`
(the build does not put it on `PATH`; in an interactive shell,
`alias aio="node $PWD/packages/daemon/dist/cli.js"`). The repository README's quick start runs
it with a stub agent and no account (`examples/quickstart/`).

## Configuration (`aio.config.json`)

`--config <path>`, `$AIO_CONFIG`, or `./aio.config.json`. Everything from the dev
gateway still applies (harness instances, channels, `policy`, `watches`, `local`;
see `docs/E2E.md` §0). New:

```jsonc
{
  "presets": {                          // harness instance + model + effort; `/preset <name>` switches a session
    "codex-high": { "harness": "codex", "model": "gpt-6-sol", "effort": "high" },
    "claude":     { "harness": "claude", "model": "opus", "description": "for reviews" }
  },
  "agents": {
    "assistant": { "harness": "claude" },                                   // interactive (default mode)
    "helper":    { "harness": "claude", "model": "opus", "cwd": "~/work", "instructionsFile": "helper.md" },
    "coder":     { "preset": "codex-high", "cwd": "~/repos" },               // harness, model, effort from the preset
    "executor":  { "harness": "codex", "mode": "task", "profile": "bypass", "tools": false }
  },
  "defaultAgent": "assistant",          // default: the first interactive agent
  "bindings": [                         // the local binding table (docs/HOSTS.md §2)
    { "id": "owner-dm", "match": { "conversationKind": "dm", "labels": ["owner"] }, "on": "dispatch", "agent": "assistant", "session": "main" },
    { "id": "clicks",   "match": { "actionPrefix": "myhost:" }, "on": "host" }
  ],
  "identities": [                       // identity map entries next to policy.owners
    { "channel": "lark-bot", "channelUserId": "ou_x", "principal": "member-7", "labels": ["team"] }
  ]
}
```

- A **preset** names a harness instance with its `model` and `effort` (and a
  `description` for `/preset`); unset ones come from the instance's `run`. An agent
  gives either `harness` or `preset` (its own `model` / `effort` still win over the
  preset's). In a chat the owner lists them with `/preset` and switches the current
  session (topic) with `/preset <name>` from the next turn, dropping what `/model` and
  `/effort` set there; `/preset default` goes back to the agent's own. Another instance
  opens its own harness session (it has not seen what was said on the previous one;
  switching back resumes that one) with the agent's cwd, instructions and tools; the
  permission profile does not change with the preset. `default` is not a preset name.
  See `docs/E2E.md` (预设). The chat commands that change what a session runs (`/agent`,
  `/preset`, `/model`, `/effort`, `/plan`, `/bypass`, `/compact`) are the built-in module
  `owner-commands`, on unless `ownerCommands: { "enabled": false }` (then they are ordinary
  messages); what they set is the daemon's. The presets themselves are the built-in module
  `presets` (its section is `presets`, as always), which the daemon asks what a preset gives
  ("Feature modules" below); a build without it has no presets.
- An **agent** is a named run configuration: harness instance (or `preset`), `model`, `effort`,
  `profile`, `cwd`, `tools` (mount the host MCP output tools; default top-level
  `outputTools`, which defaults to **false** since 2026-10-11: turn tools on per
  agent with `"tools": true`, or for all agents with `"outputTools": true`; the watch, live and
  topic tools are built-in modules, each group on unless its section says so:
  `watchTools` / `liveTools` / `topicTools: { "enabled": false }`), `instructionsFile` (Claude: appended to the preset system
  prompt; Codex: developer instructions), `mode`. Without `instructionsFile` the
  harness keeps its own system prompt (Claude Code's preset, Codex's base instructions).
- `mode: "task"` agents only run through `run.start` / `aio run`. A binding (config
  or host-pushed, including a callout's `onFailure`) that targets one is rejected
  when the config loads.
- Without `agents` there is one agent, `default`, on the default instance; without
  `bindings` the owners-based default table (`ownersTable`) routes to the default
  agent, as the dev gateway did. The default agent keeps bare route-key session
  keys; other agents' sessions are `<agent>:<channel>:<account>:<conversation>` (or
  `<agent>:main`). Each session remembers its agent. If that agent is later
  removed or renamed (or becomes a task agent), the session fails closed: every
  input is refused with `agent_unavailable` (a client command's error code, a
  `notice` and `input.rejected` in the session log, one short message on the
  channel route when the message was addressed to the agent — observe-only
  `context` deliveries stay silent there — and `rejected: { code }` on the rule in
  `explain`). Other client commands (interrupt, resolve, control) fail with the
  same code and write nothing. It never falls back to the agent its key's prefix
  names or to the default agent. The only way to continue such a session is to
  configure that agent again (as an interactive agent); there is no command yet
  to retire or re-pin it.
- **Channel entries** (`channels[]`): `lark-bot`, `mail`, `bridge` (out-of-process,
  JSONL stdio, any language, no blob store) and `module` (in-process plugin:
  `{ "type": "module", "module": "../my-channel", "export": "createChannel",
  "account": "lan", "config": { "token": "env:MY_TOKEN" } }`). `module` is a path
  relative to the config file (a package directory or a `.js` / `.mjs` file) or a bare
  specifier; the module exports a `ChannelFactory` (`@agents-io/protocol`) as
  `createChannel` (or `default`), or a `ChannelModule` descriptor: then, as `aio serve`
  imports the config's module files before it resolves the config (`loadConfigModules`), its
  `entry` checks the entry's `config` (closed), its `resolve` resolves it (what it returns is the
  `config`, never the entry's own keys such as `evidence`), its `validateAll` gets the entries
  naming its file and export, its `isCredential` / `credentialHint` / `implicitEnv` answer for
  paths under `config` (the console keeps the marks of the descriptor the daemon's start imported
  for an entry whose file is gone or resolves elsewhere now), its `create` gets the resolved
  `config` with the entry's `account` and a `stateDir` named by the entry's `module` as written
  and its export (`<dataDir>/channels/module.<account>/<the first 16 hex digits of the SHA-256 of
  the JSON ["<module>", <export or null>]>`, a path `module` made absolute against the config
  file's directory and normalized, a bare specifier as written: the same after a restart and an
  upgrade of the package, which moves the file it resolves to; another `module` or export names
  another; its entries on one account written alike share it, which its `validateAll` can refuse), and
  its `admin` routes, schemas and `mount` are served (an `admin.console` fails the load: the
  console section is checked before module files are imported; its `type`, `ids`, `owner`,
  `idOf` are not read). A config resolved without importing them first builds a factory as
  before, and fails the start for a descriptor. It runs in the daemon's process with the blob
  store, so load only code you trust. Two channels with the same (id, account)
  fail the start. See `docs/CHANNELS.md` §5. The four are the channel types the
  composition root registers (`src/bundle.ts`): each is a `ChannelModule`
  (`@agents-io/protocol`, `channel-module.ts`) that owns its keys, how they resolve
  (`env:` substitution, paths, Lark's `LARK_APP_*` fallback), the rules across its
  entries (several Lark bots, one bridge program per channel id), which of its strings
  are credentials (`x-credential`, `isCredential`; the console's advice about a literal one,
  `credentialHint`), who owns its channel ids and how its
  adapter is built. `lark-bot`, `mail` and `bridge` are in their packages
  (`channel/*/src/module.ts`); `module` is the kernel's (`packages/kernel/src/module-channel.ts`, `moduleChannelModule`).
  The bundle also says which types' adapters are trusted with their caps' evidence
  without an `evidence` grant (lark-bot, mail). The daemon's config code, its gateway and
  its console name no type: what a type adds to the console (lark-bot's `/api/bots/lark`
  and `console.larkBotCommand`) is its own `ChannelModule.admin` contribution.
- **Feature modules of someone else's** (`modules[]`): `{ "use": "module", "module":
  "./my-feature.mjs", "export": "manifest", "config": { … } }`, an ES module exporting a
  `ModuleManifest` (`@agents-io/protocol`; `export` default `manifest`, else `default`; a named one
  never falls back; `module` resolves like a module channel's). `aio serve` imports each before it
  resolves the config (`loadConfigModules`) and registers it after the built-in modules, in file
  order, with origin `module`; its settings are its entry's `config` (`enabled` and the keys of
  its `config.schema`, closed; through its `resolve`, `ctx.where` `modules[<i>].config`;
  `enabled: false` turns it off, no `config` leaves it on; its `config.section` and `aliases` are
  not read in the file). See "Feature modules". A config resolved without importing them (a
  client reading the file: `aio send`, `aio attach`) loads, an agent's `tools` list then being
  taken as written, but `Gateway.start` refuses it, naming the entry.
  A package of this kind in this repository lives under `plugin/*`: no other package depends on it
  (`scripts/boundaries.json` role `plugin`) and it is loaded only through such an entry. An
  out-of-tree frontend plugin, built in its own repository against `@agents-io/protocol`, is
  loaded the same way.
- **Harness instances** (`harnesses.<name>`, `use`: `claude-code`, `codex`, `bridge`, `acp`,
  `remote` or `module`; see `docs/E2E.md` §0). `claude-code`, `codex`, `bridge`, `acp` and `remote` are the harness kinds the
  daemon's composition root registers (`src/bundle.ts`): each is a `HarnessModule`
  (`@agents-io/protocol`, `harness-module.ts`) in its own package (`harness/*/src/module.ts`)
  that owns its keys, its section of the older `harness` block, its default model and
  `AGENTS_IO_LIVE_*_MODEL` variable, its config-dir variable (`sessionParams.envPathRoots`),
  its rules across instances (Codex: no two share a `stateDir`) and how its adapter is built;
  the daemon's config code, its construction of adapters and its gateway name no kind. A
  `module` entry's module exports a `HarnessFactory`
  (`@agents-io/protocol`), or a `HarnessModule` (its `schema` checks the entry's `config` at
  start, its `create` gets the factory's init plus `launch` = that config, the instance's `env`
  and `profiles`; its `declares` is what its adapters declare where they say nothing themselves,
  each member the adapter's own first, checked at start like the adapter's; its `cli` adds
  commands to the CLI, see "CLI"; its `admin` is not used: what a kind adds to the console is a
  registered kind's, see "Console API"); the adapter it returns serves every session of the instance.
  Stop and restart follow what the adapter declares, built-in or module alike
  (`HarnessAdapter` in `packages/protocol/src/harness.ts`): with `detach()` its lanes are
  detached at stop (a running turn stays open in the log) and `detach()` is called once;
  without it its sessions are closed and then `dispose()` is called, when it has one.
  With `adopts: true` (static) a restarted daemon reopens the sessions left mid-turn so
  the harness can adopt the turn; otherwise such a turn is settled ambiguous
  (`host_restarted`) at start without opening the harness. Every loaded module instance
  gets these calls at stop, whether or not a session or task run used it; an adapter
  object that several instances share gets each call once. Codex declares `detach` on
  both transports and `adopts` on a Unix socket only; Claude Code declares none.
  Chat commands, `/status` and `session.compact` read the adapter's other static
  declarations, never the instance's kind: `compact: { command }` (a turn whose one input
  is that native command compacts the context: `/compact` and `session.compact` send it;
  Claude Code declares `/compact`), `modes: ['plan']` (`/plan`, the Plan line of `/status`;
  Codex), `ownerProfileSwitch: true` (`/bypass`; Codex only, although Claude Code maps
  `bypass` too) and `displayName` (how replies name the harness, e.g. "/plan is available
  only on Codex"; else the instance name). Without them those commands answer that they are
  unavailable; when no configured instance declares `modes` / `ownerProfileSwitch`, the reply
  names the registered kinds that do (`HarnessModule.declares`), so a deployment with only Claude
  Code configured still hears "/plan is available only on Codex". An instance that is unavailable
  for now (an `env:` reference is not set) answers with what its adapter will declare once it is
  available (built from the config only to read them), as before. Deprecated, kept for one
  release: an adapter the embedder passes (`GatewayOptions.harness`, or one `buildHarness`
  returns) that declares none of these four gets its instance kind's (`HarnessModule.declares`;
  see "What changed for embedders with core-slimming G3"). `adopts` of an instance unavailable for
  now is read the same way: its session left mid-turn is reopened, which fails, so the turn stays
  open in the log for a later start to adopt. `ephemeralOpen: true` (Codex): the
  daemon runs a module's ephemeral turns on it (`KernelLaneHarness.ephemeralTurn`, "Feature
  modules" below; the topic titles module `topic-title` is one); the open options it sends are
  Codex's shape.
  A launched session's env (decision 7) reaches the harness as its adapter declares
  (`sessionEnv`): `'open'` (the default; Claude Code) puts it in the open args;
  `'own-process'` (Codex over stdio) runs the session on the adapter `ownProcess({ env, cwd })`
  returns, disposed when the session's lane closes; `{ refused }` (Codex on a Unix socket:
  "a shared Codex app-server (unix transport)") refuses a launch with env
  (`launch_unsupported`), a cwd alone is fine. `sessionEnv` governs a launched session's env
  only: a module harness's opens (also those on an adapter its `ownProcess` returned) always
  carry the instance's `env` in the open args, with a task run's env over it. An instance that
  is unavailable for now (an `env:` reference is not set) answers as it will once it is
  available; a module one, whose
  factory never ran, cannot say, so a launch with env is refused too (`launch_unsupported`,
  saying why it is unavailable). A task run always gets a process of its own
  when the adapter has `ownProcess` (the run's env joins the instance's, under its configured
  config dir). The agent's instructions arrive as `HarnessOpenArgs.instructions` (Claude Code
  appends them to its preset system prompt, Codex sends them as developer instructions); a
  module harness also gets them as `options.developerInstructions` for now. A module's factory
  gets a read-only view of the daemon's blob store (`init.blobs`: `stat` / `get` and nothing
  else, each usable detached), which the built-in adapters resolve media inputs with too
  (Claude Code's 3.75 MB inline image limit lives in its package); resolvers given in the open
  options win. What the factory returns is checked before the daemon starts: a static
  declaration or lifecycle member of the wrong type (`modes` that is not an array of `'plan'`,
  `sessionEnv` that is `null` or an unknown string, `compact` without a `command`, a `detach` or
  `nativeClient` that is not a function, …) fails the start, naming the instance and the member.
  The harness's own terminal UI comes onto a session (`aio tui`, `tui.attach`, decision 15) as
  the adapter declares (`attach`, static): `'join'` (the default; Codex) answers how its TUI
  joins the open session as one more client (`nativeClient`); `'takeover'` (Claude Code) hands
  the session to it (`takeover`, which it then needs). An instance that is unavailable for now
  (an `env:` reference that is not set) declares as it will once it is available: its adapter is
  built from the config as it stands only for that (never opened, not kept), so a Claude Code
  terminal still takes the session over. For a takeover the daemon refuses a second
  attach while one is connected (`conflict`), releases the session's binding once its lane is
  idle (`busy` if a turn still runs), picks the session's native id on the instance (resumed) or
  a new one, opens the session on the takeover's `harness`, which stands in for the instance
  until the terminal leaves, and answers the takeover's `launch()`; `/status` says "a terminal
  UI holds this session" while it is connected, and stopping ends every takeover first (an `end`
  that throws or rejects is logged, never thrown, like `detach` / `dispose`). The
  takeover gets a directory for its files (`<dataDir>/tui`), the CLI's path for helpers its
  terminal starts (`aio <command>` runs a command a built-in kind adds, `HarnessModule.cli`:
  Claude Code's `tui-bridge`), the daemon's config file (`config`: a `use: "module"` kind's
  commands are found through it, `aio --config <file> <command>`) and local paths of stored files.
  A `bridge` instance (`command`, `args`, `config`; `@agents-io/harness-jsonl-bridge`) is a
  harness in another process, any language, spoken to over JSONL stdio (`docs/HOSTS.md` §4.8).
  Its program says what it declares in its answer to `probe` (`declares`: the static members
  above; `methods`: `detach`), so the daemon starts it and probes it at start, before it reads any
  declaration (`HarnessModule.probeAtStart`); a hello of the wrong shape, one declaring
  `attach: 'takeover'` (the bridge carries no takeover) or a program that cannot be run fails the
  start, naming the instance and the member. From then on it is treated as any adapter: its
  declarations reach the commands, `detach` / `adopts` decide stop and restart (without `detach`
  its sessions are closed and the program shut down), its program reads the blob store
  (`blob.stat` / `blob.get`, the same read-only view), `sessionEnv: 'own-process'` gives a
  launched session a copy of the program of its own, and a task run always runs on one. An
  instance unavailable for now is not started and declares nothing.
  An `acp` instance (`command`, `args`, `mcp`, `flavor`, `planMode`, `compact`, `displayName`,
  `elicitation`, `authMethod`; `profiles` whose entries name only a session `mode`: without one,
  `bypass` runs in the mode the session opened in and every other profile, `restricted` among
  them, in the agent's mode that asks before it acts (its flavor's `restrictedMode`, generic
  `default`), or does not start when the agent offers none;
  `@agents-io/harness-acp`) is any Agent Client Protocol agent, the daemon its ACP client over
  stdio (`docs/HOSTS.md` §4.10, `harness/acp/README.md`). It is started on first use, not at the
  daemon's start; what it can do comes from its `initialize` answer and each session's
  `session/new` / `session/load` answer (no steer, `session/cancel`, permission requests, form
  questions, `session/load` to resume, Plan mode from its session modes, compaction from the
  commands it advertises); it never adopts a turn, so at stop its sessions close and the next input
  resumes with `session/load`. One process serves the instance's sessions; a launched session's
  env and a task run get one of their own (`sessionEnv: 'own-process'`).
- **Live (realtime voice, decision 11)**: a Codex instance with `"live": true` opts
  its app-server connection into Codex's experimental realtime API. Agents on it
  (with `tools`) get `live_join { target, channel?, instructions?, voice? }`,
  `live_say { text }` and `live_leave` while some running channel implements
  `ChannelAdapter.openLive` (none of the public lark-bot, mail and bridge does: a deployment
  with only those has no `live_*`; checked at every request to the tool endpoint, so a channel
  that comes up later brings them on the harness's next `tools/list`), and `live_say` /
  `live_leave` also while a live runs (one outlives its channel when that is removed or its
  `start` ends, and is still spoken in and left). That channel
  (e.g. a meeting) provides the media peer, the session's
  Codex thread answers it with realtime v3 over WebRTC, and the audio flows between
  them, never through the daemon. What people say there is delegated by the voice
  into turns of the same session (same permissions as its text turns; inputs carry
  `live=true`, no principal). See `docs/CHANNELS.md` §7a.
- Interactive turns plan `{ harness, model, effort }` from the agent (or the preset
  `/preset` set for the session); the profile is the agent's `profile`, else the
  policy's (owners only → `bypass`). Task runs use the agent's `profile`, default
  `restricted`.
- Default `dataDir` is `~/.agents-io/aio`; the socket defaults to
  `<dataDir>/run/aio.sock` (directory 0700, socket 0600).

## Host connection

`aio serve` writes a fresh host token to `<socket>.token` (0600) at every start and
removes it at stop. For a token that stays the same across restarts, set
`host.tokenFile` in the config (relative to the config file) or pass
`aio serve --token-file <path>` (wins): the file is read when it exists (it must be a
regular file of this user, not accessible to group / others, in a directory others
cannot write, holding at least 16 characters without whitespace; otherwise the daemon
does not start), else a fresh token is generated and written there (0600, a missing
directory is created 0700). It is still copied to `<socket>.token` for the CLI; the
daemon never removes or rotates the operator's file. A connection sends `host.hello { token, name, consumer?, callouts? }`
before any host frame; after it, the connection's client frames carry the origin
`{ kind: "system", principal: "host:<name>" }`. The host token is the admin credential.
With `backends` configured, `token` may instead be a backend's key (`aio backend key <id>`):
that connection is `backend:<id>`, sees only the queue items routed to it (a binding's
`to`), may deliver only where it received input or the admin registered a route, speaks a
whitelist of host frames and no client frame, and never takes the host role
(docs/HOSTS.md §4.12; INVARIANTS PB-1 to PB-3). Media goes over three host frames,
`blob.stat` / `blob.get` / `blob.put` (feature `blobs`, at most 1 MiB of bytes per frame:
ranged reads, uploads in parts; docs/HOSTS.md §4.13, INVARIANTS PB-6): the host token
reads and writes the daemon's blob store (`blobs.dir`); a backend's key reads only the
media of the items routed to it and its own uploads, which are staged apart from the
store in `<blobs.dir>/uploads/<backend>/` (0700 / 0600, a quota per backend, deleted
24 h after the upload) and copied into the store when attached to a `deliver` (each
upload once, at most 32 attachments per message). A binding with `on: "host"` may carry
an opaque `tag` that is copied to the queue item (`InboundItem.tag`, feature
`binding.tag`); a `tag` key on a rule that never queues for the host is ignored.

With `backends.<id>.intakeOnly: true` (default false), the write key is
limited to hello, reading, recording receipts and acknowledging its own
queue. See [inbound receipts](../../docs/INBOUND-RECEIPTS.md) for configuration
and the exact consumer name.

A backend's key has one of two levels (feature `backends.access`; docs/HOSTS.md §4.12,
INVARIANTS PB-7), and a backend holds at most one key of each, issued, rotated and
revoked on its own. The **read-write** key (`aiob_…`, the default, everything above) is
the backend. The **read** key (`aio backend key <id> --read`, `aiobr_…`) is an observer of
that backend: its connection may say `host.hello` without `consumer`, look at the
backend's queue items with `inbound.read` (`after` + `waitMs` to follow them; it is not
a consumer: no cursor moves, nothing is registered, retention ignores it, so it has no
delivery guarantee), read the blobs the backend may read (`blob.stat`, `blob.get`) and,
where `backends.<id>.history` is on, `history.read`. Everything else answers `forbidden`
with the fixed text `this key is read-only`: `inbound.ack`, a hello that asks to consume
(with or without `takeover`), `deliver`, `deliver.update`, `message.ack`, `blob.put` and
every other host frame. Several read connections may be online next to the
backend's one push connection; they never take or disturb it. They are bounded, since
every waiting long-poll is woken by every append: at most 32 read connections that said
hello per backend, and at most 4 waiting long-polls (`inbound.read` with `waitMs`) per
read connection; one more answers `busy` (wait for an answer before asking again).
Read-write keys and the host token have no such bound. The hello answer says the
level (`backend.access: "read" | "readwrite"`) and lists only the features that level can
use (`blobs.read` instead of `blobs` for a read key). Rotating or revoking one level's
key closes the connections made with that key and leaves the other level alone. A daemon
that does not advertise `backends.access` ignores the level and would act on the
read-write key: `aio backend … --read` checks for the feature before it asks, and other
callers should check the `access` in the answer. Before going back to a daemon from
before key levels, revoke the read keys (`aio backend revoke <id> --read`): that daemon
does not know them, so it neither accepts nor removes them, and a backend taken out of
the config while it runs still has its old read key when the newer daemon is back.

- Any number of authenticated connections may use the request frames (the CLI's
  host commands are such connections). A connection whose hello sets `consumer`
  (push-consume the inbound queue) or any callout hook (`callouts`) becomes **the host**: at most
  one at a time (`host_connected` otherwise; a hello with `takeover: true` and the
  valid token replaces the current host instead: its connection is closed, the
  takeover logged, its unacked pushes go to the new host, and the result carries
  `replaced: { name }`; feature `host.takeover`). While it is connected the router's
  host table is active even with `onHostDown: "suspend"`, `route` callouts go to it,
  and runs whose own connection left report `run.ended` to it.
- `bindings.put` / `bindings.get`: the host table, persisted in the log's database
  (same version + content = no-op). `bindings.get` also returns the config table.
- `inbound` push: one item at a time; the consumer's cursor moves when the host
  answers `result { accepted: true }`; anything else (or no answer in 30 s) is
  retried; unacked items are pushed again after a reconnect.
- `inbound.read` / `inbound.ack`: pull (long-poll with `waitMs`, at most 5 min).
  Reads never move the cursor.
- `inbound.receipt` stores host observations on the existing owner IO item.
  See [inbound receipts](../../docs/INBOUND-RECEIPTS.md) for recording before ack,
  correcting an outcome and reading an original.
- `policy { hook: "route" }`: the callout of a rule with `callout`; the rule's
  `timeoutMs` and `onFailure` apply, and the outcome is in `explain`.
- `callouts` is `true` (= `["route"]`) or a list of hooks: `route`, `resolve`,
  `outbound` (unknown names are ignored; the hello result's `callouts` lists the
  granted ones). `policy { hook: "resolve", args: { request, ctx } }` is
  `Policy.resolve` (answer a `Resolver`); on timeout (`hostCallouts.resolve.timeoutMs`,
  default 3000), an error or a bad answer the local policy decides.
  `policy { hook: "outbound", args: { from, to } }` is `Policy.outbound` (answer
  `{ verdict }`); timeout (`hostCallouts.outbound.timeoutMs`, default 2000), error or
  a bad answer deny. Without a host that answers the hook, the local policy decides.
- `resolve { onBehalfOf }` (host connections only, and only with
  `policy.answerOnBehalf: true`, default false; otherwise `on_behalf_not_allowed`
  and the `resolve.onBehalfOf` feature is not advertised): answer a request as that
  principal. A `human` request still requires it among its `principals`; the log
  records `by: { kind, id: <principal>, via: "host:<name>" }`.
- `run.start`: only `mode: task` agents. A fresh session `run:<runId>`, its own
  harness adapter (Codex: its own app-server over stdio) with the request `env`
  over the instance's env, in the child process only (never logged, never on
  argv; the daemon also sets `AGENTS_IO_RUN_ID`).
  The input is the turn's content; the turn ends → `run.ended { status, exitCode,
  turnId, inputId, durationMs, usage }` (usage: the turn's `turn.completed.usage`)
  and the session closes. Every run's end is in its log (the daemon writes one when
  the harness left none), and `run.ended` is built from the log: `runId` is an
  idempotency key, and starting an ended run again answers `state: "ended"` with the
  same frame, also after a restart. `run.cancel` interrupts; `timeoutMs` interrupts
  and ends the run `timeout` (a `run_timeout` notice in its log); a stopping daemon
  interrupts it and it ends `interrupted` with `daemon_stopping` (a `run_stopping`
  notice); `observe.routes` renders the run on those routes through the compositors.
  A run left mid-turn by a previous daemon is settled `ambiguous` at start.
  `overrides { preset, model, effort, profile }` change this run's RunSpec only
  (the answer's `run`), or fail `bad_override`: a preset must be configured, and a
  `profile` / `preset` override needs a profile the run's instance defines or a
  built-in one (`bypass`, `restricted`). The default cwd stays the agent's (a preset
  does not move it). `inputId` names the run's input (unique:
  else `input_id_taken`); `correlation` is an opaque id kept on the input (never
  shown to the model) and echoed in `run.ended`; `explain <inputId>` shows the run.
  Features `run.overrides`, `run.ended.usage`, `run.correlation`.
  Exit codes: 0 completed, 1 failed, 3 ambiguous, 124 timed out, 130 interrupted.
- `deliver`: through the outbox, idempotent per `operationId` (also across
  restarts: settled deliveries are in the database). Value: the delivery record
  plus `duplicate`. When the outcome cannot be recorded after the send (the
  record, the outbound index and `delivery.settled` commit together; a full
  disk or an I/O error fails all three) the answer is `internal` with that
  error, the message may have gone out, and nothing is settled yet (`explain`
  of the operationId: `unknown_input`). The same `operationId` again is never
  sent: in the same process it settles `unknown` (`duplicate: false`, `error:
  "recording its outcome failed in this process (…); not resent"`); after a
  restart the start has settled it `unknown` (`duplicate: true`). Treat it as
  unknown; a new `operationId` may send it twice (INVARIANTS DL-1).
- `input.verify { channelRef }`: what the channel reported about that message's
  author (channel user id, display name, bot flag), its evidence, and the
  principal / labels the identity map stamped, per receiving account; `found:
  false` when the daemon never received it. Never a guess.
- `inbound.redispatch { cursor, agent?, session?, launch? }`: deliver a queued
  host-inbound item (one still in the queue, acked or not) to the session a
  `dispatch` rule for `agent` (default agent) with `session` (default
  `per-conversation`, or `{ key }`) would pick, as the input it was when it
  arrived: original origin (sender, principal, evidence, route), content, reply
  route and channel context, plus `channelContext.redispatchedBy`. The new input id
  is `<original>~r<cursor>`. `launch` is checked as in a callout answer. Idempotent
  per cursor: a second request answers the first outcome with `duplicate: true`
  (a failed delivery is not recorded, so another session may be tried). It does
  not ack the item. `explain` shows `redispatchOf` on the new input and
  `redispatched` on the original. Errors: `unknown_cursor`, `unknown_agent`,
  `not_interactive_agent`, `invalid_frame`, launch codes (`launch_conflict`, …),
  `agent_unavailable`.
- `explain { inputId }`: the persisted routing record.

## Client op ids (`client.opId`)

A client frame whose retry would act twice (a `command` frame with an `input` or `interrupt`
command, `topic.switch`, `watch.add`) may carry `opId` next to `id`: the client's id for that one
command, unique per principal (a UUID; 1-256 characters). The first time the command acts as
without it, and its answer, a refusal too, is kept in the `client_ops` table of the log's database
in the same transaction as the event that decided it (an input's `input.admitted` / `input.rejected`,
an interrupt's `input.cancelled`, the topic change and its `topic.changed`, the stored watch), or on
its own when it wrote none. The same `(principal, opId)` again (another connection, after a restart,
after the log was compacted; a retry while the first still acts waits for it) is answered with that
answer verbatim plus `replayed: true`, and nothing acts; the same `opId` on another frame type or
another session (a `topic.switch`'s conversation, a watch's target) is `op_id_conflict`. Answers to
such frames carry `opId`, and `seq` when the command wrote an event with its answer (for
`topic.switch`, in the session of `value.topic`): a subscription past it shows the command's effect.
An `interrupt` without `turnId` keeps the turn it resolved the first time before it acts; a retry
acts on that turn only (`stale_turn` once it ended), never on a later one. `stopped` and `internal`
answers are not kept. When the receipt itself cannot be written, the command answers `internal` and
the events kept with it roll back (the input is not admitted, the queue not cleared, no topic or
watch made, in the daemon's memory either), and a retry acts once (an input with its own `inputId`
is admitted then, not answered `duplicate`); a `steer` input is the exception: the harness has it
already, so it stays admitted (its turn settles it) and the retry, with no answer to get back, acts
again (a duplicate when the input carries its own `inputId`). Receipts are never deleted. Frames
without `opId` are unchanged; on other frames and commands `opId` is an unknown field. `host.hello`
lists the feature; `LocalClient.exchange` sends a frame and returns its whole result frame. Spec:
`docs/HOSTS.md` §4.7, INVARIANTS PR-3.

## Attention (`attention`)

What is pending in a session now, folded from its log (core-slimming G7): `Attention { state,
reasons, since, seq, turnId? }`. `state` is `needs_you` while a request whose resolver is `human`
is open, else `working` while a turn runs, inputs wait or the harness says it is `stalled`, else
`failed` when the last turn failed, else `idle`; `reasons` lists, in this order, the open human
requests (`requestId`, `requestKind`, `title`, `since`), the last turn's failure (`turnId`, its
`error.code`), `stalled`, the waiting inputs (`inputIds`, `since`). `since` is when the session
entered `state`; `seq` is the seq of the event that last changed the value (events that change
nothing leave it). It says what waits, never who to tell: badges and pushes are the host's. It is
on `SessionInfo` (the `sessions` frame, `GET /api/sessions`; the external MCP endpoint's
`sessions_list` leaves the requests' titles out), in the snapshot a subscription starts with, and
in the last column of `aio sessions`. A host whose role-taking `host.hello` has
`optIn: ["attention"]` (granted in the result's `optIn`) gets an `attention.changed { sessionKey,
attention }` frame for each change, once the events that changed it commit, in `seq` order per
session; nothing is kept while it is away (list `sessions` on reconnect). `host.hello` lists the
feature. The rules are pinned by language-neutral fixtures in
`packages/testkit/conformance/scenarios/attention/` (conformance scenarios, format:
`docs/design/conformance-fixtures/` §3.6). For
embedders: `Hub.onAttention(fn)` / `Hub.attention(key)`, `foldAttention` and `emptyAttention` from
`@agents-io/session`; a `SessionLog` of your own may implement `attention(key)` and fill
`SessionSnapshot.attention` (both optional: without them there is no attention and no frame).
Spec: `docs/HOSTS.md` §4.9, INVARIANTS LN-11.

## Console API (for web UIs)

`aio serve` also serves the console API of `packages/protocol/src/admin.ts`
(HTTP under `/api`, WebSocket `/ws`), so a web UI in another repo can be built
against the protocol alone. The console is its own package, `@agents-io/console`
(`packages/console`); this package's `Gateway.start` serves it (`GatewayOptions.consoleFactory`,
which an embedder of `@agents-io/kernel` gives itself). Channel types and harness kinds add to it
(`ChannelModule.admin`, `HarnessModule.admin`, an `AdminContribution` of
`packages/protocol/src/admin-module.ts`): keys of the `console` section, routes the console serves
after its own with the same auth and conventions, and what runs behind them (`mount`, with an
`AdminContext`: the module's console settings, the private directory `<dataDir>/provision`, the
config file as a `ConfigAccess`). The channel types' come first, then the harness kinds', each in
registration order; a route, console key or schema name belongs to one of them across both
registries. `adminEndpoints(channels, harnesses)` lists the core endpoints (`ADMIN_ENDPOINTS`),
then the channel types', then the harness kinds' (the built-in kinds contribute none). Lark bot provisioning (`/api/bots/lark`,
`console.larkBotCommand`) is the lark-bot module's (`larkBotAdmin` in
`channel/lark-bot/src/provision-admin.ts`): its schemas are
`channel/lark-bot/src/admin.ts` (`LARK_BOT_ADMIN_ENDPOINTS`, JSON Schemas in
`channel/lark-bot/schema/`) and its jobs `LarkBotJobs`
(`channel/lark-bot/src/provision.ts`). A daemon whose channel registry lacks
lark-bot does not serve `/api/bots/lark` (404 `not_found`, as any unknown route).

Moved (2026-11-23, core-slimming P0): `AdminLarkBotRequest`,
`AdminLarkBotStarted`, `AdminLarkBotJob` and `AdminLarkBotJobState` are no
longer exported by `@agents-io/protocol`, and `ADMIN_ENDPOINTS` lists only the
core endpoints; import them and `LARK_BOT_ADMIN_ENDPOINTS` from
`@agents-io/channel-lark-bot`. Their JSON Schemas moved from
`packages/protocol/schema/` to `channel/lark-bot/schema/`, content and `$id`
(`agents-io/v1/AdminLarkBot*`) unchanged. This package no longer re-exports
`LarkBotJobs`, `larkEnvNames`, `LarkBotJobsOptions` or `StartOutcome`: they are
`@agents-io/channel-lark-bot`'s, and `LarkBotJobsOptions` now takes a
`ProvisionConfig` (the daemon's `ConfigStore` is one), `envRefs` and a plain
log function. The HTTP API is unchanged on the wire. This package no longer exports
`runScenarios`, `SCENARIOS` or `e2eConfig` either: the real-platform scenarios (`aio e2e`) are the
private package `@agents-io/daemon-e2e` (`packages/daemon-e2e`) now, which exports them.

```jsonc
"console": {
  "enabled": true,            // default true for `aio serve`
  "host": "127.0.0.1",        // default; a non-loopback host is refused unless "allowRemote": true (then a warning at start)
  "port": 7464,               // 0: any free port; the URL is written to <socket>.console (0600) after a successful bind
  "allowedHosts": ["aio.lan"], // extra Host header names (LAN name/address); required with "host": "0.0.0.0" / "::" and allowRemote
  "origins": ["https://ui.example"],   // CORS for a separately hosted UI; none by default
  "uiUrl": "https://ui.example",       // where login links point (default: the console itself)
  "sessionTtlMs": 43200000,
  "larkBotCommand": ["npx", "-y", "github:Ghost-LZW/create-lark-bot#v0.2.4"],  // lark-bot's setting (its default)
  "heartbeat": { "intervalMs": 30000, "timeoutMs": 10000 },  // /ws ping; no answer in timeoutMs → closed (0 interval: off)
  "liveChannels": false       // true: channel changes written through the console start/stop channels at once
}
```

- **Auth**: `Authorization: Bearer <token>` with the host token (`<socket>.token`)
  or a console session token; for `/ws` from a browser the subprotocols
  `["agents-io.v1", "agents-io.bearer.<token>"]`; the session cookie
  (`aio_console_<instance id>`, random per daemon start, HttpOnly,
  SameSite=Strict, Path=/). Explicit credentials (header, then subprotocol) win
  over the cookie. Cookies are not port-scoped: the browser sends it to every
  server on that host name, whatever the port, and any of them could replay it.
  A session only works through the `Host` it logged in with, but non-browser
  clients and separately hosted UIs should keep the session token and send it
  as a bearer token or the subprotocol. `aio console-link` prints a
  one-time login URL (`<uiUrl>/#login=<token>`, 5 minutes, single use);
  `POST /api/login { loginToken }` exchanges it for a session (cookie + token).
  Missing, wrong or expired credentials → 401. Sessions live in memory (gone at
  restart). Login links are made with the host token only
  (`POST /api/login-link`); `aio console-link` first has the console answer
  `POST /api/console-proof { challenge }` with an HMAC keyed by the host token,
  so a stale `<socket>.console` pointing at someone else's listener never gets
  the token. The daemon removes that file at start, writes it only once bound,
  and removes it at stop.
- **Origins**: requests with an `Origin` that is neither the console's own nor in
  `origins` → 403; requests whose `Host` is not loopback, the configured
  (concrete) host or in `allowedHosts` → 403 (DNS rebinding). A wildcard bind is
  advertised as `http://127.0.0.1:<port>`. Bodies must be `application/json`.
- **Endpoints**: `GET /api/status`, `GET|PUT /api/config`,
  `POST /api/config/validate`, `GET /api/explain/:inputId`, `GET /api/queue`,
  `GET /api/sessions`, `GET /api/backends`, `POST /api/backends/:id/key`
  (`{ op: "issue" | "rotate" | "revoke", access?: "read" | "readwrite" }`, default the
  read-write key, the answer says which; an unknown backend 404, a second issue of the
  same level 409, an unknown level 400),
  `POST /api/backends/:id/forget`, and the channel types' (`POST /api/bots/lark`,
  `GET /api/bots/lark/:job` from lark-bot); `GET /` is a minimal page that completes
  a login link opened on the console itself.
- **Config**: credential fields follow the config schema: every value of an
  `env` map (harness instance, `mcpServers.<id>.env`, `settings.env`, bridge
  channel, codex `mcp_servers.<id>.env`), every header (`headers`,
  `http_headers`), codex `bearer_token`s, mail `imap|smtp.auth.pass` /
  `accessToken`, lark-bot `appSecret` / `encryptKey` / `verificationToken`, a
  bridge argument after a secret-looking flag, and in free-form parts any string
  under a secret-looking key. `GET` shows them only as `env:NAME` references or
  `<redacted>`, plus each referenced variable as set / unset (never its value), then each
  variable a channel entry's type says it reads without a reference (`ChannelModule.implicitEnv`,
  e.g. a module file's descriptor's), marked `implicit: true`.
  `PUT` (and `validate`) run the startup validation (`resolveConfig`, with the
  env file read afresh) as the next start would read the document: under `aio serve` the module
  files it names (`modules` entries, `type: "module"` channel files) are imported first, over the
  registries the daemon started from, so their schemas, `resolve`, `validateAll` and credential
  marks count for a file the daemon did not import at its start too (a file that does not import,
  or exports no manifest, is an issue naming the entry; importing a new file runs its top-level
  code in the daemon, as the next start would, and once per process); `GET` redacts and lists
  implicit variables with the same registries. A daemon that imports no module files of its config
  (an embedder giving only registries, no `importModules`) reads every document with its own
  registries, and a `modules` entry they lack is an error (its start would refuse it). `PUT`
  and `validate` keep stored values where a credential field says
  `<redacted>` (elsewhere the marker is an error), refuse new literals in
  credential fields (`inline_secret`, 422),
  honor `ifRevision` (409), and write atomically (temp + fsync + rename, 0600).
  The daemon does not reload: `applied: "restart"` unless the file is back to
  what it runs. With `liveChannels: true` the `channels` part is applied at once:
  entries new or changed (compared after env substitution) start, entries gone or
  changed stop (stops first), the rest keep running, and sessions already open
  render to the new ones; the answer's `channels` lists `started` / `stopped` /
  `failed`, and `applied` is `"live"` when nothing else differs (otherwise the
  rest still needs a restart). `started` means launched and not failed within a
  short grace (1 s); a bridge not connected, or a start that failed at once, is in
  `failed` (and `applied` stays `"restart"`); a failure an adapter only logs while
  retrying (lark-bot with bad credentials) shows in `GET /api/status` / the log
  only. The applied file is resolved, and new channels built, the same way (module files
  imported first): a `type: "module"` channel whose file the daemon did not import at its start
  starts live too, except when its descriptor adds admin routes the console did not mount at the
  start: that one is `failed` ("… restart the daemon to run it") until a restart. Off by default
  (docs/design/live-channels).
- **`/ws`**: exactly the local socket's frames. The server pings every
  `heartbeat.intervalMs`; a connection that answers neither with a pong nor any
  message within `heartbeat.timeoutMs` is terminated (logged), which frees the host
  role a half-open remote host held. Client frames carry the local
  principal with `via: "console"`, `adapter: "console"`; host frames work after
  `host.hello` with the host token. A backend's key (docs/HOSTS.md §4.12) is a third
  credential: it upgrades `/ws` and nothing else (every `/api/*` answers 403, it gets no
  login link). A connection upgraded with it takes no client frame, before `host.hello`
  or after, its `host.hello` must carry that same backend's key of the level it was
  upgraded with (a socket opened with the read key never becomes the backend), and it is
  closed when that key is rotated or revoked or the backend forgotten.
- **Lark bot provisioning**: `POST /api/bots/lark` runs `larkBotCommand` with
  `--qr-out <file> --json --write-env <env file> --name … --brand … --preset …`
  (`--avatar` from a `data:` URI, `--no-owner`, and `--env-prefix LARK_<ACCOUNT>_`
  for an `account` other than `default`; create-lark-bot ≥ 0.2.4); the job goes
  `starting` → `waiting_scan` (the QR file's content as `qr.payload`) →
  `configuring` → `succeeded` / `failed` / `expired`. A daemon runs one bot per
  channel account (decision 8). Credentials go only to the env file, under the
  account's names: `LARK_APP_ID` / `LARK_APP_SECRET` / `LARK_DOMAIN` for
  `default`, `LARK_PROJ_A_APP_ID` / … for `proj-a`; the job shows their `env:`
  references. On success the config gets a `lark-bot` channel for the account
  whose `config` references those names explicitly (unless `addChannel: false`)
  and the verified owner `lark-bot:<union_id>` in `policy.owners`; restart to
  start it, or, with `console.liveChannels`, the channel is started before the job
  turns `succeeded` (`result.channelStarted`, false with the reason in the message
  when its start failed at once; a new owner still needs the restart). One job at a time. Refused at start (409, also with `addChannel:
  false`, since the env file would be overwritten): a lark-bot channel with the
  same account, the target variables already set (env file or environment), or
  another channel reading them (`proj-a` and `proj_a` share names); a bad
  account name is 400. The scan may take minutes, so before writing, the config
  is checked again as it is then: the same account added meanwhile (`conflict`),
  the new app already run by a configured channel (`duplicate_app`), or a config
  that would not load (`config_invalid`, the `PUT` validation) fail the job and
  write nothing; the credentials stay in the env file, unreferenced, and the
  message names them (remove them by hand).

## Quiet notices between sessions

An agent can send `aio tell role:lead "build ready" --topic build-42 --body "Details for acceptance"`.
It stays available across restarts and role changes. Only add `--urgent` if the recipient should be
interrupted. A matching push listener may deliver ordinary notices immediately. Holds and listener
choices still apply to urgent notices.

Use `aio listen --summary [--json]` to preview unread tells by topic or sender
and pending quiet replies by `requestId` in forward order
(default 100). Use its numeric cursor to continue or check for arrivals. For individual subjects
newest first use `aio listen --summary --latest` (default 12) or MCP `listen_summary` with
`latest: true`. Keep `--latest` with its b-prefixed cursor to see earlier subjects. Both modes
accept `--limit` (1–100) and `--topic`, omit bodies and consume nothing. Use
`aio listen --once --item <id>` to claim a notice or reply, including an untagged reply.
Use `aio listen --once --for session --topic <id>` for all session events on that topic.
Pulling tells leaves replies pending. At a dependency or acceptance check, repeat
`aio listen --once --for tell` until empty. Add `--topic build-42` to select just that flow.
The session-bound MCP tools `agent_tell`, `listen_summary` and `listen_next` expose the same
operations under the existing agent tool configuration. Long messages and automatic answers keep
their original text. A preview or batch gives a `bodyRef` instead of expanding a long body. Run
`aio items --original <bodyRef>` to read it without a claim. In MCP, pass `bodyRef` as `item` to
`listen_next` to claim and read one message, then use any `bodyNext` as `bodyOffset` with that same item.
See [HOSTS §4.35](../../docs/HOSTS.md).

## External MCP endpoint (agents outside the daemon)

Off unless configured. Agents that do not run in this daemon (a Claude Code or Codex
on the operator's machine, a host's proxy for its users) read sessions and write
through it, each as a configured client. Design: `docs/design/external-mcp/`;
host side: `docs/HOSTS.md` §4.2.

```jsonc
"externalMcp": {
  "listen": "127.0.0.1:7465",   // default; loopback only (127.0.0.1 or [::1]); port 0: any free port
  "clients": {
    "laptop": {
      "token": "env:AIO_MCP_LAPTOP_TOKEN",          // env:NAME only; or "tokenFile": "mcp/laptop.token" (read, or generated 0600)
      "scopes": ["read", "send:lark-bot:default:*", "input:assistant:*"],
      "declare": false                              // true: may send X-Agents-IO-Declared: <whom it acts for>
    }
  },
  "limits": { "maxBodyBytes": 262144, "maxTextChars": 16000, "requestsPerMinute": 120, "writesPerMinute": 20 }
}
```

- Streamable HTTP, stateless, JSON answers; `Authorization: Bearer <client token>`.
  Requests with an `Origin` header or a non-loopback `Host` are refused (403).
- Deny by default: a client lists and may call only what its scopes allow:
  `read` / `read:<session pattern>` → `sessions_list`, `session_events`, `explain`
  (and, with plain `read`, `channels_status`); `send:<route pattern>` → `send_message`;
  `input:<session pattern>` → `session_input`. `*` matches any run of characters.
- What a client does is stamped by the daemon: `kind: "peer"`, principal
  `external:<name>` (never a person), evidence `device_only`; inputs carry a cause
  and pass the loop guard; sends go through the outbound check and the outbox
  (operationId `external:<name>:<operation_id>`, sent at most once) and
  `aio explain <operationId>` names the client.
- A host whose hello lists the `external` callout decides every write (fail closed).
- It is a built-in feature module (id `external-mcp`, `src/external-mcp.ts`, registered last in
  `bundle.ts`: it starts after everything else and stops first). `host.hello` lists `external.mcp`
  while it listens (after the kernel's features); `callouts.external` is always listed.
  `GET /api/status` shows `externalMcp: { url, clients }` while it listens, and its `modules` entry.
  A bad client token or token file fails the start; a port that is taken is logged, not fatal.

## Executors: a harness on another machine (`remote`)

A session's harness can run on another machine (design: `docs/design/host-executor/`). On the
host, turn the listener on and name the machine in a `remote` instance:

```json
"executors": {},
"harnesses": { "claude-box": { "use": "remote", "machine": "box-a", "target": "claude", "remoteCwd": "~/work" } }
```

`executors` listens on `0.0.0.0:7443` by default (`listen: { host, port }`); add `listen.tls: { cert, key }`
(PEM leaf first then chain; TLS 1.2 minimum; hot-reloaded on renewal) to serve `https://` / `wss://`
directly without a reverse proxy. Invite links point at `http://<hostname>:<port>` (or `https://` when
`listen.tls` is configured) unless `publicUrl` names another address; `aio machines` and `aio executor list`
show the same `ws://` or `wss://` endpoint. On executors trusting a private CA, set `NODE_EXTRA_CA_CERTS`
(details and live migration runbook in `docs/DEPLOY.md` §5.6).
A `remote` instance takes `machine` (the name it was invited as), `target` (a harness of that
machine's executor config) and `remoteCwd`; `cwd`, `env`, `options` and `profiles` are refused:
they belong in the executor config on that machine. Then:

```sh
aio executor invite box-a        # prints a link; on box-a: aio exec join '<link>'
aio executor approve box-a       # once box-a waits (aio executor list shows it)
```

While box-a waits, the owner also gets a card on their own chat with Approve and Reject buttons
(one tap; only an owner's tap counts), and the console has the same buttons
(`GET /api/executors`, `POST /api/executors/<name>/approve|reject|revoke`); the CLI needs neither.
`aio executor reject <name>` turns a waiting join away (the same link works for the right
machine); `aio executor revoke <name>` closes the machine's link at once and refuses its token
(to bring it back, invite it again); `aio executor list` shows each machine, connected or away,
with the harness kinds it drives and its default directory; `aio executor list --json` prints the
`machines` answer (this machine first as `local`, a name no invite may take; docs/HOSTS.md §4.19).
While a machine is away, messages for its sessions wait in this daemon's queue (the sender is told
once, unless it is back within seconds, or within 90 s of a daemon restart; after 7 days they are
rejected), also across a restart or upgrade of the daemon, and run when it is back. Without the
`executors` section a `remote` instance refuses to open, and nothing waits. Not
yet: the host dialing a machine that listens.

### Codex App on macOS

Use the same macOS login and `CODEX_HOME` as the local executor. For an app already
running on its own server, finish any work and quit normally. In another terminal run

```sh
aio exec codex-app start
aio exec codex-app status --json
aio exec observe --json
```

The launcher uses the CLI bundled with ChatGPT or Codex in Applications. It starts
or reuses one App Server for this Codex home on a private Unix socket. The desktop
and executor each have their own WebSocket connection to that server. There is no
TCP listener. Only this launch gets `CODEX_APP_SERVER_WS_URL`. This override depends
on the desktop build. Check `connected: true` after upgrades. `server: true` alone
only means the server answered. Starting again while connected reuses the app.
A running app on a different server stays open and `start` exits with code 75.

Open a local conversation in the shared app, or send the first message in a new one.
Look for `client: "codex-app"` in `aio exec observe --json` and use its `conversationId`.
The executor follows loaded, persistent user chats within its configured Codex homes
and working directories. Existing host access rules apply. It reads the transcript,
sends to the exact thread and stops by turn ID. Questions and approvals stay in the app.
An explicit `observe.input: "none"` disables delivery. No terminal pane is required.

After quitting, use `aio exec codex-app start` to reconnect. The ordinary icon may
launch a separate server. The shared server can keep running when the window closes.
A conversation held by another server must be released there before it can be opened
here. A shared history directory alone does not give two servers the same live thread.

### Terminal agents

**Agents in a new herdr tab** (docs/HOSTS.md §4.21): `aio new --on box-a --pane "Fix the README"`
(or the chat's `/new --on box-a --pane Fix the README`) runs Claude Code's own terminal UI in a new
herdr tab on box-a, with the session's model and an id the executor chose; its first message is the
prompt, its turns show here, and it is read only from here (type in that tab). Without herdr there
it runs headless and says why (`--pane-required` refuses instead). Neither flag: that machine's
default, `headless` unless its owner ran `aio exec pane default pane` there. A caller that is not
the owner (a host connection, a display's plugin) needs the agent's `sessionParams.panes: true`.
On this machine (`local`), turn on the host's own executor:

```json
"executors": { "local": true }
```

`aio serve` then starts `aio-exec` here over loopback (the executor of the daemon's own release,
`packages/executor` of the same tree, before any `aio-exec` on PATH; approved by itself, its files under
`<dataDir>/local-exec/`, stopped when the daemon stops or dies), with one pane-only instance per
Claude Code instance of this config (same name, executable, config dir, settings, env, model;
`env:NAME` values from `.env.live` resolve there too); `aio new --pane "…"` opens the tab through it,
and a create without `--pane` still runs in the daemon. `{ "local": { "pane": { "default": "pane" },
"observe": false } }` sets its default and keeps it from listing this machine's terminal agents
(`aio exec pane default` is for other machines). Use `aio pane startup-policy [--local | --agent <name>] [set ... | clear] [--json]`
to inspect or edit `executors.local.pane.startupPolicy` or per-agent `agents.<name>.startupPolicy` in
`aio.config.json`, and `aio exec pane startup-policy [set ... | clear] [--json]` on remote executor
machines. `aio sessions` shows `· pane herdr w1:p3` while the agent runs there, `aio executor list`
`pane: herdr ready (default headless)` (reporting only multiplexer state from the executor wire; CLI
fix hints state only the general multiplexer commands `herdr` and `herdr workspace create`, since
`agents-io` does not manage or assume an outer supervisor or installer). `aio executor revoke local`
turns it off and `aio executor approve local` back on.

On any machine with the executor, `aio exec observe` lists the Claude Code sessions someone started by
hand in a terminal there (bound to their conversation, or unbound with the reason), and
`aio exec observe --follow <ref>` prints one's turns, tools and answers as they happen (`--json`:
one session event per line). It reads only Claude's per-process registry files and transcripts,
never its sign-in, and sends nothing anywhere; following from the host comes later
(`docs/design/observe-only/`). A terminal started with another `CLAUDE_CONFIG_DIR` is seen when
`aio exec observe` runs with the same one.

To install the executor on box-a and join in one go (no Node.js, no sudo; macOS and Linux, x64 and
arm64), run there:

```sh
curl -fsSL https://github.com/<this repo>/releases/download/exec-v<version>/install.sh | sh -s -- join '<invite link>'
```

On box-a everything is then `aio exec <op> …` (`join`, `run`, `status`, `observe`, `pane default`, `pane startup-policy`, `models`; `aio exec --help`
lists the options). Running the line again updates the executor; restart `aio exec run` between turns
(a turn in flight when it stops is settled ambiguous, never rerun).

What the line does (`scripts/install-exec.sh`, attached to each `exec-v*` release with the binaries
and `SHA256SUMS`; design: `docs/design/executor-packaging/`): it picks the build for the machine's
OS and CPU, checks its sha256, writes `aio-exec` (one file: the executor with its Claude Code and
Codex adapters and the bun runtime) to `~/.local/bin` (`AIO_EXEC_BIN_DIR`), and makes `aio` there a
hard link to it, unless another `aio` is already on `PATH` (left alone; if it is the daemon's, its
`aio exec` runs this executor only when no `@agents-io/executor` package is installed next to the
daemon, which it would run first, and `~/.local/bin` is on `PATH`). `claude` and `codex` stay the
machine's own installs and sign-ins.

From source instead (developers; needs Node.js 24): install `@agents-io/executor` (or build
`packages/executor` in a clone), then, only if no `aio` is on its `PATH` yet, make `aio` a link to
the executor's program file, `dist/main.js`, in a directory on `PATH`:

```sh
# from a clone (after pnpm install && pnpm build):
chmod +x packages/executor/dist/main.js
ln -s "$PWD/packages/executor/dist/main.js" ~/.local/bin/aio
# from a global npm install:
ln -s "$(npm root -g)/@agents-io/executor/dist/main.js" "$(npm prefix -g)/bin/aio"
```

Link the file itself, not a shell wrapper of `aio-exec` (the name `aio` is lost through one). Do not
make the link where the daemon's `aio` is installed: ahead of it on `PATH` it would hide the
daemon's commands (that `aio` then says which other `aio` it hides).

Implementation note: `aio exec` hands everything after `exec` over to the executor's own program,
`aio-exec` (package `@agents-io/executor`, which keeps its own small dependency set): the daemon
runs the executor package installed next to it, else an `aio-exec` on `PATH`; with neither it
prints how to install the executor and exits 2. Where the platform allows (`process.execve`, not
Windows), `aio` becomes the executor in the same process, so signals reach it once and nothing is
left behind; otherwise it runs it as a child with the same arguments, terminal and exit code, and
passes signals on. The package has no `aio` bin, which would clash with this package's `aio` where
both are installed: on a machine with only the executor, the link above is that `aio`, and invoked
as `aio` the program answers `aio exec …` itself.

What changed for embedders with executors (2026-12-04): a fifth built-in harness kind, `remote`
(`@agents-io/harness-remote`), and a built-in feature module, `executors` (off unless its section
is in the config); `builtinHarnesses.kinds` ends with `remote`.
New in `@agents-io/protocol`: `HarnessModule.needsKernel` and `HarnessModuleInit.kernel`
(`HarnessKernel { db, events }`, for registered kinds only), `HarnessAdapter.dispatch: "durable"`,
`HarnessSession.prepareTurn`, `HarnessEvent.src`, `item.completed.truncated`, the executor link's
frames (`exec-wire.ts`) and `keyfile.ts` (`writePrivateFile`, `readPrivateFile`,
`ensurePrivateDir`). The instance wrapper forwards `dispatch`. Nothing changes for a deployment
without a `remote` instance.

## Tenants: one host for several people

A host can serve other people too, each with a home of their own (`docs/design/tenants/`,
increment T1). The host's own config gets a section:

```jsonc
"tenants": {
  "dir": "tenants",     // default <dataDir>/tenants (relative: to this config file)
  "local": ["alice"]    // tenants trusted like the operator (default none)
}
```

`aio tenant add carol [--title T] [--owner lark-bot:ou_… …] [--machine laptop]` makes
`<dir>/carol/` (0700): `aio.config.json` with `"dataDir": "."`, a `remote` harness on carol's own
machine and her owners, and an empty `.env.live` (0600); it adds an empty `tenants` section to the
host's config if there is none, and starts carol at once when the daemon runs. Put carol's bot in
her `aio.config.json` and its secret in her `.env.live`, then `aio tenant start carol`. Every other
command takes `--tenant carol` (or `AIO_TENANT=carol`): `aio --tenant carol sessions` reaches
carol's socket with carol's token. `aio tenant list [--json]`, `stop`, `start`, `remove [--purge]`.

`aio serve` starts the host's own kernel exactly as before, then one kernel per tenant directory,
in name order, in the same process; a tenant that fails is `failed: <reason>` in the list and the
others run. Without a `tenants` section nothing changes. A tenant not in `tenants.local` runs no
code of its own on the host: its config may not name module files, host paths, the console, channel
types that spawn or listen (`bridge`, `provider`, `http-webhook`, `persona`), harness kinds that run
on the host, or modules that are not `tenantSafe`; its `"env:NAME"` values come from its own
`.env.live` only, never the process environment. One Lark app (or mailbox) belongs to one tenant:
the first to run it keeps it. Its machines (executors) come with increment T2; until then only a
tenant in `tenants.local` runs turns. Protocol: `docs/HOSTS.md` §4.16; invariants TN-1, TN-3 to TN-6.

For embedders (additive): `ChannelModule.tenantSafe`, `ChannelModule.platformAccount`,
`HarnessModule.tenantSafe`, `ModuleManifest.tenantSafe`, `ChannelResolveContext.tenant`,
`ModuleResolveContext.tenant`; in the kernel `LoadOptions.tenant`, `ResolveContext.tenant`,
`ConfigStoreOptions.tenant`, `GatewayOptions.claimAccounts` and `tenantFrames`, `tenantRefusals`,
`tenantsSettings`, `tenantEnv`, `Config.tenant` and `Config.tenants`; this package exports the
supervisor (`Tenants`) and `AccountRegistry`.

## North projections: sessions as ACP agents and AG-UI streams (core-slimming G9)

Off unless configured. Two built-in feature modules let a standard front end open any session:
an editor (Zed, JetBrains) or t3code's generic ACP provider runs `aio acp` as an Agent Client
Protocol agent, and a web UI (CopilotKit-style, `HttpAgent` of `@ag-ui/client`) posts an AG-UI
`RunAgentInput` and reads the run's events as SSE. Host side: `docs/HOSTS.md` §4.11; design and
security review: `docs/design/north-projections/`.

```jsonc
"acpServer": {                                  // module acp-server; `aio acp` reaches it through the local socket
  "clients": {
    "zed": { "tokenFile": "acp/zed.token", "scopes": ["read:dev:*", "input:dev:*"], "agent": "dev", "approvals": false }
  },
  "limits": { "maxTextChars": 16000, "promptsPerMinute": 20 }
},
"agUi": {                                       // module ag-ui; POST /ag-ui, GET /ag-ui/threads/<threadId>/events?fromSeq=
  "listen": "127.0.0.1:7466", "origins": ["http://localhost:3000"],
  "clients": { "web": { "token": "env:AIO_AGUI_WEB_TOKEN", "scopes": ["read"], "agent": "dev" } },
  "limits": { "maxBodyBytes": 1048576, "maxTextChars": 16000, "requestsPerMinute": 120, "runsPerMinute": 20 }
}
```

- Clients are as the external MCP endpoint's: their own token (`env:NAME` or `tokenFile`, never
  the host token, no two the same), scopes `read`, `read:<session pattern>`, `input:<session
  pattern>`; what they do is stamped `kind: "peer"`, principal `external:<name>` (never a person),
  `adapter` / `via` the module id (`acp-server`, `ag-ui`); a host's `external` callout decides
  every input (`args.endpoint`); inputs pass the loop guard. A client with `agent` may open
  sessions of its own (`acp-server:<name>:<id>`, `ag-ui:<name>:<threadId>`).
- `aio acp --client <name> [--token-file <path>] [--session <key>] [--socket <path>]` (token also
  `$AIO_ACP_TOKEN`): speaks ACP v1 on stdio (the official SDK), piped to the module over the
  socket (`module.connect`). `session/new`, `session/load` (replays the log as the live view shows
  it: no `internal` events; then asks only the requests the log has not settled), `session/list`,
  `session/prompt` (a lane input; answered when its turn ends), `session/cancel` (the client's own
  turn; a prompt still queued is taken out of the queue first, `lanes.withdraw`, so the next one is
  a turn of its own); a request is asked of the client (`session/request_permission`, a form elicitation) only
  when its resolver names the client (`approvals: true` makes it the resolver of its own turns'
  approvals; the default policy asks a question of the turn's person, the client in its own turns).
  Exit codes: 0 stdin ended, 2 no ACP server in the daemon, 69 daemon not there, 77 refused.
- `GET /ag-ui/threads/<threadId>/events?fromSeq=` (or `Last-Event-ID`): every turn from that seq a
  run (`runId` its turn id), the turn still open at the seq first; SSE ids are session seqs and
  never go down in a stream (a POST run's `RUN_STARTED` has the seq before its input: a resume from
  it gets the run back).
- The mapping tables are `src/acp-projection.ts` and `src/ag-ui-projection.ts`, pinned by the
  fixtures in `packages/testkit/conformance/projections/` (INVARIANTS PR-4). A checked turn's
  answer (U20) reaches neither before it is past the host's exit check (`@agents-io/kernel` `external-view.ts`).
- Status: `acp-server` `{ clients, connections }`, `ag-ui` `{ url, clients }` (while it listens);
  features `acp.server`, `ag-ui`.

## Topics (decision 6)

A flat conversation (no platform threads) can hold several **topics**, each its
own session, with one current topic. A binding with `session: "topic"` routes to
the conversation's current topic; the first one is created on first use and keeps
the conversation's own session key (so a session from before topics carries on),
later ones are `<that key>#<topicId>`. A threaded message stays per thread. The
default owner-DM rule (`default:owner-dm`) uses `topic`; group rules are unchanged
(`per-thread`). Context (and digest items) of a flat conversation that keeps topics
goes to its current topic, also from `per-thread` rules such as the default
`observe-<kind>`.

- The table (`topics`, in the log's SQLite database): title, summary, session key,
  the harness's native session id (from `session.bound`), current / parked, created
  and last-active times. Parked topics are never deleted.
- Every change appends `topic.changed { conversation, from?, to, title?, reason }`
  to the session left and the one now current.
- Inputs routed to a topic carry `channelContext.topic` / `topicTitle` (the model
  sees them in its input preface; an input rewritten into another topic's session,
  e.g. an answer to a question a parked topic asked, carries that topic) and, in the
  current topic and when the target agent is offered a topic tool, `topicTools`: one line on when to call `session_rotate` / `session_switch`
  (without it, small models never rotate). A message handed over by a rotate or
  switch carries `handedFrom` and a line saying to answer it there; the handover
  refuses to move it again, so topics cannot ping-pong.
- When to switch is the agent's call, with the host output tools:
  `session_rotate({ title, summary })` starts a new topic and hands the turn's
  triggering inputs to it (new input ids `<id>><topicId>`), the summary first as a
  labelled context item; the summary is saved on the topic it describes (the one
  parked), so `session_list` shows it on that row; `session_list()`; `session_switch({ topicId })` makes a
  parked topic current again and hands the inputs to it: its lane carries on in
  memory, or after a restart opens the harness with the native id its log recorded
  (`--resume` / thread resume). The tool result tells the model to end the turn
  without answering; the answer comes from the topic now current. Messages of the
  conversation still queued behind that turn follow it (`input.cancelled` reason
  `moved_to_topic` in the old topic, re-queued as `<id>><topicId>`). If the handover
  fails, the conversation switches back (reason `system`) and the tool tells the
  model to answer where it is. The old topic's card for that turn ends as one line,
  `→ Moved to topic "<title>"` (channels that only get final messages get none).
- A parked topic's lane, and its harness session, closes once it has been parked
  and idle for `topics.parkedIdleMs` (default 30 min; `0` keeps it open); switching
  back opens it again, resuming by the native id.
- Or the user's, with chat commands on a topic route: `/new [title]`, `/topics`,
  `/switch <n|id>` (`n` as `/topics` numbers them). They are checked by
  `Policy.control` as a `reset` of the session they were sent to (owner by default),
  never reach the harness, and are answered with one short plain message on the
  route.
- Client frames `topic.list { conversation?, sessionKey? }` and `topic.switch
  { conversation, topicId | new: { title? } }` (`Policy.control` against the
  connection's origin; errors `unknown_conversation`, `unknown_topic`,
  `invalid_frame` when both or neither are given).
- Cards of a topic session carry `channelData["agents-io/topic"] = { title }`; the
  Lark adapter shows it as the card header title (the status moves to the subtitle).
- A topic's first title is made from its opening message. The built-in module `topic-title`
  (on unless `topicTitles: { enabled: false }`) then asks the model for a short one: after the
  1st completed turn of a configured agent's topic and every 3rd after, in an ephemeral turn
  on the instance the turn ran on, when that instance declares `ephemeralOpen` (Codex). A title
  given explicitly (`/new <title>`, `topic.switch` with `new.title`, `session_rotate`) is never
  replaced, nor one given while a title was being made; the latest card is edited to carry a
  new title. There is no frame that renames an existing topic.

## CLI

The CLI is built for agents and scripts first: every command but `aio attach` and `aio tui` runs
without a terminal (no prompt, no pager), each command that prints for a person takes `--json` (or
prints JSON lines), the exit codes are one table for every command (below), and `aio <command>
--help` (or `aio help <command>`) prints that command's usage lines, an example, the common options
and the exit codes, so an agent needs no README to use one. A usage error ends with a line pointing
at that help.

```
aio serve | attach | input | sessions | watch …                 (as aio-dev; `aio-dev send` is `aio input`)
aio run --agent <task agent> [--run-id <id>] [--cwd <dir>] [--env K=V …] [--timeout 10m] [--observe <route json> …]
        [--preset <name>] [--model <m>] [--effort <e>] [--profile <p>] [--input-id <id>] [--correlation <id>] [--detach] -- <instruction>
aio wait <session key | run id> [--for needs_you,turn,finished] [--timeout 30m] [--route owner]
aio wait list [--child <key>] [--waiter <person | session key | me>] | remove <id> | resume <id>
aio notify [--all] [--follow]
aio answer <session key | run id> <request id> (--allow [--always] | --always | --deny [why] | --choose 1[,2] | --text <answer>) [--json]
aio input … --notify <text>
aio input … --input-id <id> <text>                            (your id for the input: a retry acts once, answered duplicate)
aio stop [--session <key>] [--clear] [--op-id <id>] [--dry-run] [--json]
aio choose [--session <key>] <choice id> <n>[,<n>…] [--json]
aio plan [on | off | default] [--session <key>] [--json]
aio topic list [--conversation <route key> | --session <key>] [--json]      (aio topics: the same)
aio topic switch <conversation> (<topic id> | --new [--title <t>]) [--op-id <id>] [--json]
aio events [--session <key>] [--tier full|card|headline|final] [--from <seq>] [--follow]
aio machines [--json] | aio features [--json]
aio run cancel <run id> [--reason <text>]
aio send --route <route json> --operation-id <id> [--if-unanswered|--manual-reply] [--file message.json|-] [--text <text>] [--mention <id[=name]> …]
aio send --update --route <route json> --operation-id <id> --provider-message-id <id> --sequence <n> [--final] [--file …|--text …] [--mention <id[=name]> …]
aio message-ack --route <route json> --message-id <id> --state working|done|failed|none
aio conversation create --operation-id <id> --channel <c> --account <a> --title <name> [--description <d>] [--owner <id>] [--member <id> …]
aio tail --consumer <name> [--from <cursor>] [--once]
aio ack --consumer <name> <cursor> [--json]
aio history <cursor> [--scope thread|chat] [--limit n]
aio blob stat <ref> | get <ref> [-o <file>] | put <file | -> [--mime <type>] [--blob-name <n>]
aio compact [--session <key>] [--input-id <id>] | aio prewarm [--session <key>]
aio overview | aio scopes [<scope>]
aio bindings put [--file table.json|-] | get
aio explain <inputId>
aio verify <channelRef>
aio backend list | key <id> [--read] | rotate <id> [--read] | revoke <id> [--read] | forget <id>
                                                              (backends and their keys; a key is printed once, on stdout;
                                                               --read: the backend's read key, which only observes)
aio console-link                                              (one-time console login URL)
aio tenant add <name> [--title T] [--owner <channel>:<id> …] [--machine <name>] [--json] | list [--json] | stop <name> | start <name> | remove <name> [--purge]
aio --tenant <name> <command …>                               (or $AIO_TENANT: any command against that tenant's home)
aio pane startup-policy [--local | --agent <name>] [set … | clear] [--config <path>] [--json]
                                                              (read, update, or clear pane startup prompt policy in aio.config.json)
aio secret (set <name> [--json] | list [--json] | rm <name> [--json]) [--dir <path>]
                                                              (manage this machine's named-secret store; values via stdin only)
aio acp --client <name> [--token-file <path>] [--session <key>]   (module acp-server: ACP on stdio, for an editor or t3code)
aio exec join <invite link> [--no-run] | run | status [--json] | observe [--follow <ref>] [--json] | pane (default [pane|headless] | startup-policy [set … | clear]) [--json] | models [set … | clear] [--json]
                                                              (the executor, on a machine that runs harnesses for a host
                                                               elsewhere; hands over to its program, see "Executors" above)
```

- A feature module may add commands (`ModuleManifest.cli`): a built-in one's (`aio acp`), or one a
  config file's `modules` entry loads (found through `--config` / `$AIO_CONFIG`). Such a command
  declares its options; the CLI parses them with its common `--config`, `--env-file`, `--socket`
  and `--help` (anything else is a usage error, exit 2) and runs it with a `socket()` helper. The
  CLI's own commands and the registered harness kinds' come first; a `use: "module"` harness that
  adds a feature module's command name is refused (the daemon does not start, the CLI answers
  exit 2) rather than one silently shadowing the other. `aio help` lists the built-in modules'.

- A built-in harness kind may add commands (`HarnessModule.cli`), for its own processes to
  start, not listed above: Claude Code's `aio tui-bridge` is what its terminal UI starts as an
  MCP server (decision 15). The CLI's own commands come first. So may the `HarnessModule`
  descriptor a `use: "module"` instance's module exports: the CLI finds it through the config it
  is given (`--config`, `$AIO_CONFIG`, `./aio.config.json`; a takeover's `services.config` names
  the daemon's), importing each such module without building anything, after its own and the
  built-in kinds' commands. The daemon's start fails for a name that is not lowercase letters,
  digits and `-`, a command that is not a function, a name a registered kind adds, or one
  another instance's module adds differently; the CLI refuses the last too. A name nobody adds is
  `unknown command` as before (with why, when the config does not load).
- The end-to-end scenarios against the real harness are not in this package: they are
  `aio-e2e` in `packages/daemon-e2e` (`pnpm e2e` from the repo root, `docs/E2E.md` §1.1),
  with the options `aio e2e` had. `aio e2e` only says so and exits 2.
- Host commands find the socket from `--socket`, `$AIO_SOCKET`, or the config, and
  read the token next to it; `--name` sets the host name (default `aio-<command>`).
- `aio input --wait` prints the input's id and disposition, then the turn's final answer, and
  exits 0 when that turn completes (1 when it ends otherwise). An input that never starts a turn
  (`input.rejected`, e.g. `start_failed` when the harness does not start, or `input.cancelled`)
  ends the wait at once: `rejected: <reason>` on stderr, exit 1. `--timeout <duration>` (`90s`,
  `2m`) stops waiting with exit 124.
- `aio run` subscribes to `run:<runId>` first, starts the run, streams one short
  line per tool call / request / notice to stderr, prints the final answer to
  stdout, and exits with the run's exit code. Ctrl-C cancels the run (twice:
  stop waiting).
- Waits (feature `waits`; docs/HOSTS.md §4.15, docs/design/waited-on): `aio run --detach` makes
  you the run's waiter and returns at once; `aio wait <run id | session key>` blocks until the run
  ends (or the session's turn does) and prints it (exit 0 completed, 1 failed, 10 needs you, with a
  line saying how to answer, 124 `--timeout`, 69 no daemon or one without waits, 75 too many waits;
  across a daemon restart it reconnects and goes on with the same wait); `aio answer <child>
  <request id> (--allow | --deny [why] | --choose 1[,2] | --text …)` answers it as you;
  `aio notify` prints your unread notices and marks them read (`--all`, `--follow`); `aio input
  --notify` registers the wait before it sends the input; `aio wait list | remove | resume` manage
  waits, as `/waits` does in `aio attach`. A blocking `aio run` registers a feed-only wait too and
  marks it read once it printed the end, so a closed terminal loses nothing (past the limit of
  active waits it runs without one, with a note). Notices are durable: never lost across a daemon
  restart, never told twice, and an unread one never expires. On a daemon without the feature,
  `--detach` and `--notify` refuse (nothing runs, nothing is sent). A waiter who is an owner is
  also told in their DM with the bot (config `waits.person.route`, default `owner`): the child's
  turn rendered there once, its questions asked there, one line when it ends. In a chat, the owner's
  `/run <agent> <text>` dispatches a task run and `/waits` lists and stops waits (docs/CHANNELS.md §2).
- `aio sessions` prints one line per session, tab-separated: key, state, `seq <head>`, then
  `turn`, `requests`, `cwd`, `env` when there are any, what the session can do once its harness was
  probed (`can steer,stop,queue`, only what it can; `read only`; feature `session.caps`, CL-1), where
  it runs (`box-a:~/src/app claude-code fast/high`: machine, directory, harness kind, the model set
  for it; feature `session.placement`, PL-1), and last `attention <state>` with what is pending in parentheses (e.g.
  `attention needs_you (request r1, 2 queued)`; LN-11). `--json` prints `SessionInfo[]` as is.
- `aio new [--agent <a>] [--on <machine>] [--cwd <dir>] [--harness <h>] [--model <name>] [--effort <e>]
  [--title <t>] [--detach] [<first message…>]` creates a session there (feature `session.create.place`,
  docs/HOSTS.md §4.20): every value is checked first (on another machine by its executor), the key and
  where it runs are printed, then the first message's turn as `aio input --wait` shows it. A model
  name comes from this config: `preset:<p>`, `instance:<i>` (on another machine its executor's
  `instance:<target>`), `id:<model id>`, or a bare preset or instance name. Exit codes: 65 a refused
  value (its code first on stderr: `machine_unknown`, `cwd_refused`, `harness_unavailable`,
  `model_unknown`, `model_unavailable`, …), 75 the machine is away, 69 no daemon (or one too old for
  it), 77 not allowed, 2 a value the frame refuses (a title over 200 characters). A relative `--cwd`
  is resolved here when the session runs on this machine. `aio models [--on <machine>] [--json]`
  lists the names a machine knows. In a chat, `/new --on <machine> --cwd <dir> --model <name>
  [title]` starts a topic placed so, `/model list` lists the names, and `/model <name as listed>`
  (`preset:<p>`, `instance:<i>`, `id:<x>`) sets one.
- `aio new … --pane | --pane-required | --headless` (feature `session.pane`, docs/HOSTS.md §4.21):
  `--pane` runs the session's Claude Code in its own terminal UI in a new herdr tab on that machine
  (another machine, whose executor lists `pane`, with herdr running there), started by that
  machine's executor on the model name given and a session id it chose; the first message is its
  initial prompt and its turns show here (`aio attach`), read only from here until pane input lands
  (typed input is refused `read_only: type in herdr w1:p3; …`). The line says where: `in herdr
  w1:p3 (new tab)`. Where a tab cannot be had it runs headless and says why (`headless (herdr is
  not running on box-c)`); `--pane-required` refuses then (65, `herdr_unavailable` or
  `pane_unsupported` first on stderr). A tab that did not start exits 70 after the key (the session
  stays; the machine's message says whether the next message tries again or a new session is
  needed). The first message is text only. None of the three: headless, as before.
- `aio sessions --past [--on <machine>] [--cwd <dir> [--under]] [--agent <a>] [--kind <k>] [--limit n]
  [--before <cursor>] [--json]` (feature `sessions.past`, docs/HOSTS.md §4.23): earlier sessions,
  newest first, one line each (number, when, agent, kind, `machine:dir`, title, `idle (hosted
  <key>)` or `not hosted`, with `, live in herdr w1:p1` while a terminal process holds it): the
  sessions this daemon ran (from the session index) and Claude Code's and Codex's own sessions on
  this machine (from their session files: the start and end of each listed file, never the
  conversation) and on each connected executor machine (asked over the link, `past.list`, for the
  owner only; never stored here). A native session a hosted one is bound to is listed once. The
  last line says how to page on (`--before c_…`); a machine whose executor is away or too old to
  list them is said on stderr. Exit codes: 65 a refused value (`machine_unknown`, `no_agent`), 69 no daemon
  (or one too old). In a chat, the owner's `/past` in a one-to-one chat lists them ten a page.
  `KernelBackend` gains `sessionsPast` (`KernelContext.sessions.past`).
- `aio close <key>… [--force]` (feature `session.close`, docs/HOSTS.md §4.26): end each session's
  agent in the terminal it runs in, and close that tab only when agents-io opened it (its
  machine's executor proves it from its journal). Decision 68: an agent in a terminal a person
  opened, which the session follows or adopted, is ended the same way once its executor proved
  the process the session's harness; that terminal stays theirs (`tab: "kept"`, "ended the agent
  in herdr w2:p7; the terminal stays, it is yours"). Nothing is deleted: the session's next message starts it again with
  `--resume` in a new tab. Refused while a turn runs (`session_busy`) or someone may be typing there
  (`input_pending`) unless `--force` (a running turn is stopped first). Exit codes: 65 refused, 69
  its machine away or its executor too old, 70 `close_failed`, 77 not allowed. `aio archive` closes
  it too (`--keep-open` does not), and so does `aio retire` (tried again when its turn ends if it
  was busy); for those two a person's terminal closes too once only its shell is left in it
  (no other pane in its tab, nothing running under the shell; decision 85); `aio panes clean [--on <machine>] [--dry-run] [--unknown]
  [--force]` lists the tabs agents-io opened that are left (an exited agent's, an archived
  session's; `--unknown` also a running one whose session this daemon does not know; `--force`
  passes the refusals as `aio close --force` does) and closes them; on a machine with only the
  executor, `aio exec panes clean [--dry-run]` while it is stopped. On stderr a refusal's code comes
  first (`session_busy: …`).
  In a chat: `/close [--force]`, `/archive [--keep-open]`. `KernelBackend` gains `closeSession`.
- `aio archive <key>…` and `aio unarchive <key>…` (feature `session.archive`, docs/HOSTS.md §4.25):
  put sessions away, out of `aio sessions` and every display's list at once, or back. Nothing is
  deleted (the log, the index row and the harness's own files stay), and putting one back sends it
  nothing; any input it takes puts it back by itself (a scheduled or watch one too; not a chat
  message kept only as context, nor a failed turn's retry). Archiving is not activity: a session
  keeps its place in `aio sessions --past`. `aio sessions` leaves archived sessions out,
  `--archived` lists only them (marked `archived`), `--all` every one; `aio sessions --past` lists
  them marked, `--past --archived` only them. Each change is one `session.archived` event in the
  session's log, so the index rebuilds it. Who may: the owner, a host connection, or the one
  principal that holds the session (the `session.config` holder rule; a deployment's
  `Policy.control` is not asked). A client that looks one session up by key in `sessions` asks
  `archived: "include"`. Exit codes: 65 refused
  (`not_found`, `unsupported` for a `run:` key), 77 not allowed, 69 no daemon (or one too old). In a
  chat, `/archive` puts the current topic's session away and says how it comes back.
  `KernelBackend` gains `archiveSession` (`KernelContext.sessions.archive`).
- `aio model [<name> | default] [--new-context] [--session <key>]` and `aio effort [<level> |
  default] [--session <key>]` (feature `session.config`, docs/HOSTS.md §4.22): without a value, what
  the session's next turn runs and whether a change applies per turn, by reopening the harness on
  the same conversation, or not at all; with one, it is checked now and applies from the next turn
  (the line says when; `--new-context` takes a model of another harness, in a new conversation).
  Exit codes: 65 a refused value (`model_unknown`, `model_other_harness`, `effort_unknown`,
  `unsupported`, …), 69 no daemon (or one too old), 77 not allowed. The chat's `/model` and
  `/effort` go through the same function and write the same `config.changed` event.
- `aio attach` prints what the session can do under its first line (`can: steer at tool
  boundaries, stop, approvals`, what it cannot after `; cannot:`; `read only: <why>`), again when it
  changes; `/help` leaves out `/steer` where it cannot work and offers only `/interrupt --clear` where the
  session cannot be stopped, and a `/steer` on a session that cannot steer says the daemon queues
  it (docs/HOSTS.md §4.18).
- `aio tail` prints one JSON `InboundItem` per line (with its `cursor`) and keeps
  long-polling; it never acks. `--once` prints what is pending and exits.
- Commands over frames that had none (each a thin client of the frame; the frame's own section in
  docs/HOSTS.md says what it does):
  - `aio stop` sends the `interrupt` command (what `/interrupt [--clear]` in `aio attach` sends):
    the running turn stops, `--clear` also drops its queued inputs. Nothing running is not an
    error (exit 0, `nothing running in <key>`; `--json` `{ stopped: false, reason: "no_active_turn" }`),
    so a retry is safe; `--op-id <id>` (feature `client.opId`) makes the daemon act once for that id.
    `--dry-run` reads `sessions` and says what it would stop and drop, sending nothing. 65
    `unsupported` (the harness cannot be stopped from here; `--clear` still drops the queue), 77 not
    allowed.
  - `aio answer … --always` answers an approval `allow_session` (what `/approve <id> always` sends);
    `--always` alone or with `--allow`.
  - `aio choose <choice id> <n>[,<n>…]` sends the `choice` event an `ask_choice` question waits for
    (what `/choose` in `aio attach` sends) and prints the input's id and disposition.
  - `aio plan [on | off | default]` is `session.config.set { mode }` (`/plan` in a chat); without a
    value it says the mode. Exit codes as `aio model`.
  - `aio topic list` / `aio topic switch` are `topic.list` / `topic.switch` (`/topics`, `/switch`,
    `/new` in a chat): 65 `unknown_topic`, `unknown_conversation`.
  - `aio events` prints the session's events as JSON lines (`SessionEvent`) for a program, what
    `aio attach` shows a person: without `--from` a snapshot first (a `native` event
    `agents-io.snapshot`), without `--follow` it stops at the log's head.
  - `aio machines` (`machines`) lists where a session can run, for `aio new --on`; `aio features`
    (`client.features`) what this daemon speaks.
  - Host commands (the token next to the socket): `aio run cancel <run id>` (`run.cancel`; a
    detached run too; one that ended already: exit 0, `cancelled: false`; 65 `unknown_run`),
    `aio compact` (`session.compact`; 75 `busy`, 65 `not_live`, `unsupported`), `aio prewarm`
    (`session.prewarm`), `aio history <cursor>` (`history.read`), `aio blob stat | get | put`
    (`blob.*`: an `aio tail` item's media, a file for `aio send`; `get` refuses a terminal stdout
    without `-o`; `stat` exits 1 for a blob that is not there), `aio overview` (`overview.read`),
    `aio scopes [<scope>]` (`scopes.list` / `scopes.channels`), `aio message-ack` (`message.ack`),
    `aio send --update` (`deliver.update`; exit 1 unless `delivered`) and `aio conversation create`
    (`conversation.create`). Each prints the frame's answer as JSON.
- For [quoted open-lark replies](../../docs/INBOUND-RECEIPTS.md#quoted-replies), `--if-unanswered`
  or a matching `auto_verify_and_reply` receipt skips only when the same account explicitly
  replied to that exact message in the original conversation. If history is unavailable,
  the provider sends normally and reports `delivered` with `replyCheck: "unverified"` on success.
  Read the saved outcome with `aio explain host:demo-1` for `--operation-id demo-1`.
  For a deliberate follow-up, keep the quote and use `--manual-reply` with a new operation ID.
- With Lark, `aio send --text 'Could @Lin check this?'` resolves a unique name in the destination
  group. Use `--mention ou_example=Lin` (alias `--at`) for a specific ID, repeating the flag for more
  people. A supplied target missing from the message is added at the start. The same options work
  on replies and updates. [JSON and examples](../../docs/HOSTS.md#send-mentions).
- `--json` was added where a command printed only for a person: `aio input` (one object; with
  `--wait` also the turn's `status` and `answer`), `aio new` (the create's answer, with `turn` when
  its first turn was followed), `aio run` (the `run.ended` frame with `answer`; `--detach`: `runId`,
  `state`, `wait`), `aio answer`, `aio watch`, `aio wait` (the notice, or the list),
  `aio notify` (one notice per line), `aio schedule list | remove`, `aio ack`, `aio tenant add | start
  | stop | remove`, `aio secret set | list | rm`, `aio pane startup-policy`, `aio exec status`,
  `aio exec pane default`, `aio exec pane startup-policy`, `aio exec models`, and `aio exec panes clean`.
  Without it the output is as before.
- `--dry-run` on `aio archive`, `aio unarchive` and `aio close` (as on `aio panes clean`): each
  session as it is now (state, a running turn, queued inputs, a herdr tab), nothing changed; exit 65
  when a key is not known (what the real command would answer `not_found`).
- Exit codes, the same for every command (a command's usage line says which it uses; `aio help`
  prints this table):

  | code | meaning |
  |---|---|
  | 0 | done (also nothing to do: `aio stop` with nothing running, `aio run cancel` of a run that ended) |
  | 1 | failed: the run or turn failed, not found, not answered or not applied (stderr says why) |
  | 2 | usage or config error (also an unknown or interactive agent): `aio <command> --help` |
  | 3 | `aio run`: the result is not known (ambiguous) |
  | 10 | `aio wait`: the child needs you (it says how to answer) |
  | 65 | refused: the daemon refused a value; its code is the first word on stderr |
  | 69 | unavailable: no daemon on the socket, no token file next to it, or a daemon too old for the command |
  | 70 | `aio new` / `aio close`: the herdr tab did not start or close |
  | 75 | try again later: a machine away, too many waits, a busy session |
  | 77 | not allowed (the daemon's policy, or a wrong token) |
  | 124 | `--timeout` passed |
  | 130 | interrupted (Ctrl-C) |

## Feature modules (core-slimming G6)

A feature of the daemon can be a module: a `ModuleManifest` (`@agents-io/protocol`,
`module.ts`) registered in a `ModuleRegistry` by the composition root (`bundle.ts`
`builtinModules`, origin `builtin`; so far the topic titles, `topic-title`, the watch, schedule,
live and topic tools, `tools.watch`, `tools.schedules`, `tools.live`, `tools.topics`, the stranger approval, `strangers`, the
presets, `presets`, the owner's run-config chat commands, `owner-commands`, the north projections,
`acp-server` and `ag-ui`, the executors listener, `executors`, and the external MCP endpoint, `external-mcp`). A third
party's module has the same shape (origin `module`): an embedder registers it in its own
registry, and the bundled `aio` loads one from the config file's `modules` entries (each imported
at `aio serve`'s start, before the config is resolved: `loadConfigModules`; registered after the
built-in ones, in file order; its settings are its entry's `config`, its section and aliases are
not read, see "Configuration"). The manifest says, without running anything:

- `id` (`tools.watch`), `kind: 'feature'`, `needs` (`module:<id>`: another registered module,
  on whenever this one is; `kernel:<capability>`: a member of `KernelContext`);
- `config`: its section of the config file, a top-level key holding the module's own keys
  (`schema`) and `enabled`, which the daemon adds and closes. Present, the module is on unless
  `enabled: false`; absent, the first of its `aliases` (older dotted paths such as
  `policy.strangers`) that is set decides: the module's `aliasEnabled(value, alias)` says on or
  off (`policy.strangers: "drop"` is off), or, without one, an object with `enabled: false` is
  off (as a section) and any other value is on; with neither, `defaultEnabled`. (The external MCP
  endpoint kept its key: its section is `externalMcp`.) A section may instead be a map of names
  the deployment chooses (`entries`: the schema of each entry; `schema` is then empty and there is
  no `enabled`, so present it is on: the presets' `presets: { <name>: { … } }`). `resolve(raw, ctx)`
  turns the value (an alias's as it is there) into the module's settings (`ctx` gives `where`,
  `alias`, `env`, `substitute`, `path`, `valueAt` (a copy of another value of the file,
  `policy.owners`), `harnesses` (the configured instances, by name), `fail`). The settings resolve
  after the rest of the config, but those of the module providing named run defaults (below),
  which resolve before the agents. Without the module registered its section is an unknown key, as
  any other; the sections come before `local` in the file schema, unless the registry places one
  after a key of the file's own (`ModuleFields.sectionAfter`);
- `runDefaults` (named run defaults, the presets: `names(config)` and `resolve(config, name)`,
  which answers a `NamedRunDefaults`, `{ harness, model?, effort?, description? }`, or undefined):
  asked without running the module, from what its section resolved to, by the daemon (an agent's
  `preset` while the config resolves, a task run's `overrides.preset`, a session's preset at each
  turn, `KernelContext.runConfig.presets` / `set`); the daemon checks each answer (a configured
  instance, strings) and every name `names` lists when the config resolves and when the gateway
  starts, a provider's mistake failing with a `ConfigError` naming the module. One registered
  module's at most (the registry refuses a second); with none, or with it off, there are no
  presets (`agents.<name>.preset: unknown preset "p" (no registered module provides presets)`);
- `features` (`host.hello` features, advertised after the kernel's while the module runs),
  `mcpTools` (model tools: name, description, a JSON Schema object `input`, `readOnly`,
  `needsTurn`), `commands` (chat commands: name, `aliases` (other names running the same
  handler under its one `/help` line), `/help` line, `helpBefore` (a kernel command whose line
  it comes right before; default after the kernel's lines), `ownerOnly`, default true; the
  handler's call has `compact()`, which queues the session harness's own compaction command as
  the command's message, the one text the kernel marks `nativeCommand`);
- `setup(kernel, config)`, which returns the `ModuleInstance`: a handler per tool and per
  command, `offeredTools()` (which of its tools the endpoint offers now; default all; asked at
  every request a harness sends it, a tool left out being neither listed nor callable in that
  request; a throw is logged as `module <id>: offeredTools failed: …` and offers none; the live
  tools offer theirs only while `KernelContext.live.channels()` is not empty),
  `features()` (which of its features it advertises now; default all while it runs),
  `status()`, `start()`, `stop()`, and the hooks `onTurnCompleted({ sessionKey, turnId, status })`:
  called for every turn of a session (not a task run's) right after its `turn.completed` is
  logged, whatever its status (a turn an `outbound.scoped` host checks, U20: once its checked
  answers settled), for each module in registration order, from when the gateway is
  built until step 4; it returns at once (a throw or a rejected promise is logged as
  `module <id>: onTurnCompleted failed: …`); and `inputHint(agent)`: the line an input routed to a
  conversation's current topic carries for the agent it goes to (`channelContext.topicTools`;
  the modules' lines in registration order, joined by a newline; none, no line), asked from when
  the gateway is built to the end (a throw is logged as `module <id>: inputHint failed: …`);
  `onUndispatched({ env, origin, input, addressed })`: an input no rule dispatched and no host took,
  for each module in registration order (each awaited; a throw is logged as
  `module <id>: onUndispatched failed: …` and the next still hears it), `addressed` saying whether it
  addresses the deployment (a DM, an @ of one of its accounts; not an adapter's `observe`);
  `onAction: { prefix, handle }`: clicks whose action id starts with the prefix (no two modules'
  prefixes overlap: setup fails), before they are routed; a result (`{ ok: true }` or
  `{ ok: false, reason }`) is the click's and nothing is routed, undefined routes it as usual;
  `resolver(ctx)`: who answers a turn's request before the built-in policy's resolver (the first
  module that gives one; a connected host's `resolve` callout still comes first, an embedder's
  `Policy.resolve` replaces both; a throw or something that is no `Resolver` is the policy's error,
  so the request is denied); and `identities()`: the module's identity entries, asked once right
  after the gateway is built and before its channels run (a throw or anything but identity entries
  fails the start), below the configured identities and a host's map, replaced later by its
  `router.setExtraIdentities`. All four are served from when the gateway is built to the end;
  and `statusLines(sessionKey)`: lines `/status` shows right after the line of what the session
  runs (agent, harness, model), before its working directory, the modules' in registration
  order (a throw or anything but an array is logged as `module <id>: statusLines failed: …` and
  gives none; entries that are not strings are left out), served to the end; and
  `scheduledMessage({ schedule, operationId })`: a `message` schedule fires, asked of each module
  in registration order until one answers `true` (it sent it, as one of its own principals: the
  external MCP endpoint sends a client's schedule as that client's `send_message`); with none the
  kernel sends it as the daemon's message; a throw is the firing's failure (redone, SC-1), and
  while the modules stop every firing fails that way. A peer's schedule (set through
  `KernelContext.schedules.addAs`, `schedule.module` the module's id) is asked of that module
  alone: `false`, no hook, or the module off or not registered ends the firing, and nothing goes
  out (SC-3), but the schedule is kept (a one-shot stays at that time and fires at the next start
  as a missed one, SC-2); `scheduledWake({ schedule, operationId })` is asked the same way for a
  peer's wake (`action: "host"`): `true` and the kernel hands it to the host, anything else ends
  the firing.

The registry checks every manifest and what they claim together (ids; config sections and
aliases; tools, commands and features are each one module's and never the kernel's). Its option
`fields` keeps a module's settings and status where they were before it was a module
(`bundle.ts`: `{ 'external-mcp': { config: 'externalMcp', status: 'externalMcp' } }`, `{ presets:
{ config: 'presets', sectionAfter: 'harness' } }`): `Config.<config>` is the same object as its
settings in `Config.modules` (deprecated, one release; given another value or removed before
`Gateway.start`, it still decides), `sectionAfter` is the file's own key its section comes right
after in the file schema (where it was before it was a module's, so the errors of a file with
several mistakes come in the order they did), and
`GET /api/status` has `<status>` holding what its `status()` returns while it runs. `schedules`
(`bundle.ts`: `{ 'external-mcp': { schedules: 'external:' } }`) is the start of the `createdBy` of
the schedules its peers set before a schedule recorded its module: those are its peers' too (SC-3;
no two modules' overlap). A `switch`
(`bundle.ts`: `{ strangers: { switch: { path: 'policy.strangers', on: 'ask', off: 'drop' } } }`)
is an old on/off field of the resolved `Config` at a dotted path: `resolveConfig` writes `on` or
`off` there as the module is on or off (deprecated, one release); given another value before
`Gateway.start`, or set in a config without `modules`, it decides, the module being what a file
with that value at the path makes it (the path is one of the module's aliases, its `aliasEnabled`
must say on for `on` and off for `off`, and the module needs no other module). The
lifecycle has five steps:

1. **resolve** in `resolveConfig` / `loadConfig`: `Config.modules` lists every registered module
   on or off with its settings (absent when the registry is empty). A module that is on and
   needs one that is off is a config error.
2. **setup** in `Gateway.start`, before the gateway builds its ingress: every module that is on
   builds its instance; what it returns must match its manifest (a handler for exactly its tools
   and commands). A `setup` that throws or returns something else fails the start with a
   `ConfigError` naming the module. The `KernelContext` is late-bound: only `id` and `log` work
   during `setup`.
3. **start** after the channels, the local socket and the console run, in registration order.
   One that throws fails the start; those started before it are stopped. The error names the
   module (`module <id>: start failed: …`), unless it is a `ConfigError` or `TokenError`: those
   name the setting themselves and are thrown as they are (`aio serve` exits 2).
4. **stop** first when the daemon stops, in reverse order, each bounded (2 s); failures are
   logged.
5. A change to a module's section takes effect at the next start: the console answers
   `applied: "restart"`.

The daemon assembles from the kernel's entries and the active modules' (a module that is off is
not there at all): the model tool catalog (`toolCatalog`: the kernel's output and reach tools,
`KERNEL_TOOL_NAMES`, in `TOOL_DEFS` order, then the modules'; `agents.<name>.tools` may list a
module's tool while it is on, and naming one of a module that is off is a config error saying
which module, `"watch_add" is a tool of module tools.watch, which is off`), the chat command
table (`/help` lists the kernel's commands, then the modules', a module command with
`helpBefore` right before that kernel command's line; the `/name` of a module that is off is an
ordinary message), the `host.hello` features, and `GET /api/status` `modules`
(`[{ id, origin, enabled, status? }]`, every registered module). With no module the tool list,
`/help`, the features and the error texts are byte for byte what they were before.

`KernelContext` gives a module views of the daemon, each one of the gateway's own capabilities,
the same whatever its origin.
A module is in-process code the composition root, the embedder or the config file (`modules`)
registered, as trusted as the daemon (INVARIANTS ID-3 boundary 2): the views keep it to the
kernel's rules (a peer's origin only, ID-10; no evidence grant; `policy` is a frozen view, asked
and never set), they are no sandbox
(`db` is the whole records database, launched sessions' env values included). They are: `log` (prefixed `module <id>: `), `events` and `head` (a session's log),
`appendNative` (a durable native event in a log of the module's own, such as
`external:<client>`), `sessions` (`list`, `known`, `agentOf`), `status`, `stopping`, `policy` (frozen: assigning a hook throws),
`records` (values under `module:<id>:`), `db` (the log's database, unrestricted; name your tables `module_<id>_…` and leave the host's alone),
`topics` (`bySession`, `siblings`, `titleSource`, `setAutoTitle(topicId, expected, title, turnId?)`:
a generated title, set only while the topic's title is still generated and still the one the
module read, then the latest card edited to carry it; it answers a promise: where an
`outbound.scoped` host checks the topic (U20) the title is asked of it first and kept only when
it answers `allow`; `rotate(sessionKey, turnId, { title, summary, operationId })` and
`switch(sessionKey, turnId, { topicId, operationId })`: the kernel's handover of the turn running
in the session, refused for any other turn, under TP-1 whoever calls: once per turn, the same
`operationId` again answering what that one did, only from the conversation's current topic,
never a message just handed here, never to the turn's own topic), `watches` (`add`, `remove`, `list`: as the session's agent,
`agentOrigin`, a watch always delivering into the session; `Policy.watch` decides), `schedules`
(`add(sessionKey, draft, turnId?)`, `remove`, `list`: as the session's agent, a turn only into
the session, nothing for the host, the owner's limits, a route only from its running turn
`turnId` and only where that turn may send; `addAs(origin, draft)`, `removeAs`, `listAs`: as a
peer, never a person, a host, the kernel or an owner, messages and wakes for the host only, its
own only; SC-3), `live`
(`join(sessionKey, turnId, a)`, `say`, `leave`: the kernel's live mechanism, decision 16; a join
only for the turn running in the session), `agents` (`names()`: the agents a chat may talk to,
not task agents; `tools(agent)`: the tools an agent's
sessions are offered, its list or for `tools: true` the endpoint's whole catalog), `router` (`identify`, its own `setExtraIdentities`, `newTopic`,
`conversationAgent`, `setConversationAgent` (`/agent`; an unknown or task agent throws), `record`: an input's routing record), `lanes` (`has`, `open`, `command`,
`input`: a peer's input the module stamped, any other origin kind is refused; `harness`: what the
module may run beside a configured agent's open lane, `{ ephemeral(turnId), ephemeralTurn({ turnId,
prompt, instructions }) }`, undefined for a task run's or the unconfigured default agent's: one
ephemeral turn on the instance a turn of the session ran on, when it declares `ephemeralOpen`,
answering the text of its answer (undefined when it does not complete within 30 s). A module never
gets the harness adapter: the kernel sets the turn's session (a throwaway one, in the session's
working directory, none of the host's tools), its run (that turn's, at low effort in the default
mode, under a read-only profile named after the module that never asks) and its one input (the
kernel's, `via` the module's id); the module gives only the prompt and the instructions, and
anything else it passes is dropped), `runConfig` (`get(sessionKey)`: what the session's next
turn runs, the instance, what its adapter declares (`compact`, Plan mode, the owner's profile
switch) and the run with what is set for the session over the agent's; `set(sessionKey, o)`:
set or clear (`null`) the session's preset (one the module providing named run defaults gives),
model, effort, mode and owner profile from its next turn, only those keys and values; `presets()`:
what that module gives, in its order; `offering(cap)`: the
configured instances declaring Plan mode or the profile switch, by display name, else the
registered kinds that do. The daemon keeps what is set (its records, `run:<sessionKey>`) and
applies it over the agent's policy's plan whether or not a module is on), `channelFor`, `resolveRoute`, `send`
(through the outbox; `external` names the client outside the daemon it sends for, kept in the
in-flight mark, EX-8; the kernel says what it is, U20: a client's message is `tool`, which an
`outbound.scoped` host checks where its scope is, any other the daemon's own `notice`), `settled`,
`outbound(from, to, content?)` (the outbound check of a send that is no turn's reply, DL-6; with
`content`, an `outbound` + `outbound.content` host may answer `{ hold: true, reason? }`), `hold`
(settle such a send `held`, never sent), `owner` (the owner's principals, `policy.owners` and `AGENTS_IO_OWNERS`, and the
fixed `policy.ownerSessionKey`, if any), `ownerRoute`, `redispatch`, `explain` and `host`
(`connected`, `answers`, `heldBy`, `external`: the `external` callout, `isToken`: a module never
gets the host token).

The watch, schedule, live and topic tools (`src/tool-modules.ts`) are such modules over host-mcp's library:
each declares its group of `TOOL_GROUP_DEFS` (`@agents-io/host-mcp`; a module tool that is one of
these definition objects is listed and checked exactly as `TOOL_DEFS` has it, so the tools a
harness is offered are byte for byte what the kernel offered) and runs it with
`watchToolHandlers(k.watches)`, `scheduleToolHandlers(…)` over `k.schedules`, `liveToolHandlers(…)`
over `k.live`, `topicToolHandlers(…)` over `k.topics`; the topic tools add the hint (`inputHint`)
for an agent offered one of them. The watches and their routing, the schedules and their firing
(SC-1..SC-3), the live mechanism (its protocol, events and LN invariants) and the
topic handover with its rules (TP-1: the kernel checks them for every caller; the tools check the
same ones first, `handoverRefusal` from `@agents-io/session`) stay the kernel's. The live tools are offered also when no channel can open a
live, as before (dropping them then would change the tool list: a later change).

The stranger approval (`src/strangers.ts`, `strangersModule`) is such a module over those four
hooks: off unless `policy.strangers: "ask"` (its alias, where the setting always was; `drop` or
nothing leaves it off) or its section `strangers` (only `enabled`) is in the file. A stranger's
message addressed to the deployment becomes a card in the owner's chat (`ownerRoute`, the
kernel's), its buttons (`aio:stranger:`) let the messages in through `redispatch`, its guests are
its identities, and a guest's turn asks the owner (`resolver`). Its tables keep their names
(`daemon_stranger_asks`, `daemon_guests`), so guests and open asks carry over. A channel whose
adapter declares `ChannelCaps.openInbox` (mail: anyone may write to it) is never asked about.

The owner's run-config chat commands (`src/owner-commands.ts`, `ownerCommandsModule`) are such a
module over the command table and `statusLines`: `/agent` (`agents.names`,
`router.setConversationAgent`), `/preset`, `/model` and its alias `/effort`, `/plan`, `/bypass`
(`runConfig`), `/compact` (the call's `compact()`) and the `/status` line `Plan mode … · bypass …`,
their `/help` lines before `/tui`'s (`helpBefore`), every reply as when the kernel answered them.
On unless `ownerCommands: { enabled: false }` (its section, only `enabled`): off, the seven are
ordinary messages and `/status` has no Plan line, while what was set keeps applying. The store of
what is set, `Policy.plan` with it applied (`withRunOverride`) and the IO-control commands
(`/help`, `/status`, `/stop`, `/steer`, `/answer`, `/new`, `/topics`, `/switch`, `/tui`) stay the
kernel's; the presets `/preset` lists and sets are the presets module's, asked through
`runConfig`.

The presets (`src/presets.ts`, `presetsModule`) are such a module over `runDefaults`: its section
`presets` (a map of names, `entries`: `{ harness, model?, effort?, description? }`, closed) is
where it always was in the file schema, after `harness`; its `resolve` checks the names (letters,
digits, `.`, `_`, `-`, at most 64; `default` is reserved) and that each `harness` is a configured
instance (`ctx.harnesses`), with the errors as before. On whenever registered (there is no
`enabled`); nothing runs (its `setup` returns an empty instance). The daemon asks it what a preset
gives through `NamedRuns` (the kernel's `run-defaults.ts`; `Gateway.namedRuns`), for an agent's `preset`,
`run.start` `overrides.preset`, the preset set for a session (each turn: one no longer given is
`stalePreset`, the agent's own runs) and `/preset`'s list. `Config.presets` (deprecated, one
release) is its settings. A registry without it (`coreRegistries()`, an embedder's own) has no
presets; one of someone else's providing `runDefaults` takes its place.

Not served yet: `ModuleManifest.admin` (registering a module with it fails), and of the
instance the other `hooks` (`onTopicChanged`, `planRun`, `harnessFor`) and `localFrames`
(setting one fails the setup, naming it; a hook that is not a function too). They were sketched
for the Claude Code terminal, which became a harness capability instead (`HarnessAdapter.takeover`,
"Harness instances" above); each is served when a module needs it. A module
section's strings (and a `modules` entry's `config`) are redacted by the console's general rule (a
secret-looking key); `x-credential` marks in a module's schema are not read yet.

## Library

`import { Gateway /* = Daemon */, LocalClient, resolveConfig } from '@agents-io/daemon'`:
`Gateway.start({ config, … })` starts everything in-process (tests and e2e use
`harness` / `buildHarness` / `channels` to inject fakes); `LocalClient` speaks both
client and host frames (`hello`, `runStart`, `runEndedOf`, `inboundRead`, `onRequest('inbound' | 'policy', …)`, …).
Everything `@agents-io/kernel` and `@agents-io/console` export is exported here too; where a
function or class of theirs takes registries and defaults to none, this package's
(`src/defaults.ts`) defaults to the built-in ones (`builtinHarnesses`, `builtinChannels`,
`builtinModules`): `Gateway` (`start`; it also gives the kernel the console package's
`consoleFactory` as `GatewayOptions.consoleFactory` and this package's `aio` as
`GatewayOptions.cli`, and its `console` and `configStore` are typed as the console package's
`ConsoleServer` and `ConfigStore`), `resolveConfig`, `loadConfig`,
`loadConfigModules`, `importConfigModules`, `configFileSchema`, `ConfigStore`, `InstanceHarness`
(without `profilesInOpen`, what the built-in registry says of the kind), `buildHarness`,
`isCredential`, `redact`, `unredact`, `implicitEnv`. `ConfigFile`, `RESERVED_CHANNEL_IDS` and
`CONFIG_DIR_KEYS` are the built-in registries', and `Config`, `ConfigFile`, `ChannelEntry`,
`ResolvedChannel` are typed for the built-in channel types and modules. The classes are the
kernel's and the console's with these defaults: `instanceof` either one holds for the instances of both.

A config naming module files (`modules` entries, module channel files exporting a descriptor) is
loaded as `aio serve` does: `const r = await loadConfigModules({ path })` (or
`importConfigModules(raw, { baseDir })`; both take a `moduleRegistry` / `channelRegistry` to
extend and the `harnessRegistry` the daemon runs, whose admin contributions a descriptor's must
not repeat, default the built-in ones), then `loadConfig({ path, ...r })` and
`Gateway.start({ config, ...r })`, the same registries to both (`r.importModules`, the same import
over the registries given, lets the console read a document it validates, shows or applies as the
next start would). The feature modules are registered
after the given ones (`RegisteredModule.entry` names their file and export, `ModuleRegistry.fromEntry`
finds one); the channel registry's `module` type is one bound to what the files export
(`moduleChannelType(files)`, with their admin contributions after the types'). A config file that
names none gives the registries back unchanged.

### The kernel without modules (core-only)

The kernel alone is its own package, `@agents-io/kernel` (`packages/kernel`): it depends on no
module package (no channel or harness package, not this one), and a registry it is not given is an
empty one. `coreRegistries()` (`packages/kernel/src/core.ts`) gives a harness, channel and module
registry with nothing registered: no harness kind (no Claude Code, no Codex), no channel type (no
lark-bot, mail, bridge or `module` entry), no feature module (no topic titles, owner commands,
presets, stranger approval, watch / live / topic tools or external MCP endpoint). Give the same
registries to the config and the gateway (or none to either), and pass the channel and the
harness yourself:

```ts
import { Gateway, coreRegistries, resolveConfig } from '@agents-io/kernel';

const registries = coreRegistries();
const config = resolveConfig({ dataDir, policy: { owners: ['chat:alice'] } }, { env: process.env, baseDir, ...registries });
const gw = await Gateway.start({
  config,
  ...registries,
  harness: myHarness, // a HarnessAdapter: every instance of the config is this one
  channels: [{ adapter: myChannel }], // ChannelAdapters: with no channel type, the only channels
  // console: true, consoleFactory, // the console API: `import { consoleFactory } from '@agents-io/console'`
});
```

- The console API is not in the kernel: it is `@agents-io/console`, which depends on the kernel.
  Give its `consoleFactory` (`GatewayOptions.consoleFactory`) to serve it; without one there is no
  config store, and `console: true` fails the start with a `ConfigError` naming the option.
- A config that configures no harness resolves, with no kind registered, to one instance,
  `embedded` (`EMBEDDED_HARNESS`; its run has `model: ''`): it stands for the adapter you pass
  (`GatewayOptions.harness`, or `buildHarness` for one adapter per instance). `Gateway.start`
  without either fails with a `ConfigError` naming the instance. `harnesses` may still list
  `use: "module"` instances.
- A config that uses something only a module has fails the load (`ConfigError`), naming it after
  the schema errors: a channel type (`channels[0].type: no channel module "lark-bot" is
  registered (registered types: none)`), a harness kind (`harnesses.cc.use: no harness module
  "claude-code" is registered (registered kinds: none; or "module")`, and the same for the older
  `harness` block), a module's config section (`externalMcp: not a key of the config, and no
  registered module has a section of that name`), a console setting a channel module adds
  (`console.larkBotCommand: …`). A value that does not look like a name is not repeated. An
  agent's `preset` fails too (`agents.a.preset: unknown preset "fast" (no registered module
  provides presets)`), and a task run's `overrides.preset` is answered `bad_override`.
- What runs is the kernel's alone: the chat commands `/help`, `/status`, `/stop`, `/steer`,
  `/answer`, `/new`, `/topics`, `/switch`, `/tui` (`/model`, `/plan`, … are ordinary messages);
  the six kernel model tools (`KERNEL_TOOL_NAMES`) for an agent with `tools`; the kernel's
  `host.hello` features (`FEATURES`); the console's core endpoints (`/api/bots/lark` is an
  unknown route, 404). The session log, lanes, outbox, requests, host inbound queue, explain and
  the host protocol are the same as in the bundled `aio`: `packages/kernel/test/core-only.test.ts`
  runs the kernel's promises (IN-1, IN-5, LN-1, LN-2, LN-10, DL-1, DL-2, EX-2, RQ-1, HQ-1) on it
  with testkit's `FakeChannel` and `FakeHarness`, importing nothing but the kernel (and the
  console package for the console API).
- A harness whose terminal UI takes a session over (`HarnessAdapter.takeover`) gets the CLI its
  helpers run as from `GatewayOptions.cli` (`TakeoverServices.cli`); the kernel has none of its
  own, so without it `aio tui` / `tui.attach` on such a session is answered `unsupported`.
  This package's `Gateway.start` gives its `aio` (`dist/cli.js`).
- `@agents-io/daemon` still works this way too (`coreRegistries()` given to both), and loads the
  module packages without running their code.

What changed for embedders with backend key levels (read keys, INVARIANTS PB-7):

- `ConsoleHost.backendOf(token)` returns `{ id, access } | undefined` (it returned the id). A
  console of your own must pass both to `HostFrames.attachBackend(peer, id, access?)`, whose third
  argument is new and optional (default `readwrite`): a connection attached without it is held to
  the read-write key at `host.hello`.
- `ConsoleHost.backends.key(id, op, access?)`, `Gateway.backendKey(id, op, access?)`,
  `LocalClient.backendsKey(backend, op, access?)` and `HostServiceDeps.backendsAdmin.key` take the
  level as an optional last argument (default `readwrite`); the result carries `access`.
- `BackendKeys.verify` returns `{ id, keyId, access }`, `current(id, keyId, access)` takes the
  level, `list()` rows carry `access`; `DaemonRecords.backendKeys()` rows carry `access`,
  `putBackendKey(backend, hash, at, access?)` and `delBackendKey(backend, access?)` take it
  (without one, `delBackendKey` removes both levels). `Peer.auth.backend` carries `access`.
- `HostService.backendConnections(id)` counts read-write connections only;
  `backendReadConnections(id)` counts the read ones. `dropBackend(id, reason, access?)` closes one
  level's connections when given a level.
- `HostQueue` gains `peek(target, { after, limit?, waitMs?, signal? })`, `ackedOf(consumer)` and
  `targetHead(target)`: reads that register no consumer and write nothing.
- Feature modules may not declare the features `backends.access` or `blobs.read`.
- `MAX_OBSERVER_WAITS` (4) and `MAX_OBSERVERS` (32) are exported: the waiting long-polls a read
  connection may hold and the read connections a backend may have; one more answers `busy`.
- Storage: read keys are rows of a new table, `daemon_backend_access_keys`;
  `daemon_backend_keys` is unchanged, so a database opens under an older daemon as before (which
  does not know the read keys).

What changed for embedders with core-slimming §4 P2 item 5 (the kernel without modules):

- New: `coreRegistries()`, `Registries`, `EMBEDDED_HARNESS`.
- With an empty harness registry, a config that configures no harness no longer fails
  (`no harness kind is registered: configure \`harnesses\``): it has the `embedded` instance
  above.
- An `invalid config: …` error whose file uses a channel type, harness kind, top-level key or
  console setting the registries lack has one more clause per such use after the schema's errors
  (above). The schema's errors and their order are as before; a file the schema accepts gets no
  new error. With the built-in registries this adds the clause to a misspelt type, kind or
  top-level key (`fooBar: not a key of the config, …`).

What changed for embedders with core-slimming G3:

- Harness kinds come from a `HarnessRegistry` (exported, with `builtinHarnesses`: Claude Code,
  then Codex). `resolveConfig` / `loadConfig` and `Gateway.start` take `harnessRegistry` (default
  the built-in one; give both the same); `configFileSchema(registry)` is the file schema over it
  (`ConfigFile` is the built-in one's). A `HarnessInstance` is `{ kind: string, launch }`: the
  kind's settings moved from `claude` / `codex` / `module` to `launch` (same values; their types
  are `ClaudeLaunch` from `@agents-io/harness-claude-code`, `CodexLaunch` from
  `@agents-io/harness-codex`, `ModuleLaunch` here). Deprecated, kept for one release: an
  instance `resolveConfig` / `loadConfig` returns still has the old field (`claude`, `codex`,
  `module`; `HarnessRegistryOptions.launchAliases`, which `builtinHarnesses` sets) as an accessor
  of `launch`: reading it reads `launch`, writing it (e.g. `inst.claude = { ...inst.claude, claudePath }`
  before `buildHarness`) writes `launch`. It is not enumerable, so a spread or JSON copy has only
  `launch`. Move to `launch`. `codexStateDir` moved to
  `@agents-io/harness-codex`; `HarnessKind` is a `string`. `buildHarness(instance, blobs?, { registry, log, harness })`
  builds through the kind's `create`. `InstanceHarness` puts the instance's `profiles` into the
  open options of a `module` instance and of a kind that declares `profilesInOpen` (Claude Code),
  as before.
- `GatewayOptions.buildHarness` is called with each instance as configured, and for a task run
  with that instance carrying the run's cwd and env. It is no longer called with a rewritten
  instance (env merged, stdio transport, `CODEX_HOME` as its home) for a launched session with
  env on a Codex instance: the daemon reads the `sessionEnv` of the adapter `buildHarness`
  returned for the instance and calls its `ownProcess({ env, cwd })` (`CodexHarness` does the
  rewrite itself). An adapter that declares nothing (a test fake) takes the session's env in its
  open args (`'open'`). It is also called, for a launch with env on an instance that is
  unavailable for now, with that instance and `unavailable` cleared: only to read the returned
  adapter's `sessionEnv` (nothing is opened on it). Both copies (this one and a task run's) are
  spreads of the instance, so they carry `launch` but not the deprecated `claude` / `codex`
  alias.
- A `use: "module"` instance whose adapter cannot be built because it is unavailable for now (an
  `env:` reference in its config is not set, so its factory never ran) refuses a launch with env
  (`launch_unsupported`, saying why it is unavailable); before, such a launch was accepted and
  pinned. A cwd alone is fine.
- `/compact`, `/plan`, `/bypass`, the Plan line of `/status` and `session.compact` follow what the
  session's adapter declares (`HarnessAdapter.compact`, `modes`, `ownerProfileSwitch`,
  `displayName`), no longer the instance's kind. Deprecated, kept for one release: an adapter you
  pass (`GatewayOptions.harness`, or one `buildHarness` returns, wrapped in `InstanceHarness` or
  not) that declares none of the four still gets its instance kind's (`HarnessModule.declares`:
  `/compact` on a claude-code instance, Plan mode and the owner's profile switch on a codex one),
  so a test fake standing in for Claude Code still compacts. Make your adapter declare what it
  stands in for (e.g. `compact = { command: '/compact' }` for Claude Code; `modes = ['plan']` and
  `ownerProfileSwitch = true` for Codex): once it declares any of the four, only its own
  declarations count, and the fallback goes away in the next release.

What changed for embedders with core-slimming G2 (channel types):

- Channel types come from a `ChannelRegistry` (exported, with `builtinChannels`: lark-bot, mail,
  bridge, module, and `CORE_CHANNEL_IDS`). `resolveConfig` / `loadConfig` and `Gateway.start`
  take `channelRegistry` (default the built-in one; give both the same), and
  `configFileSchema(registry, channels?)` is the file schema over both registries (`ConfigFile`
  is still the built-in ones'). `ChannelEntry` and `ResolvedChannel` keep their shape;
  `RESERVED_CHANNEL_IDS` is `builtinChannels.reservedIds` (same value). `LarkChannelConfig` moved
  to `@agents-io/channel-lark-bot` (still re-exported here, deprecated, one release).
- The gateway builds every configured channel through its type's `ChannelModule.create`
  (`GatewayOptions.channelAdapter` still wins when it returns an adapter); `init.stateDir` is
  `<dataDir>/channels/<type>.<account, URI-encoded>`, so a Lark bot's stays
  `channels/lark-bot.<account>` (a type whose entries share an account divides it: the `module`
  type gives a module file's descriptor `channels/module.<account>/<hash of the file and export>`). The gateway imports no channel package. An entry it cannot
  build fails `Gateway.start` with a `ConfigError` (exit 2) naming the entry and its type: a type
  the gateway's registry lacks (the config was resolved with another one), or a `create` that
  returns no `BuiltChannel` (no `adapter` with `id`, `caps`, `start` and `send`; a `close` or
  `idKnown` that is not a function). A `create` that throws fails it with its own error. Only the
  shape of what `create` returns is checked: what its adapter does once started is not (a `start`
  that returns no promise, a `caps` that throws or returns no caps fail as their own error, such
  as a `TypeError`, not as a `ConfigError`).
- `new ChannelRegistry(modules)` checks each module: its type name is ASCII letters, digits, `-`
  and `_`, starting with a letter or digit (owners are `<type>:<owner>` and state directories
  `<type>.<account>`, so no `:`, `.` or `/`), `entry` is an object, `resolve` and `create` are
  functions, the optional hooks are functions when present and `ids` is an array of non-empty
  strings. A wrong one throws, naming the type and the member, so a type an entry passes
  `resolveConfig` with has a `create` to build it. The built-in types pass.
- The evidence an entry gives without an `evidence` grant is the registration's, never the
  module's: `new ChannelRegistry(modules, { defaultEvidence: { <type>: 'caps' | 'ungranted' } })`,
  default `ungranted` (`device_only` only). `builtinChannels` gives lark-bot and mail `caps`,
  bridge and module nothing, as before. An entry's channel id belongs to
  `<type>:<ChannelModule.owner>` (the type alone without `owner`): `bridge:[command, args]`,
  `module:[file, export]`, `lark-bot`, the same strings as before. The registry also has
  `owner()`, `idOf()` and `mayUse()`.
- The console's credentials in a channel entry are what its type marks: strings at or under a
  schema marked `x-credential` (a bridge's `env`) and `ChannelModule.isCredential` (a bridge
  argument after a secret-looking flag, mail `auth.pass` / `auth.accessToken`, a Lark app's
  `appSecret` / `encryptKey` / `verificationToken`): the same fields as before. What the
  console says of a literal one there is the type's too when it has advice of its own
  (`ChannelModule.credentialHint`: a bridge argument is visible to other local users, the same
  text as before), else the general one. `isCredential`,
  `redact` and `unredact` take an optional channel registry; `ConfigStoreOptions` takes
  `harnessRegistry` and `channelRegistry` (the gateway gives its own).
- `Gateway.larkBots` is gone: the console's Lark bot provisioning is built by `bundle.ts`
  (`builtinConsoleParts`, only when the registry has the built-in lark-bot type) until G5 makes
  it a route the lark-bot module contributes. The HTTP API is unchanged.

What changed for embedders with core-slimming G5 (admin contributions):

- Modules contribute to the console: `AdminContribution`, `AdminRoute`, `AdminContext`,
  `ConfigAccess` (`@agents-io/protocol`, `admin-module.ts`) are new, and `ChannelModule.admin`
  is an `AdminContribution`. The gateway builds one `AdminContext` per contribution of its
  channel registry when the console starts, calls `mount`, serves `routes` after the core ones
  and calls the mount's `close` when the console is gone (a `mount` that throws fails
  `Gateway.start`). `new ChannelRegistry` checks the contributions (routes: GET / PUT / POST,
  under `/api/`, status 200 or 202, a `response` schema and a `handle`, never `public`) and
  refuses a route, a console key or a schema name two types contribute, and a route that is a
  core endpoint; `ChannelRegistry.adminContributions` lists them. `adminEndpoints(registry)`
  is the endpoint table (`ADMIN_ENDPOINTS` still lists the core endpoints only).
- `builtinConsoleParts`, `ConsoleParts` and `ConsolePartsInit` (`bundle.ts`) are gone, and so
  are `BotProvisioning` and `ConsoleHost.larkBots`: a host that builds a `ConsoleServer` itself
  gives `ConsoleHost.routes` (`ContributedRoute[]`, each route with its `AdminContext`); Lark
  bot provisioning is `larkBotAdmin`'s `mount` and `routes` (`@agents-io/channel-lark-bot`,
  `larkBotChannelModule.admin`). A host that uses `Gateway` changes nothing.
- The `console` section takes the registered types' keys (`AdminContribution.console`) between
  the console server's keys and `liveChannels`, so `console.larkBotCommand` stays where it was,
  with the same default. `ConsoleConfig` has no typed `larkBotCommand` any more: the types'
  settings are an index signature (`config.console.larkBotCommand` still holds the value at
  run time, typed `unknown`); `consoleSettings(section, keys)` resolves one contribution's.
  `CREATE_LARK_BOT` moved to `@agents-io/channel-lark-bot` (still re-exported here, deprecated,
  one release). With a registry without lark-bot, `console.larkBotCommand` is an unknown key.
- `ConfigStore` implements `ConfigAccess` (it gained `envRefs`); lark-bot's `ProvisionConfig` is
  `ConfigAccess` without `envRefs`.
- A daemon whose registry lacks lark-bot answers `/api/bots/lark` with the 404 of an unknown
  route (`no POST /api/bots/lark`), no longer `bot provisioning needs a config file`. A daemon
  without a config file that serves the console makes an empty private `<dataDir>/provision`,
  and its `POST /api/bots/lark` checks the body (400) before answering 404. The HTTP API, the
  config file and the JSON Schema files are otherwise unchanged.

What changed for embedders with core-slimming G6 (feature modules):

- New: `ModuleManifest`, `ModuleInstance`, `KernelContext` and their parts (`@agents-io/protocol`,
  `module.ts`); `ModuleRegistry`, `builtinModules` (empty), `ModuleHost`, `resolveModules`,
  `KERNEL_CAPABILITIES` (`@agents-io/daemon`); `toolCatalog`, `moduleToolInput`,
  `HostToolsOptions.modules` (`@agents-io/host-mcp`); `AdminModule` and the optional
  `AdminStatus.modules` (`@agents-io/protocol`).
- `resolveConfig` / `loadConfig`, `Gateway.start` and `ConfigStoreOptions` take an optional
  `moduleRegistry` (default `builtinModules`; give all of them the same: `Gateway.start` fails with
  a `ConfigError` when `Config.modules` does not name exactly its registry's modules).
  `configFileSchema(harnesses, channels?, modules?)` adds the modules' sections (`ConfigFile` is
  still the built-in registries'). `Gateway.moduleRegistry` and `Gateway.modules` are readable.
- `GET /api/status` has `modules` (an empty array here). Nothing else changes: the config file, the
  tools a harness is offered, `/help`, the `host.hello` features and every error text are as
  before.
- Since the review of core-slimming: a module acts in a session only as a peer (an agent outside
  this daemon). `KernelContext.lanes.command(cmd, origin)` rejects an origin that is not
  `kind: "peer"` (it took any before), and both it and `lanes.input` reject a principal carrying
  the `owner` label or named in `policy.owners` (the default policy runs an owner's turn with
  `bypass`). `lanes.input` drops `channelContext.nativeCommand` and `loopGuard` (only the kernel
  sets them). No built-in module is affected: the external MCP endpoint, the one caller, stamps its
  clients' inputs as peers that are never owners.

What changed for embedders with core-slimming G6 step 1 (the external MCP endpoint is a module):

- `builtinModules` registers `external-mcp` (`externalMcpModule`, `src/external-mcp.ts`), so
  `Config.modules` is always there from `resolveConfig` / `loadConfig` (give them and
  `Gateway.start` the same `moduleRegistry`). A config without `modules` at all (built by hand)
  still starts: the endpoint follows `Config.externalMcp`, as before. `ConfigFile` includes the built-in modules' sections
  (`externalMcp`, before `local` as always); `configFileSchema(…, modules)` over another registry
  has only that registry's. `ExternalMcpConfig`, `ExternalMcpClient` and
  `DEFAULT_EXTERNAL_MCP_PORT` are exported from `bundle.ts` now (the same names from the package);
  `Config.externalMcp` is deprecated (one release). `HostServiceDeps.externalMcp` is gone.
- New: `ModuleInstance.features()`, `ModuleResolveContext.valueAt`, `ModuleRegistryOptions.fields`
  (`ModuleFields`), `ModuleHost.report()`, the `KernelContext` members above (`head`,
  `appendNative`, `sessions`, `status`, `stopping`, `router.record`, `lanes.input`, `resolveRoute`,
  `send`'s `external`, `settled`, `outbound`, `host.heldBy`, `host.external`, `host.isToken`).
- The config file, the defaults and every error text are as before. With the endpoint on,
  `host.hello` lists `external.mcp` after the kernel's features (it was between
  `callouts.external` and `session.compact`); `GET /api/status` `modules` lists `external-mcp`;
  the endpoint's log lines carry the `module external-mcp: ` prefix.

What changed for embedders with core-slimming G6 step 2 (topic titles are a module, G4):

- `builtinModules` registers `topic-title` (`topicTitleModule`, `src/topic-title.ts`) first, before
  `external-mcp`. Its section is `topicTitles` (only `enabled`; absent means on, so existing
  configs title topics as before; `topicTitles: { enabled: false }` turns it off). It titles a
  configured agent's topic after its 1st completed turn and every 3rd after, on the instance that
  turn ran on when it declares `ephemeralOpen` (Codex), while the title is still generated; the
  gateway no longer does. `ConfigFile` has `topicTitles` before `externalMcp`; `GET /api/status`
  `modules` lists `topic-title` first.
- New: the hook `onTurnCompleted` (served), `KernelContext.topics.titleSource` /
  `setAutoTitle`, `KernelContext.lanes.harness` (`KernelLaneHarness`), `ModuleHost.turnCompleted`,
  `ModuleHostOptions.defaults`; `TopicTitleSection` from `bundle.ts`. A config without `modules` at
  all (built by hand) still starts and titles topics: `Gateway.start` gives the built-in modules
  without a field what a file without their sections makes them (`resolveModules({}, …)`); a
  third party's module still fails such a config.
- The topic titles, their trigger, the card edit and every error text are as before. Its log line
  `title update failed` carries the `module topic-title: ` prefix; a turn that completes after the
  daemon began stopping its modules no longer starts a title (its result was dropped before).

What changed for embedders with the follow-ups to core-slimming G4 / G6:

- `KernelContext.lanes.harness(sessionKey)` (`KernelLaneHarness`) no longer hands a module the
  harness adapter: `agent`, `instance`, `cwd`, `adapter(instance)` and `run(instance)` are gone,
  `ephemeral(turnId)` and `ephemeralTurn({ turnId, prompt, instructions })` are new. A module could
  open a session on that adapter with any `run.profile` and `options.profiles`, past the policy's
  plan and the deployment's profiles; now the kernel runs one ephemeral turn for it and sets
  everything but the text ("Feature modules" above). The topic titles are as before (the same
  session options, profile, run, prompt and instructions); only the title turn's input id is
  `topic-title:<uuid>` now (it was `title:<uuid>`; it stays inside the throwaway session).
- `KernelBackend` (the gateway's side of `kernelContext`, exported for an embedder that builds
  `KernelContext`s over a kernel of its own) has only required members, so each step that adds
  one breaks such an embedder: G6 step 1 added `head`, `appendNative`, `sessions`,
  `knownSession`, `agentOf`, `status`, `stopping`, `record`, `laneInput`, `resolveRoute`,
  `settled`, `outbound`, `hostHeldBy`, `hostExternal` and `isHostToken`; step 2 added
  `titleSource`, `setAutoTitle` and `laneHarness`; now `laneHarness(sessionKey, module)` takes the
  module's id and returns the narrow `KernelLaneHarness`. An embedder that only uses `Gateway`
  changes nothing.
- `new ChannelRegistry(modules)` refuses a type whose name differs from a registered one's only in
  letter case (`Chat` next to `chat`): their state directories (`<dataDir>/channels/<type>.<account>`)
  are one on a case-insensitive file system (macOS's default). The built-in types are unaffected.
- A bridge (`@agents-io/channel-jsonl-bridge`) handles an inbound frame once the hello of its
  connection is applied, so a frame the peer sends right after answering hello is stamped with
  that hello's channel id and caps even when both arrive in one chunk (it went out with the ones
  before that hello: the offline caps after a failed first connect, so a granted owner was taken
  as a stranger); an inbound frame of a connection whose hello failed or was refused is never
  emitted (the peer is killed and redelivers to the next one). Frames are unchanged.

What changed for embedders with core-slimming G6 step 3 (the watch, live and topic tools are modules):

- `builtinModules` registers `tools.watch`, `tools.live` and `tools.topics` (`watchToolsModule`,
  `liveToolsModule`, `topicToolsModule`, `src/tool-modules.ts`) after `topic-title` and before
  `external-mcp`, so their tools come after the kernel's output and reach tools in catalog order. Their
  sections are `watchTools`, `liveTools`, `topicTools` (only `enabled`; absent means on, so
  existing configs offer the same tools; `{ "enabled": false }` turns a group off). `ConfigFile`
  has them after `topicTitles`, before `externalMcp`; `GET /api/status` `modules` lists them.
  The gateway no longer passes `HostToolsOptions.watches` / `topics` / `live` (or `agentOf`) to
  its `HostTools`, and no longer computes the topic hint itself: the inputs of a current topic
  carry what the modules' `inputHint` gives.
- An embedder that gives `Gateway.start` a `ModuleRegistry` of its own gets these tools only when
  it registers the modules (start from `builtinModules.modules`, as for the topic titles); with a
  registry without them the agents are offered the kernel's output and reach tools and no topic hint. A config
  without `modules` at all (built by hand) still has them: `Gateway.start` gives the built-in
  modules without a field their defaults (on).
- New: the hook `inputHint` (served), `ModuleHost.inputHint`, `KernelContext.watches`,
  `KernelContext.live`, `KernelContext.agents`, `KernelContext.topics.rotate` / `switch`,
  `ModuleTopicHandover`, `KernelWatchResult`, `KernelUnwatchResult` (`@agents-io/protocol`);
  `KERNEL_CAPABILITIES` has `watches`, `live`, `agents`; `ToolModuleSection` from `bundle.ts`.
  `KernelBackend` gains `addWatch`, `removeWatch`, `listWatches`, `rotateTopic`, `switchTopic`,
  `joinLive`, `sayLive`, `leaveLive` and `agentTools` (required, so this breaks an embedder that
  implements it; one that only uses `Gateway` changes nothing).
- `@agents-io/host-mcp`: `TOOL_DEFS` / `TOOL_NAMES` / `ToolName` live in `src/defs.ts` (the same
  exports), next to the new `KERNEL_TOOL_NAMES`, `TOOL_GROUPS` and `ToolGroup`; new
  `TOOL_GROUP_DEFS`, `watchToolHandlers`, `liveToolHandlers`, `topicToolHandlers`,
  `SessionWatches`, `sessionWatches`. `HostToolsOptions.watches` / `topics` / `live` work as
  before (their tools are then the kernel's, and a module offering the same group clashes); a
  module may now offer a tool named like one of the groups' when the host passes no control for it
  (it was refused as a kernel tool). `ModuleToolEntry.input` may be a zod shape (for one of
  `TOOL_GROUP_DEFS`).
- The tools a harness is offered (names, descriptions, input schemas, annotations, order), what
  they answer and every error text are as before; the config error for a tool of a group that is
  off names its module (`agents.<name>.tools: "watch_add" is a tool of module tools.watch, which
  is off`).
- Follow-up: TP-1 is the kernel's for every caller. `KernelContext.topics.rotate` /
  `switch` (`KernelBackend.rotateTopic` / `switchTopic`) checked only that `turnId` is the turn
  running there, and the rules lived in the topic tools' handler: another module with
  `kernel:topics` could hand one turn to two topics, or a message just handed over on again. Now
  the gateway hands a turn over once (claimed before its first await, so a concurrent second call
  finds it; the same `operationId` again answers what that one did; a failed one is not kept),
  never from a topic no longer current, never a turn with no message of its own or whose messages
  were all just handed here, never to the turn's own topic. `rotate` takes `{ title, summary,
  operationId }`, `switch` `{ topicId, operationId }` (it took the topic id); `TopicControl.rotate`
  / `switch` (`@agents-io/host-mcp`) are given the call's `operationId` too. `@agents-io/session`
  exports the rules: `handoverRefusal`, `TOPIC_HANDED_ALREADY`, `TOPIC_ALREADY_HERE`. The tools
  check the same rules before their arguments, so what a model reads is as before.

What changed for embedders with core-slimming G6 step 4 (the stranger approval is a module):

- `builtinModules` registers `strangers` (`strangersModule`, `src/strangers.ts`) after
  `tools.topics` and before `external-mcp`. `policy.strangers` keeps its place, values and
  default (`drop`: off); the new section `strangers` (only `enabled`) turns it on as well and
  decides over `policy.strangers` when both are there. `ConfigFile` has `strangers` after
  `topicTools`; `GET /api/status` `modules` lists `strangers`. `Config.policy.strangers` says
  whether the module is on (`ask` / `drop`, deprecated, one release) and, given the other value
  before `Gateway.start` or set in a config without `modules`, still turns it on or off
  (`ModuleFields.switch`). The gateway no longer builds `Strangers` itself and has no `askOwner`.
- The hooks `onUndispatched` (its argument has `addressed`), `onAction`, `resolver` and
  `identities` are served; new `KernelContext.owner`, `ModuleHost.hooked`, `undispatched`,
  `action`, `resolver`, `identities`, `ModuleHostOptions.switched`, `ModuleFields.switch`
  (`ModuleSwitchField`), `KERNEL_CAPABILITIES` has `owner`; `StrangersSection` from `bundle.ts`.
  `KernelBackend` gains `owner` (required, so this breaks an embedder that implements it).
- `ChannelCaps.openInbox` (`@agents-io/protocol`, optional, additive: the JSON Schemas
  `ChannelCaps` and `ChannelHello` have it) is new and the mail adapter declares it. The stranger
  approval leaves out the messages of a channel that declares it, where it left out the channel
  id `mail` before: the same for the bundled mail adapter, but an adapter of an embedder's own
  under the id `mail` is asked about unless it declares `openInbox`, and any channel (a bridge
  peer's hello too) that declares it is left out.
- The cards, the guests, the held messages, who is asked and every reply text are as before. Its
  log lines carry the `module strangers: ` prefix, and a failure while handling a stranger's
  message is logged as `module strangers: onUndispatched failed: …` (it was
  `topic command reply failed: …`).

What changed for embedders with core-slimming G6 step 5 (the owner's run-config commands are a module):

- `builtinModules` registers `owner-commands` (`ownerCommandsModule`, `src/owner-commands.ts`)
  after `strangers` and before `external-mcp`. Its section is `ownerCommands` (only `enabled`;
  absent means on, so existing configs have the commands; `{ "enabled": false }` turns them into
  ordinary messages). `ConfigFile` has it after `strangers`; `GET /api/status` `modules` lists
  it. `KERNEL_COMMANDS` / `KERNEL_COMMAND_NAMES` / `COMMAND_HELP` are the kernel's alone now
  (`/help`, `/status`, `/stop`, `/steer`, `/answer`, `/new`, `/topics`, `/switch`, `/tui`): an
  embedder that gives `Gateway.start` a `ModuleRegistry` of its own has `/agent`, `/preset`,
  `/model`, `/effort`, `/plan`, `/bypass` and `/compact` only when it registers the module
  (start from `builtinModules.modules`), and a module of its own may now take one of those names
  when it does not.
- New: `ModuleCommandDef.aliases` and `helpBefore`, `ModuleCommandCall.compact()`, the hook
  `statusLines` (served), `KernelContext.runConfig` (`KernelSessionRun`, `KernelRunOverrides`,
  `KernelPreset` in `@agents-io/protocol`), `KernelContext.agents.names`,
  `KernelContext.router.setConversationAgent`, `ModuleHost.statusLines`; `KERNEL_CAPABILITIES`
  has `runConfig`; `OwnerCommandsSection` from `bundle.ts`. `KernelBackend` gains `agentNames`,
  `setConversationAgent`, `sessionRun`, `setSessionRun`, `presets` and `offering` (required, so
  this breaks an embedder that implements it; one that only uses `Gateway` changes nothing).
- `/help`, `/status` and every reply of these commands are byte for byte as before; what a
  session has set (`run:<sessionKey>` in the records) is kept and applied as before.

What changed for embedders with core-slimming G3's native terminal takeover (G6 step 6):

- Whether a session's terminal UI joins it or takes it over is what the instance's adapter
  declares (`HarnessAdapter.attach`: `'join'`, the default, or `'takeover'` with `takeover`),
  no longer the instance's kind. `ClaudeCodeHarness` declares `'takeover'` and has `takeover`;
  `CodexHarness` declares `'join'`. An embedder whose `harness` / `buildHarness` gives a
  claude-code instance an adapter of its own gets the terminal takeover only when that adapter
  declares it too (a test fake: `attach: 'takeover'` and `takeover: (a) => claudeTuiTakeover(a)`
  from `@agents-io/harness-claude-code`); otherwise `tui.attach` asks it for a `nativeClient`,
  as for any joining harness.
- New in `@agents-io/protocol`: `HarnessAdapter.attach` / `takeover`, `HarnessTakeoverArgs`,
  `TakeoverServices`, `HarnessTakeover`, `TakeoverLaunch`; `attach` in `HarnessDeclarations`;
  `HarnessModule.cli` (`HarnessCliCommand`: a command a kind adds to the CLI). New here:
  `HarnessRegistry.cliCommand` (the registry refuses a bad command name, a value that is not a
  function and a name two kinds add). New in `@agents-io/harness-claude-code`:
  `claudeTuiTakeover`, `ClaudeTuiSettings`, `tuiBridge`, `TUI_BRIDGE_COMMAND`,
  `ClaudeCodeHarnessConfig.tuiCommand` (the command its terminal UI runs as; the kind sets it to
  the instance's `executable` as written).
- The daemon no longer has `tui-claude.ts` or `tui-bridge.ts` (neither was exported): they are
  `harness/claude-code/src/takeover.ts` and `bridge.ts`. `aio tui-bridge` is the claude-code
  kind's CLI command now, the MCP config the takeover writes runs it as before
  (`node <daemon dist/cli.js> tui-bridge`). Each takeover listens on a local port of its own,
  closed when it ends (before, all of them shared one until the daemon stopped).

What changed for embedders with the merge of origin/main (b9b35ed, 2026-11-24):

- Origin's features are in: `deliver.update`, `conversation.create`, `message.ack`,
  `history.read`, `session.prewarm`, `host.hello` `optIn` (`item.tool`), the test hooks
  (`test.replay`, `test.fault`, `GatewayOptions.testHooks`), the U20 exit checks of an
  `outbound.scoped` host, schedules (`Gateway.schedules`, `putSchedule`, `removeSchedule`,
  `listSchedules`; config `schedules`, `timeZone`, `policy.scheduleLimit`,
  `policy.scheduleMinMinutes`; `aio schedule`), `DaemonRecords.sentByUs`. They are the kernel's,
  and so are their `host.hello` features (`FEATURES`, in origin's order; `external.mcp` is still
  the external MCP module's, after them).
- The schedule tools (`schedule_*`) are the built-in module `tools.schedules`
  (`scheduleToolsModule`, registered after `tools.watch`, section `scheduleTools`, only `enabled`,
  absent means on): the tool list a harness gets is origin's byte for byte. An embedder with a
  `ModuleRegistry` of its own has them only when it registers the module.
- `KernelContext`: new `schedules` and `hold`; `outbound` takes an optional `content` and may
  answer `KernelHold`; `send` stamps the send's U20 kind; `topics.setAutoTitle` answers a
  promise and takes the `turnId` the title was made after; `ModuleHooks.scheduledMessage` is
  served; `ModuleToolCall.turn` is set also for a tool that needs no turn while one runs;
  `KernelSendResult` may be `held` (with `reason`). `KERNEL_CAPABILITIES` has `schedules` and
  `hold`. `KernelBackend` gains `addSchedule`, `removeSchedule`, `listSchedules`, `addScheduleAs`,
  `removeScheduleAs`, `listSchedulesAs` and `hold`, its `outbound` takes `content` and its
  `setAutoTitle` is async with `turnId` (required, so this breaks an embedder that implements it;
  one that only uses `Gateway` changes nothing). `ModuleHost.scheduledMessage` is new.
- `@agents-io/session`: `LaneOptions.onTurnCompleted` gets a third argument, `checked`.
  `@agents-io/host-mcp`: `TOOL_GROUPS.schedules`, `TOOL_GROUP_DEFS.schedules`,
  `scheduleToolHandlers`, `sessionSchedules`, `SessionSchedules`, `scheduleRouteRefusal`;
  `HostToolsOptions.schedules` (`ScheduleControl`), `toolNames`, `kept`, `exit`.
- `ChannelCaps.pacing.openOnProcess` is new; the Lark adapter declares it (and no longer
  `requireAnswerToOpen`); a channel entry's `openOnProcess` overrides it.

After the review of that merge (2026-11-24; INVARIANTS SC-1, DL-7):

- A schedule firing that fails for good is over: `@agents-io/session` exports `FinalFiringError`
  and `isFinalFiring` (any error with `final: true` counts); `ScheduleDispatcherOptions` gains
  `onFailed(schedule, scheduledAt, err)` and `retry { minMs, maxMs }` (default 10 s doubling to
  15 min for the other failures, which are no longer retried at once), `onError` gets a third
  argument `retryInMs`, and `ScheduleRegistry` gains `fail` and `nearest(except)`. A module's
  `ModuleHooks.scheduledMessage` throws an error with `final: true` to end the firing.
- `Gateway.start` starts the schedules after the modules; `Gateway.stop` stops them first.
- An agent's message schedule fires as the agent's message (`kind: "tool"`, `SendOp.as`) and the
  exit check sees it as that agent's `send_message`; the others go out with `kind` `notice`
  (`host` for a host's) and, as before, are not exit checked.

After the review of the merge, a peer's schedules (2026-11-24; INVARIANTS SC-3, ID-10, DL-7):

- A peer's schedule (set through `KernelContext.schedules.addAs`) records the module it was set
  through (`Schedule.module`, `ScheduleView.module`) and fires only through it, as the peer: a
  message through that module's `ModuleHooks.scheduledMessage`, a wake (`action: "host"`) through
  the new hook `ModuleHooks.scheduledWake` (true: the kernel hands it to the host). The module not
  registered, off, without the hook, or not answering `true` ends the firing (`FinalFiringError`,
  recorded), and nothing goes out: before, the kernel sent such a message as the daemon's own
  (`notice`, no exit check) and handed such a wake to the host. Schedules set before this have no
  `module`: `ModuleFields.schedules` (a `createdBy` prefix) says whose they are (`bundle.ts`:
  `external:` for the external MCP endpoint). `ModuleHost.peerModule` and `peerSchedule` are new;
  `ModuleHost.scheduledMessage` is asked only for schedules that are no peer's.
- `KernelBackend.addScheduleAs` gets a third argument, the module's id; `Gateway.putSchedule` takes
  an optional third, `module`, and refuses a peer's origin without one (`forbidden`).
- `@agents-io/session`: `Schedule` gains `module` and `lastFailure { scheduledAt, at, reason }`
  (`ScheduleFailure`): a firing that fails for good records why (`ScheduleRegistry.fail` takes an
  optional `reason`; the dispatcher passes the error's message), a delivered one clears it.
  `ScheduleRegistry.put` takes an optional fourth argument, `module`.
- The external MCP endpoint's `scheduledWake` answers true only for a configured client whose
  `schedule:` scope still has the route (a route out of it ends the firing, as for its messages).
- Such a firing keeps its schedule even when it has no next time (a one-shot, or past `until`):
  `FinalFiringError` takes an optional `{ keep: true }` (`keepsSchedule(e)`; any error with
  `final: true` and `keep: true` counts the same), which `ModuleHost.peerSchedule` throws for a
  module off, not registered, or not acting for the peer. `ScheduleRegistry.fail` takes an optional
  fifth argument, `keep`, and returns whether the schedule stayed at the firing's time (`nextAt`
  that past time, with `lastFailure`); the dispatcher does not fire such a one again in that
  process, and the next start fires it as a missed one (SC-2: `once` fires it, `skip` drops it).
  `ScheduleDispatcherOptions.onFailed` gets a fourth argument, `kept` (the gateway's notice then
  says `not tried again until the next start`). A route out of the client's scope, held, denied or
  no channel still delete a one-shot.

What changed for embedders with the harness bridge (core-slimming G9's gap, 2026-11-24):

- A third built-in harness kind, `bridge` (`bridgeHarnessModule` from the new package
  `@agents-io/harness-jsonl-bridge`, which also has `spawnHarness`, `serveHarness` and
  `HarnessBridgeError`): `builtinHarnesses.kinds` is `claude-code`, `codex`, `bridge`, and the
  config file's `harnesses.<name>.use` admits `"bridge"`.
- New in `@agents-io/protocol`: `HarnessModule.probeAtStart` (`Gateway.start` builds and probes
  each available instance of such a kind after loading the module harnesses, a failure being a
  `ConfigError`; such an instance unavailable for now declares nothing), and the harness bridge's
  wire additions (`HarnessDeclares`, `NativeClientSpec`, `OpenResult`, `BlobStat`, `BlobBytes`,
  `BLOB_GET_MAX_BYTES`, `HARNESS_BRIDGE_FEATURES`; new optional fields and frames in
  `HarnessHostFrame` / `HarnessAdapterFrame` / `ProbeResult`, `v` still 1). New in
  `@agents-io/testkit`: `runHarnessConformance` (`HarnessSuiteDriver`) and `conformanceInput`.
- `InstanceHarness.detach` / `dispose` / `ownProcess` / `takeover` are accessors that look at the
  kind's adapter when read (they were taken once, when the wrapper was built), so an adapter that
  learns them from its harness has them once it has: the same values for every other adapter.

What changed for embedders with the live tools offered only where a live can be opened (2026-11-24):

- A behaviour change (ROADMAP §1 principle 2): `tools.live` offers `live_join`, `live_say` and
  `live_leave` only while some running channel can open a live (its adapter has
  `ChannelAdapter.openLive`; a channel counts until its `start` ends or it is removed, also while
  it reconnects). Without one an agent with `tools: true` lists 21 tools (the fixture
  `packages/host-mcp/test/fixtures/tools-list-no-live.json`), one whose `tools` list names a live
  tool does not list it then (still no config error; one naming only live tools gets an empty
  `tools/list`, not an error), a call answers MCP's `Tool live_join not found`, and
  `get_channel_context`'s `abilities.tools` leaves them out. It is
  asked at every request to the host MCP endpoint, so a channel started later (`console.liveChannels`,
  a module channel) brings them on the next `tools/list`, and one stopped or removed takes them
  away; but `live_say` and `live_leave` stay while some session's live runs (a live outlives the
  channel it opened on when that is removed or its `start` ends, unless its endpoint ends too, and
  is still spoken in and left: LN-4). When they are offered they are listed byte for byte as before.
- New: `ModuleInstance.offeredTools?()` (`@agents-io/protocol`; not a function fails the setup as
  for `features`), `KernelContext.live.channels()` and `running()` (the sessions with a live
  running), `KernelBackend.liveChannels` and `liveSessions` (required, so this breaks an embedder
  that implements it); in `@agents-io/host-mcp`, `ModuleTools.offered?()` and
  `HostTools.withheld()` (`HostMcpServer` asks it at every request; `toolCatalog` is still all the
  endpoint may offer). `KernelContext.agents.tools` is what an agent's sessions are offered now
  (without what a module withholds at the moment). An embedder that passes
  `HostToolsOptions.live` itself keeps the kernel's `live_*` listed always.

What changed for embedders with third parties' modules from the config (core-slimming §4, 2026-11-24):

- The config file has a top-level `modules` (feature modules of someone else's); `Config.moduleEntries`
  lists its entries resolved (file and export), and `Gateway.start` fails with a `ConfigError`
  when one is not in its module registry. Import them first: `loadConfigModules` /
  `importConfigModules` (`src/config-modules.ts`) answer `{ moduleRegistry, channelRegistry }` for
  `loadConfig` and `Gateway.start`. New: `RegisteredModule.entry`, `ModuleRegistry.with` and
  `fromEntry`, `ChannelRegistry.with` and `ChannelRegistryOptions.admins`, `moduleChannelType`,
  `ChannelModuleFiles`, `readConfigFile`, `configPath`, `resolveModuleEntry`; in
  `@agents-io/protocol`, `TakeoverServices.config` and `AdminConfigDocument.env[].implicit`.
- `KernelContext.policy` is a frozen view of the policy (the same hooks): a module that assigned
  one of its members changed what the lanes decide with; now that throws `TypeError`.
- A `use: "module"` harness descriptor's `declares` and `cli` count (they were not read): a
  descriptor that has them now gets its declarations checked and applied to its adapters where
  they declare nothing, and its commands checked at start.
- `moduleChannelModule` (the bundle's `module` type) is `moduleChannelType()`; a module file
  exporting a `ChannelModule` descriptor fails the start, saying to import the config's module
  files first, where it failed as an export that is not a function before.
- Review fixes (2026-11-25): `ConfigModules.importModules` (what `loadConfigModules` /
  `importConfigModules` answer besides the registries), `GatewayOptions.importModules` and
  `ConfigStoreOptions.importModules`: the console imports the module files of a document before it
  validates, writes, shows or applies it live (`ConfigStore.resolveImported`), so `...r` into
  `Gateway.start` is all an embedder does. `ConfigStore.document()`, `validate()` and `put()`
  return promises now (they may import); `resolve()` and `updateValidated()` (`ConfigAccess`) stay
  synchronous, with the daemon's registries. A `ChannelModuleFiles` is made with the function that
  resolves an entry's `module` (`new ChannelModuleFiles(fileOf)`) and finds a descriptor by the
  resolved, normalized file, so another spelling of one file finds the same; `descriptorAdmin`
  (`src/module-channel.ts`) is new. Two `use: "module"` instances of two descriptors with
  `declares` whose `create`s return the same adapter object get each lifecycle call once
  (`declaredInner`, `src/module-loader.ts`).
- Third review round fixes (2026-11-25): which strings of a document the console treats as
  credentials (redacted by `GET`, kept for `ADMIN_REDACTED` and refused as literals by `PUT`) is
  what either the document's imported registries or the daemon's mark: a module channel file gone
  or resolving to another file since the start no longer shows what its descriptor marked.
  `isCredential`, `redact` and `unredact` take several registries too (`CredentialMarks`);
  `ChannelModuleFiles` takes an optional second argument normalizing an entry's `module` as written
  (`moduleSpec`, which `importConfigModules` gives), and keeps the file each one resolved to when
  imported. A descriptor channel's `stateDir` is named by its entry's `module` as written and its
  export (the resolved entry keeps it as `spec`, `ModuleChannelSettings`), not by the file it
  resolves to: a bare specifier resolves to pnpm's real path, which carries the version, so an
  upgrade moved the channel to a new, empty directory. Path entries naming a file keep their directory.

What changed for embedders with the presets module (core-slimming §4, 2026-11-25):

- `builtinModules` registers `presets` (`presetsModule`, `src/presets.ts`) after `strangers` and
  before `owner-commands`. The config file, its `presets` section (where it was in `ConfigFile`,
  after `harness`), the presets an agent, a task run's `overrides.preset` and `/preset` take, and
  every error text are as before; `GET /api/status` `modules` lists `presets` (on).
- The daemon no longer reads the section: it asks the module that provides named run defaults
  (`ModuleManifest.runDefaults`, new in `@agents-io/protocol` with `ModuleRunDefaults` and
  `NamedRunDefaults`; at most one registered module's). New: `ModuleConfig.entries` (a section that
  is a map of names), `ModuleResolveContext.harnesses` (required: an embedder building such a
  context gives it), `ModuleFields.sectionAfter`, `ModuleHost.runDefaults`, `NamedRuns` /
  `NamedRun` / `RunDefaultsProvider` (`src/run-defaults.ts`) and `Gateway.namedRuns`; `resolveModules`
  takes an optional fifth argument, the configured instance names. `PresetConfig`, `PresetsConfig`,
  `PresetsSection` and `DEFAULT_PRESET` come from `bundle.ts` (the same names from the package).
- `Config.presets` is optional and deprecated (one release): the same object as the presets
  module's settings in `Config.modules`; given another value or removed before `Gateway.start`, it
  still decides (as `Config.externalMcp` does), and `Gateway.start` checks it as the config was
  checked. A config built by hand without `modules` and without `presets` has the module off, so no
  presets (it was a required field before).
- An embedder with a `ModuleRegistry` of its own has presets only when it registers the module
  (start from `builtinModules.modules`) or a module of its own with `runDefaults`: without one, a config naming
  `agents.<name>.preset` fails to load (`unknown preset "p" (no registered module provides
  presets)`), `overrides.preset` is answered `bad_override` and `/preset` says there are none.

What changed for embedders with the kernel package (core-slimming §4 "不含模块包的构建", 2026-11-25):

- The kernel is its own package, `@agents-io/kernel` (`packages/kernel`): everything of this
  package but the composition root (`bundle.ts`, `cli.ts` and the files it alone uses: `attach.ts`,
  `render.ts`, `watch-spec.ts`) and the built-in feature modules (`external-mcp.ts`,
  `owner-commands.ts`, `presets.ts`, `strangers.ts`, `tool-modules.ts`, `topic-title.ts`) moved
  there, under the same file names. It depends on no module package, and nothing in it imports
  this one; `pnpm boundaries:check` now also counts a core package's package.json dependencies.
- `@agents-io/daemon`'s exports are as before (the same names, the same defaults; `dist/index.js`,
  `dist/cli.js` and `aio` are where they were), plus `isModuleChannelType`, `moduleChannelModule`,
  `FIXED_SESSION`, `ephemeralTurn`, `EPHEMERAL_TURN_MS`, `harnessModuleCommands`,
  `testHooksFromEnv` and `TEST_HOOKS_ENV` (what the composition root's own modules and CLI use).
- `@agents-io/kernel`'s are the same names, but a registry not given is an empty one where this
  package's is the built-in one (`ResolveContext`, `LoadOptions`, `GatewayOptions`,
  `ConfigStoreOptions`, `importConfigModules`, `buildHarness`, the console's credential marks), an
  `InstanceHarness` without `profilesInOpen` takes the profiles in its opens only for a module
  instance, and it has no `ConfigFile` schema value, `RESERVED_CHANNEL_IDS` or `CONFIG_DIR_KEYS`
  (they are the built-in registries': `configFileSchema(...)`, `ChannelRegistry.reservedIds` and
  `HarnessRegistry.configDirKeys()` give a registry's). Its `Config` has no `presets` or
  `externalMcp` field (this package's adds them, deprecated as before), and its `ChannelEntry`,
  `ResolvedChannel` and `ConfigFile` are typed for any channel type (`type: string` and the type's
  own keys as `unknown`); `ChannelCommonFields` (the keys every entry has) is new.
- New: `GatewayOptions.cli`, the CLI a terminal UI's helpers run as (`TakeoverServices.cli`); the
  gateway used to take the `cli.js` next to its own module. This package's `Gateway.start` gives
  its own, so nothing changes here; the kernel's refuses a takeover without one (`unsupported`).
- The gateway's constructor is `protected` (it was `private`) so that this package's `Gateway` can
  extend it; `Gateway.start` is still the way to make one. `GET /api/status` `version` is the
  kernel package's version (`0.1.0`, as the daemon's).

What changed for embedders with the console package (core-slimming §4 P2 item 4 and the rest of
G5, 2026-11-25):

- The console is its own package, `@agents-io/console` (`packages/console`): `console.ts` and
  `console-config.ts` moved there from the kernel under the same file names (`ConsoleServer`,
  `ConsoleAuth`, `consoleProof`, `CONSOLE_COOKIE_PREFIX`, `adminEndpoints`, `ConfigStore`,
  `isCredential`, `redact`, `unredact`, `implicitEnv`, `envRefs`, `writeFileAtomic`,
  `CredentialMarks`), plus `consoleFactory`. It depends on the protocol and the kernel only.
- This package's exports are as before (the same names, the same defaults): it re-exports the
  console package too, and its `Gateway.start` serves the console as it did. The admin HTTP API
  (paths, statuses, bodies, auth), the config file and the JSON Schema files are unchanged.
- `@agents-io/kernel` no longer has the console's classes and functions; it has the seam
  (`src/console-host.ts`): `ConsoleHost`, `ContributedRoute`, `ConsoleServerOptions`,
  `ConfigStoreOptions` and `PutOutcome` as before, and new `ConsoleConfigStore` (what the gateway
  and the console use of the config store), `ConsoleListener` (of the server), `ConsoleFactory` and
  `GatewayOptions.consoleFactory`. `canonical` is the kernel's. A kernel gateway without a
  `consoleFactory` has no `configStore`, and `console: true` fails its start (`ConfigError`).
  `Gateway.console` is typed `ConsoleListener` there (this package's `Gateway` narrows it to
  `ConsoleServer`, and `configStore` to `ConfigStore`). The kernel also exports `NO_REGISTRIES`,
  `loadEnvFile`, `parseEnv`, `credentialMark` and `adminContributions`, and no longer depends on `ws`.
- Harness kinds may contribute admin routes and console settings: `HarnessModule.admin` (the same
  `AdminContribution` as `ChannelModule.admin`; a registered kind's, not a `use: "module"`
  descriptor's). `HarnessRegistry` checks and claims it at registration as `ChannelRegistry` does
  (`harness kind "x": bad admin…`, `harness kinds "a" and "b" both contribute admin …`) and lists
  them (`HarnessRegistry.adminContributions`); a channel type and a harness kind contributing the
  same route, console key or schema name fail where both registries meet (`configFileSchema`,
  `resolveConfig`, the gateway: `channel type "a" and harness kind "b" both contribute admin …`).
  The `console` section has the harness kinds' keys after the channel types' (before
  `liveChannels`), the console serves their routes after the channel types', and
  `adminEndpoints(channels, harnesses?)` lists them last. The built-in kinds contribute none.
- Review fixes (2026-11-25): a module channel file's descriptor contributing an admin route or
  schema a registered harness kind contributes too failed only where the registries met, as a
  plain `Error`: the console's `PUT /api/config` and `POST /api/config/validate` answered 500
  `internal`, and the start's error did not name the entry. `importConfigModules` now claims a
  descriptor's contribution against the harness kinds' too, failing with a `ConfigError` naming
  the entry (`channels[<i>] (module <file>): channel type "module" and harness kind "<kind>" both
  contribute admin route …`), so the console answers 422 as for a clash with a channel type. It
  and `loadConfigModules` take an optional `harnessRegistry` (`LoadOptions.harnessRegistry`; this
  package's default to the built-in kinds), and `ImportConfigModules` an optional
  `harnessRegistry` in its options (the console's `ConfigStore` gives the daemon's).

What changed for embedders with the ACP harness (core-slimming G9, south, 2026-11-25):

- A fourth built-in harness kind, `acp` (`acpHarnessModule` from the new package
  `@agents-io/harness-acp`, which also has `AcpHarness`, `AcpSession`, `MCP_STDIO_BRIDGE`, the
  flavors `ACP_FLAVORS` / `genericFlavor` / `claudeFlavor` and the mapping functions of
  `src/map.ts`): `builtinHarnesses.kinds` is `claude-code`, `codex`, `bridge`, `acp`, and the
  config file's `harnesses.<name>.use` admits `"acp"`. The kind declares nothing at kind level, so
  replies naming the kinds that have Plan mode or the profile switch are as before. Nothing else
  changes for a deployment without an `acp` instance.
- `@agents-io/testkit`: transcripts may be of `protocol: "acp"` (`TRANSCRIPT_PROTOCOLS`);
  `teardownAnswers("acp")` answers with `jsonrpc: "2.0"`. The recorded ACP transcripts are in
  `conformance/transcripts/acp/`.

What changed for embedders with the north projections (core-slimming G9, 2026-11-25):

- Two more built-in feature modules, `acp-server` (`acpServerModule`, section `acpServer`, CLI
  command `acp`) and `ag-ui` (`agUiModule`, section `agUi`), registered after `owner-commands` and
  before `external-mcp`; both off without their section, so `builtinModules`, the config file
  schema's top-level keys (`acpServer`, `agUi`, before `externalMcp`) and `GET /api/status`
  `modules` have two more entries, and nothing else changes for a deployment without them. This
  package exports them, `acpPipe`, and the projections (`AcpProjection`, `AgUiProjection` and their
  table functions). New dependencies: `@agentclientprotocol/sdk`, `@ag-ui/core`, `zod`.
- `KernelContext` gains `subscribe(sessionKey, { fromSeq? })` (a session's events as they come,
  tier `full`; a `session.snapshot` event first without `fromSeq`), `blobs.put(bytes, meta)` and
  `lanes.withdraw(sessionKey, inputIds, origin)` (a peer's own inputs still queued taken back out
  of the queue, recorded as `input.cancelled` with reason `withdrawn`; a peer's origin only, as
  `lanes.input`); `KERNEL_CAPABILITIES` lists `subscribe` and `blobs`. `KernelBackend` gains
  `subscribe`, `putBlob` and `laneWithdraw` (required, so this breaks an embedder that implements
  it).
- `@agents-io/session` exports `withholdingFold()` (`WithholdingFold`): `withholding` of a log
  read as it grows (`push` each event once, in seq order), which the north projections' U20 gate
  keeps instead of rereading the log for each event.
- `ModuleInstance.connect(hello, conn)` (served): a local socket connection that sends the new
  client frame `module.connect { module, hello }` is the module's once it answers `{ ok: true }`
  (`ModuleConnection`: JSON values both ways). `LocalHost.moduleConnect` is the gateway's side; a
  connection that said `host.hello` or subscribed is refused (`forbidden`). The local socket now
  decodes a chunk line by line, so a bad line is answered in its place (as before for a chunk of
  one line).
- `ModuleManifest.cli` (`ModuleCliCommand`: `usage`, `options`, `run`); `ModuleRegistry.cliCommand`
  and `cliCommands`; `CLI_COMMON_OPTIONS`. Two modules adding the same name fail the registration.
- The `external` callout's `args` may carry `endpoint` (`acp-server` or `ag-ui`; absent for the
  external MCP endpoint). JSON Schemas: `ClientFrame.json` and `HostEventFrame.json` grew.

What changed for embedders with plugins on the public module contract (2026-12-04):

- `KernelContext` gains `subscribeExternal(sessionKey, { fromSeq? })` (`KernelExternalSubscription`:
  `head`, `replayed`, then the iteration): a session's events for a reader outside the daemon,
  through the kernel's U20 gate (DL-7): a checked turn's answer only once it is past the host's exit
  check, a held one never, `internal` events never. What the built-in north projections did for
  themselves a module of someone else's now asks of the kernel; `KERNEL_CAPABILITIES` lists it.
  `KernelBackend` is unchanged (it is built over `events` and `subscribe`). The gate itself
  (`ExternalView`, `replay`) moved from this package to `@agents-io/kernel` (`external-view.ts`),
  which exports it.
- The `external` callout's `args.endpoint` is the id of the feature module that asks, any module's
  (it was `acp-server` or `ag-ui`): `KernelContext.host.external` refuses an `endpoint` that is not
  the asking module's own id. JSON Schema: `HostEventFrame.json` (`endpoint`: a string of a module
  id's shape).
- No module was added: a frontend plugin is a package of its own that this one does not depend on,
  loaded from a config file's `modules` entry. `scripts/boundaries.json` has a role for such a
  package in this repository, `plugin`: no `may` list
  may name it, the composition root's bundle may not import it, and no core package may depend on
  it, not even for its tests.
