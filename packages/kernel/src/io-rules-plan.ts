import { createHash } from 'node:crypto';
import {
  agentTargetKey,
  roleOfAddress,
  STORED_RULE_ID_PATTERN,
  USER_RULE_ID_PATTERN,
  formatRuleDuration,
  parseRuleDuration,
  riskRank,
  type Binding,
  type IoEventKind,
  type IoNoticeUpstream,
  type IoRule,
  type IoRuleCondition,
  type IoRuleDraft,
  type IoRuleKind,
  type IoRuleExecutionPlan,
  type IoRulePlannedStep,
  type IoRuleSkippedStep,
  type IoRuleSource,
  type IoRuleStanding,
  type IoRuleStep,
  type IoRuleTarget,
  type IoRuleTestMatch,
  type IoRuleTestResult,
  type IoRuleTestSample,
  type LetterKind,
  type MachineStateKind,
  type RequestKind,
  type RequestRiskLevel,
} from '@agents-io/protocol';
import { DEFAULT_MAX_DELEGATION_DEPTH, DEFAULT_REQUEST_WAIT_POLICY } from '@agents-io/session';
import { CORE_CHANNEL_IDS } from './channel-registry.js';
import type { AppointmentConfig, FeedRouteRule, RequestWaitPolicyConfig } from './config.js';

/*
 * Pure, deterministic IO Rules planner, validator, default builder, and legacy config lowerer
 * (docs/design/io-rules/README.md §1.1, §1.3, §1.4, §1.5).
 *
 * Zero I/O, zero SQLite, zero wall-clock calls (callers pass `now` explicitly when needed).
 */

export const MIN_AGENT_TIMEOUT_MS = 5_000;
export const MAX_AGENT_TIMEOUT_MS = 900_000;
export const DEFAULT_AGENT_TIMEOUT_MS = 120_000;
export const MIN_LIFECYCLE_AFTER_MS = 1_000;
export const MAX_EXPIRE_AFTER_MS = 7 * 86_400_000; // 7d
export const MAX_DEFAULT_ANSWER_AFTER_MS = MAX_EXPIRE_AFTER_MS - 1;
export const MAX_CHANNEL_INBOX_AFTER_MS = MAX_EXPIRE_AFTER_MS - 1;
export const MIN_RULE_PRIORITY = -1_000;
export const MAX_RULE_PRIORITY = 1_000;
export const MAX_RULE_STEPS = 16;
export const DEFAULT_NOTICE_BURST_MAX = 3;
export const DEFAULT_NOTICE_BURST_WINDOW_MS = 5 * 60_000;
export const MIN_NOTICE_BURST_WINDOW_MS = 1_000;
export const MAX_NOTICE_BURST_WINDOW_MS = 24 * 60 * 60_000;
export const MAX_NOTICE_BURST_COUNT = 100;
/** Maximum active session-authored IO rules per session (`IR-6`). */
export const MAX_SESSION_RULES_PER_SESSION = 5;
/** Maximum steps allowed in a single session-authored IO rule (`IR-6`). */
export const MAX_SESSION_RULE_STEPS = 4;
/** Minimum delay before a session-authored rule may push a request to a channel (`IR-6`). */
export const MIN_SESSION_CHANNEL_AFTER_MS = 10_000;

const USER_RULE_ID_RE = new RegExp(USER_RULE_ID_PATTERN);
const STORED_RULE_ID_RE = new RegExp(STORED_RULE_ID_PATTERN);
const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WHITESPACE_OR_CONTROL_RE = /[\s\x00-\x1f\x7f]/;

const ALL_EVENT_KINDS = new Set<string>(['request', 'approval', 'question', 'failed', 'finished', 'letter', 'stalled', 'notice', 'machine']);
const REQUEST_EVENTS = new Set<IoEventKind>(['request', 'approval', 'question']);
const APPROVAL_REQUEST_KINDS = new Set<RequestKind>(['tool_approval', 'file_change', 'permissions']);
const QUESTION_REQUEST_KINDS = new Set<RequestKind>(['question', 'elicitation']);
const ALL_REQUEST_KINDS = new Set<string>(['tool_approval', 'file_change', 'permissions', 'question', 'elicitation']);
const ALL_LETTER_KINDS = new Set<string>(['problem']);
const ALL_MACHINE_STATE_KINDS = new Set<string>(['maintenance', 'ready']);

/** The machine states `when.kinds` names. */
export function machineStateKindsOf(kinds: readonly IoRuleKind[]): MachineStateKind[] {
  return kinds.filter((k): k is MachineStateKind => ALL_MACHINE_STATE_KINDS.has(k));
}

/** Whether `when.kinds` lets a machine event into `state` through: a rule naming no machine state takes every one. */
export function machineStateAllowed(kinds: readonly IoRuleKind[] | undefined, state: MachineStateKind | undefined): boolean {
  if (!kinds) return true;
  const wanted = machineStateKindsOf(kinds);
  return wanted.length === 0 || (state !== undefined && wanted.includes(state));
}

/** The request kinds `when.kinds` names (it may also name letter kinds). */
export function requestKindsOf(kinds: readonly IoRuleKind[]): RequestKind[] {
  return kinds.filter((k): k is RequestKind => ALL_REQUEST_KINDS.has(k));
}

/** The letter kinds `when.kinds` names. */
export function letterKindsOf(kinds: readonly IoRuleKind[]): LetterKind[] {
  return kinds.filter((k): k is LetterKind => ALL_LETTER_KINDS.has(k));
}

/**
 * Whether `when.kinds` lets a letter of `letterKind` through: a rule naming no letter kind takes every letter
 * (as before letters had kinds); one naming some takes only letters of those kinds.
 */
export function letterKindAllowed(kinds: readonly IoRuleKind[] | undefined, letterKind: LetterKind | undefined): boolean {
  if (!kinds) return true;
  const wanted = letterKindsOf(kinds);
  return wanted.length === 0 || (letterKind !== undefined && wanted.includes(letterKind));
}
const AGENT_ANSWERABLE_KINDS: readonly RequestKind[] = ['tool_approval', 'file_change', 'question', 'elicitation'];
const ALL_RISK_LEVELS = new Set<string>(['low', 'medium', 'high']);

/** Critical recovery notices that also match any active rule whose `on` includes `'notice'` (§1.3). */
export const CRITICAL_RECOVERY_NOTICE_CODES: ReadonlySet<string> = new Set([
  'delivery_uncertain',
  'turn_cut',
  'request.expired_parked',
  'request.default_assumed',
  'request.answered_by_agent',
]);

const SOURCE_TIER: Readonly<Record<IoRuleSource, number>> = {
  runtime: 4,
  config: 3,
  legacy: 2,
  session: 1,
  default: 0,
};

/**
 * Deterministic namespace prefix for rules authored by `sessionKey` (`session:<8-hex-hash>:`).
 * Isolates session rule IDs from owner/other-session IDs so an agent cannot collide with or
 * probe foreign rule IDs (`IR-6`).
 */
export function sessionRuleIdPrefix(sessionKey: string): string {
  const hash = createHash('sha256').update(sessionKey, 'utf8').digest('hex').slice(0, 8);
  return `session:${hash}:`;
}

/**
 * Collect the exact set of channel destination keys (`channelDestinationKey`) named by active
 * owner-authored rules (`config`, `runtime`, and active lowered `legacy` `feed.routes`).
 * Session-authored rules may only target channel destinations already in this set (`IR-6`).
 */
export function collectOwnerChannelDestinations(
  rules: readonly LegacyLoweredIoRule[],
  now?: number,
): Set<string> {
  const allowed = new Set<string>();
  for (const rule of rules) {
    if (!rule.enabled || rule.revokedAt !== undefined) continue;
    if (now !== undefined && rule.expiresAt !== undefined && rule.expiresAt <= now) continue;
    const isOwnerRule =
      rule.source === 'config' ||
      rule.source === 'runtime' ||
      (rule.source === 'legacy' && rule.legacyRouteId !== undefined);
    if (!isOwnerRule) continue;
    if (rule.legacyFeedChannelTarget) {
      allowed.add(channelDestinationKey(rule.legacyFeedChannelTarget));
    }
    for (const step of rule.steps) {
      if (step.target.kind === 'channel') {
        allowed.add(channelDestinationKey(step.target));
      }
    }
  }
  return allowed;
}

/** Optional internal metadata attached to legacy-lowered `IoRule` objects (`IoRule` allows additional properties). */
export interface LegacyLoweredIoRule extends IoRule {
  /** Legacy `policy.requests` / `agents.*.requests` / `bindings[].requests` reminder schedule (may be `[]`). */
  legacyRemindAfterMs?: number[];
  /** Preserved `feed.routes[].id` so `feed_deliveries.rule_id` stays unchanged. */
  legacyRouteId?: string;
  /** Preserved `feed.routes[].push` mode (`'immediate'` or `'on_reminder'`). */
  legacyFeedPush?: 'immediate' | 'on_reminder';
  /** Preserved channel destination for dynamic legacy reminder expansion. */
  legacyFeedChannelTarget?: Extract<IoRuleTarget, { kind: 'channel' }>;
  /**
   * The `policy.appointments[].id` a lowered rule came from: only its name in `appointments.list|remove`; the rule is
   * matched, delivered and answered as any other rule.
   */
  legacyAppointmentId?: string;
}

/**
 * The conditions of the ordinary rules an appointment becomes. An appointment named sessions and agents as
 * alternatives (either matched); a rule's conditions all hold, so a scope naming both becomes two rules: the first
 * keeps the sessions, the second (`appointmentAgentsRuleId`) the agents. Every other condition is shared.
 */
export function appointmentRuleConditions(when: IoRuleCondition): IoRuleCondition[] {
  const hasSessions = when.sessions !== undefined && when.sessions.length > 0;
  const hasAgents = when.agents !== undefined && when.agents.length > 0;
  if (!hasSessions || !hasAgents) return [when];
  const { agents, ...sessionsOnly } = when;
  const { sessions: _sessions, ...agentsOnly } = when;
  return [sessionsOnly, { ...agentsOnly, agents: [...agents!] }];
}

/** The id of the second rule `appointmentRuleConditions` makes, for the agents an appointment named. */
export function appointmentAgentsRuleId(id: string): string {
  return id.includes(':') ? `${id}:agents` : `${id.slice(0, 57)}.agents`;
}

/** Sanitize/hash an arbitrary string into a safe segment (`[A-Za-z0-9][A-Za-z0-9._-]{0,63}`). */
export function normalizeLegacySegment(raw: string): string {
  if (SAFE_SEGMENT_RE.test(raw)) return raw;
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 12);
  const slug = raw
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/-+$/, '')
    .slice(0, 32);
  return slug ? `${slug}-${hash}` : `h-${hash}`;
}

/**
 * Synthesize a canonical legacy binding rule ID (`legacy:binding:<norm>:requests` or
 * `legacy:host-binding:<norm>:requests`) that strictly satisfies `STORED_RULE_ID_PATTERN`
 * for any arbitrary `Binding.id`, while `when.bindings` preserves the raw `Binding.id`.
 */
export function normalizeBindingRuleId(prefix: 'binding' | 'host-binding', rawBindingId: string): string {
  const norm = normalizeLegacySegment(rawBindingId);
  const id = `legacy:${prefix}:${norm}:requests`;
  // Defensive invariant check: must always satisfy STORED_RULE_ID_PATTERN.
  if (!STORED_RULE_ID_RE.test(id)) {
    const hash = createHash('sha256').update(rawBindingId).digest('hex').slice(0, 16);
    return `legacy:${prefix}:h-${hash}:requests`;
  }
  return id;
}

export interface ValidateRuleDraftOptions {
  /** Require an explicit `draft.id` (e.g. config load). When false, `generatedId` is used if omitted. */
  requireId?: boolean;
  /** Fallback user ID when `draft.id` is omitted (must satisfy `USER_RULE_ID_PATTERN`). */
  generatedId?: string;
  /** Current epoch ms (used to convert `ttlMs` and validate `expiresAt > now`). */
  now?: number;
  /** Core reserved channel IDs to reject (defaults to `CORE_CHANNEL_IDS`). */
  coreChannelIds?: readonly string[];
  /** Optional delegate session validator for `target.kind === 'agent'`. Returns an error string on refusal. */
  validateDelegateSession?: (sessionKey: string, standing: IoRuleStanding) => string | undefined;
  /** Optional env substitution hook for config-loaded channel fields (`account`, `conversationId`, `threadId`). */
  resolveEnv?: (value: string, field: string) => string;
  /** Existing rule IDs to reject with `conflict`. */
  existingIds?: ReadonlySet<string>;
}

export interface ValidatedRuleDraft {
  id: string;
  label?: string;
  enabled: boolean;
  priority: number;
  on: IoEventKind[];
  when?: IoRuleCondition;
  steps: IoRuleStep[];
  expiresAt?: number;
}

export type RuleValidationResult =
  | { ok: true; value: ValidatedRuleDraft }
  | { ok: false; code: 'bad_request' | 'conflict' | 'high_risk_human_only'; message: string };

function bad(message: string): RuleValidationResult {
  return { ok: false, code: 'bad_request', message };
}

/**
 * Pure validator & normalizer for `IoRuleDraft` (used by config load and `rules.add`).
 * Enforces every static and safety rule in `docs/design/io-rules/README.md` §1.1.
 */
