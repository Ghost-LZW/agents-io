import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FakeChannel, FakeHarness } from '@agents-io/testkit';
import type { RouteExplanation } from '@agents-io/protocol';
import {
  FEATURES,
  Gateway,
  LocalClient,
  calloutHooks,
  coreRegistries,
  resolveConfig,
} from '../src/index.js';
import { cleanups, closeAndWait, tmp, until } from './helpers.js';

async function startKernel(raw: Record<string, unknown> = {}) {
  const dir = tmp('aio-front-');
  const registries = coreRegistries();
  const socketPath = join(dir, 'run', 'aio.sock');
  const config = {
    ...resolveConfig(
      {
        dataDir: dir,
        cwd: dir,
        policy: { owners: ['fake:alice'] },
        ...raw,
      },
      { env: {}, baseDir: dir, cwd: dir, ...registries },
    ),
    socketPath,
  };
  const chat = new FakeChannel('fake');
  const harness = new FakeHarness(async (t) => {
    const text = t.inputs.flatMap((i) => i.content.filter((b) => b.type === 'text').map((b) => b.text)).join(' ');
    t.emit({ t: 'text.snapshot', text: `ack:${text}`, final: true }, { audience: 'answer' });
  });
  const gw = await Gateway.start({
    config,
    ...registries,
    harness,
    channels: [{ adapter: chat }],
    logger: () => {},
  });
  cleanups.push(() => gw.stop());

  const waitTurnIn = async (sessionKey: string, inputId: string) => {
    await until(() => {
      const evs = gw.hub.log.read(sessionKey, 0);
      const started = evs.find((e) => e.body.t === 'turn.started' && e.body.inputIds.includes(inputId));
      return started !== undefined && evs.some((e) => e.body.t === 'turn.completed' && e.turnId === started.turnId);
    });
  };

  const connect = async () => {
    const c = await LocalClient.connect(socketPath);
    cleanups.push(() => c.close());
    return c;
  };
  const connectHost = async (callouts: boolean | string[] = ['front']) => {
    const c = await connect();
    const hello = await c.hello({ token: gw.token, name: 'front-host', callouts });
    return { client: c, hello };
  };
  return { dir, gw, chat, waitTurnIn, connect, connectHost };
}

