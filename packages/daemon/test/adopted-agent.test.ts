import { describe, expect, it } from 'vitest';
import { type HarnessAdapter, type HarnessPlace, type KernelContext, type ModuleManifest, type ObserveDeclaration, type PlacementMachine, type RulesTestResult } from '@agents-io/protocol';
import { FakeHarness } from '@agents-io/testkit';
import { ModuleRegistry } from '@agents-io/kernel';
import { adoptedSessionKey } from '@agents-io/harness-remote';
import { builtinModules } from '../src/bundle.js';
import { cli } from './cli-helpers.js';
import { daemon, until } from './helpers.js';

/*
 * A terminal a person opened and the host adopts is a placed session of a configured agent
 * (decisions 56 and 68): its key is one of that agent's (`s:<agent>:<id>`, not `observe:`), it is
 * listed and routed under that agent (`/api/sessions`, `agentOf`, `aio rules --agent`), and it runs
 * on its machine's observe instance (`@<machine>/observe-claude`, its place). A session adopted
 * before under an `observe:` key keeps that key and is listed under the same agent once its place
 * is recorded. The other machine is a module that adopts as the executors module does
 * (`agents.placed`, then `lanes.open` with `place`), and answers as its executor would.
 */

const MACHINE_ID = 'm_aaaaaaaaaaaaaaaaaaaa';
const OBSERVE = '@box-a/observe-claude';

const raw = () => ({
  harnesses: {
    cc: { use: 'claude-code' },
    'box-cc': { use: 'remote', machine: 'box-a', target: 'claude' },
  },
  agents: { main: { harness: 'cc' }, coder: { harness: 'box-cc' } },
  defaultAgent: 'main',
  topicTitles: { enabled: false },
});

/** `box-a`: a claude-code instance `claude` and its observe instance; `adopt` adopts these keys at start (`agents.placed`, `lanes.open` with `place`). */
function boxA(adopt: (k: KernelContext) => string[]) {
  const observe: ObserveDeclaration = { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript', where: 'herdr w1:p1', pane: { mux: 'herdr', server: 'default', id: 'w1:p1' } };
  const opened: { key: string; harness: string }[] = [];
  // A terminal a person opened: its binding says it follows that terminal (`observe` with no `origin`).
  const fake = new FakeHarness(async (t) => {
    t.emit({ t: 'session.bound', nativeId: `${MACHINE_ID}/native-1`, observe });
    t.emit({ t: 'text.snapshot', text: 'from the terminal', final: true }, { audience: 'answer' });
  });
  const machine: PlacementMachine = {
    name: 'box-a',
    machineId: MACHINE_ID,
    self: false,
    hostname: 'box-a.example',
    state: 'ready',
    kinds: ['claude-code'],
    defaultCwd: '~',
    features: ['query'],
    instances: [{ target: 'claude', kind: 'claude-code' }],
  };
  const adapter = (m: string, target: string): HarnessAdapter => ({
    id: `@${m}/${target}`,
    probe: () => fake.probe(),
    open: (args) => {
      opened.push({ key: args.sessionKey ?? '', harness: `@${m}/${target}` });
      return fake.open(args);
    },
    placeOf: (): HarnessPlace => ({ machine: m, machineId: MACHINE_ID, hostname: 'box-a.example', target, kind: 'claude-code' }),
  });
  const keys: string[] = [];
  let kernel: KernelContext | undefined;
  const module: ModuleManifest = {
    id: 'box',
    kind: 'feature',
    setup: (k) => ((kernel = k), {
      start: async () => {
        for (const key of adopt(k)) {
          const agent = k.agents.placed!(OBSERVE, 'claude-code');
          await k.lanes.open(key, agent, { eager: true, resume: `${MACHINE_ID}/native-1`, place: { instance: OBSERVE } });
          keys.push(key);
        }
      },
      placement: { machines: () => [machine], adapterFor: adapter, query: async () => ({}) },
    }),
  };
  return { module, opened, keys, kernel: () => kernel! };
}

const withBox = (box: { module: ModuleManifest }, dir?: string) =>
  daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]), ...(dir !== undefined ? { dir } : {}) });

describe('an adopted terminal is a placed session of a configured agent (decisions 56, 68)', () => {
  it('keyed, listed, routed and run under the agent that runs that harness on that machine; an observe: session from before reopens under the same agent #PL-1 #IR-3', async () => {
    const box = boxA((k) => [adoptedSessionKey(k.agents.placed!(OBSERVE, 'claude-code'), MACHINE_ID, 'native-1')]);
    const w = await withBox(box);
    await until(() => box.keys.length === 1);
    const key = box.keys[0]!;
    expect(key.startsWith('observe:')).toBe(false);
    expect(key.startsWith('s:coder:')).toBe(true);

    // It runs on its machine's observe instance, its place.
    const c = await w.client();
    await c.input(key, 'hi');
    await until(() => w.gw.hub.log.read(key, 0).some((e) => e.body.t === 'turn.completed'));
    expect(box.opened.map((o) => o.harness)).toEqual([OBSERVE]);
    expect(w.gw.hub.log.read(key, 0).find((e) => e.body.t === 'turn.started')?.body).toMatchObject({ run: { harness: OBSERVE } });
    expect(w.gw.sessions().find((s) => s.sessionKey === key)?.placement).toMatchObject({ machine: 'box-a', hosting: 'pane', startedBy: 'person', harness: { instance: OBSERVE } });

    // Listed under the configured agent (`GET /api/sessions`, `sessions.agentOf`), never `observe` or the placed instance.
    expect(w.gw.adminSessions().sessions.find((s) => s.sessionKey === key)).toMatchObject({ agent: 'coder' });
    expect(box.kernel().sessions.agentOf(key)).toBe('coder');

    // An io rule for that agent (`aio rules add --agent coder`) matches a request from it.
    const sock = ['--socket', w.config.socketPath];
    const added = await cli(['rules', 'add', '--id', 'coder-asks', '--on', 'request', '--agent', 'coder', '--inbox', '--json', ...sock]);
    expect(added.code).toBe(0);
    const tested = await cli(['rules', 'test', '--event', 'request', '--session', key, '--req-kind', 'question', '--risk', 'low', '--json', ...sock]);
    expect(tested.code).toBe(0);
    expect((JSON.parse(tested.out) as RulesTestResult).matched.map((m) => m.ruleId)).toContain('coder-asks');

    // As an older state directory has it: a session adopted under `observe:<machineId>/<nativeId>`, bound on the
    // placed instance, with neither place nor agent recorded. Its key stays; reopened, it is listed under the same agent.
    const legacy = `observe:${MACHINE_ID}/native-0`;
    w.gw.hub.append(legacy, { ts: Date.now(), level: 'detail', audience: 'status', durability: 'durable', harness: OBSERVE, body: { t: 'session.bound', nativeId: `${MACHINE_ID}/native-0`, observe: { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript' } } } as never);
    await w.stop();
    const again = boxA(() => [legacy]);
    const w2 = await withBox(again, w.dir);
    await until(() => again.keys.length === 1);
    expect(w2.gw.adminSessions().sessions.find((s) => s.sessionKey === legacy)).toMatchObject({ agent: 'coder' });
    expect(w2.gw.adminSessions().sessions.find((s) => s.sessionKey === key)).toMatchObject({ agent: 'coder' });
    expect(w2.gw.sessions().find((s) => s.sessionKey === legacy)?.placement).toMatchObject({ machine: 'box-a', startedBy: 'person', harness: { instance: OBSERVE } });
    await w2.stop();
  });
});
