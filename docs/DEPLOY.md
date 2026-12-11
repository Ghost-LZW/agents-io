# Deploying `agents-io` with Two-Slot Host Updates

`agents-io` supports in-place, sub-second-gap host updates via a built-in two-slot supervisor (`aio host keep`). The keeper manages two versioned installation directories (`slots/a` and `slots/b`) sharing a single `<dataDir>`, prewarming the new version before draining the active daemon so Node.js cold boot, ESM module loading, and config validation happen outside the cutover window.

Both deployment surroundings — **single machines with a service manager (`systemd` / `launchd`)** and **container orchestrators (Docker / Kubernetes)** — run the exact same keeper architecture with zero native addons and zero orchestrator-specific APIs.

---

## 1. Directory Layout, Permissions & Filesystem Requirements

Default `<slotsDir>` is `<dataDir>/slots` (overridable via `--slots-dir <dir>` or `$AIO_SLOTS_DIR`).

```text
<slotsDir>/                    (mode 0700, owned by service user)
├── a/                         Slot A installation (self-contained release dir)
│   ├── slot.json              { version, schemaVersion, minReaderVersion, stagedAt, entry, ... }
│   ├── release.json           (optional) { "version": "<semver>" } declaring release version
│   ├── plugins/               (optional) Slot-bundled feature/channel/harness plugins
│   └── ...                    packages/daemon/dist/cli.js (or bin/aio) + node_modules/
├── b/                         Slot B installation
├── current -> a               Atomic symlink (flipped after probation, or at cutover if irreversible)
├── keeper.json                (0600) Active slot, PIDs, dbMinReaderVersion, pending, served, failed[]
├── keeper.sock                (0600) Local control socket & single-keeper liveness lock
└── .lock                      (0600) Staging/promotion lock with stale-PID recovery

<dataDir>/                     (mode 0700, shared across slots)
├── log.sqlite                 Primary SQLite WAL database (+ -wal, -shm)
├── host.lock                  (0600) Kernel-reclaimed data-dir writer lock socket
├── backups/                   Pre-migration online VACUUM INTO snapshots (0700 dirs, 0600 files, keep last 3)
├── run/
│   ├── aio.sock               (0600) Active daemon LocalServer socket
│   ├── aio.sock.token         (0600) Active host token copy
│   └── host.token             (0600) Stable auto-provisioned host token (preserved across handovers)
├── channels/                  Per-channel state directories & SQLite DBs
├── blobs/                     Blob store
└── session-files/             Per-PID session overlays
```

**Important filesystem notes:**
- **Permissions**: `<dataDir>` and `<slotsDir>` must be `0700` owned by the service user. All lock files, sockets, tokens, `keeper.json`, and SQLite backups are created `0600`.
- **Unix socket path length**: On macOS (`sun_path` limit 103 bytes) and Linux (107 bytes), keep `<slotsDir>/keeper.sock` and `<dataDir>/run/aio.sock` short. (`host.lock` automatically falls back to a short hashed path under `<tmpdir>/aio-lock-<uid>/` when `<dataDir>/host.lock` exceeds 103 bytes.)
- **`noexec` mounts**: Pure JavaScript runs via `node <path>` even on `noexec` volumes, **however** if a release bundles native `.node` addons or standalone `aio-exec` binaries, mount `<slotsDir>` **without `noexec`**.
- **Single-host writer lock**: Never mount the same `<dataDir>` over NFS/SMB or share it across two simultaneous pods/hosts — SQLite WAL requires local POSIX block storage (`ext4`, `xfs`, `apfs`, or a cloud ReadWriteOnce volume).
- **Streaming release staging**: Tarball SHA-256 verification and tar header security inspection stream in fixed 64 KiB chunks (with a 1 MiB cap per PAX/GNU long-path metadata entry), never buffering the compressed or decompressed release payload in keeper RAM.

### 1.1 Release Layout: Bundled Plugins & Version Declaration

A release directory or tarball can carry its own version declaration and plugin packages directly inside the slot so plugin updates roll out and roll back atomically with the host:

```text
<slot>/
├── release.json                 # { "version": "0.1.20261208083001+abc1234" } (SemVer 2.0.0)
├── packages/daemon/dist/cli.js  # (or bin/aio / package.json bin.aio)
├── node_modules/
└── plugins/                     # Optional slot-scoped plugins (feature, channel, harness)
    ├── my-feature-plugin/       # package.json (exports["."] / main) + dist/
    └── @org/my-channel-plugin/
```

