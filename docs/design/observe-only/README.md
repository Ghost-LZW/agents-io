# Observe-only executor mode: agents a person started by hand in a terminal (phase 3)

> Status: increments 1a, 1b and 1c built (2026-12-04). 1a: `aio-exec observe [--follow <ref>]
> [--json]`, Claude Code, read only, on the executor alone. 1b: adoption over the executor link
> (`aio observe`, `aio observe follow|adopt|forget` on the host). 1c: the machine's herdr read
> directly (pane, server, agent state, the choiceless request). OV-1, OV-2, OV-3, OV-6, OV-8, OV-9,
> OV-10 in `docs/INVARIANTS.md`. Where it differs from this text, see "As built (1a)", "As built
> (1b)" and "As built (1c)" in §11. The rest is design. Written against `main` at `fb96b2b`; every
> `file:line` below was read then. Nothing was built or run. Builds on
> `docs/design/host-executor/` (phase 2: host, executor, `exec-wire.ts`, HX-1..HX-8), which reserved
> this mode in its §11.1, and on `docs/design/waited-on/`, which expects outside agents to join
> through it (its §9). Reuses the measurements of the shelved `docs/design/native-attach/` §3
> (C1-C7, K1-K5). Mechanisms were compared with Collie (MIT), read for ideas only; no code is copied.
> The transcript shapes in §4 were checked against the field names and enum values (never the
> content) of files the installed Claude Code and Codex wrote on one machine on 2026-12-04; anything
> marked **(check)** must be confirmed against a fresh local file before its hand-written fixture
> is committed. New invariant group: **OV** (observe). Revised the same day after two reviews
> (standalone/guard/correctness and implementability); §14 lists what changed and what was rejected.
> Revised again the same day for the owner's boundary ruling (below); the herdr facts in §1 were
> read from the installed herdr 0.9.3 (`herdr api schema --json`, protocol 22), its bundled agent
> guide (`herdr --skill`) and its live snapshot (field names and enum values only). Revised a third
> time the same day after a review of that revision (§14, last paragraph).

**Boundary (owner ruling, 2026-12-04).** What needs to *understand* what an agent is saying belongs
to agents-io; what only looks at the *raw screen* belongs to a terminal display tool's per-machine
daemon (its node). The node owns herdr's pane tree, the live terminal, raw keystroke passthrough
(a person typing into a pane through a display), and which harnesses are signed in; it never parses
a conversation. The executor
starts and drives agents, parses transcripts, turns on-screen menus into cards, decides an agent is
stalled or blocked, and tells the upstream. For agents in panes it reads the machine's **herdr
directly** (herdr's own CLI and socket API: which session a pane holds, the agent's state, reading
the screen, sending keys) and never depends on a display's node, so "this agent is blocked" works
with nothing else installed. agents-io does **not** provide the raw live terminal, the pane tree or
interactive typing; the only bytes it sends into a pane are the steps of a structured input, an
interrupt or a card answer dispatched through the host (§5, §6). Both sides read
herdr independently and never talk to each other; when both are installed, a client joins a pane's
terminal (from the node) and its structured conversation (from agents-io) by **pane id**, which
agents-io exposes additively for that join (§2.5). Asking a node through a hub is only the fallback
for a machine that has no executor, and lives outside the core (waited-on §9).

Someone runs `claude` or `codex` in a terminal, by hand, the way they always do. agents-io should
see that session as a session of its own: the same events as a session it drives (turns, items,
plan, answers, questions, state), in `aio attach`, `aio sessions`, a lark-bot card, a wait. It
reads only what the harness already writes on that machine. It says plainly what it cannot do:
most observed sessions take no input from agents-io; some take limited input through the terminal
pane they run in. Nothing changes for the person at the terminal.

Decisions in one screen:

1. **Executor side, all of it.** Discovery, binding, transcript parsing, reading a pane's screen and
   sending keys to it live in `aio-exec` (`packages/executor/src/observe/`); for agents in herdr
   panes the executor asks the machine's herdr itself (`observe/herdr.ts`, §3.2), never a display's
   node (Boundary, OV-9). The host gets an
   ordinary `remote` binding whose harness is an observe instance of that machine. The host's own
   machine is observed by a local `aio-exec` that `aio serve` starts by itself (§8.4).
2. **Discovery is cheap and content-free; adoption is one command or one tap.** The executor lists
   the terminal agents it sees (`hello.observed[]`, then an `observed` frame on change): metadata
   only, no title. Content starts flowing when the host opens a binding on one (`open` with the
   observed native id as `resume`): `aio observe follow 1`, or **Follow** on a lark-bot card.
