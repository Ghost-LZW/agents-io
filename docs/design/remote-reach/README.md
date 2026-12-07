# Remote Agent Reach Over the Executor Link

> Status: Implemented (`agent.rpc`, `HX-12`). Supersedes the deferred "in-agent `aio` over the local socket" item in [`../host-executor/README.md`](../host-executor/README.md#10-what-does-not-cross-the-wire-and-what-to-do). Host MCP remains deferred and loopback-only (`SE-3`).

---

## 1. Scope & Current Behavior

### 1.1 Supported `aio` CLI Surface

Host-launched remote sessions (both headless and pane-hosted) receive `AIO_SOCKET` and `AIO_SESSION_PASS` from the executor and can invoke agent coordination commands over the local `0600` reach socket (`reach.sock`). The executor's standalone `aio` launcher (`packages/executor/src/main.ts` -> `reach-cli.ts`) speaks the exact same flat JSONL client protocol as `@agents-io/daemon`'s `aio` CLI (`packages/daemon/src/cli.ts`), so agents do not need `@agents-io/daemon` installed on the remote host.

| `aio` Subcommand | Local Host Session | Remote Headless (`open` / `own-process`) | Remote Pane (`LaunchPlan.env`) | Hand-Opened Observed Session |
|---|---|---|---|---|
| `aio whoami` | Allowed (`scope: "session"` or `"owner"`) | Allowed (`scope: "session"`) | Allowed (`scope: "session"`) | `unauthorized` (exit `77`, no token) |
| `aio tell` | Allowed (stamped `from = S`) | Allowed (stamped `from = S`) | Allowed (stamped `from = S`) | Refused (`unauthorized`, `77`) |
| `aio ask` | Allowed (stamped `from = S`, `{ session: S }` waiter) | Allowed (same) | Allowed (same) | Refused (`unauthorized`, `77`) |
| `aio listen add/status/stop/next/wait/consent/timer` | Allowed for `target === S` | Allowed for `target === S` | Allowed for `target === S` | Refused (`unauthorized`, `77`) |
| `aio wait` | Allowed (session waiter `{ session: S }`) | Allowed (same) | Allowed (same) | Refused (`unauthorized`, `77`) |
| `aio schedule add/list/remove` | Allowed for self turn only (`SC-3`) | Allowed (same) | Allowed (same) | Refused (`unauthorized`, `77`) |
| `aio notify` / `aio requests` / `aio answer` | **Refused** for session token (`forbidden`, `77`); allowed for untokened owner | **Refused** (`forbidden`, `77`) | **Refused** (`forbidden`, `77`) | Refused (`unauthorized`, `77`) |
| `aio sessions` / `new` / `close` / `archive` / `host.*` | **Refused** for session token (`forbidden`, `77`) | **Refused** (`forbidden`, `77`) | **Refused** (`forbidden`, `77`) | Refused (`unauthorized`, `77`) |

Untokened local sockets on the daemon host continue to authenticate as the local owner with `aio whoami` reporting `{ session: null, agent: null, machine: "local", scope: "owner", isolated: false }`.

### 1.2 Plain Statement on `packages/host-mcp`

`packages/host-mcp` serves two host-local loopback HTTP MCP endpoints (`SE-3`):

1. **`HostMcpServer`** (`packages/host-mcp/src/defs.ts`, 18 tools):
   - Kernel (6): `get_channel_context`, `send_file`, `ask_choice`, `mention`, `reply_to`, `send_message`
   - Watch (3): `watch_add`, `watch_remove`, `watch_list`
   - Schedules (3): `schedule_add`, `schedule_remove`, `schedule_list`
   - Live (3): `live_join`, `live_say`, `live_leave`
   - Topics (3): `session_rotate`, `session_list`, `session_switch`
2. **`ExternalMcpServer`** (`packages/host-mcp/src/external.ts`, 9 tools):
   - `sessions_list`, `session_events`, `explain`, `channels_status`, `send_message`, `session_input`, `schedule_add`, `schedule_remove`, `schedule_list`

Setting `AIO_SOCKET` and `AIO_SESSION_PASS` does **not** bridge `packages/host-mcp` to remote machines: `mcp` remains in `EXEC_REFUSED_FIELDS` (`HX-2`), loopback MCP listeners are unreachable across machines, and `send_file{path}` / blob streaming over the executor link remain out of scope (deferred in [`../host-executor/README.md`](../host-executor/README.md#10-what-does-not-cross-the-wire-and-what-to-do)).

### 1.3 Plain Statement on Hand-Opened Observed Sessions

- **What works:** The host and other host-launched sessions (local or remote) can observe, message, `tell`, `ask`, and `wait` on an adopted observed session (`observe:<machineId>/<nativeId>`), subject to existing observe/shared-session policies (`RF-16`).
- **What does not work:** Running `aio` from inside a hand-opened process fails with `unauthorized` (`retryable: false`, exit `77`) because the executor did not launch the process, no `AIO_SESSION_PASS` was injected, and `reach.sock` refuses untokened requests. Untokened caller matching for hand-opened processes is explicitly out of scope here.

---

## 2. End-to-End Architecture

```
Remote Agent (headless or pane)
  env: AIO_SOCKET=<reach.sock>, AIO_SESSION_PASS=aios_<hostId>_<43 b64url chars>
  │  (1) `aio <cmd>` (via @agents-io/daemon CLI or @agents-io/executor launcher)
  ▼
LocalClient (flat JSONL over AF_UNIX, 0600)
  │  frame 1: { v: 1, id, type: "session.hello", token }
  │  frame 2+: { v: 1, id, type: "<op>", ...fields }
  ▼
Executor ReachServer (packages/executor/src/reach-server.ts)
  │  - deterministic AF_UNIX path (<= 99 UTF-8 bytes, lstatSync symlink check)
  │  - caps raw NDJSON line buffer (maxRequestBytes + 4096) before JSON.parse
  │  - parses hostId from token to route deterministically to dialers.get(hostId)
  │  - aborts pending RPC (sending `rpc.cancel`) if local socket closes mid-call
  ▼
Authenticated Executor WebSocket (`aio-exec.1`, feature `agent.rpc`)
  │  E -> H: { t: "rpc", id, token, op, body, deadlineMs }
  │  E -> H: { t: "rpc.cancel", id }
  │  H -> E: { t: "rpc.res", id, ok, value?, error? }
  ▼
Host ExecutorHost / HostLink (harness/remote) -> KernelContext.agentRpc
  ▼
Gateway.handleSessionRpc(token, op, body, { machineId, signal })
  │  - single enforcer shared with LocalServer (`FrameConn` session.hello lock)
  │  - SHA-256 timingSafeEqual lookup in SQLite `session_tokens`
  │  - HX-3 check: remote link requires row.machine_id === link.machineId && approved
  │  - constructs agentOrigin(S, agent) (`principal: null`, `declared: "session:" + S`)
  │  - enforces isolated/shared block + strict allow-list + SC-3 + RF-16
  ▼
KernelListen / KernelWaits / ScheduleRegistry
```

---

## 3. Token Format, Storage & Injection

### 3.1 Token Format & SQLite Table (`packages/kernel/src/session-tokens.ts`)

- Format: `aios_<hostId>_<43 b64url chars>`, matching `^aios_(h_[a-z2-7]{16})_([A-Za-z0-9_-]{43})$` (256 bits of cryptographic entropy). Embedding `hostId` allows a multi-host executor sharing one `reach.sock` to route deterministically without ever sending host A's token to host B.
- Host stores only the hex SHA-256 digest (`token_hash TEXT PRIMARY KEY`) in SQLite table `session_tokens` (`session_key`, `agent`, `machine_id`, `bid`, `esid`, `created_at`, `revoked_at`). Verification uses `crypto.timingSafeEqual` and checks `revoked_at IS NULL`.
- `HX-3`: When called over a remote executor link (`expectedMachineId !== null`), `row.machine_id` must match `expectedMachineId` and the machine must still be in `approved` state. Local host session tokens (`machine_id IS NULL`) can never be used across a remote link, and machine A's token can never be used across machine B's link.
- **Restart survival (`P0-6`)**: On a fresh non-observe `open` (`body.esid === undefined`), `ExecutorHost.send()` mints a session token in memory and attaches `reachToken` (in `EXEC_OPEN_FIELDS`, never in `EXEC_REFUSED_FIELDS`). On a host restart rebind (`body.esid !== undefined`) when `(sessionKey, bid)` already has an active token, no replacement token is minted or sent. Tokens are associated with their `esid` on `open` `res`, and cleanup pruning (above 16 tokens) never evicts the token belonging to a binding's current `esid`.
- **Revocation (`PL-11`)**: All tokens for a session/binding are revoked immediately on `session.close`, `session.archive({ close: true })`, binding `close`/`forget`, and `ExecutorHost.revoke(machineId)` — **never** on plain `session.archive({ archived: true })`.
- **Secret hygiene (`SE-2`)**: `reachToken` is never persisted in `module_executors_outbox.body_json` or executor `journal` JSONL (`openBodyOf` strips it), and `redactWireFrame` replaces `reachToken` and `rpc.token` with `"[redacted]"` before debug/audit logging.

### 3.2 Executor Persistence & `sessionEnv` Dispatch (`P0-7`)

- On fresh open with `reachToken`, `HostRuntime` writes the raw token atomically (`tmp` + `rename`, `0600`) to `<stateDir>/hosts/<hostId>/session-tokens/<bid>` (inside `0700` dir). On `mode === "rebound"`, an existing token file is **never** overwritten. Files are removed on `close`, `forget`, and `4403` revocation, and reloaded on headless `rebuild()` after executor restarts.
- `AIO_SOCKET` uses `<stateDir>/reach.sock` if its UTF-8 length is `<= 99` bytes (safe for macOS `AF_UNIX` `sun_path`), else falls back deterministically to `<tmpdir>/aio-r-<uid>-<sha256(stateDir)[:12]>/s.sock` (or `/tmp/...`), rejecting symlinks with `lstatSync` and cleaning up stale sockets only after probing returns `ECONNREFUSED`.
- Environment injection runs in `packages/executor/src/bindings.ts` after `withModel` and `withLaunchMaterial` (stripping `AIO_SOCKET`/`AIO_SESSION_PASS` from `unsetEnv`):
  1. `pane` or `declares.sessionEnv === "open"` (or omitted): merged into `args.env` (for panes, flows via `LaunchPlan.env` over `0600` `pane.sock`, never argv/shell).
  2. `!pane && declares.sessionEnv === "own-process"`: spawns a per-binding `ownProcess` with `{ AIO_SOCKET, AIO_SESSION_PASS }` merged with any resolved `modelEnv` (without placing `env` in `HarnessOpenArgs`). Note `AIO_SESSION_PASS` avoids Codex's default `shell_environment_policy` filtering on names containing `TOKEN`/`KEY`/`SECRET`.
  3. `!pane && typeof declares.sessionEnv === "object" && "refused" in declares.sessionEnv` (e.g., a shared Unix socket app-server): skips `args.env` to avoid crashing the shared adapter and logs a one-time warning; agents in shared app-server processes do not receive `AIO_SESSION_PASS`.

---

## 4. Wire Protocol, Bounds, Polling & Idempotency

### 4.1 `EXEC_RPC_LIMITS` (`packages/protocol/src/exec-wire.ts`)

| Limit | Value | Purpose |
|---|---|---|
| `maxRequestBytes` | `256 * 1024` | Max request payload bytes (plus `4096` raw NDJSON framing cap before `JSON.parse`) |
| `maxResponseBytes` | `512 * 1024` | Max host `rpc.res` payload bytes |
| `maxInFlightPerLink` | `64` | Max concurrent RPCs per executor link / reach server (`busy`, `retryable: true`) |
| `defaultDeadlineMs` | `15_000` | Server/wire budget for non-polling ops |
| `maxPollWaitMs` | `30_000` | Max single-frame server hold time for `listen.next` |
| `pollWireMarginMs` | `5_000` | Extra executor wire deadline margin (`<= 35_000` ms) |
| `clientConnectTimeoutMs` | `5_000` | `LocalClient` socket connect timeout |
| `clientRpcMarginMs` | `5_000` | Extra `LocalClient` per-request budget on bounded RPCs (excluded from streaming `subscribe`) |

### 4.2 Blocking Polls & Cancellation (`listen.next`, `aio listen wait`, `aio wait`)

- Blocking CLI commands (`aio listen wait`, `aio wait`) loop in bounded `<= 30 s` `listen.next` chunks; timeouts exit `124`.
- `ListenManager.next` supports optional `child?: string` so `aio wait <child>` never claims unrelated children's `session` items.
- Aborting before claim (client disconnect -> `rpc.cancel`, WS close, or deadline expiry) leaves all items `pending` in SQLite. Note: if the WebSocket link drops **after** `claimBatch` commits `state = 'delivered'` and **before** `rpc.res` reaches the executor (`P1-6`), those claimed items are already marked delivered, matching local Unix socket disconnect semantics after a reply write.

### 4.3 Idempotency & Replay

- `listen.add`, `listen.timer.add`, and `wait.add` accept optional `clientId?: string` (`--id <id>` in CLI).
- SQLite `listeners` and `listen_timers` undergo an idempotent `PRAGMA table_info` + `ALTER TABLE ... ADD COLUMN client_id TEXT` migration with partial unique indexes `(target, made_by, client_id) WHERE client_id IS NOT NULL`. Deduplication runs **before** target listener/timer quota checks and before registering backing waits.
- `wait.add` derives deterministic `wt_<sha256(madeBy + '\0' + clientId)[:12]>` IDs when `clientId` is supplied, achieving crash-safe idempotency with zero schema migration.
- When `ExecutorHost` observes a machine `becameLive`, it triggers `ListenManager.retryDeferred()` so deferred wakeups/timers deliver promptly on reconnect.

---

## 5. Authorization Matrix & Error Exit Codes

All session-tokenized local connections (`LocalServer` after irreversible `session.hello` lock) and remote `ExecRpc` calls execute through `Gateway.handleSessionRpc`:

- **Isolated / shared sessions**: allow `caller.whoami` only; all other ops return `forbidden` (`retryable: false`, exit `77`).
- **Private non-isolated sessions (`S`)**:
  - `caller.whoami`: allowed (`{ session: S, agent, machine, scope: "session", isolated: false }`).
  - `listen.*`: allowed iff `target === S`; `stop`/`cancel` require `target === S && cur.madeBy === madeBy(origin)`.
  - `session.tell` / `session.ask`: `from` forced/checked as `S`, refuses shared targets (`RF-16`); `ask` forces `{ session: S }` waiter.
  - `wait.*`: allowed iff waiter is `{ session: S }` (server resolves `<id>` vs `run:<id>` without requiring `sessions`); refuses shared children (`RF-16`).
  - `schedule.put` / `list` / `remove`: rejects `action === "message"`, `action === "host"`, any `route`, and foreign `target.sessionKey` (`SC-3`); filters `schedule.list` to `target.sessionKey === S || createdBy === "session:" + S`; enforces creator-only remove.
  - All other ops (`notices.*`, `requests.list`, `command`, `sessions`, `session.create`, `host.*`, `module.*`, `tenant.*`, etc.): `forbidden` (`retryable: false`, exit `77`).

When `--json` is passed, CLI errors emit `{ ok: false, error: { code, message, retryable } }`:
- `75` (`retryable: true`): `host_unreachable`, `link_dropped`, `executor_disconnected`, `timeout`, `busy`, `limit`, `rate_limited`, `loop_guard`, `queue_full`
- `77` (`retryable: false`): `unauthorized`, `forbidden`, `shared_session`
- `124`: poll/wait timeout (`aio listen wait`, `aio wait --timeout`)
- `65`: validation / `self` / `no_waiter` / `unknown_recipient` / `bad_request` / consent errors
- `69`: no socket (`unavailable`) / older daemon
- `2`: CLI usage / `payload_too_large`
- `1`: `not_found` / `internal` / failed wait outcome (`10` for `needs_you`)
