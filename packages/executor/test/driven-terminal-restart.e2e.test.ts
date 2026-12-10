import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SessionEvent, SessionInfo } from '@agents-io/protocol';
import { privateHomesEnv } from '@agents-io/testkit';
import { ask } from '../../../harness/remote/src/feature.js';
import { freePort } from './fault-proxy.js';
import { bid, loader, root, tmp } from './helpers.js';
import { psText } from './observe/helpers.js';

/*
 * Real two-process E2E test for driven pane session followed across executor restarts (INVARIANTS RS-10, PL-9):
 *
 * 1. Create a host-driven pane session (`aio new --on box-a --pane`) via real `aio serve` + real separate
 *    `aio-exec` + real `Observer` + fake `herdr.mjs` + `claude-stub.mjs`.
 * 2. Let the real idle close rule (`closeIdleMs`) close the host-opened tab (`session.closing` why='idle').
 * 3. Resume the exact conversation (`--resume <uuid>`) by hand in another herdr pane `w1:p9`.
 *    Verify the host automatically converges to RS-10's state (`observed: false`, `hosting: "terminal"`,
 *    `running: true`, `pane: w1:p9`, zero duplicate `observe:` sessions) without typing into `w1:p9`.
 * 4. Plain executor restart (host stays running): verify zero stale `session.bound` / idle-close notices,
 *    zero bytes typed, still one session with `w1:p9` joined.
 * 5. Executor restart with REAL startup journal compaction (>9 MiB uncompacted journal compacted to KB):
 *    verify checkpoint written, old segments unlinked, still one session with `w1:p9` joined, zero stale events.
 * 6. Broken-host / legacy-journal self-heal on next executor `hello` without typing into `w1:p9`.
 * 7. Person exits `w1:p9`: verify session reports `running: false`, `hosting: "pane"`, `pane: undefined`
 *    (`pane (not running)`) and exit notice names `w1:p9 exited` (not `asked by idle`).
 */

const CLI = join(root, 'packages', 'daemon', 'src', 'cli.ts');
const EXEC = join(root, 'packages', 'executor', 'src', 'main.ts');
const FIX = join(root, 'packages', 'executor', 'test', 'fixtures', 'pane');

interface Proc {
  child: ChildProcess;
  out: () => string;
  err: () => string;
  exited: Promise<void>;
}

const procs: Proc[] = [];
let env: Record<string, string> = {};

function start(args: string[], o: { cwd: string; env?: Record<string, string> }): Proc {
  let out = '';
  let err = '';
  const child = spawn(process.execPath, [...loader, ...args], {
    cwd: o.cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...privateHomesEnv(), AIO_CONFIG: '', AIO_SOCKET: '', ...o.env },
  });
  child.stdout!.on('data', (d) => (out += String(d)));
  child.stderr!.on('data', (d) => (err += String(d)));
  const exited = new Promise<void>((r) => child.once('exit', () => r()));
  const p = { child, out: () => out, err: () => err, exited };
  procs.push(p);
  return p;
}

