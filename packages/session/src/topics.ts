import { randomBytes } from 'node:crypto';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { restoreEach, type InputRecord, type RestoreFailure, type RestoreLog, type Topic, type TopicChangeReason, type TopicSwitchResult } from '@agents-io/protocol';
import type { Hub } from './hub.js';
import { contentText } from './watch.js';

/*
 * Topics (docs/design/locus/DECISIONS.md decision 6). A flat conversation holds
 * several topics, each its own session, and one current topic that bindings
 * with `session: "topic"` route to. This is only the table: when to start or
 * switch a topic is the agent's call (output tools) or the user's (`/new`,
 * `/topics`, `/switch`). Parked topics are never deleted; switching back routes
 * to their session again, whose lane resumes the harness session natively.
 */

export class TopicError extends Error {
  override name = 'TopicError';
  constructor(
    readonly code: 'unknown_topic' | 'unknown_conversation' | 'wrong_conversation',
    message: string,
  ) {
    super(message);
  }
}

/** A topic plus the agent whose sessions it names (a conversation has one topic list per agent). */
export interface TopicRecord extends Topic {
  agent: string;
}

/** What changed when a conversation's current topic moved. */
export interface TopicChange {
  conversation: string;
  agent: string;
  from?: TopicRecord;
  to: TopicRecord;
  reason: TopicChangeReason;
  /** The turn that made the change (session_rotate / session_switch, or switching back after a failed one). */
  turn?: TurnRef;
  /** `to` is a new topic (`create`), not a switch to an existing one. */
  created?: true;
  /** U20: how the exit check answered the agent's session_rotate (`topic.changed.check`). */
  check?: 'allowed' | 'held';
}

export interface TopicRegistryOptions {
  /** Share an open database (the session log's); the registry then never closes it. */
  db?: DatabaseSync;
  /** SQLite file or `:memory:` (default) when no `db` is given. */
  path?: string;
  /**
   * When given, every change appends `topic.changed` to the session left and the one now current.
   * A change made inside its `batch` on the database the registry shares (a client's `topic.switch`
   * with an op id) is undone in memory too when that batch rolls back (`onRollback`).
   */
  hub?: Pick<Hub, 'append' | 'log'> & Partial<Pick<Hub, 'onRollback'>>;
  now?: () => number;
  newId?: () => string;
  log?: RestoreLog;
  onRestoreFailure?: (failure: RestoreFailure) => void;
  /**
   * Effective title of a topic's session (`Gateway.titleOf`, SI-2): used for `topic.changed.title`
   * so an explicit session rename shows there without overwriting the topic table.
   */
  titleOf?: (sessionKey: string) => string | undefined;
  /**
   * After each change, synchronously. Inside a transaction (`Hub.batch`) it is called before the
   * commit: its own writes to the database commit or roll back with the change; what it does
   * outside the database (timers, lanes) waits for the commit (`Hub.afterCommit`).
   */
  onChange?: (c: TopicChange) => void;
}

/** Fields of a new topic. */
export interface TopicDraft {
  title?: string;
  /** A title inferred from the first input may be refined; named topics stay named. */
  titleSource?: 'auto' | 'explicit';
}

/** A running turn and the session it runs in. */
export interface TurnRef {
  sessionKey: string;
  turnId: string;
}

/** How a change came about, besides its reason. */
export interface TopicChangeOptions {
  /** The turn that made it: `topic.changed` in that turn's session carries its turn id (its card then says where it went). */
  turn?: TurnRef;
}

export interface TopicCreateOptions extends TopicChangeOptions {
  /** What the topic being parked was about (session_rotate's summary): saved on that topic, the one it describes. */
  summaryOfPrevious?: string;
  /** U20: the session_rotate's title and summary were asked of the scoped host (`topic.changed.check`). */
  check?: 'allowed' | 'held';
}

/** Spells the session key of a new topic: `first` when the conversation has none yet. */
export type TopicSessionKey = (args: { topicId: string; first: boolean }) => string;

