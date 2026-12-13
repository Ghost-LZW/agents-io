# Writing IO Rules

**IO Rules** (`rules` in `aio.config.json`, feature `io.rules`) provide one generic way to declare which events go to whom, after how long, and with what standing (`observe` or `answer`).

Channels, the owner's inbox, and other agent sessions are all targets in the same rule model — there are no hardcoded channel escalation delays and no special-purpose proxy-answering subsystem.

---

## Rule Anatomy

Each rule in `rules[]` has:

- **`id`** *(optional in runtime `aio rules add`, unique in config)*: identifier matching `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` (`default:` and `legacy:` prefixes are reserved).
- **`on`**: one or more event kinds:
  - Requests: `request` (all requests), `approval` (`tool_approval`, `file_change`, `permissions`), `question` (`question`, `elicitation`).
  - Notices: `failed`, `finished` (supports `when.minDurationMs`), `letter`, `stalled`, `notice`.
  - Machines: `machine` — a machine's state was set (`aio machine down <machine> --why … [--until …]` puts it into `maintenance`, `aio machine up <machine>` makes it `ready` again; `when.kinds` filters by the state).
- **`when`** *(optional)*: filter by `sessions` (exact key or `prefix*`), `agents`, `bindings`, `watched` (`true` | `false`), `hasWaiter` (`true` | `false` — whether a live non-owner waiter such as another agent session, a non-owner `Wait`, or a live non-owner blocking caller is waiting on the session; the owner's own waiting does not count), `kinds` (request kinds, the letter kind `problem` for `on: ["letter"]`, and the machine states `maintenance` / `ready` for `on: ["machine"]`: each event is filtered by the kinds of its own family, so a rule naming no letter kind takes every letter), `minRisk` / `maxRisk` (`low` | `medium` | `high`), or `minDurationMs` (when `on` includes `finished`).
- **`steps`**: ordered list of 1–16 timed steps:
  - `after`: delay such as `"0s"`, `"30s"`, `"10m"`, `"2h"`, `"24h"` (default `"0s"`).
  - `target`:
    - `{ "kind": "inbox" }` — owner's durable inbox (`aio requests`, `aio notify`, display clients).
    - `{ "kind": "channel", "channel": "<channel-id>", "account?": "...", "conversationId?": "...", "threadId?": "..." }` — any configured channel (`env:VAR` supported in config).
    - `{ "kind": "agent", "sessionKey": "<session-key>" }` — another agent session (delivered via `listen_items` + `WN-3`).
    - `{ "kind": "affected" }` — the sessions the event concerns (notice events, `standing: "observe"`): for a `machine` event, the sessions running on that machine and the sessions waiting on or asking them.
    - `{ "kind": "default_answer" }` — assume validated declared defaults on eligible non-high-risk questions.
    - `{ "kind": "expire" }` — expire an unanswered request and park its turn cleanly (never synthesizes `deny`).
  - `standing`: `"observe"` or `"answer"` (required on `agent` targets; defaults to `"answer"` for requests and `"observe"` for notices on `inbox` / `channel`; omitted on `default_answer` / `expire`).
  - `timeout`: time limit for `agent` + `standing: "answer"` steps (`"5s"` to `"15m"`, default `"2m"`). Timeout always passes the request on to the next step — it never answers.
  - `burst` *(optional, `channel` steps only)*: `{ "maxPerWindow?": 3, "window?": "5m" }` (`maxPerWindow` in `1..100`, `window` in `1s..24h`). Controls channel-agnostic notice burst folding for excess non-critical notices per `(destination, category)` window into one `"+N more"` summary message while keeping every individual notice in the owner's inbox.

---

## Worked Example: Quiet Inbox → 30s Chat Channel → 2h Reminder → 24h Park

This setup keeps every request quiet in the owner's inbox at `0s`, pushes to `chat-channel` only if unanswered after `30s`, sends one reminder on `chat-channel` at `2h`, and expires & parks the turn at `24h`. Answering in the inbox within `30s` cancels the channel push completely.

```json
{
  "rules": [
    {
      "id": "owner-requests",
      "label": "Inbox first, escalate to chat-channel after 30s",
      "on": ["request"],
      "steps": [
        { "after": "0s",  "target": { "kind": "inbox" }, "standing": "answer" },
        { "after": "30s", "target": { "kind": "channel", "channel": "chat-channel" }, "standing": "answer" },
        { "after": "2h",  "target": { "kind": "channel", "channel": "chat-channel" }, "standing": "answer" },
        { "after": "24h", "target": { "kind": "expire" } }
      ]
    },
    {
      "id": "owner-notices",
      "label": "Failed turns (unhandled), letters, and long finished turns",
      "on": ["failed", "letter", "finished"],
      "when": { "hasWaiter": false, "minDurationMs": 300000 },
      "steps": [
        { "after": "0s", "target": { "kind": "inbox" }, "standing": "observe" },
        {
          "after": "0s",
          "target": { "kind": "channel", "channel": "chat-channel" },
          "standing": "observe",
          "burst": { "maxPerWindow": 3, "window": "5m" }
        }
      ]
    }
  ]
}
```

### Adding Bounded Agent Triage

To let `helper-agent:main` triage low-risk requests from `worker-agent` before falling through to the owner's inbox and `chat-channel` schedule above, add one more rule:

```json
{
  "id": "helper-low-risk",
  "label": "Helper agent triages low-risk worker requests",
  "on": ["request"],
  "when": {
    "agents": ["worker-agent"],
    "kinds": ["tool_approval", "file_change", "question"],
    "maxRisk": "low"
  },
  "steps": [
    {
      "after": "0s",
      "target": { "kind": "agent", "sessionKey": "helper-agent:main" },
      "standing": "answer",
      "timeout": "2m"
    }
  ]
}
```

What happens when `worker-agent` opens a request:

1. **High-risk requests** (`elevated`, `permissions`, `secret` questions, etc.) skip `helper-low-risk` automatically (`RQ-6`) and enter `owner-requests` (`0s` inbox → `30s` `chat-channel` → `2h` reminder → `24h` park).
2. **Low-risk requests** are delivered to `helper-agent:main` with a server-side single-request grant. `helper-agent:main` answers with the ordinary CLI command (or the opt-in `answer_request` MCP tool if enabled on that agent):
   ```bash
   aio answer worker-agent:1 req_42 --allow --note "Safe workspace read"
   # or pass on to the owner with a note:
   aio answer worker-agent:1 req_42 --turn turn_1 --pass-on --note "Both samples passed. Which should we use?"
   ```
3. If `helper-agent:main` answers, `owner-requests` channel steps never fire, the answer is recorded honestly as `by.kind = "agent"` with `ruleId: "helper-low-risk"`, and the owner can audit (`aio requests --by-agent`) or overturn it (`aio requests overturn <sessionKey> <requestId> [--revoke-rule]`).
4. If `helper-agent:main` passes on, finishes without answering, fails, or hits its `2m` timeout, the grant is revoked and the request enters human waiting with a fresh `waitingSince` clock (`0s` inbox with the pass-on note → `30s` `chat-channel` → `2h` reminder → `24h` park).

---

## Answering the original question

In the example above, the owner can inspect the findings and answer the same one-question request from another client.

```bash
aio requests --session worker-agent:1
aio answer worker-agent:1 req_42 --turn turn_1 --text "Use sample A"
```

Copy the turn id from the request to avoid answering a later question that reused its id. Passing on requires the assigned session. Include the checks you ran and the decision still needed in `--note`. The request stays open until someone answers, the runtime withdraws it or its waiting policy settles it. Handover only moves the grant when the original rule still authorizes the successor. Otherwise the person can answer in place.

## Managing & Dry-Running Rules at Runtime

Full rule management is **owner-only** (`ID-10`), while an agent running inside its own session may use the same `aio rules` verbs over reach to manage additive rules for its own session only (see [Rules an Agent Adds for Itself](#rules-an-agent-adds-for-itself)):

```bash
# List active rules (config, runtime, lowered legacy, and built-in defaults)
aio rules list [--all] [--json]

# Dry-run an event without mutating state or sending anything
aio rules test --event machine --machine box-a --machine-state maintenance --json
aio rules test --event approval --agent worker-agent --req-kind tool_approval --risk low --json
aio rules test --event approval --agent worker-agent --req-kind tool_approval --risk high --json
aio rules test --event failed --session observe:my-terminal --json
aio rules test --event failed --watched --json
aio rules test --event failed --has-waiter --json
aio rules test --event failed --no-waiter --json

# Add a runtime rule from a JSON file or flags
aio rules add --file ./rule.json --json

# Remove a runtime rule or revoke a static/legacy rule (built-in default:* rules cannot be removed)
aio rules remove helper-low-risk --json
```

---

## Rules an Agent Adds for Itself

An agent session can run the same `aio rules list | add | remove | test` verbs from its shell on any machine (over the local socket or an executor reach socket, features `reach.rules` / `agent.rpc.rules`) to add escalation or notice rules for **its own session only** (`IR-6`).

```bash
# Example: if my own questions go unanswered for 10s, also send them to the owner's chat channel
aio rules add --on question --channel chat-channel --after 10s --json
aio rules list --json
aio rules test --event question --req-kind question --risk low --json
aio rules remove <id> --json
```

Constraints enforced by the host:

- **Forced own-session scope**: the host sets `when.sessions` to `[<caller-session>]`. Any rule naming another session, a wildcard/prefix (`*`), `when.agents`, or `when.bindings`, or any call from an unmapped/isolated/guest/stranger/restricted session, is refused (`forbidden` / `unauthorized`).
- **Owner-named destinations only**: allowed targets are `inbox`, or a `channel` destination `(channel, account, conversationId, threadId)` that an active owner rule (`config`, `runtime`, or lowered `feed.routes`) in the same tenant already names. `agent`, `upstream`, `default_answer`, `expire`, and custom `burst` are refused. A session rule never grants `standing: "answer"` to anyone other than the owner, and if the owner later removes the backing owner rule, the session rule's channel step stops firing automatically.
- **Strictly additive**: in the planner, every owner/config/legacy/default rule sorts strictly before `source: "session"` rules regardless of `priority` or `specificity`. A session rule adds deliveries (e.g., an earlier `10s` channel push) without removing, delaying, or suppressing the owner's deliveries, weakening burst folding (`3 per 5m`), or flipping empty-config headless auto-deny.
- **Bounded & session-lived**: at most `5` active rules per session (`4` steps per rule), with a minimum `10s` `after` delay on request channel steps. Session rules end automatically when the session closes, ends, or is archived.
- **Visibility & tenant isolation**: an agent's `aio rules list` and `aio rules test` see only its own session rules (never owner or other-session rules). The owner sees all session rules with `source: "session"` and `by:session:<key>` in `aio rules list --all` and can remove any of them with `aio rules remove <id>`. Under tenants (`TN-1`), a session only gets its own tenant's owner destinations.

---

## Built-In Defaults & Migrating Legacy Config

Three built-in rules keep requests intact, route session notices to their direct upstream, and tell who a machine's maintenance concerns:

- `default:request-lifecycle`: `0s` inbox (`answer`), `10m` `default_answer` (eligible non-high-risk questions with declared defaults), `24h` `expire`.
- `default:notice-upstream`: `0s` `upstream` (`observe`) — routes each session notice (`failed`, `stalled`, `notice`, and `finished` when `waits.turnNoticeAfterMs > 0`) to its direct upstream (owner inbox only when the owner is that upstream, upstream agent session when an agent dispatched or spawned it, or nobody when none exists — still recorded in `aio items`). `letter` notices (`tell` to owner) and host operational notices still route to the owner's inbox.

- `default:machine-maintenance`: on `machine` with `when.kinds: ["maintenance"]`, `0s` `affected` (`observe`) and `0s` `inbox` (`observe`): the sessions on the machine, those waiting on or asking them, and the owner are told why and until when; nobody else. Anyone who later uses the machine (a new session there, a read of it) is refused with the same why and until.

Any rule, a built-in one too, can be paused and resumed (`rules.setEnabled { ruleId, enabled }`, feature `io.rules.pause`; the Rules view's Pause); a built-in one is never removed. To change one, pause it and add your own.

Existing `feed.routes`, `policy.requests` (`agents.*.requests`, `bindings[].requests`), and `policy.appointments` remain supported throughout `v1.x` as `source: "legacy"` lowered rules (deprecated; removal no earlier than `v2.0`):

| Legacy Config | Equivalent in `rules[]` |
|---|---|
| `feed.routes` (`push: "immediate"`) | `{ after: "0s", target: { kind: "channel", ... } }` + timed reminder steps |
| `feed.routes` (`push: "on_reminder"`) | Timed `{ after: "10m" / "2h", target: { kind: "channel", ... } }` steps (quiet at `0s`) |
| `policy.requests` / `agents.*.requests` / `bindings[].requests` | Scoped `when` + timed `channel` / `default_answer` / `expire` steps |
| `policy.appointments` | `{ when: { sessions/agents, kinds, maxRisk }, steps: [{ after: "0s", target: { kind: "agent", sessionKey }, standing: "answer", timeout }] }` |

An appointment is just such a rule (decision 86): the agent it names answers with `aio answer` like any agent a rule gives `standing: "answer"`. An appointment that named both sessions and agents becomes two rules (`legacy:appoint:<id>` with the sessions, `legacy:appoint:<id>:agents` with the agents), since a rule's conditions all hold. `aio appoint` is gone: write `aio rules add --on request --agent worker --kinds question --max-risk medium --delegate s:reviewer --standing answer --timeout 60s`.

---

## Safety Guarantees

- **High-risk, `permissions`, `secret` and `requireHuman` requests** are always human-only (`RQ-6`), for every session. A terminal a person opened and a pane the host opened follow the same answer rules as any other session: an agent your rule names may answer their cards (its answer is pressed as keys in the pane, as yours is) and may itself be a terminal you opened.
- **No self-answering and no cycles**: an agent can never answer its own session (`self_resolution_forbidden`, exit `77`) and causal/live delegation cycles or `maxDelegationDepth` overflows are blocked.
- **No silent answers on failure**: timeout, pass-on, turn failure, rule removal, daemon restart, or handover always passes the request on — never synthesizes `allow` or `deny`.
- **Single-request, non-persistent standing**: agent callers cannot issue `allow_session` or `native` (`decision_not_allowed`, exit `65`), cannot use `onBehalfOf`, and lose standing the moment the request settles or is preempted by the owner.
- **Direct-upstream addressing & notice burst folding**:
  - Under `default:notice-upstream`, session notices (`failed`, `stalled`, `notice`, `turn_cut`) go only to their direct upstream: the dispatching/parent agent session (including harness-spawned subagents), an active `Wait` waiter, or the owner when the owner started or watches the session. A terminal the owner opened and the host follows is addressed exactly like a session the host started, by the same resolution: its failures, stalls and notices reach the owner and the same channels. A session with no upstream goes to nobody (recorded in `aio items --nobody`). Rules never tell the two apart: there is no condition for it. Use `when.watched` (`true` / `false`), and `when.hasWaiter` (`false` to skip paging the owner while another agent or non-owner caller is actively waiting and will handle retries; the owner's own waiting does not count as `hasWaiter: true`) to scope rules.
  - Non-critical notice bursts sent to any channel are automatically folded per `(destination, category)` window (default `3` individual messages per `5m`, configurable per channel step via `burst: { maxPerWindow, window }`). Excess notices remain durable in the owner's inbox and emit one `"+N more"` summary message when the window closes; critical recovery notices and requests are never folded.
- **Secret redaction**: `secret: true` questions are blocked from `standing: "answer"` and redacted (`[redacted secret question]`) on `standing: "observe"`.
