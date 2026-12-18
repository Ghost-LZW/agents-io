import type { InputRecord } from './inbound.js';
import type { RunSpec, HarnessCaps } from './run.js';
import type { Decision } from './requests.js';
import type { HarnessEvent } from './events.js';
import type { LiveFramesFormat, LiveMedia } from './channel.js';
import type { ModelArgRule, ModelLaunch } from './model-source.js';
import type { CapturedItemDiff, NativeItemDiffResult } from './workspace-files.js';
import type { NativeItemFull } from './item-full.js';

export interface HarnessOpenArgs {
  sessionKey: string;
  generation: number;
  cwd: string;
  /** Native session/thread id to resume. */
  resume?: string;
  /** First explicit import only. Reconnects keep their own durable history. */
  importHistory?: boolean;
  run: RunSpec;
  /** Host MCP endpoint the harness should mount (outbound tools etc.). */
  mcp?: { url: string; token: string; transport?: 'http' | 'sse' };
  /** Harness-specific options from deployment config. */
  options?: Record<string, unknown>;
  /**
   * Extra child-process environment for this session, over the adapter's own. Never logged or
   * put on argv. A launched session's env (decision 7) comes here only when the adapter declares
   * `sessionEnv: 'open'` (the default); otherwise it goes to `ownProcess` or the launch is refused
   * (`HarnessAdapter.sessionEnv`). A built-in adapter gets nothing else here: its instance's env
   * and a task run's are part of how the host builds it. A module harness (`HarnessFactory`) runs
   * in the host's process, so its opens also carry its instance's env here, with a task run's env
   * (at least `AGENTS_IO_RUN_ID`) over it, whatever `sessionEnv` says, also the opens of an
   * adapter its `ownProcess` returned: such an `open` takes them.
   */
  env?: Record<string, string>;
  /**
   * Feature `session.create.settings`: reads a secret of `run.env` (`{secret}`) from the secret store
   * of the machine that runs the harness (`aio secret set`, `aio exec secret set` there); set by
   * whoever opens the adapter on that machine, never sent. Absent: a `{secret}` value cannot be read
   * and the open fails naming the secret, never a value.
   */
  secret?: (name: string) => string | undefined;
  /**
   * The agent's instructions for this session, in the harness's own way: Claude Code appends
   * them to its preset system prompt, Codex gives them as developer instructions. They replace
   * whatever native instruction option the deployment config sets.
   */
  instructions?: string;
  /**
   * Extra harness-native tool deny rules merged with the profile's `disallowedTools`
   * (e.g. Claude Code `--disallowedTools Read(/secret/**)` for isolated sessions).
   */
  disallowedTools?: readonly string[];
  /**
   * Run this session in strict isolated posture (untrusted external content): force default/ask
   * permission mode, ignore deployment/profile `allowedTools` and `bypassModels`, disable user/local
   * settings allow-lists, and force explicit confirmation for shell commands.
   */
  isolatedPosture?: boolean;
  /**
   * A resolved model's variables to remove from this session's child environment, after every
   * other layer (docs/design/session-placement §2.3, `modelLaunch: 'open'`); only variables a
   * resolver may change (`modelEnvKeyAllowed`, PL-8). Never logged.
   */
  unsetEnv?: string[];
  /**
   * A resolved model's command-line arguments for this session's harness process, already through
   * the adapter's allowlist (`modelArgs`, INVARIANTS PL-8): only `launch` entries and a `settings`
   * entry's routing-only file (Claude Code's `--settings <path>`, laid over the instance's own
   * settings in a private session file, `HarnessFactoryInit.sessionFiles`), never a permission,
   * tool, MCP or prompt flag. Never logged.
   */
  launchArgs?: string[];
}

/**
 * Read access to the host's blob store (the media channels put: `ContentBlock.ref`), for a
 * harness that hands images and files to its agent.
 */
export interface BlobAccess {
  /** Local path, mime and size of a stored blob; `undefined` for a ref the store does not hold (a platform ref such as `lark-file:…`). */
  stat(ref: string): Promise<{ path: string; mime: string; name?: string; size: number } | undefined>;
  /** The stored bytes; throws for a ref the store does not hold. */
  get(ref: string): Promise<{ bytes: Uint8Array; mime: string; name?: string }>;
}

/**
 * How an adapter honours a launched session's own env (decision 7):
 * - `'open'`: it comes in `HarnessOpenArgs.env`, and `open` applies it to that session's own
 *   child (Claude Code).
 * - `'own-process'`: one process serves every session, so a launched session's env never comes
 *   through `open` (Codex's refuses a non-empty one); such a session runs on `ownProcess({ env })`
 *   instead (Codex over stdio).
 * - `{ refused }`: neither, e.g. a shared server that outlives the host (Codex over a Unix
 *   socket). A launch with env is refused (`launch_unsupported`: "harness instance <name> is
 *   <refused>; …"); a cwd alone is fine.
 * Only a launched session's env follows it: a module harness's opens carry its instance's env and
 * a task run's in `HarnessOpenArgs.env` whatever it declares.
 */
