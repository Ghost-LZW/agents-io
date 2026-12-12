import { describe, expect, it } from 'vitest';
import {
  applyStartupPolicyUpdate,
  formatStartupPolicy,
  normalizeStartupPolicy,
  StartupPolicyCliError,
} from '../src/startup-policy-cli.js';

describe('startup-policy-cli helpers', () => {
  it('applies updates, merges over existing policy, and collapses empty policies to undefined #PL-9 #OV-5', () => {
    const p1 = applyStartupPolicyUpdate(undefined, {
      trust: 'ask',
      cosmetic: 'auto',
      trustRoots: ['~/repos', '/opt/work'],
    });
    expect(p1).toEqual({
      trust: 'ask',
      cosmetic: 'auto',
      trustRoots: ['~/repos', '/opt/work'],
    });

    const p2 = applyStartupPolicyUpdate(p1, {
      trust: 'clear',
      bypassWarning: 'auto',
      apiKey: 'ask',
      hooks: 'ask',
      clearTrustRoots: true,
    });
    expect(p2).toEqual({
      cosmetic: 'auto',
      bypassWarning: 'auto',
      apiKey: 'ask',
      hooks: 'ask',
    });

    const p3 = applyStartupPolicyUpdate(p2, {
      cosmetic: 'clear',
      bypassWarning: 'clear',
      apiKey: 'clear',
      hooks: 'clear',
    });
    expect(p3).toBeUndefined();
    expect(normalizeStartupPolicy({})).toBeUndefined();
  });

  it('rejects invalid flags, missing changes, contradictory trust-root flags, and bad paths #PL-9 #OV-5', () => {
    expect(() => applyStartupPolicyUpdate(undefined, {})).toThrow(StartupPolicyCliError);
    expect(() =>
      applyStartupPolicyUpdate(undefined, { trustRoots: ['/a'], clearTrustRoots: true }),
    ).toThrow(/cannot combine/);
    expect(() => applyStartupPolicyUpdate(undefined, { trust: 'never' })).toThrow(/must be ask, auto, or clear/);
    expect(() => applyStartupPolicyUpdate(undefined, { trustRoots: ['relative/path'] })).toThrow(/absolute path/);
    expect(() => applyStartupPolicyUpdate(undefined, { trustRoots: [''] })).toThrow(/non-empty path/);
    expect(() => applyStartupPolicyUpdate(undefined, { trustRoots: ['/bad\0root'] })).toThrow(/NUL byte/);
  });

  it('formats configured and unset policies cleanly #PL-9 #OV-5', () => {
    expect(formatStartupPolicy(undefined)).toBe('startupPolicy: (not set)');
    expect(formatStartupPolicy({})).toBe('startupPolicy: (not set)');
    expect(
      formatStartupPolicy({
        trust: 'ask',
        cosmetic: 'auto',
        bypassWarning: 'ask',
        apiKey: 'auto',
        hooks: 'auto',
        trustRoots: ['~/repos', '/srv/app'],
      }),
    ).toBe(
      [
        'trust: ask',
        'cosmetic: auto',
        'bypassWarning: ask',
        'apiKey: auto',
        'hooks: auto',
        'trustRoots: ~/repos, /srv/app',
      ].join('\n'),
    );
  });
});