describe('front callout protocol, config, and Gateway integration', () => {
  it('advertises session.front feature, accepts front in host.hello.callouts, and resolves config options', async () => {
    expect(FEATURES).toContain('session.front');
    expect([...calloutHooks(['front', 'route'])]).toEqual(['route', 'front']);

    const cDefault = resolveConfig({}, { env: {}, baseDir: '/tmp', ...coreRegistries() });
    expect(cDefault.hostCallouts.frontTimeoutMs).toBe(1500);
    expect(cDefault.policy.defaultFrontSession).toBeUndefined();

    const cCustom = resolveConfig(
      { hostCallouts: { front: { timeoutMs: 250 } }, policy: { defaultFrontSession: 'desk:main' } },
      { env: {}, baseDir: '/tmp', ...coreRegistries() },
    );
    expect(cCustom.hostCallouts.frontTimeoutMs).toBe(250);
    expect(cCustom.policy.defaultFrontSession).toBe('desk:main');

    expect(() =>
      resolveConfig({ hostCallouts: { front: { timeoutMs: 0 } } }, { env: {}, baseDir: '/tmp', ...coreRegistries() }),
    ).toThrow(/invalid config/);
    expect(() =>
      resolveConfig({ policy: { defaultFrontSession: '' } }, { env: {}, baseDir: '/tmp', ...coreRegistries() }),
    ).toThrow(/invalid config/);

    const w = await startKernel();
    const { hello } = await w.connectHost(['front']);
    expect(hello.host).toBe(true);
    expect(hello.callouts).toEqual(['front']);
    expect(hello.features).toContain('session.front');
    expect(w.gw.host.answers('front')).toBe(true);
  });

  it('resolves session: "front" through connected host callout and records explanation', async () => {
    const w = await startKernel({
      bindings: [
        {
          id: 'to-front',
          match: { channel: 'fake', sourceKind: ['channel'] },
          on: 'dispatch',
          session: 'front',
          fallbackSession: { key: 'rule-fallback' },
        },
      ],
    });
    const { client: h } = await w.connectHost(['front']);
    const asked: Record<string, unknown>[] = [];
    h.onRequest('policy', (f) => {
      asked.push(f);
      return { sessionKey: 'front:active-tab', reason: 'user focused tab' };
    });

    const accepted = await w.chat.inject({
      sender: { channelUserId: 'alice', evidence: 'platform_signed' },
      text: 'hello front',
    });
    expect(accepted.accepted).toBe(true);
    await w.waitTurnIn('front:active-tab', accepted.inputId!);

    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      type: 'policy',
      hook: 'front',
      args: {
        rule: 'to-front',
        agent: 'default',
        input: { inputId: accepted.inputId },
        envelope: { channel: 'fake', conversation: { id: 'c1' } },
      },
    });

    const explained = (await h.explain(accepted.inputId!)) as RouteExplanation;
    expect(explained.matched[0]).toMatchObject({
      bindingId: 'to-front',
      sessionKey: 'front:active-tab',
      matchedCriteria: { sourceKind: 'channel' },
      front: {
        outcome: 'resolved',
        sessionKey: 'front:active-tab',
        agent: 'default',
        reason: 'user focused tab',
      },
    });
  });

  it('falls back cleanly without dropping on host offline, host without front hook, timeout, error, and empty answer', async () => {
    const w = await startKernel({
      hostCallouts: { front: { timeoutMs: 50 } },
      policy: { owners: ['fake:alice'], defaultFrontSession: 'global-front-fb' },
      bindings: [
        {
          id: 'front-rule-fb',
          match: { channel: 'fake', keywords: ['rulefb'] },
          on: 'dispatch',
          session: 'front',
          fallbackSession: { key: 'rule-fb-session' },
        },
        {
          id: 'front-global-fb',
          match: { channel: 'fake', keywords: ['globalfb'] },
          on: 'dispatch',
          session: 'front',
        },
      ],
    });

    const probe = await w.connect();
    await probe.hello({ token: w.gw.token, name: 'probe' });

    // 1. Host offline -> fallback_no_host (both rule fallback and global defaultFrontSession)
    const rOffline1 = await w.chat.inject({
      id: 'm-off-1',
      sender: { channelUserId: 'alice', evidence: 'platform_signed' },
      text: 'rulefb offline',
    });
    await w.waitTurnIn('rule-fb-session', rOffline1.inputId!);
    expect(((await probe.explain(rOffline1.inputId!)) as RouteExplanation).matched[0]!.front).toMatchObject({
      outcome: 'fallback_no_host',
      sessionKey: 'rule-fb-session',
    });

    const rOffline2 = await w.chat.inject({
      id: 'm-off-2',
      sender: { channelUserId: 'alice', evidence: 'platform_signed' },
      text: 'globalfb offline',
    });
    await w.waitTurnIn('global-front-fb', rOffline2.inputId!);
    expect(((await probe.explain(rOffline2.inputId!)) as RouteExplanation).matched[0]!.front).toMatchObject({
      outcome: 'fallback_no_host',
      sessionKey: 'global-front-fb',
    });

    // 2. Host connected WITHOUT 'front' hook -> fallback_no_host (never asked)
    const { client: routeOnly } = await w.connectHost(['route']);
    let routeOnlyAsked = 0;
    routeOnly.onRequest('policy', () => {
      routeOnlyAsked++;
      return { sessionKey: 'should-not-happen' };
    });
    const rNoHook = await w.chat.inject({
      id: 'm-nohook',
      sender: { channelUserId: 'alice', evidence: 'platform_signed' },
      text: 'rulefb nohook',
    });
    await w.waitTurnIn('rule-fb-session', rNoHook.inputId!);
    expect(routeOnlyAsked).toBe(0);
    expect(((await probe.explain(rNoHook.inputId!)) as RouteExplanation).matched[0]!.front).toMatchObject({
      outcome: 'fallback_no_host',
      sessionKey: 'rule-fb-session',
    });
    await closeAndWait(w.gw, routeOnly);

    // 3. Host connected WITH 'front' hook: timeout, error, empty -> all fall back cleanly
    const { client: h } = await w.connectHost(['front']);
    let mode: 'timeout' | 'error' | 'empty-null' | 'empty-obj' = 'timeout';
    h.onRequest('policy', async () => {
      if (mode === 'timeout') {
        await new Promise((r) => setTimeout(r, 250));
        return { sessionKey: 'too-late' };
      }
      if (mode === 'error') throw new Error('front lookup failed');
      if (mode === 'empty-null') return null;
      return { reason: 'no active window' };
    });

    const cases: Array<{ mode: typeof mode; id: string; outcome: string; reason?: string }> = [
      { mode: 'timeout', id: 'm-timeout', outcome: 'fallback_timeout' },
      { mode: 'error', id: 'm-error', outcome: 'fallback_error', reason: 'error: front lookup failed' },
      { mode: 'empty-null', id: 'm-empty-null', outcome: 'fallback_empty' },
      { mode: 'empty-obj', id: 'm-empty-obj', outcome: 'fallback_empty', reason: 'no active window' },
    ];

    for (const c of cases) {
      mode = c.mode;
      const text = `rulefb ${c.id}`;
      const res = await w.chat.inject({
        id: c.id,
        sender: { channelUserId: 'alice', evidence: 'platform_signed' },
        text,
      });
      await w.waitTurnIn('rule-fb-session', res.inputId!);
      const exp = (await probe.explain(res.inputId!)) as RouteExplanation;
      expect(exp.matched[0]!.front).toMatchObject({
        outcome: c.outcome,
        sessionKey: 'rule-fb-session',
        agent: 'default',
        ...(c.reason !== undefined ? { reason: c.reason } : {}),
      });
    }
  });

  it('defaults to target agent main session when neither fallbackSession nor policy.defaultFrontSession is set', async () => {
    const w = await startKernel({
      bindings: [
        {
          id: 'front-main-default',
          match: { channel: 'fake' },
          on: 'dispatch',
          session: 'front',
        },
      ],
    });
    const accepted = await w.chat.inject({
      id: 'm-main-fb',
      sender: { channelUserId: 'alice', evidence: 'platform_signed' },
      text: 'go to main',
    });
    await w.waitTurnIn('local:main', accepted.inputId!);
    const exp = w.gw.router.explain(accepted.inputId!);
    expect(exp?.matched[0]!.front).toMatchObject({
      outcome: 'fallback_no_host',
      sessionKey: 'local:main',
      agent: 'default',
    });
  });
});