export type SessionEnvSupport = 'open' | 'own-process' | { readonly refused: string };

/**
 * `HarnessAdapter.ownProcess`'s argument: the session's env (the top layer of that process's
 * environment) and directory; a resolved model's variables to remove and its allowlisted
 * command-line arguments (feature `models`, `modelLaunch: 'own-process'`).
 */
export interface OwnProcessArgs {
  env: Record<string, string>;
  cwd?: string;
  unsetEnv?: string[];
  launchArgs?: string[];
}

/** Start a realtime voice session on the harness session's native thread (decision 11). */
export interface LiveStartArgs {
  liveId: string;
  /**
   * WebRTC: the far side's offer; the answer comes back from `start`. Frames: the
   * far side's frames arrive on `media.frames`, the harness sends its audio (at
   * `audio.rate`) with `media.send`.
   */
  transport: { type: 'webrtc'; sdp: string } | ({ type: 'frames'; media: LiveMedia } & LiveFramesFormat);
  /** Instructions for the voice side (spoken style, what to delegate). */
  instructions?: string;
  voice?: string;
  /**
   * The run turns the harness starts by itself for delegations begin under (decision 11
   * amendment): the session layer's floor, `Policy.plan` over no inputs (the default policy:
   * `restricted`). A harness that can set its native thread's defaults applies it while the
   * live runs, also again after each turn the host started (whose own run may differ and may
   * persist on the thread), and reports in `turn.started.run` of each delegated turn the run it
   * actually began under, so the session layer can stop one that began wider than planned.
   */
  delegationRun?: RunSpec;
}

export type LiveTransport = 'webrtc' | 'frames';

/**
 * Realtime voice on the session's thread. The harness emits `live.transcript`,
 * `live.handoff` (each delegation, before the turn it starts) and `live.ended`.
 */
export interface HarnessLive {
  /** Transports `start` takes (default `['webrtc']`); the gateway refuses an endpoint of any other. */
  readonly transports?: LiveTransport[];
  /** Takes video frames (frames transport); without it the gateway drops them. */
  readonly video?: boolean;
  /** The answer is required for webrtc only. */
  start(args: LiveStartArgs): Promise<{ answerSdp?: string }>;
  /** Have the voice side say this. */
  say(text: string): Promise<void>;
  /** End the voice session; `live.ended` follows. Idempotent. */
  stop(): Promise<void>;
}

/** Where an adapter's session runs (`HarnessAdapter.placeOf`). */
export interface HarnessPlace {
  /** Explicit adapter flavor when a transport serves multiple kinds of clients. */
  flavor?: string;
  /** The machine's name on this host (`local`: the host's own machine). */
  machine: string;
  /** The machine's id (`m_…`), the prefix of its native ids. */
  machineId?: string;
  /** What the machine said it is called at its join. */
  hostname?: string;
  cwd?: string;
  /** The executor's instance on that machine. */
  target?: string;
  /** The harness kind behind `target`. */
  kind?: string;
  /** It is the host's own machine (the local observe child's). */
  self?: boolean;
}

/**
 * A position in a listing of earlier sessions (`HarnessAdapter.pastSessions`, feature
 * `sessions.past`): the listing is newest first by `lastAt`, then by `id` ascending; `before` asks
 * for what comes after this position in that order (exclusive).
 */
export interface PastCursor {
  lastAt: number;
  id: string;
}

/** What `HarnessAdapter.pastSessions` lists: sessions in `cwd` (with `under`, also in its subdirectories), at most `limit`. */
export interface PastQuery {
  /** An absolute directory of the adapter's machine; absent: every directory. */
  cwd?: string;
  under?: boolean;
  before?: PastCursor;
  limit: number;
  /** Feature `dispatches` (EX-9): include harness-spawned subagent children (default false — omitted). */
  includeChildren?: boolean;
}

/**
 * One earlier session of a harness, as its own files on its machine say (feature `sessions.past`):
 * metadata and a title only, never a transcript's body. `cwd` absolute, as the file says (the host
 * shortens the home, PL-1). `title`: the harness's own title when it wrote one (`native`), else the
 * first line of the first message a person typed, 80 characters (`first_message`). `lastAt`: the
 * file's last change (epoch ms, whole), the listing's order; `bytes`: the transcript's size.
 */
