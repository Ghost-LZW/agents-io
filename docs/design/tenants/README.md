# Tenants in the host, and configuration from a catalog (phase 4)

> Status: increment T1 built (2026-12-05; as built: §14); Stage 0 revision for the smallest agent-tenant set added 2026-12-08 against `b7da3a26` (§15); T2/T3 slices, module-channel safety, agent tenant, and two-slot handover next, T4 and C1–C4 deferred. Design
> written 2026-12-04, revised after review the same day. Written against
> `46daa1c`; every `file:line` below was read then. Nothing was built or run. Builds on
> `docs/design/host-executor/` (phase 2), which reserved this phase in its §11.2 (this design
> supersedes that section, §4.4), and on `docs/design/live-channels/` (decision 10), whose channel
> diff is how catalog changes apply. Standalone first: everything here works with the CLI, a channel
> (lark-bot) and local files; an external catalog service and any display are optional plugins. New
> invariant groups: **TN** (tenants) and **CG** (catalog).

Two things, in this order:

1. **Tenants.** One agents-io host serves several people (a team's shared host): each person's
   channels, sessions, watches, schedules, executors, blobs, records and policy are theirs alone.
   A host used by one person does not notice: it is the one implicit tenant.
2. **Configuration from a catalog.** A tenant's channel settings and a plugin's routing records may
   come from an external catalog service, with secrets sealed to the host so the catalog stores only
   ciphertext. Without a catalog, local files are the catalog.

Decisions in one screen:

1. **One kernel per tenant, one process.** A tenant is a complete agents-io home (its own config,
   SQLite log, blob store, socket, host token) run as its own `Gateway` inside the one daemon. The
   kernel learns almost nothing about tenants: isolation comes from not sharing objects, not from a
   `tenant` column threaded through every table (§2.2).
2. **The default tenant is today's host.** No `tenants` section: nothing changes, not a path, not
   a log line (TN-5). With one, the operator's own home is the default tenant and every other
   tenant is a directory `<dataDir>/tenants/<name>/`.
3. **A tenant's config is data, not code.** On a shared host a tenant may use only module types,
   kinds and features marked `tenantSafe` (no spawning, no listeners, no host sessions), may not name
   host paths or read the process environment, and runs its agents on its own machines through
   executors, which is also where its subscription sign-ins already are. This holds on every path a
   config is resolved: start, live apply, the console's config API, admin contributions (TN-3). The
   operator can lift it per tenant.
4. **Tenant from the credential, never from the request.** A shared executor listener and a shared
   tenant console listener route by a path prefix `/t/<name>/` to that tenant's kernel, which checks
   the credential against its own tables; another tenant's token fails like a wrong one, an unknown
   prefix is 404 (TN-2). The operator's own console stays on its own loopback listener. No wire
   change: both listeners already accept a path prefix.
5. **Standalone CLI and chat:** `aio tenant add|list|stop|start|remove`, and `--tenant <name>` (or
   `AIO_TENANT`) on every other command. A new person gets a claim code (`/claim <code>` to their bot
   makes them its owner) and an executor invite; a console is optional.
6. **One platform account, one tenant, first holder keeps it** (TN-6): the supervisor checks every
   start and every live channel change across tenants.
7. **Catalog source = an optional feature-module seam** (`ModuleManifest.catalogSource`, additive).
   It feeds channel entries; the kernel merges, opens sealed values, applies through the existing
   live channel diff (`gateway.ts:4022`), and keeps a last good copy. Plugin records pass through
   the kernel to the source; the kernel stores none.
8. **Sealed secrets are a config value form, `"sealed:v1:…"`, next to `"env:NAME"`.** HPKE to a
   per-tenant host key; the private key never leaves the tenant directory. The same form works in
   local files (`aio seal`).
9. **Unreachable catalog = last good copy; nothing is removed** until a newer snapshot says so (CG-2).
10. **A catalog configures, it never grants:** owners, identity evidence, policy, bindings,
    harnesses, modules and paths stay local (CG-3).

---

## 0. Requirements and where they are met

| # | Requirement (brief) | Section |
|---|---|---|
| R1 | One host, several tenants; channels, session logs, watches, executors, blobs, records, policy isolated per tenant | §2, §4 |
| R2 | Name and create a tenant without any display: config + CLI + chat, per-tenant owners and channels | §3 |
| R3 | How inputs, routes, session keys, the local socket / host protocol and the console are scoped | §4 |
| R4 | A single-person host: one implicit tenant, nothing changes | §3.5, TN-5 |
| R5 | Migration from today's single-tenant data | §7 |
| R6 | Where tenant scoping goes in the code (file:line), invariants affected | §5, §6 |
| R7 | A catalog source plugin seam (additive) for channel settings and plugin routing records | §8.1-§8.3 |
| R8 | Secrets sealed to the host; the catalog stores ciphertext | §8.4 |
| R9 | Standalone default: local config files | §8.8 |
| R10 | Catalog unreachable: last good copy | §8.6 |
| R11 | Changes apply live where possible | §8.7 |
| R12 | Architecture guard: channel / session host / executor / display ownership unchanged; no scheduling or memory added; protocol changes additive; subscription sign-ins stay on their machine | §2.4, §8.3, §9 |

---

## 1. What exists

Verified at `46daa1c`.

| Aspect | Today | Evidence |
|---|---|---|
| One process, one kernel | `aio serve` loads one config and starts one `Gateway` | `packages/daemon/src/cli.ts:250`, `:258` |
| State per config | data dir, log, socket and blobs all come from one config's `dataDir` (default `~/.agents-io/aio`) | `packages/kernel/src/config.ts:1083`, `:1111-1113` |
| Everything durable in one SQLite file | log, host queue, outbox, records, topics, module tables share the log's connection (RS-9) | `packages/kernel/src/gateway.ts:604-614`, `:637`; `KernelContext.db` `packages/protocol/src/module.ts:786` |
| Per-instance objects, no process globals | blob store, hub, router, records, host blobs, token are fields of the `Gateway`; no module-level mutable state in kernel or session besides a connection counter | `gateway.ts:581`, `:597`, `:610`, `:622`; `packages/kernel/src/local-server.ts:246` |
| Local socket and token | per gateway, token file 0600 next to the socket | `gateway.ts:1223-1227` |
| Console | its own HTTP server; cookie name random per daemon, `Path=/`; CSP `connect-src 'self'`; an `http:` origin of the same host is "self"; login link `/#login=<token>`, valid 5 minutes | `packages/console/src/console.ts:203`, `:230`, `:342`, `:635`, `:279`, `:354`, `:82` |
| Owners | `policy.owners` plus the process env `AGENTS_IO_OWNERS` | `config.ts:441`, `:1086` |
| Secrets in config | `"env:NAME"` from the process env and the env file next to the config; with no env file there, the lookup walks up from the process's cwd | `config.ts:1017-1019`, `:1775`, `:966-968` |
| `env:` in module sections | a module's `resolve` substitutes through the `ResolveContext` it is given (e.g. `native-dispatch`'s `substituteString`) | `packages/native-dispatch/src/module.ts:126`; `config.ts:1034` |
| Live config | the console's config store resolves a document with the process env plus the env file and imports the module files it names; live channel apply and `PUT /api/config` go through it; admin contributions get `process.env` | `packages/console/src/console-config.ts:341`, `:372`; `gateway.ts:968-977`, `:1319`, `:4039`; `console.ts:410` |
| Live channel changes | a diff of resolved entries, only changed channels restart (CF-2), within one kernel; needs `console.liveChannels` and a config store | `gateway.ts:4022`, `:4028`; `docs/design/live-channels/` |
| Start order | modules set up, channels started, socket, console, modules started | `gateway.ts:1197`, `:1220`, `:1223`, `:1231` |
| Executors and tenants | `tenant` column in invites, machines and sessions, always `''`; every query filters on it; one `hostId` per host | `harness/remote/src/tables.ts:15`, `:20-36`; `harness/remote/src/enroll.ts:80`, `:141`; `host.ts:224`; `docs/design/host-executor/README.md` §2.2, §11.2 |
| Executor listener | any prefix before `/executor` is accepted; invite links keep a `publicUrl` prefix; default bind `0.0.0.0:7443`; per-address rate state on the listener | `harness/remote/src/listener.ts:40-41`, `:80-81`, `:109-110`; `packages/protocol/src/exec-wire.ts:150-165`; `harness/remote/src/feature.ts:41`, `:57` |
| Channel types that spawn or listen | `bridge`, `provider` (spawns `command`/`args`/`cwd`/`env`); `http-webhook` and `persona` bind `host`/`port` | `channel/provider/src/module.ts:13-35`; `channel/http-webhook/src/module.ts:106-108`; `channel/persona/src/module.ts:9-11` |
| Feature modules with host power | `native-dispatch` drives the host's native Codex and Claude sessions (`codexPath`, `socketPath`) | `packages/native-dispatch/src/module.ts:182` |
| Several lark bots in one daemon | yes, routed by (channel, account) (decision 8) | `docs/INVARIANTS.md` CF-3, DL-4 |

Conclusion: the kernel is already an object that can be instantiated more than once in a process,
and every piece of per-person state hangs off that object. Tenancy is mostly the daemon starting
more than one, plus the shared front doors (executor listener, tenant console listener, CLI), an
account registry, and a rule for what a tenant's config may say, enforced on every path that
resolves a config, not only at start.

---

## 2. The model

### 2.1 What a tenant is

- A **tenant** is everything of one person (or of one group that shares owners and trusts each
  other fully): their channels, sessions and logs, watches, schedules, executors, blobs, records,
  backends, policy and owners. There are no roles inside a tenant; its owners are its owners, as
  today.
- A tenant has a **name**: `^[a-z0-9][a-z0-9-]{0,31}$`, chosen by the operator (`carol`), unique on
  the host. `default` is reserved. An optional `title` is for lists. A display's own tenant ids map
  to names in the display's plugin; the kernel never sees them.
- The **default tenant** (name `""`, shown `default`) is the operator's: the home the host has
  today. Besides being a tenant it holds the service settings (§2.3): the tenants directory, the
  shared listeners, and which tenants may run harnesses on the host.
- **Nothing crosses tenants** (TN-1). People's agents that should talk to each other do so the way
  agents on two hosts do (the agent mailbox, `docs/design/agent-mailbox/`), through its transport,
  never a shortcut inside the process.

### 2.2 Shape: one kernel per tenant in one process

| Option | What | Verdict |
|---|---|---|
| A. `tenant` everywhere | one `Gateway`; tenant on every input, session key, table row, subscription, callout, console route | Rejected: touches the router, lane, hub, outbox, host queue, records, every module table; one forgotten filter leaks across tenants |
| **B. kernel per tenant (chosen)** | one `Gateway` per tenant directory in the daemon process; a small `Tenants` supervisor in `packages/daemon` starts, stops and lists them and owns the shared listeners and the account registry | Isolation by construction: separate SQLite file, blob dir, socket, token, module instances. Every existing invariant holds per tenant unchanged |
| C. process per tenant | a supervisor spawns `aio serve` per tenant | Kept as the escape hatch (crash or memory isolation): a tenant directory is already a complete home that `aio serve --config` runs alone. Not the default: more processes, ports and moving parts for the common small team |

Trade-off of B: an uncaught exception in one kernel stops the process for every tenant (the service
manager restarts it, RS rules hold per tenant).

### 2.3 Layout

```text
~/.agents-io/aio/                  default tenant, exactly as today
  aio.config.json                  (or wherever --config points; dataDir as today)
  log.sqlite  blobs/  run/aio.sock  run/aio.sock.token
  host.key                         only once `aio seal` or a catalog source first needs it (§8.4)
  tenants/
    accounts.json                  the account registry (TN-6): (type, account) → tenant
    carol/
      aio.config.json              carol's config (§2.5 says what it may contain); "dataDir": "."
      .env.live                    carol's env file (0600, created empty): the only env carol's "env:NAME" reads
      host.key                     carol's sealing keys (0600, §8.4)
      log.sqlite  blobs/  run/aio.sock  run/aio.sock.token
      catalog/last.json            last good catalog snapshot (sealed values stay sealed)
```

A tenant directory is a complete home: `"dataDir": "."` (written by `aio tenant add`) puts its log,
blobs and socket inside it, so `aio serve --config tenants/carol/aio.config.json` and
`aio --tenant carol …` find the same socket with no extra lookup. A tenant's env file is pinned to
its own `.env.live`; the lookup never walks up to another directory's (§5).

Service settings, in the default tenant's config (absent: no tenants, nothing changes):

