import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type {
  ParkedRequest,
  RequestKind,
  RequestNextAction,
  RequestPassUp,
  RequestRiskLevel,
  RequestWaitState,
} from '@agents-io/protocol';
import {
  buildResumeHint,
  type ExpiredRequestInfo,
  type InitialRequestWaitState,
  type RequestWaitStateUpdate,
} from '@agents-io/session';

/*
 * Durable waiting-lifecycle state for harness requests (Part A `RQ-7`, feature `requests.waiting`).
 * Shares `log.sqlite`'s SQLite handle (via `DaemonRecords.db`) so reminder delivery rows in
 * `feed_deliveries` and `request_wait_state.reminder_stage` advance in a single atomic transaction
 * (`FD-5`, `RS-7`). Works cleanly with an in-memory SQLite handle when no file-backed log is used.
 */

const ACTIVE_STATES = new Set<RequestWaitState>(['open', 'pending_agent', 'reminded']);
const DEFAULT_PARKED_LIMIT = 50;
const MAX_PARKED_LIMIT = 500;

interface StoredWaitRow {
  session_key: string;
  turn_key: string;
  request_id: string;
  state: RequestWaitState;
  opened_at: number;
  waiting_since: number;
  risk_level: RequestRiskLevel;
  next_action: RequestNextAction | null;
  next_action_at: number | null;
  reminder_stage: number;
  reminded_at_json: string | null;
  default_at: number | null;
  expires_at: number | null;
  agent_session_key: string | null;
  appointment_id: string | null;
  appointed_by: string | null;
  agent_deadline_at: number | null;
  review_token_hash: string | null;
  review_input_id: string | null;
  dispatch_id: string | null;
  pass_up_note: string | null;
  pass_up_reason: string | null;
  parked_resume_hint: string | null;
  settled_at: number | null;
  settled_reason: string | null;
  request_kind: RequestKind | null;
  request_title: string | null;
  rule_step_index: number | null;
  executed_steps_json: string | null;
  grant_scope_json: string | null;
  answered_by_json: string | null;
  decision_json: string | null;
  answer_note: string | null;
  overturn_status: string | null;
  overturned_at: number | null;
  overturned_by: string | null;
  overturn_note: string | null;
  overturn_input_id: string | null;
  updated_at: number;
}

export interface RequestWaitRecord {
  sessionKey: string;
  turnKey: string;
  turnId?: string;
  requestId: string;
  state: RequestWaitState;
  openedAt: number;
  waitingSince: number;
  riskLevel: RequestRiskLevel;
  nextAction?: RequestNextAction;
  nextActionAt?: number;
  nextReminderIndex?: number;
  reminderStage: number;
  remindedAt: number[];
  defaultAt?: number;
  expiresAt?: number;
  agentSessionKey?: string;
  appointmentId?: string;
  appointedBy?: string;
  agentDeadlineAt?: number;
  reviewTokenHash?: string;
  reviewInputId?: string;
  dispatchId?: string;
  passUp?: RequestPassUp;
  parkedResumeHint?: string;
  settledAt?: number;
  settledReason?: string;
  kind?: RequestKind;
  title?: string;
  ruleStepIndex?: number;
  executedSteps: string[];
  grantScopeJson?: string;
  answeredByJson?: string;
  decisionJson?: string;
  answerNote?: string;
  overturnStatus?: string;
  overturnedAt?: number;
  overturnedBy?: string;
  overturnNote?: string;
  overturnInputId?: string;
  updatedAt: number;
}

export interface UpsertOpenRequestWait {
  sessionKey: string;
  turnKey: string;
  requestId: string;
  state?: RequestWaitState;
  openedAt: number;
  waitingSince: number;
  riskLevel: RequestRiskLevel;
  nextAction?: RequestNextAction;
  nextActionAt?: number;
  reminderStage?: number;
  remindedAt?: readonly number[];
  defaultAt?: number;
  expiresAt?: number;
  agentSessionKey?: string;
  appointmentId?: string;
  appointedBy?: string;
  agentDeadlineAt?: number;
  passUp?: RequestPassUp;
  kind?: RequestKind;
  title?: string;
  executedSteps?: readonly string[];
  updatedAt?: number;
}

export interface RecordExecutedStepsArgs {
  sessionKey: string;
  turnKey: string;
  requestId: string;
  stepKeys: readonly string[];
  /** When true, transitions `state` to `'reminded'` and records `remindedAt`. */
  markReminded?: boolean;
  /** Reminder stage to advance to monotonically via `MAX(reminder_stage, stage)`. */
  stage?: number;
  remindedAt?: number;
  nextAction?: RequestNextAction;
  nextActionAt?: number;
  openedAt?: number;
  waitingSince?: number;
  riskLevel?: RequestRiskLevel;
  defaultAt?: number;
  expiresAt?: number;
  kind?: RequestKind;
  title?: string;
  updatedAt?: number;
}

export interface SetAgentPendingArgs {
  sessionKey: string;
  turnKey: string;
  requestId: string;
  openedAt: number;
  waitingSince?: number;
  riskLevel: RequestRiskLevel;
  agentSessionKey: string;
  appointmentId: string;
  appointedBy: string;
  agentDeadlineAt: number;
  reviewTokenHash: string;
  reviewInputId?: string;
  dispatchId?: string;
  kind?: RequestKind;
  title?: string;
  updatedAt?: number;
}

export interface MarkReminderSentArgs {
  sessionKey: string;
  turnKey: string;
  requestId: string;
  stage: number;
  remindedAt: number;
  nextAction?: RequestNextAction;
  nextActionAt?: number;
  openedAt?: number;
  waitingSince?: number;
  riskLevel?: RequestRiskLevel;
  defaultAt?: number;
  expiresAt?: number;
  kind?: RequestKind;
  title?: string;
  updatedAt?: number;
}

