import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeHarness, fakeEnvelope } from '@agents-io/testkit';
import type { InboundEnvelope, InputRecord, Origin, Watch } from '@agents-io/protocol';
import {
  Hub,
  Ingress,
  Lane,
  SqliteSessionLog,
  WatchDispatcher,
  WatchRegistry,
  defaultPolicy,
  matches,
  matchesSource,
  watchBinding,
  type WatchRemovalReason,
} from '../src/index.js';
import { RUN, until } from './helpers.js';
import { AGENT, OWNER, STRANGER_HUMAN, TARGET, draft, eve, group, world } from './watch-helpers.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tempPath = () => {
  const dir = mkdtempSync(join(tmpdir(), 'aio-watch-ext-'));
  dirs.push(dir);
  return join(dir, 'log.sqlite');
};

function clockWorld(o: { startAt?: number; watchLimit?: number; path?: string; allow?: Parameters<typeof defaultPolicy>[0]['watchAllowlist'] } = {}) {
  let now = o.startAt ?? 1_700_000_000_000;
  const log = new SqliteSessionLog({ path: o.path ?? ':memory:' });
  const hub = new Hub(log);
  const policy = defaultPolicy({
    owners: ['fake:alice'],
    selfAccounts: ['fake:mybot'],
    run: RUN,
    ...(o.allow ? { watchAllowlist: o.allow } : {}),
    ...(o.watchLimit !== undefined ? { watchLimit: o.watchLimit } : {}),
  });
  const lanes = new Map<string, Lane>();
  const turns: InputRecord[][] = [];
  const harness = new FakeHarness(async (t) => {
    turns.push(t.inputs);
    t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
  });
  const lane = (sessionKey: string) => {
    let l = lanes.get(sessionKey);
    if (!l) lanes.set(sessionKey, (l = new Lane({ sessionKey, harness, hub, policy, thinkingHeadline: null })));
    return l;
  };
  const removed: { watch: Watch; reason: WatchRemovalReason }[] = [];
  const registry = new WatchRegistry({ db: log.db, now: () => now });
  const watches = new WatchDispatcher({
    registry,
    policy,
    lanes: lane,
    replyRoute: () => ({ channel: 'fake', account: 'default', conversationId: 'owner-dm' }),
    now: () => now,
    onRemoved: (watch, reason) => removed.push({ watch, reason }),
  });
  watches.start();
  const ingress = new Ingress({ policy, lanes: lane, watches });
  const idle = async () => {
    await watches.idle();
    await Promise.all([...lanes.values()].map((l) => l.whenIdle()));
  };
  const close = async () => {
    watches.stop();
    await idle();
    log.close();
  };
  return {
    log,
    hub,
    ingress,
    watches,
    registry,
    lanes,
    turns,
    removed,
    get now() {
      return now;
    },
    advance(ms: number) {
      now += ms;
    },
    idle,
    close,
  };
}

