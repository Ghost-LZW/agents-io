import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ClientResultFrame, SessionCreateAnswer, errors, type Decision, type ExecPaneLabel, type HarnessAdapter, type HarnessEvent, type HarnessOpenArgs, type HarnessPlace, type HarnessSession, type KernelContext, type ModuleManifest, type ObserveDeclaration, type Origin, type PaneStartupPolicy, type PlacementMachine, type PlacementPane } from '@agents-io/protocol';
import { FakeChannel, FakeHarness, type FakeTurnScript } from '@agents-io/testkit';
import { clientKeyOrigin, FEATURES, ModuleRegistry, placementColumn, whereLine } from '@agents-io/kernel';
import { builtinModules } from '../src/bundle.js';
import { paneColumn } from '../src/cli.js';
import { cli } from './cli-helpers.js';
import { daemon, tmp, until } from './helpers.js';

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
function boxA(
  o: {
    features?: string[];
    herdr?: 'ready' | 'not_running' | 'off' | 'no_workspace';
    mode?: Mode;
    kinds?: string[];
    pane?: PlacementPane;
    paneCaps?: ObserveDeclaration['paneCaps'];
    attachments?: string[];
    name?: string;
    state?: 'ready' | 'away';
    models?: Array<{ name: string; harness: string; ready?: boolean; model?: string; process?: 'same' | 'differs' }>;
    closeError?: Error;
    /** Refusals answered first, one per close asked, before `closeError` / the answer. */
    closeErrors?: Error[];
    onClose?: () => Promise<void>;
    closeValue?: Record<string, unknown>;
    pendingFirst?: boolean;
    managed?: boolean;
    onBrief?: FakeTurnScript;
    /** The executor's `applyRun` (feature `run.apply`): absent = answers `applied`; `off` = an older executor (no such command); an Error = refuses. */
    applyRun?: 'off' | 'deferred' | Error;
  } = {},
) {
  const asked: Record<string, unknown>[] = [];
  const labels: Array<Omit<ExecPaneLabel, 't' | 'bid'> & { machine: string; key: string; instance: string }> = [];
  const closed: Array<{ machine: string; sessionKey: string; instance: string; opts: unknown }> = [];
  const applied: Array<{ machine: string; sessionKey: string; instance: string; run: unknown }> = [];
  let kernel: KernelContext | undefined;
  const opened: { args: HarnessOpenArgs; pane: { label?: string } | undefined }[] = [];
  const mode = o.mode ?? 'started';
  let turnCount = 0;
  // The executor's pane session as the host sees it: session.bound with the pane (read only), then the first turn's answer.
  const fake = new FakeHarness(async (t) => {
    turnCount += 1;
    const pane = opened.at(-1)?.pane;
    if (pane) {
      const observe: ObserveDeclaration = {
        input: mode === 'input' ? 'pane' : 'none',
        answers: 'none',
        interrupt: 'none',
        fidelity: 'transcript',
        where: 'herdr w1:p3',
        pane: PANE,
        origin: 'pane',
        ...(o.managed && pane.label === undefined ? { labelId: 'owned-tab' } : {}),
        ...(o.paneCaps ? { paneCaps: o.paneCaps } : {}),
        ...(o.attachments ? { attachments: o.attachments } : {}),
        ...(mode === 'waiting' ? { starting: true, note: 'answer the screen in herdr w1:p3 first' } : { note: 'type in herdr w1:p3; input from here comes next' }),
      };
      if (o.pendingFirst && turnCount === 1) {
        t.emit({ t: 'session.bound', nativeId: 'pending:launch-1', observe: { ...observe, input: 'none', starting: true } });
        t.emit({ t: 'session.bound', nativeId: 'uuid-on-box-a', observe });
      } else {
        t.emit({ t: 'session.bound', nativeId: 'uuid-on-box-a', observe });
      }
    }
    const text = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
    if (text.startsWith('You continue the work of session')) await o.onBrief?.(t);
    if (t.inputs.some((i) => i.channelContext.nativeCommand === true)) {
      await new Promise((r) => setTimeout(r, 20));
      t.emit({ t: 'notice', code: 'compacting', message: 'context compacted' });
      return;
    }
    if (text.includes('trigger-question')) {
      const reqId = `q-${turnCount}`;
      t.emit({
        t: 'request.opened',
        requestId: reqId,
        kind: 'question',
        title: 'Need helper input',
        questions: [{ id: 'q1', text: 'Answer?', options: [{ label: 'yes' }] }],
        risk: {},
        allowedDecisions: ['answer', 'deny'],
        allowAlways: false,
        defaultDeny: true,
      });
      const d = await t.waitDecision(reqId);
      t.emit({ t: 'text.snapshot', text: `got ${d.kind}`, final: true }, { audience: 'answer' });
      return;
    }
    t.emit({ t: 'text.snapshot', text: `echo: ${text}`, final: true }, { audience: 'answer' });
  });
  const local = o.name === 'local';
  const supportedPaneKinds = new Set(o.pane?.kinds ?? ['claude-code']);
  const machine: PlacementMachine = {
    name: o.name ?? 'box-a',
    self: local,
    hostname: local ? 'this-host' : 'box-a.example',
    state: o.state ?? 'ready',
    kinds: local ? [] : (o.kinds ?? ['claude-code']),
    defaultCwd: '~',
    features: o.features ?? ['query', 'pane', ...(o.models ? ['models'] : [])],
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
        paneLabel: (machine: string, key: string, instance: string, change: Omit<ExecPaneLabel, 't' | 'bid'>) =>
          labels.push({ machine, key, instance, ...change }),
        adapterFor: (m: string, target: string, x: { cwdOf(key: string): string | undefined; paneOf?(key: string): { label?: string } | undefined }): HarnessAdapter => ({
          id: `@${m}/${target}`,
          probe: () => fake.probe(),
          open: async (args) => {
            const pane = x.paneOf?.(args.sessionKey);
            opened.push({ args, pane });
            if (pane && mode === 'fail') throw Object.assign(new Error("box-a: the new tab's shell never reached its prompt; the tab herdr w1:p3 stays open: close it when you have read it"), { code: 'pane_start_failed' });
            return fake.open(args);
          },
          placeOf: (key: string): HarnessPlace => ({ machine: m, machineId: 'm_aaaaaaaaaaaaaaaaaaaa', hostname: machine.hostname!, target, kind: machine.instances!.find((instance) => instance.target === target)?.kind ?? 'claude-code', ...(local ? { self: true } : {}), ...(x.cwdOf(key) !== undefined ? { cwd: x.cwdOf(key)! } : {}) }),
        }),
        query: async (_m: string, op: string, args: Record<string, unknown>) => {
          if (op === 'models.list') {
            return {
              source: { state: 'ok' },
              models: (o.models ?? []).map((m) => ({ name: m.name, harness: m.harness, ready: m.ready ?? true, ...(m.model ? { model: m.model } : {}) })),
            };
          }
          asked.push(args);
          // As an executor answers it: the kinds it runs in panes first (Claude Code in step 1a), then its herdr.
          if (args.pane === true && !supportedPaneKinds.has(String(args.kind))) throw Object.assign(new Error(`${String(args.kind)} cannot run in a pane on this machine (pane.kinds: ${[...supportedPaneKinds].join(', ')})`), { code: 'pane_unsupported', detail: { reason: 'kind', kind: args.kind } });
          if (args.pane === true && (o.herdr ?? 'ready') !== 'ready') throw Object.assign(new Error(o.herdr === 'no_workspace' ? 'herdr has no workspace on this machine' : 'herdr is not running on this machine'), { code: 'herdr_unavailable', detail: { reason: o.herdr, cwd: '~/src/app' } });
          const selected = machine.instances?.find((instance) => instance.target === args.target) ?? machine.instances?.[0];
          const target = local ? String(args.target) : selected!.target;
          const matchedModel = typeof args.namedModel === 'string' ? o.models?.find((m) => m.name === args.namedModel) : undefined;
          return {
            cwd: '~/src/app',
            target,
            kind: local ? String(args.kind) : selected!.kind,
            ...(args.pane === true ? { pane: { state: 'ready', server: 'default' } } : {}),
            ...(matchedModel ? { model: { name: matchedModel.name, harness: matchedModel.harness, ready: matchedModel.ready ?? true }, process: matchedModel.process ?? 'same' } : {}),
          };
        },
        ...(o.applyRun === 'off'
          ? {}
          : {
              applyRun: async (mName: string, sessionKey: string, instance: string, run: unknown) => {
                applied.push({ machine: mName, sessionKey, instance, run });
                if (o.applyRun instanceof Error) throw o.applyRun;
                return { state: o.applyRun === 'deferred' ? 'deferred' : 'applied' };
              },
            }),
        paneClose: async (mName: string, sessionKey: string, instance: string, opts: unknown) => {
          closed.push({ machine: mName, sessionKey, instance, opts });
          await o.onClose?.();
          const first = o.closeErrors?.shift();
          if (first) throw first;
          if (o.closeError) throw o.closeError;
          return { state: 'closed', pane: PANE.id, server: PANE.server, ...o.closeValue };
        },
      },
    }),
  };
  return { module, asked, labels, closed, applied, opened, machine, fake, kernel: () => kernel! };
}

async function frame(c: { exchange(f: Record<string, unknown>): Promise<ClientResultFrame> }, f: Record<string, unknown>): Promise<ClientResultFrame> {
  const r = await c.exchange(f);
  expect(errors(ClientResultFrame, { ...r, v: 1 })).toEqual([]);
  return r;
}

const hi = { content: [{ type: 'text' as const, text: 'hi' }] };

