import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { rmSync } from 'node:fs';
import { chmod, mkdir, readFile, readdir, rename, rm, rmdir, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  BLOB_FRAME_MAX_BYTES,
  CLIENT_KEY_SCOPES,
  mediaBlocks,
  type ClientKeyBounds,
  type ClientKeyScope,
  type ContentBlock,
  type HostBlobPutResult,
  type HostRequestFrame,
  type Origin,
} from '@agents-io/protocol';
import { BlobTooLargeError, parseBlobRef, type FsBlobStore } from '@agents-io/session';
import type { LogFn, Outcome } from './gateway.js';
import type { Peer } from './local-server.js';
import type { DaemonRecords } from './records.js';

/*
 * Scoped client keys (`aioc_<id>_<secret>`, INVARIANTS CK-1..CK-4).
 *
 * A scoped client key authenticates on `/ws` only (403 on every `/api/*` admin HTTP route),
 * speaks an explicit allowlist of client frames (plus `blob.put` when `blobs:put` is granted),
 * is strictly bound to one tenant (each tenant has its own SQLite DB and store), and is bounded
 * per key and in total for live connections, frames/sec, and uploaded blob bytes.
 *
 * Only the SHA-256 digest of each key is persisted in SQLite (`daemon_client_keys`). The secret is
 * returned once on `issue` and `rotate`, never stored, listed, or logged.
 */

/** Every scoped client key starts with this prefix: `aioc_<id>_<secret>`. */
export const CLIENT_KEY_PREFIX = 'aioc_';

/**
 * A scoped client key id: lowercase letters, digits, `.` and `-` (1..64 chars, no `_`, no `..`),
 * so `aioc_<id>_<secret>` splits unambiguously at the first `_` after the prefix and `<id>` is
 * safe as a single path segment.
 */
export const CLIENT_KEY_ID = /^[a-z0-9][a-z0-9.-]{0,63}$/;

export function isValidClientKeyId(id: string): boolean {
  return CLIENT_KEY_ID.test(id) && !id.includes('..') && !id.endsWith('.');
}

const VALID_SCOPES = new Set<string>(CLIENT_KEY_SCOPES);
const ZERO_DIGEST = Buffer.alloc(32);

export type ClientKeyErrorCode = 'invalid_client_id' | 'key_exists' | 'unknown_client' | 'invalid_scope' | 'invalid_bounds';

