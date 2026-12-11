# Pane-Hosted Sessions Across Every Harness Kind

> Status: Revised design note after adversarial review (2026-12-08), against `origin/main` (`0b575722`).
> Public repository note: all examples use generic placeholders (`/workspace`, `box-a`, `model-a`).

## 1. Goal

A session the host starts runs in the machine's terminal multiplexer (`herdr`) for every harness kind that has a terminal program, not as a child process of the executor that dies on executor restarts or updates. Tab-hosted sessions reach feature parity with headless sessions wherever the terminal program supports it, event-started sessions follow the machine's `pane.default`, and tabs opened by the host do not pile up.

## 2. Decision 56: Composition & Simplification

### Composed From Existing General Capabilities

| Requirement | Existing Capability Composed From | New Mechanism Needed |
|---|---|---|
| Every pane-capable harness kind launches in a tab | `PaneHerdr`, `LaunchServer`, `PaneSession`, `PaneInput`, `PaneCards`, `ScreenWatch`, `Discovery`, `ClaudeTranscriptParser`/`CodexTranscriptParser`/`AgyTranscriptParser`, `readScreen`/`readMenu`, `localChildConfig` | One table-driven `PaneDriver` interface (`packages/executor/src/pane/drivers.ts`) per kind declaring launch argv/env, data dirs, process proof, transcript locator/reader, clean-exit check, and terminal commands. Zero harness names in `packages/kernel`, `packages/session`, or `PaneSession` core loop. |
| Images & files on first and later messages (local & remote) | Host `HostBlobs` / `FsBlobStore`, `ContentBlock` (`image`/`file`/`audio`), and the pull-based WebSocket chunk pattern (`update.chunk.get`/`update.chunk` in `exec-wire.ts`) | General `blob.chunk.get`/`blob.chunk` on the executor link (`EXEC_HOST_FEATURES.blobs`) with builtin-only bounded range-read on `ModuleHost`, machine-scoped blob grants recorded at `startTurn` enqueue (rehydrated from non-terminal `queued`/`sent` outbox rows), and `ExecutorBlobClient` (`BlobAccess`, `0600` bounded cache, re-hashed on reads, always **copied**—never hardlinked—into `<sessionFiles>/attachments/<bid>/`, created before launch and passed via `--add-dir`). |
| `compact`, `modelSwitch`, `effortSwitch`, `plan` in a tab | `SessionCaps`, `ObserveDeclaration`, `session.config.set`, `session.compact`, `PaneInput` exact-box screen check (`OV-4`), `HarnessDeclares` | Additive `ObserveDeclaration.paneCaps`, declared by every session typed into a terminal whoever started it (decision 68), so `deriveSessionCaps`, `Gateway.sessionRun`, and `Gateway.changeRun` go by it, and pre-turn control slash commands run through `PaneInput.applyRun` reusing the `OV-4` screen-check + paste + box-verify + Enter path without colliding with host turn IDs (only a changed value is typed; a terminal agents-io did not launch takes its first run as it is). |
| Event-started sessions follow `pane.default` | `PlaceRecord` (`place:<key>`), `place.check` (`pane: true`), `Gateway.placePlan`, `Gateway.laneAfterClose`, `Lane.observedRefusal` | Remove the `args.machine !== undefined && declares.includes('session.pane')` gate on `pane.default` in `placePlan`, and add a single-flight `Gateway.ensureDefaultPanePlacement` before creating a brand-new lane in `laneAfterClose`. Headless hold & adoption (`aio-hold`, Unix-socket `codex app-server`) stays unchanged for headless sessions. |
| Tabs do not pile up | `paneClose`, `ownCheck`, `endProcess`, `closePane`, `session.closing`, `session.archive` default close, `pane.closeExitedMs` | Generalize `exitClose` via `driver.exitedCleanly`; close on `openLane({ reset: true })`; add default `pane.closeIdleMs` (15 min, `false` to disable) and soft-LRU `pane.maxOpenTabs` (12, `false` to disable) running inside `onChain(bid, ...)`, skipping `humanTyped` (journaled on `foreign` turns), busy, open-request, or `closeRefusal` tabs; downgrade `why: 'idle'` → `'clean'` in `forHost()` for hosts without `closing.idle`. |

