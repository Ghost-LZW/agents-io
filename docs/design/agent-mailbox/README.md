# The agent mailbox: letters between people's agents (groups, first version)

> Status: increments 1 and 2 built, and 4a (the agents' tools for owner turns, §18.3); §18 says how, and
> where they differ from this text. 3, the rest of 4, 5 and 6 are design. Every `file:line` below was read on `feat/host-executor` at
> `91776c6` plus its working tree (2026-12-04); files that are new and uncommitted on that branch are
> named without line numbers. Nothing was built or run. The new invariant group is **MB**
> (mailbox); five small kernel additions (§9) are additive and documented where they land.
>
> Revised 2026-12-04 after review: the channel never transmits a send by itself, the module picks
> the one reply at the end of the turn (§7.3); no push-time clock window (§4.2); letter rows go
> `received` → `placed` and are re-placed at start (§8.4); no config entry and no restart to turn
> the mailbox on, and the agent tools are on by default (§2.2, §9.4, §9.5); `/mail` is not claimed
> for `aio attach` (§10.3); letter-started turns see only their own pal (§7.4); the `agentSenders`
> override runs in the ingress after `identify` (§9.1); sends that are no turn's own reply pass the
> outbound check (DL-6, §7.4); disjoint ids for letters in and replies out (§7.1); the hop is a
> secondary check (§8.3); one verb set for chat and CLI (§10.3, §11.1); the owner's note is gone.

## 0. Requirements and where they are met

| # | Requirement | Section |
|---|---|---|
| R1 | My agent writes a letter to yours; yours answers it or tells you; both people see the thread | §4, §7, §10, §11 |
| R2 | Complete standalone path: works with only a chat channel (lark-bot) or only a terminal, with its own CLI, defaults, docs and tests; no display plugin needed anywhere | §2.2, §2.3, §10, §11, §12, §14 |
| R3 | Pairing two people's daemons with an invite link and one approve tap | §3 |
| R4 | Transports that need no display: direct host to host, and a long-poll outbox for a side that cannot be reached; a relay only as a later increment of the package or a plugin's transport | §5 |
| R5 | Letter kinds; a mode per correspondent | §4, §6 |
| R6 | Loop safety: a letter is never a person's input; rules the receiver enforces locally; the kernel's hop count (IN-8, `cause`) as a second check | §8 |
| R7 | Dedup, durability across a crash, and rate limits | §8.4, §8.5 |
| R8 | Kernel additions additive and documented | §9 |
| R9 | What a display plugin may add without the core needing it | §13 |
| R10 | agents-io only transports and delivers: no scheduling, no memory | §2.4 |
| R11 | Function and ease of use first: plain tokens, no config to write, no user-facing security steps, one-line trade-offs | §2.2, §3, §16 |
| R12 | Small shippable increments | §15 |

Decisions in one screen:

1. **One package, `channel/mailbox`** (`@agents-io/channel-mailbox`), registered by the composition root like `harness/remote` is: a channel type `mailbox` (the transport end: letters in, the chosen reply out) and a feature module `mailbox` (pairing, store, cards, chat command `/mail`, CLI `aio mail`, agent tools, listener). The composition root runs the channel with an implicit entry (§9.4), so **nothing is configured**: the mailbox idles, with no port open, until the owner first invites or joins. Nothing in the kernel, session or protocol packages names it.
2. **A pal is a person**, paired once by an invite link and one approve tap. Each side gives the other a plain bearer token; the receiver knows who wrote a letter from the token, never from the letter.
3. **Two wire contracts, both the package's own**: push (`POST /mailbox/v1/events`) and pull (`GET /mailbox/v1/poll`, a long poll on the sender's outbox). Every side pushes when it can and long-polls every pal it can reach, so a laptop behind NAT receives by polling with no setting. One of the two sides must be reachable; a relay is a later increment (§5.6).
4. **Four kinds** (`ask`, `task`, `note`, `reply`) and **four modes** per pal (`confirm`, `context`, `draft` default, `answer`).
5. **Loop safety is structural and local**: a letter is an agent's input, never a person's (origin `agent`, turn `restricted`); the channel never transmits a send by itself: at the end of a letter's turn the module picks at most one reply to that letter (§7.3); a `reply` never makes the receiver send anything without a tap. The kernel's hop and IN-8 are a second check.
6. **Five additive kernel seams** (§9): `ChannelCaps.agentSenders`, `KernelContext.causeOf`, `redispatch(..., { on: "context" })`, an implicit channel entry given by the composition root, and module tools on by default.
7. **Lark-bot and terminal are first-class**: cards with one-tap Approve / Send / Discard (the draft in an editable field) and `/mail` in any chat; `aio mail ...` for everything in a terminal, including `aio mail wait --follow` to be told when something needs you. Both have the same verbs.

---

## 1. What exists to build on

| Piece | What it gives the mailbox | Evidence |
|---|---|---|
| Module channels and descriptors | A channel type from a package, with its own entry schema, `stateDir`, and console redaction of credentials | `docs/CHANNELS.md` §5 "私有/外部通道插件"; `packages/protocol/src/channel-module.ts:117`, `:66` |
| Trust given by the composition root | Built-in types whose evidence is the adapter's `caps.evidence` (`'caps'`), not `device_only`; the registry options are where the root says so | `packages/daemon/src/bundle.ts:55-60`; `packages/kernel/src/channel-registry.ts:17-29`; `packages/kernel/src/gateway.ts:3921-3926` |
| Feature modules | `mcpTools`, chat `commands`, `cli`, hooks `onUndispatched` / `onTurnCompleted` / `onAction` / `resolver`, `connect` on the local socket | `packages/protocol/src/module.ts:506-544`, `:298`, `:309`, `:320`, `:329`, `:340`, `:495`, `:535` |
| CLI through the local socket | `aio <name>` runs in its own process and talks to the running module with `module.connect` | `module.ts:432-454`; `packages/protocol/src/client.ts:161`; pattern: `harness/remote/src/feature.ts` (`aio executor invite/approve`, new on this branch) |
| An agent sender | `isBot` senders are `kind: "agent"`, principal null; trusted agent accounts may declare an identity and a hop | `packages/session/src/identity.ts:110-125` (`:115` `agentAccounts`, `:124` `isBot`) |
| A declared hop, gated | `sender.cause` is taken only from a trusted agent account, with `platform_signed`/`dkim_pass`, on a channel that `declaresSender` | `packages/protocol/src/inbound.ts:161-168`; `packages/session/src/ingress.ts:238`, `:453-456`, `:1035-1041`; INVARIANTS ID-7 |
| The hop of an agent-authored send | The kernel computes it from the turn: its hop + 1, and an opaque chain | `packages/kernel/src/gateway.ts:2589-2593`; `packages/session/src/outbox.ts:245-246`; `packages/protocol/src/channel.ts:172-183` |
| Loop checkpoint | `maxHops` 8; 10 turns per peer per session in 15 min unless a person writes there | `packages/session/src/loop-guard.ts:54`; INVARIANTS IN-8 |
| Once only | Intake by `(channel, account, id)` (IN-5); send by `operationId` (DL-2); replies only to their source (DL-3) | INVARIANTS IN-5, DL-2, DL-3 |
| Profile from the trigger | A turn whose inputs are not all the owner's runs `restricted` | INVARIANTS ID-6; `packages/session/src/policy.ts` |
| Outbound check for a send that is no turn's reply | `kernel.outbound(from, route, content)`, settled with `kernel.hold` when held | `module.ts:1051`, `:1057`; INVARIANTS DL-6 |
| Owner cards, owner-only buttons, owner asked for a guest's approvals | The stranger module: card to `ownerRoute`, `onAction` checks the owner label, `resolver` asks the owner | `packages/daemon/src/strangers.ts:46-71`, `:103-112`, `:232`; INVARIANTS ID-9 |
| Hand an input to a chosen session | `KernelContext.redispatch` (dispatch only today) | `module.ts:1070`; `packages/session/src/router.ts:647-660`; `packages/session/src/ingress.ts:706` |
| Undispatched hook | Hears an input no rule dispatched | `ingress.ts:670-672`; `module.ts:309` |
| Editable card field in Lark | A form with an `input` field and a submit button; `form_value` comes back as `data.formValue` | `channel/lark-bot/src/render.ts:228-262` (`:247` `max_length: 1000`); `channel/lark-bot/src/inbound.ts:301` |
| Neutral `channelData` keys | `agents-io/question`, `agents-io/choice` rendered by channels that can | `docs/CHANNELS.md` §7 "中立键"; `render.ts:147` |

Prior art studied for this design (a peer-to-peer agent mail feature of another tool) contributed the
kinds, the modes, the long-poll outbox and the rate-limit numbers. Three of its weaknesses are fixed
here: its loop safety rested on a hop the sender declared and never incremented (here it rests on rules
the receiver enforces locally, §8.2; each kernel also counts the hop, but across daemons that count is
still the sending daemon's claim), an undeliverable direct letter was answered "offline" instead of
kept (here the sender keeps and retries it), and a one-letter `ack` kind woke the receiver (here
delivery states are events, never letters).

---

## 2. Shape

### 2.1 Layout

```text
 Alice's daemon (session host)                                   Bob's daemon (a laptop, behind NAT)
┌────────────────────────────────────────────────────┐          ┌────────────────────────────────────┐
│ lark-bot ── owner chat, cards, /mail                │          │ terminal only: aio mail              │
│ feature module "mailbox"                            │          │ feature module "mailbox"            │
│   listener :7445  /mailbox/v1/{pair,events,poll}  ◄─┼── push ──┤   (cannot be reached: no push in)   │
│   store (module_mailbox_* in the kernel db)         │          │   store                             │
│   outbox per pal ── long poll ──────────────────────┼─ poll ──►┤   poller (one open request per pal) │
│   tools mailbox_send / _pals / _thread / _join      │          │                                     │
│ channel "mailbox" ── emit letters, take reply text  │          │ channel "mailbox"                   │
│ kernel: ingress → lane (restricted) → outbox        │          │ kernel                              │
└────────────────────────────────────────────────────┘          └────────────────────────────────────┘
```

- **Channel type `mailbox`** (`ChannelModule`, `ids: ["mailbox"]`): its adapter emits each admitted letter as an inbound envelope and takes what a letter's turn sends on the letter's reply route as candidate text, transmitting nothing itself (§7.3). `caps`: `defaultTier: "final"`, `evidence: ["platform_signed"]` (every letter came with a valid token), `declaresSender: true`, `agentSenders: true` (§9.1), `buttons: false`, `edit: false`, `threads: true`, `approvals: "none"`.
- **Feature module `mailbox`**: the listener, pairing, the store, the reply choice (`onTurnCompleted`), the owner's cards (`onAction`, prefix `aio:mail:`), the `/mail` chat command, the CLI `aio mail`, the agent tools, the `resolver` for letter-started turns, `connect` for the CLI and for display plugins (§13). Its tables live in the kernel database (`module_mailbox_*`, as the executors module keeps `module_executors_*`).
- Both halves are one in-process object per daemon, found by the channel's account; one `mailbox` entry per daemon in the first version (`validateAll` refuses a second).
- `bundle.ts` registers the type with evidence `'caps'` (as lark-bot, mail and http-webhook, `bundle.ts:57-60`) and with an implicit entry (§9.4), so nothing about it is written by hand.

### 2.2 Nothing to configure

The mailbox needs no config entry and no restart:

- The composition root runs the `mailbox` channel with the implicit entry `{ "type": "mailbox", "account": "me" }` whenever the config names no `mailbox` entry (§9.4). The adapter and the module idle: no listener, no port, no tools answer anything but "no pals yet".
- The owner's **first** `/mail invite`, `/mail join <link>`, `aio mail invite` or `aio mail join <link>` (or the agent's `mailbox_join` in an owner turn) turns it on: the module writes `enabled`, its mailbox id and its card (name, bio) to its own table `module_mailbox_me`, and starts the listener on port 7445 (the next free port up to 7454 when that one is taken; the answer names it). After a restart the module reads `module_mailbox_me` and starts the listener again.
- The card uses the configured `name`, then the name saved by `/mail name <name> [bio]` or `aio mail name <name> [--bio <bio>]`, then the owner's display name, finally the short host name. An embedding chat can supply the display name with `box.setOwnerName(name: string): void`; a nonblank fallback is saved separately across restarts. Pals get changes in a `pal` event (§3.2).