export class ClientKeyError extends Error {
  constructor(
    readonly code: ClientKeyErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** Verified scoped client key metadata attached to an authenticated `/ws` connection. Never contains hash or secret. */
export interface VerifiedClientKey {
  readonly id: string;
  /** First 12 hex digits of the key's SHA-256 digest: what listings and logs name it by. */
  readonly keyId: string;
  readonly scopes: ReadonlySet<ClientKeyScope>;
  readonly scopeList: readonly ClientKeyScope[];
  readonly bounds?: ClientKeyBounds;
  readonly label?: string;
  readonly createdAt: number;
  readonly rotatedAt?: number;
}

/** A newly issued or rotated key as returned once. */
export interface IssuedClientKey {
  readonly id: string;
  /** Full secret key (`aioc_<id>_<secret>`). Returned once, never persisted. */
  readonly key: string;
  readonly keyId: string;
  readonly scopes: ClientKeyScope[];
  readonly bounds?: ClientKeyBounds;
  readonly label?: string;
  readonly createdAt: number;
  readonly rotatedAt?: number;
}

export interface StoredClientKeySummary {
  readonly id: string;
  readonly keyId: string;
  readonly scopes: ClientKeyScope[];
  readonly bounds?: ClientKeyBounds;
  readonly label?: string;
  readonly createdAt: number;
  readonly rotatedAt?: number;
}

const digest = (token: string) => createHash('sha256').update(token).digest();
const keyIdOf = (hash: string) => hash.slice(0, 12);

/** Origin stamped on frames sent by scoped client key `id`. Never carries `owner` label and is never `host`. */
export function clientKeyOrigin(id: string): Origin {
  return {
    kind: 'system',
    principal: { id: `client:${id}`, labels: ['client'] },
    evidence: 'device_only',
    via: `client:${id}`,
    adapter: 'client',
  };
}

/** Extract the scoped client key id from an origin created by `clientKeyOrigin`, or undefined. */
export function clientKeyIdOfOrigin(origin: Origin | undefined): string | undefined {
  if (!origin || origin.kind !== 'system' || origin.adapter !== 'client') return undefined;
  const pid = origin.principal?.id;
  if (!pid || !pid.startsWith('client:')) return undefined;
  const id = pid.slice('client:'.length);
  return id.length > 0 ? id : undefined;
}

/** Normalize and validate an explicit allowlist of client key scopes. */
export function normalizeClientKeyScopes(scopes: readonly string[]): ClientKeyScope[] {
  const out: ClientKeyScope[] = [];
  const seen = new Set<string>();
  for (const s of scopes) {
    if (!VALID_SCOPES.has(s)) {
      throw new ClientKeyError('invalid_scope', `unknown client key scope ${JSON.stringify(s)} (valid: ${CLIENT_KEY_SCOPES.join(', ')})`);
    }
    if (!seen.has(s)) {
      seen.add(s);
      out.push(s as ClientKeyScope);
    }
  }
  return out;
}

/** Normalize and validate optional bounds on `sessions:create` / `session.config.set`. */
export function normalizeClientKeyBounds(bounds: ClientKeyBounds | undefined): ClientKeyBounds | undefined {
  if (!bounds) return undefined;
  const dedupeList = (arr: readonly string[] | undefined, field: string): string[] | undefined => {
    if (arr === undefined) return undefined;
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of arr) {
      if (typeof raw !== 'string' || !raw.trim()) {
        throw new ClientKeyError('invalid_bounds', `bounds.${field} entries must be non-empty strings`);
      }
      const v = raw.trim();
      if (!seen.has(v)) {
        seen.add(v);
        out.push(v);
      }
    }
    return out;
  };
  const out: ClientKeyBounds = {};
  if (bounds.agents !== undefined) out.agents = dedupeList(bounds.agents, 'agents')!;
  if (bounds.machines !== undefined) out.machines = bounds.machines === '*' ? '*' : dedupeList(bounds.machines, 'machines')!;
  if (bounds.cwdRoots !== undefined) out.cwdRoots = dedupeList(bounds.cwdRoots, 'cwdRoots')!;
  if (bounds.harnesses !== undefined) out.harnesses = dedupeList(bounds.harnesses, 'harnesses')!;
  if (bounds.models !== undefined) out.models = bounds.models === '*' ? '*' : dedupeList(bounds.models, 'models')!;
  if (bounds.permissionModes !== undefined) out.permissionModes = dedupeList(bounds.permissionModes, 'permissionModes')!;
  return Object.keys(out).length > 0 ? out : undefined;
}

function toVerified(r: {
  id: string;
  hash: string;
  scopes: ClientKeyScope[];
  bounds?: ClientKeyBounds;
  label?: string;
  createdAt: number;
  rotatedAt?: number;
}): VerifiedClientKey {
  const validScopes = r.scopes.filter((s): s is ClientKeyScope => VALID_SCOPES.has(s));
  return {
    id: r.id,
    keyId: keyIdOf(r.hash),
    scopes: new Set(validScopes),
    scopeList: validScopes,
    ...(r.bounds !== undefined ? { bounds: r.bounds } : {}),
    ...(r.label !== undefined ? { label: r.label } : {}),
    createdAt: r.createdAt,
    ...(r.rotatedAt !== undefined ? { rotatedAt: r.rotatedAt } : {}),
  };
}

export class ClientKeys {
  private readonly memGen = new Map<string, number>();

  constructor(
    private readonly records: Pick<DaemonRecords, 'clientKeys' | 'putClientKey' | 'delClientKey'> & Partial<Pick<DaemonRecords, 'flag' | 'setFlag'>>,
    private readonly now: () => number = Date.now,
  ) {}

  private genFlag(id: string): string {
    return `client_key_gen:${id}`;
  }

  private readGen(id: string): number {
    if (this.records.flag) {
      const raw = this.records.flag(this.genFlag(id));
      const n = raw !== undefined ? Number(raw) : 0;
      return Number.isInteger(n) && n > 0 ? n : 0;
    }
    return this.memGen.get(id) ?? 0;
  }

  private bumpGen(id: string): number {
    const next = this.readGen(id) + 1;
    if (this.records.setFlag) this.records.setFlag(this.genFlag(id), String(next));
    else this.memGen.set(id, next);
    return next;
  }

  /**
   * Current monotonic generation for active client key `id` (preserved across `rotate`, incremented
   * on `issue` and `revoke` so a re-issued key with the same `id` never inherits sessions from a
   * previously revoked key). Returns `undefined` when no key `id` currently exists.
   */
  generationOf(id: string): number | undefined {
    if (!this.records.clientKeys().some((r) => r.id === id)) return undefined;
    const g = this.readGen(id);
    return g > 0 ? g : 1;
  }

  private assertId(id: string): void {
    if (!isValidClientKeyId(id)) {
      throw new ClientKeyError('invalid_client_id', `client key id ${JSON.stringify(id)} must match ${CLIENT_KEY_ID.source} without ".." or trailing "."`);
    }
  }

