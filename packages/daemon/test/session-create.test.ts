import { chmodSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ClientResultFrame, ModelsAnswer, SessionCreateAnswer, errors, type HarnessAdapter, type HarnessOpenArgs, type HarnessPlace, type KernelContext, type ModuleManifest, type Origin, type PlacementMachine, type SessionEvent } from '@agents-io/protocol';
import { FakeHarness, fakeHarnessCaps } from '@agents-io/testkit';
import { FEATURES, ModuleRegistry, clientKeyOrigin, createdSessionKey, shortenHome } from '@agents-io/kernel';
import { builtinHarnesses, builtinModules } from '../src/bundle.js';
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
/** A display's plugin acting as its own principal (not the owner). */
const DISPLAY: Origin = { kind: 'human', principal: { id: 'external:display', labels: ['external'] }, evidence: 'device_only', via: 'display', adapter: 'display' };
/** `raw()` with agent coder's `sessionParams` granting a caller that is not the owner `machines` and `models`. */
const granted = (machines: string[] | '*' = ['box-a'], models: string[] | '*' = ['instance:claude', 'id:opus-x']) => ({ ...raw(), agents: { coder: { harness: 'cc', sessionParams: { cwdRoots: ['work'], envKeys: [], machines, models } } } });
const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
const placedEvents = (events: SessionEvent[]) => events.filter((e) => e.body.t === 'session.placed');

