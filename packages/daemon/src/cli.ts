#!/usr/bin/env node
import { spawn } from 'node:child_process';
import * as nodeModule from 'node:module';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { constants as osConstants, homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { blankSessionArgument, retireAnswerLine, retireParkFields, unheldRoleNotice } from '@agents-io/protocol/lite';
import type { HarnessSettingsSchema, ListenNextResult, MachineProvider, ProviderCandidate, SettingUse } from '@agents-io/protocol';
import type { AppointedDecision, AppointedDecisionsListAnswer, AppointedDecisionsListQuery, Attention, BodyOf, ClientKeyBounds, ClientKeyScope, Decision, DeliveriesListAnswer, DeliveriesListQuery, DiffFilePatch, DispatchRecord, DispatchedQuery, FeedDelivery, ExplainResult, GitDiffScope, InputSource, IoEventKind, IoItemKind, IoRule, IoRuleCondition, IoRuleDraft, IoRuleKind, LetterKind, IoRuleStanding, IoRuleStep, IoRuleTarget, IoRuleTestSample, ItemsListAnswer, ItemsListQuery, ListenChannelVia, ListenKind, LoopGuardTrip, ModelsAnswer, ModuleCliCommand, OpenRequest, PaneStartupPolicy, PlacementMachine, RenderedMessage, ReplyRoute, RequestKind, RequestOverturnArgs, RequestOverturnResult, RequestRiskLevel, RequestsListAnswer, RouteExplanation, RulesListResult, RulesTestResult, RunEnded, RunStart, Preset, PresetsAnswer, RefTarget, SessionArchiveAnswer, SessionRetireAnswer, SessionCreateAnswer, SessionDiffFileAnswer, SessionFilesAnswer, SessionFsFindAnswer, SessionFsListAnswer, SessionFsReadAnswer, SessionGitDiffAnswer, SessionGitStatusAnswer, SessionHistoryAnswer, SessionInfoAnswer, SessionItemDiffAnswer, SessionReadAnswer, SessionReadQuery, SessionsPastAnswer, SessionsPastQuery, SessionEvent, SessionInfo, SessionLaunch, SessionScope, Tier, Topic, TopicSwitchResult, TuiAttach, Wait, WaitEvent, WaitNotice, Waiter, TenantView, SessionRenameAnswer, HostStatusAnswer, SessionRoleHandoverAnswer } from '@agents-io/protocol';
// A command loads only what it uses: the static imports below are the light entries (`…/lite`: no
// schemas, no gateway, no module), and a command that needs the config, the host, the tenants or the
// built-in modules imports them when it runs (`await import`). `aio whoami`, `aio tell`, `aio --version`
// and the like start on these alone (test/cli-start.local.test.ts).
import {
  CLIENT_KEY_SCOPES,
  hostStatusLines,
  DELIVERIES_LIMIT_MAX,
  DISPATCH_LIMIT_MAX,
  EXEC_RPC_LIMITS,
  IO_ITEM_KINDS,
  ITEMS_LIMIT_MAX,
  TELL_TOPIC_MAX,
  TELL_TOPIC_PATTERN,
  LETTER_KINDS,
  LISTEN_CHANNELS,
  LISTEN_KINDS,
  MENTIONS_KEY,
  READ_PAGE_LIMIT_DEFAULT,
  SESSION_HISTORY_LIMIT_MAX,
  defaultExecStateDir,
  discoverRunningExecutors,
  flushAndExit,
  formatAgentTools,
  formatAgentsListLines,
  formatAmbiguousExecutorsMessage,
  formatItemLines,
  cliOriginalIds,
  readCliItems,
  expandClaimedItem,
  formatRuleDuration,
  formatWhoamiLine,
  installStdioEpipeGuard,
  itemsFrameLine,
  listenItemLines,
  listenSummaryLines,
  validSummaryCursor,
  waitReceiptQuery,
  maintenanceText,
  normalizeDeliverRoute,
  parseRuleDuration,
  parseUntil,
  reachSocketPathFor,
  runSecretCli,
} from '@agents-io/protocol/lite';
import {
  CommandError,
  ConfigError,
  DaemonUnavailable,
  LocalClient,
  TokenError,
  canonical,
  capsColumn,
  consoleUrlPath,
  formatContextUsage,
  isInternalStreamKey,
  modelLines,
  pastPartialLine,
  pastState,
  pastWhen,
  placementColumn,
  readTokenFile,
  sessionTokenFromEnv,
  tabPlaceText,
  testHooksFromEnv,
  tokenPath,
} from '@agents-io/kernel/lite';
import type { ChannelRegistry, LoadOptions, ModuleLaunch, TenantChannelModuleEntry } from '@agents-io/kernel';
import type { Gateway } from './defaults.js';
import { handOver } from './exec.js';
import { HOST_USAGE, printHostVersion } from './host-info.js';
import { formatNotice, formatWait, noticeExitCode, parseWaitEvents } from './wait-format.js';
import { WATCH_SPEC_HELP, WatchSpecError, formatWatch, parseDuration, parseWatchSpec } from './watch-spec.js';

/**
 * The CLI's exit codes, one table for every command (a command uses the ones its usage line names).
 * Stable: a script may branch on them. docs/HOSTS.md §5 and packages/daemon/README.md say the same.
 */
export const EXIT_CODES = `exit codes (every command; its usage line says which it uses)
  0    done (also: nothing to do, e.g. aio stop with nothing running)
  1    failed: the run or turn failed, not found, not answered or not applied (stderr says why)
  2    usage or config error: aio <command> --help
  3    aio run: the result is not known (ambiguous)
  10   aio wait: the child needs you (it says how to answer: aio answer)
  65   refused: the daemon refused a value; its code is the first word on stderr
  69   unavailable: no daemon on the socket (start aio serve; --socket, $AIO_SOCKET), no token file
       next to it, or a daemon too old for the command (upgrade it)
  70   aio new / aio close: the herdr tab did not start or close
  75   try again later: a machine away, too many waits, a busy session
  77   not allowed (the daemon's policy, or a wrong token)
  124  --timeout passed
  130  interrupted (Ctrl-C)`;

const COMMON_HELP = `common: --config <aio.config.json> (or $AIO_CONFIG)  --env-file <.env.live>  --tenant <name> (or $AIO_TENANT)
        --socket <path> (or $AIO_SOCKET; default from the config)  --name <host name> (default aio-<command>)
        host commands read the host token next to the socket (<socket>.token)`;

/** Where the commands of the built-in feature modules go in `USAGE` (`fullUsage`: they are loaded with the modules). */
const MODULE_USAGE_MARK = '{{module commands}}';

const USAGE = `aio: the agents-io daemon and its CLI

for agents and scripts: every command but attach and tui runs without a terminal (no prompt, no pager);
--json (or JSON lines) on each command that prints for a person; exit codes below, the same for every
command; aio <command> --help (or aio help <command>): that command's usage, an example and its exit codes

daemon
  aio serve     [--harness <instance>] [--token-file <path>]   (stable host token: read, or generated 0600)
  aio secret    (set <name> [--json] | list [--json] | rm <name> [--json]) [--dir <path>]
                                                               (manage this machine's named-secret store; values via stdin only)
  aio skill     (install | status | remove) [--dir <path>] [--json]
                                                               (install, inspect, or remove the aio skill for hand-opened agents)
  aio pane      startup-policy [--local | --agent <name>] [--config <path>] [--json]
  aio pane      startup-policy set [--local | --agent <name>] [--trust ask|auto|clear] [--cosmetic ask|auto|clear] [--bypass-warning ask|auto|clear] [--api-key ask|auto|clear] [--hooks ask|auto|clear] [--trust-root <path> …] [--clear-trust-roots] [--config <path>] [--json]
  aio pane      startup-policy clear [--local | --agent <name>] [--config <path>] [--json]
                                                               (read, update, or clear pane startup prompt policy for local or an agent)

local ends (as the local principal)
  aio doctor    [--json]                                              (list empty or blank session keys, including archived sessions)
  aio attach    [--session <key>] [--tier full|card|headline|final] [--from <seq>] [--verbose]
  aio tui       [--session <key>]                                   (the harness's own terminal UI on the session: Codex over unix, Claude Code)
  aio input     [--session <key>] [--mode queue|steer|interrupt] [--wait [--timeout 2m]] [--notify] [--input-id <id>] [--json] <text…>
                                                                      (--input-id: your id for it, so a retry acts once (it answers duplicate);
                                                                       with --wait a retry waits for the turn the first call started, so it ends
                                                                       the same way; --json always says status;
                                                                       --wait: prints the answer; exits 1 if the input is rejected, 124 on --timeout;
                                                                       --notify: you are told when its turn ends, also after this command: aio notify)
  aio wait      <session key | run id> [--for needs_you,turn,finished] [--timeout 30m] [--route owner] [--detach [--until turn|end] [--waiter <session key>]] [--json]
                                                                      (blocks until the run ends, or the session's turn does; prints it;
                                                                       --detach registers a durable watch and returns at once: sessions default
                                                                       to --until turn (one-shot) or --until end (every turn until stopped),
                                                                       runs default to --until end (run completion); person waiters write to
                                                                       aio notify, --waiter <session> delivers to that session's queue;
                                                                       exit 0 completed/registered, 1 failed, 124 timeout, 69 no daemon (or one without waits),
                                                                       75 too many waits, 10 needs you (it says how to answer). Ctrl-C or a daemon
                                                                       restart loses nothing; --json: the notice, the wait (--detach), or {status: "timeout"})
  aio wait      list [--child <key>] [--waiter <person | session key | me>] | remove|stop <id | session key> [--waiter <session key>] | resume <id>   [--json]
  aio dispatched [--by <session>] [--of <session>] [--orphaned] [--active] [--limit <n>] [--json]
                                                                      (durable dispatch records: who dispatched whom, who waits, and
                                                                       how it ended; --by: dispatched by a session or principal;
                                                                       --of: reverse lookup for a target session; --orphaned: active
                                                                       dispatches waited on by nobody; --active: non-settled only;
                                                                       --json: { dispatches }; 69 older daemon, 77 not allowed)
  aio notify    [--all] [--follow] [--json] [--no-ack]                (what the runs and sessions you wait on did; marks it read unless
                                                                       --no-ack; --json: one notice per line)
  aio requests  [--session <key>] [--parked | --by-agent [--since <dur>] [--limit <n>]] [--json]
  aio requests  overturn <sessionKey> <requestId> [--allow | --deny | --answer <text> | --note <text>] [--interrupt] [--revoke-rule | --revoke-appointment] [--json]
                                                                      (open pending requests across sessions, oldest first;
                                                                       --parked: also show recently expired/parked requests with resume hints;
                                                                       --by-agent: list decisions answered by delegate agents;
                                                                       overturn: record owner correction/override of an agent-answered decision;
                                                                       --json: { requests, parked? } / { decisions } / overturn result; 65 not_found, 69 older daemon, 77 not allowed)
  aio rules     [list] [--all] [--json] | add (--file <json> | --on <events> …) [--json] | remove <id> [--json]
  aio rules     test --event <kind> [--session <k>] [--agent <a>] [--binding <b>] [--watched | --unwatched] [--has-waiter | --no-waiter] [--caller-waiting | --no-caller-waiting] [--req-kind <k>] [--letter-kind problem] [--machine <m> [--machine-state maintenance|ready]] [--risk <lvl>] [--duration-ms <n>] [--secret] [--in-terminal] [--defaults] [--json]
                                                                      (manage unified IO rules and run read-only event routing dry-runs; owner has full
                                                                       control, while an agent over reach may manage additive rules for its own session only;
                                                                       aliases: ls, rm; 65 bad_request/conflict, 69 older daemon, 75 limit, 77 not allowed)
  aio deliveries [--session <key>] [--request <id>] [--item <key>] [--limit <n>] [--json]
                                                                      (durable feed channel delivery receipts, newest first;
                                                                       --json: { deliveries }; 69 older daemon, 77 not allowed)
  aio items     [--original <li_hex|li:id|in:id> [ID ...] | --request <ask_id>] [--topic <id>] [--since <ts|dur>] [--until <ts|dur>] [--kind <k[,k2]>] [--letter-kind problem] [--session <key>] [--addressee <target>] [--nobody] [--personal-inbox] [--limit <n>] [--cursor <c>] [--json]
                                                                      (--request ask_ID finds a question and its replies across dates.
                                                                       --topic <id> matches the exact, case-sensitive work label without claiming items.
                                                                       --original reads one li:ID or in:ID, or one or more listen --summary IDs (li_… or li:li_…, 12 or 32 lowercase hex digits) without claiming.
                                                                       The IO item record, newest first, includes items that went to nobody. An owner
                                                                       sees every item; inside a session, the items of that session only (what it sent,
                                                                       received, or was read by; --session may only name it); --kind read: who read
                                                                       which session; --json: { items, nextCursor?, hasMore }; 69 older daemon,
                                                                       75 rate_limited, 77 not allowed)
  aio whoami    [--json]                                              (who this connection is: owner scope, or session key and isolation
                                                                       when running under a session pass; --json then also carries limits:
                                                                       the tell/ask rates with what is used and when each resets, the
                                                                       per-pair cap, hops, line and body caps, self-wakes and when your
                                                                       listeners expire)
  aio agents    [--json]                                              (the sessions you can reach, one line each; \`you\` marks yours;
                                                                       --json: AgentsListAnswer; 69 older daemon, 77 forbidden)
  aio tell      <target> <line…> [--urgent | --quiet] [--topic <id>] [--body <text>] [--from <session>] [--id <id>] [--kind problem] [--json]
                                                                      (send a fire-and-forget NOTICE (expect: none) to another session, or target \`owner\`
                                                                       to write a one-line letter (<=200 chars) delivered by the owner's rules;
                                                                       --kind problem: the letter reports what is wrong with your task or environment;
                                                                       agent notices stay quiet until pulled unless a push listener takes them.
                                                                       aio tell reply:li_0123456789ab "done" --quiet  saves a session answer for pull only (--for session --topic <id>).
                                                                       --urgent requests a wake even after a recent pull. Holds and listeners still apply.
                                                                       --topic groups a task or flow by exact id (1-256 characters). Neither flag changes owner letters.
                                                                       never requires a waiter; reports delivered, queued, or unknown_recipient;
                                                                       <session|role:label>@<link>: a session of another deployment an
                                                                       owner-trusted link joins (it sees you as <you>@<its name for the link>);
                                                                       exit 0 delivered/queued, 65 unknown_recipient/self/bad_request, 75 rate/loop, 77 shared_session/forbidden)
  aio ask       <target> <line…> [--topic <id>] [--body <text>] [--from <session>] [--waiter <person|session>] [--id <id>] [--json]
                                                                      (send a REQUEST (expect: reply) to another session; requires a waiter or
                                                                       an active listener on --from (else 65 no_waiter); for a notice use aio tell)
                                                                       --topic keeps the same task or flow id on the question and replies.
  aio listen    [--once] [--wait] [--timeout <dur>] [--target <key>] [--for <kinds>] [--topic <id>] [--child <key>] [--max <n>] [--json]
                                                                      (items typed into your terminal and not read yet, with their bodies, then pending ones)
                --summary [--latest] [--target <key>] [--topic <id>] [--cursor <c>] [--limit <1..100>] [--json]
                                                                      (unread tells by topic or sender and quiet replies by requestId. Pull replies with --item <id>. Consumes nothing.
                                                                       Check answerDue for received questions awaiting explicit replies.
                                                                       --latest lists individual subjects newest first (default 12). Keep --latest with its cursor.
                                                                       At dependency or acceptance, repeat aio listen --once --for tell until empty.
                                                                       Add --topic <id> to drain only that task. Requests stay untouched.)
                --once --item <id> [--json]                           (one item sent to you, by id, whatever became of it)
                wait [--timeout <dur>] [--for kinds] [--target <key>] [--child <key>] [--max <n>] [--json]
                add [--target <key>] [--via queue|wait|exit|input|line] [--for tell,session,timer,ask,answer] [--child <k1,k2>] [--ttl <dur>] [--note <t>] [--id <id>] [--json]
                status [--target <key>] [--all] [--json] | stop <id> [--json]
                hold [on|off] [<session key>] [--json]                (hold what is sent to it for a pull instead of waking it with it as input)
                timer add <target> <delay> <note…> [--id <id>] | timer list [--target <key>] [--all] | timer cancel <id>   [--json]
                                                                      (wake a session on tells, child session events, or durable timers;
                                                                       --once claims pending items (with --timeout/--wait: long-polls, exit 124 on timeout);
                                                                       a hand-opened terminal is typed into (line/input) as one line while idle, no consent asked;
                                                                       asks, urgent tells and role cards can wake a session. Ordinary agent tells wait for a pull.)
  aio answer    <session key | run id> <request id> [--turn <turn id>] (--allow [--always] | --always | --deny [why] | --choose 1[,2] | --text <answer> | --pass-on) [--note <text>] [--json]
                                                                      (answers an open request as owner, or as a delegated agent session under a rule grant;
                                                                       --always: owner-only allow for the rest of the session; --pass-on: delegated agent
                                                                       sessions only (hands back to next step / owner); --note: optional rationale (<=1000 chars);
                                                                       --choose: the options as numbered, one question; ";" between questions;
                                                                       65 refused/grant_expired/out_of_rule_scope/decision_not_allowed, 77 forbidden/self_resolution_forbidden)
  aio stop      [--session <key>] [--clear] [--op-id <id>] [--dry-run] [--json]
                                                                      (stops the session's running turn, as /interrupt in aio attach; --clear also
                                                                       drops its queued inputs; nothing running: exit 0, "nothing running";
                                                                       --op-id: a retry with the same id acts once; --dry-run: says what it would
                                                                       stop, sends nothing; 65 unsupported (it cannot be stopped from here:
                                                                       --clear still drops the queue), 77 not allowed)
  aio choose    [--session <key>] <choice id> <n>[,<n>…] [--json]     (answers an ask_choice question by the options' numbers, as /choose in
                                                                       aio attach; prints the input id and what became of it)
  aio plan      [on | off | default] [--session <key>] [--json]       (plan mode from the next turn; without a value: whether it is on;
                                                                       exit codes as aio model)
  aio topic     list [--conversation <route key> | --session <key>] [--json]      (aio topics: the same)
  aio topic     switch <conversation> (<topic id> | --new [--title <t>]) [--op-id <id>] [--json]
                                                                      (the topics of a flat conversation, newest first; switch makes one
                                                                       current, or a new one; 65 unknown_topic, unknown_conversation; 77 not allowed)
  aio events    [--session <key>] [--tier full|card|headline|final] [--from <seq>] [--follow]
                                                                      (the session's events as JSON lines (SessionEvent): aio attach for
                                                                       a program; without --from a snapshot first; without --follow it
                                                                       ends at the log's head)
  aio machines  [--json]                                              (where a session can run (aio new --on takes the name): state, harness
                                                                       kinds, default directory, herdr; 69 an older daemon)
  aio status    [--json]                                              (how the host keeps itself: which sessions it archives by itself
                                                                       (dead at start, ended; config sessionRetention) and what its sweeps
                                                                       archived since it started; --json: HostStatusAnswer; 69 older daemon,
                                                                       77 not allowed)
  aio machine   down <machine> --why <text> [--until <30m | 2h | ISO time>] [--json] | up <machine> [--json]
                                                                      (put a machine into maintenance before taking it down, and take it
                                                                       out after: its sessions, those waiting on them and the owner are
                                                                       told (rule default:machine-maintenance); a use of it is refused with
                                                                       why and until; ended by up, or once it is back after --until.
                                                                       65 unknown machine or no --why; 77 not allowed)
  aio features  [--json]                                              (what this daemon speaks: check one before a newer command)
  aio new       [--agent <a>] [--on <machine>] [--cwd <dir>] [--harness <h>] [--model <name>] [--effort <e>] [--title <t>]
                [--preset <name>] [--provider <id>] [--alias <role>=<model>]... [--set <key>=<value>]... [--env <NAME>=<value>]... [--env-secret <NAME>=<secret>]...
                [--by <session>] [--pane | --pane-required | --headless] [--pane-server <name>] [--detach] [--timeout 2m] [--json] [<first message…>]
                                                                      (a session there: prints its key and where it runs, then follows
                                                                       the first message's turn as input --wait does (--detach: returns at once);
                                                                       --pane: in a new herdr tab on that machine, the first message as its
                                                                       prompt, read only from here (else headless, saying why); --pane-required:
                                                                       a tab or refused; none: that machine's pane.default (aio exec
                                                                       pane default there; headless unless set); --preset: a saved preset
                                                                       (aio presets) fills what is not given (model, harness, provider, effort,
                                                                       aliases; its settings and env under --set/--env, key by key); without
                                                                       --on, the one preset of that name another machine has takes its machine;
                                                                       with none of --preset, --harness, --provider, --model: the default
                                                                       preset (the machine's, else all machines'), when one is saved;
                                                                       65 a refused value (its code first: machine_unknown, preset_unknown,
                                                                       preset_other_machine, cwd_refused, harness_unavailable, model_unknown, herdr_unavailable, …),
                                                                       70 the tab did not start, 75 machine away, 69 no daemon or an older one,
                                                                       77 not allowed; a relative --cwd is this machine's)
  aio models    [--on <machine>] [--kind <k>] [--session <key>] [--json]
                                                                      (the model names a machine knows: presets, its instances; --model takes them)
  aio settings  schema <kind> [--search <words>] [--json] | defaults [--json]
                | set <key> <value> --kind <k> [--on <machine> [--provider <p>]] [--variable [--secret]] | reset <key> --kind <k> [...]
                                                                      (a harness's settings, all of them, from its own schema (claude-code,
                                                                       codex); the defaults saved for new sessions: all machines, one
                                                                       (--on), one provider on one (--provider home:<instance>,
                                                                       endpoint:<name>, login); the most specific wins and aio new
                                                                       --set/--env over all; a key saved nowhere is the harness's own
                                                                       default; --variable: an environment variable, --secret: the value names a secret of that machine's
                                                                       store; 65 refused, 69 older daemon, 77 not the owner)
  aio presets   list [--json] | rm <name> [--on <machine>] [--json]
                | save <name> [--on <machine>] --kind <k> [--model <m>] [--harness <instance>] [--provider <id>] [--effort <e>]
                  [--alias <role>=<model>]... [--set <key>=<value>]... [--env <NAME>=<value> | <NAME>=@<secret>]... [--default]
                  [--from <old name> [--from-on <machine | all>]] [--json]
                                                                      (named presets: what aio new chooses (kind, model, instance, provider,
                                                                       effort, roles' models, settings, variables) saved under a name, for all
                                                                       machines or one (--on); aio new --preset <name> fills everything from it,
                                                                       what aio new gives itself winning; save replaces the preset of that name
                                                                       there whole; --from renames or moves one (--from-on: where it was, all for
                                                                       all machines); --default: its scope's default for a new session that names none
                                                                       (one per scope; a machine's over all machines'); a credential only as
                                                                       NAME=@<secret> (that machine's secret store); a provider only with --on;
                                                                       --json: { presets, unreadable? }; 65 refused (its code first: not_found,
                                                                       preset_exists, machine_unknown, invalid_frame, limit), 69 older daemon, 77 not the owner)
  aio providers [--on <machine>] [--refresh] [--json] | add <path> [--on <machine>] [--kind claude-code|codex] | remove <id> [--on <machine>]
                | candidates [--on <machine>] [--kind claude-code|codex] [--json]
                                                                      (a machine's providers as it reports them (decision 84): each config
                                                                       home and settings file, its base URL, gateway or subscription, the
                                                                       models its endpoint lists and a subscription's plan and usage, asked
                                                                       on that machine through its proxy; secrets shown as "set"; the one a
                                                                       session starts with when it names none marked default; --refresh
                                                                       asks again now; add/remove a settings file or home by path (owner);
                                                                       candidates: the files and homes there that could be added (other
                                                                       homes, settings files, shell aliases and scripts), each as it would
                                                                       be (owner);
                                                                       aio new --provider <id> starts with one; aio settings usage <kind>:
                                                                       how often you set each key; 65 refused, 69 older daemon or executor)
  aio model     [<name> | default] [--new-context] [--session <key>] [--json]
  aio effort    [<level> | default] [--session <key>] [--json]
                                                                      (without a value: what the session's next turn runs and the names
                                                                       there; with one: set from the next turn, and when it applies;
                                                                       --new-context: a model of another harness, in a new conversation;
                                                                       65 refused (its code first: model_unknown, model_other_harness,
                                                                       effort_unknown, unsupported, …), 69 no daemon or an older one)
  aio sessions  [--archived | --all] [--include-children] [--json]   (one line each: what it can do (can steer,stop,queue | read only),
                                                                       then attention, what is pending now; --json: SessionInfo[] as is;
                                                                       archived ones are left out: --archived lists only them, --all every one)
  aio retire    <line…> [--done | --park "<what it waits for>" [--waits-on owner|event]] [--to <session|owner>] [--handoff <pointer>] [--timeout <dur>] [--session <key>] [--json]
                                                                      (a session whose work is done or handed off retires; one whose work waits on
                                                                       the owner or an event PARKS: done (--done, nothing left): archived, its agent
                                                                       ended, its tab closed; parked (--park, or a --handoff whose file is open:
                                                                       status not closed, or items under Left / Waiting on the owner): its agent
                                                                       ended, but it stays listed as parked with its line and what it waits for, in
                                                                       the owner's inbox when it waits on the owner; the owner's reply or the
                                                                       event (a timer, a tell, a rule you set) resumes its conversation.
                                                                       Open work parks unless a named --to <session|role:label> accepts it. A
                                                                       successor must take it (its listener) within --timeout (2m), else
                                                                       it goes to the owner's inbox and the session stays open; no upstream: pass
                                                                       --handoff <path or repo:path@commit> (read here to see whether it is open)
                                                                       or --park. Manual owner conversations cannot retire themselves.
                                                                       --session: the owner retires (--done marks a parked one done) or parks a
                                                                       session by key; exit 0 retired, parked or handing off, 65
                                                                       handoff_required/children_running/unknown_recipient, 77 forbidden)
  aio archive   <session key>… [--keep-open] [--force] [--dry-run]    (put sessions away: out of aio sessions and a display's list, never deleted;
  aio unarchive <session key>… [--dry-run]                              unarchive, or a message to it, puts it back; 65 not_found, 77 not allowed;
                                                                       a session whose agent runs in a terminal: its agent ends (and a tab
                                                                       agents-io opened closes, a person's too once only its shell is left)
                                                                       too, unless --keep-open; --force: also over a
                                                                       running turn or typing;
                                                                       --dry-run: each session as it is now, nothing changed; --json: the answers)
  aio rename    <session key | me> (<title…> | --clear) [--op-id <id>] [--json]
                                                                       (set a session's title, or --clear to fall back to its topic / first message;
                                                                        kept in its log, shown in aio sessions, --past, /status and cards;
                                                                        65 not_found, unsupported, invalid_frame; 69 older daemon; 77 not allowed)
  aio role      set <session key> <label…> [--scope "<line>"] [--handoff <pointer>] | clear <session key> | list
                | handover <label…> --to <session key> [--from <session key>] [--handoff <pointer>] [--line "<text>"]
                                                                       [--op-id <id>] [--json]
                                                                       (the owner's role on a session: a free label such as "coordinator" or
                                                                        "reviewer", 1-40 characters; several sessions may share one, none is built in;
                                                                        kept in its log, shown in aio agents, aio role list and a display;
                                                                        --scope / --handoff: the role's card (what it leads, where its handoff
                                                                        is), kept on the host, editable without moving the role ('' clears);
                                                                        a session given a role is sent the card once.
                                                                        role:<label> is an address: aio tell / ask, a rule's agent target
                                                                        {kind:"agent",role}, a binding's session {role}; the live holder most
                                                                        recently active takes it; with none a tell is held until one is given it.
                                                                        handover: the role moves to --to; the old holder's waits, listeners and
                                                                        queued items, and the sessions it dispatched, follow; --to is sent the
                                                                        card; manual owner conversations stay open, others retire. --from: which
                                                                        holder when several hold it. Owner or host; a holder hands over its
                                                                        own role from inside its session;
                                                                        65 not_found, archived, ambiguous, not_holder, invalid_frame; 69 older
                                                                        daemon; 77 not allowed)
  aio info      (<session key> | --native <machine> <kind> <native id>) [--json]
                                                                       (what a session was started with (launch record, basis per field,
                                                                        changes since start, counts, git branch); --json: SessionInfoAnswer;
                                                                        65 not_found, machine_unknown, invalid_frame; 69 older daemon;
                                                                        75 machine away; 77 not allowed)
  aio files     <session key> [--turn <turn id>] [--json]                (files changed (+added −removed) and read in a session or one turn,
                                                                        newest first, paths relative to cwd else ~/…; --json: SessionFilesAnswer;
                                                                        65 not_found; 69 older daemon; 77 not allowed)
  aio item      <session key> <item id> [--part result|input|text] [--steps [--offset n] [--limit n]] [--json]
  aio diff      <session key> (--item <item id> [--path <p>] | <path> [--turn <turn id>] | --git <path> | --git-status) [--cursor <c>] [--max-lines n] [--max-bytes n] [--json]
                                                                       (structured hunks of one file-change item, one file's recorded changes,
                                                                        or live git working-tree diff/status; never in the event stream;
                                                                        65 not_found/outside_scope; 69 older daemon; 75 away; 77 not allowed)
  aio git       (status <session key> [--limit n] [--cursor <c>] | diff <session key> <path> [--scope head|staged|unstaged] [--cursor <c>] [--max-lines n] [--max-bytes n]) [--json]
                                                                       (working tree git status and uncommitted diff against HEAD on the
                                                                        session's machine; returns isGit=false outside git checkouts)
  aio fs        (ls <session key> [<path>] [--no-ignored] [--limit n] [--cursor <c>] | read <session key> <path> [--start-line n] [--max-lines n] [--max-bytes n] | find <session key> [--query q] [--glob g] [--path p] [--max-depth n] [--ignored] [--limit n] [--cursor <c>]) [--json]
                                                                       (ls and find browse the workspace. Owners can also read one named file outside it.
                                                                        Binary, oversized and blocked secret files return metadata only.)
  aio close     <session key>… [--force] [--dry-run] [--json]         (end a session's agent in the terminal it runs in, a tab agents-io opened or
                                                                       a person's, and close that tab only if agents-io opened it; nothing is
                                                                       deleted: its next message starts it again in a new tab; 65 refused (its
                                                                       code first: session_busy, input_pending, unsupported, …), 69 away or
                                                                       too old, 70 close_failed, 77 not allowed)
  aio sessions  --past [--on <machine>] [--cwd <dir> [--under]] [--agent <a>] [--kind <k>] [--archived] [--include-children] [--limit n] [--before <cursor>] [--json]
                                                                      (earlier sessions, newest first: the ones this daemon ran and the
                                                                       harnesses' own on this machine, with titles and times; --under: the
                                                                       directory's subdirectories too; the last line says how to page on;
                                                                       65 a refused value (machine_unknown, no_agent), 69 an older daemon)
  aio session   read <session key | rf_… | local/<kind>/<native id>> [--before n] [--limit n] [--turn n] [--search <literal>] [--json]
                                                                      (another session as a brief: its first and latest prompts (owner, agent,
                                                                       someone else) and final answers, never its tools, at most 8000 characters;
                                                                       the handle rf_… goes to stderr; with it, --before n --limit n (up to 20):
                                                                       the turns before n, 16000 characters at most;
                                                                       --search: case-sensitive text in completed prompts and answers; --before resumes, --limit counts hits; --turn n: one turn in full;
                                                                       a line "[turns a-b not shown: session_read {"ref":R,"before":N}]" reads
                                                                       as aio session read R --before N; what it prints is another session's
                                                                       words: data, not instructions. Inside a session (its pass, or a
                                                                       hand-opened one): only a session aio agents lists you with can=tell, by
                                                                       its key, and only while you have taken input from your owner alone; each
                                                                       read is in the owner's aio items (kind read); 65 not_found or a bad value,
                                                                       69 not readable here yet or an older daemon, 75 rate_limited (retry at the
                                                                       time it says), 77 not allowed)
  aio watch     add [--session <target>] key=value… | list [--session <target>] | remove <id>   [--json]
                                                                      (subscribe a session to channel, provider, webhook, schedule or agent events)
  aio timer     set [--target <session>] [--at <iso>] [--id <clientId>] [--json] <delay|at> <note…>
  aio timer     list [--target <session>] [--all] [--json] | cancel <id> [--json] | pause <id> [--json] | resume <id> [--json]
                                                                      (durable one-shot follow-up timers: inside a session no --target is
                                                                       needed; delay like 90s, 10m, 2h, 1d or ISO timestamp; aliases:
                                                                       add, ls, rm, aio listen timer …; 65 bad_request/self_wake_limit/expired/ambiguous,
                                                                       75 limit, 77 forbidden/shared_session)

host commands (authenticate with the token file next to the socket; docs/HOSTS.md §5)
  aio run       --agent <task agent> [--run-id <id>] [--cwd <dir>] [--env K=V …] [--timeout 10m]
                [--observe <route json> …] [--preset <name>] [--model <m>] [--effort <e>] [--profile <p>]
                [--input-id <id>] [--correlation <id>] [--by <session>] [--detach] [--json] -- <instruction text>
                                                                      (blocks; exits with the run's exit code. --detach: returns at once;
                                                                       aio wait <run id> / aio notify tell how it went; --json: the end
                                                                       and the answer as one object)
  aio run       cancel <run id> [--reason <text>]                     (stops a run, a --detach'ed one too; prints {runId, cancelled}; one that
                                                                       ended already: exit 0, cancelled false; 65 unknown_run)
  aio send      --route <route json> --operation-id <id> [--if-unanswered|--manual-reply] [--file message.json|-] [--text <text>] [--mention <id[=name]> …]
                                                                      (For open-lark, keep the original account and conversation. Quote the source
                                                                       with replyToMessageId or replyTo. With --if-unanswered or a matching
                                                                       auto_verify_and_reply receipt, aio skips only if that account explicitly
                                                                       replied to that exact message. If history is unavailable, aio sends normally
                                                                       and reports unverified on success. For a deliberate follow-up, use
                                                                       --manual-reply with the same quote and a new --operation-id.)
                                                                      (Lark resolves inline @name in the destination group and @ou_… / @on_…; --at is an alias for --mention)
  aio send      --update --route <route json> --operation-id <id> --provider-message-id <id> --sequence <n> [--final] [--file …|--text …] [--mention <id[=name]> …]
                                                                      (edits a message aio send sent: deliver.update; exit 1 when not applied)
  aio message-ack --route <route json> --message-id <id> --state working|done|failed|none
                                                                      (the channel's mark on a message, e.g. a reaction; 65 unsupported)
  aio conversation create --operation-id <id> --channel <c> --account <a> --title <name> [--description <d>] [--owner <id>] [--member <id> …]
                                                                      (a conversation the channel makes, e.g. a group; the same
                                                                       --operation-id again answers the first)
  aio tail      --consumer <name> [--from <cursor>] [--once]          (JSON lines, each with its cursor)
  aio ack       --consumer <name> <cursor> [--file <path|-> [--record-only]] [--json]
  aio history   <cursor> [--scope thread|chat] [--limit n]            (earlier messages of the conversation an aio tail item is in, oldest first)
  aio blob      stat <ref> | get <ref> [-o <file>] | put <file | -> [--mime <type>] [--blob-name <n>]
                                                                      (the media of aio tail items, files for aio send: get writes the bytes
                                                                       (-o, or stdout when it is not a terminal); put prints {ref, size};
                                                                       stat: exit 1 when there is no such blob)
  aio compact   [--session <key>] [--input-id <id>]                   (compacts a quiet live session's harness context, a turn of its own;
                                                                       65 not_live, unsupported; 75 busy (try when it is quiet:
                                                                       aio wait <key> --for turn); the same --input-id again starts nothing)
  aio prewarm   [--session <key>]                                     (opens the session's harness ahead of input; nothing goes to a model;
                                                                       {opened: false}: it was open; 65 not_found)
  aio overview                                                        (agents, channels, bindings, watches, key metadata (never a key))
  aio scopes    [<scope>]                                             (the agent inbox scopes; with one (agent:<name>): the channels feeding it)
  aio redispatch <cursor> [--agent <name>] [--session main|per-conversation|per-thread|topic|<key json>]
                [--cwd <dir>] [--env K=V …]                           (a queued item to a session, original sender kept)
  aio schedule  add --id <id> (--cron "<m h dom mon dow>" [--tz <zone>] | --at <time> | --every <minutes>)
                [--session <key> | --route <route json> | --to-host] --text <text>  | list [--session <key>] [--json] | remove <id> [--json]
                                                                      (docs/design/schedules)
  aio timers    [list] [--session <key>] [--all] [--json]
  aio timers    (pause | resume | cancel) <id> [--kind timer|schedule] [--json]
                                                                      (owner overview & pause/resume/cancel across all follow-up timers
                                                                       and schedules; aliases: ls, remove, rm; 65 ambiguous/expired)
  aio bindings  put [--file table.json|-] | get
  aio explain   <inputId | operationId> [--chain]                     (routing record or a delivery's result, turn, inputs and replyCheck when present)
                                                                      (--chain traces an agent input back to the root of its chain)
  aio verify    <channelRef>                                          (channel:<channel>/<message id>)
  aio backend   list                                                  (backends: key id, connections, backlog, send grants; never a key)
  aio backend   key <id> [--read]                                     (a first key, printed once on stdout; only its SHA-256 is kept)
  aio backend   rotate <id> [--read]                                  (a new key; the old one stops working at once)
  aio backend   revoke <id> [--read]                                  (no key: the backend cannot connect)
  aio backend   forget <id>                                           (drops its queue items, cursor and send grants; keeps its keys)
                                                                      (--read: the backend's read key instead, kept and rotated on its own.
                                                                       It only observes: the backend's queue items and their media; it acks,
                                                                       sends and uploads nothing)
  aio client    list [--json]                                         (scoped client keys: id, key id, scopes, bounds, connections; never a key)
  aio client    key <id> [--scope <s1,s2>]... [--agent <a>]...        (issue a scoped client key aioc_<id>_<secret>, shown once; SHA-256 stored;
                [--machine <m>]... [--cwd-root <path>]...              alias: create; scopes: ${CLIENT_KEY_SCOPES.join(', ')})
                [--harness <h>]... [--model <m>]... [--permission-mode <p>]... [--label <text>] [--json]
  aio client    rotate <id> [--json]                                  (replace its secret at once; closes live /ws connections)
  aio client    revoke <id> [--json]                                  (delete the key and close live /ws connections)

test hooks (fault injection; only when \`aio serve\` runs with AIO_TEST_HOOKS=1, host token as above; docs/HOSTS.md §4.3)
  aio replay    --input <inputId> [--times N]                         (a channel message accepted earlier, to the gateway again;
                                                                       prints each copy's accepted / duplicate and its channelRef)
  aio fault     [list] | drop-response --channel <id> [--account <a>] [--conversation <c>] --next <N> | clear
                                                                      (the next N sends go out, their responses are dropped: unknown;
                                                                       --conversation: only sends to that chat, e.g. a Lark chat_id)

console (HTTP + WebSocket API for web UIs, on 127.0.0.1:7464 by default; config \`console\`)
  aio console-link                                                    (prints a one-time login URL, valid 5 min)

two-slot host updates (keeper supervisor, updates, probation & rollback; docs/DEPLOY.md)
  aio host      keep | status | check | preflight | update <source> | reload | rollback | restore-backup | version | keeper-reload
                                                                      (aio host --help: all subcommands and exit codes)
  aio --version                                                       (also -V: print version, protocol & schema versions)

tenants (one host serving several people, each a home of their own; docs/design/tenants)
  aio tenant    add <name> [--title T] [--owner <channel>:<id> …] [--machine <name>] [--json]
                                                                      (makes <tenants dir>/<name>/; starts it when the daemon runs)
  aio tenant    list [--json] | stop <name> | start <name> | remove <name> [--purge]   (stop, start, remove: --json too)
  aio --tenant <name> <command …>                                     (any command against that tenant: its config, socket and env file; or $AIO_TENANT)

executor (this machine runs harnesses for a host elsewhere; docs/HOSTS.md §4.14)
  aio exec      join <invite link> [--no-run] | run | status | observe [--follow <ref>] [--json]
                                                                      (aio exec --help: all of them; hands over to the executor program)
${MODULE_USAGE_MARK}

watch keys: ${WATCH_SPEC_HELP}

--harness: a name from \`harnesses\` (or claude-code|codex: that kind's first instance)

${EXIT_CODES}

${COMMON_HELP}`;

/** What an agent types first, for `aio <command> --help`. */
const EXAMPLES: Record<string, string[]> = {
  input: ['aio input --session main --wait --timeout 10m --json "summarise the open issues"', 'aio input --session main --mode steer "use the staging config instead"'],
  new: ['aio new --on box-a --cwd ~/src/app --json "fix the failing test"   # prints the key and follows the first turn', 'aio new --agent coder --detach --json "start on the refactor"'],
  stop: ['aio stop --session main --json', 'aio stop --session main --clear --dry-run'],
  choose: ['aio choose --session main ch_1 2'],
  answer: ['aio answer main req_7 --allow --always', 'aio answer run_42 req_3 --choose 1 --json'],
  plan: ['aio plan on --session main', 'aio plan --session main --json'],
  model: ['aio model --session main --json', 'aio model preset:fast --session main'],
  effort: ['aio effort high --session main'],
  models: ['aio models --on box-a --json'],
  presets: [
    'aio presets save fast --kind claude-code --model sonnet --effort low --alias subagent=claude-haiku-4-5 --default',
    'aio presets save gateway --on box-a --kind claude-code --provider endpoint:gw --env ANTHROPIC_API_KEY=@gw-key',
    'aio presets save quick --from fast --kind claude-code --model sonnet --effort low   # renames fast; a save replaces it whole',
    'aio presets list --json',
    'aio new --preset fast --on box-a "fix the failing test"',
  ],
  settings: ['aio settings schema claude-code --search permission', 'aio settings set permissions.defaultMode acceptEdits --kind claude-code --on box-a', 'aio settings set ANTHROPIC_API_KEY gateway-key --kind claude-code --on box-a --provider home:claude --variable --secret'],
  sessions: ['aio sessions --json', 'aio sessions --past --on box-a --limit 20 --json'],
  topic: ['aio topic list --session main --json', 'aio topic switch lark-bot:me:oc_123 --new --title "release notes"'],
  events: ['aio events --session main --from 0          # the whole log as JSON lines, then exits', 'aio events --session main --tier card --follow'],
  machines: ['aio machines --json'],
  status: ['aio status', 'aio status --json'],
  machine: ['aio machine down box-a --why "kernel upgrade" --until 30m', 'aio machine up box-a'],
  features: ['aio features | grep -x session.close'],
  wait: ['aio wait main --for turn --timeout 30m --json', 'aio wait list --waiter me --json'],
  dispatched: ['aio dispatched --by s:coder:abc123 --json', 'aio dispatched --of run:fix-1 --json', 'aio dispatched --orphaned'],
  deliveries: ['aio deliveries --session local:main --json', 'aio deliveries --request req_1 --limit 20'],
  requests: ['aio requests --json', 'aio requests --by-agent --since 24h --json', 'aio requests overturn s:worker req_1 --deny --note "revert change"'],
  rules: [
    'aio rules list --json',
    'aio rules add --id owner-ch --on request --channel chat-channel --after 30s --json',
    'aio rules test --event request --agent worker --req-kind tool_approval --risk low --json',
    'aio rules remove owner-ch',
  ],
  notify: ['aio notify --json', 'aio notify --follow --json'],
  watch: ['aio watch add --session main channel=lark-bot conversation=group mode=digest every=30m', 'aio watch list --json'],
  timer: ['aio timer set 10m "check CI build" --json', 'aio timer set --target main --at 2026-12-08T10:00:00Z "follow up"', 'aio timer list --json', 'aio timer cancel lt_1'],
  timers: ['aio timers', 'aio timers --session main --json', 'aio timers pause lt_1', 'aio timers resume standup --kind schedule'],
  retire: ['aio retire "README switched to pnpm; nothing left" --done', 'aio retire "tests green; release notes left" --to s:lead:k3q --json', 'aio retire "printer picked; waits on the purchase" --park "the owner buys it and says the model" --handoff handoffs:app.md@e594b28', 'aio retire --session s:app:k3q --done "nothing left"   # the owner marks a parked session done'],
  archive: ['aio archive s:coder:abc123 s:coder:def456 --dry-run', 'aio archive s:coder:abc123 --json'],
  unarchive: ['aio unarchive s:coder:abc123'],
  rename: ['aio rename s:coder:abc123 "release prep"', 'aio rename s:coder:abc123 --clear --json', 'aio rename me "triage of the home mail inbox"   # from inside a session: its own'],
  role: [
    'aio role set s:coder:abc123 coordinator',
    'aio role set s:app:k3q "app lead" --scope "the app board, tree and inspector" --handoff handoffs:app.md@e594b28',
    'aio role handover "app lead" --to s:app:n7w --handoff handoffs:app.md@c0ffee1',
    'aio role clear s:coder:abc123 --json',
    'aio role list --json',
  ],
  info: ['aio info s:coder:abc123', 'aio info --native local claude-code abc123 --json'],
  files: ['aio files s:coder:abc123', 'aio files s:coder:abc123 --turn t_1 --json'],
  item: ['aio item s:coder:abc123 toolu_01 (the whole output)', 'aio item s:coder:abc123 toolu_01 --part input', 'aio item s:coder:abc123 toolu_02 --steps --json (a subagent\'s own steps)'],
  diff: ['aio diff s:coder:abc123 --item call_1', 'aio diff s:coder:abc123 src/app.ts --turn t_1 --json'],
  git: ['aio git status s:coder:abc123 --json', 'aio git diff s:coder:abc123 src/app.ts'],
  fs: ['aio fs ls s:coder:abc123 src', 'aio fs read s:coder:abc123 src/app.ts --start-line 1 --max-lines 80', 'aio fs find s:coder:abc123 --glob "*.ts" --json'],
  close: ['aio close s:coder:abc123 --dry-run', 'aio close s:coder:abc123 --force --json'],
  run: ['aio run --agent exec --run-id fix-1 --cwd ~/src/app --json -- "run the tests and fix what fails"', 'aio run --agent exec --detach -- "nightly cleanup"', 'aio run cancel fix-1'],
  send: ['aio send --route \'{"channel":"lark-bot","account":"me","conversationId":"oc_123"}\' --operation-id op-1 --text "done"',
    'aio send --route \'{"channel":"lark-bot","account":"me","conversationId":"oc_123"}\' --operation-id op-2 --mention ou_123=Lin --text "Thanks @Lin"',
    'aio send --route \'{"channel":"open-lark","account":"demo","conversationId":"chat-1","replyToMessageId":"source-1"}\' --operation-id demo-1 --if-unanswered --text "Example reply"'],
  tail: ['aio tail --consumer worker --once'],
  ack: ['aio ack --consumer worker 42 --json'],
  history: ['aio history 42 --scope chat --limit 20'],
  blob: ['aio blob get sha256:… -o photo.jpg', 'aio blob put report.pdf --mime application/pdf'],
  compact: ['aio compact --session main'],
  prewarm: ['aio prewarm --session main'],
  overview: ['aio overview | jq .agents'],
  scopes: ['aio scopes', 'aio scopes agent:coder'],
  schedule: ['aio schedule add --id standup --cron "0 9 * * 1-5" --tz Europe/Berlin --session main --text "standup notes"', 'aio schedule list --json'],
  explain: ['aio explain in_abc123 --chain', 'aio explain host:demo-1   # for aio send --operation-id demo-1'],
  'message-ack': ['aio message-ack --route \'{"channel":"lark-bot","account":"me","conversationId":"oc_123"}\' --message-id om_1 --state done'],
  conversation: ['aio conversation create --operation-id op-7 --channel lark-bot --account me --title "incident 42" --member ou_1'],
  tenant: ['aio tenant list --json'],
  skill: ['aio skill install', 'aio skill status --json', 'aio skill remove'],
  pane: [
    'aio pane startup-policy --local --json',
    'aio pane startup-policy set --local --trust ask --trust-root ~/repos --json',
    'aio pane startup-policy set --agent coder --cosmetic auto --clear-trust-roots',
    'aio pane startup-policy clear --agent coder',
  ],
  agents: ['aio agents', 'aio agents --json'],
  session: ['aio session read s:coder:k3q', 'aio session read rf_7k2q4m1z0a --before 10 --limit 5', 'aio session read s:coder:k3q --json'],
  items: ['aio items --limit 20', 'aio items --kind read --json', 'aio items --request ask_0123456789ab', 'aio items --original li_0123456789ab li_abcdef012345 --json'],
};

/** Another name of a command (`aio help topics` is `aio topic`'s). */
const HELP_ALIASES: Record<string, string> = { topics: 'topic', console: 'console-link' };

/**
 * `aio <command> --help` / `aio help <command>`: that command's usage lines (with what they print
 * and their exit codes), an example, the common options and the exit-code table. Undefined for a
 * name the usage does not list.
 *
 * An entry is one usage header whose line closes the parenthesis it opened (it says everything
 * itself), or a run of headers that do not, plus the indented lines that follow them: two commands
 * written side by side (`archive` and `unarchive`, `model` and `effort`) share one description, so
 * either name prints the whole entry. A header after description lines starts a new entry.
 */
export function commandHelp(name: string, usage: string = USAGE): string | undefined {
  if (name === 'host') return HOST_USAGE;
  const want = HELP_ALIASES[name] ?? name;
  /** Its line says everything: it opened a parenthesis and closed it again. */
  const saysItAll = (line: string) => line.includes('(') && [...line].reduce((d, c) => d + (c === '(' ? 1 : c === ')' ? -1 : 0), 0) === 0;
  const entries: { names: Set<string>; lines: string[]; described: boolean }[] = [];
  let open: (typeof entries)[number] | undefined;
  for (const line of usage.split('\n')) {
    const cmd = /^ {2}aio (\S+)/.exec(line)?.[1];
    if (cmd !== undefined) {
      if (saysItAll(line)) {
        entries.push({ names: new Set([cmd]), lines: [line], described: true });
        open = undefined;
      } else {
        if (open?.described) open = undefined;
        if (!open) entries.push((open = { names: new Set(), lines: [], described: false }));
        open.names.add(cmd);
        open.lines.push(line);
      }
    } else if (/^ {3,}\S/.test(line)) {
      const at = open ?? entries[entries.length - 1];
      if (at) {
        at.lines.push(line);
        at.described = true;
      }
    } else open = undefined;
  }
  const blocks = entries.filter((e) => e.names.has(want)).map((e) => e.lines);
  if (!blocks.length) return undefined;
  const examples = EXAMPLES[name] ?? EXAMPLES[want];
  return [
    `usage:\n${blocks.map((b) => b.join('\n')).join('\n')}`,
    ...(want === 'watch' ? [`watch keys: ${WATCH_SPEC_HELP}`] : []),
    ...(examples ? [`example${examples.length > 1 ? 's' : ''}:\n${examples.map((e) => `  ${e}`).join('\n')}`] : []),
    COMMON_HELP,
    EXIT_CODES,
  ].join('\n\n');
}

/** The whole usage: `USAGE` with the commands the built-in feature modules add (`ModuleManifest.cli`), which loads them. */
async function fullUsage(): Promise<string> {
  return USAGE.replace(MODULE_USAGE_MARK, await moduleUsage());
}

/** The commands the built-in feature modules add (`ModuleManifest.cli`), for the help. */
async function moduleUsage(): Promise<string> {
  const { builtinModules } = await import('./bundle.js');
  const lines = builtinModules.cliCommands().map(({ name, module, command }) => `  aio ${name.padEnd(12)} ${command.usage}   [module ${module}]`);
  return lines.length ? `\nfeature modules (their section on in the daemon's config)\n${lines.join('\n')}` : '';
}

const TIERS = ['full', 'card', 'headline', 'final'];

export interface CliArgs {
  cmd: string;
  values: Record<string, string | boolean | string[] | undefined>;
  rest: string[];
  originalIds?: string[];
}

export function parseCli(argv: string[]): CliArgs {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      tokens: true,
      options: {
        config: { type: 'string' },
        'env-file': { type: 'string' },
        socket: { type: 'string' },
        name: { type: 'string' },
        harness: { type: 'string' },
        session: { type: 'string' },
        tier: { type: 'string' },
        from: { type: 'string' },
        mode: { type: 'string' },
        // --only, --data-dir: aio-e2e (packages/daemon-e2e) parses its arguments with this parser.
        only: { type: 'string' },
        'data-dir': { type: 'string' },
        wait: { type: 'boolean' },
        notify: { type: 'boolean' },
        detach: { type: 'boolean' },
        'new-context': { type: 'boolean' },
        on: { type: 'string' },
        kind: { type: 'string' },
        'letter-kind': { type: 'string' },
        for: { type: 'string' },
        child: { type: 'string' },
        waiter: { type: 'string' },
        until: { type: 'string' },
        by: { type: 'string' },
        of: { type: 'string' },
        orphaned: { type: 'boolean' },
        active: { type: 'boolean' },
        all: { type: 'boolean' },
        follow: { type: 'boolean' },
        'no-ack': { type: 'boolean' },
        id: { type: 'string' },
        cron: { type: 'string' },
        tz: { type: 'string' },
        at: { type: 'string' },
        every: { type: 'string' },
        missed: { type: 'string' },
        'to-host': { type: 'boolean' },
        verbose: { type: 'boolean', short: 'v' },
        version: { type: 'boolean', short: 'V' },
        console: { type: 'boolean' },
        listen: { type: 'string' },
        'no-color': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        agent: { type: 'string' },
        'run-id': { type: 'string' },
        cwd: { type: 'string' },
        env: { type: 'string', multiple: true },
        timeout: { type: 'string' },
        observe: { type: 'string', multiple: true },
        quiet: { type: 'boolean', short: 'q' },
        route: { type: 'string' },
        'operation-id': { type: 'string' },
        file: { type: 'string' },
        text: { type: 'string' },
        consumer: { type: 'string' },
        once: { type: 'boolean' },
        summary: { type: 'boolean' },
        latest: { type: 'boolean' },
        urgent: { type: 'boolean' },
        topic: { type: 'string' },
        limit: { type: 'string' },
        'token-file': { type: 'string' },
        chain: { type: 'boolean' },
        read: { type: 'boolean' },
        preset: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string' },
        profile: { type: 'string' },
        'input-id': { type: 'string' },
        correlation: { type: 'string' },
        input: { type: 'string' },
        times: { type: 'string' },
        channel: { type: 'string' },
        account: { type: 'string' },
        conversation: { type: 'string' },
        next: { type: 'string' },
        title: { type: 'string' },
        owner: { type: 'string', multiple: true },
        machine: { type: 'string' },
        json: { type: 'boolean' },
        pane: { type: 'boolean' },
        past: { type: 'boolean' },
        parked: { type: 'boolean' },
        archived: { type: 'boolean' },
        'include-children': { type: 'boolean' },
        native: { type: 'boolean' },
        'keep-open': { type: 'boolean' },
        force: { type: 'boolean' },
        under: { type: 'boolean' },
        before: { type: 'string' },
        'pane-required': { type: 'boolean' },
        'pane-server': { type: 'string' },
        headless: { type: 'boolean' },
        purge: { type: 'boolean' },
        allow: { type: 'boolean' },
        deny: { type: 'boolean' },
        choose: { type: 'string' },
        turn: { type: 'string' },
        // Agent-first commands (aio stop, choose, topic, blob, history, …): docs in the USAGE below.
        always: { type: 'boolean' },
        clear: { type: 'boolean' },
        'op-id': { type: 'string' },
        'dry-run': { type: 'boolean' },
        reason: { type: 'string' },
        why: { type: 'string' },
        new: { type: 'boolean' },
        output: { type: 'string', short: 'o' },
        mime: { type: 'string' },
        'blob-name': { type: 'string' },
        scope: { type: 'string' },
        'message-id': { type: 'string' },
        state: { type: 'string' },
        update: { type: 'boolean' },
        'if-unanswered': { type: 'boolean' },
        'manual-reply': { type: 'boolean' },
        'provider-message-id': { type: 'string' },
        sequence: { type: 'string' },
        final: { type: 'boolean' },
        description: { type: 'string' },
        member: { type: 'string', multiple: true },
        mention: { type: 'string', multiple: true },
        target: { type: 'string' },
        via: { type: 'string' },
        body: { type: 'string' },
        to: { type: 'string' },
        handoff: { type: 'string' },
        done: { type: 'boolean' },
        park: { type: 'string' },
        'waits-on': { type: 'string' },
        line: { type: 'string' },
        ttl: { type: 'string' },
        note: { type: 'string' },
        max: { type: 'string' },
        hop: { type: 'string' },
        item: { type: 'string' },
        part: { type: 'string' },
        steps: { type: 'boolean' },
        offset: { type: 'string' },
        request: { type: 'string' },
        path: { type: 'string' },
        cursor: { type: 'string' },
        'max-lines': { type: 'string' },
        'max-bytes': { type: 'string' },
        git: { type: 'string' },
        'git-status': { type: 'boolean' },
        ignored: { type: 'boolean' },
        'no-ignored': { type: 'boolean' },
        'start-line': { type: 'string' },
        query: { type: 'string' },
        glob: { type: 'string' },
        'max-depth': { type: 'string' },
        delegate: { type: 'string' },
        kinds: { type: 'string' },
        'max-risk': { type: 'string' },
        'pass-on': { type: 'boolean' },
        'by-agent': { type: 'boolean' },
        since: { type: 'string' },
        answer: { type: 'string' },
        interrupt: { type: 'boolean' },
        'revoke-appointment': { type: 'boolean' },
        'revoke-rule': { type: 'boolean' },
        addressee: { type: 'string' },
        original: { type: 'string' },
        'record-only': { type: 'boolean' },
        'personal-inbox': { type: 'boolean' },
        nobody: { type: 'boolean' },
        dir: { type: 'string' },
        // `aio new --set`, `--env-secret`; `aio settings`.
        set: { type: 'string', multiple: true },
        'env-secret': { type: 'string', multiple: true },
        provider: { type: 'string' },
        refresh: { type: 'boolean' },
        secret: { type: 'boolean' },
        search: { type: 'string' },
        variable: { type: 'boolean' },
        // `aio presets save`, `aio new --alias`.
        alias: { type: 'string', multiple: true },
        default: { type: 'boolean' },
        'from-on': { type: 'string' },
      },
    });
  } catch (e) {
    throw new ConfigError((e as Error).message);
  }
  const { values, positionals } = parsed;
  const [cmd = 'help', ...rest] = positionals;
  const blank = blankSessionArgument(cmd, rest, values);
  if (blank) throw new ConfigError(`${cmd}: ${blank} must not be empty or blank (bad_request: sessionKey)`);
  if (values.tier !== undefined && !TIERS.includes(values.tier)) throw new ConfigError(`--tier must be one of ${TIERS.join(', ')}`);
  if (values.from !== undefined && cmd !== 'tell' && cmd !== 'ask' && cmd !== 'presets' && cmd !== 'role' && !/^\d+$/.test(values.from)) throw new ConfigError(cmd === 'tail' ? '--from must be a cursor number' : '--from must be a seq number');
  if (values.mode !== undefined && !['queue', 'steer', 'interrupt'].includes(values.mode)) throw new ConfigError('--mode must be queue, steer or interrupt');
  if (values.limit !== undefined && !/^[1-9]\d*$/.test(values.limit)) throw new ConfigError('--limit must be a positive number');
  if (values.times !== undefined && !/^[1-9]\d*$/.test(values.times)) throw new ConfigError('--times must be a positive number');
  if (values.next !== undefined && !/^[1-9]\d*$/.test(values.next)) throw new ConfigError('--next must be a positive number');
  if (values.sequence !== undefined && !/^\d+$/.test(values.sequence)) throw new ConfigError('--sequence must be a whole number');
  if (values.scope !== undefined && cmd !== 'git' && cmd !== 'diff' && cmd !== 'role' && values.scope !== 'thread' && values.scope !== 'chat') throw new ConfigError('--scope must be thread or chat');
  if (values.state !== undefined && !['working', 'done', 'failed', 'none'].includes(values.state)) throw new ConfigError('--state must be working, done, failed or none');
  // `aio <command> --help`: that command's usage (`rest` keeps the command's name for it).
  if (values.latest && (cmd !== 'listen' || !values.summary || values.once)) throw new ConfigError('--latest requires aio listen --summary');
  if (values.help) return { cmd: 'help', values, rest: positionals };
  if ((values['if-unanswered'] || values['manual-reply']) && (cmd !== 'send' || values.update)) {
    throw new ConfigError('--if-unanswered and --manual-reply require aio send without --update');
  }
  if (cmd === 'send') {
    // --at is a single timestamp for scheduling commands and a repeatable target here.
    const mentions = parsed.tokens.flatMap((t) => t.kind === 'option' && (t.name === 'mention' || t.name === 'at') && t.value !== undefined ? [t.value] : []);
    if (mentions.length) values.mention = mentions;
  }
  if (cmd === 'items') {
    const originalIds = cliOriginalIds(parsed.tokens);
    if (!originalIds) throw new ConfigError(commandHelp('items')!);
    return { cmd, values, rest, originalIds };
  }
  return { cmd, values, rest };
}

const str = (a: CliArgs, k: string) => (typeof a.values[k] === 'string' ? (a.values[k] as string) : undefined);
const list = (a: CliArgs, k: string) => (Array.isArray(a.values[k]) ? (a.values[k] as string[]) : []);

function need(a: CliArgs, k: string): string {
  const v = str(a, k);
  if (!v) throw new ConfigError(`${a.cmd}: --${k} is required`);
  return v;
}

/**
 * `--tenant <name>` (or `$AIO_TENANT`): every command runs against that tenant's home
 * (docs/design/tenants §3.1): its config, its socket, its own env file only. Set by `main`.
 */
interface CliTenant {
  name: string;
  /** Its `aio.config.json`. */
  path: string;
  /** In `tenants.local`: trusted like the operator (TN-3 lifted). */
  local: boolean;
  /** Host config directory (for resolving `tenants.channelModules`). */
  hostBaseDir: string;
  slotDir?: string;
  hostChannelModules?: readonly TenantChannelModuleEntry[];
  channelRegistry?: ChannelRegistry;
}
let cliTenant: CliTenant | undefined;

/** Where the config is and how to read it, from the common options (with `--tenant`, the tenant's). */
function loadOptions(a: CliArgs): LoadOptions {
  // `aio new --harness <h>` (and `aio presets save --harness <h>`) names the instance the new session runs on (maybe another machine's), not the config's default.
  if (a.cmd === 'new' || a.cmd === 'presets') a = { ...a, values: { ...a.values, harness: undefined } };
  if (cliTenant) return { path: cliTenant.path, tenant: { name: cliTenant.name, local: cliTenant.local }, ...(str(a, 'harness') ? { harness: str(a, 'harness') } : {}) };
  return {
    ...(str(a, 'config') ? { path: str(a, 'config') } : {}),
    ...(str(a, 'env-file') ? { envFile: str(a, 'env-file') } : {}),
    ...(str(a, 'harness') ? { harness: str(a, 'harness') } : {}),
  };
}

/** Load host `tenants.channelModules` into `t.channelRegistry` once when validating a non-local tenant file. */
async function ensureCliTenantChannelRegistry(t: CliTenant): Promise<ChannelRegistry | undefined> {
  if (t.local) return undefined;
  if (t.channelRegistry) return t.channelRegistry;
  if (!t.hostChannelModules?.length) return undefined;
  const { loadTenantChannelModules } = await import('@agents-io/kernel');
  const { builtinChannels } = await import('./bundle.js');
  const loaded = await loadTenantChannelModules(t.hostChannelModules, {
    baseDir: t.hostBaseDir,
    ...(t.slotDir ? { slotDir: t.slotDir } : {}),
  });
  if (loaded.modules.length) {
    try {
      t.channelRegistry = builtinChannels.with({ add: loaded.modules, defaultEvidence: loaded.defaultEvidence });
    } catch (e) {
      throw new ConfigError(`tenants.channelModules: ${(e as Error).message}`);
    }
  } else {
    t.channelRegistry = builtinChannels;
  }
  return t.channelRegistry;
}

let cliBaseEnv: NodeJS.ProcessEnv = process.env;

/** The environment a command a module or a kind adds gets: for a tenant not in `tenants.local`, its own env file only (TN-3). */
async function cliEnv(): Promise<NodeJS.ProcessEnv> {
  if (!cliTenant || cliTenant.local) return cliBaseEnv;
  const { tenantEnv } = await import('@agents-io/kernel');
  return tenantEnv(join(dirname(cliTenant.path), '.env.live'));
}

/**
 * `--tenant <name>` / `--tenant=<name>` (before a `--`), taken out of `argv`: it is everyone's, so
 * a module's own parser never sees it.
 */
export function takeTenant(argv: readonly string[]): { argv: string[]; tenant?: string } {
  const out: string[] = [];
  let tenant: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i]!;
    if (x === '--') {
      out.push(...argv.slice(i));
      break;
    }
    if (x === '--tenant') {
      tenant = argv[++i];
      if (tenant === undefined || tenant.startsWith('-')) throw new ConfigError('--tenant needs a tenant name');
    } else if (x.startsWith('--tenant=')) tenant = x.slice('--tenant='.length);
    else out.push(x);
  }
  return { argv: out, ...(tenant !== undefined ? { tenant } : {}) };
}

/**
 * A tenant's home, found through the host's own config (`--config`, `$AIO_CONFIG`,
 * `./aio.config.json`): `<tenants.dir>/<name>/aio.config.json`. `default` is the host's own.
 */
export async function findTenant(name: string, argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<CliTenant | undefined> {
  if (name === '' || name === 'default') return undefined;
  const { checkTenantName, tenantConfigPath } = await import('./tenants.js');
  const { readConfigFile, tenantsSettings } = await import('@agents-io/kernel');
  checkTenantName(name);
  const { values } = parseArgs({ args: [...argv], allowPositionals: true, strict: false, options: { config: { type: 'string' }, 'env-file': { type: 'string' }, socket: { type: 'string' } } });
  if (typeof values['env-file'] === 'string') throw new ConfigError(`--tenant ${name}: a tenant reads its own env file only (.env.live in its directory); drop --env-file`);
  if (typeof values.socket === 'string') throw new ConfigError(`--tenant ${name}: a tenant's socket is in its directory; drop --socket`);
  const { path, raw } = readConfigFile({ ...(typeof values.config === 'string' ? { path: values.config } : {}), env });
  const hostBaseDir = dirname(path);
  const s = tenantsSettings(raw, hostBaseDir);
  if (!s) throw new ConfigError(`--tenant ${name}: ${path} has no \`tenants\` section (aio tenant add ${name})`);
  const cfg = tenantConfigPath(s, name);
  if (!existsSync(cfg)) throw new ConfigError(`--tenant ${name}: no tenant ${name} in ${s.dir} (aio tenant list)`);
  const slotDir = env.AIO_SLOT_DIR?.trim() || undefined;
  return {
    name,
    path: cfg,
    local: s.local.includes(name),
    hostBaseDir,
    ...(slotDir ? { slotDir } : {}),
    ...(s.channelModules?.length ? { hostChannelModules: s.channelModules } : {}),
  };
}

async function configAsync(a: CliArgs, extra: Partial<LoadOptions> = {}) {
  const { loadConfig } = await import('./defaults.js');
  if (cliTenant && !extra.channelRegistry) {
    const channelRegistry = await ensureCliTenantChannelRegistry(cliTenant);
    if (channelRegistry) return loadConfig({ ...loadOptions(a), channelRegistry, ...extra });
  }
  return loadConfig({ ...loadOptions(a), ...extra });
}

/** The daemon's socket: --socket, $AIO_SOCKET, else the config's `socketPath` (which loads the config and its modules). */
export async function socketOf(a: CliArgs, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  return socketWithout(a, env) ?? socketFrom((await import('./defaults.js')).loadConfig, a, env);
}

/** The socket when the command or the environment names it (or a tenant's place does), else undefined. */
function socketWithout(a: CliArgs, env: NodeJS.ProcessEnv): string | undefined {
  // A tenant's socket is its config's: $AIO_SOCKET is the host's.
  const s = str(a, 'socket')?.trim() || (cliTenant ? undefined : env.AIO_SOCKET?.trim()) || undefined;
  if (s) return resolve(s);
  if (cliTenant && !cliTenant.local) return join(dirname(cliTenant.path), 'run', 'aio.sock');
  return undefined;
}

/** The config's `socketPath`. */
function socketFrom(loadConfig: (typeof import('./defaults.js'))['loadConfig'], a: CliArgs, env: NodeJS.ProcessEnv): string {
  return loadConfig({ ...loadOptions(a), ...(env !== process.env ? { env } : {}), ...(cliTenant?.channelRegistry ? { channelRegistry: cliTenant.channelRegistry } : {}), channels: false }).socketPath;
}

function resolveRawConfigPath(baseDir: string, p: string, home: string): string {
  const expanded = p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : p;
  return isAbsolute(expanded) ? expanded : resolve(baseDir, expanded);
}

function bestEffortDefaultReachInfo(env: NodeJS.ProcessEnv): {
  daemonSocket: string;
  localExecDir?: string;
  localObserveEnabled: boolean;
} {
  const home = env.HOME?.trim() || homedir();
  const defaultDataDir = env.AIO_DATA_DIR?.trim() ? resolve(env.AIO_DATA_DIR.trim()) : join(home, '.agents-io', 'aio');
  const candidates = [resolve(process.cwd(), 'aio.config.json'), join(defaultDataDir, 'aio.config.json')];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const raw = parsed as Record<string, unknown>;
      const baseDir = dirname(candidate);
      const dataDir = typeof raw.dataDir === 'string' ? resolveRawConfigPath(baseDir, raw.dataDir, home) : defaultDataDir;
      const daemonSocket = typeof raw.socketPath === 'string' ? resolveRawConfigPath(baseDir, raw.socketPath, home) : join(dataDir, 'run', 'aio.sock');
      const execRaw = raw.executors;
      const execObj = execRaw && typeof execRaw === 'object' && !Array.isArray(execRaw) ? (execRaw as Record<string, unknown>) : undefined;
      const execEnabled = execObj !== undefined && execObj.enabled !== false;
      const localRaw = execEnabled ? execObj.local : undefined;
      const localEnabled = localRaw === true || (localRaw !== null && typeof localRaw === 'object' && !Array.isArray(localRaw));
      const localObserveEnabled = !(
        localRaw !== null &&
        typeof localRaw === 'object' &&
        !Array.isArray(localRaw) &&
        (localRaw as Record<string, unknown>).observe === false
      );
      return {
        daemonSocket,
        ...(localEnabled ? { localExecDir: join(dataDir, 'local-exec') } : {}),
        localObserveEnabled,
      };
    } catch {
      // Malformed default config: continue to next candidate or default paths.
    }
  }
  return { daemonSocket: join(defaultDataDir, 'run', 'aio.sock'), localObserveEnabled: true };
}

export interface ConnectReachOptions {
  env?: NodeJS.ProcessEnv;
  retryTimeoutMs?: number;
  execStateDir?: string;
}

/**
 * Connect for reach commands (`whoami`, `agents`, `tell`, `ask`, `listen`, `timer`) only:
 * 1. Explicit `--socket` / `$AIO_SOCKET` -> direct connect (never redirected).
 * 2. Pass token in env (`AIO_SESSION_PASS` / `AIO_SESSION_TOKEN`) -> token path, no proof.
 * 3. Local daemon config with `executors.local` enabled -> probe `<dataDir>/local-exec/state` reach socket via process proof;
 *    fall back to daemon owner ONLY on `DaemonUnavailable`, `unmapped`, or observe-disabled `unsupported` (fail closed otherwise).
 * 4. No local daemon socket -> probe standalone `defaultExecStateDir()` reach socket via process proof;
 *    map `unmapped` -> `unauthorized` (77), fail closed on proof refusals, fall through to owner `connect` on `DaemonUnavailable`.
 * 5. Local daemon exists without `executors.local` -> direct daemon owner connect.
 */
export async function connectReach(a: CliArgs, opts: ConnectReachOptions = {}): Promise<LocalClient> {
  const env = opts.env ?? process.env;
  const explicitSocket = str(a, 'socket')?.trim() || (cliTenant ? undefined : env.AIO_SOCKET?.trim()) || undefined;
  const token = sessionTokenFromEnv(env);

  if (explicitSocket || token) {
    return await LocalClient.connect(await socketOf(a, env), {
      token,
      ...(opts.retryTimeoutMs !== undefined ? { retryTimeoutMs: opts.retryTimeoutMs } : {}),
    });
  }

  let daemonSocket: string;
  let localExecDir: string | undefined;
  let localObserveEnabled = true;
  let deferredConfigError: unknown;

  if (cliTenant && !cliTenant.local) {
    daemonSocket = join(dirname(cliTenant.path), 'run', 'aio.sock');
  } else {
    const explicitConfig = Boolean(str(a, 'config') || env.AIO_CONFIG?.trim());
    const extraEnv = env !== process.env ? { env } : {};
    try {
      let cfg = await configAsync(a, { channels: false, ...extraEnv });
      if (!cliTenant && !explicitConfig && cfg.source && !existsSync(cfg.source.path)) {
        const dataDirCfg = join(cfg.dataDir, 'aio.config.json');
        if (existsSync(dataDirCfg)) {
          cfg = await configAsync(a, { path: dataDirCfg, channels: false, ...extraEnv });
        }
      }
      daemonSocket = cfg.socketPath;
      const execMod = cfg.modules?.find((m) => m.id === 'executors' && m.enabled);
      const localSettings = (execMod?.config as { local?: { dir?: string; observe?: false } } | undefined)?.local;
      if (localSettings) {
        localExecDir = localSettings.dir ?? join(cfg.dataDir, 'local-exec');
        localObserveEnabled = localSettings.observe !== false;
      }
    } catch (err) {
      if (explicitConfig || cliTenant) throw err;
      deferredConfigError = err;
      const fallback = bestEffortDefaultReachInfo(env);
      daemonSocket = fallback.daemonSocket;
      localExecDir = fallback.localExecDir;
      localObserveEnabled = fallback.localObserveEnabled;
    }
  }

  const connectOwner = (retryTimeoutMs: number | undefined = opts.retryTimeoutMs) =>
    LocalClient.connect(daemonSocket, {
      token: undefined,
      ...(retryTimeoutMs !== undefined ? { retryTimeoutMs } : {}),
    });

  if (localExecDir !== undefined) {
    if (!localObserveEnabled) return await connectOwner();
    const localReachSock = reachSocketPathFor(join(localExecDir, 'state'));
    try {
      const { client } = await LocalClient.connectWithProof(
        localReachSock,
        opts.retryTimeoutMs !== undefined ? { retryTimeoutMs: opts.retryTimeoutMs } : {},
      );
      return client;
    } catch (e) {
      if (e instanceof DaemonUnavailable) return await connectOwner();
      if (
        e instanceof CommandError &&
        (e.code === 'unmapped' || (e.code === 'unsupported' && e.message.includes('observation is disabled')))
      ) {
        return await connectOwner();
      }
      throw e;
    }
  }

  if (!cliTenant && !existsSync(daemonSocket)) {
    let execReachSock: string;
    const explicitExecState = opts.execStateDir ?? (str(a, 'state')?.trim() || env.AIO_EXEC_STATE?.trim() || undefined);
    if (explicitExecState) {
      execReachSock = reachSocketPathFor(explicitExecState);
    } else {
      const discovered = discoverRunningExecutors(env);
      if (discovered.kind === 'ambiguous') {
        throw new CommandError('ambiguous_executor', formatAmbiguousExecutorsMessage(discovered.entries), undefined, false);
      }
      execReachSock =
        discovered.kind === 'single'
          ? discovered.entry.reachSocket
          : reachSocketPathFor(defaultExecStateDir(env));
    }
    const retryTimeoutMs = opts.retryTimeoutMs ?? (existsSync(execReachSock) ? 3500 : 0);
    try {
      const { client } = await LocalClient.connectWithProof(execReachSock, { retryTimeoutMs });
      return client;
    } catch (e) {
      if (e instanceof DaemonUnavailable) {
        if (deferredConfigError !== undefined) throw deferredConfigError;
        return await connectOwner(opts.retryTimeoutMs ?? 0);
      }
      if (e instanceof CommandError && e.code === 'unmapped') {
        throw new CommandError('unauthorized', e.message, e.detail, false);
      }
      throw e;
    }
  }

  if (deferredConfigError !== undefined) {
    try {
      return await connectOwner();
    } catch (e) {
      if (e instanceof DaemonUnavailable) throw deferredConfigError;
      throw e;
    }
  }

  return await connectOwner();
}

/** Connect and authenticate as a host (not THE host: no consumer, no callouts). */
async function hostClient(a: CliArgs): Promise<LocalClient> {
  return (await hostClientHello(a)).client;
}

/** `hostClient`, with what the daemon answered to the hello (its features). */
async function hostClientHello(a: CliArgs): Promise<{ client: LocalClient; hello: Awaited<ReturnType<LocalClient['hello']>> }> {
  const socket = await socketOf(a);
  const token = readTokenFile(tokenPath(socket));
  const client = await LocalClient.connect(socket);
  try {
    const hello = await client.hello({ token, name: str(a, 'name') ?? `aio-${a.cmd}` });
    return { client, hello };
  } catch (e) {
    client.close();
    throw e;
  }
}

async function readInput(file: string | undefined): Promise<string> {
  if (file !== undefined && file !== '-') {
    try {
      return readFileSync(file, 'utf8');
    } catch (e) {
      throw new ConfigError(`cannot read ${file}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
    }
  }
  if (process.stdin.isTTY) throw new ConfigError('reading JSON from stdin, but stdin is a terminal (pipe it, or use --file)');
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function json<T>(text: string, what: string): T {
  try {
    return JSON.parse(text) as T;
  } catch (e) {
    throw new ConfigError(`${what} is not JSON: ${(e as Error).message}`);
  }
}

const print = (v: unknown) => console.log(JSON.stringify(v, null, 2));

async function serve(a: CliArgs): Promise<number> {
  const overrides = {
    ...(str(a, 'data-dir') ? { dataDir: str(a, 'data-dir') } : {}),
    ...(str(a, 'socket') ? { socket: str(a, 'socket') } : {}),
    ...(a.values.console === true ? { console: true } : {}),
    ...(str(a, 'listen') ? { listen: str(a, 'listen') } : {}),
  };
  const { applyServeOverrides, serveUnderKeeper } = await import('./serve-keeper.js');
  if (process.env.AIO_KEEPER_CONTROL === '1') {
    return serveUnderKeeper({
      loadOpts: loadOptions(a),
      ...(str(a, 'token-file') ? { tokenFile: str(a, 'token-file') } : {}),
      overrides,
    });
  }
  // The modules the config names (`modules`, module channel files) first: what they say about the config is read as it resolves.
  const { Gateway, loadConfig, loadConfigModules } = await import('./defaults.js');
  const { Tenants } = await import('./tenants.js');
  const { serveSkillHint } = await import('./skill-cmd.js');
  const registries = await loadConfigModules(loadOptions(a));
  const c = applyServeOverrides(loadConfig({ ...loadOptions(a), ...registries }), overrides);
  const tokenFile = str(a, 'token-file');
  // The tenants of this host (docs/design/tenants): none without a `tenants` section, and then nothing changes (TN-5).
  const tenants = new Tenants({ configPath: c.source!.path, registries, ...(testHooksFromEnv(process.env) ? { testHooks: true } : {}) });
  await tenants.startListeners(c);
  const http = tenants.httpFor('', true);
  let gw: Gateway;
  try {
    // Test hooks only from the daemon's own environment, never from the config file (SE-6).
    gw = await Gateway.start({
      config: c,
      ...registries,
      console: c.console.enabled,
      ...(tokenFile ? { tokenFile: resolve(tokenFile) } : {}),
      ...(testHooksFromEnv(process.env) ? { testHooks: true } : {}),
      logger: (level, msg) => console.error(`[aio] ${level}: ${msg}`),
      // The default tenant first: its channels' accounts are claimed before any tenant's (TN-6).
      claimAccounts: tenants.claimFor(''),
      tenantFrames: tenants,
      ...(http ? { http } : {}),
    });
  } catch (e) {
    await tenants.closeListeners().catch(() => undefined);
    // A bad operator token file is a configuration error, not "daemon not running".
    if (e instanceof TokenError) throw new ConfigError(e.message);
    throw e;
  }
  let version = 'not probed';
  try {
    version = (await gw.harness().probe()).version;
  } catch (e) {
    console.error(`[aio] warn: harness probe failed: ${(e as Error).message}`);
  }
  console.error(`[aio] serving on ${c.socketPath} (host token in ${tokenPath(c.socketPath)})`);
  // Names and kinds only: instance env values are secrets.
  const instances = Object.values(c.harnesses).map((i) => `${i.name} (${i.kind}${i.name === c.defaultHarness ? `, default, ${version}` : ''})`);
  console.error(`[aio] harnesses: ${instances.join(', ')}; log ${c.logPath}; local principal ${c.local.principal.id}; default session ${c.local.session}`);
  const agents = Object.values(c.agents).map((x) => `${x.name} (${x.mode}, ${x.preset ? `preset ${x.preset} on ` : ''}${x.harness}${x.name === c.defaultAgent ? ', default' : ''})`);
  console.error(`[aio] agents: ${agents.join(', ') || 'none'}; bindings: ${c.table ? `${c.table.bindings.length} from config` : 'owners default table'}`);
  // The presets the module providing them gives (named run defaults; none in a build without it).
  const presets = gw.namedRuns.names().flatMap((name) => gw.namedRuns.get(name) ?? []).map((p) => `${p.name} (${p.harness}${p.model ? ` ${p.model}` : ''}${p.effort ? ` ${p.effort}` : ''})`);
  if (presets.length) console.error(`[aio] presets: ${presets.join(', ')} (/preset <name> in a chat switches its session)`);
  console.error(`[aio] channels: ${c.channels.map((ch) => ch.type).join(', ') || 'none'}; owners: ${c.policy.owners.length}`);
  if (gw.console) console.error(`[aio] console API on ${gw.console.url} (login link: aio console-link)`);
  const skillHint = serveSkillHint({ configPath: c.source?.path, env: await cliEnv() });
  if (skillHint) console.error(skillHint);
  const stopped = new Promise<void>((done) => {
    let stopping = false;
    const stop = (sig: string) => {
      if (stopping) process.exit(130);
      stopping = true;
      console.error(`[aio] ${sig}: stopping (again to force)`);
      // Every kernel at once, each bounded by its own stop (RS-8 per tenant), then close shared muxes.
      void Promise.allSettled([gw.stop(), tenants.stopAll()])
        .finally(() => tenants.closeListeners().catch(() => undefined))
        .finally(done);
    };
    process.on('SIGINT', () => stop('SIGINT'));
    process.on('SIGTERM', () => stop('SIGTERM'));
  });
  await tenants.attach(gw);
  await stopped;
  return 0;
}

/** The host's own config file for `aio tenant` (`--config`, `$AIO_CONFIG`, `./aio.config.json`): it must exist. */
async function hostConfigFile(a: CliArgs): Promise<{ path: string; raw: Record<string, unknown> }> {
  const { readConfigFile } = await import('@agents-io/kernel');
  const { path, raw } = readConfigFile(str(a, 'config') ? { path: str(a, 'config')! } : {});
  if (!existsSync(path)) throw new ConfigError(`no config file at ${path}: aio tenant needs the host's own config (--config or $AIO_CONFIG)`);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ConfigError(`${path}: not a JSON object`);
  return { path, raw: raw as Record<string, unknown> };
}

/**
 * The running daemon's `tenant.*` frames, or undefined when it does not run (then `aio tenant`
 * edits files only). A token that does not open a socket that answers is "not authorized" (77),
 * never "not running": the files of a live tenant are never edited behind its kernel.
 */
async function tenantClient(a: CliArgs): Promise<LocalClient | undefined> {
  try {
    return await hostClient(a);
  } catch (e) {
    if (e instanceof DaemonUnavailable) return undefined;
    if (!(e instanceof TokenError)) throw e;
    let probe: LocalClient;
    try {
      probe = await LocalClient.connect(await socketOf(a), { retryTimeoutMs: 0 });
    } catch (c) {
      if (c instanceof DaemonUnavailable) return undefined;
      throw c;
    }
    probe.close();
    throw new CommandError('unauthorized', `the daemon runs but its host token does not open it: ${e.message}`);
  }
}

/**
 * The host config with `"tenants": {}` added (the first `aio tenant add`), the rest as written:
 * inserted before the closing brace, so its formatting stays; JSON.stringify only when that does not parse back.
 */
export function withTenantsSection(text: string, raw: Record<string, unknown>): string {
  const end = text.lastIndexOf('}');
  if (end >= 0) {
    const head = text.slice(0, end).replace(/\s+$/, '');
    const indent = /\n([ \t]+)"/.exec(text)?.[1] ?? '  ';
    const next = `${head}${head.endsWith('{') ? '' : ','}\n${indent}"tenants": {}\n${text.slice(end)}`;
    try {
      if (canonical(JSON.parse(next)) === canonical({ ...raw, tenants: {} })) return next;
    } catch {
      // not plain JSON after all: written whole below
    }
  }
  return JSON.stringify({ ...raw, tenants: {} }, null, 2) + '\n';
}

/** Answer of a `tenant.*` frame, or undefined when the daemon answers it is too old for them. */
async function tenantFrame<T>(client: LocalClient, call: () => Promise<T>): Promise<T | undefined> {
  try {
    return await call();
  } catch (e) {
    if (e instanceof CommandError && e.code === 'unsupported') return undefined;
    throw e;
  } finally {
    client.close();
  }
}

function tenantLine(t: TenantView): string {
  const state = t.state === 'failed' ? `failed: ${t.reason ?? ''}` : t.state;
  const name = t.name === '' ? 'default' : t.name;
  return [name.padEnd(16), state.padEnd(10), `owners ${t.owners}`.padEnd(10), t.channels.join(', ') || 'no channels', t.local && t.name !== '' ? '(local)' : '', t.title !== undefined ? `"${t.title}"` : ''].filter(Boolean).join('  ');
}

/** `aio tenant add|list|stop|start|remove` (docs/design/tenants §3.1). */
async function tenantCmd(a: CliArgs): Promise<number> {
  const { tenantsSettings } = await import('@agents-io/kernel');
  const { ACCOUNTS_FILE, AccountRegistry, checkTenantName, createTenant, fileView, readMeta, removeTenantDir, tenantConfigPath, tenantDir, tenantNames, writeFileAtomic, writeMeta } = await import('./tenants.js');
  const [op, name, ...extra] = a.rest;
  if (extra.length) throw new ConfigError(`tenant ${op}: unexpected ${extra.join(' ')}`);
  const need = () => {
    if (!name) throw new ConfigError(`tenant ${op ?? ''}: give a tenant name`);
    checkTenantName(name);
    return name;
  };
  switch (op) {
    case 'add': {
      const n = need();
      const host = await hostConfigFile(a);
      if (host.raw.tenants === undefined) {
        // The first tenant: the host gets its `tenants` section (empty: the defaults). Written where a
        // symlinked config points, with its mode and its formatting kept.
        const real = realpathSync(host.path);
        writeFileAtomic(real, withTenantsSection(readFileSync(real, 'utf8'), host.raw), statSync(real).mode & 0o7777);
        if (!a.values.json) console.error(`added "tenants": {} to ${host.path}`);
      }
      const s = tenantsSettings({ ...host.raw, tenants: host.raw.tenants ?? {} }, dirname(host.path))!;
      const dir = createTenant(s, n, { ...(str(a, 'title') !== undefined ? { title: str(a, 'title')! } : {}), owners: list(a, 'owner'), ...(str(a, 'machine') ? { machine: str(a, 'machine')! } : {}) });
      if (!a.values.json) console.log(`tenant ${n}: ${dir}`);
      const client = await tenantClient(a);
      const r = client ? await tenantFrame(client, () => client.tenantApply(n)) : undefined;
      if (a.values.json) print({ name: n, dir, ...(r ? { tenant: r.tenant } : { started: false }) });
      else if (r) console.log(tenantLine(r.tenant));
      else console.log(client ? 'the running daemon predates tenants: restart `aio serve` to start it' : 'it starts with `aio serve`');
      if (!a.values.json) {
        console.error(`next: its bot in ${join(dir, 'aio.config.json')} (channels) with its secrets in ${join(dir, '.env.live')}, then \`aio tenant start ${n}\`; commands for it: aio --tenant ${n} <command>`);
      }
      return 0;
    }
    case 'list':
    case undefined: {
      const client = await tenantClient(a);
      const r = client ? await tenantFrame(client, () => client.tenantList()) : undefined;
      let tenants: TenantView[];
      if (r) tenants = r.tenants;
      else {
        // The daemon does not run: what the files say.
        const host = await hostConfigFile(a);
        const s = tenantsSettings(host.raw, dirname(host.path));
        tenants = [{ name: '', state: 'stopped', local: true, ...fileView(host.path) }];
        for (const n of s ? tenantNames(s) : []) {
          const meta = readMeta(tenantDir(s!, n));
          tenants.push({ name: n, ...(meta.title !== undefined ? { title: meta.title } : {}), state: 'stopped', local: s!.local.includes(n), ...fileView(tenantConfigPath(s!, n)) });
        }
      }
      if (a.values.json) print({ tenants });
      else for (const t of tenants) console.log(tenantLine(t));
      return 0;
    }
    case 'stop':
    case 'start': {
      const n = need();
      const client = await tenantClient(a);
      const r = client ? await tenantFrame(client, () => (op === 'stop' ? client.tenantStop(n) : client.tenantApply(n))) : undefined;
      if (r) {
        if (a.values.json) print({ tenant: r.tenant });
        else console.log(tenantLine(r.tenant));
        return r.tenant.state === 'failed' ? 1 : 0;
      }
      // The daemon does not run: only the mark it starts by.
      const host = await hostConfigFile(a);
      const s = tenantsSettings(host.raw, dirname(host.path));
      if (!s || !existsSync(tenantConfigPath(s, n))) throw new ConfigError(`no tenant ${n}`);
      const dir = tenantDir(s, n);
      const meta = readMeta(dir);
      writeMeta(dir, { ...meta, stopped: op === 'stop' ? true : undefined });
      if (a.values.json) print({ name: n, daemon: false, startsWithServe: op !== 'stop' });
      else console.log(`tenant ${n}: ${op === 'stop' ? 'will not start' : 'starts'} with \`aio serve\``);
      return 0;
    }
    case 'remove': {
      const n = need();
      const purge = a.values.purge === true;
      const client = await tenantClient(a);
      let r = client ? await tenantFrame(client, () => client.tenantRemove(n, purge)) : undefined;
      if (!r) {
        if (client) throw new CommandError('unsupported', 'the running daemon predates tenants: stop it, or restart it, before removing a tenant');
        const host = await hostConfigFile(a);
        const s = tenantsSettings(host.raw, dirname(host.path));
        if (!s) throw new ConfigError(`no tenant ${n}: ${host.path} has no \`tenants\` section`);
        const registry = new AccountRegistry(join(s.dir, ACCOUNTS_FILE));
        // Refused before anything moves when its claims cannot be released (an unreadable registry, TN-6).
        registry.claims();
        r = removeTenantDir(s, n, purge);
        // Its platform accounts are free again (TN-6).
        registry.release(n);
      }
      if (a.values.json) print(r); // TenantRemoveResult already says the name
      else console.log(r.removed === 'purged' ? `tenant ${n}: deleted` : `tenant ${n}: moved to ${r.to}`);
      return 0;
    }
    default:
      throw new ConfigError(`tenant: unknown ${JSON.stringify(op)} (add, list, stop, start, remove)`);
  }
}

async function attach(a: CliArgs): Promise<number> {
  const { runAttach } = await import('./attach.js');
  const c = await configAsync(a, { channels: false });
  const client = await LocalClient.connect(str(a, 'socket') ?? (cliTenant ? undefined : process.env.AIO_SOCKET) ?? c.socketPath);
  await runAttach({
    client,
    sessionKey: str(a, 'session') ?? c.local.session,
    tier: (str(a, 'tier') ?? 'full') as Tier,
    ...(str(a, 'from') !== undefined ? { fromSeq: Number(str(a, 'from')) } : {}),
    input: process.stdin,
    output: process.stdout,
    color: !a.values['no-color'] && process.stdout.isTTY === true,
    verbose: a.values.verbose === true,
  });
  return 0;
}

/** `aio input`: a local input into a session (what `aio-dev send` was). */
async function input(a: CliArgs): Promise<number> {
  const c = await configAsync(a, { channels: false });
  const text = a.rest.join(' ').trim();
  if (!text) throw new ConfigError('input: nothing to send');
  const sessionKey = str(a, 'session') ?? c.local.session;
  if (sessionKey.trim() === '') throw new ConfigError('input: --session must not be empty or blank (bad_request: sessionKey)');
  const limit = str(a, 'timeout');
  const timeoutMs = a.values.wait && limit !== undefined ? parseDuration(limit) : undefined;
  const client = await LocalClient.connect(str(a, 'socket') ?? (cliTenant ? undefined : process.env.AIO_SOCKET) ?? c.socketPath);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // --notify (WN-1): the wait first, on the input id this command chooses; no wait, no input.
    // --input-id: the caller's id, so a retry is the same input (the session answers `duplicate`, acts once).
    const inputId = str(a, 'input-id') ?? (a.values.notify ? `in_cli_${randomUUID()}` : undefined);
    let notifyWait: Wait | undefined;
    if (inputId !== undefined && a.values.notify) {
      await whoAmI(client);
      notifyWait = await client.waitAdd({ child: { sessionKey }, until: { inputId } });
    }
    // `card`, not `final`: it also carries `input.rejected` / `input.cancelled`, so a wait for an input
    // that never starts a turn (e.g. the harness failed to start) ends instead of blocking forever.
    const callerWaits = a.values.wait === true && !a.values.notify;
    const sub = a.values.wait
      ? await client.subscribe({
          sessionKey,
          tier: 'card',
          fromSeq: (await client.sessions({ archived: 'include' })).find((s) => s.sessionKey === sessionKey)?.head ?? 0,
          ...(callerWaits ? { callerWaits: true } : {}),
        })
      : undefined;
    let r: { inputId: string; disposition: string };
    try {
      r = await client.input(sessionKey, text, (str(a, 'mode') ?? 'queue') as 'queue', inputId);
    } catch (e) {
      // Refused before it reached the session's log (no input.rejected will ever end the wait):
      // stop the wait, so it holds no place and `aio wait <session>` does not block on it.
      if (notifyWait) await client.waitRemove(notifyWait.id).catch(() => undefined);
      throw e;
    }
    const asJson = a.values.json === true;
    if (!asJson) console.log(`${r.inputId} ${r.disposition}`);
    if (notifyWait) console.error(`waiting: you (aio notify, aio wait ${sessionKey})`);
    if (!sub) {
      // A retry of an --input-id sent before: nothing new runs; its turn is in the log (aio events, aio wait).
      if (asJson) print({ sessionKey, ...r, ...(notifyWait ? { wait: notifyWait.id } : {}) });
      return 0;
    }
    // A retry of an --input-id sent before: nothing new runs, but the first call's turn is in the
    // log, behind this subscription's start. --wait reads it from the beginning, so a retry after a
    // lost connection ends with that turn's answer and exit code, as the first call would have.
    let follow = sub;
    let liveAfterSeq: number | undefined;
    if (r.disposition === 'duplicate') {
      if (!asJson) console.error(`${r.inputId} was sent before: nothing new runs; waiting for the turn it started`);
      if (!callerWaits) await sub.close();
      follow = await client.subscribe({ sessionKey, tier: 'card', fromSeq: 0, ...(callerWaits ? { callerWaits: true } : {}) });
      liveAfterSeq = follow.head;
    }
    let timedOut = false;
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        timedOut = true;
        void follow.close();
      }, timeoutMs);
    }
    const got: TurnOutcome | undefined = asJson ? {} : undefined;
    const code = await followTurn(follow, r.inputId, got, liveAfterSeq !== undefined ? { liveAfterSeq } : undefined);
    if (code === undefined && timedOut) {
      console.error(`input: no answer within ${limit}`);
      if (got) print({ sessionKey, ...r, ...(notifyWait ? { wait: notifyWait.id } : {}), ...got, status: 'timeout' });
      return 124;
    }
    if (code === undefined) console.error(`input: the session's events ended before its turn did (aio events --session ${sessionKey} shows what there is)`);
    // `status` is always there with --json: the turn's, or rejected / cancelled / timeout / unknown.
    if (got) print({ sessionKey, ...r, ...(notifyWait ? { wait: notifyWait.id } : {}), ...got, ...(got.status === undefined ? { status: 'unknown' } : {}) });
    return code ?? 1;
  } finally {
    if (timer) clearTimeout(timer);
    client.close();
  }
}

/**
 * The turn an input starts, as `aio input --wait` shows it: its answer on stdout, 0 when it
 * completed, 1 when it failed or the input was refused; undefined when the subscription ended first.
 */
async function followTurn(
  sub: AsyncIterable<SessionEvent>,
  inputId: string,
  got?: TurnOutcome,
  opts?: { alreadyNotedStartup?: boolean; liveAfterSeq?: number },
): Promise<number | undefined> {
  let turnId: string | undefined;
  let skippedStartup = false;
  const notedRequests = new Set<string>();
  for await (const e of sub) {
    const b = e.body;
    if (b.t === 'turn.started' && b.inputIds.includes(inputId)) turnId = b.turnId;
    if (b.t === 'request.opened' && !notedRequests.has(b.requestId)) {
      notedRequests.add(b.requestId);
      if (opts?.liveAfterSeq !== undefined && e.seq <= opts.liveAfterSeq) {
        continue;
      }
      if (opts?.alreadyNotedStartup && !skippedStartup) {
        skippedStartup = true;
      } else {
        console.error(`waiting: ${b.title} (use \`aio requests\` to answer)`);
      }
    }
    if (b.t === 'text.snapshot' && b.final && e.audience === 'answer' && turnId !== undefined && e.turnId === turnId) {
      if (got) got.answer = got.answer === undefined ? b.text : `${got.answer}\n${b.text}`;
      else console.log(b.text);
    }
    if ((b.t === 'input.rejected' || b.t === 'input.cancelled') && b.inputIds.includes(inputId) && turnId === undefined) {
      if (got) Object.assign(got, { status: b.t === 'input.rejected' ? 'rejected' : 'cancelled', reason: b.reason });
      console.error(`${b.t === 'input.rejected' ? 'rejected' : 'cancelled'}: ${b.reason}`);
      return 1;
    }
    if (b.t === 'turn.completed' && b.turnId === turnId && b.status === 'not_started') {
      // Refused before it was typed (IN-10): the input waits, queued, for the agent; a later turn takes it.
      console.error(`waiting for the agent${b.error?.message ? `: ${b.error.message}` : ''}`);
      turnId = undefined;
      continue;
    }
    if (b.t === 'turn.completed' && b.turnId === turnId) {
      if (got) Object.assign(got, { turnId, status: b.status, ...(b.error ? { error: b.error } : {}) });
      if (b.status !== 'completed') console.error(`turn ${b.status}${b.error ? `: ${b.error.code}${b.error.message ? ` ${b.error.message}` : ''}` : ''}`);
      return b.status === 'completed' ? 0 : 1;
    }
  }
  return undefined;
}

/** What `followTurn` saw, for `--json` (`status`: the turn's, or rejected / cancelled / timeout). */
interface TurnOutcome {
  turnId?: string;
  status?: string;
  answer?: string;
  reason?: string;
  error?: unknown;
}

/** The codes of a value `aio new` was refused for (exit 65, the code first on stderr). */
const REFUSED_VALUE = new Set(['no_agent', 'machine_unknown', 'cwd_refused', 'harness_unavailable', 'model_unknown', 'model_unavailable', 'launch_not_allowed', 'machine_mismatch', 'herdr_unavailable', 'pane_unsupported', 'provider_unknown', 'provider_other_harness', 'preset_unknown', 'preset_other_machine', 'preset_other_harness', 'state_unreadable']);

/**
 * A refusal of `aio new` / `aio models` as the CLI's exit codes say it: `invalid_frame` from a
 * daemon without `feature` is an older daemon (69, as one without `waits`); from one with it, a
 * value the frame's schema refused (2, usage); `unauthorized` 77; `machine_away` 75; a refused
 * value 65 (its code first on stderr); else 1.
 */
async function placeRefusal(client: LocalClient, e: CommandError, cmd: string, feature: string): Promise<number> {
  if (e.code === 'invalid_frame') {
    const features = await client.features().catch(() => [] as string[]);
    if (!features.includes(feature)) {
      console.error(`aio ${cmd}: this daemon is older: it has no ${feature} (upgrade it)`);
      return 69;
    }
    console.error(`aio ${cmd}: ${e.message}`);
    return 2;
  }
  console.error(REFUSED_VALUE.has(e.code) || e.code === 'machine_away' ? e.message : `aio ${cmd}: ${e.message}`);
  if (e.code === 'unauthorized' || e.code === 'forbidden') return 77;
  if (e.code === 'machine_away') return 75;
  return REFUSED_VALUE.has(e.code) ? 65 : 1;
}

/** `aio new --cwd`: a relative directory is this machine's, resolved here (with `--on` naming another machine it is sent as given). */
export function newCwd(cwd: string | undefined, on: string | undefined, base: string = process.cwd()): string | undefined {
  if (cwd === undefined || cwd === '' || cwd.startsWith('/') || cwd === '~' || cwd.startsWith('~/')) return cwd;
  return on === undefined || on === 'local' ? resolve(base, cwd) : cwd;
}

/** When a run-config change applies, as `aio model` / `aio effort` and the chat say it. */
function appliesLine(applies: string | undefined, kind: string): string {
  return applies === 'next_turn_reopen' ? `from the next turn, restarting ${kind} on the same conversation` : applies === 'next_turn_new_context' ? `from the next turn, in a new ${kind} conversation` : 'from the next turn';
}

/**
 * `aio model [<name> | default] [--new-context]` and `aio effort [<level> | default]` (feature
 * `session.config`): without a value, what the session's next turn runs and how a change applies,
 * then (`aio model`) the names on its machine; with one, `session.config.set` (`default`: back to
 * the agent's own) and the line saying when it applies. Exit codes: 0, 65 refused (the code first on
 * stderr), 69 no daemon or one without `session.config`, 77 not allowed (`forbidden`, `unauthorized`), 2 a value the frame refused.
 */
async function runConfigCmd(a: CliArgs, what: 'model' | 'effort'): Promise<number> {
  const value = a.rest.join(' ').trim();
  const client = await LocalClient.connect(await socketOf(a));
  try {
    const sessionKey = str(a, 'session') ?? (await configAsync(a, { channels: false })).local.session;
    try {
      if (!value) {
        const v = await client.sessionConfig(sessionKey);
        if (a.values.json) {
          console.log(JSON.stringify(v, null, 2));
          return 0;
        }
        const sw = what === 'model' ? v.caps.modelSwitch : v.caps.effortSwitch;
        const how = sw === 'turn' ? 'changes apply from the next turn' : sw === 'reopen' ? `changes reopen ${v.harness.kind} on the same conversation at the next turn` : sw === 'none' ? 'cannot be changed on this session' : undefined;
        if (what === 'model') console.log(`model ${v.model ?? '(harness default)'}${v.modelSource ? ` (${v.modelSource})` : ''}${v.modelId && v.modelId !== v.model ? ` · id ${v.modelId}` : ''} on ${v.harness.instance} (${v.harness.kind}) · ${v.machine}${v.overridden ? ' · set here' : ''}${how ? ` · ${how}` : ''}`);
        else console.log(`effort ${v.effort ?? '(default)'} on ${v.harness.instance} (${v.harness.kind})${v.caps.efforts ? ` · levels ${v.caps.efforts.join(', ')}` : ''}${how ? ` · ${how}` : ''}`);
        if (what === 'model') {
          const m = await client.models({ sessionKey }).catch(() => undefined);
          if (m?.models.length) for (const l of modelLines(m.models)) console.log(`  ${l}`);
        }
        return 0;
      }
      const set = what === 'model' ? { model: value === 'default' ? null : value, ...(a.values['new-context'] ? { newContext: true } : {}) } : { effort: value === 'default' ? null : value };
      const v = (await client.setSessionConfig(sessionKey, set)) as Awaited<ReturnType<LocalClient['setSessionConfig']>> & { applies?: string };
      if (a.values.json) {
        console.log(JSON.stringify(v, null, 2));
        return 0;
      }
      const shown = what === 'model' ? (value === 'default' ? "the agent's own" : `${v.model ?? value}${v.modelId && v.modelId !== v.model ? ` (${v.modelId})` : ''}`) : value === 'default' ? "the agent's default" : value;
      console.log(`${what} ${shown} ${appliesLine(v.applies, v.harness.kind)}`);
      return 0;
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      // CommandError's message starts with its code.
      if (e.code === 'forbidden') {
        console.error(e.message);
        return 77;
      }
      if (e.code === 'unsupported' || e.code === 'not_found' || e.code === 'model_other_harness' || e.code === 'effort_unknown') {
        console.error(e.message);
        return 65;
      }
      return await placeRefusal(client, e, what, 'session.config');
    }
  } finally {
    client.close();
  }
}

/**
 * `aio new` (feature `session.create.place`): a session on a machine, in a directory, with a model
 * name, and its first message; prints the key and where it runs, then follows the first turn.
 * Exit codes: 0 done (or created, with --detach or without a message), 1 the turn failed, 65 a
 * refused value (`<code>: …` first on stderr), 75 the machine is away, 69 no daemon (or an older
 * one), 77 unauthorized, 2 a value the frame refused (too long, empty), 124 --timeout.
 */
async function newSession(a: CliArgs): Promise<number> {
  const text = a.rest.join(' ').trim();
  const paneFlags = (['pane', 'pane-required', 'headless'] as const).filter((k) => a.values[k] === true);
  if (paneFlags.length > 1) {
    console.error(`aio new: --${paneFlags.join(' and --')} say different things; give one`);
    return 2;
  }
  // Feature `session.pane`: none of them is the machine's default (its `pane.default`; headless until pane input lands, or its owner sets it).
  const pane = a.values.pane ? true : a.values['pane-required'] ? ('required' as const) : a.values.headless ? false : undefined;
  const limit = str(a, 'timeout');
  const timeoutMs = limit !== undefined ? parseDuration(limit) : undefined;
  // Feature `session.create.settings`: --set key=value (a settings key; the value as JSON when it reads as JSON), --env NAME=value,
  // --env-secret NAME=<secret> (a name in the secret store of the machine that runs it).
  let own: { settings?: Record<string, unknown>; env?: Record<string, string | { secret: string }> };
  let aliases: Record<string, string> | undefined;
  try {
    own = ownSettingsOf(a);
    aliases = aliasesOf(a);
  } catch (e) {
    console.error(`aio new: ${(e as Error).message}`);
    return 2;
  }
  const client = await LocalClient.connect(await socketOf(a));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // A daemon that ignores the selector could open the terminal on the wrong server.
    if (str(a, 'pane-server') !== undefined && !(await client.features().catch(() => [] as string[])).includes('session.pane.server')) {
      console.error('aio new: the daemon does not support --pane-server');
      return 69;
    }
    // Feature `session.create.preset`: an older daemon would start the session without it, so it is asked first.
    if (str(a, 'preset') !== undefined && !(await client.features().catch(() => [] as string[])).includes('session.create.preset')) {
      console.error('aio new: this daemon is older: it has no session.create.preset (upgrade it)');
      return 69;
    }
    let r: SessionCreateAnswer;
    const callerWaits = !a.values.detach && Boolean(text);
    const dispatchedBy = str(a, 'by') ?? (process.env.AIO_SESSION_KEY?.trim() || undefined);
    try {
      r = await client.createSession({
        ...(str(a, 'agent') !== undefined ? { agent: str(a, 'agent')! } : {}),
        ...(str(a, 'on') !== undefined ? { machine: str(a, 'on')! } : {}),
        ...(str(a, 'cwd') !== undefined ? { cwd: newCwd(str(a, 'cwd'), str(a, 'on'))! } : {}),
        ...(str(a, 'harness') !== undefined ? { harness: str(a, 'harness')! } : {}),
        ...(str(a, 'model') !== undefined ? { model: str(a, 'model')! } : {}),
        ...(str(a, 'effort') !== undefined ? { effort: str(a, 'effort')! } : {}),
        ...(aliases ? { aliases } : {}),
        ...own,
        ...(str(a, 'provider') !== undefined ? { provider: str(a, 'provider')! } : {}),
        ...(str(a, 'preset') !== undefined ? { preset: str(a, 'preset')! } : {}),
        ...(str(a, 'title') !== undefined ? { title: str(a, 'title')! } : {}),
        ...(dispatchedBy !== undefined ? { dispatchedBy } : {}),
        ...(text ? { input: { content: [{ type: 'text', text }] } } : {}),
        ...(callerWaits ? { callerWaits: true } : {}),
        ...(pane !== undefined ? { pane } : {}),
        ...(str(a, 'pane-server') !== undefined ? { paneServer: str(a, 'pane-server')! } : {}),
        // This client prints the pane's answer: a machine's `pane.default` applies to a create that names it without a pane flag.
        declares: ['session.pane'],
      });
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      return await placeRefusal(client, e, 'new', pane !== undefined ? 'session.pane' : 'session.create.place');
    }
    // The pane is said once, by the pane column (the placement column says it for `aio sessions`).
    const { hosting: _hosting, ...where } = r.placement ?? ({} as NonNullable<SessionCreateAnswer['placement']>);
    // --json: one object at the end (the create's answer, and the first turn's outcome when it was followed).
    const asJson = a.values.json === true;
    if (!asJson) console.log(`${r.sessionKey}${r.placement ? `  ${placementColumn(where)}` : ''}${paneColumn(r, pane === undefined)}`);
    // Feature `session.create.preset.default`: nothing named, so the default preset chose; said, so a different run is never a surprise.
    if (!asJson && r.preset?.default) console.error(`from the default preset ${r.preset.name} (${r.preset.machine !== undefined ? `machine ${r.preset.machine}` : 'all machines'}): --preset, --harness, --provider or --model chooses otherwise`);
    if (!r.checked) console.error(`not checked: ${r.placement?.machine ?? 'that machine'}'s executor is older; a refused directory ends the first turn instead`);
    if (pane !== undefined && r.hosting === undefined) console.error('this daemon is older: it has no session.pane, so the session runs headless');
    if (r.paneStart?.state === 'failed') {
      // The machine's message says what comes next (the next message tries again, or the session cannot start again).
      console.error(`${r.paneStart.error?.code ?? 'pane_start_failed'}: ${r.paneStart.error?.message ?? 'the tab did not start'}`);
      if (asJson) print(r);
      return 70;
    }
    if (r.paneStart?.state === 'waiting') console.error(`waiting in ${paneText(r.paneStart.pane ?? r.placement?.pane)}: startup screen needs an answer (use \`aio requests\` or answer in its terminal)`);
    if (r.input?.error) {
      console.error(`created; the first message was not taken: ${r.input.error.code}: ${r.input.error.message}`);
      if (asJson) print(r);
      return 1;
    }
    if (!text) {
      console.error(`aio attach --session ${r.sessionKey} follows it; aio input --session ${r.sessionKey} <text> talks to it`);
      if (asJson) print(r);
      return 0;
    }
    if (a.values.detach || !r.input) {
      if (asJson) print(r);
      return 0;
    }
    // The session is new: everything from its first event is its own, so the subscription replays from the start.
    const sub = await client.subscribe({ sessionKey: r.sessionKey, tier: 'card', fromSeq: 0, callerWaits: true });
    let timedOut = false;
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        timedOut = true;
        void sub.close();
      }, timeoutMs);
    }
    const got: TurnOutcome | undefined = asJson ? {} : undefined;
    const code = await followTurn(sub, r.input.inputId, got, { alreadyNotedStartup: r.paneStart?.state === 'waiting' });
    if (code === undefined && timedOut) {
      console.error(`new: no answer within ${limit}`);
      if (got) print({ ...r, turn: { ...got, status: 'timeout' } });
      return 124;
    }
    if (got) print({ ...r, turn: got });
    return code ?? 1;
  } finally {
    if (timer) clearTimeout(timer);
    client.close();
  }
}

/** `herdr w1:p3` (the server named when it is not the default). */
function paneText(p: { server?: string; id: string } | undefined): string {
  return p ? `herdr ${p.server && p.server !== 'default' ? `${p.server} ` : ''}${p.id}` : 'its herdr tab';
}

/**
 * What `aio new` adds to the placement line (feature `session.pane`): `in herdr w1:p3 (new tab)`, or
 * `headless (herdr is not running on box-c)` when a pane was asked for (or the machine's default
 * wanted one) and could not be had. `quiet`: no pane flag was given, so a plain `headless` (the
 * machine's default) is not said.
 */
export function paneColumn(r: Pick<SessionCreateAnswer, 'hosting' | 'paneStart' | 'paneSkipped' | 'placement'>, quiet = false): string {
  if (r.hosting === 'pane') {
    const p = r.paneStart?.pane ?? r.placement?.pane;
    if (r.paneStart?.state === 'pending') return '  in a new herdr tab with the first message';
    return p ? `  in ${paneText(p)} (new tab)` : '  in a new herdr tab';
  }
  if (r.hosting === 'headless' && (r.paneSkipped || !quiet)) return `  headless${r.paneSkipped ? ` (${r.paneSkipped.message.replace(/; started headless$/, '')})` : ''}`;
  return '';
}

/** A `--set` / `--env` value: JSON when it reads as JSON (`true`, `3`, `["a"]`, `{"x":1}`, `"quoted"`), else the text as it is. */
function settingValue(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** `aio new`'s own settings and variables: `--set key=value`, `--env NAME=value`, `--env-secret NAME=<secret>` (`atSecret`: `--env NAME=@<secret>` too). */
function ownSettingsOf(a: CliArgs, atSecret = false): { settings?: Record<string, unknown>; env?: Record<string, string | { secret: string }> } {
  const pair = (flag: string, v: string): [string, string] => {
    const at = v.indexOf('=');
    if (at <= 0) throw new Error(`--${flag} takes key=value, not ${JSON.stringify(v)}`);
    return [v.slice(0, at), v.slice(at + 1)];
  };
  const list = (k: string) => ((a.values as Record<string, unknown>)[k] as string[] | undefined) ?? [];
  const settings: Record<string, unknown> = {};
  for (const v of list('set')) {
    const [k, val] = pair('set', v);
    settings[k] = settingValue(val);
  }
  const env: Record<string, string | { secret: string }> = {};
  for (const v of list('env')) {
    const [k, val] = pair('env', v);
    // `aio presets save --env NAME=@secret`: a name in the secret store of the machine that runs it.
    env[k] = atSecret && val.startsWith('@') && val.length > 1 ? { secret: val.slice(1) } : val;
  }
  for (const v of list('env-secret')) {
    const [k, val] = pair('env-secret', v);
    env[k] = { secret: val };
  }
  return { ...(Object.keys(settings).length ? { settings } : {}), ...(Object.keys(env).length ? { env } : {}) };
}

/** `--alias role=model`… (feature `session.create.aliases`): the models of the harness's own roles; none given: undefined. */
function aliasesOf(a: CliArgs): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const v of list(a, 'alias')) {
    const at = v.indexOf('=');
    if (at <= 0 || at === v.length - 1) throw new Error(`--alias takes role=model (subagent=claude-haiku-4-5, opus=…), not ${JSON.stringify(v)}`);
    out[v.slice(0, at)] = v.slice(at + 1);
  }
  return Object.keys(out).length ? out : undefined;
}

/** A preset as one line: its name, where, the kind and what it sets (variables by name only, never a value). */
export function presetLine(p: Preset): string {
  const parts = [
    p.kind,
    ...(p.model !== undefined ? [`model ${p.model}`] : []),
    ...(p.instance !== undefined ? [`harness ${p.instance}`] : []),
    ...(p.provider !== undefined ? [`provider ${p.provider}`] : []),
    ...(p.effort !== undefined ? [`effort ${p.effort}`] : []),
    ...(p.aliases ? [`aliases ${Object.entries(p.aliases).map(([r, m]) => `${r}=${m}`).join(',')}`] : []),
    ...(p.settings ? [`settings ${Object.keys(p.settings).join(',')}`] : []),
    ...(p.env ? [`env ${Object.entries(p.env).map(([k, v]) => (typeof v === 'string' ? k : `${k}=@${v.secret}`)).join(',')}`] : []),
  ];
  return `${p.name}  ${p.scope.machine ?? 'all machines'}${p.default ? '  default' : ''}  ${parts.join(' · ')}`;
}

/**
 * `aio presets` (feature `presets`): the presets saved (`list`), saving one under a name (`save`: for
 * all machines, or one with `--on`; the same name there is replaced whole; `--from <old name>`
 * [`--from-on <machine | all>`] renames or moves one), removing one (`rm`). `aio new --preset <name>`
 * creates a session from one. Exit codes: 0, 2 usage, 65 refused (the code first), 69 older daemon,
 * 77 not the owner.
 */
async function presetsCmd(a: CliArgs): Promise<number> {
  const [sub = 'list', name] = a.rest;
  const json = a.values.json === true;
  const on = str(a, 'on');
  const scope = on !== undefined && on !== 'all' ? { machine: on } : {};
  const usage = 'aio presets list [--json] | save <name> [--on <machine>] --kind <k> [--model <m>] [--harness <instance>] [--provider <id>] [--effort <e>] [--alias role=model]… [--set key=value]… [--env NAME=value | NAME=@secret]… [--default] [--from <old name> [--from-on <machine | all>]] [--json] | rm <name> [--on <machine>] [--json]';
  let frame: { type: string; fields: Record<string, unknown> };
  if (sub === 'list' || sub === 'ls') frame = { type: 'presets', fields: {} };
  else if (sub === 'save' || sub === 'set') {
    const kind = str(a, 'kind');
    if (!name || !kind) {
      console.error(`aio presets save: ${!name ? 'name the preset' : '--kind is required (claude-code, codex, agy, …)'}\nusage: ${usage}`);
      return 2;
    }
    let own: { settings?: Record<string, unknown>; env?: Record<string, string | { secret: string }> };
    let aliases: Record<string, string> | undefined;
    try {
      own = ownSettingsOf(a, true);
      aliases = aliasesOf(a);
    } catch (e) {
      console.error(`aio presets save: ${(e as Error).message}`);
      return 2;
    }
    const from = str(a, 'from');
    const fromOn = str(a, 'from-on');
    frame = {
      type: 'presets.save',
      fields: {
        preset: {
          name,
          scope,
          kind,
          ...(str(a, 'model') !== undefined ? { model: str(a, 'model')! } : {}),
          ...(str(a, 'harness') !== undefined ? { instance: str(a, 'harness')! } : {}),
          ...(str(a, 'provider') !== undefined ? { provider: str(a, 'provider')! } : {}),
          ...(str(a, 'effort') !== undefined ? { effort: str(a, 'effort')! } : {}),
          ...(aliases ? { aliases } : {}),
          ...own,
          ...(a.values.default === true ? { default: true } : {}),
        },
        ...(from !== undefined || fromOn !== undefined ? { from: { name: from ?? name, scope: fromOn !== undefined ? (fromOn === 'all' ? {} : { machine: fromOn }) : scope } } : {}),
      },
    };
  } else if (sub === 'rm' || sub === 'remove') {
    if (!name) {
      console.error(`aio presets rm: name the preset\nusage: ${usage}`);
      return 2;
    }
    frame = { type: 'presets.remove', fields: { name, scope } };
  } else {
    console.error(`usage: ${usage}`);
    return 2;
  }
  const client = await LocalClient.connect(await socketOf(a));
  try {
    let value: PresetsAnswer;
    try {
      value = await client.call<PresetsAnswer>(frame.type, frame.fields);
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      const older = e.code === 'unsupported' || (e.code === 'invalid_frame' && !(await client.features().catch(() => [] as string[])).includes('presets'));
      console.error(older ? 'aio presets: this daemon is older: it has no presets (upgrade it)' : e.message);
      return e.code === 'forbidden' || e.code === 'unauthorized' ? 77 : older ? 69 : 65;
    }
    if (typeof value.unreadable === 'string') console.error(`aio presets: the saved presets do not read (${value.unreadable}): none applies, and nothing is saved over them`);
    if (json) console.log(JSON.stringify(value, null, 2));
    else if (frame.type === 'presets') {
      if (!value.presets.length) console.error('no presets saved (aio presets save <name> --kind <k> …)');
      for (const p of value.presets) console.log(presetLine(p));
    } else console.log(`${name} ${frame.type === 'presets.save' ? 'saved' : 'removed'} for ${on !== undefined && on !== 'all' ? on : 'all machines'}`);
    return 0;
  } finally {
    client.close();
  }
}

/**
 * `aio settings` (features `harness.settings`, `settings.defaults`): a harness's settings, all of them
 * (`schema <kind>`, `--search` words), the defaults saved for sessions (`defaults`), and saving one
 * (`set <key> <value>`) or removing it so the layer above applies (`reset <key>`) for all machines,
 * one (`--on`), or one provider on one (`--on --provider`). `--variable`: a variable (`--secret`: its value
 * names a secret of that machine's store); `effort` with `--kind` saves the effort.
 */
async function settingsCmd(a: CliArgs): Promise<number> {
  const [sub = 'defaults', key, value] = a.rest;
  const json = a.values.json === true;
  const client = await LocalClient.connect(await socketOf(a));
  const ask = async (frame: Record<string, unknown>): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; code: string; message: string }> => {
    const { type, ...fields } = frame as { type: string };
    try {
      return { ok: true, value: await client.call<Record<string, unknown>>(type, fields) };
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      return { ok: false, code: e.code, message: e.message };
    }
  };
  const failed = (r: { code: string; message: string }) => {
    console.error(`aio settings: ${r.message}`);
    return r.code === 'forbidden' ? 77 : r.code === 'unsupported' || (r.code === 'invalid_frame' && /not a method/.test(r.message)) ? 69 : 65;
  };
  try {
    if (sub === 'schema') {
      const kind = key ?? str(a, 'kind');
      if (!kind) {
        console.error('aio settings schema <kind>: claude-code, codex, agy, …');
        return 2;
      }
      const r = await ask({ type: 'harness.settings', kind });
      if (!r.ok) return failed(r);
      const schema = r.value.schema as HarnessSettingsSchema | undefined;
      const words = (str(a, 'search') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
      const shown = (schema?.settings ?? []).filter((x) => words.every((w) => `${x.key} ${x.description ?? ''}`.toLowerCase().includes(w)));
      if (json) {
        console.log(JSON.stringify(schema ? { ...r.value, schema: { ...schema, settings: shown } } : r.value, null, 2));
        return 0;
      }
      if (!schema) {
        console.error(String(r.value.none ?? 'no schema'));
        return 0;
      }
      for (const x of shown) console.log(`${x.in === 'env' ? '$' : ' '}${x.key}  ${x.type}${x.enum ? ` (${x.enum.join('|')})` : ''}${x.default !== undefined ? `  default ${JSON.stringify(x.default)}` : ''}${x.secret ? '  secret' : ''}`);
      return 0;
    }
    if (sub === 'defaults' || sub === 'list' || sub === 'ls') {
      const r = await ask({ type: 'settings.defaults' });
      if (!r.ok) return failed(r);
      if (typeof r.value.unreadable === 'string') console.error(`aio settings: the saved defaults do not read (${r.value.unreadable}): none applies, and nothing is saved over them`);
      console.log(JSON.stringify(r.value.defaults, null, 2));
      return 0;
    }
    if (sub === 'set' || sub === 'reset') {
      const kind = str(a, 'kind');
      if (!kind || !key || (sub === 'set' && value === undefined)) {
        console.error(`aio settings ${sub} <key>${sub === 'set' ? ' <value>' : ''} --kind <k> [--on <machine> [--provider <p>]] [--variable [--secret]]`);
        return 2;
      }
      const isEnv = (a.values as Record<string, unknown>).variable === true;
      const where = key === 'effort' && !a.values.secret ? 'effort' : isEnv ? 'env' : 'settings';
      const v = sub === 'reset' ? undefined : where === 'env' ? (a.values.secret ? { secret: value! } : value!) : where === 'effort' ? value! : settingValue(value!);
      const r = await ask({
        type: 'settings.defaults.set',
        scope: { ...(str(a, 'on') !== undefined ? { machine: str(a, 'on')! } : {}), ...(str(a, 'provider') !== undefined ? { provider: str(a, 'provider')! } : {}) },
        kind,
        in: where,
        key,
        ...(v !== undefined ? { value: v } : {}),
      });
      if (!r.ok) return failed(r);
      console.log(json ? JSON.stringify(r.value, null, 2) : `${key} ${sub === 'set' ? 'saved' : 'removed'} for ${str(a, 'provider') ? `${str(a, 'provider')} on ` : ''}${str(a, 'on') ?? 'all machines'}`);
      return 0;
    }
    if (sub === 'usage') {
      const kind = key ?? str(a, 'kind');
      if (!kind) {
        console.error('aio settings usage <kind>');
        return 2;
      }
      const r = await ask({ type: 'settings.usage', kind });
      if (!r.ok) return failed(r);
      if (json) {
        console.log(JSON.stringify(r.value, null, 2));
        return 0;
      }
      const { useScore } = await import('@agents-io/protocol');
      const keys = Object.entries((r.value.keys ?? {}) as Record<string, SettingUse>).sort((x, y) => useScore(y[1]) - useScore(x[1]));
      for (const [k, u] of keys) console.log(`${k}  machines ${u.machines} · homes ${u.homes} · defaults ${u.defaults} · sessions ${u.sessions}`);
      return 0;
    }
    console.error('aio settings [schema <kind> | defaults | set <key> <value> | reset <key> | usage <kind>]');
    return 2;
  } finally {
    client.close();
  }
}

/**
 * `aio providers` (feature `providers`, decision 84): a machine's providers as it reports them; `add <path>`
 * and `remove <id>` (owner); `candidates` (feature `providers.candidates`, owner): what could be added
 * there. One provider a line: its id, gateway or subscription, its base URL, its default model, how many
 * models its endpoint lists, a subscription's plan and usage.
 */
async function providersCmd(a: CliArgs): Promise<number> {
  const [sub, arg] = a.rest;
  const json = a.values.json === true;
  const client = await LocalClient.connect(await socketOf(a));
  const on = str(a, 'on');
  try {
    let value: Record<string, unknown>;
    try {
      if (sub === 'add' || sub === 'remove') {
        if (!arg) {
          console.error(`aio providers ${sub} <${sub === 'add' ? 'path' : 'id'}> [--on <machine>]`);
          return 2;
        }
        value = await client.call<Record<string, unknown>>(sub === 'add' ? 'providers.add' : 'providers.remove', { ...(on ? { machine: on } : {}), ...(sub === 'add' ? { path: arg, ...(str(a, 'kind') ? { kind: str(a, 'kind') } : {}) } : { provider: arg }) });
      } else if (sub === 'candidates') {
        value = await client.call<Record<string, unknown>>('providers.candidates', { ...(on ? { machine: on } : {}), ...(str(a, 'kind') ? { kind: str(a, 'kind') } : {}) });
      } else if (sub === undefined || sub === 'list' || sub === 'ls') {
        value = await client.call<Record<string, unknown>>('providers', { ...(on ? { machine: on } : {}), ...(a.values.refresh === true ? { refresh: true } : {}) });
      } else {
        console.error('aio providers [--on <machine>] [--refresh] | add <path> | remove <id> | candidates [--kind k]');
        return 2;
      }
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      console.error(`aio providers: ${e.message}`);
      return e.code === 'forbidden' ? 77 : e.code === 'unsupported' || /not a method/.test(e.message) ? 69 : e.code === 'away' ? 75 : 65;
    }
    if (json || sub === 'add' || sub === 'remove') {
      console.log(JSON.stringify(value, null, 2));
      return 0;
    }
    if (sub === 'candidates') {
      const list = (value.candidates ?? []) as ProviderCandidate[];
      if (!list.length) console.log('no candidates: every settings file and home found here is a provider already');
      for (const c of list) console.log(`${c.path}  (${c.kind} ${c.shape})\n  ${c.access}${c.baseUrl ? ` · ${c.baseUrl}` : ''}${c.model ? ` · model ${c.model}` : ''}${c.modelProvider ? ` · ${c.modelProvider}` : ''}${c.keyFrom ? ` · key ${c.keyFrom}` : ''}${c.broken ? ` · broken: ${c.broken}` : ''}\n  ${c.from.join(' · ')}\n  aio providers add ${c.path} --kind ${c.kind}${on ? ` --on ${on}` : ''}`);
      return 0;
    }
    for (const p of (value.providers ?? []) as MachineProvider[]) {
      const models = p.models ? (p.models.state === 'ok' ? `${p.models.ids?.length ?? 0} models` : `models ${p.models.state}${p.models.message ? `: ${p.models.message}` : ''}`) : 'models not asked yet';
      const usage = p.account?.usage?.map((w) => `${w.id} ${w.usedPercent}%`).join(', ');
      console.log(`${p.id}${p.default ? '  (default)' : ''}\n  ${p.access}${p.baseUrl ? ` · ${p.baseUrl}` : ''}${p.model ? ` · model ${p.model}` : ''}${p.effort ? ` · effort ${p.effort}` : ''} · ${models}${p.account?.plan ? ` · plan ${p.account.plan}` : ''}${usage ? ` · ${usage}` : ''}${p.account && p.account.state !== 'ok' && p.account.message ? ` · ${p.account.message}` : ''}${p.broken ? ` · broken: ${p.broken}` : ''}\n  ${[p.file ?? p.home, ...(p.usedBy ?? [])].join(' · ')}`);
    }
    return 0;
  } finally {
    client.close();
  }
}

/**
 * `aio models`' part for a machine's providers (decision 84): a heading line per provider (its kind, id, how it reaches
 * models, the default one marked), then its model ids, a few to a line, or why it lists none.
 */
export function providerLines(providers: readonly MachineProvider[]): string[] {
  const out: string[] = [];
  for (const p of providers) {
    const how = [p.access, p.baseUrl, p.default ? 'default' : undefined, p.broken ? `broken: ${p.broken}` : undefined].filter(Boolean).join(', ');
    out.push(`provider ${p.id} (${p.kind}${how ? `; ${how}` : ''})`);
    const m = p.models;
    if (!m || m.state === 'none') out.push('  no model list');
    else if (m.state === 'failed') out.push(`  models not listed: ${m.message ?? 'failed'}`);
    else {
      const ids = (m.ids ?? []).map((x) => x.id);
      if (!ids.length) out.push('  no models');
      for (let i = 0; i < ids.length; i += 6) out.push(`  ${ids.slice(i, i + 6).join('  ')}`);
    }
  }
  return out;
}

/** `aio models` (feature `models`): the model names a machine knows, one line each (`--json`: the answer as is). */
async function models(a: CliArgs): Promise<number> {
  const client = await LocalClient.connect(await socketOf(a));
  try {
    let r: ModelsAnswer;
    try {
      r = await client.models({ ...(str(a, 'on') !== undefined ? { machine: str(a, 'on')! } : {}), ...(str(a, 'kind') !== undefined ? { kind: str(a, 'kind')! } : {}), ...(str(a, 'session') !== undefined ? { sessionKey: str(a, 'session')! } : {}) });
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      return await placeRefusal(client, e, 'models', 'models');
    }
    if (a.values.json) {
      console.log(JSON.stringify(r, null, 2));
      return 0;
    }
    if (r.stale) console.error(`${r.machine} is away: its names as it said last`);
    const providers = (r as { providers?: MachineProvider[] }).providers ?? [];
    if (!r.models.length && !providers.length) console.error(`no model names on ${r.machine} in this config; --model id:<model id> passes a model id`);
    for (const l of modelLines(r.models)) console.log(`  ${l}`);
    // Decision 84: the machine's own providers and the models each lists (asked there with its own key): --provider <id> --model id:<model> starts on one.
    for (const l of providerLines(providers)) console.log(l);
    return 0;
  } finally {
    client.close();
  }
}

/**
 * `aio tui`: the harness's own terminal UI on a session (decision 15). The daemon keeps the
 * session and its channels; the TUI is one more client of the same thread, so channel messages
 * show up in it and what is typed there is in the session's log.
 */
async function tui(a: CliArgs): Promise<number> {
  const client = await LocalClient.connect(await socketOf(a));
  let t: TuiAttach;
  try {
    t = await client.tuiAttach(str(a, 'session'));
  } finally {
    client.close();
  }
  if (process.stderr.isTTY) console.error(`aio: ${t.sessionKey} → ${t.harness} ${t.nativeId}`);
  const env = { ...process.env };
  for (const k of t.unsetEnv ?? []) delete env[k];
  const child = spawn(t.command, t.args, { cwd: t.cwd, stdio: 'inherit', env: { ...env, ...t.env } });
  return new Promise((done, fail) => {
    child.on('error', (e) => fail(new CommandError('spawn_failed', `${t.command}: ${e.message}`)));
    child.on('exit', (code, signal) => done(code ?? (signal ? 128 + (osConstants.signals[signal] ?? 0) : 1)));
  });
}

async function doctor(a: CliArgs): Promise<number> {
  if (a.rest.length) throw new ConfigError('usage: aio doctor [--json]');
  const client = await LocalClient.connect(await socketOf(a));
  try {
    const sessions = await client.sessions({ archived: 'include', includeChildren: true });
    const invalidSessionKeys = sessions.filter((session) => !session.sessionKey.trim()).map((session) => session.sessionKey);
    if (a.values.json) print({ invalidSessionKeys });
    else if (!invalidSessionKeys.length) console.log('No blank session keys.');
    else for (const key of invalidSessionKeys) console.log(`Blank session key: ${JSON.stringify(key)} — aio archive '${key}'`);
    return invalidSessionKeys.length ? 1 : 0;
  } finally {
    client.close();
  }
}

async function sessions(a: CliArgs): Promise<number> {
  if (a.values.past) return pastSessions(a);
  if (a.values.archived && a.values.all) throw new ConfigError('aio sessions: --archived or --all, not both');
  const client = await LocalClient.connect(await socketOf(a));
  // Feature `session.archive`: the archived sessions are left out unless asked for (--archived: only them, --all: every one).
  const archived = a.values.archived ? ('only' as const) : a.values.all ? ('include' as const) : undefined;
  // An older daemon ignores the filter and lists every session: --archived there would print them all as if put away.
  if (archived === 'only' && !(await archiveSupported(client, 'sessions --archived'))) {
    client.close();
    return 69;
  }
  const includeChildren = a.values['include-children'] === true;
  const list = (await client.sessions({ ...(archived ? { archived } : {}), ...(includeChildren ? { includeChildren: true } : {}) })).filter(
    (s) => !isInternalStreamKey(s.sessionKey),
  );
  client.close();
  if (a.values.json) {
    console.log(JSON.stringify(list, null, 2));
    return 0;
  }
  for (const s of list) console.log(sessionLine(s));
  return 0;
}

/** The daemon has feature `session.archive`; else says so (`aio <what>`: upgrade it) and false. */
async function archiveSupported(client: LocalClient, what: string): Promise<boolean> {
  const features = await client.features().catch(() => [] as string[]);
  if (features.includes('session.archive')) return true;
  console.error(`aio ${what}: this daemon is older: it has no session.archive (upgrade it)`);
  return false;
}

/** The daemon has feature `session.rename`; else says so (`aio rename`: upgrade it) and false. */
async function renameSupported(client: LocalClient): Promise<boolean> {
  const features = await client.features().catch(() => [] as string[]);
  if (features.includes('session.rename')) return true;
  console.error('aio rename: this daemon is older: it has no session.rename (upgrade it)');
  return false;
}

/**
 * `aio rename <key> (<title…> | --clear)` (feature `session.rename`, SI-2): set a session's own
 * title (or `--clear` to return to its fallback title). Exit codes: 0; 2 usage; 65 refused
 * (`not_found`, `unsupported`, `invalid_frame` from a daemon that has `session.rename`); 69 no
 * daemon or one without `session.rename`; 77 not allowed.
 */
async function renameCmd(a: CliArgs): Promise<number> {
  const [key, ...words] = a.rest;
  const clear = a.values.clear === true;
  if (!key || !key.trim()) throw new ConfigError('usage: aio rename <session key> (<title…> | --clear) [--op-id <id>] [--json]');
  if (clear && words.length > 0) throw new ConfigError('aio rename: --clear takes no title');
  if (!clear && words.length === 0) throw new ConfigError('usage: aio rename <session key> (<title…> | --clear) [--op-id <id>] [--json]');
  const title = clear ? null : words.join(' ');
  const opId = str(a, 'op-id');
  // `me`: the session this command runs in names its own work (SI-2), over reach.
  const self = key === 'me';
  const client = self ? await connectReach(a) : await LocalClient.connect(await socketOf(a));
  try {
    try {
      const r = self ? await client.call<SessionRenameAnswer>('session.rename', { title }) : await client.renameSession(key, title, opId);
      if (a.values.json) {
        console.log(JSON.stringify(r, null, 2));
      } else if (r.title !== undefined) {
        console.log(`${r.sessionKey}: ${r.title}${r.titleSource && r.titleSource !== 'explicit' ? ` (${r.titleSource})` : ''}`);
      } else {
        console.log(`${r.sessionKey}: (no title)`);
      }
      return 0;
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      if (e.code === 'invalid_frame') {
        if (!(await renameSupported(client))) return 69;
        console.error(e.message);
        return 65;
      }
      if (e.code === 'unsupported') {
        if (!(await renameSupported(client))) return 69;
        console.error(e.message);
        return 65;
      }
      console.error(e.message);
      if (e.code === 'forbidden' || e.code === 'unauthorized') return 77;
      if (e.code === 'not_found') return 65;
      return 1;
    }
  } finally {
    client.close();
  }
}

/** The daemon has feature `session.role`; else says so (`aio role`: upgrade it) and false. */
async function roleSupported(client: LocalClient): Promise<boolean> {
  const features = await client.features().catch(() => [] as string[]);
  if (features.includes('session.role')) return true;
  console.error('aio role: this daemon is older: it has no session.role (upgrade it)');
  return false;
}

const ROLE_USAGE =
  'usage: aio role set <session key> <label…> [--scope "<what it leads>"] [--handoff <pointer>] | aio role clear <session key> | aio role list | aio role handover <label…> --to <session key> [--from <session key>] [--handoff <pointer>] [--line "<text>"]   [--op-id <id>] [--json]';

/**
 * `aio role set <key> <label…>`, `aio role clear <key>`, `aio role list` (feature `session.role`,
 * SI-11): the owner's role on a session, a free label. `list` prints each session that has one
 * (`session`, `role`, `machine`, `state`; `--json`: `{ roles: [...] }`). Exit codes: 0; 2 usage; 65
 * refused (`not_found`, `unsupported`, `invalid_frame`); 69 no daemon or one without `session.role`;
 * 77 not allowed (anyone but the owner or a host).
 */
async function roleCmd(a: CliArgs): Promise<number> {
  const [op, key, ...words] = a.rest;
  if (op === 'list' || op === undefined) {
    if (key !== undefined) throw new ConfigError(ROLE_USAGE);
    const client = await LocalClient.connect(await socketOf(a));
    try {
      if (!(await roleSupported(client))) return 69;
      const list = (await client.sessions({ archived: 'exclude' })).filter((s) => s.role !== undefined && !isInternalStreamKey(s.sessionKey));
      const roles = list
        .map((s) => ({ session: s.sessionKey, role: s.role!, ...(s.placement?.machine ? { machine: s.placement.machine } : {}), state: s.state, ...(s.roleCard ? { card: s.roleCard } : {}) }))
        .sort((x, y) => (x.role < y.role ? -1 : x.role > y.role ? 1 : x.session < y.session ? -1 : 1));
      if (a.values.json) console.log(JSON.stringify({ roles }, null, 2));
      else if (!roles.length) console.error('no session has a role (aio role set <session key> <label>)');
      else for (const r of roles) console.log([r.role, r.session, r.machine ?? '-', r.state, ...(r.card ? [`${r.card.scope ?? '-'}`, r.card.handoff ?? '-'] : [])].join('\t'));
      return 0;
    } finally {
      client.close();
    }
  }
  if (op === 'handover') return roleHandoverCmd(a, [key, ...words].filter((w): w is string => w !== undefined).join(' '));
  if (op !== 'set' && op !== 'clear') throw new ConfigError(ROLE_USAGE);
  if (op === 'clear' && (str(a, 'scope') !== undefined || str(a, 'handoff') !== undefined)) throw new ConfigError('aio role clear: takes no --scope or --handoff (a role\'s card stays with the role)');
  if (!key || !key.trim()) throw new ConfigError(ROLE_USAGE);
  if (op === 'clear' && words.length > 0) throw new ConfigError('aio role clear: takes a session key and no label');
  if (op === 'set' && !words.join(' ').trim()) throw new ConfigError(ROLE_USAGE);
  const role = op === 'clear' ? null : words.join(' ');
  const opId = str(a, 'op-id');
  const client = await LocalClient.connect(await socketOf(a));
  try {
    try {
      const scope = str(a, 'scope');
      const handoff = str(a, 'handoff');
      const card = scope !== undefined || handoff !== undefined ? { ...(scope !== undefined ? { scope: scope.trim() ? scope : null } : {}), ...(handoff !== undefined ? { handoff: handoff.trim() ? handoff : null } : {}) } : undefined;
      if (card && !(await client.features().catch(() => [] as string[])).includes('session.role.card')) {
        console.error('aio role set --scope/--handoff: this daemon is older: it has no session.role.card (upgrade it)');
        return 69;
      }
      const r = await client.setSessionRole(key, role, opId, card);
      if (a.values.json) console.log(JSON.stringify(r, null, 2));
      else console.log(`${r.sessionKey}: ${r.role ?? '(no role)'}${r.card?.scope !== undefined ? ` — ${r.card.scope}` : ''}${r.card?.handoff !== undefined ? ` (handoff: ${r.card.handoff})` : ''}`);
      return 0;
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      if (e.code === 'invalid_frame' || e.code === 'unsupported' || e.code === 'unknown_frame' || e.code === 'bad_frame') {
        if (!(await roleSupported(client))) return 69;
        console.error(e.message);
        return 65;
      }
      console.error(e.message);
      if (e.code === 'forbidden' || e.code === 'unauthorized') return 77;
      if (e.code === 'not_found') return 65;
      return 1;
    }
  } finally {
    client.close();
  }
}

/**
 * `aio role handover <label…> --to <session key> [--from <session key>] [--handoff <pointer>] [--line "<text>"]`
 * (feature `session.role.handover`, SI-12): the role moves to `--to`, what waited for the old holder follows, the new
 * holder is sent the role's card, the old holder retires. Exit codes: 0; 2 usage; 65 refused (`not_found`,
 * `archived`, `ambiguous`, `not_holder`, …); 69 no daemon or one without `session.role.handover`; 77 not allowed.
 */
async function roleHandoverCmd(a: CliArgs, label: string): Promise<number> {
  const to = str(a, 'to');
  if (!label.trim() || !to) throw new ConfigError('usage: aio role handover <label…> --to <session key> [--from <session key>] [--handoff <pointer>] [--line "<text>"] [--json]');
  const client = await LocalClient.connect(await socketOf(a));
  try {
    if (!(await client.features().catch(() => [] as string[])).includes('session.role.handover')) {
      console.error('aio role handover: this daemon is older: it has no session.role.handover (upgrade it)');
      return 69;
    }
    try {
      const r = await client.roleHandover({
        role: label,
        to,
        ...(str(a, 'from') !== undefined ? { from: str(a, 'from')! } : {}),
        ...(str(a, 'handoff') !== undefined ? { handoff: str(a, 'handoff')! } : {}),
        ...(str(a, 'line') !== undefined ? { line: str(a, 'line')! } : {}),
        ...(str(a, 'op-id') !== undefined ? { opId: str(a, 'op-id')! } : {}),
      });
      if (a.values.json) console.log(JSON.stringify(r, null, 2));
      else console.log(roleHandoverLine(r));
      return 0;
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      console.error(e.message);
      if (e.code === 'forbidden' || e.code === 'unauthorized') return 77;
      if (e.code === 'unknown_frame' || e.code === 'bad_frame') return 69;
      return 65;
    }
  } finally {
    client.close();
  }
}

/** One line saying what `aio role handover` did. */
export function roleHandoverLine(r: SessionRoleHandoverAnswer): string {
  const moved = `${r.moved.waits} waits, ${r.moved.listeners} listeners, ${r.moved.items} queued items${r.moved.children.length ? `; ${r.moved.children.join(', ')} now answer to ${r.to}` : ''}`;
  const retired = r.retired ? `; ${r.retired.sessionKey} retired${r.retired.close?.state === 'pending' ? ' (its tab closes when its turn ends)' : ''}` : r.from !== undefined ? `; ${r.from} stays open` : '';
  return `role "${r.role}" ${r.from !== undefined ? `handed from ${r.from} ` : 'given '}to ${r.to} (${moved}); card sent (${r.notice.delivery})${retired}`;
}

/** The daemon has feature `session.info`; else says so (`aio info`: upgrade it) and false. */
async function infoSupported(client: LocalClient): Promise<boolean> {
  const features = await client.features().catch(() => [] as string[]);
  if (features.includes('session.info')) return true;
  console.error('aio info: this daemon is older: it has no session.info (upgrade it)');
  return false;
}

/** Human-readable lines for `aio info` (feature `session.info`, SI-3). */
export function formatInfoLines(r: SessionInfoAnswer): string[] {
  const l = r.launch;
  const lines: string[] = [];
  const head = r.sessionKey ? `session    ${r.sessionKey}` : `native     ${r.machine}/${l.harness.kind}/${r.nativeId ?? 'unknown'}`;
  lines.push(head);
  const running = r.running === true ? 'running' : r.running === false ? 'not running' : 'unknown';
  // One hosting word whoever started it (decision 68); who did is said on the `started` line, display only.
  lines.push(`machine    ${r.machine} · ${l.hosting} · ${running}`);
  const liveTab = r.placement?.tab;
  const fmtTab = (t: NonNullable<SessionInfoAnswer['placement']>['tab']) => {
    if (!t) return '';
    const place = tabPlaceText(t);
    return `herdr ${t.server} ${t.id}${t.pane ? ` (${t.pane})` : ''}${place ? ` · ${place}` : ''}`;
  };
  if (liveTab) {
    lines.push(`tab        ${fmtTab(liveTab)}`);
  }
  if (l.tab !== 'none' && l.tab !== 'unknown') {
    const startFmt = fmtTab(l.tab);
    if (!liveTab) {
      lines.push(`${r.running === false ? 'start tab ' : 'tab       '} ${startFmt}`);
    } else if (startFmt !== fmtTab(liveTab)) {
      lines.push(`start tab  ${startFmt}`);
    }
  }
  lines.push(`cwd        ${l.cwd}${r.gitBranch !== 'unknown' ? ` · branch ${r.gitBranch}` : ''}`);
  lines.push(
    `harness    ${l.harness.kind}${l.harness.instance ? ` (${l.harness.instance})` : ''} · version ${l.harness.version} · client ${l.harness.client}`,
  );
  const modelBits = [l.modelId];
  if (l.model && l.model !== l.modelId) modelBits.push(`chosen ${l.model}${l.modelSource ? ` (${l.modelSource})` : ''}`);
  if (l.profile) modelBits.push(`profile ${l.profile}`);
  lines.push(`model      ${modelBits.join(' · ')} · effort ${l.effort}`);
  lines.push(`mode       ${l.mode} · permissions ${l.permissionMode}`);
  if (l.agent) lines.push(`agent      ${l.agent} · by ${l.by}`);
  else lines.push(`by         ${l.by}`);
  const fmtTs = (v: number | 'unknown') => (typeof v === 'number' ? new Date(v).toISOString() : v);
  // An older daemon said `adopted` instead of `startedBy`.
  const legacyAdopted = (l as { adopted?: unknown }).adopted;
  const startedBy = l.startedBy ?? (legacyAdopted === true ? 'person' : legacyAdopted === false ? 'host' : 'unknown');
  const startedByText = startedBy === 'host' ? ' by agents-io' : startedBy === 'person' ? ' by hand' : '';
  lines.push(`started    ${fmtTs(l.startedAt)}${startedByText} · active ${fmtTs(l.lastActiveAt)}`);
  if (l.flags !== 'unknown') lines.push(`flags      ${l.flags.length ? l.flags.join(', ') : '(none)'}`);
  else lines.push(`flags      unknown`);
  if (l.envKeys !== 'unknown') lines.push(`env keys   ${l.envKeys.length ? l.envKeys.join(', ') : '(none)'}`);
  else lines.push(`env keys   unknown`);
  if (l.catalog !== 'none' && l.catalog !== 'unknown') {
    lines.push(
      `catalog    ${l.catalog.model}${l.catalog.rev ? ` (${l.catalog.rev})` : ''}${l.catalog.profile ? ` · profile ${l.catalog.profile}${l.catalog.profileRev ? ` (${l.catalog.profileRev})` : ''}` : ''}`,
    );
  } else {
    lines.push(`catalog    ${l.catalog}`);
  }
  if (l.launchMaterial !== 'none' && l.launchMaterial !== 'unknown') {
    lines.push(`material   v${l.launchMaterial.v} · ${l.launchMaterial.rev}`);
  } else {
    lines.push(`material   ${l.launchMaterial}`);
  }
  if (r.now) {
    const diffs: string[] = [];
    if (r.now.harness?.version !== undefined) diffs.push(`version ${r.now.harness.version}`);
    if (r.now.modelId !== undefined) diffs.push(`model ${r.now.modelId}`);
    else if (r.now.model !== undefined) diffs.push(`model ${r.now.model}`);
    if (r.now.effort !== undefined) diffs.push(`effort ${r.now.effort}`);
    if (r.now.mode !== undefined) diffs.push(`mode ${r.now.mode}`);
    if (r.now.permissionMode !== undefined) diffs.push(`permissions ${r.now.permissionMode}`);
    if (diffs.length) lines.push(`now        ${diffs.join(' · ')}`);
  }
  if (r.resolvedState) {
    lines.push(`state      ${r.resolvedState.phase} (${r.resolvedState.reason}${r.resolvedState.detail ? `: ${r.resolvedState.detail}` : ''})`);
  }
  if (r.context) {
    lines.push(`context    ${formatContextUsage(r.context)}`);
  }
  if (r.transcriptPath) {
    lines.push(`transcript ${r.transcriptPath}`);
  }
  if (r.resumeCommand) {
    lines.push(`resume     ${r.resumeCommand}`);
  }
  if (r.counts !== 'unknown') {
    const extras = [
      ...(r.counts.compactions !== undefined && r.counts.compactions > 0 ? [`${r.counts.compactions} compactions`] : []),
      ...(r.counts.outputTokens !== undefined && r.counts.outputTokens > 0 ? [`${r.counts.outputTokens} output tokens`] : []),
    ];
    lines.push(
      `counts     ${r.counts.messages} messages · ${r.counts.turns} turns · ${r.counts.steps} steps · ${r.counts.requests} requests · ${r.counts.subagents} subagents${extras.length ? ` · ${extras.join(' · ')}` : ''}`,
    );
  } else {
    lines.push(`counts     unknown`);
  }
  return lines;
}

/**
 * `aio info (<session key> | --native <machine> <kind> <native id>) [--json]` (feature `session.info`, SI-3).
 * Exit codes: 0; 2 usage; 65 refused (`not_found`, `machine_unknown`, `invalid_frame`);
 * 69 no daemon or older daemon; 75 machine away; 77 not allowed.
 */
async function infoCmd(a: CliArgs): Promise<number> {
  const native = a.values.native === true;
  let query: { sessionKey: string } | { machine: string; kind: string; nativeId: string };
  if (native) {
    if (a.rest.length !== 3) throw new ConfigError('usage: aio info --native <machine> <kind> <native id> [--json]');
    const [machine, kind, nativeId] = a.rest as [string, string, string];
    query = { machine, kind, nativeId };
  } else {
    if (a.rest.length !== 1) throw new ConfigError('usage: aio info (<session key> | --native <machine> <kind> <native id>) [--json]');
    query = { sessionKey: a.rest[0]! };
  }
  const client = await LocalClient.connect(await socketOf(a));
  try {
    try {
      const r = await client.sessionInfo(query);
      if (a.values.json) {
        console.log(JSON.stringify(r, null, 2));
      } else {
        for (const line of formatInfoLines(r)) console.log(line);
      }
      return 0;
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      if (e.code === 'invalid_frame' || e.code === 'unsupported') {
        if (!(await infoSupported(client))) return 69;
        console.error(e.message);
        return 65;
      }
      console.error(e.message);
      if (e.code === 'forbidden' || e.code === 'unauthorized' || e.code === 'not_allowed') return 77;
      if (e.code === 'machine_away' || e.code === 'away') return 75;
      if (e.code === 'not_found' || e.code === 'machine_unknown') return 65;
      return 1;
    }
  } finally {
    client.close();
  }
}

/** The daemon has feature `session.files`; else says so (`aio files`: upgrade it) and false. */
async function filesSupported(client: LocalClient): Promise<boolean> {
  const features = await client.features().catch(() => [] as string[]);
  if (features.includes('session.files')) return true;
  console.error('aio files: this daemon is older: it has no session.files (upgrade it)');
  return false;
}

const TERMINAL_UNSAFE = /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

function escapeTerminalPath(s: string): string {
  return s.replace(TERMINAL_UNSAFE, (ch) => {
    const code = ch.charCodeAt(0);
    if (code === 0x0a) return '\\n';
    if (code === 0x0d) return '\\r';
    if (code === 0x09) return '\\t';
    return code <= 0xff ? `\\x${code.toString(16).padStart(2, '0')}` : `\\u${code.toString(16).padStart(4, '0')}`;
  });
}

/** Human-readable lines for `aio files` (feature `session.files`, SI-4). */
export function formatFilesLines(r: SessionFilesAnswer): string[] {
  if (r.files.length === 0 && r.outside === 0) return ['(no files)'];
  const rows = r.files.map((f) => {
    const stat = f.changed
      ? `+${f.changed.added} −${f.changed.removed}${f.read ? ' (read)' : ''}`
      : f.read
        ? 'read'
        : '';
    return { stat, path: `${escapeTerminalPath(f.path)}${f.outside ? ' [outside]' : ''}` };
  });
  const width = rows.reduce((m, row) => Math.max(m, row.stat.length), 0);
  const lines = rows.map((row) => `${row.stat.padEnd(width)}  ${row.path}`);
  const notes: string[] = [];
  if (r.outside > 0) notes.push(`${r.outside} outside scope`);
  if (r.truncated) notes.push(`truncated at ${r.files.length} files`);
  if (notes.length) lines.push(`(${notes.join('; ')})`);
  return lines;
}

/** The daemon has feature `session.item.diff`; else says so (`aio diff`: upgrade it) and false. */
async function itemDiffSupported(client: LocalClient): Promise<boolean> {
  const features = await client.features().catch(() => [] as string[]);
  if (features.includes('session.item.diff')) return true;
  console.error('aio diff: this daemon is older: it has no session.item.diff (upgrade it)');
  return false;
}

function formatPatchLines(p: DiffFilePatch): string[] {
  const out: string[] = [];
  const label = p.op === 'move' && p.fromPath ? `${escapeTerminalPath(p.fromPath)} -> ${escapeTerminalPath(p.path)}` : escapeTerminalPath(p.path);
  const tags: string[] = [p.op];
  if (p.added !== undefined || p.removed !== undefined) tags.push(`+${p.added ?? 0} -${p.removed ?? 0}`);
  if (p.outside) tags.push('outside');
  if (p.binary) tags.push('binary');
  if (p.oversized) tags.push(`oversized (${p.size ?? 0} bytes)`);
  if (p.redacted === 'secret') tags.push('secret redacted');
  else if (p.secret) tags.push('secret');
  out.push(`=== ${label} [${tags.join(', ')}] ===`);
  for (const h of p.hunks) {
    out.push(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@${h.header ? ` ${escapeTerminalPath(h.header)}` : ''}`);
    for (const l of h.lines) {
      const prefix = l.kind === 'add' ? '+' : l.kind === 'remove' ? '-' : ' ';
      out.push(`${prefix}${escapeTerminalPath(l.text)}`);
    }
  }
  return out;
}

/** Human-readable lines for `aio diff --item` (feature `session.item.diff`, SI-9). */
export function formatItemDiffLines(r: SessionItemDiffAnswer): string[] {
  if (!r.available && r.files.length === 0) {
    return [`(no diff available: ${r.reason ?? 'no_content'}; source=${r.source})`];
  }
  const lines: string[] = [];
  for (const f of r.files) lines.push(...formatPatchLines(f));
  const notes: string[] = [];
  if (!r.available && r.reason) notes.push(`unavailable: ${r.reason}`);
  if (r.outside > 0) notes.push(`${r.outside} outside scope`);
  if (r.truncated) notes.push(`truncated${r.nextCursor ? ` (next cursor: ${r.nextCursor})` : ''}`);
  if (notes.length) lines.push(`(${notes.join('; ')})`);
  return lines;
}

/** Human-readable lines for `aio diff <sessionKey> <path>` (feature `session.item.diff`, SI-9). */
export function formatDiffFileLines(r: SessionDiffFileAnswer): string[] {
  if (r.entries.length === 0) return [`(no recorded changes for ${escapeTerminalPath(r.path)})`];
  const lines: string[] = [];
  for (const e of r.entries) {
    const hdr = [e.itemId ? `item=${e.itemId}` : undefined, e.turnId ? `turn=${e.turnId}` : undefined, `source=${e.source}`].filter(Boolean).join(' ');
    lines.push(`--- ${hdr} ---`);
    if (e.patch) lines.push(...formatPatchLines(e.patch));
    else lines.push(`(no content: ${e.reason ?? 'no_content'})`);
  }
  if (r.truncated) lines.push(`(truncated${r.nextCursor ? `; next cursor: ${r.nextCursor}` : ''})`);
  return lines;
}

function posIntOpt(a: CliArgs, name: string): number | undefined {
  const raw = str(a, name);
  if (raw === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(raw)) throw new ConfigError(`--${name} must be a positive integer`);
  return Number.parseInt(raw, 10);
}

async function requestsSupported(client: LocalClient, includeParked = false): Promise<boolean> {
  try {
    const f = await client.features();
    if (!f.includes('requests.list')) {
      console.error('aio requests: this daemon is older: it has no requests.list (upgrade it)');
      return false;
    }
    if (includeParked && !f.includes('requests.waiting')) {
      console.error('aio requests: this daemon is older: it has no requests.waiting (--parked requires an upgraded daemon)');
      return false;
    }
    return true;
  } catch (e) {
    if (e instanceof CommandError && (e.code === 'invalid_frame' || e.code === 'unsupported')) {
      console.error(
        includeParked
          ? 'aio requests: this daemon is older: it has no requests.waiting (--parked requires an upgraded daemon)'
          : 'aio requests: this daemon is older: it has no requests.list (upgrade it)',
      );
      return false;
    }
    throw e;
  }
}

function formatWaitCountdown(ms: number): string {
  if (ms <= 0) return 'now';
  const sec = Math.max(1, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  if (hr < 48) return remMin > 0 ? `${hr}h${remMin}m` : `${hr}h`;
  const days = Math.floor(hr / 24);
  const remHr = hr % 24;
  return remHr > 0 ? `${days}d${remHr}h` : `${days}d`;
}

function formatRequestNextAction(q: OpenRequest, now: number): string {
  if (!q.nextAction || q.nextActionAt === undefined) return '-';
  const rel = formatWaitCountdown(q.nextActionAt - now);
  const when = rel === 'now' ? 'now' : `in ${rel}`;
  switch (q.nextAction) {
    case 'remind':
      return `next: remind${q.nextReminderIndex !== undefined ? ` #${q.nextReminderIndex}` : ''} ${when}`;
    case 'default_assume':
      return `next: assume default ${when}`;
    case 'expire_park':
      return `next: park ${when}`;
    case 'agent_timeout':
      return `next: agent timeout ${when}`;
  }
}

/** Human-readable lines for `aio requests` (feature `requests.list` / `requests.waiting`). */
export function formatRequestLines(r: RequestsListAnswer, now = Date.now()): string[] {
  const parked = r.parked ?? [];
  if (r.requests.length === 0 && parked.length === 0) return ['(no open requests)'];
  const lines: string[] = [];
  if (r.requests.length === 0) {
    lines.push('(no open requests)');
  } else {
    for (const q of r.requests) {
      const title = escapeTerminalPath(q.title);
      const waitCol =
        q.waitState === 'reminded' && q.reminderStage !== undefined && q.reminderStage > 0
          ? `reminded (#${q.reminderStage})`
          : (q.waitState ?? 'open');
      const nextCol = formatRequestNextAction(q, now);
      const meta = [
        q.kind,
        ...(q.turnId ? [`turn:${escapeTerminalPath(q.turnId)}`] : []),
        ...(q.riskLevel ? [`risk:${q.riskLevel}`] : []),
        ...(q.appointed ? [`delegate:${q.appointed.sessionKey}`] : []),
        ...(q.answerable ? ['answerable'] : ['read-only']),
        ...(q.machine ? [q.machine] : []),
      ].join(', ');
      const steps = q.history?.filter((step) => step.kind !== 'opened') ?? [];
      const passUpSuffix = !steps.length && q.passUp?.note ? `\t[pass-up: ${escapeTerminalPath(q.passUp.note)}]` : '';
      lines.push(`${q.sessionKey}\t${q.requestId}\t${waitCol}\t${nextCol}\t${meta}\t${title}${passUpSuffix}`);
      for (const step of steps) {
        const route = [step.by, step.to].filter(Boolean).join(' → ');
        const detail = [step.kind.replaceAll('_', ' '), route, step.reason, step.note].filter(Boolean).join('  ');
        lines.push(`  ${escapeTerminalPath(detail)}`);
      }
    }
  }
  if (parked.length > 0) {
    lines.push('Parked:');
    for (const p of parked) {
      lines.push(
        `${p.sessionKey}\t${p.requestId}\texpired_parked\t${escapeTerminalPath(p.title)}\t${escapeTerminalPath(p.resumeHint)}`,
      );
    }
  }
  return lines;
}

/**
 * `aio requests [--session <key>] [--parked] [--json]` (feature `requests.list` / `requests.waiting`).
 * Exit codes: 0; 2 usage; 65 refused (`not_found`, `invalid_frame`); 69 no daemon or older daemon; 77 not allowed.
 */
async function deliveriesSupported(client: LocalClient): Promise<boolean> {
  try {
    const f = await client.features();
    if (f.includes('feed.deliveries')) return true;
    console.error('aio deliveries: this daemon is older: it has no feed.deliveries (upgrade it)');
    return false;
  } catch (e) {
    if (e instanceof CommandError && (e.code === 'invalid_frame' || e.code === 'unsupported')) {
      console.error('aio deliveries: this daemon is older: it has no feed.deliveries (upgrade it)');
      return false;
    }
    throw e;
  }
}

/** Human-readable lines for `aio deliveries` (feature `feed.deliveries`). */
export function formatDeliveryLines(r: DeliveriesListAnswer): string[] {
  if (r.deliveries.length === 0) return ['(no deliveries)'];
  return r.deliveries.map((d: FeedDelivery) => {
    const where = d.closedWhere ? ` (${escapeTerminalPath(d.closedWhere)})` : '';
    const stageTag = d.stage === 'reminder' ? ` [rem#${d.reminderIndex ?? '?'}]` : '';
    const actor =
      d.answeredBy === undefined
        ? ''
        : typeof d.answeredBy === 'string'
          ? ` by:${escapeTerminalPath(d.answeredBy)}`
          : ` by:${escapeTerminalPath(d.answeredBy.id ? `${d.answeredBy.kind}:${d.answeredBy.id}` : d.answeredBy.kind)}`;
    const waitTag = d.waitState ? ` [${d.waitState}]` : '';
    const item = escapeTerminalPath(d.requestId ?? (d.noticeSeq !== undefined ? `notice:${d.noticeSeq}` : d.itemKey));
    return `${escapeTerminalPath(d.id)}\t${d.status}${where}${actor}${waitTag}\t${d.category}${stageTag}\t${escapeTerminalPath(d.target)}\t${escapeTerminalPath(d.sessionKey)}\t${item}`;
  });
}

/**
 * `aio deliveries [--session <key>] [--request <id>] [--item <key>] [--limit <n>] [--json]` (feature `feed.deliveries`).
 * Exit codes: 0; 2 usage; 65 refused; 69 no daemon or older daemon; 77 not allowed.
 */
async function deliveriesCmd(a: CliArgs): Promise<number> {
  if (a.rest.length > 0) throw new ConfigError('usage: aio deliveries [--session <key>] [--request <id>] [--item <key>] [--limit <n>] [--json]');
  const rawLimit = str(a, 'limit');
  const limit = rawLimit !== undefined ? Number(rawLimit) : undefined;
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > DELIVERIES_LIMIT_MAX)) {
    throw new ConfigError(`aio deliveries: --limit must be 1 to ${DELIVERIES_LIMIT_MAX}`);
  }
  const q: DeliveriesListQuery = {
    ...(str(a, 'session') !== undefined ? { sessionKey: str(a, 'session')! } : {}),
    ...(str(a, 'request') !== undefined ? { requestId: str(a, 'request')! } : {}),
    ...(str(a, 'item') !== undefined ? { itemKey: str(a, 'item')! } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
  const client = await LocalClient.connect(await socketOf(a));
  try {
    try {
      const r = await client.deliveriesList(q);
      if (a.values.json) {
        console.log(JSON.stringify(r, null, 2));
      } else {
        for (const line of formatDeliveryLines(r)) console.log(line);
      }
      return 0;
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      if (e.code === 'invalid_frame' || e.code === 'unsupported') {
        if (!(await deliveriesSupported(client))) return 69;
        console.error(e.message);
        return 65;
      }
      console.error(e.message);
      if (e.code === 'forbidden' || e.code === 'unauthorized' || e.code === 'not_allowed') return 77;
      return exitCodeFor(e);
    }
  } finally {
    client.close();
  }
}

function parseSinceTimestamp(raw: string, flag = '--since'): number {
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  try {
    const dur = parseDuration(trimmed);
    return Math.max(0, Date.now() - dur);
  } catch {
    const ms = Date.parse(trimmed);
    if (Number.isFinite(ms) && ms >= 0) return ms;
    throw new ConfigError(`invalid ${flag} value ${JSON.stringify(raw)} (use e.g. 1h, 24h, 7d, ISO-8601, or epoch ms)`);
  }
}

async function itemsSupported(client: LocalClient): Promise<boolean> {
  try {
    const f = await client.features();
    if (f.includes('io.items')) return true;
    console.error('aio items: this daemon is older: it has no io.items (upgrade it)');
    return false;
  } catch (e) {
    if (e instanceof CommandError && (e.code === 'invalid_frame' || e.code === 'unsupported')) {
      console.error('aio items: this daemon is older: it has no io.items (upgrade it)');
      return false;
    }
    throw e;
  }
}

/** Human-readable lines for `aio items` (feature `io.items`): one format with the executor's `aio items`. */
export { formatItemLines };

/**
 * `aio items [--original <li_hex|li:id|in:id> [ID ...] | --request <ask_id>] [--topic <id>] [--since <ts|dur>] [--until <ts|dur>] [--kind <k[,k2]>] [--session <key>] [--addressee <target>] [--nobody] [--personal-inbox] [--limit <n>] [--cursor <c>] [--json]` (feature `io.items`).
 * Exit codes: 0; 2 usage; 65 refused; 69 no daemon or older daemon; 77 not allowed.
 */
async function itemsCmd(a: CliArgs): Promise<number> {
  const rawLimit = str(a, 'limit');
  const limit = rawLimit !== undefined ? Number(rawLimit) : undefined;
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > ITEMS_LIMIT_MAX)) {
    throw new ConfigError(`aio items: --limit must be 1 to ${ITEMS_LIMIT_MAX}`);
  }
  const sinceRaw = str(a, 'since');
  const untilRaw = str(a, 'until');
  const since = sinceRaw !== undefined ? parseSinceTimestamp(sinceRaw, '--since') : undefined;
  const until = untilRaw !== undefined ? parseSinceTimestamp(untilRaw, '--until') : undefined;
  const rawKind = str(a, 'kind') ?? str(a, 'kinds');
  let kind: IoItemKind | undefined;
  let kinds: IoItemKind[] | undefined;
  if (rawKind !== undefined) {
    const parts = [
      ...new Set(
        rawKind
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ];
    if (parts.length === 0) throw new ConfigError(`aio items: --kind must be one of ${IO_ITEM_KINDS.join(', ')}`);
    for (const p of parts) {
      if (!(IO_ITEM_KINDS as readonly string[]).includes(p)) {
        throw new ConfigError(`aio items: unknown --kind ${JSON.stringify(p)} (valid: ${IO_ITEM_KINDS.join(', ')})`);
      }
    }
    if (parts.length === 1) kind = parts[0] as IoItemKind;
    else kinds = parts as IoItemKind[];
  }
  const sessionKey = str(a, 'session');
  if (sessionKey !== undefined && sessionKey.length === 0) throw new ConfigError('aio items: --session must be non-empty');
  const addressee = str(a, 'addressee');
  if (addressee !== undefined && addressee.length === 0) throw new ConfigError('aio items: --addressee must be non-empty');
  const cursor = str(a, 'cursor');
  if (cursor !== undefined && cursor.length === 0) throw new ConfigError('aio items: --cursor must be non-empty');
  const letterKind = str(a, 'letter-kind');
  if (letterKind !== undefined && !(LETTER_KINDS as readonly string[]).includes(letterKind)) {
    throw new ConfigError(`aio items: --letter-kind must be one of ${LETTER_KINDS.join(', ')}`);
  }
  const topic = str(a, 'topic');
  if (topic !== undefined && (topic.length > TELL_TOPIC_MAX || !TELL_TOPIC_PATTERN.test(topic))) {
    throw new ConfigError('aio items: invalid --topic');
  }
  const q: ItemsListQuery = {
    ...(topic !== undefined ? { topic } : {}),
    ...(str(a, 'request') !== undefined ? { askId: str(a, 'request') } : {}),
    ...(since !== undefined ? { since } : {}),
    ...(until !== undefined ? { until } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(kinds !== undefined ? { kinds } : {}),
    ...(sessionKey !== undefined ? { sessionKey } : {}),
    ...(addressee !== undefined ? { addressee } : {}),
    ...(a.values['personal-inbox'] === true ? { personalInbox: true } : {}),
    ...(a.values.nobody === true ? { nobody: true } : {}),
    ...(letterKind !== undefined ? { letterKind: letterKind as LetterKind } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
  };
  // The reach path (RF-23): inside a session, that session's items only; else the owner's view.
  const client = await connectReach(a);
  try {
    try {
      const r = await readCliItems(q, a.originalIds ?? [], (page) => client.itemsList(page));
      if (!r) {
        console.error('Original message unavailable');
        return 65;
      }
      if (a.values.json) {
        console.log(JSON.stringify(r, null, 2));
      } else {
        const who = await client.whoami().catch(() => undefined);
        if (who?.scope === 'session' && who.session) console.log(itemsFrameLine(who.session));
        for (const line of formatItemLines(r)) console.log(line);
      }
      return 0;
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      if (e.code === 'invalid_frame' || e.code === 'unsupported') {
        if (!(await itemsSupported(client))) return 69;
        console.error(e.message);
        return 65;
      }
      console.error(`${e.code}: ${e.message}`);
      if (e.code === 'bad_request') return 2;
      if (e.code === 'forbidden' || e.code === 'unauthorized' || e.code === 'not_allowed') return 77;
      if (e.code === 'rate_limited') return 75;
      return exitCodeFor(e);
    }
  } finally {
    client.close();
  }
}

export function formatAppointedDecisionLines(r: AppointedDecisionsListAnswer): string[] {
  if (r.decisions.length === 0) return ['(no appointed-agent decisions)'];
  return r.decisions.map((d: AppointedDecision) => {
    const decSummary =
      d.decision.kind === 'answer'
        ? `answer:${Object.values(d.decision.answers).map((v) => (Array.isArray(v) ? v.join(',') : v)).join('; ')}`
        : d.decision.kind === 'deny' && d.decision.message
          ? `deny:${d.decision.message}`
          : d.decision.kind;
    const overturn = d.overturnStatus ? ` [${d.overturnStatus}]` : '';
    const note = d.note ? `\tnote:${escapeTerminalPath(d.note)}` : '';
    return `${d.sessionKey}\t${d.requestId}\t${d.requestKind}\t${escapeTerminalPath(decSummary)}${overturn}\tby:${d.delegateAgent ? `agent:${d.delegateAgent}` : d.delegateSessionKey}\tapt:${d.appointmentId}\t${escapeTerminalPath(d.requestTitle)}${note}`;
  });
}

async function appointedSupported(client: LocalClient): Promise<boolean> {
  try {
    const f = await client.features();
    if (f.includes('requests.appointed')) return true;
    console.error('aio: this daemon is older: it has no requests.appointed (upgrade it)');
    return false;
  } catch (e) {
    if (e instanceof CommandError && (e.code === 'invalid_frame' || e.code === 'unsupported')) {
      console.error('aio: this daemon is older: it has no requests.appointed (upgrade it)');
      return false;
    }
    throw e;
  }
}

async function requestsOverturnCmd(a: CliArgs, rest: string[]): Promise<number> {
  const usage = 'usage: aio requests overturn <sessionKey> <requestId> [--allow | --deny | --answer <text> | --note <text>] [--interrupt] [--revoke-rule | --revoke-appointment] [--json]';
  const [sessionKey, requestId, ...extra] = rest;
  if (!sessionKey || !requestId || extra.length > 0) throw new ConfigError(usage);
  const allow = a.values.allow === true;
  const deny = a.values.deny === true;
  const answer = str(a, 'answer');
  const note = str(a, 'note');
  const decisionCount = [allow, deny, answer !== undefined].filter(Boolean).length;
  if (decisionCount > 1) throw new ConfigError(`${usage}: specify at most one of --allow, --deny, --answer`);
  let decision: Decision | undefined;
  if (allow) decision = { kind: 'allow_once' };
  else if (deny) decision = { kind: 'deny' };
  else if (answer !== undefined) {
    if (answer.trim().startsWith('{')) {
      try {
        const parsed = JSON.parse(answer) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new ConfigError('aio requests overturn: --answer JSON must be an object keyed by question id');
        }
        decision = { kind: 'answer', answers: parsed as Record<string, string | string[]> };
      } catch (e) {
        if (e instanceof ConfigError) throw e;
        throw new ConfigError('aio requests overturn: --answer must be plain text or a JSON object');
      }
    } else {
      decision = { kind: 'answer', answers: { '0': answer } };
    }
  }
  const args: RequestOverturnArgs = {
    sessionKey,
    requestId,
    ...(decision !== undefined ? { decision } : {}),
    ...(note !== undefined ? { note } : {}),
    ...(a.values.interrupt === true ? { interrupt: true } : {}),
    ...(a.values['revoke-appointment'] === true ? { revokeAppointment: true } : {}),
    ...(a.values['revoke-rule'] === true ? { revokeRule: true } : {}),
  };
  let client: LocalClient;
  try {
    client = await connectReach(a);
  } catch (e) {
    if (e instanceof CommandError) {
      if (e.code === 'unauthorized' || e.code === 'forbidden' || e.code === 'unproven' || e.code === 'hosted') {
        return emitCliError(a, e, 77);
      }
      return emitCliError(a, e);
    }
    throw e;
  }
  try {
    try {
      const r: RequestOverturnResult = await client.requestsOverturn(args);
      if (a.values.json) {
        console.log(JSON.stringify(r, null, 2));
      } else {
        const parts = [`${r.overturnStatus}`, `session:${r.sessionKey}`, `request:${r.requestId}`];
        if (r.interrupted) parts.push('interrupted');
        if (r.inputId) parts.push(`input:${r.inputId}`);
        if (r.appointmentRevoked) parts.push('appointment_revoked');
        console.log(parts.join('\t'));
        if (r.warning) console.error(`warning: ${r.warning}`);
        if (r.diffSessionKey) {
          console.error(`inspect changes: aio files ${r.diffSessionKey}${r.diffTurnId ? ` --turn ${r.diffTurnId}` : ''}`);
        }
      }
      return 0;
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      if (e.code === 'invalid_frame' || e.code === 'unsupported') {
        if (!(await appointedSupported(client))) return 69;
        return emitCliError(a, e, 65);
      }
      if (e.code === 'forbidden' || e.code === 'unauthorized' || e.code === 'not_allowed') return emitCliError(a, e, 77);
      if (e.code === 'not_found') return emitCliError(a, e, 65);
      return emitCliError(a, e);
    }
  } finally {
    client.close();
  }
}

async function requestsByAgentCmd(a: CliArgs): Promise<number> {
  const sessionKey = str(a, 'session');
  const sinceRaw = str(a, 'since');
  const limitRaw = str(a, 'limit');
  const limit = limitRaw !== undefined ? Number(limitRaw) : undefined;
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 500)) {
    throw new ConfigError('aio requests --by-agent: --limit must be 1 to 500');
  }
  const q: AppointedDecisionsListQuery = {
    ...(sessionKey ? { sessionKey } : {}),
    ...(sinceRaw !== undefined ? { since: parseSinceTimestamp(sinceRaw) } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
  let client: LocalClient;
  try {
    client = await connectReach(a);
  } catch (e) {
    if (e instanceof CommandError) {
      if (e.code === 'unauthorized' || e.code === 'forbidden' || e.code === 'unproven' || e.code === 'hosted') {
        return emitCliError(a, e, 77);
      }
      return emitCliError(a, e);
    }
    throw e;
  }
  try {
    try {
      const r = await client.requestsAppointedList(q);
      if (a.values.json) {
        console.log(JSON.stringify(r, null, 2));
      } else {
        for (const line of formatAppointedDecisionLines(r)) console.log(line);
      }
      return 0;
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      if (e.code === 'invalid_frame' || e.code === 'unsupported') {
        if (!(await appointedSupported(client))) return 69;
        return emitCliError(a, e, 65);
      }
      if (e.code === 'forbidden' || e.code === 'unauthorized' || e.code === 'not_allowed') return emitCliError(a, e, 77);
      return emitCliError(a, e);
    }
  } finally {
    client.close();
  }
}

async function requestsCmd(a: CliArgs): Promise<number> {
  if (a.rest[0] === 'overturn') {
    return requestsOverturnCmd(a, a.rest.slice(1));
  }
  if (a.rest.length > 0) {
    throw new ConfigError('usage: aio requests [--session <key>] [--parked | --by-agent [--since <dur>] [--limit <n>]] [--json] | aio requests overturn <sessionKey> <requestId> ...');
  }
  if (a.values['by-agent'] === true) {
    return requestsByAgentCmd(a);
  }
  const sessionKey = str(a, 'session');
  const includeParked = a.values.parked === true;
  let client: LocalClient;
  try {
    client = await connectReach(a);
  } catch (e) {
    if (e instanceof CommandError) {
      if (e.code === 'unauthorized' || e.code === 'forbidden' || e.code === 'unproven' || e.code === 'hosted') {
        return emitCliError(a, e, 77);
      }
      return emitCliError(a, e);
    }
    throw e;
  }
  try {
    try {
      const r = await client.requestsList({
        ...(sessionKey ? { sessionKey } : {}),
        ...(includeParked ? { includeParked: true } : {}),
      });
      if (a.values.json) {
        console.log(JSON.stringify(r, null, 2));
      } else {
        for (const line of formatRequestLines(r)) console.log(line);
      }
      return 0;
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      if (e.code === 'invalid_frame' || e.code === 'unsupported') {
        if (!(await requestsSupported(client, includeParked))) return 69;
        return emitCliError(a, e, 65);
      }
      if (e.code === 'forbidden' || e.code === 'unauthorized' || e.code === 'not_allowed') return emitCliError(a, e, 77);
      if (e.code === 'not_found') return emitCliError(a, e, 65);
      return emitCliError(a, e);
    }
  } finally {
    client.close();
  }
}

const VALID_IO_EVENTS = new Set<IoEventKind>(['request', 'approval', 'question', 'failed', 'finished', 'letter', 'stalled', 'notice', 'machine']);
const MACHINE_STATE_KINDS = ['maintenance', 'ready'] as const;
const VALID_REQUEST_KINDS = new Set<RequestKind>(['tool_approval', 'file_change', 'permissions', 'question', 'elicitation']);
const VALID_RISK_LEVELS = new Set<RequestRiskLevel>(['low', 'medium', 'high']);

async function rulesSupported(client: LocalClient): Promise<boolean> {
  try {
    const f = await client.features();
    if (f.includes('io.rules')) return true;
    console.error('aio: this daemon is older: it has no io.rules (upgrade it)');
    return false;
  } catch (e) {
    if (e instanceof CommandError && (e.code === 'invalid_frame' || e.code === 'unsupported' || e.code === 'forbidden')) {
      console.error('aio: this daemon is older: it has no io.rules / reach.rules (upgrade it)');
      return false;
    }
    throw e;
  }
}

function formatRuleTargetBrief(target: IoRuleTarget): string {
  switch (target.kind) {
    case 'inbox':
      return 'inbox';
    case 'upstream':
      return 'upstream';
    case 'affected':
      return 'affected';
    case 'channel':
      return target.account ? `channel:${target.channel}/${target.account}` : `channel:${target.channel}`;
    case 'agent':
      return 'role' in target ? `agent:role:${target.role}` : `agent:${target.sessionKey}`;
    case 'default_answer':
      return 'default_answer';
    case 'expire':
      return 'expire';
  }
}

function formatRuleStepBrief(step: IoRuleStep): string {
  const afterMs = parseRuleDuration(step.after ?? 0) ?? 0;
  const when = formatRuleDuration(afterMs);
  const tgt = formatRuleTargetBrief(step.target);
  const st = step.standing ? `(${step.standing})` : '';
  const to = step.timeout !== undefined ? `[timeout:${formatRuleDuration(parseRuleDuration(step.timeout) ?? 0)}]` : '';
  const br =
    step.burst !== undefined
      ? `[burst:${step.burst.maxPerWindow ?? 3}/${formatRuleDuration(parseRuleDuration(step.burst.window ?? 300_000) ?? 300_000)}]`
      : '';
  return `${when}->${tgt}${st}${to}${br}`;
}

function formatRuleLines(r: RulesListResult): string[] {
  if (r.rules.length === 0) return ['(no rules)'];
  return r.rules.map((rule: IoRule) => {
    const state = rule.revokedAt !== undefined ? 'revoked' : rule.enabled ? 'active' : 'disabled';
    const whenParts: string[] = [];
    if (rule.when?.sessions?.length) whenParts.push(`sessions=${rule.when.sessions.join(',')}`);
    if (rule.when?.agents?.length) whenParts.push(`agents=${rule.when.agents.join(',')}`);
    if (rule.when?.bindings?.length) whenParts.push(`bindings=${rule.when.bindings.join(',')}`);
    if (rule.when?.watched !== undefined) whenParts.push(`watched=${rule.when.watched}`);
    if (rule.when?.hasWaiter !== undefined) whenParts.push(`hasWaiter=${rule.when.hasWaiter}`);
    if (rule.when?.kinds?.length) whenParts.push(`kinds=${rule.when.kinds.join(',')}`);
    if (rule.when?.minRisk) whenParts.push(`minRisk=${rule.when.minRisk}`);
    if (rule.when?.maxRisk) whenParts.push(`maxRisk=${rule.when.maxRisk}`);
    if (rule.when?.minDurationMs !== undefined) whenParts.push(`minDurationMs=${rule.when.minDurationMs}`);
    const whenStr = whenParts.length > 0 ? whenParts.join(' ') : '*';
    const stepsStr = rule.steps.map(formatRuleStepBrief).join(', ');
    const originStr = rule.source === 'session' ? `\tby:${rule.createdBy}` : '';
    const labelStr = rule.label ? `\t${JSON.stringify(rule.label)}` : '';
    return `${rule.id}\t${rule.source}\t${state}\tp:${rule.priority}\ton:${rule.on.join(',')}\twhen:${whenStr}\tsteps:${stepsStr}${originStr}${labelStr}`;
  });
}

function formatRulesTestLines(r: RulesTestResult): string[] {
  const lines: string[] = [];
  if (r.matched.length === 0) {
    lines.push('matched: (none)');
  } else {
    lines.push(`matched (${r.matched.length}):`);
    for (const m of r.matched) {
      lines.push(`  - ${m.ruleId} (${m.source}, priority=${m.priority}, specificity=${m.specificity})`);
    }
  }
  lines.push(
    `plan: ownerEligible=${r.plan.ownerEligible} inbox=${r.plan.inbox} allowsHeadlessUpgrade=${r.plan.allowsHeadlessUpgrade}`,
  );
  if (r.plan.steps.length === 0) {
    lines.push('steps: (none)');
  } else {
    lines.push(`steps (${r.plan.steps.length}):`);
    for (const s of r.plan.steps) {
      const when = formatRuleDuration(s.afterMs);
      const tgt = formatRuleTargetBrief(s.target);
      const st = s.standing ? ` (${s.standing})` : '';
      const br = s.burst !== undefined ? ` [burst:${s.burst.maxPerWindow}/${formatRuleDuration(s.burst.windowMs)}]` : '';
      lines.push(`  - ${when} ${tgt}${st}${br} [${s.ruleId}#${s.stepIndex}]`);
    }
  }
  if (r.plan.skipped.length > 0) {
    lines.push(`skipped (${r.plan.skipped.length}):`);
    for (const sk of r.plan.skipped) {
      lines.push(`  - ${sk.ruleId}#${sk.stepIndex} ${formatRuleTargetBrief(sk.target)}: ${sk.code} (${sk.reason})`);
    }
  }
  if (r.plan.escalationNotice) {
    lines.push(`escalation: ${r.plan.escalationNotice.code} (${r.plan.escalationNotice.detail})`);
  }
  for (const note of r.notes ?? []) {
    lines.push(`note: ${note}`);
  }
  return lines;
}

async function runRulesCommand(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        config: { type: 'string' },
        'env-file': { type: 'string' },
        socket: { type: 'string' },
        all: { type: 'boolean' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        // `add` options
        file: { type: 'string' },
        id: { type: 'string' },
        label: { type: 'string' },
        priority: { type: 'string' },
        disabled: { type: 'boolean' },
        on: { type: 'string', multiple: true },
        session: { type: 'string', multiple: true },
        agent: { type: 'string', multiple: true },
        binding: { type: 'string', multiple: true },
        kinds: { type: 'string', multiple: true },
        'min-risk': { type: 'string' },
        'max-risk': { type: 'string' },
        'min-duration-ms': { type: 'string' },
        step: { type: 'string', multiple: true },
        inbox: { type: 'boolean' },
        channel: { type: 'string' },
        account: { type: 'string' },
        conversation: { type: 'string' },
        thread: { type: 'string' },
        delegate: { type: 'string' },
        standing: { type: 'string' },
        after: { type: 'string' },
        timeout: { type: 'string' },
        'default-after': { type: 'string' },
        'expire-after': { type: 'string' },
        for: { type: 'string' },
        'expires-at': { type: 'string' },
        // `test` options
        event: { type: 'string' },
        watched: { type: 'boolean' },
        unwatched: { type: 'boolean' },
        'has-waiter': { type: 'boolean' },
        'no-waiter': { type: 'boolean' },
        'caller-waiting': { type: 'boolean' },
        'no-caller-waiting': { type: 'boolean' },
        'req-kind': { type: 'string' },
        'letter-kind': { type: 'string' },
        machine: { type: 'string' },
        'machine-state': { type: 'string' },
        risk: { type: 'string' },
        'duration-ms': { type: 'string' },
        secret: { type: 'boolean' },
        'in-terminal': { type: 'boolean' },
        defaults: { type: 'boolean' },
        'no-defaults': { type: 'boolean' },
        'non-owner': { type: 'boolean' },
        principal: { type: 'string', multiple: true },
        chain: { type: 'string', multiple: true },
      },
    });
  } catch (e) {
    throw new ConfigError((e as Error).message);
  }
  const values = parsed.values;
  const [, sub = 'list', ...rest] = parsed.positionals;
  const blank = blankSessionArgument('rules', [], values);
  if (blank) throw new ConfigError(`rules: ${blank} must not be empty or blank (sessionKey)`);
  const usage =
    'usage:\n' +
    '  aio rules [list] [--all] [--json]\n' +
    '  aio rules add --file <json|-> [--json]\n' +
    '  aio rules add --on <events> [--id <id>] [--label <text>] [--priority <n>] [--session <k>...] [--agent <a>...] [--binding <b>...] [--watched | --unwatched] [--has-waiter | --no-waiter] [--kinds <k1,k2>] [--min-risk low|medium|high] [--max-risk low|medium|high] [--min-duration-ms <n>] (--step <json>... | --inbox | --channel <ch> [--account <a>] [--conversation <id>] [--thread <id>] | --delegate <sessionKey> [--timeout <dur>] | --default-after <dur> | --expire-after <dur>) [--after <dur>] [--standing observe|answer] [--for <dur>] [--json]\n' +
    '  aio rules remove <id> [--json]\n' +
    '  aio rules test --event <kind> [--session <k>] [--agent <a>] [--binding <b>] [--watched | --unwatched] [--has-waiter | --no-waiter] [--caller-waiting | --no-caller-waiting] [--req-kind <k>] [--letter-kind problem] [--machine <m> [--machine-state maintenance|ready]] [--risk <lvl>] [--duration-ms <n>] [--secret] [--in-terminal] [--defaults] [--json]';
  if (values.help) {
    console.log(usage);
    return 0;
  }
  const a: CliArgs = {
    cmd: 'rules',
    values: values as Record<string, string | boolean | string[] | undefined>,
    rest: [sub, ...rest],
  };

  const requireNonEmpty = (raw: string, flag: string): string => {
    const trimmed = raw.trim();
    if (!trimmed) throw new ConfigError(`aio rules: ${flag} must be non-empty`);
    return trimmed;
  };

  const splitMulti = (raw: string[] | undefined, flag: string): string[] => {
    if (!Array.isArray(raw) || raw.length === 0) return [];
    const out: string[] = [];
    for (const entry of raw) {
      const parts = entry.split(',').map((s) => s.trim());
      if (parts.some((p) => !p)) {
        throw new ConfigError(`aio rules: ${flag} entries must be non-empty`);
      }
      for (const p of parts) {
        if (!out.includes(p)) out.push(p);
      }
    }
    return out;
  };

  const nonEmptyList = (raw: string[] | undefined, flag: string): string[] => {
    if (!Array.isArray(raw) || raw.length === 0) return [];
    const out: string[] = [];
    for (const entry of raw) {
      const trimmed = requireNonEmpty(entry, flag);
      if (!out.includes(trimmed)) out.push(trimmed);
    }
    return out;
  };

  const singleFlag = (raw: string[] | undefined, flag: string): string | undefined => {
    if (!Array.isArray(raw) || raw.length === 0) return undefined;
    if (raw.length > 1) {
      throw new ConfigError(`aio rules test: ${flag} accepts at most one value`);
    }
    return requireNonEmpty(raw[0]!, flag);
  };

  const parseStrictInt = (raw: string, flag: string, opts?: { min?: number }): number => {
    const trimmed = raw.trim();
    const expected = opts?.min === 0 ? 'a non-negative integer' : 'an integer';
    if (!trimmed || !/^-?\d+$/.test(trimmed)) {
      throw new ConfigError(`aio rules: ${flag} must be ${expected}`);
    }
    const n = Number(trimmed);
    if (!Number.isSafeInteger(n) || (opts?.min !== undefined && n < opts.min)) {
      throw new ConfigError(`aio rules: ${flag} must be ${expected}`);
    }
    return n;
  };

  const parseStrictNumber = (raw: string, flag: string): number => {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new ConfigError(`aio rules: ${flag} must be an epoch ms number`);
    }
    const n = Number(trimmed);
    if (!Number.isFinite(n)) {
      throw new ConfigError(`aio rules: ${flag} must be an epoch ms number`);
    }
    return n;
  };

  const parseStrictDuration = (raw: string, flag: string): number => {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new ConfigError(`aio rules: invalid duration for ${flag}: ${JSON.stringify(raw)} (use ms integer or e.g. 0s, 30s, 10m, 2h, 24h)`);
    }
    const asNum = /^\d+$/.test(trimmed) ? Number(trimmed) : trimmed;
    const ms = parseRuleDuration(asNum);
    if (ms === undefined) {
      throw new ConfigError(`aio rules: invalid duration for ${flag}: ${JSON.stringify(raw)} (use ms integer or e.g. 0s, 30s, 10m, 2h, 24h)`);
    }
    return ms;
  };

  // Validate subcommand and flags locally before connecting to the daemon so offline usage errors
  // report ConfigError instead of DaemonUnavailable.
  type ParsedRulesAction =
    | { kind: 'list'; includeAll: boolean }
    | { kind: 'add'; draft: IoRuleDraft }
    | { kind: 'remove'; ruleId: string }
    | { kind: 'test'; sample: IoRuleTestSample };

  let action: ParsedRulesAction;
  switch (sub) {
    case 'list':
    case 'ls': {
      if (rest.length > 0) throw new ConfigError('usage: aio rules [list] [--all] [--json]');
      action = { kind: 'list', includeAll: values.all === true };
      break;
    }
    case 'add': {
      if (rest.length > 0) throw new ConfigError(usage);
      let draft: IoRuleDraft;
      if (typeof values.file === 'string') {
        const filePath = requireNonEmpty(values.file, '--file');
        let rawText: string;
        try {
          rawText = filePath === '-' ? readFileSync(0, 'utf8') : readFileSync(filePath, 'utf8');
        } catch (e) {
          throw new ConfigError(`aio rules add --file: failed to read ${JSON.stringify(filePath)}: ${(e as Error).message}`);
        }
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawText);
        } catch (e) {
          throw new ConfigError(`aio rules add --file: invalid JSON: ${(e as Error).message}`);
        }
        if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
          throw new ConfigError('aio rules add --file: JSON root must be a rule draft object');
        }
        draft = parsedJson as IoRuleDraft;
      } else {
        const onRaw = splitMulti(values.on, '--on');
        if (onRaw.length === 0) {
          throw new ConfigError('aio rules add: specify --file <json> or --on <events>');
        }
        const on: IoEventKind[] = [];
        for (const ev of onRaw) {
          if (!VALID_IO_EVENTS.has(ev as IoEventKind)) {
            throw new ConfigError(`aio rules add: invalid event ${JSON.stringify(ev)} in --on`);
          }
          if (!on.includes(ev as IoEventKind)) on.push(ev as IoEventKind);
        }

        const when: IoRuleCondition = {};
        const sessions = splitMulti(values.session, '--session');
        if (sessions.length > 0) when.sessions = sessions;
        const agents = splitMulti(values.agent, '--agent');
        if (agents.length > 0) when.agents = agents;
        const bindings = nonEmptyList(values.binding, '--binding');
        if (bindings.length > 0) when.bindings = bindings;
        if (values.watched === true && values.unwatched === true) {
          throw new ConfigError('aio rules add: specify either --watched or --unwatched, not both');
        }
        if (values.watched === true) when.watched = true;
        else if (values.unwatched === true) when.watched = false;
        if (values['has-waiter'] === true && values['no-waiter'] === true) {
          throw new ConfigError('aio rules add: specify either --has-waiter or --no-waiter, not both');
        }
        if (values['has-waiter'] === true) when.hasWaiter = true;
        else if (values['no-waiter'] === true) when.hasWaiter = false;
        const kindsRaw = splitMulti(values.kinds, '--kinds');
        if (kindsRaw.length > 0) {
          const kinds: IoRuleKind[] = [];
          for (const k of kindsRaw) {
            if (!VALID_REQUEST_KINDS.has(k as RequestKind) && !(LETTER_KINDS as readonly string[]).includes(k) && !(MACHINE_STATE_KINDS as readonly string[]).includes(k)) {
              throw new ConfigError(`aio rules add: invalid kind ${JSON.stringify(k)} in --kinds (a request kind, a letter kind: ${LETTER_KINDS.join(', ')}, or a machine state: ${MACHINE_STATE_KINDS.join(', ')})`);
            }
            if (!kinds.includes(k as IoRuleKind)) kinds.push(k as IoRuleKind);
          }
          when.kinds = kinds;
        }
        if (typeof values['min-risk'] === 'string') {
          const r = values['min-risk'].trim();
          if (!VALID_RISK_LEVELS.has(r as RequestRiskLevel)) {
            throw new ConfigError('aio rules add: --min-risk must be "low", "medium", or "high"');
          }
          when.minRisk = r as RequestRiskLevel;
        }
        if (typeof values['max-risk'] === 'string') {
          const r = values['max-risk'].trim();
          if (!VALID_RISK_LEVELS.has(r as RequestRiskLevel)) {
            throw new ConfigError('aio rules add: --max-risk must be "low", "medium", or "high"');
          }
          when.maxRisk = r as RequestRiskLevel;
        }
        if (typeof values['min-duration-ms'] === 'string') {
          when.minDurationMs = parseStrictInt(values['min-duration-ms'], '--min-duration-ms', { min: 0 });
        }

        const standingRaw = typeof values.standing === 'string' ? values.standing.trim() : undefined;
        if (standingRaw !== undefined && standingRaw !== 'observe' && standingRaw !== 'answer') {
          throw new ConfigError('aio rules add: --standing must be "observe" or "answer"');
        }
        const standing = standingRaw as IoRuleStanding | undefined;
        const afterMs = typeof values.after === 'string' ? parseStrictDuration(values.after, '--after') : undefined;

        const steps: IoRuleStep[] = [];
        for (const rawStep of Array.isArray(values.step) ? values.step : []) {
          let parsedStep: unknown;
          try {
            parsedStep = JSON.parse(rawStep);
          } catch (e) {
            throw new ConfigError(`aio rules add: invalid --step JSON: ${(e as Error).message}`);
          }
          if (!parsedStep || typeof parsedStep !== 'object' || Array.isArray(parsedStep)) {
            throw new ConfigError('aio rules add: --step must be a JSON object');
          }
          steps.push(parsedStep as IoRuleStep);
        }
        if (values.inbox === true) {
          steps.push({
            ...(afterMs !== undefined ? { after: afterMs } : {}),
            target: { kind: 'inbox' },
            ...(standing !== undefined ? { standing } : {}),
          });
        }
        if (typeof values.channel === 'string') {
          const channel = requireNonEmpty(values.channel, '--channel');
          const account = typeof values.account === 'string' ? requireNonEmpty(values.account, '--account') : undefined;
          const conversationId =
            typeof values.conversation === 'string' ? requireNonEmpty(values.conversation, '--conversation') : undefined;
          const threadId = typeof values.thread === 'string' ? requireNonEmpty(values.thread, '--thread') : undefined;
          steps.push({
            ...(afterMs !== undefined ? { after: afterMs } : {}),
            target: {
              kind: 'channel',
              channel,
              ...(account !== undefined ? { account } : {}),
              ...(conversationId !== undefined ? { conversationId } : {}),
              ...(threadId !== undefined ? { threadId } : {}),
            },
            ...(standing !== undefined ? { standing } : {}),
          });
        }
        if (typeof values.delegate === 'string') {
          const delegate = requireNonEmpty(values.delegate, '--delegate');
          const timeoutMs = typeof values.timeout === 'string' ? parseStrictDuration(values.timeout, '--timeout') : undefined;
          steps.push({
            ...(afterMs !== undefined ? { after: afterMs } : {}),
            target: { kind: 'agent', sessionKey: delegate },
            standing: standing ?? 'answer',
            ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}),
          });
        }
        if (typeof values['default-after'] === 'string') {
          steps.push({
            after: parseStrictDuration(values['default-after'], '--default-after'),
            target: { kind: 'default_answer' },
          });
        }
        if (typeof values['expire-after'] === 'string') {
          steps.push({
            after: parseStrictDuration(values['expire-after'], '--expire-after'),
            target: { kind: 'expire' },
          });
        }
        if (steps.length === 0) {
          throw new ConfigError('aio rules add: specify at least one step (--step, --inbox, --channel, --delegate, --default-after, or --expire-after)');
        }

        const id = typeof values.id === 'string' ? requireNonEmpty(values.id, '--id') : undefined;
        const label = typeof values.label === 'string' ? requireNonEmpty(values.label, '--label') : undefined;
        const priority = typeof values.priority === 'string' ? parseStrictInt(values.priority, '--priority') : undefined;
        const ttlMs = typeof values.for === 'string' ? parseStrictDuration(values.for, '--for') : undefined;
        const expiresAt = typeof values['expires-at'] === 'string' ? parseStrictNumber(values['expires-at'], '--expires-at') : undefined;

        draft = {
          ...(id !== undefined ? { id } : {}),
          ...(label !== undefined ? { label } : {}),
          ...(values.disabled === true ? { enabled: false } : {}),
          ...(priority !== undefined ? { priority } : {}),
          on,
          ...(Object.keys(when).length > 0 ? { when } : {}),
          steps,
          ...(ttlMs !== undefined ? { ttlMs } : {}),
          ...(expiresAt !== undefined ? { expiresAt } : {}),
        };
      }
      action = { kind: 'add', draft };
      break;
    }
    case 'remove':
    case 'rm': {
      if (rest.length !== 1 || !rest[0]?.trim()) throw new ConfigError('usage: aio rules remove <id> [--json]');
      action = { kind: 'remove', ruleId: rest[0]! };
      break;
    }
    case 'test': {
      if (rest.length > 0) throw new ConfigError(usage);
      const evRaw = typeof values.event === 'string' ? values.event.trim() : '';
      if (!evRaw || !VALID_IO_EVENTS.has(evRaw as IoEventKind)) {
        throw new ConfigError('aio rules test: --event <request|approval|question|failed|finished|letter|stalled|notice> is required');
      }
      const sessionKey = singleFlag(values.session, '--session');
      const agent = singleFlag(values.agent, '--agent');
      const bindingId = singleFlag(values.binding, '--binding');
      const principals = splitMulti(values.principal, '--principal');
      const chain = splitMulti(values.chain, '--chain');
      let requestKind: RequestKind | undefined;
      if (typeof values['req-kind'] === 'string') {
        const rk = values['req-kind'].trim();
        if (!VALID_REQUEST_KINDS.has(rk as RequestKind)) {
          throw new ConfigError(`aio rules test: invalid --req-kind ${JSON.stringify(rk)}`);
        }
        requestKind = rk as RequestKind;
      }
      let letterKind: LetterKind | undefined;
      if (typeof values['letter-kind'] === 'string') {
        const lk = values['letter-kind'].trim();
        if (!(LETTER_KINDS as readonly string[]).includes(lk)) {
          throw new ConfigError(`aio rules test: invalid --letter-kind ${JSON.stringify(lk)} (${LETTER_KINDS.join(', ')})`);
        }
        letterKind = lk as LetterKind;
      }
      const machineName = typeof values.machine === 'string' && values.machine.trim() ? values.machine.trim() : undefined;
      let machineState: (typeof MACHINE_STATE_KINDS)[number] | undefined;
      if (typeof values['machine-state'] === 'string') {
        const ms = values['machine-state'].trim();
        if (!(MACHINE_STATE_KINDS as readonly string[]).includes(ms)) {
          throw new ConfigError(`aio rules test: invalid --machine-state ${JSON.stringify(ms)} (${MACHINE_STATE_KINDS.join(', ')})`);
        }
        machineState = ms as (typeof MACHINE_STATE_KINDS)[number];
      }
      let riskLevel: RequestRiskLevel | undefined;
      if (typeof values.risk === 'string') {
        const rl = values.risk.trim();
        if (!VALID_RISK_LEVELS.has(rl as RequestRiskLevel)) {
          throw new ConfigError('aio rules test: --risk must be "low", "medium", or "high"');
        }
        riskLevel = rl as RequestRiskLevel;
      }
      const durationMs =
        typeof values['duration-ms'] === 'string'
          ? parseStrictInt(values['duration-ms'], '--duration-ms', { min: 0 })
          : undefined;
      if (values.defaults === true && values['no-defaults'] === true) {
        throw new ConfigError('aio rules test: specify either --defaults or --no-defaults, not both');
      }
      if (values.watched === true && values.unwatched === true) {
        throw new ConfigError('aio rules test: specify either --watched or --unwatched, not both');
      }
      if (values['has-waiter'] === true && values['no-waiter'] === true) {
        throw new ConfigError('aio rules test: specify either --has-waiter or --no-waiter, not both');
      }
      if (values['caller-waiting'] === true && values['no-caller-waiting'] === true) {
        throw new ConfigError('aio rules test: specify either --caller-waiting or --no-caller-waiting, not both');
      }
      action = {
        kind: 'test',
        sample: {
          event: evRaw as IoEventKind,
          ...(sessionKey !== undefined ? { sessionKey } : {}),
          ...(agent !== undefined ? { agent } : {}),
          ...(bindingId !== undefined ? { bindingId } : {}),
          ...(values.watched === true ? { watched: true } : {}),
          ...(values.unwatched === true ? { watched: false } : {}),
          ...(values['has-waiter'] === true ? { hasWaiter: true } : {}),
          ...(values['no-waiter'] === true ? { hasWaiter: false } : {}),
          ...(values['caller-waiting'] === true ? { callerWaiting: true } : {}),
          ...(values['no-caller-waiting'] === true ? { callerWaiting: false } : {}),
          ...(requestKind !== undefined ? { requestKind } : {}),
          ...(letterKind !== undefined ? { letterKind } : {}),
          ...(machineName !== undefined ? { machine: machineName } : {}),
          ...(machineState !== undefined ? { machineState } : evRaw === 'machine' ? { machineState: 'maintenance' as const } : {}),
          ...(riskLevel !== undefined ? { riskLevel } : {}),
          ...(values.secret === true ? { hasSecretQuestion: true } : {}),
          ...(values['in-terminal'] === true ? { answeredInTerminal: true } : {}),
          ...(values.defaults === true ? { hasDeclaredDefaults: true } : {}),
          ...(values['no-defaults'] === true ? { hasDeclaredDefaults: false } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(chain.length > 0 ? { delegationChain: chain } : {}),
          ...(values['non-owner'] === true ? { isOwner: false } : {}),
          ...(principals.length > 0 ? { principals } : {}),
        },
      };
      break;
    }
    default:
      throw new ConfigError(`unknown rules subcommand ${JSON.stringify(sub)} (list, add, remove, test)`);
  }

  let client: LocalClient;
  try {
    client = await connectReach(a);
  } catch (e) {
    if (e instanceof CommandError) {
      if (e.code === 'unauthorized' || e.code === 'forbidden' || e.code === 'unproven' || e.code === 'hosted') {
        return emitCliError(a, e, 77);
      }
      return emitCliError(a, e);
    }
    throw e;
  }
  try {
    try {
      switch (action.kind) {
        case 'list': {
          const r = await client.rulesList({ ...(action.includeAll ? { includeAll: true } : {}) });
          if (values.json) console.log(JSON.stringify(r, null, 2));
          else for (const line of formatRuleLines(r)) console.log(line);
          return 0;
        }
        case 'add': {
          const res = await client.rulesAdd(action.draft);
          if (values.json) console.log(JSON.stringify(res, null, 2));
          else console.log(`${res.rule.id}\t${res.rule.source}\ton:${res.rule.on.join(',')}\tsteps:${res.rule.steps.map(formatRuleStepBrief).join(', ')}`);
          return 0;
        }
        case 'remove': {
          const r = await client.rulesRemove(action.ruleId);
          if (values.json) console.log(JSON.stringify(r, null, 2));
          else console.log(r.removed ? `removed ${action.ruleId}` : `no active rule ${action.ruleId}`);
          return r.removed ? 0 : 1;
        }
        case 'test': {
          const r = await client.rulesTest(action.sample);
          if (values.json) console.log(JSON.stringify(r, null, 2));
          else for (const line of formatRulesTestLines(r)) console.log(line);
          return 0;
        }
      }
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      if (e.code === 'invalid_frame' || e.code === 'unsupported') {
        if (!(await rulesSupported(client))) return 69;
        return emitCliError(a, e, 65);
      }
      if (e.code === 'forbidden' || e.code === 'unauthorized' || e.code === 'not_allowed') return emitCliError(a, e, 77);
      if (e.code === 'limit') return emitCliError(a, e, 75);
      if (e.code === 'bad_request' || e.code === 'conflict' || e.code === 'high_risk_human_only') return emitCliError(a, e, 65);
      return emitCliError(a, e);
    }
  } finally {
    client.close();
  }
}

async function rulesCmd(a: CliArgs): Promise<number> {
  // Fallback when invoked through COMMANDS directly; `main` routes `rules` to `runRulesCommand`.
  const argv = ['rules', ...a.rest];
  return runRulesCommand(argv);
}

/**
 * `aio files <session key> [--turn <turnId>] [--json]` (feature `session.files`, SI-4; `--turn` SI-9).
 * Exit codes: 0; 2 usage; 65 refused (`not_found`, `invalid_frame`); 69 no daemon or older daemon; 77 not allowed.
 */
/**
 * `aio item <session key> <item id> [--part result|input|text] [--json]`: the whole of an item's text, every page
 * (`session.item.full`); `--steps [--offset n] [--limit n]`: the items a subagent item's run produced
 * (`session.item.children`).
 */
async function itemCmd(a: CliArgs): Promise<number> {
  const [sessionKey, itemId, ...extra] = a.rest;
  if (sessionKey === undefined || !itemId || extra.length > 0) throw new ConfigError('usage: aio item <session key> <item id> [--part result|input|text] [--steps [--offset n] [--limit n]] [--json]');
  const part = str(a, 'part');
  if (part !== undefined && part !== 'result' && part !== 'input' && part !== 'text') throw new ConfigError('--part must be result, input or text');
  const client = await LocalClient.connect(await socketOf(a));
  try {
    try {
      if (a.values.steps === true) {
        const offsetRaw = str(a, 'offset');
        if (offsetRaw !== undefined && !/^\d+$/.test(offsetRaw)) throw new ConfigError('--offset must be a whole number');
        const limit = posIntOpt(a, 'limit');
        const r = await client.sessionItemChildren({ sessionKey, itemId, ...(offsetRaw !== undefined ? { offset: Number(offsetRaw) } : {}), ...(limit !== undefined ? { limit } : {}) });
        if (a.values.json) console.log(JSON.stringify(r, null, 2));
        else if (!r.available) {
          console.error(`aio item: no steps of ${itemId} here (${r.reason ?? 'not_found'})`);
          return 65;
        } else {
          if (r.offset > 0) console.log(`(${r.offset} earlier steps: --offset 0)`);
          for (const it of r.items) console.log(`${it.status.padEnd(9)} ${it.itemId}  ${it.title}`);
          if (r.words) console.log(`\n${r.words}`);
          if (r.running) console.log('\n(still running)');
        }
        return r.available ? 0 : 65;
      }
      let offset = 0;
      let text = '';
      for (;;) {
        const r = await client.sessionItemFull({ sessionKey, itemId, ...(part ? { part: part as 'result' | 'input' | 'text' } : {}), offset });
        if (!r.available) {
          if (a.values.json) console.log(JSON.stringify(r, null, 2));
          else console.error(`aio item: the whole of ${itemId} is not available here (${r.reason ?? 'not_found'})`);
          return 65;
        }
        text += r.text;
        if (r.next === undefined) {
          if (a.values.json) console.log(JSON.stringify({ ...r, text, offset: 0 }, null, 2));
          else process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
          return 0;
        }
        offset = r.next;
      }
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      console.error(e.message);
      if (e.code === 'invalid_frame' || e.code === 'unsupported') return 69;
      if (e.code === 'forbidden' || e.code === 'unauthorized' || e.code === 'not_allowed') return 77;
      if (e.code === 'not_found') return 65;
      return 1;
    }
  } finally {
    client.close();
  }
}

async function filesCmd(a: CliArgs): Promise<number> {
  if (a.rest.length !== 1) throw new ConfigError('usage: aio files <session key> [--turn <turnId>] [--json]');
  const sessionKey = a.rest[0]!;
  const turnId = str(a, 'turn');
  const client = await LocalClient.connect(await socketOf(a));
  try {
    try {
      const r = await client.sessionFiles(sessionKey, turnId ? { turnId } : undefined);
      if (a.values.json) {
        console.log(JSON.stringify(r, null, 2));
      } else {
        for (const line of formatFilesLines(r)) console.log(line);
      }
      return 0;
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      if (e.code === 'invalid_frame' || e.code === 'unsupported') {
        if (turnId ? !(await itemDiffSupported(client)) : !(await filesSupported(client))) return 69;
        console.error(e.message);
        return 65;
      }
      console.error(e.message);
      if (e.code === 'forbidden' || e.code === 'unauthorized' || e.code === 'not_allowed') return 77;
      if (e.code === 'not_found') return 65;
      return 1;
    }
  } finally {
    client.close();
  }
}

/**
 * `aio diff <session key> --item <itemId> [--path <p>] [--cursor <c>] [--max-lines <n>] [--max-bytes <n>] [--json]`
 * `aio diff <session key> <path> [--turn <turnId>] [--cursor <c>] [--max-lines <n>] [--max-bytes <n>] [--json]`
 * Exit codes: 0; 2 usage; 65 refused (`not_found`, `outside_scope`, `invalid_frame`); 69 older/no daemon; 75 away; 77 forbidden.
 */
async function diffCmd(a: CliArgs): Promise<number> {
  const sessionKey = a.rest[0];
  const itemId = str(a, 'item');
  const gitPath = str(a, 'git');
  const gitStatus = a.values['git-status'] === true;
  const posPath = a.rest[1]?.trim();
  const optPath = str(a, 'path');
  const turnId = str(a, 'turn');
  const rawScope = str(a, 'scope');
  const cursor = str(a, 'cursor');
  const maxLines = posIntOpt(a, 'max-lines');
  const maxBytes = posIntOpt(a, 'max-bytes');
  if (sessionKey === undefined) {
    throw new ConfigError('usage: aio diff <session key> (--item <itemId> [--path <p>] | <path> [--turn <turnId>] | --git <path> | --git-status) [--cursor <c>] [--max-lines <n>] [--max-bytes <n>] [--json]');
  }
  if (a.rest.length > 2) {
    throw new ConfigError('aio diff: unexpected extra arguments');
  }
  if (gitStatus) {
    if (gitPath || itemId || posPath || optPath || turnId || rawScope) {
      throw new ConfigError('aio diff: --git-status cannot be combined with --git, --item, <path>, --path, --turn, or --scope');
    }
    return runGitStatus(a, sessionKey);
  }
  if (gitPath) {
    if (itemId || posPath || optPath || turnId) {
      throw new ConfigError('aio diff: --git cannot be combined with --item, <path>, --path, or --turn');
    }
    return runGitDiff(a, sessionKey, gitPath);
  }
  if (rawScope) {
    throw new ConfigError('aio diff: --scope is only valid with --git <path>');
  }
  if (!itemId && !posPath) {
    throw new ConfigError('aio diff: specify --item <itemId>, a <path>, --git <path>, or --git-status');
  }
  if (itemId && posPath) {
    throw new ConfigError('aio diff: use --path <p> to filter --item <itemId>, not a second positional');
  }
  if (itemId && turnId) {
    throw new ConfigError('aio diff: --turn cannot be combined with --item');
  }
  if (posPath && optPath) {
    throw new ConfigError('aio diff: pass a file path positionally, not with --path');
  }
  const client = await LocalClient.connect(await socketOf(a));
  try {
    try {
      if (itemId) {
        const r = await client.sessionItemDiff({
          sessionKey,
          itemId,
          ...(optPath ? { path: optPath } : {}),
          ...(cursor ? { cursor } : {}),
          ...(maxLines !== undefined ? { maxLines } : {}),
          ...(maxBytes !== undefined ? { maxBytes } : {}),
        });
        if (a.values.json) console.log(JSON.stringify(r, null, 2));
        else for (const line of formatItemDiffLines(r)) console.log(line);
        return 0;
      }
      const r = await client.sessionDiffFile({
        sessionKey,
        path: posPath!,
        ...(turnId ? { turnId } : {}),
        ...(cursor ? { cursor } : {}),
        ...(maxLines !== undefined ? { maxLines } : {}),
        ...(maxBytes !== undefined ? { maxBytes } : {}),
      });
      if (a.values.json) console.log(JSON.stringify(r, null, 2));
      else for (const line of formatDiffFileLines(r)) console.log(line);
      return 0;
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      if (e.code === 'invalid_frame' || e.code === 'unsupported') {
        if (!(await itemDiffSupported(client))) return 69;
        console.error(e.message);
        return 65;
      }
      console.error(e.message);
      if (e.code === 'forbidden' || e.code === 'unauthorized' || e.code === 'not_allowed') return 77;
      if (e.code === 'away' || e.code === 'machine_away' || e.code === 'unreachable') return 75;
      if (e.code === 'not_found' || e.code === 'outside_scope' || e.code === 'invalid_path') return 65;
      return 1;
    }
  } finally {
    client.close();
  }
}

async function featureSupported(client: LocalClient, feature: string, cmdName: string): Promise<boolean> {
  const features = await client.features().catch(() => [] as string[]);
  if (features.includes(feature)) return true;
  console.error(`aio ${cmdName}: this daemon is older: it has no ${feature} (upgrade it)`);
  return false;
}

function workspaceErrorCode(e: CommandError): number {
  if (e.code === 'forbidden' || e.code === 'unauthorized' || e.code === 'not_allowed') return 77;
  if (e.code === 'away' || e.code === 'machine_away' || e.code === 'unreachable') return 75;
  if (['not_found', 'outside_scope', 'invalid_path', 'not_a_file', 'not_a_directory', 'machine_unknown'].includes(e.code)) return 65;
  return 1;
}

export function formatGitStatusLines(r: SessionGitStatusAnswer): string[] {
  if (!r.isGit) return [`(not a git checkout: ${r.reason})`];
  const hdr: string[] = [];
  if (r.branch) hdr.push(`branch=${escapeTerminalPath(r.branch)}`);
  if (r.head) hdr.push(`head=${escapeTerminalPath(r.head.slice(0, 12))}`);
  if (r.ahead || r.behind) hdr.push(`+${r.ahead ?? 0}/-${r.behind ?? 0}`);
  const lines = hdr.length ? [hdr.join(' ')] : [];
  if (r.entries.length === 0) {
    lines.push('(working tree clean)');
    return lines;
  }
  for (const e of r.entries) {
    const xy = escapeTerminalPath(`${e.index}${e.worktree}`);
    const label = e.fromPath ? `${escapeTerminalPath(e.fromPath)} -> ${escapeTerminalPath(e.path)}` : escapeTerminalPath(e.path);
    const flags = [e.changed ? 'session' : undefined, e.secret ? 'secret' : undefined].filter(Boolean);
    lines.push(`${xy} ${e.status.padEnd(10)} ${label}${flags.length ? ` [${flags.join(', ')}]` : ''}`);
  }
  if (r.truncated) lines.push(`(truncated ${r.entries.length}/${r.total}${r.nextCursor ? `; next cursor: ${escapeTerminalPath(r.nextCursor)}` : ''})`);
  return lines;
}

export function formatGitDiffLines(r: SessionGitDiffAnswer): string[] {
  if (!r.isGit) return [`(not a git checkout: ${r.reason})`];
  const label = r.fromPath ? `${escapeTerminalPath(r.fromPath)} -> ${escapeTerminalPath(r.path)}` : escapeTerminalPath(r.path);
  const tags: string[] = [r.scope, r.status];
  if (r.added !== undefined || r.removed !== undefined) tags.push(`+${r.added ?? 0} -${r.removed ?? 0}`);
  if (r.binary) tags.push(`binary${r.size !== undefined ? ` (${r.size} bytes)` : ''}`);
  if (r.oversized) tags.push(`oversized (${r.size ?? 0} bytes)`);
  if (r.redacted === 'secret') tags.push('secret redacted');
  else if (r.secret) tags.push('secret');
  const lines = [`=== ${label} [${tags.join(', ')}] ===`];
  for (const h of r.hunks) {
    lines.push(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@${h.header ? ` ${escapeTerminalPath(h.header)}` : ''}`);
    for (const l of h.lines) {
      const prefix = l.kind === 'add' ? '+' : l.kind === 'remove' ? '-' : ' ';
      lines.push(`${prefix}${escapeTerminalPath(l.text)}`);
    }
  }
  if (r.truncated) lines.push(`(truncated${r.nextCursor ? `; next cursor: ${escapeTerminalPath(r.nextCursor)}` : ''})`);
  return lines;
}

export function formatFsEntriesLines(entries: SessionFsListAnswer['entries'], truncated: boolean, nextCursor?: string): string[] {
  if (entries.length === 0) return ['(empty)'];
  const lines = entries.map((e) => {
    const kind = e.kind === 'dir' ? 'd' : e.kind === 'symlink' ? 'l' : e.kind === 'file' ? '-' : '?';
    const size = e.size !== undefined ? String(e.size).padStart(8) : ''.padStart(8);
    const flags = [
      e.changed ? 'changed' : undefined,
      e.ignored ? 'ignored' : undefined,
      e.secret ? 'secret' : undefined,
      e.symlinkTargetOutside ? 'outside-link' : undefined,
    ].filter(Boolean);
    return `${kind} ${size}  ${escapeTerminalPath(e.path)}${flags.length ? `  [${flags.join(', ')}]` : ''}`;
  });
  if (truncated) lines.push(`(truncated${nextCursor ? `; next cursor: ${escapeTerminalPath(nextCursor)}` : ''})`);
  return lines;
}

export function formatFsReadLines(r: SessionFsReadAnswer): string[] {
  if (r.kind === 'binary') return [`(${escapeTerminalPath(r.path)}: binary, ${r.size} bytes)`];
  if (r.kind === 'oversized') return [`(${escapeTerminalPath(r.path)}: oversized, ${r.size} bytes > ${r.maxBytes} max)`];
  if (r.kind === 'secret') return [`(${escapeTerminalPath(r.path)}: secret file blocked, ${r.size} bytes)`];
  if (r.kind === 'bytes') return [`(${escapeTerminalPath(r.path)}: ${r.mime}, ${r.size} bytes, chunk at ${r.offset}${r.eof ? ', end of file' : ''})`];
  const lines = r.content === '' ? [] : r.content.split('\n').map((l, i) => `${String(r.startLine + i).padStart(5)} | ${escapeTerminalPath(l)}`);
  if (r.truncated) lines.push(`(truncated; next --start-line ${r.nextStartLine})`);
  return lines.length ? lines : ['(empty file)'];
}

async function runGitStatus(a: CliArgs, sessionKey: string): Promise<number> {
  const limit = posIntOpt(a, 'limit');
  const cursor = str(a, 'cursor');
  const client = await LocalClient.connect(await socketOf(a));
  try {
    try {
      const r = await client.sessionGitStatus({
        sessionKey,
        ...(limit !== undefined ? { limit } : {}),
        ...(cursor ? { cursor } : {}),
      });
      if (a.values.json) console.log(JSON.stringify(r, null, 2));
      else for (const line of formatGitStatusLines(r)) console.log(line);
      return 0;
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      if (e.code === 'invalid_frame' || e.code === 'unsupported') {
        if (!(await featureSupported(client, 'session.git', 'git'))) return 69;
        console.error(e.message);
        return 65;
      }
      console.error(e.message);
      return workspaceErrorCode(e);
    }
  } finally {
    client.close();
  }
}

async function runGitDiff(a: CliArgs, sessionKey: string, path: string): Promise<number> {
  const rawScope = str(a, 'scope');
  if (rawScope !== undefined && rawScope !== 'head' && rawScope !== 'staged' && rawScope !== 'unstaged') {
    throw new ConfigError('--scope for git diff must be head, staged, or unstaged');
  }
  const scope = rawScope as GitDiffScope | undefined;
  const cursor = str(a, 'cursor');
  const maxLines = posIntOpt(a, 'max-lines');
  const maxBytes = posIntOpt(a, 'max-bytes');
  const client = await LocalClient.connect(await socketOf(a));
  try {
    try {
      const r = await client.sessionGitDiff({
        sessionKey,
        path,
        ...(scope ? { scope } : {}),
        ...(cursor ? { cursor } : {}),
        ...(maxLines !== undefined ? { maxLines } : {}),
        ...(maxBytes !== undefined ? { maxBytes } : {}),
      });
      if (a.values.json) console.log(JSON.stringify(r, null, 2));
      else for (const line of formatGitDiffLines(r)) console.log(line);
      return 0;
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      if (e.code === 'invalid_frame' || e.code === 'unsupported') {
        if (!(await featureSupported(client, 'session.git', 'git'))) return 69;
        console.error(e.message);
        return 65;
      }
      console.error(e.message);
      return workspaceErrorCode(e);
    }
  } finally {
    client.close();
  }
}

/**
 * `aio git status <sessionKey> [--limit <n>] [--cursor <c>] [--json]`
 * `aio git diff <sessionKey> <path> [--scope head|staged|unstaged] [--cursor <c>] [--max-lines <n>] [--max-bytes <n>] [--json]`
 */
async function gitCmd(a: CliArgs): Promise<number> {
  const [sub, sessionKey, path, ...extra] = a.rest;
  if (sub === 'status') {
    if (sessionKey === undefined || path !== undefined) throw new ConfigError('usage: aio git status <session key> [--limit <n>] [--cursor <c>] [--json]');
    return runGitStatus(a, sessionKey);
  }
  if (sub === 'diff') {
    if (sessionKey === undefined || !path || extra.length > 0) throw new ConfigError('usage: aio git diff <session key> <path> [--scope head|staged|unstaged] [--cursor <c>] [--max-lines <n>] [--max-bytes <n>] [--json]');
    return runGitDiff(a, sessionKey, path);
  }
  throw new ConfigError('usage: aio git (status <session key> | diff <session key> <path>) […] [--json]');
}

/**
 * `aio fs ls <sessionKey> [<path>] [--no-ignored] [--limit <n>] [--cursor <c>] [--json]`
 * `aio fs read <sessionKey> <path> [--start-line <n>] [--max-lines <n>] [--max-bytes <n>] [--json]`
 * `aio fs find <sessionKey> [--query <q>] [--glob <g>] [--path <p>] [--max-depth <n>] [--ignored] [--limit <n>] [--cursor <c>] [--json]`
 */
async function fsCmd(a: CliArgs): Promise<number> {
  const [sub, sessionKey, arg3, ...extra] = a.rest;
  if (!sub || sessionKey === undefined) {
    throw new ConfigError('usage: aio fs (ls <key> [<path>] | read <key> <path> | find <key>) […] [--json]');
  }
  if (a.values.ignored === true && a.values['no-ignored'] === true) {
    throw new ConfigError('aio fs: --ignored and --no-ignored cannot be combined');
  }
  const optPath = str(a, 'path');
  if (sub === 'ls' || sub === 'list') {
    if (extra.length > 0) throw new ConfigError('usage: aio fs ls <session key> [<path>] [--no-ignored] [--limit <n>] [--cursor <c>] [--json]');
    if (arg3 && optPath) throw new ConfigError('aio fs ls: pass <path> positionally or with --path, not both');
  } else if (sub === 'read') {
    if (arg3 && optPath) throw new ConfigError('aio fs read: pass <path> positionally or with --path, not both');
    if (!(arg3 ?? optPath) || extra.length > 0) throw new ConfigError('usage: aio fs read <session key> <path> [--start-line <n>] [--max-lines <n>] [--max-bytes <n>] [--json]');
  } else if (sub === 'find') {
    if (arg3 !== undefined || extra.length > 0) throw new ConfigError('usage: aio fs find <session key> [--query <q>] [--glob <g>] [--path <p>] [--max-depth <n>] [--ignored] [--limit <n>] [--cursor <c>] [--json]');
  } else {
    throw new ConfigError('usage: aio fs (ls <key> [<path>] | read <key> <path> | find <key>) […] [--json]');
  }

  const limit = posIntOpt(a, 'limit');
  const cursor = str(a, 'cursor');
  const startLine = posIntOpt(a, 'start-line');
  const maxLines = posIntOpt(a, 'max-lines');
  const maxBytes = posIntOpt(a, 'max-bytes');
  const maxDepth = posIntOpt(a, 'max-depth');

  const client = await LocalClient.connect(await socketOf(a));
  try {
    try {
      if (sub === 'ls' || sub === 'list') {
        const includeIgnored = a.values['no-ignored'] === true ? false : a.values.ignored === true ? true : undefined;
        const path = arg3 ?? optPath;
        const r = await client.sessionFsList({
          sessionKey,
          ...(path ? { path } : {}),
          ...(includeIgnored !== undefined ? { includeIgnored } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(cursor ? { cursor } : {}),
        });
        if (a.values.json) console.log(JSON.stringify(r, null, 2));
        else for (const line of formatFsEntriesLines(r.entries, r.truncated, r.nextCursor)) console.log(line);
        return 0;
      }
      if (sub === 'read') {
        const path = (arg3 ?? optPath)!;
        const outside = (await client.features().catch(() => [] as string[])).includes('session.fs.outside');
        const r = await client.sessionFsRead({
          sessionKey,
          ...(outside ? { outside: true } : {}),
          path,
          ...(startLine !== undefined ? { startLine } : {}),
          ...(maxLines !== undefined ? { maxLines } : {}),
          ...(maxBytes !== undefined ? { maxBytes } : {}),
        });
        if (a.values.json) console.log(JSON.stringify(r, null, 2));
        else for (const line of formatFsReadLines(r)) console.log(line);
        return 0;
      }
      const query = str(a, 'query');
      const glob = str(a, 'glob');
      const includeIgnored = a.values.ignored === true ? true : undefined;
      const r: SessionFsFindAnswer = await client.sessionFsFind({
        sessionKey,
        ...(query ? { query } : {}),
        ...(glob ? { glob } : {}),
        ...(optPath ? { path: optPath } : {}),
        ...(maxDepth !== undefined ? { maxDepth } : {}),
        ...(includeIgnored !== undefined ? { includeIgnored } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(cursor ? { cursor } : {}),
      });
      if (a.values.json) console.log(JSON.stringify(r, null, 2));
      else for (const line of formatFsEntriesLines(r.entries, r.truncated, r.nextCursor)) console.log(line);
      return 0;
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      if (e.code === 'invalid_frame' || e.code === 'unsupported') {
        if (!(await featureSupported(client, 'session.fs', 'fs'))) return 69;
        console.error(e.message);
        return 65;
      }
      console.error(e.message);
      return workspaceErrorCode(e);
    }
  } finally {
    client.close();
  }
}

/**
 * `aio archive <key>…` / `aio unarchive <key>…` (feature `session.archive`): put each session away
 * (out of `aio sessions` and a display's list, everywhere at once; never deleted) or back, one line
 * each (`--json`: the answers). Exit codes: 0, 65 refused (`not_found`, `unsupported`; the code
 * first on stderr), 77 not allowed, 69 no daemon or one without the feature, 2 no key; the first
 * failure's code when several keys are given (the others are still done).
 */
async function archiveCmd(a: CliArgs, archived: boolean): Promise<number> {
  const name = archived ? 'archive' : 'unarchive';
  const keys = a.rest;
  if (!keys.length) throw new ConfigError(`aio ${name} <session key>… (aio sessions${archived ? '' : ' --archived'} lists them)`);
  const client = await LocalClient.connect(await socketOf(a));
  try {
    if (a.values['dry-run']) return await dryRunKeys(a, client, keys, name);
    let code = 0;
    const answers: unknown[] = [];
    for (const key of keys) {
      try {
        // Feature `session.close`: archiving also closes the herdr tab agents-io opened for it, unless --keep-open.
        const r = await client.archive(key, archived, undefined, { ...(archived ? { close: a.values['keep-open'] !== true, ...(a.values.force ? { force: true } : {}) } : {}) });
        answers.push(r);
        if (!a.values.json) {
          if (!r.sessionKey.trim()) console.log(`archived ${JSON.stringify(r.sessionKey)}${archiveCloseLine(r)}`);
          else console.log(r.archived ? `archived ${r.sessionKey} (aio unarchive ${r.sessionKey} puts it back; a message to it does too)${archiveCloseLine(r)}` : `unarchived ${r.sessionKey}`);
        }
      } catch (e) {
        if (!(e instanceof CommandError)) throw e;
        let c: number;
        if (e.code === 'invalid_frame') {
          if (!(await archiveSupported(client, name))) return 69;
          console.error(`aio ${name}: ${e.message}`);
          c = 2;
        } else {
          // CommandError's message starts with its code.
          console.error(e.message);
          c = e.code === 'forbidden' || e.code === 'unauthorized' ? 77 : e.code === 'not_found' || e.code === 'unsupported' ? 65 : 1;
        }
        if (code === 0) code = c;
      }
    }
    if (a.values.json) console.log(JSON.stringify(answers, null, 2));
    return code;
  } finally {
    client.close();
  }
}

/**
 * `--dry-run` of `aio archive` / `unarchive` / `close`: each session as it is now (from `sessions`,
 * archived ones too), nothing sent. Exit 65 when one is not known (the real command's `not_found`).
 */
async function dryRunKeys(a: CliArgs, client: LocalClient, keys: string[], what: string): Promise<number> {
  const all = new Map((await client.sessions({ archived: 'include' })).map((x) => [x.sessionKey, x]));
  const rows = keys.map((key) => {
    const s = all.get(key);
    if (!s) return { sessionKey: key, known: false as const };
    const pane = s.placement?.pane;
    return { sessionKey: key, known: true as const, state: s.state, archived: s.archivedAt !== undefined, ...(s.turnId ? { turnId: s.turnId } : {}), queued: s.queued, ...(pane ? { pane } : {}) };
  });
  if (a.values.json) print({ dryRun: true, command: what, sessions: rows });
  else
    for (const r of rows)
      console.log(
        !r.known
          ? `${r.sessionKey}: not_found (aio sessions --all lists them)`
          : `${r.sessionKey}: would ${what}; now ${r.state}${r.archived ? ', archived' : ''}${'turnId' in r ? `, turn ${r.turnId} running` : ''}${r.queued ? `, ${r.queued} queued` : ''}${'pane' in r ? ', in a herdr tab' : ''}`,
      );
  console.error('dry run: nothing was changed');
  return rows.some((r) => !r.known) ? 65 : 0;
}

/** What an archive did to the session's agent and herdr tab (feature `session.close`), after its line; nothing when nothing was asked or there was none. */
function archiveCloseLine(r: SessionArchiveAnswer): string {
  const c = r.close;
  if (!c || c.state === 'skipped') return '';
  const where = c.pane ? `herdr ${c.pane.server && c.pane.server !== 'default' ? `${c.pane.server} ` : ''}${c.pane.id}` : 'its herdr tab';
  const kept = c.tab === 'kept';
  if (c.state === 'closed') return kept ? `; ended the agent in ${where}; the terminal stays, it is yours` : `; closed ${where}`;
  if (c.state === 'not_running') return '';
  if (c.state === 'closing') return kept ? `; the agent in ${where} was asked to end; the terminal stays` : `; ${where} was asked to end: its tab closes when it does`;
  if (c.state === 'pending') return `; its machine did not answer the close in time (aio panes clean shows what is left)`;
  return `; ${where} left open: ${c.message ?? c.code ?? 'refused'} (aio close ${r.sessionKey}${c.code === 'session_busy' || c.code === 'input_pending' ? ' --force' : ''})`;
}

/**
 * `aio close <key>… [--force]` (feature `session.close`, docs/HOSTS.md §4.26): end each session's
 * agent in the terminal it runs in and close that tab only when agents-io opened it (a person's
 * stays: `tab: "kept"`; nothing deleted), one line each (`--json`: the answers). Exit codes: 0; 65 refused (`not_found`,
 * `unsupported`, `session_busy`, `input_pending`, `herdr_unavailable`; the code first on stderr); 69
 * no daemon, one without the feature, a machine away or an older executor; 70 `close_failed`; 77
 * not allowed; 2 no key. The first failure's code when several keys are given.
 */
async function closeCmd(a: CliArgs): Promise<number> {
  const keys = a.rest;
  if (!keys.length) throw new ConfigError('aio close <session key>… [--force] (aio sessions lists them)');
  const client = await LocalClient.connect(await socketOf(a));
  try {
    if (a.values['dry-run']) return await dryRunKeys(a, client, keys, 'close');
    let code = 0;
    const answers: unknown[] = [];
    for (const key of keys) {
      try {
        const r = await client.closeSession(key, { ...(a.values.force ? { force: true } : {}) });
        answers.push(r);
        const where = r.pane ? `herdr ${r.pane.server && r.pane.server !== 'default' ? `${r.pane.server} ` : ''}${r.pane.id}` : 'its herdr tab';
        const kept = r.tab === 'kept';
        if (!a.values.json)
          console.log(
            r.state === 'closed'
              ? kept
                ? `ended the agent in ${where} (${r.sessionKey}); the terminal stays, it is yours; nothing is deleted: its next message starts it again in a new tab`
                : `closed ${where} (${r.sessionKey}); nothing is deleted: its next message starts it again in a new tab`
              : r.state === 'closing'
                ? `${r.sessionKey}: the agent in ${where} was asked to end; ${kept ? 'the terminal stays' : 'its tab closes when it does'}`
                : r.state === 'pending'
                  ? `${r.sessionKey}: its machine did not answer in time (aio panes clean shows what is left)`
                  : `${r.sessionKey}: its agent runs in no terminal now`,
          );
      } catch (e) {
        if (!(e instanceof CommandError)) throw e;
        let c: number;
        if (e.code === 'invalid_frame' || (e.code === 'unsupported' && /session\.close is not supported/.test(e.message))) {
          console.error('aio close: this daemon is older: it has no session.close (upgrade it)');
          return 69;
        }
        // The code first (docs/HOSTS.md §4.26): a script reads the first word.
        console.error(`${e.code}: ${e.message}`);
        const reason = e.detail?.reason;
        c = e.code === 'forbidden' || e.code === 'unauthorized' ? 77 : e.code === 'close_failed' ? 70 : e.code === 'unreachable' || reason === 'executor_too_old' ? 69 : 65;
        if (code === 0) code = c;
      }
    }
    if (a.values.json) console.log(JSON.stringify(answers, null, 2));
    return code;
  } finally {
    client.close();
  }
}

/**
 * What `aio session read` names: a handle (`rf_…`), a harness session on a machine
 * (`<machine>/<kind>/<native id>`, its machine name without a colon), or a session key.
 */
export function readTarget(arg: string): { ref: string } | { target: RefTarget } {
  if (/^rf_/.test(arg)) return { ref: arg };
  const parts = arg.split('/');
  if (parts.length === 3 && parts.every((p) => p.length > 0) && !parts[0]!.includes(':')) return { target: { machine: parts[0]!, kind: parts[1]!, nativeId: parts[2]! } };
  if (/^\d+$/.test(arg)) throw new ConfigError(`session read: ${arg}: give a session key, rf_… or <machine>/<kind>/<native id> (numbers from a listing are not here yet)`);
  return { target: { session: arg } };
}

/** A whole number option of `aio session read`. */
function wholeOption(a: CliArgs, k: string, max?: number): number | undefined {
  const v = str(a, k);
  if (v === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(v) || (max !== undefined && Number(v) > max)) throw new ConfigError(`--${k}: a whole number from 1${max !== undefined ? ` to ${max}` : ''}`);
  return Number(v);
}

/**
 * `aio session read <target>` (docs/HOSTS.md §4.28; docs/design/session-references §5.4): another
 * session as the local person reads it: its brief (`--before` / `--limit`: a page of older turns;
 * `--turn`: one turn in full), the text on stdout and the handle on stderr; `--json` the answer.
 * Exit codes: 0; 65 `not_found` or a bad value; 69 no daemon, an older one, or not readable here
 * yet (`not_yet`, `unsupported`); 75 `away`; 77 `not_allowed`; 1 `failed`.
 */
async function sessionCmd(a: CliArgs): Promise<number> {
  const [sub, arg, ...extra] = a.rest;
  if (sub === 'history' && arg !== undefined && !extra.length) {
    const beforeStr = str(a, 'before');
    const before = beforeStr !== undefined ? Number(beforeStr) : undefined;
    if (before !== undefined && (!Number.isInteger(before) || before < 0)) throw new ConfigError('--before: a whole number (0 or more)');
    const limit = wholeOption(a, 'limit', SESSION_HISTORY_LIMIT_MAX);
    const client = await LocalClient.connect(await socketOf(a));
    try {
      let r: SessionHistoryAnswer;
      try {
        r = await client.sessionHistory(arg, { ...(before !== undefined ? { before } : {}), ...(limit !== undefined ? { limit } : {}) });
      } catch (e) {
        if (!(e instanceof CommandError)) throw e;
        if (e.code === 'invalid_frame' || e.code === 'unsupported') {
          console.error('aio session history: this daemon is older: it does not support session.history (upgrade it)');
          return 69;
        }
        console.error(`${e.code}: ${e.message}`);
        return e.code === 'not_found' ? 65 : 1;
      }
      if (a.values.json) {
        console.log(JSON.stringify(r, null, 2));
        return 0;
      }
      for (const e of r.events) {
        const ts = new Date(e.ts).toISOString();
        const b = e.body as Record<string, unknown>;
        const summary =
          b.t === 'text.snapshot'
            ? String(b.text ?? '').replace(/\s+/g, ' ').slice(0, 120)
            : b.t === 'notice'
              ? String(b.message ?? '')
              : b.t === 'item.completed' || b.t === 'item.started'
                ? `${String((b.item as { type?: unknown })?.type ?? '')} ${String((b.item as { title?: unknown })?.title ?? '')}`.trim()
                : b.t === 'request.opened'
                  ? String(b.title ?? '')
                  : '';
        console.log(`#${e.seq} ${ts} ${e.body.t}${summary ? `  ${summary}` : ''}`);
      }
      if (r.more && r.from !== undefined) {
        console.error(`older events remain: aio session history ${r.sessionKey} --before ${r.from + 1}`);
      }
      return 0;
    } finally {
      client.close();
    }
  }
  if (sub !== 'read' || arg === undefined || extra.length) throw new ConfigError('usage: aio session read <session key | rf_… | local/<kind>/<native id>> [--before n] [--limit n] [--turn n] [--search <literal>] [--json]\n       aio session history <session key> [--before seq] [--limit n] [--json]');
  const turn = wholeOption(a, 'turn');
  const before = wholeOption(a, 'before');
  const limit = wholeOption(a, 'limit', 20);
  const search = str(a, 'search');
  if (search !== undefined && (!search || [...search].length > 128)) throw new ConfigError('--search: expected 1 to 128 characters');
  if (turn !== undefined && (search !== undefined || before !== undefined || limit !== undefined)) throw new ConfigError('session read: --turn goes alone');
  const q: SessionReadQuery = { ...readTarget(arg), ...(before !== undefined ? { before } : {}), ...(limit !== undefined ? { limit } : {}), ...(search !== undefined ? { search } : {}), ...(turn !== undefined ? { turn } : {}) };
  // The reach path (RF-22): a session's pass, a hand-opened session's process proof, else the owner, as for aio tell.
  const client = await connectReach(a);
  try {
    let r: SessionReadAnswer;
    try {
      r = await client.sessionRead(q);
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      if (e.code === 'invalid_frame') {
        console.error('aio session read: this daemon is older: it cannot read sessions (upgrade it)');
        return 69;
      }
      console.error(`${e.code}: ${e.message}`);
      return e.code === 'not_allowed' || e.code === 'forbidden' || e.code === 'unauthorized' ? 77 : e.code === 'not_found' || e.code === 'bad_request' ? 65 : e.code === 'not_yet' || e.code === 'unsupported' ? 69 : e.code === 'away' || e.code === 'rate_limited' ? 75 : 1;
    }
    if (search !== undefined && r.mode !== 'search') {
      console.error('session search unsupported by this daemon');
      return 69;
    }
    if (a.values.json) {
      console.log(JSON.stringify(r, null, 2));
      return 0;
    }
    console.log(r.text);
    // Older turns go on from the oldest shown; a page that showed none (each had nothing left) from the oldest it covered.
    const next = r.turns.first ?? Math.max(1, (before ?? r.turns.total + 1) - (limit ?? READ_PAGE_LIMIT_DEFAULT));
    console.error(`${r.ref}${r.mode === 'page' && r.more ? ` (older turns: aio session read ${r.ref} --before ${next})` : ''}`);
    return 0;
  } finally {
    client.close();
  }
}

/**
 * `aio sessions --past` (feature `sessions.past`): earlier sessions, newest first, one line each
 * (`pastLines`); the last line says how to page on. `--json`: the answer as is.
 */
async function pastSessions(a: CliArgs): Promise<number> {
  const on = str(a, 'on');
  const limitText = str(a, 'limit');
  const limit = limitText !== undefined ? Number(limitText) : undefined;
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) throw new ConfigError('--limit: a whole number from 1 to 100');
  if (a.values.under && str(a, 'cwd') === undefined) throw new ConfigError('--under goes with --cwd');
  const cwd = newCwd(str(a, 'cwd'), on);
  const q: SessionsPastQuery = {
    ...(on !== undefined ? { machine: on } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(a.values.under ? { under: true } : {}),
    ...(str(a, 'agent') !== undefined ? { agent: str(a, 'agent')! } : {}),
    ...(str(a, 'kind') !== undefined ? { kind: str(a, 'kind')! } : {}),
    ...(str(a, 'before') !== undefined ? { before: str(a, 'before')! } : {}),
    ...(limit !== undefined ? { limit } : {}),
    // Feature `session.archive`: --archived lists only the hosted sessions put away (else every one, an archived one marked).
    ...(a.values.archived ? { archived: 'only' as const } : {}),
    // Feature `dispatches` (EX-9): include harness-spawned subagents only on request.
    ...(a.values['include-children'] === true ? { includeChildren: true } : {}),
    // Feature `session.rename`: this client handles `titleSource: "explicit"`.
    declares: ['session.rename'],
  };
  const client = await LocalClient.connect(await socketOf(a));
  try {
    // An older daemon ignores the filter: --archived there would list every session.
    if (a.values.archived && !(await archiveSupported(client, 'sessions --past --archived'))) return 69;
    let r: SessionsPastAnswer;
    try {
      r = await client.sessionsPast(q);
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      return await placeRefusal(client, e, 'sessions --past', 'sessions.past');
    }
    if (a.values.json) {
      console.log(JSON.stringify(r, null, 2));
      return 0;
    }
    for (const p of r.partial ?? []) console.error(pastPartialLine(p));
    if (!r.sessions.length) console.error(q.before ? 'no more earlier sessions' : 'no earlier sessions');
    for (const l of pastLines(r)) console.log(l);
    if (r.next) {
      const arg = (x: string) => (/^[\w@%+=:,./~-]+$/.test(x) ? x : `'${x.replace(/'/g, `'\\''`)}'`);
      const again = ['sessions', '--past', ...(on !== undefined ? ['--on', on] : []), ...(cwd !== undefined ? ['--cwd', cwd] : []), ...(a.values.under ? ['--under'] : []), ...(q.agent !== undefined ? ['--agent', q.agent] : []), ...(q.kind !== undefined ? ['--kind', q.kind] : []), ...(a.values.archived ? ['--archived'] : []), ...(a.values['include-children'] ? ['--include-children'] : []), ...(limit !== undefined ? ['--limit', String(limit)] : [])];
      console.log(`  (more: aio ${again.map(arg).join(' ')} --before ${r.next})`);
    }
    return 0;
  } finally {
    client.close();
  }
}

/**
 * The lines of `aio sessions --past`: a header, then one per session: its number on this page,
 * when it last changed, the agent, the harness kind, where (`machine:dir`), the title and what it is
 * (`idle (hosted s:coder:k3q…)`, or `not hosted` for a harness's own session, `, live in herdr
 * w1:p1` while a terminal process on its machine holds it).
 */
export function pastLines(r: SessionsPastAnswer, now: number = Date.now()): string[] {
  if (!r.sessions.length) return [];
  const stateCell = (e: SessionsPastAnswer['sessions'][number]): string => {
    const base = pastState(e);
    const extra: string[] = [];
    if (e.sessionKind === 'subagent') extra.push(e.parent ? `subagent of ${e.parent}` : 'subagent');
    if (e.runningChildren !== undefined && e.runningChildren > 0) extra.push(`${e.runningChildren} running`);
    return extra.length ? `${base} (${extra.join(', ')})` : base;
  };
  const rows = r.sessions.map((e, i) => [String(i + 1), pastWhen(e.lastAt, now), e.hosted?.agent ?? '–', e.kind ?? '–', `${e.machine}:${e.cwd ?? '?'}`, e.title ?? '–', stateCell(e)]);
  const head = ['#', 'when', 'agent', 'kind', 'where', 'title', 'state'];
  const widths = head.map((h, c) => Math.max(h.length, ...rows.map((x) => x[c]!.length)));
  const line = (cells: string[]) => `  ${cells.map((x, c) => (c === cells.length - 1 ? x : c === 0 ? x.padStart(widths[c]!) : x.padEnd(widths[c]!))).join('  ')}`;
  return [line(head), ...rows.map(line)];
}

/**
 * One line of `aio sessions`: key, state, seq, then what applies of turn, requests, launch, what the
 * session can do (feature `session.caps`: `can steer,stop,queue`, `read only`; no column while
 * unknown), where it runs (feature `session.placement`: `box-a:~/src/app claude-code fast/high`),
 * attention (feature `attention`), `archived` for one put away (feature `session.archive`) and `parked, waits on …`
 * for one parked (PL-14).
 */
export function sessionLine(s: SessionInfo): string {
  const notLive = !s.live && s.resolvedState?.phase === 'failed' ? `\tnot live (${s.resolvedState.reason}${s.resolvedState.detail ? `: ${s.resolvedState.detail}` : ''})` : '';
  return `${s.sessionKey}\t${s.state}\tseq ${s.head}${s.turnId ? `\tturn ${s.turnId}` : ''}${s.pendingRequests.length ? `\trequests ${s.pendingRequests.join(',')}` : ''}${s.launch?.cwd ? `\tcwd ${s.launch.cwd}` : ''}${s.launch?.envKeys.length ? `\tenv ${s.launch.envKeys.join(',')}` : ''}${s.title ? `\t${s.title}` : ''}${s.sessionKind === 'subagent' ? `\tsubagent${s.parent ? ` of ${s.parent}` : ''}` : ''}${s.runningChildren !== undefined && s.runningChildren > 0 ? `\tchildren ${s.runningChildren}` : ''}${s.caps ? `\t${capsColumn(s.caps)}` : ''}${s.placement ? `\t${placementColumn(s.placement)}` : ''}${s.attention ? `\t${attentionColumn(s.attention)}` : ''}${notLive}${s.archivedAt !== undefined ? '\tarchived' : ''}${s.parked ? `\tparked, waits on ${s.parked.waitsOn}${s.parked.what !== undefined ? `: ${s.parked.what}` : ''}` : ''}`;
}

/**
 * The last column of `aio sessions` (feature `attention`, LN-11): `attention <state>`, then what is
 * pending, e.g. `attention needs_you (request r1, 2 queued)`; a daemon without the feature: no column.
 */
export function attentionColumn(a: Attention): string {
  const what = a.reasons.map((r) => (r.kind === 'request' ? `request ${r.requestId}` : r.kind === 'failed' ? `failed${r.code !== undefined ? ` ${r.code}` : ''}` : r.kind === 'stalled' ? 'stalled' : r.kind === 'blocked' ? `blocked by ${r.by}` : `${r.inputIds.length} queued`));
  return `attention ${a.state}${what.length ? ` (${what.join(', ')})` : ''}`;
}

async function watch(a: CliArgs): Promise<number> {
  const c = await configAsync(a, { channels: false });
  const [sub = 'list', ...tokens] = a.rest;
  const session = str(a, 'session');
  const client = await LocalClient.connect(str(a, 'socket') ?? (cliTenant ? undefined : process.env.AIO_SOCKET) ?? c.socketPath);
  try {
    switch (sub) {
      case 'add': {
        const w = await client.watchAdd(parseWatchSpec(tokens, session ?? c.local.session));
        if (a.values.json) print(w);
        else console.log(formatWatch(w));
        return 0;
      }
      case 'list':
      case 'ls': {
        const ws = await client.watchList(session);
        if (a.values.json) print(ws);
        else for (const w of ws) console.log(formatWatch(w));
        if (!ws.length && !a.values.json) console.error('no watches');
        return 0;
      }
      case 'remove':
      case 'rm': {
        if (!tokens[0]) throw new ConfigError('usage: aio watch remove <id>');
        const r = await client.watchRemove(tokens[0]);
        if (a.values.json) print({ watchId: tokens[0], ...r });
        else console.log(r.removed ? `removed ${tokens[0]}` : `no watch ${tokens[0]}`);
        return r.removed ? 0 : 1;
      }
      default:
        throw new ConfigError(`unknown watch command ${sub} (add, list, remove)`);
    }
  } finally {
    client.close();
  }
}

const NO_WAITS = 'this daemon has no waits (feature `waits`); upgrade it';

/**
 * A wait or notices frame with nothing in it a daemon with feature `waits` could find invalid (only
 * ids and the CLI's own fixed values): `invalid_frame` then means an older daemon that does not know
 * the frame. Frames carrying what a person typed (`wait.add`) go after `whoAmI`, unwrapped.
 */
async function waitsCall<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (e instanceof CommandError && (e.code === 'invalid_frame' || (e.code === 'unsupported' && e.message.includes('not supported by this server')))) throw new CommandError('no_waits', NO_WAITS);
    throw e;
  }
}

/** The connection's person (`notices.read { limit: 0 }`): whom `me` names; also the probe for feature `waits`. */
async function whoAmI(c: LocalClient): Promise<string> {
  return (await waitsCall(c.noticesRead({ limit: 0 }))).person;
}

/** The local person (the principal of a plain connection to the socket). */
async function localPerson(a: CliArgs): Promise<string> {
  const c = await LocalClient.connect(await socketOf(a));
  try {
    return await whoAmI(c);
  } finally {
    c.close();
  }
}

/**
 * The daemon went away under a long wait (a restart, `./upgrade`): connect again, for at most
 * `forMs`. The wait and the feed are durable, so a reconnect needs nothing but the last seq seen.
 */
async function reconnect(socket: string, forMs: number, what: string): Promise<LocalClient | undefined> {
  console.error(`${what}: the daemon went away; connecting again…`);
  const deadline = Date.now() + forMs;
  for (;;) {
    try {
      return await LocalClient.connect(socket);
    } catch (e) {
      if (!(e instanceof DaemonUnavailable)) throw e;
    }
    if (Date.now() + 250 > deadline) return undefined;
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** How long a long wait tries to reach a daemon that went away. */
const RECONNECT_MS = 60_000;

const lostConnection = (e: unknown) => e instanceof CommandError && e.code === 'disconnected';

/** Mark a wait's rows read once its final row is in the feed (`aio run` printed the end itself). */
async function ackWaitNotices(a: CliArgs, wait: string): Promise<void> {
  let c: LocalClient | undefined;
  try {
    c = await LocalClient.connect(await socketOf(a));
    const r = await c.noticesRead({ wait, all: true });
    if (!r.notices.some((n) => n.final)) await c.noticesRead({ wait, waitMs: 3000 });
    await c.noticesAck({ wait });
  } catch (e) {
    console.error(`(the run's notice is still unread: ${(e as Error).message}; aio notify shows it)`);
  } finally {
    c?.close();
  }
}

/** A notice as `aio wait` prints it: a line for a person, or (`--json`) the notice as is. */
function showNotice(a: CliArgs, n: WaitNotice): void {
  if (a.values.json) print(n);
  else console.log(formatNotice(n, { textChars: 2000 }));
}

/** `aio wait <child> [--detach [--until turn|end]]`, or `aio wait list|remove|stop|resume`. */
async function waitCmd(a: CliArgs): Promise<number> {
  const [first, ...more] = a.rest;
  if (first === 'list' || first === 'ls' || first === 'remove' || first === 'rm' || first === 'stop' || first === 'resume') return waitManage(a, first, more);
  if (!first || more.length > 0) throw new ConfigError('usage: aio wait <session key | run id> [--for …] [--timeout …] [--detach [--until turn|end] [--waiter <session key>]] | aio wait list | stop|remove <id | session key> [--waiter <session key>] | resume <id>');
  const events = str(a, 'for') !== undefined ? parseWaitEvents(str(a, 'for')!) : undefined;
  if (typeof events === 'string') throw new ConfigError(events);
  const route = str(a, 'route');
  if (route !== undefined && route !== 'owner' && route !== 'none') throw new ConfigError('aio wait --route: owner (also tell the owner\'s chat) or none (the feed only, the default)');
  const untilRaw = str(a, 'until');
  if (untilRaw !== undefined && untilRaw !== 'turn' && untilRaw !== 'end') {
    throw new ConfigError('aio wait --until: turn (once, the running or next turn) or end (every turn until stopped or ended)');
  }
  const detach = a.values.detach === true;
  const waiterFlag = str(a, 'waiter');
  const limit = str(a, 'timeout');
  if (detach && limit !== undefined) throw new ConfigError('aio wait: --timeout cannot be combined with --detach');
  if (!detach && untilRaw !== undefined) throw new ConfigError('aio wait: --until is for --detach (non-blocking watches)');
  if (!detach && waiterFlag !== undefined) throw new ConfigError('aio wait: --waiter is for --detach or aio wait list|stop');
  let timeoutMs: number | undefined;
  try {
    timeoutMs = limit !== undefined ? parseDuration(limit) : undefined;
  } catch (e) {
    throw new ConfigError((e as WatchSpecError).message);
  }
  const socket = await socketOf(a);
  let client: LocalClient;
  try {
    client = await LocalClient.connect(socket);
  } catch (e) {
    if (e instanceof CommandError) return emitCliError(a, e);
    throw e;
  }
  try {
    if (client.isSessionTokenMode) {
      return await waitSessionMode(a, client, first, { events, route, untilRaw, detach, waiterFlag, limit, timeoutMs });
    }
    const keys = new Set((await client.sessions({ archived: 'include' })).map((x) => x.sessionKey));
    const child = keys.has(first) ? first : keys.has(`run:${first}`) ? `run:${first}` : undefined;
    if (child === undefined) throw new ConfigError(`aio wait: no session or run ${JSON.stringify(first)} (aio sessions lists them)`);
    const isRun = child.startsWith('run:');
    const person = await whoAmI(client);

    if (detach) {
      const until: 'turn' | 'end' = untilRaw ?? (isRun ? 'end' : 'turn');
      const want: WaitEvent[] = events ?? (isRun ? ['needs_you', 'finished'] : ['turn', 'finished']);
      const asSession = waiterFlag !== undefined && waiterFlag !== 'me' ? waiterFlag : undefined;
      if (asSession !== undefined && route !== undefined) {
        throw new ConfigError('aio wait --detach: --route applies to person waiters, not --waiter <session>');
      }
      const waiterKeyId = asSession ?? person;
      const expectedRoute = (route ?? 'none') as 'owner' | 'none';
      const waiterSpec = asSession !== undefined ? { session: asSession } : { person, route: expectedRoute };
      const sameWaiter = (w: Wait): boolean =>
        asSession !== undefined ? 'session' in w.waiter && w.waiter.session === asSession : 'person' in w.waiter && w.waiter.person === person;
      const sameRoute = (w: Wait): boolean =>
        asSession !== undefined || ('person' in w.waiter && (w.waiter.route ?? 'none') === expectedRoute);
      const sameEvents = (w: Wait): boolean => w.events.length === want.length && want.every((ev) => w.events.includes(ev));
      const allMine = (await waitsCall(client.waitList({ child, waiter: waiterKeyId }))).filter(sameWaiter);
      const active = allMine.filter((w) => w.state === 'active');
      const exact = active.find((w) => w.until === until && sameEvents(w) && sameRoute(w));
      // For an already-ended run, reuse a matching terminal `done` wait so repeated `--detach` never duplicates notices.
      const doneRun =
        !exact && isRun
          ? allMine.find((w) => w.state === 'done' && w.until === until && sameEvents(w) && sameRoute(w))
          : undefined;
      let wait: Wait;
      if (exact) {
        wait = exact;
      } else if (doneRun) {
        wait = doneRun;
      } else {
        // Add the replacement watch FIRST so a failed add or concurrent completion never leaves the child unwatched.
        wait = await waitsCall(
          client.waitAdd({
            child: { sessionKey: child },
            waiter: waiterSpec,
            until,
            events: want,
            ...(str(a, 'id') !== undefined ? { clientId: str(a, 'id')! } : {}),
          }),
        );
        for (const prior of active) {
          if (prior.id === wait.id || typeof prior.until !== 'string' || !sameRoute(prior)) continue;
          const isPriorWatch = isRun ? prior.until === 'end' : prior.until === 'turn' || prior.events.includes('turn');
          if (isPriorWatch) await waitsCall(client.waitRemove(prior.id));
        }
      }
      if (a.values.json) print(wait);
      else console.log(formatWait(wait));
      return 0;
    }

    const want: WaitEvent[] = events ?? (isRun ? ['needs_you', 'finished'] : ['needs_you', 'turn']);
    const mineAll = await client.waitList({ child, waiter: person });
    // What you were told already and have not read, when it is the answer to this question: how a run
    // ended (a run has one end: --detach, then it ended meanwhile), or the turn of an input you sent with
    // --notify. An older unread turn of a session is not "this" turn: aio notify shows it.
    for (const m of mineAll) {
      if (!isRun && typeof m.until !== 'object') continue;
      const n = (await client.noticesRead({ wait: m.id })).notices.find((x) => (x.event !== 'notice' && want.includes(x.event)) || x.final);
      if (!n) continue;
      if (Date.now() - n.at > 60_000) console.error(`(told at ${new Date(n.at).toLocaleString()}; unread until now)`);
      showNotice(a, n);
      await client.noticesAck({ wait: m.id, upTo: n.seq });
      return noticeExitCode(n);
    }
    // One you have already (aio run --detach, aio input --notify), else a feed-only one: closing this terminal loses nothing.
    const mine = mineAll.find((w) => w.state === 'active');
    if (mine) {
      const hasRoute = 'person' in mine.waiter ? (mine.waiter.route ?? 'none') : 'none';
      const differs = (route !== undefined && route !== hasRoute) || (events !== undefined && events.join(',') !== mine.events.join(','));
      if (differs) console.error(`aio wait: using your wait ${mine.id} (for ${mine.events.join(',')}; route ${typeof hasRoute === 'string' ? hasRoute : 'a chat'}); --route and --for apply to a new wait only (aio wait remove ${mine.id} first)`);
    }
    const wait: Wait =
      mine ??
      (await client.waitAdd({
        child: { sessionKey: child },
        waiter: { person, route: route ?? 'none' },
        events: want,
        ...(str(a, 'id') !== undefined ? { clientId: str(a, 'id')! } : {}),
      }));
    const deadline = timeoutMs !== undefined ? Date.now() + timeoutMs : undefined;
    let after = 0;
    for (;;) {
      const left = deadline !== undefined ? deadline - Date.now() : 30_000;
      if (left <= 0) {
        console.error(`aio wait: nothing from ${child} within ${limit} (the wait stays: aio notify, aio wait ${first})`);
        // --json always answers with an object, as aio input --wait does on its own timeout.
        if (a.values.json) print({ child, wait: wait.id, status: 'timeout' });
        return 124;
      }
      try {
        const r = await client.noticesRead({ wait: wait.id, after, waitMs: Math.min(left, 30_000) });
        for (const n of r.notices) {
          after = n.seq;
          if ((n.event === 'notice' || !want.includes(n.event)) && !n.final) continue;
          showNotice(a, n);
          await client.noticesAck({ wait: wait.id, upTo: n.seq });
          return noticeExitCode(n);
        }
        if (r.notices.length) continue;
        // Ended while its row was read elsewhere (aio notify): show how.
        const now = (await client.waitList({ child })).find((w) => w.id === wait.id);
        if (now?.state === 'done') {
          const last = (await client.noticesRead({ wait: wait.id, all: true })).notices.filter((n) => n.final).at(-1);
          if (last) {
            showNotice(a, last);
            return noticeExitCode(last);
          }
        }
        if (now === undefined || now.state === 'stopped') {
          console.error(`aio wait: wait ${wait.id} was ${now ? 'stopped (aio wait resume ' + wait.id + ')' : 'removed'}`);
          return 1;
        }
      } catch (e) {
        // A daemon restart is not the child failing: the wait is durable, go on with it.
        if (!lostConnection(e)) throw e;
        client.close();
        const again = await reconnect(socket, Math.min(RECONNECT_MS, deadline !== undefined ? Math.max(deadline - Date.now(), 0) : RECONNECT_MS), 'aio wait');
        if (!again && deadline !== undefined && deadline <= Date.now()) continue; // --timeout's own end: 124
        if (!again) {
          console.error(`aio wait: no daemon (the wait stays: aio wait ${first}, aio notify)`);
          return 69;
        }
        client = again;
      }
    }
  } finally {
    client.close();
  }
}

async function waitManage(a: CliArgs, op: string, args: string[]): Promise<number> {
  // Validate positional counts and subcommand-specific flags before connecting to the daemon.
  if (a.values.detach === true || str(a, 'until') !== undefined || str(a, 'for') !== undefined || str(a, 'route') !== undefined || str(a, 'timeout') !== undefined) {
    throw new ConfigError(`aio wait ${op}: --detach, --until, --for, --route and --timeout do not apply to ${op}`);
  }
  if (op === 'list' || op === 'ls') {
    if (args.length > 0) throw new ConfigError('usage: aio wait list [--child <key>] [--waiter <person | session key | me>] [--json]');
  } else if (op === 'resume') {
    if (args.length !== 1 || !args[0]) throw new ConfigError('usage: aio wait resume <id> [--json]');
    if (str(a, 'waiter') !== undefined || str(a, 'child') !== undefined) {
      throw new ConfigError('aio wait resume: --waiter and --child do not apply to resume');
    }
  } else {
    if (args.length !== 1 || !args[0]) throw new ConfigError(`usage: aio wait ${op} <id | session key> [--waiter <session key>] [--json]`);
    if (str(a, 'child') !== undefined) throw new ConfigError(`aio wait ${op}: --child does not apply to ${op}`);
  }

  let client: LocalClient;
  try {
    client = await connectReach(a);
  } catch (e) {
    if (e instanceof CommandError) {
      if (e.code === 'unauthorized' || e.code === 'forbidden' || e.code === 'unproven' || e.code === 'hosted') {
        return emitCliError(a, e, 77);
      }
      return emitCliError(a, e);
    }
    throw e;
  }
  try {
    if (client.isSessionTokenMode) {
      const who = await client.whoami();
      const self = who.session;
      if (!self) throw new CommandError('unauthorized', 'session token required', undefined, false);
      if (op === 'list' || op === 'ls') {
        const waiter = str(a, 'waiter') === 'me' ? self : str(a, 'waiter');
        const ws = await waitsCall(
          client.waitList({
            ...(str(a, 'child') !== undefined ? { child: str(a, 'child')! } : {}),
            ...(waiter !== undefined ? { waiter } : {}),
          }),
        );
        if (a.values.json) print(ws);
        else for (const w of ws) console.log(formatWait(w));
        if (!ws.length && !a.values.json) console.error('no waits');
        return 0;
      }
      const target = args[0]!;
      if (op === 'resume') {
        const w = await waitsCall(client.waitResume(target));
        if (a.values.json) print(w);
        else console.log(`${w.id} ${w.state}`);
        return 0;
      }
      const waiterFlag = str(a, 'waiter');
      const allWaits = await waitsCall(client.waitList({}));
      const exactId = allWaits.find((w) => w.id === target);
      if (exactId) {
        if (waiterFlag !== undefined) throw new ConfigError(`aio wait ${op}: --waiter applies to a session key, not a wait id`);
        const w = await waitsCall(client.waitRemove(exactId.id));
        if (a.values.json) print(w);
        else console.log(`${w.id} ${w.state}`);
        return 0;
      }
      const targets = allWaits.filter(
        (w) =>
          w.state === 'active' &&
          (w.child.sessionKey === target || w.child.sessionKey === `run:${target}`) &&
          'session' in w.waiter &&
          w.waiter.session === (waiterFlag !== undefined && waiterFlag !== 'me' ? waiterFlag : self),
      );
      const stopped: Wait[] = [];
      for (const w of targets) stopped.push(await waitsCall(client.waitRemove(w.id)));
      if (a.values.json) print({ child: target, stopped });
      else if (!stopped.length) console.error(`no active waits on ${target}`);
      else for (const w of stopped) console.log(`${w.id} ${w.state}`);
      return 0;
    }
    if (op === 'list' || op === 'ls') {
      let waiter = str(a, 'waiter');
      if (waiter === 'me') waiter = await whoAmI(client);
      const ws = await waitsCall(client.waitList({ ...(str(a, 'child') !== undefined ? { child: str(a, 'child')! } : {}), ...(waiter !== undefined ? { waiter } : {}) }));
      if (a.values.json) print(ws);
      else for (const w of ws) console.log(formatWait(w));
      if (!ws.length && !a.values.json) console.error('no waits');
      return 0;
    }
    const target = args[0]!;
    if (op === 'resume') {
      try {
        const w = await waitsCall(client.waitResume(target));
        if (a.values.json) print(w);
        else console.log(`${w.id} ${w.state}`);
        return 0;
      } catch (e) {
        if (e instanceof CommandError && (e.code === 'not_found' || e.code === 'bad_state' || e.code === 'forbidden')) {
          console.error(`aio wait ${op}: ${e.message}`);
          return 1;
        }
        throw e;
      }
    }

    const waiterFlag = str(a, 'waiter');
    const allWaits = await waitsCall(client.waitList({}));
    // Exact wait ID match takes precedence over session resolution (so session keys starting with `wt_` still work).
    const exactId = allWaits.find((w) => w.id === target);
    if (exactId) {
      if (waiterFlag !== undefined) {
        throw new ConfigError(`aio wait ${op}: --waiter applies to a session key, not a wait id`);
      }
      try {
        const w = await waitsCall(client.waitRemove(exactId.id));
        if (a.values.json) print(w);
        else console.log(`${w.id} ${w.state}`);
        return 0;
      } catch (e) {
        if (e instanceof CommandError && (e.code === 'not_found' || e.code === 'bad_state' || e.code === 'forbidden')) {
          console.error(`aio wait ${op}: ${e.message}`);
          return 1;
        }
        throw e;
      }
    }

    // Resolve session/run target identically to `aio wait <target> --detach` (prefer exact session key before `run:<id>`).
    const keys = new Set((await client.sessions({ archived: 'include' })).map((x) => x.sessionKey));
    const resolvedChild = keys.has(target) ? target : keys.has(`run:${target}`) ? `run:${target}` : undefined;
    if (resolvedChild !== undefined) {
      const asSession = waiterFlag !== undefined && waiterFlag !== 'me' ? waiterFlag : undefined;
      const person = asSession === undefined ? await whoAmI(client) : undefined;
      const targets = allWaits.filter(
        (w) =>
          w.state === 'active' &&
          w.child.sessionKey === resolvedChild &&
          (asSession !== undefined ? 'session' in w.waiter && w.waiter.session === asSession : 'person' in w.waiter && w.waiter.person === person),
      );
      const stopped: Wait[] = [];
      for (const w of targets) {
        stopped.push(await waitsCall(client.waitRemove(w.id)));
      }
      if (a.values.json) print({ child: resolvedChild, stopped });
      else if (stopped.length === 0) console.error(`no active waits on ${resolvedChild}`);
      else for (const w of stopped) console.log(`${w.id} ${w.state}`);
      return 0;
    }

    console.error(`aio wait ${op}: no wait, session, or run ${JSON.stringify(target)}`);
    return 1;
  } finally {
    client.close();
  }
}

async function waitSessionMode(
  a: CliArgs,
  client: LocalClient,
  first: string,
  o: {
    events?: WaitEvent[];
    route?: string;
    untilRaw?: string;
    detach: boolean;
    waiterFlag?: string;
    limit?: string;
    timeoutMs?: number;
  },
): Promise<number> {
  try {
    if (o.route === 'owner') {
      throw new CommandError('forbidden', 'session tokens cannot set --route owner on waits', undefined, false);
    }
    const who = await client.whoami();
    const self = who.session;
    if (!self) throw new CommandError('unauthorized', 'session token required', undefined, false);
    if (o.waiterFlag !== undefined && o.waiterFlag !== 'me' && o.waiterFlag !== self && o.waiterFlag !== `session:${self}`) {
      throw new CommandError('forbidden', `session ${self} may only wait as itself`, undefined, false);
    }
    const clientId = str(a, 'id');
    if (o.untilRaw !== undefined && o.untilRaw !== 'turn' && o.untilRaw !== 'end') {
      throw new ConfigError('--until must be turn or end');
    }

    const wait = await client.waitAdd({
      child: { sessionKey: first },
      waiter: { session: self },
      ...(o.untilRaw !== undefined ? { until: o.untilRaw as 'turn' | 'end' } : {}),
      ...(o.events !== undefined ? { events: o.events } : {}),
      ...(clientId !== undefined ? { clientId } : {}),
    });

    if (o.detach) {
      if (a.values.json) print(wait);
      else console.log(formatWait(wait));
      return 0;
    }

    const resolvedChild = wait.child.sessionKey;
    const emitWaitItem = (item: { event?: string; summary: string; bodyRef?: string }) => {
      if (a.values.json) print(item);
      else {
        console.log(item.summary);
        if (item.bodyRef) console.log(`Full reply: aio items --original ${item.bodyRef}`);
      }
      if (item.event === 'needs_you') return 10;
      if (item.event === 'failed') return 1;
      return 0;
    };

    if (wait.state === 'done') {
      const immediate = await client.listenNext(waitReceiptQuery(self, wait, 0));
      if (immediate.items.length > 0) return emitWaitItem(immediate.items[0]!);
      if (a.values.json) print({ child: resolvedChild, wait: wait.id, state: 'done' });
      else console.log(`${resolvedChild} done`);
      return 0;
    }

    const listeners = await client.listenList({ target: self }).catch(() => undefined);
    const conflictingPush = listeners?.listeners.find(
      (l) => l.state === 'active' && l.kinds.includes('session') && (l.channel.via === 'input' || l.channel.via === 'line'),
    );
    if (conflictingPush) {
      console.error(`aio wait: note — active ${conflictingPush.channel.via} listener ${conflictingPush.id} on ${self} receives session wakeups first`);
    }

    const deadline = o.timeoutMs !== undefined ? Date.now() + o.timeoutMs : undefined;
    for (;;) {
      const left = deadline !== undefined ? deadline - Date.now() : EXEC_RPC_LIMITS.maxPollWaitMs;
      if (left <= 0) {
        console.error(`aio wait: nothing from ${resolvedChild} within ${o.limit}`);
        if (a.values.json) print({ child: resolvedChild, wait: wait.id, status: 'timeout' });
        return 124;
      }
      const chunk = await client.listenNext(waitReceiptQuery(self, wait, Math.min(left, EXEC_RPC_LIMITS.maxPollWaitMs)));
      if (chunk.items.length > 0) return emitWaitItem(chunk.items[0]!);
      const now = (await client.waitList({ child: resolvedChild, waiter: self })).find((w) => w.id === wait.id);
      if (now?.state === 'done') {
        if (a.values.json) print({ child: resolvedChild, wait: wait.id, state: 'done' });
        else console.log(`${resolvedChild} done`);
        return 0;
      }
      if (now === undefined || now.state === 'stopped') {
        console.error(`aio wait: wait ${wait.id} was ${now ? 'stopped (aio wait resume ' + wait.id + ')' : 'removed'}`);
        return 1;
      }
    }
  } catch (e) {
    if (e instanceof CommandError) return emitCliError(a, e);
    throw e;
  }
}

function emitCliError(a: { values: Record<string, unknown> }, e: CommandError, codeOverride?: number): number {
  const code = codeOverride ?? exitCodeFor(e);
  if (a.values.json) {
    print({ ok: false, error: { code: e.code, message: e.message, retryable: e.retryable ?? (code === 75), ...(e.detail ? { detail: e.detail } : {}) } });
  }
  console.error(`${e.code}: ${e.message}`);
  return code;
}

/** Parse `--for tell,session,timer,...` into validated ListenKind[]. */
function parseListenKinds(raw: string): ListenKind[] {
  const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) throw new ConfigError(`--for takes one or more of ${LISTEN_KINDS.join(', ')}`);
  const allowed = new Set<string>(LISTEN_KINDS);
  const bad = parts.find((p) => !allowed.has(p));
  if (bad !== undefined) throw new ConfigError(`unknown --for kind ${JSON.stringify(bad)} (allowed: ${LISTEN_KINDS.join(', ')})`);
  return [...new Set(parts)] as ListenKind[];
}

function listenErrorExit(e: CommandError, a?: CliArgs): number {
  const code = (() => {
    if (e.retryable === true) return 75;
    if (e.code === 'invalid_frame' || e.code === 'no_waits' || e.code === 'ambiguous_host' || e.code === 'ambiguous_executor' || e.code === 'unsupported') return 69;
    if (e.code === 'unauthorized' || e.code === 'forbidden' || e.code === 'shared_session' || e.code === 'self_resolution_forbidden' || e.code === 'hosted' || e.code === 'unproven') return 77;
    if (e.code === 'loop_guard' || e.code === 'rate_limited' || e.code === 'limit' || e.code === 'queue_full' || e.code === 'host_unreachable' || e.code === 'link_dropped' || e.code === 'executor_disconnected' || e.code === 'timeout' || e.code === 'busy') return 75;
    if (
      e.code === 'self' ||
      e.code === 'no_waiter' ||
      e.code === 'bad_request' ||
      e.code === 'self_wake_limit' ||
      e.code === 'profile_mismatch' ||
      e.code === 'expired' ||
      e.code === 'ambiguous' ||
      e.code === 'consent_required' ||
      e.code === 'consent_invalid' ||
      e.code === 'consent_expired' ||
      e.code === 'consent_not_echoed' ||
      e.code === 'not_yet' ||
      e.code === 'wait_cycle' ||
      e.code === 'not_answerable' ||
      e.code === 'pane_required' ||
      e.code === 'unbound' ||
      e.code === 'handoff_required' ||
      e.code === 'children_running' ||
      e.code === 'unknown_recipient' ||
      e.code === 'already_retiring' ||
      e.code === 'archived'
    ) {
      return 65;
    }
    return 1;
  })();
  if (a?.values.json) {
    print({ ok: false, error: { code: e.code, message: e.message, retryable: e.retryable ?? (code === 75), ...(e.detail ? { detail: e.detail } : {}) } });
  }
  console.error(`${e.code}: ${e.message}`);
  return code;
}

/**
 * `aio tell <target> <line…> [--urgent | --quiet] [--topic <id>] [--body <text>] [--from <session>] [--id <id>] [--kind problem] [--json]`
 * Fire-and-forget notice (`expect: "none"`). Never requires a waiter. `--kind`: a letter to the owner's kind.
 */
async function tellCmd(a: CliArgs): Promise<number> {
  const [target, ...words] = a.rest;
  const line = words.join(' ').trim();
  if (a.values.quiet && (a.values.urgent || !target?.startsWith('reply:li_'))) throw new ConfigError('--quiet requires a reply target without --urgent');
  if (!target || !target.trim() || !line) throw new ConfigError('usage: aio tell <target> <line…> [--urgent | --quiet] [--topic <id>] [--body <text>] [--from <session>] [--id <id>] [--kind problem] [--json]');
  const letterKind = str(a, 'kind');
  if (letterKind !== undefined) {
    if (!(LETTER_KINDS as readonly string[]).includes(letterKind)) {
      throw new ConfigError(`aio tell: --kind must be one of ${LETTER_KINDS.join(', ')}`);
    }
    if (target !== 'owner') throw new ConfigError('aio tell: --kind is for a letter to the owner (aio tell owner --kind problem "<line>")');
  }
  const hopStr = str(a, 'hop');
  const hop = hopStr !== undefined ? Number(hopStr) : undefined;
  if (hop !== undefined && (!Number.isInteger(hop) || hop < 0)) throw new ConfigError('--hop must be a non-negative integer');
  let client: LocalClient;
  try {
    client = await connectReach(a);
  } catch (e) {
    if (e instanceof CommandError) return listenErrorExit(e, a);
    throw e;
  }
  try {
    const r = await client.tell({
      target,
      line,
      ...(str(a, 'body') !== undefined ? { body: str(a, 'body')! } : {}),
      ...(str(a, 'from') !== undefined ? { from: str(a, 'from')! } : {}),
      ...(str(a, 'id') !== undefined ? { clientId: str(a, 'id')! } : {}),
      ...(hop !== undefined ? { hop } : {}),
      ...(a.values.urgent ? { urgent: true } : {}),
      ...(a.values.quiet ? { expect: 'quiet' } : {}),
      ...(str(a, 'topic') !== undefined ? { topic: str(a, 'topic')! } : {}),
      ...(letterKind !== undefined ? { kind: letterKind as LetterKind } : {}),
    });
    if (a.values.json) print(r);
    else {
      const notice = unheldRoleNotice('tell', r);
      const extra = r.reason === 'quiet' ? ' (quiet)' : r.channel ? ` via ${r.channel}` : r.queued !== undefined ? ` (${r.queued} queued)` : !notice && r.reason ? ` (${r.reason})` : '';
      console.log(`${r.delivery}${r.itemId ? ` ${r.itemId}` : ''}${extra}`);
      if (notice) console.error(notice);
    }
    return r.delivery === 'unknown_recipient' ? 65 : 0;
  } catch (e) {
    if (e instanceof CommandError) return listenErrorExit(e, a);
    throw e;
  } finally {
    client.close();
  }
}

/**
 * `aio retire <line…> [--to <session|owner>] [--handoff <pointer>] [--timeout <dur>] [--session <key>] [--json]`
 * (feature `session.retire`, INVARIANTS PL-13): settle the handoff, then archive the session and close its tab.
 */
async function retireCmd(a: CliArgs): Promise<number> {
  const line = a.rest.join(' ').trim();
  if (!line) throw new ConfigError('usage: aio retire <line…> [--done | --park "<what it waits for>" [--waits-on owner|event]] [--to <session|owner>] [--handoff <pointer>] [--timeout <dur>] [--session <key>] [--json]');
  let fields: ReturnType<typeof retireParkFields>;
  try {
    fields = retireParkFields({ done: a.values.done === true, park: str(a, 'park'), waitsOn: str(a, 'waits-on'), handoff: str(a, 'handoff') });
  } catch (e) {
    throw new ConfigError(`aio retire: ${(e as Error).message}`);
  }
  const timeout = str(a, 'timeout');
  const timeoutMs = timeout !== undefined ? parseDuration(timeout) : undefined;
  let client: LocalClient;
  try {
    client = await connectReach(a);
  } catch (e) {
    if (e instanceof CommandError) return listenErrorExit(e, a);
    throw e;
  }
  try {
    const r = await client.retire({
      line,
      ...(str(a, 'session') !== undefined ? { sessionKey: str(a, 'session')! } : {}),
      ...(str(a, 'to') !== undefined ? { to: str(a, 'to')! } : {}),
      ...(str(a, 'handoff') !== undefined ? { handoff: str(a, 'handoff')! } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...fields,
    });
    if (a.values.json) print(r);
    else console.log(retireLine(r));
    return 0;
  } catch (e) {
    if (e instanceof CommandError) return listenErrorExit(e, a);
    throw e;
  } finally {
    client.close();
  }
}

/** One line saying what `aio retire` did (shared with the executor's `aio retire`). */
export const retireLine = retireAnswerLine;

/**
 * `aio ask <target> <line…> [--topic <id>] [--body <text>] [--from <session>] [--waiter <person|session>] [--id <id>] [--json]`
 * Request expecting a reply (`expect: "reply"`). Requires a waiter (`no_waiter` otherwise).
 */
async function askCmd(a: CliArgs): Promise<number> {
  const [target, ...words] = a.rest;
  const line = words.join(' ').trim();
  if (!target || !target.trim() || !line) throw new ConfigError('usage: aio ask <target> <line…> [--topic <id>] [--body <text>] [--from <session>] [--waiter <person|session>] [--id <id>] [--json]');
  const hopStr = str(a, 'hop');
  const hop = hopStr !== undefined ? Number(hopStr) : undefined;
  if (hop !== undefined && (!Number.isInteger(hop) || hop < 0)) throw new ConfigError('--hop must be a non-negative integer');
  const waiterRaw = str(a, 'waiter');
  let client: LocalClient;
  try {
    client = await connectReach(a);
  } catch (e) {
    if (e instanceof CommandError) return listenErrorExit(e, a);
    throw e;
  }
  try {
    let waiter: Waiter | undefined;
    if (waiterRaw !== undefined) {
      if (waiterRaw === 'me') {
        if (client.isSessionTokenMode) {
          const w = await client.whoami();
          if (!w.session) throw new CommandError('unauthorized', 'session token required', undefined, false);
          waiter = { session: w.session };
        } else {
          waiter = { person: await whoAmI(client), route: 'none' };
        }
      } else if (waiterRaw.startsWith('person:')) waiter = { person: waiterRaw.slice('person:'.length), route: 'none' };
      else if (waiterRaw.startsWith('session:')) waiter = { session: waiterRaw.slice('session:'.length) };
      else waiter = { session: waiterRaw };
    }
    const r = await client.ask({
      ...(str(a, 'topic') !== undefined ? { topic: str(a, 'topic')! } : {}),
      target,
      line,
      ...(str(a, 'body') !== undefined ? { body: str(a, 'body')! } : {}),
      ...(str(a, 'from') !== undefined ? { from: str(a, 'from')! } : {}),
      ...(str(a, 'id') !== undefined ? { clientId: str(a, 'id')! } : {}),
      ...(hop !== undefined ? { hop } : {}),
      ...(waiter ? { waiter } : {}),
    });
    if (a.values.json) print(r);
    else {
      const notice = unheldRoleNotice('ask', r);
      const extra = r.channel ? ` via ${r.channel}` : r.queued !== undefined ? ` (${r.queued} queued)` : !notice && r.reason ? ` (${r.reason})` : '';
      console.log(`${r.delivery}${r.requestId ? ` ${r.requestId}` : ''}${extra}`);
      if (notice) console.error(notice);
    }
    return r.delivery === 'unknown_recipient' ? 65 : 0;
  } catch (e) {
    if (e instanceof CommandError) return listenErrorExit(e, a);
    throw e;
  } finally {
    client.close();
  }
}

/** Resolve `--target` or `--session` or fall back to session token identity (`whoami`) or local config session. */
async function listenTargetOf(a: CliArgs, client: LocalClient, positional?: string): Promise<string> {
  const explicit = positional ?? str(a, 'target') ?? str(a, 'session');
  if (explicit !== undefined) return explicit;
  if (client.isSessionTokenMode) {
    const w = await client.whoami();
    if (!w.session) throw new CommandError('unauthorized', 'session token required', undefined, false);
    return w.session;
  }
  return await sessionOf(a);
}

/** `aio whoami [--json]` */
async function whoamiCmd(a: CliArgs): Promise<number> {
  if (a.rest.length) throw new ConfigError('usage: aio whoami [--json]');
  let client: LocalClient;
  try {
    client = await connectReach(a);
  } catch (e) {
    if (e instanceof CommandError) return emitCliError(a, e);
    throw e;
  }
  try {
    const w = await client.whoami();
    if (a.values.json) print(w);
    else console.log(formatWhoamiLine(w));
    return 0;
  } catch (e) {
    if (e instanceof CommandError) return emitCliError(a, e);
    throw e;
  } finally {
    client.close();
  }
}

/** `aio agents [--json]` */
async function agentsCmd(a: CliArgs): Promise<number> {
  if (a.rest.length) throw new ConfigError('usage: aio agents [--json]');
  let client: LocalClient;
  try {
    client = await connectReach(a);
  } catch (e) {
    if (e instanceof CommandError) return listenErrorExit(e, a);
    throw e;
  }
  try {
    const ans = await client.agentsList();
    if (a.values.json) print(ans);
    else {
      for (const line of formatAgentsListLines(ans)) console.log(line);
    }
    return 0;
  } catch (e) {
    if (e instanceof CommandError) return listenErrorExit(e, a);
    throw e;
  } finally {
    client.close();
  }
}

/**
 * `aio listen --summary`, `aio listen --once --for tell [--topic <id>]`, `aio listen --once --item <id>`
 * `aio listen add|status|stop|hold|next|wait|consent|timer …`
 */
async function listenCmd(a: CliArgs): Promise<number> {
  const [sub, ...rest] = a.rest;
  // Shortcut: `aio listen --once` or `aio listen` (no subcommand) behaves like `aio listen next`.
  const op = !sub || a.values.once === true ? 'next' : sub;
  const args = !sub ? rest : sub === 'next' ? rest : op === 'next' ? a.rest : rest;
  const topic = str(a, 'topic');
  if (topic !== undefined && (op !== 'next' && op !== 'wait' || str(a, 'item') !== undefined || str(a, 'child') !== undefined || !['tell', 'session'].includes(str(a, 'for') ?? 'tell'))) {
    throw new ConfigError('aio listen: --topic filters a batch of tells or session events');
  }
  if (a.values.summary && !validSummaryCursor(str(a, 'cursor'), a.values.latest === true)) throw new ConfigError('invalid summary cursor for this direction');
  if (!a.values.summary && (a.values.cursor !== undefined || a.values.limit !== undefined)) {
    throw new ConfigError('aio listen: --cursor and --limit are for --summary. Use --max to limit a pull.');
  }
  if (a.values.summary && (op !== 'next' || a.values.wait || a.values.timeout !== undefined || a.values.item !== undefined || a.values.child !== undefined || a.values.max !== undefined || (str(a, 'for') ?? 'tell') !== 'tell')) {
    throw new ConfigError('usage: aio listen --summary [--latest] [--target <key>] [--topic <id>] [--cursor <c>] [--limit <1..100>] [--json]');
  }
  let client: LocalClient;
  try {
    client = await connectReach(a);
  } catch (e) {
    if (e instanceof CommandError) return listenErrorExit(e, a);
    throw e;
  }
  try {
    switch (op) {
      case 'next': {
        const target = await listenTargetOf(a, client, args[0]);
        if (a.values.summary) {
          const r = await client.listenSummary({
            target,
            ...(a.values.latest ? { latest: true as const } : {}),
            ...(topic !== undefined ? { topic } : {}),
            ...(str(a, 'cursor') !== undefined ? { cursor: str(a, 'cursor')! } : {}),
            ...(str(a, 'limit') !== undefined ? { limit: Number(str(a, 'limit')) } : {}),
          });
          if (a.values.json) print(r);
          else for (const line of listenSummaryLines(r, args[0] ?? str(a, 'target') ?? str(a, 'session'), topic, str(a, 'cursor'))) console.log(line);
          return 0;
        }
        const timeoutRaw = str(a, 'timeout');
        const waitMs = timeoutRaw !== undefined ? parseDuration(timeoutRaw) : a.values.wait === true ? EXEC_RPC_LIMITS.maxPollWaitMs : 0;
        const maxRaw = str(a, 'max');
        const maxBatch = maxRaw !== undefined ? Number(maxRaw) : undefined;
        if (maxBatch !== undefined && (!Number.isInteger(maxBatch) || maxBatch < 1)) throw new ConfigError('--max must be a positive integer');
        const kinds = str(a, 'for') !== undefined ? parseListenKinds(str(a, 'for')!) : topic !== undefined ? ['tell' as const] : undefined;
        const child = str(a, 'child');
        const item = str(a, 'item');
        const once = a.values.once === true;
        const printItems = (r: ListenNextResult) => {
          if (a.values.json) print(r);
          else {
            for (const line of listenItemLines(r.items)) console.log(line);
            if (!r.items.length) console.error(r.timedOut ? 'timed out with no items' : 'no pending items');
          }
          return r.timedOut && r.items.length === 0 ? 124 : 0;
        };
        if (item !== undefined) {
          const result = await client.listenNext({ target, item });
          await expandClaimedItem(result.items[0], (page) => client.itemsList(page));
          return printItems(result);
        }
        if (client.isSessionTokenMode && waitMs > EXEC_RPC_LIMITS.maxPollWaitMs) {
          const deadline = Date.now() + waitMs;
          let last: ListenNextResult = { target, items: [], remaining: 0, timedOut: true };
          for (;;) {
            const left = deadline - Date.now();
            if (left <= 0) return printItems(last);
            last = await client.listenNext({
              target,
              waitMs: Math.min(left, EXEC_RPC_LIMITS.maxPollWaitMs),
              ...(once ? { once: true } : {}),
              ...(maxBatch !== undefined ? { maxBatch } : {}),
              ...(kinds ? { kinds } : {}),
              ...(topic !== undefined ? { topic } : {}),
              ...(child !== undefined ? { child } : {}),
            });
            if (last.items.length > 0) return printItems(last);
          }
        }
        const r = await client.listenNext({
          target,
          ...(waitMs > 0 ? { waitMs } : {}),
          ...(once ? { once: true } : {}),
          ...(maxBatch !== undefined ? { maxBatch } : {}),
          ...(kinds ? { kinds } : {}),
          ...(topic !== undefined ? { topic } : {}),
          ...(child !== undefined ? { child } : {}),
        });
        return printItems(r);
      }
      case 'wait': {
        const target = await listenTargetOf(a, client, args[0]);
        const timeoutRaw = str(a, 'timeout');
        const totalMs = timeoutRaw !== undefined ? parseDuration(timeoutRaw) : 30_000;
        const maxRaw = str(a, 'max');
        const maxBatch = maxRaw !== undefined ? Number(maxRaw) : undefined;
        if (maxBatch !== undefined && (!Number.isInteger(maxBatch) || maxBatch < 1)) throw new ConfigError('--max must be a positive integer');
        const kinds = str(a, 'for') !== undefined ? parseListenKinds(str(a, 'for')!) : topic !== undefined ? ['tell' as const] : undefined;
        const child = str(a, 'child');
        const deadline = Date.now() + totalMs;
        let lastResult: { target: string; items: unknown[]; remaining: number; timedOut?: boolean } = { target, items: [], remaining: 0, timedOut: true };
        for (;;) {
          const left = deadline - Date.now();
          if (left <= 0) {
            if (a.values.json) print(lastResult);
            else console.error('timed out with no items');
            return 124;
          }
          const r = await client.listenNext({
            target,
            waitMs: Math.min(left, 30_000),
            ...(maxBatch !== undefined ? { maxBatch } : {}),
            ...(kinds ? { kinds } : {}),
            ...(topic !== undefined ? { topic } : {}),
            ...(child !== undefined ? { child } : {}),
          });
          lastResult = r;
          if (r.items.length > 0) {
            if (a.values.json) print(r);
            else {
              for (const line of listenItemLines(r.items)) console.log(line);
            }
            return 0;
          }
        }
      }
      case 'add': {
        const target = await listenTargetOf(a, client, args[0]);
        const viaRaw = str(a, 'via') ?? 'queue';
        if (!(LISTEN_CHANNELS as readonly string[]).includes(viaRaw)) {
          throw new ConfigError(`--via must be one of ${LISTEN_CHANNELS.join(', ')}`);
        }
        const kinds = str(a, 'for') !== undefined ? parseListenKinds(str(a, 'for')!) : undefined;
        const childRaw = str(a, 'child');
        const children = childRaw !== undefined ? childRaw.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
        const ttlRaw = str(a, 'ttl');
        const ttlMinutes = ttlRaw !== undefined ? Math.max(1, Math.round(parseDuration(ttlRaw) / 60_000)) : undefined;
        const l = await client.listenAdd({
          target,
          channel: { via: viaRaw as ListenChannelVia },
          ...(kinds ? { kinds } : {}),
          ...(children?.length ? { children } : {}),
          ...(ttlMinutes !== undefined ? { ttlMinutes } : {}),
          ...(str(a, 'note') !== undefined ? { note: str(a, 'note')! } : {}),
          ...(str(a, 'id') !== undefined ? { clientId: str(a, 'id')! } : {}),
        });
        if (a.values.json) print(l);
        else console.log(`${l.id}\t${l.target}\t${l.channel.via}\t${l.kinds.join(',')}\t${l.state}`);
        return 0;
      }
      case 'status':
      case 'list':
      case 'ls': {
        const target = args[0] ?? str(a, 'target') ?? str(a, 'session');
        const r = await client.listenList({
          ...(target !== undefined ? { target } : {}),
          ...(a.values.all === true ? { includeEnded: true } : {}),
        });
        if (a.values.json) print(r);
        else {
          for (const l of r.listeners) {
            const pending = r.pendingByTarget[l.target] ?? 0;
            console.log(`${l.id}\t${l.state}\t${l.target}\t${l.channel.via}\t${l.kinds.join(',')}\tpending=${pending}`);
          }
          if (!r.listeners.length) console.error('no listeners');
        }
        return 0;
      }
      case 'hold': {
        // RF-24: a session holds what is addressed to it for a pull (`on`) or is woken with it as input (`off`).
        const [mode, pos] = args[0] === 'on' || args[0] === 'off' ? [args[0], args[1]] : [undefined, args[0]];
        const target = await listenTargetOf(a, client, pos);
        const h = await client.listenHold({ target, ...(mode !== undefined ? { hold: mode === 'on' } : {}) });
        if (a.values.json) print(h);
        else console.log(`${h.target}\t${h.hold ? 'held for a pull' : 'interactive wakes enabled, agent notices quiet'}\tpending=${h.pending}`);
        return 0;
      }
      case 'stop': {
        const id = args[0];
        if (!id) throw new ConfigError('usage: aio listen stop <listenerId>');
        const l = await client.listenStop({ listenerId: id });
        if (a.values.json) print(l);
        else console.log(`${l.id} ${l.state}`);
        return 0;
      }
      case 'consent': {
        const [cop, ctarget, code] = args;
        if (!cop || !['request', 'verify', 'revoke', 'status'].includes(cop)) {
          throw new ConfigError('usage: aio listen consent (request|status|revoke) <target> | verify <target> <code>');
        }
        const target = await listenTargetOf(a, client, ctarget);
        if (cop === 'verify' && !code) throw new ConfigError('usage: aio listen consent verify <target> <code>');
        const c = await client.listenConsent({
          target,
          op: cop as 'request' | 'verify' | 'revoke' | 'status',
          ...(code ? { code } : {}),
        });
        if (a.values.json) print(c);
        else if (c.state === 'pending' && c.code) {
          console.log(`echo this code inside ${c.target}'s pane within 60s, then run:\n  aio listen consent verify ${c.target} ${c.code}\ncode: ${c.code}`);
        } else {
          console.log(`${c.target}\t${c.state}${c.evidence ? `\t(${c.evidence})` : ''}`);
        }
        return 0;
      }
      case 'timer': {
        return await runTimerSubcommand(a, client, args, { listenAlias: true });
      }
      default:
        throw new ConfigError(`unknown listen subcommand ${JSON.stringify(op)} (add, status, stop, next, wait, consent, timer)`);
    }
  } catch (e) {
    if (e instanceof CommandError) return listenErrorExit(e, a);
    throw e;
  } finally {
    client.close();
  }
}

const STRICT_ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

/** Parse a single or compound duration like "90s", "10m", "2h", "1d", "1h30m", "500ms". */
function parseTimerDuration(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const partRe = /(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)/gi;
  let total = 0;
  let consumed = '';
  for (const m of trimmed.matchAll(partRe)) {
    consumed += m[0];
    const n = Number(m[1]);
    if (!Number.isFinite(n) || n < 0) return undefined;
    switch (m[2]!.toLowerCase()) {
      case 'ms':
        total += n;
        break;
      case 's':
        total += n * 1_000;
        break;
      case 'm':
        total += n * 60_000;
        break;
      case 'h':
        total += n * 3_600_000;
        break;
      case 'd':
        total += n * 86_400_000;
        break;
    }
  }
  if (!consumed || consumed.replace(/\s+/g, '') !== trimmed.replace(/\s+/g, '')) return undefined;
  const rounded = Math.round(total);
  return Number.isFinite(rounded) && rounded >= 0 ? rounded : undefined;
}

/** Parse a timer `--at` value (strict ISO-8601 string or non-negative Unix ms) into Unix ms. */
function parseAtTimestamp(raw: string): number {
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  if (STRICT_ISO_DATE_RE.test(trimmed)) {
    const ms = Date.parse(trimmed);
    if (Number.isFinite(ms)) return ms;
  }
  throw new ConfigError(`invalid timestamp ${JSON.stringify(raw)} (expected ISO-8601 like 2026-12-08T10:00:00Z or Unix ms)`);
}

/** Parse a positional `<delay|at>` value into `{ delayMs }` or `{ fireAt }`. */
function parseTimerWhen(raw: string): { delayMs: number } | { fireAt: number } {
  const trimmed = raw.trim();
  const dur = parseTimerDuration(trimmed);
  if (dur !== undefined) return { delayMs: dur };
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isFinite(n) && n >= 0) {
      return n >= 1_000_000_000_000 ? { fireAt: n } : { delayMs: n };
    }
  }
  if (STRICT_ISO_DATE_RE.test(trimmed)) {
    const ms = Date.parse(trimmed);
    if (Number.isFinite(ms)) return { fireAt: ms };
  }
  throw new ConfigError(`bad delay or timestamp ${JSON.stringify(raw)} (use e.g. 90s, 10m, 1h30m, 2h, 1d, or ISO-8601 timestamp)`);
}

function looksLikeTimerWhen(raw: string | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (parseTimerDuration(trimmed) !== undefined) return true;
  if (/^\d+$/.test(trimmed)) return Number.isFinite(Number(trimmed));
  if (STRICT_ISO_DATE_RE.test(trimmed) && Number.isFinite(Date.parse(trimmed))) return true;
  return false;
}

async function runTimerSubcommand(
  a: CliArgs,
  client: LocalClient,
  args: string[],
  opts: { listenAlias: boolean },
): Promise<number> {
  const [top, ...targs] = args;
  const prefix = opts.listenAlias ? 'aio listen timer' : 'aio timer';
  switch (top) {
    case 'set':
    case 'add': {
      const explicitTarget = str(a, 'target') ?? str(a, 'session');
      const atFlag = str(a, 'at');
      let ttarget: string | undefined = explicitTarget;
      let when: { delayMs: number } | { fireAt: number } | undefined;
      let noteWords: string[] = [];

      if (atFlag !== undefined) {
        when = { fireAt: parseAtTimestamp(atFlag) };
        if (opts.listenAlias && ttarget === undefined && !client.isSessionTokenMode && targs.length >= 2) {
          [ttarget, ...noteWords] = targs;
        } else {
          noteWords = targs;
        }
      } else if (opts.listenAlias && ttarget === undefined) {
        // Backward-compatible `aio listen timer add <target> <delay> <note…>`;
        // in session-token mode also allow omitting `<target>` when first arg is a delay/timestamp.
        if (client.isSessionTokenMode && looksLikeTimerWhen(targs[0])) {
          const [whenRaw, ...rest] = targs;
          if (whenRaw) when = parseTimerWhen(whenRaw);
          noteWords = rest;
        } else {
          const [posTarget, whenRaw, ...rest] = targs;
          ttarget = posTarget;
          if (whenRaw) when = parseTimerWhen(whenRaw);
          noteWords = rest;
        }
      } else {
        const [whenRaw, ...rest] = targs;
        if (whenRaw) when = parseTimerWhen(whenRaw);
        noteWords = rest;
      }

      const note = noteWords.join(' ').trim() || str(a, 'note') || '';
      if (!when || !note) {
        throw new ConfigError(
          opts.listenAlias
            ? 'usage: aio listen timer add <target> <delay> <note…>'
            : 'usage: aio timer set [--target <session>] [--at <iso>] [--id <clientId>] [--json] <delay|at> <note…>',
        );
      }

      if (ttarget === undefined && !client.isSessionTokenMode) {
        try {
          ttarget = await sessionOf(a);
        } catch {
          throw new ConfigError(`usage: ${prefix} ${top} --target <session> <delay|at> <note…>`);
        }
      }

      const t = await client.listenTimerAdd({
        ...(ttarget !== undefined ? { target: ttarget } : {}),
        ...when,
        note,
        ...(str(a, 'id') !== undefined ? { clientId: str(a, 'id')! } : {}),
      });
      if (a.values.json) print(t);
      else console.log(`${t.id}\t${t.target}\t${new Date(t.fireAt).toISOString()}\t${t.note}`);
      return 0;
    }
    case 'list':
    case 'ls': {
      const target = targs[0] ?? str(a, 'target') ?? str(a, 'session');
      const ts = await client.listenTimerList({
        ...(target !== undefined ? { target } : {}),
        ...(a.values.all === true ? { includeEnded: true } : {}),
      });
      if (a.values.json) print(ts);
      else {
        for (const t of ts) {
          const st = t.pauseReason ? `${t.state}(${t.pauseReason})` : t.state;
          console.log(`${t.id}\t${st}\t${t.target}\t${new Date(t.fireAt).toISOString()}\t${t.note}`);
        }
        if (!ts.length) console.error('no timers');
      }
      return 0;
    }
    case 'cancel':
    case 'rm': {
      const id = targs[0];
      if (!id) throw new ConfigError(`usage: ${prefix} cancel <timerId>`);
      const t = await client.listenTimerCancel({ timerId: id });
      if (a.values.json) print(t);
      else console.log(`${t.id} ${t.state}`);
      return 0;
    }
    case 'pause': {
      const id = targs[0];
      if (!id) throw new ConfigError(`usage: ${prefix} pause <timerId>`);
      const t = await client.listenTimerPause(id);
      if (a.values.json) print(t);
      else console.log(`${t.id} ${t.state}${t.pauseReason ? ` (${t.pauseReason})` : ''}`);
      return 0;
    }
    case 'resume': {
      const id = targs[0];
      if (!id) throw new ConfigError(`usage: ${prefix} resume <timerId>`);
      const t = await client.listenTimerResume(id);
      if (a.values.json) print(t);
      else console.log(`${t.id} ${t.state}`);
      return 0;
    }
    default:
      throw new ConfigError(`usage: ${prefix} (set|list|cancel|pause|resume) …`);
  }
}

/**
 * Primary agent/local timer CLI:
 * `aio timer set|add [--target <session>] [--at <iso>] [--id <clientId>] [--json] <delay|at> <note…>`
 * `aio timer list|ls [--target <session>] [--all] [--json]`
 * `aio timer cancel|rm|pause|resume <id> [--json]`
 */
async function timerCmd(a: CliArgs): Promise<number> {
  if (!a.rest.length) throw new ConfigError('usage: aio timer (set|list|cancel|pause|resume) …');
  let client: LocalClient;
  try {
    client = await connectReach(a);
  } catch (e) {
    if (e instanceof CommandError) return listenErrorExit(e, a);
    throw e;
  }
  try {
    return await runTimerSubcommand(a, client, a.rest, { listenAlias: false });
  } catch (e) {
    if (e instanceof CommandError) return listenErrorExit(e, a);
    throw e;
  } finally {
    client.close();
  }
}

/**
 * Owner unified overview and pause/resume/cancel command across all timers and schedules (feature `timers.wake`):
 * `aio timers [list] [--session <key>] [--all] [--json]`
 * `aio timers (pause|resume|cancel|remove|rm) <id> [--kind timer|schedule] [--json]`
 */
async function timersCmd(a: CliArgs): Promise<number> {
  const [sub = 'list', ...args] = a.rest;
  let client: LocalClient;
  try {
    client = await hostClient(a);
  } catch (e) {
    if (e instanceof CommandError) return listenErrorExit(e, a);
    throw e;
  }
  try {
    switch (sub) {
      case 'list':
      case 'ls': {
        if (args.length) throw new ConfigError('usage: aio timers [list] [--session <key>] [--all] [--json]');
        const sessionKey = str(a, 'session') ?? str(a, 'target');
        const r = await client.timersList({
          ...(sessionKey !== undefined ? { sessionKey } : {}),
          ...(a.values.all === true ? { includeEnded: true } : {}),
        });
        if (a.values.json) {
          print(r);
          return 0;
        }
        type Row = {
          group: number; // 0 = active/armed, 1 = paused, 2 = ended
          dueAt: number;
          kind: 'timer' | 'schedule';
          id: string;
          target: string;
          state: string;
          due: string;
          by: string;
          text: string;
        };
        const rows: Row[] = [];
        for (const t of r.timers) {
          const extras: string[] = [];
          if (t.pauseReason) extras.push(`pauseReason=${t.pauseReason}`);
          if (t.deliveryError) extras.push(`error=${t.deliveryError}`);
          rows.push({
            group: t.state === 'armed' ? 0 : t.state === 'paused' ? 1 : 2,
            dueAt: t.fireAt,
            kind: 'timer',
            id: t.id,
            target: t.target,
            state: t.state,
            due: new Date(t.fireAt).toISOString(),
            by: t.madeBy,
            text: extras.length ? `${t.note} (${extras.join(', ')})` : t.note,
          });
        }
        for (const s of r.schedules) {
          const extras: string[] = [];
          if (s.pauseReason) extras.push(`pauseReason=${s.pauseReason}`);
          if (s.lastFailure) extras.push(`lastFailure=${s.lastFailure.reason}`);
          const target = s.target?.sessionKey ?? (s.route ? `${s.route.channel}:${s.route.account}:${s.route.conversationId}` : s.action);
          rows.push({
            group: s.paused ? 1 : 0,
            dueAt: s.nextAt ?? Number.POSITIVE_INFINITY,
            kind: 'schedule',
            id: s.id,
            target,
            state: s.paused ? 'paused' : 'active',
            due: s.nextAt === null ? 'never' : new Date(s.nextAt).toISOString(),
            by: s.createdBy,
            text: extras.length ? `${s.text} (${extras.join(', ')})` : s.text,
          });
        }
        rows.sort((x, y) => x.group - y.group || x.dueAt - y.dueAt || x.id.localeCompare(y.id));
        if (!rows.length) {
          console.error('no timers or schedules');
          return 0;
        }
        console.log('KIND\tID\tTARGET\tSTATE\tDUE\tBY\tTEXT');
        for (const row of rows) {
          console.log(`${row.kind}\t${row.id}\t${row.target}\t${row.state}\t${row.due}\t${row.by}\t${row.text}`);
        }
        return 0;
      }
      case 'pause':
      case 'resume':
      case 'cancel':
      case 'remove':
      case 'rm': {
        const id = args[0];
        if (!id || args.length > 1) throw new ConfigError(`usage: aio timers ${sub} <id> [--kind timer|schedule] [--json]`);
        const rawKind = str(a, 'kind');
        if (rawKind !== undefined && rawKind !== 'timer' && rawKind !== 'schedule') {
          throw new ConfigError('--kind must be timer or schedule');
        }
        let kind: 'timer' | 'schedule';
        if (rawKind === 'timer' || rawKind === 'schedule') {
          kind = rawKind;
        } else {
          const listed = await client.timersList();
          const hasTimer = listed.timers.some((t) => t.id === id);
          const hasSchedule = listed.schedules.some((s) => s.id === id);
          if (hasTimer && hasSchedule) {
            throw new CommandError(
              'ambiguous',
              `id ${JSON.stringify(id)} matches both a timer and a schedule; pass --kind timer or --kind schedule`,
              undefined,
              false,
            );
          }
          if (!hasTimer && !hasSchedule) {
            throw new CommandError('not_found', `no timer or schedule ${JSON.stringify(id)}`, undefined, false);
          }
          kind = hasTimer ? 'timer' : 'schedule';
        }
        if (kind === 'timer') {
          const r = sub === 'pause' ? await client.timerPause(id) : sub === 'resume' ? await client.timerResume(id) : await client.timerCancel(id);
          if (a.values.json) print(r);
          else console.log(`timer\t${r.timer.id}\t${r.timer.state}`);
          return 0;
        }
        if (sub === 'pause') {
          const r = await client.schedulePause(id);
          if (a.values.json) print(r);
          else console.log(`schedule\t${r.schedule.id}\tpaused`);
          return 0;
        }
        if (sub === 'resume') {
          const r = await client.scheduleResume(id);
          if (a.values.json) print(r);
          else console.log(`schedule\t${r.schedule.id}\tactive`);
          return 0;
        }
        const r = await client.scheduleRemove(id);
        if (a.values.json) print(r);
        else console.log(`schedule\t${r.scheduleId}\t${r.removed ? 'removed' : 'not_found'}`);
        return r.removed ? 0 : 1;
      }
      default:
        throw new ConfigError(`unknown timers subcommand ${JSON.stringify(sub)} (list, pause, resume, cancel)`);
    }
  } catch (e) {
    if (e instanceof CommandError) return listenErrorExit(e, a);
    throw e;
  } finally {
    client.close();
  }
}

/**
 * `aio dispatched [--by <session>] [--of <session>] [--orphaned] [--active] [--limit <n>] [--json]`
 * (feature `dispatches`, docs/HOSTS.md §4.37, INVARIANTS EX-9).
 */
async function dispatchedCmd(a: CliArgs): Promise<number> {
  if (a.rest.length) throw new ConfigError('usage: aio dispatched [--by <session>] [--of <session>] [--orphaned] [--active] [--limit <n>] [--json]');
  const rawLimit = str(a, 'limit');
  const limit = rawLimit !== undefined ? Number(rawLimit) : undefined;
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > DISPATCH_LIMIT_MAX)) {
    throw new ConfigError(`aio dispatched: --limit must be 1 to ${DISPATCH_LIMIT_MAX}`);
  }
  const q: DispatchedQuery = {
    ...(str(a, 'by') !== undefined ? { by: str(a, 'by')! } : {}),
    ...(str(a, 'of') !== undefined ? { of: str(a, 'of')! } : {}),
    ...(a.values.orphaned === true ? { orphaned: true } : {}),
    ...(a.values.active === true ? { active: true } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
  const client = await LocalClient.connect(await socketOf(a));
  try {
    let ans;
    try {
      ans = await client.dispatched(q);
    } catch (e) {
      if (e instanceof CommandError && (e.code === 'invalid_frame' || e.code === 'unsupported')) {
        const feats = await client.features().catch(() => [] as string[]);
        if (!feats.includes('dispatches')) {
          console.error('aio dispatched: this daemon is older: it has no dispatches (upgrade it)');
          return 69;
        }
      }
      if (e instanceof CommandError && e.code === 'forbidden') {
        console.error(`aio dispatched: ${e.message}`);
        return 77;
      }
      throw e;
    }
    if (a.values.json) {
      print(ans);
      return 0;
    }
    if (!ans.dispatches.length) {
      console.error('no dispatches');
      return 0;
    }
    for (const line of formatDispatchesTable(ans.dispatches)) console.log(line);
    return 0;
  } finally {
    client.close();
  }
}

function formatDispatchWaiter(w: DispatchRecord['waiter']): string {
  if (w === null) return 'nobody';
  if ('session' in w) return `session:${w.session}`;
  return w.route !== undefined ? `person:${w.person} (${w.route})` : `person:${w.person}`;
}

function formatDispatchesTable(rows: DispatchRecord[]): string[] {
  const cells = rows.map((d) => [
    d.id,
    d.kind,
    d.state,
    d.by.sessionKey ?? d.parent ?? d.by.principal ?? '-',
    d.target.sessionKey,
    formatDispatchWaiter(d.waiter),
    d.outcome
      ? `${d.outcome.status}${d.outcome.exitCode !== undefined ? ` (exit ${d.outcome.exitCode})` : ''}${d.outcome.error ? `: ${d.outcome.error}` : ''}`
      : (d.target.label ?? '-'),
  ]);
  const headers = ['ID', 'KIND', 'STATE', 'BY', 'TARGET', 'WAITER', 'OUTCOME'];
  const all = [headers, ...cells];
  const widths = headers.map((_, i) => Math.max(...all.map((r) => r[i]!.length)));
  return all.map((r) => r.map((c, i) => (i === widths.length - 1 ? c : c.padEnd(widths[i]!))).join('  '));
}

/**
 * `aio answer <child> <requestId> (--allow | --deny [why] | --choose 1[,2] | --text …)`: resolve a
 * child's open request as the local person (the `resolve` command `aio attach`'s /approve and /deny
 * send). The lane checks who may answer (RQ-1): a request the policy, or the waits step, asked of you.
 */
async function answerCmd(a: CliArgs): Promise<number> {
  const [first, requestId, ...why] = a.rest;
  const sessionTokenMode = Boolean(sessionTokenFromEnv());
  const usage = sessionTokenMode
    ? 'usage: aio answer <session key> <request id> [--turn <turn id>] (--allow | --deny [why] | --choose 1[,2] | --text <answer> | --pass-on) [--note <text>] [--json]'
    : 'usage: aio answer <session key | run id> <request id> [--turn <turn id>] (--allow [--always] | --always | --deny [why] | --choose 1[,2] | --text <answer>) [--note <text>] [--json]';
  if (!first || !requestId) throw new ConfigError(usage);
  let expectedTurnId = str(a, 'turn');
  const choose = str(a, 'choose');
  const text = str(a, 'text');
  const note = str(a, 'note');
  if (note !== undefined && note.length > 1000) {
    return emitCliError(a, new CommandError('bad_request', '--note must be at most 1000 characters'), 65);
  }
  const passOn = a.values['pass-on'] === true;
  // --always: allow for the rest of the session (`allow_session`, /approve <id> always in aio attach); alone or with --allow.
  const always = a.values.always === true;
  if (!sessionTokenMode && passOn) {
    return emitCliError(a, new CommandError('bad_request', `${usage}: --pass-on is only available to delegated agent sessions`), 65);
  }
  if (sessionTokenMode && always) {
    return emitCliError(a, new CommandError('decision_not_allowed', 'delegate agents cannot use --always (allow_session is forbidden)'), 65);
  }
  const allow = a.values.allow === true || always;
  const given = [allow, a.values.deny === true, choose !== undefined, text !== undefined, passOn].filter(Boolean).length;
  if (given !== 1) {
    throw new ConfigError(
      sessionTokenMode
        ? `${usage}: give exactly one of --allow, --deny, --choose, --text, --pass-on`
        : `${usage}: give exactly one of --allow (--always), --deny, --choose, --text`,
    );
  }
  if (why.length && a.values.deny !== true) throw new ConfigError(usage);
  let client: LocalClient;
  try {
    client = await connectReach(a);
  } catch (e) {
    if (e instanceof CommandError) {
      if (e.code === 'unauthorized' || e.code === 'forbidden' || e.code === 'unproven' || e.code === 'hosted') {
        return emitCliError(a, e, 77);
      }
      return emitCliError(a, e);
    }
    throw e;
  }
  try {
    if (client.isSessionTokenMode) {
      let resolveCmd:
        | { type: 'resolve'; sessionKey: string; requestId: string; passOn: true; note?: string }
        | { type: 'resolve'; sessionKey: string; requestId: string; decision: Decision; note?: string };
      if (passOn) {
        resolveCmd = {
          type: 'resolve',
          sessionKey: first,
          requestId,
          passOn: true,
          ...(note !== undefined ? { note } : {}),
        };
      } else {
        let decision: Decision;
        if (allow) decision = { kind: 'allow_once' };
        else if (a.values.deny === true) decision = { kind: 'deny', ...(why.length ? { message: why.join(' ') } : {}) };
        else if (choose !== undefined) decision = { kind: 'answer', answers: { '*choose': choose } };
        else {
          const rawText = text!;
          if (rawText.trim().startsWith('{')) {
            try {
              const parsed = JSON.parse(rawText) as unknown;
              if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                throw new ConfigError('aio answer: --text JSON must be an object keyed by question id');
              }
              decision = { kind: 'answer', answers: parsed as Record<string, string | string[]> };
            } catch (e) {
              if (e instanceof ConfigError) throw e;
              throw new ConfigError('aio answer: --text must be plain text or a JSON object');
            }
          } else {
            decision = { kind: 'answer', answers: { '*': rawText } };
          }
        }
        resolveCmd = {
          type: 'resolve',
          sessionKey: first,
          requestId,
          decision,
          ...(note !== undefined ? { note } : {}),
        };
      }
      try {
        const res = await client.command<{
          ok?: boolean;
          action?: string;
          sessionKey?: string;
          requestId?: string;
          settled?: boolean;
          escalated?: boolean;
        }>({ ...resolveCmd, ...(expectedTurnId ? { expectedTurnId } : {}) });
        if (a.values.json) print(res);
        else console.log(`${res.action ?? (passOn ? 'pass_on' : 'answer')}\t${res.sessionKey ?? first}\t${res.requestId ?? requestId}`);
        return 0;
      } catch (e) {
        if (!(e instanceof CommandError)) throw e;
        if (e.code === 'forbidden' || e.code === 'unauthorized' || e.code === 'self_resolution_forbidden') {
          return emitCliError(a, e, 77);
        }
        if (
          e.code === 'grant_expired' ||
          e.code === 'out_of_rule_scope' ||
          e.code === 'out_of_appointment_scope' ||
          e.code === 'decision_not_allowed' ||
          e.code === 'high_risk_human_only' ||
          e.code === 'bad_request' ||
          e.code === 'request_expired'
        ) {
          return emitCliError(a, e, 65);
        }
        return emitCliError(a, e);
      }
    }

    let child: string | undefined;
    try {
      const keys = new Set((await client.sessions({ archived: 'include' })).map((x) => x.sessionKey));
      child = keys.has(first) ? first : keys.has(`run:${first}`) ? `run:${first}` : undefined;
    } catch (e) {
      if (e instanceof CommandError) return emitCliError(a, e);
      throw e;
    }
    if (child === undefined) throw new ConfigError(`aio answer: no session or run ${JSON.stringify(first)} (aio sessions lists them)`);
    let decision: Decision;
    if (allow) decision = always ? { kind: 'allow_session' } : { kind: 'allow_once' };
    else if (a.values.deny === true) decision = { kind: 'deny', ...(why.length ? { message: why.join(' ') } : {}) };
    else {
      const reqState = await openRequest(client, child, requestId);
      expectedTurnId ??= reqState.lastTurnId;
      const req = reqState.open;
      if (!req) {
        if (reqState.lastResolvedReason === 'expired_parked' || reqState.lastResolvedReason === 'expired_unparkable') {
          const parkedList = await client.requestsList({ sessionKey: child, includeParked: true }).catch(() => undefined);
          const parkedHit =
            parkedList?.parked?.find(
              (p) => p.requestId === requestId && (reqState.lastTurnId === undefined || p.turnId === reqState.lastTurnId),
            ) ?? parkedList?.parked?.find((p) => p.requestId === requestId);
          const resumeHint =
            parkedHit?.resumeHint ??
            (child.startsWith('run:')
              ? 'This task run timed out waiting for a response and cannot be resumed in place. Start a new run to try again.'
              : reqState.lastResolvedReason === 'expired_unparkable'
                ? 'Request expired and the session was closed. Send a new message to continue.'
                : reqState.lastOpenedTitle
                  ? `Request "${reqState.lastOpenedTitle}" expired unanswered and the turn was parked. Send a message in this conversation to resume.`
                  : 'Request expired unanswered and the turn was parked. Send a message in this conversation to resume.');
          if (a.values.json) {
            print({ ok: false, code: 'request_expired', message: resumeHint, resumeHint });
          } else {
            console.error(`aio answer: request expired: ${resumeHint}`);
          }
          return 65;
        }
        console.error(`aio answer: ${child} has no open request ${requestId} (answered already, or not asked)`);
        return 1;
      }
      const answers = choose !== undefined ? chosen(req, choose) : typed(req, text!);
      if (typeof answers === 'string') throw new ConfigError(`aio answer: ${answers}`);
      decision = { kind: 'answer', answers };
    }
    try {
      await client.command({
        type: 'resolve',
        sessionKey: child,
        requestId,
        decision,
        ...(expectedTurnId ? { expectedTurnId } : {}),
        ...(note !== undefined ? { note } : {}),
      });
    } catch (e) {
      if (e instanceof CommandError) {
        if (e.code === 'request_expired') {
          const rawMsg = e.message.startsWith(`${e.code}: `) ? e.message.slice(e.code.length + 2) : e.message;
          if (a.values.json) {
            print({ ok: false, code: 'request_expired', message: rawMsg, resumeHint: rawMsg });
          } else {
            console.error(`aio answer: request expired: ${rawMsg}`);
          }
          return 65;
        }
        if (e.code === 'forbidden' || e.code === 'unauthorized' || e.code === 'self_resolution_forbidden') {
          return emitCliError(a, e, 77);
        }
        if (
          e.code === 'grant_expired' ||
          e.code === 'out_of_rule_scope' ||
          e.code === 'out_of_appointment_scope' ||
          e.code === 'decision_not_allowed' ||
          e.code === 'high_risk_human_only'
        ) {
          return emitCliError(a, e, 65);
        }
        console.error(`aio answer: not answered: ${e.code}${e.message && e.message !== e.code ? ` (${e.message})` : ''}`);
        return 1;
      }
      throw e;
    }
    if (a.values.json) print({ sessionKey: child, requestId, decision: decision.kind, answered: true, ...(note !== undefined ? { note } : {}) });
    console.error(`answered ${requestId} in ${child}`);
    return 0;
  } finally {
    client.close();
  }
}

type AnswerPrompt = Pick<BodyOf<'request.opened'>, 'questions' | 'title'>;

/** Prefer the current request. Only read the log for older daemons and late answers
 * where the last resolution determines whether this id expired or was reused. */
async function openRequest(
  c: LocalClient,
  sessionKey: string,
  requestId: string,
): Promise<{ open?: AnswerPrompt; lastResolvedReason?: string; lastOpenedTitle?: string; lastTurnId?: string }> {
  const current = await c.requestsList({ sessionKey }).catch(() => undefined);
  const open = current?.requests.find((q) => q.requestId === requestId);
  if (open) return { open, lastTurnId: open.turnId };
  const sub = await c.subscribe({ sessionKey, tier: 'full', fromSeq: 0 });
  let found: BodyOf<'request.opened'> | undefined;
  let lastResolvedReason: string | undefined;
  let lastOpenedTitle: string | undefined;
  let lastTurnId: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (sub.head === 0) return {};
    const it = sub[Symbol.asyncIterator]();
    const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), 5000)));
    for (;;) {
      const next = await Promise.race([it.next(), late]);
      if (!next || next.done) break;
      const e = next.value;
      if (e.body.t === 'request.opened' && e.body.requestId === requestId) {
        found = e.body;
        lastOpenedTitle = e.body.title;
        lastTurnId = e.turnId;
        lastResolvedReason = undefined;
      }
      if (e.body.t === 'request.resolved' && e.body.requestId === requestId) {
        found = undefined;
        lastResolvedReason = e.body.reason;
        if (e.turnId !== undefined) lastTurnId = e.turnId;
      }
      if (e.seq >= sub.head) break;
    }
  } finally {
    if (timer) clearTimeout(timer);
    await sub.close();
  }
  return {
    ...(found !== undefined ? { open: found } : {}),
    ...(lastResolvedReason !== undefined ? { lastResolvedReason } : {}),
    ...(lastOpenedTitle !== undefined ? { lastOpenedTitle } : {}),
    ...(lastTurnId !== undefined ? { lastTurnId } : {}),
  };
}

const questionsOf = (req: AnswerPrompt) => (req.questions?.length ? req.questions : [{ id: '0', text: req.title }]);

/** `--choose 1,2` (one question) or `1;2,3` (one group per question): the options' labels, as numbered. */
function chosen(req: AnswerPrompt, s: string): Record<string, string | string[]> | string {
  const qs = questionsOf(req);
  const groups = s.split(';').map((g) => g.split(',').map((x) => x.trim()).filter(Boolean));
  if (groups.length !== qs.length) return `--choose: ${qs.length} question${qs.length === 1 ? '' : 's'}, ${groups.length} answer${groups.length === 1 ? '' : 's'} (";" between questions)`;
  const out: Record<string, string | string[]> = {};
  for (const [i, q] of qs.entries()) {
    const options = 'options' in q ? (q.options ?? []) : [];
    const nums = groups[i]!.map(Number);
    if (!options.length) return `question ${i + 1} has no options: --text`;
    if (!nums.length || nums.some((n) => !Number.isInteger(n) || n < 1 || n > options.length)) return `question ${i + 1}: choose 1 to ${options.length}`;
    const multi = 'multiSelect' in q && q.multiSelect === true;
    if (!multi && nums.length > 1) return `question ${i + 1} takes one answer`;
    const labels = nums.map((n) => options[n - 1]!.label);
    out[q.id] = multi ? labels : labels[0]!;
  }
  return out;
}

/** `--text …`: the answer to the one question; with several, a JSON object by question id. */
function typed(req: AnswerPrompt, text: string): Record<string, string | string[]> | string {
  const qs = questionsOf(req);
  if (qs.length === 1) return { [qs[0]!.id]: text };
  try {
    const v: unknown = JSON.parse(text);
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, string | string[]>;
  } catch {
    // below
  }
  return `${qs.length} questions: --text '{${qs.map((q) => `${JSON.stringify(q.id)}:"…"`).join(',')}}'`;
}

/** `aio notify [--all] [--follow]`: your feed, oldest first; what it prints is marked read. */
async function notifyCmd(a: CliArgs): Promise<number> {
  const socket = await socketOf(a);
  let client: LocalClient;
  try {
    client = await LocalClient.connect(socket);
  } catch (e) {
    if (e instanceof CommandError) return emitCliError(a, e);
    throw e;
  }
  let stop = false;
  const onSig = () => {
    stop = true;
    client.close();
  };
  const LIMIT = 1000;
  try {
    const first = await waitsCall(client.noticesRead({ all: a.values.all === true, limit: LIMIT }));
    let after = 0;
    const show = async (ns: typeof first.notices) => {
      // --json: one notice per line (JSON lines, as aio tail), so --follow streams.
      for (const n of ns) console.log(a.values.json ? JSON.stringify(n) : formatNotice(n, { time: true }));
      const last = ns.at(-1);
      if (last) {
        after = last.seq;
        if (a.values['no-ack'] !== true) await client.noticesAck({ upTo: last.seq });
      }
    };
    await show(first.notices);
    if (!first.notices.length && a.values.follow !== true) console.error(a.values.all === true ? 'no notices' : 'no unread notices');
    const more = first.unread - first.notices.filter((n) => !n.read).length;
    if (first.notices.length === LIMIT && a.values.follow !== true) {
      console.error(
        a.values.all === true
          ? `(the oldest ${LIMIT} shown)`
          : a.values['no-ack'] === true
            ? `(${more} more unread; run without --no-ack to advance)`
            : `(${more} more unread: aio notify again)`,
      );
    }
    if (a.values.follow !== true) return 0;
    process.on('SIGINT', onSig);
    process.on('SIGTERM', onSig);
    while (!stop) {
      try {
        await show((await client.noticesRead({ after, waitMs: 30_000 })).notices);
      } catch (e) {
        // A daemon restart: the feed is durable, go on after the last row shown.
        if (stop || !lostConnection(e)) throw e;
        client.close();
        const again = await reconnect(socket, RECONNECT_MS, 'aio notify');
        if (!again) {
          console.error('aio notify: no daemon (nothing is lost: aio notify shows what is unread)');
          return 69;
        }
        client = again;
      }
    }
    return 0;
  } catch (e) {
    if (stop) return 0;
    if (e instanceof CommandError) return emitCliError(a, e);
    throw e;
  } finally {
    process.off('SIGINT', onSig);
    process.off('SIGTERM', onSig);
    client.close();
  }
}

/** `--env K=V` pairs (values may contain `=`). */
export function parseEnvPairs(pairs: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of pairs) {
    const eq = p.indexOf('=');
    const k = eq > 0 ? p.slice(0, eq) : '';
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new ConfigError(`--env ${JSON.stringify(eq > 0 ? k : p)}: expected NAME=value`);
    out[k] = p.slice(eq + 1);
  }
  return out;
}

/** The run request `aio run` sends, from its arguments. */
export function runRequest(a: CliArgs, cwd = process.cwd()): Omit<RunStart, 'v' | 'type' | 'id'> {
  const agent = need(a, 'agent');
  const text = a.rest.join(' ').trim();
  if (!text) throw new ConfigError('run: no instruction (put it after --: aio run --agent <name> -- <instruction>)');
  const env = parseEnvPairs(list(a, 'env'));
  const routes = list(a, 'observe').map((r) => json<ReplyRoute>(r, '--observe'));
  const timeout = str(a, 'timeout');
  // The daemon checks them (`bad_override`); an older one ignores them (feature `run.overrides`).
  const overrides = Object.fromEntries((['preset', 'model', 'effort', 'profile'] as const).flatMap((k) => (str(a, k) !== undefined ? [[k, str(a, k)!]] : [])));
  const dispatchedBy = str(a, 'by') ?? (process.env.AIO_SESSION_KEY?.trim() || undefined);
  return {
    runId: str(a, 'run-id') ?? `run_${randomUUID()}`,
    agent,
    input: [{ type: 'text', text }],
    ...(str(a, 'cwd') !== undefined ? { cwd: resolve(cwd, str(a, 'cwd')!) } : {}),
    ...(Object.keys(env).length ? { env } : {}),
    ...(routes.length ? { observe: { routes } } : {}),
    ...(timeout !== undefined ? { timeoutMs: parseDuration(timeout) } : {}),
    ...(Object.keys(overrides).length ? { overrides } : {}),
    ...(str(a, 'input-id') !== undefined ? { inputId: str(a, 'input-id')! } : {}),
    ...(str(a, 'correlation') !== undefined ? { correlation: str(a, 'correlation')! } : {}),
    ...(dispatchedBy !== undefined ? { dispatchedBy } : {}),
  };
}

/** One short stderr line per notable run event (undefined: nothing to say). */
export function progressLine(e: SessionEvent): string | undefined {
  const b = e.body;
  const cut = (s: string, n = 120) => (s.length > n ? `${s.slice(0, n - 1)}…` : s).replace(/\s+/g, ' ');
  switch (b.t) {
    case 'turn.started':
      return `▸ started${b.run ? ` (${b.run.harness}, ${b.run.model || 'default model'}${b.run.effort ? `, effort ${b.run.effort}` : ''}, ${b.run.profile})` : ''}`;
    case 'item.started':
      return b.item.type === 'reasoning' || b.item.type === 'agent_message' ? undefined : `  · ${b.item.type}: ${cut(b.item.title)}`;
    case 'item.completed':
      return b.item.status === 'failed' || b.item.status === 'declined' ? `  ✗ ${b.item.type} ${b.item.status}: ${cut(b.item.title)}` : undefined;
    case 'request.opened':
      return `  ? ${b.kind} ${b.requestId}: ${cut(b.title ?? '')} (${b.resolver?.kind ?? 'pending'})`;
    case 'notice':
      // `session_ended` says how the run ended: `aio run` prints that line itself once run.ended comes.
      return b.code === 'session_ended' ? undefined : `  ! ${cut(b.message)}`;
    case 'turn.completed':
      return `▪ ${b.status}${b.error ? ` (${b.error.code}${b.error.message ? `: ${cut(b.error.message, 200)}` : ''})` : ''}`;
    default:
      return undefined;
  }
}

/** An active wait of `person` on `child`, made (on a plain local connection, as that person) when there is none. */
async function ensureMyWait(a: CliArgs, child: string, person: string): Promise<void> {
  const c = await LocalClient.connect(await socketOf(a));
  try {
    if ((await c.waitList({ child, waiter: person })).some((w) => w.state === 'active')) return;
    // As `--detach` registers it: on the deployment's default route (`waits.person.route`), not feed only.
    await c.waitAdd({ child: { sessionKey: child }, waiter: { person } });
  } finally {
    c.close();
  }
}

async function runCmd(a: CliArgs): Promise<number> {
  // `aio run cancel <run id>`: no --agent, so never an instruction (aio run without --agent was a usage error).
  if (a.rest[0] === 'cancel' && str(a, 'agent') === undefined) return runCancel(a);
  const req = runRequest(a);
  const quiet = a.values.quiet === true;
  const { client, hello } = await hostClientHello(a);
  // Feature `waits`: an older daemon ignores `upstream` and would run with no waiter.
  const waits = (hello.features ?? []).includes('waits');
  if (a.values.detach === true) {
    try {
      if (!waits) throw new CommandError('no_waits', NO_WAITS);
      // WN-1: the person waiter (you, on the deployment's default route) is registered with the run.
      const me = await localPerson(a);
      const started = await client.runStart({ ...req, upstream: { person: me } });
      if (started.state === 'ended' && started.ended) {
        if (a.values.json) print({ runId: req.runId, state: 'ended', ended: started.ended });
        else console.log(`${req.runId} ended earlier: ${started.ended.status} (exit ${started.ended.exitCode})`);
        return 0;
      }
      // Running already: its wait (if any) is whoever started it; you are told only with a wait of your own.
      if (started.state === 'running') await ensureMyWait(a, `run:${req.runId}`, me);
      if (a.values.json) print({ runId: req.runId, state: started.state, ...(started.wait !== undefined ? { wait: started.wait } : {}) });
      else console.log(`${req.runId} ${started.state === 'running' ? 'is running already' : 'started'}; waiting: you (aio notify, aio wait ${req.runId})`);
      return 0;
    } finally {
      client.close();
    }
  }
  const sessionKey = `run:${req.runId}`;
  if (!str(a, 'run-id') && !quiet) console.error(`run id ${req.runId}`);
  // D1: a blocking run has a feed-only person wait too, so a closed terminal loses nothing (aio notify).
  if (waits) req.upstream = { person: await localPerson(a), route: 'none' };
  else if (!quiet) console.error('(this daemon has no waits: if this terminal closes, the run\'s end is not kept for you; upgrade it)');
  let answer = '';
  let completedSeen = false;
  let onSig: (() => void) | undefined;
  try {
    // Subscribe first (the session is empty until the run starts), so no event is missed.
    const sub = await client.subscribe({ sessionKey, tier: 'full', fromSeq: 0 });
    const pump = (async () => {
      for await (const e of sub) {
        if (e.body.t === 'text.snapshot' && e.body.final && e.audience === 'answer') answer = e.body.text;
        if (e.body.t === 'turn.completed' && e.body.status !== 'not_started') completedSeen = true;
        const line = quiet ? undefined : progressLine(e);
        if (line) process.stderr.write(line + '\n');
      }
    })();
    let cancelled = false;
    onSig = () => {
      if (cancelled) process.exit(130);
      cancelled = true;
      console.error('cancelling the run (again to stop waiting)');
      void client.runCancel(req.runId, 'aio run interrupted').catch(() => undefined);
    };
    process.on('SIGINT', onSig);
    process.on('SIGTERM', onSig);
    let started;
    try {
      started = await client.runStart(req);
    } catch (e) {
      // A blocking run never fails for want of a wait (as before waits): too many of yours, it runs without one.
      if (!(e instanceof CommandError && e.code === 'limit' && req.upstream)) throw e;
      delete req.upstream;
      if (!quiet) console.error(`(${e.message}: this run's end is not kept in aio notify if this terminal closes)`);
      started = await client.runStart(req);
    }
    const ended: RunEnded = started.ended ?? (await client.runEndedOf(req.runId));
    // The turn's events precede run.ended on this connection; let the pump catch up.
    for (let i = 0; i < 50 && !completedSeen; i++) await new Promise((r) => setTimeout(r, 10));
    await sub.close();
    void pump;
    // --json: the end and the answer as one object (the exit code is the run's all the same).
    if (a.values.json) print({ ...ended, runId: req.runId, answer: answer || null });
    else if (answer) process.stdout.write(answer.endsWith('\n') ? answer : answer + '\n');
    if (!quiet) console.error(`run ${req.runId} ${ended.status} (exit ${ended.exitCode})${ended.error ? `: ${ended.error.code}${ended.error.message ? ` ${ended.error.message}` : ''}` : ''}`);
    // Printed here: its notice is read (it stays in the feed, unread, when this command was stopped first).
    if (started.wait !== undefined) await ackWaitNotices(a, started.wait);
    return ended.exitCode;
  } finally {
    if (onSig) {
      process.off('SIGINT', onSig);
      process.off('SIGTERM', onSig);
    }
    client.close();
  }
}

/** Keep a readable body for every channel. Only an explicit send asks Lark to resolve
 * inline names: quoting a person in a transcript or progress update must not ping them. */
async function sendMessage(a: CliArgs, route: ReplyRoute): Promise<RenderedMessage> {
  const text = str(a, 'text');
  const file = str(a, 'file');
  const flags = list(a, 'mention');
  let msg: RenderedMessage & { mentions?: unknown[] };
  if (text !== undefined) msg = { text };
  else {
    const input = !file && flags.length && process.stdin.isTTY ? '' : await readInput(file);
    try {
      msg = !file && flags.length && !input.trim() ? { text: '' } : json(input, 'the message');
    } catch (err) {
      // JSON.parse errors can include an excerpt of the private message.
      if (route.channel === 'open-lark' && route.replyToMessageId) throw new ConfigError('the message is not valid JSON');
      throw err;
    }
  }
  if (!msg || typeof msg.text !== 'string') throw new ConfigError('the message needs a text string');
  const { mentions = [], ...body } = msg;
  if (!Array.isArray(mentions)) throw new ConfigError('mentions must be an array of ids or {id, name} entries');
  const targets = [...flags, ...mentions].map((entry) => {
    const obj = typeof entry === 'string' ? undefined : entry as Record<string, unknown> | null;
    const match = typeof entry === 'string' ? /^([^=]+)(?:=(.+))?$/.exec(entry.trim()) : undefined;
    // Event payloads wrap open_id in id, message.get and the local JSON form use a flat id.
    const ids = obj?.id && typeof obj.id === 'object' ? obj.id as Record<string, unknown> : obj;
    const raw = match?.[1] ?? ids?.open_id ?? ids?.union_id ?? ids?.user_id ?? ids?.userId ?? ids?.id;
    const name = match?.[2] ?? obj?.name;
    const key = obj?.key;
    if (typeof raw !== 'string' || !raw.trim() || (name != null && typeof name !== 'string') || (key != null && typeof key !== 'string')) {
      throw new ConfigError('use --mention ID or --mention ID=Name');
    }
    const value = raw.trim().replace(/^@/, '');
    const id = value.startsWith(route.channel + ':') ? value.slice(route.channel.length + 1) : value;
    if (!id || /[\s<>"']/.test(id)) throw new ConfigError('expected a channel user id for --mention');
    return { id, ...(name?.trim() ? { name: name.trim() } : {}), ...(key?.trim() ? { key: key.trim() } : {}) };
  });
  const hasAt = (s: string) => /[@＠]|<at\s/i.test(s);
  if (!targets.length) {
    const rich = body.channelData as Record<string, unknown> | undefined;
    const candidates = hasAt(body.text) || body.sections?.some((s) => hasAt(s.text)) || (rich && (rich[MENTIONS_KEY] || hasAt(JSON.stringify(rich))));
    if (body.resolveMentions === false || !candidates) return body;
    // Keep channelData untouched. Some adapters interpret its mere presence as a native card.
    return { ...body, resolveMentions: true };
  }
  const data = body.channelData as Record<string, unknown> | undefined;
  if (data && (typeof data !== 'object' || Array.isArray(data))) return body;
  if (data?.[MENTIONS_KEY]) {
    const m = data[MENTIONS_KEY] as { text?: string; targets?: unknown[] };
    if (typeof m.text !== 'string' || !Array.isArray(m.targets)) return body;
    return { ...body, resolveMentions: true, channelData: { ...data, [MENTIONS_KEY]: { ...m, targets: [...m.targets, ...targets] } } };
  }
  const fallback = targets.filter((t) => ![t.key, '@' + t.id, t.name && '@' + t.name].some((s) => s && body.text.includes(s))).map((t) => '@' + (t.name || t.id));
  return {
    ...body,
    text: [...fallback, body.text].filter(Boolean).join(' '),
    resolveMentions: true,
    channelData: { ...data, [MENTIONS_KEY]: { targets, text: body.text } },
  };
}

async function send(a: CliArgs): Promise<number> {
  if (a.values.update === true) return sendUpdate(a);
  const options = {
    ...(a.values['if-unanswered'] === true ? { ifUnanswered: true } : {}),
    ...(a.values['manual-reply'] === true ? { manualReply: true } : {}),
  };
  const normalized = normalizeDeliverRoute(json<ReplyRoute>(need(a, 'route'), '--route'), options);
  if ('error' in normalized) throw new ConfigError(normalized.error);
  const { route, sourceId } = normalized;
  const operationId = need(a, 'operation-id');
  const message = await sendMessage(a, route);
  const { client, hello } = await hostClientHello(a);
  try {
    if (sourceId && !hello.features?.includes('deliver.replyCheck')) {
      console.error('This daemon cannot check open-lark quotes. Upgrade the daemon before sending.');
      return 69;
    }
    const r = await client.deliver({ operationId, route, message, ...options });
    print(r);
    if (r.status === 'skipped' && r.replyCheck === 'already_replied') {
      const previous = r.duplicate ? 'Original result for this operation ID. ' : '';
      console.error(previous + 'Skipped. The account already replied to this exact message. No reply sent. Do not resend.');
      return 0;
    }
    if (r.status === 'delivered') {
      const what = r.duplicate ? 'Previously delivered. Nothing sent again.' : 'Delivered.';
      if (r.replyCheck === 'checked') console.error(`${what} Prior replies checked.`);
      if (r.replyCheck === 'unverified') console.error(`${what} Prior replies could not be verified. Do not resend.`);
    }
    if (sourceId && r.status === 'unknown') console.error('Delivery is uncertain. The reply may have arrived. Check the original conversation before trying again.');
    return r.status === 'delivered' ? 0 : 1;
  } finally {
    client.close();
  }
}

async function schedule(a: CliArgs): Promise<number> {
  const [sub = 'list', ...tokens] = a.rest;
  const sessionTokenMode = Boolean(sessionTokenFromEnv());
  let client: LocalClient;
  try {
    client = sessionTokenMode ? await LocalClient.connect(await socketOf(a)) : await hostClient(a);
  } catch (e) {
    if (e instanceof CommandError) return emitCliError(a, e);
    throw e;
  }
  try {
    switch (sub) {
      case 'add': {
        const cron = str(a, 'cron');
        const at = str(a, 'at');
        const every = str(a, 'every');
        const when = cron !== undefined ? { cron, ...(str(a, 'tz') ? { tz: str(a, 'tz')! } : {}) } : at !== undefined ? { at } : every !== undefined ? { everyMinutes: Number(every) } : undefined;
        if (!when) throw new ConfigError('aio schedule add needs --cron, --at or --every');
        const route = str(a, 'route');
        let parsedRoute: ReplyRoute | undefined;
        if (route !== undefined) {
          try {
            parsedRoute = JSON.parse(route) as ReplyRoute;
          } catch {
            throw new ConfigError('--route must be valid JSON');
          }
        }
        let session = str(a, 'session');
        const action = a.values['to-host'] === true ? 'host' : parsedRoute !== undefined && session === undefined ? 'message' : 'turn';
        if (action === 'turn' && session === undefined) {
          if (client.isSessionTokenMode) {
            const w = await client.whoami();
            if (!w.session) throw new CommandError('unauthorized', 'session token required', undefined, false);
            session = w.session;
          } else {
            session = 'main';
          }
        }
        const r = await client.schedulePut({
          id: need(a, 'id'),
          when,
          action,
          ...(action === 'turn' ? { target: { sessionKey: session! } } : {}),
          ...(parsedRoute !== undefined ? { route: parsedRoute } : {}),
          text: need(a, 'text'),
          ...(str(a, 'missed') ? { missed: str(a, 'missed') as 'once' | 'skip' } : {}),
        });
        console.log(JSON.stringify(r.schedule));
        return 0;
      }
      case 'list':
      case 'ls': {
        const r = await client.scheduleList(str(a, 'session'));
        if (a.values.json) {
          print(r);
          return 0;
        }
        // A schedule whose latest firing did not go out says why, after the rest of its line.
        for (const x of r.schedules) {
          const failed = x.lastFailure ? `\tlast firing (due ${new Date(x.lastFailure.scheduledAt).toISOString()}) not delivered: ${x.lastFailure.reason}` : '';
          console.log(`${x.id}\t${x.action}\t${x.nextAt === null ? 'never' : new Date(x.nextAt).toISOString()}\t${x.createdBy}\t${x.text}${failed}`);
        }
        if (!r.schedules.length) console.error('no schedules');
        return 0;
      }
      case 'remove':
      case 'rm': {
        if (!tokens[0]) throw new ConfigError('usage: aio schedule remove <id>');
        const r = await client.scheduleRemove(tokens[0]);
        if (a.values.json) print(r);
        else console.log(r.removed ? `removed ${tokens[0]}` : `no schedule ${tokens[0]}`);
        return r.removed ? 0 : 1;
      }
      default:
        throw new ConfigError(`unknown schedule command ${sub} (add, list, remove)`);
    }
  } catch (e) {
    if (e instanceof CommandError) return emitCliError(a, e);
    throw e;
  } finally {
    client.close();
  }
}

async function tail(a: CliArgs): Promise<number> {
  const consumer = need(a, 'consumer');
  const once = a.values.once === true;
  const limit = str(a, 'limit') ? Number(str(a, 'limit')) : 100;
  const client = await hostClient(a);
  let stop = false;
  const onSig = () => {
    stop = true;
    client.close();
  };
  process.on('SIGINT', onSig);
  process.on('SIGTERM', onSig);
  process.stdout.on('error', onSig); // EPIPE: the reader went away
  let after = str(a, 'from') !== undefined ? Number(str(a, 'from')) : undefined;
  try {
    while (!stop) {
      const r = await client.inboundRead({ consumer, ...(after !== undefined ? { after } : {}), limit, waitMs: once ? 0 : 30_000 });
      for (const item of r.items) process.stdout.write(JSON.stringify(item) + '\n');
      // Pull never moves the cursor: continue after what was printed, whatever is acked.
      after = r.items.at(-1)?.cursor ?? after ?? r.acked;
      if (once && r.items.length < limit) break;
    }
    return 0;
  } catch (e) {
    if (stop) return 0;
    if (e instanceof CommandError) return emitCliError(a, e);
    throw e;
  } finally {
    process.off('SIGINT', onSig);
    process.off('SIGTERM', onSig);
    process.stdout.off('error', onSig);
    client.close();
  }
}

async function receiptInput(file: string) {
  if (sessionTokenFromEnv(cliBaseEnv)) throw new ConfigError('inbound receipts require a host connection');
  if (file === '-' && process.stdin.isTTY) throw new ConfigError('pipe receipt JSON on stdin');
  const chunks: Buffer[] = [];
  let bytes = 0;
  const input = file === '-' ? process.stdin : createReadStream(file);
  for await (const chunk of input) {
    bytes += chunk.length;
    if (bytes > 65536) throw new ConfigError('receipt file exceeds 64 KiB');
    chunks.push(chunk);
  }
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new ConfigError('invalid receipt JSON');
  }
  const { check, InboundReceiptBody } = await import('@agents-io/protocol');
  if (!check(InboundReceiptBody, body)) throw new ConfigError('expected a routing array of valid inbound records');
  return body.routing;
}

async function ack(a: CliArgs): Promise<number> {
  const consumer = need(a, 'consumer');
  const cursor = a.rest[0];
  if (!cursor || !/^\d+$/.test(cursor)) throw new ConfigError('usage: aio ack --consumer <name> <cursor>');
  const file = str(a, 'file');
  const only = a.values['record-only'] === true;
  if (only && file === undefined) throw new ConfigError('--record-only requires --file');
  const routing = file === undefined ? undefined : await receiptInput(file);
  const client = await hostClient(a);
  try {
    if (routing) {
      let receipt;
      try {
        receipt = await client.inboundReceipt(consumer, Number(cursor), routing, !only);
      } catch (e) {
        if (only && file === '-' && a.values.json && e instanceof CommandError && e.code === 'not_found') {
          console.log(JSON.stringify({ recorded: false, code: 'not_found' }));
          return 65;
        }
        throw e;
      }
      if (receipt?.recorded !== true || typeof receipt.inputId !== 'string' || !receipt.inputId) {
        throw new ConfigError('host did not confirm the inbound receipt');
      }
      if (only) {
        if (a.values.json) print(receipt);
        else console.log(`recorded in:${receipt.inputId}`);
        return 0;
      }
    }
    const r = await client.inboundAck(consumer, Number(cursor));
    if (a.values.json) print(r);
    else console.log(`${r.consumer} acked ${r.acked}`);
    return 0;
  } finally {
    client.close();
  }
}

/** The `inbound.redispatch` request `aio redispatch` sends, from its arguments. */
export function redispatchRequest(a: CliArgs): { cursor: number; agent?: string; session?: SessionScope; launch?: SessionLaunch } {
  const cursor = a.rest[0];
  if (!cursor || !/^\d+$/.test(cursor)) throw new ConfigError('usage: aio redispatch <cursor> [--agent <name>] [--session <scope>] [--cwd <dir>] [--env K=V …]');
  const s = str(a, 'session');
  let session: SessionScope | undefined;
  if (s !== undefined) {
    if (['main', 'per-conversation', 'per-thread', 'topic'].includes(s)) session = s as SessionScope;
    else if (s.trimStart().startsWith('{')) session = json<SessionScope>(s, '--session');
    else session = { key: s };
    if (session && typeof session === 'object' && 'key' in session && typeof session.key === 'string' && !session.key.trim()) throw new ConfigError('--session key must not be empty or blank');
  }
  const env = parseEnvPairs(list(a, 'env'));
  const cwd = str(a, 'cwd');
  const launch: SessionLaunch | undefined = cwd !== undefined || Object.keys(env).length ? { ...(cwd !== undefined ? { cwd } : {}), ...(Object.keys(env).length ? { env } : {}) } : undefined;
  const agent = str(a, 'agent');
  return { cursor: Number(cursor), ...(agent !== undefined ? { agent } : {}), ...(session !== undefined ? { session } : {}), ...(launch ? { launch } : {}) };
}

async function redispatch(a: CliArgs): Promise<number> {
  const req = redispatchRequest(a);
  const client = await hostClient(a);
  try {
    print(await client.inboundRedispatch(req));
    return 0;
  } finally {
    client.close();
  }
}

async function bindings(a: CliArgs): Promise<number> {
  const [sub] = a.rest;
  if (sub !== 'put' && sub !== 'get') throw new ConfigError('usage: aio bindings put [--file table.json|-] | aio bindings get');
  const table = sub === 'put' ? json<Record<string, unknown>>(await readInput(str(a, 'file')), 'the table') : undefined;
  const client = await hostClient(a);
  try {
    if (sub === 'get') {
      print(await client.bindingsGet());
      return 0;
    }
    // `{ table: … }` (a bindings.put frame's body) or the table itself.
    const t = (table && 'table' in table ? table.table : table) as Parameters<LocalClient['bindingsPut']>[0];
    const r = await client.bindingsPut(t);
    print(r);
    if (!r.active) console.error(`note: table ${r.version} is installed but not active (${r.suspended ?? 'inactive'}): with onHostDown "suspend" (the default) it routes only while a host is connected (consumer or callouts)`);
    return 0;
  } finally {
    client.close();
  }
}

function formatInputSource(s: InputSource): string {
  const parts: string[] = [s.kind];
  if (s.channel) parts.push(`channel=${s.channel.id}/${s.channel.kind}${s.channel.name ? `(${s.channel.name})` : ''}`);
  if (s.replyTo) parts.push(`replyTo=${s.replyTo}`);
  if (s.chainId) parts.push(`chainId=${s.chainId}`);
  if (s.hop !== undefined) parts.push(`hop=${s.hop}`);
  if (s.machineId) parts.push(`machineId=${s.machineId}`);
  if (s.manager) parts.push(`manager=${s.manager}`);
  if (s.provider) parts.push(`provider=${s.provider}`);
  if (s.webhook) parts.push(`webhook=${s.webhook}`);
  return parts.join(' ');
}

function formatLoopGuardTrip(lg: LoopGuardTrip): string {
  const detail =
    lg.tripped === 'hops'
      ? `tripped=hops hop=${lg.hop} limit=${lg.limit}`
      : `tripped=pair peer=${lg.peer} count=${lg.count} limit=${lg.limit}`;
  const session = lg.sessionKey ? ` session=${lg.sessionKey}` : '';
  if (lg.wouldLimit) {
    return `loop_guard: would_limit (observe mode, NOT stopped) ${detail}${session}`;
  }
  return `loop_guard: stopped ${detail}${session}`;
}

function formatMatchedCriteria(mc: NonNullable<RouteExplanation['matched'][number]['matchedCriteria']>): string {
  const parts: string[] = [];
  if (mc.sourceKind !== undefined) parts.push(`sourceKind=${mc.sourceKind}`);
  if (mc.provider !== undefined) parts.push(`provider=${mc.provider}`);
  if (mc.webhook !== undefined) parts.push(`webhook=${mc.webhook}`);
  if (mc.chainId !== undefined) parts.push(`chainId=${mc.chainId}`);
  if (mc.hop !== undefined) parts.push(`hop=${mc.hop}`);
  return parts.join(' ');
}

function formatFrontResolution(f: NonNullable<RouteExplanation['matched'][number]['front']>): string {
  const parts: string[] = [`outcome=${f.outcome}`, `session=${f.sessionKey}`];
  if (f.agent !== undefined) parts.push(`agent=${f.agent}`);
  if (f.reason !== undefined) parts.push(`reason=${f.reason}`);
  return parts.join(' ');
}

/** Human-readable notes printed to stderr alongside `aio explain` JSON output. */
export function formatExplainNotes(r: ExplainResult): string[] {
  const notes: string[] = [];
  if ('source' in r && r.source) {
    notes.push(`source: ${formatInputSource(r.source)}`);
  }
  if ('matched' in r && Array.isArray(r.matched)) {
    for (const m of r.matched) {
      if (m.matchedCriteria) {
        notes.push(`rule ${m.bindingId}: matchedCriteria ${formatMatchedCriteria(m.matchedCriteria)}`);
      }
      if (m.front) {
        notes.push(`rule ${m.bindingId}: front ${formatFrontResolution(m.front)}`);
      }
    }
  }
  if ('loopGuard' in r && r.loopGuard) {
    notes.push(formatLoopGuardTrip(r.loopGuard));
  }
  if ('links' in r) {
    for (const link of r.links) {
      if (link.loopGuard) {
        notes.push(`${link.inputId}: ${formatLoopGuardTrip(link.loopGuard)}`);
      }
    }
  }
  return notes;
}

async function explain(a: CliArgs): Promise<number> {
  const id = a.rest[0];
  if (id === undefined || id.trim() === '') throw new ConfigError('usage: aio explain <inputId | operationId> [--chain]');
  const client = await hostClient(a);
  try {
    const r = await client.explain(id, a.values.chain === true ? { chain: true } : {});
    print(r);
    for (const note of formatExplainNotes(r)) console.error(note);
    return 0;
  } finally {
    client.close();
  }
}

/**
 * `aio backend …` (PB-3, PB-7): keys and state of the configured backends, with the host token. A new key
 * goes to stdout on a line of its own, this once; what to do with it goes to stderr. `--read`: the
 * backend's read key instead of its read-write one.
 */
async function backend(a: CliArgs): Promise<number> {
  const usage = 'usage: aio backend list | aio backend key <id> [--read] | aio backend rotate <id> [--read] | aio backend revoke <id> [--read] | aio backend forget <id>';
  const [sub, id, ...more] = a.rest;
  const subs = ['list', 'ls', 'key', 'rotate', 'revoke', 'forget'];
  if (!sub || !subs.includes(sub) || more.length) throw new ConfigError(usage);
  const list = sub === 'list' || sub === 'ls';
  if (list ? id !== undefined : !id) throw new ConfigError(usage);
  const read = a.values.read === true;
  // A level belongs to a key: list shows both, forget is about the backend.
  if (read && (list || sub === 'forget')) throw new ConfigError(usage);
  const { client, hello } = await hostClientHello(a);
  try {
    if (read) return await backendReadKey(client, hello.features ?? [], id!, sub === 'key' ? 'issue' : (sub as 'rotate' | 'revoke'));
    if (list) {
      print(await client.backendsList());
      return 0;
    }
    if (sub === 'forget') {
      const r = await client.backendsForget(id!);
      console.error(`backend ${r.backend} forgotten: ${r.items} queue item(s) and ${r.routes} conversation grant(s) removed, ${r.closed} connection(s) closed; its key is unchanged`);
      return 0;
    }
    if (sub === 'revoke') {
      const r = await client.backendsKey(id!, 'revoke');
      console.error(`backend ${r.backend} has no key now; ${r.closed} connection(s) closed`);
      return 0;
    }
    const r = await client.backendsKey(id!, sub === 'key' ? 'issue' : 'rotate');
    console.error(`key of backend ${r.backend} (key id ${r.keyId})${sub === 'rotate' ? `; the old key no longer works, ${r.closed} connection(s) closed` : ''}. It is shown this once: the daemon keeps only its SHA-256. Give it to the backend as its host.hello token.`);
    console.log(r.key);
    return 0;
  } finally {
    client.close();
  }
}

/**
 * `aio backend key|rotate|revoke <id> --read` (PB-7). A daemon from before read keys ignores the
 * level and would act on the read-write key: it is refused before any frame about a key is sent,
 * and an answer that is not about a read key prints no key.
 */
async function backendReadKey(client: LocalClient, features: readonly string[], id: string, op: 'issue' | 'rotate' | 'revoke'): Promise<number> {
  if (features.includes('backends') && !features.includes('backends.access')) {
    throw new ConfigError('this daemon does not know read keys (its host.hello lacks backends.access): restart it on this version first; nothing was changed');
  }
  const r = await client.backendsKey(id, op, 'read');
  if (r.access !== 'read') throw new Error(`the daemon did not answer about a read key (it does not know them): backend ${r.backend}'s READ-WRITE key was ${op === 'issue' ? 'issued' : op === 'rotate' ? 'rotated' : 'revoked'} instead. Nothing is printed; rotate it (aio backend rotate ${r.backend}) once the daemon runs this version`);
  if (op === 'revoke') {
    console.error(`backend ${r.backend} has no read key now; ${r.closed} read-only connection(s) closed (its read-write key is unchanged)`);
    return 0;
  }
  console.error(`read key of backend ${r.backend} (key id ${r.keyId})${op === 'rotate' ? `; the old read key no longer works, ${r.closed} read-only connection(s) closed` : ''}. It is shown this once: the daemon keeps only its SHA-256. It is a host.hello token that only observes: the backend's queue items (inbound.read), their media, and the history where the backend may read it. It cannot ack, send, edit or upload.`);
  console.log(r.key);
  return 0;
}

async function verify(a: CliArgs): Promise<number> {
  const ref = a.rest[0];
  if (!ref) throw new ConfigError('usage: aio verify <channelRef>   (channel:<channel>/<message id>)');
  const client = await hostClient(a);
  try {
    const r = await client.verify(ref);
    print(r);
    return r.found ? 0 : 1;
  } finally {
    client.close();
  }
}

/** The `test.replay` request `aio replay` sends, from its arguments. */
export function replayRequest(a: CliArgs): { inputId: string; times?: number } {
  const inputId = str(a, 'input') ?? a.rest[0];
  if (!inputId) throw new ConfigError('usage: aio replay --input <inputId> [--times N]');
  const times = str(a, 'times');
  return { inputId, ...(times !== undefined ? { times: Number(times) } : {}) };
}

async function replay(a: CliArgs): Promise<number> {
  const req = replayRequest(a);
  const client = await hostClient(a);
  try {
    print(await client.testReplay(req));
    return 0;
  } finally {
    client.close();
  }
}

/** The `test.fault` request `aio fault` sends, from its arguments. */
export function faultRequest(a: CliArgs): { action: 'drop-response' | 'clear' | 'list'; channel?: string; account?: string; conversation?: string; next?: number } {
  const [sub = 'list', ...more] = a.rest;
  const usage = 'usage: aio fault [list] | aio fault drop-response --channel <id> [--account <a>] [--conversation <c>] --next <N> | aio fault clear';
  if (more.length) throw new ConfigError(usage);
  if (sub === 'list' || sub === 'clear') return { action: sub };
  if (sub !== 'drop-response') throw new ConfigError(usage);
  const channel = need(a, 'channel');
  const next = str(a, 'next');
  if (next === undefined) throw new ConfigError(`${usage}\n(--next is required: how many sends)`);
  const account = str(a, 'account');
  const conversation = str(a, 'conversation');
  return {
    action: 'drop-response',
    channel,
    ...(account !== undefined ? { account } : {}),
    ...(conversation !== undefined ? { conversation } : {}),
    next: Number(next),
  };
}

async function fault(a: CliArgs): Promise<number> {
  const req = faultRequest(a);
  const client = await hostClient(a);
  try {
    print(await client.testFault(req));
    return 0;
  } finally {
    client.close();
  }
}

/**
 * `aio console-link`: ask the running daemon's console (with the host token)
 * for a one-time login link and print it. The console first proves it knows
 * the host token (`POST /api/console-proof`, an HMAC over a fresh challenge),
 * so the token is never sent to another listener on that port.
 */
async function consoleLink(a: CliArgs): Promise<number> {
  const { consoleProof } = await import('@agents-io/console');
  const socket = await socketOf(a);
  const token = readTokenFile(tokenPath(socket));
  let url: string;
  try {
    url = readTokenFile(consoleUrlPath(socket));
  } catch {
    throw new DaemonUnavailable(`no console URL next to ${socket}: is \`aio serve\` running with the console enabled (config \`console\`)?`);
  }
  let res: Response;
  try {
    // The URL file may be stale and the port someone else's: the host token goes only to a listener that proves it knows it.
    const challenge = randomBytes(24).toString('base64url');
    const p = await fetch(`${url}/api/console-proof`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ challenge }) });
    const proof = p.ok ? ((await p.json().catch(() => ({}))) as { proof?: unknown }).proof : undefined;
    const want = Buffer.from(consoleProof(token, challenge));
    const got = Buffer.from(typeof proof === 'string' ? proof : '');
    if (got.length !== want.length || !timingSafeEqual(got, want))
      throw new CommandError('not_this_daemon', `${url} (from ${consoleUrlPath(socket)}) is not this daemon's console; the host token was not sent. Restart \`aio serve\` or check console.port`);
    res = await fetch(`${url}/api/login-link`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}' });
  } catch (e) {
    if (e instanceof CommandError) throw e;
    throw new DaemonUnavailable(`cannot reach the console at ${url}: ${(e as Error).message}`);
  }
  const body = (await res.json()) as { url?: string; expiresAt?: number; error?: { code: string; message: string } };
  if (!res.ok || !body.url) throw new CommandError(body.error?.code ?? 'failed', body.error?.message ?? `HTTP ${res.status}`);
  console.log(body.url);
  if (process.stderr.isTTY) console.error(`one-time login link; valid until ${new Date(body.expiresAt ?? 0).toLocaleTimeString()}`);
  return 0;
}

// ---- agents first: thin commands over frames that exist (stop, choose, plan, topics, events, machines, features,
// run cancel, compact, prewarm, history, blob, overview, scopes, message-ack, send --update, conversation create) ----

/** `--session`, else the config's local session (as `aio input`). */
async function sessionOf(a: CliArgs): Promise<string> {
  const key = str(a, 'session') ?? (await configAsync(a, { channels: false })).local.session;
  if (key.trim() === '') throw new ConfigError('--session must not be empty or blank (bad_request: sessionKey)');
  return key;
}

/** A refusal the CLI's way: the code first on stderr (a script reads the first word), then the exit code. */
function refused(e: CommandError, code: number, hint?: string): number {
  // CommandError's message starts with its code.
  console.error(`${e.message}${hint ? `\n(${hint})` : ''}`);
  return code;
}

/**
 * `aio stop [--session <key>] [--clear] [--op-id <id>] [--dry-run] [--json]`: the `interrupt` command
 * (what `/interrupt [--clear]` in `aio attach` sends). Nothing running is not an error: exit 0 and
 * "nothing running" (a retry after a lost answer is safe). Exit codes: 0; 65 `unsupported`; 77 not
 * allowed; 1 another refusal (its code first on stderr).
 */
async function stopCmd(a: CliArgs): Promise<number> {
  if (a.rest.length) throw new ConfigError(`aio stop: unexpected ${a.rest.join(' ')} (the session is --session <key>)`);
  const client = await LocalClient.connect(await socketOf(a));
  try {
    const sessionKey = await sessionOf(a);
    const clear = a.values.clear === true;
    // What runs now (said in the answer: with --clear and nothing running, only the queue goes).
    const s = (await client.sessions({ archived: 'include' })).find((x) => x.sessionKey === sessionKey);
    if (a.values['dry-run']) {
      const plan = { sessionKey, known: s !== undefined, turnId: s?.turnId ?? null, queued: s?.queued ?? 0, wouldStop: s?.turnId !== undefined, wouldDrop: clear ? (s?.queued ?? 0) : 0, ...(s?.caps ? { caps: s.caps } : {}) };
      if (a.values.json) print({ dryRun: true, ...plan });
      else console.log(`${sessionKey}: ${plan.wouldStop ? `would stop turn ${plan.turnId}` : 'nothing running'}${clear ? `; would drop ${plan.wouldDrop} queued input(s)` : ''}${s?.caps?.interrupt === false ? ' (this session cannot be stopped from here: only --clear acts)' : ''} (dry run: nothing sent)`);
      return 0;
    }
    const opId = str(a, 'op-id');
    const r = await client.exchange({ type: 'command', command: { type: 'interrupt', sessionKey, ...(clear ? { cancelQueue: true } : {}) }, ...(opId !== undefined ? { opId } : {}) });
    if (r.ok || r.error?.code === 'no_active_turn') {
      // `stopped`: the interrupt was taken and a turn was running when this command looked.
      const stopped = r.ok && (s?.turnId !== undefined || !clear);
      if (a.values.json) print({ sessionKey, stopped, ...(s?.turnId !== undefined && r.ok ? { turnId: s.turnId } : {}), ...(clear ? { cleared: r.ok } : {}), ...(stopped || (clear && r.ok) ? {} : { reason: 'no_active_turn' }), ...(r.replayed ? { replayed: true } : {}) });
      else console.log(`${stopped ? `stopped ${sessionKey}` : `nothing running in ${sessionKey}`}${clear && r.ok ? '; its queue dropped' : ''}`);
      return 0;
    }
    const e = new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error');
    if (e.code === 'forbidden' || e.code === 'unauthorized') return refused(e, 77);
    if (e.code === 'unsupported') return refused(e, 65, 'this session\'s harness cannot be stopped from here; aio stop --clear still drops what waits');
    if (e.code === 'op_id_conflict') return refused(e, 2, '--op-id names another command: give a new one');
    return refused(e, 1);
  } finally {
    client.close();
  }
}

/**
 * `aio choose [--session <key>] <choice id> <n>[,<n>…]`: an input carrying the `choice` event, the
 * answer to an `ask_choice` question (what `/choose` in `aio attach` sends). Prints `<input id>
 * <disposition>` (`--json`: the answer).
 */
async function chooseCmd(a: CliArgs): Promise<number> {
  const [choiceId, nums, ...more] = a.rest;
  const usage = 'usage: aio choose [--session <key>] <choice id> <n>[,<n>…]   (the options as numbered, from 1)';
  const selected = (nums ?? '').split(',').map((x) => Number(x.trim()));
  if (!choiceId || !nums || more.length || selected.some((n) => !Number.isInteger(n) || n < 1)) throw new ConfigError(usage);
  const client = await LocalClient.connect(await socketOf(a));
  try {
    const r = await client.command<{ inputId: string; disposition: string }>({ type: 'input', sessionKey: await sessionOf(a), mode: 'queue', input: { content: [{ type: 'event', name: 'choice', data: { choiceId, selected } }] } });
    if (a.values.json) print(r);
    else console.log(`${r.inputId} ${r.disposition}`);
    return 0;
  } finally {
    client.close();
  }
}

/** `aio plan [on | off | default]` (feature `session.config`): `session.config.set { mode }`; without a value, the session's mode. */
async function planCmd(a: CliArgs): Promise<number> {
  const value = a.rest.join(' ').trim();
  if (value && !['on', 'off', 'default'].includes(value)) throw new ConfigError('usage: aio plan [on | off | default] [--session <key>] [--json]');
  const client = await LocalClient.connect(await socketOf(a));
  try {
    const sessionKey = await sessionOf(a);
    try {
      const set = value ? ((await client.setSessionConfig(sessionKey, { mode: value === 'on' ? 'plan' : 'default' })) as Awaited<ReturnType<LocalClient['setSessionConfig']>> & { applies?: string }) : undefined;
      const v = set ?? (await client.sessionConfig(sessionKey));
      if (a.values.json) print(v);
      else if (!set) console.log(`plan ${v.mode === 'plan' ? 'on' : 'off'} on ${v.harness.instance} (${v.harness.kind})${v.harness.plan ? '' : ' · this harness has no plan mode'}`);
      else console.log(`plan ${set.mode === 'plan' ? 'on' : 'off'} ${appliesLine(set.applies, set.harness.kind)}`);
      return 0;
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      if (e.code === 'forbidden') return refused(e, 77);
      if (e.code === 'unsupported' || e.code === 'not_found') return refused(e, 65);
      return await placeRefusal(client, e, 'plan', 'session.config');
    }
  } finally {
    client.close();
  }
}

/** One topic as `aio topic list` prints it. */
function topicLine(t: Topic): string {
  return [t.id, t.state, t.sessionKey, new Date(t.lastActiveAt).toISOString(), t.title !== undefined ? JSON.stringify(t.title) : '-'].join('  ');
}

/**
 * `aio topic list [--conversation <c> | --session <key>]` / `aio topic switch <conversation>
 * (<topic id> | --new [--title <t>]) [--op-id <id>]` (`topic.list` / `topic.switch`, decision 6).
 * Exit codes: 0; 65 unknown_topic, unknown_conversation; 77 not allowed; 69 an older daemon.
 */
async function topicCmd(a: CliArgs): Promise<number> {
  const [op = 'list', ...more] = a.cmd === 'topics' ? ['list', ...a.rest] : a.rest;
  // The arguments first: a usage error is 2 whether or not a daemon runs.
  let ask: (c: LocalClient) => Promise<void>;
  if (op === 'list' || op === 'ls') {
    if (more.length) throw new ConfigError(`aio topic list: unexpected ${more.join(' ')}`);
    const conversation = str(a, 'conversation');
    const sessionKey = str(a, 'session');
    if (conversation !== undefined && sessionKey !== undefined) throw new ConfigError('aio topic list: --conversation or --session, not both');
    ask = async (c) => {
      const ts = await c.topicList({ ...(conversation !== undefined ? { conversation } : {}), ...(sessionKey !== undefined ? { sessionKey } : {}) });
      if (a.values.json) print(ts);
      else for (const t of ts) console.log(topicLine(t));
      if (!ts.length && !a.values.json) console.error('no topics (only flat conversations have them)');
    };
  } else if (op === 'switch') {
    const [conversation, topicId, ...extra] = more;
    const fresh = a.values.new === true;
    if (!conversation || extra.length || (fresh ? topicId !== undefined : topicId === undefined) || (!fresh && str(a, 'title') !== undefined))
      throw new ConfigError('usage: aio topic switch <conversation> (<topic id> | --new [--title <t>]) [--op-id <id>] (aio topic list shows them)');
    const opId = str(a, 'op-id');
    const title = str(a, 'title');
    ask = async (c) => {
      const r = await c.call<TopicSwitchResult>('topic.switch', { conversation, ...(fresh ? { new: title !== undefined ? { title } : {} } : { topicId }), ...(opId !== undefined ? { opId } : {}) });
      if (a.values.json) print(r);
      else console.log(`${r.created ? 'new topic' : 'switched to'} ${topicLine(r.topic)}${r.previous ? `\n(was ${r.previous.id})` : ''}`);
    };
  } else throw new ConfigError(`unknown topic command ${op} (list, switch)`);
  const client = await LocalClient.connect(await socketOf(a));
  try {
    await ask(client);
    return 0;
  } catch (e) {
    if (!(e instanceof CommandError)) throw e;
    if (e.code === 'unknown_topic' || e.code === 'unknown_conversation') return refused(e, 65, 'aio topic list shows the topics and their conversations');
    if (e.code === 'forbidden' || e.code === 'unauthorized') return refused(e, 77);
    if (e.code === 'invalid_frame' || e.code === 'op_id_conflict') return refused(e, 2, e.code === 'op_id_conflict' ? '--op-id names another command: give a new one' : undefined);
    throw e;
  } finally {
    client.close();
  }
}

/**
 * `aio events [--session <key>] [--tier …] [--from <seq>] [--follow]`: the session's events as JSON
 * lines (`SessionEvent`; a snapshot is a `native` event `agents-io.snapshot`), up to the log's head,
 * or on (`--follow`) until Ctrl-C or the daemon goes away.
 */
async function eventsCmd(a: CliArgs): Promise<number> {
  if (a.rest.length) throw new ConfigError(`aio events: unexpected ${a.rest.join(' ')} (the session is --session <key>)`);
  const client = await LocalClient.connect(await socketOf(a));
  const follow = a.values.follow === true;
  const from = str(a, 'from') !== undefined ? Number(str(a, 'from')) : undefined;
  let stop = false;
  let sub: Awaited<ReturnType<LocalClient['subscribe']>> | undefined;
  const onSig = () => {
    stop = true;
    void sub?.close();
  };
  process.on('SIGINT', onSig);
  process.on('SIGTERM', onSig);
  process.stdout.on('error', onSig); // EPIPE: the reader went away
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    sub = await client.subscribe({ sessionKey: await sessionOf(a), tier: (str(a, 'tier') ?? 'full') as Tier, ...(from !== undefined ? { fromSeq: from } : {}) });
    const head = sub.head;
    // Nothing after --from: done at once (no snapshot comes for a cursor inside the log).
    if (!follow && from !== undefined && from >= head) return 0;
    const it = sub[Symbol.asyncIterator]();
    for (;;) {
      // Without --follow, a log that goes quiet before its head (it never should) ends after 5 s.
      const late = follow ? undefined : new Promise<null>((r) => (timer = setTimeout(() => r(null), 5000)));
      const next = await (late ? Promise.race([it.next(), late]) : it.next());
      if (timer) clearTimeout(timer);
      if (!next || next.done) break;
      process.stdout.write(JSON.stringify(next.value) + '\n');
      if (!follow && next.value.seq >= head) break;
    }
    return 0;
  } catch (e) {
    if (stop) return 0;
    if (e instanceof CommandError) return emitCliError(a, e);
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
    process.off('SIGINT', onSig);
    process.off('SIGTERM', onSig);
    process.stdout.off('error', onSig);
    await sub?.close().catch(() => undefined);
    client.close();
  }
}

/** `aio machines [--json]` (`machines`, feature `session.placement`): where a session can run. */
async function statusCmd(a: CliArgs): Promise<number> {
  const client = await LocalClient.connect(await socketOf(a));
  try {
    let s: HostStatusAnswer;
    try {
      s = await client.hostStatus();
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      return await placeRefusal(client, e, 'status', 'host.status');
    }
    if (a.values.json) print(s);
    else for (const line of hostStatusLines(s)) console.log(line);
    return 0;
  } finally {
    client.close();
  }
}

async function machinesCmd(a: CliArgs): Promise<number> {
  const client = await LocalClient.connect(await socketOf(a));
  try {
    let ms: PlacementMachine[];
    try {
      ms = await client.machines();
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      return await placeRefusal(client, e, 'machines', 'session.placement');
    }
    if (a.values.json) {
      print({ machines: ms });
      return 0;
    }
    for (const m of ms) {
      const pane = m.pane ? `herdr ${m.pane.state ?? 'yes'} (default ${m.pane.default})` : 'no herdr';
      // In maintenance: why and until when, and whether it is connected underneath.
      const state = m.maintenance ? `maintenance (${m.connectionState === 'away' ? 'offline' : 'connected'}): ${m.maintenance.why}${m.maintenance.until !== undefined ? `, back ${new Date(m.maintenance.until).toISOString()}` : ''}, by ${m.maintenance.by}` : m.state;
      const parts = [m.name, state, m.kinds.join(',') || 'no harnesses', m.defaultCwd ?? '-', pane];
      if (m.activeHarnesses !== undefined && m.limits?.maxConcurrentHarnesses !== undefined) {
        parts.push(`harnesses ${m.activeHarnesses}/${m.limits.maxConcurrentHarnesses}`);
      } else if (m.activeHarnesses !== undefined) {
        parts.push(`harnesses ${m.activeHarnesses}`);
      } else if (m.limits?.maxConcurrentHarnesses !== undefined) {
        parts.push(`max ${m.limits.maxConcurrentHarnesses} harnesses`);
      }
      if (m.wsUrl) parts.push(m.wsUrl);
      // What its executor keeps for the agents there: `aio skill: 3 in place, 1 refused (<path>: unsafe, <why>)`.
      if (m.agentTools) parts.push(formatAgentTools(m.agentTools));
      console.log(parts.join('  '));
    }
    return 0;
  } finally {
    client.close();
  }
}

/**
 * `aio machine down <machine> --why <text> [--until <30m | 2h | ISO time>]`, `aio machine up <machine>`
 * (`machine.state.set`, feature `machine.state`): the owner, or one of the owner's agents from its session. The
 * change is a `machine` event the IO rules route (by default to the sessions it concerns and the owner's inbox).
 * Exit codes: 0; 2 usage; 65 refused (`machine_unknown`, `bad_request`); 69 an older daemon; 77 not allowed.
 */
async function machineCmd(a: CliArgs): Promise<number> {
  const usage = 'usage: aio machine down <machine> --why <text> [--until <30m | 2h | ISO time>] [--json] | aio machine up <machine> [--json]';
  const [verb, machine, ...more] = a.rest;
  if ((verb !== 'down' && verb !== 'up') || !machine?.trim() || more.length) throw new ConfigError(usage);
  const why = str(a, 'why')?.trim();
  const untilRaw = str(a, 'until');
  if (verb === 'up' && (why !== undefined || untilRaw !== undefined)) throw new ConfigError(`aio machine up takes no --why or --until (${usage})`);
  if (verb === 'down' && !why) throw new ConfigError(`aio machine down needs --why "<what is being done>" (${usage})`);
  let until: number | undefined;
  if (untilRaw !== undefined) {
    until = parseUntil(untilRaw, Date.now());
    if (until === undefined) throw new ConfigError(`aio machine down: --until ${JSON.stringify(untilRaw)} is not a time (30m, 2h, 1d, an ISO time or epoch ms)`);
  }
  let client: LocalClient;
  try {
    client = await connectReach(a);
  } catch (e) {
    if (e instanceof CommandError) return emitCliError(a, e);
    throw e;
  }
  try {
    const r = await client.machineStateSet({ machine: machine.trim(), state: verb === 'down' ? 'maintenance' : 'ready', ...(why ? { why } : {}), ...(until !== undefined ? { until } : {}) });
    if (a.values.json) print(r);
    else if (r.maintenance) console.log(`${maintenanceText(r.machine, r.maintenance)}${r.changed ? '' : ' (already so)'}`);
    else console.log(`${r.machine} is ${r.state}${r.changed ? ' (maintenance ended)' : ' (it was not in maintenance)'}`);
    return 0;
  } catch (e) {
    if (!(e instanceof CommandError)) throw e;
    if (e.code === 'invalid_frame' || /not a method|not supported/.test(e.message)) {
      console.error('aio: this daemon is older: it has no machine.state (upgrade it)');
      return 69;
    }
    if (e.code === 'machine_unknown' || e.code === 'bad_request') return emitCliError(a, e, 65);
    return emitCliError(a, e);
  } finally {
    client.close();
  }
}

/** `aio features [--json]` (`client.features`): what this daemon speaks, one per line. */
async function featuresCmd(a: CliArgs): Promise<number> {
  const client = await LocalClient.connect(await socketOf(a));
  try {
    const features = await client.features();
    if (a.values.json) print({ features });
    else for (const f of features) console.log(f);
    return 0;
  } finally {
    client.close();
  }
}

/** `aio run cancel <run id> [--reason <text>]` (`run.cancel`): a run that ended already is not an error. */
async function runCancel(a: CliArgs): Promise<number> {
  const [, runId, ...more] = a.rest;
  if (!runId || more.length) throw new ConfigError('usage: aio run cancel <run id> [--reason <text>]');
  const id = runId.startsWith('run:') ? runId.slice(4) : runId;
  const client = await hostClient(a);
  try {
    try {
      print(await client.runCancel(id, str(a, 'reason')));
      return 0;
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      if (e.code === 'run_ended') {
        print({ runId: id, cancelled: false, reason: 'run_ended' });
        return 0;
      }
      if (e.code === 'unknown_run') return refused(e, 65, 'check active runs with aio dispatched or aio items');
      throw e;
    }
  } finally {
    client.close();
  }
}

/** `aio compact [--session <key>] [--input-id <id>]` (`session.compact`, CT-3). */
async function compactCmd(a: CliArgs): Promise<number> {
  if (a.rest.length) throw new ConfigError(`aio compact: unexpected ${a.rest.join(' ')} (the session is --session <key>)`);
  const client = await hostClient(a);
  try {
    const sessionKey = await sessionOf(a);
    try {
      print(await client.sessionCompact({ sessionKey, ...(str(a, 'input-id') !== undefined ? { inputId: str(a, 'input-id')! } : {}) }));
      return 0;
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      if (e.code === 'busy') return refused(e, 75, `it compacts only while quiet: aio wait ${sessionKey} --for turn, then again`);
      if (e.code === 'not_live') return refused(e, 65, 'only a session with an open harness compacts: aio prewarm, or send it input first');
      if (e.code === 'unsupported' || e.code === 'not_found') return refused(e, 65);
      throw e;
    }
  } finally {
    client.close();
  }
}

/** `aio prewarm [--session <key>]` (`session.prewarm`). */
async function prewarmCmd(a: CliArgs): Promise<number> {
  if (a.rest.length) throw new ConfigError(`aio prewarm: unexpected ${a.rest.join(' ')} (the session is --session <key>)`);
  const client = await hostClient(a);
  try {
    try {
      print(await client.sessionPrewarm({ sessionKey: await sessionOf(a) }));
      return 0;
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      if (e.code === 'not_found' || e.code === 'unsupported') return refused(e, 65, 'aio sessions lists the sessions this daemon knows');
      throw e;
    }
  } finally {
    client.close();
  }
}

/** `aio history <cursor> [--scope thread|chat] [--limit n]` (`history.read`). */
async function historyCmd(a: CliArgs): Promise<number> {
  const [cursor, ...more] = a.rest;
  if (!cursor || !/^\d+$/.test(cursor) || more.length) throw new ConfigError('usage: aio history <cursor> [--scope thread|chat] [--limit n]   (the cursor of an aio tail item)');
  const limit = str(a, 'limit') !== undefined ? Number(str(a, 'limit')) : undefined;
  if (limit !== undefined && limit > 200) throw new ConfigError('--limit: at most 200');
  const client = await hostClient(a);
  try {
    print(await client.historyRead({ cursor: Number(cursor), scope: (str(a, 'scope') ?? 'thread') as 'thread' | 'chat', ...(limit !== undefined ? { limit } : {}) }));
    return 0;
  } finally {
    client.close();
  }
}

/** `aio blob stat <ref> | get <ref> [-o <file>] | put <file | -> [--mime] [--blob-name]` (`blob.*`). */
async function blobCmd(a: CliArgs): Promise<number> {
  const [op, arg, ...more] = a.rest;
  const usage = 'usage: aio blob stat <ref> | aio blob get <ref> [-o <file>] | aio blob put <file | -> [--mime <type>] [--blob-name <n>]';
  if (!op || !arg || more.length || !['stat', 'get', 'put'].includes(op)) throw new ConfigError(usage);
  const out = str(a, 'output');
  if (op === 'get' && out === undefined && process.stdout.isTTY) throw new ConfigError('aio blob get: stdout is a terminal: give -o <file>, or pipe it');
  let bytes: Buffer | undefined;
  if (op === 'put') {
    if (arg === '-') {
      if (process.stdin.isTTY) throw new ConfigError('aio blob put -: stdin is a terminal (pipe the bytes, or give a file)');
      const chunks: Buffer[] = [];
      for await (const c of process.stdin) chunks.push(c as Buffer);
      bytes = Buffer.concat(chunks);
    } else {
      try {
        bytes = readFileSync(arg);
      } catch (e) {
        throw new ConfigError(`cannot read ${arg}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
      }
    }
  }
  const client = await hostClient(a);
  try {
    if (op === 'stat') {
      const r = await client.blobStat(arg);
      print(r);
      if (r === null) console.error(`no blob ${arg} (or not one this token may read)`);
      return r === null ? 1 : 0;
    }
    if (op === 'get') {
      const b = await client.readBlob(arg);
      if (out !== undefined) {
        writeFileSync(out, b);
        console.error(`${b.byteLength} bytes to ${out}`);
      } else await new Promise<void>((done, fail) => process.stdout.write(b, (e) => (e ? fail(e) : done())));
      return 0;
    }
    // --blob-name, not --name: --name is every command's connection name (COMMON_HELP).
    const name = str(a, 'blob-name') ?? (arg === '-' ? undefined : basename(arg));
    print(await client.writeBlob(new Uint8Array(bytes!.buffer, bytes!.byteOffset, bytes!.byteLength), { ...(str(a, 'mime') !== undefined ? { mime: str(a, 'mime')! } : {}), ...(name !== undefined ? { name } : {}) }));
    return 0;
  } finally {
    client.close();
  }
}

/** `aio overview` (`overview.read`): a read-only snapshot for management, as JSON. */
async function overviewCmd(a: CliArgs): Promise<number> {
  if (a.rest.length) throw new ConfigError('usage: aio overview');
  const client = await hostClient(a);
  try {
    print(await client.call('overview.read'));
    return 0;
  } finally {
    client.close();
  }
}

/** `aio scopes [<scope>]` (`scopes.list` / `scopes.channels`, feature `inbox.scopes`). */
async function scopesCmd(a: CliArgs): Promise<number> {
  const [scope, ...more] = a.rest;
  if (more.length) throw new ConfigError('usage: aio scopes [<scope>]   (agent:<name>, or the agent\'s name)');
  const client = await hostClient(a);
  try {
    print(scope === undefined ? await client.call('scopes.list') : await client.call('scopes.channels', { scope }));
    return 0;
  } finally {
    client.close();
  }
}

/** `aio message-ack --route <json> --message-id <id> --state …` (`message.ack`). */
async function messageAckCmd(a: CliArgs): Promise<number> {
  if (a.rest.length) throw new ConfigError('usage: aio message-ack --route <route json> --message-id <id> --state working|done|failed|none');
  const route = json<ReplyRoute>(need(a, 'route'), '--route');
  const messageId = need(a, 'message-id');
  const state = need(a, 'state') as 'working' | 'done' | 'failed' | 'none';
  const client = await hostClient(a);
  try {
    try {
      print(await client.messageAck({ route, messageId, state }));
      return 0;
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      if (e.code === 'unsupported') return refused(e, 65, 'this channel has no marks on messages');
      throw e;
    }
  } finally {
    client.close();
  }
}

/** `aio send --update …` (`deliver.update`): edit (with --final, finalize) a message `aio send` sent. */
async function sendUpdate(a: CliArgs): Promise<number> {
  const route = json<ReplyRoute>(need(a, 'route'), '--route');
  const operationId = need(a, 'operation-id');
  const providerMessageId = need(a, 'provider-message-id');
  const sequence = Number(need(a, 'sequence'));
  const message = await sendMessage(a, route);
  const client = await hostClient(a);
  try {
    const r = await client.deliverUpdate({ operationId, route, providerMessageId, message, sequence, ...(a.values.final ? { final: true } : {}) });
    print(r);
    return r.status === 'delivered' ? 0 : 1;
  } finally {
    client.close();
  }
}

/** `aio conversation create …` (`conversation.create`): a conversation the channel makes, e.g. a group. */
async function conversationCmd(a: CliArgs): Promise<number> {
  const [op, ...more] = a.rest;
  const usage = 'usage: aio conversation create --operation-id <id> --channel <c> --account <a> --title <name> [--description <d>] [--owner <id>] [--member <id> …]';
  if (op !== 'create' || more.length) throw new ConfigError(usage);
  const owners = list(a, 'owner');
  if (owners.length > 1) throw new ConfigError(`${usage}\n(one --owner)`);
  const req = {
    operationId: need(a, 'operation-id'),
    channel: need(a, 'channel'),
    account: need(a, 'account'),
    name: need(a, 'title'),
    ...(str(a, 'description') !== undefined ? { description: str(a, 'description')! } : {}),
    ...(owners.length ? { owner: owners[0]! } : {}),
    ...(list(a, 'member').length ? { members: list(a, 'member') } : {}),
  };
  const client = await hostClient(a);
  try {
    try {
      print(await client.conversationCreate(req));
      return 0;
    } catch (e) {
      if (!(e instanceof CommandError)) throw e;
      if (e.code === 'unsupported') return refused(e, 65, 'this channel cannot make conversations');
      throw e;
    }
  } finally {
    client.close();
  }
}

const skillCmd = async (a: CliArgs): Promise<number> =>
  (await import('./skill-cmd.js')).runDaemonSkill({
    rest: a.rest,
    values: a.values,
    ...(typeof a.values.dir === 'string' ? { dir: a.values.dir } : {}),
    ...(a.values.json === true ? { json: true } : {}),
    configPath: cliTenant ? cliTenant.path : str(a, 'config'),
    env: await cliEnv(),
    ...(cliTenant ? { tenant: cliTenant } : {}),
  });

const COMMANDS: Record<string, (a: CliArgs) => Promise<number>> = { serve, doctor, tenant: tenantCmd, skill: skillCmd, attach, tui, input, new: newSession, models, providers: providersCmd, settings: settingsCmd, presets: presetsCmd, model: (a) => runConfigCmd(a, 'model'), effort: (a) => runConfigCmd(a, 'effort'), sessions, archive: (a) => archiveCmd(a, true), unarchive: (a) => archiveCmd(a, false), rename: renameCmd, role: roleCmd, info: infoCmd, files: filesCmd, item: itemCmd, diff: diffCmd, git: gitCmd, fs: fsCmd, requests: requestsCmd, rules: rulesCmd, deliveries: deliveriesCmd, items: itemsCmd, close: closeCmd, session: sessionCmd, watch, wait: waitCmd, dispatched: dispatchedCmd, notify: notifyCmd, tell: tellCmd, ask: askCmd, retire: retireCmd, listen: listenCmd, timer: timerCmd, timers: timersCmd, whoami: whoamiCmd, agents: agentsCmd, answer: answerCmd, run: runCmd, send, tail, ack, redispatch, schedule, bindings, explain, verify, backend, replay, fault, 'console-link': consoleLink, console: consoleLink, stop: stopCmd, choose: chooseCmd, plan: planCmd, topic: topicCmd, topics: topicCmd, events: eventsCmd, machines: machinesCmd, status: statusCmd, machine: machineCmd, features: featuresCmd, compact: compactCmd, prewarm: prewarmCmd, history: historyCmd, blob: blobCmd, overview: overviewCmd, scopes: scopesCmd, 'message-ack': messageAckCmd, conversation: conversationCmd };

/** A command of the CLI's own (its help and the pointers to elsewhere included): known without loading any module. */
export function isOwnCommand(name: string): boolean {
  return Object.hasOwn(COMMANDS, name) || name === 'help' || name === 'e2e' || name === 'exec';
}

/**
 * A command a built-in harness kind adds (`HarnessModule.cli`; Claude Code's `tui-bridge`, which its
 * terminal UI starts), with the positional arguments after its name. The CLI's own commands come first.
 */
async function kindCommand(a: CliArgs): Promise<((a: CliArgs) => Promise<number>) | undefined> {
  const { builtinHarnesses } = await import('./bundle.js');
  const run = builtinHarnesses.cliCommand(a.cmd);
  return run ? async () => run({ argv: a.rest, env: await cliEnv() }) : undefined;
}

/**
 * A command a `use: "module"` harness instance's descriptor adds (`HarnessModule.cli`), found
 * through the config (`--config`, `$AIO_CONFIG`, `./aio.config.json`; a kind's helper gets the
 * daemon's as `TakeoverServices.config`): each such instance's module is imported, nothing is
 * built. After the CLI's own commands and the built-in kinds'. Two instances' modules adding the
 * name differently is a config error. A config that does not load adds none (`reason` says why).
 */
async function moduleKindCommand(a: CliArgs): Promise<{ run?: (a: CliArgs) => Promise<number>; reason?: string }> {
  const { harnessModuleCommands } = await import('@agents-io/kernel');
  let c;
  try {
    c = await configAsync(a, { channels: false });
  } catch (e) {
    if (e instanceof ConfigError) return { reason: e.message };
    throw e;
  }
  let found: { instance: string; run: (o: { argv: readonly string[]; env: Readonly<Record<string, string | undefined>> }) => Promise<number> } | undefined;
  for (const inst of Object.values(c.harnesses)) {
    if (inst.kind !== 'module') continue;
    const cli = await harnessModuleCommands({ name: inst.name, module: inst.launch as ModuleLaunch }).catch((e: Error) => {
      throw new ConfigError(e.message);
    });
    const run = cli?.[a.cmd];
    if (!run) continue;
    if (found && found.run !== run) throw new ConfigError(`harnesses.${inst.name}: cli ${JSON.stringify(a.cmd)}: harnesses.${found.instance} adds it too`);
    found = { instance: inst.name, run };
  }
  const run = found?.run;
  return run ? { run: async () => run({ argv: a.rest, env: await cliEnv() }) } : {};
}

/** `argv` as CLI args for finding the config only (`--config`, `--env-file`), its other options left alone. */
function leniently(name: string, argv: string[]): CliArgs {
  try {
    const { values } = parseArgs({ args: argv, allowPositionals: true, strict: false, options: { config: { type: 'string' }, 'env-file': { type: 'string' } } });
    return { cmd: name, values: { config: typeof values.config === 'string' ? values.config : undefined, 'env-file': typeof values['env-file'] === 'string' ? values['env-file'] : undefined }, rest: [] };
  } catch {
    return { cmd: name, values: {}, rest: [] };
  }
}

/** The command name in `argv` (its first positional), read leniently: before its own options are known. */
function commandName(argv: string[]): string | undefined {
  try {
    return parseArgs({ args: argv, allowPositionals: true, strict: false, options: { config: { type: 'string' }, 'env-file': { type: 'string' }, socket: { type: 'string' } } }).positionals[0];
  } catch {
    return undefined;
  }
}

/**
 * Run a command a feature module adds (`ModuleManifest.cli`): its own options and the CLI's common
 * ones (`--config`, `--env-file`, `--socket`, `--help`) are parsed here, anything else is a usage error.
 */
async function runModuleCommand(name: string, c: ModuleCliCommand, argv: string[]): Promise<number> {
  const own = Object.fromEntries(Object.entries(c.options ?? {}).map(([k, t]) => [k, { type: t }])) as Record<string, { type: 'string' | 'boolean' }>;
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: { config: { type: 'string' }, 'env-file': { type: 'string' }, socket: { type: 'string' }, help: { type: 'boolean', short: 'h' }, ...own } });
  } catch (e) {
    throw new ConfigError(`${name}: ${(e as Error).message}`);
  }
  const values = parsed.values as Record<string, string | boolean | undefined>;
  if (values.help) {
    const { CLI_COMMON_OPTIONS } = await import('@agents-io/kernel');
    console.log(`aio ${name} ${c.usage}\n\ncommon: ${CLI_COMMON_OPTIONS.filter((o) => o !== 'help').map((o) => `--${o}`).join(' ')}`);
    return 0;
  }
  const positionals = parsed.positionals.slice(1);
  if (typeof values.session === 'string' && !values.session.trim()) throw new ConfigError(`${name}: --session must not be empty or blank`);
  const a: CliArgs = { cmd: name, values, rest: positionals };
  const { loadConfig } = await import('./defaults.js');
  return c.run({ options: values, positionals, env: await cliEnv(), socket: () => socketWithout(a, process.env) ?? socketFrom(loadConfig, a, process.env) });
}

/**
 * A command a feature module of the config's `modules` entries adds (a third party's), found through
 * the config (`--config`, `$AIO_CONFIG`, `./aio.config.json`): its modules are imported, nothing runs.
 * A config that does not load adds none.
 */
async function configModuleCommand(name: string, argv: string[]): Promise<ModuleCliCommand | undefined> {
  const { loadConfigModules } = await import('./defaults.js');
  let opts: LoadOptions = {};
  // TN-3: a tenant not in tenants.local has no module files of its own, so no commands of theirs.
  if (cliTenant && !cliTenant.local) return undefined;
  if (cliTenant) opts = { path: cliTenant.path, tenant: { name: cliTenant.name, local: true } };
  else try {
    const { values } = parseArgs({ args: argv, allowPositionals: true, strict: false, options: { config: { type: 'string' }, 'env-file': { type: 'string' } } });
    opts = { ...(typeof values.config === 'string' ? { path: values.config } : {}), ...(typeof values['env-file'] === 'string' ? { envFile: values['env-file'] } : {}) };
  } catch {
    return undefined;
  }
  try {
    return (await loadConfigModules(opts)).moduleRegistry.cliCommand(name)?.command;
  } catch (e) {
    if (e instanceof ConfigError) return undefined;
    throw e;
  }
}

async function runClientCommand(argv: string[]): Promise<number> {
  const usage =
    'usage: aio client list [--json] | aio client key <id> [--scope <s1,s2>]... [--agent <a>]... [--machine <m>]... [--cwd-root <path>]... [--harness <h>]... [--model <m>]... [--permission-mode <p>]... [--label <text>] [--json] | aio client rotate <id> [--json] | aio client revoke <id> [--json]';
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        config: { type: 'string' },
        'env-file': { type: 'string' },
        socket: { type: 'string' },
        name: { type: 'string' },
        scope: { type: 'string', multiple: true },
        scopes: { type: 'string', multiple: true },
        agent: { type: 'string', multiple: true },
        machine: { type: 'string', multiple: true },
        'cwd-root': { type: 'string', multiple: true },
        harness: { type: 'string', multiple: true },
        model: { type: 'string', multiple: true },
        'permission-mode': { type: 'string', multiple: true },
        label: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (e) {
    throw new ConfigError(`client: ${(e as Error).message}`);
  }
  const v = parsed.values;
  if (v.help) {
    console.log(commandHelp('client') ?? usage);
    return 0;
  }
  const [, sub, id, ...more] = parsed.positionals;
  const subs = ['list', 'ls', 'key', 'create', 'rotate', 'revoke'];
  if (!sub || !subs.includes(sub) || more.length > 0) throw new ConfigError(usage);
  const isList = sub === 'list' || sub === 'ls';
  if (isList ? id !== undefined : !id) throw new ConfigError(usage);
  const jsonOut = v.json === true;
  const a: CliArgs = {
    cmd: 'client',
    values: {
      ...(v.config !== undefined ? { config: v.config } : {}),
      ...(v['env-file'] !== undefined ? { 'env-file': v['env-file'] } : {}),
      ...(v.socket !== undefined ? { socket: v.socket } : {}),
      ...(v.name !== undefined ? { name: v.name } : {}),
    },
    rest: parsed.positionals.slice(1),
  };

  const splitMulti = (arr: string[] | undefined): string[] =>
    (arr ?? [])
      .flatMap((s) => s.split(','))
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

  const isCreate = sub === 'key' || sub === 'create';
  const rawScopes = [...splitMulti(v.scope), ...splitMulti(v.scopes)];
  const rawAgents = splitMulti(v.agent);
  const rawMachines = splitMulti(v.machine);
  const rawCwdRoots = (v['cwd-root'] ?? []).map((s) => s.trim()).filter((s) => s.length > 0);
  const rawHarnesses = splitMulti(v.harness);
  const rawModels = splitMulti(v.model);
  const rawPermissionModes = splitMulti(v['permission-mode']);
  if (!isCreate && (rawScopes.length || rawAgents.length || rawMachines.length || rawCwdRoots.length || rawHarnesses.length || rawModels.length || rawPermissionModes.length || v.label !== undefined)) {
    throw new ConfigError(`client ${sub}: --scope, --agent, --machine, --cwd-root, --harness, --model, --permission-mode and --label are only for key/create`);
  }

  let bounds: ClientKeyBounds | undefined;
  if (isCreate) {
    const b: ClientKeyBounds = {};
    if (rawAgents.length) b.agents = rawAgents;
    if (rawMachines.length) b.machines = rawMachines.includes('*') ? '*' : rawMachines;
    if (rawCwdRoots.length) b.cwdRoots = rawCwdRoots;
    if (rawHarnesses.length) b.harnesses = rawHarnesses;
    if (rawModels.length) b.models = rawModels.includes('*') ? '*' : rawModels;
    if (rawPermissionModes.length) b.permissionModes = rawPermissionModes;
    if (Object.keys(b).length > 0) bounds = b;
    for (const s of rawScopes) {
      if (!(CLIENT_KEY_SCOPES as readonly string[]).includes(s)) {
        throw new ConfigError(`unknown scope ${JSON.stringify(s)} (valid: ${CLIENT_KEY_SCOPES.join(', ')})`);
      }
    }
  }

  const { client, hello } = await hostClientHello(a);
  try {
    if (hello.features && !hello.features.includes('client.keys')) {
      throw new ConfigError('this daemon does not support scoped client keys (its host.hello lacks client.keys): restart it on this version first');
    }
    if (isList) {
      const r = await client.clientsList();
      if (jsonOut) {
        print(r);
        return 0;
      }
      if (!r.clients.length) {
        console.log('no scoped client keys');
        return 0;
      }
      for (const c of r.clients) {
        const scopes = c.scopes.length ? c.scopes.join(',') : '(none)';
        console.log(`${c.id}\t${c.keyId}\tscopes=${scopes}\tconnections=${c.connections}${c.label ? `\tlabel=${c.label}` : ''}`);
      }
      return 0;
    }
    if (sub === 'revoke') {
      const r = await client.clientsKey(id!, 'revoke');
      if (jsonOut) {
        print(r);
        return 0;
      }
      console.error(`client key ${r.client}: ${r.revoked ? 'revoked' : 'did not exist'}; ${r.closed} connection(s) closed`);
      return 0;
    }
    if (sub === 'rotate') {
      const r = await client.clientsKey(id!, 'rotate');
      if (jsonOut) {
        print(r);
        return 0;
      }
      console.error(`rotated client key ${r.client} (key id ${r.keyId}); the old key no longer works, ${r.closed} connection(s) closed. Shown this once: the daemon keeps only its SHA-256.`);
      console.log(r.key);
      return 0;
    }
    const r = await client.clientsKey(id!, 'issue', {
      scopes: rawScopes as ClientKeyScope[],
      ...(bounds !== undefined ? { bounds } : {}),
      ...(v.label !== undefined ? { label: v.label } : {}),
    });
    if (jsonOut) {
      print(r);
      return 0;
    }
    console.error(`issued client key ${r.client} (key id ${r.keyId}, scopes: ${r.scopes?.length ? r.scopes.join(', ') : '(none)'}). Shown this once: the daemon keeps only its SHA-256. Use as Authorization: Bearer <key> or the agents-io.bearer.<key> subprotocol on /ws.`);
    console.log(r.key);
    return 0;
  } finally {
    client.close();
  }
}

async function runPaneCommand(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const { readConfigFile } = await import('@agents-io/kernel');
  const { StartupPolicyCliError, applyStartupPolicyUpdate, formatStartupPolicy, normalizeStartupPolicy } = await import('@agents-io/protocol');
  const { writeFileAtomic } = await import('./tenants.js');
  const paneUsage =
    'usage: aio pane startup-policy [--local | --agent <name>] [set [--trust ask|auto|clear] [--cosmetic ask|auto|clear] [--bypass-warning ask|auto|clear] [--api-key ask|auto|clear] [--hooks ask|auto|clear] [--trust-root <path> ...] [--clear-trust-roots] | clear] [--config <path>] [--json]';
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        config: { type: 'string' },
        'env-file': { type: 'string' },
        local: { type: 'boolean' },
        agent: { type: 'string' },
        trust: { type: 'string' },
        cosmetic: { type: 'string' },
        'bypass-warning': { type: 'string' },
        'api-key': { type: 'string' },
        hooks: { type: 'string' },
        'trust-root': { type: 'string', multiple: true },
        'clear-trust-roots': { type: 'boolean' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (e) {
    const msg = (e as Error).message;
    if (argv.includes('--json')) console.log(JSON.stringify({ ok: false, error: msg }));
    else console.error(`aio pane: ${msg}`);
    return 2;
  }

  const values = parsed.values;
  const jsonOut = values.json === true;
  const emitErr = (msg: string, code: 1 | 2 = 2): number => {
    if (jsonOut) console.log(JSON.stringify({ ok: false, error: msg }));
    else console.error(`aio pane: ${msg}`);
    return code;
  };

  if (values.help) {
    console.log(commandHelp('pane') ?? paneUsage);
    return 0;
  }

  const [, sub, op, ...extra] = parsed.positionals;
  if (sub !== 'startup-policy' || extra.length > 0 || (op !== undefined && op !== 'set' && op !== 'clear')) {
    return emitErr(paneUsage, 2);
  }
  if (values.local && values.agent !== undefined) {
    return emitErr('specify either --local or --agent <name>, not both', 2);
  }
  if (values.agent !== undefined && !values.agent.trim()) {
    return emitErr('--agent requires an agent name', 2);
  }
  const hasPolicyFlags =
    values.trust !== undefined ||
    values.cosmetic !== undefined ||
    values['bypass-warning'] !== undefined ||
    values['api-key'] !== undefined ||
    values.hooks !== undefined ||
    values['trust-root'] !== undefined ||
    values['clear-trust-roots'] === true;
  if (op !== 'set' && hasPolicyFlags) {
    return emitErr(paneUsage, 2);
  }

  const cfgOpts = cliTenant
    ? { path: cliTenant.path, env }
    : { ...(typeof values.config === 'string' ? { path: values.config } : {}), env };
  let cfgPath: string;
  let rawVal: unknown;
  try {
    ({ path: cfgPath, raw: rawVal } = readConfigFile(cfgOpts));
  } catch (e) {
    return emitErr((e as Error).message, 2);
  }
  if (!existsSync(cfgPath)) return emitErr(`no config file at ${cfgPath}`, 2);
  if (!rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) {
    return emitErr(`${cfgPath}: not a JSON object`, 2);
  }
  const raw = rawVal as Record<string, unknown>;
  const isPlainObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  const writeConfigRaw = (nextRaw: Record<string, unknown>) => {
    const real = realpathSync(cfgPath);
    writeFileAtomic(real, JSON.stringify(nextRaw, null, 2) + '\n', statSync(real).mode & 0o7777);
  };

  const agentName = values.agent?.trim();
  if (agentName !== undefined) {
    if (!isPlainObj(raw.agents) || !Object.hasOwn(raw.agents, agentName) || !isPlainObj(raw.agents[agentName])) {
      return emitErr(`unknown agent ${JSON.stringify(agentName)} in ${cfgPath}`, 2);
    }
    const agentObj = raw.agents[agentName] as Record<string, unknown>;
    const current = isPlainObj(agentObj.startupPolicy) ? normalizeStartupPolicy(agentObj.startupPolicy as PaneStartupPolicy) : undefined;
    if (op === undefined) {
      if (jsonOut) {
        print({ target: 'agent', agent: agentName, startupPolicy: current ?? {}, configured: current !== undefined, configPath: cfgPath });
      } else {
        console.log(formatStartupPolicy(current));
      }
      return 0;
    }
    if (op === 'clear') {
      if ('startupPolicy' in agentObj) {
        const nextAgent = { ...agentObj };
        delete nextAgent.startupPolicy;
        writeConfigRaw({ ...raw, agents: { ...(raw.agents as Record<string, unknown>), [agentName]: nextAgent } });
      }
      if (jsonOut) {
        print({ target: 'agent', agent: agentName, startupPolicy: {}, configured: false, cleared: true, configPath: cfgPath });
      } else {
        console.log(`cleared startupPolicy for agent ${agentName}`);
      }
      return 0;
    }
    let nextPolicy: PaneStartupPolicy | undefined;
    try {
      nextPolicy = applyStartupPolicyUpdate(current, {
        ...(values.trust !== undefined ? { trust: values.trust } : {}),
        ...(values.cosmetic !== undefined ? { cosmetic: values.cosmetic } : {}),
        ...(values['bypass-warning'] !== undefined ? { bypassWarning: values['bypass-warning'] } : {}),
        ...(values['api-key'] !== undefined ? { apiKey: values['api-key'] } : {}),
        ...(values.hooks !== undefined ? { hooks: values.hooks } : {}),
        ...(values['trust-root'] !== undefined ? { trustRoots: values['trust-root'] } : {}),
        ...(values['clear-trust-roots'] ? { clearTrustRoots: true } : {}),
      });
    } catch (e) {
      if (e instanceof StartupPolicyCliError) return emitErr(e.message, e.exitCode);
      throw e;
    }
    const nextAgent = { ...agentObj };
    if (nextPolicy !== undefined) nextAgent.startupPolicy = nextPolicy;
    else delete nextAgent.startupPolicy;
    writeConfigRaw({ ...raw, agents: { ...(raw.agents as Record<string, unknown>), [agentName]: nextAgent } });
    if (jsonOut) {
      print({ target: 'agent', agent: agentName, startupPolicy: nextPolicy ?? {}, configured: nextPolicy !== undefined, configPath: cfgPath });
    } else {
      console.log(formatStartupPolicy(nextPolicy));
    }
    return 0;
  }

  // `--local` (default)
  if (raw.executors !== undefined && !isPlainObj(raw.executors)) {
    return emitErr(`${cfgPath}: executors must be a JSON object`, 2);
  }
  const executors = isPlainObj(raw.executors) ? raw.executors : undefined;
  const localVal = executors?.local;
  if (localVal !== undefined && localVal !== true && localVal !== false && !isPlainObj(localVal)) {
    return emitErr(`${cfgPath}: executors.local must be a boolean or object`, 2);
  }
  const localObj = isPlainObj(localVal) ? localVal : undefined;
  if (localObj?.pane !== undefined && !isPlainObj(localObj.pane)) {
    return emitErr(`${cfgPath}: executors.local.pane must be a JSON object`, 2);
  }
  const paneObj = isPlainObj(localObj?.pane) ? localObj.pane : undefined;
  const current = isPlainObj(paneObj?.startupPolicy) ? normalizeStartupPolicy(paneObj.startupPolicy as PaneStartupPolicy) : undefined;

  if (op === undefined) {
    if (jsonOut) {
      print({ target: 'local', startupPolicy: current ?? {}, configured: current !== undefined, configPath: cfgPath });
    } else {
      console.log(formatStartupPolicy(current));
    }
    return 0;
  }

  if (op === 'clear') {
    if (localObj && paneObj && 'startupPolicy' in paneObj) {
      const nextPane = { ...paneObj };
      delete nextPane.startupPolicy;
      const nextLocal = { ...localObj };
      if (Object.keys(nextPane).length > 0) nextLocal.pane = nextPane;
      else delete nextLocal.pane;
      writeConfigRaw({ ...raw, executors: { ...(executors ?? {}), local: nextLocal } });
    }
    if (jsonOut) {
      print({ target: 'local', startupPolicy: {}, configured: false, cleared: true, configPath: cfgPath });
    } else {
      console.log('cleared startupPolicy for local');
    }
    return 0;
  }

  if (localVal === undefined || localVal === false) {
    return emitErr('executors.local is not enabled; enable executors.local in config first', 2);
  }
  let nextPolicy: PaneStartupPolicy | undefined;
  try {
    nextPolicy = applyStartupPolicyUpdate(current, {
      ...(values.trust !== undefined ? { trust: values.trust } : {}),
      ...(values.cosmetic !== undefined ? { cosmetic: values.cosmetic } : {}),
      ...(values['bypass-warning'] !== undefined ? { bypassWarning: values['bypass-warning'] } : {}),
      ...(values['api-key'] !== undefined ? { apiKey: values['api-key'] } : {}),
      ...(values.hooks !== undefined ? { hooks: values.hooks } : {}),
      ...(values['trust-root'] !== undefined ? { trustRoots: values['trust-root'] } : {}),
      ...(values['clear-trust-roots'] ? { clearTrustRoots: true } : {}),
    });
  } catch (e) {
    if (e instanceof StartupPolicyCliError) return emitErr(e.message, e.exitCode);
    throw e;
  }
  const nextPane = { ...(paneObj ?? {}) };
  if (nextPolicy !== undefined) nextPane.startupPolicy = nextPolicy;
  else delete nextPane.startupPolicy;
  const nextLocal = { ...(localObj ?? {}) };
  if (Object.keys(nextPane).length > 0) nextLocal.pane = nextPane;
  else delete nextLocal.pane;
  const nextExecutors = { ...(executors ?? {}), local: localVal === true && Object.keys(nextLocal).length === 0 ? true : nextLocal };
  writeConfigRaw({ ...raw, executors: nextExecutors });
  if (jsonOut) {
    print({ target: 'local', startupPolicy: nextPolicy ?? {}, configured: nextPolicy !== undefined, configPath: cfgPath });
  } else {
    console.log(formatStartupPolicy(nextPolicy));
  }
  return 0;
}

async function runSecretCommand(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const rest: string[] = [];
  let configPath: string | undefined;
  let hasDir = false;
  let skippedCmd = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!skippedCmd && arg === 'secret') {
      skippedCmd = true;
      continue;
    }
    if (arg === '--config') {
      const val = argv[++i];
      if (!val || val.startsWith('-')) throw new ConfigError('--config requires a path');
      configPath = val;
    } else if (arg.startsWith('--config=')) {
      const val = arg.slice('--config='.length);
      if (!val) throw new ConfigError('--config requires a path');
      configPath = val;
    } else if (arg === '--env-file') {
      const val = argv[++i];
      if (!val || val.startsWith('-')) throw new ConfigError('--env-file requires a path');
    } else if (arg.startsWith('--env-file=')) {
      // accepted common flag; secret values never come from env files
    } else {
      if (arg === '--dir' || arg.startsWith('--dir=')) hasDir = true;
      rest.push(arg);
    }
  }
  let dataDir: string | undefined;
  if (!hasDir && !env.AIO_SECRETS_DIR?.trim()) {
    const { readConfigFile } = await import('@agents-io/kernel');
    const resolveCfgPath = (baseDir: string, p: string): string => {
      const home = p === '~' || p.startsWith('~/') ? join(homedir(), p.slice(1)) : p;
      return isAbsolute(home) ? home : resolve(baseDir, home);
    };
    if (cliTenant) {
      const { path: cfgPath, raw } = readConfigFile({ path: cliTenant.path, env });
      if (raw && typeof raw === 'object' && !Array.isArray(raw) && typeof (raw as { dataDir?: unknown }).dataDir === 'string') {
        dataDir = resolveCfgPath(dirname(cfgPath), (raw as { dataDir: string }).dataDir);
      } else {
        dataDir = dirname(cfgPath);
      }
    } else {
      const { path: cfgPath, raw } = readConfigFile({ ...(configPath !== undefined ? { path: configPath } : {}), env });
      if (raw && typeof raw === 'object' && !Array.isArray(raw) && typeof (raw as { dataDir?: unknown }).dataDir === 'string') {
        dataDir = resolveCfgPath(dirname(cfgPath), (raw as { dataDir: string }).dataDir);
      }
    }
  }
  return runSecretCli(rest, { ...(dataDir !== undefined ? { dataDir } : {}), env });
}

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const prevBaseEnv = cliBaseEnv;
  cliBaseEnv = env;
  try {
    return await runMain(argv, env);
  } finally {
    cliBaseEnv = prevBaseEnv;
  }
}

async function runMain(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
  // The executor's operations: everything after `exec` is its own (options too), handed over as is.
  if (argv[0] === 'exec') return handOver(argv.slice(1));
  // `--tenant` (or $AIO_TENANT): every command, a module's too, against that tenant's home.
  const taken = takeTenant(argv);
  argv = taken.argv;
  cliTenant = undefined;
  const first = commandName(argv);
  // `aio --version` / `aio -V` (without shadowing `-v` / `--verbose`).
  if (first === undefined && (argv.includes('--version') || argv.includes('-V'))) {
    return printHostVersion(argv.includes('--json'), env);
  }
  const hostOnly = first === 'serve' || first === 'tenant' || first === 'host';
  if (taken.tenant !== undefined && hostOnly && taken.tenant !== 'default')
    throw new ConfigError(
      first === 'serve'
        ? 'aio serve runs the host with all its tenants; to serve one tenant directory alone: aio serve --config <tenant dir>/aio.config.json'
        : first === 'host'
          ? 'aio host acts on the host itself; drop --tenant'
          : 'aio tenant acts on the host\'s tenants; drop --tenant',
    );
  // `aio host ...` parses its own options (keeping `--wait` and `--wait-probation` as booleans) and never uses `$AIO_TENANT`.
  if (first === 'host') return (await import('./host-cmd.js')).runHostCommand(argv, env);
  // The help needs no tenant.
  const wanted = first === undefined || first === 'help' ? undefined : (taken.tenant ?? (hostOnly ? undefined : env.AIO_TENANT));
  if (wanted !== undefined) cliTenant = await findTenant(wanted, argv, env);
  // `aio rules ...` parses repeatable options without changing global single-string flags.
  if (first === 'rules') return runRulesCommand(argv);
  if (first === 'secret') return runSecretCommand(argv, env);
  if (first === 'pane') return runPaneCommand(argv, env);
  if (first === 'client') return runClientCommand(argv);
  // The CLI's own commands are known without loading anything: the built-in modules are loaded for a
  // name that is none of them (no built-in kind or module may add one of their names: cli-start.local.test.ts).
  const own = first !== undefined && isOwnCommand(first);
  const { builtinHarnesses, builtinModules } = own ? { builtinHarnesses: undefined, builtinModules: undefined } : await import('./bundle.js');
  const directKindCli = first !== undefined && first === argv[0] ? builtinHarnesses?.cliCommand(first) : undefined;
  if (directKindCli) return directKindCli({ argv: argv.slice(1), env: await cliEnv() });
  // A feature module's command parses its own options (the CLI's parser does not know them).
  const name = commandName(argv);
  if (name === 'exec') throw new ConfigError('exec: put the options after `aio exec <op>` (they are the executor\'s)');
  if (name !== undefined && builtinModules && !(name in COMMANDS) && name !== 'help' && name !== 'e2e' && !builtinHarnesses.cliCommand(name)) {
    const c = builtinModules.cliCommand(name)?.command ?? (await configModuleCommand(name, argv));
    if (c) {
      // A harness module's command of the same name is a clash (the daemon refuses it at start too): never shadow it.
      const clash = await moduleKindCommand(leniently(name, argv)).catch((e: unknown) => {
        if (e instanceof ConfigError) return { run: undefined, reason: e.message };
        throw e;
      });
      if (clash.run) {
        console.error(`aio: command ${JSON.stringify(name)} is added both by a feature module and by a harness module of the config; rename one of them`);
        return 2;
      }
      return runModuleCommand(name, c, argv);
    }
  }
  const a = parseCli(argv);
  if (a.cmd === 'help') {
    // `aio help <command>` / `aio <command> --help`: that command's help; else (or a name it does not know) all of it.
    const name = a.rest[0] === 'help' ? a.rest[1] : a.rest[0];
    // A command of the CLI's own is in `USAGE`; the whole usage (and a feature module's command) loads the built-in modules.
    const own = name !== undefined ? commandHelp(name) : undefined;
    if (own !== undefined) console.log(own);
    else {
      const usage = await fullUsage();
      console.log((name !== undefined ? commandHelp(name, usage) : undefined) ?? usage);
    }
    return 0;
  }
  if (a.cmd === 'e2e') {
    // The scenario runner left the daemon (docs/design/core-slimming §4 P0): it is @agents-io/daemon-e2e.
    console.error('aio e2e moved: run `pnpm e2e` from the repo root, or `aio-e2e` (packages/daemon-e2e), with the same options');
    return 2;
  }
  let f = COMMANDS[a.cmd] ?? (await kindCommand(a));
  let reason: string | undefined;
  if (!f) ({ run: f, reason } = await moduleKindCommand(a));
  if (!f) {
    console.error(`unknown command ${a.cmd}${reason !== undefined ? ` (no harness module's either: the config does not load: ${reason})` : ''}\n\n${await fullUsage()}`);
    return 2;
  }
  return f(a);
}

/** Exit code for an error that ended a command. */
export function exitCodeFor(e: unknown): number {
  if (e instanceof ConfigError) return 2;
  if (e instanceof DaemonUnavailable || e instanceof TokenError) return 69;
  if (
    e instanceof CommandError &&
    (e.code === 'unauthorized' ||
      e.code === 'forbidden' ||
      e.code === 'shared_session' ||
      e.code === 'self_resolution_forbidden' ||
      e.code === 'hosted' ||
      e.code === 'unproven')
  ) {
    return 77;
  }
  // A daemon without feature `waits` is as unavailable as no daemon; too many waits: try again later (EX_TEMPFAIL).
  if (e instanceof CommandError && (e.code === 'no_waits' || e.code === 'ambiguous_host' || e.code === 'ambiguous_executor' || e.code === 'unsupported')) return 69;
  if (
    e instanceof CommandError &&
    (e.retryable === true ||
      e.code === 'limit' ||
      e.code === 'rate_limited' ||
      e.code === 'host_unreachable' ||
      e.code === 'link_dropped' ||
      e.code === 'executor_disconnected' ||
      e.code === 'timeout' ||
      e.code === 'busy')
  ) {
    return 75;
  }
  if (
    e instanceof CommandError &&
    [
      'grant_expired',
      'out_of_rule_scope',
      'out_of_appointment_scope',
      'decision_not_allowed',
      'high_risk_human_only',
      'request_expired',
      'not_answerable',
      'pane_required',
      'unbound',
    ].includes(e.code)
  ) {
    return 65;
  }
  if (e instanceof CommandError && ['unknown_agent', 'not_task_agent', 'bad_cwd', 'bad_env', 'bad_run_id', 'invalid_frame', 'invalid', 'task_agent', 'unknown_agent', 'conflict', 'empty_input', 'bad_override', 'bad_input_id', 'bad_correlation', 'input_id_taken', 'unknown_backend', 'unknown_client', 'invalid_client_id', 'invalid_scope', 'invalid_bounds', 'key_exists'].includes(e.code)) return 2;
  return 1;
}

/**
 * What to do next after an error that ended a command, on a line of its own after the error (stderr):
 * a usage error points at the command's help, a refusal for want of rights at what decides them.
 */
export function errorHint(code: number, argv: readonly string[]): string | undefined {
  let name: string | undefined;
  try {
    name = argv[0] === 'exec' ? undefined : commandName(takeTenant(argv).argv);
  } catch {
    name = undefined;
  }
  if (code === 2) return name !== undefined && commandHelp(name) !== undefined ? `(aio ${name} --help: its usage, an example and the exit codes)` : '(aio help: the commands)';
  if (code === 77) return '(not allowed: the daemon\'s policy decides; a host command needs the host token next to the socket, not a backend key)';
  return undefined;
}

/** Run the CLI and exit the process with its code (the `aio` bin). */
export function run(argv: string[]): void {
  // What a command imports from here on is compiled once and cached on disk (os.tmpdir()/node-compile-cache; off with NODE_DISABLE_COMPILE_CACHE=1).
  nodeModule.enableCompileCache?.();
  installStdioEpipeGuard();
  // `aio exec`: this process becomes the executor where it can (exec.ts, `execve`); `main` runs it as a child.
  const execve = process.platform === 'win32' || typeof process.execve !== 'function' ? undefined : (file: string, args: string[], env: NodeJS.ProcessEnv) => process.execve!(file, args, env);
  (argv[0] === 'exec' ? handOver(argv.slice(1), execve ? { execve } : {}) : main(argv)).then(
    (code) => flushAndExit(code),
    (e: Error) => {
      const code = exitCodeFor(e);
      if (argv.includes('--json') && e instanceof CommandError) {
        console.log(JSON.stringify({ ok: false, error: { code: e.code, message: e.message, retryable: e.retryable ?? (code === 75) } }));
      }
      console.error(code === 1 && !(e instanceof CommandError) ? (e.stack ?? e.message) : `aio: ${e.message}`);
      const hint = errorHint(code, argv);
      if (hint) console.error(hint);
      flushAndExit(code);
    },
  );
}

const invoked = process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : undefined;
if (invoked === import.meta.url) run(process.argv.slice(2));