export interface NativePast {
  nativeId: string;
  kind: string;
  cwd?: string;
  title?: string;
  titleSource?: 'native' | 'first_message';
  createdAt?: number;
  lastAt: number;
  bytes?: number;
  /** Feature `session.info` (SI-3): metadata read within the listing's 64 KiB head/tail bounds (PL-10), never stored. */
  version?: string;
  model?: string;
  effort?: string;
  client?: string;
  gitBranch?: string;
  transcriptPath?: string;
  /** Feature `dispatches` (EX-9): parent native/session id for a harness-spawned subagent. */
  parent?: string;
  /** Feature `dispatches` (EX-9): `"subagent"` for a harness-spawned child transcript. */
  sessionKind?: 'subagent';
  /** Feature `dispatches` (EX-9): count of currently running children on a parent session. */
  runningChildren?: number;
}

/**
 * A piece of a prompt in a harness's own transcript (`HarnessAdapter.readTurns`, docs/design/
 * session-references §3.1): its text as the transcript holds it (injected context, agents-io's
 * preamble and the like are dropped by the reduction, not here), or an image, audio or a file (by name).
 */
export type TranscriptBlock = { type: 'text'; text: string } | { type: 'image' | 'audio' } | { type: 'file'; name?: string };

/**
 * One prompt of a transcript's turn: what a person typed in the terminal (`preamble` absent), or one
 * input agents-io handed the harness, after its preamble line (`preamble`: that line as written, e.g.
 * `[agents-io input from=… kind=… …]`), which the host reads the speaker class from.
 */
export interface TranscriptPrompt {
  preamble?: string;
  /** It shares its user line with the prompt before it (several inputs in one message): the host classes it at most as that line's lowest before it. */
  joined?: true;
  content: TranscriptBlock[];
}

/**
 * One turn of a transcript, oldest first: its prompts (the line that opened it and those that
 * joined it), the last assistant text of the turn (`answer`), how it ended (`running`: not ended
 * when the transcript was read), and when it started and ended (epoch ms, when the transcript says).
 */
export interface TranscriptTurn {
  prompts: TranscriptPrompt[];
  answer?: string;
  /** Timestamp of the answer's own last text block, when the source supplies one. */
  answerAt?: number;
  status: 'completed' | 'interrupted' | 'failed' | 'running';
  at?: number;
  endedAt?: number;
}

/** What `HarnessAdapter.readTurns` read: the turns, the directory the transcript says it ran in (absolute), the harness's own title when it wrote one. */
export interface TranscriptRead {
  turns: TranscriptTurn[];
  cwd?: string;
  title?: string;
}

/** 'unconfirmed' means the harness may have accepted the input. Wait for its receipt, never resubmit. */
export type SteerResult = 'steered' | 'unconfirmed' | 'stale' | 'not_steerable' | 'no_active_turn' | 'unsupported';

/** Every `SteerResult` (what a bridged harness's `steer` may answer). */
export const STEER_RESULTS: readonly SteerResult[] = ['steered', 'unconfirmed', 'stale', 'not_steerable', 'no_active_turn', 'unsupported'];

/**
 * Wraps a harness (Claude Code, Codex, …) itself. Adapters translate, they never
 * run their own agent loop.
 */
