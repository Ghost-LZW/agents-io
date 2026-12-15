import { createHash } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import { channelRefOf } from '@agents-io/session';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  IO_ITEM_KINDS,
  ROUTING_LIMIT,
  ContentBlock,
  type InboundItem,
  type InboundRoutingRecord,
  ITEMS_LIMIT_DEFAULT,
  ITEMS_LIMIT_MAX,
  LETTER_KINDS,
  TELL_TOPIC_MAX,
  TELL_TOPIC_PATTERN,
  redactLine,
  type FeedDelivery,
  type IoItemDestination,
  type IoItemFrom,
  type IoItemKind,
  type IoItemRecord,
  type IoNoticeUpstream,
  type ItemsListAnswer,
  type ItemsListQuery,
  type LetterKind,
  type Origin,
  type ReplyRoute,
  type RouteExplanation,
  type WaitNotice,
} from '@agents-io/protocol';

/*
 * Unified IO item record (`io.items`, docs/design/notice-addressee/README.md §3.4).
 *
 * Composes one read model from existing tables (owners and hosts see all of it; a session caller its own session's items, RF-23):
 *   - `router_explain`       -> `channel_message` / `webhook` (id prefix `in:`)
 *   - `listen_items`         -> `tell` / `ask` / answer notice (id prefix `li:`)
 *   - `listen_timers`        -> `timer`                       (id prefix `lt:`)
 *   - `request_wait_state`   -> `request`                     (id prefix `req:`)
 *   - `feed_deliveries`      -> `reminder`                    (id prefix `rem:`)
 *   - `io_item_outcomes`     -> `notice` / `tell` / `timer`   (id prefix `out:` / `sched:`)
 *                               and `read` (a session read by another session's agent, `read:`, RF-22)
 *   - `wait_notices`         -> pre-upgrade fallback `notice` (id prefix `wn:`)
 *
 * Strictly additive schema (`SCHEMA_VERSION` stays 4, `MIN_READER_VERSION = 1`, TS-7).
 * Never names any harness or channel vendor.
 */

const DAY = 86_400_000;
const DEFAULT_RETENTION_MS = 30 * DAY;
const PRUNE_EVERY = 500;
// SQLite matches expression indexes structurally. Guard legacy malformed rows on both reads and writes.
const INBOUND_TOPIC = "CASE WHEN json_valid(json) THEN json_extract(json, '$.topic') END";

export interface IoItemOutcomeInput {
  /** Stable unique id (e.g. `out:<eventId>` or `sched:<scheduleId>:<scheduledAt>`). */
  id: string;
  kind: IoItemKind;
  at: number;
  /** Outbound reach receipts live only in the sender's ledger, never in its input queue. */
  sent?: { body?: string; topic?: string; urgent?: boolean };
  code?: string;
  sessionKey?: string;
  requestId?: string;
  eventId?: string;
  summary?: string;
  from: IoItemFrom;
  rules: readonly string[];
  destinations: readonly IoItemDestination[];
  upstream?: IoNoticeUpstream;
  /** A letter to the owner with a kind (`problem`). */
  letterKind?: LetterKind;
  /** Reason used when `destinations` has no positive delivery and no explicit `nobody` entry. */
  nobodyReason?: string;
}

export interface IoItemStoreDeps {
  /** DB holding `io_item_outcomes`, `feed_deliveries`, and `request_wait_state` (typically `records.db`). */
  recordsDb: DatabaseSync;
  /** DB holding `router_explain`. */
  routerDb: DatabaseSync;
  inboundDb?: DatabaseSync;
  /** DB holding `wait_notices`. */
  waitsDb: DatabaseSync;
  /** DB holding `listen_items` and `listen_timers`. */
  listenDb: DatabaseSync;
  awaitingAgentReply?: (id: string, reader: string | undefined) => boolean;
  /** Optional DB holding `session_requests` (absent when `MemorySessionLog` is used). */
  logDb?: DatabaseSync;
  /** Authorization check for `items.list` and `onChange` (owner / host only). */
  authorize: (origin: Origin) => { ok: true } | { ok: false; code: string; message: string; detail?: Record<string, unknown> };
  now?: () => number;
  retentionMs?: number;
}

interface Cursor {
  at: number;
  id: string;
}

interface RawOutcomeRow {
  id: string;
  has_sent_body?: number;
  sent_topic?: string | null;
  sent_urgent?: number | null;
  kind: string;
  at: number;
  code: string | null;
  session_key: string | null;
  request_id: string | null;
  event_id: string | null;
  summary: string | null;
  from_json: string;
  rule_ids_json: string;
  destinations_json: string;
  went_to_nobody: number;
  upstream_json: string | null;
  letter_kind?: string | null;
}

interface RawExplainRow {
  routing: string | null;
  routing_cursor: number | null;
  input_id: string;
  at: number;
  json: string;
}

interface RawListenItemRow {
  has_body: number;
  id: string;
  target: string;
  kind: string;
  from_id: string;
  summary: string;
  topic: string | null;
  urgent: number | null;
  delivery_mode: 'quiet' | 'wake' | 'listen' | 'pull' | null;
  child: string | null;
  event: string | null;
  request_id: string | null;
  created_at: number;
  delivered_at: number | null;
  state: string;
  meta_json?: string | null;
}

interface RawListenTimerRow {
  delivery_mode: RawListenItemRow['delivery_mode'];
  id: string;
  target: string;
  note: string;
  state: string;
  created_at: number;
  fired_at: number;
  delivered_at: number | null;
  delivery_error: string | null;
  made_by: string;
}

interface RawRequestWaitRow {
  session_key: string;
  turn_key: string;
  request_id: string;
  state: string;
  opened_at: number;
  agent_session_key: string | null;
  appointment_id: string | null;
  request_kind: string | null;
  request_title: string | null;
  executed_steps_json: string | null;
  settled_reason: string | null;
}

interface RawFeedDeliveryRow {
  id: string;
  item_key: string;
  kind: string;
  category: string;
  session_key: string;
  request_id: string | null;
  notice_seq: number | null;
  event_id: string | null;
  rule_id: string;
  target: string;
  channel: string;
  account: string;
  conversation_id: string;
  status: string;
  sent_at: number;
  error: string | null;
  meta_json: string | null;
}

interface RawWaitNoticeGroupRow {
  group_key: string;
  at: number;
  min_seq: number;
  wait_id: string | null;
  source: string;
  event_id: string;
  child: string;
  event: string;
  block: string;
  principals: string;
}

interface SourceStream {
  name: string;
  exhausted: boolean;
  buffer: IoItemRecord[];
  nextChunk: () => void;
}

const VALID_KINDS: ReadonlySet<string> = new Set(IO_ITEM_KINDS);
const VALID_LETTER_KINDS: ReadonlySet<string> = new Set(LETTER_KINDS);

/** A stored or carried letter kind, when it is one this version knows. */
function letterKindOf(v: unknown): LetterKind | undefined {
  return typeof v === 'string' && VALID_LETTER_KINDS.has(v) ? (v as LetterKind) : undefined;
}

function hasTable(db: DatabaseSync, name: string): boolean {
  try {
    const row = db
      .prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
      .get(name) as { x: number } | undefined;
    return row !== undefined;
  } catch {
    return false;
  }
}

function safeJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function cleanSummary(raw: string | undefined, max = 240): string | undefined {
  if (!raw) return undefined;
  const cleaned = redactLine(raw).replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

function cleanReason(raw: string | null | undefined, max = 160): string | undefined {
  if (!raw) return undefined;
  return cleanSummary(raw, max);
}

function sanitizeDestination(d: IoItemDestination): IoItemDestination {
  if (d.kind === 'nobody') {
    return { ...d, reason: cleanReason(d.reason) ?? 'no_addressee' };
  }
  if ('reason' in d && d.reason !== undefined) {
    const cleaned = cleanReason(d.reason);
    if (cleaned === undefined) {
      const { reason: _r, ...rest } = d;
      return rest as IoItemDestination;
    }
    return { ...d, reason: cleaned };
  }
  return d;
}

/** Extract `ruleId` from a `request_wait_state.executed_steps_json` entry (string stepKey or object fallback). */
function extractRuleIdFromExecutedStep(entry: unknown): string | undefined {
  if (typeof entry === 'string') {
    const base = entry.split('@')[0] ?? entry;
    const m = /^(?:agent|step|expire|default_answer|notice):(.+):\d+$/.exec(base);
    if (m && m[1]) return m[1];
    return undefined;
  }
  if (entry && typeof entry === 'object' && typeof (entry as { ruleId?: unknown }).ruleId === 'string') {
    const id = (entry as { ruleId: string }).ruleId;
    return id || undefined;
  }
  return undefined;
}

function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');
}

function decodeCursor(raw: string): Cursor | undefined {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object') return undefined;
    const { at, id } = parsed as { at?: unknown; id?: unknown };
    if (typeof at !== 'number' || !Number.isFinite(at) || typeof id !== 'string' || !id) return undefined;
    return { at, id };
  } catch {
    return undefined;
  }
}

/** Compare two `(at, id)` keys in DESC order: negative means `a` comes BEFORE `b` (is newer). */
function compareDesc(a: { at: number; id: string }, b: { at: number; id: string }): number {
  if (a.at !== b.at) return b.at - a.at;
  if (a.id === b.id) return 0;
  return a.id < b.id ? 1 : -1;
}

function mapFeedStatus(status: string): Extract<IoItemDestination, { kind: 'channel' }>['outcome'] {
  if (status === 'sent') return 'delivered';
  if (status === 'sending' || status === 'closed' || status === 'failed') return status;
  return 'delivered';
}

function isPositiveDestination(d: IoItemDestination): boolean {
  switch (d.kind) {
    case 'inbox':
      return d.outcome === 'delivered' || d.outcome === 'folded';
    case 'channel':
      return d.outcome === 'sending' || d.outcome === 'delivered' || d.outcome === 'closed' || d.outcome === 'folded';
    case 'agent':
      return d.outcome === 'delivered' || d.outcome === 'queued';
    case 'host':
      return d.outcome === 'queued' || d.outcome === 'deferred' || d.outcome === 'redispatched';
    case 'nobody':
      return false;
  }
}

function destinationKey(d: IoItemDestination): string {
  switch (d.kind) {
    case 'inbox':
      return `inbox:${d.principal ?? ''}`;
    case 'channel':
      return `channel:${d.deliveryId ?? `${d.channel}:${d.account}:${d.conversationId ?? d.target ?? ''}`}`;
    case 'agent':
      return `agent:${d.sessionKey}:${d.mode ?? ''}`;
    case 'host':
      return `host:${d.backend ?? ''}:${d.bindingId ?? ''}`;
    case 'nobody':
      return `nobody:${d.reason}`;
  }
}

function mergeDestinations(
  existing: readonly IoItemDestination[],
  incoming: readonly IoItemDestination[],
  nobodyReason?: string,
): { destinations: IoItemDestination[]; wentToNobody: boolean } {
  const byKey = new Map<string, IoItemDestination>();
  const add = (d: IoItemDestination) => {
    const k = destinationKey(d);
    const prev = byKey.get(k);
    if (!prev) {
      byKey.set(k, d);
      return;
    }
    // Prefer positive outcomes over skipped/dropped when merging concurrent paths for the same target.
    if (isPositiveDestination(prev) && !isPositiveDestination(d)) return;
    byKey.set(k, d);
  };
  for (const d of existing) add(d);
  for (const d of incoming) add(d);

  const all = [...byKey.values()];
  const hasPositive = all.some(isPositiveDestination);
  let filtered = hasPositive ? all.filter((d) => d.kind !== 'nobody') : all;
  if (!hasPositive && !filtered.some((d) => d.kind === 'nobody')) {
    filtered = [...filtered, { kind: 'nobody', reason: nobodyReason ?? 'no_addressee' }];
  }
  return { destinations: filtered, wentToNobody: !hasPositive };
}

