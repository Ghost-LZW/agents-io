import type {
  AppointedDecisionsListQuery,
  ClientFrame,
  ListenHoldRequest,
  ListenTimerPauseRequest,
  ListenTimerResumeRequest,
  Origin,
  RequestOverturnArgs,
  SessionAdoptArgs,
  SessionDiffFileQuery,
  SessionFsFindQuery,
  SessionFsListQuery,
  SessionFsReadQuery,
  SessionGitDiffQuery,
  SessionGitStatusQuery,
  SessionInfoQuery,
  SessionItemDiffQuery,
  SessionItemFullQuery,
  SessionItemChildrenQuery,
  WatchListFilter,
} from '@agents-io/protocol';
import { METHODS } from '@agents-io/protocol';
import type { OpFrame } from './client-ops.js';
import type { Outcome } from './gateway.js';
import type { KernelListen } from './listen.js';
import type { LocalHost } from './local-server.js';

/** A method's answer: an `Outcome`, with `opId`, `seq` and `replayed` when the frame's `opId` was honoured (client.opId). */
export type MethodAnswer = Outcome & { opId?: string; seq?: number; replayed?: true };

/**
 * Answer one method of the catalog (`METHODS`): the same code for every caller, the north wire's
 * connections (`FrameConn`, after its scoped-key gate) and a module's `KernelContext.call`. `origin`
 * gives the caller's origin for a session (`''`: none named); every handler decides by it what the
 * caller may do or read. `f` is a checked frame (`parseClientFrame`). A connection frame (`command`,
 * `session.hello`, …) is not answered here (`invalid_frame`).
 */