export interface HarnessAdapter {
  readonly id: string;
  /**
   * Version assertion; refuse to start on unknown versions. `assumed`: the caps are a stand-in
   * until the harness can say (a remote harness whose machine never reported this target): the
   * lane goes by them and probes again on its next open, and no client is told them as the
   * session's (feature `session.caps`, CL-1).
   */
  probe(): Promise<{ version: string; caps: HarnessCaps; assumed?: boolean }>;
  open(args: HarnessOpenArgs): Promise<HarnessSession>;
  /**
   * Where a session of this adapter runs, when that is not the host's own machine (feature
   * `session.placement`, PL-1): an adapter that runs its sessions elsewhere (`remote`, the
   * executors' observe adapter) says so per session, from what it knows without the network (its
   * launch, the pin, the machine's last `hello`). Fields it cannot tell are left out; `cwd` with
   * the home shortened to `~` where it knows that home, else as written. Undefined: it does not
   * know the session. An adapter without it runs on the host's machine.
   */
  placeOf?(sessionKey: string): HarnessPlace | undefined;
  /**
   * The placed issuer whose cursor-backed v2 screen questions supersede matching legacy
   * controls. The lane requires this exact placeOf kind and independent durable proof.
   */
  readonly screenQuestionMigration?: { readonly kind: string; readonly reason: string };
  /**
   * The harness's own earlier sessions on this machine, from its own session files (feature
   * `sessions.past`, docs/design/session-placement §4.2): the ones in its config dir or home, newest
   * first (`PastCursor`'s order), at most `q.limit`, after `q.before`; `next` when more may follow
   * (the position of the last one given). Reads only what a listing needs (each listed file's start
   * and end, at most 64 KiB each), never a transcript's body; side chains and subagents are left
   * out. The host calls it for its in-process instances on its own machine; a bridged or remote
   * adapter has none.
   */
  pastSessions?(q: PastQuery): Promise<{ sessions: NativePast[]; next?: PastCursor }>;
  /**
   * One earlier native session's metadata on this machine, read within the same 64 KiB head/tail
   * bounds as `pastSessions` (feature `session.info`, PL-10, OV-8; never stored). Undefined when
   * no such native session exists here.
   */
  pastInfo?(nativeId: string): Promise<NativePast | undefined>;
  /**
   * One of the harness's own sessions on this machine, as turns (docs/design/session-references
   * §3.1, §4.1; INVARIANTS RF-1): from its transcript in its config dir or home, oldest first; each
   * turn's prompts (the lines that opened or joined it; tool results, reasoning, meta lines, side
   * chains and subagents are not prompts) and its last assistant text. Undefined: no such session
   * here. Read on demand for a reader the host allowed, never stored; the host reduces it (the
   * brief), so nothing of the transcript but the reduction leaves the host. The host calls it for its
   * in-process instances on its own machine; a bridged or remote adapter has none.
   */
  readTurns?(q: { nativeId: string }): Promise<TranscriptRead | undefined>;
  /**
   * Optional on-demand transcript reader for one item's or file's diff on this machine
   * (feature `session.item.diff`, SI-9). Read-only, bounded, never stored or pushed.
   */
  readItemDiff?(nativeId: string, q: { itemId?: string; path?: string; cwd?: string }): Promise<NativeItemDiffResult | undefined>;
  /**
   * The whole of one item's parts (its output, its input, a thinking block) read from this harness's
   * own record of session `nativeId` on disk (feature `session.item.full`, docs/HOSTS.md §4.53), its
   * subagents' records included. Read-only, bounded, never stored or pushed.
   */
  readItemFull?(nativeId: string, q: { itemId: string; cwd?: string }): Promise<NativeItemFull | undefined>;
  /**
   * How to start the harness's own terminal UI as another client of an open session
   * (decision 15), when the harness has several clients per session (Codex: `--remote` on
   * the app-server). Undefined when it cannot, or no server is running yet.
   */
  nativeClient?(nativeId: string): NativeClient | undefined;
  /**
   * Static, like `adopts`: how the harness's own terminal UI comes onto a session the host keeps
   * (`tui.attach`, decision 15). `'join'` (the default): as one more client of the session the
   * host has open, which goes on driving it (`nativeClient`; Codex). `'takeover'`: the terminal
   * holds the session while it runs, in place of this adapter, and the session goes on here
   * when it leaves (`takeover`, which it needs; Claude Code).
   */
  readonly attach?: 'join' | 'takeover';
  /**
   * Static (feature `session.config`, INVARIANTS PL-4): `false` when `open({ resume })` attaches to
   * the native session as it is and does not apply the run's model or effort (Persona: the Hub
   * session keeps its own). The host then never reopens a session for a new model
   * (`SessionCaps.modelSwitch` `none` where the harness does not switch in-process). Absent: a
   * resumed open applies the run.
   */
  readonly resumeAppliesRun?: boolean;
  /**
   * Hand a session to the harness's own terminal UI (`attach: 'takeover'`, decision 15). The host
   * has released the session's binding (its lane was idle) and chosen the native session the
   * terminal runs on: the session's own on this instance when it has one (`resume`), else a new
   * id. While the takeover lasts, `harness` stands in for this instance on the session: the host
   * opens the session on it, then asks for the terminal's command line (`launch`). It ends when
   * the terminal leaves, or when the host ends it (`end`: a new attach replacing one that never
   * connected, a failed open, the host stopping); either way `services.onEnd` follows, once, and
   * the session's next turn opens on this adapter again, resuming the same native id.
   */
  takeover?(args: HarnessTakeoverArgs): Promise<HarnessTakeover>;
  /**
   * The host is stopping and this harness outlives it (e.g. Codex: its app-server keeps a
   * turn running for the next host, or dies with the host but must not be told to stop it).
   * End every session of this adapter without interrupting or unsubscribing anything and
   * without emitting more events, keep what a later `open({ resume })` needs, and close the
   * connections. With it the host detaches the sessions' lanes instead of closing them: a
   * running turn stays open in the session log, for the next host to adopt (`adopts`) or to
   * settle as ambiguous (`host_restarted`). Called once per adapter, bounded by the host's
   * stop timeout. Without it the host closes each session (`HarnessSession.close`).
   */
  detach?(): Promise<void>;
  /**
   * Shut this adapter's own processes down now, failing whatever session still runs on
   * them. The host calls it on an adapter it built for one launched session or task run
   * alone when that ends, and at stop on an adapter without `detach`, after its sessions
   * closed. Never on an adapter that `detach` was called on.
   */
  dispose?(): Promise<void>;
  /**
   * Static, answered without starting anything: after a host restart `open({ resume })` may
   * adopt (`turn.adopted`) a turn the previous host left running, because the harness
   * outlived it (Codex over a Unix socket). A restarted host reopens such sessions at start;
   * others' leftover turns are settled ambiguous (`host_restarted`) without opening the
   * harness. Only meaningful with `detach`.
   */
  readonly adopts?: boolean;
  /**
   * Static, like `adopts`: the harness's name in user-facing texts (chat command replies),
   * e.g. "Codex". Without it the host names it by its instance.
   */
  readonly displayName?: string;
  /**
   * Static: the session compacts its context when a turn's one input is this command, handed
   * to the harness as it is (`channelContext.nativeCommand`), e.g. Claude Code `/compact`.
   * The host's `session.compact` and the owner's `/compact` start such a turn; without it both
   * answer `unsupported`.
   */
  readonly compact?: { readonly command: string };
  /**
   * Static: the collaboration modes `RunSpec.mode` selects on this harness besides `default`
   * (Codex: `['plan']`). The owner's `/plan` and the Plan line of `/status` need `plan` here;
   * without it `/plan` answers that it is unavailable.
   */
  readonly modes?: readonly 'plan'[];
  /**
   * Static: the owner may switch the permission profile of their own turns in a session
   * between `bypass` and `restricted` (`/bypass`). Without it `/bypass` answers that it is
   * unavailable, whatever profiles the harness maps (Codex declares it; Claude Code does not).
   */
  readonly ownerProfileSwitch?: boolean;
  /**
   * Static: `open` takes `options.ephemeral` (a throwaway session kept out of the harness's
   * history), `options.preface: false`, instructions of the caller's (`instructions`) and a
   * read-only `options.profiles` entry (`approvalPolicy`, `sandbox`), so the host runs a module's
   * ephemeral turns on it (`KernelLaneHarness.ephemeralTurn`; the daemon's topic titles module
   * `topic-title`, which a host may turn off, is one). The options are Codex's shape. Codex
   * declares it.
   */
  readonly ephemeralOpen?: boolean;
  /**
   * Static: how a launched session's env reaches its harness (`SessionEnvSupport`). Default
   * `'open'`. `'own-process'` needs `ownProcess`.
   */
  readonly sessionEnv?: SessionEnvSupport;
  /**
   * An adapter like this one on a process of its own, for one launched session
   * (`sessionEnv: 'own-process'`: `env` is the session's, the top layer of that process's
   * environment, so it may name another config dir) or one task run. A task run always runs on
   * one when the adapter has this method, whatever `sessionEnv` says: the host builds the
   * instance's adapter for the run, the run's env (at least `AGENTS_IO_RUN_ID`) joined to the
   * instance's own and so under its configured config dir, and calls `ownProcess({ env: {} })`
   * on it. Starts nothing until its first `open`. The host keeps the result for that session or
   * run (the session layer compares adapters by identity) and calls its `dispose` when the
   * session's lane closes or the run ends. `cwd` is where that session or run works (its opens
   * say so too).
   */
  ownProcess?(o: OwnProcessArgs): HarnessAdapter;
  /**
   * Static (feature `models`, docs/design/session-placement §2.3): how a resolved model's process
   * settings (env, unset, arguments) reach this harness. `'open'`: per session, through
   * `HarnessOpenArgs.env` / `.unsetEnv` / `.launchArgs` (one child per session: Claude Code).
   * `'own-process'`: on a process of the session's own (`ownProcess` with `unsetEnv` and
   * `launchArgs`: Codex over stdio). Absent: it takes names of agents-io's own config only, and a
   * resolved name is refused `model_unavailable`.
   */
  readonly modelLaunch?: ModelLaunch;
  /**
   * Static: the closed allowlist of a resolver's arguments this harness takes (INVARIANTS PL-8),
   * each mapped to `RunSpec.model`, `RunSpec.effort` or its own command line; any other argument
   * refuses the resolution (`model_source_invalid`). Absent: none (a resolver's `args` must be empty).
   */
  readonly modelArgs?: readonly ModelArgRule[];
  /**
   * Feature `models`: why this adapter could not open a session with a resolved model's process
   * settings (`launchArgs`, `unsetEnv` as `HarnessOpenArgs` would carry them), or undefined. The
   * host asks it when it resolves a name for a create or a set (this machine's create check, an
   * executor's `place.check`), so what cannot be done is refused `model_unavailable` there
   * (`detail.reason: "settings_overlay"`), not at the first message. It names no value (PL-2).
   * `options`: the instance's own adapter options (what each of its opens gets in `HarnessOpenArgs.options`),
   * so the check reads the settings its opens will. Claude Code: a resolved settings file over an
   * instance's own settings that cannot be read as a JSON object, or with no session files directory
   * to write the overlay in while there is something to lay it over or hide. Absent: nothing to refuse.
   */
  modelLaunchRefused?(s: { launchArgs?: readonly string[]; unsetEnv?: readonly string[]; options?: Readonly<Record<string, unknown>> }): string | undefined;
  /**
   * Static: `'durable'` means a turn is dispatched by recording it, not by a call that waits for
   * the harness (a harness on another machine, docs/design/host-executor §6.2). For such an adapter
   * the session layer writes `turn.started{initiator:'host'}` itself and calls the session's
   * `prepareTurn` in the same log transaction, so "the turn is open" and "the dispatch is recorded"
   * commit together; `startTurn` then only wakes the sender and never waits on the network. The
   * adapter drops the harness's own `turn.started` for such turns. Once that `turn.started` has
   * committed, every failure ends the turn (`turn.completed{status:'failed'}`), never only an
   * `input.rejected`. Absent: today's behaviour, `startTurn` dispatches.
   */
  readonly dispatch?: 'durable';
  /**
   * Whether a new turn can be handed over now (a harness on another machine: is that machine
   * connected, docs/design/host-executor §9.3). While it says `away` the session layer keeps the
   * queue as it is: no open, no `startTurn`, no `start_failed`; it records one `notice` (code
   * `executor_away`, `awayNotice`) per away period, the first input queued in it carrying its
   * reply route, and starts the queue again when `on` reports `ready`. A queued input waits at
   * most `expireAfterMs` (absent: forever), then it is rejected `executor_away_expired` with its
   * reply route. A running turn is not touched. Per session: one adapter may serve sessions on
   * several machines (the sessions it follows in terminals people opened, each on its own
   * machine); the same object for every call while that session's machine stays the same (the
   * session layer subscribes to it once). Absent, or undefined for a session: always ready.
   */
  availabilityOf?(sessionKey: string): HarnessAvailability | undefined;
  /**
   * Static, like `adopts`: inputs queued for this adapter's sessions survive a host restart,
   * graceful (`detach`: the queue is not rejected) or not (the next host does not reject them
   * `host_restarted`): the session layer records each queued input with its record
   * (`input.admitted.input`) and the next host rebuilds the queue from the log, attempt counts
   * included (`Lane.restoreQueued`). For a harness on another machine, whose input waits on the
   * host until that machine is back (§9.4). Only meaningful with `detach`.
   */
  readonly keepsQueue?: boolean;
}