export interface UpdateRequestScheduleArgs {
  sessionKey: string;
  turnKey: string;
  requestId: string;
  state?: RequestWaitState;
  waitingSince?: number;
  nextAction?: RequestNextAction;
  nextActionAt?: number;
  reminderStage?: number;
  remindedAt?: readonly number[];
  defaultAt?: number;
  expiresAt?: number;
  updatedAt?: number;
}

export interface MarkRequestSettledArgs {
  sessionKey: string;
  turnKey: string;
  requestId: string;
  state: 'answered' | 'default_assumed' | 'withdrawn';
  settledAt: number;
  settledReason?: string;
  kind?: RequestKind;
  title?: string;
  openedAt?: number;
  waitingSince?: number;
  riskLevel?: RequestRiskLevel;
  updatedAt?: number;
}

export interface MarkRequestExpiredParkedArgs {
  sessionKey: string;
  turnKey: string;
  requestId: string;
  resumeHint: string;
  settledAt: number;
  settledReason?: string;
  kind?: RequestKind;
  title?: string;
  openedAt?: number;
  waitingSince?: number;
  riskLevel?: RequestRiskLevel;
  updatedAt?: number;
}

export interface LookupExpiredQuery {
  sessionKey?: string;
  requestId: string;
  turnKey?: string;
  turnId?: string;
}

function parseTurnId(turnKey: string): string | undefined {
  return turnKey.startsWith('idle:') ? undefined : turnKey;
}

function parseRemindedAt(raw: string | null): number[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  } catch {
    return [];
  }
}

function parseExecutedSteps(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === 'string' && v.length > 0);
  } catch {
    return [];
  }
}

