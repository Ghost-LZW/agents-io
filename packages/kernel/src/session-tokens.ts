import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { ExecHostId, check, parseSessionTokenHostId } from '@agents-io/protocol';

/*
 * Host-minted, machine-bound bearer tokens for agent reach (`HX-3`, `HX-12`).
 *
 * Only the SHA-256 hex hash of each token is persisted in SQLite (`session_tokens`); plaintext
 * tokens exist only in memory when minted and in the live process environment / private 0600 file
 * on the target machine. Tokens survive host restarts and are revoked explicitly on session close,
 * binding close/forget, or machine revocation (never on plain archive, PL-11).
 */

export interface SessionTokenRow {
  token_hash: string;
  session_key: string;
  agent: string;
  machine_id: string | null;
  bid: string | null;
  esid: string | null;
  created_at: number;
  revoked_at: number | null;
}

export interface MintSessionTokenInput {
  hostId: string;
  sessionKey: string;
  agent?: string;
  machineId: string | null;
  bid: string | null;
  esid?: string;
}

export interface SessionTokenStoreOptions {
  db?: DatabaseSync;
  now?: () => number;
  /** Cap for superseded active tokens per `(session_key, bid)` before pruning (default 16). */
  maxActivePerBinding?: number;
  /** Defense-in-depth check (`HX-3`): when `expectedMachineId !== null`, require machine is still approved. */
  isMachineApproved?: (machineId: string) => boolean;
  /** Lookup for a binding's current `esid` so active tokens for the current `esid` are never evicted. */
  currentEsidOfBid?: (bid: string) => string | undefined;
}

const DEFAULT_MAX_ACTIVE_PER_BINDING = 16;

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export class SessionTokenStore {
  readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private readonly now: () => number;
  private readonly maxActivePerBinding: number;
  private readonly q: Record<string, StatementSync>;

  constructor(private readonly o: SessionTokenStoreOptions = {}) {
    this.ownsDb = !o.db;
    this.db = o.db ?? new DatabaseSync(':memory:');
    this.now = o.now ?? Date.now;
    this.maxActivePerBinding = Math.max(1, o.maxActivePerBinding ?? DEFAULT_MAX_ACTIVE_PER_BINDING);

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS session_tokens (
        token_hash TEXT PRIMARY KEY,
        session_key TEXT NOT NULL,
        agent TEXT NOT NULL,
        machine_id TEXT,
        bid TEXT,
        esid TEXT,
        created_at INTEGER NOT NULL,
        revoked_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_session_tokens_session ON session_tokens(session_key, bid) WHERE revoked_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_session_tokens_machine ON session_tokens(machine_id) WHERE revoked_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_session_tokens_bid ON session_tokens(bid) WHERE revoked_at IS NULL;
    `);

    const p = (sql: string) => this.db.prepare(sql);
    this.q = {
      insert: p(
        'INSERT INTO session_tokens (token_hash, session_key, agent, machine_id, bid, esid, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)',
      ),
      byHash: p('SELECT * FROM session_tokens WHERE token_hash = ? AND revoked_at IS NULL'),
      hasActiveBinding: p('SELECT 1 FROM session_tokens WHERE session_key = ? AND bid = ? AND revoked_at IS NULL LIMIT 1'),
      activeForBinding: p(
        'SELECT token_hash, esid, created_at FROM session_tokens WHERE session_key = ? AND bid = ? AND revoked_at IS NULL ORDER BY created_at ASC, rowid ASC',
      ),
      bindEsid: p('UPDATE session_tokens SET esid = ? WHERE token_hash = ? AND revoked_at IS NULL'),
      revokeByHash: p('UPDATE session_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL'),
      revokeSession: p('UPDATE session_tokens SET revoked_at = ? WHERE session_key = ? AND revoked_at IS NULL'),
      revokeBinding: p('UPDATE session_tokens SET revoked_at = ? WHERE bid = ? AND revoked_at IS NULL'),
      revokeMachine: p('UPDATE session_tokens SET revoked_at = ? WHERE machine_id = ? AND revoked_at IS NULL'),
    };
  }

  /**
   * Mint a new session token `aios_<hostId>_<43 b64url>`, persisting only its SHA-256 hash.
   * Never evicts the binding's current `esid` token (P0-6); only prunes superseded tokens above `maxActivePerBinding`.
   */
  mint(input: MintSessionTokenInput): { token: string; tokenHash: string } {
    if (!check(ExecHostId, input.hostId)) {
      throw new Error(`invalid hostId for session token: ${input.hostId}`);
    }
    const secret = randomBytes(32).toString('base64url');
    const token = `aios_${input.hostId}_${secret}`;
    const tokenHash = sha256(token);
    const now = this.now();
    this.q.insert!.run(
      tokenHash,
      input.sessionKey,
      input.agent ?? '',
      input.machineId,
      input.bid,
      input.esid ?? null,
      now,
    );

    if (input.bid !== null) {
      const currentEsid = this.o.currentEsidOfBid?.(input.bid) ?? input.esid;
      const active = this.q.activeForBinding!.all(input.sessionKey, input.bid) as {
        token_hash: string;
        esid: string | null;
        created_at: number;
      }[];
      if (active.length > this.maxActivePerBinding) {
        let remaining = active.length;
        for (const r of active) {
          if (remaining <= this.maxActivePerBinding) break;
          if (r.token_hash === tokenHash) continue;
          if (currentEsid !== undefined && r.esid === currentEsid) continue;
          this.q.revokeByHash!.run(now, r.token_hash);
          remaining--;
        }
      }
    }

    return { token, tokenHash };
  }

  /** Whether `(sessionKey, bid)` already has an active (unrevoked) token. */
  hasActiveForBinding(sessionKey: string, bid: string): boolean {
    return this.q.hasActiveBinding!.get(sessionKey, bid) !== undefined;
  }

  /** Associate a minted token hash with its opened compute binding `esid`. */
  bindEsid(tokenHash: string, esid: string): void {
    this.q.bindEsid!.run(esid, tokenHash);
  }

  /**
   * Verify a raw token against `expectedMachineId` (`null` for local Unix socket, `m_...` for executor link).
   * Enforces format, constant-time hash comparison, non-revocation, and `HX-3` machine binding.
   */
  verify(rawToken: string, expectedMachineId: string | null): SessionTokenRow | undefined {
    if (typeof rawToken !== 'string' || !parseSessionTokenHostId(rawToken)) return undefined;
    const hash = sha256(rawToken);
    const row = this.q.byHash!.get(hash) as SessionTokenRow | undefined;
    if (!row || row.revoked_at !== null) return undefined;
    const a = Buffer.from(row.token_hash, 'utf8');
    const b = Buffer.from(hash, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) return undefined;
    if (expectedMachineId !== null) {
      if (row.machine_id !== expectedMachineId) return undefined;
      if (this.o.isMachineApproved && !this.o.isMachineApproved(expectedMachineId)) return undefined;
    } else {
      if (row.machine_id !== null) return undefined;
    }
    return row;
  }

  revokeSession(sessionKey: string): number {
    return Number(this.q.revokeSession!.run(this.now(), sessionKey).changes);
  }

  revokeBinding(bid: string): number {
    return Number(this.q.revokeBinding!.run(this.now(), bid).changes);
  }

  revokeMachine(machineId: string): number {
    return Number(this.q.revokeMachine!.run(this.now(), machineId).changes);
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}
