import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { ObserveDeclaration, ObservePane, SessionEvent } from '@agents-io/protocol';

/*
 * The session index (feature `session.placement`, INVARIANTS PL-6; docs/design/session-placement
 * §1.2.2): one row per session, derived from its log plus the launch and pin tables, so that
 * listing sessions (`sessions`, `SessionInfo.placement`) never reads a whole log. It keeps only
 * what placement reads, and nothing the log and those tables do not have: what is set for a
 * session (`run:<key>`) is read from its table, never copied here.
 *
 * - Folded from each durable event as it is appended (`Hub.onAppend`: in the event's transaction
 *   when the log's database is the records' one, so the row commits or rolls back with it).
 * - Built at open, in one transaction: the first time (the table is new) by one scan of each
 *   session's log, the tables filling what the log does not say (a session from before
 *   `session.placed`); afterwards a row behind its log's head is caught up from where it stopped,
 *   a missing row is built, and a row a fold failed on (`dirty`) is built again from its log.
 * - Never deleted: a log trimmed by retention keeps its row, and a rebuild only fills rows that are
 *   missing or dirty (a dirty one keeps what only it still knows: what the trimmed part said).
 */

/** One row of the index. */
export interface IndexRow {
  sessionKey: string;
  /** From `session.placed` (what the first open chose), an observed session's `session.bound`, or the launch and pin tables. */
  cwd?: string;
  /** The native id per instance it was bound to (`session.bound`'s `harness`). */
  natives: Record<string, string>;
  /** The latest `session.bound.observe` (an observed terminal agent) and the native id it came with. */
  observe?: ObserveDeclaration;
  observeNative?: string;
  pane?: ObservePane;
  /**
   * What the session runs, and the instance (`SessionEvent.harness`) it runs on: the latest the
   * harness reported (`session.ready`, `model.fallback`, `permission.mode`), else the model a turn
   * planned (`turn.started.run.model`). A turn planning another model than the turn before it (a
   * `/model` the harness did not report again) replaces it; any report after that wins again.
   */
  modelId?: string;
  modelHarness?: string;
  /** The last durable seq folded in. */
  seq: number;
  /** `session.placed` was written (or the row was built from a log that had run): none is written again. */
  placed: boolean;
}

/** What the index is built from besides the events. */
export interface IndexSources {
  /** Every session the log has, with its head. */
  heads(): Map<string, number>;
  /** The log's durable events of a session after `fromSeq` (from its floor when trimmed). */
  read(sessionKey: string, fromSeq: number): SessionEvent[];
  /** Sessions the tables know that may have no log yet (a prepared launch). */
  tableSessions(): string[];
  /** What the launch and pin tables say of a session (for a row the log does not fill). */
  tables(sessionKey: string): { cwd?: string };
  /** A session whose row could not be built (left dirty: tried again at the next open; the others are built). */
  warn?(sessionKey: string, message: string): void;
}

const DDL = `CREATE TABLE IF NOT EXISTS session_index (
  session_key TEXT PRIMARY KEY, cwd TEXT, natives_json TEXT, observe_json TEXT, observe_native TEXT, pane_json TEXT,
  model_id TEXT, model_harness TEXT, model_planned TEXT, seq INTEGER NOT NULL DEFAULT 0, placed INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID`;

type Raw = Record<string, string | number | null>;

/** Column groups a dirty row's rebuild keeps from the old row when the log it still has says nothing of them. */
const KEPT_GROUPS = [['cwd'], ['observe_json', 'observe_native', 'pane_json'], ['model_id', 'model_harness', 'model_planned']] as const;

