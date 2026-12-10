/*
 * Rule durations (`RuleDuration` in rules.ts): parse and format. No TypeBox here
 * (`@agents-io/protocol/lite`).
 */

const RULE_DURATION_RE = /^([0-9]+)(ms|s|m|h|d)$/;
const RULE_DURATION_UNIT_MS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Strictly parse a `RuleDuration` (non-negative safe integer ms or `/^([0-9]+)(ms|s|m|h|d)$/`)
 * into integer milliseconds. Returns `undefined` on invalid format, negative, NaN, float, or overflow.
 */
export function parseRuleDuration(value: unknown): number | undefined {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return undefined;
    return value;
  }
  if (typeof value !== 'string') return undefined;
  const match = RULE_DURATION_RE.exec(value);
  if (!match) return undefined;
  const unitMs = RULE_DURATION_UNIT_MS[match[2]!];
  if (unitMs === undefined) return undefined;
  const raw = BigInt(match[1]!) * BigInt(unitMs);
  if (raw > MAX_SAFE_BIGINT) return undefined;
  return Number(raw);
}

/** Format non-negative integer milliseconds as a compact `RuleDuration` string (e.g. `"0s"`, `"30s"`, `"10m"`, `"2h"`, `"7d"`). */
export function formatRuleDuration(ms: number): string {
  if (!Number.isSafeInteger(ms) || ms < 0) {
    throw new RangeError(`invalid rule duration ms: ${ms}`);
  }
  if (ms === 0) return '0s';
  if (ms % 86_400_000 === 0) return `${ms / 86_400_000}d`;
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  if (ms % 1_000 === 0) return `${ms / 1_000}s`;
  return `${ms}ms`;
}
