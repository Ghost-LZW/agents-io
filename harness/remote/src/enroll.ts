import {
  EXEC_JOIN,
  EXEC_JOIN_REFUSALS,
  EXEC_PATH,
  execInviteLink,
  execMachineToken,
  parseExecBearer,
  parseExecMachineToken,
  type ExecJoinGranted,
  type ExecJoinPending,
  type ExecJoinRefusal,
  type ExecJoinRefused,
  type ExecJoinRequest,
  type KernelDatabase,
  type KernelStatement,
} from '@agents-io/protocol';
import { newInviteCode, newMachineId, newSecret, sameHash, sha256 } from './ids.js';
import { MACHINE_COLUMNS, TENANT, statements, type InviteRow, type MachineRow } from './tables.js';

/*
 * Enrollment (docs/design/host-executor §4.1, §4.2): the owner invites a machine by name and gets
 * a link; the machine joins with it (one long-polled request); the owner approves it with one tap
 * (CLI, console or a card); the machine's next poll gets its token. The host keeps the SHA-256 of
 * invite codes and machine tokens, never the values. A token is then checked at every upgrade.
 */

/** A machine name: what the owner calls it in config (`machines.<name>`, `harnesses.<x>.machine`). */
export const MACHINE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** A refusal of an owner's command (invite, approve, reject), with a message that says what to do. */
export class EnrollError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** One answer of the join endpoint: an HTTP status and its JSON body. */
export type JoinAnswer =
  | { status: 202; body: ExecJoinPending }
  | { status: 200; body: ExecJoinGranted }
  | { status: 400 | 404 | 409 | 410 | 403; body: ExecJoinRefused };

/** What `aio executor list` shows of a machine. */
export interface MachineView {
  name: string;
  machineId: string;
  state: MachineRow['state'];
  hostname?: string;
  /** Of the newest invite's join: the address it came from, and since when it waits for approval. */
  address?: string;
  pendingSince?: number;
  inviteExpiresAt?: number;
  lastSeen?: number;
}

export type AuthResult = { ok: true; machine: MachineRow } | { ok: false; status: 401 | 403; machineId?: string };

export interface EnrollOptions {
  hostId(): string;
  /** Where invite links point and executors dial (`executors.publicUrl`); undefined while the listener does not run. */
  publicUrl(): string | undefined;
  now?(): number;
  audit?(machineId: string, what: string, data: Record<string, unknown>): void;
  /** A join now waits for the owner (the first poll of a join that is not approved yet): the approve card goes out. */
  onWaiting?(j: WaitingJoin): void;
}

/** A join that waits for the owner's approval, as the approve card shows it. */
export interface WaitingJoin {
  machineId: string;
  name: string;
  hostname: string;
  address: string;
  /** When it came: one card per waiting join. */
  joinedAt: number;
  /** The machine was approved before (a re-join, §4.6): approving hands it its sessions. */
  rejoin: boolean;
}

export class Enrollment {
  private readonly waiters = new Map<string, Set<() => void>>();
  private readonly now: () => number;
  /** Cached `list()` view: the machines list is read on every placement and poll, and each
   *  rebuild issues a query (plus an invite query) per machine. Dropped on every enrollment
   *  write; host-side last-seen/link writes call {@link invalidateList} too. A short TTL also
   *  revalidates time-based invite expiry without a write. */
  private listCache: MachineView[] | undefined;
  private listCacheAt = 0;
  private static readonly LIST_TTL_MS = 5_000;

  constructor(
    private readonly db: KernelDatabase,
    private readonly o: EnrollOptions,
  ) {
    this.now = o.now ?? Date.now;
    this.q = statements(db);
  }

  private readonly q: (sql: string) => KernelStatement;

  /** Drop the cached machine list after a write that changes machine rows or invites. */
  invalidateList(): void {
    this.listCache = undefined;
    this.listCacheAt = 0;
  }

  machineByName(name: string): MachineRow | undefined {
    return this.q(`SELECT ${MACHINE_COLUMNS} FROM module_executors_machines WHERE tenant = ? AND name = ?`).get(TENANT, name) as MachineRow | undefined;
  }

  machineById(machineId: string): MachineRow | undefined {
    return this.q(`SELECT ${MACHINE_COLUMNS} FROM module_executors_machines WHERE tenant = ? AND machine_id = ?`).get(TENANT, machineId) as MachineRow | undefined;
  }

