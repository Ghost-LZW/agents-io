# Persona Runtime Integration (`@agents-io/persona-runtime`)

`personaRuntimeModule` is a built-in feature module of `@agents-io/daemon` (off by default) that connects an `agents-io` daemon to a local Persona node over `runtime.sock` with `caps.assistant`.

## 1. Enable in `aio.config.json`

Add a `personaRuntime` section to your `aio.config.json`:

```json
{
  "harnesses": {
    "claude": {
      "use": "claude-code"
    }
  },
  "defaultHarness": "claude",
  "agents": {
    "assistant": {
      "harness": "claude",
      "tools": ["persona_assistant_tools", "persona_assistant_call"]
    }
  },
  "defaultAgent": "assistant",
  "personaRuntime": {
    "enabled": true,
    "runtime": "agents-io",
    "name": "agents-io",
    "launcher": "agents-io",
    "agent": "assistant"
  }
}
```

Required agent settings for Persona assistant tools and permission posture:

- Set `agents.<agent>.tools` to `["persona_assistant_tools", "persona_assistant_call"]` (recommended over `tools: true` so the assistant agent only mounts Persona's assistant tool bridge rather than every kernel host output/schedule/watch tool; `origin: "inbox"` lanes additionally narrow the host MCP token to these two tools at the kernel level). Without `tools` enabled on the target agent, the kernel does not mount the host MCP tool endpoint and `persona-runtime` suppresses the assistant-tool hint.
- Leave `agents.<agent>.profile` unset (do NOT set `"profile": "bypass"`): Persona controls permission mode per conversation (`default`, `acceptEdits`, `bypassPermissions`, `plan`), and setting a deployment-level `bypass` profile on the agent bypasses phone cards and node command gating on main chats.
- Leave `agents.<agent>.cwd` unset unless you want a fallback default; Persona pins the session working directory per conversation.
- **Supported harnesses**: Claude Code (`use: "claude-code"`) is the primary supported harness and is **required for the Inbox AI twin (`origin: "inbox"`)**. Codex over stdio is supported for non-inbox main chats via per-lane `ownProcess`, while shared Unix-socket Codex servers (and Inbox isolated posture on Codex) are refused with `launch_unsupported`.
- **Custom Claude config directory / model gateway**: If Claude Code authenticates via a custom `CLAUDE_CONFIG_DIR` and gateway settings file instead of `~/.claude` OAuth login, set `configDir` and `settings` (file path only; never copy secrets into `aio.config.json` and never enable `--dangerously-skip-permissions`) on `harnesses.claude`:

```json
{
  "harnesses": {
    "claude": {
      "use": "claude-code",
      "configDir": "~/.config/claude",
      "settings": "~/.config/claude/setting.json"
    }
  }
}
```

  See [NATIVE-DISPATCH.md](./NATIVE-DISPATCH.md) if you also enable native cross-session dispatch (`nativeDispatch`) against manually opened Claude Code sessions sharing that `configDir`.

Optional settings:

- `socketPath`: Override the Persona runtime socket path. When omitted, `persona-runtime` checks `PERSONA_RUNTIME_SOCKET`, then `$PERSONA_HOME/runtime.sock` (expanding `~` and resolving relative paths against `$HOME`), then the legacy state dir if present, and otherwise `~/.persona/runtime.sock`.
- `assistantDir`: Explicit assistant working directory if different from the directory Persona passes on `session.start`.
- `agent`: Configured `agents-io` agent name to open `persona-rt:*` lanes with (defaults to the deployment's default agent).
- `answerFirst`: `'auto' | 'phone' | 'local'` for non-assistant sessions (assistant sessions always route approvals/questions to the phone first when the hub is connected).

Runtime notes:

- **Loop guard**: `persona-runtime` exempts its own principal (`external:persona-runtime`) from the peer same-pair turn limit on `persona-rt:*` and `persona-rt-inbox:*` lanes, because each Persona message is a person typing.
- **Command-gate interception**: Shell-word interception runs when the harness requests approval (`canUseTool` / `request.opened`) and when Persona's node-side `assistant_command_gate` inspects `Bash` permission cards. Commands a harness runs without requesting approval are not intercepted at approval time.
- If running from source, build the workspace packages first (`pnpm build`) or start the daemon on the same machine and OS user as `personad` so the daemon can connect to `runtime.sock`.

## 2. Enable in Persona

Once the `agents-io` daemon is running and connected to `runtime.sock`:

1. **Opt in the discovered launcher**: Enable the external launcher under **Settings → Discovered tools** (or via `PUT /api/v1/execution/discovered` with `{ "machine": "<machine-id>", "source": "agents-io", "launcher": "agents-io", "enabled": true }`).
2. **Verify the assistant machine**: Ensure the machine running `agents-io` is selected as the assistant machine.
3. **Select the launcher**: Choose `agents-io` under **Conversation defaults** (`assistant`) or **Main chat** (`assistant.main`).
4. **Keep API-kind purposes on compatible backends**: Keep API-kind purposes (such as Inbox triage/judge/draft and knowledge-base calls) on an API provider.
5. **Optional — Inbox AI twin (`origin: "inbox"`)**: To allow `agents-io` to run Inbox AI twin sessions, explicitly list `"agents-io"` in Persona's `manager.json` under `inbox.agent.trusted_runtimes`:

```json
{
  "inbox": {
    "agent": {
      "trusted_runtimes": ["agents-io"]
    }
  }
}
```

`agents-io` runs as a local process on `runtime.sock`, declares `caps.assistant`, `caps.inbox_policy`, `caps.assistant_environment`, and `caps.modes` (never `caps.remote_agent`), isolates `origin: "inbox"` sessions onto dedicated `persona-rt-inbox:<id>` lanes separate from main chat, eagerly spawns and attests the lane's real Claude Code child process PID via `session.attest_origin` (Inbox AI twin requires Claude Code; Codex refuses `isolatedPosture`), clamps `auto`/`plan`/`bypassPermissions` modes to `default`, passes native `--disallowedTools` rules and structured resolver checks for `deny_read_paths`, and enforces `forbid_elicitation` and `force_command_ask`.
6. **Supervision**: `agents-io` declares `caps.supervision_policy` when per-session instructions are supported; if supervision policy is disabled, configure `assistant.supervise` to a compatible supervisor launcher on the same machine.