  /** Issue a new scoped client key (`aioc_<id>_<secret>`). Refuses `key_exists` if `id` already exists. */
  issue(id: string, opts: { scopes: readonly string[]; bounds?: ClientKeyBounds; label?: string }): IssuedClientKey {
    this.assertId(id);
    if (this.records.clientKeys().some((r) => r.id === id)) {
      throw new ClientKeyError('key_exists', `client key ${id} already exists; rotate replaces its secret or revoke removes it`);
    }
    const scopes = normalizeClientKeyScopes(opts.scopes);
    const bounds = normalizeClientKeyBounds(opts.bounds);
    const label = opts.label?.trim() ? opts.label.trim().slice(0, 200) : undefined;
    const key = `${CLIENT_KEY_PREFIX}${id}_${randomBytes(32).toString('base64url')}`;
    const hash = digest(key).toString('hex');
    const createdAt = this.now();
    this.bumpGen(id);
    this.records.putClientKey({
      id,
      hash,
      scopes,
      ...(bounds !== undefined ? { bounds } : {}),
      ...(label !== undefined ? { label } : {}),
      createdAt,
    });
    return {
      id,
      key,
      keyId: keyIdOf(hash),
      scopes,
      ...(bounds !== undefined ? { bounds } : {}),
      ...(label !== undefined ? { label } : {}),
      createdAt,
    };
  }

  /** Rotate an existing client key: generates a new secret immediately while preserving scopes, bounds, and label. */
  rotate(id: string): IssuedClientKey {
    this.assertId(id);
    const existing = this.records.clientKeys().find((r) => r.id === id);
    if (!existing) {
      throw new ClientKeyError('unknown_client', `no client key ${JSON.stringify(id)}`);
    }
    const key = `${CLIENT_KEY_PREFIX}${id}_${randomBytes(32).toString('base64url')}`;
    const hash = digest(key).toString('hex');
    const rotatedAt = this.now();
    this.records.putClientKey({
      id,
      hash,
      scopes: existing.scopes,
      ...(existing.bounds !== undefined ? { bounds: existing.bounds } : {}),
      ...(existing.label !== undefined ? { label: existing.label } : {}),
      createdAt: existing.createdAt,
      rotatedAt,
    });
    return {
      id,
      key,
      keyId: keyIdOf(hash),
      scopes: existing.scopes,
      ...(existing.bounds !== undefined ? { bounds: existing.bounds } : {}),
      ...(existing.label !== undefined ? { label: existing.label } : {}),
      createdAt: existing.createdAt,
      rotatedAt,
    };
  }

  /** Revoke (delete) a client key and advance its generation; returns whether one existed. */
  revoke(id: string): boolean {
    this.assertId(id);
    const had = this.records.delClientKey(id);
    if (had) this.bumpGen(id);
    return had;
  }

  /**
   * Constant-time verification of `token` against EVERY stored client key digest.
   * Never branches early on prefix, id existence, or match, so wrong, revoked, and unknown keys
   * execute the exact same digest + comparison work (CK-4).
   */
  verify(token: string): VerifiedClientKey | undefined {
    const given = digest(token);
    const rows = this.records.clientKeys();
    if (rows.length === 0) {
      timingSafeEqual(given, ZERO_DIGEST);
      return undefined;
    }
    let found: VerifiedClientKey | undefined;
    for (const r of rows) {
      const hash = r.hash;
      const stored = Buffer.from(hash, 'hex');
      const same = stored.length === given.length && timingSafeEqual(stored, given);
      if (same) {
        found = toVerified({
          id: r.id,
          hash,
          scopes: r.scopes,
          ...(r.bounds !== undefined ? { bounds: r.bounds } : {}),
          ...(r.label !== undefined ? { label: r.label } : {}),
          createdAt: r.createdAt,
          ...(r.rotatedAt !== undefined ? { rotatedAt: r.rotatedAt } : {}),
        });
      }
    }
    return found;
  }

  /** Check that `(id, keyId)` is still the current digest for client key `id` (checked on every frame). */
  current(id: string, keyId: string): VerifiedClientKey | undefined {
    const row = this.records.clientKeys().find((r) => r.id === id);
    if (!row) return undefined;
    const a = Buffer.from(keyIdOf(row.hash), 'utf8');
    const b = Buffer.from(keyId, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) return undefined;
    return toVerified(row);
  }

  /** Lookup metadata for a key id (for runtime policy checks such as permission mode bounds). */
  getById(id: string): VerifiedClientKey | undefined {
    const row = this.records.clientKeys().find((r) => r.id === id);
    return row ? toVerified(row) : undefined;
  }

