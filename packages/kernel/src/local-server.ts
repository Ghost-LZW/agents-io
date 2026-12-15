import { blankSessionKeyField } from './session-key-check.js';
import { chmodSync, lstatSync, mkdirSync, statSync, unlinkSync, type Stats } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { FrameDecoder, HOST_REQUEST_FRAME_TYPES, HostBlobPut, HostRequestFrame, PROTOCOL_VERSION, check, encodeFrame, errors, type AgentsListAnswer, type AppointedDecisionsListQuery, type AppointmentDraft, type BackendAccess, type DeliveriesListQuery,
  type DispatchedQuery, type IoRuleDraft, type IoRuleTestSample, type MachineStateSetRequest, type ItemsListQuery, type ListenHoldRequest, type ListenTimerPauseRequest, type ListenTimerResumeRequest, type ModuleConnection, type ModelsQuery, type Origin, type Placement, type PlacementMachine, type RequestOverturnArgs, type ResultFrame, type RulesListArgs, type SettingsDefaultsSetArgs, type PresetsSaveArgs, type PresetsRemoveArgs, type SessionAdoptArgs, type SessionConfigSet, type SessionCreateArgs, type SessionDiffFileQuery, type SessionFsFindQuery, type SessionFsListQuery, type SessionFsReadQuery, type SessionGitDiffQuery, type SessionGitStatusQuery, type SessionHistoryQuery, type SessionInfoQuery, type SessionItemDiffQuery, type SessionItemFullQuery, type SessionItemChildrenQuery, type SessionsPastQuery, type SessionReadQuery, type SessionRetireRequest, type SessionRoleHandoverRequest, type ArchivedFilter, type SessionCaps, type Topic, type TopicSwitchFrame, type Watch, type WatchDraft, type WatchListFilter } from '@agents-io/protocol';
import type { AddWatchResult, RemoveWatchResult } from '@agents-io/session';
import type { Hub, Subscription } from '@agents-io/session';
import { classifyClientKeyFrame } from './client-key-gate.js';
import { answerMethod } from './client-methods.js';
import { clientKeyOrigin, type VerifiedClientKey } from './client-keys.js';
import type { OpFrame, OpOutcome } from './client-ops.js';
import { ConfigError } from './config-error.js';
import { parseClientFrame, type ClientCommand, type ClientFrame, type ServerFrame, type SessionInfo } from './frames.js';
import type { Outcome } from './gateway.js';
import type { KernelWaits } from './waits.js';
import type { KernelListen } from './listen.js';
import { LOCAL_MACHINE } from './placement.js';

/** One socket connection, as the host protocol sees it. */
export interface Peer {
  readonly id: string;
  /**
   * Set once `host.hello` succeeded: the connection's host name and the origin its client frames carry.
   * `backend` (PB-1): the hello was made with a backend's key, not the host token. Such a connection
   * speaks only the host frames the whitelist of its key's level (`access`, PB-7) names, and no client frame.
   */
  auth?: { name: string; origin: (sessionKey: string) => Origin; backend?: { id: string; keyId: string; access: BackendAccess } };
  /** Write a frame; false when the connection is gone. */
  send(frame: Record<string, unknown>): boolean;
  /** Send a request frame (an `id` is added) and wait for the peer's `result`; a closed connection or the timeout answers `ok: false`. */
  request(frame: Record<string, unknown>, timeoutMs?: number): Promise<ResultFrame>;
  /** Aborted when the connection is gone. */
  readonly signal: AbortSignal;
  /** Close the connection (a host taken over); reports it gone. */
  end?(reason: string): void;
  /**
   * Resolves once what was sent is written out, or the connection is gone; at once when nothing is
   * held back. For answers that are large and asked for one after another (`blob.get`, PR-2).
   */
  flushed?(): Promise<void>;
}

/** Host-protocol frames (docs/HOSTS.md §4), handled by the daemon. */
export interface HostFrames {
  handle(peer: Peer, frame: HostRequestFrame): Promise<Outcome>;
  gone(peer: Peer): void;
  /**
   * A connection admitted with backend `id`'s key before any `host.hello` (the console's `/ws`):
   * it is that backend's from now on, so its key going away closes it too (PB-3). `access`: the
   * level of the key it was admitted with (default `readwrite`); its hello takes that key only (PB-7).
   */
  attachBackend?(peer: Peer, id: string, access?: BackendAccess): void;
}

