# Launch material from a file

Launch material (docs/design/launch-material) adds the owner's instructions to every launch of a
Claude Code or Codex session on a machine, after the session's own instructions. The file form needs
no tool at all: write the rules once, every agent on the machine starts with them.

## On the daemon (sessions it runs itself, and this machine's herdr tabs)

Copy `launch.md` somewhere of your own, edit it, and add to the daemon's config:

```json
"launchMaterial": { "file": "~/.config/agents/launch.md" }
```

Restart the daemon. The daemon's local executor (`executors.local`, this machine's herdr tabs) gets
the same section.

## On an executor (another machine)

Add the same section to that machine's executor config (`~/.config/aio-exec/config.json`) and
restart it (`aio exec run`).

## What you see

- The chat's `/status` says `launch sha256:<16 hex>` on its `Where:` line, and a session's placement
  (`SessionInfo.placement.launchMaterial`, what hosts and plugins read) carries the same rev; it
  changes when you edit the file (read again at each launch, an answer reused for 10 s).
- A Claude Code session has `LAUNCH_MATERIAL_REV` in its environment (hooks can read it).
- If the file cannot be read, the session starts without it and one notice says
  `launch material skipped (file): …`. With `"onFail": "refuse"` the session does not start instead.

## Rules for the file

- Plain text (Markdown), at most 32 KiB; a larger file is not used at all (never cut).
- No keys or tokens in it: a text that holds a credential is refused.
- A file ending in `.json` is read as `{ "v": 1, "rev": "…", "instructions": "…" }` instead.
- A session in the isolated posture (untrusted content) never gets it.

To ask a command instead (different text per harness, model or repository), set `"command":
["/absolute/path/to/program", "{harness}", "{model}", "{cwd}", "{repository}", "{machine}"]` in place
of `file`: it gets the same values as one JSON line on stdin and prints the JSON answer.
