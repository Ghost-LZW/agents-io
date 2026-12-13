# agents-io

**English** | [简体中文](README.zh-CN.md)

**Input and output infrastructure for agents.** Turn messages from different channels into a common envelope, expose Claude Code and Codex sessions as subscribable, resumable event streams, and deliver responses back to channels.

agents-io provides the plumbing. The host owns trust, approvals, model selection, tasks, and memory, and connects them through `Policy` hooks. See [Project scope](docs/POSITIONING.md) for the boundary.

## How it works

```text
Lark / email / private channel (JSONL) / terminal
                       │
                       ▼
                InboundEnvelope ─▶ Ingress (Policy) ─▶ Lane (one queue per session)
                                                              │ startTurn / steer / interrupt / respond
                                                              ▼
                                                   Claude Code / Codex harness
                                                              │ HarnessEvent
                                                              ▼
                          Multi-client subscriptions ◀── Hub (fromSeq, tier) ◀── SessionLog (seq)
                          Channel delivery           ◀── Compositor + Outbox (streaming cards, idempotency)
```

## Packages

| Package | Purpose |
| --- | --- |
| `packages/protocol` | Inbound envelopes, session events, commands, channel and harness interfaces, `Policy` hooks, out-of-process JSONL frames, and client frames. JSON Schemas live in `schema/`. |
| `packages/testkit` | Event stream, channel and harness conformance checks; `FakeChannel` and `FakeHarness`. |
| `packages/session` | In-memory or SQLite sequenced logs, subscriptions and snapshots, Lane batching, steering, reconciliation, and approval resolution, plus default policy, Outbox, and Compositor. |
| `packages/host-mcp` | The tools the model is offered: the kernel's channel-neutral output tools (`send_message`, `send_file`, `ask_choice`, `mention`, `reply_to`, `get_channel_context`) and the modules' tool groups, served over MCP; also the external MCP endpoint's server. |
| `harness/claude-code` | Runs Claude Code through the Claude Agent SDK; also the `aio tui` terminal takeover and its `aio tui-bridge`. |
| `harness/codex` | Uses `codex app-server` over stdio or a Unix socket; a host restart does not interrupt an active turn. |
| `harness/jsonl-bridge` | Connects harnesses written in any language over stdio (`use: "bridge"`), with the same declarations, stop and restart, and blob access as in-process ones; `serveHarness` serves an adapter as such a program. |
| `harness/acp` | Runs any Agent Client Protocol agent (Claude Code's ACP agent, Gemini CLI, codex-acp, …) as a harness (`use: "acp"`): capabilities from the agent's `initialize`, permission requests as approvals, `session/load` to resume. |
| `harness/remote` | Runs a session's harness on another machine (`use: "remote"`): the host side of the executor link, its invite-and-approve enrollment (`aio executor invite\|approve\|reject\|list`) and the feature module `executors` that listens for executors (`docs/design/host-executor/`). |
| `packages/executor` | The executor, the program on that other machine, run as `aio exec …`: `aio exec join <invite link>` once, then it dials the host and drives the harnesses its own config lists; subscription sign-ins stay on that machine. `aio exec observe` lists the Claude Code sessions someone started by hand in a terminal there and follows one, read only (`docs/design/observe-only/`); it also sends that list to the host, where `aio observe` shows it and `aio observe follow 1` brings one into a host session (read only; in a herdr pane, with its pane and whether it waits for an answer). On a machine with only the executor, `aio` is a link to the executor's program, made at install (`packages/daemon/README.md`, "Executors"); no daemon package is needed. Implementation note: `aio exec` hands over to the package's own program, `aio-exec`, with its own small dependency set. |
| `channel/lark-bot` | Official Lark/Feishu bot with a long-lived connection and streaming cards. Create an app with [create-lark-bot](https://github.com/Ghost-LZW/create-lark-bot), or from the console (`POST /api/bots/lark`, whose schemas live in this package's `schema/`). |
| `channel/mail` | Receives via IMAP and sends via SMTP, using DKIM/DMARC as identity evidence. |
| `channel/jsonl-bridge` | Connects private channels written in any language over stdio or a socket. |
| `packages/kernel` | The daemon kernel with no module in it: the gateway, config resolution, the module host and registries, the local socket, host and client protocol services, records, and the seam to the console. Depends on no channel or harness package; a registry not given is an empty one (`coreRegistries`), so it runs with only the channels and harnesses an embedder passes. |
| `packages/console` | The console API for web UIs: admin HTTP endpoints and `/ws`, login links, config editing with secrets redacted, and the admin routes channel and harness modules contribute. Depends on the protocol and the kernel only. |
| `packages/daemon` | The `aio` daemon and CLI: the composition root that registers the built-in channels, harnesses and feature modules (topic titles, model tool groups, owner commands, presets, stranger approval, and an optional external MCP endpoint for agents outside the daemon) on the kernel, wires in the console, and re-exports the kernel's and the console's API with them as the defaults. |
| `packages/daemon-e2e` | `aio-e2e` (`pnpm e2e`): end-to-end scenarios against the real Claude Code or Codex from the config, each in its own in-process daemon. Private; not part of the daemon package. |
| `examples/dev-gateway` | `aio-dev`, a compatibility wrapper for the former name of `aio`. |
| `examples/quickstart` | The quick start's config and stub agent (below). |

Optional integrations. None of them is needed to run the daemon:

| Package | Purpose |
| --- | --- |
| `channel/alertmanager` | Inbound Alertmanager webhooks rendered as deterministic Chinese text and a Feishu card, delivered to a configured channel through the outbox without an LLM. |
| `channel/http-webhook` | Inbound HTTP webhooks with HMAC-SHA256 verification, replay protection and SQLite durability. |
| `channel/provider` | A runtime for custom event-source providers (daemon and poll modes) with a durable cursor and dedup; `examples/providers` has one. |
| `packages/native-dispatch` | Message dispatch between Codex and Claude Code sessions that were opened by hand. |
| `channel/persona`, `harness/persona`, `packages/persona-runtime` | Connections to a [Persona](https://github.com/nwverse/persona) hub: a channel, a harness for the sessions it manages, and agents-io sessions as a Persona runtime. |
| `persona-plugin` | A Persona extension (Go) that connects a Persona assistant to the daemon as a backend. |

## Getting started

You need **Node.js 24 or later** (`node --version`) and **pnpm**. No pnpm? `corepack enable` provides the version this repository pins (`packageManager` in `package.json`). Corepack ships with Node.js 24; a later Node.js may leave it out (`npm install -g corepack`). Without root, run `corepack enable --install-directory ~/bin` and put `~/bin` on your `PATH`. Corepack asks before its first download; `export COREPACK_ENABLE_DOWNLOAD_PROMPT=0` skips the question. You can also skip corepack and run each `pnpm` command below as `npx pnpm@11.28.6 …`.

### Quick start (no account needed)

This runs the daemon with a stub agent that answers `echo: <your text>`. It needs no model, no account, no network, and nothing but Node.js. From a clone of this repository:

<!-- quickstart timeout=1200 -->
```sh
pnpm install
pnpm build
```

Start the daemon in the background with [`examples/quickstart/aio.config.json`](examples/quickstart/aio.config.json). That config has one harness, the stub agent [`stub-agent.mjs`](examples/quickstart/stub-agent.mjs), and keeps its data in `~/.agents-io/quickstart`, apart from any other `aio` daemon. The `aio` command is `node packages/daemon/dist/cli.js`; the build does not put it on your `PATH`.

<!-- quickstart background ready="serving on" -->
```sh
export AIO_CONFIG="$PWD/examples/quickstart/aio.config.json"
node packages/daemon/dist/cli.js serve &
```

When it says `serving on …`, send a message and wait for the answer:

<!-- quickstart expect="echo: hello" -->
```sh
node packages/daemon/dist/cli.js input --wait "hello"
```

It prints the input's id and `new_turn`, then `echo: hello`. If the input is rejected, `input --wait` prints why and exits 1. `node packages/daemon/dist/cli.js attach` talks to the same session interactively: type a line, `/help` lists the terminal's commands, and Ctrl-D leaves. To dispatch work and be told when it is done, without keeping a terminal open (`aio run --detach`, `aio wait`, `aio notify`), see "Dispatch and be told" in [docs/CHANNELS.md](docs/CHANNELS.md) §4 (in Chinese) and `aio help`; from a Lark chat alone, `/run <agent> <text>` and `/waits` (the same document, §2). Stop the daemon:

<!-- quickstart -->
```sh
kill $!
```

CI runs this quick start as written, in a clean environment (`pnpm standalone:check`; see [Testing](docs/TESTING.md)).

### A real agent

Write your own `aio.config.json` with a real harness as the default, for example:

```json
{ "harnesses": { "claude": { "use": "claude-code" } }, "defaultHarness": "claude" }
```

- `{ "use": "claude-code" }` runs Claude Code. It needs the `claude` CLI on your `PATH` (or `"executable": "<path>"` in the entry) and its login.
- `{ "use": "codex" }` runs Codex. It needs the `codex` CLI and its login.

The daemon reads `--config <path>`, then `$AIO_CONFIG` (unset it if you exported it above), then `./aio.config.json`. With no config file at all it runs Claude Code with no channels. The [daemon's README](packages/daemon/README.md) covers the configuration, the CLI and the host protocol. [`packages/daemon/aio.config.example.json`](packages/daemon/aio.config.example.json) is a fuller example, but it does not run as is: its `lark-bot` channel needs `LARK_APP_ID` and `LARK_APP_SECRET`, and its `bridge` channel needs `python3` and a `cwd` that is relative to the file.

### Another machine: the executor

A session's agent can run on another machine (a teammate's laptop, a server) while the daemon stays
where it is. On the host, `aio executor invite <name>` prints an invite link; on the other machine,
one command installs the executor and joins (no Node.js, no sudo; macOS and Linux, x64 and arm64):

```sh
curl -fsSL https://github.com/<this repo>/releases/download/exec-v<version>/install.sh | sh -s -- join '<invite link>'
```

After that, everything there is `aio exec …` (`aio exec run`, `aio exec status`, `aio exec --help`).
The [daemon's README](packages/daemon/README.md#executors-a-harness-on-another-machine-remote) covers
the host side.

### Codex App on macOS

Run `aio exec codex-app start` on the Mac and confirm `connected: true` with
`aio exec codex-app status --json`. Open a local chat in the app. The executor
can follow it and send messages to that same thread. If the app was already
running on its own, quit it normally first. See the [desktop guide](packages/daemon/README.md#codex-app-on-macos)
for setup, verification and build compatibility.

### Tests

```sh
pnpm test                 # Unit tests; live tests are skipped by default
```

The [E2E guide](docs/E2E.md) covers end-to-end tests with real Claude Code, Codex, and Lark, and the [documentation index](docs/README.md) covers the design and research. Both are currently in Chinese.

## License

[MIT](LICENSE)
