# Packaging the executor: one command, no Node.js of your own (phase 5)

> Status: recommendation, 2026-12-04. Settles `docs/design/host-executor/` §11.3 with measurements.
> Two measurements were run on one Apple Silicon Mac against a test host built from the phase 2
> code: A, `bun build --compile` of the existing TypeScript executor (patched copy outside the
> repo, smoke-tested end to end); B, a Go prototype of the executor core (about 2,000 lines, real
> turns end to end with the quickstart stub agent). Nothing in this repository was changed by
> either. Since then the source fixes of §3 (#1, #2, #4, #5), the build script, the CI job, the
> release workflow and `install.sh` are in the tree (§6, "Status").

A member of a team should get `aio-exec` onto a machine with one command, join a host with the
invite link, and never install Node.js, a package manager or `node_modules` for it. This page
compares three ways to get there and recommends one.

**Recommendation: `bun build --compile` of `packages/executor` (option 1).** It is the existing
code, the adapters stay in one language with the host, the at-most-once journal is not written a
second time, and it ships in days. The download is 26-41 MB instead of 3 MB; that is the price.

## 1. The three options

| # | Option | What runs on the member's machine |
|---|---|---|
| 1 | `bun build --compile` of `packages/executor` | One file: the bun runtime plus the bundled executor, claude-code and codex adapters |
| 2 | Go rewrite, adapters included | One static Go file; the claude-code adapter reimplements the Agent SDK's control protocol to the `claude` CLI, the codex adapter the `codex app-server` JSON-RPC client |
| 3 | Hybrid: Go link and journal, TS adapters as bridge subprocesses | One Go file, plus a JS runtime (Node, or a bun-compiled adapter binary per target) on every machine that runs Claude Code or Codex |

In every option the member installs `claude` and `codex` themselves and signs in on that machine;
the executor finds them on `PATH` (the Agent SDK's bundled platform `claude`, 222 MB, is never
packaged). Subscription sign-ins never leave the machine.

## 2. Measurements

### 2.1 Option 1: bun (darwin-arm64; n=30, median)

| | `node dist/main.js` (today) | bun 1.2.13 | bun 1.4.5 | bun 1.4.5 `--bytecode` |
|---|---|---|---|---|
| Size | Node 24 plus `node_modules` (the SDK's platform package alone is 222 MB) | 60.0 MB | 90.5 MB (gzip -9 40.7 MB, xz 26.1 MB) | 97.6 MB |
| `--help`, cold | 88.7 ms | 66.2 ms (patched) | 45.4 ms | 12.9 ms |
| `status`, cold | 88.6 ms | 66.0 ms | 46.5 ms | 12.5 ms |
| `run` idle RSS, host unreachable | 68.3 MB | 56.8 MB | 42.5 MB | — |
| `run` idle RSS, linked, after a few turns | 69.6 MB | 71.7 MB | 60.3 MB | 57.3 MB |
| One turn, input to `turn.completed` (host, executor, stub) | — | 29-53 ms | 33 ms | 25-26 ms |

- The bundle is 319 modules, 1.34 MB of minified JS; a compile takes 0.15-0.2 s. The binary's size is almost all bun runtime.
- Claude Code: the instance probe (`claude --version`) 74-78 ms; the Agent SDK spawning `claude` and finishing its init handshake 376-390 ms. Plain and bytecode builds both pass. No model was called.
- Codex: the probe starts `codex app-server` and completes `initialize`: 162-185 ms over stdio, 163 ms over a unix socket (spawn own).

Targets (bun 1.4.5):

| Target | Raw / xz | Result |
|---|---|---|
| darwin-arm64 | 90.5 / 26.1 MB | Full smoke: join, approve, run, multi-turn, reconnect after a host restart, wrong token, probes |
| darwin-x64 | 99.6 / 31.3 MB | Runs under Rosetta. The cross-compiled file's signature is broken by the appended payload: `codesign --remove-signature` then `codesign -s -` fixes it (verified) |
| linux-arm64 | 110.6 / 35.2 MB | `--help` and `status` pass in a Debian bullseye container |
| linux-arm64-musl | 103.0 / 33.8 MB | Alpine needs `apk add libstdc++ libgcc` first (missing symbols otherwise); then passes |
| linux-x64 | 110.5 / 38.3 MB | `--help` and `status` pass under amd64 emulation (bookworm-slim). CPUs without AVX2 need the `bun-linux-x64-baseline` target (not tested) |
| linux-x64-musl | 104.1 / 36.8 MB | Built, not run |
| windows-x64 | 116.7 / 40.8 MB | Built (PE32+), not run |

### 2.2 Option 2/3 core: Go prototype (Go 1.27.2, gorilla/websocket the only dependency)

| | Go prototype | TS `aio-exec` on Node 24 |
|---|---|---|
| Size, darwin-arm64 | 10.35 MB; stripped (`-s -w`) 7.00 MB; gzip 2.90 MB | Node plus `node_modules` |
| Size, linux-amd64 (static) | 10.88 MB; stripped 7.40 MB; gzip 3.12 MB | — |
| Size, linux-arm64 (static) | 10.04 MB; stripped 6.82 MB; gzip 2.80 MB | — |
| Start to exit (median of 20) | 3.2 ms (`version`) | 90 ms (`--help`); bare `node -e 0` is 29 ms |
| Start to connected, no harnesses (median of 10) | 14 ms | 115 ms |
| Start to connected, stub probed | 62 ms (includes spawning the Node stub) | 154 ms |
| Idle RSS, executor process only | 9.8-10.7 MB (about 10.4 MB with an open session) | 67-69 MB |

- The stub agent is a separate Node process of about 43 MB under either executor.
- Verified: join with an `--approved` invite, run, `aio input --wait` answered in 15 ms on the host, rows carry `src`, executor stopped while input is queued (machine `away`), restart rebuilds the binding with resume and completes the turn (1.9 s with the reconnect), acks journaled and trimmed.
- Not tested: SIGKILL mid-turn, a duplicate-frame proxy, the linux binaries (built only).
- Not implemented: steer, respond, inject, `cancelQueued`, blobs, MCP relay, `fs.check`, `--listen`, wss pinning, revoke, journal compaction and byte bounds, gap, lock file, audit, `status`, install-service, per-kind profile and env mapping, full frame validation. Only `bridge` harnesses.

### 2.3 Effort (one engineer, TS code as reference)

| Work | Days |
|---|---|
| Option 1: the source fixes of §3, build script, CI job, install script | 2-4 |
| Go core at parity with today's increment (journal with torn-tail repair, compaction, byte bounds; lock; config; `status`; open-args profiles; bridge host with fences) | 4-6 |
| Protocol in Go (JSON Schema emitted from the TypeBox definitions, Go structs or schema validation) | 2-3 |
| Conformance against the Go binary (wire transcripts, two-process e2e, fault proxy, `runHarnessConformance`) | 3-5 |
| Go release packaging (four targets, signing, install-service) | 2-3 |
| Option 3 adapters: small TS entry per kind over the bridge, plus a bun binary per target for them | 3-5 |
| Option 2 adapters: codex app-server client in Go | 10-15 |
| Option 2 adapters: Claude Code control protocol, session mapping, takeover, TUI, watchdog in Go (no official Go SDK) | 15-25 |
| Remaining executor roadmap (§12.3 (2)-(7) of host-executor), any language; paid twice while a TS executor also exists | 10-13 |

Totals before the remaining roadmap: option 1 **2-4 days**; option 3 **14-22 days**; option 2 **36-57 days**.

## 3. What broke under bun, and the fixes

All fixes below were applied to a copy and verified; #1, #2, #4 and #5 are now in the tree, #3, #6 and #9 are
how `scripts/build-exec.mjs` builds, and #8 is guarded by `packages/executor/test/single-file.local.test.ts`.

| # | Where | What broke | Fix |
|---|---|---|---|
| 1 | `packages/executor/src/main.ts` (direct-run check) | Compiled, `process.argv[1]` is `/$bunfs/root/...` and `realpathSync` throws ENOENT: the binary crashes at start. With `--bytecode`, `import.meta.url` is the build-time source path, so the check fails and the binary exits 0 with no output | Prefer `import.meta.main` (Node 24.2+ and bun), fall back to the realpath compare, and tolerate a failing `realpathSync` (snippet below) |
| 2 | `harness/claude-code/src/adapter.ts` `readSdkVersion()` | Resolves `@anthropic-ai/claude-agent-sdk` on disk to read its `package.json`; there is no `node_modules` in the binary, so every claude-code instance fails its probe | Bake the version in: a source constant (the dependency is pinned to 0.3.291) with a unit test that it matches `package.json`, or `--define`. Trade-off: one more version to keep in sync, in exchange for no dependence on disk layout |
| 3 | bun 1.2.13 `ws` compatibility layer | No `unexpected-response`: 401/403/404/429/503 look like network failures, so no "join again" hint, no 5-minute refused backoff, and the host's failure limiter keeps counting. The real `ws` package does not help: bun 1.2.13's HTTP client does not send the Upgrade | Build with bun >= 1.4.5 only (pinned). Verified: 1.4.5 reports 401 and prints "join again" |
| 4 | `packages/executor/src/link.ts:143` under bun 1.4.5 | The `'upgrade'` event fires with `res.socket` null: TypeError on the first connection | `res.socket?.setKeepAlive(true, 15_000)`. Without TCP keepalive the application pings still detect a dead link |
| 5 | `harness/remote/src/listener.ts` `upgrade()` (host side; reproduced with a plain Node client, not a bun issue) | A refused upgrade's socket has no `error` listener; a peer that answers the 401 with RST raises an unhandled ECONNRESET and `aio serve` exits. Anyone who can reach the executors port can stop the daemon without a token | `socket.on('error', () => {})` as the first line of `upgrade()`. Verified: the daemon survives 5 RSTs in a row. **Fixed** (independent of packaging): the listener now puts a no-op `error` listener on the socket first; `harness/remote/test/listener.local.test.ts` resets five refused upgrades and checks the daemon still answers |
| 6 | Compiled binaries by default | Read `.env` and `bunfig.toml` from the current directory; `.env` values reach every harness through `childEnv` (a project's `ANTHROPIC_API_KEY` would override the subscription sign-in) | Build with `--no-compile-autoload-dotenv --no-compile-autoload-bunfig`. Verified |
| 7 | `--bytecode` | 3.6x faster start (45 ms to 13 ms), 7 MB larger; compiles the whole graph to CJS, so any top-level await breaks the build | Do not use it for now (see §5) |
| 8 | Native modules, dynamic `import()` | Nothing to fix: no native modules in the executor's graph (`node:sqlite` is daemon-only); the per-kind harness `import()`s use literal package names, which bun bundles | Watch: computed-path `modules` or `harness/acp` (`new URL(..., import.meta.url)`) would break; embed with `--asset` or extract at run time then |
| 9 | Cross-compiling | bun fetches each target runtime from npm; on a slow link that is 18+ min per target | Download the pinned `bun-v1.4.5` release zips and pass `--compile-executable-path` |

Fix 1, as verified:

```ts
const realOr = (p: string) => { try { return realpathSync(p); } catch { return p; } };
const invoked = process.argv[1] ? pathToFileURL(realOr(process.argv[1])).href : undefined;
if ((import.meta as { main?: boolean }).main ?? invoked === import.meta.url) {
```

Noted, not packaging: the executor runs at most 4 harness sessions at once and idle sessions keep
their slot (a fifth gets `start_failed: ... at most 4`), as designed; bridge harnesses written as
`command: node` still need Node on that machine.

## 4. Comparison

| Criterion | 1. bun compile | 2. Go rewrite | 3. Hybrid |
|---|---|---|---|
| Install experience | One command, one file; Claude Code and Codex work with no Node | One command, one file | One command for the core, but a JS runtime too wherever Claude Code or Codex runs, which is most machines |
| Download | 26 MB (xz) to 41 MB (gzip) | about 3 MB (gzip) | about 3 MB plus 26-41 MB per adapter runtime |
| Startup | 45 ms (13 ms with bytecode) | 3 ms | 3 ms core, plus the adapter runtime's start per instance |
| Idle memory | about 60 MB linked | about 10 MB | about 10 MB plus a JS runtime per Claude Code or Codex instance |
| Targets | darwin arm64/x64, linux x64/arm64 (glibc, musl with `libstdc++`), windows x64 (built), from one CI runner | Every Go target, static, trivial cross-compile | Go's, limited by the adapter runtime's |
| Adapters in one language with the host | Yes: the same packages the host runs in-process | No: two implementations of each adapter, re-synced on every CLI and SDK release, no official Go SDK | Adapters yes; link, journal and protocol no |
| Maintenance | One codebase; pin the bun version; CI runs the binary | Two executors and four adapters for as long as the host runs adapters in-process | Two executors (link, journal, config), one set of adapters |
| Risk to the at-most-once journal | Same code as the tested Node executor; the risk is bun runtime differences (two found in `ws`, both caught by the smoke), covered by running the e2e and fault cases against the binary | A second journal (torn-tail repair, compaction, intent fsync order) to prove from scratch; SIGKILL mid-turn not yet tested | Same as 2 for the journal; plus a process boundary between intent and adapter |
| Time to ship | 2-4 days | 36-57 days, plus the remaining roadmap twice | 14-22 days, plus the remaining roadmap twice |

## 5. Recommendation

**Option 1, plain (no `--bytecode`), bun pinned to 1.4.5.**

- It packages the code that is already proven by the two-process e2e; the journal, the intent fsync and the resume logic are not rewritten.
- Machines that drive Claude Code or Codex (nearly all of them) need a JS runtime with either Go option, so Go saves the core only and adds a second implementation; this agrees with §11.3's "Go only if the adapters become thin".
- One-line trade-offs: 26-41 MB download and about 60 MB RSS instead of 3 MB and 10 MB, for 2-4 days instead of 14-57 and one codebase; plain over bytecode keeps top-level await legal at a cost of about 30 ms per start, which a long-running `run` does not notice.
- Revisit Go if the adapters become thin (for example, if both CLIs grow a stable wire the executor can speak directly), using the prototype and the conformance transcripts as the starting point.

Unchanged by this: the channel, session host, executor and display own what they owned; the wire
(`aio-exec.1`) and protocol are untouched; the npm workspace and `node dist/main.js` remain the
standalone developer path.

### 5.1 Install

`aio invite` already prints the invite link; it also prints one line that installs the executor
matching the host's version and joins:

```sh
curl -fsSL https://github.com/<this repo>/releases/download/v<version>/install.sh | sh -s -- join '<invite link>'
```

`install.sh` (POSIX sh, no sudo):

1. Picks the target from `uname -s`/`uname -m` (musl detected on Linux; on Alpine it prints the `apk add libstdc++ libgcc` line if they are missing).
2. Downloads `aio-exec-<target>.tar.xz` when `tar` can read xz (always on macOS; on Linux when `xz` is installed), otherwise `.tar.gz`, and checks it against the release's `SHA256SUMS`.
3. Writes `~/.local/bin/aio-exec` through a temporary file and `mv` (atomic), and prints a `PATH` hint if that directory is not on `PATH`.
4. With arguments, runs `aio-exec "$@"`: here `join`, which then runs as today.

Without the `join` part it only installs. `brew` (a tap) can come later as a second channel;
`npm -g` needs Node, so it stays the developer path only.

### 5.2 Update

Re-run the same line with the newer version (or `latest`): the file is replaced atomically and the
running `aio-exec run` keeps the old one until it is restarted. Restart between turns: a restart
during a turn settles it `ambiguous executor_restarted` and never reruns it (HX invariants), so an
update is safe but may cost the answer of a turn in flight. A later `aio-exec update` can wrap the
same steps and wait for idle bindings; until install-service exists, restarting is the member's
own `aio-exec run`.

## 6. Next steps

1. Fix §3 #5 (host `upgrade()` socket error listener) with an HX test. Independent of packaging; first.
2. Land §3 #1, #2, #4 in the tree, each with a test that runs under Node (`import.meta.main` path, baked SDK version equals `package.json`, null `res.socket`).
3. `scripts/build-exec.sh`: pinned bun 1.4.5, `--compile --minify --no-compile-autoload-dotenv --no-compile-autoload-bunfig`, the baked SDK version, target runtimes from the bun release zips through `--compile-executable-path`.
4. CI job (`release-exec`, on tags, also `workflow_dispatch`): one `macos` runner builds every target and re-signs the darwin ones ad hoc (`codesign --remove-signature`, `codesign -s -`); writes `.tar.xz`, `.tar.gz` and `SHA256SUMS`; uploads with `install.sh` to the release. Smoke jobs run the binary, not the sources: `--help` and `status` on linux-x64, linux-arm64 and Alpine; on macOS arm64 the two-process e2e and the restart and fault-proxy cases against the binary, and an Agent SDK init check under bun when a `claude` CLI is present (§11.3's "checked in CI").
5. `aio invite` prints the install-and-join line for the host's version.
6. Signing: ad hoc only for now. Trade-off: `curl` does not set the quarantine flag, so Gatekeeper does not ask, and we avoid a paid Developer ID and notarization secrets in CI; add notarization if the binary is ever offered as a browser download, a `.pkg` or a brew cask.
7. Later, not in the first release: windows-x64 (built, never run), `linux-x64-baseline` for CPUs without AVX2, `aio-exec update`, a brew tap.

### Status (2026-12-04)

Done, in the tree:

- §3 #1 (`main.ts`'s direct-run check), #2 (`CLAUDE_AGENT_SDK_VERSION` in `harness/claude-code/src/adapter.ts`,
  checked against `package.json` and the installed SDK by `test/sdk-version.local.test.ts`), #4
  (`keepAlive` in `packages/executor/src/link.ts`), #5. `packages/executor/test/single-file.local.test.ts`
  checks under Node that the bundled sources import only literal modules (the harness kinds are a
  static map, `config.ts` `KINDS`) and resolve nothing next to themselves, that `main.ts` loads with
  an `argv[1]` that is no file, and that a socketless upgrade is no error.
- Step 3 as `scripts/build-exec.mjs` (Node, not sh: one language with the other scripts): bun pinned
  to 1.4.5 (refuses another), `--compile --minify --no-compile-autoload-dotenv
  --no-compile-autoload-bunfig`, target runtimes from the bun release zips checked against its
  `SHASUMS256.txt`, ad hoc re-signing of darwin binaries where `codesign` exists; writes `dist-exec/`
  with `.tar.xz`, `.tar.gz`, `install.sh` and `SHA256SUMS`.
- Step 4, split in two. CI (`ci.yml`, job `executor-binary`, ubuntu): builds every target and runs
  the linux-x64 archive with `scripts/smoke-exec.sh` (`--help`; `status` with and without a config
  in a temporary state dir; a `.env` in the current directory stays unread; a hard link named `aio`
  answering `aio exec …`; `install.sh` from `file://`, twice). Release (`release-exec.yml`, tags
  `exec-v*` and `workflow_dispatch`): builds on macOS (for `codesign`), runs the same smoke on
  linux-x64, linux-arm64 and darwin-arm64 runners, then attaches the files to the tag's release.
  By hand, an existing tag must point at the run's commit, and a release that already has files is
  overwritten only with the `replace` input (a re-run of a tag push may).
- `install.sh` (`scripts/install-exec.sh`, POSIX sh, shellcheck in CI): as §5.1, plus: the `aio`
  hard link next to `aio-exec` unless another `aio` is on `PATH`, kept on update (also after an
  update stopped between its two renames: an `aio` whose help is the launcher's counts as its own); `join` runs
  `aio exec join`; on macOS a Mach-O whose signature does not verify is signed ad hoc; musl is
  refused (not built yet). Tested under Node with a fake release (`packages/executor/test/install-sh.local.test.ts`).

Not yet: step 4's e2e, restart and fault-proxy cases and the Agent SDK init check against the
binary; an Alpine and a darwin-x64 run; step 5 (`aio executor invite` printing the install line: the
host needs to know which `exec-v` release matches it); the binary does not report its own version.

## Command names (2026-12-04)

Users know one command, `aio`. The executor's operations are `aio exec join`, `aio exec run`,
`aio exec observe`, and so on, and they hand over to the internal `aio-exec` program. The
one-command install for a member's machine puts the compiled `aio-exec` there together with a thin
`aio` launcher: a link to the same binary, which answers `aio exec …` when it is invoked as `aio`.
It does not need the daemon package. User docs show only `aio exec …`.
