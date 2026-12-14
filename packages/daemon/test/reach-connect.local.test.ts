import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, CommandError, DaemonUnavailable, LocalClient } from '@agents-io/kernel';
import {
  FrameDecoder,
  PROTOCOL_VERSION,
  encodeFrame,
  reachSocketPathFor,
  registerRunningExecutor,
  type CallerWhoamiAnswer,
} from '@agents-io/protocol';
import { connectReach, exitCodeFor, main, parseCli } from '../src/cli.js';
import { cli } from './cli-helpers.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function makeTmpDir(prefix = 'aio-reach-connect-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

type ServerHandler = (
  type: string,
  body: Record<string, unknown>,
  connState: { mode?: 'token' | 'witness' | 'owner'; nonce?: string },
) => { ok: true; value?: unknown } | { ok: false; code: string; message: string; retryable?: boolean; detail?: Record<string, unknown> };

async function startStubSocket(sockPath: string, handler: ServerHandler) {
  mkdirSync(join(sockPath, '..'), { recursive: true });
  const seen: Array<{ type: string; body: Record<string, unknown> }> = [];
  const server: Server = createServer((conn) => {
    const dec = new FrameDecoder();
    const connState: { mode?: 'token' | 'witness' | 'owner'; nonce?: string } = {};
    conn.on('data', (chunk) => {
      for (const raw of dec.push(chunk)) {
        if (!raw || typeof raw !== 'object') continue;
        const { v: _v, id, type, ...body } = raw as Record<string, unknown>;
        if (typeof id !== 'string' || typeof type !== 'string') continue;
        seen.push({ type, body });
        const ans = handler(type, body, connState);
        if (ans.ok) {
          conn.write(encodeFrame({ v: PROTOCOL_VERSION, type: 'result', id, ok: true, ...(ans.value !== undefined ? { value: ans.value } : {}) }));
        } else {
          conn.write(
            encodeFrame({
              v: PROTOCOL_VERSION,
              type: 'result',
              id,
              ok: false,
              error: {
                code: ans.code,
                message: ans.message,
                retryable: ans.retryable ?? false,
                ...(ans.detail ? { detail: ans.detail } : {}),
              },
            }),
          );
        }
      }
    });
  });
  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(sockPath, () => {
      server.off('error', fail);
      ok();
    });
  });
  cleanups.push(() => new Promise<void>((ok) => server.close(() => ok())));
  return { seen, server };
}

function witnessWhoami(over: Partial<CallerWhoamiAnswer> = {}): CallerWhoamiAnswer {
  return {
    session: 'observe:m_test/sess-1',
    agent: 'observe',
    machine: 'local',
    scope: 'session',
    isolated: false,
    via: 'process',
    harness: 'terminal-stub',
    ...over,
  };
}

function ownerWhoami(): CallerWhoamiAnswer {
  return { session: null, agent: null, machine: 'local', scope: 'owner', isolated: false };
}