  /** All stored client keys (metadata + hash prefix only; never the secret or full hash). */
  list(): StoredClientKeySummary[] {
    return this.records.clientKeys().map((r) => ({
      id: r.id,
      keyId: keyIdOf(r.hash),
      scopes: r.scopes.filter((s): s is ClientKeyScope => VALID_SCOPES.has(s)),
      ...(r.bounds !== undefined ? { bounds: r.bounds } : {}),
      ...(r.label !== undefined ? { label: r.label } : {}),
      createdAt: r.createdAt,
      ...(r.rotatedAt !== undefined ? { rotatedAt: r.rotatedAt } : {}),
    }));
  }
}

// ---- Connection & frame-rate limits (CK-4) ----------------------------------

export interface ClientKeyLimits {
  /** Max concurrent `/ws` connections per client key (default 4). */
  maxConnectionsPerKey: number;
  /** Max concurrent `/ws` connections across all client keys on this tenant (default 32). */
  maxTotalConnections: number;
  /** Max frames per second per client key (default 50). */
  maxFramesPerSecondPerKey: number;
  /** Max frames per second across all client keys on this tenant (default 200). */
  maxFramesPerSecondTotal: number;
  /** Max staged + pending blob bytes per client key (default 32 MiB). */
  maxBlobBytesPerKey: number;
  /** Max staged + pending blob bytes across all client keys on this tenant (default 128 MiB). */
  maxBlobBytesTotal: number;
  /** Max staged blob files per client key (default 256). */
  maxBlobFilesPerKey: number;
  /** Staged upload TTL in ms (default 24 h). */
  blobTtlMs: number;
  /** Idle partial upload expiry in ms (default 5 min). */
  blobPartIdleMs: number;
}

export const DEFAULT_CLIENT_KEY_LIMITS: ClientKeyLimits = {
  maxConnectionsPerKey: 4,
  maxTotalConnections: 32,
  maxFramesPerSecondPerKey: 50,
  maxFramesPerSecondTotal: 200,
  maxBlobBytesPerKey: 32 * 1024 * 1024,
  maxBlobBytesTotal: 128 * 1024 * 1024,
  maxBlobFilesPerKey: 256,
  blobTtlMs: 24 * 3_600_000,
  blobPartIdleMs: 5 * 60_000,
};

export interface ClientKeyLimitsOverride extends Partial<ClientKeyLimits> {
  now?: () => number;
}

export class ClientKeyLimiter {
  readonly limits: ClientKeyLimits;
  private readonly now: () => number;
  private readonly peers = new Map<Peer, { id: string; keyId: string }>();
  private readonly reservedPerKey = new Map<string, number>();
  private reservedTotal = 0;
  private readonly frameTimesPerKey = new Map<string, number[]>();
  private frameTimesTotal: number[] = [];

  constructor(override: ClientKeyLimitsOverride = {}) {
    const { now, ...rest } = override;
    this.limits = { ...DEFAULT_CLIENT_KEY_LIMITS, ...rest };
    this.now = now ?? Date.now;
  }

  /** Count of live + reserved connections for client key `id`. */
  connectionsOf(id: string): number {
    let n = this.reservedPerKey.get(id) ?? 0;
    for (const p of this.peers.values()) if (p.id === id) n++;
    return n;
  }

  /** Total live + reserved client-key connections across this tenant. */
  totalConnections(): number {
    return this.peers.size + this.reservedTotal;
  }

  /**
   * Reserve a connection slot during `/ws` upgrade before the socket finishes upgrading.
   * Call `release()` once the peer is attached (via `attachPeer`) or if the upgrade fails.
   */
  reserveConnection(id: string): { ok: true; release(): void } | { ok: false; scope: 'per_key' | 'total'; message: string } {
    const perKey = this.connectionsOf(id);
    if (perKey >= this.limits.maxConnectionsPerKey) {
      return {
        ok: false,
        scope: 'per_key',
        message: `client key ${id} reached its concurrent connection limit (${this.limits.maxConnectionsPerKey})`,
      };
    }
    if (this.totalConnections() >= this.limits.maxTotalConnections) {
      return {
        ok: false,
        scope: 'total',
        message: `scoped client keys reached the tenant concurrent connection limit (${this.limits.maxTotalConnections})`,
      };
    }
    this.reservedPerKey.set(id, (this.reservedPerKey.get(id) ?? 0) + 1);
    this.reservedTotal++;
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        const cur = (this.reservedPerKey.get(id) ?? 1) - 1;
        if (cur > 0) this.reservedPerKey.set(id, cur);
        else this.reservedPerKey.delete(id);
        this.reservedTotal = Math.max(0, this.reservedTotal - 1);
      },
    };
  }

  attachPeer(peer: Peer, info: { id: string; keyId: string }): void {
    if (peer.signal.aborted || this.peers.has(peer)) return;
    this.peers.set(peer, info);
  }

  detachPeer(peer: Peer): void {
    this.peers.delete(peer);
  }

  /** Close every live `/ws` connection authenticated with client key `id`; returns how many were closed. */
  dropKey(id: string, reason: string): number {
    let n = 0;
    for (const [peer, info] of [...this.peers]) {
      if (info.id !== id) continue;
      this.peers.delete(peer);
      peer.end?.(reason);
      n++;
    }
    return n;
  }

  /** Enforce sliding 1-second frame rate limits per key and in total. */
  checkFrameRate(id: string): { ok: true } | { ok: false; scope: 'per_key' | 'total'; message: string } {
    const now = this.now();
    const cutoff = now - 1000;
    this.frameTimesTotal = this.frameTimesTotal.filter((t) => t > cutoff);
    const keyList = (this.frameTimesPerKey.get(id) ?? []).filter((t) => t > cutoff);
    if (keyList.length > 0) this.frameTimesPerKey.set(id, keyList);
    else this.frameTimesPerKey.delete(id);

    if (keyList.length >= this.limits.maxFramesPerSecondPerKey) {
      return {
        ok: false,
        scope: 'per_key',
        message: `client key ${id} exceeded ${this.limits.maxFramesPerSecondPerKey} frames/sec`,
      };
    }
    if (this.frameTimesTotal.length >= this.limits.maxFramesPerSecondTotal) {
      return {
        ok: false,
        scope: 'total',
        message: `scoped client keys exceeded the tenant limit of ${this.limits.maxFramesPerSecondTotal} frames/sec`,
      };
    }
    keyList.push(now);
    this.frameTimesPerKey.set(id, keyList);
    this.frameTimesTotal.push(now);
    return { ok: true };
  }

  close(): void {
    this.peers.clear();
    this.reservedPerKey.clear();
    this.reservedTotal = 0;
    this.frameTimesPerKey.clear();
    this.frameTimesTotal = [];
  }
}

