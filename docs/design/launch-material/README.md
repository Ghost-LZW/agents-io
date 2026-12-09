# Launch material: an owner-configured command or file adds instructions to every agent launch

> Status: first slice built (2026-12-05), not yet verified live; §13 says how. Written against
> `main` at `6850d4e`; every `file:line` in §2 was read there. The design review's findings are in
> §11 (each taken or answered), the code review's after it (§11.1). Builds on docs/design/session-placement (§2.3 the model resolver,
> its runner and PL-2 / PL-8; §5 pane-hosted agents and PL-9) and docs/design/host-executor (the
> executor config, open arguments built from it, §4.7, the proxy filter §6.7). The invariant is
> **PL-12** (§9; a parallel design note may claim the same number: settle it at merge). Later slices
> (§10) only after this one is verified live.

## 1. In one paragraph

An owner may configure, on an executor and on the daemon (for the sessions it runs in its own
process), a section `launchMaterial: { command | file, timeoutMs, onFail }`. At each **launch** of a
Claude Code session (headless, or its terminal UI in a herdr tab) or a Codex session (headless), the
machine that runs it asks the command, with the harness kind, the model id (when there is one), the
working directory, the repository (the git root of that directory, when there is one) and the
machine, for `{ v, rev, instructions }`, within a size cap, or reads the file. The `instructions` go
**after** every instruction the session already has, through the one field that reaches all three
launches (`HarnessOpenArgs.instructions`), composed by one function (`prepareLaunch`). The opaque
`rev` and an `ignored` list (names of fields of the answer this slice does not take) are written to
the session's log (`launch.material`), kept in its index row and shown in its placement; a Claude
Code session also gets `LAUNCH_MATERIAL_REV=<rev>` in its environment. A failure follows `onFail`:
`skip` (default: the session starts exactly as without the section, a `launch_material` notice says
why) or `refuse` (the open fails `launch_material_failed`). Without the section nothing changes in
any command line, environment, open argument or log. The text itself never leaves the process that
opens the harness except into that harness.

The command is any program the owner configures (an optional outside tool, a script); agents-io
knows nothing of what it is. The **file** form needs no tool at all: a plain text (Markdown) file
whose content is appended to every launch, its `rev` a hash agents-io computes (§3.4).

## 2. Where it applies: the code as it is

### 2.1 The one field that reaches the three launches

`HarnessOpenArgs.instructions` (`packages/protocol/src/harness.ts:29-35`) is what each harness turns
into its own instruction channel:

| Launch | Where | What it becomes |
| --- | --- | --- |
| Claude Code, headless | `harness/claude-code/src/adapter.ts:447` | `systemPrompt: { type: 'preset', preset: 'claude_code', append }`; the SDK sends it in its initialize message over the child's stdin, never on argv |
| Claude Code, in a herdr tab | `packages/executor/src/pane/session.ts:613` → `packages/executor/src/pane/command.ts:143` | `--append-system-prompt <text>` on the terminal UI's argv (sent to the launcher over its local socket, PL-9) |
| Codex (headless only: panes are Claude Code only, `pane.kinds`) | `harness/codex/src/harness.ts:705` | `developerInstructions` of `thread/start` / `thread/resume` |

Three facts about that field shape how the material is composed into it:

1. **When the session has no instructions of its own, the field replaces the instance's native
   ones.** Codex takes `args.instructions ?? opts.developerInstructions` (`harness.ts:705`); Claude
   Code headless replaces whatever `options.sdk.systemPrompt` set (`adapter.ts:433`, `:447`).
   Appending to an absent field would silently drop the instance's own text, so the composer starts
   from the native text when the session gives none. The pane ignores `options.sdk` entirely
   (`command.ts:98-149` reads only `launch`, `profiles`, `env`), so there it starts from the
   session's instructions alone.
2. **Other kinds may refuse instructions.** The ACP harness throws when instructions are given and
   the agent does not advertise a system prompt capability (`harness/acp/src/harness.ts:322-325`); a
   module harness also receives them as `options.developerInstructions` (`gateway.ts:8428-8429`).
   So the material applies only to a kind whose module declares how it takes it
   (`HarnessModule.launchMaterial`, §4.1): Claude Code and Codex. Every other kind is left as it is,
   and nothing is asked.
3. **The text is composed in layers before it reaches the harness.** In the daemon the agent's
   `instructionsFile`, the per-session instructions (`withExtraInstructions`) and the instance's
   default are folded into `InstanceHarness` (`gateway.ts:8427`, and re-made by `withAgent`,
   `withLaunch`, `withExtraInstructions`). "After the host's own" therefore means **innermost**: on
   the arguments the kind's adapter receives, after every layer (§4.3). In the executor the host's
   instructions arrive in the open command and are copied as they are (`open-args.ts:136`).

### 2.2 The places that launch

- **Executor** (`packages/executor/src/bindings.ts`): `planOpen` (`open-args.ts:111-143`) then, for
  a catalog name, `withModel` (`bindings.ts:348-383`), in three flows: a host's `open` (`:1432`,
  headless, and `openPane` `:1500` for a first tab), a pane start again (`reopenPane`, `:566`) and a
  rebuild with `resume` (`rebuild`, `:1720`). Not every one of them launches: a **rebound** (the same
  live binding, `:1443-1451`) launches nothing; `reopenPane` with a **follow** follows a terminal UI
  that already runs; with **defer** it journals `paneAgain` and the launch happens at a later
  `startTurn`, which calls `reopenPane` again (`:1627-1631`). The material is fetched only where a
  launch really happens (§4.2).
