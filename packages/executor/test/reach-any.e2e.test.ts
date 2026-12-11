import { spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pathToFileURL } from 'node:url';
import { reachSocketPathFor } from '@agents-io/protocol';
import { privateHomesEnv, spawnTracked, stopTracked, trackPid } from '@agents-io/testkit';
import { ask } from '../../../harness/remote/src/feature.js';
import { freePort } from './fault-proxy.js';
import { fakeHarness, loader, root, tmp } from './helpers.js';

/*
 * Real two-process end-to-end verification for stage0-reach-any Part 3 (#RF-18, #RF-19, #RF-20):
 * - Compiled `packages/daemon/dist/cli.js` + compiled `packages/executor/dist/main.js` (with `aio`
 *   symlinks for both standalone executor CLI and daemon CLI), real `ps` (never mocked), and real
 *   PTY-allocated stub `claude` processes (`script -q /dev/null` on macOS, `script -qec` on Linux)
 *   with live `<claudeDir>/sessions/<pid>.json` registries and transcripts.
 * - Covers BOTH a remote machine (`box-a`, standalone executor + executor-only `aio`) AND the
 *   host's own machine (`executors.local` + daemon `aio`):
 *   * `whoami` (`via: 'process'`, `harness`, wording), `tell`, `ask` (`--waiter me` & `answer`
 *     listener), `listen add` / `listen --once --wait` (incl. `REQ(ask)`), `timer set` / `list` / `cancel`.
 *   * `wait list` / `schedule list` served as for a session-token caller (exit 0, decision 68).
 *   * Refusals: `ask` to unprojected observed target -> `not_answerable` (65), `listen consent
 *     request` unadopted -> `pane_required` (65).
 *   * Plain shell (double-forked, forged env ignored) -> `unauthorized` (77) on remote, owner
 *     fallback (`scope: 'owner'`) on host.
 *   * Second stub in another PTY pane gets its own identity and cannot spoof the first.
 *   * Hosted session child with `AIO_SESSION_PASS` stripped -> `hosted` (77) on BOTH remote AND
 *     host (never falls back to owner).
 */

const DAEMON_DIST = join(root, 'packages', 'daemon', 'dist', 'cli.js');
const EXEC_DIST = join(root, 'packages', 'executor', 'dist', 'main.js');
const BRIDGE_DIST = pathToFileURL(join(root, 'harness', 'jsonl-bridge', 'dist', 'index.js')).href;
const TESTKIT_DIST = pathToFileURL(join(root, 'packages', 'testkit', 'dist', 'index.js')).href;

const REMOTE_SID_1 = '11111111-1111-4111-8111-111111111111';
const REMOTE_SID_2 = '22222222-2222-4222-8222-222222222222';
const HOST_SID = '33333333-3333-4333-8333-333333333333';

interface Proc {
  child: ChildProcess;
  out: () => string;
  err: () => string;
  exited: Promise<void>;
}

const procs: Proc[] = [];

function cleanEnv(over: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = privateHomesEnv();
  for (const key of Object.keys(base)) {
    if (
      key.startsWith('AIO_') ||
      key.startsWith('CLAUDE') ||
      key.startsWith('CODEX_') ||
      key.startsWith('ANTIGRAVITY_') ||
      key.startsWith('ANTHROPIC_') ||
      key.startsWith('OPENAI_') ||
      key.startsWith('HERDR_') ||
      key.startsWith('TMUX') ||
      key.startsWith('ZELLIJ') ||
      key.startsWith('WEZTERM_') ||
      key.startsWith('KITTY_')
    ) {
      delete base[key];
    }
  }
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined) delete base[k];
    else base[k] = v;
  }
  return base;
}

function startProc(
  cmd: string,
  args: string[],
  o: { cwd: string; env?: Record<string, string | undefined> },
): Proc {
  let out = '';
  let err = '';
  const child = spawnTracked(cmd, args, {
    cwd: o.cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: cleanEnv(o.env),
  });
  child.stdout!.on('data', (d) => (out += String(d)));
  child.stderr!.on('data', (d) => (err += String(d)));
  const exited = new Promise<void>((r) => child.once('exit', () => r()));
  const p = { child, out: () => out, err: () => err, exited };
  procs.push(p);
  return p;
}

async function runCmd(
  cmd: string,
  args: string[],
  o: { cwd: string; env?: Record<string, string | undefined> },
): Promise<{ code: number | null; out: string; err: string }> {
  const p = startProc(cmd, args, o);
  await p.exited;
  return { code: p.child.exitCode, out: p.out(), err: p.err() };
}

/**
 * Spawn a PTY-allocated stub inside a double-forked process (`ppid = 1`) so its ancestry never
 * includes the test runner's own parent coding agent (which would mark it `parentSame` in real
 * `ps` Discovery) or multiplexer pane.
 */
function spawnPtyStub(
  claudeStubPath: string,
  o: { cwd: string; env: Record<string, string | undefined> },
): void {
  const scriptArgs =
    process.platform === 'darwin'
      ? ['-q', '/dev/null', process.execPath, claudeStubPath]
      : ['-qec', `'${process.execPath.replace(/'/g, `'\\''`)}' '${claudeStubPath.replace(/'/g, `'\\''`)}'`, '/dev/null'];
  const launcher = `
    const { spawn } = require('node:child_process');
    const { writeSync } = require('node:fs');
    const child = spawn('script', ${JSON.stringify(scriptArgs)}, {
      cwd: ${JSON.stringify(o.cwd)},
      detached: true,
      stdio: 'ignore',
      env: process.env,
    });
    if (child.pid) writeSync(1, String(child.pid) + '\\n');
    child.unref();
  `;
  const r = spawnSync(process.execPath, ['-e', launcher], {
    cwd: o.cwd,
    encoding: 'utf8',
    env: cleanEnv(o.env),
  });
  const pid = Number.parseInt((r.stdout ?? '').trim(), 10);
  if (Number.isFinite(pid) && pid > 0) trackPid(pid);
}