describe('session.create with pane', () => {
  it('negotiates the pane server selector before CLI creation #PL-9', async () => {
    const box = boxA();
    const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const r = await cli(['new', '--socket', w.config.socketPath, '--on', 'box-a', '--pane-required', '--pane-server', 'review']);
    expect(r.code, r.err).toBe(0);
    expect(box.asked.at(-1)).toMatchObject({ server: 'review' });
  });

  it('checks and opens on the configured local agent server while headless makes no pane query #PL-9', async () => {
    const child = boxA({ name: 'local', pane: READY });
    const config = { ...raw(), agents: { coder: { harness: 'cc', paneServer: 'build' } } };
    const w = await daemon({ raw: config, moduleRegistry: new ModuleRegistry([...builtinModules.modules, child.module]) });
    const c = await w.client();
    await c.createSession({ pane: false, paneServer: 'other' });
    expect(child.asked).toHaveLength(0);
    await c.createSession({ pane: 'required', input: hi });
    expect(child.asked.at(-1)).toMatchObject({ pane: true, server: 'build' });
    expect(child.opened.at(-1)?.pane).toMatchObject({ server: 'build' });
  });

  it('routes the authenticated launcher through check and open, retaining overrides across retries #PL-9', async () => {
    const box = boxA({ pane: { ...READY, default: 'pane' } });
    const config = { ...raw(), agents: { coder: { harness: 'cc', sessionParams: { cwdRoots: ['work'], envKeys: [], machines: ['box-a'], panes: true } } } };
    const w = await daemon({ raw: config, moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    w.gw.clientKeys.issue('muster', { scopes: ['sessions:create', 'sessions:read'] });
    const launcher = clientKeyOrigin('muster');
    const req = { opId: 'route-1', machine: 'box-a', input: hi, declares: ['session.pane'] };
    expect(await w.gw.createSession(req, launcher)).toMatchObject({ ok: true, value: { hosting: 'pane' } });
    expect(box.asked.at(-1)).toMatchObject({ pane: true, server: 'muster', managed: true });
    expect(box.opened.at(-1)?.pane).toMatchObject({ server: 'muster', managed: true });
    // Even when the binding and scan agree on a default-server pane, neither
    // can override the server selected by the authenticated create.
    const key = box.opened[0]!.args.sessionKey;
    await until(() => w.gw.hub.log.read(key, 0).some((e) => e.body.t === 'turn.completed'));
    const holder = {
      ref: 'd_worker', kind: 'claude-code', startedAt: 1, state: 'idle', bound: true,
      sessionKey: key, nativeId: 'uuid-on-box-a', pane: PANE, where: { mux: 'herdr', server: 'default', pane: PANE.id },
    };
    box.machine.observed = [holder];
    const conflicting = w.gw.placement(key);
    for (const field of ['running', 'pane', 'tab']) expect(conflicting).not.toHaveProperty(field);
    const pane = { ...PANE, server: 'muster' };
    box.machine.observed = [{ ...holder, pane, where: { ...holder.where, server: pane.server } }];
    box.fake.sessions[0]!.queue.push({
      ts: Date.now(), level: 'detail', audience: 'status', durability: 'durable',
      body: { t: 'session.bound', nativeId: holder.nativeId, observe: {
        origin: 'pane', input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript', pane,
      } },
    });
    await until(() => w.gw.placement(key).pane?.server === pane.server);
    expect(w.gw.placement(key)).toMatchObject({ running: true, pane, nativeId: holder.nativeId });
    box.machine.observed = [];
    await w.gw.createSession({ ...req, paneServer: 'other' }, launcher);
    expect(box.opened).toHaveLength(1);
    await w.gw.createSession({ ...req, opId: 'route-2', paneServer: 'other' }, launcher);
    expect(box.opened.at(-1)?.pane).toMatchObject({ server: 'other' });
    expect(box.opened.at(-1)?.pane).not.toHaveProperty('managed');
    const c = await w.client();
    await c.createSession({ ...req, title: 'muster' });
    expect(box.opened.at(-1)?.pane).not.toHaveProperty('server');
    await c.createSession({ ...req, opId: 'route-3', paneServer: 'qa' });
    expect(box.opened.at(-1)?.pane).toMatchObject({ server: 'qa' });
  });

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
    expect(a.placement).toMatchObject({ machine: 'box-a', pane: PANE, startedBy: 'host', model: 'claude-fast-1', modelSource: 'id' });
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
    // Only --pane-required may fail with exit 70 when tab creation fails at start time.
    const failed = await cli(['new', '--socket', w3.config.socketPath, '--on', 'box-a', '--pane-required', 'x']);
    expect(failed.code).toBe(70);
    expect(failed.out).toMatch(/^s:coder:[a-z2-7]{12} /);
    expect(failed.err).toMatch(/^pane_start_failed: .*never reached its prompt/);
    // Non-required --pane falls back to headless and says why (paneSkipped), exit 0.
    const fallback = await cli(['new', '--socket', w3.config.socketPath, '--on', 'box-a', '--pane', '--detach', 'x']);
    expect(fallback.code, fallback.err).toBe(0);
    expect(fallback.out).toMatch(/ {2}headless \(.*never reached its prompt/);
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

describe('session.continue with a role', () => {
  it('does not silently fall back to headless for an inherited tab #PL-9', async () => {
    const box = boxA({ kinds: ['claude-code', 'codex'], pane: READY, mode: 'input' });
    const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const owner = await w.client();
    const { sessionKey } = await owner.createSession({ machine: 'box-a', pane: true, input: hi });
    await owner.setSessionRole(sessionKey, 'lead');
    expect(await w.gw.continueSession({ sessionKey, harness: 'cx', opId: 'unsupported' }, OWNER)).toMatchObject({ ok: false, code: 'pane_unsupported' });
    expect(w.gw.roleHolder('lead')).toBe(sessionKey);
    expect(w.gw.index.archivedAt(sessionKey)).toBeUndefined();
    expect(box.opened).toHaveLength(1);
  });

  it.each([
    { pane: true, defaultPane: false, source: 'claude', harness: 'cx', kind: 'codex' },
    { pane: false, defaultPane: false, source: 'cx', harness: 'claude', kind: 'claude-code' },
    { pane: false, defaultPane: true, source: 'claude', harness: 'cx', kind: 'codex' },
  ])('waits for the brief on $source → $harness (pane: $pane, default: $defaultPane) #SI-12 #PL-9', async ({ pane, defaultPane, source, harness, kind }) => {
    const kinds = ['claude-code', 'codex'];
    const gate = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const box = boxA({ kinds, pane: { ...READY, kinds, default: defaultPane ? 'pane' : 'headless' }, mode: 'input', onBrief: async (turn) => {
      await gate.promise;
      turn.emit({ t: 'input.consumed', turnId: turn.turnId, inputIds: turn.inputs.map((input) => input.inputId) });
      await finish.promise;
    } });
    const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const owner = await w.client();
    const { sessionKey } = await owner.createSession({ machine: 'box-a', harness: source, pane, input: hi });
    await until(() => w.gw.hub.log.read(sessionKey, 0).some((event) => event.body.t === 'turn.completed'));
    await owner.setSessionRole(sessionKey, 'lead', undefined, { handoff: 'notes:lead.md@abcdef0' });
    await until(() => w.gw.hub.log.read(sessionKey, 0).filter((event) => event.body.t === 'turn.completed').length >= 2);
    const args = { sessionKey, opId: 'switch', harness, model: 'id:new-model' };
    const pending = w.gw.continueSession(args, OWNER);
    await until(() => box.opened.length === 2);
    const next = box.opened[1]!.args.sessionKey;
    await until(() => w.gw.hub.log.read(next, 0).some((event) => event.body.t === 'turn.started'));
    expect(w.gw.roleHolder('lead')).toBe(sessionKey);
    gate.resolve();
    expect(await pending).toMatchObject({ ok: true, value: { sessionKey: next, handedOver: true, retired: false } });
    finish.resolve();
    expect(!!box.opened[0]!.pane).toBe(pane);
    expect(!!box.opened[1]!.pane).toBe(pane || defaultPane);
    expect(w.gw.sessions().find((session) => session.sessionKey === next)?.placement).toMatchObject({ harness: { kind }, model: 'new-model' });
    expect(w.gw.roleHolder('lead')).toBe(next);
    expect(w.gw.index.archivedAt(sessionKey)).toBeUndefined();
    expect(w.gw.roleCard('lead')?.handoff).toBe('notes:lead.md@HEAD');
    const events = w.gw.hub.log.read(next, 0).map((event) => event.body);
    expect(JSON.stringify(events)).not.toContain('@abcdef0');
    expect(events.findIndex((body) => body.t === 'session.role')).toBeGreaterThan(events.findIndex((body) => body.t === 'input.consumed'));
    expect(await w.gw.continueSession(args, OWNER)).toMatchObject({ ok: true, replayed: true, value: { sessionKey: next, handedOver: true, retired: false } });
    expect(w.gw.index.archivedAt(sessionKey)).toBeUndefined();
  });
});

describe('session.pane: who types into a pane-hosted session from a client', () => {
  it('host-opened tabs (origin: pane) authorize inputs via policy.admit, even for non-creators or after owner/foreign turns #PL-9', async () => {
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
    // Any policy-admitted principal (creator or another peer) types into a host-opened pane.
    expect(await send('display:p', 'second', 'external:display')).toMatchObject({ ok: true });
    await until(() => turns('display:p') >= 2);
    expect(await send('display:p', 'other', 'external:other')).toMatchObject({ ok: true });
    await until(() => turns('display:p') >= 3);
    // A turn typed in the terminal and an owner turn do not revoke policy-admitted access either.
    w.gw.hub.append('display:p', { ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', visibility: 'participants', body: { t: 'turn.started', turnId: 'o:native-1', inputIds: [], initiator: 'foreign' } } as never);
    await (await w.client()).input('display:p', 'the owner');
    await until(() => turns('display:p') >= 4);
    expect(await send('display:p', 'fourth', 'external:display')).toMatchObject({ ok: true });
    await until(() => turns('display:p') >= 5);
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
    expect(p).toMatchObject({ machine: 'box-a', hosting: 'pane', pane: PANE, startedBy: 'host' });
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

  it('pane.default: follows the resolved machine\'s pane.default even without declares or machine; SessionCreateAnswer omits pane fields when neither pane nor declares was passed; a default never fails a create #PL-9', async () => {
    const box = boxA({ pane: { ...READY, default: 'pane' } });
    const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const c = await w.client();
    const machines = (await frame(c, { type: 'machines' })).value as { machines: PlacementMachine[] };
    expect(machines.machines.find((m) => m.name === 'box-a')!.pane).toEqual({ ...READY, default: 'pane' });
    const d = (await frame(c, { type: 'session.create', opId: 'd-1', machine: 'box-a', declares: ['session.pane'], input: hi })).value as SessionCreateAnswer;
    expect(d).toMatchObject({ hosting: 'pane', paneStart: { state: 'started', pane: PANE } });
    expect(box.opened.at(-1)!.pane).toEqual({});
    // Without declares:['session.pane'], SessionCreateAnswer omits hosting/paneStart/paneSkipped for backward compatibility,
    // while the session ITSELF is placed in a pane following box-a's pane.default === 'pane'.
    const askedBefore = box.asked.filter((q) => q.pane === true).length;
    const opens = box.opened.length;
    const n = (await frame(c, { type: 'session.create', opId: 'd-2', machine: 'box-a', input: hi })).value as SessionCreateAnswer;
    for (const k of ['hosting', 'paneStart', 'paneSkipped']) expect(n).not.toHaveProperty(k);
    await until(() => box.opened.length > opens);
    expect(box.asked.filter((q) => q.pane === true).length).toBe(askedBefore + 1);
    expect(box.opened.at(-1)!.pane).toEqual({});
    expect(w.gw.placement(n.sessionKey)).toMatchObject({ machine: 'box-a', hosting: 'pane' });
    // No machine named on local without local pane: headless, no new field.
    const none = (await frame(c, { type: 'session.create', opId: 'd-3', declares: ['session.pane'] })).value as SessionCreateAnswer;
    for (const k of ['hosting', 'paneStart', 'paneSkipped']) expect(none).not.toHaveProperty(k);
    // --headless wins over the default.
    expect((await frame(c, { type: 'session.create', opId: 'd-4', machine: 'box-a', declares: ['session.pane'], pane: false })).value).toMatchObject({ hosting: 'headless' });
    expect(box.asked.filter((q) => q.pane === true).length).toBe(askedBefore + 1);
    // Agent whose own machine has pane.default === 'pane' follows it even when neither machine nor declares is passed.
    const remoteDefault = boxA({ pane: { ...READY, default: 'pane' } });
    const wRemote = await daemon({
      raw: {
        ...raw(),
        harnesses: { remoteBox: { use: 'remote', machine: 'box-a', target: 'claude' } },
        agents: { coder: { harness: 'remoteBox' } },
      },
      moduleRegistry: new ModuleRegistry([...builtinModules.modules, remoteDefault.module]),
    });
    const cRemote = await wRemote.client();
    const implicit = (await frame(cRemote, { type: 'session.create', opId: 'd-5', input: hi })).value as SessionCreateAnswer;
    for (const k of ['hosting', 'paneStart', 'paneSkipped']) expect(implicit).not.toHaveProperty(k);
    await until(() => remoteDefault.opened.length >= 1);
    expect(remoteDefault.opened.at(-1)!.pane).toEqual({});
    expect(wRemote.gw.placement(implicit.sessionKey)).toMatchObject({ machine: 'box-a', hosting: 'pane' });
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

describe('pane-kinds part 3: event-started pane.default, paneCaps, pending sentinel, reset close', () => {
  it('event-started sessions (inbound channel, non-owner Turn 2+, timer wake, io.rules agent target, agent tell) follow pane.default === pane, and a hand-opened terminal admits a non-owner as they do (decision 68) #PL-9', async () => {
    const box = boxA({ mode: 'input', pane: { ...READY, default: 'pane' } });
    const rawRemote = {
      ...raw(),
      harnesses: { cc: { use: 'claude-code' }, remoteBox: { use: 'remote', machine: 'box-a', target: 'claude' } },
      agents: { coder: { harness: 'remoteBox' }, asker: { harness: 'cc' } },
      defaultAgent: 'coder',
      policy: { owners: ['fake:alice'], timerMinSeconds: 0 },
      rules: [
        {
          id: 'rule-pane-agent',
          on: ['request'],
          when: { sessions: ['asker:ask-trigger'], kinds: ['question'] },
          steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 'coder:rule-pane-1' }, standing: 'answer', timeout: '30s' }],
        },
      ],
    };
    const w = await daemon({
      raw: rawRemote,
      script: async (t) => {
        const text = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
        if (text.includes('trigger-question')) {
          t.emit({
            t: 'request.opened',
            requestId: 'q-asker-1',
            kind: 'question',
            title: 'Need helper input',
            questions: [{ id: 'q1', text: 'Answer?', options: [{ label: 'yes' }] }],
            risk: {},
            allowedDecisions: ['answer', 'deny'],
            allowAlways: false,
            defaultDeny: true,
          });
          const d = await t.waitDecision('q-asker-1');
          t.emit({ t: 'text.snapshot', text: `got ${d.kind}`, final: true }, { audience: 'answer' });
          return;
        }
        t.emit({ t: 'text.snapshot', text: `local: ${text}`, final: true }, { audience: 'answer' });
      },
      policy: {
        admit: async () => ({ action: 'dispatch' as const, reason: 'test' }),
      },
      moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]),
    });

    // 1. Inbound channel message starts in a pane.
    const alice = { channelUserId: 'alice', evidence: 'platform_signed' as const };
    const bob = { channelUserId: 'bob', evidence: 'platform_signed' as const };
    await w.chat.inject({ sender: alice, text: 'hello from channel', conversation: { id: 'c-chan', kind: 'group' } });
    const chanKey = 'fake:default:c-chan';
    await until(() => w.gw.hub.log.read(chanKey, 0).some((e) => e.body.t === 'turn.completed'));
    expect(w.gw.placement(chanKey)).toMatchObject({ machine: 'box-a', hosting: 'pane', pane: PANE });
    expect(box.opened.some((o) => o.args.sessionKey === chanKey && o.pane?.label === 'coder')).toBe(true);

    // Non-owner channel user Turn 2+ into the event-started pane session succeeds.
    await w.chat.inject({ sender: bob, text: 'bob follow-up', conversation: { id: 'c-chan', kind: 'group' } });
    await until(() => w.gw.hub.log.read(chanKey, 0).filter((e) => e.body.t === 'turn.completed').length >= 2);
    expect(w.gw.hub.log.read(chanKey, 0).some((e) => e.body.t === 'input.rejected')).toBe(false);

    // A hand-opened terminal session (no `origin`) admits the same non-owner (decision 68).
    const handAdapter: HarnessAdapter = {
      id: 'obs-hand',
      probe: async () => box.fake.probe(),
      open: async (args) => box.fake.open(args),
    };
    box.kernel().agents.provide('obs', handAdapter);
    const obsKey = 'obs:m_x/h1';
    w.gw.hub.append(obsKey, {
      ts: Date.now(),
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      body: { t: 'session.bound', nativeId: 'm_x/h1', observe: { input: 'pane', answers: 'none', interrupt: 'none', fidelity: 'transcript' } },
    });
    const obsGuestRes = await w.gw.command(
      { type: 'input', sessionKey: obsKey, mode: 'queue', input: { content: [{ type: 'text', text: 'guest' }] } },
      { kind: 'human', principal: { id: 'fake:bob', labels: [] }, evidence: 'platform_signed', via: 'fake', adapter: 'fake' },
    );
    expect(obsGuestRes).toMatchObject({ ok: true });
    expect(w.gw.hub.log.read(obsKey, 0).some((e) => e.body.t === 'input.rejected')).toBe(false);

    // 2. Timer wake on a brand-new session opens in a pane.
    const c = await w.client();
    const timerKey = 'coder:timer-pane';
    await c.listenTimerAdd({ target: timerKey, delayMs: 1, note: 'wake in pane' });
    await new Promise((r) => setTimeout(r, 20));
    w.gw.listen.manager.fireDueTimers();
    await w.gw.listen.idle();
    await until(() => w.gw.hub.log.read(timerKey, 0).some((e) => e.body.t === 'turn.completed'));
    expect(w.gw.placement(timerKey)).toMatchObject({ machine: 'box-a', hosting: 'pane', pane: PANE });

    // 3. io.rules agent target opens in a pane when pane.default === 'pane'.
    await c.input('asker:ask-trigger', 'trigger-question');
    await until(() => w.gw.hub.log.read('coder:rule-pane-1', 0).some((e) => e.body.t === 'turn.completed'));
    expect(w.gw.placement('coder:rule-pane-1')).toMatchObject({ machine: 'box-a', hosting: 'pane', pane: PANE });
    await c.command({ type: 'resolve', sessionKey: 'asker:ask-trigger', requestId: 'q-asker-1', decision: { kind: 'deny' } });

    // 4. Module lanes.input (peer/agent relay) opens in a pane when pane.default === 'pane'.
    const tellKey = 'coder:tell-pane';
    const tellRes = await box.kernel().lanes.input(tellKey, {
      inputId: 'tell-1',
      origin: { kind: 'peer', principal: { id: 'peer:other', labels: [] }, evidence: 'device_only', via: 'peer', adapter: 'peer' },
      content: [{ type: 'text', text: 'hello via tell' }],
      replyRoute: null,
    });
    expect(tellRes).toMatchObject({ ok: true });
    await until(() => w.gw.hub.log.read(tellKey, 0).some((e) => e.body.t === 'turn.completed'));
    expect(w.gw.placement(tellKey)).toMatchObject({ machine: 'box-a', hosting: 'pane', pane: PANE });
  });

  it('event-started sessions stay headless when herdr is down, pane.default is headless, or harness kind is unsupported #PL-9', async () => {
    // (a) herdr down on pane.default === 'pane' -> falls back cleanly to headless on local harness.
    const down = boxA({ name: 'local', mode: 'input', herdr: 'not_running', pane: { ...READY, default: 'pane' } });
    const wDown = await daemon({
      raw: raw(),
      moduleRegistry: new ModuleRegistry([...builtinModules.modules, down.module]),
    });
    await wDown.chat.inject({ sender: { channelUserId: 'alice', evidence: 'platform_signed' }, text: 'hi down' });
    const downKey = 'fake:default:c1';
    await until(() => wDown.gw.hub.log.read(downKey, 0).some((e) => e.body.t === 'turn.completed'));
    expect(wDown.gw.placement(downKey)).toMatchObject({ machine: 'local', hosting: 'headless' });
    expect(down.opened).toHaveLength(0);

    // (b) pane.default === 'headless' -> stays headless without asking place.check for pane.
    const headlessBox = boxA({ name: 'local', mode: 'input', pane: { ...READY, default: 'headless' } });
    const wHeadless = await daemon({
      raw: raw(),
      moduleRegistry: new ModuleRegistry([...builtinModules.modules, headlessBox.module]),
    });
    await wHeadless.chat.inject({ sender: { channelUserId: 'alice', evidence: 'platform_signed' }, text: 'hi headless' });
    await until(() => wHeadless.gw.hub.log.read(downKey, 0).some((e) => e.body.t === 'turn.completed'));
    expect(wHeadless.gw.placement(downKey)).toMatchObject({ machine: 'local', hosting: 'headless' });
    expect(headlessBox.asked.some((q) => q.pane === true)).toBe(false);

    // (c) unsupported kind (codex not in pane.kinds) -> stays headless without asking place.check.
    const unsupported = boxA({ name: 'local', mode: 'input', kinds: ['codex'], pane: { ...READY, default: 'pane', kinds: ['claude-code'] } });
    const wKind = await daemon({
      raw: { ...raw(), agents: { coder: { harness: 'cx' } } },
      moduleRegistry: new ModuleRegistry([...builtinModules.modules, unsupported.module]),
    });
    await wKind.chat.inject({ sender: { channelUserId: 'alice', evidence: 'platform_signed' }, text: 'hi codex' });
    await until(() => wKind.gw.hub.log.read(downKey, 0).some((e) => e.body.t === 'turn.completed'));
    expect(wKind.gw.placement(downKey)).toMatchObject({ machine: 'local', hosting: 'headless' });
    expect(unsupported.asked.some((q) => q.pane === true)).toBe(false);
  });

  it('SessionCaps, session.config.set, and session.compact work on origin: pane with paneCaps, restart a live pane when process settings differ; a hand-opened terminal goes by its paneCaps the same way (frozen without them) #CL-1 #PL-4 #PL-9', async () => {
    const box = boxA({
      mode: 'input',
      pane: { ...READY, default: 'pane' },
      paneCaps: { modelSwitch: 'turn', effortSwitch: 'turn', efforts: ['low', 'medium', 'high'], compact: '/compact', plan: true },
      attachments: ['image', 'file', 'audio'],
      models: [
        { name: 'same-proc', harness: 'claude-code', model: 'claude-same', process: 'same' },
        { name: 'diff-proc', harness: 'claude-code', model: 'claude-diff', process: 'differs' },
      ],
    });
    const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const c = await w.client();
    const created = await c.createSession({ machine: 'box-a', pane: true, input: hi });
    const key = created.sessionKey;
    await until(() => w.gw.hub.log.read(key, 0).some((e) => e.body.t === 'turn.completed'));

    // Unfrozen caps reflect paneCaps.
    const info = (await c.sessions()).find((s) => s.sessionKey === key)!;
    expect(info.caps).toMatchObject({
      readOnly: false,
      compact: true,
      plan: true,
      modelSwitch: 'turn',
      effortSwitch: 'turn',
      efforts: ['low', 'medium', 'high'],
      attachments: { supported: true, kinds: ['image', 'file', 'audio'] },
    });
    // The run config says the same, for a client that asks about one session.
    expect((await frame(c, { type: 'session.config', sessionKey: key })).value).toMatchObject({ caps: { attachments: { supported: true, kinds: ['image', 'file', 'audio'] } } });

    // session.compact works (host frame)!
    await until(() => w.gw.sessions().find((s) => s.sessionKey === key)?.state === 'idle');
    const h = await w.host({ name: 'pane-host' });
    const cmp = await h.sessionCompact({ sessionKey: key, inputId: 'cmp-pane-1' });
    expect(cmp).toMatchObject({ sessionKey: key, inputId: 'cmp-pane-1', duplicate: false });
    await until(() => w.gw.hub.log.read(key, 0).filter((e) => e.body.t === 'turn.completed').length >= 2);

    // session.config.set works for model, effort, and plan mode!
    const set1 = await frame(c, { type: 'session.config.set', opId: 'cfg-1', sessionKey: key, model: 'id:claude-opus-4', effort: 'high', mode: 'plan' });
    expect(set1).toMatchObject({
      ok: true,
      value: { modelId: 'claude-opus-4', effort: 'high', mode: 'plan', applies: 'next_turn', harness: { plan: true, compact: true } },
    });

    // Catalog model with process: 'same' succeeds.
    const setSame = await frame(c, { type: 'session.config.set', opId: 'cfg-2', sessionKey: key, model: 'catalog:same-proc' });
    expect(setSame).toMatchObject({ ok: true, value: { model: 'same-proc', applies: 'next_turn' } });

    const setDiff = await frame(c, { type: 'session.config.set', opId: 'cfg-3', sessionKey: key, model: 'catalog:diff-proc' });
    expect(setDiff).toMatchObject({ ok: true, value: { applies: 'next_turn_reopen' } });
    await c.input(key, 'keep going');
    await until(() => box.opened.length === 2);
    expect(box.closed).toHaveLength(1);
    expect(box.opened[1]?.args).toMatchObject({ sessionKey: key, resume: 'uuid-on-box-a' });
    expect(w.gw.hub.log.read(key, 0).some(e => e.body.t === 'notice' && e.body.code === 'runtime_restart')).toBe(true);

    // When paneCaps says plan: false and modelSwitch: 'none', plan & model changes are refused unsupported.
    const roBox = boxA({
      mode: 'input',
      pane: { ...READY, default: 'pane' },
      paneCaps: { modelSwitch: 'none', effortSwitch: 'none', compact: '/compact', plan: false },
    });
    const w2 = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, roBox.module]) });
    const c2 = await w2.client();
    const k2 = (await c2.createSession({ machine: 'box-a', pane: true, input: hi })).sessionKey;
    await until(() => w2.gw.hub.log.read(k2, 0).some((e) => e.body.t === 'turn.completed'));
    expect(await frame(c2, { type: 'session.config.set', opId: 'p2-1', sessionKey: k2, mode: 'plan' })).toMatchObject({ ok: false, error: { code: 'unsupported' } });
    expect(await frame(c2, { type: 'session.config.set', opId: 'p2-2', sessionKey: k2, model: 'id:other' })).toMatchObject({ ok: false, error: { code: 'unsupported' } });
    const h2 = await w2.host({ name: 'pane-host-2' });
    expect(await h2.sessionCompact({ sessionKey: k2, inputId: 'cmp-p2' })).toMatchObject({ sessionKey: k2, inputId: 'cmp-p2', duplicate: false });

    // Hand-opened observed session (origin !== 'pane') stays frozen!
    const handAdapter: HarnessAdapter = { id: 'obs-hand', probe: async () => box.fake.probe(), open: async (args) => box.fake.open(args) };
    box.kernel().agents.provide('obs', handAdapter);
    const handKey = 'obs:m_x/h-frozen';
    w.gw.hub.append(handKey, {
      ts: Date.now(),
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      body: { t: 'session.bound', nativeId: 'm_x/h-frozen', observe: { input: 'pane', answers: 'none', interrupt: 'none', fidelity: 'transcript' } },
    });
    expect(await frame(c, { type: 'session.config.set', opId: 'hand-1', sessionKey: handKey, effort: 'low' })).toMatchObject({ ok: false, error: { code: 'unsupported' } });

    // The same terminal a person opened, from an executor that declares its paneCaps: one kind of session with the host's own (decision 68), its run changes typed there.
    const capsKey = 'obs:m_x/h-caps';
    w.gw.hub.append(capsKey, {
      ts: Date.now(),
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      body: { t: 'session.bound', nativeId: 'm_x/h-caps', observe: { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript', paneCaps: { modelSwitch: 'turn', effortSwitch: 'turn', efforts: ['low', 'medium', 'high'], compact: '/compact', plan: true } } },
    });
    expect(await frame(c, { type: 'session.config.set', opId: 'hand-2', sessionKey: capsKey, model: 'id:claude-opus-4', effort: 'low', mode: 'plan' })).toMatchObject({
      ok: true,
      value: { modelId: 'claude-opus-4', effort: 'low', mode: 'plan', applies: 'next_turn', harness: { plan: true, compact: true } },
    });
  });

  it('resumes a Codex pane under new process settings with its role and upstream intact #PL-4 #PL-9', async () => {
    const box = boxA({
      mode: 'input', kinds: ['codex'], pane: { ...READY, kinds: ['codex'] },
      paneCaps: { modelSwitch: 'turn', effortSwitch: 'turn' },
      models: [{ name: 'alternate', harness: 'codex', model: 'other', process: 'differs' }],
    });
    const w = await daemon({ raw: { ...raw(), agents: { coder: { harness: 'cx' } } }, moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const c = await w.client();
    await c.createSession({ sessionKey: 's:parent' });
    const { sessionKey } = await c.createSession({ machine: 'box-a', pane: 'required', input: hi, dispatchedBy: 's:parent' });
    const completed = (n: number) => until(() => w.gw.hub.log.read(sessionKey, 0).filter(e => e.body.t === 'turn.completed').length === n);
    await completed(1);
    await c.setSessionRole(sessionKey, 'editor');
    await completed(2); // The role assignment delivers its own notice.
    const r = await frame(c, { type: 'session.config.set', opId: 'switch', sessionKey, model: 'catalog:alternate' });
    expect(r).toMatchObject({ ok: true, value: { applies: 'next_turn_reopen' } });
    await c.input(sessionKey, 'continue');
    await completed(3);
    expect(box.opened[1]?.args).toMatchObject({ sessionKey, resume: 'uuid-on-box-a' });
    expect(box.closed).toHaveLength(1);
    expect(w.gw.roleHolder('editor')).toBe(sessionKey);
    expect(w.gw.resolveSessionUpstream(sessionKey)).toMatchObject({ kind: 'agent', sessionKey: 's:parent' });
  });

  it('a model, effort or mode chosen from here is sent to the executor to type into its idle terminal at once; a deferral, a refusal or an older executor never fails the change (it is typed before the next message as before); a change that changes nothing, or a reopen, sends nothing #PL-4 #PL-9', async () => {
    const paneCaps = { modelSwitch: 'turn' as const, effortSwitch: 'turn' as const, efforts: ['low', 'medium', 'high'], compact: '/compact', plan: true };
    const box = boxA({ mode: 'input', pane: { ...READY, default: 'pane' }, paneCaps });
    const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const c = await w.client();
    const key = (await c.createSession({ machine: 'box-a', pane: true, input: hi })).sessionKey;
    await until(() => w.gw.hub.log.read(key, 0).some((e) => e.body.t === 'turn.completed'));
    const set = (opId: string, f: Record<string, unknown>) => frame(c, { type: 'session.config.set', opId, sessionKey: key, ...f });
    expect(await set('a-1', { model: 'id:claude-opus-4', effort: 'high' })).toMatchObject({ ok: true, value: { applies: 'next_turn' } });
    await until(() => box.applied.length === 1);
    expect(box.applied[0]).toMatchObject({ machine: 'box-a', sessionKey: key, instance: '@box-a/claude', run: { model: 'claude-opus-4', effort: 'high' } });
    expect(await set('a-2', { mode: 'plan' })).toMatchObject({ ok: true });
    await until(() => box.applied.length === 2);
    expect(box.applied[1]).toMatchObject({ run: { model: 'claude-opus-4', effort: 'high', mode: 'plan' } });
    // Nothing changes: nothing written, nothing sent.
    expect(await set('a-3', { effort: 'high' })).toMatchObject({ ok: true });
    await new Promise((r) => setTimeout(r, 30));
    expect(box.applied).toHaveLength(2);

    // The executor refuses, defers or is older: the change is written all the same.
    for (const [name, applyRun] of [['refuses', Object.assign(new Error('read only'), { code: 'input_unavailable' })], ['defers', 'deferred'], ['older', 'off']] as const) {
      const b = boxA({ mode: 'input', pane: { ...READY, default: 'pane' }, paneCaps, applyRun });
      const w2 = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, b.module]) });
      const c2 = await w2.client();
      const k2 = (await c2.createSession({ machine: 'box-a', pane: true, input: hi })).sessionKey;
      await until(() => w2.gw.hub.log.read(k2, 0).some((e) => e.body.t === 'turn.completed'));
      expect(await frame(c2, { type: 'session.config.set', opId: `n-${name}`, sessionKey: k2, model: 'id:claude-opus-4' }), name).toMatchObject({ ok: true, value: { modelId: 'claude-opus-4', applies: 'next_turn' } });
      expect(w2.gw.hub.log.read(k2, 0).some((e) => e.body.t === 'config.changed' && (e.body as { modelId?: string }).modelId === 'claude-opus-4'), name).toBe(true);
      if (applyRun !== 'off') await until(() => b.applied.length === 1);
      else expect(b.applied).toEqual([]);
    }
  });

  it('pending:<launchId> sentinel on session.bound does not pollute SessionIndex natives, topics.nativeId, or Gateway.nativeIdOf, while preserving observe/pane startup state #PL-9', async () => {
    const box = boxA({ mode: 'input', pane: { ...READY, default: 'pane' }, pendingFirst: true });
    const w = await daemon({
      raw: {
        ...raw(),
        harnesses: { remoteBox: { use: 'remote', machine: 'box-a', target: 'claude' } },
        agents: { coder: { harness: 'remoteBox' } },
      },
      moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]),
    });
    await w.chat.inject({ sender: { channelUserId: 'alice', evidence: 'platform_signed' }, text: 'hi' });
    const key = 'fake:default:c1';
    await until(() => w.gw.hub.log.read(key, 0).some((e) => e.body.t === 'turn.completed'));
    const topic = w.gw.topics.list({ conversation: 'fake:default:c1' })[0]!;

    const row = w.gw.index.get(key)!;
    expect(w.gw.placement(key)).toMatchObject({ machine: 'box-a', hosting: 'pane', pane: PANE });
    expect(row.natives['@box-a/claude']).toBe('uuid-on-box-a');
    expect(Object.values(row.natives).some((v) => v.startsWith('pending:'))).toBe(false);
    expect(row.observeNative).toBe('uuid-on-box-a');
    expect(w.gw.topics.get(topic.id)?.nativeId).toBe('uuid-on-box-a');
    expect((w.gw as unknown as { nativeIdOf(k: string, h: string): string | undefined }).nativeIdOf(key, '@box-a/claude')).toBe('uuid-on-box-a');

    // Direct fold of a standalone pending: event leaves natives/observeNative/bound unset while folding observe/pane.
    const pendingOnlyKey = 's:pending-only';
    w.gw.hub.append(pendingOnlyKey, {
      ts: Date.now(),
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      harness: '@box-a/claude',
      body: {
        t: 'session.bound',
        nativeId: 'pending:launch-99',
        observe: { input: 'none', answers: 'none', interrupt: 'none', fidelity: 'transcript', where: 'herdr w1:p3', pane: PANE, origin: 'pane', starting: true },
      },
    });
    const pendingRow = w.gw.index.get(pendingOnlyKey)!;
    expect(pendingRow.natives).toEqual({});
    expect(pendingRow.observeNative).toBeUndefined();
    expect(pendingRow.observe).toMatchObject({ origin: 'pane', starting: true });
    expect(pendingRow.pane).toEqual(PANE);
    expect((w.gw as unknown as { nativeIdOf(k: string, h: string): string | undefined }).nativeIdOf(pendingOnlyKey, '@box-a/claude')).toBeUndefined();
  });

  it('openLane({ reset: true }) best-effort closes the old host-opened pane tab (non-force) and never fails reset when paneClose refuses #PL-9', async () => {
    const box = boxA({ mode: 'input', closeError: Object.assign(new Error('tab is busy'), { code: 'session_busy' }) });
    const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const c = await w.client();
    const key = (await c.createSession({ machine: 'box-a', pane: true, input: hi })).sessionKey;
    await until(() => w.gw.hub.log.read(key, 0).some((e) => e.body.t === 'turn.completed'));

    await box.kernel().lanes.open(key, 'coder', { reset: true });
    await until(() => box.closed.length === 1);
    expect(box.closed[0]).toMatchObject({
      machine: 'box-a',
      sessionKey: key,
      instance: '@box-a/claude',
      opts: { why: 'close' },
    });
    expect((box.closed[0]!.opts as { force?: boolean }).force).toBeUndefined();
    expect(w.gw.lanes.has(key)).toBe(true);
  });

  it('CLI archive closes a dispatched pane after an idle turn without a session end notice #PL-9 #EX-9', async () => {
    const box = boxA({ mode: 'input' });
    const world = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const client = await world.client();
    const { sessionKey: parent } = await client.createSession({ machine: 'box-a' });
    const { sessionKey: child } = await client.createSession({ machine: 'box-a', pane: true, input: hi, dispatchedBy: parent });
    const events = () => world.gw.hub.log.read(child, 0);
    await until(() => events().some(({ body }) => body.t === 'turn.completed'));
    const count = async () => (await client.sessions()).find((session) => session.sessionKey === parent)?.runningChildren;
    expect(await count()).toBe(1);
    const result = await cli(['archive', '--socket', world.config.socketPath, child, '--json']);
    expect(JSON.parse(result.out)).toMatchObject([{ archived: true, close: { state: 'closed' } }]);
    expect(events().some(({ body }) => body.t === 'notice' && body.code === 'session_ended')).toBe(false);
    expect((await client.dispatched({ by: parent, active: true })).dispatches).toEqual([]);
    expect(await count()).toBeUndefined();
  });

  it('the owner can close a stored blank-key pane without opening a lane #SI-13 #PL-9', async () => {
    const box = boxA();
    const world = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const client = await world.client();
    for (const key of ['', '  ']) {
      world.gw.hub.log.append(key, {
        ts: Date.now(), harness: '@box-a/claude', level: 'primary', audience: 'status', durability: 'durable',
        body: { t: 'session.archived', archived: false, by: 'me' },
      });
      world.gw.records.setFlag(`place:${key}`, JSON.stringify({ machine: 'box-a', instance: '@box-a/claude', pane: PANE }));
      expect(await client.closeSession(key)).toMatchObject({ sessionKey: key, state: 'closed' });
      expect(box.closed.at(-1)).toMatchObject({ sessionKey: key, opts: { why: 'close' } });
      expect(world.gw.lanes.has(key)).toBe(false);
    }
  });

  it('end and archive keeps a refused terminal visible and replays a confirmed end without closing again', async () => {
    const busy = Object.assign(new Error('typing in the terminal'), { code: 'input_pending' });
    const box = boxA({ pane: READY, mode: 'input', closeErrors: [busy], closeValue: { tab: 'kept' } });
    const w = await daemon({ raw: { ...raw(), sessionRetention: { manualOwnerSessions: true } }, moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const c = await w.client();
    const { sessionKey } = await c.createSession({ machine: 'box-a', pane: true, input: hi });
    const req = { type: 'session.archive' as const, sessionKey, archived: true, close: true, opId: 'end-one' };
    expect(await c.exchange(req)).toMatchObject({ ok: false, error: { code: 'input_pending' } });
    expect(w.gw.index.archivedAt(sessionKey)).toBeUndefined();
    expect(box.closed).toHaveLength(1);
    const force = { ...req, opId: 'end-confirmed', force: true };
    const [one, two] = await Promise.all([c.exchange(force), c.exchange(force)]);
    for (const r of [one, two]) expect(r).toMatchObject({ ok: true, value: { archived: true, close: { state: 'closed', tab: 'kept' } } });
    expect(box.closed).toHaveLength(2);
    expect(box.closed.at(-1)?.opts).toMatchObject({ why: 'archive', force: true });
    expect(w.gw.hub.log.read(sessionKey, 0).filter((e) => e.body.t === 'session.archived')).toHaveLength(1);
    await c.archive(sessionKey, false);
    expect(await c.exchange(force)).toMatchObject({ ok: true, replayed: true });
    expect(w.gw.index.archivedAt(sessionKey)).toBeUndefined();
    expect(box.closed).toHaveLength(2);
    await w.stop();
  });

  it('end and archive never hides fresh activity or issues a second close while the first is in flight', async () => {
    let finish!: () => void;
    const gate = new Promise<void>((r) => { finish = r; });
    const box = boxA({ pane: READY, mode: 'input', onClose: () => gate });
    const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const c = await w.client();
    const { sessionKey } = await c.createSession({ machine: 'box-a', pane: true, input: hi });
    const pending = box.kernel().sessions.archive(sessionKey, true, OWNER);
    await until(() => box.closed.length === 1);
    expect(w.gw.index.archivedAt(sessionKey)).toBeUndefined();
    expect(await w.gw.sessionArchive({ sessionKey }, OWNER)).toMatchObject({ ok: false, code: 'close_pending' });
    w.gw.hub.append(sessionKey, { ts: Date.now(), level: 'summary', audience: 'status', durability: 'durable', body: { t: 'turn.started', turnId: 'next-turn', inputIds: [], replyRoute: null } });
    finish();
    expect(await pending).toMatchObject({ ok: false, code: 'session_changed' });
    expect(w.gw.index.archivedAt(sessionKey)).toBeUndefined();
    expect(box.closed).toHaveLength(1);
    await w.stop();
  });

  it('end and archive leaves an unconfirmed close in the list with no background retries', async () => {
    const box = boxA({ pane: READY, mode: 'input', closeValue: { state: 'pending' } });
    const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const c = await w.client();
    const { sessionKey } = await c.createSession({ machine: 'box-a', pane: true, input: hi });
    expect(await w.gw.sessionArchive({ sessionKey }, OWNER)).toMatchObject({ ok: false, code: 'close_pending' });
    expect(w.gw.index.archivedAt(sessionKey)).toBeUndefined();
    expect(box.closed).toHaveLength(1);
    await w.stop();
  });

  it('an adopted session closes like a created one (decision 68): session.close and an archive end its agent through its binding there, which keeps the person\'s tab (tab kept, never skipped); a headless one is refused headless and its archive has no close #PL-9', async () => {
    const box = boxA({ closeValue: { tab: 'kept' } });
    const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const owner: Origin = { kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'device_only', via: 'test', adapter: 'test' };
    // As the executors module adopts a terminal a person opened: a lane on that machine's placed instance, whose binding says it follows a terminal.
    const key = 'observe:m_aaaaaaaaaaaaaaaaaaaa/uuid-of-a-person';
    await box.kernel().lanes.open(key, '@box-a/claude', { eager: true });
    await until(() => box.fake.sessions.length > 0);
    const observe: ObserveDeclaration = { input: 'pane', answers: 'none', interrupt: 'none', fidelity: 'transcript', where: 'herdr w1:p3', pane: PANE };
    box.fake.sessions.at(-1)!.queue.push({ ts: Date.now(), level: 'detail', audience: 'status', durability: 'durable', body: { t: 'session.bound', nativeId: 'uuid-of-a-person', observe } });
    await until(() => w.gw.hub.log.read(key, 0).some((e) => e.body.t === 'session.bound'));
    expect(await w.gw.closeSession(key, { why: 'close' }, owner)).toMatchObject({ ok: true, value: { sessionKey: key, state: 'closed', pane: { id: PANE.id }, tab: 'kept' } });
    expect(box.closed.at(-1)).toMatchObject({ machine: 'box-a', sessionKey: key, instance: '@box-a/claude', opts: { why: 'close' } });
    const archived = await box.kernel().sessions.archive(key, true, owner, { close: true });
    expect(archived).toMatchObject({ ok: true, value: { close: { state: 'closed', pane: { id: PANE.id }, tab: 'kept' } } });
    expect(box.closed.at(-1)).toMatchObject({ sessionKey: key, opts: { why: 'archive' } });
    expect(box.closed).toHaveLength(2);
    // A headless session: its agent runs in no terminal; nothing asked of its machine.
    const c = await w.client();
    const headless = (await c.createSession({ machine: 'box-a', input: hi })).sessionKey;
    await until(() => w.gw.hub.log.read(headless, 0).some((e) => e.body.t === 'turn.completed'));
    expect(await w.gw.closeSession(headless, { why: 'close' }, owner)).toMatchObject({ ok: false, code: 'unsupported', detail: { reason: 'headless' } });
    const put = await box.kernel().sessions.archive(headless, true, owner, { close: true });
    expect(put.ok && put.value.close).toBeUndefined();
    expect(box.closed).toHaveLength(2);
    await w.stop();
  });

  it('a retire ends the agent of a session in a terminal a person opened even when it was busy then (decision 85): the close is tried again when its turn ends, and closes its tab; --keep-open asks nothing; machines says whose a still-running agent is (retired, archived) #PL-13 #PL-9', async () => {
    const busy = () => Object.assign(new Error('box-a: a turn runs in herdr w1:p3'), { code: 'session_busy' });
    const box = boxA({ closeValue: { tab: 'closed' }, closeErrors: [busy(), busy()] });
    const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const owner: Origin = { kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'device_only', via: 'test', adapter: 'test' };
    const key = 'observe:m_aaaaaaaaaaaaaaaaaaaa/uuid-retired';
    await box.kernel().lanes.open(key, '@box-a/claude', { eager: true });
    await until(() => box.fake.sessions.length > 0);
    const observe: ObserveDeclaration = { input: 'pane', answers: 'none', interrupt: 'none', fidelity: 'transcript', where: 'herdr w1:p3', pane: PANE };
    const session = box.fake.sessions.at(-1)!;
    session.queue.push({ ts: Date.now(), level: 'detail', audience: 'status', durability: 'durable', body: { t: 'session.bound', nativeId: 'uuid-retired', observe } });
    await until(() => w.gw.hub.log.read(key, 0).some((e) => e.body.t === 'session.bound'));
    // Its agent is in a turn the host did not see start (it retired from inside it): refused busy, answered pending, tried again.
    const r = await w.gw.retireSession({ sessionKey: key, line: 'done; nothing left' }, { origin: owner });
    expect(r).toMatchObject({ ok: true, value: { state: 'retired', close: { state: 'pending', code: 'session_busy', message: expect.stringContaining('tried again when its turn ends') } } });
    expect(box.closed).toHaveLength(1);
    // Its turn ends: busy once more, then (the next end) its agent ends and its tab closes.
    session.queue.push({ ts: Date.now(), turnId: 'turn_r1', level: 'summary', audience: 'status', durability: 'durable', body: { t: 'turn.started', turnId: 'turn_r1', inputIds: [], replyRoute: null } });
    session.queue.push({ ts: Date.now(), turnId: 'turn_r1', level: 'summary', audience: 'status', durability: 'durable', body: { t: 'turn.completed', turnId: 'turn_r1', status: 'completed' } });
    await until(() => box.closed.length === 2);
    session.queue.push({ ts: Date.now(), turnId: 'turn_r2', level: 'summary', audience: 'status', durability: 'durable', body: { t: 'turn.started', turnId: 'turn_r2', inputIds: [], replyRoute: null } });
    session.queue.push({ ts: Date.now(), turnId: 'turn_r2', level: 'summary', audience: 'status', durability: 'durable', body: { t: 'turn.completed', turnId: 'turn_r2', status: 'completed' } });
    await until(() => box.closed.length === 3);
    expect(box.closed.map((c) => c.opts)).toEqual([0, 1, 2].map(() => expect.objectContaining({ why: 'archive' })));
    // Closed: nothing more is asked at the next turn end.
    session.queue.push({ ts: Date.now(), turnId: 'turn_r3', level: 'summary', audience: 'status', durability: 'durable', body: { t: 'turn.started', turnId: 'turn_r3', inputIds: [], replyRoute: null } });
    session.queue.push({ ts: Date.now(), turnId: 'turn_r3', level: 'summary', audience: 'status', durability: 'durable', body: { t: 'turn.completed', turnId: 'turn_r3', status: 'completed' } });
    await new Promise((res) => setTimeout(res, 200));
    expect(box.closed).toHaveLength(3);
    // --keep-open (close: false): the archive asks nothing of its machine; the agent and its terminal stay.
    const kept = 'observe:m_aaaaaaaaaaaaaaaaaaaa/uuid-kept';
    await box.kernel().lanes.open(kept, '@box-a/claude', { eager: true });
    await until(() => box.fake.sessions.length > 1);
    box.fake.sessions.at(-1)!.queue.push({ ts: Date.now(), level: 'detail', audience: 'status', durability: 'durable', body: { t: 'session.bound', nativeId: 'uuid-kept', observe } });
    await until(() => w.gw.hub.log.read(kept, 0).some((e) => e.body.t === 'session.bound'));
    const put = await box.kernel().sessions.archive(kept, true, owner, { close: false });
    expect(put.ok && put.value.close).toBeUndefined();
    expect(box.closed).toHaveLength(3);
    // A display is told whose an agent still running there is: a retired session's, an archived one's, a live one's.
    const entry = (sessionKey: string, ref: string) => ({ ref, kind: 'claude-code', startedAt: 1, where: { mux: 'herdr', pane: 'w1:p3' }, state: 'idle', bound: true, sessionKey });
    box.machine.observed = [entry(key, 'd_retired'), entry(kept, 'd_archived'), entry('s:live', 'd_live')];
    const listed = w.gw.machines().find((m) => m.name === 'box-a')!.observed!;
    expect(listed[0]).toMatchObject({ ref: 'd_retired', archivedAt: w.gw.index.archivedAt(key), retired: true });
    expect(listed[1]).toMatchObject({ ref: 'd_archived', archivedAt: w.gw.index.archivedAt(kept) });
    expect(listed[1]).not.toHaveProperty('retired');
    expect(listed[2]).not.toHaveProperty('archivedAt');
    // Put back, then archived again by hand: no longer said retired.
    await box.kernel().sessions.archive(key, false, owner);
    await box.kernel().sessions.archive(key, true, owner, { close: false });
    expect(w.gw.machines().find((m) => m.name === 'box-a')!.observed![0]).not.toHaveProperty('retired');
    await w.stop();
  });

  it('a parked session in a terminal a person opened: its agent ends after the turn it parked from, even one seen to start late; it stays listed parked and keeps its own rules #PL-14 #PL-9', async () => {
    const busy = () => Object.assign(new Error('box-a: a turn runs in herdr w1:p3'), { code: 'session_busy' });
    const box = boxA({ closeValue: { tab: 'closed' }, closeErrors: [busy()] });
    const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const owner: Origin = { kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'device_only', via: 'test', adapter: 'test' };
    const key = 'observe:m_aaaaaaaaaaaaaaaaaaaa/uuid-parked';
    await box.kernel().lanes.open(key, '@box-a/claude', { eager: true });
    await until(() => box.fake.sessions.length > 0);
    const observe: ObserveDeclaration = { input: 'pane', answers: 'none', interrupt: 'none', fidelity: 'transcript', where: 'herdr w1:p3', pane: PANE };
    const session = box.fake.sessions.at(-1)!;
    session.queue.push({ ts: Date.now(), level: 'detail', audience: 'status', durability: 'durable', body: { t: 'session.bound', nativeId: 'uuid-parked', observe } });
    await until(() => w.gw.hub.log.read(key, 0).some((e) => e.body.t === 'session.bound'));
    const rules = (w.gw as unknown as { revokeSessionRules(k: string, why: string): void });
    const revoked: string[] = [];
    const orig = rules.revokeSessionRules.bind(w.gw);
    rules.revokeSessionRules = (k: string, why: string) => {
      revoked.push(`${k} ${why}`);
      orig(k, why);
    };
    const r = await w.gw.retireSession({ sessionKey: key, line: 'waits on the device sign-in', park: 'the owner signs in on the device' }, { origin: owner });
    expect(r).toMatchObject({ ok: true, value: { state: 'parked', parked: { because: 'owner' }, close: { state: 'pending', code: 'session_busy' } } });
    expect(box.closed).toHaveLength(1);
    // The turn it parked from, seen to start only now, then ending: the parking stays and its agent ends.
    session.queue.push({ ts: Date.now(), turnId: 'turn_p1', level: 'summary', audience: 'status', durability: 'durable', body: { t: 'turn.started', turnId: 'turn_p1', inputIds: [], replyRoute: null } });
    session.queue.push({ ts: Date.now(), turnId: 'turn_p1', level: 'summary', audience: 'status', durability: 'durable', body: { t: 'turn.completed', turnId: 'turn_p1', status: 'completed' } });
    await until(() => box.closed.length === 2);
    expect(box.closed.map((c) => c.opts)).toEqual([0, 1].map(() => expect.objectContaining({ why: 'archive' })));
    expect(w.gw.index.archivedAt(key)).toBeUndefined();
    expect(w.gw.parkedOf(key)).toMatchObject({ line: 'waits on the device sign-in', waitsOn: 'owner' });
    expect(revoked.filter((x) => x.startsWith(key))).toEqual([]);
    await w.stop();
  });

  it('closing a tab, or a reset that closes it, keeps the session live and every medium of its inputs: a tab close is not an archive #MD-2 #PL-9', async () => {
    const box = boxA({ mode: 'input' });
    const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]), gateway: { blobRetention: { putAwayDelayMs: 0, sweepEveryMs: 0 } } });
    const c = await w.client();
    const photo = await w.gw.blobs.put(Buffer.from('a photo for a tab'), { mime: 'image/jpeg' });
    const key = (await c.createSession({ machine: 'box-a', pane: true, input: { content: [{ type: 'text', text: 'look' }, { type: 'image', ref: photo, mime: 'image/jpeg' }] } })).sessionKey;
    await until(() => w.gw.hub.log.read(key, 0).some((e) => e.body.t === 'turn.completed'));

    await box.kernel().lanes.open(key, 'coder', { reset: true });
    await until(() => box.closed.length === 1);
    const owner: Origin = { kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'device_only', via: 'test', adapter: 'test' };
    expect(await w.gw.closeSession(key, { why: 'close' }, owner)).toMatchObject({ ok: true });
    expect(box.closed.length).toBe(2);
    await new Promise((r) => setTimeout(r, 100));
    expect(await w.gw.blobs.stat(photo)).toBeDefined();
    await w.stop();
  });

  it('start-time tab refusal falls back to headless with paneSkipped for default, explicit pane:true, local executor, and event-started sessions; only pane:required fails; no_workspace falls back before trying #PL-9', async () => {
    // 1. Machine reports pane.state = 'no_workspace': default falls back before trying tab create; required refuses.
    const noWs = boxA({ herdr: 'no_workspace', pane: { mux: 'herdr', state: 'no_workspace', servers: ['default'], default: 'pane', kinds: ['claude-code'] } });
    const wNoWs = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, noWs.module]) });
    const cNoWs = await wNoWs.client();
    const defNoWs = await cNoWs.createSession({ machine: 'box-a', declares: ['session.pane'], input: hi });
    expect(defNoWs).toMatchObject({
      created: true,
      hosting: 'headless',
      paneSkipped: { reason: 'no_workspace', message: expect.stringContaining('no workspace') },
    });
    expect(defNoWs.paneStart).toBeUndefined();
    await until(() => wNoWs.gw.hub.log.read(defNoWs.sessionKey, 0).some((e) => e.body.t === 'turn.completed' && e.body.status === 'completed'));
    expect(noWs.opened.every((o) => o.pane === undefined)).toBe(true);
    await expect(cNoWs.createSession({ machine: 'box-a', pane: 'required', input: hi })).rejects.toMatchObject({ code: 'herdr_unavailable' });

    // 2. Stand-in passes place.check (pane.state = 'ready') but refuses tab create at start time:
    //    - machine default (`pane.default: 'pane'`) falls back to headless with paneSkipped and completes the turn!
    //    - explicit `pane: true` falls back to headless with paneSkipped and completes the turn!
    //    - `pane: 'required'` fails with paneStart.state = 'failed' and does NOT fall back!
    const refusing = boxA({ mode: 'fail', pane: { mux: 'herdr', state: 'ready', servers: ['default'], default: 'pane', kinds: ['claude-code'] } });
    const wRefuse = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, refusing.module]) });
    const cRefuse = await wRefuse.client();

    const byDefault = await cRefuse.createSession({ machine: 'box-a', declares: ['session.pane'], input: hi });
    expect(byDefault).toMatchObject({
      created: true,
      hosting: 'headless',
      paneSkipped: { reason: 'pane_start_failed', message: expect.stringContaining('started headless') },
      placement: { machine: 'box-a', hosting: 'headless' },
    });
    expect(byDefault.paneStart).toBeUndefined();
    await until(() => wRefuse.gw.hub.log.read(byDefault.sessionKey, 0).some((e) => e.body.t === 'turn.completed' && e.body.status === 'completed'));
    // First attempt tried pane, fallback retried headless on a new generation.
    const defOpens = refusing.opened.filter((o) => o.args.sessionKey === byDefault.sessionKey);
    expect(defOpens).toHaveLength(2);
    expect(defOpens[0]!.pane).toBeDefined();
    expect(defOpens[1]!.pane).toBeUndefined();
    expect(defOpens[1]!.args.generation).toBeGreaterThan(defOpens[0]!.args.generation);

    const byExplicit = await cRefuse.createSession({ machine: 'box-a', pane: true, input: hi });
    expect(byExplicit).toMatchObject({
      created: true,
      hosting: 'headless',
      paneSkipped: { reason: 'pane_start_failed', message: expect.stringContaining('started headless') },
    });
    await until(() => wRefuse.gw.hub.log.read(byExplicit.sessionKey, 0).some((e) => e.body.t === 'turn.completed' && e.body.status === 'completed'));

    const byRequired = await cRefuse.createSession({ machine: 'box-a', pane: 'required', input: hi });
    expect(byRequired).toMatchObject({
      created: true,
      hosting: 'pane',
      paneStart: { state: 'failed', error: { code: 'pane_start_failed' } },
    });
    expect(wRefuse.gw.hub.log.read(byRequired.sessionKey, 0).some((e) => e.body.t === 'turn.completed')).toBe(false);

    // 3. Event-started session (inbound chat message via laneAfterClose -> ensureDefaultPanePlacement) when tab create is refused at start time:
    //    falls back to headless and completes the turn!
    const evBox = boxA({ name: 'local', mode: 'fail', pane: { mux: 'herdr', state: 'ready', servers: ['default'], default: 'pane', kinds: ['claude-code'] } });
    const wEv = await daemon({
      raw: raw(),
      moduleRegistry: new ModuleRegistry([...builtinModules.modules, evBox.module]),
    });
    await wEv.chat.inject({
      sender: { channelUserId: 'alice', evidence: 'platform_signed' },
      text: 'hello from event',
    });
    await until(() =>
      wEv.gw
        .sessions()
        .some((s) => wEv.gw.hub.log.read(s.sessionKey, 0).some((e) => e.body.t === 'turn.completed' && e.body.status === 'completed')),
    );
    const evSession = wEv.gw.sessions().find((s) => wEv.gw.hub.log.read(s.sessionKey, 0).some((e) => e.body.t === 'turn.completed' && e.body.status === 'completed'))!;
    expect(wEv.gw.placement(evSession.sessionKey)).toMatchObject({ machine: 'local', hosting: 'headless', harness: { instance: 'cc' } });
    expect(evBox.opened.some((o) => o.args.sessionKey === evSession.sessionKey && o.pane !== undefined)).toBe(true);

    // 4. Local machine (`local` executor pane-only instance) falls back cleanly to in-process local headless when tab create fails.
    const localBox = boxA({ name: 'local', mode: 'fail', pane: { mux: 'herdr', state: 'ready', servers: ['default'], default: 'pane', kinds: ['claude-code'] } });
    const wLocal = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, localBox.module]) });
    const cLocal = await wLocal.client();
    const localCreate = await cLocal.createSession({ machine: 'local', declares: ['session.pane'], input: hi });
    expect(localCreate).toMatchObject({
      created: true,
      hosting: 'headless',
      paneSkipped: { reason: 'pane_start_failed', message: expect.stringContaining('started headless') },
      placement: { machine: 'local', hosting: 'headless' },
    });
    await until(() => wLocal.gw.hub.log.read(localCreate.sessionKey, 0).some((e) => e.body.t === 'turn.completed' && e.body.status === 'completed'));
  });

  it('startup screen card on CLI-created and event-started pane sessions reaches inbox and io.rules channels (origin: hosted), waits with no deadline, completes turn when answered, propagates agent startupPolicy, and falls back to headless on missing program #PL-9 #OV-5', async () => {
    const receivedDecisions: Array<{ sessionKey: string; requestId: string; decision: Decision }> = [];
    const openedPanes: Array<{ sessionKey: string; pane: { label?: string; startupPolicy?: PaneStartupPolicy } | undefined }> = [];
    const startupFake = new FakeHarness(async (t) => {
      const entry = openedPanes.at(-1);
      const pane = entry?.pane;
      const sessionKey = entry?.sessionKey ?? '';
      if (pane) {
        if (pane.startupPolicy?.trust === 'ask' || (pane.startupPolicy?.trust !== 'auto' && pane.startupPolicy?.trustRoots !== undefined)) {
          t.emit({
            t: 'session.bound',
            nativeId: `pending:startup-${openedPanes.length}`,
            observe: {
              input: 'none',
              answers: 'screen',
              interrupt: 'none',
              fidelity: 'transcript',
              where: 'herdr w1:p3',
              pane: PANE,
              origin: 'pane',
              starting: true,
              note: 'answer the screen in herdr w1:p3 first',
            },
          });
          const reqId = `m:uuid-startup-${openedPanes.length}:abcdef01:${t.turnId.slice(-6)}`;
          t.emit({
            t: 'request.opened',
            requestId: reqId,
            kind: 'question',
            title: 'Claude Code asks in herdr w1:p3: Quick safety check: Is this a project you created or one you trust?',
            risk: {},
            inputPreview: 'Accessing workspace:\n/workspace/app\nClaude Code will be able to read, edit, and execute files here.',
            questions: [
              {
                id: 'menu',
                text: 'Quick safety check: Is this a project you created or one you trust?',
                header: 'Accessing workspace:',
                options: [{ label: 'No, exit' }, { label: 'Yes, I trust this folder' }],
              },
            ],
            allowedDecisions: ['answer', 'deny'],
            allowAlways: false,
            defaultDeny: false,
          });
          const d = await t.waitDecision(reqId);
          receivedDecisions.push({ sessionKey, requestId: reqId, decision: d });
        }
        t.emit({
          t: 'session.bound',
          nativeId: `uuid-startup-${openedPanes.length}`,
          observe: {
            input: 'pane',
            answers: 'screen',
            interrupt: 'keys',
            fidelity: 'transcript',
            where: 'herdr w1:p3',
            pane: PANE,
            origin: 'pane',
            note: 'messages are typed into herdr w1:p3',
          },
        });
      }
      t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
    });

    const machine: PlacementMachine = {
      name: 'box-a',
      self: false,
      hostname: 'box-a.example',
      state: 'ready',
      kinds: ['claude-code'],
      defaultCwd: '/workspace/app',
      features: ['query', 'pane', 'pane.startupPolicy', 'respond', 'observe.panes'],
      instances: [{ target: 'claude', kind: 'claude-code' }],
      pane: { mux: 'herdr', state: 'ready', servers: ['default'], default: 'pane', kinds: ['claude-code'] },
      observed: [],
    };
    const mod: ModuleManifest = {
      id: 'box-startup',
      kind: 'feature',
      setup: () => ({
        placement: {
          machines: () => [machine],
          adapterFor: (m, target, x): HarnessAdapter => ({
            id: `@${m}/${target}`,
            probe: () => startupFake.probe(),
            open: async (args) => {
              openedPanes.push({ sessionKey: args.sessionKey, pane: x.paneOf?.(args.sessionKey) });
              return startupFake.open(args);
            },
            placeOf: (key): HarnessPlace => ({
              machine: m,
              machineId: 'm_aaaaaaaaaaaaaaaaaaaa',
              hostname: 'box-a.example',
              target,
              kind: 'claude-code',
              cwd: x.cwdOf(key) ?? '/workspace/app',
            }),
          }),
          query: async () => ({ cwd: '/workspace/app', target: 'claude', kind: 'claude-code', pane: { state: 'ready', server: 'default' } }),
        },
      }),
    };

    const notifyCh = new FakeChannel('notify-ch');
    const w = await daemon({
      raw: {
        ...raw(),
        harnesses: {
          cc: { use: 'claude-code', run: { model: 'sonnet' } },
          remoteBox: { use: 'remote', machine: 'box-a', target: 'claude' },
        },
        agents: {
          coder: {
            harness: 'remoteBox',
            startupPolicy: { trustRoots: ['~/repos'], cosmetic: 'ask' },
          },
          autoCoder: {
            harness: 'remoteBox',
            cwd: '/workspace/brand-new-dir',
          },
        },
        policy: { owners: ['fake:alice'] },
        rules: [
          {
            id: 'hosted-requests-to-channel',
            on: ['request'],
            steps: [{ after: '0s', target: { kind: 'channel', channel: 'notify-ch', account: 'default', conversationId: 'owner-dm' }, standing: 'answer' }],
          },
        ],
      },
      moreChannels: [notifyCh],
      moduleRegistry: new ModuleRegistry([...builtinModules.modules, mod]),
    });
    const c = await w.client();

    // 1. CLI-created session meets startup screen -> waiting + inbox request + io.rules channel delivery + agent startupPolicy passed.
    const created = await c.createSession({ machine: 'box-a', declares: ['session.pane'], input: hi });
    expect(created).toMatchObject({ hosting: 'pane', paneStart: { state: 'waiting', pane: PANE } });
    expect(w.gw.placement(created.sessionKey)).toMatchObject({ running: true, hosting: 'pane', pane: PANE });
    expect(openedPanes.find((x) => x.sessionKey === created.sessionKey)?.pane?.startupPolicy).toEqual({
      trustRoots: ['~/repos'],
      cosmetic: 'ask',
    });

    await until(() => w.gw.requestsList({ kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'platform_signed', via: 'fake', adapter: 'fake' }).ok &&
      ((w.gw.requestsList({ kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'platform_signed', via: 'fake', adapter: 'fake' }) as { ok: true; value: { requests: Array<{ sessionKey: string }> } }).value.requests.some((r) => r.sessionKey === created.sessionKey)));
    const cliInbox = (w.gw.requestsList({ kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'platform_signed', via: 'fake', adapter: 'fake' }) as { ok: true; value: { requests: Array<Record<string, unknown>> } }).value.requests.find((r) => r.sessionKey === created.sessionKey)!;
    expect(cliInbox).toMatchObject({
      sessionKey: created.sessionKey,
      kind: 'question',
      answerable: true,
      allowedDecisions: ['answer', 'deny'],
      title: expect.stringContaining('Claude Code'),
      inputPreview: expect.stringContaining('/workspace/app'),
    });
    expect(cliInbox.expiresAt).toBeUndefined();
    expect(cliInbox.defaultAt).toBeUndefined();
    await until(() => notifyCh.sent.some((m) => m.msg.text.includes('Claude Code') || m.msg.text.includes('Quick safety check')));

    const resolved1 = await w.gw.command(
      { type: 'resolve', sessionKey: created.sessionKey, requestId: String(cliInbox.requestId), decision: { kind: 'answer', answers: { menu: 'Yes, I trust this folder' } } },
      { kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'platform_signed', via: 'fake', adapter: 'fake' },
    );
    expect(resolved1).toMatchObject({ ok: true });
    await until(() => w.gw.hub.log.read(created.sessionKey, 0).some((e) => e.body.t === 'turn.completed' && e.body.status === 'completed'));
    expect(receivedDecisions.find((d) => d.sessionKey === created.sessionKey)?.decision).toEqual({
      kind: 'answer',
      answers: { menu: 'Yes, I trust this folder' },
    });

    // 2. Event-started session (no person at CLI: system event via Gateway.laneAfterClose -> ensureDefaultPanePlacement)
    //    meets the exact same startup screen -> becomes the exact same answerable request in inbox AND rules' channel!
    const sentBeforeEvent = notifyCh.sent.length;
    const eventKey = 's:coder:event-wake-1';
    const eventLane = await w.gw.laneAfterClose(eventKey, 'coder');
    const eventInput = await eventLane.command({
      type: 'input',
      sessionKey: eventKey,
      input: {
        inputId: 'in_ev_1',
        ts: Date.now(),
        content: [{ type: 'text', text: 'Answer with the single word: ok' }],
        origin: { kind: 'system', adapter: 'timer', via: 'timer', evidence: 'local_process' },
        replyRoute: null,
        channelContext: { kind: 'system' },
      },
      mode: 'queue',
    });
    expect(eventInput).toMatchObject({ ok: true });

    const ownerOrigin: Origin = { kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'platform_signed', via: 'fake', adapter: 'fake' };
    await until(() => {
      const r = w.gw.requestsList(ownerOrigin);
      return r.ok && (r.value as { requests: Array<{ sessionKey: string }> }).requests.some((x) => x.sessionKey === eventKey);
    });
    const evInbox = ((w.gw.requestsList(ownerOrigin) as { ok: true; value: { requests: Array<Record<string, unknown>> } }).value.requests).find((x) => x.sessionKey === eventKey)!;
    expect(evInbox).toMatchObject({
      sessionKey: eventKey,
      kind: 'question',
      answerable: true,
      allowedDecisions: ['answer', 'deny'],
      title: expect.stringContaining('Claude Code'),
      inputPreview: expect.stringContaining('/workspace/app'),
    });
    expect(evInbox.expiresAt).toBeUndefined();
    expect(evInbox.defaultAt).toBeUndefined();
    await until(() => notifyCh.sent.length > sentBeforeEvent);

    const resolved2 = await w.gw.command(
      { type: 'resolve', sessionKey: eventKey, requestId: String(evInbox.requestId), decision: { kind: 'answer', answers: { menu: 'Yes, I trust this folder' } } },
      ownerOrigin,
    );
    expect(resolved2).toMatchObject({ ok: true });
    await until(() => w.gw.hub.log.read(eventKey, 0).some((e) => e.body.t === 'turn.completed' && e.body.status === 'completed'));

    // 2b. Event-started session in a new directory with NO startupPolicy: runs in a pane without opening any request.
    const autoEventKey = 's:autoCoder:event-new-dir-1';
    const autoEventLane = await w.gw.laneAfterClose(autoEventKey, 'autoCoder');
    const autoEventInput = await autoEventLane.command({
      type: 'input',
      sessionKey: autoEventKey,
      input: {
        inputId: 'in_ev_auto_1',
        ts: Date.now(),
        content: [{ type: 'text', text: 'Answer with the single word: ok' }],
        origin: { kind: 'system', adapter: 'timer', via: 'timer', evidence: 'local_process' },
        replyRoute: null,
        channelContext: { kind: 'system' },
      },
      mode: 'queue',
    });
    expect(autoEventInput).toMatchObject({ ok: true });
    await until(() => w.gw.hub.log.read(autoEventKey, 0).some((e) => e.body.t === 'turn.completed' && e.body.status === 'completed'));
    expect(openedPanes.find((x) => x.sessionKey === autoEventKey)?.pane?.startupPolicy).toBeUndefined();
    expect(w.gw.hub.log.read(autoEventKey, 0).filter((e) => e.body.t === 'request.opened')).toEqual([]);

    // 3. True startup failure (missing program binary -> pane_start_failed with reason: program_missing):
    //    default falls back to headless with paneSkipped; --pane-required fails with pane_start_failed!
    const missingBinOpens: Array<{ sessionKey: string; pane: unknown }> = [];
    const missingFake = new FakeHarness(async (t) => {
      t.emit({ t: 'text.snapshot', text: 'headless ok', final: true }, { audience: 'answer' });
    });
    const missingMod: ModuleManifest = {
      id: 'box-missing-bin',
      kind: 'feature',
      setup: () => ({
        placement: {
          machines: () => [{ ...machine, name: 'box-missing' }],
          adapterFor: (m, target, x): HarnessAdapter => ({
            id: `@${m}/${target}`,
            probe: () => missingFake.probe(),
            open: async (args) => {
              const pane = x.paneOf?.(args.sessionKey);
              missingBinOpens.push({ sessionKey: args.sessionKey, pane });
              if (pane) {
                throw Object.assign(new Error('box-missing: no claude on this machine\'s PATH for claude'), {
                  code: 'pane_start_failed',
                  detail: { step: 'launch', reason: 'program_missing' },
                });
              }
              return missingFake.open(args);
            },
            placeOf: (key): HarnessPlace => ({ machine: m, machineId: 'm_bbbbbbbbbbbbbbbbbbbb', hostname: 'box-missing.example', target, kind: 'claude-code', cwd: x.cwdOf(key) ?? '~' }),
          }),
          query: async () => ({ cwd: '~', target: 'claude', kind: 'claude-code', pane: { state: 'ready', server: 'default' } }),
        },
      }),
    };
    const wMiss = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, missingMod]) });
    const cMiss = await wMiss.client();
    const fallbackDef = await cMiss.createSession({ machine: 'box-missing', declares: ['session.pane'], input: hi });
    expect(fallbackDef).toMatchObject({
      created: true,
      hosting: 'headless',
      paneSkipped: { reason: 'program_missing', message: expect.stringContaining('no claude on this machine') },
    });
    await until(() => wMiss.gw.hub.log.read(fallbackDef.sessionKey, 0).some((e) => e.body.t === 'turn.completed' && e.body.status === 'completed'));

    const requiredMiss = await cMiss.createSession({ machine: 'box-missing', pane: 'required', input: hi });
    expect(requiredMiss).toMatchObject({
      created: true,
      hosting: 'pane',
      paneStart: { state: 'failed', error: { code: 'pane_start_failed', message: expect.stringContaining('no claude') } },
    });
  });

  it('pending pane-hosted session (processLive() === false) reports harnessOpen() === false, omits deleted pane, sets running: false and idle/no_active_turn, leaves session.config.set unfrozen, and recovers when live session.bound arrives #PL-9', async () => {
    let live = true;
    let pushEvent: ((ev: HarnessEvent) => void) | undefined;
    let closeStream: (() => void) | undefined;
    const pendingBox = (): ModuleManifest => ({
      id: 'pending-box',
      kind: 'feature',
      setup: () => ({
        placement: {
          machines: () => [
            {
              name: 'box-a',
              self: false,
              hostname: 'box-a.example',
              state: 'ready',
              kinds: ['claude-code'],
              defaultCwd: '~',
              features: ['query', 'pane'],
              instances: [{ target: 'claude', kind: 'claude-code' }],
              pane: { ...READY, default: 'pane' },
              observed: [],
            },
          ],
          adapterFor: (m: string, target: string): HarnessAdapter => ({
            id: `@${m}/${target}`,
            probe: async () => ({
              version: '1.0',
              caps: { steer: 'none', interrupt: true, approvals: true, questions: true, tokenDeltas: false, cancelQueued: false, injectWithoutTurn: false, resume: true, switchModelMidSession: true, switchProfileMidSession: true },
            }),
            open: async (args) => {
              const queue: HarnessEvent[] = [];
              let wake: (() => void) | undefined;
              let done = false;
              pushEvent = (ev) => {
                queue.push(ev);
                const w = wake;
                wake = undefined;
                w?.();
              };
              closeStream = () => {
                done = true;
                const w = wake;
                wake = undefined;
                w?.();
              };
              const session: HarnessSession = {
                nativeId: () => 'm_a/nat-closed',
                processLive: () => live,
                startTurn: async (turnId, inputs) => {
                  const text = inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
                  if (args.resume === undefined) {
                    pushEvent!({ ts: Date.now(), level: 'detail', audience: 'status', durability: 'durable', body: { t: 'session.bound', nativeId: 'm_a/nat-closed', observe: { input: 'none', answers: 'none', interrupt: 'none', fidelity: 'transcript', where: 'herdr w1:p9', pane: PANE, origin: 'pane' } } });
                  }
                  pushEvent!({ ts: Date.now(), turnId, level: 'detail', audience: 'status', durability: 'durable', body: { t: 'turn.started', turnId, inputIds: inputs.map((i) => i.inputId), replyRoute: null } });
                  pushEvent!({ ts: Date.now(), turnId, level: 'primary', audience: 'answer', durability: 'durable', body: { t: 'text.snapshot', text: `echo: ${text}`, final: true } });
                  pushEvent!({ ts: Date.now(), turnId, level: 'detail', audience: 'status', durability: 'durable', body: { t: 'turn.completed', turnId, status: 'completed' } });
                },
                steer: async () => 'not_steerable',
                interrupt: async () => {},
                respond: async () => {},
                close: async () => closeStream?.(),
                events: {
                  [Symbol.asyncIterator]: async function* () {
                    for (;;) {
                      if (queue.length > 0) {
                        yield queue.shift()!;
                        continue;
                      }
                      if (done) return;
                      await new Promise<void>((r) => (wake = r));
                    }
                  },
                },
              };
              return session;
            },
            placeOf: (): HarnessPlace => ({ machine: 'box-a', machineId: 'm_a', hostname: 'box-a.example', target, kind: 'claude-code', cwd: '/work/proj' }),
          }),
          query: async () => ({ cwd: '/work/proj', target: 'claude', kind: 'claude-code', pane: { state: 'ready', server: 'default' } }),
        },
      }),
    });

    const dir = tmp();
    const w1 = await daemon({
      dir,
      raw: raw(),
      moduleRegistry: new ModuleRegistry([...builtinModules.modules, pendingBox()]),
    });
    const c1 = await w1.client();
    const created = await c1.createSession({ machine: 'box-a', pane: true, input: hi });
    const key = created.sessionKey;
    await until(() => w1.gw.hub.log.read(key, 0).some((e) => e.body.t === 'turn.completed'));
    await w1.stop();

    // Restart with the pane exited (`processLive() === false`, simulating `paneStart: { state: 'pending' }` on reopen).
    live = false;
    const w2 = await daemon({
      dir,
      raw: raw(),
      moduleRegistry: new ModuleRegistry([...builtinModules.modules, pendingBox()]),
    });
    const c2 = await w2.client();
    await until(() => w2.gw.lanes.has(key));
    expect(w2.gw.lanes.get(key)?.harnessOpen()).toBe(false);
    const placedPending = w2.gw.placement(key);
    expect(placedPending.pane).toBeUndefined();
    expect(placedPending.running).toBe(false);
    const listedPending = (await c2.sessions()).find((s) => s.sessionKey === key)!;
    expect(listedPending.resolvedState).toMatchObject({ phase: 'idle', reason: 'no_active_turn' });
    // Config changes remain allowed (not frozen) while pending without a live pane process.
    const cfgRes = await frame(c2, { type: 'session.config.set', opId: 'cfg-pending-1', sessionKey: key, model: 'id:claude-opus-4' });
    expect(cfgRes).toMatchObject({ ok: true, value: { modelId: 'claude-opus-4' } });

    // Once the next turn launches a tab and emits a live session.bound with pane, processLive() & harnessOpen() recover.
    live = true;
    pushEvent!({
      ts: Date.now(),
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      body: { t: 'session.bound', nativeId: 'm_a/nat-closed', observe: { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript', where: 'herdr w1:p3', pane: PANE, origin: 'pane' } },
    });
    await until(() => w2.gw.lanes.get(key)?.harnessOpen() === true);
    expect(w2.gw.placement(key)).toMatchObject({ hosting: 'pane', pane: PANE, running: true });
    closeStream?.();
  });
});