/** What the socket server needs from the gateway. */
export interface LocalHost {
  readonly hub: Hub;
  localOrigin(sessionKey: string): Origin;
  command(cmd: ClientCommand, origin: Origin): Promise<Outcome>;
  /** `archived` (feature `session.archive`): which sessions by whether they are put away; `includeChildren` (EX-9): default false omits subagents. */
  sessions(archived?: ArchivedFilter, includeChildren?: boolean): SessionInfo[];
  /** Feature `session.caps` (CL-1): what a session can do, for `subscribe`'s answer; undefined while unknown. */
  sessionCaps?(sessionKey: string): SessionCaps | undefined;
  /** `client.features`: what this daemon speaks (as `host.hello` lists it); without it the answer lists none. */
  clientFeatures?(): string[];
  /** Feature `session.placement` (PL-1): where a session runs, for `subscribe`'s answer; undefined when it cannot be placed. */
  sessionPlacement?(sessionKey: string): Placement | undefined;
  /** Feature `session.placement`: the `machines` frame's answer; without it the frame is `unsupported`. */
  machines?(): PlacementMachine[];
  /** Feature `host.status` (SR-1): the `status` frame, as the connection's origin (owner or host); without it the frame is `unsupported`. */
  hostStatus?(origin: Origin): Outcome;
  /** Feature `agents.list`: reachable sessions for owner/host connections; without it the frame is `unsupported`. */
  agentsList?(): AgentsListAnswer;
  /** Feature `session.create.place`: the `session.create` frame (once per principal and `opId`); without it the frame is `unsupported`. */
  createSession?(
    args: SessionCreateArgs & { opId: string },
    origin: Origin,
    opts?: { onSessionReady?: (sessionKey: string) => void },
  ): Promise<Outcome & { seq?: number; replayed?: true }>;
  /** Connection-scoped live waiting caller tracking: suppresses owner inbox/channel IO rules while the caller is connected. */
  canCallerWait?(sessionKey: string, origin: Origin): boolean;
  addCallerWaiter?(sessionKey: string, token: symbol, origin?: Origin): void;
  removeCallerWaiter?(sessionKey: string, token: symbol): void;
  /** Feature `models`: the `models` frame's answer, as the connection's origin (a provider's details for the owner alone); without it the frame is `unsupported`. */
  modelsAnswer?(q: ModelsQuery, origin?: Origin): Outcome | Promise<Outcome>;
  /** Feature `session.config`: the `session.config` frame's answer; without it the frame (and `session.config.set`) is `unsupported`. */
  sessionConfigAnswer?(sessionKey: string): Outcome;
  /** Feature `sessions.past`: the `sessions.past` frame's answer, as the connection's origin; without it the frame is `unsupported`. */
  sessionsPast?(q: SessionsPastQuery, origin: Origin): Promise<Outcome>;
  /** Feature `session.archive`: the `session.archive` frame, as the connection's origin (once per principal and `opId` when it has one); without it the frame is `unsupported`. */
  sessionArchive?(args: { sessionKey: string; archived?: boolean; opId?: string; close?: boolean; force?: boolean }, origin: Origin): Promise<Outcome & { seq?: number; replayed?: true }>;
  /** Feature `session.retire` (PL-13): the owner or a host retiring a session by key. */
  sessionRetire?(args: SessionRetireRequest, origin: Origin): Promise<Outcome>;
  /** Feature `session.rename` (SI-2): the `session.rename` frame, as the connection's origin (once per principal and `opId` when it has one); without it the frame is `unsupported`. */
  sessionRename?(args: { sessionKey: string; title: string | null; opId?: string }, origin: Origin): Promise<Outcome & { seq?: number; replayed?: true }>;
  /** Feature `session.role` (SI-11): the `session.role.set` frame, as the connection's origin (once per principal and `opId` when it has one); without it the frame is `unsupported`. */
  sessionSetRole?(args: { sessionKey: string; role: string | null; scope?: string | null; handoff?: string | null; opId?: string }, origin: Origin): Promise<Outcome & { seq?: number; replayed?: true }>;
  /** Feature `session.role.handover` (SI-12): the `session.role.handover` frame, as the connection's origin (the owner or a host). */
  sessionRoleHandover?(args: SessionRoleHandoverRequest & { opId?: string }, origin: Origin): Promise<Outcome & { replayed?: true }>;
  /** Feature `session.info` (SI-3): the `session.info` frame, as the connection's origin; without it the frame is `unsupported`. */
  sessionInfoQuery?(q: SessionInfoQuery, origin: Origin): Promise<Outcome>;
  /** Feature `session.files` (SI-4): the `session.files` frame, as the connection's origin; without it the frame is `unsupported`. */
  sessionFilesQuery?(sessionKey: string, origin: Origin, opts?: { turnId?: string }): Outcome;
  /** Feature `session.item.diff` (SI-9): structured hunks of one completed `file_change` item. */
  sessionItemDiffQuery?(q: SessionItemDiffQuery, origin: Origin): Promise<Outcome>;
  /** Feature `session.item.diff` (SI-9): recorded changes to one file across the session or a turn. */
  sessionDiffFileQuery?(q: SessionDiffFileQuery, origin: Origin): Promise<Outcome>;
  /** Feature `session.item.full` (docs/HOSTS.md §4.53): one item's part, whole, page by page. */
  sessionItemFullQuery?(q: SessionItemFullQuery, origin: Origin): Promise<Outcome>;
  /** Feature `session.item.children` (docs/HOSTS.md §4.54): the items a subagent item's run produced. */
  sessionItemChildrenQuery?(q: SessionItemChildrenQuery, origin: Origin): Promise<Outcome>;
  /** Feature `requests.list`: open pending requests across sessions (or one session), as the connection's origin; without it the frame is `unsupported`. */
  requestsList?(origin: Origin, opts?: { sessionKey?: string; includeParked?: boolean }): Outcome;
  /** Feature `requests.appointed` (RQ-8): list owner appointments (owner/host only). */
  appointmentsList?(origin: Origin, opts?: { includeAll?: boolean }): Outcome;
  /** Feature `requests.appointed` (RQ-8): add a runtime owner appointment (owner/host only). */
  appointmentsAdd?(origin: Origin, draft: AppointmentDraft): Outcome;
  /** Feature `requests.appointed` (RQ-8): revoke an appointment (owner/host only). */
  appointmentsRemove?(origin: Origin, appointmentId: string): Outcome | Promise<Outcome>;
  /** Feature `requests.appointed` (RQ-8): list requests answered by appointed agents (owner/host only). */
  requestsAppointedList?(origin: Origin, query?: AppointedDecisionsListQuery): Outcome;
  /** Feature `requests.appointed` (RQ-8): overturn an appointed-agent decision (owner/host only). */
  requestsOverturn?(origin: Origin, args: RequestOverturnArgs): Promise<Outcome>;
  /** Feature `providers` (decision 84): a machine's providers as it reports them. */
  providersList?(origin: Origin, q: { machine?: string; refresh?: boolean; provider?: string }): Promise<Outcome>;
  /** Feature `providers`: add a provider by path on a machine (owner/host only). */
  harnessManage?(origin: Origin, q: { machine?: string; action: string; params?: Record<string, unknown> }): Promise<Outcome>;
  providersAdd?(origin: Origin, q: { machine?: string; path: string; kind?: string }): Promise<Outcome>;
  /** Feature `providers`: remove a provider the owner added (owner/host only). */
  providersRemove?(origin: Origin, q: { machine?: string; provider: string }): Promise<Outcome>;
  /** Feature `providers.candidates`: files and homes on a machine that could be added as providers (owner/host only). */
  providersCandidates?(origin: Origin, q: { machine?: string; kind?: string }): Promise<Outcome>;
  /** Feature `settings.usage`: how often the owner sets each key of a kind. */
  settingsUsage?(origin: Origin, kind: string): Promise<Outcome>;
  /** Feature `harness.settings`: a harness kind's settings, all of them, as its module offers them. */
  harnessSettings?(origin: Origin, kind: string): Outcome;
  /** Feature `settings.defaults`: the defaults saved for sessions' settings (owner/host only). */
  settingsDefaults?(origin: Origin): Outcome;
  /** Feature `settings.defaults`: save or remove one default (owner/host only). */
  settingsDefaultsSet?(origin: Origin, args: SettingsDefaultsSetArgs): Outcome;
  /** Feature `presets`: the presets saved (owner/host only). */
  presets?(origin: Origin): Outcome;
  /** Feature `presets`: save one preset, or rename or move one (`from`) (owner/host only). */
  presetsSave?(origin: Origin, args: PresetsSaveArgs): Outcome;
  /** Feature `presets`: remove one preset (owner/host only). */
  presetsRemove?(origin: Origin, args: PresetsRemoveArgs): Outcome;
  /** Feature `io.rules`: list IO rules (owner/host only). */
  rulesList?(origin: Origin, opts?: RulesListArgs): Outcome;
  /** Feature `io.rules`: add a runtime IO rule (owner/host only). */
  rulesAdd?(origin: Origin, rule: IoRuleDraft): Outcome;
  /** Feature `io.rules`: remove/revoke an IO rule (owner/host only). */
  rulesRemove?(origin: Origin, ruleId: string): Outcome | Promise<Outcome>;
  /** Feature `io.rules`: read-only dry-run simulation against active IO rules (owner/host only). */
  rulesTest?(origin: Origin, sample: IoRuleTestSample): Outcome;
  /** Feature `io.rules.pause`: pause or resume a rule, built-in ones too (owner/host only). */
  rulesSetEnabled?(origin: Origin, ruleId: string, enabled: boolean): Outcome | Promise<Outcome>;
  /** Feature `machine.state`: put a machine into maintenance or take it out (owner/host only, never through a link). */
  machineStateSet?(origin: Origin, req: MachineStateSetRequest): Outcome;
  /** Feature `session.git` (SI-10): live working-tree git status. */
  sessionGitStatusQuery?(q: SessionGitStatusQuery, origin: Origin): Promise<Outcome>;
  /** Feature `session.git` (SI-10): live uncommitted git diff for one file. */
  sessionGitDiffQuery?(q: SessionGitDiffQuery, origin: Origin): Promise<Outcome>;
  /** Feature `session.fs` (SI-10): read-only single-directory listing. */
  sessionFsListQuery?(q: SessionFsListQuery, origin: Origin): Promise<Outcome>;
  /** Feature `session.fs` (SI-10): bounded text file read. */
  sessionFsReadQuery?(q: SessionFsReadQuery, origin: Origin): Promise<Outcome>;
  /** Feature `session.fs` (SI-10): bounded read-only file search. */
  sessionFsFindQuery?(q: SessionFsFindQuery, origin: Origin): Promise<Outcome>;
  /** Feature `session.close`: the `session.close` frame, as the connection's origin; without it the frame is `unsupported`. */
  sessionClose?(args: { sessionKey: string; force?: boolean }, origin: Origin): Promise<Outcome>;
  /** Feature `session.adopt`: the `session.adopt` frame, as the connection's origin; without it the frame is `unsupported`. */
  sessionAdopt?(args: SessionAdoptArgs, origin: Origin): Promise<Outcome>;
  /** `session.read` (docs/HOSTS.md §4.28): another session's brief, page or turn, as the connection's origin; without it the frame is `unsupported`. */
  sessionRead?(q: SessionReadQuery, origin: Origin): Promise<Outcome>;
  /** Feature `session.history`: page backwards through a session's durable event log. */
  sessionHistory?(args: SessionHistoryQuery): Outcome;
  /** Feature `session.config`: the `session.config.set` frame (once per principal and `opId`). */
  setSessionConfig?(args: SessionConfigSet & { sessionKey: string; opId: string }, origin: Origin): Promise<Outcome & { seq?: number; replayed?: true }>;
  addWatch(by: Origin, watch: WatchDraft): Promise<AddWatchResult>;
  removeWatch(by: Origin, id: string): Promise<RemoveWatchResult>;
  listWatches(filter?: string | WatchListFilter): Watch[];
  /** Host protocol; without it host frames are answered `unsupported`. */
  readonly hostFrames?: HostFrames;
  /** `tui.attach` (decision 15); without it the frame is answered `unsupported`. */
  tuiAttach?(sessionKey: string | undefined): Promise<Outcome>;
  /** `wait.*` and `notices.*` frames (feature `waits`); without it they are answered `unsupported`. */
  readonly waitFrames?: Pick<KernelWaits, 'add' | 'remove' | 'resume' | 'list' | 'read' | 'ack'>;
  /** `session.tell`, `session.ask`, and `listen.*` frames (features `reach.tell`, `reach.listen`, `reach.listen.line`, `timers.wake`). */
  readonly listenFrames?: Pick<KernelListen, 'tell' | 'ask' | 'add' | 'list' | 'stopListener' | 'next' | 'consent' | 'addTimer' | 'listTimers' | 'cancelTimer'> & {
    pauseTimer?(origin: Origin, f: ListenTimerPauseRequest): Promise<Outcome>;
    resumeTimer?(origin: Origin, f: ListenTimerResumeRequest): Promise<Outcome>;
    summary?: KernelListen['summary'];
    /** `listen.hold` (feature `reach.wake`, RF-24). */
    hold?(origin: Origin, f: ListenHoldRequest): Promise<Outcome>;
  };
  /** Feature `dispatches` (EX-9): the `dispatched.list` frame; without it answered `unsupported`. */
  dispatchedList?(q: DispatchedQuery, origin: Origin): Outcome;
  /** Feature `feed.deliveries` (FD-2): the `deliveries.list` frame; without it answered `unsupported`. */
  deliveriesList?(q: DeliveriesListQuery, origin: Origin): Outcome;
  /** Feature `io.items`: the `items.list` frame; without it answered `unsupported`. */
  itemsList?(q: ItemsListQuery, origin: Origin): Outcome;
  /** Topic frames; without it they are answered `unsupported`. */
  readonly topicFrames?: {
    topicList(f: { conversation?: string; sessionKey?: string }): Topic[];
    topicSwitch(f: TopicSwitchFrame, origin: Origin): Promise<Outcome>;
  };
  /**
   * A frame with `opId` (feature `client.opId`, INVARIANTS PR-3): acts once per (principal, opId),
   * a retry gets the first answer. Without it `opId` is ignored like any unknown field.
   */
  clientOp?(f: OpFrame, origin: Origin): Promise<OpOutcome>;
  /**
   * `module.connect`: hand the connection to the running feature module `module`
   * (`ModuleInstance.connect`); accepted, every later value on it is the module's. Without it the
   * frame is answered `unsupported`.
   */
  moduleConnect?(module: string, hello: unknown, conn: ModuleConnection): Promise<Outcome>;
  /** Session-token authenticated RPC (`session.hello` on local socket and `ExecRpc` on executor link). */
  handleSessionRpc?(token: string, op: string, body: unknown, ctx: { machineId: string | null; signal?: AbortSignal }): Promise<Outcome>;
  /** Scoped client key hooks (CK-1..CK-4). */
  clientKeyCurrent?(id: string, keyId: string): VerifiedClientKey | undefined;
  checkClientKeyFrameRate?(id: string): { ok: true } | { ok: false; scope: 'per_key' | 'total'; message: string };
  ownsClientSession?(clientId: string, sessionKey: string): boolean;
  clientBlobPut?(clientId: string, f: HostBlobPut): Promise<Outcome>;
  detachClientPeer?(peer: Peer): void;
}

