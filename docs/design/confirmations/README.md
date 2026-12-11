# Confirmations & Terminal Prompts Across Every Harness (Stage 0)

> Status: Stage 0 design note (2026-12-08), audited against `origin/main` (`de98e08f`, post-#157 `io.rules`, #160 `HttpMux`, #161 `keeper`). Every `file:line` below was verified directly against `de98e08f`, cross-checked against 31 captured real-CLI terminal screens (`claude 2.1.322`, `codex-cli 0.174.0`, `agy 1.5.26`) and live `agy acp` `initialize` probes (`Antigravity ACP Server 1.5.26`).
>
> Public repository note: all examples and fixture references below use generic placeholders (`/workspace`, `machine-a`, `stub-model`).

---

## 1. Goal & Rule

**Rule**: Nothing a launched session can show leaves it sitting unseen. Every confirmation, onboarding dialog, permission ask, or question that a harness can display must end in one of three allowed **Target States**:

| State | Meaning |
|---|---|
| `policy` | Handled automatically by launch flags or the owner's launch profile (never stalling interactively before or during a turn). |
| `request` | Surfaced as a standard `request.opened` (`tool_approval` \| `file_change` \| `permissions` \| `question` \| `elicitation`) answerable from every surface (CLI, console, channels, host API, `io.rules`) via the ordinary answering command (`resolve` / `respond` / `respond.driven`). |
| `terminal` | Surfaced either as (a) a choiceless `request.opened` (`allowedDecisions: []`) stating **"needs you at the terminal"** with exact location (**workspace/tab/pane** and **terminal/mux** in `where`, plus **machine** on `OpenRequest.machine` in CLI/console/API) and bounded screen excerpt (`OV-10`), or (b) a headless auth turn-failure surfaced via `attention` (`LN-11`) when browser/credential re-login is required on the machine. Allowed **only** when remote answering is genuinely impossible, with the reason documented below. |
| `unseen` | Not surfaced at all — the session sits silently. **MUST be `0` across all supported cells in Target State.** |

### Session Existence Modes & Local vs. Remote Equivalence

agents-io hosts or follows sessions in three existence modes, each across the host's own machine (**Local**) and an enrolled executor (**Remote**):

1. **Mode A — Launched Headless (Local daemon vs. Remote `aio-exec`)**:
   - Local daemon runs `claude-code`, `codex`, `acp`, `bridge`, `persona` in-process (`packages/daemon/src/bundle.ts:46-48`).
   - Remote `aio-exec` runs `claude-code`, `codex`, `bridge` today (`packages/executor/src/config.ts:148-152`) and proxies every request/answer with the **identical** durability and fencing contract via `HX-11` (`respond.driven`, `harness/remote/src/session.ts:409-464`, `packages/executor/src/bindings.ts:1821-1870`, `harness/remote/src/filter.ts`).
   - **Local vs. Remote difference today**: `acp` is absent from executor `KINDS` (`packages/executor/src/config.ts:148-152`), so ACP agents (including `agy acp`) run locally only. Adding `acp` to `KINDS` + an `agy` ACP flavor (Part 4) makes Mode A identical across local and remote for all 4 harnesses.
2. **Mode B — Launched in a Pane (`origin: 'pane'`, Local `executors.local` vs. Remote `aio-exec`)**:
   - **Identical code path on Local and Remote**: both run through `aio-exec` (`harness/remote/src/local.ts:11-21` runs a loopback `aio-exec` named `local` for host-local panes).
   - Today `pane.kinds` allows only `claude-code` (`packages/executor/src/config.ts:99,232,420`, `bindings.ts:2030`, `pane/command.ts:98`, `pane/session.ts:625,871-929`). Opening `codex` or `agy` with `pane` returns `pane_unsupported` immediately at `open` (never an unseen stall); ACP is stdio-only (`N/A` for panes).
3. **Mode C — Hand-Opened and Observed (`origin !== 'pane'`, Local `executors.local` vs. Remote `aio-exec`)**:
   - **Identical code path on Local and Remote**: `observe-claude`, `observe-codex`, `observe-agy` (`packages/executor/src/observe/instances.ts:19,66-103`) multiplex through `harness/remote/src/observe.ts:33-47` -> `Lane.openRequest` (`answerPath`, `packages/session/src/lane.ts`).
   - **Critical sub-distinction**:
     - **C1 — Observed inside `herdr`** (`observe.input: 'pane'`, default at `config.ts:454`, + host feature `respond`): applies to **bound/adopted sessions** (including resumed CLIs like `claude --resume`, `codex resume`, `agy` once bound; brand-new hand-opened CLIs before any transcript/session-id exists remain `bound: false` in `aio observe`, `discover.ts:680-750`, and are not adopted into `ObserveSession` until bound). Once bound, the executor can read visible lines and press validated keys (`OV-4`, `OV-5`), declaring `input: 'pane'`, `answers: 'screen'`, `interrupt: 'keys'` (`observe/session.ts:790-793`). Every confirmation on a bound C1 session must reach `request` or `terminal` (**zero `unseen`**).
     - **C2 — Observed outside `herdr`** (iTerm2 / Terminal / tmux / ssh, or `observe.input: 'none'`): no screen-reading or key-sending primitive exists (`OV-3`, `OV-9`). The session explicitly declares `input: 'none', answers: 'none', interrupt: 'none'` (strictly read-only transcript tail). For `agy` outside `herdr`, `discover.ts:740-741` explicitly refuses adoption (`no session id outside herdr`). Prompts in C2 are inherently `terminal` (impossible to detect or answer remotely without a multiplexer screen API).

---

## 2. Full Confirmation Matrix (Current State -> Target State)

Notation in each cell: **`Current -> Target`** (using `policy`, `request`, `terminal`, `unseen`, or `N/A` / `unsupported` where the harness/mode cannot open). Local and Remote are identical unless noted with `(L / R)`.

### 2.1 Mode A — Launched Headless (Local / Remote)

| # | Confirmation Kind | Claude Code (`claude-code`) | Codex (`codex` app-server) | Antigravity (`agy` via `agy acp`) | ACP (`harness/acp`) |
|---|---|---|---|---|---|
| 1 | **Folder trust at start** | `policy` -> `policy` (SDK skips TUI trust) | `policy` -> `policy` (app-server RPC) | `policy` (L) / `unsupported` (R) -> `policy` (L/R via Part 4) | `policy` (L) / `unsupported` (R) -> `policy` (L/R via Part 4) |
| 2 | **First-run / launch onboarding** (theme, security notes, bypass warning, custom API key) | `policy` -> `policy` (`allowDangerouslySkipPermissions` at `adapter.ts:635`; SDK skips onboarding) | `policy` -> `policy` (app-server skips TUI onboarding) | `policy` (L) / `unsupported` (R) -> `policy` (L/R) | `policy` (L) / `unsupported` (R) -> `policy` (L/R) |
| 3 | **File access** (read outside workspace) | `request` -> `request` (`canUseTool` `tool_approval`, `blockedPath` -> `elevated`, `tools.ts:205`) | `request` -> `request` (`item/permissions` / `commandExecution`, `approvals.ts:81-132`) | `request` (L) / `unsupported` (R) -> `request` (L/R; `read` + `defaultDeny` -> `high`) | `request` (L) / `unsupported` (R) -> `request` (L/R; `map.ts:163-172`, `session.ts:813`) |
| 4 | **Shell / bash command** | `request` -> `request` (`tool_approval`, `{ writes, elevated, network? }` -> `high`, `tools.ts:195-200`) | `request` -> `request` (`commandExecution`, `{ elevated }` + `defaultDeny` -> `high`, `approvals.ts:81-94`) | `request` (L) / `unsupported` (R) -> `request` (L/R; `execute` -> `high`) | `request` (L) / `unsupported` (R) -> `request` (L/R; `map.ts:168`) |
| 5 | **File edit / create / delete / patch** (in & out of workspace) | `request` -> `request` (`file_change`, `{ writes, elevated?: !!blockedPath }`, diff preview, `tools.ts:166-206`) | `request` -> `request` (`file_change`, `{ writes, elevated?: !!grantRoot }`, `approvals.ts:96-107`) | `request` (L) / `unsupported` (R) -> `request` (L/R; `file_change`, `{ writes }`) | `request` (L) / `unsupported` (R) -> `request` (L/R; `map.ts:163-169`) |
| 6 | **Tool call** (MCP / generic tool) | `request` -> `request` (`tool_approval`, `mcp__*` -> `{ network }`, unknown -> `{ writes }`, `tools.ts:203-204`) | `request` -> `request` (`permissions` / `elicitation`, `approvals.ts:108-163`) | `request` (L) / `unsupported` (R) -> `request` (L/R; `kind: 'other'` + `defaultDeny` -> `high`) | `request` (L) / `unsupported` (R) -> `request` (L/R; `session.ts:789-819`) |
| 7 | **URL fetch / browse** | `request` -> `request` (`WebFetch`/`WebSearch` -> `{ network }`, `tools.ts:202`) | `request` -> `request` (`networkApprovalContext` -> `{ network, elevated }`, `approvals.ts:88`) | `request` (L) / `unsupported` (R) -> `request` (L/R; `fetch` -> `{ network }` + `defaultDeny` -> `high`) | `request` (L) / `unsupported` (R) -> `request` (L/R; `map.ts:170`) |
| 8 | **Sandbox bypass / elevation / escalation** | `policy` / `request` -> `policy` (bypass profile) / `request` (`elevated: true`) | `request` -> `request` (`permissions` / `commandExecution` `elevated: true` -> `high`) | `request` (L) / `unsupported` (R) -> `request` (L/R; `execute` `elevated: true`) | `request` (L) / `unsupported` (R) -> `request` (L/R; `map.ts:168`) |
| 9 | **Login expired / login method / auth 401** | `terminal` -> `terminal` (SDK fails turn with auth error; never stalls; surfaced in `attention` `LN-11`; re-login requires local machine CLI) | `terminal` -> `terminal` (unimplemented auth-refresh RPC returns `-32601` at `codex/src/session.ts:655`; turn fails cleanly; re-login requires `codex login` on machine) | `policy` (static `authMethod`) / `terminal` on expiry -> `policy` / `terminal` (surfaced via turn failure + `attention`) | `policy` (`harness.ts:274`) / `terminal` on expiry -> `policy` / `terminal` (browser/secret sign-in cannot be driven over headless RPC) |
| 10 | **Survey / feedback / update prompt** | `policy` -> `policy` (none in SDK) | `policy` -> `policy` (none in app-server) | `policy` -> `policy` (none in ACP) | `policy` -> `policy` (none in ACP) |
| 11 | **Question to the user** | `request` -> `request` (`AskUserQuestion` -> `question`, multi-select, `secret`, `defaultAnswer`, `claude-code/src/session.ts:463-527`) | `request` -> `request` (`item/tool/requestUserInput` -> `question`, `isSecret`, `approvals.ts:133-150`) | `request` (L) / `unsupported` (R) -> `request` (L/R; `elicitation/create` `form` -> `question`) | `request` (`form`) / declined (`url` at `acp/src/session.ts:826`) -> `request` (`form` -> `question`; `url` -> `elicitation` with `allowedDecisions: ['allow_once', 'deny']`, `risk: { network: true }`, `defaultDeny: true` -> `high` under `RQ-6` in Part 4) |
| 12 | **Plan approval** (`ExitPlanMode`, plan review) | `request` -> `request` (`ExitPlanMode` -> `tool_approval`, up to 32 KiB plan `inputPreview`, `tools.ts:161`) | `request` -> `request` (via `requestUserInput` / text) | `request` (L) / `unsupported` (R) -> `request` (L/R; `planMode` + `request_permission`) | `request` (L) / `unsupported` (R) -> `request` (L/R; `flavors.ts:52`) |
| 13 | **"Continue?" / retry / error recovery** | `policy` -> `policy` (SDK retries emit `notice` `api_retry`/`rate_limited` or fail turn; never stalls) | `policy` -> `policy` (retry notices / turn failure; never stalls) | `policy` -> `policy` (RPC error -> `turn.completed failed`) | `policy` -> `policy` (RPC error -> `turn.completed failed`) |
| 14 | **Unrecognized menu / server request** | `request` -> `request` (unknown `canUseTool` tool -> `tool_approval`, `{ writes: true }` -> `high`) | `policy` -> `policy` (unknown server request answered `-32601`, `HC-9`; never hangs) | `request` -> `request` (unknown `request_permission` kind -> `defaultDeny: true` -> `high`) | `request` -> `request` (unknown `request_permission` kind -> `defaultDeny: true` -> `high`) |

> **Note on `agy` headless compatibility**: Live `initialize` probing of `Antigravity ACP Server 1.5.26` showed `protocolVersion: 1` and `loadSession: true`, with `systemPrompt.append` advertised under `agentCapabilities._meta.antigravity.systemPrompt.append` rather than top-level `sessionCapabilities.systemPrompt` (today `harness/acp/src/harness.ts:324` throws when `args.instructions` is non-empty). Because only `initialize` (not `session/new`) has been probed so far, Part 4 must run a live `session/new` probe against `agy acp` in a scratch directory before implementing `agyFlavor` to verify the exact `systemPrompt` wire field shape and `availableModes` IDs (so `restrictedMode` and `planMode` match real IDs rather than failing closed at `harness/acp/src/session.ts:461-464`).

---

### 2.2 Mode B — Launched in a Pane (`origin: 'pane'`, Local `executors.local` & Remote `aio-exec` — identical path)

> Today `pane.kinds` is `['claude-code']` (`packages/executor/src/config.ts:99,420`, `bindings.ts:2030`). Codex and `agy` return `pane_unsupported` at `open` (never silently stalled). Because `PaneSession` already shares `readScreen` / `readMenu` / `PaneCards` parameterized by `ScreenKind`, all target behaviors below apply to Claude Code immediately and are ready for Codex/`agy` when `pane.kinds` expands (see §8). ACP is stdio-only (`N/A`).

| # | Confirmation Kind | Claude Code (`origin: 'pane'`, L/R) | Codex / `agy` (`origin: 'pane'`, L/R) | Evidence & Exact Code Locations |
|---|---|---|---|---|
| 1 | **Folder trust at start** | `policy` -> `policy` (auto-answered via `readTrustMenu` + `answerLaunchPrompt`, `pane/session.ts:992-1017`; fix `!this.waiting` bug when a prior startup screen ran) | `unsupported` (`pane_unsupported`) today; screen parser & `LaunchAutoPolicy` ready (`codex-folder-trust`, `agy-folder-trust`) | `claude-folder-trust`, `codex-folder-trust`, `agy-folder-trust`; `observe/cards.ts:187-212`, `pane/session.ts:992-1017` |
| 2 | **First-run / launch onboarding** (theme, security notes, bypass warning, custom API key) | **Theme & security notes**: `unseen` (until 30s `startTimeoutMs` -> `terminal`) -> **`policy`** (auto-press default Enter on `origin: 'pane'`; `readUnnumberedMenu` handles `✔ ` checkmark column offset, fenced `╌╌╌` preview block, and `Syntax theme:` / `ctrl+t` footer; `readContinuePrompt` emits `allowDeny: false` and rejects menu/login/idle screens).<br>**Bypass warning**: `request` (broken URL title, `low` risk) -> **`policy`** iff profile requested `bypassPermissions` (`!isolatedPosture`), else **`request`** (`elevated: true` -> `high`).<br>**Custom API key**: `request` (`low` risk) -> **`policy`** iff agents-io injected non-empty `ANTHROPIC_API_KEY` via `inst.env`/`modelEnv` without `modelUnset` clearing it, else **`request`** (`elevated: true` -> `high`). | `unsupported` today; shared `LaunchAutoPolicy` + `readContinuePrompt` ready | `claude-first-run-theme` (`screen: 'unknown'`), `claude-security-notes` (`screen: 'unknown'`), `claude-bypass-warning` (title is doc URL), `claude-api-key-approval`; `observe/screen.ts:35-44,919-993` |
| 3 | **File access** (read outside workspace) | `request` (BUG: `claude-read-outside` misclassified as `question`, `risk: {}` `low`) -> **`request`** (`tool_approval`, `allow_once`/`allow_session`/`deny`, `elevated: true` -> `high`) | `unsupported` today; shared `ScreenGrammar` ready | `claude-read-outside`; `observe/screen.ts:392,525-548`, `observe/cards.ts:114-116,138` |
| 4 | **Shell / bash command** | `request` (BUG: `claude-bash-command` misclassified as `question`, `risk: {}` `low`; even as `permission`, `cardBody` emits `low` risk!) -> **`request`** (`tool_approval`, `allow_once`/`deny`, persistent path rule `held: 'persists'`, auto mode `held: 'mode'`, `{ writes: true, elevated: true }` -> `high`) | `unsupported` today; shared `ScreenGrammar` ready | `claude-bash-command`; `observe/screen.ts:392,531-548`, `observe/cards.ts:114-116,138` |
| 5 | **File edit / create / delete / patch** | `request` (`file_change`, `medium`; outside-workspace omits `elevated`) -> **`request`** (`file_change`, `{ writes: true, elevated?: outsideWorkspace }` -> `medium` in-workspace / `high` outside; `PaneCards`/`cardBody` receive session `cwd` for `../` and normalized `cwd`-prefix check) | `unsupported` today; shared `ScreenGrammar` + `cwd` check ready | `claude-create-file`, `claude-create-file-outside`; `observe/screen.ts:402,440,546`, `observe/cards.ts:115` |
| 6 | **Tool call** (MCP / generic tool) | `request` (`low` risk) -> **`request`** (`tool_approval` with `defaultDeny: true` -> `high` fail-closed under `RQ-6`; `network: true` for MCP/web cues) | `unsupported` today; shared `ScreenGrammar` ready | `observe/cards.ts:114-138`, `packages/protocol/src/requests.ts:202-229` |
| 7 | **URL fetch / browse** | `request` (`network` omitted -> `low`) -> **`request`** (`tool_approval`, `risk: { network: true }`, `defaultDeny: true` -> `high`) | `unsupported` today; shared `ScreenGrammar` ready | `observe/cards.ts:114-116` |
| 8 | **Sandbox bypass / elevation** | `request` (`elevated` never set for Claude -> `low`) -> **`policy`** (bypass warning iff profile is `bypassPermissions`) / **`request`** (`elevated: true` -> `high`) | `unsupported` today; shared `ScreenGrammar` ready | `claude-bypass-warning`; `observe/screen.ts:548`, `observe/cards.ts:116` |
| 9 | **Login expired / login method / auth 401** | `request` (garbled ASCII-art header) -> step 2 OAuth **`unseen`** (until 30s timeout) -> **`terminal`** (parsed inside `readNumberedMenu` with `promptClass: 'login'` and handled inside `PaneCards`/`cardBody` as a choiceless `allowedDecisions: []` request tracked by `fp` across startup & runtime, with `where` + `OpenRequest.machine` and ASCII-art/dot-divider lines stripped; never falls through to `readContinuePrompt`; never auto-answered; reason: browser OAuth / secret credential entry cannot run over `PANE_KEYS`, `OV-10`). Mid-session 401 retries (`working`) then fails cleanly. | `unsupported` today; shared `promptClass: 'login'` parser + `PaneCards` choiceless handling ready (`codex-login-method`) | `claude-login-method`, `claude-api-401-retry`; `observe/screen.ts:512-519,1025-1063`, `observe/cards.ts:136,321-330`, `pane/session.ts:1019-1043` |
| 10 | **Survey / feedback / update prompt** | Passive footer (`claude-idle-update-footer`): `policy` (stays `idle`) -> `policy`. Interactive update/survey menu: `unseen` (if unparseable) -> **`request`** (or `policy` skip on `origin: 'pane'` launch) / **`terminal`** | `unsupported` today | `claude-idle-update-footer`, `claude-denied` |
| 11 | **Question to the user** (`AskUserQuestion`) | **CRITICAL BUG**: `claude-question` -> `menu: null, screen: 'dialog'` (`terminal` only if `herdr` says `blocked`, else **`unseen`** because `pane/session.ts:1076` ignores `hasUnrecognizedDialog`!) -> **`request`** for single-select (allow horizontal `RULE` between options; mark `Chat about this` as `held: 'free_text'`); **`terminal`** (immediate, with where) for checkbox multi-select (`☐` requires `space`, outside `PANE_KEYS`, `OV-10`) | `unsupported` today; shared `readNumberedMenu` ready | `claude-question`; `observe/screen.ts:488`, `pane/session.ts:1076-1099` |
| 12 | **Plan approval** (`ExitPlanMode`) | `request` (`claude-plan-exit` parses as `question`) -> **`request`** (`permission`, `defaultDeny: true` -> `'high'` risk under `RQ-6`; narrowly scoped `OV-5` exception in `docs/INVARIANTS.md` allowing `allow_once` ONLY on `Exit plan mode?` + `switch to default (ask each time)` / `manually approve`; `held: 'mode'` for all mode-broadening options like `auto-accept` / `auto mode` / `bypass`. Caveat: terminal capture only sees the bottom 40 lines, so scrolled-off plan text must be reviewed in transcript/console.) | `unsupported` today | `claude-plan-exit`; `observe/screen.ts:398,531-548`, `docs/INVARIANTS.md:1370` |
| 13 | **"Continue?" / retry / error recovery** | `claude-api-401-retry` (`working`) & `claude-api-529-error` (`idle`): non-blocking -> `policy`. Interactive `Press Enter to continue…` / retry prompt: `unseen` -> **`request`** (`readContinuePrompt` / `readMenu`) or **`terminal`** | `unsupported` today | `claude-api-401-retry`, `claude-api-529-error`, `claude-security-notes` |
| 14 | **Unrecognized menu / screen dialog** | **`unseen`** when `herdr` does not report `blocked` (`pane/session.ts:1076` only calls `cards.poll(this.herdrBlocked)` and ignores `hasUnrecognizedDialog`!) -> **`request`** for any structured menu (unknown question fallback), **`terminal`** for any unparseable dialog (unified `ScreenWatch` polls whenever `inputPane()` is available, including startup and idle cadence, and promotes `hasUnrecognizedDialog` to choiceless request with `where` + `OpenRequest.machine` + bounded excerpt `OV-10`) | `unsupported` today; unified `ScreenWatch` applies to all `ScreenKind`s | `pane/session.ts:1076-1099`, `observe/cards.ts:321-330` |

---

### 2.3 Mode C — Hand-Opened and Observed (`origin !== 'pane'`, Local `executors.local` & Remote `aio-exec` — identical path)

#### C1: Observed inside `herdr` (`observe.input: 'pane'`, host feature `respond` — bound/adopted sessions)

> Scope note: Mode C1 rows (especially Rows 1–2) apply to **bound/adopted sessions** (including resumed sessions such as `claude --resume`, `codex resume`, and bound `agy` panes). Brand-new hand-opened CLIs before any transcript/session-id exists remain `bound: false` in `aio observe` (`discover.ts:680-750`) and are not adopted into `ObserveSession` until bound.

| # | Confirmation Kind | Claude Code (`observe-claude`, L/R) | Codex (`observe-codex`, L/R) | Antigravity (`observe-agy`, L/R) |
|---|---|---|---|---|
| 1 | **Folder trust at start** (bound/resumed) | `request` (if `herdr` says `blocked`, else **`unseen`**) -> **`request`** (`ScreenWatch` polls `PaneCards` on an idle cadence whenever `inputPane()` is available, regardless of `herdr.detected` or `turnOpen`) | `request` (if `herdr` says `blocked`, else **`unseen`**) -> **`request`** (`codex-folder-trust`, `trust: true`, `denyKey: 'option'`) | `request` (if `herdr` says `blocked`, else **`unseen`**) -> **`request`** (`agy-folder-trust`, `trust: true`, `denyKey: 'option'`) |
| 2 | **First-run / launch onboarding** (bound/resumed) | Theme & security notes: **`unseen`** (`screen: 'unknown'`) -> **`request`** (theme picker via updated `readUnnumberedMenu`; security notes 1-option `readContinuePrompt` with `allowDeny: false` -> `allowedDecisions: ['answer']` only). Bypass warning & custom API key: `request` (`low` risk, URL title) -> **`request`** (`elevated: true` -> `high`, clean title; NEVER auto-answered on hand-opened sessions!) | Any numbered onboarding menu: `request` -> **`request`**; single-action continue: `unseen` -> **`request`** (`allowDeny: false`, `allowedDecisions: ['answer']`); unknown onboarding overlay -> **`terminal`** (with `where` + `OpenRequest.machine`) | Start notice (`esc to dismiss`): `terminal` -> **`request`** (dismiss-only card: `allowedDecisions: ['deny']`, `denyKey: 'escape'`, pressing `escape`). Unknown onboarding -> **`terminal`** |
| 3 | **File access** (read outside workspace) | `request` (BUG: `claude-read-outside` -> `question`, `low` risk) -> **`request`** (`tool_approval`, `elevated: true` -> `high`) | `request` (unverified real capture, `low` risk) -> **`request`** (`tool_approval`, fail-closed `RQ-6` risk) | `policy` in `auto`/`accept-edits` (`agy-file-access` auto-ran without prompting); when prompted -> **`request`** (`tool_approval`, fail-closed `RQ-6` risk) |
| 4 | **Shell / bash command** | `request` (BUG: `claude-bash-command` -> `question`, `low` risk) -> **`request`** (`tool_approval`, `{ writes: true, elevated: true }` -> `high`) | `request` (BUG: `codex-shell-approval` omits `elevated`, `cardBody` -> `low` risk!) -> **`request`** (`tool_approval`, `{ writes: true, elevated: true }` -> `high`) | `policy` in `auto`/`accept-edits` (`agy-command` auto-executed); when prompted (`Run this command?`) -> **`request`** (`tool_approval`, `{ writes: true, elevated: true }` -> `high`) |
| 5 | **File edit / create / delete / patch** | `request` (`medium`; outside-workspace omits `elevated`) -> **`request`** (`file_change`, `medium` in-workspace / `high` outside via `cwd` check passed into `PaneCards`/`cardBody`) | `request` (`codex-patch-approval`: mangled header `1 +hi`, omits `elevated`) -> **`request`** (`file_change`, clean header/preview, `elevated: true` when `Destination:` resolves outside session `cwd` -> `high`) | `policy` in `auto` (`agy-create-outside` auto-created); when prompted (`AGY_WRITE_FILE`) -> **`request`** (`file_change`, `{ writes: true, elevated? }`) |
| 6 | **Tool call** (MCP / generic tool) | `request` (`low` risk) -> **`request`** (`tool_approval`, fail-closed `defaultDeny: true` -> `high`) | `request` (`low` risk) -> **`request`** (`tool_approval`, fail-closed `defaultDeny: true` -> `high`) | `request` (`low` risk) -> **`request`** (`tool_approval`, fail-closed `defaultDeny: true` -> `high`) |
| 7 | **URL fetch / browse** | `request` (`network` omitted -> `low`) -> **`request`** (`tool_approval`, `{ network: true }`, `defaultDeny: true` -> `high`) | `request` (`network` omitted -> `low`) -> **`request`** (`tool_approval`, `{ network: true }`, `defaultDeny: true` -> `high`) | `policy` in `auto` (`agy-url` auto-ran); when prompted (`Allow access to this URL`) -> **`request`** (`{ network: true }`, `defaultDeny: true` -> `high`) |
| 8 | **Sandbox bypass / elevation** | `request` (`elevated` omitted -> `low`) -> **`request`** (`elevated: true` -> `high`) | `request` (BUG: `codex-shell-approval` `outside the sandbox` misses `CODEX_ELEVATED` -> `low`) -> **`request`** (`elevated: true` -> `high`) | `policy` in `auto`; when prompted (`AGY_ELEVATED`) -> **`request`** (`elevated: true` -> `high`) |
| 9 | **Login expired / login method / auth 401** | `request` (ASCII-art header) -> step 2 **`unseen`** -> **`terminal`** (`promptClass: 'login'` handled inside `PaneCards`/`cardBody` as choiceless `allowedDecisions: []` tracked by `fp`, with `where` + `OpenRequest.machine` and ASCII-art/dot-divider stripped; OAuth/secret entry impossible remotely, `OV-10`). Mid-session 401 retries (`working`) -> `idle`. | `request` (`codex-login-method`, dead-end on step 2 OAuth/API key) -> **`terminal`** (parsed inside `readNumberedMenu` with `promptClass: 'login'`, never falling through to `readContinuePrompt`; `PaneCards`/`cardBody` emits choiceless `allowedDecisions: []` with `where` + `OpenRequest.machine`; `OV-10`). | **`unseen`** -> **`terminal`** (login / unrecognized dialog surfaced via idle-cadence `ScreenWatch` with `where` + `OpenRequest.machine`) |
| 10 | **Survey / feedback / update prompt** | Passive footer (`claude-idle-update-footer`): `idle` (`policy`). Interactive update menu -> **`request`** | **CRITICAL BUG**: `codex-update-prompt` passive top box -> `screen: 'unknown'` (blocks all input!) -> **`idle`** (`policy`, non-blocking once `findCodexBox` handles `────` rules). Interactive update menu -> **`request`** | CLI feedback survey (`isFeedbackPrompt`): **`policy`** (intentionally suppressed when idle per `OV-5`/`OV-10` to avoid spam; if a host `startTurn` arrives while it hides the input box, `PaneInput.blockedWhy` refuses with `agent_blocked` naming the survey & `where` instead of opaque `"does not show the input prompt"`) |
| 11 | **Question to the user** | **CRITICAL BUG**: `claude-question` -> `menu: null, screen: 'dialog'` (**`unseen`** unless `herdr` says `blocked` because `observe/session.ts:985` excludes `claude-code`!) -> **`request`** (single-select); **`terminal`** (checkbox multi-select, `OV-10`) | **CRITICAL BUG**: `codex-question` -> `screen: 'working', menu: null` (**`unseen`**!) -> **`request`** (single-select, fix `CODEX_WORKING` veto on dialog footer); **`terminal`** (checkbox multi-select, `OV-10`) | `request` (`agy-question` works today!) -> **`request`** (single-select); **`terminal`** (checkbox multi-select, `OV-10`) |
| 12 | **Plan approval** (`ExitPlanMode`) | `request` (`claude-plan-exit`) -> **`request`** (`permission`, `defaultDeny: true` -> `'high'` risk; narrowly scoped `OV-5` exception for `Exit plan mode?` + `switch to default (ask each time)` / `manually approve`; `held: 'mode'` for mode-broadening options; scrolled-off plan-body caveat applies) | `request` (via `readCodexMenu`) -> **`request`** | `request` (via `readAgyMenu`) -> **`request`** |
| 13 | **"Continue?" / retry / error recovery** | `claude-api-401-retry` (`working`) / `claude-api-529-error` (`idle`) -> non-blocking; interactive continue/retry -> **`request`** (`readContinuePrompt` with `allowDeny: false` / `readMenu`) or **`terminal`** | Interactive continue/retry -> **`request`** (`allowDeny: false`) or **`terminal`** | Interactive continue/retry -> **`request`** (`allowDeny: false`) or **`terminal`** |
| 14 | **Unrecognized menu / screen dialog** | **`unseen`** when `herdr` misses `blocked` (`observe/session.ts:985,1033` only watches `agy`/`codex`!) -> **`request`** (any structured menu) / **`terminal`** (any unparseable dialog via unified `ScreenWatch` polling whenever `inputPane()` is available, with `where` + `OpenRequest.machine` + bounded excerpt `OV-10`) | **`unseen`** when `CODEX_WORKING` misfires (`codex-question`) -> **`request`** (any structured menu) / **`terminal`** (any unparseable dialog, with `where` + `OpenRequest.machine` + bounded excerpt) | `terminal` (already watched via `hasUnrecognizedDialog`) -> **`request`** (any structured menu) / **`terminal`** (unparseable dialog, with `where` + `OpenRequest.machine` + bounded excerpt) |

#### C2: Observed outside `herdr` (iTerm2 / Terminal / tmux / ssh, or `observe.input: 'none'`)

- **Claude Code & Codex**: **All 14 confirmation kinds** are `terminal` (impossible to inspect or answer remotely: `OV-3` / `OV-9` forbids scraping arbitrary terminal emulators or injecting TTY ioctls, and `sessions/<pid>.json` reports only `busy`/`shell`/`idle`, never `blocked`). Every adopted C2 session declares `input: 'none', answers: 'none', interrupt: 'none', note: 'read only: <where>; type in its terminal'` (`observe/session.ts:300-313`).
- **`agy`**: Outside `herdr`, `discover.ts:740-741` explicitly refuses adoption (`agy outside herdr has no session id: run agy inside a herdr pane...`) — never silently adopted or stalled.
- **ACP**: `N/A` (protocol-driven, not a hand-opened TUI).

### 2.4 Summary of Cells That Stay `terminal` (and Why Remote Answer Is Impossible)

Only four categories stay `terminal` in Target State (all surfaced immediately with `where` + `OpenRequest.machine` on CLI/console/API + bounded excerpt — or `attention` `LN-11` for headless auth failures — never `unseen`):

1. **Interactive sign-in / OAuth / device-code / API-key entry** (Row 9 on terminal UIs & expired headless sessions): opens local browser callbacks, displays one-time device codes, or prompts for secret credentials that cannot be driven via `PANE_KEYS` (`enter`/`escape`/`up`/`down`) and must never transit unencrypted screen scrapes (`OV-10`).
2. **Multi-select checkbox menus (`☐`) and free-text terminal fields (`held: 'free_text'`)** (Row 11 / `heldOptions`): require `space` toggling, arbitrary text entry inside a modal sub-widget, or `tab` note editors that `PANE_KEYS` deliberately excludes to prevent raw keystroke passthrough (`OV-10`). Note that standard options on the same menu remain remotely answerable while only `free_text` / `persists` / `mode`-broadening options are held.
3. **Unparseable / novel screen overlays** (Row 14 when `readMenu` returns `undefined` and `readScreen` returns `'dialog'`): when a harness renders a bespoke interactive widget without a selectable cursor list, pressing blind keys violates `OV-5`. Surfacing the bounded excerpt + exact location lets the owner act immediately at the terminal.
4. **Hand-opened sessions outside `herdr` (Mode C2)**: agents-io has no multiplexer screen/key API (`OV-3`, `OV-9`).

---

## 3. Decision 56 Composition & Simplification

Every piece of this design composes directly on existing general capabilities — **zero new event types, zero new wire frames, zero new resolver kinds, zero new config knobs, and zero harness brand names in `packages/kernel` or `packages/session`**.

### 3.1 Capability Composition Map

| What We Need | Existing General Capability Composed From | New Mechanism Needed? |
|---|---|---|
| Surface every parseable confirmation & unknown menu from every surface | `request.opened` / `request.resolved` (`packages/protocol/src/events.ts:580-628`), `RequestKind` (`tool_approval` \| `file_change` \| `permissions` \| `question` \| `elicitation`), `PaneCards` (`packages/executor/src/observe/cards.ts`), `Lane.openRequest` (`answerPath`, `packages/session/src/lane.ts`) | **None.** |
| Surface unanswerable prompts ("needs you at the terminal" + where) | Choiceless `request.opened` (`allowedDecisions: []`) — emitted directly by `PaneCards`/`cardBody` when `menu.promptClass === 'login'` (tracked by `fp` across all modes, `respond` rejects with `decision_unavailable`) and by `ScreenWatch` for `hasUnrecognizedDialog` + `extractUnrecognizedPrompt` (`OV-10`, stripping ASCII-art/dot-divider lines) + `OpenRequest.machine` (surfaced on CLI `requests.list`/console/API; channel/feed cards in `compositor.ts` / `feed-deliverer.ts:2286` show `where`) + `Where` (`workspaceLabel`, `tabLabel`, `pane`, `terminal`, populated by `discover.ts:870-881` and `pane/herdr.ts` in Part 2) + `attention` (`LN-11`) + `RequestWaitStore` reminders / `io.rules` (`RQ-7`, `#157`) | **None.** Include `workspaceLabel`/`tabLabel` in `whereLine`, `PaneHerdr` (`pane/herdr.ts`), and `paneWhere` formatting. |
| Fail-closed risk parity between terminal cards and headless approvals | `classifyRequestRisk` (`packages/protocol/src/requests.ts:202-229`, `RQ-6`) + `request.opened.risk` (`writes`, `network`, `elevated`) + `defaultDeny` | **None.** Fix `cardBody` (`observe/cards.ts:114-138`) to populate `writes`/`network`/`elevated`/`defaultDeny` accurately (matching headless `tools.ts` / `approvals.ts`), passing session `cwd` into `PaneCards` -> `readMenu`/`cardBody` for outside-workspace `file_change` detection (`../` and normalized `cwd`-prefix check). A pane card arms expiry as any request (decision 68); at expiry its turn is parked through the pane's interrupt, never auto-denied, so `defaultDeny: true` enforces the `RQ-6` risk floor without pressing a fake deny in a terminal. |
| Remote answering for headless & terminal sessions (local & remote) | `command { type: 'resolve' }` -> `HX-11` `respond.driven` (`harness/remote/src/session.ts:409-464`, `packages/executor/src/bindings.ts:1821-1870`, `harness/remote/src/filter.ts`) for headless; `respond` + `PaneCards.respond` + `Journal` pre-bind key fsync (`OV-5`) for pane/observe | **None.** Add `PaneMenu.allowDeny?: boolean` (`false` on 1-option `readContinuePrompt` so `cardBody` emits `allowedDecisions: ['answer']` only, no fake Escape button). |
| Launch-time prompt auto-answering (folder trust, bypass warning, injected API key, cosmetic onboarding) | `Journal` key fsync (`OV-5`) + `PaneCards` cursor walk (`answerTrustPrompt` generalized to `answerLaunchPrompt`) + `PaneMenu.promptClass` set once in `readMenu` + resolved launch profile (`ClaudeProfile`, `isolatedPosture`, `inst.env`/`modelEnv`/`modelUnset`) | **None in protocol/kernel.** One ~15-line pure `LaunchAutoPolicy` predicate over `(menu: PaneMenu, launchCtx)` inside `packages/executor/src/pane/` derived strictly from existing launch settings (zero new config keys, zero parallel screen parsers). |
| Headless `agy` (local & remote) and ACP URL elicitation (Part 4) | Existing `harness/acp` + `AcpFlavor` (`harness/acp/src/flavors.ts`) + existing `kind: 'elicitation'` (same shape as Codex `approvals.ts:151-163`, advertising `{ form: {}, url: {} }`, `allow_once` -> `accept`, `risk: { network: true }` + `defaultDeny: true` -> `'high'` risk at `requests.ts:216`) + existing executor `KINDS` registry (`packages/executor/src/config.ts:148-152`) | **None.** One `agyFlavor` entry in `harness/acp/src/flavors.ts` (after live `session/new` probe) + one `acp` entry in executor `KINDS` + removing top-level `import.meta.url` from `harness/acp/src/harness.ts:97` for single-file binary compatibility (`single-file.local.test.ts`). |
| Catching dialogs across all terminal harnesses even when `herdr` misses `blocked` | Existing `PaneCards.poll(watch)` + `hasUnrecognizedDialog` (`observe/cards.ts:263,289-335`) | **One small internal consolidation**: extract duplicated watch/blocked state from `observe/session.ts` and `pane/session.ts` into a shared `ScreenWatch` helper (`packages/executor/src/observe/watch.ts`) that polls `PaneCards` on an idle cadence whenever `inputPane()` is available (regardless of `herdr.detected` or `turnOpen`) across all `ScreenKind`s (zero harness-name branching). |

### 3.2 Redundant / Special-Case Code Removed or Consolidated

1. **Consolidate 3 copy-pasted numbered-menu parsers in `packages/executor/src/observe/screen.ts`**:
   - **Remove** the three separate numbered-menu walkers (`readClaudeNumberedMenu` `:455-549`, `readAgyNumberedMenu` `:562-720`, `readCodexMenu` `:723-912`, ~450 LOC total of near-identical bottom-up `1..N` scans, indent-description loops, footer bounds checks, role counting, and fingerprinting).
   - **Replace** with **one** table-driven `readNumberedMenu(raw, lines, grammar, opts?)` parameterized by a compact `ScreenGrammar` record per `ScreenKind` that tags `PaneMenu.promptClass?: 'trust' | 'login' | 'cosmetic' | 'bypass_warning' | 'api_key'` in a single pass (zero parallel launch-prompt parser), parses login menus directly inside `readNumberedMenu` (never falling through to `readContinuePrompt`), and strips block-element ASCII-art (`[\u2591\u2592\u2593\u2588\u2584\u2580]+`) and dot-divider lines (`^\.{8,}`) from both `readNumberedMenu` headers and `extractUnrecognizedPrompt`. Extend `readUnnumberedMenu` to all 3 `ScreenKind`s — adding checkmark column offset (`[✔✓]\s+`), bounded fenced preview blocks (`╌╌╌` / `───`), and Claude's `Syntax theme:` / `ctrl+t` footer — and add a ~25-line shared `readContinuePrompt` (`allowDeny: false`) that explicitly rejects any screen with a cursor/numbered menu line, idle input box/footer, or login/auth cues.
   - **Expected net delta in `screen.ts`**: **~200–250 LOC removed**, eliminating the class of bugs where a fix lands in one harness's parser (e.g., `agy`'s `esc to cancel` ordering) and is forgotten in another (e.g., Codex's `esc to interrupt`).
2. **Remove harness-name special cases and duplicated blocked-request state in `observe/session.ts` and `pane/session.ts`**:
   - **Remove** `this.o.kind === 'agy' || this.o.kind === 'codex'` special-case branches in `observe/session.ts:985,987,1033` and the divergent blocked-watch block in `pane/session.ts:1076-1099`.
   - **Replace** with one shared `ScreenWatch` helper (`packages/executor/src/observe/watch.ts`) used identically by `ObserveSession` and `PaneSession`, polling `PaneCards` on an idle cadence whenever `inputPane()` is available (regardless of `herdr.detected` or `turnOpen`).
   - **Expected net delta**: **~80–110 LOC removed** of duplicated state/grace/id-minting logic.
3. **Replace trust-only `answerTrustPrompt` (`observe/cards.ts:187-212`) + `pane/session.ts:992-1017`**:
   - Add one general `answerLaunchPrompt` covering all policy-implied launch prompts using the same `OV-5` per-key journaled cursor walk. In Part 1, keep `answerTrustPrompt` as a thin exported wrapper delegating to `answerLaunchPrompt` so `pnpm build` stays green while `pane/session.ts:22,1000` is still untouched; remove the wrapper in Part 2 when `pane/session.ts` migrates.
4. **Explicit non-removal note**: `ClaudeTuiHarness` (`harness/claude-code/src/tui.ts`) is still actively used by `aio tui` takeover (`harness/claude-code/src/takeover.ts:9,106,121`); it is **not** dead code and is left untouched.

---

## 4. Launch-Time Prompt Policy & Pre-First-Input Protection

### 4.1 What Happens to Every Launch-Time Prompt

When agents-io starts a terminal session (`origin: 'pane'`, `!this.followed`), `readMenu(kind, raw)` sets `PaneMenu.promptClass?: 'trust' | 'login' | 'cosmetic' | 'bypass_warning' | 'api_key'` in its single parse pass (zero parallel parser). A ~15-line pure `LaunchAutoPolicy(menu, launchCtx)` predicate resolves each class strictly from the owner's existing launch profile and config (**no new config knobs**):

| Launch-Time Screen (`PaneMenu.promptClass`) | Implied Launch Policy (`origin: 'pane'`) | Hand-Opened Observed (`origin !== 'pane'`, bound C1) | Rationale & Security Boundary |
|---|---|---|---|
| **Folder trust** (`promptClass: 'trust'`; `claude-folder-trust`, `codex-folder-trust`, `agy-folder-trust`) | **`policy`**: auto-accept (`Yes, I trust this folder` / `Trust and continue`) | **`request`** (`question` card) | Owner explicitly selected `cwd` when creating the session; same as today's `pane/session.ts:992-1017`. |
| **Cosmetic / informational first-run** (`promptClass: 'cosmetic'`; `claude-first-run-theme`, `claude-security-notes` `Press Enter to continue…`, interactive update "Skip") | **`policy`**: press `enter` on default / select "Skip" | **`request`** (theme picker menu / 1-option `Continue` card with `allowDeny: false` -> `allowedDecisions: ['answer']` only) | Zero security or billing impact; prevents brand-new config dirs from stalling for 30s before first input. |
| **Bypass-permissions warning** (`promptClass: 'bypass_warning'`; `claude-bypass-warning`, `❯ No, exit` / `Yes, I accept`) | **`policy`** **iff** `!isolatedPosture && resolvedPermissionMode === 'bypassPermissions'` (select `Yes, I accept`); otherwise **`request`** (`elevated: true` -> `high`) | **`request`** (`elevated: true` -> `high`) | Mirrors headless `allowDangerouslySkipPermissions: true` (`harness/claude-code/src/adapter.ts:635`). If `bypassPermissions` was not requested by the owner's profile, never silently accepted. |
| **Custom API key approval** (`promptClass: 'api_key'`; `claude-api-key-approval`, `Yes` / `❯ No (recommended)`) | **`policy`** **iff** `PaneCommand.injectedApiKey === true` — computed in `pane/command.ts:103-110` *after* applying `inst.env`, `modelEnv`, and `a.modelUnset` (true only if `ANTHROPIC_API_KEY` was set by `inst.env` or `modelEnv`, NOT listed in `a.modelUnset`, and is a non-empty string); otherwise **`request`** (`elevated: true` -> `high`) | **`request`** (`elevated: true` -> `high`) | An API key written into `inst.env` or resolved by the owner's model catalog is explicitly chosen; an ambient inherited env var or unset/empty key is never silently approved (billing/exfiltration boundary). |
| **Login / sign-in method** (`promptClass: 'login'`; `claude-login-method`, `codex-login-method`, `agy` login) | **`terminal`** (NEVER auto-answered; `PaneCards`/`cardBody` emits choiceless `allowedDecisions: []` tracked by `fp` with `where` + `OpenRequest.machine` + clean excerpt) | **`terminal`** (same `PaneCards`/`cardBody` choiceless path across every mode) | OAuth browser callback, device code, and credential paste require the local terminal (`OV-10`). |
| **Any other / unrecognized startup dialog** | **`request`** if `readMenu` parses it; else **`terminal`** (surfaced immediately with `where` + `OpenRequest.machine` + bounded excerpt) | **`request`** / **`terminal`** | Guarantees zero `unseen` startup screens even when a CLI adds a new onboarding step. |

### 4.2 Suppressing Prompts Cleanly via Launch Flags (Preferred When Available)

Where a harness supports clean launch flags/protocol options, agents-io passes them so no interactive prompt appears at all:
- **Claude Code**: Headless uses SDK (`allowDangerouslySkipPermissions: true` for bypass profiles, zero TUI onboarding). Pane already passes `--permission-mode <mode>` (`pane/command.ts:139-140`); `claude-idle-update-footer` is already a passive non-blocking footer. We deliberately do **not** mutate `~/.claude.json` out-of-band; `answerLaunchPrompt` handles fresh config dirs safely and auditably via `Journal`.
- **Codex**: Headless uses `codex app-server` (zero TUI onboarding/trust/update prompts; `approvalPolicy` and `sandbox` passed via JSON-RPC). In a terminal, `-a <approvalPolicy> -s <sandbox>` configures permissions and `0.174.0`'s update box is non-blocking once `findCodexBox` is fixed.
- **Antigravity CLI (`agy`)**: Headless uses `agy acp` (zero TUI onboarding/trust/feedback screens; `session/set_mode` applies profile). In a terminal, `--mode <plan|accept-edits|auto>` and `--sandbox` configure execution posture; folder trust is handled by `readTrustMenu`.
- **ACP**: Static `authenticate` (`authMethod`) at `connect()` (`harness/acp/src/harness.ts:274`) and fail-closed `session/set_mode` (`harness/acp/src/session.ts:443-471`).

### 4.3 Exact Readiness Barrier (Pre-First-Input Protection)

Today `pane/session.ts:979-1045` has four subtle holes during startup:
1. `if (!this.followed && !this.waiting && ...)` (`pane/session.ts:992`): once *one* startup prompt flips `this.waiting = true` (e.g., user answers a custom API key card), subsequent startup prompts (like folder trust or security notes) skip auto-policy!
2. `if (!this.waiting && (blocked || Date.now() - startedAt >= startTimeoutMs))` (`pane/session.ts:1019`): if `herdr` does not report `blocked` on a startup screen (e.g., `claude-first-run-theme`, `claude-security-notes`), `PaneSession` sits silently for 30 seconds (`startTimeoutMs`) before surfacing anything.
3. **Stale-read readiness race (`pane/session.ts:985-993`)**: `registry()?.ours` is checked every `pollMs` (250ms) while `herdr.read` runs every `herdrMs` (1000ms), so exiting the startup loop on `registry()?.ours` without a fresh read can pass on `undefined` or a stale screen while a dialog is still open.
4. **`session.bound` ordering before startup cards (`lane.ts:3755`)**: emitting any startup `cards.poll(true)` or `openBlocked` before `this.bound()` would cause `Lane.openRequest` to see `observed === undefined`, allowing `bypass`/`auto` policy to auto-answer or arm expiry timers (`OV-5`/`RQ-6`).

**Target startup loop & readiness barrier**:
1. On every `herdrMs` tick while `phase === 'starting'`, read the screen unconditionally (regardless of `herdr.agentStatus` and regardless of `this.waiting`):
   - Parse `const menu = readMenu(kind, raw, { cwd })`.
   - If `menu` matches an auto-allowed `LaunchAutoPolicy(menu, launchCtx)` rule (`'auto'`), run `answerLaunchPrompt` with `OV-5` per-key fresh-read + `holds()` + fsync journal (`cid = l:<uuid>:<tag>:<fp>`), bounded step budget (12 keys), at-most-once per `fp`, and re-poll immediately (`lastHerdr = 0`).
   - Otherwise, before emitting **any** startup card or choiceless blocked request, **guarantee `this.bound()` has been emitted** (so `Lane.openRequest` always sees `observed.answers === 'screen'`, `OV-5`/`RQ-6`):
     - If `menu` is present (including `menu.promptClass === 'login'`, ambient API key, unrequested bypass warning, or any structured menu) -> immediately set `this.waiting = true`, `this.bound()`, and poll `cards.poll(true)` (which emits a choiceless `allowedDecisions: []` `terminal` card for `promptClass === 'login'` and an answerable `request` card for all other menus — zero 30s wait).
     - Else if `readScreen(kind, raw).kind === 'dialog'` -> immediately set `this.waiting = true`, `this.bound()`, and surface as choiceless `terminal` request after `cards.graceMs`.
2. **Readiness gate**: `phase` transitions to `'ready'` **only when both**:
   - The session/process binding is live (`registry()?.ours` for Claude, or bound session/rollout for other kinds), **AND**
   - A **fresh `herdr.read`** taken *after* `registry()?.ours` became true succeeds (`raw !== undefined`) and shows **no** `readMenu(kind, raw, { cwd })` prompt and `readScreen(kind, raw).kind !== 'dialog'` (never relying on an earlier 1000ms tick's cached read or `undefined`).
3. **Why the first user input is never pasted into a dialog or lost**:
   - **`start: 'now'` (deferred first turn)**: any `startTurn` arriving while `phase === 'starting'` is refused with `agent_blocked` + `this.input.armReady()` (or `input_unavailable` while `waiting`), so the lane holds the input until `session.state idle`. When `PaneInput` finally types, `blockedWhy` (`observe/input.ts:310-324`) requires `readScreen(kind, raw) === { kind: 'idle', box: '' }` before pasting, and re-verifies `idle && holdsOurs` before pressing Enter (`OV-4`).
   - **`start: 'on_first_turn'` (initial prompt passed on argv `-- <prompt>`)**: the CLI holds `<prompt>` internally until startup screens finish; `PaneSession` retains `expectFirst(turnId, inputIds)` and `hostTurn` across the entire startup-prompt chain so once policy or remote card answers clear the dialogs, the first turn runs and maps cleanly to `hostTurn` without being re-typed or dropped.

### 4.4 Per-Harness Startup & Confirmation Test Plan

Every harness gets a deterministic test using sanitized real-CLI screen fixtures (or faithful protocol stubs for ACP):
- **Claude Code (`pane.local.test.ts` + `session.local.test.ts`)**: scripted `PaneHerdr` stepping through real-captured startup sequence (`claude-first-run-theme` -> `claude-api-key-approval` -> `claude-security-notes` -> `claude-folder-trust` -> `claude-bypass-warning` -> `claude-idle-update-footer`), verifying:
  - Policy-implied prompts auto-advance (journaled, at-most-once) and the first input lands only on the empty idle box;
  - Ambient API key (`injectedApiKey: false`) and unrequested bypass warning (`permissionMode: 'default'`) NEVER auto-advance and open as `high`-risk `request` cards;
  - `claude-login-method` opens immediately as `terminal` (`allowedDecisions: []`) via `PaneCards`/`cardBody` (in both startup and post-ready Mode B and Mode C1) with `where` + `OpenRequest.machine` and zero ASCII-art/dot-divider garbage;
  - `this.bound()` is emitted before any startup card/blocked request, and readiness requires a fresh `herdr.read` after `registry()?.ours` is true;
  - Runtime `claude-question`, `claude-bash-command`, `claude-read-outside`, `claude-plan-exit` open with exact kinds, roles, `heldOptions`, and `RQ-6` risk levels (including `cwd`-aware outside-workspace `file_change` -> `high`).
- **Codex (`observe/session.local.test.ts` + `screen.test.ts`)**: real `codex-cli 0.174.0` fixtures (`codex-folder-trust`, `codex-login-method`, `codex-update-prompt`, `codex-idle`, `codex-shell-approval`, `codex-patch-approval`, `codex-question`) through `ObserveSession` + `PaneInput` + `PaneCards`, verifying typed input succeeds on `codex-idle` & `codex-update-prompt`, `codex-question` opens as a `question` card and answers via arrows+Enter, `codex-shell-approval` and outside-workspace `codex-patch-approval` have `high` risk, `codex-login-method` surfaces as `terminal` (never falling through to `readContinuePrompt`), and idle/working screens with `☐` checklists are never misclassified as `dialog`.
- **Antigravity CLI (`observe/session.local.test.ts` + `screen.test.ts` + `harness/acp/test/acp.test.ts`)**: real `agy 1.5.26` fixtures (`agy-folder-trust`, `agy-question`, `agy-idle`, start notice `esc to dismiss` -> dismiss-only `request`, feedback survey -> suppressed when idle, `agent_blocked` naming survey & `where` on `startTurn`) + synthetic permission prompts (`File access`, `Create file`, `Run command`, `URL`) + `agy acp` flavor test (using wire shapes verified by live `session/new` probe).
- **ACP (`harness/acp/test/acp.test.ts` + `packages/executor/test/single-file.local.test.ts`)**: protocol stub covering `session/request_permission` (`read`, `edit`, `execute`, `fetch`, `other`), `elicitation/create` (`form` and `url` with `risk: { network: true }`, `defaultDeny: true` -> `'high'` risk, `allow_once` -> `accept`), `authMethod`, and single-file binary hygiene (`harness/acp/src` in `GRAPH` with zero `import.meta.url`).

---

## 5. Codex Terminal Input Investigation

### 5.1 Finding: Already Wired in Code, Broken on Real `codex-cli 0.174.0` Screens

Codex terminal input (`input: 'pane'`, `answers: 'screen'`, `interrupt: 'keys'`) was **already wired in source** in PR #102 (`packages/executor/src/observe/instances.ts:19,85`, `discover.ts:927`, `observe/session.ts:509-546,790-793`, `observe/input.ts:139-142,318`, `observe/screen.ts:207-269,723-912`). Existing unit tests (`packages/executor/test/observe/session.local.test.ts:500-640`) passed only because they used hand-written synthetic Codex screen strings without horizontal rules or real footers.

Testing `readScreen('codex', ...)` and `readMenu('codex', ...)` directly against captured **`codex-cli 0.174.0`** screens exposed **five concrete bugs** that made Codex terminal input, menu answering, and screen classification fail in practice:

1. **Bug 1 — `codex-idle` and `codex-update-prompt` return `screen: 'unknown'`, causing `startTurn` to refuse every message (`agent_blocked`)**:
   - Real `codex-cli 0.174.0` draws unshaded horizontal gray rules (`\x1b[38;2;128;128;128m────────...`, no `48;2;...` background) directly above and below `› Ask Codex to do anything`, followed by the model/cwd status line and `← for agents · ? for shortcuts`.
   - In `findCodexBox` (`packages/executor/src/observe/screen.ts:245-266`), because the composer row has no `48;...` background (`shaded === false`), `badCont` (`screen.ts:262-264`) checks every non-blank line between `start + 1` and `end` against `/^\s{2,}/`. The closing `────────` rule starts at column 0 -> `badCont === true` -> `findCodexBox` returns `undefined` -> `readCodexScreen` returns `{ kind: 'unknown' }` -> `PaneInput.blockedWhy` (`input.ts:321`) rejects every turn with `"its screen does not show the input prompt"`.
   - **Fix**: In `findCodexBox`, recognize `RULE` (`^\s*─{8,}\s*$`) below the composer as the closing border of an unshaded composer box (stop box body before `RULE`, do not count `RULE` as `badCont`, and still reject any non-rule unindented overlay between `RULE` and `CODEX_STATUS`/`CODEX_FOOTER`). Supports both older shaded composers and `0.174.0` rule-bordered composers.
2. **Bug 2 — `codex-question` (`request_user_input`) returns `screen: 'working', menu: null` (completely invisible)**:
   - Real `codex-question` renders footer `tab to add notes | enter to submit answer | esc to interrupt`.
   - `CODEX_WORKING` (`screen.ts:64`) matches `/(?:\besc to interrupt\b|\btab to queue\b)/i`. `readCodexMenu` (`screen.ts:792`) rejects the menu because `below` matches `CODEX_WORKING`, and `readCodexScreen` (`screen.ts:218`) then returns `{ kind: 'working' }`. Neither a card nor a choiceless blocked request ever opens.
   - **Fix**: In `readCodexMenu` (unified `readNumberedMenu`), a footer line matching `CODEX_DIALOG_FOOTER` (`enter to submit answer`, `tab to add notes`, etc.) MUST NOT be rejected by `CODEX_WORKING`. Because `readCodexScreen` already evaluates `readCodexMenu` before checking `CODEX_WORKING`, fixing the menu footer check immediately makes `codex-question` open as an answerable `question` card.
3. **Bug 3 — `codex-shell-approval` risk downgrade (`RQ-6`)**:
   - Real `codex-shell-approval` shows `Reason: Do you want to run this command outside the sandbox?`, which misses `CODEX_ELEVATED` (`/\bgrant these permissions\b/i`, `screen.ts:417`). Combined with `cardBody` (`cards.ts:114-116,138`) omitting `writes` and hardcoding `defaultDeny: false`, an outside-sandbox shell command was classified as `'low'` risk instead of `'high'`.
   - **Fix**: Expand `CODEX_ELEVATED` to match `outside the sandbox|grant these permissions|escalat|full[- ]access`, and classify shell/command approvals as `{ writes: true, elevated: true }` (`defaultDeny: true`) in `cardBody`.
4. **Bug 4 — `codex-patch-approval` header extraction & outside-workspace risk**:
   - Because `CODEX_HISTORY_STOP` stops above `• Added /workspace/...`, `before[0]` picked the diff line `1 +hi` as `header`, and `readMenu(kind, text)` (`screen.ts:440`) had no `cwd` parameter to detect that `Destination: /path/file` lies outside the workspace.
   - **Fix**: Skip diff hunk lines (`^\d+\s+[+-]`) and `+ Show details` when selecting `header` above `Would you like to make the following edits?`, keeping diff lines in `preview` alongside `Description:` and `Destination:`, and pass optional `{ cwd }` into `readMenu` / `PaneCards` / `cardBody` so paths resolving outside `cwd` (or containing `../` outside `cwd`) set `elevated: true` (`'high'` risk).
5. **Bug 5 — `CHECKBOX` false-positive dialog on idle/working Codex screens (`screen.ts:215`)**:
   - `readCodexScreen` (`screen.ts:215`) evaluates `tail.some(l => CODEX_OVERLAY.test(l) || CHECKBOX.test(l.trim()))` *before* `CODEX_WORKING` and `findCodexBox`, misclassifying any idle or working Codex screen whose assistant output contains a markdown `☐` checklist line as `dialog`.
   - **Fix**: Move the `CHECKBOX` check after `CODEX_WORKING` and `findCodexBox` (gating `CHECKBOX` dialog classification on the absence of an idle composer box / working spinner).

### 5.2 Remaining Codex Terminal Boundaries

- **Inside `herdr` (observed)**: After Fixes 1–5, Codex reliably accepts bracketed-paste typed turns (`PaneInput`, `[Pasted Content N chars]`, `codexInputLine` receipt), answers permission & question cards (`PaneCards`), and interrupts via `Escape`.
- **Outside `herdr`**: Remains read-only (`input: 'none'`) by design (`OV-3`, `OV-9`).
- **Launched in a pane (`origin: 'pane'`)**: Currently refused with `pane_unsupported` (`config.ts:99,420`, `bindings.ts:2030`); see §8 Owner Decisions.

---

## 6. Public Docs Table & Drift-Proof Contract Test

### 6.1 Where the Tested Matrix Lives

- **Public documentation table**: `docs/CONFIRMATIONS.md` (linked from `docs/README.md`), presenting the concise, user-facing Harness × Mode × Confirmation Kind matrix (matching §2's Target State) with zero private paths, hosts, or model names.
- **Machine-readable fixture manifest**: `packages/executor/test/fixtures/screens/manifest.json` alongside sanitized real-CLI screen fixtures (`packages/executor/test/fixtures/screens/*.txt`). Each manifest entry declares:
  - `file`, `harness` (`claude-code` \| `codex` \| `agy`), `confirmationKind` (one of the 14 canonical kinds), `cwd?` (for outside-workspace `file_change` checks), `screen` (`idle` \| `dialog` \| `working` \| `unknown`),
  - expected `menu` verdict (`null` or `{ kind, target?, promptClass?, trust?, elevated?, allowDeny?, denyKey, options: [{ n, role?, held? }] }`),
  - expected `cardRisk` (`low` \| `medium` \| `high` \| `null`) and `allowedDecisions` (`[]` for `promptClass: 'login'`, `['answer']` for `allowDeny: false` continue prompts, `['deny']` for `agy` dismiss-only start notice),
  - expected `launchPolicy` (`auto` \| `request` \| `terminal` \| `idle`, conditioned on profile flags like `bypassPermissions` / `injectedApiKey`), and
  - expected `surfaceOutcome` (`policy` \| `request` \| `terminal`).

### 6.2 How the Drift-Proof Contract Test Works

`packages/executor/test/observe/confirmations-contract.test.ts` runs in standard `pnpm test` and fails CI on any drift:

1. **Fixture-to-Parser & Risk Contract**: Iterates every entry in `manifest.json`, loads the real sanitized screen capture, runs `readScreen`, `readMenu(kind, raw, { cwd })`, `launchAutoPolicy(menu, ctx)`, `cardBody`, and `classifyRequestRisk`, and asserts exact match on every declared field (including `allowedDecisions`, `promptClass`, and stripped ASCII-art headers). Any parser regression or `RQ-6` risk downgrade fails immediately.
2. **Manifest-to-Docs Sync & Fixture Hygiene Check**:
   - Parses the structured markdown table in `docs/CONFIRMATIONS.md` and asserts:
     - Every one of the 14 confirmation kinds appears in `docs/CONFIRMATIONS.md` and has at least one tested fixture/stub reference;
     - Every cell in `docs/CONFIRMATIONS.md` uses a valid classification (`policy` \| `request` \| `terminal` \| `N/A` \| `unsupported`) — **zero `unseen` cells allowed**;
     - Every fixture listed in `manifest.json` is referenced by the matrix (no orphan fixtures) and every file in `packages/executor/test/fixtures/screens/` is listed in `manifest.json`.
   - **Automated Public-Repo Hygiene Assertion**: Scans every committed fixture in `packages/executor/test/fixtures/screens/*.txt` and fails if any file contains private host home/scratch paths, hostnames, internal/unreleased model identifiers, or credential/bearer token patterns.
3. **Unknown-Menu & Novel-Dialog Never-Ignored Contract (Anti-Silent-Stall)**:
   - Parameterized across **all** `ScreenKind`s (`claude-code`, `codex`, `agy`) with novel, unseen prompts that match **none** of the harness-specific wording regexes:
     - **Novel numbered menu** (e.g., `1. Proceed / 2. Cancel / 3. Custom option` under an unseen question) -> MUST parse via `readMenu` as `kind: 'question'` (answerable `request`), NEVER `undefined`.
     - **Novel unnumbered arrow menu** (`> Choice Alpha / Choice Beta` with a nav/confirm footer, plus checkmark-offset + fenced preview block variant modeled on `claude-first-run-theme`) -> MUST parse via `readMenu` as `kind: 'question'` (answerable `request`), NEVER `undefined`.
     - **Novel single-action prompt** (`Press Enter to continue…` with no menu/login/idle cues) -> MUST parse as 1-option `question` with `allowDeny: false` (`allowedDecisions: ['answer']`), NEVER `unknown` and NEVER auto-matching a login menu (`codex-login-method`).
     - **Novel unparseable dialog** (checkbox multi-select `☐` without an idle box, bespoke overlay with dialog footer or prompt cue, including when `esc to cancel` or `esc to interrupt` also appears in the footer) -> MUST return `readScreen(...).kind === 'dialog'`, MUST set `PaneCards.hasUnrecognizedDialog === true` with non-empty `extractUnrecognizedPrompt`, and MUST cause `ScreenWatch` to emit a choiceless `request.opened` (`allowedDecisions: []`) naming `where` — NEVER ignored (`null` / `unknown` / `working` stall).
   - Paired headless checks in `harness/claude-code`, `harness/codex`, and `harness/acp` tests confirm unknown tool kinds / unknown permission requests fail closed to `request.opened` (`high` risk, `RQ-6`) or `-32601` (`HC-9`), never hanging silently.
4. **Negative (Anti-False-Positive) Contract on Idle & Working Screens**:
   - Parameterized across **all** `ScreenKind`s (`claude-code`, `codex`, `agy`), testing idle and working screens whose assistant output contains numbered lists (`1. ... 2. ...`), blockquotes (`> 1. ...`), `"Press Enter to continue..."`, markdown checklists (`☐ Task`, `[ ] Task`), and passive update footers -> MUST return `readMenu(...) === undefined` AND `readScreen(...).kind !== 'dialog'` (never triggering spurious cards, never blocking `PaneInput`, and specifically guarding the `readCodexScreen` `CHECKBOX` ordering fix).

---

## 7. Non-Overlapping Implementation Parts

Broken into **4 small, cleanly separated parts** so each part builds, passes tests, reviews, and merges independently in order (Part 1 -> Part 2 -> Part 3; Part 4 is completely disjoint from Parts 1–3). None of Parts 1–3 touch `packages/kernel`, `packages/session`, or `packages/protocol` — avoiding rebase collisions with concurrent rules/requests, reach, tenants, credentials, and keeper work.

### Part 1 — Unified Screen Grammar, Codex `0.174.0` Input Fix & `RQ-6` Risk Floor
- **Goal**:
  - Consolidate the 3 duplicated numbered-menu parsers into one table-driven `readNumberedMenu(raw, lines, grammar, opts?)` that tags `PaneMenu.promptClass?: 'trust' | 'login' | 'cosmetic' | 'bypass_warning' | 'api_key'` in one pass (no parallel launch-prompt parser), parses login menus inside `readNumberedMenu` (never falling through to `readContinuePrompt`), and strips block-element ASCII-art (`[\u2591\u2592\u2593\u2588\u2584\u2580]+`) and dot-divider (`^\.{8,}`) lines from both `readNumberedMenu` headers and `extractUnrecognizedPrompt`.
  - Update `readUnnumberedMenu` for checkmark column offset (`[✔✓]\s+`), bounded fenced preview blocks (`╌╌╌` / `───`), and Claude's `Syntax theme:` / `ctrl+t` footer; add `readContinuePrompt` (`allowDeny: false`) rejecting cursor/numbered menus, idle boxes/footers, and login/auth cues; add `agy` dismiss-only start-notice parsing (`allowedDecisions: ['deny']`, `denyKey: 'escape'`).
  - Fix all real-CLI screen bugs (`codex-idle`, `codex-update-prompt`, `codex-question`, `codex-shell-approval`, `codex-patch-approval`, `readCodexScreen` `CHECKBOX` ordering after `CODEX_WORKING`/`findCodexBox`, `claude-question`, `claude-bash-command`, `claude-read-outside`, `claude-plan-exit`, `claude-bypass-warning`, `claude-login-method`, `claude-first-run-theme`, `claude-security-notes`).
  - Fix `cardBody` / `PaneCards`: emit choiceless `allowedDecisions: []` for `menu.promptClass === 'login'` (tracked by `fp` across all modes; `respond` rejects with `decision_unavailable`), omit `'deny'` when `menu.allowDeny === false`, enforce the `RQ-6` risk floor (`defaultDeny: true`, `writes`/`network`/`elevated`, including optional `cwd?: () => string | undefined` for outside-workspace `file_change` and `defaultDeny: true` on `Exit plan mode?` safe-default option), and add `answerLaunchPrompt` while **keeping `answerTrustPrompt` as a thin exported wrapper** delegating to `answerLaunchPrompt` so `pane/session.ts:22,1000` still compiles cleanly in Part 1.
- **Files**:
  - `packages/executor/src/observe/screen.ts`
  - `packages/executor/src/observe/cards.ts`
  - `packages/executor/test/observe/screen.test.ts`
  - `packages/executor/test/observe/cards.local.test.ts`
- **Boundary & Invariant check**: Strictly inside `packages/executor` (`role: program`); builds and passes `pnpm build` / `pnpm test` independently; no `scripts/boundaries.json` change; preserves `OV-4`, `OV-5`, `OV-10`, strengthens `RQ-6`.

### Part 2 — Unified Screen Watch, Launch-Time Prompt Policy & Pre-First-Input Barrier
- **Goal**:
  - Extract shared `ScreenWatch` helper used by both `ObserveSession` and `PaneSession` across all `ScreenKind`s (removing `agy`/`codex`-only branches, fixing `PaneSession` ignoring `hasUnrecognizedDialog`, and polling `PaneCards` on an idle cadence whenever `inputPane()` is available regardless of `herdr.detected` or `turnOpen`).
  - Wire ~15-line pure `LaunchAutoPolicy(menu, launchCtx)` + `PaneCommand.injectedApiKey` (computed in `pane/command.ts:103-110` *after* `inst.env`, `modelEnv`, and `a.modelUnset`, requiring non-empty string) + `PaneSession` readiness barrier (guaranteeing `this.bound()` before any startup `cards.poll(true)` or `openBlocked`, requiring a fresh `herdr.read` after `registry()?.ours` is true before transitioning to `phase = 'ready'`, and removing the deprecated `answerTrustPrompt` wrapper in `observe/cards.ts`).
  - Pass session `cwd` from `ObserveSession`/`PaneSession` into `PaneCards`; extract `workspaceLabel`/`tabLabel` in `pane/herdr.ts` (`tabCreate`/`panes`) and include them in `whereLine` / `paneWhere` (noting that `OpenRequest.machine` already carries the machine name on CLI/console/API while channel/feed cards in `compositor.ts` / `feed-deliverer.ts:2286` render `where`); improve `PaneInput.blockedWhy` when `isFeedbackPrompt` hides the input box.
- **Files**:
  - `packages/executor/src/observe/watch.ts` (new, shared helper)
  - `packages/executor/src/observe/session.ts`
  - `packages/executor/src/observe/input.ts`
  - `packages/executor/src/observe/cards.ts` (remove deprecated `answerTrustPrompt` wrapper once `pane/session.ts` migrates)
  - `packages/executor/src/pane/herdr.ts`
  - `packages/executor/src/pane/session.ts`
  - `packages/executor/src/pane/command.ts`
  - `packages/executor/test/observe/session.local.test.ts`
  - `packages/executor/test/pane.local.test.ts`
  - `packages/executor/test/pane-command.test.ts`
- **Boundary & Invariant check**: Strictly inside `packages/executor`; preserves `OV-4`, `OV-5`, `OV-10`, `PL-2`, `PL-9`.

### Part 3 — Sanitized Real-CLI Fixtures, Public Matrix (`docs/CONFIRMATIONS.md`) & Drift-Proof Contract Test
- **Goal**: Scrub and commit sanitized real-CLI screen captures (`claude 2.1.322`, `codex-cli 0.174.0`, `agy 1.5.26`) + `manifest.json`, publish `docs/CONFIRMATIONS.md` (linked from `docs/README.md`), record the explicit narrowly scoped `OV-5` refinement in `docs/INVARIANTS.md` for `Exit plan mode?` + `default (ask each time)` / `manually approve` (`defaultDeny: true` -> `'high'` risk, with scrolled-off plan-body caveat), and add `confirmations-contract.test.ts` enforcing manifest/doc sync, automated public-repo fixture hygiene, unknown-menu/novel-dialog never-ignored checks, and parameterized negative (anti-false-positive) checks on idle/working screens across all harnesses.
- **Files**:
  - `packages/executor/test/fixtures/screens/*.txt` (sanitized captures)
  - `packages/executor/test/fixtures/screens/manifest.json`
  - `packages/executor/test/observe/confirmations-contract.test.ts`
  - `docs/CONFIRMATIONS.md`
  - `docs/README.md`
  - `docs/INVARIANTS.md` (narrowly scoped `OV-5` refinement + test references under `OV-5` / `OV-10` / `RQ-6`; verified with `pnpm invariants:check`)
- **Boundary & Invariant check**: Fixtures, tests, and docs only; verified via `pnpm invariants:check` and `pnpm boundaries:check`.

### Part 4 (Independent) — Headless ACP Parity (`agy` Flavor, URL Elicitation, Remote Executor `acp` Kind)
- **Goal**:
  - Make headless `agy` (via `agy acp`) and generic ACP work identically on both local daemon and remote `aio-exec` (`HX-11` `respond.driven`).
  - **Prerequisite probe**: run a live `session/new` probe against `agy acp` in a scratch directory before writing `agyFlavor` to verify exact `systemPrompt` wire format and `availableModes` IDs (avoiding `session.ts:461-464` fail-closed mismatches).
  - **Single-file binary safety**: remove top-level `import.meta.url` from `harness/acp/src/harness.ts:97` (resolve `mcp-stdio-bridge.mjs` lazily only when `mcp: 'stdio-bridge'` is used outside a compiled binary, or fail cleanly in single-file binaries) and add `'harness/acp/src'` to `GRAPH` in `packages/executor/test/single-file.local.test.ts`.
  - **URL elicitation**: advertise `{ elicitation: { form: {}, url: {} } }` in `clientCapabilities` (`harness/acp/src/harness.ts:268`) when `elicitation !== false`, support `allow_once` -> `{ action: 'accept' }` and `deny` -> `{ action: 'decline' }` in `AcpSession.respond` (`harness/acp/src/session.ts:533-544`), and emit `kind: 'elicitation'` with `allowedDecisions: ['allow_once', 'deny']`, `risk: { network: true }`, and `defaultDeny: true` so `classifyRequestRisk` (`packages/protocol/src/requests.ts:216`) enforces `'high'` risk (`RQ-6`) and prevents appointed agents (`RQ-8`) from auto-accepting external OAuth/URL prompts.
- **Files**:
  - `harness/acp/src/flavors.ts`
  - `harness/acp/src/harness.ts`
  - `harness/acp/src/session.ts`
  - `harness/acp/test/acp.test.ts`
  - `packages/executor/src/config.ts`
  - `packages/executor/package.json`
  - `packages/executor/test/single-file.local.test.ts`
  - `scripts/boundaries.json` (add `"harness/acp"` to `packages/executor`'s `may` list)
- **Boundary & Invariant check**: Disjoint from Parts 1–3; `harness/acp` is already a `module` depending only on `packages/protocol`; `packages/executor` is `role: program` (already imports `harness/claude-code`, `harness/codex`, `harness/jsonl-bridge`); zero core/kernel coupling (`pnpm boundaries:check` and `single-file.local.test.ts` stay green).

---

## 8. Owner Decisions (with Recommendations)

No decision blocks Parts 1–3; two small scope calls are noted for confirmation while carrying on:

1. **Include Part 4 (register `acp` in remote executor `KINDS` + `agyFlavor`) in this wave?**
   - **Recommendation**: **Yes.** It is small, completely disjoint from Parts 1–3, avoids creating a bespoke `harness-agy` package (Decision 56), and closes the only remaining remote-headless gap for `agy` and ACP.
2. **Expand `pane.kinds` (`origin: 'pane'`) beyond `claude-code` to `codex` and `agy` now, or defer to `session-placement`?**
   - **Recommendation**: **Defer to `session-placement`.** Today `open` with `pane` on Codex/`agy` fails fast and explicitly with `pane_unsupported` (never an unseen stall), whereas adding multi-harness pane launch requires new command builders, transcript/registry discovery, and `pane/clean.ts` / `local.ts` / `executor.ts` changes across `PL-7`/`PL-9`. Meanwhile Parts 1–3 make the shared screen reader, `LaunchAutoPolicy`, and observed `herdr` input/cards 100% ready for Codex and `agy`.