- **Version declaration (`release.json`)**: If `<slot>/release.json` exists, `aio host version`, `aio --version`, `aio host check`, `--seed`, and `aio host update` read its SemVer `"version"` field instead of `packages/daemon/package.json` (which stays constant across builds). Use a strictly increasing SemVer such as `0.1.<UTC_YYYYMMDDHHMMSS>+<commit>` so `--seed` orders releases monotonically and `served`/`failed` never collide. Extra metadata keys in `release.json` (e.g., `builtAt`, plugin commits) are allowed; malformed JSON or a non-SemVer `"version"` fails fast. When `release.json` is absent, `packages/daemon/package.json` is used as before.
- **Slot-scoped plugin resolution**: For bare module specifiers in `modules[]`, `channels[]` (`type: "module"`), and `harnesses.*` (`use: "module"`), resolution follows a fixed, documented order:
  1. `<slotDir>/plugins/<pkg>` — checked first, ahead of config-dir `node_modules` and `NODE_PATH`, guaranteeing that a standby slot during `host check`, `prewarm`, `activate`, and `probation` always loads its own release's copy of a plugin and never the active slot's.
  2. Config directory (`dirname(configPath)`) `node_modules` / standard Node resolution (unchanged).
  3. `<slotDir>/node_modules/<pkg>` — fallback when not found in (1) or (2).

  Relative and absolute paths (`./...`, `../...`, `/...`, `~/...`) continue resolving against `dirname(configPath)`. The keeper sets `AIO_SLOT_DIR` automatically for `host version`, `host check`, `prewarm`, `serve`, and `keeper-reload` (and standalone invocations of `<release>/packages/daemon/dist/cli.js` also detect `<release>` when `release.json` or `plugins/` is present), so deployments do not need `NODE_PATH` wrapper scripts.

---

## 2. Single Machine Deployment (`systemd` & `launchd`)

### 2.1 Initial Bootstrap

Seed slot `a` from an unpacked release directory (or built workspace) on first boot:

```bash
sudo install -d -o aio -g aio -m 0700 /var/lib/agents-io /var/lib/agents-io/slots
sudo -u aio node /opt/agents-io-seed/packages/daemon/dist/cli.js \
  host keep \
  --config /etc/agents-io/aio.config.json \
  --env-file /etc/agents-io/.env.live \
  --data-dir /var/lib/agents-io \
  --slots-dir /var/lib/agents-io/slots \
  --seed /opt/agents-io-seed
```

`--seed <dir>` populates `slots/a` and `slots/current -> a` only when `slots/current` is absent or `<seed>` is strictly newer by SemVer (`release.json` when present, else `package.json`), so it never overwrites a newer in-place updated slot on restart. `--env-file` is forwarded automatically to both the running daemon (`serve`) and read-only pre-flight checks (`host check`) during `aio host update`.

### 2.2 Linux (`systemd`)

Create `/etc/systemd/system/agents-io.service`:

```ini
[Unit]
Description=agents-io Two-Slot Host Keeper
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=aio
Group=aio
WorkingDirectory=/var/lib/agents-io
Environment=NODE_ENV=production
Environment=AIO_SLOTS_DIR=/var/lib/agents-io/slots
# Launches the keeper from slots/current so restarts automatically pick up promoted versions.
ExecStart=/usr/bin/node /var/lib/agents-io/slots/current/packages/daemon/dist/cli.js \
  host keep \
  --config /etc/agents-io/aio.config.json \
  --env-file /etc/agents-io/.env.live \
  --data-dir /var/lib/agents-io \
  --slots-dir /var/lib/agents-io/slots \
  --probation 10m
Restart=always
RestartSec=2
# Allow full handover/shutdown drain (outbox + lanes + WAL checkpoint, ~15s max).
TimeoutStopSec=30
KillMode=process

[Install]
WantedBy=multi-user.target
```

> **Why `KillMode=process`?** The keeper spawns the daemon child in its own process group (`detached: true`) and forwards `SIGTERM` as a structured IPC `drain` before exiting. `KillMode=process` ensures `systemd` sends `SIGTERM` to the keeper (letting it drain the daemon cleanly and preserving detached `aio-hold` / `codex` unix harness daemons across restarts) rather than immediately terminating detached harness workers.

Enable and start:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now agents-io.service
```

### 2.3 macOS (`launchd`)

Create `~/Library/LaunchAgents/io.agents.host.plist` (or `/Library/LaunchDaemons/io.agents.host.plist` for a system service):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>io.agents.host</string>

  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/node</string>
    <string>/var/lib/agents-io/slots/current/packages/daemon/dist/cli.js</string>
    <string>host</string>
    <string>keep</string>
    <string>--config</string>
    <string>/etc/agents-io/aio.config.json</string>
    <string>--data-dir</string>
    <string>/var/lib/agents-io</string>
    <string>--slots-dir</string>
    <string>/var/lib/agents-io/slots</string>
    <string>--probation</string>
    <string>10m</string>
  </array>

  <key>WorkingDirectory</key>
  <string>/var/lib/agents-io</string>

  <key>EnvironmentVariables</key>
  <dict>
    <key>AIO_SLOTS_DIR</key>
    <string>/var/lib/agents-io/slots</string>
  </dict>

  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <!-- Allow full graceful drain before launchd escalates to SIGKILL. -->
  <key>ExitTimeOut</key>
  <integer>30</integer>
  <key>StandardOutPath</key>
  <string>/var/lib/agents-io/keeper.out.log</string>
  <key>StandardErrorPath</key>
  <string>/var/lib/agents-io/keeper.err.log</string>
</dict>
</plist>
```

