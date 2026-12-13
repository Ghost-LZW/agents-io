import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  agentTargetKey,
  roleOfAddress,
  STORED_RULE_ID_PATTERN,
  USER_RULE_ID_PATTERN,
  classifyRequestRisk,
  formatTimeLimit,
  parseRuleDuration,
  restoreEach,
  restoreEachAsync,
  riskRank,
  type AgentResolver,
  type AppointedDecision,
  type AppointedDecisionsListAnswer,
  type AppointedDecisionsListQuery,
  type Binding,
  type BodyOf,
  type Decision,
  type FeedDeliveryCategory,
  type HumanResolver,
  type IoEventKind,
  type IoNoticeUpstream,
  type LetterKind,
  type MachineStateKind,
  type IoRule,
  type IoRuleCondition,
  type IoRuleDraft,
  type IoRuleExecutionPlan,
  type IoRulePlannedStep,
  type IoRuleStanding,
  type IoRuleStep,
  type IoRuleTarget,
  type IoRuleTestMatch,
  type IoRuleTestResult,
  type IoRuleTestSample,
  type Origin,
  type OverturnStatus,
  type RequestKind,
  type RequestNextAction,
  type RequestOverturnArgs,
  type RequestOverturnResult,
  type RequestPassUp,
  type RequestRiskLevel,
  type ResolvedBy,
  type Resolver,
  type RulesAddResult,
  type RulesRemoveResult,
  type SessionEvent,
  type TurnContext,
  type WaitNotice,
} from '@agents-io/protocol';
import {
  DEFAULT_MAX_DELEGATION_DEPTH,
  DEFAULT_REQUEST_WAIT_POLICY,
  requestTurnKey,
  validateDeclaredDefaults,
  type CommandResult,
  type EnqueueItemResult,
  type EnqueueRuleItemInput,
  type Hub,
  type PendingRequestSnapshot,
  type ReopenRequestOptions,
  type RequestMilestoneQuery,
  type RequestNextMilestone,
  type RequestScheduleDriver,
  type RequestStepFireArgs,
  type RequestStepFireResult,
} from '@agents-io/session';
import type { DispatchStore } from './dispatches.js';
import type { FeedDeliverer, RuleChannelNoticeStep, RuleChannelRequestStep } from './feed-deliverer.js';
import type { LogFn, Outcome } from './gateway.js';
import {
  DEFAULT_AGENT_TIMEOUT_MS,
  MAX_AGENT_TIMEOUT_MS,
  MAX_SESSION_RULES_PER_SESSION,
  MIN_AGENT_TIMEOUT_MS,
  buildDefaultRules,
  channelDestinationKey,
  collectOwnerChannelDestinations,
  effectiveAgentKindsForRule,
  lowerLegacyRules,
  normalizeLegacySegment,
  appointmentAgentsRuleId,
  appointmentRuleConditions,
  planIoEvent,
  requestKindsOf,
  sessionRuleIdPrefix,
  sortRules,
  validateRuleDraft,
  validateSessionRuleDraft,
  type IoRuleRuntimeChecks,
  type LegacyLoweredIoRule,
} from './io-rules-plan.js';
import { parseGrantScope, type RequestWaitStore } from './request-wait.js';
import { requestNote } from './request-history.js';

/*
 * Durable IO Rules store & read-only simulation helper (docs/design/io-rules/README.md §1.2, §6 Part A).
 *
 * Persists runtime rules and durable config/legacy revocation tombstones in the additive `io_rules`
 * table on shared `records.db` (`MIN_READER_VERSION = 1`, `TS-7`), performs idempotent startup
 * read-migration from legacy `request_appointments` without dropping it, merges runtime/config/
 * legacy/default rules in deterministic order, and runs read-only `rules.test` simulations via
 * the pure planner in `io-rules-plan.ts`.
 */

const USER_RULE_ID_RE = new RegExp(USER_RULE_ID_PATTERN);
const STORED_RULE_ID_RE = new RegExp(STORED_RULE_ID_PATTERN);
const ALLOWED_LEGACY_APPOINT_KINDS = new Set<string>(['tool_approval', 'file_change', 'question', 'elicitation']);

interface StoredIoRuleRow {
  id: string;
  source: 'runtime' | 'config' | 'legacy' | 'session' | 'default';
  label: string | null;
  enabled: number;
  priority: number;
  on_json: string;
  when_json: string | null;
  steps_json: string;
  created_by: string;
  created_at: number;
  expires_at: number | null;
  revoked_at: number | null;
  revoked_by: string | null;
  legacy_appointment_id: string | null;
}

interface LegacyAppointmentMigrationRow {
  id: string;
  source: string;
  appointed_by: string;
  delegate_session_key: string;
  scope_json: string;
  timeout_ms: number;
  created_at: number;
  expires_at: number | null;
  revoked_at: number | null;
  revoked_by: string | null;
}

export interface IoRuleStoreDeps {
  /** Feature `session.role.address` (SI-12): the live session holding the owner's role `label`; undefined when none does. */
  resolveRole?: (label: string) => string | undefined;
  db: DatabaseSync;
  /** Static `rules[]` declared in `aio.config.json` (`source: 'config'`). */
  configRules: () => readonly IoRule[];
  /** Deterministically lowered legacy config rules (`source: 'legacy'`). */
  legacyRules: () => readonly LegacyLoweredIoRule[];
  /** `waits.turnNoticeAfterMs` for built-in `default:notice-upstream`. */
  turnNoticeAfterMs?: () => number;
  /** `policy.maxDelegationDepth` (default `3`). */
  maxDelegationDepth?: () => number;
  /** Live host bindings (`router.hostTable()?.table.bindings`) synthesized ephemerally at plan time. */
  hostBindings?: () => readonly Pick<Binding, 'id' | 'requests'>[];
  /**
   * Static/runtime delegate session validation for `rules.add`:
   * - `answer`: forbids `run:*`, shared, isolated sessions, and one the host has no input path to (its observe
   *   declaration says `input: "none"`); a session the host follows from a terminal is a session like any other (decision 68).
   * - `observe`: forbids shared and isolated sessions (`RF-16`).
   */
  validateDelegateSession?: (
    sessionKey: string,
    standing: IoRuleStanding,
  ) => { code: string; reason: string } | undefined;
  /**
   * Additional plan-time delegate session availability check (e.g. ended sessions) used during `test()`.
   * Falls back to `validateDelegateSession` when omitted.
   */
  checkDelegateSessionForPlan?: (
    sessionKey: string,
    standing: IoRuleStanding,
  ) => { code: string; reason: string } | undefined;
  /** Live wait-graph cycle check (`requestWait.hasPendingAgentPath`). */
  hasPendingAgentPath?: (delegateSessionKey: string, askingSessionKey: string) => boolean;
  /** Live channel reachability check for headless black-hole guard. */
  isChannelReachable?: (target: Extract<IoRuleTarget, { kind: 'channel' }>) => boolean;
  /** Optional read-only lookup of a live session's agent name. */
  agentOfSession?: (sessionKey: string) => string | undefined;
  /** Optional read-only lookup of a live session's matched binding ID. */
  bindingOfSession?: (sessionKey: string) => string | undefined;
  /** Optional read-only check of whether a session currently has an active watcher. */
  isSessionWatched?: (sessionKey: string) => boolean;
  /** Optional read-only check of whether a live non-owner waiter is waiting on this session (owner's own waiting does not count). */
  hasNonOwnerWaiter?: (sessionKey: string) => boolean;
  /** Optional read-only check of whether a live blocking caller is currently waiting on this session. */
  isCallerWaiting?: (sessionKey: string) => boolean;
  /** Optional check of whether any principal in `principals` is a deployment owner. */
  isOwnerPrincipals?: (principals: readonly string[]) => boolean;
  /** Optional read-only owner-eligibility lookup for a live session (`undefined` if unknown). */
  isSessionOwnerEligible?: (sessionKey: string) => boolean | undefined;
  /** Optional read-only direct-upstream resolver for a live session. */
  resolveSessionUpstream?: (sessionKey: string, opts?: { ignoreCallerWaiting?: boolean; liveOnly?: boolean }) => IoNoticeUpstream;
  /** Optional read-only check of whether a session is ended or archived (deactivates its `session` rules, IR-6). */
  isSessionClosedOrArchived?: (sessionKey: string) => boolean;
  /** The sessions a `machine` event on `machine` concerns (`affected` targets), for a dry run that names none. */
  affectedOfMachine?: (machine: string) => string[];
  now?: () => number;
}

function stripInternalRuleFields(rule: LegacyLoweredIoRule): IoRule {
  return {
    id: rule.id,
    ...(rule.label !== undefined ? { label: rule.label } : {}),
    enabled: rule.enabled,
    priority: rule.priority,
    on: [...rule.on],
    ...(rule.when !== undefined ? { when: structuredClone(rule.when) } : {}),
    steps: structuredClone(rule.steps),
    source: rule.source,
    createdBy: rule.createdBy,
    createdAt: rule.createdAt,
    ...(rule.expiresAt !== undefined ? { expiresAt: rule.expiresAt } : {}),
    ...(rule.revokedAt !== undefined ? { revokedAt: rule.revokedAt } : {}),
    ...(rule.revokedBy !== undefined ? { revokedBy: rule.revokedBy } : {}),
  };
}

