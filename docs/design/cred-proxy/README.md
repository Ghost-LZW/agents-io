# Credential Proxy and Named-Secret Store (`cred-proxy`)

> **Status**: Stage 0 Design Note (Revised after Adversarial Review Round 1)  
> **Baseline**: `agents-io` commit `b7da3a26`  
> **Scope**: Per-instance, off-by-default loopback HTTP credential proxy and machine-local named-secret store (`aio secret set|list|rm`) so an agent session can call authenticated HTTP APIs without holding secret values in its environment, argv, session files, logs, or transcripts — with optional per-rule human approval composed through the ordinary request pipeline and sanitized per-use audit lines in the session log.  
> **Related invariants**: `HX-2`, `HX-4`, `HX-6`, `HX-11`, `HX-12`, `RQ-1`, `RQ-2`, `RQ-5`, `RQ-6`, `RQ-7`, `TN-3`, `CF-6`, `TS-7`, and new invariant `CP-1`.

---

## Decision 56: Composition Map & Architectural Accounting

Every part of `cred-proxy` composes existing general capabilities first. Only the loopback HTTP credential proxy itself (and its thin `SecretStore` over `keyfile.ts` atomic writes) is added as a new general primitive — placed in `@agents-io/protocol` (matching `keyfile.ts`, `launch-material.ts`, and `model-runner.ts`) so daemon in-process harnesses, `executors.local` panes, remote `aio-exec` executors, and standalone embedders share **one** implementation with zero boundary violations (`scripts/boundaries.json`) and zero vendor/harness coupling in core.

### Composition Map

| Piece Built | Composed From (Existing General Capabilities) | New General Addition (and Why Composing Alone Cannot Do It) |
|---|---|---|
| Named-secret store (`SecretStore`) | `packages/protocol/src/keyfile.ts` (`writePrivateFile` atomic `0600` temp-rename) | Thin `SecretStore` in `packages/protocol/src/secret-store.ts` adding strict name grammar, strict `lstatSync` + current-UID + `0700` dir verification, `O_NOFOLLOW` + `fstatSync` read verification, `*.tmp` skip, and CRLF/NUL value checks. General to any machine-local secret consumer. |
| Loopback HTTP credential proxy (`CredentialProxy`) | Node stdlib `node:http` / `node:https` + TypeBox closed config schema (`@agents-io/protocol`) | New general primitive in `packages/protocol/src/cred-proxy.ts`: existing capabilities have no HTTP proxy capable of intercepting child outbound requests, defending against SSRF/smuggling/traversal, re-originating plain HTTP to TLS, and injecting headers from a store. |
| Per-session env injection (`HTTP_PROXY`, `http_proxy`, `AIO_CRED_PROXY`) | `HarnessAdapter.sessionEnv` (`'open' \| 'own-process' \| { refused }`), `HarnessAdapter.ownProcess`, `LaunchPlan.env` (pane), `HostRuntime.withReachEnv` (`packages/executor/src/bindings.ts`), `InstanceHarness` (`packages/kernel/src/gateway.ts`) | Consolidate `HostRuntime.withReachEnv` into one general `withSessionEnv` helper so reach vars and proxy vars share one `ownProcess` spawn; add `wrapSessionWithCredProxy` (owning per-open `ownProcess` disposal) for in-process `HarnessSession`s. |
| Approval gating (`approval: 'ask'`) | Ordinary `request.opened` (`kind: 'permissions'`) / `request.resolved`, `classifyRequestRisk` (`RQ-6` → `'high'`), `Lane.openRequest` / `Lane.settle` (`RQ-1`, `RQ-2`, `RQ-5`), `Policy.resolve`, `FeedDeliverer` / `IoRuleEngine`, owner inbox, channels, `aio requests`, `aio answer`, and remote `HX-11` `respond.driven` durable outbox (`RemoteSession.prepareRespond` + `HostRuntime.respond`) | One general optional boolean `requireHuman?: boolean` on `request.opened` (`events.ts`) so `defaultPolicy.resolve` never auto-approves explicit human-gated requests even under `bypass` (and routes guest turns strictly to owners). Reusable by confirmation gates and any future human-required request; zero new `RequestKind`, `Resolver`, manager, or SQLite table. |
| Per-use audit trail in session log | Existing `notice` event body (`code: 'other'`, already in `HARNESS_BODIES` in `harness/remote/src/filter.ts`), executor journal (`HX-6`), `SqliteSessionLog` | Zero new `BodyType`, zero new `notice.code` literal, zero `EXEC_HOST_FEATURES` negotiation, zero `forHost()` downgrade, zero `filter.ts` allowlist changes, zero SQLite DDL (`TS-7`): emits structured `cred-proxy ...` lines under `code: 'other'` at `level: 'detail'`, `durability: 'durable'`. |
| Executor/host authority (`HX-2`, `TN-3`) | Closed `EXEC_OPEN_FIELDS` (`exec-wire.ts`), `ExecutorConfigSchema` (`packages/executor/src/config.ts`), `InstanceCommon` (`packages/kernel/src/config.ts`), `tenantRefusals`, `remoteHarnessModule.resolve`, `localChildConfig` (`harness/remote/src/feature.ts`) | Optional `credentials` field on `InstanceEntry` / `InstanceCommon` (off by default); refused on `use: 'remote'` (`HX-2`) and untrusted tenants (`TN-3`); never on `EXEC_OPEN_FIELDS`. |
| CLI (`aio secret set\|list\|rm`) | `packages/daemon/src/cli.ts` dispatch, `packages/executor/src/main.ts` (`main` + `aioLauncher`) | Shared `runSecretCli` helper in `packages/protocol/src/secret-store.ts`, wired into both `aio` and `aio-exec` (never in `REACH_CLI_COMMANDS` or session/host RPC). |

### Added vs Removed / Reused Accounting

| Category | Reused Unchanged | Removed / Consolidated | Added |
|---|---|---|---|
| Protocol types & wire frames | `Decision`, `RequestKind` (`'permissions'`), `Resolver`, `ResolvedBy`, `classifyRequestRisk` (`RQ-6`), `notice.code: 'other'`, `EXEC_OPEN_FIELDS` (`HX-2`), `EXEC_HOST_FEATURES`, `ExecRespondCmd` (`HX-11`) | 0 wire frames or `notice.code` literals added; 0 rollback negotiation needed (`TS-7`) | 1 additive optional field in `packages/protocol/src/events.ts`: `request.opened.requireHuman?: boolean` (plus `pnpm schema` regeneration); new `secret-store.ts` & `cred-proxy.ts` |
| Session & request pipeline | `Lane` settlement/timer/expiry (`RQ-1`–`RQ-8`), `FeedDeliverer` / `IoRuleEngine`, `Compositor`, `aio requests` / `aio answer`, `filter.ts` `HARNESS_BODIES` & turn fence | 0 new managers, 0 new resolvers | ~12 LOC in `packages/session/src/policy.ts` (`requireHuman` branch using `hasOwnerStanding`); bypass both `observed` branches + allow replay for `b.requireHuman` in `packages/session/src/lane.ts` (`:3517, :3682-3683`) |
| Executor (`packages/executor`) & `harness/remote` | `Journal`, `Dialer`, `LaunchServer` (`pane.sock`), `open-args.ts` `HX-2` refusal | **Replaced** `HostRuntime.withReachEnv` with one unified fail-closed `withSessionEnv` helper (removes duplicate per-session `ownProcess` spawning) | `credentials` on `InstanceEntry`; proxy lifecycle + ownership-tracked `respond` interception + pane `openRequests`/re-offer/withdraw in `bindings.ts` & `harness/remote/src/session.ts`; `remoteHarnessModule.resolve` refusal; `secret` subcommand + `--dir`/`--json` in `main.ts` |
| Kernel / Daemon / Console | `InstanceHarness` wrapper pattern (`withLaunch`), `ConfigStore` validation, `localChildConfig` (`executors.local`) | 0 new SQLite tables (`MIN_READER_VERSION` unchanged) | `credentials` on `InstanceCommon` + `tenantRefusals` (`TN-3`) + `localChildConfig` forwarding; `wrapSessionWithCredProxy` in `InstanceHarness` + local-owner upgrade for `requireHuman` in `Gateway.resolve`; strictly anchored `s[2] === 'credentials'` exemption in `console-config.ts`; `secret` CLI dispatch in `cli.ts` |

---

## 1. Secret Reachability Audit Today

Before designing a credential boundary, we state plainly what secrets a running agent session can reach today, **per harness** and **per place**.

### 1.1 Per Harness

