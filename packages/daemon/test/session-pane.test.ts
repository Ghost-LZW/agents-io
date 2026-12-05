import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ClientResultFrame, SessionCreateAnswer, errors, type HarnessAdapter, type HarnessOpenArgs, type HarnessPlace, type KernelContext, type ModuleManifest, type ObserveDeclaration, type Origin, type PlacementMachine, type PlacementPane } from '@agents-io/protocol';
import { FakeHarness } from '@agents-io/testkit';
import { FEATURES, ModuleRegistry, placementColumn, whereLine } from '@agents-io/kernel';
import { builtinModules } from '../src/bundle.js';
import { paneColumn } from '../src/cli.js';
import { cli } from './cli-helpers.js';
import { daemon, until } from './helpers.js';

/*
 * A session created in a new herdr tab on another machine (feature `session.pane`, step 1a;
 * docs/design/session-placement §5.3, §5.4; INVARIANTS PL-9; docs/HOSTS.md §4.21): `pane: true`
 * asks that machine's executor for a tab when it can host one and runs headless with `paneSkipped`
 * when it cannot; `"required"` refuses then (`herdr_unavailable`, `pane_unsupported`); the answer
 * says how the start went (`paneStart`); the session is read only from here while it runs, with
 * the reason; a client that does not say `pane` gets none of the new fields. The machine here is a
 * module that provides `box-a` (as the executors module does) and answers as its executor would.
 */

const raw = () => ({
  harnesses: { cc: { use: 'claude-code', run: { model: 'sonnet' } }, cx: { use: 'codex' } },
  agents: { coder: { harness: 'cc' } },
  defaultAgent: 'coder',
  topicTitles: { enabled: false },
});

type Mode = 'started' | 'waiting' | 'fail' | 'input';
const PANE = { mux: 'herdr', server: 'default', id: 'w1:p3' };

/**
 * `box-a`, with herdr there or not (`herdr`), an executor that opens panes or an older one
 * (`features`), what its hello said of panes (`pane`, with its `pane.default`); `name: "local"`:
 * the host's own local executor child (pane-only instances, so no driven instance listed).
 */
function boxA(o: { features?: string[]; herdr?: 'ready' | 'not_running' | 'off'; mode?: Mode; kinds?: string[]; pane?: PlacementPane; name?: string; state?: 'ready' | 'away' } = {}) {
  const asked: Record<string, unknown>[] = [];
  let kernel: KernelContext | undefined;
  const opened: { args: HarnessOpenArgs; pane: { label?: string } | undefined }[] = [];
  const mode = o.mode ?? 'started';
  // The executor's pane session as the host sees it: session.bound with the pane (read only), then the first turn's answer.
  const fake = new FakeHarness(async (t) => {
    const pane = opened.at(-1)?.pane;
    if (pane) {
      const observe: ObserveDeclaration = { input: mode === 'input' ? 'pane' : 'none', answers: 'none', interrupt: 'none', fidelity: 'transcript', where: 'herdr w1:p3', pane: PANE, origin: 'pane', ...(mode === 'waiting' ? { starting: true, note: 'answer the screen in herdr w1:p3 first' } : { note: 'type in herdr w1:p3; input from here comes next' }) };
      t.emit({ t: 'session.bound', nativeId: 'uuid-on-box-a', observe });
    }
    const text = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
    t.emit({ t: 'text.snapshot', text: `echo: ${text}`, final: true }, { audience: 'answer' });
  });
  const local = o.name === 'local';
  const machine: PlacementMachine = {
    name: o.name ?? 'box-a',
    self: local,
    hostname: local ? 'this-host' : 'box-a.example',
    state: o.state ?? 'ready',
    kinds: local ? [] : (o.kinds ?? ['claude-code']),
    defaultCwd: '~',
    features: o.features ?? ['query', 'pane'],
    instances: local ? [] : (o.kinds ?? ['claude-code']).map((k) => ({ target: k === 'codex' ? 'cx' : 'claude', kind: k })),
    ...(o.pane ? { pane: o.pane } : {}),
    observed: [],
  };
  const module: ModuleManifest = {
    id: 'box',
    kind: 'feature',
    setup: (k) => ((kernel = k), {
      placement: {
        machines: () => [machine],
        adapterFor: (m: string, target: string, x: { cwdOf(key: string): string | undefined; paneOf?(key: string): { label?: string } | undefined }): HarnessAdapter => ({
          id: `@${m}/${target}`,
          probe: () => fake.probe(),
          open: async (args) => {
            const pane = x.paneOf?.(args.sessionKey);
            opened.push({ args, pane });
            if (pane && mode === 'fail') throw Object.assign(new Error("box-a: the new tab's shell never reached its prompt; the tab herdr w1:p3 stays open: close it when you have read it"), { code: 'pane_start_failed' });
            return fake.open(args);
          },
          placeOf: (key: string): HarnessPlace => ({ machine: m, machineId: 'm_aaaaaaaaaaaaaaaaaaaa', hostname: machine.hostname!, target, kind: machine.instances![0]?.kind ?? 'claude-code', ...(local ? { self: true } : {}), ...(x.cwdOf(key) !== undefined ? { cwd: x.cwdOf(key)! } : {}) }),
        }),
        query: async (_m: string, _op: 'place.check', args: Record<string, unknown>) => {
          asked.push(args);
          // As an executor answers it: the kinds it runs in panes first (Claude Code in step 1a), then its herdr.
          if (args.pane === true && args.kind !== 'claude-code') throw Object.assign(new Error(`${String(args.kind)} cannot run in a pane on this machine (pane.kinds: claude-code)`), { code: 'pane_unsupported', detail: { reason: 'kind', kind: args.kind } });
          if (args.pane === true && (o.herdr ?? 'ready') !== 'ready') throw Object.assign(new Error('herdr is not running on this machine'), { code: 'herdr_unavailable', detail: { reason: o.herdr, cwd: '~/src/app' } });
          const target = local ? String(args.target) : machine.instances![0]!.target;
          return { cwd: '~/src/app', target, kind: local ? String(args.kind) : machine.instances![0]!.kind, ...(args.pane === true ? { pane: { state: 'ready', server: 'default' } } : {}) };
        },
      },
    }),
  };
  return { module, asked, opened, machine, fake, kernel: () => kernel! };
}