describe('daemon connectReach routing, LocalClient.connectWithProof, and reach exit codes', () => {
  it('LocalClient.connectWithProof performs challenge/prove wire handshake, sets session-scoped mode, and closes socket on error #RF-18 #RF-19', async () => {
    const dir = makeTmpDir();
    const sock = join(dir, 'reach.sock');
    const nonce = 'aioc_0123456789abcdef0123456789abcdef';
    const { seen } = await startStubSocket(sock, (type, body, st) => {
      if (type === 'session.challenge') {
        st.nonce = nonce;
        return { ok: true, value: { nonce, ttlMs: 10_000 } };
      }
      if (type === 'session.prove') {
        expect(body.nonce).toBe(nonce);
        expect(typeof body.pid).toBe('number');
        expect((body.pid as number) > 0).toBe(true);
        st.mode = 'witness';
        return { ok: true, value: witnessWhoami() };
      }
      if (type === 'caller.whoami') return { ok: true, value: witnessWhoami() };
      return { ok: false, code: 'unsupported', message: `unknown ${type}` };
    });

    const { client, whoami } = await LocalClient.connectWithProof(sock, { retryTimeoutMs: 500 });
    try {
      expect(client.isSessionTokenMode).toBe(true);
      expect(whoami).toMatchObject({ session: 'observe:m_test/sess-1', via: 'process', harness: 'terminal-stub' });
      expect(seen.map((s) => s.type)).toEqual(['session.challenge', 'session.prove']);
    } finally {
      client.close();
    }

    // Error propagation preserves code, detail, retryable and closes socket cleanly
    const errSock = join(dir, 'err.sock');
    let serverClosedConn = false;
    const errServer: Server = createServer((conn) => {
      conn.once('close', () => {
        serverClosedConn = true;
      });
      const dec = new FrameDecoder();
      conn.on('data', (chunk) => {
        for (const raw of dec.push(chunk)) {
          const { id, type } = raw as { id: string; type: string };
          if (type === 'session.challenge') {
            conn.write(encodeFrame({ v: PROTOCOL_VERSION, type: 'result', id, ok: true, value: { nonce, ttlMs: 10_000 } }));
          } else if (type === 'session.prove') {
            conn.write(
              encodeFrame({
                v: PROTOCOL_VERSION,
                type: 'result',
                id,
                ok: false,
                error: { code: 'unbound', message: 'starting', retryable: true, detail: { reason: 'starting' } },
              }),
            );
          }
        }
      });
    });
    await new Promise<void>((ok) => errServer.listen(errSock, () => ok()));
    cleanups.push(() => new Promise<void>((ok) => errServer.close(() => ok())));

    const caught = await LocalClient.connectWithProof(errSock, { retryTimeoutMs: 0 }).catch((e) => e);
    expect(caught).toBeInstanceOf(CommandError);
    expect(caught).toMatchObject({ code: 'unbound', retryable: true, detail: { reason: 'starting' } });
    await new Promise((r) => setTimeout(r, 30));
    expect(serverClosedConn).toBe(true);

    // P1-3: non-CommandError from proveByChild (invalid challenge nonce) is wrapped as CommandError('unproven') (exit 77)
    const badNonceSock = join(dir, 'bad-nonce.sock');
    await startStubSocket(badNonceSock, (type) => {
      if (type === 'session.challenge') return { ok: true, value: { nonce: 'bad-nonce', ttlMs: 10_000 } };
      return { ok: false, code: 'unsupported', message: 'unexpected' };
    });
    const badNonceErr = await LocalClient.connectWithProof(badNonceSock, { retryTimeoutMs: 0 }).catch((e) => e);
    expect(badNonceErr).toBeInstanceOf(CommandError);
    expect(badNonceErr).toMatchObject({ code: 'unproven', retryable: false });
    expect(exitCodeFor(badNonceErr)).toBe(77);

    // P2-6: transient handover RPC error (host_unreachable) retries within retryTimeoutMs and succeeds
    const retryRpcSock = join(dir, 'retry-rpc.sock');
    let challengeAttempts = 0;
    await startStubSocket(retryRpcSock, (type) => {
      if (type === 'session.challenge') {
        challengeAttempts += 1;
        if (challengeAttempts === 1) {
          return { ok: false, code: 'host_unreachable', message: 'host reconnecting', retryable: true };
        }
        return { ok: true, value: { nonce, ttlMs: 10_000 } };
      }
      if (type === 'session.prove') return { ok: true, value: witnessWhoami() };
      return { ok: false, code: 'unsupported', message: 'unexpected' };
    });
    const retriedRpc = await LocalClient.connectWithProof(retryRpcSock, { retryTimeoutMs: 1_000 });
    try {
      expect(challengeAttempts).toBe(2);
      expect(retriedRpc.whoami).toMatchObject({ via: 'process' });
    } finally {
      retriedRpc.client.close();
    }
  });

  it('connectReach routes explicit --socket/$AIO_SOCKET and session tokens without proof', async () => {
    const dir = makeTmpDir();
    const overrideSock = join(dir, 'override.sock');
    const cfgPath = join(dir, 'aio.config.json');
    const daemonSock = join(dir, 'run', 'aio.sock');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir: dir,
        socketPath: daemonSock,
        executors: { local: true },
      }),
    );

    const { seen: overrideSeen } = await startStubSocket(overrideSock, (type) => {
      if (type === 'caller.whoami') return { ok: true, value: ownerWhoami() };
      return { ok: false, code: 'unsupported', message: 'no' };
    });

    // 1. Explicit --socket without pass -> direct connect (no challenge/prove)
    const c1 = await connectReach(parseCli(['whoami', '--config', cfgPath, '--socket', overrideSock]), { retryTimeoutMs: 0 });
    try {
      expect(c1.isSessionTokenMode).toBe(false);
      expect(await c1.whoami()).toMatchObject({ scope: 'owner' });
      expect(overrideSeen.map((s) => s.type)).toEqual(['caller.whoami']);
    } finally {
      c1.close();
    }

    // 2. AIO_SOCKET in env without pass -> direct connect (never redirected), and ignores process.env.AIO_SESSION_PASS (P1-4)
    const prevPass = process.env.AIO_SESSION_PASS;
    process.env.AIO_SESSION_PASS = 'aios_h_leaked_from_parent_env';
    try {
      const c2 = await connectReach(parseCli(['whoami', '--config', cfgPath]), {
        env: { PATH: process.env.PATH, AIO_SOCKET: overrideSock },
        retryTimeoutMs: 0,
      });
      try {
        expect(c2.isSessionTokenMode).toBe(false);
        expect(await c2.whoami()).toMatchObject({ scope: 'owner' });
      } finally {
        c2.close();
      }
    } finally {
      if (prevPass === undefined) delete process.env.AIO_SESSION_PASS;
      else process.env.AIO_SESSION_PASS = prevPass;
    }

    // 3. Session pass in env -> session.hello token path, no proof
    const passSock = join(dir, 'pass.sock');
    const { seen: passSeen } = await startStubSocket(passSock, (type, body) => {
      if (type === 'session.hello') {
        expect(body.token).toBe('aios_h_tok');
        return { ok: true, value: { session: 's:hosted', agent: 'a', machine: 'box', scope: 'session', isolated: false } };
      }
      return { ok: false, code: 'unsupported', message: 'no' };
    });
    const c3 = await connectReach(parseCli(['whoami', '--config', cfgPath, '--socket', passSock]), {
      env: { ...process.env, AIO_SESSION_PASS: 'aios_h_tok' },
      retryTimeoutMs: 0,
    });
    try {
      expect(c3.isSessionTokenMode).toBe(true);
      expect(passSeen.map((s) => s.type)).toEqual(['session.hello']);
    } finally {
      c3.close();
    }
  });

  it('connectReach with executors.local retries handover, falls back ONLY on DaemonUnavailable/unmapped/unsupported, and fails closed on proof refusals #RF-18', async () => {
    const dir = makeTmpDir();
    const cfgPath = join(dir, 'aio.config.json');
    const daemonSock = join(dir, 'run', 'aio.sock');
    const localReachSock = reachSocketPathFor(join(dir, 'local-exec', 'state'));
    writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir: dir,
        socketPath: daemonSock,
        executors: { local: true },
      }),
    );

    const { seen: ownerSeen } = await startStubSocket(daemonSock, (type) => {
      if (type === 'caller.whoami') return { ok: true, value: ownerWhoami() };
      return { ok: false, code: 'unsupported', message: 'no' };
    });

    // 1. DaemonUnavailable fallback when local-exec reach.sock does not exist
    const fallbackUnavail = await connectReach(parseCli(['whoami', '--config', cfgPath]), { retryTimeoutMs: 0 });
    try {
      expect(fallbackUnavail.isSessionTokenMode).toBe(false);
      expect(await fallbackUnavail.whoami()).toMatchObject({ scope: 'owner' });
    } finally {
      fallbackUnavail.close();
    }
    expect(ownerSeen.length).toBe(1);

    // 2. Handover retry: socket appears after 120ms and succeeds without falling back to owner
    const nonce = 'aioc_fedcba9876543210fedcba9876543210';
    let nextProveResult: { ok: true; value: unknown } | { ok: false; code: string; message: string; retryable?: boolean } = {
      ok: true,
      value: witnessWhoami(),
    };
    let nextChallengeResult: { ok: true; value: unknown } | { ok: false; code: string; message: string; retryable?: boolean } | undefined;
    let onChallenge: (() => void) | undefined;

    setTimeout(() => {
      void startStubSocket(localReachSock, (type) => {
        if (type === 'session.challenge') {
          onChallenge?.();
          return nextChallengeResult ?? { ok: true, value: { nonce, ttlMs: 10_000 } };
        }
        if (type === 'session.prove') return nextProveResult;
        if (type === 'caller.whoami') return { ok: true, value: witnessWhoami() };
        return { ok: false, code: 'unsupported', message: 'no' };
      });
    }, 120);

    const retried = await connectReach(parseCli(['whoami', '--config', cfgPath]), { retryTimeoutMs: 1500 });
    try {
      expect(retried.isSessionTokenMode).toBe(true);
      expect(await retried.whoami()).toMatchObject({ via: 'process' });
    } finally {
      retried.close();
    }
    expect(ownerSeen.length).toBe(1); // Did NOT fall back to owner!

    // 3. unmapped & unsupported fall back to owner
    nextProveResult = { ok: false, code: 'unmapped', message: 'plain shell', retryable: false };
    const fallbackUnmapped = await connectReach(parseCli(['whoami', '--config', cfgPath]), { retryTimeoutMs: 0 });
    try {
      expect(fallbackUnmapped.isSessionTokenMode).toBe(false);
      expect(await fallbackUnmapped.whoami()).toMatchObject({ scope: 'owner' });
    } finally {
      fallbackUnmapped.close();
    }

    nextChallengeResult = { ok: false, code: 'unsupported', message: 'terminal agent observation is disabled on this executor', retryable: false };
    const fallbackUnsup = await connectReach(parseCli(['whoami', '--config', cfgPath]), { retryTimeoutMs: 0 });
    try {
      expect(fallbackUnsup.isSessionTokenMode).toBe(false);
      expect(await fallbackUnsup.whoami()).toMatchObject({ scope: 'owner' });
    } finally {
      fallbackUnsup.close();
    }

    // P1-2: older-host `unsupported` (lacking agent.rpc.as) FAILS CLOSED (exit 69), never falls back to owner!
    nextChallengeResult = { ok: false, code: 'unsupported', message: 'the host does not support witnessed agent RPC (agent.rpc.as)', retryable: false };
    const olderHostErr = await connectReach(parseCli(['whoami', '--config', cfgPath]), { retryTimeoutMs: 0 }).catch((e) => e);
    expect(olderHostErr).toBeInstanceOf(CommandError);
    expect((olderHostErr as CommandError).code).toBe('unsupported');
    expect(exitCodeFor(olderHostErr)).toBe(69);

    // P1-2: local: { observe: false } skips probing localReachSock outright and goes straight to owner
    const obsOffCfg = join(dir, 'obs-off.config.json');
    writeFileSync(obsOffCfg, JSON.stringify({ dataDir: dir, socketPath: daemonSock, executors: { local: { observe: false } } }));
    let probedAfterObsOff = false;
    onChallenge = () => {
      probedAfterObsOff = true;
    };
    nextChallengeResult = { ok: false, code: 'hosted', message: 'should not be probed', retryable: false };
    const obsOffClient = await connectReach(parseCli(['whoami', '--config', obsOffCfg]), { retryTimeoutMs: 0 });
    try {
      expect(obsOffClient.isSessionTokenMode).toBe(false);
      expect(await obsOffClient.whoami()).toMatchObject({ scope: 'owner' });
      expect(probedAfterObsOff).toBe(false);
    } finally {
      obsOffClient.close();
      onChallenge = undefined;
    }
    nextChallengeResult = undefined;

    // 4. Fail-closed errors NEVER fall back to owner even when daemon socket is live!
    const failClosedCases: Array<{
      stage: 'challenge' | 'prove';
      code: string;
      retryable: boolean;
      expectedExit: number;
    }> = [
      { stage: 'prove', code: 'hosted', retryable: false, expectedExit: 77 },
      { stage: 'prove', code: 'unbound', retryable: true, expectedExit: 75 },
      { stage: 'prove', code: 'unbound', retryable: false, expectedExit: 65 },
      { stage: 'prove', code: 'unproven', retryable: false, expectedExit: 77 },
      { stage: 'challenge', code: 'ambiguous_host', retryable: false, expectedExit: 69 },
      { stage: 'challenge', code: 'rate_limited', retryable: true, expectedExit: 75 },
    ];
    for (const tc of failClosedCases) {
      if (tc.stage === 'challenge') {
        nextChallengeResult = { ok: false, code: tc.code, message: `err ${tc.code}`, retryable: tc.retryable };
      } else {
        nextChallengeResult = undefined;
        nextProveResult = { ok: false, code: tc.code, message: `err ${tc.code}`, retryable: tc.retryable };
      }
      const err = await connectReach(parseCli(['whoami', '--config', cfgPath]), { retryTimeoutMs: 0 }).catch((e) => e);
      expect(err, `fail-closed ${tc.code}`).toBeInstanceOf(CommandError);
      expect((err as CommandError).code).toBe(tc.code);
      expect(exitCodeFor(err)).toBe(tc.expectedExit);
    }
  });

  it('connectReach routes standalone executor when no local daemon socket exists, and prefers daemon owner when local daemon lacks executors.local', async () => {
    const dir = makeTmpDir();
    const cfgPath = join(dir, 'aio.config.json');
    const daemonSock = join(dir, 'run', 'aio.sock');
    const execState = join(dir, 'exec-state');
    const execReachSock = reachSocketPathFor(execState);
    writeFileSync(cfgPath, JSON.stringify({ dataDir: dir, socketPath: daemonSock }));

    // 1. Neither daemon nor standalone executor running -> DaemonUnavailable quickly (not 3.5s stall)
    const t0 = Date.now();
    const errMissing = await connectReach(parseCli(['whoami', '--config', cfgPath]), {
      execStateDir: execState,
      env: { ...process.env, AIO_EXEC_STATE: execState },
    }).catch((e) => e);
    expect(errMissing).toBeInstanceOf(DaemonUnavailable);
    // Note: connectOwner still uses default retryTimeoutMs if not overridden, so verify with explicit retryTimeoutMs: 0 too.
    expect(Date.now() - t0).toBeLessThan(6_000);

    // 2. Standalone executor running (no daemon socket) -> connects with proof
    const nonce = 'aioc_11112222333344445555666677778888';
    let proveErr: { code: string; message: string; retryable?: boolean } | undefined;
    await startStubSocket(execReachSock, (type) => {
      if (type === 'session.challenge') return { ok: true, value: { nonce, ttlMs: 10_000 } };
      if (type === 'session.prove') {
        if (proveErr) return { ok: false, ...proveErr };
        return { ok: true, value: witnessWhoami({ machine: 'remote-box' }) };
      }
      if (type === 'caller.whoami') return { ok: true, value: witnessWhoami({ machine: 'remote-box' }) };
      return { ok: false, code: 'unsupported', message: 'no' };
    });

    const remoteClient = await connectReach(parseCli(['whoami', '--config', cfgPath]), { execStateDir: execState });
    try {
      expect(remoteClient.isSessionTokenMode).toBe(true);
      expect(await remoteClient.whoami()).toMatchObject({ machine: 'remote-box', via: 'process' });
    } finally {
      remoteClient.close();
    }

    // 3. unmapped on standalone executor maps to unauthorized (exit 77)
    proveErr = { code: 'unmapped', message: 'not in observed agent', retryable: false };
    const errUnmapped = await connectReach(parseCli(['whoami', '--config', cfgPath]), { execStateDir: execState }).catch((e) => e);
    expect(errUnmapped).toBeInstanceOf(CommandError);
    expect((errUnmapped as CommandError).code).toBe('unauthorized');
    expect(exitCodeFor(errUnmapped)).toBe(77);

    // 4. Local daemon exists without executors.local -> connects as daemon owner (even if standalone executor sock exists)
    await startStubSocket(daemonSock, (type) => {
      if (type === 'caller.whoami') return { ok: true, value: ownerWhoami() };
      return { ok: false, code: 'unsupported', message: 'no' };
    });
    const ownerClient = await connectReach(parseCli(['whoami', '--config', cfgPath]), { execStateDir: execState });
    try {
      expect(ownerClient.isSessionTokenMode).toBe(false);
      expect(await ownerClient.whoami()).toMatchObject({ scope: 'owner' });
    } finally {
      ownerClient.close();
    }
  });

  it('P1-1: malformed or unknown-section default aio.config.json still probes standalone or local-exec reach socket', async () => {
    const dir = makeTmpDir();
    const prevCwd = process.cwd();
    const fakeHome = makeTmpDir('aio-reach-home-');
    const execState = join(dir, 'exec-state');
    const execReachSock = reachSocketPathFor(execState);
    const nonce = 'aioc_55556666777788889999aaaabbbbcccc';

    await startStubSocket(execReachSock, (type) => {
      if (type === 'session.challenge') return { ok: true, value: { nonce, ttlMs: 10_000 } };
      if (type === 'session.prove') return { ok: true, value: witnessWhoami({ machine: 'remote-box' }) };
      if (type === 'caller.whoami') return { ok: true, value: witnessWhoami({ machine: 'remote-box' }) };
      return { ok: false, code: 'unsupported', message: 'no' };
    });

    // 1. Malformed ./aio.config.json with no explicit --config -> gracefully probes standalone executor
    writeFileSync(join(dir, 'aio.config.json'), '{not-valid-json');
    process.chdir(dir);
    try {
      const cMalformed = await connectReach(parseCli(['whoami']), {
        env: { HOME: fakeHome, PATH: process.env.PATH },
        execStateDir: execState,
        retryTimeoutMs: 0,
      });
      try {
        expect(cMalformed.isSessionTokenMode).toBe(true);
        expect(await cMalformed.whoami()).toMatchObject({ machine: 'remote-box', via: 'process' });
      } finally {
        cMalformed.close();
      }

      // 2. Explicit --config pointing to malformed JSON still throws ConfigError (exit 2)
      const explicitErr = await connectReach(parseCli(['whoami', '--config', join(dir, 'aio.config.json')]), {
        env: { HOME: fakeHome, PATH: process.env.PATH },
        execStateDir: execState,
        retryTimeoutMs: 0,
      }).catch((e) => e);
      expect(explicitErr).toBeInstanceOf(ConfigError);
      expect(exitCodeFor(explicitErr)).toBe(2);

      // 3. Default ./aio.config.json with unknown third-party section + executors.local: true -> probes local-exec!
      const localReachSock = reachSocketPathFor(join(dir, 'local-exec', 'state'));
      await startStubSocket(localReachSock, (type) => {
        if (type === 'session.challenge') return { ok: true, value: { nonce, ttlMs: 10_000 } };
        if (type === 'session.prove') return { ok: true, value: witnessWhoami({ machine: 'local' }) };
        if (type === 'caller.whoami') return { ok: true, value: witnessWhoami({ machine: 'local' }) };
        return { ok: false, code: 'unsupported', message: 'no' };
      });
      writeFileSync(
        join(dir, 'aio.config.json'),
        JSON.stringify({
          dataDir: dir,
          executors: { local: true },
          thirdPartyCustomSection: { enabled: true },
        }),
      );
      const cUnknownSec = await connectReach(parseCli(['whoami']), {
        env: { HOME: fakeHome, PATH: process.env.PATH },
        execStateDir: execState,
        retryTimeoutMs: 0,
      });
      try {
        expect(cUnknownSec.isSessionTokenMode).toBe(true);
        expect(await cUnknownSec.whoami()).toMatchObject({ machine: 'local', via: 'process' });
      } finally {
        cUnknownSec.close();
      }
    } finally {
      process.chdir(prevCwd);
    }
  });

  it('prints hand-opened whoami text and maps new reach error codes in listenErrorExit and exitCodeFor', async () => {
    const dir = makeTmpDir();
    const cfgPath = join(dir, 'aio.config.json');
    const daemonSock = join(dir, 'run', 'aio.sock');
    const localReachSock = reachSocketPathFor(join(dir, 'local-exec', 'state'));
    writeFileSync(cfgPath, JSON.stringify({ dataDir: dir, socketPath: daemonSock, executors: { local: true } }));

    const nonce = 'aioc_aaaa1111bbbb2222cccc3333dddd4444';
    let askCode: { code: string; message: string; retryable?: boolean } | undefined;
    await startStubSocket(localReachSock, (type) => {
      if (type === 'session.challenge') return { ok: true, value: { nonce, ttlMs: 10_000 } };
      if (type === 'session.prove') return { ok: true, value: witnessWhoami({ harness: 'terminal-app' }) };
      if (type === 'caller.whoami') return { ok: true, value: witnessWhoami({ harness: 'terminal-app' }) };
      if (type === 'session.ask' && askCode) return { ok: false, ...askCode };
      if (type === 'listen.consent') return { ok: false, code: 'pane_required', message: 'adopt first' };
      return { ok: false, code: 'unsupported', message: 'unsupported op' };
    });

    const who = await cli(['whoami', '--config', cfgPath]);
    expect(who.code, who.err).toBe(0);
    expect(who.out).toContain('scope=session');
    expect(who.out).toContain('session=observe:m_test/sess-1');
    expect(who.out).toContain('machine=local');
    expect(who.out).toContain('hand-opened terminal-app, proved by process ancestry');

    askCode = { code: 'not_answerable', message: 'unprojected target' };
    const rAsk = await cli(['ask', '--config', cfgPath, 'observe:m_test/other', 'q?', '--waiter', 'me', '--json']);
    expect(rAsk.code).toBe(65);
    expect(JSON.parse(rAsk.out)).toMatchObject({ ok: false, error: { code: 'not_answerable' } });

    const rConsent = await cli(['listen', 'consent', 'request', '--config', cfgPath, '--json']);
    expect(rConsent.code).toBe(65);
    expect(JSON.parse(rConsent.out)).toMatchObject({ ok: false, error: { code: 'pane_required' } });

    // Owner commands (like `sessions`) NEVER route through connectReach / reach.sock
    await startStubSocket(daemonSock, (type) => {
      if (type === 'sessions') return { ok: true, value: [] };
      return { ok: false, code: 'unsupported', message: 'no' };
    });
    const rSessions = await cli(['sessions', '--config', cfgPath, '--json']);
    expect(rSessions.code, rSessions.err).toBe(0);
    expect(JSON.parse(rSessions.out)).toEqual([]);
    void main;
  });

  it('connectReach discovers a single registered running executor with custom stateDir and fails clearly on two executors #RF-18', async () => {
    const dir = makeTmpDir();
    const fakeHome = join(dir, 'home');
    const xdgState = join(dir, 'xdg-state');
    const state1 = join(dir, 'exec-1');
    const state2 = join(dir, 'exec-2');
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(xdgState, { recursive: true });
    mkdirSync(state1, { recursive: true });
    mkdirSync(state2, { recursive: true });

    const sock1 = reachSocketPathFor(state1);
    const sock2 = reachSocketPathFor(state2);
    const nonce = 'aioc_11112222333344445555666677778888';
    await startStubSocket(sock1, (type) => {
      if (type === 'session.challenge') return { ok: true, value: { nonce, ttlMs: 10_000 } };
      if (type === 'session.prove') return { ok: true, value: witnessWhoami({ machine: 'box-custom-1' }) };
      if (type === 'caller.whoami') return { ok: true, value: witnessWhoami({ machine: 'box-custom-1' }) };
      return { ok: false, code: 'unsupported', message: 'unsupported' };
    });
    await startStubSocket(sock2, (type) => {
      if (type === 'session.challenge') return { ok: true, value: { nonce, ttlMs: 10_000 } };
      if (type === 'session.prove') return { ok: true, value: witnessWhoami({ machine: 'box-custom-2' }) };
      if (type === 'caller.whoami') return { ok: true, value: witnessWhoami({ machine: 'box-custom-2' }) };
      return { ok: false, code: 'unsupported', message: 'unsupported' };
    });

    const env = { HOME: fakeHome, XDG_STATE_HOME: xdgState, PATH: process.env.PATH };
    const reg1 = registerRunningExecutor({ stateDir: state1, reachSocket: sock1 }, env);
    cleanups.push(() => reg1.unregister());

    const prevCwd = process.cwd();
    process.chdir(dir);
    try {
      const c1 = await connectReach(parseCli(['whoami']), { env, retryTimeoutMs: 0 });
      try {
        expect(await c1.whoami()).toMatchObject({ machine: 'box-custom-1', via: 'process' });
      } finally {
        c1.close();
      }

      const reg2 = registerRunningExecutor({ stateDir: state2, reachSocket: sock2 }, env);
      cleanups.push(() => reg2.unregister());
      const err = await connectReach(parseCli(['whoami']), { env, retryTimeoutMs: 0 }).catch((e) => e);
      expect(err).toBeInstanceOf(CommandError);
      expect(err).toMatchObject({ code: 'ambiguous_executor' });
      expect(exitCodeFor(err)).toBe(69);
    } finally {
      process.chdir(prevCwd);
    }
  });
});

