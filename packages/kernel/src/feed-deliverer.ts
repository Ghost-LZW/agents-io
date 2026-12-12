import { randomUUID } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  DELIVERIES_LIMIT_DEFAULT,
  DELIVERIES_LIMIT_MAX,
  redactLine,
  restoreEach,
  routeKey,
  type BodyOf,
  type ChannelAdapter,
  type ContentBlock,
  type Decision,
  type DeliveriesListAnswer,
  type DeliveriesListQuery,
  type FeedDelivery,
  type FeedDeliveryCategory,
  type FeedDeliveryStatus,
  type FeedNoticeBlock,
  type FeedRouteCategory,
  type InboundEnvelope,
  type Origin,
  type RenderedMessage,
  type ReplyRoute,
  type RequestNextAction,
  type RequestRiskLevel,
  type ResolvedBy,
  type Resolver,
  type TurnContext,
  type WaitNotice,
  type WaitNoticeBlock,
} from '@agents-io/protocol';
import {
  OWNER_LABEL,
  QUESTION_KEY,
  actionId,
  buildResumeHint,
  contentText,
  questionActionId,
  questionPrompt,
  requestTurnKey,
  waitNoticeLine,
  type CommandResult,
  type Hub,
  type IngressResult,
  type Outbox,
  type QuestionData,
  type RequestMilestoneEvent,
} from '@agents-io/session';
import type { FeedRouteRule } from './config.js';
import type { LogFn, Outcome } from './gateway.js';
import { isHostOrigin } from './host.js';
import type { RequestWaitStore } from './request-wait.js';
import type { KernelWaits } from './waits.js';

const DAY = 86_400_000;
const MAX_PREVIEW_CHARS = 800;
const MAX_OUTCOME_DETAIL_CHARS = 120;
const MAX_RESOLVED_OUTCOMES = 500;

const DECISION_LABEL: Record<'allow_once' | 'allow_session' | 'deny', string> = {
  allow_once: 'Allow once',
  allow_session: 'Allow session',
  deny: 'Deny',
};

interface ChoiceEntry {
  index: number;
  label: string;
  decision: Decision;
}

interface ReceiptMeta {
  title?: string;
  turnId?: string;
  turnKey?: string;
  choices?: ChoiceEntry[];
  singleChoiceQuestionId?: string;
  secret?: boolean;
  mirrored?: boolean;
  viaWait?: boolean;
  folded?: boolean;
  burstSummary?: boolean;
  foldedCount?: number;
  readOnly?: boolean;
  isCard?: boolean;
  shortNum?: number;
  stage?: 'initial' | 'reminder';
  reminderIndex?: number;
  settledReason?: string;
  answeredBy?: ResolvedBy;
}

export interface RuleChannelDestination {
  channel: string;
  account?: string;
  conversationId?: string;
  threadId?: string;
}

export interface RuleChannelRequestStep {
  /** Stored rule ID written to `feed_deliveries.rule_id` (`legacyRouteId` for legacy `feed.routes`). */
  ruleId: string;
  /** Canonical `IoRule.id` used in `:step:<ruleId>:<stepIndex>` item keys. */
  canonicalRuleId: string;
  stepIndex: number;
  stepKey: string;
  afterMs: number;
  target: RuleChannelDestination;
  standing?: 'observe' | 'answer';
  label?: string;
  isLegacy: boolean;
  legacyReminderIndex?: number;
  legacyForceReminderStage?: boolean;
}

export interface RuleChannelNoticeStep {
  ruleId: string;
  target: RuleChannelDestination;
  label?: string;
  burst?: { maxPerWindow: number; windowMs: number };
}

export interface DeliverRuleRequestStepsArgs {
  sessionKey: string;
  turnId?: string;
  turnKey: string;
  request: BodyOf<'request.opened'>;
  openedAt: number;
  waitingSince: number;
  now: number;
  riskLevel: RequestRiskLevel;
  steps: readonly RuleChannelRequestStep[];
  executedStepKeys: readonly string[];
  isTimedStep: boolean;
  nextReminderStage?: number;
  nextAction?: RequestNextAction;
  nextActionAt?: number;
  defaultAt?: number;
  expiresAt?: number;
  screen?: boolean;
}

export interface DeliverRuleRequestStepsResult {
  committed: boolean;
  deliveredCount: number;
}

export interface OwnerNoticeDeliveryOptions {
  durationMs?: number;
  syntheticNoInbox?: boolean;
}

type BufferedEvent =
  | { kind: 'opened'; sessionKey: string; req: BodyOf<'request.opened'>; meta?: { openedAt?: number; turnId?: string } }
  | { kind: 'reminder'; event: RequestMilestoneEvent }
  | { kind: 'rule_steps'; args: DeliverRuleRequestStepsArgs }
  | { kind: 'resolved'; sessionKey: string; requestId: string; decision: Decision | null; by: ResolvedBy; reason?: string; turnId?: string }
  | { kind: 'notice'; notice: WaitNotice; opts?: OwnerNoticeDeliveryOptions };

interface StoredRow {
  id: string;
  item_key: string;
  kind: 'request' | 'notice';
  category: FeedDeliveryCategory;
  session_key: string;
  request_id: string | null;
  notice_seq: number | null;
  event_id: string | null;
  rule_id: string;
  target: string;
  channel: string;
  account: string;
  conversation_id: string;
  canonical_conversation_id: string | null;
  thread_id: string | null;
  provider_message_id: string | null;
  status: FeedDeliveryStatus;
  sent_at: number;
  closed_at: number | null;
  closed_where: string | null;
  error: string | null;
  meta_json: string | null;
}

interface ResolvedOutcome {
  summary: string;
  closedWhere?: string;
  closedAt: number;
  isSecret: boolean;
  withdrawn?: boolean;
  header?: string;
  settledReason?: string;
  answeredBy?: ResolvedBy;
}

export interface FeedDelivererDeps {
  db: DatabaseSync;
  rules: readonly FeedRouteRule[];
  owners: () => string[];
  ownerRoute: () => ReplyRoute | null;
  hub: Hub;
  hasPendingRequest: (sessionKey: string, requestId: string) => boolean;
  resolveRequest: (sessionKey: string, requestId: string, decision: Decision, origin: Origin) => Promise<CommandResult>;
  /**
   * Its owners may answer a request of this session that names nobody: the request is answered in
   * the session's terminal (its binding declares `answers: "screen"` or `"none"`), whoever started it;
   * never a shared or isolated session.
   */
  isOwnerScreenSession: (sessionKey: string) => boolean;
  agentOf: (sessionKey: string) => string | undefined;
  channelFor: (route: { channel: string; account: string }) => { adapter: ChannelAdapter; account: string } | undefined;
  configuredAccounts: (channel: string) => string[];
  outbox: Outbox;
  waits: KernelWaits;
  turnNoticeAfterMs: () => number;
  log: LogFn;
  retainMs?: number;
  now?: () => number;
  /** Durable request waiting store (shares `db` for single-tx reminder persistence, `RQ-7`). */
  requestWait?: RequestWaitStore;
  /** Returns true when effective waiting policy for this session/request has at least one reminder configured. */
  hasReminders?: (sessionKey: string, req?: BodyOf<'request.opened'>, ctx?: TurnContext) => boolean;
  /** Called immediately after a reminder milestone commits atomically to SQLite. */
  onReminderCommitted?: (event: RequestMilestoneEvent) => void;
  /** Optional IO Rules headless-upgrade check (replaces legacy `hasMatchingRunningRule` when provided). */
  allowsHeadlessUpgrade?: (req: BodyOf<'request.opened'>, ctx: TurnContext) => boolean;
  /** Optional IO Rules notice planner (replaces scanning `d.rules` directly in `onOwnerNotice`). */
  planNoticeSteps?: (args: {
    notice: WaitNotice;
    category: FeedDeliveryCategory;
    sessionKey: string;
    critical: boolean;
    durationMs?: number;
  }) => RuleChannelNoticeStep[];
  /** Called immediately after rule-driven request steps commit atomically to SQLite. */
  onRuleStepsCommitted?: (info: {
    sessionKey: string;
    requestId: string;
    openedAt: number;
    turnId?: string;
    isTimedStep: boolean;
  }) => void;
  /** Default notice burst-folding policy (default: 3 notices per 5m per destination+category). */
  noticeBurst?: { maxPerWindow: number; windowMs: number };
}

interface NoticeBurstBucket {
  key: string;
  category: FeedDeliveryCategory;
  windowStartAt: number;
  windowEndAt: number;
  windowMs: number;
  windowSeq: number;
  sentInWindow: number;
  foldedCount: number;
  /** First folded session key (empty string when multiple distinct sessions were folded). */
  foldedSessionKey: string | undefined;
  /** Human-readable display labels (up to 3) included in the `"+N more"` summary text. */
  sampleLabels: string[];
  lastRuleId: string;
  target: string;
  adapter: ChannelAdapter;
  dest: ReplyRoute;
  canonical: string | undefined;
  timer?: ReturnType<typeof setTimeout>;
}

const DEFAULT_FEED_BURST_MAX = 3;
const DEFAULT_FEED_BURST_WINDOW_MS = 5 * 60_000;

function truncateUtf16(raw: string, maxUnits: number): string {
  const tw = (raw as unknown as { toWellFormed?: () => string }).toWellFormed;
  const s = typeof tw === 'function' ? tw.call(raw) : raw;
  if (s.length <= maxUnits) return s;
  let end = Math.max(0, maxUnits - 1);
  if (end > 0) {
    const cu = s.charCodeAt(end - 1);
    if (cu >= 0xd800 && cu <= 0xdbff) end -= 1;
  }
  return `${s.slice(0, end)}…`;
}

function sanitizePreview(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = redactLine(raw).trim();
  if (!cleaned) return undefined;
  return truncateUtf16(cleaned, MAX_PREVIEW_CHARS);
}

/** The person a send reported for a user-handle target (`SendResult.providerPerson`), as stored; null when none. */
function personJson(rec: { providerPerson?: { channelUserId: string; displayName?: string } }): string | null {
  const p = rec.providerPerson;
  return p?.channelUserId ? JSON.stringify({ channelUserId: p.channelUserId, ...(p.displayName ? { displayName: p.displayName } : {}) }) : null;
}

function parseMeta(raw: string | null): ReceiptMeta {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as ReceiptMeta) : {};
  } catch {
    return {};
  }
}

function formatShortDuration(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  if (hr < 48) return remMin > 0 ? `${hr}h${remMin}m` : `${hr}h`;
  const days = Math.floor(hr / 24);
  const remHr = hr % 24;
  return remHr > 0 ? `${days}d${remHr}h` : `${days}d`;
}

function parseReminderStageFromItemKey(itemKey: string): number | undefined {
  const m = /:rem:(\d+)$/.exec(itemKey);
  return m ? Number(m[1]) : undefined;
}

function rowToDelivery(r: StoredRow, requestWait?: RequestWaitStore): FeedDelivery {
  const meta = parseMeta(r.meta_json);
  const parsedRem = r.kind === 'request' ? parseReminderStageFromItemKey(r.item_key) : undefined;
  const stage: 'initial' | 'reminder' | undefined =
    meta.stage ?? (r.kind === 'request' ? (parsedRem !== undefined ? 'reminder' : 'initial') : undefined);
  const reminderIndex = meta.reminderIndex ?? parsedRem;
  const waitRec =
    r.kind === 'request' && r.request_id && requestWait
      ? (meta.turnKey !== undefined
          ? requestWait.get(r.session_key, meta.turnKey, r.request_id)
          : meta.turnId !== undefined
            ? requestWait.get(r.session_key, meta.turnId, r.request_id)
            : requestWait.getActive(r.session_key, r.request_id))
      : undefined;
  return {
    id: r.id,
    itemKey: r.item_key,
    kind: r.kind,
    category: r.category,
    sessionKey: r.session_key,
    ...(r.request_id !== null ? { requestId: r.request_id } : {}),
    ...(r.notice_seq !== null ? { noticeSeq: r.notice_seq } : {}),
    ...(r.event_id !== null ? { eventId: r.event_id } : {}),
    ruleId: r.rule_id,
    target: r.target,
    channel: r.channel,
    account: r.account,
    conversationId: r.conversation_id,
    ...(r.thread_id !== null ? { threadId: r.thread_id } : {}),
    ...(r.provider_message_id !== null ? { providerMessageId: r.provider_message_id } : {}),
    status: r.status,
    sentAt: r.sent_at,
    ...(r.closed_at !== null ? { closedAt: r.closed_at } : {}),
    ...(r.closed_where !== null ? { closedWhere: r.closed_where } : {}),
    ...(r.error !== null ? { error: r.error } : {}),
    ...(stage !== undefined ? { stage } : {}),
    ...(reminderIndex !== undefined ? { reminderIndex } : {}),
    ...(waitRec !== undefined ? { waitState: waitRec.state } : {}),
    ...(waitRec?.nextAction !== undefined ? { nextAction: waitRec.nextAction } : {}),
    ...(waitRec?.nextActionAt !== undefined ? { nextActionAt: waitRec.nextActionAt } : {}),
    ...(meta.answeredBy !== undefined ? { answeredBy: meta.answeredBy } : {}),
  };
}

function isOwnerOrigin(origin: Origin | undefined, owners: ReadonlySet<string>): boolean {
  if (!origin || origin.kind === 'peer') return false;
  const id = origin.principal?.id;
  if ((origin.principal?.labels ?? []).includes(OWNER_LABEL)) return origin.kind === 'human';
  return origin.kind === 'human' && id !== undefined && owners.has(id);
}

function requestCategory(req: BodyOf<'request.opened'>): 'approval' | 'question' {
  return req.kind === 'question' || req.kind === 'elicitation' ? 'question' : 'approval';
}

function ruleMatchesCategory(when: readonly FeedRouteCategory[], category: FeedDeliveryCategory): boolean {
  // `feed.routes` (legacy) predate machine events: only IO rules (`on: ["machine"]`) route them.
  if (category === 'machine') return false;
  if (when.includes(category)) return true;
  if ((category === 'approval' || category === 'question') && when.includes('request')) return true;
  return false;
}

function isCriticalRecoveryNotice(notice: WaitNotice): boolean {
  if (
    notice.eventId.startsWith('delivery_uncertain:') ||
    notice.eventId.startsWith('turn_cut:') ||
    notice.eventId.startsWith('request_parked:') ||
    notice.eventId.startsWith('default_assumed:') ||
    notice.eventId.startsWith('agent_answered:')
  ) {
    return true;
  }
  return (
    notice.block.event === 'notice' &&
    (notice.block.code === 'delivery_uncertain' ||
      notice.block.code === 'turn_cut' ||
      notice.block.code === 'request.expired_parked' ||
      notice.block.code === 'request.default_assumed' ||
      notice.block.code === 'request.answered_by_agent')
  );
}