```jsonc
"tenants": {
  "dir": "tenants",                       // default <dataDir>/tenants
  "local": ["alice"],                     // tenants trusted like the operator: TN-3 lifted (default none)
  "console": { "listen": "127.0.0.1:7465", "origins": [] },  // the tenants' console listener; absent: no tenant console
  "limits": { "sessions": 200, "blobBytes": 2147483648, "machines": 10 },  // per tenant, optional
  "fromCatalog": false                    // let the default tenant's catalog source list tenants (§8.9)
}
```

The shared executor listener is the default tenant's `executors` section as today; tenants are
mounted under `/t/<name>/` on it (§4.4). The tenants' console is a listener of its own that serves
`/t/<name>/` only; the default tenant's console stays where it is, loopback by default (§4.3).

### 2.4 What is shared, what is not

| Thing | Per tenant | Shared |
|---|---|---|
| Channels and their accounts | yes: each tenant runs its own; one platform account (a lark app) belongs to one tenant (TN-6) | the account registry |
| Session log, sessions, lanes, approvals, topics | yes (own SQLite file) | — |
| Watches, schedules, agent contacts | yes (same file; rules see only the tenant's sessions) | — |
| Host queue, backends and their keys, outbox | yes | — |
| Executors: invites, machines, tokens, bindings, `hostId` | yes (own tables in the tenant's own file; the `tenant` column stays `''`) | the listener port and its per-address rate limits |
| Blobs | yes (own dir and limit) | — |
| Module records, `KernelContext.db` | yes | — |
| Policy, owners, identities, bindings | yes (own config) | — |
| Host token, local socket, console sessions and login links | yes | the tenants' console port |
| Host MCP endpoint (loopback, per-binding tokens) | yes (one per kernel) | — |
| Module code and harness/channel kinds | instances per tenant | the imported code (registered by the operator) |
| Process, event loop, service manager, network | — | yes |

The four roles do not move: channels still hold platform connections, the tenant's kernel is the
session host for its sessions, executors drive harnesses on the tenant's machines, and a display
shows and configures through its plugin. agents-io gains no scheduling and no memory.

### 2.5 What a tenant's config may say on a shared host (TN-3)

A tenant's `aio.config.json` has the normal schema. For a tenant not in `tenants.local`, resolving
it refuses, with the key named:

- `modules` entries (code files), `logPath`, `socketPath`, `blobs.dir`, `host.tokenFile`, `models`
  (a model resolver is a host command; added with docs/design/session-placement §2.6 step 2's host
  half), `console` (the supervisor sets what a tenant kernel needs: live channels on, the shared mount), any `cwd`,
  `instructionsFile` or other path the kernel resolves against the host's filesystem; `dataDir`
  other than `"."`;
- any channel type, harness kind or feature module whose module does not declare
  `tenantSafe: true` (additive, default false): a module declares it only if it spawns no process,
  binds no listener, reads no host path and drives nothing of the host's own (its sessions, its
  sign-ins). Built in, `lark-bot`, `mail`, the `remote` harness kind and `executors` declare it;
  `bridge` and `provider` (spawn), `http-webhook` and `persona` (bind a port), every host-run
  harness kind and `native-dispatch` (drives the host's native sessions, i.e. the operator's
  sign-ins) do not;
- in `executors`, `listen` and `publicUrl`: the supervisor sets them (the shared listener and its
  prefix);
- `"env:NAME"` that is not in the tenant's own `.env.live`: the process env is never read for a
  tenant (it holds the operator's secrets), and `AGENTS_IO_OWNERS` adds owners to the default
  tenant only.

**Every resolution path enforces it**, with the tenant context `{name, local}`, the tenant's env
(its `.env.live` only) and no module imports for a non-local tenant:

- start (`loadConfig`, `resolveConfig`), including each module's own `resolve` (its `env:`
  substitution reads the `ResolveContext.env` it is given, so that env is the tenant's);
- the console's config store: live channel apply (`resolveImported`) and `PUT /api/config`
  (`/api/config/validate` too), with the refusal run on the raw document before anything is imported,
  so a refused document is never written;
- admin contributions (`AdminContext.env` is the tenant's env);
- module CLIs run with `--tenant` (they get the tenant's env, not `process.env`).

One line: a tenant in `tenants.local` is trusted with the host like the operator is; there is no OS
sandbox between kernels in one process. One line: a non-local tenant's channels and executors' links
still run inside the host's network (a mail server name may point at a LAN address); a tenant that
must not reach the LAN needs a host of its own or a firewall rule for the service user.

---

## 3. Standalone: creating and using tenants

### 3.1 CLI

| Command | Does |
|---|---|
| `aio tenant add <name> [--title T] [--owner <channel>:<id>]…` | creates `tenants/<name>/` with a minimal config (`dataDir: "."`, no channels, no harnesses but a `remote` default, `executors` on), an empty `.env.live` (0600) and `host.key`; starts the tenant live when the daemon runs (host frame `tenant.apply`, default tenant's token); prints a claim code (§3.4) and, when `tenants.console` is set, a console link valid 7 days |
| `aio tenant list` | name, state (`running`, `stopped`, `failed: <reason>`), owners, channels, machines (approved / away), open sessions, catalog state when a source is configured; `--json` |
| `aio tenant stop\|start <name>` | stops or starts one tenant's kernel; the others go on |
| `aio tenant remove <name> [--purge]` | stops it, releases its accounts (TN-6), moves the directory to `tenants/.removed/<name>-<date>/`; `--purge` deletes it |
| `aio --tenant <name> <any command>` (or `AIO_TENANT`) | every existing command against that tenant: `--config <tenants.dir>/<name>/aio.config.json` with its env file pinned, hence its socket and token (`aio --tenant carol sessions`, `aio --tenant carol executor invite laptop`, `aio --tenant carol executor approve laptop`) |
| `aio --tenant <name> console-link [--ttl 7d]` | a fresh tenant console link `…/t/<name>/#login=<token>`, single use; `--ttl` (default 5 min as today, at most 7 days) for a link handed to another person |
| `aio [--tenant <name>] owners [recent\|add <channel>:<id>\|claim]` | `recent`: the senders of the last direct messages to the tenant's bots (the console's "This is me" list); `add`: writes `policy.owners` and restarts that tenant's kernel; `claim`: a fresh claim code |

The global `--tenant` replaces host-executor §4.1's `aio executor invite --tenant T` (same meaning:
the tenant now comes from the socket the command reaches). The tenants directory is found from the
default tenant's config (`--config`, `$AIO_CONFIG`, as today).

Who runs these: whoever runs `aio` on the host as the service's OS user, the operator. Tenants'
people never need a shell there.

### 3.2 A new person, end to end

Chat and CLI only:

1. Operator: `aio tenant add carol` → prints a claim code. The operator puts carol's bot into
   `tenants/carol/` (its entry in `aio.config.json`, its secret in `.env.live`, as on any host today)
   and runs `aio --tenant carol executor invite laptop`; sends carol the code and the invite link.
2. Carol DMs her bot `/claim <code>` → she is the tenant's owner (§3.4).
3. On her laptop: `aio-exec join <link>`; the approve card comes to her in chat, she taps it. Her
   harnesses and sign-ins stay on her laptop.
4. Carol messages her bot. The turn runs on her laptop.

With the tenants' console (`tenants.console` set), step 1 also prints a link
`https://host:7465/t/carol/#login=…`, and carol does the rest there, in three cards: **Add a bot**
(the existing lark-bot provisioning, writing into `tenants/carol/` and its `.env.live`; the channel
starts live), **Add a machine** (an invite link and one approve tap), **This is me** (the senders of
the last direct messages to her bot, each with a button; the tap writes `policy.owners` and restarts
carol's kernel only). Behind a TLS proxy, the tenants' console takes `https://<its Host>` as its own
origin too (today only `http:` is, `console.ts:279`); other front-end origins go in
`tenants.console.origins`.

With a display that has a catalog (§8), step 2a (the bot) comes from it instead; owners never do
(CG-3).

### 3.3 Per-tenant owners and channels

Owners, identities, bindings, agents and channels are written in the tenant's own config, by
`/claim`, by the tenant console, by `aio --tenant carol …` commands, or by hand. Each tenant's owners
are owners of that tenant only: an owner of `carol` sending to alice's bot is a stranger there.

### 3.4 Chat

Two additive kernel commands, registered only in named tenants' kernels (a host without tenants,
and the default tenant, keep today's `/help`, TN-5):

- `/claim <code>` (direct message only): with a valid claim code of this tenant (single use,
  7 days, from `aio tenant add` or `aio --tenant <name> owners claim`), adds the sender to
  `policy.owners` and restarts that tenant's kernel. A wrong or used code answers "not a valid
  code"; past 5 tries per sender per hour, tries are ignored.
- `/console` (owner, direct message only, only when `tenants.console` is set): replies with a fresh
  console link of the tenant whose bot received it.

### 3.5 A single-person host

No `tenants` section: `aio serve` starts one kernel exactly as today; paths, socket, console URL, log
lines, `/help` and the output of existing commands are unchanged (TN-5). No `host.key` is made until
`aio seal` or a catalog source asks for one. `aio tenant list` prints the default tenant only.
Adding the first tenant later changes nothing for the default one.

---

## 4. Scoping, piece by piece

### 4.1 Inputs, routes, session keys

- Inputs enter through a channel, and a channel belongs to one tenant, so every input is born in
  one tenant's kernel: its router, binding table, watches and identities are the tenant's own.
- Session keys are not prefixed. They never meet outside their kernel: the CLI, the console and a
  host connection all reach one tenant. The daemon's log lines carry the tenant (`[aio carol] …`,
  a prefix the supervisor gives each kernel's logger), and a display plugin runs per tenant, so it
  knows whose sessions it shows.
- Agent-to-agent messages, watches and `send_message` destinations resolve within the tenant; a
  session key of another tenant is simply unknown (FC rules answer as for any unknown key).

### 4.2 Local socket and host protocol

- Each tenant has its own socket (`tenants/<name>/run/aio.sock`) and host token; HQ-6 (one host at a
  time) and HQ-7 (token file 0600) hold per tenant.
- `host.hello`'s result gains `tenant?: string` (additive; absent for the default tenant and for a
  standalone home) so a host can show where it is.
- In-agent `aio` is not available for remote bindings (host-executor §10); when it is added, it goes
  through that tenant's relay, so it reaches that tenant only.

### 4.3 Console

- The default tenant's console is unchanged: its own listener, loopback by default, `Path=/`.
- The tenants' console (`tenants.console`) is one more listener that serves `/t/<name>/…` only,
  handed to that tenant's console handlers with the prefix stripped; `/` and an unknown prefix are
  404, a stopped tenant's 503. So the operator's console never becomes remote because tenants need
  one, and the operator's cookie is never sent to a tenant's pages.
- Each tenant's console has its own login links, sessions and cookie (name random per kernel;
  `Path=/t/<name>/`). A credential of one tenant presented under another's prefix is checked by the
  other kernel and fails as unknown (TN-2).
- The `/ws` host and backend connections work the same under the prefix.
- One line: tenants share one browser origin; the console pages are the kernel's own (tenants load no
  code, TN-3), and per-tenant hostnames in front of the listener remove even that sharing.

### 4.4 Executors

- One listener (the default tenant's `executors.listen`); each tenant's `executors` module mounts
  under `/t/<name>/` (`KernelContext.http.mount`), and its `publicUrl` is the service's plus that
  prefix, set by the supervisor, so invite links and `wsUrl` carry it with no wire change (the
  listener and the link parser already keep a prefix).
- The mux answers 404 for an unknown `/t/<name>/` and 503 for a stopped tenant, and never hands such
  a request to the default tenant (which keeps `/executor…` without a prefix). The per-address rate
  state (`failures`, `upgrading`) is the shared listener's, across tenants.
- The machine token is checked by the tenant kernel whose prefix the connection used; a machine of
  tenant A dialing B's path gets 401 (HX-1 per tenant).
- The `tenant` column stays `''` (`harness/remote/src/tables.ts:15` unchanged): each tenant's tables
  are in its own file already, and a tenant directory moved to a host of its own keeps its machines
  and bindings.
- One `hostId` per tenant (already "one per host (tenant)"). An executor serving a person in two
  teams joins two hosts; its state is per `hostId` already.
- Approve cards go to the tenant's owners, because the tenant's kernel sends them through the
  tenant's channels. **This supersedes host-executor §11.2** on two points: the tenant comes from the
  path prefix (then the token is checked by that tenant only), not from the token on a tenant-blind
  listener; and the operator may also approve (`aio --tenant carol executor approve`). One line: the
  operator holds the host and every tenant's files anyway.

### 4.5 Blobs, records, database

Each tenant's blob store, uploads, module records and `KernelContext.db` are in its own directory
and file. Limits (`tenants.limits`) are given to each tenant's kernel by the supervisor and checked
where the thing is made: open sessions at session creation, total blob bytes at blob put
(`blobs.maxBytes` stays per blob), approved machines at executor approve (an `executors` setting the
supervisor sets). Over a limit the new thing is refused with a reason; nothing existing is dropped.

### 4.6 Policy, env, owners

Per tenant config (§2.5). Defaults are the kernel's defaults, so an empty tenant config is a
working tenant once it has a channel, an owner and a machine.

### 4.7 Start, stop, failure

- `aio serve` starts the default tenant, then each tenant in name order; one that fails to resolve
  or start is `failed: <reason>` in `aio tenant list` and the log, and the others run (TN-4).
- Stop is per kernel (RS-8 bound per kernel, all stopped in parallel on SIGTERM).
- `tenant.apply <name>` (default tenant's host token only) re-reads a tenant directory: start a
  new one, restart one whose non-channel config changed, live-apply channels otherwise.

---

## 5. Where the code changes

| Where | Today | Change |
|---|---|---|
| `packages/daemon/src/cli.ts:250` `serve` | one `Gateway.start` | `Tenants` supervisor (new `packages/daemon/src/tenants.ts`): the default kernel, then one per tenant dir; signal handlers stop all; owns the shared executor mux, the tenants' console listener and `accounts.json` |
| `packages/daemon/src/cli.ts:957` `COMMANDS` | — | `tenant`, `owners`, `seal`, `key`; global `--tenant` / `AIO_TENANT` = that tenant's `--config` and pinned env file |
| `cli.ts:202` `socketOf`; `:965`, `:995`, `:1036` module and kind CLIs | `process.env`, the config's socket | with `--tenant`: the tenant's config and socket; for a non-local tenant its env, not `process.env` |
| `packages/kernel/src/config.ts:966-968` `findEnvFile` | walks up from cwd when the config's dir has none | `LoadOptions.tenant` pins `envFile` to the tenant's `.env.live`, never walks |
| `config.ts:1013` `loadConfig` | process env + env file | `LoadOptions.tenant`: env from the tenant's `.env.live` only (`:1017-1019`) |
| `config.ts:1071` `resolveConfig`, `:1034` `ResolveContext` | — | `ResolveContext.tenant` `{ name, local }`; TN-3 refusals on the raw document; modules' `resolve` get the tenant env; `AGENTS_IO_OWNERS` default tenant only (`:1086`) |
| `config.ts:1756` `resolveChannels`, `:1775` `substituteEnv`, and modules' substitution | `env:` refs | `sealed:` refs opened with the tenant key (§8.4); catalog entries merged (§8.5) |
| `packages/kernel/src/console-host.ts:97` `ConfigStoreOptions`; `packages/console/src/console-config.ts:341`, `:372` | process env + env file; imports the document's modules | `tenant?: {name, local}`; env = the tenant's env only; TN-3 on the raw document before any import, in `resolveImported`, `validate` and `put` (`console.ts:410`) |
| `gateway.ts:968-977` config store; `:1319` `AdminContext.env` | `importModules`; `process.env` | no `importModules` for a non-local tenant; `AdminContext.env` = the tenant env |
| `packages/kernel/src/gateway.ts:1197-1220` `start` | modules set up, then channels | the catalog source built before modules are set up; after setup, before `startChannels`: its first snapshot (bounded wait) or the last good copy |
| `gateway.ts:4022`, `:4028` `applyChannels` | only with `console.liveChannels` and a config store; diff within one kernel | also callable with a channel list from the catalog merge (same diff, same serialisation); new channels' accounts claimed through `GatewayOptions.claimAccounts` (the supervisor's registry) before they start |
| `gateway.ts:1223` socket, `:1250` `startConsole` | own listeners | console: `attach(mux, prefix)` instead of `listen()` when the supervisor passes the tenants' mux |
| `packages/console/src/console.ts:230`, `:342`, `:279` | own server, `Path=/`, `http:` self only | handlers mountable under a prefix; cookie path per prefix; the tenants' listener takes `https://<Host>` as self |
| `harness/remote/src/feature.ts:26-41`, `:57`; `listener.ts:40-41`, `:54` | own server, default `0.0.0.0:7443`, own rate state | mount on the shared executor listener when given, with its shared rate state; `listen` and `publicUrl` from the supervisor for tenants |
| session creation, blob put, executor approve | — | the per-tenant limits of §4.5 |
| `packages/protocol/src/module.ts:705` `KernelContext` | — | `catalog?` (§8.3); `http?.mount` for shared listeners (additive) |
| `module.ts:506` `ModuleManifest` | — | `catalogSource?` (§8.1); `tenantSafe?` |
| `packages/protocol/src/channel-module.ts:117` `ChannelModule` | — | `tenantSafe?: boolean` (default false); `HarnessModule.tenantSafe?` likewise |
| `packages/protocol/src/host.ts` | — | `HostHelloResult.tenant?`; frames `tenant.apply`, `tenant.list` (default tenant's host token), `owners.recent` |
| `packages/kernel/src/commands.ts:21` | — | `/claim`, `/console`, in named tenants' kernels only |

Unchanged: session (`packages/session`), lanes, router, outbox, host queue, `records.ts`, all
channel and harness adapters (apart from the `tenantSafe` flag on their modules), the executor
(`packages/executor`), `exec-wire.ts` and the executor tables.

---

## 6. Invariants

Affected, each holding **per tenant** with its wording unchanged: RS-9 (persistence in one SQLite
file: one per tenant), HQ-6, HQ-7, PB-1..PB-8, LN-1, HX-1..HX-8, SE-2 (all files belong to the
service's OS user, which tenants have no shell as), SE-3 (the default tenant's console keeps its
loopback default; the tenants' console is a separate listener with the same credentials rules),
CF-3 (checked across tenants, TN-6), CF-4 (a bad tenant config fails that tenant only, TN-4), ID-4
(evidence never from a catalog, CG-3).

New, tenants:

- **TN-1 Nothing crosses tenants.** Every input, event, session, watch, schedule, blob, record,
  delivery, approval and executor link belongs to one tenant; a tenant's kernel holds no reference
  to another's objects (separate file, directory, socket, token).
- **TN-2 The tenant comes from where the credential is checked, never from a parameter.** A
  console or executor credential is checked only by the kernel of the prefix it arrived under; one
  of another tenant fails exactly as an unknown one; an unknown or stopped prefix is never handed to
  another tenant.
- **TN-3 A shared host runs no tenant code.** For a tenant not in `tenants.local`, every path that
  resolves its config (start, live apply, the console's config API, admin contributions, module
  CLIs) refuses modules, host paths, types and kinds not marked `tenantSafe`, and reads no process
  env and no env file but the tenant's own.
- **TN-4 One tenant's failure is its own.** A config error, start failure, stop or limit of one
  tenant leaves the others running and unchanged.
- **TN-5 Without tenants nothing changes.** Paths, files, behaviour, `/help`, the output of existing
  commands and the wire are those of a single-tenant host.
- **TN-6 A platform account belongs to one tenant, and its holder keeps it.** Every channel start,
  at boot and live (a console card, a catalog merge), claims its `(type, account)` in the
  supervisor's registry; a claim held by another tenant is refused for the newcomer only, with
  "account held by another tenant". A claim is released when its holder removes the channel or is
  removed.

---

## 7. Migration

- **An existing host is the default tenant, without migration.** Its data, socket, token, console
  URL and executor rows stay where they are.
- **Turning a personal host into a team host** = a `tenants` section and `aio tenant add` for each
  other person. The operator's own sessions stay in the default tenant; at the first start with
  tenants, the default tenant starts first, so its channels' accounts are claimed first (TN-6).
- **Moving a tenant to its own machine**: `aio tenant stop carol`, copy `tenants/carol/`, run
  `aio serve --config …/carol/aio.config.json` there (TN-3 does not apply to a host's own default
  tenant; `dataDir: "."` keeps the copied data). Machines and bindings are kept (their rows are
  `''`); carol's executors need only the new address (`aio-exec` re-join, host-executor §4.6 keeps
  the machine id).
- **Moving the operator's own data out of the default tenant** into a named one is not offered
  (§12, decision 3).
- **Schema**: no change to any table.

---

## 8. Configuration from a catalog

### 8.1 The seam

A feature module may provide one catalog source (additive manifest field). At most one module per
tenant provides it; two is a config error. The source's module is a plugin; agents-io's core ships
none (a file-backed one is in `packages/testkit` for tests).

```ts
interface ModuleManifest<C> {
  // …
  readonly catalogSource?: (ctx: KernelContext, settings: C) => CatalogSource;
}

interface CatalogSource {
  /** Publish the tenant's sealing public key where sealers find it (called at start and on rotation). */
  publishKey?(key: { kid: string; publicKey: string }): Promise<void>;
  /** Channel snapshots as they come; the first as soon as it is read. The kernel holds the last one. */
  watch(onSnapshot: (s: CatalogSnapshot) => void, onState: (s: CatalogState) => void): () => void;
  /** A module's records (§8.3); absent: the source carries no records. */
  records?(ns: string): CatalogRecords;
  close(): Promise<void>;
}

interface CatalogSnapshot {
  revision: string;                              // opaque; equal means unchanged
  channels: ChannelEntry[];                      // the config schema's entries; credentials as "sealed:v1:…"
  tenants?: { name: string; title?: string }[];  // default tenant's source only, with tenants.fromCatalog (§8.9)
}
type CatalogState = { reachable: true } | { reachable: false; reason: string };
```

The source's own settings (the catalog's URL, its credential to it) are local: the tenant's config
section for that module, with `env:` or `sealed:` values. Pairing with the catalog is the module's
own CLI command (`ModuleManifest.cli`, e.g. `aio --tenant carol catalog connect <link>`): the
`catalog` command namespace belongs to the plugin, the core adds no flow for it. The kernel builds
the source before other modules are set up, so `ctx.catalog` is there for them.

### 8.2 What may come from a catalog, what may not (CG-3)

| From the catalog | Local only |
|---|---|
| channel entries of types with `tenantSafe: true` (lark-bot, mail; not `bridge`, `provider`, `http-webhook`, `persona`), without `evidence`, every credential field sealed | owners, identities, `evidence`, policy, bindings, watches allowlist, agent contacts |
| records, by namespace, for the module owning the namespace (§8.3) | harnesses, agents, presets, modules, paths, `console`, `executors`, backends and their keys |

One flag serves both TN-3 and CG-3: a type a non-local tenant may not configure is not configurable
from a catalog either, in any tenant. A credential field (as the channel registry marks it) holding a
plaintext or `env:` value in a catalog entry is refused (CG-1). A catalog configures where messages
come from and plugin data; it never changes who is trusted. One line: someone who controls the
catalog can add or stop a tenant's channels (they cannot read its secrets or make anyone an owner).

### 8.3 Plugin routing records

- A record is `{key, type?, data, revision, expiresAt?}` in a namespace = the module id. The kernel
  never reads `data` (CG-6); the module that owns the namespace interprets it, and acts only through
  the seams it already has (a route callout answer, `SessionLaunch.machine`, topics, its own tables).
  Example: the dispatch records of `docs/design/waited-on/`, or a frontend plugin's "this
  conversation is that session on that machine".
- `KernelContext.catalog` (additive, present only when the tenant's source has `records`) is
  `source.records(module.id)`: `get(key)`, `list(prefix?)`, `put(key, {type, data, expiresAt?},
  {base?})`, `delete(key)`, `on(changes => …)`, `state()`. The kernel only scopes the namespace; it
  stores nothing.
- **The source owns storage and sync.** Its contract, tested by the testkit's source conformance:
  reads served from its local copy (in its module tables, `ctx.db`) while the catalog is away; writes
  visible at once and sent in order, at least once, without duplicates; a conflict takes the
  catalog's copy and tells the module through `on`; expired records never returned; the catalog's
  limits apply and a write past them is refused.
- **Without a source**, `ctx.catalog` is absent and a module keeps its state in its own tables as
  today. One line: a plugin that reads records must handle `ctx.catalog` absent.
- Why this is not memory: records are another system's configuration, held by that system's plugin;
  the kernel keeps none of it, and nothing in them reaches a model unless the owning module puts it
  there.

### 8.4 Sealed secrets

- **Keys.** `host.key` (0600): a list of X25519 key pairs `{kid, created, private}`, the newest
  first. A named tenant's is generated with the tenant; the default tenant's is
  `<dataDir>/host.key`, generated on the first `aio seal` or the first start of a catalog source.
  `kid` = the first 16 base32 characters of SHA-256(public key). The private key never leaves the
  file; the public key is published through `publishKey` (no user step) and printed by
  `aio [--tenant carol] key`.
- **Format.** `"sealed:v1:<kid>:<base64url(enc ‖ ciphertext)>"`: HPKE (RFC 9180) base mode,
  DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, AES-256-GCM; `info` = `"agents-io sealed v1 " + kid`,
  empty `aad`; plaintext at most 8 KiB. Standard and buildable from `node:crypto` primitives or any
  HPKE library (a browser can seal too); the RFC's test vectors are in the tests.
- **Where it is opened.** Wherever `env:` is substituted: `substituteEnv` (`config.ts:1775`) and the
  substitution a module's `resolve` is given. Any string value that may hold `"env:NAME"` may hold
  `"sealed:…"`, and every rule for `env:` values applies (child processes get the variable, never
  the value; refused where `env:` is). A value that does not open (unknown `kid`, bad tag) makes that
  channel unusable with `<field>: sealed value does not open (key <kid>)`, never more (CG-1).
- **Plaintext exists only in the kernel's memory and in the adapter that uses it.** The catalog,
  the last good copy, logs, `aio tenant list`, the console's config view and explain hold the
  sealed form (CG-1).
- **Rotation.** `aio [--tenant carol] key rotate` adds a new pair and publishes it; old private keys
  stay until `aio key prune`, which refuses while any value in the last snapshot or the files still
  names them.
- One line: sealing protects against the catalog, the display and the network, not against the
  host's operator, who holds the key as they hold `.env.live` today. A person who does not want the
  operator to have a credential keeps that channel on a host of their own.

### 8.5 Merging with local config

- Effective channels = local file entries, then catalog entries whose `(type, account)` no local
  entry has; a duplicate is a warning naming both, and the local one wins (CG-5).
- TN-6 and CF-3 are checked on the merged list through the account registry; a catalog entry that
  would break them is dropped with a warning, the rest apply.
- The console's config view shows catalog entries read-only, marked as from the catalog.

### 8.6 When the catalog is unreachable

- **At start:** wait for the first snapshot at most `catalog.startWaitMs` (default 3000); else use
  `catalog/last.json`; else start with local entries only. Start is never blocked or failed by the
  catalog (like CF-1 for bridges).
- **Later:** the kernel keeps running what it has; status says `catalog: unreachable since <time>
  (<reason>), revision <r>`; record writes wait in the source; reads serve its local copy.
- **Nothing is removed for being unreachable** (CG-2): a channel or record that came from the
  catalog changes or stops only because a newer snapshot says so.
- **The last good copy** is written (temp file, rename, 0600) after a snapshot has been applied;
  it holds the snapshot exactly as received (sealed values sealed). A snapshot that does not
  resolve (schema errors, an unknown channel type) is not applied at all and not saved; the
  previous one stays, and the status names the first errors (CG-4).
- Without a source there is no `catalog:` status line and no `GET /api/catalog` (404), TN-5.

### 8.7 How changes apply

| Change | Applies |
|---|---|
| Channel added, changed (incl. a re-sealed secret), removed | live, through `applyChannels`' diff: only those channels restart (CF-2), whatever `console.liveChannels` says (catalog changes always apply live) |
| Record put or deleted | live: the module's `on` callback, in the source's order |
| Sealing key rotated | live: new values open with the new key, old ones with the old |
| Source settings in the tenant config | restart of that tenant's kernel (`tenant.apply`) |

### 8.8 Standalone default

No catalog module: channels come from the tenant's config file and `.env.live` as today, modules
keep records in their own tables, and `"sealed:…"` values still work in files:
`aio [--tenant carol] seal` (reads stdin, prints the sealed value for that tenant's newest key) lets
a config file be shared or committed without its secrets.

### 8.9 Later: tenants listed by a catalog

With `tenants.fromCatalog: true` in the default tenant's config (the operator's opt-in), the default
tenant's source may also list tenants (`CatalogSnapshot.tenants`); the supervisor then creates and
stops tenant directories live, as `aio tenant add|stop` would. Ignored otherwise. Not in the first
increments. One line: with it on, whoever controls the operator's catalog decides how many tenants
use the host's resources (within `tenants.limits` each); it still grants nothing inside a tenant.

### 8.10 Invariants, catalog

- **CG-1 Plaintext secrets only in memory.** Sealed values are opened only in the kernel; the
  catalog, the last good copy, logs, status, explain and the console hold the sealed form; a
  catalog entry with an unsealed credential field is refused; an open failure names the field and
  the key id, never content.
- **CG-2 Unreachable is not empty.** Only a newer applied snapshot changes or removes what a
  catalog configured.
- **CG-3 A catalog configures, it never grants.** Owners, identities, evidence, policy, bindings,
  harnesses, modules and paths never come from it; channel types without `tenantSafe` are refused.
- **CG-4 All or nothing per snapshot, then only what changed.** A snapshot that does not resolve
  is not applied; one that does applies through the channel diff.
- **CG-5 Local wins.** A local entry for the same `(type, account)` wins over a catalog entry.
- **CG-6 Records are opaque and namespaced.** The kernel never reads or stores `data`; a module
  reads and writes only its own namespace; the source delivers writes in order, at least once,
  without duplicates.

---

## 9. Protocol and seam changes (all additive)

- `KernelContext.catalog?`, `KernelContext.http?.mount`; `ModuleManifest.catalogSource?`,
  `ModuleManifest.tenantSafe?`; `ChannelModule.tenantSafe?`; `HarnessModule.tenantSafe?`;
  `ConfigStoreOptions.tenant?`; `ResolveContext.tenant?`; `LoadOptions.tenant?`;
  `GatewayOptions.claimAccounts?`.
- `HostHelloResult.tenant?`; host frames `tenant.list`, `tenant.apply` (feature `tenants`, default
  tenant's host token), `owners.recent`.
- Config: `tenants` section (default tenant), `catalog.startWaitMs`, the `"sealed:v1:…"` value form.
- Console API: the tenants' listener with its `/t/<name>/` prefix; `GET /api/catalog` (state,
  revision, key ids, never values) only when a source is configured.
- Chat: `/claim`, `/console` in named tenants.
- Documented in `docs/HOSTS.md`, `docs/CHANNELS.md`, `docs/INVARIANTS.md` (TN, CG) with their
  increments; host-executor §11.2 gets a pointer here. `exec-wire.ts` and the executor do not change.

---

## 10. Increments

Each ships alone; tests run in hosted CI.

1. **T1 Supervisor and tenant directories.** `Tenants` in `packages/daemon`, `aio tenant
   add|list|stop|start|remove`, `--tenant`/`AIO_TENANT`, tenant homes with `dataDir: "."` and a
   pinned `.env.live`, `tenantSafe` on the built-in modules, TN-3 on every resolution path (start,
   config store, admin env, module CLIs), the account registry (TN-6). Tenants use harnesses only
   when in `tenants.local`. Done when two tenants with their own bots run in one process,
   `aio --tenant` reaches each, the §11 refusals hold, and the default tenant's paths and output are
   byte-identical to before (TN-5).
2. **T2 Executors and owners without a display.** The shared executor mux (`/t/<name>/`, 404/503,
   shared rate state, `publicUrl` from the supervisor), `/claim` and `aio owners`. Done when a new
   person goes from `aio tenant add` to a turn on their laptop with CLI and chat only (§3.2).
3. **T3 Tenants' console.** The `tenants.console` listener, prefixed cookies, `https` self origin,
   `console-link --ttl`, the three cards, `/console`.
4. **T4 Limits and status.** `tenants.limits` at their hooks, per-tenant status in `aio tenant list`
   and the default console, TN-4 under injected failures.
5. **C1 Sealed values, standalone.** `host.key` (lazy for the default tenant), `sealed:` resolution
   everywhere `env:` is, `aio seal`, `aio key [rotate|prune]`. Works on a single-person host.
6. **C2 Catalog source seam.** `catalogSource`, channel snapshots, merge, the unsealed-credential
   refusal, start wait, last good copy, live apply through the diff and the account registry,
   `GET /api/catalog` when configured; a file-backed test source in `packages/testkit`.
7. **C3 Records.** `CatalogSource.records`, `KernelContext.catalog` as a namespaced pass-through,
   the source conformance tests (order, no duplicates, conflict, expiry, limits) in `packages/testkit`.
8. **C4 (later)** tenants listed by the operator's source with `tenants.fromCatalog` (§8.9).

---

## 11. Tests

| Area | Tests (tags) |
|---|---|
| Isolation | two tenants in one process: inputs, sessions, watches, schedules, blobs, records and backends of one are invisible to the other through socket, console, host frames and module views (#TN-1) |
| Credentials | tenant A's host token, console cookie, login link and machine token under B's prefix answer as unknown; an unknown prefix is 404 and a stopped one 503 on both listeners, never the default tenant's; the tenants' console has no `/` (#TN-2 #HX-1) |
| Config refusals | each TN-3 key refused with its name; `bridge`, `provider`, `http-webhook`, `persona`, a host-run harness kind, `native-dispatch` and an unmarked third-party module refused; `executors.listen` refused; `env:` of a process variable refused; `tenants.local` lifts it (#TN-3) |
| Live paths | `PUT /api/config` (and validate) with `"env:<operator variable>"` in a channel field, or a `modules` entry, refused and the file not written; live apply never imports a module file; `AdminContext.env` holds no process variable; a tenant without `.env.live` never reads one from a parent directory (#TN-3) |
| Failure | a tenant with a bad config or a throwing channel start is `failed`, the others serve; stop of one leaves others (#TN-4) |
| Unchanged | golden paths, files (no `host.key`), socket, console URL, `/help` and existing CLI output of a single-tenant host before and after (#TN-5) |
| Accounts | the same lark app id in two tenants: at boot, by a live console add and from a catalog, the holder keeps running and the newcomer is refused; release on removal (#TN-6 #CF-3) |
| Owners | `/claim` with a valid code adds the sender once; a used, wrong or other tenant's code does nothing; `aio owners add` restarts only that tenant |
| Sealing | RFC 9180 vectors; round trip; wrong `kid` / tag names field and key only; sealed values in a child's env and in module sections follow the `env:` rules; no plaintext in logs, last good copy, status, console (#CG-1 #SE-1) |
| Unreachable | start with no source, with a last good copy, with neither; source going away keeps channels and records; a newer snapshot removes (#CG-2) |
| Grants | snapshots carrying evidence, owners, bindings, a `bridge` or `http-webhook` channel, or a plaintext credential are refused (#CG-3 #CG-1) |
| Apply | a bad snapshot leaves the previous one running; a changed secret restarts that channel only (#CG-4 #CF-2) |
| Merge | local entry wins with a warning (#CG-5) |
| Records | namespace isolation; source conformance: order and no duplicates across restart, conflict takes the catalog's copy, expiry, limits; `ctx.catalog` absent without a source (#CG-6) |
| Executors | an executor joined to two tenants on one host keeps two `hostId`s and never sees the other's bindings; a tenant directory moved and served alone keeps its machines (#TN-1 #HX-3) |

---

## 12. Decisions for the owner

Only these need the owner; everything else follows the direction above.

1. **Shape B (kernel per tenant in one process)** over A and C (§2.2). Trade-off: one crash stops
   all tenants until restart.
2. **Tenants run no harness on a shared host by default** (TN-3); the operator opts a tenant in
   with `tenants.local`. Trade-off: a tenant needs a machine of their own with `aio-exec` before
   its first turn.
3. **No move of the operator's existing data out of the default tenant** (§7). Trade-off: on a
   team host the operator's own sessions live in the tenant that also holds service settings.

## 13. Trade-offs, one line each

- One process: one kernel's crash restarts every tenant; process per tenant remains possible.
- Sealing does not hide secrets from the host's operator.
- Whoever controls the catalog can add or stop a tenant's channels, not read secrets or grant trust.
- A snapshot is applied whole or not at all: one bad entry holds back the others until fixed.
- Owners still apply on a kernel restart (of that tenant only), as today.
- Tenants in `tenants.local` share the host's OS user with everyone: no sandbox between kernels.
- Non-local tenants still reach the host's network (loopback and LAN) through their channels.
- `tenantSafe` defaults to false: a third-party module is unusable by tenants until its author marks it.
- The first holder of a platform account keeps it; a dispute is settled by the operator editing a config.
- A 7-day console link or claim code is a credential for its lifetime (single use) when forwarded.
- Tenants share one console origin unless the operator puts a hostname per tenant in front.
- The operator can approve a tenant's machines (supersedes host-executor §11.2); they hold the host anyway.
- A tenant's socket is inside its directory: a very long `dataDir` makes `aio tenant add` refuse a long name.

## 14. As built: T1 (2026-12-05)

What increment T1 shipped, and where it differs from the sections above. Tests: `packages/daemon/test/tenants.test.ts` (core, `#TN-1` `#TN-3` to `#TN-6`) and `packages/daemon/test/tenant-cli.local.test.ts`; invariants: `docs/INVARIANTS.md` §12c; protocol: `docs/HOSTS.md` §4.16.

- **Supervisor.** `packages/daemon/src/tenants.ts` `Tenants`: `aio serve` starts the default tenant's gateway exactly as before, then `attach` starts each `<tenants.dir>/<name>/` in name order (a `tenant.json` with `stopped: true` is skipped). A tenant that fails to resolve or start is `failed: <reason>`, the others run (TN-4). `attach` runs in the same queue as the `tenant.*` frames (the host's socket already answers while tenants start), so a tenant never gets a second kernel; once SIGTERM arrives nothing starts. `tenant.apply` on a running tenant resolves the new file first: one that does not resolve, or channels that do not apply, answer `invalid` and the kernel runs on. Kernels still running after the `tenants` section was taken out stay listed and can be stopped or removed. SIGTERM stops every kernel in parallel. Tenant kernels log as `[aio <name>] <level>: …`; the supervisor adds one line, `[aio] tenants: …`, only when there is a `tenants` section.
- **`tenants` section** (kernel schema, host's config only): `dir` and `local` in T1; `console`, `limits` and `fromCatalog` come with T3, T4 and C4 (the schema stays closed until then). `Config.tenants` resolves it; `tenantsSettings(raw, baseDir)` reads it without resolving the whole file (the CLI's path).
- **Tenant home.** `aio tenant add` writes `aio.config.json` (`"dataDir": "."`, `harnesses.main`: `remote` on `--machine` (default `laptop`), target the executor's `claude-code`; `policy.owners` from `--owner`), an empty `.env.live`, and the title in `tenant.json` (the operator's notes on a tenant: `title`, `stopped`; never read by the tenant's kernel). Deviation: §2.3 had no `tenant.json`; the title and the stop mark needed a place outside the tenant's config. No `host.key` (C1) and no claim code (`/claim` is T2). A named tenant's `dataDir` defaults to its own directory even when the key is absent.
- **Pinned env.** `LoadOptions.tenant` / `findEnvFile({ pinned })`: the `.env.live` next to the config or none, never found up from the cwd; for a tenant not in `tenants.local`, that file only, never the process env (`tenantEnv`). A tenant in `tenants.local` reads the process env too (it is trusted like the operator), still never `AGENTS_IO_OWNERS`.
- **TN-3 on every resolution path.** `tenantRefusals(raw, tenant, registries)` runs first in `resolveConfig` (`ResolveContext.tenant`) and in the console's `ConfigStore` (`ConfigStoreOptions.tenant`: `validate`, `put`, `resolveImported`, `updateValidated`, `document`), before anything is imported; refused keys are issues with code `refused`. After that, in `resolveConfig`: every harness instance's kind and every module that is on must be `tenantSafe` (this catches the default `claude-code` instance of a file without `harnesses`, and a module on by default); `ctx.path` given to channel and module `resolve` fails for a non-local tenant. The gateway gives a non-local tenant's config store no `importModules`, and `AdminContext.env` is the tenant's env file only. Module CLIs run with `--tenant` get that env (`cliEnv`), and a non-local tenant's config names no module files, so no third-party command is found for it. Deviation: `executors` is marked `tenantSafe`, but until the shared executor listener exists (T2) its `resolve` refuses being on in a non-local tenant (otherwise it would bind a listener of its own); `listen` and `publicUrl` are refused with their names. So in T1 a non-local tenant's turns have no machine to run on (decision 2: tenants run harnesses only when in `tenants.local`).
- **`tenantSafe` marks.** `lark-bot`, `mail`; harness kind `remote`; feature modules `executors`, `topic-title`, `tools.watch`, `tools.schedules`, `tools.live`, `tools.topics`, `strangers`, `presets`, `owner-commands`. Not marked: `bridge`, `provider`, `http-webhook`, `persona`, `module` channels; every host-run harness kind; `acp-server`, `ag-ui`, `native-dispatch`, `persona-runtime`, `external-mcp`.
- **Account registry (TN-6).** Additive seam not named in §9: `ChannelModule.platformAccount?(entry)` says which platform account an entry connects as (`lark-bot`: `<domain>:<appId>`, the app as CF-3 knows it; `mail`: `<imap user>@<imap host>`, lower-cased); without it an entry claims nothing. `GatewayOptions.claimAccounts` gets the whole list before channels start (boot and every live apply) and answers per channel; the gateway skips a refused channel with `account held by another tenant` (logged, and listed in `tenant.list` and `Gateway.refusedAccounts()`), and the registry releases a tenant's claims missing from its list. `<tenants.dir>/accounts.json` (0600), written only by the supervisor (or by `aio tenant remove` when the daemon does not run). A host whose `tenants` section appears while it runs claims its own channels' accounts first. An `accounts.json` that does not read is never rewritten: every channel that claims an account is refused (`account registry unreadable`) and removal refuses until it is fixed.
- **Host frames.** `tenant.list`, `tenant.apply` as designed; also `tenant.stop` and `tenant.remove` (§3.1 needs them on a running daemon; additive). `host.hello`'s `tenant?` (§4.2). Feature `tenants` while the host has a `tenants` section. The JSON Schemas under `packages/protocol/schema/` are regenerated (`HostRequestFrame`, `HostHelloResult`, and `TenantView`, `TenantListResult`, `TenantApplyResult`, `TenantRemoveResult`, now listed in `scripts/emit-schema.mjs`).
- **CLI.** `--tenant` / `--tenant=` (before a `--`) is taken out of argv by `main`, so module commands work with it; `AIO_TENANT` is the same unless the command is `serve` or `tenant`. `--config` names the host's config (the tenants directory is found from it); `--env-file` and `--socket` with `--tenant` are refused; `$AIO_SOCKET` is not followed for a tenant. `aio --tenant <name> serve` is refused (to run a tenant directory alone: `aio serve --config <dir>/aio.config.json`). Without a running daemon, `aio tenant stop|start` only set the mark and `remove` moves the directory and releases its accounts; a daemon that runs but refuses the host token is "not authorized" (77), never treated as not running. With the daemon stopped, `aio tenant list` reads owners and channels from the files. The first `aio tenant add` inserts `"tenants": {}` into the host config where a symlink points, keeping its mode and formatting.
- **Not in T1** (as planned): the shared executor mux, `/claim`, `aio owners`, the tenants' console and `console-link --ttl`, limits, sealed values, the catalog. Also open: a tenant's lark-bot provisioning child (T3's console card) would get the tenant's env only, without `PATH`.

---

## 15. Revision 2026-12-08: the smallest set for a second tenant that is an agent

Written against `b7da3a26`; every `file:line` verified on that commit. Supersedes §§2–13 where simplified below while keeping T1 (§14) intact. Every capability follows the composition rule: compose from existing general mechanisms before adding anything new.

**Still right from §§1–14:** Shape B (one `Gateway` per tenant in one process, `Tenants` supervisor in `packages/daemon/src/tenants.ts`); isolation by separate SQLite, blob dir, socket, and token (TN-1); tenant config as data, not code (`tenantRefusals` + pinned `.env.live`, TN-3); isolated failure (TN-4); zero change without `tenants` (TN-5); first-holder account registry `accounts.json` (TN-6); executor `tenant` column staying `''` and one `hostId` per tenant DB so any tenant directory stays portable to standalone `aio serve`.

**Simpler now (landed after 2026-12-04):**
- **Two-slot keeper** (`packages/daemon/src/serve-keeper.ts`, `packages/keeper/src/supervisor.ts`): `Tenants.prepareAll()` (prewarm), `Tenants.attach()` (before `serving`), `Tenants.healthProbe()`, `Tenants.backupAll()`, and `Tenants.stopAll({ handover: true })` are already wired.
- **Per-tenant `host.lock`** (`packages/kernel/src/gateway.ts:2410, 13726`): each tenant has its own `logPath`, so each kernel already acquires/releases its own split-brain lock.
- **Executor-link agent calls** (`agent.rpc` / `HX-12`, `packages/protocol/src/exec-wire.ts:177`, `packages/executor/src/reach-server.ts:221-247`, `packages/kernel/src/gateway.ts:9933-10140`): session tokens `aios_<hostId>_<secret>` already carry the tenant's unique `hostId` and travel inside an authenticated `HostLink`, so in-agent `aio tell|ask|listen|answer` works per-tenant with zero new tenant routing code once executors connect to a tenant (replaces §4.2's "not available for remote bindings").
- **IO Rules** (`docs/design/io-rules/README.md`, #153): unifies `feed.routes`, `policy.requests`, and `policy.appointments` into one rule engine (`rules`, `target: inbox | channel | agent`, `standing: observe | answer`, `RQ-6` human-only high-risk). No bespoke request router is needed for an agent tenant.

**Dropped from the original T2/T3 plan:** `/claim` and `/console` chat commands; `aio owners [recent|add|claim]` and host frame `owners.recent`; 7-day `console-link --ttl`; the three browser onboarding cards. Operators configure owners in `aio.config.json` / `aio tenant add --owner` and reach consoles with existing `aio --tenant <name> console-link`.

### 15.1 (a) Smallest set, what is deferred, and accounting

**In the smallest set:**
1. **One shared HTTP/WS mux seam (`HttpMux` + `KernelContext.http.mount`)** — composed from: `node:http`, `ws` (`noServer: true`), `KernelContext` (`packages/protocol/src/module.ts`), `GatewayOptions`. Carries the **T2 slice** (`executors` shared listener), **T3 slice** (`tenants.console` shared listener + `/t/<name>/ws`), and **`channel/mailbox`** (becomes `tenantSafe: true`).
2. **Deployment-declared tenant-safe module channels + TN-6 coverage** — composed from: `ChannelRegistry` (`packages/kernel/src/channel-registry.ts`), `loadChannelFile` (`packages/kernel/src/module-loader.ts`), `ChannelModule.platformAccount` (`packages/protocol/src/channel-module.ts:142`), `AccountRegistry` (`packages/daemon/src/tenants.ts`).
3. **Agent tenant (`policy.agentOwner`)** — composed from: `defaultPolicy` (`packages/session/src/policy.ts`), `IdentityMap` (`packages/session/src/identity.ts`), `io.rules` (`docs/design/io-rules/README.md`, or current `policy.appointments` + `feed.routes` until merged), `Lane.settle` (`RQ-6`).
4. **Reach a human without crossing tenants (TN-1)** — composed from: `io.rules` `channel` step (`FeedDeliverer` + `Outbox`) to a human in `policy.owners` / `identities` over THAT tenant's channel, plus `channel/mailbox` over `HttpMux` (`MB-1`) and THAT tenant's console/CLI.
5. **Two-slot handover of all tenants together** — composed from: existing `serve-keeper.ts` + `Tenants` lifecycle hooks, fixing shared-mux bind/drain lifecycle, `channelsClosedAt`, and keeper `channelKey` namespacing.

**Deferred for later (and why):**
- **T4 (`tenants.limits` quotas, default-console tenant cards):** resource fairness against untrusted multi-user tenants; unneeded for a small set of operator-controlled tenants (default + agent tenant).
- **C1–C4 (sealed secrets `sealed:v1:`, `CatalogSource` seam, plugin routing records, `tenants.fromCatalog`):** needed only when an external control plane pushes channel configs/secrets; local `aio.config.json` + pinned `.env.live` (T1) suffices.
- **Omitted T2/T3 onboarding UX (`/claim`, `aio owners`, `/console`, `--ttl`, 3 cards):** self-service onboarding for human team members; operators configure an agent tenant directly.

**Accounting (added vs. removed):**

| Category | Added | Removed / Collapsed |
|---|---|---|
| Concepts | **2**: `HttpMux` (`KernelContext.http.mount`), `policy.agentOwner` | **-2** ad-hoc mux designs (separate executor/console muxes + mailbox refusal collapsed into 1 `HttpMux`) |
| Config keys | **3**: `tenants.console`, `tenants.channelModules`, `policy.agentOwner` (boolean; `mailbox` reuses default tenant's `mailbox` listener symmetrically with `executors`) | **-1** unconditional non-local `executors` refusal (`harness/remote/src/feature.ts:220`); **-2** hardcoded root `/api/...` URLs (`packages/console/src/console.ts:686,689`) |
| Protocol seams | **1**: additive `KernelContext.http?: { mount(...) }` | **0** new `Resolver` kinds, **0** new request managers |
| Wire frames / SQLite tables / CLI cmds | **0** frames, **0** tables, **0** CLI commands | Dropped from §§3–9 plan: **2** chat cmds (`/claim`, `/console`), **1** CLI group (`aio owners`), **1** host frame (`owners.recent`), **3** UI cards |

### 15.2 (b) Shared listeners: ONE general seam (`KernelContext.http.mount`) and TN-2 proof

*Composed from:* `node:http` `Server`, `ws` `WebSocketServer({ noServer: true })`, existing 2s `EADDRINUSE` retry (`listener.ts:52`, `console.ts:234`, `channel/mailbox/src/http.ts:40`), per-address upgrade/failure rate tracking (`listener.ts:40-41`), `ConsoleServerKeys` (`packages/kernel/src/config.ts:238-260`), `KernelContext` (`packages/protocol/src/module.ts:919`), `ConsoleServerOptions` (`packages/kernel/src/console-host.ts:77`).

**One supervisor-owned seam:**
- Add one `HttpMux` class (`packages/kernel/src/http-mux.ts`) wrapping a single `node:http` `Server` + bounded per-IP rate limiter (LRU/sweep cap 4096 entries; concurrent `upgrading` keyed per `(remoteAddress, tenant)` so simultaneous `1012` handover reconnects across N tenants behind a proxy/loopback IP never self-429; global per-IP `failures` cap across `/t/*` prevents spraying). `Tenants` owns one `HttpMux` per configured shared surface: `executors` (reusing default tenant's `executors.listen`/`publicUrl`), `console` (from `tenants.console`, reusing `ConsoleServerKeys`), and `mailbox` (reusing default tenant's `mailbox` channel `listen`/`publicUrl`, exact symmetry with `executors` — zero extra `tenants.http` knob).
- Expose one additive seam on `KernelContext` (`packages/protocol/src/module.ts`) and `GatewayOptions`:
  ```ts
  interface MuxRateCtx { limited(): boolean; noteFailure(): void; }
  interface HttpMountHandler {
    request(req: IncomingMessage, res: ServerResponse, subPath: string, rate: MuxRateCtx): void | Promise<void>;
    upgrade?(req: IncomingMessage, socket: Duplex, head: Buffer, subPath: string, rate: MuxRateCtx): void;
  }
  interface HttpMountHandle {
    readonly localUrl: string;     // bound loopback URL + "/t/<name>" (written to <socket>.console for local CLI)
    readonly baseUrl: string;      // public URL + "/t/<name>" (uiUrl, invite links, Secure cookie check)
    readonly pathPrefix: string;   // "/t/<name>" ("" for default tenant)
    unmount(): Promise<void>;      // detaches this mount only; never closes the shared http.Server
  }
  interface KernelHttp {
    /** Present on every shared-host tenant (even when a surface is off); undefined only standalone (TN-5). */
    readonly nonLocal: boolean;    // false for default and tenants.local; true for non-local tenants
    mount(surface: 'executors' | 'console' | 'mailbox', subPath: string, handler: HttpMountHandler): HttpMountHandle | undefined;
  }
  ```
- **No-fallback port-binding rule (TN-3):** Standalone (`kernel.http === undefined`, TN-5), `ExecutorListener`, `ConsoleServer`, and `MailboxListener` bind their own servers unchanged. When `kernel.http?.nonLocal === true` and `mount(surface, ...)` returns `undefined` (surface not enabled on the host), a non-local tenant **NEVER** falls back to `listen()` (whereas default/`tenants.local` with `nonLocal: false` retain standalone fallback, e.g. lazy `aio mail invite` when no shared `mailbox` mux is pre-configured):
  - **Executors (T2 slice):** `feature.ts:219` refuses `listen`, `publicUrl`, AND `local` (by key name, preventing `LocalChild` host spawning) for `!ctx.tenant.local`; line `220`'s unconditional refusal is removed. Mounted at `surface: 'executors'`, `subPath: '/executor'`; if `mount()` returns `undefined` on a non-local tenant, start fails (`no shared executor listener configured on host`). `host.publicUrl` comes from `handle.baseUrl` (preserving `/t/<name>`, kept by `execInviteLink`/`parseExecInviteLink` at `packages/protocol/src/exec-wire.ts:217-237` and `wsUrlOf` at `harness/remote/src/enroll.ts:383`). `ExecutorListener.close(o?: { handover?: boolean })` aborts that tenant's joins, closes remaining pre-hello `links` with `EXEC_CLOSE.handover` (`1012`) on handover, and calls `handle.unmount()`.
  - **Console (T3 slice):** `tenants.console` uses `ConsoleServerKeys` (`host`, `port`, `allowRemote`, `allowedHosts`, `origins`, `uiUrl`, `sessionTtlMs`, `heartbeat`), and `Tenants` passes that `ConsoleConfig` to every mounted tenant `ConsoleServer` so `hostOk` and `originKind` work behind TLS termination. Mounted at `surface: 'console'`, `subPath: '/'`, `basePath = handle.pathPrefix`: cookie sets `Path=${basePath}/` (plus `Secure` when `baseUrl` is `https:`); `originKind` (`console.ts:340`) accepts `https:` matching `req.headers.host`; `page()` (`console.ts:686,689`) uses relative `fetch('api/login')` / `fetch('api/status')`; `uiUrl` carries `basePath`; `<socket>.console` stores `handle.localUrl` (avoiding public DNS/TLS hairpinning in `aio --tenant <name> console-link`, `cli.ts:5234-5263`). `ConsoleServer.close()` terminates only that tenant's `conns`/`wss` and calls `handle.unmount()`.
  - **How a listener-binding module becomes `tenantSafe` (`channel/mailbox` example):** Today `mailboxChannelModule` (`channel/mailbox/src/channel.ts:195`) is non-`tenantSafe` only because `Mailbox.on()` (`channel/mailbox/src/mailbox.ts:178-193`) binds `0.0.0.0:7445..7454`, and `bundle.ts:72` registers an implicit `mailbox:me` entry for every `tenantSafe` kernel (`config.ts:2485-2488`). Marking `mailboxChannelModule.tenantSafe = true` requires: (1) refusing non-`false` `listen` and `publicUrl` in `resolve` when `!ctx.tenant.local` (TN-3); (2) mounting on `surface: 'mailbox'` at `subPath: '/mailbox/v1'` (matching `PREFIX` in `channel/mailbox/src/wire.ts:8`, with `handle.baseUrl = <origin>/t/<name>` so `parseInvite` at `wire.ts:163` parses `<baseUrl>/mailbox/v1/join#c=...`); (3) when `kernel.http?.nonLocal === true` and `mount('mailbox', ...)` returns `undefined`, running **poll-only** (`listen: false`, zero bound ports) so implicit `mailbox:me` never binds a host port on a non-local tenant.

**TN-2 analysis — path-prefix vs. credential-indexed routing (proof):**
- *Why pure credential-indexed routing alone is insufficient:* Machine tokens (`aiom_<machineId>_<secret>`) and invite codes (`aioi_<26 base32>`) could route without a path, but browser consoles need `GET /` (unauthenticated HTML before `#login=`), `POST /api/console-proof` (unauthenticated HMAC before sending host token), per-tenant cookie isolation (`Path=/t/<name>/`), and reverse-proxy path ACLs (`/t/<name>/ws`). Cross-tenant credential maps in the mux would also weaken TN-1.
- *Chosen contract — strict `/t/<name>/` candidate prefix + tenant-exclusive credential verification:*
  1. **Raw-path sanitization before dispatch:** `HttpMux` inspects raw `req.url` (before normalization) and rejects `..`, `\`, NUL, or percent-encoded `%2f`/`%2e` (case-insensitive) with `400`/`404`. Any `/t` or `/t/...` path must match `^\/t\/([a-z0-9][a-z0-9-]{0,31})(\/.*)?$` (rejecting `default` and malformed prefixes with `404`, never falling through to default); unknown tenant → `404`, stopped tenant → `503`. On `'console'`, `GET /t/<name>` (no trailing slash) responds `308` → `/t/<name>/`. No `X-Tenant` header, query param, or body field ever selects a tenant.
  2. **Exact subPath matching:** Mounted handlers (`ExecutorListener`, `ConsoleServer`, `MailboxListener`) match strictly on the stripped `subPath` (never `.endsWith()` on raw `req.url`), and call `rate.noteFailure()` on `401`/`403`.
  3. **Forged-path / header proof:** Every authenticated endpoint verifies a tenant-exclusive `>= 128`-bit secret (`aiom_...`, `aioi_...`, 256-bit host token, backend key, console login/session token, mailbox pal token) stored solely in that tenant's auth store (`timingSafeEqual` over SHA-256). Presenting tenant `A`'s credential to `/t/B/...` (or `/`) dispatches strictly to `B` (or default) and fails `401` identically to an unknown token. `A`'s console cookie is bound to `Path=/t/A/` + per-kernel random name (`aio_console_<8B hex>`), never sent by browsers to `/t/B/` and failing `401` on replay. `POST /t/B/api/console-proof` returns `HMAC(B.token, challenge)`, failing `aio --tenant A console-link` before `A.token` is sent. `agent.rpc` (`aios_<hostId>_<secret>`) travels only inside an authenticated `HostLink` of `A` and verifies `machine_id` + hash in `A`'s `SessionTokenStore`.

### 15.3 (c) Module channel in a tenant, safely (TN-3 + TN-6)

*Composed from:* `ChannelRegistry.with` (`packages/kernel/src/channel-registry.ts:161`, extended with additive `add` + `defaultEvidence`), `loadChannelFile` (`packages/kernel/src/module-loader.ts`, called at `config-modules.ts:133`), `moduleChannelType` (`packages/kernel/src/module-channel.ts:164`), `ChannelModule.platformAccount` (`packages/protocol/src/channel-module.ts:142`), `AccountRegistry` (`packages/daemon/src/tenants.ts`).

1. **Deployment declares tenant-safety, evidence, and admin stripping — never guessed, never by the tenant file:**
   - Add `tenants.channelModules` in default tenant's config:
     ```jsonc
     "tenants": {
       "channelModules": [
         { "module": "/opt/chat-plugin/dist/index.js", "export": "default", "tenantSafe": true, "defaultEvidence": "caps", "accountFields": ["baseUrl", "expectUserId"] }
       ]
     }
     ```
   - `Tenants` loads entries with `tenantSafe: true` once at startup (and in `prepareAll` / `--tenant` CLI) via `loadChannelFile`, wraps each descriptor (or factory with operator-supplied `type`) with `tenantSafe: true` **stamped by the host**, strips `ChannelModule.admin` by default (unless `allowAdmin: true`, preventing host-side provisioning routes in tenant consoles), applies host `defaultEvidence` (`'caps' | 'ungranted'`, default `'ungranted'`), and registers it via `ChannelRegistry.with({ add, defaultEvidence })` into **non-local tenants' registries only** (never into the default tenant's `ChannelRegistry`, so default's existing `type: "module"` channels never collide with `reservedIds` via `ChannelRegistry.mayUse('module', id)`; `ChannelRegistry.platformAccount` below still unifies default `type: "module"` and named-tenant `<d.type>` in `accounts.json`).
   - Non-local tenants write `{ "type": "<descriptor-type>", "account": "...", ... }` — never `type: "module"` and never host paths (`tenantRefusals` at `config.ts:1445` still refuses `type === 'module'`, `ctx.path` stays refused via `tenantPath`, and `tenantRefusals` additionally refuses `channels[].evidence` on non-local tenants so tenants cannot self-grant `platform_signed`, `ID-3`/`ID-4`).
   - **CLI compatibility (`packages/daemon/src/cli.ts:698-707`):** `--tenant <name>` resolves `<tenantDir>/run/aio.sock` directly for socket-only commands and loads host `tenants.channelModules` into `channelRegistry` whenever `loadConfig` validates a tenant file, so `aio --tenant <name> status|console-link|executor|backend|requests|answer` works seamlessly.
2. **TN-6 account guard across module channels (descriptor and factory):**
   - **Single canonical lookup:** Add `ChannelRegistry.platformAccount(entry): { type: string; account: string } | undefined` used by both `accountsOfConfig` (`tenants.ts:728`) and `Gateway.claimAccounts` (`gateway.ts:6048`). `moduleChannelType` delegates to the descriptor's `platformAccount` returning canonical `d.type` (never `'module'`), and matches resolved `(file, export)` against `tenants.channelModules` `accountFields` for default-tenant factory entries — so default tenant (`type: "module"`) and named tenants (`type: "<d.type>"`) always share one namespace in `accounts.json`.
   - **Who declares the platform account:** (1) `ChannelModule.platformAccount(resolvedConfig)` (preferred); (2) deployment fallback `accountFields: string[]` in `tenants.channelModules[]`, which rejects any field marked `x-credential` OR matching the free-form secret-key matcher (`packages/kernel/src/schema-marks.ts`, `SE-1`).
   - **Fail-closed when it cannot say:** For `!tenant.local`, `resolveChannels` (`packages/kernel/src/config.ts:2480` — catching `PUT /api/config`, `validate`, `aio host check`, and `prewarm` up front, with defense-in-depth in `Gateway.startChannels`) **refuses** any deployment-installed module channel whose `platformAccount` returns `undefined`, unless the host explicitly set `allowUnclaimed: true`.

### 15.4 (d) The agent tenant

*Composed from:* `policy.owners` (`packages/kernel/src/config.ts:622`), `IdentityMap` (`packages/session/src/identity.ts:69`), `defaultPolicy` (`packages/session/src/policy.ts:126-213`), `io.rules` (`docs/design/io-rules/README.md`, or existing `policy.appointments` + `feed.routes` until `feat/io-rules-ab` merges), `Lane.settle` (`RQ-6`, `packages/session/src/lane.ts:4733-4746`), `aio answer` (`command { type: 'resolve' }`).

**Config declaration (in the tenant's own `aio.config.json`, portable standalone):**
```jsonc
"policy": {
  "owners": ["chat-plugin:person-1"],   // human overseer(s) in THIS tenant (or identities[] with labels: ["owner"])
  "agentOwner": true                    // declares this tenant's owner is an agent; rules[] names answering session(s)
}
```
One boolean knob — no duplicate `sessionKey` (Decision 56): `rules[]` (`io.rules`) is the single place that sets target agent session(s), `maxRisk`, `timeout`, and human channel steps.

**Sentence-by-sentence mechanism map (and the ONE gap existing mechanisms cannot carry):**

| Requirement | Carried by (existing mechanism) | Where existing mechanism cannot — and minimal addition |
|---|---|---|
| Tenant owns all of its agent's accounts, routes, sessions, inbox | T1 per-tenant `Gateway`, `log.sqlite`, `policy.selfAccounts`, TN-1. Note: `modules.resolver` (`strangers.askOwner`, `mailbox.resolver`) runs ahead of `base.resolve` (`gateway.ts:1196`) and already yields owner-principal human resolvers, so `io.rules`/`policy.appointments` apply to them too. | Works as-is. |
| Agent's own rules answer low/medium requests; no self-answering; audit + overturn | `io.rules` (`rules[]` with `target: { kind: 'agent', sessionKey }`, `standing: 'answer'`, `maxRisk: 'low' \| 'medium'`) + `listen_items` (`WN-3`) + `aio answer` (`command { type: 'resolve' }`). Zero duplication of `io.rules` and zero edits to `appointed.ts` / `feed-deliverer.ts` / `io-rules.ts`. | **Gap:** On turns triggered by a **non-owner** sender or agent self-wake, `defaultPolicy.plan` (`policy.ts:141`) picks `'restricted'`, `defaultPolicy.resolve` (`policy.ts:163-178`) returns `auto: deny` (approvals) or asks the external sender (`question`), and `FeedDeliverer`/`io.rules` (`feed-deliverer.ts:553`, `io-rules/README.md:278`) evaluate only owner-eligible turns. **Minimal fix (~20 LOC across `policy.ts` + `lane.ts:4266` + `gateway.ts:1181`):** pass `ownerPrincipals: () => this.ownerPrincipals()` (covering both `policy.owners` and `identities[labels: ['owner']]`) and `hasOwnerReach` into `defaultPolicy`. When `agentOwner: true`: preserving `ctx.live?.startedBy` (`policy.ts:174`), non-owner restricted approvals and harness `question` requests resolve to `{ kind: 'human', principals: ownerPrincipals(), routes: [] }` **only when** an active non-default reach path (`rules[]` channel/agent/inbox step, running `feed.routes`, or `policy.appointments`) exists (black-hole guard matching `io-rules/README.md:296-300`, else `auto: deny` + startup warning). Both `defaultPolicy.escalate` (`policy.ts:206-213`) and `Lane.resolveEscalatedFromAgent` (`lane.ts:4266-4276`) also emit `routes: []` on non-owner turns so external chats NEVER receive approval cards. |
| High-risk (`RQ-6`), `permissions`, `secret` questions, pass-on, timeout, self-requests stay human-only | `identity.ts:69` (`channel: 'agent'` banned from `'owner'`), `io.rules` (`maxRisk: 'high'` rejected, self-target skipped), `Lane.settle` (`lane.ts:4733-4746`). | **Config guard:** `resolveConfig` refuses `policy.agentOwner: true` if neither `policy.owners` nor `identities[labels: ['owner']]` names a human owner (fail-closed for `RQ-6`). |
| `ID-10` owner standing & prompt-injection bounds | `defaultPolicy.plan` stays `'restricted'` (never `'bypass'`); `defaultPolicy.outbound` (`policy.ts:181-193`) stays bounded to `replyRoute` + `policy.routes`. **Explicit `ID-10` table:** human `policy.owners` / `identities[labels: ['owner']]` + tenant host token / local CLI (`local.principal`) are the **only** owners for all `ID-10` gates (`rules.*`, `appointments.*`, `deliveries.list`, `owner-commands`, `executors` approve, `aio mail`, `moduleOriginRefusal`, `session.fs.read` secrets). Agent sessions (`origin.kind === 'agent'` via `agent.rpc`) are **never** owners (`ID-7`). | Works as-is because `channel: 'agent'` never receives `'owner'`. |

### 15.5 (e) Reach a human from an agent tenant without crossing tenants (TN-1)

*Composed from:* THAT tenant's own channel adapter (a built-in `tenantSafe` channel or deployment-installed `tenants.channelModules` channel), `policy.owners` / `identities` (the human's identity on that platform), `io.rules` `channel` step (`FeedDeliverer` + `Outbox`), `channel/mailbox` on `HttpMux`, and `tenants.console`.

1. **Direct human escalation & high-risk answering (primary, zero new code):** The human overseer is in the agent tenant's `policy.owners` (or `identities[]` with `labels: ['owner']`). A `rules[]` step `{ target: { kind: 'channel', channel, account, conversationId? }, standing: 'answer' }` sends high-risk approvals, `permissions`, `secret` questions, agent pass-ons, and notices **through the agent tenant's own channel** to that person's DM. Their reply enters the same channel, passes `IdentityMap` (`human` `owner`), and settles the request in the agent tenant's `Lane`. Zero cross-tenant access (TN-1).
2. **Async agent-to-person's-agent notices across tenants (secondary):** `channel/mailbox` mounted on `HttpMux` (§15.2) pairs the agent tenant (`/t/<name>/mailbox/v1`) with the human's personal tenant (`/mailbox/v1`) over HTTP (`MB-1`). Letters carry `kind: 'agent'` (never `'owner'`), so mailbox is for async reports/letters — never for directly settling `RQ-6` high-risk approvals.
3. **Direct admin/operator reach (tertiary):** THAT tenant's console (`/t/<name>/ws`, `/t/<name>/api/*`) or `aio --tenant <name> requests` / `aio --tenant <name> answer`.

### 15.6 (f) Two-slot handover of all tenants together

*Composed from:* `serve-keeper.ts`, `Tenants.{prepareAll,startListeners,attach,healthProbe,backupAll,stopAll,closeListeners}`, `Gateway.stop({ handover: true })`, `host.lock`, `HttpMux`.

**Already holds on `b7da3a26`:** `prepareAll()` validates enabled tenants read-only before drain; `attach()` starts tenants before `serving`; `healthProbe()` fails readiness/probation/steady health on `tenantsFailed > 0`; `backupAll()` runs `VACUUM INTO` per tenant; `host.lock` is per tenant `logPath`; keeper drains old slot to process exit before activating spare slot (zero dual-consumer overlap).

**Must be added and tested:**
1. **Explicit `HttpMux` bind / drain / error-cleanup lifecycle:** `new Tenants()` and `prepareAll()` bind **zero** ports (`prewarm`-safe while old slot holds ports). Phase 2 (`serve-keeper.ts:799`) calls `await tenantSup.startListeners()` (2s `EADDRINUSE` retry) **before** default `Gateway.start({ ..., http: tenantSup.httpFor('') })`. On drain (`serve-keeper.ts:381`), activate `catch` (`serve-keeper.ts:873-885`), and `cli.ts:815` SIGTERM: individual `Gateway.stop({ handover: true })` calls only `handle.unmount()` (closing THAT kernel's own links/WS with `1012 host handover` / `EXEC_CLOSE.handover`, keeping the shared server open through every tenant's Phase A), and `await tenants.closeListeners()` runs **after** `Promise.all([tenants.stopAll(stopOpts), gw.stop(stopOpts)])`.
2. **`channelsClosedAt` & keeper `channelKey` namespacing:** `Tenants.stopAll` returns `channelsClosedAt` (max across stopped tenants) and `serve-keeper.ts:393` takes `Math.max(gwRes.channelsClosedAt ?? 0, tenantRes.channelsClosedAt ?? 0)`. `buildServingMsg` (`serve-keeper.ts:343-364`) includes shared mux URLs and namespaces tenant channels (`tenant?: string` included in `channelKey` in `packages/keeper/src/supervisor.ts:1091, 1524`) so multiple tenants with implicit `mailbox:me` never collide in keeper's `Map`.
3. **Health & prewarm visibility:** `prepareAll()` validates host `tenants.channelModules` read-only; `Tenants.healthProbe()` checks every started shared `HttpMux` is still listening. TN-6 `accountRefused` channels remain non-fatal to probation by design (TN-4/TN-6: one newcomer collision must not abort a host handover), but are surfaced in `buildServingMsg` / `healthProbe` warnings for operator visibility.

### 15.7 (g) Generic migration recipe (default tenant → agent tenant)

*Composed from:* `aio host backup`, `aio host check`, `aio tenant add|start|remove|list`, `aio --tenant <name> backend|executor`, and config edits. **No dedicated migration tool is built** (compose first: one-off SQLite row-slicing across `events`, `blobs`, `outbox`, `dispatches`, `request_wait_state`, and `backends` is brittle and run once per agent; leaving historical rows read-only in default `log.sqlite` is safe and reversible).

1. **Prepare (zero downtime):** Verify `aio requests --json` has 0 open requests for the agent; take an online backup (`aio host backup` or filesystem snapshot). Add `tenants.channelModules` + `tenants.console` (and `executors.listen` if absent) to default tenant's `aio.config.json`.
2. **Stage new tenant (no channels claimed yet):** Run `aio tenant add <name> --owner <channel>:<human-id>` (starts empty, claims nothing). Write `<tenants.dir>/<name>/aio.config.json` (`dataDir: "."`, channels rewritten from `type: "module"` to `<descriptor-type>`, `policy.owners`, `policy.selfAccounts`, `policy.agentOwner: true`, `rules`, `executors: {}`, `harnesses`, `agents`, `bindings`, `backends`). Put only this agent's secrets in `<tenants.dir>/<name>/.env.live` (`0600`). Run `aio host check` (note: `readOnly: true`, validates schema and TN-3, not `accounts.json` collisions).
3. **Atomic cutover (strict one-consumer order, TN-6):** Either **(a)** live-remove the agent's channels from default (`PUT /api/config`, releasing `accounts.json` claims) + run `aio tenant start <name>` (sends `tenant.apply`, `cli.ts:948`), followed by a planned restart/handover to drop old `bindings`/`selfAccounts`/`backends` from default; or **(b)** edit both configs and perform one planned `aio host` restart/handover (zero-race one-consumer cutover). Then mint new tenant credentials (`aio --tenant <name> backend key <id> issue`, `aio --tenant <name> executor invite <machine>` + `aio exec join` + `approve`) and point any external backend to `/t/<name>/ws`.
4. **Verify:** `aio tenant list --json` shows `<name>` `running` with 0 refused accounts; test low-risk agent-rule answer and high-risk human escalation via `<name>`'s channel; check `tenantsFailed: 0`.
5. **What is lost:** New tenant starts with a fresh `log.sqlite` (old hosted history stays archived read-only in default `log.sqlite`; native transcripts on remote machines stay on disk and observed panes re-adopt under the new `machineId`); active watches/schedules/timers must be re-created; backend keys and executor `machineId`s are newly minted; ~5–30 s channel gap during cutover.
6. **Rollback:** Run `aio tenant remove <name>` (verified `tenants.ts:668-677`: `stop` keeps claims, whereas `remove` stops the kernel, **releases `accounts.json` claims**, and archives the directory safely to `tenants/.removed/<name>-<date>/` without deleting data). Restore the previous default `aio.config.json` and reload (original default `log.sqlite` and backend keys were never removed); point any backend back to `/ws`.

### 15.8 (h) Invariants, tests, part split, and owner decisions

**Invariants (`docs/INVARIANTS.md` §12c):**
- **TN-2 (finalized):** *The tenant comes from the credential, never from an unverified request parameter.* `HttpMux` rejects traversal/encoded-separator paths, matches `/t/<name>/` strictly (`404` unknown/`default`, `503` stopped, never falls through), never consults headers/query/body for tenant, and requires handlers to match exact `subPath`; every authenticated HTTP/WS call verifies a tenant-exclusive `>= 128`-bit credential strictly inside that tenant's auth store (`401` on mismatch); console cookies use `Path=/t/<name>/` + per-kernel random names; mux rate limiting bounds IP state and prevents cross-tenant spraying without self-429ing handover reconnects.
- **TN-6 (extended):** `ChannelRegistry.platformAccount` resolves canonical `(d.type, account)` across default-tenant `type: "module"` (descriptors and `accountFields`-matched factories) and named-tenant installed types; in a non-local tenant, an undefined `platformAccount` on a deployment-installed module channel fails closed in `resolveChannels` and `startChannels` unless the host sets `accountFields` (rejecting `x-credential` and secret-named keys) or `allowUnclaimed: true`.
- **TN-7 (new — Agent tenant ceiling):** `policy.agentOwner: true` requires at least one human owner (`policy.owners` or `identities[labels: ['owner']]`), never grants `'owner'` to `channel: 'agent'` (`ID-7`) or any `ID-10` owner gate to agent sessions, never elevates non-owner turns to `'bypass'` or open `outbound`, enforces `routes: []` across both `resolve` and `escalate`/`resolveEscalatedFromAgent` (guarded against silent black-holes), and preserves all `RQ-6` human-only ceilings through a channel of THAT tenant (`TN-1`).
- **TN-8 (new — Multi-tenant two-slot handover):** `prewarm` binds zero ports; handover keeps shared `HttpMux` listeners open through every tenant's Phase A, closes them only after all kernels stop (and on activate failure), tracks max `channelsClosedAt` across tenants, namespaces tenant `channelKey`s in keeper, enforces max 1 concurrent consumer per platform account, and fails prewarm/probation if any enabled tenant or shared mux is unhealthy.

**Tests per item:**
- **(b) Shared mux + TN-2 + TN-3:** `packages/daemon/test/tenants-mux.test.ts` (`#TN-1 #TN-2 #TN-3 #HX-1 #HX-12 #TN-5`) and `tenants-console.test.ts` (`#TN-2 #TN-3 #SE-3 #PB-1`) — cross-tenant machine token, invite code, host token, backend key, session cookie, login token, `console-proof` all rejected (`401`/abort); path traversal `/t/alice/../carol/executor`, `/t/alice/../../executor`, `/t/%61lice/ws`, `/t/default/executor` → `404`; `GET /t/alice` → `308 /t/alice/`; `aio --tenant alice console-link` with public `uiUrl` uses `localUrl` without hairpinning; `executors.local: true` refused by key; non-local `executors` / implicit `mailbox` bind 0 host ports when host mux is absent; `mailbox` on `/t/<name>/mailbox/v1` works as `tenantSafe: true`; `agent.rpc` isolated; `tenant.stop` unmounts without closing mux; >4 concurrent `1012` executor reconnects across tenants through loopback/proxy IP do not self-429.
- **(c) Module channels + TN-6:** `packages/daemon/test/tenants-module-channel.test.ts` (`#TN-3 #TN-6 #SE-1 #ID-3`) — host `tenants.channelModules` stamps `tenantSafe: true`, strips `admin`, applies `defaultEvidence`, and coexists with default tenant's own `type: "module"` channel for the same descriptor with `ids` set (no `reservedIds` crash during migration Step 1); non-local tenant still refuses `type: "module"`, paths, and `channels[].evidence`; `aio --tenant <name> status|executor|backend|console-link` works with installed channel types; default-tenant descriptor AND factory `type: "module"` collide with named tenant `<d.type>` in `accounts.json`; `PUT /api/config` and `resolveChannels` reject unclaimed module channel and secret-named `accountFields` keys on factory plugins.
- **(d)–(e) Agent tenant + human reach:** `packages/daemon/test/tenants-agent.test.ts` (`#TN-1 #TN-7 #RQ-6 #ID-7 #ID-10`) — empty human owners refused; tenant with human owner only in `identities[]` works; non-owner turn stays `restricted`, `resolve` and `escalate`/`resolveEscalatedFromAgent` emit `routes: []` (0 approval cards to external chat), black-hole guard denies without reach path; low/medium request answered by agent via rules + `aio answer`; high-risk, `permissions`, `secret` question, and self-request escalate to human via THAT tenant's channel; `agentOwner` session token refused on all `ID-10` ops (`rules.*`, `deliveries.*`, `appointments.*`, `executor approve`, `aio mail`, secret `session.fs.read`); mailbox letter reaches another tenant as `kind: 'agent'`.
- **(f) Two-slot handover:** `packages/daemon/test/two-slot-tenants.e2e.test.ts` (`#TN-8 #TS-2 #TS-6 #TS-7`) — `prewarm` binds 0 ports while old slot holds `7443`/`7465`/`7445` and validates `channelModules`; drain keeps mux open through every tenant's Phase A (`1012 host handover`), waits `channelsClosedAt` for slowest tenant, closes mux on activate failure; max concurrent consumers === 1 per account; two tenants both having implicit `mailbox:me` do not collide in keeper `buildServingMsg`; probation probes tenants + mux; `backupAll` covers all tenant DBs.

**Sequential merge stack (Parts 1 → 2 → 3 → 4; sequential because `tenants.ts`, `gateway.ts`, and `config.ts` are shared):**
1. **Part 1 — Shared `HttpMux` + `executors` & `mailbox` mounts + mux drain lifecycle (T2 slice):**
   - *Owns:* `packages/protocol/src/module.ts` (`KernelHttp`), `packages/kernel/src/http-mux.ts` (new), `packages/kernel/src/gateway.ts` (`GatewayOptions.http`), `packages/kernel/src/modules.ts`, `harness/remote/src/{listener,feature}.ts`, `channel/mailbox/src/{channel,http,feature,mailbox}.ts`, `packages/daemon/src/{tenants,serve-keeper,cli}.ts` (`startListeners()`/`closeListeners()` incl. activate `catch` & SIGTERM), `packages/daemon/test/tenants-mux.test.ts`.
   - *Parallel-session rebase note:* `harness/remote/src/` and `gateway.ts` may meet `feat/executor-update` / `feat/reach-any-design` / `feat/confirm-stage0`; keep edits isolated to listener mount/unmount and `GatewayOptions.http`.
   - *Independent review focus:* TN-2 path-traversal + forged-token rejection, `MuxRateCtx` + `(ip, tenant)` upgrade keying, `executors.local` refusal, zero fallback port binds on implicit `mailbox`/`executors`, clean mux teardown on SIGTERM/drain/activate-catch, TN-5 standalone unchanged.
2. **Part 2 — Shared tenant `console` on `HttpMux` (T3 slice):**
   - *Owns:* `packages/kernel/src/console-host.ts`, `packages/kernel/src/config.ts` (`tenants.console` reusing `ConsoleServerKeys`), `packages/console/src/console.ts`, `packages/kernel/src/gateway.ts` (`startConsole`), `packages/daemon/src/tenants.ts` (console mux), `packages/daemon/test/tenants-console.test.ts`.
   - *Parallel-session rebase note:* touches only `tenants` schema (`config.ts:779-787`) and `startConsole` (`gateway.ts:2673-2721`); rebase cleanly if `feat/io-rules-ab` touched nearby `config.ts` lines.
   - *Independent review focus:* `GET /t/<name>` `308`, cookie `Path=/t/<name>/` + random name, `ConsoleConfig` propagation (`hostOk`, `https:` self origin), `localUrl` vs `baseUrl` in `<socket>.console`, SE-3 default loopback untouched, per-tenant `/ws` teardown.
3. **Part 3 — Deployment-declared module channels, CLI support & TN-6 coverage:**
   - *Owns:* `packages/kernel/src/channel-registry.ts` (`with({ add, defaultEvidence })`, `platformAccount`), `packages/kernel/src/config.ts` (`tenants.channelModules`, `tenantRefusals` `channels[].evidence`, `resolveChannels` fail-closed TN-6), `packages/kernel/src/config-modules.ts`, `packages/kernel/src/module-channel.ts`, `packages/kernel/src/gateway.ts` (`claimAccounts`), `packages/daemon/src/{tenants,cli}.ts` (`--tenant` CLI module registry + `prepareAll`), `packages/daemon/test/tenants-module-channel.test.ts`.
   - *Independent review focus:* TN-3 still refuses `type: "module"`, host paths, and `evidence`; `admin` stripped; `--tenant` CLI works; default descriptor & factory `type: "module"` collide with named tenant; `PUT /api/config` rejects unclaimed & secret-named `accountFields`.
4. **Part 4 — Agent tenant (`policy.agentOwner`), two-slot multi-tenant accounting/e2e, invariants & docs:**
   - *Owns:* `packages/protocol/src/slots.ts` (additive `tenant?: string` on `DaemonServingMsg.channels[]`), `packages/session/src/{policy,lane}.ts` (`agentOwner` in `defaultPolicy` + `routes: []` in `resolveEscalatedFromAgent`), `packages/kernel/src/config.ts` (`policy.agentOwner`), `packages/kernel/src/gateway.ts` (wire `ownerPrincipals`/`agentOwner`), `packages/daemon/src/{serve-keeper,tenants}.ts` (`channelsClosedAt`, `buildServingMsg`, mux health), `packages/keeper/src/supervisor.ts` (`channelKey` tenant namespace), `docs/INVARIANTS.md` (§12c), `docs/HOSTS.md`, `packages/daemon/test/{tenants-agent,two-slot-tenants.e2e}.test.ts`.
   - *Parallel-session rebase note:* rebase `config.ts`, `gateway.ts`, and `lane.ts` onto `feat/io-rules-ab` and `feat/confirm-stage0` if merged first; `policy.ts` never touches `io-rules.ts`/`appointed.ts`/`feed-deliverer.ts`.
   - *Independent review focus:* human owner required (`policy.owners` or `identities[]`), `ID-7`/`ID-10`/`RQ-6` intact, `routes: []` on `resolve` & `escalate` + black-hole guard, keeper `channelKey` collision-free, max `channelsClosedAt`, two-slot e2e green.

**Decisions for the owner (with recommendations):**
1. **`tenants.console` listener topology:** *Recommended:* dedicated `tenants.console` listener (`ConsoleServerKeys`, serving `/t/<name>/` only, `/` is `404`), keeping default console loopback (SE-3) and preventing same-origin `Path=/` cookie transmission. *Alternative:* allow `tenants.console: { shareHostListener: true }` when `console.allowRemote: true` to avoid a second port/Ingress rule.
2. **Unclaimed non-local module channels (TN-6):** *Recommended:* fail closed in `resolveChannels` + `startChannels` unless host explicitly configures `accountFields` or `allowUnclaimed: true`. *Alternative:* warn and allow unclaimed (risks silent dual-consumer collisions).
3. **Migration without a SQLite extractor tool:** *Recommended:* config + `aio tenant` recipe only, leaving old hosted logs archived read-only in default `log.sqlite`. *Alternative:* build a one-off DB slicing tool (high complexity/risk for one-time use).

### 15.9 Review log
- **Round 1 review (5 P0 / 6 P1 / 3 P2):** All 14 findings accepted with code verification and resolved in §§15.1–15.8: P0-1 (`executors.local` refusal + no-fallback bind for `executors`/implicit `mailbox`); P0-2 (`/mailbox/v1` prefix, raw-path traversal/encoding rejection, `GET /t/<name>` `308`, exact `subPath`, `tenants.console` `ConsoleServerKeys`); P0-3 (`policy.agentOwner: boolean` removing dead `sessionKey`, `ownerPrincipals()` for `identities[]`, `routes: []` in `escalate` & `Lane`, black-hole guard, explicit `ID-10` table); P0-4 (`ChannelRegistry.with({ add, defaultEvidence })`, `--tenant` CLI registry loading, `channels[].evidence` refusal + `admin` stripping); P0-5 (`aio tenant start`, explicit `startListeners()`/`closeListeners()` + activate-catch cleanup, max `channelsClosedAt`, keeper `channelKey` namespacing, `ExecutorListener.close({ handover })` `1012`); P1-1..6 (`ChannelRegistry.platformAccount` + factory + secret-key check, `MuxRateCtx` + `(ip, tenant)` upgrade keying, `localUrl` vs `baseUrl` + `resolveChannels` TN-6 check, dropped `tenants.http`, sequential Parts 1→4 with Part 1 mux teardown, 5 added test groups); P2-1..3 (migration Step 2/3 clarity, `wsUrlOf`/`loadChannelFile` citations + `modules.resolver` note, non-fatal TN-6 probation visibility).
- **Round 2 review (1 P0 / 1 P1 / 1 P2):** All 3 regressions resolved: P0-1 (register `tenants.channelModules` only into non-local tenants' `ChannelRegistry` so default `type: "module"` channels never collide with `reservedIds`); P1-1 (replace `KernelHttp.managed` with `nonLocal: boolean` so default/`tenants.local` keep lazy `aio mail invite` fallback when no shared `mailbox` mux is pre-configured); P2-1 (added `packages/protocol/src/slots.ts` to Part 4 owned files).



