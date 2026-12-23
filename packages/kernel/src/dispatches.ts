import { randomUUID } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  DISPATCH_LIMIT_DEFAULT,
  DISPATCH_LIMIT_MAX,
  routeKey,
  type DispatchKind,
  type DispatchOutcome,
  type DispatchRecord,
  type DispatchState,
  type DispatchWaiter,
  type DispatchedQuery,
  type RunEnded,
  type Waiter,
} from '@agents-io/protocol';

/*
 * Durable dispatch records (feature `dispatches`, docs/HOSTS.md §4.37, INVARIANTS EX-9):
 * who dispatched whom, who waits on it, and how it ended. Lives in the daemon's shared SQLite
 * database alongside `DaemonRecords` and `WaitRegistry`, so records survive restarts.
 */

export type SettledDispatchState = 'completed' | 'failed' | 'cancelled' | 'timeout';

export interface RecordDispatchInput {
  id?: string;
  kind: DispatchKind;
  /** Parent session/native id for harness-spawned subagents (defaults to `by.sessionKey` when `kind === 'subagent'`). */
  parent?: string;
  by: {
    sessionKey?: string;
    principal?: string;
  };
  target: {
    sessionKey: string;
    runId?: string;
    label?: string;
  };
  waitId?: string;
  waiter: DispatchWaiter | null;
  createdAt?: number;
}

interface DispatchRow {
  id: string;
  kind: DispatchKind;
  parent: string | null;
  by_session: string | null;
  by_principal: string | null;
  target_session: string;
  run_id: string | null;
  label: string | null;
  wait_id: string | null;
  waiter_json: string | null;
  state: DispatchState;
  outcome_json: string | null;
  created_at: number;
  ended_at: number | null;
  archived_at?: number | null;
}

const dispatchView = `(
  SELECT d.*, d.rowid AS dispatch_order, s.archived_at
  FROM dispatches d LEFT JOIN session_index s
    ON d.kind = 'session' AND d.state IN ('active', 'orphaned') AND s.session_key = d.target_session
)`;
const activeDispatch = "state IN ('active', 'orphaned') AND archived_at IS NULL";

const isActiveState = (state: string): boolean => state === 'active' || state === 'orphaned';

/** Clean a short label to a single line of at most 200 characters. */
function cleanLabel(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const cleaned = raw.replace(/[\r\n\t]+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!cleaned) return undefined;
  return cleaned.length > 200 ? cleaned.slice(0, 200) : cleaned;
}

