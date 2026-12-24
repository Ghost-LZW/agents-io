import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { restoreEach, type BackendAccess, type ClientKeyBounds, type ClientKeyScope, type ExternalSender, type InboundEnvelope, type InputCause, type InputVerifyResult, type LoopGuardTrip, type Origin, type ReplyRoute, type RestoreLog, type SessionLaunch, type TurnProvenance, type VerifiedInput } from '@agents-io/protocol';
import { channelRefOf, type DeliveryRecord, type InFlightDelivery, type OutboxStore } from '@agents-io/session';
import type { OpReceipt, OpStore } from './client-ops.js';

/*
 * Daemon-side records next to the session log (same SQLite file when the log is
 * SQLite): who sent each channel message as the channel reported it (for
 * `input.verify`), settled and in-flight deliveries (outbox idempotency across
 * restarts; an in-flight row is written before the adapter is called),
 * which agent each session belongs to, how a session is launched (decision 7:
 * its cwd and env, kept in this 0600 database like the transcripts), and what client
 * frames with an op id answered (`client_ops`, feature `client.opId`).
 */

const DAY = 86_400_000;

/**
 * One settled delivery (`daemon_outbound`): which session and turn made it, and — for a
 * message a turn delivered with a platform id — the outbound index that recognises the
 * message when a channel brings it back (agent-messaging §4.3.3), and `explain` of a
 * side effect by its operationId (INVARIANTS EX-2).
 */
export interface OutboundRecord {
  operationId: string;
  channel: string;
  providerMessageId?: string;
  /** Every platform message of the send when it was split (split text, images, files): each is a key of the index. */
  providerMessageIds?: string[];
  sessionKey: string;
  turnId?: string;
  /** The agent of the session (when it has one). */
  agent?: string;
  route: ReplyRoute;
  result: DeliveryRecord['status'];
  replyCheck?: DeliveryRecord['replyCheck'];
  /** A delivery no turn made that answers inputs (a system reply): which. */
  inputIds?: string[];
  /** The turn's provenance when it settled: its chain and flags, carried into a recovered input's cause. */
  provenance?: Pick<TurnProvenance, 'external' | 'watched' | 'group' | 'cause'>;
  /** A send by a client of the external MCP endpoint (no turn made it): who. */
  external?: ExternalSender;
  /** A `deliver` (or final `deliver.update`) made with a backend's key: which backend (PB-2). */
  backend?: string;
  at: number;
}

/** One agent-originated input as admitted (`daemon_causes`): where it went and its chain (`explain --chain`). */
export interface CauseRecord {
  inputId: string;
  sessionKey: string;
  principal: string | null;
  cause: InputCause;
  loopGuard?: LoopGuardTrip;
  at: number;
}

/** What `input.verify` answers for one channel message (protocol `VerifiedInput`). Never a guess. */
export type { VerifiedInput };

/** `input.verify` answer (protocol `InputVerifyResult`). */
export type VerifyResult = InputVerifyResult;

export class DaemonRecords implements OutboxStore, OpStore {
  readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private q: Record<
    | 'inPut' | 'inGet' | 'inConversation' | 'inConv' | 'inPrune' | 'outGet' | 'outPut' | 'outPrune' | 'flyPut' | 'flyGet' | 'flyAll' | 'flyDel' | 'agentGet' | 'agentAll' | 'agentPut' | 'agentDel' | 'launchGet' | 'launchAll' | 'launchPut' | 'launchKeys' | 'agentKeys'
    | 'flagGet' | 'flagAll' | 'flagPut' | 'flagDel' | 'flagRange'
    | 'obPut' | 'obByOp' | 'obByMsg' | 'obAnyMsg' | 'obAnyPart' | 'obBackendMsg' | 'obBackendPart' | 'obPrune' | 'obPartPut' | 'obByPart' | 'obPartPrune' | 'causePut' | 'causeGet' | 'causeAll' | 'causePrune'
    | 'opGet' | 'opPut' | 'opDelPrincipal'
    | 'bkAll' | 'bkPut' | 'bkDel' | 'bkaPut' | 'bkaDel' | 'bkaDelAll'
    | 'ckAll' | 'ckPut' | 'ckDel',
    StatementSync
  >;
  private memo: {
    agents: Map<string, string>;
    launches: Map<string, SessionLaunch>;
    flags: Map<string, string>;
  } | undefined;
  /** Tests: called between the agent row and the launch row of `pin` (a throw rolls both back). */
  betweenPinWrites?: () => void;
  private readonly logFn?: RestoreLog;

