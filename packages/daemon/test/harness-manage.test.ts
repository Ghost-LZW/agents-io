import { expect, it } from 'vitest';
import type { HarnessAdapter, HarnessOpenArgs, ModuleManifest, Origin, PlacementMachine } from '@agents-io/protocol';
import { FakeHarness } from '@agents-io/testkit';
import { ModuleRegistry } from '@agents-io/kernel';
import { builtinModules } from '../src/bundle.js';
import { daemon, until } from './helpers.js';

it.each(['local', 'box-a'])('places managed drives on %s and resumes the exact native session for its owner', async machine => {
  const fake = new FakeHarness(async t => { t.emit({ t: 'session.bound', nativeId: 'known' }); });
  const opened: HarnessOpenArgs[] = [];
  const name = 'example', machineId = 'm_aaaaaaaaaaaaaaaaaaaa';
  const native = { managed: true, displayName: 'Example', state: 'ready' as const, choices: [{ kind: 'model' as const, current: 'first', options: [{ value: 'first', label: 'First' }] }] };
  const place: PlacementMachine = { name: machine, machineId, self: machine === 'local', hostname: 'example.invalid', defaultCwd: '~',
    features: ['harness.manage', 'query'], state: 'ready', kinds: ['acp'], instances: [{ kind: 'acp', target: name, flavor: 'example', native }] };
  const module: ModuleManifest = {
    id: 'test-install', kind: 'feature', setup: () => ({ placement: {
      machines: () => [place],
      adapterFor: (m: string, target: string): HarnessAdapter => ({
        id: '@' + m + '/' + target, probe: () => fake.probe(), open: args => { opened.push(args); return fake.open(args); },
        placeOf: () => ({ machine: m, machineId, hostname: 'example.invalid', target, kind: 'acp' }),
      }),
      query: async (_machine, op) => op === 'harness.manage' ? { nativeId: 'old-9', cwd: '~', title: 'Earlier', name } : { cwd: '~', target: name, kind: 'acp' },
    } }),
  };
  const raw = { harnesses: { cc: { use: 'claude-code' } }, agents: { coder: { harness: 'cc' } }, defaultAgent: 'coder', topicTitles: { enabled: false } };
  const w = await daemon({ raw, moduleRegistry: new ModuleRegistry([...builtinModules.modules, module]) });
  const c = await w.client();
  const owner: Origin = { kind: 'human', principal: { id: (w.gw as unknown as { ownerPrincipals(): string[] }).ownerPrincipals()[0] ?? 'local', labels: ['owner'] }, evidence: 'daemon', via: 'local' };
  const request = { machine, action: 'import', params: { name, nativeId: 'old-9', operation: 'page-1' } };
  expect((await c.models({ machine })).models).toContainEqual(expect.objectContaining({ name: 'instance:example', flavor: 'example', native }));
  expect(await w.gw.harnessManage({ ...owner, kind: 'peer' }, request)).toMatchObject({ ok: false, code: 'forbidden' });
  const imported = await w.gw.harnessManage(owner, request);
  expect(imported).toMatchObject({ ok: true, value: { sessionKey: expect.any(String) } });
  const key = (imported as { value: { sessionKey: string } }).value.sessionKey;
  expect(await w.gw.harnessManage(owner, request)).toEqual(imported);
  expect(opened).toEqual([]);
  await w.gw.command({ type: 'input', sessionKey: key, input: { inputId: 'in-next', content: [{ type: 'text', text: 'go on' }] }, mode: 'queue' }, owner);
  await until(() => opened.length === 1);
  expect(opened[0]?.resume).toBe(machineId + '/old-9');
  await c.createSession({ machine, harness: name, model: 'id:first', input: { content: [{ type: 'text', text: 'new work' }] } });
  await until(() => opened.length === 2);
  expect(opened[1]?.run.model).toBe('first');
  expect(opened[1]?.resume).toBeUndefined();
});