const HOST_TYPES = new Set<string>(HOST_REQUEST_FRAME_TYPES);

/**
 * The local endpoint: a Unix socket (0600, in a private directory: one it
 * creates 0700, or an existing one that is already ours and 0700) speaking
 * JSONL frames: client frames (frames.ts) and host frames (protocol host.ts).
 * Anyone who can open it acts as the configured local principal, so it must
 * stay private to this user; host frames additionally need `host.hello` with
 * the daemon's token, after which client frames carry the host's origin.
 */
export class LocalServer {
  private server: Server | undefined;
  private readonly conns = new Set<FrameConn>();
  /** Inode of the socket this server bound (close() removes only that). */
  private ino: number | undefined;

  constructor(
    private readonly host: LocalHost,
    readonly path: string,
  ) {}

  get listening(): boolean {
    return this.server?.listening === true;
  }

  async listen(): Promise<void> {
    // sun_path is 104 bytes on macOS, 108 on Linux.
    if (Buffer.byteLength(this.path) > 103) throw new Error(`socket path is too long for a Unix socket (${Buffer.byteLength(this.path)} bytes): ${this.path}; set socketPath`);
    const dir = dirname(this.path);
    // Only a directory this server creates is made 0700; an existing one (a project dir, $HOME)
    // is never chmodded, but it must already be private, or anyone could reach the socket.
    if (mkdirSync(dir, { recursive: true, mode: 0o700 }) !== undefined) chmodSync(dir, 0o700);
    else assertPrivate(statSync(dir), `socket directory ${dir}`);

    const deadline = Date.now() + 2000;
    let delay = 25;
    for (;;) {
      const old = lstatOrUndefined(this.path);
      if (old) {
        if (!old.isSocket()) throw new Error(`${this.path} exists and is not a socket; refusing to remove it (set socketPath to a dedicated path)`);
        if (await canConnect(this.path)) {
          const remaining = deadline - Date.now();
          if (remaining > 0) {
            await sleep(Math.min(delay, remaining));
            delay = Math.min(100, delay * 2);
            continue;
          }
          throw new ConfigError(`another gateway is listening on ${this.path} (stop it, or give this one its own dataDir or socketPath)`);
        }
        assertOwned(old, `stale socket ${this.path}`);
        try {
          unlinkSync(this.path); // stale socket from a crashed process
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
      }
      const server = createServer((socket) => {
        const c = new FrameConn(socketTransport(socket), this.host, () => this.conns.delete(c));
        const decoder = new FrameDecoder(() => c.badLine('line is not JSON'));
        socket.on('data', (chunk: Buffer) => {
          // Line by line (a newline byte is never inside a UTF-8 character): a bad line is answered
          // in its place, after the lines before it (a `module.connect` among them takes what follows).
          let start = 0;
          for (let nl = chunk.indexOf(10); nl >= 0; nl = chunk.indexOf(10, start)) {
            for (const raw of decoder.push(chunk.subarray(start, nl + 1))) c.receive(raw);
            start = nl + 1;
          }
          if (start < chunk.length) for (const raw of decoder.push(chunk.subarray(start))) c.receive(raw);
        });
        socket.on('close', () => c.drop());
        socket.on('error', () => c.drop());
        this.conns.add(c);
      });
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(this.path, () => {
            server.off('error', reject);
            resolve();
          });
        });
      } catch (err) {
        try {
          server.close();
        } catch {
          // ignore close error
        }
        if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
          const remaining = deadline - Date.now();
          if (remaining > 0) {
            await sleep(Math.min(delay, remaining));
            delay = Math.min(100, delay * 2);
            continue;
          }
          if (await canConnect(this.path)) {
            throw new ConfigError(`another gateway is listening on ${this.path} (stop it, or give this one its own dataDir or socketPath)`);
          }
        }
        throw err;
      }
      this.server = server;
      chmodSync(this.path, 0o600);
      this.ino = lstatSync(this.path).ino;
      return;
    }
  }

  close(reason: string): void {
    for (const c of [...this.conns]) c.end(reason);
    this.server?.close();
    this.server = undefined;
    // Only our own socket: the path may have been replaced since.
    const st = lstatOrUndefined(this.path);
    if (st?.isSocket() && st.ino === this.ino) unlinkSync(this.path);
    this.ino = undefined;
  }
}

