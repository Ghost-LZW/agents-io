import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecObservedFrame } from '@agents-io/protocol';
import type { ExecutorConfig } from '../src/config.js';
import { HostRuntime } from '../src/bindings.js';
import { Journal } from '../src/journal.js';
import { Dialer } from '../src/link.js';
import { Observer } from '../src/observe/observer.js';
import { FakeHost, HOST_ID, TOKEN, tmp } from './helpers.js';
import { claudeDir, psText, type FakeProc } from './observe/helpers.js';

/*
 * What an executor tells its host of its terminal agents when it cannot list them (`ps` does not
 * answer on a loaded machine): never an empty list it did not scan. A fresh executor whose first
 * scan has not succeeded says the list is unknown in `hello`; one that listed before and now fails
 * sends its kept list once, marked stale, and once more when it lists again.
 */

const T = 1_796_000_000;
const CLEANUP: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of CLEANUP.splice(0).reverse()) await fn();
});

const timedOut = () => Object.assign(new Error('ps did not answer within 5000 ms'), { code: 'ETIMEDOUT' });

async function live(observer: Observer) {
  const base = tmp('aio-observe-stale-');
  const host = new FakeHost();
  const url = await host.ready();
  const sDir = join(base, 'host');
  mkdirSync(sDir, { recursive: true });
  const journal = Journal.open(join(sDir, 'journal'));
  const cfg = { hosts: { [HOST_ID]: { url } }, cwdRoots: [base], defaultCwd: base, instances: new Map(), observe: { enabled: false } } as unknown as ExecutorConfig;
  const runtime = new HostRuntime({ hostId: HOST_ID, journal, config: cfg, log: () => undefined, observer });
  const dialer = new Dialer({ url, token: TOKEN, runtime, log: () => undefined });
  CLEANUP.push(async () => {
    await dialer.stop();
    await runtime.stop();
    journal.close();
    await host.close();
  });
  dialer.start();
  const hello = await host.hello();
  host.send({ t: 'resume', syncN: 1, acks: {}, racks: {}, bindings: {}, jidKnown: true });
  while (dialer.status !== 'live') await new Promise((r) => setTimeout(r, 15));
  const observed = () => host.link.frames.filter((f) => f.t === 'observed') as ExecObservedFrame[];
  return { host, hello, observed };
}

describe('an executor never announces a list of terminal agents it did not prove', () => {
  it('a first scan that fails: hello carries no observed list, only that it is unknown', async () => {
    const observer = new Observer({ claudeConfigDirs: [], codexHomes: [], agyHomes: [], herdr: 'off', uid: 501, ps: () => Promise.reject(timedOut()), scanMs: 60_000 });
    CLEANUP.push(() => observer.stop());
    await observer.scan();
    expect(observer.failed).toBe(true);
    const m = await live(observer);
    expect(m.hello.observed).toBeUndefined();
    expect(m.hello.observedRev).toBeUndefined();
    expect(m.hello.observedState).toBe('unknown');
    await observer.scan();
    await new Promise((r) => setTimeout(r, 100));
    expect(m.observed()).toHaveLength(0);
  });

  it('three agents, then `ps` fails: one frame with the same three and stale.since, none more while failing, one without stale on recovery', async () => {
    const base = tmp('aio-observe-stale-');
    const c = claudeDir(base);
    const procs: FakeProc[] = [];
    for (let i = 0; i < 3; i++) {
      const id = `5b1e0c2a-111${i}-4c2d-9e3f-0a1b2c3d4e5f`;
      c.registry(4100 + i, { sessionId: id, cwd: base, procStartSec: T + i });
      c.transcript(base, id, [{ type: 'user', timestamp: new Date((T + i) * 1000).toISOString(), message: { role: 'user', content: 'hi' } }]);
      procs.push({ pid: 4100 + i, ppid: 1, startSec: T + i, command: 'claude' });
    }
    let fail = false;
    const observer = new Observer({ claudeConfigDirs: [c.dir], codexHomes: [], agyHomes: [], herdr: 'off', uid: 501, cwdRoots: [base], ps: () => (fail ? Promise.reject(timedOut()) : psText(procs)), scanMs: 60_000 });
    CLEANUP.push(() => observer.stop());
    await observer.scan();
    const m = await live(observer);
    expect(m.hello.observed).toHaveLength(3);
    const rev = m.hello.observedRev;

    fail = true;
    await observer.scan();
    const stale = await m.host.waitFor(() => m.observed()[0], 6000);
    expect(stale.rev).toBe(rev);
    expect(stale.list).toHaveLength(3);
    expect(stale.stale).toMatchObject({ since: expect.any(Number), reason: expect.stringContaining('ps did not answer') });
    expect(stale.scannedAt).toEqual(expect.any(Number));
    await observer.scan();
    await observer.scan();
    await new Promise((r) => setTimeout(r, 2300));
    expect(m.observed()).toHaveLength(1);

    fail = false;
    await observer.scan();
    const back = await m.host.waitFor(() => m.observed()[1], 6000);
    expect(back.rev).toBe(rev);
    expect(back.list).toHaveLength(3);
    expect(back.stale).toBeUndefined();
  }, 20_000);
});