Load the service:

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/io.agents.host.plist
```

---

## 3. Container Orchestrator Deployment (Docker & Kubernetes)

### 3.1 Why One Pod / Container with Keeper Inside Beats Two Pods

`agents-io` owns single-writer SQLite WAL databases (`log.sqlite`, channel DBs, tenant DBs), single-consumer outbound channel connections, and detached local harness daemons (`aio-hold`, `codex` unix).

Running **one pod/container with `aio host keep` inside on a single ReadWriteOnce (RWO) volume** is the recommended container architecture:

| Concern | One Pod with Keeper Inside (RWO Volume) | Two Pods (`RollingUpdate`, `maxSurge: 1`) |
|---|---|---|
| **SQLite WAL storage** | 100% POSIX-safe on standard RWO block volumes (`ext4`/`xfs`/cloud disk/Docker volume). | Broken on RWO (`Multi-Attach`); requires unsafe RWX NFS or complex same-node affinity. |
| **Orchestrator requirements** | Minimal: `docker run`, Compose, `StatefulSet`, or `Deployment` (`strategy: Recreate`). Zero K8s RBAC or custom controllers. | Requires Leases, pod-to-pod drain RPC, custom readiness gates, and scheduling constraints. |
| **Cutover gap** | Sub-second in-place `aio host update` (no pod scheduling or volume detach/attach). | 15–60 s cloud volume detach/attach + pod boot. |
| **Detached harnesses (`aio-hold`, `codex`)** | Survive in-place `aio host update` inside the same container PID namespace. | Terminated on every pod replacement. |
| **Probation & quarantine** | Full 10-minute probation, version quarantine, and automatic step-back built in. | Orchestrator deletes old pod as soon as new pod is Ready. |

Use **in-place `aio host update`** for routine `agents-io` and slot-bundled plugin upgrades, and normal container restarts (`SIGTERM` → keeper drains → volume reattaches → new container starts) for base-image / Node.js runtime upgrades. On Linux, orphan PID reaping reads `/proc/<pid>/stat` and `/proc/<pid>/cmdline` directly, so slim images (such as `node:24-slim` without `ps`/`procps`) work with no extra OS packages.

### 3.2 Container Entrypoint Pattern (`--seed`)

Bundle the release inside the image at `/opt/agents-io-seed`, mount persistent storage at `/data`, and start `aio host keep` with `--seed /opt/agents-io-seed`:

```dockerfile
FROM node:24-slim
WORKDIR /opt/agents-io-seed
COPY . /opt/agents-io-seed

RUN useradd -r -u 10001 -m aio \
 && mkdir -p /data /data/slots \
 && chown -R aio:aio /data /opt/agents-io-seed

USER aio
ENV AIO_SLOTS_DIR=/data/slots
VOLUME ["/data"]

ENTRYPOINT ["node", "/opt/agents-io-seed/packages/daemon/dist/cli.js", "host", "keep"]
CMD ["--config", "/data/aio.config.json", "--env-file", "/etc/aio/secret/.env.live", "--data-dir", "/data", "--slots-dir", "/data/slots", "--seed", "/opt/agents-io-seed", "--probation", "10m"]
```

- On first boot (empty `/data/slots`), `--seed` populates `slots/a` and `slots/current -> a`.
- On subsequent container restarts, if you already pushed a newer version via `aio host update`, `--seed` sees the active slot is same or newer and leaves it untouched.
- When you build a newer base image with a newer `release.json` SemVer, `--seed` upgrades the slot automatically on container startup.
- Passing `--env-file` on `host keep` ensures both `serve` and pre-flight `host check` resolve `env:` references from your mounted Secret file.

### 3.3 Docker Compose Example

```yaml
services:
  agents-io:
    image: agents-io:latest
    restart: unless-stopped
    stop_grace_period: 30s
    volumes:
      - aio-data:/data
    ports:
      - "127.0.0.1:7464:7464"
      - "7443:7443"

volumes:
  aio-data:
```

### 3.4 Kubernetes (`Deployment` with `Recreate` or `StatefulSet` on RWO PVC)

```yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: agents-io-data
spec:
  accessModes:
    - ReadWriteOnce
  resources:
    requests:
      storage: 10Gi
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: agents-io-host
spec:
  replicas: 1
  strategy:
    type: Recreate
  selector:
    matchLabels:
      app: agents-io-host
  template:
    metadata:
      labels:
        app: agents-io-host
    spec:
      terminationGracePeriodSeconds: 30
      securityContext:
        runAsUser: 10001
        runAsGroup: 10001
        fsGroup: 10001
      containers:
        - name: host
          image: registry.example.com/agents-io:0.1.0
          args:
            - --config=/data/aio.config.json
            - --env-file=/etc/aio/secret/.env.live
            - --data-dir=/data
            - --slots-dir=/data/slots
            - --seed=/opt/agents-io-seed
            - --probation=10m
          env:
            - name: AIO_SLOTS_DIR
              value: /data/slots
          ports:
            - name: console
              containerPort: 7464
            - name: executors
              containerPort: 7443
          volumeMounts:
            - name: data
              mountPath: /data
      volumes:
        - name: data
          persistentVolumeClaim:
            claimName: agents-io-data