function lstatOrUndefined(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

function assertOwned(st: Stats, what: string): void {
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) throw new Error(`${what} is owned by uid ${st.uid}, not ${uid}`);
}

/** Ours and not reachable by group/others. */
function assertPrivate(st: Stats, what: string): void {
  assertOwned(st, what);
  if (st.mode & 0o077) throw new Error(`${what} is accessible to other users (mode ${(st.mode & 0o777).toString(8)}); chmod 700 it or use a dedicated directory`);
}

function canConnect(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createConnection(path);
    s.once('connect', () => {
      s.destroy();
      resolve(true);
    });
    s.once('error', () => resolve(false));
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * How a connection's frames travel: a Unix socket (JSONL) or a WebSocket (one
 * frame per text message). The connection decodes nothing itself; its owner
 * hands it decoded frames (`FrameConn.receive`) and reports the end (`drop`).
 */
export interface FrameTransport {
  /** Write one frame; false when it was not written (gone) or the buffer is full (then `drained` resolves). */
  write(frame: Record<string, unknown>): boolean;
  /** Resolves when writing may continue, or the transport is gone. */
  drained(): Promise<void>;
  /**
   * Resolves once every frame written so far has left this process (or the transport is gone); at
   * once when nothing is held. For a transport whose `write` reports the buffer full only far above
   * one large answer (`/ws`); without it a connection waits on `drained` after a `write` that said so.
   */
  flushed?(): Promise<void>;
  /** True once the transport cannot write any more. */
  readonly gone: boolean;
  /** Close after flushing. */
  end(): void;
}

/** How long an ended Unix-socket connection may flush before it is destroyed (as /ws terminates). */
const SOCKET_CLOSE_GRACE_MS = 1000;

function socketTransport(socket: Socket): FrameTransport {
  return {
    write: (f) => !socket.destroyed && socket.write(encodeFrame(f)),
    drained: () =>
      new Promise<void>((resolve) => {
        if (socket.destroyed) return resolve();
        const done = () => {
          socket.off('drain', done);
          socket.off('close', done);
          resolve();
        };
        socket.on('drain', done);
        socket.on('close', done);
      }),
    get gone() {
      return socket.destroyed;
    },
    end: () => {
      socket.end();
      // A half-closed socket can still be read: destroy it once the last frames had time to flush.
      setTimeout(() => socket.destroy(), SOCKET_CLOSE_GRACE_MS).unref();
    },
  };
}