function mergeStepKeys(existing: readonly string[], added: readonly string[]): string[] {
  const out = [...existing];
  const seen = new Set(existing);
  for (const key of added) {
    if (key && !seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

function rowToRecord(r: StoredWaitRow): RequestWaitRecord {
  const turnId = parseTurnId(r.turn_key);
  const remindedAt = parseRemindedAt(r.reminded_at_json);
  const nextAction = r.next_action ?? undefined;
  const nextReminderIndex = nextAction === 'remind' ? r.reminder_stage + 1 : undefined;
  const passUp: RequestPassUp | undefined =
    r.pass_up_reason !== null
      ? {
          by: r.agent_session_key ?? 'agent',
          at: r.waiting_since,
          reason: r.pass_up_reason,
          ...(r.pass_up_note !== null ? { note: r.pass_up_note } : {}),
        }
      : undefined;
  return {
    sessionKey: r.session_key,
    turnKey: r.turn_key,
    ...(turnId !== undefined ? { turnId } : {}),
    requestId: r.request_id,
    state: r.state,
    openedAt: r.opened_at,
    waitingSince: r.waiting_since,
    riskLevel: r.risk_level,
    ...(nextAction !== undefined ? { nextAction } : {}),
    ...(r.next_action_at !== null ? { nextActionAt: r.next_action_at } : {}),
    ...(nextReminderIndex !== undefined ? { nextReminderIndex } : {}),
    reminderStage: r.reminder_stage,
    remindedAt,
    ...(r.default_at !== null ? { defaultAt: r.default_at } : {}),
    ...(r.expires_at !== null ? { expiresAt: r.expires_at } : {}),
    ...(r.agent_session_key !== null ? { agentSessionKey: r.agent_session_key } : {}),
    ...(r.appointment_id !== null ? { appointmentId: r.appointment_id } : {}),
    ...(r.appointed_by !== null ? { appointedBy: r.appointed_by } : {}),
    ...(r.agent_deadline_at !== null ? { agentDeadlineAt: r.agent_deadline_at } : {}),
    ...(r.review_token_hash !== null ? { reviewTokenHash: r.review_token_hash } : {}),
    ...(r.review_input_id !== null ? { reviewInputId: r.review_input_id } : {}),
    ...(r.dispatch_id !== null ? { dispatchId: r.dispatch_id } : {}),
    ...(passUp !== undefined ? { passUp } : {}),
    ...(r.parked_resume_hint !== null ? { parkedResumeHint: r.parked_resume_hint } : {}),
    ...(r.settled_at !== null ? { settledAt: r.settled_at } : {}),
    ...(r.settled_reason !== null ? { settledReason: r.settled_reason } : {}),
    ...(r.request_kind !== null ? { kind: r.request_kind } : {}),
    ...(r.request_title !== null ? { title: r.request_title } : {}),
    ...(r.rule_step_index !== null && r.rule_step_index !== undefined ? { ruleStepIndex: r.rule_step_index } : {}),
    executedSteps: parseExecutedSteps(r.executed_steps_json),
    ...(r.grant_scope_json !== null && r.grant_scope_json !== undefined ? { grantScopeJson: r.grant_scope_json } : {}),
    ...(r.answered_by_json !== null && r.answered_by_json !== undefined ? { answeredByJson: r.answered_by_json } : {}),
    ...(r.decision_json !== null && r.decision_json !== undefined ? { decisionJson: r.decision_json } : {}),
    ...(r.answer_note !== null && r.answer_note !== undefined ? { answerNote: r.answer_note } : {}),
    ...(r.overturn_status !== null && r.overturn_status !== undefined ? { overturnStatus: r.overturn_status } : {}),
    ...(r.overturned_at !== null && r.overturned_at !== undefined ? { overturnedAt: r.overturned_at } : {}),
    ...(r.overturned_by !== null && r.overturned_by !== undefined ? { overturnedBy: r.overturned_by } : {}),
    ...(r.overturn_note !== null && r.overturn_note !== undefined ? { overturnNote: r.overturn_note } : {}),
    ...(r.overturn_input_id !== null && r.overturn_input_id !== undefined ? { overturnInputId: r.overturn_input_id } : {}),
    updatedAt: r.updated_at,
  };
}

function toExpiredInfo(r: StoredWaitRow): ExpiredRequestInfo {
  const turnId = parseTurnId(r.turn_key);
  return {
    sessionKey: r.session_key,
    ...(turnId !== undefined ? { turnId } : {}),
    requestId: r.request_id,
    resumeHint: r.parked_resume_hint ?? buildResumeHint(r.session_key, r.request_title ?? undefined, r.settled_reason === 'expired_unparkable'),
    ...(r.settled_at !== null ? { expiredAt: r.settled_at } : {}),
  };
}

export class RequestWaitStore {
  readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private readonly now: () => number;
  private readonly q: Record<
    | 'upsertOpen'
    | 'setAgentPending'
    | 'clearAgentReview'
    | 'findActiveByReviewTokenHash'
    | 'listPendingAgentAll'
    | 'listPendingAgentBySession'
    | 'listPendingAgentEdges'
    | 'get'
    | 'getActive'
    | 'getStateAndSteps'
    | 'markReminderSent'
    | 'recordExecutedSteps'
    | 'updateSchedule'
    | 'markSettled'
    | 'upsertSettled'
    | 'markExpiredParked'
    | 'upsertExpiredParked'
    | 'hasActiveBySessionReq'
    | 'hasActiveByReq'
    | 'latestBySessionReq'
    | 'allByReq'
    | 'listParkedAll'
    | 'listParkedBySession'
    | 'prune',
    StatementSync
  >;

  constructor(opts: { db?: DatabaseSync; now?: () => number } = {}) {
    this.ownsDb = !opts.db;
    this.db = opts.db ?? new DatabaseSync(':memory:');
    this.now = opts.now ?? Date.now;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS request_wait_state (
        session_key TEXT NOT NULL,
        turn_key TEXT NOT NULL,
        request_id TEXT NOT NULL,
        state TEXT NOT NULL,
        opened_at INTEGER NOT NULL,
        waiting_since INTEGER NOT NULL,
        risk_level TEXT NOT NULL,
        next_action TEXT,
        next_action_at INTEGER,
        reminder_stage INTEGER NOT NULL DEFAULT 0,
        reminded_at_json TEXT,
        default_at INTEGER,
        expires_at INTEGER,
        agent_session_key TEXT,
        appointment_id TEXT,
        appointed_by TEXT,
        agent_deadline_at INTEGER,
        review_token_hash TEXT,
        review_input_id TEXT,
        dispatch_id TEXT,
        pass_up_note TEXT,
        pass_up_reason TEXT,
        parked_resume_hint TEXT,
        settled_at INTEGER,
        settled_reason TEXT,
        request_kind TEXT,
        request_title TEXT,
        rule_step_index INTEGER,
        executed_steps_json TEXT,
        grant_scope_json TEXT,
        answered_by_json TEXT,
        decision_json TEXT,
        answer_note TEXT,
        overturn_status TEXT,
        overturned_at INTEGER,
        overturned_by TEXT,
        overturn_note TEXT,
        overturn_input_id TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (session_key, turn_key, request_id)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS request_wait_state_next
        ON request_wait_state (next_action_at) WHERE next_action_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS request_wait_state_state
        ON request_wait_state (state, updated_at);
      CREATE INDEX IF NOT EXISTS request_wait_state_token
        ON request_wait_state (review_token_hash) WHERE review_token_hash IS NOT NULL;
    `);
    // Strictly additive nullable columns on existing DBs (`MIN_READER_VERSION = 1`, TS-7).
    const existingCols = new Set(
      (this.db.prepare('PRAGMA table_info(request_wait_state)').all() as Array<{ name: string }>).map((c) => c.name),
    );
    const additiveCols: ReadonlyArray<readonly [string, string]> = [
      ['rule_step_index', 'INTEGER'],
      ['executed_steps_json', 'TEXT'],
      ['grant_scope_json', 'TEXT'],
      ['answered_by_json', 'TEXT'],
      ['decision_json', 'TEXT'],
      ['answer_note', 'TEXT'],
      ['overturn_status', 'TEXT'],
      ['overturned_at', 'INTEGER'],
      ['overturned_by', 'TEXT'],
      ['overturn_note', 'TEXT'],
      ['overturn_input_id', 'TEXT'],
    ];
    for (const [col, type] of additiveCols) {
      if (!existingCols.has(col)) {
        this.db.exec(`ALTER TABLE request_wait_state ADD COLUMN ${col} ${type}`);
      }
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS request_wait_state_agent_answers
        ON request_wait_state (settled_at DESC) WHERE answered_by_json IS NOT NULL;
    `);

    this.q = {
      upsertOpen: this.db.prepare(`
        INSERT INTO request_wait_state (
          session_key, turn_key, request_id, state, opened_at, waiting_since, risk_level,
          next_action, next_action_at, reminder_stage, reminded_at_json, default_at, expires_at,
          agent_session_key, appointment_id, appointed_by, agent_deadline_at,
          pass_up_note, pass_up_reason,
          request_kind, request_title, executed_steps_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_key, turn_key, request_id) DO UPDATE SET
          state = excluded.state,
          waiting_since = excluded.waiting_since,
          risk_level = excluded.risk_level,
          next_action = excluded.next_action,
          next_action_at = excluded.next_action_at,
          reminder_stage = MAX(request_wait_state.reminder_stage, excluded.reminder_stage),
          reminded_at_json = CASE
            WHEN excluded.reminded_at_json IS NOT NULL THEN excluded.reminded_at_json
            ELSE request_wait_state.reminded_at_json
          END,
          default_at = excluded.default_at,
          expires_at = excluded.expires_at,
          agent_session_key = COALESCE(excluded.agent_session_key, request_wait_state.agent_session_key),
          appointment_id = COALESCE(excluded.appointment_id, request_wait_state.appointment_id),
          appointed_by = COALESCE(excluded.appointed_by, request_wait_state.appointed_by),
          agent_deadline_at = CASE
            WHEN excluded.state = 'pending_agent' THEN COALESCE(excluded.agent_deadline_at, request_wait_state.agent_deadline_at)
            ELSE NULL
          END,
          review_token_hash = CASE
            WHEN excluded.state = 'pending_agent' THEN request_wait_state.review_token_hash
            ELSE NULL
          END,
          pass_up_note = COALESCE(excluded.pass_up_note, request_wait_state.pass_up_note),
          pass_up_reason = COALESCE(excluded.pass_up_reason, request_wait_state.pass_up_reason),
          request_kind = COALESCE(excluded.request_kind, request_wait_state.request_kind),
          request_title = COALESCE(excluded.request_title, request_wait_state.request_title),
          executed_steps_json = COALESCE(excluded.executed_steps_json, request_wait_state.executed_steps_json),
          updated_at = excluded.updated_at
      `),
      setAgentPending: this.db.prepare(`
        INSERT INTO request_wait_state (
          session_key, turn_key, request_id, state, opened_at, waiting_since, risk_level,
          next_action, next_action_at, reminder_stage,
          agent_session_key, appointment_id, appointed_by, agent_deadline_at,
          review_token_hash, review_input_id, dispatch_id,
          request_kind, request_title, updated_at
        ) VALUES (?, ?, ?, 'pending_agent', ?, ?, ?, 'agent_timeout', ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_key, turn_key, request_id) DO UPDATE SET
          state = 'pending_agent',
          risk_level = excluded.risk_level,
          next_action = 'agent_timeout',
          next_action_at = excluded.next_action_at,
          agent_session_key = excluded.agent_session_key,
          appointment_id = excluded.appointment_id,
          appointed_by = excluded.appointed_by,
          agent_deadline_at = excluded.agent_deadline_at,
          review_token_hash = excluded.review_token_hash,
          review_input_id = COALESCE(excluded.review_input_id, request_wait_state.review_input_id),
          dispatch_id = COALESCE(excluded.dispatch_id, request_wait_state.dispatch_id),
          request_kind = COALESCE(excluded.request_kind, request_wait_state.request_kind),
          request_title = COALESCE(excluded.request_title, request_wait_state.request_title),
          updated_at = excluded.updated_at
      `),
      clearAgentReview: this.db.prepare(`
        UPDATE request_wait_state
        SET review_token_hash = NULL,
            agent_deadline_at = NULL,
            pass_up_note = COALESCE(?, pass_up_note),
            pass_up_reason = COALESCE(?, pass_up_reason),
            updated_at = ?
        WHERE session_key = ? AND turn_key = ? AND request_id = ?
      `),
      findActiveByReviewTokenHash: this.db.prepare(`
        SELECT * FROM request_wait_state
        WHERE state = 'pending_agent' AND review_token_hash = ?
        LIMIT 1
      `),
      listPendingAgentAll: this.db.prepare(`
        SELECT * FROM request_wait_state
        WHERE state = 'pending_agent'
        ORDER BY opened_at ASC, updated_at ASC
      `),
      listPendingAgentBySession: this.db.prepare(`
        SELECT * FROM request_wait_state
        WHERE state = 'pending_agent' AND session_key = ?
        ORDER BY opened_at ASC, updated_at ASC
      `),
      listPendingAgentEdges: this.db.prepare(`
        SELECT session_key, agent_session_key FROM request_wait_state
        WHERE state = 'pending_agent' AND agent_session_key IS NOT NULL
      `),
      get: this.db.prepare(
        'SELECT * FROM request_wait_state WHERE session_key = ? AND turn_key = ? AND request_id = ?',
      ),
      getActive: this.db.prepare(
        `SELECT * FROM request_wait_state
         WHERE session_key = ? AND request_id = ? AND state IN ('open', 'pending_agent', 'reminded')
         ORDER BY opened_at DESC, updated_at DESC LIMIT 1`,
      ),
      getStateAndSteps: this.db.prepare(
        'SELECT state, executed_steps_json FROM request_wait_state WHERE session_key = ? AND turn_key = ? AND request_id = ?',
      ),
      markReminderSent: this.db.prepare(`
        UPDATE request_wait_state
        SET state = 'reminded',
            reminder_stage = MAX(reminder_stage, ?),
            reminded_at_json = ?,
            next_action = ?,
            next_action_at = ?,
            updated_at = ?
        WHERE session_key = ? AND turn_key = ? AND request_id = ?
          AND state IN ('open', 'reminded')
      `),
      recordExecutedSteps: this.db.prepare(`
        UPDATE request_wait_state
        SET state = ?,
            reminder_stage = MAX(reminder_stage, ?),
            reminded_at_json = ?,
            executed_steps_json = ?,
            next_action = ?,
            next_action_at = ?,
            updated_at = ?
        WHERE session_key = ? AND turn_key = ? AND request_id = ?
          AND state IN ('open', 'reminded')
      `),
      updateSchedule: this.db.prepare(`
        UPDATE request_wait_state
        SET state = COALESCE(?, state),
            waiting_since = COALESCE(?, waiting_since),
            next_action = ?,
            next_action_at = ?,
            reminder_stage = COALESCE(?, reminder_stage),
            reminded_at_json = COALESCE(?, reminded_at_json),
            default_at = ?,
            expires_at = ?,
            updated_at = ?
        WHERE session_key = ? AND turn_key = ? AND request_id = ?
      `),
      markSettled: this.db.prepare(`
        UPDATE request_wait_state
        SET state = ?,
            next_action = NULL,
            next_action_at = NULL,
            agent_deadline_at = NULL,
            review_token_hash = NULL,
            settled_at = ?,
            settled_reason = ?,
            request_kind = COALESCE(?, request_kind),
            request_title = COALESCE(?, request_title),
            updated_at = ?
        WHERE session_key = ? AND turn_key = ? AND request_id = ?
      `),
      upsertSettled: this.db.prepare(`
        INSERT INTO request_wait_state (
          session_key, turn_key, request_id, state, opened_at, waiting_since, risk_level,
          next_action, next_action_at, reminder_stage, settled_at, settled_reason,
          request_kind, request_title, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, ?, ?, ?, ?, ?)
        ON CONFLICT(session_key, turn_key, request_id) DO UPDATE SET
          state = excluded.state,
          next_action = NULL,
          next_action_at = NULL,
          agent_deadline_at = NULL,
          review_token_hash = NULL,
          settled_at = excluded.settled_at,
          settled_reason = excluded.settled_reason,
          request_kind = COALESCE(excluded.request_kind, request_wait_state.request_kind),
          request_title = COALESCE(excluded.request_title, request_wait_state.request_title),
          updated_at = excluded.updated_at
      `),
      markExpiredParked: this.db.prepare(`
        UPDATE request_wait_state
        SET state = 'expired_parked',
            next_action = NULL,
            next_action_at = NULL,
            agent_deadline_at = NULL,
            review_token_hash = NULL,
            parked_resume_hint = ?,
            settled_at = ?,
            settled_reason = ?,
            request_kind = COALESCE(?, request_kind),
            request_title = COALESCE(?, request_title),
            updated_at = ?
        WHERE session_key = ? AND turn_key = ? AND request_id = ?
      `),
      upsertExpiredParked: this.db.prepare(`
        INSERT INTO request_wait_state (
          session_key, turn_key, request_id, state, opened_at, waiting_since, risk_level,
          next_action, next_action_at, reminder_stage, parked_resume_hint, settled_at, settled_reason,
          request_kind, request_title, updated_at
        ) VALUES (?, ?, ?, 'expired_parked', ?, ?, ?, NULL, NULL, 0, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_key, turn_key, request_id) DO UPDATE SET
          state = 'expired_parked',
          next_action = NULL,
          next_action_at = NULL,
          agent_deadline_at = NULL,
          review_token_hash = NULL,
          parked_resume_hint = excluded.parked_resume_hint,
          settled_at = excluded.settled_at,
          settled_reason = excluded.settled_reason,
          request_kind = COALESCE(excluded.request_kind, request_wait_state.request_kind),
          request_title = COALESCE(excluded.request_title, request_wait_state.request_title),
          updated_at = excluded.updated_at
      `),
      hasActiveBySessionReq: this.db.prepare(
        `SELECT 1 FROM request_wait_state
         WHERE session_key = ? AND request_id = ? AND state IN ('open', 'pending_agent', 'reminded')
         LIMIT 1`,
      ),
      hasActiveByReq: this.db.prepare(
        `SELECT 1 FROM request_wait_state
         WHERE request_id = ? AND state IN ('open', 'pending_agent', 'reminded')
         LIMIT 1`,
      ),
      latestBySessionReq: this.db.prepare(
        `SELECT * FROM request_wait_state
         WHERE session_key = ? AND request_id = ?
         ORDER BY opened_at DESC, updated_at DESC LIMIT 1`,
      ),
      allByReq: this.db.prepare(
        `SELECT * FROM request_wait_state
         WHERE request_id = ?
         ORDER BY opened_at DESC, updated_at DESC`,
      ),
      listParkedAll: this.db.prepare(
        `SELECT * FROM request_wait_state
         WHERE state = 'expired_parked'
         ORDER BY COALESCE(settled_at, updated_at) DESC, updated_at DESC
         LIMIT ?`,
      ),
      listParkedBySession: this.db.prepare(
        `SELECT * FROM request_wait_state
         WHERE state = 'expired_parked' AND session_key = ?
         ORDER BY COALESCE(settled_at, updated_at) DESC, updated_at DESC
         LIMIT ?`,
      ),
      prune: this.db.prepare(
        `DELETE FROM request_wait_state
         WHERE state IN ('answered', 'default_assumed', 'expired_parked', 'withdrawn')
           AND answered_by_json IS NULL
           AND updated_at < ?`,
      ),
    };
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }

  upsertOpen(args: UpsertOpenRequestWait): void {
    const now = args.updatedAt ?? this.now();
    const state = args.state ?? (args.reminderStage && args.reminderStage > 0 ? 'reminded' : 'open');
    const remindedJson = args.remindedAt ? JSON.stringify([...args.remindedAt]) : null;
    const executedJson = args.executedSteps ? JSON.stringify(mergeStepKeys([], args.executedSteps)) : null;
    this.q.upsertOpen.run(
      args.sessionKey,
      args.turnKey,
      args.requestId,
      state,
      args.openedAt,
      args.waitingSince,
      args.riskLevel,
      args.nextAction ?? null,
      args.nextActionAt ?? null,
      args.reminderStage ?? 0,
      remindedJson,
      args.defaultAt ?? null,
      args.expiresAt ?? null,
      args.agentSessionKey ?? null,
      args.appointmentId ?? null,
      args.appointedBy ?? null,
      args.agentDeadlineAt ?? null,
      args.passUp?.note ?? null,
      args.passUp?.reason ?? null,
      args.kind ?? null,
      args.title ?? null,
      executedJson,
      now,
    );
  }

  /**
   * Persist active `pending_agent` review state (`RQ-8`). Stores ONLY `review_token_hash`
   * (SHA-256 hex digest of the single-use opaque review token, never the raw token).
   */
  setAgentPending(args: SetAgentPendingArgs): void {
    const now = args.updatedAt ?? this.now();
    this.q.setAgentPending.run(
      args.sessionKey,
      args.turnKey,
      args.requestId,
      args.openedAt,
      args.waitingSince ?? args.openedAt,
      args.riskLevel,
      args.agentDeadlineAt,
      args.agentSessionKey,
      args.appointmentId,
      args.appointedBy,
      args.agentDeadlineAt,
      args.reviewTokenHash,
      args.reviewInputId ?? null,
      args.dispatchId ?? null,
      args.kind ?? null,
      args.title ?? null,
      now,
    );
  }

  /** Clear `review_token_hash` (and optionally record pass-up findings) on reply, timeout, preemption, withdrawal, or restart. */
  clearAgentReview(
    sessionKey: string,
    turnKey: string,
    requestId: string,
    passUp?: { note?: string; reason?: string },
  ): boolean {
    const res = this.q.clearAgentReview.run(
      passUp?.note ?? null,
      passUp?.reason ?? null,
      this.now(),
      sessionKey,
      turnKey,
      requestId,
    );
    return Number(res.changes ?? 0) > 0;
  }

  /** Find an active `pending_agent` row matching `review_token_hash`. Returns `undefined` for non-active or unknown hashes. */
  findActiveByReviewTokenHash(hash: string): RequestWaitRecord | undefined {
    const row = this.q.findActiveByReviewTokenHash.get(hash) as StoredWaitRow | undefined;
    return row ? rowToRecord(row) : undefined;
  }

  /**
   * Check whether `targetSessionKey` is reachable from `fromSessionKey` via active `pending_agent`
   * edges (`session_key -> agent_session_key`). Detects simultaneous mutual wait deadlocks (`A <-> B`
   * or `A -> B -> C -> A`).
   */
  hasPendingAgentPath(fromSessionKey: string, targetSessionKey: string): boolean {
    if (fromSessionKey === targetSessionKey) return true;
    const rows = this.q.listPendingAgentEdges.all() as Array<{ session_key: string; agent_session_key: string }>;
    if (rows.length === 0) return false;
    const adj = new Map<string, string[]>();
    for (const r of rows) {
      let list = adj.get(r.session_key);
      if (!list) {
        list = [];
        adj.set(r.session_key, list);
      }
      list.push(r.agent_session_key);
    }
    const visited = new Set<string>([fromSessionKey]);
    const queue: string[] = [fromSessionKey];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      const nexts = adj.get(cur);
      if (!nexts) continue;
      for (const nxt of nexts) {
        if (nxt === targetSessionKey) return true;
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
    return false;
  }

  /** List all active `pending_agent` rows (optionally filtered by asking `sessionKey`). */
  listPendingAgent(sessionKey?: string): RequestWaitRecord[] {
    const rows = (
      sessionKey !== undefined
        ? this.q.listPendingAgentBySession.all(sessionKey)
        : this.q.listPendingAgentAll.all()
    ) as unknown as StoredWaitRow[];
    return rows.map(rowToRecord);
  }

  /**
   * Advance `reminder_stage` and record the reminder timestamp.
   * When no row exists yet (e.g. v1->v2 upgrade where an overdue reminder fires on confirmation)
   * and `openedAt` is provided, inserts the row atomically in the caller's transaction.
   * Does not open its own transaction so callers (such as `FeedDeliverer.deliverReminder`)
   * can execute it atomically alongside `feed_deliveries` inserts.
   */
  markReminderSent(args: MarkReminderSentArgs): boolean {
    const existing = this.get(args.sessionKey, args.turnKey, args.requestId);
    if (existing) {
      if (!ACTIVE_STATES.has(existing.state)) return false;
      const remindedAt = [...existing.remindedAt];
      if (args.stage > existing.reminderStage) {
        remindedAt.push(args.remindedAt);
      }
      const now = args.updatedAt ?? this.now();
      const res = this.q.markReminderSent.run(
        args.stage,
        JSON.stringify(remindedAt),
        args.nextAction ?? null,
        args.nextActionAt ?? null,
        now,
        args.sessionKey,
        args.turnKey,
        args.requestId,
      );
      return Number(res.changes ?? 0) > 0;
    }
    if (args.openedAt === undefined) return false;
    this.upsertOpen({
      sessionKey: args.sessionKey,
      turnKey: args.turnKey,
      requestId: args.requestId,
      state: 'reminded',
      openedAt: args.openedAt,
      waitingSince: args.waitingSince ?? args.openedAt,
      riskLevel: args.riskLevel ?? 'high',
      ...(args.nextAction !== undefined ? { nextAction: args.nextAction } : {}),
      ...(args.nextActionAt !== undefined ? { nextActionAt: args.nextActionAt } : {}),
      reminderStage: args.stage,
      remindedAt: [args.remindedAt],
      ...(args.defaultAt !== undefined ? { defaultAt: args.defaultAt } : {}),
      ...(args.expiresAt !== undefined ? { expiresAt: args.expiresAt } : {}),
      ...(args.kind !== undefined ? { kind: args.kind } : {}),
      ...(args.title !== undefined ? { title: args.title } : {}),
      ...(args.updatedAt !== undefined ? { updatedAt: args.updatedAt } : {}),
    });
    return true;
  }

  /** Read the list of durably executed IO rule step keys for `(sessionKey, turnKey, requestId)`. */
  getExecutedSteps(sessionKey: string, turnKey: string, requestId: string): string[] {
    const row = this.q.getStateAndSteps.get(sessionKey, turnKey, requestId) as
      | { state: RequestWaitState; executed_steps_json: string | null }
      | undefined;
    return parseExecutedSteps(row?.executed_steps_json);
  }

  /**
   * True when the persisted wait row is in an active human-waiting state (`open` or `reminded`).
   * Returns `false` if settled, withdrawn, expired, or `pending_agent`.
   */
  isHumanWaitActive(sessionKey: string, turnKey: string, requestId: string): boolean {
    const row = this.q.getStateAndSteps.get(sessionKey, turnKey, requestId) as
      | { state: RequestWaitState; executed_steps_json: string | null }
      | undefined;
    return row !== undefined && (row.state === 'open' || row.state === 'reminded');
  }

  /**
   * Atomically record executed IO rule step keys (and optionally advance `state` / `reminder_stage` /
   * `next_action` / `next_action_at`) inside the caller's `SAVEPOINT` transaction alongside
   * `feed_deliveries` inserts. Re-checks `state IN ('open', 'reminded')` and aborts (`false`) if
   * the request was already settled or is not in human waiting.
   */
  recordExecutedSteps(args: RecordExecutedStepsArgs): boolean {
    const existing = this.get(args.sessionKey, args.turnKey, args.requestId);
    const now = args.updatedAt ?? this.now();
    if (existing) {
      if (existing.state !== 'open' && existing.state !== 'reminded') return false;
      const mergedSteps = mergeStepKeys(existing.executedSteps, args.stepKeys);
      const nextState: RequestWaitState = args.markReminded ? 'reminded' : existing.state;
      const nextStage = args.stage !== undefined ? Math.max(existing.reminderStage, args.stage) : existing.reminderStage;
      const remindedAt = [...existing.remindedAt];
      if (args.markReminded && args.remindedAt !== undefined) {
        remindedAt.push(args.remindedAt);
      }
      const res = this.q.recordExecutedSteps.run(
        nextState,
        nextStage,
        remindedAt.length > 0 ? JSON.stringify(remindedAt) : null,
        JSON.stringify(mergedSteps),
        args.nextAction ?? null,
        args.nextActionAt ?? null,
        now,
        args.sessionKey,
        args.turnKey,
        args.requestId,
      );
      return Number(res.changes ?? 0) > 0;
    }
    if (args.openedAt === undefined) return false;
    const mergedSteps = mergeStepKeys([], args.stepKeys);
    const stage = args.stage ?? 0;
    const remindedAt = args.markReminded && args.remindedAt !== undefined ? [args.remindedAt] : [];
    this.upsertOpen({
      sessionKey: args.sessionKey,
      turnKey: args.turnKey,
      requestId: args.requestId,
      state: args.markReminded ? 'reminded' : 'open',
      openedAt: args.openedAt,
      waitingSince: args.waitingSince ?? args.openedAt,
      riskLevel: args.riskLevel ?? 'high',
      ...(args.nextAction !== undefined ? { nextAction: args.nextAction } : {}),
      ...(args.nextActionAt !== undefined ? { nextActionAt: args.nextActionAt } : {}),
      reminderStage: stage,
      ...(remindedAt.length > 0 ? { remindedAt } : {}),
      ...(args.defaultAt !== undefined ? { defaultAt: args.defaultAt } : {}),
      ...(args.expiresAt !== undefined ? { expiresAt: args.expiresAt } : {}),
      ...(args.kind !== undefined ? { kind: args.kind } : {}),
      ...(args.title !== undefined ? { title: args.title } : {}),
      executedSteps: mergedSteps,
      updatedAt: now,
    });
    return true;
  }

  updateSchedule(args: UpdateRequestScheduleArgs): boolean {
    const now = args.updatedAt ?? this.now();
    const res = this.q.updateSchedule.run(
      args.state ?? null,
      args.waitingSince ?? null,
      args.nextAction ?? null,
      args.nextActionAt ?? null,
      args.reminderStage ?? null,
      args.remindedAt ? JSON.stringify([...args.remindedAt]) : null,
      args.defaultAt ?? null,
      args.expiresAt ?? null,
      now,
      args.sessionKey,
      args.turnKey,
      args.requestId,
    );
    return Number(res.changes ?? 0) > 0;
  }

  markSettled(args: MarkRequestSettledArgs): void {
    const now = args.updatedAt ?? this.now();
    const res = this.q.markSettled.run(
      args.state,
      args.settledAt,
      args.settledReason ?? null,
      args.kind ?? null,
      args.title ?? null,
      now,
      args.sessionKey,
      args.turnKey,
      args.requestId,
    );
    if (Number(res.changes ?? 0) === 0 && args.openedAt !== undefined) {
      this.q.upsertSettled.run(
        args.sessionKey,
        args.turnKey,
        args.requestId,
        args.state,
        args.openedAt,
        args.waitingSince ?? args.openedAt,
        args.riskLevel ?? 'high',
        args.settledAt,
        args.settledReason ?? null,
        args.kind ?? null,
        args.title ?? null,
        now,
      );
    }
  }

  markExpiredParked(args: MarkRequestExpiredParkedArgs): void {
    const now = args.updatedAt ?? this.now();
    const settledReason = args.settledReason ?? 'expired_parked';
    const res = this.q.markExpiredParked.run(
      args.resumeHint,
      args.settledAt,
      settledReason,
      args.kind ?? null,
      args.title ?? null,
      now,
      args.sessionKey,
      args.turnKey,
      args.requestId,
    );
    if (Number(res.changes ?? 0) === 0 && args.openedAt !== undefined) {
      this.q.upsertExpiredParked.run(
        args.sessionKey,
        args.turnKey,
        args.requestId,
        args.openedAt,
        args.waitingSince ?? args.openedAt,
        args.riskLevel ?? 'high',
        args.resumeHint,
        args.settledAt,
        settledReason,
        args.kind ?? null,
        args.title ?? null,
        now,
      );
    }
  }

  /** Apply a `RequestWaitStateUpdate` emitted by `Lane.onRequestWaitState`. */
  applyUpdate(update: RequestWaitStateUpdate): void {
    if (update.state === 'expired_parked') {
      this.markExpiredParked({
        sessionKey: update.sessionKey,
        turnKey: update.turnKey,
        requestId: update.requestId,
        resumeHint:
          update.parkedResumeHint ??
          buildResumeHint(update.sessionKey, update.title, update.settledReason === 'expired_unparkable'),
        settledAt: update.settledAt ?? this.now(),
        ...(update.settledReason !== undefined ? { settledReason: update.settledReason } : {}),
        kind: update.kind,
        title: update.title,
        openedAt: update.openedAt,
        waitingSince: update.waitingSince,
        riskLevel: update.riskLevel,
      });
      return;
    }
    if (update.state === 'answered' || update.state === 'default_assumed' || update.state === 'withdrawn') {
      this.markSettled({
        sessionKey: update.sessionKey,
        turnKey: update.turnKey,
        requestId: update.requestId,
        state: update.state,
        settledAt: update.settledAt ?? this.now(),
        ...(update.settledReason !== undefined ? { settledReason: update.settledReason } : {}),
        kind: update.kind,
        title: update.title,
        openedAt: update.openedAt,
        waitingSince: update.waitingSince,
        riskLevel: update.riskLevel,
      });
      return;
    }
    this.upsertOpen({
      sessionKey: update.sessionKey,
      turnKey: update.turnKey,
      requestId: update.requestId,
      state: update.state,
      openedAt: update.openedAt,
      waitingSince: update.waitingSince,
      riskLevel: update.riskLevel,
      ...(update.nextAction !== undefined ? { nextAction: update.nextAction } : {}),
      ...(update.nextActionAt !== undefined ? { nextActionAt: update.nextActionAt } : {}),
      reminderStage: update.reminderStage,
      remindedAt: update.remindedAt,
      ...(update.defaultAt !== undefined ? { defaultAt: update.defaultAt } : {}),
      ...(update.expiresAt !== undefined ? { expiresAt: update.expiresAt } : {}),
      ...(update.agentSessionKey !== undefined ? { agentSessionKey: update.agentSessionKey } : {}),
      ...(update.appointmentId !== undefined ? { appointmentId: update.appointmentId } : {}),
      ...(update.appointedBy !== undefined ? { appointedBy: update.appointedBy } : {}),
      ...(update.agentDeadlineAt !== undefined ? { agentDeadlineAt: update.agentDeadlineAt } : {}),
      ...(update.passUp !== undefined ? { passUp: update.passUp } : {}),
      kind: update.kind,
      title: update.title,
    });
  }

  get(sessionKey: string, turnKey: string, requestId: string): RequestWaitRecord | undefined {
    const row = this.q.get.get(sessionKey, turnKey, requestId) as StoredWaitRow | undefined;
    return row ? rowToRecord(row) : undefined;
  }

  getActive(sessionKey: string, requestId: string): RequestWaitRecord | undefined {
    const row = this.q.getActive.get(sessionKey, requestId) as StoredWaitRow | undefined;
    return row ? rowToRecord(row) : undefined;
  }

  /** Hydrate `InitialRequestWaitState` for `LaneOptions.initialWaitState` on restart confirmation. */
  initialWaitState(args: { sessionKey: string; turnKey: string; requestId: string }): InitialRequestWaitState | undefined {
    const rec = this.get(args.sessionKey, args.turnKey, args.requestId);
    if (!rec) return undefined;
    return {
      state: rec.state,
      openedAt: rec.openedAt,
      waitingSince: rec.waitingSince,
      reminderStage: rec.reminderStage,
      remindedAt: [...rec.remindedAt],
      ...(rec.defaultAt !== undefined ? { defaultAt: rec.defaultAt } : {}),
      ...(rec.expiresAt !== undefined ? { expiresAt: rec.expiresAt } : {}),
      ...(rec.agentSessionKey !== undefined ? { agentSessionKey: rec.agentSessionKey } : {}),
      ...(rec.appointmentId !== undefined ? { appointmentId: rec.appointmentId } : {}),
      ...(rec.appointedBy !== undefined ? { appointedBy: rec.appointedBy } : {}),
      ...(rec.agentDeadlineAt !== undefined ? { agentDeadlineAt: rec.agentDeadlineAt } : {}),
      ...(rec.passUp !== undefined ? { passUp: rec.passUp } : {}),
    };
  }

  /**
   * Look up an expired-parked request (`RQ-7`).
   * Returns `undefined` when:
   * - a live open/reminded/pending_agent request exists for `requestId` (when `turnKey` is omitted),
   * - a newer turn in the same session reused `requestId` and settled non-expired (`RQ-1`), or
   * - `sessionKey` is omitted and multiple sessions have an expired row for `requestId` (ambiguous).
   */
  lookupExpired(query: LookupExpiredQuery): ExpiredRequestInfo | undefined {
    const turnKey = query.turnKey ?? query.turnId;
    if (query.sessionKey !== undefined && turnKey !== undefined) {
      const row = this.q.get.get(query.sessionKey, turnKey, query.requestId) as StoredWaitRow | undefined;
      if (!row || row.state !== 'expired_parked') return undefined;
      return toExpiredInfo(row);
    }
    if (query.sessionKey !== undefined) {
      if (this.q.hasActiveBySessionReq.get(query.sessionKey, query.requestId)) return undefined;
      const latest = this.q.latestBySessionReq.get(query.sessionKey, query.requestId) as StoredWaitRow | undefined;
      if (!latest || latest.state !== 'expired_parked') return undefined;
      return toExpiredInfo(latest);
    }
    if (this.q.hasActiveByReq.get(query.requestId)) return undefined;
    const rows = this.q.allByReq.all(query.requestId) as unknown as StoredWaitRow[];
    if (rows.length === 0) return undefined;
    const latestBySession = new Map<string, StoredWaitRow>();
    for (const r of rows) {
      if (!latestBySession.has(r.session_key)) latestBySession.set(r.session_key, r);
    }
    let match: StoredWaitRow | undefined;
    for (const latest of latestBySession.values()) {
      if (latest.state === 'expired_parked') {
        if (match !== undefined) return undefined; // ambiguous across multiple sessions
        match = latest;
      }
    }
    return match ? toExpiredInfo(match) : undefined;
  }

  listParked(sessionKey?: string, limit = DEFAULT_PARKED_LIMIT): ParkedRequest[] {
    const capped = Math.max(1, Math.min(MAX_PARKED_LIMIT, Math.trunc(limit)));
    const rows = (
      sessionKey !== undefined
        ? this.q.listParkedBySession.all(sessionKey, capped)
        : this.q.listParkedAll.all(capped)
    ) as unknown as StoredWaitRow[];
    return rows.map((r) => {
      const turnId = parseTurnId(r.turn_key);
      return {
        sessionKey: r.session_key,
        ...(turnId !== undefined ? { turnId } : {}),
        requestId: r.request_id,
        kind: r.request_kind ?? 'tool_approval',
        title: r.request_title ?? r.request_id,
        openedAt: r.opened_at,
        expiredAt: r.settled_at ?? r.updated_at,
        resumeHint:
          r.parked_resume_hint ??
          buildResumeHint(r.session_key, r.request_title ?? undefined, r.settled_reason === 'expired_unparkable'),
      };
    });
  }

  /** Delete terminal rows older than `beforeTs`. Active rows are never pruned. */
  prune(beforeTs: number): number {
    const res = this.q.prune.run(beforeTs);
    return Number(res.changes ?? 0);
  }
}
