import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  APPOINTMENT_ID_PATTERN,
  classifyRequestRisk,
  redactLine,
  riskRank,
  type AgentResolver,
  type AppointedDecision,
  type AppointedDecisionsListAnswer,
  type AppointedDecisionsListQuery,
  type AppointedReplyArgs,
  type AppointedReplyResult,
  type Appointment,
  type AppointmentDraft,
  type AppointmentMaxRisk,
  type AppointmentRequestKind,
  type AppointmentScope,
  type BodyOf,
  type Decision,
  type HumanResolver,
  type Origin,
  type OverturnStatus,
  type RequestKind,
  type RequestOverturnArgs,
  type RequestOverturnResult,
  type RequestRiskLevel,
  type ResolvedBy,
  type SessionEvent,
  type TurnContext,
} from '@agents-io/protocol';
import {
  DEFAULT_MAX_DELEGATION_DEPTH,
  requestTurnKey,
  type AgentReviewArgs,
  type AgentReviewOutcome,
  type Hub,
} from '@agents-io/session';
import type { AppointmentConfig } from './config.js';
import type { DispatchStore } from './dispatches.js';
import type { LogFn, Outcome } from './gateway.js';
import type { RequestWaitStore } from './request-wait.js';

/*
 * Appointed-agent delegation manager (`RQ-8`, updated `RQ-6`, feature `requests.appointed`).
 *
 * Manages owner appointments (merging runtime SQLite rows with static `config.policy.appointments`),
 * evaluates matching & mandatory refusal guards, serializes and runs single-use review turns on
 * appointed interactive sessions with internal `Hub` watchers + `DispatchStore` records, validates
 * session-bound `request.appointed.reply` calls against SHA-256 token hashes (never persisting raw
 * review tokens), records durable `appointed_decisions` audit rows + owner feed notices, and
 * executes honest per-kind `requests.overturn` operations.
 */

const APPOINTMENT_ID_RE = new RegExp(APPOINTMENT_ID_PATTERN);
const ALLOWED_APPOINTMENT_KINDS = new Set<string>(['tool_approval', 'file_change', 'question', 'elicitation']);
const MIN_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 900_000;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_NOTE_CHARS = 1000;
const MAX_PROMPT_PREVIEW_CHARS = 1200;
const DEFAULT_DECISIONS_LIMIT = 50;
const MAX_DECISIONS_LIMIT = 500;

export interface ExecutionInspection {
  turnActive: boolean;
  hasActiveItems: boolean;
  isOfflineRemote: boolean;
  hadSideEffectingToolsAfter: boolean;
  hasFileDiff: boolean;
}

export interface AppointedAgentManagerDeps {
  db: DatabaseSync;
  hub: Hub;
  requestWait: RequestWaitStore;
  dispatches: DispatchStore;
  configAppointments: () => readonly AppointmentConfig[];
  maxDelegationDepth?: () => number;
  agentOfSession: (sessionKey: string) => string | undefined;
  isObservedSession: (sessionKey: string) => boolean;
  isSharedSession: (sessionKey: string) => boolean;
  isIsolatedSession: (sessionKey: string) => boolean;
  submitReviewInput: (
    delegateSessionKey: string,
    args: { inputId: string; text: string; delegationChain: string[] },
  ) => Promise<{ ok: true; inputId: string } | { ok: false; reason: string; message?: string }>;
  withdrawQueuedInput: (delegateSessionKey: string, inputId: string) => Promise<void>;
  addOwnerNotice: (
    eventId: string,
    body: { code: string; text: string; target?: string; requestKind?: RequestKind },
    sessionKey?: string,
  ) => void;
  appendNotice: (sessionKey: string, code: 'request_overturned' | 'request_appointed_escalated', message: string, turnId?: string) => void;
  inspectExecutionState: (sessionKey: string, turnId: string | undefined, decidedAt: number) => ExecutionInspection;
  interruptSession: (sessionKey: string, origin: Origin) => Promise<boolean>;
  injectOwnerInput: (
    sessionKey: string,
    text: string,
    origin: Origin,
  ) => Promise<{ ok: true; inputId: string } | { ok: false; code: string; message: string }>;
  log: LogFn;
  now?: () => number;
}

interface StoredAppointmentRow {
  id: string;
  source: 'runtime' | 'config';
  appointed_by: string;
  delegate_session_key: string;
  scope_json: string;
  timeout_ms: number;
  created_at: number;
  expires_at: number | null;
  revoked_at: number | null;
  revoked_by: string | null;
}