/** `HarnessAdapter.availabilityOf`: whether the harness takes a session's new turn now, and when that changes. */
export interface HarnessAvailability {
  state(): 'ready' | 'away';
  /** When the current away period began (its identity: one notice per period); undefined while ready. */
  since(): number | undefined;
  /** Called on every change of `state`; returns the unsubscribe. */
  on(cb: (state: 'ready' | 'away') => void): () => void;
  /**
   * When the current away period's notice may be recorded (ms since the epoch): a harness expected
   * back soon (the host just started, or is stopping) is not reported offline before; the queue is
   * held all the same. `Infinity`: not in this process. Absent: at once.
   */
  noticeAt?(): number;
  /** The text of the `executor_away` notice and of what the sender is told ("box-a is offline…"). */
  awayNotice(): string;
  /** How long a queued input waits while away before it is rejected `executor_away_expired`; absent: no limit. */
  readonly expireAfterMs?: number;
}

/** A command that starts a harness's terminal UI attached to a running session. */
export interface NativeClient {
  command: string;
  args: string[];
  /** Over the caller's environment (e.g. CODEX_HOME), never secrets. */
  env?: Record<string, string>;
}

/** What `HarnessAdapter.takeover` gets. */
export interface HarnessTakeoverArgs {
  sessionKey: string;
  /**
   * The instance the terminal stands in for (`harnesses.<name>`): the id of the takeover's
   * `harness`, so the session's events and native id stay that instance's.
   */
  instance: string;
  /** The native session the terminal runs on. */
  nativeId: string;
  /** `nativeId` is the session's own on the instance (the terminal resumes it); else it is new. */
  resume: boolean;
  /** The model the session's next turn would run, when one is set (`RunSpec.model`). */
  model?: string;
  services: TakeoverServices;
}