async function waitFor<T>(what: string, pred: () => T | undefined | false | Promise<T | undefined | false>, ms = 45_000, also?: () => string): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}${also ? `\n${also()}` : ''}`);
    await new Promise((r) => setTimeout(r, 75));
  }
}

function shim(path: string, script: string): string {
  writeFileSync(path, `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`);
  chmodSync(path, 0o755);
  return path;
}

function procStartSec(pid: number): number {
  const raw = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
    encoding: 'utf8',
    env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' },
  }).trim();
  const parsed = Date.parse(`${raw} UTC`);
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : Math.floor(Date.now() / 1000);
}

let dir: string;
let execBase: string;
let stateDir: string;
let execConfigPath: string;
let work: string;
let socket: string;
let configFile: string;
let daemon: Proc;
let execProc: Proc;
let record: string;
let claudeDir: string;
let herdrState: string;
let psFile: string;
let handChild: ChildProcess | undefined;

const cli = async (args: string[]) => {
  const p = start([CLI, ...args, '--socket', socket], { cwd: dir, env });
  await p.exited;
  return { code: p.child.exitCode, out: p.out(), err: p.err() };
};

const herdr = () =>
  JSON.parse(readFileSync(herdrState, 'utf8')) as {
    running: boolean;
    panes?: { pane: string; server?: string; cwd: string; label: string; shellPid: number; terminal?: string }[];
    lines?: { pane: string; line: string }[];
    sent?: { pane: string; text: string }[];
  };

const setHerdr = async (patch: Record<string, unknown>) => {
  const lock = `${herdrState}.lock`;
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch {
      if (Date.now() > deadline) throw new Error('fake herdr state stayed locked');
      await new Promise((r) => setTimeout(r, 5));
    }
  }
  try {
    writeFileSync(herdrState, JSON.stringify({ ...herdr(), ...patch }, null, 2));
  } finally {
    rmdirSync(lock);
  }
};

const starts = () =>
  (existsSync(record) ? readFileSync(record, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []) as {
    argv: string[];
    pid: number;
    cwd: string;
  }[];

const machine = async () => {
  const r = await ask(socket, { op: 'list' });
  return r.ok ? (r.value as { name: string; live: boolean; pane?: unknown }[]).find((m) => m.name === 'box-a') : undefined;
};

const readEvents = (sessionKey: string): SessionEvent[] => {
  const db = new DatabaseSync(join(dir, 'log.sqlite'), { readOnly: true });
  try {
    return (db.prepare('SELECT json FROM events WHERE session_key = ? ORDER BY seq').all(sessionKey) as { json: string }[]).map((r) => JSON.parse(r.json) as SessionEvent);
  } finally {
    db.close();
  }
};

const journalDir = (): string => {
  const hostsDir = join(stateDir, 'hosts');
  const hostId = readdirSync(hostsDir).find((n) => n.startsWith('h_'));
  if (!hostId) throw new Error(`no host dir under ${hostsDir}`);
  return join(hostsDir, hostId, 'journal');
};

const logs = () =>
  `--- daemon ---\n${daemon?.out().slice(-4000)}${daemon?.err().slice(-4000)}\n--- exec ---\n${execProc?.out().slice(-4000)}${execProc?.err().slice(-4000)}`;

async function stopExec(): Promise<void> {
  if (execProc.child.exitCode === null && execProc.child.signalCode === null) {
    execProc.child.kill('SIGTERM');
    await execProc.exited;
  }
  await waitFor('host to see box-a away', async () => (await machine())?.live === false, 20_000, logs);
}

async function startExec(): Promise<void> {
  execProc = start([EXEC, 'run', '--state', stateDir, '--config', execConfigPath], { cwd: execBase, env });
  await waitFor('box-a to reconnect with pane', async () => {
    const m = await machine();
    return m?.live === true && m.pane ? m : false;
  }, 45_000, logs);
}

beforeAll(async () => {
  dir = tmp('aio-dtr-host-');
  execBase = tmp('aio-dtr-exec-');
  stateDir = join(execBase, 'state');
  work = join(execBase, 'work');
  mkdirSync(work, { recursive: true });
  socket = join(dir, 'run', 'aio.sock');
  record = join(execBase, 'stub.jsonl');
  claudeDir = join(execBase, 'claude-config');
  mkdirSync(claudeDir, { recursive: true });
  herdrState = join(execBase, 'herdr.json');
  writeFileSync(herdrState, JSON.stringify({ running: true }));
  psFile = join(execBase, 'ps.txt');
  writeFileSync(psFile, psText([]));

  const bin = join(execBase, 'bin');
  mkdirSync(bin, { recursive: true });
  shim(join(bin, 'herdr'), join(FIX, 'herdr.mjs'));
  const claudeBin = shim(join(bin, 'claude'), join(FIX, 'claude-stub.mjs'));
  const port = await freePort();

  const hostConfig = {
    dataDir: dir,
    socketPath: socket,
    cwd: work,
    console: { enabled: false },
    policy: { owners: ['local:owner'] },
    local: { principal: 'local:owner' },
    harnesses: {
      box: { use: 'remote', machine: 'box-a', target: 'claude' },
    },
    agents: {
      coder: { harness: 'box' },
    },
    defaultHarness: 'box',
    defaultAgent: 'coder',
    executors: {
      listen: { host: '127.0.0.1', port },
      publicUrl: `http://127.0.0.1:${port}`,
      observe: { adopt: 'mux' },
    },
  };
  configFile = join(dir, 'aio.config.json');
  writeFileSync(configFile, JSON.stringify(hostConfig));

  execConfigPath = join(execBase, 'config.json');
  writeFileSync(
    execConfigPath,
    JSON.stringify({
      hosts: {},
      harnesses: {
        claude: {
          use: 'claude-code',
          executable: claudeBin,
          configDir: claudeDir,
          run: { model: 'claude-local-model' },
          env: { STUB_RECORD: record },
        },
      },
      cwdRoots: [work],
      defaultCwd: work,
      observe: { enabled: true, claudeConfigDirs: [claudeDir] },
      pane: { startTimeoutMs: 10_000, closeIdleMs: 10_000 },
    }),
  );

  env = {
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    FAKE_HERDR_STATE: herdrState,
    AIO_EXEC_OBSERVE_PS: psFile,
    AIO_EXEC_OBSERVE_SCAN_MS: '150',
  };

  daemon = start([CLI, 'serve', '--config', configFile], { cwd: dir, env });
  await waitFor('daemon to serve', () => daemon.out().includes('serving on') || daemon.err().includes('serving on'), 60_000, logs);

  const invite = start([CLI, 'executor', 'invite', 'box-a', '--approved', '--socket', socket], { cwd: dir, env });
  await invite.exited;
  expect(invite.child.exitCode, invite.out() + invite.err()).toBe(0);
  const link = invite.out().trim().split('\n')[0]!;
  execProc = start([EXEC, 'join', link, '--state', stateDir, '--config', execConfigPath], { cwd: execBase, env });
  await waitFor('box-a executor to connect', async () => {
    const m = await machine();
    return m?.live === true && m.pane ? m : false;
  }, 60_000, logs);
}, 150_000);