interface Row {
  id: string;
  conversation: string;
  agent: string;
  session_key: string;
  title: string | null;
  title_source: string;
  summary: string | null;
  native_id: string | null;
  state: string;
  created_at: number;
  last_active_at: number;
}

const fromRow = (r: Row): TopicRecord => ({
  id: r.id,
  conversation: r.conversation,
  agent: r.agent,
  sessionKey: r.session_key,
  ...(r.title !== null ? { title: r.title } : {}),
  ...(r.summary !== null ? { summary: r.summary } : {}),
  ...(r.native_id !== null ? { nativeId: r.native_id } : {}),
  state: r.state === 'current' ? 'current' : 'parked',
  createdAt: r.created_at,
  lastActiveAt: r.last_active_at,
});

/** The protocol view of a record (no agent). */
export function topicView(t: TopicRecord): Topic {
  const { agent: _agent, ...rest } = t;
  return rest;
}

/** Newest activity first; ties: newest created first. */
const byActivity = (a: TopicRecord, b: TopicRecord) => b.lastActiveAt - a.lastActiveAt || b.createdAt - a.createdAt;

/**
 * The persistent topic table, in the same SQLite database as the session log.
 * Every topic is kept in memory too (topics are few and small), written through.
 * All methods are synchronous, so routing can resolve a topic in one step.
 */
export class TopicRegistry {
  readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly byId = new Map<string, TopicRecord>();
  private readonly bySessionKey = new Map<string, TopicRecord>();
  private readonly sources = new Map<string, 'auto' | 'explicit'>();
  private q: Record<'insert' | 'state' | 'touch' | 'native' | 'title' | 'summary' | 'all' | 'source', StatementSync>;