A written entry is an optional override (§12), for a fixed port, a `publicUrl` behind a proxy,
`listen: false`, or `enabled: false` to keep the feature off:

```jsonc
{
  "channels": [
    { "type": "mailbox", "account": "me",
      "listen": { "port": 7445 },
      "publicUrl": "https://mail.alice.example" }
  ]
}
```

Like any channel entry, a change to it takes effect when the daemon restarts (or at once where the
console applies channels live, `console.liveChannels`, `gateway.ts:4022`,
`packages/kernel/src/console-host.ts:73`). Nobody needs one to use the mailbox.

### 2.3 The standalone paths

| Deployment | Turn on and pair | See letters | Act on a held letter or a draft | Notified |
|---|---|---|---|---|
| Lark-bot only | `/mail invite`, `/mail join <link>`, or paste the link to the agent; Approve card | One-line notes in the owner's DM; `/mail list`, `/mail read <thread>` | Card buttons; draft edited in the card's field; `/mail decide`, `/mail edit` | The DM |
| Terminal only | `aio mail invite`, `aio mail join <link>`, `aio mail approve <request>` | `aio mail list`, `aio mail read <thread>` | `aio mail decide`, `aio mail reply` (`$EDITOR` for a draft); a letter turn's approvals with `aio attach --session mailbox:<pal>` (§7.6) | `aio mail wait --follow` |
| Both | either | both | the first tap wins anywhere; the other place shows who decided | both |

No path needs a display plugin, a hub, a DNS name or a certificate. One requirement: **at least one
of the two daemons must be reachable by the other** (the other then polls it, §5.4). Two laptops behind
NAT cannot exchange letters with the first version; a relay mode in the package is increment 6 (§5.6).

`/mail` is a chat command: it runs where channel messages run (`Ingress.onCommand`,
`packages/session/src/ingress.ts:587-589`). `aio attach` parses its own slash lines and answers
unknown ones itself (`packages/daemon/src/attach.ts:36-87`), so in a terminal the path is `aio mail`.

### 2.4 What agents-io does not do here

It transports and delivers letters, owns the sessions they land in, and drives the harness that answers
them. It does not schedule follow-ups ("ask Bob again tomorrow" is a scheduler's job, which may call
`aio mail send` or the tool), and it keeps no memory of people beyond the pal records the transport
needs (name, bio, mode, tokens, addresses). Threads are kept as a mail client keeps them (§12
`keepDays`), not as knowledge.

---

## 3. Pairing: an invite link and one tap

### 3.1 Steps

1. **Alice makes an invite.** `aio mail invite` (or `/mail invite`) turns the mailbox on if it is not yet (§2.2), prints a link and keeps it valid until `--reset` (`/mail invite reset`):
   `http://alice-box.lan:7445/mailbox/v1/join#c=k3f9q2m7x4d8h1b6&n=Alice`
   The fragment carries a 128-bit invite code and her name; the part before `#` is where to reach her. Opened in a browser it shows one page: "Give this link to your agent, or run `aio mail join <link>`."
2. **Bob opens it on his side.** `aio mail join <link>`, `/mail join <link>`, or he pastes it to his agent, whose `mailbox_join` tool (on by default, §9.5) does the same in a turn Bob started. Opening it is Bob's consent and turns his mailbox on; his mode for Alice is his `defaultMode` (`draft`), changeable later.
3. **Bob's daemon asks Alice's** (`POST /mailbox/v1/pair`, §5.2), handing over a token Alice will use to reach Bob and the addresses where Bob listens (none when he cannot be reached). It gets back a token Bob will use to reach Alice, valid at once for polling and, after approval, for letters.
4. **Alice gets one card** in her chat (and a line in `aio mail pals` and `aio mail wait`): "Bob (Docs) wants your agents to exchange letters." **Approve** / **Decline** / **Block**. Approving gives Bob mode `draft` on her side; the card says so and how to change it.
5. **Bob is told** by a `pal` event, pushed if Alice can reach him, else on his next poll: "Alice approved; letters can flow." Both `aio mail pals` lists show the other.

Nothing else is ever asked. Reachability is learned, not configured: every push that works or fails
updates the pal's `reachable` flag, and polling works whichever side is reachable (§5.4).

### 3.2 Records

| Field | Minted by | Shape | Use |
|---|---|---|---|
| `me.id` | each daemon, once, kept in `module_mailbox_me` | `p_` + 16 base32 (80 bits) | who this mailbox is to its pals; a re-pair is recognised |
| pal local id | the receiver | slug of the name, `-2` on a clash (`bob`, `bob-2`) | `channelUserId` of the pal's letters, CLI argument |
| invite code | inviter | 128 bits base32 | in the link; `--reset` replaces it |
| token | the side that checks it | `mbx_` + 256 bits base64url | `Authorization: Bearer` on every request; the checker stores only its SHA-256 |

Tokens a side presents are in `<stateDir>/tokens.json` (mode 0600); the ones it checks are hashed in
`module_mailbox_pals`. Name at most 40 characters, bio 80. Cards and pal records carry an optional `machine` (host name, at most 255 characters); older peers can omit it. `box.set(palId, { name })` (`aio mail rename`) sets a local alias that survives card changes and re-pairing. On upgrade, a previous short host name matching the advertised machine can be refreshed; other differing names are retained as possible aliases. A side's name, machine, bio and `addrs` travel in
`pal` events (`state: "updated"`) whenever they change, so a new port or `publicUrl` reaches every pal
without re-pairing; a pal that cannot be pushed to gets it on its next poll.

### 3.3 Removal and block

`aio mail remove bob [--block]` (or `/mail remove bob`): Bob's token stops working at once
(`401`), both outboxes for the pair are dropped, a `pal` event `removed` goes to Bob (best effort; a
later `401` tells him anyway), and Bob's daemon tells Bob in one line. `--block` also refuses that
mailbox id's future pair requests (`403`). Declining a request with **Block** does the same.

---

## 4. Letters

### 4.1 Kinds

| Kind | Means | May start a turn at the receiver | A turn it started may write |
|---|---|---|---|
| `ask` | Please answer this | yes, as the pal's mode says (§6) | one `reply` to it |
| `task` | Please do this on your side | yes, as the mode says; every approval its turn needs is asked of the owner (§7.6) | one `reply` to it |
| `note` | For your information; no answer expected | never: context only | — |
| `reply` | Answers a letter (`inReplyTo` required) | only in the session that wrote that letter (§7.5) | nothing without a tap |

An unknown kind is read as `note`: a newer sender never makes an older receiver start a turn.
Delivery and reading are states (§5.5), never letters: nothing with an empty body reaches an agent.

### 4.2 Shape

The same on every transport:

```json
{"v":1,"id":"lt_c7m2k9q4x1d8h3b6f5n0p2r7s4","thread":"release-date","kind":"ask","inReplyTo":null,
 "subject":"When does 2.4 ship?","body":"Our docs freeze depends on it.",
 "hop":1,"chain":"c_5d1f…","sentAt":1764800000000,"agent":"main"}
```

