import { afterEach, describe, expect, it } from 'vitest';
import { execCid, type ExecEv } from '@agents-io/protocol';
import { runExecutor, type RunningExecutor } from '../src/executor.js';
import { FakeHost, bid, calls, input, quietLog, run, setup } from './helpers.js';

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
  const exec: RunningExecutor = await runExecutor({ stateDir: s.stateDir, configPath: s.configPath, log: quietLog(logs), timers });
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
});