// ---- Per-key & total bounded blob staging for scoped client keys (CK-4) -----

type PutFrame = Pick<Extract<HostRequestFrame, { type: 'blob.put' }>, 'base64' | 'part' | 'mime' | 'name'>;

interface Part {
  chunks: Buffer[];
  open: Buffer | undefined;
  fill: number;
  size: number;
  at: number;
}

const PART_BLOCK_BYTES = 64 * 1024;
const MAX_PARTS = 2;
const MAX_ATTACHMENTS = 32;
const HEX = /^[0-9a-f]{64}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function appendPart(part: Part, bytes: Buffer): void {
  part.size += bytes.byteLength;
  if (part.fill === 0 && bytes.byteLength >= PART_BLOCK_BYTES) return void part.chunks.push(bytes);
  for (let at = 0; at < bytes.byteLength; ) {
    part.open ??= Buffer.allocUnsafe(PART_BLOCK_BYTES);
    const n = bytes.copy(part.open, part.fill, at);
    at += n;
    part.fill += n;
    if (part.fill < PART_BLOCK_BYTES) break;
    part.chunks.push(part.open);
    part.open = undefined;
    part.fill = 0;
  }
}

const partBuffers = (part: Part): Buffer[] => (part.open ? [...part.chunks, part.open.subarray(0, part.fill)] : part.chunks);

const ok = <T>(value: T): Outcome => ({ ok: true, value });
const fail = (code: string, message: string): Outcome => ({ ok: false, code, message });

export interface ClientBlobsOptions {
  store: FsBlobStore;
  uploadsDir: string;
  limits: ClientKeyLimits;
  log: LogFn;
  now?: () => number;
  sweepEveryMs?: number;
}

/**
 * Isolated per-client-key blob staging (`<dataDir>/client-uploads/<keyId>/<hex>`) with BOTH
 * per-key and total byte quotas (CK-4). Client keys only have `blobs:put` (never `blob.stat` or
 * `blob.get`), and when attaching media blocks in `session.create` or `command: input`, only blobs
 * uploaded by THAT key are promoted to the tenant's shared `FsBlobStore`.
 */
export class ClientBlobs {
  private readonly now: () => number;
  private readonly parts = new Map<string, Map<string, Part>>();
  private readonly promoted = new Map<string, Set<string>>();
  /** Monotonic per-key epoch bumped on rotate (`dropParts`) and revoke (`forget`) to abort in-flight uploads. */
  private readonly epochs = new Map<string, number>();
  /** Global serialization chain across all client keys so total byte quota checks never race. */
  private queue: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;

  private epochOf(clientId: string): number {
    return this.epochs.get(clientId) ?? 0;
  }

  private bumpEpoch(clientId: string): number {
    const next = this.epochOf(clientId) + 1;
    this.epochs.set(clientId, next);
    return next;
  }

