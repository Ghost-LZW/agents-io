# Confirmations and Terminal Prompts

Every confirmation, onboarding dialog, permission ask, or user question that a harness can show ends in one of three target states — **never unseen**:

| State | Meaning |
| --- | --- |
| `policy` | Handled automatically by launch flags, protocol options, or the owner's implied launch profile (never stalls interactively). |
| `request` | Surfaced as a standard `request.opened` (`tool_approval` \| `file_change` \| `permissions` \| `question` \| `elicitation`) answerable from every surface (CLI, console, channels, host API, `io.rules`) via `resolve` / `respond`. |
| `terminal` | Surfaced immediately as a choiceless `request.opened` (`allowedDecisions: []`) stating **"needs you at the terminal"** with exact location (`where` + `OpenRequest.machine`) and the question it asks in words (one line, `promptQuestion`; never the screen's lines, `OV-10`), or via headless turn failure + `attention` (`LN-11`). Used **only** when remote answering is impossible (see [Why some cells stay `terminal`](#why-some-cells-stay-terminal)). |
| `unsupported` / `N/A` | The mode refuses cleanly at `open` (e.g., `pane_unsupported`) or does not apply (ACP is stdio-only). |

Local host and enrolled remote executors (`aio-exec`) run the exact same code path for every mode below (`HX-11` `respond.driven` for headless; `PaneInput` / `PaneCards` / `ScreenWatch` for pane-launched and observed `herdr` panes).

## Harness × Mode × Confirmation Matrix

Each cell uses one canonical state (`policy`, `request`, `terminal`, `unsupported`, or `N/A`). Tested screen fixtures live under `packages/executor/test/fixtures/screens/` and are checked against this table by `packages/executor/test/observe/confirmations-contract.test.ts`.

| # | Confirmation Kind | Headless: Claude Code | Headless: Codex | Headless: Antigravity (`agy acp`) | Headless: ACP | Pane Launch (`origin: "pane"`): Claude Code | Pane Launch (`origin: "pane"`): Codex / `agy` | Observed `herdr`: Claude Code | Observed `herdr`: Codex | Observed `herdr`: Antigravity (`agy`) | Observed Outside `herdr` | Tested Fixtures & Stubs |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `folder_trust` | `policy` | `policy` | `policy` | `policy` | `policy` | `policy` | `request` | `request` | `request` | `terminal` | `claude-folder-trust.txt`, `claude-add-dir-trust.txt`, `codex-folder-trust.txt`, `agy-folder-trust.txt` |
| 2 | `first_run_onboarding` | `policy` | `policy` | `policy` | `policy` | `policy` | `policy` | `request` | `request` | `request` | `terminal` | `claude-first-run-theme.txt`, `claude-security-notes.txt`, `claude-api-key-approval.txt` |
| 3 | `file_access` | `request` | `request` | `request` | `request` | `request` | `request` | `request` | `request` | `request` | `terminal` | `claude-read-outside.txt`, `agy-file-access.txt` (idle), `screen.test.ts` (active `agy` file access) |
| 4 | `shell_command` | `request` | `request` | `request` | `request` | `request` | `request` | `request` | `request` | `request` | `terminal` | `claude-bash-command.txt`, `claude-2.1-bash-menu.ansi.txt`, `claude-2.1-bash-menu.plain.txt`, `codex-shell-approval.txt`, `agy-command.txt` (idle), `screen.test.ts` (active `agy` command) |
| 5 | `file_edit` | `request` | `request` | `request` | `request` | `request` | `request` | `request` | `request` | `request` | `terminal` | `claude-create-file.txt`, `claude-create-file-outside.txt`, `codex-patch-approval.txt`, `agy-create-outside.txt` (idle), `screen.test.ts` (active `agy` create/edit) |
| 6 | `tool_call` | `request` | `request` | `request` | `request` | `request` | `request` | `request` | `request` | `request` | `terminal` | `claude-read-outside.txt`, `harness/acp/test/acp.test.ts` |
| 7 | `url_fetch` | `request` | `request` | `request` | `request` | `request` | `request` | `request` | `request` | `request` | `terminal` | `agy-url.txt` (idle), `screen.test.ts` (active `agy` URL), `harness/acp/test/acp.test.ts` (ACP URL elicitation) |
| 8 | `sandbox_elevation` | `request` | `request` | `request` | `request` | `request` | `request` | `request` | `request` | `request` | `terminal` | `claude-bypass-warning.txt`, `codex-shell-approval.txt` |
| 9 | `login_auth` | `terminal` | `terminal` | `terminal` | `terminal` | `terminal` | `terminal` | `terminal` | `terminal` | `terminal` | `terminal` | `claude-login-method.txt`, `codex-login-method.txt`, `claude-api-401-retry.txt` |
| 10 | `survey_update` | `policy` | `policy` | `policy` | `policy` | `policy` | `policy` | `policy` | `policy` | `policy` | `terminal` | `claude-idle-update-footer.txt`, `claude-denied.txt`, `claude-idle-real-profile.txt`, `codex-idle.txt`, `codex-update-prompt.txt`, `agy-idle.txt`, `input.local.test.ts` & `confirmations-contract.test.ts` (`agy` feedback survey) |
| 11 | `user_question` | `request` | `request` | `request` | `request` | `request` | `request` | `request` | `request` | `request` | `terminal` | `claude-question.txt`, `codex-question.txt`, `agy-question.txt` |
| 12 | `plan_approval` | `request` | `request` | `request` | `request` | `request` | `request` | `request` | `request` | `request` | `terminal` | `claude-plan-exit.txt` |
| 13 | `continue_retry` | `policy` | `policy` | `policy` | `policy` | `request` | `request` | `request` | `request` | `request` | `terminal` | `claude-api-529-error.txt`, `claude-security-notes.txt`, `confirmations-contract.test.ts` (`novelContinue` across all 3 harnesses) |
| 14 | `unrecognized_dialog` | `request` | `policy` | `request` | `request` | `terminal` | `terminal` | `terminal` | `terminal` | `terminal` | `terminal` | `confirmations-contract.test.ts` (novel menu & dialog contracts) |
| 15 | `hook_trust` | `N/A` | `policy` | `N/A` | `N/A` | `N/A` | `policy` | `N/A` | `request` | `N/A` | `terminal` | `codex-hooks-review.txt` |

> Notes on matrix states:
> - **Row 8 (`sandbox_elevation`)**: default and isolated Claude Code profiles route elevation / bypass prompts as `high`-risk `request`s; explicit non-isolated `bypassPermissions` profiles resolve them via `policy` (headless `allowDangerouslySkipPermissions: true`, pane `launchAutoPolicy`).
> - **Row 10 (`survey_update`)**: passive update banners/footers and `agy` feedback surveys are handled via `policy`; if a CLI shows an interactive update menu, `readMenu` surfaces it as a `request`.
> - **Row 14 (`unrecognized_dialog`)**: headless ACP / `agy acp` surface unknown `session/request_permission` kinds as `request`, while unknown `elicitation/create` modes and unknown RPC methods are declined cleanly via protocol policy (`decline` / `-32601`), matching headless Codex.
> - **ACP in terminal modes**: ACP is stdio-only (`N/A` for pane launch and observed terminal columns).
> - **Row 15 (`hook_trust`)**: Codex runs no hook in its home's `hooks.json` it has not been told to trust, and asks at its start ("Hooks need review") about any new or changed one. agents-io records Codex's trust (`[hooks.state."<hooks.json>:<event>:<group>:<handler>"] trusted_hash`, the hash Codex computes) for exactly the hooks it puts there: its own session hook when it installs or updates it, and herdr's hook once herdr's integration is current in that home (`herdr integration install codex` writes the hook, not the trust). Never another hook. Headless Codex (app-server) skips an untrusted hook without asking. When the prompt appears anyway (a hook someone else added or changed), it is read as a `hooks` prompt with its three choices (card `elevated`: trusted hooks run outside the sandbox); a launched pane answers "Trust all and continue" unless `startupPolicy.hooks` is `"ask"`. Choosing "Review hooks" from a card opens Codex's own hooks list in the terminal.

### Launch-time auto-policy (`origin: "pane"`)

When agents-io launches a terminal session (`origin: "pane"`, never on hand-opened observed sessions), `launchAutoPolicy` composes the machine's `pane.startupPolicy` with any per-agent `agents.<name>.startupPolicy` (agent fields override machine fields):

- **Folder trust** (`promptClass: "trust"`): Codex asks via a card outside bypass mode. In bypass mode and for other harnesses, auto-answered with its non-held "yes" option by default and under `trust: "auto"`, asked as a standard `request` (program and directory named, no deadline) under `trust: "ask"`, and when `trust` is unset with `trustRoots` given, auto-answered inside those roots and asked outside (falling back to a `request` whenever no non-held "yes" option is found).
- **Add-directory trust** (`promptClass: "add_dir"`): auto-answered at launch only for directories passed via `--add-dir` when `trust !== "ask"` and either the named directory resolves to this session's executor-created attachments directory (exact real-path match inside the executor's session-files directory) or another launch `--add-dir` directory is allowed by `trust: "auto"` or `trustRoots`; look-alike paths never match the attachments exemption, and mid-session or unverified paths always open as a `request`.
- **Cosmetic / informational first-run** (`promptClass: "cosmetic"`): default Enter / Skip (theme picker, security notes), or asked as a `request` when `startupPolicy.cosmetic === "ask"`.
- **Bypass-permissions warning** (`promptClass: "bypass_warning"`): auto-accepted **only** when `!isolatedPosture && permissionMode === "bypassPermissions"` and `startupPolicy.bypassWarning !== "ask"`; otherwise opens as a `high`-risk `request`.
- **Custom API key approval** (`promptClass: "api_key"`): auto-accepted **only** when agents-io explicitly injected a non-empty `ANTHROPIC_API_KEY` via instance or model env (and did not unset it) and `startupPolicy.apiKey !== "ask"`; ambient inherited env vars open as a `high`-risk `request`.
- **Codex hook review** (`promptClass: "hooks"`, "Hooks need review"): auto-answered "Trust all and continue" by default and under `hooks: "auto"`; asked as an `elevated` `request` (its three choices: review, trust all, continue without trusting) under `hooks: "ask"`.
- **Login / sign-in** (`promptClass: "login"`): **never** auto-answered; always opens as a choiceless `terminal` request (`allowedDecisions: []`).