### Removed / Simplified

- Remove all `'claude-code'` hardcoding in `packages/executor/src/pane/session.ts`, `packages/executor/src/bindings.ts` (`paneDirs`, `paneProcess`, `launchedIn`, `hasTranscript`, `transcriptOf`, `exitClose`, `reopenPane` message), `packages/executor/src/executor.ts` (`launched`, `own`, `held`), `packages/executor/src/pane/clean.ts`, and `harness/remote/src/feature.ts` (`localChildConfig`).
- Remove the `args.machine !== undefined && declares.includes('session.pane')` restriction on `pane.default` in `packages/kernel/src/gateway.ts`.
- Remove the blanket `observed === true` freeze on `origin === 'pane'` sessions in `packages/kernel/src/session-caps.ts` and `packages/kernel/src/gateway.ts`, and remove `terminal_owner_only` on host-opened (`origin === 'pane'`) sessions in `packages/session/src/lane.ts` (keeping it strictly for hand-opened terminals `origin !== 'pane'`).

---

## 3. Part 1 — Per-Kind `PaneDriver` Declarations & General Launch Path

### 3.1 `PaneDriver` Interface (`packages/executor/src/pane/drivers.ts`)

Each pane-capable harness kind registers a `PaneDriver` in `PANE_DRIVERS`. Core pane lifecycle (`PaneSession`, `HostRuntime`, `cleanPanes`, `executor.ts`, `query.ts`) calls only the driver interface.

- `claude-code`:
  - Start: `claude (--session-id | --resume) <id> [--model <m>] [--effort <e>] --permission-mode <mode> [--settings …] [--setting-sources …] [--plugin-dir …] [--add-dir <dir>…] [--disallowedTools …] [--append-system-prompt <instr>] [-- <prompt>]`. Honours `run.mode === 'plan'` -> `--permission-mode plan` (unless `isolatedPosture`). Always passes `--add-dir <attachmentsDir>` when `sessionFiles` is set.
  - Proof: `preassignsId: true`; `<dir>/sessions/<pid>.json` (`procStart` within 1s + `sessionId === id`), status from registry (`busy`/`idle`).
  - Transcript: `<dir>/projects/<slug>/<id>.jsonl`, `ClaudeTranscriptParser`, `claudeInputLine`, `CLAUDE_SKIP_PREFIXES`, `claudeKey`.
  - Clean exit: `<dir>/sessions/<pid>.json` absent.
- `codex`:
  - Start:
    - Initial: `codex [-m <model>] [-c model_reasoning_effort=<effort>] [-a on-request|never] [-s read-only|workspace-write|danger-full-access] [--dangerously-bypass-approvals-and-sandbox] [--add-dir <dir>…] [-c developer_instructions=<toml>] [-c <k>=<v>…] [--enable …] [--disable …] [-i <imgPath>…] [-- <prompt>]`.
    - Resume: `codex resume [same options] -- <nativeId> [prompt]`.
    - Always terminates options with `--` before positional args (so `-i` never consumes prompt/id and prompts matching subcommands or starting with `-` work cleanly).
    - Approval policy clamped to `on-request | never` (Codex CLI `-a` accepts only those two).
    - `isolatedPosture`: `-a on-request -s read-only` (ensures `--add-dir` is never writable).
    - Does NOT pass non-existent `-c collaboration_mode="plan"`; notes `plan` mode in `command.note` if requested (and applies `-s read-only` if not already stricter).
  - Proof: `preassignsId: false` on initial start (`true` on resume). Proved from (1) `herdr agent list` `agent_session` via `PaneHerdr.agentInfo(server, pane)` (zero new herdr verbs), (2) open rollout FD via `readProcOpenCodexFilesBatchWithStatus` -> `codexRolloutMeta(path).id` (non-subagent), or (3) known `nativeId` on resume.
  - Transcript: `<codexHome>/sessions/YYYY/MM/DD/rollout-*-<id>.jsonl`, `CodexTranscriptParser`, `codexInputLine`, `codexKey`, `pendingTurnStart`, `resolveReopenStart`.
  - Clean exit: transcript exists and `!hadOpenTurn`.
