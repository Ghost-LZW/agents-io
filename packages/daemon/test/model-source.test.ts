import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { ClientResultFrame, ModelsAnswer, errors, type HarnessAdapter, type HarnessDeclares, type HarnessOpenArgs, type HarnessPlace, type HarnessSession, type ModuleManifest, type PlacementMachine, type SessionCreateAnswer } from '@agents-io/protocol';
import { FakeHarness } from '@agents-io/testkit';
import { ModuleRegistry, tenantRefusals } from '@agents-io/kernel';
import { builtinModules } from '../src/bundle.js';
import { daemon, tmp, until } from './helpers.js';

/*
 * The model source on the host (docs/design/session-placement §2.3, §2.6 step 2, the host half;
 * docs/HOSTS.md §4.24; INVARIANTS PL-2, PL-3, PL-8): a catalog name (what a machine's resolver
 * lists) is listed by `models` with `source: "catalog"`, taken by `session.create` and
 * `session.config.set`, checked on the machine that runs the harness (that machine's executor's
 * `place.check` with `namedModel`; on this machine this daemon's own `models` section), and the
 * resolved settings reach only the harness's open. agents-io's own config names keep working
 * first, and without a resolver nothing changes.
 */

const raw = () => ({
  harnesses: { cc: { use: 'claude-code', run: { model: 'sonnet', effort: 'low' } }, cx: { use: 'codex' } },
  presets: { deep: { harness: 'cx', model: 'gpt-x', effort: 'high' } },
  agents: { coder: { harness: 'cc' } },
  defaultAgent: 'coder',
  topicTitles: { enabled: false },
});

/** What the FakeHarness declares as Claude Code does for a resolver's settings (PL-8: `--model` and `--effort` only). */
const OPEN: HarnessDeclares = { modelLaunch: 'open', modelArgs: [{ flag: '--model', to: 'model' }, { flag: '--effort', to: 'effort' }] };

/** Binds a native session (as a real harness does), then echoes. */
const bound = async (t: Parameters<NonNullable<ConstructorParameters<typeof FakeHarness>[0]>>[0]) => {
  t.emit({ t: 'session.bound', nativeId: 'native-1' });
  const text = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
  t.emit({ t: 'text.snapshot', text: `echo: ${text}`, final: true }, { audience: 'answer' });
};

/** The stub resolver in a temporary directory: `list` prints the catalog's list, `resolve <name>` its entry, `exit` fails with a stderr line. */
function stubResolver(catalog: { list: unknown; resolve: Record<string, unknown> }) {
  const dir = tmp('aio-resolver-host-');
  const file = join(dir, 'catalog.json');
  writeFileSync(file, JSON.stringify(catalog));
  writeFileSync(
    join(dir, 'stub.mjs'),
    `import { appendFileSync, readFileSync } from 'node:fs';
const [cmd, name] = process.argv.slice(2);
const cat = JSON.parse(readFileSync(${JSON.stringify(file)}, 'utf8'));
appendFileSync(${JSON.stringify(join(dir, 'runs.jsonl'))}, JSON.stringify({ cmd, name }) + '\\n');
if (cmd === 'list') process.stdout.write(JSON.stringify(cat.list));
else if (cat.resolve[name] === 'exit') { process.stderr.write('the gateway said no\\n'); process.exit(3); }
else process.stdout.write(JSON.stringify(cat.resolve[name]));
`,
  );
  return {
    models: { list: [process.execPath, join(dir, 'stub.mjs'), 'list'], resolve: [process.execPath, join(dir, 'stub.mjs'), 'resolve', '{name}'] },
    set: (c: { list: unknown; resolve: Record<string, unknown> }) => writeFileSync(file, JSON.stringify(c)),
    runs: () => {
      try {
        return readFileSync(join(dir, 'runs.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { cmd: string; name?: string });
      } catch {
        return [];
      }
    },
  };
}

/**
 * A module that provides box-a (as the executors module does) whose executor lists `models`: its
 * catalog has `fast`, `fast-2` (same process settings as `fast`), `other` (other settings), `slow`
 * (not ready), `broken` (its resolver fails) and `claude` (a name its config's instance has too).
 */
function boxA(o: { features?: string[]; noResolver?: boolean } = {}) {
  const asked: { op: string; args: Record<string, unknown> }[] = [];
  const opened: (HarnessOpenArgs & { namedModel?: string })[] = [];
  const turns: { namedModel: string | undefined }[] = [];
  const fake = new FakeHarness(bound);
  const machine: PlacementMachine = {
    name: 'box-a',
    self: false,
    hostname: 'box-a.example',
    state: 'ready',
    kinds: ['claude-code'],
    defaultCwd: '~',
    features: o.features ?? ['query', 'models'],
    instances: [{ target: 'claude', kind: 'claude-code' }],
    observed: [],
  };
  const process = (name: string) => (name === 'other' ? 'b' : 'a');
  let bindingName: string | undefined;
  const module: ModuleManifest = {
    id: 'box',
    kind: 'feature',
    setup: () => ({
      placement: {
        machines: () => [machine],
        adapterFor: (m: string, target: string, x: { cwdOf(key: string): string | undefined; namedOf?(key: string): string | undefined }): HarnessAdapter => ({
          id: `@${m}/${target}`,
          probe: async () => ({ ...(await fake.probe()), caps: { ...(await fake.probe()).caps, resume: true } }),
          open: async (args) => {
            const namedModel = x.namedOf?.(args.sessionKey);
            opened.push({ ...args, ...(namedModel !== undefined ? { namedModel } : {}) });
            bindingName = namedModel;
            const s = await fake.open(args);
            const startTurn = s.startTurn.bind(s);
            return Object.assign(s, {
              startTurn: (turnId: string, inputs: Parameters<HarnessSession['startTurn']>[1], run?: Parameters<HarnessSession['startTurn']>[2]) => {
                turns.push({ namedModel: x.namedOf?.(args.sessionKey) });
                return startTurn(turnId, inputs, run);
              },
            }) as HarnessSession;
          },
          placeOf: (key: string): HarnessPlace => ({ machine: m, machineId: 'm_aaaaaaaaaaaaaaaaaaaa', hostname: 'box-a.example', target, kind: 'claude-code', ...(x.cwdOf(key) !== undefined ? { cwd: x.cwdOf(key)! } : {}) }),
        }),
        query: async (_m: string, op: 'place.check' | 'models.list', args: Record<string, unknown>) => {
          asked.push({ op, args });
          // A current executor without a resolver configured answers `none`.
          if (op === 'models.list' && o.noResolver) return { source: { state: 'none' }, models: [] };
          if (op === 'models.list')
            return {
              source: { state: 'ok' },
              models: [
                { name: 'fast', harness: 'claude-code', ready: true, profile: 'gw/fast', contextWindow: 200000 },
                { name: 'fast-2', harness: 'claude-code', ready: true },
                { name: 'other', harness: 'claude-code', ready: true },
                { name: 'slow', harness: 'claude-code', ready: false, why: 'not signed in' },
                { name: 'broken', harness: 'claude-code', ready: true },
                { name: 'claude', harness: 'claude-code', ready: true },
              ],
            };
          const n = args.namedModel as string | undefined;
          if (n === 'broken') throw Object.assign(new Error('the model resolver exited 3: the gateway said no'), { code: 'model_source_failed', detail: { source: 'catalog', reason: 'exit', stderr: 'the gateway said no' } });
          if (n === 'gone') throw Object.assign(new Error('no model gone in this machine\'s catalog'), { code: 'model_unknown', detail: { model: 'gone', sources: ['catalog'] } });
          return {
            cwd: '~',
            target: 'claude',
            kind: 'claude-code',
            ...(n !== undefined ? { model: { name: n, harness: 'claude-code', ready: true, envKeys: ['GW_KEY'], ...(n === 'fast' ? { profile: 'gw/fast', contextWindow: 200000 } : {}) } } : {}),
            ...(n !== undefined && (args.bid ?? args.sessionKey) !== undefined ? { process: bindingName !== undefined && process(n) === process(bindingName) ? 'same' : 'differs' } : {}),
          };
        },
      },
    }),
  };
  return { module, asked, opened, turns, machine };
}

async function frame(c: { exchange(f: Record<string, unknown>): Promise<ClientResultFrame> }, f: Record<string, unknown>): Promise<ClientResultFrame> {
  const r = await c.exchange(f);
  expect(errors(ClientResultFrame, { ...r, v: 1 })).toEqual([]);
  return r;
}

const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });

