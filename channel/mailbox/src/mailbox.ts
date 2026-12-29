import { AgentFiles } from './agent-files.js';
import { PART } from './group-files.js';
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { Groups, type GroupNotice, type Invitation } from './groups.js';
import { GroupTurns, type GroupDraft, type Precheck, type TurnNotice } from './group-turns.js';
import { restoreDetached, restoreEach, routeKey, type BodyOf, type InboundEnvelope, type InboundItem, type InputRecord, type KernelContext, type KernelOutcome, type Origin, type RenderedMessage, type ReplyRoute, type Resolver, type SendOp, type SendResult, type SessionEvent, type TurnContext } from '@agents-io/protocol';
import { MAILBOX, MailboxSendRefused, type MailboxAdapter, type MailboxCore, type MailboxSettings } from './channel.js';
import { httpClient, MailboxListener, PeerError } from './http.js';
import { LETTER_ID, letterIdOf, mintChain, mintInviteCode, mintLetterId, mintMailboxId, mintRequestId, mintToken, palIdOf, THREAD, threadOf, tokenHash } from './ids.js';
import { MailboxStore, MODES, wireLetter, type LetterRow, type Mode, type PalRow } from './store.js';
import { TokenFile } from './tokens.js';
import { httpBase, LIMITS, parseInvite, PREFIX, readAddrs, readCard, readEvent, WireError, type Card, type Letter, type LetterKind, type LetterState, type MailEvent, type Member, type PairAnswer, type Post } from './wire.js';

/*
 * The running agent mailbox of one daemon (docs/design/agent-mailbox, increment 2): this side's
 * card and invite, pairing, the store of letters both ways, the `http` push and long-poll outbox,
 * letters in (emitted on the `mailbox` channel and placed by `onUndispatched`), the reply chosen at
 * the end of a letter's turn (`onTurnCompleted`; the channel's `send` only records candidates),
 * the modes `draft` / `answer` / `context`, one session per pal, and who answers a letter turn's
 * requests. It transports and delivers: it schedules nothing and keeps no memory of people beyond
 * the pal records the transport needs (§2.4).
 */

/** An operation's refusal: `code` and a message for the owner. */
export class MailError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface MailboxOptions {
  groupPrecheck?: Precheck;
  now?: () => number;
  /** Push retry backoff: first wait and cap (ms); default 2 s doubling to 60 s, ±20 % (§5.4). */
  backoff?: { firstMs: number; maxMs: number };
  /** How long one poll waits (s; default 25). */
  pollWaitS?: number;
  /** How long a wrong invite code is answered after (ms; default 1000, §5.2). */
  wrongCodeDelayMs?: number;
}

/** A pal as operations answer it. */
export interface PalView {
  id: string;
  name: string;
  machine?: string;
  bio: string;
  mode: Mode;
  state: PalRow['state'];
  online: boolean;
  reachable: boolean;
  request?: string;
}

function palCard(card: Card, prior?: PalRow) {
  const machine = card.machine ?? prior?.machine;
  const oldDefault = machine?.split('.')[0]?.slice(0, LIMITS.name);
  const localName = prior ? prior.localName ?? (prior.name !== oldDefault && prior.name !== card.name) : false;
  return { name: localName && prior ? prior.name : card.name, localName, bio: card.bio, ...(machine ? { machine } : {}) };
}

/** A letter as operations answer it. */
export interface LetterView {
  id: string;
  pal: string;
  palName: string;
  dir: 'in' | 'out';
  kind: LetterKind;
  thread: string;
  subject: string;
  body: string;
  inReplyTo: string | null;
  state: LetterState;
  agent?: string;
  sentAt: number;
  at: number;
  draft?: string;
}

/** What waits for the owner (`aio mail wait`, `/mail`). */
export type WaitingItem =
  | GroupDraft
  | Invitation
  | { type: 'request'; request: string; pal: string; name: string; bio: string }
  | { type: 'draft'; id: string; pal: string; palName: string; thread: string; subject: string; draft: string; failed?: true }
  | { type: 'approval'; request: string; session: string; pal: string; letter: string | null; summary: string };

/** One event of the watch feed (`aio mail wait --follow`). */
export type WatchEvent = { seq: string; waits?: boolean } & (
  | GroupNotice
  | TurnNotice
  | { type: 'letter'; letter: LetterView }
  | { type: 'pal'; pal: PalView }
  | { type: 'approval'; request: string; session: string; pal: string; summary: string }
);

/** How long a pal counts as online after its last poll (§5.4). */
const ONLINE_MS = 40_000;
/** Pair requests waiting at once (§5.2). */
const MAX_WAITING = 20;
/** Events kept for `watch` replays. */
const FEED = 500;
/** The compositor's labels of a turn that ended without text: never a reply (§7.3). */
const STATUS_LABELS = new Set(['Done', 'Interrupted', 'Failed', 'Outcome unknown']);
/** The operationId of a request's own message from the compositor (`…:req:<id>`, `…:question:<id>[:closed]`). */
const REQUEST_PROMPT = /:(?:req|question):/;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jitter = (ms: number) => Math.round(ms * (0.8 + Math.random() * 0.4));

export class Mailbox implements MailboxCore {
  readonly store: MailboxStore;
  readonly groups: Groups;
  readonly groupTurns: GroupTurns;
  private readonly tokens: TokenFile;
  private readonly settings: MailboxSettings;
  private readonly account: string;
  private readonly now: () => number;
  private readonly backoff: { firstMs: number; maxMs: number };
  private readonly pollWaitS: number;
  private listener: MailboxListener | undefined;
  private mountedUrl: string | undefined;
  private port: number | undefined;
  private listenError: string | undefined;
  private running = false;
  private readonly agentFiles = new AgentFiles();
  private stopped = false;
  private readonly pollers = new Map<string, AbortController>();
  private readonly pushers = new Map<string, { running: boolean; again: boolean; delay: number; timer?: NodeJS.Timeout }>();
  private readonly waiters = new Map<string, () => void>();
  private readonly candidates = new Map<string, { text: string; cause?: { hop: number; chain: string }; n: number }>();
  /** Letters whose placing was refused, by `<pal>/<id>`: the timer of the next try. */
  private readonly placing = new Map<string, NodeJS.Timeout>();
  private readonly feed: WatchEvent[] = [];
  private seqN = 0;
  private readonly watchers = new Set<(e: WatchEvent) => void>();

  constructor(
    private readonly kernel: KernelContext,
    private readonly adapter: MailboxAdapter,
    private readonly o: MailboxOptions = {},
  ) {
    this.store = new MailboxStore(kernel.db);
    this.tokens = new TokenFile(adapter.stateDir);
    this.settings = adapter.settings;
    this.account = adapter.account;
    this.now = o.now ?? Date.now;
    this.groups = new Groups(kernel.db, this.store, this.settings.outbox, () => this.card(), this.now,
      pal => this.wake(pal), notice => {
        this.emit(notice, notice.type === 'group.invite');
        if (notice.type === 'group') this.groupTurns.discardOrphans(notice.group.id);
        if (notice.type === 'post') {
          try {
            this.groupTurns.route(notice.post);
          } catch (error) {
            kernel.log('warn', `mailbox: routing ${notice.post.id} failed: ${error}`);
          }
        }
      }, () => kernel.agents.names(), () => kernel.sessions.roles());
    this.groupTurns = new GroupTurns(kernel, this.groups, () => this.card().id,
      notice => this.emit(notice, notice.type === 'group.draft'), o.groupPrecheck);
    this.backoff = o.backoff ?? { firstMs: 2000, maxMs: 60_000 };
    this.pollWaitS = o.pollWaitS ?? 25;
  }

  // ---- lifecycle ----------------------------------------------------------------------------

  /** At the module's start: bind the channel; when the mailbox was on, listen and poll again; place what a crash left `received` (§8.4). */
  async start(): Promise<void> {
    this.adapter.bind(this);
    this.store.pruneLetters(this.now() - this.settings.keepDays * 86_400_000);
    this.groups.prune(this.now() - this.settings.keepDays * 86_400_000);
    for (const pal of this.store.pals()) {
      this.discardOrphans(pal);
      if (pal.state === 'request') this.announcePair(pal);
    }
    if (this.isOn()) {
      await this.on();
      this.groups.advertiseFiles();
    }
    restoreEach(
      this.store.lettersInPhase('received'),
      (l) => {
        restoreDetached('mailbox_letter', l.id, () => this.place(l.pal, l.id), {
          log: (lv, m) => this.kernel.log(lv, m),
        });
      },
      { kind: 'mailbox_letter', keyOf: (l) => l.id, log: (lv, m) => this.kernel.log(lv, m) },
    );
  }

  async stop(): Promise<void> {
    this.agentFiles.clear();
    this.stopped = true;
    this.adapter.bind(undefined);
    for (const ac of this.pollers.values()) ac.abort();
    this.pollers.clear();
    for (const p of this.pushers.values()) if (p.timer) clearTimeout(p.timer);
    for (const t of this.placing.values()) clearTimeout(t);
    this.placing.clear();
    for (const w of this.waiters.values()) w();
    this.waiters.clear();
    this.watchers.clear();
    await this.listener?.close();
    this.listener = undefined;
    this.mountedUrl = undefined;
    this.port = undefined;
    this.running = false;
  }

  /** The mailbox was turned on (first invite or join) and the config does not keep it off. */
  isOn(): boolean {
    return this.settings.enabled && this.store.me('enabled') === '1';
  }

  /** Turn it on at first use (§2.2): its id and card once, then the listener and the pollers. */
  async ensureOn(): Promise<void> {
    if (!this.settings.enabled) throw new MailError('off', 'the mailbox is off here (its channel entry says enabled: false)');
    if (this.store.me('enabled') !== '1') {
      if (!this.store.me('id')) this.store.setMe('id', mintMailboxId());
      this.store.setMe('enabled', '1');
      this.kernel.log('info', 'mailbox: turned on');
    }
    if (!this.running) await this.on();
  }