3. **No cross-session guessing.** A session's transcript is bound by an explicit id held by a live
   process (Claude's per-process registry file; for Codex only `resume <id>` in argv); without one,
   only when exactly one unclaimed candidate fits; otherwise it stays unbound and is listed with a
   one-line reason. Every claim is exclusive; explicit ids are reserved by id, not only by path.
4. **Same events, passively parsed.** Per-harness incremental parsers turn transcript lines into
   `SessionEvent` bodies the lane already knows. Turns the person types are `initiator:"foreign"`
   (background wake-ups `"harness"`) with ids `o:<native turn id>`. Every journaled event carries
   the transcript cursor it came from in its own record, so a restart never sends an event twice.
5. **Input is `none` by default, `limited` when a safe path exists.** A pane in tmux or herdr:
   bracketed paste plus a delayed Enter, only into an empty box, never over a dialog, never twice
   (each step journaled; unconfirmed means `ambiguous`, never pasted again). Codex on its shared
   app-server: `turn/start`. A bare terminal (iTerm2, Terminal.app, SSH): nothing is injected. The
   session says which, in `session.bound.observe`.
6. **Menus on screen become `request.opened` cards** with the keystrokes per choice kept on the
   executor; answered from lark-bot or the CLI after the screen is read again, one key step at a time.
7. **All wire changes are additive** (§2.5): one inventory `mode` value, one `hello` field, two
   frames, one command (`respond`, increment 5), one optional event field (`session.bound.observe`,
   with its optional `pane`), one optional `SessionInfo` field (`observed`, with its optional
   `pane`), error codes; written into `exec-wire.ts`, `events.ts`, `client.ts` and host-executor
   §11.1 in the same change.
8. **herdr is a first-class, early source** (increment 1c, before limited input): pane ↔ session
   binding, agent state (`blocked` included) and keys come from herdr's own API on that machine,
   from every herdr server (named session) running there. A blocked agent with no readable menu
   still opens a request (a choiceless one, §6), so "needs you" works through the existing rules.
   The bound pane is exposed (`where`, `session.bound.observe.pane`, as herdr server plus pane id) so
   a display can join its live terminal to this session; agents-io itself shows no raw terminal and
   no pane tree (§9).

---

## 0. Requirements and where they are met

| # | Requirement | Section |
|---|---|---|
| R1 | Observe Claude Code and Codex sessions started by hand in a terminal; others later | §3, §4, §11 |
| R2 | The same session events as a driven session, parsed passively | §4 |
| R3 | The session declares that input is unavailable (`none`) or limited, and what is limited | §5.1 |
| R4 | Lives on the executor; the host owns the session (log, queue, approvals) as for any binding | §2 |
| R5 | Fits HX-1..HX-8 and `exec-wire.ts`; wire changes additive and written down in the same change | §2.4, §2.5 |
| R6 | Discovery from local sources only: transcript dirs under each harness's config dir, process cwd and start time, the machine's herdr read directly (agents, panes, state), tmux panes | §3.1, §3.2 |
| R7 | Binding without cross-session guessing; exclusive claims; re-binding on rotation, `/clear`, compaction, resume | §3.3, §3.4 |
| R8 | Incremental parsers: offsets, partial lines, rewritten files, replay after restart without duplicates, the `src` cursor | §4 |
| R9 | Limited input: herdr/tmux pane (zellij later), bracketed paste, delayed Enter, refuse over a dialog; at most once; ambiguity stated | §5 |
| R10 | Confirmation menus as `request.opened` cards with keystrokes per choice, answered from lark-bot or the CLI | §6 |
| R11 | Stall detection | §7 |
| R12 | Standalone: CLI and lark-bot complete without a display plugin; defaults that just work; docs; tests | §8, §12 |
| R13 | What a display plugin may add, optionally, and what agents-io does not do | §9 |
| R14 | Improvements to driven sessions from the same terminal knowledge | §10 |
| R15 | Small shippable increments; the first: one hand-started Claude Code session, read only | §11 |
| R16 | Subscription sign-ins never leave their machine; observing reads only transcript and status files the harness writes, never its credentials | §2.4 OV-1, §3.1, §5.6 |
| R17 | agents-io never schedules and keeps no memory; independent systems meet only through plugins | §2.3, §9 |
| R18 | No user step for security; one-line trade-offs | §5.5, throughout |
| R19 | Boundary (2026-12-04): pane facts from herdr directly, never through a display's node; no raw terminal or pane tree in agents-io; the bound pane id exposed additively for a display's join | Boundary, §2.5, §3.2, §9, OV-9, OV-10 |

---

## 1. What exists

| What | Where | Use here |
|---|---|---|
| Phase 3 reserved: `mode:"observe"`, `hello.observed[]`, `announce`, `o:` turn ids, `cmd deliver` | `docs/design/host-executor/README.md:771-776` | refined in §2.5 (`announce` becomes the `observed` list plus a host `open`; `deliver` becomes the existing `startTurn`) |
| Inventory `mode` is already a free string: "a string so a later mode does not fail an older host's check" | `packages/protocol/src/exec-wire.ts:273-285` (`:279-280`) | `mode:"observe"` needs no schema change; but `inventory()` hardcodes `mode:'drive'` (`packages/executor/src/bindings.ts:311`), so an instance gets a `mode` field (§2.2) |
| `open.resume`: "any native session of that harness on this machine, including one started in a terminal there" | `exec-wire.ts:465-466` | adoption is an `open` with `resume = nativeId`; `open.run` is required (`:467`), so the host sends a placeholder (§2.4 HX-2) |
| Command union `open \| startTurn \| interrupt \| close`; no `respond` yet | `exec-wire.ts:493`; `RemoteSession.respond` refuses (`harness/remote/src/session.ts:216`) | `respond` is a wire addition of increment 5 (§2.5) |
| Unknown frame types and fields are ignored | host-executor `README.md:323` | new frames are additive |
| Frame lists, error codes, unknown-outcome codes | `exec-wire.ts:583-592`, `:396-431`, `:438` | extended in §2.5 |
| Proxy filter passes foreign turns, rebuilds provenance, fences settled turns; drops `native` and every body outside `HARNESS_BODIES` (incl. `headline`); rewrites an executor's `continuity`/`executor_away`/`machine_*` notice to `other` | `harness/remote/src/filter.ts:83-145` (`:131-136`), `HARNESS_BODIES` `:56-77`, `RESERVED_NOTICE` `:81`, `:105-109` | observed events go through it, plus the `o:` rule (§2.3); the executor sends no `headline` and no `continuity` notice (§2.5) |
| Executor runtime: journal (one record per line, no batches, `journal.ts:136`), gapless `x`, inventory, `open`, `startTurn`; a binding not live is rebuilt only on the next `startTurn` (`bindings.ts:433-437`, comment `:139-140`); `onClosed` writes a fixed reason (`:561-563`) | `packages/executor/src/bindings.ts:93`, `:300`, `:363`, `:415`, `:530`, `:579`; `journal.ts` | the observe source is one more harness behind it; reopen at start and cursor per record are added (§4.6) |
| Installed-harness discovery for the starter config; instances from config only (`KINDS`) | `packages/executor/src/config.ts:55`, `:62`, `:81-84` | adds observe instances (§2.2, §8.4) |
| `turn.started.initiator: "foreign" \| "harness"`, `nativeTurnId`; `session.state` incl. `requires_action`, `stalled`; `turn.completed.error` requires `retryable`; `permission.mode` requires `previous`, `model`, `trigger`; notice codes are a closed union | `packages/protocol/src/events.ts:94-105`, `:64-72`, `:139`, `:195`, `:238-254` | used as is; executor notices use `other` |
| `input.admitted{disposition:"observe_only"}` = context for the next turn; `observe` is an input mode | `events.ts:73-84`; `packages/session/src/lane.ts:512-516`, `Lane.observe` `:416`; `packages/session/src/commands.ts:6-11` | kept as is for `observe`-mode inputs (§5.5); refusals of typed input use `read_only:` so the two never read alike |
| `request.opened` with `questions[].options`, `allowedDecisions`; `Decision.answer` | `events.ts:204-235`; `packages/protocol/src/requests.ts:4-18`, `:89-98` | menu cards (§6) |
| Driven Claude TUI: foreign turns from hooks, marker matching, `PermissionRequest` abandoned when answered in the terminal, render of inputs | `harness/claude-code/src/tui.ts:174-266`, `:217-245`, `:269-286`; caps `interrupt:false`, `questions:false` `:48-61` | same event shapes; §10 adds pane input, Esc, screen cards |
| TUI takeover: launch args `--resume`/`--session-id <id>` in argv, parent-session env scrubbed, hooks filtered by `session_id` | `harness/claude-code/src/takeover.ts:83-102` (`:98`), `:40-48`, `:238-242` | its process is excluded as a descendant of an agents-io process (§3.5) |
| Inbox write needs the TUI's own child's token | `harness/claude-code/src/bridge.ts:16-42` | why a bare-terminal Claude gets no input (§5.6) |
| Tool helpers: `itemType`, `itemTitle`, `inputSummary`, `resultPreviewText`, `planSteps`, `preview` (exported) | `harness/claude-code/src/tools.ts:16-309`; `index.ts` | the Claude parser reuses them |
| Codex item mapping `summarizeItem` (exported; takes camelCase app-server items), `planSteps` (not exported), `displayCommand` | `harness/codex/src/map.ts:151`, `:167`, `:309`; `index.ts` | the Codex parser builds rollout summaries itself (§4.4); `planSteps` exported in increment 3 |
| Claude registry `<config>/sessions/<pid>.json` read (with `uid`); `claude agents --json` | `packages/native-dispatch/src/claude.ts:225-243` (`:239`), `:245-250` | the registry is the explicit binding source (§3.1) |
| Peer relay through a `claude -p` worker (a model call) | `native-dispatch/src/claude.ts:311-340` | not used for observed input (§5.6) |
| herdr delivery with no guard, CLI only (`agent prompt` / `pane run`), `execFile` of the `herdr` binary (`herdrPath`, default `herdr`); the target is a herdr pane/agent id (`fallbackTarget`, e.g. `w1:p1`); used only as the fallback after the native channels | `native-dispatch/src/herdr.ts:24-44`, `:62-78`; `router.ts:287`, `:314`; `types.ts:69` | today's only herdr user; `observe/herdr.ts` reads herdr the same way (its own CLI, no other program in between) and adds reads; §10 adds the dialog guard and bracketed paste |
| herdr 0.9.3 API: `agent.list`/`agent.get` (`AgentInfo`: `pane_id`, `terminal_id`, `revision`, `agent`, `agent_status` `idle\|working\|blocked\|done\|unknown` (`idle` and `done` both mean ready for input; they differ only in whether someone has seen the result), `agent_session {agent, kind: id\|path, value, source}`, `cwd`, `foreground_cwd`, `state_change_seq`, `completion_seq`, `interactive_ready`, `title`, `terminal_title`), `agent.read`, `agent.send_keys`, `agent.prompt` (honours the pane's live bracketed-paste mode, then submits), `agent.wait`, `agent.explain`; `pane.list`, `pane.process_info` (`shell_pid`, `tty`, `foreground_processes[{pid, name, argv0, argv, cmdline, cwd}]`), `pane.read` (`source` `visible\|recent\|recent_unwrapped\|detection`), `pane.send_text` (literal text, no paste wrapping), `pane.send_keys`, `pane.send_input`; `session.snapshot` (`herdr api snapshot`); `events.subscribe` with `pane.agent_status_changed` and `pane.moved` (**socket only**: the CLI has no subscription; `herdr api` has only `snapshot` and `schema`). One server per named session (`herdr --session <name>`, `herdr session list --json`, which also gives each session's socket); ids are scoped to one server, so two sessions can both have `w1:p1`. A pane moved to another workspace gets a new pane id (`previous_pane_id` reported; the process in it is the same). `--machine` and `--remote` forward commands to another machine's herdr. The CLI prints a JSON envelope `{"id":…,"result":…}` | the installed `herdr` (`herdr api schema --json`, `herdr --skill`) | the herdr source (§3.2): binding, state, screen, keys; read by the executor directly |
| Codex shared app-server socket, `thread/list`, `thread/loaded/list`, `turn/start` | `native-dispatch/src/codex.ts:69-72`, `:318-319`, `:528` | Codex status and native input (§3.1, §5.2) |
| Codex measurements: TUI threads on the shared server (C1), embedded mode with `-c`/`--enable` (C2), steer (C4), approvals after resume (C5), broadcasts without subscribing (C6) | `docs/design/native-attach/README.md:29-35` | §3.1, §5.2 |
| Claude measurements: inbox token only in the TUI's children (K1, K3) | `native-attach/README.md:41-45` | §5.6 |
| Waits on observed children (by session key); blocked, stalled and exit as wait events from the executor's own reading | `docs/design/waited-on/README.md:193-198`, `:206-222`, `:666-691` | session key (§2.3); Follow = a person wait (§8.2); §6, §7, §3.4 feed them |
| Lanes opened by a module: `KernelContext.lanes.open(sessionKey, agent, opts)` | `packages/protocol/src/module.ts:941`, `packages/kernel/src/modules.ts:1203`; `RemoteSession` reads `resume` as `<machineId>/<native>` (`harness/remote/src/session.ts:115-129`) | adoption opens the lane through it with an additive `opts.resume` (§2.3) |
| Turn mirror to a route | `packages/session/src/lane.ts:452` (`mirror`) | lark-bot Follow (§8.2) |
| `aio attach`, `aio sessions`, `aio tui` | `packages/daemon/src/cli.ts:36-41`; `attach.ts:23-34` | §8.1 |
| `aio-exec join \| run \| status` | `packages/executor/src/main.ts:23` | `aio-exec observe` added (§8.1) |
| Boundaries: the executor (`program`) may import `harness/claude-code`, `harness/codex`; roles are core, module, test, example, program, plugin | `scripts/boundaries.json` | no new package until §10 shares the screen code (§2.2) |

What the local files showed (field names and enum values only, 2026-12-04):

- Claude registry `<config>/sessions/<pid>.json`: `pid`, `sessionId`, `cwd`, `startedAt`, `procStart` (the process start, written in **UTC**; `ps -o lstart` prints local time), `version`, `kind` (`interactive`, `bg`), `entrypoint` (`cli`, `sdk-ts`), `status` (`busy`, `idle`, `shell`), `name`, `nameSource` (`derived`, `auto`), `pidDomain`, `jobId`/`parkedJobId`, `updatedAt`, `statusUpdatedAt`, `messagingSocketPath`, `peerProtocol`. A sibling `<pid>.<hash>.key` holds the inbox token: **never read** (OV-1). Registry files of crashed processes stay on disk.
- Claude transcript `<config>/projects/<slug>/<sessionId>.jsonl` (subagents under `<slug>/<sessionId>/subagents/agent-*.jsonl`, large tool outputs under `<sessionId>/tool-results/`, both outside the scanned folder): line `type`s `user`, `assistant`, `system` (subtypes `turn_duration`, `compact_boundary`, `away_summary`, `local_command`, `informational`), `attachment` (incl. `queued_command`), `queue-operation` (`enqueue`, `dequeue`, `remove`), `ai-title`, `last-prompt`, `permission-mode`, `api-request`, `api-request-blob` (large), `api-request-shape`, `file-history-*`, `agent-name`, `atis-latch`, `pr-link`, `cost-state`, `continued-in`, `session-owner` (account ids). Every line has a `uuid`. User lines carry `promptId`, `promptSource` (`typed`, `system`, `queued`, `sdk`), `origin.kind` (`human`, `task-notification`, `peer`), `turnPosition{promptIndex, turnIndex}`; assistant lines carry `message.id`, `message.stop_reason` (`tool_use`, `end_turn`, `refusal`, `stop_sequence`, null), `requestId`, sometimes `isApiErrorMessage`/`apiError`; markers seen: `<pasted_content`, `isCompactSummary`, "Request interrupted by user". All `api-request*` lines begin `{"type":"api-request`; the largest line was under 1 MB.
- Codex rollout `<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-<ts>-<threadId>.jsonl`: every line has an `ordinal` rising by 1; `session_meta` (`id`, `cwd`, `timestamp`, `originator` (`codex-tui`, `agents_io`), `source`, `cli_version`, …), `turn_context`, `compacted`, `response_item` (`message`, `reasoning`, `function_call[_output]`, `custom_tool_call[_output]`, `agent_message`, `additional_tools`), `event_msg` (`task_started{turn_id, turn_attribution.turn_trigger (user, null, daemon_recovery), parent_turn_id}`, `task_complete{turn_id, last_agent_message, duration_ms, error?}`, `turn_aborted{turn_id, reason}`, `item_completed{item}`, `token_count`), plus `thread_settings_applied`, `world_state`, `token_usage_record`, `inter_agent_communication_metadata`. `item_completed` items have a PascalCase `type` and snake_case fields (`CommandExecution`: `aggregated_output`, `exit_code`, `parsed_cmd`, `formatted_output`, `process_id`, `status`; `Reasoning`: `summary_text`, `raw_content`; `UserMessage`: `client_id`, `content[{type, text, text_elements}]`; `AgentMessage.phase` `commentary`/`final_answer`), except `McpToolCall` and `Extension` (camelCase); types seen: `UserMessage`, `AgentMessage`, `Reasoning`, `CommandExecution`, `FileChange`, `McpToolCall`, `ContextCompaction`, `CollabAgentToolCall`, `SubAgentActivity`, `ImageView`, `Extension`. A `CommandExecution`/`FileChange`/`McpToolCall` id never equals the `call_id` of its `response_item` call. Also `<CODEX_HOME>/thread-writer-locks/<threadId>.lock` (held only by the shared app-server daemon; terminal processes held none; released files stay on disk) and `session_index.jsonl` (`id`, `thread_name`, `updated_at`).
- herdr live snapshot (`herdr api snapshot`, herdr 0.9.3): every Claude Code and Codex pane had `agent` and `agent_status` set (`idle`, `working` seen); `agent_session` was `null` on every one. herdr fills it when an integration reports it (`pane.report_agent_session`, `herdr integration install claude|codex`), not installed there. So the binding treats `agent_session` as an explicit id **when present (check its `value` against an installed integration)** and otherwise binds a herdr pane through `pane.process_info`'s `shell_pid` on the agent process's ancestor chain and the registry/argv rules (§3.3). `title`/`terminal_title` are generated from the conversation: never sent (OV-8).

---

## 2. Where it lives

### 2.1 Layout

```text
 machine M (aio-exec)                                                 host (aio serve)
┌──────────────────────────────────────────────────────────┐        ┌──────────────────────────────────────────┐
│ observe/discover  ps + registry + locks + herdr + tmux   │        │ feature "executors"                      │
│     │ every 4 s, metadata only                           │observed│   observed lists per machine  ──► aio observe,
│     ▼                                                    ├───────►│   /terminals, Follow card                │
│ observe/bind      explicit id → unique candidate → none  │        │   adopt: lanes.open(s:<agent>:<id>,      │
│     │ claims (exclusive)                                 │  open  │     agent, {resume, place})              │
│     ▼                                                    │◄───────┤   on a remote instance (machine, obs-x)  │
│ ObserveSession (HarnessSession) per adopted session      │        │                                          │
│   tail + parse-claude | parse-codex  → SessionEvents     │  ev    │ RemoteSession → filter (§6.7 + `o:`)     │
│   screen (menus, working, stall)  herdr, tmux panes      ├───────►│   → Lane: log, admission (§5.5), waits,  │
│   input (guard, paste, Enter, receipt)                   │◄───────┤   approvals, mirror to lark-bot          │
│ HostRuntime: journal, x, acks, reopen observe at start   │startTurn│                                         │
└──────────────────────────────────────────────────────────┘respond └──────────────────────────────────────────┘
  reads: transcripts, Claude registry, Codex locks, herdr API,       never: transcript files, credentials,
  pane screens.  never: credentials, key files, process env          other machines' paths
```

### 2.2 Executor side

An observe source is a `HarnessAdapter` the executor provides itself (not a kind in any config the
host sees): one instance per observed harness kind, named `observe-claude` and `observe-codex`,
added to `cfg.instances` by `config.ts` next to the configured ones, with a new instance field
`mode:"observe"` that `inventory()` reports instead of the hardcoded `'drive'`. The `observe-`
prefix is reserved: a configured instance with that name is skipped with a warning at load. It runs
behind the same `HostRuntime`, `HarnessServer`, journal and window as a driven harness, so
HX-5..HX-7 hold without new code paths. `open{harness:"observe-claude", resume:<nativeId>}` binds
an `ObserveSession` to the discovered session with that id; `open` without `resume`, or with an id
that is not a live discovered session, answers `observe_gone`. `open.run` is required by the wire;
the observe instance ignores it.

| Path | Contents |
|---|---|
| `packages/executor/src/observe/discover.ts` | process scan (`ps`), ancestor walk (multiplexer, terminal, agents-io ancestor), batched cwd lookup, per-harness listing (Claude registry, Codex writer locks and app-server status), the `observed` list, 4 s cache with readers served the last snapshot |
| `observe/bind.ts` | the claim table and the binding algorithm (§3.3); pure, table-tested |
| `observe/tail.ts` | the incremental JSONL reader (§4.1) |
| `observe/parse-claude.ts`, `observe/parse-codex.ts` | line → `HarnessEvent` bodies, deterministic (§4.3, §4.4); reuse `harness/claude-code` tools; Codex summaries built per rollout type |
| `observe/herdr.ts` | the direct herdr client (§3.2): runs the machine's `herdr` binary as `native-dispatch/src/herdr.ts` does: `session list --json` for the running servers, then per server (`--session <name>`) `agent list` for agents, `agent_status`, `agent_session`, `pane list` and `pane process-info` for each pane's `shell_pid`; `pane read`, `pane send-text`, `pane send-keys`. Never `--machine` or `--remote` (OV-9). The CLI has no event subscription, so increment 1c polls every 4 s; a socket client (socket path from `session list`) with an `events.subscribe` on `pane.agent_status_changed` and `pane.moved` that wakes discovery early is a later addition (increment 4). Nothing else in between: no display, no node, no hub (OV-9). herdr absent or not answering: herdr panes are treated like a bare terminal (`input:"none"`, state from the transcript), with a one-line note |
| `observe/pane.ts` | multiplexer adapters: `read(lines)`, `paste(text)`, `keys([...])`, `alive()`; herdr (over `observe/herdr.ts`) and tmux first, zellij and wezterm later |
| `observe/screen.ts` | pure screen functions: menu parse, `screenAsks`, working and idle cues, progress hash, keys per choice |
| `observe/input.ts` | the delivery procedure with its journaled steps and receipt (§5.3) |
| `observe/session.ts` | `ObserveHarness`, `ObserveSession implements HarnessSession` |

`screen.ts` stays inside the executor. When §10 items 2-3 reuse it from `native-dispatch` and
`persona-runtime`, it moves to a new package with its own role in `scripts/boundaries.json` and
`boundaries.mjs`, in that change. One line: no new package before there is a second user.

Executor config (`aio-exec`), every key optional:

```jsonc
"observe": {
  "enabled": true,                    // default true: observe instances appear in the inventory
  "harnesses": ["claude-code", "codex"],   // default: every installed one (config.ts DISCOVERABLE)
  "claudeConfigDirs": ["~/.claude"],  // default: $CLAUDE_CONFIG_DIR, ~/.claude, ~/.config/claude that exist
  "codexHomes": ["~/.codex"],         // default: $CODEX_HOME, ~/.codex, ~/.config/codex that exist
  "input": "pane",                    // "pane" (default: use a safe path when there is one) | "none"
  "herdr": "auto",                    // "auto" (default: use the machine's herdr when it answers) | "off"
  "herdrPath": "herdr",               // default: `herdr` on PATH, as nativeDispatch.herdr.herdrPath
  "stallMinutes": 12
}
```

`cwdRoots` applies to discovery too: a session whose cwd is outside the roots is not listed. One
line: the same boundary for what the host may see as for what it may run.

### 2.3 Host side

- **The session.** Adopting opens (idempotently) a placed session (as built since 2026-12-11;
  decisions 56 and 68) through the existing seam `KernelContext.lanes.open(sessionKey, agent, opts)`:
  `opts.place` is the placed instance of the machine's observe instance, `@<machine>/observe-claude`,
  kept as a created session's place (`place:<key>`), the same adapter a session created on that
  target would run on, resolved by the kernel through the `executors` feature's placement provider;
  `agent` is the configured agent that runs that harness kind on that machine, else the default
  agent (`KernelContext.agents.placed`), recorded as any session's; the key is one of that agent's,
  `s:<agent>:<id>` from the machine and the conversation (a created session's scheme). Sessions
  adopted before keep their keys, `observe:<machineId>/<nativeId>` (the key waited-on §3.2 named),
  as opaque ids: reopening them at start records their place and agent the same way, nothing moves.
  Control is the host's owners (`Policy.control`). The first `open` needs its `resume`: `lanes.open`
  gains an additive `opts.resume` (`<machineId>/<nativeId>`, the form `RemoteSession` already reads).
  What makes it a session that follows a terminal is, on the host, its binding's `observe`
  declaration without `origin: "pane"` (the session index's, also for a session the host started
  that a person resumed by hand; never its key), and in the `executors` feature its
  adoption record (`module_executors_observe`, read per session: the open's ended/forgotten refusal,
  the native-id switch); both are used only where that physical limit applies (typed through its
  pane, the person's screen, the terminal's turn). Its agent, name, version, caps, place, listing,
  routing and rules are any placed session's: `aio rules --agent` selects it.
- **The host owns it** exactly like a driven remote session: log, `seq`, queue, admission, requests,
  waits, mirror routes. The executor owns the native session, the transcript and the claims.
- **One host session per conversation the person has.** A `/clear` in the same terminal (new native
  id, same process) stays in the same host session: the executor sends
  `session.bound{nativeId:new}`; the host, seeing a new native id on an observe binding
  (`effects.nativeId`, `filter.ts:116-120`), writes the `continuity` notice itself. A later
  `claude --resume <id>` anywhere on that machine re-binds to the session that already has that
  native id (§3.4); one host session has at most one live binding. The host keeps
  `module_executors_observe (session_key, machine_id, native_ids, adopted_by, adopted_at)`.
- **Proxy filter, one added rule** (`filter.ts`): on an observe binding, a turn the host did not
  dispatch must have an id starting `o:` and `initiator` `foreign` or `harness`; anything else is
  fenced like a turn the log never opened. A replayed `o:` turn whose native id equals the
  `nativeTurnId` of a host turn in the log is fenced (§4.6). A screen card's `inputPreview` is
  capped at 4 KiB.
- **Lane admission** (§5.5): refuses typed input with a reason when the session declares
  `input:"none"`, and accepts it only from an owner.
- **Following is unconditional (decision 68).** The host follows every bound, trusted, live terminal
  entry that a person has not forgotten as soon as it is listed, in a multiplexer or not, exactly as a
  session it started is recorded from its first event; the executor only lists. There is no adoption
  policy (`executors.observe.adopt` is accepted and ignored with a warning).
- **Never schedules, keeps no memory.** Observing starts nothing, picks no machine and stores only
  the session log (R17). Whether a person is told about a new terminal agent is the waits design's
  business.

Host config (`aio serve`), every key optional:

```jsonc
"observe": {
  "local": true           // default true: start the local observe-only executor child (§8.4)
}
```

A conversation a non-forgotten session already owns on that machine (driven or adopted, even one
whose terminal exited) is followed again by that same session, as the resume row of §3.4 says; a
forgotten one is not, until a person opens it again (`session.adopt`).

### 2.4 Fit with the HX invariants, and the new OV group

| Invariant | How observing keeps it |
|---|---|
| HX-1 link machine = token machine | unchanged; the local executor (§8.4) gets a machine row and token like any other |
| HX-2 open arguments from the executor's config | the observe instance is the executor's; the host sends `harness`, `resume` and a placeholder `run` the instance ignores; `cwd`, `env`, `options` are refused as before |
| HX-3 every `bid` belongs to its link | unchanged |
| HX-4 no host or human provenance from the executor | the person's typed prompt arrives as `item.completed{type:"user_message"}` inside a foreign turn, never as `input.admitted`; the filter's `o:` rule (§2.3) |
| HX-5 at most once | extended to keystrokes: each step of a delivery or key sequence (`intent`, `pasted`, `entered`, `key`) is journaled (fsync) before its bytes reach the pane; a restart never sends a step it cannot prove was not sent (§5.4) |
| HX-6 written before sent, gapless `x` | parsed events go through the journal; each `ev` record carries the transcript cursor it came from (§4.6) |
| HX-7 cursor in the log row | unchanged; `src = jid:bid:x` |
| HX-8 every host-dispatched turn ends once | a paste never confirmed ends the turn `ambiguous{delivery_unconfirmed}` (§5.4) |

New, `docs/INVARIANTS.md` group **OV** (written with increment 1a):

- **OV-1 Read only, never credentials.** The observer reads transcripts, the Claude registry
  `sessions/<pid>.json`, Codex writer-lock and index files, process lists of its own uid, herdr's
  agent and pane state, and pane screens. It never opens key files (`<pid>.*.key`), `auth.json`, credential stores,
  `.credentials*`, or any process's environment; argv is parsed for the session flags of §3.1 only
  and never stored or sent. Account lines in transcripts (Claude `session-owner`) are never sent.
- **OV-2 No cross-session guessing.** An explicit id held by a live process is final (missing file:
  unbound, never a guess) and reserved by id (for a Codex TUI that is a client of a shared
  `codex app-server --managed-daemon`, the one rollout that server holds in its cwd, born or
  written since the TUI started (the server keeps exited TUIs' conversations loaded), that no other
  live process holds and no other TUI on a server could claim; one born within 5 s after exactly
  one live Codex there started is that one's; of several, the one the server's session hook says
  was entered last since the TUI started, when no other TUI could have it; and for every harness
  the latest session its own session hook named for its process, below a live Claude registry file,
  above herdr's id: §3.3a); without one, the unclaimed
  candidate written last when no other live process of that kind there lacks an explicitly bound
  id (the rule sticky binding follows), else exactly one unclaimed candidate in its start window;
  claims are exclusive and a retired path is never claimed by a guess again. A refusal among
  candidates carries them (native id, last write; no titles) for a person to choose.
- **OV-3 Hands off the agent.** The observer never writes a harness file, never signals, starts or
  resumes the agent's process; only `aio observe takeover` (owner, explicit) does (§10.6).
- **OV-4 Input only through a checked path, at most once.** No paste unless the screen shows the
  idle prompt with an empty box; no Enter unless the box holds exactly our text and no dialog
  shows; each step journaled before its bytes; an unconfirmed delivery is `ambiguous`, never
  repeated (one extra Enter under the same test is not a repeat, §5.3).
- **OV-5 Keys for a card only after a fresh screen read whose menu fingerprint matches the card**,
  before every key step.
- **OV-6 Replay without duplicates.** Every journaled event derived from a transcript carries its
  cursor in the same record; ids are deterministic from native ids, never byte offsets (§4.7).
- **OV-7 One writer.** A driven `open` that would resume a native session a live terminal process
  holds is refused `held_by_terminal` (§10.5).
- **OV-8 Content only for adopted sessions.** Discovery sends metadata without titles (§2.5);
  transcript content crosses the link only after the host opened a binding.
- **OV-9 Pane facts first-hand.** Which session a pane holds, the agent's state, the screen and the
  keys come from the machine's own herdr (its CLI or socket API) or tmux, read by the executor
  itself; never from a terminal display tool's node, a hub, or any other program that relays them.
  Only this machine's herdr servers are asked: never with `--machine` or `--remote`, which forward
  the API to another machine's herdr (that machine's own executor observes it). Nothing the
  executor does needs a display installed.
- **OV-10 No raw terminal.** A pane's screen is read only to be understood on the executor (menus,
  idle/working cues, the progress mark, the input guard); raw screen bytes never cross the link, no
  live terminal stream or pane tree is offered, and the only keys sent are steps of an input, an
  interrupt or a card answer the host dispatched (§5, §6): no raw keystroke passthrough. The bound
  pane (herdr server plus pane id) is exposed, so a display can join its own live terminal to this
  session (§2.5).

### 2.5 Wire, protocol and seam changes (all additive)

`packages/protocol/src/exec-wire.ts`:

1. `ExecInventoryEntry.mode`: new value `"observe"` (the field is already a string). Caps of an
   observe entry in increments 1-3: all `false`, `steer:"none"`; increment 4 sets the input caps,
   increment 5 `interrupt:true`, `questions:true`. The per-session declaration
   (`session.bound.observe`) narrows them.
2. `ExecHello.observed?: ExecObserved[]` and a new executor → host frame, sent when the list changes
   (at most every 2 s, at most 512 entries — 64 for an older host without `observed.512` — and
   bounded to fit the link's `maxFrame`, full list each time; bound and adopted entries always fit
   before unbound ones):

   ```json
   {"t":"observed","rev":12,"list":[
     {"ref":"d_k3q…","harness":"observe-claude","kind":"claude-code","nativeId":"5b1e…","bound":true,
      "live":true,"startedAt":1764830000000,"cwd":"~/src/app",
      "where":{"mux":"tmux","pane":"%3","terminal":"iTerm2"},"state":"running","input":"pane"},
     {"ref":"d_7xa…","harness":"observe-codex","kind":"codex","bound":false,"live":true,
      "startedAt":1764830100000,"cwd":"~/src/app","where":{"mux":"none","terminal":"ssh"},
      "state":"unknown","input":"none","note":"two codex in ~/src/app started together: can't tell them apart"}]}
   ```

   `ref` is stable while the process lives (`d_` + base32 of a hash of the owner key, §3.3); `cwd`
   has the home shortened to `~`. No `title`: the harness's session names (Claude registry `name`
   with `nameSource` `derived`/`auto`, Codex `thread_name`) are generated from the conversation,
   which is content (OV-8). One line: the list shows harness, place, cwd and time instead.
   `ExecObserved` is a TypeBox schema with `additionalProperties` allowed. `state` is one of
   `running | idle | requires_action | unknown` (the `session.state` names; `ObservedState` in
   `exec-wire.ts`). In a herdr pane, `where` is `{"mux":"herdr","server":"<session name>",
   "pane":"<herdr pane_id>"}` (herdr's own names: the server's session name, `default` for the
   default one, and the pane id its API uses, e.g. `w1:p1`; pane ids are unique only per server)
   and `state` comes from herdr's `agent_status` (§3.1), so an unadopted agent herdr reports
   `blocked` shows `requires_action` too; herdr's `title`/`terminal_title` are never sent (OV-8).

   **A list the executor could not prove is never announced as empty** (a loaded machine, where
   `ps` times out). The scan runs `ps` asynchronously (never on the event loop), one at a time for
   every caller, with a timeout of `max(5 s, 3x the last good run)` (at most 30 s); the next scan is
   due `scanMs` after one ends, doubling per failure up to 60 s and back on a success. A failed scan
   keeps the list. Before the executor's first good scan its `hello` carries no `observed` and
   `observedRev`, but `observedState: "unknown"`: the host keeps the machine's stored list, marked
   stale (`since`, `reason`), and the `observed` frame after the first good scan replaces it. A
   `hello` with neither still means the executor observes nothing (the list goes). After a good
   scan, the first failure sends one `observed` frame with the same `rev` and entries plus
   `stale: {since, reason}`; nothing more is sent while scans fail, and the next good scan sends one
   without `stale`. Frames carry `scannedAt` (epoch ms of the good scan the list is from). The host
   keeps `stale` and `scannedAt` per machine and shows them on every entry (`aio observe --json`:
   `stale`, `scannedAt`). When herdr does not answer for a pane it answered for before (same
   `pid:startSec`), the entry keeps that pane, `state` and `input: "pane"` with `herdrStale: true`.
   A change to that flag alone sends an `observed` update under the same rate limit without raising
   `rev`. Unchanged scans send nothing. A reconnecting host gets the current flags in `hello`.
3. New host → executor frame `{"t":"exclude","nativeIds":["claude-code:5b1e…"]}`: native sessions
   the host drives on that machine through another path (another executor binding); sent after
   `resume` and on change; the executor never lists them (§3.5).
4. `EXEC_HOST_FRAMES` gains `exclude`; `EXEC_EXECUTOR_FRAMES` gains `observed`.
5. `EXEC_ERRORS` gains `observe_gone` (the terminal agent exited or is not discovered; not
   retryable), `input_unavailable` (no delivery path now; not retryable), `input_too_long` (over
   16 KiB; not retryable), `agent_blocked` (a dialog, text in the input box, our earlier text still
   in the box, or an unknown screen; retryable), `held_by_terminal` (OV-7; not retryable),
   `stale_request` (the menu changed or went away; not retryable).
   `EXEC_UNKNOWN_OUTCOME_CODES` gains `delivery_unconfirmed` and `process_exited`.
   Turn error codes written by observe sessions (in `turn.completed.error.code`, each with
   `retryable:false`): `conversation_cleared`, `process_exited`, `delivery_unconfirmed`.
6. **New command `respond`** (increment 5): `{op:"respond", requestId, decision}`, cid
   `r:<requestId>`, errors `unknown_request` / `already_resolved` / `stale_request`, as designed in
   host-executor `README.md:383`, `:419`; `HostRuntime` routes it to the session, and
   `RemoteSession.respond` sends it instead of refusing. Adoption is `open`, input is `startTurn`,
   interrupt is `interrupt`. Host-executor §11.1's `announce` and `cmd deliver` are dropped there in
   the same change, with a pointer here.
7. Executor-internal, never on the wire: an observe session attaches `native:{obs:{…}}` (§4.6) to
   each event; `HostRuntime` moves it into the `ev` journal record and removes it before sending.
   The reopen cursor is an executor-internal open argument the host cannot send.

`packages/protocol/src/events.ts`: `session.bound` gains `observe?` (re-emitted when it changes):

```json
{"t":"session.bound","nativeId":"5b1e…","observe":{"input":"pane","answers":"screen","interrupt":"keys",
 "fidelity":"transcript","where":"herdr w1:p1","pane":{"mux":"herdr","server":"default","id":"w1:p1"},
 "note":"messages are typed into the terminal as you"}}
```

`input`: `none` | `pane` | `native` (Codex app-server); `answers`: `none` | `screen` | `native`;
`interrupt`: `none` | `keys` | `native`; `fidelity`: `transcript` | `appserver`. `pane?:
{mux, server?, id}` (additive, optional; absent outside a pane): the pane the executor bound, in
the multiplexer's own names (`server`: the herdr session name, or the tmux socket path; `id`: the
pane id), so a client that also has a display's live terminal of that pane joins the two by
`(server, id)` (Boundary, §9); it is re-emitted when the binding moves to another pane, including
a herdr `pane move` that gives the same process a new pane id (§3.4). The proxy filter
already passes `session.bound` (`filter.ts:116-120`). No new notice code: every notice an observe
session writes is `other`; `continuity` is written by the host (§2.3). No `headline` is sent (the
filter drops it).

