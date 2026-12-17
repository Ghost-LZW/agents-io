import { describe, expect, it } from 'vitest';
import { LISTEN_LIMITS, type CallerWhoamiAnswer } from '@agents-io/protocol';
import { FakeHarness } from '@agents-io/testkit';
import { coreRegistries } from '../src/core.js';
import { resolveConfig } from '../src/config.js';
import { ConfigError } from '../src/config-error.js';
import { Gateway } from '../src/gateway.js';
import { cleanups, tmp } from './helpers.js';

/*
 * An agent sees the limits that bind it (RF-16): `caller.whoami` carries them with where the caller
 * stands, a refusal by a rate says when to retry, and the tell/ask limits are the owner's to set
 * (`policy.reach`, today's values by default).
 */

const HOST_ID = 'h_abcdefgh23456723';
const MACHINE_A = 'm_aaaaaaaaaaaaaaaaaaaa';
const BID_1 = 'b_aaaaaaaaaaaaaaaaaaaaaaaaaa';

async function gateway(policy: Record<string, unknown> = {}) {
  const dir = tmp('aio-limits-');
  const registries = coreRegistries();
  const config = resolveConfig(
    { dataDir: dir, cwd: dir, policy: { owners: ['local:me'], ...policy }, local: { principal: 'me', session: 'main' } },
    { env: {}, baseDir: dir, cwd: dir, ...registries },
  );
  const harness = new FakeHarness(async (t) => {
    t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
  });
  const gw = await Gateway.start({ config, ...registries, harness, listen: false, logger: () => {} });
  cleanups.push(() => gw.stop());
  const owner = gw.localOrigin('s:alpha');
  for (const key of ['s:alpha', 's:beta', 's:gamma']) {
    await gw.command({ type: 'input', sessionKey: key, input: { content: [{ type: 'text', text: `hi ${key}` }] }, mode: 'queue' }, owner);
  }
  const local = gw.sessionTokens.mint({ hostId: HOST_ID, sessionKey: 's:alpha', agent: 'default', machineId: null, bid: null });
  const remote = gw.sessionTokens.mint({ hostId: HOST_ID, sessionKey: 's:alpha', agent: 'default', machineId: MACHINE_A, bid: BID_1 });
  const whoami = async (token = local.token, machineId: string | null = null) => {
    const r = await gw.handleSessionRpc(token, 'caller.whoami', {}, { machineId });
    if (!r.ok) throw new Error(`${r.code}: ${r.message}`);
    return r.value as CallerWhoamiAnswer;
  };
  return { gw, local, remote, whoami };
}