describe('canonical OTP / verification code scenario (once + ttlMs)', () => {
  it('triggers once on matching bank OTP email, deletes the watch immediately, and ignores subsequent emails even across restart', async () => {
    const path = tempPath();
    const w = clockWorld({ path });

    const added = await w.watches.add(OWNER, {
      id: 'otp-bank',
      source: { channel: 'mail', senders: ['noreply@bank.example'] },
      filter: { keywords: ['验证码'] },
      target: { sessionKey: TARGET },
      mode: 'trigger',
      once: true,
      ttlMs: 600_000,
      note: 'wait for bank OTP',
    });
    expect(added.ok).toBe(true);
    if (!added.ok) throw new Error('expected ok');
    expect(added.watch.once).toBe(true);
    expect(added.watch.expiresAt).toBe(w.now + 600_000);
    expect('ttlMs' in added.watch).toBe(false);

    // 1. Non-matching emails (wrong sender or missing keyword) do NOT trigger and watch stays active.
    const wrongSender = await w.ingress.accept(
      fakeEnvelope({
        id: 'mail-1',
        channel: 'mail',
        conversation: { id: 'inbox', kind: 'mail' },
        sender: { channelUserId: 'promo@shop.example', evidence: 'dkim_pass' },
        text: '您的验证码 000000',
      }),
    );
    expect(wrongSender.watched).toBeUndefined();

    const wrongBody = await w.ingress.accept(
      fakeEnvelope({
        id: 'mail-2',
        channel: 'mail',
        conversation: { id: 'inbox', kind: 'mail' },
        sender: { channelUserId: 'noreply@bank.example', evidence: 'dkim_pass' },
        text: 'Monthly account statement ready',
      }),
    );
    expect(wrongBody.watched).toBeUndefined();
    await w.idle();
    expect(w.turns).toHaveLength(0);
    expect(w.watches.list().map((x) => x.id)).toEqual(['otp-bank']);

    // 2. Matching email triggers ONCE and delivers to the requesting session.
    const match1 = await w.ingress.accept(
      fakeEnvelope({
        id: 'mail-3',
        channel: 'mail',
        conversation: { id: 'inbox', kind: 'mail' },
        sender: { channelUserId: 'noreply@bank.example', evidence: 'dkim_pass' },
        text: '您的登录验证码 123456，10分钟内有效',
      }),
    );
    expect(match1.watched).toMatchObject([{ watchId: 'otp-bank', sessionKey: TARGET, action: 'trigger' }]);
    await w.idle();
    expect(w.turns).toHaveLength(1);
    expect(w.turns[0]![0]!.content).toEqual([{ type: 'text', text: '您的登录验证码 123456，10分钟内有效' }]);

    // 3. The watch is immediately deleted and removal listeners were notified.
    expect(w.watches.list()).toEqual([]);
    expect(w.registry.raw('otp-bank')).toBeUndefined();
    expect(w.removed).toMatchObject([{ watch: { id: 'otp-bank' }, reason: 'once' }]);

    // 4. A second matching email does NOT trigger.
    const match2 = await w.ingress.accept(
      fakeEnvelope({
        id: 'mail-4',
        channel: 'mail',
        conversation: { id: 'inbox', kind: 'mail' },
        sender: { channelUserId: 'noreply@bank.example', evidence: 'dkim_pass' },
        text: '您的登录验证码 654321，10分钟内有效',
      }),
    );
    expect(match2.watched).toBeUndefined();
    await w.idle();
    expect(w.turns).toHaveLength(1);
    await w.close();

    // 5. Across a restart, the one-shot watch stays deleted and never fires again.
    const restarted = clockWorld({ path, startAt: w.now + 1000 });
    expect(restarted.watches.list()).toEqual([]);
    const match3 = await restarted.ingress.accept(
      fakeEnvelope({
        id: 'mail-5',
        channel: 'mail',
        conversation: { id: 'inbox', kind: 'mail' },
        sender: { channelUserId: 'noreply@bank.example', evidence: 'dkim_pass' },
        text: '您的登录验证码 999999',
      }),
    );
    expect(match3.watched).toBeUndefined();
    await restarted.idle();
    expect(restarted.turns).toHaveLength(0);
    await restarted.close();
  });

  it('auto-removes once watches on context delivery and on digest flush', async () => {
    const w = world();
    // once + context
    await w.watches.add(OWNER, draft({ id: 'once-ctx', mode: 'context', once: true }));
    const c1 = await w.ingress.accept(fakeEnvelope({ id: 'c1', sender: eve, conversation: group, text: 'first' }));
    expect(c1.watched).toMatchObject([{ watchId: 'once-ctx', action: 'context' }]);
    expect(w.watches.list().map((x) => x.id)).toEqual([]);
    const c2 = await w.ingress.accept(fakeEnvelope({ id: 'c2', sender: eve, conversation: group, text: 'second' }));
    expect(c2.watched).toBeUndefined();

    // once + digest (removed after first flush, not on first buffered item)
    await w.watches.add(OWNER, draft({ id: 'once-dg', mode: 'digest', digest: { everyMs: 3_600_000, maxItems: 2 }, once: true }));
    await w.ingress.accept(fakeEnvelope({ id: 'd1', sender: eve, conversation: group, text: 'item 1' }));
    expect(w.watches.list().map((x) => x.id)).toEqual(['once-dg']);
    await w.ingress.accept(fakeEnvelope({ id: 'd2', sender: eve, conversation: group, text: 'item 2' }));
    await w.idle();
    expect(w.turns).toHaveLength(1);
    expect(w.watches.list()).toEqual([]);
    await w.ingress.accept(fakeEnvelope({ id: 'd3', sender: eve, conversation: group, text: 'item 3' }));
    await w.idle();
    expect(w.turns).toHaveLength(1);
    await w.close();
  });
});