Kernel, lane and CLI seams (generic, no executor knowledge):

- `KernelContext.lanes.open(sessionKey, agent, opts)` gains `opts.resume` (§2.3).
- Lane admission reads the latest `session.bound.observe` (§5.5); refusal reason `read_only: …`
  (`terminal_owner_only` is no longer produced: decision 68, §5.5).
- `SessionInfo` (`aio sessions`, `/api/sessions`) gains `observed?: {machine, input, where, pane?}`
  (`pane` as in `session.bound.observe`, for the display join).
- `onClosed` in `bindings.ts` takes a reason (the observe session passes "the terminal agent exited").
- **The host ends an observed child.** When an observe binding closes for good (its terminal left
  the conversation (`/clear`, a switch, an unbind) or its conversation is gone, `closed{reason}` from
  the executor; or `aio observe forget`; an exit alone leaves it startable again, §3.4), the `executors` feature
  appends `notice{code:"session_ended"}` (the code waited-on §11.1 adds) to that session's log
  before any cleanup, so waits on it report `finished` (waited-on §3.1). A later resume that
  re-opens the same host session (§3.4) does not clear it: waits that ended stay ended.
- No lane change for "blocked": a blocked agent with no readable menu opens a choiceless request
  (§6), which the lane, the attention fold and the waits already handle; the lane keeps dropping a
  harness `session.state` other than `stalled`/`error` (`lane.ts:1792-1797`).
- Host config `observe.local` (§2.3); CLI `aio observe …` (§8.1) incl.
  `aio observe enable|disable` (writes `observe.local`).

---

## 3. Discovery and binding

### 3.1 Local sources per harness

| Source | Claude Code | Codex |
|---|---|---|
| Config dirs | `observe.claudeConfigDirs` (default: `$CLAUDE_CONFIG_DIR`, `~/.claude`, `~/.config/claude`, those that exist) | `observe.codexHomes` (default: `$CODEX_HOME`, `~/.codex`, `~/.config/codex`) |
| Live sessions | `<dir>/sessions/<pid>.json`, only when `pid` is in the current `ps` snapshot and its `procStart` equals that process's start (both as epoch seconds, ±1 s): explicit pid → `sessionId`, `cwd`, `status`, `kind`, `entrypoint` | writer locks are held by the shared app-server daemon, not by the terminal process: a lock is never an explicit id for a terminal process, only "this thread is live on the shared server" (and only while held as an open fd, `lsof`; a lock file without a holder means nothing); the app-server's `thread/loaded/list` and broadcasts (C1, C6) |
| Explicit id | the registry `sessionId` (wins); argv `--session-id X`, `--resume X`, `-r X` (`X` or `=X`) only as a hint (§3.3 rule 5); `--continue` is not explicit | argv `resume <id>` only; `resume` without an id and `--last` are not explicit |
| Transcript | `<dir>/projects/<slug(cwd)>/<id>.jsonl`, else `projects/*/<id>.jsonl`; slug: every character outside `[A-Za-z0-9-]` becomes `-`, tried for the cwd and its realpath | `<home>/sessions/*/*/*/rollout-*-<id>.jsonl`; several files per id are possible: the one with the newest first line is current, each has its own `fileKey` (§4.7) |
| Not ours | registry `entrypoint` other than `cli`, `kind` other than `interactive` | `session_meta.originator` naming agents-io (`agents_io`) |
| Status | registry `status` (`busy` → running, `idle` → idle, `shell` → running) | `thread/status/changed` from the app-server when shared; else the rollout: `task_started` without `task_complete`/`turn_aborted` → running |
| herdr (in a herdr pane, both kinds) | per running herdr server: `agent list`: `pane_id`, `terminal_id`, `agent` (`claude`), `agent_status`, `agent_session` (kind `id`: an explicit id, below the registry; kind `path`: the transcript path, checked to be under a config dir) **(check, §1)**; `pane process-info`: the pane's `shell_pid`, found on the agent process's ancestor chain in the `ps` snapshot (§3.2 step 2a) | the same, `agent` `codex`; `agent_session` kind `id` is an explicit id (above argv); else argv `resume <id>` |
| Status in a herdr pane | herdr `agent_status` first: `working` → `running`, `idle`/`done` → `idle`, `blocked` → `requires_action` (in the `observed` list; an adopted session gets the §6 request), `unknown` or no agent detected → the row above | the same |
| Never read | `<pid>.*.key`, `.credentials*`, settings files, process env | `auth.json`, process env |

Values taken from argv that start with `-` or contain `/*?[` are refused.

### 3.2 The process scan (every 4 s; readers get the previous snapshot)

1. One `LC_ALL=C TZ=UTC ps -U <own uid> -ww -o pid=,ppid=,tty=,lstart=,command=` (Linux: `/proc`
   directly, own uid only). Start times are parsed to epoch seconds. Keep processes whose program is
   `claude` or `codex` (a `node`/`bun` wrapper is recognised by its script name), that have a tty,
   and whose parent is not the same program (the outermost wrapper only); argv is parsed only for
   those. No tty means a scripted or driven run (`claude -p`, the SDK): never listed.
2. Ancestor walk, at most 30 steps over the same snapshot: an `aio` or `aio-exec` ancestor marks the
   process as agents-io's own (§3.5); the first `herdr`, `tmux`, `zellij`, `wezterm`, `kitty` gives
   `where.mux`; the first non-shell ancestor gives `where.terminal` (`sshd` → `ssh`, iTerm2,
   Terminal, VS Code, …). tmux pane: the server's socket is taken from the tmux server process's
   argv (`-S path`, `-L name`), else `/tmp/tmux-<uid>/default`, never from env (a daemon under
   launchd has no `TMUX_TMPDIR`); one `tmux -S <socket> list-panes -a -F '#{pane_pid} #{pane_id}'`
   per server (timeout 1 s), matched by `pane_pid` on the ancestor chain; herdr: step 2a.
2a. **herdr, read directly** (`observe/herdr.ts`, unless `observe.herdr:"off"`), only when some
   listed process has a `herdr` ancestor: one `herdr session list --json` for the running servers
   (named sessions included; ids are scoped to one server), then per running server one
   `herdr --session <name> agent list` (JSON envelope, timeout 1 s), from the executor itself; for
   each agent pane whose `revision` changed, one `pane process-info <pane_id>`. The match is the
   pane's `shell_pid` on the listed process's ancestor chain (as tmux's `pane_pid`), not the
   foreground pid: an editor or pager the agent launched can hold the terminal's foreground while
   the agent still runs in the pane. A match gives the process its herdr server and `pane_id`, its
   herdr state (§3.1) and, when herdr has one, its `agent_session`. A listed `claude`/`codex` with
   a `herdr` ancestor that no agent pane matched (herdr has not detected it yet, or has dropped it)
   is matched through that server's `pane list` and `pane process-info` of the panes not matched yet
   (cached by pane `revision`): it gets its pane, with no herdr state (state from the transcript or
   the screen, as `unknown`). No subscription in increment 1c (§2.2): herdr state is at most one
   scan (4 s) old. Only herdr's own CLI or socket on this machine is asked: never `--machine` or
   `--remote`, never a terminal display tool's node or a hub (OV-9). herdr not installed, not
   running, or too old for a method: the step is skipped, herdr panes keep `where.mux:"herdr"`
   without a pane id and get the bare terminal treatment (`input:"none"`), with the note "herdr did
   not answer". `foreground_processes` (argv, cwd) is not used (OV-1: argv only from `ps`, by the
   §3.1 flag rule).
3. cwd: from the Claude registry when it has one; else Linux `/proc/<pid>/cwd`, macOS one batched
   `lsof -a -d cwd -Fn -p p1,p2,…`. Codex writer locks: one batched `lsof -Fn` over the lock dir.
4. Each listed process gets an **owner key**: tmux `pane:tmux:<socket>:<paneId>`; herdr
   `pane:herdr:<server>:<terminal_id>` (not the pane id, which a `pane move` changes) **(check that
   `terminal_id` survives `pane move`; if not, a herdr pane's key is `pid:<pid>:<start>` like a bare
   terminal's)**; else `pid:<pid>:<start>`. The pane form survives nothing by itself: a new process
   in the pane is a restart (§3.4); the same process under a new herdr pane id is a move (§3.4).

Cost: one `ps`, at most one `lsof` per kind, one `tmux` per server, one `herdr session list` and
one `herdr agent list` per herdr server every 4 s, only while some process has a `herdr` ancestor
(plus `pane process-info` only for panes that changed); registry files are
read only when their mtime changed. Transcripts are only `stat`ed at discovery and read only for
adopted sessions (and at most 24 lines / 48 lines of a header when binding needs it).

### 3.3 The binding algorithm (`bind.ts`)

State: `claims: Map<realpath, ownerKey | "">` (`""` = retired: taken, owned by nobody),
`bound: Map<ownerKey, {kind, nativeId, path}>`, `explicit: Map<"kind:nativeId", ownerKey>`,
`excluded: Set<"kind:nativeId">`, `started: Map<ownerKey, startSec>`.

Each round, in this order, for every listed process:

1. **Explicit ids first, for everyone.** Collect every explicit id held by a live process (§3.1:
   a registry file only when its pid and start match the snapshot, else it is "not explicit", never
   another owner; Codex argv `resume <id>`; herdr's `agent_session` for the pane the process was
   matched to, §3.2 step 2a) into `explicit`, and claim its file for its owner before any other
   step runs. An explicit id whose file does not exist yet
   stays explicit and unbound ("starting"); it is **never** replaced by a guess.
2. **Sticky.** An owner whose bound path still exists and whose explicit id (if any) has not changed
   keeps it.
3. **Unique candidate, only without any explicit id.** Candidates: transcripts of that kind in the
   process's cwd dir (Claude: the slug dir; Codex: rollouts of today and yesterday whose
   `session_meta.cwd` equals the cwd or its realpath) that are not claimed or retired, whose native
   id is not in `explicit` (reserved by id, wherever its file is) or `excluded`, not empty, not a
   side chain (`isSidechain`; Codex `forked_from_id` or a `source` naming a subagent), not ours
   (§3.1), born no earlier than the process start minus 5 s, with mtime after it. Codex candidates
   count only once their first user line is written (header-only rollouts of two fresh sessions
   look alike). Bind when **exactly one** candidate fits **and** exactly one process of that kind
   in that cwd whose start falls in `[file birth − 5 s, file birth]` is without a bound file;
   processes with an explicit id but no file yet count in that check.
4. **Unbound.** Listed with `bound:false` and a one-line `note` ("two claude in ~/x started within
   5 s: can't tell them apart"; "no registry file: Claude Code older than …"; "codex resumed an
   older conversation without naming it: run `codex resume <id>`"). Its state comes from herdr's
   `agent_status` in a herdr pane, from the screen in another pane, else `unknown`. It cannot be
   adopted until it binds.
5. **Precedence among explicit sources.** The registry `sessionId` wins (it is written by that very
   process); herdr's `agent_session` comes next (Codex's only explicit id besides argv). An argv id
   (`--resume X`) is only a link hint for §3.4 ("re-open the host session that has X"), applied
   when the registry agrees or the process has no registry file. A resume that forks to a new id
   therefore binds the new id and links nothing.

