import { randomUUID } from 'node:crypto';
import { WAIT_EVENTS, type Origin, type Wait, type WaitAddRequest, type WaitEvent, type Waiter } from '@agents-io/protocol';
import { OWNER_LABEL, WaitDispatcher, WaitRegistry, waiterKey, type ChildEnd, type Hub } from '@agents-io/session';
import type { DatabaseSync } from 'node:sqlite';
import type { LogFn, Outcome } from './gateway.js';
import { runWaitId } from './runs.js';

/*
 * The kernel's side of waits (docs/design/waited-on): who may name which waiter, the defaults, the
 * frames (`wait.*`, `notices.*`) and the run's `session_ended` notice. The delivery itself is
 * `WaitDispatcher` (@agents-io/session). This version tells person waiters, in their feed
 * (`aio notify`, `aio wait`); session waiters, the channel route and `needs_you` come later.
 */

export interface KernelWaitsDeps {
  hub: Hub;
  /** The log's database (waits live next to the session log); absent: in memory. */
  db?: DatabaseSync;
  agentOf(sessionKey: string): string | undefined;
  /** How a run that is not running now ended (`Runs.settled`). */
  runSettled(runId: string): { status: string; exitCode: number; error?: { code: string; message?: string } } | undefined;
  log: LogFn;
  now?: () => number;
}

const ok = (value: unknown): Outcome => ({ ok: true, value });
const fail = (code: string, message: string): Outcome => ({ ok: false, code, message });

const isHost = (o: Origin) => o.kind === 'system' && o.adapter === 'host';
const isOwner = (o: Origin) => (o.principal?.labels ?? []).includes(OWNER_LABEL);
/** The person a connection is: its principal (the local person for the local socket). */
export const personOf = (o: Origin): string | undefined => o.principal?.id;

export class KernelWaits {
  readonly dispatcher: WaitDispatcher;

  constructor(private readonly d: KernelWaitsDeps) {
    this.dispatcher = new WaitDispatcher({
      registry: new WaitRegistry({ ...(d.db ? { db: d.db } : {}), ...(d.now ? { now: d.now } : {}) }),
      log: d.hub.log,
      onEvent: (fn) => d.hub.onEvent(fn),
      agentOf: (k) => d.agentOf(k) ?? (k.startsWith('run:') ? this.runAgent(k) : undefined),
      ended: (k) => this.childEnd(k),
      settle: (k) => this.settle(k),
      ...(d.now ? { now: d.now } : {}),
      onError: (err, id) => d.log('warn', `wait ${id}: ${(err as Error).message}`),
    });
  }

  start(): void {
    this.dispatcher.start();
  }

  stop(): void {
    this.dispatcher.stop();
  }

  close(): void {
    this.dispatcher.registry.close();
  }

  /**
   * A task run ended: `notice { code: "session_ended" }` in its log, before any cleanup, then its
   * waits are told at once (a person waiter's row is in the feed before `run.ended` goes out).
   */
  runEnded(sessionKey: string, message: string): void {
    try {
      this.d.hub.append(sessionKey, { ts: Date.now(), level: 'detail', audience: 'status', durability: 'durable', visibility: 'operators', body: { t: 'notice', code: 'session_ended', message } });
    } catch (e) {
      // The log closed first (a daemon stop that outwaited its bound): the next start settles it.
      this.d.log('warn', `${sessionKey}: session_ended not written: ${(e as Error).message}`);
      return;
    }
    this.dispatcher.pumpChild(sessionKey);
  }

  /** `run.start.upstream`: the run's wait, registered before its lane opens (WN-1). */
  registerRun(o: { runId: string; sessionKey: string; upstream: Waiter; waitFor?: WaitEvent[]; answerBy?: 'person' | 'upstream'; origin: Origin }): { ok: true; id: string; created: boolean } | { ok: false; code: string; message: string } {
    const refused = this.refuseWaiter(o.origin, o.upstream);
    if (refused) return refused;
    const r = this.dispatcher.register({
      id: runWaitId(o.runId),
      child: { sessionKey: o.sessionKey },
      waiter: o.upstream,
      events: dedupe(o.waitFor ?? [...WAIT_EVENTS]),
      until: 'end',
      answerBy: o.answerBy ?? 'person',
      madeBy: 'run.start',
      cursor: 0,
    });
    if (!r.ok) return r;
    return { ok: true, id: r.wait.id, created: r.created };
  }

  waitOf(runId: string): string | undefined {
    return this.dispatcher.registry.get(runWaitId(runId)) ? runWaitId(runId) : undefined;
  }

  drop(id: string): void {
    this.dispatcher.delete(id);
  }

