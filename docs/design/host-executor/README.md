# Session host and executor apart (phase 2)

> Status: design, reviewed (three candidate designs, two judges), then revised after three reviews
> (security, failure recovery, implementability; see "Review notes" at the end); not implemented.
> Written against the code at the start of phase 2; every `file:line` below was read then. The core
> packages (`packages/{protocol,session,kernel,host-mcp}`, `harness/*`) are unchanged on
> `feat/module-seams`, from which the implementation branch is cut. Nothing in
> this design was built or run. The new invariant group is **HX** (EX is taken: explain).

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
| R8 | Executor dials out; no inbound port on its machine | §3 |
| R9 | Mutual authentication with a per-machine key, no reusable bearer token | §4 |
| R10 | Resume after a drop | §6, §7 |
| R11 | Local buffering and replay on the executor | §6.5, §6.6, §7.2 |
| R12 | Turns of unknown outcome are never rerun automatically | §8 |
| R13 | A session names the machine its executor is on | §9.1, §9.2 |
| R14 | Subscription sign-ins never leave their machine; the host never reads or carries harness credentials and never calls a provider | §2.3, §4.8, §10 |
| R15 | agents-io never schedules (a scheduler does) and keeps no memory (a memory system does) | §2.3 |
| R16 | Room for phase 3 observe-only, phase 4 tenants, phase 5 single-binary executor; wire language-neutral, executor small | §11 |
| R17 | Implement and prove with two processes on one machine, and across two machines if reachable | §12, §13 |

Decisions in one screen:

1. **The cut is `HarnessAdapter` / `HarnessSession`** (`packages/protocol/src/harness.ts:125`, `:305`). The host gets one harness kind, `remote`, whose adapter is a proxy. The executor runs the existing claude-code and codex adapters unchanged, behind the dispatch code of `serveHarness` (`harness/jsonl-bridge/src/serve.ts:196`), moved into a transport-neutral module.
2. **Transport:** WebSocket dialed by the executor; JSON text frames; command bodies are their own schemas in `exec-wire.ts` that reuse the leaf schemas (`InputRecord`, `RunSpec`, `Decision`), not the bridge frames.
3. **Authentication:** Ed25519 keys, one per machine for each host it serves and one per host (tenant); a signed transcript bound to the TLS 1.3 connection (RFC 9266 exporter). Without end-to-end TLS every frame carries a MAC from an ephemeral X25519 exchange. No bearer value ever crosses the wire. Pairing is a single-use full-entropy code plus owner approval that requires typing the SAS.
4. **The executor is the authority over what runs on its machine.** It builds the harness open arguments from its own policy plus a closed list of host fields, and it checks every approval answer; a host cannot widen permissions, inject env, MCP servers or hooks, or resume sessions it did not create (§4.7).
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
 host machine (always-on; phase 4: shared service, per tenant)        machine M (no inbound port)
┌───────────────────────── aio daemon = SESSION HOST ─────────────────┐  ┌──────── aio-exec = EXECUTOR ────────┐
│ channels → router → Lane (queue, approvals, policy) → session log   │  │ dialer, handshake, link state        │
│                       │ HarnessAdapter                              │  │ journal: intents, results, events    │
│                       ▼                                             │  │ policy file (the authority)          │
│  RemoteHarness / RemoteSession (kind "remote")                      │  │ dispatcher (serveHarness core)       │
│      │ outbox, cursors (module_executors_* in the log database)     │  │   ├─ claude-code adapter → claude CLI│
│      ▼                                                              │  │   └─ codex adapter → codex           │
│  feature module "executors": listener, pairing, machines, audit ◄───┼──┤ outbound WebSocket (wss)             │
│  host MCP (127.0.0.1)   blob store                                  │  │ MCP relay (127.0.0.1), blob cache    │
└─────────────────────────────────────────────────────────────────────┘  │ machine key (0600), sign-ins: local  │
                                                                         └──────────────────────────────────────┘
```

- **Session host** = the existing daemon plus one package, `harness/remote` (`@agents-io/harness-remote`), which exports the harness kind `remote` and a feature module `executors`. Feature modules are set up before harness kinds load (`gateway.ts:1196` then `:1202`) and started after adoption (`:1220` then `:1230`). This is safe because the proxy's `open` never waits on the network (§7.3).
- **Executor** = `aio-exec` (package `packages/executor`). It depends on `@agents-io/protocol`, the harness adapter packages and the extracted dispatcher, never on kernel or session. One executor process per machine and user account; it serves one host in phase 2, with state laid out per host key so it can serve several later.
- The host's own machine can also run an executor (a second process with its own key). That is the one-machine proof.
- `use: "claude-code"` and the other in-process kinds keep working unchanged. Remote placement is opt-in per harness instance.

### 2.2 Identifiers

| Id | Minted by | Scope | Purpose |
|---|---|---|---|
| `machineId` | executor, at enrollment: `m_` + base32(SHA-256(first public key))[0:20] | (tenant, host) | names the machine to one host; stable across key rotation. The machine key is per host (§4.1), so two hosts or tenants see unrelated ids and keys |
| `name` | owner, at pairing (taken from the code record, never from the executor's frame) | host, unique per tenant | config key, e.g. `box-a` |
| `hostKeyId` | host: `h_` + base32(SHA-256(host public key))[0:16] | tenant | which host (tenant) a link and a binding belong to; also the last path segment the executor dials (`/executor/h_…`) |
| `jid` | executor, random 128-bit when its journal is created | executor | detects a wiped or reinstalled executor state |
| `instanceId` | executor, random per process start | process | detects two processes on one key |
| `hostEpoch` | host, +1 per daemon start, persisted | host | fences a stale host process (§4.4) |
| `linkEpoch` | host, +1 per authenticated link per machine | link | only the newest link of a machine is live |
| `bid` | host, at the first open of a (session, instance) on a machine: `b_` + 128 random bits | binding lineage | stable across lane generations and host restarts; opaque (session keys do not reach the executor); bound on the host to one (tenant, `machineId`) (HX-auth, §5.1) |
| `gen` | lane (`lane.ts:1501`) | host binding | the existing fence |
| `esid` | executor, per harness open | compute binding | a rebuild (new harness process) gets a new `esid`, announced as a class-A `session.bound` event (§6.3) |
| `x` | executor, per `bid` within one `jid`, from 1, gapless over durable events | event | executor sequence; acked cumulatively |
| `n` | host, per `bid`, +1 when an outbox row is inserted | command | command order and compaction floor (§5.3); no clocks |
| `cid` | host, deterministic (§5.3) | command | idempotency key |
| `syncN` | host, per machine, +1 at every SYNC, persisted | executor journal | detects a rolled-back executor journal (§7.1) |
| `turnId` | lane (unchanged) | turn | never reused; a person's rerun is a new turn |

Encodings: base32 is RFC 4648, lowercase, no padding (`hostKeyId`, `machineId`, SAS, pairing code); binary in JSON is base64url without padding; `authority` is `scheme://host:port/executor/<hostKeyId>`, scheme and host lower-cased, port always written, no trailing slash, compared byte for byte against the host's `publicUrl` list (so `localhost` and `127.0.0.1` are different authorities; the config names the one executors dial).

### 2.3 State ownership

