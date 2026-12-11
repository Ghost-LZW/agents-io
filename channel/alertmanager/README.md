# @agents-io/channel-alertmanager

Receive [Alertmanager](https://prometheus.io/docs/alerting/latest/alertmanager/) webhook
notifications inside agents-io and turn each notification group into a deterministic Chinese
markdown message.

This is the agents-io-native replacement for a standalone Alertmanager-to-Feishu converter:
Alertmanager posts v4 webhook JSON here, the channel renders severity / summary / description /
labels / UTC+8 times as a markdown text and a Feishu interactive card, and the package's feature
module (`alertmanager-delivery`) sends it through `kernel.send` (durable outbox, one
operation id per webhook POST) to the configured target channel, e.g. a lark-bot direct chat, without an LLM.

## Config (`type: "alertmanager"`)

```jsonc
{
  "type": "alertmanager",
  "account": "ops",
  "config": {
    "listen": "0.0.0.0:7470",
    "path": "/alertmanager",
    "token": "env:ALERTMANAGER_WEBHOOK_TOKEN", // static bearer; omit only on a trusted network
    "maxBodyBytes": 1048576,
    "targetChannel": "lark-bot",          // where alerts are delivered; all three required
    "targetAccount": "default",
    "targetConversation": "env:ALERT_TARGET_CHAT_ID"
  }
}
```

The feature module serves the alertmanager channel account `ALERTMANAGER_CHANNEL_ACCOUNT`
(default `ops`). Until it has installed its deliverer (or when the target is incomplete) the
channel answers 503, so Alertmanager retries.

Alertmanager side (`webhook_configs`):

```yaml
- url: http://<agents-io host>:7470/alertmanager
  send_resolved: true
  http_config:
    authorization:
      type: Bearer
      credentials: <token>
```

The channel is receive-only (`send()` always rejects). Each webhook POST gets a fresh operation
id, so Alertmanager's repeat notifications (`repeat_interval`) are delivered again rather than
de-duplicated by the outbox; the outbox retries one POST under its own id.

## Testing

```sh
pnpm exec vitest run channel/alertmanager
```
