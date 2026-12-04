import { describe, expect, it } from 'vitest';
import { ClientResultFrame, SessionCreateAnswer, errors, type HarnessAdapter, type HarnessOpenArgs, type HarnessPlace, type ModuleManifest, type ObserveDeclaration, type PlacementMachine } from '@agents-io/protocol';
import { FakeHarness } from '@agents-io/testkit';
import { FEATURES, ModuleRegistry } from '@agents-io/kernel';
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

type Mode = 'started' | 'waiting' | 'fail';
const PANE = { mux: 'herdr', server: 'default', id: 'w1:p3' };

/** `box-a`, with herdr there or not (`herdr`), an executor that opens panes or an older one (`features`). */
function boxA(o: { features?: string[]; herdr?: 'ready' | 'not_running' | 'off'; mode?: Mode; kinds?: string[] } = {}) {
  const asked: Record<string, unknown>[] = [];
  const opened: { args: HarnessOpenArgs; pane: { label?: string } | undefined }[] = [];
  const mode = o.mode ?? 'started';
  // The executor's pane session as the host sees it: session.bound with the pane (read only), then the first turn's answer.
  const fake = new FakeHarness(async (t) => {
    const pane = opened.at(-1)?.pane;
    if (pane) {
      const observe: ObserveDeclaration = { input: 'none', answers: 'none', interrupt: 'none', fidelity: 'transcript', where: 'herdr w1:p3', pane: PANE, origin: 'pane', ...(mode === 'waiting' ? { starting: true, note: 'answer the screen in herdr w1:p3 first' } : { note: 'type in herdr w1:p3; input from here comes next' }) };
      t.emit({ t: 'session.bound', nativeId: 'uuid-on-box-a', observe });
    }
    const text = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
    t.emit({ t: 'text.snapshot', text: `echo: ${text}`, final: true }, { audience: 'answer' });
  });
  const machine: PlacementMachine = {
    name: 'box-a',
    self: false,
    hostname: 'box-a.example',
    state: 'ready',
    kinds: o.kinds ?? ['claude-code'],
    defaultCwd: '~',
    features: o.features ?? ['query', 'pane'],
    instances: (o.kinds ?? ['claude-code']).map((k) => ({ target: k === 'codex' ? 'cx' : 'claude', kind: k })),
    observed: [],
  };
  const module: ModuleManifest = {
    id: 'box',
    kind: 'feature',
    setup: () => ({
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
          placeOf: (key: string): HarnessPlace => ({ machine: m, machineId: 'm_aaaaaaaaaaaaaaaaaaaa', hostname: 'box-a.example', target, kind: machine.instances![0]!.kind, ...(x.cwdOf(key) !== undefined ? { cwd: x.cwdOf(key)! } : {}) }),
        }),
        query: async (_m: string, _op: 'place.check', args: Record<string, unknown>) => {
          asked.push(args);
          // As an executor answers it: the kinds it runs in panes first (Claude Code in step 1a), then its herdr.
          if (args.pane === true && args.kind !== 'claude-code') throw Object.assign(new Error(`${String(args.kind)} cannot run in a pane on this machine (pane.kinds: claude-code)`), { code: 'pane_unsupported', detail: { reason: 'kind', kind: args.kind } });
          if (args.pane === true && (o.herdr ?? 'ready') !== 'ready') throw Object.assign(new Error('herdr is not running on this machine'), { code: 'herdr_unavailable', detail: { reason: o.herdr, cwd: '~/src/app' } });
          return { cwd: '~/src/app', target: machine.instances![0]!.target, kind: machine.instances![0]!.kind, ...(args.pane === true ? { pane: { state: 'ready', server: 'default' } } : {}) };
        },
      },
    }),
  };
  return { module, asked, opened };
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
