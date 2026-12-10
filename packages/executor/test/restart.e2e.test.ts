import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { execCid } from '@agents-io/protocol';
import { privateHomesEnv } from '@agents-io/testkit';
import { FakeHost, bid, calls, input, loader, root, run, setup } from './helpers.js';

/*
 * aio-exec as its own process, from source, against a stand-in host: a SIGKILL mid-turn
 * (host-executor §7.2, §13 case 1). The turn is settled `ambiguous executor_restarted` by the next
 * process, the harness saw one `startTurn`, the resent command gets the journal's answer, and the
 * next turn resumes the native session on a rebuilt harness.
 */

const main = join(root, 'packages', 'executor', 'src', 'main.ts');
let children: ChildProcess[] = [];
let hosts: FakeHost[] = [];
afterEach(async () => {
  for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  for (const h of hosts) await h.close();
  children = [];
  hosts = [];
});

function execProcess(stateDir: string, configPath: string) {
  const out: string[] = [];
  const child = spawn(process.execPath, [...loader, main, 'run', '--state', stateDir, '--config', configPath], { stdio: ['ignore', 'pipe', 'pipe'], env: privateHomesEnv() });
  child.stderr!.on('data', (d) => out.push(String(d)));
  children.push(child);
  return { child, out };
}

const B = bid('a');

describe('aio-exec across a SIGKILL', () => {
  it('a turn running at the kill ends ambiguous, is never started again, and the next turn resumes the native session #HX-5', async () => {
    const host = new FakeHost();
    hosts.push(host);
    const s = setup(await host.ready());

    const first = execProcess(s.stateDir, s.configPath);
    const hello1 = await host.hello(1).catch((e) => {
      throw new Error(`${e.message}\n${first.out.join('')}`);
    });
    expect(hello1.bindings).toEqual([]);
    host.send({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 1 });
    const opened = await host.cmd({ cid: execCid.open(B, 1, 1), n: 1, op: 'open', bid: B, gen: 1, he: 1, harness: 'fake', run });
    const esid1 = (opened.value as { esid: string }).esid;
    const startTurn = { cid: execCid.startTurn('turn_1'), n: 2, op: 'startTurn' as const, bid: B, gen: 1, he: 1, esid: esid1, turnId: 'turn_1', inputs: [input('in_1', 'long work')] };
    expect(await host.cmd(startTurn)).toMatchObject({ ok: true, value: { state: 'accepted' } });
    const started = await host.waitFor(() => host.evs(B).find((f) => f.e.body.t === 'turn.started'));
    host.send({ t: 'ack', a: { [B]: started.x } });
    await new Promise((r) => setTimeout(r, 100));

    first.child.kill('SIGKILL');
    await new Promise((r) => first.child.once('exit', r));

    const second = execProcess(s.stateDir, s.configPath);
    const hello2 = await host.hello(2).catch((e) => {
      throw new Error(`${e.message}\n${second.out.join('')}`);
    });
    expect(hello2.jid).toBe(hello1.jid);
    const b = hello2.bindings.find((x) => x.bid === B)!;
    expect(b.turns).toEqual([{ turnId: 'turn_1', n: 2, state: 'lost' }]);
    expect(b.lastX).toBeGreaterThan(started.x);

    host.send({ t: 'resume', acks: { [B]: started.x }, racks: {}, bindings: { [B]: 'keep' }, jidKnown: true, syncN: 2 });
    const end = await host.waitFor(() => host.link.frames.find((f) => f.t === 'ev' && f.e.body.t === 'turn.completed'));
    expect(end.e.body).toMatchObject({ turnId: 'turn_1', status: 'ambiguous', error: { code: 'executor_restarted', retryable: false } });

    // The host resends the same command: the journal's first answer, never a second run.
    expect(await host.cmd(startTurn)).toMatchObject({ ok: true, value: { state: 'accepted' }, replayed: true });

    // The next turn rebuilds the harness, resuming the native session the first one bound.
    const next = await host.cmd({ cid: execCid.startTurn('turn_2'), n: 3, op: 'startTurn', bid: B, gen: 1, he: 1, esid: esid1, turnId: 'turn_2', inputs: [input('in_2', 'again')] });
    expect(next).toMatchObject({ ok: true, value: { state: 'accepted' } });
    const done = await host.waitFor(() => host.evs(B).find((f) => f.e.body.t === 'turn.completed' && f.e.body.turnId === 'turn_2'));
    expect(done.e.body).toMatchObject({ status: 'completed' });
    expect(done.esid).not.toBe(esid1);
    expect(host.evs(B).some((f) => f.e.body.t === 'session.bound' && f.esid === done.esid)).toBe(true);

    const record = calls(s.record);
    expect(record.filter((c) => c.call === 'startTurn').map((c) => c.turnId)).toEqual(['turn_1', 'turn_2']);
    const opens = record.filter((c) => c.call === 'open');
    expect(opens).toHaveLength(2);
    expect(opens[1]).toMatchObject({ resume: `native-${B}` });
    // Every x of the binding, over both processes, once and in order.
    const xs = [...new Set(host.evs(B).map((e) => e.x))].sort((p, q) => p - q);
    expect(xs).toEqual(xs.map((_, i) => i + 1));

    second.child.kill('SIGTERM');
    await new Promise((r) => second.child.once('exit', r));
  }, 60_000);
});
