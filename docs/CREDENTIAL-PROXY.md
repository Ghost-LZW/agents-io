# Credential Proxy and Named-Secret Store (`cred-proxy`)

`cred-proxy` keeps external API tokens out of agent session environments, command lines, transcripts, and session logs while still letting agent subprocesses call authenticated HTTP APIs.

> **Off by default**: Nothing starts and no proxy environment variables are added unless a harness instance explicitly defines `credentials`.

---

## 1. How It Works

1. **Machine-local named-secret store (`0700` / `0600`)**:
   - Secrets live on the machine that launches the harness (the daemon host for in-process harnesses and `executors.local`, or the executor machine for remote `aio-exec` harnesses) in an owner-only `0700` directory of `0600` files.
   - `aio secret set|list|rm` reads values strictly from `stdin` (never argv or env) and never prints secret values.
   - Every matched proxy request reads the secret file fresh via `lstatSync` + `O_NOFOLLOW` + `fstatSync` (verifying regular file, current UID, and `0600` or stricter mode), so secret rotation (`aio secret set`) and revocation (`aio secret rm`) take effect immediately without restarting sessions or executors.
2. **Per-session loopback HTTP proxy (`127.0.0.1:0`)**:
   - When an instance has `credentials`, opening a session binds an ephemeral plain-HTTP listener on `127.0.0.1:0` and injects **three** variables into the session child environment:
     - `HTTP_PROXY=http://127.0.0.1:<port>`
     - `http_proxy=http://127.0.0.1:<port>`
     - `AIO_CRED_PROXY=http://127.0.0.1:<port>`
   - `HTTPS_PROXY`, `ALL_PROXY`, `NODE_USE_ENV_PROXY`, and `NO_PROXY` are **not** set, so the harness's own model provider HTTPS calls and local MCP bridges are never intercepted.
   - Requests arrive either via standard forward-proxy (`http://<host>[:port]/path` through `HTTP_PROXY`) or direct re-origination (`${AIO_CRED_PROXY}/forward/<host[:port]>/<path>`).
   - When a rule matches `(host, port, pathPrefix, methods, profiles)`, the proxy strips any client-supplied copy of `rule.header`, renders `rule.template` with the fresh secret, and **re-originates upstream over verified TLS (`https://`, default)** or explicit `http://` (`upstream: 'http'`).
   - Unmatched forward-proxy requests pass through without any injected header (with SSRF, DNS-rebinding, active-proxy-port, cloud-metadata, and default private-IP blocking). Unmatched `/forward/` requests **always fail closed with `403`**.
   - `CONNECT` and `TRACE` are rejected (`405`), `Expect` headers are rejected (`417`), smuggling/raw traversal is rejected before `URL` parsing (`400`), and `3xx` redirects are streamed verbatim without following cross-origin.
3. **Human approval (`approval: 'ask'`)**:
   - Rules with `approval: 'ask'` pause the incoming HTTP stream (`req.pause()`, zero body buffering) and emit an ordinary `request.opened` (`kind: 'permissions'`, `requireHuman: true`, `allowAlways: false`, `defaultDeny: true`, high-risk per `RQ-6`).
   - `requireHuman: true` requests are **never** auto-approved even on `bypass` turns and **never** routed to guests/strangers; they flow through `Policy.resolve`, `IoRuleEngine` / `io.rules`, owner inbox, channels, and `aio requests` / `aio answer`.
   - Denying (`403`), timing out (`504`), or client disconnect / turn cancel / session close (`503`) fails closed.
4. **Sanitized per-use audit**:
   - Every matched attempt emits one durable `notice` event (`code: 'other'`, `level: 'detail'`, `audience: 'status'`) in the session log:
     ```text
     cred-proxy outcome=<injected|approved|denied|timeout|cancelled|error> rule=<ruleId> secret=<secretName> method=<METHOD> target=<scheme>://<host>[:<port>]<path> [status=<code|->] [requestId=<cred:...>] [reason=<shortCode>]
     ```
   - Never contains secret values, rendered headers, request/response bodies, or URL query strings.

---

## 2. Quickstart

### 2.1 Store a Named Secret

Store secrets on the machine running the harness:

```bash
# Daemon host (defaults to <dataDir from aio.config.json>/secrets, or ~/.agents-io/aio/secrets)
printf '%s' "$MY_API_TOKEN" | aio secret set api_token

# Executor machine (defaults to <--state>/secrets or ~/.local/state/aio-exec/secrets)
printf '%s' "$MY_API_TOKEN" | aio exec secret set api_token

# List secret names (never prints values) or remove one
aio secret list --json
aio secret rm api_token
```

