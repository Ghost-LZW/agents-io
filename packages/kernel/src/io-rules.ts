import { randomBytes } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  STORED_RULE_ID_PATTERN,
  USER_RULE_ID_PATTERN,
  classifyRequestRisk,
  type Binding,
  type BodyOf,
  type FeedDeliveryCategory,
  type IoEventKind,
  type IoRule,
  type IoRuleCondition,
  type IoRuleDraft,
  type IoRuleExecutionPlan,
  type IoRulePlannedStep,
  type IoRuleStanding,
  type IoRuleStep,
  type IoRuleTarget,
  type IoRuleTestResult,
  type IoRuleTestSample,
  type RequestKind,
  type RequestNextAction,
  type Resolver,
  type RulesAddResult,
  type RulesRemoveResult,
  type TurnContext,
  type WaitNotice,
} from '@agents-io/protocol';
import {
  DEFAULT_MAX_DELEGATION_DEPTH,
  DEFAULT_REQUEST_WAIT_POLICY,
  validateDeclaredDefaults,
  type RequestMilestoneQuery,
  type RequestNextMilestone,
  type RequestScheduleDriver,
  type RequestStepFireArgs,
  type RequestStepFireResult,
} from '@agents-io/session';
import type { FeedDeliverer, RuleChannelNoticeStep, RuleChannelRequestStep } from './feed-deliverer.js';
import type { Outcome } from './gateway.js';
import {
  MAX_AGENT_TIMEOUT_MS,
  MIN_AGENT_TIMEOUT_MS,
  buildDefaultRules,
  channelDestinationKey,
  lowerLegacyRules,
  normalizeLegacySegment,
  planIoEvent,
  sortRules,
  validateRuleDraft,
  type IoRuleRuntimeChecks,
  type LegacyLoweredIoRule,
} from './io-rules-plan.js';
import type { RequestWaitStore } from './request-wait.js';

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
  source: 'runtime' | 'config' | 'legacy';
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
  db: DatabaseSync;
  /** Static `rules[]` declared in `aio.config.json` (`source: 'config'`). */
  configRules: () => readonly IoRule[];
  /** Deterministically lowered legacy config rules (`source: 'legacy'`). */
  legacyRules: () => readonly LegacyLoweredIoRule[];
  /** `waits.turnNoticeAfterMs` for built-in `default:owner-inbox`. */
  turnNoticeAfterMs?: () => number;
  /** `policy.maxDelegationDepth` (default `3`). */
  maxDelegationDepth?: () => number;
  /** Live host bindings (`router.hostTable()?.table.bindings`) synthesized ephemerally at plan time. */
  hostBindings?: () => readonly Pick<Binding, 'id' | 'requests'>[];
  /**
   * Static/runtime delegate session validation for `rules.add`:
   * - `answer`: forbids `run:*`, observed, shared, isolated sessions.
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
  /** Optional read-only check of whether a session is an observed terminal session. */
  isObservedSession?: (sessionKey: string) => boolean;
  /** Optional check of whether any principal in `principals` is a deployment owner. */
  isOwnerPrincipals?: (principals: readonly string[]) => boolean;
  /** Optional read-only owner-eligibility lookup for a live session (`undefined` if unknown). */
  isSessionOwnerEligible?: (sessionKey: string) => boolean | undefined;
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

