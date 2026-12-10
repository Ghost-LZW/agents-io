import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SessionInfo } from '@agents-io/protocol';
import { privateHomesEnv } from '@agents-io/testkit';
import { ask } from '../../../harness/remote/src/feature.js';
import { freePort } from './fault-proxy.js';
import { loader, root, tmp } from './helpers.js';
import { psText } from './observe/helpers.js';

/*
 * End-to-end reproduction of the boot-fatal production outage (INVARIANTS RS-10, PL-9):
 *
 * 1. Create a host-driven pane session (`aio new --pane`) through `aio serve` + real local `aio-exec`
 *    + real `Observer` + fake `herdr.mjs` + `claude-stub.mjs` (never writing `session_index` by hand).
 * 2. Exit the host-opened pane process, then resume the exact same conversation (`--resume <uuid>`)
 *    in a second hand-opened fake herdr pane outside `agents-io`.
 * 3. Send a turn so the executor's real `paneHow` + real `Discovery.heldBy` follows the hand-opened
 *    pane (`hand: true`) and writes `session.bound` with `observe` lacking `origin: "pane"` into
 *    `log.sqlite` (`session_index` now holds both `pane_json` and `observe_json` without `"origin"`).
 * 4. Restart `aio serve`: verify startup succeeds, the session stays host-driven (`observed: false`,
 *    `hosting: "terminal"`, `pane: w1:p9`) with its agent intact, no duplicate `observe:` session is
 *    created, and a new turn runs through `w1:p9`.
 * 5. Simulate an already-damaged host whose `daemon_session_agents` pin was deleted by an earlier
 *    release: restart `aio serve`, verify the pin is restored idempotently from placement history,
 *    and run another turn.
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

async function waitFor<T>(what: string, pred: () => T | undefined | false | Promise<T | undefined | false>, ms = 40_000, also?: () => string): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}${also ? `\n${also()}` : ''}`);
    await new Promise((r) => setTimeout(r, 50));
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
let work: string;
let socket: string;
let configFile: string;
let daemon: Proc;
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

const logs = () =>
  `--- daemon ---\n${daemon.out().slice(-4000)}${daemon.err().slice(-4000)}\n--- panes ---\n${
    existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.log')).map((f) => readFileSync(join(dir, f), 'utf8')).join('\n') : ''
  }`;

beforeAll(async () => {
  dir = tmp('aio-boot-hand-');
  work = join(dir, 'work');
  mkdirSync(work, { recursive: true });
  socket = join(dir, 'run', 'aio.sock');
  record = join(dir, 'stub.jsonl');
  claudeDir = join(dir, 'claude-config');
  mkdirSync(claudeDir, { recursive: true });
  herdrState = join(dir, 'herdr.json');
  writeFileSync(herdrState, JSON.stringify({ running: true }));
  psFile = join(dir, 'ps.txt');
  writeFileSync(psFile, psText([]));

  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  shim(join(bin, 'herdr'), join(FIX, 'herdr.mjs'));
  const claudeBin = shim(join(bin, 'claude'), join(FIX, 'claude-stub.mjs'));
  const port = await freePort();
  const config = {
    dataDir: dir,
    socketPath: socket,
    cwd: work,
    console: { enabled: false },
    policy: { owners: ['local:owner'] },
    local: { principal: 'local:owner' },
    harnesses: {
      claude: {
        use: 'claude-code',
        executable: claudeBin,
        configDir: claudeDir,
        run: { model: 'claude-local-model' },
        env: { STUB_RECORD: record },
      },
    },
    agents: {
      coder: { harness: 'claude' },
    },
    defaultHarness: 'claude',
    defaultAgent: 'coder',
    executors: {
      listen: { host: '127.0.0.1', port },
      publicUrl: `http://127.0.0.1:${port}`,
      observe: { adopt: 'mux' },
      local: {
        observe: true,
        pane: { startTimeoutMs: 10_000 },
      },
    },
  };
  configFile = join(dir, 'aio.config.json');
  writeFileSync(configFile, JSON.stringify(config));
  env = {
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    FAKE_HERDR_STATE: herdrState,
    AIO_EXEC_OBSERVE_PS: psFile,
    AIO_EXEC_OBSERVE_SCAN_MS: '150',
    AIO_EXEC_LOCAL_ARGV: JSON.stringify([process.execPath, ...loader, EXEC]),
  };
  daemon = start([CLI, 'serve', '--config', configFile], { cwd: dir, env });
  await waitFor('daemon to serve', () => daemon.out().includes('serving on') || daemon.err().includes('serving on'), 60_000, logs);
  await waitFor(
    'local executor to connect',
    async () => {
      const r = await ask(socket, { op: 'list' });
      return r.ok && (r.value as { name: string; live: boolean; pane?: unknown }[]).some((m) => m.name === 'local' && m.live && m.pane);
    },
    60_000,
    logs,
  );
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

describe('driven pane session resumed by hand in another terminal survives daemon restart and repairs lost pin', () => {
  it('real sequence: driven tab -> hand-resumed terminal -> exact row shape -> daemon restart -> turn runs -> deleted pin repaired #RS-10 #PL-9', async () => {
    // 1. Create a real host-driven pane session.
    const created = await cli(['new', '--title', 'Driven Tab', '--pane', '--timeout', '90s', 'first turn']);
    expect(created.code, created.out + created.err + logs()).toBe(0);
    const key = created.out.trim().split('\n')[0]!.split(/\s+/)[0]!;
    expect(created.out).toContain('echo: first turn');

    const st0 = starts();
    expect(st0).toHaveLength(1);
    const origPid = st0[0]!.pid;
    const uuid = st0[0]!.argv[st0[0]!.argv.indexOf('--session-id') + 1]!;
    expect(uuid).toBeTruthy();

    // 2. Exit the host-opened pane process so the driven pane binding ends.
    process.kill(origPid, 'SIGTERM');
    await waitFor('original pane process to exit', () => {
      try {
        process.kill(origPid, 0);
        return false;
      } catch {
        return true;
      }
    });
    // Wait for the host to observe the pane exit (pane cleared from placement).
    await waitFor(
      'driven session pane to mark exited',
      async () => {
        const r = await cli(['sessions', '--json']);
        if (r.code !== 0) return false;
        const info = (JSON.parse(r.out) as SessionInfo[]).find((s) => s.sessionKey === key);
        return info && info.placement?.pane === undefined ? info : false;
      },
      30_000,
      logs,
    );

    // 3. A person resumes the exact same conversation (`--resume <uuid>`) by hand in another herdr pane `w1:p9`.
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

    // Poll until the real Observer sees the hand-resumed pane (`w1:p9`) on the local machine;
    // with autoAdopt='mux' active, it MUST NOT create a duplicate `observe:` session for `uuid`.
    await waitFor(
      'observer sees hand-resumed pane without auto-adopting duplicate observe: session',
      async () => {
        const obs = await cli(['observe']);
        return obs.out.includes(handPane);
      },
      15_000,
    );
    const listBeforeTurn = JSON.parse((await cli(['sessions', '--json'])).out) as SessionInfo[];
    expect(listBeforeTurn.filter((s) => s.sessionKey.startsWith('observe:'))).toEqual([]);

    // 4. Send a turn on the driven session: executor's real `paneHow` + `Discovery.heldBy` follows `w1:p9` (`hand: true`),
    //    emitting the REAL `session.bound` with `observe` lacking `origin: 'pane'`.
    const turn1 = await cli(['input', '--config', configFile, '--session', key, '--wait', '--timeout', '60s', 'hand turn']);
    expect(turn1.code, turn1.out + turn1.err + logs()).toBe(0);
    expect(turn1.out).toContain('echo: hand turn');
    // No second tab was opened by agents-io; typed input went to `w1:p9`.
    expect(herdr().lines).toHaveLength(1);
    expect(herdr().sent?.some((s) => s.pane === handPane && s.text.includes('hand turn'))).toBe(true);

    // Verify client visibility while following the hand-resumed terminal.
    const listDuringHand = JSON.parse((await cli(['sessions', '--json'])).out) as SessionInfo[];
    const infoDuringHand = listDuringHand.find((s) => s.sessionKey === key)!;
    expect(infoDuringHand.placement).toMatchObject({
      observed: false,
      hosting: 'terminal',
      pane: { mux: 'herdr', server: 'default', id: handPane },
    });
    const textLine = (await cli(['sessions'])).out.split('\n').find((l) => l.startsWith(key))!;
    expect(textLine).toContain(`· terminal herdr ${handPane}`);
    expect(listDuringHand.filter((s) => s.sessionKey.startsWith('observe:'))).toEqual([]);

    // Verify `log.sqlite` literally holds the exact production row shape: pane_json + observe_json WITHOUT origin!
    const dbCheck1 = new DatabaseSync(join(dir, 'log.sqlite'), { readOnly: true });
    try {
      const row = dbCheck1
        .prepare("SELECT pane_json, observe_json, json_extract(observe_json, '$.origin') AS origin FROM session_index WHERE session_key = ?")
        .get(key) as { pane_json: string | null; observe_json: string | null; origin: string | null } | undefined;
      expect(row?.pane_json).toBeTruthy();
      expect(row?.observe_json).toBeTruthy();
      expect(row?.origin).toBeNull();
    } finally {
      dbCheck1.close();
    }

    // 5. Restart the daemon cleanly with that exact row in `log.sqlite`: MUST NOT die on boot!
    const stop1 = daemon.exited;
    daemon.child.kill('SIGTERM');
    await stop1;

    daemon = start([CLI, 'serve', '--config', configFile], { cwd: dir, env });
    await waitFor('daemon to serve after restart', () => daemon.out().includes('serving on') || daemon.err().includes('serving on'), 60_000, logs);

    const afterRestart = await waitFor(
      'driven session to re-follow hand pane after restart',
      async () => {
        const r = await cli(['sessions', '--json']);
        if (r.code !== 0) return false;
        const info = (JSON.parse(r.out) as SessionInfo[]).find((s) => s.sessionKey === key);
        return info?.placement?.pane?.id === handPane ? info : false;
      },
      40_000,
      logs,
    );
    expect(afterRestart.placement).toMatchObject({
      observed: false,
      hosting: 'terminal',
      pane: { mux: 'herdr', server: 'default', id: handPane },
    });

    const turn2 = await cli(['input', '--config', configFile, '--session', key, '--wait', '--timeout', '60s', 'after restart']);
    expect(turn2.code, turn2.out + turn2.err + logs()).toBe(0);
    expect(turn2.out).toContain('echo: after restart');
    expect(herdr().lines).toHaveLength(1);

    // 6. Item 3 end-to-end: simulate an already-damaged host whose pin was deleted by an earlier release, then restart.
    const stop2 = daemon.exited;
    daemon.child.kill('SIGTERM');
    await stop2;

    const dbDamage = new DatabaseSync(join(dir, 'log.sqlite'));
    try {
      dbDamage.prepare('DELETE FROM daemon_session_agents WHERE session_key = ?').run(key);
    } finally {
      dbDamage.close();
    }

    daemon = start([CLI, 'serve', '--config', configFile], { cwd: dir, env });
    await waitFor('daemon to serve after pin-repair restart', () => daemon.out().includes('serving on') || daemon.err().includes('serving on'), 60_000, logs);

    await waitFor(
      'session pin restored and pane followed after damage restart',
      async () => {
        const r = await cli(['sessions', '--json']);
        if (r.code !== 0) return false;
        const info = (JSON.parse(r.out) as SessionInfo[]).find((s) => s.sessionKey === key);
        return info?.placement?.pane?.id === handPane ? info : false;
      },
      40_000,
      logs,
    );

    const dbCheck2 = new DatabaseSync(join(dir, 'log.sqlite'), { readOnly: true });
    try {
      const pinRow = dbCheck2.prepare('SELECT agent FROM daemon_session_agents WHERE session_key = ?').get(key) as { agent: string } | undefined;
      expect(pinRow?.agent).toBe('coder');
    } finally {
      dbCheck2.close();
    }

    const turn3 = await cli(['input', '--config', configFile, '--session', key, '--wait', '--timeout', '60s', 'after pin repair']);
    expect(turn3.code, turn3.out + turn3.err + logs()).toBe(0);
    expect(turn3.out).toContain('echo: after pin repair');
    expect(herdr().lines).toHaveLength(1);
  }, 180_000);
});
