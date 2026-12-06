import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { routeKey, type BodyOf, type ContextUsage, type ObserveDeclaration, type ObservePane, type SessionCounts, type SessionEvent } from '@agents-io/protocol';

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
 * - For listing earlier sessions (feature `sessions.past`, §4.2): when the session began and last
 *   changed (its first and latest durable event), what `session.placed` said (agent, machine, kind,
 *   title), the first line of its first input and every native id it was ever bound to (a harness
 *   may bind a session to a new native id mid-way; the listing lists each of them once, as hosted). A database from before these columns gets them
 *   added at open and filled by one scan of each log (a trimmed log: from what is left); `listed_seq`
 *   says how far they are folded, so a row an older daemon moved on (after a rollback) is caught up too.
 * - Whether the session is put away (feature `session.archive`, PL-11): `archived_at`, the time of
 *   the `session.archived { archived: true }` in force, cleared by one with `false` and by any
 *   `input.admitted` but `observe_only` (an input it took puts it back). `archived_seq` says how far
 *   that is folded: a table from before the column has no such event in any log (only a daemon
 *   with the column writes it), so the column starts empty and folded up to each row's seq; a row
 *   an older daemon moved on (an input it admitted after a rollback) is caught up from there.
 * - What the latest launch got from the owner's launch material (docs/design/launch-material,
 *   PL-12): `launch_json`, folded from `launch.material` (the latest wins). A table from before the
 *   column gets it added at open, empty: only a daemon with the column writes the event (an executor
 *   sends it only to a host that lists the feature), so no older log has one.
 */

/** Folded start record from `session.started` (or synthesized from pre-feature logs), kept in `origin_json` / `start_json`. */
export type IndexedStart = Omit<BodyOf<'session.started'>, 't'> & {
  /** Event timestamp (epoch ms) when recorded. */
  at?: number;
  /** True when synthesized from pre-feature events (without a `session.started` event). */
  synthesized?: true;
};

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
  /** Feature `sessions.past`: what `session.placed` said (the latest), when it began and last changed (epoch ms), the first line of its first input (80 characters). */
  agent?: string;
  machine?: string;
  kind?: string;
  title?: string;
  firstLine?: string;
  createdAt?: number;
  lastAt?: number;
  /** Feature `session.archive`: when it was put away (the `session.archived` event's `ts`); absent when it is not. */
  archivedAt?: number;
  /** When the session ended (epoch ms of its `notice { code: 'session_ended' }`, cleared on a new `session.bound`); absent while not ended. */
  endedAt?: number;
  /** Feature `session.rename` (SI-2): the person's title from the latest `session.titled`, and its event seq. */
  renamedTitle?: string;
  renamedSeq?: number;
  /** Latest non-local reply route from `turn.started.replyRoute` (for `AdminSession.conversation`, no whole-log read). */
  lastRoute?: string;
  /** Launch material (PL-12): what the latest `launch.material` said (never the text); `at` its time. */
  launch?: { state: 'applied' | 'skipped'; rev?: string; ignored?: string[]; reason?: string; at: number };
  /** Feature `session.info` (SI-3): first start record (origin), latest start record, latest permission mode, and event counts. */
  origin?: IndexedStart;
  start?: IndexedStart;
  permissionMode?: string;
  counts?: SessionCounts;
  /** Feature `session.context`: latest single-message context window occupancy from `usage.context`. */
  context?: ContextUsage;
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

/** Columns added for listing earlier sessions (feature `sessions.past`): added to an older table at open, then filled from the logs. */
const LISTING_COLUMNS = ['agent TEXT', 'machine TEXT', 'kind TEXT', 'title TEXT', 'first_line TEXT', 'created_at INTEGER', 'last_at INTEGER', 'bound_json TEXT', 'listed_seq INTEGER'] as const;

/** Columns added for archiving (feature `session.archive`): added to an older table at open, already folded (no log has the event yet). */
const ARCHIVE_COLUMNS = ['archived_at INTEGER', 'archived_seq INTEGER'] as const;

/** The column added for launch material (PL-12): added to an older table at open, empty (no older log has the event). */
const LAUNCH_COLUMNS = ['launch_json TEXT'] as const;

/** Columns added for session rename (feature `session.rename`, SI-2): added to an older table at open, empty (no older log has the event). */
const RENAME_COLUMNS = ['renamed_title TEXT', 'renamed_seq INTEGER'] as const;

/** Columns added for `AdminSession.conversation` (SI-1): folded from `turn.started.replyRoute`, caught up on older tables at open. */
const ROUTE_COLUMNS = ['last_route TEXT', 'route_seq INTEGER'] as const;

/** Columns added for `session.info` (SI-3): first start (`origin_json`), latest start (`start_json`), permission mode, counts, and catch-up seq. */
const INFO_COLUMNS = ['origin_json TEXT', 'start_json TEXT', 'perm_mode TEXT', 'counts_json TEXT', 'info_seq INTEGER'] as const;

/** Columns added for session end tracking (`ended_at` from `notice { code: 'session_ended' }`, cleared on `session.bound`, and catch-up seq). */
const ENDED_COLUMNS = ['ended_at INTEGER', 'ended_seq INTEGER'] as const;

