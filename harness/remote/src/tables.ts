import type { KernelDatabase, KernelStatement } from '@agents-io/protocol';

/*
 * The executors' tables in the session log's database (docs/design/host-executor §9.2), created
 * on first use: the outbox has to commit in the same transaction as the log's `turn.started`
 * (§6.2), so it lives in the log's own SQLite connection. Tenant `''` until tenants exist (§11.2).
 *
 * Beyond §9.2: `module_executors_host` holds `hostId` and `hostEpoch` (a table, not the host's
 * records, so raising the epoch is one conditional UPDATE, §4.4); invites carry their own approval
 * (`approved_at`, `approved_by`) and the nonces a Reject turned away (`rejected_json`), because a
 * re-join invite of a machine that is already approved is approved on its own; machines carry
 * `link_epoch`.
 *
 * Observe-only (docs/design/observe-only §2.3): `module_executors_observed` keeps each machine's last
 * list of terminal agents (shown while it is away, "last seen"), with `stale_json` while the
 * executor could not confirm it and `scanned_at`, the executor's good scan it is from; `module_executors_observe` the
 * sessions adopted from them (keyed as any placed session of their agent, `s:<agent>:<id>`; adoptions made
 * before keep `observe:<machineId>/<nativeId>`): the machine, its observe instance,
 * the native ids it had (a `/clear` adds one), who adopted it and when, and when it ended (its
 * terminal left the conversation, or the conversation is gone; an exit alone leaves it startable
 * again, decision 68) or was forgotten.
 *
 * Skill sets (feature `skills`): `module_executors_skill_set` holds the host's one set (replaced whole,
 * one row, by `aio skills publish`), `module_executors_skill_reports` what each machine's executor last
 * said of it (`hello.skills`, `skills.status`).
 *
 * Session placement (docs/design/session-placement §1.2.3): a machine's row keeps what its last
 * `hello` said of the executor (`exec_json`: its default directory and features), so the host can
 * say where a session runs while the machine is away.
 */

export const TENANT = '';

/**
 * A prepared statement per SQL text, prepared once: lookups that run once per listed session (where a session runs,
 * its machine) do not compile their SQL again each time.
 */
export function statements(db: KernelDatabase): (sql: string) => KernelStatement {
  const cache = new Map<string, KernelStatement>();
  return (sql) => {
    let s = cache.get(sql);
    if (!s) cache.set(sql, (s = db.prepare(sql)));
    return s;
  };
}

/** A machine row without what its last `hello` said (`inventory_json`, `exec_json`: read and parsed once per hello, `ExecutorHost.machineRead`). */
export const MACHINE_COLUMNS = 'tenant, machine_id, name, state, hostname, created_at, approved_at, approved_by, last_seen, revoked_at, sync_n, link_epoch';

const DDL = `
CREATE TABLE IF NOT EXISTS module_executors_host (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS module_executors_invites (
  code_hash TEXT PRIMARY KEY, tenant TEXT NOT NULL, machine_id TEXT NOT NULL, name TEXT NOT NULL,
  created_by TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, preapproved INTEGER NOT NULL DEFAULT 0,
  join_nonce TEXT, joined_at INTEGER, hostname TEXT, address TEXT, used_at INTEGER,
  approved_at INTEGER, approved_by TEXT, rejected_json TEXT);
CREATE INDEX IF NOT EXISTS module_executors_invites_machine ON module_executors_invites (tenant, machine_id);
CREATE TABLE IF NOT EXISTS module_executors_machines (
  tenant TEXT NOT NULL, machine_id TEXT NOT NULL, name TEXT NOT NULL, state TEXT NOT NULL, hostname TEXT,
  created_at INTEGER NOT NULL, approved_at INTEGER, approved_by TEXT, last_seen INTEGER, revoked_at INTEGER,
  sync_n INTEGER NOT NULL DEFAULT 0, dial_url TEXT, inventory_json TEXT, inventory_at INTEGER,
  link_epoch INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant, machine_id), UNIQUE (tenant, name));
CREATE TABLE IF NOT EXISTS module_executors_tokens (
  machine_id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, dial_token TEXT NOT NULL, issued_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS module_executors_sessions (
  tenant TEXT NOT NULL, session_key TEXT NOT NULL, instance TEXT NOT NULL, machine_id TEXT NOT NULL,
  bid TEXT NOT NULL UNIQUE, esid TEXT, native_id TEXT, pinned_at INTEGER NOT NULL,
  PRIMARY KEY (tenant, session_key, instance));
CREATE TABLE IF NOT EXISTS module_executors_outbox (
  bid TEXT NOT NULL, n INTEGER NOT NULL, cid TEXT NOT NULL, op TEXT NOT NULL, turn_id TEXT, state TEXT NOT NULL,
  body_json TEXT NOT NULL, result_json TEXT, at INTEGER NOT NULL,
  PRIMARY KEY (bid, n), UNIQUE (bid, cid));
CREATE TABLE IF NOT EXISTS module_executors_cursors (
  bid TEXT PRIMARY KEY, jid TEXT, applied_x INTEGER NOT NULL DEFAULT 0, log_seq INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS module_executors_observed (
  tenant TEXT NOT NULL, machine_id TEXT NOT NULL, rev INTEGER NOT NULL, list_json TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (tenant, machine_id));
CREATE TABLE IF NOT EXISTS module_executors_observe (
  tenant TEXT NOT NULL, session_key TEXT NOT NULL, machine_id TEXT NOT NULL, harness TEXT NOT NULL, native_ids TEXT NOT NULL,
  adopted_by TEXT, adopted_at INTEGER NOT NULL, ended_at INTEGER, forgotten_at INTEGER,
  PRIMARY KEY (tenant, session_key));
CREATE TABLE IF NOT EXISTS module_executors_skill_set (
  tenant TEXT PRIMARY KEY, version TEXT NOT NULL, skills_json TEXT NOT NULL, published_at INTEGER NOT NULL, published_by TEXT);
CREATE TABLE IF NOT EXISTS module_executors_skill_reports (
  tenant TEXT NOT NULL, machine_id TEXT NOT NULL, report_json TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (tenant, machine_id));
`;

