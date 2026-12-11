/*
 * Plain constants of the protocol that its schemas are built from and its clients need without them
 * (`@agents-io/protocol/lite`: no TypeBox).
 */

/** Wire protocol major version. Frames and envelopes carry it as `v` (`V` in common.ts). */
export const PROTOCOL_VERSION = 1 as const;

/** Bounded sizes, concurrency, and deadlines for `rpc` / `rpc.cancel` / `rpc.res`. */
export const EXEC_RPC_LIMITS = {
  maxRequestBytes: 256 * 1024,
  maxResponseBytes: 512 * 1024,
  maxInFlightPerLink: 64,
  defaultDeadlineMs: 15_000,
  maxPollWaitMs: 30_000,
  pollWireMarginMs: 5_000,
  clientConnectTimeoutMs: 5_000,
  clientRpcMarginMs: 5_000,
} as const;

export const DELIVERIES_LIMIT_DEFAULT = 100;
export const DELIVERIES_LIMIT_MAX = 500;

export const DISPATCH_LIMIT_DEFAULT = 100;
export const DISPATCH_LIMIT_MAX = 500;

/** At most this many turns in one page (`limit`), and the default. */
export const READ_PAGE_LIMIT_MAX = 20;
export const READ_PAGE_LIMIT_DEFAULT = 10;

export const SESSION_HISTORY_LIMIT_DEFAULT = 200;
export const SESSION_HISTORY_LIMIT_MAX = 500;

/**
 * Explicit allowlist of capabilities a scoped client key (`aioc_<id>_<secret>`, feature `client.keys`,
 * INVARIANTS CK-1..CK-4) may exercise over `/ws`. A key with an empty scope list can do nothing.
 */
export const CLIENT_KEY_SCOPES = [
  'machines:read',
  'models:read',
  'sessions:create',
  'sessions:read',
  'sessions:control',
  'sessions:files',
  'blobs:put',
  'waits',
  'tell:owner',
] as const;

/** The most bytes one `KernelContext.sessionBlobs.readChunk` answers (SE-8): a blob is read in such pieces. */
export const SESSION_BLOB_CHUNK_MAX = 256 * 1024;
