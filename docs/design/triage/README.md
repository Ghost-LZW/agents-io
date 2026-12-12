# Agent triage: a model picks the session (`triage`)

Status: built (2026-12-11; group traffic and roles 2026-12-12, §3b). Operator surface: `docs/HOSTS.md`
§4.56; an example a fresh deployment starts from: `examples/triage/`. Promises: INVARIANTS TR-1 to
TR-9, IR-8, SI-2 and RF-21 amendments.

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

## 3a. Context: three layers (TR-4, TR-5)

The owner's rule: an agent must be able to reach all context, but what can be fetched is not
pushed. So the judge gets three layers.

1. **Pushed, because it is cheap, deterministic and bounded**: each candidate's owner-set role and
   its last finished turn in one line (the brief's own reduction, no model); the conversation's
   last 10 messages (source: the channel's `history` when it gives any, else what the module saw
   on matched conversations since it started; the gateway's own context inputs are per session,
   not per conversation, so they are not used); where this conversation's last message went
   (`daemon_triage`). One decision needs no model at all: a reply to a message a candidate's turn
   sent goes to that session (the outbound index, `KernelContext.sentBy`).
2. **The owner's preferences, as a file** (`triage.guide`): plain text such as "garden and
   irrigation to s:garden; anything about money to me". Read at each decision, so editing it is
   changing the routing; kept in git by the owner (the starter lives in the owner's handoffs
   repository).
3. **Fetched on demand**: two read-only tools, `triage_session_brief` and
   `triage_conversation_history`, which the judge calls only when it is unsure. They exist only
   for the judge's lane, only for the decision being made, at most 6 calls.

Each decision records what it had (sizes and sources, never content) on its row; `aio explain`'s
`redispatchOf.note` carries a summary and the row id.

## 3b. Group traffic and roles (2026-12-12, TR-6 to TR-9, IR-8)

A deployment that ran an external triage router (a pull consumer on a host queue, `aio tail` / `aio
ack` / `aio tell role:<label>`) on one busy chat account, with a few headless lead sessions,
measured that almost everything in its groups (about 95 %) is noise, that the valuable messages
mostly mention nobody, and that short follow-ups cannot be placed alone. Its RFC named four gaps;
each is now native, in the one routing path (no plugin):

| Gap | Native answer |
|---|---|
| Triage never saw observe-only traffic | `includeObserve` (TR-7): observed messages are judged; `drop` is an answer and their fallback, so the owner is never flooded; delivery is a notice with no reply route, so nothing goes back into the group |
| Targets were static session globs | `sessions: ["role:*"]` / `role:<label>` (TR-6): the judge sees each live role once with its card's scope, answers `role:<label>`, delivery resolves the holder like `aio tell role:<label>`; followed terminals a key pattern names are offered too |
| No drop, no window, no folding | `drop` (TR-7); `window` (the chat's last messages the module saw, dropped ones included, no channel call); `escalate` (`need_context` → the thread read from the channel, read-only, and a stronger agent); `fold` (one delivery per window per target and chat); `maxAgeMs` (a backlog is recorded, not delivered) (TR-8) |
| A non-owner's notice could not wake a headless lead opened for the owner (`start_failed: profile "restricted" changes tool permissions`) | TR-9: a headless session whose harness fixes permissions at launch but resumes is opened again on the same conversation under the turn's profile, and back for the owner's next turn. Nothing runs with more than its inputs allow, so no per-agent `wakeOn` grant (the RFC's proposal) and no `profile: "bypass"` workaround is needed |

And one thing the same deployment saw: a failed turn of a session someone other than the owner
started (an observed or a hub's session) was told to nobody (`non_owner_starter`). IR-8: the owner
gets it, with the failure code only.

Not taken from the RFC: a per-target cap (`max` per window) and a global pacer under the owner rate
limit (folding already makes a burst one delivery per window per chat); high-urgency bypass of
folding; replaying the router's `eval-cases.jsonl` (the fixtures in `triage.test.ts` are modelled on
its cases, without real chat content).

**Moving a deployment from an external router to this module**: (1) give the leads roles with a
scope (`aio role set <session> <label> --scope "…"`); (2) copy the router's guide to `triage.guide`
and turn on `triage` with `includeObserve: true`, `sessions: ["role:*"]`, `window`, `escalate`,
`fold`, `maxAgeMs` (`examples/triage/aio.config.json`), on the conversations the router consumed;
(3) take those conversations out of the binding that queued them for the router (`on: "host"`, `to:
"triage"`): rules come first, so while that binding takes a message, native triage never sees it;
(4) stop the router's consumer; (5) drop any `profile: "bypass"` given to leads only so triage could
wake them. To compare first, leave the binding and run the module on another conversation, or
compare `daemon_triage` rows with the router's decision log for the same hours.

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

### The context layers, live (2026-12-11)

A throwaway `aio serve` (no executor), a bridge channel, local Claude Code on haiku as both the
judge (with the two lookups in its `tools`) and two worker sessions with roles `garden` and
`billing`, and a guide file:

- "the drip line … is leaking again near zone 2" → `s:garden` per the guide; the prompt carried
  roles, each session's `lately:` line and the guide (row: `guide 212 B`, `3 lately`).
- A reply to `s:garden`'s answer (`parentMessageId`) → `s:garden`, no judge turn (`shortcut: reply`).
- "did we pay the plumber invoice for March twice?" → `s:billing`; the prompt had the two earlier
  messages (source `seen`: the bridge has no `history`) and "last message went to s:garden".
- An ambiguous "is the thing with #4471 sorted? check which session knows" → the judge made 2
  lookups and picked `s:billing` (the session whose first turn named invoice #4471).
- `aio explain` on each delivery: `redispatchOf.note` = why + `[2 roles, 3 lately, …; triage #N]`.

## 5. Not done

- **Candidates are not filtered by whether they can run the sender's turn.** A headless Claude Code
  session now reopens under the turn's profile (TR-9); one in a terminal tab still refuses a
  non-owner's restricted turn, and the module learns that only after the pick.
- **No buttons on the owner's message** to forward it to a session afterwards.
- **No `aio triage` command**: decisions are rows of `daemon_triage` and log lines; a delivery's
  `aio explain` names its row.
- **The module's own record of a conversation is in memory**: after a restart, a channel with no
  `history` starts with no earlier messages, `window` starts empty, and messages held in a fold are
  lost (their rows say `folded`).
- **Lookups on a remote judge** (an instance on an executor) go through the host's MCP the same
  way as any module tool; not yet run live with the judge on an executor.
- **A second executor on one machine replaces the first's session hooks** (found while testing:
  the throwaway executor rewrote the Claude Code, Codex and Gemini hook entries to its own state
  directory; reloading the real executor restored them). Not a triage issue; worth its own fix.