  /** `wait.add`. */
  add(origin: Origin, f: WaitAddRequest): Outcome {
    const child = f.child.sessionKey;
    if (child.startsWith('run:') && this.d.hub.log.head(child) === 0) return fail('not_found', `no run ${child.slice(4)} (it never started)`);
    let waiter = f.waiter;
    if (!waiter) {
      const me = origin.kind === 'human' ? personOf(origin) : undefined;
      if (me === undefined) return fail('bad_request', 'name the waiter: this connection is not a person');
      waiter = { person: me };
    }
    const refused = this.refuseWaiter(origin, waiter);
    if (refused) return refused;
    const r = this.dispatcher.register({
      id: `wt_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      child: { sessionKey: child },
      waiter,
      events: dedupe(f.events ?? [...WAIT_EVENTS]),
      until: f.until ?? (child.startsWith('run:') ? 'end' : 'turn'),
      answerBy: f.answerBy ?? 'person',
      madeBy: madeBy(origin),
    });
    if (!r.ok) return fail(r.code, r.message);
    this.dispatcher.kick(r.wait.id);
    return ok(this.dispatcher.registry.get(r.wait.id) ?? r.wait);
  }

  /** `wait.remove`: stop telling (resumable). */
  remove(origin: Origin, id: string): Outcome {
    const w = this.dispatcher.registry.get(id);
    if (!w) return fail('not_found', `no wait ${id}`);
    if (!this.mayManage(origin, w)) return fail('forbidden', `wait ${id} is not yours to stop`);
    return ok(this.dispatcher.stopWait(id));
  }

  /** `wait.resume`. */
  resume(origin: Origin, id: string): Outcome {
    const w = this.dispatcher.registry.get(id);
    if (!w) return fail('not_found', `no wait ${id}`);
    if (!this.mayManage(origin, w)) return fail('forbidden', `wait ${id} is not yours to resume`);
    const r = this.dispatcher.resume(id);
    return r.ok ? ok(r.wait) : fail(r.code, r.message);
  }

  /** `wait.list`: an owner and a host see every wait, anyone else those whose waiter they are. */
  list(origin: Origin, f: { child?: string; waiter?: string }): Outcome {
    const all = this.dispatcher.list({ ...(f.child !== undefined ? { child: f.child } : {}), ...(f.waiter !== undefined ? { waiter: f.waiter } : {}) });
    return ok(isHost(origin) || isOwner(origin) ? all : all.filter((w) => this.mayManage(origin, w)));
  }

  /** `notices.read`: the connection's person's feed. */
  async read(origin: Origin, f: { after?: number; all?: boolean; wait?: string; limit?: number; waitMs?: number }, signal?: AbortSignal): Promise<Outcome> {
    const person = personOf(origin);
    if (person === undefined) return fail('bad_request', 'this connection is not a person: it has no feed');
    const notices = await this.dispatcher.notices(
      person,
      { ...(f.after !== undefined ? { after: f.after } : {}), ...(f.all ? { all: true } : {}), ...(f.wait !== undefined ? { wait: f.wait } : {}), ...(f.limit !== undefined ? { limit: f.limit } : {}) },
      f.waitMs ?? 0,
      signal,
    );
    return ok({ person, notices, unread: this.dispatcher.registry.unread(person) });
  }

  /** `notices.ack`. */
  ack(origin: Origin, f: { upTo?: number; wait?: string }): Outcome {
    const person = personOf(origin);
    if (person === undefined) return fail('bad_request', 'this connection is not a person: it has no feed');
    return ok({ acked: this.dispatcher.registry.ack(person, f) });
  }

  /** Who may be named a waiter: oneself; any person for an owner or a host. No session waiters in this version. */
  private refuseWaiter(origin: Origin, waiter: Waiter): { ok: false; code: string; message: string } | undefined {
    if ('session' in waiter) return { ok: false, code: 'unsupported', message: 'a session waiter is not supported by this daemon yet (only a person: {"person": "<id>"})' };
    if (isHost(origin) || isOwner(origin) || personOf(origin) === waiter.person) return undefined;
    return { ok: false, code: 'forbidden', message: `${personOf(origin) ?? 'this connection'} may not make ${waiterKey(waiter)} a waiter` };
  }

  /** The waiter, an owner, a host, or whoever made it. */
  private mayManage(origin: Origin, w: Wait): boolean {
    if (isHost(origin) || isOwner(origin)) return true;
    if ('person' in w.waiter && w.waiter.person === personOf(origin)) return true;
    return w.madeBy === madeBy(origin);
  }

  /** A `run:` child of an earlier process that ended without its `session_ended`: written now. */
  private settle(sessionKey: string): void {
    if (!sessionKey.startsWith('run:')) return;
    const ended = this.d.runSettled(sessionKey.slice(4));
    if (!ended) return;
    if (this.d.hub.log.read(sessionKey, 0).some((e) => e.body.t === 'notice' && e.body.code === 'session_ended')) return;
    this.d.hub.append(sessionKey, { ts: Date.now(), level: 'detail', audience: 'status', durability: 'durable', visibility: 'operators', body: { t: 'notice', code: 'session_ended', message: `run ${sessionKey.slice(4)} ${ended.status} (settled later: the process that ran it ended first)` } });
  }

  /** A run's agent, from its input (`channelContext.agent`, as `Runs.start` writes it): its lane is gone once it ended. */
  private runAgent(sessionKey: string): string | undefined {
    for (const e of this.d.hub.log.read(sessionKey, 0, 8)) {
      if (e.body.t !== 'input.admitted') continue;
      const agent = e.body.input?.channelContext?.agent;
      return typeof agent === 'string' ? agent : undefined;
    }
    return undefined;
  }

  private childEnd(sessionKey: string): ChildEnd | undefined {
    if (!sessionKey.startsWith('run:')) return undefined;
    const e = this.d.runSettled(sessionKey.slice(4));
    return e && { status: e.status, exitCode: e.exitCode, ...(e.error ? { error: e.error } : {}) };
  }
}

function madeBy(o: Origin): string {
  if (isHost(o)) return o.via;
  if (o.adapter === 'local') return 'cli';
  return o.principal?.id ?? o.via;
}

function dedupe(events: WaitEvent[]): WaitEvent[] {
  return WAIT_EVENTS.filter((e) => events.includes(e));
}
