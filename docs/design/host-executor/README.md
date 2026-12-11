# Session host and executor apart (phase 2)

> Status: design, reviewed (three candidate designs, two judges), then revised after three reviews
> (security, failure recovery, implementability; see "Review notes" at the end), then revised to the
> owner's direction of 2026-12-04 (function and ease of use before security: invite link, one approve
> tap, a plain machine token; the key handshake moved to "Optional later hardening", §4.10), then
> corrected after a review of that revision (see the second entry of "Review notes").
> Implemented: the first increment (§12.3 (1)), 2026-12-04: `packages/protocol/src/exec-wire.ts`,
> `harness/remote` (the host side: kind `remote`, feature module `executors`), `packages/executor`
> (`aio-exec`), the lane seams, proven by `packages/executor/test/two-process.e2e.test.ts`. Then,
> 2026-12-05, part of items (2) and (3) of §12.3: the away gate, the host queue across a host
> restart and host-restart adoption (HX-9); the approve/reject card, the console buttons and
> revocation (HX-10); proven by `packages/executor/test/host-restart.e2e.test.ts` (as built: the
> end of §12.3). Not yet: the rest of (2) and (3), and (4)-(7). The design text below was written
> against the code at the start of phase 2; every `file:line` was read then. Invariants:
> **HX-1..HX-10** in `docs/INVARIANTS.md` (EX is taken: explain).

## 0. Requirements and where they are met