function cleanOptional(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Convert a `Waiter` (which may carry a structured `ReplyRoute`) into a wire `DispatchWaiter`. */
export function toDispatchWaiter(w: Waiter): DispatchWaiter {
  if ('session' in w) return { session: w.session };
  const route = w.route === undefined ? undefined : typeof w.route === 'string' ? w.route : routeKey(w.route);
  return { person: w.person, ...(route !== undefined ? { route } : {}) };
}

/** Map a `RunEnded.status` to a settled `DispatchState`. */
export function dispatchStateOfRun(status: RunEnded['status']): SettledDispatchState {
  switch (status) {
    case 'completed':
      return 'completed';
    case 'timeout':
      return 'timeout';
    case 'interrupted':
      return 'cancelled';
    case 'failed':
    case 'ambiguous':
      return 'failed';
  }
}

export class DispatchStore {
  private readonly now: () => number;
  private readonly view: string;
  private readonly q: Record<
    | 'insert'
    | 'get'
    | 'settleById'
    | 'settleByTarget'
    | 'settleWaitRequest'
    | 'settleDanglingRuns'
    | 'markWaitStopped'
    | 'markWaitDeleted'
    | 'resumeWait'
    | 'findActiveForTarget'
    | 'attachWaitById'
    | 'settleTargetOnEnd'
    | 'findActiveForEnded'
    | 'findListenerRequests'
    | 'markOrphanedById'
    | 'findActiveRequests'
    | 'nonRequestAll'
    | 'subagentParents'
    | 'activeCountsByParent',
    StatementSync
  >;
  private readonly listStmts = new Map<string, StatementSync>();

  constructor(
    readonly db: DatabaseSync,
    opts: { now?: () => number } = {},
  ) {
    this.now = opts.now ?? (() => Date.now());
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS dispatches (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        parent TEXT,
        by_session TEXT,
        by_principal TEXT,
        target_session TEXT NOT NULL,
        run_id TEXT,
        label TEXT,
        wait_id TEXT,
        waiter_json TEXT,
        state TEXT NOT NULL,
        outcome_json TEXT,
        created_at INTEGER NOT NULL,
        ended_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS dispatches_by ON dispatches (by_session, created_at);
      CREATE INDEX IF NOT EXISTS dispatches_target ON dispatches (target_session, created_at);
      CREATE INDEX IF NOT EXISTS dispatches_wait ON dispatches (wait_id);
    `);
    const cols = (this.db.prepare('PRAGMA table_info(dispatches)').all() as Array<{ name: string }>).map((c) => c.name);
    if (!cols.includes('parent')) this.db.exec('ALTER TABLE dispatches ADD COLUMN parent TEXT');
    this.view = this.db.prepare("SELECT 1 FROM pragma_table_info('session_index') WHERE name = 'archived_at'").get()
      ? dispatchView
      : '(SELECT *, rowid AS dispatch_order, NULL AS archived_at FROM dispatches)';
    this.q = {
      insert: this.db.prepare(
        `INSERT INTO dispatches (id, kind, parent, by_session, by_principal, target_session, run_id, label, wait_id, waiter_json, state, outcome_json, created_at, ended_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)`,
      ),
      get: this.db.prepare(`SELECT * FROM ${this.view} WHERE id = ?`),
      settleById: this.db.prepare(
        `UPDATE dispatches
         SET state = ?, outcome_json = ?, ended_at = ?
         WHERE id = ? AND state IN ('active', 'orphaned')`,
      ),
      settleByTarget: this.db.prepare(
        `UPDATE dispatches
         SET state = ?, outcome_json = ?, ended_at = ?
         WHERE target_session = ? AND state IN ('active', 'orphaned')`,
      ),
      settleWaitRequest: this.db.prepare(
        `UPDATE dispatches
         SET state = ?, outcome_json = ?, ended_at = ?
         WHERE kind = 'request' AND wait_id = ? AND state IN ('active', 'orphaned')`,
      ),
      settleDanglingRuns: this.db.prepare(
        `UPDATE dispatches
         SET state = 'failed', outcome_json = ?, ended_at = ?
         WHERE kind = 'run' AND state IN ('active', 'orphaned')`,
      ),
      markWaitStopped: this.db.prepare(
        `UPDATE dispatches
         SET state = 'orphaned'
         WHERE wait_id = ? AND state = 'active'`,
      ),
      markWaitDeleted: this.db.prepare(
        `UPDATE dispatches
         SET wait_id = NULL, waiter_json = NULL, state = 'orphaned'
         WHERE wait_id = ? AND state IN ('active', 'orphaned')`,
      ),
      resumeWait: this.db.prepare(
        `UPDATE dispatches
         SET waiter_json = ?, state = 'active'
         WHERE wait_id = ? AND state IN ('active', 'orphaned')`,
      ),
      findActiveForTarget: this.db.prepare(
        `SELECT * FROM dispatches
         WHERE target_session = ? AND kind IN ('run', 'session') AND state IN ('active', 'orphaned')`,
      ),
      attachWaitById: this.db.prepare(
        `UPDATE dispatches
         SET wait_id = ?, waiter_json = ?, state = 'active'
         WHERE id = ? AND state IN ('active', 'orphaned')`,
      ),
      settleTargetOnEnd: this.db.prepare(
        `UPDATE dispatches
         SET state = 'completed', outcome_json = ?, ended_at = ?
         WHERE target_session = ? AND state IN ('active', 'orphaned')`,
      ),
      findActiveForEnded: this.db.prepare(
        `SELECT id, by_session, wait_id, waiter_json, state
         FROM dispatches
         WHERE state IN ('active', 'orphaned') AND (by_session = ? OR waiter_json LIKE '%"session"%')`,
      ),
      findListenerRequests: this.db.prepare(
        `SELECT id, waiter_json
         FROM dispatches
         WHERE kind = 'request' AND wait_id IS NULL AND state IN ('active', 'orphaned') AND waiter_json LIKE '%"session"%'`,
      ),
      markOrphanedById: this.db.prepare(
        `UPDATE dispatches
         SET wait_id = NULL, waiter_json = NULL, state = 'orphaned'
         WHERE id = ? AND state IN ('active', 'orphaned')`,
      ),
      findActiveRequests: this.db.prepare(
        `SELECT id, wait_id FROM dispatches
         WHERE kind = 'request' AND wait_id IS NOT NULL AND state IN ('active', 'orphaned')`,
      ),
      nonRequestAll: this.db.prepare(
        `SELECT * FROM ${this.view} WHERE kind != 'request' ORDER BY created_at DESC, dispatch_order DESC`,
      ),
      subagentParents: this.db.prepare(
        "SELECT target_session, COALESCE(parent, by_session) AS parent FROM dispatches WHERE kind = 'subagent' ORDER BY created_at DESC, rowid DESC",
      ),
      activeCountsByParent: this.db.prepare(
        `SELECT kind, COALESCE(parent, by_session) AS parent FROM ${this.view} WHERE ${activeDispatch}`,
      ),
    };
  }

  /** Insert a durable dispatch record and return its current view. */
  record(input: RecordDispatchInput): DispatchRecord {
    const id = input.id ?? `dp_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const bySession = cleanOptional(input.by.sessionKey);
    const parent = cleanOptional(input.parent) ?? (input.kind === 'subagent' ? bySession : undefined);
    const byPrincipal = cleanOptional(input.by.principal);
    const runId = cleanOptional(input.target.runId);
    const label = cleanLabel(input.target.label);
    const waitId = cleanOptional(input.waitId);
    const waiter = input.waiter ?? null;
    const state: DispatchState = waiter === null ? 'orphaned' : 'active';
    const createdAt = input.createdAt ?? this.now();
    this.q.insert.run(
      id,
      input.kind,
      parent ?? null,
      bySession ?? null,
      byPrincipal ?? null,
      input.target.sessionKey,
      runId ?? null,
      label ?? null,
      waitId ?? null,
      waiter !== null ? JSON.stringify(waiter) : null,
      state,
      createdAt,
    );
    return {
      id,
      kind: input.kind,
      ...(parent !== undefined ? { parent } : {}),
      by: {
        ...(bySession !== undefined ? { sessionKey: bySession } : {}),
        ...(byPrincipal !== undefined ? { principal: byPrincipal } : {}),
      },
      target: {
        sessionKey: input.target.sessionKey,
        ...(runId !== undefined ? { runId } : {}),
        ...(label !== undefined ? { label } : {}),
      },
      ...(waitId !== undefined ? { waitId } : {}),
      waiter,
      state,
      orphaned: waiter === null,
      createdAt,
    };
  }

  /** Fetch one dispatch record by id, computing effective state. */
  get(
    id: string,
    isWaitAlive?: (waitId: string) => boolean,
    isSessionEnded?: (sessionKey: string) => boolean,
  ): DispatchRecord | undefined {
    const row = this.q.get.get(id) as DispatchRow | undefined;
    return row ? toRecord(row, isWaitAlive, isSessionEnded) : undefined;
  }

  /** Settle one active/orphaned dispatch by id. */
  settleById(
    id: string,
    state: SettledDispatchState,
    outcome: DispatchOutcome,
    endedAt: number = this.now(),
  ): number {
    const cleanOutcome: DispatchOutcome = {
      status: outcome.status,
      ...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}),
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    };
    const r = this.q.settleById.run(state, JSON.stringify(cleanOutcome), endedAt, id) as { changes?: number };
    return Number(r.changes ?? 0);
  }

  /** Settle active/orphaned dispatches targeting `targetSession`. */
  settleByTarget(
    targetSession: string,
    state: SettledDispatchState,
    outcome: DispatchOutcome,
    endedAt: number = this.now(),
  ): number {
    const cleanOutcome: DispatchOutcome = {
      status: outcome.status,
      ...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}),
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    };
    const r = this.q.settleByTarget.run(state, JSON.stringify(cleanOutcome), endedAt, targetSession) as { changes?: number };
    return Number(r.changes ?? 0);
  }

  /** Settle active/orphaned `request` dispatches bound to a finished wait (`state === "done"`). */
  settleWaitRequest(
    waitId: string,
    state: SettledDispatchState,
    outcome: DispatchOutcome,
    endedAt: number = this.now(),
  ): number {
    const cleanOutcome: DispatchOutcome = {
      status: outcome.status,
      ...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}),
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    };
    const r = this.q.settleWaitRequest.run(state, JSON.stringify(cleanOutcome), endedAt, waitId) as { changes?: number };
    return Number(r.changes ?? 0);
  }

  /** Startup recovery: settle any pre-turn.started dangling `kind = 'run'` dispatches left by a crashed daemon. */
  settleDanglingRuns(endedAt: number = this.now()): number {
    const outcome: DispatchOutcome = { status: 'ambiguous', error: 'host_restarted' };
    const r = this.q.settleDanglingRuns.run(JSON.stringify(outcome), endedAt) as { changes?: number };
    return Number(r.changes ?? 0);
  }

  /** Mark active dispatches referencing a stopped wait as orphaned while keeping `wait_id` for targeted `wait.resume`. */
  markWaitStopped(waitId: string): number {
    const r = this.q.markWaitStopped.run(waitId) as { changes?: number };
    return Number(r.changes ?? 0);
  }

  /** Clear `wait_id` and mark waiter gone on active dispatches whose wait was deleted (`drop`). */
  markWaitDeleted(waitId: string): number {
    const r = this.q.markWaitDeleted.run(waitId) as { changes?: number };
    return Number(r.changes ?? 0);
  }

  /** Reactivate only the dispatches previously linked to `waitId` when that wait is resumed. */
  resumeWait(waitId: string, waiter: DispatchWaiter): number {
    const r = this.q.resumeWait.run(JSON.stringify(waiter), waitId) as { changes?: number };
    return Number(r.changes ?? 0);
  }

  /**
   * Attach an explicit `wait.add` to orphaned `run`/`session` dispatches targeting `targetSession`
   * (checking effective orphan status, including dynamically-orphaned rows, and never hijacking
   * `request` dispatches).
   */
  attachWaitToOrphaned(
    targetSession: string,
    waitId: string,
    waiter: DispatchWaiter,
    isWaitAlive?: (waitId: string) => boolean,
    isSessionEnded?: (sessionKey: string) => boolean,
  ): number {
    const rows = this.q.findActiveForTarget.all(targetSession) as unknown as DispatchRow[];
    let count = 0;
    const encoded = JSON.stringify(waiter);
    for (const row of rows) {
      if (toRecord(row, isWaitAlive, isSessionEnded).orphaned) {
        const r = this.q.attachWaitById.run(waitId, encoded, row.id) as { changes?: number };
        count += Number(r.changes ?? 0);
      }
    }
    return count;
  }

  /** Mark listener-only `request` dispatches orphaned when the asking session has no remaining `answer` listeners. */
  markAnswerListenerGone(sessionKey: string): number {
    const rows = this.q.findListenerRequests.all() as Array<{ id: string; waiter_json: string | null }>;
    let count = 0;
    for (const row of rows) {
      const w = parseWaiter(row.waiter_json);
      if (w !== null && 'session' in w && w.session === sessionKey) {
        const r = this.q.markOrphanedById.run(row.id) as { changes?: number };
        count += Number(r.changes ?? 0);
      }
    }
    return count;
  }

  /** Settle active `request` dispatches whose linked `until: "turn"` wait finished (`state === "done"`). */
  settleDoneRequests(isWaitDone: (waitId: string) => boolean, endedAt: number = this.now()): number {
    const rows = this.q.findActiveRequests.all() as Array<{ id: string; wait_id: string | null }>;
    let count = 0;
    for (const row of rows) {
      if (row.wait_id !== null && isWaitDone(row.wait_id)) {
        count += this.settleById(row.id, 'completed', { status: 'completed' }, endedAt);
      }
    }
    return count;
  }

  /** Propagate orphan state to active dispatches whose dispatcher or `{ session }` waiter is `sessionKey`. */
  orphanForEndedSession(
    sessionKey: string,
    isWaitAlive?: (waitId: string) => boolean,
  ): void {
    const rows = this.q.findActiveForEnded.all(sessionKey) as Array<{
      id: string;
      by_session: string | null;
      wait_id: string | null;
      waiter_json: string | null;
      state: string;
    }>;
    for (const row of rows) {
      const waiter = parseWaiter(row.waiter_json);
      if (waiter !== null && 'session' in waiter && waiter.session === sessionKey) {
        this.q.markOrphanedById.run(row.id);
        continue;
      }
      if (row.by_session === sessionKey) {
        if (waiter === null || (row.wait_id !== null && isWaitAlive !== undefined && !isWaitAlive(row.wait_id))) {
          this.q.markOrphanedById.run(row.id);
        }
      }
    }
  }

  /**
   * Handle a session ending:
   * 1. Settle any still-active dispatch targeting `sessionKey` as `completed`.
   * 2. For active dispatches whose dispatcher or session waiter is `sessionKey`, mark them
   *    orphaned (`waiter = null`) when no live waiter remains.
   */
  markSessionEnded(
    sessionKey: string,
    endedAt: number = this.now(),
    isWaitAlive?: (waitId: string) => boolean,
  ): void {
    this.q.settleTargetOnEnd.run(JSON.stringify({ status: 'completed' } satisfies DispatchOutcome), endedAt, sessionKey);
    this.orphanForEndedSession(sessionKey, isWaitAlive);
  }

  /**
   * Query dispatch records newest-first, computing effective `orphaned` and `state`.
   * Optional `visible` predicate filters before applying `limit`.
   */
  list(
    query: DispatchedQuery = {},
    isWaitAlive?: (waitId: string) => boolean,
    isSessionEnded?: (sessionKey: string) => boolean,
    visible?: (d: DispatchRecord) => boolean,
  ): DispatchRecord[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (query.by !== undefined) {
      clauses.push('(by_session = ? OR by_principal = ? OR parent = ?)');
      params.push(query.by, query.by, query.by);
    }
    if (query.of !== undefined) {
      clauses.push('target_session = ?');
      params.push(query.of);
    }
    if (query.active === true || query.orphaned === true) {
      clauses.push(activeDispatch);
    } else if (query.active === false) {
      clauses.push(`NOT (${activeDispatch})`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const sql = `SELECT * FROM ${this.view} ${where} ORDER BY created_at DESC, dispatch_order DESC`;
    let st = this.listStmts.get(sql);
    if (!st) this.listStmts.set(sql, (st = this.db.prepare(sql)));
    const rows = st.all(...(params as never[])) as unknown as DispatchRow[];
    const limit = Math.max(1, Math.min(query.limit ?? DISPATCH_LIMIT_DEFAULT, DISPATCH_LIMIT_MAX));
    const out: DispatchRecord[] = [];
    for (const row of rows) {
      const rec = toRecord(row, isWaitAlive, isSessionEnded);
      if (query.orphaned !== undefined && rec.orphaned !== query.orphaned) continue;
      if (visible && !visible(rec)) continue;
      out.push(rec);
      if (out.length >= limit) break;
    }
    return out;
  }

  /**
   * Batch-load all non-request dispatch records grouped by `target_session` (newest-first),
   * avoiding per-session queries during `listSessions` upstream resolution.
   */
  nonRequestByTarget(
    isWaitAlive?: (waitId: string) => boolean,
    isSessionEnded?: (sessionKey: string) => boolean,
  ): Map<string, DispatchRecord[]> {
    const rows = this.q.nonRequestAll.all() as unknown as DispatchRow[];
    const out = new Map<string, DispatchRecord[]>();
    for (const row of rows) {
      const rec = toRecord(row, isWaitAlive, isSessionEnded);
      let list = out.get(row.target_session);
      if (!list) out.set(row.target_session, (list = []));
      if (list.length < 20) list.push(rec);
    }
    return out;
  }

  /** Map of `target_session -> parent` for durable `kind = 'subagent'` dispatch rows. */
  subagentParents(): Map<string, string> {
    const rows = this.q.subagentParents.all() as Array<{ target_session: string; parent: string | null }>;
    const out = new Map<string, string>();
    for (const r of rows) {
      if (r.parent && !out.has(r.target_session)) out.set(r.target_session, r.parent);
    }
    return out;
  }

  /** Count active/orphaned dispatches per parent session (split into explicit dispatches vs harness subagents). */
  activeCountsByParent(): Map<string, { explicit: number; subagent: number }> {
    const rows = this.q.activeCountsByParent.all() as Array<{ kind: DispatchKind; parent: string | null }>;
    const out = new Map<string, { explicit: number; subagent: number }>();
    for (const r of rows) {
      if (!r.parent) continue;
      const cur = out.get(r.parent) ?? { explicit: 0, subagent: 0 };
      if (r.kind === 'subagent') cur.subagent++;
      else cur.explicit++;
      out.set(r.parent, cur);
    }
    return out;
  }
}

function parseWaiter(raw: string | null): DispatchWaiter | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as DispatchWaiter;
  } catch {
    return null;
  }
}