- **Daemon, sessions in its own process**: every open of a configured instance goes through
  `InstanceHarness.open` to the kind's adapter (`gateway.ts:8421-8437`). Sessions on another machine
  go to that machine's executor (`harness/remote`), which applies its own section. The daemon's own
  machine's **panes** run on its local executor child (`executors.local`), whose config the daemon
  writes from its own sections (`harness/remote/src/feature.ts:288-296` copies `models`);
  `launchMaterial` is copied the same way, only when the daemon has one.
- **Not launches**: an ephemeral turn (`packages/kernel/src/ephemeral-turn.ts:23-31`, the topic
  title: `options.ephemeral: true`), an observed terminal agent (`mode: 'observe'`,
  `open-args.ts:121-126`), a session in the isolated posture (§4.4), and a takeover by `aio tui`
  (its command line has no `--append-system-prompt`, `harness/claude-code/src/takeover.ts:82-97`,
  and `HarnessTakeoverArgs` carries no instructions: the session's own instructions do not reach it
  today either; a later slice, §10).

### 2.3 Where an earlier survey of this code was wrong or incomplete

An earlier read of this repository (outside it) proposed this extension point. Checked line by
line, its claims hold except:

- "Appending to `HarnessOpenArgs.instructions` is the one place that reaches headless Claude, pane
  Claude and Codex": true as a channel, incomplete as a recipe. It replaces the instance's native
  instructions when the session has none (§2.1 item 1); it is composed in layers in the daemon and in
  three flows in the executor, not all of which launch (§2.1 item 3, §2.2); other kinds may throw on
  it (§2.1 item 2).
- "Set `LAUNCH_MATERIAL_REV` in the harness environment": not for Codex as it runs. One app-server
  serves every Codex session, and its `open` refuses a per-session environment
  (`harness/codex/src/harness.ts:630-633`). It would be possible through an app-server of the
  session's own (`sessionEnv: 'own-process'`, `:575`), at the cost of one process per session; that
  waits for a later slice (§10). The variable is set for Claude Code only (§5.3).
- "The first slice needs no allowlists": the answer's fields are allowlisted here (§3.3), since the
  answer must never carry an environment, a config directory or a credential helper.
- Not noted there: the model resolver's runner runs its command in the harness's environment (the
  instance's `env` over the process's, `packages/protocol/src/model-runner.ts:189-194`), which may
  hold keys. The launch material command must not, and the process's own environment is not safe
  either (the local executor child runs with `childEnv`, which carries the instances' `env:NAME`
  values and every `ANTHROPIC_*` / `CLAUDE_*` variable, `harness/remote/src/local.ts:135`,
  `feature.ts:240-244`): it gets a fixed minimal environment (§3.2).
- Not noted there: the local executor child needs the section copied (§2.2), or panes on the
  daemon's own machine would get nothing.
- Not noted there: an executor event body an older host does not know closes its link
  (`check(ExecEv, f)` against the closed body union, `harness/remote/src/link.ts:104`), so what a
  host that does not list the feature gets is decided at each send (§5.1).
- Confirmed as stated: the runner gives the command no stdin and substitutes only `{name}`
  (`model-runner.ts:81`, `:117`); the pane passes no `--model` when neither the host nor the
  instance names one (`open-args.ts:92-102`, `command.ts:117`, `:137`); headless isolated sessions
  pass `settingSources: []` (`adapter.ts:428`) while the pane's isolated posture passes no
  `--setting-sources` (`command.ts:125-133`), a separate gap (§10); argv is rebuilt on every pane
  start, so a start again with `--resume` gets the material again (`command.ts:133-145`); nothing in
  agents-io creates, copies or checks out a directory for a session (`open-args.ts:52-84` resolves
  and checks the named one only).

## 3. The contract

### 3.1 Config

The same section on an executor (`packages/executor/src/config.ts`, next to `models`) and on the
daemon (`packages/kernel/src/config.ts`, next to `models`):

```jsonc
"launchMaterial": {
  // exactly one of:
  "command": ["/usr/local/bin/my-tool", "launch-material", "--harness", "{harness}", "--model", "{model}", "--cwd", "{cwd}"],
  "file": "~/.config/agents/launch.md",
  // the command's or the file read's budget: 100 to 5000, default 2000
  "timeoutMs": 2000,
  // default "skip"
  "onFail": "skip"
}
```

- Closed schema; `command` is argv (no shell, 1 to 64 elements); its **first element must be an
  absolute path** (never looked up on `PATH`, so no program is found through a relative `PATH` entry
  inside a session's directory); `file` an absolute path or `~/…` (expanded when the config loads).
  Both or neither: a config error at load.
- `timeoutMs` at most 5000: the host waits 60 s for an open's answer (`EXEC_LIMITS.resDeadlineMs`,
  `packages/protocol/src/exec-wire.ts:101`), the adapter call has 45 s (`:103`), a model resolution
  up to 9 s; 45 + 9 + 5 stays under 60. The file form has the same budget. It is one deadline per
  launch, from the moment it asks: a wait for one of the four turns (§3.5) spends it too, and a
  launch that gets no turn within it is `reason: "timeout"` (never cached), so many rebuilds at once
  against a command that hangs never stack their waits past `timeoutMs`.