const created = new WeakSet<KernelDatabase>();

/** Create the tables once per database object. */
export function ensureTables(db: KernelDatabase): void {
  if (created.has(db)) return;
  db.exec(DDL);
  // `exec_json` (what the machine's last `hello` said of itself: its default directory and features; session.placement) came later.
  const cols = (db.prepare('PRAGMA table_info(module_executors_machines)').all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes('exec_json')) db.exec('ALTER TABLE module_executors_machines ADD COLUMN exec_json TEXT');
  // A kept list's `stale` (the executor's scans fail, or it has not listed yet since it started) and the scan it is from came later.
  const obsCols = (db.prepare('PRAGMA table_info(module_executors_observed)').all() as { name: string }[]).map((c) => c.name);
  if (!obsCols.includes('stale_json')) db.exec('ALTER TABLE module_executors_observed ADD COLUMN stale_json TEXT');
  if (!obsCols.includes('scanned_at')) db.exec('ALTER TABLE module_executors_observed ADD COLUMN scanned_at INTEGER');
  created.add(db);
}

export type MachineState = 'invited' | 'pending' | 'approved' | 'revoked';

export interface MachineRow {
  tenant: string;
  machine_id: string;
  name: string;
  state: MachineState;
  hostname: string | null;
  created_at: number;
  approved_at: number | null;
  approved_by: string | null;
  last_seen: number | null;
  revoked_at: number | null;
  sync_n: number;
  /** Absent from the single-machine lookups (`MACHINE_COLUMNS`). */
  inventory_json?: string | null;
  link_epoch: number;
  /** `{ defaultCwd?, features? }` from the machine's last `hello` (absent before its first one since). */
  exec_json?: string | null;
}

export interface InviteRow {
  code_hash: string;
  tenant: string;
  machine_id: string;
  name: string;
  created_by: string | null;
  created_at: number;
  expires_at: number;
  preapproved: number;
  join_nonce: string | null;
  joined_at: number | null;
  hostname: string | null;
  address: string | null;
  used_at: number | null;
  approved_at: number | null;
  approved_by: string | null;
  rejected_json: string | null;
}

export interface SessionRow {
  tenant: string;
  session_key: string;
  instance: string;
  machine_id: string;
  bid: string;
  esid: string | null;
  native_id: string | null;
  pinned_at: number;
}

/**
 * An outbox row's state (§7.1): `queued` → `sent` → `accepted` (a turn the executor took) →
 * `done`; `failed` (refused, a known outcome); `lost` (the outcome is unknown, never resent);
 * `abandoned` (a `startTurn` the executor never got, whose turn the log settled first: never sent).
 */
export type OutboxState = 'queued' | 'sent' | 'accepted' | 'done' | 'failed' | 'lost' | 'abandoned';

export interface OutboxRow {
  bid: string;
  n: number;
  cid: string;
  op: string;
  turn_id: string | null;
  state: OutboxState;
  body_json: string;
  result_json: string | null;
  at: number;
}

export interface CursorRow {
  bid: string;
  jid: string | null;
  applied_x: number;
  log_seq: number;
  at: number;
}

export interface ObserveRow {
  tenant: string;
  session_key: string;
  machine_id: string;
  harness: string;
  native_ids: string;
  adopted_by: string | null;
  adopted_at: number;
  ended_at: number | null;
  forgotten_at: number | null;
}