| Harness | Child Env Construction (Verified) | Config Dirs / Sign-In Files | What the Harness Needs for Its Model | What Child Tools Can Reach Today |
|---|---|---|---|---|
| **Claude Code** (`harness/claude-code`) | `ClaudeCodeHarness.childEnv` (`harness/claude-code/src/adapter.ts:296-308`): `{ ...process.env, CLAUDE_AGENT_SDK_CLIENT_APP, ...config.env, CLAUDE_CONFIG_DIR?, ...options.env, ...args.env }` (`unsetEnv` deleted). `open()` (`:360-380`) injects `AGENTS_IO_MCP_TOKEN` for `--mcp-config`. `aio-hold` (`hold-daemon.ts:309-314`) uses `frame.env ?? process.env`. | `CLAUDE_CONFIG_DIR` (default `~/.claude`): OAuth/login tokens, settings, credential helpers (`apiKeyHelper`, `awsAuthRefresh`, `awsCredentialExport`, `gcpAuthRefresh` in `overlay.ts:33`), transcripts. | `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, cloud provider env (`AWS_*`, `GOOGLE_APPLICATION_CREDENTIALS`), or OAuth state in `CLAUDE_CONFIG_DIR` / OS keychain (unless `--bare`). | Full daemon/executor `process.env` (every exported variable in the parent process environment), instance `env`, `AGENTS_IO_MCP_TOKEN`, plus every same-UID file/keychain entry readable by Bash tools and stdio MCP servers. |
| **Codex** (`harness/codex`) | `codexEnv` (`harness/codex/src/harness.ts:183-187`): `{ ...process.env, ...opts.env, CODEX_HOME? }`. `sessionEnv: 'own-process'` for stdio (`open()` throws if `args.env` non-empty, `:640-643`); `sessionEnv: { refused }` for shared `unix` server (`spawn: 'daemon' \| 'none'`). | `CODEX_HOME` (default `~/.codex`): `config.toml`, `auth.json`, rollouts. `-c` env indirection (`env_key`, `bearer_token_env_var`, `env_http_headers`, `env_vars` in `module.ts:169-220`; raw literals in `-c` refused at `harness.ts:210-245`). | `OPENAI_API_KEY`, `CODEX_*`, OAuth in `CODEX_HOME/auth.json`, or configured provider `env_key`. | Full `process.env` + `opts.env` in the app-server process; shell children are filtered only by Codex's own `shell_environment_policy` (unless `inherit=all`), and share the OS UID unless Codex's OS sandbox restricts fs/network. |
| **ACP** (`harness/acp`) | `AcpHarness.start` (`harness/acp/src/harness.ts:196-199`): `{ ...process.env, ...this.o.env }`. `sessionEnv: 'own-process'` (`open()` throws if `args.env` non-empty, `:317-318`). Host MCP mounts via HTTP Bearer or `bin/mcp-stdio-bridge.mjs` (`AIO_MCP_URL`, `AIO_MCP_TOKEN`). Note: `acp` is daemon in-process only (not in executor `KINDS` at `packages/executor/src/config.ts:148-152`). | Underlying ACP agent's own config dir / sign-in state (agent-binary dependent); optional `authMethod` RPC (`harness.ts:274`). | Underlying agent's model API key env var or native login session. | Full daemon `process.env` + instance `env`, `AIO_MCP_TOKEN`, plus same-UID files/keychain. |
| **JSONL Bridge** (`harness/jsonl-bridge`) | `childEnv` (`harness/jsonl-bridge/src/host.ts:587-594`): `{ ...process.env, ...o.env }`; `open` sends `env` and `unsetEnv` over JSONL (`:575-583`). | External bridge program's own config/auth files. | External bridge program's model auth. | Full `process.env` + `o.env` + open `env`, plus same-UID files/keychain. |
| **Pane Launch** (`packages/executor/src/pane/`) | `claudePaneCommand` (`command.ts:98-148`): executor `process.env` + `inst.env` + `modelEnv` + `CLAUDE_CONFIG_DIR` + `args.env`, delivered via `LaunchPlan` over `0600` `pane.sock` (`launch.ts:40-45`). `launchEnv` (`:63-73`) keeps ONLY `TERM`, `COLORTERM`, `LANG`, `LC_*`, `HERDR_*` from the pane shell (stripping rc-file env), deletes `plan.unset`, and `process.execve`s (`:287`). | `CLAUDE_CONFIG_DIR`, `--settings` overlay in `sessionFiles` (`command.ts:88-95`). No host MCP/hooks. | Same as underlying kind (`claude-code`). | Executor `process.env` + `inst.env` + `modelEnv` + `args.env`, plus same-UID files/keychain. |
| **Observed** (`mode: 'observe'`) | Process was started by hand by a person in their terminal. `aio-exec` only reads transcripts (`OV-1`) and optionally types into herdr panes. | Whatever the person's terminal shell gave it. | Person's terminal auth. | **Outside agents-io's env control** — cannot inject proxy env vars into an already-running process. |

### 1.2 Per Place

| Place | What Lives on This Machine & Is Reachable Under Same-UID | What Is NOT Here |
|---|---|---|
| **Host machine** (`aio serve` in-process harnesses + `executors.local` child) | Daemon `process.env` (all variables exported to the daemon process, including any service-manager-injected channel/host secrets), `.env.live` (`0600`, not in `process.env` unless exported, only `env:NAME` refs flow into child env, but readable on disk by same-UID child), `<socket>.token` / `host.tokenFile` (`0600` host admin authority), `<dataDir>/local-exec/{config.json,state/hosts/<hostId>/token}` (`0600`), channel credentials, SQLite session logs & `records.db`, harness config dirs, user dotfiles (`~/.ssh`, `~/.aws`, `~/.config/gh`, `~/.netrc`, `~/.git-credentials`), OS keychain. | Remote executors' local files, env vars, and named-secret stores (`HX-2`). |
| **Remote executor machine** (`aio-exec`) | Executor `process.env`, executor `config.json` (`0600`), `<stateDir>/hosts/<hostId>/token` (`0600` machine link token), `<stateDir>/hosts/<hostId>/session-tokens/<bid>` (`0600`, `AIO_SESSION_PASS` for live bindings on this machine), `<stateDir>/{reach.sock,pane.sock}`, harness config dirs (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`), user dotfiles, OS keychain, and this machine's named-secret store (`<stateDir>/secrets`, `0700`/`0600`). | Daemon `.env.live`, daemon host token, channel credentials, session SQLite logs, other machines' secrets (`HX-2`). |

**Key takeaway**: Today, to let an agent call an authenticated external API (e.g., an issue tracker, CI API, or internal service), operators put the API token in `env`, `config.json`, or dotfiles, placing the raw credential directly inside the agent's environment where `env`, prompt injection, subprocesses, crash reports, and LLM transcripts can read and exfiltrate it.

---

## 2. The Smallest General Mechanism

### 2.1 Architecture & Lifecycle

- **Owner**: The process that spawns the harness session:
  - `HostRuntime` (`packages/executor/src/bindings.ts`) for remote executors and `executors.local` pane sessions.
  - `InstanceHarness` (`packages/kernel/src/gateway.ts`) for in-process headless sessions on the daemon host.
  - Both instantiate the **exact same** `CredentialProxy` and `SecretStore` from `@agents-io/protocol`.
- **Off by default, per harness instance**: Configured under `harnesses.<name>.credentials`. When omitted, zero servers start, zero env vars are added, and existing behavior is byte-for-byte unchanged.
- **Executor authority (`HX-2`) & tenant boundary (`TN-3`)**:
  - On a remote executor, `credentials` lives solely in the executor's `config.json`. `EXEC_OPEN_FIELDS` remains closed — the host never sends secret values, store paths, or credential rules over the wire (`field_refused`).
  - `remoteHarnessModule.resolve()` (`harness/remote/src/module.ts:90-105`) explicitly refuses `credentials` on `use: 'remote'` harnesses (just like `cwd`, `env`, and `options`), directing operators to configure `credentials` in that machine's executor config.
  - `tenantRefusals()` (`packages/kernel/src/config.ts:1449-1456`) explicitly refuses `harnesses.<name>.credentials` for any untrusted tenant (`!tenant.local`), so a non-local tenant can never reference host filesystem paths (`storeDir`) or spin up host-side proxies.
- **Per-session loopback listener (`127.0.0.1:0`)**:
  - Each live session opened on an instance with `credentials` spawns one ephemeral Node `http.Server` bound strictly to `127.0.0.1:0` (OS-assigned port; never `0.0.0.0` or `::`), registering its port in a process-local `activeProxyPorts: Set<number>` registry on start and unregistering on close.
  - **Why per-session instead of one shared proxy with proxy-auth tokens?**
    1. *Zero proxy-credential leakage*: Embedding `http://user:pass@127.0.0.1:<port>` in `HTTP_PROXY` leaks credentials into debug logs and fails inconsistently across clients; a dedicated loopback port per session needs no proxy auth header.
    2. *Exact session identity*: The listener itself binds the session context (`sessionKey` / `bid`, `instance`, active `turnId`, active `run.profile`) for audit events and `approval: 'ask'` routing — a child process cannot spoof another session.
    3. *Deterministic fail-closed teardown*: On `close`, harness exit (`onClosed`), reopen/replace (`openSession` / `closeLive`), failed open/rebuild, or `HostRuntime.stop()`, `proxy.close()` immediately aborts all pending approvals (`503`), emits `request.resolved { decision: null, by: 'runtime_cancelled' }`, removes its port from `activeProxyPorts`, and calls `server.closeAllConnections()`.
    4. *Negligible overhead*: One loopback `http.Server` per configured session (~50 KiB RAM, <1 ms bind).
- **Strict lifecycle ownership (zero leaks)**:
  - *In-process daemon (`InstanceHarness.open()` / `wrapSessionWithCredProxy`)*: For `sessionEnv: 'own-process'` adapters (`CodexHarness`, `AcpHarness`, whose `open()` throws if `args.env` is non-empty), `InstanceHarness.open()` folds `opened.env` + `proxyEnv` and `opened.unsetEnv` into `this.inner.ownProcess(...)`, strips `env` and `unsetEnv` from the `open()` call to the own-process adapter, and hands ownership of that per-open adapter to `wrapSessionWithCredProxy`, which unconditionally closes `proxy` **and** calls `await ownAdapter.dispose?.()` on `open()` error, `session.close()`, and `inner.events()` termination.
  - *Executor (`HostRuntime`)*: Every failed branch after `withSessionEnv` (`open`, `openPane`, `rebuild`, `reopenPane`) closes the newly created `credProxy`; `openSession` (`bindings.ts:2155-2162`) closes any replaced `old.credProxy` (including on same-instance reopen) before `this.live.delete(bid)`; `HostRuntime.stop()` (`bindings.ts:1616-1625`) closes all active `live.credProxy` instances before flushing and stopping.
  - *Pane `how.follow` (`bindings.ts:860`)*: `reopenPane` only starts a credential proxy when `how.again` launches a new process — NEVER when `how.follow` follows an already-running terminal UI (whose environment is immutable).
- **Shared-process & observe refusal (fail closed)**:
  - `mode: 'observe'`: `credentials` is rejected with `ConfigError` at config load.
  - `sessionEnv: { refused }` (e.g., Codex shared `unix` server with `spawn: 'daemon' | 'none'`): `withSessionEnv` returns `{ ok: false, error: execError('start_failed', ...) }` (and daemon `InstanceHarness.open()` throws) — fail closed, never silently starting without the configured proxy. (When only reach env is requested without `credentials`, `withSessionEnv` preserves the existing soft-warn behavior.)

### 2.2 TLS Decision (Evidence-Backed)

We compared two designs for HTTPS upstream APIs:

| Dimension | Option A: Local-CA TLS MITM | **Option B: CONNECT-less Plain-HTTP + Re-Originated HTTPS Forwarding (CHOSEN)** |
|---|---|---|
| **How it works** | Generate local root CA, intercept `CONNECT host:443`, dynamically mint leaf certs, inject CA trust env vars into child. | Proxy speaks plain HTTP/1.1 on `127.0.0.1:<port>`. Client sends plain `http://host/path` via `HTTP_PROXY` **or** `http://127.0.0.1:<port>/forward/<host[:port]>/path` via `AIO_CRED_PROXY`. Proxy matches rule, injects header, and **re-originates upstream over real TLS (`https://`)** verifying standard system CA roots. `CONNECT` is rejected (`405`). |
| **Client compatibility** | Fragile: Node (`NODE_EXTRA_CA_CERTS`, bypassed by custom CA / `--use-system-ca`), Python `requests` (`REQUESTS_CA_BUNDLE` vs `SSL_CERT_FILE`), Go on macOS (Security.framework ignores `SSL_CERT_FILE`), Rust `rustls` + `webpki-roots` (hardcoded Mozilla roots, ignores all env vars), cert-pinned CLIs fail hard. | Predictable & explicit: `curl`, Python, Go, Rust, Ruby honor `HTTP_PROXY` for `http://` natively; **every** client including Node `fetch()` and `http.get({ agent: false })` works via `${AIO_CRED_PROXY}/forward/<host[:port]>/<path>` with zero cert-store hacks. |
| **Harness model API safety** | High risk: setting `HTTPS_PROXY` + local CA intercepts the harness's own HTTPS calls to its model provider (risking SSE/HTTP2/cert-pin breakage unless manually `NO_PROXY`-exempted). | **Zero interference**: `HTTPS_PROXY` is **not** set by the credential proxy (any pre-existing `HTTPS_PROXY` is preserved untouched). Harness model API traffic never touches the credential proxy. |
| **Attack surface & code size** | High: X.509 CA key storage/protection (compromising the local CA key allows MITM of *any* TLS host), dynamic leaf cert signing, TLS splicing, SNI/ALPN handling (~1,500+ LOC + crypto deps). | Minimal & auditable: standard `node:http` + `node:https` (~450 LOC, zero external deps, zero private CA keys on disk). |
| **What cannot be protected** | Tools that ignore `HTTPS_PROXY` or pin certs, direct TCP, same-UID file/keychain reads, harness model sign-in. | Clients hardcoded to `https://` that cannot be pointed at `http://` or `${AIO_CRED_PROXY}/forward/...`, direct TCP/HTTPS bypass, same-UID file/keychain reads, harness model sign-in. |

**Firm Decision**: **Option B (CONNECT-less plain-HTTP + re-originated HTTPS forwarding)**.

Key rules of Option B:
1. **Default `upstream: 'https'`**: Every credential rule upgrades matched plain-HTTP requests to real TLS (`https://`) upstream by default, verifying upstream certificates (`rejectUnauthorized: true`). Plaintext credential forwarding (`upstream: 'http'`, e.g. for local HTTP test servers or loopback services) requires explicit operator opt-in.
2. **Two request forms over the exact same rule matcher**:
   - **Standard forward-proxy form (`HTTP_PROXY`)**: `GET http://api.example.com/v1/items HTTP/1.1` (`Host: api.example.com`) → matches rule for `(api.example.com, port, /v1/items, GET)` → re-originates to `https://api.example.com/v1/items` with injected header. Unmatched plain-HTTP forward-proxy requests are forwarded upstream over plain `http://` **without** injecting any header (streaming passthrough), subject to the SSRF / active-proxy-port / metadata / private-IP guards in §2.5.
   - **Direct re-originated form (`AIO_CRED_PROXY`)**: `GET /forward/<host[:port]>/v1/items HTTP/1.1` sent directly to `http://127.0.0.1:<port>` → parses `<host[:port]>` and `/v1/items` and runs the **exact same** rule matcher. **Unmatched requests on `/forward/` ALWAYS fail closed with `403 Forbidden`** (never acts as an open proxy).
3. **`CONNECT` and `TRACE` rejected (`405 Method Not Allowed`)**: The proxy is never an open TCP tunnel and never silently passes a `CONNECT` request through without header injection/approval.

### 2.3 Proxy Environment Variables per Harness & Empirical Client Matrix

When a session starts with `credentials` enabled, the launcher injects **exactly three** variables into the session child environment (and removes them from `unsetEnv`):

```text
HTTP_PROXY=http://127.0.0.1:<port>
http_proxy=http://127.0.0.1:<port>
AIO_CRED_PROXY=http://127.0.0.1:<port>
```

We intentionally do **NOT** set `HTTPS_PROXY`, `ALL_PROXY`, `NODE_USE_ENV_PROXY`, or `NO_PROXY`:
- Leaving `HTTPS_PROXY` untouched preserves the harness's own model API HTTPS transport (and any corporate proxy already configured in the environment).
- Leaving `NODE_USE_ENV_PROXY` unset avoids breaking Node-based harnesses and `harness/acp/bin/mcp-stdio-bridge.mjs` (empirical probe on Node `v24.16.0` proved that `NODE_USE_ENV_PROXY=1` makes Node `fetch("http://...")` emit **`CONNECT`** even for plain `http://` URLs, which fails against a CONNECT-less proxy and would disrupt local `http://127.0.0.1:<mcpPort>` calls).
- Leaving `NO_PROXY` untouched avoids breaking rules targeting local test servers on `127.0.0.1` (`curl http://127.0.0.1:<testPort>`). If an operator's pre-existing `NO_PROXY` contains `127.0.0.1`, `${AIO_CRED_PROXY}/forward/127.0.0.1:<port>/...` still routes through the proxy cleanly.

#### Per-Harness Env Delivery & Escape Behavior

| Harness | How Proxy Env Arrives | Does Harness Honor It? | What Escapes |
|---|---|---|---|
| **Claude Code** | `HarnessOpenArgs.env` (`sessionEnv: 'open'`) → inherited by Claude Code child, Bash commands, stdio MCP servers. | Claude Code itself is Node (`NODE_USE_ENV_PROXY` unset) → model HTTPS calls & host MCP are unaffected; Bash children inherit `HTTP_PROXY`, `http_proxy`, `AIO_CRED_PROXY`. | Direct `https://`, Node `fetch()` without `AIO_CRED_PROXY`, raw TCP/SSH, same-UID keychain/dotfiles (`gh`, `aws`, `CLAUDE_CONFIG_DIR`). |
| **Codex** | `ownProcess({ env })` (`sessionEnv: 'own-process'` for stdio). Shared `unix` (`spawn: 'daemon' \| 'none'`) refuses `credentials`. | Codex (Rust `reqwest`) honors `HTTP_PROXY` for `http://` only; OpenAI HTTPS calls unaffected. **Caveats**: Codex's `shell_environment_policy` may strip env vars from shell commands unless configured to pass `HTTP_PROXY`, `http_proxy`, `AIO_CRED_PROXY`; Codex's OS sandbox may block loopback TCP to `127.0.0.1:<port>`; if host MCP uses plain HTTP on loopback while `allowUnmatchedPrivate` is `false`, set `NO_PROXY` for the MCP address or add it to `env.NO_PROXY`. | Direct `https://`, stripped shell env if `shell_environment_policy` filters proxy vars, same-UID dotfiles (`CODEX_HOME`, `~/.aws`). |
| **ACP** | `ownProcess({ env })` (`sessionEnv: 'own-process'`, daemon in-process only). | `mcp-stdio-bridge.mjs` uses Node `fetch()` without `NODE_USE_ENV_PROXY` → host MCP unaffected. Child agent inherits env. | Agent-binary dependent; direct `https://`, raw TCP, same-UID dotfiles. |
| **JSONL Bridge** | `HarnessOpenArgs.env` over JSONL `open` (`sessionEnv: 'open'`). | Depends on external bridge forwarding `open.env` to its child. | Whatever the bridge does not route through `HTTP_PROXY` / `AIO_CRED_PROXY`. |
| **Pane** (`claude-code` in `herdr` tab) | `LaunchPlan.env` over `0600` `pane.sock`; `launchEnv` preserves `plan.env` and strips shell rc proxy vars (`launch.ts:63-73`). | Same as Claude Code; Bash subshells inside the tab inherit all three proxy vars reliably. **Restart caveat**: if `aio-exec` restarts while a pane process keeps running and later follows it (`how.follow`), the terminal process keeps its original ephemeral port which is no longer listening until the pane is reopened (`how.again`). | Same as Claude Code. |
| **Observed** (`mode: 'observe'`) | Not supported (`ConfigError` if configured). | N/A (process already running). | Everything. |

#### Common Child Tools Matrix (Including Empirical `node v24.16.0` + `curl` Probe)

| Child Tool / Runtime | `HTTP_PROXY` (`http://host/path`) | `${AIO_CRED_PROXY}/forward/<host>/path` | Notes |
|---|---|---|---|
| `curl` | **Works** (sends absolute-URI `GET http://host/path` + `Host: host`) | **Works** | `curl https://...` bypasses (no `HTTPS_PROXY`); use `http://` or `AIO_CRED_PROXY`. |
| Python `requests` / `urllib` | **Works** natively for `http://` | **Works** | Standard proxy support. |
| Go `net/http` | **Works** natively (`ProxyFromEnvironment`) for `http://` | **Works** | Standard proxy support. |
| Rust `reqwest` / Ruby `Net::HTTP` | **Works** natively for `http://` | **Works** | Standard proxy support. |
| Node `fetch()` (`v24.16.0`) | **Does not work**: ignores `HTTP_PROXY` when `NODE_USE_ENV_PROXY` unset; sends **`CONNECT`** even for `http://` when `NODE_USE_ENV_PROXY=1` (rejected `405`). | **Works natively** (no env flags, no `CONNECT`) | Use `${AIO_CRED_PROXY}/forward/<host[:port]>/<path>`. |
| Node `http.get()` (`v24.16.0`) | Ignores `HTTP_PROXY` by default; with `NODE_USE_ENV_PROXY=1` default `globalAgent` works, `{ agent: false }` still bypasses. | **Works natively** (including `{ agent: false }`) | Use `${AIO_CRED_PROXY}/forward/<host[:port]>/<path>`. |
| `git` / `gh` / `aws` / `gcloud` | `git http://` uses libcurl (`HTTP_PROXY`); `https://`, `ssh://`, `gh`, `aws`, `gcloud` bypass by default. | Works when tool accepts custom HTTP base URL (`AWS_ENDPOINT_URL`, etc.) | Default CLI sign-in files/keychain bypass the proxy (see §4). |

### 2.4 Rule Shape & Configuration Schema