```

Trigger an in-place two-slot update inside the running pod without pod replacement or volume detach:

```bash
kubectl exec deploy/agents-io-host -- \
  node /data/slots/current/packages/daemon/dist/cli.js \
  host update https://releases.example.com/agents-io-0.2.0.tar.gz \
  --sha256 <64-hex-sha256> \
  --slots-dir /data/slots \
  --wait-probation \
  --json
```

---

## 4. Day-2 Operations Runbook

### Inspect Status

```bash
aio host status --slots-dir /var/lib/agents-io/slots
aio host status --slots-dir /var/lib/agents-io/slots --json
```

Check binary / protocol / schema versions:

```bash
aio --version
aio host version --json
```

### Pre-Flight Validation (Static Check & Live-State Preflight)

1. **Static config/module check (`aio host check`)** — validates a candidate release directory against live config, env file, plugins, and static schema compatibility with zero SQLite opens:

```bash
aio host check /path/to/release-0.2.0 \
  --config /etc/agents-io/aio.config.json \
  --env-file /etc/agents-io/.env.live \
  --against-schema 1 \
  --json
```

2. **Live-state snapshot preflight (`aio host preflight`, also on by default in `aio host update`)** — runs the candidate release in restore-only mode against a consistent, read-only SQLite snapshot in `<dataDir>/preflight/` before any handover begins:

- Proves the new release boots, migrates, and restores live state (`RS-10`) on an isolated SQLite snapshot without touching the live database or interrupting the running daemon.
- Does not prove live channel connections, remote executors, or post-handover traffic.
- The snapshot of a serving database is a file clone under a pinned read transaction (a reflink, or `copy_file_range`, which NFS 4.2 runs on the server), not a page-by-page copy: about 1.4 s instead of 14 s for a 1.1 GB database on NFS. `preflight.log` and `--json` (`snapshot.method`) say which was used.

```bash
# Run preflight standalone against a tarball, directory, or slot (a|b)
aio host preflight /path/to/agents-io-0.2.0.tar.gz \
  --config /etc/agents-io/aio.config.json \
  --env-file /etc/agents-io/.env.live \
  --json
```

If live-state preflight hits a fatal boot error, `aio host update` refuses before handover (active daemon untouched, keeper state unchanged), keeps the scratch snapshot and `preflight.log`, and prints the fatal line and standalone rerun command. If the live database exceeds `--max-snapshot-bytes` (default `4 GiB` / `AIO_PREFLIGHT_MAX_BYTES`) or free disk space is insufficient, preflight refuses with exit `65` (never silently skips). When the host is already `degraded`, `aio host update` skips live-state preflight automatically and says so; operators can also pass `--skip-preflight` explicitly.

### Standard (Reversible) Update

`<source>` accepts a local directory, a `.tar.gz` / `.tgz` file or `https://` URL (with optional `--sha256 <hex>`), or a JSON manifest (`{ "version", "url", "sha256" }`):

```bash
# Wait until the new slot is serving (enters 10m probation)
aio host update https://releases.example.com/agents-io-0.2.0.tar.gz --sha256 <hex> --wait

# Or wait all the way through probation confirmation
aio host update https://releases.example.com/agents-io-0.2.0.tar.gz --sha256 <hex> --wait-probation --timeout 15m
```

If a version previously failed probation, it is quarantined in `keeper.json` (`failed[]`) and refused with exit `65` (`version_failed`). After fixing the issue, pass `--retry`:

```bash
aio host update <source> --retry --wait
```

Re-deploying the already-active version without `--retry` or `--force` refuses with exit `65` (`same_version`); pass `--force` (or `--retry`) to force a re-deploy, or use `aio host reload` to apply a config change without staging a new release.

### Applying Configuration Changes (`liveChannels` & `aio host reload`)

1. **Live channel updates (`console.liveChannels: true`)** — when enabled in `aio.config.json` (even if `console.enabled: false` or the console API is not externally reachable), the daemon watches its config file and env file on disk across in-place edits, atomic renames, and Kubernetes ConfigMap directory mounts without `subPath` (`..data` symlink swaps). Changes are debounced, validated as at startup (including module imports), and applied through the single `Gateway.applyChannels()` path (starting/stopping only changed `channels`).
   - An invalid file is logged (`warn`) and reported in `aio host status --json` (`configFollow.state === "invalid"`) and Console `GET /api/status` without modifying the running config or failing health probes.
   - Changes outside `channels` leave `channels` applied live and report the affected top-level sections (`configFollow.restartSections`) as `"takes effect at the next start"`.