afterAll(async () => {
  if (record) writeFileSync(`${record}.quit`, '');
  if (handChild && handChild.exitCode === null) handChild.kill('SIGKILL');
  for (const p of existsSync(herdrState ?? '') ? (herdr().panes ?? []) : []) {
    try {
      process.kill(p.shellPid, 'SIGKILL');
    } catch {}
  }
  for (const p of procs) if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill('SIGTERM');
  await Promise.race([Promise.all(procs.map((p) => p.exited)), new Promise((r) => setTimeout(r, 10_000))]);
  for (const p of procs) if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill('SIGKILL');
});

describe('driven pane session following a hand-resumed terminal across executor restarts', () => {
  it('idle-closed tab -> hand-resumed terminal -> plain restart -> compacted restart -> broken-host heal -> terminal exit #RS-10 #PL-9', async () => {
    // 1. Create a host-driven pane session on box-a.
    const created = await cli(['new', '--on', 'box-a', '--title', 'Driven Tab', '--pane', '--timeout', '90s', 'first turn']);
    expect(created.code, created.out + created.err + logs()).toBe(0);
    const key = created.out.trim().split('\n')[0]!.split(/\s+/)[0]!;
    expect(created.out).toContain('echo: first turn');

    const st0 = starts();
    expect(st0).toHaveLength(1);
    const uuid = st0[0]!.argv[st0[0]!.argv.indexOf('--session-id') + 1]!;
    expect(uuid).toBeTruthy();
    const origPane = herdr().lines?.[0]?.pane;
    expect(origPane).toBeTruthy();

    // 2. Wait for the REAL idle-close rule (`closeIdleMs: 10_000`) to close the tab.
    await waitFor(
      'idle rule to close original tab and mark session not running',
      async () => {
        const evs = readEvents(key);
        const sawIdleClose = evs.some((e) => e.body.t === 'notice' && e.body.message.includes('asked by idle'));
        if (!sawIdleClose) return false;
        const r = await cli(['sessions', '--json']);
        if (r.code !== 0) return false;
        const info = (JSON.parse(r.out) as SessionInfo[]).find((s) => s.sessionKey === key);
        return info && info.placement?.running === false && info.placement?.pane === undefined ? info : false;
      },
      30_000,
      logs,
    );
    const idleNoticesAfterClose = readEvents(key).filter((e) => e.body.t === 'notice' && e.body.message.includes('asked by idle')).length;
    expect(idleNoticesAfterClose).toBe(1);

    // 3. A person resumes that exact conversation by hand in another herdr pane `w1:p9`.
    const handPane = 'w1:p9';
    handChild = spawn(process.execPath, [join(FIX, 'claude-stub.mjs'), '--resume', uuid], {
      cwd: work,
      stdio: 'ignore',
      env: {
        ...process.env,
        HERDR_PANE_ID: handPane,
        CLAUDE_CONFIG_DIR: claudeDir,
        STUB_RECORD: record,
      },
    });
    const handPid = handChild.pid!;
    const handRegPath = join(claudeDir, 'sessions', `${handPid}.json`);
    await waitFor('hand-resumed stub registry file', () => existsSync(handRegPath), 15_000);
    const handStartSec = procStartSec(handPid);

    await setHerdr({
      panes: [
        ...(herdr().panes ?? []).filter((p) => p.pane !== handPane),
        { pane: handPane, server: 'default', cwd: realpathSync(work), label: 'Hand Resumed', shellPid: handPid, terminal: 'term-9' },
      ],
    });
    writeFileSync(
      psFile,
      psText([
        { pid: 90001, ppid: 1, startSec: handStartSec - 200, command: '/usr/local/bin/herdr' },
        { pid: 90002, ppid: 90001, startSec: handStartSec - 100, command: '-zsh' },
        { pid: handPid, ppid: 90002, startSec: handStartSec, command: `claude --resume ${uuid}` },
      ]),
    );

    // Host automatically converges to RS-10's state (one host-driven session following `w1:p9`, zero `observe:` duplicates, zero bytes typed).
    const joinedInfo = await waitFor(
      'driven session to automatically follow hand-resumed pane w1:p9',
      async () => {
        const r = await cli(['sessions', '--json']);
        if (r.code !== 0) return false;
        const list = JSON.parse(r.out) as SessionInfo[];
        const info = list.find((s) => s.sessionKey === key);
        if (!info) return false;
        if (info.placement?.observed !== false) return false;
        if (info.placement?.hosting !== 'terminal') return false;
        if (info.placement?.running !== true) return false;
        if (info.placement?.pane?.id !== handPane) return false;
        return { list, info };
      },
      30_000,
      logs,
    );
    expect(joinedInfo.list.filter((s) => s.sessionKey.startsWith('observe:'))).toEqual([]);
    expect((await cli(['sessions'])).out.split('\n').find((l) => l.startsWith(key))).toContain(`· terminal herdr ${handPane}`);
    // Nothing was typed into `w1:p9`, and no second tab was opened.
    expect((herdr().sent ?? []).filter((s) => s.pane === handPane)).toEqual([]);
    expect(herdr().lines).toHaveLength(1);

    const seqBeforePlainRestart = readEvents(key).at(-1)?.seq ?? 0;

    // 4. Plain executor restart while host stays running.
    await stopExec();
    await startExec();
    // Allow startup `reopenObserved` / `reopenPanes` to run and settle.
    await new Promise((r) => setTimeout(r, 1500));

    const afterPlainList = JSON.parse((await cli(['sessions', '--json'])).out) as SessionInfo[];
    const afterPlain = afterPlainList.find((s) => s.sessionKey === key)!;
    expect(afterPlain.placement).toMatchObject({
      observed: false,
      hosting: 'terminal',
      running: true,
      pane: { mux: 'herdr', server: 'default', id: handPane },
    });
    expect(afterPlainList.filter((s) => s.sessionKey.startsWith('observe:'))).toEqual([]);
    const plainNewEvs = readEvents(key).filter((e) => e.seq > seqBeforePlainRestart);
    expect(plainNewEvs.some((e) => e.body.t === 'session.bound' && e.body.observe?.origin === 'pane')).toBe(false);
    expect(plainNewEvs.some((e) => e.body.t === 'notice' && e.body.message.includes('asked by idle'))).toBe(false);
    expect((herdr().sent ?? []).filter((s) => s.pane === handPane)).toEqual([]);
    expect(herdr().lines).toHaveLength(1);

    // 5. Executor restart WITH REAL startup journal compaction.
    const seqBeforeCompactRestart = readEvents(key).at(-1)?.seq ?? 0;
    await stopExec();

    // Pad the active journal segment with ~9 MiB of acked records for a forgotten dummy binding so
    // `Journal.openAsync` runs real startup compaction (`shouldCompactOnStart`).
    const jDir = journalDir();
    const segsBefore = readdirSync(jDir).filter((n) => /^seg-\d+\.jsonl$/.test(n)).sort();
    const lastSegPath = join(jDir, segsBefore.at(-1)!);
    const dummyBid = bid('z');
    const dummyEsid = `e_${'z'.repeat(26)}`;
    const padPayload = 'x'.repeat(8192);
    const padLines: string[] = [
      JSON.stringify({ k: 'bind', bid: dummyBid, esid: dummyEsid, gen: 1, he: 1, harness: 'claude', open: { harness: 'claude', run: { harness: 'claude' } } }),
    ];
    for (let x = 1; x <= 1150; x++) {
      padLines.push(
        JSON.stringify({
          k: 'ev',
          bid: dummyBid,
          esid: dummyEsid,
          gen: 1,
          x,
          cls: 'B',
          e: { ts: 1, level: 'detail', audience: 'commentary', durability: 'durable', body: { t: 'headline', text: padPayload } },
        }),
      );
    }
    padLines.push(JSON.stringify({ k: 'ack', bid: dummyBid, x: 1150 }));
    padLines.push(JSON.stringify({ k: 'forget', bid: dummyBid }));
    appendFileSync(lastSegPath, padLines.join('\n') + '\n');
    const bytesBeforeCompact = readdirSync(jDir)
      .filter((n) => /^seg-\d+\.jsonl$/.test(n))
      .reduce((acc, n) => acc + statSync(join(jDir, n)).size, 0);
    expect(bytesBeforeCompact).toBeGreaterThan(8 * 1024 * 1024);

    await startExec();
    // Wait for compaction + reopenPanes to settle.
    await waitFor(
      'executor journal compaction to shrink segments',
      () => {
        const segs = readdirSync(jDir).filter((n) => /^seg-\d+\.jsonl$/.test(n)).sort();
        const bytes = segs.reduce((acc, n) => acc + statSync(join(jDir, n)).size, 0);
        const hasCheckpoint = segs.some((n) => readFileSync(join(jDir, n), 'utf8').includes('"k":"checkpoint.end"'));
        return hasCheckpoint && bytes < 256 * 1024 ? { segs, bytes } : false;
      },
      30_000,
      logs,
    );
    await new Promise((r) => setTimeout(r, 1000));

    const afterCompactList = JSON.parse((await cli(['sessions', '--json'])).out) as SessionInfo[];
    const afterCompact = afterCompactList.find((s) => s.sessionKey === key)!;
    expect(afterCompact.placement).toMatchObject({
      observed: false,
      hosting: 'terminal',
      running: true,
      pane: { mux: 'herdr', server: 'default', id: handPane },
    });
    expect(afterCompactList.filter((s) => s.sessionKey.startsWith('observe:'))).toEqual([]);
    const compactNewEvs = readEvents(key).filter((e) => e.seq > seqBeforeCompactRestart);
    expect(compactNewEvs.some((e) => e.body.t === 'session.bound' && e.body.observe?.origin === 'pane')).toBe(false);
    expect(compactNewEvs.some((e) => e.body.t === 'notice' && e.body.message.includes('asked by idle'))).toBe(false);
    expect((herdr().sent ?? []).filter((s) => s.pane === handPane)).toEqual([]);
    expect(herdr().lines).toHaveLength(1);

    // 6. Broken-host self-heal on next executor `hello` (without typing into `w1:p9`).
    await stopExec();
    daemon.child.kill('SIGTERM');
    await daemon.exited;

    // Put the host DB into the exact broken state (`observe_json` with old closed `origPane` + `origin: "pane"`)
    // and strip `hand` / mark `ended: true` in the executor checkpoint to match an already-broken host+executor.
    const rwDb = new DatabaseSync(join(dir, 'log.sqlite'));
    try {
      const brokenObserve = JSON.stringify({
        input: 'pane',
        answers: 'screen',
        interrupt: 'keys',
        fidelity: 'transcript',
        where: `herdr ${origPane}`,
        pane: { mux: 'herdr', server: 'default', id: origPane },
        origin: 'pane',
      });
      const brokenPane = JSON.stringify({ mux: 'herdr', server: 'default', id: origPane });
      rwDb.prepare('UPDATE session_index SET observe_json = ?, pane_json = ? WHERE session_key = ?').run(brokenObserve, brokenPane, key);
    } finally {
      rwDb.close();
    }
    for (const seg of readdirSync(jDir).filter((n) => /^seg-\d+\.jsonl$/.test(n))) {
      const segPath = join(jDir, seg);
      const patched = readFileSync(segPath, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const rec = JSON.parse(line) as Record<string, unknown>;
          if (rec.k === 'pane.snap' && rec.pane && typeof rec.pane === 'object') {
            delete (rec.pane as Record<string, unknown>).hand;
          }
          if (rec.k === 'bind.snap') {
            rec.ended = true;
          }
          if (rec.k === 'bind') {
            delete rec.hand;
          }
          return JSON.stringify(rec);
        });
      writeFileSync(segPath, patched.length ? patched.join('\n') + '\n' : '');
    }

    // Start host first (executor still offline -> host holds broken state), then connect executor.
    daemon = start([CLI, 'serve', '--config', configFile], { cwd: dir, env });
    await waitFor('daemon to serve for broken-host heal', () => daemon.out().includes('serving on') || daemon.err().includes('serving on'), 60_000, logs);
    await startExec();

    const healed = await waitFor(
      'broken host to self-heal driven session onto w1:p9 at executor hello',
      async () => {
        const r = await cli(['sessions', '--json']);
        if (r.code !== 0) return false;
        const list = JSON.parse(r.out) as SessionInfo[];
        const info = list.find((s) => s.sessionKey === key);
        if (!info) return false;
        if (info.placement?.observed !== false) return false;
        if (info.placement?.hosting !== 'terminal') return false;
        if (info.placement?.running !== true) return false;
        if (info.placement?.pane?.id !== handPane) return false;
        return { list, info };
      },
      30_000,
      logs,
    );
    expect(healed.list.filter((s) => s.sessionKey.startsWith('observe:'))).toEqual([]);
    expect((herdr().sent ?? []).filter((s) => s.pane === handPane)).toEqual([]);
    expect(herdr().lines).toHaveLength(1);

    // 7. Person exits the hand-resumed terminal `w1:p9`: session transitions honestly to `pane (not running)`.
    const seqBeforeExit = readEvents(key).at(-1)?.seq ?? 0;
    handChild.kill('SIGTERM');
    await waitFor('hand-resumed process to exit', () => {
      try {
        process.kill(handPid, 0);
        return false;
      } catch {
        return true;
      }
    });
    await setHerdr({ panes: (herdr().panes ?? []).filter((p) => p.pane !== handPane) });
    writeFileSync(psFile, psText([]));

    const afterExit = await waitFor(
      'driven session to report pane (not running) after hand terminal exits',
      async () => {
        const r = await cli(['sessions', '--json']);
        if (r.code !== 0) return false;
        const info = (JSON.parse(r.out) as SessionInfo[]).find((s) => s.sessionKey === key);
        return info && info.placement?.observed === false && info.placement?.hosting === 'pane' && info.placement?.running === false && info.placement?.pane === undefined
          ? info
          : false;
      },
      30_000,
      logs,
    );
    expect(afterExit.placement).toMatchObject({ observed: false, hosting: 'pane', running: false });
    expect((await cli(['sessions'])).out.split('\n').find((l) => l.startsWith(key))).toContain('pane (not running)');
    const exitEvs = readEvents(key).filter((e) => e.seq > seqBeforeExit);
    expect(exitEvs.some((e) => e.body.t === 'notice' && e.body.message.includes(`herdr ${handPane}`) && e.body.message.includes('exited'))).toBe(true);
    expect(exitEvs.some((e) => e.body.t === 'notice' && e.body.message.includes('asked by idle'))).toBe(false);
  }, 180_000);
});
