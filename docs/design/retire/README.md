# Retiring a session (`aio retire`, feature `session.retire`)

Status: built (INVARIANTS PL-13). Owner's rule, 2026-12-11: a session retires only when its work is
done, wrapped up or handed off; never for being quiet (PL-9: `pane.closeIdleMs` and
`pane.maxOpenTabs` are off by default).

## What it is

One command an agent runs when it is finished, from inside its own session (the host's socket or an
executor's reach socket):

```sh
aio retire "<one line: what was done, what is left>" [--to <session|owner>] [--handoff <pointer>] [--timeout 2m]
```

Retiring is two steps, in this order: settle the handoff, then put the session away
(`session.archive`) and close the herdr tab agents-io opened for it (`session.close`, after the
running turn ends, so the command's own turn is not cut). Nothing is deleted: the next message to
the session puts it back and starts it again in a new tab, with `--resume`.

## Who takes the handoff

| Case | Goes to | Settled when |
|---|---|---|
| `--to <session>` | that session, as a tell (`body: handoff: <pointer>`) | that session takes it (its listener: pushed into its turn, or pulled) |
| no `--to`, upstream is an agent (it dispatched, spawned or waits on this one) | the upstream session, as above | as above |
| no `--to`, upstream is the owner (`--to owner` too) | a letter in the owner's inbox (`code: "tell"`, routed by the owner's IO rules) | at once: the inbox is durable |
| no upstream | a letter with the `--handoff` pointer; refused (`handoff_required`) without one | at once |

The direct upstream is the one notices already go to (`resolveSessionUpstream`,
`docs/design/notice-addressee`). With no upstream, the handoff's durable home is a workstream
handoff file (the format `sim handoff check` lints: front matter plus `Landed`, `Left, in order`,
`Waiting on the owner`, `Only in this session's head`, `Still running outside the session`); the
command carries only a pointer to it. Pointers before content.

## Ack, and what happens without one

A session handed the work must take it: the answer is `handing_off`, and the retiring session is
archived the moment the tell's listen item is `delivered`. If it is not taken within `--timeout`
(default 2 min, 5 s to 15 min, as an IO rule's agent step), the tell is withdrawn (so the work is
never in two places), the owner gets a letter saying so with the line and pointer, and the session
**stays open**. Errors are never silent and never retire anything.

## Refusals

`forbidden` (another session's key), `bad_request` (empty line, over 200 characters),
`handoff_required`, `children_running` (it still waits on sessions it gave work to: hand those on or
end the waits first), `already_retiring`, `archived`, `unknown_recipient`, `not_found`,
`no_owner_feed`.

## The owner

`aio retire --session <key> "<line>"` (frame `session.retire` with `sessionKey`): the same, with
the owner's standing. When the upstream is the owner, nothing is sent: the owner is the one acting.

## Not done

- A pending handoff (`handing_off`) lives in the daemon's memory: a daemon restart forgets it; the
  session then stays open and the tell stays with the session it was given to. Nothing is lost,
  nothing retires.
- The tab close after the running turn is likewise in memory (a restart in between leaves the tab
  open, the session archived).
