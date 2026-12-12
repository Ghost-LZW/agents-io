# Two-Slot Updates for `agents-io` (`two-slot`)

> Status: Stage 0 Design Note (Revised)  
> Scope: `TS-1`–`TS-10`; builds directly on `survive-restart` (`docs/design/survive-restart/README.md`, `RS-3`, `RS-6`, `RS-7`, `RS-8`, `DL-1`, `DL-2`, `WN-3`, `HX-9`, `HX-11`, `HX-12`)

## Goal

Update a running `agents-io` host in place between two versioned slots (`a` and `b`) with:

- **~1 second (sub-second to ~1–2 s) channel consumer gap** per account during a planned handover, by moving cold Node.js boot, ESM module loading, and config validation **out** of the cutover window (`prewarm`).
- **Zero resource overlap**: never two SQLite writers on `log.sqlite` (or channel/tenant DBs), and never two active consumers on the same channel account — fenced by old child process **exit** plus a kernel-reclaimed data-dir lock.
- **Automatic probation and step-back**: every reversible promotion must prove health (including live channel connectivity) over a probation window (default `10m`) before `slots/current` flips; failure automatically restores the previous slot, quarantines the failed version, and preserves all live traffic written during probation.
- **Minimal surroundings**: runs identically under `systemd`, `launchd`, Docker, or Kubernetes on a single ReadWriteOnce (RWO) volume with zero native addons and zero orchestrator-specific APIs.

---

## 1. Exclusive Resources & Handover Strategy

Unlike a stateless WebSocket router that can accept connections on a shared TCP socket in two processes simultaneously, an `agents-io` host owns stateful single-writer databases and outbound single-consumer channel connections. Every exclusive resource held by one host process is inventoried below with its exact handover mechanism.

### 1.1 SQLite Databases (`log.sqlite`, Channel DBs, Tenant DBs)

**What is held today:**
- Primary host DB: `config.logPath` (default `<dataDir>/log.sqlite`, `packages/kernel/src/config.ts:1477`), opened read-write in `new Gateway()` (`packages/kernel/src/gateway.ts:938`, `packages/session/src/sqlite-log.ts:36`) with `PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;` and `busy_timeout = 0` (unset). One `DatabaseSync` handle is shared across `SqliteSessionLog`, `DaemonRecords`, `ClientOps`, `HostQueue`, `TopicRegistry`, `SessionIndex`, `RefHandles`, `DispatchStore`, `Router`, `WatchRegistry`, `WaitRegistry`, `ListenManager`, `SessionTokenStore`, `FeedDeliverer`, `ScheduleRegistry`, `Strangers`, `MailboxStore`, and `ExecutorHost` (`gateway.ts:945-1435`, `modules.ts:1154`).
- Per-channel DBs opened during `startChannels()` (`gateway.ts:4888`):
  - `http-webhook`: `<stateDir>/webhooks.sqlite` (`WAL`, `NORMAL`, `busy_timeout = 5000`, `channel/http-webhook/src/store.ts:58-68`).
  - `persona`: `<stateDir>/persona-webhooks.sqlite` (`WAL`, `FULL`, `busy_timeout = 0`, `channel/persona/src/webhook.ts:243-248`).
  - `provider`: `<stateDir>/provider.db` (`WAL`, `NORMAL`, `busy_timeout = 0`, `channel/provider/src/store.ts:58-61`).
- Per-tenant DBs (`packages/daemon/src/tenants.ts:389-403`): `<tenants.dir>/<name>/log.sqlite` and each tenant's per-channel DBs.
- **Current gap**: `Gateway` has no data-directory lock (`gateway.ts:921`, `packages/protocol/src/session-files.ts:48-50`); a second daemon fails only later at `LocalServer.listen()`, **after** opening `log.sqlite` RW and running recovery.