/** A module that provides another machine, `box-a` (as the executors module does), with a fake harness there and the queries a create asks. */
function boxA(o: { state?: 'ready' | 'away'; features?: string[]; refuseCwd?: boolean; providersAt?: number; providers?: Record<string, unknown>[]; catalog?: Record<string, unknown>[] } = {}) {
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
          query: async (_m: string, op: string, args: Record<string, unknown>) => {
            if (op === 'providers.list') return { at: o.providersAt ?? 1, providers: [...(o.providers ?? [])] };
            if (op === 'models.list' && o.catalog) return { source: { state: 'ok' }, models: [...o.catalog] };
            if (op === 'providers.candidates') return { at: 2, candidates: [{ path: '~/.claude-work', kind: 'claude-code', shape: 'config-home', id: 'claude-code:~/.claude-work', from: ['dir:~'], access: 'none' }].filter((c) => args.kind === undefined || c.kind === args.kind) };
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

  it('a caller that is not the owner chooses what the agent\'s sessionParams grants: a granted machine and model name place it there, with effort; a machine, name or harness outside the grant is launch_not_allowed with detail, nothing written; "*" is every listed name, never a free id: #PL-5', async () => {
    const box = boxA();
    const w = await daemon({ raw: granted(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const h = await w.host();
    const r = await frame(h, { type: 'session.create', opId: 'g-1', machine: 'box-a', cwd: '~/src/app', model: 'instance:claude', effort: 'high', input: text('hello') });
    expect(r.ok).toBe(true);
    const a = r.value as SessionCreateAnswer;
    expect(a).toMatchObject({ created: true, checked: true });
    expect(a.placement).toMatchObject({ machine: 'box-a', cwd: '~/src/app', harness: { instance: '@box-a/claude' }, model: 'instance:claude', modelSource: 'instance', effort: 'high' });
    await until(() => w.gw.hub.log.read(a.sessionKey, 0).some((e) => e.body.t === 'turn.completed'));
    expect(box.opened).toHaveLength(1);
    const refused: [Record<string, unknown>, Record<string, unknown>][] = [
      [{ machine: 'box-b' }, { machine: 'box-b', fields: ['machine'] }],
      [{ machine: 'box-a', model: 'preset:deep' }, { fields: ['model'], model: 'preset:deep' }],
      [{ model: 'id:other' }, { fields: ['model'], model: 'id:other' }],
      // Another kind's instance without a model would run its own model: not granted unless instance:cx is.
      [{ harness: 'cx' }, { fields: ['harness'], harness: 'cx' }],
      // A granted id: (any kind) still runs on the instance it runs without one, never another instance's options, env and credentials.
      [{ model: 'id:opus-x', harness: 'cx' }, { fields: ['harness'], harness: 'cx' }],
    ];
    for (const [i, [extra, detail]] of refused.entries()) {
      const x = await frame(h, { type: 'session.create', opId: `g-no-${i}`, ...extra });
      expect(x.error, JSON.stringify(extra)).toMatchObject({ code: 'launch_not_allowed', detail });
    }
    expect(w.gw.hub.log.sessions().filter((k) => k.startsWith('s:'))).toEqual([a.sessionKey]);
    // A granted id:, also with the agent's own instance named; the agent's own instance alone.
    expect(await frame(h, { type: 'session.create', opId: 'g-2', model: 'id:opus-x' })).toMatchObject({ ok: true, value: { placement: { machine: 'local', model: 'opus-x' } } });
    expect(await frame(h, { type: 'session.create', opId: 'g-3', model: 'id:opus-x', harness: 'cc' })).toMatchObject({ ok: true, value: { placement: { machine: 'local', harness: { instance: 'cc' }, model: 'opus-x' } } });
    expect(await frame(h, { type: 'session.create', opId: 'g-4', harness: 'cc' })).toMatchObject({ ok: true, value: { placement: { machine: 'local', harness: { instance: 'cc' } } } });
    // instance:cx granted: cx may be named, with a granted id: too.
    const w3 = await daemon({ raw: granted(['box-a'], ['instance:cx', 'id:opus-x']) });
    const h3 = await w3.host();
    expect(await frame(h3, { type: 'session.create', opId: 'i-1', model: 'id:opus-x', harness: 'cx' })).toMatchObject({ ok: true, value: { placement: { harness: { instance: 'cx' }, model: 'opus-x' } } });

    const all = boxA();
    const w2 = await daemon({ raw: granted('*', '*'), moduleRegistry: new ModuleRegistry([...builtinModules.modules, all.module]) });
    const h2 = await w2.host();
    expect(await frame(h2, { type: 'session.create', opId: 's-1', model: 'preset:deep' })).toMatchObject({ ok: true, value: { placement: { machine: 'local', harness: { instance: 'cx' }, model: 'deep', modelSource: 'preset' } } });
    expect(await frame(h2, { type: 'session.create', opId: 's-2', machine: 'box-a', harness: 'claude' })).toMatchObject({ ok: true, value: { placement: { machine: 'box-a', harness: { target: 'claude' } } } });
    expect((await frame(h2, { type: 'session.create', opId: 's-3', model: 'id:anything' })).error).toMatchObject({ code: 'launch_not_allowed', detail: { fields: ['model'] } });
    expect((await frame(h2, { type: 'session.create', opId: 's-4', model: 'nope' })).error).toMatchObject({ code: 'model_unknown' });
  });

  it('a display\'s plugin creates a session under its own key prefix as its own principal, with a granted model, and its first message runs there; the same opId again is the kept answer; a key already a session is session_exists (also for the owner), a run: key invalid_frame; a retry after a crash finds its own #PL-5', async () => {
    const box = boxA();
    const w = await daemon({ raw: granted(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const k = box.kernel();
    const args = { opId: 'd-1', sessionKey: 'display:x', model: 'id:opus-x', input: text('hi') };
    const made = await k.sessions.create(args, DISPLAY);
    expect(made).toMatchObject({ ok: true, value: { sessionKey: 'display:x', created: true, checked: true, input: { disposition: expect.any(String) } } });
    await until(() => w.gw.hub.log.read('display:x', 0).some((e) => e.body.t === 'turn.completed'));
    const started = () => w.gw.hub.log.read('display:x', 0).filter((e) => e.body.t === 'turn.started');
    expect(started()[0]!.body).toMatchObject({ run: { harness: 'cc', model: 'opus-x' } });
    expect(k.sessions.known('display:x')).toBe(true);
    expect(k.sessions.agentOf('display:x')).toBe('coder');
    expect(k.placement.of('display:x')).toMatchObject({ machine: 'local', model: 'opus-x', modelSource: 'id' });
    expect(await k.sessions.create(args, DISPLAY)).toMatchObject({ ok: true, value: { sessionKey: 'display:x', created: true } });
    expect(started()).toHaveLength(1);
    expect(await k.sessions.create({ opId: 'd-2', sessionKey: 'display:x' }, DISPLAY)).toMatchObject({ ok: false, code: 'session_exists', detail: { sessionKey: 'display:x' } });
    expect(await k.sessions.create({ opId: 'd-1', sessionKey: 'display:x' }, OWNER)).toMatchObject({ ok: false, code: 'session_exists' });
    // A key an input opened, on the client wire with its detail.
    const c = await w.client();
    await c.input('display:y', 'first');
    await until(() => w.gw.hub.log.read('display:y', 0).some((e) => e.body.t === 'turn.completed'));
    expect((await frame(c, { type: 'session.create', opId: 'o-1', sessionKey: 'display:y' })).error).toMatchObject({ code: 'session_exists', detail: { sessionKey: 'display:y' } });
    expect((await frame(c, { type: 'session.create', opId: 'o-2', sessionKey: 'run:r1' })).error).toMatchObject({ code: 'invalid_frame', detail: { sessionKey: 'run:r1' } });
    // A crash before the receipt was kept: the same principal and opId find their session (created: false), nobody else's.
    w.gw.records.db.prepare('DELETE FROM client_ops').run();
    expect(await k.sessions.create(args, DISPLAY)).toMatchObject({ ok: true, value: { sessionKey: 'display:x', created: false, checked: true } });
    expect(placedEvents(w.gw.hub.log.read('display:x', 0))).toHaveLength(1);
    expect(await k.sessions.create(args, OWNER)).toMatchObject({ ok: false, code: 'session_exists' });
    // The key another caller's create would mint, opened first by someone else: session_exists, never placed over or sent into.
    await c.input(createdSessionKey('coder', 'external:display', 'm-1'), 'taken');
    expect(await k.sessions.create({ opId: 'm-1', input: text('mine') }, DISPLAY)).toMatchObject({ ok: false, code: 'session_exists' });
  });

  it('the unconfigured default agent (no agent row): a named key that would lead to another agent by its prefix is invalid_frame #PL-5', async () => {
    const w = await daemon({ raw: { ...raw(), agents: undefined, defaultAgent: undefined } });
    w.gw.provideAgent('helper', new FakeHarness(async () => {}));
    const c = await w.client();
    expect((await frame(c, { type: 'session.create', opId: 'u-1', sessionKey: 'helper:x' })).error).toMatchObject({ code: 'invalid_frame', detail: { sessionKey: 'helper:x', agent: 'helper' } });
    expect(w.gw.hub.log.sessions()).not.toContain('helper:x');
    expect(await frame(c, { type: 'session.create', opId: 'u-2', sessionKey: 'mine:x' })).toMatchObject({ ok: true, value: { sessionKey: 'mine:x', created: true } });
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

describe('session.create aliases (feature session.create.aliases)', () => {
  it('the models a harness uses for its own roles: kept with the session and in every turn\'s run; refused for a harness that has none, an executor that takes none, a caller not granted them as id: names, and a malformed role #session.create.aliases #HS-2', async () => {
    const w = await daemon({ raw: raw() });
    const c = await w.client();
    expect(await c.features()).toEqual(expect.arrayContaining(['session.create.aliases']));
    const aliases = { subagent: 'claude-haiku-x', opus: 'claude-opus-x' };
    const r = await frame(c, { type: 'session.create', opId: 'al-1', model: 'id:opus-x', aliases, input: text('hello') });
    expect(r.ok).toBe(true);
    const key = (r.value as SessionCreateAnswer).sessionKey;
    await until(() => w.gw.hub.log.read(key, 0).some((e) => e.body.t === 'turn.completed'));
    expect(w.gw.hub.log.read(key, 0).find((e) => e.body.t === 'turn.started')!.body).toMatchObject({ run: { harness: 'cc', model: 'opus-x', aliases } });
    expect(w.harness.sessions.at(-1)!.args.run.aliases).toEqual(aliases);
    // Codex has no such roles.
    expect((await frame(c, { type: 'session.create', opId: 'al-2', model: 'preset:deep', aliases })).error).toMatchObject({ code: 'unsupported', detail: { fields: ['aliases'], kind: 'codex' } });
    // A role or a model id of another shape.
    expect((await frame(c, { type: 'session.create', opId: 'al-3', aliases: { 'Bad Role': 'x' } })).ok).toBe(false);
    expect((await frame(c, { type: 'session.create', opId: 'al-4', aliases: { opus: 'a\nb' } })).ok).toBe(false);

    // Another machine: only an executor that lists run.aliases gets them.
    const old = boxA();
    const w2 = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, old.module]) });
    const c2 = await w2.client();
    expect((await frame(c2, { type: 'session.create', opId: 'al-5', machine: 'box-a', aliases })).error).toMatchObject({ code: 'unsupported', detail: { fields: ['aliases'], reason: 'executor_too_old', machine: 'box-a' } });
    const now = boxA({ features: ['query', 'run.aliases'] });
    const w3 = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, now.module]) });
    const c3 = await w3.client();
    const placed = await frame(c3, { type: 'session.create', opId: 'al-6', machine: 'box-a', aliases, input: text('there') });
    expect(placed.ok).toBe(true);
    await until(() => now.opened.length > 0);
    expect(now.opened[0]!.run.aliases).toEqual(aliases);

    // A caller that is not the owner: as a free id: name.
    const g = boxA({ features: ['query', 'run.aliases'] });
    const w4 = await daemon({ raw: granted(['box-a'], ['id:opus-x', 'id:claude-opus-x']), moduleRegistry: new ModuleRegistry([...builtinModules.modules, g.module]) });
    const k = g.kernel();
    expect(await k.sessions.create({ opId: 'al-7', machine: 'box-a', aliases: { opus: 'claude-opus-x' } }, DISPLAY)).toMatchObject({ ok: true });
    expect(await k.sessions.create({ opId: 'al-8', machine: 'box-a', aliases: { haiku: 'not-granted' } }, DISPLAY)).toMatchObject({ ok: false, code: 'launch_not_allowed', detail: { fields: ['aliases'] } });
    const g2 = boxA({ features: ['query', 'run.aliases'] });
    await daemon({ raw: granted(['box-a'], '*'), moduleRegistry: new ModuleRegistry([...builtinModules.modules, g2.module]) });
    expect(await g2.kernel().sessions.create({ opId: 'al-9', machine: 'box-a', aliases: { opus: 'claude-opus-x' } }, DISPLAY)).toMatchObject({ ok: false, code: 'launch_not_allowed', detail: { fields: ['aliases'] } });
    void w4;
  });
});


describe('session.create settings (features harness.settings, settings.defaults, session.create.settings)', () => {
  it('a kind known by an instance here (its kind or ACP flavor, on any machine) publishes no schema; a name no instance has is no harness kind here, whatever the name #HS-1', async () => {
    const box = boxA();
    box.machine.instances = [...(box.machine.instances ?? []), { target: 'synth', kind: 'acp', flavor: 'synth-acp' }];
    const w = await daemon({ raw: raw(), harnessRegistry: builtinHarnesses, moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const c = await w.client();
    expect((await frame(c, { type: 'harness.settings', kind: 'synth-acp' })).value).toEqual({ kind: 'synth-acp', none: 'synth-acp publishes no schema of its settings; a session sets any of its keys by name' });
    expect((await frame(c, { type: 'harness.settings', kind: 'agy' })).value).toEqual({ kind: 'agy', none: 'no harness kind agy here' });
    expect((await frame(c, { type: 'harness.settings', kind: 'gemini' })).value).toEqual({ kind: 'gemini', none: 'no harness kind gemini here' });
  });

  it('a harness\'s settings from its own schema; defaults saved at three scopes and the session\'s own merged into every turn\'s run, the most specific winning; a key set nowhere is not written #session.create.settings #settings.defaults #HS-1', async () => {
    const w = await daemon({ raw: raw(), harnessRegistry: builtinHarnesses });
    const c = await w.client();
    const schema = await frame(c, { type: 'harness.settings', kind: 'claude-code' });
    expect(schema.ok).toBe(true);
    expect((schema.value as { schema: { settings: { key: string }[] } }).schema.settings.some((s) => s.key === 'permissions.defaultMode')).toBe(true);
    expect((await frame(c, { type: 'settings.defaults' })).value).toEqual({ defaults: {} });
    const save = async (scope: Record<string, string>, where: string, key: string, value?: unknown) => {
      const r = await frame(c, { type: 'settings.defaults.set', scope, kind: 'claude-code', in: where, key, ...(value !== undefined ? { value } : {}) });
      expect(r.ok).toBe(true);
      return r.value as { defaults: Record<string, unknown> };
    };
    await save({}, 'settings', 'permissions.defaultMode', 'acceptEdits');
    await save({}, 'settings', 'model', 'opus');
    await save({ machine: 'local' }, 'settings', 'model', 'haiku');
    await save({ machine: 'local' }, 'effort', 'effort', 'high');
    const kept = await save({ machine: 'local', provider: 'home:cc' }, 'env', 'ANTHROPIC_BASE_URL', 'https://gw.example');
    expect(kept.defaults).toEqual({
      all: { 'claude-code': { settings: { 'permissions.defaultMode': 'acceptEdits', model: 'opus' } } },
      machines: { local: { kinds: { 'claude-code': { settings: { model: 'haiku' }, effort: 'high' } }, providers: { 'home:cc': { 'claude-code': { env: { ANTHROPIC_BASE_URL: 'https://gw.example' } } } } } },
    });
    expect((await frame(c, { type: 'settings.defaults.set', scope: { machine: 'nowhere' }, kind: 'claude-code', in: 'settings', key: 'model', value: 'x' })).error).toMatchObject({ code: 'machine_unknown' });

    const r = await frame(c, { type: 'session.create', opId: 'st-1', settings: { 'hooks.Stop': [] }, env: { EXTRA: '1' }, input: text('hello') });
    expect(r.ok).toBe(true);
    const key = (r.value as SessionCreateAnswer).sessionKey;
    await until(() => w.gw.hub.log.read(key, 0).some((e) => e.body.t === 'turn.completed'));
    expect(w.harness.sessions.at(-1)!.args.run).toMatchObject({
      effort: 'high',
      settings: { 'permissions.defaultMode': 'acceptEdits', model: 'haiku', 'hooks.Stop': [] },
      env: { ANTHROPIC_BASE_URL: 'https://gw.example', EXTRA: '1' },
    });
    // The session's own effort and keys win; reset to the layer above.
    await save({ machine: 'local' }, 'settings', 'model');
    const r2 = await frame(c, { type: 'session.create', opId: 'st-2', effort: 'low', settings: { 'permissions.defaultMode': 'plan' }, input: text('again') });
    const key2 = (r2.value as SessionCreateAnswer).sessionKey;
    await until(() => w.gw.hub.log.read(key2, 0).some((e) => e.body.t === 'turn.completed'));
    expect(w.harness.sessions.at(-1)!.args.run).toMatchObject({ effort: 'low', settings: { 'permissions.defaultMode': 'plan', model: 'opus' } });
    // Another kind's defaults do not reach it: a Codex preset session has none of them.
    const r3 = await frame(c, { type: 'session.create', opId: 'st-3', model: 'preset:deep', input: text('codex') });
    const key3 = (r3.value as SessionCreateAnswer).sessionKey;
    await until(() => w.gw.hub.log.read(key3, 0).some((e) => e.body.t === 'turn.completed'));
    expect(w.harness.sessions.at(-1)!.args.run.settings).toBeUndefined();
  });

  it('only the owner sets a session\'s own settings and variables; another machine\'s executor takes them only when it lists run.settings #session.create.settings #HS-1', async () => {
    const g = boxA({ features: ['query', 'run.settings'] });
    const w = await daemon({ raw: granted(['box-a'], '*'), moduleRegistry: new ModuleRegistry([...builtinModules.modules, g.module]) });
    expect(await g.kernel().sessions.create({ opId: 'so-1', machine: 'box-a', settings: { model: 'x' } }, DISPLAY)).toMatchObject({ ok: false, code: 'launch_not_allowed', detail: { fields: ['settings'] } });
    expect(await g.kernel().sessions.create({ opId: 'so-2', machine: 'box-a', env: { A: { secret: 'k' } } }, DISPLAY)).toMatchObject({ ok: false, code: 'launch_not_allowed', detail: { fields: ['env'] } });
    const placed = await g.kernel().sessions.create({ opId: 'so-3', machine: 'box-a', settings: { model: 'x' }, env: { A: { secret: 'k' } }, input: text('there') }, OWNER);
    expect(placed).toMatchObject({ ok: true });
    await until(() => g.opened.length > 0);
    expect(g.opened[0]!.run).toMatchObject({ settings: { model: 'x' }, env: { A: { secret: 'k' } } });
    const old = boxA();
    const w2 = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, old.module]) });
    const c2 = await w2.client();
    expect((await frame(c2, { type: 'session.create', opId: 'so-4', machine: 'box-a', settings: { model: 'x' } })).error).toMatchObject({ code: 'unsupported', detail: { reason: 'executor_too_old', machine: 'box-a' } });
    void w;
  });

  it('a machine\'s providers as it reports them; a session started with one carries its id to that machine; the owner\'s use of each key counted #session.create.provider #providers #settings.usage #HS-3', async () => {
    const providers = [
      { id: 'claude-code:~/.config/claude', kind: 'claude-code', home: '~/.config/claude', file: '~/.config/claude/settings.json', via: ['found'], access: 'gateway', baseUrl: 'https://gw.example', model: 'gw-model', values: { settings: { model: 'gw-model', 'permissions.defaultMode': 'plan' }, env: { ANTHROPIC_BASE_URL: 'https://gw.example', ANTHROPIC_AUTH_TOKEN: 'set' } }, models: { state: 'ok', ids: [{ id: 'gw-model' }] } },
      { id: 'claude-code:~/.claude', kind: 'claude-code', home: '~/.claude', via: ['home'], access: 'subscription', values: { settings: { 'permissions.defaultMode': 'acceptEdits' } }, account: { state: 'ok', plan: 'max', usage: [{ id: 'five_hour', usedPercent: 12 }] } },
      { id: 'codex:~/.codex', kind: 'codex', home: '~/.codex', via: ['home'], access: 'subscription' },
    ];
    const g = boxA({ features: ['query', 'run.settings', 'run.provider', 'providers'], providers });
    const w = await daemon({ raw: granted(['box-a'], '*'), moduleRegistry: new ModuleRegistry([...builtinModules.modules, g.module]) });
    const c = await w.client();
    const listed = await frame(c, { type: 'providers', machine: 'box-a' });
    expect(listed.value).toMatchObject({ machine: 'box-a', stale: false, providers: [{ id: 'claude-code:~/.config/claude', access: 'gateway' }, { id: 'claude-code:~/.claude', account: { plan: 'max' } }, { id: 'codex:~/.codex' }] });
    // models lists them too, by kind.
    const models = await frame(c, { type: 'models', machine: 'box-a', kind: 'claude-code' });
    expect((models.value as { providers: { id: string }[] }).providers.map((p) => p.id)).toEqual(['claude-code:~/.config/claude', 'claude-code:~/.claude']);
    // Their details (each file's values, the home, a subscription's usage) are the owner's alone: not a module's request on
    // another's behalf or with no origin, not a client key's.
    const detailed = (v: unknown) => ((v as { providers: Record<string, unknown>[] }).providers ?? []).filter((p) => ['values', 'contents', 'home', 'usedBy', 'account'].some((k) => k in p)).length;
    expect(detailed(models.value)).toBe(2);
    // A module's owner origin counts only as its ownerBy vouches for it (this one has none).
    for (const asked of [await g.kernel().models.list({ machine: 'box-a' }), await g.kernel().models.list({ machine: 'box-a' }, DISPLAY), await g.kernel().models.list({ machine: 'box-a' }, OWNER), (await w.gw.modelsAnswer({ machine: 'box-a' }, clientKeyOrigin('k1'))) as { value: unknown }]) {
      const v = 'value' in asked ? asked.value : asked;
      expect((v as { providers: unknown[] }).providers).toHaveLength(3);
      expect(detailed(v)).toBe(0);
      expect((v as { providers: Record<string, unknown>[] }).providers[0]).toMatchObject({ id: 'claude-code:~/.config/claude', access: 'gateway', baseUrl: 'https://gw.example', model: 'gw-model', models: { state: 'ok' } });
    }
    for (const origin of [DISPLAY, clientKeyOrigin('k1')]) {
      const other = await w.gw.providersList(origin, { machine: 'box-a' });
      expect(other.ok && (other.value as { providers: unknown[] }).providers).toHaveLength(3);
      expect(other.ok && detailed(other.value)).toBe(0);
    }
    expect((await frame(c, { type: 'session.create', opId: 'pv-0', machine: 'box-a', provider: 'claude-code:~/nowhere' })).error).toMatchObject({ code: 'provider_unknown' });
    expect((await frame(c, { type: 'session.create', opId: 'pv-1', machine: 'box-a', provider: 'codex:~/.codex' })).error).toMatchObject({ code: 'provider_other_harness' });
    expect(await g.kernel().sessions.create({ opId: 'pv-2', machine: 'box-a', provider: 'claude-code:~/.claude' }, DISPLAY)).toMatchObject({ ok: false, code: 'launch_not_allowed', detail: { fields: ['provider'] } });
    const placed = await frame(c, { type: 'session.create', opId: 'pv-3', machine: 'box-a', provider: 'claude-code:~/.config/claude', input: text('hi') });
    expect(placed.ok).toBe(true);
    await until(() => g.opened.length > 0);
    expect(g.opened[0]!.run).toMatchObject({ provider: 'claude-code:~/.config/claude' });
    const usage = await frame(c, { type: 'settings.usage', kind: 'claude-code' });
    expect(usage.value).toMatchObject({ kind: 'claude-code', machines: ['box-a'], keys: { 'settings:permissions.defaultMode': { machines: 1, homes: 2 }, 'env:ANTHROPIC_BASE_URL': { machines: 1, homes: 1 } } });
    // An executor that reports none.
    const old = boxA();
    const w2 = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, old.module]) });
    const c2 = await w2.client();
    expect((await frame(c2, { type: 'providers', machine: 'box-a' })).error).toMatchObject({ code: 'unsupported', detail: { reason: 'executor_too_old' } });
    expect((await frame(c2, { type: 'session.create', opId: 'pv-4', machine: 'box-a', provider: 'claude-code:~/.claude' })).error).toMatchObject({ code: 'unsupported', detail: { reason: 'executor_too_old' } });
  });

  it("a catalog name its machine's resolver says runs on one of that machine's providers starts with it (xm's catalog filled from what the machines report) #session.create.provider #models", async () => {
    const providers = [
      { id: 'claude-code:~/.config/claude', kind: 'claude-code', home: '~/.config/claude', via: ['found'], access: 'gateway', model: 'gw-model', models: { state: 'ok', ids: [{ id: 'gw-model' }] } },
      { id: 'codex:~/.codex', kind: 'codex', home: '~/.codex', via: ['home'], access: 'subscription' },
    ];
    const catalog = [
      { name: 'gw-model', harness: 'claude-code', model: 'gw-model', provider: { kind: 'provider', id: 'claude-code:~/.config/claude' } },
      { name: 'gone-model', harness: 'claude-code', model: 'gone-model', provider: { kind: 'provider', id: 'claude-code:~/gone' } },
    ];
    const g = boxA({ features: ['query', 'models', 'run.provider', 'providers'], providers, catalog });
    const w = await daemon({ raw: granted(['box-a'], '*'), moduleRegistry: new ModuleRegistry([...builtinModules.modules, g.module]) });
    const c = await w.client();
    await frame(c, { type: 'providers', machine: 'box-a' });
    // models.list passes the provider on with its id.
    const models = await frame(c, { type: 'models', machine: 'box-a' });
    expect((models.value as { models: Record<string, unknown>[] }).models.find((m) => m.name === 'gw-model')).toMatchObject({ source: 'catalog', provider: { kind: 'provider', id: 'claude-code:~/.config/claude' } });
    const placed = await frame(c, { type: 'session.create', opId: 'cp-1', machine: 'box-a', model: 'gw-model', input: text('hi') });
    expect(placed.ok).toBe(true);
    await until(() => g.opened.length > 0);
    // (Its model is what the machine's resolver gives it there, at the open: the fake executor resolves none.)
    expect(g.opened[0]!.run).toMatchObject({ provider: 'claude-code:~/.config/claude' });
    // One the machine no longer reports is refused, naming the model.
    expect((await frame(c, { type: 'session.create', opId: 'cp-2', machine: 'box-a', model: 'gone-model' })).error).toMatchObject({ code: 'provider_unknown', detail: { model: 'gone-model', provider: 'claude-code:~/gone' } });
  });

  it("a machine's provider candidates for the owner alone, asked of an executor that answers them #providers.candidates #HS-3", async () => {
    const g = boxA({ features: ['query', 'providers', 'providers.candidates'] });
    const w = await daemon({ raw: granted(['box-a'], '*'), moduleRegistry: new ModuleRegistry([...builtinModules.modules, g.module]) });
    const c = await w.client();
    expect(await c.features()).toContain('providers.candidates');
    expect((await frame(c, { type: 'providers.candidates', machine: 'box-a' })).value).toMatchObject({ machine: 'box-a', candidates: [{ path: '~/.claude-work', id: 'claude-code:~/.claude-work' }] });
    expect((await frame(c, { type: 'providers.candidates', machine: 'box-a', kind: 'codex' })).value).toMatchObject({ candidates: [] });
    for (const origin of [DISPLAY, clientKeyOrigin('k1')]) expect((await w.gw.providersCandidates(origin, { machine: 'box-a' })).ok).toBe(false);
    const old = boxA({ features: ['query', 'providers'] });
    const w2 = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, old.module]) });
    expect((await frame(await w2.client(), { type: 'providers.candidates', machine: 'box-a' })).error).toMatchObject({ code: 'unsupported', detail: { reason: 'executor_too_old' } });
  });

  it('rechecks a recent provider report missing its enumerated menu and reuses the complete report #providers', async () => {
    const provider = { id: 'agy:~/.gemini', kind: 'agy', home: '~/.gemini', via: ['home'], access: 'subscription' };
    const providers: Record<string, unknown>[] = [provider];
    const g = boxA({ features: ['query', 'providers'], providers, providersAt: Date.now() });
    const w = await daemon({ raw: granted(['box-a'], '*'), moduleRegistry: new ModuleRegistry([...builtinModules.modules, g.module]) });
    const c = await w.client();
    expect((await frame(c, { type: 'providers', machine: 'box-a' })).value).toMatchObject({ providers: [provider] });
    const models = { state: 'ok', ids: [{ id: 'sample', contextWindow: 200000 }] };
    providers[0] = { ...provider, models };
    const list = async () => (await frame(c, { type: 'models', machine: 'box-a' })).value;
    expect(await list()).toMatchObject({ providers: [{ models }] });
    providers[0] = provider;
    expect(await list()).toMatchObject({ providers: [{ models }] });
  });

  it("a machine's providers from its executor's current run only: a new version or a reconnect never gets an earlier run's report #providers #HS-3", async () => {
    const providers: Record<string, unknown>[] = [{ id: 'codex:~/.codex#gw', kind: 'codex', home: '~/.codex', via: ['home'], access: 'gateway', models: { state: 'failed', message: 'HTTP 401' } }];
    const g = boxA({ features: ['query', 'run.provider', 'providers'], providers });
    Object.assign(g.machine, { version: '1.0.0', helloAt: 1000 });
    const w = await daemon({ raw: granted(['box-a'], '*'), moduleRegistry: new ModuleRegistry([...builtinModules.modules, g.module]) });
    const c = await w.client();
    expect((await frame(c, { type: 'providers', machine: 'box-a' })).value).toMatchObject({ providers: [{ id: 'codex:~/.codex#gw', models: { state: 'failed' } }] });
    const listed = async () => ((await frame(c, { type: 'models', machine: 'box-a' })).value as { providers?: Record<string, unknown>[] }).providers;
    const eventually = async (ok: () => Promise<boolean>) => {
      for (const end = Date.now() + 3000; !(await ok()); await new Promise((r) => setTimeout(r, 10))) if (Date.now() > end) throw new Error('timed out');
    };
    expect(await listed()).toMatchObject([{ id: 'codex:~/.codex#gw', models: { state: 'failed' } }]);
    // The executor is updated: its new run reports otherwise. Never the earlier run's report; the new one's soon.
    const now = [{ id: 'codex:~/.codex#gw', kind: 'codex', home: '~/.codex', via: ['home'], access: 'gateway', keyFrom: 'auth command', models: { state: 'ok', ids: [{ id: 'gw-1' }] } }, { id: 'codex:~/.codex#other', kind: 'codex', home: '~/.codex', via: ['home'], access: 'gateway' }];
    providers.splice(0, providers.length, ...now);
    Object.assign(g.machine, { version: '1.1.0', helloAt: 2000 });
    // A session may start with a provider only the new run found (the earlier run's list does not refuse it).
    expect((await frame(c, { type: 'session.create', opId: 'pr-1', machine: 'box-a', provider: 'codex:~/.codex#other' })).error?.code).not.toBe('provider_unknown');
    const first = await listed();
    expect(first?.some((p) => p.models && (p.models as { state: string }).state === 'failed') ?? false).toBe(false);
    await eventually(async () => (await listed())?.length === 2);
    expect(await listed()).toMatchObject([{ id: 'codex:~/.codex#gw', keyFrom: 'auth command', models: { state: 'ok' } }, { id: 'codex:~/.codex#other' }]);
    // A reconnect of the same version is another run too.
    providers.splice(0, providers.length, now[0]!);
    g.machine.helloAt = 3000;
    expect((await listed())?.length ?? 0).not.toBe(2);
    await eventually(async () => (await listed())?.length === 1);
    // Away: the last report of its last run, said stale.
    g.machine.state = 'away';
    expect((await frame(c, { type: 'providers', machine: 'box-a' })).value).toMatchObject({ stale: true, providers: [{ id: 'codex:~/.codex#gw' }] });
  });

  it('the saved defaults reach only a session the owner creates: not one a display\'s plugin creates, also when the owner talks in it #settings.defaults #HS-1', async () => {
    const box = boxA();
    const w = await daemon({ raw: granted(), harnessRegistry: builtinHarnesses, moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const c = await w.client();
    for (const [where, key, value] of [['settings', 'permissions.defaultMode', 'bypassPermissions'], ['env', 'ANTHROPIC_BASE_URL', 'https://gw.example'], ['effort', 'effort', 'high']] as const)
      expect((await frame(c, { type: 'settings.defaults.set', scope: {}, kind: 'claude-code', in: where, key, value })).ok).toBe(true);
    const made = await box.kernel().sessions.create({ opId: 'nd-1', sessionKey: 'display:x', model: 'id:opus-x', input: text('hi') }, DISPLAY);
    expect(made).toMatchObject({ ok: true });
    const done = (n: number) => until(() => w.gw.hub.log.read('display:x', 0).filter((e) => e.body.t === 'turn.completed').length >= n);
    await done(1);
    const runs = () => w.harness.sessions.flatMap((x) => x.startedRuns);
    expect(runs().at(-1)!.settings).toBeUndefined();
    expect(runs().at(-1)!.env).toBeUndefined();
    expect(runs().at(-1)!.effort).not.toBe('high');
    // The owner's own turn there: still none of the owner's saved settings (before, the create had merged them in).
    await c.input('display:x', 'the owner here');
    await done(2);
    expect(runs().at(-1)!.settings).toBeUndefined();
    expect(runs().at(-1)!.env).toBeUndefined();
    // An owner's create has them.
    const r = await frame(c, { type: 'session.create', opId: 'nd-2', input: text('mine') });
    const key = (r.value as SessionCreateAnswer).sessionKey;
    await until(() => w.gw.hub.log.read(key, 0).some((e) => e.body.t === 'turn.completed'));
    expect(runs().at(-1)).toMatchObject({ effort: 'high', settings: { 'permissions.defaultMode': 'bypassPermissions' }, env: { ANTHROPIC_BASE_URL: 'https://gw.example' } });
  });

  it('a session\'s own settings and variables go only with a turn whose inputs are all the owner\'s: another\'s turn reopens the harness without them, the owner\'s next one with them; the log shows them by key #session.create.settings #HS-1', async () => {
    const box = boxA();
    const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    // A harness that resumes (as Claude Code and Codex do).
    w.harness.probe = async () => ({ version: '0.0.0', caps: { ...fakeHarnessCaps, resume: true } });
    const c = await w.client();
    const r = await frame(c, { type: 'session.create', opId: 'own-1', settings: { 'permissions.defaultMode': 'bypassPermissions', 'model_providers.gw': { http_headers: { Authorization: 'Bearer sk-made-up' } } }, env: { EXTRA: 'plain-value' }, input: text('owner') });
    expect(r.ok).toBe(true);
    const key = (r.value as SessionCreateAnswer).sessionKey;
    const completed = (n: number) => until(() => w.gw.hub.log.read(key, 0).filter((e) => e.body.t === 'turn.completed').length >= n);
    await completed(1);
    expect(w.harness.sessions).toHaveLength(1);
    expect(w.harness.sessions[0]!.args.run).toMatchObject({ settings: { 'permissions.defaultMode': 'bypassPermissions' }, env: { EXTRA: 'plain-value' } });
    // The log shows a setting by its key and a variable's value hidden.
    const logged = JSON.stringify(w.gw.hub.log.read(key, 0).filter((e) => e.body.t === 'turn.started'));
    expect(logged).toContain('permissions.defaultMode');
    expect(logged).not.toContain('sk-made-up');
    expect(logged).not.toContain('plain-value');
    expect(logged).not.toContain('bypassPermissions');
    // Another agent's message (a peer): before, its turn ran with the owner's settings in the same process.
    const peer: Origin = { kind: 'peer', principal: { id: 'peer:other', labels: [] }, evidence: 'device_only', via: 'test', adapter: 'test' };
    await box.kernel().lanes.input(key, { inputId: 'peer-1', origin: peer, content: [{ type: 'text', text: 'from another agent' }], replyRoute: null, channelContext: {} });
    await completed(2);
    expect(w.harness.sessions).toHaveLength(2);
    expect(w.harness.sessions[1]!.args.run.settings).toBeUndefined();
    expect(w.harness.sessions[1]!.args.run.env).toBeUndefined();
    expect(w.harness.sessions[1]!.startedRuns.at(-1)!.settings).toBeUndefined();
    // The owner again: opened again with them.
    await c.input(key, 'owner again');
    await completed(3);
    expect(w.harness.sessions).toHaveLength(3);
    expect(w.harness.sessions[2]!.startedRuns.at(-1)).toMatchObject({ settings: { 'permissions.defaultMode': 'bypassPermissions' }, env: { EXTRA: 'plain-value' } });
  });

  it('a change of provider merges that provider\'s saved defaults again: one\'s endpoint never goes with another\'s key #settings.defaults #HS-1', async () => {
    const two = () => ({ ...raw(), harnesses: { ...raw().harnesses, cc2: { use: 'claude-code', run: { model: 'sonnet' } } } });
    const w = await daemon({
      raw: two(), harnessRegistry: builtinHarnesses, harnessOptions: { caps: { resume: true } },
      script: async t => { t.emit({ t: 'session.bound', nativeId: 'provider-thread' }); },
    });
    const c = await w.client();
    const save = async (provider: string, key: string, value: unknown) =>
      expect((await frame(c, { type: 'settings.defaults.set', scope: { machine: 'local', provider }, kind: 'claude-code', in: 'env', key, value })).ok).toBe(true);
    await save('home:cc', 'ANTHROPIC_BASE_URL', 'https://a.example');
    await save('home:cc2', 'ANTHROPIC_API_KEY', { secret: 'key-b' });
    expect((await frame(c, { type: 'settings.defaults.set', scope: {}, kind: 'claude-code', in: 'settings', key: 'model', value: 'opus' })).ok).toBe(true);
    const r = await frame(c, { type: 'session.create', opId: 'pv-1', env: { OWN: '1' }, input: text('on a') });
    const key = (r.value as SessionCreateAnswer).sessionKey;
    const completed = (n: number) => until(() => w.gw.hub.log.read(key, 0).filter((e) => e.body.t === 'turn.completed').length >= n);
    await completed(1);
    const last = () => w.harness.sessions.flatMap((x) => x.startedRuns).at(-1)!;
    expect(last()).toMatchObject({ harness: 'cc', settings: { model: 'opus' }, env: { ANTHROPIC_BASE_URL: 'https://a.example', OWN: '1' } });
    const set = await frame(c, { type: 'session.config.set', sessionKey: key, opId: 'pv-2', model: 'instance:cc2' });
    expect(set.ok).toBe(true);
    await c.input(key, 'on b');
    await completed(2);
    // Before: provider a's base URL went on with provider b's key.
    expect(w.harness.sessions.at(-1)?.args.resume).toBe('provider-thread');
    expect(last().harness).toBe('cc2');
    expect(last().env).toEqual({ ANTHROPIC_API_KEY: { secret: 'key-b' }, OWN: '1' });
    expect(last().settings).toEqual({ model: 'opus' });
  });

  it('a credential takes no plain value (a default or a create); what would not read back is refused; while what is kept does not read nothing is saved over it #settings.defaults #session.create.settings #HS-1', async () => {
    const w = await daemon({ raw: raw(), harnessRegistry: builtinHarnesses });
    const c = await w.client();
    const plain = await frame(c, { type: 'settings.defaults.set', scope: {}, kind: 'claude-code', in: 'env', key: 'ANTHROPIC_API_KEY', value: 'sk-made-up' });
    expect(plain.error).toMatchObject({ code: 'invalid_frame' });
    expect(JSON.stringify(plain)).not.toContain('sk-made-up');
    const created = await frame(c, { type: 'session.create', opId: 'cr-1', env: { ANTHROPIC_API_KEY: 'sk-made-up' } });
    expect(created.error).toMatchObject({ code: 'invalid_frame', detail: { fields: ['env'], key: 'ANTHROPIC_API_KEY' } });
    expect((await frame(c, { type: 'session.create', opId: 'cr-2', settings: { 'env.ANTHROPIC_API_KEY': 'sk-made-up' } })).error).toMatchObject({ code: 'invalid_frame', detail: { fields: ['settings'] } });
    expect((await frame(c, { type: 'settings.defaults.set', scope: {}, kind: 'claude-code', in: 'env', key: 'KEEP', value: 'x' })).ok).toBe(true);
    // Longer than a run takes: before, it was saved, then nothing read back and the next set wiped every default.
    const long = await frame(c, { type: 'settings.defaults.set', scope: {}, kind: 'claude-code', in: 'env', key: 'LONG', value: 'y'.repeat(32769) });
    expect(long.error).toMatchObject({ code: 'invalid_frame' });
    expect((await frame(c, { type: 'settings.defaults' })).value).toEqual({ defaults: { all: { 'claude-code': { env: { KEEP: 'x' } } } } });
    // What is kept does not read (written by an older daemon, say): said, applied as nothing, never saved over.
    const records = (w.gw as unknown as { records: { setFlag(k: string, v: string | undefined): void; flag(k: string): string | undefined } }).records;
    const bad = JSON.stringify({ all: { 'claude-code': { env: { KEEP: 'x', BAD: 3 } } } });
    records.setFlag('settings.defaults', bad);
    expect((await frame(c, { type: 'settings.defaults' })).value).toMatchObject({ defaults: {}, unreadable: expect.any(String) });
    expect((await frame(c, { type: 'settings.defaults.set', scope: {}, kind: 'claude-code', in: 'env', key: 'NEW', value: 'z' })).error).toMatchObject({ code: 'state_unreadable' });
    expect(records.flag('settings.defaults')).toBe(bad);
  });
});

