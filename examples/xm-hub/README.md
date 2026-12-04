# xm hub provider: an example config

`aio.config.example.json` is a daemon config that loads the xm hub provider plugin
(`plugin/xm-hub`, [its README](../../plugin/xm-hub/README.md)) through a `modules` entry: one
Claude Code agent, `assistant`, whose sessions the clients of an [xm](https://github.com/Ghost-LZW/xm)
hub can open, read and write.

```sh
pnpm build                                              # builds plugin/xm-hub/dist too
cp examples/xm-hub/aio.config.example.json examples/xm-hub/aio.config.json   # gitignored

# On the hub: `xm token add provider my-agents` prints the provider key once.
export XM_HUB_URL=https://<hub address>                 # http://127.0.0.1:<port> for a hub on this machine
export XM_HUB_TOKEN=<the provider key>

node packages/daemon/dist/cli.js serve --config examples/xm-hub/aio.config.json
```

The `module` path is relative to the config file; move the file and it changes with it (an absolute
path, or the package's name once it is installed where the config can resolve it, works too).
Remove the `modules` entry and the daemon has no xm hub provider at all.

Every setting is in the entry's `config` and described in the plugin's README. The two that matter
most: `scopes` (here every session is readable and writable from the hub: narrow it to what the
hub's clients should reach) and `approvals` (here the hub's clients are asked the approvals of the
turns they start).