| # | Requirement (owner's brief) | Section |
|---|---|---|
| R1 | Verify how far gateway and runtimed are already separated | §1 |
| R2 | Session host owns the session: queue, log, approvals; hands input to an executor | §2, §6, §9 |
| R3 | One host per session | §2.3, §4.4 (`hostEpoch`), §9.2 |
| R4 | Input stored and queued by the host before it is acknowledged | §2.3, §9.3 |
| R5 | An offline executor's input waits in the host's queue (also across a host restart) | §9.3, §9.4, §7.4 |
| R6 | Host on an always-on machine, or one shared service isolated per tenant (the display hub's tenant ids) | §2.1, §11.2 |
| R7 | Executor drives one harness on one machine, emits session events, stateless apart from a buffer | §2, §6.6 |
| R8 | Executor dials out by default; a direct inbound connection is allowed (direction 2026-12-04) | §3, §4.3 |
| R9 | Enrollment by invite link and one approve tap; a per-machine token on every connection (direction 2026-12-04; per-machine keys are optional later hardening) | §4 |
| R10 | Resume after a drop | §6, §7 |
| R11 | Local buffering and replay on the executor | §6.5, §6.6, §7.2 |
| R12 | Turns of unknown outcome are never rerun automatically | §8 |
| R13 | A session names the machine its executor is on | §9.1, §9.2 |
| R14 | Subscription sign-ins never leave their machine; the host never reads or carries harness credentials and never calls a provider | §2.3, §4.8, §10 |
| R15 | agents-io never schedules (a scheduler does) and keeps no memory (a memory system does) | §2.3 |
| R16 | Room for phase 3 observe-only, phase 4 tenants, phase 5 single-binary executor; wire language-neutral, executor small | §11 |
| R17 | Implement and prove with two processes on one machine, and across two machines if reachable | §12, §13 |
| R18 | Function and ease of use before security; security reduces neither; no user-facing step added for security; internal-network-only use is acceptable (direction 2026-12-04) | §3, §4, §14 |

Decisions in one screen:

1. **The cut is `HarnessAdapter` / `HarnessSession`** (`packages/protocol/src/harness.ts:125`, `:305`). The host gets one harness kind, `remote`, whose adapter is a proxy. The executor runs the existing claude-code and codex adapters unchanged, behind the dispatch code of `serveHarness` (`harness/jsonl-bridge/src/serve.ts:196`), moved into a transport-neutral module.
2. **Transport:** WebSocket, dialed by the executor by default (the host may dial a reachable executor instead); plain `ws://` on an internal network, `wss://` when the host has TLS; JSON text frames; command bodies are their own schemas in `exec-wire.ts` that reuse the leaf schemas (`InputRecord`, `RunSpec`, `Decision`), not the bridge frames.
3. **Enrollment and authentication:** the host prints an invite link (`aio executor invite box-a`), the machine joins with it (`aio-exec join <link>`), the owner approves with one tap (CLI, console or a display plugin), and the executor receives a long-lived machine token that it sends on every connection; the host stores only its hash. Revoke deletes the token. Trade-offs are listed one line each (§4.9); per-machine keys are optional later hardening (§4.10).
4. **The executor's config defines what runs on its machine.** The host names a harness instance and a working directory; the executor builds the harness open arguments from its own config (instances, allowed roots, env) plus a closed list of host fields, so host paths and host env never reach another machine (§4.7).
5. **At most once:** the executor fsyncs an intent record before it calls the harness; deterministic command ids (`cid`) plus a per-binding command number `n` make every retry answer the first result or `unknown`, never run again.
6. **A dropped link is not a dead session.** The proxy's event stream stays open; the lane learns `away`, keeps new input queued, and resumes when the machine is back.
7. **The lane never waits on the network.** `startTurn` resolves when the dispatch row is committed, in the same SQLite transaction as the lane's `turn.started`. Every refused or failed dispatch ends that turn with `turn.completed failed` (§5.3.1).
8. **Exactly-once event application** comes from the executor's event cursor (`<jid>:<bid>:<x>`) written into the log row of the event it produced (`HarnessEvent.src`), with each event's log writes in one transaction and acks sent only after a durability barrier.
9. **The proxy, not the lane, filters executor events:** it rewrites provenance, fences settled turns, and drops what the host already wrote (§6.7).

---

## 1. What is already separated today, and what is not

Verified at `fc50a65`.

| Aspect | State | Evidence |
|---|---|---|
| Processes | **Not separated.** One daemon runs channels, lanes, the log and the harness adapters in-process; built-in kinds are modules of the daemon. | `packages/daemon/src/bundle.ts:38` |
| `aio-runtimed`, `aio-hold` | Designed, never built. | `docs/RECOMMENDATION.md:22`; `docs/design/claude-persistence.md:3` ("未实现", not implemented) |
| Interface seam | **Clean.** The lane reaches a harness only through `HarnessAdapter.open` and the `HarnessSession` methods. | open `packages/session/src/lane.ts:1485-1514`; `startTurn` `:1591`; steer `:1188`; event loop `:1614-1621` |
| Generation fence | One counter per lane binding, continued from the snapshot. | `lane.ts:1501`, `:1617`, `:388` |
| Out-of-process wire | JSONL over **stdio**, host spawns the program; frames map 1:1 to the interface; generation fence; "adopted events before the open answer" rule. No sequence numbers, acks, reconnect or idempotency. | frames `packages/protocol/src/wire.ts:263-264`; spawn `harness/jsonl-bridge/src/host.ts:294`; fence `host.ts:427`, `:438`; rule `wire.ts:140-141`, `serve.ts:228` |
| Link loss | Ends every session of the program; the served side disposes them on EOF unless detached. | `host.ts:362-377`; `serve.ts:123-135` |
| Disconnect semantics in the lane | Stream end = harness dead: a running turn becomes `ambiguous harness_closed` at once. | `lane.ts:1641-1648` |
| Surviving a host restart | Only through `detach` + `adopts` (Codex on a unix socket). At start, leftover queued inputs are rejected, then adopting harnesses are reopened. | `harness.ts:165`, `:180`; `packages/kernel/src/gateway.ts:1216`, `:1220`, `:4196-4202`, `:4214-4232`; stop `:5253` |
| Queued inputs at restart | Rejected `host_restarted` (RS-6, `docs/INVARIANTS.md:904`). The comment says their records are not in the log; they are: `input.admitted` carries the `InputRecord`, and replay already reads it. | `lane.ts:2126-2137` vs `lane.ts:1115`, `:1441` |
| Network harness precedent | Persona: reconnect with `after_seq`, `adopts`, `sessionEnv` refused, machine-qualified native ids. | `harness/persona/src/session.ts:716`; `harness/persona/src/harness.ts:56`, `:60`, `:142` |
| Things that assume one machine | cwd fallback `process.cwd()`; cwd realpath on the host; host MCP loopback only; blob `stat` returns a host path; takeover on `127.0.0.1`. | `lane.ts:1506`; `packages/kernel/src/launch.ts:76`; `packages/host-mcp/src/http.ts:21`, `:62`; `harness.ts:52-54`; §10 |

Conclusion: the interface is ready; the transport, identity, durability (sequence, ack, journal) and the "away, not dead" semantics are missing. They live behind the adapter interface plus small, generic protocol and lane seams (§12.2). The kernel learns nothing about executors.

---

## 2. Roles, process layout, state ownership

### 2.1 Layout

```text
 host machine (always-on; phase 4: shared service, per tenant)        machine M (dials out by default)
┌───────────────────────── aio daemon = SESSION HOST ─────────────────┐  ┌──────── aio-exec = EXECUTOR ────────┐
│ channels → router → Lane (queue, approvals, policy) → session log   │  │ dialer (or listener), link state     │
│                       │ HarnessAdapter                              │  │ journal: intents, results, events    │
│                       ▼                                             │  │ config: instances, roots, env        │
│  RemoteHarness / RemoteSession (kind "remote")                      │  │ dispatcher (serveHarness core)       │
│      │ outbox, cursors (module_executors_* in the log database)     │  │   ├─ claude-code adapter → claude CLI│
│      ▼                                                              │  │   └─ codex adapter → codex           │
│  feature module "executors": listener, invites, machines, audit ◄───┼──┤ WebSocket (ws/wss), token header     │
│  host MCP (127.0.0.1)   blob store                                  │  │ MCP relay (127.0.0.1), blob cache    │
└─────────────────────────────────────────────────────────────────────┘  │ machine token (0600), sign-ins: local│
                                                                         └──────────────────────────────────────┘
```

- **Session host** = the existing daemon plus one package, `harness/remote` (`@agents-io/harness-remote`), which exports the harness kind `remote` and a feature module `executors`. Feature modules are set up before harness kinds load (`gateway.ts:1196` then `:1202`) and started after adoption (`:1220` then `:1230`). This is safe because the proxy's `open` never waits on the network (§7.3).
- **Executor** = `aio-exec` (package `packages/executor`). It depends on `@agents-io/protocol`, the harness adapter packages and the extracted dispatcher, never on kernel or session. One executor process per machine and user account; it serves one host in phase 2, with state laid out per `hostId` so it can serve several later.
- The host's own machine can also run an executor (a second process with its own state dir and token). That is the one-machine proof.
- `use: "claude-code"` and the other in-process kinds keep working unchanged. Remote placement is opt-in per harness instance.

### 2.2 Identifiers

| Id | Minted by | Scope | Purpose |
|---|---|---|---|
| `machineId` | host, at invite: `m_` + 20 base32 characters (100 random bits) | (tenant, host) | names the machine to one host; kept across a re-join (§4.6); the first part of its token (§4.2). Two hosts or tenants see unrelated ids and tokens |
| `name` | owner, at invite (never from the executor) | host, unique per tenant | config key, e.g. `box-a` |
| `hostId` | host, once per host (tenant): `h_` + 16 random base32 characters, persisted | tenant | which host (tenant) a link and a binding belong to; in the join answer and in `welcome`; names the executor's per-host state directory |
| `jid` | executor, when its journal is created: `j_` + 26 base32 characters (130 random bits) | executor | detects a wiped or reinstalled executor state |
| `instanceId` | executor, per process start: `i_` + 26 base32 characters | process | detects two processes on one token |
| `hostEpoch` | host, +1 per daemon start, persisted | host | fences a stale host process (§4.4) |
| `linkEpoch` | host, +1 per authenticated link per machine | link | only the newest link of a machine is live |
| `bid` | host, at the first open of a (session, instance) on a machine: `b_` + 128 random bits | binding lineage | stable across lane generations and host restarts; opaque (session keys do not reach the executor); bound on the host to one (tenant, `machineId`) (HX-auth, §5.1) |
| `gen` | lane (`lane.ts:1501`) | host binding | the existing fence |
| `esid` | executor, per harness open: `e_` + 26 base32 characters | compute binding | a rebuild (new harness process) gets a new `esid`, announced as a class-A `session.bound` event (§6.3) |
| `x` | executor, per `bid` within one `jid`, from 1, gapless over durable events | event | executor sequence; acked cumulatively |
| `n` | host, per `bid`, +1 when an outbox row is inserted | command | command order and compaction floor (§5.3); no clocks |
| `cid` | host, deterministic (§5.3) | command | idempotency key |
| `syncN` | host, per machine, +1 at every SYNC, persisted | executor journal | detects a rolled-back executor journal (§7.1) |
| `turnId` | lane (unchanged) | turn | never reused; a person's rerun is a new turn |

Encodings: base32 is RFC 4648, lowercase, no padding (`hostId`, `machineId`, `jid`, `instanceId`, `esid`, `bid`, invite code); binary in JSON and the token's secret are base64url without padding. The host checks every id against its pattern (`exec-wire.ts`; `jid`, `instanceId`, `esid`: `^[jie]_[a-z2-7]{26}$`): an executor that mints them otherwise is refused at `hello` (4400).

### 2.3 State ownership

| State | Host | Executor |
|---|---|---|
| Session log, `seq` (only the host assigns it, LN-1 `INVARIANTS.md:628`), snapshots, topics | owner | never |
| Input queue, admission before the channel acknowledges (IN-7 `:145`) | owner | never holds queued input; gets inputs only inside `startTurn` / `steer` / `inject` |
| Approvals: decision, policy, timeouts (RQ-1 `:738`) | owner | relays `request.opened`; applies the host's `respond` (§4.7) |
| Session → machine pin, machines, outbox, cursors, audit | `module_executors_*` tables in the log database | none |
| Native session, transcript, harness child, sign-ins (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`) | never | yes |
| Harness instance definitions (binary, config dir, env values) | names only, from inventory | executor config |
| Unacked durable events, intents, recent command results | none | journal (disk, bounded) |
| Blobs | store and grants | content-addressed cache |
| Host MCP endpoint and its tokens | owner, loopback | a loopback relay with tokens it mints itself |

- **One host per session.** A `bid` is created by one host and stored on both sides; the executor accepts commands for a `bid` only on a link to that host (`hostId`), and only from the newest `hostEpoch` (§4.4).
- **No scheduling.** agents-io never picks a machine: it comes from config or from the caller (`session.create {machine}`), as `docs/POSITIONING.md:23` assigns execution nodes and leases to the host's owner. No failover to another machine.
- **No memory.** Nothing is kept beyond the session log and the native transcript.
- **No provider calls, no credentials.** The host never reads, asks for or transports harness credentials; titles and other ephemeral turns run on the executor through the same proxy (§10).
- **"Stateless apart from a buffer."** The executor's journal holds only (a) events not yet acked, (b) what at-most-once needs: intents and command results the host has not acknowledged (`rack`, §5.3), and (c) per `bid` the binding record with its native id, so a rebuild can resume. With everything acked and nothing running, the journal can be deleted; the effect is a new `jid`. Deleting the token too means a re-join (§4.6).

---

## 3. Transport and connection lifecycle

- **Transport.** WebSocket at the path `/executor`, subprotocol `aio-exec.1`, UTF-8 JSON text frames, one object per frame, `perMessageDeflate: false`. The executor proves who it is on every connection with its machine token in the upgrade request, `Authorization: Bearer <token>` (§4.2). Redirects are not followed.
- **Plain or TLS.** Plain `ws://` is the default on an internal network; `wss://` when the host's listener has a certificate (`executors.tls`) or sits behind a reverse proxy that terminates TLS. Trade-off: on plain `ws://`, whoever can read the network can read session content and copy the token.
- **Direction.** By default the executor dials the host, so its machine needs no open port and may sit behind NAT. A machine the host can reach may instead listen and let the host dial it (§4.3); after the upgrade both directions speak the same frames. A machine uses one direction at a time (§4.3), so the two never supersede each other.
- **Listener.** A listener of the `executors` module, not the console's (the console is a `noServer` WebSocket behind plain HTTP, `packages/console/src/console.ts:205`). It serves the link and the join endpoint (§4.1). Bind address and port are host config, by default on the internal network (Q4, §14):

  ```jsonc
  "executors": {
    "listen": { "host": "0.0.0.0", "port": 7443 },
    "publicUrl": "http://host.example:7443",                             // put into invite links; default http://<hostname>:<port>
    "tls": { "certFile": "/path/cert.pem", "keyFile": "/path/key.pem" }   // optional; then links are https:// and the link is wss://
  }
  ```

- **Keepalive.** WebSocket ping every 15 s from both sides, plus app-level `ping`/`pong` frames every 30 s for proxies that swallow control frames. A side that has received nothing for 45 s closes the link. TCP keepalive on.
- **Reconnect.** Backoff from 0.5 s doubling to 60 s, ±20 % jitter, reset after 60 s connected. A refused token (HTTP 401) or a revoked machine (HTTP 403, close 4403) slows retries to every 5 minutes and logs one line ("the host refused this machine's token: join again with a new invite link"); after a revoke the executor also interrupts and closes that host's bindings, since the host no longer takes their results.
- **Before authentication.** The token is checked at the upgrade, before any frame: a lookup by the `machineId` the token carries, then a constant-time comparison of the token's SHA-256 with the stored hash (§4.2). Unknown or wrong token: HTTP 401; revoked machine: HTTP 403; nothing else is revealed. The upgrade has 10 s; at most 4 unauthenticated upgrades per client address at a time, and repeated failures from one address back off. Logs carry machine ids, never tokens.
- **After authentication.** `maxPayload` 2 MiB (a 1 MiB blob chunk in base64 plus envelope; `BLOB_FRAME_MAX_BYTES`, `wire.ts:251`). Bounded decoding and no unbounded write buffers (PR-2, `INVARIANTS.md:1029`): a peer that stops reading for 30 s is closed, which means resume, not loss. An executor that sends more than `window` unacked durable events or bytes, or more than 4 concurrent uploads is closed with 4429; `eph` frames past the host's per-link rate (`EXEC_EPH_LIMITS.hostPerSecond`, 200/s) are dropped, the link kept. These limits keep the host working; they are not access control.
- **One live link per machine.** A newly authenticated link supersedes the older one (close code 4409, `linkEpoch` +1). Two different `instanceId`s (from `hello`) superseding each other more than 3 times in 60 s: the host closes the newer one with 4409 reason `duplicate_token`, shows it on the machine's status and writes an audit row (a copied state directory, most likely). The executor also holds an exclusive lock file in its state directory, so two processes cannot share one journal.

Close codes: 4400 protocol error, 4403 revoked, 4409 superseded (reason `duplicate_token` as above), 4429 rate limited. Upgrade refusals: 401 unknown or wrong token, 403 revoked, 429 too many attempts.

---

## 4. Enrollment and authentication

The owner's direction (2026-12-04): function and ease of use come first, an internal network is acceptable, and no step is added for a person in the name of security. So there is one mechanism, chosen for the least setup: an **invite link**, **one approve tap**, then a plain long-lived **machine token** on every connection. Nobody copies a key, types a code or compares fingerprints.

### 4.1 Invite and approve

1. **Invite (host).** `aio executor invite box-a [--tenant T]` names the machine and prints a link, valid 7 days:

   ```text
   http://host.example:7443/executor/join/aioi_7k2mq…        (https:// when the host has TLS)
   ```

   The link carries the host's address (`publicUrl`) and a one-time invite code (`aioi_` + 128 random bits, base32). The host stores only the code's SHA-256, with the name. The console and display plugins can offer the same link (as text or a QR code).
2. **Join (executor).** `aio-exec join <link>` posts `{joinNonce, hostname, os, exec:{version}, harnesses:[names]}` to the link. `joinNonce` is 128 random bits (22 base64url characters, `^[A-Za-z0-9_-]{22}$`) the executor keeps at `<state>/joins/<sha256(code)>` until it has its token (keyed by the code because `hostId` is not known before the first answer); running `join` again with the same link reuses it, so a re-run continues the same join. The host binds the invite to the first `joinNonce` it sees, records the machine `pending` with the hostname and the peer address, and answers `202 {machineId, hostId, state:"pending", name}`. The executor long-polls the same request (50 s per poll, under a reverse proxy's usual 60 s idle timeout) until it is approved. Join is one outbound HTTP request from the executor to the host, also for a machine that later uses the direct inbound connection (§4.3).
3. **Approve (owner, one tap).** The pending machine shows with its name, hostname and address in `aio executor list`, in the console, and as a card with **Approve** and **Reject** buttons on the owner's route. `aio executor approve box-a` / `reject box-a`, the console buttons and the card's buttons call the same host commands. Approvals and rejections are audited with who answered.
   - **The card.** The `executors` module sends `ctx.send(ctx.ownerRoute(), RenderedMessage{text, actions:[{id:"executors:approve:<machineId>", label:"Approve", style:"primary"}, {id:"executors:reject:<machineId>", label:"Reject", style:"danger"}]}, {operationId:"executors:pending:<machineId>", sessionKey: <the owner's session key>})` (`packages/protocol/src/module.ts:1040`, `:1062-1064`), so it is sent once per pending machine, and registers `ModuleHooks.onAction{prefix:"executors:"}` (`module.ts:320`), the same pattern as the stranger cards (`aio:stranger:`). The handler acts only when the click's `origin` is one of `ctx.owner().principals`. Every channel or display plugin that renders `actions` shows the buttons with no plugin work. With no owner route, the CLI and console remain.
   - **Reject** clears the pending join (nonce, hostname, address) and the invite goes back to unused, so the same link works for the right machine; the rejected executor's polls get `403 rejected`.
4. **Token.** The executor's next poll gets `200 {machineId, hostId, wsUrl, token, dialToken}`. The host mints the tokens at that moment and keeps only the machine token's hash; if the answer is lost, the next poll with the same `joinNonce` gets fresh tokens that replace the previous ones. The executor writes the token first (§4.2) and the dial token's SHA-256 to `<state>/hosts/<hostId>/dial.sha256`, then deletes the `joinNonce` file: a token on disk wins, and an executor that has one never polls again (`join` with the same link prints "already joined box-a" and runs). Then it writes its starter config (§4.7) and starts serving (`aio-exec join` goes on as `aio-exec run` unless `--no-run`; `aio-exec install-service` writes the launchd or systemd unit). The invite is used up at the first connection authenticated with the delivered token.

**Join answers:** `202` pending; `200` the tokens; `404 unknown_code`; `409 code_used` (another `joinNonce` holds the invite, or it is used up); `410 expired`; `403 rejected`; `400` a body that is not a join request. A refusal's body is `{"error":{"code","message"}}`. The executor asks again after a `5xx`. The dial token is `aiod_` + 43 base64url characters (256 random bits); the executor keeps only its SHA-256.

**Upgrade answers** (`GET /executor` with `Authorization: Bearer <token>` and subprotocol `aio-exec.1`): `401` wrong or unknown token, `403` revoked, `429` too many failures from one address (10 a minute) or more than 4 upgrades at once, `400` no subprotocol, `404` another path, `503` the host serves no executors (`epoch_conflict`, §4.4); a link closed for that reason gets close code 1013.

Approve and `aio executor list` find the waiting join among all of a machine's open invites, so a machine that used the first of two links is still the one approved. A rejected `join` drops its nonce: running it again is a new join the owner can approve.

**Expiry.** An invite, used or pending, expires 7 days after it was made: polls get `410 expired` and approval is refused ("the invite expired; run `aio executor invite box-a` again"). Inviting the same name again reuses the name and its `machineId`.

`aio executor invite box-a --approved` skips step 3 for a machine the owner sets up directly (the one-machine proof, scripted installs): the first join gets its token at once. Trade-off: whoever uses such a link first gets the machine.

Trade-off: a leaked link lets someone join first and wait as pending; the card shows hostname and address, so the owner taps Reject and the right machine uses the same link.

### 4.2 The machine token

- **Format.** `aiom_<machineId>_<secret>`, the secret 256 random bits in base64url (43 characters). Both parts may contain `_`, so the token is parsed by fixed lengths: `^aiom_(m_[a-z2-7]{20})_([A-Za-z0-9_-]{43})$`. The `machineId` part lets the host find the row; the whole token is compared as SHA-256 in constant time. Long-lived: no expiry and no rotation in phase 2; a re-join (§4.6) replaces it.
- **Executor.** `<state>/hosts/<hostId>/token` (state dir `~/.local/state/aio-exec`, or `$XDG_STATE_HOME/aio-exec`), mode 0600 in a 0700 directory, written by exclusive create then rename: the rules of `packages/kernel/src/token.ts:22`, `:48-57`, `:73`, moved to a small shared module (`keyfile.ts`) so the executor does not import the kernel. `aio-exec status` never prints it.
- **Host.** Only the hash, in `module_executors_tokens` (§9.2). A copied database or backup lets nobody connect.
- **On the wire.** Only in the upgrade's `Authorization` header; never in a URL, a frame or a log line.

Trade-off: the token is a bearer secret: whoever copies it can connect as the machine until it is revoked. Agents running as the same OS user on that machine can read the file (Q5, §14: accepted).

### 4.3 Direct inbound connection (alternative)

For a machine the host can reach, the host may dial instead: on the host `machines.box-a.dial: "ws://box-a.example:7444/executor"` (§9.1), on the machine `aio-exec run --listen 0.0.0.0:7444`. The `dialToken` from step 4 of §4.1 is for this: the host keeps it (it has to present it), the executor keeps only its hash, and the host sends it as `Authorization: Bearer <dialToken>` when it dials. After the upgrade the link is the same as a dialled-out one: `welcome` from the host first, then `hello`; the link's machine is the dialled machine (`machines.<m>.dial`). One direction at a time, so the links never flap:
- `aio-exec run --listen` never dials out, even with a host `url` in its config.
- The host's dialer dials a machine only while that machine is not `LIVE`.
- A side whose link was superseded (4409) does not reconnect while the machine's other link is live.

Join (§4.1) still needs one outbound HTTP request from the executor to the host. Trade-off: the host trusts the address it dials.

### 4.4 Connect (every link)

```text
E dials ws://host.example:7443/executor     Authorization: Bearer aiom_m_…_…     Sec-WebSocket-Protocol: aio-exec.1
H   checks the token at the upgrade (§3); 401 / 403 / 429 refuse without a frame
H→E welcome   (hostId, hostEpoch, linkEpoch, limits, features)
E→H hello     (§5.2)
```

```json
{"t":"welcome","v":1,"hostId":"h_…","hostEpoch":42,"linkEpoch":7,
 "limits":{"maxFrame":2097152,"window":{"events":512,"bytes":8388608}},"features":["blobs","mcp","fs"]}
```

The executor checks that `hostId` is the host it joined (this catches a wrong address in its config) and sends nothing before `welcome`.

**`hostEpoch` fence.** Every session command carries `he` (§5.1). The executor remembers the highest `hostEpoch` it has seen per host and refuses lower ones with `stale_host_epoch`, so a host process that has not died yet cannot drive bindings a newer process took over. The host writes its incremented `hostEpoch` with a durable commit (§6.3 barrier) before it sends any `welcome`. If the executor has seen a higher value, it answers `welcome` with `bye{reason:"stale_host_epoch", seen:<n>}`. The host then re-reads its persisted `hostEpoch` and raises only by compare-and-set:
- The stored value still equals this process's own epoch: no newer process started on this database, so the host was restored from a backup. It raises `hostEpoch` above `seen` (in one transaction that checks the stored value is unchanged), commits it with the barrier and reconnects at once, with nobody involved; the rest of the recovery is §7.1 step 1b.
- The stored value is higher than its own: a newer process owns the database. This process stops serving executors (closes its links and listener, shows `epoch_conflict`) and never raises.

Backstop: a host that raised three times in 60 s stops serving executors and shows `epoch_conflict` on the machine's status.

### 4.5 Revocation

- `aio executor revoke box-a` (or the console) deletes the machine's tokens and sets `revoked_at`; in the same call it closes the machine's live link with 4403 and refuses every outbound command for it. The next upgrade gets 403.
- Effects on the host: running turns settle `ambiguous executor_revoked` (§8); queued inputs of sessions pinned to the machine are rejected `machine_revoked` with their reply route (IN-1, `INVARIANTS.md:83`).
- On the executor: after 4403 or 403 it interrupts and closes that host's bindings (§3). `aio-exec forget-host h_…` deletes the tokens, the bindings and the journal of that host.
- To bring the machine back: a re-join (§4.6).

### 4.6 Re-join

`aio executor invite box-a` for a name that already exists makes a re-join link. On approval the machine keeps its `machineId`, its pinned sessions and its cursors; the new tokens replace the old ones, and any live link that authenticated with the replaced token is closed with 4403, so an old executor still running drops its bindings (§3). It serves after a revoke, after the executor's state was wiped (token lost), and for a reinstall. If the journal is new (new `jid`), turns that were in flight settle `ambiguous executor_reset` as usual (§7.1).

**A reinstall on other hardware** keeps the `machineId`, so the host's native ids `<machineId>/<native>` may name transcripts that are not there. A resume of a native session the harness does not have is not an error a person has to handle: where the executor can check up front (Claude Code: the transcript under the instance's config dir; Codex: the thread lookup), `open` answers `resume_missing` before any intent and the proxy opens again without `resume`; where it cannot, the first turn ends `failed{code:"resume_missing", retryable:true}` (inputs requeued once) and the next `open` is fresh. Either way the proxy writes one `notice{code:"continuity", message:"box-a has no transcript of this session; a new native session was started"}`.

### 4.7 Executor config: what runs on the machine

The host names things; the executor's config defines them. The host never sends a binary, a path outside the working directory, settings, env values or sign-ins.

```jsonc
// ~/.config/aio-exec/config.json  (or $XDG_CONFIG_HOME/aio-exec/config.json)
{
  "hosts": { "h_…": { "url": "ws://host.example:7443/executor" } },
  "harnesses": {
    "claude": { "use": "claude-code", "configDir": "~/.claude",
                "profiles": { "default": { "…": "native ClaudeProfile" }, "bypass": { "…": "…" } } },
    "codex":  { "use": "codex" }
  },
  "cwdRoots": ["/"], "defaultCwd": "~",
  "env": { "GH_TOKEN": "env:GH_TOKEN" },            // resolved here, never sent
  "journal": { "maxBytes": 268435456, "reserveBytes": 33554432 },
  "limits": { "maxBindings": 32, "maxConcurrentHarnesses": 4 },
  "blobCacheMax": 1073741824, "mcpRelay": true
}
```

`aio-exec join` writes this starter config: the host from the link, every harness it finds installed (`claude`, `codex` on `PATH`) with its default config dir and profiles, `/` as the root and the home directory as the default cwd, so a fresh machine works without editing, for projects under `/opt`, `/srv` or `/Volumes` too. The owner may narrow `cwdRoots` or add instances by editing the file; neither is required.

**Open arguments are built from the config, not forwarded.** The bridge's dispatcher hands every field of an `open` frame to the adapter (`harness/jsonl-bridge/src/serve.ts:216`, `:224`), and the Claude Code adapter layers per-open `options.env` over its config env (`harness/claude-code/src/adapter.ts:171`, `:245`), lets per-open `options.profiles` win over configured ones (`:202-204`) and spreads `options.sdk` (MCP servers `:248`, hooks `:288`, the rest `:330-360`). Host values there would carry host paths and host env to another machine. So the executor builds `HarnessOpenArgs` from its config (binary, config dir, env, profiles, MCP = its own relay) plus exactly these host fields: `run.model`, `run.effort`, `run.mode`, `run.profile` (a *name*, resolved as in the table below), `instructions`, `disallowedTools`, `isolatedPosture`, `cwd`, `resume`, and per adapter kind a closed `options` allowlist written in `exec-wire.ts` (phase 2: empty for both kinds). A body that carries any other field (`env`, `mcp.url`, `mcp.token`, `options.env`, `options.profiles`, `options.sdk`, `options.mcp*`, `options.bypassModels`) is refused `field_refused` naming the field, so a host-side mistake shows up instead of being half applied.

| The host may | The executor does |
|---|---|
| Name a harness by its executor-local name | Looks it up in `harnesses`; binary, config dir, settings, plugins, MCP servers and hooks come from there. Unknown: `harness_unknown`. |
| Send a cwd | Expands `~`, normalizes, then checks it (and its `realpath`) against `cwdRoots`: outside them `cwd_refused`, missing or unreadable `cwd_missing`, each with a message that gives the reason and the path as sent. Absent: `defaultCwd`. |
| Send profile, model, effort, mode, instructions, `disallowedTools`, `isolatedPosture` | The profile name is looked up in the instance's `profiles`; a name not listed there falls back to the adapter's own default for that name, exactly as in-process (`options.profiles?.[name] ?? defaultProfile(name)`, `harness/claude-code/src/adapter.ts:204`, `session.ts:566`, `:1768`: `bypass` → `bypassPermissions`, anything else → `default`), so a fresh machine runs every profile a host agent uses. `profile_refused` only when the adapter itself refuses the name. Resolved on `open` and on every `startTurn`/`steer` `run`, since Claude Code switches profile per turn. |
| Resume a native session | Any native id of that harness on this machine, including sessions started in a terminal there. Native ids are machine-qualified on the host (§9.2), so a resume never reaches another machine's transcript. |
| Answer a request (`respond`) | Applies the decision as given, as if a person at the machine had answered it (§4.9). |
| Open bindings | At most `maxBindings` per host and `maxConcurrentHarnesses` live harness processes; beyond that `limit_reached` (retryable). |
| Send env | Not sent in phase 2, a phase limit (`sessionEnv: {refused}` on the proxy, as Persona at `harness/persona/src/harness.ts:56`; `field_refused` on the executor). Env values live in the executor config, where `env:NAME` resolves against the machine's own environment (§9.1 says why). |
| Fetch blobs, upload files | Refs granted to the binding; uploads through the agent's own `send_file` (§10). |

The command set is closed (§5): there is no exec, file read or shell frame.

**Audit, both sides, never content or tokens.** Host: `KernelContext.appendNative('executors:<machineId>', …)` (`packages/protocol/src/module.ts:749-753`) for `invited`, `joined` (hostname, address), `approved` (by whom), `connected` (address, `linkEpoch`, `instanceId`), `token_refused`, `superseded`, `revoked`, `bid_mismatch` (§5.1), and every command sent (`cid`, `op`, `bid`). Executor: `<state>/audit.jsonl` (0600) with every command accepted or refused, with the reason.

### 4.8 Credentials

Links and frames carry no harness credentials. Claude Code and Codex sign-ins stay in their config directories on the executor and are used only by the native CLI there, in its native environment. `"env:NAME"` values of remote instances resolve on the executor. The inventory lists names, kinds, versions, caps and declarations, never paths. The machine token authenticates the executor to the host and nothing else; it is not a harness credential.

### 4.9 Trade-offs, one line each

- Plain `ws://`: someone who can read the network can read session content and copy a token; use `wss://` where the network is shared.
- Bearer token: a copied token connects as the machine until revoked; the host stores only hashes.
- The executor trusts the host at the address in its config; without TLS, someone who takes over that address can drive the machine within its config.
- A leaked invite link can take the pending slot first; the owner sees hostname and address before approving.
- Same-user agents can read the token file and the executor config.
- Approval answers from the host apply as given, including `allow_session` rules and `native` payloads.
- Direct inbound mode: the host trusts the address it dials.
- Starter `cwdRoots: ["/"]`: the host can open a harness in any directory the executor's user can read.
- Re-join keeps the `machineId`: whoever the owner approves with a re-join link takes over the machine's sessions.
- A copied host database or backup holds hashes only; it does not let anyone connect.

### 4.10 Optional later hardening

None of this is needed for phase 2, and the wire leaves room for each (`welcome.features`, the `Authorization` scheme). The earlier design with these parts worked out is in git history (`d6566a3`).
- Per-machine Ed25519 keys and a host key with a handshake bound to the TLS connection, instead of tokens; key rotation.
- Integrity or sealing of frames behind a TLS-terminating proxy.
- Checks on approval answers (`native` off, `allow_session` limited to the harness's own suggestions with `destination:"session"`) and resume limited to sessions the executor created.
- A non-exportable keystore, or a separate OS user for the executor (one per host when it serves several), against same-user agents.

---

## 5. Frames

### 5.1 Conventions

- Every frame is a JSON object with `t`. `v` appears in `welcome`; otherwise the version is fixed by the subprotocol and `features`.
- Unknown `t` values and unknown fields are ignored, as in the bridge, so peers can add frames.
- Session-scoped frames carry `bid`; commands also carry `gen` (the lane generation), `esid` (when the host knows it), `he` (`hostEpoch`) and `n` (the per-binding command number).
- Host → executor commands: `{"t":"cmd","cid","n","op","bid"?,"gen"?,"esid"?,"he",...body}`, answered `{"t":"res","cid","ok":true,"value"?,"replayed"?}` or `{"t":"res","cid","ok":false,"error":{"code","message","retryable"}}`. Each `op` body is its own TypeBox schema in `exec-wire.ts`; it reuses only leaf schemas (`InputRecord`, `RunSpec`, `Decision`). It is **not** the bridge frame: the bridge `open` requires `sessionKey`, `generation` and a `cwd`, and its `mcp` is `{url, token}` (`packages/protocol/src/wire.ts:144-158`), none of which a host may send. The executor maps `bid` to a local session key when it calls `HarnessServer`.
- `{"t":"rack","r":{"b_51…":17}}` (host → executor) acknowledges that every result with `n ≤ 17` of that binding is durably recorded on the host; the executor may compact those results (§6.5).
- **Every executor frame is checked against its link (HX-auth).** A frame that carries a `bid` (`ev`, `eph`, `gap`, `res`, `req` of any op, and every `hello.bindings[]` entry) must name a `bid` in `module_executors_sessions` with `machine_id = link.machineId` and `tenant = link.tenant`, where `link.machineId` is the token's machine on a dialled-out link and the dialled machine on a direct inbound one (§4.3). A `bid` of another machine closes the link with 4400 and writes a `bid_mismatch` audit row; a `hello` entry whose `bid` the host does not know at all (a session deleted, or created after the backup a host was restored from) is answered `close` in `resume`, and frames for it are dropped. `hello` entries are checked before any outbox or cursor change. `bid`s are 128-bit random, so they cannot be guessed, but the check does not rely on that.
- Executor → host requests: `{"t":"req","rid","op",...}`, answered `{"t":"rres","rid","ok",...}`. They are idempotent reads; after a reconnect the executor asks again.
- The frame type lists are exported as `EXEC_HOST_FRAMES` / `EXEC_EXECUTOR_FRAMES` in `packages/protocol/src/exec-wire.ts`, plus JSON Schema generated from the TypeBox definitions, for a non-TypeScript executor.

### 5.2 Link frames

`hello`, the executor's first frame after `welcome`: capabilities, inventory, what it holds.

```json
{"t":"hello","jid":"j_5q…","instanceId":"i_…","syncN":118,
 "exec":{"impl":"aio-exec","version":"0.1.0","features":["blobs","mcp","fs"]},
 "inventory":[
   {"name":"claude","kind":"claude-code","version":"2.1.3","mode":"drive",
    "caps":{"…":"HarnessCaps"},"declares":{"adopts":false,"attach":"join"},"methods":[]},
   {"name":"codex","kind":"codex","version":"0.160.1","mode":"drive","caps":{},"declares":{"adopts":true},"methods":["detach"]}],
 "defaults":{"cwd":"~/work"},
 "buffer":{"state":"ok","unackedBytes":1048576},
 "bindings":[
   {"bid":"b_51…","esid":"e_9…","gen":7,"lastX":1312,"ackX":1290,"he":41,"nativeId":"3f2c…","floorN":12,"maxN":19,
    "turns":[{"turnId":"turn_7a","n":18,"state":"running"}],"openRequests":["req_12"]},
   {"bid":"b_77…","esid":"e_2…","gen":3,"lastX":40,"ackX":40,"floorN":4,"maxN":4,"turns":[]}]}
```

- `syncN`: the last value the host wrote into this journal at a SYNC (§7.1). The host stores `hello.syncN + 1` before it sends `resume`, so a `resume` lost on the way leaves the executor one behind; only a value lower than that (below the last one the executor itself reported) means the journal was rolled back.
- `ackX`: the journal holds no event at or below it (the last `ack` it kept): a replay can start no lower than `ackX + 1`. A host that finds the journal rolled back starts its cursor there, so the replay has no hole.
- `floorN`: every command of the binding with `n ≤ floorN` was compacted (only after the host's `rack` covered it); `maxN`: the highest `n` the journal has seen. A command with `floorN < n` that the journal does not know provably never reached it. No clocks are compared.
- `turns` lists every turn of the binding the journal knows with `n > floorN` that is still open or whose result the host has not racked (so `hello` stays small), with state `intent-inflight | intent-orphaned | accepted | running | completed | lost`. `intent-inflight`: this process journaled the intent and is still inside the harness call (its result follows on this link); `intent-orphaned`: the intent was written by an earlier process, so the executor has already settled it `ambiguous executor_restarted` (§7.2).
- The host caches `inventory` so `RemoteHarness.probe()` answers while the machine is away. `{"t":"inventory","inventory":[…]}` is resent whenever it changes.

`resume`, the host's answer:

```json
{"t":"resume","acks":{"b_51…":1290,"b_77…":40},"racks":{"b_51…":17,"b_77…":4},
 "bindings":{"b_51…":"keep","b_77…":"close"},"jidKnown":true,"syncN":119}
```

- `acks`: the applied cursor per binding (§6.3). The executor trims its journal to it and replays every durable event with `x > acks[bid]`, in order. New events of a binding are numbered from `max(lastX, acks[bid]) + 1`.
- `racks`: as `rack` (§5.1).
- `bindings`: `keep`, or `close` (the host no longer has that session).
- `jidKnown:false`: the host's cursors name a different `jid`, or the journal was rolled back (§7.1).
- `syncN`: the executor writes it to its journal (fsync) before replay; the host has already stored it durably.

After `resume`, per binding: the executor replays up to the `lastX` it reported in `hello` **before** it runs any resent command of that binding; the host resends that binding's outstanding commands in `n` order (§7.1), then new ones. The executor applies the commands of one binding in `n` order.

Other link frames: `{"t":"ping","ts":…}` / `{"t":"pong","ts":…}`; `{"t":"bye","reason":"host_stopping"|"executor_stopping"|"revoked"|"superseded"|"stale_host_epoch","seen"?}` (§4.4).

### 5.3 Commands (host → executor)

| `op` | `cid` (idempotency key) | Body (own schema, §5.1) | `value` |
|---|---|---|---|
| `open` | `o:<bid>:<he>:<gen>` | `harness` (executor-local name), `cwd?` (absent: `defaultCwd`), `resume?` (native id without machine prefix), `run`, `instructions?`, `disallowedTools?`, `isolatedPosture?`, `options?` (per-kind allowlist, §4.7), `mcp?:{relay:true,tools[]}`, `esid?` (rebind) | `{esid, mode:"rebound"\|"opened"\|"rebuilt", nativeId?, adopted?, openRequests?, followed?}` (no absolute path is returned; `rebound` also answers a terminal followed again, a pane or one a person opened, with `followed: true` and `openRequests` listing only the `requireHuman` requests the executor holds: the requests on that terminal's screen stay its session's own) |
| `startTurn` | `t:<turnId>` | `turnId`, `inputs`, `run?` | `{state:"accepted"}`; errors per §5.3.1 |
| `steer` | `s:<turnId>:<firstInputId>` | `inputs`, `expectedTurnId` | `SteerResult` (`harness.ts:116`) or `{state:"unknown"}` |
| `cancelQueued` | `c:<turnId>:<sha256(inputIds)>` | `inputIds` | as the adapter answers |
| `inject` | `j:<firstInputId>` | `inputs` | |
| `interrupt` | `i:<turnId>` | `turnId` (required: never a later turn, PR-3 `INVARIANTS.md:1036`) | `{state:"interrupting"\|"not_running"}` |
| `respond` | `r:<requestId>` | `requestId`, `decision` | `{state:"applied"\|"already_resolved"}`; error `unknown_request` |
| `close` | `x:<bid>:<he>:<gen>` | `reason` | |
| `fs.check` | `f:<n>` (not journaled) | `path` | `{ok:true, isDir}`, or `cwd_refused` (outside `cwdRoots`) or `cwd_missing` (missing or unreadable), with the reason in the message |

`he` is in the `open` and `close` cids because `gen` is persisted only through later events (`lane.ts:1501`, restored from the snapshot at `:386`): after a host crash the same `gen` can be minted again, and without `he` the executor would replay an old answer instead of running the new command.

Rules:
- A command whose `esid` is not the binding's current one gets `stale_binding`; a lower `gen` gets `stale_gen`; a lower `he` gets `stale_host_epoch`.
- A journaled `cid` seen again gets the stored answer with `replayed:true`; if that `cid` is still in flight in this process, the resend waits for the first answer (as PR-3). A `cid` whose intent was journaled by an earlier process but whose result was not gets `{state:"unknown"}` (`startTurn`, `steer`) or `ok:false unknown` (others). A command with `n ≤ floorN` and no record gets `unknown`, never a new execution. Results are compacted only once `rack` covers them, so an unacknowledged result is never lost to compaction.
- `open` with an `esid` that matches the live compute binding **rebinds** it to the new `gen`: before the answer the executor emits `turn.adopted` for a running turn and `request.opened` for every still-pending request, as durable events (the bridge rule, `serve.ts:228`). This is the **only** re-offer path for pending requests (a new `hostEpoch` leads to an `open`, so it needs no second path). Without a matching `esid` it opens fresh (with `resume`), closing any older compute binding of that `bid`. Every change of the compute binding, including a rebuild inside a `startTurn` after an executor restart, is announced as a class-A `session.bound{esid}` event before any event of the new `esid`; the host takes the current `esid` from that event, not only from the `open` answer.
- **Deadlines.** The host gives each `res` on a LIVE link 60 s for `open` and 15 s for every other op; a missed deadline is treated like a drop for that command (it stays `sent` and is resent on the next SYNC; never rerun, by the rules above). The executor bounds every adapter call: `open` 45 s, others 10 s; past it, a journaled intent answers `{state:"unknown"}`/`unknown` (`adapter_timeout`), and the harness session is closed and rebuilt on the next command.

Example, a turn:

```json
{"t":"cmd","cid":"t:turn_7a","op":"startTurn","bid":"b_51…","gen":8,"esid":"e_9…","he":42,
 "turnId":"turn_7a","inputs":[{"inputId":"in_3","…":"InputRecord; media blocks carry ref sha256:…"}],
 "run":{"harness":"claude-a","profile":"default"}}
{"t":"res","cid":"t:turn_7a","ok":true,"value":{"state":"accepted"}}
```

Executor order for `startTurn`: (1) known `cid` → stored answer (or wait, if in flight); (2) `run` checked against the executor config (§4.7) → `profile_refused`; (3) a turn of this binding still ending (interrupt sent, `turn.completed` not yet emitted) → hold the command until it ends, at most 30 s, then `busy`; a turn running with no interrupt → `busy`; (4) append `{k:"intent", bid, cid, n, turnId}` and **fsync**; (5) call `session.startTurn` (bounded); (6) journal the result and answer.

#### 5.3.1 Error codes and what the lane sees

With `dispatch:"durable"` the lane's `turn.started` is in the log before the executor answers (§6.2), so the lane's own failure path (`lane.ts:1595-1600`, `input.rejected start_failed` with no card) cannot run. The proxy maps every answer:

| Op | Code | Retryable | Proxy emits | Lane outcome |
|---|---|---|---|---|
| `startTurn` | `busy`, `stale_binding`, `stale_gen`, `limit_reached`, `resume_missing` (§4.6), `start_failed` (adapter threw before any intent effect), `profile_refused` (the adapter refused the name), `field_refused` | `busy`, `stale_*`, `limit_reached`, `resume_missing`: yes; others: no | `turn.completed{status:"failed", error:{code, retryable}}` | retryable: inputs requeued once (IN-2, `lane.ts:1860`); else rejected with the code |
| `startTurn` | `busy_buffer_full` | yes | the same `failed` turn; the away gate then reports `away` (`buffer_full`) until `hello`/status says `ok`, so nothing starts in between | inputs requeued once, then wait in the host queue |
| `startTurn` | `{state:"unknown"}` | no | `turn.completed{status:"ambiguous", error:{code:"executor_restarted"\|"adapter_timeout"}}` unless the executor's replay already carries it (turn fence, §6.7) | §8 |
| `open` | `resume_missing` | — | nothing: the proxy opens again without `resume` and writes one `continuity` notice (§4.6) | none; the session continues on a new native session |
| `open` | `cwd_refused`, `cwd_missing`, `harness_unknown`, `profile_refused`, `field_refused`, `limit_reached` | `limit_reached` only | the open throws `{code, retryable}` with the executor's message | as today: `start_failed` before `turn.started`, or `failed` turn if the open happened inside a durable dispatch |
| `steer` | `not_steerable`, `stale` | — | nothing; the proxy un-steers the inputs (§9.3) | inputs go back to the queue as never dispatched |
| `steer` | `{state:"unknown"}` | no | the proxy marks the turn so its end is forced to `ambiguous steer_unknown` (§9.3) | §8 |
| `respond` | `unknown_request`, `already_resolved` | — | one `notice` (detail) | none; RQ-1 unchanged |
| `interrupt` | `not_running` | — | nothing | the turn ends by its own events |
| any | `stale_host_epoch` | no | the link is superseded (§4.4) | none |

Link refusals are not frames: the upgrade answers 401 (unknown or wrong token), 403 (revoked) or 429; a live link is closed with 4403 or 4409 (§3). The join endpoint's answers are listed in §4.1.

### 5.4 Events (executor → host)

```json
{"t":"ev","bid":"b_51…","esid":"e_9…","gen":8,"x":1313,
 "e":{"ts":1764800000000,"turnId":"turn_7a","level":"normal","audience":"user","durability":"durable",
      "body":{"t":"item.completed","itemId":"it_4","…":"…"}}}
{"t":"eph","bid":"b_51…","esid":"e_9…","gen":8,"e":{"…":"text.delta, durability ephemeral"},"lossy":true}
{"t":"gap","bid":"b_51…","x":1249,"from":1200,"to":1249,"dropped":50,"bytes":1747626,"items":["it_2"],"reason":"buffer_full"}
{"t":"ev","bid":"b_51…","esid":"e_9…","gen":8,"x":1400,"e":{"…":"notice"},"closed":{"reason":"harness exited"}}
```

- `e` has the shape of `HarnessEvent` (`packages/protocol/src/events.ts:330`), already normalized by the adapter on the executor. It is **untrusted input**: the proxy rebuilds it (§6.7) before the lane sees it; the host adds `seq` and `sessionKey` as today.
- `eph` (deltas and every `durability:"ephemeral"` event: a running subagent's `item.progress`, a non-final `text.snapshot`) has no `x`, is never journaled or acked, and is dropped while not live or under socket backpressure; `lossy:true` marks the first one after a drop. Sent only to a host whose `welcome.features` lists `eph`. The executor coalesces per binding and item (latest wins; `text.delta`s of an item and stream joined, bounded), sends what waits every 100 ms, at most 16 at a time, drops what still waits for an item, turn or binding once its durable end is journaled, and drops all of it while the socket holds more than 256 KiB (`EXEC_EPH_LIMITS`). The host takes for a binding of the link whose session is attached only what its session layer keeps passing (`text.delta`, `item.progress`, a non-final `text.snapshot`) of a turn its log has open, queues it behind that session's unpulled durable events (at most 64; a newer one of the same item replaces the one waiting) and hands it to the lane as its own harnesses' passing events: published to subscribers and kept in the bounded ephemeral ring, never in the log. Final text arrives in `item.completed`.
- `gap` replaces a contiguous run of dropped events **in place**: it takes `x = to` and covers `from..to`, so `x` stays gapless. A run never spans a kept event; kept class-A events between dropped ones split the drop into several gaps (§6.5). `reason:"trimmed"` is used when the executor cannot serve a range the host asks for (§6.3).
- `closed` rides on the last durable event of a binding whose harness ended by itself; the proxy ends that stream and today's `onHarnessClosed` applies (`lane.ts:1641`).
- `native` is not sent unless the host lists the feature `native` (large; `full` tier only).

`{"t":"ack","a":{"b_51…":1313}}` (host → executor) is cumulative (§6.3).

### 5.5 Requests (executor → host)

| `op` | Body | Value |
|---|---|---|
| `blob.get` | `bid, ref, offset, length ≤ 1 MiB` | `{mime, name?, size, sha256, base64, eof}`; refused unless `ref` is granted to `bid` (and `bid` belongs to the link, §5.1) |
| `blob.put` | `bid, upload, part, last, base64, mime?, name?, size` (declared up front) | on the last part `{ref}`. Limits: `size` ≤ 30 MiB (the host `send_file` cap, `packages/host-mcp/src/tools.ts:686`); at most 4 open uploads per machine; an upload idle for 60 s is discarded; per machine and tenant a byte quota per day (default 2 GiB). Parts are spooled to a temporary file, never held in memory; over any limit the upload is refused and the link closed with 4429 if it continues. |
| `mcp` | `bid, gen, esid, body` (one JSON-RPC message) | `{body}`; only the per-binding host MCP tools (§10) |
| `log` | `level, msg` | none (rate-limited, never secrets) |

---

## 6. Sequencing, acks, flow control, buffering and replay

### 6.1 Event classes on the executor

| Class | Bodies | Journaled | On overflow |
|---|---|---|---|
| A (control) | `session.bound`, `turn.*`, `input.consumed`, `request.*`, `usage`, `notice`, `gap`, `closed`, and the **latest** completed answer item of the running turn (re-classed from B to A when it completes, back to B when a newer answer item completes; at `turn.completed` the last one stays A) | yes; fsync, then send | never dropped (§6.5) |
| B (content) | other durable `item.*` | yes; fsync batched ≤ 100 ms, **sent only after its batch's fsync** | whole items, oldest first, never-sent events only, replaced in place by `gap`s |
| E (ephemeral) | `text.delta`, every `durability:"ephemeral"` event | no | always dropped when not live or congested |

No durable event leaves the executor before it is on disk, so a restarted executor never reuses an `x` the host has seen, unless its journal was rolled back (§7.1 detects that).

### 6.2 The lane never waits on the network

`startTurn` runs inside the lane's serial chain (`lane.ts:1591`); awaiting the network there would stall the lane on a drop. So:

1. The proxy declares `dispatch: "durable"` (new optional adapter field, §12.2). For such adapters the lane, inside one `Hub.batch` transaction (`packages/session/src/hub.ts:119`), appends `turn.started{initiator:"host"}` (the body it already writes at detach, `lane.ts:897-910`) and calls the session's synchronous `prepareTurn(turnId, inputs, run)`, which inserts the outbox row `t:<turnId>` (state `queued`). The outbox table lives in the same SQLite connection as the log (RS-9, `packages/kernel/src/gateway.ts:604-605`; `KernelContext.db` is `records.db`, `gateway.ts:1011`), so "the turn is open in the log" and "the dispatch is recorded" commit together.
2. `startTurn` then only wakes the sender and resolves. The proxy drops the executor's own `turn.started` for host-dispatched turns (§6.7), so the lane's durable-dispatch path must do everything the lane does when it handles a harness `turn.started` (`lane.ts:1757-1768`): set the owner, the U20 `checked` field, the "Thinking…" headline, and `refreshState`. That is part of the seam, not left to the proxy.
3. The lane only reaches this point when the adapter is `ready` (the away gate, §9.3), so the card's "started" means "dispatched to a connected machine".
4. **No open turn without an end.** If `startTurn` or anything after the batch throws, `pump`'s catch (`lane.ts:1596-1602`) today writes only `input.rejected`. For durable dispatch, once `turn.started` has committed, the catch writes `turn.completed{status:"failed", error:{code:"start_failed", retryable:true}}` instead and lets `finishTurn` settle the inputs (requeued once). Every executor refusal ends the turn the same way, through the proxy (§5.3.1).

### 6.3 Acks and exactly-once application

- **Pull-ack.** The lane's loop pulls event N+1 only after `await this.serial(onHarnessEvent(N))` (`lane.ts:1616-1621`), and `Hub.append` is synchronous (`hub.ts:101`; `lane.ts:1009-1010`). So when the lane asks the proxy for the next event, event N's rows are written. But `consume` swallows a handler error, including a failed log write, and goes on (`lane.ts:1619-1624`), so "pulled" is not "committed": the proxy acks up to the highest `src` actually **committed** in the log (it reads `max(src)` back per ack batch), never up to the last event pulled.
- **One transaction per event.** Handling one harness event can write several rows: before the event's own row `request.resolved runtime_cancelled` (`lane.ts:1841-1844`), and after it `input.rejected` and requeue `input.admitted` (`lane.ts:1871-1877`). The lane seam wraps the synchronous part of handling one event that carries `src` in one `Hub.batch`, so a crash leaves all of its rows or none. (`finishTurn` runs its writes synchronously after the event's own row; only `onTurnCompleted` hooks are outside, and they write nothing to the log.)
- **The cursor lives in the log row.** `HarnessEvent` gains an optional `src` = `"<jid>:<bid>:<x>"`. The proxy sets it (§6.7); the lane's `emitHarness` already spreads the harness event into the appended draft (`lane.ts:1031-1039`), so the event's own log row carries its source cursor, in the same transaction. After a host restart the proxy computes `applied_x(bid) = max(x)` over rows of that `session_key` whose `src` names the cursor's **current** `jid`, since its last checkpoint (`module_executors_cursors(bid, jid, applied_x, log_seq)`, written with each ack and immediately when the cursor resets for a new `jid`), and sends that in `resume`. Events with `x ≤ applied_x` are acked and dropped.
- **Durability barrier.** The log runs `PRAGMA synchronous = NORMAL` in WAL mode (`packages/session/src/sqlite-log.ts:35`): a commit survives a process crash but not a power loss. Because the executor trims what the host acks, the proxy sends an `ack` batch, a `rack`, a `startTurn` and a `welcome` (with its new `hostEpoch`) only after a barrier that syncs the WAL to disk (a WAL checkpoint, which syncs the WAL first, or the barrier write committed with `synchronous = FULL`; the cheaper one is chosen by measurement in increment 2). At most one barrier per 100 ms ack batch. This makes the claims below power-loss safe, not only process-crash safe.
- **What this gives.** An event whose handling appended something is never applied twice, and an acked event is never lost. An event whose handling appended nothing (a `session.state` the lane ignores, an event behind the generation fence) may be handled again after a host crash; it changes nothing.
- **Holes.** `x > applied_x + 1` with no `gap` whose `from ≤ applied_x + 1` is a protocol error for that binding: the host does not apply it and sends `resume` for that binding again; the executor replays from the cursor. If the executor cannot (the range was trimmed or dropped), it sends `gap{reason:"trimmed"}` for it; a second hole on the same binding within one link closes the binding with `notice{continuity}` instead of looping.
- **Duplicates** (`x ≤ applied_x`) are acked and dropped, so the executor can trim. Events are **never** dropped by `esid`: an old compute binding's replay (for example the `executor_restarted` end written at START) must still arrive. Fencing is by `(jid, bid, x)` plus the turn fence (§6.7).

### 6.4 Flow control

- **Executor → host.** At most `window.events` (512) durable events or `window.bytes` (8 MiB) unacked in flight; beyond that, events wait in the journal and go out as acks arrive. Ephemeral events are not counted; they are dropped while the socket's `bufferedAmount` exceeds 1 MiB.
- **Enforced on the host.** An executor that exceeds the window it was given is closed (§3); the host never buffers beyond it.
- **Host → executor.** Commands are small; at most 64 unanswered per binding. Blobs are pulled by the executor in 1 MiB chunks, at most 4 in flight per link; MCP at most 16 in flight per binding.
- **Slow lane.** Acks come later; the backlog stays in the executor's journal. Nothing grows on the host.

### 6.5 Executor buffer: storage, bounds, overflow

- **Storage.** `<state>/hosts/<hostId>/journal/seg-<n>.jsonl`, append-only, ≤ 16 MiB per segment. Records `k`: `bind {bid, esid, gen, harness, cwd, nativeId}`, `child {bid, esid, pid, pgid}`, `ev {bid, x, cls, e}`, `gap {…}`, `intent {bid, cid, n, turnId, pid}`, `res {bid, cid, n, ok, value|error}`, `turn {bid, turnId, state}`, `ack {bid, x}` and `rack {bid, n}` (hints; the authoritative values come from `resume`), `sync {syncN}`, `forget {bid}`. A segment whose events are all acked and whose live `bind`, `child`, `turn` and un-racked `res` records were copied forward is deleted. At start the executor scans the journal to rebuild per binding `lastX`, open intents, `floorN`, unacked ranges and harness children. Plain JSONL, so a Go executor reads the same files. Blob cache files are named by `sha256` only, never by a host-sent `name`.
- **Results kept.** Per binding, every `turn` record until the binding is closed and acked, and every `res` until `rack` covers its `n`. Compaction raises `floorN` only over racked results; anything at or below it with no record answers `unknown`. There is no count-based trimming of unacknowledged results.
- **Bounds.** `journal.maxBytes` (default 256 MiB unacked per host), of which `reserveBytes` (32 MiB) is for class A only. No time limit by default.
- **Overflow, in order:**
  1. Above `maxBytes − reserveBytes`: drop class B events that were **never sent**, in whole items, oldest first (all such events of the oldest `itemId` that has completed). Each contiguous run of dropped `x` values is replaced in place by a `gap` with `x = to` (§5.4), listing count, bytes and item ids. Events already sent but not yet acked are never dropped (the host may have applied them).
  2. At `maxBytes`: stop pulling the harness's event iterator. A harness whose adapter does not buffer internally then blocks on its stdout, so the agent pauses instead of the buffer overflowing. Status and the next `hello` report `buffer: full`; the host shows `session.state stalled` and a notice.
  3. The executor cannot measure an adapter's internal buffer through `HarnessSession`, so there is no byte limit inside the adapter. Instead: if the iterator stays unpulled for `stallMs` (default 10 min) while the turn is running, the executor interrupts the turn through the harness: `turn.completed interrupted` with `error.code: "executor_buffer_full"`. A known outcome, recorded in class A (the reserve). New `startTurn` get `busy_buffer_full` (§5.3.1).
- **How a gap is shown.** The proxy turns each `gap` into `notice{code:"continuity", message:"box-a: 150 events (5 MiB) of this turn were dropped while the host was unreachable"}` (the code exists, `events.ts:238`). For every item the gap lists whose `item.started` the host already applied, the proxy writes one closing `item.completed` for that item marked as truncated (an optional `truncated: true` on the body, added with the other §12.2 seams), so HC-1's "started items end" holds. `turn.completed` still arrives, so the turn's outcome is known.

### 6.6 Replay order

Per binding in `x` order; bindings interleaved round-robin within the window. Replay begins after `resume` and before any new event of the same binding; resent commands of a binding run only after its replay reached the `hello` `lastX` (§5.2). Command results and events of one binding keep their order on the link.

### 6.7 The proxy filter: executor events are rebuilt, fenced and deduplicated

The lane trusts harness events: it writes a harness `request.resolved` with the `by` it carries (`lane.ts:1813-1818`; `ResolvedBy` allows `human`, `host`, `auto` with an `id`, `packages/protocol/src/requests.ts:69-81`), appends a `turn.completed` of a turn that is not current (`lane.ts:1822-1825`), and appends late `item.*` and `input.consumed` (`:1809`, `:1835`). In-process that is fine; from another machine it is not. So `RemoteSession` rebuilds each event before yielding it:

| Event from the executor | Proxy does |
|---|---|
| any | `src` is set to `<link jid>:<frame bid>:<frame x>`, whatever `e` carried; `resolver` fields are stripped |
| `turn.started` for a host-dispatched turn | dropped (the lane wrote it, §6.2) |
| `turn.adopted` for a turn the proxy already adopted after a host restart (§7.3) | dropped |
| `request.resolved` | `by` forced to `{kind:"harness", id:"executor:<machineId>"}` |
| `request.opened` whose `requestId` the log already shows resolved | dropped; the proxy resends the logged decision through `respond` (so a re-offer after a crash gets the first answer, RQ-1) |
| `notice` with a host-reserved code (`executor_away`, `continuity`, `machine_*`) | the code is replaced by `other`, the message prefixed with the machine name |
| `usage` | labelled `reportedBy: "executor:<machineId>"` (phase 4 quotas must not trust it blindly) |
| any event of a settled turn | not forwarded; turned into one `notice{code:"continuity", message:"turn_7a finished on box-a after it was settled: completed"}` without a `turnId`, still carrying `src` so the cursor advances |
| `request.opened` of a settled turn | as above, and the proxy answers it `deny` through `respond` so the harness does not wait |
| any turn-scoped event of a turn the log never opened (the host was restored from a backup taken before the turn, §7.1 step 1b) | treated like a settled turn: not forwarded, one `continuity` notice ("turn_7a ran on box-a after the host's last backup: completed"), `request.opened` answered `deny` |
| `session.bound` | the proxy updates the binding's `esid` (§5.3) |

"Settled" is read from the log itself: a turn is settled once the session's log holds its `turn.completed` (whoever wrote it: the replay, the proxy's `executor_unreachable`, or a §5.3.1 failure). The proxy keeps the set of settled turn ids of its session, loaded from the log at `open` and re-checked against the log (synchronous read) before it yields any turn-scoped event, so the fence survives a host restart without a second table that could disagree with the log. HC-1 (`INVARIANTS.md:1066`): a turn ends once.

---

## 7. Resume after a drop, host restart, executor restart

### 7.1 Host state machines

Per machine:

```text
NEVER_SEEN ──token ok─► SYNCING ──resume sent, outstanding resent──► LIVE ──drop / 45 s silence──► AWAY
                           ▲                                                                       │
                           └──────────────────────────────token ok─────────────────────────────────┘
any ──revoke──► REVOKED
```

On `hello` (SYNCING), per binding the host knows:

0. Every `hello.bindings[]` entry is checked against the link's machine and tenant first (§5.1); one mismatch closes the link before anything changes.
1. **Wiped or rolled back.** The executor's journal is not the one the host last synced with when any of these holds: `hello.jid` differs from the cursor's `jid`; `hello.syncN` is lower than the host's stored `syncN` for the machine; or for some binding `lastX < applied_x`. Then every turn of the machine whose outbox row is `sent`, `accepted` or `running` settles `ambiguous executor_reset` (never resent); cursors reset to the new journal (checkpoint written at once); `jidKnown:false`. A rolled-back journal could otherwise make the host resend a turn it already ran ("not listed") or drop the executor's new events as duplicates of old `x` values.

   1b. **Host rolled back** (restored from a backup, §4.4). The host's records are behind the executor's when `hello.syncN` is higher than the host's stored `syncN`, or some `hello.bindings[].maxN` is above the highest `n` the host has for that `bid`. The restored host lacks outbox rows, `n` values, `syncN` and cursors written after the backup, and would reuse `n` values the executor already applied under other `cid`s. So, before anything is sent:
   - each binding's next `n` is raised above the executor's `maxN` (queued rows are renumbered above it, in their order);
   - outbox rows past `queued` with `n ≤ maxN` that the executor does not list settle `ambiguous executor_reset` (their `n` may have been reused, so "not listed" proves nothing);
   - the stored `syncN` becomes `hello.syncN`, and step 5 stores it + 1;
   - cursors stay at the restored `applied_x`: the executor replays what it still holds, and ranges it already trimmed come back as `gap{trimmed}`, shown as a `continuity` notice (§6.3, §6.5);
   - events of turns the restored log never opened are fenced by the proxy (§6.7); `bid`s it does not know at all get `close` (§5.1).
2. For each outbox row of that binding:

   | Row | Executor reports the turn | Host does |
   |---|---|---|
   | `queued` (never sent) | — | send |
   | `sent` | not listed, same journal (step 1 passed), `n > floorN` | resend the same `cid`: provably never received, so this is the first execution |
   | `sent` | not listed, `n ≤ floorN` | `ambiguous executor_reset` (cannot happen while `rack` gates compaction; kept as the safe answer) |
   | `sent` / `accepted` | `intent-orphaned` | wait: the executor's replay carries `turn.completed ambiguous executor_restarted` (§7.2) |
   | `sent` / `accepted` | `intent-inflight` | resend the same `cid`; the executor answers it when the in-flight call returns (§5.3) |
   | `sent` / `accepted` | `accepted`, `running`, `completed` | mark `accepted`; the events arrive by replay |
   | any | `lost` | the executor's replay carries the ambiguous `turn.completed` |

3. Other outstanding commands (`steer`, `interrupt`, `respond`, `close`) are resent; the journal answers `replayed` or runs them once.
4. Bindings the executor does not report: if the host has an outbox row past `queued` for them, `executor_reset`; otherwise the next `open` creates them.
5. Store `syncN + 1` durably, send `resume` with it, then per binding the outstanding commands in `n` order; go `LIVE`.

Outbox row states (host, durable):

```text
queued ──send──► sent ──res accepted──► accepted ──turn.completed applied──► done
  │                ├─res refused (§5.3.1) ─────────────────► done(failed): proxy emits turn.completed failed
  │                ├─executor proves "never received" ─────► queued (resent with the same cid)
  │                └─reset / revoked / unknown ────────────► lost (ambiguous, §8)
  └─interrupted before send ──► abandoned (turn ends failed{code:"not_dispatched", retryable:true}; never ran; inputs requeued once)
```

No row returns from `sent` to `queued` while the lane's turn stays open with nothing to end it: every exit from `sent` either ends the lane's turn or resends the same `cid`.

Per binding as seen by the lane: `opening → open ⇄ away → closed`. In `away` the session object stays open, no events flow, and the adapter's availability is `away` (§9.3).

### 7.2 Executor state machine

```text
START ─lock, load token, scan journal─► OFFLINE ─dial─► AUTH ─welcome─► SYNC ─resume─► LIVE
                                           ▲                                            │
                                           └─────────────drop / 45 s silence────────────┘
(OFFLINE, AUTH, SYNC: harness sessions keep running; class A/B → journal; class E dropped)
```

- **At START after a crash or upgrade.** First, harness children recorded in the journal (`child {pid, pgid}`) that are still alive are killed by process group (the claude-code adapter has no orphan handling of its own, so a child can outlive a SIGKILLed executor and keep writing the transcript a rebuild would resume); the executor starts each harness child in a new process group for this reason. Then, for each journal binding whose harness died with the process (Claude CLI children): every turn with an `intent` and no `turn.completed` gets `turn.completed{status:"ambiguous", error:{code:"executor_restarted", retryable:false}}` appended as class A; the binding is marked to rebuild with `resume = nativeId` (new `esid`, announced by `session.bound`) on the next command. New `x` values continue from the journal's `lastX`. For a harness whose adapter `adopts` (Codex on a unix socket, `harness/codex/src/harness.ts:509`), the executor reopens eagerly; the adapter's `turn.adopted` keeps the turn alive and nothing becomes ambiguous.
- **SYNC.** Send `hello`, apply `resume` (write `syncN`, trim, `close` bindings), replay up to each binding's `lastX`, then handle that binding's resent commands in `n` order.
- **LIVE.** Journal (fsync) before send; stream.
- **A drop never touches sessions.** No close, no interrupt, no pause; open requests stay open, the harness waits as it would for a slow person.
- **New `hostEpoch` in `welcome`.** The host restarted and its lanes lost their pending requests (RS-7, `INVARIANTS.md:912`). The executor does nothing by itself: the host's adoption `open` rebinds (§7.3) and the rebind re-emits `request.opened` for each still-open request (§5.3), the single re-offer path. The proxy answers a re-offer whose decision is already in the log with that decision (§6.7); Claude's `canUseTool` dedup (`harness/claude-code/src/session.ts:296`) makes a redelivered answer harmless; this is the Codex precedent (RS-2, `INVARIANTS.md:873`).
- **Graceful stop** (`aio-exec stop`, upgrade): `bye{executor_stopping}`, wait up to `drainMs` (default 10 min) for idle bindings, then interrupt the remaining turns (`interrupted executor_stopping`, a known outcome); Codex unix sessions are detached and adopted later.

### 7.3 Host restart

- **Graceful stop.** The proxy has `detach`, so the lanes detach (`gateway.ts:5253`); the `executors` module sends `bye{host_stopping}` and closes. Nothing on the executor is closed or interrupted. Today `Lane.detach` (`lane.ts:897`) calls `stopTimers` (`:916-926`), which calls `rejectQueue()` (`:923`, `:962`): queued inputs are rejected `lane_closed: gateway stopping` on every graceful stop. For lanes whose adapter declares `keepsQueue`, `detach` skips `rejectQueue`; their admissions stay in the log for `restoreQueued` (§9.4). Without this, every daemon upgrade or restart would break R5.
- **Start.** `settleLeftoverInputs` skips sessions whose adapter declares `keepsQueue` (§9.4). `adoptRunningTurns` (`gateway.ts:4214-4232`) reopens every session whose log shows an open turn, because `adopts(remote)` is true (`gateway.ts:1781`). The proxy's `open` never awaits the network: it finds the binding row, and if the dangling turn's outbox row is not terminal it pushes `turn.adopted{turnId, inputIds}` into the stream before returning. That is exactly what `awaitAdoption` waits for (`lane.ts:1539-1550`), so the lane keeps the turn instead of settling it `host_restarted`, with no change to `awaitAdoption`. When the machine reconnects, `open` with the saved `esid` rebinds, replay finishes the turn, and open requests are re-offered; the executor's own `turn.adopted` from the rebind is dropped by the proxy (§6.7), so the log holds one.
- **Host crash.** The same, plus the at-most-one re-handled event of §6.3, which appends nothing twice.

### 7.4 Fault table

| Case | Executor | Host | Outcome |
|---|---|---|---|
| Link drop mid-turn | harness runs on; events to journal | machine `AWAY`; lane keeps the turn; new input queues; one notice | replay from the cursor; the turn ends normally |
| Executor SIGKILL mid-turn (Claude) | at restart: `ambiguous executor_restarted`; rebuild with `resume` | applies the replay | "Outcome unknown"; the next turn resumes the native session; no second `startTurn` |
| Executor restart mid-turn (Codex unix) | reopen, `turn.adopted` | normal | turn continues |
| Executor crash after intent fsync, before `startTurn` | at restart: intent without result → ambiguous | — | unknown; never rerun (the conservative side) |
| Executor crash before intent fsync | no intent | resend same `cid` (same `jid`, not listed) | runs once |
| Host graceful stop or crash mid-turn | `bye` / ping timeout; journal | restart: adopt, rebind, replay | turn completes; approvals re-offered |
| Host restart (graceful or crash) with inputs queued for an away machine | — | not rejected at detach; restored from the log (§9.4) | they run when the machine returns |
| Executor journal rolled back (snapshot, backup) | old `lastX`, old `syncN` | detected at SYNC (§7.1 step 1) | in-flight turns `ambiguous executor_reset`; nothing resent |
| Executor refuses or never answers a host-dispatched `startTurn` | `busy`, `stale_*`, … or silence | §5.3.1; deadline then resend of the same `cid` | turn ends `failed` (inputs requeued once) or completes; never open forever |
| Late real end of a turn the host already settled | replays it | proxy fence (§6.7) | one `continuity` notice; the turn ends once |
| Duplicate `cmd` | journal answers `replayed` | — | no double run |
| Duplicate or reordered `ev` | — | `x ≤ applied_x` dropped | no duplicate log rows |
| Wrong or revoked token | retries every 5 min, one log line; after a revoke closes that host's bindings | 401 / 403 at the upgrade | no table change; re-join (§4.6) |
| Executor state wiped (new `jid`) | — | `executor_reset` | in-flight turns ambiguous |
| Executor wiped and token lost | `aio-exec join` with a re-join link | approve; same `machineId`, pins and sessions kept (§4.6) | in-flight turns `ambiguous executor_reset` (new `jid`) |
| Host restored from a backup (lower `hostEpoch`, `syncN`, `n`) | `bye{stale_host_epoch, seen}`; `hello` shows `syncN`/`maxN` above the host's | raises its epoch by compare-and-set (§4.4); §7.1 step 1b: `n` raised above `maxN`, unlisted sent rows at or below it `ambiguous executor_reset`, trimmed ranges `gap{trimmed}`, turns after the backup fenced | no person needed; turns in flight across the backup's gap may end "Outcome unknown", work done after the backup shows as `continuity` notices |
| Old host process still running after a newer one started on the same database | `bye{stale_host_epoch}` | stored epoch is higher: stops serving executors, never raises (§4.4) | newer host keeps the bindings |
| Revoke mid-turn | link closed 4403 | `ambiguous executor_revoked`; queue rejected with route | — |

---

## 8. Turns of unknown outcome

### 8.1 Definition

A turn has an unknown outcome when the harness may have started it (its intent reached the executor's journal, or that cannot be ruled out) and its real end can no longer be learned.

| `error.code` | Cause | Who detects |
|---|---|---|
| `executor_restarted` | the executor ended while the turn had an intent and no end, and the harness could not adopt it | executor, from its journal at start |
| `executor_reset` | `jid` changed, the journal was rolled back (`syncN` or `lastX` behind the host), a sent command is at or below `floorN` with no record, or the host was restored from a backup and a sent command's `n` may have been reused (§7.1 step 1b) | host, at SYNC |
| `adapter_timeout` | the harness call of a journaled intent did not return within the executor's deadline (§5.3) | executor |
| `executor_revoked` / `machine_forgotten` | the owner revoked or forgot the machine with the turn sent or later | host |
| `executor_unreachable` | a **person** interrupted or closed the session while the machine stayed unreachable past `interruptGraceMs` (default 10 s) | host |
| `steer_unknown` | a steer's intent is journaled but its result was lost; the turn ends `ambiguous` instead of `completed` | host: the proxy marks the turn through a lane seam that forces its final status to `ambiguous` (§9.3, §12.2). The foreign-consumption path (`lane.ts:1805-1806`) cannot do it: it fires only for input ids *not* in `t.inputs` |
| `harness_closed` | unchanged: the harness died on the executor (`closed`, `lane.ts:1641-1648`) | lane |

Not unknown:
- A link drop or a host restart while the executor lives: the turn continues and its events replay.
- A `startTurn` the executor provably never received (same journal, not listed, `n > floorN`): sending it is the first execution.
- A turn still `queued` in the outbox: it is either sent later or ends `failed{code:"not_dispatched", retryable:true}` and its inputs are requeued once (IN-2, `INVARIANTS.md:104`; `interrupted` is not a requeue status, `lane.ts:1855-1857`).
- A `startTurn` the executor refused (§5.3.1): `failed`, a known outcome.
- A long absence by itself. There is no default deadline that turns a healthy running turn into an unknown one: the default is to wait (Q3, adopted).

### 8.2 Never rerun

- No code path resends a `startTurn` or `steer` whose intent may exist. The executor refuses a second execution of a `cid` it has journaled, and answers `unknown` for anything below its floor.
- Inputs of an ambiguous turn that the harness did not report consumed are rejected with the turn's code, never requeued: `ambiguous` is not a requeue status (`lane.ts:1858-1877`).
- `CLAUDE_CODE_RESUME_INTERRUPTED_TURN` stays unset (the reasoning of `docs/RECOMMENDATION.md`).
- A person's interrupt while the machine is away settles the turn after the grace period, and the `interrupt` command stays in the outbox, so the executor still stops the turn when it returns. If the executor later reports a real end, or any other event, for a turn the host already settled, the proxy's turn fence (§6.7; the lane itself has none, `lane.ts:1822-1825`) drops it and writes one `notice{code:"continuity", message:"turn_7a finished on box-a after it was settled: completed"}` without a `turnId`, and a late `request.opened` of that turn is answered `deny`, so HC-1 (`INVARIANTS.md:1066`) holds: the turn ends once.

### 8.3 How it is shown

- Log: `turn.completed status:"ambiguous"`, `retryable:false`, the code above, a message naming the machine ("the executor on box-a restarted while this turn was running; it may have done part of the work; it is not rerun").
- Card: "Outcome unknown" (`packages/session/src/compositor.ts:263`). Other displays: the event as is. `aio run` exits 3 (RN-1, `INVARIANTS.md:1258`).
- Daemon: one warn line naming the machine; audit row.

### 8.4 What a person can do

1. **Continue.** `control{op:"resume_interrupted", turnId}` is typed (`packages/protocol/src/commands.ts:50`) but answers `unsupported` today (`lane.ts:1083-1084`). This phase implements it: a new turn with a new `turnId`, on the same native session and machine, whose first input is a preface: "The previous turn (turn_7a) ended with an unknown outcome on box-a. Check what was already done before repeating anything." Policy cannot auto-approve it.
2. Resend by hand. 3. Leave it.

---

## 9. Sessions name their machine; offline machines and the host queue

### 9.1 Config

```jsonc
"executors": { "listen": { "host": "0.0.0.0", "port": 7443 }, "publicUrl": "http://host.example:7443", "tls": { … } },  // tls optional
"machines": {
  "box-a": { "whenAway": { "notify": "once", "expireAfter": "7d" }, "interruptGraceMs": 10000 },
  "box-b": { "dial": "ws://box-b.example:7444/executor" }          // optional: the host dials this machine (§4.3)
},                                   // ids, invites and token hashes live in the database, never in config
"harnesses": {
  "claude-a": { "use": "remote", "machine": "box-a", "target": "claude", "remoteCwd": "~/work/proj" }
},
"agents": { "coder": { "harness": "claude-a" } }
```

- `use: "remote"` is a harness kind owned by `harness/remote` (`HarnessModule`, `packages/protocol/src/harness-module.ts:91`; not `probeAtStart`, `:144`, so an away machine never fails the daemon's start).
- `machine` names an approved machine; `target` names a harness in that machine's executor config. All paths, binaries, sign-ins and env values live there. A `machines` entry is optional: a machine approved without one gets the defaults.
- The remote working directory is the kind-owned key `remoteCwd`, a plain string the kernel never resolves; absent, the executor's `defaultCwd` applies. The common `cwd` key is refused for `remote`, because the kernel resolves it with `path()` against the host's home (`packages/kernel/src/config.ts:1053`, `:1114`, `:1479`). The executor expands `~` and checks `cwdRoots`.
- Refused for `remote` in phase 2 (phase limits): `cwd` (use `remoteCwd`), `env` (set it in the executor config's `env`, where `env:NAME` resolves against the machine's own environment; the kernel resolves a host-config `env` against the host's environment and paths, which is wrong for another machine, and R14 keeps harness credentials such as API keys off the wire, which the host cannot tell apart from other literal values), `ownProcess`, isolated-worker agents (`workerPid` is meaningless remotely), task runs (`openRunLane`) in phase 2. Validation rejects an agent whose harness and presets name different machines.

### 9.2 Storage

```sql
module_executors_invites  (code_hash PK, tenant, machine_id, name, created_by, created_at, expires_at,
                           preapproved, join_nonce, joined_at, hostname, address, used_at)
module_executors_machines (tenant, machine_id, name, state /*invited|pending|approved|revoked*/, hostname,
                           created_at, approved_at, approved_by, last_seen, revoked_at, sync_n, dial_url,
                           inventory_json, inventory_at, PRIMARY KEY (tenant, machine_id), UNIQUE(tenant, name))
module_executors_tokens   (machine_id PK, token_hash, dial_token, issued_at)   -- revoke = delete the row
module_executors_sessions (tenant, session_key, instance, machine_id, bid UNIQUE, esid, native_id, pinned_at,
                           PRIMARY KEY (tenant, session_key, instance))
module_executors_outbox   (bid, n, cid, op, turn_id, state, body_json, result_json, at,
                           PRIMARY KEY (bid, n), UNIQUE (bid, cid))
module_executors_cursors  (bid PK, jid, applied_x, log_seq, at)
module_executors_grants   (bid, ref, at, PRIMARY KEY (bid, ref))
```

All through `KernelContext.db` (`module.ts:786`), in the log's database (the plain `dial_token` is there because the host has to present it, §4.3); tables are created on first use, not in `start` (§12.2, the db handoff). Host and link epochs in `KernelContext.records`. Rows are never upserted across tenants: an insert that would change a row's `tenant` fails.

- **One binding per (session, instance).** The lane can switch adapters within a session (`lane.ts:1486-1492`), for example two remote targets on one machine; each gets its own `bid`, native id and cursor.

- **The pin.** Written at the first open, first value wins, like `daemon_session_agents` (`packages/kernel/src/records.ts:85`, `:142` `ON CONFLICT DO NOTHING`). The pinned machine wins over a later config change: an open whose instance now names another machine fails `machine_mismatch` (the lane records `start_failed`, `lane.ts:1599`). Only `aio session move-machine <key> <machine>` changes it, refused while a turn is open; it starts a fresh native session there.
- **Native ids.** The proxy reports `nativeId()` as `<machineId>/<native>` (as Persona, `harness/persona/src/harness.ts:142`) and strips the prefix when it passes `resume`, refusing a foreign prefix. `nativeIdOf` (`gateway.ts:3583`) and `topics.native_id` therefore resume only on the same `machineId`. A re-join that keeps the `machineId` on other hardware finds no transcript; that case opens a fresh native session with a notice (§4.6).
- **Caller placement.** `SessionLaunch` (`packages/protocol/src/host.ts:155`) gains `machine?`. A frontend plugin whose clients pick a machine when they create a session maps that choice onto it, and can report the pinned machine with the session's agent events (`agentEvent.machineId`).
- **Visible.** The module's `status()`, `GET /api/status`, console session lines.

### 9.3 The away gate

- `HarnessAdapter.availability?: { state(): "ready" | "away"; since(): number | undefined; on(cb): () => void }` (new, optional). The proxy reports `away` unless its machine is `LIVE`.
- In `pump` (`lane.ts:1552`), before planning a batch, an adapter that reports `away` keeps the batch queued: no `ensureSession`, no `startTurn`, no `start_failed` (FC-2, `INVARIANTS.md:785`, amended for this case). The lane records `notice{code:"executor_away"}` once per away period and drains when `on` fires `ready`.
- `steer` while away answers `not_steerable`, so the lane queues the input as the next turn (`lane.ts:1188`). While `LIVE`, the proxy answers `steered` at once and the executor's real answer arrives later. Two seams make that safe:
  - **`prepareSteer(turnId, inputs)`** (synchronous) writes the `s:` outbox row inside the same `Hub.batch` as the lane's `input.admitted{disposition:"steer"}`. Today `session.steer` (`lane.ts:1188`) runs before the admission is decided (`:1199`), so a crash in between leaves a sent steer with no admission, the channel redelivers (IN-7), and the harness gets the input twice. With the seam, the row and the admission commit together, and at start the proxy drops any steer row whose input has no admission in the log. The row is sent only after the batch commits.
  - **Un-steer.** `not_steerable`/`stale` from the executor means the input never reached the harness. The proxy calls a lane seam `unsteer(turnId, inputIds)` that removes the inputs from the turn (`t.inputs`, `lane.ts:1192`) and puts them back at the head of the queue as never dispatched (attempt count unchanged), so a turn that ends `interrupted` or `ambiguous` does not reject them (`lane.ts:1855-1866`). `unknown` calls the seam `forceAmbiguous(turnId, "steer_unknown")`, which makes that turn's end `ambiguous` whatever status arrives (§8.1).
- `respond`: **`prepareRespond(requestId, decision)`** (synchronous) writes the `r:` outbox row in the same transaction as the lane's `request.resolved` (`settle` appends it at `lane.ts:2014` and calls `respond` at `:2019`; a crash in between today leaves a logged decision the harness never got, and a re-offer would then be asked again with a possibly different answer). After a restart the proxy re-sends logged decisions that have no `applied` result. While away the row waits in the outbox and is delivered on reconnect; the lane's timeouts and RQ-1 are unchanged.
- `interrupt` while away: §8.2.
- `cancelQueued` answers that nothing is queued harness-side; `inject` throws `executor_away`.

### 9.4 Inputs survive a host restart

The brief requires that input waits in the host's queue while the executor is offline; today a host restart rejects queued inputs (RS-6, `INVARIANTS.md:904`, decision 13). For sessions whose adapter declares `keepsQueue: true` (the remote kind):

- `settleLeftoverInputs` (`gateway.ts:4196-4202`) skips them.
- `Lane.detach` skips `rejectQueue` for them (§7.3), so a graceful stop keeps them too.
- The lane gains `restoreQueued()`: it rebuilds its queue from `snapshot.queued` and the first `input.admitted` of each id that carries the record (`lane.ts:1115`; requeue admissions at `:1877` carry none). Each restored input's attempt count is the number of its `input.admitted{disposition:"queued"}` re-admissions after the first, so an input that was already requeued is not run a third time (IN-2, `INVARIANTS.md:104`). The comment at `lane.ts:2126` is corrected.
- Inputs of the turn the log shows open are left to that turn (adopted, §7.3).
- IN-1 still holds: every such input ends `consumed`, `rejected executor_away_expired` (after `whenAway.expireAfter`, default 7 days, with its reply route), `rejected machine_revoked`, or `cancelled`.

This amends RS-6 for remote-pinned sessions only (Q2, adopted: function first).

### 9.5 What senders are told

- `whenAway.notify: "once"` (default): the first input queued during an away period gets one message on its reply route: "box-a is offline. Your message is queued and will run when it is back." `"never"` and `"each"` are the alternatives.
- When the machine returns nothing extra is sent: the turn's own card answers.
- A display shows the `executor_away` notice and the machine state; it decides nothing.

---

## 10. What does not cross the wire, and what to do

| Item | Today | Phase 2 |
|---|---|---|
| **Host MCP** (loopback only, SE-3 `INVARIANTS.md:1165`; `packages/host-mcp/src/http.ts:21`, `:62`; `server.ts:140`) | unreachable from another machine | **Relay over the link.** The executor listens on its own `127.0.0.1` per binding with a token it mints; the `mcp` it gives the adapter is that local URL and token. Requests travel as `mcp` requests with `(bid, gen, esid)`; the host runs the JSON-RPC handler in-process (factored out of `HttpEndpoint`) with the binding's host token, which never leaves the host, after checking that the `bid` belongs to the link (§5.1). Only the per-binding session tool set is served over the relay, never the external endpoint's tools (`packages/host-mcp/src/external.ts:402`, `:446`: session read and input across scopes). Both endpoints stay loopback; SE-3's wording gains a note. |
| **`send_file{path}`** (reads the host filesystem, `packages/host-mcp/src/tools.ts:675-694`; any file on a `bypass` turn, `:690`; relative paths against a cwd that falls back to the gateway's own, `packages/kernel/src/gateway.ts:884`) | wrong filesystem, and a host-file read for a malicious executor | The executor's relay rewrites this one tool: it reads the file under the session cwd on the executor (within `cwdRoots`), uploads it with `blob.put` (host side `KernelContext.blobs.put`, `module.ts:745-747`), grants the ref to the binding, and forwards `{blob: ref}` (SE-7 `INVARIANTS.md:1197` holds: the session saw the ref). **Host side, for relayed bindings the handler refuses the `path` form outright** (whatever the profile) and accepts only `blob` refs granted to that `bid`; the relayed tool context's `cwd` is undefined, never a host directory, so no host path can be resolved. The host does not rely on the executor's rewrite. |
| **Blobs and media** (`BlobAccess.stat` returns a host path, `harness.ts:52-54`; used by `harness/claude-code/src/media.ts:26`, `harness/codex/src/map.ts:26`, `:99-100`) | host paths | **Executor blob cache.** The executor gives its adapters a `BlobAccess` that fetches by `sha256:` ref in 1 MiB chunks, verifies the hash, stores under `<state>/blobs/` (0700, LRU, default 1 GiB) and answers `stat` with the local path. Adapters unchanged. The host serves only refs granted to the binding (refs in its inputs, or uploaded by it; PB-6 style). The bridge's 16 MiB cap (`wire.ts:246`) does not apply. |
| **TUI takeover / attach** (`127.0.0.1` endpoint, `process.execPath`, host dirs) | host-local | Remote instances declare no takeover (as the bridge refuses it, `harness/jsonl-bridge/src/host.ts:118`). `attach: "join"` is passed through only with the machine named: `tui.attach` answers `{machine:"box-a", hint:"run on box-a"}`. An executor-side `aio-exec tui` is phase 3. |
| **cwd checks** (`launch.ts:35`, `:76`; the lane fallback `process.cwd()`, `lane.ts:1506`) | host filesystem | The proxy ignores the host-side cwd and sends the instance's `remoteCwd` (or the pinned launch cwd) verbatim, or nothing (`defaultCwd`); the executor checks it against its config at `open`. `launchCheck` is synchronous (`gateway.ts:2010`) and cannot await a round trip, so a per-session launch cwd for a remote session is only shape-checked at launch and enforced at `open` (`cwd_refused`, §5.3.1); `fs.check` is an optional early hint from callers that can await it (the console), away → `machine_offline` (retryable). |
| **Native transcripts and resume** | on the harness's machine | They stay there; the machine-qualified native id (§9.2) keeps resume on the right machine. |
| **Launch env, instance env secrets** | resolved on the host | `sessionEnv: {refused}`; `env:NAME` resolves on the executor. |
| **`workerPid`, isolated workers, task runs, in-agent `aio` over the local socket** | Host-local | Task runs and `workerPid` stay host-local; in-agent `aio` CLI (`whoami`, `tell`, `ask`, `listen`, `wait`, `schedule`) is implemented via `agent.rpc` and the executor's `reach.sock` in [`../remote-reach/README.md`](../remote-reach/README.md) (`HX-12`). |
| **Ephemeral turns (titles)** (`gateway.ts:3481`, cwd falls back to the host's) | host cwd | Run on the executor through the proxy (open, startTurn, close) with the machine's `defaultCwd`; skipped while the machine is away. The host never calls a provider. |
| **Harness credentials** | — | Never on the wire, never read by the host. |

---

## 11. Room for later phases

### 11.1 Phase 3: observe-only executor mode

Designed and being built in `docs/design/observe-only/` (increments 1a-1c built 2026-12-04), which
supersedes the sketch that stood here: the `announce` frame is replaced by the executor's `observed`
list (metadata only) plus a host `open` with `resume` on an observe instance (`mode: "observe"`);
`cmd deliver` by the existing `startTurn` (a later increment, through the terminal's pane); `o:` turn
ids are admitted by a proxy filter rule on observe bindings, not by a lane relaxation. The wire
additions are listed in observe-only §2.5 and in `exec-wire.ts`. Journal, cursor, acks and resume
are unchanged; each observe event's transcript cursor rides in its own journal record.

### 11.2 Phase 4: tenants in the host

> Superseded by `docs/design/tenants/` (one kernel per tenant in the host process; the tenant comes from the path prefix the credential arrives under, §4.4 there). Kept as written for the record.

- `tenant` is already in invites (`--tenant`) and a column on invites, machines and sessions. Phase 2 uses `""`.
- One `hostId` per tenant; one listener serves all tenants: the token names the machine, and the machine row names its tenant, so the link's tenant comes from the token. The display hub's tenant ids map 1:1.
- Every lookup filters by the tenant of the authenticated link; primary keys already include `tenant` (§9.2); a session binds only to a machine of its own tenant (checked at pin and at open). Per-tenant quotas: machines, bindings, unauthenticated sockets, blob grants and upload bytes, announcements. Audit per tenant.
- Approval into a tenant is done by that tenant's owner (the approve card goes to that owner), not by whoever holds the service's host token or console.
- A shared service behind a TLS-terminating proxy works as is: the token travels over TLS to the proxy. Trade-off: the proxy sees the traffic (frame sealing is optional later hardening, §4.10).
- An executor can join several hosts: state and tokens are already per `hostId`, and each host mints its own `machineId`. Trade-off: under one OS user, one host's agents can read the other host's journals, transcripts and blob cache (§4.10).

### 11.3 Phase 5: single-binary executor

- The wire is JSON over WebSocket with a bearer token in the upgrade header; the only cryptography is TLS (optional) and SHA-256 of the token on the host. Join is JSON over HTTP. Journal and buffer are JSONL. No Node-only encoding.
- The executor's own logic is small: join, link, journal, config, dispatcher, blob cache, MCP relay. The heavy parts are the claude-code adapter (TypeScript Agent SDK) and the codex adapter.
- Recommendation: `bun build --compile` of `packages/executor` first, which keeps the adapters; Go only if the adapters become thin. Bun compatibility of the Agent SDK is checked in CI.
- Conformance for any implementation: recorded wire transcripts (`packages/executor/test/fixtures/*.jsonl`) replayed against an implementation, and `runHarnessConformance` (`packages/testkit/src/harness-conformance.ts:85`) through the proxy.

---

## 12. Implementation plan

### 12.1 New code

| Path | Contents |
|---|---|
| `packages/protocol/src/exec-wire.ts` | TypeBox schemas for the join bodies (§4.1), `welcome` and every §5 frame, each `cmd` op body its own schema (leaf schemas reused, §5.1); the per-kind `options` allowlists and the refused-field list (§4.7); error codes (§5.3.1); the token format and its parser (§4.2); `EXEC_SUBPROTOCOL = "aio-exec.1"`; frame lists; limits; `cid` and `src` helpers. Exported from the package index. Exists in part (§12.3). |
| `packages/protocol/src/keyfile.ts` | the 0600/0700/ownership rules moved from `packages/kernel/src/token.ts:22-104`, for the executor's token file; the kernel re-imports them |
| `harness/jsonl-bridge/src/server.ts` | the transport-neutral `HarnessServer` extracted from `serve.ts:165-271` (`served`, `pump`, `dispatch`); `serveHarness` becomes a stdio wrapper with the same behaviour and the same conformance fixtures |
| `packages/executor/` (bin `aio-exec`) | `main.ts` (`join`, `run` [`--listen`], `status`, `forget-host`, `install-service`), `join.ts` (post, long-poll, token store, starter config), `config.ts` (the executor config: instances via each kind's own `resolve`/`create`, no kernel; `cwdRoots`; profiles map; discovery of installed harnesses for the starter config), `open-args.ts` (builds `HarnessOpenArgs` from the config plus the allowed host fields, §4.7), `link.ts` (dial with the token header or accept the host's dial, backoff, SYNC), `journal.ts`, `bindings.ts` (on `HarnessServer`: cids, `n`, intents, `esid`, buffer classes, child process groups), `blobs.ts`, `mcp-relay.ts`, `fs-check.ts`, `audit.ts`, `lock.ts`; a launchd / systemd unit template |
| `harness/remote/` (`@agents-io/harness-remote`) | `module.ts` (kind `remote`, schema incl. `remoteCwd`, checks), `adapter.ts` / `session.ts` (`RemoteHarness`, `RemoteSession`: outbox with `n`, pull-ack after commit and barrier, `src`, availability, `prepareTurn`/`prepareSteer`/`prepareRespond`), `filter.ts` (the proxy filter, §6.7), `feature.ts` (feature module `executors`: section, CLI `aio executor invite|approve|reject|list|rename|revoke`, `aio session move-machine`, the approve/reject card (`onAction` prefix `executors:`, §4.1) and the console buttons, `status()`, `start()` = listen, `stop()` = `bye`; `module.ts:497-535`), `listener.ts` (join endpoint, token check at the upgrade, per-address failure backoff), `dialer.ts` (machines with `dial`, §4.3), `registry.ts` (invites, approvals, tokens, links, supersede, AWAY timers, revocation, `bid` ownership check), `tables.ts`, `relay-host.ts` (MCP with the `path` form refused, blobs with upload limits) |
| `packages/daemon/src/bundle.ts:38` | add the `remote` kind and the `executors` feature to the built-ins |
| `scripts/boundaries.json` | entries for `packages/executor` (a role that may import protocol, the harness adapter packages and `harness/jsonl-bridge`, never kernel or session) and `harness/remote` (role as the other harness kinds). The executor is the first non-root package that imports harness module packages; testkit (role `test`) is not importable by it. |

### 12.2 Generic seams in protocol and lane (no executor knowledge)

| Seam | Where | Why |
|---|---|---|
| `HarnessAdapter.dispatch?: "durable"` and `HarnessSession.prepareTurn?(turnId, inputs, run): void` (synchronous) | `harness.ts:125`, `:305`; lane start path `lane.ts:1586-1593` | `turn.started` and the outbox row commit in one `Hub.batch`; the lane's written `turn.started` sets owner, `checked`, headline and state as `lane.ts:1757-1768` does (§6.2) |
| Durable-dispatch catch path | `pump` catch `lane.ts:1596-1602` | once `turn.started` committed, write `turn.completed failed{start_failed, retryable}` instead of only `input.rejected` (§6.2) |
| `HarnessSession.prepareSteer?(turnId, inputs)`, `prepareRespond?(requestId, decision)` (synchronous) | steer `lane.ts:1188-1199`; settle `:2014-2019` | outbox row and admission/resolution in one transaction (§9.3) |
| `Lane.unsteer(turnId, inputIds)`, `Lane.forceAmbiguous(turnId, code)` (called by the session through a callback in `HarnessOpenArgs`) | `lane.ts:1192`, `:1846`, `:1855-1866` | late `not_steerable` puts inputs back as never dispatched; `steer_unknown` (§9.3, §8.1) |
| One `Hub.batch` per handled event that carries `src` | `consume`/`onHarnessEvent` `lane.ts:1614-1625`, `finishTurn` `:1838-1880` | all rows of one event or none (§6.3) |
| `HarnessEvent.src?: string`; `item.completed.truncated?: true` | `events.ts:330` | cursor in the log row (§6.3); `emitHarness` already carries it (`lane.ts:1031-1039`); closing items a gap cut (§6.5) |
| `HarnessAdapter.availability?` | `harness.ts:125`; `pump` `lane.ts:1552` | the away gate (§9.3) |
| `HarnessAdapter.keepsQueue?: true`, `Lane.restoreQueued()`, `detach` skips `rejectQueue` for it | `gateway.ts:4196-4202`; `lane.ts:897`, `:916-926`, `:2126-2137` | inputs survive a host restart, graceful or not, with their attempt counts (§9.4, §7.3) |
| Kernel handoff to a harness kind: `HarnessModuleInit.kernel?: HarnessKernel {db, events}` (the log's database and a synchronous read of a session's log) for registered kinds that declare `needsKernel` | `harness-module.ts`; `gateway.ts` `buildHarness` | `RemoteHarness` reaches the executors tables without a module-level singleton and reads the log for the turn fence and the cursor; tables are created lazily on first use, so `module.ts:539` stays as it is. As built: `{db, events}`, not `{db, records}`: the fence and the cursor read the log synchronously |
| `WrappedHarness.dispatch` forwards the adapter's `dispatch` | `gateway.ts` `WrappedHarness` | without it the instance wrapper hid `'durable'` from the lane |
| `control resume_interrupted` | `lane.ts:1083-1084` | person-initiated continue (§8.4) |
| `SessionLaunch.machine?` | `packages/protocol/src/host.ts:155` | caller placement (§9.2) |

Docs: invariants **HX-1..HX-n** in `docs/INVARIANTS.md` (the link's machine is the token's machine, or the dialled machine on a direct inbound connection, and the host stores only token hashes; the executor builds open arguments from its own config; every executor frame's `bid` belongs to its link; executor events never carry host or human provenance; at-most-once start through the intent; never rerun; no durable event sent before it is on disk; class A never dropped; gapless `x`; cursor in the log row, acks after a durability barrier; every host-dispatched turn ends; IN-1 with away expiry); amendments to RS-6, FC-2 and SE-3; `docs/ROADMAP.md:34` ("跨机器守护进程互联不做": still no daemon-to-daemon, executors only); an executor section in `docs/HOSTS.md`.

### 12.3 Smallest first increment

Goal: prove the protocol end to end with two processes on one machine, with nothing that needs a build and one targeted test file that runs from source.

Status (2026-12-04): items 1-5 and the proof below are done. Deviations, each for a reason stated where it is built: the epoch lives in its own table (`module_executors_host`) for a one-statement compare-and-set; `esid` goes in `open` only (a resent `startTurn` after an executor restart would otherwise be `stale_binding`); an event hole closes the link (the executor replays from the cursor on the next one); a harness that exits by itself ends its open turn `ambiguous harness_closed` before its `closed` event; a `startTurn` row whose turn the log settled before the executor got it is `abandoned`, never sent; case 3 is proven by dropping the command on the way (no crash-point hook in production code), case 2 is not covered yet.

1. **Protocol frames.** Adjust `exec-wire.ts` to §3-§5:
   - Remove the handshake: `challenge`, `auth`, `denied`, the MAC envelope, `cbMode`, the `B32Bytes` and `Sig` helpers, `EXEC_LIMITS.preAuthMaxFrame`, `EXEC_CLOSE.authFailed` (4401; now HTTP 401 at the upgrade), and `EXEC_PATH_PREFIX` with its `/executor/<hostKeyId>` comment (the path is `/executor`).
   - `welcome` gains `hostId` and loses `sig`; `hostKeyId` becomes `hostId`. `EXEC_LIMITS.handshakeMs` stays as the 10 s upgrade budget, with its comment saying so.
   - Add the join bodies and answers (§4.1), the token format and its fixed-length parser (§4.2), `ping`/`pong`, and `bye` with `seen`.
   - Frame lists: `EXEC_HOST_FRAMES` = `welcome`, `resume`, `ack`, `rack`, `cmd`, `ping`, `pong`, `bye`; `EXEC_EXECUTOR_FRAMES` = `hello`, `ev`, `res`, `ping`, `pong`, `bye`.
   - Codes: drop `resume_refused` and the pairing reasons; add `cwd_missing`, `resume_missing`; `profile_refused` means "the adapter refused the name" and `cwd_refused` "outside `cwdRoots`" (no "reveals nothing").
   - Comments: the header (no "Pairing … added later"; the executor dials by default, the host may dial, §4.3), `ExecOpenCmd.resume` (any native id of that harness on this machine, §4.7), and "policy" → "executor config" throughout.
   - Keep `EXEC_RUN_FIELDS` with `mode` (§4.7 lists `run.mode`). Keep `hello`, `resume`, `ack`, `rack`, `ev`, `res`, `cmd` and the op bodies. `keyfile.ts` for the token file.
2. **Extract `HarnessServer`** (no behaviour change; the bridge's existing tests cover it).
3. **`aio-exec`** with `join` (invite link, `joinNonce` under the code, long-poll, token written before the nonce is deleted, starter config with `cwdRoots: ["/"]`) and `run` (dials with the token header); the journal (intent fsync, fsync before send, `n`, `res`, `rack`, `syncN`); `open-args.ts` with the closed field list, profile names resolved with the adapter's default fallback, `cwd_refused`/`cwd_missing`. Target: a `use: "bridge"` instance on the executor pointing at `harness/jsonl-bridge/test/fixtures/fake_harness.mjs`, whose `RECORD` file is a persisted call log with pid, so "one `startTurn`" is checkable across a SIGKILL. (The testkit scripted harness cannot be imported by production `aio-exec`: testkit has role `test` in `scripts/boundaries.json`.)
4. **`harness/remote`**: listener with the join endpoint (every answer of §4.1) and the token check at the upgrade; the invite, machine and token tables with `aio executor invite` (and `--approved`), `approve` and `reject`; `hostEpoch` +1 per start, raised only by compare-and-set (§4.4); the session, outbox and cursor tables; `bid` ownership check (unknown `bid` → `close`); `RemoteHarness` with outbox (`n`), pull-ack after commit, `src`, the proxy filter's provenance and turn-fence rows; the kernel handoff seam.
5. **Lane seams** behind the existing types: `dispatch: "durable"` + `prepareTurn` + the durable-dispatch catch path, one batch per `src` event, `src` into the log row.

Until the durability barrier lands in (2), acks, racks and `welcome` follow a plain commit, so the increment's guarantees hold against a process crash, not a power loss (§6.3).

Proof: one file, `packages/executor/test/two-process.e2e.test.ts`, spawns the daemon side and `aio-exec` from source with the existing loader (`node --experimental-transform-types --import scripts/source-loader.mjs`, as `harness/jsonl-bridge/test/bridge-helpers.ts:14`), each with its own temporary data/state dir and an ephemeral port. It starts with invite, join, approve and the first token connection, then covers §13 cases 1 (executor SIGKILL mid-turn: `ambiguous executor_restarted`, one `startTurn` in the call log), 3 (SIGKILL before the intent fsync: the same `cid` resent, runs once), 6 (link cut mid-turn: resume, the turn completes, gapless `x`) and 8 (every frame duplicated: `replayed`, no duplicate rows), plus "a host sends a refused `open` field: `field_refused`" and "a wrong token: 401". These are the agreed incremental checks; the rest of §13 waits for hosted CI.

Then, in order: (2) availability gate, `keepsQueue`/`restoreQueued` (with `detach`), notify and expiry, host-restart adoption, host restored from a backup (§7.1 step 1b), re-offered approvals, `prepareSteer`/`prepareRespond`, `unsteer`/`forceAmbiguous`, the durability barrier; (3) the approve/reject card through `onAction` and the console buttons, revocation, re-join (closing links of the replaced token, `resume_missing`), `wss` with host TLS, the direct inbound connection with one direction at a time (§4.3), audit; (4) MCP relay, blobs and upload limits, `send_file` rewrite and host-side `path` refusal, `fs.check`; (5) overflow, `gap`, backpressure, window enforcement; (6) `SessionLaunch.machine` for a caller that picks the machine, the real chat; (7) `resume_interrupted`. Optional later hardening (§4.10) is not on this list.

**As built, 2026-12-05 (the first part of (2) and (3)).** Done: the availability gate with notify and expiry, `keepsQueue`/`restoreQueued` with `detach`, host-restart adoption (HX-9); the approve/reject card, the console buttons, revocation (HX-10). Proof: `packages/executor/test/host-restart.e2e.test.ts` (an input queued while the machine is away survives a graceful stop and a SIGKILL of the host and runs once when the machine is back; §13 case 4), with unit tests in `packages/session/test/away-queue.test.ts`, `harness/remote/test/away.local.test.ts`, `harness/remote/test/feature.local.test.ts`. Deviations, each for a reason:
- `HarnessAvailability` has two members beyond §9.3: `awayNotice()` (the notice's text, so the session layer knows no machine names) and `expireAfterMs` (absent: no limit; the remote kind says 7 days). A machine that is unknown, pending or revoked is `ready`, so its open says why (and a revoked machine's queue is rejected with the route) instead of waiting.
- The gate sits after `policy.plan`, not before it: only the plan names the harness the turn runs on (`harnessFor(run.harness)`). The batch goes back to the head of the queue unchanged (attempts, context untouched), so nothing is opened, started or rejected.
- The sender is told through the notice itself: `notice` gains an optional `replyRoute` (the first input queued in the away period) and the compositor sends `message` there once (operation id per event), as it does for `input.rejected`. `whenAway` in config (`notify: never|each`, `expireAfter`) is not built: the defaults of §9.5 apply.
- `restoreQueued` is called by the gateway in `adoptRunningTurns` (after the channels started, after the open that adopts or settles the turn the log shows running), not at lane construction. An id whose admission carries no record is rejected `host_restarted` (IN-1). A queue the previous process had told about (an `executor_away` notice after the last turn began) is not told again.
- `RemoteHarness.open` no longer refuses a session already pinned while the listener is not up: at start the lanes adopt before the feature modules start (§7.3). Whether the daemon serves executors at all comes from the config instead: `HarnessKernel` gains an optional `moduleOn(id)` (additive; true once the module is set up, before any lane restores, and while it stops), and a remote instance asks it for `executors`: without the section a remote instance is always `ready` and every open is refused "this daemon does not serve executors", as before; nothing waits as away.
- The notice has a grace period (`HarnessAvailability.noticeAt`, additive): the queue is held at once, but the sender is told only after the executor had its chance to dial again, 90 s after the host process started (its redial backoff tops at 60 s ±20% while the host was down) or 10 s after a link went; never while the host stops (`ExecutorHost.stop` runs before the lanes detach). The gate itself still holds while the host stops, so input that arrives then is kept for the next process rather than opened on a stopping host.
- Input queued behind a running turn whose machine went away gets the same notice and the same 7-day deadline (the lane checks at admission and on each deadline); the running turn itself has none.
- Only the session layer addresses a notice: the lane drops `replyRoute` from every harness notice (`emitHarness`), the proxy filter drops it from every executor notice, and the compositor sends only `executor_away` notices without `src`.
- `restoreQueued` orders the ids by their first admission: the snapshot lists a requeued input after its re-admission, where the lane had put it back at the head. Whether a lane keeps its queue on `detach` is the open adapter's `keepsQueue` only, the same rule the next host's gateway reads from `snapshot.harness`.
- Revoke: sent `startTurn` rows end `ambiguous executor_revoked`; rows never sent end `failed machine_revoked` (the turn never ran); other rows are `abandoned`. The sessions' streams end, and the host queues wake: their next open is refused `machine_revoked`, so queued inputs are rejected `start_failed: …` with their route (IN-1) rather than with a reason of their own.
- The card's action ids and operation id carry the join's `joinedAt` (`executors:approve:<machineId>:<joinedAt>`, `executors:pending:<machineId>:<joinedAt>`): one card per waiting join, and a click on an old card (a join that was rejected) never approves a newer one. The card is edited to the outcome, whichever path answered, while this process knows it.
- The console buttons are the module's admin routes (`GET /api/executors`, `POST /api/executors/:machine/approve|reject|revoke`). To serve them the kernel now serves a feature module's `ModuleManifest.admin` routes and schemas (console keys and `mount` still not), and a handler's `AdminContext` carries the module's own `kernel` context (additive, `packages/protocol/src/admin-module.ts`).

**As built, 2026-12-07 (headless remote `respond`: §5.3, §5.3.1, §6.7, §7.1–§7.3, §9.3, §12.2, §13 cases 7 & 23; INVARIANTS HX-11).** Done: `HarnessSession.prepareRespond` + atomic `Hub.batch` in `Lane.settle`; executor `respond.intent` fsync-before-dispatch, `openRequests` tracking, `open` rebind re-offer, and `settleOrphans` / `onClosed` withdrawal (`decision: null, by: 'runtime_cancelled'`); host `open` / `sync` / `revoke` withdrawal reconciliation, `filter.ts` duplicate drop + `resendRespond` + fenced `deny` + withdrawal preservation; host `FEATURES` entry `remote.respond` and wire feature `respond.driven` on both sides. Proof: `packages/executor/test/respond.e2e.test.ts` (real `aio serve` + `aio-exec` + `FaultProxy`: approvals & questions, dropped link + duplicated frames, §13 case 7 host SIGKILL while open, §13 case 23 host SIGKILL after decision logged while link down, and gone-request withdrawal across executor SIGKILL, harness cancel, and harness exit), plus unit/local tests in `packages/protocol/test/exec-wire.test.ts`, `packages/session/test/durable-dispatch.test.ts`, `harness/remote/test/filter.local.test.ts`, `packages/executor/test/journal.local.test.ts`, and `packages/executor/test/run.local.test.ts`. Departures, each for a reason:
- Separate feature flag `respond.driven` (`EXEC_FEATURES.respondDriven` and `EXEC_HOST_FEATURES.respondDriven`) instead of reusing `respond`: earlier executors already advertise `respond` for pane/observe cards while refusing driven headless requests with `decision_unavailable`, so the host needs a distinct capability bit to keep older executors on that path without breaking them.
- Driven `respond` commands attach `esid` on the command envelope so a delayed `respond` for a dead compute binding is fenced (`unknown_request`) and can never collide with a reused `requestId` on a rebuilt compute binding.
- `ExecOpenValue` gains an additive optional `openRequests?: string[]` field populated on `rebound` answers for driven headless bindings so the host reconciles any log-open requests the live compute binding no longer holds as withdrawn (`decision: null, by: 'runtime_cancelled'`).
- `filterExecutorEvent` preserves `'runtime_cancelled'` / `'timeout'` when `decision === null` on non-observe bindings (and normalizes any other `decision === null` provenance to `'runtime_cancelled'`) instead of rewriting `by` to `{ kind: 'harness', id: 'executor:<machineId>' }`, ensuring a gone request always records as withdrawn and never as answered.
- `Lane.settle` passes the unredacted / `allowSessionAs`-mapped decision (`toHarness`) to `prepareRespond` while logging `recorded`, so secret question answers and `allowSessionAs: 'allow_once'` semantics match local harnesses.
- Earlier inline comments citing `host-executor §4.9` were stale (§4.9 is the one-line trade-offs list); the protocol and recovery rules implemented here are §5.3, §5.3.1, §6.7, §7.1–§7.3, §9.3, §12.2, and §13 cases 7 & 23.
- The §6.3 durability barrier (`PRAGMA synchronous = FULL` / WAL checkpoint before ack/rack/welcome) remains unbuilt as before: guarantees hold across process crashes, not power loss.

---

## 13. Test and proof plan

Where tests run: on this development machine only the agreed incremental checks (targeted tests of the new packages); the full suite and the fault suite run in hosted CI once the owner allows pushing.

**Unit.** Frame schemas round-trip and reject. Token: parse (fixed-length regex, `_` inside both parts), hash, constant-time compare; wrong, unknown or revoked token → 401/403 at the upgrade with no table change. Invite: every join answer (`202`, `200`, `404`, `409 code_used`, `410 expired`, `403 rejected`); approval of an expired invite refused; a second `joinNonce` → `code_used`, and after Reject the same link works for it; `join` re-run before approval reuses the stored `joinNonce`, after the token prints "already joined"; a lost token answer re-polled → fresh token, the old one refused; the invite used up at the first token connection; `--approved` skips the pending state; re-join keeps `machineId` and pins and closes a live link of the replaced token with 4403. `hostEpoch` lower than seen → `bye{stale_host_epoch}` → a host whose stored epoch is still its own raises it and reconnects; one whose stored epoch is higher stops serving executors and never raises. Journal: crash simulated by truncating mid-record and rescanning; compaction only below `rack`; `floorN`; overflow drops whole never-sent class-B items and writes in-place `gap`s around kept class-A events, class A never dropped; the reserve leads to `busy_buffer_full`. Dispatcher: duplicate `cid` → `replayed`; in-flight duplicate waits; intent only (earlier process) → `unknown`; no intent with the same journal → runs. **Executor config:** a host `open` carrying each refused field (`env`, `mcp.url`, `mcp.token`, `options.env`, `options.profiles`, `options.sdk`, `options.mcp*`, `options.bypassModels`) → `field_refused`; a profile name not in the config (`bypass`, a custom name) on `open` and on `startTurn` → the adapter's default for it, as in-process; a cwd outside roots → `cwd_refused`, a missing one → `cwd_missing`, each with its reason; the starter config from `join` opens a session with no edits. Outbox state machine. Cursor recovery from `src` in the log (current `jid` only). Proxy filter: forged `by`, forged `src`, reserved notice codes, events of a settled turn and of a turn the log never opened.

**Conformance.** `runHarnessConformance` (`harness-conformance.ts:85`) against `RemoteHarness` over a real loopback WebSocket to an in-process executor; `checkEventStream` (`packages/testkit/src/event-stream.ts:29`) on the lane's stream after every scenario.

**Two processes on one machine.** A test daemon with its own data dir and `aio-exec` with its own state dir and port; scripted harness; a TCP fault proxy between them. Every case also checks IN-1 and HC-1 on the log.

| # | Injected fault | Expected |
|---|---|---|
| 1 | SIGKILL executor mid-turn | `ambiguous executor_restarted`; unconsumed inputs rejected; one `startTurn` |
| 2 | SIGKILL executor after intent fsync, before `startTurn` (crash point) | same as 1 |
| 3 | SIGKILL executor before intent fsync | host resends the same `cid`; runs exactly once |
| 4 | SIGKILL host mid-turn, restart | rebind same `esid`, `turn.adopted`, replay; `completed`; log `seq` gapless, no duplicate rows |
| 5 | SIGKILL host between log append and ack | replayed `x ≤ max(src)` dropped; no duplicates |
| 6 | Black-hole the link 2 min mid-turn (no FIN) | AWAY at 45 s; new input queues with one notice; resume, drain, no ambiguity |
| 7 | Approval pending across a drop, and across a host restart | answered once (RQ-1); re-offered after restart |
| 8 | Every frame duplicated, both directions | no duplicate events; commands `replayed` |
| 9 | Acks lost or reordered | executor keeps events until acked |
| 10 | Wrong token, then a revoked machine's token | 401, then 403; audit row; no table change; the executor slows to 5-minute retries |
| 11 | Invite link used by a second machine; token answer lost during join | second joiner `code_used`, the first stays pending; the re-poll gets a fresh token and the lost one is refused |
| 12 | Revoke mid-turn | 4403; `ambiguous executor_revoked`; queue rejected with route |
| 13 | Executor state wiped while running | `ambiguous executor_reset` |
| 14 | Journal cap 1 MiB, host black-holed, chatty turn | `gap` notice; `turn.completed` intact; beyond the cap the agent pauses |
| 15 | Two executor processes with one token (lock bypassed) | close 4409 `duplicate_token`; shown on the machine's status |
| 16 | Host restart with never-dispatched inputs, machine away | inputs survive and run once when it returns; expiry → `executor_away_expired` |
| 17 | Old host process still connected after a new one | `stale_host_epoch`; the old process stops serving executors and does not raise its epoch; the new one keeps the bindings |
| 18 | Executor B sends `ev`, `hello.bindings`, `blob.get` or `mcp` naming machine A's `bid` | link closed 4400; `bid_mismatch` audit; A's session unchanged |
| 19 | Relayed `send_file{path}` from the executor, bypass turn | refused; no host file read |
| 20 | Executor journal restored from an older copy (lower `syncN`, `lastX < applied_x`) | `ambiguous executor_reset`; nothing resent; new events not dropped as duplicates |
| 21 | Person interrupts while away, grace passes, executor returns and replays the real end | one `turn.completed` for the turn; one `continuity` notice |
| 22 | Executor answers `busy`/`stale_binding` to a host-dispatched `startTurn`; and an executor that never answers | turn ends `failed` retryable, inputs requeued once; deadline then resend of the same `cid` |
| 23 | Host crash between steer admission and send; between `request.resolved` and `respond` | steer delivered at most once; the logged decision is the one applied |
| 24 | Graceful host restart (daemon upgrade) with inputs queued, machine away | inputs not rejected; run once when it returns |
| 25 | Host power loss simulated by dropping un-synced WAL frames after an ack | no acked event missing from the log (barrier) |
| 26 | Executor SIGKILL with a live Claude CLI child | child killed at START before the rebuild resumes |
| 27 | Blob upload beyond 30 MiB, 5 concurrent uploads, window exceeded | refused / link closed 4429; host memory flat |
| 28 | Host database restored from an older copy while the executor ran on (lower `hostEpoch`, `syncN`, `n`) | epoch raised once by compare-and-set; `n` continues above `maxN`; unlisted sent turns at or below it `ambiguous executor_reset`; trimmed ranges `gap{trimmed}`; turns after the backup fenced with a notice; no person involved |
| 29 | Machine with `dial` set and an executor started with `--listen` and a host `url` | one link, no 4409 loop; the host dials only while the machine is not `LIVE` |
| 30 | Re-join on other hardware, then a turn of a session pinned to it | `resume_missing`; a fresh native session with one `continuity` notice; the input runs once |

**Real proof.** On the development daemon, a `remote` instance pointing at a second `aio-exec` process on the same machine, driving the real Claude Code harness with that machine's own sign-in (the host never sees it). A real chat from a display's web client, then cases 4 and 6 by hand. Across two machines if one is reachable: invite, join and approve as a person would, then the second machine dials the host's listener over plain `ws://` on the internal network (or `wss://` if the host has TLS); the direct inbound connection once as well.

---

## 14. Owner decisions (formerly open questions)

None are open. The direction of 2026-12-04 (function and ease of use before security; internal network acceptable) answered or settled them:

1. **Q1. Link security through a TLS-terminating proxy.** Answered by the direction: no protocol-level cryptography of our own. Plain `ws://` on an internal network, `wss://` when the host has TLS, and a TLS-terminating proxy is fine (§3, §11.2); frame sealing is optional later hardening (§4.10).
2. **Q2. RS-6 for remote sessions.** Adopted (function first): inputs queued for a session pinned to a remote machine survive a host restart, graceful or not (§9.4, §7.3), instead of being rejected `host_restarted`. Local sessions keep today's rule.
3. **Q3. Away defaults.** Adopted: a running turn on an unreachable machine waits with no deadline (unknown only when a person stops it, §8.1); queued inputs expire after 7 days; the sender is told once per away period (§9.5).
4. **Q4. Listener exposure.** A config default: bind address and port in the host config (`executors.listen`, default `0.0.0.0:7443` on the internal network), `publicUrl` for invite links, certificate files only if TLS is wanted (§3).
5. **Q5. Tokens readable by same-user agents.** Answered by the direction: accepted for phase 2, one line in §4.9; a keystore or a separate OS user is optional later hardening (§4.10).

## Review notes

**Revision of 2026-12-04, owner direction** (function and ease of use before security; security must not reduce either; internal-network-only use is acceptable; direct inbound connections are fine). Changed: §3 and §4 replace the Ed25519 transcript handshake, frame MACs, `cbMode`/`sealed`, pairing codes, SAS, `contested` and key rotation with an invite link, one approve tap and a plain machine token sent in the upgrade header (host stores the hash; revoke deletes it); plain `ws://` allowed, `wss://` with host TLS; executor dials out by default, a direct inbound connection is allowed (§4.3); re-join keeps the machine (§4.6). The executor config keeps instances, allowed roots and the closed open-field list; `localApproval`, `acceptKeyExposure`, `allowBypass`, approval-answer downgrades and the resume restriction are gone (§4.7; the checks are listed in §4.10). `hostEpoch` rollback is recovered by the host without a person (§4.4). Unchanged: at-most-once dispatch with the fsynced intent, unknown outcomes never rerun, journal, pull-ack after commit, `src` cursor, resume after a drop, away queue, sessions pinned to a machine, host restart handling, the proxy filter for provenance. Q1–Q5 settled (§14); §12.3 rewritten around the partial `exec-wire.ts`. The security-review items below that this supersedes are marked *(superseded 2026-12-04)*.

**Review of the 2026-12-04 revision** (14 findings, checked against `exec-wire.ts` and the cited code). Accepted: the `hostEpoch` raise is a compare-and-set on the stored value, so a still-running old process stops instead of taking bindings back (§4.4); a host restored from a backup is detected at SYNC (`hello.syncN`/`maxN` above the host's) and recovered without a person, with the cost stated (§7.1 step 1b, §6.7, §7.4, §8.1); one connection direction at a time, so links do not flap (§4.3); profile names fall back to the adapter's default as in-process (§4.7); the approve/reject card through `onAction` (§4.1); join answers, expiry, re-run, Reject, write order and the dial-token hash location (§4.1); re-join closes the replaced token's links and a reinstall on other hardware opens fresh with a notice (§4.6, §9.2); starter `cwdRoots: ["/"]` and a separate `cwd_missing` (§4.7, §5.3); the full `exec-wire.ts` change list and the pre-barrier note (§12.3); HX wording for direct inbound links (§5.1, §12.2); a fixed-length token regex (§4.2); §11.2's per-host OS user reduced to a trade-off; a private deployment script name removed (§7.3, §13). Accepted in part: `env` for remote instances stays refused, now stated as a phase-2 limit with a correctness and R14 reason (a host-config `env` resolves against the host, and the host cannot tell a harness credential from another literal value), not a security one (§9.1, §4.7); forwarding literal values was not adopted because of R14. Added beyond the review: a `hello` `bid` the host does not know at all is answered `close` instead of closing the link, so a restored host does not loop on `bid_mismatch` (§5.1).

Three reviews (security, failure recovery, implementability) were checked against this document and the code at the cited lines; the core packages are identical between `fc50a65` and the current checkout. Every finding was accepted; none was rejected outright. Where the fix differs from the reviewer's proposal, it says so.

**Changed the design:**
- *Executor authority* (security H1, H2, M7; implementability M3) *(superseded 2026-12-04 in part: see the revision note)*: open arguments built from policy plus a closed field list, refused fields error out; profiles map lives in the executor policy and `run.profile` is checked per turn; approval answers checked (`native` off, `allow_session` limited to the harness's own suggestions with `destination:"session"`, `localApproval`); resume only of natively created ids. §4.7, §5.3, §13.
- *Link binding and provenance* (security H3, M1; failure-recovery 11b; implementability M6): every executor frame's `bid` checked against the link; 128-bit `bid`; the proxy filter rebuilds `src`, `by`, reserved notices and `usage`, and drops duplicate `turn.started`/`turn.adopted`. §5.1, §6.7.
- *Host MCP* (security H4): `send_file{path}` refused host-side for relayed bindings; no host cwd; only per-binding tools. §10.
- *Keys and same-user agents* (security H5, M6) *(superseded 2026-12-04)*: one machine key per host; host key outside `dataDir`; roots exclude key and policy dirs; deny rules; `acceptKeyExposure`. The keystore / separate-user part became Q5 because it is a deployment choice.
- *Pairing, rotation, transport* (security M2, M3, M4, M5, L1, L2) *(superseded 2026-12-04)*: SAS typed at approval, name from the code record, `contested`, 24 h expiry; one successor per pinned host key, 7-day grace, `distrust-host`, compromise means re-pair; revoke closes links at once and the executor closes the revoked host's bindings; rotation guarded; `welcome` signed whole; `loopback` carries frame MACs and unknown `cbMode` is refused (Q1 option "trust a proxy" removed); pre-auth limits per real address with reserved slots.
- *Resource limits* (security M8): upload size, count, idle and quota limits; window enforced by closing the link; `maxBindings`, `maxConcurrentHarnesses`; announce quota.
- *Tenants* (security M6) *(superseded 2026-12-04 in part: see the revision note)*: `hostKeyId` in the upgrade path and `authority`; tenant in primary keys; approval by tenant owner.
- *Command order and compaction* (failure-recovery 7; implementability H1): per-binding `n`, `floorN`, `rack`; resend and apply in `n` order; no timestamps; results compacted only once racked.
- *Rollback and durability* (failure-recovery 1, 8, 10; implementability M5): class B sent only after fsync; `syncN` and `lastX < applied_x` detect a rolled-back journal; `src` includes `jid`; one `Hub.batch` per event; acks, racks, `startTurn` and `welcome` only after a durability barrier; `hostEpoch` rollback cleared by a person; `gap{trimmed}` ends hole loops.
- *Every dispatched turn ends* (failure-recovery 3; implementability M1, L3): error-code table §5.3.1; refusals end the turn `failed` retryable; `not_dispatched` is `failed`, not `interrupted`; durable-dispatch catch path; `intent-inflight` vs `intent-orphaned`; deadlines; `busy` held while the old turn ends.
- *Turn fence* (failure-recovery 2): in the proxy, keyed on the log's own `turn.completed` rather than a new `settled` table, so the fence and the log cannot disagree.
- *`esid` and replay* (failure-recovery 4, 9): never drop by `esid`; `session.bound` announces rebuilds; replay to `lastX` before resent commands; `he` in `open`/`close` cids.
- *Gaps* (failure-recovery 5; implementability L6): drop only never-sent events; gaps in place with `x = to`; truncated `item.completed` for started items; the latest answer item is class A; the unmeasurable 64 MiB adapter limit replaced by `stallMs`.
- *Steer and approval races* (failure-recovery 6; implementability L2): `prepareSteer`/`prepareRespond`; `unsteer` and `forceAmbiguous` seams; one re-offer path; logged decisions resent.
- *Host restart queue* (implementability H2; failure-recovery 12): `detach` keeps the queue for `keepsQueue`; attempt counts rebuilt.
- *Implementability* (M2, M4, M7, L1, L4, L5, L6, L7): own op schemas instead of bridge frames; kernel handoff seam for the harness kind; first increment reshaped (out-of-band registration, bridge fake harness, one source-run test file, `boundaries.json` entries); `remoteCwd`; binding per (session, instance); harness child process groups killed at START; encodings fixed; implementation branch stated in the header.

**Accepted on the reviewer's evidence, not re-read for this revision:** the module-init and late-binding lines (implementability M4), `wire.ts:144-158` (M2), `config.ts` path resolution and `launchCheck` (L1), the testkit role in `scripts/boundaries.json` (M7), and the absence of orphan handling in `harness/claude-code/src` (L5). Check them again before implementing those steps.