export function validateRuleDraft(draft: IoRuleDraft, opts: ValidateRuleDraftOptions = {}): RuleValidationResult {
  if (!draft || typeof draft !== 'object') return bad('rule draft must be an object');

  // 1. ID validation
  let id: string;
  if (draft.id !== undefined) {
    if (typeof draft.id !== 'string' || !USER_RULE_ID_RE.test(draft.id)) {
      return bad(`invalid rule id ${JSON.stringify(draft.id)} (must match ${USER_RULE_ID_PATTERN}; ":" is reserved)`);
    }
    id = draft.id;
  } else {
    if (opts.requireId) return bad('rule.id is required');
    if (!opts.generatedId || !USER_RULE_ID_RE.test(opts.generatedId)) {
      return bad('rule.id is required when no valid generatedId is provided');
    }
    id = opts.generatedId;
  }
  if (opts.existingIds?.has(id)) {
    return { ok: false, code: 'conflict', message: `rule id ${JSON.stringify(id)} already exists` };
  }

  // 2. Label, enabled, priority
  let label: string | undefined;
  if (draft.label !== undefined) {
    if (typeof draft.label !== 'string' || draft.label.length < 1 || draft.label.length > 64 || CONTROL_CHAR_RE.test(draft.label)) {
      return bad('rule.label must be 1..64 characters without control characters');
    }
    label = draft.label;
  }

  const enabled = draft.enabled ?? true;
  if (typeof enabled !== 'boolean') return bad('rule.enabled must be a boolean');

  const priority = draft.priority ?? 0;
  if (!Number.isSafeInteger(priority) || priority < MIN_RULE_PRIORITY || priority > MAX_RULE_PRIORITY) {
    return bad(`rule.priority must be an integer in [${MIN_RULE_PRIORITY}, ${MAX_RULE_PRIORITY}]`);
  }

  // 3. TTL / expiresAt
  if (draft.ttlMs !== undefined && draft.expiresAt !== undefined) {
    return bad('specify either ttlMs or expiresAt, not both');
  }
  let expiresAt: number | undefined;
  if (draft.ttlMs !== undefined) {
    if (!Number.isSafeInteger(draft.ttlMs) || draft.ttlMs < 1_000) {
      return bad('rule.ttlMs must be an integer >= 1000');
    }
    if (opts.now === undefined || !Number.isFinite(opts.now)) {
      return bad('now must be provided to resolve ttlMs');
    }
    expiresAt = Math.trunc(opts.now) + draft.ttlMs;
  } else if (draft.expiresAt !== undefined) {
    if (typeof draft.expiresAt !== 'number' || !Number.isFinite(draft.expiresAt)) {
      return bad('rule.expiresAt must be a finite number');
    }
    if (opts.now !== undefined && draft.expiresAt <= opts.now) {
      return bad('rule.expiresAt must be in the future');
    }
    expiresAt = Math.trunc(draft.expiresAt);
  }

  // 4. Event list (`on`)
  if (!Array.isArray(draft.on) || draft.on.length === 0) {
    return bad('rule.on must be a non-empty array of event kinds');
  }
  const on: IoEventKind[] = [];
  for (const ev of draft.on) {
    if (typeof ev !== 'string' || !ALL_EVENT_KINDS.has(ev)) {
      return bad(`invalid event kind ${JSON.stringify(ev)} in rule.on`);
    }
    if (!on.includes(ev as IoEventKind)) on.push(ev as IoEventKind);
  }
  const hasRequestEvent = on.some((e) => REQUEST_EVENTS.has(e));
  const hasNoticeEvent = on.some((e) => !REQUEST_EVENTS.has(e));
  const isNoticeOnly = !hasRequestEvent;
  const isMixedRule = hasRequestEvent && hasNoticeEvent;

  // 5. Condition (`when`)
  let normalizedWhen: IoRuleCondition | undefined;
  if (draft.when !== undefined) {
    if (typeof draft.when !== 'object' || draft.when === null) return bad('rule.when must be an object');
    const w = draft.when;
    const out: IoRuleCondition = {};

    const normStringList = (arr: readonly string[] | undefined, field: string): string[] | undefined => {
      if (arr === undefined) return undefined;
      if (!Array.isArray(arr) || arr.length === 0) {
        throw new Error(`when.${field} must be a non-empty array`);
      }
      const res: string[] = [];
      for (const item of arr) {
        if (typeof item !== 'string' || !item.trim()) {
          throw new Error(`when.${field} entries must be non-empty strings`);
        }
        const trimmed = item.trim();
        if (!res.includes(trimmed)) res.push(trimmed);
      }
      return res;
    };

    try {
      const sessions = normStringList(w.sessions, 'sessions');
      if (sessions) {
        for (const pat of sessions) {
          if (pat.endsWith('*') && pat.slice(0, -1).length === 0) {
            throw new Error(
              'when.sessions wildcard pattern must have a non-empty prefix before "*" (bare "*" is not allowed; omit when.sessions for wildcard rules)',
            );
          }
        }
        out.sessions = sessions;
      }
      const agents = normStringList(w.agents, 'agents');
      if (agents) out.agents = agents;
      const bindings = normStringList(w.bindings, 'bindings');
      if (bindings) out.bindings = bindings;
    } catch (err) {
      return bad((err as Error).message);
    }

    // `when.origin` ("hosted" | "observed") is no longer a condition (a session the host started and one
    // it follows are one kind of session). A stored or sent rule that still carries it loads with the field dropped.
    if (w.watched !== undefined) {
      if (typeof w.watched !== 'boolean') {
        return bad('when.watched must be a boolean');
      }
      out.watched = w.watched;
    }

    if (w.hasWaiter !== undefined) {
      if (typeof w.hasWaiter !== 'boolean') {
        return bad('when.hasWaiter must be a boolean');
      }
      out.hasWaiter = w.hasWaiter;
    }

    if (w.kinds !== undefined) {
      if (!Array.isArray(w.kinds) || w.kinds.length === 0) {
        return bad('when.kinds must be a non-empty array');
      }
      const kinds: IoRuleKind[] = [];
      for (const k of w.kinds) {
        if (typeof k !== 'string' || (!ALL_REQUEST_KINDS.has(k) && !ALL_LETTER_KINDS.has(k) && !ALL_MACHINE_STATE_KINDS.has(k))) {
          return bad(`invalid kind ${JSON.stringify(k)} in when.kinds (a request kind, a letter kind: problem, or a machine state: maintenance, ready)`);
        }
        if (ALL_LETTER_KINDS.has(k) && !on.includes('letter')) {
          return bad(`when.kinds ${JSON.stringify(k)} is a letter kind: rule.on must include "letter"`);
        }
        if (ALL_MACHINE_STATE_KINDS.has(k) && !on.includes('machine')) {
          return bad(`when.kinds ${JSON.stringify(k)} is a machine state: rule.on must include "machine"`);
        }
        if (!kinds.includes(k as IoRuleKind)) kinds.push(k as IoRuleKind);
      }
      out.kinds = kinds;
    }

    if (w.minRisk !== undefined) {
      if (typeof w.minRisk !== 'string' || !ALL_RISK_LEVELS.has(w.minRisk)) {
        return bad(`invalid when.minRisk ${JSON.stringify(w.minRisk)}`);
      }
      out.minRisk = w.minRisk;
    }
    if (w.maxRisk !== undefined) {
      if (typeof w.maxRisk !== 'string' || !ALL_RISK_LEVELS.has(w.maxRisk)) {
        return bad(`invalid when.maxRisk ${JSON.stringify(w.maxRisk)}`);
      }
      out.maxRisk = w.maxRisk;
    }
    if (out.minRisk !== undefined && out.maxRisk !== undefined && riskRank(out.minRisk) > riskRank(out.maxRisk)) {
      return bad(`when.minRisk (${out.minRisk}) cannot exceed when.maxRisk (${out.maxRisk})`);
    }

    if (w.minDurationMs !== undefined) {
      if (!Number.isSafeInteger(w.minDurationMs) || w.minDurationMs < 0) {
        return bad('when.minDurationMs must be a non-negative integer');
      }
      if (!on.includes('finished')) {
        return bad('when.minDurationMs requires "finished" in rule.on');
      }
      out.minDurationMs = w.minDurationMs;
    }

    if (Object.keys(out).length > 0) normalizedWhen = out;
  }

  // 6. Steps
  if (!Array.isArray(draft.steps) || draft.steps.length === 0 || draft.steps.length > MAX_RULE_STEPS) {
    return bad(`rule.steps must contain 1..${MAX_RULE_STEPS} steps`);
  }

  const coreChannels = opts.coreChannelIds ?? CORE_CHANNEL_IDS;
  const normalizedSteps: IoRuleStep[] = [];
  const expireAfterList: number[] = [];
  const defaultAnswerAfterList: number[] = [];
  let hasAgentAnswerStep = false;
  /** A step that asks the agent above the session (it needs no scope: each session's own upstream). */
  let hasUpstreamAnswerStep = false;

  for (let i = 0; i < draft.steps.length; i++) {
    const rawStep = draft.steps[i]!;
    if (!rawStep || typeof rawStep !== 'object' || !rawStep.target || typeof rawStep.target !== 'object') {
      return bad(`steps[${i}] must be an object with a target`);
    }
    const where = `steps[${i}]`;
    const afterMs = parseRuleDuration(rawStep.after ?? 0);
    if (afterMs === undefined) {
      return bad(`${where}.after is not a valid duration`);
    }

    const target = rawStep.target;
    if (rawStep.burst !== undefined && target.kind !== 'channel') {
      return bad(`${where}.burst is only allowed on channel steps`);
    }
    if (target.kind === 'inbox') {
      if (rawStep.timeout !== undefined) return bad(`${where}.timeout is only allowed on agent answer steps`);
      if (afterMs > MAX_CHANNEL_INBOX_AFTER_MS) {
        return bad(`${where}.after must be strictly less than ${formatRuleDuration(MAX_EXPIRE_AFTER_MS)}`);
      }
      if (rawStep.standing !== undefined && rawStep.standing !== 'observe' && rawStep.standing !== 'answer') {
        return bad(`${where}.standing must be "observe" or "answer"`);
      }
      // On mixed request+notice rules, preserve omitted `standing` so `planIoEvent` resolves
      // `'answer'` for requests and `'observe'` for notices without baking `'answer'` onto notices.
      const standing: IoRuleStanding | undefined =
        rawStep.standing ?? (isMixedRule ? undefined : hasRequestEvent ? 'answer' : 'observe');
      if (isNoticeOnly) {
        if (afterMs > 0) return bad(`${where}.after must be 0 on notice-only rules`);
        if (standing === 'answer') return bad(`${where}.standing "answer" is not allowed on notice-only rules`);
      }
      normalizedSteps.push({
        after: afterMs,
        target: { kind: 'inbox' },
        ...(standing !== undefined ? { standing } : {}),
      });
      continue;
    }

    if (target.kind === 'upstream' && rawStep.standing === 'answer') {
      hasUpstreamAnswerStep = true;
      // A request goes first to the agent above its session (its dispatcher): answered as an agent answers
      // (`standing: "answer"`, with its time), and its later steps still reach the person.
      if (!hasRequestEvent) return bad(`${where}: an upstream answer step requires a request event in rule.on`);
      if (afterMs > 0) return bad(`${where}.after must be 0 for upstream target`);
      const timeoutMs = parseRuleDuration(rawStep.timeout ?? DEFAULT_AGENT_TIMEOUT_MS);
      if (timeoutMs === undefined || timeoutMs < MIN_AGENT_TIMEOUT_MS || timeoutMs > MAX_AGENT_TIMEOUT_MS) {
        return bad(`${where}.timeout must be in [${MIN_AGENT_TIMEOUT_MS}, ${MAX_AGENT_TIMEOUT_MS}] ms`);
      }
      normalizedSteps.push({ after: 0, target: { kind: 'upstream' }, standing: 'answer', timeout: timeoutMs });
      continue;
    }

    if (target.kind === 'upstream') {
      if (rawStep.timeout !== undefined) return bad(`${where}.timeout is only allowed on agent answer steps`);
      if (!hasNoticeEvent) return bad(`${where}: upstream target requires at least one notice event in rule.on`);
      if (afterMs > 0) return bad(`${where}.after must be 0 for upstream target`);
      if (rawStep.standing !== undefined && rawStep.standing !== 'observe') {
        return bad(`${where}.standing must be "observe" for upstream target`);
      }
      normalizedSteps.push({
        after: 0,
        target: { kind: 'upstream' },
        standing: 'observe',
      });
      continue;
    }

    if (target.kind === 'affected') {
      if (rawStep.timeout !== undefined) return bad(`${where}.timeout is only allowed on agent answer steps`);
      if (!hasNoticeEvent) return bad(`${where}: affected target requires at least one notice event in rule.on`);
      if (afterMs > 0) return bad(`${where}.after must be 0 for affected target`);
      if (rawStep.standing !== undefined && rawStep.standing !== 'observe') {
        return bad(`${where}.standing must be "observe" for affected target`);
      }
      normalizedSteps.push({ after: 0, target: { kind: 'affected' }, standing: 'observe' });
      continue;
    }

    if (target.kind === 'channel') {
      if (rawStep.timeout !== undefined) return bad(`${where}.timeout is only allowed on agent answer steps`);
      const ch = target.channel;
      if (typeof ch !== 'string' || !ch.trim() || WHITESPACE_OR_CONTROL_RE.test(ch)) {
        return bad(`${where}.target.channel must be a non-empty channel id without whitespace or control characters`);
      }
      if (coreChannels.includes(ch)) {
        return bad(`${where}.target.channel ${JSON.stringify(ch)} is a reserved core channel id`);
      }
      const resolveOptField = (val: string | undefined, key: 'account' | 'conversationId' | 'threadId'): string | undefined => {
        if (val === undefined) return undefined;
        if (typeof val !== 'string' || !val) throw new Error(`${where}.target.${key} must be a non-empty string`);
        const resolved = opts.resolveEnv ? opts.resolveEnv(val, `${where}.target.${key}`) : val;
        if (!resolved || CONTROL_CHAR_RE.test(resolved)) {
          throw new Error(`${where}.target.${key} must be a non-empty string without control characters`);
        }
        return resolved;
      };
      let account: string | undefined;
      let conversationId: string | undefined;
      let threadId: string | undefined;
      try {
        account = resolveOptField(target.account, 'account');
        conversationId = resolveOptField(target.conversationId, 'conversationId');
        threadId = resolveOptField(target.threadId, 'threadId');
      } catch (err) {
        return bad((err as Error).message);
      }

      let normalizedBurst: { maxPerWindow: number; window: number } | undefined;
      if (rawStep.burst !== undefined) {
        if (typeof rawStep.burst !== 'object' || rawStep.burst === null || Array.isArray(rawStep.burst)) {
          return bad(`${where}.burst must be an object`);
        }
        const rawMax = rawStep.burst.maxPerWindow ?? DEFAULT_NOTICE_BURST_MAX;
        if (typeof rawMax !== 'number' || !Number.isInteger(rawMax) || rawMax < 1 || rawMax > MAX_NOTICE_BURST_COUNT) {
          return bad(`${where}.burst.maxPerWindow must be an integer in [1, ${MAX_NOTICE_BURST_COUNT}]`);
        }
        const rawWin = parseRuleDuration(rawStep.burst.window ?? DEFAULT_NOTICE_BURST_WINDOW_MS);
        if (rawWin === undefined || rawWin < MIN_NOTICE_BURST_WINDOW_MS || rawWin > MAX_NOTICE_BURST_WINDOW_MS) {
          return bad(`${where}.burst.window must be in [${MIN_NOTICE_BURST_WINDOW_MS}, ${MAX_NOTICE_BURST_WINDOW_MS}] ms`);
        }
        normalizedBurst = { maxPerWindow: rawMax, window: rawWin };
      }

      if (afterMs > MAX_CHANNEL_INBOX_AFTER_MS) {
        return bad(`${where}.after must be strictly less than ${formatRuleDuration(MAX_EXPIRE_AFTER_MS)}`);
      }
      if (rawStep.standing !== undefined && rawStep.standing !== 'observe' && rawStep.standing !== 'answer') {
        return bad(`${where}.standing must be "observe" or "answer"`);
      }
      const standing: IoRuleStanding | undefined =
        rawStep.standing ?? (isMixedRule ? undefined : hasRequestEvent ? 'answer' : 'observe');
      if (isNoticeOnly) {
        if (afterMs > 0) return bad(`${where}.after must be 0 on notice-only rules`);
        if (standing === 'answer') return bad(`${where}.standing "answer" is not allowed on notice-only rules`);
      }
      normalizedSteps.push({
        after: afterMs,
        target: {
          kind: 'channel',
          channel: ch,
          ...(account !== undefined ? { account } : {}),
          ...(conversationId !== undefined ? { conversationId } : {}),
          ...(threadId !== undefined ? { threadId } : {}),
        },
        ...(standing !== undefined ? { standing } : {}),
        ...(normalizedBurst !== undefined ? { burst: normalizedBurst } : {}),
      });
      continue;
    }

    if (target.kind === 'agent') {
      // A role (feature `session.role.address`, SI-12): `{ kind: "agent", role }`, or a session key written as `role:<label>`;
      // resolved to the role's live holder when an event is planned, so no session is checked here.
      const rawRole = 'role' in target ? target.role : undefined;
      if (rawRole !== undefined && 'sessionKey' in target) return bad(`${where}.target names a role or a sessionKey, not both`);
      const role = typeof rawRole === 'string' ? rawRole.trim().replace(/\s+/g, ' ') : rawRole === undefined ? undefined : '';
      if (role !== undefined && (!role || CONTROL_CHAR_RE.test(role) || role.length > 200)) {
        return bad(`${where}.target.role must be a non-empty label`);
      }
      const sessionKey = role !== undefined ? `role:${role}` : 'sessionKey' in target && typeof target.sessionKey === 'string' ? target.sessionKey.trim() : '';
      if (!sessionKey || CONTROL_CHAR_RE.test(sessionKey)) {
        return bad(`${where}.target.sessionKey must be a non-empty string`);
      }
      const isRole = sessionKey.startsWith('role:');
      if (isRole && !sessionKey.slice('role:'.length).trim()) return bad(`${where}.target.sessionKey: role:<label> needs a label`);
      const agentTarget: IoRuleTarget = role !== undefined ? { kind: 'agent', role } : { kind: 'agent', sessionKey };
      if (rawStep.standing === undefined) {
        return bad(`${where}.standing is required when target.kind is "agent"`);
      }
      if (rawStep.standing !== 'observe' && rawStep.standing !== 'answer') {
        return bad(`${where}.standing must be "observe" or "answer"`);
      }
      const standing = rawStep.standing;

      if (standing === 'answer') {
        hasAgentAnswerStep = true;
        if (!hasRequestEvent) {
          return bad(`${where}: agent target with standing "answer" requires at least one request event in rule.on`);
        }
        if (afterMs !== 0) {
          return bad(`${where}.after must be 0 for agent target with standing "answer"`);
        }
        if (sessionKey.startsWith('run:')) {
          return bad(`${where}.target.sessionKey: task run sessions ("run:*") cannot be granted answer standing`);
        }
        const timeoutMs = parseRuleDuration(rawStep.timeout ?? DEFAULT_AGENT_TIMEOUT_MS);
        if (timeoutMs === undefined || timeoutMs < MIN_AGENT_TIMEOUT_MS || timeoutMs > MAX_AGENT_TIMEOUT_MS) {
          return bad(`${where}.timeout must be in [${MIN_AGENT_TIMEOUT_MS}, ${MAX_AGENT_TIMEOUT_MS}] ms`);
        }
        const delegateErr = isRole ? undefined : opts.validateDelegateSession?.(sessionKey, 'answer');
        if (delegateErr) return bad(delegateErr);
        normalizedSteps.push({
          after: 0,
          target: agentTarget,
          standing: 'answer',
          timeout: timeoutMs,
        });
      } else {
        if (rawStep.timeout !== undefined) {
          return bad(`${where}.timeout is only allowed on agent answer steps`);
        }
        if (isNoticeOnly && afterMs > 0) {
          return bad(`${where}.after must be 0 on notice-only rules`);
        }
        if (afterMs > MAX_CHANNEL_INBOX_AFTER_MS) {
          return bad(`${where}.after must be strictly less than ${formatRuleDuration(MAX_EXPIRE_AFTER_MS)}`);
        }
        const delegateErr = isRole ? undefined : opts.validateDelegateSession?.(sessionKey, 'observe');
        if (delegateErr) return bad(delegateErr);
        normalizedSteps.push({
          after: afterMs,
          target: agentTarget,
          standing: 'observe',
        });
      }
      continue;
    }

    if (target.kind === 'default_answer') {
      if (rawStep.standing !== undefined) return bad(`${where}.standing must be omitted for default_answer`);
      if (rawStep.timeout !== undefined) return bad(`${where}.timeout must be omitted for default_answer`);
      if (isNoticeOnly) return bad(`${where}: default_answer is not allowed on notice-only rules`);
      if (defaultAnswerAfterList.length > 0) {
        return bad(`${where}: at most one default_answer step is allowed per rule`);
      }
      if (afterMs < MIN_LIFECYCLE_AFTER_MS || afterMs > MAX_DEFAULT_ANSWER_AFTER_MS) {
        return bad(`${where}.after for default_answer must be in [${MIN_LIFECYCLE_AFTER_MS}, ${MAX_DEFAULT_ANSWER_AFTER_MS}] ms`);
      }
      defaultAnswerAfterList.push(afterMs);
      normalizedSteps.push({ after: afterMs, target: { kind: 'default_answer' } });
      continue;
    }

    if (target.kind === 'expire') {
      if (rawStep.standing !== undefined) return bad(`${where}.standing must be omitted for expire`);
      if (rawStep.timeout !== undefined) return bad(`${where}.timeout must be omitted for expire`);
      if (isNoticeOnly) return bad(`${where}: expire is not allowed on notice-only rules`);
      if (expireAfterList.length > 0) {
        return bad(`${where}: at most one expire step is allowed per rule`);
      }
      if (afterMs < MIN_LIFECYCLE_AFTER_MS || afterMs > MAX_EXPIRE_AFTER_MS) {
        return bad(`${where}.after for expire must be in [${MIN_LIFECYCLE_AFTER_MS}, ${MAX_EXPIRE_AFTER_MS}] ms`);
      }
      expireAfterList.push(afterMs);
      normalizedSteps.push({ after: afterMs, target: { kind: 'expire' } });
      continue;
    }

    return bad(`${where}.target.kind is invalid`);
  }

  // 7. Cross-step lifecycle check: default_answer.after < expire.after within the same rule
  if (defaultAnswerAfterList.length > 0 && expireAfterList.length > 0) {
    const earliestExpire = Math.min(...expireAfterList);
    for (const defMs of defaultAnswerAfterList) {
      if (defMs >= earliestExpire) {
        return bad(`default_answer.after (${defMs}ms) must be strictly less than expire.after (${earliestExpire}ms)`);
      }
    }
  }

  // 8a. An upstream answer step: what only a person answers is never put to the agent above (RQ-6).
  if (hasUpstreamAnswerStep && !hasAgentAnswerStep) {
    if (normalizedWhen?.kinds?.includes('permissions')) {
      return bad('request kind "permissions" is forbidden on agent answer rules (human-only, RQ-6)');
    }
    if (normalizedWhen?.maxRisk === 'high') {
      return { ok: false, code: 'high_risk_human_only', message: 'when.maxRisk "high" is forbidden on agent answer rules (high-risk requests are human-only, RQ-6)' };
    }
  }

  // 8. Rule-wide constraints when any step grants agent `standing: 'answer'` (§1.1 #3)
  if (hasAgentAnswerStep) {
    const hasScope =
      (normalizedWhen?.sessions?.length ?? 0) > 0 ||
      (normalizedWhen?.agents?.length ?? 0) > 0 ||
      (normalizedWhen?.bindings?.length ?? 0) > 0;
    if (!hasScope) {
      return bad('agent target with standing "answer" requires at least one of when.sessions, when.agents, or when.bindings');
    }
    if (normalizedWhen?.kinds?.includes('permissions')) {
      return bad('request kind "permissions" is forbidden on agent answer rules (human-only, RQ-6)');
    }
    if (normalizedWhen?.maxRisk === 'high') {
      return {
        ok: false,
        code: 'high_risk_human_only',
        message: 'when.maxRisk "high" is forbidden on agent answer rules (high-risk requests are human-only, RQ-6)',
      };
    }
    const effectiveMaxRisk: 'low' | 'medium' = normalizedWhen?.maxRisk ?? 'low';
    if (normalizedWhen?.minRisk !== undefined && riskRank(normalizedWhen.minRisk) > riskRank(effectiveMaxRisk)) {
      return bad(`when.minRisk (${normalizedWhen.minRisk}) cannot exceed effective agent maxRisk (${effectiveMaxRisk})`);
    }
    normalizedWhen = { ...normalizedWhen, maxRisk: effectiveMaxRisk };
  }

  return {
    ok: true,
    value: {
      id,
      ...(label !== undefined ? { label } : {}),
      enabled,
      priority,
      on,
      ...(normalizedWhen !== undefined ? { when: normalizedWhen } : {}),
      steps: normalizedSteps,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    },
  };
}

