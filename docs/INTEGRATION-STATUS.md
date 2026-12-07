# Integration Status (Persona runtime and native dispatch, 2026-12-03)

This document records the convergence state of the Persona integration and native cross-session dispatch work as of 2026-12-03. It was written on the branch `feat/always-on-io`; all of that branch is on `main` since, and nothing below was read again after that date. Persona-side feature expansion is paused here (Inbox AI twin work is shelved); future UI work will be built in a dedicated frontend repository on top of `agents-io` core.

## 1. Component Status

### `packages/persona-runtime` (`@agents-io/persona-runtime`)
- **Implemented**: Built-in daemon feature module (`personaRuntime`, off by default) registered in `packages/daemon/src/bundle.ts`.
  - Connects to local `runtime.sock` declaring `caps.assistant`, `caps.supervision_policy`, `caps.inbox_policy`, `caps.assistant_environment`, and `caps.modes`.
  - Maps the configured `personaRuntime.agent` harness kind to Persona's known `AssistantEngineKind` (`claude-code` -> `claude`, `codex` -> `codex`) on both `runtime.hello.agent` and every `listSessions()` row, logging an explicit warning in `start()` when unmapped.
  - Bridges session lifecycle (`session.start` including empty-prompt segment prepare, `session.send` with `client_msg_id` deduplication, `session.interrupt`, `session.modes`, `session.watch`/`unwatch`, `session.items` pagination, `session.close`), streaming deltas/items, phone-first interaction cards, `mcp.tools`/`mcp.call` assistant tools (`persona_assistant_tools` and `persona_assistant_call`, always offered while enabled), and LoopGuard exemption for `external:persona-runtime`.
  - Strips top-level bare `<persona-context>...</persona-context>` blocks (including nested blocks, without double-wrapping `params.context`) while preserving attributed `<persona-context kind="...">` blocks for collapsible app chips.
  - Implements full Inbox AI twin isolation posture (`origin: "inbox"` on dedicated `persona-rt-inbox:*` lanes, eager real worker PID attestation via `session.attest_origin`, Claude-only `isolatedPosture` locking `permissionMode` to `default`, disabling auto-memory and `allowAlways`, blocking lazy crash respawn via `requireEagerOpen`, native `--disallowedTools` + structured `deny_read_paths`, `forbid_elicitation`, and `force_command_ask`).
- **Docs**: [PERSONA-RUNTIME.md](./PERSONA-RUNTIME.md).

### `persona-plugin` (Go extension)
- **Implemented**:
  - Connector `channel{id, kind, name}` metadata on collected inbox things.
  - `contributes.inbox_scopes` (`inbox_scope.list` and `inbox_scope.channels`) with prefixed scope contribution id, background scope caching, `unavailable` on cache miss, and session merging.
  - Adapted to named Go SDK wire types.
  - Read-only `contributes.ui` `nav_page` management view backed by kernel `overview.read` (inbound channels, bindings/routes, watches, and backend/external client key metadata without raw secrets).

### `packages/native-dispatch` (`@agents-io/native-dispatch`)
- **Implemented**: Built-in daemon feature module (`nativeDispatch`, off by default) registered in `packages/daemon/src/bundle.ts`, exposing `native_sessions_list` and `native_session_send`.
  - **Codex**: Shared local app-server daemon over WebSocket-over-UDS (`thread/list` + `thread/loaded/list`), idle `turn/start` (`native:codex-turn-start`) and busy non-interrupting `codex queue` (`native:codex-queue`), reply collection via `thread/resume` + `turn/started` / `item/agentMessage/delta` / `turn/completed`; falls back to `herdr` when daemon is absent or target thread is unloaded (such as a `--no-daemon` TUI).
  - **Claude Code**: Official documented non-bare headless peer worker (`claude -p --input-format stream-json --output-format stream-json --replay-user-messages`, least-privilege `--allowedTools ListAgents,SendMessage,ToolSearch`, `crossSessionInbound: "accept"` via `apply_flag_settings` when `--settings <path>` is configured), `claude agents --json` enumeration, and automatic inheritance of `configDir`, `settings` (path only, never read/copied), and `executable` from `harnesses.<claude>`; falls back to `herdr` when version `< 2.1.224`, `--bare`, or different OS user.
  - **Other harnesses (Antigravity, ACP, etc.)**: Always fall back to `herdr` (`agent_prompt` or `pane_run`).
  - **Shared safeguards**: Per-agent-kind native toggle in config, delivery receipts & explicit `nativeFallbackReason` / `channelUsed` audit records, non-human outbound provenance tags, hop/pair loop guard without human-input exemption (fail-closed, no fallback bypass), and `UntrustedPeerReply` framing (`trust: "untrusted_peer_agent"`, `ownerAuthorization: false`, `origin.kind: "peer"`).