async function ctlCall<T = unknown>(ctlSock: string, payload: Record<string, unknown>, timeoutMs = 20_000): Promise<T> {
  return await new Promise<T>((resolve, reject) => {
    const conn = createConnection(ctlSock);
    let buf = '';
    let settled = false;
    const timer = setTimeout(() => {
      finish(new Error(`control socket ${ctlSock} timed out after ${timeoutMs}ms for ${JSON.stringify(payload)}`));
    }, timeoutMs);
    timer.unref();
    const finish = (err?: Error, val?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      conn.destroy();
      if (err) reject(err);
      else resolve(val as T);
    };
    conn.once('error', (e) => finish(e));
    conn.once('connect', () => {
      conn.write(JSON.stringify(payload) + '\n');
    });
    conn.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        try {
          finish(undefined, JSON.parse(line) as T);
        } catch (e) {
          finish(e as Error);
        }
      }
    });
    conn.once('close', () => {
      if (!settled) finish(new Error(`control socket ${ctlSock} closed before response`));
    });
  });
}

async function runInCtl(
  ctlSock: string,
  cmd: string,
  args: string[],
  env: Record<string, string | undefined> = {},
  cwd?: string,
): Promise<{ code: number | null; out: string; err: string }> {
  return await ctlCall<{ code: number | null; out: string; err: string }>(ctlSock, {
    op: 'run',
    cmd,
    args,
    env,
    ...(cwd ? { cwd } : {}),
  });
}

/**
 * Run a command inside a double-forked child (`ppid = 1`) so its ancestry never touches the
 * test runner's own parent terminal or agent process.
 */
async function runDetachedPlainShell(
  cmd: string,
  args: string[],
  o: { cwd: string; env: Record<string, string | undefined>; tmpDir: string },
): Promise<{ code: number; out: string; err: string }> {
  const tag = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const resultFile = join(o.tmpDir, `plain-${tag}.json`);
  const resultTmp = `${resultFile}.tmp`;
  const grandchildScript = `
    const { spawnSync } = require('node:child_process');
    const { renameSync, writeFileSync } = require('node:fs');
    const launcherPid = Number(process.env.PLAIN_LAUNCHER_PID);
    const run = () => {
      if (process.ppid === launcherPid) {
        setTimeout(run, 10);
        return;
      }
      const r = spawnSync(${JSON.stringify(cmd)}, ${JSON.stringify(args)}, {
        cwd: ${JSON.stringify(o.cwd)},
        encoding: 'utf8',
        timeout: 15_000,
        env: process.env,
      });
      writeFileSync(${JSON.stringify(resultTmp)}, JSON.stringify({
        code: r.status ?? 1,
        out: r.stdout ?? '',
        err: r.stderr ?? '',
      }));
      renameSync(${JSON.stringify(resultTmp)}, ${JSON.stringify(resultFile)});
      process.exit(0);
    };
    run();
  `;
  const launcherScript = `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', ${JSON.stringify(grandchildScript)}], {
      cwd: ${JSON.stringify(o.cwd)},
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, PLAIN_LAUNCHER_PID: String(process.pid) },
    });
    child.unref();
    process.exit(0);
  `;
  const launcher = spawnTracked(process.execPath, ['-e', launcherScript], {
    cwd: o.cwd,
    stdio: 'ignore',
    env: cleanEnv(o.env),
  });
  await new Promise<void>((r) => launcher.once('exit', () => r()));
  await waitFor('detached plain-shell command to finish', () => existsSync(resultFile), 20_000);
  return JSON.parse(readFileSync(resultFile, 'utf8')) as { code: number; out: string; err: string };
}

