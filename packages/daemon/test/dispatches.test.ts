import { describe, expect, it } from 'vitest';
import {
  CLIENT_FRAME_TYPES,
  ClientFrame,
  DispatchRecord,
  DispatchedAnswer,
  DispatchedQuery,
  ExecObservedChild,
  PastSession,
  PlacementObserved,
  RunStart,
  SessionCreateArgs,
  SessionInfo,
  errors,
  type KernelContext,
  type ModuleManifest,
  type Origin,
  type PlacementMachine,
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

  it('archive with close suspends session dispatch accounting across restart until put back #EX-9', async () => {
    const dir = tmp('aio-dispatch-archive-');
    const first = await world({ dir });
    const client = await first.client();
    const { sessionKey: parent } = await client.createSession({ agent: 'coder' });
    const create = () => client.createSession({ agent: 'coder', dispatchedBy: parent });
    const { sessionKey: sibling } = await create();
    const { sessionKey: child } = await create();
    const original = (await client.dispatched({ of: child })).dispatches[0]!;
    const check = async (host: typeof first, expected: string[]) => {
      const result = await cli(['dispatched', '--socket', host.config.socketPath, '--by', parent, '--active', '--json']);
      expect(result.code).toBe(0);
      const active = JSON.parse(result.out) as DispatchedAnswer;
      const sessions = await (await host.client()).sessions();
      expect.soft(active.dispatches.map((record) => record.target.sessionKey)).toEqual(expected);
      expect.soft(sessions.find((session) => session.sessionKey === parent)?.runningChildren).toBe(expected.length);
    };
    await check(first, [child, sibling]);
    const archived = await cli(['archive', '--socket', first.config.socketPath, child, '--json']);
    expect(archived.code).toBe(0);
    const [{ archivedAt }] = JSON.parse(archived.out);
    expect(archivedAt).toBeTypeOf('number');
    await check(first, [sibling]);
    await first.stop();
    const second = await world({ dir });
    await check(second, [sibling]);
    expect(second.gw.records.db.prepare('SELECT state FROM dispatches WHERE id = ?').get(original.id)).toMatchObject({ state: 'active' });
    const restarted = await second.client();
    expect((await restarted.dispatched({ of: child, active: false })).dispatches).toMatchObject([
      { id: original.id, state: 'cancelled', outcome: { status: 'archived' }, endedAt: archivedAt },
    ]);
    await restarted.archive(child, false);
    await check(second, [child, sibling]);
    expect((await restarted.dispatched({ of: child })).dispatches).toEqual([original]);
    await restarted.retire({ sessionKey: child, line: 'waiting', park: 'approval' });
    await check(second, [child, sibling]);
    await restarted.archive(child, true);
    await restarted.input(child, 'resume');
    await check(second, [child, sibling]);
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
    await c.archive(child.sessionKey, true);
    expect((await c.dispatched({ orphaned: true })).dispatches).toEqual([]);
    expect(w.gw.resolveSessionUpstream(child.sessionKey)).toMatchObject({ kind: 'none', reason: 'orphaned' });
    await c.archive(child.sessionKey, false);
    expect((await c.dispatched({ orphaned: true })).dispatches).toEqual(orphanedChild.dispatches);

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

  it('harness-spawned subagents: omitted from sessions and sessions.past by default, returned on includeChildren, counted on parent runningChildren, unified in dispatched.list (kind=subagent), and refused standalone adoption #EX-9', async () => {
    const parentNativeId = 'parent-agy-1001';
    const childRunningId = 'child-agy-2001';
    const childDoneId = 'child-agy-2002';
    const adoptedParentKey = `observe:m_test/${parentNativeId}`;
    const now = Date.now();

    // Fake placement provider exposing a live observed parent with 1 running and 1 completed child.
    let adoptCalls = 0;
    const fakePlacementModule: ModuleManifest = {
      id: 'fake-placement',
      kind: 'feature',
      setup: () => ({
        placement: {
          machines: (): PlacementMachine[] => [
            {
              name: 'box-demo',
              self: false,
              state: 'ready',
              kinds: ['claude-code', 'agy'],
              features: ['past'],
              observed: [
                {
                  ref: 'd_parentref1',
                  kind: 'agy',
                  cwd: '~/demo',
                  startedAt: now - 30_000,
                  where: { mux: 'herdr', server: 'default', pane: 'p1' },
                  hosting: 'terminal',
                  nativeId: parentNativeId,
                  state: 'running',
                  input: 'none',
                  bound: true,
                  sessionKey: adoptedParentKey,
                  runningChildren: 1,
                  children: [
                    { id: childRunningId, kind: 'subagent', parent: parentNativeId, state: 'running', role: 'Code Reviewer', startedAt: now - 5_000 },
                    { id: childDoneId, kind: 'subagent', parent: parentNativeId, state: 'completed', role: 'Test Runner', startedAt: now - 10_000 },
                  ],
                },
              ],
            },
          ],
          query: async (_machine, op, args) => {
            if (op === 'past.list') {
              const inc = args.includeChildren === true;
              const all = [
                { nativeId: 'remote-parent-1', kind: 'codex', cwd: '~/demo', title: 'Remote parent', lastAt: now - 2_000 },
                { nativeId: 'remote-sub-1', kind: 'codex', cwd: '~/demo', title: 'Remote subagent', lastAt: now - 1_000, parent: 'remote-parent-1', sessionKind: 'subagent' },
              ];
              return { sessions: inc ? all : all.filter((x) => !('sessionKind' in x)) };
            }
            return {};
          },
          adopt: async () => {
            adoptCalls++;
            return { ok: false, code: 'not_found', message: 'not found' };
          },
        },
      }),
    };

    const registry = builtinModules.with([{ manifest: fakePlacementModule, origin: 'module' }]);
    const w = await world({ moduleRegistry: registry });
    const c = await w.client();

    // Seed the adopted parent session + a hosted parent with an explicit dispatch + an open subagent item + a persisted subagent session.
    w.gw.hub.append(adoptedParentKey, {
      ts: now - 25_000,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      harness: 'observe',
      generation: 1,
      body: { t: 'session.placed', machine: 'box-demo', kind: 'agy', cwd: '~/demo' },
    });

    const hostedParent = await c.createSession({ agent: 'coder', title: 'Hosted Lead' });
    const explicitChild = await c.createSession({ agent: 'coder', title: 'Explicit Worker', dispatchedBy: hostedParent.sessionKey });
    // Emit an open subagent item on hostedParent
    w.gw.hub.append(hostedParent.sessionKey, {
      ts: now - 3_000,
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      harness: 'claude-code',
      generation: 1,
      turnId: 't_lead_1',
      body: { t: 'item.started', item: { itemId: 'sub_item_99', type: 'subagent', title: 'Explore codebase', status: 'running' } },
    });

    // Record a persisted subagent session (simulating legacy/tracked subagent row)
    const persistedSubKey = 's:coder:persistedsub';
    w.gw.hub.append(persistedSubKey, {
      ts: now - 4_000,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      harness: 'claude-code',
      generation: 1,
      body: { t: 'session.placed', machine: 'local', kind: 'claude-code', cwd: '~/demo' },
    });
    w.gw.dispatches.record({
      kind: 'subagent',
      parent: hostedParent.sessionKey,
      by: { sessionKey: hostedParent.sessionKey },
      target: { sessionKey: persistedSubKey, label: 'Persisted Sub' },
      waiter: { session: hostedParent.sessionKey },
      createdAt: now - 4_000,
    });

    // 1. Protocol schemas validate PlacementObserved, ExecObservedChild, SessionInfo, PastSession, DispatchRecord
    const machines = await c.machines();
    const boxDemo = machines.find((m) => m.name === 'box-demo')!;
    expect(boxDemo.observed).toHaveLength(1);
    expect(errors(PlacementObserved, boxDemo.observed![0])).toEqual([]);
    expect(errors(ExecObservedChild, boxDemo.observed![0]!.children![0])).toEqual([]);
    expect(boxDemo.observed![0]!.runningChildren).toBe(1);

    // 2. sessions() omits subagents by default and reports accurate runningChildren on parents
    const defaultSessions = await c.sessions();
    for (const sInfo of defaultSessions) expect(errors(SessionInfo, sInfo)).toEqual([]);
    expect(defaultSessions.map((x) => x.sessionKey)).not.toContain(persistedSubKey);
    expect(defaultSessions.map((x) => x.sessionKey)).not.toContain(childRunningId);
    expect(defaultSessions.map((x) => x.sessionKey)).not.toContain('sub_item_99');

    const obsParentInfo = defaultSessions.find((x) => x.sessionKey === adoptedParentKey)!;
    expect(obsParentInfo.runningChildren).toBe(1);
    const hostedParentInfo = defaultSessions.find((x) => x.sessionKey === hostedParent.sessionKey)!;
    // 1 explicit active dispatch (explicitChild) + max(0 observed, 1 active item, 1 durable subagent) = 2
    expect(hostedParentInfo.runningChildren).toBe(2);

    // 3. sessions({ includeChildren: true }) includes persisted + live observed + open-item subagents with parent & sessionKind
    const withChildren = await c.sessions({ includeChildren: true });
    for (const sInfo of withChildren) expect(errors(SessionInfo, sInfo)).toEqual([]);
    expect(withChildren.find((x) => x.sessionKey === persistedSubKey)).toMatchObject({ parent: hostedParent.sessionKey, sessionKind: 'subagent' });
    expect(withChildren.find((x) => x.sessionKey === childRunningId)).toMatchObject({ parent: adoptedParentKey, sessionKind: 'subagent', state: 'running', live: true });
    expect(withChildren.find((x) => x.sessionKey === childDoneId)).toMatchObject({ parent: adoptedParentKey, sessionKind: 'subagent', state: 'completed', live: false });
    expect(withChildren.find((x) => x.sessionKey === 'sub_item_99')).toMatchObject({ parent: hostedParent.sessionKey, sessionKind: 'subagent', state: 'running', live: true });

    // 4. sessions.past omits subagents by default (hosted + remote) and includes them on includeChildren: true
    const pastDefault = await c.sessionsPast({ limit: 50 });
    for (const ps of pastDefault.sessions) expect(errors(PastSession, ps)).toEqual([]);
    expect(pastDefault.sessions.some((x) => x.hosted?.sessionKey === persistedSubKey)).toBe(false);
    expect(pastDefault.sessions.some((x) => x.nativeId === 'remote-sub-1')).toBe(false);
    expect(pastDefault.sessions.find((x) => x.hosted?.sessionKey === adoptedParentKey)?.runningChildren).toBe(1);

    const pastInc = await c.sessionsPast({ limit: 50, includeChildren: true });
    for (const ps of pastInc.sessions) expect(errors(PastSession, ps)).toEqual([]);
    expect(pastInc.sessions.find((x) => x.hosted?.sessionKey === persistedSubKey)).toMatchObject({ parent: hostedParent.sessionKey, sessionKind: 'subagent' });
    expect(pastInc.sessions.find((x) => x.nativeId === 'remote-sub-1')).toMatchObject({ parent: 'remote-parent-1', sessionKind: 'subagent' });

    // 5. dispatched.list unifies explicit dispatches + live observed subagents + open subagent items
    const allDispatched = await c.dispatched({});
    expect(errors(DispatchedAnswer, allDispatched)).toEqual([]);
    expect(allDispatched.dispatches.find((d) => d.target.sessionKey === explicitChild.sessionKey)).toMatchObject({
      kind: 'session',
      by: { sessionKey: hostedParent.sessionKey },
      state: 'active',
      orphaned: false,
    });
    expect(allDispatched.dispatches.find((d) => d.target.sessionKey === childRunningId)).toMatchObject({
      kind: 'subagent',
      parent: adoptedParentKey,
      by: { sessionKey: adoptedParentKey },
      target: { sessionKey: childRunningId, label: 'Code Reviewer' },
      waiter: { session: adoptedParentKey },
      state: 'active',
      orphaned: false,
    });
    expect(allDispatched.dispatches.find((d) => d.target.sessionKey === childDoneId)).toMatchObject({
      kind: 'subagent',
      parent: adoptedParentKey,
      state: 'completed',
      orphaned: false,
      outcome: { status: 'completed' },
    });
    expect(allDispatched.dispatches.find((d) => d.target.sessionKey === 'sub_item_99')).toMatchObject({
      kind: 'subagent',
      parent: hostedParent.sessionKey,
      target: { sessionKey: 'sub_item_99', label: 'Explore codebase' },
      state: 'active',
      orphaned: false,
    });

    // Query by parent nativeId OR parent sessionKey, and by active / of / orphaned filters
    const byNative = await c.dispatched({ by: parentNativeId, active: true });
    expect(byNative.dispatches.map((d) => d.target.sessionKey)).toEqual([childRunningId]);
    const ofChild = await c.dispatched({ of: childRunningId });
    expect(ofChild.dispatches).toHaveLength(1);
    expect(ofChild.dispatches[0]!.parent).toBe(adoptedParentKey);
    // Live subagent waited on by parent harness is NOT orphaned
    expect((await c.dispatched({ orphaned: true })).dispatches.some((d) => d.target.sessionKey === childRunningId)).toBe(false);

    // 6. Refusal of standalone adoption for subagent child (never reaches provider.adopt)
    await expect(c.adoptSession({ machine: 'box-demo', nativeId: childRunningId })).rejects.toMatchObject({
      code: 'refused',
      detail: { reason: 'subagent', parent: parentNativeId },
    });
    expect(adoptCalls).toBe(0);

    // 7. CLI aio sessions (--include-children) and aio dispatched table render cleanly
    const sArgs = ['--socket', w.config.socketPath];
    const cliSessDefault = await cli(['sessions', ...sArgs]);
    expect(cliSessDefault.code).toBe(0);
    expect(cliSessDefault.out).toContain('children 1');
    expect(cliSessDefault.out).not.toContain(childRunningId);

    const cliSessInc = await cli(['sessions', ...sArgs, '--include-children']);
    expect(cliSessInc.code).toBe(0);
    expect(cliSessInc.out).toContain(childRunningId);
    expect(cliSessInc.out).toContain(`subagent of ${adoptedParentKey}`);

    const cliDisp = await cli(['dispatched', ...sArgs, '--by', adoptedParentKey]);
    expect(cliDisp.code).toBe(0);
    expect(cliDisp.out).toContain('subagent');
    expect(cliDisp.out).toContain(childRunningId);
  });

  it('session.ask writes a durable kind: "request" dispatch that settles on its answer and orphans on wait removal #EX-9', async () => {
    const w = await world();
    const c = await w.client();
    const asker = await c.createSession({ agent: 'coder', title: 'Asker' });
    const worker = await c.createSession({ agent: 'coder', title: 'Worker' });

    // 1. session.ask with an explicit waiter records a durable request dispatch
    await c.listenAdd({ target: worker.sessionKey, kinds: ['ask'], channel: { via: 'queue' } });
    const asked = await c.ask({
      target: worker.sessionKey,
      line: 'check build output',
      from: asker.sessionKey,
      waiter: { session: asker.sessionKey },
    });
    expect(asked.waitId).toBeDefined();

    const active = await c.dispatched({ by: asker.sessionKey, active: true });
    expect(active.dispatches).toHaveLength(1);
    expect(active.dispatches[0]).toMatchObject({
      kind: 'request',
      by: { sessionKey: asker.sessionKey },
      target: { sessionKey: worker.sessionKey, label: 'check build output' },
      waitId: asked.waitId,
      waiter: { session: asker.sessionKey },
      state: 'active',
      orphaned: false,
    });

    await c.archive(worker.sessionKey, true);
    expect(await c.dispatched({ by: asker.sessionKey, active: true })).toEqual(active);
    expect(await c.waitList({ child: worker.sessionKey })).toMatchObject([{ id: asked.waitId, state: 'active' }]);
    await c.archive(worker.sessionKey, false);

    // 2. Removing the wait marks the request dispatch orphaned
    await c.waitRemove(asked.waitId!);
    const orphaned = await c.dispatched({ by: asker.sessionKey, orphaned: true });
    expect(orphaned.dispatches).toHaveLength(1);
    expect(orphaned.dispatches[0]).toMatchObject({
      kind: 'request',
      state: 'orphaned',
      orphaned: true,
      waiter: null,
    });

    // 3. An unrelated turn leaves the second dispatch open. Pull and answer that exact question.
    const asked2 = await c.ask({
      target: worker.sessionKey,
      line: 'confirm tests',
      from: asker.sessionKey,
      waiter: { person: 'me', route: 'none' },
    });
    expect(asked2.waitId).toBeDefined();
    w.gw.hub.append(worker.sessionKey, {
      ts: Date.now(),
      level: 'summary',
      audience: 'user',
      durability: 'durable',
      visibility: 'all',
      body: { t: 'turn.completed', turnId: 't_ask_1', status: 'completed' },
    });
    w.gw.waits.dispatcher.pumpChild(worker.sessionKey);
    expect(w.gw.waits.dispatcher.registry.get(asked2.waitId!)?.state).toBe('active');
    const receipt = (await c.listenNext({ target: worker.sessionKey, item: asked2.itemId! })).items[0]!;
    expect(receipt.requestId).toBe(asked2.requestId);
    expect(await c.tell({ target: receipt.replyTo!, from: worker.sessionKey, line: 'tests passed' })).toMatchObject({ delivery: 'delivered' });

    const all = await c.dispatched({ by: asker.sessionKey });
    const first = all.dispatches.find((d) => d.target.label === 'check build output');
    const settled = all.dispatches.find((d) => d.target.label === 'confirm tests');
    // First ask's stopped wait must NOT have been hijacked by asked2!
    expect(first).toMatchObject({
      kind: 'request',
      state: 'orphaned',
      orphaned: true,
      waiter: null,
    });
    expect(settled).toMatchObject({
      kind: 'request',
      state: 'completed',
      orphaned: false,
      outcome: { status: 'completed' },
    });

    // 4. Listener-only ask (no explicit waitId) orphans when the asking session stops its answer listener
    const listener = await c.listenAdd({ target: asker.sessionKey, kinds: ['answer'], channel: { via: 'queue' } });
    await c.ask({
      target: worker.sessionKey,
      line: 'listener-only question',
      from: asker.sessionKey,
    });
    expect((await c.dispatched({ by: asker.sessionKey, active: true })).dispatches.find((d) => d.target.label === 'listener-only question')).toMatchObject({
      kind: 'request',
      state: 'active',
      orphaned: false,
      waiter: { session: asker.sessionKey },
    });
    await c.listenStop({ listenerId: listener.id });
    expect((await c.dispatched({ by: asker.sessionKey, orphaned: true })).dispatches.find((d) => d.target.label === 'listener-only question')).toMatchObject({
      kind: 'request',
      state: 'orphaned',
      orphaned: true,
      waiter: null,
    });

    // 5. Non-owner cannot spoof dispatchedBy for a session they do not hold
    const strangerOrigin: Origin = {
      kind: 'human',
      adapter: 'chat',
      via: 'stranger',
      principal: { id: 'p_stranger', labels: [] },
    };
    const spoofed = await w.gw.createSession({ agent: 'coder', opId: 'op_spoof_1', dispatchedBy: asker.sessionKey }, strangerOrigin);
    expect(spoofed.ok).toBe(false);
    if (!spoofed.ok) expect(spoofed.code).toBe('forbidden');
  });
});
