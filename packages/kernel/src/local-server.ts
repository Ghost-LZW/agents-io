import { chmodSync, lstatSync, mkdirSync, statSync, unlinkSync, type Stats } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { FrameDecoder, HOST_REQUEST_FRAME_TYPES, HostBlobPut, HostRequestFrame, PROTOCOL_VERSION, check, encodeFrame, errors, type AgentsListAnswer, type AppointedDecisionsListQuery, type AppointmentDraft, type BackendAccess, type DeliveriesListQuery,
  type DispatchedQuery, type IoRuleDraft, type IoRuleTestSample, type ItemsListQuery, type ListenTimerPauseRequest, type ListenTimerResumeRequest, type ModuleConnection, type ModelsQuery, type Origin, type Placement, type PlacementMachine, type RequestOverturnArgs, type ResultFrame, type RulesListArgs, type SessionAdoptArgs, type SessionConfigSet, type SessionCreateArgs, type SessionDiffFileQuery, type SessionFsFindQuery, type SessionFsListQuery, type SessionFsReadQuery, type SessionGitDiffQuery, type SessionGitStatusQuery, type SessionInfoQuery, type SessionItemDiffQuery, type SessionsPastQuery, type SessionReadQuery, type ArchivedFilter, type SessionCaps, type Tier, type Topic, type TopicSwitchFrame, type Watch, type WatchDraft, type WatchListFilter } from '@agents-io/protocol';