export interface ValidateSessionRuleDraftOptions {
  /** Exact session key of the calling agent; `when.sessions` is forced to `[callerSession]`. */
  callerSession: string;
  /** Channel destinations (`channelDestinationKey`) named by active owner rules in this tenant. */
  allowedChannelDestinations: ReadonlySet<string>;
  /** Existing active stored rule IDs owned by `callerSession` (with `session:<hash>:` prefix). */
  existingSessionRuleIds?: ReadonlySet<string>;
  /** Fallback suffix (matching `USER_RULE_ID_PATTERN`) when `draft.id` is omitted. */
  generatedSuffix: string;
  /** Current epoch ms (for `ttlMs` / `expiresAt`). */
  now?: number;
  /** Core reserved channel IDs to reject. */
  coreChannelIds?: readonly string[];
}

export type SessionRuleValidationResult =
  | { ok: true; value: ValidatedRuleDraft }
  | { ok: false; code: 'bad_request' | 'conflict' | 'forbidden'; message: string };

/**
 * Validate and normalize a session-authored IO rule (`IR-6`):
 * - Scope forced strictly to `[callerSession]`; any other session, wildcard/prefix, `agents`, or
 *   `bindings` is refused (`forbidden`).
 * - Targets restricted to `inbox` and `channel` destinations already named by an active owner rule
 *   (exact `(channel, account, conversationId, threadId)` match). Refuses `agent`, `upstream`,
 *   `default_answer`, `expire`, and custom `burst` (`forbidden`).
 * - Bounded steps (`<= MAX_SESSION_RULE_STEPS`) and minimum `10s` `after` on request channel steps.
 * - Namespaces stored rule ID under `session:<sha256(callerSession).slice(0,8)>:<id>`.
 */