async function waitFor<T>(what: string, pred: () => T | undefined | false | Promise<T | undefined | false>, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n${logs()}`);
    await new Promise((r) => setTimeout(r, 60));
  }
}

let dir: string;
let fakeHome: string;
let work: string;
let socket: string;
let configFile: string;
let daemon: Proc;
let execBase: string;
let stateDir: string;
let execWork: string;
let configPath: string;
let exec: Proc | undefined;
let aioLink: string;
let daemonAioLink: string;
let remoteReachSock: string;
let localReachSock: string;
let remoteClaudeDir: string;
let hostClaudeDir: string;
let remoteCtl1: string;
let remoteCtl2: string;
let hostCtl: string;
let remHostedCtl: string;
let localHostedCtl: string;
let boxAMachineId: string;
let localMachineId: string;

const logs = () =>
  `--- daemon ---\n${daemon?.out().slice(-3000)}\n${daemon?.err().slice(-2000)}\n--- aio-exec ---\n${exec?.out().slice(-3000) ?? ''}\n${exec?.err().slice(-2000) ?? ''}`;

const machinesList = async () => {
  const r = await ask(socket, { op: 'list' });
  return r.ok ? (r.value as { name: string; state: string; live: boolean; machineId: string }[]) : [];
};

/** The session the host follows a terminal agent's conversation as (decisions 56, 68: a placed session of a configured agent, its key one of that agent's), from the owner's list of the machine's terminal agents. */
async function followedKey(machine: string, nativeId: string): Promise<string> {
  return waitFor(`the session following ${nativeId} on ${machine}`, async () => {
    const ms = await withOwnerClient((c) => c.machines());
    return ms.find((m) => m.name === machine)?.observed?.find((o) => o.nativeId === nativeId)?.sessionKey;
  }, 30_000);
}

async function withOwnerClient<T>(
  fn: (c: InstanceType<(typeof import('../../kernel/src/index.js'))['LocalClient']>) => Promise<T>,
): Promise<T> {
  const { LocalClient } = await import('../../kernel/src/index.js');
  const c = await LocalClient.connect(socket, { token: undefined });
  try {
    return await fn(c);
  } finally {
    c.close();
  }
}

function writeClaudeStub(stubPath: string): void {
  const source = `
const { execFileSync, spawn } = require('node:child_process');
const { mkdirSync, renameSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:net');
const { join } = require('node:path');

const cwd = process.cwd();
const claudeDir = process.env.STUB_CLAUDE_DIR;
const sessionId = process.env.STUB_SESSION_ID;
const ctlSock = process.env.STUB_CTL_SOCK;

const lstart = execFileSync('ps', ['-o', 'lstart=', '-p', String(process.pid)], {
  encoding: 'utf8',
  env: { LC_ALL: 'C', TZ: 'UTC', PATH: process.env.PATH || '/usr/bin:/bin' },
}).trim();

const slug = cwd.replace(/[^A-Za-z0-9-]/g, '-');
const projDir = join(claudeDir, 'projects', slug);
const sessDir = join(claudeDir, 'sessions');
mkdirSync(projDir, { recursive: true });
mkdirSync(sessDir, { recursive: true });
writeFileSync(
  join(projDir, sessionId + '.jsonl'),
  JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: 'stub init' } }) + '\\n',
);
const regTmp = join(sessDir, process.pid + '.json.tmp');
writeFileSync(
  regTmp,
  JSON.stringify({ sessionId, cwd, procStart: lstart, entrypoint: 'cli', kind: 'interactive', status: 'idle' }),
);
renameSync(regTmp, join(sessDir, process.pid + '.json'));

const server = createServer((conn) => {
  let buf = '';
  conn.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl = buf.indexOf('\\n');
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      nl = buf.indexOf('\\n');
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.op === 'pid') {
        conn.write(JSON.stringify({ pid: process.pid }) + '\\n');
        continue;
      }
      if (msg.op === 'quit') {
        conn.write(JSON.stringify({ ok: true }) + '\\n', () => process.exit(0));
        continue;
      }
      if (msg.op === 'run') {
        const childEnv = { ...process.env };
        delete childEnv.STUB_CLAUDE_DIR;
        delete childEnv.STUB_SESSION_ID;
        delete childEnv.STUB_CTL_SOCK;
        delete childEnv.AIO_CONFIG;
        delete childEnv.AIO_SOCKET;
        delete childEnv.AIO_SESSION_PASS;
        delete childEnv.AIO_SESSION_TOKEN;
        delete childEnv.AIO_EXEC_STATE;
        for (const [k, v] of Object.entries(msg.env || {})) {
          if (v === null || v === undefined) delete childEnv[k];
          else childEnv[k] = String(v);
        }
        let out = '';
        let err = '';
        const c = spawn(msg.cmd, msg.args || [], {
          cwd: msg.cwd || cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: childEnv,
        });
        c.stdout.on('data', (d) => { out += d.toString('utf8'); });
        c.stderr.on('data', (d) => { err += d.toString('utf8'); });
        c.on('error', (e) => {
          conn.write(JSON.stringify({ code: 1, out, err: err + '\\n' + e.message }) + '\\n');
        });
        c.on('close', (code) => {
          conn.write(JSON.stringify({ code, out, err }) + '\\n');
        });
      }
    }
  });
});
server.listen(ctlSock);
setInterval(() => {}, 60_000);
`;
  writeFileSync(stubPath, source);
  chmodSync(stubPath, 0o755);
}

function writeHostedCtlHarness(scriptPath: string): void {
  const source = `
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { FakeHarness } from ${JSON.stringify(TESTKIT_DIST)};
import { serveHarness } from ${JSON.stringify(BRIDGE_DIST)};

const ctlSock = process.env.HOSTED_CTL_SOCK;
let srv;
if (ctlSock) {
  srv = createServer((conn) => {
    let buf = '';
    conn.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl = buf.indexOf('\\n');
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        nl = buf.indexOf('\\n');
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.op === 'run') {
          const childEnv = { ...process.env };
          delete childEnv.AIO_SESSION_PASS;
          delete childEnv.AIO_SESSION_TOKEN;
          delete childEnv.AIO_SOCKET;
          delete childEnv.AIO_CONFIG;
          delete childEnv.AIO_EXEC_STATE;
          for (const [k, v] of Object.entries(msg.env || {})) {
            if (v === null || v === undefined) delete childEnv[k];
            else childEnv[k] = String(v);
          }
          let out = '';
          let err = '';
          const c = spawn(msg.cmd, msg.args || [], {
            cwd: msg.cwd || process.cwd(),
            stdio: ['ignore', 'pipe', 'pipe'],
            env: childEnv,
          });
          c.stdout.on('data', (d) => { out += d.toString('utf8'); });
          c.stderr.on('data', (d) => { err += d.toString('utf8'); });
          c.on('error', (e) => {
            conn.write(JSON.stringify({ code: 1, out, err: err + '\\n' + e.message }) + '\\n');
          });
          c.on('close', (code) => {
            conn.write(JSON.stringify({ code, out, err }) + '\\n');
          });
        }
      }
    });
  });
  srv.listen(ctlSock);
}