import type { AddWatchResult, RemoveWatchResult } from '@agents-io/session';
import type { Hub, Subscription } from '@agents-io/session';
import { classifyClientKeyFrame } from './client-key-gate.js';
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
  /** Feature `models`: the `models` frame's answer; without it the frame is `unsupported`. */
  modelsAnswer?(q: ModelsQuery): Outcome | Promise<Outcome>;
  /** Feature `session.config`: the `session.config` frame's answer; without it the frame (and `session.config.set`) is `unsupported`. */
  sessionConfigAnswer?(sessionKey: string): Outcome;
  /** Feature `sessions.past`: the `sessions.past` frame's answer, as the connection's origin; without it the frame is `unsupported`. */
  sessionsPast?(q: SessionsPastQuery, origin: Origin): Promise<Outcome>;
  /** Feature `session.archive`: the `session.archive` frame, as the connection's origin (once per principal and `opId` when it has one); without it the frame is `unsupported`. */
  sessionArchive?(args: { sessionKey: string; archived?: boolean; opId?: string; close?: boolean; force?: boolean }, origin: Origin): Promise<Outcome & { seq?: number; replayed?: true }>;
  /** Feature `session.rename` (SI-2): the `session.rename` frame, as the connection's origin (once per principal and `opId` when it has one); without it the frame is `unsupported`. */
  sessionRename?(args: { sessionKey: string; title: string | null; opId?: string }, origin: Origin): Promise<Outcome & { seq?: number; replayed?: true }>;
  /** Feature `session.info` (SI-3): the `session.info` frame, as the connection's origin; without it the frame is `unsupported`. */
  sessionInfoQuery?(q: SessionInfoQuery, origin: Origin): Promise<Outcome>;
  /** Feature `session.files` (SI-4): the `session.files` frame, as the connection's origin; without it the frame is `unsupported`. */
  sessionFilesQuery?(sessionKey: string, origin: Origin, opts?: { turnId?: string }): Outcome;
  /** Feature `session.item.diff` (SI-9): structured hunks of one completed `file_change` item. */
  sessionItemDiffQuery?(q: SessionItemDiffQuery, origin: Origin): Promise<Outcome>;
  /** Feature `session.item.diff` (SI-9): recorded changes to one file across the session or a turn. */
  sessionDiffFileQuery?(q: SessionDiffFileQuery, origin: Origin): Promise<Outcome>;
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
  /** Feature `io.rules`: list IO rules (owner/host only). */
  rulesList?(origin: Origin, opts?: RulesListArgs): Outcome;
  /** Feature `io.rules`: add a runtime IO rule (owner/host only). */
  rulesAdd?(origin: Origin, rule: IoRuleDraft): Outcome;
  /** Feature `io.rules`: remove/revoke an IO rule (owner/host only). */
  rulesRemove?(origin: Origin, ruleId: string): Outcome | Promise<Outcome>;
  /** Feature `io.rules`: read-only dry-run simulation against active IO rules (owner/host only). */
  rulesTest?(origin: Origin, sample: IoRuleTestSample): Outcome;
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
  sessionHistory?(args: { sessionKey: string; before?: number; limit?: number; tier?: Tier }): Outcome;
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

  /** The frame, when its `opId` is one the server honours (input and interrupt commands, topic.switch, watch.add). */
  private opFrame(f: ClientFrame): OpFrame | undefined {
    if (!this.host.clientOp || !('opId' in f) || f.opId === undefined) return undefined;
    if (f.type === 'watch.add' || f.type === 'topic.switch') return f as OpFrame;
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
        case 'session.files':
        case 'session.item.diff':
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
    if (f.type === 'sessions') return this.result(f.id, { ok: true, value: this.host.sessions(f.archived ?? 'exclude', f.includeChildren === true) });
    if (f.type === 'client.features') return this.result(f.id, { ok: true, value: { features: this.host.clientFeatures?.() ?? [] } });
    if (f.type === 'machines') {
      if (!this.host.machines) return this.result(f.id, { ok: false, code: 'unsupported', message: 'machines is not supported by this server' });
      try {
        const machines = this.host.machines();
        // CK-3: never expose owner's hand-opened observed terminal sessions or internal executor metadata to scoped client keys.
        const out =
          ck !== undefined
            ? machines
                .filter((m) => {
                  const allowed = ckCurrent?.bounds?.machines;
                  return allowed === undefined || allowed === '*' || allowed.includes(m.name);
                })
                .map(({ observed: _observed, observeTrusted: _ot, observeWarning: _ow, wsUrl: _ws, update: _u, machineId: _mid, version: _ver, versionRelation: _vr, startup: _st, ...rest }) => rest)
            : machines;
        return this.result(f.id, { ok: true, value: { machines: out } });
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    if (f.type === 'agents.list') {
      if (!this.host.agentsList) return this.result(f.id, { ok: false, code: 'unsupported', message: 'agents.list is not supported by this server' });
      try {
        return this.result(f.id, { ok: true, value: this.host.agentsList() });
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    if (f.type === 'session.create') {
      if (!this.host.createSession) return this.result(f.id, { ok: false, code: 'unsupported', message: 'session.create is not supported by this server' });
      const { v: _v, type: _t, id: _i, ...args } = f;
      const callerWaits = args.callerWaits === true && args.input !== undefined;
      let createdKey: string | undefined;
      try {
        const res = await this.host.createSession(
          args,
          this.origin(''),
          callerWaits
            ? {
                onSessionReady: (key) => {
                  createdKey = key;
                  this.registerCallerWait(key);
                },
              }
            : undefined,
        );
        if (callerWaits) {
          const val = res.ok ? (res.value as { sessionKey?: string; input?: { error?: unknown }; paneStart?: { state?: string } } | undefined) : undefined;
          const keepWaiting = res.ok && typeof val?.sessionKey === 'string' && !val.input?.error && val.paneStart?.state !== 'failed';
          if (keepWaiting) {
            this.registerCallerWait(val.sessionKey!);
          } else if (createdKey !== undefined) {
            this.releaseCallerWait(createdKey);
          }
        }
        return this.result(f.id, { ...res, opId: f.opId });
      } catch (e) {
        if (createdKey !== undefined) this.releaseCallerWait(createdKey);
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message, opId: f.opId });
      }
    }
    if (f.type === 'models') {
      if (!this.host.modelsAnswer) return this.result(f.id, { ok: false, code: 'unsupported', message: 'models is not supported by this server' });
      const { v: _v, type: _t, id: _i, ...q } = f;
      try {
        return this.result(f.id, await this.host.modelsAnswer(q));
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    if (f.type === 'session.config' || f.type === 'session.config.set') {
      if (!this.host.sessionConfigAnswer || !this.host.setSessionConfig) return this.result(f.id, { ok: false, code: 'unsupported', message: `${f.type} is not supported by this server` });
      try {
        if (f.type === 'session.config') return this.result(f.id, this.host.sessionConfigAnswer(f.sessionKey));
        const { v: _v, type: _t, id: _i, ...args } = f;
        return this.result(f.id, { ...(await this.host.setSessionConfig(args, this.origin(f.sessionKey))), opId: f.opId });
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message, ...(f.type === 'session.config.set' ? { opId: f.opId } : {}) });
      }
    }
    if (f.type === 'sessions.past') {
      if (!this.host.sessionsPast) return this.result(f.id, { ok: false, code: 'unsupported', message: 'sessions.past is not supported by this server' });
      const { v: _v, type: _t, id: _i, ...q } = f;
      try {
        return this.result(f.id, await this.host.sessionsPast(q, this.origin('')));
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    if (f.type === 'session.archive') {
      if (!this.host.sessionArchive) return this.result(f.id, { ok: false, code: 'unsupported', message: 'session.archive is not supported by this server' });
      const args = { sessionKey: f.sessionKey, ...(f.archived !== undefined ? { archived: f.archived } : {}), ...(f.opId !== undefined ? { opId: f.opId } : {}), ...(f.close !== undefined ? { close: f.close } : {}), ...(f.force !== undefined ? { force: f.force } : {}) };
      try {
        const r = await this.host.sessionArchive(args, this.origin(f.sessionKey));
        // `seq` and `replayed` only with an honoured `opId` (client.opId), as for every frame.
        const { seq: _seq, replayed: _replayed, ...plain } = r;
        return this.result(f.id, f.opId !== undefined ? { ...r, opId: f.opId } : plain);
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message, ...(f.opId !== undefined ? { opId: f.opId } : {}) });
      }
    }
    if (f.type === 'session.rename') {
      if (!this.host.sessionRename) return this.result(f.id, { ok: false, code: 'unsupported', message: 'session.rename is not supported by this server' });
      const args = { sessionKey: f.sessionKey, title: f.title, ...(f.opId !== undefined ? { opId: f.opId } : {}) };
      try {
        const r = await this.host.sessionRename(args, this.origin(f.sessionKey));
        const { seq: _seq, replayed: _replayed, ...plain } = r;
        return this.result(f.id, f.opId !== undefined ? { ...r, opId: f.opId } : plain);
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message, ...(f.opId !== undefined ? { opId: f.opId } : {}) });
      }
    }
    if (f.type === 'session.info') {
      if (!this.host.sessionInfoQuery) return this.result(f.id, { ok: false, code: 'unsupported', message: 'session.info is not supported by this server' });
      const q: SessionInfoQuery = typeof (f as { sessionKey?: unknown }).sessionKey === 'string'
        ? { sessionKey: (f as { sessionKey: string }).sessionKey }
        : { machine: (f as { machine: string }).machine, kind: (f as { kind: string }).kind, nativeId: (f as { nativeId: string }).nativeId };
      try {
        return this.result(f.id, await this.host.sessionInfoQuery(q, this.origin('sessionKey' in q ? q.sessionKey : '')));
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    if (f.type === 'session.files') {
      if (!this.host.sessionFilesQuery) return this.result(f.id, { ok: false, code: 'unsupported', message: 'session.files is not supported by this server' });
      try {
        return this.result(
          f.id,
          this.host.sessionFilesQuery(f.sessionKey, this.origin(f.sessionKey), f.turnId !== undefined ? { turnId: f.turnId } : undefined),
        );
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    if (f.type === 'session.item.diff') {
      if (!this.host.sessionItemDiffQuery) return this.result(f.id, { ok: false, code: 'unsupported', message: 'session.item.diff is not supported by this server' });
      try {
        const q: SessionItemDiffQuery = {
          sessionKey: f.sessionKey,
          itemId: f.itemId,
          ...(f.path !== undefined ? { path: f.path } : {}),
          ...(f.cursor !== undefined ? { cursor: f.cursor } : {}),
          ...(f.maxLines !== undefined ? { maxLines: f.maxLines } : {}),
          ...(f.maxBytes !== undefined ? { maxBytes: f.maxBytes } : {}),
        };
        return this.result(f.id, await this.host.sessionItemDiffQuery(q, this.origin(f.sessionKey)));
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    if (f.type === 'session.diff.file') {
      if (!this.host.sessionDiffFileQuery) return this.result(f.id, { ok: false, code: 'unsupported', message: 'session.diff.file is not supported by this server' });
      try {
        const q: SessionDiffFileQuery = {
          sessionKey: f.sessionKey,
          path: f.path,
          ...(f.turnId !== undefined ? { turnId: f.turnId } : {}),
          ...(f.cursor !== undefined ? { cursor: f.cursor } : {}),
          ...(f.maxLines !== undefined ? { maxLines: f.maxLines } : {}),
          ...(f.maxBytes !== undefined ? { maxBytes: f.maxBytes } : {}),
        };
        return this.result(f.id, await this.host.sessionDiffFileQuery(q, this.origin(f.sessionKey)));
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    if (f.type === 'requests.list') {
      if (!this.host.requestsList) return this.result(f.id, { ok: false, code: 'unsupported', message: 'requests.list is not supported by this server' });
      try {
        const reqOpts: { sessionKey?: string; includeParked?: boolean } = {};
        if (f.sessionKey !== undefined) reqOpts.sessionKey = f.sessionKey;
        if (f.includeParked === true) reqOpts.includeParked = true;
        return this.result(f.id, this.host.requestsList(this.origin(f.sessionKey ?? ''), Object.keys(reqOpts).length > 0 ? reqOpts : undefined));
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    if (f.type === 'session.git.status') {
      if (!this.host.sessionGitStatusQuery) return this.result(f.id, { ok: false, code: 'unsupported', message: 'session.git.status is not supported by this server' });
      try {
        const q: SessionGitStatusQuery = {
          sessionKey: f.sessionKey,
          ...(f.limit !== undefined ? { limit: f.limit } : {}),
          ...(f.cursor !== undefined ? { cursor: f.cursor } : {}),
        };
        return this.result(f.id, await this.host.sessionGitStatusQuery(q, this.origin(f.sessionKey)));
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    if (f.type === 'session.git.diff') {
      if (!this.host.sessionGitDiffQuery) return this.result(f.id, { ok: false, code: 'unsupported', message: 'session.git.diff is not supported by this server' });
      try {
        const q: SessionGitDiffQuery = {
          sessionKey: f.sessionKey,
          path: f.path,
          ...(f.scope !== undefined ? { scope: f.scope } : {}),
          ...(f.cursor !== undefined ? { cursor: f.cursor } : {}),
          ...(f.maxLines !== undefined ? { maxLines: f.maxLines } : {}),
          ...(f.maxBytes !== undefined ? { maxBytes: f.maxBytes } : {}),
        };
        return this.result(f.id, await this.host.sessionGitDiffQuery(q, this.origin(f.sessionKey)));
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    if (f.type === 'session.fs.list') {
      if (!this.host.sessionFsListQuery) return this.result(f.id, { ok: false, code: 'unsupported', message: 'session.fs.list is not supported by this server' });
      try {
        const q: SessionFsListQuery = {
          sessionKey: f.sessionKey,
          ...(f.path !== undefined ? { path: f.path } : {}),
          ...(f.includeIgnored !== undefined ? { includeIgnored: f.includeIgnored } : {}),
          ...(f.limit !== undefined ? { limit: f.limit } : {}),
          ...(f.cursor !== undefined ? { cursor: f.cursor } : {}),
        };
        return this.result(f.id, await this.host.sessionFsListQuery(q, this.origin(f.sessionKey)));
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    if (f.type === 'session.fs.read') {
      if (!this.host.sessionFsReadQuery) return this.result(f.id, { ok: false, code: 'unsupported', message: 'session.fs.read is not supported by this server' });
      try {
        const q: SessionFsReadQuery = {
          sessionKey: f.sessionKey,
          path: f.path,
          ...(f.startLine !== undefined ? { startLine: f.startLine } : {}),
          ...(f.maxLines !== undefined ? { maxLines: f.maxLines } : {}),
          ...(f.maxBytes !== undefined ? { maxBytes: f.maxBytes } : {}),
        };
        return this.result(f.id, await this.host.sessionFsReadQuery(q, this.origin(f.sessionKey)));
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    if (f.type === 'session.fs.find') {
      if (!this.host.sessionFsFindQuery) return this.result(f.id, { ok: false, code: 'unsupported', message: 'session.fs.find is not supported by this server' });
      try {
        const q: SessionFsFindQuery = {
          sessionKey: f.sessionKey,
          ...(f.query !== undefined ? { query: f.query } : {}),
          ...(f.glob !== undefined ? { glob: f.glob } : {}),
          ...(f.path !== undefined ? { path: f.path } : {}),
          ...(f.maxDepth !== undefined ? { maxDepth: f.maxDepth } : {}),
          ...(f.includeIgnored !== undefined ? { includeIgnored: f.includeIgnored } : {}),
          ...(f.limit !== undefined ? { limit: f.limit } : {}),
          ...(f.cursor !== undefined ? { cursor: f.cursor } : {}),
        };
        return this.result(f.id, await this.host.sessionFsFindQuery(q, this.origin(f.sessionKey)));
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    if (f.type === 'session.close') {
      if (!this.host.sessionClose) return this.result(f.id, { ok: false, code: 'unsupported', message: 'session.close is not supported by this server' });
      try {
        return this.result(f.id, await this.host.sessionClose({ sessionKey: f.sessionKey, ...(f.force !== undefined ? { force: f.force } : {}) }, this.origin(f.sessionKey)));
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    if (f.type === 'session.adopt') {
      if (!this.host.sessionAdopt) return this.result(f.id, { ok: false, code: 'unsupported', message: 'session.adopt is not supported by this server' });
      const args: SessionAdoptArgs = {
        ...(f.ref !== undefined ? { ref: f.ref } : {}),
        ...(f.machine !== undefined ? { machine: f.machine } : {}),
        ...(f.pane !== undefined ? { pane: f.pane } : {}),
        ...(f.nativeId !== undefined ? { nativeId: f.nativeId } : {}),
      };
      try {
        return this.result(f.id, await this.host.sessionAdopt(args, this.origin('')));
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    if (f.type === 'session.history') {
      if (!this.host.sessionHistory) return this.result(f.id, { ok: false, code: 'unsupported', message: 'session.history is not supported by this server' });
      try {
        return this.result(
          f.id,
          this.host.sessionHistory({
            sessionKey: f.sessionKey,
            ...(f.before !== undefined ? { before: f.before } : {}),
            ...(f.limit !== undefined ? { limit: f.limit } : {}),
            ...(f.tier !== undefined ? { tier: f.tier } : {}),
          }),
        );
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    if (f.type === 'session.read') {
      if (!this.host.sessionRead) return this.result(f.id, { ok: false, code: 'unsupported', message: 'session.read is not supported by this server' });
      const { v: _v, type: _t, id: _i, ...q } = f;
      try {
        return this.result(f.id, await this.host.sessionRead(q, this.origin('')));
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    if (
      f.type === 'session.tell' ||
      f.type === 'session.ask' ||
      f.type === 'listen.add' ||
      f.type === 'listen.list' ||
      f.type === 'listen.stop' ||
      f.type === 'listen.next' ||
      f.type === 'listen.consent' ||
      f.type === 'listen.timer.add' ||
      f.type === 'listen.timer.list' ||
      f.type === 'listen.timer.cancel' ||
      f.type === 'listen.timer.pause' ||
      f.type === 'listen.timer.resume'
    ) {
      const l = this.host.listenFrames;
      if (!l) return this.result(f.id, { ok: false, code: 'unsupported', message: `${f.type} is not supported by this server` });
      try {
        const { v: _v, type: _t, id: _i, ...body } = f;
        switch (f.type) {
          case 'session.tell':
            return this.result(f.id, await l.tell(this.origin(f.target), body as Parameters<KernelListen['tell']>[1]));
          case 'session.ask':
            return this.result(f.id, await l.ask(this.origin(f.target), body as Parameters<KernelListen['ask']>[1]));
          case 'listen.add':
            return this.result(f.id, await l.add(this.origin(f.target), body as Parameters<KernelListen['add']>[1]));
          case 'listen.list':
            return this.result(f.id, l.list(this.origin(f.target ?? ''), body as Parameters<KernelListen['list']>[1]));
          case 'listen.stop':
            return this.result(f.id, await l.stopListener(this.origin(''), body as Parameters<KernelListen['stopListener']>[1]));
          case 'listen.next':
            return this.result(f.id, await l.next(this.origin(f.target), body as Parameters<KernelListen['next']>[1], this.signal));
          case 'listen.consent':
            return this.result(f.id, await l.consent(this.origin(f.target), body as Parameters<KernelListen['consent']>[1]));
          case 'listen.timer.add':
            return this.result(f.id, await l.addTimer(this.origin(f.target ?? ''), body as Parameters<KernelListen['addTimer']>[1]));
          case 'listen.timer.list':
            return this.result(f.id, l.listTimers(this.origin(f.target ?? ''), body as Parameters<KernelListen['listTimers']>[1]));
          case 'listen.timer.cancel':
            return this.result(f.id, await l.cancelTimer(this.origin(''), body as Parameters<KernelListen['cancelTimer']>[1]));
          case 'listen.timer.pause':
            return this.result(
              f.id,
              l.pauseTimer
                ? await l.pauseTimer(this.origin(''), body as ListenTimerPauseRequest)
                : { ok: false, code: 'not_implemented', message: 'listen.timer.pause is not implemented' },
            );
          case 'listen.timer.resume':
            return this.result(
              f.id,
              l.resumeTimer
                ? await l.resumeTimer(this.origin(''), body as ListenTimerResumeRequest)
                : { ok: false, code: 'not_implemented', message: 'listen.timer.resume is not implemented' },
            );
        }
      } catch (e) {
        const err = e as { code?: unknown; message?: unknown; detail?: Record<string, unknown>; retryable?: boolean };
        if (typeof err?.code === 'string' && err.code) {
          return this.result(f.id, {
            ok: false,
            code: err.code,
            message: typeof err.message === 'string' && err.message ? err.message : err.code,
            ...(err.detail ? { detail: err.detail } : {}),
            ...(err.retryable !== undefined ? { retryable: err.retryable } : {}),
          });
        }
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    if (f.type === 'module.connect') return this.onModuleConnect(f);
    const op = this.opFrame(f);
    if (op) return this.onOp(op);
    try {
      // The local client is the owner: its origin goes to Policy.watch like any other creator's.
      if (f.type === 'watch.list') {
        const filter: WatchListFilter = {
          ...(f.sessionKey !== undefined ? { sessionKey: f.sessionKey } : {}),
          ...(f.sourceKind !== undefined ? { sourceKind: f.sourceKind } : {}),
          ...(f.includeExpired !== undefined ? { includeExpired: f.includeExpired } : {}),
        };
        return this.result(f.id, { ok: true, value: this.host.listWatches(filter) });
      }
      if (f.type === 'watch.add') {
        const r = await this.host.addWatch(this.origin(f.watch.target.sessionKey), f.watch);
        return this.result(f.id, r.ok ? { ok: true, value: r.watch } : { ok: false, code: r.code, message: r.message });
      }
      if (f.type === 'watch.remove') {
        const r = await this.host.removeWatch(this.origin(''), f.watchId);
        return this.result(f.id, r.ok ? { ok: true, value: { removed: r.removed } } : { ok: false, code: r.code, message: r.message });
      }
    } catch (e) {
      return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
    }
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
    // Durable dispatch records (feature `dispatches`, EX-9): as the connection's origin.
    if (f.type === 'dispatched.list') {
      if (!this.host.dispatchedList) return this.result(f.id, { ok: false, code: 'unsupported', message: 'dispatched.list is not supported by this server' });
      const { v: _v, type: _t, id: _i, ...q } = f;
      try {
        return this.result(f.id, this.host.dispatchedList(q, this.origin(q.of ?? q.by ?? '')));
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    // Durable feed channel delivery receipts (feature `feed.deliveries`, FD-2): owner or host only.
    if (f.type === 'deliveries.list') {
      if (!this.host.deliveriesList) return this.result(f.id, { ok: false, code: 'unsupported', message: 'deliveries.list is not supported by this server' });
      const { v: _v, type: _t, id: _i, ...q } = f;
      try {
        return this.result(f.id, this.host.deliveriesList(q, this.origin(q.sessionKey ?? '')));
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    // Unified IO item record (feature `io.items`): owner or host only.
    if (f.type === 'items.list') {
      if (!this.host.itemsList) return this.result(f.id, { ok: false, code: 'unsupported', message: 'items.list is not supported by this server' });
      const { v: _v, type: _t, id: _i, ...q } = f;
      try {
        return this.result(f.id, this.host.itemsList(q, this.origin(q.sessionKey ?? '')));
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    // Waits (feature `waits`): as the connection's principal (the local person; a host as itself).
    if (f.type === 'wait.add' || f.type === 'wait.remove' || f.type === 'wait.resume' || f.type === 'wait.list' || f.type === 'notices.read' || f.type === 'notices.ack') {
      const w = this.host.waitFrames;
      if (!w) return this.result(f.id, { ok: false, code: 'unsupported', message: `${f.type} is not supported by this server` });
      try {
        switch (f.type) {
          case 'wait.add': {
            const { v: _v, type: _t, id: _i, ...body } = f;
            return this.result(f.id, await w.add(this.origin(f.child.sessionKey), body));
          }
          case 'wait.remove':
            return this.result(f.id, w.remove(this.origin(''), f.waitId));
          case 'wait.resume':
            return this.result(f.id, w.resume(this.origin(''), f.waitId));
          case 'wait.list':
            return this.result(f.id, w.list(this.origin(f.child ?? ''), { ...(f.child !== undefined ? { child: f.child } : {}), ...(f.waiter !== undefined ? { waiter: f.waiter } : {}) }));
          case 'notices.read': {
            const { v: _v, type: _t, id: _i, ...q } = f;
            return this.result(f.id, await w.read(this.origin(''), q, this.signal));
          }
          case 'notices.ack':
            return this.result(f.id, w.ack(this.origin(''), { ...(f.upTo !== undefined ? { upTo: f.upTo } : {}), ...(f.wait !== undefined ? { wait: f.wait } : {}) }));
        }
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    // Topics (decision 6): a switch is checked by Policy.control against this connection's origin.
    if (f.type === 'topic.list' || f.type === 'topic.switch') {
      const t = this.host.topicFrames;
      if (!t) return this.result(f.id, { ok: false, code: 'unsupported', message: `${f.type} is not supported by this server` });
      try {
        if (f.type === 'topic.list') return this.result(f.id, { ok: true, value: t.topicList(f) });
        return this.result(f.id, await t.topicSwitch(f, this.origin(f.conversation)));
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    if (f.type === 'appointments.list') {
      if (!this.host.appointmentsList) return this.result(f.id, { ok: false, code: 'unsupported', message: 'appointments.list is not supported by this server' });
      try {
        return this.result(f.id, this.host.appointmentsList(this.origin(''), f.includeAll === true ? { includeAll: true } : undefined));
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    if (f.type === 'appointments.add') {
      if (!this.host.appointmentsAdd) return this.result(f.id, { ok: false, code: 'unsupported', message: 'appointments.add is not supported by this server' });
      try {
        return this.result(f.id, this.host.appointmentsAdd(this.origin(''), f.appointment));
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    if (f.type === 'appointments.remove') {
      if (!this.host.appointmentsRemove) return this.result(f.id, { ok: false, code: 'unsupported', message: 'appointments.remove is not supported by this server' });
      try {
        return this.result(f.id, await this.host.appointmentsRemove(this.origin(''), f.appointmentId));
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    if (f.type === 'requests.appointed.list') {
      if (!this.host.requestsAppointedList) return this.result(f.id, { ok: false, code: 'unsupported', message: 'requests.appointed.list is not supported by this server' });
      try {
        const q: AppointedDecisionsListQuery = {
          ...(f.sessionKey !== undefined ? { sessionKey: f.sessionKey } : {}),
          ...(f.appointmentId !== undefined ? { appointmentId: f.appointmentId } : {}),
          ...(f.delegateSessionKey !== undefined ? { delegateSessionKey: f.delegateSessionKey } : {}),
          ...(f.since !== undefined ? { since: f.since } : {}),
          ...(f.limit !== undefined ? { limit: f.limit } : {}),
        };
        return this.result(f.id, this.host.requestsAppointedList(this.origin(f.sessionKey ?? ''), q));
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    if (f.type === 'requests.overturn') {
      if (!this.host.requestsOverturn) return this.result(f.id, { ok: false, code: 'unsupported', message: 'requests.overturn is not supported by this server' });
      try {
        const args: RequestOverturnArgs = {
          sessionKey: f.sessionKey,
          requestId: f.requestId,
          ...(f.turnKey !== undefined ? { turnKey: f.turnKey } : {}),
          ...(f.decision !== undefined ? { decision: f.decision } : {}),
          ...(f.note !== undefined ? { note: f.note } : {}),
          ...(f.interrupt !== undefined ? { interrupt: f.interrupt } : {}),
          ...(f.revokeAppointment !== undefined ? { revokeAppointment: f.revokeAppointment } : {}),
          ...(f.revokeRule !== undefined ? { revokeRule: f.revokeRule } : {}),
        };
        return this.result(f.id, await this.host.requestsOverturn(this.origin(f.sessionKey), args));
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    if (f.type === 'request.appointed.reply') {
      return this.result(f.id, {
        ok: false,
        code: 'forbidden',
        message: 'request.appointed.reply requires a session-token connection for the appointed delegate session',
      });
    }
    if (f.type === 'rules.list') {
      if (!this.host.rulesList) return this.result(f.id, { ok: false, code: 'unsupported', message: 'rules.list is not supported by this server' });
      try {
        return this.result(f.id, this.host.rulesList(this.origin(''), f.includeAll === true ? { includeAll: true } : undefined));
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    if (f.type === 'rules.add') {
      if (!this.host.rulesAdd) return this.result(f.id, { ok: false, code: 'unsupported', message: 'rules.add is not supported by this server' });
      try {
        return this.result(f.id, this.host.rulesAdd(this.origin(''), f.rule));
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    if (f.type === 'rules.remove') {
      if (!this.host.rulesRemove) return this.result(f.id, { ok: false, code: 'unsupported', message: 'rules.remove is not supported by this server' });
      try {
        return this.result(f.id, await this.host.rulesRemove(this.origin(''), f.ruleId));
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
    if (f.type === 'rules.test') {
      if (!this.host.rulesTest) return this.result(f.id, { ok: false, code: 'unsupported', message: 'rules.test is not supported by this server' });
      try {
        return this.result(f.id, this.host.rulesTest(this.origin(''), f.sample));
      } catch (e) {
        return this.result(f.id, { ok: false, code: 'internal', message: (e as Error).message });
      }
    }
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
