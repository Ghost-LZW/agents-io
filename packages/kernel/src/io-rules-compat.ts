import { createHash, randomBytes } from 'node:crypto';
import {
  APPOINTMENT_ID_PATTERN,
  classifyRequestRisk,
  parseRuleDuration,
  riskRank,
  type AgentResolver,
  type AppointedReplyArgs,
  type Appointment,
  type AppointmentDraft,
  type AppointmentMaxRisk,
  type AppointmentRequestKind,
  type AppointmentScope,
  type BodyOf,
  type IoRuleCondition,
  type RulesRemoveResult,
  type TurnContext,
} from '@agents-io/protocol';
import { DEFAULT_MAX_DELEGATION_DEPTH } from '@agents-io/session';
import type { Outcome } from './gateway.js';
import {
  DEFAULT_AGENT_TIMEOUT_MS,
  MAX_AGENT_TIMEOUT_MS,
  MIN_AGENT_TIMEOUT_MS,
  normalizeLegacySegment,
  type LegacyLoweredIoRule,
} from './io-rules-plan.js';
import type { IoRuleEngine, IoRuleStore, SessionResolveCmd } from './io-rules.js';
import type { RequestWaitStore } from './request-wait.js';

/*
 * Isolated deprecated `v1` compatibility layer for IO Rules (docs/design/io-rules/README.md §5.1).
 *
 * Keeps `appointments.list|add|remove`, `request.appointed.reply`, and host `callouts.resolve`
 * `{ kind: 'agent' }` working 100% compatibly as thin projections/aliases over `IoRuleStore`,
 * `IoRuleEngine`, and `RequestWaitStore` for clean removal in `v2.0`.
 */

const APPOINTMENT_ID_RE = new RegExp(APPOINTMENT_ID_PATTERN);
const ALLOWED_APPOINTMENT_KINDS = new Set<string>(['tool_approval', 'file_change', 'question', 'elicitation']);

function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

function projectKindsForRule(rule: LegacyLoweredIoRule): AppointmentRequestKind[] {
  if (rule.when?.kinds && rule.when.kinds.length > 0) {
    return rule.when.kinds.filter((k): k is AppointmentRequestKind => ALLOWED_APPOINTMENT_KINDS.has(k));
  }
  if (rule.on.includes('request')) {
    return ['tool_approval', 'file_change', 'question', 'elicitation'];
  }
  const out: AppointmentRequestKind[] = [];
  if (rule.on.includes('approval')) out.push('tool_approval', 'file_change');
  if (rule.on.includes('question')) out.push('question', 'elicitation');
  return out;
}

/**
 * Project a canonical `IoRule` carrying at least one `agent` `answer` step into a `v1` `Appointment`.
 * For multi-agent-step native rules, projects the first `agent` `answer` step (§5.1).
 */
export function projectRuleToAppointment(rule: LegacyLoweredIoRule): Appointment | undefined {
  const step = rule.steps.find((s) => s.target.kind === 'agent' && s.standing === 'answer');
  if (!step || step.target.kind !== 'agent') return undefined;

  const id = rule.legacyAppointmentId ?? rule.id;
  if (!APPOINTMENT_ID_RE.test(id)) return undefined;

  const kinds = projectKindsForRule(rule);
  if (kinds.length === 0) return undefined;

  const maxRisk: AppointmentMaxRisk = rule.when?.maxRisk === 'medium' ? 'medium' : 'low';
  const timeoutMs = parseRuleDuration(step.timeout ?? DEFAULT_AGENT_TIMEOUT_MS) ?? DEFAULT_AGENT_TIMEOUT_MS;
  const scope: AppointmentScope = {
    ...(rule.when?.sessions && rule.when.sessions.length > 0 ? { sessions: [...rule.when.sessions] } : {}),
    ...(rule.when?.agents && rule.when.agents.length > 0 ? { agents: [...rule.when.agents] } : {}),
    kinds,
    maxRisk,
  };

  return {
    id,
    source: rule.source === 'runtime' ? 'runtime' : 'config',
    appointedBy: rule.createdBy,
    delegate: { sessionKey: step.target.sessionKey },
    scope,
    timeoutMs,
    enabled: rule.enabled,
    createdAt: rule.createdAt,
    ...(rule.expiresAt !== undefined ? { expiresAt: rule.expiresAt } : {}),
    ...(rule.revokedAt !== undefined ? { revokedAt: rule.revokedAt } : {}),
    ...(rule.revokedBy !== undefined ? { revokedBy: rule.revokedBy } : {}),
  };
}