| State | Host | Executor |
|---|---|---|
| Session log, `seq` (only the host assigns it, LN-1 `INVARIANTS.md:628`), snapshots, topics | owner | never |
| Input queue, admission before the channel acknowledges (IN-7 `:145`) | owner | never holds queued input; gets inputs only inside `startTurn` / `steer` / `inject` |
| Approvals: decision, policy, timeouts (RQ-1 `:738`) | owner | relays `request.opened`; checks every `respond` against its policy before applying it (§4.7), and may require a local answer for listed tools |
| Session → machine pin, machines, outbox, cursors, audit | `module_executors_*` tables in the log database | none |
| Native session, transcript, harness child, sign-ins (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`) | never | yes |
| Harness instance definitions (binary, config dir, env values) | names only, from inventory | policy file |
| Unacked durable events, intents, recent command results | none | journal (disk, bounded) |
| Blobs | store and grants | content-addressed cache |
| Host MCP endpoint and its tokens | owner, loopback | a loopback relay with tokens it mints itself |

- **One host per session.** A `bid` is created by one host key and stored on both sides; the executor accepts commands for a `bid` only on a link authenticated with that host key, and only from the newest `hostEpoch` (§4.4).
- **No scheduling.** agents-io never picks a machine: it comes from config or from the caller (`session.create {machine}`), as `docs/POSITIONING.md:23` assigns execution nodes and leases to the host's owner. No failover to another machine.
- **No memory.** Nothing is kept beyond the session log and the native transcript.
- **No provider calls, no credentials.** The host never reads, asks for or transports harness credentials; titles and other ephemeral turns run on the executor through the same proxy (§10).
- **"Stateless apart from a buffer."** The executor's journal holds only (a) events not yet acked, (b) what at-most-once needs: intents and command results the host has not acknowledged (`rack`, §5.3), and (c) the small index of native ids it created per `bid` (§4.7, resume check). With everything acked and nothing running, the state directory can be deleted; the effect is a new `jid` and, for (c), that old native sessions can no longer be resumed through the host.

---

## 3. Transport and connection lifecycle

- **Transport.** WebSocket, path `/executor/<hostKeyId>` (the host picks the tenant's key from the path before it sends `challenge`; the path is part of `authority`), subprotocol `aio-exec.1`, UTF-8 JSON text frames, one object per frame, `perMessageDeflate: false`. No `Authorization` header, no credential in the subprotocol, redirects not followed.
- **Direction.** The executor always dials the host. The executor's machine listens on nothing reachable from outside (its MCP relay binds `127.0.0.1`).
- **Listener.** A listener of the `executors` module, not the console's: the daemon serves no TLS today (the console is a `noServer` WebSocket behind plain HTTP, `packages/console/src/console.ts:205`).

  ```jsonc
  "executors": {
    "listen": { "host": "0.0.0.0", "port": 7443 },
    "tls": { "certFile": "/path/cert.pem", "keyFile": "/path/key.pem" },  // reloaded when the files change
    "publicUrl": "wss://host.example:7443/executor"                       // the authority executors dial
  }
  ```

  TLS 1.3 minimum (`minVersion: 'TLSv1.3'`), needed for the exporter. The certificate may be self-signed: host identity comes from the pinned host key, not from PKI (§4). Node cannot mint certificates, so the operator supplies the files.
- **Channel-binding modes** (signed into the transcript, §4.4):

  | `cbMode` | When | Protection after authentication |
  |---|---|---|
  | `tls-exporter` | default; Node terminates TLS itself | end to end (TLS bound to both keys) |
  | `loopback` | plain `ws://` with both ends on a loopback address; the one-machine proof; off unless the listener sets `allowLoopback` | every frame carries a MAC from the ephemeral exchange (§4.9, integrity half), so a local relay or another local process on the socket path can neither inject nor reorder frames |
  | `sealed` | reserved; TLS terminated by a proxy (phase 4 shared service) | frames sealed end to end (§4.9) |

  A `cbMode` an executor does not know is refused; there is no mode in which frames after the handshake are unauthenticated. A non-loopback listener without TLS refuses to start unless `sealed` is enabled. Whether to ship `sealed` or require direct TLS is open question Q1 (§14).
- **Keepalive.** WebSocket ping every 15 s from both sides, plus app-level `ping`/`pong` frames every 30 s for proxies that swallow control frames. A side that has received nothing for 45 s closes the link. TCP keepalive on.
- **Reconnect.** Backoff from 0.5 s doubling to 60 s, ±20 % jitter, reset after 60 s connected. After `denied{pending}` retry every 30 s; after `denied{revoked}` stop for that host, interrupt and close every binding of that host locally (a revoked host's turns do not keep running with the permissions it granted), and log once. `denied{auth_failed}` (which also covers an unknown machine) keeps the normal backoff.
- **Link life.** A link lives at most 24 h, then the executor reconnects. That refreshes keys and exercises resume every day.
- **Before authentication.** Handshake deadline 10 s; pre-auth frames ≤ 4 KiB. Limits are per *real* client address: the socket address, or, only behind a proxy listed in `executors.trustedProxies`, the PROXY-protocol or forwarded address; IPv6 is grouped by /64. At most 256 unauthenticated sockets, 4 per address, plus 64 reserved for upgrades whose path names a known `hostKeyId` and whose `X-Aio-Machine` header names a known `machineId` (a hint only; it authenticates nothing). Failure backoff applies per real address, never to a trusted proxy's own address. An unknown machine gets the same `denied{auth_failed}` with the same timing as a bad signature. Logs carry key ids and fingerprints only.
- **After authentication.** `maxPayload` 2 MiB (a 1 MiB blob chunk in base64 plus envelope; `BLOB_FRAME_MAX_BYTES`, `wire.ts:251`). Bounded decoding and no unbounded write buffers (PR-2, `INVARIANTS.md:1029`): a peer that stops reading for 30 s is closed, which means resume, not loss. An executor that sends more than `window` unacked durable events or bytes, more than 4 concurrent uploads, or ephemeral frames faster than the host's per-link rate (default 200/s) is closed with 4429.
- **One live link per machine.** A newly authenticated link supersedes the older one (close code 4409, `linkEpoch` +1). Two different `instanceId`s superseding each other more than 3 times in 60 s get `denied{duplicate_key}` and an audit row: the key was probably copied. The executor also holds an exclusive lock file in its state directory, so two processes cannot share one journal.

Close codes: 4400 protocol error, 4401 authentication failed, 4403 revoked, 4409 superseded, 4429 rate limited.

---

## 4. Enrollment, keys and mutual authentication

### 4.1 Keys and storage

| Key | Where | Rules |
|---|---|---|
| Machine key (Ed25519, PKCS#8 PEM), **one per host** | executor `<state>/hosts/<hostKeyId>/machine.key` (default state dir `~/.local/state/aio-exec`, or `$XDG_STATE_HOME/aio-exec`) | 0600 file in a 0700 directory owned by the user; exclusive create then rename; ownership and mode checked on read; the executor refuses to start otherwise. These are the rules of `packages/kernel/src/token.ts:22`, `:48-57`, `:73`, moved to a small shared module so the executor does not import the kernel. Never leaves the machine. A stolen key compromises the machine's standing with one host only. |
| Host key (Ed25519), one per tenant | host `<keyDir>/host-<tenant>.key`; `keyDir` defaults to a directory outside `dataDir` and outside every cwd the daemon's own in-process agents may use (phase 2: tenant `""`) | same rules; never in config; on macOS optionally a Keychain item (Q5) |
| Pinned host keys | executor `<state>/hosts/<hostKeyId>/host.json` `{hostPub, authority, tenant, machineId, successor?}` | 0600 |
| Pairing key | host memory only | a host restart invalidates outstanding codes; nothing secret on disk |

The host database holds public keys and metadata only. A stolen database or backup lets nobody authenticate.

**Same-user agents.** File modes do not protect a key from an agent that runs as the same OS user: the harness the host drives on machine M, and the in-process agents of the host daemon, can read `0600` files of their user. Phase 2 therefore:
- refuses (at policy load) any `cwdRoots` entry that equals or contains the executor's state dir, its config dir, or a configured harness config dir;
- adds those dirs to every harness's deny rules (Claude Code `permissions.deny` `Read(…)`/`Edit(…)` through the executor-owned settings; Codex sandbox writable roots exclude them). For a shell tool these rules are best effort, not a boundary;
- refuses `allowBypass: true` unless the instance also sets `acceptKeyExposure: true`, which records that an unattended agent can read the machine key and the policy;
- keeps the host key outside `dataDir` (above).
A real boundary needs a non-exportable keystore or a separate OS user for the executor that launches harnesses as the person; that is Q5.

### 4.2 Transcript encoding

No JSON canonicalization. `LP(b)` = 4-byte big-endian length ‖ bytes; strings UTF-8, binary raw; `u64(n)` = 8-byte big-endian. Binary fields in JSON frames are base64url without padding.

```text
T = LP("aio-exec/1") ‖ LP(purpose) ‖ LP(cbMode) ‖ LP(cb) ‖ LP(authority) ‖ LP(tenant)
  ‖ LP(hostPub) ‖ LP(machinePub) ‖ LP(nH) ‖ LP(nE) ‖ LP(eH) ‖ LP(eE) ‖ LP(instanceId)
```

- `purpose`: `"connect"` or `"enroll"`.
- `cb`: `exportKeyingMaterial(32, "EXPORTER-Channel-Binding", <empty>)` in `tls-exporter` mode, else empty. Node: the client reads it at `upgrade` from `res.socket`, the host from `req.socket`; Go: `tls.ConnectionState.ExportKeyingMaterial`.
- `authority`: `scheme://host:port/executor/<hostKeyId>`, normalized as in §2.2, as dialed by the executor and as configured in `publicUrl`; a mismatch fails.
- `eH`, `eE`: X25519 ephemeral public keys in `loopback` and `sealed` mode, else empty.

Every signature starts with its own role label, so no signature is valid in another context, and `cbMode`, `purpose` and the version are signed, so a downgrade is detected.

### 4.3 Pairing (enrollment)

1. **Code.** `aio executor pair box-a [--tenant T]` prints a single-use code valid 10 minutes:
   `aioe1.<codeId 8B>.<hostKeyId>.<secret 20B>` (base32). The host keeps `K = HKDF-SHA256(ikm=secret, salt="aio-exec/1 pair", info=hostKeyId, 32)` and the name `box-a` in memory under `codeId`.
2. **Enroll.** `aio-exec enroll <code> --host wss://host.example:7443/executor/h_…` generates the machine key for that host, dials, receives `challenge{purpose:"enroll"}`, checks that `hostPub` hashes to the `hostKeyId` in the code (this pins the host key without PKI), then sends:

   ```json
   {"t":"enroll","v":1,"codeId":"q3m…","name":"box-a","machinePub":"…","nE":"…","instanceId":"i_…",
    "mac":"<HMAC-SHA256(K, LP(\"aio-exec/1 enroll-executor\") ‖ P)>",
    "sig":"<Ed25519(skE, LP(\"aio-exec/1 enroll-executor\") ‖ P)>"}
   ```

   `P = T ‖ LP(codeId) ‖ LP(name)` with `purpose = "enroll"`.
3. **Host check.** The host burns `codeId` first, whatever the outcome, then checks the MAC, the signature and the nonce, inserts the machine as `pending` under the name from the code record (the frame's `name` is only checked to match), and answers:

   ```json
   {"t":"enrolled","v":1,"machineId":"m_…","state":"pending",
    "mac":"<HMAC(K, LP(\"aio-exec/1 enroll-host\") ‖ P)>","sig":"<Ed25519(skH, LP(\"aio-exec/1 enroll-host\") ‖ P)>"}
   ```

   The executor checks both, writes `host.json`, and closes.
4. **Approval.** Both sides compute `SAS = base32(SHA-256(LP("aio-exec/1 sas") ‖ hostPub ‖ machinePub))[0:8]` as `xxxx-xxxx`; the executor prints it. The owner runs `aio executor approve box-a --sas xxxx-xxxx`, typing what the executor printed (the console asks for it the same way); a mismatch refuses. Until then, `connect` answers `denied{pending}`. Pending machines expire after 24 h.
5. **A second redemption.** A later `enroll` with a burnt `codeId` marks the pending machine of that code `contested`; a contested machine cannot be approved (the owner pairs again). The host answers the second executor `denied{code_used}`, and the executor prints "code already used: do not approve this machine; pair again". So an attacker who redeems a leaked code first cannot be approved by mistake: the real executor's attempt contests it, and approval needs the SAS shown on the real machine.

The secret has 160 bits of entropy, so the MAC cannot be brute-forced offline even by a proxy that sees it; no PAKE is needed. The MAC covers both public keys, so a relay cannot substitute its own executor key. The code is single-use and short-lived: not a bearer credential.

**Out-of-band registration** (first increment, and for operators who prefer it): `aio-exec keygen --host h_…` writes the machine key and prints its public key; on the host `aio executor add box-a --pub <file> [--tenant T]` inserts it approved (the act of adding is the approval). `aio-exec trust-host --url wss://…/executor/h_… --pub <file>` pins the host key. No code, MAC or SAS is involved; the connect handshake is the same.

### 4.4 Connect handshake (every link)

```text
E dials wss://host.example:7443/executor/h_…
H→E  challenge   (hostPub, nH, cbMode, authority, tenant[, eH])   key chosen by the path's hostKeyId
E→H  auth        (machineId, machinePub, nE, instanceId[, eE], sigE)
H→E  welcome     (sigH, hostEpoch, linkEpoch, limits)      or denied
```

```json
{"t":"challenge","v":1,"purpose":"connect","hostKeyId":"h_…","hostPub":"…","tenant":"",
 "authority":"wss://host.example:7443/executor/h_…","nH":"<32B>","cbMode":"tls-exporter"}
{"t":"auth","v":1,"machineId":"m_…","machinePub":"…","nE":"<32B>","instanceId":"i_…",
 "sig":"<Ed25519(skE, LP(\"aio-exec/1 executor\") ‖ T)>"}
{"t":"welcome","v":1,"hostEpoch":42,"linkEpoch":7,
 "limits":{"maxFrame":2097152,"window":{"events":512,"bytes":8388608}},"features":["blobs","mcp","fs"],
 "sig":"<Ed25519(skH, LP(\"aio-exec/1 host\") ‖ T ‖ LP(SHA-256(W)))>"}
{"t":"denied","v":1,"reason":"auth_failed"}
```

`W` is the `welcome` object without `sig`, encoded as `LP(u64(hostEpoch)) ‖ LP(u64(linkEpoch)) ‖ LP(limits as UTF-8 JSON exactly as sent) ‖ LP(features joined by ",")`; the executor hashes the bytes it received for `limits`, so no canonicalization is needed. Limits and features cannot be changed by anything between the two ends.

Host checks before `welcome`: `machinePub` is the current key of an approved, unrevoked `machineId` in this tenant; `nH` was issued on this socket, is unexpired and unused (then burnt); `cbMode` is the listener's; `cb` is this socket's; `authority` is `publicUrl`; `sigE` verifies. `denied{pending|revoked}` is sent only after `sigE` verifies, so it reveals nothing to someone without the key.

Executor checks: `hostPub` equals the pinned key (or chains to it, §4.6); `authority` is the URL it dialed; it accepts `loopback` only when both addresses are loopback; `sigH` verifies over its own `cb`. It sends nothing else before `welcome` verifies.

**`hostEpoch` fence.** Every session command carries `he` (§5.1). The executor remembers the highest `hostEpoch` it has verified per host and refuses lower ones with `stale_host_epoch`. A host process that has not died yet cannot drive bindings a newer process took over. The host writes its incremented `hostEpoch` with a durable commit (§6.3 barrier) before it sends any `welcome`. If the host's value was nevertheless rolled back (restore from backup), the executor, after verifying `welcome`, closes with `bye{reason:"stale_host_epoch", seen:<n>}` and the host shows it on the machine's status; a person clears it on the executor with `aio-exec accept-host-epoch h_… <n>`, or on the host with `aio executor bump-epoch <n>` above the executor's reported value. Nothing clears it automatically.

Properties:
- Mutual authentication; no reusable secret on the wire.
- A recorded `auth` fails on any other connection: `nH` and `cb` differ. `nE` keeps the host from being used as a signing oracle. No clocks.
- A man in the middle terminating TLS sees two different exporter values; neither signature verifies.

### 4.5 Revocation

- `aio executor revoke box-a` sets `revoked_at` and, in the same call, closes the machine's live link in the registry with 4403 and refuses every outbound command for it. Every inbound frame of an authenticated link also checks that the machine key is still current through a cache, the pattern of `BackendKeys.current` (`packages/kernel/src/backends.ts:118`), as a second line.
- Effects on the host: running turns settle `ambiguous executor_revoked` (§8); queued inputs of sessions pinned to the machine are rejected `machine_revoked` with their reply route (IN-1, `INVARIANTS.md:83`).
- On the executor: after `denied{revoked}` it interrupts and closes that host's bindings (§3). `aio-exec forget-host h_…` deletes the pin, the machine key, the bindings and the journal of that host. `aio-exec distrust-host h_…` does the same and also records the host key (and its successors) as refused, so a later chain or re-enroll with it fails.

### 4.6 Rotation

- **Machine key**, on a live link: `{"t":"key.rotate","newPub":"…","sigOld":"Ed25519(old, LP(\"aio-exec/1 rotate\") ‖ LP(machineId) ‖ LP(newPub) ‖ LP(nH))","sigNew":"Ed25519(new, same with LP(oldPub))"}`. The host replaces the key in one transaction (`machineId` unchanged) and answers `{"t":"key.rotated"}`; only then does the executor rename the new key file into place. A crash in between: the executor tries the new key, then the old one, at the next connect. The host refuses `key.rotate` while a different `instanceId` of the machine was seen in the last 10 minutes, at most one rotation per machine per 24 h, and notifies the owner (audit row and one daemon warn line) on every rotation, so a stolen key cannot quietly lock out the real executor.
- **Host key**: `aio executor rotate-host-key` pushes `{"t":"host.key","newPub":"…","sigOld":"…"}` to connected executors, which record it as the pin's single `successor`. The old key is kept for 7 days; meanwhile `challenge.chain:[{pub, sigPrev}]` lets an executor that was offline walk from its pin. An executor accepts exactly one successor per pinned key: a chain or `host.key` naming a different successor is refused, the host is marked `denied` locally, and the executor raises an alarm (status, log, audit) until a person runs `aio-exec trust-host` or `distrust-host`.
- **Rotation is not a remedy for a stolen host key.** A thief holding the old key can sign a successor too. If the host key may be compromised: `aio-exec distrust-host h_…` on every executor, a new host key, and pair again.

### 4.7 Executor policy: the executor is the authority

A host, or anyone holding its key, can drive every executor that trusts it; by design it can run an agent there. The executor's own policy file bounds what it can be told to do:

```jsonc
// ~/.config/aio-exec/config.json  (or $XDG_CONFIG_HOME/aio-exec/config.json)
{
  "hosts": { "h_…": { "url": "wss://host.example:7443/executor" } },
  "harnesses": {
    "claude": { "use": "claude-code", "configDir": "~/.claude",
                "profiles": { "default": { "…": "native ClaudeProfile" }, "restricted": { "…": "…" } },
                "allowBypass": false, "localApproval": ["Bash(rm *)"] },
    "codex":  { "use": "codex" }
  },
  "cwdRoots": ["~/work"], "defaultCwd": "~/work",
  "env": { "GH_TOKEN": "env:GH_TOKEN" },            // resolved here, never sent
  "journal": { "maxBytes": 268435456, "reserveBytes": 33554432 },
  "limits": { "maxBindings": 32, "maxConcurrentHarnesses": 4 },
  "allowNativeDecisions": false, "allowForeignResume": false,
  "blobCacheMax": 1073741824, "mcpRelay": true
}
```

**Open arguments are built, not forwarded.** The bridge's dispatcher hands every field of an `open` frame to the adapter (`harness/jsonl-bridge/src/serve.ts:216`, `:224`), and the Claude Code adapter layers per-open `options.env` over its config env (`harness/claude-code/src/adapter.ts:171`, `:245`), lets per-open `options.profiles` win over configured ones (`:202-204`) and spreads `options.sdk` (MCP servers `:248`, hooks `:288`, the rest `:330-360`). So the executor never passes a host body through. It builds `HarnessOpenArgs` from its policy (binary, config dir, env, profiles, MCP = its own relay) plus exactly these host fields: `run.model`, `run.effort`, `run.profile` (a *name*, looked up in the executor's own `profiles`), `instructions`, `disallowedTools`, `isolatedPosture`, `cwd`, `resume`, and per adapter kind a closed `options` allowlist written in `exec-wire.ts` (phase 2: empty for both kinds). A body that carries any other field, including `env`, `mcp.url`, `mcp.token`, `options.env`, `options.profiles`, `options.sdk`, `options.mcp*`, `options.bypassModels`, is refused `field_refused` naming the field; nothing is silently dropped.

| The host may | The executor checks |
|---|---|
| Name a harness by its executor-local name | It is in `harnesses`. The host never sends a binary path, config dir, settings, plugins, MCP servers or hooks. |
| Send a cwd | Lexically normalized, then checked against `cwdRoots` *before* any filesystem call; then `realpath` checked again. Anything outside gets one error, `cwd_refused`, whether or not it exists. |
| Send profile, model, effort, instructions, `disallowedTools`, `isolatedPosture` | The profile name is one of the instance's `profiles` (the native settings come from policy only); a bypass profile needs `allowBypass` (and `acceptKeyExposure`, §4.1); `disallowedTools` and `isolatedPosture` can only restrict. Checked on `open` **and** on every `startTurn`/`steer` `run`, since Claude Code switches profile per turn (`harness/claude-code/src/session.ts:566`). |
| Resume a native session | Only a native id this executor created for that `bid` (index in the journal, kept through compaction), unless `allowForeignResume`. Else `resume_refused`. |
| Answer a request (`respond`) | See "Approval answers" below. |
| Open bindings | At most `maxBindings` per host and `maxConcurrentHarnesses` live harness processes; beyond that `limit_reached` (retryable). |
| Send env | Refused in phase 2 (`sessionEnv: {refused}` on the proxy, as Persona at `harness/persona/src/harness.ts:56`; `field_refused` on the executor). |
| Fetch blobs, upload files | Only refs granted to the binding; uploads only through the agent's own `send_file` (§10). |

**Approval answers are checked.** `Decision.allow_session.updatedPermissions` is `Unknown` and `native` passes a payload through (`packages/protocol/src/requests.ts:6`, `:17`); Claude Code hands `updatedPermissions` to the SDK (`harness/claude-code/src/session.ts:1726-1727`), Codex returns a `native` payload as the JSON-RPC result (`harness/codex/src/approvals.ts:220`). Unchecked, one answer could switch a session to bypass, add permanent allow rules to the person's user settings, or add `/` as a directory. The executor therefore, for every `respond`:
- refuses `native` unless `allowNativeDecisions`;
- accepts `allow_session` only when every `updatedPermissions` entry is one the harness itself suggested for that request (`suggestions`, compared structurally), with `destination: "session"`, and never of type `setMode` or `addDirectories`; otherwise it downgrades the answer to `allow_once` and records `downgraded` in the result and its audit;
- for a tool matching `localApproval`, never applies a host answer: the request waits for a person at the executor (`aio-exec approve <requestId>`, or a terminal prompt), and the host answer is recorded as `{state:"needs_local"}`.

The command set is closed (§5): there is no exec, file read or shell frame.

**Audit, both sides, never content or key material.** Host: `KernelContext.appendNative('executors:<machineId>', …)` (`packages/protocol/src/module.ts:749-753`) for `paired`, `approved` (by whom), `contested`, `connected` (address, `linkEpoch`, `instanceId`), `auth_failed`, `superseded`, `revoked`, `rotated`, `bid_mismatch` (§5.1), and every command sent (`cid`, `op`, `bid`). Executor: `<state>/audit.jsonl` (0600) with every command accepted or denied, with the reason.

### 4.8 Credentials

Handshake and frames carry no harness credentials. Claude Code and Codex sign-ins stay in their config directories on the executor and are used only by the native CLI there. `"env:NAME"` values of remote instances resolve on the executor. The inventory lists names, kinds, versions, caps and declarations, never paths that reveal credentials.

### 4.9 `sealed` mode (reserved)

For a shared host behind a TLS-terminating proxy (phase 4). `eH`/`eE` enter the transcript; `okm = HKDF-SHA256(X25519(e, e'), salt = nH ‖ nE, info = LP("aio-exec/1 keys") ‖ SHA-256(T), L = 64)`; each later frame is `AES-256-GCM(k_dir, nonce = 0^4 ‖ u64(counter), aad = LP("aio-exec/1") ‖ dir ‖ u64(counter))`; a frame that fails, or arrives out of order, closes the link.

**Integrity half (`loopback`, shipped in phase 2).** Same exchange and `okm`; each frame is sent as `{"m":"<HMAC-SHA256(k_dir, LP(dir) ‖ u64(counter) ‖ UTF-8 bytes of f)>","f":"<the frame, serialized JSON, as a string>"}`, so the MAC covers exact bytes with no canonicalization; a bad MAC or a counter out of order closes the link. Because the ephemeral keys are inside the signed transcript, an intermediary that relayed the handshake cannot produce valid frames. All primitives are standard library in Node and Go. It is our own composition of standard parts: it ships only with published test vectors and a dedicated review.

### 4.10 Threat model

| Adversary | Outcome |
|---|---|
| Passive network observer | TLS; no bearer value to steal. |
| Active network attacker, even with a forged certificate | Fails: the pinned host key and the exporter binding. |
| Operator of a TLS-terminating proxy | `tls-exporter`: cannot complete the handshake. `sealed`: can delay or drop only. During pairing: cannot learn the secret or substitute a key. |
| Stolen host database or backup | Public keys and used or expired code ids only. |
| Stolen host key file | Can pose as the host to every enrolled executor and do whatever each executor's policy allows: run agents in `cwdRoots` with the listed profiles, answer approvals within the §4.7 checks. It cannot widen policy, set env, add MCP servers or hooks, resume foreign sessions, or answer `localApproval` tools. Remedy: `distrust-host` and re-pair (§4.6). |
| Compromised executor machine | Its key for this host is lost: revoke. It cannot pose as the host or as another machine: every frame's `bid` must belong to its own machine (§5.1), its events cannot claim host or human provenance (§6.7), and relayed MCP cannot read host files (§10). It sees only its own bindings and granted blobs. |
| Prompt-injected agent on an executor machine (same OS user) | Can read the machine key, journal and policy file (§4.1): it could connect as the machine while it is away, or edit the policy. Mitigated, not prevented, in phase 2 (roots exclude those dirs, deny rules, bypass needs `acceptKeyExposure`); prevented only by Q5. |
| Agent run in-process by the host daemon (same OS user) | Could read the host key if it were under `dataDir`; it is not (§4.1). Same residual risk as above if the agent can read the user's whole home: Q5. |
| Leaked pairing code | Single use, 10 minutes; approval needs the SAS typed from the real machine; a second redemption contests the machine; pending expires in 24 h. |
| Console admin or holder of the host token | Can approve executors into the tenant they administer: the same power they already have; approvals are audited. In phase 4 approval is per tenant owner (§11.2). |
| Proxy or relay between the ends | `tls-exporter`: cannot complete the handshake. `loopback`/`sealed`: cannot inject, reorder or change frames, `limits` or `features` (§4.4, §4.9). |
| Denial of service on the listener | Pre-auth limits per real address and reserved slots for known machines (§3); post-auth window enforcement (§3). |

---

## 5. Frames

### 5.1 Conventions

- Every frame is a JSON object with `t`. `v` appears in handshake frames; afterwards the version is fixed by the subprotocol and `features`.
- Unknown `t` values and unknown fields are ignored, as in the bridge, so peers can add frames.
- Session-scoped frames carry `bid`; commands also carry `gen` (the lane generation), `esid` (when the host knows it), `he` (`hostEpoch`) and `n` (the per-binding command number).
- Host → executor commands: `{"t":"cmd","cid","n","op","bid"?,"gen"?,"esid"?,"he",...body}`, answered `{"t":"res","cid","ok":true,"value"?,"replayed"?}` or `{"t":"res","cid","ok":false,"error":{"code","message","retryable"}}`. Each `op` body is its own TypeBox schema in `exec-wire.ts`; it reuses only leaf schemas (`InputRecord`, `RunSpec`, `Decision`). It is **not** the bridge frame: the bridge `open` requires `sessionKey`, `generation` and a `cwd`, and its `mcp` is `{url, token}` (`packages/protocol/src/wire.ts:144-158`), none of which a host may send. The executor maps `bid` to a local session key when it calls `HarnessServer`.
- `{"t":"rack","r":{"b_51…":17}}` (host → executor) acknowledges that every result with `n ≤ 17` of that binding is durably recorded on the host; the executor may compact those results (§6.5).
- **Every executor frame is checked against its link (HX-auth).** A frame that carries a `bid` (`ev`, `eph`, `gap`, `res`, `req` of any op, and every `hello.bindings[]` entry) must name a `bid` in `module_executors_sessions` with `machine_id = link.machineId` and `tenant = link.tenant`. The first violation closes the link with 4400 and writes a `bid_mismatch` audit row; `hello` entries are checked before any outbox or cursor change. `bid`s are 128-bit random, so they cannot be guessed, but the check does not rely on that.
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
   {"bid":"b_51…","esid":"e_9…","gen":7,"lastX":1312,"he":41,"nativeId":"3f2c…","floorN":12,"maxN":19,
    "turns":[{"turnId":"turn_7a","n":18,"state":"running"}],"openRequests":["req_12"]},
   {"bid":"b_77…","esid":"e_2…","gen":3,"lastX":40,"floorN":4,"maxN":4,"turns":[]}]}
```

- `syncN`: the last value the host wrote into this journal at a SYNC (§7.1); a value lower than the host's record means the journal was rolled back.
- `floorN`: every command of the binding with `n ≤ floorN` was compacted (only after the host's `rack` covered it); `maxN`: the highest `n` the journal has seen. A command with `floorN < n` that the journal does not know provably never reached it. No clocks are compared.
- `turns` lists every turn of the binding the journal knows with `n > floorN`, with state `intent-inflight | intent-orphaned | accepted | running | completed | lost`. `intent-inflight`: this process journaled the intent and is still inside the harness call (its result follows on this link); `intent-orphaned`: the intent was written by an earlier process, so the executor has already settled it `ambiguous executor_restarted` (§7.2).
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

Other link frames: `{"t":"ping","ts":…}` / `{"t":"pong","ts":…}`; `{"t":"bye","reason":"host_stopping"|"executor_stopping"|"revoked"|"superseded"}`; `host.key`, `key.rotate`, `key.rotated` (§4.6).

### 5.3 Commands (host → executor)

| `op` | `cid` (idempotency key) | Body (own schema, §5.1) | `value` |
|---|---|---|---|
| `open` | `o:<bid>:<he>:<gen>` | `harness` (executor-local name), `cwd?` (absent: `defaultCwd`), `resume?` (native id without machine prefix), `run`, `instructions?`, `disallowedTools?`, `isolatedPosture?`, `options?` (per-kind allowlist, §4.7), `mcp?:{relay:true,tools[]}`, `esid?` (rebind) | `{esid, mode:"rebound"\|"opened"\|"rebuilt", nativeId?, adopted?}` (no absolute path is returned) |
| `startTurn` | `t:<turnId>` | `turnId`, `inputs`, `run?` | `{state:"accepted"}`; errors per §5.3.1 |
| `steer` | `s:<turnId>:<firstInputId>` | `inputs`, `expectedTurnId` | `SteerResult` (`harness.ts:116`) or `{state:"unknown"}` |
| `cancelQueued` | `c:<turnId>:<sha256(inputIds)>` | `inputIds` | as the adapter answers |
| `inject` | `j:<firstInputId>` | `inputs` | |
| `interrupt` | `i:<turnId>` | `turnId` (required: never a later turn, PR-3 `INVARIANTS.md:1036`) | `{state:"interrupting"\|"not_running"}` |
| `respond` | `r:<requestId>` | `requestId`, `decision` | `{state:"applied"\|"already_resolved"}`; error `unknown_request` |
| `close` | `x:<bid>:<he>:<gen>` | `reason` | |
| `fs.check` | `f:<n>` (not journaled) | `path` | `{ok:true, isDir}` or one error `cwd_refused` for outside, missing or unreadable alike; never a resolved path |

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

Executor order for `startTurn`: (1) known `cid` → stored answer (or wait, if in flight); (2) `run` checked against policy (§4.7) → `profile_refused`; (3) a turn of this binding still ending (interrupt sent, `turn.completed` not yet emitted) → hold the command until it ends, at most 30 s, then `busy`; a turn running with no interrupt → `busy`; (4) append `{k:"intent", bid, cid, n, turnId}` and **fsync**; (5) call `session.startTurn` (bounded); (6) journal the result and answer.

#### 5.3.1 Error codes and what the lane sees

With `dispatch:"durable"` the lane's `turn.started` is in the log before the executor answers (§6.2), so the lane's own failure path (`lane.ts:1595-1600`, `input.rejected start_failed` with no card) cannot run. The proxy maps every answer:

| Op | Code | Retryable | Proxy emits | Lane outcome |
|---|---|---|---|---|
| `startTurn` | `busy`, `stale_binding`, `stale_gen`, `limit_reached`, `start_failed` (adapter threw before any intent effect), `profile_refused`, `field_refused` | `busy`, `stale_*`, `limit_reached`: yes; others: no | `turn.completed{status:"failed", error:{code, retryable}}` | retryable: inputs requeued once (IN-2, `lane.ts:1860`); else rejected with the code |
| `startTurn` | `busy_buffer_full` | yes | the same `failed` turn; the away gate then reports `away` (`buffer_full`) until `hello`/status says `ok`, so nothing starts in between | inputs requeued once, then wait in the host queue |
| `startTurn` | `{state:"unknown"}` | no | `turn.completed{status:"ambiguous", error:{code:"executor_restarted"\|"adapter_timeout"}}` unless the executor's replay already carries it (turn fence, §6.7) | §8 |
| `open` | `cwd_refused`, `harness_unknown`, `profile_refused`, `field_refused`, `resume_refused`, `limit_reached` | `limit_reached` only | the open throws `{code, retryable}` | as today: `start_failed` before `turn.started`, or `failed` turn if the open happened inside a durable dispatch |
| `steer` | `not_steerable`, `stale` | — | nothing; the proxy un-steers the inputs (§9.3) | inputs go back to the queue as never dispatched |
| `steer` | `{state:"unknown"}` | no | the proxy marks the turn so its end is forced to `ambiguous steer_unknown` (§9.3) | §8 |
| `respond` | `unknown_request`, `already_resolved`, `downgraded`, `needs_local` | — | one `notice` (detail) | none; RQ-1 unchanged |
| `interrupt` | `not_running` | — | nothing | the turn ends by its own events |
| any | `stale_host_epoch` | no | the link is superseded (§4.4) | none |

`denied` reasons: `auth_failed` (also unknown machines), `pending`, `revoked`, `contested`, `code_used`, `duplicate_key`, `rate_limited`.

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
- `eph` (deltas and every `durability:"ephemeral"` event) has no `x`, is never journaled, and is dropped while not live or under socket backpressure; `lossy:true` marks the first one after a drop. Final text arrives in `item.completed`.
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

- **Storage.** `<state>/hosts/<hostKeyId>/journal/seg-<n>.jsonl`, append-only, ≤ 16 MiB per segment. Records `k`: `bind {bid, esid, gen, harness, cwd, nativeId}`, `native {bid, nativeId}` (the resume index, §4.7), `child {bid, esid, pid, pgid}`, `ev {bid, x, cls, e}`, `gap {…}`, `intent {bid, cid, n, turnId, pid}`, `res {bid, cid, n, ok, value|error}`, `turn {bid, turnId, state}`, `ack {bid, x}` and `rack {bid, n}` (hints; the authoritative values come from `resume`), `sync {syncN}`, `forget {bid}`. A segment whose events are all acked and whose live `bind`, `native`, `child`, `turn` and un-racked `res` records were copied forward is deleted. At start the executor scans the journal to rebuild per binding `lastX`, open intents, `floorN`, unacked ranges and harness children. Plain JSONL, so a Go executor reads the same files. Blob cache files are named by `sha256` only, never by a host-sent `name`.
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
| `session.bound` | the proxy updates the binding's `esid` (§5.3) |

"Settled" is read from the log itself: a turn is settled once the session's log holds its `turn.completed` (whoever wrote it: the replay, the proxy's `executor_unreachable`, or a §5.3.1 failure). The proxy keeps the set of settled turn ids of its session, loaded from the log at `open` and re-checked against the log (synchronous read) before it yields any turn-scoped event, so the fence survives a host restart without a second table that could disagree with the log. HC-1 (`INVARIANTS.md:1066`): a turn ends once.

---

## 7. Resume after a drop, host restart, executor restart

### 7.1 Host state machines

Per machine:

```text
NEVER_SEEN ──auth ok──► SYNCING ──resume sent, outstanding resent──► LIVE ──drop / 45 s silence──► AWAY
                           ▲                                                                       │
                           └──────────────────────────────auth ok──────────────────────────────────┘
any ──revoke──► REVOKED
```

On `hello` (SYNCING), per binding the host knows:

0. Every `hello.bindings[]` entry is checked against the link's machine and tenant first (§5.1); one mismatch closes the link before anything changes.
1. **Wiped or rolled back.** The executor's journal is not the one the host last synced with when any of these holds: `hello.jid` differs from the cursor's `jid`; `hello.syncN` is lower than the host's stored `syncN` for the machine; or for some binding `lastX < applied_x`. Then every turn of the machine whose outbox row is `sent`, `accepted` or `running` settles `ambiguous executor_reset` (never resent); cursors reset to the new journal (checkpoint written at once); `jidKnown:false`. A rolled-back journal could otherwise make the host resend a turn it already ran ("not listed") or drop the executor's new events as duplicates of old `x` values.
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
START ─lock, load key, scan journal─► OFFLINE ─dial─► AUTH ─welcome─► SYNC ─resume─► LIVE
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

- **Graceful stop.** The proxy has `detach`, so the lanes detach (`gateway.ts:5253`); the `executors` module sends `bye{host_stopping}` and closes. Nothing on the executor is closed or interrupted. Today `Lane.detach` (`lane.ts:897`) calls `stopTimers` (`:916-926`), which calls `rejectQueue()` (`:923`, `:962`): queued inputs are rejected `lane_closed: gateway stopping` on every graceful stop. For lanes whose adapter declares `keepsQueue`, `detach` skips `rejectQueue`; their admissions stay in the log for `restoreQueued` (§9.4). Without this, every `./upgrade` would break R5.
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
| Replayed handshake | — | fresh `nH`, different `cb` | `auth_failed` |
| Stale host process still connected | `stale_host_epoch` | link superseded | newer host owns the bindings |
| Executor state wiped (new `jid`) | — | `executor_reset` | in-flight turns ambiguous |
| Executor wiped and key lost | must pair again: new `machineId` | `aio session move-machine` (refused while a turn is open) or forget the old machine | in-flight turns `machine_forgotten` |
| Revoke mid-turn | link closed 4403 | `ambiguous executor_revoked`; queue rejected with route | — |

---

## 8. Turns of unknown outcome

### 8.1 Definition

A turn has an unknown outcome when the harness may have started it (its intent reached the executor's journal, or that cannot be ruled out) and its real end can no longer be learned.

| `error.code` | Cause | Who detects |
|---|---|---|
| `executor_restarted` | the executor ended while the turn had an intent and no end, and the harness could not adopt it | executor, from its journal at start |
| `executor_reset` | `jid` changed, the journal was rolled back (`syncN` or `lastX` behind the host), or a sent command is at or below `floorN` with no record | host, at SYNC |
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
- A long absence by itself. There is no default deadline that turns a healthy running turn into an unknown one: the default is to wait (Q3).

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
"executors": { "listen": { "host": "0.0.0.0", "port": 7443 }, "tls": { … }, "publicUrl": "wss://host.example:7443/executor",
               "trustedProxies": [], "allowLoopback": false, "keyDir": "…" },
"machines": {
  "box-a": { "whenAway": { "notify": "once", "expireAfter": "7d" }, "interruptGraceMs": 10000 }
},                                   // keys and ids live in the database (pairing), never in config
"harnesses": {
  "claude-a": { "use": "remote", "machine": "box-a", "target": "claude", "remoteCwd": "~/work/proj" }
},
"agents": { "coder": { "harness": "claude-a" } }
```

- `use: "remote"` is a harness kind owned by `harness/remote` (`HarnessModule`, `packages/protocol/src/harness-module.ts:91`; not `probeAtStart`, `:144`, so an away machine never fails the daemon's start).
- `machine` names a paired machine; `target` names a harness in that machine's policy file. All paths, binaries, sign-ins and env values live there.
- The remote working directory is the kind-owned key `remoteCwd`, a plain string the kernel never resolves; absent, the executor's `defaultCwd` applies. The common `cwd` key is refused for `remote`, because the kernel resolves it with `path()` against the host's home (`packages/kernel/src/config.ts:1053`, `:1114`, `:1479`). The executor expands `~` and checks `cwdRoots`.
- Refused for `remote`: `cwd` (use `remoteCwd`), `env` (would carry secrets), `ownProcess`, isolated-worker agents (`workerPid` is meaningless remotely), task runs (`openRunLane`) in phase 2. Validation rejects an agent whose harness and presets name different machines.

### 9.2 Storage

```sql
module_executors_machines (tenant, machine_id, name, pubkey, state /*pending|contested|approved*/, code_id,
                           created_at, approved_at, approved_by, last_seen, revoked_at, sync_n,
                           inventory_json, inventory_at, PRIMARY KEY (tenant, machine_id), UNIQUE(tenant, name))
module_executors_sessions (tenant, session_key, instance, machine_id, bid UNIQUE, esid, native_id, pinned_at,
                           PRIMARY KEY (tenant, session_key, instance))
module_executors_outbox   (bid, n, cid, op, turn_id, state, body_json, result_json, at,
                           PRIMARY KEY (bid, n), UNIQUE (bid, cid))
module_executors_cursors  (bid PK, jid, applied_x, log_seq, at)
module_executors_grants   (bid, ref, at, PRIMARY KEY (bid, ref))
```

All through `KernelContext.db` (`module.ts:786`), in the log's database; tables are created on first use, not in `start` (§12.2, the db handoff). Host and link epochs in `KernelContext.records`. Rows are never upserted across tenants: an insert that would change a row's `tenant` fails.

- **One binding per (session, instance).** The lane can switch adapters within a session (`lane.ts:1486-1492`), for example two remote targets on one machine; each gets its own `bid`, native id and cursor.

- **The pin.** Written at the first open, first value wins, like `daemon_session_agents` (`packages/kernel/src/records.ts:85`, `:142` `ON CONFLICT DO NOTHING`). The pinned machine wins over a later config change: an open whose instance now names another machine fails `machine_mismatch` (the lane records `start_failed`, `lane.ts:1599`). Only `aio session move-machine <key> <machine>` changes it, refused while a turn is open; it starts a fresh native session there.
- **Native ids.** The proxy reports `nativeId()` as `<machineId>/<native>` (as Persona, `harness/persona/src/harness.ts:142`) and strips the prefix when it passes `resume`, refusing a foreign prefix. `nativeIdOf` (`gateway.ts:3583`) and `topics.native_id` therefore never resume a transcript on the wrong machine.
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

This amends RS-6 for remote-pinned sessions only (Q2).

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
| **cwd checks** (`launch.ts:35`, `:76`; the lane fallback `process.cwd()`, `lane.ts:1506`) | host filesystem | The proxy ignores the host-side cwd and sends the instance's `remoteCwd` (or the pinned launch cwd) verbatim, or nothing (`defaultCwd`); the executor checks it against its policy at `open` (the real boundary). `launchCheck` is synchronous (`gateway.ts:2010`) and cannot await a round trip, so a per-session launch cwd for a remote session is only shape-checked at launch and enforced at `open` (`cwd_refused`, §5.3.1); `fs.check` is an optional early hint from callers that can await it (the console), away → `machine_offline` (retryable). |
| **Native transcripts and resume** | on the harness's machine | They stay there; the machine-qualified native id (§9.2) keeps resume on the right machine. |
| **Launch env, instance env secrets** | resolved on the host | `sessionEnv: {refused}`; `env:NAME` resolves on the executor. |
| **`workerPid`, isolated workers, task runs, in-agent `aio` over the local socket** | host-local | Refused or absent for remote in phase 2; an executor-side relay of the read-only `aio` commands is later work. |
| **Ephemeral turns (titles)** (`gateway.ts:3481`, cwd falls back to the host's) | host cwd | Run on the executor through the proxy (open, startTurn, close) with the machine's `defaultCwd`; skipped while the machine is away. The host never calls a provider. |
| **Harness credentials** | — | Never on the wire, never read by the host. |

---

## 11. Room for later phases

### 11.1 Phase 3: observe-only executor mode

- `hello.inventory[].mode: "observe"` plus `hello.observed[]`: native sessions the executor sees passively (`{nativeId, harness, cwd, startedAt, live, input:"none"|"native-queue"}`), parsed from transcripts or terminal panes.
- A new executor frame `{"t":"announce","esid":"…","harness":"claude","native":{"nativeId":"…","cwd":"…"}}` proposes a session; the host maps it to a key such as `observe:<machineId>/<native>`, pins the machine, and answers `cmd open {observe:true}`. Only sessions the person opted in on the executor are listed or announced (observed native ids would otherwise be resumable targets, §4.7), and the host caps announcements per machine.
- Turns started outside the host carry executor-minted `turnId`s prefixed `o:`; the lane accepts them only on observe sessions (an HC-1 relaxation scoped to that mode). `startTurn` answers `observe_only`; with `native-queue`, input goes as `cmd deliver` through native dispatch (`docs/NATIVE-DISPATCH.md`) and its outcome is `queued_native`, never a host-owned turn. `respond` is unavailable.
- Journal, cursor, acks, resume: unchanged.

### 11.2 Phase 4: tenants in the host

- `tenant` is already in the signed transcript, in pairing (`--tenant`), in `challenge`, and a column on machines and sessions. Phase 2 uses `""`.
- One host key per tenant; one listener routes by the `hostKeyId` in the upgrade path (`/executor/h_…`) and answers `challenge` with that tenant's key; the path is in `authority`, so it is signed. The display hub's tenant ids map 1:1.
- Every lookup filters by the tenant of the authenticated link; primary keys already include `tenant` (§9.2); a session binds only to a machine of its own tenant (checked at pin and at open). Per-tenant quotas: machines, bindings, unauthenticated sockets, blob grants and upload bytes, announcements. Audit per tenant.
- Approval into a tenant is done by that tenant's owner, not by whoever holds the service's host token or console.
- A shared service behind a TLS-terminating proxy needs `sealed` (§4.9) and `trustedProxies` (§3).
- An executor can enroll with several hosts: state and the machine key are already per `hostKeyId`, so tenants cannot link the machine by its key. When the hosts belong to different trust domains, run one executor OS user per host: under one user, one host's agents can read the other host's journals, transcripts and blob cache.

### 11.3 Phase 5: single-binary executor

- The wire is JSON over WebSocket; the transcript is a byte layout; the crypto is Ed25519, X25519, SHA-256, HKDF, HMAC, AES-GCM and the TLS 1.3 exporter, all standard library in Node and Go. Journal and buffer are JSONL. No Node-only encoding.
- The executor's own logic is small: link, auth, journal, policy, dispatcher, blob cache, MCP relay. The heavy parts are the claude-code adapter (TypeScript Agent SDK) and the codex adapter.
- Recommendation: `bun build --compile` of `packages/executor` first, which keeps the adapters; Go only if the adapters become thin. Bun compatibility of the Agent SDK and `node:crypto` X25519/HKDF/exporter is checked in CI.
- Conformance for any implementation: transcript vectors (`packages/protocol/test/exec-vectors.json`: keys, nonces, `cb`, expected `T`, signatures, sealed frames), recorded wire transcripts (`packages/executor/test/fixtures/*.jsonl`) replayed against an implementation, and `runHarnessConformance` (`packages/testkit/src/harness-conformance.ts:85`) through the proxy.

---

## 12. Implementation plan

### 12.1 New code

| Path | Contents |
|---|---|
| `packages/protocol/src/exec-wire.ts` | TypeBox schemas for every §4–§5 frame, each `cmd` op body its own schema (leaf schemas reused, §5.1); the per-kind `options` allowlists and the refused-field list (§4.7); error codes (§5.3.1); `EXEC_SUBPROTOCOL = "aio-exec.1"`; frame lists; limits; `cid` helpers. Exported from the package index. |
| `packages/protocol/src/exec-auth.ts` + `test/exec-vectors.json` | `LP`, transcript builder, sign/verify, frame MAC (integrity half), pairing MAC, SAS, base32; `node:crypto` only |
| `packages/protocol/src/keyfile.ts` | the 0600/0700/ownership rules moved from `packages/kernel/src/token.ts:22-104`; the kernel re-imports them |
| `harness/jsonl-bridge/src/server.ts` | the transport-neutral `HarnessServer` extracted from `serve.ts:165-271` (`served`, `pump`, `dispatch`); `serveHarness` becomes a stdio wrapper with the same behaviour and the same conformance fixtures |
| `packages/executor/` (bin `aio-exec`) | `main.ts` (`keygen`, `trust-host`, `enroll`, `run`, `status`, `approve`, `forget-host`, `distrust-host`, `accept-host-epoch`, `rotate-key`), `config.ts` (policy file and its checks: roots exclude state/config dirs, profiles map, bypass rules; harness instances via each kind's own `resolve`/`create`, no kernel), `open-args.ts` (builds `HarnessOpenArgs` from policy plus the allowed host fields, §4.7), `decisions.ts` (the `respond` checks, §4.7), `link.ts` (dial, backoff, handshake, frame MAC, SYNC), `journal.ts`, `bindings.ts` (on `HarnessServer`: cids, `n`, intents, `esid`, buffer classes, child process groups), `blobs.ts`, `mcp-relay.ts`, `fs-check.ts`, `audit.ts`, `lock.ts`; a launchd / systemd unit template |
| `harness/remote/` (`@agents-io/harness-remote`) | `module.ts` (kind `remote`, schema incl. `remoteCwd`, checks), `adapter.ts` / `session.ts` (`RemoteHarness`, `RemoteSession`: outbox with `n`, pull-ack after commit and barrier, `src`, availability, `prepareTurn`/`prepareSteer`/`prepareRespond`), `filter.ts` (the proxy filter, §6.7), `feature.ts` (feature module `executors`: section, CLI `aio executor add|pair|approve|list|rename|revoke|rotate-host-key|bump-epoch`, `aio session move-machine`, `status()`, `start()` = listen, `stop()` = `bye`; `module.ts:497-535`), `listener.ts` (per-real-address limits), `registry.ts` (pairing in memory, approvals, links, supersede, AWAY timers, revocation, `bid` ownership check), `tables.ts`, `relay-host.ts` (MCP with the `path` form refused, blobs with upload limits) |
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
| Kernel handoff to a harness kind: `HarnessModuleInit.kernel?` (db and records) for kinds that declare `needsKernel`, usable from `setup`; the `module.ts:539` late-binding note amended to say `db` is usable from `setup` | `harness-module.ts:66-73`; `harness.ts:330-345`; `module.ts:539` | `RemoteHarness` reaches the executors tables without a module-level singleton; adoption (`gateway.ts:1220`) runs before `modules.start` (`:1230`); tables are created lazily on first use |
| `control resume_interrupted` | `lane.ts:1083-1084` | person-initiated continue (§8.4) |
| `SessionLaunch.machine?` | `packages/protocol/src/host.ts:155` | caller placement (§9.2) |

Docs: invariants **HX-1..HX-n** in `docs/INVARIANTS.md` (executor dials out; no bearer; the executor builds open arguments and checks approval answers; every executor frame's `bid` belongs to its link; executor events never carry host or human provenance; at-most-once start through the intent; never rerun; no durable event sent before it is on disk; class A never dropped; gapless `x`; cursor in the log row, acks after a durability barrier; every host-dispatched turn ends; IN-1 with away expiry); amendments to RS-6, FC-2 and SE-3; `docs/ROADMAP.md:34` ("跨机器守护进程互联不做": still no daemon-to-daemon, executors only); an executor section in `docs/HOSTS.md`.

### 12.3 Smallest first increment

Goal: prove the protocol end to end with two processes on one machine, with nothing that needs a build and one targeted test file that runs from source.

1. **Protocol pieces, only what the increment uses.** `exec-wire.ts` with the link frames (`challenge`, `auth`, `welcome`, `denied`, `hello`, `resume`, `ack`, `rack`, `ev`, `res`, `cmd`) and the op bodies `open`, `startTurn`, `interrupt`, `close`, plus the refused-field list (§4.7); `exec-auth.ts` with `LP`, transcript, sign/verify, frame MAC and a first vector file; `keyfile.ts`.
2. **Extract `HarnessServer`** (no behaviour change; the bridge's existing tests cover it).
3. **`aio-exec`** with `keygen`, `trust-host` and `run`; `loopback` mode with frame MACs only; journal (intent fsync, fsync before send, `n`, `res`, `rack`, `syncN`); `open-args.ts` with the closed field list. Target: a `use: "bridge"` instance on the executor pointing at `harness/jsonl-bridge/test/fixtures/fake_harness.mjs`, whose `RECORD` file is a persisted call log with pid, so "one `startTurn`" is checkable across a SIGKILL. (The testkit scripted harness cannot be imported by production `aio-exec`: testkit has role `test` in `scripts/boundaries.json`.)
4. **`harness/remote`**: loopback listener; out-of-band registration `aio executor add box-a --pub <file>` (approved by the act of adding; pairing with code, MAC and SAS comes in step 3 below); tables; `bid` ownership check; `RemoteHarness` with outbox (`n`), pull-ack after commit, `src`, the proxy filter's provenance and turn-fence rows; the kernel handoff seam.
5. **Lane seams** `dispatch: "durable"` + `prepareTurn` + the durable-dispatch catch path, one batch per `src` event, and `HarnessEvent.src`.

Proof: one file, `packages/executor/test/two-process.e2e.test.ts`, spawns the daemon side and `aio-exec` from source with the existing loader (`node --experimental-transform-types --import scripts/source-loader.mjs`, as `harness/jsonl-bridge/test/bridge-helpers.ts:14`), each with its own temporary data/state dir and an ephemeral port, and covers §13 cases 1 (executor SIGKILL mid-turn: `ambiguous executor_restarted`, one `startTurn` in the call log), 3 (SIGKILL before the intent fsync: the same `cid` resent, runs once), 6 (link cut mid-turn: resume, the turn completes, gapless `x`) and 8 (every frame duplicated: `replayed`, no duplicate rows), plus "a host sends a refused `open` field: `field_refused`". These are the agreed incremental checks; the rest of §13 waits for hosted CI.

Then, in order: (2) availability gate, `keepsQueue`/`restoreQueued` (with `detach`), notify and expiry, host-restart adoption, re-offered approvals, `prepareSteer`/`prepareRespond`, `unsteer`/`forceAmbiguous`, the durability barrier; (3) pairing (code, MAC, SAS, contested), `tls-exporter` mode, revocation, rotation, audit, approval-answer checks, `localApproval`; (4) MCP relay, blobs and upload limits, `send_file` rewrite and host-side `path` refusal, `fs.check`; (5) overflow, `gap`, backpressure, window enforcement; (6) `SessionLaunch.machine` for a caller that picks the machine, the real chat; (7) `resume_interrupted`; (8) `sealed` if Q1 says so.

---

## 13. Test and proof plan

Where tests run: on this development machine only the agreed incremental checks (targeted tests of the new packages); the full suite and the fault suite run in hosted CI once the owner allows pushing.

**Unit.** Frame schemas round-trip and reject. Transcript vectors: wrong `cb`, reused nonce, wrong authority, swapped role labels, `cbMode` downgrade, unknown `cbMode`, a changed `welcome.limits`/`features`, a forged or reordered MACed frame all fail. Pairing: burnt code, expiry, MAC over a substituted key, second redemption → `contested`, approve with a wrong SAS refused. Journal: crash simulated by truncating mid-record and rescanning; compaction only below `rack`; `floorN`; overflow drops whole never-sent class-B items and writes in-place `gap`s around kept class-A events, class A never dropped; the reserve leads to `busy_buffer_full`. Dispatcher: duplicate `cid` → `replayed`; in-flight duplicate waits; intent only (earlier process) → `unknown`; no intent with the same journal → runs. **Executor policy:** a host `open` carrying each refused field (`env`, `mcp.url`, `mcp.token`, `options.env`, `options.profiles`, `options.sdk`, `options.mcp*`, `options.bypassModels`) → `field_refused`; an unlisted profile on `open` and on `startTurn` → `profile_refused`; `cwdRoots` containing the state dir → policy load fails; a cwd outside roots, existing or not → the same `cwd_refused`; a foreign `resume` → `resume_refused`. **Approval answers:** `native` refused; `allow_session` with `setMode`, `addDirectories`, `destination:"userSettings"` or an unsuggested rule → downgraded to `allow_once`; `localApproval` tool → `needs_local`. Outbox state machine. Cursor recovery from `src` in the log (current `jid` only). Proxy filter: forged `by`, forged `src`, reserved notice codes, events of a settled turn.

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
| 10 | Captured `auth` replayed on a new socket | `auth_failed`; audit row; no table change |
| 11 | Pairing code reused | second redemption refused `code_used`; the pending machine becomes `contested` and cannot be approved |
| 12 | Revoke mid-turn | 4403; `ambiguous executor_revoked`; queue rejected with route |
| 13 | Executor state wiped while running | `ambiguous executor_reset` |
| 14 | Journal cap 1 MiB, host black-holed, chatty turn | `gap` notice; `turn.completed` intact; beyond the cap the agent pauses |
| 15 | Two executor processes with one key (lock bypassed) | `duplicate_key` |
| 16 | Host restart with never-dispatched inputs, machine away | inputs survive and run once when it returns; expiry → `executor_away_expired` |
| 17 | Old host process still connected after a new one | `stale_host_epoch`; superseded |
| 18 | Executor B sends `ev`, `hello.bindings`, `blob.get` or `mcp` naming machine A's `bid` | link closed 4400; `bid_mismatch` audit; A's session unchanged |
| 19 | Relayed `send_file{path}` from the executor, bypass turn | refused; no host file read |
| 20 | Executor journal restored from an older copy (lower `syncN`, `lastX < applied_x`) | `ambiguous executor_reset`; nothing resent; new events not dropped as duplicates |
| 21 | Person interrupts while away, grace passes, executor returns and replays the real end | one `turn.completed` for the turn; one `continuity` notice |
| 22 | Executor answers `busy`/`stale_binding` to a host-dispatched `startTurn`; and an executor that never answers | turn ends `failed` retryable, inputs requeued once; deadline then resend of the same `cid` |
| 23 | Host crash between steer admission and send; between `request.resolved` and `respond` | steer delivered at most once; the logged decision is the one applied |
| 24 | Graceful host restart (`./upgrade`) with inputs queued, machine away | inputs not rejected; run once when it returns |
| 25 | Host power loss simulated by dropping un-synced WAL frames after an ack | no acked event missing from the log (barrier) |
| 26 | Executor SIGKILL with a live Claude CLI child | child killed at START before the rebuild resumes |
| 27 | Blob upload beyond 30 MiB, 5 concurrent uploads, window exceeded | refused / link closed 4429; host memory flat |

**Real proof.** On the development daemon, a `remote` instance pointing at a second `aio-exec` process on the same machine, driving the real Claude Code harness with that machine's own sign-in (the host never sees it). A real chat from a display's web client, then cases 4 and 6 by hand. Across two machines if one is reachable: the second machine dials the host's listener with `tls-exporter` (direct TLS), or as Q1 decides when a proxy is in between.

---

## 14. Open questions for the owner

1. **Q1. Link security through a TLS-terminating proxy.** Direct TLS to the daemon (`tls-exporter`) needs no new cryptography. If a second machine can only reach the host through a reverse proxy or tunnel that terminates TLS, choose one: (a) ship `sealed` mode (§4.9) first, our own composition of standard parts, with test vectors and a dedicated review; (b) require direct TLS (a port forwarded to the daemon's listener). A mode that trusts the proxy is no longer offered: after the handshake anyone controlling the proxy could inject `startTurn` or approval answers (review M4).
2. **Q2. RS-6 for remote sessions.** Confirm the amendment of decision 13: inputs queued for a session pinned to a remote machine survive a host restart (§9.4) instead of being rejected `host_restarted`. Local sessions keep today's rule.
3. **Q3. Away defaults.** A running turn on an unreachable machine waits with no deadline (unknown only when a person stops it); queued inputs expire after 7 days; the sender is told once per away period. Change any of these?
4. **Q4. Listener exposure.** For a second machine: the bind address and port of the executor listener, and the certificate files it serves.
5. **Q5. Keys readable by same-user agents.** An agent the host drives on a machine, and the daemon's own in-process agents, run as the same OS user as the key files (§4.1). Phase 2 mitigates (roots exclude key and policy dirs, deny rules, bypass needs `acceptKeyExposure`, host key outside `dataDir`) but does not prevent a determined agent from reading a key. Choose: (a) accept that for phase 2 (the default in this design); (b) store the machine key and the host key in a non-exportable keystore (macOS Keychain item limited to the `aio-exec` / daemon binary; TPM on Linux), which adds per-platform code to the executor; (c) run `aio-exec` as a separate OS user that launches harnesses as the person, which needs privileged setup on each machine.

## Review notes

Three reviews (security, failure recovery, implementability) were checked against this document and the code at the cited lines; the core packages are identical between `fc50a65` and the current checkout. Every finding was accepted; none was rejected outright. Where the fix differs from the reviewer's proposal, it says so.

**Changed the design:**
- *Executor authority* (security H1, H2, M7; implementability M3): open arguments built from policy plus a closed field list, refused fields error out; profiles map lives in the executor policy and `run.profile` is checked per turn; approval answers checked (`native` off, `allow_session` limited to the harness's own suggestions with `destination:"session"`, `localApproval`); resume only of natively created ids. §4.7, §5.3, §13.
- *Link binding and provenance* (security H3, M1; failure-recovery 11b; implementability M6): every executor frame's `bid` checked against the link; 128-bit `bid`; the proxy filter rebuilds `src`, `by`, reserved notices and `usage`, and drops duplicate `turn.started`/`turn.adopted`. §5.1, §6.7.
- *Host MCP* (security H4): `send_file{path}` refused host-side for relayed bindings; no host cwd; only per-binding tools. §10.
- *Keys and same-user agents* (security H5, M6): one machine key per host; host key outside `dataDir`; roots exclude key and policy dirs; deny rules; `acceptKeyExposure`. The keystore / separate-user part became Q5 because it is a deployment choice.
- *Pairing, rotation, transport* (security M2, M3, M4, M5, L1, L2): SAS typed at approval, name from the code record, `contested`, 24 h expiry; one successor per pinned host key, 7-day grace, `distrust-host`, compromise means re-pair; revoke closes links at once and the executor closes the revoked host's bindings; rotation guarded; `welcome` signed whole; `loopback` carries frame MACs and unknown `cbMode` is refused (Q1 option "trust a proxy" removed); pre-auth limits per real address with reserved slots.
- *Resource limits* (security M8): upload size, count, idle and quota limits; window enforced by closing the link; `maxBindings`, `maxConcurrentHarnesses`; announce quota.
- *Tenants* (security M6): `hostKeyId` in the upgrade path and `authority`; tenant in primary keys; approval by tenant owner.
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