export interface FrameConnOptions {
  /** Origin of client frames before `host.hello` (default: the host's local origin). */
  origin?: (sessionKey: string) => Origin;
  /**
   * The connection was admitted with this backend's key (the console's `/ws`, PB-1): it sends no
   * client frame, before `host.hello` or after it, and its `host.hello` must be that backend's key.
   */
  backend?: string;
  /**
   * The connection was admitted with a scoped client key (the console's `/ws`, CK-1..CK-4):
   * strict default-deny allowlist per scope, bounded to sessions it created, never host or owner.
   */
  clientKey?: VerifiedClientKey;
}

let connSeq = 0;

/**
 * One connection speaking the client frames and the host frames over any
 * transport: the Unix socket here, `/ws` of the console server.
 */
export class FrameConn implements Peer {
  readonly id = `conn_${++connSeq}`;
  auth?: Peer['auth'];
  private readonly subs = new Map<string, Subscription>();
  private readonly callerWaitTokens = new Map<string, symbol>();
  private readonly ac = new AbortController();
  /** Requests this side sent (inbound pushes, callouts), by id. */
  private readonly pending = new Map<string, (r: ResultFrame) => void>();
  private closed = false;
  /** A write did not go out at once: resolves when the transport drained (or is gone). */
  private backlog: Promise<void> | undefined;
  /** Set once a feature module took the connection (`module.connect`): every value from the far end is its. */
  private taken: ((value: unknown) => void) | undefined;
  /** While a `module.connect` is being answered: what came meanwhile, in order (the module's if it takes the connection, else frames). */
  private connecting: unknown[] | undefined;
  /** While `session.hello` is authenticating: queue pipelined frames so none race past the lock. */
  private sessionAuthenticating: unknown[] | undefined;
  /** Irreversibly locks this connection into session-token mode once `session.hello` succeeds. */
  private sessionToken: string | undefined;
  /** Once `session.hello` fails on this connection, refuse any subsequent downgrade to owner ops. */
  private sessionHelloFailed = false;

  constructor(
    private readonly transport: FrameTransport,
    private readonly host: LocalHost,
    private readonly onGone: () => void,
    private readonly opts: FrameConnOptions = {},
  ) {}

  /** One decoded frame from the peer. */
  receive(raw: unknown): void {
    // A connection ended (replaced by a host takeover, or closing) acts on nothing more:
    // a half-closed socket or a /ws in its close grace can still deliver frames.
    if (this.closed) return;
    if (this.taken) return this.taken(raw);
    if (this.connecting) return void this.connecting.push(raw);
    if (this.sessionAuthenticating) return void this.sessionAuthenticating.push(raw);
    void this.onFrame(raw);
  }

  /** A line that is not JSON: answered `bad_json`, unless a module took the connection (its protocol has no such frame: dropped). */
  badLine(message: string): void {
    if (this.taken || this.connecting) return;
    this.send({ v: PROTOCOL_VERSION, type: 'result', id: '', ok: false, error: { code: 'bad_json', message } });
  }

  get signal(): AbortSignal {
    return this.ac.signal;
  }

  send(f: ServerFrame | Record<string, unknown>): boolean {
    if (this.closed || this.transport.gone) return false;
    const written = this.transport.write(f);
    if (!written && !this.transport.gone && !this.backlog) {
      const clear = () => {
        this.backlog = undefined;
      };
      this.backlog = this.transport.drained().then(clear, clear);
    }
    return written;
  }

  flushed(): Promise<void> {
    if (this.closed || this.transport.gone) return Promise.resolve();
    return this.transport.flushed?.() ?? this.backlog ?? Promise.resolve();
  }

  request(frame: Record<string, unknown>, timeoutMs = 60_000): Promise<ResultFrame> {
    const id = `d_${randomUUID()}`;
    const fail = (code: string, message: string): ResultFrame => ({ v: PROTOCOL_VERSION, type: 'result', id, ok: false, error: { code, message } });
    if (this.closed) return Promise.resolve(fail('disconnected', 'connection closed'));
    return new Promise((resolve) => {
      const t = setTimeout(() => done(fail('timeout', `no answer within ${timeoutMs} ms`)), timeoutMs);
      t.unref?.();
      const done = (r: ResultFrame) => {
        clearTimeout(t);
        this.pending.delete(id);
        resolve(r);
      };
      this.pending.set(id, done);
      if (!this.send({ v: PROTOCOL_VERSION, ...frame, id })) done(fail('disconnected', 'connection closed'));
    });
  }

  private result(id: string, o: Outcome & { opId?: string; seq?: number; replayed?: true }): void {
    // Only an answer to a frame whose opId was honoured says more than a plain result (client.opId).
    const op = { ...(o.opId !== undefined ? { opId: o.opId } : {}), ...(o.seq !== undefined ? { seq: o.seq } : {}), ...(o.replayed ? { replayed: true } : {}) };
    // `detail` (the client wire only, feature `session.create.place`): what the refused value was and what there is instead.
    this.send(
      o.ok
        ? { v: PROTOCOL_VERSION, type: 'result', id, ok: true, value: o.value, ...op }
        : {
            v: PROTOCOL_VERSION,
            type: 'result',
            id,
            ok: false,
            error: {
              code: o.code,
              message: o.message,
              ...(o.retryable !== undefined ? { retryable: o.retryable } : {}),
              ...(o.detail ? { detail: o.detail } : {}),
            },
            ...op,
          },
    );
  }

  /** The command, when its `opId` is one the server honours (input and interrupt; a method's own are `answerMethod`'s). */
  private opFrame(f: ClientFrame): OpFrame | undefined {
    if (!this.host.clientOp || !('opId' in f) || f.opId === undefined) return undefined;
    if (f.type === 'command' && (f.command.type === 'input' || f.command.type === 'interrupt')) return f as OpFrame;
    return undefined;
  }