export class SessionIndex {
  private readonly q: Record<'get' | 'touch' | 'ensure' | 'all' | 'dirty' | 'drop', StatementSync>;
  private readonly setters = new Map<string, StatementSync>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly src: IndexSources,
  ) {
    const existed = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_index'").get() !== undefined;
    this.db.exec(DDL);
    this.q = {
      get: this.db.prepare('SELECT * FROM session_index WHERE session_key = ?'),
      // Every durable event: the row exists and its seq moves on.
      touch: this.db.prepare('INSERT INTO session_index (session_key, seq) VALUES (?, ?) ON CONFLICT(session_key) DO UPDATE SET seq = MAX(seq, excluded.seq)'),
      ensure: this.db.prepare('INSERT OR IGNORE INTO session_index (session_key) VALUES (?)'),
      all: this.db.prepare('SELECT session_key, seq, dirty FROM session_index'),
      dirty: this.db.prepare('INSERT INTO session_index (session_key, dirty) VALUES (?, 1) ON CONFLICT(session_key) DO UPDATE SET dirty = 1'),
      drop: this.db.prepare('DELETE FROM session_index WHERE session_key = ?'),
    };
    // One transaction (a first build folds every event of every log); inside one already open, part of it.
    const own = !this.db.isTransaction;
    if (own) this.db.exec('BEGIN IMMEDIATE');
    try {
      this.build(!existed);
      if (own) this.db.exec('COMMIT');
    } catch (e) {
      if (own && this.db.isTransaction) this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /**
   * Fill the index from the logs and tables: every session when the table is new; else a missing
   * or dirty row (built), and a row behind its head (caught up from its seq). One read of each log at most.
   */
  private build(fresh: boolean): void {
    const have = new Map((this.q.all.all() as { session_key: string; seq: number; dirty: number }[]).map((r) => [r.session_key, r]));
    const heads = this.src.heads();
    for (const [key, head] of heads) {
      const row = have.get(key);
      // Each session in its own savepoint: one that fails is left as it was, marked dirty.
      this.db.exec('SAVEPOINT session_index_row');
      try {
        if (row !== undefined && !fresh) {
          if (row.dirty) this.rebuild(key);
          else if (head > row.seq) for (const e of this.src.read(key, row.seq)) this.fold(e);
        } else this.buildRow(key);
        this.db.exec('RELEASE session_index_row');
      } catch (e) {
        this.db.exec('ROLLBACK TO session_index_row');
        this.db.exec('RELEASE session_index_row');
        this.q.dirty.run(key);
        this.src.warn?.(key, (e as Error).message);
      }
    }
    // A session the tables know without a log (prepared, never opened): its row, not placed yet.
    for (const key of this.src.tableSessions()) if (!heads.has(key) && !have.has(key)) this.fill(key, false);
  }

  /**
   * A row from its log: a session that has run (a `session.placed` in it or not) is past its first
   * open; one with only topic bookkeeping (a new topic's key before its lane opened) is not.
   */
  private buildRow(key: string): void {
    let ran = false;
    for (const e of this.src.read(key, 0)) {
      this.fold(e);
      if (e.body.t !== 'topic.changed') ran = true;
    }
    this.fill(key, ran);
  }

  /** A row a fold failed on, built again from its log; what the log no longer has (trimmed) is kept from the old row. */
  private rebuild(key: string): void {
    const old = this.raw(key)!;
    this.q.drop.run(key);
    this.buildRow(key);
    const now = this.raw(key)!;
    const sets: Record<string, string | number | null> = {};
    for (const group of KEPT_GROUPS) if (group.every((c) => now[c] === null) && group.some((c) => old[c] !== null)) for (const c of group) sets[c] = old[c] ?? null;
    const natives = { ...(parse<Record<string, string>>(old.natives_json) ?? {}), ...(parse<Record<string, string>>(now.natives_json) ?? {}) };
    if (Object.keys(natives).length) sets.natives_json = JSON.stringify(natives);
    if (old.placed === 1) sets.placed = 1;
    this.update(key, sets);
  }

  /** What the tables say, where the log said nothing. */
  private fill(key: string, ran: boolean): void {
    const t = this.src.tables(key);
    this.q.ensure.run(key);
    const row = this.get(key)!;
    const sets: Record<string, string | number> = {};
    if (row.cwd === undefined && t.cwd !== undefined) sets.cwd = t.cwd;
    if (ran) sets.placed = 1;
    this.update(key, sets);
  }

  /**
   * One durable event, as appended (`Hub.onAppend`) or read back at a build. A fold that fails
   * marks the row dirty (built again from its log at the next open: a later event moving its seq
   * past this one must not hide it) and throws.
   */
  fold(e: SessionEvent): void {
    if (e.durability === 'ephemeral') return;
    try {
      this.foldOne(e);
    } catch (err) {
      try {
        this.q.dirty.run(e.sessionKey);
      } catch {
        // the database itself fails: the next open finds the row behind or missing, or this event's transaction rolled back
      }
      throw err;
    }
  }

  private foldOne(e: SessionEvent): void {
    const key = e.sessionKey;
    this.q.touch.run(key, e.seq);
    const b = e.body;
    switch (b.t) {
      case 'session.placed':
        this.update(key, { placed: 1, ...(b.cwd !== undefined ? { cwd: b.cwd } : {}) });
        break;
      case 'session.bound': {
        const row = this.raw(key);
        const natives = parse<Record<string, string>>(row?.natives_json) ?? {};
        natives[e.harness] = b.nativeId;
        const sets: Record<string, string | null> = { natives_json: JSON.stringify(natives) };
        if (b.observe) {
          sets.observe_json = JSON.stringify(b.observe);
          sets.observe_native = b.nativeId;
          sets.pane_json = b.observe.pane ? JSON.stringify(b.observe.pane) : null;
          const cwd = (b.observe as { cwd?: unknown }).cwd;
          if (typeof cwd === 'string' && cwd) sets.cwd = cwd;
        }
        this.update(key, sets);
        break;
      }
      // What the harness reports running: the latest report wins.
      case 'session.ready':
        if (b.model) this.update(key, { model_id: b.model, model_harness: e.harness });
        break;
      case 'model.fallback':
        this.update(key, { model_id: b.to, model_harness: e.harness });
        break;
      case 'permission.mode':
        if (b.model) this.update(key, { model_id: b.model, model_harness: e.harness });
        break;
      case 'turn.started': {
        // A turn on another instance, or planning another model than the turn before (`/model`, a
        // preset): that is what runs now until a report says more. The same plan again keeps the
        // report; a turn with no plan (one the harness's own terminal started) says nothing.
        if (!b.run?.model) break;
        const r = this.raw(key);
        const planned = b.run.model;
        if (r?.model_harness !== e.harness || r?.model_planned !== planned) this.update(key, { model_id: planned, model_harness: e.harness, model_planned: planned });
        break;
      }
    }
  }

  get(key: string): IndexRow | undefined {
    const r = this.raw(key);
    if (!r) return undefined;
    const s = (c: string) => (typeof r[c] === 'string' && r[c] !== '' ? (r[c] as string) : undefined);
    const out: IndexRow = { sessionKey: key, natives: parse<Record<string, string>>(r.natives_json) ?? {}, seq: typeof r.seq === 'number' ? r.seq : 0, placed: r.placed === 1 };
    const put = <K extends keyof IndexRow>(k: K, v: IndexRow[K] | undefined) => {
      if (v !== undefined) out[k] = v;
    };
    put('cwd', s('cwd'));
    put('observe', parse<ObserveDeclaration>(r.observe_json));
    put('observeNative', s('observe_native'));
    put('pane', parse<ObservePane>(r.pane_json));
    put('modelId', s('model_id'));
    put('modelHarness', s('model_harness'));
    return out;
  }

  private raw(key: string): Raw | undefined {
    return this.q.get.get(key) as Raw | undefined;
  }

  private update(key: string, sets: Record<string, string | number | null>): void {
    const cols = Object.keys(sets);
    if (!cols.length) return;
    const sql = `UPDATE session_index SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE session_key = ?`;
    let st = this.setters.get(sql);
    if (!st) this.setters.set(sql, (st = this.db.prepare(sql)));
    st.run(...cols.map((c) => sets[c]!), key);
  }
}

function parse<T>(v: string | number | null | undefined): T | undefined {
  if (typeof v !== 'string' || v === '') return undefined;
  try {
    return JSON.parse(v) as T;
  } catch {
    return undefined;
  }
}