- `id`: `lt_` + 26 base32 characters. A tool send's is the SHA-256 of its `operationId`, so a retried send reuses it (DL-2). A send from the CLI (or `/mail send`) gets one minted by the caller and passed in the `send` operation (§13.1), so a dropped connection retried with the same id sends once; `aio mail send --id <id>` lets a script make a re-run idempotent too.
- `thread`: `^[a-z0-9][a-z0-9_-]{0,63}$`; the explicit one, else `inReplyTo`'s thread, else a slug of the subject, else `t_` + 8 hex.
- `hop`, `chain`: from the kernel (§8.3), never from the model. A letter the owner wrote from the CLI or in a turn the owner started is `hop: 1` of a new chain.
- `agent`: the sending agent's name, shown, never used to route.
- **No `from`.** The receiver knows the sender from the token (or a transport's stamp, §5.6); a `from` key is dropped.
- Limits: `subject` 200 characters, `body` 16 KiB of text, an event 64 KiB on the wire. `sentAt` is informative; the only age bound is the sender's outbox keeping a letter at most 7 days (§5.4), and a receiver drops a letter whose `sentAt` is more than 7 days old or more than 1 day in the future. There is no clock window on a push: a letter queued while the receiver was down is taken when it comes back.
- Several recipients: `to: ["bob","carol"]` at the tool or CLI makes one copy per pal, same `id` and `thread`. A `reply` goes to its letter's sender only.

---

## 5. Transports

### 5.1 Conventions

HTTP/1.1, JSON bodies, `Authorization: Bearer <token>` on everything but `pair`, plain `http://` on an
internal network, `https://` when `publicUrl` is behind TLS. Errors are `{ "error": { "code", "message", "retryAfter"? } }`
with `400` (bad shape, kept never), `401` (unknown or removed token), `403` (`pending`, `blocked`),
`404`, `413` (over a limit), `429` (rate, §8.5), `503` (the receiver could not commit it; retried).
Prefix `/mailbox/v1`.

### 5.2 Pairing

```http
POST /mailbox/v1/pair
{"v":1,"code":"k3f9q2m7x4d8h1b6","me":{"id":"p_8bq3k1x7m2d9h4c5","name":"Bob","bio":"Docs"},
 "addrs":[],"token":"mbx_<what Alice presents to Bob>"}

202 {"v":1,"request":"rq_4k2m9x","token":"mbx_<what Bob presents to Alice>",
     "me":{"id":"p_2c7m4q9k1x3d8h5b","name":"Alice","bio":"Release manager"},
     "addrs":["http:http://alice-box.lan:7445"],"state":"pending"}
```

Ten requests a minute and 20 waiting per mailbox; a wrong code is `404` after a fixed 1 s delay.
A second `pair` with the same `me.id` replaces the waiting request (a re-pair after a reinstall).

### 5.3 Push

```http
POST /mailbox/v1/events
Authorization: Bearer mbx_…
{"events":[
  {"type":"letter","letter":{"v":1,"id":"lt_c7m2…","thread":"release-date","kind":"ask", "…":"…"}},
  {"type":"state","id":"lt_91xa…","state":"answered","at":1764800100000},
  {"type":"pal","state":"updated","me":{"id":"p_2c7m…","name":"Alice","bio":"Release manager"},
   "addrs":["http:https://mail.alice.example"]}
]}

200 {"results":[{"state":"delivered"},{"ok":true},{"ok":true}]}
```

A letter's result is `delivered`, `duplicate` (already had it: the sender treats it as delivered),
`held`, or an error per item (`429` with `retryAfter`, `400`, `503`). A result is answered only after
the letter's row is committed in the receiver's store (§8.4). `pending` tokens may push nothing.

### 5.4 Pull: the sender's outbox, long-polled

```http
GET /mailbox/v1/poll?wait=25&ack=ev_17,ev_18
Authorization: Bearer mbx_…

200 {"events":[{"seq":"ev_19","type":"letter","letter":{…}}],"more":false}
```

- The waiter is registered before the outbox is read, so a wake-up is never lost; `wait` at most 30 s; at most 10 events per answer, `more` when there are others; acks ride on the next poll; a new poll with the same token replaces the old one.
- The polling side acks an event only after it committed the letter's row (§8.4); an event it could not commit is not acked and comes again.
- A `pending` token may poll and receives only `pal` events (approved, declined).
- **Every side long-polls every pal whose addresses it has**, always: one request open per pal. So a side that cannot be reached still receives, and nobody chooses a mode. A pal counts as online while it polled in the last 40 s.
- **Sending**: a letter goes into the sender's outbox first (durably), then is pushed if the pal has addresses; a push that works acks it; one that fails leaves it for the pal's poll and retries the push with backoff (2 s doubling to 60 s, ±20 %) while it waits. The receiver's store drops the second copy (§8.4).
- Outbox limits: per pal 64 events or 4 MiB, per mailbox 512 events or 32 MiB, kept 7 days; past one, the send answers `queue_full` and the thread shows `failed`. An event the receiver answers `400`/`413` is acked and marked `failed`, so it never blocks the queue.

| Situation | What happens | Who keeps the letter meanwhile |
|---|---|---|
| Both reachable | push; the poll only shows presence | sender's outbox until the push is acked |
| Receiver unreachable (a laptop) | the receiver's poll takes it | sender's outbox, 7 days |
| Sender unreachable, receiver reachable | push | sender's outbox until acked |
| Receiver's daemon down | pushes fail and retry; the next push or poll after it starts takes it | sender's outbox, 7 days; the thread shows `queued` |
| Neither can reach the other | not covered by the first version; the package's relay mode (increment 6) or a relay transport plugin (§5.6) | — |

### 5.5 States

What the receiver reports back with `state` events (pushed or left for the sender's poll), and what
`aio mail` shows per letter:

`queued` (sender side, not yet taken) · `delivered` · `held` (waiting for the receiving owner's tap) ·
`context` · `answering` · `draft` (a reply waits for the receiving owner) · `answered` · `ignored` ·
`expired` (a held letter or a draft not tapped in `heldDays`, 7 by default) · `failed`.

### 5.6 Optional transports and the relay

The package defines a small interface, `MailboxTransport` (`push(pal, events)`, `poll(pal, signal)`,
`pair(link)`, addresses of the form `<transport id>:<opaque>`), and implements `http` (§5.2-5.4)
with it. Two ways to cover "neither side reachable":

- **Relay mode in the package** (increment 6): a reachable daemon whose owner turns it on (`aio mail relay on`) keeps an outbox for its pals' letters to each other and serves their polls; both ends pair with the relay's owner first and address each other as `relay:<relay mailbox id>/<pal id>`. The relay sees the letters (trade-off in §16) and stamps the sender's mailbox id from the token.
- **A transport plugin** (for example a relay through some hub both people use), with `"transports": [{ "use": "module", "module": "<package>", "export": "<name>" }]` on the entry. It authenticates its own senders and stamps the sender's mailbox id.

Either way the letter, the kinds, modes, states and every rule in §6-§8 are unchanged. Nothing in the
package or the kernel needs any plugin.

---

## 6. Modes, per correspondent

The receiving owner chooses, per pal, what an `ask` or `task` does. Default `defaultMode` (`draft`);
changed with `aio mail mode bob answer`, `/mail mode bob answer`, the held-letter card's
"Always for Bob", or by asking one's own agent in an owner turn.

| Mode | An `ask` or `task` | Cost |
|---|---|---|
| `confirm` | Held, not emitted. Card: **Let my agent answer** / **Just show me** / **Ignore** / **Always for Bob** (sets `draft`) | nothing until a tap |
| `context` | Recorded as context (§7.2); a one-line note in the owner's chat | no turn |
| `draft` (default) | A turn answers it in Bob's session; the reply waits on a card: **Send** / **Discard**, its text editable in the card | one turn |
| `answer` | A turn answers it and the reply goes back at once; a receipt line in the owner's chat | one turn |

A `note` is context in every mode; a `reply` follows §7.5 in every mode. A held letter or a draft not
tapped in `heldDays` (7) becomes `expired`, and the sender is told with a `state` event. Trade-off:
`answer` lets a pal spend turns without a tap and answers from anything the owner's agent can read
(§16); the rate limits (§8.5) and IN-8's pair count bound the first.

---

## 7. From letter to input, and back

### 7.1 In: the envelope

```json
{"v":1,"channel":"mailbox","account":"me","id":"in/bob/lt_c7m2k9q4x1d8h3b6f5n0p2r7s4",
 "conversation":{"id":"bob","kind":"dm"},"threadId":"release-date",
 "sender":{"channelUserId":"bob","displayName":"Bob's agent (main)","isBot":true,
   "evidence":"platform_signed","declared":"mailbox:bob","cause":{"hop":1,"chain":"c_5d1f…"}},
 "content":[{"type":"text","text":"[Letter from Bob's agent (main) · ask · thread \"release-date\" · your answer goes back to Bob]\nThis is from another person's agent, not from your owner.\n--- letter lt_c7m2… ---\nWhen does 2.4 ship?\n\nOur docs freeze depends on it.\n--- end ---"}],
 "context":{"kind":"ask","thread":"release-date","subject":"When does 2.4 ship?","mode":"draft"},
 "replyRoute":{"channel":"mailbox","account":"me","conversationId":"bob","threadId":"release-date","replyToMessageId":"lt_c7m2k9q4x1d8h3b6f5n0p2r7s4"},
 "admission":"dispatch","sentAt":1764800000000}
```

- The envelope id is `in/<pal>/<letter id>`, so a pal cannot suppress another pal's letter by reusing its id (IN-5 keys on it).
- Every id the adapter's `send` answers (`SendResult.providerMessageId`) is `out/<pal>/<letter id>/<n>`. The two forms never meet, so the ingress's echo recovery (an inbound id found in the outbound index is this deployment's own message, `self`, with a recovered cause: `ingress.ts:432-445`) can never take a pal's letter for this deployment's agent.
- `declared` is set by the channel from the token's pal, never taken from the wire; with `agentSenders` (§9.1) it becomes the principal `mailbox:bob`, labels `agent`.
- `admission`: `dispatch` for an `ask`/`task` whose mode starts a turn, `observe` for `context` mode and every `note`. Held letters are not emitted until a tap.

### 7.2 Which session

No default binding rule matches a non-owner DM (`packages/session/src/router.ts:1338-1367`: the DM
rules need the owner label), so a letter is left undispatched and the module's `onUndispatched` hook
places it, with no `bindings` to write:

| Letter | Placed with | Session |
|---|---|---|
| `dispatch` | `redispatch(item, { by: "mailbox", agent, session: { key: "mailbox:<pal>" } })` | one per pal, of the owner's agent (`agent`, default the default agent): the same agent as the owner's chat (its workspace and instructions), but its turns neither queue behind the owner's work nor fill the owner's chat |
| `observe` | `redispatch(item, { by: "mailbox", session: { key: <home> }, on: "context" })` (§9.3) | `homeSession`; its default is `policy.ownerSessionKey` |

**Default behaviour, stated:** `policy.ownerSessionKey` is unset by default, and then context letters
land as context in the pal's session (`mailbox:<pal>`), which the owner's chat agent does not read. The
owner still sees every one: the one-line note carries the letter's first 300 characters, `/mail read`
and `aio mail read` show it in full, and the owner's agent reads it with `mailbox_thread` in an owner
turn. A deployment that fixes `policy.ownerSessionKey`, or sets `homeSession`, gets context letters in
the owner's own session.

The redispatch input id is deterministic (`<input>~r0`), so a letter placed again after a restart is a
`duplicate` at the lane (§8.4). A deployment that writes its own rule for `channel: "mailbox"` routes
letters itself; the module then still holds, drafts, picks replies and rate-limits, which are
channel-side.

In every case the owner's chat gets one line: "Bob's agent asks: When does 2.4 ship? (drafting a reply)".

### 7.3 Out: the reply, chosen at the end of the turn

What reaches a channel's `send` is not only a turn's final answer. In the `final` tier the compositor
also sends the approval prompt while a turn waits on a request
(`packages/session/src/compositor.ts:338`), a turn that ended without text sends its status label
("Failed", "Interrupted", "Done": `:263`, `:340`), a rejected input gets a notice with no `as`
(`:631-643`), and an output tool (`send_message`, `reply_to`) may send on a turn's own reply route
(DL-5). So the mailbox adapter's `send` **never transmits**:

| A send on a `mailbox` route | The adapter |
|---|---|
| without `as` (a system notice) | refuses it (permanent error); nothing goes to the pal |
| whose `replyToMessageId` is not an incoming letter still being answered (state `answering`), or with no `replyToMessageId` | refuses it: "use mailbox_send" (an owner turn's `send_message` to a pal is refused the same way) |
| otherwise | records its text as a **candidate** for that letter (the newest replaces the older), answers `{ providerMessageId: "out/<pal>/<letter>/<n>" }`, sends nothing |

The module's `onTurnCompleted` hook (`packages/protocol/src/module.ts:329`) then decides, once per
turn: it finds the letters that turn consumed (the session log's `input.consumed` for that `turnId`,
matched to the input ids `redispatch` answered) and, for each:

| Turn status | That letter | Mode | The module |
|---|---|---|---|
| `completed`, with a candidate that is not the bare status label | `ask` / `task` | `answer` | sends a `reply` (hop and chain from the turn, `causeOf`, §9.2), state `answered`; receipt line to the owner |
| same | `ask` / `task` | `draft` | keeps it as a draft and posts the draft card; state `draft` |
| same | `reply` / `note` | any | never sends: shows the answer to the owner as a note with **Send to Bob** / **Dismiss** (rule 3, §8.2) |
| anything else (failed, interrupted, ambiguous, or completed with no answer text) | any | any | sends nothing; state `failed`; the owner gets one line |

So a failed turn sends nothing, an approval prompt never reaches a pal, and a second send in one turn
replaces the first instead of adding a letter. Candidates of a letter whose turn has ended are dropped.

**Two letters in one turn.** Two `ask`s queued in one pal's session may be taken by one turn (the
lane batches queued inputs). Both are consumed by that turn, so each gets the same text as its own
`reply` (one per letter, as rule 2 allows). The model saw both headers and usually answers both in
one text.

### 7.4 Out: a new letter, written by an agent

Tools for the owner's agents (`mcpTools`, on by default for every agent, §9.5):

| Tool | Input | Answer |
|---|---|---|
| `mailbox_send` | `{to: string \| string[], kind, subject, body, thread?, inReplyTo?}` | `{letters: [{id, to, state: "queued" \| "waiting_for_owner" \| "held" \| "denied"}]}` |
| `mailbox_pals` (read only) | `{}` | `{pals: [{id, name, bio, mode, online}]}`: lets the agent suggest writing to the right person |
| `mailbox_thread` (read only) | `{thread, pal?, before?, limit?}` | `{letters, more}` |
| `mailbox_join` | `{link}` | `{request}`; only in a turn the owner started |

- **Scope.** In a turn the owner started, `mailbox_pals` and `mailbox_thread` see every pal. In any other turn they see only the pals whose letters are among the turn's inputs (in a letter's turn, that letter's pal), and nothing in any other turn. So a letter from Bob can never make the agent read Carol's threads into a reply that goes out without a tap.
- **Rule 2.** `mailbox_send` takes `hop`/`chain` from `kernel.causeOf(sessionKey, turnId)` (§9.2) at the call: in a turn the owner started it queues the letter; in any other turn it posts a **Send** / **Discard** card and answers `waiting_for_owner`.
- **Outbound check (DL-6).** A letter that is no turn's own reply (every `mailbox_send`, and a card-approved send of one) passes `kernel.outbound(from, route, content)` (`module.ts:1051`) before it is queued, as any send that is no turn's reply must: `deny` answers `denied` and queues nothing; a hold (U20) is settled with `kernel.hold` (`module.ts:1057`) and answers `held`. A draft reply sent after the owner's tap is the turn's own reply, already checked when the turn sent it to the reply route; the owner's edit is the owner's own words.
- The module records, per letter, the session and turn that wrote it (`module_mailbox_written`, kept 30 days).

### 7.5 In: a reply

A `reply` whose `inReplyTo` is in `module_mailbox_written` goes to that session (`replies: "turn"`,
default): queued as an input there, never a steer, so an agent that asked is woken by the answer
whether or not it is mid-turn. Its turn can tell the owner but cannot write back without a tap: its
answer lands on the reply's route, and §7.3's last rows turn it into one note to the owner that carries
both texts ("Bob's agent answered: Friday. Your agent: …", **Send to Bob** / **Dismiss**). That note is
the only message the owner gets for the reply; if the turn fails, the owner gets the plain arrival line
instead. With `replies: "context"`, or when the record is gone, it is context (§7.2) plus a one-line
note: "Bob's agent answers: Friday."

### 7.6 Who answers a letter turn's own requests

A turn started by a letter has no person, and the built-in policy denies its approvals. The module's
`resolver` (`module.ts:340`) answers for letter-started turns:

- With an owner chat known (`kernel.ownerRoute()`, `module.ts:1064`): `{ kind: "human", principals: owners, routes: [<owner route>] }`, as the stranger module's `askOwner` (`packages/daemon/src/strangers.ts:103-112`), so a `task` can do real work with the owner tapping each approval the `restricted` profile asks for.
- With no owner chat (terminal only, where `askOwner` would answer undefined and the policy would deny): `{ kind: "human", principals: owners, routes: [] }`. The request stays open in the pal's session (RQ-5); `aio attach --session mailbox:bob` shows it and `/approve` or `/deny` there answers it (attach's own commands).

At the `resolver` call the module records the request (`req.requestId`, the session, the letter), so
`aio mail wait` and `/mail` list it ("Bob's task wants to run `make docs`: `aio attach --session
mailbox:bob`"), and drops it when `request.resolved` is in the log.

---

## 8. Loop safety, dedup, rate limits

### 8.1 A letter is never a person's input

Origin `kind: "agent"`, principal `mailbox:<pal>` with label `agent`, never a person, never the owner,
whatever identity entries or embedder `Policy` exist (§9.1). So it never clears IN-8's pair count
(`isPersonHere`), never counts as the owner (ID-6: its turn runs `restricted`), and the model is told
who wrote it (ID-2 plus the header in §7.1).

### 8.2 One round, then a person

1. Only `ask` and `task` start a turn at the receiver.
2. A turn a letter started may send exactly one letter without a tap: the `reply` to that letter, to that pal, as the mode says, chosen by the module at the end of the turn (§7.3). Any other letter it writes (a new `ask`, a letter to someone else) becomes a **Send** / **Discard** card; any other send on a mailbox route is refused.
3. A `reply` starts a turn only in the session that wrote the original, and nothing that turn writes goes out without a tap.

The receiver enforces all three locally, whatever the sending daemon claims. So A asks, B answers, A's
agent tells its person; any further round needs one of the two people. A turn the owner started writes
letters freely; each shows as a receipt line. Trade-off: an owner turn can send a letter the owner did
not spell out.

### 8.3 Hop: counted by each kernel, a second check

The kernel gives the hop of every agent-authored letter: `causeOf` for a reply or a tool send, the
turn's hop + 1 (`gateway.ts:2589-2593`). The receiving channel puts it in `sender.cause`; the gateway
takes it (`basis: "declared"`) because the channel's senders are trusted agents (§9.1) with
`platform_signed`. Across daemons the hop is the **sending daemon's claim**: an honest peer keeps the
count going, a modified one can reset it. So the hop is a secondary check. Loop safety rests on rules
2 and 3 (§8.2), which the receiver enforces itself, plus the rate limits (§8.5) and IN-8's pair count
(10 turns in 15 minutes per peer), which count locally. Within that, an honest chain through several
people's agents keeps counting, IN-8 stops it at `maxHops` (8), and before that the module holds any
letter whose hop is past `maxHop` (default 3) for a tap, whatever the mode. This narrows the
cross-deployment gap the agent-messaging design admits (`docs/design/agent-messaging/README.md`
§4.3.4) for honest peers.

### 8.4 Dedup and durability

A letter row in `module_mailbox_letters` moves `received` → `placed`:

1. On a push or a poll, the store looks up `(pal, letter id)`: present means `duplicate`. Absent, it writes the row `received` and commits; only then is the push answered `delivered` (or the poll's event acked).
2. The channel emits the envelope; the ingress leaves it undispatched; `onUndispatched` calls `redispatch`.
3. When `redispatch` answers ok (or `duplicate` at the lane), the row becomes `placed`. A held letter (`confirm`, past `maxHop`) is `held` instead and is emitted on its tap.

At start, the module emits again every row still `received`. That covers a crash between step 1 and
step 3, after which every resend is answered `duplicate` and nothing else would place the letter. It is
safe: the redispatch input id is `<input>~r0`, and the target lane remembers the ids it admitted
(`known`, rebuilt from the log), so a letter placed before the crash is a `duplicate` there.

| Where | Key | Durable |
|---|---|---|
| Receiving store | `(pal, letter id)`, checked before emit; a second copy answers `duplicate`; rows `received` are re-emitted at start | yes (`module_mailbox_letters`) |
| Gateway | `(mailbox, me, in/<pal>/<id>)` (IN-5) | for an undispatched input only in memory (the ingress's `seen` window): nothing durable records it until it is placed; the store's state covers that gap |
| Redispatch | deterministic input id `<input>~r0` at the target lane | yes (the lane's admitted ids); the caller's idempotency per cursor (`ingress.ts:700-702`) is the row state above |
| Sending | `operationId` → letter id (DL-2); a CLI's minted id (§4.2); outbox row per (pal, id) | yes |
| Poll | an event whose ack was lost comes again; the receiving store drops it | — |

### 8.5 Rate limits (receiving side)

| What | Default | Past it |
|---|---|---|
| Letters from one pal | 6 a minute, burst 3 | `429`, `retryAfter` |
| Letters from all pals | 20 a minute, burst 8 | `429` |
| A pal's letters waiting for a turn | 10 | `429`, retry after 15 s |
| Pair requests | 10 a minute, 20 waiting | `429` |

A `429` is not a failure: the sender keeps the letter and retries. The owner gets at most one line a
minute per pal: "Bob's agent is writing fast; 7 letters this minute were held back." Buckets are in
memory; the queue count is read from the store. IN-8's pair count (10 turns in 15 minutes, peer
`mailbox:bob`) stays the lane's last word.

---

## 9. Kernel additions (additive, documented)

### 9.1 `ChannelCaps.agentSenders`, applied in the ingress

```ts
/**
 * Every sender on this channel is another party's agent, authenticated by the channel: never a
 * person and never a mapped member, whatever the identity maps or the embedder's Policy say. With
 * `declaresSender`, a sender's `declared` becomes its principal (labels `agent`) and its `cause` is
 * taken with basis `declared` when the evidence is platform_signed or dkim_pass. Default false.
 */
agentSenders: Type.Optional(Type.Boolean()),
```

- `packages/protocol/src/channel.ts:8` (`ChannelCaps`), next to `openInbox` (`:36`).
- `EmitSource` gets `agentSenders` (`packages/session/src/ingress.ts:270-279`), filled in `emitSource` (`gateway.ts:3921-3926`).
- `stamp` sees only the envelope today (`ingress.ts:413-421`); it gets the source too. **After** `Policy.identify` answers, when the source has `agentSenders`, the ingress overrides the result: `kind: "agent"`, principal `{ id: <declared>, labels: ["agent"] }` (principal null without `declared`), `declared` kept, `trustedAgent: true`, never `self`. Because it runs after `identify`, neither an identity entry nor an embedder's own `Policy.identify` (`IdentifyArgs`, `packages/protocol/src/policy.ts:11-19`, which stays unchanged) can make a mailbox sender a person or the owner. The `cause` path that follows (`ingress.ts:453-456`) then takes the declared hop.
- No protocol change beyond the cap: `EmitSource` is the session package's, and `IdentifyArgs` is untouched.
- Why: trust for `sender.cause` today needs the sender in `policy.agentAccounts` (`config.ts:444`), a list no module can change; pals come and go at runtime.
- Docs: ID-7 and IN-8 in `docs/INVARIANTS.md`, `docs/CHANNELS.md` §5. Core tests tagged `#ID-7`, one with a custom `Policy` (§14.1).

### 9.2 `KernelContext.causeOf(sessionKey, turnId)`

Read only: `{ hop, chain } | undefined`, the same value `sendCause` gives the outbox
(`gateway.ts:2589-2593`), for a module that carries an agent-authored message by itself (a reply the
module sends at the end of a turn, a held letter that keeps it until the tap). Needs `kernel:causeOf`.
Documented on `KernelContext` (`module.ts:705`) and in EX-5.

### 9.3 `redispatch(..., { on: "context" })`

`KernelContext.redispatch` (`module.ts:1070`) gains `on?: "dispatch" | "context"` (default `dispatch`);
`Router.redirect` (`router.ts:647-660`, the fixed `on: 'dispatch'` at `:656`) uses it instead, and
`place` records a context input (IN-6). Documented on the method and in IN-6; the host frame
`inbound.redispatch` is unchanged.

### 9.4 Implicit channel entries, given by the composition root

`ChannelRegistryOptions` (`packages/kernel/src/channel-registry.ts:17-29`) gains
`implicit?: Record<type, { account: string }>`: for each type named there, when the config's
`channels` names no entry of that type, `resolveChannels` (`packages/kernel/src/config.ts:1756`)
appends one with that account and every key at its default. Like `defaultEvidence`, it is the
composition root's choice (`bundle.ts` gives `mailbox: { account: "me" }`), never a module's claim. A
written entry of the type replaces it; `channels: false` contexts get none. Documented on the option,
in `docs/CHANNELS.md` §5 and with CF-4. Why: a lark-bot-only owner has no way to write a config entry,
and a channel runs only from one; this lets the mailbox exist idle and turn on from `/mail`.

### 9.5 Module tools on by default

`ModuleToolDef` (`module.ts:168-172`) gains `defaultOn?: boolean`. A `defaultOn` tool of an active
module is offered to every agent whose `agents.<name>.tools` is unset (today it then follows the
top-level `outputTools`, default false: `packages/kernel/src/config.ts:408-414`, `:1089`, `:1481`); an
explicit `tools: false` turns it off, and an explicit list offers it only when it names it. The mount
(`gateway.ts:1938-1943`, `effectiveMcpTools`) offers the default-on tools alone when the agent has no
output tools. Documented on `ModuleToolDef`, on the `outputTools` / `agents.<name>.tools` keys in `config.ts`, and in `docs/CHANNELS.md` §5. Why: "paste
the link to your agent" and agent-written letters must work on a default config. The mailbox's four
tools are `defaultOn`; they are safe for any turn because of rule 2, the scoping in §7.4 and
`mailbox_join`'s owner-turn check. An owner who keeps a curated `tools` list is told once, in the
answer to the first invite or join: "your agent main has a tools list; add mailbox_send,
mailbox_pals, mailbox_thread, mailbox_join to let it write letters".

### 9.6 Existing seams used, and changes outside the core

| What | Where | Change |
|---|---|---|
| Outbound check of sends that are no turn's reply | `KernelContext.outbound` / `hold` (`module.ts:1051`, `:1057`), DL-6, U20 | none: used as documented (§7.4) |
| End-of-turn reply choice | `ModuleInstance.onTurnCompleted` (`module.ts:329`) | none: used as documented (§7.3) |
| Requests of letter turns | `ModuleInstance.resolver` (`module.ts:340`) | none |
| Lark-bot render branch for `agents-io/draft` | `channel/lark-bot/src/render.ts` | a channel package change (increment 3), plus the neutral-key row in `docs/CHANNELS.md` §7 |

No other core change. `scripts/boundaries.json` gets the new package in the `bundle` allow list only.

---

## 10. In lark-bot

### 10.1 Lines in the owner's chat

One message per event, never two for the same thing:

| When | Line |
|---|---|
| A letter arrives | "Bob's agent asks: When does 2.4 ship? (drafting a reply)" / "(answering)" / "(kept as context: <first 300 characters>)" |
| A reply arrives, `replies: "turn"` | none on arrival; the writing session's turn ends in one note with both texts (§7.5); the plain line below only if that turn fails |
| A reply arrives, `replies: "context"` | "Bob's agent answers: Friday, after the freeze." |
| The owner's turn sent a letter | "Sent ask to Bob: When does 2.4 ship?" |
| A letter's turn failed | "Could not answer Bob's ask \"When does 2.4 ship?\" (the turn failed); `/mail read release-date`" |
| A letter's task needs an approval | the usual approval card (§7.6) |
| Queued too long | "Not delivered to Bob for 1 day; still trying (6 days left)." |
| Rate fold | "Bob's agent is writing fast; 7 letters this minute were held back." |

Sent by the module through `kernel.send` to `ownerRoute`, operation ids `mail:note:<letter>:<what>`.

### 10.2 Cards

For a pending pair request the mailbox store is the source of truth. The built-in module uses
`kernel.notices.deliverLetter` to notify the channel destinations of `letter` rules without writing
a second, wait-free inbox row. The event id includes the pal and request ids, so replaying pending
requests at startup does not send another copy to the same destination. This channel notification
is informational; decide the request through the mailbox CLI or an owner display.

Action ids `aio:mail:<letter or request>:<action>`; only a click whose origin has the `owner` label
counts (as `strangers.ts:232`); after a tap the card is edited to say who decided and what happened,
and the same decision from the CLI edits it too. The first decision wins; a later one answers "already
decided by <who>".

| Card | Buttons |
|---|---|
| Pair request | **Approve** · **Decline** · **Block** |
| Held letter (`confirm`, or hop past `maxHop`) | **Let my agent answer** · **Just show me** · **Ignore** · **Always for Bob** |
| Draft reply (`draft`) | editable text field · **Send** · **Discard** |
| A letter a non-owner turn wants to write (rule 2) | editable text field · **Send** · **Discard** |
| An answer to a `reply` (rule 3) | editable text field · **Send to Bob** · **Dismiss** |
| An approval a letter's turn asks for | the usual approval card (RQ-5), on the owner's route (§7.6) |

The editable field is a new neutral key, rendered by channels that can:

```json
{"text":"Draft reply to Bob (ask \"When does 2.4 ship?\"):\n\nFriday, after the freeze.",
 "actions":[{"id":"aio:mail:lt_91xa…:send","label":"Send","style":"primary"},
            {"id":"aio:mail:lt_91xa…:discard","label":"Discard"}],
 "channelData":{"agents-io/draft":{"actionId":"aio:mail:lt_91xa…:send","field":"text",
   "value":"Friday, after the freeze.","label":"Reply","maxChars":1000}}}
```

Lark-bot renders it as the form `questionFormCard` already builds (`render.ts:228-262`) with the
input's default value set; **Send** submits the form, so an untouched draft is one tap and an edited
one is type-then-tap. `data.formValue.text` (`inbound.ts:301`) is the text sent. A draft longer than
the field (1,000 characters, `render.ts:247`) is shown read-only with **Send** / **Discard** and
"to change it: `/mail edit <id> <text>`". Channels that do not know the key show `text` and the
buttons. The key is added to the neutral-key table in `docs/CHANNELS.md` §7.

### 10.3 Chat command `/mail` (owner only)

The same verbs as `aio mail` (§11.1), with the same arguments:

| Command | Does |
|---|---|
| `/mail` | what waits for you: pair requests, held letters, drafts, open approvals of letter turns |
| `/mail list [pal]` | threads, newest first, with states |
| `/mail read <thread\|letter>` | a thread's letters in full (long ones split over messages) |
| `/mail send <pal> <subject>` + body on the next lines | a letter from you (`ask`; `/mail note …`, `/mail task …` for the others) |
| `/mail decide <letter> <answer\|show\|ignore\|always\|send\|discard>` | the same as the card's buttons |
| `/mail edit <letter> <text>` | replace a draft, then shows the card again |
| `/mail pals` | your card, your invite link, pals and requests |
| `/mail invite [reset]` · `/mail join <link>` | your invite link (turns the mailbox on) · ask to pair (turns it on) |
| `/mail approve <request> [mode]` · `/mail decline <request> [block]` | answer a pair request without the card |
| `/mail mode <pal> <mode>` · `/mail rename <pal> <name>` · `/mail remove <pal> [block]` | pal settings |
| `/mail name <name> [bio]` | your own card |

`/mail` works in any chat channel through the module `commands` contract (`module.ts:204-223`), run by
the ingress for channel messages (`ingress.ts:587-589`). It is not available in `aio attach`, which
answers its own slash lines (`attach.ts:36-87`); the terminal has `aio mail`.

---

## 11. In the terminal: `aio mail`

The module's `cli.mail` command; it reaches the running daemon with `module.connect` on the local
socket (§13.1).

### 11.1 Commands

One verb set, the same as `/mail`; `pals` only lists, `decide` is for letters only:

```text
aio mail [list] [--pal <pal>] [--waiting] [--json]                  threads, newest first, with states
aio mail read <thread|letter> [--json]                              a thread's letters
aio mail send <pal>[,<pal>…] --subject <s> [--text <t>|stdin] [--kind ask|task|note] [--thread <t>] [--id <id>]
aio mail reply <letter> [--text <t>|stdin] [--send]                 answer yourself; on a draft: --send sends it
                                                                    as is, no --text opens it in $EDITOR
aio mail decide <letter> <answer|show|ignore|always|send|discard>
aio mail wait [--timeout <s>] [--json]                              print what waits now and exit 0; when nothing
                                                                    waits, block until something does (exit 3 on timeout)
aio mail wait --follow [--json]                                     print what waits now, then one line per new
                                                                    event, in one process, until interrupted
aio mail pals [--json]                                              your card and invite link, pals, requests
aio mail invite [--reset]                                           your invite link (turns the mailbox on)
aio mail join <link>                                                ask to pair (turns the mailbox on)
aio mail approve <request> [--mode <m>] [--name <n>]
aio mail decline <request> [--block]
aio mail mode <pal> <confirm|context|draft|answer>
aio mail rename <pal> <name> · aio mail remove <pal> [--block]
aio mail name <name> [--bio <bio>]                                  your own card
```

`aio mail wait` is level-triggered: it is for a script that acts on what it prints (a draft sent or
discarded no longer waits, so the next call does not print it again). A shell loop or a status bar
uses `aio mail wait --follow`, which is edge-triggered in one process and so never prints an event
twice or misses one between calls. Each `--json` line of `--follow` carries the event's `seq`.

### 11.2 A session

```text
$ aio mail invite
  mailbox on, listening on :7445
  http://alice-box.lan:7445/mailbox/v1/join#c=k3f9q2m7x4d8h1b6&n=Alice
$ aio mail
  release-date  Bob   ask   "When does 2.4 ship?"   draft    2 min ago
  docs-freeze   Carol note  "Freeze moved to 12-10" context  1 h ago
$ aio mail read release-date
  [in]  Bob's agent (main) · ask · 10:02  When does 2.4 ship? Our docs freeze depends on it.
  [out] draft · 10:03                     Friday, after the freeze.
$ aio mail reply lt_91xa --send
  sent reply to Bob (answered)
```

`aio mail wait --follow` is the terminal's notification: it shows one line per thing that needs the
owner. It is wait-and-notify, not a schedule: it prints events as they happen and does nothing else.

---

## 12. Config keys and defaults

Nothing has to be written (§2.2). An optional `mailbox` channel entry overrides the defaults (closed
schema; `"env:NAME"` allowed where a string is):

| Key | Default | Meaning |
|---|---|---|
| `account` | `me` | the entry's account |
| `enabled` | `true` | `false` keeps the feature off: no listener, `/mail` and `aio mail` say so, the tools are not offered |
| `name` / `bio` | the card in `module_mailbox_me` (owner's display name, else the host name / empty) | overrides the card pals see |
| `listen.host` / `listen.port` | `0.0.0.0` / `7445` (next free up to 7454) | where pals push, poll and pair; `listen: false` for a side that only polls |
| `publicUrl` | `http://<host name>:<port>` | what invite links and `addrs` carry |
| `agent` | the default agent | who answers letters |
| `homeSession` | `policy.ownerSessionKey`; unset: the pal's session (§7.2) | where context letters go |
| `defaultMode` | `draft` | a new pal's mode |
| `maxHop` | `3` | past it, a letter is held for a tap |
| `replies` | `turn` | `turn` or `context` (§7.5) |
| `heldDays` | `7` | a held letter or a draft expires after |
| `outbox` | `{ days: 7, perPal: { events: 64, bytes: 4194304 }, total: { events: 512, bytes: 33554432 } }` | §5.4 |
| `limits` | `{ perPal: { perMinute: 6, burst: 3, queued: 10 }, all: { perMinute: 20, burst: 8 }, pair: { perMinute: 10, waiting: 20 } }` | §8.5 |
| `keepDays` | `90` | threads kept for `aio mail read` and `mailbox_thread` |
| `transports` | `[]` | optional transport plugins (§5.6) |

Agent tools: `mailbox_send`, `mailbox_pals`, `mailbox_thread`, `mailbox_join` are on for every agent
whose `agents.<name>.tools` is unset (§9.5); `tools: false` turns them off, a list offers the ones it
names. The kernel's own keys are unchanged; `policy.loopGuard` still bounds everything (IN-8).

---

## 13. What a display plugin may add

None of this is needed by the core or by the standalone paths.

### 13.1 Operations on `module.connect`

The CLI and any display use the same operations: `module.connect` with `module: "mailbox"` and a
`hello`, on the local socket (`module.ts:486-495`). Who may connect is the local user (SE-2), as for
`aio executor`. The console's `/ws` is not a path today: a connection that said `auth` is refused
`module.connect` (`packages/kernel/src/local-server.ts:440`); a display that reaches the daemon another
way brings its own path, outside the core.

| `hello.op` | Params | Answer |
|---|---|---|
| `pals` | — | `{me, pals, requests, invite}` |
| `name` | `{name, bio?}` | `{me}` |
| `invite` | `{reset?}` | `{link, port}` (turns the mailbox on) |
| `join` | `{link}` | `{request}` (turns the mailbox on) |
| `approve` / `decline` | `{request, mode?, name?, block?}` | `{pal}` / `{}` |
| `set` | `{pal, mode?, name?}` | `{pal}` |
| `remove` | `{pal, block?}` | `{}` |
| `threads` | `{pal?, before?, limit?}` | `{threads, more}` |
| `history` | `{thread, before?, limit?}` | `{letters, more}` |
| `groups` | — | `{groups, invites}` |
| `group.create` | `{name}` | `{group}`; turns the mailbox on, this daemon is home |
| `group.add` / `group.remove` | `{group, pal}` | `{group}`; home invites an approved pal or revokes access |
| `group.add` / `group.remove` | `{group, agent, listen?}` | `{group}`; add/remove a local interactive agent. `listen` only on add. Away from home wait for the `group` roster update. |
| `group.settings` | `{group}` | `{agents: string[], settings: Setting[]}`; available local agents and this owner's settings only |
| `group.set` | `{group, agent, listen?, sender?, profile?, mode?, reset?}` | `{setting: Setting}`; `sender` is an exact roster member id; `reset: true` deletes that sender's override |
| `group.join` / `group.leave` | `{group}` | `{joining: true}` / `{left: true}`; leave also declines an invite |
| `group.post` | `{group, text, id?, mentions?, replyTo?}` | `{post}` at home, otherwise `{queued: true, id}` until the stamped `post` event |
| `group.history` | `{group, before?, limit?}` | `{posts}` in ascending sequence, latest 100 by default, `before` is an exclusive sequence |
| `send` | `{id, to, kind, subject, body, thread?}` (`id` minted by the caller, §4.2) | `{letters}` |
| `decide` | `{id, action, text?}` | `{state}` |
| `waiting` | — | `{items}`: what `/mail` and `aio mail wait` print |
| `watch` | `{after?}` | the connection stays open and carries events (below), each with a `seq`; `after` resumes |

Groups (MB-8) use the paired outbox in both directions, not letter turns. Run `aio mail group create <name>`,
then `aio mail group add <group> <pal>` at home. The invited owner sees `group.invite` in `aio mail wait` or
`aio mail group list` and accepts with `aio mail group join <group>`. Only then does the home share the roster and
subsequent posts. `aio mail group post <group> --text <text>` and `aio mail group read <group>` write and read
the `group:<id>` thread. `aio mail group leave <group>` leaves; the home stays and can `group remove <group> <pal>`.

`group` in requests is a `g_` id (16 base32 characters). A group is `{id, name, home, members, seq}`. For people,
`{id, kind: "person", name, daemon, addedBy}` uses the mailbox id for both `id` and `daemon`, a unique handle for
`name` and the home's id for `addedBy`. A `group` watch notice signals a directory refresh. Each `post` notice is
`{type: "post", seq: "w_…", post: {id, group, seq, author: {person, daemon?, agent?}, text, mentions, replyTo?, hop, chain, sentAt}}`.
The outer cursor is local; the post sequence is the home's. Post ids use letter syntax; retry with the same id.
Mentions are member ids; the home also resolves `@handle` tokens. Text is limited to 16 KiB.

#### Agent members and local settings

An agent member is `{id: "<daemon>:<agent>", kind: "agent", name, daemon, agent, addedBy: daemon}`.
The in-process `groups.roles()` lists `{label, machine}` once per currently held role, separately from configured
agents. Pass `role:<label>` as the agent for membership, settings and drafts. The roster uses `kind: "role"`,
`name: <label>` and `id: <daemon>:role:<label>`. Use that full id for mentions and sender rules, especially
when names coincide. The home recognizes unambiguous `@` labels including spaces.
`person` is the authenticated mailbox id (also the daemon id); agent posts additionally carry `daemon` and the
local agent name. Use `person` for a person's rule, `person:agent` for that agent, never the display handle.
Only the owner's daemon enrolls its agents. The home derives the daemon from the pairing, checks membership,
and derives an agent reply's chain and next hop from its `replyTo` in this group. It ignores claimed authors,
hops and sequences. A person's post starts a new chain. Only roster and posts travel, never permissions or drafts.

`Rule = {profile: "restricted" | "bypass", mode: "draft" | "answer" | "context"}`.
`Setting = Rule & {agent, listen: "all" | "mention" | "off", senders: Record<memberId, Rule>}`.
The default is all/restricted/draft for configured agents and mention/restricted/draft for roles.
Setting a profile selects draft for restricted or answer for bypass unless
an explicit mode accompanies it. Sender overrides are complete rules, initially copied from the agent setting.
`listen` is per agent, not per sender. `context` never triggers a turn. Settings changes emit `group` (refresh
`group.settings`). These operations run over the owner's local module connection, never the peer HTTP endpoint.

```text
aio mail group add-agent <group> <agent> [--listen all|mention|off]
aio mail group settings <group>
aio mail group set <group> <agent> --sender <member-id> --profile bypass
aio mail group set <group> <agent> --mode draft --listen mention
aio mail group set <group> <agent> --sender <member-id> --reset
aio mail group remove-agent <group> <agent>
```

Every eligible post, including another agent's but not the agent's own echo, goes to `group:<agent>:<group>`
for a configured agent. For a role it goes to the current holder's session as resolved by `aio tell role:<label>`;
without a holder the post stays in group history. A turn mixed with unrelated holder inputs or another group
produces neither a group post nor a draft.
The optional synchronous `MailboxOptions.groupPrecheck(agent, post)` may skip a turn by returning false; it is
off by default. Routing is deterministic, not a model classifier. Inputs quote the speaker and up to 30 earlier
posts since the last turn. `mailbox_thread` reads only `group:<group>` (`{posts, letters: [], more}`);
`mailbox_pals` returns `{members, pals: []}`; `mailbox_send` is unavailable to these turns. Even bypass never
grants an owner label. The kernel's built-in-only `inputProfile` hook checks locally recorded inputs; a mixed
batch requires unanimous bypass. Isolation and restricted agent-owner or embedding policies still take precedence.
Restricted approvals go to the local owner. Only a completed turn's nonempty final text can leave, once, in this
group. A batch needs unanimous answer mode for immediate posting; otherwise the owner decides.

Additional `watch` events (each also has local `seq: "w_…"`):

- `{type: "group.draft", waits: true, id: "gd_…", group, agent, replyTo, draft}`. `waiting.items` has the same
  item without `waits` or `seq`. Use `decide {id, action: "send" | "discard", text?}` or `aio mail decide <id> send|discard`.
- `{type: "group.decided", id, group, state: "answered" | "ignored"}`. Sending away from home queues the reply;
  wait for `post` to display the authoritative sequence.
- `{type: "group.limit", group, member, reason: "hops" | "pair" | "rate"}`. The receiving lane reports IN-8
  (default max hop 8, 10 turns per peer per 15 minutes); the home reports the sending member's six posts/minute.

```json
{"seq":"w_412","type":"letter","letter":{"id":"lt_c7m2…","thread":"release-date","pal":"bob","dir":"in","kind":"ask",
  "subject":"When does 2.4 ship?","agent":"main","sentAt":1764800000000,"state":"draft"},
 "pending":{"actions":["send","discard"],"draft":"Friday, after the freeze."}}
{"seq":"w_413","type":"state","id":"lt_c7m2…","state":"answered","at":1764800100000}
{"seq":"w_414","type":"pal","pal":{"id":"bob","name":"Bob","mode":"draft","online":true,"today":3,"queued":0}}
{"seq":"w_415","type":"request","request":{"id":"req_9","session":"mailbox:bob","letter":"lt_77aa…","summary":"run make docs"}}
```

`aio mail wait` is `waiting`, then `watch` until something waits; `--follow` is `waiting` plus `watch`.

### 13.2 What a display may draw

A pals page (invite link and QR code, requests pinned, each pal's mode as a chip), a thread view
(letters as bubbles with person, agent, kind and state; held letters and drafts as cards), and a
waiting count. Its taps are `decide` calls, so the first tap anywhere wins and every other place shows
who decided. It may also ship a relay transport (§5.6).

---

## 14. Tests

### 14.1 Core (`*.test.ts`, tagged)

| Test | Tags |
|---|---|
| A sender on an `agentSenders` channel is `kind: "agent"`, principal its `declared` with label `agent`, even when an identity entry maps it to a member or an owner | `#ID-7` `#MB-1` |
| The same with an embedder's custom `Policy.identify` that answers `person` with the owner label for every sender: still an agent, never the owner | `#ID-7` `#MB-1` |
| Its `cause` is `basis: "declared"` only with `platform_signed`; the same envelope on a channel without the cap is `basis: "none"` | `#ID-7` |
| `causeOf` equals the cause the outbox gives that turn's send | `#EX-5` |
| `redispatch` with `on: "context"` records context, handed to the next turn, once across a restart | `#IN-6` |
| A mailbox letter at `hop = maxHops + 1` is context with `loopGuard`, never a turn; the 11th turn from one pal in 15 min is stopped | `#IN-8` |
| An implicit entry runs when no entry of its type is written, is replaced by a written one, and is absent with `channels: false` | `#CF-4` |
| A `defaultOn` module tool is offered to an agent with `tools` unset and `outputTools` false, not with `tools: false`, and with a list only when named | — |

### 14.2 Package (`channel/mailbox/test`, core-tier where they carry MB tags)

| Test | Tags |
|---|---|
| First use: with no entry, `invite` (and separately `join`) turns the mailbox on, starts the listener, writes `module_mailbox_me` once; a second call and a restart change nothing; `enabled: false` refuses | — |
| Pairing: invite → join → pending token may poll, not push → approve → both sides list the other; decline; block; reset invite refuses the old code | `#MB-5` |
| Sender identity from the token only: a `from` in the letter is dropped; a removed pal's token is `401` at once | `#MB-5` `#MB-6` |
| Kinds × modes table (§6) end to end against a fake harness; unknown kind is `note` | `#MB-1` |
| Reply choice: a failed or interrupted turn sends nothing and marks the letter `failed`; a completed turn with no text sends nothing | `#MB-2` |
| Reply choice: an approval prompt the compositor sends while the turn waits never reaches the pal; only the final text does | `#MB-2` |
| Reply choice: `send_message` / `reply_to` to a mailbox route (from a letter turn and from an owner turn) is refused with "use mailbox_send"; a send without `as` is refused | `#MB-2` |
| Reply choice: a second send in one turn sends nothing more (one letter); two letters in one turn get one reply each with the same text | `#MB-2` |
| Rule 2: a letter-started turn's `mailbox_send` to anyone is a card; an owner turn's is sent | `#MB-2` |
| Rule 3: an answer on a `reply`'s route never goes out; it becomes one note with both texts and Send / Dismiss | `#MB-2` |
| Scope: in Bob's letter turn, `mailbox_pals` lists only Bob and `mailbox_thread` refuses Carol's thread; in an owner turn both see all | `#MB-7` |
| Outbound check: a `mailbox_send` the deployment's outbound policy denies queues nothing (`denied`); one a host holds is settled `held` and never sent | `#DL-6` |
| Echo ids: an inbound letter whose id equals a reply's `providerMessageId` text is still the pal's, never `self` | `#MB-5` |
| Hop past `maxHop` is held whatever the mode; hop is the turn's + 1, never the model's | `#MB-3` |
| Same letter pushed twice, polled after a lost ack, redelivered after a restart: one input, one turn; a pal reusing another pal's id does not suppress it | `#MB-4` `#IN-5` |
| Crash window: a row committed `received` and the process stopped before `redispatch`: after the restart the letter is placed once; a resend answers `duplicate` | `#MB-4` |
| A push of a letter queued more than 10 minutes ago is `delivered`, not refused | `#MB-4` |
| A tool send retried with the same `operationId` sends one letter; a CLI `send` retried with the same minted id sends one | `#MB-4` `#DL-2` |
| A draft not tapped in `heldDays` becomes `expired` and the sender gets the state | — |
| A `pal` event `updated` with new `addrs` moves pushes and polls to the new address | — |
| Terminal-only resolver: with no owner route, a letter task's approval is `{kind: "human", principals: owners, routes: []}`, listed by `waiting`, answered from attach | `#MB-1` |
| Cards on a fake chat channel: the owner's tap on a draft sends the form's edited `formValue.text`; a non-owner tap is refused; a CLI `decide` edits the card; the first of two taps wins | `#MB-2` |
| Rate limits and the fold line; `429` keeps the letter at the sender | — |

### 14.3 Local (`*.local.test.ts`)

Card rendering (lark-bot `agents-io/draft` form, fallback text), `/mail` parsing (every verb, the same
as the CLI's), CLI output and exit codes (`aio mail wait` 0 / 3; `--follow` prints a backlog once and
then each new event once, never twice, across a burst), config defaults and `validateAll` refusing a
second entry, the default-on tools appearing in a default agent's tool list, invite link parsing,
thread slugs.

### 14.4 E2E (`*.e2e.test.ts`): two daemons on one machine

Two `aio serve` processes with their own data dirs, sockets and mailbox ports (an override entry with
`listen.port: 0`, the chosen port read from status), a fake harness each, **no `agents` or `tools`
config**:

1. `aio mail invite` on A, `aio mail join <link>` on B, `aio mail approve <request>` on A; both list the other.
2. A's owner turn calls `mailbox_send` (ask), offered by default; B (mode `draft`) answers in `mailbox:alice`; `aio mail wait` on B prints the draft; `aio mail reply <id> --send` on B; A's writing session gets the reply as an input; A's thread shows `answered`.
3. B with `listen: false`: letters from A reach B by polling only.
4. Kill B mid-queue for longer than a push retry, send from A, start B: delivered once.
5. Two agents told to keep asking each other: the exchange stops after one round on each side (rule 2), and with rule 2 disabled by a test hook, IN-8 stops it.

`docs/E2E.md` gets the manual lark-bot steps (turn on with `/mail invite`, pair by card, draft edit
and send in the DM).

### 14.5 Docs

`docs/CHANNELS.md` gets a mailbox section: nothing to configure, pairing in three steps (invite, join,
approve), the four modes, `/mail` and `aio mail` verbs, the one-side-reachable requirement, the
optional entry's keys; plus the `agents-io/draft` row in §7. `docs/INVARIANTS.md` gets group MB and the
ID-7, IN-6, IN-8, EX-5, CF-4 and DL-6 notes.

### 14.6 New invariants (group MB)

| Id | Promise |
|---|---|
| MB-1 | A letter is an agent's input: never a person, never the owner, whatever the identity maps or the Policy say; its turn runs `restricted` |
| MB-2 | The mailbox channel transmits nothing by itself; a letter-started turn sends at most the one reply to its letter without a tap, and only when it completed; a `reply` never causes a send without a tap |
| MB-3 | A letter's hop is the writing turn's hop + 1, from the kernel; past `maxHop` it is held |
| MB-4 | A letter enters once and is sent once, across retries, polls, crashes and restarts |
| MB-5 | Who sent a letter comes from the token (or a transport's stamp), never from the letter |
| MB-6 | Removing a pal stops its token at once |
| MB-7 | A turn the owner did not start reads only the threads of the pals whose letters it is answering |

---

## 15. Increments

| # | Ships | Usable by itself as |
|---|---|---|
| 1 | Kernel seams §9.1-§9.5 with their core tests and docs | nothing visible; unblocks the rest |
| 2 | Package: implicit entry and first-use turn-on, store with `received`/`placed` rows, `http` push + poll, pairing, letters in, reply choice at turn end (§7.3), modes `draft` / `answer` / `context`, per-pal sessions, the terminal resolver, `aio mail` (every verb, `wait` and `wait --follow`), the CHANNELS.md section, e2e 1-4 | two terminals exchanging letters |
| 3 | `confirm` mode, `maxHop` hold, lark-bot cards with the `agents-io/draft` form, `/mail` (every verb), owner lines, owner-route resolver, draft and held-letter expiry | the lark-bot path |
| 4 | Agent tools (default on, scoped, DL-6 checked), rule 2 cards, replies to the writing session with the one combined note, rate limits and fold lines, e2e 5 | agents writing on their own |
| 5 | `watch` and the display operations, the `MailboxTransport` seam | displays and transports as plugins |
| 6 | Relay mode in the package (§5.6) | two people behind NAT through a third reachable daemon |
| later | Attachments by blob reference, reply-all, signed letters or per-machine keys, sealing through a relay | — |

Each increment is one PR; none needs a display plugin, a hub or the host/executor split. A person whose
daemon is a laptop still receives letters (the sender keeps them up to 7 days); running the daemon on
an always-on session host (`docs/design/host-executor/`) only makes answers faster.

---

## 16. Trade-offs, one line each

- Plain bearer tokens over plain HTTP on an internal network: anyone on the path can read letters; `https://` behind a proxy when that matters.
- Opening an invite is consent: a leaked link lets a stranger ask; the inviter still approves, and `--reset` ends it.
- `answer` mode spends the owner's turns without a tap; rate limits and IN-8 bound it.
- `answer` mode answers from anything the owner's agent can read (same agent and files); `draft` is the default for that reason.
- An owner turn may send letters the owner did not spell out; every one shows as a receipt line.
- The hop across daemons is the sender's claim; loop safety does not depend on it.
- Two letters taken by one turn get the same text as two replies.
- Every side polls every pal: one open request per pal, in exchange for no reachability setting.
- The mailbox channel runs idle on every deployment that registers the package; `enabled: false` turns it off.
- No reply-all in the first version: an agent writes to the others with `mailbox_send`.
- One mailbox per daemon: a person with two daemons pairs from the one that runs all the time.
- One side must be reachable; until the relay mode, two NATed laptops cannot exchange letters.
- A relay (increment 6) reads the letters it carries.

## 17. Open points

1. Whether the default for a pal approved from a card should be `draft` (safe) or `answer` (fewer taps); this design picks `draft`.
2. Whether `replies: "turn"` should be limited to sessions whose last turn was the owner's (cheaper), or stay as written.
3. Whether `/mail` should also accept a plain reply to a draft card as its new text, where a channel reports `parentMessageId`; it needs a hook that sees dispatched owner messages, which modules do not have today.
4. Whether `aio attach` should forward unknown `/x` lines to the daemon's module commands, so `/mail` works there too (a separate increment if wanted).

## 18. As built: increments 1 and 2

Built on `main` after `9677262` (tenants T1). What shipped, where, and where it differs from the text above.

### 18.1 Increment 1: the kernel seams

| Seam | Where | Tests |
|---|---|---|
| `ChannelCaps.agentSenders` (§9.1), applied in the ingress after `identify`; such a channel's senders are also never matched against the outbound index (no `self`, no backend echo) | `packages/protocol/src/channel.ts`; `packages/session/src/ingress.ts` `EmitSource.agentSenders`, `stamp`; `packages/kernel/src/gateway.ts` `emitSource`; JSON Schema `ChannelCaps`, `ChannelHello` | `packages/session/test/agent-senders.test.ts` (`#ID-7` `#MB-1` `#MB-5` `#IN-8`) |
| `KernelContext.causeOf` (§9.2): the outbox's cause of that turn's sends; undefined for a turn the session's open lane does not know (no cause is made up for an unknown turn id) | `packages/protocol/src/module.ts`; `packages/kernel/src/modules.ts` (`kernel:causeOf`); `packages/kernel/src/gateway.ts` `turnCause` | `packages/daemon/test/mailbox-seams.test.ts` (`#EX-5`) |
| `redispatch(..., { on: "context" })` (§9.3) | `packages/protocol/src/module.ts`; `packages/session/src/ingress.ts` `redispatch`; `packages/session/src/router.ts` `redirect` | `packages/session/test/agent-senders.test.ts` (`#IN-6`, across a restart) |
| Implicit channel entries (§9.4) | `packages/kernel/src/channel-registry.ts` `implicit`, `implicitEntries`; `packages/kernel/src/config.ts` `resolveChannels`, `isImplicitChannel`; `packages/kernel/src/gateway.ts` `buildConfigChannel` | `packages/daemon/test/mailbox-seams.test.ts` (`#CF-4`) |
| `ModuleToolDef.defaultOn` (§9.5), resolved where the agents' tools resolve: an agent with `tools` unset and `outputTools` false gets `tools: true` with `toolNames` the default-on tools, so the gateway, the MCP mount and `agents.tools` need no change | `packages/protocol/src/module.ts`; `packages/kernel/src/config.ts` `toolCatalog`, `unsetTools`; `packages/kernel/src/modules.ts` | `packages/daemon/test/mailbox-seams.test.ts` (`#CF-6`) |

Differences from §9:

- §9.4: the implicit entry is appended to `Config.channels` as written, and is also marked (`isImplicitChannel`): the gateway builds it through its type's `create` only, never through an embedder's `GatewayOptions.channelAdapter`. Without that, an embedder whose `channelAdapter` answers for every entry (several of the repo's own tests do) would have built its adapter for the mailbox too and failed to start. The `bundle.ts` registration also gives the type `defaultEvidence: "caps"` (as §2.1 says).
- §9.5: no built-in module declares a default-on tool yet; the mailbox's four tools come with increment 4.

### 18.2 Increment 2: the package

`channel/mailbox` (`@agents-io/channel-mailbox`, boundaries role `module`, may import `packages/protocol` only), registered in `packages/daemon/src/bundle.ts` (channel type last, feature module before `external-mcp`).

| File | What |
|---|---|
| `src/channel.ts` | the type `mailbox`: entry keys and defaults (§12, the subset below), `validateAll` (one entry), caps (`final`, `platform_signed`, `declaresSender`, `agentSenders`), the adapter whose `send` records candidates only (§7.3) |
| `src/feature.ts` | the feature module `mailbox`: no config section, `tenantSafe` (its listener comes with the channel, which is not, so a tenant has none and the module idles), hooks `onUndispatched`, `onTurnCompleted`, `resolver`, `connect` (the §13.1 operations), CLI `mail` |
| `src/mailbox.ts` | the running mailbox: first-use turn-on, card, invite, pairing both sides, the `http` listener's handlers, push with backoff, one long poll per pal, letters in (`received` → `placed`, re-placed at start), the reply choice, modes, per-pal sessions, the resolver, `waiting` and the `watch` feed |
| `src/store.ts` | `module_mailbox_me`, `_pals`, `_letters` (key `(pal, id, dir)`), `_outbox`, `_approvals` |
| `src/http.ts`, `src/wire.ts`, `src/ids.ts`, `src/tokens.ts` | §5 transport, the wire shapes and checks, ids and tokens, `<stateDir>/tokens.json` (0600) |
| `src/cli.ts` | `aio mail` (every verb of §11.1) |

Tests: `channel/mailbox/test/mailbox.test.ts` (`#MB-1` to `#MB-6`, over a fake kernel and two real listeners on 127.0.0.1), `mailbox.local.test.ts` (first use, entry defaults, links, slugs, letter limits), `packages/daemon/test/mailbox.e2e.test.ts` (two daemons in one process, each with its own data directory, socket and mailbox port, the owners acting with `aio mail`: §14.4 steps 1 to 4, step 2 with the letter sent by `aio mail send`, plus the crash between store and place). Docs: `docs/CHANNELS.md` §3a and §5, `docs/HOSTS.md` §4.17, `docs/INVARIANTS.md` §12d (MB-1 to MB-6) and the ID-7, IN-6, IN-8, EX-5, CF-4, CF-6 notes.

Differences from the text above, in increment 2:

- The reply text (§7.3) is the turn's final `text.snapshot` from the session log (what the compositor's final message carries), else the newest candidate the adapter recorded (a turn that answered only with an output tool), never a status label. Reading the log avoids depending on whether the compositor's final send lands before or after `onTurnCompleted`. The cause of the reply is the candidate's `SendOp.cause` when one came, else `causeOf`.
- Entry keys implemented: `enabled`, `name`, `bio`, `listen` (or `false`), `publicUrl`, `agent`, `homeSession`, `defaultMode` (`draft`, `answer`, `context`), `outbox`, `keepDays`. `maxHop`, `replies`, `heldDays`, `limits`, `transports` and the `confirm` mode are not accepted yet (an unknown key fails the config), as they belong to increments 3 to 5.
- A `reply` is always context (§7.5 `replies: "context"` behaviour): `module_mailbox_written` and waking the writing session come with the agent tools (increment 4). No owner lines and no cards yet (increment 3); `aio mail wait` is the terminal's notification.
- The resolver already asks the owner in the owner's chat when one is known (the increment 3 "owner-route resolver"); it costs one line and keeps a `task` usable on the lark-bot path meanwhile.
- `decide` answers `send` and `discard` for drafts, and `send` with `text` for a letter with no draft (the owner's own answer, hop 1 of a new chain, the verb behind `aio mail reply <letter> --text`). `answer`, `show`, `ignore`, `always` answer `not_held` until held letters exist.
- `watch` is served now (the CLI's `wait` and `wait --follow` need it); its events are `letter`, `pal` and `approval`, each with `seq` and `waits: true` when something now waits.
- A side announces a changed address (a new port after a restart with `listen.port: 0`, a new `publicUrl`) to its approved pals with a `pal` `updated` event at start.
- Not built yet from §8.5: the receiving rate limits and fold lines (increment 4). The pair limits are: 20 waiting requests (`429`), a wrong code answered after 1 s.
- From the review of increments 1 and 2:
  - A request's own message (the compositor's `…:req:<request>` on a route that cannot edit, a question's `…:question:<request>`) is never a candidate: a turn that ends with no final text after an approval sends nothing (it used to send `Approval needed: …` as the reply).
  - A refused placing (`redispatch` answers not ok, or throws) leaves the letter `received` and is tried again with the push backoff until it is placed; the ingress remembers the envelope, so emitting it again in the same process would only be its duplicate. A letter a deployment's own rule took is recorded where `aio explain` says it went (needs `kernel:explain`): a `dispatch` rule's session (answering, its turn's reply chosen as usual), a `context` / `digest` rule's session (context), or the host's queue (`placed`, state left `delivered`, no reply chosen). Nothing took it: left `received`, emitted again at the next start.
  - `agentSenders` gives a principal only to a `declared` id in the channel's namespace (`<channel>:<id>`): a bridge declaring the owner's id gets none (ID-7).
  - A letter id is unique per pal only: `decide` and `history` refuse an id two pals hold (`ambiguous`) unless given `pal` (`--pal`); the CLI's hints name the pal.
  - A reply `answer` mode could not queue (the pal's outbox full) keeps its text as the draft of a `failed` letter: `waiting` lists it (`failed: true`), `decide send` and `discard` take it.
  - With `console.liveChannels`, a changed mailbox entry starts a new adapter for the same state directory; the module moves to it (stops the old mailbox, starts one on the new adapter with the new settings), so letters are placed and sends recorded again without a restart.

### 18.3 Increment 4a: the agents' tools, for turns the owner started

Built 2026-12-12, so that one person's agents can write to another's
without the owner typing `aio mail send`: the first half of increment 4.

| What | Where |
|---|---|
| `mailbox_pals`, `mailbox_thread` (read only) and `mailbox_send` | `channel/mailbox/src/feature.ts` `MAILBOX_TOOLS`, `tools`; `channel/mailbox/src/mailbox.ts` `toolPals`, `toolThread`, `toolSend` |
| Scope by who started the turn (MB-7): every input the owner's sees every pal and writes; a letter's turn sees its own pal and writes nothing new; any other turn sees nobody | `mailbox.ts` `isOwnerTurn`, `toolScope` |
| Each copy through the outbound check (DL-6): `deny` answers `denied`, a host's hold is settled with `kernel.hold` and answers `held`; nothing queued for either | `toolSend` |
| Once per call: the letter id is derived from the call's `operationId` (`letterIdOf("tool:<operationId>")`), so a retried call answers the letter it wrote | `toolSend` |
| The writing session is kept on the out row (`session`), for the reply routing of 4b | `toolSend` |

Tests: `channel/mailbox/test/mailbox-tools.test.ts` (fake kernel), `packages/daemon/test/mailbox.e2e.test.ts`
"an owner turn's agent lists its pals and writes with mailbox_send…" (two gateways, the tools called over
the MCP endpoint). Invariant MB-7.

Differences from §7.4 and §9.5:

- **Not on by default yet.** `defaultOn` would give every agent whose `tools` is unset an MCP endpoint, which
  decision 13 keeps off by default, and changes what every deployment's harnesses see. Until the owner turns it
  on (one flag in `MAILBOX_TOOLS` and the tests that list what an agent with no `tools` gets), an agent's
  `tools` names them. The tools are offered only once the mailbox is on (`offeredTools`), so an agent with
  `tools: true` sees no change on a daemon that never invited or joined.
- **A letter's turn that wants to write a new letter is refused**, with a message telling the agent to tell its
  owner; the Send / Discard card of §8.2 rule 2 comes with the cards (increment 3) and 4b.
- `mailbox_join` is not built: joining stays the owner's (`aio mail join <link>`).
- Still to come in 4b: a reply to a tool-written letter wakes the writing session (`replies: "turn"`, §7.5),
  rule 2 cards, the receiving rate limits and fold lines (§8.5), the default-on switch.

