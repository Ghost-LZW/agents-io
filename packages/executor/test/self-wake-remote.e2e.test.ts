import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SessionEvent } from '@agents-io/protocol';
import { privateHomesEnv } from '@agents-io/testkit';
import { ask } from '../../../harness/remote/src/feature.js';
import { FaultProxy, freePort } from './fault-proxy.js';
import { calls, fakeHarness, loader, root, tmp } from './helpers.js';

/*
 * Real two-process end-to-end verification for remote self-wake timers (docs/design/self-wake;
 * INVARIANTS WN-3, RS-6, RF-16):
 * - Real host daemon (`aio serve`) in temp dir A + real executor (`aio-exec run`) in temp dir B
 *   across a local TCP FaultProxy.
 * - Proves:
 *   1. A due follow-up timer wakes a remote hosted session directly without any active listener.
 *   2. A due follow-up timer while the remote executor is offline enters `Lane`'s away gate,
 *      survives a host daemon restart cleanly without losing or duplicating the wake, and
 *      delivers exactly once when the executor reconnects.
 */

const CLI = join(root, 'packages', 'daemon', 'src', 'cli.ts');
const EXEC = join(root, 'packages', 'executor', 'src', 'main.ts');

interface Proc {
  child: ChildProcess;
  out: () => string;
  err: () => string;
  exited: Promise<void>;
}

const procs: Proc[] = [];

