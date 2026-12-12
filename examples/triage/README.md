# Triage for a busy chat account (docs/HOSTS.md §4.56)

A deployment whose chat account sits in many group chats, with a few lead sessions that each own a
part of the work (`aio role set <session> <label> --scope "<what it leads>"`). Every message no
binding rule dispatched, in a matched chat, is judged by a cheap model turn:

- **`includeObserve`**: group messages that mention nobody here are judged too (TR-7). Most are
  dropped; the judge's own failures drop them too, so group traffic never floods the owner.
- **`sessions: ["role:*"]`**: the judge picks a role, not a session key (TR-6). `aio role handover`
  moves where the next message lands; no config edit, no reload.
- **`window`**: the judge sees the chat's last 12 messages the daemon saw (dropped ones too), without
  asking the channel each time; **`escalate`**: for a bare follow-up it answers `need_context`, the
  thread is read from the channel (read-only) and `judge-strong` decides (TR-8).
- **`fold`**: a burst from one chat to one lead is one delivery a minute; **`maxAgeMs`**: a backlog
  after a restart is recorded, not delivered (TR-8).
- A lead gets an observed message as a notice that says it was seen, not addressed; nothing it
  answers is sent into that chat. A headless lead opened for the owner runs that turn under
  `restricted` on the same conversation reopened, instead of failing (TR-9).

Run it with `AGENTS_IO_OWNERS=lark-bot:<your union_id>` and the bot's `LARK_APP_*` variables, then
start lead sessions and give them roles. Every decision is a row of `daemon_triage` (offered,
answer, outcome: `delivered`, `owner`, `dropped`, `folded`, `stale`); a delivery's `aio explain`
says why.
