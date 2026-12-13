import { createHash } from 'node:crypto';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type {
  AppointedDecision,
  AppointedDecisionsListQuery,
  Decision,
  OverturnStatus,
  ParkedRequest,
  RequestHistory,
  RequestHistoryLookup,
  RequestKind,
  RequestNextAction,
  RequestPassUp,
  RequestRiskLevel,
  RequestWaitState,
  ResolvedBy,
} from '@agents-io/protocol';
import {
  buildResumeHint,
  type ExpiredRequestInfo,
  type InitialRequestWaitState,
  type RequestWaitStateUpdate,
} from '@agents-io/session';
import { appendHistory, finalHistory, openedHistory, passHistory, readHistory, requestNote } from './request-history.js';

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
  history_json: string | null;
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
  history: RequestHistory;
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

export interface RequestGrantScope {
  ruleId: string;
  stepIndex: number;
  kinds: RequestKind[];
  maxRisk: 'low' | 'medium';
}

export interface SetPendingAgentGrantArgs {
  sessionKey: string;
  turnKey: string;
  requestId: string;
  openedAt: number;
  waitingSince?: number;
  riskLevel: RequestRiskLevel;
  agentSessionKey: string;
  ruleId: string;
  appointmentId?: string;
  appointedBy: string;
  stepIndex: number;
  agentDeadlineAt: number;
  grantScope: RequestGrantScope;
  assignment?: 'upstream' | 'role' | 'rule';
  reviewInputId?: string;
  dispatchId?: string;
  kind?: RequestKind;
  title?: string;
  updatedAt?: number;
}

export interface RecordAgentAnswerArgs {
  sessionKey: string;
  turnKey: string;
  requestId: string;
  requestKind: RequestKind;
  requestTitle: string;
  riskLevel: RequestRiskLevel;
  ruleId: string;
  appointmentId: string;
  appointedBy: string;
  delegateSessionKey: string;
  delegateAgent?: string;
  by: Exclude<ResolvedBy, string>;
  decision: Decision;
  note?: string;
  decidedAt: number;
  openedAt?: number;
  waitingSince?: number;
}

export interface AgentAnswerLookup {
  source: 'wait_state' | 'legacy_table';
  decision: AppointedDecision;
}

export interface UpdateAgentAnswerOverturnArgs {
  source: 'wait_state' | 'legacy_table';
  id: string;
  sessionKey: string;
  turnKey: string;
  requestId: string;
  status: OverturnStatus;
  at: number;
  by: string;
  note?: string;
  inputId?: string;
}

interface StoredAnsweredByJson {
  id: string;
  ruleId: string;
  appointmentId: string;
  appointedBy: string;
  delegateSessionKey: string;
  delegateAgent?: string;
  by?: Exclude<ResolvedBy, string>;
}

interface LegacyAppointedDecisionRow {
  id: string;
  session_key: string;
  turn_key: string;
  request_id: string;
  request_kind: RequestKind;
  request_title: string;
  risk_level: RequestRiskLevel;
  appointment_id: string;
  appointed_by: string;
  delegate_session_key: string;
  delegate_agent: string | null;
  decision_json: string;
  note: string | null;
  decided_at: number;
  overturn_status: OverturnStatus | null;
  overturned_at: number | null;
  overturned_by: string | null;
  overturn_note: string | null;
  overturn_input_id: string | null;
}

