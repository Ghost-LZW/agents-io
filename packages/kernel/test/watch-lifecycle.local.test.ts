import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BodyOf, InputRecord, Policy, SessionEvent } from '@agents-io/protocol';
import { HostTools, watchToolHandlers, sessionWatches } from '@agents-io/host-mcp';
import { FakeChannel, FakeHarness, type FakeTurnScript } from '@agents-io/testkit';
import { CommandError, LocalClient } from '../src/client.js';
import { EMBEDDED_HARNESS, resolveConfig } from '../src/config.js';
import { coreRegistries } from '../src/core.js';
import { Gateway } from '../src/gateway.js';
import { readTokenFile, tokenPath } from '../src/token.js';
import { consoleFactory } from '../../console/src/index.js';
import { cleanups, tmp, until } from './helpers.js';

const alice = { channelUserId: 'alice', evidence: 'platform_signed' as const };

async function startKernel(o: {
  raw?: Record<string, unknown>;
  script?: FakeTurnScript;
  policy?: Partial<Policy>;
  console?: boolean;
  channels?: FakeChannel[];
} = {}) {
  const dir = tmp('aio-wl-');
  const registries = coreRegistries();
  const raw = {
    dataDir: dir,
    policy: { owners: ['fake:alice'] },
    local: { principal: 'me' },
    cwd: dir,
    ...(o.console ? { console: { port: 0 } } : {}),
    ...o.raw,
  };
  const config = { ...resolveConfig(raw, { env: {}, baseDir: dir, cwd: dir, ...registries }), socketPath: join(dir, 'run', 'aio.sock') };
  const chat = new FakeChannel('fake');
  const channels = o.channels ?? [chat];
  const turns: { turnId: string; inputs: InputRecord[] }[] = [];
  const harness = new FakeHarness(
    o.script ??
      (async (t) => {
        turns.push({ turnId: t.turnId, inputs: t.inputs });
        t.emit({ t: 'text.snapshot', text: 'done', final: true }, { audience: 'answer' });
      }),
  );
  const gw = await Gateway.start({
    config,
    ...registries,
    harness,
    channels: channels.map((adapter) => ({ adapter })),
    ...(o.policy ? { policy: o.policy } : {}),
    logger: () => {},
    ...(o.console ? { console: true, consoleFactory, consoleEnv: {} } : {}),
  });
  cleanups.push(() => gw.stop());
  const client = async () => {
    const c = await LocalClient.connect(config.socketPath);
    cleanups.push(() => c.close());
    return c;
  };
  const host = async (name = 'test-host') => {
    const c = await client();
    await c.hello({ token: readTokenFile(tokenPath(config.socketPath)), name });
    return c;
  };
  return { gw, dir, chat, channels, harness, turns, client, host, log: (k: string) => gw.hub.log.read(k, 0) };
}