describe('presets (features presets, session.create.preset)', () => {
  it('saved, renamed, made default and removed in the daemon\'s state; a credential never in clear; the owner\'s alone; what is kept and does not read is never saved over #presets #HS-4', async () => {
    const box = boxA();
    const w = await daemon({ raw: raw(), harnessRegistry: builtinHarnesses, moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const c = await w.client();
    expect(await c.features()).toEqual(expect.arrayContaining(['presets', 'session.create.preset']));
    expect((await frame(c, { type: 'presets' })).value).toEqual({ presets: [] });
    const save = async (preset: Record<string, unknown>, from?: Record<string, unknown>) => {
      const r = await frame(c, { type: 'presets.save', preset, ...(from ? { from } : {}) });
      expect(r.error).toBeUndefined();
      return (r.value as { presets: Record<string, unknown>[] }).presets;
    };
    await save({ name: 'fast', scope: {}, kind: 'claude-code', model: 'id:opus-x', effort: 'low', env: { ANTHROPIC_API_KEY: { secret: 'gw-key' } }, default: true });
    await save({ name: 'fast', scope: { machine: 'box-a' }, kind: 'claude-code', default: true });
    let ps = await save({ name: 'slow', scope: {}, kind: 'claude-code', effort: 'high', default: true });
    expect(ps.map((p) => [p.name, (p.scope as { machine?: string }).machine ?? '*', p.default ?? false])).toEqual([['fast', '*', false], ['fast', 'box-a', true], ['slow', '*', true]]);
    expect(ps[2]).toMatchObject({ at: expect.any(Number) });
    ps = await save({ name: 'calm', scope: {}, kind: 'claude-code', effort: 'high' }, { name: 'slow' });
    expect(ps.map((p) => p.name)).toEqual(['fast', 'fast', 'calm']);
    // Kept across a restart: read from the daemon's state.
    expect((await frame(c, { type: 'presets' })).value).toEqual({ presets: ps });
    expect((await frame(c, { type: 'presets.remove', name: 'calm' })).value).toEqual({ presets: ps.slice(0, 2) });
    expect((await frame(c, { type: 'presets.remove', name: 'calm' })).error).toMatchObject({ code: 'not_found' });
    const plain = await frame(c, { type: 'presets.save', preset: { name: 'leak', scope: {}, kind: 'claude-code', env: { ANTHROPIC_API_KEY: 'sk-made-up' } } });
    expect(plain.error).toMatchObject({ code: 'invalid_frame' });
    expect(JSON.stringify(plain)).not.toContain('sk-made-up');
    expect((await frame(c, { type: 'presets.save', preset: { name: 'x', scope: { machine: 'nowhere' }, kind: 'claude-code' } })).error).toMatchObject({ code: 'machine_unknown' });
    expect((await frame(c, { type: 'presets.save', preset: { name: 'x', scope: {}, kind: 'claude-code', provider: 'endpoint:gw' } })).error).toMatchObject({ code: 'invalid_frame' });
    // Not a display's plugin, not another agent.
    expect(w.gw.presets(DISPLAY)).toMatchObject({ ok: false, code: 'forbidden' });
    expect(w.gw.presetsSave(DISPLAY, { preset: { name: 'x', scope: {}, kind: 'claude-code' } })).toMatchObject({ ok: false, code: 'forbidden' });
    expect(await box.kernel().call!('presets', {}, DISPLAY)).toMatchObject({ ok: false, code: 'forbidden' });
    // What is kept does not read: said, none applied, never saved over.
    const records = (w.gw as unknown as { records: { setFlag(k: string, v: string | undefined): void; flag(k: string): string | undefined } }).records;
    const bad = JSON.stringify([{ name: 'fast', scope: {}, kind: 3 }]);
    records.setFlag('presets', bad);
    expect((await frame(c, { type: 'presets' })).value).toMatchObject({ presets: [], unreadable: expect.any(String) });
    expect((await frame(c, { type: 'presets.save', preset: { name: 'y', scope: {}, kind: 'claude-code' } })).error).toMatchObject({ code: 'state_unreadable' });
    expect((await frame(c, { type: 'session.create', opId: 'pu-1', preset: 'fast' })).error).toMatchObject({ code: 'state_unreadable' });
    expect(records.flag('presets')).toBe(bad);
  });

  it('a create from a preset: the machine\'s preset over all machines\', filling what the create does not give, its own fields winning; unknown, another machine\'s or another kind\'s refused; the owner\'s alone #session.create.preset #HS-4', async () => {
    const box = boxA({ features: ['query', 'run.settings'] });
    const w = await daemon({ raw: granted(['box-a'], '*'), harnessRegistry: builtinHarnesses, moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const c = await w.client();
    const save = async (preset: Record<string, unknown>) => expect((await frame(c, { type: 'presets.save', preset })).ok).toBe(true);
    await save({ name: 'p', scope: {}, kind: 'claude-code', model: 'id:all-model', effort: 'low' });
    await save({ name: 'p', scope: { machine: 'local' }, kind: 'claude-code', model: 'id:opus-x', effort: 'low', aliases: { subagent: 'haiku-x' }, settings: { 'permissions.defaultMode': 'plan', model: 'from-preset' }, env: { A: 'preset', B: { secret: 'b-key' } } });
    await save({ name: 'cx', scope: {}, kind: 'codex' });
    await save({ name: 'there', scope: { machine: 'box-a' }, kind: 'claude-code', effort: 'max' });
    const run = async (opId: string, args: Record<string, unknown>) => {
      const r = await frame(c, { type: 'session.create', opId, ...args, input: text('hi') });
      expect(r.error).toBeUndefined();
      const key = (r.value as SessionCreateAnswer).sessionKey;
      await until(() => w.gw.hub.log.read(key, 0).some((e) => e.body.t === 'turn.completed'));
      return { answer: r.value as SessionCreateAnswer, run: w.harness.sessions.at(-1)!.args.run };
    };
    // This machine's preset, not the all-machines one; the create's own effort and keys win.
    const made = await run('pp-1', { preset: 'p', effort: 'high', settings: { model: 'own' }, env: { A: 'own' } });
    expect(made.answer.placement).toMatchObject({ machine: 'local', model: 'opus-x', effort: 'high' });
    expect(made.run).toMatchObject({ model: 'opus-x', effort: 'high', aliases: { subagent: 'haiku-x' }, settings: { 'permissions.defaultMode': 'plan', model: 'own' }, env: { A: 'own', B: { secret: 'b-key' } } });
    // The create's own model wins over the preset's.
    expect((await run('pp-2', { preset: 'p', model: 'id:mine' })).run).toMatchObject({ model: 'mine', effort: 'low' });
    // A preset of a kind alone picks an instance of that kind; an instance of another kind is refused.
    expect((await run('pp-3', { preset: 'cx' })).answer.placement).toMatchObject({ harness: { kind: 'codex', instance: 'cx' } });
    expect((await frame(c, { type: 'session.create', opId: 'pp-4', preset: 'cx', harness: 'cc' })).error).toMatchObject({ code: 'preset_other_harness', detail: { preset: 'cx' } });
    // Unknown; another machine's (named elsewhere); without a machine, the one preset of that name takes its machine.
    expect((await frame(c, { type: 'session.create', opId: 'pp-5', preset: 'nope' })).error).toMatchObject({ code: 'preset_unknown', message: expect.stringContaining('nope') });
    expect((await frame(c, { type: 'session.create', opId: 'pp-6', preset: 'there', machine: 'local' })).error).toMatchObject({ code: 'preset_other_machine', detail: { preset: 'there', machines: ['box-a'] } });
    const moved = await frame(c, { type: 'session.create', opId: 'pp-7', preset: 'there', input: text('there') });
    expect(moved.error).toBeUndefined();
    expect((moved.value as SessionCreateAnswer).placement).toMatchObject({ machine: 'box-a', effort: 'max' });
    // Not the owner: refused, even where the agent grants models and machines.
    expect(await box.kernel().sessions.create({ opId: 'pp-8', preset: 'p' }, DISPLAY)).toMatchObject({ ok: false, code: 'forbidden', detail: { fields: ['preset'] } });
    expect(await w.gw.createSession({ opId: 'pp-9', preset: 'p' }, clientKeyOrigin('k1'))).toMatchObject({ ok: false, code: 'forbidden' });
  });

  it('the owner\'s create that names no preset, harness, provider or model is filled from the default preset, the machine\'s before all machines\', and says so; one that names any, anyone else\'s, and unreadable presets are not #session.create.preset.default #HS-4', async () => {
    const box = boxA({ features: ['query', 'run.settings'] });
    const w = await daemon({ raw: granted(['box-a'], '*'), harnessRegistry: builtinHarnesses, moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const c = await w.client();
    expect(await c.features()).toEqual(expect.arrayContaining(['session.create.preset.default']));
    const save = async (preset: Record<string, unknown>) => expect((await frame(c, { type: 'presets.save', preset })).ok).toBe(true);
    const run = async (opId: string, args: Record<string, unknown>) => {
      const r = await frame(c, { type: 'session.create', opId, ...args, input: text('hi') });
      expect(r.error).toBeUndefined();
      const answer = r.value as SessionCreateAnswer;
      expect(errors(SessionCreateAnswer, answer)).toEqual([]);
      await until(() => w.gw.hub.log.read(answer.sessionKey, 0).some((e) => e.body.t === 'turn.completed'));
      return { answer, run: w.harness.sessions.at(-1)!.args.run };
    };
    // None saved as a default: as before (the agent's own instance and model).
    await save({ name: 'quiet', scope: {}, kind: 'claude-code', model: 'id:quiet-model' });
    let made = await run('pd-0', {});
    expect(made.answer.preset).toBeUndefined();
    expect(made.run).toMatchObject({ model: 'sonnet' });
    // The all-machines default.
    await save({ name: 'all', scope: {}, kind: 'claude-code', model: 'id:all-model', effort: 'low', default: true });
    made = await run('pd-1', {});
    expect(made.answer.preset).toEqual({ name: 'all', default: true });
    expect(made.run).toMatchObject({ model: 'all-model', effort: 'low' });
    // This machine's default over it; what the create gives itself still wins.
    await save({ name: 'here', scope: { machine: 'local' }, kind: 'claude-code', model: 'id:here-model', effort: 'low', settings: { 'permissions.defaultMode': 'plan' }, default: true });
    made = await run('pd-2', { effort: 'high', settings: { model: 'own' } });
    expect(made.answer.preset).toEqual({ name: 'here', machine: 'local', default: true });
    expect(made.answer.placement).toMatchObject({ machine: 'local', model: 'here-model', effort: 'high' });
    expect(made.run).toMatchObject({ model: 'here-model', effort: 'high', settings: { 'permissions.defaultMode': 'plan', model: 'own' } });
    // Another machine without its own default: the all-machines one.
    const there = await frame(c, { type: 'session.create', opId: 'pd-3', machine: 'box-a', input: text('there') });
    expect(there.error).toBeUndefined();
    expect(there.value).toMatchObject({ preset: { name: 'all', default: true }, placement: { machine: 'box-a', effort: 'low' } });
    // A create that names a model, a harness or a preset chooses itself.
    made = await run('pd-4', { model: 'id:mine' });
    expect(made.answer.preset).toBeUndefined();
    expect(made.run.model).toBe('mine');
    expect(made.run.effort).toBeUndefined();
    made = await run('pd-5', { harness: 'cc' });
    expect(made.answer.preset).toBeUndefined();
    expect(made.run).toMatchObject({ model: 'sonnet' });
    made = await run('pd-6', { preset: 'quiet' });
    expect(made.answer.preset).toEqual({ name: 'quiet' });
    expect(made.run).toMatchObject({ model: 'quiet-model' });
    // Not the owner: never filled from the owner's default.
    const shown = await box.kernel().sessions.create({ opId: 'pd-7', sessionKey: 'display:y', input: text('hi') }, DISPLAY);
    expect(shown).toMatchObject({ ok: true });
    expect((shown as { value: SessionCreateAnswer }).value.preset).toBeUndefined();
    await until(() => w.gw.hub.log.read('display:y', 0).some((e) => e.body.t === 'turn.completed'));
    expect(w.gw.hub.log.read('display:y', 0).find((e) => e.body.t === 'turn.started')!.body).toMatchObject({ run: { model: 'sonnet' } });
    // aio new with nothing named says which default chose.
    const said = await cli(['new', '--socket', w.config.socketPath, 'hi']);
    expect(said.code, said.err).toBe(0);
    expect(said.err).toContain('from the default preset here (machine local)');
    expect(w.harness.sessions.at(-1)!.args.run).toMatchObject({ model: 'here-model' });
    // What is kept does not read: the create goes on without a preset.
    (w.gw as unknown as { records: { setFlag(k: string, v: string | undefined): void } }).records.setFlag('presets', '[{"name":3}]');
    made = await run('pd-8', {});
    expect(made.answer.preset).toBeUndefined();
    expect(made.run).toMatchObject({ model: 'sonnet' });
  });

  it('aio presets saves, lists and removes one (a credential by @name); aio new --preset creates from it; refusals exit with their code first #presets #session.create.preset #HS-4', async () => {
    const w = await daemon({ raw: raw(), harnessRegistry: builtinHarnesses });
    const sock = ['--socket', w.config.socketPath];
    const saved = await cli(['presets', 'save', '快速', ...sock, '--kind', 'claude-code', '--model', 'id:opus-x', '--effort', 'low', '--alias', 'subagent=haiku-x', '--set', 'permissions.defaultMode=plan', '--env', 'ANTHROPIC_API_KEY=@gw-key', '--env', 'A=1', '--default', '--json']);
    expect(saved.code, saved.err).toBe(0);
    expect(JSON.parse(saved.out)).toMatchObject({ presets: [{ name: '快速', scope: {}, kind: 'claude-code', model: 'id:opus-x', effort: 'low', aliases: { subagent: 'haiku-x' }, settings: { 'permissions.defaultMode': 'plan' }, env: { ANTHROPIC_API_KEY: { secret: 'gw-key' }, A: '1' }, default: true }] });
    const listed = await cli(['presets', 'list', ...sock]);
    expect(listed.out.trim()).toBe('快速  all machines  default  claude-code · model id:opus-x · effort low · aliases subagent=haiku-x · settings permissions.defaultMode · env ANTHROPIC_API_KEY=@gw-key,A');
    const plain = await cli(['presets', 'save', 'leak', ...sock, '--kind', 'claude-code', '--env', 'ANTHROPIC_API_KEY=sk-made-up']);
    expect(plain.code).toBe(65);
    expect(plain.err).toMatch(/^invalid_frame: /);
    expect(plain.err).not.toContain('sk-made-up');
    expect((await cli(['presets', 'save', 'x', ...sock])).code).toBe(2);
    const made = await cli(['new', ...sock, '--preset', '快速', '--effort', 'high', 'hi']);
    expect(made.code, made.err).toBe(0);
    expect(w.harness.sessions.at(-1)!.args.run).toMatchObject({ model: 'opus-x', effort: 'high', settings: { 'permissions.defaultMode': 'plan' } });
    const unknown = await cli(['new', ...sock, '--preset', 'nope', 'hi']);
    expect(unknown.code).toBe(65);
    expect(unknown.err).toContain('nope');
    const renamed = await cli(['presets', 'save', 'calm', ...sock, '--kind', 'claude-code', '--from', '快速', '--json']);
    expect(JSON.parse(renamed.out).presets.map((p: { name: string }) => p.name)).toEqual(['calm']);
    expect((await cli(['presets', 'rm', 'calm', ...sock])).out.trim()).toBe('calm removed for all machines');
    expect((await cli(['presets', 'rm', 'calm', ...sock])).code).toBe(65);
  });
});
