import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';

export type WebhookEventStatus = 'pending' | 'delivered';

export interface WebhookEventRow {
  endpoint_id: string;
  provider_event_id: string;
  received_at: number;
  payload_json: string;
  headers_json: string;
  status: WebhookEventStatus;
  attempts: number;
  last_error: string | null;
}

export interface InsertWebhookEventInput {
  endpointId: string;
  providerEventId: string;
  receivedAt: number;
  payloadJson: string;
  headersJson: string;
}

export interface WebhookStoreOptions {
  /** Directory where `webhooks.sqlite` is stored. Omit for in-memory SQLite. */
  stateDir?: string;
  /** Explicit SQLite file path (overrides `stateDir`). Defaults to `:memory:`. */
  dbPath?: string;
}

/**
 * Durable SQLite store for webhook endpoint IDs and inbound webhook events.
 * Secrets are never persisted here.
 */
export class WebhookStore {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  private closed = false;
  private readonly q: {
    getEndpointByName: StatementSync;
    upsertEndpoint: StatementSync;
    insertEvent: StatementSync;
    listPending: StatementSync;
    getEvent: StatementSync;
    markDelivered: StatementSync;
    markFailedAttempt: StatementSync;
    getAttempts: StatementSync;
  };

  constructor(opts: WebhookStoreOptions = {}) {
    if (opts.dbPath) {
      this.dbPath = opts.dbPath;
    } else if (opts.stateDir) {
      mkdirSync(opts.stateDir, { recursive: true });
      this.dbPath = join(opts.stateDir, 'webhooks.sqlite');
    } else {
      this.dbPath = ':memory:';
    }

    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS webhook_endpoints (
        endpoint_name TEXT PRIMARY KEY,
        endpoint_id TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS webhook_events (
        endpoint_id TEXT NOT NULL,
        provider_event_id TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        headers_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        PRIMARY KEY (endpoint_id, provider_event_id)
      );

      CREATE INDEX IF NOT EXISTS idx_webhook_events_status
        ON webhook_events (status, received_at);
    `);

    this.q = {
      getEndpointByName: this.db.prepare('SELECT endpoint_id FROM webhook_endpoints WHERE endpoint_name = ?'),
      upsertEndpoint: this.db.prepare(`
        INSERT INTO webhook_endpoints (endpoint_name, endpoint_id, created_at)
        VALUES (?, ?, ?)
        ON CONFLICT(endpoint_name) DO UPDATE SET endpoint_id = excluded.endpoint_id
      `),
      insertEvent: this.db.prepare(`
        INSERT OR IGNORE INTO webhook_events (
          endpoint_id, provider_event_id, received_at, payload_json, headers_json, status, attempts, last_error
        ) VALUES (?, ?, ?, ?, ?, 'pending', 0, NULL)
      `),
      listPending: this.db.prepare(`
        SELECT endpoint_id, provider_event_id, received_at, payload_json, headers_json, status, attempts, last_error
        FROM webhook_events
        WHERE status = 'pending'
        ORDER BY received_at ASC
        LIMIT ?
      `),
      getEvent: this.db.prepare(`
        SELECT endpoint_id, provider_event_id, received_at, payload_json, headers_json, status, attempts, last_error
        FROM webhook_events
        WHERE endpoint_id = ? AND provider_event_id = ?
      `),
      markDelivered: this.db.prepare(`
        UPDATE webhook_events
        SET status = 'delivered', attempts = attempts + 1, last_error = NULL
        WHERE endpoint_id = ? AND provider_event_id = ?
      `),
      markFailedAttempt: this.db.prepare(`
        UPDATE webhook_events
        SET attempts = attempts + 1, last_error = ?
        WHERE endpoint_id = ? AND provider_event_id = ?
      `),
      getAttempts: this.db.prepare(`
        SELECT attempts FROM webhook_events
        WHERE endpoint_id = ? AND provider_event_id = ?
      `),
    };
  }

  /**
   * Resolve or generate an unguessable endpointId for a named endpoint.
   * Auto-generated IDs use 24 cryptographically random bytes encoded as base64url
   * and are persisted so they survive restarts.
   */
  getOrCreateEndpointId(endpointName: string, explicitId?: string): string {
    if (explicitId) {
      this.q.upsertEndpoint.run(endpointName, explicitId, Date.now());
      return explicitId;
    }
    const existing = this.q.getEndpointByName.get(endpointName) as { endpoint_id: string } | undefined;
    if (existing?.endpoint_id) return existing.endpoint_id;
    const generated = randomBytes(24).toString('base64url');
    this.q.upsertEndpoint.run(endpointName, generated, Date.now());
    return generated;
  }

  /**
   * Durably persist a verified inbound webhook event using `INSERT OR IGNORE`.
   * Returns `{ inserted: false }` when `(endpoint_id, provider_event_id)` already exists.
   */
  insertEvent(event: InsertWebhookEventInput): { inserted: boolean } {
    const res = this.q.insertEvent.run(
      event.endpointId,
      event.providerEventId,
      event.receivedAt,
      event.payloadJson,
      event.headersJson,
    );
    return { inserted: Number(res.changes) > 0 };
  }

  listPending(limit = 100): WebhookEventRow[] {
    return this.q.listPending.all(limit) as unknown as WebhookEventRow[];
  }

  getEvent(endpointId: string, providerEventId: string): WebhookEventRow | undefined {
    return this.q.getEvent.get(endpointId, providerEventId) as unknown as WebhookEventRow | undefined;
  }

  markDelivered(endpointId: string, providerEventId: string): void {
    this.q.markDelivered.run(endpointId, providerEventId);
  }

  markFailedAttempt(endpointId: string, providerEventId: string, error: string): number {
    this.q.markFailedAttempt.run(error, endpointId, providerEventId);
    const row = this.q.getAttempts.get(endpointId, providerEventId) as { attempts: number } | undefined;
    return row?.attempts ?? 1;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
