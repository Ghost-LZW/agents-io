# xm hub provider (`@agents-io/plugin-xm-hub`)

A **plugin** for the agents-io daemon. With it, the daemon's sessions are a **provider** of an
[xm](https://github.com/Ghost-LZW/xm) hub: xm's clients (a browser, a phone) list the sessions, read
them as they are written, send messages, stop a turn and answer approvals, all through the hub.

It is not part of the daemon. agents-io transports and delivers what goes into and comes out of an
agent; what one frontend needs lives outside it. This package is a feature module
(`ModuleManifest`, `@agents-io/protocol`) that the daemon loads **only** when its config file names
it in a `modules` entry, exactly as it loads a module from outside this repository. A daemon
without that entry has no xm hub provider: no module, no config key, no feature, nothing dialing.
The package imports nothing of the daemon; everything it does goes through the public module
contract (`KernelContext`).

xm is a thin shell: its hub only relays frames, and keeps no chat. The daemon stays what holds the
sessions; the plugin is an adapter between the daemon's session log and the provider side of xm's
protocol.

```text
xm client ──▶ xm hub ◀── (outbound WebSocket) ── aio daemon ── session log ── Claude Code / Codex
            relays only                          plugin xm-hub
```

The daemon **dials out** to the hub's `/ws`. Nothing listens on the daemon's side, so the machine it
runs on needs no inbound port: only the hub has to be reachable from it.

## 1. Build and enable

Build the package (in this repository `pnpm build` builds it with everything else; the output is
`plugin/xm-hub/dist/`):

```sh
pnpm build
```

On the hub, make a provider token (its name is how clients address this daemon):

```sh
xm token add provider my-agents      # prints the key once
```

Put the key in the daemon's environment (the process's, or `.env.live` next to the config), never
in the config file:

```sh
XM_HUB_TOKEN=<the key>
```

Then name the package in the daemon's `aio.config.json`, with its settings as the entry's `config`
(a full file: `examples/xm-hub/aio.config.example.json`):

```jsonc
"modules": [
  {
    "use": "module",
    "module": "<path to>/plugin/xm-hub",    // the package directory (its exports["."]), a file, or a package name;
                                            // a relative path is relative to the config file
    "config": {
      "url": "https://<hub address>",       // http(s):// or ws(s)://, with or without /ws; or "env:NAME"
      "token": "env:XM_HUB_TOKEN",          // always an env reference; a literal fails the config
      "scopes": ["read", "input:*"],        // what the hub's clients may do (see below)
      "agent": "dev",                       // optional: session.create opens sessions with this agent
      "approvals": true,                    // optional: ask the hub's clients the approvals of the turns they start
      "personTyping": true                  // optional: every message from the hub is a person typing (loop guard)
    }
  }
]
```

`aio serve` imports the package before it resolves the config, checks `config` against the
plugin's schema (an unknown key is a config error, named `modules[<i>].config…`) and registers the
module after the daemon's own, origin `module`. `"enabled": false` in `config` keeps the entry and
turns the module off. A change takes effect at the next start. `GET /api/status` lists the module
(`{ id: "xm-hub", origin: "module", enabled }`) with its `{ url, connected, name, subscriptions }`;
the feature `xm-hub` is advertised while it is connected.

The package exports the manifest as `manifest` and as the default export, which is what a `modules`
entry looks for; no `export` key is needed.

| Key | Meaning |
| --- | --- |
| `url` | The hub's address. A hub that is not on this machine must be reached over TLS (`https://` / `wss://`): the token travels in the first request. No credentials, query or fragment in it. |
| `token` | `env:NAME`; a literal is refused. The variable holds at least 16 characters. The value is sent as `Authorization: Bearer`, and appears in no log line, status or error. It must not be the daemon's host token. |
| `scopes` | `read` (every session), `read:<pattern>`, `input:<pattern>`; `*` matches any run of characters. No scope, no access. Sessions created from the hub are always readable and writable. |
| `principal`, `labels` | The principal everything from the hub is stamped with (default `external:xm-hub`), and extra labels for it (`external` is always there). Always `external:…`; never an owner, never the `owner` label. |
| `agent` | An agent of the deployment. With it, `session.create` opens a session `xm-hub:hub:<id>`; without it the hub's clients create none. |
| `approvals` | Default `false`: the policy decides, which denies the tools of a restricted turn nobody of the deployment started. `true`: the approvals of turns started from the hub alone are asked of the hub's clients. |
| `personTyping` | Default `false`: messages from the hub count against the loop guard's same-pair limit like any outside agent's (`policy.loopGuard.pair`: 10 turns in 15 minutes by default). `true`: they are not counted. |
| `limits` | `maxTextChars` (16000), `inputsPerMinute` (30, all hub clients together, `session.create` included), `replayMaxEvents` (500; keep it well under 1024, see section 5), `maxSubscriptions` (256). |
| `reconnect` | `minMs` (1000), `maxMs` (30000): the wait before dialing again, doubling from one to the other. |
| `enabled` | The daemon's own key for every module's settings: `false` turns the module off. |

