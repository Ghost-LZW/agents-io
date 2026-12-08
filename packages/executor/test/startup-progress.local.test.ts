import { fork, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ensurePrivateDir,
  execCid,
  writePrivateFile,
  type DaemonToKeeperMsg,
  type StartupProgress,
} from '@agents-io/protocol';
import { writeSlotMeta, setCurrentSlot } from '@agents-io/keeper';
import { runExecutor } from '../src/executor.js';
import { Journal } from '../src/journal.js';
import { acquireLock } from '../src/lock.js';
import { hostDir, journalDir, tokenPath } from '../src/paths.js';
import { FakeHost, HOST_ID, TOKEN, bid, root, setup } from './helpers.js';

const BUNDLE_DIST_MAIN = join(root, 'packages', 'executor', 'dist', 'main.js');
const PACKAGES_KEEP_TIMEOUT_MS = 30_000;

const cleanups: Array<() => Promise<void> | void> = [];
const dirs: string[] = [];

function makeTmpDir(prefix = 'aio-sp-'): string {
  const dir = mkdtempSync(join('/tmp', prefix));
  dirs.push(dir);
  return dir;
}

function populateLargeJournal(jDir: string, numTurns = 3_000, eventsPerTurn = 6): void {
  const j = Journal.open(jDir);
  const B = bid('z');
  j.append({ k: 'bind', bid: B, esid: `e_${'e'.repeat(26)}`, gen: 1, he: 1, harness: 'fake', open: { run: { harness: 'h', model: 'm', profile: 'default' } } });
  let x = 0;
  let n = 1;
  for (let i = 1; i <= numTurns; i++) {
    const tid = `turn_${i}`;
    const cid = execCid.startTurn(tid);
    j.append({ k: 'intent', bid: B, cid, n, turnId: tid, inst: 'i_test' });
    j.append({ k: 'res', bid: B, cid, n, ok: true, value: { state: 'accepted' } });
    for (let e = 0; e < eventsPerTurn; e++) {
      x += 1;
      j.append({
        k: 'ev',
        bid: B,
        esid: `e_${'e'.repeat(26)}`,
        gen: 1,
        x,
        e: {
          ts: 1700000000000 + i,
          level: 'detail',
          audience: 'status',
          durability: 'durable',
          turnId: tid,
          body: { t: 'text.snapshot', text: `msg-${i}-${e}-${'x'.repeat(80)}` },
        },
      });
    }
    j.append({ k: 'ack', bid: B, x });
    j.append({ k: 'rack', bid: B, n });
    n += 1;
  }
  j.close();
}

