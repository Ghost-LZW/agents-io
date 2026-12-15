import { createHash, randomUUID } from 'node:crypto';
import {
  WAIT_EVENTS,
  routeKey,
  waitActionId,
  type BodyOf,
  type FeedNoticeBlock,
  type Origin,
  type ReplyRoute,
  type Resolver,
  type RestoreFailure,
  type TurnContext,
  type Wait,
  type WaitAddRequest,
  type WaitEvent,
  type WaitNotice,
  type Waiter,
} from '@agents-io/protocol';
import { OWNER_LABEL, WaitDispatcher, WaitRegistry, waitNoticeLine, waiterKey, type ChildEnd, type Hub, type OwnerFeedGroup, type WaitDelivery, type WaitRate } from '@agents-io/session';
import type { DatabaseSync } from 'node:sqlite';
import { clientKeyIdOfOrigin } from './client-keys.js';
import type { LogFn, Outcome } from './gateway.js';
import { runWaitId } from './runs.js';

/*
 * The kernel's side of waits (docs/design/waited-on): who may name which waiter, the defaults, the
 * frames (`wait.*`, `notices.*`) and the run's `session_ended` notice. The delivery itself is
 * `WaitDispatcher` (@agents-io/session). This version tells person waiters: in their feed
 * (`aio notify`, `aio wait`) and on their route (the owner's DM by default: the child's turn
 * mirrored there, one end line through the outbox), and asks them a waited child's question the
 * policy found nobody for (`resolveStep`). `/run` and `/waits` in a chat (`chatRun`, `chatWaits`,
 * the `wait:` buttons: `action`). Session waiters come later.
 */

/** The `waits` config section this version reads (docs/design/waited-on §11.2). */
export interface WaitsSettings {
  /** A person waiter with no route of its own: `owner` (an owner is told in their DM; anyone else the feed only) or `none`. */
  personRoute: 'owner' | 'none';
  rate: { perChild: WaitRate };
  /** Optional cap on active waits per waiter (default: unlimited). */
  maxChildren?: number;
  /** Feature `feed.turns`: opt-in minimum live turn duration (ms) for automatic completed-turn owner notices (default 0: off; failed turns still notify immediately). */
  turnNoticeAfterMs?: number;
}

export const DEFAULT_WAITS: WaitsSettings = { personRoute: 'owner', rate: { perChild: { count: 10, windowMs: 900_000 } }, turnNoticeAfterMs: 0 };

export interface KernelWaitsDeps {
  hub: Hub;
  /** The log's database (waits live next to the session log); absent: in memory. */
  db?: DatabaseSync;
  agentOf(sessionKey: string): string | undefined;
  /** True when `sessionKey` names an existing session of this daemon (used to validate session waiters). */
  sessionExists?(sessionKey: string): boolean;
  /** True when `sessionKey` is a known listen target or self-scoped module-provided observed session allowed as `{ session }` waiter (`RF-19`, `RF-20`). */
  knownSessionWaiter?(sessionKey: string, self?: string): boolean;
  /** True when `sessionKey` is a shared conversation (group/channel or non-owner human participants; RF-16). */
  isSharedSession?(sessionKey: string): boolean;
  /** How a run that is not running now ended (`Runs.settled`). */
  runSettled(runId: string): { status: string; exitCode: number; error?: { code: string; message?: string } } | undefined;
  /** The owner's own chat with the deployment (their DM), if known yet. */
  ownerRoute?(): ReplyRoute | null;
  /** The principal ids that are owners (the config's owners, the local person when labelled owner). */
  owners?(): string[];
  /** Owner people grouped by canonical feed principal (multiple principals of one owner share a group; separate owners are separate groups). */
  ownerGroups?(): OwnerFeedGroup[];
  /** The child's turn runs and does not reach `route` yet (so a mirror would show it there). */
  mirrorable?(child: string, turnId: string, route: ReplyRoute): boolean;
  /** Render the child's running turn on `route` too (`Lane.mirror`); false when it cannot. */
  mirror?(child: string, turnId: string, route: ReplyRoute): boolean;
  /** `origin` may operate `child` (`Policy.control`); asked of a connection that is neither an owner nor a host. */
  mayOperate?(child: string, origin: Origin): Promise<boolean>;
  /** One plain line through the outbox (kind `notice`), once per operationId. */
  send?(route: ReplyRoute, line: { operationId: string; sessionKey: string; text: string; actions?: { id: string; label: string }[] }): Promise<unknown>;
  /** Delivered once per claimed event for a session waiter (`{ session: string }`). */
  onSessionWait?(w: Wait, d: WaitDelivery): void;
  /** Feature `dispatches` (EX-9): called when a wait is stopped (`deleted: false`) or deleted (`deleted: true`). */
  onWaitStopped?(waitId: string, deleted: boolean): void;
  /** Feature `dispatches` (EX-9): called when a user-facing `wait.add` creates an active wait. */
  onWaitAdded?(wait: Wait): void;
  /** Feature `dispatches` (EX-9): called when `wait.resume` reactivates a stopped wait. */
  onWaitResumed?(wait: Wait): void;
  /** Feature `dispatches` (EX-9): called when a wait finishes (`state` becomes `"done"`). */
  onAskDirty?(itemId: string): void;
  onWaitDone?(wait: Wait, delivery: WaitDelivery): void;
  settings?: WaitsSettings;
  log: LogFn;
  onRestoreFailure?: (failure: RestoreFailure) => void;
  now?: () => number;
}