- Not in a tenant's config, unless in `tenants.local` (a tenant's kernel runs no host command and
  reads no host file, TN-3; refused as `models` is).
- No CLI in this slice: the owner edits the config file (`aio exec launch-material set|clear|check`
  is a later slice, §10). The executor reads the section at its start, as for `models`; the
  **file's content** is read again at each launch (after the 10 s reuse, §3.5), so editing it needs
  no restart.
- On the daemon's machine, the daemon writes its local executor child's config from its own
  sections at each start (`executors.local`), the file's `~/` expanded there: an edit of that child's
  config is overwritten; configure the daemon's section.

### 3.2 The request

The command runs with no shell, in a process group of its own, killed whole at the deadline (the
model resolver's runner, generalised: `runOwnerCommand`, §4.1), with:

- **a fixed, minimal environment**: `PATH`, `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_*`, `TMPDIR`, `TZ`
  of the process's own, nothing else (never an instance's `env`, never a key the process holds);
- **`/` as its working directory** (never the session's directory: an interpreter may load code
  from its working directory); the session's directory is data only;
- the request on **stdin**, one JSON line, written then closed (a command that exits without reading
  it is no error: the pipe's EPIPE is handled): `{ "v": 1, "harness": "claude-code" | "codex",
  "model"?: "<model id>", "cwd": "<absolute path>", "repository"?: "<absolute path>",
  "machine": "<host name>" }`;
- the same values as **placeholders**: an argv element that is exactly `{harness}`, `{model}`,
  `{cwd}`, `{repository}` or `{machine}` is replaced by the value as one element (an absent value:
  the empty string).

`model` is the model id the harness is told (`run.model` after a catalog resolution), absent when
the open names none. On an executor the model and the directory come from the host: a model id
outside `[A-Za-z0-9][A-Za-z0-9._:@/+[\]-]{0,199}` (one starting with `-` would read as an option of
the owner's command) or a directory that is not absolute skips with `reason: "invalid_request"`
before anything runs. `repository` is the nearest directory at or above `cwd` holding a `.git` entry
(a directory, or a worktree's file), found by reading the file system, no git process. `machine` is
`os.hostname()`. `cwd` is the session's directory as the open gives it (absolute; not resolved
through symbolic links here: an executor's open has already resolved it, the daemon's is as
configured). The request holds nothing else: no session key, no host, no principal.

### 3.3 The answer

stdout (command) or a `.json` file's bytes (§3.4), at most **64 KiB**, parsed as JSON:

```json
{ "v": 1, "rev": "2026-12-05.3", "instructions": "…" }
```

- **Refused, whole answer** (`reason: "forbidden"`): a **top-level** name that names an environment,
  a config directory, a home, a sign-in or a credential helper (`env`, `unset`, `configDir`,
  `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `apiKeyHelper`, any name ending in `home` in any case, as
  `codexHome` or `claudeHome`, any name with token, secret, password, api key, credential, cookie,
  authorization, bearer, helper or login in it). Only top-level names are
  checked, and **the value of a field this slice does not take is never read**; a later slice that
  reads a nested field (a settings layer, which will naturally hold `env` or a key helper) raises
  `v` (review finding 7, choice (a)).
- `v` must be `1`; another number is `reason: "version"`.
- `rev`: 1 to 128 characters of `[A-Za-z0-9._:@/+=-]`; a rev that looks like a credential (the
  free-text forms below) is `forbidden`. A long hex
  run is fine: a git commit hash is the most natural rev. It goes on the wire and into the record.
  When a command has nothing to deliver for this launch, it may answer `{ "v": 1, "rev": "",
  "instructions": "" }`: the launch proceeds as without material (no event, no skip notice, not
  refused under `onFail: "refuse"`). Non-empty `instructions` still require a non-empty `rev`.