  private async on(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    const l = this.settings.listen;
    if (l !== false) {
      const listener = new MailboxListener({
        pair: (b) => this.pairIn(b),
        events: (t, b) => this.eventsIn(t, b),
        poll: (t, a) => this.pollIn(t, a),
      });
      if (this.kernel.http) {
        const handle = this.kernel.http.mount('mailbox', PREFIX, listener.mountHandler());
        if (handle) {
          listener.attachMount(handle);
          this.listener = listener;
          this.mountedUrl = handle.baseUrl;
          this.listenError = undefined;
          this.kernel.log('info', `mailbox: mounted on shared listener; links use ${this.publicUrl()}`);
        } else if (this.kernel.http.nonLocal) {
          // Non-local tenant with no shared mailbox mux on host: poll-only (zero bound ports, TN-3).
          this.listener = undefined;
          this.mountedUrl = undefined;
          this.listenError = undefined;
          this.kernel.log('info', 'mailbox: no shared mailbox listener on host; running poll-only');
        } else {
          await this.listenStandalone(listener, l);
        }
      } else {
        await this.listenStandalone(listener, l);
      }
    }
    // A new port or publicUrl reaches every pal without re-pairing (§3.2): pushed, or taken by their next poll.
    this.announceCard();
    this.expireOutbox();
    restoreEach(
      this.store.pals(),
      (p) => {
        if (p.state === 'asked' || p.state === 'approved') this.startPoller(p.id);
        this.kick(p.id);
      },
      { kind: 'mailbox_pal', keyOf: (p) => p.id, log: (lv, m) => this.kernel.log(lv, m) },
    );
  }

  // ---- this side ----------------------------------------------------------------------------

  private myId(): string {
    return this.store.me('id') ?? '';
  }

  card(): Card {
    const machine = hostname().slice(0, LIMITS.machine);
    const name = this.settings.name?.trim() || this.store.me('name') || this.store.me('ownerName') || machine.split('.')[0] || 'me';
    return { id: this.myId(), name: name.slice(0, LIMITS.name), machine, bio: this.settings.bio ?? this.store.me('bio') ?? '' };
  }

  setOwnerName(name: string): void {
    const display = name.trim().slice(0, LIMITS.name);
    if (!display || display === this.store.me('ownerName')) return;
    this.store.setMe('ownerName', display);
    this.announceCard();
  }

  private announceCard(): void {
    if (!this.running) return;
    const me = this.card();
    const addrs = this.addrs();
    const snapshot = JSON.stringify({ me, addrs });
    if (this.store.me('announcedCard') === snapshot) return;
    for (const pal of this.store.pals()) if (pal.state === 'approved') this.enqueue(pal.id, { type: 'pal', state: 'updated', me, addrs });
    this.store.setMe('announcedCard', snapshot);
  }

  private async listenStandalone(listener: MailboxListener, l: { host: string; port: number }): Promise<void> {
    this.listener = listener;
    try {
      this.port = await listener.listen(l.host, l.port);
      this.listenError = undefined;
      this.kernel.log('info', `mailbox: listening on ${l.host}:${this.port}; links use ${this.publicUrl()}`);
    } catch (e) {
      this.listener = undefined;
      this.listenError = (e as NodeJS.ErrnoException).code ?? (e as Error).message;
      this.kernel.log('warn', `mailbox: cannot listen on ${l.host}:${l.port} (${this.listenError}); letters arrive by polling only`);
    }
  }

  private publicUrl(): string | undefined {
    if (this.mountedUrl) return this.mountedUrl;
    if (this.settings.publicUrl) return this.settings.publicUrl;
    const l = this.settings.listen;
    if (l === false || this.port === undefined) return undefined;
    const host = l.host === '0.0.0.0' || l.host === '::' ? hostname() : l.host;
    return `http://${host.includes(':') ? `[${host}]` : host}:${this.port}`;
  }

  /** Where pals reach this side: none while it does not listen (they then only get polled). */
  private addrs(): string[] {
    const u = this.listener?.listening ? this.publicUrl() : undefined;
    return u ? [`http:${u}`] : [];
  }

  private inviteLink(): string | undefined {
    const code = this.store.me('code');
    const url = this.publicUrl();
    if (!code || !url || !this.listener?.listening) return undefined;
    return `${url}${PREFIX}/join#c=${code}&n=${encodeURIComponent(this.card().name)}`;
  }

  status(): unknown {
    const on = this.isOn();
    return {
      on,
      ...(on ? { listening: this.listener?.listening === true } : {}),
      ...(this.listenError !== undefined ? { listenError: this.listenError } : {}),
      ...(this.port !== undefined ? { port: this.port } : {}),
      ...(this.publicUrl() ? { url: this.publicUrl() } : {}),
      pals: this.store.pals().filter((p) => p.state === 'approved').length,
    };
  }

  // ---- operations (aio mail, module.connect) ------------------------------------------------

  async invite(reset: boolean): Promise<{ link: string; port?: number; url?: string }> {
    await this.ensureOn();
    if (reset || !this.store.me('code')) this.store.setMe('code', mintInviteCode());
    const link = this.inviteLink();
    if (!link) throw new MailError('not_listening', 'this side does not listen (listen: false, or its port could not be opened): others cannot join it; join theirs with aio mail join <link>');
    return { link, ...(this.port !== undefined ? { port: this.port } : {}), ...(this.publicUrl() ? { url: this.publicUrl()! } : {}) };
  }

  async join(link: string): Promise<{ request: string; pal: PalView }> {
    const inv = (() => {
      try {
        return parseInvite(link);
      } catch (e) {
        throw new MailError('bad_link', (e as Error).message);
      }
    })();
    await this.ensureOn();
    const mine = mintToken();
    let ans: PairAnswer;
    try {
      const raw = (await httpClient.pair(inv.base, { v: 1, code: inv.code, me: this.card(), addrs: this.addrs(), token: mine })) as Record<string, unknown>;
      if (typeof raw?.request !== 'string' || typeof raw.token !== 'string' || !/^mbx_[A-Za-z0-9_-]{20,}$/.test(raw.token)) throw new MailError('bad_answer', 'the other side answered something that is not a pair answer');
      ans = { v: 1, request: raw.request, token: raw.token, me: readCard(raw.me), addrs: readAddrs(raw.addrs), state: 'pending' };
    } catch (e) {
      if (e instanceof MailError) throw e;
      if (e instanceof PeerError) throw new MailError(e.code, e.status === 404 ? 'that invite is not valid any more (ask for a new link)' : e.status === 403 ? 'the other side does not take requests from this mailbox' : `the other side refused: ${e.message}`);
      throw new MailError('unreachable', `cannot reach ${inv.base}: ${(e as Error).message}`);
    }
    if (ans.me.id === this.myId()) throw new MailError('self', 'that is this mailbox\'s own link');
    const t = this.now();
    const prior = this.store.palsByMailbox(ans.me.id)[0];
    const id = prior?.id ?? palIdOf(ans.me.name, (x) => this.store.pal(x) !== undefined);
    const pal: PalRow = {
      id,
      mailboxId: ans.me.id,
      ...palCard(ans.me, prior),
      state: 'asked',
      mode: prior?.mode ?? this.settings.defaultMode,
      tokenHash: tokenHash(mine),
      addrs: [...new Set([`http:${inv.base}`, ...ans.addrs])],
      request: ans.request,
      reachable: true,
      lastPoll: prior?.lastPoll ?? null,
      createdAt: prior?.createdAt ?? t,
      updatedAt: t,
    };
    if (prior) this.groups.unpair(prior);
    this.tokens.set(id, ans.token);
    this.store.putPal(pal);
    this.startPoller(id);
    this.notifyPal(pal);
    return { request: ans.request, pal: this.view(pal) };
  }

  async approve(request: string, o: { mode?: string; name?: string }): Promise<{ pal: PalView }> {
    const pal = this.store.palByRequest(request);
    if (!pal || pal.state !== 'request') throw new MailError('unknown_request', `no pair request ${request} waits`);
    const mode = this.mode(o.mode) ?? pal.mode;
    const next: PalRow = { ...pal, state: 'approved', mode, ...(o.name ? { name: o.name.slice(0, LIMITS.name), localName: true } : {}), updatedAt: this.now() };
    this.store.putPal(next);
    this.enqueue(pal.id, { type: 'pal', state: 'approved', me: this.card(), addrs: this.addrs() });
    this.startPoller(pal.id);
    this.notifyPal(next);
    return { pal: this.view(next) };
  }

  async decline(request: string, block: boolean): Promise<Record<string, never>> {
    const pal = this.store.palByRequest(request);
    if (!pal || pal.state !== 'request') throw new MailError('unknown_request', `no pair request ${request} waits`);
    const next: PalRow = { ...pal, state: block ? 'blocked' : 'declined', updatedAt: this.now() };
    this.store.putPal(next);
    if (!block) this.enqueue(pal.id, { type: 'pal', state: 'declined', me: this.card(), addrs: this.addrs() });
    else {
      this.store.dropOutbox(pal.id);
      this.tokens.set(pal.id, undefined);
    }
    this.notifyPal(next);
    return {};
  }

  set(palId: string, o: { mode?: string; name?: string }): { pal: PalView } {
    const pal = this.palOf(palId);
    const mode = o.mode !== undefined ? this.mode(o.mode) : undefined;
    if (o.mode !== undefined && !mode) throw new MailError('bad_mode', `mode: ${MODES.join(', ')}`);
    const next: PalRow = { ...pal, ...(mode ? { mode } : {}), ...(o.name ? { name: o.name.slice(0, LIMITS.name), localName: true } : {}), updatedAt: this.now() };
    this.store.putPal(next);
    this.notifyPal(next);
    return { pal: this.view(next) };
  }