- `acp` (terminal-capable ACP flavors):
  - `supports(inst)`: returns `{ ok: true }` for `agy` flavor (`launch.flavor === 'agy'` or basename `agy` / `antigravity-cli`); returns `{ ok: false, reason: 'ACP server <cmd> has no interactive terminal UI; runs headless' }` for stdio-only generic ACP or wrapper binaries (`claude-agent-acp`).
  - Start (`agy` flavor): `agy [--model <m>] [--effort <e>] [--mode <plan|accept-edits|auto>] [--add-dir <dir>…] [--sandbox] [--dangerously-skip-permissions] [--conversation <nativeId>] [--prompt-interactive <prompt>]`. In `isolatedPosture`, omits `--mode` (valid values are only `accept-edits|auto|plan`, not `default`) and passes `--sandbox`.
  - Proof: `preassignsId: false` on initial start (`true` on resume). Proved from `PaneHerdr.agentInfo(server, pane)` `agent_session` matching `<agyHome>/brain/<id>/.system_generated/logs/transcript.jsonl`, or known `nativeId` on resume.
  - Transcript: `<agyHome>/brain/<id>/.system_generated/logs/transcript.jsonl` (fallback `transcript_full.jsonl`), `AgyTranscriptParser`, `agyInputLine`, `agyKey`, `resolveReopenStart` + `sent` `onceKey` dedup (required for in-place transcript rewrites!) + herdr `idle`/`done` -> `parser.idle()` + `input.idle()`.
  - Clean exit: transcript exists and `!hadOpenTurn`.
- `bridge`: not in `PANE_DRIVERS` -> `pane_unsupported` (`reason: 'kind'`), stays headless.

### 3.2 Pre-Proof Lifecycle & Process Exclusion

- `PaneRecord.uuid` and `PaneFollow.nativeId` are optional until proved (`k: 'pane.native'` journals discovered `nativeId`).
- Before `nativeId` is proved:
  - `paneProcess()` and `paneHow({ atStart: true })` follow a live process by `(pid, startSec, driver.matchesLaunched)` even without `uuid`, re-entering `PaneSession`'s `'starting'` proof loop after an executor restart mid-launch.
  - If a startup screen triggers `session.bound` before `nativeId` is proved, `PaneSession` uses a non-resumable sentinel `pending:<launchId>` that `HostRuntime`, `SessionIndex`, and `topics.setNativeId` never store as a resumable `nativeId`, then re-emits `session.bound` with the real `nativeId` once proved.
- `observe/bind.ts`: hides any process matching `(pid, startSec)` in `launched` even before `id` is known.
- `observe/discover.ts`: `argvSessionId(command, 'agy')` parses `--conversation`, `--resume`, `-r` (plus `=id` forms) for `PL-7` held checks.
- `query.ts` (`paneCheck`): resolves the target `Instance` and checks `driver.supports(inst)` so stdio-only ACP falls back cleanly to headless at `place.check` time.
- `localChildConfig` (`harness/remote/src/feature.ts`): data-driven emission of `mode: 'pane'` instances for `claude-code`, `codex` (including legacy `harness.codex`), and `acp` (zero cross-harness imports, passing `boundaries:check`).

---

## 4. Part 2 — Capability Parity & Executor Blob Transfer

### 4.1 Capability Parity Matrix