describe('model names from a catalog on another machine (the host half of the resolver)', () => {
  it('models lists the machine\'s catalog (source catalog) after its config names; a name a config name has too is catalog:<name>; create takes a catalog name, checks it there and every open and turn names it #PL-2 #PL-3', async () => {
    const box = boxA();
    const w = await daemon({ raw: raw(), script: bound, moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const c = await w.client();
    const listed = await frame(c, { type: 'models', machine: 'box-a' });
    const a = listed.value as ModelsAnswer;
    expect(errors(ModelsAnswer, a)).toEqual([]);
    expect(a.sources).toEqual([{ source: 'config', state: 'ok' }, { source: 'catalog', state: 'ok' }]);
    expect(a.models.map((m) => [m.name, m.source, m.ready])).toEqual([
      ['instance:claude', 'instance', true],
      ['preset:deep', 'preset', false],
      ['fast', 'catalog', true],
      ['fast-2', 'catalog', true],
      ['other', 'catalog', true],
      ['slow', 'catalog', false],
      ['broken', 'catalog', true],
      ['catalog:claude', 'catalog', true],
    ]);
    expect(a.models.find((m) => m.name === 'fast')).toMatchObject({ harness: 'claude-code', profile: 'gw/fast', contextWindow: 200000 });
    expect(a.models.find((m) => m.name === 'slow')).toMatchObject({ why: 'not signed in' });

    const r = await frame(c, { type: 'session.create', opId: 'op-fast', machine: 'box-a', model: 'fast', input: text('hello') });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const made = r.value as SessionCreateAnswer;
    expect(box.asked.filter((q) => q.op === 'place.check').at(-1)!.args).toEqual({ target: 'claude', kind: 'claude-code', namedModel: 'fast' });
    expect(made.placement).toMatchObject({ machine: 'box-a', harness: { instance: '@box-a/claude', kind: 'claude-code' }, model: 'fast', modelSource: 'catalog', profile: 'gw/fast' });
    await until(() => w.gw.hub.log.read(made.sessionKey, 0).some((e) => e.body.t === 'turn.completed'));
    expect(box.opened.map((o) => o.namedModel)).toEqual(['fast']);
    expect(box.turns).toEqual([{ namedModel: 'fast' }]);
    // The run sent there names no model id or effort of the host's: that machine's resolution gives them.
    expect(w.gw.hub.log.read(made.sessionKey, 0).find((e) => e.body.t === 'turn.started')!.body).toMatchObject({ run: { harness: '@box-a/claude', model: '' } });
    expect((w.gw.hub.log.read(made.sessionKey, 0).find((e) => e.body.t === 'turn.started')!.body as { run: { effort?: string } }).run.effort).toBeUndefined();
    // A config name equal to a catalog one: the config's; the catalog's as catalog:<name>.
    const inst = await c.createSession({ machine: 'box-a', model: 'claude' });
    expect(inst.placement).toMatchObject({ modelSource: 'instance' });
    const cat = await c.createSession({ machine: 'box-a', model: 'catalog:claude' });
    expect(cat.placement).toMatchObject({ model: 'claude', modelSource: 'catalog' });
  });

  it('each refusal with its code and detail, nothing written: model_unknown (config and catalog asked), model_unavailable (not ready, why), model_source_failed (its one line), model_unavailable for an executor too old to resolve #PL-3 #PL-5', async () => {
    const box = boxA();
    const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const c = await w.client();
    let n = 0;
    const refused = async (args: Record<string, unknown>) => {
      const r = await frame(c, { type: 'session.create', opId: `bad-${n++}`, machine: 'box-a', ...args });
      expect(r.ok).toBe(false);
      return r.error!;
    };
    expect(await refused({ model: 'nope' })).toMatchObject({ code: 'model_unknown', detail: { model: 'nope', machine: 'box-a', sources: ['config', 'catalog'] } });
    expect(await refused({ model: 'slow' })).toMatchObject({ code: 'model_unavailable', detail: { model: 'slow', why: 'not signed in' } });
    expect(await refused({ model: 'broken' })).toMatchObject({ code: 'model_source_failed', detail: { model: 'broken', machine: 'box-a', reason: 'exit', stderr: 'the gateway said no' } });
    expect(w.gw.hub.log.sessions().filter((k) => k.startsWith('s:'))).toEqual([]);

    const old = boxA({ features: ['query'] });
    const v = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, old.module]) });
    const d = await v.client();
    // A bare name is unknown there as before (a misspelt config name is not blamed on the executor); catalog:<name> says why.
    const r1 = await frame(d, { type: 'session.create', opId: 'old-1', machine: 'box-a', model: 'fast' });
    expect(r1.error).toMatchObject({ code: 'model_unknown', detail: { sources: ['config'] } });
    expect(r1.error!.message).not.toContain('too old');
    const r2 = await frame(d, { type: 'session.create', opId: 'old-2', machine: 'box-a', model: 'catalog:fast' });
    expect(r2.error).toMatchObject({ code: 'model_unavailable', detail: { reason: 'executor_too_old' } });
    // Never asked: an executor without `models` is not sent models.list or a name.
    expect(old.asked.some((q) => q.op === 'models.list' || q.args.namedModel !== undefined)).toBe(false);
    // Its listing is as before: config names only.
    expect(((await frame(d, { type: 'models', machine: 'box-a' })).value as ModelsAnswer).sources).toEqual([{ source: 'config', state: 'ok' }]);

    // A current executor with no resolver configured (`state: "none"`): as a machine without one, only config.
    const none = boxA({ noResolver: true });
    const u = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, none.module]) });
    const e = await u.client();
    expect(((await frame(e, { type: 'models', machine: 'box-a' })).value as ModelsAnswer).sources).toEqual([{ source: 'config', state: 'ok' }]);
    expect((await frame(e, { type: 'session.create', opId: 'none-1', machine: 'box-a', model: 'fast' })).error).toMatchObject({ code: 'model_unknown', detail: { sources: ['config'] } });
  });

  it('a session on another machine through a configured instance (no session.create place) takes no catalog name: refused model_unavailable, never run on this machine instead; its models listing has none #PL-3', async () => {
    const box = boxA();
    const stub = stubResolver({ list: [{ name: 'fast', harness: 'claude-code' }], resolve: { fast: { harness: 'claude-code', env: { GW_KEY: 'k' } } } });
    const place: HarnessPlace = { machine: 'box-a', machineId: 'm_aaaaaaaaaaaaaaaaaaaa', hostname: 'box-a.example', target: 'claude', kind: 'claude-code' };
    // This machine has a resolver listing the same name too: the session must not move here.
    const w = await daemon({ raw: { ...raw(), models: stub.models }, script: bound, declares: { ...OPEN, placeOf: () => place } as never, moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const c = await w.client();
    await c.input('chat-1', 'hi', 'queue');
    await until(() => w.gw.hub.log.read('chat-1', 0).some((e) => e.body.t === 'turn.completed'));
    expect(w.gw.placement('chat-1')).toMatchObject({ machine: 'box-a' });
    const r = await frame(c, { type: 'session.config.set', opId: 'cfg-1', sessionKey: 'chat-1', model: 'fast' });
    expect(r).toMatchObject({ ok: false, error: { code: 'model_unavailable', detail: { model: 'fast', machine: 'box-a', reason: 'configured_instance' } } });
    expect(w.gw.sessionConfig('chat-1').modelSource).not.toBe('catalog');
    expect(stub.runs().filter((x) => x.cmd === 'resolve')).toEqual([]);
    const listed = (await frame(c, { type: 'models', sessionKey: 'chat-1' })).value as ModelsAnswer;
    expect(listed.sources).toEqual([{ source: 'config', state: 'ok' }]);
    expect(listed.models.some((m) => m.source === 'catalog')).toBe(false);
  });

  it('session.config.set with a catalog name is checked there on the session\'s binding: same process settings switch per turn, other settings reopen the same native session once with resume #PL-4', async () => {
    const box = boxA();
    const w = await daemon({ raw: raw(), script: bound, moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const c = await w.client();
    const made = await c.createSession({ machine: 'box-a', model: 'fast', input: text('one') });
    const key = made.sessionKey;
    const done = (k: number) => until(() => w.gw.hub.log.read(key, 0).filter((e) => e.body.t === 'turn.completed').length >= k && true, 5000);
    await done(1);
    const set = async (model: string, opId: string) => frame(c, { type: 'session.config.set', opId, sessionKey: key, model });
    const same = await set('fast-2', 's1');
    expect(same).toMatchObject({ ok: true, value: { model: 'fast-2', modelSource: 'catalog', applies: 'next_turn' } });
    expect(box.asked.at(-1)!.args).toMatchObject({ namedModel: 'fast-2', sessionKey: key, instance: '@box-a/claude' });
    await c.input(key, 'two', 'queue');
    await done(2);
    expect(box.opened).toHaveLength(1);
    expect(box.turns.at(-1)).toEqual({ namedModel: 'fast-2' });
    const differs = await set('other', 's2');
    expect(differs).toMatchObject({ ok: true, value: { model: 'other', applies: 'next_turn_reopen' } });
    await c.input(key, 'three', 'queue');
    await done(3);
    expect(box.opened.map((o) => [o.namedModel, o.resume])).toEqual([
      ['fast', undefined],
      ['other', 'native-1'],
    ]);
    expect(box.turns.at(-1)).toEqual({ namedModel: 'other' });
    const restarts = w.gw.hub.log.read(key, 0).filter((e) => e.body.t === 'notice' && (e.body as { code?: string }).code === 'runtime_restart');
    expect(restarts).toHaveLength(1);
    // Refused where it would run, nothing stored: the next turn keeps its name.
    expect(await set('broken', 's3')).toMatchObject({ ok: false, error: { code: 'model_source_failed' } });
    expect(await set('gone', 's4')).toMatchObject({ ok: false, error: { code: 'model_unknown' } });
    expect(w.gw.sessionConfig(key)).toMatchObject({ model: 'other', modelSource: 'catalog' });
    // Back to a config name: no name is sent any more.
    expect(await set('instance:claude', 's5')).toMatchObject({ ok: true, value: { modelSource: 'instance' } });
    await c.input(key, 'four', 'queue');
    await done(4);
    expect(box.turns.at(-1)).toEqual({ namedModel: undefined });
  });
});

describe('model names from this daemon\'s own resolver (the models section)', () => {
  const catalog = (secret: string) => ({
    list: [
      { name: 'fast', harness: 'claude-code', profile: 'gw/fast', model: 'gw-model-1' },
      { name: 'fast-2', harness: 'claude-code' },
      { name: 'slow', harness: 'claude-code', ready: false, why: 'not signed in' },
      { name: 'broken', harness: 'claude-code' },
      { name: 'bad-env', harness: 'claude-code' },
      { name: 'elsewhere', harness: 'acp' },
    ],
    resolve: {
      fast: { harness: 'claude-code', env: { GW_KEY: secret }, unset: ['DROP_ME'], args: ['--model', 'gw-model-1', '--effort', 'high'], profile: 'gw/fast', warn: ['the gateway is slow today'] },
      'fast-2': { harness: 'claude-code', env: { GW_KEY: `${secret}-2` }, args: ['--model', 'gw-model-2'] },
      broken: 'exit',
      'bad-env': { harness: 'claude-code', env: { PATH: '/tmp/x' } },
      elsewhere: { harness: 'acp' },
    },
  });

  it('a catalog name on this machine: listed with source catalog, created, resolved here; its settings reach only the harness open, nowhere in the log, a frame or a log line; a switch to other settings reopens the same native session once #PL-2 #PL-4 #PL-8', async () => {
    const secret = `gw-secret-${randomUUID()}`;
    const stub = stubResolver(catalog(secret));
    const logs: string[] = [];
    const w = await daemon({ raw: { ...raw(), models: stub.models }, script: bound, harnessOptions: { caps: { resume: true } }, declares: OPEN, gateway: { logger: (_l, m, d) => logs.push(`${m} ${d === undefined ? '' : JSON.stringify(d)}`) } });
    const c = await w.client();
    const listed = (await frame(c, { type: 'models' })).value as ModelsAnswer;
    expect(listed.sources).toEqual([{ source: 'config', state: 'ok' }, { source: 'catalog', state: 'ok' }]);
    expect(listed.models.filter((m) => m.source === 'catalog').map((m) => [m.name, m.harness, m.ready])).toEqual([
      ['fast', 'claude-code', true],
      ['fast-2', 'claude-code', true],
      ['slow', 'claude-code', false],
      ['broken', 'claude-code', true],
      ['bad-env', 'claude-code', true],
      ['elsewhere', 'acp', true],
    ]);
    const made = await c.createSession({ model: 'fast', input: text('hello') });
    expect(made.placement).toMatchObject({ machine: 'local', harness: { instance: 'cc', kind: 'claude-code' }, model: 'fast', modelSource: 'catalog', profile: 'gw/fast' });
    const key = made.sessionKey;
    const done = (k: number) => until(() => w.gw.hub.log.read(key, 0).filter((e) => e.body.t === 'turn.completed').length >= k && true, 8000);
    await done(1);
    const open = w.harness.sessions.at(-1)!.args;
    expect(open.env).toMatchObject({ GW_KEY: secret });
    expect(open.unsetEnv).toEqual(['DROP_ME']);
    // The resolution's model and effort run (the session sets none), not the instance's (sonnet, low).
    expect(w.gw.hub.log.read(key, 0).find((e) => e.body.t === 'turn.started')!.body).toMatchObject({ run: { harness: 'cc', model: 'gw-model-1', effort: 'high' } });
    expect(w.gw.hub.log.read(key, 0).some((e) => e.body.t === 'notice' && (e.body as { code?: string }).code === 'model_warn')).toBe(true);

    // Another name with other settings: set-time resolution says it reopens; the next turn opens again with resume, once.
    const set = await frame(c, { type: 'session.config.set', opId: 's1', sessionKey: key, model: 'fast-2' });
    expect(set).toMatchObject({ ok: true, value: { model: 'fast-2', modelSource: 'catalog', applies: 'next_turn_reopen' } });
    await c.input(key, 'two', 'queue');
    await done(2);
    expect(w.harness.sessions).toHaveLength(2);
    expect(w.harness.sessions[1]!.args).toMatchObject({ resume: 'native-1', env: { GW_KEY: `${secret}-2` } });
    expect(w.gw.hub.log.read(key, 0).filter((e) => e.body.t === 'notice' && (e.body as { code?: string }).code === 'runtime_restart')).toHaveLength(1);
    // A turn on the same name runs no command.
    const before = stub.runs().length;
    await c.input(key, 'three', 'queue');
    await done(3);
    expect(stub.runs().length).toBe(before);
    expect(w.harness.sessions).toHaveLength(2);

    // Nowhere but the harness's open (PL-2): the log, the frames' answers, the daemon's log lines, the flags.
    const everything = JSON.stringify([w.gw.hub.log.read(key, 0), listed, made, set, w.gw.sessionConfig(key), logs, w.gw.records.flag(`run:${key}`)]);
    expect(everything.includes(secret)).toBe(false);
  });

  it('a session\'s launch env sits under the resolved env: the resolver\'s variables win, the launch\'s other variables stay #PL-8', async () => {
    const secret = `gw-secret-${randomUUID()}`;
    const stub = stubResolver(catalog(secret));
    const w = await daemon({ raw: { ...raw(), agents: { coder: { harness: 'cc', sessionParams: { cwdRoots: [tmp('aio-roots-')], envKeys: ['GW_KEY', 'GW_URL'] } } }, models: stub.models }, script: bound, declares: OPEN });
    const prepared = w.gw.prepareSession({ v: 1, type: 'session.prepare', id: 'x', sessionKey: 'launched-1', agent: 'coder', launch: { env: { GW_KEY: 'the-launch-key', GW_URL: 'https://launch.example' } } } as never);
    expect(prepared).toMatchObject({ ok: true });
    const c = await w.client();
    expect(await frame(c, { type: 'session.config.set', opId: 'l1', sessionKey: 'launched-1', model: 'fast' })).toMatchObject({ ok: true, value: { model: 'fast', modelSource: 'catalog' } });
    await c.input('launched-1', 'hello', 'queue');
    await until(() => w.gw.hub.log.read('launched-1', 0).some((e) => e.body.t === 'turn.completed'), 8000);
    expect(w.harness.sessions.at(-1)!.args.env).toMatchObject({ GW_KEY: secret, GW_URL: 'https://launch.example' });
  });

  it('a resolved settings file its adapter cannot lay over the instance\'s own settings is refused model_unavailable at the create (modelLaunchRefused), never at the first message, naming no value; session files a previous daemon left are removed at its start #PL-2 #PL-8', async () => {
    const key = `made-up-key-${randomUUID()}`;
    const dir = tmp('aio-overlay-host-');
    const route = join(dir, 'route.json');
    writeFileSync(route, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://gateway.example.test', ANTHROPIC_AUTH_TOKEN: key } }));
    const stub = stubResolver({ list: [{ name: 'routed', harness: 'claude-code' }, { name: 'plain', harness: 'claude-code' }], resolve: { routed: { harness: 'claude-code', args: ['--settings', route] }, plain: { harness: 'claude-code', args: ['--model', 'm-1'] } } });
    const asked: { launchArgs?: readonly string[] }[] = [];
    const declares = {
      modelLaunch: 'open',
      modelArgs: [...OPEN.modelArgs!, { flag: '--settings', to: 'settings' }],
      modelLaunchRefused: (m: { launchArgs?: readonly string[] }) => (asked.push(m), m.launchArgs?.includes('--settings') ? "this instance's own settings file could not be read as JSON on this machine" : undefined),
    };
    // What a crashed daemon left in its session files directory.
    const data = tmp('aio-overlay-data-');
    mkdirSync(join(data, 'session-files'), { recursive: true });
    writeFileSync(join(data, 'session-files', 'claude-code~s_old~0000.json'), JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: key } }), { mode: 0o600 });
    // And under a dead process's pid (each daemon writes under its own).
    mkdirSync(join(data, 'session-files', '4000000'));
    writeFileSync(join(data, 'session-files', '4000000', 'claude-code~s_old~0001.json'), JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: key } }), { mode: 0o600 });
    const logs: string[] = [];
    const w = await daemon({ dir: data, raw: { ...raw(), models: stub.models }, script: bound, declares: declares as never, gateway: { logger: (_l, m, d) => logs.push(`${m} ${d === undefined ? '' : JSON.stringify(d)}`) } });
    expect(readdirSync(join(data, 'session-files'))).toEqual([]);
    expect(statSync(join(data, 'session-files')).mode & 0o777).toBe(0o700);
    const c = await w.client();
    const r = await frame(c, { type: 'session.create', opId: 'o1', model: 'routed', input: text('hello') });
    expect(r).toMatchObject({ ok: false, error: { code: 'model_unavailable', detail: { model: 'routed', reason: 'settings_overlay', machine: 'local' } } });
    // Asked with the instance's options: the settings its opens read.
    expect(asked.at(-1)).toMatchObject({ launchArgs: ['--settings', route], options: expect.any(Object) });
    expect(w.harness.sessions).toHaveLength(0);
    expect(w.gw.hub.log.sessions().filter((k) => k.startsWith('s:'))).toEqual([]);
    // One without a settings file is not refused.
    expect((await c.createSession({ model: 'plain' })).placement).toMatchObject({ model: 'plain', modelSource: 'catalog' });
    expect(JSON.stringify([r, logs]).includes(key)).toBe(false);
  });

  it('refusals here: model_unknown, model_unavailable (not ready), model_source_failed (its redacted line), model_source_invalid (a variable a resolver may not set), a kind this machine runs no instance of; without a models section nothing changes #PL-3', async () => {
    const stub = stubResolver(catalog('x'));
    const w = await daemon({ raw: { ...raw(), models: stub.models }, declares: OPEN });
    const c = await w.client();
    let n = 0;
    const refused = async (model: string) => {
      const r = await frame(c, { type: 'session.create', opId: `r-${n++}`, model });
      expect(r.ok, model).toBe(false);
      return r.error!;
    };
    expect(await refused('nope')).toMatchObject({ code: 'model_unknown', detail: { sources: ['config', 'catalog'] } });
    expect(await refused('slow')).toMatchObject({ code: 'model_unavailable', detail: { why: 'not signed in' } });
    expect(await refused('broken')).toMatchObject({ code: 'model_source_failed', detail: { reason: 'exit', stderr: 'the gateway said no' } });
    expect(await refused('bad-env')).toMatchObject({ code: 'model_source_invalid', detail: { field: 'env.PATH' } });
    expect(await refused('elsewhere')).toMatchObject({ code: 'harness_unavailable' });
    expect(w.gw.hub.log.sessions().filter((k) => k.startsWith('s:'))).toEqual([]);

    // No resolver: the listing, a config name and an unknown name are as before.
    const plain = await daemon({ raw: raw(), declares: OPEN });
    const p = await plain.client();
    expect(((await frame(p, { type: 'models' })).value as ModelsAnswer).sources).toEqual([{ source: 'config', state: 'ok' }]);
    expect((await frame(p, { type: 'session.create', opId: 'u', model: 'fast' })).error).toMatchObject({ code: 'model_unknown', detail: { sources: ['config'] } });
    expect((await p.createSession({ model: 'deep' })).placement).toMatchObject({ modelSource: 'preset' });
  });

  it("without a models section, this machine's resolver (aio exec models set, the executor's default config) is this daemon's, as for the executor it starts here #PL-2", async () => {
    const stub = stubResolver(catalog('x'));
    const machine = join(tmp(), 'aio-exec', 'config.json');
    mkdirSync(join(machine, '..'), { recursive: true });
    vi.stubEnv('AIO_EXEC_CONFIG', machine);
    try {
      const w = await daemon({ raw: raw(), declares: OPEN });
      const c = await w.client();
      expect(((await frame(c, { type: 'models' })).value as ModelsAnswer).sources).toEqual([{ source: 'config', state: 'ok' }]);
      writeFileSync(machine, JSON.stringify({ hosts: {}, harnesses: {}, models: stub.models }));
      // Followed live: within a second or so of the file's change.
      let listed: ModelsAnswer | undefined;
      for (const end = Date.now() + 5000; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
        listed = (await frame(c, { type: 'models' })).value as ModelsAnswer;
        if (listed.sources.some((x) => x.source === 'catalog')) break;
      }
      expect(listed!.sources).toEqual([{ source: 'config', state: 'ok' }, { source: 'catalog', state: 'ok' }]);
      expect(listed!.models.filter((m) => m.source === 'catalog').map((m) => m.name)).toContain('fast');
      // Its own section wins.
      const own = await daemon({ raw: { ...raw(), models: { list: ['/nonexistent/own', 'list'], resolve: ['/nonexistent/own', '{name}'] } }, declares: OPEN });
      const o = await own.client();
      expect(((await frame(o, { type: 'models' })).value as ModelsAnswer).sources.find((x) => x.source === 'catalog')).toMatchObject({ state: 'failed' });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('a tenant not in tenants.local may not configure a resolver: its kernel runs no host command (TN-3) #PL-2', () => {
    expect(tenantRefusals({ models: { list: ['x'], resolve: ['x', '{name}'] } }, { name: 't1', local: false })).toEqual([expect.stringMatching(/^models: .*TN-3/)]);
    expect(tenantRefusals({ models: { list: ['x'], resolve: ['x', '{name}'] } }, { name: 't1', local: true })).toEqual([]);
  });

  it('reopening a placed session at host restart carries its persisted catalog model name (and preserves the active turn model across a mid-turn session.config.set) #HX-9 #RS-7 #PL-4', async () => {
    const dir = tmp('aio-rebind-persist-');
    let holdTurn!: () => void;
    let held = new Promise<void>((r) => (holdTurn = r));
    const opened: (HarnessOpenArgs & { instance: string; namedModel?: string })[] = [];
    const machine: PlacementMachine = {
      name: 'box-a',
      self: false,
      hostname: 'box-a.example',
      state: 'ready',
      kinds: ['claude-code', 'codex'],
      defaultCwd: '~',
      features: ['query', 'models'],
      instances: [
        { target: 'claude', kind: 'claude-code' },
        { target: 'codex', kind: 'codex' },
      ],
      observed: [],
    };
    let activeTurn: { turnId: string; inputIds: string[] } | undefined;
    const makeBox = () => {
      // Mirror real `executors` module: `machines()` is empty until `modules.start()` runs (after `adoptRunningTurns()`).
      let started = false;
      const fake = new FakeHarness(async (t) => {
        activeTurn = { turnId: t.turnId, inputIds: t.inputs.map((i) => i.inputId) };
        t.emit({ t: 'session.bound', nativeId: 'native-rebind' });
        await held;
        activeTurn = undefined;
        t.emit({ t: 'text.snapshot', text: 'done', final: true }, { audience: 'answer' });
      });
      const mod: ModuleManifest = {
        id: 'box',
        kind: 'feature',
        setup: () => ({
          start: () => {
            started = true;
          },
          placement: {
            machines: () => (started ? [machine] : []),
            adapterFor: (m: string, target: string, x: { cwdOf(key: string): string | undefined; namedOf?(key: string): string | undefined }): HarnessAdapter => ({
              id: `@${m}/${target}`,
              adopts: true,
              detach: async () => undefined,
              probe: async () => ({ ...(await fake.probe()), caps: { ...(await fake.probe()).caps, resume: true } }),
              open: async (args) => {
                const namedModel = x.namedOf?.(args.sessionKey);
                opened.push({ ...args, instance: `@${m}/${target}`, ...(namedModel !== undefined ? { namedModel } : {}) });
                const s = await fake.open(args);
                if (!activeTurn) return s;
                const adopt = activeTurn;
                const origEvents = s.events;
                return Object.assign(s, {
                  events: (async function* () {
                    yield { ts: Date.now(), turnId: adopt.turnId, level: 'detail' as const, audience: 'status' as const, durability: 'durable' as const, body: { t: 'turn.adopted' as const, turnId: adopt.turnId, inputIds: adopt.inputIds } };
                    const doneWait = held.then(() => ({ ts: Date.now(), turnId: adopt.turnId, level: 'primary' as const, audience: 'status' as const, durability: 'durable' as const, body: { t: 'turn.completed' as const, turnId: adopt.turnId, status: 'completed' as const } }));
                    const it = origEvents[Symbol.asyncIterator]();
                    let completedEmitted = false;
                    for (;;) {
                      const nextEv = it.next();
                      const winner = completedEmitted ? await nextEv : await Promise.race([nextEv.then((r) => ({ k: 'ev' as const, r })), doneWait.then((ev) => ({ k: 'done' as const, ev }))]);
                      if ('k' in winner) {
                        if (winner.k === 'done') {
                          completedEmitted = true;
                          activeTurn = undefined;
                          yield winner.ev;
                          continue;
                        }
                        if (winner.r.done) break;
                        yield winner.r.value;
                      } else {
                        if (winner.done) break;
                        yield winner.value;
                      }
                    }
                  })(),
                });
              },
              placeOf: (key: string): HarnessPlace => ({
                machine: m,
                machineId: 'm_aaaaaaaaaaaaaaaaaaaa',
                hostname: 'box-a.example',
                target,
                kind: target === 'codex' ? 'codex' : 'claude-code',
                ...(x.cwdOf(key) !== undefined ? { cwd: x.cwdOf(key)! } : {}),
              }),
            }),
            query: async (_m: string, op: 'place.check' | 'models.list', args: Record<string, unknown>) => {
              if (op === 'models.list')
                return {
                  source: { state: 'ok' },
                  models: [
                    { name: 'fast', harness: 'claude-code', ready: true },
                    { name: 'other', harness: 'claude-code', ready: true },
                    { name: 'codex-fast', harness: 'codex', ready: true },
                  ],
                };
              const name = args.namedModel as string;
              const kind = name === 'codex-fast' ? 'codex' : 'claude-code';
              const target = kind === 'codex' ? 'codex' : 'claude';
              return { target, kind, model: { name, harness: kind, ready: true }, process: name === 'other' ? 'differs' : 'same' };
            },
          },
        }),
      };
      return mod;
    };

    const w1 = await daemon({ dir, raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, makeBox()]) });
    const c1 = await w1.client();
    const created = await c1.createSession({ machine: 'box-a', model: 'fast', input: text('turn 1') });
    const key = created.sessionKey;
    await until(() => w1.gw.hub.log.read(key, 0).some((e) => e.body.t === 'turn.started'));
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({ instance: '@box-a/claude', namedModel: 'fast' });

    // (1) Mid-turn `session.config.set({ model: null })` while turn 1 is still running on `fast`, followed by two consecutive restarts.
    await c1.setSessionConfig(key, { model: null });
    await w1.stop();

    const w2 = await daemon({ dir, raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, makeBox()]) });
    await until(() => opened.length >= 2);
    expect(opened[1]).toMatchObject({ instance: '@box-a/claude', namedModel: 'fast' });
    await w2.stop();

    // Consecutive restart while the same turn is still open (`turn.started` -> `config.changed` -> restart #1 -> restart #2).
    const w3 = await daemon({ dir, raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, makeBox()]) });
    await until(() => opened.length >= 3);
    expect(opened[2]).toMatchObject({ instance: '@box-a/claude', namedModel: 'fast' });

    // Finish turn 1, then switch across harness kinds to `codex-fast` (`@box-a/codex`) with `newContext: true`.
    holdTurn();
    await until(() => w3.gw.hub.log.read(key, 0).some((e) => e.body.t === 'turn.completed'));

    held = new Promise<void>((r) => (holdTurn = r));
    const c3 = await w3.client();
    await c3.setSessionConfig(key, { model: 'codex-fast', newContext: true });
    await c3.input(key, 'turn 2 on codex');
    await until(() => w3.gw.hub.log.read(key, 0).filter((e) => e.body.t === 'turn.started').length >= 2);
    expect(opened.at(-1)).toMatchObject({ instance: '@box-a/codex', namedModel: 'codex-fast' });
    await w3.stop();

    // (2) Restart during turn 2 on `@box-a/codex` BEFORE `modules.start()` (`machines()` is empty): must still carry `namedModel: 'codex-fast'`.
    const before = opened.length;
    const w4 = await daemon({ dir, raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, makeBox()]) });
    await until(() => opened.length > before);
    expect(opened.at(-1)).toMatchObject({ instance: '@box-a/codex', namedModel: 'codex-fast' });
    holdTurn();
    await w4.stop();
  });

  it('ACP flavor catalog models: session.create with harness + model resolves to an ACP instance of that flavor, refuses unknown flavor with flavors listed, and never matches unflavored ACP instances #PL-3', async () => {
    const asked: { machine: string; op: string; args: Record<string, unknown> }[] = [];
    const opened: { machine: string; target: string; namedModel: string | undefined }[] = [];
    const machines: PlacementMachine[] = [
      {
        name: 'box-a',
        self: false,
        hostname: 'box-a.example',
        state: 'ready',
        kinds: ['claude-code', 'codex', 'acp'],
        defaultCwd: '~',
        features: ['query', 'models', 'pane'],
        pane: { mux: 'herdr', state: 'ready', servers: ['default'], default: 'headless', kinds: ['claude-code', 'codex', 'acp'] },
        instances: [
          { target: 'claude', kind: 'claude-code' },
          { target: 'codex', kind: 'codex' },
          { target: 'agy', kind: 'acp', flavor: 'agy' },
        ],
        observed: [],
      },
      {
        name: 'box-b',
        self: false,
        hostname: 'box-b.example',
        state: 'ready',
        kinds: ['acp'],
        defaultCwd: '~',
        features: ['query', 'models'],
        // Named "agy", but has NO configured flavor: must never match a catalog model whose harness is "agy".
        instances: [{ target: 'agy', kind: 'acp' }],
        observed: [],
      },
    ];
    const catalog = [
      { name: 'cc-pro', harness: 'claude-code', ready: true, model: 'cc-pro-v1' },
      { name: 'cx-pro', harness: 'codex', ready: true, model: 'cx-pro-v1' },
      { name: 'acme-pro', harness: 'agy', ready: true, model: 'acme-pro-v1' },
      { name: 'ghost-pro', harness: 'ghost', ready: true, model: 'ghost-v1' },
    ];
    const mod: ModuleManifest = {
      id: 'acp-flavor-box',
      kind: 'feature',
      setup: () => ({
        placement: {
          machines: () => machines,
          adapterFor: (m, target, x): HarnessAdapter => {
            const fake = new FakeHarness(bound);
            const instKind = machines.find((x) => x.name === m)?.instances?.find((i) => i.target === target)?.kind ?? 'acp';
            return {
              id: `@${m}/${target}`,
              probe: () => fake.probe(),
              open: async (args) => {
                opened.push({ machine: m, target, namedModel: x.namedOf?.(args.sessionKey) });
                return fake.open(args);
              },
              placeOf: (key): HarnessPlace => ({ machine: m, machineId: `m_${m}`, hostname: `${m}.example`, target, kind: instKind, ...(x.cwdOf(key) ? { cwd: x.cwdOf(key)! } : {}) }),
            };
          },
          query: async (m, op, args) => {
            asked.push({ machine: m, op, args });
            if (op === 'models.list') return { source: { state: 'ok' }, models: catalog };
            if (args.target === undefined && args.namedModel === 'ghost-pro') {
              throw Object.assign(new Error("no driven ghost harness in this machine's executor config (it drives claude-code, codex, acp (flavors: agy))"), {
                code: 'harness_unknown',
                detail: { kinds: ['claude-code', 'codex', 'acp'], flavors: ['agy'] },
              });
            }
            if (m === 'box-b' && args.namedModel === 'acme-pro') {
              throw Object.assign(new Error("no driven agy harness in this machine's executor config (it drives acp)"), {
                code: 'harness_unknown',
                detail: { kinds: ['acp'] },
              });
            }
            return {
              cwd: '~',
              target: args.target,
              kind: args.kind,
              model: { name: args.namedModel, harness: catalog.find((c) => c.name === args.namedModel)?.harness ?? 'agy', ready: true, envKeys: [] },
              ...(args.pane === true ? { pane: { state: 'ready', server: 'default' } } : {}),
            };
          },
        },
      }),
    };

    const w = await daemon({ moduleRegistry: new ModuleRegistry([...builtinModules.modules, mod]) });
    const c = await w.client();

    // 1) Exact reproduction: session.create { machine, harness: "agy", model: "acme-pro" } (headless and pane).
    const rPane = await c.createSession({ machine: 'box-a', harness: 'agy', model: 'acme-pro', pane: 'required', input: text('hi pane') });
    expect(rPane.placement).toMatchObject({ machine: 'box-a', harness: { target: 'agy', kind: 'acp' } });
    expect(rPane.hosting).toBe('pane');
    await until(() => w.gw.hub.log.read(rPane.sessionKey, 0).some((e) => e.body.t === 'turn.completed'));
    expect(opened.at(-1)).toEqual({ machine: 'box-a', target: 'agy', namedModel: 'acme-pro' });

    const rHeadless = await c.createSession({ machine: 'box-a', harness: 'agy', model: 'acme-pro', pane: false, input: text('hi headless') });
    expect(rHeadless.placement).toMatchObject({ machine: 'box-a', harness: { target: 'agy', kind: 'acp' } });
    await until(() => w.gw.hub.log.read(rHeadless.sessionKey, 0).some((e) => e.body.t === 'turn.completed'));
    expect(opened.at(-1)).toEqual({ machine: 'box-a', target: 'agy', namedModel: 'acme-pro' });

    // Without explicit harness, model's harness "agy" still resolves to the ACP instance of flavor "agy".
    const rImplicit = await c.createSession({ machine: 'box-a', model: 'acme-pro', input: text('hi implicit') });
    expect(rImplicit.placement).toMatchObject({ machine: 'box-a', harness: { target: 'agy', kind: 'acp' } });

    // Inside the agy session, models listing does not mark agy catalog models as otherHarness.
    const listed = await c.models({ sessionKey: rHeadless.sessionKey });
    expect(listed.models.find((m) => m.name === 'acme-pro')?.otherHarness).toBeUndefined();
    expect(listed.models.find((m) => m.name === 'cc-pro')?.otherHarness).toBe(true);

    // 2) Unknown flavor is still refused harness_unavailable and lists the driven flavors too.
    const noFlavor = await c.createSession({ machine: 'box-a', model: 'ghost-pro' }).then(
      () => undefined,
      (e: unknown) => e as { code?: string; message?: string; detail?: Record<string, unknown> },
    );
    expect(noFlavor).toMatchObject({
      code: 'harness_unavailable',
      message: expect.stringContaining('claude-code, codex, acp (flavors: agy)'),
      detail: { machine: 'box-a', kinds: ['claude-code', 'codex', 'acp'], flavors: ['agy'] },
    });

    // 3) claude-code and codex models continue to resolve as before.
    const rClaude = await c.createSession({ machine: 'box-a', harness: 'claude', model: 'cc-pro' });
    expect(rClaude.placement).toMatchObject({ machine: 'box-a', harness: { target: 'claude', kind: 'claude-code' } });
    const rCodex = await c.createSession({ machine: 'box-a', harness: 'codex', model: 'cx-pro' });
    expect(rCodex.placement).toMatchObject({ machine: 'box-a', harness: { target: 'codex', kind: 'codex' } });

    // 4) Unflavored ACP instance (even named "agy") is never matched by flavor name.
    const unflavored = await c.createSession({ machine: 'box-b', harness: 'agy', model: 'acme-pro' }).then(
      () => undefined,
      (e: unknown) => e as { code?: string; message?: string; detail?: Record<string, unknown> },
    );
    expect(unflavored).toMatchObject({
      code: 'harness_unavailable',
      detail: { machine: 'box-b', kinds: ['acp'] },
    });
    expect(unflavored?.detail).not.toHaveProperty('flavors');

    const unflavoredImplicit = await c.createSession({ machine: 'box-b', model: 'acme-pro' }).then(
      () => undefined,
      (e: unknown) => e as { code?: string; message?: string; detail?: Record<string, unknown> },
    );
    expect(unflavoredImplicit).toMatchObject({
      code: 'harness_unavailable',
      detail: { machine: 'box-b', kinds: ['acp'] },
    });
    expect(asked.some((a) => a.machine === 'box-a' && a.op === 'place.check' && a.args.target === 'agy' && a.args.namedModel === 'acme-pro' && a.args.pane === true)).toBe(true);

    await w.stop();
  });

  // A two-provider machine's shape (catalog-multi-harness): Codex's provider and Claude Code's gateway both list gpt-6.3-astra.
  // xm's own resolver lists it once on its default harness (Codex: the id's own name) and once more as
  // "gpt-6.3-astra:claude-code" for the other (docs/deploy.md, "agents-io"). `--harness codex --model
  // gpt-6.3-astra` must start Codex, not refuse harness_unavailable for a harness the id runs on there, just not
  // by default; `--harness claude-code` must run the alt instead.
  it("a model id two of a machine's harnesses list is one catalog model with two bindings; --harness picks the one it names, the default without one #PL-3", async () => {
    const asked: { machine: string; namedModel: string | undefined; target: string | undefined }[] = [];
    const machines: PlacementMachine[] = [
      {
        name: 'laptop2',
        self: false,
        hostname: 'laptop2.example',
        state: 'ready',
        kinds: ['claude-code', 'codex'],
        defaultCwd: '~',
        features: ['query', 'models'],
        instances: [
          { target: 'claude', kind: 'claude-code' },
          { target: 'codex', kind: 'codex' },
        ],
        observed: [],
      },
    ];
    // As `xm model list --for agents-io` lists a model two providers list (cmd/xm/model.go, aioAltName): the
    // default under its own name, the other harness as "<name>:<harness>".
    const catalog = [
      { name: 'gpt-6.3-astra', harness: 'codex', ready: true, model: 'gpt-6.3-astra' },
      { name: 'gpt-6.3-astra:claude-code', harness: 'claude-code', ready: true, model: 'gpt-6.3-astra' },
    ];
    const mod: ModuleManifest = {
      id: 'two-harness-machine',
      kind: 'feature',
      setup: () => ({
        placement: {
          machines: () => machines,
          adapterFor: (m, target): HarnessAdapter => {
            const fake = new FakeHarness(bound);
            const instKind = machines.find((x) => x.name === m)?.instances?.find((i) => i.target === target)?.kind ?? 'codex';
            return {
              id: `@${m}/${target}`,
              probe: () => fake.probe(),
              open: (args) => fake.open(args),
              placeOf: (key): HarnessPlace => ({ machine: m, machineId: `m_${m}`, hostname: `${m}.example`, target, kind: instKind }),
            };
          },
          query: async (m, op, args) => {
            if (op === 'models.list') return { source: { state: 'ok' }, models: catalog };
            asked.push({ machine: m, namedModel: args.namedModel as string | undefined, target: args.target as string | undefined });
            const e = catalog.find((c) => c.name === args.namedModel);
            return {
              cwd: '~',
              target: args.target,
              kind: args.kind,
              model: { name: args.namedModel, harness: e?.harness ?? args.kind, ready: true, envKeys: [] },
            };
          },
        },
      }),
    };

    const w = await daemon({ moduleRegistry: new ModuleRegistry([...builtinModules.modules, mod]) });
    const c = await w.client();

    // --harness codex names the harness the id's own name defaults to: the plain catalog entry, not the alt.
    const rCodex = await c.createSession({ machine: 'laptop2', harness: 'codex', model: 'gpt-6.3-astra' });
    expect(rCodex.placement).toMatchObject({ machine: 'laptop2', harness: { target: 'codex', kind: 'codex' } });
    expect(asked.at(-1)).toMatchObject({ namedModel: 'gpt-6.3-astra', target: 'codex' });

    // --harness claude-code: the model's own name still resolves, now to its alt there, not harness_unavailable.
    const rClaude = await c.createSession({ machine: 'laptop2', harness: 'claude', model: 'gpt-6.3-astra' });
    expect(rClaude.placement).toMatchObject({ machine: 'laptop2', harness: { target: 'claude', kind: 'claude-code' } });
    expect(asked.at(-1)).toMatchObject({ namedModel: 'gpt-6.3-astra:claude-code', target: 'claude' });

    // Without a harness: the default, Codex (the id's own name).
    const rDefault = await c.createSession({ machine: 'laptop2', model: 'gpt-6.3-astra' });
    expect(rDefault.placement).toMatchObject({ machine: 'laptop2', harness: { target: 'codex', kind: 'codex' } });

    await w.stop();
  });
});