export function parseGrantScope(raw: string | undefined): RequestGrantScope | undefined {
  if (!raw) return undefined;
  try {
    const v = JSON.parse(raw) as Partial<RequestGrantScope>;
    if (!v || typeof v !== 'object') return undefined;
    if (typeof v.ruleId !== 'string' || !v.ruleId) return undefined;
    if (typeof v.stepIndex !== 'number' || !Number.isInteger(v.stepIndex) || v.stepIndex < 0) return undefined;
    if (!Array.isArray(v.kinds) || v.kinds.length === 0) return undefined;
    if (v.maxRisk !== 'low' && v.maxRisk !== 'medium') return undefined;
    return {
      ruleId: v.ruleId,
      stepIndex: v.stepIndex,
      kinds: v.kinds.filter((k): k is RequestKind => typeof k === 'string'),
      maxRisk: v.maxRisk,
    };
  } catch {
    return undefined;
  }
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

function waitRowToAppointedDecision(r: StoredWaitRow): AppointedDecision | undefined {
  if (!r.answered_by_json || !r.decision_json) return undefined;
  let meta: Partial<StoredAnsweredByJson>;
  try {
    meta = JSON.parse(r.answered_by_json) as Partial<StoredAnsweredByJson>;
  } catch {
    return undefined;
  }
  let decision: Decision;
  try {
    decision = JSON.parse(r.decision_json) as Decision;
  } catch {
    decision = { kind: 'deny', message: 'unparseable decision record' };
  }
  const turnId = parseTurnId(r.turn_key);
  const id = typeof meta.id === 'string' && meta.id ? meta.id : `apd_${sha256Hex(`${r.session_key}:${r.turn_key}:${r.request_id}`).slice(0, 20)}`;
  const ruleId = typeof meta.ruleId === 'string' && meta.ruleId ? meta.ruleId : (r.appointment_id ?? 'unknown');
  const appointmentId = typeof meta.appointmentId === 'string' && meta.appointmentId ? meta.appointmentId : (r.appointment_id ?? ruleId);
  const appointedBy = typeof meta.appointedBy === 'string' && meta.appointedBy ? meta.appointedBy : (r.appointed_by ?? 'owner');
  const delegateSessionKey =
    typeof meta.delegateSessionKey === 'string' && meta.delegateSessionKey
      ? meta.delegateSessionKey
      : (r.agent_session_key ?? 'agent');
  const delegateAgent = typeof meta.delegateAgent === 'string' && meta.delegateAgent ? meta.delegateAgent : undefined;
  const decidedAt = r.settled_at ?? r.updated_at;
  const overturnStatus =
    r.overturn_status === 'overturned' ||
    r.overturn_status === 'overturned_interrupted' ||
    r.overturn_status === 'post_hoc_correction_only'
      ? r.overturn_status
      : undefined;
  return {
    id,
    sessionKey: r.session_key,
    turnKey: r.turn_key,
    ...(turnId !== undefined ? { turnId } : {}),
    requestId: r.request_id,
    requestKind: r.request_kind ?? 'tool_approval',
    requestTitle: r.request_title ?? r.request_id,
    riskLevel: r.risk_level,
    appointmentId,
    ruleId,
    appointedBy,
    delegateSessionKey,
    ...(delegateAgent !== undefined ? { delegateAgent } : {}),
    decision,
    ...(r.answer_note !== null && r.answer_note !== undefined ? { note: r.answer_note } : {}),
    decidedAt,
    ...(overturnStatus !== undefined ? { overturnStatus } : {}),
    ...(r.overturned_at !== null && r.overturned_at !== undefined ? { overturnedAt: r.overturned_at } : {}),
    ...(r.overturned_by !== null && r.overturned_by !== undefined ? { overturnedBy: r.overturned_by } : {}),
    ...(r.overturn_note !== null && r.overturn_note !== undefined ? { overturnNote: r.overturn_note } : {}),
    ...(r.overturn_input_id !== null && r.overturn_input_id !== undefined ? { overturnInputId: r.overturn_input_id } : {}),
  };
}

function legacyRowToAppointedDecision(r: LegacyAppointedDecisionRow): AppointedDecision {
  const turnId = parseTurnId(r.turn_key);
  let decision: Decision;
  try {
    decision = JSON.parse(r.decision_json) as Decision;
  } catch {
    decision = { kind: 'deny', message: 'unparseable decision record' };
  }
  return {
    id: r.id,
    sessionKey: r.session_key,
    turnKey: r.turn_key,
    ...(turnId !== undefined ? { turnId } : {}),
    requestId: r.request_id,
    requestKind: r.request_kind,
    requestTitle: r.request_title,
    riskLevel: r.risk_level,
    appointmentId: r.appointment_id,
    ruleId: r.appointment_id,
    appointedBy: r.appointed_by,
    delegateSessionKey: r.delegate_session_key,
    ...(r.delegate_agent !== null ? { delegateAgent: r.delegate_agent } : {}),
    decision,
    ...(r.note !== null ? { note: r.note } : {}),
    decidedAt: r.decided_at,
    ...(r.overturn_status !== null ? { overturnStatus: r.overturn_status } : {}),
    ...(r.overturned_at !== null ? { overturnedAt: r.overturned_at } : {}),
    ...(r.overturned_by !== null ? { overturnedBy: r.overturned_by } : {}),
    ...(r.overturn_note !== null ? { overturnNote: r.overturn_note } : {}),
    ...(r.overturn_input_id !== null ? { overturnInputId: r.overturn_input_id } : {}),
  };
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
  by?: ResolvedBy;
  decisionKind?: string;
  note?: string;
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
  // Older rows know only the last delegate and findings. Reconstruct what they
  // actually record, without inventing a succession of steps or replaying them.
  const saved = readHistory(r.history_json);
  let history = saved ?? openedHistory(r.session_key, r.opened_at);
  const lastPass = history.findLast((step) => step.kind === 'passed_up');
  const reason = requestNote(r.pass_up_reason, 128);
  const note = requestNote(r.pass_up_note);
  const passUp: RequestPassUp | undefined = reason
    ? { by: lastPass?.by ?? requestNote(r.agent_session_key, 128) ?? 'agent', at: lastPass?.at ?? r.waiting_since, reason, ...(note ? { note } : {}) }
    : undefined;
  if (!saved) {
    if (r.agent_session_key) history = appendHistory(history, { kind: 'assigned', at: r.opened_at, to: r.agent_session_key });
    if (passUp) history = passHistory(history, passUp);
  }
  // During a rolling upgrade an older writer may settle an already upgraded row.
  if (!ACTIVE_STATES.has(r.state)) {
    history = finalHistory(history, { state: r.state, settledAt: r.settled_at ?? r.updated_at, settledReason: r.settled_reason ?? undefined });
  }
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
    history,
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
    | 'setPendingAgentGrant'
    | 'clearAgentReview'
    | 'findActiveGrantExact'
    | 'findActiveGrantLatest'
    | 'listPendingAgentAll'
    | 'listPendingAgentBySession'
    | 'listPendingAgentEdges'
    | 'get'
    | 'getActive'
    | 'getStateAndSteps'
    | 'settledByOpening'
    | 'markReminderSent'
    | 'recordExecutedSteps'
    | 'updateSchedule'
    | 'markSettled'
    | 'upsertSettled'
    | 'markExpiredParked'
    | 'upsertExpiredParked'
    | 'recordAgentAnswerUpdate'
    | 'recordAgentAnswerInsert'
    | 'getAgentAnswerExact'
    | 'getAgentAnswerLatest'
    | 'updateWaitStateOverturn'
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
        history_json TEXT,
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
      CREATE INDEX IF NOT EXISTS request_wait_state_opened
        ON request_wait_state (opened_at);
      CREATE INDEX IF NOT EXISTS request_wait_state_token
        ON request_wait_state (review_token_hash) WHERE review_token_hash IS NOT NULL;
    `);
    // Strictly additive nullable columns on existing DBs (`MIN_READER_VERSION = 1`, TS-7).
    const existingCols = new Set(
      (this.db.prepare('PRAGMA table_info(request_wait_state)').all() as Array<{ name: string }>).map((c) => c.name),
    );
    const additiveCols: ReadonlyArray<readonly [string, string]> = [
      ['history_json', 'TEXT'],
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
          pass_up_note, pass_up_reason, history_json,
          request_kind, request_title, executed_steps_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
          grant_scope_json = CASE
            WHEN excluded.state = 'pending_agent' THEN request_wait_state.grant_scope_json
            ELSE NULL
          END,
          history_json = excluded.history_json,
          pass_up_note = CASE WHEN excluded.pass_up_reason IS NOT NULL THEN excluded.pass_up_note ELSE request_wait_state.pass_up_note END,
          pass_up_reason = COALESCE(excluded.pass_up_reason, request_wait_state.pass_up_reason),
          request_kind = COALESCE(excluded.request_kind, request_wait_state.request_kind),
          request_title = COALESCE(excluded.request_title, request_wait_state.request_title),
          executed_steps_json = COALESCE(excluded.executed_steps_json, request_wait_state.executed_steps_json),
          updated_at = excluded.updated_at
      `),
      setPendingAgentGrant: this.db.prepare(`
        INSERT INTO request_wait_state (
          session_key, turn_key, request_id, state, opened_at, waiting_since, risk_level,
          next_action, next_action_at, reminder_stage,
          agent_session_key, appointment_id, appointed_by, rule_step_index, agent_deadline_at,
          grant_scope_json, review_token_hash, review_input_id, dispatch_id,
          request_kind, request_title, history_json, updated_at
        ) VALUES (?, ?, ?, 'pending_agent', ?, ?, ?, 'agent_timeout', ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_key, turn_key, request_id) DO UPDATE SET
          state = 'pending_agent',
          history_json = excluded.history_json,
          risk_level = excluded.risk_level,
          next_action = 'agent_timeout',
          next_action_at = excluded.next_action_at,
          agent_session_key = excluded.agent_session_key,
          appointment_id = excluded.appointment_id,
          appointed_by = excluded.appointed_by,
          rule_step_index = excluded.rule_step_index,
          agent_deadline_at = excluded.agent_deadline_at,
          grant_scope_json = excluded.grant_scope_json,
          review_token_hash = excluded.review_token_hash,
          review_input_id = excluded.review_input_id,
          dispatch_id = excluded.dispatch_id,
          request_kind = COALESCE(excluded.request_kind, request_wait_state.request_kind),
          request_title = COALESCE(excluded.request_title, request_wait_state.request_title),
          updated_at = excluded.updated_at
      `),
      clearAgentReview: this.db.prepare(`
        UPDATE request_wait_state
        SET review_token_hash = NULL,
            agent_deadline_at = NULL,
            grant_scope_json = NULL,
            history_json = COALESCE(?, history_json),
            pass_up_note = CASE WHEN ? IS NOT NULL THEN ? ELSE pass_up_note END,
            pass_up_reason = COALESCE(?, pass_up_reason),
            updated_at = ?
        WHERE session_key = ? AND turn_key = ? AND request_id = ?
      `),
      findActiveGrantExact: this.db.prepare(`
        SELECT * FROM request_wait_state
        WHERE session_key = ? AND turn_key = ? AND request_id = ? AND state = 'pending_agent'
        LIMIT 1
      `),
      findActiveGrantLatest: this.db.prepare(`
        SELECT * FROM request_wait_state
        WHERE session_key = ? AND request_id = ? AND state = 'pending_agent'
        ORDER BY opened_at DESC, updated_at DESC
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
      settledByOpening: this.db.prepare(
        "SELECT * FROM request_wait_state WHERE opened_at = ? AND state IN ('answered', 'withdrawn', 'expired_parked', 'default_assumed')",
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
        WHERE session_key = ? AND turn_key = ? AND request_id = ? AND state IN ('open', 'reminded', 'pending_agent')
      `),
      markSettled: this.db.prepare(`
        UPDATE request_wait_state
        SET state = ?,
            history_json = ?,
            next_action = NULL,
            next_action_at = NULL,
            agent_deadline_at = NULL,
            review_token_hash = NULL,
            grant_scope_json = NULL,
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
          request_kind, request_title, history_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_key, turn_key, request_id) DO UPDATE SET
          state = excluded.state,
          history_json = excluded.history_json,
          next_action = NULL,
          next_action_at = NULL,
          agent_deadline_at = NULL,
          review_token_hash = NULL,
          grant_scope_json = NULL,
          settled_at = excluded.settled_at,
          settled_reason = excluded.settled_reason,
          request_kind = COALESCE(excluded.request_kind, request_wait_state.request_kind),
          request_title = COALESCE(excluded.request_title, request_wait_state.request_title),
          updated_at = excluded.updated_at
      `),
      markExpiredParked: this.db.prepare(`
        UPDATE request_wait_state
        SET state = 'expired_parked',
            history_json = ?,
            next_action = NULL,
            next_action_at = NULL,
            agent_deadline_at = NULL,
            review_token_hash = NULL,
            grant_scope_json = NULL,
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
          request_kind, request_title, history_json, updated_at
        ) VALUES (?, ?, ?, 'expired_parked', ?, ?, ?, NULL, NULL, 0, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_key, turn_key, request_id) DO UPDATE SET
          state = 'expired_parked',
          history_json = excluded.history_json,
          next_action = NULL,
          next_action_at = NULL,
          agent_deadline_at = NULL,
          review_token_hash = NULL,
          grant_scope_json = NULL,
          parked_resume_hint = excluded.parked_resume_hint,
          settled_at = excluded.settled_at,
          settled_reason = excluded.settled_reason,
          request_kind = COALESCE(excluded.request_kind, request_wait_state.request_kind),
          request_title = COALESCE(excluded.request_title, request_wait_state.request_title),
          updated_at = excluded.updated_at
      `),
      recordAgentAnswerUpdate: this.db.prepare(`
        UPDATE request_wait_state
        SET state = 'answered',
            next_action = NULL,
            next_action_at = NULL,
            agent_deadline_at = NULL,
            review_token_hash = NULL,
            grant_scope_json = NULL,
            agent_session_key = COALESCE(agent_session_key, ?),
            appointment_id = COALESCE(appointment_id, ?),
            appointed_by = COALESCE(appointed_by, ?),
            settled_at = COALESCE(settled_at, ?),
            settled_reason = COALESCE(settled_reason, 'appointed_agent'),
            request_kind = COALESCE(request_kind, ?),
            request_title = COALESCE(request_title, ?),
            answered_by_json = ?,
            decision_json = ?,
            answer_note = ?,
            updated_at = ?
        WHERE session_key = ? AND turn_key = ? AND request_id = ? AND answered_by_json IS NULL
      `),
      recordAgentAnswerInsert: this.db.prepare(`
        INSERT OR IGNORE INTO request_wait_state (
          session_key, turn_key, request_id, state, opened_at, waiting_since, risk_level,
          next_action, next_action_at, reminder_stage,
          agent_session_key, appointment_id, appointed_by,
          settled_at, settled_reason, request_kind, request_title,
          answered_by_json, decision_json, answer_note, updated_at
        ) VALUES (?, ?, ?, 'answered', ?, ?, ?, NULL, NULL, 0, ?, ?, ?, ?, 'appointed_agent', ?, ?, ?, ?, ?, ?)
      `),
      getAgentAnswerExact: this.db.prepare(`
        SELECT * FROM request_wait_state
        WHERE session_key = ? AND turn_key = ? AND request_id = ? AND answered_by_json IS NOT NULL
        LIMIT 1
      `),
      getAgentAnswerLatest: this.db.prepare(`
        SELECT * FROM request_wait_state
        WHERE session_key = ? AND request_id = ? AND answered_by_json IS NOT NULL
        ORDER BY COALESCE(settled_at, updated_at) DESC, updated_at DESC
        LIMIT 1
      `),
      updateWaitStateOverturn: this.db.prepare(`
        UPDATE request_wait_state
        SET overturn_status = ?,
            overturned_at = ?,
            overturned_by = ?,
            overturn_note = ?,
            overturn_input_id = ?,
            updated_at = ?
        WHERE session_key = ? AND turn_key = ? AND request_id = ?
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

  /** Read-only existence check for legacy pre-upgrade tables (`TS-7` rollback safety). */
  tableExists(name: string): boolean {
    return (
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined
    );
  }

  upsertOpen(args: UpsertOpenRequestWait): void {
    const now = args.updatedAt ?? this.now();
    const state = args.state ?? (args.reminderStage && args.reminderStage > 0 ? 'reminded' : 'open');
    const previous = this.get(args.sessionKey, args.turnKey, args.requestId);
    if (previous && !ACTIVE_STATES.has(previous.state) && previous.openedAt === args.openedAt) return;
    let history = previous?.openedAt === args.openedAt ? previous.history : openedHistory(args.sessionKey, args.openedAt);
    const target = state === 'pending_agent' ? args.agentSessionKey : undefined;
    const lastPass = previous?.passUp;
    if (args.passUp && (history.at(-1)?.kind === 'passed_up' || !lastPass ||
        args.passUp.reason !== lastPass.reason || requestNote(args.passUp.by, 128) !== lastPass.by)) {
      history = passHistory(history, args.passUp, target ?? 'human');
    }
    if (target && (previous?.state !== 'pending_agent' || previous.agentSessionKey !== target || history.at(-1)?.kind === 'passed_up')) {
      const transfer = previous?.state === 'pending_agent' && previous.agentSessionKey && history.at(-1)?.kind !== 'passed_up';
      history = appendHistory(history, {
        kind: transfer ? 'transferred' : 'assigned',
        at: args.waitingSince,
        by: transfer ? previous.agentSessionKey : args.sessionKey,
        to: target,
        ...(transfer ? { reason: 'role_handover' } : {}),
      });
    }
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
      requestNote(args.passUp?.note) ?? null,
      requestNote(args.passUp?.reason, 128) ?? null,
      JSON.stringify(history),
      args.kind ?? null,
      args.title ?? null,
      executedJson,
      now,
    );
  }

  /**
   * Persist an active single-request standing grant in `request_wait_state` (`io.rules` §3.4). The grant is the
   * agent's whole standing: it answers with the ordinary tool, no token (decision 86; `review_token_hash` stays empty).
   */
  setPendingAgentGrant(args: SetPendingAgentGrantArgs): void {
    const now = args.updatedAt ?? this.now();
    const previous = this.get(args.sessionKey, args.turnKey, args.requestId);
    if (previous && !ACTIVE_STATES.has(previous.state)) return;
    let history = previous?.history ?? openedHistory(args.sessionKey, args.openedAt);
    const last = history.at(-1);
    if (last?.kind === 'assigned' && last.to === requestNote(args.agentSessionKey, 128)) {
      if (args.assignment) last.reason = args.assignment;
    } else if (last?.kind !== 'transferred' || last.to !== requestNote(args.agentSessionKey, 128)) {
      history = appendHistory(history, { kind: 'assigned', at: now, by: args.sessionKey, to: args.agentSessionKey, reason: args.assignment });
    }
    this.q.setPendingAgentGrant.run(
      args.sessionKey,
      args.turnKey,
      args.requestId,
      args.openedAt,
      args.waitingSince ?? args.openedAt,
      args.riskLevel,
      args.agentDeadlineAt,
      args.agentSessionKey,
      args.appointmentId ?? args.ruleId,
      args.appointedBy,
      args.stepIndex,
      args.agentDeadlineAt,
      JSON.stringify(args.grantScope),
      null,
      args.reviewInputId ?? null,
      args.dispatchId ?? null,
      args.kind ?? null,
      args.title ?? null,
      JSON.stringify(history),
      now,
    );
  }

  /** Clear single-request grant columns (and optionally record pass-up findings) on reply, timeout, preemption, revocation, or restart. */
  clearPendingAgentGrant(
    sessionKey: string,
    turnKey: string,
    requestId: string,
    passUp?: { note?: string; reason?: string },
  ): boolean {
    const now = this.now();
    const reason = requestNote(passUp?.reason, 128);
    const note = requestNote(passUp?.note);
    const pending = reason && this.findActiveGrant(sessionKey, requestId, turnKey);
    const history = pending && reason
      ? passHistory(pending.history, { at: now, by: pending.agentSessionKey ?? 'agent', reason, note })
      : undefined;
    const res = this.q.clearAgentReview.run(
      history ? JSON.stringify(history) : null,
      reason ?? null,
      note ?? null,
      reason ?? null,
      now,
      sessionKey,
      turnKey,
      requestId,
    );
    return Number(res.changes ?? 0) > 0;
  }

  /** Alias for `clearPendingAgentGrant`. */
  clearAgentReview(
    sessionKey: string,
    turnKey: string,
    requestId: string,
    passUp?: { note?: string; reason?: string },
  ): boolean {
    return this.clearPendingAgentGrant(sessionKey, turnKey, requestId, passUp);
  }

  /** Find an active `pending_agent` grant for `(sessionKey, requestId)` (optionally scoped to `turnKey`). */
  findActiveGrant(sessionKey: string, requestId: string, turnKey?: string): RequestWaitRecord | undefined {
    const row = (
      turnKey !== undefined
        ? this.q.findActiveGrantExact.get(sessionKey, turnKey, requestId)
        : this.q.findActiveGrantLatest.get(sessionKey, requestId)
    ) as StoredWaitRow | undefined;
    return row ? rowToRecord(row) : undefined;
  }

  /** Look up the latest `request_wait_state` row for `(sessionKey, requestId)` regardless of state. */
  findLatestBySessionReq(sessionKey: string, requestId: string): RequestWaitRecord | undefined {
    const row = this.q.latestBySessionReq.get(sessionKey, requestId) as StoredWaitRow | undefined;
    return row ? rowToRecord(row) : undefined;
  }

  /**
   * Record durable agent-answer audit data onto `request_wait_state.{answered_by_json, decision_json, answer_note}`
   * (exempted from `prune()` via `AND answered_by_json IS NULL`). Idempotent per `(sessionKey, turnKey, requestId)`.
   */
  recordAgentAnswer(args: RecordAgentAnswerArgs): AppointedDecision | undefined {
    const id = `apd_${sha256Hex(`${args.sessionKey}:${args.turnKey}:${args.requestId}`).slice(0, 20)}`;
    const answeredBy: StoredAnsweredByJson = {
      id,
      ruleId: args.ruleId,
      appointmentId: args.appointmentId,
      appointedBy: args.appointedBy,
      delegateSessionKey: args.delegateSessionKey,
      ...(args.delegateAgent !== undefined ? { delegateAgent: args.delegateAgent } : {}),
      by: args.by,
    };
    const answeredByJson = JSON.stringify(answeredBy);
    const decisionJson = JSON.stringify(args.decision);
    const now = this.now();
    const res = this.q.recordAgentAnswerUpdate.run(
      args.delegateSessionKey,
      args.appointmentId,
      args.appointedBy,
      args.decidedAt,
      args.requestKind,
      args.requestTitle,
      answeredByJson,
      decisionJson,
      args.note ?? null,
      now,
      args.sessionKey,
      args.turnKey,
      args.requestId,
    );
    if (Number(res.changes ?? 0) === 0) {
      this.q.recordAgentAnswerInsert.run(
        args.sessionKey,
        args.turnKey,
        args.requestId,
        args.openedAt ?? args.decidedAt,
        args.waitingSince ?? args.openedAt ?? args.decidedAt,
        args.riskLevel,
        args.delegateSessionKey,
        args.appointmentId,
        args.appointedBy,
        args.decidedAt,
        args.requestKind,
        args.requestTitle,
        answeredByJson,
        decisionJson,
        args.note ?? null,
        now,
      );
    }
    const row = this.q.getAgentAnswerExact.get(args.sessionKey, args.turnKey, args.requestId) as StoredWaitRow | undefined;
    return row ? waitRowToAppointedDecision(row) : undefined;
  }

  /**
   * List durable agent-answered requests from `request_wait_state` (where `answered_by_json IS NOT NULL`),
   * merging any pre-upgrade rows from legacy `appointed_decisions` if that table exists (`TS-7`).
   */
  listAgentAnswers(query: AppointedDecisionsListQuery = {}): AppointedDecision[] {
    const limit = Math.max(1, Math.min(500, Math.trunc(query.limit ?? 50)));
    const waitClauses: string[] = ['answered_by_json IS NOT NULL'];
    const waitParams: (string | number)[] = [];
    if (query.sessionKey !== undefined) {
      waitClauses.push('session_key = ?');
      waitParams.push(query.sessionKey);
    }
    if (query.delegateSessionKey !== undefined) {
      waitClauses.push('agent_session_key = ?');
      waitParams.push(query.delegateSessionKey);
    }
    if (query.since !== undefined) {
      waitClauses.push('COALESCE(settled_at, updated_at) >= ?');
      waitParams.push(query.since);
    }
    const waitSql = `SELECT * FROM request_wait_state WHERE ${waitClauses.join(' AND ')} ORDER BY COALESCE(settled_at, updated_at) DESC, updated_at DESC`;
    const waitRows = this.db.prepare(waitSql).all(...waitParams) as unknown as StoredWaitRow[];

    const byKey = new Map<string, AppointedDecision>();
    const matchesQuery = (d: AppointedDecision): boolean => {
      if (query.sessionKey !== undefined && d.sessionKey !== query.sessionKey) return false;
      if (query.delegateSessionKey !== undefined && d.delegateSessionKey !== query.delegateSessionKey) return false;
      if (query.since !== undefined && d.decidedAt < query.since) return false;
      if (query.appointmentId !== undefined) {
        if (d.appointmentId !== query.appointmentId && d.ruleId !== query.appointmentId) return false;
      }
      return true;
    };

    for (const r of waitRows) {
      const dec = waitRowToAppointedDecision(r);
      if (!dec || !matchesQuery(dec)) continue;
      byKey.set(`${dec.sessionKey}\0${dec.turnKey}\0${dec.requestId}`, dec);
    }

    if (this.tableExists('appointed_decisions')) {
      try {
        const legClauses: string[] = [];
        const legParams: (string | number)[] = [];
        if (query.sessionKey !== undefined) {
          legClauses.push('session_key = ?');
          legParams.push(query.sessionKey);
        }
        if (query.appointmentId !== undefined) {
          legClauses.push('appointment_id = ?');
          legParams.push(query.appointmentId);
        }
        if (query.delegateSessionKey !== undefined) {
          legClauses.push('delegate_session_key = ?');
          legParams.push(query.delegateSessionKey);
        }
        if (query.since !== undefined) {
          legClauses.push('decided_at >= ?');
          legParams.push(query.since);
        }
        const legWhere = legClauses.length > 0 ? `WHERE ${legClauses.join(' AND ')}` : '';
        const legRows = this.db
          .prepare(`SELECT * FROM appointed_decisions ${legWhere} ORDER BY decided_at DESC, id DESC`)
          .all(...legParams) as unknown as LegacyAppointedDecisionRow[];
        for (const lr of legRows) {
          const dec = legacyRowToAppointedDecision(lr);
          const key = `${dec.sessionKey}\0${dec.turnKey}\0${dec.requestId}`;
          if (!byKey.has(key) && matchesQuery(dec)) {
            byKey.set(key, dec);
          }
        }
      } catch {
        // Pre-upgrade table may have unexpected schema; ignore safely.
      }
    }

    return [...byKey.values()]
      .sort((a, b) => (b.decidedAt !== a.decidedAt ? b.decidedAt - a.decidedAt : b.id.localeCompare(a.id)))
      .slice(0, limit);
  }

  /** Look up one durable agent-answered request (checking `request_wait_state` first, then legacy `appointed_decisions`). */
  getAgentAnswer(sessionKey: string, requestId: string, turnKey?: string): AgentAnswerLookup | undefined {
    const waitRow = (
      turnKey !== undefined
        ? this.q.getAgentAnswerExact.get(sessionKey, turnKey, requestId)
        : this.q.getAgentAnswerLatest.get(sessionKey, requestId)
    ) as StoredWaitRow | undefined;
    if (waitRow) {
      const dec = waitRowToAppointedDecision(waitRow);
      if (dec) return { source: 'wait_state', decision: dec };
    }
    if (this.tableExists('appointed_decisions')) {
      try {
        const legRow = (
          turnKey !== undefined
            ? this.db
                .prepare('SELECT * FROM appointed_decisions WHERE session_key = ? AND turn_key = ? AND request_id = ? LIMIT 1')
                .get(sessionKey, turnKey, requestId)
            : this.db
                .prepare('SELECT * FROM appointed_decisions WHERE session_key = ? AND request_id = ? ORDER BY decided_at DESC, id DESC LIMIT 1')
                .get(sessionKey, requestId)
        ) as LegacyAppointedDecisionRow | undefined;
        if (legRow) {
          return { source: 'legacy_table', decision: legacyRowToAppointedDecision(legRow) };
        }
      } catch {
        // Ignore legacy read errors
      }
    }
    return undefined;
  }

  /** Update overturn columns on an agent-answered request (`request_wait_state` or legacy `appointed_decisions`). */
  updateAgentAnswerOverturn(args: UpdateAgentAnswerOverturnArgs): AppointedDecision | undefined {
    if (args.source === 'wait_state') {
      this.q.updateWaitStateOverturn.run(
        args.status,
        args.at,
        args.by,
        args.note ?? null,
        args.inputId ?? null,
        this.now(),
        args.sessionKey,
        args.turnKey,
        args.requestId,
      );
      const row = this.q.getAgentAnswerExact.get(args.sessionKey, args.turnKey, args.requestId) as StoredWaitRow | undefined;
      return row ? waitRowToAppointedDecision(row) : undefined;
    }
    if (this.tableExists('appointed_decisions')) {
      try {
        this.db
          .prepare(
            'UPDATE appointed_decisions SET overturn_status = ?, overturned_at = ?, overturned_by = ?, overturn_note = ?, overturn_input_id = ? WHERE id = ?',
          )
          .run(args.status, args.at, args.by, args.note ?? null, args.inputId ?? null, args.id);
        const row = this.db
          .prepare('SELECT * FROM appointed_decisions WHERE id = ? LIMIT 1')
          .get(args.id) as LegacyAppointedDecisionRow | undefined;
        return row ? legacyRowToAppointedDecision(row) : undefined;
      } catch {
        return undefined;
      }
    }
    return undefined;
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
    const previous = this.get(args.sessionKey, args.turnKey, args.requestId);
    if (previous && !ACTIVE_STATES.has(previous.state)) return;
    const history = JSON.stringify(finalHistory(previous?.history ?? openedHistory(args.sessionKey, args.openedAt ?? args.settledAt), args));
    const res = this.q.markSettled.run(
      args.state,
      history,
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
        history,
        now,
      );
    }
  }

  markExpiredParked(args: MarkRequestExpiredParkedArgs): void {
    const now = args.updatedAt ?? this.now();
    const settledReason = args.settledReason ?? 'expired_parked';
    const previous = this.get(args.sessionKey, args.turnKey, args.requestId);
    if (previous && !ACTIVE_STATES.has(previous.state)) return;
    const history = JSON.stringify(finalHistory(previous?.history ?? openedHistory(args.sessionKey, args.openedAt ?? args.settledAt),
      { state: 'expired_parked', settledAt: args.settledAt, settledReason }));
    const res = this.q.markExpiredParked.run(
      history,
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
        history,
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
        ...update.outcome,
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

  /** Match the provider's original key. A timestamp alone is never an identity. */
  settledHistory(lookup: RequestHistoryLookup): RequestHistory | undefined {
    const rows = this.q.settledByOpening.all(lookup.openedAt) as unknown as StoredWaitRow[];
    const found = rows.filter((row) => lookup.matches({
      sessionKey: row.session_key, requestId: row.request_id, turnId: parseTurnId(row.turn_key),
    }));
    return found.length === 1 ? rowToRecord(found[0]!).history : undefined;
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
      history: rec.history,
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