  private async onOp(f: OpFrame): Promise<void> {
    const key = f.type === 'command' ? f.command.sessionKey : f.type === 'watch.add' ? f.watch.target.sessionKey : f.conversation;
    try {
      this.result(f.id, { ...(await this.host.clientOp!(f, this.origin(key))), opId: f.opId });
    } catch (e) {
      this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message, opId: f.opId });
    }
  }

  private async onFrame(raw: unknown): Promise<void> {
    const type = raw && typeof raw === 'object' ? (raw as { type?: unknown }).type : undefined;
    const rawId = raw && typeof raw === 'object' && typeof (raw as { id?: unknown }).id === 'string' ? (raw as { id: string }).id : undefined;

    // P0-3: Once locked into session-token mode via `session.hello`, intercept EVERY subsequent frame
    // BEFORE `HOST_TYPES.has(type)` and `parseClientFrame`, routing solely through `Gateway.handleSessionRpc`.
    if (this.sessionToken !== undefined) {
      if (rawId === undefined) return;
      if (typeof type !== 'string' || !type) {
        return this.result(rawId, { ok: false, code: 'invalid_frame', message: 'frame must have a string type', retryable: false });
      }
      if ((raw as { v?: unknown }).v !== PROTOCOL_VERSION) {
        return this.result(rawId, { ok: false, code: 'invalid_frame', message: 'invalid protocol version', retryable: false });
      }
      if (!this.host.handleSessionRpc) {
        return this.result(rawId, { ok: false, code: 'unsupported', message: 'session RPC is not supported by this server', retryable: false });
      }
      const { v: _v, type: _t, id: _i, ...body } = raw as Record<string, unknown>;
      try {
        return this.result(rawId, await this.host.handleSessionRpc(this.sessionToken, type, body, { machineId: null, signal: this.signal }));
      } catch (e) {
        return this.result(rawId, { ok: false, code: 'internal', message: (e as Error).message, retryable: false });
      }
    }
    if (this.sessionHelloFailed) {
      if (rawId !== undefined) {
        this.result(rawId, { ok: false, code: 'unauthorized', message: 'session.hello failed on this connection', retryable: false });
      }
      return;
    }

    if (type === 'result') {
      // The answer to a request this side sent (an inbound push, a callout).
      const id = (raw as { id?: unknown }).id;
      if (typeof id === 'string') this.pending.get(id)?.(raw as ResultFrame);
      return;
    }
    // CK-1..CK-4: Scoped client key gate runs BEFORE host frames and BEFORE general client frames.
    // Strict default-deny: verifies key still active, enforces per-key & total frame rate, checks
    // explicit scope allowlist, handles `blob.put` directly, and enforces per-key session ownership.
    const ck = this.opts.clientKey;
    let ckCurrent: VerifiedClientKey | undefined;
    if (ck !== undefined) {
      const current = this.host.clientKeyCurrent?.(ck.id, ck.keyId);
      if (!current) {
        setImmediate(() => this.end('this client key is no longer valid'));
        if (rawId !== undefined) {
          this.result(rawId, { ok: false, code: 'unauthorized', message: 'this client key is no longer valid' });
        }
        return;
      }
      ckCurrent = current;
      const rate = this.host.checkClientKeyFrameRate?.(ck.id);
      if (rate && !rate.ok) {
        if (rawId !== undefined) {
          this.result(rawId, { ok: false, code: 'rate_limited', message: rate.message, retryable: true, detail: { scope: rate.scope } });
        }
        return;
      }
      if (rawId === undefined) return;
      const cls = classifyClientKeyFrame(raw);
      if (cls.kind === 'forbidden') {
        return this.result(rawId, {
          ok: false,
          code: 'forbidden',
          message: cls.reason,
          detail: { reason: 'client_key_forbidden', frame: cls.label },
        });
      }
      if (!current.scopes.has(cls.scope)) {
        return this.result(rawId, {
          ok: false,
          code: 'forbidden',
          message: `client key "${ck.id}" lacks required scope "${cls.scope}" for ${cls.label}`,
          detail: { reason: 'missing_scope', requiredScope: cls.scope, frame: cls.label },
        });
      }
      if (type === 'blob.put') {
        if (!check(HostBlobPut, raw)) {
          return this.result(rawId, { ok: false, code: 'invalid_frame', message: errors(HostBlobPut, raw).slice(0, 3).join('; ') || 'invalid frame' });
        }
        if (!this.host.clientBlobPut) {
          return this.result(rawId, { ok: false, code: 'unsupported', message: 'blob.put is not supported by this server' });
        }
        try {
          return this.result(rawId, await this.host.clientBlobPut(ck.id, raw as HostBlobPut));
        } catch (e) {
          return this.result(rawId, { ok: false, code: 'internal', message: (e as Error).message });
        }
      }
    }
    {
      const blank = blankSessionKeyField(raw);
      if (blank !== undefined) {
        if (rawId !== undefined) this.result(rawId, { ok: false, code: 'bad_request', message: `${blank} must not be empty or blank (a session key names a session)`, retryable: false, detail: { fields: [blank] } });
        return;
      }
    }
    if (typeof type === 'string' && HOST_TYPES.has(type)) return this.onHostFrame(raw);
    if (this.opts.backend !== undefined || this.auth?.backend) {
      // PB-1: a backend's key opens no client frame (input, subscribe, sessions, watches, topics, tui.attach).
      // Before hello too: a `/ws` connection admitted with a key would otherwise speak as the console's owner.
      const id = (raw as { id?: unknown }).id;
      if (typeof id === 'string') this.result(id, { ok: false, code: 'forbidden', message: 'a backend key cannot send client frames', detail: { reason: 'backend_key' } });
      return;
    }
    const p = parseClientFrame(raw);
    if (!p.ok) {
      // Unknown frame types without an id are ignored, as on the adapter bridges.
      if (p.id !== undefined) this.result(p.id, { ok: false, code: 'invalid_frame', message: p.error });
      return;
    }
    const f: ClientFrame = p.frame;
    // CK-3: enforce per-key session ownership on every session-scoped frame before any handler or op receipt runs.
    if (ck !== undefined) {
      const owns = (sessionKey: string): boolean => this.host.ownsClientSession?.(ck.id, sessionKey) === true;
      const notOwner = (sessionKey: string) =>
        this.result(f.id, {
          ok: false,
          code: 'forbidden',
          message: `client key "${ck.id}" may only access sessions it created (${sessionKey})`,
          detail: { reason: 'not_creator', sessionKey },
        });
      switch (f.type) {
        case 'sessions': {
          const all = this.host.sessions(f.archived ?? 'exclude', f.includeChildren === true);
          const mine = all.filter((s) => owns(s.sessionKey) || (f.includeChildren === true && s.parent !== undefined && owns(s.parent)));
          return this.result(f.id, { ok: true, value: mine });
        }
        case 'models': {
          if (f.sessionKey !== undefined && !owns(f.sessionKey)) return notOwner(f.sessionKey);
          const effectiveMachine = f.machine ?? (f.sessionKey === undefined ? LOCAL_MACHINE : undefined);
          if (
            effectiveMachine !== undefined &&
            ckCurrent?.bounds?.machines !== undefined &&
            ckCurrent.bounds.machines !== '*' &&
            !ckCurrent.bounds.machines.includes(effectiveMachine)
          ) {
            return this.result(f.id, {
              ok: false,
              code: 'launch_not_allowed',
              message: `client key "${ck.id}" is not allowed to query machine ${effectiveMachine}`,
              detail: { fields: ['machine'], machine: effectiveMachine },
            });
          }
          break;
        }
        case 'session.info':
          if ('sessionKey' in f && typeof (f as { sessionKey?: unknown }).sessionKey === 'string') {
            const sk = (f as { sessionKey: string }).sessionKey;
            if (!owns(sk)) return notOwner(sk);
          } else {
            return this.result(f.id, {
              ok: false,
              code: 'forbidden',
              message: `client key "${ck.id}" may only query session.info by sessionKey for sessions it created`,
              detail: { reason: 'not_creator' },
            });
          }
          break;
        case 'session.history':
        case 'session.config':
        case 'session.config.set':
        case 'session.archive':
        case 'session.close':
        case 'session.rename':
        case 'session.role.set':
        case 'session.files':
        case 'session.item.diff':
        case 'session.item.full':
        case 'session.item.children':
        case 'session.diff.file':
        case 'session.git.status':
        case 'session.git.diff':
        case 'session.fs.list':
        case 'session.fs.read':
        case 'session.fs.find':
          if (!owns(f.sessionKey)) return notOwner(f.sessionKey);
          break;
        case 'requests.list':
          if (f.sessionKey !== undefined && !owns(f.sessionKey)) return notOwner(f.sessionKey);
          break;
        case 'session.role.handover':
          if (!owns(f.to)) return notOwner(f.to);
          if (f.from !== undefined && !owns(f.from)) return notOwner(f.from);
          break;
        case 'wait.add':
          if (!owns(f.child.sessionKey)) return notOwner(f.child.sessionKey);
          break;
        case 'command':
          if (f.command.type !== 'unsubscribe' && !owns(f.command.sessionKey)) return notOwner(f.command.sessionKey);
          break;
      }
    }
    if (f.type === 'session.hello') {
      if (this.auth || this.opts.backend !== undefined || this.subs.size > 0 || this.callerWaitTokens.size > 0 || this.connecting || this.sessionAuthenticating) {
        return this.result(f.id, {
          ok: false,
          code: 'forbidden',
          message: 'session.hello is not allowed on an authenticated, backend, or subscribed connection',
          retryable: false,
        });
      }
      if (!this.host.handleSessionRpc) {
        return this.result(f.id, { ok: false, code: 'unsupported', message: 'session.hello is not supported by this server', retryable: false });
      }
      const queued: unknown[] = [];
      this.sessionAuthenticating = queued;
      try {
        const res = await this.host.handleSessionRpc(f.token, 'caller.whoami', {}, { machineId: null, signal: this.signal });
        if (!res.ok) {
          this.sessionHelloFailed = true;
          this.result(f.id, res);
          return;
        }
        // Irreversibly lock this connection into session-token mode before replaying queued frames.
        this.sessionToken = f.token;
        this.result(f.id, res);
      } catch (e) {
        this.sessionHelloFailed = true;
        this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message, retryable: false });
      } finally {
        if (this.sessionAuthenticating === queued) this.sessionAuthenticating = undefined;
        for (const pendingRaw of queued) this.receive(pendingRaw);
      }
      return;
    }
    if (f.type === 'caller.whoami') {
      return this.result(f.id, {
        ok: true,
        value: {
          session: null,
          agent: null,
          machine: LOCAL_MACHINE,
          scope: 'owner',
          isolated: false,
          via: 'local',
        },
      });
    }
    if (f.type === 'module.connect') return this.onModuleConnect(f);
    if (f.type === 'tui.attach') {
      // The owner at this machine only: a host connection (token) does not open terminals.
      if (this.auth || !(this.origin('').principal?.labels ?? []).includes('owner')) return this.result(f.id, { ok: false, code: 'forbidden', message: 'tui.attach is for the local owner' });
      if (!this.host.tuiAttach) return this.result(f.id, { ok: false, code: 'unsupported', message: 'tui.attach is not supported by this server' });
      try {
        return this.result(f.id, await this.host.tuiAttach(f.sessionKey));
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    // A caller that waits on the session it creates: this connection waits (connection-scoped), the rest is the method's.
    if (f.type === 'session.create' && f.callerWaits === true && f.input !== undefined) {
      let createdKey: string | undefined;
      try {
        const res = await answerMethod(this.host, f, (key) => this.origin(key), this.signal, {
          onSessionReady: (key) => {
            createdKey = key;
            this.registerCallerWait(key);
          },
        });
        const val = res.ok ? (res.value as { sessionKey?: string; input?: { error?: unknown }; paneStart?: { state?: string } } | undefined) : undefined;
        const keepWaiting = res.ok && typeof val?.sessionKey === 'string' && !val.input?.error && val.paneStart?.state !== 'failed';
        if (keepWaiting) {
          this.registerCallerWait(val.sessionKey!);
        } else if (createdKey !== undefined) {
          this.releaseCallerWait(createdKey);
        }
        return this.result(f.id, res);
      } catch (e) {
        if (createdKey !== undefined) this.releaseCallerWait(createdKey);
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message, opId: f.opId });
      }
    }
    if (f.type !== 'command') {
      // Only client frames past the scope and ownership checks can opt in, never a module's call.
      const o = await answerMethod(this.host, f, (key) => this.origin(key), this.signal,
        f.type === 'session.history' ? { localHistory: true } : undefined);
      if (f.type === 'machines' && ck !== undefined && o.ok) {
        // CK-3: never expose owner's hand-opened observed terminal sessions or internal executor metadata to scoped client keys.
        const allowed = ckCurrent?.bounds?.machines;
        const machines = (o.value as { machines: PlacementMachine[] }).machines
          .filter((m) => allowed === undefined || allowed === '*' || allowed.includes(m.name))
          .map(({ observed: _observed, observeTrusted: _ot, observeWarning: _ow, wsUrl: _ws, update: _u, machineId: _mid, version: _ver, versionRelation: _vr, startup: _st, ...rest }) => rest);
        return this.result(f.id, { ok: true, value: { machines } });
      }
      return this.result(f.id, o);
    }
    const op = this.opFrame(f);
    if (op) return this.onOp(op);
    const cmd = f.command;
    try {
      if (cmd.type === 'subscribe') return this.result(f.id, this.subscribe(cmd));
      if (cmd.type === 'unsubscribe') {
        this.subs.get(cmd.sessionKey)?.close();
        this.subs.delete(cmd.sessionKey);
        this.releaseCallerWait(cmd.sessionKey);
        return this.result(f.id, { ok: true, value: {} });
      }
      this.result(f.id, await this.host.command(cmd, this.origin(cmd.sessionKey)));
    } catch (e) {
      this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
    }
  }

  /**
   * `module.connect`: the running module answers; accepted, the connection is its from here on (its
   * values both ways, no frames). What the module writes before the answer is sent after it; what the
   * far end writes before it is the module's once it took the connection, else read as frames.
   */
  private async onModuleConnect(f: Extract<ClientFrame, { type: 'module.connect' }>): Promise<void> {
    if (!this.host.moduleConnect) return this.result(f.id, { ok: false, code: 'unsupported', message: 'module.connect is not supported by this server' });
    if (this.auth || this.subs.size || this.connecting) return this.result(f.id, { ok: false, code: 'forbidden', message: 'module.connect is for a connection that has not said host.hello, has no subscription and is not connecting already' });
    const early: unknown[] = [];
    this.connecting = early;
    let listener: ((value: unknown) => void) | undefined;
    const kept: unknown[] = [];
    /** Writes before the answer went out (the result frame comes first). */
    let held: unknown[] | undefined = [];
    const conn: ModuleConnection = {
      send: (v) => {
        if (this.closed || this.transport.gone) return false;
        if (held) return held.push(v), true;
        return this.transport.write(v as Record<string, unknown>);
      },
      drained: () => (this.closed || this.transport.gone ? Promise.resolve() : this.transport.drained()),
      onValue: (fn) => {
        listener = fn;
        for (const v of kept.splice(0)) fn(v);
      },
      signal: this.ac.signal,
      close: () => this.end('closed by the module'),
    };
    let o: Outcome;
    try {
      o = await this.host.moduleConnect(f.module, f.hello, conn);
    } catch (e) {
      o = { ok: false, code: 'internal', message: (e as Error).message };
    }
    this.connecting = undefined;
    if (o.ok && !this.closed) {
      this.taken = (v) => (listener ? listener(v) : void kept.push(v));
      this.result(f.id, o);
      for (const v of held) this.transport.write(v as Record<string, unknown>);
      held = undefined;
      for (const v of early) this.taken(v);
      return;
    }
    held = undefined;
    this.result(f.id, o);
    for (const v of early) void this.onFrame(v);
  }

  private registerCallerWait(sessionKey: string): void {
    if (this.closed || this.callerWaitTokens.has(sessionKey)) return;
    const origin = this.origin(sessionKey);
    if (this.host.canCallerWait && !this.host.canCallerWait(sessionKey, origin)) return;
    const token = Symbol(`callerWait:${this.id}:${sessionKey}`);
    this.callerWaitTokens.set(sessionKey, token);
    this.host.addCallerWaiter?.(sessionKey, token, origin);
  }

  private releaseCallerWait(sessionKey: string): void {
    const token = this.callerWaitTokens.get(sessionKey);
    if (!token) return;
    this.callerWaitTokens.delete(sessionKey);
    this.host.removeCallerWaiter?.(sessionKey, token);
  }

  private subscribe(cmd: Extract<ClientCommand, { type: 'subscribe' }>): Outcome {
    this.subs.get(cmd.sessionKey)?.close();
    const sub = this.host.hub.subscribe({
      sessionKey: cmd.sessionKey,
      tier: cmd.tier,
      ...(cmd.fromSeq !== undefined ? { fromSeq: cmd.fromSeq } : {}),
      ...(cmd.filter ? { filter: cmd.filter } : {}),
    });
    this.subs.set(cmd.sessionKey, sub);
    if (cmd.callerWaits === true) {
      this.registerCallerWait(cmd.sessionKey);
    } else {
      this.releaseCallerWait(cmd.sessionKey);
    }
    // The result is written before the pump starts, so it always precedes the replay.
    queueMicrotask(() => void this.pump(cmd.sessionKey, sub));
    // Feature `session.caps`: the same object as the session's `SessionInfo.caps`, when it is known.
    const caps = this.host.sessionCaps?.(cmd.sessionKey);
    // Feature `session.placement`: the same object as the session's `SessionInfo.placement`.
    const placement = this.host.sessionPlacement?.(cmd.sessionKey);
    return { ok: true, value: { head: this.host.hub.log.head(cmd.sessionKey), ...(caps ? { caps } : {}), ...(placement ? { placement } : {}) } };
  }

  private async pump(sessionKey: string, sub: Subscription): Promise<void> {
    for await (const event of sub) {
      if (this.opts.clientKey !== undefined && this.host.ownsClientSession?.(this.opts.clientKey.id, sessionKey) !== true) {
        sub.close();
        if (this.subs.get(sessionKey) === sub) this.subs.delete(sessionKey);
        this.send({ v: PROTOCOL_VERSION, type: 'closed', sessionKey, reason: 'session is no longer exclusively held by this client key' });
        return;
      }
      if (!this.send({ v: PROTOCOL_VERSION, type: 'event', event })) {
        if (this.closed || this.transport.gone) return;
        await this.transport.drained();
      }
    }
  }

  end(reason: string): void {
    for (const key of this.subs.keys()) this.send({ v: PROTOCOL_VERSION, type: 'closed', sessionKey: key, reason });
    this.transport.end();
    this.drop();
  }

  /** Origin of this connection's client frames: the client key's when scoped, the host's once it said hello, else the connection's own (default the local principal). */
  private origin(sessionKey: string): Origin {
    if (this.opts.clientKey !== undefined) return clientKeyOrigin(this.opts.clientKey.id);
    if (this.auth) return this.auth.origin(sessionKey);
    return this.opts.origin ? this.opts.origin(sessionKey) : this.host.localOrigin(sessionKey);
  }

  private async onHostFrame(raw: unknown): Promise<void> {
    const id = typeof (raw as { id?: unknown }).id === 'string' ? (raw as { id: string }).id : undefined;
    if (!check(HostRequestFrame, raw)) {
      if (id !== undefined) this.result(id, { ok: false, code: 'invalid_frame', message: errors(HostRequestFrame, raw).slice(0, 3).join('; ') || 'invalid frame' });
      return;
    }
    const f = raw as HostRequestFrame;
    const hf = this.host.hostFrames;
    if (!hf) return this.result(f.id, { ok: false, code: 'unsupported', message: 'this server does not speak the host protocol' });
    if (f.type !== 'host.hello' && !this.auth) return this.result(f.id, { ok: false, code: 'unauthorized', message: `${f.type} needs host.hello with the daemon's token first` });
    try {
      this.result(f.id, await hf.handle(this, f));
    } catch (e) {
      this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
    }
  }

  /** The transport is gone: end subscriptions, fail pending requests, tell the host side. */
  drop(): void {
    if (this.closed) return;
    this.closed = true;
    delete this.auth;
    this.sessionAuthenticating = undefined;
    this.ac.abort();
    for (const s of this.subs.values()) s.close();
    this.subs.clear();
    if (this.callerWaitTokens.size > 0) {
      const tokens = [...this.callerWaitTokens.entries()];
      this.callerWaitTokens.clear();
      for (const [key, token] of tokens) {
        this.host.removeCallerWaiter?.(key, token);
      }
    }
    for (const [id, r] of [...this.pending]) r({ v: PROTOCOL_VERSION, type: 'result', id, ok: false, error: { code: 'disconnected', message: 'connection closed' } });
    this.pending.clear();
    this.host.hostFrames?.gone(this);
    this.host.detachClientPeer?.(this);
    this.onGone();
  }
}