function parseOutcome(raw: string | null): DispatchOutcome | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as DispatchOutcome;
  } catch {
    return undefined;
  }
}

function toRecord(
  row: DispatchRow,
  isWaitAlive?: (waitId: string) => boolean,
  isSessionEnded?: (sessionKey: string) => boolean,
): DispatchRecord {
  const parsedWaiter = parseWaiter(row.waiter_json);
  const archived = row.archived_at != null;
  const endedAt = row.archived_at ?? row.ended_at;
  const outcome = archived ? { status: 'archived' } : parseOutcome(row.outcome_json);
  const active = isActiveState(row.state);

  let orphaned = false;
  let state: DispatchState = row.state;
  let waiter: DispatchWaiter | null = parsedWaiter;
  let waitId: string | undefined = row.wait_id ?? undefined;

  if (active) {
    const deadWait = row.wait_id !== null && isWaitAlive !== undefined && !isWaitAlive(row.wait_id);
    const deadWaiterSession = parsedWaiter !== null && 'session' in parsedWaiter && isSessionEnded !== undefined && isSessionEnded(parsedWaiter.session);
    const deadBySession =
      row.by_session !== null &&
      (parsedWaiter === null || ('session' in parsedWaiter && parsedWaiter.session === row.by_session)) &&
      isSessionEnded !== undefined &&
      isSessionEnded(row.by_session);
    orphaned = row.state === 'orphaned' || parsedWaiter === null || deadWait || deadWaiterSession || deadBySession;
    state = orphaned ? 'orphaned' : 'active';
    if (orphaned) {
      waiter = null;
      waitId = undefined;
    }
  }

  const parent = row.parent ?? (row.kind === 'subagent' ? (row.by_session ?? undefined) : undefined);

  return {
    id: row.id,
    kind: row.kind,
    ...(parent !== undefined ? { parent } : {}),
    by: {
      ...(row.by_session !== null ? { sessionKey: row.by_session } : {}),
      ...(row.by_principal !== null ? { principal: row.by_principal } : {}),
    },
    target: {
      sessionKey: row.target_session,
      ...(row.run_id !== null ? { runId: row.run_id } : {}),
      ...(row.label !== null ? { label: row.label } : {}),
    },
    ...(waitId !== undefined ? { waitId } : {}),
    waiter,
    state: archived ? 'cancelled' : state,
    orphaned: !archived && orphaned,
    ...(outcome !== undefined ? { outcome } : {}),
    createdAt: row.created_at,
    ...(endedAt !== null ? { endedAt } : {}),
  };
}