const ok = (value: unknown): Outcome => ({ ok: true, value });
const fail = (code: string, message: string): Outcome => ({ ok: false, code, message });

const isHost = (o: Origin) => o.kind === 'system' && o.adapter === 'host';
const isOwner = (o: Origin) => (o.principal?.labels ?? []).includes(OWNER_LABEL);
/** The person a connection is: its principal (the local person for the local socket). */
export const personOf = (o: Origin): string | undefined => o.principal?.id;

/** Extract the session key when `origin` is a daemon-stamped session agent (`agentOrigin(S, agent)`). */
export function agentSessionOf(o: Origin): string | undefined {
  if (o.kind !== 'agent' || o.principal !== null) return undefined;
  if (!o.declared?.startsWith('session:')) return undefined;
  const sessionKey = o.declared.slice('session:'.length);
  return sessionKey ? sessionKey : undefined;
}

/** The listen item is unique across holders and retries, including different senders using the same clientId. */
export const askWaitId = (itemId: string) => `wt_ask_${itemId}`;

export class KernelWaits {
  readonly dispatcher: WaitDispatcher;

  private readonly settings: WaitsSettings;
  private sessionWaitHandler: ((w: Wait, d: WaitDelivery) => void) | undefined;

  constructor(private readonly d: KernelWaitsDeps) {
    this.settings = d.settings ?? DEFAULT_WAITS;
    this.sessionWaitHandler = d.onSessionWait;
    const send = d.send;
    this.dispatcher = new WaitDispatcher({
      registry: new WaitRegistry({
        onAskDirty: d.onAskDirty,
        ...(d.db ? { db: d.db } : {}),
        ...(d.now ? { now: d.now } : {}),
        canonicalPerson: (p) => this.canonicalPerson(p),
        log: (l, m) => d.log(l, m),
        ...(d.onRestoreFailure ? { onRestoreFailure: d.onRestoreFailure } : {}),
      }),
      log: d.hub.log,
      onEvent: (fn) => d.hub.onEvent(fn),
      agentOf: (k) => d.agentOf(k) ?? (k.startsWith('run:') ? this.runAgent(k) : undefined),
      ended: (k) => this.childEnd(k),
      settle: (k) => this.settle(k),
      onSessionWait: (w, del) => this.sessionWaitHandler?.(w, del),
      onWaitDone: (w, del) => d.onWaitDone?.(w, del),
      rate: this.settings.rate.perChild,
      ...(this.settings.maxChildren !== undefined ? { maxChildren: this.settings.maxChildren } : {}),
      ...(send
        ? {
            channel: {
              route: (w: Wait) => this.routeOf(w),
              mirrorable: (child: string, turnId: string, route: ReplyRoute) => d.mirrorable?.(child, turnId, route) ?? false,
              mirror: (child: string, turnId: string, route: ReplyRoute) => d.mirror?.(child, turnId, route) ?? false,
              send: (w: Wait, route: ReplyRoute, l: { operationId: string; text: string; actions?: { id: string; label: string }[] }) => send(route, { ...l, sessionKey: w.child.sessionKey }),
            },
          }
        : {}),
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

  /** Set or replace the callback that receives claimed deliveries for `{ session }` waiters. */
  setSessionWaitHandler(fn: ((w: Wait, d: WaitDelivery) => void) | undefined): void {
    this.sessionWaitHandler = fn;
  }

  /** Subscribe to new feed notices appended for any person (wait-backed or wait-free WN-9). */
  onNotice(fn: (person: string, notice: WaitNotice) => void): () => void {
    return this.dispatcher.onNotice(fn);
  }

  /** Subscribe to feed rows transitioned to read (`ack` / `ackEventIds`) for any person. */
  onNoticeRead(fn: (person: string, notice: WaitNotice) => void): () => void {
    return this.dispatcher.onNoticeRead(fn);
  }

  /** Fold existing duplicate `wait_notices` rows across each owner person's principals without re-notifying anyone. */
  foldOwners(): { folded: number; rehomed: number } {
    return this.dispatcher.registry.foldPrincipals(this.groups());
  }

  /** Mark any unread `needs_you` feed notice for `(sessionKey, requestId, turnId)` read for `person` (across all their principals). */
  ackRequestNotice(person: string, sessionKey: string, requestId: string, turnId?: string): number {
    const eventIds =
      turnId !== undefined
        ? [`needs_you:${sessionKey}:${turnId}:${requestId}`, `needs_you:${sessionKey}:${requestId}`]
        : [`needs_you:${sessionKey}:${requestId}`];
    return this.dispatcher.registry.ackEventIds(person, eventIds);
  }

  /** Effective owner feed groups (one per distinct owner person). */
  private groups(): OwnerFeedGroup[] {
    if (this.d.ownerGroups) return this.d.ownerGroups();
    return [...new Set(this.d.owners?.() ?? [])].map((p) => ({ canonical: p, principals: [p] }));
  }

  /** Canonical feed principal for `person` (unifies all principals of the same owner person while keeping separate owners distinct). */
  canonicalPerson(person: string): string {
    for (const g of this.groups()) {
      if (g.principals.includes(person)) return g.canonical;
    }
    return person;
  }

  /** Canonical feed principal for `origin` (for `notices.read`, `notices.ack`, `/waits`). */
  private feedPersonOf(origin: Origin): string | undefined {
    const me = personOf(origin);
    if (me === undefined) return undefined;
    const gs = this.groups();
    for (const g of gs) {
      if (g.principals.includes(me)) return g.canonical;
    }
    if (isOwner(origin) && gs.length === 1) return gs[0]!.canonical;
    return me;
  }

  /** Write a wait-free feed row (WN-9) for `person` (e.g. pane typing consent granted) and wake readers. */
  addNotice(person: string, eventId: string, block: Omit<FeedNoticeBlock, 'event'>, child = ''): number | undefined {
    return this.dispatcher.addNotice(this.canonicalPerson(person), eventId, block, child);
  }

  /** Write a wait-free feed row (WN-9) once per distinct owner person (never duplicated across principals of the same person). */
  addOwnerNotice(eventId: string, block: Omit<FeedNoticeBlock, 'event'>, child = ''): number[] {
    const seqs: number[] = [];
    for (const owner of new Set(this.groups().map((g) => g.canonical))) {
      const seq = this.dispatcher.addNotice(owner, eventId, block, child);
      if (seq !== undefined) seqs.push(seq);
    }
    return seqs;
  }

  /** Whether at least one canonical owner feed is configured. */
  hasOwnerFeed(): boolean {
    return this.groups().length > 0;
  }

  /** Whether a wait-free owner notice with `eventId` has already been written. */
  hasOwnerNotice(eventId: string): boolean {
    for (const owner of new Set(this.groups().map((g) => g.canonical))) {
      if (this.dispatcher.registry.hasNoticeEventId(owner, eventId)) return true;
    }
    return false;
  }

  /**
   * A task run ended: `notice { code: "session_ended" }` in its log, before any cleanup, then its
   * waits are told at once (a person waiter's row is in the feed before `run.ended` goes out).
   */
  runEnded(sessionKey: string, message: string): string | undefined {
    let eventId: string | undefined;
    try {
      const ev = this.d.hub.append(sessionKey, { ts: Date.now(), level: 'detail', audience: 'status', durability: 'durable', visibility: 'operators', body: { t: 'notice', code: 'session_ended', message } });
      eventId = `ended:${sessionKey}:${ev.seq}`;
    } catch (e) {
      // The log closed first (a daemon stop that outwaited its bound): the next start settles it.
      this.d.log('warn', `${sessionKey}: session_ended not written: ${(e as Error).message}`);
      return undefined;
    }
    this.dispatcher.pumpChild(sessionKey);
    return eventId;
  }

  /** `run.start.upstream`: the run's wait, registered before its lane opens (WN-1). */
  registerRun(o: { runId: string; sessionKey: string; upstream: Waiter; waitFor?: WaitEvent[]; answerBy?: 'person' | 'upstream'; origin: Origin }): { ok: true; id: string; created: boolean; route?: ReplyRoute } | { ok: false; code: string; message: string } {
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
    // The person's route renders the run's turn (one of the run's observe routes, WN-7).
    const route = r.created ? this.routeOf(r.wait) : undefined;
    return { ok: true, id: r.wait.id, created: r.created, ...(route ? { route } : {}) };
  }

  /**
   * Where a person waiter is told besides the feed, now: its own route; `owner`: the owner's DM
   * (only for an owner); `none`: nowhere. No route of its own: `waits.person.route`.
   */
  routeOf(w: Wait): ReplyRoute | undefined {
    if (!('person' in w.waiter)) return undefined;
    const r = w.waiter.route ?? this.settings.personRoute;
    if (r === 'none') return undefined;
    if (r !== 'owner') return r;
    if (!this.isOwner(w.waiter.person)) return undefined;
    return this.d.ownerRoute?.() ?? undefined;
  }

  /** The routes the active person waits on `child` are told on (a lane's `routeOf` finds a request's card route among them). */
  routesOf(child: string): ReplyRoute[] {
    return this.dispatcher.list({ child, state: 'active' }).flatMap((w) => {
      if (typeof w.until === 'object') {
        const ids = this.d.hub.snapshot(child).turn?.inputIds;
        if (!ids?.includes(w.until.inputId) || (w.ask && ids.length !== 1)) return [];
      }
      return this.routeOf(w) ?? [];
    });
  }

  /**
   * The waits step after the policy (docs/design/waited-on §8.1, WN-6 for person waiters): a
   * waited child's question the policy denied for want of a reachable person is asked of its person
   * waiters instead, on their routes (a feed-only waiter answers with `aio answer`). Nothing else
   * the policy answered changes.
   */
  resolveStep(req: BodyOf<'request.opened'>, ctx: TurnContext, r: Resolver): Resolver {
    if (req.kind !== 'question' || r.kind !== 'auto' || r.decision.kind !== 'deny') return r;
    const waits = this.dispatcher.list({ child: ctx.sessionKey, state: 'active' }).filter((w) => {
      if (!('person' in w.waiter) || w.answerBy !== 'person') return false;
      const until = w.until;
      if (typeof until === 'string') return true;
      const input = ctx.inputs.find((i) => i.inputId === until.inputId);
      return !!input && (!w.ask || (ctx.inputs.length === 1 && input.origin.kind === 'system' && input.origin.adapter === 'listen'
        && input.channelContext.askItem === w.ask.itemId && input.waitForTurn === true));
    });
    if (!waits.length) return r;
    const principals = new Set<string>();
    const routes = new Set<string>();
    for (const w of waits) {
      const person = (w.waiter as { person: string }).person;
      principals.add(person);
      // An owner who waits answers as any owner: the owner's chat identity and the local person may differ.
      if (this.isOwner(person)) for (const o of this.d.owners?.() ?? []) principals.add(o);
      const route = this.routeOf(w);
      if (route) routes.add(routeKey(route));
    }
    return { kind: 'human', principals: [...principals], routes: [...routes] };
  }

  private isOwner(person: string): boolean {
    return (this.d.owners?.() ?? []).includes(person);
  }

  /** Whose waits `origin` sees as "mine" in a chat: all principals of this person (never another owner's when several owners exist). */
  private selves(origin: Origin): string[] {
    const me = personOf(origin);
    if (me === undefined) return [];
    const gs = this.groups();
    const matched = gs.find((g) => g.principals.includes(me));
    if (matched) return [...new Set([me, ...matched.principals])];
    if (isOwner(origin) && gs.length === 1) return [...new Set([me, ...gs[0]!.principals])];
    return [me];
  }

  /**
   * `/waits [stop|resume <id>]` in a chat (owner only, checked by the caller): the active and
   * stopped waits whose waiter is you, and your unread notices, which it marks read (as `aio notify`).
   * Buttons: Stop notices on an active wait, Resume on a stopped one.
   */
  chatWaits(origin: Origin, args: string): { ok: boolean; text: string; actions?: { id: string; label: string }[] } {
    const [op = 'list', id] = args.trim().split(/\s+/).filter(Boolean);
    if (op === 'stop' || op === 'resume') {
      if (!id) return { ok: false, text: `Usage: /waits ${op} <id>` };
      const r = op === 'stop' ? this.remove(origin, id) : this.resume(origin, id);
      if (!r.ok) return { ok: false, text: `Not done: ${r.message}` };
      const w = r.value as Wait;
      if (op === 'stop' && w.state !== 'stopped') return { ok: false, text: `Wait ${w.id} already ended.` };
      return { ok: true, text: op === 'stop' ? `Stopped notices from ${w.child.sessionKey} (${w.id}); /waits resume ${w.id} tells them again.` : `Notices from ${w.child.sessionKey} resumed (${w.id}).` };
    }
    if (op !== 'list') return { ok: false, text: 'Usage: /waits | /waits stop <id> | /waits resume <id>' };
    const selves = this.selves(origin);
    const mine = this.dispatcher.list().filter((w) => 'person' in w.waiter && selves.includes(w.waiter.person) && w.state !== 'done');
    const lines: string[] = [];
    const actions: { id: string; label: string }[] = [];
    const active = mine.filter((w) => w.state === 'active');
    lines.push(active.length ? `Waiting on ${active.length} session${active.length === 1 ? '' : 's'}:` : 'No active waits.');
    for (const w of mine) {
      const agent = this.d.agentOf(w.child.sessionKey) ?? (w.child.sessionKey.startsWith('run:') ? this.runAgent(w.child.sessionKey) : undefined);
      lines.push(`${w.id} · ${w.child.sessionKey}${agent ? ` (${agent})` : ''} · ${w.events.join(', ')} · ${w.state}`);
      if (actions.length < 10) actions.push(w.state === 'active' ? { id: waitActionId(w.id, 'stop'), label: `Stop ${w.child.sessionKey}` } : { id: waitActionId(w.id, 'resume'), label: `Resume ${w.child.sessionKey}` });
    }
    const reg = this.dispatcher.registry;
    const feedPerson = this.feedPersonOf(origin);
    let unread = 0;
    if (feedPerson !== undefined) {
      const rows = reg.notices(feedPerson, { limit: 10 });
      const total = reg.unread(feedPerson);
      unread = total;
      if (rows.length) {
        lines.push(`Unread (${total}):`);
        for (const n of rows) lines.push(waitNoticeLine(n, 160));
        if (total > rows.length) lines.push(`… ${total - rows.length} more (/waits again)`);
        reg.ack(feedPerson, { upTo: rows.at(-1)!.seq });
      }
    }
    if (!unread) lines.push('No unread notices.');
    return { ok: true, text: lines.join('\n'), ...(actions.length ? { actions } : {}) };
  }

  /** A click on `wait:<id>:stop|resume`: allowed to an owner and to the person waiter. */
  action(origin: Origin, waitId: string, op: 'stop' | 'resume'): { ok: boolean; text: string } {
    const w = this.dispatcher.registry.get(waitId);
    if (!w) return { ok: false, text: `No wait ${waitId}.` };
    const waiter = 'person' in w.waiter ? w.waiter.person : undefined;
    if (!isOwner(origin) && (waiter === undefined || waiter !== personOf(origin))) return { ok: false, text: `Wait ${waitId} is not yours to ${op}.` };
    if (op === 'stop') {
      const next = this.dispatcher.stopWait(waitId)!;
      // A stale button (an old digest line, an old /waits): a finished wait is left as it is.
      if (next.state !== 'stopped') return { ok: false, text: `Wait ${waitId} already ended.` };
      this.d.onWaitStopped?.(waitId, false);
      return { ok: true, text: `Stopped notices from ${next.child.sessionKey} (${waitId}); /waits resume ${waitId} tells them again.` };
    }
    const r = this.dispatcher.resume(waitId);
    if (r.ok) this.d.onWaitResumed?.(r.wait);
    return r.ok ? { ok: true, text: `Notices from ${r.wait.child.sessionKey} resumed (${waitId}).` } : { ok: false, text: `Not resumed: ${r.message}` };
  }

  waitOf(runId: string): string | undefined {
    return this.dispatcher.registry.get(runWaitId(runId)) ? runWaitId(runId) : undefined;
  }

  drop(id: string): void {
    this.dispatcher.delete(id);
    this.d.onWaitStopped?.(id, true);
  }

  /**
   * KernelListen already checked access to the addressed session. Register synchronously inside the
   * listen item's savepoint. An ask never kicks a running turn or resolves a short key as a task run.
   */
  registerAsk(origin: Origin, child: string, waiter: Waiter, ask: NonNullable<Wait['ask']>) {
    // A trusted inbound call already identifies the remote waiter, even before a return relay is installed.
    const refused = ask.far ? this.refuseWaiter(origin, waiter) : this.checkWaiter(origin, child, waiter);
    if (refused) return refused;
    if (clientKeyIdOfOrigin(origin) !== undefined && 'person' in waiter && waiter.route === undefined) {
      waiter = { ...waiter, route: 'none' };
    }
    return this.dispatcher.register({
      id: askWaitId(ask.itemId),
      child: { sessionKey: child },
      waiter,
      events: [...WAIT_EVENTS],
      until: { inputId: `wake:${ask.itemId}` },
      ask,
      answerBy: 'person',
      madeBy: madeBy(origin),
      cursor: this.d.hub.log.head(child),
    });
  }

  private checkWaiter(origin: Origin, child: string, waiter: Waiter) {
    const refused = this.refuseWaiter(origin, waiter);
    if (refused) return refused;
    if ('session' in waiter) {
      if (waiter.session === child) {
        return { ok: false, code: 'bad_request', message: `a session cannot wait on itself (${child})` } as const;
      }
      const exists = !this.d.sessionExists || this.d.sessionExists(waiter.session);
      if (!exists && !this.d.knownSessionWaiter?.(waiter.session, agentSessionOf(origin))) {
        return { ok: false, code: 'not_found', message: `no waiter session ${waiter.session}` } as const;
      }
    }
    return undefined;
  }

  /**
   * `wait.add`. Someone who is neither an owner nor a host waits only on a session they may operate
   * (`Policy.control`): a person waiter is asked the child's questions (WN-6).
   */
  async add(origin: Origin, f: WaitAddRequest, opts?: { internal?: boolean }): Promise<Outcome> {
    const self = agentSessionOf(origin);
    let child = f.child.sessionKey;
    // Resolve `<id>` vs `run:<id>` server-side so callers do not need `sessions` (P0-5).
    if (!child.startsWith('run:') && (!this.d.sessionExists || !this.d.sessionExists(child))) {
      const runKey = `run:${child}`;
      if (this.d.hub.log.head(runKey) > 0 || this.d.sessionExists?.(runKey)) {
        child = runKey;
      }
    }
    if (child.startsWith('run:') && this.d.hub.log.head(child) === 0) return fail('not_found', `no run ${child.slice(4)} (it never started)`);
    let waiter = f.waiter;
    const clientId = clientKeyIdOfOrigin(origin);
    if (!waiter) {
      if (self !== undefined) {
        waiter = { session: self };
      } else if (clientId !== undefined) {
        // CK-2: a scoped client key waits on its own feed only (never routes to owner/channels).
        waiter = { person: `client:${clientId}`, route: 'none' };
      } else {
        const me = origin.kind === 'human' ? this.feedPersonOf(origin) : undefined;
        if (me === undefined) return fail('bad_request', 'name the waiter: this connection is not a person');
        // §4.2: the local `wait.add` default is the feed only (`aio input --notify`, watching from a
        // terminal, should not also ping the DM). A route is asked for by naming it (`aio run --detach`).
        waiter = { person: me, route: 'none' };
      }
    }
    const refused = this.checkWaiter(origin, child, waiter);
    if (refused) return refused;
    if (clientId !== undefined && 'person' in waiter && waiter.route === undefined) {
      waiter = { ...waiter, route: 'none' };
    }
    if (self !== undefined) {
      const knownChild = (this.d.sessionExists?.(child) ?? false) || this.d.hub.log.head(child) > 0;
      if (!knownChild) return fail('not_found', `no session or run ${f.child.sessionKey}`);
      if (this.d.isSharedSession?.(child)) {
        return fail('forbidden', `${child} is a shared conversation; agent waits are refused (RF-16)`);
      }
    } else if (!isHost(origin) && !isOwner(origin) && this.d.mayOperate && !(await this.d.mayOperate(child, origin))) {
      return fail('forbidden', `${personOf(origin) ?? 'this connection'} may not operate ${child}, so may not wait on it`);
    }
    const actor = madeBy(origin);
    const until = f.until ?? (child.startsWith('run:') ? 'end' : 'turn');
    const defaultEvents: readonly WaitEvent[] =
      self !== undefined ? (child.startsWith('run:') ? ['needs_you', 'finished'] : ['needs_you', 'turn']) : WAIT_EVENTS;
    const from = typeof until === 'string' && !child.startsWith('run:') ? this.runningFrom(child) : undefined;
    const waitId =
      f.clientId !== undefined
        ? `wt_${createHash('sha256').update(`${actor}\0${f.clientId}`).digest('hex').slice(0, 12)}`
        : `wt_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const r = this.dispatcher.register({
      id: waitId,
      child: { sessionKey: child },
      waiter,
      events: dedupe(f.events ?? [...defaultEvents]),
      until,
      answerBy: self !== undefined ? 'person' : (f.answerBy ?? 'person'),
      madeBy: actor,
      // A turn going now is covered (`until: "turn"` is the running or next one): read from its start,
      // so it is mirrored on the person's route and a question it asks already is told.
      ...(from !== undefined ? { cursor: from } : {}),
    });
    if (!r.ok) return fail(r.code, r.message);
    this.dispatcher.kick(r.wait.id);
    const stored = this.dispatcher.registry.get(r.wait.id) ?? r.wait;
    if (stored.state === 'active' && !opts?.internal && r.created) this.d.onWaitAdded?.(stored);
    return ok(stored);
  }

  /** `wait.remove`: stop telling (resumable). */
  remove(origin: Origin, id: string): Outcome {
    const w = this.dispatcher.registry.get(id);
    if (!w) return fail('not_found', `no wait ${id}`);
    if (!this.mayManage(origin, w)) return fail('forbidden', `wait ${id} is not yours to stop`);
    const stopped = this.dispatcher.stopWait(id);
    if (stopped?.state === 'stopped') this.d.onWaitStopped?.(id, false);
    return ok(stopped);
  }

  /** `wait.resume`. */
  resume(origin: Origin, id: string): Outcome {
    const w = this.dispatcher.registry.get(id);
    if (!w) return fail('not_found', `no wait ${id}`);
    if (!this.mayManage(origin, w)) return fail('forbidden', `wait ${id} is not yours to resume`);
    const r = this.dispatcher.resume(id);
    if (r.ok) this.d.onWaitResumed?.(r.wait);
    return r.ok ? ok(r.wait) : fail(r.code, r.message);
  }

  /** `wait.list`: an owner and a host see every wait, anyone else those whose waiter they are. */
  list(origin: Origin, f: { child?: string; waiter?: string }): Outcome {
    const self = agentSessionOf(origin);
    if (self !== undefined && f.waiter !== undefined && f.waiter !== self) {
      return fail('forbidden', `session ${self} may only list waits for ${self}`);
    }
    let child = f.child;
    if (child !== undefined && !child.startsWith('run:') && this.d.sessionExists && !this.d.sessionExists(child)) {
      const runKey = `run:${child}`;
      if (this.d.hub.log.head(runKey) > 0 || this.d.sessionExists(runKey)) child = runKey;
    }
    const all = this.dispatcher.list({
      ...(child !== undefined ? { child } : {}),
      ...(self !== undefined ? { waiter: self } : f.waiter !== undefined ? { waiter: f.waiter } : {}),
    });
    if (self !== undefined) return ok(all.filter((w) => !w.ask?.far && 'session' in w.waiter && w.waiter.session === self));
    return ok(isHost(origin) || isOwner(origin) ? all : all.filter((w) => this.mayManage(origin, w)));
  }

  /** `notices.read`: the connection's person's unified feed (acts for the person across all their principals). */
  async read(origin: Origin, f: { after?: number; all?: boolean; wait?: string; limit?: number; waitMs?: number }, signal?: AbortSignal): Promise<Outcome> {
    const person = this.feedPersonOf(origin);
    if (person === undefined) return fail('bad_request', 'this connection is not a person: it has no feed');
    const notices = await this.dispatcher.notices(
      person,
      { ...(f.after !== undefined ? { after: f.after } : {}), ...(f.all ? { all: true } : {}), ...(f.wait !== undefined ? { wait: f.wait } : {}), ...(f.limit !== undefined ? { limit: f.limit } : {}) },
      f.waitMs ?? 0,
      signal,
    );
    return ok({ person, notices, unread: this.dispatcher.registry.unread(person) });
  }

  /** Read a specific person's unified feed synchronously (used by `KernelContext.notices.read` for verified owner origins). */
  readFor(person: string, f: { after?: number; all?: boolean; limit?: number } = {}): { person: string; notices: WaitNotice[]; unread: number } {
    const canonical = this.canonicalPerson(person);
    const notices = this.dispatcher.registry.notices(canonical, {
      ...(f.after !== undefined ? { after: f.after } : {}),
      ...(f.all ? { all: true } : {}),
      limit: f.limit ?? Number.MAX_SAFE_INTEGER,
    });
    return { person: canonical, notices, unread: this.dispatcher.registry.unread(canonical) };
  }

  /** Read feeds across all specified canonical owner groups synchronously, merged by `seq` ascending with group attribution. */
  readForGroups(
    persons: readonly string[],
    f: { after?: number; all?: boolean; limit?: number } = {},
  ): { groups: string[]; notices: Array<{ person: string; notice: WaitNotice }>; unread: number } {
    const groups = [...new Set(persons.map((p) => this.canonicalPerson(p)))];
    const notices = this.dispatcher.registry.noticesFor(groups, {
      ...(f.after !== undefined ? { after: f.after } : {}),
      ...(f.all ? { all: true } : {}),
      limit: f.limit ?? Number.MAX_SAFE_INTEGER,
    });
    return { groups, notices, unread: this.dispatcher.registry.unreadFor(groups) };
  }

  /** Ack a specific person's unified feed rows (used by `KernelContext.notices.ack` for verified owner origins). */
  ackFor(person: string, f: { upTo?: number; wait?: string } = {}): { acked: number; unread: number } {
    const canonical = this.canonicalPerson(person);
    const acked = this.dispatcher.registry.ack(canonical, f);
    return { acked, unread: this.dispatcher.registry.unread(canonical) };
  }

  /** Delete all waits and feed notices belonging to revoked scoped client key `clientId` (CK-4). */
  revokeClient(clientId: string): void {
    const principal = `client:${clientId}`;
    for (const w of this.dispatcher.list({})) {
      if (('person' in w.waiter && w.waiter.person === principal) || w.madeBy === principal) {
        this.dispatcher.delete(w.id);
      }
    }
    this.dispatcher.registry.purgePerson(principal);
  }

  /** `notices.ack`: marks the connection's person's unified feed read across all their principals. */
  ack(origin: Origin, f: { upTo?: number; wait?: string }): Outcome {
    const person = this.feedPersonOf(origin);
    if (person === undefined) return fail('bad_request', 'this connection is not a person: it has no feed');
    return ok({ acked: this.dispatcher.registry.ack(person, f) });
  }

  /**
   * Who may be named a waiter: any person or session for an owner or a host; oneself (feed only)
   * for anyone else. Session waiters deliver through `onSessionWait` (e.g. `KernelListen`).
   */
  private refuseWaiter(origin: Origin, waiter: Waiter): { ok: false; code: 'forbidden'; message: string } | undefined {
    const self = agentSessionOf(origin);
    if (self !== undefined) {
      if ('session' in waiter && waiter.session === self) return undefined;
      return { ok: false, code: 'forbidden', message: `session ${self} may only name { session: ${self} } as waiter` };
    }
    if ('session' in waiter) {
      if (isHost(origin) || isOwner(origin)) return undefined;
      return { ok: false, code: 'forbidden', message: `${personOf(origin) ?? 'this connection'} may not make ${waiterKey(waiter)} a waiter` };
    }
    if (isHost(origin) || isOwner(origin)) return undefined;
    if (personOf(origin) === waiter.person) {
      if (waiter.route !== undefined && waiter.route !== 'none') {
        return { ok: false, code: 'forbidden', message: 'only an owner or a host names a route for a waiter; yours is the feed (route "none")' };
      }
      return undefined;
    }
    return { ok: false, code: 'forbidden', message: `${personOf(origin) ?? 'this connection'} may not make ${waiterKey(waiter)} a waiter` };
  }

  /** The waiter, an owner, a host, or whoever made it. */
  private mayManage(origin: Origin, w: Wait): boolean {
    const self = agentSessionOf(origin);
    if (self !== undefined) {
      return 'session' in w.waiter && w.waiter.session === self && w.madeBy === madeBy(origin);
    }
    if (isHost(origin) || isOwner(origin)) return true;
    if ('person' in w.waiter && w.waiter.person === personOf(origin)) return true;
    return w.madeBy === madeBy(origin);
  }

  /** The seq just before the running turn of `child` started, if one runs (looked for among the last few thousand events). */
  private runningFrom(child: string): number | undefined {
    const turn = this.d.hub.snapshot(child).turn;
    if (!turn) return undefined;
    const log = this.d.hub.log;
    const floor = log.floor(child);
    for (let to = log.head(child), n = 0; to > floor && n < 8; n++) {
      const from = Math.max(floor, to - 500);
      const found = log.read(child, from, to - from).findLast((e) => (e.body.t === 'turn.started' || e.body.t === 'turn.adopted') && e.body.turnId === turn.turnId);
      if (found) return found.seq - 1;
      to = from;
    }
    return undefined;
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
  const self = agentSessionOf(o);
  if (self !== undefined) return `session:${self}`;
  if (isHost(o)) return o.via;
  if (o.adapter === 'local') return 'cli';
  return o.principal?.id ?? o.via;
}

function dedupe(events: WaitEvent[]): WaitEvent[] {
  return WAIT_EVENTS.filter((e) => events.includes(e));
}
