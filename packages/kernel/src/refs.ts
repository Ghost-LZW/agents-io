import { randomBytes } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { RefTarget } from '@agents-io/protocol';

/*
 * Handles (docs/design/session-references §3.4; docs/HOSTS.md §4.28; INVARIANTS RF-9): `rf_` and
 * 10 base32 characters, a row `{ id, holder, target, createdAt, lastUsedAt }` in the host's
 * database, one per (holder, target): a second read of the same target by the same holder reuses
 * it. The holder is the reader (`person:<principal>` for a person; a session holder,
 * `session:<key>`, comes with references on input). A row carries no content: the target is named
 * (a session key, or machine/kind/native id), never a title or a text. Minted only when something
 * was read (the caller asks after the read succeeded), never by a listing or a refused read.
 * Bounds: kept `keepDays` (90) after its last use; at most `max` (20000) rows, the least recently
 * used dropped first; a holder's rows go with it (`dropHolder`). A dropped handle is not found
 * (`not_allowed` to the reader); reading the target again mints a new one.
 */

export const REFS_KEEP_DAYS = 90;
export const REFS_MAX = 20_000;

/** Crockford's base32, lower case (no i, l, o, u). */
const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';

/** A new handle: `rf_` and 10 random base32 characters (50 bits). */
export function newHandle(): string {
  const b = randomBytes(10);
  let s = 'rf_';
  for (let i = 0; i < 10; i++) s += ALPHABET[b[i]! & 31];
  return s;
}

/** A target's name in the table: `session:<key>` or `native:<machine>/<kind>/<native id>` (pane and observed targets are resolved to one of these first). */
export function targetName(t: RefTarget): string {
  if ('session' in t) return `session:${t.session}`;
  if ('nativeId' in t) return `native:${t.machine}/${t.kind}/${t.nativeId}`;
  if ('pane' in t) return `pane:${t.machine}/${t.pane.server ?? ''}/${t.pane.id}`;
  return `observed:${t.machine}/${t.observed}`;
}

export interface RefRow {
  id: string;
  holder: string;
  target: RefTarget;
  createdAt: number;
  lastUsedAt: number;
}

const DDL = `CREATE TABLE IF NOT EXISTS refs (
  id TEXT PRIMARY KEY, holder TEXT NOT NULL, target TEXT NOT NULL, target_json TEXT NOT NULL,
  created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL, UNIQUE (holder, target)
)`;

type Raw = { id: string; holder: string; target: string; target_json: string; created_at: number; last_used_at: number };

export class RefHandles {
  private readonly q: Record<'byId' | 'byPair' | 'insert' | 'touch' | 'expire' | 'count' | 'lru' | 'dropHolder', StatementSync>;
  private readonly keepMs: number;
  private readonly max: number;
  private readonly now: () => number;

  constructor(
    db: DatabaseSync,
    o: { keepDays?: number; max?: number; now?: () => number } = {},
  ) {
    db.exec(DDL);
    db.exec('CREATE INDEX IF NOT EXISTS refs_lru ON refs (last_used_at, id)');
    this.keepMs = (o.keepDays ?? REFS_KEEP_DAYS) * 86_400_000;
    this.max = o.max ?? REFS_MAX;
    this.now = o.now ?? Date.now;
    this.q = {
      byId: db.prepare('SELECT * FROM refs WHERE id = ?'),
      byPair: db.prepare('SELECT * FROM refs WHERE holder = ? AND target = ?'),
      insert: db.prepare('INSERT INTO refs (id, holder, target, target_json, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?)'),
      touch: db.prepare('UPDATE refs SET last_used_at = ? WHERE id = ?'),
      expire: db.prepare('DELETE FROM refs WHERE last_used_at < ?'),
      count: db.prepare('SELECT COUNT(*) AS n FROM refs'),
      lru: db.prepare('DELETE FROM refs WHERE id IN (SELECT id FROM refs ORDER BY last_used_at ASC, id ASC LIMIT ?)'),
      dropHolder: db.prepare('DELETE FROM refs WHERE holder = ?'),
    };
  }

  /**
   * The holder's handle of a target, its use recorded: the one it has, else a new one (the bounds
   * applied first: what is past its age goes, then the least recently used past the count). Called
   * only once something of the target was read.
   */
  mint(holder: string, target: RefTarget): string {
    const now = this.now();
    const name = targetName(target);
    const had = this.q.byPair.get(holder, name) as Raw | undefined;
    if (had && had.last_used_at >= now - this.keepMs) {
      this.q.touch.run(now, had.id);
      return had.id;
    }
    this.q.expire.run(now - this.keepMs);
    const n = (this.q.count.get() as { n: number }).n;
    if (n >= this.max) this.q.lru.run(n - this.max + 1);
    for (;;) {
      const id = newHandle();
      if (this.q.byId.get(id)) continue;
      this.q.insert.run(id, holder, name, JSON.stringify(target), now, now);
      return id;
    }
  }

  /** A handle's row, undefined when there is none (never minted, dropped, or past its age). */
  get(id: string): RefRow | undefined {
    const r = this.q.byId.get(id) as Raw | undefined;
    if (!r || r.last_used_at < this.now() - this.keepMs) return undefined;
    return { id: r.id, holder: r.holder, target: JSON.parse(r.target_json) as RefTarget, createdAt: r.created_at, lastUsedAt: r.last_used_at };
  }

  /** A handle was used: its age starts again. */
  touch(id: string): void {
    this.q.touch.run(this.now(), id);
  }

  /** The holder's handles go (a holder session removed). */
  dropHolder(holder: string): number {
    return Number(this.q.dropHolder.run(holder).changes);
  }

  count(): number {
    return (this.q.count.get() as { n: number }).n;
  }
}