Store directory precedence (highest to lowest): `--dir <path>` > `$AIO_SECRETS_DIR` > `<dataDir>/secrets` (daemon) or `<stateDir>/secrets` (executor) > `~/.agents-io/aio/secrets`.

### 2.2 Configure `harnesses.<name>.credentials`

Configure rules on the instance where the harness runs (`aio.config.json` for in-process / `executors.local`, or the executor's `config.json` for remote `aio-exec`):

```json
{
  "harnesses": {
    "claude": {
      "use": "claude-code",
      "credentials": {
        "rules": [
          {
            "id": "api-read",
            "host": "api.example.com",
            "pathPrefix": "/v1/items",
            "methods": ["GET"],
            "header": "Authorization",
            "template": "Bearer {secret}",
            "secret": "api_token",
            "upstream": "https",
            "approval": "never"
          },
          {
            "id": "api-write",
            "host": "api.example.com",
            "pathPrefix": "/v1/items",
            "methods": ["POST", "PATCH", "DELETE"],
            "header": "Authorization",
            "template": "Bearer {secret}",
            "secret": "api_token",
            "approval": "ask",
            "profiles": ["bypass"]
          }
        ]
      }
    }
  }
}
```

> **Authority boundary (`HX-2`, `TN-3`)**: `use: "remote"` harnesses on a host refuse `credentials` — rules must be configured on the executor machine itself. Non-local tenants (`!tenant.local`) cannot configure `harnesses.<name>.credentials`. Console `GET`/`PUT /api/config` preserves `credentials` fields (secret *names*, never values) without false redaction, while continuing to redact `env` maps even on a harness literally named `"credentials"`.

### 2.3 Client Usage Examples

Inside a session with `credentials` configured:

```bash
# curl (uses HTTP_PROXY automatically; send http:// and proxy upgrades to https:// upstream)
curl -sS http://api.example.com/v1/items

# Direct /forward/ form (works from any HTTP client, including Node fetch())
curl -sS "${AIO_CRED_PROXY}/forward/api.example.com/v1/items"
```

```js
// Node.js fetch() / http.get() — use AIO_CRED_PROXY/forward/<host[:port]>/<path>
const res = await fetch(`${process.env.AIO_CRED_PROXY}/forward/api.example.com/v1/items`);
```

---

## 3. Per-Harness & Per-Client Proxy Matrix

### 3.1 Per-Client Behavior (Verified on Node v24.16.0 & `curl`)

| Child Tool / Runtime | `HTTP_PROXY` (`http://host/path`) | `${AIO_CRED_PROXY}/forward/<host[:port]>/path` | Notes |
|---|---|---|---|
| `curl` | **Works** | **Works** | `curl https://...` bypasses (`HTTPS_PROXY` is unset); pass `http://` or use `AIO_CRED_PROXY`. |
| Python `requests` / `urllib` | **Works** | **Works** | Standard `HTTP_PROXY` support for `http://`. |
| Go `net/http` | **Works** | **Works** | Standard `ProxyFromEnvironment` for `http://`. |
| Rust `reqwest` / Ruby `Net::HTTP` | **Works** | **Works** | Standard `HTTP_PROXY` support for `http://`. |
| Node `fetch()` (`v24.16.0`) | **Does not work**: ignored when `NODE_USE_ENV_PROXY` is unset; emits **`CONNECT`** even for `http://` when `NODE_USE_ENV_PROXY=1` (rejected `405`). | **Works natively** | Always use `${AIO_CRED_PROXY}/forward/<host[:port]>/<path>` in Node `fetch()`. |
| Node `http.get()` (`v24.16.0`) | Ignored by default; with `NODE_USE_ENV_PROXY=1` default `globalAgent` works, `{ agent: false }` still bypasses. | **Works natively** (including `{ agent: false }`) | Prefer `${AIO_CRED_PROXY}/forward/...` so clients need no `NODE_USE_ENV_PROXY` flag. |
| `git` / `gh` / `aws` / `gcloud` | `git http://` uses libcurl (`HTTP_PROXY`); HTTPS/SSH/native CLIs bypass by default. | Works when tool accepts a custom HTTP base URL | Dotfile sign-ins and OS keychains bypass the proxy (see §4). |

### 3.2 Per-Harness Delivery & Caveats

| Harness / Mode | Proxy Env Delivery | Operational Caveats |
|---|---|---|
| **Claude Code** (headless) | `HarnessOpenArgs.env` (`sessionEnv: 'open'`) | Inherited by Bash subshells and stdio MCP children; model HTTPS traffic is unaffected. |
| **Codex** (`stdio` / `own-process`) | `ownProcess({ env })` | **Shared `unix` server (`spawn: 'daemon' \| 'none'`) refuses `credentials` fail-closed** because per-session env cannot be isolated on a shared process. Check Codex's `shell_environment_policy` (so `HTTP_PROXY`, `http_proxy`, `AIO_CRED_PROXY` are not stripped) and sandbox network policy (allow loopback `127.0.0.1` if needed). |
| **ACP** (daemon in-process) | `ownProcess({ env })` | `mcp-stdio-bridge.mjs` uses `fetch()` without `NODE_USE_ENV_PROXY` and is unaffected. |
| **JSONL Bridge** | `HarnessOpenArgs.env` over JSONL `open` | Bridge must forward `open.env` to its child process. |
| **Pane** (`herdr` tab) | `LaunchPlan.env` over `0600` `pane.sock` | **Restart caveat**: if `aio-exec` restarts while the terminal process keeps running and later re-attaches via `how.follow`, no new proxy starts because the running terminal process's env is immutable (reopen via `how.again` to bind a fresh proxy). |
| **Observed** (`mode: 'observe'`) | **Refused** (`ConfigError`) | Hand-started processes already have their environment. |

---

## 4. Honest Security Model

### What IS Protected

1. **Secrets stay out of session env, argv, files, logs, and transcripts**: `env`, `printenv`, crash dumps, session logs, executor journals, and LLM context never contain named secret values.
2. **Host/path/method scoping, SSRF, and redirect safety**: Unmatched hosts receive no injected headers; `/forward/` fails closed (`403`) on unmatched requests; active proxy ports (`activeProxyPorts`) and cloud metadata / link-local ranges are unconditionally blocked (including DNS-rebinding checks via custom `lookup`); unmatched private/loopback passthrough is blocked by default (`allowUnmatchedPrivate: false`); `3xx` redirects are never followed inside the proxy.
3. **Executor/host & tenant isolation (`HX-2`, `TN-3`)**: Secret stores and rules stay on the machine running the harness; hosts cannot push `credentials` over `remote` opens, and non-local tenants cannot configure host-side credential proxies.
4. **Human-in-the-loop gating (`approval: 'ask'`)**: High-risk requests (`RQ-6`) require explicit human approval even on `bypass` turns, failing closed on deny, timeout, client disconnect, turn cancel, or missing secret.
5. **Instant rotation & revocation**: `aio secret set` and `aio secret rm` apply on the very next HTTP request.
6. **Hard OS boundary under UID / container separation**: When `aio-exec` runs as UID A (owning the `0700`/`0600` secret store) while the harness runs under an unprivileged UID B or inside a container without the secret directory mounted, the proxy becomes a true OS-enforced credential boundary (with `allowUnmatchedPrivate: false` preventing container-to-host private-IP SSRF).

### What IS NOT Protected (Explicit Limits)

1. **Same-UID local file reads**: If the harness runs under the same OS user as `aio-exec` or `aio serve`, tools run by the agent can read `<storeDir>/<name>` (`0600`, same UID), `.env.live`, tokens, `~/.ssh`, etc. **This proxy is not an OS sandbox.**
2. **Same-UID OS keychain & CLI credential helpers**: Native tools that read `~/.config/gh`, `~/.aws`, `~/.netrc`, or the OS keychain directly bypass the proxy.
3. **Same-UID loopback access**: Any process under the same UID can reach `http://127.0.0.1:<port>` while the session is live (though one session's proxy will never forward to another session's proxy port).
4. **Direct network bypass**: The proxy is not a firewall; an agent can open direct `https://`, raw TCP, or SSH connections unless network-isolated by the operator (e.g., container network namespace or firewall rules permitting only `127.0.0.1`).
5. **Harness's own model sign-in**: `CLAUDE_CONFIG_DIR` / `ANTHROPIC_API_KEY`, `CODEX_HOME` / `OPENAI_API_KEY`, and ACP auth remain reachable to the harness so it can talk to its model.
6. **Upstream token reflection**: If an upstream server echoes the `Authorization` header in its response body or error page, the agent sees that response.
7. **No transparent HTTPS MITM**: Clients must use `http://` via `HTTP_PROXY` or `${AIO_CRED_PROXY}/forward/<host[:port]>/<path>`.
