import { afterEach, describe, expect, it } from 'vitest';
import { execCid, type ExecEv } from '@agents-io/protocol';
import { type RunningExecutor } from '../src/executor.js';
import { FakeHost, startExecutor, bid, calls, input, quietLog, run, setup } from './helpers.js';

/*
 * aio-exec run, in process, against a stand-in host over a real loopback WebSocket, driving the
 * bridge's fake harness program (harness/jsonl-bridge/test/fixtures/fake_harness.mjs).
 */

const timers = { backoffMinMs: 50, backoffMaxMs: 200, refusedMs: 400 };
let cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c().catch(() => undefined);
  cleanup = [];
});

async function start(extra: Record<string, unknown> = {}) {
  const host = new FakeHost();
  cleanup.push(() => host.close());
  const url = await host.ready();
  const s = setup(url, extra);
  const logs: string[] = [];
  const exec: RunningExecutor = await startExecutor({ stateDir: s.stateDir, configPath: s.configPath, log: quietLog(logs), timers });
  cleanup.push(() => exec.stop());
  return { host, exec, logs, ...s };
}

const resume = (extra: Record<string, unknown> = {}) => ({ t: 'resume' as const, acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 1, ...extra });
const B = bid('a');
const openCmd = (n: number, gen = 1, extra: Record<string, unknown> = {}) => ({ cid: execCid.open(B, 1, gen), n, op: 'open' as const, bid: B, gen, he: 1, harness: 'fake', run, ...extra });
const turnCmd = (n: number, turnId: string, text: string, extra: Record<string, unknown> = {}) => ({ cid: execCid.startTurn(turnId), n, op: 'startTurn' as const, bid: B, gen: 1, he: 1, turnId, inputs: [input(`in_${n}`, text)], ...extra });
const completed = (host: FakeHost, turnId: string) => () => host.evs(B).find((f) => f.e.body.t === 'turn.completed' && f.e.body.turnId === turnId);

/** Every `x` of a binding, once each, ascending; with no hole from 1. */
function gapless(evs: ExecEv[]): number[] {
  const xs = [...new Set(evs.map((e) => e.x))].sort((a, b) => a - b);
  expect(xs).toEqual(xs.map((_, i) => i + 1));
  return xs;
}