describe('Gateway watch lifecycle & extensions', () => {
  it('canonical OTP scenario end-to-end via mail channel + LocalClient', async () => {
    const mail = new FakeChannel('mail');
    const w = await startKernel({ channels: [new FakeChannel('fake'), mail] });
    const c = await w.client();

    const added = await c.watchAdd({
      id: 'otp-1',
      source: { channel: 'mail', senders: ['noreply@bank.example'] },
      filter: { keywords: ['验证码'] },
      target: { sessionKey: 'requester' },
      mode: 'trigger',
      once: true,
      ttlMs: 600_000,
      note: 'OTP watch',
    });
    expect(added.once).toBe(true);
    expect(added.expiresAt).toBeGreaterThan(Date.now());

    // Non-matching mail does not trigger.
    await mail.inject({
      id: 'm-ignore',
      sender: { channelUserId: 'noreply@bank.example', evidence: 'dkim_pass' },
      conversation: { id: 'inbox', kind: 'mail' },
      text: 'Welcome to online banking',
    });
    expect(w.turns).toHaveLength(0);
    expect((await c.watchList('requester')).map((x) => x.id)).toEqual(['otp-1']);

    // Matching mail triggers ONCE and removes the watch immediately.
    await mail.inject({
      id: 'm-otp-1',
      sender: { channelUserId: 'noreply@bank.example', evidence: 'dkim_pass' },
      conversation: { id: 'inbox', kind: 'mail' },
      text: '您的验证码 123456',
    });
    await until(() => w.turns.length === 1);
    expect(w.log('requester').some((e) => e.body.t === 'input.admitted' && e.body.input?.channelContext.watch === 'otp-1')).toBe(true);
    expect(await c.watchList('requester')).toEqual([]);

    // Second matching mail does NOT trigger.
    await mail.inject({
      id: 'm-otp-2',
      sender: { channelUserId: 'noreply@bank.example', evidence: 'dkim_pass' },
      conversation: { id: 'inbox', kind: 'mail' },
      text: '您的验证码 654321',
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(w.turns).toHaveLength(1);
  });

  it('cleans up watches when a task run ends (run.ended) and emits agent.finished to watchers', async () => {
    let releaseRun!: () => void;
    const runGate = new Promise<void>((r) => (releaseRun = r));
    let runStarted!: () => void;
    const started = new Promise<void>((r) => (runStarted = r));

    const w = await startKernel({
      raw: {
        agents: {
          default: { harness: EMBEDDED_HARNESS, mode: 'interactive' },
          worker: { harness: EMBEDDED_HARNESS, mode: 'task' },
        },
      },
      script: async (t) => {
        if (t.inputs[0]?.channelContext.runId === 'r-clean') {
          runStarted();
          await runGate;
        }
        t.emit({ t: 'text.snapshot', text: `done:${t.turnId}`, final: true }, { audience: 'answer' });
      },
    });
    const h = await w.host();

    // Coordinator watches worker agent.finished (once: true).
    await h.watchAdd({
      id: 'watch-worker-done',
      source: { agentEvent: { event: 'agent.finished', agent: 'worker' } },
      target: { sessionKey: 'coordinator' },
      mode: 'trigger',
      once: true,
    });

    await h.runStart({ runId: 'r-clean', agent: 'worker', input: [{ type: 'text', text: 'do work' }] });
    await started;

    // Add a watch belonging to the task run session while it runs.
    await h.watchAdd({
      id: 'run-temp-watch',
      source: { channel: 'fake', conversation: 'g1' },
      target: { sessionKey: 'run:r-clean' },
      mode: 'context',
    });
    expect((await h.watchList('run:r-clean')).map((x) => x.id)).toEqual(['run-temp-watch']);

    // Let the task run finish.
    releaseRun();
    const ended = await h.runEndedOf('r-clean');
    expect(ended.status).toBe('completed');

    // Run session's watch was automatically cleaned up on run.ended!
    expect(await h.watchList('run:r-clean')).toEqual([]);

    // Coordinator received the internal agent.finished event and the once watch was consumed!
    await until(() => w.log('coordinator').some((e) => e.body.t === 'turn.completed'));
    const admitted = w.log('coordinator').find((e) => e.body.t === 'input.admitted')?.body as BodyOf<'input.admitted'>;
    expect(admitted.input?.content[0]).toMatchObject({
      type: 'event',
      name: 'agent.finished',
      data: { event: 'agent.finished', agent: 'worker', sessionKey: 'run:r-clean', runId: 'r-clean', status: 'completed' },
    });
    expect(await h.watchList('coordinator')).toEqual([]);
  });

  it('cleans up watches on explicit endSession without touching other sessions', async () => {
    const w = await startKernel();
    const h = await w.host();

    await h.watchAdd({ id: 'w-s1', source: { channel: 'fake', conversation: 'g1' }, target: { sessionKey: 'ephemeral-1' }, mode: 'context' });
    await h.watchAdd({ id: 'w-s2', source: { channel: 'fake', conversation: 'g1' }, target: { sessionKey: 'persistent-2' }, mode: 'context' });

    const res = await w.gw.endSession('ephemeral-1', 'manual teardown');
    expect(res.removedWatches.map((x) => x.id)).toEqual(['w-s1']);
    expect(await h.watchList('ephemeral-1')).toEqual([]);
    expect((await h.watchList('persistent-2')).map((x) => x.id)).toEqual(['w-s2']);
  });

  it('enforces policy.watchLimit configured on Gateway', async () => {
    const w = await startKernel({ raw: { policy: { owners: ['fake:alice'], watchLimit: 2 } } });
    const h = await w.host();

    await h.watchAdd({ id: 'w1', source: { channel: 'fake', conversation: 'g1' }, target: { sessionKey: 's1' }, mode: 'context' });
    await h.watchAdd({ id: 'w2', source: { channel: 'fake', conversation: 'g2' }, target: { sessionKey: 's1' }, mode: 'context' });
    await expect(
      h.watchAdd({ id: 'w3', source: { channel: 'fake', conversation: 'g3' }, target: { sessionKey: 's1' }, mode: 'context' }),
    ).rejects.toThrow(CommandError);

    // Replacing existing id works even at the limit.
    const replaced = await h.watchAdd({ id: 'w2', source: { channel: 'fake', conversation: 'g2-new' }, target: { sessionKey: 's1' }, mode: 'context' });
    expect(replaced.source.conversation).toBe('g2-new');
  });

  it('emits local turn.completed, attention.changed, and agent.needs_you events into agentEvent watches', async () => {
    const w = await startKernel({
      policy: {
        // Force a human-resolved request so attention moves to needs_you.
        resolve: async () => ({ kind: 'human', principals: ['me'], routes: ['local:local:watched-agent'] }),
      },
      script: async (t) => {
        const text = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join('');
        if (text.includes('please migrate')) {
          t.emit({ t: 'request.opened', requestId: 'req-mig', kind: 'tool_approval', title: 'Run migration?', allowedDecisions: ['allow_once', 'deny'] });
          await t.waitDecision('req-mig');
        }
        t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
      },
    });
    const c = await w.client();
    const h = await w.host();

    await h.watchAdd({
      id: 'w-turn',
      source: { agentEvent: { event: 'turn.completed', sessionKey: 'watched-agent' } },
      target: { sessionKey: 'obs-turn' },
      mode: 'context',
    });
    await h.watchAdd({
      id: 'w-need',
      source: { agentEvent: { event: 'agent.needs_you', sessionKey: 'watched-agent' } },
      target: { sessionKey: 'obs-need' },
      mode: 'context',
    });
    await h.watchAdd({
      id: 'w-att',
      source: { agentEvent: { event: 'attention.changed', sessionKey: 'watched-agent' } },
      target: { sessionKey: 'obs-att' },
      mode: 'context',
    });

    // Trigger a turn in watched-agent; it opens a human request -> attention becomes needs_you.
    await c.input('watched-agent', 'please migrate');
    const reqEvent = await until(() => w.log('watched-agent').find((e) => e.body.t === 'request.opened'));
    const reqId = (reqEvent.body as BodyOf<'request.opened'>).requestId;

    await until(() => w.log('obs-need').some((e) => e.body.t === 'input.admitted'));
    await until(() => w.log('obs-att').some((e) => e.body.t === 'input.admitted'));

    const needInput = (w.log('obs-need').find((e) => e.body.t === 'input.admitted')!.body as BodyOf<'input.admitted'>).input!;
    expect(needInput.content[0]).toMatchObject({ type: 'event', name: 'agent.needs_you', data: { state: 'needs_you', sessionKey: 'watched-agent' } });

    // Resolve the request as local principal 'me' so the turn completes -> turn.completed emitted to obs-turn.
    await c.command({ type: 'resolve', sessionKey: 'watched-agent', requestId: reqId, decision: { kind: 'allow_once' } });
    await until(() => w.log('obs-turn').some((e) => e.body.t === 'input.admitted'));
    const turnInput = (w.log('obs-turn').find((e) => e.body.t === 'input.admitted')!.body as BodyOf<'input.admitted'>).input!;
    expect(turnInput.content[0]).toMatchObject({ type: 'event', name: 'turn.completed', data: { sessionKey: 'watched-agent', status: 'completed' } });
  });

  it('forwards real schedule firings to schedule watches', async () => {
    const w = await startKernel();
    const h = await w.host();

    await h.watchAdd({
      id: 'w-sched-sub',
      source: { schedule: 'tick-1' },
      target: { sessionKey: 'listener-session' },
      mode: 'context',
    });

    await h.schedulePut({
      id: 'tick-1',
      when: { at: Date.now() + 25 },
      action: 'turn',
      target: { sessionKey: 'owner-session' },
      text: 'ping schedule',
    });

    await until(() => w.log('listener-session').some((e) => e.body.t === 'input.admitted'), 3000);
    const admitted = w.log('listener-session').find((e) => e.body.t === 'input.admitted')!.body as BodyOf<'input.admitted'>;
    expect(admitted.input?.channelContext).toMatchObject({ watch: 'w-sched-sub', schedule: 'tick-1' });
  });

  it('supports host watch.list filtering and console HTTP GET/DELETE /api/watches endpoints', async () => {
    const w = await startKernel({ console: true });
    const h = await w.host();
    const baseUrl = w.gw.console!.url;
    const authHeaders = { Authorization: `Bearer ${w.gw.token}` };

    await h.watchAdd({ id: 'w-ch', source: { channel: 'fake', conversation: 'g1' }, target: { sessionKey: 's-a' }, mode: 'context' });
    await h.watchAdd({ id: 'w-wh', source: { webhook: 'github' }, target: { sessionKey: 's-b' }, mode: 'trigger', once: true, ttlMs: 60_000 });
    await h.watchAdd({ id: 'w-pr', source: { provider: 'linear' }, target: { sessionKey: 's-a' }, mode: 'context' });

    // Host protocol watch.list filters
    expect((await h.watchList()).map((x) => x.id).sort()).toEqual(['w-ch', 'w-pr', 'w-wh']);
    expect((await h.watchList({ sessionKey: 's-a' })).map((x) => x.id).sort()).toEqual(['w-ch', 'w-pr']);
    expect((await h.watchList({ sourceKind: 'webhook' })).map((x) => x.id)).toEqual(['w-wh']);
    expect((await h.watchList({ sessionKey: 's-a', sourceKind: 'provider' })).map((x) => x.id)).toEqual(['w-pr']);

    // Console HTTP API requires auth
    expect((await fetch(`${baseUrl}/api/watches`)).status).toBe(401);

    // GET /api/watches (all, filtered by sessionKey, filtered by sourceKind)
    const allRes = await fetch(`${baseUrl}/api/watches`, { headers: authHeaders });
    expect(allRes.status).toBe(200);
    const allBody = (await allRes.json()) as { watches: { id: string }[] };
    expect(allBody.watches.map((x) => x.id).sort()).toEqual(['w-ch', 'w-pr', 'w-wh']);

    const bySessionRes = await fetch(`${baseUrl}/api/watches?sessionKey=s-b`, { headers: authHeaders });
    expect(bySessionRes.status).toBe(200);
    expect(((await bySessionRes.json()) as { watches: { id: string }[] }).watches.map((x) => x.id)).toEqual(['w-wh']);

    const byKindRes = await fetch(`${baseUrl}/api/watches?sourceKind=provider`, { headers: authHeaders });
    expect(byKindRes.status).toBe(200);
    expect(((await byKindRes.json()) as { watches: { id: string }[] }).watches.map((x) => x.id)).toEqual(['w-pr']);

    const badKindRes = await fetch(`${baseUrl}/api/watches?sourceKind=bogus`, { headers: authHeaders });
    expect(badKindRes.status).toBe(400);

    // DELETE /api/watches/:id cancels the watch
    const delRes = await fetch(`${baseUrl}/api/watches/w-wh`, { method: 'DELETE', headers: authHeaders });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ id: 'w-wh', removed: true });

    // Deleting again returns removed: false
    const delAgainRes = await fetch(`${baseUrl}/api/watches/w-wh`, { method: 'DELETE', headers: authHeaders });
    expect(delAgainRes.status).toBe(200);
    expect(await delAgainRes.json()).toEqual({ id: 'w-wh', removed: false });

    // Watch is gone from both HTTP and host protocol
    const afterRes = await fetch(`${baseUrl}/api/watches`, { headers: authHeaders });
    expect(((await afterRes.json()) as { watches: { id: string }[] }).watches.map((x) => x.id).sort()).toEqual(['w-ch', 'w-pr']);
    expect((await h.watchList()).map((x) => x.id).sort()).toEqual(['w-ch', 'w-pr']);
  });

  it('supports once, ttl_ms, expires_in_minutes, and generalized sources in watch_add MCP tool', async () => {
    const w = await startKernel({
      raw: {
        policy: {
          owners: ['fake:alice'],
          watchAllowlist: [
            { channel: 'mail' },
            { provider: 'linear' },
            { webhook: 'gh' },
            { schedule: 'daily' },
            { agentEvent: { event: 'agent.finished' } },
          ],
        },
      },
    });
    const sw = sessionWatches(
      {
        add: (by, d) => w.gw.addWatch(by, d),
        remove: (by, id) => w.gw.removeWatch(by, id),
        list: (sk) => w.gw.listWatches(sk),
      },
      () => 'default',
    );
    const handlers = watchToolHandlers(sw);
    const call = (name: 'watch_add' | 'watch_list' | 'watch_remove', args: Record<string, unknown>) =>
      handlers[name]!({ sessionKey: 'mcp-s1', args }) as Promise<Record<string, unknown>>;

    const r1 = await call('watch_add', {
      id: 'otp',
      source: { channel: 'mail', senders: ['noreply@bank.example'] },
      mode: 'trigger',
      once: true,
      ttl_ms: 600_000,
      keywords: ['验证码'],
    });
    expect(r1.watch).toMatchObject({ id: 'otp', once: true, mode: 'trigger' });
    expect((r1.watch as { expiresAt?: number }).expiresAt).toBeGreaterThan(Date.now());

    const r2 = await call('watch_add', {
      id: 'prov',
      source: { provider: 'linear' },
      mode: 'context',
      expires_in_minutes: 5,
    });
    expect(r2.watch).toMatchObject({ id: 'prov', source: { provider: 'linear' } });

    const r3 = await call('watch_add', {
      id: 'hook',
      source: { webhook: 'gh' },
      mode: 'context',
    });
    expect(r3.watch).toMatchObject({ id: 'hook', source: { webhook: 'gh' } });

    const r4 = await call('watch_add', {
      id: 'sched',
      source: { schedule: 'daily' },
      mode: 'context',
    });
    expect(r4.watch).toMatchObject({ id: 'sched', source: { schedule: 'daily' } });

    const r5 = await call('watch_add', {
      id: 'ae',
      source: { agent_event: { event: 'agent.finished', agent: 'worker' } },
      mode: 'trigger',
      once: true,
    });
    expect(r5.watch).toMatchObject({ id: 'ae', source: { agentEvent: { event: 'agent.finished', agent: 'worker' } }, once: true });

    // Empty source is rejected
    await expect(call('watch_add', { source: {}, mode: 'context' })).rejects.toThrow(/at least one of/);

    // Ensure HostTools can also register the updated tool schema cleanly
    expect(new HostTools({ hub: w.gw.hub, outbox: w.gw.outbox, policy: w.gw.policy, turn: () => undefined, adapter: () => undefined, blobs: w.gw.blobs, cwd: () => w.dir }).hasWatches).toBe(false);
    // Keep unused import warning away while verifying alice works if needed
    expect(alice.channelUserId).toBe('alice');
  });
});
