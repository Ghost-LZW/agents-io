# Persona Runtime Integration (`@agents-io/persona-runtime`)

`personaRuntimeModule` is a built-in feature module of `@agents-io/daemon` (off by default) that connects an `agents-io` daemon to a local Persona node over `runtime.sock` with `caps.assistant`.

## 1. Enable in `aio.config.json`

Add a `personaRuntime` section to your `aio.config.json`:

```json
{
  "personaRuntime": {
    "enabled": true,
    "runtime": "agents-io",
    "name": "agents-io",
    "launcher": "agents-io"
  }
}
```

Optional settings:

- `socketPath`: Override the Persona runtime socket path. When omitted, `persona-runtime` checks `PERSONA_RUNTIME_SOCKET`, then `$PERSONA_HOME/runtime.sock`, then `~/.persona/runtime.sock`.
- `assistantDir`: Explicit assistant working directory if different from the directory Persona passes on `session.start`.
- `agent`: Configured `agents-io` agent name to open `persona-rt:*` lanes with (defaults to the deployment's default agent).
- `answerFirst`: `'auto' | 'phone' | 'local'` for non-assistant sessions (assistant sessions always route approvals/questions to the phone first when the hub is connected).

If running from source, build the workspace packages first (`pnpm build`) or start the daemon on the same machine and OS user as `personad` so the daemon can connect to `runtime.sock`.

## 2. Enable in Persona

Once the `agents-io` daemon is running and connected to `runtime.sock`:

1. **Opt in the discovered launcher**: Enable the external launcher under **Settings → Discovered tools** (or via `PUT /api/v1/execution/discovered` with `{ "machine": "<machine-id>", "source": "agents-io", "launcher": "agents-io", "enabled": true }`).
2. **Verify the assistant machine**: Ensure the machine running `agents-io` is selected as the assistant machine.
3. **Select the launcher**: Choose `agents-io` under **Conversation defaults** (`assistant`) or **Main chat** (`assistant.main`).
4. **Keep API-kind and Inbox-twin purposes on compatible backends**: Keep API-kind purposes (such as Inbox triage/judge/draft and knowledge-base calls) on an API provider and keep `inbox.agent` on a supported built-in launcher.
5. **Supervision**: If supervision policy is not enabled for a session, configure `assistant.supervise` to a compatible supervisor launcher on the same machine.