describe('aio-exec run (host-executor §4.4, §5, §6, §7.2)', () => {
  it('dials with its token, says hello, opens and runs a turn; a duplicate command is answered from the journal, never run again #HX-5', async () => {
    const { host, record, work } = await start();
    const hello = await host.hello();
    expect(hello).toMatchObject({ t: 'hello', syncN: 0, bindings: [], exec: { impl: 'aio-exec' } });
    expect(hello.inventory.map((i) => [i.name, i.kind])).toEqual([['fake', 'bridge']]);
    host.send(resume());

    const opened = await host.cmd(openCmd(1));
    expect(opened).toMatchObject({ ok: true, value: { mode: 'opened', esid: expect.stringMatching(/^e_/) } });
    // The open the harness got: built from the executor config (its cwd, its own instance name in run).
    const seen = calls(record).find((c) => c.call === 'open')!;
    expect(seen).toMatchObject({ cwd: work, run: { harness: 'fake', model: 'm', profile: 'default' }, mcp: false });
    expect(seen).not.toHaveProperty('env');

    const accepted = await host.cmd(turnCmd(2, 'turn_1', 'hello'));
    expect(accepted).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await host.waitFor(completed(host, 'turn_1'));
    const evs = host.evs(B);
    gapless(evs);
    expect(evs.map((e) => e.e.body.t)).toEqual(expect.arrayContaining(['turn.started', 'text.snapshot', 'turn.completed']));
    expect(evs.every((e) => e.esid === (opened.value as { esid: string }).esid && e.gen === 1)).toBe(true);

    // The same command again (and the open): the stored answer, `replayed`; the harness ran the turn once.
    expect(await host.cmd(turnCmd(2, 'turn_1', 'hello'))).toMatchObject({ ok: true, value: { state: 'accepted' }, replayed: true });
    expect(await host.cmd(openCmd(1))).toMatchObject({ ok: true, replayed: true });
    expect(calls(record).filter((c) => c.call === 'startTurn')).toHaveLength(1);
    expect(calls(record).filter((c) => c.call === 'open')).toHaveLength(1);
  });

  it('refuses what the executor config decides: a host field, an unknown harness, a cwd outside the roots, a turn while one runs #HX-2', async () => {
    const { host, record } = await start();
    await host.hello();
    host.send(resume());
    expect(await host.cmd(openCmd(1, 1, { env: { SECRET: 'x' } }))).toMatchObject({ ok: false, error: { code: 'field_refused', retryable: false } });
    expect(await host.cmd({ ...openCmd(2, 2, { options: { sdk: {} } }) })).toMatchObject({ ok: false, error: { code: 'field_refused', message: expect.stringContaining('options.sdk') } });
    expect(await host.cmd(openCmd(3, 3, { harness: 'nope' }))).toMatchObject({ ok: false, error: { code: 'harness_unknown' } });
    expect(await host.cmd(openCmd(4, 4, { cwd: '/' }))).toMatchObject({ ok: false, error: { code: 'cwd_refused', message: expect.stringContaining('"/"') } });
    expect(calls(record).filter((c) => c.call === 'open')).toHaveLength(0);

    await host.cmd(openCmd(5, 5));
    expect(await host.cmd(turnCmd(6, 'turn_1', 'long', { gen: 5 }))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    expect(await host.cmd(turnCmd(7, 'turn_2', 'hi', { gen: 5 }))).toMatchObject({ ok: false, error: { code: 'busy', retryable: true } });
    expect(await host.cmd(turnCmd(8, 'turn_3', 'hi', { gen: 5, env: {} }))).toMatchObject({ ok: false, error: { code: 'field_refused' } });
    expect(await host.cmd(turnCmd(9, 'turn_4', 'hi', { gen: 2 }))).toMatchObject({ ok: false, error: { code: 'stale_gen' } });
    expect(await host.cmd({ cid: execCid.interrupt('turn_1'), n: 10, op: 'interrupt', bid: B, gen: 5, he: 1, turnId: 'turn_1' })).toMatchObject({ ok: true, value: { state: 'interrupting' } });
    await host.waitFor(completed(host, 'turn_1'));
    expect(calls(record).filter((c) => c.call === 'startTurn').map((c) => c.turnId)).toEqual(['turn_1']);
  });

  it('a dropped link changes nothing on the machine: the turn runs on, hello reports it, the unacked events replay in order and x stays gapless #HX-6', async () => {
    const { host } = await start();
    await host.hello();
    host.send(resume());
    await host.cmd(openCmd(1));
    await host.cmd(turnCmd(2, 'turn_1', 'long'));
    const started = await host.waitFor(() => host.evs(B).find((f) => f.e.body.t === 'turn.started'));
    host.send({ t: 'ack', a: { [B]: started.x } });

    host.link.ws.terminate();
    const hello = await host.hello(2);
    const b = hello.bindings.find((x) => x.bid === B)!;
    expect(b).toMatchObject({ gen: 1, maxN: 2, floorN: 0 });
    expect(b.turns).toEqual([{ turnId: 'turn_1', n: 2, state: 'running' }]);
    expect(b.lastX).toBeGreaterThanOrEqual(started.x);

    // The host has applied up to `started.x`: everything above it comes again, in order, before the resent command runs.
    host.send(resume({ acks: { [B]: started.x }, syncN: 2 }));
    expect(await host.cmd({ cid: execCid.interrupt('turn_1'), n: 3, op: 'interrupt', bid: B, gen: 1, he: 1, turnId: 'turn_1' })).toMatchObject({ value: { state: 'interrupting' } });
    const end = await host.waitFor(completed(host, 'turn_1'));
    expect(end.e.body).toMatchObject({ status: 'interrupted' });
    const second = host.link.frames.filter((f) => f.t === 'ev') as ExecEv[];
    expect(second.every((e) => e.x > started.x)).toBe(true);
    expect(second.map((e) => e.x)).toEqual([...second.map((e) => e.x)].sort((p, q) => p - q));
    gapless(host.evs(B));
  });

  it('a harness that exits mid-turn ends that turn ambiguous harness_closed; the next turn rebuilds it and runs, not busy #HX-8', async () => {
    const { host, record } = await start();
    await host.hello();
    host.send(resume());
    await host.cmd(openCmd(1));
    expect(await host.cmd(turnCmd(2, 'turn_1', 'die'))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    const end = await host.waitFor(completed(host, 'turn_1'));
    expect(end.e.body).toMatchObject({ status: 'ambiguous', error: { code: 'harness_closed', retryable: false } });
    const closed = await host.waitFor(() => host.evs(B).find((f) => f.closed));
    expect(closed.x).toBe(end.x + 1);
    expect(await host.cmd(turnCmd(3, 'turn_2', 'hello'))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    expect((await host.waitFor(completed(host, 'turn_2'))).e.body).toMatchObject({ status: 'completed' });
    expect(calls(record).filter((c) => c.call === 'startTurn').map((c) => c.turnId)).toEqual(['turn_1', 'turn_2']);
    gapless(host.evs(B));
  });

  it('a startTurn whose intent is on disk with no result is answered unknown, never run again (an earlier process\'s or this one\'s) #HX-5', async () => {
    const { host, exec, record } = await start();
    await host.hello();
    host.send(resume());
    await host.cmd(openCmd(1));
    // This process journaled the intent, then could not journal the result (a full disk): the copy must not run it.
    const rt = [...exec.runtimes.values()][0]!;
    rt.journal.append({ k: 'intent', bid: B, cid: execCid.startTurn('turn_9'), n: 2, turnId: 'turn_9', inst: rt.instanceId }, true);
    expect(await host.cmd(turnCmd(2, 'turn_9', 'hello'))).toMatchObject({ ok: true, value: { state: 'unknown' } });
    expect(calls(record).filter((c) => c.call === 'startTurn')).toHaveLength(0);
    // The binding is free for the next turn.
    expect(await host.cmd(turnCmd(3, 'turn_10', 'hello'))).toMatchObject({ ok: true, value: { state: 'accepted' } });
  });

  it('a wrong token is refused at the upgrade: no frame, one log line, slow retries #HX-1', async () => {
    const { host, logs } = await start();
    await host.hello();
    // The host no longer takes this machine's token; the live link is cut, every new upgrade is refused.
    host.token = 'aiom_m_cccccccccccccccccccc_' + 'X'.repeat(43);
    host.link.ws.terminate();
    await host.waitFor(() => host.refused >= 2, 5000).catch((e) => {
      throw new Error(`${e.message}\n${logs.join('\n')}`);
    });
    expect(host.links).toHaveLength(1);
    expect(logs.filter((l) => l.includes('refused this machine'))).toHaveLength(1);
    expect(logs.join('\n')).not.toContain('aiom_');
  }, 15_000);

  it('a host epoch below one already seen is told so with bye, and nothing else is sent', async () => {
    const { host } = await start();
    await host.hello();
    host.hostEpoch = 5;
    host.link.ws.terminate();
    await host.hello(2);
    // An older host process (a lower epoch) dials in after the newer one was seen.
    host.hostEpoch = 2;
    host.link.ws.terminate();
    const bye = await host.waitFor(() => host.links.length >= 3 && host.links[2]!.frames.find((f) => f.t === 'bye'));
    expect(bye).toEqual({ t: 'bye', reason: 'stale_host_epoch', seen: 5 });
    expect(host.links[2]!.frames.map((f) => f.t)).toEqual(['bye']);
  });

  it('driven headless respond: applies once, replays duplicate cid, fences by esid, re-offers on open rebind, and withdraws gone requests as runtime_cancelled #HX-11', async () => {
    const { host, record, stateDir, configPath, exec } = await start();
    const hello = await host.hello();
    expect(hello.exec.features).toContain('respond.driven');
    host.send(resume());

    const opened = await host.cmd(openCmd(1));
    const esid = (opened.value as { esid: string }).esid;

    // 1. Unknown request refused `unknown_request`, never calls harness.
    expect(await host.cmd({ cid: execCid.respond('req_missing'), n: 2, op: 'respond', bid: B, gen: 1, esid, he: 1, requestId: 'req_missing', decision: { kind: 'allow_once' } })).toMatchObject({
      ok: false,
      error: { code: 'unknown_request', retryable: false },
    });
    expect(calls(record).filter((c) => c.call === 'respond')).toHaveLength(0);

    // 2. Open approval request, rebind `open` with same esid -> re-emits request.opened before `open` res and lists openRequests.
    expect(await host.cmd(turnCmd(3, 'turn_req', 'approve req_1'))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await host.waitFor(() => host.evs(B).find((f) => f.e.body.t === 'request.opened' && f.e.body.requestId === 'req_1'));
    const beforeRebindCount = host.evs(B).filter((f) => f.e.body.t === 'request.opened' && f.e.body.requestId === 'req_1').length;
    const rebound = await host.cmd(openCmd(4, 2, { esid }));
    expect(rebound).toMatchObject({ ok: true, value: { esid, mode: 'rebound', openRequests: ['req_1'] } });
    const afterRebindCount = host.evs(B).filter((f) => f.e.body.t === 'request.opened' && f.e.body.requestId === 'req_1').length;
    expect(afterRebindCount).toBe(beforeRebindCount + 1);

    // 3. Stale esid refused `unknown_request`, never calls harness.
    expect(await host.cmd({ cid: 'r:req_1:stale', n: 5, op: 'respond', bid: B, gen: 2, esid: 'e_aaaaaaaaaaaaaaaaaaaaaaaaaa', he: 1, requestId: 'req_1', decision: { kind: 'deny' } })).toMatchObject({
      ok: false,
      error: { code: 'unknown_request' },
    });
    expect(calls(record).filter((c) => c.call === 'respond')).toHaveLength(0);

    // 4. Valid respond applies once; duplicate cid replays stored result; different cid after answer gets `already_resolved`.
    const respondCmd = { cid: execCid.respond('req_1'), n: 6, op: 'respond' as const, bid: B, gen: 2, esid, he: 1, requestId: 'req_1', decision: { kind: 'allow_once' as const } };
    expect(await host.cmd(respondCmd)).toMatchObject({ ok: true, value: { state: 'applied' } });
    expect(await host.cmd(respondCmd)).toMatchObject({ ok: true, value: { state: 'applied' }, replayed: true });
    expect(await host.cmd({ ...respondCmd, cid: 'r:req_1:second', n: 7 })).toMatchObject({ ok: true, value: { state: 'already_resolved' } });
    await host.waitFor(completed(host, 'turn_req'));
    expect(calls(record).filter((c) => c.call === 'respond' && c.requestId === 'req_1')).toHaveLength(1);
    expect(host.evs(B).some((f) => f.e.body.t === 'text.snapshot' && f.e.body.text === 'approved:req_1:allow_once')).toBe(true);

    // 5. Executor restarts while another request is open -> settleOrphans withdraws it (`decision: null, by: 'runtime_cancelled'`), never answered.
    expect(await host.cmd(turnCmd(8, 'turn_orphan', 'approve req_orphan', { gen: 2 }))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await host.waitFor(() => host.evs(B).find((f) => f.e.body.t === 'request.opened' && f.e.body.requestId === 'req_orphan'));
    await exec.stop();
    const exec2 = await startExecutor({ stateDir, configPath, log: quietLog([]), timers });
    cleanup.push(() => exec2.stop());
    const h2 = await host.hello(2);
    host.send(resume({ acks: { [B]: 0 }, racks: { [B]: 7 }, bindings: { [B]: 'keep' }, syncN: h2.syncN + 1 }));
    const withdrawn = await host.waitFor(() => host.evs(B).find((f) => f.e.body.t === 'request.resolved' && f.e.body.requestId === 'req_orphan'));
    expect(withdrawn.e.body).toEqual({ t: 'request.resolved', requestId: 'req_orphan', decision: null, by: 'runtime_cancelled' });
    // Late respond after restart gets `unknown_request`, never calls harness.
    expect(await host.cmd({ cid: execCid.respond('req_orphan'), n: 9, op: 'respond', bid: B, gen: 2, esid, he: 1, requestId: 'req_orphan', decision: { kind: 'allow_once' } })).toMatchObject({
      ok: false,
      error: { code: 'unknown_request' },
    });
    expect(calls(record).filter((c) => c.call === 'respond' && c.requestId === 'req_orphan')).toHaveLength(0);
  }, 30_000);

  it('a respond whose intent is on disk with no result is answered unknown, never delivered to the harness again #HX-11 #HX-5', async () => {
    const { host, exec, record } = await start();
    await host.hello();
    host.send(resume());
    const opened = await host.cmd(openCmd(1));
    const esid = (opened.value as { esid: string }).esid;
    expect(await host.cmd(turnCmd(2, 'turn_ri', 'approve req_ri'))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await host.waitFor(() => host.evs(B).find((f) => f.e.body.t === 'request.opened' && f.e.body.requestId === 'req_ri'));
    // Simulate a crash/disk failure after respond.intent was fsynced and before `res` was written.
    const rt = [...exec.runtimes.values()][0]!;
    rt.journal.append({ k: 'respond.intent', bid: B, cid: execCid.respond('req_ri'), n: 3, requestId: 'req_ri', inst: rt.instanceId }, true);
    expect(await host.cmd({ cid: execCid.respond('req_ri'), n: 3, op: 'respond', bid: B, gen: 1, esid, he: 1, requestId: 'req_ri', decision: { kind: 'allow_once' } })).toMatchObject({
      ok: false,
      error: { code: 'unknown', retryable: false },
    });
    expect(calls(record).filter((c) => c.call === 'respond' && c.requestId === 'req_ri')).toHaveLength(0);
  });

  it('reports configured limits and activeHarnesses in hello and emits live capacity updates on open and close #PL-1', async () => {
    const { host } = await start({ limits: { maxConcurrentHarnesses: 3, maxBindings: 8 } });
    const h = await host.hello();
    expect(h.limits).toEqual({ maxConcurrentHarnesses: 3, maxBindings: 8 });
    expect(h.activeHarnesses).toBe(0);
    host.send(resume());

    expect(await host.cmd(openCmd(1))).toMatchObject({ ok: true });
    const up = await host.waitFor(() => host.link.frames.find((f) => f.t === 'capacity' && f.activeHarnesses === 1));
    expect(up).toEqual({ t: 'capacity', activeHarnesses: 1 });

    expect(await host.cmd({ cid: 'c:1', n: 2, op: 'close', bid: B, gen: 1, he: 1, reason: 'done' })).toMatchObject({ ok: true });
    const down = await host.waitFor(() => host.link.frames.find((f) => f.t === 'capacity' && f.activeHarnesses === 0));
    expect(down).toEqual({ t: 'capacity', activeHarnesses: 0 });
  });
});