Defined in `packages/protocol/src/cred-proxy.ts` with closed TypeBox schemas (`additionalProperties: false`) and attached as optional `credentials` on `InstanceEntry` (`packages/executor/src/config.ts`) and `InstanceCommon` (`packages/kernel/src/config.ts`). Following Decision 56 ("fewer concepts and fewer knobs"), we omit dead executor-side `agents`/`sessions` filters (host-side per-agent/session gating composes through `approval: 'ask'` + `Policy.resolve` / `io.rules`) and keep standard proxy safety caps (`DEFAULT_UPSTREAM_TIMEOUT_MS = 60_000`, `DEFAULT_MAX_REQUEST_BYTES = 10_485_760`, `DEFAULT_MAX_PENDING_APPROVALS = 16`) as internal constants (constructor-overridable for unit tests) rather than public config knobs:

```ts
export const SECRET_NAME_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$';
export const CRED_RULE_ID_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$';
export const HTTP_HEADER_TOKEN_PATTERN = "^[!#$%&'*+\\-.^_`|~0-9A-Za-z]+$";

export const CredentialRuleSchema = Type.Object(
  {
    /** Optional unique rule ID within the instance (defaults to `rule-<index>`). */
    id: Type.Optional(Type.String({ pattern: CRED_RULE_ID_PATTERN })),
    /** Exact target host: ASCII hostname, IPv4, or bracketed IPv6 `[...]` (no port, no wildcards in v1). */
    host: Type.String({ minLength: 1, maxLength: 253 }),
    /** Optional target port (1..65535); see exact port-matching matrix in §2.5. */
    port: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535 })),
    /** Normalized path prefix starting with `/` (default `'/'`). Segment-boundary matched: `/v1/repo` matches `/v1/repo` and `/v1/repo/...`, NEVER `/v1/repos`. */
    pathPrefix: Type.Optional(Type.String({ pattern: '^/' })),
    /** Optional HTTP method allowlist (uppercase ASCII, e.g. `['GET', 'POST']`; `CONNECT` and `TRACE` always forbidden). */
    methods: Type.Optional(Type.Array(Type.String({ pattern: '^[A-Z]{2,16}$' }), { minItems: 1 })),
    /** Header to inject (default `'Authorization'`; hop-by-hop & framing headers rejected at config load). */
    header: Type.Optional(Type.String({ pattern: HTTP_HEADER_TOKEN_PATTERN, maxLength: 128 })),
    /** Header value template containing `{secret}` exactly once (default `'{secret}'`, e.g. `'Bearer {secret}'`). */
    template: Type.Optional(Type.String({ minLength: 8, maxLength: 128 })),
    /** Named secret in this machine's secret store (NEVER a literal value). */
    secret: Type.String({ pattern: SECRET_NAME_PATTERN }),
    /** Upstream scheme for matched requests (default `'https'` — plaintext credential transmission requires explicit `'http'`). */
    upstream: Type.Optional(Type.Union([Type.Literal('https'), Type.Literal('http')])),
    /** `'never'` (default): inject immediately; `'ask'`: open an ordinary `request.opened` approval first. */
    approval: Type.Optional(Type.Union([Type.Literal('never'), Type.Literal('ask')])),
    /** Optional narrowing: active only while the turn runs one of these profile names (e.g. `['bypass']`). */
    profiles: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
  },
  { additionalProperties: false },
);

