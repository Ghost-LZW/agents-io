import { randomUUID } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  DELIVERIES_LIMIT_DEFAULT,
  DELIVERIES_LIMIT_MAX,
  redactLine,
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
  contentText,
  questionActionId,
  questionPrompt,
  waitNoticeLine,
  type CommandResult,
  type Hub,
  type IngressResult,
  type Outbox,
  type QuestionData,
} from '@agents-io/session';
import type { FeedRouteRule } from './config.js';
import type { LogFn, Outcome } from './gateway.js';
import { isHostOrigin } from './host.js';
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
  choices?: ChoiceEntry[];
  singleChoiceQuestionId?: string;
  secret?: boolean;
  mirrored?: boolean;
  viaWait?: boolean;
  readOnly?: boolean;
  isCard?: boolean;
  shortNum?: number;
}

type BufferedEvent =
  | { kind: 'opened'; sessionKey: string; req: BodyOf<'request.opened'>; meta?: { openedAt?: number; turnId?: string } }
  | { kind: 'resolved'; sessionKey: string; requestId: string; decision: Decision | null; by: ResolvedBy; reason?: string; turnId?: string }
  | { kind: 'notice'; notice: WaitNotice };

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
}

export interface FeedDelivererDeps {
  db: DatabaseSync;
  rules: readonly FeedRouteRule[];
  owners: () => string[];
  ownerRoute: () => ReplyRoute | null;
  hub: Hub;
  hasPendingRequest: (sessionKey: string, requestId: string) => boolean;
  resolveRequest: (sessionKey: string, requestId: string, decision: Decision, origin: Origin) => Promise<CommandResult>;
  isOwnerObservedSession: (sessionKey: string) => boolean;
  agentOf: (sessionKey: string) => string | undefined;
  channelFor: (route: { channel: string; account: string }) => { adapter: ChannelAdapter; account: string } | undefined;
  configuredAccounts: (channel: string) => string[];
  outbox: Outbox;
  waits: KernelWaits;
  turnNoticeAfterMs: () => number;
  log: LogFn;
  retainMs?: number;
  now?: () => number;
}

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

function parseMeta(raw: string | null): ReceiptMeta {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as ReceiptMeta) : {};
  } catch {
    return {};
  }
}

function rowToDelivery(r: StoredRow): FeedDelivery {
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
  if (when.includes(category)) return true;
  if ((category === 'approval' || category === 'question') && when.includes('request')) return true;
  return false;
}