/** A stored `when` loads without the fields that are no longer conditions (`origin`, decision 68). */
function dropIgnoredWhen(when: IoRuleCondition): IoRuleCondition | undefined {
  if (when === null || typeof when !== 'object' || !('origin' in when)) return when;
  const { origin: _ignored, ...rest } = when;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

function rowToIoRule(row: StoredIoRuleRow): LegacyLoweredIoRule | undefined {
  try {
    const on = JSON.parse(row.on_json) as IoEventKind[];
    const when = row.when_json !== null ? dropIgnoredWhen(JSON.parse(row.when_json) as IoRuleCondition) : undefined;
    const steps = JSON.parse(row.steps_json) as IoRuleStep[];
    if (!Array.isArray(on) || on.length === 0 || !Array.isArray(steps) || steps.length === 0) return undefined;
    return {
      id: row.id,
      ...(row.label !== null ? { label: row.label } : {}),
      enabled: row.enabled === 1 && row.revoked_at === null,
      priority: row.priority,
      on,
      ...(when !== undefined ? { when } : {}),
      steps,
      source: row.source,
      createdBy: row.created_by,
      createdAt: row.created_at,
      ...(row.expires_at !== null ? { expiresAt: row.expires_at } : {}),
      ...(row.revoked_at !== null ? { revokedAt: row.revoked_at } : {}),
      ...(row.revoked_by !== null ? { revokedBy: row.revoked_by } : {}),
      ...(row.legacy_appointment_id !== null ? { legacyAppointmentId: row.legacy_appointment_id } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * A config, legacy or built-in rule's `enabled` under its row in `io_rules`, if any: a revocation turns it off for
 * good; a pause (`rules.setEnabled`, `revoked_at` null) says on or off whatever the rule itself says.
 */
function overriddenEnabled(own: boolean, row: StoredIoRuleRow | undefined): boolean {
  if (!row) return own;
  if (row.revoked_at !== null) return false;
  return row.enabled === 1;
}

/** The machine state a machine notice's code names (`machine.maintenance` -> `maintenance`), if any. */
function machineStateOfCode(code: string): MachineStateKind | undefined {
  const s = code.startsWith('machine.') ? code.slice('machine.'.length) : '';
  return s === 'maintenance' || s === 'ready' ? s : undefined;
}

function isRuleActive(rule: IoRule, now: number): boolean {
  if (!rule.enabled) return false;
  if (rule.revokedAt !== undefined) return false;
  if (rule.expiresAt !== undefined && rule.expiresAt <= now) return false;
  return true;
}

export class IoRuleStore {
  private readonly now: () => number;
  private readonly q: Record<
    'listRows' | 'getRow' | 'upsertRow' | 'insertIgnoreRow' | 'revokeRuntimeRow' | 'listAllSessionRows' | 'listActiveSessionRows' | 'revokeSessionRowsByCreator',
    StatementSync
  >;

  constructor(private readonly d: IoRuleStoreDeps) {
    this.now = d.now ?? Date.now;
    // Strictly additive table on shared records.db (`MIN_READER_VERSION = 1`, TS-7).
    d.db.exec(`
      CREATE TABLE IF NOT EXISTS io_rules (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        label TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        priority INTEGER NOT NULL DEFAULT 0,
        on_json TEXT NOT NULL,
        when_json TEXT,
        steps_json TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        revoked_at INTEGER,
        revoked_by TEXT,
        legacy_appointment_id TEXT
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS io_rules_source_revoked
        ON io_rules (source, revoked_at);
    `);
    const existingCols = new Set(
      (d.db.prepare('PRAGMA table_info(io_rules)').all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!existingCols.has('legacy_appointment_id')) {
      d.db.exec('ALTER TABLE io_rules ADD COLUMN legacy_appointment_id TEXT');
    }

    this.q = {
      listRows: d.db.prepare('SELECT * FROM io_rules ORDER BY created_at ASC, id ASC'),
      getRow: d.db.prepare('SELECT * FROM io_rules WHERE id = ?'),
      upsertRow: d.db.prepare(`
        INSERT INTO io_rules (
          id, source, label, enabled, priority, on_json, when_json, steps_json,
          created_by, created_at, expires_at, revoked_at, revoked_by, legacy_appointment_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          source = excluded.source,
          label = excluded.label,
          enabled = excluded.enabled,
          priority = excluded.priority,
          on_json = excluded.on_json,
          when_json = excluded.when_json,
          steps_json = excluded.steps_json,
          created_by = excluded.created_by,
          created_at = excluded.created_at,
          expires_at = excluded.expires_at,
          revoked_at = excluded.revoked_at,
          revoked_by = excluded.revoked_by,
          legacy_appointment_id = excluded.legacy_appointment_id
      `),
      insertIgnoreRow: d.db.prepare(`
        INSERT OR IGNORE INTO io_rules (
          id, source, label, enabled, priority, on_json, when_json, steps_json,
          created_by, created_at, expires_at, revoked_at, revoked_by, legacy_appointment_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      revokeRuntimeRow: d.db.prepare(`
        UPDATE io_rules
        SET enabled = 0, revoked_at = ?, revoked_by = ?
        WHERE id = ? AND source IN ('runtime', 'session') AND revoked_at IS NULL
      `),
      listAllSessionRows: d.db.prepare(`
        SELECT * FROM io_rules
        WHERE source = 'session' AND created_by = ?
        ORDER BY created_at ASC, id ASC
      `),
      listActiveSessionRows: d.db.prepare(`
        SELECT * FROM io_rules
        WHERE source = 'session' AND created_by = ? AND revoked_at IS NULL
        ORDER BY created_at ASC, id ASC
      `),
      revokeSessionRowsByCreator: d.db.prepare(`
        UPDATE io_rules
        SET enabled = 0, revoked_at = ?, revoked_by = ?
        WHERE source = 'session' AND created_by = ? AND revoked_at IS NULL
      `),
    };

    this.migrateLegacyAppointments();
    this.migrateAppointmentRows();
  }

  /**
   * Idempotent startup read-migration from legacy `request_appointments` into ordinary rules in `io_rules`.
   * Never drops or mutates `request_appointments` (`TS-7` rollback safety).
   */
  private migrateLegacyAppointments(): void {
    const exists = this.d.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'request_appointments'")
      .get();
    if (!exists) return;

    let rows: LegacyAppointmentMigrationRow[];
    try {
      rows = this.d.db
        .prepare(
          `SELECT id, source, appointed_by, delegate_session_key, scope_json, timeout_ms,
                  created_at, expires_at, revoked_at, revoked_by
           FROM request_appointments`,
        )
        .all() as unknown as LegacyAppointmentMigrationRow[];
    } catch {
      return;
    }

    for (const r of rows) {
      const delegateKey = typeof r.delegate_session_key === 'string' ? r.delegate_session_key.trim() : '';
      if (!delegateKey || delegateKey.startsWith('run:')) continue;
      if (!Number.isSafeInteger(r.timeout_ms) || r.timeout_ms < MIN_AGENT_TIMEOUT_MS || r.timeout_ms > MAX_AGENT_TIMEOUT_MS) {
        continue;
      }
      let parsedScope: { sessions?: unknown; agents?: unknown; kinds?: unknown; maxRisk?: unknown } | undefined;
      try {
        parsedScope = JSON.parse(r.scope_json) as { sessions?: unknown; agents?: unknown; kinds?: unknown; maxRisk?: unknown };
      } catch {
        continue;
      }
      if (!parsedScope || typeof parsedScope !== 'object') continue;
      const rawSessions = Array.isArray(parsedScope.sessions)
        ? parsedScope.sessions
            .filter((s): s is string => typeof s === 'string')
            .map((s) => s.trim())
            .filter((s) => s.length > 0)
        : undefined;
      // Reject bare "*" wildcards (empty prefix before `*`) so legacy rows cannot bypass §1.1 scope guards.
      if (rawSessions?.some((s) => s.endsWith('*') && s.slice(0, -1).length === 0)) continue;
      const sessions = rawSessions && rawSessions.length > 0 ? [...new Set(rawSessions)] : undefined;
      const rawAgents = Array.isArray(parsedScope.agents)
        ? parsedScope.agents
            .filter((a): a is string => typeof a === 'string')
            .map((a) => a.trim())
            .filter((a) => a.length > 0)
        : undefined;
      const agents = rawAgents && rawAgents.length > 0 ? [...new Set(rawAgents)] : undefined;
      if (!sessions && !agents) continue;
      const kinds = Array.isArray(parsedScope.kinds)
        ? parsedScope.kinds.filter((k): k is RequestKind => typeof k === 'string' && ALLOWED_LEGACY_APPOINT_KINDS.has(k))
        : [];
      if (kinds.length === 0) continue;
      if (parsedScope.maxRisk !== undefined && parsedScope.maxRisk !== 'low' && parsedScope.maxRisk !== 'medium') {
        continue;
      }
      const maxRisk = parsedScope.maxRisk === 'medium' ? 'medium' : 'low';
      const when: IoRuleCondition = {
        ...(sessions ? { sessions } : {}),
        ...(agents ? { agents } : {}),
        kinds,
        maxRisk,
      };
      const steps: IoRuleStep[] = [
        {
          after: 0,
          target: { kind: 'agent', sessionKey: delegateKey },
          standing: 'answer',
          timeout: r.timeout_ms,
        },
      ];

      let id: string;
      let source: 'runtime' | 'legacy';
      if (r.source === 'runtime') {
        if (!USER_RULE_ID_RE.test(r.id)) continue;
        id = r.id;
        source = 'runtime';
      } else if (r.source === 'config' && r.revoked_at !== null) {
        id = `legacy:appoint:${normalizeLegacySegment(r.id)}`;
        if (!STORED_RULE_ID_RE.test(id)) continue;
        source = 'legacy';
      } else {
        continue;
      }
      appointmentRuleConditions(when).forEach((w, i) => {
        this.q.insertIgnoreRow.run(
          i === 0 ? id : appointmentAgentsRuleId(id),
          source,
          null,
          source === 'runtime' && r.revoked_at === null ? 1 : 0,
          0,
          JSON.stringify(['request']),
          JSON.stringify(w),
          JSON.stringify(steps),
          r.appointed_by,
          r.created_at,
          r.expires_at,
          r.revoked_at,
          r.revoked_by,
          null,
        );
      });
    }
  }

  /**
   * Idempotent startup migration of rows an older version wrote for appointments (`legacy_appointment_id` set):
   * they become ordinary rules (decision 86). A scope that named both sessions and agents becomes two rules, as
   * `appointmentRuleConditions` says, the second carrying the first's state (on, paused or revoked).
   */
  private migrateAppointmentRows(): void {
    const rows = this.d.db
      .prepare('SELECT * FROM io_rules WHERE legacy_appointment_id IS NOT NULL')
      .all() as unknown as StoredIoRuleRow[];
    if (rows.length === 0) return;
    const clear = this.d.db.prepare('UPDATE io_rules SET when_json = ?, legacy_appointment_id = NULL WHERE id = ?');
    for (const row of rows) {
      let when: IoRuleCondition | undefined;
      try {
        when = row.when_json !== null ? (JSON.parse(row.when_json) as IoRuleCondition) : undefined;
      } catch {
        when = undefined;
      }
      const parts = when !== undefined ? appointmentRuleConditions(when) : [];
      clear.run(parts[0] !== undefined ? JSON.stringify(parts[0]) : row.when_json, row.id);
      if (parts[1] === undefined) continue;
      this.q.insertIgnoreRow.run(
        appointmentAgentsRuleId(row.id),
        row.source,
        row.label,
        row.enabled,
        row.priority,
        row.on_json,
        JSON.stringify(parts[1]),
        row.steps_json,
        row.created_by,
        row.created_at,
        row.expires_at,
        row.revoked_at,
        row.revoked_by,
        null,
      );
    }
  }

  /**
   * Collect all merged rules (runtime, config, legacy, built-in default) with revocation tombstones
   * applied and internal legacy planning metadata preserved.
   */
  getPlanningRules(opts?: { includeAll?: boolean; now?: number }): LegacyLoweredIoRule[] {
    const now = opts?.now ?? this.now();
    const includeAll = opts?.includeAll === true;
    const rows = this.q.listRows.all() as unknown as StoredIoRuleRow[];

    const tombstones = new Map<string, StoredIoRuleRow>();
    const merged: LegacyLoweredIoRule[] = [];

    for (const row of rows) {
      // Config, legacy and built-in rules live elsewhere: a row of theirs only says they were revoked or paused.
      if (row.source === 'config' || row.source === 'legacy' || row.source === 'default') {
        tombstones.set(row.id, row);
        continue;
      }
      const rule = rowToIoRule(row);
      if (!rule) continue;
      if (
        !includeAll &&
        rule.source === 'session' &&
        rule.createdBy.startsWith('session:') &&
        this.d.isSessionClosedOrArchived?.(rule.createdBy.slice('session:'.length)) === true
      ) {
        continue;
      }
      if (!includeAll && !isRuleActive(rule, now)) continue;
      merged.push(rule);
    }

    for (const cfg of this.d.configRules()) {
      const tomb = tombstones.get(cfg.id);
      const effective: LegacyLoweredIoRule = {
        ...cfg,
        enabled: overriddenEnabled(cfg.enabled, tomb),
        ...(tomb?.revoked_at != null ? { revokedAt: tomb.revoked_at } : {}),
        ...(tomb?.revoked_by != null ? { revokedBy: tomb.revoked_by } : {}),
      };
      if (!includeAll && !isRuleActive(effective, now)) continue;
      merged.push(effective);
    }

    for (const leg of this.d.legacyRules()) {
      const tomb = tombstones.get(leg.id);
      const effective: LegacyLoweredIoRule = {
        ...leg,
        enabled: overriddenEnabled(leg.enabled, tomb),
        ...(tomb?.revoked_at != null ? { revokedAt: tomb.revoked_at } : {}),
        ...(tomb?.revoked_by != null ? { revokedBy: tomb.revoked_by } : {}),
      };
      if (!includeAll && !isRuleActive(effective, now)) continue;
      merged.push(effective);
    }

    for (const def of buildDefaultRules({ turnNoticeAfterMs: this.d.turnNoticeAfterMs?.() ?? 0 })) {
      const effective: LegacyLoweredIoRule = { ...def, enabled: overriddenEnabled(def.enabled, tombstones.get(def.id)) };
      if (!includeAll && !isRuleActive(effective, now)) continue;
      merged.push(effective);
    }

    return sortRules(merged);
  }

  /** List merged IO rules in deterministic precedence order (`rules.list`). */
  list(opts?: { includeAll?: boolean }): IoRule[] {
    return this.getPlanningRules(opts).map(stripInternalRuleFields);
  }

  /** Validate delegate session eligibility using the store's configured runtime hook. */
  validateDelegateSession(
    sessionKey: string,
    standing: IoRuleStanding,
  ): { code: string; reason: string } | undefined {
    return this.d.validateDelegateSession?.(sessionKey, standing);
  }

  /** Look up a merged rule by canonical `id` or `legacyAppointmentId`. */
  findRule(idOrLegacyAppointmentId: string, opts?: { includeAll?: boolean; now?: number }): LegacyLoweredIoRule | undefined {
    const rules = this.getPlanningRules(opts);
    return (
      rules.find((r) => r.id === idOrLegacyAppointmentId) ??
      rules.find((r) => r.legacyAppointmentId === idOrLegacyAppointmentId)
    );
  }

  /** Check whether `id` collides with any declared static/legacy rule or active runtime rule. */
  hasRuleIdConflict(id: string, now = this.now()): boolean {
    if (this.d.configRules().some((r) => r.id === id)) return true;
    if (this.d.legacyRules().some((r) => r.id === id || r.legacyAppointmentId === id)) return true;
    const row = this.q.getRow.get(id) as StoredIoRuleRow | undefined;
    if (row && row.source === 'runtime' && row.revoked_at === null && (row.expires_at === null || row.expires_at > now)) {
      return true;
    }
    return false;
  }

  /** Validate and persist a new runtime IO rule (`rules.add`). */
  add(draft: IoRuleDraft, createdBy: string): Outcome {
    const now = this.now();
    const generatedId = `rule_${randomBytes(6).toString('hex')}`;

    // Build set of colliding IDs:
    // - ALL currently declared static config & legacy rule IDs (active OR revoked, matching appointed.ts:535)
    // - ALL active runtime rule IDs (non-revoked & non-expired)
    // Orphaned tombstones for config/legacy rules later removed from aio.config.json do NOT block ID reuse.
    const existingIds = new Set<string>();
    for (const cfg of this.d.configRules()) existingIds.add(cfg.id);
    for (const leg of this.d.legacyRules()) existingIds.add(leg.id);
    for (const row of this.q.listRows.all() as unknown as StoredIoRuleRow[]) {
      if (row.source === 'config' || row.source === 'legacy') {
        continue;
      }
      if (row.revoked_at === null && (row.expires_at === null || row.expires_at > now)) {
        existingIds.add(row.id);
      }
    }

    const validated = validateRuleDraft(draft, {
      requireId: false,
      generatedId,
      now,
      existingIds,
      validateDelegateSession: this.d.validateDelegateSession
        ? (sessionKey, standing) => this.d.validateDelegateSession!(sessionKey, standing)?.reason
        : undefined,
    });
    if (!validated.ok) {
      return { ok: false, code: validated.code, message: validated.message };
    }

    const v = validated.value;
    this.q.upsertRow.run(
      v.id,
      'runtime',
      v.label ?? null,
      v.enabled ? 1 : 0,
      v.priority,
      JSON.stringify(v.on),
      v.when !== undefined ? JSON.stringify(v.when) : null,
      JSON.stringify(v.steps),
      createdBy,
      now,
      v.expiresAt ?? null,
      null,
      null,
      null,
    );

    const rule: IoRule = {
      id: v.id,
      ...(v.label !== undefined ? { label: v.label } : {}),
      enabled: v.enabled,
      priority: v.priority,
      on: v.on,
      ...(v.when !== undefined ? { when: v.when } : {}),
      steps: v.steps,
      source: 'runtime',
      createdBy,
      createdAt: now,
      ...(v.expiresAt !== undefined ? { expiresAt: v.expiresAt } : {}),
    };
    const result: RulesAddResult = { rule };
    return { ok: true, value: result };
  }

  /**
   * Revoke a runtime rule or persist a durable revocation tombstone for a config/legacy rule (`rules.remove`).
   * Built-in `default:*` rules cannot be removed (`forbidden` / `cannot_remove_default`).
   */
  remove(ruleId: string, revokedBy: string): Outcome {
    if (typeof ruleId !== 'string' || !ruleId) {
      return { ok: false, code: 'bad_request', message: 'ruleId must be a non-empty string' };
    }
    if (ruleId.startsWith('default:')) {
      return {
        ok: false,
        code: 'forbidden',
        message: `built-in default rule ${JSON.stringify(ruleId)} cannot be removed; override it with a config or runtime rule`,
        detail: { reason: 'cannot_remove_default' },
      };
    }
    if (!STORED_RULE_ID_RE.test(ruleId)) {
      return { ok: false, code: 'bad_request', message: `invalid ruleId ${JSON.stringify(ruleId)}` };
    }

    const now = this.now();
    const row = this.q.getRow.get(ruleId) as StoredIoRuleRow | undefined;
    if (row && (row.source === 'runtime' || row.source === 'session')) {
      if (row.revoked_at !== null) {
        const existing = rowToIoRule(row);
        const res: RulesRemoveResult = { removed: false, ...(existing ? { rule: stripInternalRuleFields(existing) } : {}) };
        return { ok: true, value: res };
      }
      this.q.revokeRuntimeRow.run(now, revokedBy, ruleId);
      const updated = this.q.getRow.get(ruleId) as StoredIoRuleRow | undefined;
      const rule = updated ? rowToIoRule(updated) : undefined;
      const res: RulesRemoveResult = { removed: true, ...(rule ? { rule: stripInternalRuleFields(rule) } : {}) };
      return { ok: true, value: res };
    }

    const cfgRule = this.d.configRules().find((r) => r.id === ruleId);
    if (cfgRule) {
      if (row && row.revoked_at !== null) {
        const res: RulesRemoveResult = {
          removed: false,
          rule: stripInternalRuleFields({
            ...cfgRule,
            enabled: false,
            revokedAt: row.revoked_at,
            ...(row.revoked_by !== null ? { revokedBy: row.revoked_by } : {}),
          }),
        };
        return { ok: true, value: res };
      }
      this.q.upsertRow.run(
        cfgRule.id,
        'config',
        cfgRule.label ?? null,
        0,
        cfgRule.priority,
        JSON.stringify(cfgRule.on),
        cfgRule.when !== undefined ? JSON.stringify(cfgRule.when) : null,
        JSON.stringify(cfgRule.steps),
        cfgRule.createdBy,
        cfgRule.createdAt,
        cfgRule.expiresAt ?? null,
        now,
        revokedBy,
        null,
      );
      const res: RulesRemoveResult = {
        removed: true,
        rule: stripInternalRuleFields({
          ...cfgRule,
          enabled: false,
          revokedAt: now,
          revokedBy,
        }),
      };
      return { ok: true, value: res };
    }

    const legRule = this.d.legacyRules().find((r) => r.id === ruleId);
    if (legRule) {
      if (row && row.revoked_at !== null) {
        const res: RulesRemoveResult = {
          removed: false,
          rule: stripInternalRuleFields({
            ...legRule,
            enabled: false,
            revokedAt: row.revoked_at,
            ...(row.revoked_by !== null ? { revokedBy: row.revoked_by } : {}),
          }),
        };
        return { ok: true, value: res };
      }
      this.q.upsertRow.run(
        legRule.id,
        'legacy',
        legRule.label ?? null,
        0,
        legRule.priority,
        JSON.stringify(legRule.on),
        legRule.when !== undefined ? JSON.stringify(legRule.when) : null,
        JSON.stringify(legRule.steps),
        legRule.createdBy,
        legRule.createdAt,
        legRule.expiresAt ?? null,
        now,
        revokedBy,
        legRule.legacyAppointmentId ?? null,
      );
      const res: RulesRemoveResult = {
        removed: true,
        rule: stripInternalRuleFields({
          ...legRule,
          enabled: false,
          revokedAt: now,
          revokedBy,
        }),
      };
      return { ok: true, value: res };
    }

    const res: RulesRemoveResult = { removed: false };
    return { ok: true, value: res };
  }

  /**
   * Pause or resume a rule (`rules.setEnabled`, feature `io.rules.pause`): a runtime rule in its own row; a config,
   * legacy or built-in rule by a row that says only whether it is on (its body stays where it is declared). An
   * agent's own-session rule is its session's to remove, never paused here; a revoked rule stays revoked.
   */
  setEnabled(ruleId: string, enabled: boolean, by: string): Outcome {
    if (typeof ruleId !== 'string' || !STORED_RULE_ID_RE.test(ruleId)) {
      return { ok: false, code: 'bad_request', message: `invalid ruleId ${JSON.stringify(ruleId)}` };
    }
    const now = this.now();
    const rule = this.getPlanningRules({ includeAll: true, now }).find((r) => r.id === ruleId);
    if (!rule) return { ok: false, code: 'not_found', message: `no rule ${ruleId}` };
    if (rule.source === 'session') {
      return { ok: false, code: 'forbidden', message: `${ruleId} is an agent's own-session rule: remove it instead (aio rules remove ${ruleId})`, detail: { reason: 'session_rule' } };
    }
    if (rule.revokedAt !== undefined) {
      return { ok: false, code: 'conflict', message: `${ruleId} was removed; it cannot be resumed`, detail: { reason: 'revoked' } };
    }
    if (rule.enabled === enabled) {
      return { ok: true, value: { rule: stripInternalRuleFields(rule), changed: false } };
    }
    const row = this.q.getRow.get(ruleId) as StoredIoRuleRow | undefined;
    if (rule.source === 'runtime') {
      this.d.db.prepare('UPDATE io_rules SET enabled = ? WHERE id = ? AND source = ?').run(enabled ? 1 : 0, ruleId, 'runtime');
    } else {
      this.q.upsertRow.run(
        rule.id,
        rule.source,
        rule.label ?? null,
        enabled ? 1 : 0,
        rule.priority,
        JSON.stringify(rule.on),
        rule.when !== undefined ? JSON.stringify(rule.when) : null,
        JSON.stringify(rule.steps),
        row?.created_by ?? by,
        row?.created_at ?? now,
        rule.expiresAt ?? null,
        null,
        null,
        rule.legacyAppointmentId ?? null,
      );
    }
    return { ok: true, value: { rule: stripInternalRuleFields({ ...rule, enabled }), changed: true } };
  }

  /**
   * Read-only dry-run simulation against active rules and live session/wait-graph context (`rules.test`).
   * Never mutates SQLite, queues inputs, or sends messages.
   */
  test(sample: IoRuleTestSample): IoRuleTestResult {
    const now = this.now();
    const effectiveSample: IoRuleTestSample = { ...sample };
    const extraNotes: string[] = [];

    if (effectiveSample.event === 'machine') {
      if (effectiveSample.affected === undefined && effectiveSample.machine !== undefined && this.d.affectedOfMachine) {
        effectiveSample.affected = this.d.affectedOfMachine(effectiveSample.machine);
        extraNotes.push(`resolved ${effectiveSample.affected.length} affected session(s) on machine ${effectiveSample.machine}`);
      }
      // A machine's event is the host's own: the owner is its upstream.
      if (effectiveSample.upstream === undefined && effectiveSample.sessionKey === undefined) effectiveSample.upstream = { kind: 'owner', basis: 'system' };
    }

    if (effectiveSample.sessionKey !== undefined) {
      if (effectiveSample.agent === undefined) {
        const liveAgent = this.d.agentOfSession?.(effectiveSample.sessionKey);
        if (liveAgent !== undefined) {
          effectiveSample.agent = liveAgent;
          extraNotes.push(`resolved agent "${liveAgent}" from live session ${effectiveSample.sessionKey}`);
        }
      }
      if (effectiveSample.bindingId === undefined) {
        const liveBinding = this.d.bindingOfSession?.(effectiveSample.sessionKey);
        if (liveBinding !== undefined) {
          effectiveSample.bindingId = liveBinding;
          extraNotes.push(`resolved binding "${liveBinding}" from live session ${effectiveSample.sessionKey}`);
        }
      }
      if (effectiveSample.watched === undefined && this.d.isSessionWatched) {
        effectiveSample.watched = this.d.isSessionWatched(effectiveSample.sessionKey);
        extraNotes.push(`resolved watched=${effectiveSample.watched} for session ${effectiveSample.sessionKey}`);
      }
      if (effectiveSample.hasWaiter === undefined && this.d.hasNonOwnerWaiter) {
        effectiveSample.hasWaiter = this.d.hasNonOwnerWaiter(effectiveSample.sessionKey);
        extraNotes.push(`resolved hasWaiter=${effectiveSample.hasWaiter} for session ${effectiveSample.sessionKey}`);
      }
      if (effectiveSample.callerWaiting === undefined && this.d.isCallerWaiting) {
        const cw = this.d.isCallerWaiting(effectiveSample.sessionKey);
        if (cw) {
          effectiveSample.callerWaiting = true;
          extraNotes.push(`resolved callerWaiting=true for session ${effectiveSample.sessionKey}`);
        }
      }
      const isRequestSample = effectiveSample.event === 'request' || effectiveSample.event === 'approval' || effectiveSample.event === 'question';
      if (effectiveSample.upstream === undefined && isRequestSample && this.d.resolveSessionUpstream) {
        // A request goes first to the agent above its session (`default:request-lifecycle`'s upstream answer step).
        const up = answeringUpstream(this.d, effectiveSample.sessionKey);
        if (up !== undefined) effectiveSample.upstream = up;
        extraNotes.push(`resolved upstream=${up === undefined ? 'none (none the owner holds)' : up.kind === 'agent' ? `agent:${up.sessionKey}` : up.kind} for session ${effectiveSample.sessionKey}`);
      }
      if (effectiveSample.upstream === undefined && !isRequestSample) {
        if (effectiveSample.event === 'letter') {
          effectiveSample.upstream = { kind: 'owner', basis: 'letter' };
        } else if (effectiveSample.callerWaiting === true) {
          effectiveSample.upstream = { kind: 'none', reason: 'caller_waiting' };
        } else if (this.d.resolveSessionUpstream) {
          effectiveSample.upstream = this.d.resolveSessionUpstream(
            effectiveSample.sessionKey,
            effectiveSample.callerWaiting === false ? { ignoreCallerWaiting: true } : undefined,
          );
          extraNotes.push(
            `resolved upstream=${effectiveSample.upstream.kind}${effectiveSample.upstream.kind === 'agent' ? `:${effectiveSample.upstream.sessionKey}` : ''} for session ${effectiveSample.sessionKey}`,
          );
        }
      }
    }

    if (effectiveSample.isOwner === undefined) {
      if (effectiveSample.principals !== undefined && this.d.isOwnerPrincipals) {
        effectiveSample.isOwner = this.d.isOwnerPrincipals(effectiveSample.principals);
      } else if (effectiveSample.sessionKey !== undefined && this.d.isSessionOwnerEligible) {
        const liveOwner = this.d.isSessionOwnerEligible(effectiveSample.sessionKey);
        if (liveOwner !== undefined) {
          effectiveSample.isOwner = liveOwner;
          extraNotes.push(`resolved isOwner=${liveOwner} from live session ${effectiveSample.sessionKey}`);
        }
      }
    }

    const delegateCheck = this.d.checkDelegateSessionForPlan ?? this.d.validateDelegateSession;
    const runtimeChecks: IoRuleRuntimeChecks = {
      now,
      maxDelegationDepth: this.d.maxDelegationDepth?.() ?? DEFAULT_MAX_DELEGATION_DEPTH,
      ...(delegateCheck ? { checkDelegateSession: delegateCheck } : {}),
      ...(this.d.resolveRole ? { resolveRole: this.d.resolveRole } : {}),
      ...(this.d.hasPendingAgentPath ? { hasPendingAgentPath: this.d.hasPendingAgentPath } : {}),
      ...(this.d.isChannelReachable ? { isChannelReachable: this.d.isChannelReachable } : {}),
      ...(this.d.hostBindings ? { hostBindings: this.d.hostBindings() } : {}),
    };

    const result = planIoEvent(this.getPlanningRules({ includeAll: false, now }), effectiveSample, runtimeChecks);
    if (extraNotes.length > 0) {
      return {
        ...result,
        notes: [...extraNotes, ...(result.notes ?? [])],
      };
    }
    return result;
  }

  /** List only rules authored by `sessionKey` (`IR-6`). */
  listForSession(sessionKey: string, opts?: { includeAll?: boolean }): IoRule[] {
    const creator = `session:${sessionKey}`;
    return this.getPlanningRules(opts)
      .filter((r) => r.source === 'session' && r.createdBy === creator)
      .map(stripInternalRuleFields);
  }

  /**
   * Validate and persist a session-authored IO rule (`IR-6`).
   * Enforces per-session rule cap, forced `[sessionKey]` scope, owner-named channel destinations
   * only, and forbidden targets/standing/burst.
   */
  addForSession(sessionKey: string, draft: IoRuleDraft): Outcome {
    const now = this.now();
    const creator = `session:${sessionKey}`;
    const allSessionRows = this.q.listAllSessionRows.all(creator) as unknown as StoredIoRuleRow[];
    const activeIds = new Set<string>();
    const existingIds = new Set<string>();
    for (const row of allSessionRows) {
      existingIds.add(row.id);
      if (row.revoked_at === null && (row.expires_at === null || row.expires_at > now)) {
        activeIds.add(row.id);
      }
    }
    if (activeIds.size >= MAX_SESSION_RULES_PER_SESSION) {
      return {
        ok: false,
        code: 'limit',
        message: `session ${sessionKey} already has ${activeIds.size}/${MAX_SESSION_RULES_PER_SESSION} active rules; remove one before adding another`,
      };
    }

    const allowedChannelDestinations = collectOwnerChannelDestinations(
      this.getPlanningRules({ includeAll: false, now }),
      now,
    );
    const generatedSuffix = `r_${randomBytes(6).toString('hex')}`;
    const validated = validateSessionRuleDraft(draft, {
      callerSession: sessionKey,
      allowedChannelDestinations,
      existingSessionRuleIds: existingIds,
      generatedSuffix,
      now,
    });
    if (!validated.ok) {
      return { ok: false, code: validated.code, message: validated.message };
    }

    const v = validated.value;
    this.q.upsertRow.run(
      v.id,
      'session',
      v.label ?? null,
      v.enabled ? 1 : 0,
      v.priority,
      JSON.stringify(v.on),
      v.when !== undefined ? JSON.stringify(v.when) : null,
      JSON.stringify(v.steps),
      creator,
      now,
      v.expiresAt ?? null,
      null,
      null,
      null,
    );

    const rule: IoRule = {
      id: v.id,
      ...(v.label !== undefined ? { label: v.label } : {}),
      enabled: v.enabled,
      priority: v.priority,
      on: v.on,
      ...(v.when !== undefined ? { when: v.when } : {}),
      steps: v.steps,
      source: 'session',
      createdBy: creator,
      createdAt: now,
      ...(v.expiresAt !== undefined ? { expiresAt: v.expiresAt } : {}),
    };
    const result: RulesAddResult = { rule };
    return { ok: true, value: result };
  }

  /**
   * Remove a rule authored by `sessionKey` (`IR-6`).
   * Refuses any rule ID outside `sessionKey`'s namespace with `forbidden` before querying SQLite
   * so an agent cannot modify or probe owner or other-session rules.
   */
  removeForSession(sessionKey: string, ruleId: string): Outcome {
    if (typeof ruleId !== 'string' || !ruleId) {
      return { ok: false, code: 'bad_request', message: 'ruleId must be a non-empty string' };
    }
    const prefix = sessionRuleIdPrefix(sessionKey);
    if (!ruleId.startsWith(prefix)) {
      return {
        ok: false,
        code: 'forbidden',
        message: `session ${sessionKey} may only remove its own rules`,
      };
    }
    if (!STORED_RULE_ID_RE.test(ruleId)) {
      return { ok: false, code: 'bad_request', message: `invalid ruleId ${JSON.stringify(ruleId)}` };
    }

    const creator = `session:${sessionKey}`;
    const row = this.q.getRow.get(ruleId) as StoredIoRuleRow | undefined;
    if (!row || row.source !== 'session' || row.created_by !== creator) {
      const res: RulesRemoveResult = { removed: false };
      return { ok: true, value: res };
    }
    if (row.revoked_at !== null) {
      const existing = rowToIoRule(row);
      const res: RulesRemoveResult = {
        removed: false,
        ...(existing ? { rule: stripInternalRuleFields(existing) } : {}),
      };
      return { ok: true, value: res };
    }
    const now = this.now();
    this.q.revokeRuntimeRow.run(now, creator, ruleId);
    const updated = this.q.getRow.get(ruleId) as StoredIoRuleRow | undefined;
    const rule = updated ? rowToIoRule(updated) : undefined;
    const res: RulesRemoveResult = {
      removed: true,
      ...(rule ? { rule: stripInternalRuleFields(rule) } : {}),
    };
    return { ok: true, value: res };
  }

  /** Revoke all active session-authored rules owned by `sessionKey` when the session ends/archives/closes (`IR-6`). */
  revokeSessionRulesForSession(sessionKey: string, revokedBy: string): string[] {
    const creator = `session:${sessionKey}`;
    const rows = this.q.listActiveSessionRows.all(creator) as unknown as StoredIoRuleRow[];
    if (rows.length === 0) return [];
    const now = this.now();
    this.q.revokeSessionRowsByCreator.run(now, revokedBy, creator);
    return rows.map((r) => r.id);
  }

  /**
   * Dry-run simulation scoped strictly to `sessionKey` and its own session rules (`IR-6`).
   * Never reveals owner rules or other sessions' rules, while validating channel destinations
   * against active owner rules in this tenant.
   */
  testForSession(sessionKey: string, sample: IoRuleTestSample): Outcome {
    if (sample.sessionKey !== undefined && sample.sessionKey !== sessionKey) {
      return { ok: false, code: 'forbidden', message: `session ${sessionKey} may only test rules for its own session` };
    }
    if (sample.agent !== undefined || sample.bindingId !== undefined || sample.principals !== undefined || sample.delegationChain !== undefined || sample.isOwner !== undefined) {
      return { ok: false, code: 'forbidden', message: `session ${sessionKey} cannot override agent, binding, principal, delegationChain, or owner fields in rules.test` };
    }

    const now = this.now();
    const effectiveSample: IoRuleTestSample = {
      ...sample,
      sessionKey,
    };
    const extraNotes: string[] = [];

    const liveAgent = this.d.agentOfSession?.(sessionKey);
    if (liveAgent !== undefined) effectiveSample.agent = liveAgent;
    const liveBinding = this.d.bindingOfSession?.(sessionKey);
    if (liveBinding !== undefined) effectiveSample.bindingId = liveBinding;
    if (effectiveSample.watched === undefined && this.d.isSessionWatched) {
      effectiveSample.watched = this.d.isSessionWatched(sessionKey);
    }
    if (effectiveSample.hasWaiter === undefined && this.d.hasNonOwnerWaiter) {
      effectiveSample.hasWaiter = this.d.hasNonOwnerWaiter(sessionKey);
    }
    if (effectiveSample.callerWaiting === undefined && this.d.isCallerWaiting) {
      if (this.d.isCallerWaiting(sessionKey)) effectiveSample.callerWaiting = true;
    }
    const isRequestSample = effectiveSample.event === 'request' || effectiveSample.event === 'approval' || effectiveSample.event === 'question';
    if (effectiveSample.upstream === undefined && isRequestSample && this.d.resolveSessionUpstream) {
      const up = answeringUpstream(this.d, sessionKey);
      if (up !== undefined) effectiveSample.upstream = up;
    }
    if (effectiveSample.upstream === undefined && !isRequestSample) {
      if (effectiveSample.event === 'letter') {
        effectiveSample.upstream = { kind: 'owner', basis: 'letter' };
      } else if (effectiveSample.callerWaiting === true) {
        effectiveSample.upstream = { kind: 'none', reason: 'caller_waiting' };
      } else if (this.d.resolveSessionUpstream) {
        effectiveSample.upstream = this.d.resolveSessionUpstream(
          sessionKey,
          effectiveSample.callerWaiting === false ? { ignoreCallerWaiting: true } : undefined,
        );
      }
    }
    if (this.d.isSessionOwnerEligible) {
      const liveOwner = this.d.isSessionOwnerEligible(sessionKey);
      if (liveOwner !== undefined) effectiveSample.isOwner = liveOwner;
    }

    const allActive = this.getPlanningRules({ includeAll: false, now });
    const allowedSessionChannelDestinations = collectOwnerChannelDestinations(allActive, now);
    const creator = `session:${sessionKey}`;
    const ownRules = allActive.filter((r) => r.source === 'session' && r.createdBy === creator);

    const runtimeChecks: IoRuleRuntimeChecks = {
      now,
      allowedSessionChannelDestinations,
      ...(this.d.isChannelReachable ? { isChannelReachable: this.d.isChannelReachable } : {}),
    };

    extraNotes.push(`session-scoped test for ${sessionKey} (evaluates only your own session rules)`);
    const result = planIoEvent(ownRules, effectiveSample, runtimeChecks);
    return {
      ok: true,
      value: {
        ...result,
        notes: [...extraNotes, ...(result.notes ?? [])],
      },
    };
  }
}

/* ── IoRuleEngine (Parts B & C: Timed-Step Scheduler, Agent Target Execution, Grants, Audit & Overturn) ── */

export interface ExecutionInspection {
  turnActive: boolean;
  hasActiveItems: boolean;
  isOfflineRemote: boolean;
  hadSideEffectingToolsAfter: boolean;
  hasFileDiff: boolean;
}

export type SessionResolveCmd =
  | {
      type: 'resolve';
      sessionKey: string;
      requestId: string;
      expectedTurnId?: string;
      decision: Decision;
      note?: string;
    }
  | {
      type: 'resolve';
      sessionKey: string;
      requestId: string;
      expectedTurnId?: string;
      passOn: true;
      note?: string;
    };

export interface IoRuleEngineDeps {
  /** Feature `session.role.address` (SI-12): the live session holding the owner's role `label`; undefined when none does. */
  resolveRole?: (label: string) => string | undefined;
  store: IoRuleStore;
  requestWait: RequestWaitStore;
  feedDeliverer: FeedDeliverer;
  owners: () => readonly string[];
  /** Its owners may answer a request of this session that names nobody: it is answered in its terminal (not a shared or isolated session). */
  isOwnerScreenSession: (sessionKey: string) => boolean;
  agentOfSession: (sessionKey: string) => string | undefined;
  bindingOfSession: (sessionKey: string, ctx?: TurnContext) => string | undefined;
  isChannelReachable: (target: Extract<IoRuleTarget, { kind: 'channel' }>) => boolean;
  turnNoticeAfterMs?: () => number;
  hostBindings?: () => readonly Pick<Binding, 'id' | 'requests'>[];
  maxDelegationDepth?: () => number;
  checkDelegateSession?: (sessionKey: string, standing: IoRuleStanding) => { code: string; reason: string } | undefined;
  hasPendingAgentPath?: (delegateKey: string, askingKey: string) => boolean;
  /** Part C: agent target delivery, grants, watchers, audit, and overturn dependencies. */
  hub?: Hub;
  dispatches?: DispatchStore;
  isSessionWatched?: (sessionKey: string) => boolean;
  /** Optional read-only check of whether a live non-owner waiter is waiting on this session (owner's own waiting does not count). */
  hasNonOwnerWaiter?: (sessionKey: string) => boolean;
  /** Optional read-only check of whether a live blocking caller is currently waiting on this session. */
  isCallerWaiting?: (sessionKey: string) => boolean;
  /** Direct-upstream resolver for session notices and requests (shared by live routing, backfill, and rules.test). */
  resolveSessionUpstream?: (sessionKey: string, opts?: { ignoreCallerWaiting?: boolean; liveOnly?: boolean }) => IoNoticeUpstream;
  /** Optional owner-eligibility check for a session (`undefined` treated as owner-eligible). */
  isSessionOwnerEligible?: (sessionKey: string) => boolean | undefined;
  enqueueRuleItem?: (input: EnqueueRuleItemInput) => EnqueueItemResult;
  dropPendingListenItem?: (itemId: string) => boolean;
  dropStaleReview?: (target: string, ruleId: string, inputId: string) => void;
  withdrawQueuedInput?: (targetSessionKey: string, inputId: string) => Promise<void>;
  reopenRequest?: (
    sessionKey: string,
    requestId: string,
    resolver: Resolver,
    opts?: ReopenRequestOptions,
  ) => Promise<boolean>;
  resolveRequestAsAgent?: (
    sessionKey: string,
    requestId: string,
    decision: Decision,
    by: ResolvedBy,
    origin: Origin,
    opts?: { expectedTurnKey?: string; stillAuthorized?: () => boolean; note?: string },
  ) => Promise<CommandResult>;
  turnHopOfSession?: (sessionKey: string) => number;
  getPendingRequest?: (sessionKey: string, requestId: string) => PendingRequestSnapshot | undefined;
  listPendingAgentRequests?: () => Array<{ sessionKey: string; req: PendingRequestSnapshot }>;
  canDeliverToAgent?: (targetSessionKey: string) => { ok: true } | { ok: false; reason: string };
  agentTools?: (sessionKey: string) => readonly string[] | undefined;
  sessionPlacement?: (sessionKey: string) => { machine?: string; cwd?: string } | undefined;
  fallbackHumanResolver?: (
    sessionKey: string,
    req: BodyOf<'request.opened'>,
    turnId?: string,
  ) => Promise<HumanResolver>;
  addOwnerNotice?: (
    eventId: string,
    body: { code: string; text: string; target?: string; requestKind?: RequestKind },
    sessionKey?: string,
  ) => void;
  appendNotice?: (
    sessionKey: string,
    code: 'request_overturned' | 'request_appointed_escalated',
    message: string,
    turnId?: string,
  ) => void;
  inspectExecutionState?: (sessionKey: string, turnId: string | undefined, decidedAt: number) => ExecutionInspection;
  interruptSession?: (sessionKey: string, origin: Origin) => Promise<boolean>;
  injectOwnerInput?: (
    sessionKey: string,
    text: string,
    origin: Origin,
  ) => Promise<{ ok: true; inputId: string } | { ok: false; code: string; message: string }>;
  log?: LogFn;
  now?: () => number;
}

interface ActiveAgentGrant {
  grantKey: string;
  askingSessionKey: string;
  turnId?: string;
  turnKey: string;
  requestId: string;
  openedAt: number;
  request: BodyOf<'request.opened'>;
  resolver: AgentResolver;
  ruleId: string;
  appointmentId: string;
  stepIndex: number;
  targetSessionKey: string;
  /** The original rule's target, before a role or upstream address was resolved. */
  target: IoRuleTarget | undefined;
  inputId: string;
  dispatchId: string;
  deadlineAt: number;
  delegationChain: string[];
  listenItemId?: string;
  reviewTurnId?: string;
  capturedText: string;
  priorNotes: string[];
  timer?: ReturnType<typeof setTimeout>;
  settling: boolean;
  settled: boolean;
  dispatchSettled: boolean;
  pendingPassOn?: {
    reason: string;
    note?: string;
    dispatchState: 'completed' | 'timeout' | 'cancelled' | 'failed';
    dispatchError?: string;
  };
}

const MAX_NOTE_CHARS = 1000;
const MAX_PROMPT_PREVIEW_CHARS = 1200;
const MAX_RULE_BODY_CHARS = 16_384;
const ALLOWED_AGENT_KINDS = new Set<string>(['tool_approval', 'file_change', 'question', 'elicitation']);

function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

function sanitizeNote(raw: string | undefined, maxChars = MAX_NOTE_CHARS): string | undefined {
  return requestNote(raw, maxChars);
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

/** The agent above a session that may be asked its request first (`default:request-lifecycle`'s upstream answer
 *  step): its direct upstream while that tie is live (a session waiting on it, or a dispatch still active; a caller
 *  waiting on it does not hide it), never a settled dispatch nor the session a harness spawned it from (that one is
 *  inside a turn waiting on it), and only one the owner holds, as only an owner's own agent may answer in the owner's
 *  place; with any other upstream, none is asked. */
function answeringUpstream(
  d: {
    resolveSessionUpstream?: (sessionKey: string, opts?: { ignoreCallerWaiting?: boolean; liveOnly?: boolean }) => IoNoticeUpstream;
    isSessionOwnerEligible?: (sessionKey: string) => boolean | undefined;
  },
  sessionKey: string,
): IoNoticeUpstream | undefined {
  const up = d.resolveSessionUpstream?.(sessionKey, { ignoreCallerWaiting: true, liveOnly: true });
  if (up?.kind !== 'agent') return up;
  if (up.basis === 'subagent_parent') return undefined;
  return d.isSessionOwnerEligible?.(up.sessionKey) === true ? up : undefined;
}

function effectiveKindsForRule(rule: IoRule): RequestKind[] {
  const requestKinds = rule.when?.kinds ? requestKindsOf(rule.when.kinds) : [];
  if (requestKinds.length > 0) {
    return requestKinds.filter((k) => ALLOWED_AGENT_KINDS.has(k));
  }
  if (rule.on.includes('request')) return ['tool_approval', 'file_change', 'question', 'elicitation'];
  const out: RequestKind[] = [];
  if (rule.on.includes('approval')) out.push('tool_approval', 'file_change');
  if (rule.on.includes('question')) out.push('question', 'elicitation');
  return out;
}

interface ScheduledWaitStep {
  kind: 'channel' | 'agent_observe' | 'state_reminder';
  execKey: string;
  destKey: string;
  afterMs: number;
  stepIndex: number;
  planned?: IoRulePlannedStep;
  label?: string;
  legacyReminderIndex?: number;
}

interface EvaluatedRequestSchedule {
  ownerEligible: boolean;
  plan: IoRuleExecutionPlan;
  effectiveExpireAt?: number;
  defaultAt?: number;
  steps: ScheduledWaitStep[];
}

interface FutureMilestone {
  action: 'deliver_steps' | 'default_assume' | 'expire_park';
  at: number;
  nextAction: RequestNextAction;
  nextActionAt: number;
  nextReminderIndex?: number;
}

const STATE_REMINDER_DEST_KEY = '__state_reminder__';

function executionStepKey(step: IoRulePlannedStep): string {
  if (step.target.kind === 'channel') {
    const dest = `${step.target.channel}|${step.target.account ?? 'default'}|${step.target.conversationId ?? ''}|${step.target.threadId ?? ''}`;
    return `${step.stepKey}@${dest}`;
  }
  if (step.target.kind === 'agent') {
    return `${step.stepKey}@agent:${agentTargetKey(step.target)}`;
  }
  return step.stepKey;
}

function requestEventForKind(kind: RequestKind): IoEventKind {
  return kind === 'question' || kind === 'elicitation' ? 'question' : 'approval';
}

function matchSessionPatternSimple(patterns: readonly string[], sessionKey: string | undefined): boolean {
  if (!sessionKey) return false;
  for (const pat of patterns) {
    if (pat.endsWith('*')) {
      const prefix = pat.slice(0, -1);
      if (prefix.length > 0 && sessionKey.startsWith(prefix)) return true;
    } else if (pat === sessionKey) {
      return true;
    }
  }
  return false;
}

/**
 * Runtime IO Rules execution engine implementing `RequestScheduleDriver` (docs/design/io-rules §2).
 * Evaluates active rules via `planIoEvent`, enforces strict overdue catch-up precedence
 * (`expire_park` > `default_assume` > at most 1 latest overdue push per destination), commits
 * channel deliveries and `executed_steps_json` atomically via `FeedDeliverer`, guards headless
 * default-deny upgrades, and routes owner notices (including `finished` + `when.minDurationMs`).
 */
export class IoRuleEngine implements RequestScheduleDriver {
  private readonly now: () => number;
  private readonly activeGrants = new Map<string, ActiveAgentGrant>();
  private readonly activeGrantsByInputId = new Map<string, ActiveAgentGrant>();
  private readonly activeGrantsByTurnKey = new Map<string, Set<ActiveAgentGrant>>();
  /** Carried pass-up notes across multi-step agent fallback within the same rule. */
  private readonly stepPriorNotes = new Map<string, string[]>();
  /** Transient rationale notes stashed by `resolveFromSessionCaller` until `recordAgentDecision`. */
  private readonly replyNotes = new Map<string, { inputId: string; note: string }>();
  /** The policy and lane share the opening object until the first wait is committed. */
  private readonly skippedAnswers = new WeakMap<BodyOf<'request.opened'>, RequestPassUp>();

  initialPassUp(req: BodyOf<'request.opened'>): RequestPassUp | undefined {
    return this.skippedAnswers.get(req);
  }
  private unsubHub?: () => void;
  private stopped = false;

  /** An agent target's session: a role's live holder now (SI-12), else `role:<label>` (held; never granted answer standing). */
  private agentKey(t: { sessionKey: string } | { role: string }): string {
    const key = agentTargetKey(t);
    const label = roleOfAddress(key);
    return label !== undefined ? (this.d.resolveRole?.(label) ?? `role:${label}`) : key;
  }

  constructor(private readonly d: IoRuleEngineDeps) {
    this.now = d.now ?? Date.now;
    if (d.hub) {
      this.unsubHub = d.hub.onEvent((e) => this.handleHubEvent(e));
    }
  }

  private isRequestOwnerEligible(sessionKey: string, resolver: Resolver): boolean {
    if (resolver.kind !== 'human') return false;
    const owners = new Set(this.d.owners());
    if (owners.size === 0) return false;
    if (resolver.principals.some((p) => owners.has(p))) return true;
    return resolver.principals.length === 0 && this.d.isOwnerScreenSession(sessionKey);
  }

  private sessionWatchedOf(sessionKey: string | undefined): boolean | undefined {
    if (!sessionKey || !this.d.isSessionWatched) return undefined;
    return this.d.isSessionWatched(sessionKey);
  }

  private sessionHasWaiterOf(sessionKey: string | undefined): boolean {
    if (!sessionKey || !this.d.hasNonOwnerWaiter) return false;
    return this.d.hasNonOwnerWaiter(sessionKey);
  }

  private sessionCallerWaitingOf(sessionKey: string | undefined): boolean {
    if (!sessionKey || !this.d.isCallerWaiting) return false;
    return this.d.isCallerWaiting(sessionKey);
  }

  private buildRuleLookup(activeRules: readonly LegacyLoweredIoRule[], hostBindings?: readonly Pick<Binding, 'id' | 'requests'>[]): Map<string, LegacyLoweredIoRule> {
    const map = new Map<string, LegacyLoweredIoRule>();
    for (const r of activeRules) map.set(r.id, r);
    if (hostBindings && hostBindings.length > 0) {
      for (const r of lowerLegacyRules({}, hostBindings)) {
        if (!map.has(r.id)) map.set(r.id, r);
      }
    }
    return map;
  }

  private evaluateRequestSchedule(query: RequestMilestoneQuery): EvaluatedRequestSchedule {
    const ownerEligible = this.isRequestOwnerEligible(query.sessionKey, query.resolver);
    const activeRules = this.d.store.getPlanningRules({ includeAll: false, now: query.now });
    const hostBindings = this.d.hostBindings?.();
    const agent = this.d.agentOfSession(query.sessionKey);
    const bindingId = this.d.bindingOfSession(query.sessionKey, query.ctx);
    const hasSecretQuestion = query.request.questions?.some((q) => q.secret === true) === true;

    const watched = this.sessionWatchedOf(query.sessionKey);
    const hasWaiter = this.sessionHasWaiterOf(query.sessionKey);
    const callerWaiting = this.sessionCallerWaitingOf(query.sessionKey);
    // The agent above the session (its dispatcher, a session waiting on it, the one it was spawned from): a request
    // goes to it first (`default:request-lifecycle`'s upstream answer step), the person when it does not answer.
    const upstream = answeringUpstream(this.d, query.sessionKey);

    const sample: IoRuleTestSample = {
      event: requestEventForKind(query.request.kind),
      sessionKey: query.sessionKey,
      ...(agent !== undefined ? { agent } : {}),
      ...(bindingId !== undefined ? { bindingId } : {}),
      ...(watched !== undefined ? { watched } : {}),
      hasWaiter,
      ...(callerWaiting ? { callerWaiting: true } : {}),
      requestKind: query.request.kind,
      riskLevel: query.riskLevel,
      hasSecretQuestion,
      ...(query.inTerminal === true ? { answeredInTerminal: true } : {}),
      hasDeclaredDefaults: query.declaredDefaults !== undefined,
      ...(upstream !== undefined ? { upstream } : {}),
      isOwner: true,
    };

    const runtimeChecks: IoRuleRuntimeChecks = {
      now: query.now,
      maxDelegationDepth: this.d.maxDelegationDepth?.() ?? DEFAULT_MAX_DELEGATION_DEPTH,
      ...(this.d.checkDelegateSession ? { checkDelegateSession: this.d.checkDelegateSession } : {}),
      ...(this.d.resolveRole ? { resolveRole: this.d.resolveRole } : {}),
      ...(this.d.hasPendingAgentPath ? { hasPendingAgentPath: this.d.hasPendingAgentPath } : {}),
      isChannelReachable: this.d.isChannelReachable,
      ...(hostBindings && hostBindings.length > 0 ? { hostBindings } : {}),
    };

    // Non-owner / host requests never match owner IO rules (`ID-10`), retaining only lifecycle
    // defaults (`expire_park` / `default_assume`) from `default:*` and legacy `*:requests` layers.
    const candidateRules = ownerEligible
      ? activeRules
      : activeRules.filter(
          (r) =>
            r.source === 'default' ||
            (r.source === 'legacy' && r.legacyRouteId === undefined && r.legacyAppointmentId === undefined),
        );

    const planned = planIoEvent(candidateRules, sample, runtimeChecks);
    const plan = planned.plan;
    const ruleById = this.buildRuleLookup(candidateRules, hostBindings);

    let effectiveExpireAt: number | undefined;
    if (!query.inTerminal) {
      const ruleExpireAt = plan.expire ? query.waitingSince + plan.expire.afterMs : undefined;
      if (ruleExpireAt !== undefined && query.expireCapAt !== undefined) {
        effectiveExpireAt = Math.min(ruleExpireAt, query.expireCapAt);
      } else {
        effectiveExpireAt = ruleExpireAt ?? query.expireCapAt;
      }
    }

    let defaultAt: number | undefined;
    if (
      !query.inTerminal &&
      query.declaredDefaults !== undefined &&
      effectiveExpireAt !== undefined &&
      query.riskLevel !== 'high' &&
      plan.defaultAnswer
    ) {
      let defaultAfterMs = plan.defaultAnswer.afterMs;
      if (query.request.defaultAfterMs !== undefined && Number.isFinite(query.request.defaultAfterMs)) {
        defaultAfterMs = Math.max(1_000, Math.floor(query.request.defaultAfterMs));
        if (plan.expire && plan.expire.afterMs > 1_000) {
          defaultAfterMs = Math.min(defaultAfterMs, plan.expire.afterMs - 1);
        }
      }
      const candidate = query.waitingSince + defaultAfterMs;
      if (candidate < effectiveExpireAt) defaultAt = candidate;
    }

    const steps: ScheduledWaitStep[] = [];
    if (ownerEligible) {
      for (const chStep of plan.channelSteps) {
        if (chStep.target.kind !== 'channel') continue;
        const fireAt = query.waitingSince + chStep.afterMs;
        if (effectiveExpireAt !== undefined && fireAt >= effectiveExpireAt) continue;
        if (chStep.afterMs > 0 && defaultAt !== undefined && fireAt >= defaultAt) continue;
        const rule = ruleById.get(chStep.ruleId);
        steps.push({
          kind: 'channel',
          execKey: executionStepKey(chStep),
          destKey: channelDestinationKey(chStep.target),
          afterMs: chStep.afterMs,
          stepIndex: chStep.stepIndex,
          planned: chStep,
          ...(rule?.label !== undefined ? { label: rule.label } : {}),
          ...(chStep.legacyReminderIndex !== undefined ? { legacyReminderIndex: chStep.legacyReminderIndex } : {}),
        });
      }
      for (const obsStep of plan.agentObserveSteps) {
        if (obsStep.target.kind !== 'agent' || obsStep.afterMs <= 0) continue;
        const fireAt = query.waitingSince + obsStep.afterMs;
        if (effectiveExpireAt !== undefined && fireAt >= effectiveExpireAt) continue;
        if (defaultAt !== undefined && fireAt >= defaultAt) continue;
        steps.push({
          kind: 'agent_observe',
          execKey: executionStepKey(obsStep),
          destKey: `agent:${agentTargetKey(obsStep.target)}`,
          afterMs: obsStep.afterMs,
          stepIndex: obsStep.stepIndex,
          planned: obsStep,
        });
      }
    }

    // Legacy `policy.requests` / `agents.*.requests` / `bindings[].requests` (and built-in default
    // waiting policy when no native config/runtime rule matches) advance durable reminder stages for
    // `requests.list` / subscribers even when no timed channel steps are configured.
    // Ignore `source: 'session'` steps here so a session rule never suppresses owner/legacy state reminders (IR-6).
    if (!callerWaiting && !steps.some((s) => s.afterMs > 0 && s.planned?.ruleSource !== 'session')) {
      let legacyRemind: readonly number[] | undefined;
      let hasNativeMatchingRule = false;
      for (const m of planned.matched) {
        const r = ruleById.get(m.ruleId);
        if (!r) continue;
        if (r.source === 'config' || r.source === 'runtime') {
          hasNativeMatchingRule = true;
        }
        if (legacyRemind === undefined && r.legacyRemindAfterMs !== undefined) {
          legacyRemind = r.legacyRemindAfterMs;
        }
      }
      const effectiveRemind =
        legacyRemind !== undefined
          ? legacyRemind
          : !hasNativeMatchingRule
            ? DEFAULT_REQUEST_WAIT_POLICY.remindAfterMs
            : undefined;
      if (effectiveRemind && effectiveRemind.length > 0) {
        for (let i = 0; i < effectiveRemind.length; i++) {
          const delayMs = effectiveRemind[i]!;
          const remIdx = i + 1;
          const fireAt = query.waitingSince + delayMs;
          if (effectiveExpireAt !== undefined && fireAt >= effectiveExpireAt) continue;
          if (defaultAt !== undefined && fireAt >= defaultAt) continue;
          steps.push({
            kind: 'state_reminder',
            execKey: `legacy-rem:${remIdx}`,
            destKey: STATE_REMINDER_DEST_KEY,
            afterMs: delayMs,
            stepIndex: i,
            legacyReminderIndex: remIdx,
          });
        }
      }
    }

    steps.sort((a, b) => (a.afterMs !== b.afterMs ? a.afterMs - b.afterMs : a.stepIndex - b.stepIndex));

    return {
      ownerEligible,
      plan,
      ...(effectiveExpireAt !== undefined ? { effectiveExpireAt } : {}),
      ...(defaultAt !== undefined ? { defaultAt } : {}),
      steps,
    };
  }

  private filterRemainingSteps(
    steps: readonly ScheduledWaitStep[],
    executedSet: ReadonlySet<string>,
    priorStage: number,
  ): ScheduledWaitStep[] {
    // Only apply the `legacyReminderIndex <= priorStage` fallback for pre-Part-B rows whose
    // `executed_steps_json` is still empty; once `executed_steps_json` is populated, rely strictly
    // on `executedSet` so native timed steps bumping `reminder_stage` never drop legacy reminders.
    const useLegacyStageFallback = executedSet.size === 0 && priorStage > 0;
    return steps.filter((s) => {
      if (executedSet.has(s.execKey)) return false;
      if (useLegacyStageFallback && s.legacyReminderIndex !== undefined && s.legacyReminderIndex <= priorStage) {
        return false;
      }
      return true;
    });
  }

  private legacyFallbackExecutedKeys(
    steps: readonly ScheduledWaitStep[],
    executedSet: ReadonlySet<string>,
    priorStage: number,
  ): string[] {
    if (executedSet.size > 0 || priorStage <= 0) return [];
    const keys: string[] = [];
    for (const s of steps) {
      if (s.legacyReminderIndex !== undefined && s.legacyReminderIndex <= priorStage) {
        keys.push(s.execKey);
      }
    }
    return keys;
  }

  private findEarliestFuture(
    remaining: readonly ScheduledWaitStep[],
    waitingSince: number,
    currentStage: number,
    defaultAt: number | undefined,
    effectiveExpireAt: number | undefined,
  ): FutureMilestone | undefined {
    let best: FutureMilestone | undefined;
    const consider = (cand: FutureMilestone): void => {
      if (!best || cand.at < best.at) best = cand;
    };

    // Strict tie-breaking precedence: expire_park > default_assume > deliver_steps.
    if (effectiveExpireAt !== undefined) {
      consider({
        action: 'expire_park',
        at: effectiveExpireAt,
        nextAction: 'expire_park',
        nextActionAt: effectiveExpireAt,
      });
    }
    if (defaultAt !== undefined && (effectiveExpireAt === undefined || defaultAt < effectiveExpireAt)) {
      consider({
        action: 'default_assume',
        at: defaultAt,
        nextAction: 'default_assume',
        nextActionAt: defaultAt,
      });
    }
    const firstStep = remaining[0];
    if (firstStep) {
      const at = waitingSince + firstStep.afterMs;
      const beforeExpire = effectiveExpireAt === undefined || at < effectiveExpireAt;
      const beforeDefault = firstStep.afterMs === 0 || defaultAt === undefined || at < defaultAt;
      if (beforeExpire && beforeDefault) {
        const nextReminderIndex =
          firstStep.legacyReminderIndex !== undefined
            ? firstStep.legacyReminderIndex
            : firstStep.afterMs > 0
              ? currentStage + 1
              : undefined;
        consider({
          action: 'deliver_steps',
          at,
          nextAction: 'remind',
          nextActionAt: at,
          ...(nextReminderIndex !== undefined ? { nextReminderIndex } : {}),
        });
      }
    }
    return best;
  }

  /** `RequestScheduleDriver.nextMilestone` with strict overdue catch-up precedence (§2.3). */
  nextMilestone(query: RequestMilestoneQuery): RequestNextMilestone | undefined {
    const sched = this.evaluateRequestSchedule(query);
    const { effectiveExpireAt, defaultAt } = sched;
    const existingWait = this.d.requestWait.get(query.sessionKey, query.turnKey, query.requestId);
    const executedSet = new Set(existingWait?.executedSteps ?? []);
    const priorStage = existingWait?.reminderStage ?? query.reminderStage;
    const remaining = this.filterRemainingSteps(sched.steps, executedSet, priorStage);

    // 1. Overdue expire_park (highest precedence — 0 channel pushes)
    if (!query.inTerminal && effectiveExpireAt !== undefined && query.now >= effectiveExpireAt) {
      return {
        action: 'expire_park',
        at: effectiveExpireAt,
        meta: {
          nextAction: 'expire_park',
          nextActionAt: effectiveExpireAt,
          ...(defaultAt !== undefined ? { defaultAt } : {}),
          expiresAt: effectiveExpireAt,
        },
      };
    }

    // 2. Overdue default_assume (second precedence — 0 channel pushes)
    if (!query.inTerminal && defaultAt !== undefined && query.now >= defaultAt) {
      return {
        action: 'default_assume',
        at: defaultAt,
        meta: {
          nextAction: 'default_assume',
          nextActionAt: defaultAt,
          defaultAt,
          ...(effectiveExpireAt !== undefined ? { expiresAt: effectiveExpireAt } : {}),
        },
      };
    }

    // 3. Overdue unexecuted channel/reminder steps (grouped per destination in `fireSteps`)
    const overdue = remaining.filter((s) => query.waitingSince + s.afterMs <= query.now);
    if (overdue.length > 0) {
      const afterExecSet = new Set(executedSet);
      for (const k of this.legacyFallbackExecutedKeys(sched.steps, executedSet, priorStage)) {
        afterExecSet.add(k);
      }
      for (const s of overdue) afterExecSet.add(s.execKey);
      const hasTimedOverdue = overdue.some((s) => s.afterMs > 0);
      let afterStage = priorStage;
      if (hasTimedOverdue) {
        const legacyIdxs = overdue.map((s) => s.legacyReminderIndex).filter((n): n is number => n !== undefined);
        afterStage = legacyIdxs.length > 0 ? Math.max(priorStage, ...legacyIdxs) : priorStage + 1;
      }
      const postRemaining = this.filterRemainingSteps(sched.steps, afterExecSet, afterStage);
      const postFuture = this.findEarliestFuture(postRemaining, query.waitingSince, afterStage, defaultAt, effectiveExpireAt);
      const earliestDueAt = Math.min(...overdue.map((s) => query.waitingSince + s.afterMs));
      return {
        action: 'deliver_steps',
        at: earliestDueAt,
        token: `due:${query.now}`,
        meta: {
          ...(postFuture?.nextAction !== undefined ? { nextAction: postFuture.nextAction } : {}),
          ...(postFuture?.nextActionAt !== undefined ? { nextActionAt: postFuture.nextActionAt } : {}),
          ...(postFuture?.nextReminderIndex !== undefined ? { nextReminderIndex: postFuture.nextReminderIndex } : {}),
          ...(defaultAt !== undefined ? { defaultAt } : {}),
          ...(effectiveExpireAt !== undefined ? { expiresAt: effectiveExpireAt } : {}),
        },
      };
    }

    // 4. Earliest future milestone
    const future = this.findEarliestFuture(remaining, query.waitingSince, priorStage, defaultAt, effectiveExpireAt);
    if (!future) return undefined;
    return {
      action: future.action,
      at: future.at,
      meta: {
        nextAction: future.nextAction,
        nextActionAt: future.nextActionAt,
        ...(future.nextReminderIndex !== undefined ? { nextReminderIndex: future.nextReminderIndex } : {}),
        ...(defaultAt !== undefined ? { defaultAt } : {}),
        ...(effectiveExpireAt !== undefined ? { expiresAt: effectiveExpireAt } : {}),
      },
    };
  }

  /**
   * `RequestScheduleDriver.fireSteps`: groups overdue steps by destination so each destination
   * receives at most ONE latest overdue push (with earlier overdue steps marked skipped in
   * `executed_steps_json`), committed atomically alongside `feed_deliveries` in one `SAVEPOINT`.
   */
  async fireSteps(args: RequestStepFireArgs): Promise<RequestStepFireResult> {
    const sched = this.evaluateRequestSchedule(args);
    const { effectiveExpireAt, defaultAt } = sched;
    const existingWait = this.d.requestWait.get(args.sessionKey, args.turnKey, args.requestId);
    if (existingWait && existingWait.state !== 'open' && existingWait.state !== 'reminded') {
      return { delivered: false };
    }
    if (!args.inTerminal && effectiveExpireAt !== undefined && args.now >= effectiveExpireAt) {
      return { delivered: false };
    }
    if (!args.inTerminal && defaultAt !== undefined && args.now >= defaultAt) {
      return { delivered: false };
    }

    const executedSet = new Set(existingWait?.executedSteps ?? []);
    const priorStage = existingWait?.reminderStage ?? args.reminderStage;
    const remaining = this.filterRemainingSteps(sched.steps, executedSet, priorStage);
    const overdue = remaining.filter((s) => args.waitingSince + s.afterMs <= args.now);
    if (overdue.length === 0) return { delivered: false };

    // Group overdue steps by destination: deliver ONLY the latest overdue step per destination,
    // and mark all earlier overdue steps for that destination skipped in `executed_steps_json`.
    const byDest = new Map<string, ScheduledWaitStep[]>();
    for (const s of overdue) {
      let group = byDest.get(s.destKey);
      if (!group) {
        group = [];
        byDest.set(s.destKey, group);
      }
      group.push(s);
    }

    const executedStepKeys: string[] = this.legacyFallbackExecutedKeys(sched.steps, executedSet, priorStage);
    const channelStepsToDeliver: RuleChannelRequestStep[] = [];
    const agentObserveStepsToDeliver: IoRulePlannedStep[] = [];
    for (const group of byDest.values()) {
      // Never let a `session` rule step displace a non-session (owner/config/legacy) step during overdue catch-up (IR-6).
      group.sort((a, b) => {
        const aSess = a.planned?.ruleSource === 'session' ? 1 : 0;
        const bSess = b.planned?.ruleSource === 'session' ? 1 : 0;
        if (aSess !== bSess) return bSess - aSess;
        return a.afterMs !== b.afterMs ? a.afterMs - b.afterMs : a.stepIndex - b.stepIndex;
      });
      for (const item of group) executedStepKeys.push(item.execKey);
      const latest = group[group.length - 1]!;
      const p = latest.kind === 'channel' ? latest.planned : undefined;
      if (p && p.target.kind === 'channel') {
        const target = p.target;
        channelStepsToDeliver.push({
          ruleId: p.legacyRouteId ?? p.ruleId,
          canonicalRuleId: p.ruleId,
          stepIndex: p.stepIndex,
          stepKey: p.stepKey,
          afterMs: p.afterMs,
          target,
          ...(p.standing !== undefined ? { standing: p.standing } : {}),
          ...(latest.label !== undefined ? { label: latest.label } : {}),
          isLegacy: p.ruleSource === 'legacy',
          ...(p.legacyReminderIndex !== undefined ? { legacyReminderIndex: p.legacyReminderIndex } : {}),
          ...(p.legacyForceReminderStage ? { legacyForceReminderStage: true } : {}),
        });
      } else if (latest.kind === 'agent_observe' && latest.planned && latest.planned.target.kind === 'agent') {
        agentObserveStepsToDeliver.push(latest.planned);
      }
    }

    const isTimedStep = overdue.some((s) => s.afterMs > 0);
    let nextReminderStage: number | undefined;
    if (isTimedStep) {
      const legacyIdxs = overdue.map((s) => s.legacyReminderIndex).filter((n): n is number => n !== undefined);
      nextReminderStage = legacyIdxs.length > 0 ? Math.max(priorStage, ...legacyIdxs) : priorStage + 1;
    }

    const afterExecSet = new Set(executedSet);
    for (const k of executedStepKeys) afterExecSet.add(k);
    const afterStage = nextReminderStage ?? priorStage;
    const postRemaining = this.filterRemainingSteps(sched.steps, afterExecSet, afterStage);
    const postFuture = this.findEarliestFuture(postRemaining, args.waitingSince, afterStage, defaultAt, effectiveExpireAt);

    const res = this.d.feedDeliverer.deliverRuleRequestSteps({
      sessionKey: args.sessionKey,
      ...(args.turnId !== undefined ? { turnId: args.turnId } : {}),
      turnKey: args.turnKey,
      request: { ...args.request, resolver: args.resolver },
      openedAt: args.openedAt,
      waitingSince: args.waitingSince,
      now: args.now,
      riskLevel: args.riskLevel,
      steps: channelStepsToDeliver,
      executedStepKeys,
      isTimedStep,
      ...(nextReminderStage !== undefined ? { nextReminderStage } : {}),
      ...(postFuture?.nextAction !== undefined ? { nextAction: postFuture.nextAction } : {}),
      ...(postFuture?.nextActionAt !== undefined ? { nextActionAt: postFuture.nextActionAt } : {}),
      ...(defaultAt !== undefined ? { defaultAt } : {}),
      ...(effectiveExpireAt !== undefined ? { expiresAt: effectiveExpireAt } : {}),
      ...(args.screen ? { screen: true } : {}),
    });

    if (!res.committed) return { delivered: false };

    if (agentObserveStepsToDeliver.length > 0 && this.d.enqueueRuleItem) {
      const hasSecret = args.request.questions?.some((q) => q.secret === true) === true;
      const observeBody = this.buildAgentObserveRequestBody(
        args.sessionKey,
        args.turnId,
        args.request,
        args.riskLevel,
        hasSecret,
        false,
      );
      const safeTitle = hasSecret ? '[redacted secret question]' : args.request.title;
      const hop = this.d.turnHopOfSession?.(args.sessionKey) ?? 0;
      for (const step of agentObserveStepsToDeliver) {
        if (step.target.kind !== 'agent') continue;
        const targetKey = agentTargetKey(step.target);
        if (this.d.checkDelegateSession?.(targetKey, 'observe') !== undefined) continue;
        const hashPart = sha256Hex(`${args.sessionKey}/${args.turnKey}/${args.requestId}`).slice(0, 20);
        const inputId = `rule:obs:${step.ruleId}:${step.stepIndex}:${hashPart}`;
        this.d.enqueueRuleItem({
          target: targetKey,
          expect: 'none',
          from: `rule:${step.ruleId}`,
          summary: `[observe:${step.ruleId}] ${args.sessionKey} opened ${args.request.kind}: ${safeTitle}`,
          body: observeBody,
          requestId: args.requestId,
          clientId: inputId,
          hop,
          meta: {
            ruleId: step.ruleId,
            stepIndex: step.stepIndex,
            inputId,
            standing: 'observe',
          },
        });
      }
    }

    const updated = this.d.requestWait.get(args.sessionKey, args.turnKey, args.requestId);
    return {
      delivered: true,
      ...(updated
        ? {
            state: updated.state,
            reminderStage: updated.reminderStage,
            remindedAt: updated.remindedAt,
          }
        : {}),
      ...(postFuture?.nextAction !== undefined ? { nextAction: postFuture.nextAction } : {}),
      ...(postFuture?.nextActionAt !== undefined ? { nextActionAt: postFuture.nextActionAt } : {}),
      ...(postFuture?.nextReminderIndex !== undefined ? { nextReminderIndex: postFuture.nextReminderIndex } : {}),
    };
  }

  /**
   * Headless black-hole guard (§1.3): returns `true` ONLY when at least one non-default active rule
   * (`source !== 'default'`) provides a reachable running `channel` `answer` step before effective
   * expiry, an eligible `agent` `answer` step, OR an explicitly operator-authored (`config` | `runtime`)
   * `inbox` `answer` rule (at any priority, even when collapsed behind `default:request-lifecycle`).
   * Built-in `default:request-lifecycle` (`source: 'default'`) NEVER triggers headless upgrades.
   */
  allowsHeadlessUpgrade(req: BodyOf<'request.opened'>, ctx: TurnContext): boolean {
    const now = this.now();
    const activeRules = this.d.store.getPlanningRules({ includeAll: false, now });
    const hostBindings = this.d.hostBindings?.();
    const agent = this.d.agentOfSession(ctx.sessionKey);
    const bindingId = this.d.bindingOfSession(ctx.sessionKey, ctx);
    const hasSecretQuestion = req.questions?.some((q) => q.secret === true) === true;
    const effectiveExpireCapMs =
      req.expiresAt !== undefined && Number.isFinite(req.expiresAt) ? Math.max(0, req.expiresAt - now) : undefined;
    const declaredDefaults = validateDeclaredDefaults(req);
    const watched = this.sessionWatchedOf(ctx.sessionKey);
    const hasWaiter = this.sessionHasWaiterOf(ctx.sessionKey);

    // Do NOT pass `callerWaiting` here: a live waiting caller suppresses owner paging while
    // connected, but does NOT negate owner reachability (and if the caller disconnects,
    // `rearmPendingRequests()` falls back to these owner rules).
    const { plan } = planIoEvent(
      activeRules,
      {
        event: requestEventForKind(req.kind),
        sessionKey: ctx.sessionKey,
        ...(agent !== undefined ? { agent } : {}),
        ...(bindingId !== undefined ? { bindingId } : {}),
        ...(watched !== undefined ? { watched } : {}),
        hasWaiter,
        requestKind: req.kind,
        riskLevel: classifyRequestRisk(req),
        hasSecretQuestion,
        hasDeclaredDefaults: declaredDefaults !== undefined,
        ...(ctx.delegationChain && ctx.delegationChain.length > 0 ? { delegationChain: [...ctx.delegationChain] } : {}),
        isOwner: true,
      },
      {
        now,
        maxDelegationDepth: this.d.maxDelegationDepth?.() ?? DEFAULT_MAX_DELEGATION_DEPTH,
        ...(this.d.checkDelegateSession ? { checkDelegateSession: this.d.checkDelegateSession } : {}),
      ...(this.d.resolveRole ? { resolveRole: this.d.resolveRole } : {}),
        ...(this.d.resolveRole ? { resolveRole: this.d.resolveRole } : {}),
        ...(this.d.hasPendingAgentPath ? { hasPendingAgentPath: this.d.hasPendingAgentPath } : {}),
        isChannelReachable: this.d.isChannelReachable,
        ...(req.requireHuman === true ? { requireHuman: true } : {}),
        ...(effectiveExpireCapMs !== undefined ? { effectiveExpireCapMs } : {}),
        ...(hostBindings && hostBindings.length > 0 ? { hostBindings } : {}),
      },
    );

    return plan.allowsHeadlessUpgrade;
  }

  private resolveNoticeUpstream(args: {
    sessionKey?: string;
    category: FeedDeliveryCategory;
    noticeCode?: string;
    fromWait?: boolean;
    upstream?: IoNoticeUpstream;
  }): IoNoticeUpstream {
    if (args.upstream !== undefined) return args.upstream;
    if (args.fromWait === true) return { kind: 'owner', basis: 'wait' };
    if (args.category === 'letter' || args.noticeCode === 'tell' || args.noticeCode === 'mail') {
      return { kind: 'owner', basis: 'letter' };
    }
    if (
      args.noticeCode === 'request.expired_parked' ||
      args.noticeCode === 'request.default_assumed' ||
      args.noticeCode === 'request.answered_by_agent'
    ) {
      return { kind: 'owner', basis: 'request' };
    }
    if (
      args.noticeCode === 'delivery_uncertain' ||
      args.noticeCode === 'schedule.undeliverable' ||
      args.noticeCode === 'timer.undeliverable' ||
      args.noticeCode === 'timer.self_wake_limit' ||
      args.noticeCode?.startsWith('listen.consent.')
    ) {
      return { kind: 'owner', basis: 'system' };
    }
    if (args.sessionKey && this.d.resolveSessionUpstream) {
      return this.d.resolveSessionUpstream(args.sessionKey);
    }
    return { kind: 'owner', basis: 'system' };
  }

  /**
   * Evaluate all active IO rules for a session or system notice in one pass, returning the
   * resolved upstream, matched rules, inbox/agent/channel steps, and skipped steps.
   */
  planNotice(args: {
    category: FeedDeliveryCategory;
    sessionKey?: string;
    noticeCode?: string;
    /** A letter's kind (`problem`), matched by `when.kinds`. */
    letterKind?: LetterKind;
    critical?: boolean;
    durationMs?: number;
    fromWait?: boolean;
    upstream?: IoNoticeUpstream;
    /** A `machine` event's machine, the state it went into, and the sessions it concerns (`affected` targets). */
    machine?: string;
    machineState?: MachineStateKind;
    affected?: readonly string[];
  }): {
    upstream: IoNoticeUpstream;
    matched: IoRuleTestMatch[];
    plan: IoRuleExecutionPlan;
    channelSteps: RuleChannelNoticeStep[];
  } {
    const now = this.now();
    const activeRules = this.d.store.getPlanningRules({ includeAll: false, now });
    const hostBindings = this.d.hostBindings?.();
    const ruleById = this.buildRuleLookup(activeRules, hostBindings);
    const sessionKey = args.sessionKey ?? '';
    const agent = sessionKey ? this.d.agentOfSession(sessionKey) : undefined;
    const bindingId = sessionKey ? this.d.bindingOfSession(sessionKey) : undefined;
    const watched = args.fromWait === true ? true : this.sessionWatchedOf(sessionKey);
    const hasWaiter = this.sessionHasWaiterOf(sessionKey);
    const callerWaiting = args.fromWait !== true && args.category !== 'letter' && this.sessionCallerWaitingOf(sessionKey);
    const upstream = this.resolveNoticeUpstream(args);
    const ownerEligible =
      upstream.kind === 'owner'
        ? true
        : upstream.kind === 'none' && upstream.reason === 'non_owner_starter'
          ? false
          : sessionKey && this.d.isSessionOwnerEligible
            ? (this.d.isSessionOwnerEligible(sessionKey) ?? true)
            : true;

    const { matched, plan } = planIoEvent(
      activeRules,
      {
        event: args.category,
        ...(sessionKey ? { sessionKey } : {}),
        ...(agent !== undefined ? { agent } : {}),
        ...(bindingId !== undefined ? { bindingId } : {}),
        ...(watched !== undefined ? { watched } : {}),
        hasWaiter,
        ...(callerWaiting ? { callerWaiting: true } : {}),
        upstream,
        ...(args.durationMs !== undefined ? { durationMs: args.durationMs } : {}),
        ...(args.letterKind !== undefined ? { letterKind: args.letterKind } : {}),
        ...(args.machine !== undefined ? { machine: args.machine } : {}),
        ...(args.machineState !== undefined ? { machineState: args.machineState } : {}),
        ...(args.affected !== undefined ? { affected: [...args.affected] } : {}),
        isOwner: ownerEligible,
      },
      {
        now,
        ...(args.noticeCode !== undefined ? { noticeCode: args.noticeCode } : {}),
        ...(args.critical !== undefined ? { isCriticalNotice: args.critical } : {}),
        ...(this.d.checkDelegateSession ? { checkDelegateSession: this.d.checkDelegateSession } : {}),
      ...(this.d.resolveRole ? { resolveRole: this.d.resolveRole } : {}),
        ...(this.d.resolveRole ? { resolveRole: this.d.resolveRole } : {}),
        isChannelReachable: this.d.isChannelReachable,
        ...(hostBindings && hostBindings.length > 0 ? { hostBindings } : {}),
      },
    );

    const isUnsolicitedTurnCompleted = args.noticeCode === 'turn.completed' && args.fromWait !== true;
    const turnNoticeAfterMs = this.d.turnNoticeAfterMs?.() ?? 0;
    const channelSteps: RuleChannelNoticeStep[] = [];
    for (const step of plan.channelSteps) {
      if (step.target.kind !== 'channel') continue;
      if (isUnsolicitedTurnCompleted && turnNoticeAfterMs <= 0 && step.ruleSource === 'legacy') continue;
      const rule = ruleById.get(step.ruleId);
      channelSteps.push({
        ruleId: step.legacyRouteId ?? step.ruleId,
        target: step.target,
        ...(rule?.label !== undefined ? { label: rule.label } : {}),
        ...(step.burst !== undefined ? { burst: step.burst } : {}),
      });
    }

    return { upstream, matched, plan, channelSteps };
  }

  /**
   * Evaluate `finished` rules for a live completed turn (`Gateway.maybeWriteTurnFeedNotice`, §1.3).
   * Distinguishes inbox-writing rules (`waits.turnNoticeAfterMs > 0` or matching rule with an `inbox` step)
   * from channel-only or agent-only `finished` rules.
   */
  planFinishedTurn(args: {
    sessionKey: string;
    durationMs: number;
    ctx?: TurnContext;
    upstream?: IoNoticeUpstream;
  }): { writeInbox: boolean; hasChannelDelivery: boolean; hasAgentObserve: boolean; plan: IoRuleExecutionPlan; upstream: IoNoticeUpstream; matched: IoRuleTestMatch[] } {
    const { plan, matched, upstream, channelSteps } = this.planNotice({
      category: 'finished',
      sessionKey: args.sessionKey,
      noticeCode: 'turn.completed',
      durationMs: args.durationMs,
      ...(args.upstream !== undefined ? { upstream: args.upstream } : {}),
    });

    return {
      writeInbox: plan.inbox,
      hasChannelDelivery: channelSteps.length > 0,
      hasAgentObserve: plan.agentObserveSteps.length > 0,
      plan,
      upstream,
      matched,
    };
  }

  /**
   * Plan immediate channel delivery targets for an owner `WaitNotice` (`failed`, `finished`,
   * `letter`, `stalled`, `notice`, and critical recovery notices including `request.expired_parked`,
   * `request.default_assumed`, `request.answered_by_agent`, `delivery_uncertain`, `turn_cut`).
   */
  planNoticeSteps(args: {
    notice: WaitNotice;
    category: FeedDeliveryCategory;
    sessionKey: string;
    critical: boolean;
    durationMs?: number;
    upstream?: IoNoticeUpstream;
  }): RuleChannelNoticeStep[] {
    const now = this.now();
    const activeRules = this.d.store.getPlanningRules({ includeAll: false, now });
    const agent = args.sessionKey ? this.d.agentOfSession(args.sessionKey) : undefined;
    const bindingId = args.sessionKey ? this.d.bindingOfSession(args.sessionKey) : undefined;
    // Final notices from one-shot/completing waits (`--until turn`, `--for`, `--until end`) arrive
    // after `WaitRegistry.deliver()` transitions the wait to `'done'`; treat `notice.wait !== null`
    // as watched so `when: { watched: true }` matches them reliably.
    const watched = args.notice.wait !== null ? true : this.sessionWatchedOf(args.sessionKey);
    const hasWaiter = this.sessionHasWaiterOf(args.sessionKey);
    const noticeCode = args.notice.block.event === 'notice' ? args.notice.block.code : undefined;

    // Request lifecycle recovery notices (`request.expired_parked`, `request.default_assumed`,
    // `request.answered_by_agent`) match any active rule listening to `'notice'`, `'request'`,
    // or the request's category (`'approval'` | `'question'`), delivering immediately to each
    // unique channel destination (even if the request rule's channel step had `after > 0`).
    if (args.category === 'approval' || args.category === 'question') {
      if (args.notice.wait === null && this.sessionCallerWaitingOf(args.sessionKey)) {
        return [];
      }
      const ownerEligible = args.sessionKey ? this.d.isSessionOwnerEligible?.(args.sessionKey) !== false : true;
      const allowedSessionChannels = collectOwnerChannelDestinations(activeRules, now);
      const seenDest = new Set<string>();
      const out: RuleChannelNoticeStep[] = [];
      for (const rule of activeRules) {
        if (!rule.enabled || rule.revokedAt !== undefined) continue;
        if (rule.expiresAt !== undefined && rule.expiresAt <= now) continue;
        if (!ownerEligible && rule.source !== 'default') continue;
        const matchesEvent =
          rule.on.includes('request') ||
          rule.on.includes(args.category) ||
          (args.critical && rule.on.includes('notice'));
        if (!matchesEvent) continue;
        const w = rule.when;
        const noticeReqKind = args.notice.block.event === 'notice' ? args.notice.block.requestKind : undefined;
        if (w) {
          if (w.sessions !== undefined && !matchSessionPatternSimple(w.sessions, args.sessionKey || undefined)) continue;
          if (w.agents !== undefined && (!agent || !w.agents.includes(agent))) continue;
          if (w.bindings !== undefined && (!bindingId || !w.bindings.includes(bindingId))) continue;
          if (w.watched !== undefined && Boolean(watched) !== w.watched) continue;
          if (w.hasWaiter !== undefined && Boolean(hasWaiter) !== w.hasWaiter) continue;
          const reqKinds = w.kinds !== undefined ? requestKindsOf(w.kinds) : [];
          if (reqKinds.length > 0 && noticeReqKind !== undefined && !reqKinds.includes(noticeReqKind)) continue;
        }
        const targets: Array<Extract<IoRuleTarget, { kind: 'channel' }>> = [];
        if (rule.legacyFeedChannelTarget) {
          targets.push(rule.legacyFeedChannelTarget);
        } else {
          for (const st of rule.steps) {
            if (st.target.kind === 'channel') targets.push(st.target);
          }
        }
        for (const t of targets) {
          const dk = channelDestinationKey(t);
          if (rule.source === 'session' && !allowedSessionChannels.has(dk)) continue;
          if (seenDest.has(dk)) continue;
          seenDest.add(dk);
          out.push({
            ruleId: rule.legacyRouteId ?? rule.id,
            target: t,
            ...(rule.label !== undefined ? { label: rule.label } : {}),
          });
        }
      }
      return out;
    }

    const letterKind = args.notice.block.event === 'notice' ? args.notice.block.letterKind : undefined;
    // A machine's notice says the state it went into in its code (`machine.maintenance`, `machine.ready`).
    const machineState = args.category === 'machine' && noticeCode !== undefined ? machineStateOfCode(noticeCode) : undefined;
    const { channelSteps } = this.planNotice({
      category: args.category,
      sessionKey: args.sessionKey,
      ...(noticeCode !== undefined ? { noticeCode } : {}),
      ...(letterKind !== undefined ? { letterKind } : {}),
      ...(machineState !== undefined ? { machineState } : {}),
      critical: args.critical,
      ...(args.durationMs !== undefined ? { durationMs: args.durationMs } : {}),
      ...(args.notice.wait !== null ? { fromWait: true } : {}),
      ...(args.upstream !== undefined ? { upstream: args.upstream } : {}),
    });
    return channelSteps;
  }

  /* ── Part C: Agent Target Execution, Single-Request Grants, Audit & Overturn ── */

  private maxDepth(): number {
    const raw = this.d.maxDelegationDepth?.();
    return raw !== undefined && Number.isInteger(raw) && raw >= 1 && raw <= 6 ? raw : DEFAULT_MAX_DELEGATION_DEPTH;
  }

  private grantKeyOf(sessionKey: string, turnKey: string, requestId: string): string {
    return `${sessionKey}\0${turnKey}\0${requestId}`;
  }

  /**
   * Evaluate active IO rules for an owner-eligible request (`policy.resolve`) and return an
   * `AgentResolver` passive marker when an eligible `agent` `answer` step matches (§1.3, §3.1, §4).
   */
  matchAgentAnswer(
    req: BodyOf<'request.opened'>,
    ctx: TurnContext,
    fallbackHuman?: HumanResolver,
  ): AgentResolver | undefined {
    if (this.stopped) return undefined;
    if (req.kind === 'permissions') return undefined;
    if (req.questions?.some((q) => q.secret === true)) return undefined;
    const risk = classifyRequestRisk(req);
    if (risk === 'high') return undefined;

    const now = this.now();
    if (req.expiresAt !== undefined && Number.isFinite(req.expiresAt) && req.expiresAt <= now) {
      return undefined;
    }

    const activeRules = this.d.store.getPlanningRules({ includeAll: false, now });
    const hostBindings = this.d.hostBindings?.();
    const agent = this.d.agentOfSession(ctx.sessionKey);
    const bindingId = this.d.bindingOfSession(ctx.sessionKey, ctx);
    const effectiveExpireCapMs =
      req.expiresAt !== undefined && Number.isFinite(req.expiresAt) ? Math.max(0, req.expiresAt - now) : undefined;
    const watched = this.sessionWatchedOf(ctx.sessionKey);
    const hasWaiter = this.sessionHasWaiterOf(ctx.sessionKey);
    const callerWaiting = this.sessionCallerWaitingOf(ctx.sessionKey);
    // The agent above the session: `default:request-lifecycle` asks it first.
    const upstream = answeringUpstream(this.d, ctx.sessionKey);
    let unavailable: RequestPassUp | undefined;

    const { plan } = planIoEvent(
      activeRules,
      {
        event: requestEventForKind(req.kind),
        sessionKey: ctx.sessionKey,
        ...(upstream !== undefined ? { upstream } : {}),
        ...(agent !== undefined ? { agent } : {}),
        ...(bindingId !== undefined ? { bindingId } : {}),
        ...(watched !== undefined ? { watched } : {}),
        hasWaiter,
        ...(callerWaiting ? { callerWaiting: true } : {}),
        requestKind: req.kind,
        riskLevel: risk,
        hasSecretQuestion: false,
        ...(ctx.delegationChain && ctx.delegationChain.length > 0 ? { delegationChain: [...ctx.delegationChain] } : {}),
        isOwner: true,
      },
      {
        now,
        maxDelegationDepth: this.maxDepth(),
        checkDelegateSession: (key, standing) => {
          const issue = this.d.checkDelegateSession?.(key, standing);
          // The default upstream step deliberately omits skips in rules.test.
          // Keep its actual unavailability for the person receiving this request.
          if (standing === 'answer' && issue && !unavailable) {
            unavailable = { at: now, by: key, reason: issue.code, note: sanitizeNote(issue.reason) };
          }
          return issue;
        },
        ...(this.d.resolveRole ? { resolveRole: this.d.resolveRole } : {}),
        ...(this.d.hasPendingAgentPath ? { hasPendingAgentPath: this.d.hasPendingAgentPath } : {}),
        isChannelReachable: this.d.isChannelReachable,
        ...(effectiveExpireCapMs !== undefined ? { effectiveExpireCapMs } : {}),
        ...(hostBindings && hostBindings.length > 0 ? { hostBindings } : {}),
      },
    );

    if (plan.agentAnswerSteps.length === 0) {
      const skipped = plan.skipped.find((s) => s.standing === 'answer' &&
        (s.code === 'delegate_unavailable' || s.code === 'no_role_holder' || s.code === 'delegate_ineligible'));
      if (skipped?.target.kind === 'agent') {
        unavailable = { at: now, by: this.agentKey(skipped.target), reason: skipped.code, note: sanitizeNote(skipped.reason) };
      }
      if (unavailable) this.skippedAnswers.set(req, unavailable);
      if (plan.escalationNotice) {
        this.d.appendNotice?.(
          ctx.sessionKey,
          'request_appointed_escalated',
          `${plan.escalationNotice.code}: ${plan.escalationNotice.detail}`,
          ctx.turnId || undefined,
        );
      }
      return undefined;
    }

    const first = plan.agentAnswerSteps[0]!;
    if (first.target.kind !== 'agent') return undefined;
    const ruleById = this.buildRuleLookup(activeRules, hostBindings);
    const rule = ruleById.get(first.ruleId);
    if (!rule) return undefined;

    const effectiveChain: string[] = [];
    const seen = new Set<string>();
    for (const sk of [...(ctx.delegationChain ?? []), ctx.sessionKey]) {
      if (sk && !seen.has(sk)) {
        seen.add(sk);
        effectiveChain.push(sk);
      }
    }

    const allowedKinds = effectiveKindsForRule(rule);
    if (allowedKinds.length === 0) return undefined;
    const maxRisk: 'low' | 'medium' = rule.when?.maxRisk === 'medium' ? 'medium' : 'low';
    const timeoutMs = first.timeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS;
    const appointmentId = rule.legacyAppointmentId ?? rule.id;

    return {
      kind: 'agent',
      sessionKey: this.agentKey(first.target),
      appointedBy: rule.createdBy,
      appointmentId,
      ruleId: rule.id,
      stepIndex: first.stepIndex,
      timeoutMs,
      kinds: allowedKinds,
      maxRisk,
      chain: effectiveChain,
      ...(fallbackHuman ? { escalate: fallbackHuman } : {}),
    };
  }

  /**
   * Called by `Gateway` when a non-internal `request.opened` event commits to the session log.
   * Starts agent-answer execution if `req.resolver?.kind === 'agent'`, and dispatches any
   * immediate (`after: 0s`) `agent` `observe` steps for owner-eligible requests (deduped via `clientId`).
   */
  onRequestOpened(
    sessionKey: string,
    req: BodyOf<'request.opened'>,
    meta: { openedAt: number; turnId?: string },
  ): void {
    if (this.stopped) return;
    const resolver = req.resolver;
    if (!resolver) return;

    const turnKey = requestTurnKey(meta.turnId, meta.openedAt);

    if (resolver.kind === 'agent') {
      this.startAgentAnswerStep(sessionKey, meta.turnId, turnKey, meta.openedAt, req, resolver);
      this.dispatchAgentObserveForRequest(sessionKey, meta.turnId, turnKey, req, true);
      return;
    }

    if (this.isRequestOwnerEligible(sessionKey, resolver)) {
      this.dispatchAgentObserveForRequest(sessionKey, meta.turnId, turnKey, req, false);
    }
  }

  /**
   * Called by `Gateway` when `request.resolved` commits: immediately revokes any active agent
   * grant (e.g. on owner preemption, harness cancel, or turn end), stops its watcher & timer,
   * drops any pending listen item, withdraws unstarted queued input via `lane.take`, and settles `DispatchStore`.
   */
  onRequestResolved(sessionKey: string, body: BodyOf<'request.resolved'>, _ts: number, turnId?: string): void {
    const matches: ActiveAgentGrant[] = [];
    for (const grant of this.activeGrants.values()) {
      if (grant.askingSessionKey !== sessionKey || grant.requestId !== body.requestId) continue;
      if (turnId !== undefined && grant.turnId !== undefined && grant.turnId !== turnId) continue;
      matches.push(grant);
    }
    for (const grant of matches) {
      if (grant.settled) continue;
      grant.settled = true;
      this.cleanupGrantTracking(grant);
      const isAgentBy = typeof body.by === 'object' && body.by.kind === 'agent';
      if (isAgentBy) {
        if (!grant.dispatchSettled && grant.dispatchId) {
          grant.dispatchSettled = true;
          this.d.dispatches?.settleById(grant.dispatchId, 'completed', { status: 'completed' });
        }
        if (grant.listenItemId) {
          this.d.dropPendingListenItem?.(grant.listenItemId);
        }
      } else {
        this.stepPriorNotes.delete(grant.grantKey);
        this.d.requestWait.clearPendingAgentGrant(grant.askingSessionKey, grant.turnKey, grant.requestId);
        if (!grant.dispatchSettled && grant.dispatchId) {
          grant.dispatchSettled = true;
          this.d.dispatches?.settleById(grant.dispatchId, 'cancelled', {
            status: 'interrupted',
            error: body.reason ?? 'preempted',
          });
        }
        if (grant.listenItemId) {
          this.d.dropPendingListenItem?.(grant.listenItemId);
        }
        if (grant.reviewTurnId === undefined) {
          void this.d.withdrawQueuedInput?.(grant.targetSessionKey, grant.inputId).catch(() => undefined);
        }
      }
    }
  }

  /** Whether `inputId` still belongs to an active, unsettled `standing: 'answer'` grant. */
  isGrantInputActive(inputId: string, target?: string): boolean {
    const grant = this.activeGrantsByInputId.get(inputId);
    return grant !== undefined && !grant.settled && this.now() < grant.deadlineAt &&
      (target === undefined || grant.targetSessionKey === target);
  }

  /**
   * Called by `Gateway.deliverRuleSystemInput` when a direct `standing: 'answer'` rule delivery
   * fails terminally (`dead`, e.g. target session ended or unavailable). Immediately passes on.
   */
  onRuleItemDeliveryFailed(inputId: string, reason: string): void {
    const grant = this.activeGrantsByInputId.get(inputId);
    if (!grant || grant.settled || grant.settling) return;
    void this.passOnGrant(grant, {
      reason: 'delegate_unavailable',
      note: `Delegate session ${grant.targetSessionKey} could not receive review input (${reason}).`,
      dispatchState: 'failed',
      dispatchError: reason,
    }).catch(() => undefined);
  }

  /**
   * Called by `Gateway.rulesRemove` / `appointmentsRemove` when a rule is revoked:
   * immediately revokes any active `pending_agent` grants backed by `ruleId`, withdraws unstarted
   * queued inputs, settles dispatches, and escalates to human (`reason: 'rule_revoked'`).
   */
  async onRuleRemoved(ruleId: string): Promise<number> {
    const affected: ActiveAgentGrant[] = [];
    for (const grant of this.activeGrants.values()) {
      if (grant.settled) continue;
      if (grant.ruleId === ruleId || grant.appointmentId === ruleId) {
        affected.push(grant);
      }
    }
    let count = 0;
    for (const grant of affected) {
      count++;
      await this.passOnGrant(grant, {
        reason: 'rule_revoked',
        note: `Rule ${ruleId} was removed; escalated to human.`,
        dispatchState: 'cancelled',
        dispatchError: 'rule_revoked',
      });
    }
    return count;
  }

  /**
   * Transition every active `pending_agent` request cleanly to human waiting (`host_handover` or
   * `host_restarted`), revoking grants, withdrawing unstarted queued inputs, settling dispatches,
   * and calling `lane.reopenRequest` before lane drain (`TS-7`).
   */
  async passOnAllPendingAgent(reason: 'host_handover' | 'host_restarted' = 'host_handover'): Promise<string[]> {
    const escalated: string[] = [];
    const seen = new Set<string>();
    const note =
      reason === 'host_handover'
        ? 'Host handover in progress; escalated to human.'
        : 'Host restarted while appointed agent review was pending.';

    await restoreEachAsync(
      [...this.activeGrants.values()],
      async (grant) => {
        if (grant.settled) return;
        seen.add(`${grant.askingSessionKey}\0${grant.requestId}`);
        await this.passOnGrant(grant, {
          reason,
          note,
          dispatchState: 'cancelled',
          dispatchError: reason,
        });
        escalated.push(grant.requestId);
      },
      {
        kind: 'request',
        keyOf: (g) => `${g.askingSessionKey}:${g.requestId}`,
        sessionKeyOf: (g) => g.askingSessionKey,
        log: (l, m) => this.d.log?.(l, m),
      },
    );

    // Also handle any live lane `pending_agent` requests without an in-memory grant (e.g. post-restart hydration).
    await restoreEachAsync(
      this.d.listPendingAgentRequests?.() ?? [],
      async ({ sessionKey, req }) => {
        const k = `${sessionKey}\0${req.requestId}`;
        if (seen.has(k) || req.resolver.kind !== 'agent') return;
        // RS-7: on restart recovery, unconfirmed hydrated requests on adopting harnesses MUST wait for
        // harness confirmation (`Lane.onEvent` escalates them to human once confirmed).
        if (reason === 'host_restarted' && req.confirmed === false) return;
        seen.add(k);
        const now = this.now();
        const passUp: RequestPassUp = {
          by: req.resolver.sessionKey,
          at: now,
          reason,
          note,
        };
        this.d.requestWait.clearPendingAgentGrant(sessionKey, req.turnKey, req.requestId, { reason, note });
        const human = await this.resolveHumanFallback(sessionKey, req.body, req.turnId, req.resolver.escalate);
        const reopened = await this.d.reopenRequest?.(sessionKey, req.requestId, human, {
          expectedTurnKey: req.turnKey,
          expectedAgent: req.resolver.sessionKey,
          passUp,
          waitingSince: now,
          notice: {
            code: 'request_appointed_escalated',
            message: `Escalated request "${req.body.title}" from ${passUp.by} (${passUp.reason}): ${note}`,
          },
        });
        if (reopened) escalated.push(req.requestId);
      },
      {
        kind: 'request',
        keyOf: (x) => `${x.sessionKey}:${x.req.requestId}`,
        sessionKeyOf: (x) => x.sessionKey,
        log: (l, m) => this.d.log?.(l, m),
      },
    );
    return escalated;
  }

  /**
   * Clean up lingering `pending_agent` rows on startup (e.g. after crash/`SIGKILL`): clears grant
   * columns (`review_token_hash`, `grant_scope_json`, `agent_deadline_at`) and settles lingering
   * `dispatch_id`s as `cancelled` (`host_restarted`).
   */
  cleanupAfterRestart(): number {
    const stale = this.d.requestWait.listPendingAgent();
    let count = 0;
    restoreEach(
      stale,
      (rec) => {
        const ruleId = parseGrantScope(rec.grantScopeJson)?.ruleId ?? rec.appointmentId;
        if (ruleId && rec.reviewInputId && rec.agentSessionKey) {
          this.d.dropStaleReview?.(rec.agentSessionKey, ruleId, rec.reviewInputId);
        }
        if (rec.reviewTokenHash || rec.grantScopeJson || rec.agentDeadlineAt !== undefined) {
          this.d.requestWait.clearPendingAgentGrant(rec.sessionKey, rec.turnKey, rec.requestId);
          count++;
        }
        if (rec.dispatchId) {
          this.d.dispatches?.settleById(rec.dispatchId, 'cancelled', {
            status: 'interrupted',
            error: 'host_restarted',
          });
        }
      },
      {
        kind: 'request',
        keyOf: (rec) => `${rec.sessionKey}:${rec.requestId}`,
        sessionKeyOf: (rec) => rec.sessionKey,
        log: (l, m) => this.d.log?.(l, m),
      },
    );
    return count;
  }

  /** Stop in-flight agent grants on shutdown without reopening requests (non-handover stop). */
  stop(): void {
    this.stopped = true;
    this.unsubHub?.();
    this.unsubHub = undefined;
    for (const grant of [...this.activeGrants.values()]) {
      if (grant.settled) continue;
      grant.settled = true;
      this.cleanupGrantTracking(grant);
      this.d.requestWait.clearPendingAgentGrant(grant.askingSessionKey, grant.turnKey, grant.requestId);
      this.d.dispatches?.settleById(grant.dispatchId, 'cancelled', {
        status: 'interrupted',
        error: 'host_stopping',
      });
      if (grant.listenItemId) {
        this.d.dropPendingListenItem?.(grant.listenItemId);
      }
      if (grant.reviewTurnId === undefined) {
        void this.d.withdrawQueuedInput?.(grant.targetSessionKey, grant.inputId).catch(() => undefined);
      }
    }
    this.activeGrants.clear();
    this.activeGrantsByInputId.clear();
    this.activeGrantsByTurnKey.clear();
    this.stepPriorNotes.clear();
    this.replyNotes.clear();
  }

  private startAgentAnswerStep(
    askingSessionKey: string,
    turnId: string | undefined,
    turnKey: string,
    openedAt: number,
    req: BodyOf<'request.opened'>,
    resolver: AgentResolver,
  ): void {
    const ruleId = resolver.ruleId ?? resolver.appointmentId;
    const stepIndex = resolver.stepIndex ?? 0;
    const grantKey = this.grantKeyOf(askingSessionKey, turnKey, req.requestId);

    const existing = this.activeGrants.get(grantKey);
    if (existing && !existing.settled) return;
    const pending = this.d.getPendingRequest?.(askingSessionKey, req.requestId);
    if (this.d.getPendingRequest && (!pending || pending.turnKey !== turnKey ||
        pending.resolver.kind !== 'agent' || pending.resolver.sessionKey !== resolver.sessionKey)) return;

    const now = this.now();
    const risk = classifyRequestRisk(req);
    const hasSecret = req.questions?.some((q) => q.secret === true) === true;
    const targetSessionKey = resolver.sessionKey;
    const chain = this.normalizeDelegationChain(resolver.chain, askingSessionKey);
    const maxDepth = this.maxDepth();
    const priorNotes = this.stepPriorNotes.get(grantKey) ?? [];

    const immediateRefusal = (reason: string, note: string, skipFallback = false): void => {
      this.d.requestWait.clearPendingAgentGrant(askingSessionKey, turnKey, req.requestId, { reason, note });
      void Promise.resolve()
        .then(async () => {
          if (this.stopped) return;
          if (!skipFallback) {
            const advanced = await this.tryAdvanceToNextAgentStep({
              askingSessionKey,
              turnId,
              turnKey,
              openedAt,
              req,
              resolver,
              ruleId,
              stepIndex,
              delegationChain: chain,
              priorNotes: [...priorNotes, `${targetSessionKey} (${reason}): ${note}`],
              lastBy: targetSessionKey,
              lastReason: reason,
              lastNote: note,
            });
            if (advanced) return;
          }
          this.stepPriorNotes.delete(grantKey);
          const human = await this.resolveHumanFallback(askingSessionKey, req, turnId, resolver.escalate);
          const combined = this.combinePassUpNotes(priorNotes, note);
          const passUp: RequestPassUp = {
            by: targetSessionKey,
            at: this.now(),
            reason,
            ...(combined ? { note: combined } : {}),
          };
          await this.d.reopenRequest?.(askingSessionKey, req.requestId, human, {
            expectedTurnKey: turnKey,
            expectedAgent: targetSessionKey,
            passUp,
            waitingSince: this.now(),
            notice: {
              code: 'request_appointed_escalated',
              message: `Escalated request "${req.title}" from ${passUp.by} (${passUp.reason})${passUp.note ? `: ${passUp.note}` : ''}`,
            },
          });
        })
        .catch(() => undefined);
    };

    // Enforce all Stage 0 §4 guards server-side before creating any grant.
    if (req.expiresAt !== undefined && Number.isFinite(req.expiresAt) && req.expiresAt <= now) {
      immediateRefusal('request_expired', 'Request already expired before agent delivery.', true);
      return;
    }
    if (risk === 'high' || req.kind === 'permissions' || hasSecret) {
      immediateRefusal('high_risk_human_only', 'High-risk requests are strictly human-only.', true);
      return;
    }
    if (targetSessionKey === askingSessionKey) {
      immediateRefusal('self_resolution_forbidden', 'A session cannot answer its own request.');
      return;
    }
    const delegateCheck = this.d.checkDelegateSession?.(targetSessionKey, 'answer');
    if (delegateCheck) {
      immediateRefusal(delegateCheck.code, delegateCheck.reason);
      return;
    }
    const canDeliver = this.d.canDeliverToAgent?.(targetSessionKey);
    if (canDeliver && !canDeliver.ok) {
      immediateRefusal('delegate_unavailable', `Delegate session ${targetSessionKey} is unavailable (${canDeliver.reason}).`);
      return;
    }
    if (chain.includes(targetSessionKey)) {
      immediateRefusal('delegation_cycle', `Delegation cycle detected (${[...chain, targetSessionKey].join(' -> ')}).`);
      return;
    }
    if (this.d.requestWait.hasPendingAgentPath(targetSessionKey, askingSessionKey)) {
      immediateRefusal('delegation_cycle', `Mutual delegation cycle detected between ${askingSessionKey} and ${targetSessionKey}.`);
      return;
    }
    if (chain.length >= maxDepth) {
      immediateRefusal('delegation_depth_exceeded', `Delegation chain depth ${chain.length} reached limit ${maxDepth}.`);
      return;
    }

    // A replacement holder inherits only the time still left on the original grant.
    const deadlineAt = Math.min(now + resolver.timeoutMs, req.expiresAt ?? Infinity, pending?.agentDeadlineAt ?? Infinity);
    if (deadlineAt <= now) {
      immediateRefusal('agent_timeout', 'Request deadline passed before agent review could start.', true);
      return;
    }

    const rule = this.d.store.findRule(ruleId, { includeAll: false, now });
    const target = rule?.steps[stepIndex]?.target;
    if (!rule) {
      immediateRefusal('rule_revoked', 'The rule is no longer active.', true);
      return;
    }
    if ((target?.kind === 'upstream' && !this.isUpstream(askingSessionKey, targetSessionKey)) ||
        (target?.kind === 'agent' && this.agentKey(target) !== targetSessionKey)) {
      immediateRefusal('role_handover', 'The assigned session no longer holds this request.', true);
      return;
    }
    const hasAnswerMcpTool = this.d.agentTools?.(targetSessionKey)?.includes('answer_request') === true;

    const hashPart = sha256Hex(JSON.stringify([askingSessionKey, turnKey, req.requestId, targetSessionKey])).slice(0, 20);
    const inputId = `rule:${ruleId}:${stepIndex}:${hashPart}`;
    const appointmentId = resolver.appointmentId || rule?.legacyAppointmentId || ruleId;

    const dispatch = this.d.dispatches?.record({
      kind: 'request',
      by: { sessionKey: askingSessionKey, principal: resolver.appointedBy },
      target: { sessionKey: targetSessionKey, label: `review:${req.title}` },
      waiter: { session: askingSessionKey },
    });

    this.d.requestWait.setPendingAgentGrant({
      sessionKey: askingSessionKey,
      turnKey,
      requestId: req.requestId,
      openedAt,
      waitingSince: openedAt,
      riskLevel: risk,
      agentSessionKey: targetSessionKey,
      assignment: target?.kind === 'upstream' ? 'upstream' :
        target?.kind === 'agent' && roleOfAddress(agentTargetKey(target)) !== undefined ? 'role' : 'rule',
      ruleId,
      appointmentId,
      appointedBy: resolver.appointedBy,
      stepIndex,
      agentDeadlineAt: deadlineAt,
      grantScope: {
        ruleId,
        stepIndex,
        kinds: [...resolver.kinds],
        maxRisk: resolver.maxRisk,
      },
      reviewInputId: inputId,
      ...(dispatch ? { dispatchId: dispatch.id } : {}),
      kind: req.kind,
      title: req.title,
    });

    const promptText = this.buildAgentAnswerPrompt({
      askingSessionKey,
      turnId,
      req,
      risk,
      ruleId,
      stepIndex,
      appointmentId,
      appointedBy: resolver.appointedBy,
      allowedKinds: resolver.kinds,
      maxRisk: resolver.maxRisk,
      timeoutMs: Math.max(0, deadlineAt - now),
      deadlineAt,
      hasAnswerMcpTool,
    });

    const grant: ActiveAgentGrant = {
      grantKey,
      askingSessionKey,
      ...(turnId !== undefined ? { turnId } : {}),
      turnKey,
      requestId: req.requestId,
      openedAt,
      request: req,
      resolver,
      ruleId,
      appointmentId,
      stepIndex,
      targetSessionKey,
      target,
      inputId,
      dispatchId: dispatch?.id ?? '',
      deadlineAt,
      delegationChain: chain,
      capturedText: '',
      priorNotes: [...priorNotes],
      settling: false,
      settled: false,
      dispatchSettled: false,
    };

    this.activeGrants.set(grantKey, grant);
    this.activeGrantsByInputId.set(inputId, grant);

    const remainingMs = Math.max(0, deadlineAt - this.now());
    grant.timer = setTimeout(() => {
      if (grant.settled) return;
      const timeoutInfo = {
        reason: 'agent_timeout',
        note: 'Agent step timed out before answering.',
        dispatchState: 'timeout' as const,
        dispatchError: 'agent_timeout',
      };
      if (grant.settling) {
        grant.pendingPassOn = timeoutInfo;
        return;
      }
      void this.passOnGrant(grant, timeoutInfo).catch(() => undefined);
    }, remainingMs);
    grant.timer.unref?.();

    const summary = `[rule:${ruleId}] Request "${req.title}" from ${askingSessionKey} (${req.kind}, ${risk})`;
    const enq = this.d.enqueueRuleItem?.({
      target: targetSessionKey,
      expect: 'reply',
      from: `rule:${ruleId}`,
      summary,
      body: promptText,
      requestId: req.requestId,
      clientId: inputId,
      hop: this.d.turnHopOfSession?.(askingSessionKey) ?? 0,
      meta: {
        ruleId,
        stepIndex,
        inputId,
        delegationChain: chain,
        standing: 'answer',
      },
    });
    if (!enq) {
      void this.passOnGrant(grant, {
        reason: 'agent_turn_failed',
        note: 'Rule delivery manager is not configured.',
        dispatchState: 'failed',
        dispatchError: 'no_listen',
      }).catch(() => undefined);
      return;
    }
    if (!enq.ok) {
      void this.passOnGrant(grant, {
        reason: 'agent_turn_failed',
        note: `Failed to enqueue review item to ${targetSessionKey}: ${enq.message}`,
        dispatchState: 'failed',
        dispatchError: enq.code,
      }).catch(() => undefined);
      return;
    }
    grant.listenItemId = enq.item.id;
  }

  private normalizeDelegationChain(chain: readonly string[] | undefined, askingSessionKey: string): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const sk of [...(chain ?? []), askingSessionKey]) {
      if (sk && !seen.has(sk)) {
        seen.add(sk);
        out.push(sk);
      }
    }
    return out;
  }

  private buildAgentAnswerPrompt(args: {
    askingSessionKey: string;
    turnId?: string;
    req: BodyOf<'request.opened'>;
    risk: RequestRiskLevel;
    ruleId: string;
    stepIndex: number;
    appointmentId: string;
    appointedBy: string;
    allowedKinds: readonly RequestKind[];
    maxRisk: 'low' | 'medium';
    timeoutMs: number;
    deadlineAt: number;
    hasAnswerMcpTool: boolean;
  }): string {
    const req = args.req;
    const askingAgent = this.d.agentOfSession(args.askingSessionKey);
    const place = this.d.sessionPlacement?.(args.askingSessionKey);
    const allowedForAgent = req.allowedDecisions.filter(
      (d) => d === 'allow_once' || d === 'deny' || d === 'answer',
    );
    const header = `[IO Rule Agent Review — rule ${args.ruleId} step ${args.stepIndex}, authorized by ${args.appointedBy}]`;
    const lines: string[] = [
      header,
      `A pending request from another session was routed to you with single-request answer standing. Answer it within scope or pass it on to the owner — if unsure, pass on rather than guessing.`,
      `Asking session: ${args.askingSessionKey}${askingAgent ? ` (agent: ${askingAgent})` : ''}`,
      ...(args.turnId !== undefined ? [`Turn: ${args.turnId}`] : []),
      ...(place?.machine ? [`Machine: ${place.machine}`] : []),
      ...(place?.cwd ? [`Working directory: ${place.cwd}`] : []),
      `Request ID: ${req.requestId}`,
      `Kind: ${req.kind}`,
      `Title: ${req.title}`,
      `Risk level: ${args.risk} (flags: writes=${Boolean(req.risk.writes)}, network=${Boolean(req.risk.network)}, elevated=${Boolean(req.risk.elevated)})`,
      `Allowed decisions: ${allowedForAgent.length > 0 ? allowedForAgent.join(', ') : '(pass-on only)'}`,
      `Grant limits: kinds=[${args.allowedKinds.join(', ')}], maxRisk=${args.maxRisk}, ${formatTimeLimit(args.timeoutMs, args.deadlineAt)} (allow_session and native are forbidden; timeout always passes on)`,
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
        const multi = q.multiSelect ? ' [multi-select]' : '';
        lines.push(`- (${q.id}) ${q.text}${opts}${multi}${def}`);
      }
    }

    lines.push('');
    lines.push('Respond using the ordinary answering command:');
    const turn = args.turnId ? ` --turn ${args.turnId}` : '';
    if (allowedForAgent.includes('allow_once')) {
      lines.push(`  Approve once: aio answer ${args.askingSessionKey} ${req.requestId} --allow${turn} --note "<brief rationale>"`);
    }
    if (allowedForAgent.includes('deny')) {
      lines.push(`  Deny:         aio answer ${args.askingSessionKey} ${req.requestId} --deny "<reason>"${turn} --note "<brief rationale>"`);
    }
    if (allowedForAgent.includes('answer')) {
      lines.push(`  Answer:       aio answer ${args.askingSessionKey} ${req.requestId} --text "<answer>"${turn} --note "<brief rationale>"`);
      lines.push(`                (or --choose <n> for numbered options)`);
    }
    lines.push(`  Pass on:      aio answer ${args.askingSessionKey} ${req.requestId} --pass-on${turn} --note "<what you checked and why the owner is needed>"`);

    if (args.hasAnswerMcpTool) {
      lines.push(
        `Or call the MCP tool \`answer_request\` with { session_key: ${JSON.stringify(args.askingSessionKey)}, request_id: ${JSON.stringify(req.requestId)}, ${args.turnId ? `turn_id: ${JSON.stringify(args.turnId)}, ` : ''}action: "answer" | "pass_on", decision?, note? }.`,
      );
    }

    const full = lines.join('\n');
    return full.length > MAX_RULE_BODY_CHARS ? `${full.slice(0, MAX_RULE_BODY_CHARS - 1)}…` : full;
  }

  private dispatchAgentObserveForRequest(
    askingSessionKey: string,
    turnId: string | undefined,
    turnKey: string,
    req: BodyOf<'request.opened'>,
    isAgentPhase: boolean,
  ): void {
    if (!this.d.enqueueRuleItem) return;
    if (this.sessionCallerWaitingOf(askingSessionKey)) return;
    const now = this.now();
    const activeRules = this.d.store.getPlanningRules({ includeAll: false, now });
    const hostBindings = this.d.hostBindings?.();
    const agent = this.d.agentOfSession(askingSessionKey);
    const bindingId = this.d.bindingOfSession(askingSessionKey);
    const hasSecret = req.questions?.some((q) => q.secret === true) === true;
    const risk = classifyRequestRisk(req);
    const watched = this.sessionWatchedOf(askingSessionKey);
    const hasWaiter = this.sessionHasWaiterOf(askingSessionKey);

    const { plan } = planIoEvent(
      activeRules,
      {
        event: requestEventForKind(req.kind),
        sessionKey: askingSessionKey,
        ...(agent !== undefined ? { agent } : {}),
        ...(bindingId !== undefined ? { bindingId } : {}),
        ...(watched !== undefined ? { watched } : {}),
        hasWaiter,
        requestKind: req.kind,
        riskLevel: risk,
        hasSecretQuestion: hasSecret,
        isOwner: true,
      },
      {
        now,
        ...(this.d.checkDelegateSession ? { checkDelegateSession: this.d.checkDelegateSession } : {}),
      ...(this.d.resolveRole ? { resolveRole: this.d.resolveRole } : {}),
        ...(this.d.resolveRole ? { resolveRole: this.d.resolveRole } : {}),
        isChannelReachable: this.d.isChannelReachable,
        ...(hostBindings && hostBindings.length > 0 ? { hostBindings } : {}),
      },
    );

    const immediateObserve = plan.agentObserveSteps.filter((s) => s.afterMs === 0 && s.target.kind === 'agent');
    if (immediateObserve.length === 0) return;

    const observeBody = this.buildAgentObserveRequestBody(askingSessionKey, turnId, req, risk, hasSecret, isAgentPhase);
    const safeTitle = hasSecret ? '[redacted secret question]' : req.title;
    const hop = this.d.turnHopOfSession?.(askingSessionKey) ?? 0;

    for (const step of immediateObserve) {
      if (step.target.kind !== 'agent') continue;
      const targetKey = agentTargetKey(step.target);
      // Defense-in-depth: skip shared/isolated targets (`RF-16`).
      if (this.d.checkDelegateSession?.(targetKey, 'observe') !== undefined) continue;
      const hashPart = sha256Hex(`${askingSessionKey}/${turnKey}/${req.requestId}`).slice(0, 20);
      const inputId = `rule:obs:${step.ruleId}:${step.stepIndex}:${hashPart}`;
      this.d.enqueueRuleItem({
        target: targetKey,
        expect: 'none',
        from: `rule:${step.ruleId}`,
        summary: `[observe:${step.ruleId}] ${askingSessionKey} opened ${req.kind}: ${safeTitle}`,
        body: observeBody,
        requestId: req.requestId,
        clientId: inputId,
        hop,
        meta: {
          ruleId: step.ruleId,
          stepIndex: step.stepIndex,
          inputId,
          standing: 'observe',
        },
      });
    }
  }

  private buildAgentObserveRequestBody(
    askingSessionKey: string,
    turnId: string | undefined,
    req: BodyOf<'request.opened'>,
    risk: RequestRiskLevel,
    hasSecret: boolean,
    isAgentPhase: boolean,
  ): string {
    const lines: string[] = [
      `[IO Rule Observation — read-only, no answer standing]`,
      `Asking session: ${askingSessionKey}`,
      ...(turnId !== undefined ? [`Turn: ${turnId}`] : []),
      `Request ID: ${req.requestId}`,
      `Kind: ${req.kind}`,
      `Risk level: ${risk}`,
      `Phase: ${isAgentPhase ? 'pending_agent' : 'human_waiting'}`,
      `Title: ${hasSecret ? '[redacted secret question]' : req.title}`,
    ];
    if (hasSecret) {
      lines.push('Details: [redacted secret question]');
    } else if (req.inputPreview) {
      const preview = sanitizeNote(req.inputPreview, MAX_PROMPT_PREVIEW_CHARS);
      if (preview) lines.push(`Details:\n${preview}`);
    }
    if (req.questions?.length) {
      lines.push('Questions:');
      for (const q of req.questions) {
        if (q.secret) {
          lines.push(`- (${q.id}) [redacted secret question]`);
        } else {
          const opts = q.options?.length ? ` [options: ${q.options.map((o) => o.label).join(', ')}]` : '';
          lines.push(`- (${q.id}) ${q.text}${opts}`);
        }
      }
    }
    const full = lines.join('\n');
    return full.length > MAX_RULE_BODY_CHARS ? `${full.slice(0, MAX_RULE_BODY_CHARS - 1)}…` : full;
  }

  /** Dispatch `standing: 'observe'` agent steps for a notice and report per-target outcomes. */
  dispatchAgentObserveForNotice(args: {
    eventId: string;
    category: FeedDeliveryCategory;
    sessionKey: string;
    noticeCode?: string;
    letterKind?: LetterKind;
    text: string;
    durationMs?: number;
    fromWait?: boolean;
    upstream?: IoNoticeUpstream;
    plannedSteps?: readonly IoRulePlannedStep[];
  }): Array<{
    sessionKey: string;
    ruleId: string;
    itemId?: string;
    outcome: 'queued' | 'dropped';
    reason?: string;
  }> {
    const results: Array<{
      sessionKey: string;
      ruleId: string;
      itemId?: string;
      outcome: 'queued' | 'dropped';
      reason?: string;
    }> = [];
    if (this.stopped || !this.d.enqueueRuleItem) return results;
    if (args.category === 'approval' || args.category === 'question') return results;

    const steps =
      args.plannedSteps ??
      this.planNotice({
        category: args.category,
        sessionKey: args.sessionKey,
        ...(args.noticeCode !== undefined ? { noticeCode: args.noticeCode } : {}),
        ...(args.letterKind !== undefined ? { letterKind: args.letterKind } : {}),
        ...(args.durationMs !== undefined ? { durationMs: args.durationMs } : {}),
        ...(args.fromWait !== undefined ? { fromWait: args.fromWait } : {}),
        ...(args.upstream !== undefined ? { upstream: args.upstream } : {}),
      }).plan.agentObserveSteps;

    const hop = args.sessionKey ? (this.d.turnHopOfSession?.(args.sessionKey) ?? 0) : 0;
    for (const step of steps) {
      if (step.target.kind !== 'agent' || step.afterMs > 0) continue;
      const targetKey = agentTargetKey(step.target);
      const check = this.d.checkDelegateSession?.(targetKey, 'observe');
      if (check !== undefined) {
        results.push({ sessionKey: targetKey, ruleId: step.ruleId, outcome: 'dropped', reason: check.code });
        continue;
      }
      const hashPart = sha256Hex(`${args.eventId}/${step.ruleId}/${step.stepIndex}`).slice(0, 20);
      const inputId = `rule:obs:${step.ruleId}:${step.stepIndex}:${hashPart}`;
      const safeText = sanitizeNote(args.text, MAX_RULE_BODY_CHARS) ?? args.category;
      const enq = this.d.enqueueRuleItem({
        target: targetKey,
        expect: 'none',
        from: `rule:${step.ruleId}`,
        summary: `[observe:${step.ruleId}] (${args.category}) ${safeText}`,
        body: `[IO Rule Observation — ${args.category}${args.sessionKey ? ` on ${args.sessionKey}` : ''}]\n${safeText}`,
        clientId: inputId,
        hop,
        meta: {
          ruleId: step.ruleId,
          stepIndex: step.stepIndex,
          inputId,
          standing: 'observe',
        },
      });
      if (enq.ok) {
        results.push({ sessionKey: targetKey, ruleId: step.ruleId, itemId: enq.item.id, outcome: 'queued' });
      } else {
        results.push({ sessionKey: targetKey, ruleId: step.ruleId, outcome: 'dropped', reason: enq.code });
      }
    }
    return results;
  }

  private handleHubEvent(e: SessionEvent): void {
    if (this.stopped || this.activeGrants.size === 0) return;
    const b = e.body;

    if (b.t === 'input.rejected') {
      for (const id of b.inputIds) {
        const grant = this.activeGrantsByInputId.get(id);
        if (!grant || grant.settled || grant.settling || grant.targetSessionKey !== e.sessionKey) continue;
        void this.passOnGrant(grant, {
          reason: 'agent_turn_failed',
          note: `Delegate session rejected review input (${b.reason}).`,
          dispatchState: 'failed',
          dispatchError: b.reason,
        }).catch(() => undefined);
      }
      return;
    }

    if (b.t === 'input.cancelled') {
      for (const id of b.inputIds) {
        const grant = this.activeGrantsByInputId.get(id);
        if (!grant || grant.settled || grant.settling || grant.targetSessionKey !== e.sessionKey) continue;
        void this.passOnGrant(grant, {
          reason: 'agent_turn_failed',
          note: 'Delegate review input was cancelled before running.',
          dispatchState: 'cancelled',
          dispatchError: 'input_cancelled',
        }).catch(() => undefined);
      }
      return;
    }

    if (b.t === 'turn.started' || b.t === 'input.consumed') {
      for (const id of b.inputIds) {
        const grant = this.activeGrantsByInputId.get(id);
        if (!grant || grant.settled || grant.targetSessionKey !== e.sessionKey) continue;
        grant.reviewTurnId = b.turnId;
        if (b.t === 'turn.started') grant.capturedText = '';
        const tKey = `${e.sessionKey}\0${b.turnId}`;
        let set = this.activeGrantsByTurnKey.get(tKey);
        if (!set) {
          set = new Set();
          this.activeGrantsByTurnKey.set(tKey, set);
        }
        set.add(grant);
      }
      return;
    }

    if (e.turnId !== undefined) {
      const tKey = `${e.sessionKey}\0${e.turnId}`;
      const set = this.activeGrantsByTurnKey.get(tKey);
      if (!set || set.size === 0) return;
      if (b.t === 'text.snapshot') {
        for (const grant of set) {
          if (!grant.settled) grant.capturedText = b.text;
        }
      } else if (b.t === 'text.delta') {
        for (const grant of set) {
          if (!grant.settled && grant.capturedText.length < MAX_NOTE_CHARS * 2) {
            grant.capturedText += b.delta;
          }
        }
      } else if (b.t === 'turn.completed' && b.status === 'not_started') {
        // A turn that never began (IN-10) settles nothing: its input runs in a later turn.
        this.activeGrantsByTurnKey.delete(tKey);
      } else if (b.t === 'turn.completed') {
        for (const grant of [...set]) {
          if (grant.settled) continue;
          const endInfo =
            b.status !== 'completed'
              ? {
                  reason: 'agent_turn_failed',
                  note: (b.error?.message ? sanitizeNote(b.error.message) : undefined) ?? `Delegate review turn ended with status ${b.status}.`,
                  dispatchState: 'failed' as const,
                  dispatchError: b.error?.code ?? b.status,
                }
              : {
                  reason: 'agent_no_reply',
                  note: sanitizeNote(grant.capturedText) ?? 'Agent completed review turn without answering.',
                  dispatchState: 'completed' as const,
                };
          if (grant.settling) {
            grant.pendingPassOn ??= endInfo;
            continue;
          }
          void this.passOnGrant(grant, endInfo).catch(() => undefined);
        }
      }
    }
  }

  private cleanupGrantTracking(grant: ActiveAgentGrant): void {
    if (grant.timer) {
      clearTimeout(grant.timer);
      grant.timer = undefined;
    }
    if (this.activeGrants.get(grant.grantKey) === grant) {
      this.activeGrants.delete(grant.grantKey);
    }
    if (this.activeGrantsByInputId.get(grant.inputId) === grant) {
      this.activeGrantsByInputId.delete(grant.inputId);
    }
    if (grant.reviewTurnId !== undefined) {
      const tKey = `${grant.targetSessionKey}\0${grant.reviewTurnId}`;
      const set = this.activeGrantsByTurnKey.get(tKey);
      if (set) {
        set.delete(grant);
        if (set.size === 0) this.activeGrantsByTurnKey.delete(tKey);
      }
    }
  }

  private combinePassUpNotes(priorNotes: readonly string[], currentNote?: string): string | undefined {
    const parts: string[] = [];
    for (const p of priorNotes) {
      const clean = sanitizeNote(p, MAX_NOTE_CHARS);
      if (clean) parts.push(clean);
    }
    if (currentNote !== undefined) {
      const clean = sanitizeNote(currentNote, MAX_NOTE_CHARS);
      if (clean) parts.push(clean);
    }
    if (parts.length === 0) return undefined;
    const joined = parts.join(' | ');
    return joined.length > MAX_NOTE_CHARS ? `${joined.slice(0, MAX_NOTE_CHARS - 1)}…` : joined;
  }

  private isUpstream(asking: string, target: string): boolean {
    const up = answeringUpstream(this.d, asking);
    return up?.kind === 'agent' && up.sessionKey === target;
  }

  /** A role change never conveys a session-specific appointment. Only the same
   * live rule step can authorize a successor, for the same request and deadline. */
  private mayFollow(grant: ActiveAgentGrant, role: string, to: string): boolean {
    if (this.stopped || this.now() >= grant.deadlineAt || grant.delegationChain.includes(to) ||
        this.d.isSessionOwnerEligible?.(to) !== true || this.d.checkDelegateSession?.(to, 'answer') ||
        this.d.canDeliverToAgent?.(to)?.ok === false || this.d.requestWait.hasPendingAgentPath(to, grant.askingSessionKey)) return false;
    const rule = this.d.store.findRule(grant.ruleId, { now: this.now() });
    const step = rule?.steps[grant.stepIndex];
    if (!rule || rule.createdBy !== grant.resolver.appointedBy || step?.standing !== 'answer') return false;
    if (grant.target?.kind === 'upstream' && step.target.kind === 'upstream') {
      return this.isUpstream(grant.askingSessionKey, to);
    }
    return grant.target?.kind === 'agent' && step.target.kind === 'agent' &&
      roleOfAddress(agentTargetKey(grant.target)) === role &&
      roleOfAddress(agentTargetKey(step.target)) === role && this.agentKey(step.target) === to;
  }

  /** Called synchronously after the role and upstream pointers move. Revoke all
   * outgoing grants before yielding, even when one target's lane is busy. */
  async onRoleHandover(from: string, to: string, role: string): Promise<void> {
    const outgoing = [...this.activeGrants.values()].filter((g) => !g.settled && g.targetSessionKey === from);
    await Promise.all(outgoing.map((grant) => this.passOnGrant(grant, {
      reason: 'role_handover',
      note: 'The previous holder handed over the role. Its answer grant cannot follow, so the original person is needed.',
      dispatchState: 'cancelled',
      dispatchError: 'role_handover',
      handover: { to, role },
    })));
  }

  private async passOnGrant(
    grant: ActiveAgentGrant,
    info: {
      reason: string;
      note?: string;
      dispatchState: 'completed' | 'timeout' | 'cancelled' | 'failed';
      dispatchError?: string;
      handover?: { to: string; role: string };
    },
  ): Promise<boolean> {
    if (grant.settled) return false;
    grant.settled = true;
    this.cleanupGrantTracking(grant);

    const cleanNote = sanitizeNote(info.note);
    const handover = info.handover;
    this.d.requestWait.clearPendingAgentGrant(grant.askingSessionKey, grant.turnKey, grant.requestId, handover ? undefined : {
      reason: info.reason,
      ...(cleanNote !== undefined ? { note: cleanNote } : {}),
    });

    if (!grant.dispatchSettled && grant.dispatchId) {
      grant.dispatchSettled = true;
      const status =
        info.dispatchState === 'completed'
          ? 'completed'
          : info.dispatchState === 'timeout'
            ? 'timeout'
            : info.dispatchState === 'cancelled'
              ? 'interrupted'
              : 'failed';
      this.d.dispatches?.settleById(grant.dispatchId, info.dispatchState, {
        status,
        ...(info.dispatchError !== undefined ? { error: info.dispatchError } : {}),
      });
    }

    if (grant.listenItemId) {
      this.d.dropPendingListenItem?.(grant.listenItemId);
    }
    if (grant.reviewTurnId === undefined) {
      // A delegate can be blocked opening a harness. Revoke immediately and
      // let its lane remove the queued review independently of the asker.
      void this.d.withdrawQueuedInput?.(grant.targetSessionKey, grant.inputId).catch(() => undefined);
    }

    const expected = { expectedTurnKey: grant.turnKey, expectedAgent: grant.targetSessionKey };
    if (handover) {
      const { role, to } = handover;
      const previous = this.d.requestWait.get(grant.askingSessionKey, grant.turnKey, grant.requestId);
      // Do not reissue a review to a previous holder when roles cycle.
      const seen = previous?.history.some((step) => (step.kind === 'assigned' || step.kind === 'transferred') && step.to === to);
      const stillAuthorized = () => this.mayFollow(grant, role, to);
      if (!seen && stillAuthorized()) {
        const moved = await this.d.reopenRequest?.(grant.askingSessionKey, grant.requestId,
          { ...grant.resolver, sessionKey: to },
          { ...expected, stillAuthorized, agentDeadlineAt: grant.deadlineAt });
        if (moved) return true;
      }
    }

    const terminalPassOn =
      this.stopped ||
      handover !== undefined ||
      info.reason === 'rule_revoked' ||
      info.reason === 'host_handover' ||
      info.reason === 'host_restarted' ||
      info.reason === 'host_stopping';

    if (!terminalPassOn) {
      const advanced = await this.tryAdvanceToNextAgentStep({
        askingSessionKey: grant.askingSessionKey,
        turnId: grant.turnId,
        turnKey: grant.turnKey,
        openedAt: grant.openedAt,
        req: grant.request,
        resolver: grant.resolver,
        ruleId: grant.ruleId,
        stepIndex: grant.stepIndex,
        delegationChain: grant.delegationChain,
        priorNotes: [
          ...grant.priorNotes,
          `${grant.targetSessionKey} (${info.reason})${cleanNote ? `: ${cleanNote}` : ''}`,
        ],
        lastBy: grant.targetSessionKey,
        lastReason: info.reason,
        lastNote: cleanNote,
      });
      if (advanced) return true;
    }

    this.stepPriorNotes.delete(grant.grantKey);
    const now = this.now();
    const combinedNote = this.combinePassUpNotes(grant.priorNotes, cleanNote);
    const passUp: RequestPassUp = {
      by: grant.targetSessionKey,
      at: now,
      reason: info.reason,
      ...(combinedNote !== undefined ? { note: combinedNote } : {}),
    };
    const human = await this.resolveHumanFallback(
      grant.askingSessionKey,
      grant.request,
      grant.turnId,
      grant.resolver.escalate,
    );
    return await this.d.reopenRequest?.(grant.askingSessionKey, grant.requestId, human, {
      ...expected,
      passUp,
      waitingSince: now,
      notice: {
        code: 'request_appointed_escalated',
        message: `Escalated request "${grant.request.title}" from ${passUp.by} (${passUp.reason})${passUp.note ? `: ${passUp.note}` : ''}`,
      },
    }) ?? false;
  }

  /**
   * Check whether the same rule has another eligible `agent` `answer` step after `stepIndex`.
   * If found, reopens the request with the next `AgentResolver` (bounded by the rule's step list).
   */
  private async tryAdvanceToNextAgentStep(args: {
    askingSessionKey: string;
    turnId?: string;
    turnKey: string;
    openedAt: number;
    req: BodyOf<'request.opened'>;
    resolver: AgentResolver;
    ruleId: string;
    stepIndex: number;
    delegationChain: string[];
    priorNotes: string[];
    lastBy: string;
    lastReason: string;
    lastNote?: string;
  }): Promise<boolean> {
    const now = this.now();
    if (args.req.expiresAt !== undefined && Number.isFinite(args.req.expiresAt) && args.req.expiresAt <= now) {
      return false;
    }
    const rule = this.d.store.findRule(args.ruleId, { includeAll: false, now });
    if (!rule) return false;

    const maxDepth = this.maxDepth();
    if (args.delegationChain.length >= maxDepth) return false;

    for (let idx = args.stepIndex + 1; idx < rule.steps.length; idx++) {
      const step = rule.steps[idx]!;
      if (step.target.kind !== 'agent' || step.standing !== 'answer') continue;
      const nextTarget = this.agentKey(step.target);
      if (nextTarget === args.askingSessionKey) continue;
      if (this.d.checkDelegateSession?.(nextTarget, 'answer') !== undefined) continue;
      const canDeliver = this.d.canDeliverToAgent?.(nextTarget);
      if (canDeliver && !canDeliver.ok) continue;
      if (args.delegationChain.includes(nextTarget)) continue;
      if (this.d.requestWait.hasPendingAgentPath(nextTarget, args.askingSessionKey)) continue;

      const rawTimeout = parseRuleDuration(step.timeout ?? DEFAULT_AGENT_TIMEOUT_MS) ?? DEFAULT_AGENT_TIMEOUT_MS;
      const timeoutMs = Math.max(MIN_AGENT_TIMEOUT_MS, Math.min(MAX_AGENT_TIMEOUT_MS, rawTimeout));
      const nextDeadlineAt =
        args.req.expiresAt !== undefined && Number.isFinite(args.req.expiresAt)
          ? Math.min(now + timeoutMs, args.req.expiresAt)
          : now + timeoutMs;
      if (nextDeadlineAt <= now) return false;

      const nextResolver: AgentResolver = {
        ...args.resolver,
        sessionKey: nextTarget,
        ruleId: rule.id,
        stepIndex: idx,
        timeoutMs,
        chain: [...args.delegationChain],
      };

      const grantKey = this.grantKeyOf(args.askingSessionKey, args.turnKey, args.req.requestId);
      this.stepPriorNotes.set(grantKey, args.priorNotes);
      const combined = this.combinePassUpNotes(args.priorNotes);
      const passUp: RequestPassUp = {
        by: args.lastBy,
        at: now,
        reason: args.lastReason,
        ...(combined !== undefined ? { note: combined } : {}),
      };
      const reopened = await this.d.reopenRequest?.(args.askingSessionKey, args.req.requestId, nextResolver, {
        expectedTurnKey: args.turnKey,
        expectedAgent: args.lastBy,
        passUp,
        waitingSince: now,
        agentDeadlineAt: nextDeadlineAt,
      });
      if (reopened) return true;
      this.stepPriorNotes.delete(grantKey);
      return false;
    }
    return false;
  }

  private async resolveHumanFallback(
    sessionKey: string,
    req: BodyOf<'request.opened'>,
    turnId: string | undefined,
    preferred?: HumanResolver,
  ): Promise<HumanResolver> {
    if (preferred) return { ...preferred };
    if (this.d.fallbackHumanResolver) {
      return this.d.fallbackHumanResolver(sessionKey, req, turnId);
    }
    return { kind: 'human', principals: [...this.d.owners()], routes: [] };
  }

  /**
   * Canonical session-caller `resolve` handler (`command { command: { type: 'resolve', ... } }`,
   * `aio answer`, MCP `answer_request`): the one way an agent answers a request a rule gave it.
   * Validates the single-request grant atomically and settles via `Lane.resolveRequest(..., { byOverride })`.
   */
  async resolveFromSessionCaller(
    callerSessionKey: string,
    cmd: SessionResolveCmd,
    opts?: { expectedTurnKey?: string },
  ): Promise<Outcome> {
    if (this.stopped) {
      return { ok: false, code: 'host_unreachable', message: 'daemon is stopping', retryable: true };
    }
    if (callerSessionKey === cmd.sessionKey) {
      return {
        ok: false,
        code: 'self_resolution_forbidden',
        message: 'a session cannot answer its own request',
        retryable: false,
      };
    }

    const expiredCode = 'grant_expired';
    const scopeCode = 'out_of_rule_scope';

    const waitRow = this.d.requestWait.findActiveGrant(cmd.sessionKey, cmd.requestId, opts?.expectedTurnKey ?? cmd.expectedTurnId);
    if (!waitRow) {
      const latest = this.d.requestWait.findLatestBySessionReq(cmd.sessionKey, cmd.requestId);
      if (latest && latest.agentSessionKey === callerSessionKey) {
        return {
          ok: false,
          code: 'grant_expired',
          message: 'standing grant for this request has expired or was already settled',
          retryable: false,
        };
      }
      return {
        ok: false,
        code: 'forbidden',
        message: 'session has no standing grant for this request',
        retryable: false,
      };
    }

    if (waitRow.agentSessionKey !== callerSessionKey) {
      return {
        ok: false,
        code: 'forbidden',
        message: 'standing grant belongs to another delegate session',
        retryable: false,
      };
    }

    const now = this.now();
    if (waitRow.agentDeadlineAt === undefined || now >= waitRow.agentDeadlineAt) {
      return {
        ok: false,
        code: expiredCode,
        message: 'standing grant has expired',
        retryable: false,
      };
    }

    const delegateErr = this.d.checkDelegateSession?.(callerSessionKey, 'answer');
    if (delegateErr !== undefined) {
      return { ok: false, code: 'forbidden', message: delegateErr.reason, retryable: false };
    }

    const grantScope = parseGrantScope(waitRow.grantScopeJson);
    const ruleId = grantScope?.ruleId ?? waitRow.appointmentId;
    if (!ruleId || !this.d.store.findRule(ruleId, { includeAll: false, now })) {
      return {
        ok: false,
        code: scopeCode,
        message: `rule ${ruleId ?? 'unknown'} is no longer active`,
        retryable: false,
      };
    }

    const liveReq = this.d.getPendingRequest?.(cmd.sessionKey, cmd.requestId);
    if (
      !liveReq ||
      liveReq.turnKey !== waitRow.turnKey ||
      liveReq.resolver.kind !== 'agent' ||
      liveReq.resolver.sessionKey !== callerSessionKey
    ) {
      return {
        ok: false,
        code: expiredCode,
        message: 'request is no longer pending for this agent grant',
        retryable: false,
      };
    }

    const note = sanitizeNote(cmd.note);
    const grantKey = this.grantKeyOf(cmd.sessionKey, waitRow.turnKey, cmd.requestId);
    const activeGrant = this.activeGrants.get(grantKey);
    const expired = { ok: false as const, code: expiredCode, message: 'this grant has ended or is already being answered', retryable: false };
    if (!activeGrant || activeGrant.settled || activeGrant.settling || activeGrant.targetSessionKey !== callerSessionKey ||
        activeGrant.inputId !== waitRow.reviewInputId) return expired;

    if ('passOn' in cmd && cmd.passOn === true) {
      const passed = await this.passOnGrant(activeGrant, {
        reason: 'agent_pass_up',
        ...(note !== undefined ? { note } : {}),
        dispatchState: 'completed',
      });
      if (!passed) return expired;
      return {
        ok: true,
        value: {
          ok: true,
          action: 'pass_up',
          sessionKey: cmd.sessionKey,
          requestId: cmd.requestId,
          escalated: true,
        },
      };
    }

    // Answer branch
    const decision = 'decision' in cmd ? cmd.decision : undefined;
    if (!decision) {
      return { ok: false, code: 'bad_request', message: 'decision is required when answering a request', retryable: false };
    }
    if (decision.kind === 'allow_session' || decision.kind === 'native') {
      return {
        ok: false,
        code: 'decision_not_allowed',
        message: `delegate agents cannot issue ${decision.kind} decisions`,
        retryable: false,
      };
    }
    if (decision.kind !== 'allow_once' && decision.kind !== 'deny' && decision.kind !== 'answer') {
      return { ok: false, code: 'decision_not_allowed', message: 'unsupported decision kind', retryable: false };
    }

    const req = liveReq.body;
    const risk = classifyRequestRisk(req);
    if (risk === 'high' || req.kind === 'permissions' || req.requireHuman === true || req.questions?.some((q) => q.secret === true)) {
      return {
        ok: false,
        code: 'high_risk_human_only',
        message: 'high-risk requests are strictly human-only',
        retryable: false,
      };
    }
    const allowedKinds = grantScope?.kinds ?? (liveReq.resolver.kind === 'agent' ? liveReq.resolver.kinds : []);
    const allowedMaxRisk = grantScope?.maxRisk ?? (liveReq.resolver.kind === 'agent' ? liveReq.resolver.maxRisk : 'low');
    if (!allowedKinds.includes(req.kind) || riskRank(risk) > riskRank(allowedMaxRisk)) {
      return {
        ok: false,
        code: scopeCode,
        message: 'request is outside rule scope',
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

    if (!this.d.resolveRequestAsAgent) {
      return { ok: false, code: 'internal', message: 'agent resolution hook not wired', retryable: false };
    }

    const delegateAgent = this.d.agentOfSession(callerSessionKey);
    const appointmentId = waitRow.appointmentId ?? ruleId;
    const whereRaw = `rule:${ruleId}`;
    const where = whereRaw.length > 64 ? whereRaw.slice(0, 64) : whereRaw;
    const byOverride: ResolvedBy = {
      kind: 'agent',
      id: delegateAgent ? `agent:${delegateAgent}` : `session:${callerSessionKey}`,
      where,
      ruleId,
      appointedBy: waitRow.appointedBy ?? 'owner',
      appointmentId,
      session: callerSessionKey,
    };
    const callerOrigin: Origin = {
      kind: 'agent',
      principal: { id: `session:${callerSessionKey}`, labels: ['agent'] },
      evidence: 'device_only',
      via: `rule:${ruleId}`,
      adapter: 'rule',
    };

    activeGrant.settling = true;
    if (note !== undefined) {
      this.replyNotes.set(grantKey, { inputId: activeGrant.inputId, note });
    }

    const resumeDeferredPassOn = (): void => {
      if (this.replyNotes.get(grantKey)?.inputId === activeGrant.inputId) this.replyNotes.delete(grantKey);
      activeGrant.settling = false;
      if (activeGrant.settled) return;
      const deferred =
        activeGrant.pendingPassOn ??
        (this.now() >= activeGrant.deadlineAt
          ? {
              reason: 'agent_timeout',
              note: 'Agent step timed out before answering.',
              dispatchState: 'timeout' as const,
              dispatchError: 'agent_timeout',
            }
          : undefined);
      if (deferred) {
        activeGrant.pendingPassOn = undefined;
        void this.passOnGrant(activeGrant, deferred).catch(() => undefined);
      }
    };

    let res: CommandResult;
    try {
      res = await this.d.resolveRequestAsAgent(
        cmd.sessionKey,
        cmd.requestId,
        effectiveDecision,
        byOverride,
        callerOrigin,
        {
          expectedTurnKey: waitRow.turnKey,
          stillAuthorized: () => !activeGrant.settled && this.activeGrants.get(grantKey) === activeGrant &&
            this.now() < activeGrant.deadlineAt && !!this.d.store.findRule(ruleId, { now: this.now() }),
          note,
        },
      );
    } catch (err) {
      resumeDeferredPassOn();
      return { ok: false, code: 'internal', message: (err as Error).message, retryable: false };
    }

    if (!res.ok) {
      resumeDeferredPassOn();
      const code =
        res.reason === 'already_resolved' ||
        res.reason === 'unknown_request' ||
        res.reason === 'request_expired' ||
        res.reason === 'grant_expired'
          ? expiredCode
          : res.reason;
      return { ok: false, code, message: res.message ?? res.reason, retryable: false };
    }

    activeGrant.settling = false;
    if (!activeGrant.settled) {
      activeGrant.settled = true;
      this.cleanupGrantTracking(activeGrant);
    }
    if (!activeGrant.dispatchSettled && activeGrant.dispatchId) {
      activeGrant.dispatchSettled = true;
      this.d.dispatches?.settleById(activeGrant.dispatchId, 'completed', { status: 'completed' });
    }
    if (activeGrant.listenItemId) this.d.dropPendingListenItem?.(activeGrant.listenItemId);
    this.stepPriorNotes.delete(grantKey);
    this.d.requestWait.clearPendingAgentGrant(cmd.sessionKey, waitRow.turnKey, cmd.requestId);

    return {
      ok: true,
      value: {
        ok: true,
        action: 'answer',
        sessionKey: cmd.sessionKey,
        requestId: cmd.requestId,
        settled: true,
      },
    };
  }

  /** Clear any stashed rationale note when a request resolves via a non-agent path. */
  clearReplyNote(sessionKey: string, requestId: string, turnId?: string): void {
    if (this.replyNotes.size === 0) return;
    if (turnId !== undefined) {
      this.replyNotes.delete(this.grantKeyOf(sessionKey, turnId, requestId));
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
   * Persist durable agent-answer audit onto prune-exempt `request_wait_state.{answered_by_json, decision_json, answer_note}`
   * and emit one `request.answered_by_agent` owner notice after `request.resolved` commits with `by.kind === 'agent'`.
   */
  recordAgentDecision(args: {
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
        : this.d.requestWait.getActive(args.sessionKey, args.requestId) ??
          this.d.requestWait.findLatestBySessionReq(args.sessionKey, args.requestId);
    const turnKey = waitRec?.turnKey ?? requestTurnKey(args.turnId, args.decidedAt);
    const requestKind: RequestKind = waitRec?.kind ?? 'tool_approval';
    const requestTitle = waitRec?.title ?? args.requestId;
    const riskLevel: RequestRiskLevel = waitRec?.riskLevel ?? 'low';
    const ruleId = args.by.ruleId ?? waitRec?.appointmentId ?? args.by.appointmentId ?? 'unknown';
    const appointmentId = args.by.appointmentId ?? waitRec?.appointmentId ?? ruleId;
    const appointedBy = args.by.appointedBy ?? waitRec?.appointedBy ?? 'owner';
    const delegateSessionKey =
      waitRec?.agentSessionKey ??
      args.by.session ??
      (args.by.where?.startsWith('appointed:') ? args.by.where.slice('appointed:'.length) : undefined) ??
      (args.by.id?.startsWith('session:') ? args.by.id.slice('session:'.length) : undefined) ??
      args.by.id ??
      'agent';
    const delegateAgent = this.d.agentOfSession(delegateSessionKey);

    const nKey = this.grantKeyOf(args.sessionKey, turnKey, args.requestId);
    const note = this.replyNotes.get(nKey)?.note;
    this.replyNotes.delete(nKey);

    const recorded = this.d.requestWait.recordAgentAnswer({
      sessionKey: args.sessionKey,
      turnKey,
      requestId: args.requestId,
      requestKind,
      requestTitle,
      riskLevel,
      ruleId,
      appointmentId,
      appointedBy,
      delegateSessionKey,
      ...(delegateAgent !== undefined ? { delegateAgent } : {}),
      by: args.by,
      decision: args.decision,
      ...(note !== undefined ? { note } : {}),
      decidedAt: args.decidedAt,
      ...(waitRec?.openedAt !== undefined ? { openedAt: waitRec.openedAt } : {}),
      ...(waitRec?.waitingSince !== undefined ? { waitingSince: waitRec.waitingSince } : {}),
    });

    const askingLabel = this.d.agentOfSession(args.sessionKey) ?? args.sessionKey;
    const delegateLabel = args.by.id ?? (delegateAgent ? `agent:${delegateAgent}` : delegateSessionKey);
    const summary = formatDecisionSummary(args.decision);
    const notePart = note ? ` — Note: ${note}` : '';
    const noticeText = `[${askingLabel}] ${summary} for "${requestTitle}" — answered for you by ${delegateLabel} (appointed by ${appointedBy}, appointment ${appointmentId})${notePart}. Inspect or overturn with: aio requests overturn ${args.sessionKey} ${args.requestId}`;

    if (!this.sessionCallerWaitingOf(args.sessionKey)) {
      this.d.addOwnerNotice?.(
        `agent_answered:${args.sessionKey}:${turnKey}:${args.requestId}`,
        {
          code: 'request.answered_by_agent',
          text: noticeText,
          target: args.sessionKey,
          requestKind,
        },
        args.sessionKey,
      );
    }

    return recorded;
  }

  /** List agent-answered requests (`requests.appointed.list`), merging any pre-upgrade `appointed_decisions` rows. */
  listAgentAnswers(query: AppointedDecisionsListQuery = {}): AppointedDecisionsListAnswer {
    return { decisions: this.d.requestWait.listAgentAnswers(query) };
  }

  /**
   * Honest per-kind overturn of a request previously answered by a delegate agent (`requests.overturn`, §4 #6).
   * Supports both `revokeRule` and legacy `revokeAppointment`.
   */
  async overturn(args: RequestOverturnArgs, actorOrigin: Origin): Promise<Outcome> {
    if (this.stopped) return { ok: false, code: 'stopped', message: 'daemon is stopping' };
    const found = this.d.requestWait.getAgentAnswer(args.sessionKey, args.requestId, args.turnKey);
    if (!found) {
      return {
        ok: false,
        code: 'not_found',
        message: `no appointed-agent decision found for ${args.sessionKey} request ${args.requestId}`,
      };
    }

    const existing = found.decision;
    const actorPrincipal = actorOrigin.principal?.id ?? 'owner';
    const now = this.now();
    const cleanNote = sanitizeNote(args.note, 2000);
    const exec: ExecutionInspection = this.d.inspectExecutionState?.(
      existing.sessionKey,
      existing.turnId,
      existing.decidedAt,
    ) ?? {
      turnActive: false,
      hasActiveItems: false,
      isOfflineRemote: false,
      hadSideEffectingToolsAfter: false,
      hasFileDiff: false,
    };

    let overturnStatus: OverturnStatus;
    let interrupted: boolean | undefined;
    let inputId: string | undefined;
    let warning: string | undefined;
    let diffSessionKey: string | undefined;
    let diffTurnId: string | undefined;

    if (existing.requestKind === 'tool_approval' || existing.requestKind === 'file_change') {
      if (existing.decision.kind === 'deny') {
        overturnStatus = 'overturned';
        this.d.appendNotice?.(
          existing.sessionKey,
          'request_overturned',
          `Owner (${actorPrincipal}) overturned appointed agent's denial of "${existing.requestTitle}" (${existing.requestId}).${cleanNote ? ` Note: ${cleanNote}` : ''}`,
          existing.turnId,
        );
        const followUp = cleanNote
          ? `Owner overturned appointed agent's denial of "${existing.requestTitle}" (request ${existing.requestId}): you are authorized to proceed. ${cleanNote}`
          : `Owner overturned appointed agent's denial of "${existing.requestTitle}" (request ${existing.requestId}): you are authorized to proceed with this action.`;
        if (this.d.injectOwnerInput) {
          const injected = await this.d.injectOwnerInput(existing.sessionKey, followUp, actorOrigin);
          if (injected.ok) inputId = injected.inputId;
          else warning = `Recorded overturn, but follow-up input could not be queued: ${injected.message}`;
        }
      } else if (existing.decision.kind === 'allow_once') {
        if (exec.turnActive && exec.hasActiveItems && !exec.isOfflineRemote && this.d.interruptSession) {
          interrupted = await this.d.interruptSession(existing.sessionKey, actorOrigin);
          overturnStatus = interrupted ? 'overturned_interrupted' : 'post_hoc_correction_only';
          warning = interrupted
            ? 'Interrupted the active turn while the tool was in flight; any side effects already executed before interruption were not automatically reverted.'
            : 'Could not interrupt the active turn; recorded owner objection only (effects were not automatically undone).';
          this.d.appendNotice?.(
            existing.sessionKey,
            'request_overturned',
            `Owner (${actorPrincipal}) overturned appointed agent's allow_once for "${existing.requestTitle}" (${existing.requestId}, status: ${overturnStatus}).${cleanNote ? ` Note: ${cleanNote}` : ''}`,
            existing.turnId,
          );
          if ((cleanNote || args.decision?.kind === 'deny') && this.d.injectOwnerInput) {
            const denyMsg =
              args.decision?.kind === 'deny' && args.decision.message
                ? sanitizeNote(args.decision.message, 500)
                : undefined;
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
          this.d.appendNotice?.(
            existing.sessionKey,
            'request_overturned',
            `Owner (${actorPrincipal}) recorded post-hoc objection to appointed agent's allow_once for "${existing.requestTitle}" (${existing.requestId}).${cleanNote ? ` Note: ${cleanNote}` : ''}`,
            existing.turnId,
          );
          if (existing.requestKind === 'file_change' || exec.hasFileDiff) {
            diffSessionKey = existing.sessionKey;
            if (existing.turnId !== undefined) diffTurnId = existing.turnId;
          }
          if (cleanNote && this.d.injectOwnerInput) {
            const text = `Owner corrective note regarding appointed agent's earlier approval of "${existing.requestTitle}" (request ${existing.requestId}): ${cleanNote}`;
            const injected = await this.d.injectOwnerInput(existing.sessionKey, text, actorOrigin);
            if (injected.ok) inputId = injected.inputId;
          }
        }
      } else {
        overturnStatus = 'post_hoc_correction_only';
        warning = 'Recorded owner objection only; prior decision could not be automatically reversed.';
        this.d.appendNotice?.(
          existing.sessionKey,
          'request_overturned',
          `Owner (${actorPrincipal}) recorded objection to appointed agent decision for "${existing.requestTitle}" (${existing.requestId}).${cleanNote ? ` Note: ${cleanNote}` : ''}`,
          existing.turnId,
        );
        if (cleanNote && this.d.injectOwnerInput) {
          const injected = await this.d.injectOwnerInput(existing.sessionKey, cleanNote, actorOrigin);
          if (injected.ok) inputId = injected.inputId;
        }
      }
    } else {
      const wantInterrupt = args.interrupt ?? exec.turnActive;
      if (exec.turnActive && wantInterrupt && this.d.interruptSession) {
        interrupted = await this.d.interruptSession(existing.sessionKey, actorOrigin);
      }
      overturnStatus = exec.hadSideEffectingToolsAfter ? 'post_hoc_correction_only' : 'overturned';
      if (exec.hadSideEffectingToolsAfter) {
        warning =
          'Side-effecting tools already ran after the appointed agent answered; owner correction was injected, but earlier side effects were not automatically undone.';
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

      this.d.appendNotice?.(
        existing.sessionKey,
        'request_overturned',
        `Owner (${actorPrincipal}) overrode appointed agent's answer to "${existing.requestTitle}" (${existing.requestId}).${safeOverride ? ` Answer: ${safeOverride}.` : ''}${cleanNote ? ` Note: ${cleanNote}` : ''}`,
        existing.turnId,
      );
      if (this.d.injectOwnerInput) {
        const injected = await this.d.injectOwnerInput(existing.sessionKey, correctionText, actorOrigin);
        if (injected.ok) inputId = injected.inputId;
        else {
          warning = warning
            ? `${warning} Follow-up correction input could not be queued: ${injected.message}`
            : `Follow-up correction input could not be queued: ${injected.message}`;
        }
      }
    }

    let appointmentRevoked: boolean | undefined;
    if (args.revokeRule === true || args.revokeAppointment === true) {
      const targetIds = [
        ...(existing.ruleId ? [existing.ruleId] : []),
        existing.appointmentId,
        `legacy:appoint:${normalizeLegacySegment(existing.appointmentId)}`,
      ];
      let revoked = false;
      for (const candidateId of new Set(targetIds)) {
        const matched = this.d.store.findRule(candidateId, { includeAll: true, now });
        if (!matched) continue;
        const rem = this.d.store.remove(matched.id, actorPrincipal);
        if (rem.ok) {
          const val = rem.value as RulesRemoveResult;
          if (val.removed) {
            await this.onRuleRemoved(matched.id);
            revoked = true;
            break;
          }
          if (val.rule?.revokedAt !== undefined) {
            revoked = true;
            break;
          }
        }
      }
      appointmentRevoked = revoked;
    }

    const storedNote =
      cleanNote ?? (args.decision?.kind === 'answer' ? formatDecisionSummary(args.decision) : undefined);
    const updatedDecision =
      this.d.requestWait.updateAgentAnswerOverturn({
        source: found.source,
        id: existing.id,
        sessionKey: existing.sessionKey,
        turnKey: existing.turnKey,
        requestId: existing.requestId,
        status: overturnStatus,
        at: now,
        by: actorPrincipal,
        ...(storedNote !== undefined ? { note: storedNote } : {}),
        ...(inputId !== undefined ? { inputId } : {}),
      }) ?? {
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
}