/** What the host gives a takeover. */
export interface TakeoverServices {
  /**
   * A directory of the host's for the terminal's files of this launch only (settings, configs);
   * a takeover writes under a directory of its own there (0700) and removes it when it ends.
   */
  dir: string;
  /**
   * The host's CLI as a script for `node`: `process.execPath <cli> <command>` runs a command a
   * registered harness kind contributes to it (`HarnessModule.cli`), e.g. a helper the terminal
   * starts as its own child.
   */
  cli: string;
  /**
   * The host's config file, when it has one (the daemon's `Config.source.path`): the CLI finds the
   * commands a `use: "module"` instance's descriptor adds (`HarnessModule.cli`) through it, so a
   * helper of such a kind runs `process.execPath <cli> --config <config> <command>`.
   */
  config?: string;
  /** A stored file an input refers to (`ContentBlock.ref`) as a local path the terminal can read; `undefined` for a ref the host's store does not hold. */
  fileOf(ref: string): Promise<{ path: string; mime: string; name?: string } | undefined>;
  /** Called once when the takeover ends, whatever ended it: why (e.g. "the terminal UI exited"). */
  onEnd(reason: string): void;
}

/** How to start the terminal UI of a takeover (`tui.attach`'s answer). */
export interface TakeoverLaunch extends NativeClient {
  /** Removed from the caller's environment first (e.g. markers of a session of the harness the caller runs inside). */
  unsetEnv?: string[];
}