  constructor(o: { db?: DatabaseSync; path?: string; retainMs?: number; causeRetainMs?: number; log?: RestoreLog } = {}) {
    this.ownsDb = !o.db;
    this.logFn = o.log;
    this.db = o.db ?? new DatabaseSync(o.path ?? ':memory:');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS daemon_inputs (account TEXT NOT NULL, channel_ref TEXT NOT NULL, at INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (account, channel_ref)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS daemon_inputs_ref ON daemon_inputs (channel_ref);
      CREATE TABLE IF NOT EXISTS daemon_outbox (operation_id TEXT PRIMARY KEY, at INTEGER NOT NULL, json TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS daemon_outbox_inflight (operation_id TEXT PRIMARY KEY, at INTEGER NOT NULL, json TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS daemon_session_agents (session_key TEXT PRIMARY KEY, agent TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS daemon_session_launch (session_key TEXT PRIMARY KEY, cwd TEXT, env_json TEXT NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS daemon_flags (name TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS daemon_outbound (operation_id TEXT PRIMARY KEY, channel TEXT NOT NULL, provider_message_id TEXT, sent_message_id TEXT, at INTEGER NOT NULL, json TEXT NOT NULL) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS daemon_outbound_msg ON daemon_outbound (channel, provider_message_id);
      CREATE TABLE IF NOT EXISTS daemon_outbound_parts (channel TEXT NOT NULL, provider_message_id TEXT NOT NULL, operation_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (channel, provider_message_id, operation_id)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS daemon_backend_keys (backend TEXT PRIMARY KEY, hash TEXT NOT NULL, created_at INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS daemon_backend_access_keys (backend TEXT NOT NULL, access TEXT NOT NULL, hash TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (backend, access)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS daemon_client_keys (id TEXT PRIMARY KEY, hash TEXT NOT NULL, scopes_json TEXT NOT NULL, bounds_json TEXT, label TEXT, created_at INTEGER NOT NULL, rotated_at INTEGER) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS client_ops (principal TEXT NOT NULL, op_id TEXT NOT NULL, frame_type TEXT NOT NULL, session_key TEXT NOT NULL, status TEXT NOT NULL, result TEXT, seq INTEGER, turn_id TEXT, at INTEGER NOT NULL, PRIMARY KEY (principal, op_id)) WITHOUT ROWID;
    `);
    // PB-7: a read key is a row of `daemon_backend_access_keys`, never of `daemon_backend_keys`, and that
    // table is not given a level column. A daemon from before read keys reads every row of the older table
    // as a full key, so a read key stored there would be a read-write key after a downgrade; and two rows
    // per backend would need the table rebuilt with another primary key, which that daemon cannot open
    // (its upsert names ON CONFLICT(backend)). Kept apart, the older table is what it always was: an older
    // daemon opens the database, its keys work, and the read keys are unknown to it.

    // `sent_message_id` (any delivered message, `sentByUs`) came later: added to an older table and filled
    // from what it already records.
    const obCols = (this.db.prepare('PRAGMA table_info(daemon_outbound)').all() as { name: string }[]).map((c) => c.name);
    if (!obCols.includes('sent_message_id')) {
      this.db.exec(`ALTER TABLE daemon_outbound ADD COLUMN sent_message_id TEXT;
        UPDATE daemon_outbound SET sent_message_id = json_extract(json, '$.providerMessageId') WHERE json_extract(json, '$.result') = 'delivered';`);
    }
    // `backend` (which backend's key made the delivery, PB-2) came later still; NULL for every other row.
    if (!obCols.includes('backend')) this.db.exec('ALTER TABLE daemon_outbound ADD COLUMN backend TEXT');
    this.db.exec('CREATE INDEX IF NOT EXISTS daemon_outbound_sent ON daemon_outbound(channel, sent_message_id)');
    // One envelope may reach several sessions (a dispatch and a watch): a cause record per (input, session).
    // A table from before keyed by input_id alone is moved over.
    const pk = (this.db.prepare('PRAGMA table_info(daemon_causes)').all() as { name: string; pk: number }[]).filter((c) => c.pk > 0).map((c) => c.name);
    if (pk.length === 1 && pk[0] === 'input_id') {
      this.db.exec(`
        ALTER TABLE daemon_causes RENAME TO daemon_causes_v1;
        CREATE TABLE daemon_causes (input_id TEXT NOT NULL, session_key TEXT NOT NULL, chain TEXT, hop INTEGER, at INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (input_id, session_key)) WITHOUT ROWID;
        INSERT INTO daemon_causes (input_id, session_key, chain, hop, at, json) SELECT input_id, session_key, chain, hop, at, json FROM daemon_causes_v1;
        DROP TABLE daemon_causes_v1;
      `);
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS daemon_causes (input_id TEXT NOT NULL, session_key TEXT NOT NULL, chain TEXT, hop INTEGER, at INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (input_id, session_key)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_daemon_inputs_at ON daemon_inputs(at);
      CREATE INDEX IF NOT EXISTS idx_daemon_inputs_conversation ON daemon_inputs(json_extract(json, '$.channel'), account, json_extract(json, '$.conversation.id'), at);
      CREATE INDEX IF NOT EXISTS idx_daemon_outbox_live_at ON daemon_outbox(at) WHERE at > 0;
      CREATE INDEX IF NOT EXISTS idx_daemon_outbound_prune ON daemon_outbound(at) WHERE backend IS NULL;
      CREATE INDEX IF NOT EXISTS idx_daemon_outbound_backend ON daemon_outbound(operation_id) WHERE backend IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_daemon_outbound_parts_at ON daemon_outbound_parts(at);
      CREATE INDEX IF NOT EXISTS idx_daemon_causes_at ON daemon_causes(at);
    `);
    const p = (sql: string) => this.db.prepare(sql);
    this.q = {
      // First copy wins: a redelivered message keeps the record of its first arrival.
      inPut: p('INSERT INTO daemon_inputs (account, channel_ref, at, json) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING'),
      inGet: p('SELECT json FROM daemon_inputs WHERE channel_ref = ? ORDER BY account'),
      inConversation: p("SELECT json_extract(json, '$.conversation.id') AS conversation FROM daemon_inputs WHERE account = ? AND channel_ref = ?"),
      inConv: p("SELECT json FROM daemon_inputs WHERE json_extract(json, '$.channel') = ? AND account = ? AND json_extract(json, '$.conversation.id') = ? ORDER BY at DESC LIMIT ?"),
      inPrune: p('DELETE FROM daemon_inputs WHERE at < ?'),
      outGet: p('SELECT json FROM daemon_outbox WHERE operation_id = ?'),
      outPut: p('INSERT INTO daemon_outbox (operation_id, at, json) VALUES (?, ?, ?) ON CONFLICT(operation_id) DO UPDATE SET json = excluded.json'),
      // Settled outcomes are never deleted (DL-2: an operationId is sent at most once, ever).
      // Past the retention window a row is compacted to a tombstone (`at = 0`): the
      // outcome stays, the error text and the provider message and thread ids go.
      outPrune: p("UPDATE daemon_outbox SET at = 0, json = json_remove(json, '$.error', '$.providerMessageId', '$.providerThreadId') WHERE at > 0 AND at < ?"),
      // In-flight marks are never pruned: the next start settles each one (as unknown).
      flyPut: p('INSERT INTO daemon_outbox_inflight (operation_id, at, json) VALUES (?, ?, ?) ON CONFLICT(operation_id) DO UPDATE SET at = excluded.at, json = excluded.json'),
      flyGet: p('SELECT json FROM daemon_outbox_inflight WHERE operation_id = ? AND operation_id NOT IN (SELECT operation_id FROM daemon_outbox)'),
      flyAll: p('SELECT operation_id, json FROM daemon_outbox_inflight WHERE operation_id NOT IN (SELECT operation_id FROM daemon_outbox) ORDER BY at'),
      flyDel: p('DELETE FROM daemon_outbox_inflight WHERE operation_id = ?'),
      agentGet: p('SELECT agent FROM daemon_session_agents WHERE session_key = ?'),
      agentAll: p('SELECT session_key, agent FROM daemon_session_agents'),
      agentPut: p('INSERT INTO daemon_session_agents (session_key, agent) VALUES (?, ?) ON CONFLICT DO NOTHING'),
      agentDel: p('DELETE FROM daemon_session_agents WHERE session_key = ?'),
      launchGet: p('SELECT cwd, env_json FROM daemon_session_launch WHERE session_key = ?'),
      launchAll: p('SELECT session_key, cwd, env_json FROM daemon_session_launch'),
      launchKeys: p('SELECT session_key FROM daemon_session_launch'),
      agentKeys: p('SELECT session_key FROM daemon_session_agents'),
      launchPut: p('INSERT INTO daemon_session_launch (session_key, cwd, env_json, at) VALUES (?, ?, ?, ?)'),
      flagGet: p('SELECT value FROM daemon_flags WHERE name = ?'),
      flagAll: p('SELECT name, value FROM daemon_flags'),
      flagPut: p('INSERT INTO daemon_flags (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value'),
      flagDel: p('DELETE FROM daemon_flags WHERE name = ?'),
      flagRange: p('SELECT name, value FROM daemon_flags WHERE name >= ? AND name < ?'),
      // PB-3: a backend's key is kept as its SHA-256 only, one per backend and level. The read-write key is
      // the row of `daemon_backend_keys`; the read key (PB-7) a row of `daemon_backend_access_keys`. A level
      // this version does not know is not read: it verifies as nothing.
      bkAll: p("SELECT backend, 'readwrite' AS access, hash, created_at FROM daemon_backend_keys UNION ALL SELECT backend, access, hash, created_at FROM daemon_backend_access_keys WHERE access = 'read' ORDER BY backend, access"),
      bkaPut: p('INSERT INTO daemon_backend_access_keys (backend, access, hash, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(backend, access) DO UPDATE SET hash = excluded.hash, created_at = excluded.created_at'),
      bkaDel: p('DELETE FROM daemon_backend_access_keys WHERE backend = ? AND access = ?'),
      bkaDelAll: p('DELETE FROM daemon_backend_access_keys WHERE backend = ?'),
      bkPut: p('INSERT INTO daemon_backend_keys (backend, hash, created_at) VALUES (?, ?, ?) ON CONFLICT(backend) DO UPDATE SET hash = excluded.hash, created_at = excluded.created_at'),
      bkDel: p('DELETE FROM daemon_backend_keys WHERE backend = ?'),
      // CK-1: scoped client keys are kept as SHA-256 digests only, with explicit scopes and optional bounds.
      ckAll: p('SELECT id, hash, scopes_json, bounds_json, label, created_at, rotated_at FROM daemon_client_keys ORDER BY id'),
      ckPut: p('INSERT INTO daemon_client_keys (id, hash, scopes_json, bounds_json, label, created_at, rotated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET hash = excluded.hash, scopes_json = excluded.scopes_json, bounds_json = excluded.bounds_json, label = excluded.label, rotated_at = excluded.rotated_at'),
      ckDel: p('DELETE FROM daemon_client_keys WHERE id = ?'),
      obPut: p('INSERT INTO daemon_outbound (operation_id, channel, provider_message_id, sent_message_id, at, json, backend) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(operation_id) DO UPDATE SET channel = excluded.channel, provider_message_id = excluded.provider_message_id, sent_message_id = excluded.sent_message_id, at = excluded.at, json = excluded.json, backend = excluded.backend'),
      obByOp: p('SELECT json FROM daemon_outbound WHERE operation_id = ?'),
      // Only messages a turn delivered name a turn; the newest wins if a platform id was ever reused.
      obByMsg: p('SELECT json FROM daemon_outbound WHERE channel = ? AND provider_message_id = ? ORDER BY at DESC LIMIT 1'),
      obAnyMsg: p('SELECT 1 FROM daemon_outbound WHERE channel = ? AND sent_message_id = ? LIMIT 1'),
      // PB-2: every backend delivery of a platform message (a `deliver` and a final `deliver.update` are two rows), newest first.
      obBackendMsg: p('SELECT json FROM daemon_outbound WHERE channel = ? AND sent_message_id = ? AND backend IS NOT NULL ORDER BY at DESC'),
      obBackendPart: p('SELECT o.json FROM daemon_outbound_parts p JOIN daemon_outbound o ON o.operation_id = p.operation_id WHERE p.channel = ? AND p.provider_message_id = ? AND o.backend IS NOT NULL ORDER BY p.at DESC'),
      // A backend's rows are kept: who sent a message decides whose its clicks and edits are (PB-1, PB-2), however old it is.
      obPrune: p('DELETE FROM daemon_outbound WHERE at < ? AND backend IS NULL'),
      // The other parts of a split send (the main row keys the primary one).
      obPartPut: p('INSERT INTO daemon_outbound_parts (channel, provider_message_id, operation_id, at) VALUES (?, ?, ?, ?) ON CONFLICT(channel, provider_message_id, operation_id) DO UPDATE SET at = excluded.at'),
      obByPart: p('SELECT o.json FROM daemon_outbound_parts p JOIN daemon_outbound o ON o.operation_id = p.operation_id WHERE p.channel = ? AND p.provider_message_id = ? AND o.provider_message_id IS NOT NULL ORDER BY p.at DESC LIMIT 1'),
      obAnyPart: p('SELECT 1 FROM daemon_outbound_parts WHERE channel = ? AND provider_message_id = ? LIMIT 1'),
      obPartPrune: p('DELETE FROM daemon_outbound_parts WHERE at < ? AND operation_id NOT IN (SELECT operation_id FROM daemon_outbound WHERE backend IS NOT NULL)'),
      causePut: p('INSERT INTO daemon_causes (input_id, chain, hop, session_key, at, json) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(input_id, session_key) DO UPDATE SET chain = excluded.chain, hop = excluded.hop, json = excluded.json'),
      causeGet: p('SELECT json FROM daemon_causes WHERE input_id = ? AND session_key = ?'),
      causeAll: p('SELECT json FROM daemon_causes WHERE input_id = ? ORDER BY at, session_key'),
      causePrune: p('DELETE FROM daemon_causes WHERE at < ?'),
      // Receipts are never deleted, by the retention below or with the log (like the outbox's settled rows, DL-2):
      // an op id is answered the same way whenever it comes again.
      opGet: p('SELECT frame_type, session_key, status, result, seq, turn_id, at FROM client_ops WHERE principal = ? AND op_id = ?'),
      opPut: p('INSERT INTO client_ops (principal, op_id, frame_type, session_key, status, result, seq, turn_id, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(principal, op_id) DO UPDATE SET status = excluded.status, result = excluded.result, seq = excluded.seq, turn_id = excluded.turn_id, at = excluded.at'),
      opDelPrincipal: p('DELETE FROM client_ops WHERE principal = ?'),
    };
    const retain = o.retainMs ?? 30 * DAY;
    this.q.inPrune.run(Date.now() - retain);
    this.q.outPrune.run(Date.now() - retain);
    // The outbound index lives as long as the outbox records; causes as long as routing explanations (7 days).
    this.q.obPrune.run(Date.now() - retain);
    this.q.obPartPrune.run(Date.now() - retain);
    this.q.causePrune.run(Date.now() - (o.causeRetainMs ?? 7 * DAY));
  }

  // ---- outbound index and causes (agent-messaging §4.3) -------------------

  /** The row and its parts in one savepoint (inside the outbox's settlement transaction, INVARIANTS DL-1). */
  putOutbound(r: OutboundRecord): void {
    // Only a delivered message a turn made is a key the index answers by.
    const msg = r.result === 'delivered' && r.turnId !== undefined && r.providerMessageId !== undefined ? r.providerMessageId : null;
    // Any delivered message is ours (`sentByUs`), whoever made it.
    const sent = r.result === 'delivered' && r.providerMessageId !== undefined ? r.providerMessageId : null;
    this.db.exec('SAVEPOINT outbound_put');
    try {
      this.q.obPut.run(r.operationId, r.channel, msg, sent, r.at, JSON.stringify(r), r.backend ?? null);
      if (sent !== null) for (const id of r.providerMessageIds ?? []) if (id !== sent) this.q.obPartPut.run(r.channel, id, r.operationId, r.at);
      this.db.exec('RELEASE outbound_put');
    } catch (e) {
      rollbackTo(this.db, 'outbound_put');
      throw e;
    }
  }

  /** The delivery an operationId names, if it settled. */
  outboundByOperation(operationId: string): OutboundRecord | undefined {
    const r = this.q.obByOp.get(operationId) as { json: string } | undefined;
    return r ? (JSON.parse(r.json) as OutboundRecord) : undefined;
  }

  /**
   * Whether this daemon delivered platform message `id` on `channel` at all: a turn's send, a host
   * `deliver`, an output tool, a system reply (all settled deliveries are kept, DL-2). Unlike
   * `outboundByMessage` (turn-made sends only, ID-8) it does not say who; it survives restarts.
   */
  sentByUs(channel: string, providerMessageId: string): boolean {
    return !!(this.q.obAnyMsg.get(channel, providerMessageId) ?? this.q.obAnyPart.get(channel, providerMessageId));
  }

  /**
   * The backends whose key delivered platform message `id` on `channel` (any account of it: the
   * caller compares `route`), newest first. Empty for a message a turn, the host token or nobody
   * here sent. These rows are not pruned (PB-2).
   */
  backendSent(channel: string, providerMessageId: string): { backend: string; route: ReplyRoute }[] {
    const rows = [...this.q.obBackendMsg.all(channel, providerMessageId), ...this.q.obBackendPart.all(channel, providerMessageId)] as { json: string }[];
    return rows.flatMap((x) => {
      const r = JSON.parse(x.json) as OutboundRecord;
      return r.backend !== undefined ? [{ backend: r.backend, route: r.route }] : [];
    });
  }

  /** The turn that delivered platform message `id` on `channel` (any account of it), if this daemon did. */
  outboundByMessage(channel: string, providerMessageId: string): OutboundRecord | undefined {
    const r = (this.q.obByMsg.get(channel, providerMessageId) ?? this.q.obByPart.get(channel, providerMessageId)) as { json: string } | undefined;
    return r ? (JSON.parse(r.json) as OutboundRecord) : undefined;
  }

  putCause(r: CauseRecord): void {
    this.q.causePut.run(r.inputId, r.cause.chain ?? null, r.cause.hop ?? null, r.sessionKey, r.at, JSON.stringify(r));
  }

  /** The cause record of `inputId` in `sessionKey`; without a session, the first one recorded (any session). */
  causeOf(inputId: string, sessionKey?: string): CauseRecord | undefined {
    if (sessionKey === undefined) return this.causesOf(inputId)[0];
    const r = this.q.causeGet.get(inputId, sessionKey) as { json: string } | undefined;
    return r ? (JSON.parse(r.json) as CauseRecord) : undefined;
  }

  /** Every session's cause record of `inputId` (one envelope may reach several sessions), first recorded first. */
  causesOf(inputId: string): CauseRecord[] {
    return (this.q.causeAll.all(inputId) as { json: string }[]).map((r) => JSON.parse(r.json) as CauseRecord);
  }

  /** Record who sent an accepted envelope (no content, no raw payload). */
  recordInput(env: InboundEnvelope, origin: Origin, inputId: string | undefined, at = Date.now()): void {
    const channelRef = channelRefOf(env);
    const rec: VerifiedInput = {
      channelRef,
      channel: env.channel,
      account: env.account,
      conversation: { id: env.conversation.id, kind: env.conversation.kind, ...(env.conversation.threadId !== undefined ? { threadId: env.conversation.threadId } : {}) },
      author: {
        channelUserId: env.sender.channelUserId,
        ...(env.sender.displayName !== undefined ? { displayName: env.sender.displayName } : {}),
        ...(env.sender.isBot !== undefined ? { isBot: env.sender.isBot } : {}),
      },
      evidence: env.sender.evidence,
      principal: origin.principal?.id ?? null,
      labels: origin.principal ? [...origin.principal.labels] : [],
      kind: origin.kind,
      ...(origin.self ? { self: true } : {}),
      ...(inputId !== undefined ? { inputId } : {}),
      receivedAt: at,
      ...(env.sentAt !== undefined ? { sentAt: env.sentAt } : {}),
    };
    this.q.inPut.run(env.account, channelRef, at, JSON.stringify(rec));
  }

  /** The newest inputs received in one conversation of one account (at most `limit`), newest first. */
  conversationInputs(channel: string, account: string, conversationId: string, limit = 20): VerifiedInput[] {
    return (this.q.inConv.all(channel, account, conversationId, limit) as { json: string }[]).map((r) => JSON.parse(r.json) as VerifiedInput);
  }

  verify(channelRef: string): VerifyResult {
    const records = (this.q.inGet.all(channelRef) as { json: string }[]).map((r) => JSON.parse(r.json) as VerifiedInput);
    return { channelRef, found: records.length > 0, records };
  }

  /** Check a quote without loading sender details or looking at any other account. */
  inputConversation(account: string, channelRef: string): string | undefined {
    return this.q.inConversation.get(account, channelRef)?.conversation as string | undefined;
  }

  // ---- OutboxStore --------------------------------------------------------

  get(operationId: string): DeliveryRecord | undefined {
    const r = this.q.outGet.get(operationId) as { json: string } | undefined;
    return r ? (JSON.parse(r.json) as DeliveryRecord) : undefined;
  }

  /** The outcome and the end of the in-flight mark in one savepoint (also inside the outbox's settlement transaction). */
  put(rec: DeliveryRecord): void {
    this.db.exec('SAVEPOINT outbox_settle');
    try {
      this.q.outPut.run(rec.operationId, Date.now(), JSON.stringify(rec));
      this.q.flyDel.run(rec.operationId);
      this.db.exec('RELEASE outbox_settle');
    } catch (e) {
      rollbackTo(this.db, 'outbox_settle');
      throw e;
    }
  }

  begin(rec: InFlightDelivery): void {
    this.q.flyPut.run(rec.operationId, rec.startedAt, JSON.stringify(rec));
  }

  inFlight(operationId: string): InFlightDelivery | undefined {
    const r = this.q.flyGet.get(operationId) as { json: string } | undefined;
    return r ? (JSON.parse(r.json) as InFlightDelivery) : undefined;
  }

  allInFlight(): InFlightDelivery[] {
    const out: InFlightDelivery[] = [];
    restoreEach(
      this.q.flyAll.all() as { operation_id: string; json: string }[],
      (r) => {
        out.push(JSON.parse(r.json) as InFlightDelivery);
      },
      { kind: 'outbox', keyOf: (r) => r.operation_id, ...(this.logFn ? { log: this.logFn } : {}) },
    );
    return out;
  }

  // ---- client op receipts (feature client.opId) ----------------------------

  getOp(principal: string, opId: string): OpReceipt | undefined {
    const r = this.q.opGet.get(principal, opId) as { frame_type: string; session_key: string; status: string; result: string | null; seq: number | null; turn_id: string | null; at: number } | undefined;
    if (!r) return undefined;
    return {
      principal,
      opId,
      frameType: r.frame_type as OpReceipt['frameType'],
      sessionKey: r.session_key,
      status: r.status as OpReceipt['status'],
      ...(r.result !== null ? { result: JSON.parse(r.result) as OpReceipt['result'] } : {}),
      ...(r.seq !== null ? { seq: r.seq } : {}),
      ...(r.status === 'pending' ? { turnId: r.turn_id } : {}),
      at: r.at,
    };
  }

  /** One statement: inside the transaction of the event it is written with (`Hub.batch`), or its own. */
  putOp(r: OpReceipt): void {
    this.q.opPut.run(r.principal, r.opId, r.frameType, r.sessionKey, r.status, r.result !== undefined ? JSON.stringify(r.result) : null, r.seq ?? null, r.turnId ?? null, r.at);
  }

  /**
   * Run synchronous read-heavy listing work (`listSessions`) with `daemon_session_agents`,
   * `daemon_session_launch`, and `daemon_flags` cached in memory across calls.
   */
  within<T>(fn: () => T): T {
    this.ensureMemo();
    return fn();
  }

  private ensureMemo(): NonNullable<DaemonRecords['memo']> {
    if (this.memo) return this.memo;
    const agents = new Map<string, string>();
    for (const r of this.q.agentAll.all() as { session_key: string; agent: string }[]) agents.set(r.session_key, r.agent);
    const launches = new Map<string, SessionLaunch>();
    for (const r of this.q.launchAll.all() as { session_key: string; cwd: string | null; env_json: string }[]) {
      const env = JSON.parse(r.env_json) as Record<string, string>;
      launches.set(r.session_key, { ...(r.cwd !== null ? { cwd: r.cwd } : {}), ...(Object.keys(env).length ? { env } : {}) });
    }
    const flags = new Map<string, string>();
    for (const r of this.q.flagAll.all() as { name: string; value: string }[]) flags.set(r.name, r.value);
    this.memo = { agents, launches, flags };
    return this.memo;
  }

  // ---- session → agent ----------------------------------------------------

  agentOf(sessionKey: string): string | undefined {
    if (this.memo) return this.memo.agents.get(sessionKey);
    return (this.q.agentGet.get(sessionKey) as { agent: string } | undefined)?.agent;
  }

  /** The first agent recorded for a session stays its agent. */
  setAgent(sessionKey: string, agent: string): void {
    this.q.agentPut.run(sessionKey, agent);
    if (this.db.isTransaction) {
      this.memo = undefined;
    } else if (this.memo && !this.memo.agents.has(sessionKey)) {
      this.memo.agents.set(sessionKey, agent);
    }
  }

  /** Sessions with an agent pin. */
  pinnedSessions(): string[] {
    if (this.memo) return [...this.memo.agents.keys()];
    return (this.q.agentKeys.all() as { session_key: string }[]).map((r) => r.session_key);
  }

  /** Remove a stale agent pin (e.g. a configured agent mistakenly pinned to an observed session). */
  deleteAgent(sessionKey: string): void {
    this.q.agentDel.run(sessionKey);
    if (this.db.isTransaction) this.memo = undefined;
    else this.memo?.agents.delete(sessionKey);
  }

  // ---- flags ----------------------------------------------------------------

  /** A small named fact that must survive a restart (e.g. the host that declared `outbound`). */
  flag(name: string): string | undefined {
    if (this.memo) return this.memo.flags.get(name);
    return (this.q.flagGet.get(name) as { value: string } | undefined)?.value;
  }

  /** Every flag whose name starts with `prefix` (`run:` for the sessions' own runs). */
  flagsWith(prefix: string): { name: string; value: string }[] {
    if (this.memo) {
      const out: { name: string; value: string }[] = [];
      for (const [name, value] of this.memo.flags) {
        if (name.startsWith(prefix)) out.push({ name, value });
      }
      return out;
    }
    return this.q.flagRange.all(prefix, `${prefix}\uffff`) as { name: string; value: string }[];
  }

  setFlag(name: string, value: string | undefined): void {
    if (value === undefined) {
      this.q.flagDel.run(name);
      if (this.db.isTransaction) this.memo = undefined;
      else this.memo?.flags.delete(name);
    } else {
      this.q.flagPut.run(name, value);
      if (this.db.isTransaction) this.memo = undefined;
      else this.memo?.flags.set(name, value);
    }
  }

  /** PB-3: the stored backend key digests (SHA-256, hex), by backend id and level. Never a key itself. */
  backendKeys(): { backend: string; access: BackendAccess; hash: string; createdAt: number }[] {
    return (this.q.bkAll.all() as { backend: string; access: BackendAccess; hash: string; created_at: number }[]).map((r) => ({ backend: r.backend, access: r.access, hash: r.hash, createdAt: r.created_at }));
  }

  /** Set (or replace) a backend's key digest of one level (default the read-write key). */
  putBackendKey(backend: string, hash: string, at: number, access: BackendAccess = 'readwrite'): void {
    if (access === 'read') this.q.bkaPut.run(backend, access, hash, at);
    else this.q.bkPut.run(backend, hash, at);
  }

  /** Remove a backend's key digest of one level, or (no level) of both; whether there was one. */
  delBackendKey(backend: string, access?: BackendAccess): boolean {
    let n = 0;
    if (access !== 'read') n += Number(this.q.bkDel.run(backend).changes);
    if (access === 'read') n += Number(this.q.bkaDel.run(backend, access).changes);
    else if (access === undefined) n += Number(this.q.bkaDelAll.run(backend).changes);
    return n > 0;
  }

  /** CK-1: stored scoped client key digests (SHA-256 hex) and metadata. Never a secret. */
  clientKeys(): {
    id: string;
    hash: string;
    scopes: ClientKeyScope[];
    bounds?: ClientKeyBounds;
    label?: string;
    createdAt: number;
    rotatedAt?: number;
  }[] {
    return (
      this.q.ckAll.all() as {
        id: string;
        hash: string;
        scopes_json: string;
        bounds_json: string | null;
        label: string | null;
        created_at: number;
        rotated_at: number | null;
      }[]
    ).map((r) => {
      let scopes: ClientKeyScope[] = [];
      try {
        const parsed = JSON.parse(r.scopes_json);
        if (Array.isArray(parsed)) scopes = parsed as ClientKeyScope[];
      } catch {
        scopes = [];
      }
      let bounds: ClientKeyBounds | undefined;
      if (r.bounds_json !== null) {
        try {
          const parsed = JSON.parse(r.bounds_json);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) bounds = parsed as ClientKeyBounds;
          else bounds = { agents: [], machines: [], cwdRoots: [], harnesses: [], models: [], permissionModes: [] };
        } catch {
          // Fail closed on corrupted bounds JSON so a damaged row can never widen a key's bounds.
          bounds = { agents: [], machines: [], cwdRoots: [], harnesses: [], models: [], permissionModes: [] };
        }
      }
      return {
        id: r.id,
        hash: r.hash,
        scopes,
        ...(bounds !== undefined ? { bounds } : {}),
        ...(r.label !== null ? { label: r.label } : {}),
        createdAt: r.created_at,
        ...(r.rotated_at !== null ? { rotatedAt: r.rotated_at } : {}),
      };
    });
  }

  /** Insert or update a scoped client key digest and metadata. */
  putClientKey(row: {
    id: string;
    hash: string;
    scopes: readonly ClientKeyScope[];
    bounds?: ClientKeyBounds;
    label?: string;
    createdAt: number;
    rotatedAt?: number;
  }): void {
    this.q.ckPut.run(
      row.id,
      row.hash,
      JSON.stringify([...row.scopes]),
      row.bounds !== undefined ? JSON.stringify(row.bounds) : null,
      row.label ?? null,
      row.createdAt,
      row.rotatedAt ?? null,
    );
  }

  /** Delete all idempotent op receipts for `principal` (used when revoking a scoped client key so re-issuing the same id never replays old receipts). */
  delClientOps(principal: string): number {
    return Number(this.q.opDelPrincipal.run(principal).changes);
  }

  /** Delete a scoped client key digest; returns whether one existed. */
  delClientKey(id: string): boolean {
    return Number(this.q.ckDel.run(id).changes) > 0;
  }

  // ---- session launch (decision 7) ---------------------------------------

  /** The launch pinned to a session, if any. */
  launchOf(sessionKey: string): SessionLaunch | undefined {
    if (this.memo) return this.memo.launches.get(sessionKey);
    const r = this.q.launchGet.get(sessionKey) as { cwd: string | null; env_json: string } | undefined;
    if (!r) return undefined;
    const env = JSON.parse(r.env_json) as Record<string, string>;
    return { ...(r.cwd !== null ? { cwd: r.cwd } : {}), ...(Object.keys(env).length ? { env } : {}) };
  }

  /** Sessions with a pinned launch (prepared ones too, before any input opened them). */
  launchedSessions(): string[] {
    if (this.memo) return [...this.memo.launches.keys()];
    return (this.q.launchKeys.all() as { session_key: string }[]).map((r) => r.session_key);
  }

  /**
   * Pin a session's agent and launch in one transaction: never an agent row
   * without its launch (a crash in between would leave a launch-less session).
   * Fails if the session already has a launch.
   */
  pin(sessionKey: string, agent: string, launch: SessionLaunch): void {
    const write = () => {
      this.q.agentPut.run(sessionKey, agent);
      this.betweenPinWrites?.();
      this.q.launchPut.run(sessionKey, launch.cwd ?? null, JSON.stringify(launch.env ?? {}), Date.now());
    };
    // Inside a transaction already (a new topic made by a client's topic.switch with an op id, in the
    // batch that commits its receipt): a savepoint of it.
    if (this.db.isTransaction) {
      this.db.exec('SAVEPOINT session_pin');
      try {
        write();
        this.db.exec('RELEASE session_pin');
        this.memo = undefined;
      } catch (e) {
        rollbackTo(this.db, 'session_pin');
        throw e;
      }
      return;
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      write();
      this.db.exec('COMMIT');
      if (this.memo) {
        if (!this.memo.agents.has(sessionKey)) this.memo.agents.set(sessionKey, agent);
        this.memo.launches.set(sessionKey, {
          ...(launch.cwd !== undefined ? { cwd: launch.cwd } : {}),
          ...(launch.env && Object.keys(launch.env).length ? { env: { ...launch.env } } : {}),
        });
      }
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}

/**
 * Undo a savepoint after a failed write. The failure may have ended the whole transaction
 * already (SQLITE_FULL, IOERR), and the savepoint with it: the write's error is the one to report.
 */
function rollbackTo(db: DatabaseSync, savepoint: string): void {
  try {
    db.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
  } catch {
    // nothing left to roll back
  }
}