function dedupeStrings(a: readonly string[], b: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of [...a, ...b]) {
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function isReminderDeliveryRow(row: { item_key: string; meta_json?: string | null }): boolean {
  if (row.item_key.startsWith('burst:')) return false;
  if (row.item_key.includes(':rem:') || row.item_key.includes(':step:')) return true;
  if (row.meta_json && row.meta_json.includes('"stage":"reminder"')) return true;
  return false;
}

/**
 * Given a global `(at, id)` DESC cursor and a source stream whose IDs all start with `prefix`,
 * determine the exact SQL boundary at `curAt`:
 * - `'exact'`: cursor is inside this stream (`at < curAt OR (at = curAt AND rawId < curRawId)`)
 * - `'lte'`: every ID in this stream is `< cursor.id`, so `at = curAt` rows still come after cursor (`at <= curAt`)
 * - `'lt'`: every ID in this stream is `> cursor.id`, so `at = curAt` rows already appeared before cursor (`at < curAt`)
 */
function prefixedStreamBoundary(
  cursor: Cursor | undefined,
  prefix: string,
): { curRawId?: string; strictBefore: boolean } {
  if (!cursor) return { strictBefore: false };
  if (cursor.id.startsWith(prefix)) {
    return { curRawId: cursor.id.slice(prefix.length), strictBefore: false };
  }
  return { strictBefore: cursor.id < prefix };
}

/** Convert a persisted `RouteExplanation` into an `IoItemRecord`. */
export function explanationToIoItem(e: RouteExplanation & { at?: number; queued?: { bindingId: string; target: string } }): IoItemRecord {
  const isWebhook = e.source?.kind === 'webhook' || e.source?.webhook !== undefined;
  const kind: IoItemKind = isWebhook ? 'webhook' : 'channel_message';
  const at = typeof e.at === 'number' && Number.isFinite(e.at) ? e.at : 0;
  const deferredBackends = new Set(e.deferred?.backends ?? []);

  const rules: string[] = [];
  const rawDests: IoItemDestination[] = [];
  let primarySession: string | undefined;

  if (e.queued) {
    rules.push(e.queued.bindingId);
    rawDests.push({ kind: 'host', backend: e.queued.target, bindingId: e.queued.bindingId, outcome: 'queued' });
  }
  for (const m of e.matched ?? []) {
    if (m.bindingId && !rules.includes(m.bindingId)) rules.push(m.bindingId);
    if (m.on === 'dispatch' || m.on === 'context' || m.on === 'digest') {
      if (m.sessionKey && primarySession === undefined && !m.rejected) primarySession = m.sessionKey;
      rawDests.push({
        kind: 'agent',
        sessionKey: m.sessionKey ?? '',
        ...(m.agent !== undefined ? { agent: m.agent } : {}),
        mode: m.on,
        outcome: m.rejected ? 'rejected' : 'delivered',
        ...(m.rejected?.code !== undefined ? { reason: m.rejected.code } : {}),
      });
    } else if (m.on === 'host') {
      const outcome = m.rejected
        ? 'dropped'
        : m.to !== undefined && deferredBackends.has(m.to)
          ? 'deferred'
          : 'queued';
      rawDests.push({
        kind: 'host',
        ...(m.to !== undefined ? { backend: m.to } : {}),
        ...(m.bindingId !== undefined ? { bindingId: m.bindingId } : {}),
        outcome,
        ...(m.rejected?.code !== undefined ? { reason: m.rejected.code } : {}),
      });
    }
  }

  for (const r of e.redispatched ?? []) {
    if (!rules.includes('inbound.redispatch')) rules.push('inbound.redispatch');
    if (primarySession === undefined) primarySession = r.sessionKey;
    rawDests.push({
      kind: 'agent',
      sessionKey: r.sessionKey,
      ...(r.agent !== undefined ? { agent: r.agent } : {}),
      mode: 'dispatch',
      outcome: 'delivered',
    });
  }

  const nobodyReason =
    e.dropped ??
    (e.echoOf ? 'own_echo' : e.matched?.some((m) => m.on === 'drop') ? 'drop_rule' : 'no_match');
  const { destinations, wentToNobody } = mergeDestinations([], rawDests, nobodyReason);

  const from: IoItemFrom = {
    ...(e.channel !== undefined ? { channel: e.channel } : {}),
    ...(e.account !== undefined ? { account: e.account } : {}),
    ...(e.conversationId !== undefined ? { conversationId: e.conversationId } : {}),
    ...(e.sender !== undefined ? { sender: e.sender } : {}),
    principal: e.principal,
    ...(e.source?.webhook !== undefined ? { webhook: e.source.webhook } : {}),
    ...(e.source?.kind !== undefined ? { sourceKind: e.source.kind } : {}),
  };

  return {
    id: `in:${e.inputId}`,
    kind,
    at,
    ...(primarySession !== undefined ? { sessionKey: primarySession } : {}),
    inputId: e.inputId,
    ...(e.topic ? { topic: e.topic } : {}),
    ...(e.summary !== undefined ? { summary: e.summary } : {}),
    from,
    rules,
    destinations,
    wentToNobody,
  };
}

function matchesAddressee(item: IoItemRecord, addressee: string): boolean {
  const raw = addressee.trim();
  if (!raw) return true;
  if (raw === 'nobody') {
    return item.wentToNobody || item.destinations.some((d) => d.kind === 'nobody');
  }
  if (raw === 'inbox' || raw === 'owner') {
    return item.destinations.some((d) => d.kind === 'inbox' && d.outcome !== 'skipped');
  }
  if (raw === 'host') {
    return item.destinations.some((d) => d.kind === 'host');
  }
  if (raw.startsWith('host:')) {
    const backend = raw.slice('host:'.length);
    return item.destinations.some((d) => d.kind === 'host' && d.backend === backend);
  }
  if (raw.startsWith('agent:')) {
    const target = raw.slice('agent:'.length);
    return item.destinations.some((d) => d.kind === 'agent' && (d.sessionKey === target || d.agent === target));
  }
  if (raw.startsWith('channel:')) {
    const rest = raw.slice('channel:'.length);
    return item.destinations.some((d) => {
      if (d.kind !== 'channel') return false;
      if (d.channel === rest) return true;
      if (`${d.channel}:${d.account}` === rest) return true;
      if (d.target === rest) return true;
      if (d.conversationId !== undefined && `${d.channel}:${d.account}:${d.conversationId}` === rest) return true;
      return false;
    });
  }
  return item.destinations.some((d) => {
    switch (d.kind) {
      case 'agent':
        return d.sessionKey === raw || d.agent === raw;
      case 'inbox':
        return d.principal === raw;
      case 'host':
        return d.backend === raw;
      case 'channel':
        return (
          d.target === raw ||
          d.channel === raw ||
          `${d.channel}:${d.account}` === raw ||
          (d.conversationId !== undefined && `${d.channel}:${d.account}:${d.conversationId}` === raw)
        );
      case 'nobody':
        return d.reason === raw;
    }
  });
}

function matchesSessionFilter(item: IoItemRecord, sessionKey: string): boolean {
  if (item.sessionKey === sessionKey) return true;
  if (item.from.sessionKey === sessionKey) return true;
  return item.destinations.some((d) => d.kind === 'agent' && !d.remote && d.sessionKey === sessionKey);
}

// Budget the *encoded frame*, not the message. A UTF-16 unit can take six bytes
// in JSON. Leave room for the receipt and the transport envelope even in that case.
const ORIGINAL_PAGE_CHARS = 48 * 1024;

// Check the original label before any formatting could disguise a URI or credential.
// Allow international filenames, but no paths, controls or marker delimiters.
function originalMarker(kind: string, label?: string, pointer?: string): string {
  if (!label || label.length > 80 || (pointer && label.includes(pointer)) ||
      !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._()-]*$/u.test(label) || redactLine(label) !== label) {
    return `[${kind}]`;
  }
  return `[${kind}] ${label}`;
}

function originalBlock(block: ContentBlock): string {
  switch (block.type) {
    case 'text': return block.text;
    case 'quote':
    case 'transcript': return `[${block.type}] ${block.text}`;
    case 'image':
    case 'file':
    case 'audio': return originalMarker(block.type, block.name, block.ref);
    case 'ref': return originalMarker(block.type, block.title, block.uri);
    case 'event': return originalMarker(block.type, block.name);
    default: return '[unsupported]';
  }
}

function selected(records: InboundRoutingRecord[]): boolean {
  return records.some(r => r?.personalInbox === true || (typeof r?.handler === 'string' && !!r.handler.trim()));
}

function originalText(source: InboundItem): string {
  return redactLine(source.envelope.content.map(originalBlock).join('\n'));
}

function storedExplanation(raw: string): RouteExplanation | undefined {
  const e = safeJson<RouteExplanation | undefined>(raw, undefined);
  if (!e || typeof e !== 'object' || ![e.matched, e.redispatched, e.deferred?.backends]
    .every(rows => rows == null || (Array.isArray(rows) && rows.every(Boolean)))) return;
  return e;
}

function routingRecords(raw: string | null): InboundRoutingRecord[] | undefined {
  const records = safeJson<InboundRoutingRecord[] | undefined>(raw ?? '[]', undefined);
  return Array.isArray(records) && records.every(r => typeof r?.operationId === 'string') ? records : undefined;
}

interface QueueSource {
  item: InboundItem;
  readonly digest: string;
}

/** A cursor alone proves only its own copy. Cross-target proof requires the
 * actual ingress identity. Exclude binding, target, tag and receipt time. */
function queueSource(cursor: number, row: Record<string, unknown>, item: InboundItem | undefined): QueueSource | undefined {
  if (!item || typeof item.input?.inputId !== 'string' || (item.to ?? null) !== row.target ||
      !Array.isArray(item.envelope?.content) || !item.envelope.content.every(b => Value.Check(ContentBlock, b))) return;
  const { account, channelRef, envelope } = item;
  const complete = typeof account === 'string' && account && account === envelope.account &&
    typeof envelope.channel === 'string' && envelope.channel && typeof envelope.id === 'string' && envelope.id &&
    channelRef === row.channel_ref && channelRef === channelRefOf(envelope);
  return {
    item,
    get digest() {
      return createHash('sha256').update(JSON.stringify([
        complete ? null : cursor, row.channel_ref, account, channelRef, envelope,
      ])).digest('hex');
    },
  };
}

/** Only the router writes here. The queue may be on a different database. */
class RoutedOriginals {
  private readonly versions: StatementSync[];
  private readonly queued: StatementSync;
  private readonly linked: StatementSync;
  private readonly present: StatementSync;
  private readonly read: StatementSync;
  private readonly insert: StatementSync;
  private readonly remove: StatementSync;
  private readonly proof: StatementSync;
  private readonly prove: StatementSync;
  private readonly forgotten: StatementSync;

  constructor(private readonly db: DatabaseSync, private readonly queue: DatabaseSync) {
    this.versions = [...new Set([db, queue])].map(d => d.prepare('SELECT total_changes() AS writes, data_version FROM pragma_data_version'));
    this.queued = queue.prepare('SELECT target, channel_ref, json FROM host_inbound WHERE cursor = ?');
    this.linked = db.prepare('SELECT input_id, target FROM routing_sources WHERE cursor = ? LIMIT 1');
    const migrate = !hasTable(db, 'routing_proofs');
    if (migrate) db.exec('SAVEPOINT init_originals');
    try {
      if (migrate && !hasTable(db, 'routing_originals')) db.exec(`
        CREATE TABLE routing_originals (
          input_id TEXT PRIMARY KEY, cursor INTEGER NOT NULL, target TEXT NOT NULL, body_json TEXT NOT NULL
        );
        CREATE TRIGGER delete_original AFTER DELETE ON router_explain
          BEGIN DELETE FROM routing_originals WHERE input_id = OLD.input_id; END;
        -- SQLite REPLACE can skip delete triggers. Ordinary Router.record upserts
        -- update at/json in place and intentionally keep the first receipt pin.
        CREATE TRIGGER replace_original AFTER INSERT ON router_explain
          BEGIN DELETE FROM routing_originals WHERE input_id = NEW.input_id; END;
        CREATE TRIGGER unpin_original AFTER UPDATE OF input_id, routing_cursor ON router_explain
          WHEN OLD.input_id IS NOT NEW.input_id OR OLD.routing_cursor IS NOT NEW.routing_cursor
          BEGIN DELETE FROM routing_originals WHERE input_id = OLD.input_id; END;
      `);
      if (migrate) db.exec(`
        CREATE INDEX valid_originals ON routing_originals(input_id, cursor)
          WHERE CASE WHEN json_valid(body_json) THEN json_type(body_json) = 'text' END;
        CREATE TABLE routing_proofs (
          input_id TEXT NOT NULL, cursor INTEGER NOT NULL, target TEXT NOT NULL, digest TEXT NOT NULL,
          PRIMARY KEY(input_id, cursor)
        ) WITHOUT ROWID;
        CREATE TABLE routing_forgotten (target TEXT PRIMARY KEY, through_cursor INTEGER NOT NULL);
        CREATE VIEW active_proofs AS SELECT p.* FROM routing_proofs p
          LEFT JOIN routing_forgotten f USING(target) WHERE p.cursor > COALESCE(f.through_cursor, 0);
        CREATE TRIGGER delete_proofs AFTER DELETE ON router_explain
          BEGIN DELETE FROM routing_proofs WHERE input_id = OLD.input_id; END;
        CREATE TRIGGER replace_proofs AFTER INSERT ON router_explain
          BEGIN DELETE FROM routing_proofs WHERE input_id = NEW.input_id; END;
        CREATE TRIGGER unpin_proofs AFTER UPDATE OF input_id, routing_cursor ON router_explain
          WHEN OLD.input_id IS NOT NEW.input_id OR OLD.routing_cursor IS NOT NEW.routing_cursor
          BEGIN DELETE FROM routing_proofs WHERE input_id = OLD.input_id; END;
      `);
      this.proof = db.prepare('SELECT digest, target FROM routing_proofs WHERE input_id = ? AND cursor = ?');
      this.prove = db.prepare('INSERT INTO routing_proofs VALUES (?, ?, ?, ?)');
      this.forgotten = db.prepare('SELECT 1 FROM routing_forgotten WHERE target = ? AND through_cursor >= ?');
      this.present = db.prepare(`
        SELECT 1 FROM routing_originals INDEXED BY valid_originals WHERE input_id = ? AND cursor = ?
          AND CASE WHEN json_valid(body_json) THEN json_type(body_json) = 'text' END
      `);
      this.read = db.prepare('SELECT body_json FROM routing_originals WHERE input_id = ? AND cursor = ?');
      this.insert = db.prepare('INSERT INTO routing_originals (input_id, cursor, target, body_json) VALUES (?, ?, ?, ?)');
      this.remove = db.prepare('DELETE FROM routing_originals WHERE input_id = ?');
      if (migrate) {
        const pins = db.prepare(`
          SELECT input_id, routing_cursor, routing FROM router_explain
          WHERE routing_cursor IS NOT NULL AND routing IS NOT NULL
            AND CASE WHEN json_valid(json) THEN json_extract(json, '$.inputId') END = input_id
        `);
        const siblings = db.prepare('SELECT DISTINCT cursor FROM routing_sources WHERE input_id = ? AND cursor <> ?');
        for (const row of pins.iterate()) {
          const records = routingRecords(String(row.routing));
          const id = String(row.input_id);
          const pin = Number(row.routing_cursor);
          const source = this.load(id, pin);
          if (!records || !source) continue;
          this.sync(id, pin, records, pin, source, true);
          for (const sibling of siblings.iterate(id, pin)) {
            const cursor = Number(sibling.cursor);
            const copy = this.load(id, cursor);
            if (copy) this.sync(id, pin, records, cursor, copy);
          }
        }
      }
    } catch (e) {
      if (migrate) db.exec('ROLLBACK TO init_originals');
      throw e;
    } finally {
      if (migrate) db.exec('RELEASE init_originals');
    }
  }