/** A session held by the harness's own terminal UI (`HarnessAdapter.takeover`). */
export interface HarnessTakeover {
  /** Stands in for the instance on the session while the takeover lasts: the host's lane opens it. */
  readonly harness: HarnessAdapter;
  /** The terminal is connected and has not left: another attach is refused meanwhile (`conflict`). */
  readonly connected: boolean;
  /**
   * The terminal's command line, asked once the session is open on `harness` (what that open
   * got, e.g. the host's MCP endpoint, may go into it).
   */
  launch(): TakeoverLaunch;
  /** End it now; idempotent. `services.onEnd` follows. The host logs a failure (a throw, a rejected promise) and goes on. */
  end(reason: string): void;
}

/** What a harness open learned about its start (feature `session.info`, SI-3). */
export interface HarnessSessionStarted {
  /** Version of the harness process running now. */
  version?: string;
  /** Version that originally created the native session, when it differs from `version` (e.g. Codex `thread.cliVersion`). */
  createdBy?: string;
  model?: string;
  effort?: string;
  client?: string;
  /** When the harness's own session began (epoch ms). */
  startedAt?: number;
  /** Herdr tab opened by agents-io for a pane-hosted session (with optional workspace/tab labels). */
  tab?: { server: string; id: string; pane?: string; workspaceId?: string; workspaceLabel?: string; label?: string };
  /** Allowlisted flag names agents-io passed (never resolver args, paths, or values). */
  flags?: string[];
  /** Permission mode at start (e.g. Claude `permissionMode`, Codex `approvalPolicy`). */
  permissionMode?: string;
}

export interface HarnessSession {
  /** A live session may be the only source for cut item bodies, such as ACP tool results. */
  readItemFull?(itemId: string): NativeItemFull | undefined;
  /** Control only the specified live task. Independent of interrupting an entire turn. */
  activity?(q: import('./activity-control.js').ActivityControl): Promise<import('./activity-control.js').ActivityReply>;
  /** Native session/thread id once known; the host persists it for resume. */
  nativeId(): string | undefined;
  /**
   * Whether a live harness process currently backs this session. Returns `false` when the session
   * is open only as a pending-start / deferred placeholder with no live harness process (for example,
   * a closed or exited pane-hosted session reopened to wait for its next turn). Absent means `true`.
   */
  processLive?(): boolean;
  /**
   * Detach a non-live placeholder session locally without sending a remote `close` command
   * (used when re-probing a deferred/pending pane session to follow a hand-opened terminal, RS-10).
   */
  detachSession?(): void;
  /** What this open learned about the harness start (feature `session.info`, SI-3). */
  readonly started?: HarnessSessionStarted;
  /** OS PID of the dedicated child process running this session, when applicable. */
  workerPid?(): number | undefined;
  /** Start a turn. Must only be called when idle; the session layer owns the queue. */
  startTurn(turnId: string, inputs: InputRecord[], run?: RunSpec): Promise<void>;
  /**
   * Record the dispatch of a turn, synchronously, inside the session layer's log transaction that
   * also appends the turn's `turn.started` (only on an adapter declaring `dispatch: 'durable'`). It
   * must write to the log's own database and nothing else (no I/O that can outlive a rollback): if
   * the transaction rolls back, the dispatch never happened. A throw rolls it back too. The same
   * turn's `startTurn` follows once it committed.
   */
  prepareTurn?(turnId: string, inputs: InputRecord[], run?: RunSpec): void;
  /** Durable steer: record an outbox entry with the admission. The returned function sends after
   * commit. Absent when the current binding cannot take a steer. */
  prepareSteer?(inputs: InputRecord[], expectedTurnId: string): (() => Promise<SteerResult>) | undefined;
  steer(inputs: InputRecord[], expectedTurnId: string): Promise<SteerResult>;
  steerQueued?(inputs: InputRecord[], expectedTurnId: string): Promise<SteerResult>;
  cancelQueued?(inputIds: string[]): Promise<void>;
  /** Add context without starting a turn (caps.injectWithoutTurn). */
  inject?(inputs: InputRecord[]): Promise<void>;
  interrupt(turnId: string): Promise<void>;
  /**
   * Answer a request. Every opened request must be closed by a `request.resolved`
   * in the adapter's own stream, so the stream is checkable on its own: after
   * respond() emit `by: { kind: 'host' }`. The session layer records the real
   * resolver (auto, model, human) and drops the adapter's echo.
   */
  respond(requestId: string, decision: Decision): Promise<void>;
  /**
   * Record the answer to a request, synchronously, inside the session layer's log transaction that
   * also appends `request.resolved` (docs/design/host-executor §9.3, §12.2): must write to the
   * log's own database and nothing else, so a host crash between logging the resolution and sending
   * it never leaves a logged decision unsent. `respond` follows once the transaction commits.
   */
  prepareRespond?(requestId: string, decision: Decision): void;
  /** Realtime voice on this session's thread, when the harness has it. */
  readonly live?: HarnessLive;
  /** Events in emission order. Ends when the session closes. */
  readonly events: AsyncIterable<HarnessEvent>;
  /** When known before yielding, the exact last event. The lane retires this binding
   * while handling it so a command reacting to the event opens a fresh binding. */
  readonly finalEvent?: HarnessEvent;
  /**
   * Optional cursor acknowledgement hook for events carrying `src` that the lane cleanly handled
   * without writing a durable log row (for example, `session.state: idle`, duplicate `turn.started`,
   * or stale-generation events). Never called when handling threw or a log write failed.
   */
  ackDropped?(src: string): void;
  /**
   * Optional non-streamed item diff hook (feature `session.item.diff`, SI-9): registers a
   * listener invoked when a `file_change` item completes so the host or executor can persist
   * bounded hunks in its side-store without putting hunks into the event stream.
   */
  onItemDiff?(cb: (diff: CapturedItemDiff) => void): () => void;
  close(reason: string): Promise<void>;
}

