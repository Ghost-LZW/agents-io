import { chmodSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ClientResultFrame, ModelsAnswer, SessionCreateAnswer, errors, type HarnessAdapter, type HarnessOpenArgs, type HarnessPlace, type KernelContext, type ModuleManifest, type Origin, type PlacementMachine, type SessionEvent } from '@agents-io/protocol';
import { FakeHarness } from '@agents-io/testkit';
import { FEATURES, ModuleRegistry, shortenHome } from '@agents-io/kernel';
import { builtinModules } from '../src/bundle.js';
import { newCwd } from '../src/cli.js';
import { cli } from './cli-helpers.js';
import { daemon, until } from './helpers.js';

/*
 * Creating a session somewhere with something (feature `session.create.place`, `models`;
 * INVARIANTS PL-3, PL-5; docs/HOSTS.md §4.20): the `session.create` frame checks every value in
 * order before it writes anything, answers once per opId, pins agent, launch and place together
 * and runs the first message through the normal input path; a session placed on another machine
 * runs on `@<machine>/<target>` and stays there; `models` lists the config's names per machine.
 */

const raw = () => ({
  harnesses: { cc: { use: 'claude-code', run: { model: 'sonnet' } }, cx: { use: 'codex' }, broken: { use: 'codex', env: { OPENAI_API_KEY: 'env:AIO_TEST_UNSET_KEY' } } },
  presets: { deep: { harness: 'cx', model: 'gpt-x', effort: 'high' }, gone: { harness: 'broken', model: 'gpt-y' } },
  agents: { coder: { harness: 'cc' } },
  defaultAgent: 'coder',
  topicTitles: { enabled: false },
});

const OWNER: Origin = { kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'device_only', via: 'test', adapter: 'test' };
const placedEvents = (events: SessionEvent[]) => events.filter((e) => e.body.t === 'session.placed');

/** A module that provides another machine, `box-a` (as the executors module does), with a fake harness there and the queries a create asks. */
function boxA(o: { state?: 'ready' | 'away'; features?: string[]; refuseCwd?: boolean } = {}) {
  const asked: Record<string, unknown>[] = [];
  const opened: HarnessOpenArgs[] = [];
  // Binds a native session (as a real harness does), then echoes.
  const fake = new FakeHarness(async (t) => {
    t.emit({ t: 'session.bound', nativeId: 'native-on-box-a' });
    const text = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
    t.emit({ t: 'text.snapshot', text: `echo: ${text}`, final: true }, { audience: 'answer' });
  });
  let kernel: KernelContext | undefined;
  const cwds = new Map<string, (key: string) => string | undefined>();
  const machine: PlacementMachine = {
    name: 'box-a',
    self: false,
    hostname: 'box-a.example',
    state: o.state ?? 'ready',
    ...(o.state === 'away' ? { lastSeen: 1764900000000 } : {}),
    kinds: ['claude-code'],
    defaultCwd: '~',
    features: o.features ?? ['query'],
    instances: [{ target: 'claude', kind: 'claude-code' }],
    observed: [],
  };
  const module: ModuleManifest = {
    id: 'box',
    kind: 'feature',
    setup: (k) => {
      kernel = k;
      return {
        placement: {
          machines: () => [machine],
          adapterFor: (m: string, target: string, x: { cwdOf(key: string): string | undefined }): HarnessAdapter => {
            cwds.set(`${m}/${target}`, x.cwdOf);
            return {
              id: `@${m}/${target}`,
              probe: () => fake.probe(),
              open: (args) => {
                opened.push(args);
                return fake.open(args);
              },
              placeOf: (key: string): HarnessPlace => ({ machine: m, machineId: 'm_aaaaaaaaaaaaaaaaaaaa', hostname: 'box-a.example', target, kind: 'claude-code', ...(x.cwdOf(key) !== undefined ? { cwd: x.cwdOf(key)! } : {}) }),
            };
          },
          query: async (_m: string, _op: 'place.check', args: Record<string, unknown>) => {
            asked.push(args);
            if (o.refuseCwd) throw Object.assign(new Error(`cwd "${String(args.cwd)}" is outside this machine's cwdRoots (/srv)`), { code: 'cwd_refused', detail: { reason: 'outside_roots', path: args.cwd } });
            if (args.target !== undefined && args.target !== 'claude') throw Object.assign(new Error(`no driven harness "${String(args.target)}"`), { code: 'harness_unknown', detail: { kinds: ['claude-code'] } });
            return { cwd: '~/src/app', target: 'claude', kind: 'claude-code' };
          },
        },
      };
    },
  };
  return { module, asked, opened, fake, kernel: () => kernel!, cwds, machine };
}