  remove(palId: string, block: boolean): Record<string, never> {
    const pal = this.palOf(palId);
    const token = this.tokens.get(pal.id);
    const base = this.baseOf(pal);
    const next: PalRow = { ...pal, state: block ? 'blocked' : 'removed', tokenHash: null, updatedAt: this.now() };
    this.groups.unpair(pal);
    this.store.putPal(next);
    this.store.dropOutbox(pal.id);
    this.stopPoller(pal.id);
    this.waiters.get(pal.id)?.();
    this.tokens.set(pal.id, undefined);
    this.discardOrphans(next);
    // Best effort: a later 401 tells them anyway (§3.3).
    if (token && base) void httpClient.push(base, token, [{ type: 'pal', state: 'removed', me: this.card(), addrs: this.addrs() }]).catch(() => undefined);
    this.notifyPal(next);
    return {};
  }

  name(name: string, bio?: string): { me: Card } {
    const n = name.trim();
    if (!n) throw new MailError('bad_name', 'a name, at most 40 characters');
    this.store.setMe('name', n.slice(0, LIMITS.name));
    if (bio !== undefined) this.store.setMe('bio', bio.slice(0, LIMITS.bio));
    // Pals get the change (§3.2); one that cannot be pushed to gets it on its next poll.
    this.announceCard();
    return { me: this.card() };
  }

  pals(): { me: Card & { on: boolean; url?: string }; pals: PalView[]; requests: PalView[]; invite?: string } {
    const all = this.store.pals();
    const link = this.inviteLink();
    const url = this.publicUrl();
    return {
      me: { ...this.card(), on: this.isOn(), ...(url && this.listener?.listening ? { url } : {}) },
      pals: all.filter((p) => p.state === 'approved' || p.state === 'asked').map((p) => this.view(p)),
      requests: all.filter((p) => p.state === 'request').map((p) => this.view(p)),
      ...(link ? { invite: link } : {}),
    };
  }

  threads(o: { pal?: string; before?: number; limit?: number }): { threads: { thread: string; pal: string; palName: string; kind: LetterKind; subject: string; state: LetterState; at: number; letters: number; waits: boolean }[]; more: boolean } {
    const names = new Map(this.store.pals().map((p) => [p.id, p.name]));
    const by = new Map<string, LetterRow[]>();
    for (const l of this.store.letters()) {
      if (o.pal && l.pal !== o.pal) continue;
      const k = `${l.pal}\0${l.thread}`;
      by.set(k, [...(by.get(k) ?? []), l]);
    }
    const rows = [...by.values()]
      .map((ls) => {
        const last = ls[ls.length - 1]!;
        const first = ls[0]!;
        return { thread: first.thread, pal: first.pal, palName: names.get(first.pal) ?? first.pal, kind: first.kind, subject: first.subject, state: last.state, at: last.at, letters: ls.length, waits: ls.some((l) => l.dir === 'in' && (l.state === 'draft' || l.state === 'failed') && l.draft !== null) };
      })
      .filter((t) => o.before === undefined || t.at < o.before)
      .sort((a, b) => b.at - a.at);
    const limit = Math.max(1, Math.min(o.limit ?? 50, 200));
    return { threads: rows.slice(0, limit), more: rows.length > limit };
  }

  history(o: { thread: string; pal?: string; before?: number; limit?: number }): { letters: LetterView[]; more: boolean } {
    let rows: LetterRow[];
    if (LETTER_ID.test(o.thread)) {
      const l = this.oneLetter(o.thread, o.pal);
      rows = this.store.letters().filter((x) => x.pal === l.pal && x.thread === l.thread);
    } else rows = this.store.letters().filter((x) => x.thread === o.thread && (o.pal === undefined || x.pal === o.pal));
    if (!rows.length) throw new MailError('unknown_thread', `no thread ${o.thread}`);
    rows = rows.filter((x) => o.before === undefined || x.at < o.before);
    const limit = Math.max(1, Math.min(o.limit ?? 100, 500));
    return { letters: rows.slice(-limit).map((l) => this.letterView(l)), more: rows.length > limit };
  }

  /** A letter the owner writes (`aio mail send`): hop 1 of a new chain, one copy per pal, once per `id` (§4.2). */
  async send(o: { id?: string; to: string[]; kind: string; subject: string; body: string; thread?: string }): Promise<{ letters: { id: string; to: string; state: LetterState }[] }> {
    if (!this.isOn()) throw new MailError('off', 'no pals yet: aio mail invite, or aio mail join <link>');
    const kind = o.kind as LetterKind;
    if (!['ask', 'task', 'note'].includes(kind)) throw new MailError('bad_kind', 'kind: ask, task or note');
    if (!o.subject.trim() || o.subject.length > LIMITS.subject) throw new MailError('bad_subject', `a subject, at most ${LIMITS.subject} characters`);
    if (Buffer.byteLength(o.body) > LIMITS.body) throw new MailError('too_large', `the body is at most ${LIMITS.body} bytes`);
    if (o.thread !== undefined && !THREAD.test(o.thread)) throw new MailError('bad_thread', 'thread: lower-case letters, digits, - and _, at most 64');
    const id = o.id ?? mintLetterId();
    if (!LETTER_ID.test(id)) throw new MailError('bad_id', 'id: lt_ and 26 base32 characters');
    const to = [...new Set(o.to)];
    if (!to.length) throw new MailError('no_recipient', 'to whom: a pal (aio mail pals)');
    const pals = to.map((p) => this.palOf(p));
    for (const p of pals) if (p.state !== 'approved') throw new MailError('not_approved', `${p.id} has not approved the pairing yet`);
    const thread = o.thread ?? threadOf(o.subject);
    const chain = mintChain();
    const out: { id: string; to: string; state: LetterState }[] = [];
    for (const p of pals) {
      const prior = this.store.letter(p.id, id, 'out');
      if (prior) {
        out.push({ id, to: p.id, state: prior.state });
        continue;
      }
      const row = this.outRow(p.id, { id, kind, thread, inReplyTo: null, subject: o.subject.trim(), body: o.body, hop: 1, chain, agent: null });
      this.queueLetter(row);
      out.push({ id, to: p.id, state: 'queued' });
    }
    return { letters: out };
  }

  /**
   * The owner decides about a letter (§10.2, §11.1): `send` a draft (its text, or `text` the owner
   * edited), or answer a letter oneself with `text`; `discard` a draft. `answer`, `show`, `ignore`
   * and `always` act on held letters (the `confirm` mode, increment 3).
   */
  decide(id: string, action: string, text?: string, pal?: string): { state: LetterState } {
    if (id.startsWith('gd_')) return this.groupTurns.decide(id, action, text);
    const row = this.oneLetter(id, pal, 'in');
    // A reply `answer` mode could not send (the pal's outbox was full) waits like a draft.
    const drafted = (row.state === 'draft' || row.state === 'failed') && row.draft !== null;
    switch (action) {
      case 'send': {
        if (drafted && row.draft) {
          this.sendReply(row, text ?? row.draft.text, { hop: row.draft.hop, chain: row.draft.chain });
          return { state: 'answered' };
        }
        if (row.state === 'answered') throw new MailError('already_decided', `${id} is answered already`);
        if (row.kind !== 'ask' && row.kind !== 'task') throw new MailError('not_answerable', `${id} is a ${row.kind}: write a new letter with aio mail send`);
        if (!text?.trim()) throw new MailError('no_text', `${id} has no draft: give the answer's text`);
        // The owner's own words: hop 1 of a new chain.
        this.sendReply(row, text, { hop: 1, chain: mintChain() });
        return { state: 'answered' };
      }
      case 'discard': {
        if (!drafted) throw new MailError('already_decided', `${id} has no draft waiting (${row.state})`);
        this.discardDraft(row);
        this.tellState(row.pal, row.id, 'ignored');
        return { state: 'ignored' };
      }
      case 'answer':
      case 'show':
      case 'ignore':
      case 'always':
        throw new MailError('not_held', `${id} is not held (${row.state}); held letters come with the confirm mode`);
      default:
        throw new MailError('bad_action', 'action: send, discard (drafts); answer, show, ignore, always (held letters)');
    }
  }

  /**
   * The letter `id` (one that came in, with `dir`), of `pal` when given. Ids are unique per pal
   * only (a pal may reuse another's, IN-5): an id two pals hold is refused without `pal`.
   */
  private oneLetter(id: string, pal?: string, dir?: 'in' | 'out'): LetterRow {
    const rows = this.store.lettersById(id).filter((l) => (dir === undefined || l.dir === dir) && (pal === undefined || l.pal === pal));
    if (!rows.length) throw new MailError('unknown_letter', `no letter ${id}${dir === 'in' ? ' came in' : ''}${pal !== undefined ? ` from ${pal}` : ''}`);
    const pals = [...new Set(rows.map((l) => l.pal))];
    if (pals.length > 1) throw new MailError('ambiguous', `${pals.length} pals have a letter ${id} (${pals.join(', ')}): say which with --pal <pal>`);
    return rows[0]!;
  }

  /** What waits for the owner now, and the feed position to watch from (`aio mail wait`). */
  waiting(): { items: WaitingItem[]; seq: string } {
    const items: WaitingItem[] = [...this.groups.list().invites, ...this.groupTurns.drafts()];
    const names = new Map(this.store.pals().map((p) => [p.id, p.name]));
    for (const p of this.store.pals()) if (p.state === 'request' && p.request) items.push({ type: 'request', request: p.request, pal: p.id, name: p.name, bio: p.bio });
    for (const l of this.store.letters()) if (l.dir === 'in' && (l.state === 'draft' || l.state === 'failed') && l.draft) items.push({ type: 'draft', id: l.id, pal: l.pal, palName: names.get(l.pal) ?? l.pal, thread: l.thread, subject: l.subject, draft: l.draft.text, ...(l.state === 'failed' ? { failed: true as const } : {}) });
    for (const a of this.openApprovals()) items.push({ type: 'approval', request: a.requestId, session: a.session, pal: a.pal, letter: a.letter, summary: a.summary });
    return { items, seq: `w_${this.seqN}` };
  }