  constructor(private readonly o: ClientBlobsOptions) {
    this.now = o.now ?? Date.now;
    const every = o.sweepEveryMs ?? 3_600_000;
    if (every > 0) {
      this.timer = setInterval(() => void this.sweep(), every);
      this.timer.unref?.();
    }
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private dir(clientId: string): string {
    return join(this.o.uploadsDir, clientId);
  }

  private pendingBytesFor(clientId: string, excludeUpload?: string): number {
    let total = 0;
    const mine = this.parts.get(clientId);
    if (!mine) return 0;
    for (const [u, p] of mine) {
      if (u !== excludeUpload) total += p.size;
    }
    return total;
  }

  private pendingBytesTotal(exclude?: { clientId: string; upload: string }): number {
    let total = 0;
    for (const [cid, mine] of this.parts) {
      for (const [u, p] of mine) {
        if (exclude && cid === exclude.clientId && u === exclude.upload) continue;
        total += p.size;
      }
    }
    return total;
  }

  private dropIdle(now: number): void {
    for (const [cid, mine] of this.parts) {
      for (const [u, p] of mine) if (now - p.at > this.o.limits.blobPartIdleMs) mine.delete(u);
      if (mine.size === 0) this.parts.delete(cid);
    }
  }

  /** Upload a single-frame or multipart blob under client key `clientId`'s quota and the tenant's total client-key quota. */
  async put(clientId: string, f: PutFrame): Promise<Outcome> {
    if (!isValidClientKeyId(clientId)) return fail('blob_error', 'invalid client key id');
    if (f.base64.length > Math.ceil(BLOB_FRAME_MAX_BYTES / 3) * 4) {
      return fail('too_large', `a frame carries at most ${BLOB_FRAME_MAX_BYTES} bytes: upload in parts`);
    }
    if (f.base64.length % 4 !== 0 || !BASE64.test(f.base64)) return fail('invalid_frame', 'base64 is not base64');
    const bytes = Buffer.from(f.base64, 'base64');
    if (bytes.byteLength > BLOB_FRAME_MAX_BYTES) {
      return fail('too_large', `a frame carries at most ${BLOB_FRAME_MAX_BYTES} bytes: upload in parts`);
    }
    const max = this.o.store.maxBytes;
    const tooLarge = (size: number) => fail('too_large', `a blob of ${size} bytes exceeds the ${max}-byte limit`);
    const startEpoch = this.epochOf(clientId);

    return this.serial(async () => {
      if (this.epochOf(clientId) !== startEpoch) return fail('unauthorized', 'this client key was rotated or revoked');
      const now = this.now();
      this.dropIdle(now);
      if (!f.part) {
        if (bytes.byteLength === 0) return fail('invalid_frame', 'the blob is empty');
        if (bytes.byteLength > max) return tooLarge(bytes.byteLength);
        return this.stage(clientId, bytes, startEpoch);
      }
      let mine = this.parts.get(clientId);
      let part = mine?.get(f.part.upload);
      if (f.part.offset === 0) {
        if (!part && (mine?.size ?? 0) >= MAX_PARTS) {
          return fail('busy', `at most ${MAX_PARTS} unfinished uploads at once: finish one, or wait for an idle one to be dropped`);
        }
        part = { chunks: [], open: undefined, fill: 0, size: 0, at: now };
      } else if (!part || f.part.offset !== part.size) {
        return fail('bad_offset', `expected offset ${part?.size ?? 0}`);
      }
      if (bytes.byteLength === 0 && !f.part.last) return fail('invalid_frame', 'a part that is not the last is empty');
      const nextSize = part.size + bytes.byteLength;
      if (nextSize > max) {
        mine?.delete(f.part.upload);
        if (mine && mine.size === 0) this.parts.delete(clientId);
        return tooLarge(nextSize);
      }
      // Check per-key and total byte budgets BEFORE buffering intermediate parts so partial uploads cannot exceed quotas.
      const usage = await this.measureUsage(clientId);
      if (this.epochOf(clientId) !== startEpoch) return fail('unauthorized', 'this client key was rotated or revoked');
      const pendingKey = this.pendingBytesFor(clientId, f.part.upload);
      const pendingAll = this.pendingBytesTotal({ clientId, upload: f.part.upload });
      if (usage.keyBytes + pendingKey + nextSize > this.o.limits.maxBlobBytesPerKey) {
        mine?.delete(f.part.upload);
        if (mine && mine.size === 0) this.parts.delete(clientId);
        return fail(
          'quota_exceeded',
          `client key ${clientId} blob quota exceeded (${usage.keyBytes + pendingKey + nextSize} > ${this.o.limits.maxBlobBytesPerKey} bytes)`,
        );
      }
      if (usage.totalBytes + pendingAll + nextSize > this.o.limits.maxBlobBytesTotal) {
        mine?.delete(f.part.upload);
        if (mine && mine.size === 0) this.parts.delete(clientId);
        return fail(
          'quota_exceeded',
          `total scoped client key blob quota exceeded (${usage.totalBytes + pendingAll + nextSize} > ${this.o.limits.maxBlobBytesTotal} bytes)`,
        );
      }
      appendPart(part, bytes);
      part.at = now;
      if (!f.part.last) {
        if (!mine) this.parts.set(clientId, (mine = new Map()));
        mine.set(f.part.upload, part);
        return ok<HostBlobPutResult>({ upload: f.part.upload, received: part.size });
      }
      mine?.delete(f.part.upload);
      if (mine && mine.size === 0) this.parts.delete(clientId);
      if (part.size === 0) return fail('invalid_frame', 'the blob is empty');
      return this.stage(clientId, Buffer.concat(partBuffers(part), part.size), startEpoch);
    });
  }

  /**
   * Verify every `image`/`file`/`audio` block in `content` references a non-expired upload made by
   * `clientId` and promote it into the tenant's shared `FsBlobStore` so harnesses/executors can read it.
   */
  async promoteContent(
    clientId: string,
    content: readonly ContentBlock[] | undefined,
  ): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
    const blocks = mediaBlocks(content);
    if (blocks.length === 0) return { ok: true };
    if (blocks.length > MAX_ATTACHMENTS) {
      return { ok: false, code: 'too_many', message: `at most ${MAX_ATTACHMENTS} attachments per message` };
    }
    if (!isValidClientKeyId(clientId)) return { ok: false, code: 'blob_error', message: 'invalid client key id' };
    return this.serial(async () => {
      await this.expire(clientId);
      const unique = new Map<string, { hex: string; mime: string; name?: string }>();
      for (const b of blocks) {
        if (unique.has(b.ref)) continue;
        const hex = parseBlobRef(b.ref);
        if (!hex || !HEX.test(hex)) {
          return { ok: false, code: 'unknown_blob', message: `blob ${b.ref} was not uploaded by this client key` };
        }
        const p = join(this.dir(clientId), hex);
        try {
          const s = await stat(p);
          if (!s.isFile() || this.now() - s.mtimeMs > this.o.limits.blobTtlMs) {
            return { ok: false, code: 'unknown_blob', message: `blob ${b.ref} was not uploaded by this client key` };
          }
        } catch {
          return { ok: false, code: 'unknown_blob', message: `blob ${b.ref} was not uploaded by this client key` };
        }
        unique.set(b.ref, { hex, mime: b.mime, ...(b.name !== undefined ? { name: b.name } : {}) });
      }
      for (const [ref, a] of unique) {
        if (this.promoted.get(clientId)?.has(a.hex) && (await this.o.store.stat(ref)) !== undefined) continue;
        let bytes: Buffer;
        try {
          bytes = await readFile(join(this.dir(clientId), a.hex));
        } catch {
          return { ok: false, code: 'unknown_blob', message: `blob ${ref} was not uploaded by this client key` };
        }
        if (createHash('sha256').update(bytes).digest('hex') !== a.hex) {
          return { ok: false, code: 'blob_error', message: 'staged blob digest mismatch' };
        }
        try {
          const storedRef = await this.o.store.put(bytes, { mime: a.mime, ...(a.name !== undefined ? { name: a.name } : {}) }, { provisional: true });
          if (storedRef !== ref) return { ok: false, code: 'blob_error', message: 'stored blob digest mismatch' };
        } catch (e) {
          if (e instanceof BlobTooLargeError) return { ok: false, code: 'too_large', message: e.message };
          return { ok: false, code: 'blob_error', message: 'the blob could not be stored' };
        }
        let set = this.promoted.get(clientId);
        if (!set) this.promoted.set(clientId, (set = new Set()));
        set.add(a.hex);
      }
      return { ok: true };
    });
  }