async function frame(c: { exchange(f: Record<string, unknown>): Promise<ClientResultFrame> }, f: Record<string, unknown>): Promise<ClientResultFrame> {
  const r = await c.exchange(f);
  expect(errors(ClientResultFrame, { ...r, v: 1 })).toEqual([]);
  return r;
}

const hi = { content: [{ type: 'text' as const, text: 'hi' }] };

describe('session.create with pane', () => {
  it('pane: true where herdr runs: the executor is asked, the first open asks for the tab, the answer says started with the pane; placement has the pane and the model; read only from here with the reason #PL-9', async () => {
    const box = boxA();
    const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const c = await w.client();
    expect(await c.features()).toContain('session.pane');
    expect(FEATURES).toContain('session.pane');
    // A plugin reads the same list (KernelContext.features), to say a feature to its own clients only when it is here.
    expect(box.kernel().features()).toEqual(await c.features());
    const r = await frame(c, { type: 'session.create', opId: 'p-1', machine: 'box-a', cwd: '~/src/app', model: 'id:claude-fast-1', title: 'Fix the README', pane: true, input: hi });
    const a = r.value as SessionCreateAnswer;
    expect(errors(SessionCreateAnswer, a)).toEqual([]);
    expect(box.asked).toEqual([{ cwd: '~/src/app', target: 'claude', kind: 'claude-code', pane: true }]);
    expect(a).toMatchObject({ hosting: 'pane', paneStart: { state: 'started', pane: PANE } });
    expect(a).not.toHaveProperty('paneSkipped');
    expect(box.opened.map((x) => x.pane)).toEqual([{ label: 'Fix the README' }]);
    expect(a.placement).toMatchObject({ machine: 'box-a', pane: PANE, observed: false, model: 'claude-fast-1', modelSource: 'id' });
    await until(() => w.gw.hub.log.read(a.sessionKey, 0).some((e) => e.body.t === 'turn.completed'));
    const info = w.gw.sessions().find((s) => s.sessionKey === a.sessionKey)!;
    expect(info.caps).toMatchObject({ readOnly: true });
    expect(info).not.toHaveProperty('observed');
    // Typed input from here is refused with the reason, before it reaches the machine.
    const before = box.opened.length;
    const second = await c.input(a.sessionKey, 'more').catch((e: Error & { code?: string }) => e);
    expect(second).toMatchObject({ code: 'read_only: type in herdr w1:p3; input from here comes next' });
    expect(box.opened.length).toBe(before);
  });

  it('a startup screen answers waiting; a start that fails answers failed with pane_start_failed and keeps the session #PL-9', async () => {
    const waiting = boxA({ mode: 'waiting' });
    const w1 = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, waiting.module]) });
    const a = await (await w1.client()).createSession({ machine: 'box-a', pane: true, input: hi });
    expect(a).toMatchObject({ hosting: 'pane', paneStart: { state: 'waiting', pane: PANE } });
    const failing = boxA({ mode: 'fail' });
    const w2 = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, failing.module]) });
    const b = await (await w2.client()).createSession({ machine: 'box-a', pane: 'required', input: hi });
    expect(b).toMatchObject({ created: true, hosting: 'pane', paneStart: { state: 'failed', error: { code: 'pane_start_failed', message: expect.stringContaining('never reached its prompt') } } });
    expect(w2.gw.sessions().some((s) => s.sessionKey === b.sessionKey)).toBe(true);
    // Without a first message the tab opens with the first one.
    const c = await (await w1.client()).createSession({ machine: 'box-a', pane: true });
    expect(c).toMatchObject({ hosting: 'pane', paneStart: { state: 'pending' } });
  });

  it('"required" refuses what cannot host a pane, nothing created: herdr_unavailable with its reason, an older executor, a kind that cannot, this machine; true runs headless and says why; false and absent are headless, absent with no new field #PL-9', async () => {
    const herdr: { herdr: 'ready' | 'not_running' } = { herdr: 'not_running' };
    const down = boxA(herdr);
    const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, down.module]) });
    const c = await w.client();
    const count = () => w.gw.sessions().length;
    const n = count();
    const req = await frame(c, { type: 'session.create', opId: 'r-1', machine: 'box-a', pane: 'required', input: hi });
    expect(req).toMatchObject({ ok: false, error: { code: 'herdr_unavailable', message: expect.stringContaining('herdr is not running'), detail: { reason: 'not_running', machine: 'box-a' } } });
    expect((req as { error: { detail: Record<string, unknown> } }).error.detail).not.toHaveProperty('cwd');
    const local = await frame(c, { type: 'session.create', opId: 'r-2', pane: 'required' });
    expect(local).toMatchObject({ ok: false, error: { code: 'pane_unsupported', detail: { reason: 'local' } } });
    expect(count()).toBe(n);

    const soft = await c.createSession({ machine: 'box-a', pane: true, input: hi });
    expect(soft).toMatchObject({ hosting: 'headless', paneSkipped: { reason: 'not_running', message: 'box-a: herdr is not running on this machine; started headless' } });
    expect(soft).not.toHaveProperty('paneStart');
    // The directory the machine checked before its herdr is kept for the headless session.
    expect(soft.placement).toMatchObject({ machine: 'box-a', cwd: '~/src/app' });
    expect(down.opened.at(-1)!.pane).toBeUndefined();
    const off = await c.createSession({ machine: 'box-a', pane: false });
    expect(off).toMatchObject({ hosting: 'headless' });
    expect(off).not.toHaveProperty('paneSkipped');
    const plain = await c.createSession({ machine: 'box-a' });
    for (const k of ['hosting', 'paneStart', 'paneSkipped']) expect(plain).not.toHaveProperty(k);
    // Only a create that asked for a pane asks the machine's herdr.
    expect(down.asked.filter((q) => q.pane === true)).toHaveLength(2);
    // herdr not running is not kept against the opId: the same create, retried once herdr runs, opens its tab.
    herdr.herdr = 'ready';
    expect(await frame(c, { type: 'session.create', opId: 'r-1', machine: 'box-a', pane: 'required', input: hi })).toMatchObject({ ok: true, value: { created: true, hosting: 'pane', paneStart: { state: 'started' } } });

    const old = boxA({ features: ['query'] });
    const w2 = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, old.module]) });
    const c2 = await w2.client();
    expect(await frame(c2, { type: 'session.create', opId: 'o-1', machine: 'box-a', pane: 'required' })).toMatchObject({ ok: false, error: { code: 'pane_unsupported', detail: { reason: 'executor_too_old' } } });
    expect(old.asked.some((q) => 'pane' in q)).toBe(false);
    expect(await c2.createSession({ machine: 'box-a', pane: true })).toMatchObject({ hosting: 'headless', paneSkipped: { reason: 'executor_too_old' } });

    const codex = boxA({ kinds: ['codex'] });
    const w3 = await daemon({ raw: { ...raw(), agents: { coder: { harness: 'cx' } } }, moduleRegistry: new ModuleRegistry([...builtinModules.modules, codex.module]) });
    expect(await frame(await w3.client(), { type: 'session.create', opId: 'k-1', machine: 'box-a', pane: 'required' })).toMatchObject({ ok: false, error: { code: 'pane_unsupported', detail: { reason: 'kind', kind: 'codex' } } });
  });

  it('aio new --pane prints where the tab is and follows the first turn; --pane-required exits 65 with the code first; a failed start 70 after the key; --pane with herdr down says headless and why; two of the flags are a usage error #PL-9', async () => {
    const box = boxA();
    const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const sock = ['--socket', w.config.socketPath];
    const ok = await cli(['new', ...sock, '--on', 'box-a', '--model', 'id:claude-fast-1', '--pane', 'hi']);
    expect(ok.code, ok.err).toBe(0);
    const [first, ...rest] = ok.out.trim().split('\n');
    expect(first).toMatch(/^s:coder:[a-z2-7]{12} {2}box-a:~\/src\/app claude-code claude-fast-1 {2}in herdr w1:p3 \(new tab\)$/);
    expect(rest).toContain('echo: hi');
    expect((await cli(['new', ...sock, '--on', 'box-a', '--pane', '--headless', 'x'])).code).toBe(2);

    const down = boxA({ herdr: 'not_running' });
    const w2 = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, down.module]) });
    const sock2 = ['--socket', w2.config.socketPath];
    const req = await cli(['new', ...sock2, '--on', 'box-a', '--pane-required', 'x']);
    expect(req.code).toBe(65);
    expect(req.err).toMatch(/^herdr_unavailable: box-a: herdr is not running/);
    const soft = await cli(['new', ...sock2, '--on', 'box-a', '--pane', '--detach', 'x']);
    expect(soft.code, soft.err).toBe(0);
    expect(soft.out).toMatch(/ {2}headless \(box-a: herdr is not running on this machine\)\n$/);

    const failing = boxA({ mode: 'fail' });
    const w3 = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, failing.module]) });
    const failed = await cli(['new', '--socket', w3.config.socketPath, '--on', 'box-a', '--pane', 'x']);
    expect(failed.code).toBe(70);
    expect(failed.out).toMatch(/^s:coder:[a-z2-7]{12} /);
    expect(failed.err).toMatch(/^pane_start_failed: .*never reached its prompt/);
  });

  it('the placement line of aio new for each answer #PL-9', () => {
    expect(paneColumn({ hosting: 'pane', paneStart: { state: 'started', pane: PANE } })).toBe('  in herdr w1:p3 (new tab)');
    expect(paneColumn({ hosting: 'pane', paneStart: { state: 'started', pane: { ...PANE, server: 'work' } } })).toBe('  in herdr work w1:p3 (new tab)');
    expect(paneColumn({ hosting: 'pane', paneStart: { state: 'pending' } })).toBe('  in a new herdr tab with the first message');
    expect(paneColumn({ hosting: 'headless', paneSkipped: { reason: 'not_running', message: 'herdr is not running on box-c; started headless' } })).toBe('  headless (herdr is not running on box-c)');
    expect(paneColumn({})).toBe('');
  });
});