- **Docs**: [NATIVE-DISPATCH.md](./NATIVE-DISPATCH.md).

## 2. Verification Matrix

### Live-Verified
- **`native-dispatch` Codex round-trip** (isolated disposable `codex-cli 0.172.0` app-server UDS): `listSessions`, idle `turn/start` receipt + reply, and busy non-interrupting `codex queue` receipt + subsequent queued turn reply.
- **`native-dispatch` Claude Code round-trip** (two disposable non-bare `claude 2.1.322` sessions using gateway `CLAUDE_CONFIG_DIR` + `--settings` path without `--dangerously-skip-permissions`): `apply_flag_settings` `crossSessionInbound: "accept"`, cross-`CLAUDE_CONFIG_DIR` visibility isolation (`false` across different dirs, `true` in matching dir), and full bidirectional `SendMessage` receipt + untrusted peer reply capture.
- **`persona-runtime` main chat initial bring-up** (deployed on a cluster pod, Node `v22.23.4`, Claude `2.1.326`): daemon startup, `runtime.sock` registration, launcher discovery with `assistant` capability, switching main chat to `agents-io`, and first message single-reply round-trip.

### Unit-Tested / Statically Reviewed Only (Not Yet Live-Verified)
- **`persona-runtime` main-chat follow-up / control flows**: Back-to-back sends (`assistant.segment.check` after the `f7f00b0` `runtime.hello.agent` fix), interrupt/stop, permission cards, and daemon restart recovery — covered by unit tests (`persona-runtime.local.test.ts` 6/6, `module-lane-reuse.local.test.ts` 4/4), awaiting live verification report on the `f7f00b0` pod package.
- **`persona-runtime` Inbox AI twin (`origin: "inbox"`)**: Shelved by owner decision; passed six passes of read-only security review plus unit/kernel/harness tests (`permission-mode.test.ts` 9/9, `module-lane-reuse.local.test.ts` 4/4, `persona-runtime.local.test.ts` 6/6), never live-enabled.
- **`persona-plugin`**: `channel` metadata, `inbox_scopes`, named SDK wire types, and read-only `nav_page` — covered by Go unit tests (`go test ./...`), not live-deployed.

## 3. Known Remaining Items
- **Inbox isolated lane + gateway auth**: On hosts authenticating Claude Code via gateway `ANTHROPIC_BASE_URL` + `apiKeyHelper` in user `settings.json` (instead of direct login), `isolatedPosture` strips `settingSources: []` and `settings`. If Inbox AI twin is ever revived on such hosts, add an explicit allowlisted auth pass-through (e.g. `ANTHROPIC_BASE_URL` env plus single-key inline `settings: { apiKeyHelper }` or parent-fetched short-lived token) without re-enabling user `permissions.allow`, `hooks`, or `mcpServers`.
- **Management UI scope**: `persona-plugin` `nav_page` is read-only (no editing or key issuance/rotation/revocation). Full management UI will live in the new standalone frontend over `agents-io`'s existing console HTTP/WS API (`packages/console`) and `aio` CLI.
- **Node 22 SQLite startup notice**: On Node `v22.23.4`, one cosmetic `ExperimentalWarning` for built-in `node:sqlite` may still be printed to `run.log` at startup.
