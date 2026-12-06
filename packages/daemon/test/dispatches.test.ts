import { describe, expect, it } from 'vitest';
import {
  CLIENT_FRAME_TYPES,
  ClientFrame,
  DispatchRecord,
  DispatchedAnswer,
  DispatchedQuery,
  RunStart,
  SessionCreateArgs,
  errors,
  type KernelContext,
  type ModuleManifest,
  type Origin,
} from '@agents-io/protocol';
import type { FakeTurnScript } from '@agents-io/testkit';
import { FEATURES, ModuleRegistry } from '@agents-io/kernel';
import { builtinModules } from '../src/bundle.js';
import { cli } from './cli-helpers.js';
import { daemon, tmp, until } from './helpers.js';

const AGENTS = {
  coder: { harness: 'claude-code' },
  exec: { harness: 'claude-code', mode: 'task' },
};

const OWNER: Origin = { kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'device_only', via: 'test', adapter: 'test' };
const HOST_ORIGIN: Origin = { kind: 'system', principal: { id: 'host:relay', labels: ['host'] }, evidence: 'device_only', via: 'host:relay', adapter: 'host' };
const OTHER: Origin = { kind: 'human', principal: { id: 'external:viewer', labels: ['external'] }, evidence: 'device_only', via: 'viewer', adapter: 'viewer' };
const BACKEND_ORIGIN: Origin = { kind: 'system', principal: { id: 'backend:worker', labels: ['backend'] }, evidence: 'device_only', via: 'backend:worker', adapter: 'host' };

/** Echoes; fails on `fail`; waits for abort on `hold`; never ends on `hang`. */
const script: FakeTurnScript = async (t) => {
  const text = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
  if (text.includes('fail')) throw new Error('boom');
  if (text.includes('hang')) await new Promise(() => {});
  if (text.includes('hold')) {
    await new Promise((_, reject) => t.signal.addEventListener('abort', () => reject(new Error('interrupted')), { once: true }));
  }
  t.emit({ t: 'text.snapshot', text: `echo: ${text}`, final: true }, { audience: 'answer' });
};

const world = (o: { dir?: string; raw?: Record<string, unknown>; script?: FakeTurnScript; moduleRegistry?: ModuleRegistry } = {}) =>
  daemon({
    raw: { agents: AGENTS, defaultAgent: 'coder', topicTitles: { enabled: false }, ...o.raw },
    script: o.script ?? script,
    ...(o.dir ? { dir: o.dir } : {}),
    ...(o.moduleRegistry ? { moduleRegistry: o.moduleRegistry } : {}),
  });

