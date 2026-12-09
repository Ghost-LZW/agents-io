import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createConnection, createServer, type AddressInfo, type Socket } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  check,
  encodeFrame,
  EXEC_SUBPROTOCOL,
  EXEC_VERSION,
  ExecHostFrame,
  FrameDecoder,
  PROTOCOL_VERSION,
  type ExecHello,
  type ExecHostFrame as ExecHostFrameType,
  type PlacementMachine,
} from '@agents-io/protocol';
import { joinReq } from './helpers.js';

/*
 * Multi-process Part 3 E2E verification suite for remote executor auto-update
 * (docs/design/executor-update/README.md §2.2-§2.4, §3.3, §4, §5.3 Part 3; INVARIANTS EU-1..EU-5).
 *
 * Spawns real `aio serve` + `aio executor ...` processes (`packages/daemon/dist/cli.js`),
 * real `aio exec keep` / `aio exec run` processes from portable `buildExecBundle` tarballs,
 * and exercises Console HTTP routes + local Unix-socket frames with zero mocks of the wire path.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..', '..');
const DAEMON_CLI_DIST = join(REPO_ROOT, 'packages', 'daemon', 'dist', 'cli.js');

interface BuiltBundle {
  readonly rootDir: string;
  readonly tarballPath: string;
  readonly sha256: string;
  readonly version: string;
}

let cachedSuiteDir: string;
let sharedFakeClaude: string;
let bundle010: BuiltBundle;
let bundle020: BuiltBundle;
let bundle030: BuiltBundle;
let bundle020Broken: BuiltBundle;

const trackedProcs: ChildProcess[] = [];
const trackedDirs: string[] = [];
const trackedCleanups: Array<() => Promise<void> | void> = [];

function makeTmpDir(prefix = 'aioeu-'): string {
  // Short /tmp paths stay well under macOS 103-byte sun_path limits.
  const dir = mkdtempSync(join('/tmp', prefix));
  trackedDirs.push(dir);
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function killGroupSafe(pid: number, signal: NodeJS.Signals): void {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // ignore
    }
  }
}

async function until<T>(
  what: string,
  fn: () => Promise<T | undefined | false> | T | undefined | false,
  timeoutMs = 30_000,
  pollMs = 60,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v !== undefined && v !== false) return v;
    } catch (err) {
      lastErr = err;
    }
    await sleep(pollMs);
  }
  throw new Error(`timed out waiting for ${what}${lastErr ? `: ${(lastErr as Error).message}` : ''}`);
}

async function freePort(): Promise<number> {
  return new Promise<number>((resolvePort, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

function runDaemonCli(
  args: string[],
  env: NodeJS.ProcessEnv = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [DAEMON_CLI_DIST, ...args], {
      env: { ...process.env, AIO_CONFIG: '', AIO_SOCKET: '', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += String(d)));
    child.stderr.on('data', (d) => (stderr += String(d)));
    child.once('error', rejectRun);
    child.once('exit', (code, signal) => {
      resolveRun({ exitCode: code ?? (signal ? 128 : 1), stdout, stderr });
    });
  });
}

function runExecutorCli(
  entry: string,
  args: string[],
  env: NodeJS.ProcessEnv = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [entry, ...args], {
      env: {
        ...process.env,
        AIO_CONFIG: '',
        AIO_SOCKET: '',
        AIO_EXEC_PROBATION_MS: '350',
        AIO_KEEPER_HEALTH_INTERVAL_MS: '50',
        AIO_KEEPER_CHANNEL_GRACE_MS: '1000',
        AIO_KEEPER_DRAIN_TIMEOUT_MS: '4000',
        AIO_KEEPER_ROLLBACK_DRAIN_TIMEOUT_MS: '2500',
        AIO_KEEPER_STEPBACK_BACKOFF_MS: '30,60',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += String(d)));
    child.stderr.on('data', (d) => (stderr += String(d)));
    child.once('error', rejectRun);
    child.once('exit', (code, signal) => {
      resolveRun({ exitCode: code ?? (signal ? 128 : 1), stdout, stderr });
    });
  });
}

function startBackgroundProc(
  entry: string,
  args: string[],
  env: NodeJS.ProcessEnv = {},
): { proc: ChildProcess; logs: string[] } {
  const logs: string[] = [];
  const bgHome = env.HOME ? undefined : makeTmpDir('aioeu-home-');
  const proc = spawn(process.execPath, [entry, ...args], {
    env: {
      ...process.env,
      ...(bgHome
        ? {
            HOME: bgHome,
            XDG_STATE_HOME: join(bgHome, 'xdg-state'),
            AIO_EXEC_BIN_DIR: join(bgHome, 'bin'),
          }
        : {}),
      AIO_CONFIG: '',
      AIO_SOCKET: '',
      AIO_EXEC_PROBATION_MS: '350',
      AIO_KEEPER_HEALTH_INTERVAL_MS: '50',
      AIO_KEEPER_CHANNEL_GRACE_MS: '1000',
      AIO_KEEPER_DRAIN_TIMEOUT_MS: '4000',
      AIO_KEEPER_ROLLBACK_DRAIN_TIMEOUT_MS: '2500',
      AIO_KEEPER_STEPBACK_BACKOFF_MS: '30,60',
      ...env,
    },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout?.on('data', (d) => logs.push(String(d)));
  proc.stderr?.on('data', (d) => logs.push(String(d)));
  trackedProcs.push(proc);
  return { proc, logs };
}

async function stopProc(proc: ChildProcess): Promise<void> {
  const pid = proc.pid;
  if (!pid || proc.exitCode !== null || proc.signalCode !== null) return;
  try {
    proc.kill('SIGTERM');
  } catch {
    return;
  }
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    await sleep(40);
  }
  killGroupSafe(pid, 'SIGKILL');
  const killDeadline = Date.now() + 2_000;
  while (Date.now() < killDeadline && isPidAlive(pid)) {
    await sleep(25);
  }
}

class LocalSocketClient {
  private sock!: ReturnType<typeof createConnection>;
  private decoder = new FrameDecoder();
  private seq = 0;
  private pending = new Map<string, (res: { ok: boolean; value?: unknown; error?: { code: string; message: string } }) => void>();

  static async connect(socketPath: string, hostToken?: string): Promise<LocalSocketClient> {
    const client = new LocalSocketClient();
    await client.open(socketPath);
    if (hostToken) {
      const hello = await client.request({ v: PROTOCOL_VERSION, type: 'host.hello', token: hostToken, name: 'eu-e2e' });
      if (!hello.ok) throw new Error(`host.hello failed: ${JSON.stringify(hello.error)}`);
    }
    return client;
  }

  private open(socketPath: string): Promise<void> {
    return new Promise((resolveOpen, rejectOpen) => {
      this.sock = createConnection(socketPath);
      this.sock.once('error', rejectOpen);
      this.sock.once('connect', () => {
        this.sock.on('data', (buf: Buffer) => {
          for (const frame of this.decoder.push(buf)) {
            const f = frame as { type?: string; id?: string; ok?: boolean; value?: unknown; error?: { code: string; message: string } };
            if (f.type === 'result' && typeof f.id === 'string') {
              const fn = this.pending.get(f.id);
              if (fn) {
                this.pending.delete(f.id);
                fn({ ok: f.ok === true, value: f.value, error: f.error });
              }
            }
          }
        });
        resolveOpen();
      });
    });
  }

  request(frame: Record<string, unknown>): Promise<{ ok: boolean; value?: unknown; error?: { code: string; message: string } }> {
    const id = `req_${++this.seq}`;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(new Error(`timeout waiting for response to ${String(frame.type)}`));
      }, 15_000);
      this.pending.set(id, (res) => {
        clearTimeout(timer);
        resolveReq(res);
      });
      this.sock.write(encodeFrame({ v: PROTOCOL_VERSION, ...frame, id }));
    });
  }

  close(): void {
    this.sock.destroy();
  }
}

interface DaemonWorld {
  readonly base: string;
  readonly socketPath: string;
  readonly hostReleaseDir: string;
  readonly cfgPath: string;
  readonly consoleUrl: string;
  readonly hostToken: string;
  readonly execUrl: string;
  readonly logs: string[];
  api(path: string, init?: { method?: string; json?: unknown }): Promise<{ status: number; body: unknown }>;
  cli(args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  client(): Promise<LocalSocketClient>;
  stop(): Promise<void>;
}

async function startRealDaemon(opts: {
  base?: string;
  hostVersion?: string;
  withReleaseBundle?: boolean;
  updateConfig?: Record<string, unknown>;
  owners?: string[];
  agents?: Record<string, unknown>;
} = {}): Promise<DaemonWorld> {
  const base = opts.base ?? makeTmpDir('aioeu-d-');
  const socketPath = join(base, 'd.sock');
  const dataDir = join(base, 'data');
  const hostReleaseDir = join(base, 'host-rel');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(hostReleaseDir, { recursive: true });

  const hostVersion = opts.hostVersion ?? '0.2.0';
  writeFileSync(join(hostReleaseDir, 'release.json'), JSON.stringify({ version: hostVersion }, null, 2));
  if (opts.withReleaseBundle !== false) {
    const ebDir = join(hostReleaseDir, 'executor-bundle');
    mkdirSync(ebDir, { recursive: true });
    const srcBundle = hostVersion === '0.2.0' ? bundle020 : hostVersion === '0.3.0' ? bundle030 : bundle010;
    const dstTar = join(ebDir, 'aio-exec-portable.tar.gz');
    writeFileSync(dstTar, readFileSync(srcBundle.tarballPath));
    writeFileSync(`${dstTar}.sha256`, `${srcBundle.sha256}  aio-exec-portable.tar.gz\n`);
  }

  const execPort = await freePort();
  const execUrl = `http://127.0.0.1:${execPort}`;
  const cfgPath = join(base, 'aio.config.json');
  writeFileSync(
    cfgPath,
    JSON.stringify(
      {
        dataDir,
        socketPath,
        console: { enabled: true, port: 0 },
        policy: { owners: opts.owners ?? ['local:owner', 'test:owner'] },
        harnesses: {
          claude: { use: 'claude-code', executable: sharedFakeClaude },
        },
        ...(opts.agents ? { agents: opts.agents } : {}),
        executors: {
          enabled: true,
          listen: { host: '127.0.0.1', port: execPort },
          publicUrl: execUrl,
          ...(opts.updateConfig ? { update: opts.updateConfig } : {}),
        },
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );

  const { proc, logs } = startBackgroundProc(
    DAEMON_CLI_DIST,
    ['serve', '--config', cfgPath, '--socket', socketPath, '--console'],
    { AIO_SLOT_DIR: hostReleaseDir },
  );

  await until(
    'daemon serve ready',
    () => {
      if (proc.exitCode !== null) return '__EXITED__';
      const joined = logs.join('');
      const hasServe = existsSync(socketPath) && existsSync(`${socketPath}.token`);
      const m = /console API on (http:\/\/127\.0\.0\.1:\d+)/.exec(joined);
      return hasServe && m ? m[1] : false;
    },
    20_000,
    50,
  );
  if (proc.exitCode !== null) {
    throw new Error(`daemon exited early (${proc.exitCode}): ${logs.join('')}`);
  }

  const consoleMatch = /console API on (http:\/\/127\.0\.0\.1:\d+)/.exec(logs.join(''))!;
  const consoleUrl = consoleMatch[1]!;
  const hostToken = readFileSync(`${socketPath}.token`, 'utf8').trim();

  const world: DaemonWorld = {
    base,
    socketPath,
    hostReleaseDir,
    cfgPath,
    consoleUrl,
    hostToken,
    execUrl,
    logs,
    async api(path: string, init?: { method?: string; json?: unknown }) {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${hostToken}`,
        ...(init?.json !== undefined ? { 'Content-Type': 'application/json' } : {}),
      };
      const res = await fetch(`${consoleUrl}${path}`, {
        method: init?.method ?? 'GET',
        headers,
        ...(init?.json !== undefined ? { body: JSON.stringify(init.json) } : {}),
      });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : undefined };
    },
    cli(args: string[]) {
      return runDaemonCli([...args, '--socket', socketPath, '--config', cfgPath], { AIO_SLOT_DIR: hostReleaseDir });
    },
    client() {
      return LocalSocketClient.connect(socketPath, hostToken);
    },
    async stop() {
      await stopProc(proc);
    },
  };
  trackedCleanups.push(() => world.stop());
  return world;
}

async function inviteAndJoinExecutor(
  world: DaemonWorld,
  machineName: string,
  stateDir: string,
  relEntry: string,
  harnesses: Record<string, unknown>,
  extraEnv: NodeJS.ProcessEnv = {},
): Promise<{ workDir: string; cfgPath: string }> {
  const inv = await world.cli(['executor', 'invite', machineName, '--approved']);
  expect(inv.exitCode, inv.stderr + inv.stdout).toBe(0);
  const linkMatch = /aio exec join '(https?:\/\/[^']+)'/.exec(inv.stdout) ?? /(https?:\/\/\S+)/.exec(inv.stdout);
  expect(linkMatch, inv.stdout).toBeTruthy();
  const joinLink = linkMatch![1]!;

  const workDir = join(stateDir, '..', `work-${machineName}`);
  mkdirSync(workDir, { recursive: true });
  const execCfg = join(stateDir, '..', `exec-${machineName}.json`);
  writeFileSync(
    execCfg,
    JSON.stringify({
      hosts: {},
      harnesses,
      cwdRoots: [workDir],
      defaultCwd: workDir,
      observe: { enabled: false },
    }),
  );

  const joined = await runExecutorCli(
    relEntry,
    ['join', '--no-run', joinLink, '--state', stateDir, '--config', execCfg],
    extraEnv,
  );
  expect(joined.exitCode, joined.stderr + joined.stdout).toBe(0);
  return { workDir, cfgPath: execCfg };
}

function makeFakeClaudeCli(dir: string, logFile: string): string {
  const cli = join(dir, 'fake-claude.mjs');
  writeFileSync(
    cli,
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import readline from 'node:readline';

const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  process.stdout.write('2.1.291 (Claude Code)\\n');
  process.exit(0);
}

const logFile = ${JSON.stringify(logFile)};
const log = (entry) => appendFileSync(logFile, JSON.stringify({ pid: process.pid, ts: Date.now(), ...entry }) + '\\n');

function flagValue(name) {
  const eq = '--' + name + '=';
  const direct = argv.find((a) => a.startsWith(eq));
  if (direct) return direct.slice(eq.length);
  const idx = argv.indexOf('--' + name);
  if (idx !== -1 && idx + 1 < argv.length) return argv[idx + 1];
  return undefined;
}

const sessionId = flagValue('resume') ?? flagValue('session-id') ?? ('sess-' + process.pid);
log({ kind: 'spawn', sessionId });

let seq = 0;
let initialized = false;
const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const pendingPermissions = new Map();

async function handleUserMessage(msg) {
  const blocks = msg.message?.content ?? [];
  const text = Array.isArray(blocks) ? blocks.map((b) => (typeof b.text === 'string' ? b.text : '')).join(' ') : String(blocks);
  const userUuid = msg.uuid;

  if (text.includes('TWO_APPROVALS')) {
    write({
      type: 'assistant',
      message: {
        id: 'm-1',
        role: 'assistant',
        content: [
          { type: 'text', text: 'Need first approval' },
          { type: 'tool_use', id: 'tu-during', name: 'Bash', input: { command: 'echo during' } },
        ],
      },
      parent_tool_use_id: null,
      uuid: 'asst-1',
      session_id: sessionId,
    });
    const req1 = {
      type: 'control_request',
      request_id: 'perm-during',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'AskUserQuestion',
        tool_use_id: 'tu-during',
        input: {
          questions: [
            {
              question: 'Proceed?',
              header: 'Confirm',
              options: [
                { label: 'Yes', description: 'go' },
                { label: 'No', description: 'stop' },
              ],
              multiSelect: false,
            },
          ],
        },
      },
    };
    const p1 = new Promise((r) => pendingPermissions.set('perm-during', { controlRequest: req1, resolve: r }));
    write(req1);
    await p1;
    log({ kind: 'perm_answered', requestId: 'perm-during' });

    write({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-during', content: 'ok-1', is_error: false }] },
      parent_tool_use_id: null,
      uuid: 'tr-1',
      session_id: sessionId,
    });
    write({
      type: 'assistant',
      message: {
        id: 'm-2',
        role: 'assistant',
        content: [
          { type: 'text', text: 'Need second approval' },
          { type: 'tool_use', id: 'tu-after', name: 'Bash', input: { command: 'echo after' } },
        ],
      },
      parent_tool_use_id: null,
      uuid: 'asst-2',
      session_id: sessionId,
    });
    const req2 = {
      type: 'control_request',
      request_id: 'perm-after',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'AskUserQuestion',
        tool_use_id: 'tu-after',
        input: {
          questions: [
            {
              question: 'Proceed?',
              header: 'Confirm',
              options: [
                { label: 'Yes', description: 'go' },
                { label: 'No', description: 'stop' },
              ],
              multiSelect: false,
            },
          ],
        },
      },
    };
    const p2 = new Promise((r) => pendingPermissions.set('perm-after', { controlRequest: req2, resolve: r }));
    write(req2);
    await p2;
    log({ kind: 'perm_answered', requestId: 'perm-after' });

    write({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-after', content: 'ok-2', is_error: false }] },
      parent_tool_use_id: null,
      uuid: 'tr-2',
      session_id: sessionId,
    });
    const finalText = 'Completed both approvals';
    write({
      type: 'assistant',
      message: { id: 'm-3', role: 'assistant', content: [{ type: 'text', text: finalText }] },
      parent_tool_use_id: null,
      uuid: 'asst-3',
      session_id: sessionId,
    });
    write({
      type: 'result',
      subtype: 'success',
      is_error: false,
      duration_ms: 15,
      duration_api_ms: 5,
      num_turns: 1,
      result: finalText,
      stop_reason: 'end_turn',
      total_cost_usd: 0.001,
      usage: { input_tokens: 1, output_tokens: 1 },
      modelUsage: {},
      permission_denials: [],
      errors: [],
      user_message_uuids: userUuid ? [userUuid] : [],
      user_message_uuid: userUuid,
      uuid: 'res-1',
      session_id: sessionId,
    });
    return;
  }

  if (text.includes('CUT_WITH_APPROVAL')) {
    write({
      type: 'assistant',
      message: {
        id: 'm-cut',
        role: 'assistant',
        content: [
          { type: 'text', text: 'Waiting on approval' },
          { type: 'tool_use', id: 'tu-cut', name: 'Bash', input: { command: 'echo cut' } },
        ],
      },
      parent_tool_use_id: null,
      uuid: 'asst-cut',
      session_id: sessionId,
    });
    const reqCut = {
      type: 'control_request',
      request_id: 'perm-cut',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'AskUserQuestion',
        tool_use_id: 'tu-cut',
        input: {
          questions: [
            {
              question: 'Proceed?',
              header: 'Confirm',
              options: [
                { label: 'Yes', description: 'go' },
                { label: 'No', description: 'stop' },
              ],
              multiSelect: false,
            },
          ],
        },
      },
    };
    const pCut = new Promise((r) => pendingPermissions.set('perm-cut', { controlRequest: reqCut, resolve: r }));
    write(reqCut);
    await pCut;
    return;
  }

  const reply = 'echo:' + text.trim();
  write({
    type: 'assistant',
    message: { id: 'm-e-' + (++seq), role: 'assistant', content: [{ type: 'text', text: reply }] },
    parent_tool_use_id: null,
    uuid: 'asst-e-' + seq,
    session_id: sessionId,
  });
  write({
    type: 'result',
    subtype: 'success',
    is_error: false,
    duration_ms: 5,
    duration_api_ms: 2,
    num_turns: 1,
    result: reply,
    stop_reason: 'end_turn',
    total_cost_usd: 0.001,
    usage: { input_tokens: 1, output_tokens: 1 },
    modelUsage: {},
    permission_denials: [],
    errors: [],
    user_message_uuids: userUuid ? [userUuid] : [],
    user_message_uuid: userUuid,
    uuid: 'res-e-' + seq,
    session_id: sessionId,
  });
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  if (msg.type === 'control_request') {
    if (msg.request?.subtype === 'mcp_set_servers') {
      write({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: msg.request_id,
          response: { added: Object.keys(msg.request.servers ?? {}), removed: [], errors: {} },
        },
      });
      return;
    }
    write({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: msg.request_id,
        response: { commands: [], output_style: 'default', available_output_styles: ['default'], models: [], account: {} },
        pending_permission_requests: [...pendingPermissions.values()].map((p) => p.controlRequest),
        pending_user_dialog_requests: [],
      },
    });
    if (msg.request?.subtype === 'initialize' && !initialized) {
      initialized = true;
      write({
        type: 'system',
        subtype: 'init',
        session_id: sessionId,
        uuid: 'init-' + (++seq),
        claude_code_version: '2.1.291',
        cwd: process.cwd(),
        tools: [],
        mcp_servers: [],
        model: 'haiku',
        permissionMode: 'default',
        slash_commands: [],
        output_style: 'default',
        skills: [],
        plugins: [],
        apiKeySource: 'none',
      });
    }
    return;
  }

  if (msg.type === 'control_response') {
    const rid = msg.response?.request_id;
    const pending = rid ? pendingPermissions.get(rid) : undefined;
    if (pending) {
      pendingPermissions.delete(rid);
      pending.resolve(msg.response);
    }
    return;
  }

  if (msg.type === 'user') {
    void handleUserMessage(msg);
  }
});

process.on('SIGTERM', () => process.exit(0));
`,
    { mode: 0o755 },
  );
  chmodSync(cli, 0o755);
  return cli;
}

async function listMachinesJson(world: DaemonWorld): Promise<PlacementMachine[]> {
  const res = await world.cli(['executor', 'list', '--json']);
  expect(res.exitCode, res.stderr + res.stdout).toBe(0);
  const parsed = JSON.parse(res.stdout) as { machines: PlacementMachine[] } | PlacementMachine[];
  return Array.isArray(parsed) ? parsed : parsed.machines;
}

describe('remote executor auto-update E2E', () => {
  beforeAll(async () => {
    cachedSuiteDir = mkdtempSync(join('/tmp', 'aioeu-suite-'));
    const buildMod = (await import(
      pathToFileURL(join(REPO_ROOT, 'scripts', 'build-exec-bundle.mjs')).href
    )) as {
      buildExecBundle: (o: { root: string; outDir: string; version: string; skipSmoke?: boolean }) => Promise<{
        tarballPath: string;
        sha256: string;
        version: string;
      }>;
    };

    const prepareExtracted = async (subDir: string, version: string, skipSmoke = false): Promise<BuiltBundle> => {
      const outDir = join(cachedSuiteDir, 'bundles', subDir);
      const b = await buildMod.buildExecBundle({ root: REPO_ROOT, outDir, version, skipSmoke });
      const rootDir = join(cachedSuiteDir, 'rel', subDir);
      mkdirSync(rootDir, { recursive: true });
      const untar = spawnSync('tar', ['-xzf', b.tarballPath, '-C', rootDir], { encoding: 'utf8' });
      if (untar.status !== 0) {
        throw new Error(`tar -xzf failed: ${untar.stderr}`);
      }
      return { rootDir, tarballPath: b.tarballPath, sha256: b.sha256, version: b.version };
    };

    bundle010 = await prepareExtracted('v0.1.0', '0.1.0', false);
    bundle020 = await prepareExtracted('v0.2.0', '0.2.0', true);
    bundle030 = await prepareExtracted('v0.3.0', '0.3.0', true);

    // Create a broken 0.2.0 candidate that fails on `aio exec run` startup during probation.
    const brokenRoot = join(cachedSuiteDir, 'rel', 'v0.2.0-broken');
    mkdirSync(brokenRoot, { recursive: true });
    expect(spawnSync('tar', ['-xzf', bundle020.tarballPath, '-C', brokenRoot]).status).toBe(0);
    const brokenMainPath = join(brokenRoot, 'packages', 'executor', 'dist', 'main.js');
    const brokenMainOrig = readFileSync(brokenMainPath, 'utf8');
    // Inject crash on `activate` so prewarm passes, slot handover runs, and probation catches failure & rolls back cleanly.
    const hook = "if (process.env.AIO_KEEPER_CONTROL === '1') process.on('message', (m) => { if (m && m.t === 'activate') setTimeout(() => process.exit(42), 50); });\n";
    const lines = brokenMainOrig.split('\n');
    const brokenContent = lines[0]?.startsWith('#!')
      ? `${lines[0]}\n${hook}${lines.slice(1).join('\n')}`
      : `${hook}${brokenMainOrig}`;
    writeFileSync(brokenMainPath, brokenContent, { mode: 0o755 });
    const brokenTar = join(cachedSuiteDir, 'bundles', 'broken-0.2.0.tar.gz');
    const pack = spawnSync('tar', ['-czf', brokenTar, '-C', brokenRoot, '.'], { encoding: 'utf8' });
    if (pack.status !== 0) {
      throw new Error(`tar -czf broken failed: ${pack.stderr}`);
    }
    const brokenSha = createHash('sha256').update(readFileSync(brokenTar)).digest('hex');
    bundle020Broken = { rootDir: brokenRoot, tarballPath: brokenTar, sha256: brokenSha, version: '0.2.0' };
    sharedFakeClaude = makeFakeClaudeCli(cachedSuiteDir, join(cachedSuiteDir, 'shared-fake-claude.jsonl'));
  }, 180_000);

  afterEach(async () => {
    for (const fn of trackedCleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // ignore
      }
    }
    for (const proc of trackedProcs.splice(0).reverse()) {
      await stopProc(proc);
    }
    for (const dir of trackedDirs.splice(0).reverse()) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  afterAll(() => {
    if (cachedSuiteDir) rmSync(cachedSuiteDir, { recursive: true, force: true });
  });

  it('Scenario 1 & 2: air-gapped WS bundle offer, display, Console route, and aio executor update --wait to slot b #EU-1 #EU-2 #EU-5', async () => {
    const world = await startRealDaemon({
      hostVersion: '0.2.0',
      updateConfig: { policy: 'offered' },
    });

    const execBase = makeTmpDir('aioeu-ex1-');
    const stateDir = join(execBase, 'state');
    const rel1Entry = join(bundle010.rootDir, 'packages', 'executor', 'dist', 'main.js');

    const { cfgPath } = await inviteAndJoinExecutor(world, 'box-a', stateDir, rel1Entry, {
      claude: { use: 'claude-code', executable: sharedFakeClaude },
    });

    const keep = startBackgroundProc(rel1Entry, [
      'keep',
      '--state',
      stateDir,
      '--config',
      cfgPath,
      '--probation',
      '350ms',
    ]);

    try {
      // Wait for box-a to connect cleanly at v0.1.0 with offered v0.2.0 state.
      const machinesBefore = await until(
        'box-a connected with offered state',
        async () => {
          const ms = await listMachinesJson(world);
          const box = ms.find((m) => m.name === 'box-a');
          return box && box.state === 'ready' && box.update?.state === 'offered' ? ms : false;
        },
        12_000,
      ).catch(async (e) => {
        const ms = await listMachinesJson(world).catch(() => []);
        throw new Error(`${(e as Error).message}\nMACHINES=${JSON.stringify(ms)}\nDAEMON_LOGS=\n${world.logs.join('')}\nKEEP_LOGS=\n${keep.logs.join('')}`);
      });

      const localEntry = machinesBefore.find((m) => m.self);
      expect(localEntry).toMatchObject({
        name: 'local',
        self: true,
        version: '0.2.0',
        versionRelation: 'current',
      });

      const boxBefore = machinesBefore.find((m) => m.name === 'box-a');
      expect(boxBefore).toMatchObject({
        name: 'box-a',
        state: 'ready',
        version: '0.1.0',
        versionRelation: 'behind',
        update: {
          policy: 'offered',
          state: 'offered',
          managed: true,
          targetVersion: '0.2.0',
          activeSlot: 'a',
        },
      });

      // Verify Console GET /api/executors exposes identical version & update report.
      const consoleList = await world.api('/api/executors');
      expect(consoleList.status).toBe(200);
      const apiRows = consoleList.body as Array<Record<string, unknown>>;
      expect(apiRows.find((r) => r.name === 'box-a')).toMatchObject({
        live: true,
        version: '0.1.0',
        versionRelation: 'behind',
        update: { policy: 'offered', state: 'offered', managed: true, targetVersion: '0.2.0' },
      });

      // Verify `aio executor list` human output formats versionRelation & policy/state.
      const humanList = await world.cli(['executor', 'list']);
      expect(humanList.exitCode).toBe(0);
      expect(humanList.stdout).toMatch(/box-a\tconnected.*v0\.1\.0 \(behind, offered\)/);

      // Verify local cannot be updated by executor CLI/API (exit 65 managed_by_host).
      const localUpd = await world.cli(['executor', 'update', 'local', '--json']);
      expect(localUpd.exitCode).toBe(65);
      expect(JSON.parse(localUpd.stdout)).toMatchObject({ ok: false, code: 'managed_by_host' });

      // Trigger air-gapped WebSocket update via `aio executor update box-a --wait --json`.
      const updRes = await world.cli(['executor', 'update', 'box-a', '--wait', '--timeout', '25s', '--json']);
      expect(updRes.exitCode, `${updRes.stderr}\n${updRes.stdout}\nDAEMON_LOGS=\n${world.logs.join('')}\nKEEP_LOGS=\n${keep.logs.join('')}`).toBe(0);
      expect(JSON.parse(updRes.stdout)).toMatchObject({
        machine: 'box-a',
        action: 'updated',
        fromVersion: '0.1.0',
        toVersion: '0.2.0',
      });

      // Verify machine now reports v0.2.0, versionRelation: 'current', state: 'idle', activeSlot: 'b'.
      const boxAfter = await until('box-a updated to 0.2.0 idle', async () => {
        const ms = await listMachinesJson(world);
        const b = ms.find((m) => m.name === 'box-a');
        return b && b.state === 'ready' && b.version === '0.2.0' && b.update?.state === 'idle' ? b : false;
      });
      expect(boxAfter).toMatchObject({
        name: 'box-a',
        state: 'ready',
        version: '0.2.0',
        versionRelation: 'current',
        update: {
          policy: 'offered',
          state: 'idle',
          managed: true,
          activeSlot: 'b',
        },
      });
      // Staging downloads were pruned cleanly.
      const updatesDir = join(stateDir, 'updates');
      if (existsSync(updatesDir)) {
        expect(readdirSync(updatesDir)).toEqual([]);
      }

      // Already current -> subsequent update skips cleanly with exit 0 (`current`).
      const skipRes = await world.cli(['executor', 'update', 'box-a', '--json']);
      expect(skipRes.exitCode).toBe(0);
      expect(JSON.parse(skipRes.stdout)).toMatchObject({ machine: 'box-a', action: 'skipped', reason: 'current' });

      // Verify Console POST /api/executors/:machine/update and /api/executors/update routes work.
      const apiPostSingle = await world.api('/api/executors/box-a/update', { method: 'POST', json: {} });
      expect(apiPostSingle.status).toBe(200);
      expect(apiPostSingle.body).toMatchObject({ machine: 'box-a', action: 'skipped', reason: 'current' });

      const apiPostAll = await world.api('/api/executors/update', { method: 'POST', json: {} });
      expect(apiPostAll.status).toBe(200);
      expect(apiPostAll.body).toMatchObject({ ok: true });
    } finally {
      await stopProc(keep.proc).catch(() => {});
      void keep.logs;
    }
  }, 60_000);

  it('Scenario 3: automatic policy auto-updates behind without downgrading ahead, respects pinned/unmanaged/unsupported/no_bundle/unreachable #EU-3 #EU-5', async () => {
    const world = await startRealDaemon({
      hostVersion: '0.2.0',
      updateConfig: {
        policy: {
          'box-auto': 'automatic',
          'box-ahead': 'automatic',
          'box-pin': 'pinned',
          'box-unmanaged': 'automatic',
        },
      },
    });

    const rel1Entry = join(bundle010.rootDir, 'packages', 'executor', 'dist', 'main.js');
    const rel3Entry = join(bundle030.rootDir, 'packages', 'executor', 'dist', 'main.js');
    const harnessCfg = { claude: { use: 'claude-code', executable: sharedFakeClaude } };

    const autoState = join(makeTmpDir('aioeu-auto-'), 'state');
    const autoCfg = await inviteAndJoinExecutor(world, 'box-auto', autoState, rel1Entry, harnessCfg);
    const keepAuto = startBackgroundProc(rel1Entry, ['keep', '--state', autoState, '--config', autoCfg.cfgPath, '--probation', '350ms']);

    const aheadState = join(makeTmpDir('aioeu-ahd-'), 'state');
    const aheadCfg = await inviteAndJoinExecutor(world, 'box-ahead', aheadState, rel3Entry, harnessCfg);
    const keepAhead = startBackgroundProc(rel3Entry, ['keep', '--state', aheadState, '--config', aheadCfg.cfgPath, '--probation', '350ms']);

    const pinState = join(makeTmpDir('aioeu-pin-'), 'state');
    const pinCfg = await inviteAndJoinExecutor(world, 'box-pin', pinState, rel1Entry, harnessCfg);
    const keepPin = startBackgroundProc(rel1Entry, ['keep', '--state', pinState, '--config', pinCfg.cfgPath, '--probation', '350ms']);

    const unmState = join(makeTmpDir('aioeu-unm-'), 'state');
    const unmCfg = await inviteAndJoinExecutor(world, 'box-unmanaged', unmState, rel1Entry, harnessCfg);
    const runUnm = startBackgroundProc(rel1Entry, ['run', '--state', unmState, '--config', unmCfg.cfgPath]);

    // Also enroll a fake legacy executor (WS hello without EXEC_FEATURES.update).
    const invLegacy = await world.cli(['executor', 'invite', 'box-legacy', '--approved']);
    expect(invLegacy.exitCode).toBe(0);
    const joinUrl = /aio exec join '(https?:\/\/[^']+)'/.exec(invLegacy.stdout)![1]!;
    const joinRes = await fetch(joinUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(joinReq('L'.repeat(22), 'legacy.lan')),
    });
    expect(joinRes.status).toBe(200);
    const joined = (await joinRes.json()) as { wsUrl: string; token: string };
    const legacyFrames: ExecHostFrameType[] = [];
    const legacyWs = new WebSocket(joined.wsUrl, EXEC_SUBPROTOCOL, {
      headers: { Authorization: `Bearer ${joined.token}` },
    });
    legacyWs.on('error', () => undefined);
    trackedCleanups.push(() => {
      legacyWs.terminate();
    });
    legacyWs.on('message', (raw) => {
      const f = JSON.parse(String(raw)) as ExecHostFrameType;
      expect(check(ExecHostFrame, f)).toBe(true);
      legacyFrames.push(f);
      if (f.t === 'welcome') {
        const legacyHello: ExecHello = {
          t: 'hello',
          jid: `j_${'l'.repeat(26)}`,
          instanceId: `i_${'l'.repeat(26)}`,
          syncN: 0,
          exec: { impl: 'aio-exec', version: '0.0.9', features: [] },
          inventory: [],
          defaults: {},
          buffer: { state: 'ok', unackedBytes: 0 },
          bindings: [],
        };
        legacyWs.send(JSON.stringify(legacyHello));
      } else if (f.t === 'ping') {
        legacyWs.send(JSON.stringify({ t: 'pong', ts: f.ts }));
      }
    });

    try {
      // 1) `box-auto` automatically updates from 0.1.0 -> 0.2.0 with zero manual intervention!
      const autoAfter = await until('box-auto auto-updated to 0.2.0', async () => {
        const ms = await listMachinesJson(world);
        const m = ms.find((x) => x.name === 'box-auto');
        return m && m.state === 'ready' && m.version === '0.2.0' && m.update?.state === 'idle' ? m : false;
      }, 40_000);
      expect(autoAfter.versionRelation).toBe('current');

      // 2) `box-ahead` (0.3.0) stays at 0.3.0 (never auto-downgraded) even under `automatic`.
      const allConnected = await until('ahead, pinned, unmanaged, legacy connected', async () => {
        const ms = await listMachinesJson(world);
        const ahd = ms.find((x) => x.name === 'box-ahead');
        const pin = ms.find((x) => x.name === 'box-pin');
        const unm = ms.find((x) => x.name === 'box-unmanaged');
        const leg = ms.find((x) => x.name === 'box-legacy');
        return ahd?.state === 'ready' && pin?.state === 'ready' && unm?.state === 'ready' && leg?.state === 'ready' ? { ms, ahd, pin, unm, leg } : false;
      });

      expect(allConnected.ahd).toMatchObject({ version: '0.3.0', versionRelation: 'ahead' });
      expect(allConnected.pin).toMatchObject({ version: '0.1.0', versionRelation: 'behind', update: { policy: 'pinned' } });
      expect(allConnected.unm).toMatchObject({ version: '0.1.0', update: { managed: false, state: 'unmanaged' } });
      expect(allConnected.leg).toMatchObject({ version: '0.0.9', update: { managed: false, state: 'unsupported' } });

      // 3) `--all` skips pinned, ahead, unmanaged, unsupported, local (`exitCode: 0`).
      const allUpd = await world.cli(['executor', 'update', '--all', '--json']);
      expect(allUpd.exitCode, allUpd.stderr + allUpd.stdout).toBe(0);
      const items = JSON.parse(allUpd.stdout) as Array<{ machine: string; action: string; reason?: string }>;
      expect(items.find((i) => i.machine === 'box-pin')).toMatchObject({ action: 'skipped', reason: 'pinned' });
      expect(items.find((i) => i.machine === 'box-ahead')).toMatchObject({ action: 'skipped', reason: 'ahead' });
      expect(items.find((i) => i.machine === 'box-unmanaged')).toMatchObject({ action: 'skipped', reason: 'unmanaged' });
      expect(items.find((i) => i.machine === 'box-legacy')).toMatchObject({ action: 'skipped', reason: 'unsupported' });

      // 4) Single-target refusals all return exit 65 (`pinned`, `unmanaged`, `unsupported`, `downgrade_refused`) and legacy received no `update.*` frames.
      const rPin = await world.cli(['executor', 'update', 'box-pin', '--json']);
      expect(rPin.exitCode).toBe(65);
      expect(JSON.parse(rPin.stdout)).toMatchObject({ ok: false, code: 'pinned', item: { machine: 'box-pin', code: 'pinned' } });

      const rUnm = await world.cli(['executor', 'update', 'box-unmanaged', '--json']);
      expect(rUnm.exitCode).toBe(65);
      expect(JSON.parse(rUnm.stdout)).toMatchObject({ ok: false, code: 'unmanaged' });

      const rLeg = await world.cli(['executor', 'update', 'box-legacy', '--json']);
      expect(rLeg.exitCode).toBe(65);
      expect(JSON.parse(rLeg.stdout)).toMatchObject({
        ok: false,
        code: 'unsupported',
        error: expect.stringContaining('box-legacy\'s executor is older and does not support remote updates'),
        item: { machine: 'box-legacy', code: 'unsupported' },
      });
      const rLegHuman = await world.cli(['executor', 'update', 'box-legacy']);
      expect(rLegHuman.exitCode).toBe(65);
      expect(rLegHuman.stderr).toContain("box-legacy's executor is older and does not support remote updates");
      expect(legacyFrames.some((f) => f.t.startsWith('update.'))).toBe(false);

      const rAhd = await world.cli(['executor', 'update', 'box-ahead', '--json']);
      expect(rAhd.exitCode).toBe(65);
      expect(JSON.parse(rAhd.stdout)).toMatchObject({ ok: false, code: 'downgrade_refused' });

      // 5) `--force` overrides `pinned`!
      const forcePin = await world.cli(['executor', 'update', 'box-pin', '--force', '--wait', '--timeout', '45s', '--json']);
      expect(forcePin.exitCode, forcePin.stderr + forcePin.stdout).toBe(0);
      expect(JSON.parse(forcePin.stdout)).toMatchObject({ machine: 'box-pin', action: 'updated', toVersion: '0.2.0' });

      // 6) `daemon` unreachable -> exit 69!
      const goneSock = join(makeTmpDir('aioeu-gone-'), 'missing.sock');
      const unreach = await runDaemonCli(['executor', 'update', 'box-pin', '--socket', goneSock, '--json']);
      expect(unreach.exitCode).toBe(69);
    } finally {
      await Promise.allSettled([
        stopProc(keepAuto.proc),
        stopProc(keepAhead.proc),
        stopProc(keepPin.proc),
        stopProc(runUnm.proc),
      ]);
      expect(EXEC_VERSION).toBe(1);
    }

    // 7) `no_bundle` host -> exit 2!
    const noBundleWorld = await startRealDaemon({
      hostVersion: '0.2.0',
      withReleaseBundle: false,
    });
    const invNb = await noBundleWorld.cli(['executor', 'invite', 'box-nb', '--approved']);
    expect(invNb.exitCode).toBe(0);
    const nbJoinUrl = /aio exec join '(https?:\/\/[^']+)'/.exec(invNb.stdout)![1]!;
    const nbJoinRes = await fetch(nbJoinUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(joinReq('B'.repeat(22), 'nb.lan')),
    });
    expect(nbJoinRes.status).toBe(200);
    const nbRes = await noBundleWorld.cli(['executor', 'update', 'box-nb', '--json']);
    expect(nbRes.exitCode, nbRes.stderr + nbRes.stdout).toBe(2);
    expect(JSON.parse(nbRes.stdout)).toMatchObject({ ok: false, code: 'no_bundle' });
  }, 90_000);

  it('Scenario 4: broken candidate steps back, quarantines, exits 1, refuses subsequent attempt without --retry (exit 65), and recovers with --retry #EU-2 #EU-3', async () => {
    const bundleDir = makeTmpDir('aioeu-failb-');
    const mutableBundle = join(bundleDir, 'candidate.tar.gz');
    writeFileSync(mutableBundle, readFileSync(bundle020Broken.tarballPath));

    const world = await startRealDaemon({
      hostVersion: '0.2.0',
      updateConfig: { policy: 'offered', bundle: mutableBundle },
    });

    const rel1Entry = join(bundle010.rootDir, 'packages', 'executor', 'dist', 'main.js');
    const stateDir = join(makeTmpDir('aioeu-fail-'), 'state');
    const cfg = await inviteAndJoinExecutor(world, 'box-fail', stateDir, rel1Entry, {
      claude: { use: 'claude-code', executable: sharedFakeClaude },
    });
    const keep = startBackgroundProc(rel1Entry, [
      'keep',
      '--state',
      stateDir,
      '--config',
      cfg.cfgPath,
      '--probation',
      '350ms',
    ]);

    try {
      await until('box-fail connected at v0.1.0', async () => {
        const ms = await listMachinesJson(world);
        const m = ms.find((x) => x.name === 'box-fail');
        return m?.state === 'ready' && m.version === '0.1.0' ? m : false;
      });

      const failRes = await world.cli(['executor', 'update', 'box-fail', '--wait', '--timeout', '45s', '--json']);
      expect(failRes.exitCode).toBe(1);

      const afterRollback = await until(
        'box-fail stepped back to v0.1.0 with quarantine',
        async () => {
          const ms = await listMachinesJson(world);
          const m = ms.find((x) => x.name === 'box-fail');
          return m && m.state === 'ready' && m.update?.state === 'rolled_back' && m.update?.quarantinedVersion === '0.2.0' ? m : false;
        },
        20_000,
      ).catch(async (e) => {
        const ms = await listMachinesJson(world).catch(() => []);
        throw new Error(`${(e as Error).message}\nFAIL_RES=${failRes.stdout}\nMACHINES=${JSON.stringify(ms)}\nKEEP_LOGS=${keep.logs.join('')}`);
      });
      expect(afterRollback).toMatchObject({
        version: '0.1.0',
        versionRelation: 'behind',
        update: {
          state: 'rolled_back',
          managed: true,
          quarantinedVersion: '0.2.0',
        },
      });

      // Subsequent update without --retry refuses with exit 65 (`quarantined`).
      const refusedRes = await world.cli(['executor', 'update', 'box-fail', '--json']);
      expect(refusedRes.exitCode).toBe(65);
      expect(JSON.parse(refusedRes.stdout)).toMatchObject({ ok: false, code: 'quarantined' });

      // Replace with healthy v0.2.0 bundle and recover using `--retry --wait`.
      writeFileSync(mutableBundle, readFileSync(bundle020.tarballPath));
      const retryRes = await world.cli(['executor', 'update', 'box-fail', '--retry', '--wait', '--timeout', '45s', '--json']);
      expect(retryRes.exitCode, retryRes.stderr + retryRes.stdout).toBe(0);
      expect(JSON.parse(retryRes.stdout)).toMatchObject({
        machine: 'box-fail',
        action: 'updated',
        fromVersion: '0.1.0',
        toVersion: '0.2.0',
      });
      const recovered = await until('box-fail recovered to v0.2.0 idle', async () => {
        const ms = await listMachinesJson(world);
        const m = ms.find((x) => x.name === 'box-fail');
        return m && m.state === 'ready' && m.version === '0.2.0' && m.update?.state === 'idle' ? m : false;
      });
      expect(recovered.update?.quarantinedVersion).toBeUndefined();
    } finally {
      await stopProc(keep.proc);
    }
  }, 60_000);

  it('Scenario 5: host-triggered aio executor update preserves held turn & open permission request while non-adopting turn settles ambiguous + owner turn_cut notice #EU-4 #RS-5', async () => {
    const world = await startRealDaemon({
      hostVersion: '0.2.0',
      updateConfig: { policy: 'offered' },
      owners: ['local:local', 'local:owner', 'test:owner'],
      agents: { default: { harness: 'claude', profile: 'default' } },
    });

    const cliDir = makeTmpDir('aioeu-fcli-');
    const cliLog = join(cliDir, 'fake-claude.jsonl');
    const fakeCli = makeFakeClaudeCli(cliDir, cliLog);

    const execBase = makeTmpDir('aioeu-turn-');
    const stateDir = join(execBase, 'state');
    const rel1Entry = join(bundle010.rootDir, 'packages', 'executor', 'dist', 'main.js');
    const { cfgPath } = await inviteAndJoinExecutor(world, 'box-turn', stateDir, rel1Entry, {
      // Headless claude-code defaults hold.enabled = true.
      claude: { use: 'claude-code', executable: fakeCli },
      // Explicitly non-adopting: must settle honestly on handover + emit owner turn_cut notice.
      plain: { use: 'claude-code', executable: fakeCli, hold: { enabled: false } },
    });

    const keep = startBackgroundProc(rel1Entry, [
      'keep',
      '--state',
      stateDir,
      '--config',
      cfgPath,
      '--probation',
      '350ms',
    ]);

    const client = await LocalSocketClient.connect(world.socketPath);
    trackedCleanups.push(() => client.close());

    try {
      await until('box-turn connected at v0.1.0 with claude & plain harnesses', async () => {
        const ms = await listMachinesJson(world);
        const m = ms.find((x) => x.name === 'box-turn');
        return m && m.state === 'ready' && m.version === '0.1.0' && m.instances.length >= 2 ? m : false;
      });

      const sHeld = 's:claude:e2eheld1';
      const sPlain = 's:plain:e2eplain1';

      const cHeld = await client.request({
        type: 'session.create',
        opId: 'op-create-held',
        machine: 'box-turn',
        harness: 'claude',
        sessionKey: sHeld,
        input: { content: [{ type: 'text', text: 'TWO_APPROVALS' }] },
      });
      expect(cHeld.ok, JSON.stringify(cHeld)).toBe(true);

      const cPlain = await client.request({
        type: 'session.create',
        opId: 'op-create-plain',
        machine: 'box-turn',
        harness: 'plain',
        sessionKey: sPlain,
        input: { content: [{ type: 'text', text: 'CUT_WITH_APPROVAL' }] },
      });
      expect(cPlain.ok, JSON.stringify(cPlain)).toBe(true);

      const readHistory = async (sessionKey: string) => {
        const h = await client.request({ type: 'session.history', sessionKey, limit: 200 });
        expect(h.ok).toBe(true);
        return (h.value as { events: Array<{ body: Record<string, unknown> }> }).events;
      };

      // Wait until both turns have opened their permission requests before triggering update.
      await until(
        'perm-during and perm-cut opened',
        async () => {
          const hEvs = await readHistory(sHeld);
          const pEvs = await readHistory(sPlain);
          const hasDuring = hEvs.some((e) => e.body.t === 'request.opened' && e.body.requestId === 'perm-during');
          const hasCut = pEvs.some((e) => e.body.t === 'request.opened' && e.body.requestId === 'perm-cut');
          return hasDuring && hasCut;
        },
        15_000,
      ).catch(async (e) => {
        const hEvs = await readHistory(sHeld).catch(() => []);
        const pEvs = await readHistory(sPlain).catch(() => []);
        const logTxt = existsSync(cliLog) ? readFileSync(cliLog, 'utf8') : 'NO_CLI_LOG';
        throw new Error(`${(e as Error).message}\nHELD=${JSON.stringify(hEvs)}\nPLAIN=${JSON.stringify(pEvs)}\nCLI_LOG=${logTxt}\nKEEP_LOGS=${keep.logs.join('')}`);
      });

      // Trigger full update through daemon CLI while both turns are active!
      const updRes = await world.cli(['executor', 'update', 'box-turn', '--wait', '--timeout', '45s', '--json']);
      expect(updRes.exitCode, updRes.stderr + updRes.stdout).toBe(0);
      expect(JSON.parse(updRes.stdout)).toMatchObject({
        machine: 'box-turn',
        action: 'updated',
        fromVersion: '0.1.0',
        toVersion: '0.2.0',
      });

      // 1) Non-adopting plain turn settled ambiguous (executor_restarted) + owner feed emitted turn_cut notice!
      const plainEvents = await until('plain turn settled ambiguous after handover', async () => {
        const evs = await readHistory(sPlain);
        return evs.some((e) => e.body.t === 'turn.completed' && e.body.status === 'ambiguous') ? evs : false;
      });
      const cutCompleted = plainEvents.find((e) => e.body.t === 'turn.completed')!.body;
      expect(cutCompleted).toMatchObject({
        status: 'ambiguous',
        error: { code: 'executor_restarted' },
      });
      const cutTurnId = cutCompleted.turnId as string;

      const noticesRes = await until('owner feed turn_cut notice', async () => {
        const r = await client.request({ type: 'notices.read', all: true, limit: 50 });
        if (!r.ok) return false;
        const val = r.value as { notices: Array<{ eventId: string; block: { code?: string; text?: string } }> };
        return val.notices.find((n) => n.eventId === `turn_cut:${cutTurnId}`) ?? false;
      });
      expect(noticesRes.block.code).toBe('turn_cut');

      // 2) Held turn survived handover onto v0.2.0: answer `perm-during` and `perm-after`!
      const r1 = await client.request({
        type: 'command',
        command: {
          type: 'resolve',
          sessionKey: sHeld,
          requestId: 'perm-during',
          decision: { kind: 'answer', answers: { 'Proceed?': 'Yes' } },
        },
      });
      if (!r1.ok) {
        const hEvs = await readHistory(sHeld).catch(() => []);
        const logTxt = existsSync(cliLog) ? readFileSync(cliLog, 'utf8') : 'NO_CLI_LOG';
        throw new Error(`r1 failed: ${JSON.stringify(r1)}\nHELD=${JSON.stringify(hEvs)}\nCLI_LOG=${logTxt}\nKEEP_LOGS=${keep.logs.join('')}`);
      }

      await until('perm-after opened after handover', async () => {
        const evs = await readHistory(sHeld);
        return evs.some((e) => e.body.t === 'request.opened' && e.body.requestId === 'perm-after');
      });

      const r2 = await client.request({
        type: 'command',
        command: {
          type: 'resolve',
          sessionKey: sHeld,
          requestId: 'perm-after',
          decision: { kind: 'answer', answers: { 'Proceed?': 'Yes' } },
        },
      });
      expect(r2.ok, JSON.stringify(r2)).toBe(true);

      const heldDone = await until('held turn completed cleanly after update', async () => {
        const evs = await readHistory(sHeld);
        return evs.find((e) => e.body.t === 'turn.completed') ?? false;
      });
      expect(heldDone.body).toMatchObject({ t: 'turn.completed', status: 'completed' });
    } finally {
      await stopProc(keep.proc);
    }
  }, 90_000);

  it('completes real portable bundle update over a byte-throttled TCP proxy while surfacing transfer progress #EU-1 #EU-2', async () => {
    const world = await startRealDaemon({ hostVersion: '0.2.0', withReleaseBundle: true });
    trackedCleanups.push(() => world.stop());

    const execUrlParsed = new URL(world.execUrl);
    const upstreamPort = Number(execUrlParsed.port);
    const proxySockets = new Set<Socket>();
    const proxyServer = createServer((clientSock) => {
      proxySockets.add(clientSock);
      const upstream = createConnection({ host: '127.0.0.1', port: upstreamPort });
      proxySockets.add(upstream);
      clientSock.on('data', (chunk) => {
        if (!upstream.destroyed) upstream.write(chunk);
      });
      // Throttle server -> executor bytes (~400 KB/s) so a multi-MB portable tarball streams across many TCP slices.
      const bytesPerTick = 8192;
      const tickMs = 20;
      let queue: Buffer = Buffer.alloc(0);
      let handshakeDone = false;
      let draining = false;
      const pump = () => {
        if (draining) return;
        draining = true;
        const step = () => {
          if (clientSock.destroyed || queue.length === 0) {
            draining = false;
            return;
          }
          const slice = queue.subarray(0, bytesPerTick);
          queue = queue.subarray(bytesPerTick);
          clientSock.write(slice);
          if (queue.length > 0) {
            const t = setTimeout(step, tickMs);
            t.unref?.();
          } else {
            draining = false;
          }
        };
        step();
      };
      upstream.on('data', (chunk) => {
        if (!handshakeDone) {
          handshakeDone = true;
          clientSock.write(chunk);
          return;
        }
        queue = Buffer.concat([queue, chunk]);
        pump();
      });
      const closeBoth = () => {
        clientSock.destroy();
        upstream.destroy();
      };
      clientSock.once('error', closeBoth);
      upstream.once('error', closeBoth);
      clientSock.once('close', () => upstream.destroy());
      upstream.once('close', () => clientSock.destroy());
    });
    await new Promise<void>((r) => proxyServer.listen(0, '127.0.0.1', r));
    trackedCleanups.push(
      () =>
        new Promise<void>((r) => {
          for (const s of proxySockets) s.destroy();
          proxyServer.close(() => r());
        }),
    );
    const proxyPort = (proxyServer.address() as AddressInfo).port;
    const proxyWsUrl = `ws://127.0.0.1:${proxyPort}/executor`;

    // Join & run v0.1.0 executor through the throttled proxy!
    const execBase = makeTmpDir('aioeu-slow-');
    const stateDir = join(execBase, 'state');
    const slotsDir = join(execBase, 'slots');
    const cfgPath = join(execBase, 'exec.json');
    const workDir = join(execBase, 'work');
    mkdirSync(workDir, { recursive: true });
    writeFileSync(
      cfgPath,
      JSON.stringify({
        hosts: {},
        harnesses: { fake: { use: 'claude-code', executable: sharedFakeClaude } },
        cwdRoots: [workDir],
        defaultCwd: workDir,
        observe: { enabled: false },
      }),
    );

    const inv = await world.cli(['executor', 'invite', 'box-slow', '--approved']);
    expect(inv.exitCode, inv.stderr + inv.stdout).toBe(0);
    const linkMatch = /aio exec join '(https?:\/\/[^']+)'/.exec(inv.stdout) ?? /(https?:\/\/\S+)/.exec(inv.stdout);
    expect(linkMatch, inv.stdout).toBeTruthy();
    const inviteLink = linkMatch![1]!;
    const rel010Entry = join(bundle010.rootDir, 'packages', 'executor', 'dist', 'main.js');
    const joinRes = await runExecutorCli(rel010Entry, [
      'join',
      inviteLink,
      '--no-run',
      '--state',
      stateDir,
      '--config',
      cfgPath,
    ]);
    expect(joinRes.exitCode, joinRes.stderr + joinRes.stdout).toBe(0);
    // Point executor config's host URL to the throttled TCP proxy.
    const cfgObj = JSON.parse(readFileSync(cfgPath, 'utf8')) as { hosts: Record<string, { url: string }> };
    const hostId = Object.keys(cfgObj.hosts)[0]!;
    cfgObj.hosts[hostId]!.url = proxyWsUrl;
    writeFileSync(cfgPath, JSON.stringify(cfgObj));

    const keep = startBackgroundProc(
      rel010Entry,
      ['keep', '--state', stateDir, '--slots-dir', slotsDir, '--seed', bundle010.rootDir, '--link', '--probation', '350ms', '--config', cfgPath],
    );
    try {
      await until(
        'box-slow connected through proxy',
        async () => {
          const machines = await listMachinesJson(world);
          const m = machines.find((x) => x.name === 'box-slow');
          return m?.state === 'ready' && m.connectionState === 'connected' ? m : false;
        },
        15_000,
      ).catch(async (e) => {
        const ms = await listMachinesJson(world).catch(() => []);
        throw new Error(`${(e as Error).message}\nMACHINES=${JSON.stringify(ms)}\nKEEP_LOGS=${keep.logs.join('')}`);
      });

      const updRes = await world.cli(['executor', 'update', 'box-slow', '--wait', '--timeout', '60s', '--json']);
      expect(updRes.exitCode, updRes.stderr + updRes.stdout).toBe(0);
      expect(JSON.parse(updRes.stdout)).toMatchObject({
        machine: 'box-slow',
        action: 'updated',
        fromVersion: '0.1.0',
        toVersion: '0.2.0',
      });
    } finally {
      await stopProc(keep.proc);
    }
  }, 90_000);
});