/** Columns added for `session.context` and extended counts (`compactions`, `outputTokens`, cumulative output watermark, dedup compaction id, catch-up seqs). */
const CONTEXT_COLUMNS = ['context_json TEXT', 'context_seq INTEGER', 'counts_ext_seq INTEGER', 'output_cum INTEGER', 'last_compaction_id TEXT'] as const;

/** A listing's position (`sessions.past`): newest first by `last_at`, then by key. */
export interface IndexPosition {
  lastAt: number;
  sessionKey: string;
}

const FIRST_LINE_MAX = 80;

type Raw = Record<string, string | number | null>;

/** Column groups a dirty row's rebuild keeps from the old row when the log it still has says nothing of them. */
const KEPT_GROUPS = [['cwd'], ['observe_json', 'observe_native', 'pane_json'], ['model_id', 'model_harness', 'model_planned'], ['agent'], ['machine'], ['kind'], ['title'], ['first_line'], ['launch_json'], ['last_route'], ['origin_json'], ['start_json'], ['perm_mode'], ['counts_json'], ['context_json']] as const;

/** A hand-opened observed terminal session (not a pane-hosted session agents-io started itself). */
const isObserved = (v: ObserveDeclaration | undefined): boolean => v !== undefined && v.origin !== 'pane';

/** Fold output token counts from a durable `usage` payload into `counts.outputTokens`, keeping cumulative snapshots separate from per-turn deltas. */
function applyOutputTokens(counts: SessionCounts, raw: unknown, prevCum: number): { changed: boolean; nextCum: number } {
  if (!raw || typeof raw !== 'object') return { changed: false, nextCum: prevCum };
  const u = raw as Record<string, unknown>;
  // Cumulative snapshot (Codex app-server `total.outputTokens` or rollout fallback `total.output_tokens`).
  const total = u.total as Record<string, unknown> | undefined;
  if (total && typeof total === 'object') {
    const cumRaw =
      typeof total.outputTokens === 'number' && Number.isFinite(total.outputTokens) && total.outputTokens >= 0
        ? total.outputTokens
        : typeof total.output_tokens === 'number' && Number.isFinite(total.output_tokens) && total.output_tokens >= 0
          ? total.output_tokens
          : undefined;
    if (cumRaw !== undefined) {
      const cur = Math.round(cumRaw);
      const delta = cur >= prevCum ? cur - prevCum : cur;
      if (delta > 0) {
        counts.outputTokens = (counts.outputTokens ?? 0) + delta;
        return { changed: true, nextCum: cur };
      }
      return { changed: cur !== prevCum, nextCum: cur };
    }
    return { changed: false, nextCum: prevCum };
  }
  // Incremental per-turn or per-request delta (`output_tokens`, `usage.output_tokens`, `outputTokens`).
  const inner = u.usage && typeof u.usage === 'object' ? (u.usage as Record<string, unknown>) : undefined;
  const delta =
    typeof u.output_tokens === 'number' && Number.isFinite(u.output_tokens) && u.output_tokens > 0
      ? u.output_tokens
      : inner && typeof inner.output_tokens === 'number' && Number.isFinite(inner.output_tokens) && inner.output_tokens > 0
        ? inner.output_tokens
        : typeof u.outputTokens === 'number' && Number.isFinite(u.outputTokens) && u.outputTokens > 0
          ? u.outputTokens
          : undefined;
  if (delta !== undefined) {
    counts.outputTokens = (counts.outputTokens ?? 0) + Math.round(delta);
    return { changed: true, nextCum: prevCum };
  }
  return { changed: false, nextCum: prevCum };
}