  /** The feed's position now (`w_<n>`). */
  feedHead(): string {
    return `w_${this.seqN}`;
  }

  /** Hear the feed after `after` (`w_<n>`; default now): the events kept since, then each new one. Returns the unsubscribe. */
  watch(after: string | undefined, fn: (e: WatchEvent) => void): () => void {
    const from = after && /^w_\d+$/.test(after) ? Number(after.slice(2)) : this.seqN;
    for (const e of this.feed) if (Number(e.seq.slice(2)) > from) fn(e);
    this.watchers.add(fn);
    return () => this.watchers.delete(fn);
  }

  // ---- the channel's send: candidates (§7.3) -------------------------------------------------

  candidate(route: ReplyRoute, msg: RenderedMessage, op: SendOp): SendResult {
    // A system notice (a rejected input, a status line without an agent): nothing goes to a pal.
    if (op.as === undefined) throw new MailboxSendRefused('the mailbox carries no notices; nothing was sent');
    // A request's prompt (the compositor sends `…:req:<request>` on a route that cannot edit, `…:question:<request>`
    // for a question) asks people; it is no answer: never a candidate, and nothing goes to a pal.
    if (REQUEST_PROMPT.test(op.operationId)) return {};
    const id = route.replyToMessageId;
    const row = id ? this.store.letter(route.conversationId, id, 'in') : undefined;
    if (!row || row.state !== 'answering') throw new MailboxSendRefused('a mailbox route takes only the answer to the letter being answered; to write a letter use mailbox_send or aio mail send');
    const key = `${row.pal}/${row.id}`;
    const n = (this.candidates.get(key)?.n ?? 0) + 1;
    this.candidates.set(key, { text: msg.text, ...(op.cause ? { cause: op.cause } : {}), n });
    return { providerMessageId: `out/${row.pal}/${row.id}/${n}` };
  }

  // ---- hooks ----------------------------------------------------------------------------------

  /**
   * `onUndispatched`: place a letter this channel emitted (§7.2): its pal's session, or as context.
   * A refused placing (the lane cannot take it now, its harness does not start, its executor is
   * away) leaves the letter `received` and is tried again with backoff, the same item each time (one
   * input id: the lane's duplicate if an earlier try got through), and at the next start.
   */
  async undispatched(a: { env: InboundEnvelope; origin: Origin; input: InputRecord }): Promise<void> {
    const { env, input } = a;
    if (env.channel !== MAILBOX || env.account !== this.account) return;
    const m = /^in\/([a-z0-9-]+)\/(lt_[a-z2-7]{26})$/.exec(env.id);
    if (!m) return;
    const row = this.store.letter(m[1]!, m[2]!, 'in');
    if (!row || row.phase !== 'received') return;
    const item: InboundItem = { cursor: 0, channelRef: input.channelRef ?? `channel:${MAILBOX}/${env.id}`, account: env.account, bindingId: 'mailbox', input, envelope: env, receivedAt: this.now() };
    await this.redispatch(row.pal, row.id, item, 0);
  }

  private async redispatch(pal: string, id: string, item: InboundItem, attempt: number): Promise<void> {
    const key = `${pal}/${id}`;
    this.placing.delete(key);
    const row = this.store.letter(pal, id, 'in');
    if (this.stopped || !row || row.phase !== 'received') return;
    const dispatch = item.envelope.admission === 'dispatch';
    const session = dispatch ? `mailbox:${row.pal}` : this.homeSession(row.pal);
    let r: Awaited<ReturnType<KernelContext['redispatch']>>;
    try {
      r = await this.kernel.redispatch(item, { by: 'mailbox', session: { key: session }, ...(this.settings.agent ? { agent: this.settings.agent } : {}), on: dispatch ? 'dispatch' : 'context' });
    } catch (e) {
      r = { ok: false, code: 'error', message: (e as Error)?.message ?? String(e) };
    }
    if (!r.ok) {
      const delay = Math.min(this.backoff.firstMs * 2 ** Math.min(attempt, 20), this.backoff.maxMs);
      // Said once, then every tenth try: a refusal that lasts (an agent that cannot start) would fill the log.
      if (attempt % 10 === 0) this.kernel.log('warn', `mailbox: letter ${row.id} from ${row.pal} not placed: ${r.code}: ${r.message}; trying again in ${Math.round(delay / 1000)} s`);
      const t = setTimeout(() => void this.redispatch(pal, id, item, attempt + 1), delay);
      t.unref?.();
      this.placing.set(key, t);
      return;
    }
    // The lane's loop guard may keep a letter as context (IN-8): then no turn answers it.
    const kept = dispatch && this.admittedAs(r.sessionKey, r.inputId) === 'observe_only';
    const state: LetterState = dispatch && !kept ? 'answering' : 'context';
    this.setLetter(row, { phase: 'placed', state, inputId: r.inputId, session: r.sessionKey });
    this.tellState(row.pal, row.id, state);
  }

  /**
   * `onTurnCompleted` (§7.3): for each letter the turn consumed, the one reply. A completed turn's
   * answer is its final text (else its newest candidate); `answer` sends it, `draft` keeps it for
   * the owner. A turn that did not complete, or completed without text, sends nothing: `failed`.
   */
  turnCompleted(a: { sessionKey: string; turnId: string; status: string }): void {
    this.agentFiles.clear(a.sessionKey, a.turnId);
    const open = this.store.lettersOf(a.sessionKey, 'answering');
    const groupActive = this.groupTurns.active(a.sessionKey);
    if (!open.length && !groupActive) return;
    const head = this.kernel.head(a.sessionKey);
    const evs = this.kernel.events(a.sessionKey, Math.max(0, head - 2000));
    const started = evs.find((e) => e.body.t === 'turn.started' && e.body.turnId === a.turnId)?.body as BodyOf<'turn.started'> | undefined;
    const consumed = new Set([...(started?.inputIds ?? []), ...evs.flatMap((e) => (e.body.t === 'input.consumed' && e.body.turnId === a.turnId ? e.body.inputIds : []))]);
    if (groupActive) {
      const observed = new Set(evs.flatMap(({ body }) => body.t === 'input.admitted' && body.disposition === 'observe_only' ? [body.inputId] : []));
      this.groupTurns.complete(a.sessionKey, consumed, started && a.status === 'completed' ? finalText(evs, a.turnId) : undefined, observed);
    }
    const taken = open.filter((l) => l.inputId !== null && consumed.has(l.inputId));
    if (!taken.length) return;
    const cands = taken.map((l) => this.candidates.get(`${l.pal}/${l.id}`)).filter((c): c is NonNullable<typeof c> => c !== undefined);
    for (const l of taken) this.candidates.delete(`${l.pal}/${l.id}`);
    const text = a.status === 'completed' ? (finalText(evs, a.turnId) ?? newestCandidate(cands)) : undefined;
    const cause = cands.find((c) => c.cause)?.cause ?? this.kernel.causeOf(a.sessionKey, a.turnId) ?? { hop: 1, chain: mintChain() };
    for (const l of taken) {
      if (this.store.pal(l.pal)?.state !== 'approved') {
        this.discardDraft(l);
        continue;
      }
      if (!text) {
        this.setLetter(l, { state: 'failed' });
        this.tellState(l.pal, l.id, 'failed');
        continue;
      }
      if ((l.mode ?? 'draft') === 'answer') {
        try {
          this.sendReply(l, text, cause, this.agentName(a.sessionKey));
        } catch (e) {
          this.kernel.log('warn', `mailbox: the reply to ${l.pal}'s letter ${l.id} was not sent: ${(e as Error).message}`);
          // It waits for the owner like a draft: aio mail wait lists it, aio mail reply --send tries again.
          this.setLetter(l, { state: 'failed', draft: { text, hop: cause.hop, chain: cause.chain } }, true);
        }
      } else {
        this.setLetter(l, { state: 'draft', draft: { text, hop: cause.hop, chain: cause.chain } }, true);
        this.tellState(l.pal, l.id, 'draft');
      }
    }
  }

  /**
   * `resolver` (§7.6): a turn a letter started has no person; its requests are asked of the owner,
   * in the owner's chat when one is known, else left open in the pal's session for `aio attach`.
   * The request is listed by `aio mail wait` until the log says it was resolved.
   */
  resolver(ctx: TurnContext, req?: BodyOf<'request.opened'>): Resolver | undefined {
    if (ctx.run.profile === 'bypass' || ctx.live) return undefined;
    const letters = ctx.inputs.filter((i) => i.origin.adapter === MAILBOX && i.channelContext.context !== true);
    if (!letters.length || ctx.inputs.some((i) => (i.origin.principal?.labels ?? []).includes('owner'))) return undefined;
    const owners = this.kernel.owner().principals;
    const to = this.kernel.ownerRoute();
    if (req?.requestId) {
      const first = letters[0]!;
      const pal = typeof first.channelContext.senderId === 'string' ? first.channelContext.senderId : '';
      this.store.addApproval({ requestId: req.requestId, session: ctx.sessionKey, pal, letter: typeof first.channelContext.letter === 'string' ? first.channelContext.letter : null, summary: req.title, at: this.now() });
      this.emit({ type: 'approval', request: req.requestId, session: ctx.sessionKey, pal, summary: req.title }, true);
    }
    return { kind: 'human', principals: owners, routes: to ? [routeKey(to)] : [] };
  }