  // Invalidate a paged read on local writes or commits from any other handle.
  version(): string {
    return JSON.stringify(this.versions.map(q => q.get()));
  }

  forget(target: string): void {
    // Queue cursors are AUTOINCREMENT. Fence even unlinked legacy rows that
    // are still readable on an independent queue connection.
    const last = this.queue.prepare('SELECT max(cursor) AS n FROM host_inbound WHERE target = ?').get(target);
    const fence = this.db.prepare(`
      INSERT INTO routing_forgotten VALUES (?, max(?, COALESCE((SELECT max(cursor) FROM routing_proofs WHERE target = ?), 0)))
      ON CONFLICT(target) DO UPDATE SET through_cursor = max(through_cursor, excluded.through_cursor)
    `).run(target, Number(last?.n), target);
    if (!fence.changes) throw new Error('routing forget was not stored');
    this.db.prepare(`
      UPDATE routing_originals AS o SET target = (
        SELECT target FROM active_proofs WHERE input_id = o.input_id LIMIT 1
      ) WHERE target = ? AND EXISTS (SELECT 1 FROM active_proofs WHERE input_id = o.input_id)
    `).run(target);
    this.db.prepare(`
      DELETE FROM routing_originals WHERE target = ?
        AND NOT EXISTS (SELECT 1 FROM active_proofs WHERE input_id = routing_originals.input_id)
    `).run(target);
    if (this.db.prepare('SELECT 1 FROM routing_originals WHERE target = ?').get(target)) throw new Error('original forget failed');
  }

  private has(id: string, cursor: number): boolean {
    return !!this.present.get(id, cursor);
  }

  private load(id: string, cursor: number): QueueSource | undefined {
    const row = this.queued.get(cursor);
    const source = row && queueSource(cursor, row, safeJson(String(row.json), undefined));
    if (!source || source.item.input.inputId !== id || this.forgotten.get(source.item.to ?? null, cursor)) return;
    const link = this.linked.get(cursor);
    if (link && (link.input_id !== id || link.target !== source.item.to)) return;
    return source;
  }

  private exact(id: string, cursor: number, pinned: boolean): QueueSource | undefined {
    const source = this.load(id, cursor);
    if (!pinned) return source;
    const pin = this.proof.get(id, cursor);
    return source && pin && pin.digest === source.digest && pin.target === source.item.to ? source : undefined;
  }

  available(id: string, cursor: number, pinned: boolean): boolean {
    return (pinned && this.has(id, cursor)) || !!this.exact(id, cursor, pinned);
  }

  get(id: string, cursor: number, pinned: boolean): string | undefined {
    const row = pinned && this.has(id, cursor) && this.read.get(id, cursor);
    if (row) {
      const text = safeJson<unknown>(String(row.body_json), undefined);
      return typeof text === 'string' ? text : undefined;
    }
    const source = this.exact(id, cursor, pinned);
    return source && originalText(source.item);
  }

  sync(id: string, pin: number, records: InboundRoutingRecord[], cursor: number, source?: QueueSource, first = false): void {
    // Only a first pin (including one-time legacy migration) can establish
    // identity. A missing proof must never be filled by a subsequent edit.
    const proof = this.proof.get(id, pin);
    const target = source?.item.to;
    const digest = source?.digest;
    const matches = target && !this.forgotten.get(target, cursor) &&
      (first || (proof && digest === proof.digest && (cursor !== pin || target === proof.target)));
    if (matches && digest && !(cursor === pin ? proof : this.proof.get(id, cursor))) {
      if (!this.prove.run(id, cursor, target, digest).changes || this.proof.get(id, cursor)?.digest !== digest) {
        throw new Error('original proof was not stored');
      }
    }
    if (!selected(records)) {
      this.remove.run(id);
      if (this.has(id, pin)) throw new Error('inbound original was not removed');
      return;
    }
    if (this.has(id, pin)) return;
    const copy = matches ? source : cursor !== pin ? this.exact(id, pin, true) : undefined;
    if (!copy?.item.to) return;
    // JSON preserves embedded NULs and UTF-16 code units through SQLite TEXT.
    const write = this.insert.run(id, pin, copy.item.to, JSON.stringify(originalText(copy.item)));
    if (write.changes !== 1 || !this.has(id, pin)) {
      throw new Error('inbound original was not stored');
    }
  }
}