const OWNER: Origin = { kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'device_only', via: 'test', adapter: 'test' };
const DISPLAY: Origin = { kind: 'human', principal: { id: 'external:display', labels: ['external'] }, evidence: 'device_only', via: 'display', adapter: 'display' };
const READY: PlacementPane = { mux: 'herdr', state: 'ready', servers: ['default'], default: 'headless', kinds: ['claude-code'] };

describe('session.pane: who types into a pane-hosted session from a client', () => {
  it('the principal that created it (a display\'s plugin) types into it; another principal is terminal_owner_only; a turn typed in the terminal does not take that away, another principal\'s turn does; the owner always may #PL-9', async () => {
    const box = boxA({ mode: 'input' });
    const raw2 = { ...raw(), agents: { coder: { harness: 'cc', sessionParams: { cwdRoots: ['work'], envKeys: [], machines: ['box-a'], panes: true } } } };
    const w = await daemon({ raw: raw2, moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const peer = (id: string): Origin => ({ kind: 'peer', principal: { id, labels: ['external'] }, evidence: 'device_only', via: 'display', adapter: 'display' });
    const send = (key: string, id: string, who: string) => box.kernel().lanes.input(key, { inputId: id, origin: peer(who), content: [{ type: 'text', text: id }], replyRoute: { channel: 'local', account: 'local', conversationId: key } });
    const turns = (key: string) => w.gw.hub.log.read(key, 0).filter((e) => e.body.t === 'turn.completed').length;
    const c = await box.kernel().sessions.create({ opId: 'c-1', sessionKey: 'display:p', machine: 'box-a', pane: true }, peer('external:display'));
    expect(c).toMatchObject({ ok: true, value: { hosting: 'pane' } });
    await box.kernel().lanes.open('display:p', 'coder');
    expect(await send('display:p', 'first', 'external:display')).toMatchObject({ ok: true });
    await until(() => turns('display:p') >= 1);
    // Now it is bound with input "pane": its creator types into it, nobody else.
    expect(await send('display:p', 'second', 'external:display')).toMatchObject({ ok: true });
    await until(() => turns('display:p') >= 2);
    expect(await send('display:p', 'intruder', 'external:other')).toMatchObject({ ok: false, reason: 'terminal_owner_only' });
    // A turn typed in the terminal (no owner) does not take it away.
    w.gw.hub.append('display:p', { ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', visibility: 'participants', body: { t: 'turn.started', turnId: 'o:native-1', inputIds: [], initiator: 'foreign' } } as never);
    expect(await send('display:p', 'third', 'external:display')).toMatchObject({ ok: true });
    await until(() => turns('display:p') >= 3);
    // The owner may; after the owner's turn the creator no longer holds it.
    await (await w.client()).input('display:p', 'the owner');
    await until(() => turns('display:p') >= 4);
    expect(await send('display:p', 'fourth', 'external:display')).toMatchObject({ ok: false, reason: 'terminal_owner_only' });
  });
});

describe('session.pane step 1b: placement, the default, the grant, local, chat', () => {
  it('placement says hosting and the pane; aio sessions shows "· pane herdr w1:p3", /status "in herdr w1:p3 (started by agents-io)"; a headless one says headless; running follows the tab\'s agent #PL-9 #SI-7', async () => {
    const box = boxA();
    const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const c = await w.client();
    const a = await c.createSession({ machine: 'box-a', model: 'id:claude-fast-1', pane: true, input: hi });
    await until(() => w.gw.hub.log.read(a.sessionKey, 0).some((e) => e.body.t === 'turn.completed'));
    const p = w.gw.sessions().find((s) => s.sessionKey === a.sessionKey)!.placement!;
    expect(p).toMatchObject({ machine: 'box-a', hosting: 'pane', pane: PANE, observed: false });
    // Feature `session.running` (SI-7): the lane that drives the tab holds its harness.
    expect(p.running).toBe(true);
    expect(placementColumn(p)).toBe('box-a:~/src/app claude-code claude-fast-1 · pane herdr w1:p3');
    expect(whereLine(p)).toMatch(/^Where: box-a ~\/src\/app · claude-code \(claude\).* · in herdr w1:p3 \(started by agents-io\)$/);
    const listed = await cli(['sessions', '--socket', w.config.socketPath]);
    expect(listed.out.split('\n').find((l) => l.startsWith(a.sessionKey))).toContain('· pane herdr w1:p3');
    // Before its tab opened: in a pane, none said (PL-1).
    const pending = await c.createSession({ machine: 'box-a', pane: true });
    expect(w.gw.placement(pending.sessionKey)).toMatchObject({ hosting: 'pane' });
    expect(w.gw.placement(pending.sessionKey)).not.toHaveProperty('pane');
    expect(placementColumn(w.gw.placement(pending.sessionKey)!)).toMatch(/ · pane \(not running\)$/);
    expect(whereLine(w.gw.placement(pending.sessionKey)!)).toMatch(/ · in a herdr tab \(not running\)$/);
    // Its terminal UI exited (the binding ended by itself): the pane it had is no longer said; herdr may give its id to another tab.
    box.fake.sessions.find((s) => s.args.sessionKey === a.sessionKey)!.queue.close();
    await until(() => w.gw.placement(a.sessionKey)!.pane === undefined);
    // SI-7: its agent exited, so no process holds it; the pane column already says so, so no second "(not running)".
    expect(w.gw.placement(a.sessionKey)!.running).toBe(false);
    expect(placementColumn(w.gw.placement(a.sessionKey)!)).toBe('box-a:~/src/app claude-code claude-fast-1 · pane (not running)');
    const plain = await c.createSession({ machine: 'box-a' });
    expect(w.gw.placement(plain.sessionKey)).toMatchObject({ hosting: 'headless' });
    expect(placementColumn(w.gw.placement(plain.sessionKey)!)).not.toContain('pane');
  });

  it('pane.default: a client that declares session.pane and names the machine gets that machine\'s default (pane: a tab; headless: headless, the answer says so); one that does not declare it, or names no machine, gets headless and none of the new fields; a default never fails a create #PL-9', async () => {
    const box = boxA({ pane: { ...READY, default: 'pane' } });
    const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const c = await w.client();
    const machines = (await frame(c, { type: 'machines' })).value as { machines: PlacementMachine[] };
    expect(machines.machines.find((m) => m.name === 'box-a')!.pane).toEqual({ ...READY, default: 'pane' });
    const d = (await frame(c, { type: 'session.create', opId: 'd-1', machine: 'box-a', declares: ['session.pane'], input: hi })).value as SessionCreateAnswer;
    expect(d).toMatchObject({ hosting: 'pane', paneStart: { state: 'started', pane: PANE } });
    expect(box.opened.at(-1)!.pane).toEqual({ label: 'coder' });
    // Not declared: headless, no new field, herdr not asked.
    const asked = box.asked.filter((q) => q.pane === true).length;
    const opens = box.opened.length;
    const n = (await frame(c, { type: 'session.create', opId: 'd-2', machine: 'box-a', input: hi })).value as SessionCreateAnswer;
    for (const k of ['hosting', 'paneStart', 'paneSkipped']) expect(n).not.toHaveProperty(k);
    await until(() => box.opened.length > opens);
    expect(box.opened.at(-1)!.pane).toBeUndefined();
    // No machine named: the agent's place, headless, no new field.
    const none = (await frame(c, { type: 'session.create', opId: 'd-3', declares: ['session.pane'] })).value as SessionCreateAnswer;
    for (const k of ['hosting', 'paneStart', 'paneSkipped']) expect(none).not.toHaveProperty(k);
    // --headless wins over the default.
    expect((await frame(c, { type: 'session.create', opId: 'd-4', machine: 'box-a', declares: ['session.pane'], pane: false })).value).toMatchObject({ hosting: 'headless' });
    expect(box.asked.filter((q) => q.pane === true).length).toBe(asked);
    // aio new declares it: no flag on such a machine opens a tab.
    const cliNew = await cli(['new', '--socket', w.config.socketPath, '--on', 'box-a', 'hi']);
    expect(cliNew.code, cliNew.err).toBe(0);
    expect(cliNew.out.split('\n')[0]).toMatch(/ {2}in herdr w1:p3 \(new tab\)$/);

    // The default pane where herdr is down: headless and why, never a refusal.
    const down = boxA({ herdr: 'not_running', pane: { ...READY, state: 'not_running', default: 'pane' } });
    const w2 = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, down.module]) });
    const c2 = await w2.client();
    expect((await frame(c2, { type: 'session.create', opId: 'x-1', machine: 'box-a', declares: ['session.pane'] })).value).toMatchObject({ created: true, hosting: 'headless', paneSkipped: { reason: 'not_running' } });
    const quiet = await cli(['new', '--socket', w2.config.socketPath, '--on', 'box-a', '--detach', 'x']);
    expect(quiet.out.split('\n')[0]).toMatch(/ {2}headless \(box-a: herdr is not running on this machine\)$/);

    // The built-in default (headless): the declared client hears headless, nothing skipped, herdr not asked.
    const plain = boxA({ pane: READY });
    const w3 = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, plain.module]) });
    const h = (await frame(await w3.client(), { type: 'session.create', opId: 'h-1', machine: 'box-a', declares: ['session.pane'] })).value as SessionCreateAnswer;
    expect(h.hosting).toBe('headless');
    expect(h).not.toHaveProperty('paneSkipped');
    expect(plain.asked.some((q) => q.pane === true)).toBe(false);
    const q = await cli(['new', '--socket', w3.config.socketPath, '--on', 'box-a', '--detach', 'x']);
    expect(q.out.split('\n')[0]).not.toMatch(/headless/);
   }, 30_000);

  it('a caller that is not the owner: with sessionParams.panes a pane (a host connection, a display\'s plugin through KernelContext.sessions.create); without it pane: true is headless with paneSkipped not_allowed and "required" is launch_not_allowed #PL-9', async () => {
    const grant = (panes?: boolean) => ({ ...raw(), agents: { coder: { harness: 'cc', sessionParams: { cwdRoots: ['work'], envKeys: [], machines: ['box-a'], ...(panes !== undefined ? { panes } : {}) } } } });
    const no = boxA();
    const w = await daemon({ raw: grant(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, no.module]) });
    const h = await w.host();
    const soft = (await frame(h, { type: 'session.create', opId: 'n-1', machine: 'box-a', pane: true, input: hi })).value as SessionCreateAnswer;
    expect(soft).toMatchObject({ hosting: 'headless', paneSkipped: { reason: 'not_allowed', message: expect.stringContaining('sessionParams.panes') } });
    expect(no.opened.at(-1)?.pane).toBeUndefined();
    expect((await frame(h, { type: 'session.create', opId: 'n-2', machine: 'box-a', pane: 'required' })).error).toMatchObject({ code: 'launch_not_allowed', detail: { fields: ['pane'], reason: 'not_allowed' } });
    expect(await no.kernel().sessions.create({ opId: 'n-3', machine: 'box-a', pane: true }, DISPLAY)).toMatchObject({ ok: true, value: { hosting: 'headless', paneSkipped: { reason: 'not_allowed' } } });
    expect(no.asked.some((q) => q.pane === true)).toBe(false);

    const yes = boxA();
    const w2 = await daemon({ raw: grant(true), moduleRegistry: new ModuleRegistry([...builtinModules.modules, yes.module]) });
    const h2 = await w2.host();
    expect((await frame(h2, { type: 'session.create', opId: 'y-1', machine: 'box-a', pane: 'required', input: hi })).value).toMatchObject({ hosting: 'pane', paneStart: { state: 'started', pane: PANE } });
    const k = await yes.kernel().sessions.create({ opId: 'y-2', sessionKey: 'display:x', machine: 'box-a', pane: true, input: hi }, DISPLAY);
    expect(k).toMatchObject({ ok: true, value: { sessionKey: 'display:x', hosting: 'pane', paneStart: { state: 'started' } } });
    expect(yes.opened.filter((x) => x.pane)).toHaveLength(2);
    // The owner needs no grant.
    expect(await yes.kernel().sessions.create({ opId: 'y-3', machine: 'box-a', pane: true }, OWNER)).toMatchObject({ ok: true, value: { hosting: 'pane' } });
    // With a directory too (a display's New agent sends one): the session's pinned launch runs on the placed instance (`@box-a/claude`), not only on a configured one.
    const d = await yes.kernel().sessions.create({ opId: 'y-4', sessionKey: 'display:y', machine: 'box-a', cwd: '~/src/app', pane: true, input: hi }, DISPLAY);
    expect(d).toMatchObject({ ok: true, value: { sessionKey: 'display:y', hosting: 'pane', paneStart: { state: 'started' } } });
  });

  it('local: a create on this machine in a tab goes to the local executor child\'s pane-only instance of the same name (@local/cc), checked there in the directory a lane would open in; without the child "required" is pane_unsupported local and true runs in this process; the same create works from local and from another machine #PL-9', async () => {
    const child = boxA({ name: 'local', pane: READY });
    const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, child.module]) });
    const c = await w.client();
    expect(w.gw.machines()[0]).toMatchObject({ name: 'local', self: true, pane: READY });
    const a = await c.createSession({ pane: true, title: 'Here', input: hi });
    expect(a).toMatchObject({ hosting: 'pane', paneStart: { state: 'started', pane: PANE } });
    expect(child.asked).toEqual([{ cwd: join(w.dir, 'work'), target: 'cc', kind: 'claude-code', pane: true }]);
    expect(child.opened.at(-1)!.pane).toEqual({ label: 'Here' });
    expect(child.opened.at(-1)!.args.cwd).toBe(join(w.dir, 'work'));
    await until(() => w.gw.hub.log.read(a.sessionKey, 0).some((e) => e.body.t === 'turn.completed'));
    const p = w.gw.placement(a.sessionKey)!;
    expect(p).toMatchObject({ machine: 'local', self: true, hosting: 'pane', pane: PANE, harness: { instance: '@local/cc', target: 'cc', kind: 'claude-code' } });
    expect(w.gw.hub.log.read(a.sessionKey, 0).find((e) => e.body.t === 'turn.started')!.body).toMatchObject({ run: { harness: '@local/cc' } });
    // Read only from here, as on any machine.
    await expect(c.input(a.sessionKey, 'more')).rejects.toMatchObject({ code: 'read_only: type in herdr w1:p3; input from here comes next' });
    // A display's plugin (not the owner) with the grant, naming a directory in its roots: the pinned launch runs on @local/cc too.
    const gc = boxA({ name: 'local', pane: READY });
    const g = await daemon({ raw: { ...raw(), agents: { coder: { harness: 'cc', sessionParams: { cwdRoots: ['work'], envKeys: [], machines: ['local'], panes: true } } } }, moduleRegistry: new ModuleRegistry([...builtinModules.modules, gc.module]) });
    const dir = join(g.dir, 'work');
    const r = await gc.kernel().sessions.create({ opId: 'l-1', sessionKey: 'display:here', machine: 'local', cwd: dir, pane: true }, DISPLAY);
    expect(r).toMatchObject({ ok: true, value: { sessionKey: 'display:here', hosting: 'pane' } });
    // Its first message as the plugin sends it: open the lane, then the input (the tab opens with it).
    await gc.kernel().lanes.open('display:here', 'coder');
    await (await g.client()).input('display:here', 'hello');
    await until(() => gc.opened.some((x) => x.pane));
    expect(g.gw.placement('display:here')).toMatchObject({ machine: 'local', hosting: 'pane', harness: { instance: '@local/cc' } });
    // A headless create on local stays in this process.
    const headless = await c.createSession({ machine: 'local', input: hi });
    expect(w.gw.placement(headless.sessionKey)).toMatchObject({ machine: 'local', hosting: 'headless', harness: { instance: 'cc' } });
    // The same create from a chat.
    const alice = { channelUserId: 'alice', evidence: 'platform_signed' as const };
    await w.chat.inject({ sender: alice, text: 'hi' });
    const replies = () => w.chat.sent.map((x) => x.edits.at(-1)?.text ?? x.msg.text ?? '');
    const before = w.chat.sent.length;
    await w.chat.inject({ sender: alice, text: '/new --on local --pane Fix it' });
    expect(await until(() => replies().slice(before).find((t) => t.startsWith('New topic')))).toMatch(/It runs on local in ~?.* · claude-code · in a new herdr tab on local with your next message/);

    // No child: "required" refused, true runs here and says why.
    const w2 = await daemon({ raw: raw() });
    const c2 = await w2.client();
    expect(await frame(c2, { type: 'session.create', opId: 'l-1', pane: 'required' })).toMatchObject({ ok: false, error: { code: 'pane_unsupported', detail: { reason: 'local' }, message: expect.stringContaining('local executor') } });
    const soft = await c2.createSession({ pane: true });
    expect(soft).toMatchObject({ hosting: 'headless', paneSkipped: { reason: 'local' } });
    expect(w2.gw.placement(soft.sessionKey)).toMatchObject({ machine: 'local', hosting: 'headless', harness: { instance: 'cc' } });
    // The child there, herdr not: headless here, and why.
    const down = boxA({ name: 'local', herdr: 'not_running', pane: { ...READY, state: 'not_running' } });
    const w3 = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, down.module]) });
    const s3 = await (await w3.client()).createSession({ pane: true });
    expect(s3).toMatchObject({ hosting: 'headless', paneSkipped: { reason: 'not_running' } });
    expect(w3.gw.placement(s3.sessionKey)).toMatchObject({ harness: { instance: 'cc' } });
  });

  it('chat: /new --on box-a --pane opens the topic\'s session in a new tab with the next message, said in the reply; /status names the tab; --on lists "pane: herdr"; two pane flags are refused #PL-9', async () => {
    const box = boxA({ pane: READY });
    const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const alice = { channelUserId: 'alice', evidence: 'platform_signed' as const };
    const replies = () => w.chat.sent.map((x) => x.edits.at(-1)?.text ?? x.msg.text ?? '');
    const say = async (text: string, pick: (t: string) => boolean) => {
      const before = w.chat.sent.length;
      await w.chat.inject({ sender: alice, text });
      return until(() => replies().slice(before).find(pick));
    };
    await w.chat.inject({ sender: alice, text: 'hi' });
    await until(() => w.gw.sessions().some((x) => x.state === 'idle' && x.head > 0));
    expect((await say('/new --on', (t) => t.startsWith('Machines:'))).split('\n').find((l) => l.startsWith('- box-a'))).toMatch(/ · pane: herdr$/);
    expect(await say('/new --on box-a --pane --headless x', (t) => t.startsWith('Give one'))).toBe('Give one of --pane, --pane-required, --headless.');
    const reply = await say('/new --on box-a --pane Fix it', (t) => t.startsWith('New topic'));
    expect(reply).toBe('New topic: Fix it. It runs on box-a in ~/src/app · claude-code · in a new herdr tab on box-a with your next message (read only from here: type in that tab). Your next message starts it; /topics lists the earlier ones.');
    const t = w.gw.topics.list({ conversation: 'fake:default:c1' }).find((x) => x.state === 'current')!;
    await w.chat.inject({ sender: alice, text: 'hello' });
    await until(() => w.gw.hub.log.read(t.sessionKey, 0).some((e) => e.body.t === 'turn.completed'));
    // The tab's label is the topic's title.
    expect(box.opened.at(-1)!.pane).toEqual({ label: 'Fix it' });
    expect(w.gw.placement(t.sessionKey)).toMatchObject({ hosting: 'pane', pane: PANE });
    expect(await say('/status', (x) => x.includes('Where:'))).toContain('· in herdr w1:p3 (started by agents-io)');
    // herdr down: the reply says headless and why.
    const down = boxA({ herdr: 'not_running', pane: { ...READY, state: 'not_running' } });
    const w2 = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, down.module]) });
    await w2.chat.inject({ sender: alice, text: 'hi' });
    await until(() => w2.gw.sessions().some((x) => x.state === 'idle' && x.head > 0));
    const before = w2.chat.sent.length;
    await w2.chat.inject({ sender: alice, text: '/new --on box-a --pane Later' });
    const r2 = await until(() => w2.chat.sent.slice(before).map((x) => x.edits.at(-1)?.text ?? x.msg.text ?? '').find((x) => x.startsWith('New topic')));
    expect(r2).toContain('· headless (box-a: herdr is not running on this machine)');
  });
});