  // ---- agent tools (§7.4; increment 4a: an owner turn writes, a letter's turn reads its own pal) --

  /**
   * Who a turn may see through the tools: every pal in a turn the owner started (every input the
   * owner's); in a letter's turn only the pals whose letters are among its inputs; nobody otherwise.
   */
  private toolScope(turn: TurnContext | undefined): { all: true } | { all: false; pals: Set<string> } {
    if (turn && isOwnerTurn(turn)) return { all: true };
    const pals = new Set<string>();
    if (turn?.inputs.some(input => input.origin.adapter === MAILBOX && input.channelContext.group)) return { all: false, pals };
    for (const i of turn?.inputs ?? []) {
      if (i.origin.adapter === MAILBOX && typeof i.channelContext.senderId === 'string') pals.add(i.channelContext.senderId);
    }
    return { all: false, pals };
  }

  /** `mailbox_pals`: the approved pals the turn may see. */
  toolPals(turn: TurnContext | undefined): { pals: { id: string; name: string; bio: string; mode: Mode; online: boolean }[]; members?: Member[]; note?: string } {
    const group = this.groupTurns.scope(turn);
    if (group) return { pals: [], members: this.groups.local(group)?.group.members ?? [] };
    if (!this.isOn()) return { pals: [], note: 'no pals yet: your owner pairs with someone first (aio mail invite, or aio mail join <link>)' };
    const scope = this.toolScope(turn);
    const pals = this.store
      .pals()
      .filter((p) => p.state === 'approved' && (scope.all || scope.pals.has(p.id)))
      .map((p) => {
        const v = this.view(p);
        return { id: v.id, name: v.name, bio: v.bio, mode: v.mode, online: v.online };
      });
    return scope.all ? { pals } : { pals, note: 'only the pal whose letter this turn answers: a turn your owner did not start sees no other pal' };
  }

  toolFile(turn: TurnContext | undefined, a: { post: string; mode: 'text' | 'base64' | 'download'; offset?: number }) {
    const group = turn && this.groupTurns.fileScope(turn);
    if (!turn || !group || !LETTER_ID.test(a.post)) throw new MailToolError('attachment unavailable in this group turn');
    const offset = a.offset ?? 0;
    try {
      const file = this.groups.postedFile(group, a.post);
      if (!Number.isSafeInteger(offset) || offset < 0 || offset >= file.size) throw new MailToolError('invalid byte offset');
      const part = (i: number) => Buffer.from(this.groups.readFile(group, a.post, i).data, 'base64');
      const meta = { name: file.name, size: file.size, mime: file.mime, sha256: file.sha256, untrusted: true };
      if (a.mode === 'download') {
        if (offset) throw new MailToolError('download starts at zero');
        const bytes = Buffer.concat(Array.from({ length: Math.ceil(file.size / PART) }, (_, i) => part(i)));
        if (bytes.length !== file.size || createHash('sha256').update(bytes).digest('hex') !== file.sha256) throw new MailToolError('attachment integrity check failed');
        return { ...meta, hostPath: this.agentFiles.save(turn.sessionKey, turn.turnId, a.post, file, bytes) };
      }
      if (a.mode !== 'text' && a.mode !== 'base64') throw new MailToolError('invalid attachment mode');
      const end = Math.min(offset + 6144, file.size);
      const start = Math.floor(offset / PART);
      const chunks = [part(start)];
      if (end > (start + 1) * PART) chunks.push(part(start + 1));
      const bytes = Buffer.concat(chunks).subarray(offset % PART, offset % PART + end - offset);
      let next = end;
      if (a.mode === 'base64') return { ...meta, base64: bytes.toString('base64'), next: next < file.size ? next : null };
      // Do not split a UTF-8 character across pages.
      const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
      let text: string;
      try {
        text = decoder.decode(bytes, { stream: end < file.size });
        next = offset + Buffer.byteLength(text);
      } catch { throw new MailToolError('invalid UTF-8; use base64 or download'); }
      return { ...meta, text, next: next < file.size ? next : null };
    } catch (error) {
      if (error instanceof MailToolError) throw error;
      throw new MailToolError('attachment unavailable in this group turn');
    }
  }

  /** `mailbox_thread`: a thread's letters, within the turn's scope. */
  toolThread(turn: TurnContext | undefined, a: { thread: string; pal?: string; before?: number; limit?: number }): { letters: LetterView[]; more: boolean; posts?: Post[] } {
    const group = this.groupTurns.scope(turn);
    if (group) {
      if (a.thread !== `group:${group}` || a.pal) throw new MailToolError('only this group thread is available');
      const { posts } = this.groups.history(group, a.before, a.limit);
      return { letters: [], posts, more: (posts[0]?.seq ?? 0) > 1 };
    }
    const scope = this.toolScope(turn);
    if (!scope.all && !scope.pals.size) throw new MailToolError('a turn your owner did not start reads no letters (only a letter\'s own turn reads its pal\'s thread)');
    let got: { letters: LetterView[]; more: boolean };
    try {
      got = this.history({ thread: a.thread, ...(a.pal ? { pal: a.pal } : {}), ...(a.before !== undefined ? { before: a.before } : {}), ...(a.limit !== undefined ? { limit: a.limit } : {}) });
    } catch (e) {
      if (e instanceof MailError) throw new MailToolError(e.message);
      throw e;
    }
    if (scope.all) return got;
    const letters = got.letters.filter((l) => scope.pals.has(l.pal));
    if (!letters.length) throw new MailToolError(`no thread ${a.thread} with the pal whose letter this turn answers`);
    return { letters, more: got.more };
  }

  /**
   * `mailbox_send`: a new letter written by the agent of a turn the owner started (§7.4, §8.2: any
   * other turn writes no new letter here; a letter's own reply is that turn's final answer). Each copy
   * passes the outbound check (DL-6) first. Once per call: the letter id comes from the call's
   * `operationId`, so a retried call answers what the first did.
   */
  async toolSend(call: { sessionKey: string; turn?: TurnContext; operationId?: string; args: { to: string | string[]; kind?: string; subject: string; body: string; thread?: string } }): Promise<{ letters: { id: string; to: string; state: LetterState | 'denied' | 'held' }[] }> {
    const turn = call.turn;
    if (!turn) throw new MailToolError('mailbox_send works only while a turn runs');
    if (!isOwnerTurn(turn)) {
      throw new MailToolError(
        "only a turn your owner started may write a new letter. In a letter's turn your final answer is the reply to that letter; for anything else, tell your owner what you would write and to whom",
      );
    }
    if (!this.isOn()) throw new MailToolError('no pals yet: your owner pairs with someone first (aio mail invite, or aio mail join <link>)');
    const a = call.args;
    const kind = (a.kind ?? 'ask') as LetterKind;
    if (!['ask', 'task', 'note'].includes(kind)) throw new MailToolError('kind: ask, task or note');
    const subject = a.subject.trim();
    if (!subject || subject.length > LIMITS.subject) throw new MailToolError(`a subject, at most ${LIMITS.subject} characters`);
    if (Buffer.byteLength(a.body) > LIMITS.body) throw new MailToolError(`the body is at most ${LIMITS.body} bytes`);
    if (a.thread !== undefined && !THREAD.test(a.thread)) throw new MailToolError('thread: lower-case letters, digits, - and _, at most 64');
    const to = [...new Set(Array.isArray(a.to) ? a.to : [a.to])];
    if (!to.length) throw new MailToolError('to whom: a pal id from mailbox_pals');
    const pals = to.map((id) => {
      const p = this.store.pal(id);
      if (!p || p.state !== 'approved') throw new MailToolError(`no pal ${id} (mailbox_pals lists them)`);
      return p;
    });
    const seed = call.operationId ?? `${turn.sessionKey}/${turn.turnId}/${mintChain()}`;
    const id = letterIdOf(`tool:${seed}`);
    const thread = a.thread ?? threadOf(subject);
    const cause = this.kernel.causeOf(turn.sessionKey, turn.turnId) ?? { hop: 1, chain: mintChain() };
    const agent = this.agentName(turn.sessionKey) ?? null;
    const out: { id: string; to: string; state: LetterState | 'denied' | 'held' }[] = [];
    for (const p of pals) {
      const prior = this.store.letter(p.id, id, 'out');
      if (prior) {
        out.push({ id, to: p.id, state: prior.state });
        continue;
      }
      const route: ReplyRoute = { channel: MAILBOX, account: this.account, conversationId: p.id, threadId: thread };
      let verdict: 'allow' | 'deny' | { hold: true; reason?: string };
      try {
        verdict = await this.kernel.outbound(turn, route, { text: `${subject}\n\n${a.body}` });
      } catch {
        verdict = 'deny';
      }
      if (typeof verdict === 'object') {
        this.kernel.hold(route, { operationId: `${seed}:${p.id}`, sessionKey: turn.sessionKey, ...(verdict.reason !== undefined ? { reason: verdict.reason } : {}) });
        out.push({ id, to: p.id, state: 'held' });
        continue;
      }
      if (verdict !== 'allow') {
        this.kernel.log('warn', `mailbox: a letter to ${p.id} from ${turn.sessionKey} was denied by the outbound policy`);
        out.push({ id, to: p.id, state: 'denied' });
        continue;
      }
      const row = { ...this.outRow(p.id, { id, kind, thread, inReplyTo: null, subject, body: a.body, hop: cause.hop, chain: cause.chain, agent }), session: turn.sessionKey };
      try {
        this.queueLetter(row);
      } catch (e) {
        if (e instanceof MailError) throw new MailToolError(e.message);
        throw e;
      }
      out.push({ id, to: p.id, state: 'queued' });
    }
    return { letters: out };
  }

  // ---- transport: the listener's side ---------------------------------------------------------