- `instructions`: a string of at most **32 KiB** (UTF-8). Over the cap: **the whole answer is
  dropped**, never cut (`reason: "too_large"`). Text that holds a credential in one of the forms
  below is `forbidden` (it would go to the model provider and into the harness's own transcript).
  The free-text forms (`secretValueLooking`), stricter than the model resolver's argv check so that
  a plain Markdown file of house rules passes: a known key prefix with its run (`sk-`, `pk_`, `rk-`
  only with a digit in the run, so `pk_unique_names` is prose; `ghp_`, `glpat-`, `xoxb-`, `AKIA…`,
  `AIza…` as they are); a token-shaped word after `Bearer` or `Basic` (12 or more characters mixing
  letters and digits, ending in base64 padding, or changing case at random); a JWT; a token-shaped
  value of `key`, `api_key`, `token`, `access_token`, `sig`, `signature` or `password` in a URL's
  query. So "keep the basic configuration", "use Bearer authentication",
  `https://example.com/search?key=value` and a commit hash are fine. Empty: nothing is appended, the
  rev is still recorded.
- **Ignored**: any other top-level name; only its name is kept (at most 16 names, each cut to 64
  characters, one that looks like a secret replaced), never its value. The names expected later
  (`plugins`, `pluginDirs`, `settings`, `skills`, `hooks`, `args`) are ignored the same way.
- Not JSON (`unparsable`), a non-object, a missing `v`, `rev` or `instructions` (`invalid`). A
  non-zero exit, a spawn error, a timeout, stdout over 64 KiB: `exit`, `spawn`, `timeout`,
  `too_large`, with the last stderr line redacted for secrets as the model resolver gives it; stdout
  is never kept. That stderr line is only redacted for secret-looking words: a tool that prints its
  material on stderr when it fails puts it into the notice (its own choice).

### 3.4 The file form

Useful on its own, with no tool: the owner writes the instructions every agent on the machine
should start with.

- A path ending in **`.json`**: the file is an answer (§3.3), checked the same way. A tool that
  prefers to write a file than to be run uses this.
- **Any other path**: the file is plain text (Markdown); its content is `instructions` (same 32 KiB
  cap, dropped whole over it), its `rev` is `sha256:` and the first 16 hex digits of the hash of its
  bytes. Editing it shows a new rev at the next launch.
- Read safely: its realpath must be a regular file (a FIFO, a device or a directory is `reason:
  "file"`), its size is checked before reading, at most the cap plus one byte is read,
  asynchronously, within `timeoutMs`; a missing or unreadable file is `reason: "file"`. No message
  quotes the file's content (a JSON parse error's message, which quotes its input, is never passed
  on) or its path.
- The same text for every harness and model: differences per model need a command.

An example ships in `examples/launch-material/` (a `launch.md` with neutral house rules and a
`README.md` with the config line and how to see the rev on a session).

### 3.5 Reuse and load

Every launch asks, and a daemon start resumes many sessions at once. One `LaunchMaterialSource`
per source of launches (one in the daemon, one per host runtime on an executor, so the limit is per
host runtime there) shares one run between identical requests in flight, reuses an answer (or a
failure) for **10 s** for the same request and section, and runs at most **four** commands or reads
at once; the wait for one of the four is inside the launch's budget (§3.1). A notice is written once
per binding (executor) or session (daemon) and reason, until material applies again; an executor
forgets a binding's at its `close`, the daemon keeps at most 1024 sessions' (they must outlive a
session's rebuild to say it once, so they are not cleared at its end; the oldest is forgotten first,
at worst one more notice).

## 4. How it is applied

### 4.1 One composer, kinds declared by their modules

`packages/protocol/src/launch-material.ts` (Node-only, like `model-runner.ts`) exports the section's
schema and checks, the request, `fetchLaunchMaterial` (the command or the file, one budget),
`checkLaunchAnswer`, `LaunchMaterialSource` (§3.5), `applyLaunchMaterial`, and **`prepareLaunch`, the
one function every launch path calls**: without a section, for a kind that declares no support, in
the isolated posture or for an ephemeral turn it returns the very same arguments object and asks
nothing; else it fetches, applies, and returns the new arguments with an outcome, or the refusal.

A core file may not name a concrete harness kind (the boundaries check), so how a kind takes
material is declared by its module: `HarnessModule.launchMaterial: { revEnv, native? }`
(`harness/claude-code/src/module.ts` `CLAUDE_CODE_LAUNCH_MATERIAL`: `revEnv: true`, its native text
the `append` of an `options.sdk.systemPrompt` that is exactly `{ type: 'preset', preset:
'claude_code', append? }`, anything else `'replaced'`; `harness/codex/src/module.ts`
`CODEX_LAUNCH_MATERIAL`: `revEnv: false`, its native text `options.developerInstructions`).