  /** Drop unfinished multipart uploads for `clientId` (on rotate/revoke). */
  dropParts(clientId: string): void {
    this.bumpEpoch(clientId);
    this.parts.delete(clientId);
  }

  /** Remove all staged uploads and unfinished parts for `clientId` (on revoke), serialized against in-flight puts. */
  forget(clientId: string): void {
    const epoch = this.bumpEpoch(clientId);
    this.parts.delete(clientId);
    this.promoted.delete(clientId);
    if (!isValidClientKeyId(clientId)) return;
    try {
      rmSync(this.dir(clientId), { recursive: true, force: true });
    } catch (e) {
      this.o.log('warn', `client key ${clientId}: staged uploads could not be removed: ${(e as Error).message}`);
    }
    void this.serial(async () => {
      if (this.epochOf(clientId) !== epoch) return;
      this.parts.delete(clientId);
      this.promoted.delete(clientId);
      await rm(this.dir(clientId), { recursive: true, force: true }).catch(() => undefined);
    });
  }

  async sweep(): Promise<number> {
    return this.serial(async () => {
      this.dropIdle(this.now());
      let dirs: string[];
      try {
        dirs = await readdir(this.o.uploadsDir);
      } catch {
        return 0;
      }
      let n = 0;
      for (const d of dirs) {
        if (!isValidClientKeyId(d)) continue;
        n += await this.expire(d);
        await rmdir(join(this.o.uploadsDir, d)).catch(() => undefined);
      }
      return n;
    });
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.parts.clear();
    this.promoted.clear();
  }

