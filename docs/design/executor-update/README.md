# Executor Auto-Update — Stage 0 Design Note

- **Status**: Stage 0 design (revised after adversarial review)
- **Baseline commit**: `b7da3a26` (`origin/main`)
- **Guiding principles**: Compose general capabilities (Decision 56 — simple over complex, explicit over implicit, one obvious way; no special-case machinery when composing existing capabilities works); strict boundary hygiene (`scripts/boundaries.json`, no vendor names in core where capability flags suffice).

---

## 1. Current State on Disk, Surroundings, and Wire Skew

### 1.1 What an executor is on disk today

`@agents-io/executor` (`packages/executor/`) is a pure-ESM TypeScript program (`bin: { "aio-exec": "./dist/main.js" }`, plus a hard/symlink `aio` on executor-only machines handled by `invokedAsAio()` / `aioLauncher()` in `packages/executor/src/main.ts`).

Verified dependency & native-addon audit (`packages/executor/package.json`, `scripts/boundaries.json`):
- **Workspace dependencies**: derived transitively from `@agents-io/executor`'s `workspace:*` dependencies in `package.json` (`@agents-io/protocol`, `@agents-io/keeper`, `@agents-io/harness-acp`, `@agents-io/harness-claude-code`, `@agents-io/harness-codex`, `@agents-io/harness-jsonl-bridge`; never `kernel` or `session`).
- **External runtime dependencies**: `@sinclair/typebox`, `ws`, `@anthropic-ai/claude-agent-sdk` (pure JS ESM; `harness/claude-code` invokes the machine's own `claude` CLI on `PATH`, never the SDK's optional platform binary packages).
- **Zero native `.node` addons**: no `node:sqlite`, `better-sqlite3`, or `node-pty` anywhere in the executor dependency graph (`ws`'s optional native peers `bufferutil` / `utf-8-validate` are unused and excluded). External tools (`claude`, `codex`, `herdr`) are discovered on `PATH` and spawned as subprocesses.

Build artifacts today:
1. **Compiled JS (`pnpm build` -> `tsc -b`)**: `packages/executor/dist/main.js`, run with Node.js `>=24`.
2. **Standalone compiled binary (`scripts/build-exec.mjs`)**: `bun build --compile` per OS/arch (`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`), ~90–110 MiB raw (~26–41 MiB compressed), installed by `scripts/install-exec.sh` into `~/.local/bin/aio-exec` + hard link `aio`.

Runtime state & config layout (`packages/executor/src/paths.ts`):
- **Config** (`0600`): `--config` / `$AIO_EXEC_CONFIG` / `$XDG_CONFIG_HOME/aio-exec/config.json` (`ExecutorConfigSchema`, closed with `additionalProperties: false`).
- **State** (`0700`): `--state` / `$AIO_EXEC_STATE` / `$XDG_STATE_HOME/aio-exec`:
  - `lock` (`0600`, `O_EXCL` PID + boot-time lock)
  - `hosts/<hostId>/{token, dial.sha256, journal/seg-NNNNNN.jsonl, session-tokens/<bid>}`
  - `joins/<sha256(code)>`, `session-files/`, `reach.sock` (or `/tmp/aio-r-<uid>-<hash12>/s.sock` when `> 99` bytes), and pane launch socket.

### 1.2 How executors start in each surrounding

| Surrounding | How it starts today | How updates happen today |
|---|---|---|
| **Service manager on a workstation / server** (systemd unit or macOS launchd LaunchAgent/LaunchDaemon) | Runs `aio exec run` (or `aio-exec run`) directly. | Manual login to each machine: fetch/rebuild or re-run `install.sh`, then restart service — cutting all running driven headless turns. |
| **Standalone supervised container** (Docker / Kubernetes / Podman) | Container entrypoint runs `aio exec run --state <vol> --config <cfg>` with a persistent RWO volume for state/config. | Rebuild/pull container image and recreate container — cutting all running turns. |
| **Host's own local child (`executors.local: true`)** | `LocalChild` (`harness/remote/src/local.ts`) spawns `localExecutorProgram()` with `AIO_EXEC_WITH_PARENT=stdin` from the host's own active slot (`packages/daemon/src/exec.ts`). | **Already tracks the host**: `executors` stops `LocalChild` in `prepareHandover()` and the new host slot spawns its own matching `aio-exec`. |

### 1.3 Wire protocol version & feature-list skew tolerance

Transport (`packages/protocol/src/exec-wire.ts`): WebSocket subprotocol `EXEC_SUBPROTOCOL = 'aio-exec.1'`, `EXEC_VERSION = 1` (`welcome.v`), path `EXEC_PATH = '/executor'`. Handshake sequence:

1. Host -> Executor: `welcome { t: 'welcome', v: 1, hostId, hostEpoch, linkEpoch, limits, features: EXEC_HOST_FEATURES }`
2. Executor -> Host: `hello { t: 'hello', jid, instanceId, syncN, exec: { impl, version, features: EXEC_FEATURES }, inventory, defaults, buffer, bindings, observed?, observedRev?, pane? }`
3. Host -> Executor: `resume { t: 'resume', acks, racks, bindings, jidKnown, syncN }`

**What tolerates skew**:
- Unknown frame `t` values are silently ignored by both `Dialer.onFrame` (`packages/executor/src/link.ts`) and `HostLink.onMessage` (`harness/remote/src/link.ts`).
- Unknown top-level properties on `welcome`, `hello`, `resume`, `ack`, `rack`, `res`, `ev`, `q`, `qr`, `rpc.*`, `ping`, `pong`, and `bye` are ignored by TypeBox `check()` (they do not set `additionalProperties: false`).
- Feature-gated behavior: host checks `hello.exec.features` (`EXEC_FEATURES`) before sending newer ops (`q`, `open.pane`, `namedModel`, `respond`, `respond.driven`, `paneClose`, `reachToken`); executor checks `welcome.features` (`EXEC_HOST_FEATURES`) before emitting newer event/cap shapes (e.g., `forHost()` downgrades `launch.material` / `session.compacted`, caps `observed` at 64 vs 512).

**What breaks skew**:
- Changing `EXEC_SUBPROTOCOL` (`'aio-exec.1'`) or `ExecWelcome.v` (`1`) fails upgrade/handshake (`EXEC_CLOSE.protocol = 4400`).
- Sending unknown fields inside `open`, `startTurn`, `open.pane`, or `run` fails `execRefusedField()`'s closed allowlists (`field_refused`).
- Sending an unrecognized `HarnessEvent.body.t`, `ExecCmd.op`, or invalid `ExecError` shape fails TypeBox `check()` -> closes link `4400` (`HostLink`) or returns `bad_command` (`Dialer`).

**Version-tracking gaps on `b7da3a26`**:
1. `EXEC_IMPL_VERSION = '0.1.0'` is hardcoded (`packages/executor/src/bindings.ts:150`) and never reads `release.json` or `package.json`.
2. `ExecutorHost.sync()` (`harness/remote/src/host.ts:892-895`) persists `exec_json = { defaultCwd?, features, pane? }` and discards `hello.exec.version` and `hello.exec.impl`.
3. `ExecWelcome` carries no host release version or update offer metadata.

---

## 2. Update Mechanism Composed from `@agents-io/keeper`

### 2.1 Decision 56 Composition Table

| Capability needed | Existing general capability composed from | Generalization / minimal addition | Duplication avoided or removed |
|---|---|---|---|
| **Two-slot layout, atomic `current` swap, lock, quarantine (`failed[]`), orphan reaping** | `@agents-io/keeper` (`slots.ts`: `a/`, `b/`, `current`, `keeper.json`, `.lock`, `reapRecordedOrphans`, `settle`) | Pass `schemaVersion: 1, minReaderVersion: 1` for executor slots; wire profile `isExpectedProcess` predicate into both `reapOrphanPid()` and `confirmAdoptedProcessStopped()`; add deterministic short-socket fallback for `keeper.sock`/`adopt.sock` when `<slotsDir>` exceeds OS `sun_path` limit (matching `host-lock.ts` / `reachSocketPath`). | Zero second slot store, lock, or quarantine file format. |
| **Safe staging, streaming SHA-256 + 64 KiB tar header safety, `--seed`, SemVer compare** | `@agents-io/keeper` (`stage.ts`: `stageSlot`, `seedSlot`, `sha256File`, `inspectGzipTarHeaders`, `compareSemver`) | Introduce `SlotProgramProfile` (entry candidates, `versionArgs`, `checkArgs` builder, `serveArgs` builder, `keepArgs`, `fingerprintCompanions`, `isExpectedProcess`) with `HOST_SLOT_PROFILE` as default. Add bounded `maxBytes`, `https -> http` redirect rejection, and connect/idle timeouts to `downloadToFile`. | Zero second tarball verifier, unpacker, or SemVer parser. |
| **Keeper code fingerprinting & zero-gap `keeper-reload`** | `@agents-io/keeper` (`fingerprint.ts`, `supervisor.ts` `handleKeeperReload` / `adopt.sock` + `process.execve`) | Parameterize `fingerprint.ts` companion paths via profile; replace `import.meta.url` in `fingerprint.ts` (and shared `release.ts`) with explicit `ownRoot` / `AIO_SLOT_DIR` / `process.argv[1]` resolution; use `profile.keepArgs` in `handleKeeperReload()`. | Zero second supervisor reload path; keeps single-file build graph clean. |
| **Prewarm, handover, probation, automatic step-back & rescue** | `@agents-io/keeper` (`supervisor.ts`: `KeeperSupervisor`, `control.ts`: `keeper.sock`, `packages/protocol/src/slots.ts`: `KEEPER_PROTOCOL_VERSION = 1`) | Executor child speaks existing `KeeperToDaemonMsg`/`DaemonToKeeperMsg`. Map each configured host link onto `DaemonServingChannel` & `DaemonHealthyMsg` (adding optional `connectedChannelKeys?: string[]` so multi-host probation checks per-key regression against `prevConnectedChannels`, not global `channelsDisconnected > 0`). Add distinct `force?: boolean` to `KeeperControlRequest` (`cmd: 'update'`). | Zero second supervisor state machine, IPC protocol, or probation loop. |
| **Release version discovery** | `release.json` convention (`packages/daemon/src/release.ts`: `readReleaseVersion`, `resolveReleaseRoot`) | Share pure `readReleaseVersionFromRoot` helper (no `import.meta.url`) in `@agents-io/keeper` so both host and executor read `<slot>/release.json` -> `package.json`. | **Removed**: hardcoded `EXEC_IMPL_VERSION = '0.1.0'` in `packages/executor/src/bindings.ts`. |
| **Air-gapped release transport** | Existing authenticated `aio-exec.1` WebSocket link (`exec-wire.ts`) + chunked pull pattern (`blob.get` in `host.ts`) | **Minimal new mechanism** (cannot be expressed without wire frames): feature-gated `update` (`welcome.release`, `update.offer`, `update.apply`, pull-based `update.chunk.get`/`update.chunk`, `update.status`), dispatched asynchronously off `Dialer`'s serial `inbox`. | Reuses existing machine bearer auth, TLS/proxy path, and WS connection — no second HTTP server, credential, or port. |
| **Per-executor policy & CLI/Admin control** | `executors.observe.adopt` config shape (`string \| Record<string, Mode>`) + `executors` module `module.connect` CLI & `admin.routes` (`harness/remote/src/feature.ts`) | Add `executors.update` section (`policy`, optional `bundle`, optional `url`), `aio executor update NAME\|--all` subcommand, and `POST /api/executors/:machine/update`. | One config shape, one CLI dispatch path, zero special-case host RPCs. |
| **Running turn survival across handover** | `aio-hold` (`harness/claude-code`), Codex Unix `app-server` (`harness/codex`), `reopenObserved`/`reopenPanes` (`packages/executor`), `HX-9`/`HX-11` (`respond.driven`, `esid`, `openRequests`) | Register `hold-daemon` via `HarnessModule.cli` (both daemon & executor), remove `import.meta.url` from `hold-client.ts`/`hold-daemon.ts`, add short-path `hold.sock` fallback, await detach flush & reattach-ready barrier, preserve settings overlays on detach, run `adoptHeldSessions()` before `settleOrphans()`. | Zero new turn-hold daemon or request-answering protocol; also fixes existing `single-file.local.test.ts` failure on `main`. |
| **Display & host-app read surface** | `PlacementMachine` (`machines` frame, `aio executor list --json`, `KernelContext.placement.machines()`) + `MachineListEntry` (`GET /api/executors`) | Add additive `version`, `versionRelation`, and `update` fields directly on `PlacementMachine` and `MachineListEntry`. `machines[0]` (`self: true` / `local`) carries the host's own `version` — no duplicate `hostVersion` wrapper needed. | Zero new host-only status frame; zero edits to `packages/kernel/src/local-server.ts`. |

### 2.2 Platforms & Release Payload

The host runs on one OS/arch and cannot cross-compile native binaries for every executor platform. Because `@agents-io/executor` has **zero native `.node` addons**, v1 standardizes on one **platform-independent portable JS tarball** serving every OS and CPU architecture (macOS arm64/x64, Linux x64/arm64, containers):

- **Artifact**: `aio-exec-portable-<version>.tar.gz` (~2–3 MiB gzipped) + `aio-exec-portable-<version>.tar.gz.sha256`
- **Archive layout** (resolves bare `@agents-io/*` ESM specifiers completely standalone outside any pnpm monorepo):
  ```text
  release.json                                      # { "version": "<SemVer>", "format": "portable-js", "node": ">=24", "entry": "packages/executor/dist/main.js" }
  package.json                                      # { "type": "module", "private": true }
  packages/protocol/{package.json,dist/}
  packages/keeper/{package.json,dist/}
  packages/executor/{package.json,dist/}
  harness/acp/{package.json,dist/}
  harness/claude-code/{package.json,dist/}
  harness/codex/{package.json,dist/}
  harness/jsonl-bridge/{package.json,dist/}
  node_modules/
    @agents-io/protocol             -> ../../packages/protocol
    @agents-io/keeper               -> ../../packages/keeper
    @agents-io/executor             -> ../../packages/executor
    @agents-io/harness-acp          -> ../../harness/acp
    @agents-io/harness-claude-code  -> ../../harness/claude-code
    @agents-io/harness-codex        -> ../../harness/codex
    @agents-io/harness-jsonl-bridge -> ../../harness/jsonl-bridge
    @agentclientprotocol/sdk/       # pure JS
    @sinclair/typebox/              # pure JS
    ws/                             # pure JS (optional native peers bufferutil, utf-8-validate explicitly excluded)
    zod/                            # pure JS
    @anthropic-ai/claude-agent-sdk/ # pure JS (optional @anthropic-ai/claude-agent-sdk-<os>-<arch> explicitly excluded)
  ```
  The workspace package set is derived transitively from `@agents-io/executor`'s `workspace:*` dependencies in `package.json` (no hand-maintained list in `scripts/build-exec-bundle.mjs` or `harness/remote/src/update-bundle.ts`), and `packages/executor/dist/main.js` is packed executable (`0755`). The relative symlinks under `node_modules/@agents-io/*` stay strictly inside the archive root, passing both `inspectGzipTarHeaders()` (`packages/keeper/src/stage.ts:677-706`) and `verifyExtractedTree()` (`stage.ts:859-886`). Both `scripts/build-exec-bundle.mjs` (on build and via `--verify`) and `scripts/smoke-exec.sh <dist> portable` extract the tarball outside the monorepo, verify every static and dynamic `@agents-io/*` import in bundled `dist` resolves, and run `aio skill status --json`, `aio exec check --json`, and `aio exec version --json` through an `aio` symlink.
- **What the executor machine must have installed**:
  - **Node.js `>=24`** (matches root `package.json` `engines.node`; provides `process.execve`, `node:crypto`, ESM).
  - **`tar`** (standard on macOS/Linux; already required by `@agents-io/keeper` `stage.ts`).
  - **Harnesses** (`claude`, `codex`, `herdr`, etc. on `PATH`), managed independently of `aio-exec`.
- **Standalone compiled binaries**: Out of scope for v1 auto-update. `stage.ts` `loadManifest()` stays flat `{ version, url, sha256 }`; machines needing remote self-updates run portable JS on Node.js `>=24`.
- **How the host locates its matching executor bundle**:
  1. Explicit `executors.update.bundle` path in `aio.config.json` (`.tar.gz` file or directory containing `aio-exec-portable.tar.gz`).
  2. Prebuilt `<releaseRoot>/executor-bundle/aio-exec-portable.tar.gz` shipped inside the host's own release slot (produced by `scripts/build-exec-bundle.mjs` during host release packaging).
  3. On-demand fallback in dev/monorepo deployments: if `<releaseRoot>/packages/executor/dist/main.js` exists, the host builds and caches `<dataDir>/exec-bundles/aio-exec-portable-<version>.tar.gz` once per host version (pure Node + `tar`), caching `{ path, sha256, size }`.
  4. If none is available (and no `executors.update.url` is configured), the host omits `welcome.release` and `aio executor update` fails honestly (`no_bundle`).

### 2.3 Wire Protocol for Offering & Bounded Air-Gapped Transfer

All additions are strictly additive and gated on `EXEC_FEATURES.update = 'update'` and `EXEC_HOST_FEATURES.update = 'update'`:

1. **Offer on `welcome` (Host -> Executor)** — additive optional field (ignored by older executors):
   ```ts
   release?: {
     version: string;             // SemVer matching host release
     format: 'portable-js';
     sha256: string;              // lowercase 64-hex SHA-256 of .tar.gz
     size: number;                // exact byte length (capped at 64 MiB)
     url?: string;                // optional https:// URL for direct fetch when reachable
     policy: 'automatic' | 'offered' | 'pinned';
   };
   ```
   When the host updates or config reloads with a new policy/release, live links advertising `'update'` receive `{ t: 'update.offer', release }`.

2. **Explicit trigger `update.apply` (Host -> Executor)** — sent only when executor advertises `'update'`:
   ```ts
   { t: 'update.apply', id: string, release: ExecReleaseOffer, retry?: boolean, force?: boolean }
   ```
   Triggered by `aio executor update <name>|--all [--force] [--retry]` or `POST /api/executors/:machine/update`.

3. **Asynchronous dispatch & bounded pull-based transfer**:
   - **Non-blocking dispatch**: `Dialer.onFrame` (`packages/executor/src/link.ts`) MUST dispatch `update.offer`, `update.apply`, and `update.chunk` **asynchronously off the serial `inbox` promise chain** (matching `HostLink.dispatchRpc` at `harness/remote/src/link.ts:183`), so disk I/O, HTTPS downloads, and `KeeperControlClient` calls never block `cmd`, `ack`, `ping`, or `rpc.res`.
   - **Optional direct HTTPS fetch (`release.url`)**: If `release.url` is present (`https://`), the executor tries streaming it first with:
     - `maxBytes = release.size` (`<= 64 MiB`; abort immediately on overflow),
     - `redirect: 'manual'` loop (max 5 redirects), re-validating every `Location` with `assertAllowedUrl()` so `https://` -> `http://` downgrades are rejected,
     - connect + per-chunk **idle** timeout (15 s idle, not 15 s total, so slow WAN links succeed).
     If unreachable (air-gapped / host-only) or absent, the executor falls back to WS chunk pull.
   - **WS pull-based chunk transfer (Executor -> Host -> Executor)**:
     - Request: `{ t: 'update.chunk.get', id: string, sha256: string, offset: number, length: number }`.
     - Validation on host: require `sha256` matches current served bundle (else `{ ok: false, error: { code: 'bundle_changed', message: '...' } }`, upon which executor deletes `.part` and waits for/uses the newer offer); require `Number.isInteger(offset) && offset >= 0 && offset < bundle.size` and `1 <= length <= 262_144` (256 KiB raw -> `<= 350 KiB` base64 JSON, well below `EXEC_LIMITS.maxFrame = 2 MiB`).
     - Backpressure & concurrency: at most **1 chunk in flight per link**, max **4 concurrent chunk reads across all machines** on the host, and host checks `ws.bufferedAmount <= 1_048_576` (yielding briefly if high) before writing `update.chunk`.
     - Response: `{ t: 'update.chunk', id: string, ok: true, offset, size, base64, eof }` or `{ t: 'update.chunk', id, ok: false, error: { code, message } }`.
   - **Integrity, resume & cleanup**:
     - Executor writes to `0600` `<stateDir>/updates/<sha256>.part` (resuming from `.part` byte length on transient link drops while `sha256` matches), verifies byte count === `release.size` and streaming `sha256File()` === `release.sha256`, atomically renames to `<sha256>.tar.gz`, and invokes `KeeperControlClient(keeperSock)` with **`{ cmd: 'update', source: archivePath, sha256: release.sha256, retry, force, wait: false }`** (never blocking the IPC `drain` handler).
     - `stageSlot()` re-verifies SHA-256 and streaming 64 KiB tar headers before unpacking into the spare slot.
     - Executor prunes stale `.part` and staged `.tar.gz` files under `<stateDir>/updates/` on startup and after staging completes.

4. **Status reporting (Executor -> Host)**:
   - On `hello` (additive `update?: ExecUpdateReport`) and live via `{ t: 'update.status', report: ExecUpdateReport }`:
     ```ts
     type ExecUpdateReport = {
       managed: boolean;              // true when running under `aio exec keep`
       state: ExecutorUpdateState;
       targetVersion?: string;
       activeSlot?: 'a' | 'b';
       keeperRestartNeeded?: boolean;
       quarantinedVersion?: string;
       error?: string;
     };
     ```

### 2.4 Per-Executor Policy, Multi-Host Probation, Step-Back, Quarantine & `--wait`/`--all`

Configured in one place in `aio.config.json` (a scalar or a per-machine map, the shape the former `executors.observe.adopt` had):

```json
{
  "executors": {
    "update": {
      "policy": { "*": "offered", "workstation-1": "automatic", "lab-box": "pinned" },
      "bundle": "/optional/path/to/aio-exec-portable.tar.gz",
      "url": "https://optional.mirror/aio-exec-portable.tar.gz"
    }
  }
}
```

- `policy` accepts a single mode (`"automatic" | "offered" | "pinned"`) or a per-machine map with `"*"` fallback; default is **`"offered"`**.
- **Behavior matrix**:
  | Policy | On `welcome` / `update.offer` (`host > exec`) | `aio executor update --all` | `aio executor update <name>` | `aio executor update <name> --force` |
  |---|---|---|---|---|
  | `automatic` | Stages, switches, and proves probation automatically (unless version is in `failed[]`). | Updates (skips if current or quarantined unless `--retry`). | Updates. | Updates (overrides `same_version` / downgrade). |
  | `offered` (default) | Records `state: 'offered'`; does **not** restart. | Updates all behind `offered`/`automatic` live machines. | Updates. | Updates (overrides `same_version` / downgrade). |
  | `pinned` | Records `state: 'idle'` (still shows `versionRelation: 'behind'`). | **Skips** (`skipped: pinned`). | **Refuses** (exit `65`, `pinned`). | Updates explicitly. |
  | `local` (`executors.local`) | Managed by host's own two-slot handover. | **Skips** (`managed_by_host`). | **Refuses** (exit `65`, `managed_by_host`). | Refuses (`use aio host update`). |

- **Multi-host arbitration**:
  - Under `automatic`, an executor **never auto-downgrades** (`compareSemver(offer.version, activeVersion) > 0` required, and `offer.version` not in `failed[]`). If connected to multiple hosts advertising different newer versions, the highest SemVer wins.
  - Concurrent update triggers serialize on `keeper.sock` (`KeeperSupervisor` returns exit `75` busy while a handover/update is already in flight).

- **Multi-host probation, step-back, quarantine & automatic `keeper-reload` (reusing `KeeperSupervisor`)**:
  1. `stageSlot()` unpacks into spare slot (`a` or `b`), probes `<spare> version --json`, and runs read-only `<spare> check --config <cfg> --json` (zero lock, zero dial). Failure leaves the running slot untouched (0 ms gap) and reports `state: 'failed'`.
  2. Keeper spawns `<spare> run` with `AIO_KEEPER_CONTROL=1 AIO_PREWARM=1`. Prewarm validates ESM + config and emits `prewarmed`.
  3. **Pre-cutover channel snapshot**: Before draining, `KeeperSupervisor` refreshes `lastKnownConnectedChannels` from `DaemonHealthyMsg.connectedChannelKeys` (additive optional `string[]` on `KEEPER_PROTOCOL_VERSION = 1`).
  4. Keeper sends `drain { reason: 'handover' }` to the active slot. Active slot sends `update.status { state: 'switching' }`, detaches adopting harnesses (§3), flushes journals, sends `bye { reason: 'executor_handover' }`, closes `reach.sock` & `launcher`, releases `stateDir/lock`, emits `released`, and exits (strict `'exit'`-before-`activate` fence with `-pid` `SIGKILL` escalation).
  5. Keeper sends `activate` to spare slot and enters `probation` (default `probationMs`: 60 s for executors, configurable via `--probation` / `AIO_EXEC_PROBATION_MS`; `channelGraceMs`: 30 s).
  6. New slot acquires `stateDir/lock`, adopts held harnesses (§3), cleans orphaned `session-files/`, binds `reach.sock`, starts `Dialer`s, and emits `serving { channels: [hostId -> connected] }`.
  7. **Per-key reconnect gate**: During probation, `KeeperSupervisor` polls `health` every 2 s. A host link reports `connected: true` (and appears in `connectedChannelKeys` as `host:<hostId>`) **only after completing `welcome` + `hello` + `resume`** (`Dialer.state === 'live'`). When `connectedChannelKeys` is present and `prevConnectedChannels.size > 0`, disconnect regression triggers only if a **previously-connected host key** fails to reconnect within `channelGraceMs` — so a second host that was already offline before the update never causes a false rollback!
  8. **Failure path**: Crash, exit, 3x missed health, or previously-connected host failing to reconnect within `channelGraceMs` -> `KeeperSupervisor` kills the candidate, quarantines its version in `keeper.json` `failed[]` (preventing automatic retry loops until a newer version or `--retry`), and boots the previous slot. The restored slot reconnects and reports `state: 'rolled_back'`, `quarantinedVersion`, and `lastHandover.reason`.
  9. **Success path & automatic remote `keeper-reload`**: Once probation elapses cleanly, `KeeperSupervisor` atomically flips `<slotsDir>/current`, records `served[prob.version] = now` (timestamp), clears `failed[]` for that version, and emits `slots.sync` -> executor reports `state: 'idle'` with the new `version`. Because operators do not log in to remote executor machines, when `keeperRestartNeeded === true && typeof process.execve === 'function'`, the executor keeper automatically triggers a zero-gap `keeper-reload` (`adopt.sock` + `process.execve` using `profile.keepArgs`) immediately after confirming probation!

- **`--wait` and `--all` CLI aggregation**:
  - `aio executor update <name> --wait [--timeout <dur>]`: sends `update.apply` and observes machine state transitions until terminal: `idle` at `targetVersion` -> exit `0`; `failed` or `rolled_back` (detected via `update.status` or reconnected `hello.update`) -> exit `1` with error/quarantined reason; timeout -> exit `124`.
  - `aio executor update --all [--wait] [--json]`: returns per-machine array `{ machine, action: 'updated' | 'started' | 'skipped' | 'failed' | 'rolled_back', reason?, fromVersion?, toVersion? }`; exits `0` when every non-skipped target succeeds, `1` if any target fails or rolls back.

### 2.5 `aio exec keep` in Both Surroundings & Legacy Executors

- **Command**: `aio exec keep [--slots-dir <dir>] [--state <dir>] [--config <file>] [--seed <dir>] [--link] [--probation <dur>]` (default `--slots-dir`: `<stateDir>/slots`).
  - **Safe seeding**: When `slots/current` is absent, `--seed <dir>` initializes `slots/a` + `slots/current -> a`. Auto-seeding from the running executor's own root is permitted **only when `<root>/release.json` exists** — never copying an unbuilt/dev git checkout (`.git`, full `node_modules`) by accident; dev checkouts require explicit `--seed <dir> --link`.
  - **The aio skill per harness + profile**: At each start the executor puts the aio skill in every config directory a harness of its machine reads skills from, one per harness + profile (`planSkillProfiles`, from each harness module's `defaults.skillDirs`: its own dir such as `~/.claude`, `~/.codex`, `~/.gemini/config`; one a variable of the executor names; one a configured instance names by its key or its own `env`; another usual place that exists, such as `~/.config/claude`; and the shared `~/.agents/skills`). A dir that exists gets it; one an instance or variable names is made when the harness is installed; the harness's own dir before its first run is `missing` (`not_created`) and a harness not installed is `not_applicable`. `hello.agentTools.skill.profiles` reports each with its instances and their profiles, the catalog names they take (`models.list`, waited for at most 3 s), and `current`, `missing`, `refused` (with why) or `not_applicable`; each hello looks at the files again (`recheckSkillProfiles`). `aio executor list` says it in one line.
  - **herdr's integration in every harness home**: herdr learns which session runs in a pane only from a hook it installs into the harness's config home (`herdr integration install claude|codex|antigravity-cli`, which reads the home from `CLAUDE_CONFIG_DIR` / `CODEX_HOME`, else the harness's default). Right after the skill, in the same homes (each harness module's `skillDirs[].herdr` names herdr's integration of it), and whenever the machine's providers name a home not seen yet (`ProviderService.onHomes`: a launcher's home, one added by path), the executor runs `herdr integration status` with that home in the harness's variable and `herdr integration install <target>` only when it is not current. Only where herdr is on the machine (`observe.herdrPath`, else on the service's or the login shell's PATH) and `observe.herdr` is not `off`; never in a home that does not exist, another user owns, or where herdr would put the hook outside it. `hello.agentTools.herdr` reports each home (`current`, `installed`, `failed` with why, `not_applicable` with why) and the herdr used; `aio executor list` adds `herdr: N homes: … current, … installed` and each failure.
  - **agents-io's session hook in every harness home**: in the same homes and the providers' ones, the executor writes `<stateDir>/session-hooks/aio-session-hook.sh` and puts it in each harness's own hooks: Claude Code `settings.json` SessionStart, Codex `hooks.json` SessionStart with its trust in `config.toml`, agy's `hooks.json` (`PreInvocation`, group `agents-io`). Ours is recognised by its command, appended once and replaced in its place when the script moved (Codex keys trust by position, so nothing else moves; its trust is written before the hook, and a `config.toml` keeping `hooks.state` in another form is left alone); the command is guarded, so a missing script never fails the harness; other tools' hooks and keys keep their place; a file that does not read, or a link that does not resolve, is left alone (`failed`, with why); another user's home is `not_applicable`. The harness runs it at each session start, `/new`, `/clear`, resume, and it writes which session its process runs into `<stateDir>/session-hooks/records/`, which the observer reads (observe-only §3.3a). `hello.agentTools.sessionHooks` reports the script and each home; `aio executor list` adds `session hooks: N homes: … current, … installed` and each failure.
  - **`aio` on PATH and default executor lookup**: At each start under the keeper the executor manages `$AIO_EXEC_BIN_DIR/aio` (default `~/.local/bin/aio`) running `<slotsDir>/current/<entry>`: a launcher script on the executor's own runtime, whatever `PATH` its caller has (`AIO_LAUNCHED_AS="$0" exec <runtime> <entry> "$@"`, recognised by its mark line). It logs what it found on `PATH` and what it did (and reports it in `hello.agentTools.aio`), updates stale/previous agents-io executor links and launchers, and never overwrites a daemon CLI symlink, another running executor's link, or any file/link not made by agents-io. `--link` now only links the seed (`--seed`). While running, `aio exec keep` registers its `{ pid, stateDir, slotsDir, configPath, reachSocket, keeperSocket }` under `${XDG_STATE_HOME || ~/.local/state}/aio-exec/running/<hash>.json` (atomic `0600`, unlinked on stop, dead PIDs pruned on lookup) so hand-opened agents (`aio whoami`, `agents`, `tell`, `ask`, `listen`, `timer`), `aio skill`, and `aio exec status` automatically find the running executor for any `--state` and `--slots-dir`. Explicit `AIO_SOCKET` / `--socket` and `--state` / `AIO_EXEC_STATE` always win; two live executors fail clearly (`ambiguous_executor`) rather than guessing. `aio exec status --json` includes an `aio` object (`path`, `target`, `kind`, `reachesExecutor`, `reason?`) reporting which `aio` is first on `PATH` and whether it reaches this executor.
  - **Socket path length (`sun_path`)**: `keeperSocketPath(slotsDir)` and `keeperAdoptSocketPath(slotsDir)` use `<slotsDir>/keeper.sock` / `<slotsDir>/adopt.sock` when `<= MAX_UNIX_SOCKET_PATH_BYTES` (103 on macOS, 107 on Linux), falling back deterministically to `<tmpdir>/aio-k-<uid>-<sha256(realpath(slotsDir)).slice(0,12)>/{k,a}.sock` (`0700` non-symlink parent dir, matching `host-lock.ts` and `reachSocketPath`) so long home directories or macOS temp paths never fail.
  - **Service manager (systemd / launchd)**: Unit runs `aio exec keep --state ... --config ...`. On systemd, configure `KillMode=process` so `herdr` tabs and detached `aio-hold` workers are not SIGKILLed during handover; on intentional `systemctl stop`, `aio exec keep` handles `SIGTERM` by sending `drain { reason: 'shutdown' }` which terminates held workers cleanly (leaving zero orphans).
  - **Container**: `ENTRYPOINT` / `CMD` runs `aio exec keep --slots-dir /data/slots --state /data/state --config /data/config.json --seed /app` on an RWO volume (`/data`). Image upgrades seed newer versions automatically (`seedSlot`, `TS-5`); between image upgrades, the host updates the executor in-place into `/data/slots/{a,b}`.
- **Older or unmanaged executors**:
  - **Older executor (no `EXEC_FEATURES.update`)**: Host never sends `update.*` frames; `PlacementMachine.update` reports `{ policy, state: 'unsupported', managed: false }`. `aio executor update NAME` exits `65` with an actionable message.
  - **Current executor started directly with `aio exec run` (no `AIO_KEEPER_CONTROL=1`)**: Advertises `EXEC_FEATURES.update` and reports `update: { managed: false, state: 'unmanaged' }`. `aio executor update NAME` exits `65` (`unmanaged: start this executor with 'aio exec keep'`).

---

## 3. Running Turns & Open Requests Across an Executor's Own Update

### 3.1 Composing `aio-hold` and `HX-9`/`HX-11` for Zero-Cut Handover

To preserve running turns across an executor's own update without duplicating process-holding machinery, we compose directly from `harness/claude-code`'s `aio-hold` (`RS-3`), `harness/codex`'s detached Unix `app-server` (`RS-2`), `packages/executor`'s `reopenObserved`/`reopenPanes`, and `HX-9`/`HX-11`:

1. **Single-file-safe `aio-hold` spawning (both daemon and executor) + `sun_path` fallback**:
   - Register `HOLD_DAEMON_COMMAND = 'hold-daemon'` via `claudeCodeHarnessModule.cli` (`harness/claude-code/src/module.ts`, matching `TUI_BRIDGE_COMMAND`) AND dispatch `aio-exec hold-daemon --socket <path> ...` in `packages/executor/src/main.ts` (matching `pane-launch`).
   - Add `daemonCommand?: { command: string; args: string[] }` to `HoldOptions` (`harness/claude-code/src/hold-protocol.ts`). Both `packages/daemon` and `packages/executor` inject `daemonCommand` (`[...selfCommand(), 'hold-daemon']`); `resolveHoldDaemonCommand()` falls back without `import.meta.url` (resolving via `process.argv[1]` / workspace dist path for direct unit tests like `hold.test.ts`), and `hold-daemon.ts` exports `runHoldDaemonCli(argv)` instead of calling `fileURLToPath(import.meta.url)` — fixing the pre-existing `single-file.local.test.ts` failure on `main` while keeping host-side `aio-hold` (`restart-claude.e2e.test.ts`) working!
   - **Short-path `hold.sock` fallback**: Compute `HoldOptions.socketPath` with a deterministic short-path fallback (matching `reachSocketPath`: `<stateDir>/claude-hold/hold.sock` if `<= 99` UTF-8 bytes, else `/tmp/aio-h-<uid>-<hash12>/h.sock` with `0700` symlink-checked dir), while keeping `turns/` snapshots in `<stateDir>/claude-hold`.
   - For driven headless `claude-code` instances on the executor (when user did not explicitly configure `hold`), default `hold` to `{ enabled: true, spawn: 'own', stateDir: join(stateDir, 'claude-hold'), socketPath: holdSocketPath(stateDir), daemonCommand: [...selfCommand(), 'hold-daemon'] }`.
   - `aio-hold` runs detached (`detached: true`, `unref()`, its own PGID), so `KeeperSupervisor`'s `-childPid` reap never kills held `claude` workers.

2. **Exact handover sequence & race elimination (old slot -> new slot)**:
   - **Step 1 — Old slot receives `drain { reason }`**:
     - **`reason === 'shutdown'` (intentional service/container stop)**: runs `stop({ handover: false })` — calls `server.stop()` on all adapters (closing sessions and killing held workers cleanly so `systemctl stop` leaves zero orphaned `aio-hold` workers), closes `dialers` with `bye { reason: 'executor_stopping' }`, stops `reachServer` & `launcher`, releases lock, emits `released`.
     - **`reason === 'handover' | 'rollback'` (planned slot switch)**: runs `stop({ handover: true })` in strict order:
       1. Emit `update.status { state: 'switching' }` on live links.
       2. For every served adapter where **`probe.declares.adopts === true && probe.methods.includes('detach')`** (`ClaudeCodeHarness` with `hold`, `CodexHarness` with `unix`, adopting `bridge`): call `server.dispatch({ type: 'detach' })`.
          - **Awaited detach flush**: `HoldProcessClient.detach()` / `killAndDetach()` (`harness/claude-code/src/hold-client.ts:760-803`) flush the `{ t: 'detach' }` / `{ t: 'kill' }` frame over the socket (`detachAsync()` awaited by `ClaudeCodeHarness.detach()`, bounded to 500 ms) before returning so `process.exit(0)` after `released` never drops the frame before `aio-hold` reads it.
          - **Preserve settings overlays**: `ClaudeCodeHarness.open()` (`harness/claude-code/src/adapter.ts:720-723`) skips `removeSessionFile(layered.file)` in `session.onEnded()` when `session.isDetached === true`, keeping the active `--settings` overlay intact while the held CLI keeps running! (Also record `settingsFile?: string` in `HoldTurnSnapshot` so the new slot knows which file belongs to the live session.)
          - Idle sessions still terminate cleanly via `killAndDetach('SIGTERM')`.
       3. Non-adopting adapters (`!probe.declares.adopts`, e.g., stdio Claude Code with `hold: false`, stdio Codex): call `server.stop()`.
       4. Flush and fsync journals.
       5. Stop `dialers` with `bye { reason: 'executor_handover' }` (added to `EXEC_BYE_REASONS`).
       6. Stop `reachServer` & `launcher`, release `stateDir/lock`, emit `released`, and exit.
   - **Step 2 — New slot receives `activate` (BEFORE `settleOrphans()` and BEFORE dialing)**:
     1. Acquire `stateDir/lock` and open journals (do **NOT** wipe `session-files/` yet!).
     2. Run **`runtime.adoptHeldSessions()`**:
        - For every non-ended driven headless binding `b` in `journal.bindings` with an open turn (`intent`/`accepted`/`running`) or open `b.openRequests`, whose instance adapter has `adopts === true` and `b.nativeId !== undefined`:
        - **Hydrate `namedModel`**: If `b.open.namedModel !== undefined`, run `resolveFor(b.open.namedModel, inst)` + `withModel(...)` (matching `rebuild()` at `bindings.ts:2310-2336`) and store `this.resolved.set(b.bid, resolution)` on success so subsequent `startTurn` commands pass `sameModelProcess()` without `reopen_needed`.
        - **Adopt-only open + reattach-ready barrier**: Pass `adoptOnly: true` into `openSession(b.bid, b.gen, inst, { ...args, resume: b.nativeId })`:
          - In `ClaudeCodeHarness.open()`, when `adoptOnly: true` and `reattach` fails (dead `aio-hold`, missing snapshot, or `gap && !alive`), fail fast instead of falling through to `freshHold` and spawning a fresh idle CLI — eliminating false-positive adoption!
          - When `reattach` succeeds, await a bounded reattach-ready barrier (`q.initializationResult()` + initial buffered replay drain + `withdrawUnconfirmedRequests()`, bounded by `adapterDeadlineMs.open`) BEFORE `open()` resolves (and similarly await pending server request replay in `CodexHarness` `unix` reattach). This guarantees `live.openRequests` is fully hydrated BEFORE `hello` is sent and BEFORE `ExecutorHost.pump()` can deliver any `respond` queued during the handover gap!
        - **Verify real adoption & advance turn state safely**: Confirm that the opened session actually emitted `turn.adopted` (otherwise close it and exclude `b.bid` from `adoptedBids`). On confirmed adoption, keep the **exact same `b.bid` and `b.esid`** and append a lightweight journal record `{ k: 'turn.adopt', bid, turnId, inst: this.instanceId }` that sets `t.state = 'running'` and `t.inst = this.instanceId` (never leaving `t.state === 'intent'` with `t.inst === this.instanceId`, which would cause `helloState()` -> `'intent-inflight'` -> host resend `startTurn` -> executor `{ state: 'unknown' }` -> host `lose()`!). With `t.state = 'running'`, `Journal.helloState()` reports `'running'` and `ExecutorHost.sync()` advances any `'sent'` outbox row to `'accepted'` (`host.ts:965`).
        - Absorb duplicate internal `session.bound` / `turn.adopted` / already-known `request.opened` locally so the host sees continuous event numbers `x = lastX + 1, ...` on the same `(jid, bid, esid)`.
        - Add `b.bid` to `adoptedBids` and record its active settings file (if any) in `keptSessionFiles`.
     3. Run **`runtime.settleOrphans(adoptedBids)`**: skips `adoptedBids` (plus observe and pane bindings), settling all non-adopted open turns with `request.resolved { decision: null, by: 'runtime_cancelled' }`, `turn.completed { status: 'ambiguous', error: { code: 'executor_restarted', ... } }`, **and a durable `notice` (`code: 'other'`, `audience: 'status'`)** stating that the turn was cut by an executor restart and can be continued with a follow-up message.
     4. Run `runtime.resumeCloses()` and `runtime.reopenObserved()` (which also runs `reopenPanes()`).
     5. **Deferred `session-files/` cleanup**: Remove only files in `session-files/` NOT in `keptSessionFiles` (preserving overlays of adopted held sessions and live panes).
     6. Bind `reach.sock` at the exact deterministic `reachSocketPath(stateDir)` and start `Dialer`s.

### 3.2 Complete Harness & Session Mode Matrix

| Harness / session mode | Process parent | Across executor update | Open requests (`respond` / `HX-11`) | Notes |
|---|---|---|---|---|
| **Claude Code — driven headless** (`use: "claude-code"`, default `hold.enabled: true`) | Detached `aio-hold` (outside executor PGID) | **KEPT** (zero turn cut; buffered stdout replayed from `lastSeq`) | **KEPT & answerable** before, during, and after handover gap under same `esid` | Default on executors. `HoldTurnSnapshot` persists `holdId`, `lastSeq`, `openRequestIds`, `settingsFile`. |
| **Claude Code — driven headless** (`hold.enabled: false` explicitly set) | Direct child of `aio-exec` (stdio) | **CUT HONESTLY** (`ambiguous: executor_restarted` + durable `notice` + host owner-feed `turn_cut`) | Withdrawn (`runtime_cancelled`); channel cards close `[Withdrawn]` (`FD-5`) | Next turn resumes via `--resume <nativeId>`. |
| **Codex — driven headless (`transport.kind: "unix"`)** | Detached `codex app-server --listen unix://...` | **KEPT** (zero turn cut; `CodexHarness.detach()` + `open({ resume, adoptOnly: true })`) | **KEPT & answerable** (pending server requests replayed before `open()` resolves under same `esid`) | Opt-in in executor config (`transport: { kind: "unix", spawn: "own" }`). Trade-off: shared app-server disables `modelLaunch: "own-process"` and `sessionEnv` (`harness/codex/src/harness.ts:575-578`). |
| **Codex — driven headless (`transport.kind: "stdio"`, current default)** | Direct child of `aio-exec` (stdio) | **CUT HONESTLY** (`ambiguous: executor_restarted` + durable `notice` + host owner-feed `turn_cut`) | Withdrawn (`runtime_cancelled`) | Kept as default so named models (`ownProcess`) work out of the box; next turn resumes via `thread/resume`. |
| **ACP (`harness/acp`)** | Not bundled in `packages/executor` (`boundaries.json`); always stdio (`adopts: false`) | **CUT HONESTLY** (if reached via `bridge`) | Withdrawn (`runtime_cancelled`) | Next turn resumes via `session/load`. |
| **JSONL Bridge (`use: "bridge"`)** | External process | **KEPT** iff `probe.declares.adopts === true && probe.methods.includes('detach')`; else **CUT HONESTLY** | Kept if adopted, else withdrawn | Driven purely by capability flags. |
| **Pane-hosted (`herdr` tabs)** | `herdr` PTY server (outside `aio-exec`) | **KEPT** (`reopenPanes()` re-follows `(pid, startSec)` from `ObsRecordCursor`) | **KEPT** (screen menu cards & typed-input receipts preserved) | Already implemented (`bindings.ts:1430-1431`); untouched across handover. |
| **Observed terminals (`observe-claude`, `observe-codex`, `observe-agy`)** | User's terminal / mux (outside `aio-exec`) | **KEPT** (`reopenObserved()` resumes tailing from `ObsRecordCursor`) | **KEPT** (screen menu cards preserved) | Zero turn cut; cursor preserves `turnStart`, `n`, `owner`, `blocked`, `card`, `model`. |

### 3.3 Open Requests (`HX-11`), Cut-Turn Notice (`RS-5`), and `reach.sock` (`agent.rpc`)

- **Open request answered AFTER new slot connects**: Host keeps the same `(bid, esid)`. New slot's `hello.bindings` reports the same `esid` and hydrated `openRequests: [...live.openRequests.keys()]`. Host's `prepareRespond()` sends `cmd { op: 'respond', esid, requestId, decision }`; new slot validates `esid`, journals `respond.intent` (fsync), dispatches to the adopted session, and replies `{ state: 'applied' }`.
- **Open request answered DURING the handover gap**: Host's `prepareRespond()` atomically commits `request.resolved` + queued `respond` outbox row (`HX-11`). When the new slot connects and completes `hello`/`resume`, `ExecutorHost.pump()` immediately delivers the queued `respond` command. Because `adoptHeldSessions()` awaits the reattach-ready barrier before dialing, `live.openRequests` is already populated and the decision applies once cleanly.
- **Cut turn / dead worker notice**: `settleOrphans()` emits `request.resolved { decision: null, by: 'runtime_cancelled' }`, `turn.completed { status: 'ambiguous', code: 'executor_restarted' }`, and a durable `notice` on the session stream; on the host, when `Gateway` receives a remote `turn.completed { status: 'ambiguous', error: { code: 'executor_restarted' } }`, it also emits the idempotent owner-feed `turn_cut` notice (`eventId = 'turn_cut:' + turnId`, matching `RS-5`), and `FD-5` closes open channel cards `[Withdrawn]`.
- **`reach.sock` (`agent.rpc`)**:
  - Persisted `session-tokens/<bid>` files remain untouched across handover (old slot does NOT revoke them on `handover: true`).
  - Old slot unlinks `reach.sock` in `ReachServer.stop()`; new slot rebinds the **exact same deterministic path** (`reachSocketPath(stateDir)`) during `activate` (gap ~50–300 ms).
  - `packages/executor/src/reach-cli.ts` adds a bounded transient reconnect retry (`ENOENT` / `ECONNREFUSED`, backoff `50 -> 400 ms` up to `2500 ms`, mirroring `TS-4` `LocalClient.connect()`) so an agent invoking `aio` reach CLI commands during the cutover succeeds without surfacing `executor_disconnected` (exit `75`).

---

## 4. Display & API Surface

All display and API fields are **strictly additive** on the structures the host already lists (Decision 56: one single source of truth across CLI, Console, `machines` frame, and `KernelContext.placement.machines()`).

### 4.1 Shared Schema Additions (`packages/protocol/src/client.ts`)

```ts
export const ExecutorVersionRelation = Type.Union([
  Type.Literal('current'),
  Type.Literal('behind'),
  Type.Literal('ahead'),
  Type.Literal('unknown'),
]);

export const ExecutorUpdatePolicy = Type.Union([
  Type.Literal('automatic'),
  Type.Literal('offered'),
  Type.Literal('pinned'),
]);

export const ExecutorUpdateState = Type.Union([
  Type.Literal('idle'),
  Type.Literal('offered'),
  Type.Literal('staging'),
  Type.Literal('switching'),
  Type.Literal('probation'),
  Type.Literal('failed'),
  Type.Literal('rolled_back'),
  Type.Literal('unmanaged'),
  Type.Literal('unsupported'),
]);

export const PlacementMachineUpdate = Type.Object(
  {
    policy: ExecutorUpdatePolicy,
    state: ExecutorUpdateState,
    managed: Type.Boolean(),
    targetVersion: Type.Optional(Type.String()),
    activeSlot: Type.Optional(Type.Union([Type.Literal('a'), Type.Literal('b')])),
    keeperRestartNeeded: Type.Optional(Type.Boolean()),
    quarantinedVersion: Type.Optional(Type.String()),
    error: Type.Optional(Type.String()),
    updatedAt: Type.Optional(Type.Number()),
  },
  { additionalProperties: true },
);
```

Additive fields on **`PlacementMachine`** (returned by the `machines` frame, `aio executor list --json`, and `KernelContext.placement.machines()`):
- `version?: string` — executor's release SemVer (persisted in `module_executors_machines.exec_json` from `hello.exec.version`; for `local` / `machines[0]` with `self: true`, this IS the host's own release version — avoiding any redundant `MachinesAnswer.hostVersion` wrapper).
- `versionRelation?: ExecutorVersionRelation` — computed on the host against its own release version (`compareSemver`): `'current'` (`== 0`), `'behind'` (`< 0`), `'ahead'` (`> 0`), or `'unknown'` (no reported version or unparseable).
- `update?: PlacementMachineUpdate` — policy, live state, slot/probation/quarantine/error summary.

### 4.2 CLI, Console, and Host Application Surfaces

- **`aio executor list`** (human output, `MachineListEntry` adds the same optional `version`, `versionRelation`, `update` fields):
  ```text
  box-1   connected   host1   claude-code,codex in ~   v0.1.20261208083001 (current, automatic)
  box-2   connected   host2   claude-code in ~         v0.1.20261201120000 (behind, offered)
  box-3   connected   host3   claude-code in ~         v0.1.20261201120000 (behind, switching -> v0.1.20261208083001)
  ```
- **`aio executor list --json`**: prints the `machines` frame answer (`MachinesAnswer`) unchanged — now including `local.version` (the host version) and per-machine `version`, `versionRelation`, and `update`.
- **`aio executor update <name> | --all [--force] [--retry] [--wait] [--timeout <dur>] [--json]`**: dispatched through the existing `executors` module CLI (`module.connect`, `op: 'update'`). Exit codes: `0` updated/accepted, `1` failed/rolled back, `2` usage/no bundle, `65` refused (`pinned`, `unsupported`, `unmanaged`, `quarantined`, `managed_by_host`), `69` daemon unreachable, `75` update already in progress, `124` `--wait` timed out.
- **Console API** (`executorsModule.admin.routes`):
  - `GET /api/executors`: returns `MachineListEntry[]` with `version`, `versionRelation`, and `update`.
  - `POST /api/executors/:machine/update` (body `{ force?, retry? }`) and `POST /api/executors/update` (`--all`).
- **Host applications (e.g. a relay plugin or control-plane UI)**:
  - **Reads directly from `KernelContext.placement.machines()` or the existing `{ type: 'machines' }` frame** — zero special-case host frame required (`machines[0].version` gives the host's own release version).
  - Optional push notifications can reuse `KernelContext.placement.onChange?(fn)` (and optional host `optIn: ['machines']` -> `machines.changed`) in a small follow-up without blocking any host app today.

---

## 5. Invariants, Boundaries, and Implementation Plan

### 5.1 New Invariants (`docs/INVARIANTS.md`, §14g: `EU-1`..`EU-5`)

- **EU-1 — Portable bundle integrity & bounded WS transfer**: The portable JS executor bundle carries zero native `.node` addons (excluding `ws` optional native peers and SDK optional platform packages), includes internal relative symlinks under `node_modules/@agents-io/*` so it runs standalone on Node.js `>=24` outside any monorepo, and is verified by an out-of-repo smoke test. Transfers over the executor WebSocket are pull-based (`update.chunk.get` / `update.chunk`), dispatched off the serial WS `inbox`, capped at 256 KiB raw per chunk, 1 chunk in flight per link, 4 concurrent transfers per host, and `ws.bufferedAmount <= 1 MiB`. Direct `https://` URL fetches enforce `maxBytes === release.size`, reject `https -> http` redirects, and use connect/idle timeouts. Archives are SHA-256 verified before staging and streaming-inspected (64 KiB chunks, 1 MiB meta cap) via `@agents-io/keeper` `stageSlot()`.
- **EU-2 — Two-slot executor handover, per-host reconnect probation, step-back & quarantine**: Under `aio exec keep`, the executor reuses `@agents-io/keeper` (`KEEPER_PROTOCOL_VERSION = 1`) via `SlotProgramProfile`, uses short-path fallback sockets when `<slotsDir>` exceeds OS `sun_path`, maps host link sync (`Dialer.state === 'live'`) onto `DaemonServingChannel`/`DaemonHealthyMsg.connectedChannelKeys` (so offline unrelated hosts never cause false rollbacks), holds a strict old-PID-exit-before-activate fence, commits `<slotsDir>/current` only after probation confirms previously-connected hosts reconnect, automatically steps back and quarantines failing versions in `keeper.json` `failed[]`, and automatically performs zero-gap `keeper-reload` via `adopt.sock` + `process.execve` when `keeperRestartNeeded` is true after confirmation.
- **EU-3 — Policy enforcement & honest skew handling**: Per-executor policy (`automatic` | `offered` | `pinned`, default `offered`) is enforced strictly: `automatic` never auto-downgrades; `offered` never auto-restarts; `pinned` is skipped by `--all` and refused without `--force`; `local` is skipped as host-managed; older executors lacking `EXEC_FEATURES.update` and unmanaged `aio exec run` processes are never sent update frames and fail fast with exit `65`.
- **EU-4 — Turn & open-request continuity across executor handover**: Planned handover (`drain { reason: 'handover' | 'rollback' }`) detaches adopting adapters (`probe.declares.adopts && probe.methods.includes('detach')`), awaits `aio-hold` detach flush, preserves active `--settings` overlays, and reattaches under the same `(bid, esid)` with `adoptOnly: true`, hydrated `namedModel`, and an awaited reattach-ready barrier before `settleOrphans()` and before dialing — advancing confirmed adopted turns to `running` (never `intent-inflight`) and keeping open `respond.driven` (`HX-11`) requests answerable once across the handover gap. Intentional `drain { reason: 'shutdown' }` closes sessions and terminates held workers cleanly. Non-adopting stdio harnesses settle honestly as `ambiguous (executor_restarted)` with `runtime_cancelled` withdrawal, a durable session `notice`, and host owner-feed `turn_cut` notice (`RS-5`). Pane-hosted (`herdr`) and observed sessions resume from `ObsRecordCursor`. `reach.sock` rebinds deterministically with persisted `session-tokens/<bid>` and transient connect retry in `reach-cli.ts`.
- **EU-5 — Single-source version & update visibility**: `hello.exec.version` (from `release.json` -> `package.json`) is persisted in `module_executors_machines.exec_json`; `PlacementMachine`, `aio executor list --json`, `GET /api/executors`, and `KernelContext.placement.machines()` expose `version`, `versionRelation`, and `update` identically with zero special-case host frames (`machines[0].version` carries the host's own release version).

### 5.2 Boundary Impact (`scripts/boundaries.json`)

- **Only one addition**: add `"packages/keeper"` to `packages/executor.may`:
  ```json
  "packages/executor": {
    "role": "program",
    "may": ["packages/protocol", "packages/keeper", "harness/jsonl-bridge", "harness/claude-code", "harness/codex"]
  }
  ```
- **Why this preserves all architectural boundaries**: `packages/keeper` has `role: "core"`, `may: ["packages/protocol"]`, zero `kernel`/`session` dependencies, zero native addons, zero `import.meta.url` (verified by adding `packages/keeper/src` to `packages/executor/test/single-file.local.test.ts` `GRAPH`), and zero vendor names. `packages/executor` remains completely isolated from `kernel` and `session`.
- **Vendor-name rule**: `packages/keeper`, `packages/protocol`, and `packages/kernel` contain zero harness or channel brand names — all handover and adoption decisions use generic capability flags (`adopts`, `detach`, `SlotProgramProfile`).

### 5.3 Three-Part Disjoint Implementation Split

Designed so parts own disjoint files and minimize edits in shared files touched by concurrent sessions (`packages/kernel/src/gateway.ts`, `packages/protocol/src/host.ts`, `packages/daemon/src/cli.ts`).

| Part | Scope | Owned files (exclusive) | Shared / concurrent-session file footprint | Verification |
|---|---|---|---|---|
| **Part 1: Keeper Profile, Portable Bundle & `aio exec keep`** | Generalize `@agents-io/keeper` via `SlotProgramProfile` (`entryCandidates`, `versionArgs`, `checkArgs`, `serveArgs`, `keepArgs`, `fingerprintCompanions`, `isExpectedProcess`), add `connectedChannelKeys` per-key multi-host probation & `force` on `KeeperControlRequest` (`cmd: 'update'`), add short-path socket fallback, remove `import.meta.url` from `fingerprint.ts`/shared `release.ts`, add `packages/keeper/src` to `single-file.local.test.ts` `GRAPH`; add `aio exec keep \| version \| check \| update \| rollback \| keeper-reload` (updating `parseArgs`, `USAGE`, `AIO_LAUNCHER_HELP`, safe `release.json`-gated auto-seed, automatic post-probation `keeper-reload`); add `scripts/build-exec-bundle.mjs` (with `node_modules/@agents-io/*` symlinks, excluding `bufferutil`/`utf-8-validate`/SDK platform pkgs); remove hardcoded `EXEC_IMPL_VERSION`. | `packages/protocol/src/slots.ts`, `packages/keeper/src/{slots,stage,fingerprint,control,supervisor,release}.ts`, `packages/executor/src/{keep,serve-keeper,main,paths,executor}.ts`, `packages/executor/package.json`, `packages/executor/test/{single-file.local.test.ts,keep.e2e.test.ts}`, `packages/keeper/test/profile.test.ts`, `scripts/build-exec-bundle.mjs`, `scripts/boundaries.json` | **None** in `kernel/`, `daemon/`, `protocol/host.ts`, or `harness/remote/` (minor import swap in `packages/daemon/src/release.ts` optional or kept thin). | `pnpm build`, `pnpm boundaries:check`, `packages/keeper/test/*`, `packages/daemon/test/two-slot.e2e.test.ts`, `packages/executor/test/keep.e2e.test.ts` (incl. out-of-repo portable tarball smoke test). |
| **Part 2: Turn & Open-Request Continuity Across Executor Handover** | Register `hold-daemon` via `claudeCodeHarnessModule.cli` + `aio-exec hold-daemon`; inject `HoldOptions.daemonCommand` (removing `import.meta.url` from `hold-client.ts`/`hold-daemon.ts`); add short-path `hold.sock` fallback; await `detach` socket flush; skip `removeSessionFile` on detached end; add `adoptOnly` + reattach-ready barrier (`initializationResult()` + replay drain) in `ClaudeCodeHarness` & `CodexHarness`; default `hold` on for executor Claude Code; implement `stop({ handover })` (`handover` vs `shutdown`), `adoptHeldSessions()` (hydrating `namedModel`, recording `turn.adopt` -> `running`, absorbing duplicates), deferred `session-files/` cleanup, durable `notice` in `settleOrphans()`, and `reach-cli.ts` transient retry. | `harness/claude-code/src/{hold-protocol,hold-client,hold-daemon,adapter,session,module}.ts`, `harness/codex/src/{harness,session}.ts`, `packages/executor/src/{config,bindings,journal,reach-cli}.ts`, `packages/executor/test/handover-turns.e2e.test.ts` | Tiny surgical addition (~3 lines) in `packages/daemon/src/bundle.ts` or `packages/kernel/` only if daemon passes `daemonCommand` explicitly (otherwise `claudeCodeHarnessModule.cli` handles daemon CLI dispatch cleanly). **Zero** edits to `keeper/`, `protocol/host.ts`, `harness/remote/`. | `pnpm build`, `packages/executor/test/{single-file,restart,respond,handover-turns}.*.test.ts`, `packages/daemon/test/restart-{claude,requests}.e2e.test.ts`, `harness/claude-code/test/hold.test.ts`. |
| **Part 3: Wire Offer/Transfer, Policy, CLI, Display & Docs** | Add feature-gated `update` frames + `'executor_handover'` bye reason (`exec-wire.ts`), `PlacementMachine` fields (`client.ts`), `KernelContext.release` (`module.ts`); host bundle resolver + throttled 256 KiB WS chunk server (`ws.bufferedAmount` backpressure, `bundle_changed`) + `executors.update.policy` + `aio executor update` (`--all`, `--wait`, `--force`, `--retry`, `--json`) + Console routes (`harness/remote`); executor async WS/HTTPS chunk downloader (with `maxBytes`, no `https->http` downgrade, idle timeout, pruning) + `KeeperControlClient` bridge (`packages/executor/src/{link,update-client}.ts`); `docs/DEPLOY.md` (systemd `KillMode=process`, launchd, container) + `docs/INVARIANTS.md` (`EU-1..EU-5`). | `packages/protocol/src/{exec-wire,client,module}.ts`, `harness/remote/src/{host,link,feature,update-bundle}.ts`, `packages/executor/src/{link,update-client}.ts`, `harness/remote/test/executor-update.e2e.test.ts`, `docs/DEPLOY.md`, `docs/INVARIANTS.md` | **Minimal surgical touches** (~20 lines total): `packages/kernel/src/gateway.ts` (`machines()` sets `local.version`/`versionRelation: 'current'`, emits `turn_cut` owner notice on remote `executor_restarted`), `packages/kernel/src/modules.ts` (forward `KernelContext.release`), `packages/daemon/src/serve-keeper.ts` (pass host release metadata into `GatewayOptions`). **Zero edits** to `packages/kernel/src/local-server.ts`, `packages/daemon/src/cli.ts`, or `packages/protocol/src/host.ts`. | `pnpm build`, `pnpm schema`, `pnpm invariants:check`, `pnpm boundaries:check`, `harness/remote/test/executor-update.e2e.test.ts` (real host + older-build executor E2E, multi-host probation, step-back, quarantine), plus external plugin suites. |

---

## 6. Owner Decisions (with Recommendations)

No blocking unknowns remain; three policy defaults are called out explicitly for confirmation (implementation proceeds with the recommended defaults unless overridden):

1. **Default per-executor update policy**: **`offered`** (recommended — safe, explicit, displays `behind` without unexpectedly restarting machines) vs `automatic`.
2. **Default Codex transport on executors**: keep **`stdio`** (recommended — preserves named-model `ownProcess` and `sessionEnv`; turns settle honestly on update, while operators who want zero-cut Codex updates opt into `transport: { kind: "unix", spawn: "own" }`).
3. **Primary host-served release payload (v1)**: **portable pure-JS tarball requiring Node.js `>=24`** (recommended — one ~2–3 MiB platform-independent artifact, zero cross-compilation burden on the host; per-platform compiled binary manifests are deferred out of v1).