| Capability | Headless | Tab-Hosted Before | Tab-Hosted After | Mechanism / Client Message |
|---|---|---|---|---|
| **Images & files (first & later messages)** | `BlobAccess` | Refused (`input_unavailable`) | **Supported** (local & remote) | Pull-based `blob.chunk.get`/`blob.chunk` (`EXEC_HOST_FEATURES.blobs`) -> `ExecutorBlobClient` (`0600` cache, re-hashed on read) -> **copied** (`0600`, never hardlinked) into `<sessionFiles>/attachments/<bid>/<seq>-<safeName>` (dir created before launch and passed via `--add-dir`). Codex uses `-i <imgPath>` for first-turn images + plain path lines; Claude/`agy` use plain path reference lines (`[Attached image (mime): /abs/path]` — **never `@<path>`**, avoiding Claude's `@` autocomplete popup!). Media-only messages allowed. `quote`/`transcript`/`ref`/`event` rendered cleanly. Unfetchable refs fail closed with `input_unavailable`. |
| **`compact`** | `true` (where declared) | `false` (`unsupported`) | **`true`** (`claude-code`, `codex`, `agy`) | `ObserveDeclaration.paneCaps.compact = '/compact'`. `session.compact` / `/compact` sends `/compact` via `PaneInput` after exact-box screen check (`OV-4`). |
| **`modelSwitch`** | `'turn'` | `'none'` (frozen) | **`'turn'`** for `claude-code` (`/model <id>`); **`'none'`** for `codex` & `agy` (applied at launch/resume) | Every terminal typed into declares `paneCaps` (decision 68: launched, hand-resumed or observed alike) and `deriveSessionCaps` & `Gateway.changeRun` go by it. `claude-code` runs `/model <id>` via `PaneInput.applyRun()` (reusing `OV-4` screen-check + paste + box-verify + Enter + transcript `<command-name>` / `<local-command-stdout>` settle, zero collision with host `turnId`). `codex` TUI `/model` opens a modal picker; `agy` local TUI commands do not write transcript receipts — both declare `modelSwitch: 'none'` honestly while applying `run.model` at launch & resume, and `session.config.set` returns clear `unsupported` explaining to change in terminal or close & resume. Process-env/overlay `process: 'differs'` models are refused early at `session.config.set` for live pane sessions. |
| **`effortSwitch`** | `'turn'` (`claude-code`, `codex`), `'none'` (`acp`) | `'none'` (frozen) | **`'turn'`** for `claude-code` (`/effort <level>`); **`'none'`** for `codex` & `agy` (applied at launch/resume) | Same `PaneInput.applyRun()` path for `claude-code` (`/effort <level>`, `efforts: ['low', 'medium', 'high', 'xhigh', 'max']`); honest `'none'` for `codex`/`agy` where TUI lacks verifiable non-interactive slash command. |
| **`plan`** | `true` | `false` (frozen) | **`true`** for `claude-code` (`--permission-mode plan` at launch + `/plan` mid-session); **`false`** for `codex` & `agy` (`agy` applies `--mode plan` at launch/resume) | `claude-code` enters plan mode via `/plan` in `PaneInput.applyRun()`; transitioning `plan -> default` while running emits an explicit notice (Claude CLI has no `/plan off` command; exit via `ExitPlanMode` card or close & resume). |
| **`input`** | `'full'` | `'limited'` | **`'limited'`** (honest) | Terminal typing is screen-checked (`OV-4`), 16 KiB bounded, rejects `!`/`#` prefixes, and returns retryable `agent_blocked` when a human is typing in the terminal. |
| **`steer`** | `'tool_boundary'` / `'native'` (local), `'none'` (remote) | `'none'` | **`'none'`** | Cannot pass empty-box screen check (`OV-4`) mid-turn without risking collision with an appearing confirmation dialog. Lane degrades steer to `queue`; `SessionCaps.steer === 'none'` tells clients (`cannot: steer (queued instead)`). |

### 4.2 Executor Blob Transfer (`EXEC_HOST_FEATURES.blobs`)

- `ModuleHost` provides a builtin-only bounded range-read blob reader (`stat` + `readChunk(ref, offset, length)`) to `executorsModule` (public `KernelContext.blobs` stays write-only!).
- `ExecutorHost` tracks per-machine blob grants (`machine_id -> Set<ref>`), populated at `enqueue(bid, 'startTurn', ...)` and rehydrated at startup from all non-terminal (`queued` and `sent`) `startTurn` outbox rows.
- `HostLink` handles `blob.chunk.get` with concurrency/backpressure caps (mirroring `update.chunk.get`), refusing ungranted refs with `forbidden`.
- `ExecutorBlobClient` (`packages/executor/src/blobs.ts`) implements `BlobAccess`, verifies `sha256` on both write and cached read, enforces 128 MiB LRU cap, and is wired into BOTH headless executor adapters and `PaneDeps`.
- `RemoteSession` uses `EXEC_LIMITS.resDeadlineMs.open` (60 s) when dispatching pane `startTurn` (covering blob fetch + optional pre-turn control command + paste).

---

## 5. Part 3 — Event-Started Sessions & Host Authorization

- **`session.create` (`Gateway.placePlan`)**: when `args.pane === undefined`, always apply the resolved target machine's `pane.default === 'pane'` (whether or not `args.machine` or `declares: ['session.pane']` was passed). `mayPane = owner || grant?.panes === true || defaulted`. `SessionCreateAnswer` response fields (`hosting`, `paneStart`, `paneSkipped`) remain gated on `args.pane !== undefined || (args.declares ?? []).includes('session.pane')` for backward compatibility.
- **Event-started sessions (`Gateway.laneAfterClose`)**: single-flight per-`sessionKey` `ensureDefaultPanePlacement` (2.5 s bounded `place.check`, skipping `run:`, observed, `moduleAgents`, `!agent.configured`, `launch?.env`, `moduleSessionEnv`, existing `PlaceRecord`, or `log.head > 0`), recording `PlaceRecord` with `pane` when the machine is `ready` with `pane.default === 'pane'` and `place.check` passes; otherwise falling through cleanly to headless.
- **`Lane.observedRefusal`**: for host-opened tabs (`o.origin === 'pane'`) with `o.input !== 'none'`, `policy.admit` already authorized the input — do not apply `terminal_owner_only` (keep `terminal_owner_only` strictly for hand-opened terminals `o.origin !== 'pane'`).
- **What stays headless (preserving `aio-hold` & Unix-socket `codex app-server`)**: no multiplexer on machine (`herdr` missing/stopped/off, `executors.local` off, `pane.default: 'headless'`); non-TUI kinds (`bridge`, stdio-only `acp`); explicit `pane: false` or `run:*` task runs; sessions with host-injected `launch.env`; offline (`away`) machines when an event arrives.

---

## 6. Part 4 — Auto-Close With Bounds & Human-Typed Preservation

- **Archive**: already closes host-opened tabs by default (`close !== false`).
- **Self-exit**: generalized to all pane kinds via `driver.exitedCleanly` (`pane.closeExitedMs`, default 10 s).
- **Session reset**: `Gateway.openLane(..., { reset: true })` closes the old host-opened pane tab (`closeSession`, non-force) before resetting.
- **Idle & open-tab bounds** (`ExecutorConfigSchema.pane` and `executors.local.pane`):
  - `closeIdleMs`: opt-in, default `false` (`10_000 .. 86_400_000` | `false`). Was `900_000` until 2026-12-11; the owner ruled that quiet is not a reason to retire a session: an idle tab is often waiting for the owner's reply.
  - `maxOpenTabs`: opt-in, default `false` (`1 .. 100` | `false`; was `12` until 2026-12-11), soft LRU eviction across all runtimes on the executor (if 0 tabs are eligible, logs warning and still opens the new tab).
  - Runs strictly inside `HostRuntime.onChain(bid, ...)`, re-checking `lastActivityAt` (seeded to `Date.now()` on follow after restart), `humanTyped`, open turns/requests, and `closeRefusal(false, cid)`.
  - **`humanTyped` preservation**: set and journaled (`k: 'tab.human'`) ONLY when `PaneSession` sees an unmapped `initiator === 'foreign'` turn after restart-replay receipt matching (never on `initiator === 'harness'` or mapped host turns). Auto-close (`closeIdleMs` / `maxOpenTabs`) strictly skips `humanTyped: true` tabs and any tab with text in its input box / open dialog / running turn (`closeRefusal`). Explicit `aio close` / `aio archive` still works per §4.26.
  - `session.closing.why = 'idle'` is gated on `EXEC_HOST_FEATURES.closingIdle` and downgraded to `'clean'` in `forHost()` for older hosts.