export const HarnessCredentialsSchema = Type.Object(
  {
    /** Optional override for this machine's secret store directory. */
    storeDir: Type.Optional(Type.String({ minLength: 1 })),
    /** Ordered rules; first matching rule wins (at most one secret injected per request). */
    rules: Type.Array(CredentialRuleSchema, { minItems: 1, maxItems: 128 }),
    /** Max ms waiting for `approval: 'ask'` before failing closed with 504 (default 300_000, bounds [1_000, 3_600_000]). */
    approvalTimeoutMs: Type.Optional(Type.Integer({ minimum: 1_000, maximum: 3_600_000 })),
    /**
     * Allow unmatched `HTTP_PROXY` passthrough to loopback / RFC1918 / ULA addresses (default `false`:
     * unmatched private/loopback targets are rejected with `403` to prevent container-to-host SSRF).
     * Active proxy ports and cloud metadata/link-local ranges are ALWAYS blocked even when `true`.
     */
    allowUnmatchedPrivate: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
```

Config-load validation additionally enforces:
- Unique rule `id`s within an instance.
- `host` parsed with the shared host parser: accepts lowercase ASCII hostname, IPv4 (`net.isIPv4`), or bracketed IPv6 (`[...]` validated with `net.isIPv6`); rejects any port suffix, unbracketed colon, `@`, `/`, `?`, `#`, whitespace, or control chars; normalized lowercase.
- `pathPrefix` contains no `?`, `#`, `\`, `%`, `..`, `.` segments, or `//`; trailing `/` stripped except for `'/'`.
- `header` (lowercased) is not a forbidden framing/hop-by-hop header (`host`, `content-length`, `transfer-encoding`, `connection`, `keep-alive`, `proxy-connection`, `proxy-authorization`, `proxy-authenticate`, `te`, `trailers`, `upgrade`, `expect`).
- `template` has no `\r`, `\n`, `\0` and contains `{secret}` **exactly once**.
- `methods` does not contain `CONNECT` or `TRACE`.
- **Console redaction safety (`packages/console/src/console-config.ts`)**: `SECRET_KEY` (`console-config.ts:59`) matches any key containing `secret` or `credential`. Inside the existing `if (s[0] === 'harnesses' && s.length >= 4)` block (`console-config.ts:111-122`), anchor strictly to `if (rest[0] === 'credentials') return false;` (i.e., `s[2] === 'credentials'`, NEVER `s.includes('credentials')` or `s[1]`), so secret *names* and `storeDir` round-trip cleanly without redaction while a harness instance literally named `"credentials"` (`harnesses.credentials.env.*`) still redacts its `env` map.

### 2.5 HTTP Security Hardening (SSRF, Traversal, Smuggling & Protocol Correctness)

Every incoming request to `CredentialProxy` passes these fail-closed checks **in order** before rule matching or forwarding:

1. **Method & `Expect` filter**:
   - Reject `CONNECT` and `TRACE` with `405 Method Not Allowed`.
   - Reject any request carrying an `Expect` header (e.g. `Expect: 100-continue`) with `417 Expectation Failed` before approval waits or forwarding, preventing premature `100 Continue` or client stalls.
2. **Raw header smuggling audit (`req.rawHeaders`)**:
   - Scan `req.rawHeaders` directly (never relying on Node's merged `req.headers`):
     - Require **exactly one** `Host` header (0 or ≥2 → `400 Bad Request`).
     - Reject ≥2 `Content-Length` headers, comma-separated values, or non-`/^[0-9]+$/` values (`400`).
     - Reject presence of BOTH `Content-Length` and `Transfer-Encoding` (`400`).
     - Reject any `Transfer-Encoding` header whose value is not a single case-insensitive `chunked` (`400`).
3. **Raw `req.url` pre-validation BEFORE any `URL` parsing (traversal & fragment defense)**:
   - Inspect the raw `req.url` string directly: reject `#` (fragments), `\` (backslashes), ASCII control characters (`0x00–0x1F`, `0x7F`), or whitespace immediately (`400`).
   - Split raw `req.url` on the first `?` into `rawBeforeQuery` and optional `rawQuery` (preserving `rawQuery` verbatim for upstream forwarding; never logging it).
   - Parse into `(mode, rawAuthority, rawPath)`:
     - *Absolute-URI* (`/^http:\/\//i.test(rawBeforeQuery)`): strip `http://`, split at first `/` into `rawAuthority` and `rawPath` (default `'/'`). Reject empty `rawAuthority` or userinfo (`@`) with `400`.
     - *Direct `/forward/`* (`rawBeforeQuery.startsWith('/forward/')`): verify `Host` header is loopback matching this proxy port (`127.0.0.1:<proxyPort>`, `localhost:<proxyPort>`, `[::1]:<proxyPort>`) to defeat DNS-rebinding/browser requests; strip `/forward/`, split at first `/` into `rawAuthority` and `rawPath` (default `'/'`). Reject empty `rawAuthority` or `@` with `400`.
     - *Any other scheme or origin-form path*: reject with `400 Bad Request`.
   - **Explicit authority parser (IPv4, hostname, and bracketed IPv6)**:
     - Bracketed IPv6: `/^\[([0-9a-fA-F:]+)\](?::([1-9][0-9]{0,4}))?$/` → validate `net.isIPv6(addr)`, validate `port <= 65535`, canonical `host = [${addr.toLowerCase()}]`, `bareHost = addr.toLowerCase()`.
     - Hostname / IPv4: `/^([^:\[\]/\s@]+)(?::([1-9][0-9]{0,4}))?$/` → reject port `> 65535` or leading zero, canonical `host = bareHost = name.toLowerCase()`.
     - In *Absolute-URI* mode, parse the single `Host` header with the exact same authority parser and **reject any mismatch** on `(host, explicitPort ?? 80)` with `400 Bad Request`.
   - **Raw path validation (performed BEFORE any decoding/normalization)**:
     - Reject raw `..` or `.` segments (`rawPath.split('/')`), double slashes `//`, and case-insensitive `%2e`, `%2f`, `%5c`, `%00` with `400 Bad Request` on every matched-host request and on `/forward/` requests (and reject `\`, `\0`, `#`, control chars, and raw `..` unconditionally on all requests). Rejecting ambiguous encodings guarantees the proxy and upstream never disagree on path routing.
     - Segment-boundary prefix match: `prefix === '/'` matches any valid path; otherwise `rawPath === prefix || rawPath.startsWith(prefix + '/')`.
4. **Exact `(rule.port, rule.upstream, explicitPort)` port-matching matrix** (parsed from raw authority before `new URL()`, eliminating `:80`-stripping ambiguity):
   - Let `explicitPort` be the port parsed from the raw authority (`undefined` if omitted), and `upstream = rule.upstream ?? 'https'`, `defaultUpstreamPort = upstream === 'https' ? 443 : 80`.
   - **When `rule.port !== undefined`**:
     - Matches iff `explicitPort === rule.port` **or** (`explicitPort === undefined && rule.port === defaultUpstreamPort`).
     - Upstream connects to `rule.port`.
   - **When `rule.port === undefined`**:
     - Matches iff `explicitPort === undefined || explicitPort === defaultUpstreamPort` (so `http://api.example.com/...` or `http://api.example.com:443/...` matches an `upstream: 'https'` rule and forwards to TLS `:443`, while `http://api.example.com:80/...` does NOT silently upgrade to `:443`).
     - Upstream connects to `defaultUpstreamPort`.
5. **Cross-session pivot & SSRF / DNS-rebinding defense**:
   - **Process-local active proxy port registry**: Every active `CredentialProxy` registers its bound loopback port in module-scoped `activeProxyPorts: Set<number>`. Any outbound target resolving to loopback (`127.0.0.0/8`, `::1`, `::ffff:127.0.0.0/104`, `0.0.0.0/8`, `::`) whose destination port is in `activeProxyPorts` is **unconditionally rejected** (`508 Loop Detected` if self, `403 Forbidden` if another session's proxy) — even for matched rules or when `allowUnmatchedPrivate: true`! Defeats Session A → Session B credential proxy pivoting.
   - **`/forward/` is strictly rule-matched only**: Unmatched requests on `/forward/` return `403 Forbidden` (never forwarded).
   - **Custom DNS `lookup` callback before TCP connect (defeats DNS rebinding like `127.0.0.1.nip.io`)**:
     - Attach a custom `lookup` callback to **every** outbound `http.request`/`https.request` call (both matched rules and unmatched passthrough), unwrapping IPv4-mapped IPv6 (`::ffff:a.b.c.d` / `::ffff:xxxx:yyyy`) to IPv4 and inspecting the resolved IP(s) before TCP connect:
       - **Unconditionally blocked on ALL requests (`403`/`508`)**: any loopback IP targeting a port in `activeProxyPorts` (even for matched DNS rules!).
       - **Unconditionally blocked on unmatched passthrough (`403`)**: link-local & cloud metadata ranges (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::254`, `100.100.100.200`, hostname `metadata.google.internal`).
       - **Blocked by default on unmatched passthrough (`403`, unless `allowUnmatchedPrivate: true`)**: loopback (`127.0.0.0/8`, `::1`, `0.0.0.0/8`, `::`), RFC1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), CGNAT (`100.64.0.0/10`), and IPv6 ULA (`fc00::/7`).
     - Matched rules explicitly targeting an operator-configured private/loopback host (e.g. `host: '127.0.0.1', port: 9000`) are allowed (still blocking `activeProxyPorts`).
6. **Hop-by-hop stripping, outbound `Host` rewrite, header replacement & RFC 6066 SNI**:
   - Strip `Connection`, `Keep-Alive`, `Proxy-Authenticate`, `Proxy-Authorization`, `Proxy-Connection`, `TE`, `Trailers`, `Transfer-Encoding` (recomputed cleanly by Node client), `Upgrade`, and every header named in the incoming `Connection` header.
   - **Rewrite outbound `Host` header** explicitly to canonical `targetAuthority` (`host` when `upstreamPort === defaultUpstreamPort`, else `${host}:${upstreamPort}`) — critical for `/forward/` requests whose incoming `Host` was `127.0.0.1:<proxyPort>`.
   - On a matched rule, delete any client header matching `rule.header` (case-insensitive) before setting `rule.header: renderedValue`, and re-verify secret contains no `\r`, `\n`, `\0`.
   - For `https` upstream requests, pass TLS `servername: net.isIP(bareHost) ? undefined : bareHost` (RFC 6066 forbids IP literals in SNI) and `rejectUnauthorized: true`.
7. **Single-hop redirect handling (zero cross-origin credential leakage)**:
   - The proxy **never** follows `3xx` redirects internally; it streams `3xx` responses verbatim back to the client.
8. **Fail-closed on matched rule errors & zero body buffering during approval**:
   - Once a rule matches, the proxy **never** falls back to forwarding unauthenticated:
     - Missing / unreadable / bad-mode / symlink / CRLF-invalid secret → `502 Bad Gateway` (error names only `rule.secret`, never a value) + audit `outcome=error`.
     - Approval denied → `403 Forbidden` + audit `outcome=denied`.
     - Approval timeout → `504 Gateway Timeout` + emit `request.resolved { decision: null, by: 'timeout', reason: 'approval_timeout' }` + audit `outcome=timeout`.
     - Client disconnect (`res.on('close')` before `!res.writableEnded`), turn interrupt, or session close while waiting for approval → abort pending approval immediately (`503` if socket open), emit `request.resolved { decision: null, by: 'runtime_cancelled' }`, free pending slot, + audit `outcome=cancelled`.
   - **Zero body buffering during `approval: 'ask'`**: Call `req.pause()` immediately while awaiting approval (zero body RAM held during wait!). Only after approval succeeds, stream `req` to upstream while counting bytes against `DEFAULT_MAX_REQUEST_BYTES` (10 MiB; abort & return `413 Payload Too Large` if exceeded).
   - **Resource caps**: `DEFAULT_UPSTREAM_TIMEOUT_MS` (60 s → `504`), `DEFAULT_MAX_PENDING_APPROVALS` (16 per session → `429 Too Many Requests`).

### 2.6 Named-Secret Store & `aio secret set|list|rm`

#### File Store vs OS Keychain

| Criterion | Owner-only File Store (`0700` dir, `0600` files) — **CHOSEN** | OS Keychain (macOS Keychain / Linux `secret-service`) |
|---|---|---|
| Headless servers / SSH / systemd / Docker / CI | **Works everywhere** identically with zero GUI/D-Bus dependencies. | Frequently fails headless: macOS locks login keychain on SSH/daemon sessions and pops GUI dialogs; Linux requires D-Bus + unlocked keyring daemon. |
| Same-UID threat model | Readable by same-UID processes. | **Also** readable by same-UID processes via `security` / `secret-tool` once unlocked — no security gain under same-UID. |
| Cross-UID / container isolation | **Clean OS boundary**: `aio-exec` (UID A) owns `0700`/`0600` store; sandboxed harness (UID B or container without store mount) can only hit `127.0.0.1:<port>`. | Harder to partition across Linux containers / separate UIDs. |
| Implementation & auditability | Composes `writePrivateFile` from `packages/protocol/src/keyfile.ts`; zero external/native dependencies. | Platform-specific CLI wrappers or native addons. |

#### Store Location & Flag Precedence

Deterministic precedence (highest to lowest):
1. Explicit `--dir <path>` CLI flag (or `harnesses.<name>.credentials.storeDir` in config).
2. `$AIO_SECRETS_DIR` environment variable if set.
3. On `aio-exec` (`aio-exec secret`, `aio exec secret`, or executor-only `aioLauncher` `aio secret`):
   `<--state dir>/secrets` → `$AIO_EXEC_STATE/secrets` → `$XDG_STATE_HOME/aio-exec/secrets` → `~/.local/state/aio-exec/secrets`.
4. On daemon host (`aio secret` and in-process `aio serve`):
   `<dataDir from --config / aio.config.json>/secrets` → `~/.agents-io/aio/secrets`.
   - `localChildConfig` (`harness/remote/src/feature.ts`) forwards each instance's `credentials` to `executors.local` with `storeDir` resolved to `<dataDir>/secrets` (unless overridden), so host headless sessions and `executors.local` pane sessions read the **same** store automatically.

#### Filesystem Hardening & Live Rotation

Note: `keyfile.ts`'s `checkPrivateDir`/`ensurePrivateDir` (`packages/protocol/src/keyfile.ts:59-74`) uses `statSync`, permits `uid === 0`, and only checks `mode & 0o022`. `SecretStore` therefore implements its own strict `assertPrivateSecretsDir(dir)` while reusing `writePrivateFile` for atomic temp-rename:
- **Name grammar**: `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`; also rejects `.`, `..`, and `*.tmp` (reserved for atomic writes).
- **Strict directory checks (`assertPrivateSecretsDir`)**: Checks via `lstatSync` **before** calling `mkdirSync` (rejecting any pre-existing symlink at `dir`), creates with `mode: 0o700` if absent, then verifies via `lstatSync` that `dir` is a real directory (`!isSymbolicLink() && isDirectory()`), owned by current `process.getuid()` (NOT root unless running as root), with `(mode & 0o077) === 0`.
- **Atomic `set`**: Runs `assertPrivateSecretsDir`, rejects any existing symlink at target (`lstatSync`), writes via `writePrivateFile` (`O_CREAT | O_EXCL`, `0600`, random `.tmp`, `chmod 0o600`, `renameSync`). Strips at most one trailing `\r\n` or `\n`; rejects empty values, values `> 16 KiB`, or values containing `\r`, `\n`, or `\0`.
- **Safe `get` (proxy internal only — never exposed via CLI)**: Runs `assertPrivateSecretsDir`, opens `<storeDir>/<name>` with `O_RDONLY | (O_NOFOLLOW ?? 0)` (atomic symlink refusal), verifies `fstatSync(fd)` (`isFile()`, `uid === process.getuid()`, `(mode & 0o077) === 0`, `size <= 16_384`), validates no `\r`/`\n`/`\0`, and reads fresh on every matched request — **instant rotation (`set`) and instant revocation (`rm`)** without restarting sessions or executors.
- **Safe `list`**: Runs `assertPrivateSecretsDir`, reads entries, skips `*.tmp` files and non-regular / symlink entries (`lstatSync`), validates against `SECRET_NAME_PATTERN`, returns sorted names only.

#### Exact CLI Contract (`aio secret`)

Available locally on both daemon hosts (`packages/daemon/src/cli.ts`) and executor-only machines (`packages/executor/src/main.ts` via `aioLauncher` and `aio exec secret`; `main.ts` `parseArgs` updated to accept `dir: { type: 'string' }` and allow `--json` for `'secret'`):

- `aio secret set <name> [--dir <path>]`
  - Reads the value **strictly from standard input** (never argv, never env).
  - When stdin is a TTY: enables `setRawMode(true)` with explicit handling for `Ctrl-C` (`0x03` → abort, exit `130`), `Ctrl-D` (`0x04` → EOF), Backspace (`0x7f`/`0x08`), multi-byte paste chunks (stopping at first `\r`/`\n` or accepting pasted token), and **unconditional** `setRawMode(false)` restoration in `finally` and `SIGINT`/`SIGTERM` handlers.
  - Never prints the value to stdout, stderr, or error messages. Prints only `secret "<name>" saved`.
- `aio secret list [--dir <path>] [--json]`
  - Prints sorted secret **names only** (one per line, or `{"dir":"...","secrets":["..."]}` with `--json`). Never opens or prints secret files.
- `aio secret rm <name> [--dir <path>]`
  - Validates name, refuses symlinks (`lstatSync`), deletes `<storeDir>/<name>`. Prints `secret "<name>" removed` (exit `1` if missing).
- **Never reachable by agents or remote hosts**: `secret` is **not** in `REACH_CLI_COMMANDS` (`packages/executor/src/reach-cli.ts`) and has **no** session RPC or host wire frame (`HX-12`, `PB-1`, `PB-7`).

---

## 3. Composition With What Exists

### 3.1 Who May Use Which Secret (Instance Authority & Dynamic Profile Narrowing)

- **Executor/instance authority (`HX-2`)**: Only the machine running the harness defines `harnesses.<name>.credentials.rules`. A remote host cannot add or widen rules, and `EXEC_OPEN_FIELDS` never carries secret or rule data.
- **Dynamic per-turn narrowing via `profiles`**: Optional `profiles` on a `CredentialRule` (e.g., `profiles: ['bypass']`) narrows access based on the active turn's `run.profile`:
  - Updated on every `startTurn`: on executor, `live.credProxy?.setTurn(c.turnId, run?.profile ?? b.open.run.profile)` (falling back to `b.open.run.profile` when `c.run` is omitted at `bindings.ts:2185`); on in-process daemon, `proxy.setTurn(turnId, run?.profile ?? openRun.profile)`. Cleared on `turn.completed`.
  - If a session runs a `restricted` turn (e.g., untrusted/watched input) or is idle between turns, a `profiles: ['bypass']` rule does **not** match (fails closed).
  - First matching rule wins, so an operator can grant a read-only token to `restricted` turns and a write token (with `approval: 'ask'`) to `bypass` turns on the same host without ever merging two secrets into one request.
- **Per-agent / per-session authorization**: Composes cleanly on the host via `approval: 'ask'` + `Policy.resolve` / `io.rules` (`when.agents`, `when.sessions`) without dead executor-side knobs.

### 3.2 `approval: 'ask'` → Ordinary Request Flow (Zero Hand-Waved Hops)

When a proxied HTTP request matches a rule with `approval: 'ask'`, the proxy pauses the incoming stream (`req.pause()`), opens an **ordinary** `request.opened` event, and awaits `respond` (or client disconnect / timeout / turn cancel / teardown):

#### Event Payload & Ownership Tracking

- `CredentialProxy` tracks every request ID it mints in an internal `pending: Map<string, PendingApproval>` plus a bounded `recentIds: Set<string>` (max 1024 entries), exposing `ownsRequest(id)`, `hasPending(id)`, and `wasAnswered(id)`. Routing and harness-event collision guards use **`proxy.ownsRequest(id)`**, never `requestId.startsWith('cred:')` alone — so an external harness (`jsonl-bridge`, ACP, MCP) emitting a `cred:*` request ID can never hijack or be hijacked by the proxy.

```ts
{
  t: 'request.opened',
  requestId: `cred:${rule.id}:${randomBytes(8).toString('hex')}`,
  kind: 'permissions',
  title: `Use secret "${rule.secret}" for ${method} ${targetHost}${rawPath}`,
  inputPreview: [
    `Rule: ${rule.id}`,
    `Secret: ${rule.secret}`,
    `Target: ${upstream}://${targetAuthority}${rawPath}`, // NO query string, NO body, NO secret value
    `Method: ${method}`,
    `Header: ${rule.header}`,
  ].join('\n'),
  risk: {
    network: true,
    elevated: true,
    ...(MUTATING_METHODS.has(method) ? { writes: true } : {}),
  },
  allowedDecisions: ['allow_once', 'deny'],
  allowAlways: false,
  defaultDeny: true,
  requireHuman: true,
  // 30 s grace above proxy approvalTimeoutMs so proxy's own 504 + request.resolved(timeout)
  // settles cleanly without parking the turn, while still capping orphaned requests on crash (RQ-7).
  expiresAt: now + approvalTimeoutMs + 30_000,
}
```

#### Risk Classification, Policy Resolution & Owner Fallback (`RQ-6`, `Policy.resolve`, `Gateway`)

1. **`classifyRequestRisk(req)` (`packages/protocol/src/requests.ts:196-223`)**: Because `kind === 'permissions'`, `risk.elevated === true`, and `defaultDeny && network`, the risk floor is unconditionally **`'high'`**. Under `RQ-6`, no timeout, declared default, or appointed agent (`resolver.kind === 'agent'`) can ever approve it.
2. **`defaultPolicy.resolve` (`packages/session/src/policy.ts:160-179`)**:
   - Checks `if (req.requireHuman === true)` **before** `if (ctx.run.profile === 'bypass')` so `bypass` turns NEVER auto-approve an `approval: 'ask'` credential rule.
   - Uses `hasOwnerStanding` (`policy.ts:120`, recognizing both direct human owner inputs and owner-standing timer/schedule wakes) to decide whether the turn is an owner turn.
   - Collects owner-only principals: `o.owners` plus any `isOwner(i.origin) && i.origin.principal?.id` from `ctx.inputs` (NEVER a non-owner `ctx.owner`!).
   - On an owner turn (`ctx.inputs.length > 0 && ctx.inputs.every(hasOwnerStanding)`), sets `routes` from `ctx.live?.controlRoute ?? ctx.replyRoute`; on a non-owner/guest/idle turn, sets `routes: []` so the approval card NEVER goes to a stranger's chat.
   - Returns `{ kind: 'human', principals, routes }`.
3. **Gateway owner fallback (`packages/kernel/src/gateway.ts:1239`)**:
   - Because `FeedDeliverer.expandOwnerResolver` (`feed-deliverer.ts:532`) leaves `principals: []` unchanged and `resolveStep` (`:547`) only runs on `auto: deny`, `Gateway`'s `resolve` wrapper explicitly checks after `feedDeliverer.resolveStep`:
     - If `req.requireHuman === true && fed.kind === 'human' && fed.principals.length === 0 && !hostDenied`:
       - Populate `const owners = this.ownerPrincipals();`
       - If `owners.length > 0`: return `{ ...fed, principals: owners }` (so local-only daemons with `policy.owners: []`, identities-only owner setups, owner-standing scheduled wakes, and idle sessions are all answerable by `local:owner` + configured owners and match `IoRuleEngine`!).
       - Else (`owners.length === 0`): fail closed to `{ kind: 'auto', decision: { kind: 'deny', message: 'Explicit owner approval required, but no owner principal is configured.' } }`.
   - **Host `resolve` callout semantics**: If a connected host declares `callouts: ['resolve']`, the host is the policy authority (`POSITIONING §2`) — its explicit decision (`human`, `auto: deny`, or explicit host `auto: allow_once`) is honored; host-returned `agent` resolvers remain blocked on `'high'` risk by `RQ-6` (`lane.ts:3738`).
4. **`Lane.openRequest` & restart replay (`packages/session/src/lane.ts:3517, 3682-3708`)**:
   - When `b.requireHuman === true`, `openRequest` bypasses **BOTH** observed screen-card branches (`:3682` `openScreenCard` AND `:3683-3708` choiceless terminal wait) so pane-hosted proxy requests flow through `this.policy.resolve`, `HumanResolver`, timers, owner inbox, `FeedDeliverer`/`IoRuleEngine`, and `aio answer` identically to headless requests!
   - At `:3517` (`canReplay`), bypasses the `observed.answers === 'screen'` early return when `b.requireHuman === true` so restart-logged answers still deliver via `respond()`.

#### Exact End-to-End Hop Trace: Both Execution Modes

**Path A — In-Process Harness on Host (`InstanceHarness` in `packages/kernel/src/gateway.ts`)**:
1. `InstanceHarness.open()` wraps the session with `wrapSessionWithCredProxy(inner, proxy, ownAdapter?)`.
2. Proxy matches rule (`approval: 'ask'`), calls `req.pause()`, registers pending promise under `requestId`, and pushes `request.opened` (tagged with active `turnId`) into the merged `events()` stream.
3. `Lane.openRequest` → `Policy.resolve` + Gateway owner fallback → `HumanResolver` → inbox/channels/CLI (`RQ-5`).
4. Owner answers (`allow_once` or `deny`) → `Lane.settle` commits `request.resolved` and calls `session.respond(requestId, decision)`.
5. `wrapSessionWithCredProxy.respond()` checks `proxy.ownsRequest(requestId)`:
   - Delivers `decision` to `proxy.respond(requestId, decision)` (never forwarding to `inner.respond`).
   - Emits `request.resolved { requestId, decision, by: { kind: 'host' } }` on the stream per `HarnessSession.respond` contract (`harness.ts:612-616`; deduplicated cleanly by `lane.ts:3168`).
   - Proxy either reads fresh secret, resumes `req`, & streams upstream (`allow_once`) or returns `403 Forbidden` (`deny`), emitting one sanitized audit line.
6. Harness-event collision guard: any `request.opened`/`request.resolved` from `inner` whose `requestId` matches `proxy.ownsRequest(id)` is dropped.
7. On client disconnect (`res.on('close')`), `approvalTimeoutMs` expiry, `interrupt(turnId)`, `turn.completed` (`RQ-2`), `close()`, or harness exit: wrapper/proxy cancels pending approvals, emits `request.resolved { decision: null, by: 'timeout' | 'runtime_cancelled' }`, closes proxy on session end, and calls `ownAdapter?.dispose?.()`.

**Path B — Remote Executor (`aio-exec` + `harness/remote` `HX-11`) & `executors.local` Panes**:
1. `HostRuntime.open()` / `openPane()` / `rebuild()` / `reopenPane(how.again)` starts the per-binding `CredentialProxy` inside unified `withSessionEnv`, stores `live.credProxy`, and updates `(activeTurnId, activeProfile)` on `startTurn` (`run?.profile ?? b.open.run.profile`) and `turn.completed`.
2. Proxy emits `request.opened` / `request.resolved` / audit `notice` by looking up `const currentInstance = this.live.get(bid)?.instance` at emit time and calling `HostRuntime.onEvent(currentInstance, bid, ev)` — so `bindings.ts:2441` (`live.instance !== instance`) NEVER drops events on `pane:<name>` or `ownProcess` (`<name>#<bid>#<seq>`).
3. `HostRuntime.onEvent` (`bindings.ts:2445`):
   - Guards against harness-emitted `requestId` colliding with `live.credProxy.ownsRequest(id)`.
   - Tracks proxy-owned `request.opened` in `live.openRequests` on **both** driven headless AND pane bindings; `Journal` records `proxy: true` on `b.openRequests` entries where `body.requireHuman === true` (`journal.ts:527`).
   - Journals the event (`HX-6`) and sends `ExecEv` over WS.
4. Host `RemoteSession.stream` (`harness/remote/src/session.ts:508-581`):
   - Runs `filterExecutorEvent` (`filter.ts:225`: strips `resolver`, enforces turn fence, preserves `request.opened` + `requireHuman`).
   - Tracks proxy-owned `requestId`s (`out.event.body.requireHuman === true`) in `RemoteSession` so `requestMeta`, `resolvedEsids`, `effects.resendRespond`, `effects.deny`, and `esid` in `respondBody` work on **both** driven headless AND pane bindings!
   - Yields to `Lane.openRequest` → owner inbox / channels / `aio answer`.
5. Owner answers → `Lane.settle` commits `request.resolved` + `RemoteSession.prepareRespond(requestId, decision)` atomically in `hub.batch` (`HX-11`), enqueueing `ExecRespondCmd` (`cid = r:<requestId>` scoped by turn/esid) into `module_executors_outbox`, and pumps WS.
6. Executor `HostRuntime.respond` (`packages/executor/src/bindings.ts:1796`) checks `live?.credProxy?.ownsRequest(c.requestId)` **before** `isPaneOrObserve`:
   - Validates `esid` (when supplied), checks `live.credProxy.hasPending(c.requestId)` (returning `{ state: 'already_resolved' }` if `wasAnswered(c.requestId)` / in `live.answeredRequests`, or `unknown_request` if gone — never forwarding to pane key-presser or harness adapter!).
   - Fsyncs `respond.intent` (`HX-11`), delivers `c.decision` to `live.credProxy.respond(c.requestId, c.decision)`, emits `request.resolved { requestId: c.requestId, decision: c.decision, by: { kind: 'host' } }` (clearing `b.openRequests` in `Journal` at `journal.ts:532` and deduplicated by `filter.ts:380`), updates `live.openRequests`/`answeredRequests`, and returns `{ ok: true, value: { state: 'applied' } }`.
7. **Crash / Reconnect / Pane Rebind / Cancel Safety**:
   - *Host SIGKILL while proxy waits*: `hello` (`bindings.ts:1642-1655`) and `open` rebind (`bindings.ts:1923-1936`) include still-pending proxy `openRequests` on **both** driven headless and `paneLive` rebinds; `Lane` confirms the hydrated entry without duplicating `request.opened` (`RS-7`), or `filter.ts` resends the logged decision via `effects.resendRespond` (`HX-11`).
   - *Executor SIGKILL / harness crash / `interrupt` / `closeLive` / `HostRuntime.stop()`*: `proxy.close()` or turn-cancel fails closed (`503`); `settleOrphans` (`:1432`) and `onClosed` (`:2511`) withdraw all gone driven `openRequests` AND all `proxy: true` `openRequests` on pane bindings as `decision: null, by: 'runtime_cancelled'` (`HX-4`, `HX-11`).

### 3.3 Audit Line Per Use in the Session Log

Every matched rule attempt emits **one** durable `notice` event (`level: 'detail'`, `audience: 'status'`, `durability: 'durable'`, `body: { t: 'notice', code: 'other', message }`). Because `notice` with `code: 'other'` is already in `HARNESS_BODIES` (`harness/remote/src/filter.ts:140`) and accepted by every host version without `4400 bad ev` (`link.ts:146`), it flows through executor journal (`HX-6`), `filter.ts`, and `SqliteSessionLog` with zero new `BodyType`, zero `EXEC_HOST_FEATURES` negotiation, zero `forHost()` downgrade, and 100% two-slot rollback safety (`TS-7`), while staying quiet at `final` chat tier.

Exact single-line sanitized format:

```text
cred-proxy outcome=<injected|approved|denied|timeout|cancelled|error> rule=<ruleId> secret=<secretName> method=<METHOD> target=<scheme>://<host>[:<port>]<path> [status=<code|->] [requestId=<cred:...>] [reason=<shortCode>]
```

**Strict redaction contract**:
- NEVER contains secret values, rendered header values, request/response headers, request/response bodies, or URL query strings/fragments.
- `<path>` is validated raw path stripped of query/fragment, control-char scrubbed, and capped at 256 characters.
- Unmatched pass-through requests do not touch the secret store and emit no session-log audit line (debug-logged locally on executor stderr only).

---

## 4. Honest Security Model (`docs/CREDENTIAL-PROXY.md`)

Part B adds a dedicated user-facing security page `docs/CREDENTIAL-PROXY.md` (indexed from `docs/README.md` and referenced from `docs/HOSTS.md` and `docs/INVARIANTS.md`) that states plainly:

### What IS Protected
1. **No secret in session env, argv, files, logs, or transcripts**: `env`, `printenv`, crash dumps, session logs, executor journals, and LLM context never contain named secret values.
2. **Host-scoping, SSRF & redirect safety**: Requests to hosts/paths not named by a rule arrive without any injected header; `/forward/` fails closed on unmatched targets; active proxy ports and cloud metadata/link-local ranges are unconditionally blocked (with DNS-rebinding protection via custom `lookup`); unmatched loopback/private-IP passthrough is blocked by default; `3xx` redirects are never followed inside the proxy so injected headers never leak cross-origin.
3. **Host/executor & tenant isolation (`HX-2`, `TN-3`)**: Secret values stay on the machine running the harness; a remote host cannot read secrets or widen proxy rules; untrusted tenants cannot configure host-side credential proxies.
4. **Human-in-the-loop gating (`approval: 'ask'`)**: High-risk credential uses (`RQ-6`) pause for explicit owner approval even on `bypass` turns, failing closed on deny, timeout, client disconnect, cancel, or missing secret.
5. **Instant rotation & revocation**: `aio secret set` and `aio secret rm` apply immediately on the next matched request without restarting sessions.
6. **Per-use auditability**: Every matched attempt is durably recorded in the session log without values or query strings.
7. **OS-enforced isolation when combined with UID/container separation**: Running `aio-exec` under UID A (owning `0700`/`0600` secrets) while confining the harness under UID B or a container without the store mount makes the proxy a hard OS credential boundary (with unmatched private/loopback/metadata passthrough blocked by default so the container cannot pivot into the host's network namespace).

### What IS NOT Protected (Explicit Limits)
1. **Same-UID local file reads**: When the harness runs under the same OS user as `aio-exec` or `aio serve`, a shell command can read `<storeDir>/<name>` (`0600`, same UID), `.env.live`, `<stateDir>` tokens, `~/.ssh`, `~/.aws`, etc. This proxy is **not** a sandbox.
2. **Same-UID OS keychain & CLI credential helpers**: Tools that read the OS keychain or their own dotfile sign-ins directly (`gh`, `aws`, `gcloud`, `git-credential-*`) bypass the proxy completely.
3. **Same-UID loopback access**: Any same-UID process on the machine can connect directly to `http://127.0.0.1:<port>` while the session is live (though one session's proxy will never forward to another session's proxy port).
4. **Direct network bypass**: The proxy is not a firewall; an agent can still open direct `https://`, raw TCP, or SSH connections unless network-isolated by the operator.
5. **Harness's own model sign-in**: `CLAUDE_CONFIG_DIR` / `ANTHROPIC_API_KEY`, `CODEX_HOME` / `OPENAI_API_KEY`, and ACP agent auth remain reachable to the harness so it can talk to its model.
6. **Upstream token reflection**: If a target server echoes the `Authorization` header in its HTTP response body or error text, the agent sees that response.
7. **Transparent `https://` MITM**: Not performed; clients must send plain `http://` via `HTTP_PROXY` (re-originated to `https://` upstream) or `${AIO_CRED_PROXY}/forward/<host[:port]>/<path>`.

---

## 5. What We Will NOT Build Now (Explicit Non-Goals)

1. **Local-CA TLS MITM / `CONNECT` interception** — rejected on complexity, cert-store fragmentation, and model-API breakage grounds (§2.2).
2. **OS Keychain backend** (macOS Keychain / Linux `secret-service` / Windows Credential Manager) — file store with `0700`/`0600` + `O_NOFOLLOW` works identically headless and in containers (§2.6).
3. **Network firewalling, OS sandboxing, UID dropping, or container orchestration** — deployment/OS responsibility (documented honestly in `docs/CREDENTIAL-PROXY.md`).
4. **Wildcard host matching (`*.example.com`) or regex path rules** — explicit exact host + segment-boundary `pathPrefix` keeps matching auditable and prevents subdomain confusion in v1.
5. **`allow_session` / sticky per-session credential grants** — v1 `approval: 'ask'` supports `allow_once` and `deny` only (`allowAlways: false`).
6. **OAuth token refresh / AWS SigV4 / request-body signing / multi-secret composition** — v1 injects one static header from one named secret per matched rule.
7. **Hot-reloading `credentials.rules` mid-session** — secret *values* rotate/revoke live on every request; rule changes take effect on next session open / executor restart (matching `models` and `launchMaterial`).
8. **Remote management of secrets over host/console/RPC** — `aio secret` is strictly local to the machine holding the secrets.
9. **Observed terminal sessions (`mode: 'observe'`)** — cannot inject env vars into already-running hand-started processes.

---

## 6. Non-Overlapping Part Plan

The implementation splits into **two clean, non-overlapping parts** (zero shared files between Part A and Part B after Part A lands, and minimal touch points with concurrent workstreams).

### Part A: Standalone Secret Store, Credential Proxy Engine, `aio secret` CLI Helper, and Unit/HTTP Security Tests

**Boundary rule**: `packages/protocol` is `role: 'core'` (`scripts/boundaries.json:4, 42-46`) — `secret-store.ts` and `cred-proxy.ts` MUST contain zero vendor words (`claude`, `codex`, `acp`, `lark`, `feishu`, `imap`, `smtp`) in identifiers or string literals.

**Files owned by Part A**:
- **New**: `packages/protocol/src/secret-store.ts` — `SecretStore` (`set`, `get`, `list`, `rm`, strict `lstatSync` + current-UID + `0700` dir check before `mkdirSync`, `O_NOFOLLOW` + `fstatSync` `0600` read, `*.tmp`/symlink skip, CRLF/NUL/16 KiB checks, default dir precedence) and `runSecretCli` (stdin-only, TTY `setRawMode` with `Ctrl-C`/`Ctrl-D`/Backspace/paste and guaranteed restoration in `finally`/signal handlers, names only, `--dir`, `--json`).
- **New**: `packages/protocol/src/cred-proxy.ts` — `HarnessCredentialsSchema`, `CredentialRuleSchema`, `validateCredentialsConfig`, process-local `activeProxyPorts` registry, raw `req.url` + `req.rawHeaders` smuggling/traversal/IPv6/port-matrix parser, custom DNS `lookup` SSRF/metadata/private-IP guard, `CredentialProxy` (`127.0.0.1:0`, forward-proxy + rule-only `/forward/<authority>/...`, outbound `Host` rewrite, `Expect` `417`, RFC 6066 IP-literal SNI, single-hop `3xx`, `req.pause()` + `res.on('close')` cancellation, ownership-tracked `ownsRequest`/`hasPending`/`wasAnswered`, sanitized `code: 'other'` `cred-proxy ...` audit formatter), and `wrapSessionWithCredProxy` (owning per-open `ownProcess` disposal, emitting `request.resolved` on `respond()`, dropping colliding harness request IDs).
- **Edit**: `packages/protocol/src/events.ts` — add optional `requireHuman?: boolean` on `request.opened`.
- **Edit**: `packages/protocol/src/index.ts` — export `./secret-store.js` and `./cred-proxy.js`.
- **Regenerated**: `packages/protocol/schema/*.json` via `pnpm schema`.
- **New**: `packages/protocol/test/secret-store.test.ts` — `0700`/`0600` modes, pre-existing dir symlink & file symlink refusal (`lstatSync` + `O_NOFOLLOW`), wrong-UID/group-readable dir refusal, `*.tmp` skip, bad names, CRLF/NUL/size rejection, atomic overwrite, live rotation/revocation, CLI stdin/list/rm never printing values (`#CP-1`).
- **New**: `packages/protocol/test/cred-proxy.test.ts` — real HTTP + HTTPS server tests covering: matched host+path injects header; unmatched host arrives without header (when `allowUnmatchedPrivate: true`); `/forward/` works with Node `fetch()` & `http.get({ agent: false })`, rewrites outbound `Host`, and returns `403` on unmatched targets; Session A → Session B proxy pivot blocked (`403`/`508`); cloud metadata (`169.254.169.254`, `::ffff:169.254.169.254`) & unmatched loopback/private blocked by default (`403`) including via custom DNS `lookup`; `CONNECT`/`TRACE` `405`; `Expect: 100-continue` `417`; duplicate `Host` / duplicate `Content-Length` / `CL+TE` / non-chunked `TE` `400`; raw `..`/`.`/`//`/`%2e`/`%2f`/`%5c`/`%00`/`#` rejected `400` BEFORE `new URL()`; bracketed IPv6 + port-matching matrix; prefix boundary (`/v1/repo` vs `/v1/repos`); `3xx` single-hop verbatim; missing secret fails closed `502`; `approval: 'ask'` allow/deny/timeout(`504` + `request.resolved`)/client-disconnect-cancel/cap(`429`)/no-body-buffering; `profiles` narrowing; audit `code: 'other'` lines never leak secret values or query strings; `wrapSessionWithCredProxy` `ownProcess` disposal & harness `requestId` collision guard (`#CP-1`).

**Part A verification**: `pnpm schema && pnpm --filter @agents-io/protocol build && pnpm --filter @agents-io/protocol test && pnpm boundaries:check`.

### Part B: Executor/Daemon Integration, Ordinary-Request Approval Bridge, CLI Wiring, Real E2E Tests, and Honest Security Docs

**Files owned by Part B** (zero overlap with Part A's new files):
- **Edit**: `packages/session/src/policy.ts` — handle `req.requireHuman === true` before `bypass` in `defaultPolicy.resolve` using `hasOwnerStanding` (owner-only principals; never routes to stranger).
- **Edit**: `packages/session/src/lane.ts` — bypass both `observed` screen-card branches (`:3682-3708`) and allow restart replay (`:3517`) when `b.requireHuman === true`.
- **Edit**: `packages/kernel/src/config.ts` — add optional `credentials` to `InstanceCommon`, validate in `resolveInstance`, and refuse `harnesses.<name>.credentials` for untrusted tenants (`!tenant.local`) in `tenantRefusals` (`TN-3`).
- **Edit**: `packages/kernel/src/gateway.ts` — wire `wrapSessionWithCredProxy` in `InstanceHarness.open()` (including `ownProcess` folding + disposal, `sessionEnv: { refused }` fail-closed, default `storeDir = <dataDir>/secrets`) and explicit `ownerPrincipals()` population when `req.requireHuman === true && fed.kind === 'human' && fed.principals.length === 0 && !hostDenied` in `Gateway.resolve`.
- **Edit**: `packages/console/src/console-config.ts` — strictly anchored `if (rest[0] === 'credentials') return false;` inside `s[0] === 'harnesses' && s.length >= 4` (`console-config.ts:111-122`).
- **Edit**: `harness/remote/src/module.ts` — refuse `credentials` in `remoteHarnessModule.resolve` (`HX-2`).
- **Edit**: `harness/remote/src/feature.ts` — forward `credentials` (with resolved `storeDir`) in `localChildConfig` for `executors.local`.
- **Edit**: `harness/remote/src/session.ts` — track `requireHuman` proxy requests in `RemoteSession` so `requestMeta`, `resolvedEsids`, `effects.resendRespond`, `effects.deny`, and `esid` in `respondBody` work on both driven headless and pane bindings.
- **Edit**: `packages/executor/src/config.ts` — add `'credentials'` to `COMMON_KEYS` / `InstanceEntry`, validate (`mode !== 'observe'`), default `storeDir = <stateDir>/secrets`.
- **Edit**: `packages/executor/src/journal.ts` — record `proxy?: true` on `b.openRequests` entries when `body.t === 'request.opened' && body.requireHuman === true`.
- **Edit**: `packages/executor/src/bindings.ts` — consolidate `withReachEnv` + proxy into unified fail-closed `withSessionEnv`, skip proxy on `reopenPane` `how.follow`, close proxy on every failed open/rebuild/same-instance reopen/`closeLive`/`onClosed`/`stop()`, emit proxy events via live `this.live.get(bid)?.instance`, update `setTurn(c.turnId, run?.profile ?? b.open.run.profile)`, route `HostRuntime.respond` via `live.credProxy.ownsRequest(c.requestId)` before `isPaneOrObserve` (emitting `request.resolved { by: { kind: 'host' } }`), include proxy `openRequests` in `hello`/rebind/orphan-withdrawal on both driven and pane bindings.
- **Edit**: `packages/executor/src/main.ts` — add `dir: { type: 'string' }` to `parseArgs`, allow `--json` for `'secret'`, wire `secret` subcommand in `main()` and `aioLauncher()` (never in `reach-cli.ts`).
- **Edit**: `packages/daemon/src/cli.ts` — wire `aio secret set|list|rm` with documented `--dir` / `$AIO_SECRETS_DIR` / `--config` precedence.
- **New**: `docs/CREDENTIAL-PROXY.md` — honest security page (what is and is not protected, quickstart, client matrix, Codex & pane-restart caveats, UID/container separation guide).
- **Edit**: `docs/README.md`, `docs/HOSTS.md`, `docs/INVARIANTS.md` — index `CREDENTIAL-PROXY.md`, document `credentials` config + `aio secret`, register invariant `CP-1`.
- **Tests**:
  - `packages/session/test/policy.test.ts` — `requireHuman` prevents `bypass` auto-allow, handles `hasOwnerStanding` scheduled wakes, and restricts guest/idle turns to owners (`#CP-1 #RQ-6`).
  - `packages/daemon/test/console.test.ts` — console `GET`/`PUT` round-trip with `harnesses.<name>.credentials` preserves secret names, AND a harness literally named `"credentials"` still redacts `harnesses.credentials.env.*` (`#CP-1`).
  - `packages/daemon/test/config.test.ts` (or tenant/remote config test) — `remoteHarnessModule` refuses `credentials` (`#HX-2 #CP-1`) and `tenantRefusals` refuses `harnesses.<name>.credentials` for non-local tenants (`#TN-3 #CP-1`).
  - **New**: `packages/executor/test/cred-proxy.e2e.test.ts` — **real harness stub (child process executing real HTTP requests via `curl` / Node `fetch` against two real local HTTP servers)** + **real `aio-exec` + real host daemon**:
    1. Off by default: without `credentials`, no proxy starts and no `HTTP_PROXY`/`AIO_CRED_PROXY` is injected.
    2. Secret absent from child `process.env` (verified by stub dumping env); request to rule-matched test server arrives with exact injected header (`Authorization: Bearer <secret>`); request to unmatched host arrives **without** the header (`allowUnmatchedPrivate: true` in test config); audit `notice` (`code: 'other'`, `cred-proxy ...`) logged without secret value or query string.
    3. `approval: 'ask'` rule on an owner `bypass` turn (both with `policy.owners: []` local-only AND with configured owners) opens an ordinary `request.opened` (`kind: 'permissions'`, `RQ-6` `'high'` risk) → visible in `requests.list` → `aio answer` / `resolve` with `allow_once` unblocks and delivers header (and cleanly clears `Journal` `openRequests` via `request.resolved`); second request denied (`deny`) returns `403` and test server receives **zero** requests; `HX-2` check confirming host `open` sending `credentials` is refused `field_refused`.
    4. Live `aio secret set` / `list` / `rm` CLI tests (values via stdin, never printed, immediate rotation & revocation on live session).
    5. In-process daemon harness E2E covering the same allow / unmatched / `approval: 'ask'` / audit guarantees on the host machine.

### Alignment With Concurrent Designs

- **IO Rules ([docs/design/io-rules/README.md](../io-rules/README.md))**: Avoids touching `appointed.ts`, `feed-deliverer.ts`, and `Lane` request scheduling; `requireHuman` flows cleanly through both current `FeedDeliverer` and `IoRuleEngine` because both evaluate standard `request.opened` + `Policy.resolve`.
- **Confirmation gates**: `request.opened.requireHuman` is intentionally general so any confirmation gate can reuse it directly instead of duplicating a `bypass`-override flag.
- **Harness env inheritance ([docs/design/harness-env/README.md](../harness-env/README.md))**: Orthogonal — `inheritEnv` filters the bottom `process.env` layer; `CredentialProxy` injects `{ HTTP_PROXY, http_proxy, AIO_CRED_PROXY }` in the explicit per-session top layer (`args.env` / `ownProcess`), which `inheritEnv` never strips.
- **Multi-tenant & executor updates**: Zero overlap with `tenants.ts`, `listen.ts`, or `serve-keeper.ts`; `tenantRefusals` adds one isolated check in `packages/kernel/src/config.ts`.