  async pairIn(raw: unknown): Promise<{ status: number; body: unknown }> {
    if (!this.isOn()) throw new WireError(404, 'not_found', 'no mailbox here');
    const b = (raw ?? {}) as Record<string, unknown>;
    if (b.v !== 1 || typeof b.code !== 'string' || typeof b.token !== 'string' || !/^mbx_[A-Za-z0-9_-]{20,}$/.test(b.token)) throw new WireError(400, 'bad_request', 'pair: { v: 1, code, me, addrs, token }');
    const card = readCard(b.me);
    const code = this.store.me('code');
    if (!code || b.code !== code) {
      await sleep(this.o.wrongCodeDelayMs ?? 1000);
      throw new WireError(404, 'unknown_code', 'no such invite');
    }
    if (card.id === this.myId()) throw new WireError(400, 'self', 'that is this mailbox');
    const prior = this.store.palsByMailbox(card.id);
    if (prior.some((p) => p.state === 'blocked')) throw new WireError(403, 'blocked', 'this mailbox does not take requests from you');
    const replacing = prior.find((p) => p.state === 'request');
    if (!replacing && this.store.pals().filter((p) => p.state === 'request').length >= MAX_WAITING) throw new WireError(429, 'too_many', 'too many pair requests wait; try later');
    const t = this.now();
    const theirs = mintToken();
    const base = prior[0];
    const pal: PalRow = {
      id: base?.id ?? palIdOf(card.name, (x) => this.store.pal(x) !== undefined),
      mailboxId: card.id,
      ...palCard(card, base),
      state: 'request',
      mode: base?.mode ?? this.settings.defaultMode,
      tokenHash: tokenHash(theirs),
      addrs: readAddrs(b.addrs),
      request: mintRequestId(),
      reachable: false,
      lastPoll: null,
      createdAt: base?.createdAt ?? t,
      updatedAt: t,
    };
    if (base) this.groups.unpair(base);
    this.tokens.set(pal.id, b.token);
    this.store.putPal(pal);
    this.store.dropOutbox(pal.id);
    this.stopPoller(pal.id);
    this.notifyPal(pal, true);
    this.announcePair(pal);
    const answer: PairAnswer = { v: 1, request: pal.request!, token: theirs, me: this.card(), addrs: this.addrs(), state: 'pending' };
    return { status: 202, body: answer };
  }

  async eventsIn(token: string, raw: unknown): Promise<{ status: number; body: unknown }> {
    const pal = this.auth(token);
    if (!pal) throw new WireError(401, 'unauthorized', 'unknown or removed token');
    const events = (raw as { events?: unknown } | undefined)?.events;
    if (!Array.isArray(events) || events.length > 50) throw new WireError(400, 'bad_request', '{ events: [...] }, at most 50');
    const results: unknown[] = [];
    for (const e of events) {
      try {
        results.push(await this.ingest(pal.id, readEvent(e, this.now())));
      } catch (err) {
        const w = err instanceof WireError ? err : new WireError(503, 'unavailable', 'not taken now; try again');
        results.push({ error: { code: w.code, message: w.message, status: w.status } });
      }
    }
    return { status: 200, body: { results } };
  }