A launched pane transitions to `ready` only after both process/session binding is live **and** a fresh `herdr` screen read confirms no menu or dialog remains on screen, so the first user message is never pasted into a startup prompt. While waiting at a startup screen, the tab stays open and is exempt from idle/LRU eviction.

### What is not a block

A choiceless `terminal` request opens only while the harness asks the person something. A fresh read of the screen goes before herdr's `blocked` status (herdr's own guess from the pane): a screen that asks nothing closes an open one and opens none, for every harness kind. Asking nothing: an idle input box (also with a dim suggestion, and Claude Code's "waiting for your input" notice that herdr reports as `blocked`), the harness working (its spinner, a running tool), and the harness's own navigation (`dialog.nav`): agy's `/` command list and `@` mention list (footer `↑/↓ Navigate · enter Select · tab Complete`, idle or while it works), Claude Code's and Codex's `/` lists, Codex's pickers and side panes. A screen herdr calls blocked that cannot be read either way (`unknown`) still opens one, so nothing waits unseen. A launched pane's startup keeps herdr's word until it is ready. Recorded screens: `packages/executor/test/fixtures/screens/not-asking/`, checked by `not-a-question.local.test.ts`.

### Terminal input notes

- **Codex in `herdr`**: takes typed input (`input: "pane"`, `answers: "screen"`, `interrupt: "keys"`), including rule-bordered `codex-cli 0.174.0` composers, passive update banners, `request_user_input` question menus, outside-sandbox shell approvals, and `cwd`-aware patch approvals.
- **Claude Code questions** offer the separated final `Chat about this` action on a single-select card. Choosing it asks Claude to discuss the question without supplying an answer. `Type something.` remains a terminal-only field. If the separator disappears during navigation, the card becomes stale before confirmation.
- **Codex 0.177 questions**: blocking `item/tool/requestUserInput` uses the server request response; `request_user_input_async` instead publishes `agentMessage.questions`. Each question opens in order, identified by message and index. The app-server adapter steers the native reply envelope into that turn. In a pane the rollout supplies the questions and the screen confirms the queue; Shift+Left opens it, and each selection or written answer is checked in the editor before Enter. A terminal reply closes the matching card, not the whole batch. Fixtures: `harness/codex/test/codex.test.ts`, `packages/executor/test/observe/codex-questions.local.test.ts`.
- **Antigravity (`agy`) feedback survey**: suppressed from opening spurious inbox cards while idle; when a remote message arrives while the survey hides the input box, `PaneInput` dismisses it (`escape`, then `[0] Skip` if still shown) after verifying `holds()` and delivers once the empty idle box appears. Transient `unknown` redraw frames are retried before refusing, and refused screens are logged locally (bounded, stripped) inside the executor without crossing the host link (`OV-10`).

### Why some cells stay `terminal`

Remote answering is intentionally not attempted in four cases — all surfaced immediately with `where` + `OpenRequest.machine` (or headless `attention` `LN-11`), never silently stalled:

1. **Interactive sign-in / OAuth / device-code / API-key entry** (`login_auth`): opens browser callbacks or prompts for secret credentials outside `PANE_KEYS` (`OV-10`).
2. **Checkbox multi-select (`☐`) and free-text terminal fields (`heldOptions`)**: require `space` toggling or arbitrary modal text entry outside `PANE_KEYS` (`OV-10`). Standard options on the same menu remain remotely answerable while only `persists`, `free_text`, and mode-broadening options are held.
3. **Unparseable / novel screen overlays** (`unrecognized_dialog` when `readMenu` returns `undefined`): pressing blind keys violates `OV-5`. Any structured unknown menu (numbered, unnumbered, or single-action continue) is always parsed as an answerable `question` card rather than ignored.
4. **Hand-opened sessions outside `herdr`**: agents-io has no multiplexer screen/key API (`OV-3`, `OV-9`) and declares `input: "none", answers: "none", interrupt: "none"` (`agy` outside `herdr` refuses adoption as `not_readable` because it exposes no session ID outside `herdr`).
