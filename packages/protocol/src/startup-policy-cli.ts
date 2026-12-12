import { Value } from '@sinclair/typebox/value';
import { badPaneStartupPolicy, PaneStartupPolicySchema, type PaneStartupPolicy } from './exec-wire.js';

export type StartupPolicyModeAction = 'ask' | 'auto' | 'clear';

export interface StartupPolicyUpdate {
  trust?: string;
  cosmetic?: string;
  bypassWarning?: string;
  apiKey?: string;
  hooks?: string;
  trustRoots?: readonly string[];
  clearTrustRoots?: boolean;
}

export class StartupPolicyCliError extends Error {
  override name = 'StartupPolicyCliError';
  constructor(
    message: string,
    readonly exitCode: 1 | 2 = 2,
  ) {
    super(message);
  }
}

const MODE_FIELDS: ReadonlyArray<{ key: 'trust' | 'cosmetic' | 'bypassWarning' | 'apiKey' | 'hooks'; flag: string }> = [
  { key: 'trust', flag: '--trust' },
  { key: 'cosmetic', flag: '--cosmetic' },
  { key: 'bypassWarning', flag: '--bypass-warning' },
  { key: 'apiKey', flag: '--api-key' },
  { key: 'hooks', flag: '--hooks' },
];

/** Whether any startup-policy mutation flag was supplied. */
export function hasStartupPolicyUpdate(u: StartupPolicyUpdate): boolean {
  return (
    u.trust !== undefined ||
    u.cosmetic !== undefined ||
    u.bypassWarning !== undefined ||
    u.apiKey !== undefined ||
    u.hooks !== undefined ||
    u.trustRoots !== undefined ||
    u.clearTrustRoots === true
  );
}

/** Drop undefined keys and collapse an empty `PaneStartupPolicy` object to `undefined`. */
export function normalizeStartupPolicy(policy: PaneStartupPolicy | undefined): PaneStartupPolicy | undefined {
  if (!policy) return undefined;
  const out: PaneStartupPolicy = {};
  if (policy.trust !== undefined) out.trust = policy.trust;
  if (policy.cosmetic !== undefined) out.cosmetic = policy.cosmetic;
  if (policy.bypassWarning !== undefined) out.bypassWarning = policy.bypassWarning;
  if (policy.apiKey !== undefined) out.apiKey = policy.apiKey;
  if (policy.hooks !== undefined) out.hooks = policy.hooks;
  if (policy.trustRoots !== undefined) out.trustRoots = [...policy.trustRoots];
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Apply CLI update flags onto a `PaneStartupPolicy`, validate it, and normalize empty policies to `undefined`. */
export function applyStartupPolicyUpdate(
  current: PaneStartupPolicy | undefined,
  update: StartupPolicyUpdate,
): PaneStartupPolicy | undefined {
  if (!hasStartupPolicyUpdate(update)) {
    throw new StartupPolicyCliError(
      'specify at least one setting (--trust, --cosmetic, --bypass-warning, --api-key, --hooks, --trust-root, or --clear-trust-roots)',
      2,
    );
  }
  if (update.clearTrustRoots && update.trustRoots !== undefined) {
    throw new StartupPolicyCliError('cannot combine --trust-root and --clear-trust-roots', 2);
  }

  const next: PaneStartupPolicy = normalizeStartupPolicy(current) ?? {};

  for (const { key, flag } of MODE_FIELDS) {
    const raw = update[key];
    if (raw === undefined) continue;
    if (raw === 'clear') {
      delete next[key];
    } else if (raw === 'ask' || raw === 'auto') {
      next[key] = raw;
    } else {
      throw new StartupPolicyCliError(`${flag} must be ask, auto, or clear (got ${JSON.stringify(raw)})`, 2);
    }
  }

  if (update.clearTrustRoots) {
    delete next.trustRoots;
  } else if (update.trustRoots !== undefined) {
    for (const root of update.trustRoots) {
      if (!root) {
        throw new StartupPolicyCliError('--trust-root requires a non-empty path', 2);
      }
    }
    next.trustRoots = [...update.trustRoots];
  }

  const bad = badPaneStartupPolicy(next);
  if (bad) throw new StartupPolicyCliError(bad, 2);
  if (!Value.Check(PaneStartupPolicySchema, next)) {
    const first = [...Value.Errors(PaneStartupPolicySchema, next)][0];
    throw new StartupPolicyCliError(first ? `${first.path || '/'} ${first.message}` : 'invalid startupPolicy', 2);
  }

  return normalizeStartupPolicy(next);
}

/** Format a `PaneStartupPolicy` for human-readable CLI output. */
export function formatStartupPolicy(policy: PaneStartupPolicy | undefined): string {
  const norm = normalizeStartupPolicy(policy);
  if (!norm) {
    return 'startupPolicy: (not set)';
  }
  const lines: string[] = [];
  if (norm.trust !== undefined) lines.push(`trust: ${norm.trust}`);
  if (norm.cosmetic !== undefined) lines.push(`cosmetic: ${norm.cosmetic}`);
  if (norm.bypassWarning !== undefined) lines.push(`bypassWarning: ${norm.bypassWarning}`);
  if (norm.apiKey !== undefined) lines.push(`apiKey: ${norm.apiKey}`);
  if (norm.hooks !== undefined) lines.push(`hooks: ${norm.hooks}`);
  if (norm.trustRoots !== undefined) lines.push(`trustRoots: ${norm.trustRoots.join(', ')}`);
  return lines.join('\n');
}