  constructor(private readonly o: TopicRegistryOptions = {}) {
    this.ownsDb = !o.db;
    this.db = o.db ?? new DatabaseSync(o.path ?? ':memory:');
    this.now = o.now ?? Date.now;
    this.newId = o.newId ?? (() => `tp_${randomBytes(5).toString('hex')}`);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS topics (
        id TEXT PRIMARY KEY,
        conversation TEXT NOT NULL,
        agent TEXT NOT NULL,
        session_key TEXT NOT NULL UNIQUE,
        title TEXT,
        title_source TEXT NOT NULL DEFAULT 'legacy',
        summary TEXT,
        native_id TEXT,
        state TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_active_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS topics_conversation ON topics (conversation, agent);
    `);
    // Existing databases predate title provenance. Keep an explicit title unless its
    // value is exactly what the opening message's titleFrom() would have made.
    if (!(this.db.prepare('PRAGMA table_info(topics)').all() as unknown as { name: string }[]).some((c) => c.name === 'title_source')) {
      this.db.exec("ALTER TABLE topics ADD COLUMN title_source TEXT NOT NULL DEFAULT 'legacy'");
    }
    const p = (sql: string) => this.db.prepare(sql);
    this.q = {
      insert: p('INSERT INTO topics (id, conversation, agent, session_key, title, title_source, summary, native_id, state, created_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
      state: p('UPDATE topics SET state = ?, last_active_at = ? WHERE id = ?'),
      touch: p('UPDATE topics SET last_active_at = ? WHERE id = ?'),
      native: p('UPDATE topics SET native_id = ? WHERE id = ?'),
      title: p('UPDATE topics SET title = ? WHERE id = ?'),
      source: p('UPDATE topics SET title_source = ? WHERE id = ?'),
      summary: p('UPDATE topics SET summary = ? WHERE id = ?'),
      all: p('SELECT * FROM topics'),
    };
    restoreEach(
      this.q.all.all() as unknown as Row[],
      (r) => {
        this.remember(fromRow(r));
        let source = r.title_source;
        if (source === 'legacy') {
          const first = o.hub?.log.read(r.session_key, 0).find((e) => e.body.t === 'input.admitted' && e.body.input && e.body.input.origin.kind === 'human');
          const inferred = first?.body.t === 'input.admitted' && first.body.input ? titleFrom(contentText(first.body.input.content, 400)) : undefined;
          source = !r.title || (inferred !== undefined && r.title === inferred) ? 'auto' : 'explicit';
          this.q.source.run(source, r.id);
        }
        this.sources.set(r.id, source === 'auto' ? 'auto' : 'explicit');
      },
      {
        kind: 'topic',
        keyOf: (r) => r.session_key || r.id,
        sessionKeyOf: (r) => r.session_key || undefined,
        ...(o.log ? { log: o.log } : {}),
        ...(o.onRestoreFailure ? { onFailure: o.onRestoreFailure } : {}),
      },
    );
  }

  private remember(t: TopicRecord): void {
    this.byId.set(t.id, t);
    this.bySessionKey.set(t.sessionKey, t);
  }

  // ---- reading ------------------------------------------------------------

  get(topicId: string): TopicRecord | undefined {
    return this.byId.get(topicId);
  }

  titleSource(topicId: string): 'auto' | 'explicit' | undefined {
    return this.sources.get(topicId);
  }

  /** The topic whose session this is, if the session is one. */
  bySession(sessionKey: string): TopicRecord | undefined {
    return this.bySessionKey.get(sessionKey);
  }

  /** The current topic of a conversation for one agent. */
  current(conversation: string, agent: string): TopicRecord | undefined {
    for (const t of this.byId.values()) if (t.conversation === conversation && t.agent === agent && t.state === 'current') return t;
    return undefined;
  }

  /** Topics, newest activity first; only those of `conversation` / `agent` / `sessionKey` when given. */
  list(f: { conversation?: string; agent?: string; sessionKey?: string } = {}): TopicRecord[] {
    return [...this.byId.values()]
      .filter((t) => (f.conversation === undefined || t.conversation === f.conversation) && (f.agent === undefined || t.agent === f.agent) && (f.sessionKey === undefined || t.sessionKey === f.sessionKey))
      .sort(byActivity);
  }

  /** The topics of the conversation a topic session belongs to (same agent), newest activity first. */
  siblings(sessionKey: string): TopicRecord[] {
    const t = this.bySession(sessionKey);
    return t ? this.list({ conversation: t.conversation, agent: t.agent }) : [];
  }

  // ---- writing ------------------------------------------------------------

  /**
   * The conversation's current topic, created on first use (reason `system`).
   * A conversation whose topics are all parked (not reachable through this
   * class) gets its most recent one back as current.
   */
  ensureCurrent(conversation: string, agent: string, sessionKey: TopicSessionKey, draft: TopicDraft = {}): { topic: TopicRecord; created: boolean } {
    const cur = this.current(conversation, agent);
    if (cur) return { topic: cur, created: false };
    const latest = this.list({ conversation, agent })[0];
    if (latest) return { topic: this.switchTo(latest.id, 'system').topic as TopicRecord, created: false };
    const r = this.create(conversation, agent, sessionKey, draft, 'system');
    return { topic: r.topic as TopicRecord, created: true };
  }

  /** Start a new topic and make it current; the current one is parked (with `summaryOfPrevious` as its summary). */
  create(conversation: string, agent: string, sessionKey: TopicSessionKey, draft: TopicDraft, reason: TopicChangeReason, opts: TopicCreateOptions = {}): TopicSwitchResult & { topic: TopicRecord; previous?: TopicRecord } {
    const previous = this.current(conversation, agent);
    const first = !this.list({ conversation, agent }).length;
    const id = this.newId();
    let key = sessionKey({ topicId: id, first });
    // A key that already names a topic (or another conversation's) never gets reused.
    if (this.bySessionKey.has(key)) key = sessionKey({ topicId: id, first: false });
    const at = this.now();
    const t: TopicRecord = {
      id,
      conversation,
      agent,
      sessionKey: key,
      ...(clean(draft.title) !== undefined ? { title: clean(draft.title)! } : {}),
      state: 'current',
      createdAt: at,
      lastActiveAt: at,
    };
    const summary = previous ? opts.summaryOfPrevious?.trim() : undefined;
    const nested = this.atomically(() => {
      if (previous) this.q.state.run('parked', previous.lastActiveAt, previous.id);
      if (previous && summary) this.q.summary.run(summary, previous.id);
      this.q.insert.run(t.id, conversation, agent, key, t.title ?? null, draft.titleSource ?? (t.title ? 'explicit' : 'auto'), null, null, 'current', at, at);
    });
    const was = previous && { state: previous.state, summary: previous.summary };
    if (previous) previous.state = 'parked';
    if (previous && summary) previous.summary = summary;
    this.remember(t);
    this.sources.set(t.id, draft.titleSource ?? (t.title ? 'explicit' : 'auto'));
    if (nested)
      this.o.hub?.onRollback?.(() => {
        if (previous && was) {
          previous.state = was.state;
          if (was.summary === undefined) delete previous.summary;
          else previous.summary = was.summary;
        }
        this.byId.delete(t.id);
        this.bySessionKey.delete(t.sessionKey);
        this.sources.delete(t.id);
      });
    this.changed({ conversation, agent, ...(previous ? { from: previous } : {}), to: t, reason, ...(opts.turn ? { turn: opts.turn } : {}), created: true, ...(opts.check ? { check: opts.check } : {}) });
    return { topic: t, ...(previous ? { previous } : {}), created: true };
  }

  /** Make an existing topic current (parking the current one). Already current: nothing changes. */
  switchTo(topicId: string, reason: TopicChangeReason, opts: TopicChangeOptions = {}): TopicSwitchResult & { topic: TopicRecord; previous?: TopicRecord } {
    const t = this.byId.get(topicId);
    if (!t) throw new TopicError('unknown_topic', `no topic ${topicId}`);
    const previous = this.current(t.conversation, t.agent);
    if (previous === t) return { topic: t, created: false };
    const at = this.now();
    const nested = this.atomically(() => {
      if (previous) this.q.state.run('parked', previous.lastActiveAt, previous.id);
      this.q.state.run('current', at, t.id);
    });
    const was = { state: t.state, lastActiveAt: t.lastActiveAt };
    if (previous) previous.state = 'parked';
    t.state = 'current';
    t.lastActiveAt = at;
    if (nested)
      this.o.hub?.onRollback?.(() => {
        if (previous) previous.state = 'current';
        t.state = was.state;
        t.lastActiveAt = was.lastActiveAt;
      });
    this.changed({ conversation: t.conversation, agent: t.agent, ...(previous ? { from: previous } : {}), to: t, reason, ...(opts.turn ? { turn: opts.turn } : {}) });
    return { topic: t, ...(previous ? { previous } : {}), created: false };
  }

  /** The topic's session was active (an input routed to it). */
  touch(sessionKey: string): void {
    const t = this.bySessionKey.get(sessionKey);
    if (!t) return;
    t.lastActiveAt = this.now();
    this.q.touch.run(t.lastActiveAt, t.id);
  }

  /** The harness's own session id of a topic session became known (`session.bound`). */
  setNativeId(sessionKey: string, nativeId: string): void {
    const t = this.bySessionKey.get(sessionKey);
    if (!t || t.nativeId === nativeId) return;
    t.nativeId = nativeId;
    this.q.native.run(nativeId, t.id);
  }

  setTitle(topicId: string, title: string | undefined): void {
    const t = this.byId.get(topicId);
    if (!t) throw new TopicError('unknown_topic', `no topic ${topicId}`);
    const v = clean(title);
    if (v === undefined) delete t.title;
    else t.title = v;
    this.q.title.run(v ?? null, t.id);
    this.sources.set(topicId, 'explicit');
    this.q.source.run('explicit', topicId);
  }

  /** A background title result applies only while its topic is still auto-named. */
  setAutoTitle(topicId: string, expected: string | undefined, title: string): boolean {
    const t = this.byId.get(topicId);
    const next = clean(title);
    if (!t || this.sources.get(topicId) !== 'auto' || t.title !== expected || !next || t.title === next) return false;
    this.q.title.run(next, t.id);
    t.title = next;
    return true;
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }

  /**
   * `fn`'s writes as one transaction: its own, or a savepoint of one already open on this database
   * (a `Hub.batch` of the session log it shares: a client's `topic.switch` with an op id commits
   * its receipt with the change). True when nested: the writes still roll back with that one, and
   * the caller's changes in memory with them (`Hub.onRollback`).
   */
  private atomically(fn: () => void): boolean {
    const nested = this.db.isTransaction;
    this.db.exec(nested ? 'SAVEPOINT topics_write' : 'BEGIN');
    try {
      fn();
      this.db.exec(nested ? 'RELEASE topics_write' : 'COMMIT');
      return nested;
    } catch (e) {
      if (!nested) {
        this.db.exec('ROLLBACK');
        throw e;
      }
      try {
        this.db.exec('ROLLBACK TO topics_write; RELEASE topics_write');
      } catch {
        // a failed statement may have ended the enclosing transaction already: its error is the one to report
      }
      throw e;
    }
  }

  private changed(c: TopicChange): void {
    const hub = this.o.hub;
    if (hub) {
      const title = this.o.titleOf?.(c.to.sessionKey) ?? c.to.title;
      const body = { t: 'topic.changed' as const, conversation: c.conversation, ...(c.from ? { from: c.from.id } : {}), to: c.to.id, ...(title !== undefined ? { title } : {}), reason: c.reason, ...(c.check ? { check: c.check } : {}) };
      for (const key of new Set([...(c.from ? [c.from.sessionKey] : []), c.to.sessionKey])) {
        const turnId = c.turn?.sessionKey === key ? { turnId: c.turn.turnId } : {};
        hub.append(key, { ts: this.now(), ...turnId, level: 'detail', audience: 'status', durability: 'durable', visibility: 'participants', body });
      }
    }
    this.o.onChange?.(c);
  }
}

/** Longest topic title kept. */
export const TOPIC_TITLE_MAX = 80;

function clean(s: string | undefined): string | undefined {
  const t = s?.replace(/\s+/g, ' ').trim();
  if (!t) return undefined;
  return t.length > TOPIC_TITLE_MAX ? `${t.slice(0, TOPIC_TITLE_MAX - 1)}…` : t;
}

/** A first topic's title from the message that opened it: its first line, short. */
export function titleFrom(text: string, max = 40): string | undefined {
  const line = text.split('\n').map((l) => l.trim()).find(Boolean);
  if (!line || line.startsWith('/')) return undefined;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/*
 * TP-1, the rules of handing a turn over to another topic (`session_rotate` / `session_switch`).
 * The kernel's handover (the daemon's `KernelContext.topics.rotate` / `switch`) applies them for
 * every caller; the topic tools apply them too, first, so a model reads the same refusal before
 * its arguments are looked at. A turn is handed over once: another try is refused
 * (`TOPIC_HANDED_ALREADY`), a retry of the same operation answers what it did. A switch never goes
 * to the topic the turn runs in (`TOPIC_ALREADY_HERE`). `handoverRefusal` says why a turn may not
 * be handed over at all.
 */

/** A second handover of one turn (TP-1: once per turn). */
export const TOPIC_HANDED_ALREADY = 'this turn was already handed to another topic; end the turn now without answering';

/** A switch to the topic the turn runs in. */
export const TOPIC_ALREADY_HERE = 'you are already in that topic; just answer';

/**
 * Why a turn running in `topic`, with `inputs`, may not be handed to another topic (TP-1), or
 * undefined: the topic is no longer the conversation's current one (the user or another turn
 * switched), the turn has no message of its own (only context items), or every message of it was
 * just handed here by a handover (`handedFrom`: no ping-pong between topics; a fresh message
 * batched with one still moves).
 */
export function handoverRefusal(topic: Pick<Topic, 'state'> | undefined, inputs: readonly InputRecord[]): string | undefined {
  if (topic && topic.state !== 'current') return "this topic is no longer the conversation's current one (the user or another turn switched); just answer here";
  const own = inputs.filter((i) => i.channelContext.context !== true);
  if (!own.length) return 'this turn has no message to hand over';
  if (own.every((i) => i.channelContext.handedFrom !== undefined)) return 'this message was just handed to this topic by a topic switch; answer it here, in this turn';
  return undefined;
}