## 2. Who the hub's clients are to the daemon

The hub checks its clients' tokens and tells a provider only a connection id. The daemon cannot tell
the people behind the hub apart, so **everyone who holds a client token of that hub acts as the same
principal**, the one in the settings. The rules are those of the daemon's own north endpoints (the
ACP server, the AG-UI endpoint), kept in `src/peer.ts`; the kernel holds the same line whatever a
module says (it takes an input or a command from a module only as a peer that carries no `owner`
label and is none of the owners):

- An input is stamped: `kind: "peer"`, the settings' principal, evidence `device_only`,
  `via: "xm-hub:hub"`, `adapter: "xm-hub"`. Never a person, never the owner (INVARIANTS ID-10). A
  host that declared the `external` callout decides every input (`args.endpoint: "xm-hub"`, the
  module's own id, which is the only one the kernel lets it give; `args.client: "hub"`).
- Reading and writing are bounded by `scopes` (CF-10). A session outside them is not listed, and
  asking for it answers the same `not_found` as a session that does not exist.
- `session.interrupt` stops a turn the hub started. A turn someone else started (the owner in a
  chat channel) answers `forbidden` (CT-1).
- `session.resolve` answers a request only when its resolver names the settings' principal
  (RQ-1); with `approvals: true` that is every approval of a turn started from the hub alone. A
  request asked of someone else is still shown, with no decision to choose (`allowedDecisions: []`),
  and an answer to it is refused `not_eligible`.

Give out the hub's client tokens with that in mind, and keep `scopes` as narrow as the use needs.

### Which hub user asked (`by`)

A hub with tenants stamps who is asking on every request it relays:
`"by": { "tenant": "t_…", "user": "sso:…", "via": "token:my-phone" }` (xm's
`docs/design/tenants-and-models.md`, "Identity on every relayed request"; `workspace` when the
request names one). The hub sets it; a client cannot. When it is there, the plugin **records** it:

- with a message, in the session's log: the input's `channelContext` gains `hubUser`, `hubTenant`,
  `hubWorkspace` and `hubVia` (those the hub gave). Like the rest of an input's context it is part
  of what the agent is told about the message;
- to the host that decides external writes: the `external` callout's `declared` is the hub user;
- for `session.create`, `session.interrupt` and `session.resolve`, in the daemon's log:
  `module xm-hub: session.resolve <session> request <id> asked by sso:… (tenant t_…, via token:my-phone)`.

It decides nothing. The principal stays the settings' one, the scopes stay the settings', an
interrupt or an answer is allowed or refused as before, and nothing of `by` is sent back to the
hub's clients. A field that is not a short printable string is left out; a hub that sends no `by`
(an older one) changes nothing at all.

## 3. What a client is sent

The xm session event `{ session, seq, ts, turnId?, body }` mirrors agents-io's `SessionEvent`:
`session` is the session key, `seq` the session log's (a passing event such as `text.delta` carries
the seq of the durable event before it), and most bodies pass through. What is left out
(`src/projection.ts`):

- Events that are not for participants: `internal` and `operators` visibility, `debug` level. An
  approval asked of a person is shown whatever its visibility, unless it is `internal`.
