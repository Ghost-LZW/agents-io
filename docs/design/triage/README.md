# Agent triage: a model picks the session (`triage`)

Status: built (2026-12-11). Operator surface: `docs/HOSTS.md` §4.56. Promises: INVARIANTS TR-1 to
TR-3, SI-2 and RF-21 amendments.

## 1. The problem

Binding rules route on fixed fields: channel, conversation, sender, labels, @, keywords. Many
messages cannot be routed that way: a chat where one person writes about the bills, the garden and
dinner plans, each of which belongs to a different agent session, or to the owner. Writing a
keyword rule for each is brittle. `docs/design/locus/C-mechanism-policy.md` item 7 left open where
this intelligence lives.

## 2. The answer, built from what exists

| Need | Existing piece |
|---|---|
| Hear the messages no rule took | `ModuleHooks.onUndispatched` (as `strangers` and `mailbox` do) |
| A model decides | a turn of a configured agent, in the module's own lane (`KernelContext.lanes`), as `persona-runtime` runs turns |
| Know what each session is for | its title (`session.rename`, SI-2); a session can now set its own (`aio rename me`) |
| Deliver as if it had been routed there | `KernelContext.redispatch` (the host's `inbound.redispatch`, the strangers module's admit) |
| Say why | `redispatchOf.note` in the explanation (`aio explain`) |
| Tell the owner | one message on `ownerRoute()`, as the strangers card |

Nothing new in the router, no new binding action, no model client or credential in agents-io.

## 3. Choices

- **Rules first, explicitly.** Triage only sees what no rule dispatched, and only on conversations
  the `match` list names. The deployment says exactly what is triaged; anything a rule can route
  stays a rule (cheap, explainable).
- **One line back, checked.** The model returns a session key from the offered list or `owner`.
  The module checks it against that list: a made-up key, prose or silence is `owner`, never a
  guess. The message is in the prompt as data between markers, with an instruction not to follow
  it; even a successful injection can only pick another offered session or the owner.
- **Owner on any doubt.** Judge failure, timeout, a refused delivery, a turn that cannot start:
  the owner gets the message, quoted, with why. Nothing is dropped.
- **Fresh judge each time.** `triage:judge` is reset before each decision: one message never sees
  another's text, and its transcript does not grow. One decision at a time.
- **The picked session answers the sender.** `redispatch` keeps the origin and reply route: the
  session's turn is the sender's (its profile too), and its answer goes back where the message
  came from.
- **Off by default.** `triage: { agent, match }` turns it on.

## 4. What the live test showed (2026-12-11)

A throwaway host with a JSONL bridge channel, a judge agent on local Claude Code (haiku) and a
throwaway executor running two worker sessions that each named themselves with `aio rename me`:

- The owner's message about a leaking drip line went to the garden session on the executor, which
  answered in the owner's conversation; `aio explain` showed `redispatchOf.note` with the judge's
  reason.
- A non-owner's message about a double-charged bill was picked for the billing session, which was
  opened for the owner (Claude Code, permissions fixed at launch) and could not run a restricted
  turn: `start_failed`. The module saw the failed start and sent it to the owner.
- A personal dinner invitation went to the owner.
- Right after a restart, before the executor reconnected, no session was online: the judge was
  offered none and the message went to the owner.

## 5. Not done

- **Candidates are not filtered by whether they can run the sender's turn.** A Claude Code session
  opened under the owner's profile refuses a non-owner's restricted turn; the module learns that
  only after the pick (and the sender sees "Failed" as for any turn that cannot start). Offering
  only compatible sessions for non-owner senders would need the session's opened profile in
  `AdminSession`.
- **No buttons on the owner's message** to forward it to a session afterwards.
- **No `aio triage` command**: decisions are rows of `daemon_triage` and log lines.
- **A second executor on one machine replaces the first's session hooks** (found while testing:
  the throwaway executor rewrote the Claude Code, Codex and Gemini hook entries to its own state
  directory; reloading the real executor restored them). Not a triage issue; worth its own fix.