function isDeliveryUncertainNotice(notice: WaitNotice): boolean {
  if (notice.eventId.startsWith('delivery_uncertain:')) return true;
  return notice.block.event === 'notice' && notice.block.code === 'delivery_uncertain';
}

function sameConversation(a: ReplyRoute, channel: string, account: string, convId: string, canonicalConvId?: string | null, threadId?: string | null): boolean {
  if (a.channel !== channel || a.account !== account) return false;
  const convMatch = a.conversationId === convId || (canonicalConvId ? a.conversationId === canonicalConvId : false);
  if (!convMatch) return false;
  if (threadId !== undefined && threadId !== null && a.threadId !== threadId) return false;
  return true;
}

const WITHDRAW_REASON_LABEL: Record<string, string> = {
  host_restarted: 'host restarted',
  harness_closed: 'harness closed',
  executor_restarted: 'executor restarted',
  executor_revoked: 'executor revoked',
  lane_closed: 'lane closed',
  session_ended: 'session ended',
  agent_unavailable: 'agent unavailable',
};

function formatWithdrawReason(reason: string | undefined): string | undefined {
  if (!reason) return undefined;
  const known = WITHDRAW_REASON_LABEL[reason];
  if (known) return known;
  const cleaned = truncateUtf16(redactLine(reason).replace(/_/g, ' ').trim(), MAX_OUTCOME_DETAIL_CHARS);
  return cleaned.length > 0 ? cleaned : undefined;
}

function outcomeSummary(
  decision: Decision | null,
  by: ResolvedBy,
  isSecret: boolean,
  reason?: string,
): { summary: string; closedWhere?: string; withdrawn?: boolean; header?: string } {
  if (reason === 'expired_parked' || reason === 'expired_unparkable' || (by === 'timeout' && decision === null)) {
    return {
      summary: 'Expired — turn parked',
      closedWhere: 'expired_parked',
      withdrawn: true,
      header: 'Expired — turn parked',
    };
  }
  if (by === 'runtime_cancelled' || (decision === null && typeof by !== 'object' && by !== 'timeout')) {
    const label = formatWithdrawReason(reason);
    const closedWhere = typeof by === 'string' ? by : 'runtime_cancelled';
    return { summary: label ? `Withdrawn (${label})` : 'Withdrawn', closedWhere, withdrawn: true };
  }
  if (typeof by === 'object' && by.kind === 'default') {
    let summary = 'Assumed default';
    if (!isSecret && decision?.kind === 'answer') {
      const vals = Object.values(decision.answers)
        .map((v) => (Array.isArray(v) ? v.join(', ') : v))
        .filter((s) => s.length > 0)
        .join('; ');
      const safe = vals ? truncateUtf16(redactLine(vals).trim(), MAX_OUTCOME_DETAIL_CHARS) : '';
      if (safe) summary = `Assumed default: ${safe}`;
    }
    return { summary, closedWhere: 'default_assumed', header: 'Assumed default' };
  }
  const byObj = typeof by === 'object' ? (by as { kind: string; id?: string; where?: string; appointedBy?: string }) : undefined;
  const closedWhere: string | undefined = byObj
    ? (byObj.where ?? (byObj.kind === 'agent' ? byObj.id ?? 'agent' : byObj.kind))
    : typeof by === 'string'
      ? by
      : undefined;
  let core: string;
  if (by === 'timeout') core = 'Timed out';
  else if (decision?.kind === 'allow_once') core = 'Allowed once';
  else if (decision?.kind === 'allow_session') core = 'Allowed for session';
  else if (decision?.kind === 'deny') {
    const msg = decision.message ? truncateUtf16(redactLine(decision.message).trim(), MAX_OUTCOME_DETAIL_CHARS) : '';
    core = msg ? `Denied: ${msg}` : 'Denied';
  } else if (decision?.kind === 'answer') {
    if (isSecret) {
      core = 'Answered';
    } else {
      const vals = Object.values(decision.answers)
        .map((v) => (Array.isArray(v) ? v.join(', ') : v))
        .filter((s) => s.length > 0)
        .join('; ');
      const safe = vals ? truncateUtf16(redactLine(vals).trim(), MAX_OUTCOME_DETAIL_CHARS) : '';
      core = safe ? `Answered: ${safe}` : 'Answered';
    }
  } else {
    core = byObj && byObj.kind === 'human' ? 'Answered' : 'Resolved';
  }
  if (byObj && byObj.kind === 'agent') {
    const who = byObj.id ?? 'agent';
    const byLine = byObj.appointedBy ? ` (appointed by ${byObj.appointedBy})` : '';
    return { summary: `${core} — answered for you by ${who}${byLine}`, ...(closedWhere ? { closedWhere } : {}) };
  }
  const summary = closedWhere ? `${core} (via ${closedWhere})` : core;
  return { summary, ...(closedWhere ? { closedWhere } : {}) };
}

export class FeedDeliverer {
  private readonly now: () => number;
  private readonly listeners = new Set<(receipt: FeedDelivery) => void>();
  private readonly resolvedOutcomes = new Map<string, ResolvedOutcome>();
  private readonly closingIds = new Set<string>();
  private readonly pendingOps = new Set<Promise<void>>();
  private readonly startupBuffer: BufferedEvent[] = [];
  private readonly noticeBurstBuckets = new Map<string, NoticeBurstBucket>();
  private burstWindowSeq = 0;
  private channelsReady = false;
  private sendingReconciled = false;
  private started = false;
  private stopped = false;
  private q: Record<
    | 'insert'
    | 'markSent'
    | 'markFailed'
    | 'markClosed'
    | 'byRequest'
    | 'byQuote'
    | 'openInConv'
    | 'openOrSendingInConv'
    | 'sendingReceipts'
    | 'openRequests'
    | 'canonicalOf'
    | 'personOf'
    | 'hasDest'
    | 'prune',
    StatementSync
  >;

