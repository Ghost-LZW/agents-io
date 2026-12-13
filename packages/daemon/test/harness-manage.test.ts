import { expect, it } from 'vitest';
import type { HarnessAdapter, HarnessOpenArgs, ModuleManifest, Origin, PlacementMachine } from '@agents-io/protocol';
import { FakeHarness } from '@agents-io/testkit';
import { ModuleRegistry } from '@agents-io/kernel';
import { builtinModules } from '../src/bundle.js';
import { daemon, until } from './helpers.js';

it.each([['local', true], ['box-a', true], ['legacy', false]] as const)('places managed drives on %s and resumes the exact native session for its owner', async (machine, history) => {
  const fake = new FakeHarness(async t => { t.emit({ t: 'session.bound', nativeId: 'known' }); });
  const opened: HarnessOpenArgs[] = [];
  const name = 'example', machineId = 'm_aaaaaaaaaaaaaaaaaaaa';
  const native = { managed: true, displayName: 'Example', state: 'ready' as const, choices: [{ kind: 'model' as const, current: 'first', options: [{ value: 'first', label: 'First' }] }] };
  const place: PlacementMachine = { name: machine, machineId, self: machine === 'local', hostname: 'example.invalid', defaultCwd: '~',
    features: ['harness.manage', 'query', ...(history ? ['acp.history'] : [])], state: 'ready', kinds: ['acp'], instances: [{ kind: 'acp', target: name, flavor: 'example', native }] };
  const module: ModuleManifest = {
    id: 'test-install', kind: 'feature', setup: () => ({ placement: {
      machines: () => [place],
      adapterFor: (m: string, target: string): HarnessAdapter => ({
        id: '@' + m + '/' + target, probe: () => fake.probe(), open: async args => {
          opened.push(args);
          const session = await fake.open(args);
          if (args.importHistory) {
            const imported = fake.sessions.at(-1)!;
            const turnId = 'o:acp:abc';
            const base = { ts: Date.now(), turnId, durability: 'durable', audience: 'status', level: 'primary' } as const;
            imported.queue.push({ ...base, turnId: undefined, body: { t: 'session.bound', nativeId: machineId + '/old-9' } });
            imported.queue.push({ ...base, body: { t: 'turn.started', turnId, initiator: 'foreign', inputIds: [], replyRoute: null } });
            imported.queue.push({ ...base, itemId: 'old', body: { t: 'item.completed', item: { type: 'user_message', status: 'completed', itemId: 'old', title: 'past input' } } });
            imported.queue.push({ ...base, audience: 'answer', body: { t: 'text.snapshot', text: 'earlier answer', final: true } });
            imported.queue.push({ ...base, body: { t: 'turn.completed', turnId, status: 'completed' } });
          }
          return session;
        },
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
  if (history) {
    await until(() => w.gw.hub.log.read(key, 0).some(e => e.body.t === 'turn.completed'));
    const rows = w.gw.hub.log.read(key, 0);
    expect(opened[0]?.importHistory).toBe(true);
    expect(rows.filter(e => e.body.t === 'input.admitted')).toHaveLength(1);
    expect(rows.filter(e => e.body.t === 'text.snapshot')).toHaveLength(1);
    expect(fake.sessions[0]?.startedRuns).toHaveLength(0);
  } else expect(opened).toEqual([]);
  await w.gw.command({ type: 'input', sessionKey: key, input: { inputId: 'in-next', content: [{ type: 'text', text: 'go on' }] }, mode: 'queue' }, owner);
  await until(() => opened.length === 1 && fake.sessions[0]?.startedRuns.length === 1);
  expect(opened[0]?.resume).toBe(machineId + '/old-9');
  await c.createSession({ machine, harness: name, model: 'id:first', input: { content: [{ type: 'text', text: 'new work' }] } });
  await until(() => opened.length === 2);
  expect(opened[1]?.run.model).toBe('first');
  expect(opened[1]?.resume).toBeUndefined();
});