function rowToIoRule(row: StoredIoRuleRow): LegacyLoweredIoRule | undefined {
  try {
    const on = JSON.parse(row.on_json) as IoEventKind[];
    const when = row.when_json !== null ? (JSON.parse(row.when_json) as IoRuleCondition) : undefined;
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

function isRuleActive(rule: IoRule, now: number): boolean {
  if (!rule.enabled) return false;
  if (rule.revokedAt !== undefined) return false;
  if (rule.expiresAt !== undefined && rule.expiresAt <= now) return false;
  return true;
}

export class IoRuleStore {
  private readonly now: () => number;
  private readonly q: Record<'listRows' | 'getRow' | 'upsertRow' | 'insertIgnoreRow' | 'revokeRuntimeRow', StatementSync>;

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
        WHERE id = ? AND source = 'runtime' AND revoked_at IS NULL
      `),
    };

    this.migrateLegacyAppointments();
  }

  /**
   * Idempotent startup read-migration from legacy `request_appointments` into `io_rules`.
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

      if (r.source === 'runtime') {
        if (!USER_RULE_ID_RE.test(r.id)) continue;
        this.q.insertIgnoreRow.run(
          r.id,
          'runtime',
          null,
          r.revoked_at === null ? 1 : 0,
          0,
          JSON.stringify(['request']),
          JSON.stringify(when),
          JSON.stringify(steps),
          r.appointed_by,
          r.created_at,
          r.expires_at,
          r.revoked_at,
          r.revoked_by,
          r.id,
        );
      } else if (r.source === 'config' && r.revoked_at !== null) {
        const legacyId = `legacy:appoint:${normalizeLegacySegment(r.id)}`;
        if (!STORED_RULE_ID_RE.test(legacyId)) continue;
        this.q.insertIgnoreRow.run(
          legacyId,
          'legacy',
          null,
          0,
          0,
          JSON.stringify(['request']),
          JSON.stringify(when),
          JSON.stringify(steps),
          r.appointed_by,
          r.created_at,
          r.expires_at,
          r.revoked_at,
          r.revoked_by,
          r.id,
        );
      }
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
      if (row.source === 'config' || row.source === 'legacy') {
        tombstones.set(row.id, row);
        continue;
      }
      const rule = rowToIoRule(row);
      if (!rule) continue;
      if (!includeAll && !isRuleActive(rule, now)) continue;
      merged.push(rule);
    }

    for (const cfg of this.d.configRules()) {
      const tomb = tombstones.get(cfg.id);
      const effective: LegacyLoweredIoRule = {
        ...cfg,
        enabled: cfg.enabled && tomb?.revoked_at == null,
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
        enabled: leg.enabled && tomb?.revoked_at == null,
        ...(tomb?.revoked_at != null ? { revokedAt: tomb.revoked_at } : {}),
        ...(tomb?.revoked_by != null ? { revokedBy: tomb.revoked_by } : {}),
      };
      if (!includeAll && !isRuleActive(effective, now)) continue;
      merged.push(effective);
    }

    for (const def of buildDefaultRules({ turnNoticeAfterMs: this.d.turnNoticeAfterMs?.() ?? 0 })) {
      merged.push(def);
    }

    return sortRules(merged);
  }

  /** List merged IO rules in deterministic precedence order (`rules.list`). */
  list(opts?: { includeAll?: boolean }): IoRule[] {
    return this.getPlanningRules(opts).map(stripInternalRuleFields);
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
    if (row && row.source === 'runtime') {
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
   * Read-only dry-run simulation against active rules and live session/wait-graph context (`rules.test`).
   * Never mutates SQLite, queues inputs, or sends messages.
   */
  test(sample: IoRuleTestSample): IoRuleTestResult {
    const now = this.now();
    const effectiveSample: IoRuleTestSample = { ...sample };
    const extraNotes: string[] = [];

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
      ...(this.d.hasPendingAgentPath ? { hasPendingAgentPath: this.d.hasPendingAgentPath } : {}),
      ...(this.d.isChannelReachable ? { isChannelReachable: this.d.isChannelReachable } : {}),
      ...(effectiveSample.sessionKey !== undefined && this.d.isObservedSession
        ? { isAskingSessionObserved: this.d.isObservedSession(effectiveSample.sessionKey) }
        : {}),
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
}

/* ── IoRuleEngine (Part B: Timed-Step Scheduler, Crash Durability & Notice Routing) ── */

export interface IoRuleEngineDeps {
  store: IoRuleStore;
  requestWait: RequestWaitStore;
  feedDeliverer: FeedDeliverer;
  owners: () => readonly string[];
  isOwnerObservedSession: (sessionKey: string) => boolean;
  agentOfSession: (sessionKey: string) => string | undefined;
  bindingOfSession: (sessionKey: string, ctx?: TurnContext) => string | undefined;
  isChannelReachable: (target: Extract<IoRuleTarget, { kind: 'channel' }>) => boolean;
  turnNoticeAfterMs?: () => number;
  hostBindings?: () => readonly Pick<Binding, 'id' | 'requests'>[];
  maxDelegationDepth?: () => number;
  checkDelegateSession?: (sessionKey: string, standing: IoRuleStanding) => { code: string; reason: string } | undefined;
  hasPendingAgentPath?: (delegateKey: string, askingKey: string) => boolean;
  now?: () => number;
}

interface ScheduledWaitStep {
  kind: 'channel' | 'state_reminder';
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

  constructor(private readonly d: IoRuleEngineDeps) {
    this.now = d.now ?? Date.now;
  }

  private isRequestOwnerEligible(sessionKey: string, resolver: Resolver): boolean {
    if (resolver.kind !== 'human') return false;
    const owners = new Set(this.d.owners());
    if (owners.size === 0) return false;
    if (resolver.principals.some((p) => owners.has(p))) return true;
    return resolver.principals.length === 0 && this.d.isOwnerObservedSession(sessionKey);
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

    const sample: IoRuleTestSample = {
      event: requestEventForKind(query.request.kind),
      sessionKey: query.sessionKey,
      ...(agent !== undefined ? { agent } : {}),
      ...(bindingId !== undefined ? { bindingId } : {}),
      requestKind: query.request.kind,
      riskLevel: query.riskLevel,
      hasSecretQuestion,
      isObservedScreenCard: query.screen === true,
      hasDeclaredDefaults: query.declaredDefaults !== undefined,
      isOwner: true,
    };

    const runtimeChecks: IoRuleRuntimeChecks = {
      now: query.now,
      maxDelegationDepth: this.d.maxDelegationDepth?.() ?? DEFAULT_MAX_DELEGATION_DEPTH,
      ...(this.d.checkDelegateSession ? { checkDelegateSession: this.d.checkDelegateSession } : {}),
      ...(this.d.hasPendingAgentPath ? { hasPendingAgentPath: this.d.hasPendingAgentPath } : {}),
      isChannelReachable: this.d.isChannelReachable,
      isAskingSessionObserved: query.screen === true || this.d.isOwnerObservedSession(query.sessionKey),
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
    if (!query.screen) {
      const ruleExpireAt = plan.expire ? query.waitingSince + plan.expire.afterMs : undefined;
      if (ruleExpireAt !== undefined && query.expireCapAt !== undefined) {
        effectiveExpireAt = Math.min(ruleExpireAt, query.expireCapAt);
      } else {
        effectiveExpireAt = ruleExpireAt ?? query.expireCapAt;
      }
    }

    let defaultAt: number | undefined;
    if (
      !query.screen &&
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
    }

    // Legacy `policy.requests` / `agents.*.requests` / `bindings[].requests` (and built-in default
    // waiting policy when no native config/runtime rule matches) advance durable reminder stages for
    // `requests.list` / subscribers even when no timed channel steps are configured.
    if (!steps.some((s) => s.afterMs > 0)) {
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
    if (!query.screen && effectiveExpireAt !== undefined && query.now >= effectiveExpireAt) {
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
    if (!query.screen && defaultAt !== undefined && query.now >= defaultAt) {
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
    if (!args.screen && effectiveExpireAt !== undefined && args.now >= effectiveExpireAt) {
      return { delivered: false };
    }
    if (!args.screen && defaultAt !== undefined && args.now >= defaultAt) {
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
    for (const group of byDest.values()) {
      group.sort((a, b) => (a.afterMs !== b.afterMs ? a.afterMs - b.afterMs : a.stepIndex - b.stepIndex));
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
          ...(latest.label !== undefined ? { label: latest.label } : {}),
          isLegacy: p.ruleSource === 'legacy',
          ...(p.legacyReminderIndex !== undefined ? { legacyReminderIndex: p.legacyReminderIndex } : {}),
          ...(p.legacyForceReminderStage ? { legacyForceReminderStage: true } : {}),
        });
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

    const { plan } = planIoEvent(
      activeRules,
      {
        event: requestEventForKind(req.kind),
        sessionKey: ctx.sessionKey,
        ...(agent !== undefined ? { agent } : {}),
        ...(bindingId !== undefined ? { bindingId } : {}),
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
        ...(this.d.hasPendingAgentPath ? { hasPendingAgentPath: this.d.hasPendingAgentPath } : {}),
        isChannelReachable: this.d.isChannelReachable,
        isAskingSessionObserved: this.d.isOwnerObservedSession(ctx.sessionKey),
        ...(effectiveExpireCapMs !== undefined ? { effectiveExpireCapMs } : {}),
        ...(hostBindings && hostBindings.length > 0 ? { hostBindings } : {}),
      },
    );

    return plan.allowsHeadlessUpgrade;
  }

  /**
   * Evaluate `finished` rules for a live completed turn (`Gateway.maybeWriteTurnFeedNotice`, §1.3).
   * Distinguishes inbox-writing rules (`waits.turnNoticeAfterMs > 0` or matching rule with an `inbox` step)
   * from channel-only `finished` rules (which dispatch directly without writing an unsolicited `WaitNotice`).
   */
  planFinishedTurn(args: {
    sessionKey: string;
    durationMs: number;
    ctx?: TurnContext;
  }): { writeInbox: boolean; hasChannelDelivery: boolean; plan: IoRuleExecutionPlan } {
    const now = this.now();
    const activeRules = this.d.store.getPlanningRules({ includeAll: false, now });
    const hostBindings = this.d.hostBindings?.();
    const agent = this.d.agentOfSession(args.sessionKey);
    const bindingId = this.d.bindingOfSession(args.sessionKey, args.ctx);
    const turnNoticeAfterMs = this.d.turnNoticeAfterMs?.() ?? 0;

    const { plan } = planIoEvent(
      activeRules,
      {
        event: 'finished',
        sessionKey: args.sessionKey,
        ...(agent !== undefined ? { agent } : {}),
        ...(bindingId !== undefined ? { bindingId } : {}),
        durationMs: args.durationMs,
        isOwner: true,
      },
      {
        now,
        isChannelReachable: this.d.isChannelReachable,
        ...(hostBindings && hostBindings.length > 0 ? { hostBindings } : {}),
      },
    );

    const eligibleChannels =
      turnNoticeAfterMs > 0
        ? plan.channelSteps
        : plan.channelSteps.filter((s) => s.ruleSource !== 'legacy');

    return {
      writeInbox: plan.inbox,
      hasChannelDelivery: eligibleChannels.length > 0,
      plan,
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
  }): RuleChannelNoticeStep[] {
    const now = this.now();
    const activeRules = this.d.store.getPlanningRules({ includeAll: false, now });
    const hostBindings = this.d.hostBindings?.();
    const ruleById = this.buildRuleLookup(activeRules, hostBindings);
    const agent = args.sessionKey ? this.d.agentOfSession(args.sessionKey) : undefined;
    const bindingId = args.sessionKey ? this.d.bindingOfSession(args.sessionKey) : undefined;
    const noticeCode = args.notice.block.event === 'notice' ? args.notice.block.code : undefined;

    // Request lifecycle recovery notices (`request.expired_parked`, `request.default_assumed`,
    // `request.answered_by_agent`) match any active rule listening to `'notice'`, `'request'`,
    // or the request's category (`'approval'` | `'question'`), delivering immediately to each
    // unique channel destination (even if the request rule's channel step had `after > 0`).
    if (args.category === 'approval' || args.category === 'question') {
      const seenDest = new Set<string>();
      const out: RuleChannelNoticeStep[] = [];
      for (const rule of activeRules) {
        if (!rule.enabled || rule.revokedAt !== undefined) continue;
        if (rule.expiresAt !== undefined && rule.expiresAt <= now) continue;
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
          if (w.kinds !== undefined && noticeReqKind !== undefined && !w.kinds.includes(noticeReqKind)) continue;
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

    const isTurnCompletedNotice = args.notice.block.event === 'notice' && args.notice.block.code === 'turn.completed';
    const turnNoticeAfterMs = this.d.turnNoticeAfterMs?.() ?? 0;

    const { plan } = planIoEvent(
      activeRules,
      {
        event: args.category,
        ...(args.sessionKey ? { sessionKey: args.sessionKey } : {}),
        ...(agent !== undefined ? { agent } : {}),
        ...(bindingId !== undefined ? { bindingId } : {}),
        ...(args.durationMs !== undefined ? { durationMs: args.durationMs } : {}),
        isOwner: true,
      },
      {
        now,
        ...(noticeCode !== undefined ? { noticeCode } : {}),
        isChannelReachable: this.d.isChannelReachable,
        ...(hostBindings && hostBindings.length > 0 ? { hostBindings } : {}),
      },
    );

    const out: RuleChannelNoticeStep[] = [];
    for (const step of plan.channelSteps) {
      if (step.target.kind !== 'channel') continue;
      // Preserve legacy `feed.routes` silence on unsolicited `turn.completed` when `waits.turnNoticeAfterMs === 0`.
      if (isTurnCompletedNotice && turnNoticeAfterMs <= 0 && step.ruleSource === 'legacy') continue;
      const rule = ruleById.get(step.ruleId);
      out.push({
        ruleId: step.legacyRouteId ?? step.ruleId,
        target: step.target,
        ...(rule?.label !== undefined ? { label: rule.label } : {}),
      });
    }
    return out;
  }
}
