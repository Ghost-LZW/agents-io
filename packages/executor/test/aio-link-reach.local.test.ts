import { chmodSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { delimiter, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FrameDecoder,
  PROTOCOL_VERSION,
  AIO_SKILL_NAME,
  discoverRunningExecutors,
  encodeFrame,
  reachSocketPathFor,
  registerRunningExecutor,
  type CallerWhoamiAnswer,
} from '@agents-io/protocol';
import { ensureKeeperAioLink, inspectAioOnPath } from '../src/aio-link.js';
import { aioLauncher, main as execMain } from '../src/main.js';
import { tmp } from './helpers.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function mkDir(prefix = 'aio-link-reach-'): string {
  const d = tmp(prefix);
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

async function capture(f: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const o = vi.spyOn(process.stdout, 'write').mockImplementation((s) => ((out += String(s)), true));
  const e = vi.spyOn(process.stderr, 'write').mockImplementation((s) => ((err += String(s)), true));
  try {
    return { code: await f(), out, err };
  } finally {
    o.mockRestore();
    e.mockRestore();
  }
}

function makeFakeSlot(slotsDir: string): string {
  const entry = join(slotsDir, 'a', 'packages', 'executor', 'dist', 'main.js');
  mkdirSync(join(slotsDir, 'a', 'packages', 'executor', 'dist'), { recursive: true });
  writeFileSync(
    join(slotsDir, 'a', 'packages', 'executor', 'package.json'),
    JSON.stringify({ name: '@agents-io/executor', version: '0.1.0' }) + '\n',
  );
  writeFileSync(entry, '#!/usr/bin/env node\n');
  chmodSync(entry, 0o755);
  writeFileSync(
    join(slotsDir, 'a', 'slot.json'),
    JSON.stringify({
      version: '0.1.0',
      schemaVersion: 1,
      minReaderVersion: 1,
      source: 'test',
      stagedAt: Date.now(),
      entry: 'packages/executor/dist/main.js',
    }) + '\n',
  );
  symlinkSync('a', join(slotsDir, 'current'));
  return join(slotsDir, 'current', 'packages', 'executor', 'dist', 'main.js');
}

function makeFakeDaemonCli(rootDir: string): string {
  const cli = join(rootDir, 'packages', 'daemon', 'dist', 'cli.js');
  mkdirSync(join(rootDir, 'packages', 'daemon', 'dist'), { recursive: true });
  writeFileSync(
    join(rootDir, 'packages', 'daemon', 'package.json'),
    JSON.stringify({ name: '@agents-io/daemon', version: '0.1.0' }) + '\n',
  );
  writeFileSync(cli, '#!/usr/bin/env node\n');
  chmodSync(cli, 0o755);
  return cli;
}

async function startStubReachSocket(sockPath: string, whoami: CallerWhoamiAnswer): Promise<Server> {
  mkdirSync(join(sockPath, '..'), { recursive: true, mode: 0o700 });
  const srv = createServer((conn) => {
    const dec = new FrameDecoder();
    conn.on('data', (chunk) => {
      for (const raw of dec.push(chunk)) {
        if (!raw || typeof raw !== 'object') continue;
        const { id, type } = raw as { id?: string; type?: string };
        if (typeof id !== 'string') continue;
        if (type === 'session.hello' || type === 'caller.whoami') {
          conn.write(encodeFrame({ v: PROTOCOL_VERSION, type: 'result', id, ok: true, value: whoami }));
        } else if (type === 'agents.list') {
          conn.write(encodeFrame({ v: PROTOCOL_VERSION, type: 'result', id, ok: true, value: { agents: [] } }));
        } else {
          conn.write(
            encodeFrame({
              v: PROTOCOL_VERSION,
              type: 'result',
              id,
              ok: false,
              error: { code: 'unsupported', message: `unsupported ${String(type)}` },
            }),
          );
        }
      }
    });
  });
  await new Promise<void>((ok, fail) => {
    srv.once('error', fail);
    srv.listen(sockPath, () => {
      srv.off('error', fail);
      ok();
    });
  });
  cleanups.push(() => new Promise<void>((ok) => srv.close(() => ok())));
  return srv;
}

describe('keeper --link PATH handling and aio exec status --json aio field', () => {
  it('creates aio symlink when absent, updates existing executor link, never overwrites daemon link or non-agents-io files', () => {
    const base = mkDir('aio-link-cases-');
    const home = join(base, 'home');
    const xdgState = join(base, 'xdg-state');
    const binDir = join(base, 'bin');
    const stateDir = join(base, 'exec-state');
    const slotsDir = join(base, 'separate-slots');
    mkdirSync(home, { recursive: true });
    mkdirSync(xdgState, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const expectedTarget = makeFakeSlot(slotsDir);
    // `node` on the agents' PATH: still a launcher on the executor's runtime (any caller's PATH may lack node).
    const nodeDir = join(base, 'node-bin');
    mkdirSync(nodeDir, { recursive: true });
    writeFileSync(join(nodeDir, 'node'), '#!/bin/sh\n');
    chmodSync(join(nodeDir, 'node'), 0o755);

    const env = { HOME: home, XDG_STATE_HOME: xdgState, AIO_EXEC_BIN_DIR: binDir, PATH: `${binDir}${delimiter}${nodeDir}` };

    // 1. No aio on PATH -> creates a launcher of <slotsDir>/current/packages/executor/dist/main.js.
    const rCreate = ensureKeeperAioLink({ slotsDir, stateDir, env });
    expect(rCreate.action).toBe('created');
    expect(rCreate.form).toBe('launcher');
    expect(rCreate.message).toContain('no aio found on PATH');
    expect(rCreate.message).toContain(join(binDir, 'aio'));
    expect(lstatSync(join(binDir, 'aio')).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(binDir, 'aio'), 'utf8')).toContain(expectedTarget);

    // 2. Idempotent on second run.
    const rSame = ensureKeeperAioLink({ slotsDir, stateDir, env });
    expect(rSame.action).toBe('unchanged');
    expect(rSame.message).toContain('already runs');

    // 3. Replaces an older / dangling agents-io executor symlink.
    rmSync(join(binDir, 'aio'));
    symlinkSync(join(base, 'old-slots', 'current', 'packages', 'executor', 'dist', 'main.js'), join(binDir, 'aio'));
    const rUpdate = ensureKeeperAioLink({ slotsDir, stateDir, env });
    expect(rUpdate.action).toBe('updated');
    expect(rUpdate.message).toContain('dangling');
    expect(readFileSync(join(binDir, 'aio'), 'utf8')).toContain(expectedTarget);

    // 4. Never overwrites a regular file (even if executable).
    rmSync(join(binDir, 'aio'));
    const userScript = '#!/bin/sh\necho custom-aio\n';
    writeFileSync(join(binDir, 'aio'), userScript);
    chmodSync(join(binDir, 'aio'), 0o755);
    const rFile = ensureKeeperAioLink({ slotsDir, stateDir, env });
    expect(rFile.action).toBe('kept_existing');
    expect(rFile.message).toContain('left untouched');
    expect(lstatSync(join(binDir, 'aio')).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(binDir, 'aio'), 'utf8')).toBe(userScript);

    // 5. Never overwrites a non-agents-io symlink.
    rmSync(join(binDir, 'aio'));
    const otherTool = join(base, 'other-tool');
    writeFileSync(otherTool, '#!/bin/sh\n');
    chmodSync(otherTool, 0o755);
    symlinkSync(otherTool, join(binDir, 'aio'));
    const rOtherLink = ensureKeeperAioLink({ slotsDir, stateDir, env });
    expect(rOtherLink.action).toBe('kept_existing');
    expect(rOtherLink.message).toContain('non-agents-io link');
    expect(readlinkSync(join(binDir, 'aio'))).toBe(otherTool);

    // 6. Never overwrites a daemon CLI symlink at binDir/aio; says clearly what it found and did.
    rmSync(join(binDir, 'aio'));
    const daemonCli = makeFakeDaemonCli(join(base, 'daemon-checkout'));
    symlinkSync(daemonCli, join(binDir, 'aio'));
    const rDaemonAtBin = ensureKeeperAioLink({ slotsDir, stateDir, env });
    expect(rDaemonAtBin.action).toBe('kept_existing');
    expect(rDaemonAtBin.message).toContain('daemon link');
    expect(rDaemonAtBin.message).toContain('left untouched');
    expect(readlinkSync(join(binDir, 'aio'))).toBe(daemonCli);

    // 7. When binDir/aio is absent and a daemon aio already exists elsewhere on PATH, does not shadow it.
    rmSync(join(binDir, 'aio'));
    const otherPathDir = join(base, 'usr-local-bin');
    mkdirSync(otherPathDir, { recursive: true });
    symlinkSync(daemonCli, join(otherPathDir, 'aio'));
    const rDaemonOnPath = ensureKeeperAioLink({
      slotsDir,
      stateDir,
      env: { ...env, PATH: `${otherPathDir}${delimiter}${binDir}${delimiter}${nodeDir}` },
    });
    expect(rDaemonOnPath.action).toBe('kept_existing');
    expect(rDaemonOnPath.message).toContain(join(otherPathDir, 'aio'));
    expect(rDaemonOnPath.message).toContain('daemon');
    expect(() => lstatSync(join(binDir, 'aio'))).toThrow();
  });

  it('inspectAioOnPath accurately reports executor reachability, daemon CLI mismatch, and two-executor ambiguity', async () => {
    const base = mkDir('aio-inspect-');
    const home = join(base, 'home');
    const xdgState = join(base, 'xdg-state');
    const binDir = join(base, 'bin');
    const state1 = join(base, 'state-1');
    const slots1 = join(base, 'slots-1');
    const state2 = join(base, 'state-2');
    const slots2 = join(base, 'slots-2');
    mkdirSync(home, { recursive: true });
    mkdirSync(xdgState, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(state1, { recursive: true });
    mkdirSync(state2, { recursive: true });

    const target1 = makeFakeSlot(slots1);
    const sock1 = reachSocketPathFor(state1);
    const sock2 = reachSocketPathFor(state2);
    await startStubReachSocket(sock1, { session: 's:1', agent: 'a', machine: 'box', scope: 'session', isolated: false });
    await startStubReachSocket(sock2, { session: 's:2', agent: 'a', machine: 'box', scope: 'session', isolated: false });

    const env = { HOME: home, XDG_STATE_HOME: xdgState, AIO_EXEC_BIN_DIR: binDir, PATH: binDir };
    const reg1 = registerRunningExecutor({ stateDir: state1, slotsDir: slots1, reachSocket: sock1 }, env);
    cleanups.push(() => reg1.unregister());

    // Executor symlink on PATH + single registered executor -> reachesExecutor: true.
    symlinkSync(target1, join(binDir, 'aio'));
    expect(inspectAioOnPath({ stateDir: state1, env })).toMatchObject({
      path: join(binDir, 'aio'),
      kind: 'executor',
      reachesExecutor: true,
    });

    // Register a second live executor -> reachesExecutor: false (ambiguous).
    const reg2 = registerRunningExecutor({ stateDir: state2, slotsDir: slots2, reachSocket: sock2 }, env);
    cleanups.push(() => reg2.unregister());
    const amb = inspectAioOnPath({ stateDir: state1, env });
    expect(amb.reachesExecutor).toBe(false);
    expect(amb.reason).toContain('multiple executors');

    // Daemon CLI on PATH -> kind: 'daemon', reachesExecutor: false.
    rmSync(join(binDir, 'aio'));
    const daemonCli = makeFakeDaemonCli(join(base, 'daemon-src'));
    symlinkSync(daemonCli, join(binDir, 'aio'));
    reg2.unregister();
    const daemonStatus = inspectAioOnPath({ stateDir: state1, env });
    expect(daemonStatus).toMatchObject({
      path: join(binDir, 'aio'),
      kind: 'daemon',
      reachesExecutor: false,
    });
  });
});

describe('running-executor discovery for reach CLI, aio skill, and ambiguity handling', () => {
  it('routes reach commands and aio skill to a single registered executor, respects AIO_SOCKET and --state, and fails clearly with two executors', async () => {
    const base = mkDir('aio-discover-');
    const home = join(base, 'home');
    const xdgState = join(base, 'xdg-state');
    const xdgConfig = join(base, 'xdg-config');
    const state1 = join(base, 'custom-state-1');
    const slots1 = join(base, 'external-slots-1');
    const state2 = join(base, 'custom-state-2');
    const slots2 = join(base, 'external-slots-2');
    const claudeDir1 = join(base, 'claude-1');
    mkdirSync(home, { recursive: true });
    mkdirSync(xdgState, { recursive: true });
    mkdirSync(xdgConfig, { recursive: true });
    mkdirSync(state1, { recursive: true });
    mkdirSync(state2, { recursive: true });
    mkdirSync(claudeDir1, { recursive: true });

    const cfg1 = join(base, 'cfg-1.json');
    writeFileSync(
      cfg1,
      JSON.stringify({ hosts: {}, harnesses: { work: { use: 'claude-code', configDir: claudeDir1 } } }),
    );
    const cfg2 = join(base, 'cfg-2.json');
    writeFileSync(cfg2, JSON.stringify({ hosts: {}, harnesses: {} }));

    const sock1 = reachSocketPathFor(state1);
    const sock2 = reachSocketPathFor(state2);
    await startStubReachSocket(sock1, { session: 's:exec1', agent: 'a', machine: 'box-1', scope: 'session', isolated: false });
    await startStubReachSocket(sock2, { session: 's:exec2', agent: 'a', machine: 'box-2', scope: 'session', isolated: false });

    const baseEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: home,
      XDG_STATE_HOME: xdgState,
      XDG_CONFIG_HOME: xdgConfig,
      AIO_SESSION_PASS: 'aios_test_token',
    };

    // Stale dead-PID registration must be ignored and pruned.
    registerRunningExecutor({ pid: 999_999, stateDir: join(base, 'dead-state'), reachSocket: join(base, 'dead.sock') }, baseEnv);
    expect(discoverRunningExecutors(baseEnv).kind).toBe('none');

    // Register executor 1 (slots outside state).
    const reg1 = registerRunningExecutor(
      { stateDir: state1, slotsDir: slots1, configPath: cfg1, reachSocket: sock1 },
      baseEnv,
    );
    cleanups.push(() => reg1.unregister());

    // Reach commands (`whoami`, `agents`) find executor 1 automatically with no AIO_SOCKET or --state.
    const w1 = await capture(() => aioLauncher(['whoami', '--json'], baseEnv));
    expect(w1.code, w1.err).toBe(0);
    expect(JSON.parse(w1.out)).toMatchObject({ session: 's:exec1', machine: 'box-1' });

    const a1 = await capture(() => aioLauncher(['agents', '--json'], baseEnv));
    expect(a1.code, a1.err).toBe(0);
    expect(JSON.parse(a1.out)).toEqual({ agents: [] });

    // `aio skill status --json` uses executor 1's configPath and discovers claudeDir1!
    const sk1 = await capture(() => aioLauncher(['skill', 'status', '--json'], baseEnv));
    expect(sk1.code, sk1.err).toBe(0);
    const sk1Targets = (JSON.parse(sk1.out) as { targets: Array<{ path: string }> }).targets.map((t) => t.path);
    expect(sk1Targets).toContain(resolve(claudeDir1, 'skills', AIO_SKILL_NAME, 'SKILL.md'));

    // Register executor 2 -> now 2 live executors exist.
    const reg2 = registerRunningExecutor(
      { stateDir: state2, slotsDir: slots2, configPath: cfg2, reachSocket: sock2 },
      baseEnv,
    );
    cleanups.push(() => reg2.unregister());

    // Without overrides, reach, skill, and exec status all fail clearly rather than guessing.
    const wAmb = await capture(() => aioLauncher(['whoami', '--json'], baseEnv));
    expect(wAmb.code).toBe(69);
    expect(JSON.parse(wAmb.out)).toMatchObject({ ok: false, error: { code: 'ambiguous_executor' } });
    expect(wAmb.err).toContain(state1);
    expect(wAmb.err).toContain(state2);

    const skAmb = await capture(() => aioLauncher(['skill', 'status', '--json'], baseEnv));
    expect(skAmb.code).toBe(1);
    expect(JSON.parse(skAmb.out)).toMatchObject({ ok: false, error: { code: 'ambiguous_executor' } });

    const stAmb = await capture(() => execMain(['status', '--json'], baseEnv));
    expect(stAmb.code).toBe(69);
    expect(JSON.parse(stAmb.out)).toMatchObject({ ok: false, code: 'ambiguous_executor' });

    // Explicit `AIO_SOCKET` wins over ambiguity.
    const wBySock = await capture(() => aioLauncher(['whoami', '--json'], { ...baseEnv, AIO_SOCKET: sock2 }));
    expect(wBySock.code, wBySock.err).toBe(0);
    expect(JSON.parse(wBySock.out)).toMatchObject({ session: 's:exec2', machine: 'box-2' });

    // Explicit `--state` wins over ambiguity for both reach and skill.
    const wByState = await capture(() => aioLauncher(['whoami', '--state', state2, '--json'], baseEnv));
    expect(wByState.code, wByState.err).toBe(0);
    expect(JSON.parse(wByState.out)).toMatchObject({ session: 's:exec2', machine: 'box-2' });

    const skByState = await capture(() => aioLauncher(['skill', 'status', '--state', state1, '--json'], baseEnv));
    expect(skByState.code, skByState.err).toBe(0);
    expect((JSON.parse(skByState.out) as { targets: Array<{ path: string }> }).targets.map((t) => t.path)).toContain(
      resolve(claudeDir1, 'skills', AIO_SKILL_NAME, 'SKILL.md'),
    );
  });
});