`applyLaunchMaterial`: the base is `args.instructions`; without them, on a headless open, the kind's
native text; a native prompt that replaces the harness's own gets nothing (`skipped`, `reason:
"prompt_replaced"`, never through `refuse`: the owner chose that prompt). `instructions = base ?
base + "\n\n" + material : material`. In a pane, a composed text over **96 KiB** (Linux takes at most
128 KiB in one argv element, `MAX_ARG_STRLEN`) is `too_large`, through `onFail`, before anything is
recorded or started. With `revEnv`, `env.LAUNCH_MATERIAL_REV = rev` over `args.env`; another kind's
`env` is never touched (Codex's `open` throws on any `env`, so one mistake would fail every Codex
open, even under `skip`).

`runOwnerCommand` (`model-runner.ts`) is the model resolver's runner generalised (whole-element
`{key}` placeholders, an optional stdin with its EPIPE handled, an optional working directory, an
output cap); `runModelCommand` calls it with no stdin and `{name}` only, its messages unchanged.

### 4.2 Executor

A private `withLaunchMaterial(inst, args, hosting)` in `bindings.ts` calls `prepareLaunch` with the
instance's module declaration, only where a launch happens: a headless `open` and a `rebuild` (after
`planOpen` and `withModel`, before `openSession`; an observe instance never), a pane's **first**
launch (`openPane` with no earlier tab), and a pane **start again** that is not deferred
(`reopenPane` once `paneHow` says `again`, after the `defer` and `noTab` returns). A rebound and a
follow fetch nothing and record nothing. A refusal answers `launch_material_failed` (and drops a
model's own-process instance as an open failure does). After the `bind` is journaled the outcome goes
on the binding (`launchOutcome`, §5.1). The open body journaled stays the host's as sent
(`openBodyOf`): the material is never journaled and is fetched again at a rebuild or a start again.

### 4.3 Daemon

`Gateway.build` gives an instance launch material only when the config has the section and the
instance's kind declares support (`HarnessRegistry.get(kind).launchMaterial`): `InstanceHarness`
takes it as an optional last field and applies it **after composing its open arguments, before
calling the kind's adapter** (innermost, after the agent's `instructionsFile` and a session's own
instructions), and keeps it through `withAgent`, `withLaunch`, `withExtraInstructions` and
`ownProcess`. The exported `buildHarness` (embedders, tests) is unchanged, and an embedder's own
adapter (`GatewayOptions.buildHarness`) never gets it. The outcome is written **through the lane**:
the session's event stream starts with the `launch.material` event (and the notice), like the
harness's own events (`sessionWithEvents`), so the event carries the instance and generation as
every harness event does. `onFail: "refuse"` throws an error with `code: "launch_material_failed"`
and a message starting with that code; nothing is opened.

### 4.4 Isolated posture

A session opened for untrusted content (`isolatedPosture`, which also loads no user, project or
local settings headless, `adapter.ts:428`) gets no material and runs no command, on both sides
(owner question 4).

## 5. The record and what is shown

### 5.1 The event

A new durable event body (status audience, card tier, no content):

```ts
T('launch.material', {
  state: 'applied' | 'skipped',
  source: 'command' | 'file',
  rev?: string,          // ≤ 128
  bytes?: integer,       // of the instructions appended
  ignored?: string[],    // ≤ 16 names of ≤ 64
  reason?: string,       // skipped: spawn | timeout | exit | too_large | unparsable | invalid | version | forbidden | file | prompt_replaced | invalid_request
  message?: string,      // skipped: one line, ≤ 300, no content, stderr redacted
})
```

One per launch that asked (open, rebuild, pane first launch or start again), never on a rebound or
a follow. Written by the process that launched:

- **an executor**, on the binding. It journals the event (and the notice coded `launch_material`)
  as it is, and decides **at each send** what this link's host gets (`evFrame` in
  `packages/executor/src/bindings.ts`): a host whose `welcome.features` lists `launch.material`
  (`EXEC_HOST_FEATURES.launchMaterial`) gets them as they are; an older host, which would close the
  link on an event body or notice code it does not know, gets the event as a `notice` coded `other`
  at `debug`/`internal` ("launch material applied (rev …)" or "… skipped (<reason>)") and the skip
  notice coded `other`, each at its place in the binding's sequence. Deciding at send, not at the
  emit, is what makes a host rolled back while events wait unacknowledged safe: the rolled-back
  host gets the older forms at its reconnect, never a body that closes its link again and again. The proxy filter (`harness/remote/src/filter.ts`) passes the body (it is in
  `HARNESS_BODIES`) **rebuilt field by field** (`checkLaunchRecord`: known state and source or the
  event is dropped; the rev's charset; at most 16 names of 64 characters; a known reason, else
  `invalid`; one redacted line of at most 300 characters; any other field dropped; never of a turn);
- **the daemon**, for its own sessions, at the head of the session's event stream (§4.3).

The lane checks every `launch.material` again with the same function, whoever sent it. An in-process
adapter (agents-io's own code, or a module the owner installed, which runs in the daemon's process
anyway) could still write a well-formed one: it would only misreport a rev, never apply material.

When `state` is `skipped` the same writer also writes a `notice` with the new code `launch_material`
(displays that render notices show it unchanged): "launch material skipped (<reason>): <message>;
the agent started without it", once per binding or session and reason (§3.5).

### 5.2 Index and placement

The session index folds the latest `launch.material` into a new column `launch_json`
(`{ state, rev?, ignored?, reason?, at }`, the latest wins; added to an older table at open, empty:
no older log holds the event, since only a host with the column takes it; PL-6 holds: a build from
the log gives the same; a dirty row of a trimmed log keeps it). `Placement` gains (additive):

```ts
launchMaterial?: { state: 'applied' | 'skipped'; rev?: string; ignored?: string[]; reason?: string; at: number }
```

so hosts see it in `SessionInfo.placement` and the `subscribe` answer, plugins in
`KernelContext.placement` / `ModuleInstance.placement`, and the chat's `/status` `Where:` line says
`launch <rev>` or `launch skipped (<reason>)`. Never the text, never its hash beyond `rev`.

### 5.3 The environment variable

`LAUNCH_MATERIAL_REV=<rev>` is set in the environment of a Claude Code session (headless:
`HarnessOpenArgs.env`, the top layer, `adapter.ts:309`; pane: through `args.env` into the launch's
environment, `session.ts:613`, `command.ts:103-109`), so hooks and tools inside the session can read
which material they run with. **Not for Codex** (§2.3): its rev is on the record. Absent when
nothing was applied: with the section configured, a `LAUNCH_MATERIAL_REV` the executor or daemon
process itself inherited (one started from inside an agent session) is removed from that process's
own environment at its first launch that consults the section (`prepareLaunch`), before anything
is spawned, so a skipped, isolated or ephemeral launch never passes a stale one on. Without the
section nothing is touched (§7): a process that inherited one passes it on as it does today.

### 5.4 Refusal

With `onFail: "refuse"`, a failure fails the open with the stable code `launch_material_failed`:
on an executor the open's (or the `startTurn`'s rebuild or start again) error code, with
`detail.reason` and `detail.stderr`, not retryable; in the daemon the thrown error's `code`, and the
session's `input.rejected` reason reads `start_failed: launch_material_failed: …` (a remote one
`start_failed: <machine>: launch_material_failed: …`). Nothing is opened, no tab is asked for. A
refused open writes **no** `launch.material` event and changes no placement: the error (and the
rejected input) is its only record.

## 6. Exclusions (hard)

1. **No relocation.** The answer has no channel to a config directory, `CLAUDE_CONFIG_DIR`,
   `CODEX_HOME`, an environment or an argument; one that names any at the top level is refused
   whole (§3.3). agents-io sets only `LAUNCH_MATERIAL_REV`. The session runs in the directory it was
   given.
2. **No sign-ins.** No token, key or credential helper is accepted, carried or passed: the command
   runs in a fixed minimal environment (§3.2), an answer naming one is refused, and instructions or a
   rev holding a credential are refused (§3.3).
3. **The text stays with its session** (the PL-2 spirit). The `instructions` text lives in the
   memory of the process that opens the harness, for that launch (and in its 10 s reuse, §3.5), and
   goes only into that harness: the SDK's initialize message over the child's stdin (headless Claude
   Code: not on argv), the pane's argv through the launcher's local socket, Codex's JSON-RPC on its
   local transport. It is never in a log line (an executor's and the daemon's log lines about it say
   the reason only, never the notice's line, which may quote the command's redacted stderr), the
   executor journal, a frame of the executor link,
   the session log, an event, a notice, an error, the placement, a listing, the index, the local
   child's config file, or any file agents-io writes. Only `rev`, `bytes`, `ignored` names and
   redacted failure lines leave it. Precisely what lies outside agents-io: as with the session's own
   instructions today, the pane's `--append-system-prompt` puts it on the terminal UI's argv,
   readable in this machine's process list (owner question 2); and Codex writes developer
   instructions into its own rollout file (the harness's file, not one agents-io writes; agents-io's
   reader of it, `harness/codex/src/past.ts`, reads only user messages and never surfaces developer
   items).
4. **Nothing the answer offers beyond `instructions` is used** in this slice: everything else is
   named in `ignored`, never applied, its value never read.
5. **Authority.** The material goes last in the prompt, after the per-session instructions the
   gateway calls authoritative, so its text could contradict them. It changes no permission, tool,
   MCP server, profile or setting: those are enforced in code, not in the prompt (owner question 7:
   a fixed heading line marking where it comes from).

## 7. Absent config: identical to today

No section: no command, no file read, no event, no notice, no index write, no `launchMaterial` in
placement, no `LAUNCH_MATERIAL_REV`; `prepareLaunch` returns the very arguments object it was given
(asserted with `toBe`), and the daemon builds no wrapper. "Byte for byte" covers the harness command
lines, environments, open arguments and log contents. What changes whatever the config: the index
table gains a column, the host's `welcome.features` lists `launch.material`, and `HarnessModule`
gains an optional field the Claude Code and Codex modules fill.

## 8. Tests (all tagged `#PL-12`, made-up content only)