  constructor(private readonly d: FeedDelivererDeps) {
    this.now = d.now ?? Date.now;
    d.db.exec(`
      CREATE TABLE IF NOT EXISTS feed_deliveries (
        id TEXT PRIMARY KEY,
        item_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        category TEXT NOT NULL,
        session_key TEXT NOT NULL,
        request_id TEXT,
        notice_seq INTEGER,
        event_id TEXT,
        rule_id TEXT NOT NULL,
        target TEXT NOT NULL,
        channel TEXT NOT NULL,
        account TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        canonical_conversation_id TEXT,
        thread_id TEXT,
        provider_message_id TEXT,
        status TEXT NOT NULL,
        sent_at INTEGER NOT NULL,
        closed_at INTEGER,
        closed_where TEXT,
        error TEXT,
        meta_json TEXT
      ) WITHOUT ROWID;
      CREATE UNIQUE INDEX IF NOT EXISTS feed_deliveries_dedupe
        ON feed_deliveries (item_key, channel, account, conversation_id, IFNULL(thread_id, ''));
      CREATE INDEX IF NOT EXISTS feed_deliveries_session ON feed_deliveries (session_key, sent_at);
      CREATE INDEX IF NOT EXISTS feed_deliveries_request ON feed_deliveries (session_key, request_id);
      CREATE INDEX IF NOT EXISTS feed_deliveries_status ON feed_deliveries (status, sent_at);
    `);
    // The person a delivery's user-handle target named (`SendResult.providerPerson`), as JSON; added after the table.
    const cols = new Set((d.db.prepare('PRAGMA table_info(feed_deliveries)').all() as { name: string }[]).map((c) => c.name));
    if (!cols.has('person_json')) d.db.exec('ALTER TABLE feed_deliveries ADD COLUMN person_json TEXT');
    const p = (sql: string) => d.db.prepare(sql);
    this.q = {
      insert: p(`
        INSERT OR IGNORE INTO feed_deliveries (
          id, item_key, kind, category, session_key, request_id, notice_seq, event_id,
          rule_id, target, channel, account, conversation_id, canonical_conversation_id,
          thread_id, provider_message_id, status, sent_at, closed_at, closed_where, error, meta_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      markSent: p(`
        UPDATE feed_deliveries
        SET status = 'sent', provider_message_id = ?, canonical_conversation_id = ?, person_json = ?
        WHERE id = ? AND status = 'sending'
      `),
      markFailed: p(`
        UPDATE feed_deliveries
        SET status = 'failed', error = ?
        WHERE id = ? AND status = 'sending'
      `),
      markClosed: p(`
        UPDATE feed_deliveries
        SET status = 'closed', closed_at = ?, closed_where = ?, meta_json = ?
        WHERE id = ? AND status != 'closed'
      `),
      byRequest: p(`SELECT * FROM feed_deliveries WHERE session_key = ? AND request_id = ?`),
      byQuote: p(`
        SELECT * FROM feed_deliveries
        WHERE channel = ? AND account = ? AND provider_message_id = ?
          AND (conversation_id = ? OR canonical_conversation_id = ?)
          AND IFNULL(thread_id, '') = ?
          AND kind = 'request'
        ORDER BY sent_at DESC LIMIT 1
      `),
      openInConv: p(`
        SELECT * FROM feed_deliveries
        WHERE channel = ? AND account = ?
          AND (conversation_id = ? OR canonical_conversation_id = ?)
          AND IFNULL(thread_id, '') = ?
          AND kind = 'request' AND status = 'sent'
        ORDER BY sent_at ASC, id ASC
      `),
      openOrSendingInConv: p(`
        SELECT * FROM feed_deliveries
        WHERE channel = ? AND account = ?
          AND (conversation_id = ? OR canonical_conversation_id = ? OR conversation_id = ? OR canonical_conversation_id = ?)
          AND IFNULL(thread_id, '') = ?
          AND kind = 'request' AND status IN ('sending', 'sent')
        ORDER BY sent_at ASC, id ASC
      `),
      sendingReceipts: p(`
        SELECT * FROM feed_deliveries
        WHERE status = 'sending'
        ORDER BY sent_at ASC, id ASC
      `),
      openRequests: p(`
        SELECT * FROM feed_deliveries
        WHERE kind = 'request' AND status = 'sent'
        ORDER BY sent_at ASC, id ASC
      `),
      canonicalOf: p(`
        SELECT canonical_conversation_id FROM feed_deliveries
        WHERE channel = ? AND account = ? AND conversation_id = ?
          AND canonical_conversation_id IS NOT NULL
          AND status IN ('sent', 'closed')
        ORDER BY sent_at DESC LIMIT 1
      `),
      personOf: p(`
        SELECT person_json FROM feed_deliveries
        WHERE channel = ? AND account = ? AND conversation_id = ?
          AND person_json IS NOT NULL
          AND status IN ('sent', 'closed')
        ORDER BY sent_at DESC LIMIT 1
      `),
      hasDest: p(`
        SELECT 1 FROM feed_deliveries
        WHERE item_key = ? AND channel = ? AND account = ?
          AND (
            conversation_id = ? OR canonical_conversation_id = ?
            OR conversation_id = ? OR canonical_conversation_id = ?
          )
          AND IFNULL(thread_id, '') = ?
        LIMIT 1
      `),
      prune: p(`DELETE FROM feed_deliveries WHERE status IN ('closed', 'failed') AND sent_at < ?`),
    };
    const retain = d.retainMs ?? 30 * DAY;
    this.q.prune.run(this.now() - retain);
  }

  /** Expand human resolver principals across all configured/local owner principals when any owner is present. */
  expandOwnerResolver(r: Resolver): Resolver {
    if (r.kind === 'model') {
      return r.escalate !== undefined ? { ...r, escalate: this.expandOwnerResolver(r.escalate) as typeof r.escalate } : r;
    }
    if (r.kind === 'agent') {
      if (r.escalate === undefined) return r;
      const expanded = this.expandOwnerResolver(r.escalate);
      return expanded.kind === 'human' ? { ...r, escalate: expanded } : r;
    }
    if (r.kind !== 'human' || r.principals.length === 0) return r;
    const owners = this.ownersSet();
    if (owners.size === 0 || !r.principals.some((p) => owners.has(p))) return r;
    return { ...r, principals: [...new Set([...r.principals, ...owners])] };
  }

  /**
   * Policy step after `waits.resolveStep`: expands owner principals and upgrades headless owner
   * requests (questions and restricted-profile approvals) denied by local defaultPolicy when an
   * enabled feed rule matches a running channel. Never overrides explicit host denials or non-owner turns.
   */
  resolveStep(req: BodyOf<'request.opened'>, ctx: TurnContext, r: Resolver, opts: { hostDenied?: boolean } = {}): Resolver {
    const owners = this.ownersSet();
    if (
      (req.kind === 'question' || req.kind === 'tool_approval' || req.kind === 'file_change' || req.kind === 'permissions') &&
      r.kind === 'auto' &&
      r.decision.kind === 'deny' &&
      !opts.hostDenied &&
      ctx.replyRoute === null &&
      owners.size > 0
    ) {
      const ownerTurn =
        ctx.inputs.length > 0
          ? ctx.inputs.every((i) => isOwnerOrigin(i.origin, owners))
          : ctx.owner !== undefined && owners.has(ctx.owner);
      const canUpgrade = this.d.allowsHeadlessUpgrade
        ? this.d.allowsHeadlessUpgrade(req, ctx)
        : this.hasMatchingRunningRule(ctx.sessionKey, requestCategory(req), req, ctx);
      if (ownerTurn && canUpgrade) {
        return { kind: 'human', principals: [...owners], routes: [] };
      }
    }
    return this.expandOwnerResolver(r);
  }

  /**
   * Mark channels and outbox recovered right before `adoptRunningTurns()` so confirmed hydrated
   * requests can commit overdue rule steps atomically without deferring into `startupBuffer`.
   */
  markChannelsReady(): void {
    if (this.stopped) return;
    if (!this.sendingReconciled) {
      this.reconcileSending();
      this.sendingReconciled = true;
    }
    this.channelsReady = true;
  }

  /** Clear any cached resolved outcome when a `requestId` is reused in a fresh turn. */
  clearResolvedOutcome(sessionKey: string, requestId: string, turnId?: string): void {
    this.resolvedOutcomes.delete(this.outcomeKey(sessionKey, requestId, turnId));
  }

  /** Log warnings for enabled rules naming non-running channels, drain buffered boot events, and reconcile open receipts. */
  start(): void {
    if (this.stopped) return;
    this.started = true;
    this.channelsReady = true;
    for (const rule of this.d.rules) {
      if (!rule.enabled) continue;
      const ch = this.resolveChannel(rule);
      if (!ch) {
        this.d.log('warn', `feed.routes[${rule.id}]: channel ${JSON.stringify(rule.to.channel)}${rule.to.account ? ` (${rule.to.account})` : ''} is not running`);
      }
      if (rule.push === 'on_reminder' && this.d.hasReminders && !this.d.hasReminders('')) {
        this.d.log('warn', `feed.routes[${rule.id}]: push is "on_reminder" while policy.requests.remindAfterMs is empty; requests matching only this rule will not be pushed`);
      }
    }
    if (!this.sendingReconciled) {
      this.reconcileSending();
      this.sendingReconciled = true;
    }
    this.drainStartupBuffer();
    this.backfillCriticalNotices();
    this.trackOp(this.reconcileOpenRequests());
  }

  async stop(): Promise<void> {
    this.startupBuffer.length = 0;
    // Flush any pending folded burst summaries before stopping so graceful shutdown / handover
    // delivers queued "+N more" summaries rather than stranding folded feed_deliveries receipts.
    for (const [key, bucket] of [...this.noticeBurstBuckets.entries()]) {
      if (bucket.foldedCount > 0) {
        this.flushNoticeBurst(key);
      } else {
        if (bucket.timer) {
          clearTimeout(bucket.timer);
          bucket.timer = undefined;
        }
        this.noticeBurstBuckets.delete(key);
      }
    }
    this.stopped = true;
    this.noticeBurstBuckets.clear();
    if (this.pendingOps.size > 0) {
      await Promise.allSettled([...this.pendingOps]);
    }
  }

  private flushNoticeBurst(bucketKey: string): void {
    const bucket = this.noticeBurstBuckets.get(bucketKey);
    if (!bucket) return;
    if (bucket.timer) {
      clearTimeout(bucket.timer);
      bucket.timer = undefined;
    }
    this.noticeBurstBuckets.delete(bucketKey);
    if (this.stopped || bucket.foldedCount <= 0) return;

    const now = this.now();
    const n = bucket.foldedCount;
    const noun = n === 1 ? 'notice' : 'notices';
    const dur = formatShortDuration(bucket.windowMs);
    const sampleSuffix = bucket.sampleLabels.length > 0 ? ` (${bucket.sampleLabels.join(', ')})` : '';
    const summaryText = `[agents-io] +${n} more ${bucket.category} ${noun} in the last ${dur}${sampleSuffix} — see inbox / aio notify`;
    const itemKey = `burst:${bucket.category}:${bucket.windowStartAt}:${bucket.windowSeq}`;
    const summarySessionKey = bucket.foldedSessionKey ?? '';
    const id = `fd_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const operationId = `feed:${id}`;
    const info = this.q.insert.run(
      id,
      itemKey,
      'notice',
      bucket.category,
      summarySessionKey,
      null,
      null,
      `burst:${bucket.windowStartAt}:${bucket.windowSeq}`,
      bucket.lastRuleId,
      bucket.target,
      bucket.dest.channel,
      bucket.dest.account,
      bucket.dest.conversationId,
      bucket.canonical ?? null,
      bucket.dest.threadId ?? null,
      null,
      'sending',
      now,
      null,
      null,
      null,
      JSON.stringify({ burstSummary: true, foldedCount: n } satisfies ReceiptMeta),
    ) as { changes: number };
    if (info.changes === 0) return;
    const rec = this.getById(id);
    if (rec) this.emitChange(rec);
    this.trackOp(
      this.sendNoticeReceipt(
        id,
        operationId,
        summarySessionKey,
        bucket.adapter,
        bucket.dest,
        summaryText,
      ),
    );
  }

  private drainStartupBuffer(): void {
    if (this.startupBuffer.length === 0) return;
    const queued = this.startupBuffer.splice(0);
    for (const ev of queued) {
      if (this.stopped) return;
      if (ev.kind === 'opened') this.onRequestOpened(ev.sessionKey, ev.req, ev.meta);
      else if (ev.kind === 'reminder') this.deliverReminder(ev.event);
      else if (ev.kind === 'rule_steps') {
        this.deliverRuleRequestSteps({ ...ev.args, now: Math.max(ev.args.now, this.now()) });
      }
      else if (ev.kind === 'resolved') this.onRequestResolved(ev.sessionKey, ev.requestId, ev.decision, ev.by, ev.reason, ev.turnId);
      else this.onOwnerNotice(ev.notice, ev.opts);
    }
  }

  /** Deliver an owner-eligible `request.opened` event to matching `feed.routes` rules. */
  onRequestOpened(sessionKey: string, req: BodyOf<'request.opened'>, meta?: { openedAt?: number; turnId?: string }): void {
    if (this.stopped) return;
    if (!this.started) {
      this.startupBuffer.push({ kind: 'opened', sessionKey, req, ...(meta ? { meta } : {}) });
      return;
    }
    if (req.resolver?.kind !== 'human') return;
    const owners = this.ownersSet();
    if (owners.size === 0) return;
    const hasOwnerPrincipal = req.resolver.principals.some((p) => owners.has(p));
    const observedOwner = req.resolver.principals.length === 0 && this.d.isOwnerScreenSession(sessionKey);
    if (!hasOwnerPrincipal && !observedOwner) return;

    const category = requestCategory(req);
    const turnId = meta?.turnId;
    const ts = meta?.openedAt ?? this.now();
    const turnKey = requestTurnKey(turnId, ts);
    // Scope itemKey by turnId (or openedAt for idle requests) so a reused requestId in a later
    // turn or idle request is never deduped against an earlier closed delivery receipt (RQ-1, FD-5).
    const itemKey = `req:${sessionKey}/${turnKey}/${req.requestId}`;
    this.resolvedOutcomes.delete(this.outcomeKey(sessionKey, req.requestId, turnId));
    const snap = this.d.hub.snapshot(sessionKey);
    const turnRoutes: ReplyRoute[] = snap.turn ? [snap.turn.replyRoute, ...snap.turn.deliveries].filter((x): x is ReplyRoute => !!x) : [];
    const resolverRoutes = req.resolver.routes;
    const agent = this.d.agentOf(sessionKey);
    const agentLabel = agent ?? sessionKey;
    const isReadOnly = req.allowedDecisions.length === 0;
    const preview = sanitizePreview(req.inputPreview);
    const questions = req.questions?.length ? req.questions : [{ id: '0', text: req.title }];
    const hasSecret = questions.some((q) => q.secret === true);

    for (const rule of this.d.rules) {
      if (!this.ruleMatches(rule, sessionKey, category)) continue;
      if ((rule.push ?? 'immediate') === 'on_reminder') continue;
      const resolved = this.resolveDestination(rule);
      if (!resolved) continue;
      const { adapter, dest, target } = resolved;
      const canonical = this.knownCanonical(dest.channel, dest.account, dest.conversationId);
      if (this.hasDestination(itemKey, dest, canonical)) continue;

      const caps = adapter.caps(dest.account);
      const sameTurn = meta?.turnId !== undefined && snap.turn?.turnId === meta.turnId;
      const isMirrored =
        sameTurn &&
        caps.buttons === true &&
        turnRoutes.some(
          (tr) =>
            sameConversation(tr, dest.channel, dest.account, dest.conversationId, canonical, dest.threadId) &&
            (resolverRoutes.length === 0 || resolverRoutes.includes(routeKey(tr)) || resolverRoutes.includes(routeKey(dest))),
        );

      if (isMirrored) {
        const id = `fd_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
        const receiptMeta: ReceiptMeta = {
          title: req.title,
          ...(turnId !== undefined ? { turnId } : {}),
          turnKey,
          stage: 'initial',
          mirrored: true,
          ...(hasSecret ? { secret: true } : {}),
          ...(isReadOnly ? { readOnly: true } : {}),
        };
        const info = this.q.insert.run(
          id,
          itemKey,
          'request',
          category,
          sessionKey,
          req.requestId,
          null,
          null,
          rule.id,
          target,
          dest.channel,
          dest.account,
          dest.conversationId,
          canonical ?? null,
          dest.threadId ?? null,
          null,
          'sent',
          ts,
          null,
          null,
          null,
          JSON.stringify(receiptMeta),
        ) as { changes: number };
        if (info.changes > 0) {
          const rec = this.getById(id);
          if (rec) this.emitChange(rec);
        }
        continue;
      }

      const id = `fd_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const rendered = this.renderRequest(
        req,
        sessionKey,
        agentLabel,
        caps.buttons,
        dest,
        canonical,
        hasSecret,
        isReadOnly,
        preview,
        questions,
        turnId,
      );
      const storedMeta: ReceiptMeta = {
        ...rendered.meta,
        ...(turnId !== undefined ? { turnId } : {}),
        turnKey,
        stage: 'initial',
      };
      const operationId = `feed:${id}`;
      const insertInfo = this.q.insert.run(
        id,
        itemKey,
        'request',
        category,
        sessionKey,
        req.requestId,
        null,
        null,
        rule.id,
        target,
        dest.channel,
        dest.account,
        dest.conversationId,
        canonical ?? null,
        dest.threadId ?? null,
        null,
        'sending',
        ts,
        null,
        null,
        null,
        JSON.stringify(storedMeta),
      ) as { changes: number };
      if (insertInfo.changes === 0) continue;

      const sendingRec = this.getById(id);
      if (sendingRec) this.emitChange(sendingRec);

      this.trackOp(this.sendRequestReceipt(id, operationId, sessionKey, req.requestId, turnId, adapter, dest, rendered.msg));
    }
  }

  /**
   * Deliver a waiting reminder milestone (`:rem:<stage>`) to all matching `feed.routes` rules.
   * Inserts `'sending'` rows in `feed_deliveries` and advances `request_wait_state.reminder_stage`
   * in a single atomic SQLite transaction (`FD-5`, `RS-7`), then dispatches `outbox.send` after commit.
   * `isMirrored` does NOT suppress reminders.
   * Returns `true` if committed durably to SQLite, `false` if deferred (startupBuffer) or skipped.
   */
  deliverReminder(event: RequestMilestoneEvent): boolean {
    if (this.stopped) return false;
    if (!this.started) {
      this.startupBuffer.push({ kind: 'reminder', event });
      return false;
    }
    const { sessionKey, request: req, turnId, turnKey, stage, remindedAt } = event;
    if (!this.isRequestStillOpen(sessionKey, req.requestId, turnId)) return false;

    const owners = this.ownersSet();
    const canFeed =
      req.resolver?.kind === 'human' &&
      owners.size > 0 &&
      (req.resolver.principals.some((p) => owners.has(p)) ||
        (req.resolver.principals.length === 0 && this.d.isOwnerScreenSession(sessionKey)));

    const category = requestCategory(req);
    const itemKey = `req:${sessionKey}/${turnKey}/${req.requestId}:rem:${stage}`;
    const agent = this.d.agentOf(sessionKey);
    const agentLabel = agent ?? sessionKey;
    const isReadOnly = req.allowedDecisions.length === 0;
    const preview = sanitizePreview(req.inputPreview);
    const questions = req.questions?.length ? req.questions : [{ id: '0', text: req.title }];
    const hasSecret = questions.some((q) => q.secret === true);
    const elapsedMs = Math.max(0, remindedAt - event.waitingSince);

    interface PlannedSend {
      id: string;
      operationId: string;
      ruleId: string;
      target: string;
      dest: ReplyRoute;
      canonical: string | undefined;
      adapter: ChannelAdapter;
      msg: RenderedMessage;
      meta: ReceiptMeta;
    }
    const planned: PlannedSend[] = [];
    const seenDestKeys = new Set<string>();

    if (canFeed) {
      for (const rule of this.d.rules) {
        if (!this.ruleMatches(rule, sessionKey, category)) continue;
        const resolved = this.resolveDestination(rule);
        if (!resolved) continue;
        const { adapter, dest, target } = resolved;
        const canonical = this.knownCanonical(dest.channel, dest.account, dest.conversationId);
        if (this.hasDestination(itemKey, dest, canonical)) continue;
        const destKey = `${dest.channel}\0${dest.account}\0${canonical ?? dest.conversationId}\0${dest.threadId ?? ''}`;
        if (seenDestKeys.has(destKey)) continue;
        seenDestKeys.add(destKey);

        const caps = adapter.caps(dest.account);
        const id = `fd_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
        const rendered = this.renderRequest(
          req,
          sessionKey,
          agentLabel,
          caps.buttons,
          dest,
          canonical,
          hasSecret,
          isReadOnly,
          preview,
          questions,
          turnId,
          {
            stage,
            elapsedMs,
            now: remindedAt,
            ...(event.defaultAt !== undefined ? { defaultAt: event.defaultAt } : {}),
            ...(event.expiresAt !== undefined ? { expiresAt: event.expiresAt } : {}),
            ...(event.screen ? { screen: true } : {}),
          },
        );
        const storedMeta: ReceiptMeta = {
          ...rendered.meta,
          ...(turnId !== undefined ? { turnId } : {}),
          turnKey,
          stage: 'reminder',
          reminderIndex: stage,
        };
        planned.push({
          id,
          operationId: `feed:${id}`,
          ruleId: rule.id,
          target,
          dest,
          canonical,
          adapter,
          msg: rendered.msg,
          meta: storedMeta,
        });
      }
    }

    const inserted: PlannedSend[] = [];
    this.runInTx(() => {
      for (const p of planned) {
        const info = this.q.insert.run(
          p.id,
          itemKey,
          'request',
          category,
          sessionKey,
          req.requestId,
          null,
          null,
          p.ruleId,
          p.target,
          p.dest.channel,
          p.dest.account,
          p.dest.conversationId,
          p.canonical ?? null,
          p.dest.threadId ?? null,
          null,
          'sending',
          remindedAt,
          null,
          null,
          null,
          JSON.stringify(p.meta),
        ) as { changes: number };
        if (info.changes > 0) inserted.push(p);
      }
      this.d.requestWait?.markReminderSent({
        sessionKey,
        turnKey,
        requestId: req.requestId,
        stage,
        remindedAt,
        ...(event.nextAction !== undefined ? { nextAction: event.nextAction } : {}),
        ...(event.nextActionAt !== undefined ? { nextActionAt: event.nextActionAt } : {}),
        openedAt: event.openedAt,
        waitingSince: event.waitingSince,
        riskLevel: event.riskLevel,
        ...(event.defaultAt !== undefined ? { defaultAt: event.defaultAt } : {}),
        ...(event.expiresAt !== undefined ? { expiresAt: event.expiresAt } : {}),
        kind: req.kind,
        title: req.title,
      });
    });

    for (const p of inserted) {
      const sendingRec = this.getById(p.id);
      if (sendingRec) this.emitChange(sendingRec);
      this.trackOp(this.sendRequestReceipt(p.id, p.operationId, sessionKey, req.requestId, turnId, p.adapter, p.dest, p.msg));
    }
    try {
      this.d.onReminderCommitted?.(event);
    } catch {
      // observer failure must not break reminder delivery
    }
    return true;
  }

  /**
   * Atomically deliver IO rule request steps (`after === 0` initial pushes and `after > 0` timed
   * steps) inside one SQLite `SAVEPOINT` transaction:
   *   1. Re-checks `request_wait_state.state IN ('open', 'reminded')` (aborts if already settled).
   *   2. Inserts `'sending'` (or `'sent'` if mirrored at `after === 0`) rows in `feed_deliveries`.
   *   3. Appends `executedStepKeys` to `request_wait_state.executed_steps_json` and advances
   *      `state` / `reminder_stage` / `next_action` / `next_action_at`.
   * Dispatches `Outbox.send` only after the `SAVEPOINT` commits.
   */
  deliverRuleRequestSteps(args: DeliverRuleRequestStepsArgs): DeliverRuleRequestStepsResult {
    if (this.stopped) return { committed: false, deliveredCount: 0 };
    if (!this.channelsReady) {
      this.startupBuffer.push({ kind: 'rule_steps', args });
      return { committed: false, deliveredCount: 0 };
    }
    const { sessionKey, request: req, turnId, turnKey, now } = args;
    if (!this.isRequestStillOpen(sessionKey, req.requestId, turnId)) {
      return { committed: false, deliveredCount: 0 };
    }
    if (args.steps.some((s) => s.afterMs === 0)) {
      this.resolvedOutcomes.delete(this.outcomeKey(sessionKey, req.requestId, turnId));
    }

    const category = requestCategory(req);
    const snap = this.d.hub.snapshot(sessionKey);
    const turnRoutes: ReplyRoute[] = snap.turn ? [snap.turn.replyRoute, ...snap.turn.deliveries].filter((x): x is ReplyRoute => !!x) : [];
    const resolverRoutes = req.resolver?.kind === 'human' ? req.resolver.routes : [];
    const sameTurn = turnId !== undefined && snap.turn?.turnId === turnId;
    const agent = this.d.agentOf(sessionKey);
    const agentLabel = agent ?? sessionKey;
    const isReadOnly = req.allowedDecisions.length === 0;
    const preview = sanitizePreview(req.inputPreview);
    const questions = req.questions?.length ? req.questions : [{ id: '0', text: req.title }];
    const hasSecret = questions.some((q) => q.secret === true);
    const elapsedMs = Math.max(0, now - args.waitingSince);

    interface PlannedRuleSend {
      id: string;
      itemKey: string;
      operationId: string;
      ruleId: string;
      target: string;
      dest: ReplyRoute;
      canonical: string | undefined;
      adapter: ChannelAdapter;
      msg?: RenderedMessage;
      meta: ReceiptMeta;
      mirrored: boolean;
    }

    const planned: PlannedRuleSend[] = [];
    const seenDestKeys = new Set<string>();
    const existingRows = this.q.byRequest.all(sessionKey, req.requestId) as unknown as StoredRow[];

    for (const step of args.steps) {
      const resolved = this.resolveChannelDestination(step.target, step.label);
      if (!resolved) continue;
      const { adapter, dest, target } = resolved;
      const canonical = this.knownCanonical(dest.channel, dest.account, dest.conversationId);
      const itemKey =
        step.afterMs === 0
          ? `req:${sessionKey}/${turnKey}/${req.requestId}`
          : step.isLegacy
            ? `req:${sessionKey}/${turnKey}/${req.requestId}:rem:${step.legacyReminderIndex ?? 1}`
            : `req:${sessionKey}/${turnKey}/${req.requestId}:step:${step.canonicalRuleId}:${step.stepIndex}`;
      if (this.hasDestination(itemKey, dest, canonical)) continue;
      const destKey = `${dest.channel}\0${dest.account}\0${canonical ?? dest.conversationId}\0${dest.threadId ?? ''}`;
      if (seenDestKeys.has(destKey)) continue;
      seenDestKeys.add(destKey);

      const caps = adapter.caps(dest.account);
      const isMirrored =
        step.afterMs === 0 &&
        sameTurn &&
        caps.buttons === true &&
        turnRoutes.some(
          (tr) =>
            sameConversation(tr, dest.channel, dest.account, dest.conversationId, canonical, dest.threadId) &&
            (resolverRoutes.length === 0 || resolverRoutes.includes(routeKey(tr)) || resolverRoutes.includes(routeKey(dest))),
        );

      const id = `fd_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      if (isMirrored) {
        planned.push({
          id,
          itemKey,
          operationId: `feed:${id}`,
          ruleId: step.ruleId,
          target,
          dest,
          canonical,
          adapter,
          meta: {
            title: req.title,
            ...(turnId !== undefined ? { turnId } : {}),
            turnKey,
            stage: 'initial',
            mirrored: true,
            ...(hasSecret ? { secret: true } : {}),
            ...(isReadOnly ? { readOnly: true } : {}),
          },
          mirrored: true,
        });
        continue;
      }

      const priorForDest = this.countPriorDeliveriesForDest(existingRows, turnKey, turnId, dest, canonical);
      let stage: 'initial' | 'reminder';
      let reminderIndex: number | undefined;
      if (step.isLegacy && step.legacyForceReminderStage) {
        stage = 'reminder';
        reminderIndex = step.legacyReminderIndex ?? priorForDest + 1;
      } else if (step.afterMs === 0 || priorForDest === 0) {
        stage = 'initial';
      } else {
        stage = 'reminder';
        reminderIndex = priorForDest;
      }

      const stepReadOnly = isReadOnly || step.standing === 'observe';
      const rendered = this.renderRequest(
        req,
        sessionKey,
        agentLabel,
        caps.buttons,
        dest,
        canonical,
        hasSecret,
        stepReadOnly,
        preview,
        questions,
        turnId,
        stage === 'reminder'
          ? {
              stage: reminderIndex ?? 1,
              elapsedMs,
              now,
              ...(args.defaultAt !== undefined ? { defaultAt: args.defaultAt } : {}),
              ...(args.expiresAt !== undefined ? { expiresAt: args.expiresAt } : {}),
              ...(args.screen ? { screen: true } : {}),
            }
          : undefined,
        turnKey,
      );
      const storedMeta: ReceiptMeta = {
        ...rendered.meta,
        ...(turnId !== undefined ? { turnId } : {}),
        turnKey,
        stage,
        ...(reminderIndex !== undefined ? { reminderIndex } : {}),
      };
      planned.push({
        id,
        itemKey,
        operationId: `feed:${id}`,
        ruleId: step.ruleId,
        target,
        dest,
        canonical,
        adapter,
        msg: rendered.msg,
        meta: storedMeta,
        mirrored: false,
      });
    }

    const ABORT_TX = Symbol('abort_rule_step_tx');
    const inserted: PlannedRuleSend[] = [];
    try {
      this.runInTx(() => {
        if (this.d.requestWait) {
          const cur = this.d.requestWait.get(sessionKey, turnKey, req.requestId);
          if (cur && cur.state !== 'open' && cur.state !== 'reminded') {
            throw ABORT_TX;
          }
        }
        for (const p of planned) {
          const info = this.q.insert.run(
            p.id,
            p.itemKey,
            'request',
            category,
            sessionKey,
            req.requestId,
            null,
            null,
            p.ruleId,
            p.target,
            p.dest.channel,
            p.dest.account,
            p.dest.conversationId,
            p.canonical ?? null,
            p.dest.threadId ?? null,
            null,
            p.mirrored ? 'sent' : 'sending',
            now,
            null,
            null,
            null,
            JSON.stringify(p.meta),
          ) as { changes: number };
          if (info.changes > 0) inserted.push(p);
        }
        if (this.d.requestWait) {
          const ok = this.d.requestWait.recordExecutedSteps({
            sessionKey,
            turnKey,
            requestId: req.requestId,
            stepKeys: args.executedStepKeys,
            markReminded: args.isTimedStep,
            ...(args.nextReminderStage !== undefined ? { stage: args.nextReminderStage } : {}),
            ...(args.isTimedStep ? { remindedAt: now } : {}),
            ...(args.nextAction !== undefined ? { nextAction: args.nextAction } : {}),
            ...(args.nextActionAt !== undefined ? { nextActionAt: args.nextActionAt } : {}),
            openedAt: args.openedAt,
            waitingSince: args.waitingSince,
            riskLevel: args.riskLevel,
            ...(args.defaultAt !== undefined ? { defaultAt: args.defaultAt } : {}),
            ...(args.expiresAt !== undefined ? { expiresAt: args.expiresAt } : {}),
            kind: req.kind,
            title: req.title,
            updatedAt: now,
          });
          if (!ok) throw ABORT_TX;
        }
      });
    } catch (err) {
      if (err === ABORT_TX) return { committed: false, deliveredCount: 0 };
      throw err;
    }

    for (const p of inserted) {
      const rec = this.getById(p.id);
      if (rec) this.emitChange(rec);
      if (!p.mirrored && p.msg) {
        this.trackOp(this.sendRequestReceipt(p.id, p.operationId, sessionKey, req.requestId, turnId, p.adapter, p.dest, p.msg));
      }
    }
    try {
      this.d.onRuleStepsCommitted?.({
        sessionKey,
        requestId: req.requestId,
        openedAt: args.openedAt,
        ...(turnId !== undefined ? { turnId } : {}),
        isTimedStep: args.isTimedStep,
      });
    } catch {
      // observer failure must not break step delivery
    }
    return { committed: true, deliveredCount: inserted.length };
  }

  private countPriorDeliveriesForDest(
    rows: readonly StoredRow[],
    turnKey: string,
    turnId: string | undefined,
    dest: ReplyRoute,
    canonical: string | undefined,
  ): number {
    let count = 0;
    for (const r of rows) {
      if (r.kind !== 'request') continue;
      if (r.status !== 'sent' && r.status !== 'sending') continue;
      const m = parseMeta(r.meta_json);
      if (m.turnKey !== undefined) {
        if (m.turnKey !== turnKey) continue;
      } else if (m.turnId !== turnId) {
        continue;
      }
      if (r.channel !== dest.channel || r.account !== dest.account) continue;
      if ((r.thread_id ?? '') !== (dest.threadId ?? '')) continue;
      const convMatch =
        r.conversation_id === dest.conversationId ||
        r.canonical_conversation_id === dest.conversationId ||
        (canonical !== undefined && (r.conversation_id === canonical || r.canonical_conversation_id === canonical));
      if (convMatch) count++;
    }
    return count;
  }

  /** Handle `request.resolved` from any surface, closing all open receipts (and marking in-flight ones). */
  onRequestResolved(sessionKey: string, requestId: string, decision: Decision | null, by: ResolvedBy, reason?: string, turnId?: string): void {
    if (this.stopped) return;
    if (!this.started) {
      this.startupBuffer.push({ kind: 'resolved', sessionKey, requestId, decision, by, ...(reason !== undefined ? { reason } : {}), ...(turnId !== undefined ? { turnId } : {}) });
      return;
    }
    const allRows = this.q.byRequest.all(sessionKey, requestId) as unknown as StoredRow[];
    const rows = allRows.filter((r) => {
      if (r.status === 'closed') return false;
      const rTurnId = parseMeta(r.meta_json).turnId;
      // Match turnId symmetrically (`undefined` matches only `undefined`, except legacy pre-upgrade rows without `turnId` in item_key).
      if (rTurnId !== turnId) {
        const legacyUnscoped = rTurnId === undefined && !r.item_key.includes('/idle:');
        if (!legacyUnscoped) return false;
      }
      return true;
    });
    const anySecret = rows.some((r) => parseMeta(r.meta_json).secret === true);
    const isSecret = anySecret || decision === null;
    const { summary, closedWhere, withdrawn, header } = outcomeSummary(decision, by, isSecret, reason);
    const outcome: ResolvedOutcome = {
      summary,
      ...(closedWhere ? { closedWhere } : {}),
      closedAt: this.now(),
      isSecret,
      ...(withdrawn ? { withdrawn: true } : {}),
      ...(header ? { header } : {}),
      ...(reason !== undefined ? { settledReason: reason } : {}),
      answeredBy: by,
    };
    this.rememberOutcome(sessionKey, requestId, outcome, turnId);

    const sentRows = rows.filter((r) => r.status === 'sent');
    if (sentRows.length > 0) {
      this.trackOp(this.closeReceipts(sentRows, outcome));
    }
  }

  /** Deliver owner feed notices (`WaitNotice`) to matching IO rules or legacy `feed.routes` destinations. */
  onOwnerNotice(notice: WaitNotice, opts?: OwnerNoticeDeliveryOptions): void {
    if (this.stopped) return;
    if (!this.started) {
      this.startupBuffer.push({ kind: 'notice', notice, ...(opts ? { opts } : {}) });
      return;
    }
    // Structured request notices are already delivered via request.opened / rule steps.
    if (notice.block.event === 'agent.needs_you' && notice.block.request !== null && notice.block.request !== undefined) {
      return;
    }

    const category = this.classifyNotice(notice, opts);
    if (!category) return;

    const sessionKey = this.resolveNoticeSessionKey(notice);
    const itemKey = `notice:${notice.wait ?? 'notice'}|${notice.eventId}`;
    const waitObj = notice.wait !== null ? this.d.waits.dispatcher.registry.get(notice.wait) : undefined;
    const waitRoute = waitObj ? this.d.waits.routeOf(waitObj) : undefined;
    const isStalled = notice.block.event === 'agent.needs_you' && notice.block.request === null;
    const coveredByWait = !!waitRoute && (notice.final || isStalled);
    const turnRoutes = this.turnRoutesForNotice(notice, sessionKey);
    const text = this.renderNoticeText(notice, sessionKey);
    const ts = notice.at || this.now();
    const critical = isCriticalRecoveryNotice(notice);
    const suppressUncertainNotice = isDeliveryUncertainNotice(notice);
    const noticeSeqValue = opts?.syntheticNoInbox ? null : notice.seq;

    const targetSteps: RuleChannelNoticeStep[] = this.d.planNoticeSteps
      ? this.d.planNoticeSteps({
          notice,
          category,
          sessionKey,
          critical,
          ...(opts?.durationMs !== undefined ? { durationMs: opts.durationMs } : {}),
        })
      : this.d.rules
          .filter((rule) => this.ruleMatches(rule, sessionKey, category, critical))
          .map((rule) => ({
            ruleId: rule.id,
            target: rule.to,
            ...(rule.label !== undefined ? { label: rule.label } : {}),
          }));

    for (const step of targetSteps) {
      const resolved = this.resolveChannelDestination(step.target, step.label);
      if (!resolved) continue;
      const { adapter, dest, target } = resolved;
      const canonical = this.knownCanonical(dest.channel, dest.account, dest.conversationId);
      if (this.hasDestination(itemKey, dest, canonical)) continue;

      if (coveredByWait && waitRoute && sameConversation(waitRoute, dest.channel, dest.account, dest.conversationId, canonical, dest.threadId)) {
        const id = `fd_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
        const info = this.q.insert.run(
          id,
          itemKey,
          'notice',
          category,
          sessionKey,
          null,
          noticeSeqValue,
          notice.eventId,
          step.ruleId,
          target,
          dest.channel,
          dest.account,
          dest.conversationId,
          canonical ?? null,
          dest.threadId ?? null,
          null,
          'sent',
          ts,
          null,
          null,
          null,
          JSON.stringify({ viaWait: true } satisfies ReceiptMeta),
        ) as { changes: number };
        if (info.changes > 0) {
          const rec = this.getById(id);
          if (rec) this.emitChange(rec);
        }
        continue;
      }

      if (
        category !== 'letter' &&
        !critical &&
        turnRoutes.some((tr) => sameConversation(tr, dest.channel, dest.account, dest.conversationId, canonical, dest.threadId))
      ) {
        const id = `fd_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
        const info = this.q.insert.run(
          id,
          itemKey,
          'notice',
          category,
          sessionKey,
          null,
          noticeSeqValue,
          notice.eventId,
          step.ruleId,
          target,
          dest.channel,
          dest.account,
          dest.conversationId,
          canonical ?? null,
          dest.threadId ?? null,
          null,
          'sent',
          ts,
          null,
          null,
          null,
          JSON.stringify({ mirrored: true } satisfies ReceiptMeta),
        ) as { changes: number };
        if (info.changes > 0) {
          const rec = this.getById(id);
          if (rec) this.emitChange(rec);
        }
        continue;
      }

      // Channel-agnostic notice burst folding: fold excess non-critical notices per (destination, category)
      // window into a single "+N more" summary while every notice remains intact in the owner's inbox.
      let activeBurstBucket: NoticeBurstBucket | undefined;
      if (!critical && !suppressUncertainNotice) {
        const burstMax = step.burst?.maxPerWindow ?? this.d.noticeBurst?.maxPerWindow ?? DEFAULT_FEED_BURST_MAX;
        const burstWindowMs = step.burst?.windowMs ?? this.d.noticeBurst?.windowMs ?? DEFAULT_FEED_BURST_WINDOW_MS;
        const rawBurstKey = `${dest.channel}\0${dest.account}\0${dest.conversationId}\0${dest.threadId ?? ''}\0${category}`;
        const burstKey = canonical
          ? `${dest.channel}\0${dest.account}\0${canonical}\0${dest.threadId ?? ''}\0${category}`
          : rawBurstKey;
        const now = this.now();
        // Lazily prune expired non-folding buckets so ephemeral threads/conversations do not leak memory.
        for (const [k, b] of this.noticeBurstBuckets) {
          if (b.foldedCount === 0 && now >= b.windowEndAt) {
            if (b.timer) clearTimeout(b.timer);
            this.noticeBurstBuckets.delete(k);
          }
        }
        let bucket = this.noticeBurstBuckets.get(burstKey);
        // Migrate raw conversationId bucket when canonical providerConversationId is learned mid-window.
        if (!bucket && burstKey !== rawBurstKey) {
          const rawBucket = this.noticeBurstBuckets.get(rawBurstKey);
          if (rawBucket) {
            this.noticeBurstBuckets.delete(rawBurstKey);
            rawBucket.key = burstKey;
            rawBucket.canonical = canonical;
            this.noticeBurstBuckets.set(burstKey, rawBucket);
            bucket = rawBucket;
          }
        }
        if (bucket && now >= bucket.windowEndAt) {
          if (bucket.foldedCount > 0) {
            this.flushNoticeBurst(bucket.key);
          } else {
            if (bucket.timer) clearTimeout(bucket.timer);
            this.noticeBurstBuckets.delete(bucket.key);
          }
          bucket = undefined;
        }
        if (!bucket) {
          bucket = {
            key: burstKey,
            category,
            windowStartAt: now,
            windowEndAt: now + burstWindowMs,
            windowMs: burstWindowMs,
            windowSeq: ++this.burstWindowSeq,
            sentInWindow: 0,
            foldedCount: 0,
            foldedSessionKey: undefined,
            sampleLabels: [],
            lastRuleId: step.ruleId,
            target,
            adapter,
            dest,
            canonical,
          };
          this.noticeBurstBuckets.set(burstKey, bucket);
        }
        if (bucket.sentInWindow >= burstMax) {
          const id = `fd_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
          const info = this.q.insert.run(
            id,
            itemKey,
            'notice',
            category,
            sessionKey,
            null,
            noticeSeqValue,
            notice.eventId,
            step.ruleId,
            target,
            dest.channel,
            dest.account,
            dest.conversationId,
            canonical ?? null,
            dest.threadId ?? null,
            null,
            'sent',
            ts,
            null,
            null,
            null,
            JSON.stringify({ folded: true } satisfies ReceiptMeta),
          ) as { changes: number };
          if (info.changes > 0) {
            const rec = this.getById(id);
            if (rec) this.emitChange(rec);
            bucket.foldedCount++;
            bucket.lastRuleId = step.ruleId;
            bucket.target = target;
            bucket.adapter = adapter;
            bucket.dest = dest;
            bucket.canonical = canonical;
            if (bucket.foldedSessionKey === undefined) {
              bucket.foldedSessionKey = sessionKey;
            } else if (bucket.foldedSessionKey !== sessionKey) {
              bucket.foldedSessionKey = '';
            }
            const sessLabel = this.d.agentOf(sessionKey) ?? sessionKey;
            if (sessLabel && bucket.sampleLabels.length < 3 && !bucket.sampleLabels.includes(sessLabel)) {
              bucket.sampleLabels.push(sessLabel);
            }
            if (!bucket.timer) {
              const bRef = bucket;
              const delay = Math.max(1, bRef.windowEndAt - now);
              bRef.timer = setTimeout(() => this.flushNoticeBurst(bRef.key), delay);
              bRef.timer.unref?.();
            }
          }
          continue;
        }
        activeBurstBucket = bucket;
      }

      const id = `fd_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const operationId = `feed:${id}`;
      const info = this.q.insert.run(
        id,
        itemKey,
        'notice',
        category,
        sessionKey,
        null,
        noticeSeqValue,
        notice.eventId,
        step.ruleId,
        target,
        dest.channel,
        dest.account,
        dest.conversationId,
        canonical ?? null,
        dest.threadId ?? null,
        null,
        'sending',
        ts,
        null,
        null,
        null,
        JSON.stringify({} satisfies ReceiptMeta),
      ) as { changes: number };
      if (info.changes === 0) continue;
      if (activeBurstBucket) activeBurstBucket.sentInWindow++;

      const rec = this.getById(id);
      if (rec) this.emitChange(rec);
      this.trackOp(
        this.sendNoticeReceipt(
          id,
          operationId,
          sessionKey,
          adapter,
          dest,
          text,
          suppressUncertainNotice ? { suppressUncertainNotice: true } : undefined,
        ),
      );
    }
  }

  /** Match inbound plain-text replies (quoted or DM single-open/explicit `#n choice`) to open feed requests. */
  async matchTextReply(a: { env: InboundEnvelope; origin: Origin }): Promise<IngressResult | undefined> {
    const { env, origin } = a;
    if (env.content.some((b) => b.type === 'event')) return undefined;
    const text = contentText(env.content).trim();
    if (!text) return undefined;

    const owners = this.ownersSet();
    const quotedId = env.parentMessageId ?? env.content.find((b): b is Extract<ContentBlock, { type: 'quote' }> => b.type === 'quote' && !!b.fromMessageId)?.fromMessageId;

    if (quotedId) {
      const row = this.q.byQuote.get(
        env.channel,
        env.account,
        quotedId,
        env.conversation.id,
        env.conversation.id,
        env.conversation.threadId ?? '',
      ) as unknown as StoredRow | undefined;
      if (!row || !row.request_id) return undefined;
      if (!this.isSenderEligible(origin, row.session_key, row.request_id, owners)) return undefined;

      const mBare = /^(\d{1,2})$/.exec(text);
      const mTag = /^#(\d{1,2})\s+(\d{1,2})$/.exec(text);
      const choiceNum = mBare ? Number(mBare[1]) : mTag ? Number(mTag[2]) : undefined;
      if (choiceNum === undefined) return undefined;

      const meta = parseMeta(row.meta_json);
      const legacyUnscoped = meta.turnId === undefined && !row.item_key.includes('/idle:');
      if (row.status === 'closed' || !this.isRequestStillOpen(row.session_key, row.request_id, meta.turnId, legacyUnscoped)) {
        const expired = this.d.requestWait?.lookupExpired({
          sessionKey: row.session_key,
          requestId: row.request_id,
          ...(meta.turnKey !== undefined ? { turnKey: meta.turnKey } : meta.turnId !== undefined ? { turnId: meta.turnId } : {}),
        });
        const isExpired =
          expired !== undefined ||
          meta.settledReason === 'expired_parked' ||
          meta.settledReason === 'expired_unparkable' ||
          row.closed_where === 'expired_parked';
        if (isExpired) {
          const resumeHint =
            expired?.resumeHint ??
            buildResumeHint(row.session_key, meta.title, meta.settledReason === 'expired_unparkable');
          await this.replyText(env, row.session_key, resumeHint, `feed-reply:${env.channel}:${env.account}:${env.id}`);
          return {
            accepted: true,
            action: 'resolve',
            sessionKey: row.session_key,
            origin,
            result: { ok: false, reason: 'request_expired', message: resumeHint },
          };
        }
        const closedMsg = row.closed_where === 'runtime_cancelled' ? 'Request was withdrawn.' : `Already resolved${row.closed_where ? ` (via ${row.closed_where})` : ''}.`;
        await this.replyText(env, row.session_key, closedMsg, `feed-reply:${env.channel}:${env.account}:${env.id}`);
        return { accepted: true, action: 'resolve', sessionKey: row.session_key, origin, result: { ok: false, reason: 'already_resolved' } };
      }
      if (meta.readOnly || !meta.choices?.length) {
        await this.replyText(env, row.session_key, 'This request cannot be answered by number; answer in terminal or client.', `feed-reply:${env.channel}:${env.account}:${env.id}`);
        return { accepted: true, action: 'resolve', sessionKey: row.session_key, origin, result: { ok: false, reason: 'read_only' } };
      }
      const choice = meta.choices.find((c) => c.index === choiceNum);
      if (!choice) {
        await this.replyText(env, row.session_key, `Invalid choice ${choiceNum}. Reply with 1..${meta.choices.length}.`, `feed-reply:${env.channel}:${env.account}:${env.id}`);
        return { accepted: true, action: 'resolve', sessionKey: row.session_key, origin, result: { ok: false, reason: 'invalid_choice' } };
      }
      const res = await this.d.resolveRequest(row.session_key, row.request_id, choice.decision, origin);
      if (!res.ok && res.reason === 'request_expired') {
        const msg = res.message ?? buildResumeHint(row.session_key, meta.title);
        await this.replyText(env, row.session_key, msg, `feed-reply:${env.channel}:${env.account}:${env.id}`);
      } else if (!res.ok && res.reason === 'already_resolved') {
        const latest = this.getRowById(row.id);
        await this.replyText(env, row.session_key, `Already resolved${latest?.closed_where ? ` (via ${latest.closed_where})` : ''}.`, `feed-reply:${env.channel}:${env.account}:${env.id}`);
      } else if (!res.ok && res.reason === 'request_reattaching') {
        await this.replyText(env, row.session_key, 'Request is still reattaching after restart; please retry in a moment.', `feed-reply:${env.channel}:${env.account}:${env.id}`);
      }
      return { accepted: true, action: 'resolve', sessionKey: row.session_key, origin, result: res };
    }

    if (env.conversation.kind !== 'dm') return undefined;
    if (!isOwnerOrigin(origin, owners)) return undefined;

    const rawCandidates = (
      this.q.openInConv.all(
        env.channel,
        env.account,
        env.conversation.id,
        env.conversation.id,
        env.conversation.threadId ?? '',
      ) as unknown as StoredRow[]
    )
      .map((row) => ({ row, meta: parseMeta(row.meta_json) }))
      .filter(({ row, meta }) => !!row.request_id && !meta.readOnly && (meta.choices?.length ?? 0) > 0 && this.isRequestStillOpen(row.session_key, row.request_id!, meta.turnId, meta.turnId === undefined && !row.item_key.includes('/idle:')));

    // Deduplicate multi-stage receipts (`initial`, `:rem:1`, `:rem:2`) by logical request
    // `(session_key, request_id, turnId)` so bare "1" still resolves cleanly after reminders (`FD-4`).
    const dedupedByReq = new Map<string, (typeof rawCandidates)[number]>();
    for (const c of rawCandidates) {
      const key = `${c.row.session_key}\0${c.meta.turnId ?? ''}\0${c.row.request_id!}`;
      dedupedByReq.set(key, c);
    }
    const candidates = [...dedupedByReq.values()];

    if (candidates.length === 0) return undefined;

    const mTag = /^#(\d{1,2})\s+(\d{1,2})$/.exec(text);
    if (mTag) {
      const targetNum = Number(mTag[1]);
      const choiceNum = Number(mTag[2]);
      const matches = candidates.filter((c) => c.meta.shortNum === targetNum);
      let hit: (typeof candidates)[number] | undefined;
      if (matches.length === 1) {
        hit = matches[0];
      } else if (matches.length > 1) {
        const list = candidates.map((c, i) => `#${c.meta.shortNum ?? i + 1} ${c.meta.title ?? c.row.request_id}`).join(', ');
        await this.replyText(
          env,
          candidates[0]!.row.session_key,
          `Ambiguous request #${targetNum} — quote a message instead. Open: ${list}`,
          `feed-reply:${env.channel}:${env.account}:${env.id}`,
        );
        return { accepted: true, action: 'resolve', origin, result: { ok: false, reason: 'ambiguous_reply' } };
      } else if (targetNum >= 1 && targetNum <= candidates.length && candidates.every((c) => c.meta.shortNum === undefined)) {
        hit = candidates[targetNum - 1];
      }
      if (!hit) {
        const list = candidates.map((c, i) => `#${c.meta.shortNum ?? i + 1} ${c.meta.title ?? c.row.request_id}`).join(', ');
        await this.replyText(env, candidates[0]!.row.session_key, `Unknown request #${targetNum}. Open: ${list}`, `feed-reply:${env.channel}:${env.account}:${env.id}`);
        return { accepted: true, action: 'resolve', origin, result: { ok: false, reason: 'unknown_request' } };
      }
      const choice = hit.meta.choices!.find((c) => c.index === choiceNum);
      if (!choice) {
        await this.replyText(env, hit.row.session_key, `Invalid choice ${choiceNum}. Reply with #${hit.meta.shortNum ?? targetNum} 1..${hit.meta.choices!.length}.`, `feed-reply:${env.channel}:${env.account}:${env.id}`);
        return { accepted: true, action: 'resolve', sessionKey: hit.row.session_key, origin, result: { ok: false, reason: 'invalid_choice' } };
      }
      const res = await this.d.resolveRequest(hit.row.session_key, hit.row.request_id!, choice.decision, origin);
      if (!res.ok && res.reason === 'request_expired') {
        const msg = res.message ?? buildResumeHint(hit.row.session_key, hit.meta.title);
        await this.replyText(env, hit.row.session_key, msg, `feed-reply:${env.channel}:${env.account}:${env.id}`);
      } else if (!res.ok && res.reason === 'already_resolved') {
        const latest = this.getRowById(hit.row.id);
        await this.replyText(env, hit.row.session_key, `Already resolved${latest?.closed_where ? ` (via ${latest.closed_where})` : ''}.`, `feed-reply:${env.channel}:${env.account}:${env.id}`);
      } else if (!res.ok && res.reason === 'request_reattaching') {
        await this.replyText(env, hit.row.session_key, 'Request is still reattaching after restart; please retry in a moment.', `feed-reply:${env.channel}:${env.account}:${env.id}`);
      }
      return { accepted: true, action: 'resolve', sessionKey: hit.row.session_key, origin, result: res };
    }

    const mBare = /^(\d{1,2})$/.exec(text);
    if (!mBare) return undefined;
    const choiceNum = Number(mBare[1]);

    if (candidates.length === 1) {
      const only = candidates[0]!;
      const choice = only.meta.choices!.find((c) => c.index === choiceNum);
      if (!choice) {
        await this.replyText(env, only.row.session_key, `Invalid choice ${choiceNum}. Reply with 1..${only.meta.choices!.length}.`, `feed-reply:${env.channel}:${env.account}:${env.id}`);
        return { accepted: true, action: 'resolve', sessionKey: only.row.session_key, origin, result: { ok: false, reason: 'invalid_choice' } };
      }
      const res = await this.d.resolveRequest(only.row.session_key, only.row.request_id!, choice.decision, origin);
      if (!res.ok && res.reason === 'request_expired') {
        const msg = res.message ?? buildResumeHint(only.row.session_key, only.meta.title);
        await this.replyText(env, only.row.session_key, msg, `feed-reply:${env.channel}:${env.account}:${env.id}`);
      } else if (!res.ok && res.reason === 'already_resolved') {
        const latest = this.getRowById(only.row.id);
        await this.replyText(env, only.row.session_key, `Already resolved${latest?.closed_where ? ` (via ${latest.closed_where})` : ''}.`, `feed-reply:${env.channel}:${env.account}:${env.id}`);
      } else if (!res.ok && res.reason === 'request_reattaching') {
        await this.replyText(env, only.row.session_key, 'Request is still reattaching after restart; please retry in a moment.', `feed-reply:${env.channel}:${env.account}:${env.id}`);
      }
      return { accepted: true, action: 'resolve', sessionKey: only.row.session_key, origin, result: res };
    }

    const lines = candidates.map((c, i) => {
      const num = c.meta.shortNum ?? i + 1;
      const opts = c.meta.choices!.map((ch) => `${ch.index}=${ch.label}`).join(', ');
      return `#${num} ${c.meta.title ?? c.row.request_id} (${opts})`;
    });
    await this.replyText(
      env,
      candidates[0]!.row.session_key,
      `Multiple open requests — reply with "#<n> <choice>" or quote a message:\n${lines.join('\n')}`,
      `feed-reply:${env.channel}:${env.account}:${env.id}`,
    );
    return { accepted: true, action: 'resolve', origin, result: { ok: false, reason: 'ambiguous_reply' } };
  }

  /** Query persisted delivery receipts (strictly owner or host only). */
  list(origin: Origin, opts: DeliveriesListQuery = {}): Outcome {
    if (this.stopped) return { ok: false, code: 'stopped', message: 'daemon is stopping' };
    const auth = this.authorize(origin, 'deliveries.list');
    if (auth) return auth;

    const where: string[] = [];
    const params: (string | number)[] = [];
    if (opts.itemKey !== undefined) {
      where.push('item_key = ?');
      params.push(opts.itemKey);
    }
    if (opts.sessionKey !== undefined) {
      where.push('session_key = ?');
      params.push(opts.sessionKey);
    }
    if (opts.requestId !== undefined) {
      where.push('request_id = ?');
      params.push(opts.requestId);
    }
    if (opts.noticeSeq !== undefined) {
      where.push('notice_seq = ?');
      params.push(opts.noticeSeq);
    }
    const limit = Math.max(1, Math.min(opts.limit ?? DELIVERIES_LIMIT_DEFAULT, DELIVERIES_LIMIT_MAX));
    const sql = `SELECT * FROM feed_deliveries${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY sent_at DESC, id DESC LIMIT ?`;
    params.push(limit);
    const rows = this.d.db.prepare(sql).all(...params) as unknown as StoredRow[];
    const value: DeliveriesListAnswer = { deliveries: rows.map((r) => rowToDelivery(r, this.d.requestWait)) };
    return { ok: true, value };
  }

  /** Subscribe to live receipt changes (strictly owner or host only). */
  onChange(origin: Origin, fn: (receipt: FeedDelivery) => void): () => void {
    if (this.authorize(origin, 'deliveries.onChange')) return () => undefined;
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  private authorize(origin: Origin, op: string): Outcome | undefined {
    if (origin.principal?.id.startsWith('backend:') || (origin as { kind?: string }).kind === 'backend') {
      return { ok: false, code: 'forbidden', message: `backend keys cannot call ${op}`, detail: { reason: 'backend_key' } };
    }
    const owners = this.ownersSet();
    const allowed = isHostOrigin(origin) || isOwnerOrigin(origin, owners);
    if (!allowed) {
      return { ok: false, code: 'forbidden', message: `${op} is restricted to owners and the host`, detail: { reason: 'not_owner' } };
    }
    return undefined;
  }

  private isSenderEligible(origin: Origin, sessionKey: string, requestId: string, owners: ReadonlySet<string>): boolean {
    if (isOwnerOrigin(origin, owners)) return true;
    if (origin.kind !== 'human' || !origin.principal?.id) return false;
    const pending = this.d.hub.snapshot(sessionKey).pendingRequests.find((r) => r.requestId === requestId);
    if (!pending || pending.resolver?.kind !== 'human') return false;
    return pending.resolver.principals.includes(origin.principal.id);
  }

  private async replyText(env: InboundEnvelope, sessionKey: string, text: string, operationId: string): Promise<void> {
    const route: ReplyRoute = env.replyRoute ?? {
      channel: env.channel,
      account: env.account,
      conversationId: env.conversation.id,
      ...(env.conversation.threadId !== undefined ? { threadId: env.conversation.threadId } : {}),
    };
    const ch = this.d.channelFor({ channel: route.channel, account: route.account });
    if (!ch) return;
    try {
      await this.d.outbox.send(ch.adapter, {
        operationId,
        sessionKey,
        route: { ...route, account: ch.account },
        msg: { text },
        kind: 'notice',
        exitChecked: true,
      });
    } catch (err) {
      this.d.log('warn', `feed reply failed: ${(err as Error).message}`);
    }
  }

  private isRequestStillOpen(sessionKey: string, requestId: string, turnId?: string, legacyUnscoped = false): boolean {
    if (!this.d.hasPendingRequest(sessionKey, requestId)) return false;
    const pendingMeta = this.d.hub.snapshot(sessionKey).pendingMeta?.[requestId];
    if (pendingMeta !== undefined) {
      if (pendingMeta.turnId !== turnId && !(legacyUnscoped && turnId === undefined)) return false;
    }
    return true;
  }

  private async sendRequestReceipt(
    id: string,
    operationId: string,
    sessionKey: string,
    requestId: string,
    turnId: string | undefined,
    adapter: ChannelAdapter,
    dest: ReplyRoute,
    msg: RenderedMessage,
  ): Promise<void> {
    try {
      const rec = await this.d.outbox.send(adapter, {
        operationId,
        sessionKey,
        route: dest,
        msg,
        preview: msg.text,
        kind: 'notice',
        exitChecked: true,
      });
      if (rec.status === 'delivered') {
        const canonical = rec.providerConversationId ?? this.knownCanonical(dest.channel, dest.account, dest.conversationId) ?? null;
        this.q.markSent.run(rec.providerMessageId ?? null, canonical, personJson(rec), id);
        const updated = this.getById(id);
        if (updated) this.emitChange(updated);

        // Race guard: if settled while outbox.send was in flight, close immediately.
        const outcome = this.resolvedOutcomes.get(this.outcomeKey(sessionKey, requestId, turnId));
        if (outcome || !this.isRequestStillOpen(sessionKey, requestId, turnId)) {
          const row = this.getRowById(id);
          if (row && row.status === 'sent') {
            await this.closeReceipts([row], outcome ?? this.lookupResolvedOutcome(sessionKey, requestId, parseMeta(row.meta_json).secret === true, turnId));
          }
        }
      } else {
        const errText = rec.error ?? `outbox status: ${rec.status}`;
        this.q.markFailed.run(errText, id);
        const updated = this.getById(id);
        if (updated) this.emitChange(updated);
      }
    } catch (err) {
      this.q.markFailed.run((err as Error).message, id);
      const updated = this.getById(id);
      if (updated) this.emitChange(updated);
    }
  }

  private async sendNoticeReceipt(
    id: string,
    operationId: string,
    sessionKey: string,
    adapter: ChannelAdapter,
    dest: ReplyRoute,
    text: string,
    opts?: { suppressUncertainNotice?: true },
  ): Promise<void> {
    try {
      const rec = await this.d.outbox.send(adapter, {
        operationId,
        sessionKey: sessionKey || 'owner:feed',
        route: dest,
        msg: { text },
        preview: text,
        kind: 'notice',
        exitChecked: true,
        ...(opts?.suppressUncertainNotice ? { suppressUncertainNotice: true as const } : {}),
      });
      if (rec.status === 'delivered') {
        const canonical = rec.providerConversationId ?? this.knownCanonical(dest.channel, dest.account, dest.conversationId) ?? null;
        this.q.markSent.run(rec.providerMessageId ?? null, canonical, personJson(rec), id);
        const updated = this.getById(id);
        if (updated) this.emitChange(updated);
      } else {
        this.q.markFailed.run(rec.error ?? `outbox status: ${rec.status}`, id);
        const updated = this.getById(id);
        if (updated) this.emitChange(updated);
      }
    } catch (err) {
      this.q.markFailed.run((err as Error).message, id);
      const updated = this.getById(id);
      if (updated) this.emitChange(updated);
    }
  }

  /**
   * Close one or more open receipts for a settled request (`FD-5`).
   * - Editable channels (`caps.edit`): edits every open receipt across all stages in place.
   * - Non-editable channels (`!caps.edit`): groups open receipts by
   *   `(session_key, request_id, turnId, channel, account, conversationId, threadId)` and sends
   *   at most ONE concise settlement follow-up per destination, marking all grouped rows closed.
   */
  private async closeReceipts(rows: StoredRow[], outcome: ResolvedOutcome): Promise<void> {
    const editable: StoredRow[] = [];
    const silent: StoredRow[] = [];
    const nonEditableGroups = new Map<string, { rows: StoredRow[]; adapter: ChannelAdapter; route: ReplyRoute; title: string }>();

    for (const row of rows) {
      if (row.status === 'closed' || this.closingIds.has(row.id)) continue;
      const meta = parseMeta(row.meta_json);
      if (meta.mirrored) {
        silent.push(row);
        continue;
      }
      const ch = this.d.channelFor({ channel: row.channel, account: row.account });
      if (!ch) {
        silent.push(row);
        continue;
      }
      const caps = ch.adapter.caps(row.account);
      if (caps.edit && ch.adapter.edit && row.provider_message_id) {
        editable.push(row);
      } else {
        const conv = row.canonical_conversation_id ?? row.conversation_id;
        const route: ReplyRoute = {
          channel: row.channel,
          account: ch.account,
          conversationId: conv,
          ...(row.thread_id !== null ? { threadId: row.thread_id } : {}),
        };
        const gKey = `${row.session_key}\0${meta.turnId ?? ''}\0${row.request_id ?? ''}\0${row.channel}\0${ch.account}\0${conv}\0${row.thread_id ?? ''}`;
        const existing = nonEditableGroups.get(gKey);
        if (existing) {
          existing.rows.push(row);
        } else {
          nonEditableGroups.set(gKey, {
            rows: [row],
            adapter: ch.adapter,
            route,
            title: meta.title ?? row.request_id ?? 'Request',
          });
        }
      }
    }

    for (const row of silent) {
      this.finalizeClosedRow(row, outcome);
    }

    for (const row of editable) {
      await this.closeEditableReceipt(row, outcome);
    }

    for (const group of nonEditableGroups.values()) {
      const claim = group.rows.filter((r) => r.status !== 'closed' && !this.closingIds.has(r.id));
      if (claim.length === 0) continue;
      for (const r of claim) this.closingIds.add(r.id);
      try {
        const first = claim[0]!;
        const firstMeta = parseMeta(first.meta_json);
        const alreadyClosedDest = this.hasClosedSiblingForDest(first, firstMeta.turnId, firstMeta.turnKey);
        if (!alreadyClosedDest) {
          const followUpText = this.formatFollowUpText(group.title, outcome);
          try {
            await this.d.outbox.send(group.adapter, {
              operationId: `feed-close:${first.id}`,
              sessionKey: first.session_key,
              route: group.route,
              msg: { text: followUpText },
              kind: 'notice',
              exitChecked: true,
            });
          } catch (err) {
            this.d.log('warn', `feed close follow-up failed for ${first.id}: ${(err as Error).message}`);
          }
        }
        for (const r of claim) {
          this.finalizeClosedRow(r, outcome);
        }
      } finally {
        for (const r of claim) this.closingIds.delete(r.id);
      }
    }
  }

  private hasClosedSiblingForDest(row: StoredRow, turnId: string | undefined, turnKey?: string): boolean {
    if (!row.request_id) return false;
    const conv = row.canonical_conversation_id ?? row.conversation_id;
    const siblings = this.q.byRequest.all(row.session_key, row.request_id) as unknown as StoredRow[];
    for (const s of siblings) {
      if (s.id === row.id || s.status !== 'closed') continue;
      const sm = parseMeta(s.meta_json);
      if (sm.mirrored) continue;
      if (turnKey !== undefined && sm.turnKey !== undefined) {
        if (sm.turnKey !== turnKey) continue;
      } else if (sm.turnId !== turnId) {
        continue;
      }
      const sConv = s.canonical_conversation_id ?? s.conversation_id;
      if (
        s.channel === row.channel &&
        s.account === row.account &&
        sConv === conv &&
        (s.thread_id ?? '') === (row.thread_id ?? '')
      ) {
        return true;
      }
    }
    return false;
  }

  private formatFollowUpText(title: string, outcome: ResolvedOutcome): string {
    if (outcome.header === 'Expired — turn parked') {
      return `Expired — turn parked: ${title} — send a message to resume`;
    }
    if (outcome.header === 'Assumed default') {
      return `Assumed default: ${title} — ${outcome.summary}`;
    }
    return outcome.withdrawn ? `Withdrawn: ${title} — ${outcome.summary}` : `Resolved: ${title} — ${outcome.summary}`;
  }

  private finalizeClosedRow(row: StoredRow, outcome: ResolvedOutcome): void {
    const meta = parseMeta(row.meta_json);
    const nextMeta: ReceiptMeta = {
      ...meta,
      ...(outcome.settledReason !== undefined ? { settledReason: outcome.settledReason } : {}),
      ...(outcome.answeredBy !== undefined ? { answeredBy: outcome.answeredBy } : {}),
    };
    this.q.markClosed.run(outcome.closedAt, outcome.closedWhere ?? null, JSON.stringify(nextMeta), row.id);
    const updated = this.getById(row.id);
    if (updated) this.emitChange(updated);
  }

  private async closeEditableReceipt(row: StoredRow, outcome: ResolvedOutcome): Promise<void> {
    if (row.status === 'closed' || this.closingIds.has(row.id)) return;
    this.closingIds.add(row.id);
    try {
      const meta = parseMeta(row.meta_json);
      const ch = this.d.channelFor({ channel: row.channel, account: row.account });
      if (ch && ch.adapter.edit && row.provider_message_id) {
        const title = meta.title ?? row.request_id ?? 'Request';
        const agentLabel = this.d.agentOf(row.session_key) ?? row.session_key;
        const route: ReplyRoute = {
          channel: row.channel,
          account: ch.account,
          conversationId: row.canonical_conversation_id ?? row.conversation_id,
          ...(row.thread_id !== null ? { threadId: row.thread_id } : {}),
        };
        const cardText =
          outcome.header === 'Expired — turn parked'
            ? `[Expired — turn parked] ${title} — send a message to resume`
            : outcome.header === 'Assumed default'
              ? `[Assumed default] ${title} — ${outcome.summary}`
              : outcome.withdrawn
                ? `[Withdrawn] ${title} — ${outcome.summary}`
                : `${title} — ${outcome.summary}`;
        const plainText =
          outcome.header === 'Expired — turn parked'
            ? `[Expired — turn parked] ${title} — send a message to resume`
            : outcome.header === 'Assumed default'
              ? `[Assumed default] ${title} — ${outcome.summary}`
              : outcome.withdrawn
                ? `[Withdrawn] ${title} — ${outcome.summary}`
                : `[Resolved] ${title} — ${outcome.summary}`;
        const msg: RenderedMessage = meta.isCard
          ? {
              text: cardText,
              sections: [
                { kind: 'body', text: cardText },
                { kind: 'footer', text: `${agentLabel} (${row.session_key})` },
              ],
            }
          : { text: plainText };
        try {
          await ch.adapter.edit(route, row.provider_message_id, msg, { operationId: `feed-close:${row.id}`, sequence: outcome.closedAt });
        } catch (err) {
          this.d.log('warn', `feed close edit failed for ${row.id}: ${(err as Error).message}`);
        }
      }
      this.finalizeClosedRow(row, outcome);
    } finally {
      this.closingIds.delete(row.id);
    }
  }

  private reconcileSending(): void {
    const rows = this.q.sendingReceipts.all() as unknown as StoredRow[];
    restoreEach(
      rows,
      (cur) => {
        if (this.stopped) return;
        const rec = this.d.outbox.get(`feed:${cur.id}`);
        if (rec?.status === 'delivered') {
          const canonical =
            rec.providerConversationId ??
            this.knownCanonical(cur.channel, cur.account, cur.conversation_id) ??
            cur.canonical_conversation_id ??
            null;
          this.q.markSent.run(rec.providerMessageId ?? null, canonical, personJson(rec), cur.id);
          const updated = this.getById(cur.id);
          if (updated) this.emitChange(updated);
        } else {
          const errText = rec?.error ?? (rec ? `outbox status: ${rec.status}` : 'in flight when the previous process stopped');
          this.q.markFailed.run(errText, cur.id);
          const updated = this.getById(cur.id);
          if (updated) this.emitChange(updated);
        }
      },
      {
        kind: 'feed_delivery',
        keyOf: (cur) => cur.id,
        sessionKeyOf: (cur) => cur.session_key ?? undefined,
        log: (l, m) => this.d.log(l, m),
      },
    );
  }

  /**
   * Backfill recent wait-free `delivery_uncertain:` / `turn_cut:` rows in `wait_notices` that do not
   * yet have a `feed_deliveries` entry, closing the crash window between `addOwnerNotice` and
   * `startupBuffer` drain. Deduplicated by `hasDestination` and `feed_deliveries_dedupe`.
   */
  private backfillCriticalNotices(): void {
    const waitsDb = this.d.waits?.dispatcher?.registry?.db ?? this.d.db;
    let rows: Array<{
      seq: number;
      principal: string;
      at: number;
      event_id: string;
      child: string;
      block: string;
      read_at: number | null;
    }>;
    try {
      const hasTable = waitsDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'wait_notices'").get();
      if (!hasTable) return;
      const cutoff = this.now() - (this.d.retainMs ?? 30 * DAY);
      rows = waitsDb
        .prepare(
          `SELECT seq, principal, at, event_id, child, block, read_at
           FROM wait_notices
           WHERE wait_id IS NULL
             AND (
               event_id LIKE 'delivery_uncertain:%'
               OR event_id LIKE 'turn_cut:%'
               OR event_id LIKE 'request_parked:%'
               OR event_id LIKE 'default_assumed:%'
               OR event_id LIKE 'agent_answered:%'
             )
             AND at >= ?
           ORDER BY +seq ASC`,
        )
        .all(cutoff) as typeof rows;
    } catch {
      return;
    }
    const owners = this.ownersSet();
    const seen = new Set<string>();
    for (const r of rows) {
      if (this.stopped) return;
      if (owners.size > 0 && !owners.has(r.principal)) continue;
      if (seen.has(r.event_id)) continue;
      seen.add(r.event_id);
      let block: FeedNoticeBlock;
      try {
        block = JSON.parse(r.block) as FeedNoticeBlock;
      } catch {
        continue;
      }
      const notice: WaitNotice = {
        seq: Number(r.seq),
        at: Number(r.at),
        wait: null,
        source: 'notice',
        eventId: r.event_id,
        event: 'notice',
        child: r.child,
        final: false,
        read: r.read_at !== null,
        block,
      };
      this.onOwnerNotice(notice);
    }
  }

  private async reconcileOpenRequests(): Promise<void> {
    const open = this.q.openRequests.all() as unknown as StoredRow[];
    const byLogicalReq = new Map<
      string,
      { sessionKey: string; requestId: string; turnId: string | undefined; legacyUnscoped: boolean; rows: StoredRow[]; anySecret: boolean }
    >();
    for (const cur of open) {
      if (this.stopped) return;
      if (!cur.request_id || this.closingIds.has(cur.id)) continue;
      const meta = parseMeta(cur.meta_json);
      const legacyUnscoped = meta.turnId === undefined && !cur.item_key.includes('/idle:');
      if (!this.isRequestStillOpen(cur.session_key, cur.request_id, meta.turnId, legacyUnscoped)) {
        const key = `${cur.session_key}\0${meta.turnId ?? ''}\0${cur.request_id}`;
        const existing = byLogicalReq.get(key);
        if (existing) {
          existing.rows.push(cur);
          if (meta.secret === true) existing.anySecret = true;
        } else {
          byLogicalReq.set(key, {
            sessionKey: cur.session_key,
            requestId: cur.request_id,
            turnId: meta.turnId,
            legacyUnscoped,
            rows: [cur],
            anySecret: meta.secret === true,
          });
        }
      }
    }
    for (const group of byLogicalReq.values()) {
      if (this.stopped) return;
      const outcome = this.lookupResolvedOutcome(group.sessionKey, group.requestId, group.anySecret, group.turnId, group.legacyUnscoped);
      await this.closeReceipts(group.rows, outcome);
    }
  }

  private lookupResolvedOutcome(sessionKey: string, requestId: string, isSecret: boolean, turnId?: string, legacyUnscoped = false): ResolvedOutcome {
    const cached = this.resolvedOutcomes.get(this.outcomeKey(sessionKey, requestId, turnId));
    if (cached) return cached;
    try {
      if (this.d.hub.log.lookupRequest) {
        const rec = this.d.hub.log.lookupRequest({
          sessionKey,
          requestId,
          ...(legacyUnscoped && turnId === undefined ? {} : { turnKey: turnId ?? '' }),
        });
        if (rec && rec.resolvedSeq !== null && rec.by !== null) {
          const { summary, closedWhere, withdrawn, header } = outcomeSummary(
            rec.decision,
            rec.by,
            isSecret || rec.decision === null,
            rec.reason ?? undefined,
          );
          return {
            summary,
            ...(closedWhere ? { closedWhere } : {}),
            closedAt: rec.resolvedTs ?? this.now(),
            isSecret: isSecret || rec.decision === null,
            ...(withdrawn ? { withdrawn: true } : {}),
            ...(header ? { header } : {}),
            ...(rec.reason !== null ? { settledReason: rec.reason } : {}),
            answeredBy: rec.by,
          };
        }
        return { summary: 'Withdrawn', withdrawn: true, closedAt: this.now(), isSecret };
      }
      const events = this.d.hub.log.read(sessionKey, 0);
      for (let i = events.length - 1; i >= 0; i--) {
        const e = events[i]!;
        if (e.body.t === 'request.resolved' && e.body.requestId === requestId && (e.turnId === turnId || (legacyUnscoped && turnId === undefined))) {
          const { summary, closedWhere, withdrawn, header } = outcomeSummary(e.body.decision, e.body.by, isSecret || e.body.decision === null, e.body.reason);
          return {
            summary,
            ...(closedWhere ? { closedWhere } : {}),
            closedAt: e.ts,
            isSecret: isSecret || e.body.decision === null,
            ...(withdrawn ? { withdrawn: true } : {}),
            ...(header ? { header } : {}),
            ...(e.body.reason !== undefined ? { settledReason: e.body.reason } : {}),
            answeredBy: e.body.by,
          };
        }
      }
    } catch {
      // session log missing
    }
    return { summary: 'Withdrawn', withdrawn: true, closedAt: this.now(), isSecret };
  }

  private renderRequest(
    req: BodyOf<'request.opened'>,
    sessionKey: string,
    agentLabel: string,
    buttons: boolean,
    dest: ReplyRoute,
    canonical: string | undefined,
    hasSecret: boolean,
    isReadOnly: boolean,
    preview: string | undefined,
    questions: BodyOf<'request.opened'>['questions'] & {},
    turnId?: string,
    reminder?: { stage: number; elapsedMs: number; now: number; defaultAt?: number; expiresAt?: number; screen?: boolean },
    turnKey?: string,
  ): { msg: RenderedMessage; meta: ReceiptMeta } {
    const isQuestionKind = req.kind === 'question' || req.kind === 'elicitation';
    const basePrefix = (req.resolver?.kind === 'human' && req.resolver.heading) || (isQuestionKind ? 'Answer needed: ' : 'Approval needed: ');
    const prefix = reminder
      ? reminder.elapsedMs >= 1_000
        ? `Reminder (${formatShortDuration(reminder.elapsedMs)} waiting): `
        : `Reminder #${reminder.stage}: `
      : basePrefix;
    const waitRec =
      turnId !== undefined
        ? this.d.requestWait?.get(sessionKey, turnId, req.requestId) ?? this.d.requestWait?.getActive(sessionKey, req.requestId)
        : this.d.requestWait?.getActive(sessionKey, req.requestId);
    const passUpNote =
      waitRec?.passUp?.note
        ? `Passed up by ${waitRec.passUp.by} (${waitRec.passUp.reason}): ${waitRec.passUp.note}`
        : undefined;
    const baseNote = passUpNote ?? (req.resolver?.kind === 'human' ? req.resolver.note : undefined);
    let reminderNote: string | undefined;
    if (reminder) {
      const parts: string[] = [];
      if (reminder.screen) parts.push('Answer here or in its terminal.');
      if (reminder.defaultAt !== undefined && reminder.defaultAt > reminder.now) {
        parts.push(`Will assume declared default in ${formatShortDuration(reminder.defaultAt - reminder.now)} unless answered.`);
      } else if (reminder.expiresAt !== undefined && reminder.expiresAt > reminder.now) {
        parts.push(`Turn will park in ${formatShortDuration(reminder.expiresAt - reminder.now)} if unanswered.`);
      }
      reminderNote = parts.join(' ') || undefined;
    }
    const note = [baseNote, reminderNote].filter((s): s is string => !!s).join('\n') || undefined;
    const reqRef = { sessionKey, requestId: req.requestId, turnId, turnKey };

    if (buttons) {
      if (isReadOnly || req.kind === 'elicitation') {
        return {
          msg: {
            text: `${prefix}${req.title}${note ? `\n${note}` : ''}${preview ? `\n${preview}` : ''}\nAnswer in terminal or client.`,
            sections: [
              { kind: 'body' as const, text: `${prefix}${req.title}${note ? `\n${note}` : ''}\nAnswer in terminal or client.` },
              ...(preview ? [{ kind: 'details' as const, text: preview, collapsed: true }] : []),
              { kind: 'footer' as const, text: `${agentLabel} (${sessionKey})` },
            ],
          },
          meta: { title: req.title, readOnly: true, isCard: true, ...(hasSecret ? { secret: true } : {}) },
        };
      }
      if (req.kind === 'question') {
        const actId = questionActionId(sessionKey, req.requestId);
        const data: QuestionData = { actionId: actId, title: reminder ? `${prefix}${req.title}` : req.title, questions };
        const qText = `${reminder ? prefix : ''}${baseNote ? `${baseNote}\n` : ''}${questionPrompt(req, actId)}${reminderNote ? `\n${reminderNote}` : ''}`;
        return {
          msg: {
            text: qText,
            channelData: { [QUESTION_KEY]: data },
          },
          meta: { title: req.title, isCard: true, ...(hasSecret ? { secret: true } : {}) },
        };
      }
      const actions: NonNullable<RenderedMessage['actions']> = [];
      for (const d of req.allowedDecisions) {
        if (d === 'allow_session' && !req.allowAlways) continue;
        if (d !== 'allow_once' && d !== 'allow_session' && d !== 'deny') continue;
        actions.push({
          id: actionId(req.requestId, d),
          label: DECISION_LABEL[d],
          ...(d === 'deny' ? { style: 'danger' as const } : d === 'allow_once' && !req.defaultDeny ? { style: 'primary' as const } : {}),
        });
      }
      if (actions.length === 0) {
        return {
          msg: {
            text: `${prefix}${req.title}${note ? `\n${note}` : ''}${preview ? `\n${preview}` : ''}\nAnswer in terminal or client.`,
            sections: [
              { kind: 'body' as const, text: `${prefix}${req.title}${note ? `\n${note}` : ''}\nAnswer in terminal or client.` },
              ...(preview ? [{ kind: 'details' as const, text: preview, collapsed: true }] : []),
              { kind: 'footer' as const, text: `${agentLabel} (${sessionKey})` },
            ],
          },
          meta: { title: req.title, readOnly: true, isCard: true },
        };
      }
      return {
        msg: {
          text: `${prefix}${req.title}${note ? `\n${note}` : ''}${preview ? `\n${preview}` : ''}`,
          sections: [
            ...(note ? [{ kind: 'body' as const, text: note }] : []),
            ...(preview ? [{ kind: 'details' as const, text: preview, collapsed: true }] : []),
            { kind: 'footer' as const, text: `${agentLabel} (${sessionKey})` },
          ],
          actions,
        },
        meta: { title: req.title, isCard: true },
      };
    }

    // Plain-text / buttonless channel: never attach channelData['agents-io/question'] or actions.
    if (isReadOnly) {
      return {
        msg: {
          text: `[${agentLabel}] ${prefix}${req.title}${note ? `\n${note}` : ''}${hasSecret || !preview ? '' : `\n${preview}`}\nAnswer in terminal or client.`,
        },
        meta: { title: req.title, readOnly: true, ...(hasSecret ? { secret: true } : {}) },
      };
    }

    if (isQuestionKind) {
      const q = questions.length === 1 ? questions[0]! : undefined;
      const singleChoice =
        req.kind === 'question' &&
        q !== undefined &&
        !q.secret &&
        !q.multiSelect &&
        (q.options?.length ?? 0) >= 1 &&
        (q.options?.length ?? 0) <= 8;
      if (singleChoice && q) {
        const choices: ChoiceEntry[] = q.options!.map((o, idx) => ({
          index: idx + 1,
          label: o.label,
          decision: { kind: 'answer', answers: { [q.id]: o.label } },
        }));
        const shortNum = this.nextShortNum(dest, canonical, reqRef);
        const tag = shortNum > 1 ? `#${shortNum} ` : '';
        const optLines = choices.map((c, idx) => {
          const desc = q.options![idx]?.description;
          return `${c.index}. ${c.label}${desc ? ` — ${desc}` : ''}`;
        });
        return {
          msg: {
            text: `[${agentLabel}] ${tag}${prefix}${q.text}${note ? `\n${note}` : ''}\n${optLines.join('\n')}\nReply with a number (or quote this message with the number):`,
          },
          meta: { title: req.title, choices, singleChoiceQuestionId: q.id, shortNum },
        };
      }
      return {
        msg: {
          text: `[${agentLabel}] ${prefix}${req.title}${note ? `\n${note}` : ''}\nAnswer in terminal or client.`,
        },
        meta: { title: req.title, readOnly: true, ...(hasSecret ? { secret: true } : {}) },
      };
    }

    // Approval on buttonless channel
    const choices: ChoiceEntry[] = [];
    for (const d of req.allowedDecisions) {
      if (d === 'allow_session' && !req.allowAlways) continue;
      if (d !== 'allow_once' && d !== 'allow_session' && d !== 'deny') continue;
      choices.push({ index: choices.length + 1, label: DECISION_LABEL[d], decision: { kind: d } });
    }
    if (choices.length === 0) {
      return {
        msg: {
          text: `[${agentLabel}] ${prefix}${req.title}${note ? `\n${note}` : ''}${preview ? `\n${preview}` : ''}\nAnswer in terminal or client.`,
        },
        meta: { title: req.title, readOnly: true },
      };
    }
    const shortNum = this.nextShortNum(dest, canonical, reqRef);
    const tag = shortNum > 1 ? `#${shortNum} ` : '';
    const choiceLines = choices.map((c) => `${c.index}. ${c.label}`);
    return {
      msg: {
        text: `[${agentLabel}] ${tag}${prefix}${req.title}${note ? `\n${note}` : ''}${preview ? `\n${preview}` : ''}\n${choiceLines.join('\n')}\nReply with a number (or quote this message with the number):`,
      },
      meta: { title: req.title, choices, shortNum },
    };
  }

  private nextShortNum(
    dest: ReplyRoute,
    canonical: string | undefined,
    reuseFor?: { sessionKey: string; requestId: string; turnId?: string; turnKey?: string },
  ): number {
    const conv = canonical ?? dest.conversationId;
    const rows = this.q.openOrSendingInConv.all(
      dest.channel,
      dest.account,
      dest.conversationId,
      dest.conversationId,
      conv,
      conv,
      dest.threadId ?? '',
    ) as unknown as StoredRow[];
    let maxNum = 0;
    for (const r of rows) {
      const m = parseMeta(r.meta_json);
      const sameTurn =
        reuseFor?.turnKey !== undefined && m.turnKey !== undefined
          ? m.turnKey === reuseFor.turnKey
          : m.turnId === reuseFor?.turnId;
      if (
        reuseFor &&
        r.session_key === reuseFor.sessionKey &&
        r.request_id === reuseFor.requestId &&
        sameTurn &&
        m.shortNum !== undefined
      ) {
        return m.shortNum;
      }
      if (!m.readOnly && (m.choices?.length ?? 0) > 0 && r.request_id && this.d.hasPendingRequest(r.session_key, r.request_id)) {
        maxNum = Math.max(maxNum, m.shortNum ?? 1);
      }
    }
    return maxNum + 1;
  }

  private classifyNotice(notice: WaitNotice, opts?: OwnerNoticeDeliveryOptions): FeedDeliveryCategory | undefined {
    const b = notice.block;
    if (b.event === 'notice') {
      if (b.code === 'tell' || b.code === 'mail') return 'letter';
      if (b.code === 'session.stalled') return 'stalled';
      if (b.code === 'turn.failed' || b.code === 'delivery_uncertain' || b.code === 'turn_cut') return 'failed';
      if (
        b.code === 'request.expired_parked' ||
        b.code === 'request.default_assumed' ||
        b.code === 'request.answered_by_agent'
      ) {
        return b.requestKind === 'question' || b.requestKind === 'elicitation' ? 'question' : 'approval';
      }
      if (b.code === 'turn.completed') {
        if (opts?.durationMs === undefined && !this.d.planNoticeSteps && this.d.turnNoticeAfterMs() <= 0) return undefined;
        return 'finished';
      }
      if (b.code.startsWith('machine.')) return 'machine';
      return 'notice';
    }
    if (b.event === 'agent.needs_you') return 'stalled';
    if (b.event === 'turn.completed') return b.status === 'failed' ? 'failed' : 'finished';
    if (b.event === 'agent.finished') {
      return b.status === 'failed' || (b.exitCode !== undefined && b.exitCode !== 0) ? 'failed' : 'finished';
    }
    return undefined;
  }

  private resolveNoticeSessionKey(notice: WaitNotice): string {
    if (notice.child && notice.child !== 'owner') return notice.child;
    if (notice.block.event === 'notice' && notice.block.target && notice.block.target !== 'owner') {
      return notice.block.target;
    }
    return '';
  }

  private turnRoutesForNotice(notice: WaitNotice, sessionKey: string): ReplyRoute[] {
    if (!sessionKey) return [];
    const snap = this.d.hub.snapshot(sessionKey);
    if (snap.turn) {
      return [snap.turn.replyRoute, ...snap.turn.deliveries].filter((r): r is ReplyRoute => !!r);
    }
    const turnId =
      notice.block.event !== 'notice'
        ? notice.block.turnId
        : notice.eventId.startsWith(`turn-notice:${sessionKey}:`)
          ? notice.eventId.slice(`turn-notice:${sessionKey}:`.length)
          : undefined;
    if (!turnId) return [];
    try {
      const events = this.d.hub.log.read(sessionKey, Math.max(0, this.d.hub.log.head(sessionKey) - 200));
      const out: ReplyRoute[] = [];
      for (const e of events) {
        if (e.body.t === 'turn.started' && e.body.turnId === turnId && e.body.replyRoute) out.push(e.body.replyRoute);
        if (e.body.t === 'turn.delivery_added' && e.body.turnId === turnId) out.push(e.body.route);
      }
      return out;
    } catch {
      return [];
    }
  }

  private renderNoticeText(notice: WaitNotice, sessionKey: string): string {
    const b = notice.block;
    if (b.event === 'notice') {
      const clean = redactLine(b.text).trim();
      if (b.code === 'tell') {
        const who = sessionKey ? `[${this.d.agentOf(sessionKey) ?? sessionKey}] ` : '';
        // A letter with a kind says so first: the owner sees a problem as a problem wherever the letter goes.
        const kind = b.letterKind === 'problem' ? 'Problem: ' : '';
        return truncateUtf16(`${who}${kind}${clean}`, 2000);
      }
      if (
        b.code === 'turn.failed' ||
        b.code === 'turn.completed' ||
        b.code === 'request.expired_parked' ||
        b.code === 'request.default_assumed' ||
        b.code === 'request.answered_by_agent'
      ) {
        return truncateUtf16(clean, 2000);
      }
      return truncateUtf16(`[${b.code}] ${clean}`, 2000);
    }
    return truncateUtf16(redactLine(waitNoticeLine({ event: notice.event, block: b as WaitNoticeBlock })), 2000);
  }

  private hasMatchingRunningRule(
    sessionKey: string,
    category: FeedDeliveryCategory,
    req?: BodyOf<'request.opened'>,
    ctx?: TurnContext,
  ): boolean {
    for (const rule of this.d.rules) {
      if (!this.ruleMatches(rule, sessionKey, category)) continue;
      if (rule.push === 'on_reminder' && this.d.hasReminders && !this.d.hasReminders(sessionKey, req, ctx)) {
        continue;
      }
      if (this.resolveDestination(rule)) return true;
    }
    return false;
  }

  private ruleMatches(rule: FeedRouteRule, sessionKey: string, category: FeedDeliveryCategory, alsoNotice = false): boolean {
    if (!rule.enabled) return false;
    if (!ruleMatchesCategory(rule.when, category) && !(alsoNotice && rule.when.includes('notice'))) return false;
    if (rule.agents && rule.agents.length > 0) {
      const agent = sessionKey ? this.d.agentOf(sessionKey) : undefined;
      if (!agent || !rule.agents.includes(agent)) return false;
    }
    return true;
  }

  private resolveChannel(rule: FeedRouteRule): { adapter: ChannelAdapter; account: string } | undefined {
    return this.d.channelFor({ channel: rule.to.channel, account: rule.to.account ?? 'default' });
  }

  private resolveDestination(rule: FeedRouteRule): { adapter: ChannelAdapter; dest: ReplyRoute; target: string } | undefined {
    return this.resolveChannelDestination(rule.to, rule.label);
  }

  private resolveChannelDestination(
    to: RuleChannelDestination,
    label?: string,
  ): { adapter: ChannelAdapter; dest: ReplyRoute; target: string } | undefined {
    const ch = this.d.channelFor({ channel: to.channel, account: to.account ?? 'default' });
    if (!ch) return undefined;
    let conversationId = to.conversationId;
    if (!conversationId) {
      const own = this.d.ownerRoute();
      if (!own || own.channel !== to.channel || own.account !== ch.account) return undefined;
      conversationId = own.conversationId;
    }
    const dest: ReplyRoute = {
      channel: to.channel,
      account: ch.account,
      conversationId,
      ...(to.threadId !== undefined ? { threadId: to.threadId } : {}),
    };
    const multi = this.d.configuredAccounts(to.channel).length > 1;
    const target = label ?? (ch.account !== 'default' && multi ? `${to.channel}:${ch.account}` : to.channel);
    return { adapter: ch.adapter, dest, target };
  }

  /** The platform's own id of a conversation a delivery named by another id (a person's id for their direct chat), once a send learned it. */
  canonicalConversation(channel: string, account: string, conversationId: string): string | undefined {
    return this.knownCanonical(channel, account, conversationId);
  }

  /** The person a delivery named by their own id reached, as the channel reported them once a send learned it. */
  conversationPerson(channel: string, account: string, conversationId: string): { channelUserId: string; displayName?: string } | undefined {
    const row = this.q.personOf.get(channel, account, conversationId) as { person_json: string } | undefined;
    if (!row) return undefined;
    try {
      const v = JSON.parse(row.person_json) as { channelUserId?: unknown; displayName?: unknown };
      if (typeof v.channelUserId !== 'string') return undefined;
      return { channelUserId: v.channelUserId, ...(typeof v.displayName === 'string' ? { displayName: v.displayName } : {}) };
    } catch {
      return undefined;
    }
  }

  private knownCanonical(channel: string, account: string, conversationId: string): string | undefined {
    const row = this.q.canonicalOf.get(channel, account, conversationId) as { canonical_conversation_id: string } | undefined;
    return row?.canonical_conversation_id;
  }

  private hasDestination(itemKey: string, dest: ReplyRoute, canonical?: string): boolean {
    const alt = canonical ?? dest.conversationId;
    return !!this.q.hasDest.get(itemKey, dest.channel, dest.account, dest.conversationId, dest.conversationId, alt, alt, dest.threadId ?? '');
  }

  private getRowById(id: string): StoredRow | undefined {
    return this.d.db.prepare('SELECT * FROM feed_deliveries WHERE id = ?').get(id) as unknown as StoredRow | undefined;
  }

  private getById(id: string): FeedDelivery | undefined {
    const row = this.getRowById(id);
    return row ? rowToDelivery(row, this.d.requestWait) : undefined;
  }

  private runInTx<T>(fn: () => T): T {
    const sp = `fd_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    this.d.db.exec(`SAVEPOINT ${sp}`);
    try {
      const out = fn();
      this.d.db.exec(`RELEASE SAVEPOINT ${sp}`);
      return out;
    } catch (err) {
      try {
        this.d.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        this.d.db.exec(`RELEASE SAVEPOINT ${sp}`);
      } catch {
        // ignore rollback failure
      }
      throw err;
    }
  }

  private outcomeKey(sessionKey: string, requestId: string, turnId?: string): string {
    return `${sessionKey}\0${turnId ?? ''}\0${requestId}`;
  }

  private rememberOutcome(sessionKey: string, requestId: string, outcome: ResolvedOutcome, turnId?: string): void {
    const k = this.outcomeKey(sessionKey, requestId, turnId);
    this.resolvedOutcomes.delete(k);
    this.resolvedOutcomes.set(k, outcome);
    if (this.resolvedOutcomes.size > MAX_RESOLVED_OUTCOMES) {
      const oldest = this.resolvedOutcomes.keys().next().value;
      if (oldest !== undefined) this.resolvedOutcomes.delete(oldest);
    }
  }

  private emitChange(receipt: FeedDelivery): void {
    for (const fn of [...this.listeners]) {
      try {
        fn(receipt);
      } catch {
        // listener failure must not break delivery
      }
    }
  }

  private trackOp(p: Promise<void>): void {
    const tracked = p
      .catch((err) => {
        this.d.log('warn', `feed delivery op failed: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        this.pendingOps.delete(tracked);
      });
    this.pendingOps.add(tracked);
  }

  private ownersSet(): Set<string> {
    return new Set(this.d.owners());
  }
}