- The raw harness payload (`native`) and `native` bodies, always.
- From each body, everything that names who or where: origins and principals, reply routes, run
  specs (working directories, instructions), resolvers (only a human resolver's `note` is kept),
  usage reports, harness-native suggestions and decisions. A body is rebuilt from a fixed list of
  fields, so a field added to the session protocol later is not sent until it is added there.
- Bodies sent: `session.state`, `input.admitted` (text; other content as a placeholder such as
  `[image name]`), `input.rejected`, `input.cancelled`, `turn.started`, `turn.adopted`,
  `turn.completed`, `text.delta`, `text.snapshot` (the answer's), `item.started`,
  `item.completed`, `item.progress`, `plan.updated`, `headline`, `request.opened`,
  `request.resolved` (the decision's kind; a question's answers unless the question is secret),
  `notice`, `model.fallback`.
- A turn whose answer waits for a host's exit check (U20, INVARIANTS DL-7) reaches the hub only once
  it is past the check; a held one never does. The plugin reads every session through the kernel's
  gate for a reader outside the daemon (`KernelContext.subscribeExternal`), never the raw log.

A message sent from the hub keeps the client's own `inputId` in `input.admitted`, `turn.started`
and `input.rejected`, so a client matches the message it already shows. In the session log the id
is `xm:<inputId>`; the same id again is the same message (INVARIANTS IN-5), which makes a retried
`session.input` safe: it is answered as the first time. That holds for a refusal too: a message the
loop guard kept as context only was answered `denied`, and the same `inputId` again is answered
`denied` again (no `input.admitted` is ever sent for it, so an ok would leave the client's message
waiting for good).

## 4. Methods

| Method | What the daemon does |
| --- | --- |
| `sessions.list` | The sessions in scope, latest activity first: `{ id, title?, state, head }`. `title` is a topic's title, or the one given to `session.create`. The same value goes out on the `sessions` stream when a turn starts or ends, a session is created, or the connection is new. |
| `session.create {title?}` | A new session with `agent`; `forbidden` without one. It is the only way a session is made from the hub: a key nobody was given (whatever it looks like) answers `not_found` to every other method. |
| `session.subscribe {session, fromSeq?}` | Answers `{ head }`, then sends the durable events after `fromSeq` (at most the last `replayMaxEvents`), then live ones, to the asking client only. Subscribing again replaces the client's subscription to that session. |
| `session.unsubscribe {session}` | Ends it. A `gone` frame ends all of a client's; a dropped hub connection ends everyone's. |
| `session.input {session, inputId, text, mode?}` | Queues the text (`mode`: `queue`, `steer`, `interrupt`). Answers `{ inputId }`. |
| `session.interrupt {session}` | Stops the running turn if the hub started it; nothing running is not an error. |
| `session.resolve {session, requestId, decision}` | `allow_once`, `allow_session`, `deny` (with `message`), or `answer` with `answers` for a question. |

Errors carry a `code`: `invalid`, `not_found`, `forbidden`, `denied` (a host's `external` callout,
the session's lane, or the loop guard), `not_eligible`, `already_resolved`, `rate_limited`,
`unavailable`, `stopping`, `unknown_method`, `too_large` (the answer does not fit one frame of the hub).

## 5. The connection

- Subprotocol `xm.v1`, `Authorization: Bearer <token>`, `hello` / `welcome`. A welcome that says
  the token is not a provider's is logged as an error.
- When the connection drops, every subscription ends and the daemon dials again: after `minMs`,
  then twice as long each time up to `maxMs`; a connection that held for 30 s starts over from
  `minMs`. Clients subscribe again from the seq they have, so nothing is lost or drawn twice.
- A hub that is away, or one that answers 401, never fails the daemon's start: it is logged once
  per distinct failure and retried (a rejected token every `maxMs`).
- The daemon pings the hub every 30 s, as xm's own peers do. A hub that does not answer within 15 s
  (frozen, or gone with the network and no close) is given up: the connection is dropped at once,
  without waiting for a close handshake, and dialed again. The same goes for a dial with no answer
  in 20 s, a connection with no `welcome` in 10 s, and a hub that stops reading (16 MB unsent).
  Status and the feature list say `connected` only between a `welcome` and that.
- A frame over the hub's size limit (4 MiB, counted in bytes) is not sent (logged): the hub would
  close the connection for it. A request whose answer is that large is answered `too_large`.
- A replay goes out in bursts of 50 events with a short pause. The hub keeps at most 1024 frames
  for a client that is slow to read and drops the client past that, and a provider cannot see that
  queue: the default `replayMaxEvents` (500) stays under it whatever the client's speed. A larger
  value risks a slow client being dropped by the hub while it opens a long chat (it subscribes
  again from what it has).

## 6. What the plugin uses of the daemon

Only `@agents-io/protocol` (types), through the `KernelContext` its `setup` is given:

| Need | Contract |
| --- | --- |
| Settings, checked and resolved | `ModuleManifest.config` (`schema`, `resolve` with `ctx.where`, `substitute`, `valueAt`, `fail`) |
| Sessions in scope, their agent | `sessions.list` / `known` / `agentOf` |
| A session for a remote reader, past the host's exit check | `subscribeExternal` |
| Open a session, queue an input, interrupt, resolve | `lanes.open` / `input` / `command`, as a peer origin |
| The input's routing record (`aio explain`) | `router.record` |
| The host's say on a write | `host.heldBy` / `answers` / `external` (`endpoint`: the module's id) |
| Approvals asked of the hub's clients | `ModuleHooks.resolver` |
| Announce the session list after a turn | `ModuleHooks.onTurnCompleted` |
| Titles and the keys `session.create` gave out, across restarts | `records` |
| Status, feature, log | `ModuleInstance.status` / `features`, `log` |

Runtime dependencies besides that: `ws` and `@sinclair/typebox`.

## 7. Tests

```sh
npx vitest run --project core --project local plugin/xm-hub     # no build needed
npx vitest run --project e2e plugin/xm-hub                      # builds the package, then loads dist/ from a config file
```

`test/xm-hub.test.ts` loads the plugin the way a deployment does (a `modules` entry, the daemon's
`importConfigModules`, `resolveConfig` and `Gateway.start`; `test/helpers.ts`) and drives it against
a stand-in hub (`test/xm-hub-helpers.ts`: an in-process WebSocket server speaking the hub's frames)
with the `FakeHarness` behind every session: that a daemon without the entry knows nothing of it,
the settings, the round trip, a retried input, approvals and questions, interrupt, replay from
`fromSeq`, scopes, limits, the host's `external` callout, `by`, and what is never sent.
`test/xm-hub.local.test.ts` covers the connection: `gone`, reconnect and its backoff, a rejected
token, a peer that never welcomes, a hub that stops answering or stops reading, a dial with no
answer, and a frame over the hub's limit. `test/plugin.e2e.test.ts` builds the package and loads
`dist/` from a config file on disk through `loadConfigModules`, `loadConfig` and `Gateway.start`.