describe('durable dispatch records (EX-9)', () => {
  it('advertises dispatches feature and validates protocol schemas for DispatchRecord, DispatchedAnswer, ClientFrame, RunStart, and SessionCreateArgs #EX-9', async () => {
    expect(FEATURES).toContain('dispatches');
    expect(CLIENT_FRAME_TYPES).toContain('dispatched.list');

    expect(errors(ClientFrame, { v: 1, type: 'dispatched.list', id: 'f1', by: 's:coder:parent', active: true, limit: 50 })).toEqual([]);
    expect(errors(ClientFrame, { v: 1, type: 'dispatched.list', id: 'f2', of: 'run:r1', orphaned: true })).toEqual([]);
    expect(errors(DispatchedQuery, { by: 's:a', of: 's:b', orphaned: false, active: true, limit: 500 })).toEqual([]);
    expect(errors(DispatchedQuery, { limit: 0 })).not.toEqual([]);
    expect(errors(DispatchedQuery, { limit: 501 })).not.toEqual([]);

    expect(errors(RunStart, { v: 1, type: 'run.start', id: 'r1', runId: 'r1', agent: 'exec', input: [{ type: 'text', text: 'hi' }], dispatchedBy: 's:coder:parent' })).toEqual([]);
    expect(errors(SessionCreateArgs, { agent: 'coder', title: 'child', dispatchedBy: 's:coder:parent' })).toEqual([]);

    const sample = {
      id: 'dp_0123456789ab',
      kind: 'run',
      by: { sessionKey: 's:coder:parent', principal: 'host:test' },
      target: { sessionKey: 'run:r1', runId: 'r1' },
      waitId: 'wt_run_r1',
      waiter: { person: 'me', route: 'none' },
      state: 'completed',
      orphaned: false,
      outcome: { status: 'completed', exitCode: 0 },
      createdAt: 1765000000000,
      endedAt: 1765000001000,
    };
    expect(errors(DispatchRecord, sample)).toEqual([]);
    expect(errors(DispatchedAnswer, { dispatches: [sample] })).toEqual([]);

    const w = await world();
    const c = await w.client();
    expect(await c.features()).toContain('dispatches');
    const rawHost = await w.client();
    expect((await rawHost.hello({ token: w.gw.token, name: 'probe' })).features).toContain('dispatches');
  });

  it('run.start with dispatchedBy records durable dispatch, links wait, settles on completion/failure/cancel/timeout, and survives daemon restart #EX-9', async () => {
    const dir = tmp('aio-dispatch-run-');
    const w1 = await world({ dir });
    const h = await w1.host();
    const c = await w1.client();

    // 1. Completion with wait
    await h.runStart({
      runId: 'ok1',
      agent: 'exec',
      input: [{ type: 'text', text: 'do work' }],
      dispatchedBy: 's:coder:lead',
      upstream: { person: 'me', route: 'none' },
    });
    await h.runEndedOf('ok1');

    // 2. Failure
    await h.runStart({
      runId: 'fail1',
      agent: 'exec',
      input: [{ type: 'text', text: 'please fail' }],
      dispatchedBy: 's:coder:lead',
      upstream: { person: 'me', route: 'none' },
    });
    await h.runEndedOf('fail1');

    // 3. Cancel
    await h.runStart({
      runId: 'cancel1',
      agent: 'exec',
      input: [{ type: 'text', text: 'hold steady' }],
      dispatchedBy: 's:coder:lead',
      upstream: { person: 'me', route: 'none' },
    });
    await until(() => w1.gw.hub.snapshot('run:cancel1').turn);
    // While active, it shows up in active query with its wait linked
    const active = await c.dispatched({ by: 's:coder:lead', active: true });
    expect(errors(DispatchedAnswer, active)).toEqual([]);
    expect(active.dispatches).toHaveLength(1);
    expect(active.dispatches[0]).toMatchObject({
      kind: 'run',
      by: { sessionKey: 's:coder:lead' },
      target: { sessionKey: 'run:cancel1', runId: 'cancel1' },
      waitId: 'wt_run_cancel1',
      waiter: { person: 'me', route: 'none' },
      state: 'active',
      orphaned: false,
    });
    await h.runCancel('cancel1', 'stop');
    await h.runEndedOf('cancel1');

    // 4. Timeout
    await h.runStart({
      runId: 'to1',
      agent: 'exec',
      input: [{ type: 'text', text: 'hold forever' }],
      dispatchedBy: 's:coder:lead',
      timeoutMs: 60,
    });
    await h.runEndedOf('to1');

    const beforeRestart = await c.dispatched({ by: 's:coder:lead' });
    expect(errors(DispatchedAnswer, beforeRestart)).toEqual([]);
    expect(beforeRestart.dispatches.map((d) => [d.target.runId, d.state, d.outcome?.exitCode, d.orphaned])).toEqual([
      ['to1', 'timeout', 124, false],
      ['cancel1', 'cancelled', 130, false],
      ['fail1', 'failed', 1, false],
      ['ok1', 'completed', 0, false],
    ]);
    expect(beforeRestart.dispatches.every((d) => typeof d.endedAt === 'number' && d.endedAt >= d.createdAt)).toBe(true);

    // Reverse lookup by target sessionKey
    const rev = await c.dispatched({ of: 'run:ok1' });
    expect(rev.dispatches).toHaveLength(1);
    expect(rev.dispatches[0]).toMatchObject({
      kind: 'run',
      by: { sessionKey: 's:coder:lead' },
      target: { sessionKey: 'run:ok1', runId: 'ok1' },
      waitId: 'wt_run_ok1',
      state: 'completed',
      outcome: { status: 'completed', exitCode: 0 },
    });

    // Restart daemon against the same SQLite directory: records survive intact.
    await w1.stop();
    const w2 = await world({ dir });
    const c2 = await w2.client();
    const afterRestart = await c2.dispatched({ by: 's:coder:lead' });
    expect(afterRestart.dispatches).toEqual(beforeRestart.dispatches);
    expect((await c2.dispatched({ active: true })).dispatches).toEqual([]);
  });

  it('dangling run recovery on daemon restart settles active dispatch record as failed (ambiguous) #EX-9', async () => {
    const dir = tmp('aio-dispatch-dangle-');
    const w1 = await world({ dir });
    // Simulate a previous daemon that started a run and crashed mid-turn without settling it.
    w1.gw.hub.append('run:crashed1', {
      ts: Date.now() - 2000,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      harness: 'claude-code',
      generation: 1,
      body: { t: 'turn.started', turnId: 't_crashed', inputIds: ['in_crashed'] },
    });
    w1.gw.dispatches.record({
      kind: 'run',
      by: { sessionKey: 's:coder:lead', principal: 'host:test' },
      target: { sessionKey: 'run:crashed1', runId: 'crashed1' },
      waiter: { session: 's:coder:lead' },
    });
    await w1.stop();

    // Restart: Gateway.start calls runs.settleAllDangling(), which settles the dispatch too.
    const w2 = await world({ dir });
    const c2 = await w2.client();
    const res = await c2.dispatched({ of: 'run:crashed1' });
    expect(res.dispatches).toHaveLength(1);
    expect(res.dispatches[0]).toMatchObject({
      kind: 'run',
      target: { sessionKey: 'run:crashed1', runId: 'crashed1' },
      state: 'failed',
      orphaned: false,
      outcome: { status: 'ambiguous', exitCode: 3 },
    });
    expect(typeof res.dispatches[0]!.endedAt).toBe('number');
  });

  it('session.create with dispatchedBy and agent origin records multi-depth chain (A -> B -> C), queryable forward (--by) and reverse (--of) #EX-9', async () => {
    const w = await world();
    const c = await w.client();

    // Root session A (no dispatchedBy -> no dispatch record for A itself)
    const a = await c.createSession({ agent: 'coder', title: 'Root A' });
    expect((await c.dispatched({ of: a.sessionKey })).dispatches).toEqual([]);

    // A dispatches B via session.create { dispatchedBy: A }
    const b = await c.createSession({ agent: 'coder', title: 'Worker B', dispatchedBy: a.sessionKey });
    // B dispatches C via agent origin (without explicit dispatchedBy)
    const agentOriginB: Origin = { kind: 'agent', principal: { id: `session:${b.sessionKey}`, labels: [] }, evidence: 'daemon', via: `session:${b.sessionKey}`, adapter: 'agent' };
    const cRes = await w.gw.createSession({ opId: 'op-c', agent: 'coder', title: 'Subworker C' }, agentOriginB);
    expect(cRes.ok).toBe(true);
    const cKey = (cRes as { ok: true; value: { sessionKey: string } }).value.sessionKey;

    // Forward queries: A -> B, B -> C
    const byA = await c.dispatched({ by: a.sessionKey });
    expect(byA.dispatches).toHaveLength(1);
    expect(byA.dispatches[0]).toMatchObject({
      kind: 'session',
      by: { sessionKey: a.sessionKey, principal: 'me' },
      target: { sessionKey: b.sessionKey, label: 'Worker B' },
      waiter: { session: a.sessionKey },
      state: 'active',
      orphaned: false,
    });

    const byB = await c.dispatched({ by: b.sessionKey });
    expect(byB.dispatches).toHaveLength(1);
    expect(byB.dispatches[0]).toMatchObject({
      kind: 'session',
      by: { sessionKey: b.sessionKey, principal: `session:${b.sessionKey}` },
      target: { sessionKey: cKey, label: 'Subworker C' },
      waiter: { session: b.sessionKey },
      state: 'active',
      orphaned: false,
    });

    // Reverse queries: C -> B -> A
    const ofC = await c.dispatched({ of: cKey });
    expect(ofC.dispatches).toHaveLength(1);
    expect(ofC.dispatches[0]!.by.sessionKey).toBe(b.sessionKey);

    const ofB = await c.dispatched({ of: b.sessionKey });
    expect(ofB.dispatches).toHaveLength(1);
    expect(ofB.dispatches[0]!.by.sessionKey).toBe(a.sessionKey);

    // Retry with same opId does not duplicate the dispatch record
    const retryC = await w.gw.createSession({ opId: 'op-c', agent: 'coder', title: 'Subworker C' }, agentOriginB);
    expect(retryC.ok).toBe(true);
    expect((await c.dispatched({ of: cKey })).dispatches).toHaveLength(1);
  });

  it('orphan detection: removing a wait or ending the dispatcher session marks active target orphaned (waited on by nobody); resuming wait or ending target clears orphan state #EX-9', async () => {
    const w = await world();
    const h = await w.host();
    const c = await w.client();

    // Case 1: Active run whose wait is removed becomes orphaned
    await h.runStart({
      runId: 'hold1',
      agent: 'exec',
      input: [{ type: 'text', text: 'hold please' }],
      dispatchedBy: 's:coder:lead',
      upstream: { person: 'me', route: 'none' },
    });
    await until(() => w.gw.hub.snapshot('run:hold1').turn);
    expect((await c.dispatched({ orphaned: true })).dispatches).toEqual([]);

    await c.waitRemove('wt_run_hold1');
    const orphanedRun = await c.dispatched({ orphaned: true });
    expect(orphanedRun.dispatches).toHaveLength(1);
    expect(orphanedRun.dispatches[0]).toMatchObject({
      target: { sessionKey: 'run:hold1', runId: 'hold1' },
      waiter: null,
      state: 'orphaned',
      orphaned: true,
    });
    expect(orphanedRun.dispatches[0]!.waitId).toBeUndefined();
    // Orphaned dispatches are still non-settled (returned by active: true)
    expect((await c.dispatched({ active: true })).dispatches.map((d) => d.target.sessionKey)).toContain('run:hold1');

    // Resuming the wait re-attaches the waiter and clears orphan state
    await c.waitResume('wt_run_hold1');
    expect((await c.dispatched({ orphaned: true })).dispatches).toEqual([]);
    const resumed = await c.dispatched({ of: 'run:hold1' });
    expect(resumed.dispatches[0]).toMatchObject({
      waitId: 'wt_run_hold1',
      waiter: { person: 'me', route: 'none' },
      state: 'active',
      orphaned: false,
    });

    await h.runCancel('hold1');
    await h.runEndedOf('hold1');

    // Case 2: Dispatched session whose dispatcher session ends becomes orphaned
    const parent = await c.createSession({ agent: 'coder', title: 'Parent' });
    const child = await c.createSession({ agent: 'coder', title: 'Child', dispatchedBy: parent.sessionKey });
    expect((await c.dispatched({ orphaned: true })).dispatches).toEqual([]);

    // Emit session_ended on parent while child is still active
    w.gw.hub.append(parent.sessionKey, {
      ts: Date.now(),
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      visibility: 'operators',
      body: { t: 'notice', code: 'session_ended', message: 'parent exited' },
    });

    const orphanedChild = await c.dispatched({ orphaned: true });
    expect(orphanedChild.dispatches).toHaveLength(1);
    expect(orphanedChild.dispatches[0]).toMatchObject({
      kind: 'session',
      by: { sessionKey: parent.sessionKey },
      target: { sessionKey: child.sessionKey, label: 'Child' },
      waiter: null,
      state: 'orphaned',
      orphaned: true,
    });

    // When child itself ends, its dispatch settles to completed and is no longer orphaned
    w.gw.hub.append(child.sessionKey, {
      ts: Date.now(),
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      visibility: 'operators',
      body: { t: 'notice', code: 'session_ended', message: 'child finished' },
    });
    expect((await c.dispatched({ orphaned: true })).dispatches).toEqual([]);
    const settledChild = await c.dispatched({ of: child.sessionKey });
    expect(settledChild.dispatches[0]).toMatchObject({
      state: 'completed',
      orphaned: false,
      outcome: { status: 'completed' },
    });
  });

  it('KernelContext.dispatches.list enforces visibility: owner and host see all, non-owner sees only own sessions, backend keys get forbidden #EX-9', async () => {
    let kernel: KernelContext | undefined;
    const probe: ModuleManifest = {
      id: 'dispatch-probe',
      kind: 'feature',
      needs: ['kernel:dispatches'],
      setup: (k) => {
        kernel = k;
        return {};
      },
    };
    const registry = builtinModules.with([{ manifest: probe, origin: 'module' }]);
    const w = await world({
      raw: { backends: { worker: {} } },
      moduleRegistry: registry,
    });
    expect(kernel).toBeDefined();

    // Owner creates parent + child
    const ownerParent = await w.gw.createSession({ opId: 'own-p', agent: 'coder', title: 'Owner Parent' }, OWNER);
    expect(ownerParent.ok).toBe(true);
    const ownerParentKey = (ownerParent as { ok: true; value: { sessionKey: string } }).value.sessionKey;
    const ownerChild = await w.gw.createSession({ opId: 'own-c', agent: 'coder', title: 'Owner Child', dispatchedBy: ownerParentKey }, OWNER);
    expect(ownerChild.ok).toBe(true);
    const ownerChildKey = (ownerChild as { ok: true; value: { sessionKey: string } }).value.sessionKey;

    // Non-owner creates its own parent + child
    const otherParent = await w.gw.createSession({ opId: 'oth-p', agent: 'coder', title: 'Other Parent' }, OTHER);
    expect(otherParent.ok).toBe(true);
    const otherParentKey = (otherParent as { ok: true; value: { sessionKey: string } }).value.sessionKey;
    const otherChild = await w.gw.createSession({ opId: 'oth-c', agent: 'coder', title: 'Other Child', dispatchedBy: otherParentKey }, OTHER);
    expect(otherChild.ok).toBe(true);
    const otherChildKey = (otherChild as { ok: true; value: { sessionKey: string } }).value.sessionKey;

    // Owner and host see both dispatches
    const asOwner = kernel!.dispatches.list({}, OWNER);
    expect(errors(DispatchedAnswer, asOwner)).toEqual([]);
    expect(asOwner.dispatches.map((d) => d.target.sessionKey)).toEqual([otherChildKey, ownerChildKey]);

    const asHost = kernel!.dispatches.list({}, HOST_ORIGIN);
    expect(asHost.dispatches.map((d) => d.target.sessionKey)).toEqual([otherChildKey, ownerChildKey]);

    // Non-owner sees ONLY its own dispatch, never owner's
    const asOther = kernel!.dispatches.list({}, OTHER);
    expect(asOther.dispatches.map((d) => d.target.sessionKey)).toEqual([otherChildKey]);

    // Limit applies after visibility filtering
    const asOtherLimited = kernel!.dispatches.list({ limit: 1 }, OTHER);
    expect(asOtherLimited.dispatches.map((d) => d.target.sessionKey)).toEqual([otherChildKey]);

    // Backend origin gets forbidden via KernelContext
    expect(() => kernel!.dispatches.list({}, BACKEND_ORIGIN)).toThrow(/backend/i);
    try {
      kernel!.dispatches.list({}, BACKEND_ORIGIN);
    } catch (e) {
      expect((e as { code?: string }).code).toBe('forbidden');
    }

    // Backend key connection over Unix socket gets forbidden on dispatched.list
    const { c: backendConn } = await w.backend('worker');
    await expect(backendConn.dispatched()).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('CLI aio run --by / AIO_SESSION_KEY, aio new --by, and aio dispatched (--by, --of, --orphaned, --active, --json, table) work end to end #EX-9', async () => {
    const w = await world();
    const s = ['--socket', w.config.socketPath];

    // 1. aio run --by <session>
    const runRes = await cli(['run', ...s, '--agent', 'exec', '--run-id', 'cli1', '--by', 's:coder:parent1', '--quiet', '--', 'hello from cli']);
    expect(runRes.code).toBe(0);

    // 2. aio new --by <session>
    const newRes = await cli(['new', ...s, '--agent', 'coder', '--by', 's:coder:parent1', '--title', 'CLI Child', '--detach', '--json']);
    expect(newRes.code).toBe(0);
    const created = JSON.parse(newRes.out) as { sessionKey: string };

    // 3. AIO_SESSION_KEY env fallback on aio run and aio new
    const prevEnv = process.env.AIO_SESSION_KEY;
    process.env.AIO_SESSION_KEY = 's:coder:envparent';
    let envChildKey = '';
    try {
      const envRun = await cli(['run', ...s, '--agent', 'exec', '--run-id', 'cli2', '--quiet', '--', 'env run']);
      expect(envRun.code).toBe(0);
      const envNew = await cli(['new', ...s, '--agent', 'coder', '--title', 'Env Child', '--detach', '--json']);
      expect(envNew.code).toBe(0);
      envChildKey = (JSON.parse(envNew.out) as { sessionKey: string }).sessionKey;
    } finally {
      if (prevEnv === undefined) delete process.env.AIO_SESSION_KEY;
      else process.env.AIO_SESSION_KEY = prevEnv;
    }

    // 4. aio dispatched --by ... --json
    const byParent = await cli(['dispatched', ...s, '--by', 's:coder:parent1', '--json']);
    expect(byParent.code).toBe(0);
    const byParentJson = JSON.parse(byParent.out) as { dispatches: Array<{ kind: string; target: { sessionKey: string }; state: string }> };
    expect(errors(DispatchedAnswer, byParentJson)).toEqual([]);
    expect(byParentJson.dispatches.map((d) => [d.kind, d.target.sessionKey, d.state])).toEqual([
      ['session', created.sessionKey, 'active'],
      ['run', 'run:cli1', 'completed'],
    ]);

    // 5. aio dispatched --of ... --json
    const ofEnvChild = await cli(['dispatched', ...s, '--of', envChildKey, '--json']);
    expect(ofEnvChild.code).toBe(0);
    const ofEnvJson = JSON.parse(ofEnvChild.out) as { dispatches: Array<{ by: { sessionKey?: string }; target: { sessionKey: string; label?: string } }> };
    expect(ofEnvJson.dispatches).toHaveLength(1);
    expect(ofEnvJson.dispatches[0]).toMatchObject({
      by: { sessionKey: 's:coder:envparent' },
      target: { sessionKey: envChildKey, label: 'Env Child' },
    });

    // 6. End envparent -> aio dispatched --orphaned --json finds envChildKey
    w.gw.hub.append('s:coder:envparent', {
      ts: Date.now(),
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      visibility: 'operators',
      body: { t: 'notice', code: 'session_ended', message: 'envparent gone' },
    });
    const orphanedCli = await cli(['dispatched', ...s, '--orphaned', '--json']);
    expect(orphanedCli.code).toBe(0);
    const orphanedJson = JSON.parse(orphanedCli.out) as { dispatches: Array<{ target: { sessionKey: string }; state: string; orphaned: boolean; waiter: unknown }> };
    expect(orphanedJson.dispatches).toHaveLength(1);
    expect(orphanedJson.dispatches[0]).toMatchObject({
      target: { sessionKey: envChildKey },
      state: 'orphaned',
      orphaned: true,
      waiter: null,
    });

    // 7. Human table output (without --json)
    const table = await cli(['dispatched', ...s, '--by', 's:coder:parent1']);
    expect(table.code).toBe(0);
    expect(table.out).toContain('ID');
    expect(table.out).toContain('run:cli1');
    expect(table.out).toContain(created.sessionKey);

    // 8. --active filter
    const activeCli = await cli(['dispatched', ...s, '--by', 's:coder:parent1', '--active', '--json']);
    expect(activeCli.code).toBe(0);
    const activeJson = JSON.parse(activeCli.out) as { dispatches: Array<{ target: { sessionKey: string } }> };
    expect(activeJson.dispatches.map((d) => d.target.sessionKey)).toEqual([created.sessionKey]);
  });
});