**Handover mechanism (`TS-1`):**
1. **Strict process-exit serialization (never two RW openers)**: The new slot's `prewarm` phase **never** opens any SQLite database. During handover, the old slot finishes `Gateway.stop()` and `tenants.stopAll()` — running `PRAGMA wal_checkpoint(PASSIVE)` and closing all `DatabaseSync` handles (`gateway.ts:11630-11640`) — releases `host.lock`, emits `released`, and calls `process.exit(0)`. The keeper **always awaits the old child's `exit` event** (with `1s` post-`released` and `15s` overall `SIGKILL` fallbacks against the old daemon's process group) before sending `activate` to the new slot.
2. **Kernel-reclaimed data-dir lock keyed to `logPath` / `dataDir`**:
   - Because `dataDir`, `logPath`, and `socketPath` are independently configurable (`packages/kernel/src/config.ts:1476-1478`) and `Gateway.start()` supports `listen: false`, `host.lock` is keyed to **`realpathSync(dirname(logPath))`** after ensuring the parent directory exists (`mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 })`, avoiding `ENOENT` on first boot before `log.sqlite` exists; skipped only when `logPath === ':memory:'`), **never** to `<socketDir>`. Two daemons sharing `log.sqlite` via different `--socket` paths or `listen: false` are therefore strictly mutually excluded.
   - **macOS 104-byte `sun_path` handling**: If `Buffer.byteLength(join(dbDir, 'host.lock')) > 103`, place the lock socket at `<tmpdir>/aio-lock-<uid>/<sha256(dbDir).slice(0,16)>.sock` (in a `0700` dir verified owned by `uid`, socket `0600`).
   - **Implementation & stale `O_EXCL` micro-lock recovery**: Uses a `0600` listening Unix domain socket (kernel-reclaimed immediately on `SIGKILL` — `connect()` returns `ECONNREFUSED` with zero stale-lock hangs). Stale-socket unlink+rebind is serialized by an `O_EXCL` micro-lock (`host.lock.acquire`, `0600`) containing `{ pid, startedAt }`: if `EEXIST`, inspect `{ pid, startedAt }` — if `pid` is dead (`process.kill(pid, 0)` throws `ESRCH`) **or** age `> 5000 ms`, unlink `host.lock.acquire` only after verifying its `stat.ino` matches the inspected file, and retry (bounded `3s`). Inside the micro-lock, probe `canConnect(lockSock)`: if alive, fail fast with `ConfigError`; if `ECONNREFUSED`, assert same UID (`assertOwned`), unlink stale socket, bind `net.Server`, record `this.ino = lstatSync(lockSock).ino`, and remove `host.lock.acquire`. On release, unlink `lockSock` only if `lstatSync(lockSock).ino === this.ino`.
   - **Pre-constructor cleanup guard**: In `Gateway.start()` (`packages/kernel/src/gateway.ts:1850-1944`), acquire `host.lock` **before** `modules.setup()` and `new Gateway(o, modules)`, wrapping both inside a `try/catch` that releases `host.lock` if setup or construction throws. Once `gw` is built, `gw` owns `host.lock` and releases it at the very end of `Gateway.stop()` **after** `hub.log.close()`.
3. **Defense-in-depth `busy_timeout`**: Set `PRAGMA busy_timeout = 5000` on `SqliteSessionLog` (`packages/session/src/sqlite-log.ts`), `channel/persona/src/webhook.ts`, and `channel/provider/src/store.ts` so concurrent read-only inspections or online `VACUUM INTO` backups never fail with `SQLITE_BUSY`.

### 1.2 Channel Accounts (Strictly One Consumer Per Account)

| Channel / Type | Inbound Mechanism | Why Overlap Fails | Handover Sequencing & Health Signal (`TS-2`) |
|---|---|---|---|
| `lark-bot` | Outbound SDK `WSClient` (`channel/lark-bot/src/adapter.ts:298-324`) | Platform splits events across concurrent WS clients; per-process `DedupWindow` isolated | Old aborts `ctx.signal` → `ws.close()` + process exit; new starts only after old exit. Wire `init.onState({ connected })` (`true` on `ws.start()` resolve, `false` with error on retry loop catch). |
| `mail` | Outbound IMAP IDLE + poll (`channel/mail/src/imap.ts:15-83`) | Two IMAP sessions duplicate mail; `MemoryMailStore` is in-memory (`adapter.ts:45`) | Old aborts → releases mailbox lock & `logout()` + process exit; new connects after old exit. Wire `init.onState({ connected })` (`true` once mailbox lock acquired, `false` on connect/IDLE error). |
| `http-webhook` | Built-in HTTP server + `webhooks.sqlite` (`channel/http-webhook/src/adapter.ts:444-523`) | Fixed port `EADDRINUSE` + shared SQLite | Old closes HTTP server (`closeAllConnections()`), drains `activeDrain`, closes `webhooks.sqlite`; new binds with bounded `EADDRINUSE` retry (~5–20 ms) and wakes dispatcher. Wire `init.onState({ connected })` on listen success/error. |
| `persona` | Outbound WS + HTTP poller + optional webhook HTTP + `persona-webhooks.sqlite` (`channel/persona/src/events.ts`, `webhook.ts`) | Duplicate Hub WS events; fixed webhook port `EADDRINUSE` | Already wires `onState`. Old closes WS (`1000`) + webhook HTTP (`closeAllConnections()`) + closes SQLite; new connects & binds with bounded `EADDRINUSE` retry after old exit. |
| `provider` | Spawned external child (`daemon` or `poll`) + `provider.db` (`channel/provider/src/runner.ts`) | Duplicate child instances & polling; shared SQLite | Already wires `onState`. Old sends `SIGTERM` → `SIGKILL` (bounded within handover close budget) & closes `provider.db`; new spawns child after old exit. |
| `jsonl-bridge` | Spawned child over stdio (`channel/jsonl-bridge/src/host.ts:120-147`) | Duplicate child connections to external platform | Already wires `onState`. Old sends `{ type: 'shutdown' }` → `SIGKILL` within handover close budget; new spawns child after old exit. |
| `mailbox` | `MailboxListener` HTTP (`0.0.0.0:7445`, probes `+9`) + outbound long-pollers (`channel/mailbox/src/mailbox.ts`, `http.ts:37-46`) | Port shift (`7446`) broadcasts address churn + conflicting pal polls + shared `log.db` | Old `modules.stop({ handover: true })` aborts pollers & `server.closeAllConnections()`. `MailboxListener.listen()` retries the primary configured `port` with bounded backoff (25 ms → 100 ms, up to 2 s) **before** falling back to `port + 1..port + span`, preventing spurious `7445 → 7446` shifts. Report bind state via `status()`/`onState`. |
| `type: "module"` | External ESM `ChannelAdapter` (`packages/kernel/src/module-channel.ts`) | Transport-dependent | Old aborts `ctx.signal` + awaits `close()` concurrently with other channels; new imports ESM during `prewarm` (without calling `create`/`start`) and starts only after old exit. |

**Sequencing & zero-overlap rule (`TS-2`)**:
1. In `Gateway.stop({ handover: true })`, `ch.close?.()` runs **concurrently** (`Promise.allSettled`, replacing the sequential `for-of` loop in `packages/kernel/src/gateway.ts:11625`), and every bounded wait uses a timeout-tracking helper (`withinTracked`) rather than silent `within()` (`gateway.ts:681-685`).
2. If any channel or module times out during drain, `Gateway.stop()` marks the drain `clean: false` with `timedOut: [...]` in `released`.
3. Every daemon child is spawned by the keeper in its own POSIX process group (`detached: true`, so `pgid === child.pid`). Because `aio-hold` and `codex` unix daemons create their **own** detached sessions (`detached: true` in `hold-client.ts:360` and `unix.ts:190`), they are in **separate** process groups. Therefore, if the old daemon exits uncleanly (`clean: false`) or misses its drain deadline, `process.kill(-old.pid, 'SIGKILL')` guarantees that the old daemon **and any non-detached hung child (`provider`, `jsonl-bridge`, `executors.local`)** are dead before `activate` is sent — while leaving `aio-hold` and `codex` unix completely untouched.

### 1.3 Executor Links (`executors.listen`, `executors.local`, and `aio-exec`)

- **Remote executors (`ExecutorListener` on `0.0.0.0:7443`, `harness/remote/src/listener.ts`)**:
  - Today, three things break fast reconnect: (1) `ExecutorHost.stop()` (`harness/remote/src/host.ts:802-810`) closes links with WS `1000` (`'host stopping'`) and `feature.ts:468-474` immediately calls `listener.close()` (`s.closeAllConnections()` at `listener.ts:73`), tearing down TCP before `bye` / close frames flush; (2) `Gateway.stop()` calls `modules.stop()` at line `11566` **before** `runs.stop()` (up to 10 s), lane close (up to 8 s), and outbox drain (up to 5 s), while `Gateway.start()` binds `ExecutorListener` late at Step 9 (`gateway.ts:1929`), creating a multi-second gap; (3) `aio-exec`'s `Dialer` (`packages/executor/src/link.ts:289-318`) has no fast-reconnect rule for WS `1012`.
  - **Two-slot fixes**:
    1. **Module handover hooks**: Add optional `prepareHandover?(): Promise<void>` and `ModuleStopOptions = { handover?: boolean }` on `ModuleInstance.stop?(o?: ModuleStopOptions)` (`packages/protocol/src/module.ts:548`) plus matching `ModuleHost.prepareHandover()` / `ModuleHost.stop(o?: ModuleStopOptions)` (`packages/kernel/src/modules.ts:1040`).
    2. **WS `1012` flush grace**: On `handover: true`, `ExecutorHost.stop({ handover: true })` flushes acks, sends `{ t: 'bye', reason: 'host_handover' }`, calls `ws.close(1012, 'host handover')`, and waits up to **`100 ms`** (resolving early once all links emit `'close'`) **before** `ExecutorListener.close()` calls `server.closeAllConnections()`.
    3. **Cutover-boundary ordering**: In `Gateway.stop({ handover: true })` (§2.3), `executors`'s `prepareHandover()` stops `executors.local` in **Phase A** (in parallel with `runs.stop()` / lane drain, so local `aio-exec` exit never stretches the channel gap), while `modules.stop({ handover: true })` closes `ExecutorListener` in **Phase B (cutover)** right before SQLite close and exit — shrinking port `7443`'s closed window to **~200–700 ms**.
    4. **Forgiving WS `1012` fast-retry sequence**: `aio-exec`'s `Dialer` (`packages/executor/src/link.ts`) recognizes WS `1012`, resets `failures = 0`, and runs a 3-step fast jittered schedule — **`[200 ms, 400 ms, 700 ms]`** (`±20%` jitter, covering ~1.3 s of Step-9 rebind variance) — before falling back to standard exponential backoff (`500 ms`→`60 s`).
    5. **Rebind retry & durability**: `ExecutorListener.listen()` retries `EADDRINUSE` (25 ms → 100 ms, up to 2 s). `HX-9` (`AWAY_GRACE_START_MS = 90_000`), `HX-11` (`prepareRespond` + `openRequests`), and `HX-12` (`reachToken`) keep running remote turns and open requests intact.
- **Local executor (`executors.local`, `harness/remote/src/local.ts:110-187`)**:
  - Bound to the daemon child (`AIO_EXEC_WITH_PARENT: 'stdin'`) so `aio-exec` updates together with the slot (`packageExecutor`, `packages/daemon/src/exec.ts:56-74`). Headless local turns settle `ambiguous (executor_restarted)`; pane-hosted sessions (`herdr` tabs) survive in `herdr` and are re-followed via `reopenPaneSessions()` (`gateway.ts:1934`) and `reopenObserved()` (`packages/executor/src/bindings.ts:1317-1340`).

### 1.4 Host Application Connections & Scope of `host.takeover`

`host.takeover` (`packages/kernel/src/host.ts:997`) is an **in-daemon** client replacement rule, not daemon-to-daemon handover:

- **Covers**:
  1. **Single host-role slot (`HostService.host`, `packages/kernel/src/host.ts:689-709`)**: Host-token connections declaring `consumer` and/or `callouts` (`HostHello.takeover: true`, `packages/protocol/src/host.ts:405-413`) displace an existing host-role connection and re-push unacked inbound items.
  2. **Per-backend push slot (`HostService.backendPush`, `packages/kernel/src/host.ts:602-611`)**: Read-write backend-key connections with `consumer` + `takeover: true` displace only that backend's existing push connection.
- **Does NOT cover**: Non-role host-token connections (`aio run`, `aio send`, `aio tail`, `aio overview`), read-only backend observers (`host.ts:559-565`), plain client/owner/session-token connections (`aio attach`, `aio input`, `aio events`, `aio wait`, `session.hello`), `module.connect` (`aio acp`, `aio executor`, `aio mail`), executors, channels, and HTTP/MCP/AG-UI endpoints.
- **How connections survive two-slot handover**:
  1. **Stable host token**: Under the keeper, if the operator did not configure `--token-file` or `host.tokenFile`, the keeper provisions `<dataDir>/run/host.token` (`0600` via `loadOrCreateTokenFile`, `packages/kernel/src/token.ts:59-74`) and passes `--token-file` to every slot so `<socket>.token` never rotates across handovers.
  2. **Clean WS `1012` flush**: `ConsoleListener.close(reason, { handover })` (`packages/kernel/src/console-host.ts:89`, `packages/console/src/console.ts:247-254`) becomes async (`Promise<void> | void`), sends WS `1012` (`'host handover'`) on all `/ws` connections, waits up to `100 ms` (resolving early once all WS sockets close) **before** calling `ws.terminate()` and `server.closeAllConnections()`. Host apps and backend plugins reconnect immediately using the same token/key and resume from durable `HostQueue` cursors.
  3. **One-shot CLI resilience**: Combined with Phase B cutover ordering (keeping `LocalServer` open until after lane/outbox drain, so `aio.sock` outage is ~200–700 ms), `LocalClient.connect()` (`packages/kernel/src/client.ts`) retries transient `ENOENT`/`ECONNREFUSED` for up to **`3500 ms`** (50 ms → 100 ms → 200 ms → 400 ms capped) so CLI commands invoked mid-handover succeed transparently.

### 1.5 Local Unix Socket & TCP/HTTP/WS Listeners — Node.js Trade-Off Analysis

A host daemon opens up to 8+ heterogeneous listeners (`LocalServer` on `<dataDir>/run/aio.sock` + per-tenant sockets, `ConsoleServer` `127.0.0.1:7464`, `ExecutorListener` `0.0.0.0:7443`, `HostMcpServer` `127.0.0.1:0`, `ExternalMcpServer` `127.0.0.1:7465`, `AgUiEndpoint` `127.0.0.1:7466`, `MailboxListener` `0.0.0.0:7445`, and configured `http-webhook` / `persona` webhook HTTP servers). The keeper exclusively owns `<slotsDir>/keeper.sock` (`0600`).

| Option | How It Works | Trade-Offs on macOS & Linux | Decision |
|---|---|---|---|
| **A. Keeper-owned FD passing (`server.listen({ fd })`)** | Keeper pre-binds sockets and passes raw FDs to children. | (1) `libuv` raw-FD listening has `kqueue` (macOS) vs `epoll` (Linux) edge cases and breaks `LocalServer`'s inode-checked unlink (`local-server.ts:215-217`). (2) Pre-binding 8+ dynamic config/tenant/module listeners couples the keeper to `aio.config.json`, live config reloads, and `aio tenant add`, violating `scripts/boundaries.json`. (3) Still cannot overlap SQLite or outbound channels. | **Rejected** |
| **B. Keeper as L4/L7 reverse proxy** | Keeper terminates all ports/sockets and forwards to active slot. | Forces the keeper to proxy 8+ protocols (Unix JSONL, WS `/ws`, WS `/executor`, HTTP webhooks, SSE `/ag-ui`, Streamable HTTP MCP), turning a minimal supervisor into a stateful proxy SPOF. | **Rejected** |
| **C. Fast coordinated close → rebind (`closeAllConnections()` + bounded `EADDRINUSE` retry + keeper-owned `keeper.sock`)** | Keeper owns `keeper.sock` (never drops). Old daemon closes all listeners in Phase B right before SQLite close & exit (`100 ms` WS `1012` flush grace + `closeAllConnections()`). Prewarmed new daemon binds every fixed-port listener (`LocalServer`, `ConsoleServer`, `ExecutorListener`, `ExternalMcpServer`, `AgUiEndpoint`, `MailboxListener`, `http-webhook`, `persona` webhook) with a bounded `EADDRINUSE` retry (25 ms → 100 ms, 2 s cap). | (1) 100% pure Node.js 24 stdlib — identical on macOS and Linux, zero native addons. (2) Zero coupling between keeper and dynamic module/tenant listeners. (3) Rebind completes in **~50–250 ms** inside the cutover window. (4) External webhooks natively retry on TCP `ECONNREFUSED` (safer than returning `202` against a closing SQLite DB). (5) `HostMcpServer` binds ephemeral loopback port `0` and `aio-hold` Claude Code sessions refresh MCP via `query.setMcpServers()` (`RS-3`). | **Chosen** |

*(Note: `ConsoleServer.cookieName` is random per start at `packages/console/src/console.ts:203`, expiring browser login cookies across handovers; bearer host-token and backend-key `/ws` auth stay unbroken via the stable host token.)*

### 1.6 Timers & Schedules

- **Timers & Listeners (`packages/session/src/listen.ts`: `listeners`, `listen_items`, `listen_timers`, `listen_consents`, `listen_rates`)**: Old slot stops timers/sweeps (`gateway.ts:11580`) and drains `listen.idle()` (`withinTracked(..., 3000)`), leaving unfired `listen_timers` `'armed'` and pending `listen_items` `'pending'`. New slot calls `gw.listen.start()` at Step 10 (`gateway.ts:1936`), atomically firing due timers (`client_id = 'timer:' + r.id`), sweeping expired listeners, and kicking `retryDeferred()`. Wake delivery into hosted sessions stays exact-once via `WN-3` (atomic `input.admitted` + `listen_items.state = 'delivered'` + deterministic `wake:<hash>` `inputId`).
- **Schedules (`packages/session/src/schedule.ts`: `schedules`, `schedule_firing`)**: Old slot stops `schedules` first and waits `schedules.idle()` (`gateway.ts:11559-11560`). New slot calls `gw.schedules.start()` at Step 10 (`gateway.ts:1939`), idempotently re-running crashed `schedule_firing` rows (`schedule:<id>:<scheduledAt>`) and firing/skipping missed schedules per `s.missed` (`SC-1`).

### 1.7 Running Harness Processes (Per-Harness Handover Matrix)

Building directly on `docs/design/survive-restart/README.md`:

| Harness / Mode | Owns Process? | Handover Outcome | Exact Mechanism |
|---|---|---|---|
| **`claude-code` (`hold` enabled, `spawn: 'own' \| 'daemon'`)** | Detached `aio-hold` + active `claude` CLIs survive old slot (`RS-3`) | **Adopted** | Old calls `Lane.detach()` + `ClaudeCodeHarness.detach()` (saves `HoldTurnSnapshot`, flips `HoldProcessClient.killed = true`, closes socket without killing CLI). New reconnects via `reattach`, replays bounded stdout ring, emits `turn.adopted`, re-offers live requests via `initialize`, and refreshes `HostMcpServer` URL/token via `query.setMcpServers()`. *(See `aio-hold` versioning policy below.)* |
| **`claude-code` (`hold` disabled / plain stdio)** | Child of old daemon | **Cut** | `adopts = false`. Old closes lane (`preserveQueue: true`, `withdrawReason: 'host_restarted'`) + `dispose()`. New settles `ambiguous (host_restarted)`, emits `turn_cut` notice, restores queued inputs (`RS-6`), `--resume`s next turn. |
| **`codex` (`transport.kind: 'unix'`)** | Detached `codex app-server` survives old slot (`RS-2`) | **Adopted** | `adopts = true`. Old saves `TurnSnapshot` and closes WS without `turn/interrupt`. New runs `thread/resume` → `turn.adopted` + `afterResume()`, preserving turns and live server requests. |
| **`codex` (`transport.kind: 'stdio'`)** | Child of old daemon | **Cut** | `adopts = false`; `detach()` closes stdio RPC and terminates child (`harness/codex/src/harness.ts:672`). New settles `ambiguous (host_restarted)`, emits `turn_cut`, resumes thread next turn. |
| **`acp`** | Child of old daemon (`harness/acp/src/harness.ts:199`) | **Cut** | `adopts = false`. Old closes lane and disposes child (`SIGTERM` → `SIGKILL`). New settles `ambiguous (host_restarted)` and uses `session/load` next turn if supported. |
| **`remote` (remote `aio-exec` machines)** | Remote `aio-exec` survives host handover | **Adopted** | `adopts = true`, `keepsQueue = true`. Old detaches lanes and closes links in Phase B with WS `1012` (`bye{host_handover}`). New opens `RemoteSession` in `adoptRunningTurns()`, emits `turn.adopted` (`HX-9`), and reconciles when `aio-exec` fast-reconnects (`[200, 400, 700] ms`). |
| **`remote` (`executors.local` headless)** | Child of old daemon (`AIO_EXEC_WITH_PARENT=stdin`) | **Cut** | `executors.local` stops with old slot (`local.ts:177-187`). New slot spawns updated `executors.local`; `settleOrphans()` emits `ambiguous (executor_restarted)` and withdraws stale requests (`HX-11`). |
| **`observe` & pane-hosted (`herdr` tabs, local or remote)** | `herdr` owns the terminal tab process | **Kept / Re-followed** | Terminal UI survives daemon & `executors.local` stop. New slot re-follows via `reopenPaneSessions()` (`gateway.ts:1934`) and `HostRuntime.reopenObserved()` (`packages/executor/src/bindings.ts:1317-1340`). |
| **`persona`** | External Persona Hub | **Cut on host (remote session untouched)** | `PersonaHarness` detaches without interrupting the remote Hub session (`harness/persona/src/session.ts:413-420`); `adoptRunningTurns()` settles an in-flight local turn `ambiguous (host_restarted)` via `settleNow: true`, keeping `args.resume`. |
| **`jsonl-bridge` / `use: "module"`** | Adapter-dependent | **Adopted if `adopts: true` + external daemon; else Cut** | Dispatched strictly by `HarnessAdapter.adopts` and `detach()` (`gateway.ts:11592-11615`, `packages/session/src/lane.ts:969-991`). |
| **`run:*` task runs (`Runs`)** | Active task turns | **Cut (interrupted)** | `Gateway.stop()` calls `this.runs.stop()` (`withinTracked(..., 10_000)`, `preserveQueue: false`) during Phase A while `LocalServer`/`ConsoleServer` are still open so callers receive `run.ended`; stragglers settle via `runs.settleAllDangling()` + `dispatches.settleDanglingRuns()` (`RS-5`). |

**`aio-hold` (`spawn: 'own'`) versioning policy across repeated `a → b → a` slot flips:**
`harness/claude-code/src/hold-client.ts:304-352` spawns `aio-hold` detached from the launching slot's `dist/hold-daemon.js` and reuses it across restarts. In the current implementation (`harness/claude-code/src/hold-daemon.ts:397-403,649-661`), `exitGraceMs` only prunes dead workers from `this.workers`; `HoldDaemon`'s Unix socket server stays resident until explicitly stopped (`SIGTERM`/`SIGINT`, `shutdownOwnHoldDaemon()`, or host/container restart). Across repeated `a → b → a` updates, `slots/a/` may therefore be overwritten on disk while the original `aio-hold` stays running in memory. Policy: (1) `HOLD_PROTOCOL_VERSION` follows strict additive backward compatibility across adjacent releases (negotiating optional fields via `hello` rather than breaking `probeHoldDaemonPid()`); (2) if a future release ever requires a breaking `HOLD_PROTOCOL_VERSION` bump, `hold-client.ts` will spawn a version-suffixed socket (`hold-v<N>.sock`) so active workers on the older `aio-hold` drain cleanly without blocking new sessions; (3) adding idle auto-exit to `HoldDaemon` (e.g., exiting after N minutes with 0 workers) is an optional out-of-scope future enhancement, not relied upon here.

### 1.8 Open Requests (`RS-7`, `RQ-1`, `RQ-2`, `FD-5`)

- On old slot drain: detaching lanes clear timers without withdrawing active requests (preserving `snapshot.pendingRequests`); non-detaching lanes withdraw idle open requests immediately (`reason: 'host_restarted'`).
- On new slot activate: `Hub.rebuildIndex()` (`gateway.ts:1911`) seeds `Hub.where`; `Lane.rebuildContext()` restores `this.resolved`; `adoptRunningTurns()` hydrates adoptable `pendingRequests` with `confirmed = false` and **no timeout timer armed** until harness re-offer (`request_reattaching` refuses premature clicks on local bindings; `RemoteSession.prepareRespond` commits durable answers atomically while offline). Unheld requests withdraw explicitly (`by: 'runtime_cancelled', reason: 'host_restarted'`), and `FeedDeliverer.reconcileOpenRequests()` closes dead cards with `[Withdrawn]` while keeping live cards `sent`.

### 1.9 In-Flight Sends (`DL-1`, `DL-2`)

- **Planned handover drain**: Phase A of `Gateway.stop({ handover: true, outboxDrainMs: 2000 })` stops `FeedDeliverer` (bounded `1500 ms`) and calls `this.outbox.drain(outboxDrainMs)` while channels and SQLite are still open, settling normal HTTP sends cleanly to `daemon_outbound` (typically < 200 ms) so `daemon_outbox_inflight` is empty at cutover.
- **Stuck send or crash**: Any send still in flight past `outboxDrainMs` (or interrupted by `SIGKILL`) retains its `daemon_outbox_inflight` row; the new slot's Step 4 `Outbox.recoverAsync()` replays **once** only when `ChannelCaps.outboundDedup` is within `windowMs` (or idempotent `edit` with `caps.edit === true`), and otherwise settles `unknown` + idempotent `delivery_uncertain:<operationId>` owner notice (never suppressed as `mirrored`, bounded depth <= 1).

---

## 2. The Handover Sequence & Its Promise

### 2.1 Keeper State Machine

```
                      ┌───────────────────────────────────────────────┐
                      ▼                                               │
                  ┌────────┐  update(src)   ┌────────────┐            │
                  │ steady │ ─────────────► │ prewarming │────────────┤ (check/prewarm fail:
                  └────────┘                └────────────┘            │  old untouched, mark failed)
                    ▲    │                        │ prewarmed         │
           confirm  │    │ crash-loop /           ▼                   │
         (flip cur) │    │ rescue trigger   ┌──────────────┐          │
                    │    ▼                  │ handing_over │          │
              ┌───────────┐                 └──────────────┘          │
              │ probation │ ◄── new serving       │                   │
              └───────────┘                       │ new failed        │
                    │                             ▼                   │
        unhealthy / │ exit / rollback       ┌───────────────┐  ok     │
                    └─────────────────────► │ stepping_back │─────────┘
                                            └───────────────┘
                                                  │ retries exhausted /
                                                  │ irreversible failure
                                                  ▼
                                             ┌──────────┐
                                             │ degraded │ (keeper.sock stays up for
                                             └──────────┘  manual update / restore-backup)
```

States exposed in status (`SlotState`):
- `steady`: Active slot is serving and confirmed (`slots/current` points to it).
- `prewarming`: Spare slot is staged, checked (`aio host check`), and booting in standby (zero SQLite opens, zero channels, zero listeners, zero harness probes). Old slot continues serving normally.
- `handing_over`: Old slot is draining and exiting; once old PID exits, prewarmed new slot calls `activate`.
- `probation`: New slot is serving; old slot has exited; keeper polls health over `probationMs` (default `10m`) before flipping `slots/current` (unless `--allow-irreversible-migration` flipped it at cutover).
- `stepping_back`: Probation failed (or operator ran `aio host rollback`); new slot is stopped, failed version is quarantined in `keeper.json`, and a fresh process from the previous slot activates (with bounded retry: `1s → 2s → 5s → 15s`, max 3 attempts).
- `rescuing`: Post-probation watchdog detected a crash loop or sustained unhealthiness and initiated a one-shot automatic step-back to the other proven, schema-compatible slot.
- `degraded`: Neither slot could be brought up cleanly (e.g., `stepping_back` retries exhausted, or an `--allow-irreversible-migration` update failed and automatic step-back is forbidden). The keeper stays alive on `keeper.sock` so operators and agents can inspect `aio host status --json` and push a fixed `aio host update <source>` or run `aio host restore-backup`.

### 2.2 Keeper ↔ Daemon Control Protocol (`keeperProtocol = 1`)

Both keeper and daemon are Node.js (`>=24`) processes. The keeper spawns each daemon child in its own process group (`detached: true` on POSIX, `stdio: ['ignore', 'inherit', 'inherit', 'ipc']`, `AIO_KEEPER_CONTROL=1`, `AIO_SLOT=<a|b>`, `AIO_SLOT_VERSION=<ver>`, `AIO_KEEPER_GEN=<n>`). Node's built-in `ipc` (`AF_UNIX` `socketpair`) separates structured control messages from `stdout`/`stderr`, requires zero temporary socket files, and emits `'disconnect'` immediately on either side's death.

**Orphan self-drain on keeper death (`TS-8`)**: Because daemon children run with `detached: true` (so the keeper can `process.kill(-old.pid, 'SIGKILL')` without hitting `aio-hold` or `codex` unix), a `SIGKILL` / OOM kill of the keeper itself does not automatically kill the daemon child. Therefore `serve-keeper.ts` registers `process.on('disconnect', ...)`: the instant the IPC pipe breaks while not already draining, the daemon starts an automatic handover drain (`Gateway.stop({ handover: true, outboxDrainMs: 2000 })` + `tenants.stopAll(...)`) and calls `process.exit(0)` (armed with an unref'd `15s` hard `process.exit(1)` watchdog). In addition, the keeper persists `activePid` and `pending.pid` in `keeper.json` so `settle()` on keeper restart actively awaits or reaps any still-alive orphan before starting the target slot (§3.2).

**Keeper → Daemon messages:**
- `{ t: 'activate', gen }` — Old process has exited and exclusive resources are free; re-resolve live config/tenants, acquire `host.lock`, open SQLite, adopt harnesses, start channels, bind listeners.
- `{ t: 'backup', id, destDir }` — Run online `VACUUM INTO` backups of primary `log.sqlite`, per-channel DBs, and every tenant DB into `destDir` (`0700` dir, `0600` files) using the active daemon's resolved config paths.
- `{ t: 'health', id }` — Liveness/readiness probe.
- `{ t: 'drain', reason: 'handover' | 'rollback' | 'shutdown', outboxDrainMs }` — Execute Phase A (quiesce & drain) → Phase B (cutover close & SQLite checkpoint/close) → release `host.lock` → send `released` → `process.exit(0)`.
- `{ t: 'slots.sync', status: HostSlotsStatus }` — Push latest keeper snapshot so the daemon serves `host.slots.status` and `AdminStatus.slots` (and emits `slots.changed` to opted-in host-role connections) with zero IPC round-trip per query.

**Daemon → Keeper messages:**
- `{ t: 'prewarmed', gen, version, protocol, schemaVersion, minReaderVersion, dataDir, logPath, tenants: string[] }` — Node booted, ESM modules & config (plus tenant configs via `tenants.prepareAll()`) loaded and validated; parked waiting for `activate`.
- `{ t: 'backup.done', id, ok, files?: string[], error?: string }` — Result of `backup`.
- `{ t: 'serving', gen, pid, startedAt, dbMinReaderVersion, channels: Array<{ id, account, state, connected: boolean, error?: string }>, listeners: string[], handoverReadyMs }` — `Gateway.start()` and `tenants.attach()` completed; inbound traffic open. Reports the live `dbMinReaderVersion` read from `aio_schema_meta` so `keeper.json` stays authoritative on initial boot against a pre-existing DB and after `aio host restore-backup`.
- `{ t: 'healthy', id, ok, reason?, eventLoopLagMs, sqliteOk, channelsFailed: number, channelsDisconnected: number, channelsTotal: number, tenantsFailed: number }` — Response to `health`.
- `{ t: 'released', gen, clean: boolean, timedOut?: string[], drainedMs, channelsClosedAt }` — Drain complete; daemon calls `process.exit(0)` immediately after flushing this IPC frame.
- `{ t: 'fatal', gen, stage, message }` — Startup/prewarm/activate failure diagnostic before exit.

### 2.3 Step-by-Step Handover Protocol, `Gateway.stop()` Ordering & Gap Budget

1. **Stage (`steady → prewarming`)**:
   - Acquire `<slotsDir>/.lock`. Check `keeper.json`: refuse if target version is in `failed` (unless `--retry`).
   - Unpack/copy `<source>` into `<slotsDir>/<spare>/` (never touching `<slotsDir>/<active>`), verify entrypoint and `aio host version --json`.
2. **Pre-flight check (read-only, old slot untouched)**:
   - Run `<spare>/aio host check --config <cfg> --against-schema <activeSchemaVersion> --json`.
   - Verifies config parsing, external module imports, tenant configs, and static schema rollback compatibility (`spare.minReaderVersion <= active.schemaVersion`, §3.3) **without opening SQLite at all**.
   - If check fails: abort immediately, mark version failed in `keeper.json` (for non-transient failures), return to `steady`. **0 ms gap.**
3. **Prewarm (`prewarming`)**:
   - Spawn `<spare>` with `AIO_KEEPER_CONTROL=1 AIO_PREWARM=1`.
   - New Node process boots V8, imports all ESM graphs (`@agents-io/daemon`, `@agents-io/kernel`, `@agents-io/console`, built-in & config modules via `loadConfigModules`), and resolves host + tenant configs (`tenants.prepareAll()`).
   - **Strictly side-effect-free**: zero SQLite opens, zero channel connects, zero socket binds, and **zero `probeHarnesses()` calls** (`gateway.ts:2566-2580` spawns live `jsonl-bridge` subprocesses for `probeAtStart: true` harnesses and MUST NOT run during prewarm).
   - New process sends `prewarmed` and parks (timeout `30s`). If it fails/times out: kill spare, mark failed, return to `steady`. **0 ms gap.**
4. **Pre-cutover backup (when schema bumps or `--allow-irreversible-migration`)**:
   - Keeper sends `{ t: 'backup', destDir: '<dataDir>/backups/pre-<targetVer>-<ts>' }` to the **active** old slot, which creates `destDir` (`0700`), runs online `VACUUM INTO` for `log.sqlite`, per-channel SQLite DBs, and all tenant DBs, `chmod 0600`s every output file, prunes older backups (keep last 3), and replies `backup.done`.
5. **Cutover (`prewarming → handing_over`)**:
   - Persist `pending: { version, from, slot: spare, pid: spareChild.pid, at, irreversible?, backupPath? }` to `keeper.json` (atomic write+rename; `activePid` already holds the old daemon's PID).
     - For normal (reversible) updates: keep `slots/current` pointing to the old slot until probation passes.
     - For `--allow-irreversible-migration`: flip `slots/current` → `<spare>` now (once backup succeeded) and record `irreversible: true` so a mid-probation crash never tries to boot incompatible Slot A (§3.3).
   - Send `{ t: 'drain', reason: 'handover', outboxDrainMs: 2000 }` to old slot.
   - Old slot executes **two-phase handover stop** (`Gateway.stop({ handover: true, outboxDrainMs: 2000 })` + `tenants.stopAll({ handover: true, outboxDrainMs: 2000 })`):
     - **Phase A (Quiesce & Drain — listeners still open)**:
       1. Stop `schedules` & await `schedules.idle()` (`3s` bound); await in-flight `applying` (`5s` bound).
       2. **Set `refusingInboundReason = GATEWAY_STOPPING; refusingInbound = true`** immediately (before `runs.stop()` and `modules.stop()`, preventing inbound events from hitting a half-stopped gateway).
       3. End terminal UI takeovers, leave live voice (`5s`), and run in parallel: `runs.stop()` (`10s`, callers receive `run.ended` over open sockets) and `modules.prepareHandover()` (stopping `executors.local` in `harness/remote` now so local `aio-exec` exit never stretches the Phase B channel consumer gap).
       4. Detach adopting lanes / close non-adopting lanes (`8s` + `3s` idle + `3s` dispose); stop `compositors` (`5s`), `feedDeliverer` (`1500 ms` on handover), and `outbox.drain(2000)`.
     - **Phase B (Cutover Boundary — channels, listeners & SQLite close together)**:
       5. Abort all channels concurrently; await `ch.running` (`3s`) and **`Promise.allSettled` concurrent `ch.close()` (`3s`)**, tracking any timeout in `timedOut`.
       6. Stop `modules.stop({ handover: true })` (closing `ExternalMcp`, `AgUi`, `MailboxListener`, and `ExecutorHost` WS `1012` + `100 ms` flush grace + `ExecutorListener.close()` — with `executors.local` already stopped in Phase A), tracking any timeout.
       7. Close `HostService`, `LocalServer` (`'host handover'`), `ConsoleServer` (WS `1012` + `100 ms` flush grace + `closeAllConnections()`), `HostMcpServer`, stop watches/waits/listen (`listen.idle()`).
       8. Run `PRAGMA wal_checkpoint(PASSIVE)`, close all SQLite stores (`hub.log.close()`), release `host.lock`.
       9. Send `{ t: 'released', clean: timedOut.length === 0, timedOut, drainedMs, channelsClosedAt }` and immediately call `process.exit(0)`.
   - **Hard process-exit fence (`TS-1`, `TS-2`)**: Keeper **always** waits for old child `'exit'` (if not exited within `1s` of `released`, or if `clean === false`, or if `15s` drain deadline elapses: `process.kill(-old.pid, 'SIGKILL')` and await `'exit'`). **Never** send `activate` while old PID is alive.
6. **Activate (`handing_over → probation`)**:
   - Immediately on old child `'exit'`, keeper sends `{ t: 'activate' }` to the already-parked new process.
   - New process **re-reads and re-resolves `aio.config.json` and tenant configs** (< 5 ms since ESM modules are already cached; imports any module newly added while parked in prewarm so live `PUT /api/config` or `aio tenant` edits made during prewarm are never reverted).
   - Acquires `host.lock`, runs `Gateway.start()` (Steps 1–10), attaches tenants with bounded parallelism (concurrency 4), and sends `serving` (including live `dbMinReaderVersion`; running `cli.ts:730`'s default harness version probe asynchronously *after* `serving` so it never adds latency to cutover).
   - Keeper updates `activePid` and `dbMinReaderVersion` in `keeper.json`, verifies first `health` probe passes (readiness gate, timeout `30s`), records `handoverMs` and `consumerGapMs`, and enters `probation`.
   - If `activate` fails or readiness gate times out: transition to `stepping_back` (or `degraded` if `irreversible: true`).
7. **Confirm (`probation → steady`)**:
   - After `probationMs` (default `10m`) of healthy probes, keeper atomically swaps `slots/current` → `<spare>` (if not already flipped), records `served[version] = now`, removes `version` from `failed`, clears `pending` in `keeper.json`, and transitions to `steady`.

**Why the channel consumer gap stays ~0.3–1.5 s:**

| Phase | Runs In | Typical Duration | Inside Consumer Gap? |
|---|---|---|---|
| Stage / unpack / static `aio host check` | Background | 0.5–5 s | **No** (old serving) |
| Node.js boot + ESM import + config/module load | `prewarming` | 0.6–2.5 s | **No** (old serving) |
| Online `VACUUM INTO` backup (if schema changed) | Background (active slot) | 50–300 ms | **No** (old serving) |
| Old Phase A (`refusingInbound` → detach → drain outbox) + Phase B (concurrent channel close → WS `1012` 100 ms flush → WAL checkpoint + close → `exit`) | `handing_over` | 120–350 ms (quiet/adopting) | **Yes** |
| New config re-check + `host.lock` + SQLite open + `adoptRunningTurns` + `startChannels` + `refusingInbound = false` | `handing_over` | 150–600 ms (local/WS connect) | **Yes** |
| Bind `aio.sock` / Console / `ExecutorListener` + `aio-exec` WS `1012` redial (`[200, 400, 700] ms`) | `handing_over` | 100–450 ms | Parallel with / right after channels |
| **Total channel consumer gap** | | **~0.3–1.2 s** (typical; up to ~2–3 s under active outbox drain or slow IMAP) | |

### 2.4 Safety Invariants Summary (`TS-1`–`TS-4`)

| Promise | Guaranteed By |
|---|---|
| **Never two SQLite writers (`TS-1`)** | `prewarm` opens zero DBs; `activate` waits for old child `exit` (process-group `SIGKILL` fallback); `host.lock` keyed to `dirname(logPath)` acquired before `new Gateway()`. |
| **Never two channel consumers (`TS-2`)** | Old aborts & closes every channel concurrently + exits (or process-group `SIGKILL`ed on timeout) before `activate`; new calls `startChannels()` only after `activate`. |
| **No input lost or run twice (`TS-4`, `RS-6`, `IN-1`)** | `preserveQueue: true` on handover stop; `adoptionBarrier` + `restoreQueued()` in first-admission `seq` order; pre-`startTurn` durable `turn.started`; deterministic IDs (`IN-5`, `WN-3`). |
| **No message sent twice (`TS-4`, `DL-1`, `DL-2`)** | Old drains in-flight sends in Phase A before closing channels; any straggler uses `daemon_outbox_inflight` with `outboundDedup` window check or settles `unknown` + owner notice. |
| **No request answered twice or left dead (`TS-4`, `RS-7`, `RQ-1`)** | `Lane.resolved` rebuilt from SQLite; adoptable requests hydrated unconfirmed until harness re-offer (`HX-11` / `RS-2` / `RS-3`); non-adopting requests withdrawn as `runtime_cancelled (host_restarted)`. |
| **Timers & schedules fire once (`TS-4`, `SC-1`, `WN-3`)** | Old stops `schedules` first and drains `listen.idle()`; new fires due `listen_timers` / `schedule_firing` at Step 10 with deterministic IDs (`timer:<id>`, `schedule:<id>:<scheduledAt>`). |

---

## 3. Probation, Step-Back, and Migration Safety

### 3.1 What "Healthy" Means (Readiness Gate & Probation Probes)

During `probation` (default `10m`, overridable via `--probation` down to e.g. `500ms` in tests), the keeper polls `{ t: 'health' }` every `healthIntervalMs` (default `2000 ms`, probe timeout `5000 ms`).

A daemon reports `healthy: true` **only if all of the following hold**:
1. **Event loop responsive**: IPC health reply arrives within timeout and measured event-loop lag `< 5000 ms`.
2. **SQLite readable/writable**: Quick `SELECT 1` succeeds on `log.db` and every non-stopped tenant's `log.db`.
3. **Core listeners bound**: `LocalServer` is listening on `socketPath` (and `ConsoleServer` / `ExecutorListener` did not fail fatally if configured as required).
4. **Live channel health (every built-in & module channel)**:
   - Because `lark-bot`, `mail`, `http-webhook`, and `mailbox` now report `init.onState({ connected })` alongside `jsonl-bridge`, `provider`, and `persona` (§1.2), `Gateway` tracks per-channel `connected: boolean` and `disconnectedSince?: number` (initialized `connected: false, disconnectedSince: startedAt` until `onState({ connected: true })` fires; adapters that do not implement `onState` default to `connected: state === 'running'`).
   - Any channel entering `state: 'failed'` (`ended: true`) fails health **immediately**.
   - Any channel that was `connected: true` on the previous slot before handover and remains `connected: false` for longer than `channelGraceMs` (`30s`) — including a broken `lark-bot` WS or `mail` IMAP loop stuck retrying from startup — **fails health** (preventing false confirmation!).
5. **Tenants healthy**: Zero non-stopped tenants in `state: 'failed'` (reported via `tenants.healthProbe()`).
6. **Process alive**: No unexpected exit / uncaught exception / OOM crash.

**Probation failure trigger**:
- Any child process exit during probation, **OR**
- `healthMisses` (`3` consecutive failed/timed-out probes, ~6 s), **OR**
- Channel disconnect regression persisted past `channelGraceMs` (`30s`), **OR**
- Operator runs `aio host rollback`.

### 3.2 Step-Back Protocol, Quarantine, Degraded State, and Crash-Loop Rescue

**Why step-back spawns a fresh process from the old slot (never reuses a stopped Node process):**
In Node.js, ESM module graphs are permanently cached per process and may hold mutated module-level singletons. Re-entering `Gateway.start()` inside a stopped Node process risks state leaks, and keeping an idle second Node process alive for 10 minutes doubles baseline RSS. Once the new slot enters `probation`, the old slot has already exited cleanly after `released`.

**On step-back (`probation → stepping_back`):**
1. **Schema compatibility gate (`TS-7`)**: Before attempting step-back, the keeper checks `pending.irreversible !== true` **and** `dbMinReaderVersion <= prevSlot.schemaVersion`. If incompatible, step-back is **forbidden** — quarantine `newVersion`, transition to `degraded`, and emit actionable backup-restore instructions (`aio host restore-backup <backupPath> --to-slot <prev>`) instead of boot-looping an incompatible slot.
2. **Stop failing slot**: Send `{ t: 'drain', reason: 'rollback', outboxDrainMs: 2000 }` (with `5s` hard process-group `SIGKILL` fallback) and await `'exit'`.
3. **Quarantine**: Append `{ version, at, stage, reason }` to `keeper.json` `failed[]`, clear `pending`, keep `slots/current` on the previous slot. Future `aio host update` to a quarantined version exits `65` (`version_failed`) unless `--retry` is passed.
4. **Restore previous slot (with bounded retry)**: Spawn a fresh process from `slots/<prev>` (`AIO_PREWARM=0`, direct boot+activate, ~1–2 s). If it fails to reach `serving` + healthy, retry with backoff `1s → 2s → 5s` (max 3 attempts). If all 3 fail, transition to `state: 'degraded'` (keeping `keeper.sock` alive for operator recovery).

**Crash during probation or steady state (host reboot or keeper `SIGKILL`, `TS-8`):**
- **Orphan teardown before starting any slot**: When the keeper is `SIGKILL`ed / OOM-killed while a `detached: true` daemon is running:
  1. The daemon's `process.on('disconnect')` handler fires immediately, running handover drain (`Gateway.stop({ handover: true, outboxDrainMs: 2000 })`) and `process.exit(0)` (with a `15s` hard `process.exit(1)` fallback).
  2. When the restarted keeper boots `settle()`, it inspects `activePid` and `pending.pid` from `keeper.json` before spawning anything. For any recorded PID still alive (`process.kill(pid, 0)`), `settle()` polls up to `5s` for its self-drain exit, then escalates `SIGTERM` (wait `3s`) → `process.kill(-orphanPid, 'SIGKILL')`, verifying the PID is gone before launching the target slot.
- **Normal (reversible) update**: `slots/current` still points to the previous slot. After reaping any orphan, `settle()` sees `pending.slot !== currentSlot`, verifies `dbMinReaderVersion <= currentSlot.schemaVersion`, marks `pending.version` failed (`reason: 'keeper_died_during_probation'`), clears `pending`, and starts the proven previous slot. (If the DB's `min_reader_version` exceeds `currentSlot.schemaVersion`, `settle()` halts in `degraded` with backup instructions rather than boot-looping.)
- **Irreversible update (`--allow-irreversible-migration`)**: Because `slots/current` was flipped at cutover, a crash mid-probation restarts the new slot (not incompatible Slot A); after reaping any orphan, `settle()` sees `pending.slot === currentSlot` and resumes probation on the new slot.
- **Why the keeper ended survives it**: the keeper rewrites `<slotsDir>/keeper-last.json` at each step (state change, control command, progress event) and, when it ends, writes `exit.why` *before* it stops anything: `SIGTERM received` (a pod eviction, `systemctl stop`), `uncaught exception` (with the error), `process exited (code n)`, `keeper-reload: replaced by ...`. A keeper killed outright (`SIGKILL`, OOM, node lost) leaves the record without `exit`, its last step intact. The next keeper files that record into `keeper-history.jsonl`, shows it as `previousKeeper` in `aio host status`, and puts it in `detail` of the `keeper_died_during_probation` entry it records (`keeper pid 1 v… ended: SIGTERM received at …; last: …` or `… ended without a word (killed outright …); last: …`). Container logs and kubelet events expire; the slots volume does not.

**Post-probation crash-loop rescue (`TS-9`):**
- In `steady`, the keeper polls `health` every `30s`.
- Rescue triggers a one-shot step-back (`steady → rescuing`) to `otherSlot` **if and only if** `otherSlot` holds a different version with `served[prev] > 0`, `prev` is not in `failed`, **and `dbMinReaderVersion <= otherSlot.schemaVersion`**, whenever:
  - Active slot suffers **`5` consecutive quick crashes** (exits within `60s` of start), **OR**
  - Active slot fails health probes continuously for `rescueTimeoutMs` (default `30m`).
- **Anti-ping-pong**: In-memory `spent` set of `"fromVersion>toVersion"` prevents oscillation. Once rescue passes probation, the abandoned version is added to `failed`.

### 3.3 SQLite Migrations & Forward-Only Rollback Safety (`TS-7`)

**Why naive pre-upgrade DB restoration is forbidden:**
During probation, the new slot serves live traffic (inputs, `daemon_outbound` settlements, schedules, request resolutions). Auto-restoring a pre-upgrade DB snapshot on step-back would **erase live state**, violating `DL-1`, `RS-6`, and `SC-1`. **Normal step-back MUST reopen the live `log.sqlite` with all probation-window rows intact.**

**Scope of `log.sqlite` schema governance:**
`log.sqlite` hosts tables from `packages/session` (`events`, `snapshots`, `host_inbound`, `topics`, `watches`, `wait_notices`, `listeners`, `listen_timers`, `schedules`, `schedule_firing`), `packages/kernel` (`DaemonRecords`, `ClientOps`, `SessionIndex`, `RefHandles`, `DispatchStore`, `SessionTokenStore`, `FeedDeliverer`), `harness/remote` (`ExecutorHost`), and `channel/mailbox` (`MailboxStore`). The `@agents-io/session` `SCHEMA_VERSION` / `MIN_READER_VERSION` pair governs **all tables sharing `log.sqlite`** as one coordinated contract. Per-channel SQLite DBs (`webhooks.sqlite`, `persona-webhooks.sqlite`, `provider.db`) follow the same additive expand-contract discipline and are included alongside `log.sqlite` (and all tenant DBs) in `VACUUM INTO` backups.

**The Three-Layer Rollback-Safe Migration Contract (`TS-7`):**
1. **Monotonic schema metadata (`aio_schema_meta`)**:
   - Every binary exports `SCHEMA_VERSION` (starting at `1`) and `MIN_READER_VERSION` (oldest `SCHEMA_VERSION` binary guaranteed to safely read & write the migrated DB).
   - `SqliteSessionLog` maintains `aio_schema_meta (id INTEGER PRIMARY KEY CHECK (id = 1), schema_version INTEGER NOT NULL, min_reader_version INTEGER NOT NULL, written_by TEXT NOT NULL, updated_at INTEGER NOT NULL)`.
   - **Startup fail-fast gate**: Before running any DDL or `INSERT`, `SqliteSessionLog` reads `aio_schema_meta`: if `row.min_reader_version > this.SCHEMA_VERSION`, it throws `ConfigError` without writing a single byte.
   - **Monotonic update (prevents downgrade on step-back)**: After the gate passes, `aio_schema_meta` and `PRAGMA user_version` update via **`MAX(existing, current)`**:
     - `schema_version = MAX(existing.schema_version, this.SCHEMA_VERSION)`
     - `min_reader_version = MAX(existing.min_reader_version, this.MIN_READER_VERSION)`
     - `PRAGMA user_version = MAX(existing_user_version, this.SCHEMA_VERSION)`
     Thus stepping back from an additive `v2 (min_reader=1)` slot to `v1 (min_reader=1)` keeps `schema_version = 2, min_reader_version = 1` intact on disk.
2. **Mandatory Expand-Contract discipline**:
   - Normal releases are **additive-only** (`CREATE TABLE IF NOT EXISTS`, `ALTER TABLE ADD COLUMN ... NULL / DEFAULT ...`, additive indexes, additive JSON fields), keeping `MIN_READER_VERSION` unchanged. Every `INSERT` names columns explicitly.
   - Breaking changes (PK change, `NOT NULL` relaxation/tightening, column drop) take two releases: Release `R1` (expand, dual-read/write, `MIN_READER_VERSION <= R0`) → Release `R2` (contract, bump `MIN_READER_VERSION = R1`).
3. **Pre-flight rollback gate + `VACUUM INTO` backup**:
   - Keeper runs `<spare>/aio host check --against-schema <activeSchemaVersion>` (pure static check against binary constants — zero SQLite open!). If `target.minReaderVersion > activeSchemaVersion`, `aio host update` refuses with exit `65` (`incompatible_rollback_schema`) unless `--allow-irreversible-migration` is passed.
   - Before cutover whenever `target.schemaVersion > activeSchemaVersion` or `--allow-irreversible-migration` is set, the keeper triggers `{ t: 'backup', destDir }` on the active daemon, which runs online `VACUUM INTO` on `log.sqlite`, per-channel DBs, and every tenant DB into a `0700` directory and `chmod 0600`s every output file (retaining last 3).
   - Normal additive step-back reopens the **live** DBs untouched. On `--allow-irreversible-migration`, `slots/current` flips at cutover, automatic step-back and `TS-9` rescue to the old slot are disabled, and manual disaster recovery uses `aio host restore-backup <backupPath> --to-slot <prev>` (explicitly warning that post-upgrade rows will be discarded).

---

## 4. Where the Keeper Lives & Surroundings

### 4.1 On-Disk Slot Layout (`systemd` / `launchd` / Container Volume)

Default `<slotsDir>` is `<dataDir>/slots` (overridable with `--slots-dir` or `$AIO_SLOTS_DIR`), mode `0700`:

```text
<slotsDir>/                    (0700)
├── a/                         Slot A install (unpacked release dir or built workspace)
│   ├── slot.json              { version, schemaVersion, minReaderVersion, source, stagedAt, sha256?, entry }
│   └── ...                    node_modules/ + packages/daemon/dist/cli.js (self-contained)
├── b/                         Slot B install
│   └── ...
├── current -> a               Atomic symlink (current.tmp + rename; flipped on confirm, or at cutover if irreversible)
├── keeper.json                (0600, atomic rename) active, pending, dbMinReaderVersion, failed[], served{}, lastHandover
├── keeper.sock                (0600) Control Unix socket (also single-keeper liveness lock)
├── keeper-last.json           (0600, atomic rename) this keeper: pid, version, last 30 steps, state, pending, and `exit.why` once it ends
├── keeper-history.jsonl       (0600) earlier keepers' `keeper-last.json`, last 50, filed by the next keeper at start
└── .lock                      (0600) O_EXCL staging/promotion lock (with PID/age stale recovery)

<dataDir>/                     (0700, shared across slots)
├── log.sqlite                 Primary SQLite DB (+ -wal, -shm)
├── host.lock                  (0600) Kernel-reclaimed data-dir lock socket (or short tmpdir hash if >103 bytes)
├── backups/                   Pre-migration VACUUM INTO snapshots (0700 dirs, 0600 files, keep last 3)
├── run/
│   ├── aio.sock               (0600) Active daemon LocalServer socket
│   ├── aio.sock.token         (0600) Copied from stable host.token
│   └── host.token             (0600) Auto-created stable host token (never rotated on handover)
├── channels/                  Per-channel state dirs & SQLite DBs
├── blobs/                     Blob store
└── session-files/             Per-PID session overlays (swept on listening)
```

**Supported `<source>` formats for `aio host update <source>`:**
1. **Local directory** (built workspace or unpacked release containing `packages/daemon/dist/cli.js` or `package.json` `bin.aio`): copied (or `--link` for local dev/tests) into `slots/<spare>/`.
2. **Release tarball (`.tar.gz` / `.tgz`)**: local file path or `https://` URL (optional `--sha256 <hex>` verified before unpack).
3. **Manifest JSON file/URL**: `{ "version": "...", "url": "...", "sha256": "..." }`.

**`keeper.json` schema (unknown keys preserved across upgrades/downgrades):**
```json
{
  "v": 1,
  "active": "a",
  "activePid": 12340,
  "dbMinReaderVersion": 1,
  "pending": {
    "slot": "b",
    "version": "0.2.0",
    "from": "0.1.0",
    "pid": 12400,
    "at": 1733600000000,
    "irreversible": false,
    "backupPath": "/data/backups/pre-0.2.0-1733600000000"
  },
  "served": { "0.1.0": 1733500000000 },
  "failed": [
    { "version": "0.1.9", "at": 1733550000000, "stage": "probation", "reason": "health probe missed 3x" }
  ],
  "lastHandover": {
    "at": 1733600000000,
    "from": "0.1.0",
    "to": "0.2.0",
    "outcome": "confirmed",
    "handoverMs": 840,
    "consumerGapMs": 620
  }
}
```

### 4.2 Single Machine (`systemd` & `launchd`)

- **Entry point**: Service manager launches `<slotsDir>/current/bin/aio host keep --config <path> --slots-dir <slotsDir>` (or `node <slotsDir>/current/.../cli.js host keep ...`).
- **Keeper self-updates (`aio host keeper-reload`)**: After probation confirms and `slots/current` flips, the running keeper stays up (zero extra handover gap) and compares its own runtime-file SHA-256 `keeperFingerprint` against `slots/current`; `aio host status` reports `keeperRestartNeeded: true` only when the keeper's own code differs (and always populates `keeperRestartReason`). The next service restart boots the new keeper from `slots/current`. For immediate keeper upgrade on POSIX (where `process.execve` is available in Node 24), `aio host keeper-reload`:
  1. Verifies `state === 'steady'` (else `75` `busy`) and `process.execve` support (else `65` `unsupported`).
  2. For an adopt-capable child (`adoptSupported: true`), sends `{ t: 'keeper.reloading', id, socketPath, token, graceMs }` so the running daemon binds `0600` `<slotsDir>/adopt.sock` and arms a hard `adoptGraceMs` (default `15s`) self-drain timer while keeping all channels and listeners serving continuously, then persists `adopt` + `activePid` to `0600` `keeper.json` (legacy daemons without `adoptSupported` fall back to draining and awaiting `'exit'`).
  3. Unlinks `keeper.sock` (inode-verified) **before** writing `{ ok: true, reloading: true, nextSlot }` on the connected client socket and closing the server, preventing `waitForReady()` from racing back to the pre-`execve` keeper.
  4. Calls `process.execve(process.execPath, [resolvedCurrentCli, 'host', 'keep', ...originalArgs], env)`. The replacement keeper binds `keeper.sock`, connects to `adopt.sock` with `{ t: 'keeper.adopt', token, gen }`, verifies `serving` + `health`, clears `adopt` from `keeper.json`, and continues supervising the same child with `0 ms` consumer gap (or, on any adoption failure, clears `adopt` and falls through to `reapRecordedOrphans()` + `settle()` so zero duplicate children or orphans ever remain).
  5. The `aio host keeper-reload` CLI polls `keeper.sock` (up to `--timeout`, default `30s`) until the reloaded keeper answers `status` with `state: 'steady'` and `keeperRestartNeeded: false`.
- **Signal propagation**: `SIGTERM` / `SIGINT` to the keeper forwards `{ t: 'drain', reason: 'shutdown' }` to the active daemon (bounded by `RS-8`, ~15 s max), awaits `'exit'`, closes & unlinks `keeper.sock`, and exits `0`. Configure `TimeoutStopSec=30` (`systemd`) / `ExitTimeOut` (`launchd`).
- **Permissions & filesystem**: `<dataDir>` and `<slotsDir>` must be `0700` owned by the service user. Pure JS runs via `node <path>` even on `noexec` mounts, but native `.node` addons or standalone `aio-exec` binaries require exec permission — mount `<slotsDir>` without `noexec` when bundling them.

### 4.3 Container Orchestrator Comparison (Kubernetes / Docker)

| Dimension | Option A: One Pod / Container with Keeper Inside (RWO Volume) | Option B: Two Pods with Handover (`RollingUpdate`, `maxSurge: 1`) |
|---|---|---|
| **SQLite & Storage** | Single **ReadWriteOnce (RWO)** block volume (`ext4`/`xfs`/cloud disk/Docker volume). SQLite WAL + `-shm` + `host.lock` are 100% POSIX-safe. | **Broken on RWO**: two pods on different nodes hit `Multi-Attach`. Needs unsafe `RWX` NFS (SQLite WAL corruption risk) or hard same-node pod affinity, or replacing SQLite (violates `RS-9`). |
| **Orchestrator Requirements** | **Minimal**: any runtime (`docker run`, Compose, `StatefulSet`, `Deployment` with `strategy: Recreate`). Zero Kubernetes API RBAC, zero Lease objects, zero custom controllers. | **Heavy**: requires Kubernetes Lease/API or headless peer discovery, custom readiness gates, pod-to-pod drain RPC, and same-node scheduling constraints. |
| **Probation & Automatic Step-Back** | Full 10-minute probation, version quarantine, and ~1–2 s automatic step-back independent of orchestrator rollout policy. | Orchestrator terminates old pod as soon as new pod is Ready; no native 10-minute probation hold or quarantine. |
| **Channel Consumer Gap** | **~0.3–1.5 s** for in-place `aio host update` (no scheduling or volume detach/attach). | Pod scheduling + image pull + 15–60 s cloud RWO detach/attach. |
| **Detached Harnesses (`aio-hold`, `codex` unix)** | **Survive** in-place `aio host update` inside the same container PID namespace. | Always killed when Pod A terminates; every rollout cuts all local turns. |
| **Base-Image / Node.js Upgrades** | Clean container restart (`SIGTERM` → keeper drains → RWO reattaches → new container boots via `survive-restart`). Entrypoint `--seed <image-dir>` seeds **only when `slots/current` is absent or older than the image version** (never overwriting a newer in-place updated slot on the RWO volume). | Handled directly by pod image swap, at the cost of all drawbacks above. |
| **Operational Complexity** | **Low** — identical architecture on bare metal, VMs, Docker, and Kubernetes. | **High** — separate distributed handover protocol only for K8s. |

**Decision: Option A (One pod/container with the keeper inside on a single RWO volume).**
It requires the least from any orchestrator, keeps SQLite WAL strictly safe on standard RWO storage, preserves detached harnesses (`aio-hold` / `codex` unix) across frequent `agents-io` updates, and unifies bare-metal and container operations.

---

## 5. CLI, Host Protocol Feature, Agent-Readable Status & Display View

### 5.1 CLI Surface (`aio host ...` & `aio --version`)

**CLI dispatch & `$AIO_TENANT` isolation (`packages/daemon/src/cli.ts:4902-4935`):**
- Add `'host'` to `hostOnly` (`const hostOnly = first === 'serve' || first === 'tenant' || first === 'host';`) at `cli.ts:4910` so `$AIO_TENANT` never hijacks `aio host ...` (and `--tenant <non-default>` throws a clear `ConfigError`).
- Dispatch `aio host ...` early in `main()` (like `exec` at `cli.ts:4904`, before shared `parseCli()`) into `packages/daemon/src/host-cmd.ts` with its **own** `parseArgs()` definition.
- Keep `--wait` as a **boolean** (matching `aio input --wait` and `cli.ts:431`) meaning "wait for handover (`serving`)", and provide **`--wait-probation`** (boolean) to wait through full probation confirmation — eliminating any `ERR_PARSE_ARGS_INVALID_OPTION_VALUE` conflict.

| Command | Purpose | Key Flags | Exit Codes (`EXIT_CODES`) |
|---|---|---|---|
| `aio host keep` | Run the two-slot keeper supervisor (`systemd`/`launchd`/container entrypoint) | `--slots-dir <dir>`, `--config <path>`, `--token-file <path>`, `--probation <dur>`, `--seed <dir>` | `0` clean stop, `1` fatal, `2` config/usage, `75` keeper already running, `130` signal |
| `aio host status` | Print slots, active/standby versions, state, probation remaining, failed versions, last handover gap | `--slots-dir <dir>`, `--socket <path>`, `--json` | `0` ok, `69` no keeper / host lacks `host.slots` |
| `aio host check [<source>]` | Read-only pre-flight check (config, modules, tenants, schema rollback compat) | `--config <path>`, `--against-schema <n>`, `--json` | `0` pass, `1` check failed, `2` config/usage, `65` `incompatible_rollback_schema` |
| `aio host preflight [<source\|a\|b>]` | Live-state snapshot preflight: proves start, schema migration, and RS-10 restore on an isolated SQLite snapshot; does not prove live channels or remote executors | `--config <path>`, `--env-file <path>`, `--data-dir <dir>`, `--slots-dir <dir>`, `--against-schema <n>`, `--max-snapshot-bytes <size>`, `--timeout <dur>`, `--keep-snapshot`, `--json` | `0` ok, `1` fatal, `2` config/usage, `65` oversized/insufficient space, `124` timeout |
| `aio host update <source>` | Stage into spare slot, static check, live-state snapshot preflight (default on; auto-skipped in `degraded`), prewarm, hand over, start probation | `--wait` (until `serving`), `--wait-probation` (until confirmed), `--timeout <dur>`, `--retry`, `--probation <dur>`, `--allow-irreversible-migration`, `--skip-preflight`, `--preflight-timeout <dur>`, `--max-snapshot-bytes <size>`, `--slots-dir <dir>`, `--json` | `0` handed over/confirmed, `1` failed/stepped back/preflight fatal, `2` usage/source error, `65` `version_failed` / `incompatible_rollback_schema` / `same_version` / `preflight_state_too_large` / `preflight_unsupported`, `69` no keeper, `75` handover in progress, `124` timeout |
| `aio host rollback` | Hand back to the standby slot (aborts probation or rolls back in `steady`) | `--wait`, `--wait-probation`, `--timeout <dur>`, `--slots-dir <dir>`, `--json` | `0` rolled back, `1` failed, `65` `no_standby_slot` / `incompatible_rollback_schema`, `69` no keeper, `75` busy, `124` timeout |
| `aio host restore-backup <dir>` | Manual disaster recovery after a failed `--allow-irreversible-migration` (stops daemon, restores `VACUUM INTO` DBs, switches `slots/current` to `--to-slot`) | `--to-slot <a\|b>`, `--yes`, `--slots-dir <dir>`, `--json` | `0`, `1`, `2`, `65`, `69`, `75` |
| `aio host version` (and `aio --version` / `-V`) | Print binary version, protocol version, schema versions, keeper protocol (`-v` remains `--verbose`, `cli.ts:455`) | `--json` | `0` |
| `aio host keeper-reload` | Adopt active daemon across `process.execve` (0 ms gap; drain fallback for legacy daemons), unlink `keeper.sock`, poll until ready | `--timeout <dur>`, `--slots-dir <dir>`, `--json` | `0`, `65` unsupported, `69` no keeper, `75` busy, `124` timeout |

**Actionable error messages (examples):**
- `version_failed` (exit `65`): `version 0.2.0 failed earlier (probation: channel lark-bot disconnected > 30s at 2026-12-08T01:00:00Z); fix the issue or pass --retry: aio host update <source> --retry`
- `incompatible_rollback_schema` (exit `65`): `target 0.3.0 requires schema reader >= 2, but rollback slot a (0.2.0) supports up to 1; upgrade through an additive intermediate release, or pass --allow-irreversible-migration (disables auto step-back and writes a SQLite backup)`
- `handover_in_progress` (exit `75`): `a handover is already in state handing_over; wait for it or inspect with: aio host status --json`
- `no_keeper` (exit `69`): `no keeper listening at <slotsDir>/keeper.sock; start the host under \`aio host keep\` (or pass --slots-dir)`

### 5.2 Stable `--json` & Protocol Schema (`HostSlotsStatus`)

Returned identically by `aio host status --json`, host RPC `host.slots.status`, and `AdminStatus.slots` (`GET /api/status`):

```json
{
  "keeperVersion": "0.1.0",
  "keeperProtocol": 1,
  "keeperPid": 12345,
  "keeperRestartNeeded": false,
  "state": "probation",
  "activeSlot": "b",
  "currentSymlink": "a",
  "dbMinReaderVersion": 1,
  "slots": {
    "a": { "version": "0.1.0", "schemaVersion": 1, "minReaderVersion": 1, "stagedAt": 1733500000000, "lastServedAt": 1733599999000 },
    "b": { "version": "0.2.0", "schemaVersion": 1, "minReaderVersion": 1, "stagedAt": 1733599990000, "pid": 12400 }
  },
  "probation": {
    "version": "0.2.0",
    "fromVersion": "0.1.0",
    "irreversible": false,
    "startedAt": 1733600000000,
    "endsAt": 1733600600000,
    "remainingMs": 540000,
    "healthyProbes": 30,
    "consecutiveMisses": 0
  },
  "failed": [
    { "version": "0.1.9", "at": 1733550000000, "stage": "probation", "reason": "health probe missed 3x" }
  ],
  "lastHandover": {
    "at": 1733600000000,
    "from": "0.1.0",
    "to": "0.2.0",
    "outcome": "probation",
    "handoverMs": 840,
    "consumerGapMs": 620
  }
}
```

### 5.3 Host Protocol Feature & Display View

- **Declared feature (`packages/kernel/src/host.ts:920-928`)**: Add conditional feature `'host.slots'` to `HostService.features()` whenever the daemon runs under a keeper (mirroring `backends` and `tenants`).
- **Additive protocol frames (`packages/protocol/src/host.ts`, `packages/protocol/src/admin.ts`)**:
  - Request frame `'host.slots.status'` (read-only; available to host-token and console callers) returning `HostSlotsStatus`.
  - Opt-in event `'slots.changed'` (`HostHello.optIn: ['slots']`): following `attention.changed` (`packages/kernel/src/host.ts:711-736`), `optIn` is granted to the **host-role connection** (`consumer`/`callouts`) so an attached control plane receives real-time transitions without polling. Web UIs and non-role Console clients read `AdminStatus.slots` via `GET /api/status` (polling during active handovers/probation).
  - Mutations (`update`, `rollback`, `keeper-reload`, `restore-backup`) remain strictly local over the `0600` `keeper.sock` in Stage 1 (never exposed to backend keys or session tokens).
- **What a Display UI Shows**:
  - **Slot header**: Active slot badge (`Slot B · v0.2.0`) + Standby slot (`Slot A · v0.1.0`, proven / rollback-compatible) + subtle `Keeper reload pending` badge if `keeperRestartNeeded`.
  - **State pill**: `Steady` (green) | `Prewarming` (blue) | `Handing over` (amber) | `Probation · 9m 00s left` (amber with live countdown bar) | `Stepping back` / `Rescuing` (red) | `Degraded` (red banner with backup/recovery action).
  - **Handover telemetry**: Last handover total duration (`840 ms`), channel consumer gap (`620 ms`), and outcome (`confirmed` / `stepped_back`).
  - **Failure log & quarantine**: Quarantined versions list with stage and reason (`v0.1.9 — probation: channel lark-bot disconnected > 30s`).
  - **Controls**: One-click `Rollback to v0.1.0` action (enabled only when standby slot is proven **and** `dbMinReaderVersion <= standby.schemaVersion`, prominent during `probation`).

---

## 6. Implementation Plan (Non-Overlapping Parts)

### 6.1 Dependency Graph & Parallelism

```text
Part 1: Protocol, Schema Compatibility Gate & Boundaries  [foundation]
   ├──► Part 2: Daemon Prewarm/Drain Lifecycle, Channel Health & Fast Reconnect  [parallel with Part 3]
   ├──► Part 3: Standalone Keeper Package (`packages/keeper`)                    [parallel with Part 2]
   └──► Part 4: CLI (`aio host`), Tenants/AG-UI/Bridge Wiring, E2E & Docs       [after Parts 2 & 3]
```

**Strict disjointness between Parts 2 and 3**: Part 2 touches only `packages/kernel`, `packages/console`, `packages/host-mcp`, `packages/executor`, `harness/remote`, and `channel/{http-webhook,lark-bot,mail,mailbox,persona,provider}`; Part 3 lives exclusively inside the new `packages/keeper/` package; Part 4 owns all `packages/daemon/` and `packages/daemon-e2e/` edits plus docs.

### 6.2 New Invariants (`docs/INVARIANTS.md`, prefix `TS`)

Prefix `TS` (Two-Slot) matches `scripts/invariants.mjs`'s `[A-Z]{2}-\d+[a-z]?` rule and is unused among the existing 33 prefixes:

- **`TS-1` Single-writer fencing**: At most one daemon holds `host.lock` (keyed to `dirname(logPath)`) and opens `log.sqlite` / channel / tenant DBs RW; `prewarm` opens zero DBs; `activate` never runs until the old daemon PID exits (with process-group `SIGKILL` fallback).
- **`TS-2` Single channel consumer**: Old slot sets `refusingInbound = true` early, aborts & closes every channel concurrently (tracking timeouts), and exits before the new slot calls `startChannels()`.
- **`TS-3` Prewarmed handover gap**: Node boot, ESM imports, and config validation complete in `prewarm` (without `probeHarnesses()` side effects) before drain begins; measured local/fake-channel consumer gap stays within target budget.
- **`TS-4` Zero lost/duplicated work across handover**: Queued inputs (`RS-6`), open requests (`RS-7`), in-flight outbox sends (`DL-1`/`DL-2`), wakes (`WN-3`), timers, schedules (`SC-1`), and adopting harnesses (`RS-2`/`RS-3`/`HX-9`/`HX-11` with WS `1012` fast reconnect) survive planned handover without loss or double execution.
- **`TS-5` Read-only pre-flight check**: `aio host check --against-schema <n>` performs static config/module/schema verification without opening SQLite (and standalone DB inspection commits zero main-DB pages or WAL frames), blocking broken updates before touching the running slot.
- **`TS-6` Probation & automatic step-back**: Unhealthy probe (including `lark-bot`/`mail` stuck disconnected past `channelGraceMs`), fatal exit, tenant failure, or rollback during probation stops the new slot, restores the previous slot with zero overlap (or enters `degraded` after bounded retry), quarantines the failed version in `keeper.json`, and refuses re-updating to it without `--retry`.
- **`TS-7` Rollback-safe migrations**: `aio_schema_meta` (`schema_version` / `min_reader_version`) updates monotonically via `MAX()`, fails fast on incompatible readers, gates `update`, `rollback`, `TS-9` rescue, and `settle()`, writes `0600` `VACUUM INTO` backups before schema bumps, preserves all live probation rows on normal step-back, and handles `--allow-irreversible-migration` without boot-looping incompatible slots.
- **`TS-8` Crash-safe slot promotion & orphan reaping**: On keeper `SIGKILL`/OOM, daemon children self-drain on IPC `disconnect`, and keeper `settle()` awaits/reaps any still-alive `activePid`/`pending.pid` before starting the target slot. For reversible updates, `slots/current` flips atomically only after probation passes (crash mid-probation settles `pending` as failed and boots the previous proven slot); for `--allow-irreversible-migration`, `slots/current` flips at cutover after backup so mid-probation crashes resume the new slot rather than an incompatible old slot.
- **`TS-9` Post-probation rescue step-back**: Repeated quick crashes or sustained unhealthiness after confirmation automatically step back once to the other proven, schema-compatible slot, with anti-ping-pong protection.
- **`TS-10` Agent-readable status & protocol**: `host.slots` feature, `host.slots.status`, `AdminStatus.slots`, host-role `slots.changed` opt-in event, and `aio host status --json` expose stable schemas and exit codes.

### 6.3 Exact File Lists Per Part

> **Boundary rule (`scripts/boundaries.json`)**: `packages/keeper` is registered with `role: "core"`, `may: ["packages/protocol"]` (zero dependency on `kernel`, `session`, `console`, or any vendor/module package). `packages/daemon` adds `"packages/keeper"` to its `may` list.

- **Part 1 — Protocol, Schema Compatibility Gate & Boundaries**:
  - `packages/protocol/src/slots.ts` *(new)*: TypeBox schemas for `SlotId`, `SlotState` (including `'degraded'`), `SlotEntry`, `FailedVersion`, `HandoverMetrics`, `ProbationState`, `HostSlotsStatus`, `KeeperToDaemonMsg`, `DaemonToKeeperMsg`, `KEEPER_PROTOCOL_VERSION`.
  - `packages/protocol/src/module.ts`: add optional `prepareHandover?(): Promise<void>` and `ModuleStopOptions = { handover?: boolean }` on `ModuleInstance.stop?(o?: ModuleStopOptions)`.
  - `packages/protocol/src/host.ts`: add `'host.slots.status'` to `HOST_REQUEST_FRAME_TYPES`, `'slots.changed'` to `HOST_EVENT_FRAME_TYPES`, `HostSlotsStatus` result.
  - `packages/protocol/src/admin.ts`: add optional `slots?: HostSlotsStatus` to `AdminStatus`.
  - `packages/protocol/src/exec-wire.ts`: add `EXEC_CLOSE.handover = 1012` and document `bye.reason = 'host_handover'`.
  - `packages/protocol/src/index.ts`, `scripts/emit-schema.mjs`, `packages/protocol/schema/*` (`pnpm schema`).
  - `packages/session/src/sqlite-log.ts`: `SCHEMA_VERSION`, `MIN_READER_VERSION`, `aio_schema_meta` table + monotonic `MAX()` update + startup fail-fast gate, `readSchemaMeta(path)` helper, `PRAGMA busy_timeout = 5000`, `checkpoint()`, `backupTo(destPath)` (`VACUUM INTO` + `0700` dir + `chmod 0600`).
  - `scripts/boundaries.json`: register `packages/keeper` and add it to `packages/daemon`'s `may`.
  - Tests: `packages/session/test/schema-compat.test.ts` (`#TS-7`), `packages/protocol/test/slots-schema.test.ts` (`#TS-10`).

- **Part 2 — Daemon Handover Lifecycle, Channel Health, Fast Reconnect & Host Protocol**:
  - `packages/kernel/src/host-lock.ts` *(new)*: kernel-reclaimed `0600` Unix socket data-dir lock keyed to `realpathSync(dirname(logPath))` (after `mkdirSync` `0700`; macOS >103-byte `tmpdir` hash fallback), `O_EXCL` micro-lock with PID/age stale recovery + inode-verified unlink.
  - `packages/kernel/src/console-host.ts`: update `ConsoleListener.close(reason: string, o?: { handover?: boolean }): Promise<void> | void`.
  - `packages/kernel/src/modules.ts`: `ModuleHost.prepareHandover()` and `ModuleHost.stop(o?: ModuleStopOptions): Promise<{ timedOut: string[] }>` with timeout tracking and handover plumbing.
  - `packages/kernel/src/gateway.ts`: acquire `host.lock` before `modules.setup()` and `new Gateway()` with `try/catch` release; `GatewayStopOptions { handover?: boolean; outboxDrainMs?: number }` returning `{ clean: boolean; timedOut: string[]; channelsClosedAt?: number }`; two-phase handover stop (Phase A early `refusingInbound = true`, runs + `modules.prepareHandover()`, lanes/outbox drain → Phase B concurrent `ch.close()`, `modules.stop({ handover })`, `LocalServer` & awaited `ConsoleServer` WS `1012` close, WAL checkpoint, DB close, `host.lock` release); `healthProbe()` with per-channel `connected`/`disconnectedSince` tracking; `GatewayOptions.slotsStatus` & `onSlotsChanged`; `adminStatus().slots`; `host.slots.status` handler; `backupTo(destDir)` helper (backing up `log.sqlite` + channel DBs).
  - `packages/kernel/src/host.ts`: conditional `'host.slots'` in `HostService.features()`; `'host.slots.status'` dispatch; host-role `optIn: ['slots']` push notification.
  - `packages/kernel/src/local-server.ts`: bounded `EADDRINUSE` retry during `listen()`, handover close reason.
  - `packages/kernel/src/client.ts`: transient `ENOENT`/`ECONNREFUSED` connect retry up to `3500 ms` for CLI resilience across handover.
  - `packages/console/src/console.ts`: async `close(reason, { handover })` sending WS `1012` + `100 ms` flush grace before `ws.terminate()` & `closeAllConnections()`; bounded `EADDRINUSE` retry on `listen()`.
  - `packages/host-mcp/src/http.ts`: bounded `EADDRINUSE` retry on `listen()` when `port > 0` (`ExternalMcpServer`).
  - `harness/remote/src/host.ts`, `harness/remote/src/listener.ts`, `harness/remote/src/feature.ts`: `prepareHandover()` stopping `executors.local` in Phase A; `stop({ handover })` sending `{ t: 'bye', reason: 'host_handover' }` + WS `1012` + `100 ms` flush grace before `closeAllConnections()`; bounded `EADDRINUSE` retry on `ExecutorListener.listen()`.
  - `packages/executor/src/link.ts`: 3-step fast jittered reconnect (`[200, 400, 700] ms ±20%`) on WS `1012` before standard backoff.
  - `channel/lark-bot/src/adapter.ts`, `channel/lark-bot/src/module.ts`: wire `init.onState({ connected })`.
  - `channel/mail/src/imap.ts`, `channel/mail/src/adapter.ts`, `channel/mail/src/module.ts`: wire `init.onState({ connected })`.
  - `channel/http-webhook/src/adapter.ts`, `channel/http-webhook/src/module.ts`: `closeAllConnections()`, bounded `EADDRINUSE` retry on `listen()`, wire `init.onState({ connected })`.
  - `channel/persona/src/webhook.ts`: `closeAllConnections()`, bounded `EADDRINUSE` retry on `listen()`, `PRAGMA busy_timeout = 5000`.
  - `channel/provider/src/store.ts`: `PRAGMA busy_timeout = 5000`.
  - `channel/mailbox/src/http.ts`, `channel/mailbox/src/mailbox.ts`: retry primary `port` with bounded backoff (up to 2 s) before shifting to `port + 1..port + span`; expose listener state.
  - Tests: `packages/kernel/test/handover-lifecycle.test.ts` (`#TS-1 #TS-2 #TS-10`), `packages/executor/test/reconnect-1012.test.ts` (`#TS-4`).

- **Part 3 — Standalone Keeper Package (`packages/keeper/`)**:
  - `packages/keeper/package.json`, `packages/keeper/tsconfig.json`, `packages/keeper/src/index.ts`.
  - `packages/keeper/src/slots.ts`: `a`/`b`/`current` atomic symlink swap, `keeper.json` atomic read/write preserving unknown keys, `activePid` / `pending.pid` / `dbMinReaderVersion` tracking, `failed` / `served` / `pending` (with `irreversible` + `backupPath`), schema-gated `settle()` with orphan PID await/reap.
  - `packages/keeper/src/stage.ts`: stage from local dir, `.tar.gz`/`.tgz`, or manifest+SHA-256 into spare slot; `--seed` only-if-absent-or-newer logic; `slot.json` metadata.
  - `packages/keeper/src/control.ts`: `keeper.sock` (`0600`) JSONL server & client (`status`, `update`, `rollback`, `keeper-reload`, `restore-backup`, streaming progress, single-keeper lock, clean flush+close+unlink before `execve`).
  - `packages/keeper/src/supervisor.ts`: state machine (`steady`, `prewarming`, `handing_over`, `probation`, `stepping_back`, `rescuing`, `degraded`), process-group child management (`detached: true`, strict `'exit'` fence + `-pid` `SIGKILL` fallback, `settle()` orphan reaping), readiness gate, probation health loop, schema-gated rollback/rescue with anti-ping-pong `spent` map, bounded step-back retries → `degraded`, `SIGTERM`/`SIGINT` drain propagation, `process.execve` keeper-reload.
  - Tests: `packages/keeper/test/slots-state.test.ts` (`#TS-6 #TS-7 #TS-8`), `packages/keeper/test/stage.test.ts` (`#TS-5`), `packages/keeper/test/supervisor.test.ts` (`#TS-6 #TS-8 #TS-9`).

- **Part 4 — CLI Wiring, Tenants/AG-UI/Bridge, Multi-Process E2E & Docs**:
  - `packages/daemon/package.json`: add `@agents-io/keeper`.
  - `packages/daemon/src/ag-ui.ts`: bounded `EADDRINUSE` retry on `listen()` and `closeAllConnections()` on `close()`.
  - `packages/daemon/src/tenants.ts`: `prepareAll()` for prewarm, bounded-parallel `attach()`, `stopAll(o?: GatewayStopOptions)` returning `{ clean, timedOut }`, `healthProbe()`, `backupAll(destDir)` for tenant DBs.
  - `packages/daemon/src/serve-keeper.ts` *(new)*: keeper-mode `serve` lifecycle (`prewarm` without `probeHarnesses()` → `prewarmed` with DB paths → `backup` → `activate` with fresh config/tenant re-resolve → `serving` with live `dbMinReaderVersion` before async harness probe → `health` → `drain` → `released` + `process.exit(0)`), `process.on('disconnect')` automatic self-drain + `15s` hard-exit watchdog on keeper death, auto-provisioned stable `<dataDir>/run/host.token`, `slots.sync` bridge into `GatewayOptions`.
  - `packages/daemon/src/host-cmd.ts` *(new)*: `aio host keep|status|check|update|rollback|restore-backup|version|keeper-reload` with its own `parseArgs()` (`--wait` & `--wait-probation` booleans), `--json`, exit codes, actionable error hints, and `keeper-reload` ready polling.
  - `packages/daemon/src/cli.ts`: add `'host'` to `hostOnly` (`cli.ts:4910`), dispatch `host` early before `parseCli()`, add `--version` / `-V` alias, route `serve` through `serve-keeper.ts` when `AIO_KEEPER_CONTROL=1`.
  - `packages/daemon-e2e/test/two-slot.test.ts` *(new)*: multi-process E2E verification suite (below).
  - `docs/INVARIANTS.md` (`TS-1`–`TS-10`), `docs/HOSTS.md` (`§4.43` Two-Slot Host Updates + `§5` CLI), `docs/DEPLOY.md` (deployment guide for single-machine `systemd`/`launchd` and container orchestrators Docker/Kubernetes, including RWO storage, locks, and update/rollback procedures).

### 6.4 Mandatory Multi-Process E2E Test Scenarios (`packages/daemon-e2e/test/two-slot.test.ts`)

All tests spawn real `aio host keep` + child `aio serve` processes against a temporary `<dataDir>` and `<slotsDir>`:

1. **Prewarmed handover, process-exit fence & fake-channel consumer gap (`#TS-1 #TS-2 #TS-3`)**:
   - Run Slot A with a fake module channel recording exact `connectedAt` / `disconnectedAt` timestamps and asserting concurrent active consumer count **never exceeds 1** (and `host.lock` holder count never exceeds 1, including a hung-channel timeout test proving process-group `SIGKILL` completes before Slot B activates).
   - Run `aio host update <slot-b-dir> --wait --json`: assert Slot B prewarmed without opening SQLite or spawning harness probes, zero overlap occurred, `consumerGapMs < 1500`, and `aio host status --json` transitions `prewarming` → `handing_over` → `probation` → `steady` with `slots/current` flipped to `b`.
2. **State continuity & WS `1012` fast reconnect (`#TS-4`)**:
   - While Slot A runs: queue interactive inputs behind a turn (`RS-6`), hold an open approval request on an adopting harness (`RS-7` / `RS-3`), arm a `listen_timer`, register a schedule (`SC-1`), and attach a remote `aio-exec` (verifying WS `1012` fast reconnect < 600 ms).
   - Perform `aio host update`: assert zero lost or duplicated inputs, open request remains answerable once on Slot B, timer and schedule fire once, and a concurrent `aio` CLI call mid-handover succeeds via `LocalClient` transient retry.
3. **Read-only pre-flight check blocks bad update with zero gap (`#TS-5`)**:
   - Stage a broken Slot B (bad config / throwing module) and run `aio host update`: assert static `--against-schema` check fails before drain without opening SQLite (main DB + WAL frames byte-identical), Slot A keeps the same PID with 0 ms gap, and Slot B's version is quarantined.
4. **Probation failure (including disconnected channel) & step-back preserving live writes (`#TS-6 #TS-7`)**:
   - Case 4a: Slot B serves briefly, admits & completes a live user message + settled outbox send (writing additive schema v2 with `min_reader=1`), then fails health probes (or crashes) during probation. Assert keeper stops Slot B, restores Slot A with zero overlap, marks Slot B in `failed` (`--retry` required), **preserves live probation rows on Slot A**, and keeps `aio_schema_meta.schema_version = 2` monotonically (no downgrade!).
   - Case 4b: Slot B starts a channel that stays `connected: false` past `channelGraceMs` (simulating broken `lark-bot`/`mail` credentials): assert probation catches it and automatically steps back.
5. **Irreversible migration gate, `VACUUM INTO` backup & safe crash handling (`#TS-7 #TS-8`)**:
   - Stage Slot B with `MIN_READER_VERSION > Slot A.SCHEMA_VERSION`: assert `aio host update` exits `65` (`incompatible_rollback_schema`) without touching Slot A.
   - Re-run with `--allow-irreversible-migration`: assert `0600` `VACUUM INTO` backup is created in `<dataDir>/backups/`, `slots/current` flips at cutover, `aio host rollback` and `TS-9` rescue refuse incompatible Slot A, and `SIGKILL`ing the keeper mid-probation resumes Slot B instead of boot-looping Slot A.
6. **Keeper crash mid-probation (orphan reaping), `degraded` fallback & post-probation rescue (`#TS-8 #TS-9`)**:
   - Reversible update: `SIGKILL` keeper mid-probation while detached Slot B is serving, restart `aio host keep` from `slots/current` → assert Slot B self-drains on IPC `disconnect` (and also test a wedged Slot B ignoring `disconnect` being reaped by `settle()` via `pending.pid` `SIGTERM` → `-pid` `SIGKILL`), `settle()` marks candidate failed, and Slot A cleanly acquires `host.lock` and boots without entering `degraded`.
   - Confirmed Slot B later crash-loops (`5` quick exits) → rescue steps back once to Slot A without ping-ponging.
   - Corrupt both slots → keeper enters `state: 'degraded'` while keeping `keeper.sock` up.
7. **CLI `$AIO_TENANT` safety, `keeper-reload` & host protocol (`#TS-10`)**:
   - Verify `AIO_TENANT=foo aio host status --json` ignores `$AIO_TENANT`, `aio host update --wait` and `--wait-probation` parse cleanly, `aio host keeper-reload` cleanly hands off `keeper.sock` via `process.execve`, and `host.hello` (`host.slots`), `host.slots.status`, `AdminStatus.slots`, and host-role `optIn: ['slots']` (`slots.changed`) match `aio host status --json`.

**Required verification gates per part**: `pnpm build`, `pnpm schema` (Part 1), targeted unit + multi-process e2e tests, `pnpm invariants:check`, `pnpm boundaries:check`.