function splitsPair(text: string, offset: number): boolean {
  const before = text.charCodeAt(offset - 1);
  const after = text.charCodeAt(offset);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

export class IoItemStore {
  private readonly now: () => number;
  private readonly retentionMs: number;
  private readonly listeners = new Set<(item: IoItemRecord) => void>();
  private writeCount = 0;
  private readonly inboundCursor?: StatementSync;
  private readonly originals?: RoutedOriginals;
  private readonly receiptSources?: StatementSync;
  private readonly receiptOperations?: StatementSync;
  private readonly dirtyListenIds = new Set<string>();

  private readonly q: {
    getOutcome: StatementSync;
    upsertOutcome: StatementSync;
    pruneOutcomes: StatementSync;
    hasOutcomeEventId: StatementSync;
    outcomeByEventId: StatementSync;
    noticeDeliveriesByEvent?: StatementSync;
  };

  constructor(private readonly d: IoItemStoreDeps) {
    this.now = d.now ?? Date.now;
    this.retentionMs = d.retentionMs ?? DEFAULT_RETENTION_MS;
    // A second handle can lock itself out during the schema backfill in rollback mode.
    if (d.inboundDb && d.inboundDb !== d.routerDb) {
      const file = d.routerDb.location();
      if (file && file === d.inboundDb.location()) {
        d = { ...d, inboundDb: d.routerDb };
        this.d = d;
      }
    }
    this.initSchema();
    if (d.inboundDb) {
      if (hasTable(d.routerDb, 'router_explain')) {
        this.originals = new RoutedOriginals(d.routerDb, d.inboundDb);
        this.receiptSources = d.inboundDb.prepare('SELECT cursor, target FROM host_inbound_trefs WHERE channel_ref = ?');
        this.receiptOperations = d.routerDb.prepare(`
          SELECT s.operation_id, e.input_id, e.json, e.routing
          FROM routing_sources s
          JOIN active_proofs p ON p.input_id = s.input_id AND p.cursor = s.cursor AND p.target = s.target
          JOIN router_explain e ON e.input_id = s.input_id
          WHERE s.cursor = ? AND s.target = ?
        `);
      }
      // Also covers pre-upgrade items.
      const key = "CASE WHEN json_valid(json) THEN json_extract(json, '$.input.inputId') END";
      d.inboundDb.exec(`CREATE INDEX IF NOT EXISTS host_inbound_input ON host_inbound (${key})`);
      this.inboundCursor = d.inboundDb.prepare(`SELECT cursor FROM host_inbound WHERE ${key} = ? ORDER BY cursor LIMIT 1`);
    }
    const p = (sql: string) => d.recordsDb.prepare(sql);
    this.q = {
      getOutcome: p(`
        SELECT id, kind, at, code, session_key, request_id, event_id, summary,
               from_json, rule_ids_json, destinations_json, went_to_nobody, upstream_json, letter_kind,
               sent_body IS NOT NULL AS has_sent_body, sent_topic, sent_urgent
        FROM io_item_outcomes
        WHERE id = ?
      `),
      upsertOutcome: p(`
        INSERT INTO io_item_outcomes (
          id, kind, at, code, session_key, request_id, event_id, summary,
          from_json, rule_ids_json, destinations_json, went_to_nobody, upstream_json, letter_kind,
          sent_body, sent_topic, sent_urgent
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          code = COALESCE(io_item_outcomes.code, excluded.code),
          session_key = COALESCE(io_item_outcomes.session_key, excluded.session_key),
          request_id = COALESCE(io_item_outcomes.request_id, excluded.request_id),
          event_id = COALESCE(io_item_outcomes.event_id, excluded.event_id),
          summary = COALESCE(io_item_outcomes.summary, excluded.summary),
          from_json = excluded.from_json,
          rule_ids_json = excluded.rule_ids_json,
          destinations_json = excluded.destinations_json,
          went_to_nobody = excluded.went_to_nobody,
          upstream_json = COALESCE(excluded.upstream_json, io_item_outcomes.upstream_json),
          letter_kind = COALESCE(io_item_outcomes.letter_kind, excluded.letter_kind)
      `),
      pruneOutcomes: p('DELETE FROM io_item_outcomes WHERE at < ?'),
      hasOutcomeEventId: p('SELECT 1 AS x FROM io_item_outcomes WHERE event_id = ? LIMIT 1'),
      outcomeByEventId: p(`
        SELECT id, kind, at, code, session_key, request_id, event_id, summary,
               from_json, rule_ids_json, destinations_json, went_to_nobody, upstream_json, letter_kind
        FROM io_item_outcomes
        WHERE event_id = ?
        LIMIT 1
      `),
      ...(hasTable(d.recordsDb, 'feed_deliveries')
        ? {
            noticeDeliveriesByEvent: p(`
              SELECT id, item_key, kind, category, session_key, request_id, notice_seq, event_id,
                     rule_id, target, channel, account, conversation_id, status, sent_at, error, meta_json
              FROM feed_deliveries
              WHERE kind = 'notice' AND event_id = ?
              ORDER BY sent_at ASC
            `),
          }
        : {}),
    };
  }

  private initSchema(): void {
    this.d.recordsDb.exec(`
      CREATE TABLE IF NOT EXISTS io_item_outcomes (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        at INTEGER NOT NULL,
        code TEXT,
        session_key TEXT,
        request_id TEXT,
        event_id TEXT,
        summary TEXT,
        from_json TEXT NOT NULL,
        rule_ids_json TEXT NOT NULL,
        destinations_json TEXT NOT NULL,
        went_to_nobody INTEGER NOT NULL DEFAULT 0,
        upstream_json TEXT
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS io_item_outcomes_at ON io_item_outcomes (at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS io_item_outcomes_session ON io_item_outcomes (session_key, at DESC);
      CREATE INDEX IF NOT EXISTS io_item_outcomes_nobody ON io_item_outcomes (went_to_nobody, at DESC);
      CREATE INDEX IF NOT EXISTS io_item_outcomes_event ON io_item_outcomes (event_id);
      CREATE INDEX IF NOT EXISTS io_item_outcomes_request ON io_item_outcomes (request_id) WHERE request_id IS NOT NULL;
    `);
    // A letter's kind (`problem`): added in place, so an older reader of the same file still reads it (TS-7).
    const cols = this.d.recordsDb.prepare('PRAGMA table_info(io_item_outcomes)').all() as Array<{ name: string }>;
    for (const [column, type] of [['sent_body', 'TEXT'], ['sent_topic', 'TEXT'], ['sent_urgent', 'INTEGER']]) {
      if (!cols.some((c) => c.name === column)) this.d.recordsDb.exec(`ALTER TABLE io_item_outcomes ADD COLUMN ${column} ${type}`);
    }
    if (!cols.some((c) => c.name === 'letter_kind')) {
      this.d.recordsDb.exec('ALTER TABLE io_item_outcomes ADD COLUMN letter_kind TEXT');
    }
    this.d.recordsDb.exec(`
      CREATE INDEX IF NOT EXISTS io_item_outcomes_sent_topic ON io_item_outcomes (sent_topic, at DESC, id DESC)
        WHERE sent_topic IS NOT NULL;
    `);
    // Strictly-additive read indexes on composed source tables (TS-7 rollback-safe).
    if (hasTable(this.d.recordsDb, 'feed_deliveries')) {
      this.d.recordsDb.exec(`
        CREATE INDEX IF NOT EXISTS feed_deliveries_kind_sent ON feed_deliveries (kind, sent_at DESC);
        CREATE INDEX IF NOT EXISTS feed_deliveries_event ON feed_deliveries (event_id);
      `);
    }
    if (hasTable(this.d.recordsDb, 'request_wait_state')) {
      this.d.recordsDb.exec(`
        CREATE INDEX IF NOT EXISTS request_wait_state_opened ON request_wait_state (opened_at DESC);
      `);
    }
    if (hasTable(this.d.listenDb, 'listen_items')) {
      this.d.listenDb.exec(`
        CREATE INDEX IF NOT EXISTS listen_items_created ON listen_items (created_at DESC);
        CREATE INDEX IF NOT EXISTS listen_items_request ON listen_items (request_id) WHERE request_id IS NOT NULL;
      `);
      // The listen store owns the topic column migration and may not have run yet.
      if (this.d.listenDb.prepare('PRAGMA table_info(listen_items)').all().some(c => c.name === 'topic')) {
        this.d.listenDb.exec(`
          CREATE INDEX IF NOT EXISTS listen_items_topic ON listen_items (topic, created_at DESC, id DESC)
            WHERE topic IS NOT NULL;
        `);
      }
    }
    if (hasTable(this.d.listenDb, 'listen_timers')) {
      this.d.listenDb.exec(`
        CREATE INDEX IF NOT EXISTS listen_timers_fired ON listen_timers (fired_at DESC) WHERE fired_at IS NOT NULL;
      `);
    }
    if (hasTable(this.d.waitsDb, 'wait_notices')) {
      this.d.waitsDb.exec(`
        CREATE INDEX IF NOT EXISTS wait_notices_at ON wait_notices (at DESC);
      `);
    }
    if (hasTable(this.d.routerDb, 'router_explain')) {
      const columns = this.d.routerDb.prepare('PRAGMA table_info(router_explain)').all();
      if (!columns.some(c => c.name === 'routing')) this.d.routerDb.exec('ALTER TABLE router_explain ADD COLUMN routing TEXT');
      if (!columns.some(c => c.name === 'routing_cursor')) this.d.routerDb.exec('ALTER TABLE router_explain ADD COLUMN routing_cursor INTEGER');
      if (!columns.some(c => c.name === 'personal')) this.d.routerDb.exec('ALTER TABLE router_explain ADD COLUMN personal INTEGER');
      this.initRoutingSources();
      this.d.routerDb.exec(`
        CREATE INDEX IF NOT EXISTS router_explain_personal ON router_explain (at DESC, input_id DESC) WHERE personal = 1;
        CREATE INDEX IF NOT EXISTS router_explain_at_id ON router_explain (at DESC, input_id DESC);
        CREATE INDEX IF NOT EXISTS router_explain_topic ON router_explain (${INBOUND_TOPIC}, at DESC, input_id DESC)
          WHERE ${INBOUND_TOPIC} IS NOT NULL;
      `);
    }
  }

  private initRoutingSources(): void {
    const { routerDb: db, inboundDb } = this.d;
    if (hasTable(db, 'routing_sources')) return;
    db.exec('SAVEPOINT init_sources');
    try {
      db.exec(`
        CREATE TABLE routing_sources (
          input_id TEXT NOT NULL, operation_id TEXT NOT NULL, cursor INTEGER NOT NULL, target TEXT NOT NULL,
          PRIMARY KEY (input_id, operation_id)
        ) WITHOUT ROWID;
        CREATE INDEX routing_sources_cursor ON routing_sources (cursor);
        CREATE TRIGGER forget_routing_sources AFTER DELETE ON router_explain
          BEGIN DELETE FROM routing_sources WHERE input_id = OLD.input_id; END;
      `);
      // Legacy records have one pin per input. Backfill only if both the
      // queue's dedup entry and a single routed backend prove the target.
      const rows = db.prepare('SELECT input_id, json, routing_cursor, routing FROM router_explain WHERE routing_cursor IS NOT NULL AND routing IS NOT NULL');
      if (inboundDb && rows.get() && hasTable(inboundDb, 'host_inbound_trefs')) {
        const targets = new Map<number, string>();
        for (const r of inboundDb.prepare('SELECT cursor, target FROM host_inbound_trefs').iterate()) {
          targets.set(Number(r.cursor), String(r.target));
        }
        const bind = db.prepare('INSERT INTO routing_sources VALUES (?, ?, ?, ?)');
        for (const row of rows.iterate()) {
          const target = targets.get(Number(row.routing_cursor));
          const explanation = safeJson<RouteExplanation | undefined>(String(row.json), undefined);
          if (!Array.isArray(explanation?.matched)) continue;
          const recipients = new Set(explanation.matched.filter(m => m?.on === 'host' && !m.rejected && m.to).map(m => m.to));
          if (!target || explanation?.inputId !== row.input_id || recipients.size !== 1 || !recipients.has(target)) continue;
          for (const op of routingRecords(String(row.routing)) ?? []) {
            bind.run(row.input_id!, op.operationId, row.routing_cursor!, target);
          }
        }
      }
    } catch (e) {
      db.exec('ROLLBACK TO init_sources');
      throw e;
    } finally {
      db.exec('RELEASE init_sources');
    }
  }

  /**
   * Exact receipt provenance, even after acked queue bodies expire. One input
   * can span feeds and revisions. Only an operation bound to this proven copy
   * counts. The host's opaque source labels are neither keys nor grants.
   */
  hasReplyPolicy(route: ReplyRoute, policy: string, backend?: string): boolean {
    const { channel, account, conversationId, replyToMessageId: id } = route;
    if (!id || !this.receiptSources || !this.receiptOperations) return false;
    const key = `${account}\n${channelRefOf({ channel, id })}`;
    for (const source of this.receiptSources.all(key)) {
      if (backend !== undefined && backend !== source.target) continue;
      for (const row of this.receiptOperations.iterate(source.cursor!, source.target!)) {
        const e = storedExplanation(String(row.json));
        if (!e || e.inputId !== row.input_id || e.channel !== channel || e.account !== account || e.conversationId !== conversationId) continue;
        const records = routingRecords(String(row.routing));
        if (records?.some(r => r.operationId === row.operation_id && r.replyPolicy === policy)) return true;
      }
    }
    return false;
  }

  /** Keep owner observations but drop the backend's authority to amend them. */
  forgetRoutingSources(target: string): void {
    const db = this.d.routerDb;
    db.exec('SAVEPOINT forget_sources');
    try {
      this.originals?.forget(target);
      db.prepare('DELETE FROM routing_sources WHERE target = ?').run(target);
      if (db.prepare('SELECT 1 FROM routing_sources WHERE target = ?').get(target)) throw new Error('routing source forget failed');
    } catch (e) {
      db.exec('ROLLBACK TO forget_sources');
      throw e;
    } finally {
      db.exec('RELEASE forget_sources');
    }
  }

  /** Subscribe to live item changes (strictly owner / host only). */
  onChange(origin: Origin, fn: (item: IoItemRecord) => void): () => void {
    const auth = this.d.authorize(origin);
    if (!auth.ok) return () => {};
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  /** Notify subscribers of a newly recorded or updated item. */
  emit(item: IoItemRecord): void {
    if (this.listeners.size === 0) return;
    for (const fn of this.listeners) {
      try {
        fn(item);
      } catch {
        // best effort
      }
    }
  }

  /** Listen's change hook can run inside a nested savepoint. Only collect ids there. Read
   * committed rows in batches afterwards, never a body and never one table scan per item. */
  noteListenChange(id: string): void {
    if (!this.listeners.size) return;
    const pending = this.dirtyListenIds.size > 0;
    this.dirtyListenIds.add(id);
    if (pending) return;
    queueMicrotask(() => {
      const ids = [...this.dirtyListenIds];
      this.dirtyListenIds.clear();
      if (!this.listeners.size || !this.d.listenDb.isOpen) return;
      for (let i = 0; i < ids.length; i += 256) {
        const batch = ids.slice(i, i + 256);
        const stream = this.createListenItemsStream(0, Number.MAX_SAFE_INTEGER, undefined, batch.length, undefined, {}, batch);
        stream.nextChunk();
        for (const item of stream.buffer) this.emit(item);
      }
    });
  }

  /** Record or merge a durable routing outcome in `io_item_outcomes` (e.g. notices, run ends, schedule firings). */
  recordOutcome(input: IoItemOutcomeInput): IoItemRecord {
    const prev = this.q.getOutcome.get(input.id) as RawOutcomeRow | undefined;
    // A transport retry refers to the same remote receipt, even if the caller changed the payload.
    if (prev && input.sent) return this.hydrateOutcomeRow(prev);
    const prevRules = prev ? safeJson<string[]>(prev.rule_ids_json, []) : [];
    const prevDests = prev ? safeJson<IoItemDestination[]>(prev.destinations_json, []) : [];
    const prevFrom = prev ? safeJson<IoItemFrom>(prev.from_json, {}) : {};
    const mergedRules = dedupeStrings(prevRules, input.rules);
    const sanitizedIncoming = input.destinations.map(sanitizeDestination);
    const { destinations, wentToNobody } = mergeDestinations(prevDests, sanitizedIncoming, cleanReason(input.nobodyReason));
    const mergedFrom: IoItemFrom = { ...prevFrom, ...input.from };
    const summary = cleanSummary(input.summary) ?? (prev?.summary ?? undefined);
    const at = prev ? prev.at : input.at;
    const upstream = input.upstream ?? (prev?.upstream_json ? safeJson<IoNoticeUpstream | undefined>(prev.upstream_json, undefined) : undefined);
    const letterKind = letterKindOf(prev?.letter_kind) ?? input.letterKind;

    this.q.upsertOutcome.run(
      input.id,
      input.kind,
      at,
      input.code ?? prev?.code ?? null,
      input.sessionKey ?? prev?.session_key ?? null,
      input.requestId ?? prev?.request_id ?? null,
      input.eventId ?? prev?.event_id ?? null,
      summary ?? null,
      JSON.stringify(mergedFrom),
      JSON.stringify(mergedRules),
      JSON.stringify(destinations),
      wentToNobody ? 1 : 0,
      upstream ? JSON.stringify(upstream) : null,
      letterKind ?? null,
      input.sent?.body ? redactLine(input.sent.body) : null,
      input.sent?.topic ?? null,
      input.sent?.urgent !== undefined ? Number(input.sent.urgent) : null,
    );

    if (++this.writeCount % PRUNE_EVERY === 0) {
      try {
        this.q.pruneOutcomes.run(this.now() - this.retentionMs);
      } catch {
        // best effort
      }
    }

    const record: IoItemRecord = {
      id: input.id,
      kind: input.kind,
      at,
      ...(input.code ?? prev?.code ? { code: (input.code ?? prev?.code)! } : {}),
      ...(input.sessionKey ?? prev?.session_key ? { sessionKey: (input.sessionKey ?? prev?.session_key)! } : {}),
      ...(input.requestId ?? prev?.request_id ? { requestId: (input.requestId ?? prev?.request_id)! } : {}),
      ...(input.eventId ?? prev?.event_id ? { eventId: (input.eventId ?? prev?.event_id)! } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(input.sent?.body ? { hasBody: true } : {}),
      ...(input.sent?.topic ? { topic: input.sent.topic } : {}),
      ...(input.sent?.urgent !== undefined ? { urgent: input.sent.urgent } : {}),
      from: mergedFrom,
      rules: mergedRules,
      destinations,
      wentToNobody,
      ...(upstream !== undefined ? { upstream } : {}),
      ...(letterKind !== undefined ? { letterKind } : {}),
    };
    this.emit(record);
    return record;
  }

  // The queue can outlive the explanation. Recover only verifiable metadata
  // for a still-pending item. Never copy its envelope or invent a rule source.
  private recoverPending(inputId: string, cursor: number, target: string, item: InboundItem): void {
    if (!item.input.origin || !item.envelope.conversation || !item.envelope.sender || !Number.isFinite(item.receivedAt)) return;
    if (!this.d.inboundDb!.prepare('SELECT 1 FROM host_consumers WHERE name = ? AND target = ? AND acked < ?')
      .get(`backend:${target}`, target, cursor)) return;
    const { input, envelope, receivedAt: at } = item;
    const recovered: RouteExplanation & { queued: { bindingId: string; target: string } } = {
      inputId, at, tableVersions: [], matched: [], queued: { bindingId: item.bindingId, target },
      principal: input.origin.principal?.id ?? null, evidence: input.origin.evidence,
      channel: envelope.channel, account: item.account, conversationId: envelope.conversation.id,
      sender: envelope.sender.channelUserId, ...(input.source ? { source: input.source } : {}),
    };
    this.d.routerDb.prepare('INSERT INTO router_explain (input_id, at, json) VALUES (?, ?, ?)').run(inputId, at, JSON.stringify(recovered));
  }

  /** Serialize the read/merge/write even across connections. The explanation owns retention. */
  recordRouting(target: string, cursor: number, incoming: InboundRoutingRecord[], requireQueued = false) {
    if (!this.d.inboundDb) return { ok: false as const, code: 'unsupported', message: 'inbound store unavailable' };
    const db = this.d.routerDb;
    db.exec('BEGIN IMMEDIATE');
    let changed: (RouteExplanation & { at: number }) | undefined;
    let inputId: string;
    try {
      const queued = this.d.inboundDb.prepare('SELECT target, channel_ref, json FROM host_inbound WHERE cursor = ?').get(cursor);
      const item = queued && safeJson<InboundItem | undefined>(String(queued.json), undefined);
      const source = queued && queueSource(cursor, queued, item);
      const missing = { ok: false as const, code: 'not_found', message: 'inbound source is unavailable' };
      const forbidden = { ok: false as const, code: 'forbidden', message: 'cursor or operation belongs to another source' };
      if (queued && (queued.target !== target || (item && item.to !== target))) return forbidden;
      if (queued && !source) return missing;
      if (!source && requireQueued) return missing;
      const link = db.prepare('SELECT input_id, target FROM routing_sources WHERE cursor = ? LIMIT 1').get(cursor);
      if (link && (link.target !== target || (source && link.input_id !== source.item.input.inputId))) return forbidden;
      const id = source ? source.item.input.inputId : link?.input_id;
      if (typeof id !== 'string' || !id) return missing;
      inputId = id;
      const lookup = db.prepare('SELECT * FROM router_explain WHERE input_id = ?');
      let row = lookup.get(inputId) as unknown as RawExplainRow | undefined;
      if (!row && source) {
        this.recoverPending(inputId, cursor, target, source.item);
        row = lookup.get(inputId) as unknown as RawExplainRow | undefined;
      }
      const explanation = row && storedExplanation(row.json);
      if (!row || explanation?.inputId !== inputId) {
        return { ok: false as const, code: 'not_found', message: 'source explanation is unavailable' };
      }
      const previous = routingRecords(row.routing);
      if (!previous) return missing;
      const records = new Map(previous.map(r => [r.operationId, r]));
      const owner = db.prepare('SELECT cursor, target FROM routing_sources WHERE input_id = ? AND operation_id = ?');
      const bind = db.prepare('INSERT INTO routing_sources (input_id, operation_id, cursor, target) VALUES (?, ?, ?, ?)');
      for (const next of incoming) {
        const prior = records.get(next.operationId);
        const origin = owner.get(inputId, next.operationId);
        if (origin && (origin.cursor !== cursor || origin.target !== target)) return forbidden;
        if (!source && (!origin || !prior)) return forbidden;
        if (!origin) {
          if (prior) return forbidden;
          if (bind.run(inputId, next.operationId, cursor, target).changes !== 1) {
            return { ok: false as const, code: 'internal', message: 'receipt source was not stored' };
          }
        }
        if (prior) {
          if (prior.sourceKey !== next.sourceKey || prior.sourceRef !== next.sourceRef || prior.site !== next.site || prior.action !== next.action) {
            return { ok: false as const, code: 'bad_request', message: 'operation identity changed' };
          }
          if (prior.status === 'handled' || (prior.status === 'delivered' && next.status !== 'handled')) continue;
          // A reference distinguishes an accepted send from a stale initial pending observation.
          if (prior.status === 'pending' && prior.receiptRef && next.status === 'queued') continue;
          if (next.status === 'pending') {
            if (prior.status !== 'pending' && prior.status !== 'queued' && prior.status !== 'unknown') continue;
            if (!next.receiptRef && (prior.status !== 'pending' || prior.receiptRef)) continue;
          }
        }
        records.set(next.operationId, {
          ...next,
          ...(next.reason !== undefined ? { reason: redactLine(next.reason).slice(0, 1024) } : {}),
          ...(next.error !== undefined ? { error: redactLine(next.error).slice(0, 1024) } : {}),
        });
      }
      const merged = [...records.values()];
      const routing = JSON.stringify(merged);
      if (records.size > ROUTING_LIMIT || Buffer.byteLength(routing) > 16384) {
        return { ok: false as const, code: 'too_large', message: 'routing exceeds per-source limit' };
      }
      if (routing !== row.routing) {
        const personal = merged.some(r => r.personalInbox);
        const write = db.prepare(`
          UPDATE router_explain SET routing = ?, personal = ?, routing_cursor = COALESCE(routing_cursor, ?)
          WHERE input_id = ? AND routing IS ? AND routing_cursor IS ?
        `).run(routing, Number(personal), cursor, inputId, row.routing, row.routing_cursor);
        if (write.changes !== 1) return { ok: false as const, code: 'internal', message: 'receipt was not stored' };
        try {
          this.originals!.sync(inputId, row.routing_cursor ?? cursor, merged, cursor, source, row.routing_cursor === null);
        } catch {
          return { ok: false as const, code: 'internal', message: 'inbound original was not updated' };
        }
        const saved = lookup.get(inputId);
        if (saved?.routing !== routing || saved.routing_cursor !== (row.routing_cursor ?? cursor)) {
          return { ok: false as const, code: 'internal', message: 'receipt changed during write' };
        }
        changed = { ...explanation, at: row.at };
      }
      db.exec('COMMIT');
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK');
    }
    if (changed) this.emitFromExplanation(changed);
    return { ok: true as const, value: { recorded: true, inputId } };
  }

  // A revision can share an input id. Pin the original to the first recorded cursor.
  private readonly sourceCursors = new WeakMap<IoItemRecord, { cursor: number; pinned: boolean; version: string }>();

  private enrichInbound(item: IoItemRecord, row: Pick<RawExplainRow, 'routing' | 'routing_cursor'>, exact = false): void {
    if (row.routing) item.routing = routingRecords(row.routing);
    const cursor = row.routing_cursor ?? this.inboundCursor?.get(item.inputId!)?.cursor;
    if (typeof cursor !== 'number' || !this.originals) return;
    const pinned = row.routing_cursor !== null;
    if (exact) {
      // Defer the source check until after all filters. Fetch the page once.
      this.sourceCursors.set(item, { cursor, pinned, version: this.originals.version() });
    } else if (this.originals.available(item.inputId!, cursor, pinned)) {
      item.hasBody = true;
    }
  }

  /** Live emission hook for `Router.record`. */
  emitFromExplanation(e: RouteExplanation & { at?: number }): void {
    if (this.listeners.size === 0) return;
    const item = explanationToIoItem(e);
    const row = this.d.routerDb.prepare('SELECT routing, routing_cursor FROM router_explain WHERE input_id = ?').get(e.inputId);
    if (row) this.enrichInbound(item, row as Pick<RawExplainRow, 'routing' | 'routing_cursor'>);
    this.emit(item);
  }

  /** Live emission hook for `FeedDeliverer.onChange`. */
  emitFromFeedDelivery(d: FeedDelivery): void {
    if (this.listeners.size === 0) return;
    if (d.kind === 'notice' && d.eventId) {
      const row = this.q.outcomeByEventId.get(d.eventId) as RawOutcomeRow | undefined;
      if (row) {
        this.emit(this.hydrateOutcomeRow(row));
        return;
      }
    }
    const isReminder =
      d.kind === 'request' &&
      !d.itemKey.startsWith('burst:') &&
      (d.stage === 'reminder' || d.itemKey.includes(':rem:') || d.itemKey.includes(':step:'));
    const dest: IoItemDestination = {
      kind: 'channel',
      channel: d.channel,
      account: d.account,
      conversationId: d.conversationId,
      target: d.target,
      outcome: mapFeedStatus(d.status),
      deliveryId: d.id,
      ...(cleanReason(d.error) !== undefined ? { reason: cleanReason(d.error)! } : {}),
    };
    const isRequest = !isReminder && d.kind === 'request';
    const destinations: IoItemDestination[] = isRequest
      ? [{ kind: 'inbox', outcome: 'delivered' }, dest]
      : [dest];
    this.emit({
      id: isReminder ? `rem:${d.itemKey}` : isRequest && d.requestId ? `req:${d.sessionKey}:${d.requestId}` : `out:${d.eventId ?? d.id}`,
      kind: isReminder ? 'reminder' : isRequest ? 'request' : 'notice',
      at: d.sentAt,
      code: d.category,
      sessionKey: d.sessionKey,
      ...(d.requestId !== undefined ? { requestId: d.requestId } : {}),
      ...(d.eventId !== undefined ? { eventId: d.eventId } : {}),
      from: { sessionKey: d.sessionKey },
      rules: d.ruleId ? [d.ruleId] : [],
      destinations,
      wentToNobody: isRequest ? false : d.status === 'failed',
    });
  }

  /** Live emission hook for direct wait-free `WaitNotice`s (fallback when not already in `io_item_outcomes`). */
  emitFromWaitNotice(notice: WaitNotice, principal: string): void {
    if (this.listeners.size === 0) return;
    if (notice.eventId && this.q.hasOutcomeEventId.get(notice.eventId)) return;
    const isTell = notice.block.event === 'notice' && notice.block.code === 'tell';
    const sessionKey = notice.child || (notice.block.event === 'notice' ? notice.block.target : undefined) || undefined;
    const summary =
      notice.block.event === 'notice'
        ? cleanSummary(notice.block.text)
        : notice.block.event === 'turn.completed'
          ? cleanSummary(notice.block.lastText ?? notice.block.error?.message ?? `Turn ${notice.block.status}`)
          : notice.block.event === 'agent.needs_you'
            ? cleanSummary(notice.block.lastText ?? notice.block.state)
            : undefined;
    this.emit({
      id: `wn:${notice.wait ?? ''}:${notice.eventId}`,
      kind: isTell ? 'tell' : 'notice',
      at: notice.at,
      code: notice.block.event === 'notice' ? notice.block.code : notice.block.event,
      ...(sessionKey ? { sessionKey } : {}),
      eventId: notice.eventId,
      ...(summary !== undefined ? { summary } : {}),
      from: { ...(sessionKey ? { sessionKey } : {}) },
      rules: notice.wait ? [`wait:${notice.wait}`] : [],
      destinations: [{ kind: 'inbox', principal, outcome: 'delivered', seq: notice.seq }],
      wentToNobody: false,
      ...(notice.block.event === 'notice' && notice.block.letterKind !== undefined ? { letterKind: notice.block.letterKind } : {}),
    });
  }

  /**
   * Composed paginated query for owners and hosts (`items.list`, `KernelContext.items.list`, `aio items`; a session caller goes through `listOfSession`, RF-23).
   */
  list(
    origin: Origin,
    query: ItemsListQuery = {},
  ): { ok: true; value: ItemsListAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> } {
    const auth = this.d.authorize(origin);
    if (!auth.ok) return auth;
    return this.query(query, true);
  }

  /**
   * The items of one session, for that session's own agent (`items.list` in session scope, RF-23):
   * the same query with `sessionKey` fixed to it, so only items it sent, received or is the subject
   * of; the caller has proved it is that session (`Gateway.handleSessionRpc`).
   */
  listOfSession(
    sessionKey: string,
    query: ItemsListQuery = {},
  ): { ok: true; value: ItemsListAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> } {
    if (query.personalInbox || query.originalId?.startsWith('in:')) {
      return { ok: false, code: 'forbidden', message: 'inbound originals and personal inbox require owner access' };
    }
    return this.query({ ...query, sessionKey }, false);
  }

  // The stores keep an immutable body per id. Avoid reloading and re-redacting
  // an entire message per page. Cache one in-flight read, never the access decision.
  private reading?: { id: string; at: number; cursor?: number; version?: string; text: string };
  private readingExpiry?: NodeJS.Timeout;

  private originalPage(item: IoItemRecord, start: number): boolean {
    const { id, at } = item;
    const source = this.sourceCursors.get(item);
    const cursor = source?.cursor;
    const version = source?.version;
    let text: string;
    if (start && this.reading?.id === id && this.reading.at === at && this.reading.cursor === cursor && this.reading.version === version) {
      item.hasBody = true;
      text = this.reading.text;
    } else if (id.startsWith('in:')) {
      if (!source) return true;
      const original = this.originals?.get(item.inputId!, source.cursor, source.pinned);
      if (original === undefined) return true;
      item.hasBody = true;
      text = original;
    } else {
      const sent = id.startsWith('li:sent_');
      // Read as bytes so SQLite TEXT containing U+0000 survives the JS binding.
      const row = (sent
        ? this.d.recordsDb.prepare('SELECT CAST(sent_body AS BLOB) AS body FROM io_item_outcomes WHERE id = ?').get(id)
        : this.d.listenDb.prepare('SELECT CAST(body AS BLOB) AS body FROM listen_items WHERE id = ?').get(id.slice(3))
      ) as { body: Uint8Array | null } | undefined;
      if (!row?.body) return false;
      const raw = Buffer.from(row.body.buffer, row.body.byteOffset, row.body.byteLength).toString('utf8');
      // A credential can straddle a page. Sent copies were already redacted at write time.
      text = sent ? raw : redactLine(raw);
    }
    if (start > text.length || splitsPair(text, start)) return false;
    let end = Math.min(start + ORIGINAL_PAGE_CHARS, text.length);
    if (splitsPair(text, end)) end--;
    item.body = text.slice(start, end);
    if (end < text.length) {
      item.bodyNext = end;
      this.reading = { id, at, cursor, version, text };
      clearTimeout(this.readingExpiry);
      this.readingExpiry = setTimeout(() => { this.reading = undefined; }, 30_000).unref();
    } else if (this.reading?.id === id) {
      clearTimeout(this.readingExpiry);
      this.reading = undefined;
    }
    return true;
  }

  private query(
    query: ItemsListQuery,
    owner: boolean,
  ): { ok: true; value: ItemsListAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> } {
    const { topic } = query;
    if (topic !== undefined && (typeof topic !== 'string' || topic.length > TELL_TOPIC_MAX || !TELL_TOPIC_PATTERN.test(topic))) {
      return { ok: false, code: 'bad_request', message: `topic must be a nonblank single-line id of at most ${TELL_TOPIC_MAX} characters` };
    }
    const limit = query.limit ?? ITEMS_LIMIT_DEFAULT;
    if (!Number.isInteger(limit) || limit < 1 || limit > ITEMS_LIMIT_MAX) {
      return { ok: false, code: 'bad_request', message: `limit must be an integer between 1 and ${ITEMS_LIMIT_MAX}` };
    }
    if (query.since !== undefined && (!Number.isInteger(query.since) || query.since < 0)) {
      return { ok: false, code: 'bad_request', message: 'since must be a non-negative integer timestamp' };
    }
    if (query.until !== undefined && (!Number.isInteger(query.until) || query.until < 0)) {
      return { ok: false, code: 'bad_request', message: 'until must be a non-negative integer timestamp' };
    }

    let cursor: Cursor | undefined;
    if (query.cursor !== undefined) {
      cursor = decodeCursor(query.cursor);
      if (!cursor) {
        return { ok: false, code: 'bad_request', message: 'invalid cursor' };
      }
    }

    const kindSet = new Set<IoItemKind>();
    if (query.kind !== undefined) {
      if (!VALID_KINDS.has(query.kind)) {
        return { ok: false, code: 'bad_request', message: `unknown kind ${JSON.stringify(query.kind)}` };
      }
      kindSet.add(query.kind);
    }
    if (query.kinds !== undefined) {
      for (const k of query.kinds) {
        if (!VALID_KINDS.has(k)) {
          return { ok: false, code: 'bad_request', message: `unknown kind ${JSON.stringify(k)}` };
        }
        kindSet.add(k);
      }
    }
    if (query.letterKind !== undefined && !VALID_LETTER_KINDS.has(query.letterKind)) {
      return { ok: false, code: 'bad_request', message: `unknown letterKind ${JSON.stringify(query.letterKind)} (valid: ${LETTER_KINDS.join(', ')})` };
    }
    const letterKind = query.letterKind;
    // A letter of a kind is a `tell` to the owner: kept as an outcome, or (before outcomes) a feed row.
    const wantKind = (k: IoItemKind): boolean =>
      (letterKind === undefined || k === 'tell') && (kindSet.size === 0 || kindSet.has(k));

    const since = query.since ?? 0;
    const until = query.until ?? Number.MAX_SAFE_INTEGER;
    const effectiveCursor = cursor && cursor.at <= until ? cursor : undefined;
    const chunkSize = Math.min(Math.max(limit * 2, 64), 250);

    const streams: SourceStream[] = [];
    const original = query.originalId;
    if (query.bodyOffset !== undefined && (!original || !Number.isSafeInteger(query.bodyOffset) || query.bodyOffset < 0)) {
      return { ok: false, code: 'bad_request', message: 'bodyOffset requires originalId and a non-negative integer' };
    }
    const askId = query.askId;
    // listOfSession pins the session filter. Owner filters never change the reader.
    const reader = owner ? undefined : query.sessionKey;
    const wantReceipt = letterKind === undefined && (wantKind('tell') || wantKind('ask') || wantKind('notice'));
    if (query.personalInbox && (askId !== undefined || (original !== undefined && (typeof original !== 'string' || !original.startsWith('in:'))))) {
      return { ok: false, code: 'bad_request', message: 'personalInbox selects inbound items only' };
    }
    if (askId !== undefined) {
      if (typeof askId !== 'string' || !/^ask_(?:[0-9a-f]{12}|[0-9a-f]{32})$/.test(askId) || original !== undefined) {
        return { ok: false, code: 'bad_request', message: 'askId takes one ask_ id, separately from originalId' };
      }
      if (wantReceipt) streams.push(this.createListenItemsStream(since, until, effectiveCursor, chunkSize, reader, query));
      if (wantKind('notice') || wantKind('ask')) streams.push(this.createOutcomesStream(since, until, effectiveCursor, chunkSize, query));
    } else if (original !== undefined) {
      if (typeof original !== 'string' || !/^(?:li|in):[a-zA-Z0-9_.:-]{1,125}$/.test(original)) {
        return { ok: false, code: 'bad_request', message: 'originalId must be a li: or in: id from items.list' };
      }
      // Use the same projection and scope checks as the list. Do not call listen.next or
      // readItem: looking at the source of a receipt must never claim a recipient's work.
      if (original.startsWith('in:')) {
        streams.push(this.createExplainStream(since, until, effectiveCursor, chunkSize, owner, query));
      } else if (wantReceipt) {
        if (original.startsWith('li:sent_')) {
          streams.push(this.createOutcomesStream(since, until, effectiveCursor, chunkSize, query));
        } else {
          streams.push(this.createListenItemsStream(since, until, effectiveCursor, chunkSize, reader, query, original.slice(3)));
        }
      }
    } else if (query.personalInbox) {
      streams.push(this.createExplainStream(since, until, effectiveCursor, chunkSize, owner, query));
    } else {
      if (wantKind('channel_message') || wantKind('webhook')) {
        streams.push(this.createExplainStream(since, until, effectiveCursor, chunkSize, owner, query));
      }
      if (wantReceipt) {
        streams.push(this.createListenItemsStream(since, until, effectiveCursor, chunkSize, reader, query));
      }
      if (topic === undefined && wantKind('timer')) {
        streams.push(this.createListenTimersStream(since, until, effectiveCursor, chunkSize));
      }
      if (topic === undefined && wantKind('request')) {
        streams.push(this.createRequestsStream(since, until, effectiveCursor, chunkSize));
      }
      if (topic === undefined && wantKind('reminder')) {
        streams.push(this.createRemindersStream(since, until, effectiveCursor, chunkSize));
      }
      if (wantKind('notice') || wantKind('ask') || wantKind('tell') || wantKind('timer') || wantKind('read')) {
        streams.push(this.createOutcomesStream(since, until, effectiveCursor, chunkSize, query));
      }
      if (topic === undefined && (wantKind('notice') || wantKind('tell'))) {
        streams.push(this.createWaitNoticesFallbackStream(since, until, effectiveCursor, chunkSize));
      }
    }

    const results: IoItemRecord[] = [];
    const seenIds = new Set<string>();

    while (results.length < limit + 1) {
      // Refill any empty non-exhausted streams (looping past all-filtered chunks) so global merge order is exact.
      let bestIdx = -1;
      for (let i = 0; i < streams.length; i++) {
        const s = streams[i]!;
        while (s.buffer.length === 0 && !s.exhausted) {
          s.nextChunk();
        }
        const head = s.buffer[0];
        if (!head) continue;
        if (bestIdx === -1 || compareDesc(head, streams[bestIdx]!.buffer[0]!) < 0) {
          bestIdx = i;
        }
      }
      if (bestIdx === -1) break;

      const candidate = streams[bestIdx]!.buffer.shift()!;
      if (cursor && compareDesc(candidate, cursor) <= 0) continue;
      if (candidate.at < since || candidate.at > until) continue;
      if (topic !== undefined && candidate.topic !== topic) continue;
      if (seenIds.has(candidate.id)) continue;
      seenIds.add(candidate.id);

      if (!wantKind(candidate.kind)) continue;
      if (query.nobody === true && !candidate.wentToNobody) continue;
      if (query.nobody === false && candidate.wentToNobody) continue;
      if (letterKind !== undefined && candidate.letterKind !== letterKind) continue;
      if (query.sessionKey !== undefined && !matchesSessionFilter(candidate, query.sessionKey)) continue;
      if (query.addressee !== undefined && !matchesAddressee(candidate, query.addressee)) continue;

      // Every page passes the same scope, kind, time and recipient checks.
      if (original && candidate.id === original && (candidate.hasBody || this.sourceCursors.has(candidate)) &&
          !this.originalPage(candidate, query.bodyOffset ?? 0)) {
        return { ok: false, code: 'bad_request', message: 'bodyOffset is not a valid position in this message' };
      }
      results.push(candidate);
    }

    const hasMore = results.length > limit;
    const items = hasMore ? results.slice(0, limit) : results;
    const last = items[items.length - 1];
    const nextCursor = hasMore && last ? encodeCursor({ at: last.at, id: last.id }) : undefined;

    return {
      ok: true,
      value: {
        items,
        ...(nextCursor !== undefined ? { nextCursor } : {}),
        hasMore,
      },
    };
  }

  // ---- Per-source chunked streams -----------------------------------------

  private createExplainStream(
    since: number, until: number, initialCursor: Cursor | undefined, chunkSize: number,
    owner: boolean, { personalInbox: personal, originalId, topic }: ItemsListQuery,
  ): SourceStream {
    const inputId = originalId?.slice(3);
    if (!hasTable(this.d.routerDb, 'router_explain')) {
      return { name: 'explain', exhausted: true, buffer: [], nextChunk: () => {} };
    }
    let curAt = initialCursor ? Math.min(until, initialCursor.at) : until;
    let { curRawId, strictBefore } = prefixedStreamBoundary(initialCursor, 'in:');
    const stmt = this.d.routerDb.prepare(`
      SELECT input_id, at, json ${owner ? ', routing, routing_cursor' : ''}
      FROM router_explain
      WHERE ${personal ? 'personal = 1 AND' : ''} ${inputId ? 'input_id = ? AND' : ''}
        ${topic !== undefined ? `${INBOUND_TOPIC} = ? AND` : ''}
        at >= ? AND at <= ? AND (at < ? OR (? = 0 OR (? = 2 AND input_id < ?)))
      ORDER BY at DESC, input_id DESC
      LIMIT ?
    `);

    const stream: SourceStream = {
      name: 'explain',
      exhausted: false,
      buffer: [],
      nextChunk: () => {
        const mode = curRawId !== undefined ? 2 : strictBefore ? 1 : 0;
        const rows = stmt.all(
          ...(inputId ? [inputId] : []),
          ...(topic !== undefined ? [topic] : []),
          since, curAt, curAt, mode, mode, curRawId ?? '', chunkSize,
        ) as unknown as RawExplainRow[];
        if (rows.length < chunkSize) stream.exhausted = true;
        for (const row of rows) {
          const parsed = storedExplanation(row.json);
          if (!parsed) continue;
          const item = explanationToIoItem({ ...parsed, inputId: row.input_id, at: row.at });
          if (owner) this.enrichInbound(item, row, !!inputId);
          stream.buffer.push(item);
        }
        const last = rows[rows.length - 1];
        if (last) {
          curAt = last.at;
          curRawId = last.input_id;
          strictBefore = false;
        }
      },
    };
    return stream;
  }

  private createListenItemsStream(
    since: number, until: number, initialCursor: Cursor | undefined, chunkSize: number,
    reader: string | undefined, { askId, topic }: ItemsListQuery, lookup?: string | readonly string[],
  ): SourceStream {
    const original = typeof lookup === 'string';
    if (!hasTable(this.d.listenDb, 'listen_items')) {
      return { name: 'listen_items', exhausted: true, buffer: [], nextChunk: () => {} };
    }
    let curAt = initialCursor ? Math.min(until, initialCursor.at) : until;
    let { curRawId, strictBefore } = prefixedStreamBoundary(initialCursor, 'li:');
    const stmt = this.d.listenDb.prepare(`
      SELECT id, target, kind, from_id, meta_json, summary, body IS NOT NULL AS has_body, child, event, request_id, created_at, delivered_at, state, topic, urgent, delivery_mode
      FROM listen_items
      WHERE ${original ? 'id = ? AND' : lookup ? 'id IN (SELECT value FROM json_each(?)) AND' : askId ? 'request_id = ? AND' : ''}
        ${topic !== undefined ? 'topic = ? AND' : ''}
        (kind IN ('tell', 'ask') OR (kind = 'session' AND request_id IS NOT NULL AND event IS NOT NULL)) AND created_at >= ? AND (
        (? = 0 AND created_at <= ?)
        OR (? = 1 AND created_at < ?)
        OR (? = 2 AND (created_at < ? OR (created_at = ? AND id < ?)))
      )
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `);

    const stream: SourceStream = {
      name: 'listen_items',
      exhausted: false,
      buffer: [],
      nextChunk: () => {
        const mode = curRawId !== undefined ? 2 : strictBefore ? 1 : 0;
        const rows = stmt.all(
          ...(original ? [lookup] : lookup ? [JSON.stringify(lookup)] : askId ? [askId] : []),
          ...(topic !== undefined ? [topic] : []),
          since,
          mode,
          curAt,
          mode,
          curAt,
          mode,
          curAt,
          curAt,
          curRawId ?? '',
          chunkSize,
        ) as unknown as RawListenItemRow[];
        if (rows.length < chunkSize) stream.exhausted = true;
        for (const r of rows) {
          const outcome: Extract<IoItemDestination, { kind: 'agent' }>['outcome'] =
            r.state === 'delivered' ? 'delivered' : r.state === 'pending' ? 'queued' : 'dropped';
          const wentToNobody = r.state === 'dropped';
          // A local session may literally be named like a linked peer. A displayed address conveys no
          // access to that peer's originals. On old rows only an unqualified local session is identifiable.
          const { localSender, historical } = r.meta_json
            ? safeJson<{ localSender?: boolean; historical?: boolean }>(r.meta_json, {}) : {};
          const fromSession = localSender === true || (localSender === undefined && !r.from_id.includes('@') && r.from_id.startsWith('s:'))
            ? r.from_id : undefined;
          stream.buffer.push({
            id: `li:${r.id}`,
            ...(r.kind === 'ask' && this.d.awaitingAgentReply?.(r.id, reader) ? { awaitingAgentReply: true as const } : {}),
            kind: r.kind === 'ask' ? 'ask' : r.kind === 'session' ? 'notice' : 'tell',
            ...(r.request_id && r.kind !== 'tell' ? { requestId: r.request_id } : {}),
            ...(r.topic !== null ? { topic: r.topic } : {}),
            ...(r.urgent !== null ? { urgent: r.urgent === 1 } : {}),
            at: r.created_at,
            code: r.kind === 'session' ? 'answer' : historical && r.kind === 'ask' ? 'ask_closed' : r.kind,
            sessionKey: r.target,
            ...(r.summary ? { summary: cleanSummary(r.summary) } : {}),
            ...(r.has_body ? { hasBody: true } : {}),
            from: {
              ...(fromSession ? { sessionKey: fromSession } : {}),
              sender: r.from_id,
            },
            rules: [r.kind === 'session' ? 'reach:answer' : `reach:${r.kind}`],
            destinations: [
              {
                kind: 'agent',
                sessionKey: r.target,
                // No evidence of the delivery method on old rows, or on an interactive item still waiting.
                ...(r.delivery_mode && !wentToNobody ? { mode: r.delivery_mode } : {}),
                outcome,
              },
              ...(wentToNobody ? [{ kind: 'nobody' as const, reason: 'dropped' }] : []),
            ],
            wentToNobody,
          });
        }
        const last = rows[rows.length - 1];
        if (last) {
          curAt = last.created_at;
          curRawId = last.id;
          strictBefore = false;
        }
      },
    };
    return stream;
  }

  private createListenTimersStream(since: number, until: number, initialCursor: Cursor | undefined, chunkSize: number): SourceStream {
    if (!hasTable(this.d.listenDb, 'listen_timers')) {
      return { name: 'listen_timers', exhausted: true, buffer: [], nextChunk: () => {} };
    }
    let curAt = initialCursor ? Math.min(until, initialCursor.at) : until;
    let { curRawId, strictBefore } = prefixedStreamBoundary(initialCursor, 'lt:');
    const stmt = this.d.listenDb.prepare(`
      SELECT id, target, note, state, created_at, fired_at, delivered_at, delivery_error, made_by,
        (SELECT delivery_mode FROM listen_items WHERE timer_id = listen_timers.id ORDER BY seq DESC LIMIT 1) AS delivery_mode
      FROM listen_timers
      WHERE state IN ('fired', 'dropped') AND fired_at IS NOT NULL AND fired_at >= ? AND (
        (? = 0 AND fired_at <= ?)
        OR (? = 1 AND fired_at < ?)
        OR (? = 2 AND (fired_at < ? OR (fired_at = ? AND id < ?)))
      )
      ORDER BY fired_at DESC, id DESC
      LIMIT ?
    `);

    const stream: SourceStream = {
      name: 'listen_timers',
      exhausted: false,
      buffer: [],
      nextChunk: () => {
        const mode = curRawId !== undefined ? 2 : strictBefore ? 1 : 0;
        const rows = stmt.all(
          since,
          mode,
          curAt,
          mode,
          curAt,
          mode,
          curAt,
          curAt,
          curRawId ?? '',
          chunkSize,
        ) as unknown as RawListenTimerRow[];
        if (rows.length < chunkSize) stream.exhausted = true;
        for (const r of rows) {
          const dropped = r.state === 'dropped';
          const outcome: Extract<IoItemDestination, { kind: 'agent' }>['outcome'] = dropped
            ? 'dropped'
            : r.delivered_at !== null || r.delivery_mode === 'pull'
              ? 'delivered'
              : 'queued';
          const fromSession = r.made_by.startsWith('session:') ? r.made_by.slice('session:'.length) : undefined;
          stream.buffer.push({
            id: `lt:${r.id}`,
            kind: 'timer',
            at: r.fired_at,
            code: 'timer.fired',
            sessionKey: r.target,
            ...(r.note ? { summary: cleanSummary(r.note) } : {}),
            from: {
              timerId: r.id,
              ...(fromSession ? { sessionKey: fromSession } : { principal: r.made_by }),
              sourceKind: 'timer',
            },
            rules: [`timer:${r.id}`],
            destinations: [
              {
                kind: 'agent',
                sessionKey: r.target,
                ...(r.delivery_mode && !dropped ? { mode: r.delivery_mode } : {}),
                outcome,
                ...(cleanReason(r.delivery_error) !== undefined ? { reason: cleanReason(r.delivery_error)! } : {}),
              },
              ...(dropped ? [{ kind: 'nobody' as const, reason: cleanReason(r.delivery_error) ?? 'dropped' }] : []),
            ],
            wentToNobody: dropped,
          });
        }
        const last = rows[rows.length - 1];
        if (last) {
          curAt = last.fired_at;
          curRawId = last.id;
          strictBefore = false;
        }
      },
    };
    return stream;
  }

  private createRequestsStream(since: number, until: number, initialCursor: Cursor | undefined, chunkSize: number): SourceStream {
    if (!hasTable(this.d.recordsDb, 'request_wait_state')) {
      return { name: 'requests', exhausted: true, buffer: [], nextChunk: () => {} };
    }
    let curAt = initialCursor ? Math.min(until, initialCursor.at) : until;
    const reqBound = prefixedStreamBoundary(initialCursor, 'req:');
    let curCompositeId: string | undefined = reqBound.curRawId;
    let strictBefore = reqBound.strictBefore;
    const stmt = this.d.recordsDb.prepare(`
      SELECT session_key, turn_key, request_id, state, opened_at, agent_session_key, appointment_id,
             request_kind, request_title, executed_steps_json, settled_reason
      FROM request_wait_state
      WHERE opened_at >= ? AND (
        (? = 0 AND opened_at <= ?)
        OR (? = 1 AND opened_at < ?)
        OR (? = 2 AND (opened_at < ? OR (opened_at = ? AND (session_key || ':' || turn_key || ':' || request_id) < ?)))
      )
      ORDER BY opened_at DESC, (session_key || ':' || turn_key || ':' || request_id) DESC
      LIMIT ?
    `);
    const hasDeliveries = hasTable(this.d.recordsDb, 'feed_deliveries');
    const delStmt = hasDeliveries
      ? this.d.recordsDb.prepare(`
          SELECT id, item_key, kind, category, session_key, request_id, notice_seq, event_id,
                 rule_id, target, channel, account, conversation_id, status, sent_at, error, meta_json
          FROM feed_deliveries
          WHERE kind = 'request' AND session_key = ? AND request_id = ?
          ORDER BY sent_at ASC
        `)
      : undefined;
    const hasListenItems = hasTable(this.d.listenDb, 'listen_items');
    const liStmt = hasListenItems
      ? this.d.listenDb.prepare(`
          SELECT id, target, kind, from_id, summary, child, event, request_id, created_at, delivered_at, state, meta_json
          FROM listen_items
          WHERE kind = 'request' AND request_id = ?
          ORDER BY created_at ASC
        `)
      : undefined;
    let reqStmt: StatementSync | undefined;
    if (this.d.logDb !== undefined && hasTable(this.d.logDb, 'session_requests')) {
      try {
        reqStmt = this.d.logDb.prepare(`
          SELECT title, secret
          FROM session_requests
          WHERE session_key = ? AND request_id = ?
          ORDER BY latest_seq DESC
          LIMIT 1
        `);
      } catch {
        reqStmt = undefined;
      }
    }

    const stream: SourceStream = {
      name: 'requests',
      exhausted: false,
      buffer: [],
      nextChunk: () => {
        const mode = curCompositeId !== undefined ? 2 : strictBefore ? 1 : 0;
        const rows = stmt.all(
          since,
          mode,
          curAt,
          mode,
          curAt,
          mode,
          curAt,
          curAt,
          curCompositeId ?? '',
          chunkSize,
        ) as unknown as RawRequestWaitRow[];
        if (rows.length < chunkSize) stream.exhausted = true;
        for (const r of rows) {
          const rules: string[] = [];
          const dests: IoItemDestination[] = [{ kind: 'inbox', outcome: 'delivered' }];
          if (r.appointment_id) rules.push(`appointment:${r.appointment_id}`);
          const executedSteps = safeJson<unknown[]>(r.executed_steps_json, []);
          for (const st of executedSteps) {
            const ruleId = extractRuleIdFromExecutedStep(st);
            if (ruleId && !rules.includes(ruleId)) {
              rules.push(ruleId);
            }
          }
          if (r.agent_session_key) {
            dests.push({
              kind: 'agent',
              sessionKey: r.agent_session_key,
              mode: 'answer',
              outcome: r.state === 'answered_by_agent' ? 'delivered' : 'queued',
            });
          }
          if (delStmt) {
            const dels = delStmt.all(r.session_key, r.request_id) as unknown as RawFeedDeliveryRow[];
            for (const d of dels) {
              if (isReminderDeliveryRow(d)) continue;
              if (d.rule_id && !rules.includes(d.rule_id)) rules.push(d.rule_id);
              dests.push({
                kind: 'channel',
                channel: d.channel,
                account: d.account,
                conversationId: d.conversation_id,
                target: d.target,
                outcome: mapFeedStatus(d.status),
                deliveryId: d.id,
                ...(cleanReason(d.error) !== undefined ? { reason: cleanReason(d.error)! } : {}),
              });
            }
          }
          if (liStmt) {
            const items = liStmt.all(r.request_id) as unknown as RawListenItemRow[];
            for (const li of items) {
              const meta = safeJson<{ standing?: string; delegationChain?: string[] }>(li.meta_json, {});
              // Scope listen_items to this asking session so same request_id on another session never leaks.
              const matchesAsking =
                li.child === r.session_key ||
                meta.delegationChain?.[0] === r.session_key ||
                (li.child === null && (!meta.delegationChain || meta.delegationChain.length === 0));
              if (!matchesAsking) continue;
              dests.push({
                kind: 'agent',
                sessionKey: li.target,
                mode: meta.standing === 'observe' ? 'observe' : 'answer',
                outcome: li.state === 'delivered' ? 'delivered' : li.state === 'pending' ? 'queued' : 'dropped',
              });
            }
          }
          const reqKind = r.request_kind ?? undefined;
          let reqTitle = r.request_title ?? undefined;
          if (reqStmt) {
            try {
              const sr = reqStmt.get(r.session_key, r.request_id) as { title?: string | null; secret?: number | null } | undefined;
              if (sr?.secret === 1) {
                reqTitle = '[redacted secret question]';
              } else if (!reqTitle && sr?.title) {
                reqTitle = sr.title;
              }
            } catch {
              // optional enrichment
            }
          }
          const { destinations, wentToNobody } = mergeDestinations([], dests);
          stream.buffer.push({
            id: `req:${r.session_key}:${r.turn_key}:${r.request_id}`,
            kind: 'request',
            at: r.opened_at,
            code: reqKind ?? 'approval',
            sessionKey: r.session_key,
            requestId: r.request_id,
            ...(reqTitle ? { summary: cleanSummary(reqTitle) } : {}),
            from: { sessionKey: r.session_key },
            rules: rules.length ? rules : ['default:request-lifecycle'],
            destinations,
            wentToNobody,
          });
        }
        const last = rows[rows.length - 1];
        if (last) {
          curAt = last.opened_at;
          curCompositeId = `${last.session_key}:${last.turn_key}:${last.request_id}`;
          strictBefore = false;
        }
      },
    };
    return stream;
  }

  private createRemindersStream(since: number, until: number, initialCursor: Cursor | undefined, chunkSize: number): SourceStream {
    if (!hasTable(this.d.recordsDb, 'feed_deliveries')) {
      return { name: 'reminders', exhausted: true, buffer: [], nextChunk: () => {} };
    }
    let curAt = initialCursor ? Math.min(until, initialCursor.at) : until;
    const remBound = prefixedStreamBoundary(initialCursor, 'rem:');
    let curItemKey: string | undefined = remBound.curRawId;
    let strictBefore = remBound.strictBefore;
    const groupStmt = this.d.recordsDb.prepare(`
      SELECT item_key, MIN(sent_at) AS at
      FROM feed_deliveries
      WHERE kind = 'request'
        AND item_key NOT LIKE 'burst:%'
        AND (item_key LIKE '%:rem:%' OR item_key LIKE '%:step:%' OR meta_json LIKE '%"stage":"reminder"%')
      GROUP BY item_key
      HAVING MIN(sent_at) >= ? AND (
        (? = 0 AND MIN(sent_at) <= ?)
        OR (? = 1 AND MIN(sent_at) < ?)
        OR (? = 2 AND (MIN(sent_at) < ? OR (MIN(sent_at) = ? AND item_key < ?)))
      )
      ORDER BY at DESC, item_key DESC
      LIMIT ?
    `);
    const rowsStmt = this.d.recordsDb.prepare(`
      SELECT id, item_key, kind, category, session_key, request_id, notice_seq, event_id,
             rule_id, target, channel, account, conversation_id, status, sent_at, error, meta_json
      FROM feed_deliveries
      WHERE item_key = ?
      ORDER BY sent_at ASC
    `);

    const stream: SourceStream = {
      name: 'reminders',
      exhausted: false,
      buffer: [],
      nextChunk: () => {
        const mode = curItemKey !== undefined ? 2 : strictBefore ? 1 : 0;
        const groups = groupStmt.all(
          since,
          mode,
          curAt,
          mode,
          curAt,
          mode,
          curAt,
          curAt,
          curItemKey ?? '',
          chunkSize,
        ) as unknown as { item_key: string; at: number }[];
        if (groups.length < chunkSize) stream.exhausted = true;
        for (const g of groups) {
          const dels = rowsStmt.all(g.item_key) as unknown as RawFeedDeliveryRow[];
          if (dels.length === 0) continue;
          const first = dels[0]!;
          const rules = dedupeStrings([], dels.map((d) => d.rule_id));
          const rawDests: IoItemDestination[] = dels.map((d) => ({
            kind: 'channel',
            channel: d.channel,
            account: d.account,
            conversationId: d.conversation_id,
            target: d.target,
            outcome: mapFeedStatus(d.status),
            deliveryId: d.id,
            ...(cleanReason(d.error) !== undefined ? { reason: cleanReason(d.error)! } : {}),
          }));
          const { destinations, wentToNobody } = mergeDestinations([], rawDests, 'delivery_failed');
          stream.buffer.push({
            id: `rem:${g.item_key}`,
            kind: 'reminder',
            at: g.at,
            code: first.category,
            sessionKey: first.session_key,
            ...(first.request_id ? { requestId: first.request_id } : {}),
            summary: first.request_id ? `Reminder for request ${first.request_id}` : `Reminder for ${first.session_key}`,
            from: { sessionKey: first.session_key },
            rules,
            destinations,
            wentToNobody,
          });
        }
        const last = groups[groups.length - 1];
        if (last) {
          curAt = last.at;
          curItemKey = last.item_key;
          strictBefore = false;
        }
      },
    };
    return stream;
  }

  private hydrateOutcomeRow(r: RawOutcomeRow): IoItemRecord {
    const from = safeJson<IoItemFrom>(r.from_json, {});
    let rules = safeJson<string[]>(r.rule_ids_json, []);
    let rawDests = safeJson<IoItemDestination[]>(r.destinations_json, []);
    const upstream = r.upstream_json ? safeJson<IoNoticeUpstream | undefined>(r.upstream_json, undefined) : undefined;

    // Live-enrich channel delivery receipts from `feed_deliveries` so status updates (`sent`/`closed`/`failed`) are fresh.
    if (r.event_id && this.q.noticeDeliveriesByEvent) {
      const dels = this.q.noticeDeliveriesByEvent.all(r.event_id) as unknown as RawFeedDeliveryRow[];
      if (dels.length > 0) {
        const extraRules = dels.map((d) => d.rule_id).filter(Boolean);
        rules = dedupeStrings(rules, extraRules);
        const extraDests: IoItemDestination[] = dels.map((d) => ({
          kind: 'channel',
          channel: d.channel,
          account: d.account,
          conversationId: d.conversation_id,
          target: d.target,
          outcome: mapFeedStatus(d.status),
          deliveryId: d.id,
          ...(cleanReason(d.error) !== undefined ? { reason: cleanReason(d.error)! } : {}),
        }));
        const matchedChannels = new Set(dels.map((d) => `${d.channel}\0${d.account}`));
        // Replace only matching synthetic channel placeholders (without deliveryId) with real durable receipts.
        const withoutMatchedPlaceholders = rawDests.filter(
          (d) => !(d.kind === 'channel' && d.deliveryId === undefined && matchedChannels.has(`${d.channel}\0${d.account}`)),
        );
        const merged = mergeDestinations(withoutMatchedPlaceholders, extraDests);
        rawDests = merged.destinations;
      }
    }

    const { destinations, wentToNobody } = mergeDestinations([], rawDests);
    const kind: IoItemKind = VALID_KINDS.has(r.kind) ? (r.kind as IoItemKind) : 'notice';
    const letterKind = letterKindOf(r.letter_kind);

    return {
      id: r.id,
      kind,
      at: r.at,
      ...(r.code ? { code: r.code } : {}),
      ...(r.session_key ? { sessionKey: r.session_key } : {}),
      ...(r.request_id ? { requestId: r.request_id } : {}),
      ...(r.event_id ? { eventId: r.event_id } : {}),
      ...(r.summary ? { summary: r.summary } : {}),
      ...(r.has_sent_body ? { hasBody: true } : {}),
      ...(r.sent_topic ? { topic: r.sent_topic } : {}),
      ...(r.sent_urgent != null ? { urgent: r.sent_urgent === 1 } : {}),
      from,
      rules,
      destinations,
      wentToNobody,
      ...(upstream !== undefined ? { upstream } : {}),
      ...(letterKind !== undefined ? { letterKind } : {}),
    };
  }

  private createOutcomesStream(
    since: number,
    until: number,
    initialCursor: Cursor | undefined,
    chunkSize: number,
    { sessionKey, letterKind, askId, originalId, topic }: ItemsListQuery,
  ): SourceStream {
    let curAt = initialCursor ? Math.min(until, initialCursor.at) : until;
    let curId: string | undefined = initialCursor?.id;
    const extraSql =
      (sessionKey !== undefined ? 'AND (session_key = ? OR from_json LIKE ? OR destinations_json LIKE ?)' : '') +
      (letterKind !== undefined ? ' AND letter_kind = ?' : '') +
      (askId !== undefined ? " AND request_id = ? AND (kind = 'ask' OR (kind = 'notice' AND code = 'answer'))" : '') +
      (originalId !== undefined ? ' AND id = ?' : '') +
      (topic !== undefined ? ' AND sent_topic = ?' : '');
    const stmt = this.d.recordsDb.prepare(`
      SELECT id, kind, at, code, session_key, request_id, event_id, summary,
             from_json, rule_ids_json, destinations_json, went_to_nobody, upstream_json, letter_kind,
             sent_body IS NOT NULL AS has_sent_body, sent_topic, sent_urgent
      FROM io_item_outcomes
      WHERE at >= ? ${extraSql} AND (
        (? = 0 AND at <= ?)
        OR (? = 1 AND (at < ? OR (at = ? AND id < ?)))
      )
      ORDER BY at DESC, id DESC
      LIMIT ?
    `);

    const stream: SourceStream = {
      name: 'outcomes',
      exhausted: false,
      buffer: [],
      nextChunk: () => {
        const mode = curId !== undefined ? 1 : 0;
        const params: (string | number)[] = [since];
        if (sessionKey !== undefined) {
          const likePattern = `%${sessionKey}%`;
          params.push(sessionKey, likePattern, likePattern);
        }
        if (letterKind !== undefined) params.push(letterKind);
        if (askId !== undefined) params.push(askId);
        if (originalId !== undefined) params.push(originalId);
        if (topic !== undefined) params.push(topic);
        params.push(mode, curAt, mode, curAt, curAt, curId ?? '', chunkSize);
        const rows = stmt.all(...params) as unknown as RawOutcomeRow[];
        if (rows.length < chunkSize) stream.exhausted = true;
        for (const row of rows) {
          stream.buffer.push(this.hydrateOutcomeRow(row));
        }
        const last = rows[rows.length - 1];
        if (last) {
          curAt = last.at;
          curId = last.id;
        }
      },
    };
    return stream;
  }

  private createWaitNoticesFallbackStream(since: number, until: number, initialCursor: Cursor | undefined, chunkSize: number): SourceStream {
    if (!hasTable(this.d.waitsDb, 'wait_notices')) {
      return { name: 'wait_notices', exhausted: true, buffer: [], nextChunk: () => {} };
    }
    let curAt = initialCursor ? Math.min(until, initialCursor.at) : until;
    const wnBound = prefixedStreamBoundary(initialCursor, 'wn:');
    let curGroupKey: string | undefined = wnBound.curRawId;
    let strictBefore = wnBound.strictBefore;
    const stmt = this.d.waitsDb.prepare(`
      SELECT
        (IFNULL(wait_id, '') || ':' || event_id) AS group_key,
        MIN(at) AS at,
        MIN(seq) AS min_seq,
        wait_id,
        source,
        event_id,
        child,
        event,
        block,
        GROUP_CONCAT(principal || '=' || seq, CHAR(31)) AS principals
      FROM wait_notices
      GROUP BY IFNULL(wait_id, ''), event_id
      HAVING MIN(at) >= ? AND (
        (? = 0 AND MIN(at) <= ?)
        OR (? = 1 AND MIN(at) < ?)
        OR (? = 2 AND (MIN(at) < ? OR (MIN(at) = ? AND (IFNULL(wait_id, '') || ':' || event_id) < ?)))
      )
      ORDER BY at DESC, group_key DESC
      LIMIT ?
    `);

    const stream: SourceStream = {
      name: 'wait_notices',
      exhausted: false,
      buffer: [],
      nextChunk: () => {
        const mode = curGroupKey !== undefined ? 2 : strictBefore ? 1 : 0;
        const rows = stmt.all(
          since,
          mode,
          curAt,
          mode,
          curAt,
          mode,
          curAt,
          curAt,
          curGroupKey ?? '',
          chunkSize,
        ) as unknown as RawWaitNoticeGroupRow[];
        if (rows.length < chunkSize) stream.exhausted = true;
        for (const r of rows) {
          // Deduplicate against `io_item_outcomes`: if an outcome row already recorded this event, skip fallback.
          if (r.event_id && this.q.hasOutcomeEventId.get(r.event_id)) continue;
          const block = safeJson<Record<string, unknown>>(r.block, {});
          const code = typeof block.code === 'string' ? block.code : r.event;
          const isTell = block.event === 'notice' && block.code === 'tell';
          const letterKind = block.event === 'notice' ? letterKindOf(block.letterKind) : undefined;
          const sessionKey = r.child || (typeof block.target === 'string' && block.target !== 'owner' ? block.target : undefined);
          const summary =
            typeof block.text === 'string'
              ? cleanSummary(block.text)
              : typeof block.lastText === 'string'
                ? cleanSummary(block.lastText)
                : typeof block.state === 'string'
                  ? cleanSummary(block.state)
                  : undefined;
          const dests: IoItemDestination[] = [];
          for (const pair of (r.principals ?? '').split('\x1f')) {
            const eq = pair.lastIndexOf('=');
            if (eq <= 0) continue;
            const principal = pair.slice(0, eq);
            const seq = Number(pair.slice(eq + 1));
            dests.push({
              kind: 'inbox',
              principal,
              outcome: 'delivered',
              ...(Number.isInteger(seq) ? { seq } : {}),
            });
          }
          if (dests.length === 0) {
            dests.push({ kind: 'inbox', outcome: 'delivered', seq: r.min_seq });
          }
          const rules: string[] = [];
          if (r.wait_id) rules.push(`wait:${r.wait_id}`);

          // Enrich with channel deliveries for this eventId when present.
          if (r.event_id && this.q.noticeDeliveriesByEvent) {
            const dels = this.q.noticeDeliveriesByEvent.all(r.event_id) as unknown as RawFeedDeliveryRow[];
            for (const d of dels) {
              if (d.rule_id && !rules.includes(d.rule_id)) rules.push(d.rule_id);
              dests.push({
                kind: 'channel',
                channel: d.channel,
                account: d.account,
                conversationId: d.conversation_id,
                target: d.target,
                outcome: mapFeedStatus(d.status),
                deliveryId: d.id,
                ...(cleanReason(d.error) !== undefined ? { reason: cleanReason(d.error)! } : {}),
              });
            }
          }

          const { destinations, wentToNobody } = mergeDestinations([], dests);
          stream.buffer.push({
            id: `wn:${r.group_key}`,
            kind: isTell ? 'tell' : 'notice',
            at: r.at,
            ...(code ? { code } : {}),
            ...(sessionKey ? { sessionKey } : {}),
            eventId: r.event_id,
            ...(summary !== undefined ? { summary } : {}),
            from: { ...(sessionKey ? { sessionKey } : {}) },
            rules,
            destinations,
            wentToNobody,
            ...(letterKind !== undefined ? { letterKind } : {}),
          });
        }
        const last = rows[rows.length - 1];
        if (last) {
          curAt = last.at;
          curGroupKey = last.group_key;
          strictBefore = false;
        }
      },
    };
    return stream;
  }
}