export function validateSessionRuleDraft(
  draft: IoRuleDraft,
  opts: ValidateSessionRuleDraftOptions,
): SessionRuleValidationResult {
  if (!draft || typeof draft !== 'object') {
    return { ok: false, code: 'bad_request', message: 'rule draft must be an object' };
  }
  const caller = opts.callerSession.trim();
  if (!caller) {
    return { ok: false, code: 'forbidden', message: 'session rules require a mapped caller session' };
  }

  // 1. Scope guard: refuse any foreign session, wildcard/prefix, agent, or binding filter.
  if (draft.when !== undefined) {
    if (!draft.when || typeof draft.when !== 'object') {
      return { ok: false, code: 'bad_request', message: 'rule.when must be an object' };
    }
    if (draft.when.agents !== undefined) {
      return { ok: false, code: 'forbidden', message: 'session rules cannot scope by when.agents; scope is fixed to your own session' };
    }
    if (draft.when.bindings !== undefined) {
      return { ok: false, code: 'forbidden', message: 'session rules cannot scope by when.bindings; scope is fixed to your own session' };
    }
    if (draft.when.sessions !== undefined) {
      if (!Array.isArray(draft.when.sessions) || draft.when.sessions.length === 0) {
        return { ok: false, code: 'bad_request', message: 'rule.when.sessions must be a non-empty array' };
      }
      if (draft.when.sessions.length !== 1) {
        return { ok: false, code: 'forbidden', message: `session rules may only scope to your own session (${caller})` };
      }
      const rawSess = typeof draft.when.sessions[0] === 'string' ? draft.when.sessions[0].trim() : '';
      if (rawSess.includes('*') || rawSess !== caller) {
        return { ok: false, code: 'forbidden', message: `session rules may only scope to your own session (${caller}); prefixes and other sessions are forbidden` };
      }
    }
  }

  // 2. Step count, target, standing, burst, and minimum channel delay guards.
  if (!Array.isArray(draft.steps) || draft.steps.length === 0) {
    return { ok: false, code: 'bad_request', message: 'rule.steps must be a non-empty array' };
  }
  if (draft.steps.length > MAX_SESSION_RULE_STEPS) {
    return { ok: false, code: 'bad_request', message: `session rules allow at most ${MAX_SESSION_RULE_STEPS} steps` };
  }

  const hasRequestEvent = Array.isArray(draft.on) && draft.on.some((e) => REQUEST_EVENTS.has(e));
  const sanitizedSteps: IoRuleStep[] = [];

  for (let i = 0; i < draft.steps.length; i++) {
    const step = draft.steps[i];
    if (!step || typeof step !== 'object' || !step.target || typeof step.target !== 'object') {
      return { ok: false, code: 'bad_request', message: `steps[${i}].target must be an object` };
    }
    const kind = step.target.kind;
    if (kind === 'agent') {
      return { ok: false, code: 'forbidden', message: `steps[${i}]: session rules cannot target another agent` };
    }
    if (kind === 'default_answer') {
      return { ok: false, code: 'forbidden', message: `steps[${i}]: session rules cannot use default_answer` };
    }
    if (kind === 'expire') {
      return { ok: false, code: 'forbidden', message: `steps[${i}]: session rules cannot use expire (would suppress owner rule steps)` };
    }
    if (kind === 'upstream' || kind === 'affected') {
      return { ok: false, code: 'forbidden', message: `steps[${i}]: session rules may only target inbox or an owner-named channel destination` };
    }
    if (kind !== 'inbox' && kind !== 'channel') {
      return { ok: false, code: 'bad_request', message: `steps[${i}].target.kind is invalid` };
    }
    if (step.burst !== undefined) {
      return { ok: false, code: 'forbidden', message: `steps[${i}]: session rules cannot customize burst folding; owner/host burst folding applies` };
    }
    if (kind === 'channel') {
      const ch = typeof step.target.channel === 'string' ? step.target.channel.trim() : '';
      const account = step.target.account !== undefined ? step.target.account.trim() : undefined;
      const conversationId = step.target.conversationId !== undefined ? step.target.conversationId.trim() : undefined;
      const threadId = step.target.threadId !== undefined ? step.target.threadId.trim() : undefined;
      if (!ch) {
        return { ok: false, code: 'bad_request', message: `steps[${i}].target.channel must be a non-empty string` };
      }
      if (
        (step.target.account !== undefined && !account) ||
        (step.target.conversationId !== undefined && !conversationId) ||
        (step.target.threadId !== undefined && !threadId)
      ) {
        return { ok: false, code: 'bad_request', message: `steps[${i}].target optional channel fields must be non-empty` };
      }
      const normalizedTarget: Extract<IoRuleTarget, { kind: 'channel' }> = {
        kind: 'channel',
        channel: ch,
        ...(account !== undefined ? { account } : {}),
        ...(conversationId !== undefined ? { conversationId } : {}),
        ...(threadId !== undefined ? { threadId } : {}),
      };
      const key = channelDestinationKey(normalizedTarget);
      if (!opts.allowedChannelDestinations.has(key)) {
        return {
          ok: false,
          code: 'forbidden',
          message: `steps[${i}]: channel destination is not named by an active owner rule in this tenant`,
        };
      }
      if (hasRequestEvent) {
        const afterMs = parseRuleDuration(step.after ?? 0);
        if (afterMs === undefined) {
          return { ok: false, code: 'bad_request', message: `steps[${i}].after must be a valid non-negative duration` };
        }
        if (afterMs < MIN_SESSION_CHANNEL_AFTER_MS) {
          return {
            ok: false,
            code: 'bad_request',
            message: `steps[${i}].after for channel steps on request session rules must be at least ${formatRuleDuration(MIN_SESSION_CHANNEL_AFTER_MS)}`,
          };
        }
      }
      sanitizedSteps.push({ ...step, target: normalizedTarget });
      continue;
    }
    sanitizedSteps.push(step);
  }

  // 3. Force exact caller session scope and normalized channel fields before standard rule validation.
  const forcedDraft: IoRuleDraft = {
    ...draft,
    when: {
      ...(draft.when ?? {}),
      sessions: [caller],
    },
    steps: sanitizedSteps,
  };

  const base = validateRuleDraft(forcedDraft, {
    requireId: false,
    generatedId: opts.generatedSuffix,
    ...(opts.now !== undefined ? { now: opts.now } : {}),
    ...(opts.coreChannelIds !== undefined ? { coreChannelIds: opts.coreChannelIds } : {}),
  });
  if (!base.ok) {
    return {
      ok: false,
      code: base.code === 'high_risk_human_only' ? 'forbidden' : base.code,
      message: base.message,
    };
  }

  const namespacedId = `${sessionRuleIdPrefix(caller)}${base.value.id}`;
  if (!STORED_RULE_ID_RE.test(namespacedId)) {
    return { ok: false, code: 'bad_request', message: `invalid rule id ${JSON.stringify(base.value.id)}` };
  }
  if (opts.existingSessionRuleIds?.has(namespacedId)) {
    return { ok: false, code: 'conflict', message: `rule ID ${JSON.stringify(namespacedId)} already exists` };
  }

  return {
    ok: true,
    value: {
      ...base.value,
      id: namespacedId,
      when: {
        ...(base.value.when ?? {}),
        sessions: [caller],
      },
    },
  };
}

export interface BuildDefaultRulesOptions {
  /** `waits.turnNoticeAfterMs` (default `0`). When `> 0`, `default:notice-upstream` also matches `'finished'` with `minDurationMs`. */
  turnNoticeAfterMs?: number;
}

/**
 * Build the built-in default rules (`default:request-lifecycle`, `default:notice-upstream`, `default:machine-maintenance`).
 * Guaranteed to never trigger headless default-deny upgrades (`source: 'default'`).
 */
export function buildDefaultRules(opts: BuildDefaultRulesOptions = {}): IoRule[] {
  const turnNoticeAfterMs =
    opts.turnNoticeAfterMs !== undefined && Number.isSafeInteger(opts.turnNoticeAfterMs) && opts.turnNoticeAfterMs > 0
      ? opts.turnNoticeAfterMs
      : 0;

  const requestLifecycle: IoRule = {
    id: 'default:request-lifecycle',
    label: 'Default request lifecycle',
    enabled: true,
    priority: 0,
    on: ['request'],
    steps: [
      // A dispatched session's request goes first to the agent that dispatched it; the person's inbox has it at once
      // too, held while that agent may answer, and the person answers it alone once it is passed up or its time is up.
      { after: 0, target: { kind: 'upstream' }, standing: 'answer' },
      { after: 0, target: { kind: 'inbox' }, standing: 'answer' },
      { after: DEFAULT_REQUEST_WAIT_POLICY.questionDefaultAfterMs, target: { kind: 'default_answer' } },
      { after: DEFAULT_REQUEST_WAIT_POLICY.expireAfterMs, target: { kind: 'expire' } },
    ],
    source: 'default',
    createdBy: 'system:default',
    createdAt: 0,
  };

  const noticeUpstream: IoRule = {
    id: 'default:notice-upstream',
    label: 'Default notice to direct upstream',
    enabled: true,
    priority: 0,
    on: turnNoticeAfterMs > 0 ? ['failed', 'letter', 'stalled', 'notice', 'finished'] : ['failed', 'letter', 'stalled', 'notice'],
    ...(turnNoticeAfterMs > 0 ? { when: { minDurationMs: turnNoticeAfterMs } } : {}),
    steps: [{ after: 0, target: { kind: 'upstream' }, standing: 'observe' }],
    source: 'default',
    createdBy: 'system:default',
    createdAt: 0,
  };

  // A machine set into maintenance (`aio machine down`): the sessions it concerns and the owner are told; everyone
  // else learns it when they use the machine (its refusal says why and until when). Pausable like any rule.
  const machineMaintenance: IoRule = {
    id: 'default:machine-maintenance',
    label: 'Machine maintenance: affected sessions and the owner',
    enabled: true,
    priority: 0,
    on: ['machine'],
    when: { kinds: ['maintenance'] },
    steps: [
      { after: 0, target: { kind: 'affected' }, standing: 'observe' },
      { after: 0, target: { kind: 'inbox' }, standing: 'observe' },
    ],
    source: 'default',
    createdBy: 'system:default',
    createdAt: 0,
  };

  return [requestLifecycle, noticeUpstream, machineMaintenance];
}

/** Minimal config slice accepted by `lowerLegacyRules` (full `Config` satisfies this directly). */
export interface LegacyLoweringInput {
  policy?: {
    requests?: RequestWaitPolicyConfig;
    appointments?: readonly AppointmentConfig[];
  };
  agents?: Readonly<Record<string, { requests?: RequestWaitPolicyConfig }>>;
  table?: {
    bindings: readonly Pick<Binding, 'id' | 'requests'>[];
  };
  feed?: {
    routes: readonly FeedRouteRule[];
  };
}

function buildLegacyRequestLayerRule(
  id: string,
  when: IoRuleCondition | undefined,
  layer: RequestWaitPolicyConfig,
): LegacyLoweredIoRule | undefined {
  const hasRemind = layer.remindAfterMs !== undefined;
  const hasDefault = layer.questionDefaultAfterMs !== undefined;
  const hasExpire = layer.expireAfterMs !== undefined;
  if (!hasRemind && !hasDefault && !hasExpire) return undefined;

  const steps: IoRuleStep[] = [];
  if (hasDefault) {
    steps.push({ after: layer.questionDefaultAfterMs!, target: { kind: 'default_answer' } });
  }
  if (hasExpire) {
    steps.push({ after: layer.expireAfterMs!, target: { kind: 'expire' } });
  }
  // `IoRule.steps` requires minItems: 1; when a layer overrides only `remindAfterMs`,
  // keep a neutral legacy inbox step (never triggers headless upgrade since `source: 'legacy'`).
  if (steps.length === 0) {
    steps.push({ after: 0, target: { kind: 'inbox' }, standing: 'answer' });
  }

  return {
    id,
    enabled: true,
    priority: 0,
    on: ['request'],
    ...(when !== undefined ? { when } : {}),
    steps,
    source: 'legacy',
    createdBy: 'system:legacy',
    createdAt: 0,
    ...(hasRemind ? { legacyRemindAfterMs: [...layer.remindAfterMs!] } : {}),
  };
}

/**
 * Deterministically lower legacy config blocks (`policy.requests`, `agents.<name>.requests`,
 * `bindings[].requests` + live `hostBindings`, `feed.routes[]`, and `policy.appointments[]`)
 * into canonical `IoRule` objects (`source: 'legacy'`, §1.5).
 */