export async function answerMethod(
  host: LocalHost,
  f: ClientFrame,
  origin: (sessionKey: string) => Origin,
  signal: AbortSignal,
  opts: { onSessionReady?: (sessionKey: string) => void; localHistory?: true } = {},
): Promise<MethodAnswer> {
  // A retry of a frame whose `opId` is honoured gets the first answer (client.opId, PR-3).
  if (host.clientOp && (f.type === 'watch.add' || f.type === 'topic.switch') && f.opId !== undefined) {
    const key = f.type === 'watch.add' ? f.watch.target.sessionKey : f.conversation;
    try {
      return { ...(await host.clientOp(f as OpFrame, origin(key))), opId: f.opId };
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message, opId: f.opId };
    }
  }
  if (f.type === 'sessions') return { ok: true, value: host.sessions(f.archived ?? 'exclude', f.includeChildren === true) };
  if (f.type === 'client.features') return { ok: true, value: { features: host.clientFeatures?.() ?? [], methods: METHODS } };
  if (f.type === 'machines') {
    if (!host.machines) return { ok: false, code: 'unsupported', message: 'machines is not supported by this server' };
    try {
      return { ok: true, value: { machines: host.machines() } };
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'status') {
    if (!host.hostStatus) return { ok: false, code: 'unsupported', message: 'status is not supported by this server' };
    try {
      return host.hostStatus(origin(''));
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'agents.list') {
    if (!host.agentsList) return { ok: false, code: 'unsupported', message: 'agents.list is not supported by this server' };
    try {
      return { ok: true, value: host.agentsList() };
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'session.create') {
    if (!host.createSession) return { ok: false, code: 'unsupported', message: 'session.create is not supported by this server' };
    const { v: _v, type: _t, id: _i, ...args } = f;
    try {
      return { ...(await host.createSession(args, origin(''), opts.onSessionReady ? { onSessionReady: opts.onSessionReady } : undefined)), opId: f.opId };
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message, opId: f.opId };
    }
  }
  if (f.type === 'models') {
    if (!host.modelsAnswer) return { ok: false, code: 'unsupported', message: 'models is not supported by this server' };
    const { v: _v, type: _t, id: _i, ...q } = f;
    try {
      return await host.modelsAnswer(q, origin(''));
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'session.config' || f.type === 'session.config.set') {
    if (!host.sessionConfigAnswer || !host.setSessionConfig) return { ok: false, code: 'unsupported', message: `${f.type} is not supported by this server` };
    try {
      if (f.type === 'session.config') return host.sessionConfigAnswer(f.sessionKey);
      const { v: _v, type: _t, id: _i, ...args } = f;
      return { ...(await host.setSessionConfig(args, origin(f.sessionKey))), opId: f.opId };
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message, ...(f.type === 'session.config.set' ? { opId: f.opId } : {}) };
    }
  }
  if (f.type === 'sessions.past') {
    if (!host.sessionsPast) return { ok: false, code: 'unsupported', message: 'sessions.past is not supported by this server' };
    const { v: _v, type: _t, id: _i, ...q } = f;
    try {
      return await host.sessionsPast(q, origin(''));
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'session.archive') {
    if (!host.sessionArchive) return { ok: false, code: 'unsupported', message: 'session.archive is not supported by this server' };
    const args = { sessionKey: f.sessionKey, ...(f.archived !== undefined ? { archived: f.archived } : {}), ...(f.opId !== undefined ? { opId: f.opId } : {}), ...(f.close !== undefined ? { close: f.close } : {}), ...(f.force !== undefined ? { force: f.force } : {}) };
    try {
      const r = await host.sessionArchive(args, origin(f.sessionKey));
      // `seq` and `replayed` only with an honoured `opId` (client.opId), as for every frame.
      const { seq: _seq, replayed: _replayed, ...plain } = r;
      return f.opId !== undefined ? { ...r, opId: f.opId } : plain;
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message, ...(f.opId !== undefined ? { opId: f.opId } : {}) };
    }
  }
  if (f.type === 'session.role.handover') {
    if (!host.sessionRoleHandover) return { ok: false, code: 'unsupported', message: 'session.role.handover is not supported by this server' };
    const { v: _v, type: _t, id: _i, ...args } = f;
    try {
      const r = await host.sessionRoleHandover(args, origin(f.to));
      const { replayed: _replayed, ...plain } = r;
      return f.opId !== undefined ? { ...r, opId: f.opId } : plain;
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message, ...(f.opId !== undefined ? { opId: f.opId } : {}) };
    }
  }
  if (f.type === 'session.retire') {
    if (!host.sessionRetire) return { ok: false, code: 'unsupported', message: 'session.retire is not supported by this server' };
    const { v: _v, type: _t, id: _i, ...args } = f;
    try {
      return await host.sessionRetire(args, origin(f.sessionKey ?? ''));
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'session.rename') {
    if (!host.sessionRename) return { ok: false, code: 'unsupported', message: 'session.rename is not supported by this server' };
    const args = { sessionKey: f.sessionKey, title: f.title, ...(f.opId !== undefined ? { opId: f.opId } : {}) };
    try {
      const r = await host.sessionRename(args, origin(f.sessionKey));
      const { seq: _seq, replayed: _replayed, ...plain } = r;
      return f.opId !== undefined ? { ...r, opId: f.opId } : plain;
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message, ...(f.opId !== undefined ? { opId: f.opId } : {}) };
    }
  }
  if (f.type === 'session.role.set') {
    if (!host.sessionSetRole) return { ok: false, code: 'unsupported', message: 'session.role.set is not supported by this server' };
    const args = { sessionKey: f.sessionKey, role: f.role, ...(f.scope !== undefined ? { scope: f.scope } : {}), ...(f.handoff !== undefined ? { handoff: f.handoff } : {}), ...(f.opId !== undefined ? { opId: f.opId } : {}) };
    try {
      const r = await host.sessionSetRole(args, origin(f.sessionKey));
      const { seq: _seq, replayed: _replayed, ...plain } = r;
      return f.opId !== undefined ? { ...r, opId: f.opId } : plain;
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message, ...(f.opId !== undefined ? { opId: f.opId } : {}) };
    }
  }
  if (f.type === 'session.info') {
    if (!host.sessionInfoQuery) return { ok: false, code: 'unsupported', message: 'session.info is not supported by this server' };
    const q: SessionInfoQuery = typeof (f as { sessionKey?: unknown }).sessionKey === 'string'
      ? { sessionKey: (f as { sessionKey: string }).sessionKey }
      : { machine: (f as { machine: string }).machine, kind: (f as { kind: string }).kind, nativeId: (f as { nativeId: string }).nativeId };
    try {
      return await host.sessionInfoQuery(q, origin('sessionKey' in q ? q.sessionKey : ''));
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'session.files') {
    if (!host.sessionFilesQuery) return { ok: false, code: 'unsupported', message: 'session.files is not supported by this server' };
    try {
      return host.sessionFilesQuery(f.sessionKey, origin(f.sessionKey), f.turnId !== undefined ? { turnId: f.turnId } : undefined);
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'session.item.diff') {
    if (!host.sessionItemDiffQuery) return { ok: false, code: 'unsupported', message: 'session.item.diff is not supported by this server' };
    try {
      const q: SessionItemDiffQuery = {
        sessionKey: f.sessionKey,
        itemId: f.itemId,
        ...(f.path !== undefined ? { path: f.path } : {}),
        ...(f.cursor !== undefined ? { cursor: f.cursor } : {}),
        ...(f.maxLines !== undefined ? { maxLines: f.maxLines } : {}),
        ...(f.maxBytes !== undefined ? { maxBytes: f.maxBytes } : {}),
      };
      return await host.sessionItemDiffQuery(q, origin(f.sessionKey));
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'session.item.full') {
    if (!host.sessionItemFullQuery) return { ok: false, code: 'unsupported', message: 'session.item.full is not supported by this server' };
    try {
      const q: SessionItemFullQuery = {
        sessionKey: f.sessionKey,
        itemId: f.itemId,
        ...(f.part !== undefined ? { part: f.part } : {}),
        ...(f.offset !== undefined ? { offset: f.offset } : {}),
        ...(f.maxChars !== undefined ? { maxChars: f.maxChars } : {}),
      };
      return await host.sessionItemFullQuery(q, origin(f.sessionKey));
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'session.item.children') {
    if (!host.sessionItemChildrenQuery) return { ok: false, code: 'unsupported', message: 'session.item.children is not supported by this server' };
    try {
      const q: SessionItemChildrenQuery = {
        ...(f.includeMessages ? { includeMessages: true } : {}),
        sessionKey: f.sessionKey,
        itemId: f.itemId,
        ...(f.offset !== undefined ? { offset: f.offset } : {}),
        ...(f.limit !== undefined ? { limit: f.limit } : {}),
      };
      return await host.sessionItemChildrenQuery(q, origin(f.sessionKey));
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'session.diff.file') {
    if (!host.sessionDiffFileQuery) return { ok: false, code: 'unsupported', message: 'session.diff.file is not supported by this server' };
    try {
      const q: SessionDiffFileQuery = {
        sessionKey: f.sessionKey,
        path: f.path,
        ...(f.turnId !== undefined ? { turnId: f.turnId } : {}),
        ...(f.cursor !== undefined ? { cursor: f.cursor } : {}),
        ...(f.maxLines !== undefined ? { maxLines: f.maxLines } : {}),
        ...(f.maxBytes !== undefined ? { maxBytes: f.maxBytes } : {}),
      };
      return await host.sessionDiffFileQuery(q, origin(f.sessionKey));
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'requests.list') {
    if (!host.requestsList) return { ok: false, code: 'unsupported', message: 'requests.list is not supported by this server' };
    try {
      const reqOpts: { sessionKey?: string; includeParked?: boolean } = {};
      if (f.sessionKey !== undefined) reqOpts.sessionKey = f.sessionKey;
      if (f.includeParked === true) reqOpts.includeParked = true;
      return host.requestsList(origin(f.sessionKey ?? ''), Object.keys(reqOpts).length > 0 ? reqOpts : undefined);
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'session.git.status') {
    if (!host.sessionGitStatusQuery) return { ok: false, code: 'unsupported', message: 'session.git.status is not supported by this server' };
    try {
      const q: SessionGitStatusQuery = {
        sessionKey: f.sessionKey,
        ...(f.limit !== undefined ? { limit: f.limit } : {}),
        ...(f.cursor !== undefined ? { cursor: f.cursor } : {}),
      };
      return await host.sessionGitStatusQuery(q, origin(f.sessionKey));
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'session.git.diff') {
    if (!host.sessionGitDiffQuery) return { ok: false, code: 'unsupported', message: 'session.git.diff is not supported by this server' };
    try {
      const q: SessionGitDiffQuery = {
        sessionKey: f.sessionKey,
        path: f.path,
        ...(f.scope !== undefined ? { scope: f.scope } : {}),
        ...(f.cursor !== undefined ? { cursor: f.cursor } : {}),
        ...(f.maxLines !== undefined ? { maxLines: f.maxLines } : {}),
        ...(f.maxBytes !== undefined ? { maxBytes: f.maxBytes } : {}),
      };
      return await host.sessionGitDiffQuery(q, origin(f.sessionKey));
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'session.fs.list') {
    if (!host.sessionFsListQuery) return { ok: false, code: 'unsupported', message: 'session.fs.list is not supported by this server' };
    try {
      const q: SessionFsListQuery = {
        sessionKey: f.sessionKey,
        ...(f.path !== undefined ? { path: f.path } : {}),
        ...(f.includeIgnored !== undefined ? { includeIgnored: f.includeIgnored } : {}),
        ...(f.limit !== undefined ? { limit: f.limit } : {}),
        ...(f.cursor !== undefined ? { cursor: f.cursor } : {}),
      };
      return await host.sessionFsListQuery(q, origin(f.sessionKey));
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'session.fs.read') {
    if (!host.sessionFsReadQuery) return { ok: false, code: 'unsupported', message: 'session.fs.read is not supported by this server' };
    try {
      const q: SessionFsReadQuery = {
        sessionKey: f.sessionKey,
        ...(f.outside ? { outside: true } : {}),
        ...(f.assetOf !== undefined ? { assetOf: f.assetOf } : {}),
        path: f.path,
        ...(f.startLine !== undefined ? { startLine: f.startLine } : {}),
        ...(f.maxLines !== undefined ? { maxLines: f.maxLines } : {}),
        ...(f.maxBytes !== undefined ? { maxBytes: f.maxBytes } : {}),
        ...(f.as !== undefined ? { as: f.as } : {}),
        ...(f.offset !== undefined ? { offset: f.offset } : {}),
      };
      return await host.sessionFsReadQuery(q, origin(f.sessionKey));
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'session.fs.find') {
    if (!host.sessionFsFindQuery) return { ok: false, code: 'unsupported', message: 'session.fs.find is not supported by this server' };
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
      return await host.sessionFsFindQuery(q, origin(f.sessionKey));
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'session.close') {
    if (!host.sessionClose) return { ok: false, code: 'unsupported', message: 'session.close is not supported by this server' };
    try {
      return await host.sessionClose({ sessionKey: f.sessionKey, ...(f.force !== undefined ? { force: f.force } : {}) }, origin(f.sessionKey));
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'session.adopt') {
    if (!host.sessionAdopt) return { ok: false, code: 'unsupported', message: 'session.adopt is not supported by this server' };
    const args: SessionAdoptArgs = {
      ...(f.ref !== undefined ? { ref: f.ref } : {}),
      ...(f.machine !== undefined ? { machine: f.machine } : {}),
      ...(f.pane !== undefined ? { pane: f.pane } : {}),
      ...(f.nativeId !== undefined ? { nativeId: f.nativeId } : {}),
    };
    try {
      return await host.sessionAdopt(args, origin(''));
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'session.history') {
    if (!host.sessionHistory) return { ok: false, code: 'unsupported', message: 'session.history is not supported by this server' };
    try {
      return host.sessionHistory({
        sessionKey: f.sessionKey,
        ...(f.before !== undefined ? { before: f.before } : {}),
        ...(f.limit !== undefined ? { limit: f.limit } : {}),
        ...(f.tier !== undefined ? { tier: f.tier } : {}),
        ...(opts.localHistory && f.verifyReadiness === true ? { verifyReadiness: true } : {}),
      });
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'session.read') {
    if (!host.sessionRead) return { ok: false, code: 'unsupported', message: 'session.read is not supported by this server' };
    const { v: _v, type: _t, id: _i, ...q } = f;
    try {
      return await host.sessionRead(q, origin(''));
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (
    f.type === 'session.tell' ||
    f.type === 'session.ask' ||
    f.type === 'listen.add' ||
    f.type === 'listen.list' ||
    f.type === 'listen.stop' ||
    f.type === 'listen.hold' ||
    f.type === 'listen.summary' ||
    f.type === 'listen.next' ||
    f.type === 'listen.consent' ||
    f.type === 'listen.timer.add' ||
    f.type === 'listen.timer.list' ||
    f.type === 'listen.timer.cancel' ||
    f.type === 'listen.timer.pause' ||
    f.type === 'listen.timer.resume'
  ) {
    const l = host.listenFrames;
    if (!l) return { ok: false, code: 'unsupported', message: `${f.type} is not supported by this server` };
    try {
      const { v: _v, type: _t, id: _i, ...body } = f;
      switch (f.type) {
        case 'session.tell':
          return await l.tell(origin(f.target), body as Parameters<KernelListen['tell']>[1]);
        case 'session.ask':
          return await l.ask(origin(f.target), body as Parameters<KernelListen['ask']>[1]);
        case 'listen.add':
          return await l.add(origin(f.target), body as Parameters<KernelListen['add']>[1]);
        case 'listen.list':
          return l.list(origin(f.target ?? ''), body as Parameters<KernelListen['list']>[1]);
        case 'listen.stop':
          return await l.stopListener(origin(''), body as Parameters<KernelListen['stopListener']>[1]);
        case 'listen.hold':
          return l.hold ? await l.hold(origin(f.target), body as ListenHoldRequest) : { ok: false, code: 'unsupported', message: 'listen.hold is not supported by this server' };
        case 'listen.summary':
          return l.summary ? await l.summary(origin(f.target), body as Parameters<KernelListen['summary']>[1]) : { ok: false, code: 'unsupported', message: 'listen.summary is not supported by this server' };
        case 'listen.next':
          return await l.next(origin(f.target), body as Parameters<KernelListen['next']>[1], signal);
        case 'listen.consent':
          return await l.consent(origin(f.target), body as Parameters<KernelListen['consent']>[1]);
        case 'listen.timer.add':
          return await l.addTimer(origin(f.target ?? ''), body as Parameters<KernelListen['addTimer']>[1]);
        case 'listen.timer.list':
          return l.listTimers(origin(f.target ?? ''), body as Parameters<KernelListen['listTimers']>[1]);
        case 'listen.timer.cancel':
          return await l.cancelTimer(origin(''), body as Parameters<KernelListen['cancelTimer']>[1]);
        case 'listen.timer.pause':
          return (l.pauseTimer
              ? await l.pauseTimer(origin(''), body as ListenTimerPauseRequest)
              : { ok: false, code: 'not_implemented', message: 'listen.timer.pause is not implemented' });
        case 'listen.timer.resume':
          return (l.resumeTimer
              ? await l.resumeTimer(origin(''), body as ListenTimerResumeRequest)
              : { ok: false, code: 'not_implemented', message: 'listen.timer.resume is not implemented' });
      }
    } catch (e) {
      const err = e as { code?: unknown; message?: unknown; detail?: Record<string, unknown>; retryable?: boolean };
      if (typeof err?.code === 'string' && err.code) {
        return ({
          ok: false,
          code: err.code,
          message: typeof err.message === 'string' && err.message ? err.message : err.code,
          ...(err.detail ? { detail: err.detail } : {}),
          ...(err.retryable !== undefined ? { retryable: err.retryable } : {}),
        });
      }
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  try {
    // The local client is the owner: its origin goes to Policy.watch like any other creator's.
    if (f.type === 'watch.list') {
      const filter: WatchListFilter = {
        ...(f.sessionKey !== undefined ? { sessionKey: f.sessionKey } : {}),
        ...(f.sourceKind !== undefined ? { sourceKind: f.sourceKind } : {}),
        ...(f.includeExpired !== undefined ? { includeExpired: f.includeExpired } : {}),
      };
      return { ok: true, value: host.listWatches(filter) };
    }
    if (f.type === 'watch.add') {
      const r = await host.addWatch(origin(f.watch.target.sessionKey), f.watch);
      return r.ok ? { ok: true, value: r.watch } : { ok: false, code: r.code, message: r.message };
    }
    if (f.type === 'watch.remove') {
      const r = await host.removeWatch(origin(''), f.watchId);
      return r.ok ? { ok: true, value: { removed: r.removed } } : { ok: false, code: r.code, message: r.message };
    }
  } catch (e) {
    return { ok: false, code: 'internal', message: (e as Error).message };
  }
  // Durable dispatch records (feature `dispatches`, EX-9): as the connection's origin.
  if (f.type === 'dispatched.list') {
    if (!host.dispatchedList) return { ok: false, code: 'unsupported', message: 'dispatched.list is not supported by this server' };
    const { v: _v, type: _t, id: _i, ...q } = f;
    try {
      return host.dispatchedList(q, origin(q.of ?? q.by ?? ''));
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  // Durable feed channel delivery receipts (feature `feed.deliveries`, FD-2): owner or host only.
  if (f.type === 'deliveries.list') {
    if (!host.deliveriesList) return { ok: false, code: 'unsupported', message: 'deliveries.list is not supported by this server' };
    const { v: _v, type: _t, id: _i, ...q } = f;
    try {
      return host.deliveriesList(q, origin(q.sessionKey ?? ''));
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  // Unified IO item record (feature `io.items`): owner or host only.
  if (f.type === 'items.list') {
    if (!host.itemsList) return { ok: false, code: 'unsupported', message: 'items.list is not supported by this server' };
    const { v: _v, type: _t, id: _i, ...q } = f;
    try {
      return host.itemsList(q, origin(q.sessionKey ?? ''));
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  // Waits (feature `waits`): as the connection's principal (the local person; a host as itself).
  if (f.type === 'wait.add' || f.type === 'wait.remove' || f.type === 'wait.resume' || f.type === 'wait.list' || f.type === 'notices.read' || f.type === 'notices.ack') {
    const w = host.waitFrames;
    if (!w) return { ok: false, code: 'unsupported', message: `${f.type} is not supported by this server` };
    try {
      switch (f.type) {
        case 'wait.add': {
          const { v: _v, type: _t, id: _i, ...body } = f;
          return await w.add(origin(f.child.sessionKey), body);
        }
        case 'wait.remove':
          return w.remove(origin(''), f.waitId);
        case 'wait.resume':
          return w.resume(origin(''), f.waitId);
        case 'wait.list':
          return w.list(origin(f.child ?? ''), { ...(f.child !== undefined ? { child: f.child } : {}), ...(f.waiter !== undefined ? { waiter: f.waiter } : {}) });
        case 'notices.read': {
          const { v: _v, type: _t, id: _i, ...q } = f;
          return await w.read(origin(''), q, signal);
        }
        case 'notices.ack':
          return w.ack(origin(''), { ...(f.upTo !== undefined ? { upTo: f.upTo } : {}), ...(f.wait !== undefined ? { wait: f.wait } : {}) });
      }
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  // Topics (decision 6): a switch is checked by Policy.control against this connection's origin.
  if (f.type === 'topic.list' || f.type === 'topic.switch') {
    const t = host.topicFrames;
    if (!t) return { ok: false, code: 'unsupported', message: `${f.type} is not supported by this server` };
    try {
      if (f.type === 'topic.list') return { ok: true, value: t.topicList(f) };
      return await t.topicSwitch(f, origin(f.conversation));
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'appointments.list') {
    if (!host.appointmentsList) return { ok: false, code: 'unsupported', message: 'appointments.list is not supported by this server' };
    try {
      return host.appointmentsList(origin(''), f.includeAll === true ? { includeAll: true } : undefined);
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'appointments.add') {
    if (!host.appointmentsAdd) return { ok: false, code: 'unsupported', message: 'appointments.add is not supported by this server' };
    try {
      return host.appointmentsAdd(origin(''), f.appointment);
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'appointments.remove') {
    if (!host.appointmentsRemove) return { ok: false, code: 'unsupported', message: 'appointments.remove is not supported by this server' };
    try {
      return await host.appointmentsRemove(origin(''), f.appointmentId);
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'requests.appointed.list') {
    if (!host.requestsAppointedList) return { ok: false, code: 'unsupported', message: 'requests.appointed.list is not supported by this server' };
    try {
      const q: AppointedDecisionsListQuery = {
        ...(f.sessionKey !== undefined ? { sessionKey: f.sessionKey } : {}),
        ...(f.appointmentId !== undefined ? { appointmentId: f.appointmentId } : {}),
        ...(f.delegateSessionKey !== undefined ? { delegateSessionKey: f.delegateSessionKey } : {}),
        ...(f.since !== undefined ? { since: f.since } : {}),
        ...(f.limit !== undefined ? { limit: f.limit } : {}),
      };
      return host.requestsAppointedList(origin(f.sessionKey ?? ''), q);
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'requests.overturn') {
    if (!host.requestsOverturn) return { ok: false, code: 'unsupported', message: 'requests.overturn is not supported by this server' };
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
      return await host.requestsOverturn(origin(f.sessionKey), args);
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'harness.manage' || f.type === 'providers' || f.type === 'providers.add' || f.type === 'providers.remove' || f.type === 'providers.candidates' || f.type === 'settings.usage') {
    // Feature `providers` / `settings.usage` (decision 84): asked of the machine itself.
    const no = { ok: false as const, code: 'unsupported', message: `${f.type} is not supported by this server` };
    try {
      if (f.type === 'harness.manage') return host.harnessManage ? await host.harnessManage(origin(''), f) : no;
      if (f.type === 'providers') return host.providersList ? await host.providersList(origin(''), { ...(f.machine !== undefined ? { machine: f.machine } : {}), ...(f.refresh !== undefined ? { refresh: f.refresh } : {}), ...(f.provider !== undefined ? { provider: f.provider } : {}) }) : no;
      if (f.type === 'providers.add') return host.providersAdd ? await host.providersAdd(origin(''), { ...(f.machine !== undefined ? { machine: f.machine } : {}), path: f.path, ...(f.kind !== undefined ? { kind: f.kind } : {}) }) : no;
      if (f.type === 'providers.remove') return host.providersRemove ? await host.providersRemove(origin(''), { ...(f.machine !== undefined ? { machine: f.machine } : {}), provider: f.provider }) : no;
      if (f.type === 'providers.candidates') return host.providersCandidates ? await host.providersCandidates(origin(''), { ...(f.machine !== undefined ? { machine: f.machine } : {}), ...(f.kind !== undefined ? { kind: f.kind } : {}) }) : no;
      return host.settingsUsage ? await host.settingsUsage(origin(''), f.kind) : no;
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'harness.settings' || f.type === 'settings.defaults' || f.type === 'settings.defaults.set') {
    try {
      if (f.type === 'harness.settings') return host.harnessSettings ? host.harnessSettings(origin(''), f.kind) : { ok: false, code: 'unsupported', message: 'harness.settings is not supported by this server' };
      if (f.type === 'settings.defaults') return host.settingsDefaults ? host.settingsDefaults(origin('')) : { ok: false, code: 'unsupported', message: 'settings.defaults is not supported by this server' };
      const { v: _v, type: _t, id: _i, ...args } = f;
      return host.settingsDefaultsSet ? host.settingsDefaultsSet(origin(''), args) : { ok: false, code: 'unsupported', message: 'settings.defaults.set is not supported by this server' };
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'presets' || f.type === 'presets.save' || f.type === 'presets.remove') {
    const no = { ok: false as const, code: 'unsupported', message: `${f.type} is not supported by this server` };
    try {
      if (f.type === 'presets') return host.presets ? host.presets(origin('')) : no;
      if (f.type === 'presets.save') return host.presetsSave ? host.presetsSave(origin(''), { preset: f.preset, ...(f.from !== undefined ? { from: f.from } : {}) }) : no;
      return host.presetsRemove ? host.presetsRemove(origin(''), { name: f.name, ...(f.scope !== undefined ? { scope: f.scope } : {}) }) : no;
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'rules.list') {
    if (!host.rulesList) return { ok: false, code: 'unsupported', message: 'rules.list is not supported by this server' };
    try {
      return host.rulesList(origin(''), f.includeAll === true ? { includeAll: true } : undefined);
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'rules.add') {
    if (!host.rulesAdd) return { ok: false, code: 'unsupported', message: 'rules.add is not supported by this server' };
    try {
      return host.rulesAdd(origin(''), f.rule);
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'rules.remove') {
    if (!host.rulesRemove) return { ok: false, code: 'unsupported', message: 'rules.remove is not supported by this server' };
    try {
      return await host.rulesRemove(origin(''), f.ruleId);
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'rules.setEnabled') {
    if (!host.rulesSetEnabled) return { ok: false, code: 'unsupported', message: 'rules.setEnabled is not supported by this server' };
    try {
      return await host.rulesSetEnabled(origin(''), f.ruleId, f.enabled);
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'machine.state.set') {
    if (!host.machineStateSet) return { ok: false, code: 'unsupported', message: 'machine.state.set is not supported by this server' };
    try {
      const { v: _v, type: _t, id: _i, ...req } = f;
      return host.machineStateSet(origin(''), req);
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  if (f.type === 'rules.test') {
    if (!host.rulesTest) return { ok: false, code: 'unsupported', message: 'rules.test is not supported by this server' };
    try {
      return host.rulesTest(origin(''), f.sample);
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message };
    }
  }
  return { ok: false, code: 'invalid_frame', message: `${f.type} is not a method` };
}