2. **Full config reload with no new release (`aio host reload`)** — apply changes outside `channels` (or any config/env edit when `liveChannels` is off) via a sub-second handover onto the active slot without re-staging or overwriting the standby slot:

```bash
# Run check + live-state preflight, then hand over onto the active version
aio host reload --wait

# Or wait through probation confirmation
aio host reload --wait-probation --json
```

If `aio host check` or live-state preflight fails on the edited config, `aio host reload` refuses before handover without touching the active daemon or quarantining the active version.

For a remote executor running under `aio exec keep`, the same command applies executor config changes via `aio exec check` and handover onto the active slot:

```bash
aio exec reload --wait
```

### Updating During a Probation

A release does not wait for a probation. `aio host update` with a newer release while the previous one is on probation is taken at once: the keeper ends that probation as **superseded** (not failed, nothing quarantined), `slots/current` moves to the version on probation, and the newer release is staged into the other slot (the one before's), checked, preflighted and handed over as from `steady`, with its own probation. If the newer release fails, the keeper steps back to the superseded version: the slot of the one before it holds the newer release by then. `aio host status` says `superseded: …` and, on the probation, that it steps back to the superseded version. The same release again during its own probation is refused as already active (`same_version`, exit `65`), and nothing changes; a caller waiting on the superseded probation (`--wait-probation`) is answered `0`.

### Manual Rollback

Abort an active probation immediately or roll back from `steady` to the standby slot:

```bash
aio host rollback --wait
```

### Reloading the Keeper Process (`keeper-reload`)

After a promoted version confirms and flips `slots/current`, the running keeper stays up with zero extra downtime and compares the SHA-256 fingerprint of the keeper's own runtime files (`packages/keeper`, `packages/protocol/dist/slots.js`, `packages/daemon/dist/host-cmd.js`, `packages/daemon/dist/release.js`) against `slots/current`. Releases that only update the daemon, kernel, plugins, or version stamp report `keeperRestartNeeded: false` (with `keeperRestartReason` explaining why). Only when the keeper's own code changes does `aio host status` report `keeperRestartNeeded: true`.

Upgrade the keeper process in place via `process.execve` (POSIX / Node 24+):

```bash
aio host keeper-reload --slots-dir /var/lib/agents-io/slots --timeout 30s
```

During `keeper-reload`, the active daemon keeps serving continuously across `execve` and is adopted by the replacement keeper over a short-lived `0600` token-authenticated Unix domain socket (`<slotsDir>/adopt.sock`), giving a `0 ms` consumer gap (channels, host connections, and executors do not disconnect). If the keeper dies mid-reload or adoption fails, the daemon self-drains after `AIO_KEEPER_ADOPT_GRACE_MS` (default `15s`) and any restarting keeper reaps `activePid` before starting a fresh child. Legacy daemons without adoption support fall back cleanly to draining before `execve`. Or simply let your next planned service/container restart launch the keeper from `slots/current`.

### Irreversible Schema Migrations & Backup Recovery

Normal releases are additive-only (`MIN_READER_VERSION` unchanged), so automatic step-back always reopens the live `log.sqlite` preserving all probation-window traffic.

If a release bumps `MIN_READER_VERSION > active.SCHEMA_VERSION`, `aio host update` refuses with exit `65` (`incompatible_rollback_schema`). To proceed intentionally:

1. Run with `--allow-irreversible-migration`:
   ```bash
   aio host update <source> --allow-irreversible-migration --wait-probation
   ```
   - Before cutover, the active daemon creates an online `VACUUM INTO` backup (`0700` dir, `0600` files) of `log.sqlite`, per-channel SQLite DBs, and all tenant DBs under `<dataDir>/backups/pre-<version>-<timestamp>/` (retaining the last 3 backups).
   - `slots/current` flips at cutover so a mid-probation crash resumes the new slot rather than boot-looping the incompatible old slot.
   - Automatic step-back and `aio host rollback` to the incompatible slot are disabled.

2. If disaster recovery to the older slot is ever required (e.g., keeper entered `degraded`), inspect `backupPath` in `aio host status --json` and restore explicitly:
   ```bash
   # Dry warning (exits 2 explaining that rows written after the backup will be discarded):
   aio host restore-backup /var/lib/agents-io/backups/pre-0.3.0-1733600000000 --to-slot a

   # Confirm restoration:
   aio host restore-backup /var/lib/agents-io/backups/pre-0.3.0-1733600000000 --to-slot a --yes
   ```
   `restore-backup` drains any running daemon, atomically replaces the SQLite files (`0600`, removing stale `-wal`/`-shm` sidecars), resets `slots/current` to `--to-slot`, and boots the restored slot.

---

## 5. Remote Executor Two-Slot Updates (`aio exec keep`)

Remote executor machines (`@agents-io/executor`) support in-place, air-gapped two-slot updates controlled by the host (`executors.update` and `aio executor update`) using the same `@agents-io/keeper` two-slot state machine (`slots/a`, `slots/b`, `slots/current`, `keeper.json`, `keeper.sock`).

### 5.1 Prerequisites on Executor Machines

- **Node.js `>=24`** (provides `process.execve`, `node:crypto`, and native ESM; zero native `.node` addons are bundled).
- **`tar`** on `PATH` (for archive extraction).
- **Harnesses** (`claude`, `codex`, `herdr`, etc.) installed and managed independently on `PATH`.
- **Portable JS payload**: Remote self-update v1 standardizes on one platform-independent portable JS tarball (`aio-exec-portable-<version>.tar.gz`, ~2–7 MiB) across macOS and Linux. Its workspace packages are derived transitively from `@agents-io/executor`'s `workspace:*` dependencies (verified outside the monorepo by `scripts/build-exec-bundle.mjs` and `scripts/smoke-exec.sh <dist> portable`). Standalone compiled `aio-exec` binaries remain out of scope for remote auto-update (`aio exec run` reports `unmanaged`).

### 5.2 Service Manager Deployment (`systemd` & `launchd`)

**Linux (`systemd`)**: create `/etc/systemd/system/aio-exec.service`:

```ini
[Unit]
Description=agents-io Remote Executor Keeper
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=aio
Group=aio
WorkingDirectory=/var/lib/aio-exec
Environment=NODE_ENV=production
ExecStart=/usr/bin/node /var/lib/aio-exec/slots/current/packages/executor/dist/main.js \
  keep \
  --slots-dir /var/lib/aio-exec/slots \
  --state /var/lib/aio-exec \
  --config /etc/aio-exec/config.json \
  --probation 60s
Restart=always
RestartSec=2
TimeoutStopSec=30
KillMode=process

[Install]
WantedBy=multi-user.target
```

> [!IMPORTANT]
> Set `KillMode=process` on `systemd` so detached `aio-hold` turn-holding workers and `herdr` panes are **not** `SIGKILL`ed during an in-place handover. On intentional `systemctl stop`, `aio exec keep` sends `drain { reason: 'shutdown' }` which terminates held workers cleanly with zero orphans.

**macOS (`launchd`)**: create `~/Library/LaunchAgents/io.agents-io.exec.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>io.agents-io.exec</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/node</string>
    <string>/var/lib/aio-exec/slots/current/packages/executor/dist/main.js</string>
    <string>keep</string>
    <string>--slots-dir</string><string>/var/lib/aio-exec/slots</string>
    <string>--state</string><string>/var/lib/aio-exec</string>
    <string>--config</string><string>/etc/aio-exec/config.json</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict>
</plist>
```

Initialize slot `a` on first install with `--seed /opt/aio-exec-seed` (auto-seeding without `--seed` is permitted only when the running root carries `release.json`; dev checkouts require explicit `--seed <dir> --link`).

The executor keeps what its agents need on its machine itself, at each start (so after each update and each config handover), with no person, persona or SSH session: it installs the aio skill as `aio skill install` does (`~/.agents/skills` and each configured harness's own skill directory; never over an edited or foreign file; an unsafe directory is refused and reported with why), and under `aio exec keep` it makes sure `$AIO_EXEC_BIN_DIR/aio` (default `~/.local/bin/aio`) runs `<slotsDir>/current/<entry>` when no other `aio` is on the service's or the login shell's `PATH` (or updates an older agents-io executor link). That is a small launcher script that runs the entry on the executor's own runtime, so `aio` works the same for every caller on the machine whatever its `PATH` (a login shell, or another service with a shorter `PATH`, with no `node` or another one). It never overwrites a daemon `aio` link, another running executor's, or any file agents-io did not write. The outcome goes to the executor's log and, per target, to the host in `hello.agentTools`: `aio executor list` shows `aio skill: 3 in place, 1 refused (<path>: unsafe, unsafe dir (mode 777)); aio: created (launcher)` and `--json` the whole report; `aio exec status` on the machine lists the skill per target. While `aio exec keep` runs, it records its active `stateDir`, `slotsDir`, `configPath`, and `reachSocket` under `${XDG_STATE_HOME || ~/.local/state}/aio-exec/running/` so hand-opened agents (`aio whoami`, `agents`, `tell`, `ask`, `listen`, `timer`) and `aio skill` find the running executor regardless of `--state` or `--slots-dir` (`AIO_SOCKET` and explicit `--state` still win; two concurrent executors fail clearly rather than guessing). Run `aio exec status --json` to inspect `aio.path`, `aio.kind`, and `aio.reachesExecutor`.

### 5.3 Supervised Container Deployment

Run `aio exec keep` as the container entrypoint with an RWO volume mounted at `/data`:

```dockerfile
FROM node:24-slim
RUN apt-get update && apt-get install -y --no-install-recommends tar ca-certificates && rm -rf /var/lib/apt/lists/*
COPY aio-exec-portable /app
ENTRYPOINT ["node", "/app/packages/executor/dist/main.js", "keep", \
  "--slots-dir", "/data/slots", "--state", "/data/state", "--config", "/data/config.json", "--seed", "/app"]
```

Container image upgrades automatically seed newer `--seed /app` versions (`TS-5`), while host-triggered updates install in-place into `/data/slots/{a,b}` between image rebuilds.

### 5.4 Host Configuration & Operations (`executors.update`)

Configure per-machine policy and optional bundle/HTTPS mirror paths in `aio.config.json`:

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

- **Policies**: `offered` (default — displays `behind`, waits for operator), `automatic` (stages, switches, and confirms automatically; never auto-downgrades and skips quarantined versions), `pinned` (skipped by `--all`, requires `--force`).
- **Staged ahead of the host's switch** (`EU-7`): while the host's keeper updates it, the running host sends the next release's bundle (`update.prestage`) to the executors that support it; each downloads it and stages it into its spare slot without switching, so the update after the host's switch only checks and hands over.
- **Bundle resolution order**: explicit `executors.update.bundle` -> `<releaseRoot>/executor-bundle/aio-exec-portable.tar.gz` -> on-demand cached build `<dataDir>/exec-bundles/aio-exec-portable-<version>.tar.gz` (dev/monorepo) -> omitted (`no_bundle`).
- **Air-gapped transfer**: If `url` (`https://`) is unreachable or unset, the executor pulls bounded 256 KiB chunks (`update.chunk.get` / `update.chunk`) directly over the authenticated WebSocket link (`1` in-flight chunk per link, max `4` concurrent host reads, `ws.bufferedAmount <= 1 MiB` backpressure).
- **CLI & Console**:
  ```bash
  aio executor list --json
  aio executor update box-1 --wait
  aio executor update --all --wait --json
  aio executor update lab-box --force --wait
  aio executor update box-1 --retry --wait
  ```
  Console endpoints: `GET /api/executors`, `POST /api/executors/:machine/update`, and `POST /api/executors/update`.

### 5.5 Turn Continuity Across Executor Handover

| Harness / Session Mode | Across Executor Update | Open Requests (`respond`) | Notes |
|---|---|---|---|
| Claude Code driven headless (`hold.enabled: true`, executor default) | **Kept** (adopted via `aio-hold`, same `bid`/`esid`) | **Kept & answerable** before, during, and after handover gap | Settings overlays & `session-tokens/<bid>` preserved |
| Claude Code driven headless (`hold.enabled: false`) | **Cut honestly** (`ambiguous: executor_restarted` + durable `notice` + host `turn_cut`) | Withdrawn (`runtime_cancelled`) | Next turn resumes via `--resume` |
| Codex driven headless (`transport.kind: "unix"`) | **Kept** (detached `app-server` reattached) | **Kept & answerable** | Opt-in in executor config |
| Codex driven headless (`transport.kind: "stdio"`, default) | **Cut honestly** (`ambiguous: executor_restarted` + durable `notice` + host `turn_cut`) | Withdrawn (`runtime_cancelled`) | Preserves named-model `ownProcess` |
| Pane-hosted (`herdr`) & observed terminals | **Kept** (`reopenPanes` / `reopenObserved`) | **Kept** (screen cards preserved) | Cursors resume from `ObsRecordCursor` |

### 5.6 Native TLS (`wss://`) and Private Certificate Authorities

A deployment without a TLS-terminating reverse proxy can serve TLS directly on the executor listener and trust a private CA on every executor.

#### Host Listener (`executors.listen.tls`)

Configure PEM file paths in `aio.config.json`:

```json
{
  "executors": {
    "listen": {
      "host": "0.0.0.0",
      "port": 7443,
      "tls": {
        "cert": "/etc/agents-io/tls/server.pem",
        "key": "/etc/agents-io/tls/server.key"
      }
    },
    "publicUrl": "https://host.example:7443"
  }
}
```

- **PEM layout and protocol floor**: `cert` must contain the leaf certificate first followed by any intermediate chain; `key` (`0600`) must match the leaf. Minimum TLS version is **TLS 1.2**.
- **Live certificate renewal**: The host watches the certificate directory (handling atomic renames, symlink swaps, and in-place writes) and polls periodically, calling `setSecureContext` on validated changes without restarting or dropping live links. If a renewed file cannot be read or validated, the host keeps serving the certificate in use and logs one warning per failure state until a valid renewal succeeds.
- **Single URL source**: When `listen.tls` is configured, `publicUrl` defaults to `https://<hostname>:<port>` (explicit `http://` is rejected). Invite links (`https://.../executor/join/...`), join grants, `aio machines`, and `aio executor list` all derive `wss://.../executor` from that single setting.
- **Local executor (`executors.local: true`)**: If the host also runs its own local executor over loopback alongside `listen.tls`, include `127.0.0.1` (and `::1` when binding IPv6) in the server certificate SAN and set `NODE_EXTRA_CA_CERTS` on the host service when using a private CA.

#### Executor Private CA Trust (`NODE_EXTRA_CA_CERTS`)

Set Node's standard `NODE_EXTRA_CA_CERTS=/path/to/ca.pem` environment variable on every executor machine:

- **Why `NODE_EXTRA_CA_CERTS`**: Node.js appends the private CA PEM to its built-in/system trust store (never replacing public CAs), covering every outbound TLS dial the executor makes with one mechanism: `aio exec join` (before `config.json` exists), the `wss://` link (including queries, RPCs, and chunked updates), direct `https://` update bundle fetches, `aio exec update`, and child processes spawned by `aio exec keep` or `keeper-reload`.
- **Service manager / container setup**:
  - `systemd`: add `Environment=NODE_EXTRA_CA_CERTS=/etc/aio-exec/ca.pem` under `[Service]` in `aio-exec.service`.
  - `launchd`: add `<key>NODE_EXTRA_CA_CERTS</key><string>/etc/aio-exec/ca.pem</string>` under `EnvironmentVariables`.
  - Container: mount the CA PEM read-only and set `ENV NODE_EXTRA_CA_CERTS=/etc/aio-exec/ca.pem`.
  - Interactive join: `NODE_EXTRA_CA_CERTS=/etc/aio-exec/ca.pem aio exec join 'https://...'`.
- **Fail-closed verification**: If the host certificate cannot be verified (missing/wrong CA, SAN mismatch, or expired cert), `aio exec join` fails immediately with exit `1` and `aio exec run`/`keep` refuses to connect with an actionable message naming `NODE_EXTRA_CA_CERTS`. An executor never falls back to an unverified connection.

#### Switching a Running Deployment (`ws://` to `wss://`)

**Does stored enrolment survive?** **Yes.** Enrolment is keyed by `hostId` and `machineId`: host tables (`module_executors_machines`, `module_executors_tokens`) and executor state (`<stateDir>/hosts/<hostId>/token`, `journal/`) store no URL or scheme. Switching `ws://` to `wss://` on the same host and port keeps the existing enrolment, tokens, and sessions with **no** revoke, re-invite, or re-join.

**Operator steps (in order):**

1. **Stage CA and server certs (zero downtime)**:
   - Install the server leaf+chain PEM (`cert`) and `0600` private key (`key`) on the host (ensure the SAN covers the hostname/IP in `publicUrl`).
   - Copy the private CA PEM (`ca.pem`) to every executor machine and add `NODE_EXTRA_CA_CERTS=/path/to/ca.pem` to each executor's service unit / plist / container env. Keep `ws://` in each executor's `config.json` for now (`NODE_EXTRA_CA_CERTS` does not affect plain `ws://`).
2. **Switch the host**:
   - Edit `aio.config.json`: add `executors.listen.tls: { cert, key }` and change `executors.publicUrl` from `http://...` to `https://...` (or omit `publicUrl`).
   - Under `aio host keep`, run `aio host reload --wait` (which validates with `aio host check` + preflight first and hands over onto the active version); otherwise validate with `aio host check --config /etc/agents-io/aio.config.json` and restart the host service (`systemctl restart agents-io` / container restart).
3. **Switch each executor**:
   - Edit `config.json` on each executor: change `hosts.<hostId>.url` from `ws://<host>:<port>/executor` to `wss://<host>:<port>/executor` (leaving `hostId` and `<stateDir>/hosts/<hostId>/token` untouched).
   - Reload the service manager if you edited the unit (`systemctl daemon-reload`) and run `aio exec reload --wait` (under `aio exec keep`) or restart the executor (`systemctl restart aio-exec` / `launchctl kickstart -k ...`).
4. **Verify**:
   - Run `aio executor list` and `aio machines` on the host; every executor should report `connected` / `ready` with `wss://<host>:<port>/executor`.

**What is down and for how long:**
- **Host**: brief restart (~2–5 s for a service manager restart; sub-second during a two-slot handover).
- **Each executor link**: disconnected from the moment the host switches to `wss://` until that executor's `config.json` is changed to `wss://` and restarted (typically seconds per machine). New messages sent to that machine during the gap queue in the host's away-queue without loss; because a service stop sends `SIGTERM` (`drain { reason: 'shutdown' }`), switch each executor between active headless turns when possible (or let pane-hosted `herdr` tabs continue).

**Step back (rollback to `ws://`):**
1. On the host: remove `executors.listen.tls`, change `executors.publicUrl` back to `http://...` (if set), and restart the host.
2. On each executor: change `hosts.<hostId>.url` back from `wss://...` to `ws://...` in `config.json` and restart the executor (`NODE_EXTRA_CA_CERTS` may be left in place harmlessly or removed).
3. Existing tokens and enrolments reconnect immediately over `ws://`.