function isCriticalRecoveryNotice(notice: WaitNotice): boolean {
  if (notice.eventId.startsWith('delivery_uncertain:') || notice.eventId.startsWith('turn_cut:')) return true;
  return notice.block.event === 'notice' && (notice.block.code === 'delivery_uncertain' || notice.block.code === 'turn_cut');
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
): { summary: string; closedWhere?: string; withdrawn?: boolean } {
  if (by === 'runtime_cancelled' || (decision === null && typeof by !== 'object' && by !== 'timeout')) {
    const label = formatWithdrawReason(reason);
    const closedWhere = typeof by === 'string' ? by : 'runtime_cancelled';
    return { summary: label ? `Withdrawn (${label})` : 'Withdrawn', closedWhere, withdrawn: true };
  }
  const closedWhere = typeof by === 'object' ? (by.where ?? by.kind) : by;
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
    core = typeof by === 'object' && by.kind === 'human' ? 'Answered' : 'Resolved';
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
        SET status = 'sent', provider_message_id = ?, canonical_conversation_id = ?
        WHERE id = ? AND status = 'sending'
      `),
      markFailed: p(`
        UPDATE feed_deliveries
        SET status = 'failed', error = ?
        WHERE id = ? AND status = 'sending'
      `),
      markClosed: p(`
        UPDATE feed_deliveries
        SET status = 'closed', closed_at = ?, closed_where = ?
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
      if (ownerTurn && this.hasMatchingRunningRule(ctx.sessionKey, requestCategory(req))) {
        return { kind: 'human', principals: [...owners], routes: [] };
      }
    }
    return this.expandOwnerResolver(r);
  }

  /** Log warnings for enabled rules naming non-running channels, drain buffered boot events, and reconcile open receipts. */
  start(): void {
    if (this.stopped) return;
    this.started = true;
    for (const rule of this.d.rules) {
      if (!rule.enabled) continue;
      const ch = this.resolveChannel(rule);
      if (!ch) {
        this.d.log('warn', `feed.routes[${rule.id}]: channel ${JSON.stringify(rule.to.channel)}${rule.to.account ? ` (${rule.to.account})` : ''} is not running`);
      }
    }
    this.reconcileSending();
    this.drainStartupBuffer();
    this.backfillCriticalNotices();
    this.trackOp(this.reconcileOpenRequests());
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.startupBuffer.length = 0;
    if (this.pendingOps.size > 0) {
      await Promise.allSettled([...this.pendingOps]);
    }
  }

  private drainStartupBuffer(): void {
    if (this.startupBuffer.length === 0) return;
    const queued = this.startupBuffer.splice(0);
    for (const ev of queued) {
      if (this.stopped) return;
      if (ev.kind === 'opened') this.onRequestOpened(ev.sessionKey, ev.req, ev.meta);
      else if (ev.kind === 'resolved') this.onRequestResolved(ev.sessionKey, ev.requestId, ev.decision, ev.by, ev.reason, ev.turnId);
      else this.onOwnerNotice(ev.notice);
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
    const observedOwner = req.resolver.principals.length === 0 && this.d.isOwnerObservedSession(sessionKey);
    if (!hasOwnerPrincipal && !observedOwner) return;

    const category = requestCategory(req);
    const turnId = meta?.turnId;
    const ts = meta?.openedAt ?? this.now();
    // Scope itemKey by turnId (or openedAt for idle requests) so a reused requestId in a later
    // turn or idle request is never deduped against an earlier closed delivery receipt (RQ-1, FD-5).
    const itemKey = turnId !== undefined ? `req:${sessionKey}/${turnId}/${req.requestId}` : `req:${sessionKey}/idle:${ts}/${req.requestId}`;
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
      const rendered = this.renderRequest(req, sessionKey, agentLabel, caps.buttons, dest, canonical, hasSecret, isReadOnly, preview, questions);
      const storedMeta: ReceiptMeta = turnId !== undefined ? { ...rendered.meta, turnId } : rendered.meta;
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
    const { summary, closedWhere, withdrawn } = outcomeSummary(decision, by, isSecret, reason);
    const outcome: ResolvedOutcome = {
      summary,
      ...(closedWhere ? { closedWhere } : {}),
      closedAt: this.now(),
      isSecret,
      ...(withdrawn ? { withdrawn: true } : {}),
    };
    this.rememberOutcome(sessionKey, requestId, outcome, turnId);

    for (const row of rows) {
      if (row.status === 'sent') {
        this.trackOp(this.closeReceipt(row, outcome));
      }
    }
  }

  /** Deliver owner feed notices (`WaitNotice`) to matching `feed.routes` destinations. */
  onOwnerNotice(notice: WaitNotice): void {
    if (this.stopped) return;
    if (!this.started) {
      this.startupBuffer.push({ kind: 'notice', notice });
      return;
    }
    // Structured request notices are already delivered via request.opened.
    if (notice.block.event === 'agent.needs_you' && notice.block.request !== null && notice.block.request !== undefined) {
      return;
    }

    const category = this.classifyNotice(notice);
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

    for (const rule of this.d.rules) {
      if (!this.ruleMatches(rule, sessionKey, category, critical)) continue;
      const resolved = this.resolveDestination(rule);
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
          notice.seq,
          notice.eventId,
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
          notice.seq,
          notice.eventId,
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
          JSON.stringify({ mirrored: true } satisfies ReceiptMeta),
        ) as { changes: number };
        if (info.changes > 0) {
          const rec = this.getById(id);
          if (rec) this.emitChange(rec);
        }
        continue;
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
        notice.seq,
        notice.eventId,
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
        JSON.stringify({} satisfies ReceiptMeta),
      ) as { changes: number };
      if (info.changes === 0) continue;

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
      if (!res.ok && res.reason === 'already_resolved') {
        const latest = this.getRowById(row.id);
        await this.replyText(env, row.session_key, `Already resolved${latest?.closed_where ? ` (via ${latest.closed_where})` : ''}.`, `feed-reply:${env.channel}:${env.account}:${env.id}`);
      } else if (!res.ok && res.reason === 'request_reattaching') {
        await this.replyText(env, row.session_key, 'Request is still reattaching after restart; please retry in a moment.', `feed-reply:${env.channel}:${env.account}:${env.id}`);
      }
      return { accepted: true, action: 'resolve', sessionKey: row.session_key, origin, result: res };
    }

    if (env.conversation.kind !== 'dm') return undefined;
    if (!isOwnerOrigin(origin, owners)) return undefined;

    const candidates = (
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
      if (!res.ok && res.reason === 'already_resolved') {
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
      if (!res.ok && res.reason === 'already_resolved') {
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
    const value: DeliveriesListAnswer = { deliveries: rows.map(rowToDelivery) };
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
        this.q.markSent.run(rec.providerMessageId ?? null, canonical, id);
        const updated = this.getById(id);
        if (updated) this.emitChange(updated);

        // Race guard: if settled while outbox.send was in flight, close immediately.
        const outcome = this.resolvedOutcomes.get(this.outcomeKey(sessionKey, requestId, turnId));
        if (outcome || !this.isRequestStillOpen(sessionKey, requestId, turnId)) {
          const row = this.getRowById(id);
          if (row && row.status === 'sent') {
            await this.closeReceipt(row, outcome ?? this.lookupResolvedOutcome(sessionKey, requestId, parseMeta(row.meta_json).secret === true, turnId));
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
        this.q.markSent.run(rec.providerMessageId ?? null, canonical, id);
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

  private async closeReceipt(row: StoredRow, outcome: ResolvedOutcome): Promise<void> {
    if (row.status === 'closed' || this.closingIds.has(row.id)) return;
    this.closingIds.add(row.id);
    try {
      const meta = parseMeta(row.meta_json);
      if (!meta.mirrored) {
        const ch = this.d.channelFor({ channel: row.channel, account: row.account });
        if (ch) {
          const caps = ch.adapter.caps(row.account);
          const title = meta.title ?? row.request_id ?? 'Request';
          const agentLabel = this.d.agentOf(row.session_key) ?? row.session_key;
          const route: ReplyRoute = {
            channel: row.channel,
            account: ch.account,
            conversationId: row.canonical_conversation_id ?? row.conversation_id,
            ...(row.thread_id !== null ? { threadId: row.thread_id } : {}),
          };
          if (caps.edit && ch.adapter.edit && row.provider_message_id) {
            const cardText = outcome.withdrawn ? `[Withdrawn] ${title} — ${outcome.summary}` : `${title} — ${outcome.summary}`;
            const plainText = outcome.withdrawn ? `[Withdrawn] ${title} — ${outcome.summary}` : `[Resolved] ${title} — ${outcome.summary}`;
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
          } else {
            const followUpText = outcome.withdrawn ? `Withdrawn: ${title} — ${outcome.summary}` : `Resolved: ${title} — ${outcome.summary}`;
            try {
              await this.d.outbox.send(ch.adapter, {
                operationId: `feed-close:${row.id}`,
                sessionKey: row.session_key,
                route,
                msg: { text: followUpText },
                kind: 'notice',
                exitChecked: true,
              });
            } catch (err) {
              this.d.log('warn', `feed close follow-up failed for ${row.id}: ${(err as Error).message}`);
            }
          }
        }
      }
      this.q.markClosed.run(outcome.closedAt, outcome.closedWhere ?? null, row.id);
      const updated = this.getById(row.id);
      if (updated) this.emitChange(updated);
    } finally {
      this.closingIds.delete(row.id);
    }
  }

  private reconcileSending(): void {
    const rows = this.q.sendingReceipts.all() as unknown as StoredRow[];
    for (const cur of rows) {
      if (this.stopped) return;
      const rec = this.d.outbox.get(`feed:${cur.id}`);
      if (rec?.status === 'delivered') {
        const canonical =
          rec.providerConversationId ??
          this.knownCanonical(cur.channel, cur.account, cur.conversation_id) ??
          cur.canonical_conversation_id ??
          null;
        this.q.markSent.run(rec.providerMessageId ?? null, canonical, cur.id);
        const updated = this.getById(cur.id);
        if (updated) this.emitChange(updated);
      } else {
        const errText = rec?.error ?? (rec ? `outbox status: ${rec.status}` : 'in flight when the previous process stopped');
        this.q.markFailed.run(errText, cur.id);
        const updated = this.getById(cur.id);
        if (updated) this.emitChange(updated);
      }
    }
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
             AND (event_id LIKE 'delivery_uncertain:%' OR event_id LIKE 'turn_cut:%')
             AND at >= ?
           ORDER BY seq ASC`,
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
    for (const cur of open) {
      if (this.stopped) return;
      if (!cur.request_id || this.closingIds.has(cur.id)) continue;
      const meta = parseMeta(cur.meta_json);
      const legacyUnscoped = meta.turnId === undefined && !cur.item_key.includes('/idle:');
      if (!this.isRequestStillOpen(cur.session_key, cur.request_id, meta.turnId, legacyUnscoped)) {
        const outcome = this.lookupResolvedOutcome(cur.session_key, cur.request_id, meta.secret === true, meta.turnId, legacyUnscoped);
        await this.closeReceipt(cur, outcome);
      }
    }
  }

  private lookupResolvedOutcome(sessionKey: string, requestId: string, isSecret: boolean, turnId?: string, legacyUnscoped = false): ResolvedOutcome {
    const cached = this.resolvedOutcomes.get(this.outcomeKey(sessionKey, requestId, turnId));
    if (cached) return cached;
    try {
      const events = this.d.hub.log.read(sessionKey, 0);
      for (let i = events.length - 1; i >= 0; i--) {
        const e = events[i]!;
        if (e.body.t === 'request.resolved' && e.body.requestId === requestId && (e.turnId === turnId || (legacyUnscoped && turnId === undefined))) {
          const { summary, closedWhere, withdrawn } = outcomeSummary(e.body.decision, e.body.by, isSecret || e.body.decision === null, e.body.reason);
          return {
            summary,
            ...(closedWhere ? { closedWhere } : {}),
            closedAt: e.ts,
            isSecret: isSecret || e.body.decision === null,
            ...(withdrawn ? { withdrawn: true } : {}),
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
  ): { msg: RenderedMessage; meta: ReceiptMeta } {
    const isQuestionKind = req.kind === 'question' || req.kind === 'elicitation';
    const prefix = (req.resolver?.kind === 'human' && req.resolver.heading) || (isQuestionKind ? 'Answer needed: ' : 'Approval needed: ');
    const note = req.resolver?.kind === 'human' ? req.resolver.note : undefined;

    if (buttons) {
      if (isReadOnly || req.kind === 'elicitation') {
        return {
          msg: {
            text: `${prefix}${req.title}${preview ? `\n${preview}` : ''}\nAnswer in terminal or client.`,
            sections: [
              { kind: 'body' as const, text: `${prefix}${req.title}\nAnswer in terminal or client.` },
              ...(preview ? [{ kind: 'details' as const, text: preview, collapsed: true }] : []),
              { kind: 'footer' as const, text: `${agentLabel} (${sessionKey})` },
            ],
          },
          meta: { title: req.title, readOnly: true, isCard: true, ...(hasSecret ? { secret: true } : {}) },
        };
      }
      if (req.kind === 'question') {
        const actId = questionActionId(sessionKey, req.requestId);
        const data: QuestionData = { actionId: actId, title: req.title, questions };
        return {
          msg: {
            text: questionPrompt(req, actId),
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
            text: `${prefix}${req.title}${preview ? `\n${preview}` : ''}\nAnswer in terminal or client.`,
            sections: [
              { kind: 'body' as const, text: `${prefix}${req.title}\nAnswer in terminal or client.` },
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
          text: `[${agentLabel}] ${prefix}${req.title}${hasSecret || !preview ? '' : `\n${preview}`}\nAnswer in terminal or client.`,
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
        const shortNum = this.nextShortNum(dest, canonical);
        const tag = shortNum > 1 ? `#${shortNum} ` : '';
        const optLines = choices.map((c, idx) => {
          const desc = q.options![idx]?.description;
          return `${c.index}. ${c.label}${desc ? ` — ${desc}` : ''}`;
        });
        return {
          msg: {
            text: `[${agentLabel}] ${tag}${prefix}${q.text}\n${optLines.join('\n')}\nReply with a number (or quote this message with the number):`,
          },
          meta: { title: req.title, choices, singleChoiceQuestionId: q.id, shortNum },
        };
      }
      return {
        msg: {
          text: `[${agentLabel}] ${prefix}${req.title}\nAnswer in terminal or client.`,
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
          text: `[${agentLabel}] ${prefix}${req.title}${preview ? `\n${preview}` : ''}\nAnswer in terminal or client.`,
        },
        meta: { title: req.title, readOnly: true },
      };
    }
    const shortNum = this.nextShortNum(dest, canonical);
    const tag = shortNum > 1 ? `#${shortNum} ` : '';
    const choiceLines = choices.map((c) => `${c.index}. ${c.label}`);
    return {
      msg: {
        text: `[${agentLabel}] ${tag}${prefix}${req.title}${note ? `\n${note}` : ''}${preview ? `\n${preview}` : ''}\n${choiceLines.join('\n')}\nReply with a number (or quote this message with the number):`,
      },
      meta: { title: req.title, choices, shortNum },
    };
  }

  private nextShortNum(dest: ReplyRoute, canonical: string | undefined): number {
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
      if (!m.readOnly && (m.choices?.length ?? 0) > 0 && r.request_id && this.d.hasPendingRequest(r.session_key, r.request_id)) {
        maxNum = Math.max(maxNum, m.shortNum ?? 1);
      }
    }
    return maxNum + 1;
  }

  private classifyNotice(notice: WaitNotice): FeedDeliveryCategory | undefined {
    const b = notice.block;
    if (b.event === 'notice') {
      if (b.code === 'tell') return 'letter';
      if (b.code === 'turn.failed' || b.code === 'delivery_uncertain' || b.code === 'turn_cut') return 'failed';
      if (b.code === 'turn.completed') {
        if (this.d.turnNoticeAfterMs() <= 0) return undefined;
        return 'finished';
      }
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
        return truncateUtf16(`${who}${clean}`, 2000);
      }
      if (b.code === 'turn.failed' || b.code === 'turn.completed') {
        return truncateUtf16(clean, 2000);
      }
      return truncateUtf16(`[${b.code}] ${clean}`, 2000);
    }
    return truncateUtf16(redactLine(waitNoticeLine({ event: notice.event, block: b as WaitNoticeBlock })), 2000);
  }

  private hasMatchingRunningRule(sessionKey: string, category: FeedDeliveryCategory): boolean {
    for (const rule of this.d.rules) {
      if (!this.ruleMatches(rule, sessionKey, category)) continue;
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
    const ch = this.resolveChannel(rule);
    if (!ch) return undefined;
    let conversationId = rule.to.conversationId;
    if (!conversationId) {
      const own = this.d.ownerRoute();
      if (!own || own.channel !== rule.to.channel || own.account !== ch.account) return undefined;
      conversationId = own.conversationId;
    }
    const dest: ReplyRoute = {
      channel: rule.to.channel,
      account: ch.account,
      conversationId,
      ...(rule.to.threadId !== undefined ? { threadId: rule.to.threadId } : {}),
    };
    const multi = this.d.configuredAccounts(rule.to.channel).length > 1;
    const target = rule.label ?? (ch.account !== 'default' && multi ? `${rule.to.channel}:${ch.account}` : rule.to.channel);
    return { adapter: ch.adapter, dest, target };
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
    return row ? rowToDelivery(row) : undefined;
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
