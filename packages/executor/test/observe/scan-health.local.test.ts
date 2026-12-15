import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Discovery } from '../../src/observe/discover.js';
import type { HerdrExec } from '../../src/observe/herdr.js';
import { Observer } from '../../src/observe/observer.js';
import { fakeHerdr } from '../pane/helpers.js';
import { claudeDir, psText, tmp, type FakeProc } from './helpers.js';

/*
 * Observation on a loaded machine (`ps` slow or timing out, herdr slow): the scan never holds the
 * executor's event loop, one scan runs at a time for every caller, a failing scan backs off, a
 * failed scan keeps the list it had (marked stale, once), and a herdr that did not answer flips no
 * pane agent to read-only.
 */

const T = 1_796_000_000;

let cleanup: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanup.reverse()) c();
  cleanup = [];
  vi.useRealTimers();
});

const timedOut = () => Object.assign(new Error('ps did not answer within 5000 ms'), { code: 'ETIMEDOUT' });

/** Three Claude Code sessions someone started by hand, with their registry files and transcripts. */
function threeAgents() {
  const base = tmp();
  const c = claudeDir(base);
  const procs: FakeProc[] = [];
  for (let i = 0; i < 3; i++) {
    const pid = 4100 + i;
    const id = `5b1e0c2a-111${i}-4c2d-9e3f-0a1b2c3d4e5f`;
    c.registry(pid, { sessionId: id, cwd: base, procStartSec: T + i });
    c.transcript(base, id, [{ type: 'user', timestamp: new Date((T + i) * 1000).toISOString(), message: { role: 'user', content: 'hi' } }]);
    procs.push({ pid, ppid: 1, startSec: T + i, command: 'claude' });
  }
  return { base, c, text: psText(procs) };
}

