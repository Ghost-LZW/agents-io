/**
 * Internal daemon log stream prefixes that are not interactive sessions:
 * - `run:`: task run sessions (`run.start`)
 * - `host:`: host delivery audit logs
 * - `external:`: external client delivery logs
 * - `executors:`: executor audit logs
 */
export const INTERNAL_STREAM_PREFIXES = ['run:', 'host:', 'external:', 'executors:'] as const;

/**
 * True when `key` names an internal daemon log stream rather than an interactive session.
 * Single kernel predicate used by `KernelContext.sessions.{list,known}`, north endpoints,
 * and `aio sessions`.
 */
export function isInternalStreamKey(key: string): boolean {
  return INTERNAL_STREAM_PREFIXES.some((prefix) => key.startsWith(prefix));
}