export function lowerLegacyRules(
  config: LegacyLoweringInput,
  hostBindings?: readonly Pick<Binding, 'id' | 'requests'>[],
): LegacyLoweredIoRule[] {
  const out: LegacyLoweredIoRule[] = [];

  // 1. Dynamic host bindings (`bindings[].requests`) — live host bindings shadow static config
  // bindings with the same `Binding.id` (matching `resolveRequestWaitPolicy` in `gateway.ts`).
  const shadowedStaticBindingIds = new Set<string>();
  if (hostBindings) {
    const seenHostIds = new Set<string>();
    for (const b of hostBindings) {
      shadowedStaticBindingIds.add(b.id);
      if (!b.requests) continue;
      const id = normalizeBindingRuleId('host-binding', b.id);
      if (seenHostIds.has(id)) continue;
      seenHostIds.add(id);
      const rule = buildLegacyRequestLayerRule(id, { bindings: [b.id] }, b.requests);
      if (rule) out.push(rule);
    }
  }

  // 2. Static config bindings (`table.bindings[].requests`).
  if (config.table?.bindings) {
    const seenBindingIds = new Set<string>();
    for (const b of config.table.bindings) {
      if (shadowedStaticBindingIds.has(b.id)) continue;
      if (!b.requests) continue;
      const id = normalizeBindingRuleId('binding', b.id);
      if (seenBindingIds.has(id)) continue;
      seenBindingIds.add(id);
      const rule = buildLegacyRequestLayerRule(id, { bindings: [b.id] }, b.requests);
      if (rule) out.push(rule);
    }
  }

  // 3. Per-agent request policies (`agents.<name>.requests`).
  if (config.agents) {
    const agentNames = Object.keys(config.agents).sort();
    for (const name of agentNames) {
      const reqPolicy = config.agents[name]?.requests;
      if (!reqPolicy) continue;
      const id = `legacy:agent:${normalizeLegacySegment(name)}:requests`;
      const rule = buildLegacyRequestLayerRule(id, { agents: [name] }, reqPolicy);
      if (rule) out.push(rule);
    }
  }

  // 4. Deployment-wide request policy (`policy.requests`).
  if (config.policy?.requests) {
    const rule = buildLegacyRequestLayerRule('legacy:policy:requests', undefined, config.policy.requests);
    if (rule) out.push(rule);
  }

  // 5. Feed routes (`feed.routes[]`).
  const baselineRemind = config.policy?.requests?.remindAfterMs ?? DEFAULT_REQUEST_WAIT_POLICY.remindAfterMs;
  if (config.feed?.routes) {
    for (const route of config.feed.routes) {
      const id = `legacy:feed:${normalizeLegacySegment(route.id)}`;
      const push = route.push ?? 'immediate';
      const channelTarget: Extract<IoRuleTarget, { kind: 'channel' }> = {
        kind: 'channel',
        channel: route.to.channel,
        ...(route.to.account !== undefined ? { account: route.to.account } : {}),
        ...(route.to.conversationId !== undefined ? { conversationId: route.to.conversationId } : {}),
        ...(route.to.threadId !== undefined ? { threadId: route.to.threadId } : {}),
      };
      const hasRequest = route.when.some((cat) => REQUEST_EVENTS.has(cat));
      const steps: IoRuleStep[] = [];
      if (!hasRequest) {
        steps.push({ after: 0, target: channelTarget, standing: 'observe' });
      } else {
        if (push === 'immediate') {
          steps.push({ after: 0, target: channelTarget, standing: 'answer' });
        }
        for (const delayMs of baselineRemind) {
          if (steps.length >= MAX_RULE_STEPS) break;
          steps.push({ after: delayMs, target: channelTarget, standing: 'answer' });
        }
        // Keep schema validity (`minItems: 1`) when `push === 'on_reminder'` and baseline `remindAfterMs === []`,
        // preserving the configured channel destination so `rules list` renders the channel (not a fake inbox step).
        // Plan-time expansion uses `legacyFeedPush` + `legacyFeedChannelTarget` + merged `remindAfterMs`.
        if (steps.length === 0) {
          steps.push({ after: 0, target: channelTarget, standing: 'observe' });
        }
      }

      out.push({
        id,
        ...(route.label !== undefined ? { label: route.label } : {}),
        enabled: route.enabled,
        priority: 0,
        on: [...route.when],
        ...(route.agents && route.agents.length > 0 ? { when: { agents: [...route.agents] } } : {}),
        steps,
        source: 'legacy',
        createdBy: 'system:legacy',
        createdAt: 0,
        legacyRouteId: route.id,
        legacyFeedPush: push,
        legacyFeedChannelTarget: channelTarget,
      });
    }
  }

  // 6. Appointments (`policy.appointments[]`): ordinary agent-answer rules (decision 86).
  if (config.policy?.appointments) {
    for (const apt of config.policy.appointments) {
      const baseId = `legacy:appoint:${normalizeLegacySegment(apt.id)}`;
      const scope: IoRuleCondition = {
        ...(apt.scope.sessions && apt.scope.sessions.length > 0 ? { sessions: [...apt.scope.sessions] } : {}),
        ...(apt.scope.agents && apt.scope.agents.length > 0 ? { agents: [...apt.scope.agents] } : {}),
        kinds: [...apt.scope.kinds],
        maxRisk: apt.scope.maxRisk,
      };
      appointmentRuleConditions(scope).forEach((when, i) => out.push({
        id: i === 0 ? baseId : appointmentAgentsRuleId(baseId),
        enabled: apt.enabled,
        priority: 0,
        on: ['request'],
        when,
        steps: [
          {
            after: 0,
            target: { kind: 'agent', sessionKey: apt.delegate.sessionKey },
            standing: 'answer',
            timeout: apt.timeoutMs,
          },
        ],
        source: 'legacy',
        createdBy: apt.appointedBy,
        createdAt: 0,
        legacyAppointmentId: i === 0 ? apt.id : appointmentAgentsRuleId(apt.id),
      }));
    }
  }

  return out;
}

/** Compute static specificity tier for ordering rules without an event sample (§1.3). */
export function ruleStaticSpecificity(rule: IoRule): number {
  const w = rule.when;
  if (!w) return 0;
  let best = 0;
  if (w.sessions && w.sessions.length > 0) {
    for (const pat of w.sessions) {
      if (pat.endsWith('*')) {
        const prefixLen = pat.length - 1;
        if (prefixLen > 0) best = Math.max(best, 2_000 + prefixLen);
      } else {
        return 10_000;
      }
    }
  }
  if (w.bindings && w.bindings.length > 0) best = Math.max(best, 1_500);
  if (w.agents && w.agents.length > 0) best = Math.max(best, 1_000);
  return best;
}

/**
 * Deterministically sort rules in precedence order (§1.3, IR-6):
 * 0. Non-session rules (`runtime`/`config`/`legacy`/`default`) strictly before `session` rules
 *    so session rules are strictly additive and can never shadow or weaken owner/default rules
 * 1. `priority` descending
 * 2. specificity descending
 * 3. source tier (`runtime: 4 > config: 3 > legacy: 2 > session: 1 > default: 0`)
 * 4. `createdAt` / declaration order ascending
 */
export function sortRules<T extends IoRule>(rules: readonly T[], specificityFn: (rule: T) => number = ruleStaticSpecificity): T[] {
  return rules
    .map((rule, index) => ({ rule, index, specificity: specificityFn(rule) }))
    .sort((a, b) => {
      const aSess = a.rule.source === 'session' ? 1 : 0;
      const bSess = b.rule.source === 'session' ? 1 : 0;
      if (aSess !== bSess) return aSess - bSess;
      if (a.rule.priority !== b.rule.priority) return b.rule.priority - a.rule.priority;
      if (a.specificity !== b.specificity) return b.specificity - a.specificity;
      const tierDiff = SOURCE_TIER[b.rule.source] - SOURCE_TIER[a.rule.source];
      if (tierDiff !== 0) return tierDiff;
      if (a.rule.createdAt !== b.rule.createdAt) return a.rule.createdAt - b.rule.createdAt;
      return a.index - b.index;
    })
    .map((entry) => entry.rule);
}

/** Runtime read-only checks injected into `planIoEvent` (all optional; zero I/O). */
export interface IoRuleRuntimeChecks {
  /** Current epoch ms (excludes rules with `expiresAt <= now`). */
  now?: number;
  /** Maximum causal delegation depth (default `3`, bounds `[1, 6]`). */
  maxDelegationDepth?: number;
  /**
   * Feature `session.role.address` (SI-12): the live session holding the owner's role `label`, undefined when none
   * does. An agent target naming a role is planned to it; with none, an `observe` step is held on `role:<label>`
   * (delivered to the first session given the role) and an `answer` step is skipped (`no_role_holder`).
   */
  resolveRole?: (label: string) => string | undefined;
  /** Validate delegate session eligibility (`undefined` = eligible, else `{ code, reason }`). */
  checkDelegateSession?: (
    sessionKey: string,
    standing: IoRuleStanding,
  ) => { code: string; reason: string } | undefined;
  /** Live wait-graph cycle check: true if `delegateSessionKey` already has a pending agent path back to `askingSessionKey`. */
  hasPendingAgentPath?: (delegateSessionKey: string, askingSessionKey: string) => boolean;
  /** Check whether a channel destination is currently reachable/running (default `true`). */
  isChannelReachable?: (target: Extract<IoRuleTarget, { kind: 'channel' }>) => boolean;
  /** Optional notice code (enables critical recovery notice `'notice'` matching per §1.3). */
  noticeCode?: string;
  /** True when the notice is a critical recovery notice (e.g. `delivery_uncertain`, `turn_cut`). */
  isCriticalNotice?: boolean;
  /** Optional relative expiry cap from harness `req.expiresAt` / host `HumanResolver.timeoutMs`. */
  effectiveExpireCapMs?: number;
  /** Dynamic live host bindings synthesized ephemerally as `legacy:host-binding:<norm>:requests`. */
  hostBindings?: readonly Pick<Binding, 'id' | 'requests'>[];
  /** Explicit human-only confirmation guard (`CP-1`): excludes agent-answer steps when true. */
  requireHuman?: boolean;
  /**
   * Precomputed set of owner-allowed channel destinations (`channelDestinationKey`) for
   * `source === 'session'` rules. When omitted, derived from active owner rules in `rules`.
   */
  allowedSessionChannelDestinations?: ReadonlySet<string>;
}

function matchSessionPatterns(patterns: readonly string[], sessionKey: string | undefined): number {
  if (!sessionKey) return 0;
  let best = 0;
  for (const pat of patterns) {
    if (pat.endsWith('*')) {
      const prefix = pat.slice(0, -1);
      if (prefix.length === 0) continue; // defense-in-depth: never match bare "*" wildcard
      if (sessionKey.startsWith(prefix)) {
        best = Math.max(best, 2_000 + prefix.length);
      }
    } else if (pat === sessionKey) {
      return 10_000;
    }
  }
  return best;
}

function eventMatchesRule(rule: IoRule, sample: IoRuleTestSample, noticeCode?: string): boolean {
  const isRequest = REQUEST_EVENTS.has(sample.event);
  if (!isRequest) {
    if (rule.on.includes(sample.event)) return true;
    if (noticeCode !== undefined && CRITICAL_RECOVERY_NOTICE_CODES.has(noticeCode) && rule.on.includes('notice')) {
      return true;
    }
    return false;
  }

  // Request event matching
  if (rule.on.includes('request')) return true;
  if (sample.requestKind !== undefined) {
    if (APPROVAL_REQUEST_KINDS.has(sample.requestKind) && rule.on.includes('approval')) return true;
    if (QUESTION_REQUEST_KINDS.has(sample.requestKind) && rule.on.includes('question')) return true;
    return false;
  }
  if (sample.event === 'approval') return rule.on.includes('approval');
  if (sample.event === 'question') return rule.on.includes('question');
  return false;
}

export function effectiveAgentKindsForRule(rule: IoRule): RequestKind[] {
  const requestKinds = rule.when?.kinds ? requestKindsOf(rule.when.kinds) : [];
  if (requestKinds.length > 0) {
    return requestKinds.filter((k) => k !== 'permissions');
  }
  if (rule.on.includes('request')) return [...AGENT_ANSWERABLE_KINDS];
  const out: RequestKind[] = [];
  if (rule.on.includes('approval')) out.push('tool_approval', 'file_change');
  if (rule.on.includes('question')) out.push('question', 'elicitation');
  return out;
}

function matchCondition(
  rule: LegacyLoweredIoRule,
  sample: IoRuleTestSample,
  effectiveRisk: RequestRiskLevel | undefined,
): { matched: true; specificity: number } | { matched: false } {
  const w = rule.when;
  if (!w) return { matched: true, specificity: 0 };

  let specificity = 0;

  if (w.sessions !== undefined) {
    const sessScore = matchSessionPatterns(w.sessions, sample.sessionKey);
    if (sessScore === 0) return { matched: false };
    specificity = Math.max(specificity, sessScore);
  }
  if (w.bindings !== undefined) {
    if (!sample.bindingId || !w.bindings.includes(sample.bindingId)) return { matched: false };
    specificity = Math.max(specificity, 1_500);
  }
  if (w.agents !== undefined) {
    if (!sample.agent || !w.agents.includes(sample.agent)) return { matched: false };
    specificity = Math.max(specificity, 1_000);
  }

  if (w.watched !== undefined && Boolean(sample.watched) !== w.watched) {
    return { matched: false };
  }
  if (w.hasWaiter !== undefined && Boolean(sample.hasWaiter) !== w.hasWaiter) {
    return { matched: false };
  }

  const isRequest = REQUEST_EVENTS.has(sample.event);
  if (sample.event === 'letter' && !letterKindAllowed(w.kinds, sample.letterKind)) return { matched: false };
  if (sample.event === 'machine' && !machineStateAllowed(w.kinds, sample.machineState)) return { matched: false };
  const requestKinds = w.kinds !== undefined ? requestKindsOf(w.kinds) : [];
  if (isRequest) {
    if (requestKinds.length > 0) {
      if (sample.requestKind !== undefined) {
        if (!requestKinds.includes(sample.requestKind)) return { matched: false };
      } else if (sample.event === 'approval') {
        if (!requestKinds.some((k) => APPROVAL_REQUEST_KINDS.has(k))) return { matched: false };
      } else if (sample.event === 'question') {
        if (!requestKinds.some((k) => QUESTION_REQUEST_KINDS.has(k))) return { matched: false };
      } else {
        // Generic `event: 'request'` without `requestKind` cannot satisfy a `when.kinds` filter.
        return { matched: false };
      }
    }
    if (effectiveRisk !== undefined) {
      if (w.minRisk !== undefined && riskRank(effectiveRisk) < riskRank(w.minRisk)) return { matched: false };
      if (w.maxRisk !== undefined && riskRank(effectiveRisk) > riskRank(w.maxRisk)) return { matched: false };
    }
  }

  // `when.minDurationMs` filters `finished` events only (never blocks sibling events like `failed`/`letter`).
  if (sample.event === 'finished' && w.minDurationMs !== undefined) {
    if (sample.durationMs === undefined || sample.durationMs < w.minDurationMs) return { matched: false };
  }

  return { matched: true, specificity };
}