- `packages/protocol/test/launch-material.test.ts`: stdin and whole-element placeholders (absent
  model and repository as `''`), the minimal environment (a key in the process environment is not
  seen), `/` as the directory; a timeout kills the whole group at once; stdout over 64 KiB, bad JSON,
  a non-zero exit (stderr redacted), a spawn error; EPIPE (a command that does not read stdin); the
  resolver's runner unchanged; forbidden top-level names refused whole, other names ignored without
  values (16 names of 64, camelCase homes refused); version; rev charset, a credential rev refused,
  a 40-hex rev taken; credentials in the text refused, a hash and ordinary prose ("basic
  configuration", "Bearer authentication", a URL with `?key=value`, `pk_unique_…`) taken; 32 KiB
  dropped whole; one budget across the wait for a turn (a fifth hanging launch is `timeout` within
  its budget); an inherited `LAUNCH_MATERIAL_REV` dropped only with the section; the in-process
  stream's head yielded once; the file forms
  (plain text `sha256:` rev, an edit changes it, empty, `.json`, bad `.json` without its content in
  the message, missing, over the cap, a FIFO, a directory); the section's checks and `~/`; a model
  id that reads as an option; composition after the session's own, after Codex's
  `developerInstructions`, after Claude Code's preset `append`, a replaced prompt skipped, Codex's
  `env` never touched, a pane ignores `options.sdk`, 96 KiB in a pane; `prepareLaunch` returns the
  same object without a section, for another kind, isolated, ephemeral, asking nothing; reuse and
  sharing; skip and refuse; the marker absent from the event and notice; a forged record rebuilt or
  dropped; an in-process session's stream starts with the outcome.
- `packages/executor/test/pane-command.test.ts`: a pane's `--append-system-prompt` holds the
  session's text then the material, `LAUNCH_MATERIAL_REV` in its environment; without the section the
  command line and environment are the same.
- `packages/executor/test/launch-material.test.ts` (the real executor, a fake host and harness):
  Codex and Claude Code opens get the text (Codex no `env`, Claude Code the rev); the event with the
  rev; skip with one notice per reason across a host re-open and across `startTurn` rebuilds of a
  harness that died (asked again and appended again each time); the log line says the reason only;
  refuse answers `launch_material_failed` and opens nothing; an older host gets nothing it does not
  know (both coded `other`), decided at each send (`evFrame`, also for an event journaled while the
  host listed the feature); without the section the open is as before; the marker is in no frame,
  log line or journal file.
- `packages/executor/test/pane.local.test.ts` (the real executor, an in-process herdr): a pane's
  first launch carries the text after `--append-system-prompt` and `LAUNCH_MATERIAL_REV`; the
  deferred reopen after an exit asks nothing; the start again at the next message asks once and
  carries both; the marker is in no frame, herdr line, log line or state file; under
  `onFail: "refuse"` a start again whose file is gone is `launch_material_failed` and starts nothing.
- `packages/daemon/test/launch-material.test.ts` (the gateway with stand-in kinds carrying the real
  modules' declarations): after the agent's `instructionsFile`, the rev in a Claude Code session's
  env, none in Codex's; the event, the index and `placement.launchMaterial`, `/status`'s line; the
  marker absent from the log and from every file under the data directory; skip with one notice;
  refuse rejects the input with the code and opens nothing; without the section as before; an
  ephemeral turn and the isolated posture untouched; one notice per session and reason; tenant
  refusal and the config checks.
- `packages/kernel/test/session-index.test.ts`: the column folded, the latest wins, a build gives
  the same (also inside the random fold-equals-build test), an older table gets the column.
- `harness/remote/test/filter.local.test.ts`: the filter passes, rebuilds and drops forged or
  malformed records. `harness/remote/test/placement.local.test.ts`: the local child gets the section,
  `~/` expanded (and nothing without one). `packages/protocol/test/exec-wire.test.ts`: the host
  feature, the error code, the event body and notice code on the executor link.

## 9. Invariant

**PL-12** (docs/INVARIANTS.md §12f): launch material is the owner's: a command or file configured
on the machine that runs the harness, asked at each launch of a session of a kind that declares
support (Claude Code, Codex) that is not isolated; its text goes after the session's own
instructions into that harness only, never into a log, journal, frame, event or file agents-io
writes; only `instructions` is taken, an answer naming an environment, config directory, home,
sign-in or credential at its top level is refused whole, a credential in its text or rev refuses it,
an over-cap one is dropped whole; `rev` and `ignored` are recorded and shown; the command gets a
minimal environment and `/`; without the section nothing differs.

## 10. Increments

This slice, one change: protocol (runner generalised, `launch-material.ts`, the event body, the
notice code, the error code, the host feature, `Placement.launchMaterial`, `HarnessModule.launchMaterial`,
the JSON Schemas), executor (config section, the four launch points, the event to a host that lists
the feature), daemon (config section with tenant refusal, `InstanceHarness`, the copy to the local
executor child, the host feature in `welcome`, the index column, placement, `/status`), the filter
and the lane, docs and the file-form example. Then verified live (§13).

Later, only after this one is verified live:

- plugin directories: an answer's `pluginDirs` unioned into the instance's `launch.plugins`
  (`--plugin-dir` in a pane, `plugins` headless), each checked by realpath, never in the isolated
  posture (raises `v`);
- a settings layer through the private session file (`settingsOverlay`), separate from PL-8 (raises `v`);
- `aio exec launch-material set|clear|check` (`check` runs in the CLI's environment, not the
  executor's; prints the rev, the byte count and `ignored`, never the text);
- the text through `--append-system-prompt-file` (a private session file) instead of argv, for the
  session's own instructions too;
- `LAUNCH_MATERIAL_REV` for Codex on an app-server of the session's own;
- a takeover by `aio tui` carrying the session's instructions and the material;
- the request's `isolated` flag, and the pane's isolated posture passing `--setting-sources ""`
  like headless (a gap of its own, not of this feature).

## 11. Design review

Taken (the numbers are the review's):

1. The command's environment is a fixed minimal set, not the process's (§3.2); tested.
2. `command[0]` must be absolute; the command runs in `/`; `cwd` is data only.
3. Option (b): `launch.material` is in the filter's allowlist, every field checked again
   (`checkLaunchRecord`), and the lane checks it again for every adapter (§5.1). Not (a): the
   executor's rebuilds and starts again happen inside its own `startTurn`, with no open answer to
   carry the outcome; the event stream is the only path, so the lane cannot drop it. Forged and
   malformed records tested.
4. Fetched only where a launch happens; a follow and a deferred start fetch nothing (§4.2).
5. The file form: realpath, regular file, size before reading, cap plus one byte, asynchronous,
   within the budget; no parse error message passed on. FIFO tested.
6. stdin's EPIPE handled; tested.
7. Choice (a): only top-level names refused; ignored values never read; later slices raise `v`.
8. Credentials in the text refused with the known-forms check (not the long-token rule).
9. The rev check uses the known-forms check only: a git hash is a rev; tested.
10. Takeover named as not reached; later slice.
11. The wrapper only when the section exists, in `Gateway.build` (not the exported `buildHarness`);
    the local copy only when the section exists; the "byte for byte" claim scoped (§7); Codex's `env`
    never touched, tested.
12. Reuse for 10 s, one run per request in flight, four at once; one notice per binding or session
    and reason.
13. Model id charset, no leading `-`: `invalid_request`.
14. Native Claude Code text carried only from the exact preset shape; else `prompt_replaced`.
15. Said plainly: a refused open writes no event; its error is its record (§5.4).
16. Stated precisely (§6.3); the SDK's initialize-over-stdin checked in its bundled `sdk.mjs`;
    `past.ts` checked (user messages only). Whether `thread/resume` with different
    `developerInstructions` stacks them is unknown: checked on the development daemon (§13).
17. Stated (§6.5); the heading line is owner question 7.
18. 96 KiB pane cap, `too_large` through `onFail`, before anything is recorded or started.
19. Tests added as listed in §8, except: a marker check of `pane.tabs` and observe frames (they carry
    no instructions field at all; the executor test checks every frame of the link instead) and of
    the local child's config file (it holds only the section, never answers).

Wording: §1 (panes are Claude Code only), §2.3 (Codex's own-process route), the embedder's adapter,
the local child's overwritten config and `~` (§3.1), the CLI's environment (§10), the stderr line
(§3.3) are all fixed. PL-12's number is settled at merge (status line).

### 11.1 Code review of the build

All taken:

1. The free-text credential check refused ordinary prose ("keep the basic configuration", "use
   Bearer authentication", a URL with `?key=value`, `pk_unique_…`), so a plain house-rules file
   could be refused whole, and under `refuse` block every open. It is now its own stricter check
   (§3.3) and those sentences are tested as taken.
2. The wait for one of the four turns was outside the budget; now one deadline per launch from its
   start (§3.1, §3.5), tested.
3. An event journaled for a host that listed the feature could, after a host rollback, close the
   link at every reconnect. The executor now decides what a host gets at each send (§5.1). Older
   bodies such as `session.closing` have the same shape of risk; that is theirs, not this slice's.
4. Executor tests for the pane paths and the `startTurn` rebuild added (§8).
5. Any name ending in `home` is refused, in any case (§3.3), tested with `codexHome`.
6. An inherited `LAUNCH_MATERIAL_REV` is dropped from the process with the section (§5.3).
7. The executor's log line says the reason only (§6.3).
8. Notice memory: an executor forgets a binding's at its close; the daemon's is bounded (§3.5).
9. `cwd` is described as given, not as real (§3.2).
10. The in-process stream's head is yielded once.

Docs: the HOSTS.md protocol entry has its rollback sentence; PL-12 says the four-at-once limit is
per source.

Beyond the review, while building: an older host closes its link on an unknown event body, so the
event needs the host feature, checked at each send (§5.1); a core file may not name a concrete kind, so kinds declare
support in their modules (§4.1); the gateway re-makes `InstanceHarness` in three places
(`withAgent`, `withLaunch`, `withExtraInstructions`), each keeping the material.

## 12. Open questions for the owner

1. Codex gets the text but not `LAUNCH_MATERIAL_REV` (shared app-server): accept for now?
2. In a pane the text is on the terminal UI's argv, like the session's own instructions today:
   accept, or move both to a private file (`--append-system-prompt-file`) first?
3. File form: plain text by default, `.json` read as an answer: right split?
4. Isolated sessions get no material: right, or should the tool decide (the request carries
   `isolated`)?
5. The request carries the model **id** the harness is told, not a catalog name: enough?
6. Every launch fetches again (a rebuild may pick a newer rev; the record shows the latest): or pin a
   session to the rev of its first launch?
7. Should the material carry a fixed heading line saying it is set by this machine's owner?

## 13. Verification on the development daemon (after merge)

With a file-form section on the development daemon (`"launchMaterial": { "file": "<a launch.md>" }`):
a new session's placement (the chat's `/status`, `SessionInfo.placement`) shows `launch sha256:…`; the agent
answers from the file's rule; a pane session's `LAUNCH_MATERIAL_REV` is in its environment (the
local executor child got the section); removing the file shows one `launch material skipped (file)`
notice and the agent still answers; a Codex session resumed after the file changed: check whether
`thread/resume` replaces or stacks the developer instructions (§11, 16). Removing the section gives
back today's behaviour.

Rollback: remove the `launchMaterial` section (from the executor's config and restart it; from the
daemon's config and restart it) to get today's behaviour at once; revert the merge to remove the
code. Every protocol addition is optional (an event body, a notice code, an error code, a host
feature, a placement field, a harness module field), so older hosts, clients and plugins are
unaffected; the added index column is ignored by an older daemon. The daemon (host) and the
executors can be rolled back in either order: an executor decides at each send what its host takes
(§5.1), so a rolled-back host gets only bodies it knows, also for events journaled before.
