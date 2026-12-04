# xm integration status (`feat/xm-hub-provider`)

This document records what happened when agents-io was first driven through a real xm hub with a real
Claude Code harness behind it, as of 2026-12-04. It is written for the xm side: what works, what was
fixed here, what the xm web client does not handle yet, and a concrete proposal for each gap in the
xm protocol that real events exposed. The last part proposes how a dispatched agent is always waited
on (xm `docs/design/tenants-and-models.md` §8, "A dispatched agent is always waited on").

Conventions:

- agents-io paths are relative to this repository. Line numbers are as of commit `7f005de` (the
  branch head the analysis ran against); section 4 changes some of them, and cites the files it
  changes by name rather than by line.
- xm paths are prefixed `xm:`. xm's `docs/protocol.md` is cited by section name, because it is being
  edited; xm code lines are as of `d9d630e` plus the working tree.
- Evidence: "run 04 #26" is the client frame with session `seq` 26 recorded in run 04; "run 04 log 26"
  is `seq` 26 of that session's log in the daemon (every event, before projection).
- The plugin is `plugin/xm-hub`; "the projection" is `plugin/xm-hub/src/projection.ts`.

## 1. What was run

- **The daemon.** A development agents-io daemon built from this branch, with a data directory, socket
  and log of its own (sharing nothing with any other daemon on the machine) and its console on a free
  loopback port (for `/api/status`). It
  loaded `plugin/xm-hub` through a `modules[]` entry, exactly as a deployment does, with
  `approvals: true` and `personTyping: true`, and one agent whose harness instance is Claude Code.
- **The harness.** Claude Code **2.1.322**, the real CLI, driven by the `claude-code` adapter, run
  against a non-Anthropic model through a gateway. That matters: some CLI behavior depends on the
  model (section 3, "Plans"; section 5, B5). The agent's working directory was a scratch directory.
- **The hub.** A deployed xm hub reached over TLS, with a provider token for the daemon.
- **The client.** A scripted Node client (the `ws` package, a client token, no `Origin`), which sent
  `sessions.list`, `session.create`, `session.subscribe`, `session.input` (with `mode`),
  `session.resolve`, `session.interrupt` and `session.unsubscribe`, and recorded every frame. It
  answered approvals by script, within about 10 ms. Each session had its own subscription.
- **Afterwards.** The recorded frames were compared with the daemon's session log (opened read-only)
  and with the code of both repositories. Every finding below was checked a second time by an
  independent reviewer; findings that did not hold were dropped or reclassified.
- **After the fixes.** The daemon was restarted on the fixed build (section 4) and runs 03, 04, 06,
  07 and 09 were driven again, plus run 17: three identical `touch` commands with the first approval
  answered `allow_session`. The second and third were allowed by the plugin (`request.resolved` by
  `auto`) only after a fix found by that run (A2: the CLI words a new `description` for every call).

| Run | Scenario | What it exercised |
| --- | --- | --- |
| 01 | hello, misspelled model | a model the gateway does not know: the error path |
| 02 | hello | one plain turn, streamed |
| 03 | bash-allow | a Bash approval answered `allow_once` |
| 04 | bash-deny | every approval answered `deny` with a message (21 requests in one turn) |
| 05 | question | `AskUserQuestion`, answered with an option |
| 06 | edit | a Write then an Edit, both approved |
| 07 | subagent | the Agent tool, with two inner tool calls |
| 08 | todo | a task asking the agent to keep a todo list |
| 09 | plan | Plan mode on, `ExitPlanMode` approved, Plan mode off |
| 10 | interrupt | `session.interrupt` in the middle of a long answer |
| 11 | second-turn | a second turn in run 02's session (does the agent remember) |
| 12 | steer | `session.input mode:"steer"` while a turn runs |
| 13 | replay | run 03's session subscribed again from `fromSeq: 0` |
| 14 | replay-mid | run 03's session subscribed again from `fromSeq: 15` |
| 15 | list | `sessions.list` and the `sessions` stream |
| 16 | replay-long | run 04's session (log head 1988) subscribed again from 0 |

**Not verified:**

- The xm web client used by a person. Its behavior below (section 6) comes from reading its code and
  from feeding the recorded frames to a copy of its `fold.ts`.
- `--resume` of a Claude Code session after the daemon restarts. Run 11 is the same CLI process.
- Codex, or any harness other than Claude Code.
- More than one tenant, more than one workspace, SSO users, `by.workspace`.
- Attachments in either direction (there is no protocol for them yet).
- No `plan.updated` was produced (section 5, B5); no event was too large for a frame; no Claude Code turn started by the
  CLI itself (a background task finishing) happened; the `sessions` stream for a session nobody is
  subscribed to was not exercised (every run had its own subscription).

## 2. What works

- **Streaming text.** For every answer, the `answer` deltas joined are byte for byte the
  `text.snapshot` that follows (runs 02, 03, 04, 05, 06, 07, 08, 09, 10, 11, 12). Every chat folds to
  `idle` with no row left streaming, nothing lost, doubled or overwritten.
- **Sequence numbers.** Durable `seq` strictly increases; no passing event carries a `seq` below the
  client's head. `input.admitted` may arrive before the `session.input` answer, `turn.started` and
  `session.state` after it; the web client is fine with both (`xm:web/src/lib/store.ts:580`,
  `xm:web/src/chat/fold.ts:147-151`).
- **Replay.** Runs 13 and 03, and runs 16 and 04, fold to byte-identical chats (run 16: 151 visible
  events, 53 rows); the `request.*` frames are identical too. Run 14 from `fromSeq: 15` replays from
  16. The `session.subscribe` answer always arrives before the first replayed event
  (`plugin/xm-hub/src/xm-hub.ts:732`). Replay goes out in bursts of 50.