/** Stable deduplication key for a channel destination `(channel, account, conversationId, threadId)`. */
export function channelDestinationKey(target: Extract<IoRuleTarget, { kind: 'channel' }>): string {
  return `${target.channel}\x00${target.account ?? 'default'}\x00${target.conversationId ?? ''}\x00${target.threadId ?? ''}`;
}

function emptyPlan(ownerEligible: boolean): IoRuleExecutionPlan {
  return {
    ownerEligible,
    inbox: false,
    agentAnswerSteps: [],
    agentObserveSteps: [],
    channelSteps: [],
    steps: [],
    skipped: [],
    allowsHeadlessUpgrade: false,
  };
}

/**
 * Pure deterministic event planner (`docs/design/io-rules/README.md` §1.3).
 * Used identically at runtime by `IoRuleEngine` and for dry-run simulation by `rules.test`.
 */
/** Agent targets naming a role (`{ kind: "agent", role }` or `role:<label>`) as the session holding it now, else `role:<label>`. */
function resolveRoleTargets<R extends { steps: readonly IoRuleStep[] }>(rules: readonly R[], resolveRole: ((label: string) => string | undefined) | undefined): readonly R[] {
  const roleOf = (t: IoRuleTarget): string | undefined => (t.kind === 'agent' ? roleOfAddress(agentTargetKey(t)) : undefined);
  if (!rules.some((r) => r.steps.some((st) => roleOf(st.target) !== undefined))) return rules;
  return rules.map((r) => {
    if (!r.steps.some((st) => roleOf(st.target) !== undefined)) return r;
    const steps = r.steps.map((st) => {
      const label = roleOf(st.target);
      if (label === undefined) return st;
      const holder = resolveRole?.(label);
      return { ...st, target: { kind: 'agent' as const, sessionKey: holder ?? `role:${label}` } };
    });
    return { ...r, steps };
  });
}