describe('decision 68: one hosting and one running for every terminal UI, whoever started it', () => {
  /** A terminal agent a person opened by hand in herdr pane w1:p4 of box-a, followed there (a module agent on its observe instance, as the executors module follows one). */
  const personPane = { mux: 'herdr', server: 'default', id: 'w1:p4' };
  function watched(box: ReturnType<typeof boxA>): ModuleManifest {
    const fake = new FakeHarness(async (t) => {
      t.emit({ t: 'session.bound', nativeId: 'native-by-hand', observe: { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript', where: 'herdr w1:p4', pane: personPane } });
      t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
    });
    const adapter: HarnessAdapter = {
      id: '@box-a/observe-claude',
      probe: () => fake.probe(),
      open: (args) => fake.open(args),
      placeOf: (): HarnessPlace => ({ machine: 'box-a', machineId: 'm_aaaaaaaaaaaaaaaaaaaa', hostname: box.machine.hostname!, target: 'observe-claude', kind: 'claude-code', cwd: '~/src/app' }),
    };
    return { id: 'watched', kind: 'feature', setup: (k) => ({ start: async () => k.agents.provide('watched', adapter) }) };
  }
  /** The executor's pane scan (`observe.panes`): every live terminal UI, the one it started in a tab joined to its session by the host. */
  const listed = (sessionKey: string, nativeId: string, pane: typeof PANE, ref: string) => ({ ref, kind: 'claude-code', startedAt: 1, where: { mux: 'herdr', server: 'default', pane: pane.id }, pane, hosting: 'pane' as const, nativeId, conversationId: nativeId, state: 'idle', bound: true, sessionKey });
  const handResume = (box: ReturnType<typeof boxA>, key: string) =>
    box.fake.sessions.find((s) => s.args.sessionKey === key)!.queue.push({
      ts: Date.now(),
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      // The binding re-declares without the launch marker: a person resumed the conversation by hand in the tab.
      body: { t: 'session.bound', nativeId: 'uuid-on-box-a', observe: { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript', where: 'herdr w1:p3', pane: PANE } },
    });

  it('a hand resume of a tab agents-io opened stays pane, started by the host; a terminal a person opened in herdr is pane too, started by a person, with no observed in placement or caps; aio info says the same hosting word for both with no (adopted) #PL-1 #PL-9 #SI-3', async () => {
    const box = boxA({ features: ['query', 'pane', 'observe.panes'] });
    const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module, watched(box)]) });
    const c = await w.client();
    // (a) agents-io's tab, then a hand resume in it: the lane is open, no `aio tui` holds it.
    const a = await c.createSession({ machine: 'box-a', pane: true, input: hi });
    await until(() => w.gw.hub.log.read(a.sessionKey, 0).some((e) => e.body.t === 'turn.completed'));
    handResume(box, a.sessionKey);
    await until(() => w.gw.hub.log.read(a.sessionKey, 0).filter((e) => e.body.t === 'session.bound').length >= 2);
    expect(w.gw.lanes.get(a.sessionKey)?.harnessOpen()).toBe(true);
    // (b) a terminal a person opened by hand in herdr, listed on its machine, then followed here.
    box.machine.observed = [listed('watched:one', 'native-by-hand', personPane, 'd_bbbbbbbbbb')];
    await c.input('watched:one', 'hi');
    await until(() => w.gw.hub.log.read('watched:one', 0).some((e) => e.body.t === 'turn.completed'));
    box.machine.observed = [listed(a.sessionKey, 'uuid-on-box-a', PANE, 'd_aaaaaaaaaa'), listed('watched:one', 'native-by-hand', personPane, 'd_bbbbbbbbbb')];

    const host = w.gw.sessions().find((s) => s.sessionKey === a.sessionKey)!;
    const person = w.gw.sessions().find((s) => s.sessionKey === 'watched:one')!;
    expect(host.placement).toMatchObject({ machine: 'box-a', hosting: 'pane', startedBy: 'host', running: true, pane: PANE });
    expect(person.placement).toMatchObject({ machine: 'box-a', hosting: 'pane', startedBy: 'person', running: true, pane: personPane });
    for (const s of [host, person]) {
      expect(s.placement).not.toHaveProperty('observed');
      if (s.caps) expect(s.caps).not.toHaveProperty('observed');
    }
    // Who started it changes no other word: the same column for both but the pane.
    expect(placementColumn(host.placement!)).toMatch(/^box-a:~\/src\/app claude-code.* · pane herdr w1:p3$/);
    expect(placementColumn(person.placement!)).toMatch(/^box-a:~\/src\/app claude-code · pane herdr w1:p4$/);

    // (d) `aio info`: one hosting word for both, who started it on the `started` line only.
    const machineLine = async (key: string) => {
      const out = (await cli(['info', key, '--socket', w.config.socketPath])).out;
      expect(out).not.toContain('(adopted)');
      return { machine: out.split('\n').find((l) => l.startsWith('machine '))!, started: out.split('\n').find((l) => l.startsWith('started '))! };
    };
    const ih = await machineLine(a.sessionKey);
    const ip = await machineLine('watched:one');
    expect(ih.machine).toBe('machine    box-a · pane · running');
    expect(ip.machine).toBe(ih.machine);
    expect(ih.started).toContain(' by agents-io');
    expect(ip.started).toContain(' by hand');
  });

  it('a tab agents-io opened whose lane closed on its idle timeout runs while its machine still lists it; gone from the list it does not #SI-7 #PL-9', async () => {
    const box = boxA({ features: ['query', 'pane', 'observe.panes'] });
    const w = await daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]) });
    const c = await w.client();
    const a = await c.createSession({ machine: 'box-a', pane: true, input: hi });
    await until(() => w.gw.hub.log.read(a.sessionKey, 0).some((e) => e.body.t === 'turn.completed'));
    box.machine.observed = [listed(a.sessionKey, 'uuid-on-box-a', PANE, 'd_aaaaaaaaaa')];
    expect(w.gw.placement(a.sessionKey)).toMatchObject({ hosting: 'pane', running: true });
    const gw = w.gw as unknown as { lanes: Map<string, { harnessOpen(): boolean }>; closeLane(key: string, lane: unknown, reason: string): Promise<void> };
    await gw.closeLane(a.sessionKey, gw.lanes.get(a.sessionKey), 'idle');
    expect(gw.lanes.get(a.sessionKey)?.harnessOpen() ?? false).toBe(false);
    // The agent still runs in its tab: the executor's pane scan says so, not the lane.
    expect(w.gw.placement(a.sessionKey)).toMatchObject({ hosting: 'pane', running: true, pane: PANE });
    // A native-id join on a different server cannot reopen the driven binding.
    const current = box.machine.observed[0]!;
    box.machine.observed = [{ ...current, pane: { ...PANE, server: 'muster' }, where: { ...current.where, server: 'muster' } }];
    const conflict = w.gw.placement(a.sessionKey);
    expect(conflict).not.toHaveProperty('running');
    expect(conflict).not.toHaveProperty('pane');
    expect(conflict).not.toHaveProperty('tab');
    expect(await box.kernel().reopenDrivenPane!(a.sessionKey)).toBe(false);
    expect(box.opened).toHaveLength(1);
    box.machine.observed = [current];
    expect(await box.kernel().reopenDrivenPane!(a.sessionKey)).toBe(true);
    expect(box.opened).toHaveLength(2);
    // Matched by its conversation too, before the host joined the entry to its key.
    box.machine.observed = [{ ...listed(a.sessionKey, 'uuid-on-box-a', PANE, 'd_aaaaaaaaaa'), sessionKey: undefined }];
    expect(w.gw.placement(a.sessionKey).running).toBe(true);
    box.machine.observed = [];
    expect(w.gw.placement(a.sessionKey)).toMatchObject({ hosting: 'pane', running: false });
    expect(w.gw.placement(a.sessionKey)).not.toHaveProperty('pane');
  });
});