/** Deprecated `v1` alias (`appointments.list`): project matching rules from `IoRuleStore` (runtime first). */
export function appointmentsList(store: IoRuleStore, opts?: { includeAll?: boolean }): Appointment[] {
  const rules = store.getPlanningRules(opts);
  const runtime: Appointment[] = [];
  const config: Appointment[] = [];
  for (const rule of rules) {
    const projected = projectRuleToAppointment(rule);
    if (!projected) continue;
    if (projected.source === 'runtime') runtime.push(projected);
    else config.push(projected);
  }
  // Match prior `appointed.ts` ordering: runtime newest first, then config/legacy.
  runtime.sort((a, b) => (b.createdAt !== a.createdAt ? b.createdAt - a.createdAt : a.id.localeCompare(b.id)));
  return [...runtime, ...config];
}

/** Deprecated `v1` alias (`appointments.add`): validate & persist a canonical runtime rule in `io_rules`. */
export function appointmentsAdd(
  store: IoRuleStore,
  draft: AppointmentDraft,
  appointedBy: string,
  now = Date.now(),
): Outcome {
  const id = draft.id?.trim() || `apt_${randomBytes(6).toString('hex')}`;
  if (!APPOINTMENT_ID_RE.test(id)) {
    return {
      ok: false,
      code: 'bad_request',
      message: `invalid appointment id ${JSON.stringify(id)} (must match ${APPOINTMENT_ID_PATTERN})`,
    };
  }
  if (store.hasRuleIdConflict(id, now)) {
    return {
      ok: false,
      code: 'conflict',
      message: `appointment id ${JSON.stringify(id)} already exists`,
    };
  }

  const delegateKey = draft.delegate?.sessionKey?.trim() ?? '';
  if (!delegateKey) {
    return { ok: false, code: 'bad_request', message: 'delegate.sessionKey must be non-empty' };
  }
  if (delegateKey.startsWith('run:')) {
    return { ok: false, code: 'bad_request', message: 'task run sessions ("run:*") cannot be appointed as delegates' };
  }
  const delegateErr = store.validateDelegateSession(delegateKey, 'answer');
  if (delegateErr) {
    return { ok: false, code: 'bad_request', message: delegateErr.reason };
  }

  const sessions = draft.scope?.sessions?.map((s) => s.trim()).filter(Boolean);
  const agents = draft.scope?.agents?.map((a) => a.trim()).filter(Boolean);
  if ((!sessions || sessions.length === 0) && (!agents || agents.length === 0)) {
    return { ok: false, code: 'bad_request', message: 'scope must specify at least one session or agent' };
  }
  if (sessions?.some((s) => s.endsWith('*') && s.slice(0, -1).length === 0)) {
    return { ok: false, code: 'bad_request', message: 'scope.sessions wildcard must have a non-empty prefix before "*"' };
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

  const timeoutMs = draft.timeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_AGENT_TIMEOUT_MS || timeoutMs > MAX_AGENT_TIMEOUT_MS) {
    return {
      ok: false,
      code: 'bad_request',
      message: `timeoutMs must be an integer in [${MIN_AGENT_TIMEOUT_MS}, ${MAX_AGENT_TIMEOUT_MS}]`,
    };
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

  const when: IoRuleCondition = {
    ...(sessions && sessions.length > 0 ? { sessions } : {}),
    ...(agents && agents.length > 0 ? { agents } : {}),
    kinds,
    maxRisk,
  };
  const revokedAt = draft.enabled === false ? now : undefined;
  const revokedBy = draft.enabled === false ? appointedBy : undefined;

  const storedRule = store.addLegacyAppointmentRule({
    id,
    appointedBy,
    delegateSessionKey: delegateKey,
    when,
    timeoutMs,
    enabled: draft.enabled !== false,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(revokedAt !== undefined ? { revokedAt } : {}),
    ...(revokedBy !== undefined ? { revokedBy } : {}),
    now,
  });

  const projected = projectRuleToAppointment(storedRule);
  if (!projected) {
    return { ok: false, code: 'internal', message: 'failed to project created appointment rule' };
  }
  return { ok: true, value: projected };
}

/**
 * Deprecated `v1` alias (`appointments.remove`): resolves runtime rule `X` first, then
 * `'legacy:appoint:' + X` (or matching `legacyAppointmentId`), revokes it in `IoRuleStore`,
 * and immediately escalates any active grants via `IoRuleEngine.onRuleRemoved`.
 */
export async function appointmentsRemove(
  store: IoRuleStore,
  engine: IoRuleEngine,
  appointmentId: string,
  revokedBy: string,
): Promise<{ removed: boolean; appointment?: Appointment }> {
  const trimmed = appointmentId.trim();
  if (!trimmed) return { removed: false };

  const all = store.getPlanningRules({ includeAll: true });
  const legacyCandidateId = `legacy:appoint:${normalizeLegacySegment(trimmed)}`;
  const target =
    all.find((r) => r.source === 'runtime' && r.id === trimmed) ??
    all.find((r) => r.id === trimmed) ??
    all.find((r) => r.id === legacyCandidateId) ??
    all.find((r) => r.legacyAppointmentId === trimmed);

  if (!target || target.source === 'default') {
    return { removed: false };
  }

  const res = store.remove(target.id, revokedBy);
  if (!res.ok) return { removed: false };
  const val = res.value as RulesRemoveResult;
  if (val.removed) {
    await engine.onRuleRemoved(target.id);
  }
  const refreshed = store.findRule(target.id, { includeAll: true });
  const appointment = refreshed ? projectRuleToAppointment(refreshed) : undefined;
  return { removed: val.removed, ...(appointment !== undefined ? { appointment } : {}) };
}

/**
 * Deprecated `v1` alias (`request.appointed.reply` & MCP `reply_appointed_request`):
 * looks up the active grant by SHA-256 `review_token_hash` and forwards straight into
 * `IoRuleEngine.resolveFromSessionCaller`.
 */
export async function requestAppointedReply(
  engine: IoRuleEngine,
  requestWait: RequestWaitStore,
  callingSessionKey: string,
  args: AppointedReplyArgs,
): Promise<Outcome> {
  const token = args.reviewToken?.trim();
  if (!token) {
    return { ok: false, code: 'bad_request', message: 'reviewToken is required', retryable: false };
  }
  const tokenHash = sha256Hex(token);
  const waitRow = requestWait.findActiveByReviewTokenHash(tokenHash);
  if (!waitRow) {
    return {
      ok: false,
      code: 'review_expired',
      message: 'review token is invalid, expired, or already used',
      retryable: false,
    };
  }

  let cmd: SessionResolveCmd;
  if (args.action === 'pass_up') {
    cmd = {
      type: 'resolve',
      sessionKey: waitRow.sessionKey,
      requestId: waitRow.requestId,
      passOn: true,
      ...(args.note !== undefined ? { note: args.note } : {}),
    };
  } else {
    if (!args.decision) {
      return {
        ok: false,
        code: 'bad_request',
        message: 'decision is required when action is "answer"',
        retryable: false,
      };
    }
    cmd = {
      type: 'resolve',
      sessionKey: waitRow.sessionKey,
      requestId: waitRow.requestId,
      decision: args.decision,
      ...(args.note !== undefined ? { note: args.note } : {}),
    };
  }

  return engine.resolveFromSessionCaller(callingSessionKey, cmd, {
    viaLegacyReply: true,
    expectedTurnKey: waitRow.turnKey,
  });
}

export interface HostAgentResolverCheckDeps {
  isObservedSession: (sessionKey: string) => boolean;
  agentOfSession: (sessionKey: string) => string | undefined;
  bindingOfSession?: (sessionKey: string, ctx?: TurnContext) => string | undefined;
  hasPendingAgentPath: (delegateKey: string, askingKey: string) => boolean;
  maxDelegationDepth?: () => number;
  now?: () => number;
}

function matchSessionPatterns(patterns: readonly string[], sessionKey: string): boolean {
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
 * Validate a host `callouts.resolve` returning `resolver.kind === 'agent'` against active IO rules
 * / appointments and all mandatory Stage 0 §4 (`RQ-6`, `RQ-8`) refusal guards.
 */
export function validateHostAgentResolver(
  store: IoRuleStore,
  deps: HostAgentResolverCheckDeps,
  resolver: AgentResolver,
  req: BodyOf<'request.opened'>,
  ctx: TurnContext,
): { ok: true; resolver: AgentResolver } | { ok: false; reason: string } {
  const now = deps.now ? deps.now() : Date.now();
  if (deps.isObservedSession(ctx.sessionKey)) {
    return { ok: false, reason: 'observed_session_human_only' };
  }
  if (
    req.kind === 'permissions' ||
    req.questions?.some((q) => q.secret === true) ||
    classifyRequestRisk(req) === 'high'
  ) {
    return { ok: false, reason: 'high_risk_human_only' };
  }
  if (req.expiresAt !== undefined && Number.isFinite(req.expiresAt) && req.expiresAt <= now) {
    return { ok: false, reason: 'request_expired' };
  }

  const lookupId = resolver.ruleId ?? resolver.appointmentId;
  const activeRules = store.getPlanningRules({ includeAll: false, now });
  const rule =
    activeRules.find((r) => r.id === lookupId) ??
    activeRules.find((r) => r.legacyAppointmentId === resolver.appointmentId) ??
    activeRules.find((r) => r.id === `legacy:appoint:${normalizeLegacySegment(resolver.appointmentId)}`);
  if (!rule) return { ok: false, reason: 'out_of_appointment_scope' };

  const stepIndex = rule.steps.findIndex(
    (s) => s.target.kind === 'agent' && s.standing === 'answer' && s.target.sessionKey === resolver.sessionKey,
  );
  if (stepIndex < 0) return { ok: false, reason: 'out_of_appointment_scope' };
  const step = rule.steps[stepIndex]!;

  if (resolver.sessionKey === ctx.sessionKey) {
    return { ok: false, reason: 'self_resolution_forbidden' };
  }
  if (store.validateDelegateSession(resolver.sessionKey, 'answer') !== undefined) {
    return { ok: false, reason: 'out_of_appointment_scope' };
  }

  const reqEvent = req.kind === 'question' || req.kind === 'elicitation' ? 'question' : 'approval';
  if (!rule.on.includes('request') && !rule.on.includes(reqEvent)) {
    return { ok: false, reason: 'out_of_appointment_scope' };
  }

  const kinds = projectKindsForRule(rule);
  const maxRisk: AppointmentMaxRisk = rule.when?.maxRisk === 'medium' ? 'medium' : 'low';
  const risk = classifyRequestRisk(req);
  if (!kinds.includes(req.kind as AppointmentRequestKind) || riskRank(risk) > riskRank(maxRisk)) {
    return { ok: false, reason: 'out_of_appointment_scope' };
  }
  if (rule.when?.minRisk !== undefined && riskRank(risk) < riskRank(rule.when.minRisk)) {
    return { ok: false, reason: 'out_of_appointment_scope' };
  }

  const w = rule.when;
  const agentName = deps.agentOfSession(ctx.sessionKey);
  const bindingId = deps.bindingOfSession?.(ctx.sessionKey, ctx);
  if (w) {
    if (rule.legacyAppointmentId !== undefined) {
      const sessOk = w.sessions ? matchSessionPatterns(w.sessions, ctx.sessionKey) : false;
      const agentOk = agentName !== undefined && w.agents?.includes(agentName) === true;
      if (!sessOk && !agentOk) return { ok: false, reason: 'out_of_appointment_scope' };
    } else {
      if (w.sessions !== undefined && !matchSessionPatterns(w.sessions, ctx.sessionKey)) {
        return { ok: false, reason: 'out_of_appointment_scope' };
      }
      if (w.agents !== undefined && (!agentName || !w.agents.includes(agentName))) {
        return { ok: false, reason: 'out_of_appointment_scope' };
      }
      if (w.bindings !== undefined && (!bindingId || !w.bindings.includes(bindingId))) {
        return { ok: false, reason: 'out_of_appointment_scope' };
      }
    }
  }

  const effectiveChain: string[] = [];
  const seen = new Set<string>();
  for (const sk of [...(ctx.delegationChain ?? []), ctx.sessionKey]) {
    if (sk && !seen.has(sk)) {
      seen.add(sk);
      effectiveChain.push(sk);
    }
  }
  const rawMax = deps.maxDelegationDepth?.();
  const maxDepth = rawMax !== undefined && Number.isInteger(rawMax) && rawMax >= 1 && rawMax <= 6 ? rawMax : DEFAULT_MAX_DELEGATION_DEPTH;

  if (effectiveChain.includes(resolver.sessionKey)) return { ok: false, reason: 'delegation_cycle' };
  if (effectiveChain.length >= maxDepth) return { ok: false, reason: 'delegation_depth_exceeded' };
  if (deps.hasPendingAgentPath(resolver.sessionKey, ctx.sessionKey)) {
    return { ok: false, reason: 'delegation_cycle' };
  }

  const ruleTimeoutMs = parseRuleDuration(step.timeout ?? DEFAULT_AGENT_TIMEOUT_MS) ?? DEFAULT_AGENT_TIMEOUT_MS;
  const clampedTimeout = Math.max(MIN_AGENT_TIMEOUT_MS, Math.min(ruleTimeoutMs, resolver.timeoutMs));

  return {
    ok: true,
    resolver: {
      ...resolver,
      appointedBy: rule.createdBy,
      appointmentId: rule.legacyAppointmentId ?? rule.id,
      ruleId: rule.id,
      stepIndex,
      timeoutMs: clampedTimeout,
      kinds: [...kinds],
      maxRisk,
      chain: effectiveChain,
    },
  };
}