async function frame(c: { exchange(f: Record<string, unknown>): Promise<ClientResultFrame> }, f: Record<string, unknown>): Promise<ClientResultFrame> {
  const r = await c.exchange(f);
  expect(errors(ClientResultFrame, { ...r, v: 1 })).toEqual([]);
  return r;
}

describe('session.create', () => {
  it('creates on this machine in a directory with a config model name and an effort: the first message runs there, placement says so; the same opId again answers the kept answer and makes no second session #PL-5', async () => {
    const w = await daemon({ raw: raw() });
    const c = await w.client();
    expect(await c.features()).toEqual(expect.arrayContaining(['session.create.place', 'models']));
    expect(FEATURES).toEqual(expect.arrayContaining(['session.create.place', 'models']));
    const proj = join(w.dir, 'proj');
    mkdirSync(proj);
    const f = { type: 'session.create', opId: 'op-1', cwd: proj, model: 'id:opus-x', effort: 'high', title: 'Fix the README', input: { content: [{ type: 'text', text: 'hello' }] } };
    const r = await frame(c, f);
    expect(r.ok).toBe(true);
    const a = r.value as SessionCreateAnswer;
    expect(errors(SessionCreateAnswer, a)).toEqual([]);
    expect(a).toMatchObject({ sessionKey: expect.stringMatching(/^s:coder:[a-z2-7]{12}$/), created: true, checked: true, input: { disposition: expect.any(String) } });
    expect(a.placement).toMatchObject({ machine: 'local', self: true, cwd: shortenHome(realpathSync(proj)), harness: { kind: 'claude-code', instance: 'cc' }, model: 'opus-x', modelSource: 'id', effort: 'high' });
    await until(() => w.gw.hub.log.read(a.sessionKey, 0).some((e) => e.body.t === 'turn.completed'));
    const turn = w.gw.hub.log.read(a.sessionKey, 0).find((e) => e.body.t === 'turn.started')!;
    expect(turn.body).toMatchObject({ run: { harness: 'cc', model: 'opus-x', effort: 'high' } });
    expect(w.harness.sessions.at(-1)!.args.cwd).toBe(realpathSync(proj));
    const placed = placedEvents(w.gw.hub.log.read(a.sessionKey, 0));
    expect(placed.map((e) => e.body)).toEqual([{ t: 'session.placed', agent: 'coder', machine: 'local', cwd: shortenHome(realpathSync(proj)), kind: 'claude-code', instance: 'cc', title: 'Fix the README' }]);
    // A retry with the same opId: the kept answer, nothing done again.
    const again = await frame(c, f);
    expect(again).toMatchObject({ ok: true, opId: 'op-1', replayed: true, value: { sessionKey: a.sessionKey } });
    expect(w.gw.sessions().filter((s) => s.sessionKey.startsWith('s:coder:'))).toHaveLength(1);
    expect(w.gw.hub.log.read(a.sessionKey, 0).filter((e) => e.body.t === 'turn.started')).toHaveLength(1);
    expect(w.gw.sessions().find((s) => s.sessionKey === a.sessionKey)!.placement).toMatchObject({ machine: 'local', model: 'opus-x', modelSource: 'id' });
  });

  it('checks every value before it writes, in order, each refusal with its code and detail on the client wire: no_agent, machine_unknown, machine_away, cwd_refused, harness_unavailable, model_unknown, model_unavailable #PL-5', async () => {
    const box = boxA({ state: 'away' });
    const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const c = await w.client();
    const file = join(w.dir, 'a-file');
    writeFileSync(file, 'x');
    const before = w.gw.sessions().length;
    let n = 0;
    const refused = async (args: Record<string, unknown>) => {
      const r = await frame(c, { type: 'session.create', opId: `bad-${n++}`, ...args });
      expect(r.ok).toBe(false);
      return r.error!;
    };
    expect(await refused({ agent: 'nobody', machine: 'nowhere' })).toMatchObject({ code: 'no_agent', detail: { agent: 'nobody', agents: ['coder'] } });
    // The machine before the directory, the directory before the harness, the harness before the model.
    expect(await refused({ machine: 'nowhere', cwd: '/does/not/exist' })).toMatchObject({ code: 'machine_unknown', detail: { machine: 'nowhere', machines: ['local', 'box-a'] } });
    expect(await refused({ machine: 'box-a' })).toMatchObject({ code: 'machine_away', detail: { machine: 'box-a', lastSeen: 1764900000000 } });
    expect(await refused({ cwd: join(w.dir, 'missing'), harness: 'nope' })).toMatchObject({ code: 'cwd_refused', detail: { reason: 'missing', path: join(w.dir, 'missing'), machine: 'local' } });
    expect(await refused({ cwd: file })).toMatchObject({ code: 'cwd_refused', detail: { reason: 'not_a_directory' } });
    expect(await refused({ cwd: 'relative/dir' })).toMatchObject({ code: 'cwd_refused', detail: { reason: 'not_absolute' } });
    // As an executor checks it: a directory the harness cannot read or enter.
    const shut = join(w.dir, 'shut');
    mkdirSync(shut);
    chmodSync(shut, 0o000);
    try {
      if (process.getuid?.() !== 0) expect(await refused({ cwd: shut })).toMatchObject({ code: 'cwd_refused', detail: { reason: 'unreadable' } });
    } finally {
      chmodSync(shut, 0o755);
    }
    expect(await refused({ harness: 'nope', model: 'nope' })).toMatchObject({ code: 'harness_unavailable', detail: { machine: 'local', kinds: ['claude-code', 'codex'], harness: 'nope' } });
    // A model of another kind than the instance named.
    expect(await refused({ harness: 'cc', model: 'preset:deep' })).toMatchObject({ code: 'harness_unavailable', detail: { harness: 'cc' } });
    expect(await refused({ model: 'nope' })).toMatchObject({ code: 'model_unknown', detail: { model: 'nope', machine: 'local', sources: ['config'] } });
    expect(await refused({ model: 'preset:nope' })).toMatchObject({ code: 'model_unknown' });
    expect(await refused({ model: 'gone' })).toMatchObject({ code: 'model_unavailable', detail: { model: 'gone', machine: 'local', why: expect.stringContaining('AIO_TEST_UNSET_KEY') } });
    // Nothing was written for any of them.
    expect(w.gw.sessions().length).toBe(before);
    expect(w.gw.hub.log.sessions().filter((k) => k.startsWith('s:'))).toEqual([]);
  });

  it('a bare preset name, instance:<name> and the machine: "local" default: the preset runs its instance, model and effort; instance:cx runs codex with its own model; placement names the source #PL-5', async () => {
    const w = await daemon({ raw: raw() });
    const c = await w.client();
    const deep = await c.createSession({ model: 'deep', input: { content: [{ type: 'text', text: 'one' }] } });
    expect(deep.placement).toMatchObject({ machine: 'local', harness: { kind: 'codex', instance: 'cx' }, model: 'deep', modelSource: 'preset', profile: 'deep' });
    await until(() => w.gw.hub.log.read(deep.sessionKey, 0).some((e) => e.body.t === 'turn.completed'));
    expect(w.gw.hub.log.read(deep.sessionKey, 0).find((e) => e.body.t === 'turn.started')!.body).toMatchObject({ run: { harness: 'cx', model: 'gpt-x', effort: 'high' } });
    const inst = await c.createSession({ machine: 'local', model: 'instance:cx', input: { content: [{ type: 'text', text: 'two' }] } });
    expect(inst.placement).toMatchObject({ harness: { kind: 'codex', instance: 'cx' }, model: 'instance:cx', modelSource: 'instance' });
    await until(() => w.gw.hub.log.read(inst.sessionKey, 0).some((e) => e.body.t === 'turn.completed'));
    expect(w.gw.hub.log.read(inst.sessionKey, 0).find((e) => e.body.t === 'turn.started')!.body).toMatchObject({ run: { harness: 'cx' } });
    // No message: created, nothing run yet; placed already.
    const quiet = await c.createSession({});
    expect(quiet).toMatchObject({ created: true, checked: true });
    expect(quiet.input).toBeUndefined();
    expect(placedEvents(w.gw.hub.log.read(quiet.sessionKey, 0))).toHaveLength(1);
  });

  it('on another machine: checked there first, runs on @<machine>/<target> in the directory given, placement says the machine and the directory it checked; later names stay on it, another machine\'s instance is machine_mismatch; an executor without query: checked false #PL-3 #PL-5', async () => {
    const box = boxA();
    const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const c = await w.client();
    const a = await c.createSession({ machine: 'box-a', cwd: '~/src/app', model: 'instance:claude', input: { content: [{ type: 'text', text: 'hello there' }] } });
    expect(box.asked).toEqual([{ cwd: '~/src/app', target: 'claude', kind: 'claude-code' }]);
    expect(a).toMatchObject({ created: true, checked: true });
    expect(a.placement).toMatchObject({ machine: 'box-a', self: false, cwd: '~/src/app', harness: { kind: 'claude-code', instance: '@box-a/claude', target: 'claude' }, model: 'instance:claude', modelSource: 'instance' });
    await until(() => w.gw.hub.log.read(a.sessionKey, 0).some((e) => e.body.t === 'turn.completed'));
    expect(box.opened).toHaveLength(1);
    const started = w.gw.hub.log.read(a.sessionKey, 0).find((e) => e.body.t === 'turn.started')!;
    expect(started.harness).toBe('@box-a/claude');
    expect(started.body).toMatchObject({ run: { harness: '@box-a/claude', model: '' } });
    expect(box.cwds.get('box-a/claude')!(a.sessionKey)).toBe('~/src/app');
    expect(placedEvents(w.gw.hub.log.read(a.sessionKey, 0))[0]!.body).toMatchObject({ machine: 'box-a', machineId: 'm_aaaaaaaaaaaaaaaaaaaa', cwd: '~/src/app', kind: 'claude-code', instance: '@box-a/claude' });

    // A preset of the same kind keeps it there; a host instance or a kind the machine lacks is refused.
    const k = box.kernel();
    expect(() => k.runConfig.set(a.sessionKey, { named: { name: 'instance:cc', source: 'instance' } })).toThrow(expect.objectContaining({ code: 'machine_mismatch' }));
    expect(() => k.runConfig.set(a.sessionKey, { preset: 'deep' })).toThrow(expect.objectContaining({ code: 'harness_unavailable' }));
    k.runConfig.set(a.sessionKey, { model: 'opus-y' });
    expect(k.runConfig.get(a.sessionKey)).toMatchObject({ harness: '@box-a/claude', kind: 'claude-code', model: 'opus-y' });
    await c.input(a.sessionKey, 'again');
    await until(() => w.gw.hub.log.read(a.sessionKey, 0).filter((e) => e.body.t === 'turn.completed').length === 2);
    const second = w.gw.hub.log.read(a.sessionKey, 0).filter((e) => e.body.t === 'turn.started')[1]!;
    expect(second.body).toMatchObject({ run: { harness: '@box-a/claude', model: 'opus-y' } });

    // A target that is not there is refused by its executor's answer: harness_unavailable.
    const r = await frame(c, { type: 'session.create', opId: 'x-1', machine: 'box-a', harness: 'nope' });
    expect(r.error).toMatchObject({ code: 'harness_unavailable', detail: { machine: 'box-a', harness: 'nope' } });

    const old = boxA({ features: [] });
    const w2 = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, old.module]) });
    const b = await (await w2.client()).createSession({ machine: 'box-a', cwd: '/srv/x' });
    expect(b).toMatchObject({ created: true, checked: false });
    expect(old.asked).toEqual([]);
    expect(b.placement).toMatchObject({ machine: 'box-a', cwd: '/srv/x' });
  });

  it('a session created on another machine is found again after a restart: the same @<machine>/<target> adapter resumes its native session, in its directory #PL-3', async () => {
    const box = boxA();
    const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const a = await (await w.client()).createSession({ machine: 'box-a', cwd: '~/src/app', input: { content: [{ type: 'text', text: 'one' }] } });
    await until(() => w.gw.hub.log.read(a.sessionKey, 0).some((e) => e.body.t === 'turn.completed'));
    const bound = w.gw.hub.log.read(a.sessionKey, 0).find((e) => e.body.t === 'session.bound')!;
    expect(bound.harness).toBe('@box-a/claude');
    await w.stop();
    const box2 = boxA();
    const again = await daemon({ dir: w.dir, raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box2.module]) });
    await (await again.client()).input(a.sessionKey, 'two');
    await until(() => again.gw.hub.log.read(a.sessionKey, 0).filter((e) => e.body.t === 'turn.completed').length === 2);
    expect(box2.opened).toHaveLength(1);
    expect(box2.opened[0]!.resume).toBe('native-on-box-a');
    expect(box2.cwds.get('box-a/claude')!(a.sessionKey)).toBe('~/src/app');
    expect(again.gw.sessions().find((x) => x.sessionKey === a.sessionKey)!.placement).toMatchObject({ machine: 'box-a', cwd: '~/src/app', harness: { instance: '@box-a/claude' } });
  });

  it('a directory refused on the other machine is cwd_refused with its reason and path, nothing written; a host connection may not place on another machine #PL-5', async () => {
    const box = boxA({ refuseCwd: true });
    const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const c = await w.client();
    const r = await frame(c, { type: 'session.create', opId: 'r-1', machine: 'box-a', cwd: '/etc' });
    expect(r.error).toMatchObject({ code: 'cwd_refused', detail: { reason: 'outside_roots', path: '/etc', machine: 'box-a' } });
    expect(w.gw.hub.log.sessions().filter((k) => k.startsWith('s:'))).toEqual([]);
    const h = await w.host();
    const byHost = await frame(h, { type: 'session.create', opId: 'h-1', machine: 'box-a' });
    expect(byHost.error).toMatchObject({ code: 'launch_not_allowed' });
  });

  it('KernelContext.sessions.create and models.list answer as the frames; models lists a machine\'s instances and presets, ready or why not; otherHarness for a session #PL-3', async () => {
    const box = boxA();
    const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const c = await w.client();
    const k = box.kernel();
    const local = await c.models();
    expect(errors(ModelsAnswer, local)).toEqual([]);
    expect(local).toMatchObject({ machine: 'local', stale: false, sources: [{ source: 'config', state: 'ok' }] });
    expect(local.models).toEqual([
      { name: 'instance:cc', source: 'instance', harness: 'claude-code', model: 'sonnet', ready: true },
      { name: 'instance:cx', source: 'instance', harness: 'codex', ready: true },
      { name: 'instance:broken', source: 'instance', harness: 'codex', ready: false, why: expect.stringContaining('AIO_TEST_UNSET_KEY') },
      { name: 'preset:deep', source: 'preset', harness: 'codex', model: 'gpt-x', effort: 'high', profile: 'deep', ready: true },
      { name: 'preset:gone', source: 'preset', harness: 'codex', model: 'gpt-y', profile: 'gone', ready: false, why: expect.stringContaining('AIO_TEST_UNSET_KEY') },
    ]);
    expect(await k.models.list({})).toEqual({ ...local, at: expect.any(Number) });
    const there = await c.models({ machine: 'box-a' });
    expect(there.models).toEqual([
      { name: 'instance:claude', source: 'instance', harness: 'claude-code', ready: true },
      { name: 'preset:deep', source: 'preset', harness: 'codex', model: 'gpt-x', effort: 'high', profile: 'deep', ready: false, why: 'no codex on box-a' },
      { name: 'preset:gone', source: 'preset', harness: 'codex', model: 'gpt-y', profile: 'gone', ready: false, why: expect.stringContaining('AIO_TEST_UNSET_KEY') },
    ]);
    await expect(c.models({ machine: 'nowhere' })).rejects.toMatchObject({ code: 'machine_unknown' });

    const made = await k.sessions.create({ opId: 'k-1' }, OWNER);
    expect(made.ok).toBe(true);
    const key = (made as { value: SessionCreateAnswer }).value.sessionKey;
    const forSession = await k.models.list({ sessionKey: key });
    expect(forSession.models.find((m) => m.name === 'instance:cx')).toMatchObject({ otherHarness: true });
    expect(forSession.models.find((m) => m.name === 'instance:cc')!.otherHarness).toBeUndefined();
    const bad = await k.sessions.create({ opId: 'k-2', model: 'nope' }, OWNER);
    expect(bad).toMatchObject({ ok: false, code: 'model_unknown', detail: { sources: ['config'] } });
  });

  it('aio new prints the key and where it runs, then the first turn\'s answer; a refused value exits 65 with its code first, an away machine 75; aio models lists the names #PL-5', async () => {
    const box = boxA({ state: 'away' });
    const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const sock = ['--socket', w.config.socketPath];
    const ok = await cli(['new', ...sock, '--model', 'deep', '--title', 'T', 'hello', 'there']);
    expect(ok.code, ok.err).toBe(0);
    const [first, ...rest] = ok.out.trim().split('\n');
    expect(first).toMatch(/^s:coder:[a-z2-7]{12} {2}local:\S+ codex \(preset deep\) high$/);
    expect(rest).toContain('echo: hello there');
    const bad = await cli(['new', ...sock, '--model', 'nope', 'x']);
    expect(bad.code).toBe(65);
    expect(bad.err).toMatch(/^model_unknown: /);
    const away = await cli(['new', ...sock, '--on', 'box-a', 'x']);
    expect(away.code).toBe(75);
    expect(away.err).toMatch(/^machine_away: box-a is offline/);
    const list = await cli(['models', ...sock]);
    expect(list.code).toBe(0);
    expect(list.out.split('\n').map((l) => l.trim().split(/\s+/)[0])).toEqual(expect.arrayContaining(['instance:cc', 'instance:cx', 'preset:deep']));
    const json = await cli(['models', ...sock, '--on', 'box-a', '--json']);
    expect(JSON.parse(json.out)).toMatchObject({ machine: 'box-a', stale: true });
  });

  it('chat: /new with flags starts a topic placed so, checked before the topic is made: a refused value is one line and no topic; --on alone lists the machines; /new @agent takes them too #PL-5', async () => {
    const w = await daemon({ raw: raw() });
    const alice = { channelUserId: 'alice', evidence: 'platform_signed' as const };
    const replies = () => w.chat.sent.map((x) => x.edits.at(-1)?.text ?? x.msg.text ?? '');
    const say = async (text: string, pick: (t: string) => boolean) => {
      const before = w.chat.sent.length;
      await w.chat.inject({ sender: alice, text });
      return until(() => replies().slice(before).find(pick));
    };
    await w.chat.inject({ sender: alice, text: 'hi' });
    await until(() => w.gw.sessions().some((x) => x.state === 'idle' && x.head > 0));
    const topics = () => w.gw.topics.list({ conversation: 'fake:default:c1' });
    expect(topics()).toHaveLength(1);
    expect(await say('/new --on nowhere Fix it', (t) => t.startsWith('Not started'))).toMatch(/^Not started: machine_unknown: no machine nowhere/);
    expect(await say('/new --cwd', (t) => t.includes('needs a value'))).toBe('--cwd needs a value.');
    expect(await say('/new --bogus x', (t) => t.startsWith('Unknown flag'))).toMatch(/^Unknown flag --bogus/);
    expect(topics()).toHaveLength(1);
    expect((await say('/new --on', (t) => t.startsWith('Machines:'))).split('\n')[1]).toMatch(/^- local \(this machine\): ready · claude-code, codex/);
    const proj = join(w.dir, 'proj');
    mkdirSync(proj);
    const reply = await say(`/new --cwd ${proj} --model preset:deep Fix it`, (t) => t.startsWith('New topic'));
    expect(reply).toBe(`New topic: Fix it. It runs on local in ${shortenHome(realpathSync(proj))} · codex · deep. Your next message starts it; /topics lists the earlier ones.`);
    const t = topics().find((x) => x.state === 'current')!;
    expect(t.title).toBe('Fix it');
    await w.chat.inject({ sender: alice, text: 'hello' });
    await until(() => w.gw.hub.log.read(t.sessionKey, 0).some((e) => e.body.t === 'turn.completed'));
    expect(w.gw.hub.log.read(t.sessionKey, 0).find((e) => e.body.t === 'turn.started')!.body).toMatchObject({ run: { harness: 'cx', model: 'gpt-x' } });
    expect(w.harness.sessions.at(-1)!.args.cwd).toBe(realpathSync(proj));
    expect(w.gw.sessions().find((x) => x.sessionKey === t.sessionKey)!.placement).toMatchObject({ machine: 'local', cwd: shortenHome(realpathSync(proj)), model: 'deep', modelSource: 'preset' });
    expect(await say('/new @coder --model nope', (t) => t.startsWith('Not started'))).toMatch(/^Not started: model_unknown: /);
  });

  it('chat: /model list lists the names of the session\'s machine #PL-3', async () => {
    const w = await daemon({ raw: raw() });
    const alice = { channelUserId: 'alice', evidence: 'platform_signed' as const };
    await w.chat.inject({ sender: alice, text: 'hi' });
    await until(() => w.gw.sessions().some((s) => s.state === 'idle' && s.head > 0));
    await w.chat.inject({ sender: alice, text: '/model list' });
    const reply = await until(() => w.chat.sent.map((s) => s.edits.at(-1)?.text ?? s.msg.text).find((t) => t?.startsWith('Models on ')));
    expect(reply.split('\n')[0]).toBe('Models on local:');
    expect(reply).toContain('instance:cc');
    expect(reply).toContain('preset:deep');
    await w.chat.inject({ sender: alice, text: '/model list --on nowhere' });
    await until(() => w.chat.sent.some((s) => (s.edits.at(-1)?.text ?? s.msg.text)?.startsWith('No list: ')));
  });

  it('--harness of another kind than the agent\'s runs that instance with its own model, not the agent\'s; the agent\'s own instance unavailable is harness_unavailable, never another one #PL-3', async () => {
    const r = { ...raw(), agents: { coder: { harness: 'cc', model: 'opus' }, stuck: { harness: 'broken' } } };
    const w = await daemon({ raw: r });
    const c = await w.client();
    const a = await c.createSession({ harness: 'cx', input: { content: [{ type: 'text', text: 'one' }] } });
    expect(a.placement).toMatchObject({ harness: { kind: 'codex', instance: 'cx' } });
    await until(() => w.gw.hub.log.read(a.sessionKey, 0).some((e) => e.body.t === 'turn.completed'));
    const run = (w.gw.hub.log.read(a.sessionKey, 0).find((e) => e.body.t === 'turn.started')!.body as { run: { harness: string; model?: string } }).run;
    expect(run.harness).toBe('cx');
    expect(run.model ?? '').not.toBe('opus');
    // The same kind keeps the agent's model.
    const same = await c.createSession({ harness: 'cc', input: { content: [{ type: 'text', text: 'two' }] } });
    await until(() => w.gw.hub.log.read(same.sessionKey, 0).some((e) => e.body.t === 'turn.completed'));
    expect(w.gw.hub.log.read(same.sessionKey, 0).find((e) => e.body.t === 'turn.started')!.body).toMatchObject({ run: { harness: 'cc', model: 'opus' } });
    const stuck = await frame(c, { type: 'session.create', opId: 's-1', agent: 'stuck' });
    expect(stuck.error).toMatchObject({ code: 'harness_unavailable', detail: { harness: 'broken' } });
  });

  it('a retry after a crash finds the first session without checking again (created: false); a refusal that may pass later is not kept against the opId #PL-5', async () => {
    const box = boxA();
    const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const c = await w.client();
    const f = { type: 'session.create', opId: 'crash-1', machine: 'box-a', cwd: '~/src/app', input: { content: [{ type: 'text', text: 'one' }] } };
    const first = (await frame(c, f)).value as SessionCreateAnswer;
    await until(() => w.gw.hub.log.read(first.sessionKey, 0).some((e) => e.body.t === 'turn.completed'));
    // A crash before the receipt was kept: the session is there, the answer is not; the machine went away meanwhile.
    w.gw.records.db.prepare('DELETE FROM client_ops').run();
    box.machine.state = 'away';
    const asked = box.asked.length;
    const retry = await frame(c, f);
    expect(retry).toMatchObject({ ok: true, value: { sessionKey: first.sessionKey, created: false, checked: true } });
    expect(box.asked.length).toBe(asked);
    expect(placedEvents(w.gw.hub.log.read(first.sessionKey, 0))).toHaveLength(1);
    expect(w.gw.hub.log.read(first.sessionKey, 0).filter((e) => e.body.t === 'turn.started')).toHaveLength(1);
    // Away now, back later: the same opId creates then.
    const g = { type: 'session.create', opId: 'later-1', machine: 'box-a' };
    expect((await frame(c, g)).error).toMatchObject({ code: 'machine_away' });
    box.machine.state = 'ready';
    expect(await frame(c, g)).toMatchObject({ ok: true, value: { created: true } });
  });

  it('a host connection chooses the directory within sessionParams, never the harness, model or effort: launch_not_allowed #PL-5', async () => {
    const w = await daemon({ raw: raw() });
    const h = await w.host();
    for (const [i, extra] of [{ harness: 'cx' }, { model: 'id:anything' }, { model: 'preset:deep' }, { effort: 'high' }].entries()) {
      const r = await frame(h, { type: 'session.create', opId: `h-${i}`, ...extra });
      expect(r.error).toMatchObject({ code: 'launch_not_allowed', detail: { fields: Object.keys(extra) } });
    }
    expect(w.gw.hub.log.sessions().filter((k) => k.startsWith('s:'))).toEqual([]);
  });

  it('chat: the names /model list shows are set as shown: /model preset:deep, /preset preset:deep, /model instance:cx, /model id:x #PL-3', async () => {
    const w = await daemon({ raw: raw() });
    const alice = { channelUserId: 'alice', evidence: 'platform_signed' as const };
    const replies = () => w.chat.sent.map((x) => x.edits.at(-1)?.text ?? x.msg.text ?? '');
    const say = async (text: string, pick: (t: string) => boolean) => {
      const before = w.chat.sent.length;
      await w.chat.inject({ sender: alice, text });
      return until(() => replies().slice(before).find(pick));
    };
    await w.chat.inject({ sender: alice, text: 'hi' });
    await until(() => w.gw.sessions().some((x) => x.state === 'idle' && x.head > 0));
    const key = w.gw.sessions().find((x) => x.head > 0)!.sessionKey;
    expect(await say('/preset preset:deep', (t) => t.startsWith('Preset ') || t.startsWith('No preset'))).toMatch(/^Preset deep from the next turn/);
    expect(await say('/model preset:deep', (t) => t.startsWith('Preset ') || t.startsWith('No preset'))).toMatch(/^Preset deep from the next turn/);
    expect(await say('/model instance:cx', (t) => t.startsWith('instance:') || t.startsWith('Not set'))).toMatch(/^instance:cx from the next turn: .*codex/);
    expect(w.gw.sessions().find((x) => x.sessionKey === key)!.placement).toMatchObject({ harness: { instance: 'cx' }, model: 'instance:cx', modelSource: 'instance' });
    expect(await say('/model instance:nope', (t) => t.startsWith('Not set'))).toMatch(/^Not set: no instance nope/);
    expect(await say('/model id:gpt-z', (t) => t.startsWith('model '))).toBe('model gpt-z from the next turn.');
  });

  it('aio new: a value the frame refuses is a usage error (2), not an older daemon; a relative --cwd is this machine\'s #PL-5', async () => {
    const w = await daemon({ raw: raw() });
    const sock = ['--socket', w.config.socketPath];
    const long = await cli(['new', ...sock, '--title', 'x'.repeat(300)]);
    expect(long.code, long.err).toBe(2);
    expect(long.err).not.toMatch(/older/);
    expect(newCwd('proj', undefined, '/base')).toBe('/base/proj');
    expect(newCwd('.', 'local', '/base')).toBe('/base');
    expect(newCwd('proj', 'box-a', '/base')).toBe('proj');
    expect(newCwd('~/x', undefined, '/base')).toBe('~/x');
  });
});