export class SessionIndex {
  private readonly q: Record<'get' | 'touch' | 'ensure' | 'all' | 'dirty' | 'drop' | 'times' | 'page' | 'natives' | 'archived' | 'archivedAt' | 'routed' | 'infoed' | 'ended' | 'contexted' | 'countsExted', StatementSync>;
  private readonly setters = new Map<string, StatementSync>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly src: IndexSources,
  ) {
    const existed = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_index'").get() !== undefined;
    this.db.exec(DDL);
    // A table from before the listing columns: they are added, and filled from the logs below.
    const have = new Set((this.db.prepare('PRAGMA table_info(session_index)').all() as { name: string }[]).map((c) => c.name));
    const missing = LISTING_COLUMNS.filter((c) => !have.has(c.split(' ')[0]!));
    for (const c of missing) this.db.exec(`ALTER TABLE session_index ADD COLUMN ${c}`);
    // A table from before archiving: no log has a `session.archived` yet (only a daemon with these columns writes one), so every row is folded up to its seq.
    const archiveMissing = ARCHIVE_COLUMNS.filter((c) => !have.has(c.split(' ')[0]!));
    for (const c of archiveMissing) this.db.exec(`ALTER TABLE session_index ADD COLUMN ${c}`);
    if (existed && archiveMissing.length) this.db.exec('UPDATE session_index SET archived_seq = seq');
    for (const c of LAUNCH_COLUMNS) if (!have.has(c.split(' ')[0]!)) this.db.exec(`ALTER TABLE session_index ADD COLUMN ${c}`);
    for (const c of RENAME_COLUMNS) if (!have.has(c.split(' ')[0]!)) this.db.exec(`ALTER TABLE session_index ADD COLUMN ${c}`);
    for (const c of ROUTE_COLUMNS) if (!have.has(c.split(' ')[0]!)) this.db.exec(`ALTER TABLE session_index ADD COLUMN ${c}`);
    for (const c of INFO_COLUMNS) if (!have.has(c.split(' ')[0]!)) this.db.exec(`ALTER TABLE session_index ADD COLUMN ${c}`);
    for (const c of ENDED_COLUMNS) if (!have.has(c.split(' ')[0]!)) this.db.exec(`ALTER TABLE session_index ADD COLUMN ${c}`);
    for (const c of CONTEXT_COLUMNS) if (!have.has(c.split(' ')[0]!)) this.db.exec(`ALTER TABLE session_index ADD COLUMN ${c}`);
    // The listing's order (`page`), without a scan and sort of the whole table.
    this.db.exec('CREATE INDEX IF NOT EXISTS session_index_listing ON session_index (last_at DESC, session_key ASC)');
    this.q = {
      get: this.db.prepare('SELECT * FROM session_index WHERE session_key = ?'),
      // Every durable event: the row exists and its seq moves on (so does how far archiving, routes, info, end, and context are folded: `foldOne` folds them too).
      touch: this.db.prepare(
        'INSERT INTO session_index (session_key, seq, archived_seq, route_seq, info_seq, ended_seq, context_seq, counts_ext_seq) VALUES (?1, ?2, ?2, ?2, ?2, ?2, ?2, ?2) ON CONFLICT(session_key) DO UPDATE SET seq = MAX(seq, excluded.seq), archived_seq = MAX(COALESCE(archived_seq, 0), excluded.seq), route_seq = MAX(COALESCE(route_seq, 0), excluded.seq), info_seq = MAX(COALESCE(info_seq, 0), excluded.seq), ended_seq = MAX(COALESCE(ended_seq, 0), excluded.seq), context_seq = MAX(COALESCE(context_seq, 0), excluded.seq), counts_ext_seq = MAX(COALESCE(counts_ext_seq, 0), excluded.seq)',
      ),
      ensure: this.db.prepare('INSERT OR IGNORE INTO session_index (session_key) VALUES (?)'),
      all: this.db.prepare('SELECT session_key, seq, dirty, listed_seq, archived_seq, route_seq, info_seq, ended_seq, context_seq, counts_ext_seq, observe_json, model_planned, first_line FROM session_index'),
      dirty: this.db.prepare('INSERT INTO session_index (session_key, dirty) VALUES (?, 1) ON CONFLICT(session_key) DO UPDATE SET dirty = 1'),
      drop: this.db.prepare('DELETE FROM session_index WHERE session_key = ?'),
      // Every durable event's time: the first is when the session began, the latest when it last changed.
      times: this.db.prepare(
        'UPDATE session_index SET created_at = CASE WHEN ?1 IS NULL THEN created_at ELSE MIN(COALESCE(created_at, ?1), ?1) END, last_at = CASE WHEN ?1 IS NULL THEN last_at ELSE MAX(COALESCE(last_at, ?1), ?1) END, listed_seq = MAX(COALESCE(listed_seq, 0), ?3) WHERE session_key = ?2',
      ),
      page: this.db.prepare(
        'SELECT session_key FROM session_index WHERE last_at IS NOT NULL AND (?1 IS NULL OR last_at < ?1 OR (last_at = ?1 AND session_key > ?2)) ORDER BY last_at DESC, session_key ASC LIMIT ?3',
      ),
      natives: this.db.prepare('SELECT session_key, machine, natives_json, observe_native, bound_json FROM session_index WHERE natives_json IS NOT NULL OR observe_native IS NOT NULL OR bound_json IS NOT NULL'),
      archived: this.db.prepare('UPDATE session_index SET archived_seq = MAX(COALESCE(archived_seq, 0), ?1) WHERE session_key = ?2'),
      archivedAt: this.db.prepare('SELECT archived_at FROM session_index WHERE session_key = ?'),
      routed: this.db.prepare('UPDATE session_index SET route_seq = MAX(COALESCE(route_seq, 0), ?1) WHERE session_key = ?2'),
      infoed: this.db.prepare('UPDATE session_index SET info_seq = MAX(COALESCE(info_seq, 0), ?1) WHERE session_key = ?2'),
      ended: this.db.prepare('UPDATE session_index SET ended_seq = MAX(COALESCE(ended_seq, 0), ?1) WHERE session_key = ?2'),
      contexted: this.db.prepare('UPDATE session_index SET context_seq = MAX(COALESCE(context_seq, 0), ?1) WHERE session_key = ?2'),
      countsExted: this.db.prepare('UPDATE session_index SET counts_ext_seq = MAX(COALESCE(counts_ext_seq, 0), ?1) WHERE session_key = ?2'),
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
    const have = new Map(
      (this.q.all.all() as { session_key: string; seq: number; dirty: number; listed_seq: number | null; archived_seq: number | null; route_seq: number | null; info_seq: number | null; ended_seq: number | null; context_seq: number | null; counts_ext_seq: number | null; observe_json: string | null; model_planned: string | null; first_line: string | null }[]).map((r) => [r.session_key, r]),
    );
    const heads = this.src.heads();
    for (const [key, head] of heads) {
      const row = have.get(key);
      const observedRow = row !== undefined && isObserved(parse<ObserveDeclaration>(row.observe_json));
      const staleObservedModel = row !== undefined && row.model_planned !== null && observedRow;
      // Each session in its own savepoint: one that fails is left as it was, marked dirty.
      this.db.exec('SAVEPOINT session_index_row');
      try {
        if (row !== undefined && !fresh) {
          if (row.dirty || staleObservedModel) this.rebuild(key, staleObservedModel);
          else {
            // The listing columns of a row from before them (or one an older daemon moved on): from where they stopped, up to where the row is.
            const listed = row.listed_seq ?? 0;
            if (listed < row.seq) for (const e of this.src.read(key, listed)) if (e.seq <= row.seq && e.durability !== 'ephemeral') this.foldListing(e);
            // Whether it is archived, the same way (`archived_seq`): what an older daemon moved the row past.
            const archivedTo = row.archived_seq ?? 0;
            if (archivedTo < row.seq) for (const e of this.src.read(key, archivedTo)) if (e.seq <= row.seq && e.durability !== 'ephemeral') this.foldArchive(e, true);
            // Latest reply route (`route_seq`): for older tables before `last_route` existed.
            const routeTo = row.route_seq ?? 0;
            if (routeTo < row.seq) for (const e of this.src.read(key, routeTo)) if (e.seq <= row.seq && e.durability !== 'ephemeral') this.foldRoute(e, true);
            // Session info (`info_seq`): counts and `session.started` for older tables.
            const infoTo = row.info_seq ?? 0;
            if (infoTo < row.seq) {
              for (const e of this.src.read(key, infoTo)) if (e.seq <= row.seq && e.durability !== 'ephemeral') this.foldInfo(e, true);
            }
            // Ended state (`ended_seq`): `notice { code: 'session_ended' }` / `session.bound` for older tables.
            const endedTo = row.ended_seq ?? 0;
            if (endedTo < row.seq) {
              for (const e of this.src.read(key, endedTo)) if (e.seq <= row.seq && e.durability !== 'ephemeral') this.foldEnded(e, true);
            }
            // Context fullness (`context_seq`): latest `usage.context` for older tables.
            const contextTo = row.context_seq ?? 0;
            if (contextTo < row.seq) {
              for (const e of this.src.read(key, contextTo)) if (e.seq <= row.seq && e.durability !== 'ephemeral') this.foldContext(e, true);
            }
            // Extended counters (`counts_ext_seq`): `compactions` and `outputTokens` backfilled without double-counting the original five counters.
            const countsExtTo = row.counts_ext_seq ?? 0;
            if (countsExtTo < row.seq) {
              for (const e of this.src.read(key, countsExtTo)) if (e.seq <= row.seq && e.durability !== 'ephemeral') this.foldCountsExt(e, true);
            }
            if (head > row.seq) for (const e of this.src.read(key, row.seq)) this.fold(e);
            // Backfill `first_line` for observed rows folded before `user_message` items populated it.
            if (observedRow && this.raw(key)?.first_line == null) {
              for (const e of this.src.read(key, 0)) {
                if (e.durability === 'ephemeral') continue;
                const line = promptFirstLine(e);
                if (line !== undefined) {
                  this.update(key, { first_line: line });
                  break;
                }
              }
            }
          }
        } else this.buildRow(key);
        this.db.exec('RELEASE session_index_row');
      } catch (e) {
        this.db.exec('ROLLBACK TO session_index_row');
        this.db.exec('RELEASE session_index_row');
        this.q.dirty.run(key);
        this.src.warn?.(key, (e as Error).message);
      }
    }
    // Stale observed rows whose log was trimmed away completely: drop the poisoned plan without waiting for a log entry.
    if (!fresh) {
      for (const [key, row] of have) {
        if (heads.has(key) || row.model_planned === null || !isObserved(parse<ObserveDeclaration>(row.observe_json))) continue;
        const old = this.raw(key);
        if (!old) continue;
        const sets: Record<string, string | number | null> = { model_planned: null };
        if (old.model_id === old.model_planned) {
          sets.model_id = null;
          sets.model_harness = null;
        }
        this.update(key, sets);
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
    const events = this.src.read(key, 0);
    for (const e of events) {
      this.fold(e);
      if (e.body.t !== 'topic.changed' && e.body.t !== 'session.titled' && e.body.t !== 'session.started') ran = true;
    }
    this.fill(key, ran);
  }

  /** A row a fold failed on (or a stale observed row being healed), built again from its log; what the log no longer has (trimmed) is kept from the old row. */
  private rebuild(key: string, dropPlannedModel = false): void {
    const old = this.raw(key)!;
    this.q.drop.run(key);
    this.buildRow(key);
    const now = this.raw(key)!;
    const sets: Record<string, string | number | null> = {};
    for (const group of KEPT_GROUPS) {
      if (dropPlannedModel && group[0] === 'model_id') {
        // An observed row healed from a poisoned `model_planned`: only keep a trimmed-away
        // report (`model_id !== model_planned`), never the plan itself.
        if (now.model_id === null && old.model_id !== null && old.model_id !== undefined && old.model_id !== old.model_planned) {
          sets.model_id = old.model_id;
          sets.model_harness = old.model_harness ?? null;
        }
        continue;
      }
      if (group.every((c) => now[c] === null) && group.some((c) => old[c] !== null)) for (const c of group) sets[c] = old[c] ?? null;
    }
    const natives = { ...(parse<Record<string, string>>(old.natives_json) ?? {}), ...(parse<Record<string, string>>(now.natives_json) ?? {}) };
    if (Object.keys(natives).length) sets.natives_json = JSON.stringify(natives);
    // Every native id it was bound to: the old row's and the log's.
    const bound = [...new Set([...(parse<string[]>(old.bound_json) ?? []), ...(parse<string[]>(now.bound_json) ?? [])])];
    if (bound.length) sets.bound_json = JSON.stringify(bound);
    if (old.placed === 1) sets.placed = 1;
    const retained = this.src.read(key, 0).filter((e) => e.durability !== 'ephemeral');
    const trimmed = retained.length === 0 || retained[0]!.seq > 1;
    // Archived: the old row's when the log it still has says nothing of it (its `session.archived` trimmed away, no input since).
    if (typeof old.archived_at === 'number' && now.archived_at === null && !retained.some((e) => archiveChange(e) !== undefined)) sets.archived_at = old.archived_at;
    // Ended: the old row's when the log it still has holds neither `session_ended` nor a later `session.bound`.
    if (typeof old.ended_at === 'number' && now.ended_at === null && !retained.some((e) => e.body.t === 'session.bound' || (e.body.t === 'notice' && e.body.code === 'session_ended'))) sets.ended_at = old.ended_at;
    // Renamed title (SI-2): the old row's when the log it still has holds no `session.titled` (its rename was trimmed away).
    if (typeof old.renamed_title === 'string' && now.renamed_title === null && !retained.some((e) => e.body.t === 'session.titled')) {
      sets.renamed_title = old.renamed_title;
      if (typeof old.renamed_seq === 'number') sets.renamed_seq = old.renamed_seq;
    }
    // Original launch & cumulative counts (SI-3): when the log was trimmed before seq 1, never let the retained
    // suffix overwrite an earlier `origin_json` or undercount `counts_json`.
    if (trimmed) {
      if (typeof old.origin_json === 'string') sets.origin_json = old.origin_json;
      const oldCounts = parse<SessionCounts>(old.counts_json);
      if (oldCounts) {
        const oldSeq = typeof old.seq === 'number' ? old.seq : 0;
        const merged: SessionCounts = { ...oldCounts };
        let cum = typeof old.output_cum === 'number' ? old.output_cum : 0;
        let lastCmp = typeof old.last_compaction_id === 'string' ? old.last_compaction_id : undefined;
        for (const e of retained) {
          if (e.seq <= oldSeq) continue;
          const b = e.body;
          if (b.t === 'input.admitted' && b.disposition !== 'observe_only') merged.messages++;
          else if (b.t === 'turn.started') merged.turns++;
          else if (b.t === 'item.completed') {
            merged.steps++;
            if (b.item.type === 'subagent') merged.subagents++;
          } else if (b.t === 'session.compacted' && b.status === 'completed') {
            if (!b.compactionId || b.compactionId !== lastCmp) {
              merged.compactions = (merged.compactions ?? 0) + 1;
              if (b.compactionId) lastCmp = b.compactionId;
            }
          } else if (b.t === 'request.opened') merged.requests++;
          else if (b.t === 'session.bound') cum = 0;
          else if (b.t === 'usage') cum = applyOutputTokens(merged, b.usage, cum).nextCum;
        }
        sets.counts_json = JSON.stringify(merged);
        sets.output_cum = cum;
        if (lastCmp !== undefined) sets.last_compaction_id = lastCmp;
      }
    }
    // When it began: the earlier of the two (a trimmed log's first event is later than the session's).
    if (typeof old.created_at === 'number' && (typeof now.created_at !== 'number' || old.created_at < now.created_at)) sets.created_at = old.created_at;
    if (typeof old.last_at === 'number' && (typeof now.last_at !== 'number' || old.last_at > now.last_at)) sets.last_at = old.last_at;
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
    this.foldListing(e);
    this.foldArchive(e, false);
    this.foldRoute(e, false);
    this.foldInfo(e, false);
    this.foldEnded(e, false);
    this.foldContext(e, false);
    this.foldCountsExt(e, false);
    const b = e.body;
    switch (b.t) {
      case 'session.placed':
        this.update(key, { placed: 1, ...(b.cwd !== undefined ? { cwd: b.cwd } : {}) });
        break;
      case 'session.titled':
        this.update(key, { renamed_title: b.title, renamed_seq: b.title !== null ? e.seq : null });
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
          if (isObserved(b.observe) && row?.model_planned !== null && row?.model_planned !== undefined) {
            sets.model_planned = null;
            if (row.model_id === row.model_planned) {
              sets.model_id = null;
              sets.model_harness = null;
            }
          }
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
      // What the latest launch got from the owner's launch material (PL-12): names and a rev, never the text.
      case 'launch.material':
        this.update(key, {
          launch_json: JSON.stringify({
            state: b.state,
            ...(b.rev !== undefined ? { rev: b.rev } : {}),
            ...(b.ignored?.length ? { ignored: b.ignored } : {}),
            ...(b.reason !== undefined ? { reason: b.reason } : {}),
            at: typeof e.ts === 'number' && Number.isFinite(e.ts) ? Math.floor(e.ts) : 0,
          }),
        });
        break;
      case 'turn.started': {
        // A turn on another instance, or planning another model than the turn before (`/model`, a
        // preset): that is what runs now until a report says more. The same plan again keeps the
        // report; a turn with no plan (one the harness's own terminal started) says nothing.
        // An observed (hand-opened) session runs whatever its person chose: a plan means nothing.
        if (!b.run?.model) break;
        const r = this.raw(key);
        if (isObserved(parse<ObserveDeclaration>(r?.observe_json))) break;
        const planned = b.run.model;
        if (r?.model_harness !== e.harness || r?.model_planned !== planned) this.update(key, { model_id: planned, model_harness: e.harness, model_planned: planned });
        break;
      }
    }
  }

  /**
   * What a listing of earlier sessions reads of one event (feature `sessions.past`): its time, what
   * `session.placed` says (the latest wins), and the first line of the first input a turn was asked
   * for (not one kept only as context). Folding the same event again changes nothing.
   */
  private foldListing(e: SessionEvent): void {
    const key = e.sessionKey;
    // Putting a session away/back, renaming it, or recording a start is not activity: its times stay (it keeps its place in the listing; a rebuild gives the same, the rule is the event's type).
    const ts = e.body.t !== 'session.archived' && e.body.t !== 'session.titled' && e.body.t !== 'session.started' && typeof e.ts === 'number' && Number.isFinite(e.ts) ? Math.floor(e.ts) : null;
    this.q.times.run(ts, key, e.seq);
    const b = e.body;
    if (b.t === 'session.placed') {
      const sets: Record<string, string> = { machine: b.machine };
      if (b.agent !== undefined) sets.agent = b.agent;
      if (b.kind !== undefined) sets.kind = b.kind;
      if (b.title !== undefined) sets.title = b.title;
      this.update(key, sets);
    } else if (b.t === 'session.bound') {
      // Kept, never replaced: an earlier native id of the session is still its own.
      const bound = parse<string[]>(this.raw(key)?.bound_json) ?? [];
      if (!bound.includes(b.nativeId)) this.update(key, { bound_json: JSON.stringify([...bound, b.nativeId]) });
    } else {
      const line = promptFirstLine(e);
      if (line !== undefined) {
        const r = this.raw(key);
        if (r?.first_line === null || r?.first_line === undefined) this.update(key, { first_line: line });
      }
    }
  }

  /**
   * Whether the session is archived (feature `session.archive`, PL-11), from one event:
   * `session.archived` sets or clears `archived_at`; an input it admitted (not `observe_only`) clears
   * it. Every event moves `archived_seq` on (`touch` does when `fold` runs; `catchUp`: here).
   * Folding the same event again changes nothing.
   */
  private foldArchive(e: SessionEvent, catchUp: boolean): void {
    const change = archiveChange(e);
    const sets: Record<string, number | null> = {};
    if (change === true) {
      // Archived since the first `session.archived` of a run of them (the daemon writes none for no change).
      if (this.raw(e.sessionKey)?.archived_at == null) sets.archived_at = typeof e.ts === 'number' && Number.isFinite(e.ts) ? Math.floor(e.ts) : Date.now();
    } else if (change === false) sets.archived_at = null;
    if (catchUp) this.q.archived.run(e.seq, e.sessionKey);
    this.update(e.sessionKey, sets);
  }

  /** Latest reply route from `turn.started.replyRoute` (for `AdminSession.conversation`, no whole-log read). */
  private foldRoute(e: SessionEvent, catchUp: boolean): void {
    const b = e.body;
    if (b.t === 'turn.started' && b.replyRoute) {
      this.update(e.sessionKey, { last_route: b.replyRoute.channel === 'local' ? null : routeKey(b.replyRoute) });
    }
    if (catchUp) this.q.routed.run(e.seq, e.sessionKey);
  }

  /**
   * Feature `session.info` (SI-3): fold `session.started` into `origin_json` (first) and `start_json`
   * (latest), backfill reported `model`/`version` onto `origin_json` from `session.ready` and
   * `permission.mode`, track latest `perm_mode`, and increment the five session counters.
   */
  private foldInfo(e: SessionEvent, catchUp: boolean): void {
    const key = e.sessionKey;
    const b = e.body;
    const sets: Record<string, string | number | null> = {};
    const raw = this.raw(key);

    if (b.t === 'session.started') {
      const { t: _t, ...rest } = b;
      const rec: IndexedStart = { ...rest, at: typeof e.ts === 'number' && Number.isFinite(e.ts) ? Math.floor(e.ts) : Date.now() };
      sets.start_json = JSON.stringify(rec);
      const curOrigin = parse<IndexedStart>(raw?.origin_json);
      if ((!curOrigin || curOrigin.synthesized) && !b.restart) sets.origin_json = JSON.stringify(rec);
      if (b.permissionMode) sets.perm_mode = b.permissionMode;
    } else if (b.t === 'session.ready') {
      const origin = parse<IndexedStart>(raw?.origin_json);
      if (origin) {
        let changed = false;
        const next = { ...origin };
        if (b.model && (!next.model || next.modelFrom === 'asked')) {
          next.model = b.model;
          next.modelFrom = 'reported';
          changed = true;
        }
        if (b.version && (!next.version || next.versionFrom === 'probe')) {
          next.version = b.version;
          next.versionFrom = 'reported';
          changed = true;
        }
        if (changed) sets.origin_json = JSON.stringify(next);
      }
      if (b.version) {
        const start = parse<IndexedStart>(raw?.start_json);
        if (start && start.version !== b.version) {
          sets.start_json = JSON.stringify({ ...start, version: b.version, versionFrom: 'reported' });
        }
      }
    } else if (b.t === 'permission.mode') {
      sets.perm_mode = b.mode;
      const origin = parse<IndexedStart>(raw?.origin_json);
      if (origin) {
        let changed = false;
        const next = { ...origin };
        if (b.model && (!next.model || next.modelFrom === 'asked')) {
          next.model = b.model;
          next.modelFrom = 'reported';
          changed = true;
        }
        if (!next.permissionMode && b.mode) {
          next.permissionMode = b.mode;
          changed = true;
        }
        if (changed) sets.origin_json = JSON.stringify(next);
      }
    }

    // Original five counters (SI-3): input.admitted (non-observe_only), turn.started, item.completed, request.opened, subagent items.
    // Extended counters (`compactions`, `outputTokens`) are folded separately under `counts_ext_seq` (`foldCountsExt`) so upgraded indexes backfill them without double-counting.
    const counts = parse<SessionCounts>(raw?.counts_json) ?? { messages: 0, turns: 0, steps: 0, requests: 0, subagents: 0 };
    let countChanged = raw?.counts_json == null;
    if (b.t === 'input.admitted' && b.disposition !== 'observe_only') {
      counts.messages++;
      countChanged = true;
    } else if (b.t === 'turn.started') {
      counts.turns++;
      countChanged = true;
    } else if (b.t === 'item.completed') {
      counts.steps++;
      if (b.item.type === 'subagent') counts.subagents++;
      countChanged = true;
    } else if (b.t === 'request.opened') {
      counts.requests++;
      countChanged = true;
    }
    if (countChanged) sets.counts_json = JSON.stringify(counts);

    if (catchUp) this.q.infoed.run(e.seq, key);
    this.update(key, sets);
  }

  /** Fold extended counters (`compactions` and `outputTokens`) under their own checkpoint (`counts_ext_seq`) for PL-6 upgrade safety. */
  private foldCountsExt(e: SessionEvent, catchUp: boolean): void {
    const key = e.sessionKey;
    const b = e.body;
    const raw = this.raw(key);
    const sets: Record<string, string | number | null> = {};
    if (b.t === 'session.bound') {
      if (raw?.output_cum !== 0) sets.output_cum = 0;
    } else if (b.t === 'session.compacted' && b.status === 'completed') {
      const prevId = typeof raw?.last_compaction_id === 'string' ? raw.last_compaction_id : undefined;
      if (!b.compactionId || b.compactionId !== prevId) {
        const counts = parse<SessionCounts>(raw?.counts_json) ?? { messages: 0, turns: 0, steps: 0, requests: 0, subagents: 0 };
        counts.compactions = (counts.compactions ?? 0) + 1;
        sets.counts_json = JSON.stringify(counts);
        if (b.compactionId) sets.last_compaction_id = b.compactionId;
      }
    } else if (b.t === 'usage') {
      const counts = parse<SessionCounts>(raw?.counts_json) ?? { messages: 0, turns: 0, steps: 0, requests: 0, subagents: 0 };
      const prevCum = typeof raw?.output_cum === 'number' ? raw.output_cum : 0;
      const r = applyOutputTokens(counts, b.usage, prevCum);
      if (r.changed) sets.counts_json = JSON.stringify(counts);
      if (r.nextCum !== prevCum) sets.output_cum = r.nextCum;
    }
    if (catchUp) this.q.countsExted.run(e.seq, key);
    this.update(key, sets);
  }

  /** Fold session end state: `notice { code: 'session_ended' }` records `ended_at`; a new `session.bound` clears it. */
  private foldEnded(e: SessionEvent, catchUp: boolean): void {
    const b = e.body;
    if (b.t === 'notice' && b.code === 'session_ended') {
      const ts = typeof e.ts === 'number' && Number.isFinite(e.ts) ? Math.floor(e.ts) : Date.now();
      this.update(e.sessionKey, { ended_at: ts });
    } else if (b.t === 'session.bound') {
      this.update(e.sessionKey, { ended_at: null });
    }
    if (catchUp) this.q.ended.run(e.seq, e.sessionKey);
  }

  /** Fold latest single-message context window occupancy (`usage.context`, feature `session.context`). */
  private foldContext(e: SessionEvent, catchUp: boolean): void {
    const b = e.body;
    if (b.t === 'usage' && b.context && typeof b.context.used === 'number' && Number.isInteger(b.context.used) && b.context.used >= 0) {
      const limit = typeof b.context.limit === 'number' && Number.isInteger(b.context.limit) && b.context.limit >= 1 ? b.context.limit : undefined;
      const updatedAt =
        typeof b.context.updatedAt === 'number' && Number.isFinite(b.context.updatedAt)
          ? Math.floor(b.context.updatedAt)
          : typeof e.ts === 'number' && Number.isFinite(e.ts)
            ? Math.floor(e.ts)
            : Date.now();
      const ctx: ContextUsage = { used: b.context.used, ...(limit !== undefined ? { limit } : {}), updatedAt };
      this.update(e.sessionKey, { context_json: JSON.stringify(ctx) });
    }
    if (catchUp) this.q.contexted.run(e.seq, e.sessionKey);
  }

  /**
   * Sessions newest first (feature `sessions.past`): by when they last changed, then by key, after
   * `before`, at most `limit`. Sessions with no event (prepared, never opened) are not listed.
   */
  page(before: IndexPosition | undefined, limit: number): string[] {
    return (this.q.page.all(before?.lastAt ?? null, before?.sessionKey ?? '', limit) as { session_key: string }[]).map((r) => r.session_key);
  }

  /**
   * Every session's native ids, each it was ever bound to, and where `session.placed` last said it
   * ran (feature `sessions.past`: a native session a hosted one was bound to is listed once, as hosted).
   */
  natives(): { sessionKey: string; machine?: string; nativeIds: string[] }[] {
    return (this.q.natives.all() as { session_key: string; machine: string | null; natives_json: string | null; observe_native: string | null; bound_json: string | null }[]).map((r) => ({
      sessionKey: r.session_key,
      ...(r.machine ? { machine: r.machine } : {}),
      nativeIds: [...new Set([...(parse<string[]>(r.bound_json) ?? []), ...Object.values(parse<Record<string, string>>(r.natives_json) ?? {}), ...(r.observe_native ? [r.observe_native] : [])])],
    }));
  }

  /** Feature `session.archive`: when the session was put away, undefined when it is not (one column, not the whole row). */
  archivedAt(key: string): number | undefined {
    const v = (this.q.archivedAt.get(key) as { archived_at: number | null } | undefined)?.archived_at;
    return typeof v === 'number' ? v : undefined;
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
    put('agent', s('agent'));
    put('machine', s('machine'));
    put('kind', s('kind'));
    put('title', s('title'));
    put('firstLine', s('first_line'));
    put('createdAt', typeof r.created_at === 'number' ? r.created_at : undefined);
    put('lastAt', typeof r.last_at === 'number' ? r.last_at : undefined);
    put('archivedAt', typeof r.archived_at === 'number' ? r.archived_at : undefined);
    put('endedAt', typeof r.ended_at === 'number' ? r.ended_at : undefined);
    put('renamedTitle', s('renamed_title'));
    put('renamedSeq', typeof r.renamed_seq === 'number' ? r.renamed_seq : undefined);
    put('lastRoute', s('last_route'));
    put('launch', parse<NonNullable<IndexRow['launch']>>(r.launch_json));
    put('origin', parse<IndexedStart>(r.origin_json));
    put('start', parse<IndexedStart>(r.start_json));
    put('permissionMode', s('perm_mode'));
    put('counts', parse<SessionCounts>(r.counts_json));
    put('context', parse<ContextUsage>(r.context_json));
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

/**
 * What an event says of whether its session is archived (feature `session.archive`): `true` put
 * away, `false` put back (`session.archived { archived: false }`, or an input it admitted that is
 * not `observe_only` and carries the input: a person's, a scheduled or watch one, a harness's
 * delegation; not a failed turn's retry, which admits again an input it had taken already and
 * carries none), undefined nothing.
 */
export function archiveChange(e: SessionEvent): boolean | undefined {
  const b = e.body;
  if (b.t === 'session.archived') return b.archived;
  if (b.t === 'input.admitted' && b.disposition !== 'observe_only' && b.input !== undefined) return false;
  return undefined;
}

/** The first non-empty line of a text, collapsed and cut to 80 characters. */
export function firstLine(text: string): string | undefined {
  const line = text
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!line) return undefined;
  const t = line.replace(/\s+/g, ' ');
  return t.length > FIRST_LINE_MAX ? `${t.slice(0, FIRST_LINE_MAX - 1)}…` : t;
}

const SYNTHETIC_USER_TITLES = new Set(['a background task finished', 'a message from another agent', 'a system prompt']);

/** First-line summary from either a host-admitted input or an observed transcript `user_message` item. */
function promptFirstLine(e: SessionEvent): string | undefined {
  const b = e.body;
  if (b.t === 'input.admitted' && b.disposition !== 'observe_only' && b.input) {
    const text = b.input.content.flatMap((c) => (c.type === 'text' && typeof c.text === 'string' ? [c.text] : [])).join('\n');
    return firstLine(text);
  }
  if (b.t === 'item.completed' && b.item.type === 'user_message') {
    const hasFull = typeof b.item.inputSummary === 'string' && b.item.inputSummary.length > 0;
    if (!hasFull && SYNTHETIC_USER_TITLES.has(b.item.title)) return undefined;
    const raw = hasFull ? b.item.inputSummary! : b.item.title;
    const line = firstLine(raw);
    return line !== undefined && line !== '(empty)' ? line : undefined;
  }
  return undefined;
}

function parse<T>(v: string | number | null | undefined): T | undefined {
  if (typeof v !== 'string' || v === '') return undefined;
  try {
    return JSON.parse(v) as T;
  } catch {
    return undefined;
  }
}