  async pollIn(token: string, a: { wait: number; acks: string[]; signal: AbortSignal }): Promise<{ status: number; body: unknown }> {
    let pal = this.auth(token);
    if (!pal) throw new WireError(401, 'unauthorized', 'unknown or removed token');
    for (const ack of a.acks) this.acked(pal.id, Number(ack.slice(3)));
    this.store.putPal({ ...pal, lastPoll: this.now() });
    // A new poll with the same token replaces the old one.
    this.waiters.get(pal.id)?.();
    let batch = this.pollable(pal);
    if (!batch.events.length && a.wait > 0 && !this.stopped) {
      const id = pal.id;
      let done: () => void = () => {};
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => done(), a.wait * 1000);
        done = () => {
          clearTimeout(timer);
          resolve();
        };
        this.waiters.set(id, done);
        a.signal.addEventListener('abort', done, { once: true });
      });
      // Only our own waiter: a newer poll has put its own in its place.
      if (this.waiters.get(id) === done) this.waiters.delete(id);
      pal = this.store.pal(id);
      if (!pal || !this.auth(token)) throw new WireError(401, 'unauthorized', 'unknown or removed token');
      batch = this.pollable(pal);
    }
    return { status: 200, body: batch };
  }

  /** The pal a token is, as far as it may still act; undefined: 401. */
  private auth(token: string): PalRow | undefined {
    const pal = this.store.palByToken(tokenHash(token));
    if (!pal) return undefined;
    if (pal.state === 'removed' || pal.state === 'blocked') return undefined;
    // A declined request's token only fetches the answer.
    if (pal.state === 'declined' && !this.store.outboxSize(pal.id).events) return undefined;
    return pal;
  }

  /** What a pal's poll may take now: a pending pal only `pal` events (§5.4). */
  private pollable(pal: PalRow): { events: unknown[]; more: boolean } {
    const rows = this.store.outbox(pal.id, 200).filter((r) => pal.state === 'approved' || r.event.type === 'pal');
    return { events: rows.slice(0, LIMITS.pollBatch).map((r) => ({ seq: `ev_${r.seq}`, ...this.groups.outbound(r.event) })), more: rows.length > LIMITS.pollBatch };
  }

  /** An event of `pal`'s outbox reached it (an ack, a push answered): gone from the outbox; a letter is `delivered`. */
  private acked(pal: string, seq: number, failed = false): void {
    const row = this.store.outboxRow(pal, seq);
    if (!row || !this.store.dequeue(pal, seq)) return;
    if (row.event.type !== 'letter') return;
    const l = this.store.letter(pal, row.event.letter.id, 'out');
    if (l && (l.state === 'queued' || failed)) this.setLetter(l, { state: failed ? 'failed' : 'delivered' });
  }

  /** One event from a pal (pushed, or taken by a poll); answered only once its effect is committed. */
  private async ingest(palId: string, ev: MailEvent): Promise<unknown> {
    const pal = this.store.pal(palId);
    if (!pal) throw new WireError(401, 'unauthorized', 'unknown pal');
    switch (ev.type) {
      case 'group':
        if (pal.state !== 'approved') throw new WireError(403, 'pending', 'the pairing is not approved yet');
        return this.groups.receive(pal, ev);
      case 'letter': {
        if (pal.state !== 'approved') throw new WireError(403, 'pending', 'the pairing is not approved yet');
        return this.receive(pal, ev.letter);
      }
      case 'state': {
        const l = this.store.letter(pal.id, ev.id, 'out');
        if (l && l.state !== ev.state) this.setLetter(l, { state: ev.state });
        return { ok: true };
      }
      case 'pal': {
        if (ev.me.id !== pal.mailboxId) throw new WireError(400, 'bad_event', 'not this pal\'s card');
        const base = { ...pal, ...palCard(ev.me, pal), ...(ev.addrs.length ? { addrs: ev.addrs } : {}), updatedAt: this.now() };
        let next: PalRow = base;
        if (ev.state === 'approved' && (pal.state === 'asked' || pal.state === 'approved')) next = { ...base, state: 'approved' };
        else if (ev.state === 'declined' && pal.state === 'asked') next = { ...base, state: 'declined' };
        else if (ev.state === 'removed') next = { ...base, state: 'removed' };
        this.store.putPal(next);
        if (next.state === 'declined' || next.state === 'removed') {
          this.groups.unpair(pal);
          this.discardOrphans(next);
          this.stopPoller(pal.id);
          this.store.dropOutbox(pal.id);
          this.tokens.set(pal.id, undefined);
        } else if (ev.addrs.length && JSON.stringify(ev.addrs) !== JSON.stringify(pal.addrs)) {
          // New addresses: polls and pushes move there (§3.2).
          this.stopPoller(pal.id);
          this.startPoller(pal.id);
          this.kick(pal.id);
        }
        this.notifyPal(next);
        return { ok: true };
      }
    }
  }

  /** A letter from an approved pal (§8.4 step 1): `duplicate` when the store has it, else committed `received`, then placed. */
  private receive(pal: PalRow, letter: Letter): { state: 'delivered' | 'duplicate' } {
    if (this.store.letter(pal.id, letter.id, 'in')) return { state: 'duplicate' };
    const t = this.now();
    const row: LetterRow = {
      pal: pal.id,
      id: letter.id,
      dir: 'in',
      kind: letter.kind,
      thread: letter.thread,
      subject: letter.subject,
      body: letter.body,
      inReplyTo: letter.inReplyTo,
      hop: letter.hop,
      chain: letter.chain,
      sentAt: letter.sentAt,
      agent: letter.agent ?? null,
      phase: 'received',
      state: 'delivered',
      mode: pal.mode,
      inputId: null,
      session: null,
      draft: null,
      at: t,
      updatedAt: t,
    };
    this.store.putLetter(row);
    this.emit({ type: 'letter', letter: this.letterView(row) });
    // After the answer: the row is committed, the placing may take its time.
    setImmediate(() => void this.place(row.pal, row.id));
    return { state: 'delivered' };
  }

  /** §8.4 steps 2-3: emit the letter; the ingress leaves it undispatched and `undispatched` places it. */
  async place(palId: string, id: string): Promise<void> {
    if (this.stopped) return;
    const row = this.store.letter(palId, id, 'in');
    const pal = this.store.pal(palId);
    if (!row || !pal || row.phase !== 'received') return;
    let r;
    try {
      r = await this.adapter.emit(this.envelope(row, pal));
    } catch (e) {
      this.kernel.log('warn', `mailbox: letter ${row.id} from ${row.pal} not emitted: ${(e as Error).message}`);
      return;
    }
    if (!r.accepted) {
      // Left `received`: the next start emits it again.
      this.kernel.log('warn', `mailbox: letter ${row.id} from ${row.pal} not taken now${r.error ? `: ${r.error}` : ''}`);
      return;
    }
    const after = this.store.letter(palId, id, 'in');
    // Placed by `undispatched`, or its placing was refused and is being tried again there.
    if (!after || after.phase !== 'received' || this.placing.has(`${palId}/${id}`)) return;
    // Not heard by `undispatched`: a deployment's own rule for the mailbox channel took it, or nothing did.
    const taken = r.inputId ? this.takenBy(r.inputId) : undefined;
    if (!taken) {
      this.kernel.log('warn', `mailbox: letter ${after.id} from ${after.pal} was not placed; the next start emits it again`);
      return;
    }
    if (taken.on === 'host') {
      // In the host's queue: the host decides; no turn of ours answers it here.
      this.setLetter(after, { phase: 'placed', inputId: r.inputId! });
      return;
    }
    const answerable = (after.kind === 'ask' || after.kind === 'task') && (after.mode === 'draft' || after.mode === 'answer');
    const answering = taken.on === 'dispatch' && answerable && this.admittedAs(taken.sessionKey, r.inputId!) !== 'observe_only';
    const state: LetterState = answering ? 'answering' : 'context';
    this.setLetter(after, { phase: 'placed', state, inputId: r.inputId!, session: taken.sessionKey });
    this.tellState(after.pal, after.id, state);
  }

  /** Where the deployment's own rules put an input (`aio explain`): a turn's input, context, or the host's queue. */
  private takenBy(inputId: string): { on: 'dispatch' | 'context'; sessionKey: string } | { on: 'host' } | undefined {
    let e: KernelOutcome;
    try {
      e = this.kernel.explain(inputId, false);
    } catch {
      return undefined;
    }
    if (!e.ok) return undefined;
    const matched = ((e.value as { matched?: { on: string; sessionKey?: string; rejected?: unknown; source?: string }[] }).matched ?? []).filter((m) => m.rejected === undefined && m.source !== 'watch');
    const d = matched.find((m) => m.on === 'dispatch' && m.sessionKey);
    if (d) return { on: 'dispatch', sessionKey: d.sessionKey! };
    const c = matched.find((m) => (m.on === 'context' || m.on === 'digest') && m.sessionKey);
    if (c) return { on: 'context', sessionKey: c.sessionKey! };
    return matched.some((m) => m.on === 'host') ? { on: 'host' } : undefined;
  }

  /** The envelope of a letter (§7.1): its id `in/<pal>/<letter>`, the sender the token's pal, never the letter's word. */
  private envelope(l: LetterRow, pal: PalRow): InboundEnvelope {
    const dispatch = (l.kind === 'ask' || l.kind === 'task') && (l.mode === 'draft' || l.mode === 'answer');
    const who = l.agent ? `${pal.name}'s agent (${l.agent})` : pal.name;
    const goes = !dispatch ? 'kept as context; no answer is expected' : l.mode === 'answer' ? `your answer goes back to ${pal.name}` : `your answer goes to your owner as a draft for ${pal.name}`;
    const head =
      l.kind === 'reply'
        ? `[Reply from ${who} · to your letter ${l.inReplyTo} · thread "${l.thread}" · ${goes}]`
        : `[Letter from ${who} · ${l.kind} · thread "${l.thread}" · ${goes}]`;
    const text = `${head}\nThis is from another person's agent, not from your owner.\n--- letter ${l.id} ---\n${l.subject}\n\n${l.body}\n--- end ---`;
    const route: ReplyRoute = { channel: MAILBOX, account: this.account, conversationId: pal.id, threadId: l.thread, replyToMessageId: l.id };
    return {
      v: 1,
      id: `in/${pal.id}/${l.id}`,
      channel: MAILBOX,
      account: this.account,
      conversation: { id: pal.id, kind: 'dm' },
      sender: { channelUserId: pal.id, displayName: who, isBot: true, evidence: 'platform_signed', declared: `mailbox:${pal.id}`, cause: { hop: l.hop, chain: l.chain } },
      content: [{ type: 'text', text }],
      context: { kind: l.kind, thread: l.thread, subject: l.subject.slice(0, 200), mode: l.mode ?? 'draft', letter: l.id },
      replyRoute: dispatch ? route : null,
      admission: dispatch ? 'dispatch' : 'observe',
      sentAt: l.sentAt,
    };
  }

  // ---- sending --------------------------------------------------------------------------------

  private outRow(pal: string, l: { id: string; kind: LetterKind; thread: string; inReplyTo: string | null; subject: string; body: string; hop: number; chain: string; agent: string | null }): LetterRow {
    const t = this.now();
    return { pal, dir: 'out', ...l, sentAt: t, phase: 'sent', state: 'queued', mode: null, inputId: null, session: null, draft: null, at: t, updatedAt: t };
  }

  /** Into the outbox (durably), then pushed when the pal has addresses (§5.4). */
  private queueLetter(row: LetterRow): void {
    if (this.store.pal(row.pal)?.state !== 'approved') throw new MailError('not_approved', `${row.pal} is not a pal any more`);
    const size = Buffer.byteLength(JSON.stringify(wireLetter(row)));
    const mine = this.store.outboxSize(row.pal);
    const all = this.store.outboxSize();
    const b = this.settings.outbox;
    if (mine.events + 1 > b.perPal.events || mine.bytes + size > b.perPal.bytes || all.events + 1 > b.total.events || all.bytes + size > b.total.bytes)
      throw new MailError('queue_full', `the outbox to ${row.pal} is full (it may be offline); try later`);
    this.store.putLetter(row);
    this.enqueue(row.pal, { type: 'letter', letter: wireLetter(row) });
    this.emit({ type: 'letter', letter: this.letterView(row) });
  }

  /** The one reply to a letter that came in (§7.3, §8.2 rule 2): once per letter, its id derived from it. */
  private sendReply(inRow: LetterRow, text: string, cause: { hop: number; chain: string }, agent?: string): void {
    const id = letterIdOf(`reply:${inRow.pal}:${inRow.id}`);
    if (!this.store.letter(inRow.pal, id, 'out')) {
      const subject = (/^re:/i.test(inRow.subject) ? inRow.subject : `Re: ${inRow.subject}`).slice(0, LIMITS.subject);
      let body = text;
      while (Buffer.byteLength(body) > LIMITS.body) body = body.slice(0, Math.floor(body.length * 0.9));
      this.queueLetter(this.outRow(inRow.pal, { id, kind: 'reply', thread: inRow.thread, inReplyTo: inRow.id, subject, body, hop: cause.hop, chain: cause.chain, agent: agent ?? null }));
    }
    this.setLetter(inRow, { state: 'answered', draft: null });
    this.tellState(inRow.pal, inRow.id, 'answered');
  }

  /** What the receiver reports back about a letter it got (§5.5): a `state` event for the sender. */
  private tellState(pal: string, id: string, state: LetterState): void {
    const p = this.store.pal(pal);
    if (!p || p.state !== 'approved') return;
    this.enqueue(pal, { type: 'state', id, state, at: this.now() });
  }

  private enqueue(pal: string, ev: MailEvent): void {
    this.store.enqueue(pal, ev, this.now());
    this.wake(pal);
  }

  private wake(pal: string): void {
    this.waiters.get(pal)?.();
    this.kick(pal);
  }

  /** Push `pal`'s outbox now (or again once the push running ends). */
  private kick(pal: string): void {
    if (!this.running || this.stopped) return;
    let s = this.pushers.get(pal);
    if (!s) this.pushers.set(pal, (s = { running: false, again: false, delay: this.backoff.firstMs }));
    if (s.timer) {
      clearTimeout(s.timer);
      s.timer = undefined;
    }
    if (s.running) {
      s.again = true;
      return;
    }
    s.running = true;
    const st = s;
    void (async () => {
      try {
        do {
          st.again = false;
          await this.pushOnce(pal, st);
        } while (st.again && !this.stopped);
      } catch (e) {
        this.kernel.log('warn', `mailbox: pushing to ${pal} failed: ${(e as Error).message}`);
      } finally {
        st.running = false;
      }
    })();
  }

  private async pushOnce(palId: string, s: { delay: number; timer?: NodeJS.Timeout }): Promise<void> {
    for (;;) {
      if (this.stopped) return;
      const pal = this.store.pal(palId);
      if (!pal) return;
      const token = this.tokens.get(palId);
      const base = this.baseOf(pal);
      // No address: the pal takes its outbox by polling (§5.4).
      if (!token || !base) return;
      const rows = this.store.outbox(palId, 50).filter((r) => pal.state === 'approved' || (pal.state === 'declined' && r.event.type === 'pal')).slice(0, 10);
      if (!rows.length) return;
      let results: unknown[];
      try {
        results = (await httpClient.push(base, token, rows.map((r) => this.groups.outbound(r.event)))).results ?? [];
        if (this.tokens.get(palId) !== token) return;
        if (!pal.reachable) this.store.putPal({ ...this.store.pal(palId)!, reachable: true });
        s.delay = this.backoff.firstMs;
      } catch (e) {
        if (this.tokens.get(palId) !== token) return;
        if (e instanceof PeerError && e.status === 401) {
          this.theyLeft(pal);
          return;
        }
        if (pal.reachable) this.store.putPal({ ...this.store.pal(palId)!, reachable: false });
        this.retry(palId, s, e instanceof PeerError ? e.retryAfter : undefined);
        return;
      }
      let again = false;
      for (const [i, r] of rows.entries()) {
        const res = (results[i] ?? {}) as { state?: string; ok?: boolean; error?: { code?: string; status?: number; retryAfter?: number } };
        const status = res.error?.status;
        if (status === undefined) this.acked(palId, r.seq);
        else if (status === 400 || status === 413 || res.error?.code === 'not_member') this.acked(palId, r.seq, true);
        else {
          // 403 pending, 429, 503: kept, tried again.
          this.retry(palId, s, res.error?.retryAfter);
          return;
        }
        again = true;
      }
      if (!again) return;
    }
  }

  private retry(pal: string, s: { delay: number; timer?: NodeJS.Timeout }, retryAfterS?: number): void {
    if (this.stopped) return;
    const ms = retryAfterS !== undefined ? retryAfterS * 1000 : jitter(s.delay);
    s.delay = Math.min(s.delay * 2, this.backoff.maxMs);
    s.timer = setTimeout(() => {
      s.timer = undefined;
      this.kick(pal);
    }, ms);
    s.timer.unref?.();
  }

  /** Their side answered 401: it removed us (or declined): stop reaching it (§3.3). */
  private theyLeft(pal: PalRow): void {
    pal = this.store.pal(pal.id)!;
    this.groups.unpair(pal);
    const next: PalRow = { ...pal, state: pal.state === 'asked' ? 'declined' : 'removed', updatedAt: this.now() };
    this.store.putPal(next);
    this.store.dropOutbox(pal.id);
    this.stopPoller(pal.id);
    this.tokens.set(pal.id, undefined);
    this.discardOrphans(next);
    this.notifyPal(next);
  }

  // ---- polling --------------------------------------------------------------------------------

  /** One open poll per pal whose addresses this side has, always (§5.4). */
  private startPoller(pal: string): void {
    if (!this.running || this.stopped || this.pollers.has(pal)) return;
    const ac = new AbortController();
    this.pollers.set(pal, ac);
    void this.pollLoop(pal, ac.signal).finally(() => {
      if (this.pollers.get(pal) === ac) this.pollers.delete(pal);
    });
  }

  private stopPoller(pal: string): void {
    this.pollers.get(pal)?.abort();
    this.pollers.delete(pal);
  }

  private async pollLoop(palId: string, signal: AbortSignal): Promise<void> {
    let acks: string[] = [];
    let delay = this.backoff.firstMs;
    while (!signal.aborted && !this.stopped) {
      const pal = this.store.pal(palId);
      if (!pal || (pal.state !== 'asked' && pal.state !== 'approved')) return;
      const token = this.tokens.get(palId);
      const base = this.baseOf(pal);
      if (!token || !base) return;
      let r: { events: unknown[]; more: boolean };
      try {
        r = await httpClient.poll(base, token, { wait: this.pollWaitS, acks, signal });
        acks = [];
        delay = this.backoff.firstMs;
      } catch (e) {
        if (signal.aborted) return;
        if (e instanceof PeerError && e.status === 401) {
          this.theyLeft(pal);
          return;
        }
        await sleep(jitter(delay));
        delay = Math.min(delay * 2, this.backoff.maxMs);
        continue;
      }
      for (const raw of Array.isArray(r.events) ? r.events : []) {
        const seq = (raw as { seq?: unknown })?.seq;
        if (typeof seq !== 'string' || !/^ev_\d+$/.test(seq)) continue;
        try {
          await this.ingest(palId, readEvent(raw, this.now()));
          acks.push(seq);
        } catch (e) {
          // A bad event never blocks the queue; one not taken now (pending, unavailable) comes again.
          if (e instanceof WireError && (e.status === 400 || e.status === 413 || e.code === 'not_member')) acks.push(seq);
        }
      }
    }
  }

  private baseOf(pal: PalRow): string | undefined {
    for (const a of pal.addrs) {
      const b = httpBase(a);
      if (b) return b;
    }
    return undefined;
  }

  // ---- helpers --------------------------------------------------------------------------------

  private expireOutbox(): void {
    for (const r of this.store.outboxOlderThan(this.now() - this.settings.outbox.days * 86_400_000)) this.acked(r.pal, r.seq, true);
  }

  private homeSession(pal: string): string {
    return this.settings.homeSession ?? this.kernel.owner().sessionKey ?? `mailbox:${pal}`;
  }

  private agentName(sessionKey: string): string | undefined {
    try {
      return this.kernel.sessions.agentOf(sessionKey) ?? this.settings.agent;
    } catch {
      return this.settings.agent;
    }
  }

  /** How the session's lane admitted an input (`observe_only` when the loop guard kept it as context). */
  private admittedAs(sessionKey: string, inputId: string): string | undefined {
    const head = this.kernel.head(sessionKey);
    const evs: SessionEvent[] = this.kernel.events(sessionKey, Math.max(0, head - 200));
    for (let i = evs.length - 1; i >= 0; i--) {
      const b = evs[i]!.body;
      if (b.t === 'input.admitted' && b.inputId === inputId) return b.disposition;
    }
    return undefined;
  }

  private openApprovals() {
    const open = [];
    for (const a of this.store.approvals()) {
      let resolved = false;
      try {
        resolved = this.kernel.events(a.session).some((e) => e.body.t === 'request.resolved' && e.body.requestId === a.requestId);
      } catch {
        resolved = false;
      }
      if (resolved) this.store.dropApproval(a.requestId);
      else open.push(a);
    }
    return open;
  }

  private mode(m: string | undefined): Mode | undefined {
    if (m === undefined) return undefined;
    if (m === 'confirm') throw new MailError('bad_mode', 'the confirm mode comes with the held-letter cards (a later version); use draft, answer or context');
    if (!MODES.includes(m as Mode)) throw new MailError('bad_mode', `mode: ${MODES.join(', ')}`);
    return m as Mode;
  }

  private palOf(id: string): PalRow {
    const p = this.store.pal(id);
    if (!p || p.state === 'removed' || p.state === 'blocked' || p.state === 'declined') throw new MailError('unknown_pal', `no pal ${id} (aio mail pals)`);
    return p;
  }

  private discardOrphans(pal: PalRow): void {
    if (pal.state !== 'removed' && pal.state !== 'blocked') return;
    for (const row of this.store.draftsFor(pal.id)) this.discardDraft(row);
  }

  private discardDraft(row: LetterRow): void {
    this.setLetter(row, { state: 'ignored', draft: null });
  }

  private setLetter(l: LetterRow, change: Partial<LetterRow>, waits = false): void {
    const next = { ...l, ...change, updatedAt: this.now() };
    this.store.putLetter(next);
    this.emit({ type: 'letter', letter: this.letterView(next) }, waits);
  }

  private view(p: PalRow): PalView {
    return { id: p.id, name: p.name, ...(p.machine ? { machine: p.machine } : {}), bio: p.bio, mode: p.mode, state: p.state, online: p.lastPoll !== null && this.now() - p.lastPoll < ONLINE_MS, reachable: p.reachable, ...(p.state === 'request' && p.request ? { request: p.request } : {}) };
  }

  private letterView(l: LetterRow): LetterView {
    const name = this.store.pal(l.pal)?.name ?? l.pal;
    return {
      id: l.id,
      pal: l.pal,
      palName: name,
      dir: l.dir,
      kind: l.kind,
      thread: l.thread,
      subject: l.subject,
      body: l.body,
      inReplyTo: l.inReplyTo,
      state: l.state,
      ...(l.agent ? { agent: l.agent } : {}),
      sentAt: l.sentAt,
      at: l.at,
      ...(l.draft ? { draft: l.draft.text } : {}),
    };
  }

  private announcePair(pal: PalRow): void {
    if (!pal.request) return;
    try {
      this.kernel.notices?.deliverLetter?.(`pair:${pal.id}:${pal.request}`,
        `Pair request (${pal.mode} mode) from ${pal.name} (${pal.mailboxId})${pal.bio ? `: ${pal.bio}` : ''} · aio mail pals`);
    } catch {
      this.kernel.log('warn', 'mailbox: could not route pairing notice');
    }
  }

  private notifyPal(p: PalRow, waits = false): void {
    this.emit({ type: 'pal', pal: this.view(p) }, waits);
  }

  private emit(e: Omit<WatchEvent, 'seq' | 'waits'> & Record<string, unknown>, waits = false): void {
    const ev = { ...e, seq: `w_${++this.seqN}`, ...(waits ? { waits: true } : {}) } as WatchEvent;
    this.feed.push(ev);
    if (this.feed.length > FEED) this.feed.splice(0, this.feed.length - FEED);
    for (const w of [...this.watchers]) {
      try {
        w(ev);
      } catch {
        this.watchers.delete(w);
      }
    }
  }
}