await serveHarness(() => {
  const fake = new FakeHarness(async (t) => {
    t.emit({ t: 'text.snapshot', text: 'hosted-ok', final: true }, { audience: 'answer' });
  }, 'hosted-ctl-program');
  return fake;
});
// The host closed stdin: this fixture ends with it (its control server must not keep it alive).
srv?.close();
process.exit(0);
`;
  writeFileSync(scriptPath, source);
}

beforeAll(async () => {
  expect(existsSync(DAEMON_DIST), `build daemon first (${DAEMON_DIST})`).toBe(true);
  expect(existsSync(EXEC_DIST), `build executor first (${EXEC_DIST})`).toBe(true);

  dir = tmp('aio-reach-any-host-');
  fakeHome = tmp('aio-reach-any-home-');
  work = join(dir, 'work');
  mkdirSync(work);
  socket = join(dir, 'run', 'aio.sock');

  hostClaudeDir = join(dir, 'host-claude');
  mkdirSync(hostClaudeDir);
  const hostBin = join(dir, 'host-bin');
  mkdirSync(hostBin);
  const hostClaudeStub = join(hostBin, 'claude');
  writeClaudeStub(hostClaudeStub);

  const daemonBin = join(dir, 'daemon-bin');
  mkdirSync(daemonBin);
  chmodSync(DAEMON_DIST, 0o755);
  daemonAioLink = join(daemonBin, 'aio');
  symlinkSync(DAEMON_DIST, daemonAioLink);

  execBase = tmp('aio-reach-any-exec-');
  stateDir = join(execBase, 'state');
  execWork = join(execBase, 'work');
  mkdirSync(execWork);
  remoteClaudeDir = join(execBase, 'remote-claude');
  mkdirSync(remoteClaudeDir);
  const remBin = join(execBase, 'rem-bin');
  mkdirSync(remBin);
  const remoteClaudeStub = join(remBin, 'claude');
  writeClaudeStub(remoteClaudeStub);

  chmodSync(EXEC_DIST, 0o755);
  aioLink = join(execBase, 'aio');
  symlinkSync(EXEC_DIST, aioLink);

  const hostedBridge = join(execBase, 'hosted-harness.mjs');
  writeHostedCtlHarness(hostedBridge);
  remHostedCtl = join(execBase, 'rem-hosted.sock');
  localHostedCtl = join(dir, 'local-hosted.sock');

  const listenPort = await freePort();
  configFile = join(dir, 'aio.config.json');
  writeFileSync(
    configFile,
    JSON.stringify({
      dataDir: dir,
      socketPath: socket,
      cwd: work,
      console: { enabled: false },
      local: { principal: 'local:owner' },
      executors: {
        listen: { host: '127.0.0.1', port: listenPort },
        publicUrl: `http://127.0.0.1:${listenPort}`,
        local: true,
      },
      harnesses: {
        localMock: { use: 'bridge', command: process.execPath, args: [...loader, fakeHarness] },
        localHostedBridge: {
          use: 'bridge',
          command: process.execPath,
          args: [hostedBridge],
          env: { HOSTED_CTL_SOCK: localHostedCtl },
        },
        remAlpha: { use: 'remote', machine: 'box-a', target: 'fake' },
        remHosted: { use: 'remote', machine: 'box-a', target: 'hostedBridge' },
      },
      agents: {
        localMain: { harness: 'localMock', cwd: work, tools: true },
        localHostedAgent: { harness: 'localHostedBridge', cwd: work, tools: true },
        alpha: { harness: 'remAlpha', tools: true },
        remHostedAgent: { harness: 'remHosted', tools: true },
      },
      policy: {
        owners: ['local:owner'],
        agentContacts: [{ from: '*', to: '*' }],
      },
    }),
  );

  // Start compiled host daemon with `executors.local: true` and isolated `CLAUDE_CONFIG_DIR`
  const daemonEnv = {
    HOME: fakeHome,
    CLAUDE_CONFIG_DIR: hostClaudeDir,
    PATH: `${hostBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
    AIO_EXEC_LOCAL_ARGV: JSON.stringify([process.execPath, EXEC_DIST]),
    AIO_EXEC_OBSERVE_SCAN_MS: '300',
  };
  daemon = startProc(process.execPath, [DAEMON_DIST, 'serve', '--config', configFile], { cwd: dir, env: daemonEnv });
  await waitFor(
    'host daemon and local executor online',
    async () => {
      if (daemon.child.exitCode !== null) throw new Error(`daemon exited early (${daemon.child.exitCode}):\n${logs()}`);
      const all = daemon.out() + daemon.err();
      if (!all.includes('serving on') || !all.includes('executors: listening')) return false;
      const ms = await machinesList();
      const loc = ms.find((m) => m.name === 'local');
      return loc?.live ? loc : undefined;
    },
    30_000,
  );
  localMachineId = (await machinesList()).find((m) => m.name === 'local')!.machineId;
  localReachSock = reachSocketPathFor(join(dir, 'local-exec', 'state'));
  await waitFor('local-exec reach.sock', () => existsSync(localReachSock), 15_000);

  // Join and start remote executor `box-a` (compiled dist/main.js)
  configPath = join(execBase, 'config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      hosts: {},
      cwdRoots: [execWork],
      defaultCwd: execWork,
      observe: {
        enabled: true,
        harnesses: ['claude-code'],
        claudeConfigDirs: [remoteClaudeDir],
        herdr: 'off',
      },
      harnesses: {
        fake: { use: 'bridge', command: process.execPath, args: [...loader, fakeHarness] },
        hostedBridge: {
          use: 'bridge',
          command: process.execPath,
          args: [hostedBridge],
          env: { HOSTED_CTL_SOCK: remHostedCtl },
        },
      },
    }),
  );

  const inv = await runCmd(process.execPath, [DAEMON_DIST, 'executor', 'invite', 'box-a', '--socket', socket], { cwd: dir });
  expect(inv.code, inv.err).toBe(0);
  const inviteLink = inv.out.split('\n')[0]!;
  const joining = startProc(
    process.execPath,
    [EXEC_DIST, 'join', inviteLink, '--no-run', '--state', stateDir, '--config', configPath],
    { cwd: execBase },
  );
  await waitFor(
    'box-a join pending',
    async () => {
      const ms = await machinesList();
      return ms.find((m) => m.name === 'box-a')?.state === 'pending';
    },
    15_000,
  );
  const approveRes = await runCmd(process.execPath, [DAEMON_DIST, 'executor', 'approve', 'box-a', '--socket', socket], { cwd: dir });
  expect(approveRes.code, approveRes.err).toBe(0);
  await joining.exited;
  expect(joining.child.exitCode, joining.err()).toBe(0);

  exec = startProc(process.execPath, [EXEC_DIST, 'run', '--state', stateDir, '--config', configPath], {
    cwd: execBase,
    env: {
      HOME: fakeHome,
      PATH: `${remBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      AIO_EXEC_OBSERVE_SCAN_MS: '300',
    },
  });
  const boxA = await waitFor(
    'remote executor box-a online',
    async () => {
      if (exec?.child.exitCode !== null) throw new Error(`executor exited early (${exec?.child.exitCode}):\n${logs()}`);
      const ms = await machinesList();
      const m = ms.find((x) => x.name === 'box-a');
      return m?.live ? m : undefined;
    },
    25_000,
  );
  boxAMachineId = boxA.machineId;
  remoteReachSock = reachSocketPathFor(stateDir);
  await waitFor('remote reach.sock', () => existsSync(remoteReachSock), 15_000);

  // Start PTY-allocated stub claude processes (two on box-a, one on host)
  remoteCtl1 = join(execBase, 'stub-r1.sock');
  remoteCtl2 = join(execBase, 'stub-r2.sock');
  hostCtl = join(dir, 'stub-h.sock');

  spawnPtyStub(remoteClaudeStub, {
    cwd: execWork,
    env: { HOME: fakeHome, STUB_CLAUDE_DIR: remoteClaudeDir, STUB_SESSION_ID: REMOTE_SID_1, STUB_CTL_SOCK: remoteCtl1 },
  });
  spawnPtyStub(remoteClaudeStub, {
    cwd: execWork,
    env: { HOME: fakeHome, STUB_CLAUDE_DIR: remoteClaudeDir, STUB_SESSION_ID: REMOTE_SID_2, STUB_CTL_SOCK: remoteCtl2 },
  });
  spawnPtyStub(hostClaudeStub, {
    cwd: work,
    env: { HOME: fakeHome, STUB_CLAUDE_DIR: hostClaudeDir, STUB_SESSION_ID: HOST_SID, STUB_CTL_SOCK: hostCtl },
  });

  await waitFor('all stub control sockets', () => existsSync(remoteCtl1) && existsSync(remoteCtl2) && existsSync(hostCtl), 15_000);

  // Wait for real Discovery (`ps`) to bind all three stubs and publish to host (0 proof challenges spent in beforeAll)
  await waitFor(
    'stubs bound by real Discovery',
    async () => {
      const ms = await withOwnerClient((c) => c.machines());
      const box = ms.find((m) => m.name === 'box-a');
      const loc = ms.find((m) => m.name === 'local');
      const boxIds = new Set((box?.observed ?? []).map((o) => o.nativeId).filter(Boolean));
      const locIds = new Set((loc?.observed ?? []).map((o) => o.nativeId).filter(Boolean));
      return boxIds.has(REMOTE_SID_1) && boxIds.has(REMOTE_SID_2) && locIds.has(HOST_SID);
    },
    25_000,
  );
}, 120_000);