afterEach(async () => {
  for (const fn of cleanups.reverse()) await fn();
  cleanups.length = 0;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('non-blocking executor start, pre-sync dial, and startup abort (#HX-5)', () => {
  it('dials host in pre-sync starting mode and emits starting -> replaying -> hello on a multi-MB journal', async () => {
    const host = new FakeHost();
    cleanups.push(() => host.close());
    const url = await host.ready();
    const s = setup(url);
    dirs.push(s.base);

    const jDir = journalDir(s.stateDir, HOST_ID);
    populateLargeJournal(jDir, 3_000, 6); // ~24,000 records (~5 MB)

    const progressUpdates: StartupProgress[] = [];
    const exec = await runExecutor({
      stateDir: s.stateDir,
      configPath: s.configPath,
      log: () => undefined,
      timers: { backoffMinMs: 50, backoffMaxMs: 200, refusedMs: 400 },
      onStartupProgress: (p) => progressUpdates.push(p),
    });
    cleanups.push(() => exec.stop());

    const hello = await host.hello();
    expect(hello.t).toBe('hello');
    host.send({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 1 });

    expect(progressUpdates[0]?.stage).toBe('starting');
    const replayUpdates = progressUpdates.filter((p) => p.stage === 'replaying');
    expect(replayUpdates.length).toBeGreaterThanOrEqual(2);
    expect(replayUpdates.at(-1)?.bytesDone).toBe(replayUpdates.at(-1)?.bytesTotal);
    expect(replayUpdates.at(-1)?.records).toBeGreaterThanOrEqual(20_000);

    // Pre-sync `starting` frames arrived on the host link BEFORE `hello`!
    const frames = host.link.frames;
    const helloIdx = frames.findIndex((f) => f.t === 'hello');
    expect(helloIdx).toBeGreaterThan(0);
    const startingFrames = frames.slice(0, helloIdx).filter((f) => f.t === 'starting');
    expect(startingFrames.length).toBeGreaterThanOrEqual(1);
    expect(startingFrames.some((f) => f.stage === 'replaying' || f.stage === 'starting')).toBe(true);
  }, PACKAGES_KEEP_TIMEOUT_MS);

  it('SIGTERM during large journal replay aborts cleanly, releases lock, and exits 0', async () => {
    const host = new FakeHost();
    cleanups.push(() => host.close());
    const url = await host.ready();
    const s = setup(url);
    dirs.push(s.base);
    populateLargeJournal(journalDir(s.stateDir, HOST_ID), 12_000, 6); // ~96,000 records (~20 MB)

    const child = spawn(
      process.execPath,
      [BUNDLE_DIST_MAIN, 'run', '--state', s.stateDir, '--config', s.configPath],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    cleanups.push(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    });

    // Wait until the executor has actually connected and started replaying before sending SIGTERM.
    await host.waitFor(() => host.links[0]?.frames.find((f) => f.t === 'starting' && f.stage === 'replaying'), 10_000);
    child.kill('SIGTERM');

    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    expect(exit.code).toBe(0);
    expect(exit.signal).toBeNull();

    // Lock was cleanly released before exit.
    const release = acquireLock(s.stateDir);
    release();
  }, PACKAGES_KEEP_TIMEOUT_MS);

  it('keeper drain during journal replay sends released(clean=true) and exits 0 without fatal', async () => {
    const base = makeTmpDir();
    const slotsDir = join(base, 'slots');
    const stateDir = join(base, 'state');
    const work = join(base, 'work');
    mkdirSync(join(slotsDir, 'a'), { recursive: true });
    mkdirSync(work, { recursive: true });
    writeSlotMeta(slotsDir, 'a', {
      version: '0.1.0',
      schemaVersion: 1,
      minReaderVersion: 1,
      stagedAt: Date.now(),
    });
    setCurrentSlot(slotsDir, 'a');
    ensurePrivateDir(hostDir(stateDir, HOST_ID));
    writePrivateFile(tokenPath(stateDir, HOST_ID), TOKEN);
    const configPath = join(base, 'config.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        hosts: { [HOST_ID]: { url: 'ws://127.0.0.1:1/executor' } },
        harnesses: { fake: { use: 'bridge', command: process.execPath, args: ['-e', ''] } },
        cwdRoots: [work],
        defaultCwd: work,
        observe: { enabled: false },
      }),
    );
    populateLargeJournal(journalDir(stateDir, HOST_ID), 12_000, 6); // ~96,000 records (~20 MB)

    const child: ChildProcess = fork(
      BUNDLE_DIST_MAIN,
      ['run', '--state', stateDir, '--config', configPath],
      {
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        env: {
          ...process.env,
          AIO_KEEPER_CONTROL: '1',
          AIO_KEEPER_GEN: '1',
          AIO_SLOTS_DIR: slotsDir,
          AIO_SLOT: 'a',
          AIO_PREWARM: '0',
        },
      },
    );
    cleanups.push(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    });

    const msgs: DaemonToKeeperMsg[] = [];
    let sentDrain = false;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out; msgs=${JSON.stringify(msgs)}`)), 15_000);
      child.on('message', (raw) => {
        const m = raw as DaemonToKeeperMsg;
        msgs.push(m);
        if (m.t === 'starting' && m.stage === 'replaying' && !sentDrain) {
          sentDrain = true;
          child.send({ t: 'drain', reason: 'shutdown' });
        }
      });
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        expect(code).toBe(0);
        expect(signal).toBeNull();
        resolve();
      });
    });

    expect(msgs.some((m) => m.t === 'starting' && m.stage === 'starting')).toBe(true);
    expect(msgs.some((m) => m.t === 'starting' && m.stage === 'replaying')).toBe(true);
    expect(msgs.some((m) => m.t === 'released' && m.clean === true)).toBe(true);
    expect(msgs.some((m) => m.t === 'fatal')).toBe(false);
    expect(existsSync(join(stateDir, 'lock'))).toBe(false);
  }, PACKAGES_KEEP_TIMEOUT_MS);
});