export function planIoEvent(
  rules: readonly LegacyLoweredIoRule[],
  sample: IoRuleTestSample,
  runtimeChecks: IoRuleRuntimeChecks = {},
): IoRuleTestResult {
  const notes: string[] = [];
  const isRequest = REQUEST_EVENTS.has(sample.event);

  // 1. Owner-eligibility gate (`ID-10`)
  let ownerEligible: boolean;
  if (sample.isOwner === false) {
    ownerEligible = false;
    if (isRequest) {
      notes.push('owner-eligibility gate: non-owner event does not match owner IO rules (ID-10)');
      return { matched: [], plan: emptyPlan(false), notes };
    }
    notes.push('owner-eligibility gate: non-owner notice skips owner-authored rules (ID-10); default upstream routing still applies');
  } else if (sample.isOwner === undefined) {
    ownerEligible = true;
    notes.push('isOwner omitted; assumed true for dry-run simulation');
  } else {
    ownerEligible = true;
  }

  // 2. Synthesize optional live host-binding legacy rules without mutating caller's array,
  //    suppressing any shadowed static `legacy:binding:<norm>:requests` rule sharing the same `Binding.id`
  //    (matching `resolveRequestWaitPolicy` in `gateway.ts`, where host bindings never fall back to static).
  let candidateRules: readonly LegacyLoweredIoRule[] = rules;
  if (runtimeChecks.hostBindings && runtimeChecks.hostBindings.length > 0) {
    const hostRawIds = new Set(runtimeChecks.hostBindings.map((b) => b.id));
    const shadowedStaticRuleIds = new Set(runtimeChecks.hostBindings.map((b) => normalizeBindingRuleId('binding', b.id)));
    const filteredRules = rules.filter((r) => {
      if (r.source !== 'legacy' || !r.id.startsWith('legacy:binding:')) return true;
      if (shadowedStaticRuleIds.has(r.id)) return false;
      if (r.when?.bindings?.some((id) => hostRawIds.has(id))) return false;
      return true;
    });
    const existingIds = new Set(filteredRules.map((r) => r.id));
    const synthesized = lowerLegacyRules({}, runtimeChecks.hostBindings).filter((r) => !existingIds.has(r.id));
    candidateRules = synthesized.length > 0 ? [...synthesized, ...filteredRules] : filteredRules;
  }
  // Role targets (SI-12): each names the role's live holder now, else the role's own address (held there).
  candidateRules = resolveRoleTargets(candidateRules, runtimeChecks.resolveRole);

  // 3. Risk floor & request classification
  const effectiveRequestKind = sample.requestKind;
  if (sample.event === 'request' && effectiveRequestKind === undefined) {
    notes.push('requestKind omitted for generic "request" event; pass requestKind (or use event "approval"/"question") to match kind-filtered rules and default_answer');
  }
  let effectiveRisk: RequestRiskLevel | undefined = sample.riskLevel;
  if (sample.hasSecretQuestion === true || effectiveRequestKind === 'permissions') {
    effectiveRisk = 'high';
  }
  const isHighRisk = effectiveRisk === 'high';
  // Answered in its terminal only (the session declares `answers: "none"`, or a pane card has no choices): the
  // one physical limit (decision 68). Where a session was started or who started it is no reason (the old
  // `isObservedScreenCard` is still accepted and ignored).
  const answeredInTerminal = sample.answeredInTerminal === true;
  if (sample.isObservedScreenCard === true) {
    notes.push('isObservedScreenCard is ignored: a pane card is answered as any request is (decision 68); pass answeredInTerminal for one nobody here can answer');
  }
  let effectiveUpstream: IoNoticeUpstream = sample.upstream ?? { kind: 'none', reason: 'no_upstream' };
  if (!isRequest && sample.upstream === undefined) {
    const isHostOperational =
      runtimeChecks.noticeCode === 'delivery_uncertain' ||
      runtimeChecks.noticeCode === 'schedule.undeliverable' ||
      runtimeChecks.noticeCode === 'timer.undeliverable' ||
      runtimeChecks.noticeCode === 'timer.self_wake_limit' ||
      runtimeChecks.noticeCode === 'request.expired_parked' ||
      runtimeChecks.noticeCode === 'request.default_assumed' ||
      runtimeChecks.noticeCode === 'request.answered_by_agent' ||
      runtimeChecks.noticeCode?.startsWith('listen.consent.') === true;
    if (sample.event === 'letter' && ownerEligible) {
      effectiveUpstream = { kind: 'owner', basis: 'letter' };
    } else if (sample.callerWaiting === true) {
      effectiveUpstream = { kind: 'none', reason: 'caller_waiting' };
    } else if (isHostOperational && ownerEligible) {
      effectiveUpstream = { kind: 'owner', basis: 'system' };
    } else if (!ownerEligible) {
      effectiveUpstream = { kind: 'none', reason: 'non_owner_starter' };
    } else {
      effectiveUpstream = { kind: 'owner', basis: 'starter' };
      notes.push('upstream omitted; assumed owner for dry-run simulation');
    }
  }
  // 4. Filter active rules and match conditions
  const matchedEntries: Array<{ rule: LegacyLoweredIoRule; specificity: number; index: number }> = [];
  for (let i = 0; i < candidateRules.length; i++) {
    const rule = candidateRules[i]!;
    if (!rule.enabled) continue;
    if (rule.revokedAt !== undefined) continue;
    if (!ownerEligible && rule.source !== 'default') continue;
    if (runtimeChecks.now !== undefined && rule.expiresAt !== undefined && rule.expiresAt <= runtimeChecks.now) continue;
    if (!eventMatchesRule(rule, sample, runtimeChecks.noticeCode)) continue;
    const cond = matchCondition(rule, sample, effectiveRisk);
    if (!cond.matched) continue;
    matchedEntries.push({ rule, specificity: cond.specificity, index: i });
  }

  // 5. Sort matched rules in §1.3 deterministic precedence order (with non-session rules strictly
  //    before `source === 'session'` rules so session rules are strictly additive, IR-6).
  matchedEntries.sort((a, b) => {
    const aSess = a.rule.source === 'session' ? 1 : 0;
    const bSess = b.rule.source === 'session' ? 1 : 0;
    if (aSess !== bSess) return aSess - bSess;
    if (a.rule.priority !== b.rule.priority) return b.rule.priority - a.rule.priority;
    if (a.specificity !== b.specificity) return b.specificity - a.specificity;
    const tierDiff = SOURCE_TIER[b.rule.source] - SOURCE_TIER[a.rule.source];
    if (tierDiff !== 0) return tierDiff;
    if (a.rule.createdAt !== b.rule.createdAt) return a.rule.createdAt - b.rule.createdAt;
    return a.index - b.index;
  });

  // Owner-allowed channel destinations for `source === 'session'` rules (re-verified dynamically
  // at plan time so removing an owner rule immediately disables dependent session channel steps).
  const allowedSessionChannels =
    runtimeChecks.allowedSessionChannelDestinations ?? collectOwnerChannelDestinations(candidateRules, runtimeChecks.now);

  const skipped: IoRuleSkippedStep[] = [];
  const skippedByRule = new Map<string, NonNullable<IoRuleTestMatch['skippedSteps']>>();
  const recordSkip = (
    ruleId: string,
    stepIndex: number,
    target: IoRuleTarget,
    standing: IoRuleStanding | undefined,
    code: string,
    reason: string,
  ): void => {
    skipped.push({
      ruleId,
      stepIndex,
      target,
      ...(standing !== undefined ? { standing } : {}),
      code,
      reason,
    });
    let list = skippedByRule.get(ruleId);
    if (!list) {
      list = [];
      skippedByRule.set(ruleId, list);
    }
    list.push({ stepIndex, targetKind: target.kind, code, reason });
  };

  // 5b. Live waiting caller gate: while a caller process is actively waiting on this session
  //     (e.g., blocking `aio new` / `aio input --wait`), requests and session notices go to the
  //     caller only; suppress external owner inbox/channel/agent/timer steps until the caller
  //     detaches or disconnects. Explicit `letter` events (`aio tell owner`) remain addressed to
  //     the owner.
  if (sample.callerWaiting === true && sample.event !== 'letter') {
    notes.push(
      'live waiting caller attached: requests and notices go to the waiting caller only; owner inbox and channel rules suppressed',
    );
    for (const { rule } of matchedEntries) {
      if (rule.legacyRouteId !== undefined && rule.legacyFeedChannelTarget !== undefined) {
        recordSkip(
          rule.id,
          0,
          rule.legacyFeedChannelTarget,
          isRequest ? 'answer' : 'observe',
          'caller_waiting',
          'a live waiting caller is attached to this session; requests and notices go to the caller only',
        );
        continue;
      }
      for (let idx = 0; idx < rule.steps.length; idx++) {
        const step = rule.steps[idx]!;
        const standing: IoRuleStanding | undefined =
          step.target.kind === 'expire' || step.target.kind === 'default_answer'
            ? undefined
            : step.target.kind === 'upstream'
              ? 'observe'
              : (step.standing ?? (isRequest ? 'answer' : 'observe'));
        recordSkip(
          rule.id,
          idx,
          step.target,
          standing,
          'caller_waiting',
          'a live waiting caller is attached to this session; requests and notices go to the caller only',
        );
      }
    }
    const matched: IoRuleTestMatch[] = matchedEntries.map(({ rule, specificity }) => {
      const ruleSkips = skippedByRule.get(rule.id);
      return {
        ruleId: rule.id,
        ...(rule.label !== undefined ? { label: rule.label } : {}),
        source: rule.source,
        priority: rule.priority,
        specificity,
        ...(ruleSkips && ruleSkips.length > 0 ? { skippedSteps: ruleSkips } : {}),
      };
    });
    return {
      matched,
      plan: {
        ...emptyPlan(ownerEligible),
        skipped,
      },
      notes,
    };
  }

  // 6. Single-valued lifecycle steps (`expire`, `default_answer`) & merged legacy `remindAfterMs`
  let winningExpire: IoRulePlannedStep | undefined;
  let winningDefaultAnswer: IoRulePlannedStep | undefined;
  let effectiveLegacyRemindAfterMs: readonly number[] | undefined;

  if (isRequest) {
    for (const { rule } of matchedEntries) {
      // Session-authored rules are strictly additive and never declare `expire` or `default_answer` (IR-6).
      if (rule.source === 'session') continue;
      if (effectiveLegacyRemindAfterMs === undefined && rule.legacyRemindAfterMs !== undefined) {
        effectiveLegacyRemindAfterMs = rule.legacyRemindAfterMs;
      }
      for (let idx = 0; idx < rule.steps.length; idx++) {
        const step = rule.steps[idx]!;
        const afterMs = parseRuleDuration(step.after ?? 0) ?? 0;

        if (step.target.kind === 'expire') {
          if (answeredInTerminal) {
            recordSkip(rule.id, idx, step.target, undefined, 'answered_in_terminal', 'a request answered in its terminal only never arms expire');
            continue;
          }
          if (!winningExpire) {
            winningExpire = {
              ruleId: rule.id,
              ruleSource: rule.source,
              stepIndex: idx,
              stepKey: `expire:${rule.id}:${idx}`,
              afterMs,
              target: step.target,
            };
          } else if (winningExpire.ruleId === rule.id) {
            recordSkip(
              rule.id,
              idx,
              step.target,
              undefined,
              'duplicate_lifecycle_step',
              `rule ${rule.id} already declared an expire step at index ${winningExpire.stepIndex}`,
            );
          }
        } else if (step.target.kind === 'default_answer') {
          if (answeredInTerminal) {
            recordSkip(rule.id, idx, step.target, undefined, 'answered_in_terminal', 'a request answered in its terminal only never arms default_answer');
            continue;
          }
          if (isHighRisk) {
            recordSkip(rule.id, idx, step.target, undefined, 'high_risk_human_only', 'high-risk requests cannot assume defaults (RQ-6)');
            continue;
          }
          const isQuestion =
            effectiveRequestKind !== undefined ? effectiveRequestKind === 'question' : sample.event === 'question';
          if (!isQuestion) {
            recordSkip(rule.id, idx, step.target, undefined, 'not_question_request', 'default_answer applies only to question requests');
            continue;
          }
          if (sample.hasDeclaredDefaults === false) {
            recordSkip(rule.id, idx, step.target, undefined, 'no_declared_defaults', 'request has no valid declared defaults');
            continue;
          }
          if (!winningDefaultAnswer) {
            winningDefaultAnswer = {
              ruleId: rule.id,
              ruleSource: rule.source,
              stepIndex: idx,
              stepKey: `default_answer:${rule.id}:${idx}`,
              afterMs,
              target: step.target,
            };
          } else if (winningDefaultAnswer.ruleId === rule.id) {
            recordSkip(
              rule.id,
              idx,
              step.target,
              undefined,
              'duplicate_lifecycle_step',
              `rule ${rule.id} already declared a default_answer step at index ${winningDefaultAnswer.stepIndex}`,
            );
          }
        }
      }
    }
  }

  const effectiveRemindAfterMs = effectiveLegacyRemindAfterMs ?? DEFAULT_REQUEST_WAIT_POLICY.remindAfterMs;

  let effectiveExpireMs: number | undefined = winningExpire?.afterMs;
  if (runtimeChecks.effectiveExpireCapMs !== undefined) {
    effectiveExpireMs =
      effectiveExpireMs !== undefined
        ? Math.min(effectiveExpireMs, runtimeChecks.effectiveExpireCapMs)
        : runtimeChecks.effectiveExpireCapMs;
    if (winningExpire && winningExpire.afterMs > effectiveExpireMs) {
      winningExpire = { ...winningExpire, afterMs: effectiveExpireMs };
    }
  }

  if (winningDefaultAnswer && effectiveExpireMs !== undefined && winningDefaultAnswer.afterMs >= effectiveExpireMs) {
    recordSkip(
      winningDefaultAnswer.ruleId,
      winningDefaultAnswer.stepIndex,
      winningDefaultAnswer.target,
      undefined,
      'after_expire',
      `default_answer (${winningDefaultAnswer.afterMs}ms) is at or after effective expire (${effectiveExpireMs}ms)`,
    );
    winningDefaultAnswer = undefined;
  }

  // 7. Agent `answer` candidate selection (§1.3)
  const rawMaxDepth = runtimeChecks.maxDelegationDepth;
  const maxDepth =
    rawMaxDepth !== undefined && Number.isInteger(rawMaxDepth) && rawMaxDepth >= 1 && rawMaxDepth <= 6
      ? rawMaxDepth
      : DEFAULT_MAX_DELEGATION_DEPTH;
  const effectiveChain = sample.sessionKey ? [...(sample.delegationChain ?? []), sample.sessionKey] : [...(sample.delegationChain ?? [])];
  const depthExceeded = effectiveChain.length >= maxDepth;

  let winningAgentAnswerRuleId: string | undefined;
  const agentAnswerSteps: IoRulePlannedStep[] = [];
  let escalationNotice: IoRuleExecutionPlan['escalationNotice'];

  if (isRequest) {
    for (const { rule } of matchedEntries) {
      // Session-authored rules can never grant agent `standing: 'answer'` (IR-6).
      if (rule.source === 'session') continue;
      const allowedKinds = effectiveAgentKindsForRule(rule);
      const effectiveRuleMaxRisk: 'low' | 'medium' = rule.when?.maxRisk === 'medium' ? 'medium' : 'low';

      for (let idx = 0; idx < rule.steps.length; idx++) {
        const raw = rule.steps[idx]!;
        if (raw.standing !== 'answer' || (raw.target.kind !== 'agent' && raw.target.kind !== 'upstream')) continue;
        // The agent above the session (its dispatcher, or the session it was spawned from): none, or the owner, and
        // the step is not for this request (its inbox step reaches the person).
        if (raw.target.kind === 'upstream') {
          if (effectiveUpstream.kind !== 'agent') {
            if (rule.source !== 'default') {
              recordSkip(rule.id, idx, raw.target, 'answer', 'no_upstream', `no agent above this session (${effectiveUpstream.kind === 'owner' ? 'the owner' : (effectiveUpstream.reason ?? 'no_upstream')})`);
            }
            continue;
          }
        }
        const target: Extract<IoRuleTarget, { kind: 'agent' }> =
          raw.target.kind === 'agent' ? raw.target : { kind: 'agent', sessionKey: (effectiveUpstream as Extract<IoNoticeUpstream, { kind: 'agent' }>).sessionKey };
        const step: IoRuleStep & { target: Extract<IoRuleTarget, { kind: 'agent' }> } = { ...raw, target };
        // The built-in upstream step says nothing when it does not apply: the inbox step after it is the request's way.
        const skipStep: typeof recordSkip = rule.source === 'default' && raw.target.kind === 'upstream' ? () => {} : recordSkip;

        if (winningAgentAnswerRuleId !== undefined && winningAgentAnswerRuleId !== rule.id) {
          skipStep(
            rule.id,
            idx,
            step.target,
            'answer',
            'shadowed_by_higher_rule',
            `higher-precedence rule ${winningAgentAnswerRuleId} already selected for agent answer`,
          );
          continue;
        }
        if (runtimeChecks.requireHuman === true) {
          skipStep(rule.id, idx, step.target, 'answer', 'high_risk_human_only', 'requireHuman requests are human-only (CP-1)');
          continue;
        }
        if (sample.hasSecretQuestion === true) {
          skipStep(rule.id, idx, step.target, 'answer', 'high_risk_human_only', 'secret question requests are human-only (RQ-6)');
          continue;
        }
        if (effectiveRequestKind === 'permissions') {
          skipStep(rule.id, idx, step.target, 'answer', 'high_risk_human_only', 'permissions requests are human-only (RQ-6)');
          continue;
        }
        if (isHighRisk) {
          skipStep(rule.id, idx, step.target, 'answer', 'high_risk_human_only', 'high-risk requests are human-only (RQ-6)');
          continue;
        }
        if (answeredInTerminal) {
          skipStep(rule.id, idx, step.target, 'answer', 'answered_in_terminal', 'a request answered in its terminal only cannot be answered from here');
          continue;
        }
        if (effectiveRequestKind !== undefined && !allowedKinds.includes(effectiveRequestKind)) {
          skipStep(
            rule.id,
            idx,
            step.target,
            'answer',
            'kind_not_allowed',
            `request kind ${effectiveRequestKind} is not allowed by rule ${rule.id}`,
          );
          continue;
        }
        if (effectiveRisk !== undefined && riskRank(effectiveRisk) > riskRank(effectiveRuleMaxRisk)) {
          skipStep(
            rule.id,
            idx,
            step.target,
            'answer',
            'risk_exceeds_max',
            `risk ${effectiveRisk} exceeds rule maxRisk ${effectiveRuleMaxRisk}`,
          );
          continue;
        }

        const delegateKey = agentTargetKey(step.target);
        if (delegateKey.startsWith('role:')) {
          skipStep(rule.id, idx, step.target, 'answer', 'no_role_holder', `no live session holds the role ${JSON.stringify(delegateKey.slice('role:'.length))}`);
          continue;
        }
        if (sample.sessionKey && delegateKey === sample.sessionKey) {
          skipStep(rule.id, idx, step.target, 'answer', 'self_target', 'agent cannot answer its own session request');
          continue;
        }
        if (delegateKey.startsWith('run:')) {
          skipStep(rule.id, idx, step.target, 'answer', 'delegate_ineligible', 'task run sessions cannot answer requests');
          continue;
        }
        const delegateCheck = runtimeChecks.checkDelegateSession?.(delegateKey, 'answer');
        if (delegateCheck) {
          skipStep(rule.id, idx, step.target, 'answer', delegateCheck.code, delegateCheck.reason);
          continue;
        }
        if (effectiveChain.includes(delegateKey)) {
          const detail = `delegation cycle detected (${[...effectiveChain, delegateKey].join(' -> ')})`;
          skipStep(rule.id, idx, step.target, 'answer', 'delegation_cycle', detail);
          escalationNotice ??= { code: 'delegation_cycle', detail };
          continue;
        }
        if (sample.sessionKey && runtimeChecks.hasPendingAgentPath?.(delegateKey, sample.sessionKey)) {
          const detail = `mutual delegation cycle detected between ${sample.sessionKey} and ${delegateKey}`;
          skipStep(rule.id, idx, step.target, 'answer', 'delegation_cycle', detail);
          escalationNotice ??= { code: 'delegation_cycle', detail };
          continue;
        }
        if (depthExceeded) {
          const detail = `delegation chain depth ${effectiveChain.length} reached limit ${maxDepth}`;
          skipStep(rule.id, idx, step.target, 'answer', 'delegation_depth_exceeded', detail);
          escalationNotice ??= { code: 'delegation_depth_exceeded', detail };
          continue;
        }

        winningAgentAnswerRuleId = rule.id;
        const timeoutMs = parseRuleDuration(step.timeout ?? DEFAULT_AGENT_TIMEOUT_MS) ?? DEFAULT_AGENT_TIMEOUT_MS;
        agentAnswerSteps.push({
          ruleId: rule.id,
          ruleSource: rule.source,
          stepIndex: idx,
          stepKey: `agent:${rule.id}:${idx}`,
          afterMs: 0,
          target: step.target,
          standing: 'answer',
          timeoutMs,
        });
      }
    }
  }
  if (agentAnswerSteps.length > 0) {
    escalationNotice = undefined;
  }

  // 8. Inbox, channel, and agent `observe` steps across all matched rules
  let hasInbox = false;
  let hasExplicitOperatorInboxAnswer = false;
  const inboxByAfter = new Map<number, IoRulePlannedStep>();
  const channelByDestAndTime = new Map<string, IoRulePlannedStep>();
  const agentObserveBySession = new Map<string, IoRulePlannedStep>();

  for (const { rule } of matchedEntries) {
    // Special dynamic expansion for legacy-lowered `feed.routes[]`
    if (rule.legacyRouteId !== undefined && rule.legacyFeedChannelTarget !== undefined) {
      const target = rule.legacyFeedChannelTarget;
      const push = rule.legacyFeedPush ?? 'immediate';

      if (!isRequest) {
        if (effectiveUpstream.kind !== 'owner') {
          recordSkip(
            rule.id,
            0,
            target,
            'observe',
            'not_owner_upstream',
            'legacy feed.routes mirrors owner-addressed notices only',
          );
          continue;
        }
        const dedupKey = `${channelDestinationKey(target)}\x000`;
        if (!channelByDestAndTime.has(dedupKey)) {
          channelByDestAndTime.set(dedupKey, {
            ruleId: rule.id,
            ruleSource: rule.source,
            stepIndex: 0,
            stepKey: 'notice:0',
            afterMs: 0,
            target,
            standing: 'observe',
            legacyRouteId: rule.legacyRouteId,
          });
        } else {
          recordSkip(rule.id, 0, target, 'observe', 'duplicate_channel_step', 'duplicate channel destination at 0ms');
        }
        continue;
      }

      if (push === 'immediate') {
        if (effectiveExpireMs !== undefined && 0 >= effectiveExpireMs) {
          recordSkip(rule.id, 0, target, 'answer', 'after_expire', 'channel step at 0ms is at or after effective expire');
        } else {
          const dedupKey = `${channelDestinationKey(target)}\x000`;
          if (!channelByDestAndTime.has(dedupKey)) {
            channelByDestAndTime.set(dedupKey, {
              ruleId: rule.id,
              ruleSource: rule.source,
              stepIndex: 0,
              stepKey: 'initial',
              afterMs: 0,
              target,
              standing: 'answer',
              legacyRouteId: rule.legacyRouteId,
            });
          } else {
            recordSkip(rule.id, 0, target, 'answer', 'duplicate_channel_step', 'duplicate channel destination at 0ms');
          }
        }
      }

      const baseStepIdx = push === 'immediate' ? 1 : 0;
      for (let k = 0; k < effectiveRemindAfterMs.length; k++) {
        const delayMs = effectiveRemindAfterMs[k]!;
        const remIdx = k + 1;
        const stepIdx = baseStepIdx + k;
        if (effectiveExpireMs !== undefined && delayMs >= effectiveExpireMs) {
          recordSkip(
            rule.id,
            stepIdx,
            target,
            'answer',
            'after_expire',
            `legacy reminder #${remIdx} (${delayMs}ms) is at or after effective expire (${effectiveExpireMs}ms)`,
          );
          continue;
        }
        const dedupKey = `${channelDestinationKey(target)}\x00${delayMs}`;
        if (!channelByDestAndTime.has(dedupKey)) {
          channelByDestAndTime.set(dedupKey, {
            ruleId: rule.id,
            ruleSource: rule.source,
            stepIndex: stepIdx,
            stepKey: `rem:${remIdx}`,
            afterMs: delayMs,
            target,
            standing: 'answer',
            legacyRouteId: rule.legacyRouteId,
            legacyReminderIndex: remIdx,
            legacyForceReminderStage: true,
          });
        } else {
          recordSkip(
            rule.id,
            stepIdx,
            target,
            'answer',
            'duplicate_channel_step',
            `duplicate channel destination at ${delayMs}ms`,
          );
        }
      }
      continue;
    }

    // Standard (native, default, and non-feed legacy) steps
    for (let idx = 0; idx < rule.steps.length; idx++) {
      const step = rule.steps[idx]!;
      const afterMs = parseRuleDuration(step.after ?? 0) ?? 0;

      if (step.target.kind === 'inbox') {
        const standing: IoRuleStanding = isRequest ? (step.standing ?? 'answer') : 'observe';
        if (!isRequest && afterMs > 0) {
          recordSkip(rule.id, idx, step.target, 'observe', 'delayed_step_on_notice', 'delayed steps (after > 0) apply only to request events');
          continue;
        }
        if (isRequest && effectiveExpireMs !== undefined && afterMs >= effectiveExpireMs) {
          recordSkip(rule.id, idx, step.target, standing, 'after_expire', `inbox step (${afterMs}ms) is at or after effective expire`);
          continue;
        }
        hasInbox = true;
        if (isRequest && standing === 'answer' && (rule.source === 'config' || rule.source === 'runtime')) {
          hasExplicitOperatorInboxAnswer = true;
        }
        if (!inboxByAfter.has(afterMs)) {
          inboxByAfter.set(afterMs, {
            ruleId: rule.id,
            ruleSource: rule.source,
            stepIndex: idx,
            stepKey: `inbox:${afterMs}`,
            afterMs,
            target: step.target,
            standing,
          });
        }
        continue;
      }

      if (step.target.kind === 'upstream') {
        if (rule.source === 'session') {
          recordSkip(rule.id, idx, step.target, 'observe', 'forbidden_session_target', 'session rules cannot use upstream target');
          continue;
        }
        if (isRequest) {
          // An upstream answer step was planned (or found no agent above) with the agents' answers.
          if (step.standing === 'answer') continue;
          recordSkip(rule.id, idx, step.target, 'observe', 'notice_only_target', 'upstream target applies only to notice events');
          continue;
        }
        if (afterMs > 0) {
          recordSkip(rule.id, idx, step.target, 'observe', 'delayed_step_on_notice', 'delayed steps (after > 0) apply only to request events');
          continue;
        }
        if (effectiveUpstream.kind === 'owner') {
          if (!ownerEligible) {
            recordSkip(rule.id, idx, step.target, 'observe', 'not_owner_eligible', 'non-owner notice cannot route to owner inbox');
            continue;
          }
          hasInbox = true;
          if (!inboxByAfter.has(0)) {
            inboxByAfter.set(0, {
              ruleId: rule.id,
              ruleSource: rule.source,
              stepIndex: idx,
              stepKey: 'upstream:inbox',
              afterMs: 0,
              target: { kind: 'inbox' },
              standing: 'observe',
            });
          }
          continue;
        }
        if (effectiveUpstream.kind === 'agent') {
          const upstreamKey = effectiveUpstream.sessionKey;
          if (sample.sessionKey && upstreamKey === sample.sessionKey) {
            recordSkip(rule.id, idx, step.target, 'observe', 'self_target', 'session cannot deliver a notice to itself');
            continue;
          }
          const delegateCheck = runtimeChecks.checkDelegateSession?.(upstreamKey, 'observe');
          if (delegateCheck) {
            recordSkip(rule.id, idx, { kind: 'agent', sessionKey: upstreamKey }, 'observe', delegateCheck.code, delegateCheck.reason);
            continue;
          }
          if (!agentObserveBySession.has(upstreamKey)) {
            agentObserveBySession.set(upstreamKey, {
              ruleId: rule.id,
              ruleSource: rule.source,
              stepIndex: idx,
              stepKey: `upstream:agent:${upstreamKey}`,
              afterMs: 0,
              target: { kind: 'agent', sessionKey: upstreamKey },
              standing: 'observe',
            });
          }
          continue;
        }
        recordSkip(
          rule.id,
          idx,
          step.target,
          'observe',
          'no_upstream',
          `no direct upstream addressee (${effectiveUpstream.reason ?? 'no_upstream'})`,
        );
        continue;
      }

      if (step.target.kind === 'affected') {
        if (rule.source === 'session') {
          recordSkip(rule.id, idx, step.target, 'observe', 'forbidden_session_target', 'session rules cannot use affected target');
          continue;
        }
        if (isRequest) {
          recordSkip(rule.id, idx, step.target, 'observe', 'notice_only_target', 'affected target applies only to notice events');
          continue;
        }
        if (afterMs > 0) {
          recordSkip(rule.id, idx, step.target, 'observe', 'delayed_step_on_notice', 'delayed steps (after > 0) apply only to request events');
          continue;
        }
        const affected = sample.affected ?? [];
        if (affected.length === 0) {
          recordSkip(rule.id, idx, step.target, 'observe', 'no_affected', 'the event concerns no session');
          continue;
        }
        for (const key of affected) {
          if (sample.sessionKey && key === sample.sessionKey) continue;
          const delegateCheck = runtimeChecks.checkDelegateSession?.(key, 'observe');
          if (delegateCheck) {
            recordSkip(rule.id, idx, { kind: 'agent', sessionKey: key }, 'observe', delegateCheck.code, delegateCheck.reason);
            continue;
          }
          if (!agentObserveBySession.has(key)) {
            agentObserveBySession.set(key, {
              ruleId: rule.id,
              ruleSource: rule.source,
              stepIndex: idx,
              stepKey: `affected:${key}`,
              afterMs: 0,
              target: { kind: 'agent', sessionKey: key },
              standing: 'observe',
            });
          }
        }
        continue;
      }

      if (step.target.kind === 'channel') {
        const standing: IoRuleStanding = isRequest ? (step.standing ?? 'answer') : 'observe';
        if (rule.source === 'session') {
          if (!allowedSessionChannels.has(channelDestinationKey(step.target))) {
            recordSkip(
              rule.id,
              idx,
              step.target,
              standing,
              'channel_not_owner_allowed',
              'session rule channel destination is no longer named by an active owner rule',
            );
            continue;
          }
          if (isRequest && afterMs < MIN_SESSION_CHANNEL_AFTER_MS) {
            recordSkip(
              rule.id,
              idx,
              step.target,
              standing,
              'below_min_session_after',
              `session rule channel step (${afterMs}ms) is below minimum delay (${MIN_SESSION_CHANNEL_AFTER_MS}ms)`,
            );
            continue;
          }
        }
        if (!isRequest && afterMs > 0) {
          recordSkip(rule.id, idx, step.target, 'observe', 'delayed_step_on_notice', 'delayed steps (after > 0) apply only to request events');
          continue;
        }
        if (isRequest && effectiveExpireMs !== undefined && afterMs >= effectiveExpireMs) {
          recordSkip(
            rule.id,
            idx,
            step.target,
            standing,
            'after_expire',
            `channel step (${afterMs}ms) is at or after effective expire (${effectiveExpireMs}ms)`,
          );
          continue;
        }
        // Session rules cannot customize burst folding; always inherit host/default burst folding (IR-6).
        const normalizedBurst =
          rule.source !== 'session' && step.burst
            ? {
                maxPerWindow: step.burst.maxPerWindow ?? DEFAULT_NOTICE_BURST_MAX,
                windowMs: parseRuleDuration(step.burst.window ?? DEFAULT_NOTICE_BURST_WINDOW_MS) ?? DEFAULT_NOTICE_BURST_WINDOW_MS,
              }
            : undefined;
        const dedupKey = `${channelDestinationKey(step.target)}\x00${afterMs}`;
        if (!channelByDestAndTime.has(dedupKey)) {
          channelByDestAndTime.set(dedupKey, {
            ruleId: rule.id,
            ruleSource: rule.source,
            stepIndex: idx,
            stepKey: isRequest ? (afterMs === 0 ? 'initial' : `step:${rule.id}:${idx}`) : `notice:${rule.id}:${idx}`,
            afterMs,
            target: step.target,
            standing,
            ...(normalizedBurst !== undefined ? { burst: normalizedBurst } : {}),
          });
        } else {
          recordSkip(
            rule.id,
            idx,
            step.target,
            standing,
            'duplicate_channel_step',
            `duplicate channel destination at ${afterMs}ms`,
          );
        }
        continue;
      }

      if (step.target.kind === 'agent' && step.standing === 'observe') {
        if (rule.source === 'session') {
          recordSkip(rule.id, idx, step.target, 'observe', 'forbidden_session_target', 'session rules cannot target another agent');
          continue;
        }
        if (!isRequest && afterMs > 0) {
          recordSkip(rule.id, idx, step.target, 'observe', 'delayed_step_on_notice', 'delayed steps (after > 0) apply only to request events');
          continue;
        }
        if (isRequest && effectiveExpireMs !== undefined && afterMs >= effectiveExpireMs) {
          recordSkip(
            rule.id,
            idx,
            step.target,
            'observe',
            'after_expire',
            `agent observe step (${afterMs}ms) is at or after effective expire (${effectiveExpireMs}ms)`,
          );
          continue;
        }
        if (sample.sessionKey && agentTargetKey(step.target) === sample.sessionKey) {
          recordSkip(rule.id, idx, step.target, 'observe', 'self_target', 'session cannot deliver a notice to itself');
          continue;
        }
        const delegateCheck = runtimeChecks.checkDelegateSession?.(agentTargetKey(step.target), 'observe');
        if (delegateCheck) {
          recordSkip(rule.id, idx, step.target, 'observe', delegateCheck.code, delegateCheck.reason);
          continue;
        }
        if (!agentObserveBySession.has(agentTargetKey(step.target))) {
          agentObserveBySession.set(agentTargetKey(step.target), {
            ruleId: rule.id,
            ruleSource: rule.source,
            stepIndex: idx,
            stepKey: `observe:${agentTargetKey(step.target)}`,
            afterMs,
            target: step.target,
            standing: 'observe',
          });
        } else {
          recordSkip(
            rule.id,
            idx,
            step.target,
            'observe',
            'duplicate_agent_observe',
            `agent session ${agentTargetKey(step.target)} already observing this event`,
          );
        }
      }
    }
  }

  const inboxSteps = [...inboxByAfter.values()].sort((a, b) => a.afterMs - b.afterMs);
  const channelSteps = [...channelByDestAndTime.values()].sort((a, b) => a.afterMs - b.afterMs);
  const agentObserveSteps = [...agentObserveBySession.values()].sort((a, b) => a.afterMs - b.afterMs);

  // 9. Headless black-hole guard (§1.3, IR-6: built-in `default` and `session` rules NEVER trigger headless upgrades)
  let allowsHeadlessUpgrade = false;
  if (isRequest && ownerEligible) {
    const hasReachableChannelAnswer = channelSteps.some(
      (s) =>
        s.ruleSource !== 'default' &&
        s.ruleSource !== 'session' &&
        s.standing === 'answer' &&
        s.target.kind === 'channel' &&
        (runtimeChecks.isChannelReachable ? runtimeChecks.isChannelReachable(s.target) : true),
    );
    const hasEligibleAgentAnswer = agentAnswerSteps.some((s) => s.ruleSource !== 'default' && s.ruleSource !== 'session');
    allowsHeadlessUpgrade = hasReachableChannelAnswer || hasEligibleAgentAnswer || hasExplicitOperatorInboxAnswer;
  }

  // 10. Assemble ordered timeline (`agentAnswerSteps` first, then phase-2 steps sorted by `afterMs`)
  const phase2: IoRulePlannedStep[] = [
    ...inboxSteps,
    ...channelSteps,
    ...agentObserveSteps,
    ...(winningDefaultAnswer ? [winningDefaultAnswer] : []),
    ...(winningExpire ? [winningExpire] : []),
  ].sort((a, b) => a.afterMs - b.afterMs);

  const steps: IoRulePlannedStep[] = [...agentAnswerSteps, ...phase2];

  const matched: IoRuleTestMatch[] = matchedEntries.map(({ rule, specificity }) => {
    const ruleSkips = skippedByRule.get(rule.id);
    return {
      ruleId: rule.id,
      ...(rule.label !== undefined ? { label: rule.label } : {}),
      source: rule.source,
      priority: rule.priority,
      specificity,
      ...(ruleSkips && ruleSkips.length > 0 ? { skippedSteps: ruleSkips } : {}),
    };
  });

  const plan: IoRuleExecutionPlan = {
    ownerEligible,
    inbox: hasInbox,
    agentAnswerSteps,
    agentObserveSteps,
    channelSteps,
    ...(winningDefaultAnswer ? { defaultAnswer: winningDefaultAnswer } : {}),
    ...(winningExpire ? { expire: winningExpire } : {}),
    steps,
    skipped,
    ...(escalationNotice ? { escalationNotice } : {}),
    allowsHeadlessUpgrade,
  };

  return {
    matched,
    plan,
    ...(notes.length > 0 ? { notes } : {}),
  };
}