  /**
   * An invite link for `name`, valid `EXEC_JOIN.inviteTtlMs`. A name that exists keeps its
   * `machineId` (a re-join, §4.6). `approved`: the first join gets its token at once (trade-off:
   * whoever uses the link first gets the machine).
   */
  invite(name: string, o: { approved?: boolean; by?: string } = {}): { link: string; machineId: string; expiresAt: number; rejoin: boolean } {
    if (!MACHINE_NAME.test(name)) throw new EnrollError('invalid', `a machine name is letters, digits, '.', '_' and '-' (at most 64), starting with a letter or digit: ${JSON.stringify(name)}`);
    const publicUrl = this.o.publicUrl();
    if (!publicUrl) throw new EnrollError('unavailable', 'the executors listener is not running (the executors section of the config)');
    const now = this.now();
    let m = this.machineByName(name);
    const rejoin = m !== undefined;
    if (!m) {
      const machineId = newMachineId();
      this.db.prepare('INSERT INTO module_executors_machines (tenant, machine_id, name, state, created_at) VALUES (?, ?, ?, ?, ?)').run(TENANT, machineId, name, 'invited', now);
      m = this.machineByName(name)!;
    }
    const code = newInviteCode();
    const expiresAt = now + EXEC_JOIN.inviteTtlMs;
    this.db
      .prepare(
        'INSERT INTO module_executors_invites (code_hash, tenant, machine_id, name, created_by, created_at, expires_at, preapproved, approved_at, approved_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(sha256(code), TENANT, m.machine_id, name, o.by ?? null, now, expiresAt, o.approved ? 1 : 0, o.approved ? now : null, o.approved ? (o.by ?? null) : null);
    this.o.audit?.(m.machine_id, 'invited', { name, by: o.by ?? null, preapproved: o.approved === true, rejoin });
    this.invalidateList();
    return { link: execInviteLink(publicUrl, code), machineId: m.machine_id, expiresAt, rejoin };
  }

  /**
   * The host's own machine (`executors.local`, docs/design/session-placement §5.3): its row made
   * approved without an invite or a join (its executor is the host's child on the same machine),
   * and a fresh token for it, written by the host into the child's state (0600). Undefined when the
   * owner revoked it: a revoked `local` stays off.
   */
  localMachine(name: string, hostname: string): { machineId: string; token: string } | undefined {
    const now = this.now();
    let m = this.machineByName(name);
    if (m && (m.state === 'revoked' || m.revoked_at !== null)) return undefined;
    if (!m) {
      this.db.prepare("INSERT INTO module_executors_machines (tenant, machine_id, name, state, created_at, approved_at, approved_by, hostname) VALUES (?, ?, ?, 'approved', ?, ?, ?, ?)").run(TENANT, newMachineId(), name, now, now, 'aio serve (this machine)', hostname);
      m = this.machineByName(name)!;
      this.o.audit?.(m.machine_id, 'approved', { name, by: 'aio serve (this machine)', hostname, local: true });
    } else if (m.state !== 'approved') {
      this.db.prepare("UPDATE module_executors_machines SET state = 'approved', approved_at = COALESCE(approved_at, ?), approved_by = COALESCE(approved_by, ?), hostname = ? WHERE tenant = ? AND machine_id = ?").run(now, 'aio serve (this machine)', hostname, TENANT, m.machine_id);
    }
    const token = execMachineToken(m.machine_id, newSecret());
    this.db
      .prepare('INSERT INTO module_executors_tokens (machine_id, token_hash, dial_token, issued_at) VALUES (?, ?, ?, ?) ON CONFLICT (machine_id) DO UPDATE SET token_hash = excluded.token_hash, dial_token = excluded.dial_token, issued_at = excluded.issued_at')
      .run(m.machine_id, sha256(token), `aiod_${newSecret()}`, now);
    this.invalidateList();
    return { machineId: m.machine_id, token };
  }

  /**
   * `aio executor approve local` after the owner revoked it (`executors.local`): the host's own
   * machine is approved again, with no invite or join (its executor is the host's child); its token
   * is minted at the child's next start. Undefined when that row is not revoked.
   */
  reenableLocal(name: string, hostname: string, by?: string): { machineId: string; hostname: string } | undefined {
    const m = this.machineByName(name);
    if (!m || (m.state !== 'revoked' && m.revoked_at === null)) return undefined;
    const now = this.now();
    this.db.prepare("UPDATE module_executors_machines SET state = 'approved', approved_at = ?, approved_by = ?, hostname = ?, revoked_at = NULL WHERE tenant = ? AND machine_id = ?").run(now, by ?? null, hostname, TENANT, m.machine_id);
    this.o.audit?.(m.machine_id, 'approved', { name, by: by ?? null, hostname, local: true });
    this.invalidateList();
    return { machineId: m.machine_id, hostname };
  }

  /** The owner's one tap: the newest join of `name`'s invites that waits gets its token at its next poll. */
  approve(name: string, by?: string): { machineId: string; hostname?: string; address?: string } {
    const { m, inv } = this.waiting(name);
    const now = this.now();
    this.db.prepare('UPDATE module_executors_invites SET approved_at = ?, approved_by = ? WHERE code_hash = ?').run(now, by ?? null, inv.code_hash);
    this.db.prepare("UPDATE module_executors_machines SET state = 'approved', approved_at = ?, approved_by = ?, hostname = ?, revoked_at = NULL WHERE tenant = ? AND machine_id = ?").run(now, by ?? null, inv.hostname, TENANT, m.machine_id);
    this.o.audit?.(m.machine_id, 'approved', { name, by: by ?? null, hostname: inv.hostname, address: inv.address });
    this.wake(inv.code_hash);
    this.invalidateList();
    return { machineId: m.machine_id, ...(inv.hostname ? { hostname: inv.hostname } : {}), ...(inv.address ? { address: inv.address } : {}) };
  }

  /** Clears the waiting join: the same link works for the right machine; the turned-away one's polls get `403 rejected`. */
  reject(name: string, by?: string): { machineId: string } {
    const { m, inv } = this.waiting(name);
    const rejected = [...(inv.rejected_json ? (JSON.parse(inv.rejected_json) as string[]) : []), inv.join_nonce!];
    this.db
      .prepare('UPDATE module_executors_invites SET join_nonce = NULL, joined_at = NULL, hostname = NULL, address = NULL, rejected_json = ? WHERE code_hash = ?')
      .run(JSON.stringify(rejected.slice(-16)), inv.code_hash);
    if (m.state === 'pending') this.db.prepare("UPDATE module_executors_machines SET state = 'invited' WHERE tenant = ? AND machine_id = ?").run(TENANT, m.machine_id);
    this.o.audit?.(m.machine_id, 'rejected', { name, by: by ?? null, hostname: inv.hostname, address: inv.address });
    this.wake(inv.code_hash);
    this.invalidateList();
    return { machineId: m.machine_id };
  }

  /**
   * `aio executor revoke <name>` (§4.5): its token is deleted and it is marked revoked, so its next
   * upgrade gets 403; its invites that are not used up expire now, so no old link brings it back.
   * A re-join (a new invite, approved) does. The caller closes its live link.
   */
  revoke(name: string, by?: string): { machineId: string } {
    const m = this.machineByName(name);
    if (!m) throw new EnrollError('unknown_machine', `no machine is called ${name}`);
    const now = this.now();
    this.db.prepare("UPDATE module_executors_machines SET state = 'revoked', revoked_at = ? WHERE tenant = ? AND machine_id = ?").run(now, TENANT, m.machine_id);
    this.db.prepare('DELETE FROM module_executors_tokens WHERE machine_id = ?').run(m.machine_id);
    this.db.prepare('UPDATE module_executors_invites SET expires_at = ? WHERE tenant = ? AND machine_id = ? AND used_at IS NULL AND expires_at > ?').run(now, TENANT, m.machine_id, now);
    this.o.audit?.(m.machine_id, 'revoked', { name, by: by ?? null });
    this.invalidateList();
    return { machineId: m.machine_id };
  }

  /** The join waiting as `name` now, if any (for the approve card). */
  waitingJoin(machineId: string): WaitingJoin | undefined {
    const m = this.machineById(machineId);
    const inv = m ? this.waitingInvite(machineId) : undefined;
    if (!m || !inv || inv.joined_at === null) return undefined;
    return { machineId, name: m.name, hostname: inv.hostname ?? '', address: inv.address ?? '', joinedAt: inv.joined_at, rejoin: m.approved_at !== null };
  }

  /** Every machine, by name, with the join that waits for the owner (any of its open invites), else its newest invite. */
  list(): MachineView[] {
    if (this.listCache && this.now() - this.listCacheAt < Enrollment.LIST_TTL_MS) return this.listCache;
    const rows = this.q(
      'SELECT machine_id, name, state, hostname, last_seen FROM module_executors_machines WHERE tenant = ? ORDER BY name',
    ).all(TENANT) as unknown as Pick<MachineRow, 'machine_id' | 'name' | 'state' | 'hostname' | 'last_seen'>[];
    const latestInvite = this.q(
      'SELECT hostname, address, joined_at, used_at, expires_at FROM module_executors_invites WHERE tenant = ? AND machine_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
    );
    const out = rows.map((m) => {
      const pending = this.waitingInvite(m.machine_id);
      const inv = pending ?? (latestInvite.get(TENANT, m.machine_id) as Pick<InviteRow, 'hostname' | 'address' | 'joined_at' | 'used_at' | 'expires_at'> | undefined);
      return {
        name: m.name,
        machineId: m.machine_id,
        state: m.state,
        ...(m.hostname ? { hostname: m.hostname } : pending?.hostname ? { hostname: pending.hostname } : {}),
        ...(inv?.address ? { address: inv.address } : {}),
        ...(pending && pending.joined_at !== null ? { pendingSince: pending.joined_at } : {}),
        ...(inv && inv.used_at === null ? { inviteExpiresAt: inv.expires_at } : {}),
        ...(m.last_seen !== null ? { lastSeen: m.last_seen } : {}),
      };
    });
    this.listCache = out;
    this.listCacheAt = this.now();
    return out;
  }

  /**
   * One join request (`POST <invite link>`), answered at once unless it waits for the owner: then
   * it waits up to `pollMs` (default `EXEC_JOIN.pollMs`) for an approve or reject, and answers
   * `202` again when neither came. `signal`: the client went away.
   */
  async join(code: string, req: ExecJoinRequest, address: string, o: { pollMs?: number; signal?: AbortSignal } = {}): Promise<JoinAnswer> {
    const first = this.joinOnce(code, req, address);
    if (first.status !== 202) return first;
    const pollMs = o.pollMs ?? EXEC_JOIN.pollMs;
    if (pollMs <= 0 || o.signal?.aborted) return first;
    const hash = sha256(code);
    await new Promise<void>((resolve) => {
      const set = this.waiters.get(hash) ?? new Set();
      this.waiters.set(hash, set);
      const done = () => {
        clearTimeout(timer);
        set.delete(done);
        if (!set.size) this.waiters.delete(hash);
        o.signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, pollMs);
      set.add(done);
      o.signal?.addEventListener('abort', done, { once: true });
    });
    return this.joinOnce(code, req, address);
  }

  /**
   * The machine a token names, checked: unknown or wrong token 401, revoked 403. The first
   * connection with a delivered token uses its invite up.
   */
  authenticate(authorization: string | undefined): AuthResult {
    const token = parseExecBearer(authorization);
    const parts = token === undefined ? undefined : parseExecMachineToken(token);
    if (!token || !parts) return { ok: false, status: 401 };
    const m = this.machineById(parts.machineId);
    if (!m) return { ok: false, status: 401 };
    if (m.revoked_at !== null || m.state === 'revoked') return { ok: false, status: 403, machineId: m.machine_id };
    const t = this.db.prepare('SELECT token_hash, issued_at FROM module_executors_tokens WHERE machine_id = ?').get(m.machine_id) as { token_hash: string; issued_at: number } | undefined;
    if (!t || !sameHash(sha256(token), t.token_hash) || m.state !== 'approved') return { ok: false, status: 401, machineId: m.machine_id };
    this.db
      .prepare('UPDATE module_executors_invites SET used_at = ? WHERE tenant = ? AND machine_id = ? AND used_at IS NULL AND join_nonce IS NOT NULL AND approved_at IS NOT NULL AND approved_at <= ?')
      .run(this.now(), TENANT, m.machine_id, t.issued_at);
    this.invalidateList();
    return { ok: true, machine: m };
  }

  /** The dial token the host presents to a machine that listens (§4.3). */
  dialToken(machineId: string): string | undefined {
    return (this.db.prepare('SELECT dial_token FROM module_executors_tokens WHERE machine_id = ?').get(machineId) as { dial_token: string } | undefined)?.dial_token;
  }

  private joinOnce(code: string, req: ExecJoinRequest, address: string): JoinAnswer {
    const now = this.now();
    const inv = this.db.prepare('SELECT * FROM module_executors_invites WHERE code_hash = ?').get(sha256(code)) as InviteRow | undefined;
    if (!inv) return refused('unknown_code', 'this invite link is not known to the host');
    if (now >= inv.expires_at) return refused('expired', `the invite expired; run aio executor invite ${inv.name} again on the host`);
    if (inv.used_at !== null) return refused('code_used', 'this invite link was used already');
    const rejected = inv.rejected_json ? (JSON.parse(inv.rejected_json) as string[]) : [];
    if (rejected.includes(req.joinNonce)) return refused('rejected', 'the owner rejected this machine');
    if (inv.join_nonce === null) {
      this.db.prepare('UPDATE module_executors_invites SET join_nonce = ?, joined_at = ?, hostname = ?, address = ? WHERE code_hash = ?').run(req.joinNonce, now, req.hostname, address, inv.code_hash);
      this.db.prepare("UPDATE module_executors_machines SET state = 'pending' WHERE tenant = ? AND machine_id = ? AND state = 'invited'").run(TENANT, inv.machine_id);
      this.o.audit?.(inv.machine_id, 'joined', { name: inv.name, hostname: req.hostname, address, os: req.os, exec: req.exec.version, harnesses: req.harnesses });
      if (inv.approved_at === null) {
        const m = this.machineById(inv.machine_id);
        try {
          this.o.onWaiting?.({ machineId: inv.machine_id, name: inv.name, hostname: req.hostname, address, joinedAt: now, rejoin: (m?.approved_at ?? null) !== null });
        } catch {
          // the card is extra: the join waits all the same (aio executor list shows it)
        }
      }
      this.invalidateList();
    } else if (inv.join_nonce !== req.joinNonce) {
      return refused('code_used', 'another machine is joining with this invite link');
    }
    const hostId = this.o.hostId();
    const pending: JoinAnswer = { status: 202, body: { machineId: inv.machine_id, hostId, state: 'pending', name: inv.name } };
    if (inv.approved_at === null) return pending;
    const publicUrl = this.o.publicUrl();
    if (!publicUrl) return pending;
    // Approved: fresh tokens at every such answer, so a lost answer is replaced by the next poll's.
    const token = execMachineToken(inv.machine_id, newSecret());
    const dialToken = `aiod_${newSecret()}`;
    this.db
      .prepare('INSERT INTO module_executors_tokens (machine_id, token_hash, dial_token, issued_at) VALUES (?, ?, ?, ?) ON CONFLICT (machine_id) DO UPDATE SET token_hash = excluded.token_hash, dial_token = excluded.dial_token, issued_at = excluded.issued_at')
      .run(inv.machine_id, sha256(token), dialToken, now);
    this.db
      .prepare("UPDATE module_executors_machines SET state = 'approved', approved_at = COALESCE(approved_at, ?), approved_by = COALESCE(approved_by, ?), hostname = ?, revoked_at = NULL WHERE tenant = ? AND machine_id = ?")
      .run(now, inv.approved_by, req.hostname, TENANT, inv.machine_id);
    this.invalidateList();
    return { status: 200, body: { machineId: inv.machine_id, hostId, wsUrl: wsUrlOf(publicUrl), token, dialToken } };
  }

  /**
   * The newest join that waits for the owner among all of a machine's open invites (the owner may
   * have made a second link and the machine used the first).
   */
  private waitingInvite(machineId: string): InviteRow | undefined {
    return this.db
      .prepare('SELECT * FROM module_executors_invites WHERE tenant = ? AND machine_id = ? AND join_nonce IS NOT NULL AND approved_at IS NULL AND used_at IS NULL AND expires_at > ? ORDER BY joined_at DESC, rowid DESC LIMIT 1')
      .get(TENANT, machineId, this.now()) as InviteRow | undefined;
  }

  /** The join waiting as `name`, or a refusal that says what to do. */
  private waiting(name: string): { m: MachineRow; inv: InviteRow } {
    const m = this.machineByName(name);
    if (!m) throw new EnrollError('unknown_machine', `no machine is called ${name}: aio executor invite ${name} first`);
    const inv = this.waitingInvite(m.machine_id);
    if (inv) return { m, inv };
    const newest = this.db.prepare('SELECT * FROM module_executors_invites WHERE tenant = ? AND machine_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(TENANT, m.machine_id) as InviteRow | undefined;
    if (newest && newest.join_nonce !== null && newest.approved_at === null && newest.used_at === null) throw new EnrollError('expired', `the invite expired; run aio executor invite ${name} again`);
    throw new EnrollError('not_joined', `nothing waits for approval as ${name}: run aio exec join <link> on that machine with the link of aio executor invite ${name}`);
  }

  private wake(hash: string): void {
    for (const w of [...(this.waiters.get(hash) ?? [])]) w();
  }
}

function refused(code: ExecJoinRefusal, message: string): JoinAnswer {
  return { status: EXEC_JOIN_REFUSALS[code], body: { error: { code, message } } };
}

/** `http(s)://h:p/prefix` → `ws(s)://h:p/prefix/executor`. */
export function wsUrlOf(publicUrl: string): string {
  return `${publicUrl.replace(/\/+$/, '').replace(/^http/, 'ws')}${EXEC_PATH}`;
}