describe('the limits that bind a session caller (RF-16)', () => {
  it('caller.whoami shows the tell/ask rates, the per-pair cap, hops, line and body caps, self-wakes and listener expiry, with current counts, on the host and through an executor #RF-16', async () => {
    const { gw, local, remote, whoami } = await gateway();
    const before = await whoami();
    expect(before.limits).toEqual({
      perMinute: { max: LISTEN_LIMITS.perMinute, windowMs: 60_000, used: 0 },
      perHour: { max: LISTEN_LIMITS.perHour, windowMs: 3_600_000, used: 0 },
      perPair: { max: LISTEN_LIMITS.pairCount, windowMs: LISTEN_LIMITS.pairWindowMs, pairs: [] },
      maxHops: LISTEN_LIMITS.maxHops,
      lineMaxChars: LISTEN_LIMITS.lineMaxChars,
      bodyMaxChars: LISTEN_LIMITS.bodyMaxChars,
      selfWakes: { count: 0, max: 5 },
      listeners: [],
    });

    const t0 = Date.now();
    expect(await gw.handleSessionRpc(local.token, 'session.tell', { target: 's:beta', line: 'one' }, { machineId: null })).toMatchObject({ ok: true });
    expect(await gw.handleSessionRpc(local.token, 'session.tell', { target: 's:beta', line: 'two' }, { machineId: null })).toMatchObject({ ok: true });
    const added = await gw.handleSessionRpc(local.token, 'listen.add', { channel: { via: 'queue' }, kinds: ['tell'], ttlMinutes: 30 }, { machineId: null });
    expect(added.ok).toBe(true);
    const listener = (added as { value: { id: string; expiresAt: number } }).value;

    // The same answer on the host and through an executor's reach socket (the executor forwards caller.whoami).
    for (const w of [await whoami(), await whoami(remote.token, MACHINE_A)]) {
      expect(w).toMatchObject({ session: 's:alpha', scope: 'session' });
      const l = w.limits!;
      expect(l.perMinute).toMatchObject({ used: 2, max: 6 });
      expect(l.perMinute.resetsAt).toBeGreaterThanOrEqual(t0 + 60_000);
      expect(l.perHour).toMatchObject({ used: 2, max: 60 });
      expect(l.perPair.pairs).toEqual([{ target: 's:beta', used: 2, resetsAt: expect.any(Number) }]);
      expect(l.listeners).toEqual([{ id: listener.id, via: 'queue', kinds: ['tell'], expiresAt: listener.expiresAt }]);
      expect(listener.expiresAt).toBeGreaterThanOrEqual(t0 + 30 * 60_000);
    }
  });

  it('policy.reach sets the tell/ask limits; a refusal by a rate is retryable and says when to retry #RF-16', async () => {
    const { gw, local, whoami } = await gateway({ reach: { perMinute: 20, perHour: 100, pairCount: 2, pairWindowMs: 60_000, maxHops: 3, lineMaxChars: 100, bodyMaxChars: 500 }, maxConsecutiveSelfWakes: 9 });
    expect((await whoami()).limits).toMatchObject({
      perMinute: { max: 20 },
      perHour: { max: 100 },
      perPair: { max: 2, windowMs: 60_000 },
      maxHops: 3,
      lineMaxChars: 100,
      bodyMaxChars: 500,
      selfWakes: { count: 0, max: 9 },
    });
    expect(await gw.handleSessionRpc(local.token, 'session.tell', { target: 's:beta', line: 'too deep', hop: 4 }, { machineId: null })).toMatchObject({ ok: false, code: 'loop_guard', retryable: false });
    for (const line of ['one', 'two']) {
      expect(await gw.handleSessionRpc(local.token, 'session.tell', { target: 's:beta', line }, { machineId: null })).toMatchObject({ ok: true });
    }
    const t = Date.now();
    const refused = await gw.handleSessionRpc(local.token, 'session.tell', { target: 's:beta', line: 'three' }, { machineId: null });
    expect(refused).toMatchObject({ ok: false, code: 'loop_guard', retryable: true, detail: { retryAt: expect.any(Number), retryAfterMs: expect.any(Number) } });
    const detail = (refused as { detail: { retryAt: number; retryAfterMs: number } }).detail;
    expect(detail.retryAt).toBeGreaterThan(t);
    expect(detail.retryAfterMs).toBeLessThanOrEqual(60_000);
    expect((refused as { message: string }).message).toMatch(/retry in \d+ s \(\d{4}-\d\d-\d\dT/);
    // An ask is held to the same rates.
    const ask = await gw.handleSessionRpc(local.token, 'session.ask', { target: 's:beta', line: 'four?', waiter: { session: 's:alpha' } }, { machineId: null });
    expect(ask).toMatchObject({ ok: false, code: 'loop_guard', retryable: true, detail: { retryAt: detail.retryAt } });
    // Another session is not held by this pair.
    expect(await gw.handleSessionRpc(local.token, 'session.tell', { target: 's:gamma', line: 'hi' }, { machineId: null })).toMatchObject({ ok: true });
  });

  it('resolveConfig: policy.reach defaults to today\'s values and refuses line and body caps above the wire\'s #RF-16', () => {
    const dir = tmp('aio-limits-cfg-');
    const registries = coreRegistries();
    const resolve = (policy: Record<string, unknown>) => resolveConfig({ dataDir: dir, cwd: dir, policy }, { env: {}, baseDir: dir, cwd: dir, ...registries });
    expect(resolve({}).policy.reach).toEqual({
      perMinute: 6,
      perHour: 60,
      pairCount: 10,
      pairWindowMs: 15 * 60_000,
      maxHops: 8,
      lineMaxChars: 240,
      bodyMaxChars: 4096,
    });
    expect(resolve({ reach: { perMinute: 12 } }).policy.reach).toMatchObject({ perMinute: 12, perHour: 60 });
    expect(resolve({ reach: { allowShared: true } }).policy.reach.allowShared).toBe(true);
    expect(resolve({ reach: { allowShared: false } }).policy.reach.allowShared).toBeUndefined();
    expect(() => resolve({ reach: { lineMaxChars: 241 } })).toThrow(ConfigError);
    expect(() => resolve({ reach: { bodyMaxChars: 5000 } })).toThrow(ConfigError);
    expect(() => resolve({ reach: { perSecond: 1 } })).toThrow(ConfigError);
  });
});