describe('standalone session titles #SI-2 #PL-9', () => {
  const input = (text: string) => ({ content: [{ type: 'text' as const, text }] });
  const setup = async (dir?: string) => {
    const box = boxA({ mode: 'input', pane: { ...READY, default: 'pane' }, managed: true, pendingFirst: true });
    const w = await daemon({
      dir,
      raw: { ...raw(), agents: { coder: { harness: 'cc' }, xm: { harness: 'cc' }, assistant: { harness: 'cc' } } },
      moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]),
    });
    const c = await w.client();
    const info = (key: string) => w.gw.sessions().find(s => s.sessionKey === key);
    const settled = async (key: string, n = 1) => until(() =>
      w.gw.hub.log.read(key, 0).filter(e => e.body.t === 'turn.completed').length >= n && info(key)?.state === 'idle');
    const reporter = (key: string) => {
      const bound = w.gw.hub.log.read(key, 0).findLast(e => e.body.t === 'session.bound' && e.body.observe?.labelId)!;
      return (title: string, labelId = 'owned-tab', nativeId = 'uuid-on-box-a', generationOffset = 0) =>
        w.gw.hub.append(key, { ts: Date.now(), level: 'debug', audience: 'internal', durability: 'durable', harness: bound.harness, generation: bound.generation + generationOffset,
          body: { t: 'session.ready', nativeId, nativeTitle: { labelId, title } } });
    };
    return { w, c, box, info, settled, reporter };
  };

  it('keeps harness commands and stock names out of automatic titles and owned tabs #SI-2 #PL-9', async () => {
    const { c, box, info, settled, reporter } = await setup();
    const { sessionKey: key } = await c.createSession({ agent: 'assistant', machine: 'box-a', pane: true,
      input: input('codex resume 1234\nDo not use this line') });
    await settled(key);
    const report = reporter(key);
    for (const candidate of ['OpenAI Codex', 'CoDeX', 'Claude', 'CLAUDE  CODE', 'Antigravity CLI', 'AGY',
      'Gemini CLI', 'OpenCode', 'claude review', 'agy chat', 'antigravity run', 'gemini help', 'opencode run test']) {
      report(candidate);
      expect(info(key)?.title, candidate).toBeUndefined();
    }
    expect(box.labels).toEqual([]);
    await c.input(key, 'please check Codex');
    await settled(key, 2);
    expect(info(key)).toMatchObject({ title: 'please check Codex', titleSource: 'first_message' });
    expect(box.labels.at(-1)?.label).toBe('please check Codex');
    reporter(key)('请检查 Claude Code 的启动时间');
    expect(info(key)).toMatchObject({ title: '请检查 Claude Code 的启动时间', titleSource: 'native' });
    expect(box.labels.at(-1)?.label).toBe('请检查 Claude Code 的启动时间');
    await c.renameSession(key, 'Claude Code');
    expect(info(key)).toMatchObject({ title: 'Claude Code', titleSource: 'explicit' });
    expect(box.labels.at(-1)?.label).toBe('Claude Code');
  });

  it('uses a verified harness name after a technical first input with no display heading #SI-2 #PL-9', async () => {
    const { w, c, box, info, settled, reporter } = await setup();
    const { sessionKey: key } = await c.createSession({ agent: 'xm', machine: 'box-a', pane: true, input: input('git status --short') });
    await settled(key);
    const report = reporter(key);
    const before = info(key)?.lastAt;
    report('password=example');
    report('Loading…');
    expect(info(key)?.title).toBeUndefined();
    expect(box.labels).toEqual([]);
    const native = { title: 'Review local changes', titleSource: 'native' };
    const event = report(native.title);
    report('Second suggestion');
    expect(info(key)).toMatchObject({ ...native, lastAt: before });
    expect(await c.sessionInfo({ sessionKey: key })).toMatchObject(native);
    expect(box.labels).toMatchObject([{ key, label: native.title, seq: event.seq }]);
    expect(w.gw.hub.log.read(key, 0).some(e => e.body.t === 'session.titled')).toBe(false);
    await w.stop();
    const again = await setup(w.dir);
    expect(again.info(key)).toMatchObject(native);
    expect(again.box.labels).toEqual([]);
  });

  it('keeps a new generic tab neutral through setup, then persists the first real question and a single verified native title through restart #SI-2 #PL-9', async () => {
    const { w, c, box, info, settled, reporter } = await setup();
    const { sessionKey: key } = await c.createSession({ agent: 'xm', machine: 'box-a', pane: true });
    expect(info(key)?.title).toBeUndefined();
    expect(box.opened).toHaveLength(0);
    await c.input(key, 'You are a release helper.\nReview private notes');
    await settled(key);
    expect(box.opened[0]!.pane).toEqual({});
    expect(info(key)?.title).toBeUndefined();
    reporter(key)('Setup instructions');
    expect(info(key)?.title).toBeUndefined();
    expect(box.labels).toEqual([]);
    await c.input(key, '  Why do downloads stop?\nsecond line');
    await settled(key, 2);
    const first = { title: 'Why do downloads stop?', titleSource: 'first_message' };
    expect(info(key)).toMatchObject(first);
    expect(await c.sessionInfo({ sessionKey: key })).toMatchObject(first);
    expect(box.labels[0]).toMatchObject({ key, machine: 'box-a', instance: '@box-a/claude', server: 'default', pane: PANE.id, labelId: 'owned-tab', label: first.title });
    const report = reporter(key);
    const before = info(key)?.lastAt;
    report('Other tab', 'old-tab');
    report('Other thread', 'owned-tab', 'wrong-uuid');
    report('Old generation', 'owned-tab', 'uuid-on-box-a', -1);
    report('xm');
    report('⠏ Working…');
    expect(info(key)).toMatchObject(first);
    const native = { title: 'Download timeouts', titleSource: 'native' };
    report(native.title);
    report('Later observation');
    expect(info(key)).toMatchObject({ ...native, lastAt: before });
    expect((await c.sessionsPast({ declares: ['session.rename'] })).sessions.find(s => s.hosted?.sessionKey === key)).toMatchObject(native);
    expect(box.labels.at(-1)?.label).toBe(native.title);
    const n = box.labels.length;
    await c.sessions();
    await c.sessionInfo({ sessionKey: key });
    expect(box.labels).toHaveLength(n);
    await w.stop();
    const second = await setup(w.dir);
    expect(second.info(key)).toMatchObject(native);
    expect(second.box.labels).toEqual([]);
    await second.c.renameSession(key, 'Personal title');
    await second.c.renameSession(key, 'Personal title');
    expect(second.info(key)).toMatchObject({ title: 'Personal title', titleSource: 'explicit' });
    expect(second.box.labels.map(x => x.label)).toEqual(['Personal title']);
    expect(await second.c.renameSession(key, null)).toMatchObject(native);
    expect(second.box.labels.map(x => x.label)).toEqual(['Personal title', native.title]);
  });

  it('preserves explicit agent-name and worker labels, and gives a human rename precedence over later self-names #SI-2 #PL-9', async () => {
    const { w, c, box, info, settled, reporter } = await setup();
    for (const title of ['xm', 'assistant', 'Review task', 'Untitled']) {
      const { sessionKey } = await c.createSession({ agent: title === 'assistant' ? title : 'xm', machine: 'box-a', pane: true, title, input: input('Task details') });
      await settled(sessionKey);
      expect(box.opened.at(-1)?.pane).toEqual({ label: title });
      w.gw.renameSession(sessionKey, 'Review changes', w.gw.localOrigin(sessionKey), { self: true });
      expect(w.gw.agentsList().agents.find(a => a.session === sessionKey)?.title).toBe('Review changes');
      expect(info(sessionKey)).toMatchObject({ title, titleSource: 'session' });
      await c.renameSession(sessionKey, 'Owner title');
      expect(await c.renameSession(sessionKey, null)).toMatchObject({ title, titleSource: 'session' });
    }
    expect(box.labels).toEqual([]);
    const { sessionKey: key } = await c.createSession({ agent: 'assistant', machine: 'box-a', pane: true, input: input('Fix cache expiry') });
    await settled(key);
    expect(box.opened.at(-1)?.pane).toEqual({});
    expect(info(key)).toMatchObject({ title: 'Fix cache expiry', titleSource: 'first_message' });
    const self = (title: string | null) => w.gw.renameSession(key, title, w.gw.localOrigin(key), { self: true });
    expect(self('Cache review').ok).toBe(true);
    expect(box.labels.at(-1)?.label).toBe('Cache review');
    await c.renameSession(key, 'Cache review'); // same letters, now owned by the user
    const adopted = box.labels.length;
    self('Another self-name');
    expect(info(key)?.title).toBe('Cache review');
    expect(box.labels).toHaveLength(adopted);
    expect(w.gw.agentsList().agents.find(a => a.session === key)?.title).toBe('Another self-name');
    await c.renameSession(key, 'assistant');
    self('Worker suggestion');
    expect(info(key)).toMatchObject({ title: 'assistant', titleSource: 'explicit' });
    const count = box.labels.length;
    reporter(key)('Stale suggestion');
    expect(box.labels).toHaveLength(count);
    expect(await c.renameSession(key, null)).toMatchObject({ title: 'Fix cache expiry', titleSource: 'first_message' });
    expect(box.labels.at(-1)?.label).toBe('Fix cache expiry');
    const cleared = box.labels.length;
    self(null);
    expect(w.gw.agentsList().agents.find(a => a.session === key)).not.toHaveProperty('title');
    expect(box.labels).toHaveLength(cleared);
  });

  it('handles an event-started default pane and a headless first message without touching an attached or changed server #SI-2 #PL-9', async () => {
    const box = boxA({ mode: 'input', pane: { ...READY, default: 'pane' }, managed: true });
    const w = await daemon({
      raw: { ...raw(), harnesses: { remote: { use: 'remote', machine: 'box-a', target: 'claude' } }, agents: { coder: { harness: 'remote' } } },
      moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]),
    });
    const c = await w.client();
    const key = 'coder:direct';
    await c.input(key, 'Why do retries hang?');
    await until(() => w.gw.hub.log.read(key, 0).some(e => e.body.t === 'turn.completed'));
    expect(box.opened[0]?.pane).toEqual({});
    expect(box.labels.at(-1)).toMatchObject({ key, label: 'Why do retries hang?' });
    const n = box.labels.length;
    const other = await c.createSession({ pane: true, machine: 'box-a', paneServer: 'other', input: input('A different server') });
    await until(() => w.gw.hub.log.read(other.sessionKey, 0).some(e => e.body.t === 'turn.completed'));
    await c.renameSession(other.sessionKey, 'Keep it local');
    const plain = await c.createSession({ pane: false, machine: 'box-a', input: input('Explain local caching') });
    await until(() => w.gw.hub.log.read(plain.sessionKey, 0).some(e => e.body.t === 'turn.completed'));
    expect(await c.sessionInfo({ sessionKey: plain.sessionKey })).toMatchObject({ title: 'Explain local caching', titleSource: 'first_message' });
    expect(box.labels).toHaveLength(n);
  });

  it('lists a hub peer’s whole first heading without opting a created or input-started session into tab updates #SI-2 #PL-9', async () => {
    const box = boxA({ mode: 'input', pane: READY, managed: true });
    const sessionParams = { cwdRoots: ['work'], envKeys: [], machines: ['box-a'], panes: true };
    const w = await daemon({
      raw: { ...raw(), agents: { coder: { harness: 'cc', sessionParams } } },
      moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]),
    });
    const k = box.kernel();
    const origin: Origin = { kind: 'peer', principal: { id: 'external:xm-hub', labels: ['external'] },
      evidence: 'device_only', via: 'xm-hub:hub', adapter: 'xm-hub' };
    const heading = 'Check every confirmation screen before publishing the new release';
    const created = 'xm-hub:hub:created';
    expect(await k.sessions.create({ opId: 'xm:c', sessionKey: created, agent: 'coder', machine: 'box-a', pane: true }, origin)).toMatchObject({ ok: true });
    expect(w.gw.titleOf(created)).toBeUndefined();
    for (const key of [created, 'xm-hub:hub:direct']) {
      await k.lanes.open(key, 'coder');
      expect(await k.lanes.input(key, {
        inputId: `xm:${key}`, origin, ...input(`  ${heading}\nMore details`),
        replyRoute: { channel: 'local', account: 'local', conversationId: key },
        cause: { peer: origin.via, basis: 'none' }, channelContext: { channel: origin.adapter, client: 'hub' },
      }, 'queue')).toMatchObject({ ok: true });
      const events = () => w.gw.hub.log.read(key, 0);
      await until(() => events().some(e => e.body.t === 'turn.completed'));
      expect(events().find(e => e.body.t === 'input.admitted')?.body).toMatchObject({ input: { origin, source: { kind: 'a2a' } } });
      const placement = events().find(e => e.body.t === 'session.placed')!.body;
      expect(placement).not.toHaveProperty('autoTitle');
      expect(w.gw.titleOf(key)).toEqual({ title: heading, titleSource: 'first_message' });
      expect(k.sessions.list().find(s => s.sessionKey === key)?.firstLine).toBe(heading);
    }
    expect(box.opened[0]?.pane).toEqual({ label: 'coder' });
    expect(box.labels).toEqual([]);
  });
});