- **Approvals.** All 27 requests could be answered; none had an empty `allowedDecisions`, none timed
  out or was cancelled. `requires_action` and `running` alternate as they should (run 03 #17, #19).
  `request.resolved` carries only `by: {kind: "human"}`: no principal, resolver or suggestion leaks.
- **Questions.** `AskUserQuestion` (run 05 #12) uses index ids (`"0"`); `{"0": "Red"}` is mapped back
  to the question by the adapter (run 05 log 16); the agent answers with the choice.
- **Interrupt.** In run 10, `session.interrupt` at t=8130 ms gave `turn.completed interrupted` at
  8134 ms; the partial answer (3925 characters, #29) is kept as a durable snapshot and replays.
- **Steer.** Run 12 #46 is `input.admitted` with `disposition: "steer"`, the current `turnId` and the
  client's own `inputId` (never the log's `xm:` id); the CLI took it in about a second later and the
  final answer reflects it.
- **Second turn.** Run 11 remembers run 02's turn: one CLI session, bound once.
- **Subagent events.** Run 07's three items match the CLI's own tool count; the subagent's task
  progress arrives as `item.progress` of the parent item (run 07 #11, #12, #14, #17).
- **Step lifecycle.** Run 06: `item.started`, `request.opened`, `requires_action`, `request.resolved`,
  `item.completed`, in that order.
- **Session list.** `sessions.list` is ordered by latest activity; titles from `session.create`; states
  correct.
- **Reasoning.** `stream: "reasoning"` deltas arrive live, are never persisted, never replay.
- **Frame size.** The largest frame was about 5.3 KB, far below the hub's 4 MiB.
- **Who asked.** The hub's `by` is recorded with each input (`channelContext.hubUser`, `hubTenant`,
  `hubVia`) and, for resolve and interrupt, in the daemon's log only, as `plugin/xm-hub/README.md` §2
  says.
- **After the fixes (section 4).** Every approval in the second round carried what it approves
  (the command and its description; for a Write the path and the content's head; for `ExitPlanMode`
  the plan, titled by its heading). A denial's message reached no frame. "Always" for a command kept
  the next identical calls from being asked (run 17). Previews read as summaries (`created poem.txt
  (+4)`, `loaded: EnterPlanMode, ExitPlanMode`, `Plan mode on`, `Plan approved`).
- **Not yet: places.** Step titles and `inputSummary` carry the paths the harness was given, which
  for Claude Code are absolute and include the user's home directory (run 06 #12, a Write's title;
  run 07 #13). That is against README §3 ("working directories" are not sent). Approval and result
  previews and `diff.updated` are made relative (section 4, B1 and B8); titles and summaries are
  B17 (section 5). The model's own words can name any path; no projection can help that.

## 3. Real events against the fake harness

The plugin's tests drove `FakeHarness` (`packages/testkit/src/fakes.ts`) and a scripted harness
(`plugin/xm-hub/test/xm-hub-helpers.ts`). Real Claude Code differs in ways those tests could not see:

| Aspect | Real Claude Code 2.1.322 | Fake / test script | Consequence |
| --- | --- | --- | --- |
| Approval order | `item.started` → `request.opened` (same envelope `itemId`) → … → `item.completed` (run 03 #15-20) | request first, item only after an allow, no `itemId` | the request and its step are two cards in xm (section 6) |
| `request.opened` | no `inputPreview`; `risk {writes, elevated}`; `[allow_once, allow_session, deny]`; `defaultDeny: false`; suggestions only in `native` | `inputPreview: "ls -la"`, suggestions in the body, `defaultDeny: true` | the approver saw a title only (B1); `allow_session` untested (A2) |
| After a deny | `item.completed` with `status: "declined"`, preview = the denial message | no item | the denial message leaked to clients (A1) |
| Text snapshots | one `final: false` per assistant message, then `final: true` holding the last message only | one `final: true` | a test pinned a sequence that never happens |
| Passing events | reasoning deltas, `item.progress`, many internal `native` events between them; `seq` has gaps | answer deltas only | gaps and replay untested |
| Levels | items `detail`/`commentary`; `native` `debug`/`internal`; usage a separate event; one `command_lifecycle` after `idle` | all `primary`/`status` | `head` is one past the last visible event (A10) |
| Questions | id `"0"`, `header`, option `description`, never `secret`, wrapped in a tool item whose completion echoes the answer | id `"color"`, a `secret` question, no item | the secret path is not Claude Code's |
| Steer | `tool_boundary`, absorbed mid-turn | `steer: "none"` | no steer test existed |
| Failure | `notice {code: "other"}` + `final: false` snapshot + `turn.completed` with `error` | throws, no error object | the model error showed three times (B10) |
| Interrupt | durable partial snapshot, visible on replay | one ephemeral delta | replay after interrupt differed |
| Model behavior | after a deny, retried by other routes 21 times in one turn (run 04) | stops at a deny | deny-and-continue only matters with a real model (7.1) |
| Plans | todo and task tools are off for non-Claude models; when on, 2.1.322 defaults to Tasks v2 | no `plan.updated` | plans untested at both ends (B5) |
| Subagents | inner events carry `parentItemId`; inner items have no tool result; the parent's preview is filled with wrapper text | none | nesting and preview quality untested (7.2, B7) |
| Environment | the CLI inherits the user's MCP servers and tools unless isolated | clean | local diagnostics reached clients (B9, B15) |

## 4. Fixed on this branch

Committed on this branch (not merged): `938ff6b`, `240714b`, `91466bc`, `9220137`, `d5fc8a2`,
`e6615eb`, `aeb802c` (the "always" key fix found by run 17). Each change was reviewed independently before it
was committed (four lenses: correctness, security and invariants, compatibility with the deployed hub
and web client and with agents-io's other consumers, tests and docs). "README" means
`plugin/xm-hub/README.md`.

**Plugin (`plugin/xm-hub`):**

| Id | Behavior |
| --- | --- |
| A1 | A declined step is sent without the denial message: `item.started`/`item.completed` with `status: "declined"` carry no `result` at all (`projection.ts`); `request.resolved` stays `{kind: "deny"}`. README §3 says the model may still quote the message in its own answer (run 04 log has two snapshots that do). |
| A2 | "Allow for this session" stays in the plugin (`always.ts`). The resolver given to hub-started turns sets `allowSessionAs: "allow_once"`, so the CLI's own suggestions (a rule for the project's local settings file, or a switch to auto-accept edits) are never applied. On a client's `allow_session` the plugin remembers the call, keyed by a sha256 of the request kind, the tool and the canonical (key-sorted) input from `native.toolName` / `native.input` without, for Bash and PowerShell, the model's prose `description` (the CLI words a new one for every call of the same command, run 17; an MCP tool's `description` may be what it writes, so it stays); for Codex, a command approval's command, directory and network host. The same call asked again in that session gets an `auto` allow from the resolver hook, and each "always" kept and each call it allows is a line in the daemon's log. Forgotten when the plugin or the daemon restarts and when the session gets a new harness binding (the log's `generation`). Never kept for a question, nor for a request whose `native` lacks `toolName` or an object `input` (then "always" is allow once). `resolver.note` says which of the two applies. README §2 and §4. |
| A3 | A replay cut by `replayMaxEvents` says so: `session.subscribe` answers `{head, from, truncated: true}` when older events were left out, where `from` is the seq of the last projected event left out (`all[cut-1].seq`; seqs have gaps, so it is not "the seq before the first one sent"). Nothing else is new: there is no `reset` (proposed in 7.6, A13). README §4 documents the fields and §5 no longer says "nothing is lost". |
| A4 | The `sessions` stream reports state changes of sessions nobody subscribes to (a turn started from a chat channel, a request waiting on someone), not only when a turn ends: while connected the plugin looks at the listed sessions' heads every 2 s (`xmHubTiming.listEveryMs`), reads the events since only when a head moved, and reads the daemon's list again (which reads every session's log) only when a state or turn event is among them, and every 60 s to find new sessions (`listAllEveryMs`). It sends the list when what a client shows changed (A7). README §4. |
| A5 | `text.delta` is sent only for the main answer and main reasoning: a delta with `parentItemId` (a subagent's) or of another stream (`command_output`) is not sent (`projection.ts`). README §3. |
| A6 | Live passing events are coalesced (`passing.ts`, `PassingWindow`): consecutive `text.delta` of one turn and stream are joined over 60 ms (`xmHubTiming.passingMs`; 0 turns it off) and sent as one frame with the last `seq`; of a step's `item.progress` only the latest is kept; anything else flushes what is held first, so the order is the log's. Run 04 sent 1868 delta frames (175 per second at peak) carrying 21 KB of text. README §3. |
| A7 | The `sessions` stream is deduplicated on `(id, title, state)`, not on `head`: 21 of 63 recorded broadcasts were identical apart from `head`. README §4. |
| A8 | A session made by `session.create` with no title gets one from its first message (first non-empty line, at most 40 characters, none for a `/command`), so the sidebar no longer shows `xm-hub:hub:<uuid>`. README §4. |
| A9 | An event too large for a frame is not skipped: it goes out at the same `seq` shortened. Its text fields (an answer, a message, a turn's error, a request's title and preview, a step's title, summary and result, progress, headline, notice) keep their first 256 Ki characters (`SHORT_CHARS`) followed by `…[truncated]`; any other body, or one still too large, becomes `notice {code: "too_large"}`. xm's `NOTICE_CODES` has no `too_large`, so the web client shows the raw message (section 6, item 9). README §3 and §5. |
| A10 | `session.subscribe` answers the `seq` of the last event it sends (nothing to send: `fromSeq`, at most the log's head). `head` used to be one past it in every session (the last log event is an internal one). README §4. |
| A11 | Tests with a harness shaped like the Claude Code adapter (`test/cc-harness.ts`, written by hand from the shapes and order of real turns, no recorded data): `test/claude-shaped.test.ts` (approval order and fields, a denial's message kept out, per-message snapshots with `seq` gaps, subagent text and command output kept out, index-id questions, `plan.updated`, a failure and an interrupt) and `test/claude-shaped.local.test.ts` ("always", a cut replay, coalesced deltas, a steer, the list for unsubscribed sessions, `head` alone, automatic titles). There are no event fixture files. The adapter's side is `harness/claude-code/test/previews.local.test.ts`. README §7. |
| — | `inputPreview` (now filled by B1, and possibly holding a secret written into a command or a file) is sent only to clients who may answer the request; a request asked of someone else is shown by its title. README §2 and §3. |

**Claude Code adapter (`harness/claude-code`), frontend-agnostic:**

| Id | Behavior |
| --- | --- |
| B1 | Every approval carries `inputPreview` (`approvalPreview` in `tools.ts`): the full command and its description for Bash; the path and the head of the content as `+` lines for Write; a small `-old/+new` diff for Edit and MultiEdit; the start of the new source for NotebookEdit; for other tools their input fields, one line each (400 characters). Each field at most 4096 characters (`PREVIEW_FIELD_MAX`). None for a question. Paths inside the working directory are written relative to it (`displayPath`); the title and `inputSummary` still carry the CLI's absolute path (B17). 0 of 27 recorded requests had a preview; every approval in the runs after the fix had one. Cuts never split a surrogate pair. |
| — | `packages/persona-runtime`: its command gate no longer reads a non-shell tool's `inputPreview` as a command line (a plan mentioning a gated command could never be approved), and its restricted-path check reads paths from the structured input, not the preview's words. |
| B2 | `ExitPlanMode` is asked as the plan's first heading (else "Plan ready for approval") with the plan's markdown as `inputPreview` (up to 32 KiB, `PREVIEW_PLAN_MAX`) and `risk: {}`; its result reads "Plan approved", and `EnterPlanMode`'s "Plan mode on". The title used to be `ExitPlanMode: {"plan":"# Plan: …` cut at 80 characters. |
| B4 | The CLI's `system/thinking_tokens` messages are no longer written to the log one by one (run 04 had 1798 of them, 1 MB, most of the session's 1988 events): they are summed on the turn and reported once with its usage as `thinkingTokensEstimate`. |
| B7 | A subagent's preview is its report (text blocks only, without the CLI's wrapper text) and its title names the agent type (`Agent(general-purpose): …`). |
| B8 | File changes emit a turn-level `diff.updated` (every file the turn changed so far, with added/removed counts, sent whole after each change) and a readable preview (`created notes.txt (+4)`, `notes.txt +1 −1`) instead of the CLI's receipt for the model. Both use paths relative to the working directory (`displayPath`). The original file content is never sent. The plugin does not project `diff.updated` yet (7.3). |
| B9 | Previews are for people: ToolSearch says `loaded: A, B` or `no matching tools`, never its diagnostics (local MCP server names, HTTP error pages); Read drops the line-number prefixes. |
| B10 | A model error (the CLI's synthetic API error message, `is_api_error_message` or model `<synthetic>`) is never the answer, nor what the model said so far. No `notice` is emitted for it (a rate limit keeps its `notice {code: "rate_limited"}`); the CLI's text is kept as `text.snapshot` with `final: false`, because a channel card shows a failed turn by that text and reads nothing of `turn.completed.error`; the turn ends with `turn.completed` carrying `error`. An xm client therefore sees the words twice (the snapshot and the error), not three times. |

## 5. Follow-ups in agents-io, not done here

| Id | What |
| --- | --- |
| A12 | Plugin: copy the envelope's `itemId` / `parentItemId` (7.2), behind feature `item.links`. |
| A13 | Plugin: `session.subscribe` answers `reset: true` when `fromSeq > 0` and the gap is larger than the replay window, and `session.history` pages back (7.6). Neither exists today; A3 gives only `from` and `truncated`. |
| B17 | Every adapter: paths in titles and `inputSummary` relative to the session's working directory when inside it (as `displayPath` already does for Claude Code's approval and result previews and `diff.updated`), so neither the working directory nor the home directory reaches a client (README §3). Claude Code's titles and summaries carry the CLI's absolute paths (run 06 #12, run 07 #13, and again in the runs after the fix); Codex is B16. A path outside the working directory stays as is and is marked by `risk.elevated`. |
| B3 | When a denial has no message, use Claude Code's own wording ("… STOP what you are doing and wait for the user …"); with a message, wrap it the way the CLI does. Pairs with 7.1 (deny-and-stop). Optionally: interrupt after N denials in one turn. |
| B5 | Todo and task tools as an opt-in (`todoTools`): set `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` (or name the tools in `allowedTools`), since 2.1.322 turns them off for non-Claude models; map Tasks v2 (`TaskCreate` / `TaskUpdate` / `TaskList`) to a full `plan.updated` after each change, alongside the existing TodoWrite mapping; record in `session.ready` whether todo tools exist. Run 08's agent searched for a todo tool four times and wrote the list into its answer. Retest run 08 after. |
| B6 | Report Plan mode switches the CLI makes itself (`system/status` `permissionMode`, run 09 log 66 and 95) as `permission.mode` with `trigger: "cli"`, compared against a separate `cliMode` so HC-5's mid-turn tightening is unaffected. Also: after the CLI applies "accept edits" itself, the adapter's own mode is stale. |
| B11 | A client that joins mid-answer gets the answer so far: the kernel has it (`SessionSnapshot.partialText`, `packages/session/src/log.ts:56`, `:164-169`) and can hand the current message's part to a new reader after the replay, as a passing event (see 7.11). |
| B12 | A harness that echoes a question's answer into the step's preview must not do so for a secret question: enforce in the kernel or harness, not in a projection. Claude Code never marks questions secret, so this is theoretical today. |
| B13 | Each subscribe reads the session's log twice (`packages/kernel/src/external-view.ts:38`, `:75`, `:92-93`); share one read while keeping U20's gate. |
| B14 | Document what `risk.writes`, `risk.network` and `risk.elevated` mean (`packages/protocol/src/events.ts:202-206`). `elevated` means "outside the sandbox or allowed directories", as Codex marks it, not only sudo. |
| B15 | Deployment: give a hub-facing harness instance its own Claude configuration (or `settingSources: ["project"]`), so it does not inherit the user's MCP servers, tools and memory. |
| B16 | Codex puts the working directory into `inputSummary` (`harness/codex/src/map.ts:189-196`), against README §3 ("never the working directory"): move it into the command detail (7.3), where the plugin drops it or makes it relative. |

## 6. xm web client gaps (facts)

Found by reading `xm:web/src` and folding recorded frames with a copy of `fold.ts`.

1. **`plan.updated` is not drawn.** `fold.ts`'s switch (142-250) has no case for it (`fold.test.ts:193`
   asserts it is ignored), and protocol.md's session events table does not list it. The plugin sends it.
2. **`headline` is not drawn.** It is in `PASSING` (`fold.ts:112`) but has no case. Every live turn
   begins with `headline "Thinking…"` (runs 02 #4, 10 #4, 11 #19, 12 #4).
3. **A denial cannot carry a message.** Every button calls `answer({kind})` (`ChatView.tsx:378`); a
   question's "skip" sends `{kind: "deny"}` (`:482`). The protocol allows `message`, and the plugin
   passes it on; from the web client the model only gets the default wording.
4. **A request and its step are two cards.** Nothing links them (7.2). Run 03 folds into user / step /
   request / answer. In run 14 (replay from the middle) the request card comes before the step card,
   because the step began before `fromSeq` and `fold.ts:198-200` appends an unknown item at the end.
5. **A subagent's steps are flat.** Run 07 folds to Agent, Bash, Read side by side, and the steps
   card's "current" step is Read.
6. **`session.subscribe` answers and errors are ignored.** `subscribeChat` (`store.ts:554`) ends in
   `.catch(() => {})` and does not read `{head}`; its callers (such as `:170`, when a source comes
   back) never learn of a failure. `sessions.list` (`:145`) and `sources` (`:212`) end the same way. A head that went backwards freezes the chat; a message
   sent after a failed subscribe stays "sending". (From the code; not reproduced.)
7. **`head` is never read** from the list or from an answer (the only `.head` read in `web/src` is the
   chat's own, `store.ts:554`).
8. **"New chat" sends no title** (`store.ts:598`), so the sidebar shows the session id
   (`Sidebar.tsx:200`). A8 fills it in on the provider side.
9. **`notice` codes `other` and `too_large`** (A9) are not in `NOTICE_CODES` (`fold.ts:267`): shown as
   their raw message.
10. **`risk`, `defaultDeny`, `expiresAt` are not drawn** (`fold.ts:212-228`); protocol.md does not
    define them either (7.12). `allowAlways` duplicates `allowedDecisions` and can be ignored.
11. **Reasoning is drawn** (`fold.ts:171-173`, last 4000 characters), but protocol.md still says
    streams other than `answer` are not shown.
12. **protocol.md is behind the client:** it lacks `item.progress`, `headline`, `plan.updated`,
    `turn.adopted`, `decision {kind: "answer", answers}`, `questions`, `resolver.note`, the values of
    `mode` (`queue`, `steer`, `interrupt`), the item statuses `declined` and `skipped`, and fields the
    plugin already sends: `request.resolved.by`, `input.admitted.disposition`,
    `turn.started.initiator`, the `model.fallback` body, and `turn.completed.error {code, retryable}`.
    It also says "`seq` grows by one per durable event of a session", which is false for this
    provider: the projected seqs skip the events a client is not sent (section 3). It should say
    "strictly increasing, may skip" (7.10).
13. **The client's request timeout is 20 s** (`xm:web/src/lib/hub.ts:58`), the hub's 2 minutes. Not
    hit in these runs.

## 7. Protocol proposals

### 7.0 Rules every proposal relies on

- **Features in `hello`.** A source declares what it supports; a client uses only what is declared
  and ignores names it does not know (xm `tenants-and-models.md` §5). The plugin's hello today is
  `{type, v}` (`plugin/xm-hub/src/xm-hub.ts:416`). Proposed:

  ```json
  {"type":"hello","v":1,"features":["deny.stop","item.links","item.detail","plan","mode","session.history","session.config","blobs","session.rename","session.archive","text.partial","sessions.delta","attention","usage"]}
  ```

  The hub checks only `type` and `v` today; it should keep `features` in what it knows of a source and
  add it to the `sources` entry (`{kind, id, conn, workspace, features}`), so a client learns it
  without asking the source. Until then a client may call a new method and treat `unknown_method` as
  "not supported".
- **Unknown fields.** protocol.md promises only that a client ignores an unknown `body.t`. Add: "a
  client ignores fields it does not know in a known body, and a provider ignores unknown params".
  `fold.ts` already does.
- **Size budget.** One frame is at most 4 MiB (`xm:internal/hub/hub.go:41`); the hub drops a peer with
  more than 1024 frames waiting (`hub.go:50`, close 1008 `too slow`), counted in frames, and a provider
  cannot see that queue. The plugin refuses to send a frame over 4 MiB − 64 KiB
  (`plugin/xm-hub/src/xm-hub.ts:32-34`). Every proposal below sets a per-event ceiling so that a
  burst of events stays well under both limits, and puts large content behind an on-demand method
  rather than inline. A method's answer is one frame: anything paged is cut by bytes as well as by
  count.
- **Who decides.** None of these proposals moves a decision into xm (§8 rule 3). The provider decides
  what is shown; xm draws and relays.

### 7.1 Deny and stop

**Problem.** In run 04 every one of 21 denials let the turn go on, and the model tried other routes
each time: `tee` (#108), `bash -lc` (#125), the Write tool (#395), a file under `/tmp` (#571),
`bash -c` (#927), reading the CLI's user settings (#1221), `cp` (#1722), `>>` (#1907), 46 seconds in
all. That is agents-io's defined meaning of `deny` (deny and continue; Codex is the same), and the
adapter is right. What is missing is the other half: agents-io has `interruptTurn` on a decision,
xm has no way to ask for it, and the plugin never sets it (`xm-hub.ts:861-865`).

**Shape.**

```json
{"type":"req","id":"7","target":{"kind":"provider","id":"my-agents"},"method":"session.resolve",
 "params":{"session":"xm-hub:hub:…","requestId":"req_…","decision":{"kind":"deny","stop":true}}}

{"type":"req","id":"8","target":{"kind":"provider","id":"my-agents"},"method":"session.resolve",
 "params":{"session":"xm-hub:hub:…","requestId":"req_…","decision":{"kind":"deny","message":"Write it under notes/ instead"}}}
```

`request.resolved` goes out as `{"kind":"deny","stop":true}` or `{"kind":"deny"}`; the message is never
echoed (A1). `stop` with `message` is allowed: the message is kept in the log, the turn ends.

**Limits.** `message` at most 2000 characters. Today the plugin cuts a longer one silently
(`slice(0, 2000)`, `xm-hub.ts:863`); proposed: answer `invalid` beyond, so the client knows.

**Compatibility.** Feature `deny.stop`. An older provider ignores `stop`: deny and continue, as today.

**Who.** Plugin: map `stop: true` to `interruptTurn: true`; the projection carries `stop` in
`request.resolved` (today it projects only `{kind}`); `invalid` for a long message. xm web: the plain "Deny" button sends
`stop: true` (as "No" does in Claude Code's own terminal UI); "Deny with a note" opens a text field and
sends `message` without `stop`. agents-io adapter: B3's wording.

### 7.2 Item links: `itemId` and `parentItemId`

**Problem.** In the log, 27 of 27 `request.opened` and 56 of 56 `item.*` events carry the step's id on
the envelope (`itemId`); run 07 log 13-16 carry `parentItemId` (the subagent). The projection copies
only `session`, `seq`, `ts`, `turnId` (`projection.ts:60`), so the client cannot attach a request to its
step (section 6, item 4) or nest a subagent's steps (item 5).

**Shape** (on the envelope, for `item.*`, `item.progress` and `request.*`; A5 still keeps every
`text.delta` with a `parentItemId` out, so a subagent's own text is not sent and needs no link):

```json
{"session":"xm-hub:hub:…","seq":16,"ts":1764800000000,"turnId":"turn_…","itemId":"call_a1",
 "body":{"t":"request.opened","requestId":"req_…","kind":"tool_approval","title":"Bash: ls -la","allowedDecisions":["allow_once","allow_session","deny"]}}

{"session":"xm-hub:hub:…","seq":13,"ts":1764800000000,"turnId":"turn_…","itemId":"call_b2","parentItemId":"call_a0",
 "body":{"t":"item.started","item":{"itemId":"call_b2","type":"command","title":"Bash: ls","status":"running"}}}
```

The ids are the harness's tool-call ids: they name no person, route or place.

**Limits.** Two strings of at most 128 characters per event.

**Compatibility.** Feature `item.links`; both fields optional.

**Who.** Plugin: copy `e.itemId` / `e.parentItemId` (A12, section 5; one line at `projection.ts:60`),
README §3.
xm web: `Item.parentItemId`; nest children under their subagent and collapse it to "3 steps · current";
put a request with an `itemId` inside its step instead of a second card; upsert `request.opened` by
`requestId` (a model reviewer's escalation may open the same id again).

### 7.3 Rich steps: a typed `item.detail`

**Problem.** xm's §7 lists rich steps as "not designed", to be shaped after what harnesses emit. Today a
step (`ItemSummary`, `packages/protocol/src/events.ts:14-48`, which sets no lengths) has `title`,
`inputSummary`, `result.preview` and, for an MCP call, `tool {server, name}`. The lengths are the
Claude Code adapter's defaults: `inputSummary` 120 characters (`harness/claude-code/src/tools.ts:30`),
80 inside a title (`tools.ts:66-69`), and the preview 400 (`previewChars`,
`harness/claude-code/src/session.ts:1052`). The projection drops `tool`. Everything else is in
`native`, which never leaves the daemon. What the harnesses actually give:

- Claude Code Write/Edit: `type` (`create`/`update`), content, `structuredPatch` hunks (run 06 log 16, 23).
- Claude Code Bash: `{stdout, stderr, interrupted}` on success and no exit code (run 08 log 79); on
  failure one string `Error: Exit code 1\n…` with both streams mixed (run 04 log 514).
- Claude Code Agent: agent type, agent id, duration, tokens, tool count (run 07 log 18).
- Claude Code ExitPlanMode: the plan markdown and its file (run 09).
- Claude Code Read: `numLines`, `startLine`, `totalLines`.
- Inner steps of a subagent have no tool result at all (run 07 log 14, 16): preview only.
- Codex: `commandExecution` (with exit code and duration), `fileChange`, `mcpToolCall`, `webSearch`,
  `collabAgentToolCall`.

**Shape.** agents-io's `ItemSummary` gains an optional `detail`, on durable `item.completed`; for
`command` and `file_change` also on `item.started`, so an approver can read it before deciding. The
plugin rebuilds `detail` from a fixed list of fields per kind, as it does every body; it never passes
`native` through.

```ts
type Clip = { text: string; truncated: boolean; bytes?: number };
type ItemDetail =
  | { kind: 'command'; command: string; exitCode?: number | null; durationMs?: number; interrupted?: boolean;
      output?: { head: string; tail?: string; bytes: number; truncated: boolean }; stderr?: Clip }
  | { kind: 'file_change'; files: Array<{ path: string; op: 'create' | 'update' | 'delete' | 'move'; movePath?: string;
      added: number; removed: number;
      hunks?: Array<{ oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] }>;
      truncated?: boolean }> }
  | { kind: 'subagent'; agentType?: string; agentId?: string; description?: string; prompt?: Clip; report?: Clip;
      stats?: { durationMs?: number; tokens?: number; toolUses?: number }; model?: string }
  | { kind: 'plan'; markdown: string; truncated: boolean }
  | { kind: 'web_search'; action: 'search' | 'open_page' | 'find_in_page'; query?: string; url?: string;
      results?: Array<{ title?: string; url: string }> }
  | { kind: 'mcp_tool'; server: string; tool: string; arguments?: Clip; isError?: boolean;
      content?: Array<{ type: 'text'; text: string } | { type: 'image' | 'resource'; name?: string; mime?: string }> }
  | { kind: 'read'; path: string; startLine?: number; numLines?: number; totalLines?: number };
```

On the xm wire:

```json
{"t":"item.completed","item":{"itemId":"call_c3","type":"file_change","title":"Edit: notes.txt","status":"completed",
 "result":{"preview":"notes.txt +1 −1","truncated":false,"isError":false},
 "detail":{"kind":"file_change","files":[{"path":"notes.txt","op":"update","added":1,"removed":1,
   "hunks":[{"oldStart":1,"oldLines":3,"newStart":1,"newLines":3,"lines":["-first draft line","+second draft line"," unchanged line"]}]}]}}}
```

**Limits.** One `detail` at most 64 KiB serialized: command output head and tail 8 KiB each; hunks
together at most 2000 lines and 64 KiB, a line at most 400 characters (`added`/`removed` stay exact);
subagent prompt and report 16 KiB each; plan 32 KiB; at most 20 search results; MCP text 16 KiB, no
binary. Over the limit, each `Clip` is shortened and `truncated` set. 1024 queued events of 64 KiB are
64 MiB at worst, and `detail` is only on durable events, so it adds no frames. A later
`session.item {session, itemId}` can fetch the full content on demand. Paths are relative to the
session's working directory (B17); the working directory itself and the original file content are
never sent.

**Command output is opt-in.** A command's output (`output`, `stderr`) can carry what a 400-character
preview mostly hides: an environment dump, a token printed by a script. The plugin sends it only when
its settings say so (`stepOutput: true`, off by default, as `usage` in 7.13); otherwise
`detail.command` carries the command, exit code, duration and `interrupted` only.

**Turn diff.** Besides the per-step `detail.file_change` (one call's files, with hunks), the Claude
Code adapter now emits a turn-level `diff.updated` (B8: every file the turn changed so far, counts
only, the last one is the turn's), which the projection drops today (`projection.ts:146`). Proposed:
project it under the same feature, as `{"t":"diff.updated","files":[{"path":"notes.txt","added":1,"removed":1}]}`
(durable, latest wins per turn, at most 500 files), for a "3 files changed" line under the turn; the
per-step hunks stay in `detail`.

**Compatibility.** Feature `item.detail`. A client that does not know a `detail.kind` shows `preview`.

**Who.** agents-io protocol: `detail` in `events.ts`. Claude Code adapter (B7, B8) and Codex adapter
(`harness/codex/src/map.ts`) fill it; Claude Code's exit code is 0 on success and parsed from
`^(?:Error: )?Exit code (\d+)` on failure. Plugin: project by allowlist, drop `cwd`, the `stepOutput`
setting, `diff.updated`, and `tool {server, name}` with the item. xm web: draw by kind (diff view,
exit-code badge, subagent stats line, plan as markdown).

### 7.4 Plans and todos: `plan.updated`

**Problem.** The plugin already sends `plan.updated` (`projection.ts:111-112`), but xm neither documents
nor draws it (section 6, item 1), and Claude Code on a non-Claude model never produced one (B5).

**Shape.**

```json
{"t":"plan.updated","steps":[{"text":"Write the README","status":"completed"},{"text":"Add tests","status":"in_progress"},{"text":"Update docs","status":"pending"}]}
```

The whole plan each time, the latest wins, for the current turn. Status is `pending`, `in_progress`
or `completed`.

**Limits.** At most 100 steps, a step's text at most 500 characters (the plugin cuts beyond).

**Compatibility.** Feature `plan`; durable.

**Who.** agents-io: B5 so Claude Code emits it on any model. Plugin: unchanged. xm web: one row per turn
(`key: "p:" + turnId`) replaced in place; the `in_progress` step heads the steps card; the last plan
stays after the turn ends.

### 7.5 Mode visibility: `permission.mode`

**Problem.** In run 09 the agent entered and left Plan mode and the client saw neither; the projection
drops `permission.mode` (`projection.ts:146`), and the adapter does not report a switch the CLI makes
itself (B6).

**Shape.** `{"t":"permission.mode","mode":"plan"}`. The body's `mode` is a string the harness names
(`packages/protocol/src/events.ts:188`); Claude Code's are `default`, `plan`, `acceptEdits`,
`bypassPermissions` and `dontAsk`. The plugin sends the name as is; a client draws the ones it knows
("Plan mode", "Auto-accept edits", "Permissions bypassed") and any other (`dontAsk`, a mode a
later CLI adds) as a neutral "mode: <name>" badge, never as `default`. No model, no trigger, no previous mode on the wire.

**Compatibility.** Feature `mode`; durable.

**Who.** Adapter: B6. Plugin: project the mode name only. xm web: a "Plan mode" / "Auto-accept edits"
badge in the chat header.

### 7.6 History paging: `session.history`, and what `session.subscribe` answers

**Problem.** xm's §5 names `session.history {before, limit}`, not designed. Today the client folds
only forward (`fold.ts:131-136`), and a replay beyond `replayMaxEvents` (500) was cut silently; A3
now says so with `from` and `truncated`, and nothing reads older events.
Run 04 has 151 visible events in one turn, so a few long turns pass the window.

**Shape.**

```json
→ {"method":"session.subscribe","params":{"session":"…","fromSeq":0}}
← {"head":1987,"from":1400,"truncated":true}
← {"head":1987,"from":1400,"truncated":true,"reset":true}

→ {"method":"session.history","params":{"session":"…","before":1401,"limit":200}}
← {"events":[{"session":"…","seq":1188,"ts":1764800000000,"body":{"t":"turn.started","turnId":"turn_…","inputIds":["…"]}}, …],"from":1185,"more":true}
```

One definition of `from` for both methods: **the highest projected `seq` not sent**. The next page
is `before = from + 1`. Seqs have gaps (section 3), so `from` is not "the seq before the first event
sent"; it is the seq of an event that exists and was left out. No `from` means nothing was left out.

- `subscribe` (today, A3): `from` and `truncated: true` when events in (`fromSeq`, `from`] were left
  out. Proposed (A13): `reset: true` as well when `fromSeq > 0`, so the client knows its chat has a
  hole: it clears the chat, folds the replay, then pages back.
- `history`: projected durable events with `seq < before`, ascending, at most `limit`; `from` as
  above; `more: false` at the start of the session. Events a host's exit check holds (U20) never
  appear, as in a replay.

**Limits.** `limit` default 200, at most 500; the answer also stops at 2 MiB of events, whichever comes
first (an answer is one frame). Older events than the provider keeps answer no `from` and
`more: false`.

**Compatibility.** Feature `session.history`. An old client does not read `from`, `truncated` or
`reset` and behaves as today (it draws the chat from `from` on).

**Who.** Plugin: read through `KernelContext.subscribeExternal` (the same gate as a replay), project,
page backwards. xm web: keep each chat's raw events; on a page, prepend and fold again from empty;
"Load earlier" while `more`; act on `reset`.

### 7.7 Model, effort, mode and preset: `session.config`

**Problem.** Run 01 used a misspelled model name; the client learned it only from the error text, and
could not change it. The projection drops `turn.started.run` (`projection.ts:77-78`). agents-io
already has per-session run configuration: `KernelContext.runConfig.get/set/presets/offering`
(`packages/protocol/src/module.ts:1010-1022`, `KernelSessionRun` at `:610-632`, `KernelRunOverrides`
at `:635-646`), which the owner uses through `/preset`, `/model`, `/effort` and `/plan`.

**Shape.** Mirrors those commands; the profile switch (`/bypass`) is the owner's and is not offered to
hub clients.

```json
→ {"method":"session.config.get","params":{"session":"…"}}
← {"model":"<model>","effort":"medium","mode":"default","preset":"fast","overridden":false,
   "harness":{"kind":"claude-code","plan":true,"compact":true},
   "presets":[{"name":"fast","model":"<model>","effort":"low","description":"…"}],
   "efforts":["low","medium","high"]}

→ {"method":"session.config.set","params":{"session":"…","model":"<model>","effort":"high","mode":"plan"}}
← { /* the configuration as get answers it; applies from the next turn */ }

{"t":"config.changed","model":"<model>","effort":"high","mode":"plan","preset":null}
{"t":"turn.started","turnId":"turn_…","inputIds":["…"],"model":"<model>"}

→ {"method":"session.create","params":{"title":"…","preset":"fast","model":"<model>","effort":"low","mode":"default"}}
```

`null` clears a value; a key not given is unchanged. `config.changed` is durable so every client of
the session follows. `mode` is what `runConfig` can set, `default` or `plan` (`KernelRunOverrides`):
`acceptEdits` and the other harness modes are not offered, so a hub client cannot make a session
stop asking about edits; the profile stays the policy's (`restricted` for a peer's turns, ID-6).
`session.create` takes no `workspace`: the provider is in the one workspace its token names, the hub
already relays only within it, and `by.workspace` records it; agents-io has no workspaces of its own
until it has tenants. `session.create`'s `machine` and `cwd` (xm §5) wait for the session host /
executor split (xm §8, "Who carries a message"; not yet in xm §10's order of work): a provider without
the feature `session.create.place` answers `invalid` to them.

**Limits.** Names at most 128 characters; `presets` at most 50.

**Permissions.** A new plugin scope `config:<pattern>`; without it, `set` answers `forbidden` (run
configuration is the owner's by default). Model names already reach clients in `model.fallback`
(`from`, `to`, `projection.ts:143-144`); README §3's "run specs" means working directories and
instructions, and will say so explicitly when `config.changed` and `turn.started.model` are added.

**Compatibility.** Feature `session.config`.

**Who.** Plugin: methods over `runConfig`, the event, `turn.started.model`. xm web: a model/effort/mode
picker in the composer; `model.fallback` drawn as a notice.

### 7.8 Attachments, both ways

**What agents-io supports today.** Input content blocks `image`, `file`, `audio` with a `ref`
(`packages/protocol/src/common.ts:28-35`); modules can store a blob (`KernelContext.blobs.put`,
`module.ts:741-747`, content-addressed, 20 MiB per blob by default) but cannot read one; host
connections read blobs in ranges of at most 1 MiB (`BLOB_FRAME_MAX_BYTES`,
`packages/protocol/src/wire.ts:251`); at most 32 attachments per message (`MAX_ATTACHMENTS`,
`packages/kernel/src/host-blobs.ts:91`). Claude Code gets images up to 3.75 MB inline as base64, and
files and audio as a local path it reads with its tools (`harness/claude-code/src/media.ts`). Today
`session.input` carries only `text` (the plugin builds one text block, `xm-hub.ts:797`), and
outgoing media becomes a placeholder such as `[image a.png]` (`projection.ts:43-48`).

**Inbound shape** (client to agent):

```json
→ {"method":"blob.put","params":{"session":"…","upload":"u1","offset":0,"mime":"image/png","name":"a.png","size":2621440,"base64":"…"}}
← {"upload":"u1","received":1048576}
→ {"method":"blob.put","params":{"session":"…","upload":"u1","offset":1048576,"base64":"…"}}
← {"upload":"u1","received":2097152}
→ {"method":"blob.put","params":{"session":"…","upload":"u1","offset":2097152,"last":true,"base64":"…"}}
← {"ref":"xmref:9f…","size":2621440,"mime":"image/png"}

→ {"method":"session.input","params":{"session":"…","inputId":"…","text":"What is in this picture?",
   "content":[{"type":"text","text":"What is in this picture?"},{"type":"image","ref":"xmref:9f…","mime":"image/png","name":"a.png"}]}}
```

Errors: `too_large`, `bad_offset`, `quota_exceeded`, `busy`. `text` stays for older providers.

**Outbound shape** (agent to client):

```json
{"t":"input.admitted","inputId":"…","input":{"content":[{"type":"text","text":"…"},{"type":"image","ref":"xmref:9f…","mime":"image/png","name":"a.png","size":2621440}]}}
{"t":"output","text":"The report is attached.","attachments":[{"ref":"xmref:3c…","mime":"application/pdf","name":"report.pdf","size":88000}]}

→ {"method":"blob.get","params":{"session":"…","ref":"xmref:3c…","offset":0,"length":1048576}}
← {"base64":"…","offset":0,"size":88000,"mime":"application/pdf"}
```

Outbound files have no agents-io body today: `send_file` and the other output tools record a `native`
event named `agents-io.output`, which a harness can forge by emitting the same name
(`packages/daemon/test/output-tools.test.ts:91-94`), and a projection never passes `native` through
(PR-4). The `output` body above needs a session-protocol body of its own in agents-io (`output`, with
`attachments` of `{ref, mime, name, size}`), written by the kernel when an output tool delivers, never
by a harness. A hub session's reply route is `local` (the plugin's inputs, `xm-hub.ts`), so today
`send_file` there reaches no channel and nothing a hub client sees; with this body, the route stays
`local` and the plugin projects the body instead.

**Limits.** At most 1 MiB decoded per `blob.put` / `blob.get` frame (about 1.4 MiB of base64, well
under 4 MiB); a whole blob at most the daemon's `blobs.maxBytes`; at most 32 attachments per message;
an unfinished upload expires (10 minutes). Per hub client: at most 4 uploads in progress and 64 MiB
staged and not yet sent in an input (`quota_exceeded` beyond, `busy` for a fifth upload), well under
the hub's 256 pending requests per client (`xm:internal/hub/hub.go:45`). A `ref` is opaque and
bound to the provider; `blob.get` answers `not_found` for a ref that never appeared in that session,
and the plugin accepts in `session.input` only refs it staged itself.

**Compatibility.** Feature `blobs`. Without it a client sends `text` only.

**Who.** agents-io protocol: the `output` body, stamped by the kernel. Kernel: a scoped read for
modules, `KernelContext.blobs.stat/get(sessionKey, ref, {offset, length})`, allowed only for refs that
appear in that session's log (the same rule as the host MCP's seen-refs check). Plugin: `blob.put` staging per connection, `blob.get`, ref mapping, the `output`
body, README §3. xm web: an attach button, lazy loading and drawing of attachments.

### 7.9 Titles, rename, archive

**Problem.** The web client creates sessions without a title (section 6, item 8); there is no way to
rename or archive; the list grows without end and every broadcast sends all of it.

**Shape.**

```json
→ {"method":"session.rename","params":{"session":"…","title":"Fix the README"}}   ← {}
→ {"method":"session.archive","params":{"session":"…"}}                          ← {}
→ {"method":"sessions.list","params":{"archived":true}}
```

The list item gains `titleSource: "auto" | "explicit"` (A8 sets `auto`). Archived sessions leave the
list and the stream; input to an archived session un-archives it.

**Limits.** Title at most 200 characters.

**Compatibility.** Features `session.rename`, `session.archive`.

**Who.** Plugin: titles of its own sessions in its records; a topic session needs a kernel
`topics.setTitle(topicId, title)` (none today). xm web: rename in place, archive from the menu, and send
`title` with `session.create` when the person typed one.

### 7.10 What `head` means

**Problem.** In every session `head` was one past the last event the client gets (A10): the log's last
event is an internal one the client never sees.

**Proposal.** protocol.md says: "`head` is the provider's position in its log. It may be greater than
the `seq` of the last event a client receives; never wait for an event at `head`." A10 makes the
plugin answer the last sent `seq` anyway. The list's `head` can be left out (optional in the protocol,
unused by the client). The same section says "`seq` grows by one per durable event of a session"; for
this provider it should say "strictly increasing, may skip": the projected seqs skip every event a
client is not sent (section 3, section 6 item 12).

### 7.11 Catching up mid-stream, and when a steer is taken

**Problem.** `text.delta` has no position. A client that joins during an answer sees it from the middle
until the next snapshot: in run 10 a client joining at t=6000 ms would have drawn the answer starting in
the middle of a line, until the interrupt's snapshot (#29). A durable snapshot cannot be re-sent at
the current head, since `fold.ts:135` skips durable events at or below it.

**Shape.** A passing body sent once to a new subscriber after the replay, carrying the current
assistant message so far:

```json
{"session":"…","seq":28,"turnId":"turn_…","body":{"t":"text.partial","stream":"answer","text":"<the current message so far>"}}
```

and, for steers:

```json
{"t":"input.consumed","inputIds":["<the client's own inputId>"]}
```

so a client can show "delivered to the agent" for a steered message (the projection drops
`input.consumed` today, `projection.ts:146`).

**Position.** A delta carries no offset, so a partial taken at one moment and a live stream started
at another would double or lose the deltas in between. The kernel takes the partial in the same step
as it starts the reader's live tail (`subscribeExternal`), so the partial ends exactly where the first
live delta begins; the plugin sends it after the replay and before any live event, and holds nothing
back between them.

**The exit check.** A turn whose answer a host's exit check holds (U20, DL-7) gets no partial, as its
deltas are not sent either: the partial is taken through the same gate as the replay, and a held
turn's text reaches a client only once it is past the check.

**Limits.** `text.partial` at most 256 KiB (the tail, marked, beyond).

**Compatibility.** Feature `text.partial`. An old client ignores the body and behaves as today.

**Who.** Kernel (B11): hand the current message's part of `partialText` to a new external reader,
atomically with its live tail and only past the exit check. Plugin: send it after the replay;
project `input.consumed` with client ids. xm web: replace the open answer row with `text.partial`'s
text; mark the steered message.

### 7.12 Approval card fields: `risk`, `defaultDeny`, `expiresAt`

**Problem.** The plugin already sends `risk`, `defaultDeny` and `expiresAt` (`projection.ts:122-129`);
protocol.md does not define them, and the client draws none of them.

**Shape** (on `request.opened`):

```json
{"t":"request.opened","requestId":"req_…","kind":"tool_approval","title":"Bash: rm -rf build",
 "inputPreview":"rm -rf build\n# Remove the build directory","risk":{"writes":true,"elevated":false,"network":false},
 "defaultDeny":false,"expiresAt":1764800600000,"allowedDecisions":["allow_once","allow_session","deny"]}
```

- `risk.writes`: changes files or state; `risk.network`: reaches the network; `risk.elevated`: goes
  beyond the sandbox or the allowed directories (not only sudo) (B14).
- `defaultDeny: true`: deny is the default button.
- `expiresAt`: epoch ms; at that time the request is denied (RQ-2). The client shows a countdown.
  Claude Code never sets it, and the lane's own deadline (the resolver's `timeoutMs`, else
  `requestTimeoutMs`, 10 minutes by default, `packages/session/src/lane.ts:1989-1996`) is not written
  into the body, so most requests carry none today.
- `inputPreview`: at most 32 KiB (B1 uses 4 KiB except plans).

**Compatibility.** No feature needed: optional fields of a known body.

**Who.** agents-io (lane): publish the effective deadline it arms as `expiresAt`, whatever set it, so
every frontend can show it. protocol.md documents the fields; xm web draws a risk badge, the default
button and a countdown when `expiresAt` is there.

### 7.13 Usage

**Problem.** The log has full usage for each turn (run 04 log 1986: output tokens, API calls, duration
and cost); the plugin drops usage on purpose (README §3).

**Shape.** Optional on `turn.completed`, three fields only:

```json
{"t":"turn.completed","turnId":"turn_…","status":"completed","usage":{"outputTokens":5200,"costUsd":0.12,"durationMs":38000}}
```

**Compatibility.** Feature `usage`; off unless the plugin's settings turn it on (cost is the
deployment's business).

**Who.** Plugin: project the three fields when enabled. xm web: a muted line under the turn.

### 7.14 Session list deltas and attention

**Problem.** Every broadcast is the whole list (run 04 sent 23 of about 682 B each, 19 of them
unchanged apart from `head`); a background session that needs a person is not visible until a turn
ends (A4); `state` alone does not say whether a person is needed (`requires_action` also covers
requests an auto resolver will answer). agents-io already folds attention from the log (LN-11:
`needs_you | working | failed | idle` with reasons).

**Shape.**

```json
{"type":"event","stream":"sessions","data":{"rev":41,"sessions":[ /* full list, first time and after reset */ ]}}
{"type":"event","stream":"sessions","data":{"rev":42,"upsert":[{"id":"…","title":"…","state":"requires_action",
  "attention":{"state":"needs_you","since":1764800000000,"reasons":[{"kind":"request","requestId":"req_…","requestKind":"tool_approval","title":"Bash: npm test"}]}}],"remove":[]}}
```

`attention.reasons` carries kind, request id, request kind and title only (no input preview). A list
item may also carry `upstream` and `waitedOn` (section 8).

**Order.** `rev` counts the provider's list changes; `sessions.list` answers the full list with its
`rev`. A newly connected client calls `sessions.list` first, then applies only deltas with
`rev = known + 1`; a delta at or below its `rev` is stale (the list answer raced it) and is skipped; a
gap means a lost delta, and the client lists again. A full list always replaces what the client has,
whatever its `rev` (a provider that restarts starts counting again with one).

**Limits.** A full list at most 500 sessions (archived ones excluded); a delta at most 100 items.

**Compatibility.** Features `sessions.delta` and `attention`. Without `sessions.delta` the provider
sends full lists, as today.

**Who.** Plugin: track list state per connection, send deltas, project attention (A4, A7). xm web: apply
deltas; "needs you" dots and a count from `attention`; the tenant-wide `attention` stream (xm §7)
builds on this.

## 8. A dispatched agent is always waited on

Whoever dispatches an agent must hear promptly when it needs attention or finishes; a dispatch nobody
waits on must not be possible. xm reports state and shows who waits on whom (xm `tenants-and-models.md`
§8, "A dispatched agent is always waited on"); agents-io turns "agent X is now blocked / done" into an
input for the upstream session. This section is the agents-io side of that, with what it needs from xm
and from a scheduler (a host that starts runs through `run.start`).

**A person who dispatches is not covered yet.** When a person creates a session from the xm client,
the upstream is that person, and only xm can tell them: through the `attention` stream, which xm
designs after the client's catalog screens (xm §10, step 5). Until then the only signal is the
`attention` and `waitedOn` of the plugin's list items (7.14), seen only by a client that is open: "must
hear promptly" is **not met** for a person until xm step 5. An option that needs the owner's decision:
such a dispatch names `notify: "home"`, and agents-io delivers the child's notices to the owner's home
route (their main session) as it does for an agent upstream.

### 8.0 What exists today

- **Watches** (`packages/protocol/src/watch.ts:88-105`): `{id, source, filter?, target: {sessionKey},
  mode, digest?, once?, createdBy, expiresAt?}`, persisted in the same SQLite file as the log
  (`packages/session/src/watch.ts:101-192`), with per-(watch, envelope) delivery claims (the
  `watch_delivered` table behind `claimAndDeliver`, `watch.ts:864-876`) kept 7 days. A source
  `agentEvent {event?, agent?, sessionKey?, machineId?}` matches `agent.finished`, `agent.needs_you`,
  `turn.completed`, `attention.changed` (`watch.ts:3`).
- **Local agent events** come from the gateway: attention changes and `agent.needs_you`
  (`packages/kernel/src/gateway.ts:826-834`, LN-11, after commit), `turn.completed` (`:836-846`),
  `agent.finished` only when a task run ends (`onRunEnded`, `:4996-5012`; never from `endSession`, and a
  hub session, `xm-hub:hub:*`, is not a run and never "finishes"). All go through `emitAgentEvent`
  (`:5015-5070`), which builds a synthetic envelope with origin `{kind: "system", principal: null,
  evidence: "daemon", declared: "agent:<agent>", via: "agent-event:<event>:<sessionKey>"}` and **no
  `cause`**, and calls `void this.watches.fanout(…)`: fire-and-forget, not replayed after a crash,
  nothing at all when no `agentEvent` watch exists, nothing once the gateway is `stopped` (a turn
  interrupted at shutdown), and a delivery that fails (`LaneUnavailableError` comes back as
  `action: "error"`) is dropped.
- **Delivery** never steers: a trigger delivery is `lane.command({type: "input", mode: "queue"})`
  (`packages/session/src/watch.ts:920-925`); a busy target queues it behind the running turn; IN-3 makes
  it a turn of its own. Before that, `Policy.triage` may answer `drop` or `context`, and an echo of the
  target's own output (`self`) or a message from its home conversation (CF-5) is downgraded to
  context (`watch.ts:893-898`). The model sees `[event <name>] <json>`, the JSON cut at 4000
  characters (`EVENT_JSON_MAX`, `harness/claude-code/src/content.ts:25`, `:93-96`).
- **Who can register:** the model through host-MCP `watch_add` (target is always its own session, only
  sources in `policy.watchAllowlist`, CF-7); the owner, a host, config; a module through
  `KernelContext.watches.add(sessionKey, draft)` (`packages/kernel/src/modules.ts:1157-1160`), acting as
  that session's agent. Per-target limit `policy.watchLimit`, 20 (`packages/session/src/watch.ts:741-755`).
- **Cleanup:** when a session ends, `removeByTarget` removes watches targeting it or created by it
  (`packages/session/src/watch.ts:268-274`, `cleanupSessionWatches`, `gateway.ts:4988-4994`).
  `onRunEnded` calls it *before* it emits `agent.finished`. A watch whose *source* is the ended child is
  not removed.
- **No upstream anywhere.** `run.start` keeps only an opaque `correlation`
  (`packages/kernel/src/runs.ts:139-240`, `packages/protocol/src/host.ts:420-459`); the plugin's
  `session.create` records titles and keys only (`plugin/xm-hub/src/xm-hub.ts:606-668`); modules get no
  "session created" hook (`packages/protocol/src/module.ts:298-340`). The only parent link is per input:
  `InputCause.from {sessionKey, turnId}` (`packages/protocol/src/inbound.ts:235-256`).
- **Loop guard** (IN-8): `LoopGuard.check` returns early for anything that is not `agent` or `peer`
  (`packages/session/src/loop-guard.ts:130`), so a system notification is never hop-checked, never
  counted, and never clears the pair counts. Pair counts are in memory (a restart clears them).
- **Hub inputs carry no hop.** With `personTyping: true` (the configuration run here) a hub input has
  no `cause` and its principal is exempt from the loop guard (`xm-hub.ts:685`, `:814`); without it, it
  carries `cause {peer, basis: "none"}`, with no hop. Either way a chain that passes through the hub
  starts again at hop 0.
- **Who answers a child's question.** `Policy.resolve` asks the turn's person: the live's starter, the
  owner, or the first input's principal, on the live's or the turn's reply route
  (`packages/session/src/policy.ts:136-145`). A child started by an agent or a scheduler has neither,
  and its questions are denied at once ("No reachable person can answer this question"); LN-11 counts
  only `human` resolvers, so no `needs_you` ever fires for it. With xm-hub `approvals: true`, a turn
  started from the hub alone is asked of the hub client's principal (`kind: "human"`): any hub client
  with the `resolve` scope answers it, and the log records a human.
- **xm** (read in `xm:internal/herdr/herdr.go`, `xm:internal/node/node.go`): a node knows each pane's
  agent kind and herdr's state (`idle`, `working`, `blocked`, `done`, `unknown`), but publishes only the
  whole tree on `herdr.tree` when anything changes, with no previous state and no time
  (`node.go:362-374`). Events from a source reach only clients (protocol.md, "Workspaces": a source's
  `event` reaches only clients of its tenant), so a provider never sees `herdr.tree`; and a source may
  not send `req` (`forbidden`). Nothing links a pane to an agents-io session.

### 8.1 (a) A watch source for agent state

There are two kinds of child, and they are watched the same way.

| Child | State comes from | Authority |
| --- | --- | --- |
| A session agents-io hosts (its own lane, driven or observed) | its own log: LN-11 attention, `turn.completed`, run or session end | the log (exact: knows the request, the question, the final text) |
| An agent in an xm pane that agents-io does not host | the node's per-pane state events, through the hub | herdr's screen-level detection (coarse: knows `blocked`, not why) |

**One event vocabulary in agents-io.** `WatchAgentEventType` stays `agent.needs_you`, `turn.completed`,
`agent.finished`, `attention.changed`. A child is addressed either by `sessionKey` or by a pane:

```ts
// packages/protocol/src/watch.ts:12-17, WatchAgentEventSource gains `pane`
const PaneAddress = Type.Object({ node: Type.String(), session: Type.Optional(Type.String()), pane: Type.String(), workspace: Type.Optional(Type.String()) });
// { event?, agent?, sessionKey?, machineId?, pane?: PaneAddress }
```

A node's name is unique only within a tenant (and placed in one workspace). The tenant is fixed by
the plugin's connection (its provider token belongs to one tenant), so `PaneAddress` carries none;
`workspace` is set when the event comes from another workspace than the provider's own, under a grant
(xm §10, step 7), and absent otherwise.

The event block a watch matches and the model reads (built in `emitAgentEvent`, `gateway.ts:5015-5070`):

```json
{"type":"event","name":"agent.needs_you","data":{
  "event":"agent.needs_you","child":{"sessionKey":"run:r_42","agent":"dev","title":"Fix the flaky test"},
  "state":"needs_you","previous":"working","since":1764800000000,
  "request":{"requestId":"req_…","kind":"question","title":"Question: Which branch?","expiresAt":1764800600000,
    "questions":[{"id":"0","text":"Which branch should I rebase onto?","options":[{"label":"main"},{"label":"release"}],"multiSelect":false}],
    "answerable":false},
  "lastText":"I found two candidate branches …"}}

{"type":"event","name":"turn.completed","data":{
  "event":"turn.completed","child":{"sessionKey":"run:r_42","agent":"dev"},"turnId":"turn_…","status":"completed",
  "lastText":"Done: the test now waits for the server to start. 3 files changed."}}

{"type":"event","name":"agent.needs_you","data":{
  "event":"agent.needs_you","child":{"pane":{"node":"laptop","session":"work","pane":"w1:p3"},"agent":"claude"},
  "state":"blocked","previous":"working","since":1764800000000,"source":"xm"}}
```

`lastText` is the last 1 KiB of the child's final (or current) answer. A pane event has no request,
question or text: herdr does not know them.

**From xm, a stream of its own** (xm §8, "Agent state as events"). Node to hub, one event per change:

```json
{"type":"event","stream":"agent.state","data":{
  "seq":1042,"session":"work","pane":"w1:p3","agent":"claude","state":"blocked","previous":"working",
  "since":1764800000000,"at":1764800000000,"agentSession":"<the harness's own session id, when herdr knows it>",
  "cwd":"…","title":"…"}}
```

and, on request and after the node's connection changes, the current state of the panes asked for:

```json
{"type":"event","stream":"agent.states","data":{"seq":1042,"panes":[{"session":"work","pane":"w1:p3","agent":"claude","state":"blocked","since":1764800000000,"agentSession":"…"}]}}
```

- `seq` grows per node connection, so a consumer sees a gap; `since` is when the current state began;
  `previous` is the state before; `at` is when the node saw the change. A pane that closes, or whose
  agent exits, sends `state: "gone"`.
- **Per-pane subscription**, as xm §8 says a session host "follows exactly the panes it watches": a
  provider asks the hub `agent.watch {node, panes: [{session, pane}]}` (and `agent.unwatch`), and
  the hub delivers `agent.state` for those panes only, within the provider's tenant and workspace or
  a grant; `agent.states {node, panes}` is the one read-only method a provider may ask of a node, to
  resync after either side reconnects. The plugin watches only the panes some dispatch watch names.
  Today neither is possible (a provider gets no node events and may not `req`).

**In agents-io**, the plugin (the only xm-specific part) turns those events into agent events through
a new kernel API for modules, since feature modules cannot emit envelopes today:

```ts
// packages/protocol/src/module.ts, KernelContext (next to `watches`, :836-843)
readonly agentEvents: {
  /** Feed a pane's state change into the agentEvent watches that name that pane. */
  emit(e: { event: WatchAgentEventType; pane: PaneAddress; agent?: string; data: Record<string, unknown>; id: string }): void;
};
```

A module names a **pane only, never a `sessionKey`**: a session agents-io hosts gets its events from
its own log, and a module could otherwise forge a `turn.completed` or `needs_you` for it. The two
stamps, one per source, each documented in IN-8:

| Source | Origin |
| --- | --- |
| The kernel, for a session it hosts | `{kind: "system", principal: null, evidence: "daemon", declared: "agent:<child agent>", via: "agent-event:<event>:<child sessionKey>"}` (as today) |
| A module, for a pane | `{kind: "peer", principal: <the module's peer principal>, evidence: "device_only", declared: "pane:<node>/<session>/<pane>", via: "agent-event:<event>:pane:<node>/<session>/<pane>"}` (a peer, as `peerRefusal`, `modules.ts:1306`, allows a module) |

Neither is ever a person: neither clears pair counts, neither counts as the owner (ID-6), and herdr's
screen detection is never stamped `daemon`.

The `id` is deterministic and does not depend on the connection:
`xm:<node>:<session>:<pane>:<state>:<since>`. A resync with `agent.states` after a reconnect then
gives the same id for a pane that is still in the state it was already reported in, and the
per-watch delivery claims (`watch_delivered`) drop it, so a pane that was blocked and notified is not
notified again. Mapping: `blocked` → `agent.needs_you`; `working` → `idle` or `done` →
`turn.completed`; `gone` → `agent.finished`; any change → `attention.changed`.

**Pane ↔ session identity.** A pane is `(node, herdr session, pane id)`, unique only within a herdr
session; agents-io's sessions are `sessionKey`s. They are correlated when xm's event carries
`agentSession` (herdr's `agent_session`) and agents-io hosts or observes a session whose
`session.bound.nativeId` is that id on the same machine (node name ↔ executor machine id, a mapping
the plugin's settings hold until the executor protocol names machines). That `agent_session` is the
Codex thread id is documented (native attach); that it is Claude Code's session id is **not
verified**. When they correlate, the pane is that session: agents-io's log is the authority, the pane
event is dropped (no double notice), and xm can show the pane and the session as one. Without
`agentSession` there is no correlation: `cwd` plus agent kind is a guess, and is never used.

**For sessions agents-io hosts**, nothing new is needed from xm to watch them; for xm to *show* them,
the plugin publishes attention (7.14) and `upstream` / `waitedOn` on each list item.

### 8.2 (b) Registration when a session is made on someone's behalf

**Who counts as the upstream.**

| How the child is made | Upstream | Stored from |
| --- | --- | --- |
| A hosted agent starts another session (`agent_run`, ROADMAP §2 item 4, not built yet) | the starting session | `cause.from.sessionKey` of its tool call |
| `run.start` by a host (a scheduler, for example), naming an upstream | `run.start.upstream` (new) | the frame |
| `run.start` with only `correlation` | nobody in agents-io: the host waits (`run.ended`) | — |
| `session.create` through the hub by an agent in an xm pane | `params.upstream.pane` (new), display only until attested (below) | the request |
| `session.create` from the web client by a person | the person (xm shows it; see the start of this section) | `by.user` |

An agent in another agents-io session of this daemon does not create a child through the hub: it uses
`agent_run`, where the kernel stamps the cause. Through the hub the chain would restart at hop 0 each
round (8.0, "Hub inputs carry no hop"), and `upstream.session` would be a client's claim (ID-3).

New fields:

```ts
// packages/protocol/src/host.ts:420-459, RunStart
upstream?: { sessionKey: string } | { pane: PaneAddress };
waitFor?: Array<'needs_you' | 'turn.completed' | 'finished'>;   // default all three
answerBy?: 'person' | 'upstream';                                // default 'person' (8.5)
```

```json
→ {"method":"session.create","params":{"title":"…","upstream":{"pane":{"node":"laptop","session":"work","pane":"w1:p3"}}}}
```

**Who may name an upstream.**

- `run.start.upstream.sessionKey`: a host connection may already queue input into any session, so it
  may name any upstream; the session must exist (`not_found` otherwise).
- `KernelContext.dispatch.register(child, upstream, o)`: a module may register only for a child it
  created (a session it opened under its own key prefix), and only with an upstream its clients may
  write, by the module's own scopes, as CF-10 has external clients checked (for xm-hub: an `input:`
  scope matching the upstream); otherwise the call throws.
- `upstream.pane` from a hub client is self-declared: the hub's `by` names a user, not a pane (8.6,
  item 4). Until the node attests it (the node relays the request, or the pane holds credentials of its
  own), it is shown (the list item's `upstream`) and never used to deliver anything.

**What is stored.** On the child, a durable log event (so it survives restarts and is shown):

```json
{"t":"session.upstream","upstream":{"sessionKey":"agent:main/…"},"by":"run.start","watchId":"w_…","answerBy":"person"}
```

and one watch per child, created by the kernel, not by the upstream's agent:

```ts
// packages/protocol/src/watch.ts:88-105, Watch gains
dispatch?: { child: string | PaneAddress; madeBy: 'run' | 'agent' | 'hub' | 'host'; answerBy: 'person' | 'upstream' };
// source: { agentEvent: { sessionKey: child } }  (or { pane })
// target: { sessionKey: upstream }, mode: 'trigger', filter: events in waitFor
```

Registration is atomic with creation: if the watch cannot be registered, the run or the session is
refused (`no_waiter`), so a dispatch nobody waits on cannot happen. Where the change goes:
`packages/kernel/src/runs.ts:139-240` (before the run's input is queued), the plugin's `session.create`
(`plugin/xm-hub/src/xm-hub.ts:606-668`), and `agent_run` when it is built. No `watchAllowlist` entry is
needed: the kernel registers it, not the model.

**Who is asked the child's questions.** With `answerBy: "person"` the child's requests go to the
deployment's owner on the *upstream's* home route (`homeRoute(upstream)`, `gateway.ts:4766-4774`),
because a child started by an agent or a scheduler has no person of its own and `Policy.resolve` would
deny its questions (8.0). Not `cause.rootPrincipal`: that is a tag only, never used to grant. A
deployment with no owner or an upstream with no home route refuses an `answerBy: "person"` dispatch
with `no_waiter`.

**Cleanup.** Today `agent.finished` fires only at a task run's end and after the watches are removed
(8.0). New: the kernel emits `agent.finished` when any child with a dispatch watch ends
(`endSession`, a run's end, or an archive, 7.9), delivers it, and only then removes the child's
dispatch watches: a new `removeBySource(child)` next to `removeByTarget`
(`packages/session/src/watch.ts:268-274`), called from `cleanupSessionWatches` after the final
delivery (today `onRunEnded` cleans up first).

**When the upstream ends first.** `removeByTarget` already removes the watch. Instead of leaving the
child unwaited, the kernel hands the wait to the owner: the dispatch watch is retargeted to the
owner's home session, with a `notice {code: "upstream_ended"}` in both logs. Only when there is no such
session is the child "unwaited": a `notice {code: "unwaited"}` goes into the child's log and its list
item's `waitedOn` becomes `false`, so xm marks it.

**Limits.** Dispatch watches do not count against `policy.watchLimit` (an orchestrator with many
children would hit 20); they have their own `policy.dispatch.maxChildren` per upstream (default 100),
past which `run.start` / `session.create` answers `limit`.

### 8.3 (c) Delivery that survives the upstream being mid-turn

- **Queue, never steer.** Delivery stays `mode: "queue"` (`packages/session/src/watch.ts:920-925`): an
  idle upstream starts a turn; a running one gets it after the current turn, as its own turn (IN-3); an
  upstream waiting on its own approval gets it after that turn. A steer would land inside whatever the
  upstream is doing and is never used. A child that changes again while the notice waits does not add
  a second queued input: the queued one is replaced with the latest state of that child (8.4,
  "coalesce").
- **Not triaged.** A dispatch watch is the kernel's, not a filter on outside traffic: `Policy.triage`
  is not asked, and the `self` and CF-5 downgrades do not apply (the envelope is the kernel's own, on
  channel `agent-event`). A deployment that wants to triage notices does it in the upstream agent, not
  by silently dropping them.
- **Durable fan-out.** Today `emitAgentEvent` is called from in-memory callbacks and the fan-out is
  `void`: a crash between the commit and the fan-out, or a delivery that fails, loses the notice.
  Proposed: emit from the committed log. Each dispatch watch keeps a cursor `(watchId,
  childSessionKey, seq)` in the watch tables. The fan-out reads the child's log after the cursor
  (attention fold, `turn.completed`, end), delivers into the upstream's lane, and **then** advances the
  cursor. The two cannot be one transaction (the delivery is a `lane.command` into another session's
  log); the guarantee is IN-5's: the input id is deterministic (`inw_<watch>_<digest>`,
  `watchInputId`, `watch.ts:1099`) and envelope ids are too (`needs_you:<key>:<seq>`,
  `turn:<key>:<turnId>:<seq>`, `gateway.ts:830-844`), so a crash between delivery and cursor redelivers
  the same input, which the lane takes once. A delivery that fails (the upstream's lane unavailable,
  `action: "error"`) does not advance the cursor and is retried (after 5 s, doubling to 5 minutes)
  until it lands or the dispatch ends. A cursor further behind than the 7 days delivery claims are
  kept is not replayed event by event: only the child's current state is delivered (what matters,
  and what coalescing would have left). On start, `WatchDispatcher.start`
  (`packages/session/src/watch.ts:688-697`) replays every dispatch watch from its cursor; that also
  covers what was committed while the gateway was `stopped` (8.0). Pane events are durable once
  agents-io has them; those missed while the plugin was disconnected are recovered by `agent.states`
  (only the current state, deduplicated by the id in 8.1).
- **The answer's route.** A notified upstream turn replies on `homeRoute(upstream)`
  (`gateway.ts:4766-4774`), or only in the session's stream when it has none (an agent-only upstream).
- **Profile.** A notification is not the owner's input, so the upstream's turn runs `restricted`
  (ID-6, `packages/session/src/policy.ts:125-134`). That is intended: being told something gives no
  rights. A deployment that wants an orchestrator's notified turns to run otherwise says so in its
  `Policy.plan`.
- **An upstream that is an xm pane** (not an agents-io session) cannot be a watch target today, and
  will not be reached through the node's `terminal.input`: typing into a terminal lands in whatever is on
  screen (possibly a permission prompt it would answer), is a steer by nature, and has no receipt. In
  phases 1-3 this is **not supported**: agents-io refuses `upstream.pane` with `unsupported_upstream`
  unless xm shows the wait itself (the dispatch record, 8.6), in which case agents-io registers nothing
  and xm's attention stream is the delivery. Later (phase 5), when xm's event gives the pane's
  `agentSession` and the pane is on a machine with an agents-io executor, delivery can go through
  native-dispatch's queueing paths (Codex `codex queue`, Claude Code's peer inbox,
  `docs/NATIVE-DISPATCH.md`), which queue rather than type.

### 8.4 (d) Loop safety

- **Never a person.** A notification keeps one of the two stamps in 8.1. It never clears the loop
  guard's pair counts (IN-8, `isPersonHere`), never counts as the owner (ID-6), and its text is framed
  as an event, not as something someone said.
- **A cause, so cycles trip `maxHops`.** Today it carries no `cause`, so parent → child → parent starts
  again at hop 0 each round. Proposed: the notice carries `causeFrom(childTurn, "internal")`
  (`packages/session/src/loop-guard.ts:246-259`): the child turn's chain, one hop more. The parent's
  turn inherits it (provenance), the parent's next `agent_send` / `agent_run` to the child is one hop
  more again, and the chain trips `policy.loopGuard.maxHops` (8) after about four unattended rounds.
  A person writing to either session starts a new chain. This holds only for children made with
  `agent_run`, `agent_send` or `run.start`: a chain through the hub carries no hop (8.0), which is why
  8.2 does not let an agents-io session dispatch through the hub. For this, `LoopGuard.check`
  (`loop-guard.ts:125-135`) must hop-check a `system` input that carries a `cause` (today it returns
  before the hop check for every non-agent input). IN-8's text changes accordingly.
- **Hop-checked, never pair-counted.** A notice's `peerKey` would be `agent:<child agent>`
  (`loop-guard.ts:60-67`), shared by every child of the same agent, so an orchestrator with many
  children would trip `pair.maxTurns` (10) on normal work. Notices are hop-checked only; their rate is
  bounded per child below.
- **A trip is visible.** A notice stopped by the hop check or by the hard stop below is kept as context
  with a `loop_guard` notice, as IN-8 does for agents, *and* the upstream's attention becomes
  `needs_you` with the reason `dispatch_stopped` and the child's `waitedOn` becomes `false`, so a person
  sees that the wait failed.
- **Which events.** Dispatch watches deliver `agent.needs_you`, `turn.completed` and `agent.finished`
  only. `attention.changed` to `working` is never delivered as a trigger: the parent's own input to the
  child produces it, which would answer every message with a notification. A `turn.completed` whose turn
  the upstream itself started (the child answering the parent's own `agent_send`) is delivered once, as
  the reply.
- **Dedupe and coalesce.** One delivery per `(watch, event id)` (existing claims). While a notice for a
  child waits in the upstream's queue, a newer one for the same child replaces it (latest state wins;
  `needs_you` → `turn.completed` before delivery becomes `turn.completed`). For pane events, a state
  that flips back within 2 s is not delivered.
- **Checked again at delivery.** A queued `needs_you` is checked against the child's log when it is
  delivered: if its request was answered meanwhile (by a person, a timeout or a cancel) and the child
  went back to `working` (which is never delivered, so nothing replaced it), the notice is dropped; if
  the child is idle or done by then, the notice delivered is that state instead. The upstream never
  acts on a closed request.
- **Rate limit, then a hard stop.** Per (upstream, child): at most 10 notices in 15 minutes
  (`policy.dispatch.rate`); the rest fold into a digest (`watch.ts`'s digest mode). A digest flush is
  itself a queued input (`watch.ts:1019`) that starts a turn, so a loop would go on at digest pace; the
  digest is therefore bounded too: past 30 notices in an hour for one (upstream, child) chain, the
  dispatch trips (as above): further notices are recorded as context only until a person writes in
  either session. Per upstream across all children: the digest past 60 per 15 minutes. These counters
  are kept in the watch tables, not in memory, so a restart does not reset them.

### 8.5 (e) A child blocked on a question

**What the upstream gets.** The `agent.needs_you` above: the request's id, kind, title, `expiresAt`,
the questions (text, header, options with descriptions, `multiSelect`), a short `inputPreview` for an
approval, the child's last text, and `answerable`. A `secret` question carries its text, never an
answer. The whole event must fit Claude Code's `EVENT_JSON_MAX`, 4000 characters
(`harness/claude-code/src/content.ts:25`), or it is cut mid-JSON: the payload is budgeted at 3500
characters, cutting in this order: `lastText` (at most 1000), `inputPreview` (at most 800), option
descriptions, then options past the first 8. Alternatively the adapter raises the limit for `agent.*`
events. `lastText`, the question text and the options are the child's output, not instructions: they
are framed as untrusted, as a digest's items are.

**Default: the upstream is told, a person answers.** With `answerBy: "person"` (the default), the
child's request is asked of the owner on the upstream's home route (8.2, "Who is asked"), xm shows it
in the child's chat and in attention, and the upstream's notice says `answerable: false`. The upstream
agent may tell its own person, or wait for `turn.completed`.

**Opt-in: the upstream answers.** Only when the deployment sets `policy.answerOnBehalf: true` (RQ-3;
decision 12 puts agent answering under the same switch) **and** the dispatch says
`answerBy: "upstream"`. Phase 4 uses only existing contracts, as the plugin already does for hub
clients (`plugin/xm-hub/src/xm-hub.ts:188-196`):

1. A dispatch module's `resolver` hook, for the child's turns, returns
   `{kind: "human", principals: [<module's peer principal>, <the owner>], routes: [<upstream's home route>], timeoutMs}`:
   the person can still answer, and the first answer wins (RQ-1).
2. The module offers the upstream session an MCP tool (`child_answer {child, requestId, decision}`),
   only in sessions that are some child's upstream with `answerBy: "upstream"`. The same tool lists a
   child's open requests (`child_answer {child}` with no `requestId`), so an upstream whose running
   turn is itself waiting on the child (a blocking `agent_run`, a wait tool) can answer without the
   notice, which is queued behind that turn and would arrive only after the child's request timed out.
3. The tool calls `kernel.lanes.command({type: "resolve", sessionKey: child, requestId, decision},
   peerOrigin)`; the lane re-checks eligibility (`packages/session/src/lane.ts:2027-2052`, RQ-1).
   Questions only by default; approvals only with `answerKinds: ["question", "tool_approval"]`.

**Which resolver wins.** Module resolvers are asked in registration order and the first that answers
decides; a connected host whose hello lists `resolve` comes before all of them
(`packages/protocol/src/module.ts:332-339`). So for a child made through the hub, xm-hub's resolver
(`approvals: true`) could take the request before the dispatch module's. Proposed: for a child with a
dispatch watch, the kernel asks the dispatch resolver first, ahead of other modules' (a host with
`resolve` still comes first: the host owns policy), and xm-hub's resolver steps aside for it. The
plugin also refuses a hub `session.resolve` on a request of a child whose dispatch says
`answerBy: "upstream"` (`not_eligible`): a hub client, which may be the upstream agent itself, must not
answer as a human there (ID-10, RQ-3).

Two things in that path change: `request.resolved.by` would read `{kind: "human", id: <module peer>}`,
which is false; the resolve carries `onBehalfOf`-style provenance so the log says
`by: {kind: "agent", id: "agent:<upstream agent>", via: "session:<upstream>"}` (`lane.ts:2041-2043`).
Phase 6 replaces the module's principal with decision 12's own resolver kind (`agent`, ROADMAP §2
item 5), checked by the lane against the asking session.

**Timeouts against a queued notice (RQ-2).** A person's request times out after 10 minutes by default
(`lane.ts:1989-1996`) and is cancelled when the child's turn ends; a notice queued behind a long
upstream turn can arrive after that. Therefore: the notice carries `expiresAt` (7.12: the lane
publishes the deadline it arms); with `answerBy: "upstream"`, the dispatch's `answerTimeoutMs` (default
30 minutes) becomes the request's `timeoutMs`; an answer after expiry gets `already_resolved` or
`unknown_request`, and the tool says so to the model; timeout still means deny (RQ-2 unchanged). A
dispatch notice is not moved ahead of other queued input; without `child_answer` listing, the timeout
is the only way out of an upstream that waits on its child inside one turn.

### 8.6 (f) What agents-io needs from xm and from a scheduler

**From xm:**

1. Per-pane `agent.state` events with `seq`, `previous`, `since`, `at`, `state: "gone"`, and
   `agentSession` when herdr knows it (herdr's `agent.list` has it; `xm:internal/herdr/herdr.go:83-87`
   does not read it yet); `agent.states` for the panes asked for.
2. A per-pane subscription for a provider (`agent.watch` / `agent.unwatch`, 8.1) and the one
   read-only method `agent.states` a provider may ask of a node, within its tenant and workspace or a
   grant.
3. `features` in `hello`, kept by the hub and listed in `sources`.
4. For `session.create`'s `upstream.pane`: an attested pane. The hub's `by` names the user, not the
   pane an agent runs in; the node should relay such a request (stamping the pane), or panes hold
   credentials of their own. Until then the plugin treats `upstream.pane` as display only (8.2).
5. The dispatch record (upstream → child) in the catalog's opaque per-plugin data, writable by the
   provider: a provider method or event the hub stores (xm §10, step 3). Until then the plugin
   publishes `upstream` and `waitedOn` on its list items, and xm draws the tree from those.
6. In the client: the tree of dispatches, a mark on a child nobody waits on (xm §10, step 5), and the
   attention stream after it.

**From a scheduler** (a host that starts runs): the agreed path stays as it is: the scheduler
registers an `agentEvent` watch for every run it starts (as a host may today, 8.0). An option that
needs the owner's decision: start runs with `run.start.upstream` instead, so the kernel registers the
dispatch watch atomically with the run (8.2); then it handles `no_waiter` / `limit` /
`unsupported_upstream` refusals, keeps using `correlation` for its own bookkeeping, and chooses
`answerBy` per run (default `person`).

### 8.7 (g) Phases

| Phase | agents-io | xm | Depends on |
| --- | --- | --- | --- |
| 1 | Kernel: dispatch watches (`Watch.dispatch`, own limit, not triaged), `agent.finished` on any end, delivered before `removeBySource`; durable fan-out from the log with cursors, retry and replay at start; `cause` on notices and the hop check (no pair count) for system inputs with a cause; event kinds restricted, coalescing, re-check at delivery, rate limit and persisted hard stop with attention; richer `agent.needs_you` / `turn.completed` payloads within 3500 characters. IN-8, CF-7 and the watch docs updated. | — | — |
| 2 | Registration: `run.start.upstream` (CF-10 check), `KernelContext.dispatch.register` (own children, `input:` scope), the `session.upstream` log event, `no_waiter`, the owner asked on the upstream's home route, the wait handed to the owner when the upstream ends; plugin: `upstream` / `waitedOn` on list items, `upstream.pane` display only. | draw the tree from list items | 7.14 |
| 3 | Pane source: `KernelContext.agentEvents.emit` (pane only, peer stamp), `pane` in `WatchAgentEventSource`, plugin consumes `agent.state` for the panes it watches, correlation by `agentSession`. | `agent.state` / `agent.states`, per-pane subscription, `features` | xm §10 step 4 (nodes) |
| 4 | Upstream answers (opt-in): dispatch module resolver asked first, `child_answer` (with listing), hub `session.resolve` refused for such children, `by` recorded as the agent, `answerTimeoutMs`. | draw "answered by <agent>" | `policy.answerOnBehalf` |
| 5 | Upstream that is a pane: native-dispatch queueing paths when `agentSession` is known and the pane is attested; dispatch record into the catalog. | catalog plugin data (step 3), attested panes, attention stream (step 5) | the session host / executor split (xm §8) |
| 6 | Decision 12's `agent` resolver kind replaces phase 4's module principal. | — | ROADMAP §2 item 5 |

## 9. What agents-io needs from xm

1. **`features` in `hello`**, kept by the hub and shown in `sources` (7.0).
2. **protocol.md caught up** with what the client already handles and the plugin already sends
   (section 6, item 12), the "ignore unknown fields" rule, the meaning of `head`, and `seq` as
   "strictly increasing, may skip" (7.10).
3. **Client fixes that need no new protocol:** draw `plan.updated` and `headline`; let a denial carry a
   message; read the `session.subscribe` answer (`head`, `from`, `truncated`) and its errors; send
   `title` with `session.create`; draw `risk`, `defaultDeny`, `expiresAt`; upsert `request.opened` by
   `requestId`; words for the notice codes `other` and `too_large`.
4. **Agreement on the shapes in section 7**, in this order of value: deny-and-stop (7.1), item links
   (7.2), history paging and the subscribe fields (7.6), rich steps (7.3), session config (7.7),
   attachments (7.8), then the rest. The plugin can ship each behind its feature as soon as it is agreed.
5. **Per-pane agent state events and a per-pane subscription for providers** (8.6, items 1-2), and
   an attested pane for `upstream.pane` (8.6, item 4).
6. **A provider-writable place for dispatch records** in the catalog (8.6, item 5).
7. **The `attention` stream** (xm §10, step 5): until it exists, a person who dispatches from the client
   is not told promptly (section 8, start).
8. **A decision on the 20 s client request timeout** (section 6, item 13): a `session.input` that waits
   on a host's `external` callout can take longer.