describe('host role delivery receipts #SI-12', () => {
  it.each(['role:review', 'role:review@peer'])('prints one safe notice for an unheld %s', async target => {
    const socket = join(makeTmpDir(), 'reach.sock');
    const linked = target.includes('@');
    const role = 'review\x1b[2J\n';
    const reason = `peer wording: ${role}`;
    const tell = { delivery: 'queued', role, reason, itemId: 'li_1', queued: 2 };
    const ask = { delivery: 'unknown_recipient', role, reason, ...(linked ? {} : { requestId: 'ask_1' }) };
    await startStubSocket(socket, type => ({ ok: true, value: type === 'session.tell' ? tell : ask }));
    for (const [command, value, code, out, outcome] of [
      ['tell', tell, 0, 'queued li_1 (2 queued)\n', 'Notice held for the next holder'],
      ['ask', ask, 65, linked ? 'unknown_recipient\n' : 'unknown_recipient ask_1\n', 'Request not delivered'],
    ] as const) {
      const args = [command, '--socket', socket, target, 'message'];
      if (command === 'tell') args.push('--urgent');
      const err = `No live session holds this role. ${outcome}. Check the exact role name with aio role list on the target deployment.\n`;
      expect(await cli(args, {})).toEqual({ code, out, err });
      const json = await cli([...args, '--json'], {});
      expect(json).toMatchObject({ code, err: '' });
      expect(JSON.parse(json.out)).toEqual(value);
    }
  });

  it('preserves ordinary queue, live holder and unknown target output', async () => {
    const socket = join(makeTmpDir(), 'reach.sock');
    let value: unknown;
    await startStubSocket(socket, () => ({ ok: true, value }));
    const live = { role: 'review', to: 's:holder@peer' };
    for (const [command, receipt, code, out] of [
      ['tell', { delivery: 'queued', queued: 2 }, 0, 'queued (2 queued)\n'],
      ['tell', { delivery: 'queued', ...live, reason: 'quiet' }, 0, 'queued (quiet)\n'],
      ['tell', { delivery: 'queued', ...live, reason: 'held_for_pull' }, 0, 'queued (held_for_pull)\n'],
      ['ask', { delivery: 'unknown_recipient', ...live, reason: 'unknown target' }, 65, 'unknown_recipient (unknown target)\n'],
      ['ask', { delivery: 'unknown_recipient', reason: 'unknown target' }, 65, 'unknown_recipient (unknown target)\n'],
    ] as const) {
      value = receipt;
      expect(await cli([command, '--socket', socket, 'role:review@peer', 'message'], {})).toEqual({ code, out, err: '' });
    }
  });
});