interface StoredDecisionRow {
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

interface ActiveReview {
  args: AgentReviewArgs;
  tokenHash: string;
  reviewInputId: string;
  dispatchId: string;
  settled: boolean;
  finish: (outcome: AgentReviewOutcome, dispatchState: 'completed' | 'timeout' | 'cancelled' | 'failed', dispatchError?: string) => void;
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

function sanitizeNote(raw: string | undefined, maxChars = MAX_NOTE_CHARS): string | undefined {
  if (raw === undefined) return undefined;
  const cleaned = redactLine(raw).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxChars ? `${cleaned.slice(0, Math.max(1, maxChars - 1))}…` : cleaned;
}

function parseTurnId(turnKey: string): string | undefined {
  return turnKey.startsWith('idle:') ? undefined : turnKey;
}

function parseScope(raw: string): AppointmentScope | undefined {
  try {
    const v = JSON.parse(raw) as Partial<AppointmentScope>;
    if (!v || !Array.isArray(v.kinds) || v.kinds.length === 0) return undefined;
    if (v.maxRisk !== 'low' && v.maxRisk !== 'medium') return undefined;
    return {
      ...(Array.isArray(v.sessions) && v.sessions.length > 0 ? { sessions: v.sessions } : {}),
      ...(Array.isArray(v.agents) && v.agents.length > 0 ? { agents: v.agents } : {}),
      kinds: v.kinds as AppointmentRequestKind[],
      maxRisk: v.maxRisk,
    };
  } catch {
    return undefined;
  }
}

function rowToAppointment(r: StoredAppointmentRow): Appointment | undefined {
  const scope = parseScope(r.scope_json);
  if (!scope) return undefined;
  return {
    id: r.id,
    source: r.source,
    appointedBy: r.appointed_by,
    delegate: { sessionKey: r.delegate_session_key },
    scope,
    timeoutMs: r.timeout_ms,
    enabled: r.revoked_at === null,
    createdAt: r.created_at,
    ...(r.expires_at !== null ? { expiresAt: r.expires_at } : {}),
    ...(r.revoked_at !== null ? { revokedAt: r.revoked_at } : {}),
    ...(r.revoked_by !== null ? { revokedBy: r.revoked_by } : {}),
  };
}

function rowToDecision(r: StoredDecisionRow): AppointedDecision {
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

function isDecisionAllowed(b: BodyOf<'request.opened'>, d: Decision): boolean {
  if (d.kind === 'allow_session' && !b.allowAlways) return false;
  return b.allowedDecisions.length === 0 || b.allowedDecisions.includes(d.kind);
}

/**
 * Normalize shorthand delegate CLI answers (`'*'` for `--text`, `'*choose'` for `--choose`) against
 * `req.questions` so session-token callers can answer single-question requests without querying `requests.list`.
 */
function normalizeDelegateAnswer(
  req: BodyOf<'request.opened'>,
  decision: Extract<Decision, { kind: 'answer' }>,
): { ok: true; decision: Extract<Decision, { kind: 'answer' }> } | { ok: false; message: string } {
  const keys = Object.keys(decision.answers);
  const qs = req.questions ?? [];
  if (keys.length === 1 && keys[0] === '*choose') {
    if (qs.length !== 1) {
      return { ok: false, message: '--choose requires a single-question request with options' };
    }
    const q = qs[0]!;
    const opts = q.options ?? [];
    if (opts.length === 0) {
      return { ok: false, message: `question ${q.id} has no options; use --text` };
    }
    const raw = decision.answers['*choose'];
    const parts = (Array.isArray(raw) ? raw : String(raw).split(',')).map((s) => s.trim()).filter(Boolean);
    if (parts.length === 0) return { ok: false, message: '--choose needs one or more 1-based option numbers' };
    if (!q.multiSelect && parts.length > 1) {
      return { ok: false, message: `question ${q.id} allows only one choice` };
    }
    const labels: string[] = [];
    for (const p of parts) {
      const n = Number(p);
      if (!Number.isInteger(n) || n < 1 || n > opts.length) {
        return { ok: false, message: `choice ${JSON.stringify(p)} out of range 1..${opts.length}` };
      }
      labels.push(opts[n - 1]!.label);
    }
    return {
      ok: true,
      decision: { kind: 'answer', answers: { [q.id]: q.multiSelect ? labels : labels[0]! } },
    };
  }
  if (keys.length === 1 && keys[0] === '*') {
    const val = decision.answers['*']!;
    if (qs.length === 0) {
      return { ok: true, decision: { kind: 'answer', answers: { '0': val } } };
    }
    if (qs.length === 1) {
      const q = qs[0]!;
      return {
        ok: true,
        decision: {
          kind: 'answer',
          answers: { [q.id]: q.multiSelect && !Array.isArray(val) ? [val] : val },
        },
      };
    }
    return { ok: false, message: 'request has multiple questions; specify answers keyed by question id' };
  }
  return { ok: true, decision };
}

function formatDecisionSummary(decision: Decision): string {
  switch (decision.kind) {
    case 'allow_once':
      return 'Allowed once';
    case 'allow_session':
      return 'Allowed for session';
    case 'deny': {
      const msg = decision.message ? sanitizeNote(decision.message, 160) : undefined;
      return msg ? `Denied (${msg})` : 'Denied';
    }
    case 'answer': {
      const vals = Object.values(decision.answers)
        .map((v) => (Array.isArray(v) ? v.join(', ') : v))
        .filter((s) => s.length > 0)
        .join('; ');
      const safe = sanitizeNote(vals, 200);
      return safe ? `Answered: ${safe}` : 'Answered';
    }
    case 'native':
      return 'Resolved (native)';
  }
}

/** Specificity score for matching an appointment scope against `(sessionKey, agentName)`. `0` = no match. */
function scopeMatchScore(scope: AppointmentScope, sessionKey: string, agentName: string | undefined): number {
  let best = 0;
  if (scope.sessions) {
    for (const pat of scope.sessions) {
      if (pat.endsWith('*')) {
        const prefix = pat.slice(0, -1);
        if (sessionKey.startsWith(prefix)) {
          // Prefix match: rank 2_000 + prefix length so longer prefixes win.
          best = Math.max(best, 2_000 + prefix.length);
        }
      } else if (pat === sessionKey) {
        // Exact session match always wins over prefix/agent matches.
        return 10_000;
      }
    }
  }
  if (best === 0 && agentName !== undefined && scope.agents?.includes(agentName)) {
    best = 1_000;
  }
  return best;
}

export class AppointedAgentManager {
  private readonly now: () => number;
  private readonly activeByTokenHash = new Map<string, ActiveReview>();
  /** Per-delegate FIFO serialization chain so at most one review token is active on a delegate at a time. */
  private readonly delegateQueue = new Map<string, Promise<void>>();
  /** Transient map of `(sessionKey\0turnKey\0requestId) -> note` from `handleReply` to `recordDecision`. */
  private readonly replyNotes = new Map<string, string>();
  private stopped = false;

  private readonly q: Record<
    | 'listAppointments'
    | 'getAppointment'
    | 'upsertAppointment'
    | 'revokeAppointment'
    | 'insertDecision'
    | 'getDecisionExact'
    | 'getDecisionLatest'
    | 'updateOverturn',
    StatementSync
  >;

  constructor(private readonly d: AppointedAgentManagerDeps) {
    this.now = d.now ?? Date.now;
    d.db.exec(`
      CREATE TABLE IF NOT EXISTS request_appointments (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL DEFAULT 'runtime',
        appointed_by TEXT NOT NULL,
        delegate_session_key TEXT NOT NULL,
        scope_json TEXT NOT NULL,
        timeout_ms INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        revoked_at INTEGER,
        revoked_by TEXT
      );
      CREATE INDEX IF NOT EXISTS request_appointments_delegate
        ON request_appointments (delegate_session_key, revoked_at);
      CREATE TABLE IF NOT EXISTS appointed_decisions (
        id TEXT PRIMARY KEY,
        session_key TEXT NOT NULL,
        turn_key TEXT NOT NULL,
        request_id TEXT NOT NULL,
        request_kind TEXT NOT NULL,
        request_title TEXT NOT NULL,
        risk_level TEXT NOT NULL,
        appointment_id TEXT NOT NULL,
        appointed_by TEXT NOT NULL,
        delegate_session_key TEXT NOT NULL,
        delegate_agent TEXT,
        decision_json TEXT NOT NULL,
        note TEXT,
        decided_at INTEGER NOT NULL,
        overturn_status TEXT,
        overturned_at INTEGER,
        overturned_by TEXT,
        overturn_note TEXT,
        overturn_input_id TEXT
      );
      CREATE INDEX IF NOT EXISTS appointed_decisions_session
        ON appointed_decisions (session_key, decided_at DESC);
      CREATE INDEX IF NOT EXISTS appointed_decisions_req
        ON appointed_decisions (session_key, request_id, decided_at DESC);
    `);

    this.q = {
      listAppointments: d.db.prepare('SELECT * FROM request_appointments ORDER BY created_at DESC, id ASC'),
      getAppointment: d.db.prepare('SELECT * FROM request_appointments WHERE id = ?'),
      upsertAppointment: d.db.prepare(`
        INSERT INTO request_appointments (
          id, source, appointed_by, delegate_session_key, scope_json, timeout_ms, created_at, expires_at, revoked_at, revoked_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          source = excluded.source,
          appointed_by = excluded.appointed_by,
          delegate_session_key = excluded.delegate_session_key,
          scope_json = excluded.scope_json,
          timeout_ms = excluded.timeout_ms,
          created_at = excluded.created_at,
          expires_at = excluded.expires_at,
          revoked_at = excluded.revoked_at,
          revoked_by = excluded.revoked_by
      `),
      revokeAppointment: d.db.prepare(`
        UPDATE request_appointments
        SET revoked_at = ?, revoked_by = ?
        WHERE id = ? AND revoked_at IS NULL
      `),
      insertDecision: d.db.prepare(`
        INSERT OR IGNORE INTO appointed_decisions (
          id, session_key, turn_key, request_id, request_kind, request_title, risk_level,
          appointment_id, appointed_by, delegate_session_key, delegate_agent, decision_json, note, decided_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      getDecisionExact: d.db.prepare(`
        SELECT * FROM appointed_decisions
        WHERE session_key = ? AND turn_key = ? AND request_id = ?
        LIMIT 1
      `),
      getDecisionLatest: d.db.prepare(`
        SELECT * FROM appointed_decisions
        WHERE session_key = ? AND request_id = ?
        ORDER BY decided_at DESC, id DESC
        LIMIT 1
      `),
      updateOverturn: d.db.prepare(`
        UPDATE appointed_decisions
        SET overturn_status = ?, overturned_at = ?, overturned_by = ?, overturn_note = ?, overturn_input_id = ?
        WHERE id = ?
      `),
    };
  }

  private maxDepth(): number {
    const raw = this.d.maxDelegationDepth?.();
    return raw !== undefined && Number.isInteger(raw) && raw >= 1 && raw <= 6 ? raw : DEFAULT_MAX_DELEGATION_DEPTH;
  }

  /** Validate whether a delegate session key is permitted to act as an appointed reviewer. */
  validateDelegateSession(sessionKey: string): string | undefined {
    const key = sessionKey.trim();
    if (!key) return 'delegate.sessionKey must be non-empty';
    if (key.startsWith('run:')) return 'task run sessions ("run:*") cannot be appointed as delegates';
    if (this.d.isObservedSession(key)) return `observed terminal session ${key} cannot be appointed as a delegate`;
    if (this.d.isSharedSession(key)) return `shared or group conversation ${key} cannot be appointed as a delegate`;
    if (this.d.isIsolatedSession(key)) return `isolated module session ${key} cannot be appointed as a delegate`;
    return undefined;
  }

  /** List runtime and static config appointments (runtime first). */
  list(opts?: { includeAll?: boolean }): Appointment[] {
    const now = this.now();
    const includeAll = opts?.includeAll === true;
    const rows = this.q.listAppointments.all() as unknown as StoredAppointmentRow[];
    const configRevocations = new Map<string, StoredAppointmentRow>();
    const runtime: Appointment[] = [];

    for (const r of rows) {
      if (r.source === 'config') {
        configRevocations.set(r.id, r);
        continue;
      }
      const apt = rowToAppointment(r);
      if (!apt) continue;
      if (!includeAll && !this.isAppointmentActive(apt, now)) continue;
      runtime.push(apt);
    }

    const staticList: Appointment[] = [];
    for (const cfg of this.d.configAppointments()) {
      const override = configRevocations.get(cfg.id);
      const apt: Appointment = {
        id: cfg.id,
        source: 'config',
        appointedBy: cfg.appointedBy,
        delegate: { sessionKey: cfg.delegate.sessionKey },
        scope: {
          ...(cfg.scope.sessions ? { sessions: [...cfg.scope.sessions] } : {}),
          ...(cfg.scope.agents ? { agents: [...cfg.scope.agents] } : {}),
          kinds: [...cfg.scope.kinds],
          maxRisk: cfg.scope.maxRisk,
        },
        timeoutMs: cfg.timeoutMs,
        enabled: cfg.enabled && override?.revoked_at == null,
        createdAt: 0,
        ...(override?.revoked_at != null ? { revokedAt: override.revoked_at } : {}),
        ...(override?.revoked_by != null ? { revokedBy: override.revoked_by } : {}),
      };
      if (!includeAll && !this.isAppointmentActive(apt, now)) continue;
      staticList.push(apt);
    }

    return [...runtime, ...staticList];
  }

  private isAppointmentActive(apt: Appointment, now = this.now()): boolean {
    if (!apt.enabled) return false;
    if (apt.revokedAt !== undefined) return false;
    if (apt.expiresAt !== undefined && apt.expiresAt <= now) return false;
    return true;
  }

  /** Find an active appointment by id. */
  findActiveById(id: string): Appointment | undefined {
    return this.list({ includeAll: false }).find((a) => a.id === id);
  }

  /** Create a runtime appointment (strictly owner/host only; caller enforces standing). */
  add(draft: AppointmentDraft, appointedBy: string): Outcome {
    const now = this.now();
    const id = draft.id?.trim() || `apt_${randomBytes(6).toString('hex')}`;
    if (!APPOINTMENT_ID_RE.test(id)) {
      return { ok: false, code: 'bad_request', message: `invalid appointment id ${JSON.stringify(id)} (must match ${APPOINTMENT_ID_PATTERN})` };
    }
    // Reject conflict with an existing static config appointment or active runtime appointment.
    if (this.d.configAppointments().some((c) => c.id === id)) {
      return { ok: false, code: 'conflict', message: `appointment id ${JSON.stringify(id)} is already declared in config` };
    }
    const existingRow = this.q.getAppointment.get(id) as StoredAppointmentRow | undefined;
    if (existingRow && existingRow.revoked_at === null && (existingRow.expires_at === null || existingRow.expires_at > now)) {
      return { ok: false, code: 'conflict', message: `appointment id ${JSON.stringify(id)} already exists` };
    }

    const delegateKey = draft.delegate?.sessionKey?.trim() ?? '';
    const delegateErr = this.validateDelegateSession(delegateKey);
    if (delegateErr) {
      return { ok: false, code: 'bad_request', message: delegateErr };
    }

    const sessions = draft.scope?.sessions?.map((s) => s.trim()).filter(Boolean);
    const agents = draft.scope?.agents?.map((a) => a.trim()).filter(Boolean);
    if ((!sessions || sessions.length === 0) && (!agents || agents.length === 0)) {
      return { ok: false, code: 'bad_request', message: 'scope must specify at least one session or agent' };
    }
    if (!Array.isArray(draft.scope?.kinds) || draft.scope.kinds.length === 0) {
      return { ok: false, code: 'bad_request', message: 'scope.kinds must be a non-empty array' };
    }
    const kinds: AppointmentRequestKind[] = [];
    for (const k of draft.scope.kinds) {
      if (!ALLOWED_APPOINTMENT_KINDS.has(k)) {
        return { ok: false, code: 'bad_request', message: `request kind ${JSON.stringify(k)} is forbidden in appointments` };
      }
      if (!kinds.includes(k)) kinds.push(k);
    }
    const maxRisk: AppointmentMaxRisk = draft.scope.maxRisk ?? 'low';
    if (maxRisk !== 'low' && maxRisk !== 'medium') {
      return { ok: false, code: 'bad_request', message: 'scope.maxRisk must be "low" or "medium"' };
    }
    const timeoutMs = draft.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
      return { ok: false, code: 'bad_request', message: `timeoutMs must be an integer in [${MIN_TIMEOUT_MS}, ${MAX_TIMEOUT_MS}]` };
    }

    let expiresAt: number | undefined;
    if (draft.expiresAt !== undefined && draft.ttlMs !== undefined) {
      return { ok: false, code: 'bad_request', message: 'specify either expiresAt or ttlMs, not both' };
    }
    if (draft.ttlMs !== undefined) {
      if (!Number.isInteger(draft.ttlMs) || draft.ttlMs < 1_000) {
        return { ok: false, code: 'bad_request', message: 'ttlMs must be an integer >= 1000' };
      }
      expiresAt = now + draft.ttlMs;
    } else if (draft.expiresAt !== undefined) {
      if (!Number.isFinite(draft.expiresAt) || draft.expiresAt <= now) {
        return { ok: false, code: 'bad_request', message: 'expiresAt must be in the future' };
      }
      expiresAt = Math.trunc(draft.expiresAt);
    }

    const scope: AppointmentScope = {
      ...(sessions && sessions.length > 0 ? { sessions } : {}),
      ...(agents && agents.length > 0 ? { agents } : {}),
      kinds,
      maxRisk,
    };
    const revokedAt = draft.enabled === false ? now : null;
    const revokedBy = draft.enabled === false ? appointedBy : null;
    this.q.upsertAppointment.run(
      id,
      'runtime',
      appointedBy,
      delegateKey,
      JSON.stringify(scope),
      timeoutMs,
      now,
      expiresAt ?? null,
      revokedAt,
      revokedBy,
    );
    const apt: Appointment = {
      id,
      source: 'runtime',
      appointedBy,
      delegate: { sessionKey: delegateKey },
      scope,
      timeoutMs,
      enabled: revokedAt === null,
      createdAt: now,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(revokedAt !== null ? { revokedAt } : {}),
      ...(revokedBy !== null ? { revokedBy } : {}),
    };
    return { ok: true, value: apt };
  }

  /** Revoke a runtime appointment or record a revocation override for a static config appointment. */
  remove(appointmentId: string, revokedBy: string): { removed: boolean; appointment?: Appointment } {
    const now = this.now();
    const row = this.q.getAppointment.get(appointmentId) as StoredAppointmentRow | undefined;
    if (row && row.source === 'runtime') {
      if (row.revoked_at !== null) {
        const existing = rowToAppointment(row);
        return { removed: false, ...(existing ? { appointment: existing } : {}) };
      }
      this.q.revokeAppointment.run(now, revokedBy, appointmentId);
      const updated = this.q.getAppointment.get(appointmentId) as StoredAppointmentRow | undefined;
      const apt = updated ? rowToAppointment(updated) : undefined;
      return { removed: true, ...(apt ? { appointment: apt } : {}) };
    }
    const cfg = this.d.configAppointments().find((c) => c.id === appointmentId);
    if (cfg) {
      if (row && row.source === 'config' && row.revoked_at !== null) {
        return {
          removed: false,
          appointment: {
            id: cfg.id,
            source: 'config',
            appointedBy: cfg.appointedBy,
            delegate: { sessionKey: cfg.delegate.sessionKey },
            scope: cfg.scope,
            timeoutMs: cfg.timeoutMs,
            enabled: false,
            createdAt: 0,
            revokedAt: row.revoked_at,
            ...(row.revoked_by !== null ? { revokedBy: row.revoked_by } : {}),
          },
        };
      }
      this.q.upsertAppointment.run(
        cfg.id,
        'config',
        cfg.appointedBy,
        cfg.delegate.sessionKey,
        JSON.stringify(cfg.scope),
        cfg.timeoutMs,
        0,
        null,
        now,
        revokedBy,
      );
      return {
        removed: true,
        appointment: {
          id: cfg.id,
          source: 'config',
          appointedBy: cfg.appointedBy,
          delegate: { sessionKey: cfg.delegate.sessionKey },
          scope: cfg.scope,
          timeoutMs: cfg.timeoutMs,
          enabled: false,
          createdAt: 0,
          revokedAt: now,
          revokedBy,
        },
      };
    }
    return { removed: false };
  }

  /**
   * Match an active appointment for `(req, ctx)`.
   * Runtime appointments take precedence over static config appointments; within each tier,
   * exact session match > longer prefix match > agent match > declaration order.
   */
  matchAppointment(
    req: BodyOf<'request.opened'>,
    ctx: TurnContext,
    fallbackHuman?: HumanResolver,
  ): AgentResolver | undefined {
    if (this.stopped) return undefined;
    if (this.d.isObservedSession(ctx.sessionKey)) return undefined;
    if (req.kind === 'permissions') return undefined;
    if (req.questions?.some((q) => q.secret === true)) return undefined;
    const risk = classifyRequestRisk(req);
    if (risk === 'high') return undefined;

    const effectiveChain = [...(ctx.delegationChain ?? []), ctx.sessionKey];
    const maxDepth = this.maxDepth();
    const depthExceeded = effectiveChain.length >= maxDepth;

    const agentName = this.d.agentOfSession(ctx.sessionKey);
    const active = this.list({ includeAll: false });
    if (active.length === 0) return undefined;

    let best: Appointment | undefined;
    let bestTier = -1;
    let bestScore = -1;
    let refusedReason: { code: 'delegation_cycle' | 'delegation_depth_exceeded'; detail: string } | undefined;

    for (const apt of active) {
      if (!apt.scope.kinds.includes(req.kind)) continue;
      if (riskRank(risk) > riskRank(apt.scope.maxRisk)) continue;
      const score = scopeMatchScore(apt.scope, ctx.sessionKey, agentName);
      if (score === 0) continue;

      const delegateKey = apt.delegate.sessionKey;
      if (delegateKey === ctx.sessionKey) continue;
      if (this.validateDelegateSession(delegateKey) !== undefined) continue;
      if (effectiveChain.includes(delegateKey)) {
        refusedReason ??= {
          code: 'delegation_cycle',
          detail: `delegation cycle detected (${[...effectiveChain, delegateKey].join(' -> ')})`,
        };
        continue;
      }
      if (this.d.requestWait.hasPendingAgentPath(delegateKey, ctx.sessionKey)) {
        refusedReason ??= {
          code: 'delegation_cycle',
          detail: `mutual delegation cycle detected between ${ctx.sessionKey} and ${delegateKey}`,
        };
        continue;
      }
      if (depthExceeded) {
        refusedReason ??= {
          code: 'delegation_depth_exceeded',
          detail: `delegation chain depth ${effectiveChain.length} reached limit ${maxDepth}`,
        };
        continue;
      }

      const tier = apt.source === 'runtime' ? 1 : 0;
      if (tier > bestTier || (tier === bestTier && score > bestScore)) {
        best = apt;
        bestTier = tier;
        bestScore = score;
      }
    }

    if (!best) {
      if (refusedReason) {
        this.d.appendNotice(
          ctx.sessionKey,
          'request_appointed_escalated',
          `${refusedReason.code}: ${refusedReason.detail}`,
          ctx.turnId || undefined,
        );
      }
      return undefined;
    }
    return {
      kind: 'agent',
      sessionKey: best.delegate.sessionKey,
      appointedBy: best.appointedBy,
      appointmentId: best.id,
      timeoutMs: best.timeoutMs,
      kinds: [...best.scope.kinds],
      maxRisk: best.scope.maxRisk,
      chain: effectiveChain,
      ...(fallbackHuman ? { escalate: fallbackHuman } : {}),
    };
  }

  /**
   * Validate a host `resolve` callout returning `resolver.kind === 'agent'` against active
   * appointments and all mandatory refusal guards (`RQ-6`, `RQ-8`).
   */
  validateHostAgentResolver(
    resolver: AgentResolver,
    req: BodyOf<'request.opened'>,
    ctx: TurnContext,
  ): { ok: true; resolver: AgentResolver } | { ok: false; reason: string } {
    if (this.d.isObservedSession(ctx.sessionKey)) return { ok: false, reason: 'observed_session_human_only' };
    if (req.kind === 'permissions' || req.questions?.some((q) => q.secret === true) || classifyRequestRisk(req) === 'high') {
      return { ok: false, reason: 'high_risk_human_only' };
    }
    const apt = this.findActiveById(resolver.appointmentId);
    if (!apt) return { ok: false, reason: 'out_of_appointment_scope' };
    if (apt.delegate.sessionKey !== resolver.sessionKey) return { ok: false, reason: 'out_of_appointment_scope' };
    if (resolver.sessionKey === ctx.sessionKey) return { ok: false, reason: 'self_resolution_forbidden' };
    if (this.validateDelegateSession(resolver.sessionKey) !== undefined) return { ok: false, reason: 'out_of_appointment_scope' };

    const risk = classifyRequestRisk(req);
    const agentName = this.d.agentOfSession(ctx.sessionKey);
    if (
      !apt.scope.kinds.includes(req.kind) ||
      riskRank(risk) > riskRank(apt.scope.maxRisk) ||
      scopeMatchScore(apt.scope, ctx.sessionKey, agentName) === 0
    ) {
      return { ok: false, reason: 'out_of_appointment_scope' };
    }

    const effectiveChain = [...(ctx.delegationChain ?? []), ctx.sessionKey];
    if (effectiveChain.includes(resolver.sessionKey)) return { ok: false, reason: 'delegation_cycle' };
    if (effectiveChain.length >= this.maxDepth()) return { ok: false, reason: 'delegation_depth_exceeded' };
    if (this.d.requestWait.hasPendingAgentPath(resolver.sessionKey, ctx.sessionKey)) {
      return { ok: false, reason: 'delegation_cycle' };
    }

    const clampedTimeout = Math.max(MIN_TIMEOUT_MS, Math.min(apt.timeoutMs, resolver.timeoutMs));
    return {
      ok: true,
      resolver: {
        ...resolver,
        appointedBy: apt.appointedBy,
        appointmentId: apt.id,
        timeoutMs: clampedTimeout,
        kinds: [...apt.scope.kinds],
        maxRisk: apt.scope.maxRisk,
        chain: effectiveChain,
      },
    };
  }

  /**
   * Execute an appointed-agent review (`LaneOptions.agentReviewer`).
   * Serializes active reviews per `delegateSessionKey`, stores ONLY `sha256(reviewToken)` in
   * `request_wait_state`, tracks the review turn via an internal `Hub.onEvent` watcher + `DispatchStore`,
   * and guarantees deterministic cleanup on reply, pass-up, turn completion, failure, timeout, or abort.
   */
  async review(args: AgentReviewArgs): Promise<AgentReviewOutcome> {
    const delegateKey = args.resolver.sessionKey;
    const askingKey = args.sessionKey;

    if (this.stopped || args.signal.aborted) {
      return { action: 'pass_up', reason: 'agent_aborted', by: delegateKey };
    }
    if (delegateKey === askingKey) {
      return { action: 'pass_up', reason: 'self_resolution_forbidden', by: delegateKey };
    }
    const delegateErr = this.validateDelegateSession(delegateKey);
    if (delegateErr) {
      return { action: 'pass_up', reason: 'out_of_appointment_scope', note: delegateErr, by: delegateKey };
    }
    if (args.riskLevel === 'high' || args.request.kind === 'permissions') {
      return { action: 'pass_up', reason: 'high_risk_human_only', by: delegateKey };
    }
    if (this.d.requestWait.hasPendingAgentPath(delegateKey, askingKey)) {
      return {
        action: 'pass_up',
        reason: 'delegation_cycle',
        note: `Mutual delegation cycle detected between ${askingKey} and ${delegateKey}.`,
        by: delegateKey,
      };
    }

    // Serialize active reviews per delegateSessionKey (FIFO) so at most one review token is active
    // on a delegate at a time, while still honouring deadline/abort while waiting in queue.
    const prev = this.delegateQueue.get(delegateKey) ?? Promise.resolve();
    let releaseQueue!: () => void;
    const slotDone = new Promise<void>((r) => {
      releaseQueue = r;
    });
    const tail = prev.then(() => slotDone);
    this.delegateQueue.set(delegateKey, tail);
    void tail.finally(() => {
      if (this.delegateQueue.get(delegateKey) === tail) this.delegateQueue.delete(delegateKey);
    });

    try {
      const waitResult = await waitForQueueSlot(prev, args.deadlineAt, args.signal, this.now);
      if (waitResult === 'aborted' || this.stopped) {
        return { action: 'pass_up', reason: 'agent_aborted', by: delegateKey };
      }
      if (waitResult === 'timeout') {
        return {
          action: 'pass_up',
          reason: 'agent_timeout',
          note: 'Appointed agent review timed out while waiting for an earlier review to finish.',
          by: delegateKey,
        };
      }
      return await this.runSerializedReview(args);
    } finally {
      releaseQueue();
    }
  }

  private async runSerializedReview(args: AgentReviewArgs): Promise<AgentReviewOutcome> {
    const delegateKey = args.resolver.sessionKey;
    const askingKey = args.sessionKey;
    const req = args.request;

    if (this.stopped || args.signal.aborted) {
      return { action: 'pass_up', reason: 'agent_aborted', by: delegateKey };
    }
    // Re-check live wait-graph and delegate eligibility now that we hold the delegate slot.
    const delegateErr = this.validateDelegateSession(delegateKey);
    if (delegateErr) {
      return { action: 'pass_up', reason: 'out_of_appointment_scope', note: delegateErr, by: delegateKey };
    }
    if (this.d.requestWait.hasPendingAgentPath(delegateKey, askingKey)) {
      return {
        action: 'pass_up',
        reason: 'delegation_cycle',
        note: `Mutual delegation cycle detected between ${askingKey} and ${delegateKey}.`,
        by: delegateKey,
      };
    }

    const reviewToken = `rv_${randomBytes(24).toString('hex')}`;
    const tokenHash = sha256Hex(reviewToken);
    const reviewInputId = `appoint:${sha256Hex(`${askingKey}:${args.turnKey}:${req.requestId}:${args.resolver.appointmentId}`).slice(0, 24)}`;

    const dispatch = this.d.dispatches.record({
      kind: 'request',
      by: { sessionKey: askingKey, principal: args.resolver.appointedBy },
      target: { sessionKey: delegateKey, label: `review:${req.title}` },
      waiter: { session: askingKey },
    });

    this.d.requestWait.setAgentPending({
      sessionKey: askingKey,
      turnKey: args.turnKey,
      requestId: req.requestId,
      openedAt: args.openedAt,
      riskLevel: args.riskLevel,
      agentSessionKey: delegateKey,
      appointmentId: args.resolver.appointmentId,
      appointedBy: args.resolver.appointedBy,
      agentDeadlineAt: args.deadlineAt,
      reviewTokenHash: tokenHash,
      reviewInputId,
      dispatchId: dispatch.id,
      kind: req.kind,
      title: req.title,
    });

    const nextChain = args.chain.includes(askingKey) ? [...args.chain] : [...args.chain, askingKey];
    const promptText = this.buildReviewPrompt(args, reviewToken);

    return new Promise<AgentReviewOutcome>((resolve) => {
      let reviewTurnId: string | undefined;
      let capturedText = '';
      let timer: ReturnType<typeof setTimeout> | undefined;
      let unsubHub: (() => void) | undefined;
      let onAbort: (() => void) | undefined;

      const entry: ActiveReview = {
        args,
        tokenHash,
        reviewInputId,
        dispatchId: dispatch.id,
        settled: false,
        finish: (outcome, dispatchState, dispatchError) => {
          if (entry.settled) return;
          entry.settled = true;
          this.activeByTokenHash.delete(tokenHash);
          if (timer) {
            clearTimeout(timer);
            timer = undefined;
          }
          if (onAbort) {
            args.signal.removeEventListener('abort', onAbort);
            onAbort = undefined;
          }
          if (unsubHub) {
            unsubHub();
            unsubHub = undefined;
          }
          this.d.requestWait.clearAgentReview(
            askingKey,
            args.turnKey,
            req.requestId,
            outcome.action === 'pass_up'
              ? { reason: outcome.reason, ...(outcome.note !== undefined ? { note: outcome.note } : {}) }
              : undefined,
          );
          const status =
            dispatchState === 'completed'
              ? 'completed'
              : dispatchState === 'timeout'
                ? 'timeout'
                : dispatchState === 'cancelled'
                  ? 'interrupted'
                  : 'failed';
          this.d.dispatches.settleById(dispatch.id, dispatchState, {
            status,
            ...(dispatchError !== undefined ? { error: dispatchError } : {}),
          });
          if (reviewTurnId === undefined && (dispatchState === 'timeout' || dispatchState === 'cancelled')) {
            void this.d.withdrawQueuedInput(delegateKey, reviewInputId).catch(() => undefined);
          }
          resolve(outcome);
        },
      };

      this.activeByTokenHash.set(tokenHash, entry);

      // Attach internal Hub watcher BEFORE submitting the input so no fast event is missed.
      unsubHub = this.d.hub.onEvent((e: SessionEvent) => {
        if (entry.settled || e.sessionKey !== delegateKey) return;
        const b = e.body;
        if (b.t === 'input.rejected' && b.inputIds.includes(reviewInputId)) {
          entry.finish(
            {
              action: 'pass_up',
              reason: 'agent_turn_failed',
              note: `Delegate session rejected review input (${b.reason}).`,
              by: delegateKey,
            },
            'failed',
            b.reason,
          );
          return;
        }
        if (b.t === 'input.cancelled' && b.inputIds.includes(reviewInputId)) {
          entry.finish(
            {
              action: 'pass_up',
              reason: 'agent_turn_failed',
              note: 'Delegate review input was cancelled before running.',
              by: delegateKey,
            },
            'cancelled',
            'input_cancelled',
          );
          return;
        }
        if (b.t === 'turn.started' && b.inputIds.includes(reviewInputId)) {
          reviewTurnId = b.turnId;
          capturedText = '';
          return;
        }
        if (b.t === 'input.consumed' && b.inputIds.includes(reviewInputId)) {
          reviewTurnId = b.turnId;
          return;
        }
        if (reviewTurnId !== undefined && e.turnId === reviewTurnId) {
          if (b.t === 'text.snapshot') {
            capturedText = b.text;
          } else if (b.t === 'text.delta') {
            if (capturedText.length < MAX_NOTE_CHARS * 2) capturedText += b.delta;
          } else if (b.t === 'turn.completed') {
            if (b.status !== 'completed') {
              const errText = b.error?.message ? sanitizeNote(b.error.message) : undefined;
              entry.finish(
                {
                  action: 'pass_up',
                  reason: 'agent_turn_failed',
                  note: errText ?? `Delegate review turn ended with status ${b.status}.`,
                  by: delegateKey,
                },
                'failed',
                b.error?.code ?? b.status,
              );
              return;
            }
            const clipped = sanitizeNote(capturedText);
            entry.finish(
              {
                action: 'pass_up',
                reason: 'agent_no_reply',
                note: clipped ?? 'Appointed agent completed review turn without calling request reply.',
                by: delegateKey,
              },
              'completed',
            );
          }
        }
      });

      onAbort = () => {
        entry.finish({ action: 'pass_up', reason: 'agent_aborted', by: delegateKey }, 'cancelled', 'agent_aborted');
      };
      args.signal.addEventListener('abort', onAbort, { once: true });
      if (args.signal.aborted) {
        onAbort();
        return;
      }

      const remainingMs = Math.max(0, args.deadlineAt - this.now());
      timer = setTimeout(() => {
        entry.finish(
          {
            action: 'pass_up',
            reason: 'agent_timeout',
            note: 'Appointed agent review timed out.',
            by: delegateKey,
          },
          'timeout',
          'agent_timeout',
        );
      }, remainingMs);
      timer.unref?.();

      void this.d
        .submitReviewInput(delegateKey, {
          inputId: reviewInputId,
          text: promptText,
          delegationChain: nextChain,
        })
        .then((res) => {
          if (entry.settled) return;
          if (!res.ok) {
            entry.finish(
              {
                action: 'pass_up',
                reason: 'agent_turn_failed',
                note: res.message ?? `Failed to submit review input to ${delegateKey}: ${res.reason}`,
                by: delegateKey,
              },
              'failed',
              res.reason,
            );
          }
        })
        .catch((err: unknown) => {
          if (entry.settled) return;
          const msg = err instanceof Error ? err.message : String(err);
          entry.finish(
            {
              action: 'pass_up',
              reason: 'agent_turn_failed',
              note: `Failed to submit review input to ${delegateKey}: ${msg}`,
              by: delegateKey,
            },
            'failed',
            'submit_error',
          );
        });
    });
  }

  private buildReviewPrompt(args: AgentReviewArgs, reviewToken: string): string {
    const req = args.request;
    const askingAgent = this.d.agentOfSession(args.sessionKey);
    const allowedForAgent = req.allowedDecisions.filter(
      (d) => d === 'allow_once' || d === 'deny' || d === 'answer',
    );
    const lines: string[] = [
      `[Appointed Agent Review — appointment ${args.resolver.appointmentId}, appointed by ${args.resolver.appointedBy}]`,
      `You have been appointed to review a pending request from another session and either answer it within scope or pass it up to the owner with your findings.`,
      `Asking session: ${args.sessionKey}${askingAgent ? ` (agent: ${askingAgent})` : ''}`,
      ...(args.turnId !== undefined ? [`Turn: ${args.turnId}`] : []),
      `Request ID: ${req.requestId}`,
      `Kind: ${req.kind}`,
      `Title: ${req.title}`,
      `Risk level: ${args.riskLevel} (flags: writes=${Boolean(req.risk.writes)}, network=${Boolean(req.risk.network)}, elevated=${Boolean(req.risk.elevated)})`,
      `Allowed decisions for delegate: ${allowedForAgent.length > 0 ? allowedForAgent.join(', ') : '(pass-up only)'}`,
      `Appointment limits: kinds=[${args.resolver.kinds.join(', ')}], maxRisk=${args.resolver.maxRisk}, timeoutMs=${args.resolver.timeoutMs} (allow_session and native are forbidden; timeout always passes up)`,
    ];

    if (req.inputPreview && !req.questions?.some((q) => q.secret === true)) {
      const preview = sanitizeNote(req.inputPreview, MAX_PROMPT_PREVIEW_CHARS);
      if (preview) {
        lines.push(`Details:\n${preview}`);
      }
    }

    if (req.questions?.length) {
      lines.push('Questions:');
      for (const q of req.questions) {
        if (q.secret) continue;
        const opts = q.options?.length
          ? ` [options: ${q.options.map((o, idx) => `${idx + 1}. ${o.label}${o.description ? ` (${o.description})` : ''}`).join('; ')}]`
          : '';
        const def =
          q.defaultAnswer !== undefined
            ? ` (default: ${Array.isArray(q.defaultAnswer) ? q.defaultAnswer.join(', ') : q.defaultAnswer})`
            : '';
        lines.push(`- (${q.id}) ${q.text}${opts}${def}`);
      }
    }

    lines.push('');
    lines.push('Reply using your single-use review token (or the `reply_appointed_request` tool if configured):');
    if (allowedForAgent.includes('allow_once')) {
      lines.push(`  Approve once: aio request reply --token ${reviewToken} --allow --note "<brief rationale>"`);
    }
    if (allowedForAgent.includes('deny')) {
      lines.push(`  Deny:         aio request reply --token ${reviewToken} --deny "<reason>" --note "<brief rationale>"`);
    }
    if (allowedForAgent.includes('answer')) {
      lines.push(`  Answer:       aio request reply --token ${reviewToken} --text "<answer>" --note "<brief rationale>"`);
      lines.push(`                (or --choose <n> for numbered options)`);
    }
    lines.push(`  Pass up:      aio request reply --token ${reviewToken} --pass-up --note "<findings for the owner>"`);

    return lines.join('\n');
  }

  /**
   * Validate and consume a session-bound `request.appointed.reply` call (from `handleSessionRpc` or
   * the opt-in `reply_appointed_request` host-mcp tool).
   */
  handleReply(callingSessionKey: string, args: AppointedReplyArgs): Outcome {
    const token = args.reviewToken?.trim();
    if (!token) {
      return { ok: false, code: 'bad_request', message: 'reviewToken is required', retryable: false };
    }
    const tokenHash = sha256Hex(token);
    const entry = this.activeByTokenHash.get(tokenHash);
    const waitRow = this.d.requestWait.findActiveByReviewTokenHash(tokenHash);

    if (!entry || !waitRow || entry.settled) {
      return {
        ok: false,
        code: 'review_expired',
        message: 'review token is invalid, expired, or already used',
        retryable: false,
      };
    }

    if (callingSessionKey !== entry.args.resolver.sessionKey || callingSessionKey !== waitRow.agentSessionKey) {
      return {
        ok: false,
        code: 'forbidden',
        message: 'review token belongs to another delegate session',
        retryable: false,
      };
    }

    if (callingSessionKey === entry.args.sessionKey) {
      return {
        ok: false,
        code: 'self_resolution_forbidden',
        message: 'a session cannot answer its own request',
        retryable: false,
      };
    }

    const delegateErr = this.validateDelegateSession(callingSessionKey);
    if (delegateErr !== undefined) {
      return {
        ok: false,
        code: 'forbidden',
        message: delegateErr,
        retryable: false,
      };
    }

    const note = sanitizeNote(args.note);

    if (args.action === 'pass_up') {
      entry.finish(
        {
          action: 'pass_up',
          reason: 'agent_pass_up',
          ...(note !== undefined ? { note } : {}),
          by: callingSessionKey,
        },
        'completed',
      );
      const value: AppointedReplyResult = {
        ok: true,
        action: 'pass_up',
        sessionKey: entry.args.sessionKey,
        requestId: entry.args.request.requestId,
        escalated: true,
      };
      return { ok: true, value };
    }

    // action === 'answer'
    const decision = args.decision;
    if (!decision) {
      return { ok: false, code: 'bad_request', message: 'decision is required when action is "answer"', retryable: false };
    }
    if (decision.kind === 'allow_session' || decision.kind === 'native') {
      return {
        ok: false,
        code: 'decision_not_allowed',
        message: `appointed agents cannot issue ${decision.kind} decisions`,
        retryable: false,
      };
    }
    if (decision.kind !== 'allow_once' && decision.kind !== 'deny' && decision.kind !== 'answer') {
      return { ok: false, code: 'decision_not_allowed', message: `unsupported decision kind`, retryable: false };
    }

    const req = entry.args.request;
    const risk = classifyRequestRisk(req);
    if (risk === 'high' || req.kind === 'permissions') {
      return { ok: false, code: 'high_risk_human_only', message: 'high-risk requests are strictly human-only', retryable: false };
    }
    if (!entry.args.resolver.kinds.includes(req.kind) || riskRank(risk) > riskRank(entry.args.resolver.maxRisk)) {
      return {
        ok: false,
        code: 'out_of_appointment_scope',
        message: 'request is outside appointment scope',
        retryable: false,
      };
    }
    // Re-check that the appointment has not been revoked or expired since dispatch.
    if (!this.findActiveById(entry.args.resolver.appointmentId)) {
      return {
        ok: false,
        code: 'out_of_appointment_scope',
        message: `appointment ${entry.args.resolver.appointmentId} is no longer active`,
        retryable: false,
      };
    }
    let effectiveDecision: Decision = decision;
    if (effectiveDecision.kind === 'answer') {
      const norm = normalizeDelegateAnswer(req, effectiveDecision);
      if (!norm.ok) {
        return { ok: false, code: 'bad_request', message: norm.message, retryable: false };
      }
      effectiveDecision = norm.decision;
    }
    if (!isDecisionAllowed(req, effectiveDecision)) {
      return {
        ok: false,
        code: 'decision_not_allowed',
        message: `decision ${effectiveDecision.kind} is not allowed for this request`,
        retryable: false,
      };
    }

    // Stash rationale note so `recordDecision` persists it alongside the committed `request.resolved`.
    if (note !== undefined) {
      this.replyNotes.set(this.noteKey(entry.args.sessionKey, entry.args.turnKey, req.requestId), note);
    }
    const delegateAgent = this.d.agentOfSession(callingSessionKey);
    entry.finish(
      {
        action: 'answer',
        decision: effectiveDecision,
        by: {
          id: delegateAgent ? `agent:${delegateAgent}` : `session:${callingSessionKey}`,
          where: `appointed:${callingSessionKey}`,
          appointedBy: entry.args.resolver.appointedBy,
          appointmentId: entry.args.resolver.appointmentId,
        },
        ...(note !== undefined ? { note } : {}),
      },
      'completed',
    );

    const value: AppointedReplyResult = {
      ok: true,
      action: 'answer',
      sessionKey: entry.args.sessionKey,
      requestId: req.requestId,
      settled: true,
    };
    return { ok: true, value };
  }

  private noteKey(sessionKey: string, turnKey: string, requestId: string): string {
    return `${sessionKey}\0${turnKey}\0${requestId}`;
  }

  /** Clear any stashed reply rationale note when a request resolves via a non-agent path (e.g. preemption/withdrawal). */
  clearReplyNote(sessionKey: string, requestId: string, turnId?: string): void {
    if (this.replyNotes.size === 0) return;
    if (turnId !== undefined && this.replyNotes.delete(this.noteKey(sessionKey, turnId, requestId))) {
      return;
    }
    const prefix = `${sessionKey}\0`;
    const suffix = `\0${requestId}`;
    for (const key of this.replyNotes.keys()) {
      if (key.startsWith(prefix) && key.endsWith(suffix)) {
        this.replyNotes.delete(key);
      }
    }
  }

  /**
   * Look up the active review's open request body by raw token (for CLI `--choose` / `--text`
   * convenience on the delegate session without exposing any other session's requests).
   */
  peekActiveReviewForSession(callingSessionKey: string, reviewToken: string): BodyOf<'request.opened'> | undefined {
    const entry = this.activeByTokenHash.get(sha256Hex(reviewToken.trim()));
    if (!entry || entry.settled || entry.args.resolver.sessionKey !== callingSessionKey) return undefined;
    return entry.args.request;
  }

  /**
   * Persist an audit row in `appointed_decisions` and emit an owner feed notice
   * (`code: 'request.answered_by_agent'`) after `request.resolved` commits with `by.kind === 'agent'`.
   */
  recordDecision(args: {
    sessionKey: string;
    turnId?: string;
    requestId: string;
    decision: Decision;
    by: Exclude<ResolvedBy, string>;
    decidedAt: number;
  }): AppointedDecision | undefined {
    const waitRec =
      args.turnId !== undefined
        ? this.d.requestWait.get(args.sessionKey, args.turnId, args.requestId)
        : this.d.requestWait.getActive(args.sessionKey, args.requestId);
    const turnKey = waitRec?.turnKey ?? requestTurnKey(args.turnId, args.decidedAt);
    const requestKind: RequestKind = waitRec?.kind ?? 'tool_approval';
    const requestTitle = waitRec?.title ?? args.requestId;
    const riskLevel: RequestRiskLevel = waitRec?.riskLevel ?? 'low';
    const appointmentId = args.by.appointmentId ?? waitRec?.appointmentId ?? 'unknown';
    const appointedBy = args.by.appointedBy ?? waitRec?.appointedBy ?? 'owner';
    const delegateSessionKey =
      waitRec?.agentSessionKey ??
      (args.by.where?.startsWith('appointed:') ? args.by.where.slice('appointed:'.length) : undefined) ??
      args.by.id ??
      'agent';
    const delegateAgent = this.d.agentOfSession(delegateSessionKey);

    const nKey = this.noteKey(args.sessionKey, turnKey, args.requestId);
    const note = this.replyNotes.get(nKey);
    this.replyNotes.delete(nKey);

    const id = `apd_${sha256Hex(`${args.sessionKey}:${turnKey}:${args.requestId}`).slice(0, 20)}`;
    this.q.insertDecision.run(
      id,
      args.sessionKey,
      turnKey,
      args.requestId,
      requestKind,
      requestTitle,
      riskLevel,
      appointmentId,
      appointedBy,
      delegateSessionKey,
      delegateAgent ?? null,
      JSON.stringify(args.decision),
      note ?? null,
      args.decidedAt,
    );

    const askingLabel = this.d.agentOfSession(args.sessionKey) ?? args.sessionKey;
    const delegateLabel = args.by.id ?? (delegateAgent ? `agent:${delegateAgent}` : delegateSessionKey);
    const summary = formatDecisionSummary(args.decision);
    const notePart = note ? ` — Note: ${note}` : '';
    const noticeText = `[${askingLabel}] ${summary} for "${requestTitle}" — answered for you by ${delegateLabel} (appointed by ${appointedBy}, appointment ${appointmentId})${notePart}. Inspect or overturn with: aio requests overturn ${args.sessionKey} ${args.requestId}`;

    this.d.addOwnerNotice(
      `agent_answered:${args.sessionKey}:${turnKey}:${args.requestId}`,
      {
        code: 'request.answered_by_agent',
        text: noticeText,
        target: args.sessionKey,
        requestKind,
      },
      args.sessionKey,
    );

    const stored = this.q.getDecisionExact.get(args.sessionKey, turnKey, args.requestId) as StoredDecisionRow | undefined;
    return stored ? rowToDecision(stored) : undefined;
  }

  /** List recorded appointed-agent decisions (`requests.appointed.list`). */
  listDecisions(query: AppointedDecisionsListQuery = {}): AppointedDecisionsListAnswer {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (query.sessionKey !== undefined) {
      clauses.push('session_key = ?');
      params.push(query.sessionKey);
    }
    if (query.appointmentId !== undefined) {
      clauses.push('appointment_id = ?');
      params.push(query.appointmentId);
    }
    if (query.delegateSessionKey !== undefined) {
      clauses.push('delegate_session_key = ?');
      params.push(query.delegateSessionKey);
    }
    if (query.since !== undefined) {
      clauses.push('decided_at >= ?');
      params.push(query.since);
    }
    const limit = Math.max(1, Math.min(MAX_DECISIONS_LIMIT, Math.trunc(query.limit ?? DEFAULT_DECISIONS_LIMIT)));
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const sql = `SELECT * FROM appointed_decisions ${where} ORDER BY decided_at DESC, id DESC LIMIT ?`;
    const rows = this.d.db.prepare(sql).all(...params, limit) as unknown as StoredDecisionRow[];
    return { decisions: rows.map(rowToDecision) };
  }

  /**
   * Honest per-kind overturn of a request previously answered by an appointed agent (§5.5).
   * Never claims an already-completed or uncertain-remote tool execution was undone.
   */
  async overturn(args: RequestOverturnArgs, actorOrigin: Origin): Promise<Outcome> {
    if (this.stopped) return { ok: false, code: 'stopped', message: 'daemon is stopping' };
    const row = (
      args.turnKey !== undefined
        ? this.q.getDecisionExact.get(args.sessionKey, args.turnKey, args.requestId)
        : this.q.getDecisionLatest.get(args.sessionKey, args.requestId)
    ) as StoredDecisionRow | undefined;
    if (!row) {
      return {
        ok: false,
        code: 'not_found',
        message: `no appointed-agent decision found for ${args.sessionKey} request ${args.requestId}`,
      };
    }

    const existing = rowToDecision(row);
    const actorPrincipal = actorOrigin.principal?.id ?? 'owner';
    const now = this.now();
    const cleanNote = sanitizeNote(args.note, 2000);
    const exec = this.d.inspectExecutionState(existing.sessionKey, existing.turnId, existing.decidedAt);

    let overturnStatus: OverturnStatus;
    let interrupted: boolean | undefined;
    let inputId: string | undefined;
    let warning: string | undefined;
    let diffSessionKey: string | undefined;
    let diffTurnId: string | undefined;

    if (existing.requestKind === 'tool_approval' || existing.requestKind === 'file_change') {
      if (existing.decision.kind === 'deny') {
        overturnStatus = 'overturned';
        this.d.appendNotice(
          existing.sessionKey,
          'request_overturned',
          `Owner (${actorPrincipal}) overturned appointed agent's denial of "${existing.requestTitle}" (${existing.requestId}).${cleanNote ? ` Note: ${cleanNote}` : ''}`,
          existing.turnId,
        );
        const followUp = cleanNote
          ? `Owner overturned appointed agent's denial of "${existing.requestTitle}" (request ${existing.requestId}): you are authorized to proceed. ${cleanNote}`
          : `Owner overturned appointed agent's denial of "${existing.requestTitle}" (request ${existing.requestId}): you are authorized to proceed with this action.`;
        const injected = await this.d.injectOwnerInput(existing.sessionKey, followUp, actorOrigin);
        if (injected.ok) inputId = injected.inputId;
        else warning = `Recorded overturn, but follow-up input could not be queued: ${injected.message}`;
      } else if (existing.decision.kind === 'allow_once') {
        if (exec.turnActive && exec.hasActiveItems && !exec.isOfflineRemote) {
          interrupted = await this.d.interruptSession(existing.sessionKey, actorOrigin);
          overturnStatus = interrupted ? 'overturned_interrupted' : 'post_hoc_correction_only';
          warning = interrupted
            ? 'Interrupted the active turn while the tool was in flight; any side effects already executed before interruption were not automatically reverted.'
            : 'Could not interrupt the active turn; recorded owner objection only (effects were not automatically undone).';
          this.d.appendNotice(
            existing.sessionKey,
            'request_overturned',
            `Owner (${actorPrincipal}) overturned appointed agent's allow_once for "${existing.requestTitle}" (${existing.requestId}, status: ${overturnStatus}).${cleanNote ? ` Note: ${cleanNote}` : ''}`,
            existing.turnId,
          );
          if (cleanNote || args.decision?.kind === 'deny') {
            const denyMsg = args.decision?.kind === 'deny' && args.decision.message ? sanitizeNote(args.decision.message, 500) : undefined;
            const text = `Owner overturned appointed agent's approval of "${existing.requestTitle}" (request ${existing.requestId}): do not proceed.${denyMsg ? ` Reason: ${denyMsg}.` : ''}${cleanNote ? ` ${cleanNote}` : ''}`;
            const injected = await this.d.injectOwnerInput(existing.sessionKey, text, actorOrigin);
            if (injected.ok) inputId = injected.inputId;
          }
          if (existing.requestKind === 'file_change' || exec.hasFileDiff) {
            diffSessionKey = existing.sessionKey;
            if (existing.turnId !== undefined) diffTurnId = existing.turnId;
          }
        } else {
          overturnStatus = 'post_hoc_correction_only';
          warning = exec.isOfflineRemote
            ? 'Remote executor is offline; cannot guarantee the approved action did not already execute. Recorded owner objection only.'
            : 'The approved action already completed or cannot be guaranteed unexecuted; recorded owner objection only (prior effects were not automatically undone).';
          this.d.appendNotice(
            existing.sessionKey,
            'request_overturned',
            `Owner (${actorPrincipal}) recorded post-hoc objection to appointed agent's allow_once for "${existing.requestTitle}" (${existing.requestId}).${cleanNote ? ` Note: ${cleanNote}` : ''}`,
            existing.turnId,
          );
          if (existing.requestKind === 'file_change' || exec.hasFileDiff) {
            diffSessionKey = existing.sessionKey;
            if (existing.turnId !== undefined) diffTurnId = existing.turnId;
          }
          if (cleanNote) {
            const text = `Owner corrective note regarding appointed agent's earlier approval of "${existing.requestTitle}" (request ${existing.requestId}): ${cleanNote}`;
            const injected = await this.d.injectOwnerInput(existing.sessionKey, text, actorOrigin);
            if (injected.ok) inputId = injected.inputId;
          }
        }
      } else {
        overturnStatus = 'post_hoc_correction_only';
        warning = 'Recorded owner objection only; prior decision could not be automatically reversed.';
        this.d.appendNotice(
          existing.sessionKey,
          'request_overturned',
          `Owner (${actorPrincipal}) recorded objection to appointed agent decision for "${existing.requestTitle}" (${existing.requestId}).${cleanNote ? ` Note: ${cleanNote}` : ''}`,
          existing.turnId,
        );
        if (cleanNote) {
          const injected = await this.d.injectOwnerInput(existing.sessionKey, cleanNote, actorOrigin);
          if (injected.ok) inputId = injected.inputId;
        }
      }
    } else {
      // question / elicitation
      const wantInterrupt = args.interrupt ?? exec.turnActive;
      if (exec.turnActive && wantInterrupt) {
        interrupted = await this.d.interruptSession(existing.sessionKey, actorOrigin);
      }
      overturnStatus = exec.hadSideEffectingToolsAfter ? 'post_hoc_correction_only' : 'overturned';
      if (exec.hadSideEffectingToolsAfter) {
        warning = 'Side-effecting tools already ran after the appointed agent answered; owner correction was injected, but earlier side effects were not automatically undone.';
      }
      const overrideVal =
        args.decision?.kind === 'answer'
          ? Object.values(args.decision.answers)
              .map((v) => (Array.isArray(v) ? v.join(', ') : v))
              .filter((s) => s.length > 0)
              .join('; ')
          : undefined;
      const safeOverride = sanitizeNote(overrideVal, 1000);
      const correctionText = safeOverride
        ? `Owner overrode appointed agent's answer to "${existing.requestTitle}" (request ${existing.requestId}): use "${safeOverride}" instead.${cleanNote ? ` ${cleanNote}` : ''}`
        : cleanNote
          ? `Owner overrode appointed agent's answer to "${existing.requestTitle}" (request ${existing.requestId}): ${cleanNote}`
          : `Owner overrode appointed agent's answer to "${existing.requestTitle}" (request ${existing.requestId}); pause and confirm before relying on the earlier answer.`;

      this.d.appendNotice(
        existing.sessionKey,
        'request_overturned',
        `Owner (${actorPrincipal}) overrode appointed agent's answer to "${existing.requestTitle}" (${existing.requestId}).${safeOverride ? ` Answer: ${safeOverride}.` : ''}${cleanNote ? ` Note: ${cleanNote}` : ''}`,
        existing.turnId,
      );
      const injected = await this.d.injectOwnerInput(existing.sessionKey, correctionText, actorOrigin);
      if (injected.ok) inputId = injected.inputId;
      else warning = warning ? `${warning} Follow-up correction input could not be queued: ${injected.message}` : `Follow-up correction input could not be queued: ${injected.message}`;
    }

    let appointmentRevoked: boolean | undefined;
    if (args.revokeAppointment === true) {
      const rem = this.remove(existing.appointmentId, actorPrincipal);
      appointmentRevoked = rem.removed || rem.appointment?.revokedAt !== undefined;
    }

    const storedNote = cleanNote ?? (args.decision?.kind === 'answer' ? formatDecisionSummary(args.decision) : undefined);
    this.q.updateOverturn.run(overturnStatus, now, actorPrincipal, storedNote ?? null, inputId ?? null, existing.id);

    const updatedRow = this.q.getDecisionExact.get(existing.sessionKey, existing.turnKey, existing.requestId) as StoredDecisionRow | undefined;
    const updatedDecision: AppointedDecision = updatedRow
      ? rowToDecision(updatedRow)
      : {
          ...existing,
          overturnStatus,
          overturnedAt: now,
          overturnedBy: actorPrincipal,
          ...(storedNote !== undefined ? { overturnNote: storedNote } : {}),
          ...(inputId !== undefined ? { overturnInputId: inputId } : {}),
        };

    const result: RequestOverturnResult = {
      sessionKey: existing.sessionKey,
      requestId: existing.requestId,
      turnKey: existing.turnKey,
      overturnStatus,
      ...(interrupted !== undefined ? { interrupted } : {}),
      ...(inputId !== undefined ? { inputId } : {}),
      ...(appointmentRevoked !== undefined ? { appointmentRevoked } : {}),
      ...(warning !== undefined ? { warning } : {}),
      ...(diffSessionKey !== undefined ? { diffSessionKey } : {}),
      ...(diffTurnId !== undefined ? { diffTurnId } : {}),
      decision: updatedDecision,
    };
    return { ok: true, value: result };
  }

  /**
   * Clean up any lingering `pending_agent` rows on startup (e.g. after a crash/SIGKILL) by clearing
   * their `review_token_hash` and settling their `dispatch_id` as `cancelled` (`host_restarted`).
   */
  cleanupAfterRestart(): number {
    const stale = this.d.requestWait.listPendingAgent();
    let count = 0;
    for (const rec of stale) {
      if (rec.reviewTokenHash) {
        this.d.requestWait.clearAgentReview(rec.sessionKey, rec.turnKey, rec.requestId);
        count++;
      }
      if (rec.dispatchId) {
        this.d.dispatches.settleById(rec.dispatchId, 'cancelled', {
          status: 'interrupted',
          error: 'host_restarted',
        });
      }
    }
    return count;
  }

  /** Abort all in-flight appointed-agent reviews on shutdown. */
  stop(): void {
    this.stopped = true;
    for (const entry of [...this.activeByTokenHash.values()]) {
      entry.finish({ action: 'pass_up', reason: 'host_stopping', by: entry.args.resolver.sessionKey }, 'cancelled', 'host_stopping');
    }
    this.activeByTokenHash.clear();
    this.replyNotes.clear();
  }
}

function waitForQueueSlot(
  prev: Promise<void>,
  deadlineAt: number,
  signal: AbortSignal,
  now: () => number,
): Promise<'ready' | 'aborted' | 'timeout'> {
  if (signal.aborted) return Promise.resolve('aborted');
  const remainingMs = deadlineAt - now();
  if (remainingMs <= 0) return Promise.resolve('timeout');
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: 'ready' | 'aborted' | 'timeout') => {
      if (done) return;
      done = true;
      clearTimeout(t);
      signal.removeEventListener('abort', onAbort);
      resolve(v);
    };
    const onAbort = () => finish('aborted');
    const t = setTimeout(() => finish('timeout'), remainingMs);
    t.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
    void prev.then(
      () => finish('ready'),
      () => finish('ready'),
    );
  });
}