describe('TTL expiration and active sweeping', () => {
  it('actively reaps expired watches on timer and refuses matching after expiresAt', async () => {
    const w = world();
    const removed: { id: string; reason: WatchRemovalReason }[] = [];
    w.watches.onRemoved((watch, reason) => removed.push({ id: watch.id, reason }));

    const r = await w.watches.add(OWNER, draft({ id: 'short-ttl', mode: 'trigger', ttlMs: 40 }));
    expect(r.ok).toBe(true);
    expect(w.registry.raw('short-ttl')).toBeDefined();

    // Wait for the active expiry timer to fire without calling list() or fanout().
    await until(() => w.registry.raw('short-ttl') === undefined, 2000);
    expect(removed).toContainEqual({ id: 'short-ttl', reason: 'expired' });

    const late = await w.ingress.accept(fakeEnvelope({ id: 'late-1', sender: eve, conversation: group, text: 'too late' }));
    expect(late.watched).toBeUndefined();
    await w.idle();
    expect(w.turns).toHaveLength(0);
    await w.close();
  });

  it('pruneExpired removes expired watches and their delivery state and rejects invalid ttlMs', async () => {
    const w = clockWorld();
    expect(await w.watches.add(OWNER, draft({ id: 'bad1', ttlMs: 0 }))).toMatchObject({ ok: false, code: 'invalid' });
    expect(await w.watches.add(OWNER, draft({ id: 'bad2', ttlMs: -50 }))).toMatchObject({ ok: false, code: 'invalid' });

    await w.watches.add(OWNER, draft({ id: 'w-exp', ttlMs: 1000 }));
    await w.watches.add(OWNER, draft({ id: 'w-keep', ttlMs: 5000 }));
    w.registry.claim('w-exp', 'fake:e1');

    w.advance(1500);
    // includeExpired sees it before pruning
    expect(w.watches.list({ includeExpired: true }).map((x) => x.id)).toEqual(['w-exp', 'w-keep']);
    const pruned = w.watches.pruneExpired();
    expect(pruned.map((x) => x.id)).toEqual(['w-exp']);
    expect(w.registry.raw('w-exp')).toBeUndefined();
    expect(w.watches.list().map((x) => x.id)).toEqual(['w-keep']);
    expect(w.removed).toMatchObject([{ watch: { id: 'w-exp' }, reason: 'expired' }]);
    await w.close();
  });
});

describe('session-end cleanup and per-session watchLimit', () => {
  it('removeByTarget removes watches targeting or created by a session without touching others', async () => {
    const w = clockWorld({ allow: [{ channel: 'fake' }] });
    await w.watches.add(OWNER, draft({ id: 'target-s1', target: { sessionKey: 's1' } }));
    await w.watches.add(
      { kind: 'agent', principal: null, evidence: 'daemon', declared: 'session:s1', via: 'agent:a:s1', adapter: 'agent' },
      draft({ id: 'created-by-s1', target: { sessionKey: 's1' } }),
    );
    await w.watches.add(OWNER, draft({ id: 'other-s2', target: { sessionKey: 's2' } }));

    const removed = w.watches.removeByTarget('s1');
    expect(removed.map((x) => x.id).sort()).toEqual(['created-by-s1', 'target-s1']);
    expect(w.watches.list().map((x) => x.id)).toEqual(['other-s2']);
    expect(w.removed.filter((r) => r.reason === 'session_end').map((r) => r.watch.id).sort()).toEqual(['created-by-s1', 'target-s1']);
    await w.close();
  });

  it('enforces per-session watchLimit without double-counting replacements or expired watches', async () => {
    const w = clockWorld({ watchLimit: 2 });
    expect((await w.watches.add(OWNER, draft({ id: 'w1', ttlMs: 1000 }))).ok).toBe(true);
    expect((await w.watches.add(OWNER, draft({ id: 'w2', ttlMs: 10_000 }))).ok).toBe(true);

    // 3rd watch for the same session is rejected, naming the limit.
    const third = await w.watches.add(OWNER, draft({ id: 'w3' }));
    expect(third).toMatchObject({ ok: false, code: 'forbidden' });
    if (!third.ok) expect(third.message).toContain('2');

    // Replacing an existing watch with the same id succeeds (no double-counting).
    const replaced = await w.watches.add(OWNER, draft({ id: 'w2', note: 'updated', ttlMs: 10_000 }));
    expect(replaced).toMatchObject({ ok: true, watch: { id: 'w2', note: 'updated' } });

    // Another session has its own independent quota.
    expect((await w.watches.add(OWNER, draft({ id: 'other-1', target: { sessionKey: 'session-b' } }))).ok).toBe(true);

    // Once w1 expires, adding w3 succeeds because expired watches are reaped first.
    w.advance(2000);
    expect((await w.watches.add(OWNER, draft({ id: 'w3' }))).ok).toBe(true);
    expect(w.watches.list({ target: TARGET }).map((x) => x.id)).toEqual(['w2', 'w3']);
    await w.close();
  });

  it('allows unlimited watches per session by default when watchLimit is not configured', async () => {
    const w = clockWorld();
    for (let i = 0; i < 30; i++) {
      expect((await w.watches.add(OWNER, draft({ id: `wu-${i}` }))).ok).toBe(true);
    }
    expect(w.watches.list({ target: TARGET })).toHaveLength(30);
    await w.close();
  });
});

