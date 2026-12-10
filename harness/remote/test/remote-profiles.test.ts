import { describe, expect, it } from 'vitest';
import type { HarnessResolveContext } from '@agents-io/protocol';
import { remoteHarnessModule } from '../src/module.js';
import { RemoteHarness } from '../src/session.js';
import { enrolled, FakeLink, hello, newHost } from './helpers.js';

function resolve(entry: Record<string, unknown>) {
  const ctx: HarnessResolveContext = {
    name: 'cc-remote',
    where: 'harnesses.cc-remote',
    env: {},
    path: (p) => p,
    secrets: {
      value: () => undefined,
      toChild: () => {},
    },
    fail: (msg) => {
      throw new Error(msg);
    },
  };
  return remoteHarnessModule.resolve!(entry, ctx);
}

describe('remote harness profiles validation', () => {
  it('accepts closed RemoteProfile fields and empty {} profiles and stores them in RemoteLaunch #HX-2', () => {
    const r = resolve({
      use: 'remote',
      machine: 'box-a',
      target: 'cc',
      remoteCwd: '~/work',
      profiles: {
        fast: { profile: 'exec-fast', model: 'haiku-x', effort: 'low', mode: 'plan', description: 'fast plan' },
        empty: {},
        restricted: { profile: 'restricted', model: 'safe-x', effort: 'low', description: 'safe' },
      },
    });
    expect(r.launch).toEqual({
      machine: 'box-a',
      target: 'cc',
      remoteCwd: '~/work',
      profiles: {
        fast: { profile: 'exec-fast', model: 'haiku-x', effort: 'low', mode: 'plan', description: 'fast plan' },
        empty: {},
        restricted: { profile: 'restricted', model: 'safe-x', effort: 'low', description: 'safe' },
      },
    });

    // Empty profiles map {} is valid too.
    const emptyMap = resolve({ use: 'remote', machine: 'box-a', target: 'cc', profiles: {} });
    expect(emptyMap.launch).toEqual({ machine: 'box-a', target: 'cc' });
  });

  it('rejects host-only or unknown keys inside remote profiles #HX-2', () => {
    const disallowed = [
      'env',
      'cwd',
      'options',
      'sdk',
      'mcp',
      'mcpServers',
      'permissionMode',
      'allowedTools',
      'disallowedTools',
      'bypassModels',
      'paths',
      'unknownKey',
    ];
    for (const key of disallowed) {
      expect(() =>
        resolve({
          use: 'remote',
          machine: 'box-a',
          target: 'cc',
          profiles: { bad: { [key]: 'x' } },
        }),
      ).toThrow(new RegExp(`harnesses\\.cc-remote\\.profiles\\.bad:.*${key}`));
    }
    expect(() => resolve({ use: 'remote', machine: 'box-a', target: 'cc', cwd: '/tmp' })).toThrow(/remoteCwd/);
    expect(() => resolve({ use: 'remote', machine: 'box-a', target: 'cc', env: { A: '1' } })).toThrow(/\.env:/);
    expect(() => resolve({ use: 'remote', machine: 'box-a', target: 'cc', options: { a: 1 } })).toThrow(/\.options:/);
  });

  it('rejects invalid field values in remote profiles #HX-2', () => {
    expect(() => resolve({ use: 'remote', machine: 'box-a', target: 'cc', profiles: { 'bad space': {} } })).toThrow(/invalid profile name/);
    expect(() => resolve({ use: 'remote', machine: 'box-a', target: 'cc', profiles: { p: 'not-object' } })).toThrow(/must be an object/);
    expect(() => resolve({ use: 'remote', machine: 'box-a', target: 'cc', profiles: { p: { profile: 'has space' } } })).toThrow(/\.profile:/);
    expect(() => resolve({ use: 'remote', machine: 'box-a', target: 'cc', profiles: { p: { model: '' } } })).toThrow(/\.model:/);
    expect(() => resolve({ use: 'remote', machine: 'box-a', target: 'cc', profiles: { p: { effort: 'bad\tval' } } })).toThrow(/\.effort:/);
    expect(() => resolve({ use: 'remote', machine: 'box-a', target: 'cc', profiles: { p: { mode: 'auto' } } })).toThrow(/\.mode:/);
    expect(() => resolve({ use: 'remote', machine: 'box-a', target: 'cc', profiles: { p: { description: 123 } } })).toThrow(/\.description:/);
  });

  it('forbids profiles.restricted from escalating profile or setting mode #ID-6 #HX-2', () => {
    expect(() =>
      resolve({
        use: 'remote',
        machine: 'box-a',
        target: 'cc',
        profiles: { restricted: { profile: 'bypass' } },
      }),
    ).toThrow(/harnesses\.cc-remote\.profiles\.restricted\.profile:.*ID-6/);

    expect(() =>
      resolve({
        use: 'remote',
        machine: 'box-a',
        target: 'cc',
        profiles: { restricted: { profile: 'exec-owner' } },
      }),
    ).toThrow(/harnesses\.cc-remote\.profiles\.restricted\.profile:.*ID-6/);

    expect(() =>
      resolve({
        use: 'remote',
        machine: 'box-a',
        target: 'cc',
        profiles: { restricted: { mode: 'plan' } },
      }),
    ).toThrow(/harnesses\.cc-remote\.profiles\.restricted\.mode:.*ID-6/);

    expect(() =>
      resolve({
        use: 'remote',
        machine: 'box-a',
        target: 'cc',
        profiles: { restricted: { mode: 'default' } },
      }),
    ).toThrow(/harnesses\.cc-remote\.profiles\.restricted\.mode:.*ID-6/);
  });

  it('open and startTurn still send only EXEC_RUN_FIELDS over the wire and never host options or profiles #HX-2', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host);
    const link = new FakeLink(h.host, machineId);
    link.connect(hello({ inventory: [{ name: 'cc', kind: 'claude-code', version: '1.0.0', mode: 'drive', caps: { steer: 'none', interrupt: true, approvals: true, questions: true, tokenDeltas: false, cancelQueued: false, injectWithoutTurn: false, resume: true, switchModelMidSession: true, switchProfileMidSession: true }, declares: {}, methods: [] }] }));

    const r = resolve({
      use: 'remote',
      machine: 'box-a',
      target: 'cc',
      remoteCwd: '~/repo',
      profiles: { fast: { profile: 'exec-fast', model: 'haiku-x', effort: 'low', mode: 'plan' } },
    });
    const harness = new RemoteHarness({
      name: 'cc-remote',
      launch: r.launch,
      kernel: { db: h.db, events: h.log.events },
      log: () => {},
    });
    const opening = harness.open({
      sessionKey: 's1',
      generation: 1,
      cwd: '/host/only',
      // An executor that does not list run.aliases is never sent them (it would refuse the field).
      run: { harness: 'cc-remote', model: 'haiku-x', effort: 'low', mode: 'plan', profile: 'exec-fast', aliases: { opus: 'opus-x' } },
      options: { profiles: { secret: { env: { SECRET: 'x' } } } },
    });
    for (let i = 0; i < 50 && !link.frames('cmd').some((c) => c.op === 'open'); i++) await new Promise((res) => setTimeout(res, 5));
    const openCmd = link.frames('cmd').find((c) => c.op === 'open')!;
    expect(openCmd).toMatchObject({
      op: 'open',
      harness: 'cc',
      cwd: '~/repo',
      run: { harness: 'cc-remote', model: 'haiku-x', effort: 'low', mode: 'plan', profile: 'exec-fast' },
    });
    expect(openCmd.run).not.toHaveProperty('aliases');
    expect(openCmd).not.toHaveProperty('options');
    expect(openCmd).not.toHaveProperty('profiles');
    h.host.answer(link, { t: 'res', cid: openCmd.cid, ok: true, value: { esid: `e_${'a'.repeat(26)}`, mode: 'opened' } });
    const session = await opening;
    await session.startTurn('t1', [{ inputId: 'in_1', origin: { kind: 'human', principal: null, evidence: 'none', via: 'test', adapter: 'test' }, content: [{ type: 'text', text: 'hi' }], replyRoute: null, channelContext: {} }], {
      harness: 'cc-remote',
      model: 'haiku-x',
      effort: 'low',
      mode: 'plan',
      profile: 'exec-fast',
      aliases: { opus: 'opus-x' },
    });
    const turnCmd = link.frames('cmd').find((c) => c.op === 'startTurn')!;
    expect(turnCmd.run).toEqual({ harness: 'cc-remote', model: 'haiku-x', effort: 'low', mode: 'plan', profile: 'exec-fast' });
    await session.close('test');
  });

  it('an executor that lists run.aliases gets them on open and startTurn #session.create.aliases #HS-2', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host);
    const link = new FakeLink(h.host, machineId);
    link.connect(hello({ exec: { impl: 'aio-exec', version: '0.1.0', features: ['run.aliases'] }, inventory: [{ name: 'cc', kind: 'claude-code', version: '1.0.0', mode: 'drive', caps: { steer: 'none', interrupt: true, approvals: true, questions: true, tokenDeltas: false, cancelQueued: false, injectWithoutTurn: false, resume: true, switchModelMidSession: true, switchProfileMidSession: true }, declares: {}, methods: [] }] }));
    const r = resolve({ use: 'remote', machine: 'box-a', target: 'cc', remoteCwd: '~/repo' });
    const harness = new RemoteHarness({ name: 'cc-remote', launch: r.launch, kernel: { db: h.db, events: h.log.events }, log: () => {} });
    const aliases = { subagent: 'sub-x', opus: 'opus-x' };
    const opening = harness.open({ sessionKey: 's2', generation: 1, cwd: '/host/only', run: { harness: 'cc-remote', model: 'm', profile: 'default', aliases } });
    for (let i = 0; i < 50 && !link.frames('cmd').some((c) => c.op === 'open'); i++) await new Promise((res) => setTimeout(res, 5));
    const openCmd = link.frames('cmd').find((c) => c.op === 'open')!;
    expect(openCmd.run).toMatchObject({ aliases });
    h.host.answer(link, { t: 'res', cid: openCmd.cid, ok: true, value: { esid: `e_${'b'.repeat(26)}`, mode: 'opened' } });
    const session = await opening;
    await session.startTurn('t2', [{ inputId: 'in_2', origin: { kind: 'human', principal: null, evidence: 'none', via: 'test', adapter: 'test' }, content: [{ type: 'text', text: 'hi' }], replyRoute: null, channelContext: {} }], { harness: 'cc-remote', model: 'm', profile: 'default', aliases });
    expect(link.frames('cmd').find((c) => c.op === 'startTurn')!.run).toMatchObject({ aliases });
    await session.close('test');
  });
});