/** Passed to a harness plugin's factory. */
export interface HarnessFactoryInit {
  /** The instance name (`harnesses.<name>`). */
  name: string;
  /** The entry's `config`, `env:NAME` values substituted; `undefined` when absent. */
  config: unknown;
  /** Daemon log, prefixed with the instance. */
  log(level: 'debug' | 'info' | 'warn' | 'error' | 'fatal', msg: string, data?: unknown): void;
  /** Another configured instance's adapter (e.g. a text harness a voice harness hands its delegated turns to). */
  harness(name: string): HarnessAdapter;
  /**
   * The host's blob store, read-only (`stat` and `get`, nothing else; each works detached): what
   * the media blocks of inputs (`ref`) point at. The built-in adapters resolve images and files
   * with the same view; absent when the host has none.
   */
  blobs?: BlobAccess;
  /**
   * The host's session files directory: private (0700), in agents-io's own state on this machine
   * (the daemon's `processSessionFilesDir` under its data directory, an executor's `sessionFilesDir`
   * under its state directory), shared by its instances. An adapter keeps there only a file a session
   * needs while it is open (Claude Code: a resolved model's settings overlay), 0600, named by
   * `sessionFileName` (never by a secret), and removes it when the session ends; the host removes
   * what a previous process left at its start. Never logged. Absent: none.
   */
  sessionFiles?: string;
}

/**
 * What a harness plugin module exports (as `createHarness`, or as default), for a
 * `{ "use": "module" }` harness entry. Runs in the daemon's process; a rejection or
 * a throw fails the daemon's start. The adapter it returns serves every session of the
 * instance, task runs included, so the daemon never disposes it when one ends; it gets the
 * same lifecycle calls as a built-in adapter: at stop `detach` when it has one, else its
 * sessions are closed and then `dispose` is called; `adopts` is read at start. Every loaded
 * instance gets them, whether or not a session used it; an adapter returned for several
 * instances gets each call once. Its other static declarations (`displayName`, `compact`,
 * `modes`, `ownerProfileSwitch`, `ephemeralOpen`, `sessionEnv`, `attach`), `ownProcess` and
 * `takeover` are read as a built-in adapter's; they and the lifecycle members are checked when
 * the factory returns, and one of the wrong type fails the start. Its opens, the opens of an
 * adapter its `ownProcess` returned included, carry the instance's env in `args.env`, a task
 * run's over it, and a launched session's only with `sessionEnv: 'open'`; and the agent's
 * instructions in `args.instructions`, during a transition also as
 * `options.developerInstructions`, as before `instructions` existed.
 * `init.blobs` reads the media inputs point at (`stat` and `get`, nothing else). The module may
 * export a `HarnessModule` descriptor instead (`harness-module.ts`): its `create` gets this init too.
 */
export type HarnessFactory = (init: HarnessFactoryInit) => HarnessAdapter | Promise<HarnessAdapter>;