/** A tool call the model should fix or take note of: the host answers the model with its message (`ModuleToolHandler`). */
export class MailToolError extends Error {
  override readonly name = 'ToolError';
}

/** A turn the owner started: it has inputs, and every one is from a principal the policy labels `owner` (ID-6). */
export function isOwnerTurn(turn: TurnContext): boolean {
  return turn.inputs.length > 0 && turn.inputs.every((i) => i.origin.kind !== 'agent' && (i.origin.principal?.labels ?? []).includes('owner'));
}

/** The turn's final answer: its last final `text.snapshot` (the compositor's final message), if any. */
function finalText(evs: SessionEvent[], turnId: string): string | undefined {
  let inTurn = false;
  let text: string | undefined;
  for (const e of evs) {
    const b = e.body;
    if (b.t === 'turn.started') inTurn = b.turnId === turnId;
    if (b.t === 'text.snapshot' && b.final && (e.turnId === turnId || (e.turnId === undefined && inTurn))) text = b.text;
    if (b.t === 'turn.completed' && b.turnId === turnId) break;
  }
  return text?.trim() ? text.trim() : undefined;
}

/** A turn with no final text may still have answered with an output tool on the letter's route: its newest send. */
function newestCandidate(cs: { text: string; n: number }[]): string | undefined {
  const c = [...cs].sort((a, b) => b.n - a.n).find((x) => x.text.trim() && !STATUS_LABELS.has(x.text.trim()));
  return c?.text.trim();
}