describe('the observe scan on a loaded machine', () => {
  it('a `ps` that does not answer never holds the event loop: a 50 ms timer fires on time while it runs', async () => {
    // A `ps` on PATH that takes 6 s (as on a machine at load 150); the scan gives it 1 s.
    const bin = join(tmp(), 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'ps'), '#!/bin/sh\nexec sleep 6\n');
    chmodSync(join(bin, 'ps'), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path ?? '/usr/bin:/bin'}`;
    cleanup.push(() => (process.env.PATH = path));

    const obs = new Observer({ claudeConfigDirs: [], codexHomes: [], agyHomes: [], herdr: 'off', uid: 501, psTimeout: { minMs: 1000, maxMs: 1000 } });
    cleanup.push(() => obs.stop());
    const h = monitorEventLoopDelay({ resolution: 10 });
    h.enable();
    const firedAfter: number[] = [];
    const t0 = Date.now();
    const timer = new Promise<void>((r) =>
      setTimeout(() => {
        firedAfter.push(Date.now() - t0);
        r();
      }, 50),
    );
    const scanned = obs.scan();
    await timer;
    await scanned;
    h.disable();
    // The timer was not held for the scan; the loop never stalled.
    expect(firedAfter[0]!).toBeLessThan(400);
    expect(h.percentile(99) / 1e6).toBeLessThan(50);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
    expect(obs.failed).toBe(true);
    expect(obs.known).toBe(false);
  }, 20_000);

  it('one scan at a time for every caller; a failed attempt counts as fresh; the wait grows on failures and resets on a success', async () => {
    let calls = 0;
    let fail = true;
    let release: (() => void) | undefined;
    const ps = () =>
      new Promise<string>((resolve, reject) => {
        calls++;
        release = () => (fail ? reject(timedOut()) : resolve(psText([])));
      });
    const obs = new Observer({ claudeConfigDirs: [], codexHomes: [], agyHomes: [], herdr: 'off', uid: 501, ps, scanMs: 100, maxBackoffMs: 800 });
    cleanup.push(() => obs.stop());

    // Five callers at once (adopted sessions, a reopen, a held check): one `ps`.
    const all = Promise.all([obs.snapshot(), obs.snapshot(0), obs.scan(), obs.snapshot(), obs.scan()]);
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toBe(1);
    release!();
    await all;
    expect(calls).toBe(1);
    // A burst right after the failure runs no `ps` each.
    await obs.snapshot();
    await obs.snapshot();
    expect(calls).toBe(1);

    // The loop's wait: 100, 200, 400, 800, 800 after failures; 100 again after a success.
    const waits: number[] = [obs.nextDelayMs()];
    for (let i = 0; i < 4; i++) {
      const p = obs.scan();
      release!();
      await p;
      waits.push(obs.nextDelayMs());
    }
    expect(waits).toEqual([100, 200, 400, 800, 800]);
    fail = false;
    const ok = obs.scan();
    release!();
    await ok;
    expect(obs.nextDelayMs()).toBe(100);
  });

  it('the scan loop is a timeout after each scan, backing off while `ps` fails, back to its pace after a success', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const at: number[] = [];
    let fail = true;
    const t0 = Date.now();
    const ps = () => {
      at.push(Date.now() - t0);
      if (fail) throw timedOut();
      return psText([]);
    };
    const obs = new Observer({ claudeConfigDirs: [], codexHomes: [], agyHomes: [], herdr: 'off', uid: 501, ps, scanMs: 100, maxBackoffMs: 800 });
    cleanup.push(() => obs.stop());
    obs.start();
    await vi.advanceTimersByTimeAsync(2400);
    expect(at).toEqual([0, 100, 300, 700, 1500, 2300]);
    fail = false;
    await vi.advanceTimersByTimeAsync(800); // the next try (at 3100) succeeds
    const n = at.length;
    await vi.advanceTimersByTimeAsync(300);
    expect(at.length - n).toBeGreaterThanOrEqual(2); // every 100 ms again
    obs.stop();
  });

  it('a failure after a good scan keeps the list, tells listeners once (stale), and the next good scan clears it', async () => {
    const a = threeAgents();
    let fail = false;
    const obs = new Observer({ claudeConfigDirs: [a.c.dir], codexHomes: [], agyHomes: [], herdr: 'off', uid: 501, cwdRoots: [a.base], ps: () => (fail ? Promise.reject(timedOut()) : a.text), scanMs: 60_000 });
    cleanup.push(() => obs.stop());
    let heard = 0;
    obs.onChange(() => heard++);
    await obs.scan();
    expect(obs.entries()).toHaveLength(3);
    const rev = obs.rev;
    heard = 0;

    fail = true;
    await obs.scan();
    await obs.scan();
    await obs.scan();
    expect(obs.entries()).toHaveLength(3);
    expect(obs.rev).toBe(rev);
    expect(obs.stale).toMatchObject({ since: expect.any(Number), reason: expect.stringContaining('ps did not answer') });
    const since = obs.stale!.since;
    expect(heard).toBe(1);

    fail = false;
    await obs.scan();
    expect(obs.stale).toBeUndefined();
    expect(obs.entries()).toHaveLength(3);
    expect(obs.rev).toBe(rev);
    expect(heard).toBe(2);
    expect(obs.scannedAt).toBeGreaterThanOrEqual(since);
  });

  it('a herdr timeout keeps the pane, input and state, notifying once on herdrStale and once on recovery without raising rev', async () => {
    const base = tmp();
    const c = claudeDir(base);
    const SESSION = '5b1e0c2a-1111-4c2d-9e3f-0a1b2c3d4e5f';
    const PID = 4001;
    c.registry(PID, { sessionId: SESSION, cwd: base, procStartSec: T, status: 'idle' });
    c.transcript(base, SESSION, [{ type: 'user', timestamp: new Date(T * 1000).toISOString(), message: { role: 'user', content: 'hi' } }]);
    const ps = () =>
      psText([
        { pid: 50, ppid: 1, startSec: T - 1000, command: 'herdr server' },
        { pid: 101, ppid: 50, startSec: T - 60, command: '-zsh' },
        { pid: PID, ppid: 101, startSec: T, command: 'claude' },
      ]);
    const f = fakeHerdr({ shellPid: 101, terminals: { 'term-1': 'w1:p1' } });
    let silent = false;
    const herdrExec: HerdrExec = async (p, a, t) => {
      if (silent) return undefined; // timed out
      const r = await f.exec(p, a, t);
      return r.ok ? r.stdout : undefined;
    };
    const obs = new Observer({ claudeConfigDirs: [c.dir], codexHomes: [], agyHomes: [], uid: 501, cwdRoots: [base], ps, herdrExec, input: 'pane', scanMs: 60_000 });
    cleanup.push(() => obs.stop());
    await obs.scan();
    const before = obs.entries().find((e) => e.nativeId === SESSION)!;
    expect(before).toMatchObject({ input: 'pane', where: { mux: 'herdr', pane: 'w1:p1' } });
    expect(before.herdrStale).toBeUndefined();
    const rev = obs.rev;
    const heard = vi.fn();
    obs.onChange(heard);

    silent = true;
    await obs.scan();
    expect(heard).toHaveBeenCalledTimes(1);
    await obs.scan();
    expect(heard).toHaveBeenCalledTimes(1);
    const during = obs.entries().find((e) => e.nativeId === SESSION)!;
    expect(during).toMatchObject({ input: 'pane', where: { mux: 'herdr', pane: 'w1:p1' }, state: before.state, herdrStale: true });
    expect(during.note).toBe(before.note);
    expect(obs.rev).toBe(rev);

    silent = false;
    await obs.scan();
    expect(heard).toHaveBeenCalledTimes(2);
    await obs.scan();
    expect(heard).toHaveBeenCalledTimes(2);
    const after = obs.entries().find((e) => e.nativeId === SESSION)!;
    expect(after.herdrStale).toBeUndefined();
    expect(after).toMatchObject({ input: 'pane', where: { mux: 'herdr', pane: 'w1:p1' } });
    expect(obs.rev).toBe(rev);
  });

  it('Discovery sizes the `ps` timeout from the last good run (3x, at least 5 s, at most 30 s)', async () => {
    let took = 0;
    const seen: number[] = [];
    const d = new Discovery({
      claudeConfigDirs: [],
      codexHomes: [],
      agyHomes: [],
      herdr: 'off',
      uid: 501,
      ps: async ({ timeoutMs }) => {
        seen.push(timeoutMs);
        await new Promise((r) => setTimeout(r, took));
        return psText([]);
      },
    });
    await d.scan();
    took = 40;
    await d.scan();
    await d.scan();
    expect(seen[0]).toBe(5000);
    expect(seen[2]).toBe(5000); // 3x ~40 ms is under the floor
    expect(d.psTimeoutMs()).toBeLessThanOrEqual(30_000);
  });
});