function startTs(scriptArgs: string[], o: { cwd: string; env?: Record<string, string | undefined> }): Proc {
  let out = '';
  let err = '';
  const child = spawn(process.execPath, [...loader, ...scriptArgs], {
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

async function runCli(args: string[], cwd: string): Promise<{ code: number | null; out: string; err: string }> {
  const p = startTs([CLI, ...args], { cwd });
  await p.exited;
  return { code: p.child.exitCode, out: p.out(), err: p.err() };
}

let dir: string;
let socket: string;
let configFile: string;
let daemon: Proc;
let proxy: FaultProxy;
let execBase: string;
let stateDir: string;
let configPath: string;
let record: string;
let exec: Proc | undefined;

const logs = () =>
  `--- daemon ---\n${daemon?.out().slice(-3000)}\n${daemon?.err().slice(-1500)}\n--- aio-exec ---\n${exec?.out().slice(-3000) ?? ''}\n${exec?.err().slice(-1500) ?? ''}`;

async function waitFor<T>(what: string, pred: () => T | undefined | false | Promise<T | undefined | false>, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n${logs()}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

const machine = async () => {
  const r = await ask(socket, { op: 'list' });
  return r.ok ? (r.value as { name: string; live: boolean; state: string; machineId: string }[]).find((m) => m.name === 'box-w') : undefined;
};

async function startDaemon(): Promise<void> {
  daemon = startTs([CLI, 'serve', '--config', configFile], { cwd: dir });
  await waitFor(
    'the daemon to serve',
    () => {
      if (daemon.child.exitCode !== null) throw new Error(`daemon exited early (${daemon.child.exitCode}):\n${logs()}`);
      const all = daemon.out() + daemon.err();
      return all.includes('serving on') && all.includes('executors: listening');
    },
    25_000,
  );
}

async function stopDaemon(how: 'SIGTERM' | 'SIGKILL' = 'SIGTERM'): Promise<void> {
  if (daemon.child.exitCode === null) {
    daemon.child.kill(how);
    await daemon.exited;
  }
}

function runExec(): Proc {
  exec = startTs([EXEC, 'run', '--state', stateDir, '--config', configPath], { cwd: execBase });
  return exec;
}

async function stopExec(): Promise<void> {
  if (exec && exec.child.exitCode === null) {
    exec.child.kill('SIGTERM');
    await exec.exited;
  }
}

async function withOwnerClient<T>(
  fn: (c: InstanceType<(typeof import('../../kernel/src/index.js'))['LocalClient']>) => Promise<T>,
): Promise<T> {
  const { LocalClient } = await import('../../kernel/src/index.js');
  const c = await LocalClient.connect(socket, { token: undefined });
  try {
    return await fn(c);
  } finally {
    await c.close();
  }
}

function readEvents(sessionKey: string): SessionEvent[] {
  const db = new DatabaseSync(join(dir, 'log.sqlite'), { readOnly: true });
  try {
    const rows = db.prepare('SELECT json FROM events WHERE session_key = ? ORDER BY seq ASC').all(sessionKey) as { json: string }[];
    return rows.map((r) => JSON.parse(r.json) as SessionEvent);
  } finally {
    db.close();
  }
}

beforeAll(async () => {
  dir = tmp('aio-selfwake-host-');
  mkdirSync(join(dir, 'work'));
  socket = join(dir, 'run', 'aio.sock');

  const listenPort = await freePort();
  proxy = new FaultProxy({ host: '127.0.0.1', port: listenPort });
  const proxyPort = await proxy.listen();

  configFile = join(dir, 'aio.config.json');
  const config = {
    dataDir: dir,
    socketPath: socket,
    cwd: join(dir, 'work'),
    console: { enabled: false },
    local: { principal: 'local:owner' },
    executors: {
      listen: { host: '127.0.0.1', port: listenPort },
      publicUrl: `http://127.0.0.1:${proxyPort}`,
    },
    harnesses: {
      remWake: { use: 'remote', machine: 'box-w', target: 'fake' },
    },
    agents: {
      remoteAgent: { harness: 'remWake' },
    },
    defaultAgent: 'remoteAgent',
    policy: {
      owners: ['local:owner'],
      timerMinSeconds: 0,
    },
  };
  writeFileSync(configFile, JSON.stringify(config));

  execBase = tmp('aio-selfwake-exec-');
  stateDir = join(execBase, 'state');
  const execWork = join(execBase, 'work');
  mkdirSync(execWork);
  record = join(execBase, 'record.jsonl');
  configPath = join(execBase, 'config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      hosts: {},
      cwdRoots: [execWork],
      defaultCwd: execWork,
      observe: { enabled: false },
      harnesses: {
        fake: { use: 'bridge', command: process.execPath, args: [...loader, fakeHarness], env: { RECORD: record } },
      },
    }),
  );

  await startDaemon();

  // Enroll & approve remote executor `box-w`.
  const inv = await runCli(['executor', 'invite', 'box-w', '--socket', socket], dir);
  expect(inv.code, inv.err).toBe(0);
  const link = inv.out.split('\n')[0]!;
  const joining = startTs([EXEC, 'join', link, '--no-run', '--state', stateDir, '--config', configPath], { cwd: execBase });
  await waitFor(
    'join request pending',
    async () => {
      const m = await machine();
      return m?.state === 'pending' ? m : undefined;
    },
    15_000,
  );
  expect((await runCli(['executor', 'approve', 'box-w', '--socket', socket], dir)).code).toBe(0);
  await joining.exited;
  expect(joining.child.exitCode, joining.err()).toBe(0);

  runExec();
  await waitFor(
    'executor box-w online',
    async () => {
      if (exec?.child.exitCode !== null) throw new Error(`executor exited early:\n${logs()}`);
      const m = await machine();
      return m?.live ? m : undefined;
    },
    20_000,
  );
}, 90_000);

afterAll(async () => {
  for (const p of procs) {
    if (p.child.exitCode === null) p.child.kill('SIGKILL');
  }
  await proxy?.close();
  rmSync(dir, { recursive: true, force: true });
  rmSync(execBase, { recursive: true, force: true });
});

describe('remote self-wake timers across real host daemon + executor processes', () => {
  it('wakes a remote hosted session without any active listener, and holds an offline-executor timer in Lane away gate across host restart before delivering exactly once on reconnect #WN-3 #RS-6 #RF-16', async () => {
    const sessionKey = 's:rem-wake';

    // 1. Boot the remote session on `box-w` (no listener attached!).
    await withOwnerClient(async (c) => {
      await c.createSession({ sessionKey, agent: 'remoteAgent', input: { content: [{ type: 'text', text: 'boot remote session' }] } });
    });

    await waitFor('boot turn completed on remote executor', () => {
      const evs = readEvents(sessionKey);
      return evs.filter((e) => e.body.t === 'turn.completed' && e.body.status === 'completed').length >= 1;
    });

    // 2. Arm a short follow-up timer with NO listener attached -> wakes the remote session directly!
    const onlineTimer = await withOwnerClient(async (c) => {
      return c.listenTimerAdd({ target: sessionKey, delayMs: 250, note: 'remote online wake' });
    });

    const startTurnTexts = (needle: string) =>
      calls(record).filter(
        (x) =>
          x.call === 'startTurn' &&
          Array.isArray(x.inputs) &&
          (x.inputs as { text?: string }[]).some((i) => String(i.text ?? '').includes(needle)),
      );

    await waitFor('online timer wake executed on remote executor', () => {
      return startTurnTexts(`[timer ${onlineTimer.id}] remote online wake`).length >= 1;
    });
    await waitFor('online timer turn completed', () => {
      const evs = readEvents(sessionKey);
      return evs.filter((e) => e.body.t === 'turn.completed' && e.body.status === 'completed').length >= 2;
    });

    // 3. Take the remote executor OFFLINE!
    await stopExec();
    await waitFor('executor box-w marked offline', async () => {
      const m = await machine();
      return m && !m.live ? true : undefined;
    });

    // 4. Arm a due timer while the executor is offline -> commits Phase 2 into `Lane.queue` and waits in the away gate!
    const offlineTimer = await withOwnerClient(async (c) => {
      return c.listenTimerAdd({ target: sessionKey, delayMs: 200, note: 'remote offline wake' });
    });
    const offlineInputId = `wake:timer:${offlineTimer.id}`;

    await waitFor('offline timer admitted into session log while executor away', () => {
      const evs = readEvents(sessionKey);
      return evs.some((e) => e.body.t === 'input.admitted' && e.body.inputId === offlineInputId);
    });

    // Confirm `listen_items.state === 'delivered'` on disk and the executor has NOT received it yet.
    const dbBefore = new DatabaseSync(join(dir, 'log.sqlite'), { readOnly: true });
    try {
      const row = dbBefore.prepare('SELECT state FROM listen_items WHERE timer_id = ?').get(offlineTimer.id) as { state: string } | undefined;
      expect(row?.state).toBe('delivered');
    } finally {
      dbBefore.close();
    }
    expect(startTurnTexts(`[timer ${offlineTimer.id}]`)).toHaveLength(0);

    // 5. Restart the host daemon while the executor is STILL offline!
    await stopDaemon('SIGTERM');
    await startDaemon();
    await waitFor('daemon up with box-w still offline', async () => {
      const m = await machine();
      return m && !m.live ? true : undefined;
    });

    // Still zero deliveries while offline after host restart.
    expect(startTurnTexts(`[timer ${offlineTimer.id}]`)).toHaveLength(0);

    // 6. Reconnect the remote executor -> queued timer wake delivers EXACTLY ONCE!
    runExec();
    await waitFor('executor box-w reconnected', async () => {
      const m = await machine();
      return m?.live ? m : undefined;
    });

    await waitFor('offline timer delivered after reconnect', () => {
      return startTurnTexts(`[timer ${offlineTimer.id}] remote offline wake`).length >= 1;
    });
    await waitFor('offline timer turn completed', () => {
      const evs = readEvents(sessionKey);
      return evs.filter((e) => e.body.t === 'turn.completed' && e.body.status === 'completed').length >= 3;
    });

    // Brief settle to prove no duplicate delivery occurs.
    await new Promise((r) => setTimeout(r, 300));
    expect(startTurnTexts(`[timer ${offlineTimer.id}] remote offline wake`)).toHaveLength(1);
  }, 90_000);
});