  private async expire(clientId: string): Promise<number> {
    const done = this.promoted.get(clientId);
    let names: string[];
    try {
      names = await readdir(this.dir(clientId));
    } catch {
      this.promoted.delete(clientId);
      return 0;
    }
    let n = 0;
    const kept = new Set<string>();
    for (const name of names) {
      const p = join(this.dir(clientId), name);
      try {
        const s = await stat(p);
        if (this.now() - s.mtimeMs <= this.o.limits.blobTtlMs) {
          kept.add(name);
          continue;
        }
        await rm(p, { force: true });
        n++;
      } catch {
        // gone meanwhile
      }
    }
    if (done) {
      for (const hex of done) if (!kept.has(hex)) done.delete(hex);
      if (done.size === 0) this.promoted.delete(clientId);
    }
    return n;
  }

  private async measureUsage(clientId: string, excludeHexForKey?: string): Promise<{ keyFiles: number; keyBytes: number; totalBytes: number }> {
    let dirs: string[];
    try {
      dirs = await readdir(this.o.uploadsDir);
    } catch {
      return { keyFiles: 0, keyBytes: 0, totalBytes: 0 };
    }
    let keyFiles = 0;
    let keyBytes = 0;
    let totalBytes = 0;
    for (const d of dirs) {
      if (!isValidClientKeyId(d)) continue;
      await this.expire(d);
      let names: string[];
      try {
        names = await readdir(join(this.o.uploadsDir, d));
      } catch {
        continue;
      }
      for (const name of names) {
        if (!HEX.test(name)) continue;
        if (d === clientId && name === excludeHexForKey) continue;
        try {
          const sz = (await stat(join(this.o.uploadsDir, d, name))).size;
          totalBytes += sz;
          if (d === clientId) {
            keyBytes += sz;
            keyFiles++;
          }
        } catch {
          // gone meanwhile
        }
      }
    }
    return { keyFiles, keyBytes, totalBytes };
  }

  private async stage(clientId: string, bytes: Buffer, startEpoch: number): Promise<Outcome> {
    if (this.epochOf(clientId) !== startEpoch) return fail('unauthorized', 'this client key was rotated or revoked');
    const hex = createHash('sha256').update(bytes).digest('hex');
    const dir = this.dir(clientId);
    const usage = await this.measureUsage(clientId, hex);
    if (this.epochOf(clientId) !== startEpoch) return fail('unauthorized', 'this client key was rotated or revoked');
    const pendingKey = this.pendingBytesFor(clientId);
    const pendingAll = this.pendingBytesTotal();
    if (usage.keyFiles + 1 > this.o.limits.maxBlobFilesPerKey) {
      return fail(
        'quota_exceeded',
        `client key ${clientId} has ${usage.keyFiles} staged blob(s) (max ${this.o.limits.maxBlobFilesPerKey})`,
      );
    }
    if (usage.keyBytes + pendingKey + bytes.byteLength > this.o.limits.maxBlobBytesPerKey) {
      return fail(
        'quota_exceeded',
        `client key ${clientId} blob quota exceeded (${usage.keyBytes + pendingKey + bytes.byteLength} > ${this.o.limits.maxBlobBytesPerKey} bytes)`,
      );
    }
    if (usage.totalBytes + pendingAll + bytes.byteLength > this.o.limits.maxBlobBytesTotal) {
      return fail(
        'quota_exceeded',
        `total scoped client key blob quota exceeded (${usage.totalBytes + pendingAll + bytes.byteLength} > ${this.o.limits.maxBlobBytesTotal} bytes)`,
      );
    }
    await mkdir(this.o.uploadsDir, { recursive: true, mode: 0o700 });
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    if (this.epochOf(clientId) !== startEpoch) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      return fail('unauthorized', 'this client key was rotated or revoked');
    }
    const target = join(dir, hex);
    const tmp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await writeFile(tmp, bytes, { mode: 0o600, flag: 'wx' });
      if (this.epochOf(clientId) !== startEpoch) {
        await rm(tmp, { force: true }).catch(() => undefined);
        return fail('unauthorized', 'this client key was rotated or revoked');
      }
      const at = new Date(this.now());
      await utimes(tmp, at, at);
      await rename(tmp, target);
    } catch (e) {
      await rm(tmp, { force: true });
      throw e;
    }
    return ok<HostBlobPutResult>({ ref: `sha256:${hex}`, size: bytes.byteLength });
  }
}
