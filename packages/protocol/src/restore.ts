/**
 * Shared startup restoration helper ("restore each, never fatal"):
 *
 * Every startup loop over stored per-session / per-binding / per-timer / per-request / per-watch /
 * per-schedule / per-outbox state routes through this module so one corrupt, removed-agent, or
 * otherwise unrestorable stored item is logged with its key and reason, optionally reported to the
 * host's session state, and skipped so host startup continues.
 */

export interface RestoreFailure {
  /** Stored item kind (e.g. 'session', 'pane_session', 'observed_session', 'run', 'timer', 'request', 'watch', 'wait', 'outbox', 'deferred', 'schedule', 'topic', 'feed_delivery', 'binding'). */
  kind: string;
  /** Stable identifier of the item (sessionKey, watchId, timerId, requestId, operationId, etc.). */
  key: string;
  /** Associated sessionKey when `key` is a sub-entity (timer, request, binding, delivery). */
  sessionKey?: string;
  /** Machine-readable failure code when the error supplies one, else `'restore_failed'`. */
  code: string;
  /** Human-readable reason the item could not be restored. */
  reason: string;
  /** Epoch ms when the failure was recorded. */
  at: number;
}

export type RestoreLog = (level: 'warn' | 'error', msg: string) => void;

export interface RestoreEachOptions<T> {
  kind: string;
  keyOf: (item: T) => string;
  sessionKeyOf?: (item: T) => string | undefined;
  log?: RestoreLog;
  onFailure?: (failure: RestoreFailure, error: unknown) => void;
  /** Optional custom warning text; defaults to `${key}: could not restore ${kind} (${code}): ${reason}`. */
  formatMessage?: (failure: RestoreFailure) => string;
}

export interface RestoreOneOptions {
  sessionKey?: string;
  log?: RestoreLog;
  onFailure?: (failure: RestoreFailure, error: unknown) => void;
  formatMessage?: (failure: RestoreFailure) => string;
}

/** Extract a short machine-readable error code from any thrown value. */
export function restoreErrorCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string' && (err as { code: string }).code) {
    return (err as { code: string }).code;
  }
  return 'restore_failed';
}

/** Extract a concise human-readable reason from any thrown value. */
export function restoreErrorReason(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return String(err);
}

/** Build and report a single `RestoreFailure` without ever throwing. */
export function recordRestoreError(
  kind: string,
  key: string,
  err: unknown,
  opts: RestoreOneOptions = {},
): RestoreFailure {
  const failure: RestoreFailure = {
    kind,
    key,
    ...(opts.sessionKey !== undefined ? { sessionKey: opts.sessionKey } : {}),
    code: restoreErrorCode(err),
    reason: restoreErrorReason(err),
    at: Date.now(),
  };
  const msg = opts.formatMessage
    ? opts.formatMessage(failure)
    : `${failure.key}: could not restore ${failure.kind} (${failure.code}): ${failure.reason}`;
  try {
    opts.log?.('warn', msg);
  } catch {
    // logging must never abort startup
  }
  try {
    opts.onFailure?.(failure, err);
  } catch {
    // failure reporting must never abort startup
  }
  return failure;
}

/** Run one synchronous restore step; catches any throw, logs key+reason, and invokes `onFailure`. */
export function restoreOne(kind: string, key: string, fn: () => void, opts: RestoreOneOptions = {}): RestoreFailure | undefined {
  try {
    fn();
    return undefined;
  } catch (err) {
    return recordRestoreError(kind, key, err, opts);
  }
}

/**
 * Run one fire-and-forget async restore step: catches BOTH synchronous throws before the promise
 * is created AND asynchronous rejections from the returned promise, routing both through the same
 * logger and `onFailure` callback.
 */
export function restoreDetached(
  kind: string,
  key: string,
  fn: () => Promise<unknown> | unknown,
  opts: RestoreOneOptions = {},
): void {
  try {
    const res = fn();
    if (res && typeof (res as Promise<unknown>).then === 'function') {
      void (res as Promise<unknown>).then(undefined, (err: unknown) => {
        recordRestoreError(kind, key, err, opts);
      });
    }
  } catch (err) {
    recordRestoreError(kind, key, err, opts);
  }
}

/** Synchronously restore each item in `items`; one failure is logged, reported, and skipped. */
export function restoreEach<T>(items: Iterable<T>, fn: (item: T) => void, opts: RestoreEachOptions<T>): RestoreFailure[] {
  const failures: RestoreFailure[] = [];
  for (const item of items) {
    let key = '<unknown>';
    let sessionKey: string | undefined;
    try {
      key = opts.keyOf(item);
      sessionKey = opts.sessionKeyOf?.(item);
    } catch (err) {
      failures.push(recordRestoreError(opts.kind, key, err, opts));
      continue;
    }
    try {
      fn(item);
    } catch (err) {
      failures.push(
        recordRestoreError(opts.kind, key, err, {
          ...(sessionKey !== undefined ? { sessionKey } : {}),
          ...(opts.log ? { log: opts.log } : {}),
          ...(opts.onFailure ? { onFailure: opts.onFailure } : {}),
          ...(opts.formatMessage ? { formatMessage: opts.formatMessage } : {}),
        }),
      );
    }
  }
  return failures;
}

/** Asynchronously restore each item in `items` in order; one failure is logged, reported, and skipped. */
export async function restoreEachAsync<T>(
  items: Iterable<T>,
  fn: (item: T) => Promise<void> | void,
  opts: RestoreEachOptions<T>,
): Promise<RestoreFailure[]> {
  const failures: RestoreFailure[] = [];
  for (const item of items) {
    let key = '<unknown>';
    let sessionKey: string | undefined;
    try {
      key = opts.keyOf(item);
      sessionKey = opts.sessionKeyOf?.(item);
    } catch (err) {
      failures.push(recordRestoreError(opts.kind, key, err, opts));
      continue;
    }
    try {
      await fn(item);
    } catch (err) {
      failures.push(
        recordRestoreError(opts.kind, key, err, {
          ...(sessionKey !== undefined ? { sessionKey } : {}),
          ...(opts.log ? { log: opts.log } : {}),
          ...(opts.onFailure ? { onFailure: opts.onFailure } : {}),
          ...(opts.formatMessage ? { formatMessage: opts.formatMessage } : {}),
        }),
      );
    }
  }
  return failures;
}
