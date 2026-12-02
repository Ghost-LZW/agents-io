# GitHub Notifications Provider Example

A zero-dependency `poll`-mode event-source provider for `@agents-io/channel-provider` that polls the GitHub Notifications API using Node's built-in `fetch`.

## How It Works

1. Reads persisted `{ cursor, state, provider, account }` JSON from `stdin`.
2. Sends `GET <GITHUB_API_URL>/notifications` with:
   - `Authorization: Bearer <GITHUB_TOKEN>`
   - `?since=<cursor>` when a cursor is persisted
   - `If-Modified-Since: <state.lastModified>` when a `Last-Modified` header was persisted
3. For each notification, emits a JSONL `inbound` frame on `stdout` with:
   - `dedupKey: "<id>:<updated_at>"`
   - A normalized `InboundEnvelope` carrying a `text` summary and a structured `github.notification` `event` content block.
4. On HTTP `200` or `304`, emits a `{ "type": "state", "cursor": "<latest updated_at>", "state": { "lastModified": "..." } }` frame so the provider runtime persists progress only when the poll exits `0`.

## Configuration

Example channel entry using `secretRefs` (or `env` with `"env:NAME"`):

```json
{
  "type": "provider",
  "account": "github-notifications",
  "mode": "poll",
  "command": "node",
  "args": ["examples/providers/github-notifications/poll.mjs"],
  "intervalMs": 60000,
  "timeoutMs": 15000,
  "secretRefs": {
    "GITHUB_TOKEN": "MY_GITHUB_TOKEN"
  }
}
```

### Environment Variables

| Variable | Required | Description |
| --- | --- | --- |
| `GITHUB_TOKEN` | Yes | GitHub token with `notifications` scope. Injected via `env` or `secretRefs`; never logged or persisted in SQLite state. |
| `GITHUB_API_URL` | No | Override the API base URL (defaults to `https://api.github.com`). Useful for GitHub Enterprise Server or local mock testing. |
| `GITHUB_ALL` | No | Set to `"true"` to include already-read notifications. |
| `GITHUB_PARTICIPATING` | No | Set to `"true"` to only return notifications where the user is directly participating or mentioned. |

## Manual Smoke Test

```bash
echo '{"cursor":null,"state":null,"provider":"github-notifications","account":"github-notifications"}' \
  | GITHUB_TOKEN="$MY_GITHUB_TOKEN" node examples/providers/github-notifications/poll.mjs
```