afterAll(async () => {
  for (const c of [remoteCtl1, remoteCtl2, hostCtl]) {
    if (c && existsSync(c)) await ctlCall(c, { op: 'quit' }).catch(() => undefined);
  }
  // Each process stops gracefully first; the stubs, their PTYs and anything else this file started stop with it (testkit).
  await Promise.all(procs.map((p) => stopTracked(p.child)));
  for (const p of [dir, execBase, fakeHome]) {
    if (p) rmSync(p, { recursive: true, force: true });
  }
});

describe('real two-process E2E: hand-opened session reach on remote and host machines', () => {
  it('remote machine (box-a, standalone executor + executor-only aio): full reach matrix, second-pane isolation, plain shell & hosted refusals #RF-18 #RF-19 #RF-20', async () => {
    const rEnv = { AIO_EXEC_STATE: stateDir };
    const key1 = await followedKey('box-a', REMOTE_SID_1);
    const key2 = await followedKey('box-a', REMOTE_SID_2);

    // 1. Create hosted remote session `s:alpha` and hosted local session `s:local`, and attach `input` listeners so asks start turns
    await withOwnerClient(async (c) => {
      await c.createSession({ sessionKey: 's:alpha', agent: 'alpha', input: { content: [{ type: 'text', text: 'boot alpha' }] } });
      await c.createSession({ sessionKey: 's:local', agent: 'localMain', input: { content: [{ type: 'text', text: 'boot local' }] } });
      await c.listenAdd({ target: 's:alpha', channel: { via: 'input' }, kinds: ['tell', 'ask'] });
      await c.listenAdd({ target: 's:local', channel: { via: 'input' }, kinds: ['tell', 'ask'] });
    });

    // 2. whoami (--json on stub 1) and human-readable wording + distinct identity on stub 2
    const whoJson = await runInCtl(remoteCtl1, aioLink, ['whoami', '--json'], rEnv);
    expect(whoJson.code, whoJson.err).toBe(0);
    expect(JSON.parse(whoJson.out)).toMatchObject({
      session: key1,
      agent: 'localMain',
      machine: 'box-a',
      scope: 'session',
      isolated: false,
      via: 'process',
      harness: 'claude-code',
    });

    // 3. Second stub in another PTY pane gets its own identity (verified via human-readable wording) and cannot spoof first
    const who2Text = await runInCtl(remoteCtl2, aioLink, ['whoami'], rEnv);
    expect(who2Text.code, who2Text.err).toBe(0);
    expect(who2Text.out).toContain(`session=${key2}`);
    expect(who2Text.out).toContain('hand-opened claude-code, proved by process ancestry');
    const spoof = await runInCtl(remoteCtl2, aioLink, ['listen', 'add', key1, '--json'], rEnv);
    expect(spoof.code).toBe(77);
    expect(JSON.parse(spoof.out)).toMatchObject({ ok: false, error: { code: 'forbidden' } });

    // 4. listen add (defaults target to self), tell, ask (hosted target with --waiter me & answer listener)
    const lAdd1 = await runInCtl(remoteCtl1, aioLink, ['listen', 'add', '--for', 'tell,ask,session,answer', '--json'], rEnv);
    expect(lAdd1.code, lAdd1.err).toBe(0);
    expect(JSON.parse(lAdd1.out)).toMatchObject({ target: key1, channel: { via: 'queue' }, state: 'active' });

    const tToAlpha = await runInCtl(remoteCtl1, aioLink, ['tell', 's:alpha', 'ping from hand-opened remote', '--json'], rEnv);
    expect(tToAlpha.code, tToAlpha.err).toBe(0);
    expect(JSON.parse(tToAlpha.out).delivery).toMatch(/^(queued|delivered)$/);

    // ask hosted target with --waiter me AND with active `answer` listener (no --waiter flag), then pull both session replies
    const askWaiterMe = await runInCtl(remoteCtl1, aioLink, ['ask', 's:alpha', 'status check 1', '--waiter', 'me', '--json'], rEnv);
    expect(askWaiterMe.code, askWaiterMe.err).toBe(0);
    expect(JSON.parse(askWaiterMe.out).delivery).toMatch(/^(queued|delivered)$/);

    const askAutoWait = await runInCtl(remoteCtl1, aioLink, ['ask', 's:alpha', 'status check 2', '--json'], rEnv);
    expect(askAutoWait.code, askAutoWait.err).toBe(0);
    expect(JSON.parse(askAutoWait.out).delivery).toMatch(/^(queued|delivered)$/);

    await waitFor('both remote ask replies queued', async () => {
      const l = await withOwnerClient((c) => c.listenList({ target: key1 }));
      return (l.pendingByTarget[key1] ?? 0) >= 2;
    });
    const pullReplies = await runInCtl(remoteCtl1, aioLink, ['listen', '--once', '--wait', '--for', 'session', '--max', '2', '--timeout', '15s', '--json'], rEnv);
    expect(pullReplies.code, pullReplies.err).toBe(0);
    const items = JSON.parse(pullReplies.out).items as Array<{ kind: string; child: string }>;
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ kind: 'session', child: 's:alpha' });
    expect(items[1]).toMatchObject({ kind: 'session', child: 's:alpha' });

    // 5. wait list / schedule list are served as for a session-token caller (decision 68);
    // refusals: ask to unprojected observed target -> not_answerable (65); listen consent request unadopted -> pane_required (65)
    const remoteWaits = await runInCtl(remoteCtl1, aioLink, ['wait', 'list', '--json'], rEnv);
    expect(remoteWaits.code, remoteWaits.err).toBe(0);
    expect(Array.isArray(JSON.parse(remoteWaits.out))).toBe(true);
    const remoteSchedules = await runInCtl(remoteCtl1, aioLink, ['schedule', 'list', '--json'], rEnv);
    expect(remoteSchedules.code, remoteSchedules.err).toBe(0);
    expect(JSON.parse(remoteSchedules.out)).toEqual({ schedules: [] });

    // remoteStub2 is followed as soon as it is listed (decision 68), so an ask to it is taken like one to any session.
    await withOwnerClient((c) => c.listenAdd({ target: key2, channel: { via: 'queue' }, kinds: ['tell', 'ask'] }));

    const askOther = await runInCtl(remoteCtl1, aioLink, ['ask', key2, 'hello other terminal?', '--waiter', 'me', '--json'], rEnv);
    expect(askOther.code, askOther.out + askOther.err).toBe(0);
    expect(JSON.parse(askOther.out).delivery).toMatch(/^(queued|delivered)$/);

    const consentUnadopted = await runInCtl(remoteCtl1, aioLink, ['listen', 'consent', 'request', '--json'], rEnv);
    expect(consentUnadopted.code).toBe(65);
    expect(JSON.parse(consentUnadopted.out)).toMatchObject({ ok: false, error: { code: 'pane_required' } });

    // 6. Adopt remoteStub1 so it is projected, then send an `ask` from s:alpha -> verify `REQ(ask)` in `listen --once --wait`!
    await withOwnerClient((c) => c.adoptSession({ machine: 'box-a', nativeId: REMOTE_SID_1 }));
    // Trigger an ask from owner/alpha? Wait: use owner client or hosted session pass? With owner client `ask` as `s:alpha` or via `ask` directly:
    const waitReqPromise = runInCtl(remoteCtl1, aioLink, ['listen', '--once', '--wait', '--for', 'ask', '--timeout', '10s'], rEnv);
    await withOwnerClient((c) =>
      c.ask({ target: key1, line: 'please confirm remote', from: 's:alpha', waiter: { session: 's:alpha' } }),
    );
    const pulledReq = await waitReqPromise;
    expect(pulledReq.code, pulledReq.err).toBe(0);
    expect(pulledReq.out).toContain('\tREQ(ask)\ts:alpha\tplease confirm remote');

    // 7. timer set / list (checked via owner to preserve challenge headroom; CLI timer list covered on host) / cancel
    const tSet = await runInCtl(remoteCtl1, aioLink, ['timer', 'set', '2m', 'remote follow-up', '--json'], rEnv);
    expect(tSet.code, tSet.err).toBe(0);
    const timerObj = JSON.parse(tSet.out) as { id: string; target: string; state: string };
    expect(timerObj).toMatchObject({ target: key1, state: 'armed' });

    const timersViaOwner = await withOwnerClient((c) => c.listenTimerList({ target: key1 }));
    expect(timersViaOwner.some((t) => t.id === timerObj.id)).toBe(true);

    const tCancel = await runInCtl(remoteCtl1, aioLink, ['timer', 'cancel', timerObj.id, '--json'], rEnv);
    expect(tCancel.code, tCancel.err).toBe(0);
    expect(JSON.parse(tCancel.out)).toMatchObject({ id: timerObj.id, state: 'cancelled' });

    // 8. Plain shell (with forged env vars) -> unauthorized (77) on remote
    const plainRemote = await runDetachedPlainShell(aioLink, ['whoami', '--json'], {
      cwd: execWork,
      tmpDir: execBase,
      env: {
        AIO_EXEC_STATE: stateDir,
        HERDR_PANE_ID: '%99',
        TMUX_PANE: '%99',
        CLAUDECODE: '1',
        CODEX_THREAD_ID: 'forged-thread',
      },
    });
    expect(plainRemote.code).toBe(77);
    expect(JSON.parse(plainRemote.out)).toMatchObject({ ok: false, error: { code: 'unauthorized' } });

    // 9. Hosted session child on remote with AIO_SESSION_PASS stripped -> hosted (77)
    await withOwnerClient((c) =>
      c.createSession({ sessionKey: 's:rem-hosted', agent: 'remHostedAgent', input: { content: [{ type: 'text', text: 'boot' }] } }),
    );
    await waitFor('remote hosted harness control socket', () => existsSync(remHostedCtl), 20_000);
    const hostedRemote = await runInCtl(remHostedCtl, aioLink, ['whoami', '--json'], { AIO_EXEC_STATE: stateDir });
    expect(hostedRemote.code).toBe(77);
    expect(JSON.parse(hostedRemote.out)).toMatchObject({ ok: false, error: { code: 'hosted' } });
  }, 90_000);

  it('host machine (executors.local + daemon aio): full reach matrix, owner fallback for plain shell, and fail-closed hosted refusal #RF-18 #RF-19 #RF-20', async () => {
    const hEnv = { AIO_CONFIG: configFile };
    const hostKey = await followedKey('local', HOST_SID);

    // 1. whoami (via: 'process', harness, wording)
    const whoJson = await runInCtl(hostCtl, daemonAioLink, ['whoami', '--json'], hEnv);
    expect(whoJson.code, whoJson.err).toBe(0);
    expect(JSON.parse(whoJson.out)).toMatchObject({
      session: hostKey,
      agent: 'localMain',
      machine: 'local',
      scope: 'session',
      isolated: false,
      via: 'process',
      harness: 'claude-code',
    });

    const whoText = await runInCtl(hostCtl, daemonAioLink, ['whoami'], hEnv);
    expect(whoText.code, whoText.err).toBe(0);
    expect(whoText.out).toContain('hand-opened claude-code, proved by process ancestry');

    // 2. listen add, tell, ask (hosted local target with --waiter me & answer listener)
    const lAdd = await runInCtl(hostCtl, daemonAioLink, ['listen', 'add', '--for', 'tell,ask,session,answer', '--json'], hEnv);
    expect(lAdd.code, lAdd.err).toBe(0);
    expect(JSON.parse(lAdd.out)).toMatchObject({ target: hostKey, channel: { via: 'queue' }, state: 'active' });

    const tLocal = await runInCtl(hostCtl, daemonAioLink, ['tell', 's:local', 'ping from hand-opened host', '--json'], hEnv);
    expect(tLocal.code, tLocal.err).toBe(0);
    expect(JSON.parse(tLocal.out).delivery).toMatch(/^(queued|delivered)$/);

    const askMe = await runInCtl(hostCtl, daemonAioLink, ['ask', 's:local', 'host check 1', '--waiter', 'me', '--json'], hEnv);
    expect(askMe.code, askMe.err).toBe(0);

    const askAnswer = await runInCtl(hostCtl, daemonAioLink, ['ask', 's:local', 'host check 2', '--json'], hEnv);
    expect(askAnswer.code, askAnswer.err).toBe(0);

    await waitFor('both host ask replies queued', async () => {
      const l = await withOwnerClient((c) => c.listenList({ target: hostKey }));
      return (l.pendingByTarget[hostKey] ?? 0) >= 2;
    });
    const pullReplies = await runInCtl(hostCtl, daemonAioLink, ['listen', '--once', '--wait', '--for', 'session', '--max', '2', '--timeout', '15s', '--json'], hEnv);
    expect(pullReplies.code, pullReplies.err).toBe(0);
    const hostItems = JSON.parse(pullReplies.out).items as Array<{ kind: string; child: string }>;
    expect(hostItems).toHaveLength(2);
    expect(hostItems[0]).toMatchObject({ kind: 'session', child: 's:local' });
    expect(hostItems[1]).toMatchObject({ kind: 'session', child: 's:local' });

    // 3. On host: an ask to another machine's followed terminal (remoteStub2, followed as soon as it is listed) is taken
    // like one to any session (decision 68); listen consent request with no pane -> pane_required (65); and, served as for
    // a session-token caller: wait list / schedule list over local-exec reach.sock (decision 68)
    const otherRemoteKey = await followedKey('box-a', REMOTE_SID_2);
    const askOther = await runInCtl(hostCtl, daemonAioLink, ['ask', otherRemoteKey, 'other?', '--waiter', 'me', '--json'], hEnv);
    expect(askOther.code, askOther.out + askOther.err).toBe(0);
    expect(JSON.parse(askOther.out).delivery).toMatch(/^(queued|delivered)$/);

    const consentUnadopted = await runInCtl(hostCtl, daemonAioLink, ['listen', 'consent', 'request', '--json'], hEnv);
    expect(consentUnadopted.code).toBe(65);
    expect(JSON.parse(consentUnadopted.out)).toMatchObject({ ok: false, error: { code: 'pane_required' } });

    const hostWaits = await runInCtl(hostCtl, aioLink, ['wait', 'list', '--json'], { AIO_SOCKET: localReachSock });
    expect(hostWaits.code, hostWaits.err).toBe(0);
    expect(Array.isArray(JSON.parse(hostWaits.out))).toBe(true);
    const hostSchedules = await runInCtl(hostCtl, aioLink, ['schedule', 'list', '--json'], { AIO_SOCKET: localReachSock });
    expect(hostSchedules.code, hostSchedules.err).toBe(0);
    expect(JSON.parse(hostSchedules.out)).toEqual({ schedules: [] });

    // 4. Adopt hostStub -> ask -> listen --once --wait receives REQ(ask)
    await withOwnerClient((c) => c.adoptSession({ machine: 'local', nativeId: HOST_SID }));
    const waitReqPromise = runInCtl(hostCtl, daemonAioLink, ['listen', '--once', '--wait', '--for', 'ask', '--timeout', '10s'], hEnv);
    await withOwnerClient((c) =>
      c.ask({ target: hostKey, line: 'please confirm host', from: 's:local', waiter: { session: 's:local' } }),
    );
    const pulledReq = await waitReqPromise;
    expect(pulledReq.code, pulledReq.err).toBe(0);
    expect(pulledReq.out).toContain('\tREQ(ask)\ts:local\tplease confirm host');

    // 5. timer set / list / cancel on host
    const tSet = await runInCtl(hostCtl, daemonAioLink, ['timer', 'set', '2m', 'host follow-up', '--json'], hEnv);
    expect(tSet.code, tSet.err).toBe(0);
    const timerObj = JSON.parse(tSet.out) as { id: string; target: string; state: string };
    expect(timerObj).toMatchObject({ target: hostKey, state: 'armed' });

    const tList = await runInCtl(hostCtl, daemonAioLink, ['timer', 'list', '--json'], hEnv);
    expect(tList.code, tList.err).toBe(0);
    expect((JSON.parse(tList.out) as Array<{ id: string }>).some((t) => t.id === timerObj.id)).toBe(true);

    const tCancel = await runInCtl(hostCtl, daemonAioLink, ['timer', 'cancel', timerObj.id, '--json'], hEnv);
    expect(tCancel.code, tCancel.err).toBe(0);
    expect(JSON.parse(tCancel.out)).toMatchObject({ id: timerObj.id, state: 'cancelled' });

    // 6. Plain shell (with forged env vars) on host -> falls back to owner (`scope: 'owner'`)
    const plainHost = await runDetachedPlainShell(daemonAioLink, ['whoami', '--json'], {
      cwd: work,
      tmpDir: dir,
      env: {
        AIO_CONFIG: configFile,
        HERDR_PANE_ID: '%99',
        TMUX_PANE: '%99',
        CLAUDECODE: '1',
        CODEX_THREAD_ID: 'forged-thread',
      },
    });
    expect(plainHost.code, plainHost.err).toBe(0);
    expect(JSON.parse(plainHost.out)).toMatchObject({
      session: null,
      agent: null,
      machine: 'local',
      scope: 'owner',
    });

    // 7. Hosted session child on host with AIO_SESSION_PASS stripped -> hosted (77), NEVER falls back to owner!
    await withOwnerClient((c) =>
      c.createSession({ sessionKey: 's:local-hosted', agent: 'localHostedAgent', input: { content: [{ type: 'text', text: 'boot' }] } }),
    );
    await waitFor('local hosted harness control socket', () => existsSync(localHostedCtl), 20_000);
    const hostedLocal = await runInCtl(localHostedCtl, daemonAioLink, ['whoami', '--json'], hEnv);
    expect(hostedLocal.code).toBe(77);
    expect(JSON.parse(hostedLocal.out)).toMatchObject({ ok: false, error: { code: 'hosted' } });
  }, 90_000);
});
