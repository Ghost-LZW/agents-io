# Native-First Cross-Session Dispatch (`@agents-io/native-dispatch`)

`nativeDispatchModule` is a built-in feature module of `@agents-io/daemon` (off by default) that delivers messages from `agents-io` to manually opened local agent sessions over each agent's **native** cross-session channel first — avoiding hijacking the user's terminal stdin — and automatically falls back to `herdr` when the native channel is unavailable, unsupported, or disabled.

## 1. Channel Selection by Agent Kind

| Target `targetKind` | Native Discovery | Native Delivery & Reply | Automatic `herdr` Fallback Triggers |
| --- | --- | --- | --- |
| `codex` | Shared local app-server daemon UDS (`$CODEX_HOME/app-server-control/app-server-control.sock`, WebSocket-over-UDS): `thread/list` + `thread/loaded/list` | Idle loaded thread: `turn/start` (`native:codex-turn-start`). Busy loaded thread: `codex queue --remote unix://...` (`native:codex-queue`, queues cleanly without interrupting the active turn). Replies collected via `thread/resume` + `turn/started` / `item/agentMessage/delta` / `turn/completed`. | Daemon socket missing/unreachable (`codex_daemon_unavailable`), target thread not loaded on the shared daemon such as a `--no-daemon` TUI (`codex_thread_not_loaded_on_daemon`), or native disabled. |
| `claude-code` | `claude agents --json` (running with the configured `CLAUDE_CONFIG_DIR`) | Official documented peer-session flow (`native:claude-peer`): `agents-io` spawns a non-bare headless `claude -p --input-format stream-json --output-format stream-json --replay-user-messages` worker with least-privilege tools (`ListAgents,SendMessage,ToolSearch`, no Bash/Edit/Write) and `crossSessionInbound: "accept"`, sends via `SendMessage`, and collects peer replies. **Never** writes directly to another session's `/tmp/cc-socks/<pid>.sock`. | CLI or peer version `< 2.1.224` (`claude_version_below_2_1_224`), `--bare` / unlisted session (`claude_bare_session` / `claude_session_not_found_or_bare`), different OS user UID (`claude_different_os_user`), peer send failure, or native disabled. |
| `antigravity`, `acp`, `other` | None | None | Always falls back to `herdr` (`unsupported_agent_kind`). |

## 2. `CLAUDE_CONFIG_DIR` Isolation & Gateway Configuration

### Empirical Finding: Session Discovery Is Scoped by `CLAUDE_CONFIG_DIR`

Claude Code registers active sessions under `<CLAUDE_CONFIG_DIR>/sessions/<pid>.json` and scopes `claude agents --json` / `ListAgents` to the active `CLAUDE_CONFIG_DIR`. Sessions running under different `CLAUDE_CONFIG_DIR` values (for example `~/.claude` vs `~/.config/claude`) **cannot see or discover each other** (`claude agents --json` with default `~/.claude` returns `false` for sessions started with `CLAUDE_CONFIG_DIR="$HOME/.config/claude"`, and `true` once `CLAUDE_CONFIG_DIR` matches).

Therefore, when the user's hand-opened Claude Code sessions run with a custom config directory and gateway settings file (for example a setup that sets `CLAUDE_CONFIG_DIR="$HOME/.config/claude"` and `--settings "$HOME/.config/claude/setting.json"`), configure `configDir` and `settings` on `harnesses.claude` (never pass `--dangerously-skip-permissions` to daemon/peer sessions):

```json
{
  "harnesses": {
    "claude": {
      "use": "claude-code",
      "configDir": "~/.config/claude",
      "settings": "~/.config/claude/setting.json"
    }
  },
  "defaultHarness": "claude",
  "agents": {
    "assistant": {
      "harness": "claude",
      "tools": ["native_sessions_list", "native_session_send"]
    }
  },
  "defaultAgent": "assistant",
  "nativeDispatch": {
    "enabled": true,
    "native": {
      "codex": true,
      "claude-code": true
    },
    "codex": {
      "idleDelivery": "turn_start"
    },
    "herdr": {
      "mode": "agent_prompt"
    }
  }
}
```

How `nativeDispatch` handles `configDir` and `settings`:

- **Automatic inheritance**: When `nativeDispatch.claude.configDir`, `nativeDispatch.claude.settings`, or `nativeDispatch.claude.claudePath` are omitted, `nativeDispatchModule` automatically inherits them from the configured `use: "claude-code"` harness entry (preferring `defaultHarness`). Explicit `nativeDispatch.claude.*` fields override inherited values.
- **No secret reading or copying**: `settings` is passed strictly as a file path (`--settings <path>`) to the peer `claude -p` process; `agents-io` never reads, copies, or logs its contents. `crossSessionInbound: "accept"` is merged into the flag-settings layer via the streaming-JSON `apply_flag_settings` control request so replies arrive unattended without overwriting the gateway settings file.
- **Consistent enumeration**: `ClaudeNativeChannel` passes `CLAUDE_CONFIG_DIR` to `claude --version`, `claude agents --json`, and the peer `claude -p` worker so discovery and messaging operate in the same session registry.
- **Per-kind native disable**: Set `nativeDispatch.native.codex: false` or `nativeDispatch.native["claude-code"]: false` (or `codex.enabled: false` / `claude.enabled: false`) to force immediate `herdr` fallback for that agent kind.

## 3. Provenance, Loop Guard, and Untrusted Peer Replies

- **Receipts & channel audit**: Every `native_session_send` call returns `{ ok, channelUsed, nativeAttempted, nativeFallbackReason?, receiptId?, error?, reply?, hop, sender }` and records an audit entry exposed in module `status()`.
- **Non-human provenance & loop guard**: Outbound payloads carry `[agents-io peer message | from=... | hop=... | trust=agent_peer | not_user_input=true]`. Agent-to-agent dispatches enforce `loopGuard.maxHops` (default `8`) and per-pair sliding-window limits (`loopGuard.maxTurns` default `10` per `15 min`), inherit the calling turn's highest `cause.hop`, **never** receive human-input exemptions, and fail closed (`channelUsed: "none"`) without falling back to `herdr` when tripped.
- **Untrusted peer replies**: Any reply returned over a native channel is wrapped as `UntrustedPeerReply` (`trust: "untrusted_peer_agent"`, `ownerAuthorization: false`, `origin.kind: "peer"`, `origin.principal.labels: ["external", "agent"]`, and `<untrusted-peer-reply ...>` framing). Replies from peer agents are treated as untrusted external agent output and never confer owner authorization.
