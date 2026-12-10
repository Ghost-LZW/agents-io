# @agents-io/channel-alertmanager

Receive [Alertmanager](https://prometheus.io/docs/alerting/latest/alertmanager/) webhook
notifications inside agents-io and turn each notification group into a deterministic Chinese
markdown message.

This is the agents-io-native replacement for the standalone `alertmanager-feishu`
converter: Alertmanager posts v4 webhook JSON here, the channel renders severity / summary /
description / labels / UTC+8 times, and the normal agents-io routing + rules deliver the
message to an existing Feishu channel (Porygon / lark) without an LLM.

## Config (`type: "alertmanager"`)

```jsonc
{
  "type": "alertmanager",
  "account": "ops",
  "config": {
    "listen": "0.0.0.0:7470",
    "path": "/alertmanager",
    "token": "env:ALERTMANAGER_WEBHOOK_TOKEN", // static bearer; omit only on a trusted network
    "maxBodyBytes": 1048576
  }
}
```

Alertmanager side (`webhook_configs`):

```yaml
- url: http://agents-io.agents-io:7470/alertmanager
  send_resolved: true
  http_config:
    authorization:
      type: Bearer
      credentials: <token>
```

The channel is receive-only (`send()` always rejects). Repeated unchanged groups collapse to a
stable content-hash item id; a resolved group gets a different id so the recovery is delivered.

## Testing

```sh
pnpm exec vitest run channel/alertmanager
```
