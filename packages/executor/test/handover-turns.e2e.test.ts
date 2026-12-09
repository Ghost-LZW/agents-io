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
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_UNIX_SOCKET_PATH_BYTES } from '@agents-io/keeper';
import {
  ensurePrivateDir,
  execCid,
  writePrivateFile,
  type BodyOf,
  type SessionEvent,
} from '@agents-io/protocol';
// @ts-expect-error ESM build script without .d.ts
import { buildExecBundle } from '../../../scripts/build-exec-bundle.mjs';
import { Journal } from '../src/journal.js';
import { holdSocketPath, hostDir, journalDir, reachSocketPath, sessionTokenPath, tokenPath } from '../src/paths.js';
import { runReachCli } from '../src/reach-cli.js';
import { FakeHost, HOST_ID, TOKEN, bid, input as hostInput, root, run } from './helpers.js';

const trackedProcs: ChildProcess[] = [];
const trackedDirs: string[] = [];
const trackedHosts: FakeHost[] = [];
const trackedPids = new Set<number>();

function makeTmpDir(prefix = 'aioht-'): string {
  const dir = mkdtempSync(join('/tmp', prefix));
  trackedDirs.push(dir);
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function killPidQuiet(pid: number, sig: NodeJS.Signals = 'SIGKILL'): void {
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  try {
    process.kill(pid, sig);
  } catch {
    // already gone
  }
}

async function until<T>(
  what: string,
  fn: () => Promise<T | undefined | false> | T | undefined | false,
  timeoutMs = 25_000,
  pollMs = 40,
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

function runBin(
  cmd: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; cwd?: string } = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: { ...process.env, AIO_CONFIG: '', AIO_SOCKET: '', ...opts.env },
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

function runNodeCli(
  entry: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; cwd?: string } = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [entry, ...args], {
      cwd: opts.cwd,
      env: { ...process.env, AIO_CONFIG: '', AIO_SOCKET: '', ...opts.env },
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

function startKeepProcess(
  entry: string,
  args: string[],
  env: NodeJS.ProcessEnv = {},
): { proc: ChildProcess; logs: string[] } {
  const logs: string[] = [];
  const keepHome = env.HOME ? undefined : makeTmpDir('aioht-home-');
  const proc = spawn(process.execPath, [entry, ...args], {
    env: {
      ...process.env,
      ...(keepHome
        ? {
            HOME: keepHome,
            XDG_STATE_HOME: join(keepHome, 'xdg-state'),
            AIO_EXEC_BIN_DIR: join(keepHome, 'bin'),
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

async function stopKeepProcess(proc: ChildProcess): Promise<number | null> {
  if (proc.exitCode !== null || proc.signalCode !== null) return proc.exitCode;
  try {
    proc.kill('SIGTERM');
  } catch {
    return proc.exitCode;
  }
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null || proc.signalCode !== null) return proc.exitCode;
    await sleep(40);
  }
  if (proc.pid) {
    try {
      process.kill(-proc.pid, 'SIGKILL');
    } catch {
      try {
        proc.kill('SIGKILL');
      } catch {}
    }
  }
  return proc.exitCode;
}

/**
 * Fake `claude` CLI speaking SDK control_request/control_response + NDJSON events.
 * Supports:
 * - `--version` and `--settings` recording
 * - `TWO_APPROVALS`: opens `perm-during` (`can_use_tool`), waits for answer, opens `perm-after` (`can_use_tool`), waits for answer, finishes turn cleanly
 * - `CUT_WITH_APPROVAL`: opens `perm-cut` and holds until SIGTERM/SIGKILL
 */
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

const resumeId = flagValue('resume');
const sessionId = resumeId ?? flagValue('session-id') ?? ('sess-' + process.pid);
const settingsPath = flagValue('settings') ?? null;

log({
  kind: 'spawn',
  argv,
  sessionId,
  settingsPath,
  hasReachSocket: Boolean(process.env.AIO_SOCKET),
  hasSessionPass: Boolean(process.env.AIO_SESSION_PASS),
});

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
      request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'tu-during', input: { command: 'echo during' } },
    };
    const p1 = new Promise((resolve) => pendingPermissions.set('perm-during', { controlRequest: req1, resolve }));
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
      request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'tu-after', input: { command: 'echo after' } },
    };
    const p2 = new Promise((resolve) => pendingPermissions.set('perm-after', { controlRequest: req2, resolve }));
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
      request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'tu-cut', input: { command: 'echo cut' } },
    };
    const pCut = new Promise((resolve) => pendingPermissions.set('perm-cut', { controlRequest: reqCut, resolve }));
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

  if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {
    const pendingList = [...pendingPermissions.values()].map((p) => p.controlRequest);
    write({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: msg.request_id,
        response: {
          commands: [],
          output_style: 'default',
          available_output_styles: ['default'],
          models: [],
          account: {},
        },
        pending_permission_requests: pendingList,
        pending_user_dialog_requests: [],
      },
    });
    if (!initialized) {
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

  if (msg.type === 'control_request' && msg.request?.subtype === 'mcp_set_servers') {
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

  if (msg.type === 'control_response' && msg.response?.request_id) {
    const entry = pendingPermissions.get(msg.response.request_id);
    if (entry) {
      pendingPermissions.delete(msg.response.request_id);
      entry.resolve(msg.response);
    }
    return;
  }

  if (msg.type === 'user') void handleUserMessage(msg);
});

process.on('SIGTERM', () => {
  log({ kind: 'sigterm' });
  process.exit(0);
});
`,
    { mode: 0o755 },
  );
  return cli;
}

function readCliLogs(file: string): Record<string, any>[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, any>);
}

function makeModelResolver(base: string, routeFile: string): { list: string[]; resolve: string[] } {
  const script = join(base, 'model-resolver.mjs');
  writeFileSync(
    script,
    `#!/usr/bin/env node
const cmd = process.argv[2];
if (cmd === 'list') {
  process.stdout.write(JSON.stringify([
    { name: 'routed', harness: 'claude-code', ready: true, model: 'gw-model-1' },
  ]));
  process.exit(0);
}
if (cmd === 'resolve') {
  process.stdout.write(JSON.stringify({
    harness: 'claude-code',
    args: ['--settings', ${JSON.stringify(routeFile)}, '--model', 'gw-model-1'],
  }));
  process.exit(0);
}
process.exit(1);
`,
    { mode: 0o755 },
  );
  return {
    list: [process.execPath, script, 'list'],
    resolve: [process.execPath, script, 'resolve', '{name}'],
  };
}

function attachRpcResponder(host: FakeHost, sessionName: string): void {
  host.wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      let f: Record<string, any>;
      try {
        f = JSON.parse(raw.toString()) as Record<string, any>;
      } catch {
        return;
      }
      if (f.t === 'rpc' && f.op === 'caller.whoami' && typeof f.id === 'string') {
        ws.send(
          JSON.stringify({
            t: 'rpc.res',
            id: f.id,
            ok: true,
            value: { caller: { kind: 'agent', session: sessionName }, session: sessionName },
          }),
        );
      }
    });
  });
}

afterEach(async () => {
  for (const p of trackedProcs.splice(0)) {
    await stopKeepProcess(p);
  }
  for (const pid of trackedPids) {
    killPidQuiet(pid, 'SIGKILL');
  }
  trackedPids.clear();
  for (const h of trackedHosts.splice(0)) {
    await h.close().catch(() => {});
  }
  for (const d of trackedDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe('executor handover turn & open-request continuity (Part 2)', () => {
  it('holdSocketPath uses <stateDir>/claude-hold/hold.sock when within sun_path limit and /tmp/aio-h-... fallback otherwise', () => {
    const shortDir = makeTmpDir('ahs-');
    expect(holdSocketPath(shortDir)).toBe(join(shortDir, 'claude-hold', 'hold.sock'));

    const longState = join(shortDir, 'a'.repeat(110), 'state');
    const fb = holdSocketPath(longState);
    expect(Buffer.byteLength(fb, 'utf8')).toBeLessThanOrEqual(MAX_UNIX_SOCKET_PATH_BYTES);
    expect(fb.startsWith(`/tmp/aio-h-${process.getuid?.() ?? 0}-`)).toBe(true);
    expect(fb.endsWith('/h.sock')).toBe(true);
    expect(existsSync(join(shortDir, 'a'.repeat(110)))).toBe(false);

    // Explicit custom hold.stateDir exceeding sun_path also uses `/tmp/aio-h-...` fallback.
    const explicitLongHold = join(shortDir, 'b'.repeat(110), 'custom-hold');
    const fbExplicit = holdSocketPath(shortDir, explicitLongHold);
    expect(Buffer.byteLength(fbExplicit, 'utf8')).toBeLessThanOrEqual(MAX_UNIX_SOCKET_PATH_BYTES);
    expect(fbExplicit.startsWith(`/tmp/aio-h-${process.getuid?.() ?? 0}-`)).toBe(true);
    expect(fbExplicit.endsWith('/h.sock')).toBe(true);
    expect(fbExplicit).not.toBe(fb);
  });

  it('Journal turn.adopt advances intent -> running owned by the adopting instance across reload', () => {
    const base = makeTmpDir('aioj-');
    const jDir = journalDir(base, HOST_ID);
    const b = bid('j');
    const j1 = Journal.open(jDir);
    j1.append({ k: 'bind', bid: b, gen: 1, he: 1, esid: 'esid_1', harness: 'claude', open: { harness: 'claude', run } });
    j1.append({ k: 'intent', bid: b, cid: execCid.startTurn('t1'), n: 2, turnId: 't1', inst: 'inst_old' }, true);
    expect(Journal.helloState(j1.bindings.get(b)!.turns.get('t1')!, 'inst_old')).toBe('intent-inflight');
    expect(Journal.helloState(j1.bindings.get(b)!.turns.get('t1')!, 'inst_new')).toBe('intent-orphaned');
    j1.close();

    const j2 = Journal.open(jDir);
    j2.append({ k: 'turn.adopt', bid: b, turnId: 't1', inst: 'inst_new' }, true);
    const t2 = j2.bindings.get(b)!.turns.get('t1')!;
    expect(t2.state).toBe('running');
    expect(t2.inst).toBe('inst_new');
    expect(Journal.helloState(t2, 'inst_new')).toBe('running');
    j2.close();

    const j3 = Journal.open(jDir);
    const t3 = j3.bindings.get(b)!.turns.get('t1')!;
    expect(t3.state).toBe('running');
    expect(t3.inst).toBe('inst_new');
    expect(Journal.helloState(t3, 'inst_new')).toBe('running');
    j3.close();
  });

  it('reach-cli transiently retries ENOENT while reach.sock is rebound across handover and succeeds once available #EU-4', async () => {
    const base = makeTmpDir('aiorch-');
    chmodSync(base, 0o700);
    const sock = join(base, 'reach.sock');
    const host = new FakeHost();
    trackedHosts.push(host);
    attachRpcResponder(host, 's_retry');
    const url = await host.ready();

    const stateDir = join(base, 'state');
    ensurePrivateDir(hostDir(stateDir, HOST_ID));
    writePrivateFile(tokenPath(stateDir, HOST_ID), TOKEN);

    // Delayed server binding on `sock` after 250ms (simulates slot 1 -> slot 2 reach.sock gap).
    const { ReachServer } = await import('../src/reach-server.js');
    const { Dialer } = await import('../src/link.js');
    const cfgPath = join(base, 'cfg.json');
    writeFileSync(cfgPath, JSON.stringify({ hosts: { [HOST_ID]: { url } }, harnesses: {}, observe: { enabled: false } }));
    const runtime = new (await import('../src/bindings.js')).HostRuntime({
      hostId: HOST_ID,
      journal: Journal.open(journalDir(stateDir, HOST_ID)),
      config: { path: cfgPath, hosts: { [HOST_ID]: { url } }, instances: new Map(), cwdRoots: [base], defaultCwd: base },
      log: () => undefined,
    });
    const dialer = new Dialer({ url, token: TOKEN, runtime, log: () => undefined });
    const rs = new ReachServer(sock, new Map([[HOST_ID, dialer]]));
    dialer.start();
    const hello = await host.hello(1);
    expect(hello.t).toBe('hello');
    host.send({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 1 });

    setTimeout(() => {
      void rs.start();
    }, 250);

    const sessTok = `aios_${HOST_ID}_${'T'.repeat(43)}`;
    const code = await runReachCli(['whoami'], { AIO_SOCKET: sock, AIO_SESSION_PASS: sessTok });
    expect(code).toBe(0);

    await rs.stop();
    await dialer.stop();
    runtime.journal.close();
  });

  it('adoptHeldSessions verifies adopted turnId is open in journal, settles un-adopted turns, and reconciles stale openRequests', async () => {
    const base = makeTmpDir('aioad-');
    const jDir = journalDir(base, HOST_ID);
    const { HostRuntime } = await import('../src/bindings.js');
    const { HarnessServer } = await import('../../../harness/jsonl-bridge/src/server.js');
    const { claudeCodeHarnessModule } = await import('@agents-io/harness-claude-code');

    // 1. Rejection when turn.adopted names a completed turn (T1) while T2 is open (`intent`):
    const B_STALE = bid('1');
    const j1 = Journal.open(jDir);
    j1.append({ k: 'bind', bid: B_STALE, gen: 1, he: 1, esid: 'es_1', harness: 'fake', open: { harness: 'fake', run } });
    j1.append({ k: 'native', bid: B_STALE, nativeId: 'nat_1' });
    j1.append({ k: 'intent', bid: B_STALE, cid: execCid.startTurn('T1'), n: 2, turnId: 'T1', inst: 'i_old' }, true);
    j1.append({ k: 'ev', bid: B_STALE, esid: 'es_1', x: 1, c: 'A', e: { v: 1, ts: 1, sessionKey: B_STALE, generation: 1, turnId: 'T1', level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.completed', turnId: 'T1', status: 'completed' } } });
    j1.append({ k: 'intent', bid: B_STALE, cid: execCid.startTurn('T2'), n: 3, turnId: 'T2', inst: 'i_old' }, true);
    j1.close();

    // Harness adapter that adopts with stale turnId `T1`
    let staleOpenCalls = 0;
    let staleCloseCalls = 0;
    const fakeModuleStale = {
      ...claudeCodeHarnessModule,
      declares: { ...claudeCodeHarnessModule.declares, adopts: true },
      create: () => ({
        adopts: true,
        declares: { adopts: true },
        probe: async () => ({ version: '1', caps: {} }),
        detach: async () => undefined,
        open: async () => {
          staleOpenCalls += 1;
          let endEvs!: () => void;
          const closedP = new Promise<void>((r) => (endEvs = r));
          async function* evs() {
            yield { v: 1, ts: Date.now(), sessionKey: B_STALE, generation: 1, level: 'detail', audience: 'status', durability: 'durable', body: { t: 'session.bound', nativeId: 'nat_1' } };
            yield { v: 1, ts: Date.now(), sessionKey: B_STALE, generation: 1, turnId: 'T1', level: 'detail', audience: 'status', durability: 'durable', body: { t: 'turn.adopted', turnId: 'T1', inputIds: [] } };
            await closedP;
          }
          const it = evs();
          return {
            nativeId: () => 'nat_1',
            events: { [Symbol.asyncIterator]: () => it },
            startTurn: async () => undefined,
            steer: async () => 'no_active_turn' as const,
            interrupt: async () => undefined,
            respond: async () => undefined,
            close: async () => {
              staleCloseCalls += 1;
              endEvs();
            },
          };
        },
      }),
    };
    const cfg1 = {
      path: join(base, 'c1.json'),
      hosts: { [HOST_ID]: { url: 'ws://127.0.0.1:1/e' } },
      instances: new Map([['fake', { name: 'fake', kind: 'claude-code', module: fakeModuleStale as never, env: {}, profiles: {}, options: {}, run: {}, adapter: () => fakeModuleStale.create() as never }]]),
      cwdRoots: [base],
      defaultCwd: base,
    };
    const rt1 = new HostRuntime({ hostId: HOST_ID, journal: Journal.open(jDir), config: cfg1 as never, log: () => undefined, instanceId: 'i_new' });
    const adopted1 = await rt1.adoptHeldSessions();
    expect(staleOpenCalls).toBe(1);
    expect(staleCloseCalls).toBe(1);
    expect(adopted1.size).toBe(0);
    rt1.settleOrphans(adopted1);
    const t2State = rt1.journal.bindings.get(B_STALE)!.turns.get('T2')!;
    expect(t2State.state).toBe('lost');
    expect(
      rt1.journal.bindings
        .get(B_STALE)!
        .events.map((r) => r.e)
        .some((ev) => ev.body.t === 'turn.completed' && ev.body.turnId === 'T2' && ev.body.status === 'ambiguous'),
    ).toBe(true);
    await rt1.stop({ handover: false });
    rt1.journal.close();

    // 2. Reconciliation of stale `b.openRequests` absent from `live.openRequests` + HarnessServer detached gate:
    const base2 = makeTmpDir('aiorec-');
    const jDir2 = journalDir(base2, HOST_ID);
    const B_REC = bid('2');
    const j2 = Journal.open(jDir2);
    j2.append({ k: 'bind', bid: B_REC, gen: 1, he: 1, esid: 'es_2', harness: 'fake', open: { harness: 'fake', run } });
    j2.append({ k: 'native', bid: B_REC, nativeId: 'nat_2' });
    j2.append({ k: 'intent', bid: B_REC, cid: execCid.startTurn('T_live'), n: 2, turnId: 'T_live', inst: 'i_old' }, true);
    j2.append({ k: 'ev', bid: B_REC, esid: 'es_2', x: 1, c: 'A', e: { v: 1, ts: Date.now(), sessionKey: B_REC, generation: 1, turnId: 'T_live', level: 'detail', audience: 'approval', durability: 'durable', body: { t: 'request.opened', requestId: 'req_stale', kind: 'tool_approval', title: 'stale', risk: 'low', allowedDecisions: ['allow_once', 'deny'], allowAlways: false } } });
    j2.close();

    const fakeAdapterRec = {
      adopts: true,
      declares: { adopts: true },
      probe: async () => ({ version: '1', caps: {} }),
      detach: async () => undefined,
      open: async () => ({
        nativeId: () => 'nat_2',
        events: (async function* () {
          yield { v: 1, ts: Date.now(), sessionKey: B_REC, generation: 1, level: 'detail', audience: 'status', durability: 'durable', body: { t: 'session.bound', nativeId: 'nat_2' } };
          yield { v: 1, ts: Date.now(), sessionKey: B_REC, generation: 1, turnId: 'T_live', level: 'detail', audience: 'status', durability: 'durable', body: { t: 'turn.adopted', turnId: 'T_live', inputIds: [] } };
          await new Promise(() => {});
        })(),
        startTurn: async () => undefined,
        steer: async () => 'no_active_turn' as const,
        interrupt: async () => undefined,
        respond: async () => undefined,
        close: async () => undefined,
      }),
    };
    const cfg2 = {
      path: join(base2, 'c2.json'),
      hosts: { [HOST_ID]: { url: 'ws://127.0.0.1:1/e' } },
      instances: new Map([['fake', { name: 'fake', kind: 'codex', module: claudeCodeHarnessModule as never, env: {}, profiles: {}, options: {}, run: {}, adapter: () => fakeAdapterRec as never }]]),
      cwdRoots: [base2],
      defaultCwd: base2,
    };
    const rt2Logs: string[] = [];
    const rt2 = new HostRuntime({ hostId: HOST_ID, journal: Journal.open(jDir2), config: cfg2 as never, log: (l, m) => rt2Logs.push(`${l}: ${m}`), instanceId: 'i_new2' });
    const adopted2 = await rt2.adoptHeldSessions();
    expect(adopted2.has(B_REC), JSON.stringify(rt2Logs)).toBe(true);
    // `req_stale` was NOT re-offered into live.openRequests, so adoptHeldSessions reconciled it as runtime_cancelled!
    const bRec = rt2.journal.bindings.get(B_REC)!;
    expect(bRec.openRequests.size).toBe(0);
    const resolvedStale = bRec.events
      .map((r) => r.e)
      .find((ev) => ev.body.t === 'request.resolved' && ev.body.requestId === 'req_stale');
    expect(resolvedStale?.body).toMatchObject({ t: 'request.resolved', requestId: 'req_stale', decision: null, by: 'runtime_cancelled' });

    // Verify HarnessServer rejects post-detach commands (`respond`) cleanly:
    const srv = new HarnessServer(async () => fakeAdapterRec as never, { event: () => undefined, nativeId: () => undefined, closed: () => undefined, log: () => undefined });
    await srv.dispatch({ type: 'probe' });
    await srv.dispatch({ type: 'detach' });
    await expect(srv.dispatch({ type: 'respond', sessionKey: B_REC, requestId: 'req_x', decision: { kind: 'allow_once' } })).rejects.toMatchObject({ code: 'detached' });

    await rt2.stop({ handover: true });
    rt2.journal.close();
  });

  it('keeps held Claude Code turn, settings overlay, session token, and open requests across handover while honestly settling non-adopting harnesses #RS-3 #HX-11 #PL-2 #RQ-1 #EU-4', async () => {
    const base = makeTmpDir('aioht-e2e-');
    const bundleOut = join(base, 'bundles');
    const b1 = await buildExecBundle({ root, outDir: bundleOut, version: '0.1.0' });
    const b2 = await buildExecBundle({ root, outDir: bundleOut, version: '0.2.0' });

    const rel1Dir = join(base, 'rel-0.1.0');
    mkdirSync(rel1Dir, { recursive: true });
    expect(spawnSync('tar', ['-xzf', b1.tarballPath, '-C', rel1Dir]).status).toBe(0);

    const host = new FakeHost();
    trackedHosts.push(host);
    attachRpcResponder(host, 's_handover');
    const url = await host.ready();

    const stateDir = join(base, 'state');
    const work = join(base, 'work');
    mkdirSync(work, { recursive: true });
    ensurePrivateDir(hostDir(stateDir, HOST_ID));
    writePrivateFile(tokenPath(stateDir, HOST_ID), TOKEN);

    const cliLog = join(base, 'fake-claude.jsonl');
    const fakeCli = makeFakeClaudeCli(base, cliLog);
    const ownSettings = join(base, 'own-settings.json');
    const routeSettings = join(base, 'route-settings.json');
    writeFileSync(ownSettings, JSON.stringify({ permissions: { deny: ['Bash(rm:*)'] } }));
    writeFileSync(routeSettings, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://gw.example.test' } }));
    const resolver = makeModelResolver(base, routeSettings);

    const cfgPath = join(base, 'config.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        hosts: { [HOST_ID]: { url } },
        harnesses: {
          // Omitted `hold`: defaults ON for driven headless claude-code on executors!
          claude: { use: 'claude-code', executable: fakeCli, settings: ownSettings },
          // Explicitly disabled `hold`: must settle honestly as ambiguous/executor_restarted on handover.
          plain: { use: 'claude-code', executable: fakeCli, hold: { enabled: false } },
        },
        models: { list: resolver.list, resolve: resolver.resolve, timeoutMs: 2000 },
        cwdRoots: [work],
        defaultCwd: work,
        observe: { enabled: false },
      }),
    );

    const rel1Entry = join(rel1Dir, 'packages', 'executor', 'dist', 'main.js');
    const { proc: keepProc, logs } = startKeepProcess(rel1Entry, [
      'keep',
      '--state',
      stateDir,
      '--config',
      cfgPath,
      '--probation',
      '350ms',
    ]);

    try {
      const hello1 = await host.hello(1).catch((e) => {
        throw new Error(`${(e as Error).message}\n${logs.join('')}`);
      });
      expect(hello1.exec.version).toBe('0.1.0');
      host.send({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 1 });

      const B_HELD = bid('h');
      const B_PLAIN = bid('p');

      const heldReachTok = `aios_${HOST_ID}_${'H'.repeat(43)}`;
      const openHeld = await host.cmd({
        cid: execCid.open(B_HELD, 1, 1),
        n: 1,
        op: 'open',
        bid: B_HELD,
        gen: 1,
        he: 1,
        harness: 'claude',
        namedModel: 'routed',
        reachToken: heldReachTok,
        cwd: work,
        run,
      });
      expect(openHeld.ok, JSON.stringify(openHeld)).toBe(true);
      const esidHeld = (openHeld.value as { esid: string }).esid;

      const plainReachTok = `aios_${HOST_ID}_${'P'.repeat(43)}`;
      const openPlain = await host.cmd({
        cid: execCid.open(B_PLAIN, 1, 1),
        n: 1,
        op: 'open',
        bid: B_PLAIN,
        gen: 1,
        he: 1,
        harness: 'plain',
        reachToken: plainReachTok,
        cwd: work,
        run,
      });
      expect(openPlain.ok, JSON.stringify(openPlain)).toBe(true);

      // Record spawned CLIs + aio-hold daemon PID for orphan assertions later.
      const holdRec = JSON.parse(readFileSync(join(stateDir, 'claude-hold', 'hold.json'), 'utf8')) as { pid: number };
      trackedPids.add(holdRec.pid);
      await until('2 fake claude spawns logged', () => {
        const spawns = readCliLogs(cliLog).filter((e) => e.kind === 'spawn');
        for (const s of spawns) trackedPids.add(s.pid as number);
        return spawns.length >= 2 ? spawns : false;
      });
      const spawnLogs1 = readCliLogs(cliLog).filter((e) => e.kind === 'spawn');
      expect(spawnLogs1.every((s) => s.hasReachSocket && s.hasSessionPass)).toBe(true);

      // Verify exactly 1 settings overlay file was written for B_HELD before turns start.
      const sfDir = join(stateDir, 'session-files');
      const overlayFilesBefore = readdirSync(sfDir);
      expect(overlayFilesBefore).toHaveLength(1);
      const overlayName = overlayFilesBefore[0]!;
      expect(spawnLogs1.some((s) => s.settingsPath === join(sfDir, overlayName))).toBe(true);

      // Start held turn (opens perm-during) and plain turn (opens perm-cut).
      const startHeldRes = await host.cmd({
        cid: execCid.startTurn('turn_held'),
        n: 2,
        op: 'startTurn',
        bid: B_HELD,
        gen: 1,
        he: 1,
        esid: esidHeld,
        namedModel: 'routed',
        turnId: 'turn_held',
        inputs: [hostInput('in_held', 'TWO_APPROVALS')],
      });
      expect(startHeldRes, JSON.stringify(startHeldRes)).toMatchObject({ ok: true, value: { state: 'accepted' } });

      const startPlainRes = await host.cmd({
        cid: execCid.startTurn('turn_plain'),
        n: 2,
        op: 'startTurn',
        bid: B_PLAIN,
        gen: 1,
        he: 1,
        turnId: 'turn_plain',
        inputs: [hostInput('in_plain', 'CUT_WITH_APPROVAL')],
      });
      expect(startPlainRes, JSON.stringify(startPlainRes)).toMatchObject({ ok: true, value: { state: 'accepted' } });

      const reqDuringEv = await host.waitFor(() =>
        host.evs(B_HELD).find((f) => f.e.body.t === 'request.opened' && f.e.body.requestId === 'perm-during'),
      );
      const reqCutEv = await host.waitFor(() =>
        host.evs(B_PLAIN).find((f) => f.e.body.t === 'request.opened' && f.e.body.requestId === 'perm-cut'),
      );
      const heldAckX = reqDuringEv.x;
      const plainAckX = reqCutEv.x;
      host.send({ t: 'ack', a: { [B_HELD]: heldAckX, [B_PLAIN]: plainAckX } });

      const tokFile = sessionTokenPath(stateDir, HOST_ID, B_HELD);
      expect(existsSync(tokFile)).toBe(true);
      const sessPass = readFileSync(tokFile, 'utf8').trim();
      const reachSock = reachSocketPath(stateDir).path;

      const aioBin = join(base, 'aio');
      chmodSync(rel1Entry, 0o755);
      symlinkSync(rel1Entry, aioBin);

      // Launch update to v0.2.0 AND invoke `aio whoami --json` across the reach.sock handover gap concurrently.
      const whoamiPromise = runBin(aioBin, ['whoami', '--json'], {
        cwd: base,
        env: { AIO_SOCKET: reachSock, AIO_SESSION_PASS: sessPass },
      });
      const updPromise = runNodeCli(rel1Entry, [
        'update',
        b2.tarballPath,
        '--sha256',
        b2.sha256,
        '--state',
        stateDir,
        '--wait-probation',
        '--json',
      ]);

      const hello2 = await host.hello(2);
      expect(hello2.exec.version).toBe('0.2.0');

      const h2Held = hello2.bindings.find((b) => b.bid === B_HELD)!;
      expect(h2Held.esid).toBe(esidHeld);
      expect(h2Held.turns).toEqual([{ turnId: 'turn_held', n: 2, state: 'running' }]);
      expect(h2Held.openRequests).toEqual(['perm-during']);

      const h2Plain = hello2.bindings.find((b) => b.bid === B_PLAIN)!;
      expect(h2Plain.turns).toEqual([{ turnId: 'turn_plain', n: 2, state: 'lost' }]);

      host.send({ t: 'resume', acks: { [B_HELD]: heldAckX, [B_PLAIN]: plainAckX }, racks: {}, bindings: { [B_HELD]: 'keep', [B_PLAIN]: 'keep' }, jidKnown: true, syncN: 2 });

      // Held session overlay + session token survived handover, and NO spare unused overlay was created on reattach!
      expect(readdirSync(sfDir)).toEqual([overlayName]);
      expect(existsSync(tokFile)).toBe(true);

      // Update probation completes AND reach-cli `whoami` retried cleanly and exited 0.
      const [upd, whoami] = await Promise.all([updPromise, whoamiPromise]);
      expect(upd.exitCode, upd.stderr + upd.stdout).toBe(0);
      expect(whoami.exitCode, whoami.stderr + whoami.stdout).toBe(0);
      expect(JSON.parse(whoami.stdout)).toMatchObject({ session: 's_handover' });

      // 1) Deliver pre-recorded decision for `perm-during` (answered during handover) + duplicate idempotency check.
      const respDuringCmd = {
        cid: 'cid_resp_during',
        n: 3,
        op: 'respond',
        bid: B_HELD,
        gen: 1,
        he: 1,
        esid: esidHeld,
        requestId: 'perm-during',
        decision: { kind: 'allow_once' },
      };
      expect(await host.cmd(respDuringCmd)).toMatchObject({ ok: true, value: { state: 'applied' } });
      expect(await host.cmd({ ...respDuringCmd, cid: 'cid_resp_during_2', n: 4 })).toMatchObject({ ok: true, value: { state: 'already_resolved' } });

      // 2) Wait for `perm-after` on the same adopted turn & esid, then answer it cleanly.
      await host.waitFor(() =>
        host.evs(B_HELD).find((f) => f.e.body.t === 'request.opened' && f.e.body.requestId === 'perm-after'),
      );
      expect(
        await host.cmd({
          cid: 'cid_resp_after',
          n: 5,
          op: 'respond',
          bid: B_HELD,
          gen: 1,
          he: 1,
          esid: esidHeld,
          requestId: 'perm-after',
          decision: { kind: 'allow_once' },
        }),
      ).toMatchObject({ ok: true, value: { state: 'applied' } });

      const heldDone = await host.waitFor(() =>
        host.evs(B_HELD).find((f) => f.e.body.t === 'turn.completed' && f.e.body.turnId === 'turn_held'),
      );
      expect(heldDone.esid).toBe(esidHeld);
      expect(heldDone.e.body).toMatchObject({ turnId: 'turn_held', status: 'completed' });

      // Check zero duplicate turn.started / request.opened and contiguous `x = 1..N` across both slots!
      const heldEvents = host.evs(B_HELD);
      expect(heldEvents.filter((f) => f.e.body.t === 'turn.started')).toHaveLength(1);
      expect(heldEvents.filter((f) => f.e.body.t === 'turn.completed')).toHaveLength(1);
      expect(
        heldEvents.filter((f) => f.e.body.t === 'request.opened' && f.e.body.requestId === 'perm-during'),
      ).toHaveLength(1);
      expect(
        heldEvents.filter((f) => f.e.body.t === 'request.opened' && f.e.body.requestId === 'perm-after'),
      ).toHaveLength(1);
      const heldXs = [...new Set(heldEvents.map((f) => f.x))].sort((a, b) => a - b);
      expect(heldXs).toEqual(heldXs.map((_, i) => i + 1));

      // Verify fake-claude only spawned twice total (one held, one plain — never respawned B_HELD) and each approval answered once.
      const finalCliLogs = readCliLogs(cliLog);
      expect(finalCliLogs.filter((e) => e.kind === 'spawn')).toHaveLength(2);
      expect(finalCliLogs.filter((e) => e.kind === 'perm_answered').map((e) => e.requestId)).toEqual(['perm-during', 'perm-after']);

      // Non-adopting `plain` binding was honestly settled with runtime_cancelled + ambiguous executor_restarted + durable notice!
      const plainCutDone = await host.waitFor(() =>
        host.evs(B_PLAIN).find((f) => f.e.body.t === 'turn.completed' && f.e.body.turnId === 'turn_plain'),
      );
      expect(plainCutDone.e.body).toMatchObject({
        turnId: 'turn_plain',
        status: 'ambiguous',
        error: { code: 'executor_restarted', retryable: false },
      });
      const plainBodies = host.evs(B_PLAIN).map((f) => f.e.body as SessionEvent['body']);
      expect(plainBodies).toContainEqual({
        t: 'request.resolved',
        requestId: 'perm-cut',
        decision: null,
        by: 'runtime_cancelled',
      });
      const restartNotice = host
        .evs(B_PLAIN)
        .map((f) => f.e)
        .find((e) => e.body.t === 'notice' && e.body.code === 'other' && e.audience === 'status' && e.durability === 'durable');
      expect(restartNotice).toBeDefined();
      expect((restartNotice!.body as BodyOf<'notice'>).message).toContain('executor restart');

      // Closing B_HELD now cleans up the preserved settings overlay file cleanly.
      const closeHeld = await host.cmd({ cid: execCid.close(B_HELD, 1, 1), n: 6, op: 'close', bid: B_HELD, gen: 1, he: 1, reason: 'done' });
      expect(closeHeld.ok, JSON.stringify(closeHeld)).toBe(true);
      await until('settings overlay removed when closed', () => readdirSync(sfDir).length === 0);

      // Reopen a live held session and send SIGTERM to keeper (drain { reason: 'shutdown' }): zero orphaned claude / aio-hold!
      const B_SHUT = bid('s');
      const openShut = await host.cmd({
        cid: execCid.open(B_SHUT, 1, 1),
        n: 1,
        op: 'open',
        bid: B_SHUT,
        gen: 1,
        he: 1,
        harness: 'claude',
        cwd: work,
        run,
      });
      expect(openShut.ok).toBe(true);
      expect(
        await host.cmd({
          cid: execCid.startTurn('turn_shut'),
          n: 2,
          op: 'startTurn',
          bid: B_SHUT,
          gen: 1,
          he: 1,
          turnId: 'turn_shut',
          inputs: [hostInput('in_shut', 'TWO_APPROVALS')],
        }),
      ).toMatchObject({ ok: true });
      await until('3rd fake claude spawn logged', () => {
        const spawns = readCliLogs(cliLog).filter((e) => e.kind === 'spawn');
        for (const s of spawns) trackedPids.add(s.pid as number);
        return spawns.length >= 3 ? spawns : false;
      });

      const keepExit = await stopKeepProcess(keepProc);
      expect(keepExit).toBe(0);
      await until('aio-hold daemon and all held fake-claude workers exit on shutdown', () => {
        const alive = [...trackedPids].filter((pid) => pidAlive(pid));
        if (alive.length === 0) return true;
        return false;
      }).catch((err) => {
        const alive = [...trackedPids].filter((pid) => pidAlive(pid));
        throw new Error(`${(err as Error).message}; alive=${JSON.stringify(alive)}; holdPid=${holdRec.pid}\nLOGS:\n${logs.join('')}`);
      });
      trackedPids.clear();
      // Satisfy unused variable lint for logs helper (handy if failing)
      expect(logs.length).toBeGreaterThanOrEqual(0);
    } finally {
      await stopKeepProcess(keepProc);
    }
  }, 60_000);
});