describe('generalized subscription sources', () => {
  it('validates that at least one source selector is provided', async () => {
    const w = clockWorld();
    expect(await w.watches.add(OWNER, { source: {}, target: { sessionKey: TARGET }, mode: 'context' })).toMatchObject({ ok: false, code: 'invalid' });
    expect(await w.watches.add(OWNER, { source: { channel: '   ' }, target: { sessionKey: TARGET }, mode: 'context' })).toMatchObject({ ok: false, code: 'invalid' });
    expect(await w.watches.add(OWNER, { source: { provider: 'github' }, target: { sessionKey: TARGET }, mode: 'context' })).toMatchObject({ ok: true });
    expect(await w.watches.add(OWNER, { source: { webhook: 'ci-hook' }, target: { sessionKey: TARGET }, mode: 'context' })).toMatchObject({ ok: true });
    expect(await w.watches.add(OWNER, { source: { schedule: 'daily' }, target: { sessionKey: TARGET }, mode: 'context' })).toMatchObject({ ok: true });
    expect(await w.watches.add(OWNER, { source: { agentEvent: { event: 'agent.finished' } }, target: { sessionKey: TARGET }, mode: 'context' })).toMatchObject({ ok: true });
    await w.close();
  });

  it('matches provider, webhook, schedule, and agentEvent in matchesSource, watchBinding/matches, and Ingress', async () => {
    const w = clockWorld({ watchLimit: 20 });
    await w.watches.add(OWNER, { id: 'w-prov', source: { provider: 'linear' }, target: { sessionKey: 's-prov' }, mode: 'trigger' });
    await w.watches.add(OWNER, { id: 'w-hook', source: { webhook: 'github-pr' }, target: { sessionKey: 's-hook' }, mode: 'trigger' });
    await w.watches.add(OWNER, { id: 'w-sched', source: { schedule: 'morning-check' }, target: { sessionKey: 's-sched' }, mode: 'context' });
    await w.watches.add(OWNER, {
      id: 'w-ae-fin',
      source: { agentEvent: { event: 'agent.finished', agent: 'coder', machineId: 'mac-1' } },
      target: { sessionKey: 's-ae' },
      mode: 'trigger',
    });
    await w.watches.add(OWNER, {
      id: 'w-ae-need',
      source: { agentEvent: { event: 'agent.needs_you', sessionKey: 'worker:1' } },
      target: { sessionKey: 's-need' },
      mode: 'trigger',
    });

    // sourceKind filtering
    expect(w.watches.list({ sourceKind: 'provider' }).map((x) => x.id)).toEqual(['w-prov']);
    expect(w.watches.list({ sourceKind: 'webhook' }).map((x) => x.id)).toEqual(['w-hook']);
    expect(w.watches.list({ sourceKind: 'schedule' }).map((x) => x.id)).toEqual(['w-sched']);
    expect(w.watches.list({ sourceKind: 'agentEvent' }).map((x) => x.id)).toEqual(['w-ae-fin', 'w-ae-need']);

    // 1. provider: via channel='provider' + account, AND via env.source.provider
    const provEnv1 = fakeEnvelope({ id: 'p1', channel: 'provider', account: 'linear', text: 'issue created' });
    const provEnv2 = fakeEnvelope({ id: 'p2', channel: 'custom', account: 'a', source: { kind: 'extension_event', provider: 'linear' }, text: 'issue updated' });
    const provMiss = fakeEnvelope({ id: 'p3', channel: 'provider', account: 'jira', text: 'wrong provider' });
    expect(matchesSource({ provider: 'linear' }, provEnv1)).toBe(true);
    expect(matchesSource({ provider: 'linear' }, provEnv2)).toBe(true);
    expect(matchesSource({ provider: 'linear' }, provMiss)).toBe(false);
    expect((await w.ingress.accept(provEnv1)).watched).toMatchObject([{ watchId: 'w-prov', action: 'trigger' }]);
    expect((await w.ingress.accept(provEnv2)).watched).toMatchObject([{ watchId: 'w-prov', action: 'trigger' }]);
    expect((await w.ingress.accept(provMiss)).watched).toBeUndefined();

    // 2. webhook: via channel='http-webhook' (account or conversation.id), AND via env.source.webhook
    const hookEnv1 = fakeEnvelope({ id: 'h1', channel: 'http-webhook', account: 'default', conversation: { id: 'github-pr', kind: 'other' }, text: 'PR merged' });
    const hookEnv2 = fakeEnvelope({ id: 'h2', channel: 'custom', account: 'a', source: { kind: 'webhook', webhook: 'github-pr' }, text: 'PR comment' });
    const hookMiss = fakeEnvelope({ id: 'h3', channel: 'http-webhook', account: 'stripe', conversation: { id: 'stripe', kind: 'other' }, text: 'charge' });
    expect((await w.ingress.accept(hookEnv1)).watched).toMatchObject([{ watchId: 'w-hook', action: 'trigger' }]);
    expect((await w.ingress.accept(hookEnv2)).watched).toMatchObject([{ watchId: 'w-hook', action: 'trigger' }]);
    expect((await w.ingress.accept(hookMiss)).watched).toBeUndefined();

    // 3. schedule: via source.kind='timer' + context.schedule / origin.via
    const schedEnv: InboundEnvelope = fakeEnvelope({
      id: 'sc1',
      channel: 'schedule',
      account: 'schedule',
      conversation: { id: 'morning-check', kind: 'other' },
      context: { schedule: 'morning-check' },
      source: { kind: 'timer' },
      text: '[schedule morning-check] run check',
    });
    const schedOrigin: Origin = { kind: 'system', principal: null, evidence: 'none', via: 'schedule:morning-check', adapter: 'schedule' };
    expect(matchesSource({ schedule: 'morning-check' }, schedEnv, schedOrigin)).toBe(true);
    expect(matches(watchBinding(w.registry.get('w-sched')!).match, schedEnv, schedOrigin)).toBe(true);
    expect((await w.ingress.accept(schedEnv)).watched).toMatchObject([{ watchId: 'w-sched', action: 'context' }]);

    // 4. agentEvent: agent.finished & agent.needs_you delivered through a channel
    const finEnv = fakeEnvelope({
      id: 'ae1',
      channel: 'mesh',
      content: [{ type: 'event', name: 'agent.finished', data: { agent: 'coder', sessionKey: 'run:r9', machineId: 'mac-1', status: 'completed' } }],
    });
    const finWrongMachine = fakeEnvelope({
      id: 'ae2',
      channel: 'mesh',
      content: [{ type: 'event', name: 'agent.finished', data: { agent: 'coder', sessionKey: 'run:r10', machineId: 'mac-2' } }],
    });
    const needEnv = fakeEnvelope({
      id: 'ae3',
      channel: 'mesh',
      content: [{ type: 'event', name: 'agent.needs_you', data: { agent: 'coder', sessionKey: 'worker:1', title: 'Approve deploy?' } }],
    });
    expect((await w.ingress.accept(finEnv)).watched).toMatchObject([{ watchId: 'w-ae-fin', action: 'trigger' }]);
    expect((await w.ingress.accept(finWrongMachine)).watched).toBeUndefined();
    expect((await w.ingress.accept(needEnv)).watched).toMatchObject([{ watchId: 'w-ae-need', action: 'trigger' }]);

    await w.idle();
    await w.close();
  });

  it('supports watchAllowlist for generalized sources', async () => {
    const w = clockWorld({
      allow: [
        { webhook: 'ci-hook' },
        { agentEvent: { event: 'agent.finished', agent: 'worker' } },
      ],
    });
    expect(await w.watches.add(AGENT, { id: 'a1', source: { webhook: 'ci-hook' }, target: { sessionKey: TARGET }, mode: 'context' })).toMatchObject({ ok: true });
    expect(await w.watches.add(AGENT, { id: 'a2', source: { webhook: 'other' }, target: { sessionKey: TARGET }, mode: 'context' })).toMatchObject({ ok: false, code: 'forbidden' });
    expect(await w.watches.add(AGENT, { id: 'a3', source: { agentEvent: { event: 'agent.finished', agent: 'worker' } }, target: { sessionKey: TARGET }, mode: 'context' })).toMatchObject({ ok: true });
    expect(await w.watches.add(AGENT, { id: 'a4', source: { agentEvent: { event: 'agent.finished', agent: 'other' } }, target: { sessionKey: TARGET }, mode: 'context' })).toMatchObject({ ok: false, code: 'forbidden' });
    await w.close();
  });
});