Rules: compare paths by realpath; take a claim only through `claim(owner, path)`, which retires
(sets `""`) any other path that owner held; compute `excluded` before locking `claims`; a process
whose explicit id is in `excluded` is not listed (it is someone else's session) unless the id reached
it by argv **and** the process is not a descendant of an agents-io process (§3.2 step 2): that is a
person resuming it by hand, and the id leaves `excluded`.

Why not rank: ranking among several candidates (newest, earliest born) is what puts one terminal's
conversation in another's session. With registry files (current Claude Code) the explicit path
covers the common case; Codex has an explicit id only when resumed by id, so the unique-candidate
rule carries Codex (one agent per directory); everything else is honestly unbound.

### 3.3a The harnesses' own word: agents-io's session hook

What a terminal agent writes on its own (registry files, open rollouts) does not always tie a running
process to its conversation: agy writes nothing that does, and a Codex TUI on a shared app-server
leaves its old and new conversations both loaded there after `/new`. So, as Persona does with its
node hooks, the executor installs a small hook of its own into every harness home it finds (beside
the aio skill and herdr's integration, `session-hooks.ts`; reported in `hello.agentTools.sessionHooks`):

- Claude Code: `settings.json` `hooks.SessionStart` (startup, resume, `/clear`, compact);
- Codex: `hooks.json` `hooks.SessionStart` (startup, resume, `/new` and `/clear` as `clear`,
  compact, fork), with its trust in `config.toml` (`[hooks.state."<hooks.json>:session_start:<g>:<h>"]
  trusted_hash`, the hash Codex computes; Codex runs no user hook it has not been told to trust);
- agy: a group `agents-io` in the `hooks.json` agy reads (`~/.gemini/config/hooks.json`, beside its
  data directory), `PreInvocation`, before each model call, naming the conversation.

The hook is one POSIX sh script in the executor's state directory; it keeps only the session id,
`source` and event name of its input (never a prompt or a path) and writes
`records/<harness>.<session>.json` with its process ancestry (`ps`), parent first. Discovery reads
the records each scan (`observe/hook-records.ts`): the reporter is the first harness process of the
chain (the outermost of the same harness right above it: a wrapper, the TUI above a helper), never
one that started after the record (a reused pid); a `claude -p` run by a Bash tool reports for
itself, a shell between. Its latest record is that process's explicit id (rule 1): below a live
Claude registry file, above herdr's `agent_session` (which stays a second source) and argv; for agy
the latest that is not one of its in-process subagents, in a pane or not (its cwd read as for Codex,
so `cwdRoots` holds); for a Codex TUI when its own processes hold that rollout or none. A Codex TUI on
a shared app-server is the exception: the server runs its hooks (with its own environment and
ancestry), so a record whose chain reaches a `codex app-server` is the server's, and says when each
conversation it holds was last entered; of the several the server holds in a TUI's cwd, the one
entered last since the TUI started is the TUI's when no other TUI there could have it
(`resolveServerHeld`); two TUIs on one server in one cwd stay unbound with their choices after a
`/new` (never a guess between two). Records whose processes are all gone are deleted.

### 3.4 Re-binding

| Event | Detected by | What happens |
|---|---|---|
| `/clear` (Claude) or `/new` (Codex) in the same process | registry `sessionId` changes; Codex: a new rollout for the same unique owner | old path retired; new one claimed; an adopted session (or a pane session agents-io started: one rule, decision 68, `observe/conversation.ts`) reads what the old transcript holds and ends: the running turn (if any) ends `interrupted` with `error:{code:"conversation_cleared", retryable:false}`, a pending typed input `conversation_cleared`, and the host writes `session_ended` naming the new conversation's session key; the new conversation is listed and adopted as any terminal's |
| Compaction | Claude `system/compact_boundary` or `isCompactSummary` in the same file; Codex a top-level `compacted` line plus an `item_completed` `ContextCompaction` | not a re-bind: one `item.completed{type:"compaction"}` and a `notice{code:"compacting"}` |
| Resume in another process (`claude --resume X`, `codex resume X`) | explicit id from registry/argv (§3.3 rule 5) | the new owner claims the path (the old owner's process is gone, or it is OV-7's two-writer case, shown as a notice); the host re-opens the binding of the session that has `X` in `native_ids` automatically, **only if that session has no live binding**: a second live process on the same conversation gets its own discovered entry, is not auto-adopted, and the existing session gets a notice "X is also open in <where>". A re-open after the agent exited is a new life of the same host session: its earlier `session_ended` stays and waits that ended on it stay ended (`finished` means "that process ended"); the host writes a `notice{code:"other"}` "resumed in <where>", and a person who wants to hear about it again follows it again (one command or one tap, §8) |
| Claude `continued-in` line **(check its meaning and fields)** | the line names a new session id | treated as a link hint like an argv resume |
| Fork (`--fork-session`) | new session id in the registry | a new discovered entry; not the same host session |
| pid reuse | the start time differs from the recorded start | treated as a new process |
| Pane reuse (new process in the same pane) | the pane's process pid or program changes | `restart(owner)`: clear its binding, retire its claims, add their ids to `excluded` (an explicit id that names one again removes it) |
| herdr pane moved (`pane move` to another workspace) | the same process (pid and start) and owner key under a new herdr pane id | not a restart: binding and claims stay; an adopted session gets `session.bound` with the new `observe.pane` (§2.5), and the `observed` list the new `where.pane` |
| Process exits | gone from `ps` (1 s `kill(pid,0)` for adopted sessions), or found gone when the executor restarts | first drain the transcript to EOF and parse it; only a turn still open after that ends `ambiguous{process_exited}`; then the session stays startable again, as a pane session whose terminal UI exited (decision 68: one kind of session): the executor makes its binding a pane binding of the same kind (`bind` with `paneAgain`, its bid, gen and esid kept, the directory it ran in, the home its conversation is kept in, the herdr pane it ran in), says so with a notice and `session.state idle`, and sends no `closed`; its next message resumes the conversation in one new herdr tab (`claude --resume`, `codex resume`, `agy --conversation`) and is typed there, and from then on it is a pane binding like any other. Refused (`input_unavailable`, said why and what to do) only where this machine cannot: no panes, no pane harness of that kind, a home no instance or provider starts from. A conversation that is gone ends it (`closed`, "the terminal agent exited and its conversation is gone"; the host appends `notice{code:"session_ended"}`, §2.5 seams) |
| Transcript rewritten or truncated | size below the offset, or the file id changed | §4.1 |

### 3.5 Excluded

- Processes with an `aio` or `aio-exec` ancestor (§3.2 step 2): an `aio tui` takeover
  (`takeover.ts:98` puts `--resume`/`--session-id` in argv) and any driven TUI are never listed,
  so the argv exception of §3.3 can never make them adoptable.
- Native ids of the executor's own driven bindings (`bindings.ts` knows them).
- Native ids the host sends in `exclude` (§2.5 item 3).
- Registry `entrypoint` other than `cli` (e.g. `sdk-ts`) and `kind` other than `interactive`; Codex
  rollouts whose `originator` is agents-io's.
- Nothing is excluded by looking for marker strings in transcript text.

---

## 4. Incremental parsers

### 4.1 The tail reader (`tail.ts`)

State per bound file: `fileId` (`dev:ino`), `offset`, `partial` (bytes after the last `\n`).

- Each poll: `stat`. Same size as `offset`: nothing. Size below `offset` or a new `fileId`: the file
  was rewritten. Find the line whose key (Claude `uuid`, Codex `ordinal`) is the last journaled
  cursor's (§4.6) and continue after it; if it is not in the new file, a
  `notice{code:"other", message:"the transcript was rewritten; reading from the start of its last
  turn"}`, then §4.2 on the new file, where events whose ids the binding already journaled are
  skipped. Otherwise read from `offset` to the last `\n`; the unfinished tail waits for the next
  poll; `offset` moves only past whole lines.
- Line cap 16 MiB; longer lines are skipped with a debug log. Claude lines starting
  `{"type":"api-request` are skipped by a prefix test before JSON parsing (all of them start so).
- Pace: 250 ms while a turn runs, 1 s idle; `fs.watch` wakes it early, polling always stays.

### 4.2 Opening (first adoption only)

The first adoption of a native id imports the **last turn** (and the latest plan), not the whole
history: read a 1 MiB window from the end, growing ×4 until it holds the start of the last turn
(the last typed user line); scan back in 512 KiB chunks (cap 16 MiB) for the latest plan tool call
so the plan is there. `aio observe follow --history N` imports the last N turns instead. A re-open
of a native id the executor already has a cursor for (re-follow, §3.4 re-open, restart) continues
from that cursor instead (§4.6). One line: a short log and fast adoption over a complete history
that the transcript already keeps.

### 4.3 Claude Code mapping (`parse-claude.ts`)

An allow-list: line types and values not in this table are ignored (including `agent-name`,
`atis-latch`, `pr-link`, `cost-state`, `api-request-shape`, `session-owner`, `file-history-*`,
`ai-title`, `last-prompt`, `queue-operation`, `system` `local_command`/`informational`/`away_summary`).

| Transcript | Event |
|---|---|
| `isSidechain: true`, `isMeta: true` (except below) | nothing |
| `user`, string content, `promptSource:"typed"` or `origin.kind:"human"` (a **typed user line**) | opens a turn: `turn.started{turnId:"o:<promptId>", initiator:"foreign", inputIds:[], replyRoute:null}` (if a turn is open it completes first, §4.5); then `item.completed{type:"user_message", title: one line}` with `<pasted_content …>` wrappers removed |
| `user` with `promptSource:"system"` or `origin.kind` `task-notification` / `peer` | a turn with `initiator:"harness"` (a background task or a peer woke the agent) |
| `user` with `promptSource:"queued"`, or `attachment.type:"queued_command"` with a human origin | a prompt typed while busy: **one** `item.completed{type:"user_message"}`, keyed by the consuming line's `uuid`, emitted when it is consumed: into the running turn, or as a new turn when none is open **(check: which of the two lines Claude writes for one queued prompt; emit from one)**. `queue-operation` `enqueue`/`dequeue`/`remove` emit nothing (a removed prompt never appears) |
| `user` text "[Request interrupted by user…]" | `turn.completed{status:"interrupted"}` |
| `assistant` block `thinking` | `item.completed{type:"reasoning"}`, one per `message.id`, emitted when that `message.id` closes (a line with another `message.id`, a user line, or the turn's end) |
| `assistant` block `text` | buffered per `message.id` like reasoning; on close `text.snapshot{final:false}` with the turn's text so far; text before a `tool_use` is interim, the last text of the turn is final |
| `assistant` block `tool_use` | `item.started` via `itemType`, `itemTitle`, `inputSummary`; `TodoWrite` also `plan.updated` via `planSteps` **(check: the current task tools, which may replace `TodoWrite`)**; `AskUserQuestion` stays open until its result |
| `assistant` with `isApiErrorMessage`/`apiError` | `notice{code:"other"}` with the error's first line; the turn ends `failed` if no later assistant line follows before the next typed user line |
| `assistant` `stop_reason:"refusal"` | the turn's last text, then `turn.completed{status:"failed", error:{code:"refusal", retryable:false}}` |
| `user` block `tool_result` (a `user` line, but not a typed user line) | `item.completed` with `resultPreviewText`/`preview`, `failed` on `is_error`; duration from the two timestamps |
| `system` `turn_duration` | `text.snapshot{final:true}` with the last text, `usage` (summed `message.usage` of the turn's distinct `message.id`s), `turn.completed{status:"completed"}` |
| `system` `compact_boundary`; a `user` line with `isCompactSummary` or starting "This session is being continued" | `item.completed{type:"compaction"}`, `notice{code:"compacting"}`; not a new turn |
| `permission-mode` | at a turn's start and on each tightening within it: `permission.mode{mode, previous, model, trigger:"terminal"}`, `previous` and `model` (the last assistant `message.model`, else `""`) from parser state; a loosening shows at the next turn's start (HC-5, HC-6) |
| `continued-in` | a link hint (§3.4) |
| typed text starting `<`, `# AGENTS.md`, `Caveat: ` | dropped as noise |

Turn end without `turn_duration` (older Claude Code): the turn completes when the last assistant
line has `stop_reason:"end_turn"`, no `tool_use` is open, and either the registry says `idle` or the
pane shows the idle prompt; a later **typed** user line always completes the previous turn
(`tool_result` lines are `type:"user"` too and never do). A completion decided by these live
signals is journaled like any event, so a replay does not need the signals again.

### 4.4 Codex mapping (`parse-codex.ts`)

One source per kind, so one tool or message is exactly one item:

| Rollout | Event |
|---|---|
| `session_meta` | `session.bound{nativeId:id}` (once) |
| `event_msg task_started{turn_id, turn_attribution.turn_trigger}` | `turn.started{turnId:"o:<turn_id>", initiator: "foreign" when `turn_trigger` is `user`, else "harness"}` (or the host's turn id when this turn is the one agents-io delivered, §5.3) |
| `response_item function_call` / `custom_tool_call` / `local_shell_call` | `item.started` keyed by `call_id`; `update_plan` also `plan.updated` via `planSteps` (exported from `harness/codex` in increment 3) |
| `response_item *_output` | `item.completed` keyed by the same `call_id`; "Process exited with code N", N ≠ 0, is `failed` |
| `event_msg item_completed{item}` for `UserMessage`, `AgentMessage`, `Reasoning`, `ContextCompaction` only | keyed by `item.id`: `UserMessage` → `user_message` (text from `content[].text`); `AgentMessage` → the turn's text (`phase:"commentary"` interim, `"final_answer"` final); `Reasoning` → `reasoning` (from `summary_text`); `ContextCompaction` → `compaction` plus `notice{code:"compacting"}`. Summaries are built per type from the snake_case fields (§1), not through `summarizeItem` |
| `event_msg item_completed` for `CommandExecution`, `FileChange`, `McpToolCall`, `CollabAgentToolCall`, `SubAgentActivity`, `ImageView`, `Extension`, unknown types | nothing (the `response_item` pair above is the source) |
| `event_msg token_count` | `usage` (the last one of the turn) |
| `event_msg task_complete{last_agent_message, error}` | `text.snapshot{final:true}`, `turn.completed{status:"completed"}`, or `failed` with `error:{code:"codex_error", retryable:false, message}` when `error` is set |
| `event_msg turn_aborted{reason}` | `turn.completed{status:"interrupted"}` (reason `interrupted`) or `failed` |
| `response_item message` / `agent_message` / `reasoning` / `additional_tools`, `compacted`, `turn_context`, `thread_settings_applied`, `world_state`, `token_usage_record`, `inter_agent_communication_metadata` | nothing |

A parser test proves one command produces exactly one item, one answer exactly one text. Turns did
not overlap in the sample, so the parser keeps one open turn; a `task_started` while one is open
completes the open one first.

Codex threads loaded on the shared app-server could instead be followed through the app-server
(`fidelity:"appserver"`, token deltas, native approvals, C3-C6), but subscribing means
`thread/resume`, which is not passive. Increment 3 reads rollouts for every Codex session (one code
path, embedded or shared) and uses the app-server only for status and input (§5.2).

### 4.5 Parser state

`{turnId?, turnInitiator, openTools: Map<id, {title, startedTs}>, pending: Map<message.id, blocks>,
text, interimText, usage, mode, model, lastPlanHash, pendingDelivery?}`: in memory only. It is never
checkpointed: after a restart it is rebuilt by parsing again from the start of the open turn (§4.6).
A turn still open when a new typed user line arrives completes first (`completed`, with what text it
had).

### 4.6 The cursor, the journal and replay without duplicates

- The event cursor across the link is phase 2's: the executor numbers durable events per binding
  (`x`), the proxy writes `src = jid:bid:x` into the log row (HX-7), the host acks after commit.
- The transcript cursor rides on each event. The journal has no batches (one record per line,
  `journal.ts:136`), so the observe session attaches `native:{obs:{nativeId, fileKey, turnStart, n}}`
  to every event: `turnStart` is the byte offset of the line that opened the current turn (or of
  the first unparsed line between turns), `n` the number of events already emitted since it.
  `HostRuntime.onEvent` copies it into the `ev` record and strips it before sending (the filter
  would drop `native` anyway, `filter.ts:86`; the offsets should not cross the link). One record is
  atomic, so the cursor and its event are always journaled together.
- **Restart.** `HostRuntime` reopens every observe binding at start (after `settleOrphans`, which
  leaves observe bindings' open turns alone: the transcript says how they ended) and on a host
  `resume` with `keep`; a read-only session receives no `startTurn` that would rebuild it otherwise.
  The reopen passes the binding's last cursor as an executor-internal open argument; the parser
  re-reads from `turnStart` and skips `n` events. No parser state is saved.
- **Per native id.** The executor also keeps the last cursor per `(kind, nativeId, fileKey)`,
  derived from `ev` records and kept across journal segment rotation like binding state. A new
  `bid` for a known native id (forget and re-follow, a §3.4 re-open) continues from it; §4.2 applies
  only to a first adoption.
- Nothing ephemeral is sent for observed sessions (`onEvent` drops ephemeral events today).
- **Wiped or rolled-back journal** (`jidKnown:false`, host-executor §7.1): the binding reopens and
  the observer reads from the start of the last turn again. Ids are the same (§4.7), so the filter
  drops the `turn.started` of the open turn (the log has it) and fences settled ones; a host turn
  delivered through §5.3 carries `turn.started.nativeTurnId` (`events.ts:105`) in the log, so a
  replayed `o:<native>` with that native id is fenced instead of becoming a second turn. Items of
  the open turn may repeat once, under one notice. Same trade-off as phase 2.

### 4.7 Deterministic ids

Never byte offsets (they change when a file is rewritten).

- `fileKey`: 8 base32 characters of a hash of the native id plus the transcript's file name (a
  rewritten file keeps its name; a new Codex rollout for the same id gets a new key).
- Turns: `o:<promptId>` (Claude), `o:<turn_id>` (Codex); without either, `o:<fileKey>:<uuid>` of the
  opening line (Claude) or `o:<fileKey>:<ordinal>` (Codex).
- Items: `tool_use.id` / `call_id`; Codex `item_completed` items by `item.id`; others
  `<kind>:<uuid>:<blockIndex>` (Claude) or `<kind>:<fileKey>:<ordinal>` (Codex).
- Requests from the screen: §6.

---

## 5. Input

### 5.1 What the session declares

Every observed session carries `session.bound.observe` (§2.5). The default is
`input:"none", answers:"none", interrupt:"none"`. A path upgrades it; losing the path (the pane
closed, the app-server stopped) downgrades it with a new `session.bound`. `aio attach`, the lark-bot
card and `aio sessions` show the `note` line, e.g. "read only: iTerm2, not in tmux or herdr; type in
its terminal" or "messages are typed into herdr w1:p1 as you".

### 5.2 Paths, in the order tried

| Path | When | `input` | Semantics |
|---|---|---|---|
| Codex shared app-server | the thread is loaded there (C1) and `thread/resume` does not report another active writer | `native` | `turn/start` (idle); the native turn id comes back, so the turn is matched exactly; approvals later through the same client (C5) |
| herdr pane | the process is in a herdr pane herdr answered for (§3.2 step 2a), `observe.input:"pane"` | `pane` | the pane procedure below over herdr's own API: `pane read` (`source:"visible"`) for the screen, `pane send-text` for the paste, `pane send-keys` for Enter, Esc and arrows; herdr's `agent_status` must also say `idle` or `done` (both mean ready for input; `working`, `blocked`, `unknown` → `agent_blocked`). `agent prompt` is not used here: it pastes and submits in one call, so the exact-box check before Enter (§5.3 step 5) and the step records could not be kept. `send-text` sends literal text (herdr's docs), so the executor adds the bracketed-paste wrapping itself (§5.3 step 4) |
| tmux pane | in a tmux pane, `observe.input:"pane"` | `pane` | the pane procedure below |
| zellij, wezterm | later increment, only where the CLI addresses a pane by id **(check zellij versions)** | `pane` | same procedure |
| nothing | bare terminal, SSH, a multiplexer without a pane address | `none` | `input.rejected` at admission (§5.5) |

Steering is `none` for observed sessions in the first input increment: an input that arrives while
a turn runs waits in the host queue and starts the next turn. Pasting into a running turn races the
turn's end (the text can start a turn of its own); it comes later, once receipts cover both cases.

### 5.3 The pane procedure (`input.ts`), for one host-dispatched turn

1. **Render** the inputs as the driven TUI does (`tui.ts:269-286`) without its turn marker; the
   owner's own text goes as typed (so `/compact` works for the owner). Control characters except
   `\n` and `\t` are removed, and so is every `ESC[201~`. Over 16 KiB: refused `input_too_long`.
2. **Read the screen** (bottom 40 lines; cache dropped). Paste only if the bottom shows the idle
   input prompt with an **empty input box**. A dialog (`screenAsks`, §6) → `agent_blocked` "it is
   asking a question" (and the card is opened if it was not); text in the input box →
   `agent_blocked` "someone is typing in the terminal"; working cues, a login wall or anything
   unrecognised → `agent_blocked`.
3. **Journal the intent** `{k:"intent", bid, cid:"t:<turnId>", turnId, fp, offsetBefore}` and fsync
   (`fp`: the first 64 normalised characters).
4. **Bracketed paste.** tmux: `load-buffer` from stdin into a named buffer, then
   `paste-buffer -p -d` to the pane (`-p` wraps it in bracketed-paste sequences when the program
   asked for them). herdr: `pane send-text <pane_id>` sends literal text, so the executor wraps it in
   `ESC[200~`…`ESC[201~` itself, only for a harness known to turn bracketed paste on (Claude Code
   and Codex do); the same condition as tmux's `-p`, decided per harness kind instead of read from
   the pane. Then journal `{k:"step", cid, step:"pasted"}`.
5. **Delayed Enter.** Wait 300 ms (550 ms above 1.5 KB, 800 ms above 4 KB; cancellable), read the
   screen again. Enter only if no dialog shows **and** the input box holds exactly the pasted text
   (or Claude's collapsed `[Pasted text #N +M lines]` placeholder for it) and nothing else; else no
   Enter, `agent_blocked`, and the note says "our text is in its input box". Journal
   `{k:"step", cid, step:"entered"}` and fsync, then `keys(["Enter"])`. One line: the person can
   still type in the sub-second between this read and the Enter; that window is accepted.
6. **Receipt.** Watch the transcript from `offsetBefore` for 8 s: the first typed user line (Claude),
   or the `UserMessage` of the next `task_started` (Codex), whose normalised text starts with `fp`.
   For an input starting with `/`, the receipt is Claude's `<command-name>/x</command-name>` line for
   that command (or, for `/compact`, the compaction item); those lines are noise to §4.3 but count
   here. Found: that native turn gets the host's `turnId` and the host turn's
   `turn.started.nativeTurnId` (so a replay fences it, §4.6); `input.consumed{inputIds, turnId}`;
   the turn's events flow as host-turn events, so its final answer goes to the sender's reply route
   (a lark message answered from the terminal agent). Recorded as
   `{k:"res", cid, value:{state:"accepted"}}`.
7. **Not found.** Read the screen: only if the box still holds exactly our text and no dialog shows,
   journal a second `entered` step and send one more Enter, then 6 s more. Still nothing:
   `turn.completed{status:"ambiguous", error:{code:"delivery_unconfirmed", retryable:false}}` with a
   one-line reason ("pasted into tmux %3; the transcript never showed it").

`agent_blocked` is retryable: nothing was typed, so the turn never began. The lane ends it
`not_started` (not `failed`), keeps the input queued and tries it again on the session's next
`session.state idle` (an event, not a timer) or after the end of a turn the agent runs by itself, as
often as it is refused, for as long as the session lives, until it is delivered or withdrawn
(HOSTS §4.50, INVARIANTS IN-10). A refusal after the paste (`retryable: false`) still rejects the
input with the reason, which the sender sees.

Edge, stated not hidden: if a background task starts a turn between steps 2 and 5, Claude queues the
pasted text into that turn (`queued_command`). The receipt matches it there: the host turn ends
`completed` with a `notice{code:"other", terminalHandoff:"taken"}` on the host turn ID. The answer
belongs to the running turn.

### 5.4 At most once, and ambiguity

- No byte reaches a pane without its journaled step (OV-4, HX-5).
- An executor restart with an intent and no `res`: the observer looks for the receipt in the
  transcript from `offsetBefore`. Found: accepted as above. Not found: `unknown`, the turn ends
  `ambiguous{delivery_unconfirmed}`; never pasted again, and Enter is never sent after a restart.
  With `pasted` and no `entered`, the session's `note` and the turn's reason say "our earlier
  message is still in its input box; press Enter there or clear it", so later deliveries are not
  blocked by an unexplained "someone is typing".
- A matching line that shows up after the turn was settled ambiguous becomes a foreign `o:` turn
  plus a `notice{code:"other"}` "your message arrived late, as turn o:…"; the person sees it,
  nothing reruns.
- The one extra Enter is safe only because step 7 re-reads the screen first and sends it only while
  the box holds exactly our text and no dialog shows.

### 5.5 Admission on the host: who may send, and refusal

- `input:"none"` → `input.rejected{reason:"read_only: <note>", replyRoute}` at once, so the sender
  hears why (e.g. "read only: iTerm2, not in tmux or herdr; type in its terminal, or run
  `aio observe takeover`").
- Only owners (`Policy.control`) may send typed input to an observed session; anyone else gets
  `input.rejected{reason:"terminal_owner_only"}`. An observed session is someone's own terminal;
  letting a channel bind other people into it is a later, explicit choice. No user step: owners
  already exist.
  - **Superseded (owner decision of 2026-12-09, decision 68):** a session the host started and one it
    follows from a terminal a person opened are one kind of session. Typed input to any terminal that
    takes input (`input: "pane"`) is admitted as for every other session, through `policy.admit`
    (owners, other agents, channel users, timer, listen and schedule wakes); the only refusal is
    `input: "none"` → `read_only: …`. `terminal_owner_only` is no longer produced.
- An `observe`-mode input (`aio run --observe`, the inbound `observe` action) behaves as everywhere:
  admitted `observe_only`, recorded in the log as context, never typed into the terminal.
- Inputs that arrive while the machine is away wait in the host queue (phase 2 §9.3).

### 5.6 Outside a multiplexer

- Codex: the shared app-server path (§5.2) works from any terminal.
- Claude Code: `none`. Its inbox needs the token in `<pid>.*.key` or in the TUI's own children's
  environment (`bridge.ts:16-42`, K1, K3); reading either is reading a credential (OV-1). The
  `claude -p` relay (`native-dispatch/src/claude.ts:311-340`) costs a model call per message and
  delivers a relayed message, not the person's words. One line: read-only beats a token read or a
  paid relay.
- Never: TIOCSTI injection, writing to `/dev/tty*` (that is output, not input), GUI automation of
  iTerm2 or Terminal.app (a macOS permission prompt is a user step, and the screen cannot be read
  back reliably for the dialog guard).

### 5.7 Interrupt

Built for herdr and Claude Code in increment 5 (§11 "As built (5)"). `interrupt{turnId}`: only when the parsed open turn is that turn (PR-3: never a later one). Pane: read
the screen; working cues → journal the `key` step, then `keys(["Escape"])` once; a dialog → the same
Escape answers it "no", and its request is resolved `deny`. Codex native: `turn/interrupt`. The turn
ends by its own events (`turn_aborted`, "Request interrupted by user").

### 5.8 Typed while it works

Added 2026-12-10 (INVARIANTS IN-11, HOSTS §4.52). Claude Code keeps its box under the spinner while
it works; a message entered there is queued by the terminal (`queue-operation enqueue`) and handed to
the model at its next step (`attachment queued_command` in the running turn), or run as the next
prompt (`promptSource: "queued"`) when the turn ends first. Antigravity uses Enter and can promote
the matching queue preview once with Alt+M when offered. Its transcript confirms consumption with
`USER_INPUT`. Codex requires the rollout parser and excludes child sessions. The executor checks
`TYPES_WHILE_WORKING` and the current pane binding in `declarationNow` before declaring `typeAhead: true`.

- step 2 accepts a working screen whose box shows, empty, with no menu, permission prompt or question
  on it (`typeableBox`) and herdr not `blocked`; a command (`/x`) still needs the idle box;
- steps 5 and 7 check the same box before each Enter;
- for Claude Code, step 6 also accepts the `enqueue` line as a receipt for a message typed while it worked.
  The host turn ends `completed` with a `notice{code:"other", terminalHandoff:"queued"}` on the host turn ID.
- the executor takes the turn although another is open on the binding (no `busy`); the host never
  writes it as a turn of the log: the lane records it in the running turn (IN-11).

The readiness watch after a refusal still waits for the idle box: the lane tries again when a request
is answered or the turn ends.

---

## 6. Confirmation menus as cards

Only where a pane can be read (`answers:"screen"`). Built for herdr and Claude Code in increment 5:
where it differs from this section (the card's kind and decisions, the id, the keys), see §11
"As built (5)". Mechanism (in `observe/screen.ts`), described:

1. **Parse.** From the bottom of the screen: drop box-drawing borders, remember the last long rule as
   the dialog's top, find the last numbered line (`1.`/`1)`, optionally behind a cursor glyph) or
   cursor line, collect a key-hint line (Enter/Esc/Tab/arrows with confirm/cancel/select…), extend
   upward over consecutive numbers (bridging a blank or a rule when the numbering continues), and
   split wrapped lines into label or description by column width (CJK counts 2).
2. **Is it a live dialog (`screenAsks`).** 2 to 9 choices; no idle prompt or idle footer below the
   menu; at most 4 text lines below it; a numbered menu needs a key hint or exactly one cursor; an
   unnumbered cursor menu needs both. A Markdown list in an answer or a quoted dialog fails this.
3. **Keys per choice.** With a cursor: Up/Down |Δ| times, then Enter (a bare digit does not confirm
   in some Codex menus). Numbered without a cursor: the digit. Neither: Enter. Esc is "no".
4. **Stable before shown.** Two reads at least 300 ms apart show the same menu fingerprint (hash of
   question and labels).

The card:

```json
{"t":"request.opened","requestId":"m:<fileKey>:<turnKey>:<fp8>","kind":"question",
 "title":"Claude Code asks in tmux %3","risk":{},
 "inputPreview":"Do you want to make this edit to src/app.ts?",
 "questions":[{"id":"menu","text":"Do you want to make this edit to src/app.ts?",
   "options":[{"label":"Yes"},{"label":"Yes, allow all edits during this session"},{"label":"No"}]}],
 "allowedDecisions":["answer","deny"],"allowAlways":false,"defaultDeny":false}
```

- Kind is always `question`: a screen is a screen; one line: plain options instead of
  approval-styled buttons, but no misread of what "Yes" approves.
- The keys and the fingerprint stay on the executor, keyed by `requestId` and journaled with the
  card; nothing about keys crosses the wire. The id is deterministic (`turnKey`: the open turn's id,
  or the last parsed line's key between turns; plus the fingerprint). On restart, open screen
  requests are reloaded from the journal and a menu on screen is matched to them by fingerprint
  before a new id is minted, so lines appended while the menu stayed up never open a second card.
- While the card is open the lane shows `session.state requires_action` itself (an open request
  with a `human` resolver, `lane.ts:1052-1055`); the executor sends no `session.state
  requires_action` (the lane drops a harness's, `lane.ts:1792-1797`). Who answers is the host's
  `Policy.resolve`, as for any question; for a waited child the waits resolver gives it to the
  waiter (waited-on §8.1).
- **Blocked with no card: a choiceless request.** When the agent is blocked but no card can be made
  (herdr `agent_status:"blocked"` with no menu that passes `screenAsks` yet or at all; or the
  last bullet's statuses without a pane), the executor opens a request with no options that only
  says where to answer:

  ```json
  {"t":"request.opened","requestId":"b:<fileKey>:<turnKey>:<n>","kind":"question",
   "title":"Claude Code is waiting for an answer in its terminal","risk":{},
   "questions":[{"id":"blocked","text":"Waiting for an answer in its terminal (herdr w1:p1)."}],
   "allowedDecisions":[],"allowAlways":false,"defaultDeny":false}
  ```

  `<n>` counts blocked periods in that turn. It is resolved `request.resolved{decision:null,
  by:{kind:"harness"}}` when the agent stops being blocked (herdr leaves `blocked`, the status
  leaves waiting), when its turn ends, or when a menu passes `screenAsks` (resolved first, then the
  card opens). A decision that still reaches the executor for it (a policy's `auto` deny, the
  lane's request timeout) sends no key (before increment 5, `RemoteSession.respond` refuses it,
  with the same effect): the agent stays blocked, and no second choiceless request is opened in the
  same blocked period. So herdr `blocked` opens the request within one scan, before the menu has
  been read stably twice; the card still needs `screenAsks` (herdr says *that* it is blocked, the
  screen says *on what*). The existing rules then apply unchanged: once the resolver is `human`
  (the policy's, or the waits resolver's for a waited child), the lane shows `requires_action`
  while a turn is open, the attention fold counts the request as `needs_you` (a request reason
  does not need an open turn), and waits report it as `needs_you` (waited-on §3.1).
- **Answer** (`respond`, cid `r:<requestId>`): read the screen again; `screenAsks` false or another
  fingerprint → `stale_request` and `request.resolved{decision:null, by:{kind:"harness"}}`. Else pick
  the choice (the shown digit, then the position, then a unique case-insensitive label match). Each
  key step is journaled before it is sent and preceded by a fresh read that matches the fingerprint
  (OV-5): send the arrows; read again and check the fingerprint and that the cursor is on the chosen
  line; then Enter. A digit is sent only right after a matching read. Any mismatch stops there with
  `stale_request`. `deny` sends Esc after a matching read. Drop the screen cache; ignore
  `requires_action` for 2 s.
- **Answered in the terminal** (the menu went away): `request.resolved{decision:null,
  by:{kind:"harness"}}`; lark-bot and CLI cards close.
- From lark-bot: the mirrored card shows the options as buttons (the compositor's question forms);
  from the CLI: `aio answer <session> <requestId> --choose 2` (waited-on §6.2) or `/choose` in
  `aio attach`.
- Without a pane: Claude's registry status `waiting` (**check the value; only `busy`, `idle`,
  `shell` were seen**) or Codex `waitingOnApproval` (C6) still opens the choiceless request above
  ("waiting for an answer in its terminal"): no card with options, because nothing could answer it.

---

## 7. Stall detection

- **Progress mark.** With a pane: a hash of the screen with spinner and timer lines removed
  (`esc to interrupt`/`esc to cancel` lines) and all digits removed; in a herdr pane also herdr's
  `state_change_seq` and `completion_seq` (a seq that moves is progress; herdr `blocked` is
  `requires_action`, never a stall). Without one: the transcript's size and mtime plus the registry
  status.
- **Reset** on a new turn, a new transcript line, or an answered card.
- **Stalled** when the mark is unchanged for the threshold while the session is `running`:
  `session.state stalled` and one `notice{code:"other"}` "no visible progress for 12 min" (both pass
  the filter; `headline` would not). Back-off per stall period: base, base × 2.5, base × 5 (12, 30,
  60 min by default; cap 60).
- **Nothing automatic.** An observed agent is the person's: no Esc, no nudge. A follower is told
  through the session's state and that notice (the mirrored card, `aio sessions`).
- **False "working".** Status says busy but the pane shows the idle prompt and the mark is unchanged
  for 15 s: treated as idle for completion (§4.3) and for input (§5.3 step 2 still decides).

---

## 8. Standalone UX

### 8.1 CLI

On the machine itself, no host needed (debugging, and increment 1a's whole surface):

```text
$ aio-exec observe
  #  ref        harness  where              cwd          started  state    input  bound
  1  d_k3q…     claude   tmux %3 · iTerm2   ~/src/app    10:02    running  pane   yes
  2  d_7xa…     codex    ssh                ~/src/app    10:04    unknown  none   no  (two codex in ~/src/app …)
$ aio-exec observe --follow d_k3q…     # prints the parsed events (text; --json for JSON lines)
```

On the host:

| Command | Does |
|---|---|
| `aio observe [--machine <m>] [--all]` | the discovered terminal agents of every machine (from the last `observed` lists; "last seen" when a machine is away), numbered, with the list's `rev`; adopted ones marked with their session key. No executor connected: prints how to get one (§8.4) |
| `aio observe follow <n\|ref> [--history N]` | adopt (one `open`) and `aio attach` to it: one command from "I see it" to "I watch it" |
| `aio observe adopt <n\|ref>` | adopt without attaching (it then shows in `aio sessions`) |
| `aio observe forget <session>` | close the binding; the log stays; a later resume does not re-bind it |
| `aio observe takeover <session>` | §10.6 |
| `aio observe enable\|disable` | the local observe-only child on or off (`observe.local`, §8.4) |
| `aio sessions` | observed sessions carry `observed · input pane\|native\|none · <where>` |
| `aio attach --session <key>` | as for any session; typed text is admitted or rejected per §5.5 with the reason printed; `/interrupt` and `/choose` per §5.7 and §6 |

List numbers are never trusted alone: `n` resolves against the `rev` the caller was last shown
(kept per terminal by the CLI, per chat by lark-bot); if the entry at `n` now has a different `ref`,
the command refuses with "list changed, run `aio observe` again". A `ref` always works.

### 8.2 lark-bot (or any channel with buttons), owner only

- `/terminals`: the discovered agents, one line each, with **Follow** buttons (each button carries
  the entry's `ref`, not its number).
- **Follow**: adopt, then register a person wait for the tapping owner on this chat
  (`until:"end"`, waited-on §4); the lane mirrors every turn of the session to this chat
  (`Lane.mirror`, waited-on §6.1): progress, the final answer, menu cards with their buttons.
  **Stop following** removes the wait.
- **Interrupt** button on the mirrored card while a turn runs (from increment 5; owner only; the
  `interrupt` command is journaled like any): an owner away from the machine can stop it.
- `/to <text>`: an input to the observed session this chat follows (or `/to <session> <text>` by
  session key; never a raw list index), as the owner; answered in this chat when `input` allows,
  else the refusal line of §5.5.
- Forget and takeover are CLI-only (`aio observe forget|takeover`); the docs say so.
- No card is pushed when a terminal agent starts, by default (§13 decision 1).

### 8.3 Docs

- `docs/HOSTS.md` executor section: observe mode, the `observed` and `exclude` frames, `respond`,
  the `session.bound.observe` field, the host `observe` config keys.
- `docs/CHANNELS.md`: `/terminals`, Follow, Interrupt, `/to`; forget and takeover are CLI-only.
- README "Getting started": "Already running `claude` in tmux? `aio observe follow 1`."
- `docs/INVARIANTS.md`: the OV group (§2.4); HX-5's note extended to keystrokes.
- `docs/HOSTS.md` also states the boundary: what the executor reads from herdr, that it offers no
  raw terminal or pane tree, and the pane-id join (§9).
- Host-executor §11.1 rewritten to point here.

### 8.4 Defaults that just work

- `aio serve` starts a local `aio-exec run --observe-only` child for its own machine when the
  executor program is installed and `observe.local` is not `false`: a machine row `local` is created
  approved, its token written 0600 into the daemon's state dir and passed by path; it connects over
  loopback. Observe-only means no driven instances on that child. One line: an extra process instead
  of a second, in-process code path.
  **Amended (session-placement §5.3, step 1b, 2026-12-05):** the child also has **pane-only**
  instances: one per Claude Code instance of the host's config, of the same name (`mode: "pane"`:
  it accepts an `open` only with `pane`, never headless; listed with inventory mode `pane`), so a
  session created on `local` in a herdr tab is started by the child, as on any other machine, and
  one without a pane still runs in the daemon's process. Its `pane` section comes from the host's
  config. **As built so far:** the child is started by the `executors` module when
  `executors.local` is set (opt-in for now; `{ observe: false }` keeps it from observing), with
  its config and token under `<dataDir>/local-exec/` (no `--observe-only` flag: it simply has no
  driven instance); the zero-step default, the not-installed hint, `/terminals` and
  `aio observe enable|disable` stay this increment 2's.
- `aio-exec` not installed: `aio serve` logs one line and `aio observe` prints "install aio-exec
  to see terminal agents on this machine" with the install command; never silence.
- Every `aio-exec` lists observe instances for the installed harnesses without config edits.
- Config dirs, transcript dirs, panes (incl. the tmux socket, §3.2; herdr through its own CLI:
  `herdr session list` names every running server, and `--session <name>` reaches each one, the
  default session included): found as in §3.1; nothing to configure for the usual layouts.
- Discovery is on; adoption is one command or one tap (§13 decision 1).

---

## 9. What a display plugin may add (optional), and what agents-io does not do

**Not agents-io's (Boundary).** agents-io offers no raw live terminal of a pane (no screen mirror,
no byte stream, no token-level streaming by sampling the pane), no view of herdr's pane tree
(workspaces, tabs, layout, focus), and no raw keystroke passthrough or interactive typing into a
pane. A person's message from lark-bot or the CLI is typed into the pane "as you" (§5.1), but only
as a structured input the host dispatched: the only bytes agents-io sends are the steps of such an
input, an interrupt or a card answer (§5, §6, OV-10). Those belong to the terminal display tool's node on that machine, which reads herdr on its
own; the executor and the node never talk to each other.

**The join.** When both are installed, a client (a display, or a page that shows both) joins a
pane's live terminal (from the node) to its structured conversation (from agents-io) by pane id:
`session.bound.observe.pane` and `SessionInfo.observed.pane` (§2.5), and `where` in the
`observed` lists, carry the pane the executor bound, in herdr's (or tmux's) own form: the server
(herdr session name or tmux socket) and the pane id, since a pane id alone is unique only within
one server. Nothing else is
shared; neither side needs the other to work.

A display (persona or another) reads the same session logs through the existing projections and
may add, in its own plugin:

- that live terminal and the pane tree, from its own node, joined by pane id;
- "bring this pane to the front", presence (is the person at the machine);
- a richer picker over the `observed` lists (the host exposes them to modules read-only).

Where an executor runs, the display does not feed waits or open sessions of its own for panes it
shows: the executor already knows which session a pane holds and whether its agent is blocked, from
herdr directly (§3.2). Only for a machine with no executor may a display's plugin ask its node
through a hub and bring those agents in itself, outside the core (waited-on §9). agents-io remains
complete without any display.

---

## 10. Driven sessions: what the same knowledge improves

1. **`aio tui` (Claude TUI takeover) in a pane.** When the TUI starts inside tmux or herdr, the
   bridge child reports `TMUX_PANE`/`HERDR_PANE_ID` (its own environment, not the TUI's secrets).
   With a pane: the owner's messages go by the pane procedure (§5.3) as real user messages, with the
   `UserPromptSubmit` marker still the receipt (`tui.ts:177-190`); `interrupt` becomes true (Esc,
   §5.7); `questions` becomes true for dialogs no hook covers (folder trust, `AskUserQuestion`, plan
   confirmation) through §6 cards, never while a `PermissionRequest` hook card is open. Without a
   pane: unchanged. The pane id is exposed as for an observed session (§2.5), for the display join.
2. **herdr delivery guard** (`native-dispatch/src/herdr.ts:62-78`): before `agent prompt` falls back,
   and always for `pane run`, read the screen and refuse over a dialog or typed text; `pane run`
   uses bracketed paste and a delayed Enter (the screen package, §2.2).
3. **`persona-runtime`'s herdr runtime**: the same `screenAsks` refusal, receipts and stall mark.
4. **Stall detection for driven TUIs and herdr panes** (§7); the headless claude-code adapter keeps
   its own watchdog (`watchdog.ts`), which sees the stream directly.
5. **One writer (OV-7).** The executor refuses a driven `open{resume:X}` (and `startTurn` that would
   rebuild on `X`) while a live terminal process holds `X` (Claude registry `sessionId`; Codex argv
   `resume X`, or a rollout of `X` appended to by a listed process):
   `held_by_terminal` "claude is open on this conversation in tmux %3". Today nothing stops a host
   from resuming a conversation a person has open, which two writers corrupt.
6. **Takeover ("continue here")**, owner only, explicit: `aio observe takeover <session>` asks the
   terminal agent to stop (SIGINT; SIGTERM after 2 s; give up after 6 s and say so), waits for the
   process to exit, then opens a driven session with `resume` on the same native id in the same host
   session (a `session.bound`, a `continuity` notice from the host). Never automatic.
7. **Ambiguous turns with evidence.** After a host or executor crash mid-turn, a driven Claude or
   Codex turn ends `ambiguous` (phase 2 §8). The parser reads the transcript tail and adds what it
   shows ("the transcript shows the turn finished: <first line of the answer>"); the status stays
   `ambiguous` and nothing reruns.
8. **`resume_missing` up front.** Before a driven `open{resume}`, check the transcript exists on this
   machine (§3.1 paths) and answer `resume_missing` without starting the harness.

---

## 11. Increments

Each is shippable alone; tests per §12 run in hosted CI.

**1a. Claude Code, read only, on the executor alone. No wire, protocol or host change.**
Exact scope:
- `observe/discover.ts`: own-uid `ps` with `LC_ALL=C TZ=UTC`, start times as epoch seconds; Claude
  registry with the live-pid-and-start check; ancestor walk for `where.mux`/`where.terminal` and the
  agents-io-ancestor exclusion; cwd from the registry. No panes, no Codex, no `lsof`.
- `observe/bind.ts`: §3.3 rules 1-5 (explicit ids reserved by id, unique candidate with the process
  window, precedence), claims, `excluded` (own driven bindings, agents-io descendants, non-`cli`
  entrypoints).
- `observe/tail.ts`: offsets, partial lines, `api-request` prefix skip, rewrite detection with
  resume after the last seen `uuid`.
- `observe/parse-claude.ts`: the §4.3 allow-list, `message.id` buffering, uuid-based ids (§4.7),
  `permission.mode` with parser-held `previous`/`model`.
- `aio-exec observe [--follow <ref>] [--json]`: the list of §8.1 and the parsed events of one
  session, read from the machine directly.
- Tests: hand-written fixtures for parser, tail and bind (§12 rows "Claude parser", "Tail" minus
  journal cases, "Binding" Claude cases), `#OV-1` fs-spy test, `#OV-2`.
- `docs/INVARIANTS.md` OV-1, OV-2 (the others with the increments that make them true).
- Done when: on a machine where someone started `claude` by hand, `aio-exec observe` lists it bound
  (or unbound with a reason), and `--follow` prints its turns, tools, answers and (in fixtures) plan
  exactly once each, including across a rewritten transcript.

**As built (1a)**, where it differs from the text above:
- The command lives in `observe/cli.ts` (so `main.ts` gains one branch). Linux uses `ps` too; `/proc`
  comes later. The list has no `#` column: with no `rev` on the machine itself, `--follow` takes a
  ref, a conversation id, or a prefix of either (4 and 6 characters), never a position.
- The 1a command reads no executor journal, so it passes no `excluded`; agents-io descendants and
  non-`cli` entrypoints are excluded as designed. `continued-in` is not handled yet.
- Turn ids: `o:<turnPromptId>`, else `o:<promptId>`, else `o:<fileKey>:<uuid>`, from the opening line
  alone (current transcripts repeat `promptId` across turns where `turnPromptId` tells them apart).
- Registry: with several config dirs, the file whose `procStart` matches wins over a stale one in an
  earlier dir; a live file without a usable `sessionId` is final (unbound, never guessed); two live
  holders of one id: the one started first has it. Processes outside `cwdRoots` are not listed but
  keep their ids reserved, and the list says how many were left out.
- Tail: a rewrite is also a file whose byte before the offset is no longer `\n`. After a rewrite the
  search for the last key goes on while the new file grows (a rewrite seen half done); `lost` only
  once it stops growing, and then the last turn is read again by a fresh parser, whose ids are the
  same, so `--follow` prints nothing twice. The idle signal ends a turn only in transcripts without
  `turn_duration`. Server tool results (web search) complete from the same assistant message.
- `--follow --json` prints one `HarnessEvent` per line; when the agent exits, the last line is a
  `notice` "the terminal agent exited" (there is no `closed` body in the protocol yet; 1b adds it).

**1b. Adoption over the link.** `mode` on instances and the `observe-claude` instance; caps all
false; `hello.observed` and the `observed` frame (no title, 64 cap with bound first); `open` with
`resume` and a placeholder `run`; the cursor on each `ev` record, per-native cursors, reopen at start
and on `resume keep`; `onClosed` with a reason; drain on exit and `process_exited`; host: the
`executors` feature keeps the lists, registers the synthetic instance and agent `observe`,
`lanes.open` with `opts.resume`, host-written `continuity`, the filter's `o:` rule, admission
refusal (`read_only:`, `terminal_owner_only`), `aio observe`, `follow`, `adopt`, `forget` with
`rev`-checked numbers; `SessionInfo.observed`; the e2e test. Done when a `claude` started by hand
on a joined executor's machine (one `aio-exec join <invite>`, documented in this increment's docs
and printed by `aio observe` when no executor is connected) shows its turns, tools and answers in
`aio attach` on the host, a typed input there is refused with the read-only reason, and an
executor SIGKILL mid-turn leaves no duplicate rows.

**1c. herdr, read directly (early, before limited input).** Built on 1a on the executor; its
fields cross the link once 1b is in. `observe/herdr.ts` (the machine's `herdr` binary, `observe.herdr`,
`observe.herdrPath`, CLI only): `session list` and one `agent list` per running server, `pane
process-info` (and `pane list` for agents herdr has not detected) matched by `shell_pid` on the
ancestor chain (§3.2 step 2a); `agent_session` as an explicit id (§3.3 rules 1 and 5); herdr
`agent_status` as the state of listed and adopted sessions, `blocked` → `requires_action` in the
`observed` list and, on an adopted session, the choiceless request of §6 (no card yet); polling
every 4 s, no event subscription (§2.2); `where:{mux:"herdr", server, pane}`; owner keys on
`terminal_id` and the pane-move row of §3.4; `session.bound.observe.pane` and
`SessionInfo.observed.pane` (§2.5); "herdr did not answer" downgrade. No keys, no screen parsing.
OV-9 and OV-10 written. Tests: the §12 "herdr" row. Done when, with herdr and agents-io alone on a
machine (no display, no node, no hub), `aio-exec observe` lists a `claude` started in a herdr pane
(in the default or a named herdr session) with its server and pane id, bound, and shows it
`requires_action` within one scan when it stops on a permission prompt; with 1b, its adopted
session gets the choiceless request, which a wait reports as `needs_you` (waited-on §3.1).

**As built (1b)**, where it differs from the text above (superseded on 2026-12-11: an adopted
terminal is now a placed session of a configured agent on `@<machine>/<observe-instance>`, see §2.3;
bindings pinned as `(session, "observe")` move there at the feature's start, their esid and native id
kept):
- Host: one adapter for the agent `observe` on every machine (not one synthetic instance per
  `(machine, observe-x)` pair): it is a `remote` adapter whose launch comes per session from the
  adoption's row (`module_executors_observe`, which also keeps `harness` and `ended_at` /
  `forgotten_at`); the binding is pinned as `(session, "observe")`. The kernel gained the generic seam
  `KernelContext.agents.provide(name, adapter)` (a module's agent, outside the config, never pinned,
  its sessions also found by the key prefix `<name>:`) beside `lanes.open`'s `opts.resume`; the lane
  takes `observable` for such sessions so admission reads `session.bound.observe` from the log only
  there. Adoption opens the lane eagerly (`opts.eager`), and the feature reopens the adopted lanes at
  its start, since a read-only session gets no turn that would open it.
- The machines' last lists are kept in `module_executors_observed`. `aio observe` keeps the list it
  showed per terminal (a file in the temp dir keyed by the shell's pid) and resolves `#n` to that
  entry's `ref`; the host refuses a `ref` no longer listed ("list changed"). `rev` is per executor
  process and only shown in the frames. No `--all`, no `--history N` yet.
- `follow` adopts, then runs `aio attach --session <key>` as a child in the same terminal.
- `forget` writes `session_ended` through the binding's stream (an own event of the proxy) when the
  lane is open, then closes the lane; the executor journals `{k:"end"}` for an observe binding the
  host closed, so it is not reopened at start (a new `open` clears it). `adopt` of a forgotten or
  ended session starts a new life of the same session (the executor continues from its per-native
  cursor). The automatic re-binding of a `claude --resume X` elsewhere (§3.4) is not built.
- Executor: the observe instances are added by `observe/instances.ts` (`addObserveInstances`), with
  the one `Observer` (`observe/observer.ts`) shared by every host; `observe` config keys built:
  `enabled`, `harnesses`, `claudeConfigDirs`, `herdr`, `herdrPath` (`input`, `stallMinutes` come with
  their increments). On by default when `claude` is on PATH or a Claude config dir exists.
- The cursor (§4.6): the restart point moves to a line read between turns and to the line that opens
  a turn; events no line gave (the idle signal, the exit, `/clear`, herdr's state) carry the current
  cursor within a turn and "after everything read" between turns, so a reopen never counts them
  against a turn's lines. A reopen primes a fresh parser with the cross-turn state (mode, model,
  `turn_duration`) from up to 1 MiB of lines before the restart point, then drops every event at or
  below the cursor. The executor journals the last cursor per binding and per `<instance>:<nativeId>`.
- The cursor also names the terminal agent's process (`owner`, `pid:<pid>:<start>`) and the
  choiceless request open then (1c). A reopen whose terminal agent is not listed and bound right now
  (the first scan failed, the registry file is being rewritten, a `/clear` while the executor was
  down that only the binder's sticky rule could follow) waits while that process lives (signal 0),
  looking again at each scan, and follows it to another conversation as a `/clear`; only a process
  that is gone ends the session. A failed scan is never taken for an empty list.
- A transcript rewritten under an adopted session (`lost`) is read again from its last turn's start;
  what was sent of that turn is not sent again (the CLI's `onceKey`, now in `parse-claude.ts`), until
  the first event not sent before.
- Adopting a terminal agent the host already follows under an earlier id (it `/clear`ed; the row's
  `native_ids` holds both) opens that session again, never a second one; `adopt` adds the id to the
  row's `native_ids`.
- On an observe binding a `turn.adopted` the host did not dispatch is fenced (`not_observed`) like a
  `turn.started` that breaks the `o:` rule: the observe instance never adopts turns.
- A lane change after all (against "No lane change for blocked" above): under the default policy a
  choiceless request on an observed turn was auto-denied at once ("No reachable person": an `o:`
  turn has no reply route, owner or inputs), so it never showed as waiting. On a session whose
  `session.bound.observe` says `answers: "none"`, the lane now holds every request without the
  policy: resolver `human` with no principals and no routes (shown as needing a person; nobody here
  can resolve it), no deadline, until the harness's `request.resolved` or its turn's end.
- Test-only executor hooks: `AIO_EXEC_OBSERVE_PS` (a file of `ps` output) and
  `AIO_EXEC_OBSERVE_SCAN_MS` (a shorter scan), read by `aio-exec run`/`join`.
- Not built in 1b: the host's automatic adoption (`observe.adopt: "all"`), the `exclude` frame (the
  executor excludes only its own driven bindings), `SessionInfo.observed` rendering in `aio sessions`.
  The `session_ended` notice code is added to the protocol here (waited-on §11.1 names it too).

**As built (1c)**, where it differs from the text above:
- Owner keys stay `pid:<pid>:<start>` for herdr panes too (the documented fallback while the
  `terminal_id` check is open): the same process under a new pane id is the same owner, and its
  adopted session re-emits `session.bound` with the new `observe.pane`.
- `agent_session` kind `path` is taken only for a `.jsonl` under a configured Claude dir's `projects`.
- herdr is asked only when a listed process has a `herdr` ancestor; a process herdr shows in no pane
  gets the note "herdr does not show its pane" (herdr answered) or "herdr did not answer".
- The choiceless request id is `b:<fileKey>:<turn id or idle:<offset>>:s<state_change_seq>`: the same
  blocked period keeps its id across an executor restart (a herdr without `state_change_seq`: this
  process's count `<k>`, which a restart may reuse). The open request rides in the cursor: reopened
  while still blocked, no second request; reopened after herdr left `blocked`, it is resolved then.
- herdr is run asynchronously (`execFile`, so a slow herdr never holds the executor's event loop,
  its links, acks and pings), each call bounded (1 s) and a whole scan bounded (2 s: calls past it are
  not made, as if herdr did not answer); one discovery scan runs at a time (`ps` stays synchronous,
  bounded at 5 s). A `process-info` that did not answer is not cached.

2. **Zero-step local observing and lark-bot.** The local child executor and the not-installed hint
   (§8.4); `/terminals`, Follow (person wait + mirror), Stop following; the `exclude` frame;
   `aio sessions` marks; `aio observe enable|disable`; OV-7's refusal (cheap, protects driven
   sessions).
3. **Codex, read only.** Argv and unique-candidate binding, held-lock and app-server status,
   `originator` exclusion, the rollout parser (§4.4, one source per kind), `planSteps` exported.
4. **Limited input.** `pane.ts` (herdr over `observe/herdr.ts` first, then tmux with the socket
   rule); the herdr socket client with the `pane.agent_status_changed` / `pane.moved` wake-up
   (§2.2); `input.ts` (guard, paste, exact
   box check, Enter, receipt incl. slash commands, step records), Codex `turn/start` on the shared
   app-server; `session.bound.observe` upgrades; `agent_blocked` retry on idle; `/to`;
   `delivery_unconfirmed`.
   **As built (4, herdr and Claude Code only, 2026-12-05)**, where it differs from the text above
   (docs/HOSTS.md §4.21 "第 2 步", §4.14; INVARIANTS OV-4, OV-3, OV-10, PL-9):
   - Scope: herdr panes and Claude Code, for adopted terminal agents and for pane-hosted sessions
     (session-placement §5.6 step 2, the same code). Not built: tmux, Codex `turn/start`, the herdr
     socket client and its wake-up (polling as before), `/to`, interrupt and cards (increment 5).
   - Files: `observe/input.ts` (`PaneInput`: the procedure, the receipt mapping, the readiness
     watch, the restart rules), `observe/screen.ts` (only the input box, a dialog, the working cue;
     increment 5 extends it), `observe/pane.ts` (`herdrPane`, over `pane/herdr.ts`'s `PaneHerdr`, the
     executor's one herdr client with its own timeouts, outside the scan's budget; it is made where
     panes are off too). herdr calls: `pane read <pane> --source visible --lines 40` (plain text, or
     the API envelope `{type:"pane_read", read:{text}}`), `pane send-text <pane> <ESC[200~text ESC[201~>`,
     `pane send-keys <pane> enter` (the only key `allowed` lets through) **(check the CLI's read output
     and the key name on the installed herdr)**.
   - Config: `observe.input: "pane" | "none"` (default `pane`). The declaration says `input: "pane"`
     with the note "messages are typed into herdr default w1:p1 as you" when herdr answered for the
     process's pane; the observed list's `input` says `pane` then too.
   - Steps in the journal: one record kind `input` (`intent` with the fingerprint, the transcript
     offset, the input ids, the native id and the slash command's name; `pasted`; `entered` with its
     count), keyed by the host turn (the runtime's own `intent` record of the `startTurn` is
     unchanged). The receipt's result (`res`: `accepted` with the native turn, `blocked`,
     `unconfirmed`, `failed`, `done`) rides on the event of the line it came with (`native.input`,
     like `native.obs`) and is journaled right after that event, so a reopen that reads the line again
     makes the same events and the cursor skips them (OV-6).
   - `startTurn` answers once pasted (steps 1-4); steps 5-7 go on in the session. A refusal at step
     2 is the `startTurn` error `agent_blocked` (retryable); a box that differs after the paste ends
     the turn `failed` with `error.code: "agent_blocked"`, `retryable: false` (our text is in the
     box: retrying could send it twice). herdr's state is asked fresh (`agent list`); a pane herdr
     detected no agent in is judged by its screen alone.
   - The retry on idle: after a refusal the session reads the screen every second (at most 10
     minutes) and says `session.state idle` once a paste would be taken, at most three times 3 s
     apart until the next input (so an idle that crosses the refusal on the link is not lost). The lane ends a turn refused
     `agent_blocked` (retryable) `not_started` and holds the queue until a harness `session.state
     idle` (not written) or a turn the agent runs by itself ends; with neither it tries again after
     `blockedRetryMs` (10 min). The input stays queued however often it is refused, until delivered
     or withdrawn (HOSTS §4.50, INVARIANTS IN-10); only a refusal after the paste (not retryable)
     ends in `input.rejected{reason: "agent_blocked: <message>"}` on the input's route.
   - Receipts: a typed prompt maps its native turn (`turn.started` gets the host id, `initiator:
     "host"`, `nativeTurnId`), followed by `input.consumed`; a slash command's `<command-name>` line
     is consumed at once, and the turn it opens is the host's, or its `<local-command-stdout>` (as the
     answer), its compaction, or 1.5 s of idle ends the host turn; a prompt taken into a turn already
     running (`queued_command`) ends the host turn `completed` with the notice. The late-arrival
     notice of §5.4 is not built (a late line is a foreign `o:` turn).
   - Restart (§5.4): `settleOrphans` leaves the open turns with a journaled delivery (no result, or
     `accepted`) of an observe binding that is reopened to the reopen; the reopened session looks for
     their receipts (8 s after the replay), never pastes or presses Enter; a reopen that fails ends
     them `ambiguous delivery_unconfirmed`. A pane-hosted binding is not reopened (session-placement
     step 1c): its open turn ends `executor_restarted` as before, and nothing is typed.
   - Inputs: text and quotes only (an image or file is `input_unavailable`); context records the
     lane hands the turn are typed with it. Text starting with `!` (Claude Code's bash mode: the
     rest runs as a shell command without its permission prompt) or `#` (its memory mode) is
     `input_unavailable`, nothing typed.
   - After review (same day): the pane must still hold the bound agent right before the paste and
     before each Enter (`InputPane.holds`: the process is alive, and the terminal id herdr gave the
     pane is still under that pane id via `pane list`; without a terminal id only the process),
     since the pane id the session knows is up to one scan old. Steps 1-2's reads take at most
     `startBudgetMs` (6 s, under the host's 10 s `startTurn` deadline; past it `agent_blocked`) and a
     session closed meanwhile (the deadline, a stop, a detach) types nothing, so no paste lands after
     the host was told the turn ended. Enter is never pressed on a paste herdr did not confirm. A
     reopened observe session ends its journaled deliveries even where it can no longer type
     (`observe.input: "none"`, herdr off: the receipt is still looked for in the transcript), and a
     delivery of another conversation (a `/clear` followed before the crash) ends at once
     `delivery_unconfirmed`, so no binding stays `busy`. A delivery journaled only as `intent` may
     have been pasted (a crash before the `pasted` record): its messages say "may be in its input
     box", never "nothing was typed". The footer below the box may be up to 14 lines (the `/` and `@`
     lists Claude Code draws there); with such a list open, Enter selects rather than submits, so
     the turn ends `delivery_unconfirmed` (never typed again) **(check on the installed version)**.
     The readiness watch reads off the session's loop, one read at a time, every second for 10 s,
     then every 5 s. Kept as designed: the lane holds the whole queue while one input waits (the pane
     takes one input at a time, and order is kept); whitespace never decides the exact-box check (the
     box wraps); a person who typed exactly `Try "…"` (indistinguishable from the dim suggestion in
     plain text) can get our paste after it, never sent.
   - Rollback: revert the change. An older executor skips the `input` records it does not know,
     settles every open turn `executor_restarted` and types nothing; its sessions declare
     `input: "none"` again, so the host refuses typed input with `read_only:` as before.

   **Checked on a real machine (2026-12-05, herdr 0.9.3, Claude Code 2.1.322).** The screen reader reads the real
   screens right (an idle box empty, and one holding a person's unsent words as "someone is typing"); a message from a
   display was typed into a tab agents-io had opened, its receipt matched and the answer came back. herdr reports
   `agent_status: "unknown"` for a moment around a turn's end: that is no hint, so the screen alone decides then
   (before, it was refused `agent_blocked` and typed on the retry at the next idle, which a display saw as a failed
   turn first). After a turn Claude Code 2.1 draws a suggested next prompt dim in the empty box
   (`❯ ESC[2mcat when.txt ESC[0m`), which plain text cannot tell from a person's typing: input read it as "someone is
   typing" and held every next message. The pane is read with `--ansi` now, and text drawn dim in the box is a
   suggestion (an empty box); plain text there is still typing. The real Bash menu of Claude Code 2.1.322 (`Bash command`, a tip line,
   the command between dashed rules, `Do you want to proceed?`, `1. Yes`, `2. Yes, and always allow access to <dir>
   from this project`, `3. Yes, and switch to auto mode · …`, `4. No`, `Esc to cancel · Tab to amend`) is a permission
   card: Yes once and No pressable, the project rule (kept beyond the session) and auto mode (a mode change) left to
   the terminal. The menu reader strips escape sequences too, since the pane is read with `--ansi`; the captured
   screens (scrubbed) are test fixtures.

5. **Menus as cards and interrupt.** `observe/screen.ts`, the `respond` command on the wire and in
   `HostRuntime`/`RemoteSession`, stepwise keys, card reload by fingerprint, Esc interrupt, the
   lark-bot Interrupt button; then §10 items 1-3 reuse the screen code (moved to its own package
   then).
   **As built (5, herdr and Claude Code only, 2026-12-05)**, where it differs from §6, §5.7 and the
   text above (docs/HOSTS.md §4.21 "第 3 步", §4.14; INVARIANTS OV-5, OV-10, PL-9; session-placement
   §5.6 step 3, the same code):
   - Scope: the sessions that take typed input (increment 4): an adopted terminal agent in a herdr
     pane and a pane-hosted session, on a host whose `welcome.features` lists `respond`
     (`EXEC_HOST_FEATURES`; an older host's lane would decide a card by its policy, so there they
     stay choiceless and no key is pressed). They declare `answers: "screen"` and `interrupt: "keys"`; the
     observe instance's caps say `interrupt`, `approvals` and `questions` (the declaration says what
     one session takes; a read-only one declares `none` and the lane still answers its stop
     `unsupported`). Not built: the lark-bot Interrupt button, §10's reuse for driven sessions, tmux,
     Codex.
   - Files: `observe/screen.ts` `readClaudeMenu` (the menu: header, what it asks about, the question,
     2-9 options numbered from 1 with descriptions, the cursor, a permission menu's roles, the
     fingerprint: a hash of all it shows but the cursor), `observe/cards.ts` `PaneCards` (cards,
     answers, stop), `observe/pane.ts` `key`; `pane/herdr.ts` `PANE_KEYS` now `enter`, `escape`,
     `up`, `down`, one key per call.
   - Recognised (§6 step 2, tightened to the safe side): exactly one `❯` cursor, consecutive numbers
     from 1, nothing below the options but their descriptions and at most 4 lines with no input box,
     rule, footer or working cue (so a menu drawn between two rules is not recognised yet **(check
     on the installed version)**), no checkbox options (a multi-select stays choiceless). The card
     opens only while herdr says `blocked` (a pane herdr detected no agent in keeps the choiceless
     request) and after two reads at least 300 ms apart, in the same turn and with the same count of
     tool results read from the transcript. While a card can open, the choiceless request waits
     `graceMs` (about 1.6 s) into a blocked period, so a menu does not first flash a choiceless
     request; when a card closes and herdr still says blocked with no card, the choiceless request
     opens again under a new id (`<id>:<n>`), so a waiting terminal is never left with nothing open.
   - The card (§6 said `kind` is always `question`; the owner's rule maps the menu's own options): a
     permission menu (exactly one plain Yes, at most one "don't ask again" / "allow all … during this
     session", exactly one No) is `tool_approval` (`file_change`, `risk.writes`, for an edit or a
     write) whose `allowedDecisions` are the decisions it offers (`allow_once`, `allow_session` with
     `allowAlways`, `deny`); any other numbered menu (AskUserQuestion, the plan approval) is a
     `question` with `allowedDecisions: ["answer", "deny"]` (`["deny"]` when no option can be pressed).
     Both carry `questions[0]` (`id: "menu"`, the question, its header, the labels and descriptions of
     the options a card can press) and `inputPreview` (the header, what it asks about, and under "Only
     in its terminal:" the options left there, each with why). Left to the terminal (`MenuOption.held`,
     never pressed, refused `decision_unavailable`): a "don't ask again" Claude Code keeps beyond its
     session (a Bash command's, a domain's, an MCP server's rule in its settings), a free-text option
     (`Type something.`: it opens Claude Code's own field), an option that changes the permission mode
     (a plan's "auto-accept edits", "bypass permissions"). `allow_session` is offered only for the
     edit menu's "allow all edits during this session", which accepts every edit for the rest of
     Claude Code's session (the option's `description` says so). The id is `m:<fileKey>:<fp8>:<6 random hex>` (`m:<uuid>:…` in a pane
     session): unique per card rather than deterministic, so an answer's cid `r:<requestId>` is never
     reused; the open card rides in the cursor (`card`), so a reopen that finds the same menu keeps
     it (no second card) when it shows in the same turn and no key of its answer was journaled, and
     one that does not resolves it. Two menus with the same text are the same menu on screen: a card
     closes (and the menu still there gets a fresh one) when its turn ends or a tool result is read
     after it opened (a menu answered in the terminal and an identical one shown after it); two
     identical menus in one turn with no tool result between them are still one card (a known limit).
   - Keys (§6 "Answer"): arrows to the chosen option, a read that finds the cursor there, then Enter;
     `deny` is Escape; no digit is ever sent (Claude Code's menus choose on a digit, with no read
     before the confirming key). Every key: the pane still holding the bound agent (`holds`, asked
     first so the read is the last look), a fresh read whose fingerprint matches, the card's turn still
     open and no tool result read since, the key journaled (`key`, fsync) under the command's cid, then
     the key. A mismatch stops with `stale_request`, a decision the menu does not offer or leaves to the
     terminal with `decision_unavailable`; either way a notice, the card resolved and a fresh card for
     the menu still there (the lane has already resolved the request: no card stays open on the
     executor for it). A request that is no card (the choiceless one) is refused `decision_unavailable`. A command with a journaled key is never run again (a resend after a
     restart: its stored result, or `unknown`, nothing pressed). After an answer the same menu is
     not carded again for 2 s (`quietMs`).
   - Stop (§5.7): `interrupt` reaches the session also for a turn the host did not dispatch (an `o:`
     turn); the session presses Escape only for the turn its transcript has open, after a read that
     shows the working cue or the open card's menu (never a dialog it cannot tell or a menu no card
     shows: a person's own picker), journaled under `i:<turnId>`; when it presses nothing a notice says
     so (the command still answers `interrupting`; one stop per turn, its cid). A card that Escape answered
     closes at the next read (`request.resolved` by the harness, not `deny`).
   - Host: `RemoteSession.respond` sends the command only to an executor that lists `respond` and
     never waits for it (a refusal is said in the session by the executor). The executor applies it
     to a pane's cards only: a driven harness's own request is refused `decision_unavailable`
     (host-executor §4.9's respond, with its transaction and re-send, is a later step). The lane answers a
     screen card as any request (decision 68, 2026-12-11; before, it never answered one automatically):
     the policy's resolver as it is (`auto`, `model`, `host`, an appointed `agent`, a person; a `human` that
     names nobody becomes the turn's owner and any owner through `Policy.control`), `default_answer` and
     `expire` armed, and whoever settles it, the decision is pressed (an expiry parks the turn through the
     pane's Esc, as a headless turn is interrupted); a cancelled card presses nothing (the executor is not told: its
     card stays until the menu changes or the turn ends). A request with empty `allowedDecisions` (the
     choiceless one) is nobody's to answer, as with `answers: "none"`. The host's own "always"
     (`allowSessionAs`) does not answer later cards: each waits for a person.
   - Rollback: revert the change, the executor first. An older executor declares `answers` and
     `interrupt` `none`, lists no `respond` (the host refuses answers as "not carried yet"), presses
     no key, and skips the journal's `key` records; a new executor under an older host sees no
     `respond` in its `welcome` and declares none either.
6. **Stall detection** (§7) for observed and driven pane sessions; takeover (§10.6); ambiguous
   evidence (§10.7).
7. **More multiplexers and harnesses**: zellij and wezterm panes where addressable; further
   harnesses by adding a discover source and a parser.

---

## 12. Tests

Fixtures are hand-written, real-shaped and minimal: no recorded transcript, screen or registry
file is committed (they carry private paths and content). Each fixture is checked once by hand
against the shapes the installed versions write (the **(check)** marks), and its header line says
which harness version it models.

| Area | File | Cases |
|---|---|---|
| Claude parser | `packages/executor/test/observe/parse-claude.local.test.ts`, fixtures `fixtures/observe/claude/*.jsonl` | typed turn with tools and `turn_duration`; one `message.id` over several lines gives one reasoning and one text item; interim vs final text; `TodoWrite` plan; `AskUserQuestion` result; sidechain and meta skipped; unknown line types ignored; `<pasted_content>` unwrapped; a queued prompt gives exactly one `user_message`, a removed one none; task-notification and peer turns (`initiator:"harness"`); `tool_result` lines never complete a turn; "Request interrupted by user"; API error line; compaction; `permission.mode` fields; no `turn_duration` (older format) with live idle signal; noise lines |
| Codex parser | `parse-codex.local.test.ts`, `fixtures/observe/codex/*.jsonl` | `task_started`/`item_completed`/`task_complete`; one command gives exactly one item (call + output + `CommandExecution`); one answer gives exactly one text; `turn_trigger` → initiator; `task_complete.error` → failed; function and custom tool calls with outputs; failed exit code; `turn_aborted`; `update_plan`; compaction; token counts |
| Tail and replay | `tail.local.test.ts` | a line split across two reads; a file truncated and rewritten (inode change) resumes after the last seen key with no repeat; restart from the last `ev` cursor emits each event once (incl. an open `message.id` buffer); re-follow with a new `bid` continues from the per-native cursor; opening a long file imports only the last turn and the latest plan |
| Binding | `bind.local.test.ts` (table-driven, fake `ps`/registry/fs) | registry id wins over a newer file in the same dir and over argv; a stale registry file (dead pid, or mismatched start) is not explicit; `procStart` in UTC matches `lstart` under a non-UTC `TZ`; explicit id with a missing file stays unbound and its id is never a candidate for another process; two processes in one cwd: both unbound; one process, one candidate: bound; Codex header-only rollouts not claimed; Codex resume without id: unbound with a note; side chains excluded; agents-io descendants never listed, even with `--resume` in argv; pane reuse retires claims; pid reuse; `/clear` re-binds in place; a second process on an adopted id is not auto-adopted; excluded ids not listed |
| Screen | `packages/executor/test/observe/screen.test.ts` (as built: screens written in `test/observe/menus.ts`), `cards.local.test.ts`, `observe-cards.local.test.ts` | a Claude edit-approval menu; folder trust; a Codex numbered menu with a cursor (keys are arrows + Enter); a Markdown numbered list in an answer is not a menu; idle prompt below a list is not a menu; CJK labels wrap; spinner/timer lines and digits do not change the progress hash |
| herdr | `packages/executor/test/observe/herdr.local.test.ts` with a fake `herdr` binary (`observe.herdrPath` pointing at a script that prints fixed JSON envelopes) | `session list` + `agent list` per server + `pane process-info` bind a pane to the `ps` process by `shell_pid` on its ancestor chain, also while another program holds the pane's foreground; two servers with the same pane id `w1:p1` stay apart; an agent herdr has not detected is still given its pane through `pane list`; a `pane move` (new pane id, same `terminal_id`) re-emits `session.bound` and is not a restart; `agent_session` kind `id` is explicit, below a live registry file; `agent_status` mapping incl. `idle`/`done` → `idle` and `blocked` → `requires_action` with one choiceless request and no card, resolved when `blocked` ends; a timeout's deny on it sends no key; `title`/`terminal_title` never in `observed`; `where` and `session.bound.observe.pane` carry the herdr server and pane id; no `--machine`/`--remote` in any argv; herdr missing or failing → no error, `input:"none"`, the note; the executor runs no program but `herdr`, `ps`, `lsof`, `tmux` (`#OV-9`, a spawn spy); no raw screen text in any frame (`#OV-10`) |
| Input | `input.local.test.ts` with a fake pane | refused over a dialog, over typed text, on unknown screens; in a herdr pane accepted on `idle` and `done`, refused on `working`, `blocked`, `unknown`; exact bytes of the bracketed paste with `ESC[201~` removed (herdr: wrapped by the executor, since `send-text` is literal); delays by size; intent and `pasted` fsync before the bytes; no Enter when the box holds more than our text; collapsed paste placeholder accepted; receipt matches and maps the native turn to the host turn with `nativeTurnId`; slash input receipt; no receipt → one Enter only while exactly our text remains → `ambiguous delivery_unconfirmed`; restart with `pasted` and no `entered`: no Enter, the stated reason; restart with an intent: receipt found → accepted, not found → unknown, nothing pasted; card answer stops when the fingerprint changes between arrows and Enter |
| Host | `harness/remote/test/observe.local.test.ts` | filter fences non-`o:` turns on observe bindings and passes `o:` with `foreign` and `harness`; a replayed `o:` turn matching a host turn's `nativeTurnId` is fenced; `lanes.open` with `resume` is idempotent; the host writes `continuity` on a new native id; admission rejects on `input:"none"` and for non-owners, with the reason on the reply route; resume of a known native id re-binds the same session only when it has no live binding; list numbers refused after a `rev` change |
| End to end | `packages/executor/test/observe.e2e.test.ts` (two processes, as `two-process.e2e.test.ts`) | a fake terminal agent: a live child process (so `kill(pid,0)` succeeds) that writes a registry file (`procStart` in UTC, §3.1) into a temp dir named by `observe.claudeConfigDirs` and appends fixture lines on a timer; discovered through an injected process list (`AIO_EXEC_OBSERVE_PS`, a test-only env var naming a file of fake `ps` output whose start time matches the registry by the §3.1 rule); `aio observe follow` shows its turns in order; executor SIGKILL mid-turn and restart: the binding reopens by itself, no duplicate rows, gapless `x`; the agent exits: remaining lines are drained, then the open turn ends ambiguous and the session stays |

Tags `#OV-1`..`#OV-10` on the tests that prove each invariant (OV-1: a fixture dir with a key file
and a credentials file asserts they are never opened, through an fs spy).

---

## 13. Decisions (taken under the ease-of-use direction; each is a config switch)

1. **Superseded by decision 68 (2026-12-11): every bound terminal is followed as soon as it is
   listed** (§15.3); `follow`/Follow attaches, and re-opens a forgotten one. Originally decided:
   adoption is one tap, not automatic. Discovery lists terminal agents; content flows
   only after `follow`/Follow. Recommended: transcripts of hand-started sessions are copied into the
   host's log only when the owner asks, and no card arrives every time someone types `claude`.
   Alternative: host config `observe.adopt:"all"`, per machine, for owners who want every terminal
   agent in the host automatically (offered either way; the host decides, the executor only lists).
2. **Decided: `aio serve` observes its own machine by default** (§8.4: a local observe-only executor child).
   Recommended: it is what makes "I run claude in tmux, I see it in lark" work with zero steps.
   Alternative: off until `aio observe enable`.

---

## 14. Review record (2026-12-04)

Applied from the standalone/guard/correctness review: takeover exclusion by agents-io ancestry
(§3.5); `o:` rule admits `harness` (§2.3); host writes `continuity`, executor notices use `other`
(§2.5); stall via `session.state` plus a notice (§7); full error/code/config inventory (§2.5,
§2.3); `permission.mode` fields (§4.3); Codex lock is not a per-process id (§3.1); stale registry
and time-zone rule (§3.1, §3.2); ids reserved by id and the process window (§3.3); precedence
(§3.3 rule 5); one binding per host session (§3.4); `rev`-checked numbers, `/to` by session (§8);
no title before adoption (§2.5); offset-free ids and per-file keys (§4.7); per-native cursor
(§4.6); one item per queued prompt (§4.3); one Codex source per kind (§4.4); `message.id` buffering
and "typed user line" (§4.3, §4.5); drain on exit (§3.4); `nativeTurnId` fencing (§4.6); exact-box
Enter, step records, slash receipts, stepwise card keys, card reload by fingerprint, retry on idle
(§5.3-§6); local child hint and join step (§8.4, §11); lark Interrupt button, CLI-only forget and
takeover (§8.2); tmux socket from the server's argv (§3.2); `observe.adopt` held by the host (§13).
Applied from the implementability review: cursor on each `ev` record instead of an `obs` batch
(§4.6, replaces the review's `pendingBlocks` checkpoint: re-parsing from the turn start rebuilds
the buffers); reopen at start (§4.6); Codex lock, `resume` without id, `ordinal` (§3.1, §4.7);
UTC `procStart` (§3.1); `respond` as a wire addition (§2.5); Codex field shapes, sources,
initiator, errors (§4.4); Claude allow-list, peer, API errors, `continued-in`, `session-owner`
(§4.3, OV-1); `lanes.open` instead of a new `sessions.ensure` seam (§2.3); placeholder `run`,
instance `mode`, reserved names, `onClosed` reason, `retryable`, all-false caps (§2.2, §2.5); screen
code stays in the executor (§2.2); `read_only:`/`terminal_owner_only` and `observe`-mode inputs
(§5.5); own-uid scan (§3.2); herdr paste and screen marked **(check)** (§5.2); increment 1 split
(§11); the e2e seam (§12); `main.ts:23`.
Rejected: none outright. Two choices among offered fixes: new notice codes and a
`session.state.reason` field were not added (`other` carries the text, no protocol change); the
local child stays in increment 2 rather than 1, with the one-time join documented in 1b, because
1a already needs no setup at all.

Applied from the owner's boundary ruling (2026-12-04): the Boundary paragraph; herdr read directly
by the executor as a first-class source (§1 herdr rows and snapshot facts, §2.2 `observe/herdr.ts`
and config, §3.1 rows, §3.2 step 2a, §3.3 rules 1, 4, 5); herdr input over its own `pane read` /
`send-text` / `send-keys`, `agent prompt` dropped for observed sessions, bracketed paste still
**(check)** (§5.2, §5.3); herdr `blocked` as `requires_action` (§6), herdr seqs in the progress
mark (§7); §9 rewritten (what agents-io does not do, the pane-id join, the no-executor fallback
outside the core); `pane` added to `session.bound.observe` and `SessionInfo.observed` (§2.5);
increment 1c; OV-9, OV-10; R19; decision 8. The earlier "herdr paste and screen marked (check)"
item is superseded by §5.2.

Applied from the review of that revision (2026-12-04): a blocked agent with no card is a
choiceless `request.opened` from the executor instead of a harness `session.state
requires_action`, which the lane drops (`lane.ts:1792-1797`), so `needs_you` follows the existing
attention and waits rules and no lane change is needed (§6, §2.5 seams); herdr input accepts `done`
like `idle` (§5.2); no event subscription in 1c, since herdr's CLI has none: polling, with the
socket client moved to increment 4 (§2.2, §3.2, §11); every running herdr server enumerated and
the server carried next to the pane id in `where` and `pane`, `--machine`/`--remote` forbidden
(§1, §2.5, §3.2, OV-9); herdr owner keys on `terminal_id` and a pane move re-emits `session.bound`
(§3.2 step 4, §3.4); pane match by `shell_pid` on the ancestor chain, with `pane list` for agents
herdr has not detected (§3.2 step 2a); §9 states the line as "no raw keystroke passthrough or
interactive typing" instead of "never types on a person's behalf"; `session_ended` on exit and
forget is a listed host seam, and a later resume does not undo it (§2.5, §3.4); the `observed`
`state` enum named (§2.5); bracketed paste settled: herdr's `send-text` is literal, so the
executor wraps it for harnesses that turn bracketed paste on (§5.3); generic pane id `w1:p1` in
examples; decision 7 counts `pane` and `SessionInfo.observed`. Left as **(check)**: whether
`terminal_id` survives `pane move` (§3.2 step 4, with its fallback).

---

## 15. Every agent in the multiplexer has a chat view (2026-12-05)

> Status: design + implementation (2026-12-05). Amends §2.3, §2.5, §4.2, §4.4, §5.5, §11 and §13 so
> that every agent a person started by hand in a terminal multiplexer can open a complete chat view
> on demand (or automatically per machine when configured), with explicit chat availability on
> every list entry and placement, and an opt-in owner console grant for terminal input.

### 15.1 Comparison with Persona

How Persona gives every multiplexer agent a chat view, compared with agents-io's observe design:

| Dimension | Persona (`server/internal/node`, `transcript/`) | agents-io (`observe/`) |
|---|---|---|
| **What it reads** | **Claude Code**: `~/.claude/projects/<slug>/<id>.jsonl`, `sessions/<pid>.json`, `<id>/subagents/agent-*.jsonl` + `.meta.json`. **Codex**: `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` (continuation segments matched by `session_meta.payload.id`), `session_index.jsonl`, shared `app-server-control.sock`. **agy**: `.system_generated/logs/transcript.jsonl` + `transcript_full.jsonl` with rendered-field hashes. **Multiplexers**: `herdr`, `herdr-core` (`hc`), Orca. | **Claude Code**: `<config>/projects/<slug>/<id>.jsonl`, `sessions/<pid>.json`. **Codex**: `<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-*.jsonl` (subagents excluded by `session_meta`). **Multiplexers**: machine's `herdr` directly (`observe/herdr.ts`, OV-9), never via a display's node. Never reads credentials, key files, or process env (OV-1). |
| **When it reads** | Continuous discovery (herdr `events.subscribe` + periodic snapshots; `sessions/<pid>.json` & rollout dir scans every 5 s / 60 s) produces metadata rows. Full transcript history is loaded **on demand** when a client opens a session page (`session.history`) and attaches a watch (`session.watch`). | Continuous metadata-only discovery on the executor (4 s scan, no titles, OV-8). Every bound, trusted, live, non-forgotten terminal is followed as soon as it is listed (decision 68), so its transcript crosses the executor link into its host session from then on; `session.adopt` re-opens a forgotten one or binds a person's choice among candidates. |
| **How it stays live** | Shared `watchPump` ticks every 250 ms over active `watches[id]` (`stat` + incremental `f.Refresh()`), pushing delta `proto.Item`s; a pending waiter polls with backoff for not-yet-written transcripts. Claude hooks over a local Unix socket (`nodeclient.SocketPath()`) and herdr `events.subscribe` push status/dialogs; Codex joins the shared app-server via `thread/resume`. | `fs.watch` + incremental `JsonlTail` polling (250 ms while a turn runs, 1 s idle) emits `SessionEvent`s into the executor's journal (`ObsCursor` per event, OV-6), streamed over the executor link into the host's `SessionLog` and fanned out to all subscribers. No hooks installed in hand-opened sessions (OV-3); herdr `agent_status` + screen reads detect `blocked` menus and running state. |
| **Tools & folding** | Normalized into `KindToolUse` + `KindToolResult` (light copies on pages: output ≤4 KiB, full text on demand). `FoldWork` / `FoldWorkLatest` collapses runs of ≥3 work items (or ≥4 KiB) between prompt and final answer into a single `KindFold` summary; Codex `commentary` stays visible while running and folds once `final_answer` arrives. | Deterministic `item.started` / `item.completed` (`command`, `file_change`, `mcp_tool`, `web_search`, `subagent`, `tool`, `compaction`, `reasoning`) with bounded `result.preview`; `plan.updated` for task lists. Displays fold consecutive tool/work items identically to hosted sessions. |
| **Subagents** | Claude `<id>/subagents/agent-*.jsonl` + `.meta.json` exposed as watchable sub-sessions `<parent>@<agentId>` (capped at 16 concurrent watches); Codex subagent rollouts linked by `session_id` / `parent_thread_id`, plus `SubAgentActivity` / `CollabAgentToolCall` as folded tool items; agy subagents linked by parent UUID. | Main-transcript `Agent`/`Task` (Claude) and `SubAgentActivity`/`CollabAgentToolCall` (Codex) emitted as `type: "subagent"` items with summary & result preview. Opening Claude's separate `subagents/agent-*.jsonl` files remains gated on an explicit OV-1 amendment. |
| **Images** | Carried without raw bytes on pages and pushes: light placeholder (`mime`, `size`, `width`, `height`) or file path. `ViewedImages` collects images read by tools (`Read` on image extensions, MCP screenshots, `view_image`) by reference; bytes fetched on demand. | Never sends raw image bytes in events. Emits `ItemSummary.media[]` references (`{ kind: "image", mime?, path?, source: "user" \| "read" \| "tool", bytes? }`) on user prompts and tool results (inline base64 images reduced to `{ mime, bytes }`, `Read`/`ImageView` on image files reduced to `{ path }`). |
| **Input to terminal** | Codex on shared app-server: `turn/start` / `turn/steer` (no typing). Terminal panes: `sendsafe` reads screen first, refuses on dialog (`dialog_open`) or unsent draft (`input_draft`), uses bracketed paste + Enter (`agent prompt` / `terminal.send`) with `client_msg_id` dedupe and `promptWatch` transcript receipt. External Claude terminals require `OwnerInput` (stamped by the hub). | `PaneInput` (`observe/input.ts`, OV-4): reads screen (`--ansi`, distinguishes dim suggestion from user draft), refuses on dialog or typed draft, checks `holds()` right before paste and Enter, verifies exact box contents before Enter, journals every step (`intent`, `pasted`, `entered`) before bytes (HX-5), confirms transcript receipt. Owner-only; modules inject as owner only when raw `ownerBy` matches `origin.by` (ID-10 amendment, §15.6). |

### 15.2 Adopt on demand (`session.adopt`)

Opening a hand-opened agent's chat view in a display or CLI must not require a prior `aio observe adopt`
step, while keeping OV-8 ("content crosses the link only because someone asked", reach not push):

1. **Host method & client frame** (feature `session.adopt`):
   - Client frame: `{ type: "session.adopt", id, ref?, machine?, pane?: { mux?, server?, id }, nativeId? }`.
   - `KernelContext.sessions.adopt(args, origin)` and `ModulePlacement.adopt(args)` expose the same
     call to north plugins without naming any display.
   - Lookup accepts any of:
     - `{ ref, machine? }` (an `observed[]` entry's ref),
     - `{ machine, pane: { mux?, server?, id } }` (a multiplexer pane directly — `server` defaults to
       `"default"` for `herdr`), or
     - `{ machine?, nativeId }` (a native conversation id).
   - **Idempotent and coalesced**: adopting an already-adopted live session returns its existing
     `sessionKey` with `alreadyAdopted: true`. Concurrent callers adopting the same terminal agent
     share one in-flight `lanes.open` call.
   - **Ready for first read**: on a fresh adoption, the host waits briefly (up to 2 s, resolving as
     soon as `session.bound` arrives and the initial history burst settles) before answering
     `{ sessionKey, machine, nativeId, alreadyAdopted, placement }`, so an immediate `subscribe` sees
     both the full `placement` and the first page of history.
   - **Refusals**: `invalid` (no target), `not_found` / `gone` (not listed now), `ambiguous` (matches
     more than one machine or entry), `unbound` (process has no bound transcript yet, with `message`
     and `detail.reason`), `away` (machine is offline), `forbidden` (caller may not read observed
     sessions), `unsupported` (no executor module running).
2. **History first page, then live** (amending §4.2):
   - On first adoption (no reopen cursor), `ObserveSession.open()` imports the **first page of
     history**: up to the last **20 turns** within a **2 MiB** byte window from the end of the
     transcript (always at least the last 1 turn, even if larger than 2 MiB), plus the latest plan
     before that window, and primes cross-turn state (model, permission mode) from up to 1 MiB prior.
   - After draining that initial page, `ObserveSession` stays live via `fs.watch` + incremental
     `JsonlTail` polling. Reopening from a journaled `ObsCursor` continues from the exact cursor with
     no duplicates (OV-6).

### 15.3 Follow every listed terminal (decision 68)

A session the host started and one it follows from a terminal a person opened are one kind of
session. The host follows every observed entry that is bound to a readable transcript, on a trusted
machine that is live, and that a person has not forgotten, as soon as it is listed, in a multiplexer
or not (`where.mux` does not matter): it opens a placed session for it (§2.3) without anyone
clicking it open, so the terminal has a session key, a log, attention state and notices from then
on, and agents can read and tell it by key. There is no policy: the former `executors.observe.adopt`
(`"ask"` / `"mux"` / `"all"`) is accepted and ignored with one warning at start.

- Evaluated as a state-converging reconciler (`reconcileAutoAdopt`) over the host's stored observed
  lists at start (for live machines), whenever a machine's link becomes live (`hello` / reconnect,
  even if its list did not change), whenever a new `observed` frame arrives, and whenever predicate
  inputs change (approval, trust/version change, un-forget). The executor itself still sends
  metadata only (OV-8).
- Bounded concurrency (`AUTO_ADOPT_MAX_CONCURRENT = 4` adoptions in flight at once across the host;
  additional eligible entries queue deduplicated by `<machineId>/<nativeId>` and drain cleanly) and
  idempotent across repeated evaluations.
- **Forgotten sessions stay forgotten**: if the owner ran `aio observe forget <session>`, the row's
  `forgotten_at` prevents following that native id again until a person opens it (`session.adopt`).
- Failures during background auto-adopt are logged once (and recorded as `adoptError` until the
  machine reconnects or the entry leaves/rebinds) and do not disrupt discovery or other entries.

### 15.4 Native transcript projection and per-harness capability matrix

Every adopted native transcript projects into the same `SessionEvent` stream a hosted session uses:

- **User prompts**: inside `agents-io`, foreign prompts remain `item.completed` with
  `type: "user_message"` (preserving HX-4: an executor never fabricates `input.admitted`), carrying
  the concise one-line `title` (≤200 chars) and, when the unwrapped prompt is longer or multi-line,
  the full prompt text in `inputSummary` (capped at 24 KiB). North display plugins project foreign
  (`o:` turn) `user_message` items to `input.admitted` so clients draw user bubbles identically to
  hosted turns without duplicating host-dispatched pane inputs.
- **Assistant text & reasoning**: `text.snapshot` (`final: false` for interim / commentary,
  `final: true` for final reply) and `item.completed` with `type: "reasoning"`.
- **Tool calls & results (folded by clients)**: `item.started` + `item.completed` (`command`,
  `file_change`, `mcp_tool`, `web_search`, `tool`, `compaction`) with bounded `result.preview`, plus
  `plan.updated`.
- **Subagents**: `item.started` / `item.completed` with `type: "subagent"` (`Agent`/`Task` in Claude
  Code; `SubAgentActivity` / `CollabAgentToolCall` in Codex).
- **Images by reference**: optional `ItemSummary.media` (`{ kind: "image", mime?, path?, source,
  bytes? }`) — never raw base64 bytes.
- **Running state**: `turn.started` / `turn.completed`, `session.state`, `placement.running`, and
  herdr `blocked` → `request.opened` (screen menu card or choiceless request).

| Capability | Claude Code (`observe-claude`) | Codex (`observe-codex`) | agy (`observe-agy`) |
|---|---|---|---|
| Discovery & binding | Yes: `ps` + `sessions/<pid>.json` + herdr `agent_session` + unique candidate (OV-2) | Yes: `ps` + herdr `agent_session` + `resume [flags] <id>` argv + sole open rollout FD (under `<CODEX_HOME>/sessions` or `archived_sessions`) + unique `session_meta.payload.timestamp` startup candidate (active after any later rollout in the same dir) under `<CODEX_HOME>/sessions/YYYY/MM/DD` (subagents & `agents_io` excluded); ambiguous cases stay unbound with actionable note (OV-2) | Yes via explicit `--conversation`/`--resume`/`-r` argv id or herdr `agent_session` (`herdr:antigravity_cli`) bound to `<agyHome>/brain/<id>/.system_generated/logs/transcript.jsonl` (`$ANTIGRAVITY_CLI_CONFIG_DIR` / `~/.gemini/antigravity-cli`, lazy). Without argv id outside herdr or without a herdr id: `not_readable` (`no_transcript`), never guessed (OV-2). |
| User & assistant text | Yes (full prompt text + `text.snapshot` interim/final + reasoning) | Yes (`UserMessage`, `AgentMessage` commentary/final + `Reasoning`) | Yes (`USER_INPUT` stripped of `<USER_REQUEST>`/`<ADDITIONAL_METADATA>`/`<USER_SETTINGS_CHANGE>`, `PLANNER_RESPONSE` interim/final text + `thinking`, `ERROR_MESSAGE`, `CHECKPOINT`; handles both duplicate `step_index` updates and in-place file rewrites via tail digest verification) |
| Tool calls & results | Yes (`Bash`, `Edit`/`Write`, `Read`, `Grep`, `Glob`, `WebSearch`/`WebFetch`, `mcp__*`, `TodoWrite` plan) | Yes (`CommandExecution`, `FileChange`, `McpToolCall`, `Extension` `web.search`, `ContextCompaction`) | Yes (`run_command`, `edit_file`/`write_file`, `read_file`/`list_dir`, `grep_search`/`find_by_name`, `search_web`/`read_url_content`, `mcp__*`, `update_steps` plan; out-of-order parallel `GENERIC` results matched by `step_index`) |
| Subagents | Yes: `Agent`/`Task` calls as `type: "subagent"` items in main transcript. Separate `subagents/agent-*.jsonl` files not opened (pending OV-1 amendment). | Yes: `SubAgentActivity` & `CollabAgentToolCall` as `type: "subagent"` items. Separate child rollouts skipped as top-level sessions. | Yes: `invoke_subagent`, `send_message`, `manage_subagents`, `swarm`, `run_workflow` as `type: "subagent"` items in main transcript. Separate child `brain/<childId>` transcripts not opened. |
| Images by reference | Yes: user base64/file images (`{ mime, bytes }`) and `Read`/tool-result images (`{ path }` / `{ mime, bytes }`) | Yes: `UserMessage` `local_image`/`input_image` and `ImageView` (`{ path }` / `{ mime }`) | Yes: `USER_INPUT` `<attached_images>` & `media` (`file://` URI / inline `{ mime, bytes }`), `GENERIC` `media` & `read_file` on image files (never raw bytes) |
| Running state | Yes: open turn + herdr `agent_status` + registry status | Yes: open `task_started` turn + herdr `agent_status` | Yes: open turn + `RUNNING` step status + herdr `agent_status` + `session.ready` model from `PLANNER_RESPONSE.model` |
| Terminal input / cards / stop | Yes in herdr panes (`PaneInput` OV-4, `PaneCards` OV-5, Esc stop); read-only elsewhere | Yes in herdr panes (`PaneInput` OV-4 with `readCodexScreen` / `[Pasted Content N chars]` / `codexInputLine`, `PaneCards` OV-5 with `readCodexMenu`, Esc stop); read-only elsewhere | Yes in herdr panes (`PaneInput` OV-4 with `readAgyScreen` / `agyInputLine`, `PaneCards` OV-5 with `readAgyMenu`, Esc stop); read-only elsewhere |

### 15.5 Listing and placement: `hosting` and `chat` availability

Every observed list entry (`PlacementObserved` in `machines[].observed[]`), every session
`Placement` (`sessions.list`, `session.subscribe`, `session.create`, `session.adopt`), and every
`PastSession` (`sessions.past`) carries:

- **`hosting`** (decision 68: the physical fact, whoever started it): `"pane"` on a
  `PlacementObserved` in a multiplexer pane, else `"terminal"`; `"headless" | "pane" | "terminal"`
  on `Placement`, where a terminal agent followed in a herdr pane is `"pane"` as one agents-io
  started there is (`"unknown"` allowed on non-live `PastSession`). Who started it is
  `Placement.startedBy` (`"person"` for one followed here), display only; `Placement.observed` and
  `SessionCaps.observed` are gone, and `ObserveDeclaration.origin` is no part of the shape (an
  executor still marks the binding it launched, for older hosts). The list also has the terminals
  agents-io started in tabs, with the `sessionKey` of the session that drives them and `chat`
  `adopted`, so `placement.running` is one rule for every terminal UI.
- **`chat`**: `{ status: "adopted" | "adoptable" | "not_readable", reason?, message? }`:
  - `adopted`: a host session exists and projects the conversation (`sessionKey` present).
  - `adoptable`: bound to a readable transcript on a ready machine; calling `session.adopt` will
    open its chat view.
  - `not_readable`: cannot project a chat right now, with a stable `reason` and human-readable
    `message`:
    - `machine_away` — the machine's executor is disconnected,
    - `starting` — explicit session id known, transcript file not written yet,
    - `ambiguous` — multiple processes or conversations in the same directory cannot be told apart
      (OV-2); with `candidates` (native id, last write to the minute, the last written first; no
      titles) when its executor takes a choice (feature `observe.choose`): `session.adopt` with its
      `ref` or `pane` and one of their `nativeId`s binds that terminal to it (query `observe.choose`)
      and opens it,
    - `duplicate_session` — another terminal already holds the same conversation id,
    - `no_transcript` — no registry file or matching transcript found,
    - `unsupported_harness` — harness has no transcript reader on this executor,
    - `not_running` — earlier native session on disk (resume to open, not live-adoptable),
    - `unbound` — other binding failure (`message` holds the binder's note).

### 15.6 Owner standing through `ownerBy` (ID-10 amendment; no separate console grant)

> Superseded in part (owner decision of 2026-12-09, decision 68): hand-opened terminal input is no
> longer owner-only; it is admitted through `policy.admit` as for any session (§5.5). The ID-10
> amendment below stands.

Hand-opened terminal input stayed **owner-only** (`terminal_owner_only` for any non-owner). Rather
than adding a second per-channel/per-machine "console" switch, we amend kernel invariant **ID-10**:

- **Amended ID-10**: a feature module / plugin may inject as the owner (`origin.kind: "human"`,
  `origin.principal` carrying `owner` and matching `policy.owners` when configured) **only** when:
  1. the owner's raw module config declared `ownerBy` rules (extracted by the kernel before the
     module's `config.resolve()` runs, so a module can never forge `ownerBy`),
  2. the origin carries `origin.by` matching one of those `ownerBy` rules, and
  3. `origin.by` did **not** arrive through a cross-deployment link (`by.via` or `by.user` starting
     with `"link:"`).
- Any request with no `origin.by`, another tenant's or user's `origin.by`, a `link:` origin, or from
  a module without raw `ownerBy` is refused by the kernel (`lanes.input`, `lanes.command`,
  `lanes.withdraw`, `schedules.addAs`, `schedules.removeAs`, `sessions.adopt`).
- **What owner standing gives**: an authenticated owner request matching `ownerBy` has the owner's
  full standing on the owner's machines — list, read, adopt, type into, answer screen cards, and
  stop any agent in the multiplexer (hand-opened ones included), with no extra grant or per-terminal
  consent.
- **Safeguards unchanged**: every typed message still goes through `PaneInput` (OV-4: fresh `--ansi`
  screen read, idle prompt + empty input box, no dialog, exact-box verification before Enter,
  `holds()` process/terminal check, step journaled before bytes), every card answer still goes
  through `PaneCards` (OV-5: fresh screen read matching fingerprint before every key), and the
  daemon logs record who asked (`channelContext` / audit log).
- **Peers and agent-to-agent requests**: unchanged — non-owner / peer callers keep the peer-only
  listening design and cannot type into hand-opened terminals.
