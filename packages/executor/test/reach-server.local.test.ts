import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EXEC_FEATURES,
  EXEC_HOST_FEATURES,
  EXEC_RPC_LIMITS,
  execCid,
  PROTOCOL_VERSION,
  REACH_CHALLENGE_NONCE_PATTERN,
  REACH_CHALLENGE_TTL_MS,
} from '@agents-io/protocol';
import type { ExecutorConfig, Instance } from '../src/config.js';
import { HostRuntime } from '../src/bindings.js';
import { Journal } from '../src/journal.js';
import { Dialer } from '../src/link.js';
import { Observer } from '../src/observe/observer.js';
import { reachSocketPath, sessionTokenPath } from '../src/paths.js';
import { proveCallerProcess, type ProofSource, type PsRunner } from '../src/reach-proof.js';
import { ReachServer, type ReachServerOptions, type ReachServerWitnessHost } from '../src/reach-server.js';
import { FakeHost, HOST_ID, MACHINE_ID, TOKEN, bid, input, run, tmp } from './helpers.js';
import { claudeDir, lstart, psText } from './observe/helpers.js';

const HOST_B = 'h_bbbbbbbbbbbbbbbb';
const CLEANUP: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of CLEANUP.splice(0).reverse()) await fn();
});

function sendRaw(sockPath: string, lines: string[]): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const conn = createConnection(sockPath);
    const results: unknown[] = [];
    let buf = '';
    conn.once('error', reject);
    conn.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) results.push(JSON.parse(line));
        nl = buf.indexOf('\n');
      }
      if (results.length >= lines.length) {
        conn.end();
        resolve(results);
      }
    });
    conn.once('connect', () => {
      for (const l of lines) conn.write(l);
    });
  });
}

describe('Executor paths, ReachServer, Dialer RPC & sessionEnv injection', () => {
  it('derives deterministic <=99-byte reachSocketPath and rejects symlinked fallback dirs (P1-1) #HX-12 #SE-2', () => {
    const base = tmp('aio-reach-path-');
    CLEANUP.push(() => rmSync(base, { recursive: true, force: true }));

    // Long path forcing deterministic tmpdir fallback <= 99 bytes
    const longState = join(base, 'a'.repeat(40), 'b'.repeat(40), 'state');
    mkdirSync(longState, { recursive: true });
    const r1 = reachSocketPath(longState);
    CLEANUP.push(() => r1.cleanup());
    const r2 = reachSocketPath(longState);
    expect(r2.path).toBe(r1.path);
    expect(Buffer.byteLength(r1.path, 'utf8')).toBeLessThanOrEqual(99);

    // Pre-plant a symlink at a separate long state's fallback path and ensure lstatSync rejects it.
    const attackState = join(base, 'x'.repeat(45), 'y'.repeat(45), 'state');
    mkdirSync(attackState, { recursive: true });
    const expected = reachSocketPath(attackState);
    expected.cleanup();
    const targetDir = mkdtempSync(join(tmpdir(), 'aio-sym-target-'));
    CLEANUP.push(() => rmSync(targetDir, { recursive: true, force: true }));
    symlinkSync(targetDir, join(expected.path, '..'));
    CLEANUP.push(() => rmSync(join(expected.path, '..'), { recursive: true, force: true }));
    expect(() => reachSocketPath(attackState)).toThrow(/symlink/);
  });

  it('routes session tokens strictly by hostId, enforces hello-first / host.* refusal / raw line cap / maxInFlight, and sends rpc.cancel on disconnect #HX-12 #HX-3', async () => {
    const base = tmp('aio-reach-srv-');
    CLEANUP.push(() => rmSync(base, { recursive: true, force: true }));
    const hostA = new FakeHost();
    hostA.hostId = HOST_ID;
    const urlA = await hostA.ready();
    CLEANUP.push(() => hostA.close());

    const hostB = new FakeHost();
    hostB.hostId = HOST_B;
    const urlB = await hostB.ready();
    CLEANUP.push(() => hostB.close());

    const makeDialer = (hostId: string, url: string, sub: string) => {
      const sDir = join(base, sub);
      mkdirSync(sDir, { recursive: true });
      const j = Journal.open(join(sDir, 'journal'));
      const cfg: ExecutorConfig = {
        hosts: { [hostId]: { url } },
        cwdRoots: [base],
        defaultCwd: base,
        instances: new Map(),
        observe: { enabled: false },
      } as ExecutorConfig;
      const rt = new HostRuntime({ hostId, journal: j, config: cfg, log: () => undefined });
      const d = new Dialer({ url, token: TOKEN, runtime: rt, log: () => undefined });
      return { rt, j, d };
    };

    const a = makeDialer(HOST_ID, urlA, 'ha');
    const b = makeDialer(HOST_B, urlB, 'hb');
    const dialers = new Map([
      [HOST_ID, a.d],
      [HOST_B, b.d],
    ]);

    const reach = reachSocketPath(base);
    const srv = new ReachServer(reach.path, dialers);
    await srv.start();
    CLEANUP.push(async () => {
      await srv.stop();
      reach.cleanup();
      await a.d.stop();
      await b.d.stop();
      await a.rt.stop();
      await b.rt.stop();
      a.j.close();
      b.j.close();
    });

    // Bring links live.
    a.d.start();
    b.d.start();
    const helloA = await hostA.hello();
    expect(helloA.exec.features).toContain(EXEC_FEATURES.agentRpc);
    hostA.send({ t: 'resume', syncN: 1, acks: {}, racks: {}, bindings: {}, jidKnown: true });
    await hostB.hello();
    hostB.send({ t: 'resume', syncN: 1, acks: {}, racks: {}, bindings: {}, jidKnown: true });
    while (a.d.status !== 'live' || b.d.status !== 'live') await new Promise((r) => setTimeout(r, 15));

    const tokA = `aios_${HOST_ID}_${'A'.repeat(43)}`;
    const tokUnknown = `aios_h_cccccccccccccccc_${'C'.repeat(43)}`;

    // 1. Unknown hostId rejected locally without forwarding to A or B.
    const unauth = await sendRaw(reach.path, [
      JSON.stringify({ v: PROTOCOL_VERSION, id: '1', type: 'session.hello', token: tokUnknown }) + '\n',
    ]);
    expect(unauth[0]).toMatchObject({ ok: false, error: { code: 'unauthorized', retryable: false } });
    expect(hostA.links[0]!.frames.filter((f) => f.t === 'rpc')).toHaveLength(0);
    expect(hostB.links[0]!.frames.filter((f) => f.t === 'rpc')).toHaveLength(0);

    // 2. Frame before session.hello refused; oversized raw line > maxRequestBytes + 4096 capped before JSON.parse.
    const beforeHello = await sendRaw(reach.path, [
      JSON.stringify({ v: PROTOCOL_VERSION, id: '2', type: 'session.tell', target: 's:b', line: 'hi' }) + '\n',
    ]);
    expect(beforeHello[0]).toMatchObject({ ok: false, error: { code: 'unauthorized', retryable: false } });

    const huge = 'x'.repeat(EXEC_RPC_LIMITS.maxRequestBytes + 5000);
    const overRaw = await sendRaw(reach.path, [huge + '\n']);
    expect(overRaw[0]).toMatchObject({ ok: false, error: { code: 'payload_too_large', retryable: false } });

    // 3. Authenticate with tokA (answers rpc caller.whoami via hostA, never hostB), then send host.hello (refused).
    const connPromise = (async () => {
      const rpcWaiter = hostA
        .waitFor(() => hostA.link.frames.find((f) => f.t === 'rpc' && f.op === 'caller.whoami'))
        .then((rpc) => {
          hostA.send({ t: 'rpc.res', id: rpc.id, ok: true, value: { session: 's:a', agent: 'a', machine: 'box', scope: 'session', isolated: false } });
          return rpc;
        });
      const res = await sendRaw(reach.path, [
        JSON.stringify({ v: PROTOCOL_VERSION, id: '3', type: 'session.hello', token: tokA }) + '\n',
        JSON.stringify({ v: PROTOCOL_VERSION, id: '4', type: 'host.hello', token: 'x', name: 'evil' }) + '\n',
      ]);
      await rpcWaiter;
      return res;
    })();
    const [rHello, rHost] = await connPromise;
    expect(rHello).toMatchObject({ id: '3', ok: true, value: { session: 's:a' } });
    expect(rHost).toMatchObject({ id: '4', ok: false, error: { code: 'forbidden', retryable: false } });
    expect(hostB.links[0]!.frames.filter((f) => f.t === 'rpc')).toHaveLength(0);

    // 4. Mid-call client socket close aborts RPC and sends rpc.cancel to hostA.
    const cancelSeen = hostA.waitFor(() => hostA.link.frames.find((f) => f.t === 'rpc.cancel'));
    await new Promise<void>((resolve, reject) => {
      const c = createConnection(reach.path);
      c.once('error', reject);
      c.once('connect', () => {
        const w = hostA.waitFor(() => hostA.link.frames.filter((f) => f.t === 'rpc' && f.op === 'caller.whoami')[1]);
        c.write(JSON.stringify({ v: PROTOCOL_VERSION, id: 'h1', type: 'session.hello', token: tokA }) + '\n');
        void w.then((rpc) => {
          hostA.send({ t: 'rpc.res', id: rpc.id, ok: true, value: { session: 's:a', agent: 'a', machine: 'box', scope: 'session', isolated: false } });
        });
      });
      c.on('data', () => {
        // After hello succeeds, start listen.next and destroy socket before host replies.
        c.removeAllListeners('data');
        const pollSeen = hostA.waitFor(() => hostA.link.frames.find((f) => f.t === 'rpc' && f.op === 'listen.next'));
        c.write(JSON.stringify({ v: PROTOCOL_VERSION, id: 'p1', type: 'listen.next', target: 's:a', waitMs: 5000 }) + '\n');
        void pollSeen.then(() => {
          c.destroy();
          resolve();
        });
      });
    });
    const cancelFrame = await cancelSeen;
    expect(cancelFrame.t).toBe('rpc.cancel');

    // 5. Concurrent request cap (maxInFlightPerLink = 64 -> 65th immediately gets busy retryable: true).
    await new Promise<void>((resolve, reject) => {
      const c = createConnection(reach.path);
      let buf = '';
      let authed = false;
      c.once('error', reject);
      c.once('connect', () => {
        const w = hostA.waitFor(() => hostA.link.frames.filter((f) => f.t === 'rpc' && f.op === 'caller.whoami')[2]);
        c.write(JSON.stringify({ v: PROTOCOL_VERSION, id: 'm0', type: 'session.hello', token: tokA }) + '\n');
        void w.then((rpc) => {
          hostA.send({ t: 'rpc.res', id: rpc.id, ok: true, value: { session: 's:a', agent: 'a', machine: 'box', scope: 'session', isolated: false } });
        });
      });
      c.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let nl = buf.indexOf('\n');
        while (nl !== -1) {
          const msg = JSON.parse(buf.slice(0, nl)) as Record<string, any>;
          buf = buf.slice(nl + 1);
          if (!authed && msg.id === 'm0') {
            authed = true;
            for (let i = 0; i < EXEC_RPC_LIMITS.maxInFlightPerLink; i += 1) {
              c.write(JSON.stringify({ v: PROTOCOL_VERSION, id: `inf_${i}`, type: 'listen.next', target: 's:a', waitMs: 5000 }) + '\n');
            }
            void hostA
              .waitFor(() => hostA.link.frames.filter((f) => f.t === 'rpc' && f.op === 'listen.next').length >= 1 + EXEC_RPC_LIMITS.maxInFlightPerLink)
              .then(() => {
                c.write(JSON.stringify({ v: PROTOCOL_VERSION, id: 'overflow', type: 'listen.next', target: 's:a', waitMs: 1000 }) + '\n');
              });
          } else if (msg.id === 'overflow') {
            expect(msg).toMatchObject({ ok: false, error: { code: 'busy', retryable: true } });
            c.destroy();
            resolve();
          }
          nl = buf.indexOf('\n');
        }
      });
    });
  }, 10_000);

  it('injects reach env via ownProcess for sessionEnv: own-process and safely warns without env for sessionEnv: refused (P0-7) #HX-12 #HX-2', async () => {
    const base = tmp('aio-reach-env-');
    CLEANUP.push(() => rmSync(base, { recursive: true, force: true }));
    const ownOpens: Array<{ ownEnv?: Record<string, string>; openEnv?: Record<string, string> }> = [];
    const sharedOpenEnvs: Array<Record<string, string> | undefined> = [];
    const warns: string[] = [];

    const makeOwnInst = (): Instance => {
      const mkAdapter = (ownEnv?: Record<string, string>) => ({
        id: 'own-kind',
        sessionEnv: 'own-process' as const,
        probe: async () => ({
          version: '1.0',
          caps: { modes: [], profileSwitch: false, modelSwitch: 'none' as const, resume: true },
          declares: { sessionEnv: 'own-process' as const },
        }),
        open: async (args: { sessionKey: string; env?: Record<string, string> }) => {
          ownOpens.push({ ...(ownEnv ? { ownEnv } : {}), ...(args.env ? { openEnv: args.env } : {}) });
          if (args.env && Object.keys(args.env).length > 0) throw new Error('per-session args.env refused');
          return {
            startTurn: async () => undefined,
            interrupt: async () => undefined,
            close: async () => undefined,
            nativeId: () => undefined,
            events: { [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true as const, value: undefined }) }) },
          };
        },
        ownProcess: (o: { env: Record<string, string> }) => mkAdapter(o.env),
        dispose: async () => undefined,
      });
      return {
        name: 'ownInst',
        kind: 'own-kind',
        mode: 'drive',
        run: { harness: 'ownInst', model: '', profile: 'default' },
        env: {},
        profiles: {},
        options: {},
        module: {} as Instance['module'],
        adapter: () => mkAdapter(undefined) as unknown as ReturnType<Instance['adapter']>,
      };
    };

    const makeSharedInst = (): Instance => ({
      name: 'sharedInst',
      kind: 'shared-kind',
      mode: 'drive',
      run: { harness: 'sharedInst', model: '', profile: 'default' },
      env: {},
      profiles: {},
      options: {},
      module: {} as Instance['module'],
      adapter: () =>
        ({
          id: 'shared-kind',
          sessionEnv: { refused: 'shared socket server' },
          probe: async () => ({
            version: '1.0',
            caps: { modes: [], profileSwitch: false, modelSwitch: 'none' as const, resume: true },
            declares: { sessionEnv: { refused: 'shared socket server' } },
          }),
          open: async (args: { env?: Record<string, string> }) => {
            sharedOpenEnvs.push(args.env);
            if (args.env && Object.keys(args.env).length > 0) throw new Error('shared server rejects args.env');
            return {
              startTurn: async () => undefined,
              interrupt: async () => undefined,
              close: async () => undefined,
              nativeId: () => undefined,
              events: { [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true as const, value: undefined }) }) },
            };
          },
          dispose: async () => undefined,
        }) as unknown as ReturnType<Instance['adapter']>,
    });

    const j = Journal.open(join(base, 'journal'));
    const cfg: ExecutorConfig = {
      hosts: {},
      cwdRoots: [base],
      defaultCwd: base,
      instances: new Map([
        ['ownInst', makeOwnInst()],
        ['sharedInst', makeSharedInst()],
      ]),
      observe: { enabled: false },
    } as ExecutorConfig;

    const rt = new HostRuntime({
      hostId: HOST_ID,
      journal: j,
      config: cfg,
      stateDir: base,
      reachSocket: join(base, 'reach.sock'),
      log: (level, msg) => {
        if (level === 'warn' || level === 'error') warns.push(`${level}:${msg}`);
      },
    });
    CLEANUP.push(async () => {
      await rt.stop();
      j.close();
    });

    const tok1 = `aios_${HOST_ID}_${'D'.repeat(43)}`;
    const tok2 = `aios_${HOST_ID}_${'E'.repeat(43)}`;
    const linkFrames: unknown[] = [];
    const link = { send: (f: unknown) => void linkFrames.push(f), close: () => undefined };
    await rt.welcome(link, {
      t: 'welcome',
      v: 1,
      hostId: HOST_ID,
      hostEpoch: 1,
      linkEpoch: 1,
      limits: { maxFrame: 2 * 1024 * 1024, window: { events: 512, bytes: 8 * 1024 * 1024 } },
      features: [],
    });
    await rt.resume({ t: 'resume', syncN: 1, acks: {}, racks: {}, bindings: {} });

    const b1 = bid('1');
    const b2 = bid('2');
    rt.command({ t: 'cmd', bid: b1, cid: execCid.open(b1, 1, 1), n: 1, gen: 1, he: 1, op: 'open', harness: 'ownInst', cwd: base, run, reachToken: tok1 });
    rt.command({ t: 'cmd', bid: b2, cid: execCid.open(b2, 1, 1), n: 1, gen: 1, he: 1, op: 'open', harness: 'sharedInst', cwd: base, run, reachToken: tok2 });

    while (ownOpens.length < 1 || sharedOpenEnvs.length < 1) await new Promise((r) => setTimeout(r, 15));
    expect(ownOpens[0]).toEqual({ ownEnv: { AIO_SOCKET: join(base, 'reach.sock'), AIO_SESSION_PASS: tok1 } });
    expect(sharedOpenEnvs[0]).toBeUndefined();
    expect(warns.some((w) => w.includes('does not support per-session env'))).toBe(true);

    // P0-2 review fix: after closing/revoking a binding (or if a stale token T1 somehow remained on disk),
    // reopening with `esid` + fresh `reachToken: T2` must overwrite stale T1 and pass T2 to the new process!
    const t2 = `aios_${HOST_ID}_${'F'.repeat(43)}`;
    rt.command({ t: 'cmd', bid: b1, cid: execCid.close(b1, 1, 1), n: 2, gen: 1, he: 1, op: 'close', reason: 'test close' });
    const closeDeadline = Date.now() + 2000;
    while (existsSync(sessionTokenPath(base, HOST_ID, b1)) && Date.now() < closeDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(existsSync(sessionTokenPath(base, HOST_ID, b1)), JSON.stringify({ linkFrames, warns })).toBe(false);
    // Re-open with esid and fresh t2; must receive t2 (and even if stale tok1 were still present, t2 wins).
    rt.command({ t: 'cmd', bid: b1, cid: execCid.open(b1, 1, 2), n: 3, gen: 2, he: 1, esid: `e_${'a'.repeat(26)}`, op: 'open', harness: 'ownInst', cwd: base, run, reachToken: t2 });
    const deadline2 = Date.now() + 2000;
    while (ownOpens.length < 2 && Date.now() < deadline2) await new Promise((r) => setTimeout(r, 15));
    expect(ownOpens, JSON.stringify({ linkFrames, warns })).toHaveLength(2);
    expect(ownOpens[1]).toEqual({ ownEnv: { AIO_SOCKET: join(base, 'reach.sock'), AIO_SESSION_PASS: t2 } });
    expect(readFileSync(sessionTokenPath(base, HOST_ID, b1), 'utf8')).toBe(t2);
    void input;
    void MACHINE_ID;
  });
});

interface InteractiveClient {
  send(frame: Record<string, unknown>): void;
  sendAndWait(frame: Record<string, unknown>): Promise<Record<string, any>>;
  waitClosed(): Promise<void>;
  close(): void;
}

function connectClient(sockPath: string): Promise<InteractiveClient> {
  return new Promise((resolve, reject) => {
    const conn = createConnection(sockPath);
    const waiters = new Map<string, (msg: Record<string, any>) => void>();
    const fifoWaiters: Array<(msg: Record<string, any>) => void> = [];
    let buf = '';
    let isClosed = false;
    let connected = false;
    const closeWaiters: Array<() => void> = [];

    const markClosed = () => {
      if (isClosed) return;
      isClosed = true;
      for (const w of closeWaiters.splice(0)) w();
    };

    conn.once('error', (err) => {
      markClosed();
      if (!connected) reject(err);
    });
    conn.once('close', markClosed);
    conn.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          const parsed = JSON.parse(line) as Record<string, any>;
          const byId = typeof parsed.id === 'string' ? waiters.get(parsed.id) : undefined;
          if (byId) {
            waiters.delete(parsed.id as string);
            byId(parsed);
          } else {
            fifoWaiters.shift()?.(parsed);
          }
        }
        nl = buf.indexOf('\n');
      }
    });
    conn.once('connect', () => {
      connected = true;
      resolve({
        send(frame) {
          conn.write(JSON.stringify({ v: PROTOCOL_VERSION, ...frame }) + '\n');
        },
        sendAndWait(frame) {
          return new Promise<Record<string, any>>((res) => {
            if (typeof frame.id === 'string') waiters.set(frame.id, res);
            else fifoWaiters.push(res);
            conn.write(JSON.stringify({ v: PROTOCOL_VERSION, ...frame }) + '\n');
          });
        },
        waitClosed() {
          if (isClosed) return Promise.resolve();
          return new Promise<void>((res) => closeWaiters.push(res));
        },
        close() {
          conn.destroy();
        },
      });
    });
  });
}

async function setupLiveHost(
  base: string,
  opts: {
    hostId?: string;
    sub?: string;
    features?: string[];
    observer?: Observer;
    startDialer?: boolean;
  } = {},
) {
  const hostId = opts.hostId ?? HOST_ID;
  const sub = opts.sub ?? `host-${hostId}`;
  const host = new FakeHost();
  host.hostId = hostId;
  host.features = opts.features ?? [EXEC_HOST_FEATURES.respond, EXEC_HOST_FEATURES.agentRpcAs];
  const url = await host.ready();

  const sDir = join(base, sub);
  mkdirSync(sDir, { recursive: true });
  const journal = Journal.open(join(sDir, 'journal'));
  const cfg: ExecutorConfig = {
    hosts: { [hostId]: { url } },
    cwdRoots: [base],
    defaultCwd: base,
    instances: new Map(),
    observe: { enabled: false },
  } as ExecutorConfig;
  const runtime = new HostRuntime({
    hostId,
    journal,
    config: cfg,
    log: () => undefined,
    ...(opts.observer ? { observer: opts.observer } : {}),
  });
  const dialer = new Dialer({ url, token: TOKEN, runtime, log: () => undefined });
  CLEANUP.push(async () => {
    await dialer.stop();
    await runtime.stop();
    journal.close();
    await host.close();
  });

  if (opts.startDialer !== false) {
    dialer.start();
    await host.hello();
    host.send({ t: 'resume', syncN: 1, acks: {}, racks: {}, bindings: {}, jidKnown: true });
    while (dialer.status !== 'live') await new Promise((r) => setTimeout(r, 15));
  }

  const witnessHost: ReachServerWitnessHost = {
    supportsWitness: () => runtime.hasHostFeature(EXEC_HOST_FEATURES.agentRpcAs),
    flushObservedIfNeeded: (minRev) => {
      runtime.flushObservedIfNeeded(minRev);
    },
  };

  return { host, hostId, url, runtime, dialer, journal, witnessHost };
}

async function startReachServer(
  base: string,
  dialers: ReadonlyMap<string, Dialer>,
  options: ReachServerOptions,
): Promise<ReachServer> {
  const reach = reachSocketPath(base);
  const srv = new ReachServer(reach.path, dialers, () => undefined, options);
  await srv.start();
  CLEANUP.push(async () => {
    await srv.stop();
    reach.cleanup();
  });
  return srv;
}

describe('ReachServer witness mode & HostRuntime.flushObservedIfNeeded #RF-18', () => {
  it('completes challenge -> prove, flushes observed ahead of first witnessed ExecRpc, forwards as without token, and blocks auth/host frames once authenticated #RF-18', async () => {
    const base = tmp('aio-reach-witness-');
    CLEANUP.push(() => rmSync(base, { recursive: true, force: true }));

    const T_SEC = Math.floor(Date.now() / 1000) - 120;
    const T_STR = lstart(T_SEC);
    const nativeId = '5b1e0c2a-1111-4c2d-9e3f-0a1b2c3d4e5f';
    const nativeId2 = '5b1e0c2a-2222-4c2d-9e3f-0a1b2c3d4e5f';
    const c = claudeDir(base);
    let currentObservePs = '';
    const observer = new Observer({
      claudeConfigDirs: [c.dir],
      herdr: 'off',
      cwdRoots: [base],
      scanMs: 60_000,
      uid: 501,
      ps: () => currentObservePs,
    });
    CLEANUP.push(() => observer.stop());

    const live = await setupLiveHost(base, { observer });
    expect(observer.rev).toBe(0);

    // Within the 2s sendObserved() throttle window after hello, discover a new hand-opened agent.
    // sendObserved() arms its timer instead of sending immediately, leaving observed rev 1 un-flushed.
    c.registry(100, { sessionId: nativeId, cwd: base, procStartSec: T_SEC });
    c.transcript(base, nativeId, [{ type: 'user', timestamp: new Date(T_SEC * 1000).toISOString(), message: { role: 'user', content: 'hi' } }]);
    currentObservePs = psText([{ pid: 100, ppid: 1, startSec: T_SEC, command: 'claude' }]);
    await observer.scan();
    expect(observer.rev).toBe(1);
    expect(live.host.link.frames.filter((f) => f.t === 'observed')).toHaveLength(0);

    const makeProofPs = (nonce: string): PsRunner => {
      const procs = [
        { pid: 100, ppid: 1, lstart: T_STR, command: 'claude' },
        { pid: 101, ppid: 100, lstart: lstart(T_SEC + 5), command: 'aio whoami' },
        { pid: 102, ppid: 101, lstart: lstart(T_SEC + 10), command: `/bin/sh -c trap _ ${nonce}` },
      ];
      return (args) => {
        if (args[0] === '-U') return procs.map((p) => `${p.pid} ${p.ppid} ${p.lstart}`).join('\n');
        return procs.map((p) => `${p.pid} ${p.lstart} ${p.command}`).join('\n');
      };
    };

    const proofSource: ProofSource = {
      latestEntries: () => observer.discovery.latestEntries(),
      hiddenHostedOwners: () => observer.discovery.hiddenHostedOwners(),
      lastScanAt: () => observer.discovery.lastScanAt(),
      scanRev: () => observer.rev,
      rescan: async () => {
        await observer.scan();
      },
    };

    let activeNonce = '';
    const srv = await startReachServer(base, new Map([[HOST_ID, live.dialer]]), {
      observeEnabled: true,
      hosts: new Map([[HOST_ID, live.witnessHost]]),
      isAnchorLive: (anchor) => observer.discovery.liveOwners().has(anchor),
      prove: (pid, nonce) => {
        activeNonce = nonce;
        return proveCallerProcess(pid, nonce, proofSource, { ps: makeProofPs(nonce), uid: 501 });
      },
    });

    const client = await connectClient(srv.path);
    CLEANUP.push(() => client.close());

    // 1. session.challenge
    const chRes = await client.sendAndWait({ id: 'ch1', type: 'session.challenge' });
    expect(chRes).toMatchObject({
      id: 'ch1',
      ok: true,
      value: { ttlMs: REACH_CHALLENGE_TTL_MS },
    });
    const nonce = chRes.value.nonce as string;
    expect(nonce).toMatch(REACH_CHALLENGE_NONCE_PATTERN);

    // 2. session.prove -> flushes { t: 'observed' } BEFORE first witnessed ExecRpc (caller.whoami)
    const whoamiWaiter = live.host
      .waitFor(() => live.host.link.frames.find((f) => f.t === 'rpc' && f.op === 'caller.whoami'))
      .then((rpc) => {
        live.host.send({
          t: 'rpc.res',
          id: rpc.id,
          ok: true,
          value: {
            session: `observe:${MACHINE_ID}/${nativeId}`,
            agent: 'observe',
            machine: 'box',
            scope: 'session',
            isolated: false,
            via: 'process',
            harness: 'claude-code',
          },
        });
        return rpc;
      });

    const proveRes = await client.sendAndWait({ id: 'pr1', type: 'session.prove', nonce, pid: 102 });
    expect(proveRes).toMatchObject({
      id: 'pr1',
      ok: true,
      value: {
        session: `observe:${MACHINE_ID}/${nativeId}`,
        agent: 'observe',
        scope: 'session',
        via: 'process',
        harness: 'claude-code',
      },
    });
    const whoamiRpc = await whoamiWaiter;
    expect(activeNonce).toBe(nonce);

    const frames = live.host.link.frames;
    const obsIdx = frames.findIndex((f) => f.t === 'observed' && f.rev === 1);
    const rpcIdx = frames.findIndex((f) => f.t === 'rpc' && f.id === whoamiRpc.id);
    expect(obsIdx).toBeGreaterThanOrEqual(0);
    expect(rpcIdx).toBeGreaterThan(obsIdx);
    expect(frames[obsIdx].list[0]).toMatchObject({ nativeId, bound: true });
    const expectedRef = frames[obsIdx].list[0].ref as string;
    expect(whoamiRpc.as).toEqual({ ref: expectedRef, nativeId });
    expect('token' in whoamiRpc).toBe(false);

    // Direct HostRuntime.flushObservedIfNeeded checks: already at rev 1 -> false; bump rev -> true once.
    expect(live.runtime.flushObservedIfNeeded(1)).toBe(false);
    c.registry(103, { sessionId: nativeId2, cwd: base, procStartSec: T_SEC + 2 });
    c.transcript(base, nativeId2, [{ type: 'user', timestamp: new Date((T_SEC + 2) * 1000).toISOString(), message: { role: 'user', content: 'hi2' } }]);
    currentObservePs = psText([
      { pid: 100, ppid: 1, startSec: T_SEC, command: 'claude' },
      { pid: 103, ppid: 1, startSec: T_SEC + 2, command: 'claude' },
    ]);
    await observer.scan();
    expect(observer.rev).toBe(2);
    expect(live.runtime.flushObservedIfNeeded(2)).toBe(true);
    expect(live.runtime.flushObservedIfNeeded(2)).toBe(false);

    // 3. Subsequent RPCs in witness mode forward { as } without token.
    const tellWaiter = live.host
      .waitFor(() => live.host.link.frames.find((f) => f.t === 'rpc' && f.op === 'session.tell'))
      .then((rpc) => {
        live.host.send({ t: 'rpc.res', id: rpc.id, ok: true, value: { delivered: true } });
        return rpc;
      });
    const tellRes = await client.sendAndWait({ id: 't1', type: 'session.tell', target: 's:other', line: 'hello' });
    const tellRpc = await tellWaiter;
    expect(tellRes).toMatchObject({ id: 't1', ok: true, value: { delivered: true } });
    expect(tellRpc.as).toEqual({ ref: expectedRef, nativeId });
    expect('token' in tellRpc).toBe(false);
    expect(tellRpc.body).toEqual({ target: 's:other', line: 'hello' });

    // 4. Once authenticated in witness mode, session.hello / session.challenge / session.prove / host.* / module.connect are refused locally.
    const rpcsBeforeRefusals = live.host.link.frames.filter((f) => f.t === 'rpc').length;
    expect(await client.sendAndWait({ id: 'r1', type: 'session.hello', token: `aios_${HOST_ID}_${'A'.repeat(43)}` })).toMatchObject({
      id: 'r1',
      ok: false,
      error: { code: 'forbidden', retryable: false },
    });
    expect(await client.sendAndWait({ id: 'r2', type: 'session.challenge' })).toMatchObject({
      id: 'r2',
      ok: false,
      error: { code: 'forbidden', retryable: false },
    });
    expect(await client.sendAndWait({ id: 'r3', type: 'session.prove', nonce, pid: 102 })).toMatchObject({
      id: 'r3',
      ok: false,
      error: { code: 'unproven', retryable: false },
    });
    expect(await client.sendAndWait({ id: 'r4', type: 'host.hello', token: 'x' })).toMatchObject({
      id: 'r4',
      ok: false,
      error: { code: 'forbidden', retryable: false },
    });
    expect(await client.sendAndWait({ id: 'r5', type: 'host.ping' })).toMatchObject({
      id: 'r5',
      ok: false,
      error: { code: 'forbidden', retryable: false },
    });
    expect(await client.sendAndWait({ id: 'r6', type: 'module.connect' })).toMatchObject({
      id: 'r6',
      ok: false,
      error: { code: 'forbidden', retryable: false },
    });
    expect(live.host.link.frames.filter((f) => f.t === 'rpc')).toHaveLength(rpcsBeforeRefusals);

    // 5. Detached runtime returns false from flushObservedIfNeeded.
    await live.dialer.stop();
    expect(live.runtime.flushObservedIfNeeded()).toBe(false);
  });

  it('rejects missing, malformed, wrong-connection, expired, and replayed nonces as unproven, and forbids mixing session.hello with process proof #RF-18', async () => {
    const base = tmp('aio-reach-nonce-');
    CLEANUP.push(() => rmSync(base, { recursive: true, force: true }));
    const live = await setupLiveHost(base);

    let fakeNow = 1_000_000;
    let proveCalls = 0;
    let proveOutcome: 'ok' | 'unmapped' = 'ok';
    const srv = await startReachServer(base, new Map([[HOST_ID, live.dialer]]), {
      observeEnabled: true,
      hosts: new Map([[HOST_ID, live.witnessHost]]),
      now: () => fakeNow,
      challengeTtlMs: 10_000,
      prove: async () => {
        proveCalls += 1;
        if (proveOutcome === 'unmapped') {
          return { ok: false, code: 'unmapped', message: 'not inside observed agent', retryable: false };
        }
        return { ok: true, ref: 'obs_1', nativeId: 'nat-1', kind: 'claude-code', anchor: 'pid:10:100', scanRev: 1 };
      },
    });

    const tokA = `aios_${HOST_ID}_${'A'.repeat(43)}`;
    const dummyNonce = `aioc_${'0'.repeat(32)}`;

    // 1. Missing challenge on fresh connection -> unproven (without calling prove)
    const cMissing = await connectClient(srv.path);
    CLEANUP.push(() => cMissing.close());
    expect(await cMissing.sendAndWait({ id: 'm1', type: 'session.prove', nonce: dummyNonce, pid: 10 })).toMatchObject({
      id: 'm1',
      ok: false,
      error: { code: 'unproven', retryable: false },
    });
    expect(proveCalls).toBe(0);

    // 2. Malformed session.prove payload -> unproven
    const cBad = await connectClient(srv.path);
    CLEANUP.push(() => cBad.close());
    await cBad.sendAndWait({ id: 'b0', type: 'session.challenge' });
    expect(await cBad.sendAndWait({ id: 'b1', type: 'session.prove', nonce: 'bad', pid: 10 })).toMatchObject({
      id: 'b1',
      ok: false,
      error: { code: 'unproven', retryable: false },
    });
    expect(await cBad.sendAndWait({ id: 'b2', type: 'session.prove', nonce: dummyNonce, pid: 0 })).toMatchObject({
      id: 'b2',
      ok: false,
      error: { code: 'unproven', retryable: false },
    });
    expect(proveCalls).toBe(0);

    // 3. Wrong-connection nonce (conn B tries conn A's nonce, both without and with its own challenge)
    const cA = await connectClient(srv.path);
    const cB = await connectClient(srv.path);
    CLEANUP.push(() => cA.close(), () => cB.close());
    const nonceA = (await cA.sendAndWait({ id: 'a0', type: 'session.challenge' })).value.nonce as string;
    expect(await cB.sendAndWait({ id: 'b_no_ch', type: 'session.prove', nonce: nonceA, pid: 10 })).toMatchObject({
      id: 'b_no_ch',
      ok: false,
      error: { code: 'unproven', retryable: false },
    });
    const nonceB = (await cB.sendAndWait({ id: 'b_ch', type: 'session.challenge' })).value.nonce as string;
    expect(await cB.sendAndWait({ id: 'b_wrong', type: 'session.prove', nonce: nonceA, pid: 10 })).toMatchObject({
      id: 'b_wrong',
      ok: false,
      error: { code: 'unproven', retryable: false },
    });
    // Failed prove also consumed cB's pending challenge (single-use).
    expect(await cB.sendAndWait({ id: 'b_after', type: 'session.prove', nonce: nonceB, pid: 10 })).toMatchObject({
      id: 'b_after',
      ok: false,
      error: { code: 'unproven', retryable: false },
    });
    expect(proveCalls).toBe(0);

    // 4. Expired challenge nonce -> unproven
    const cExp = await connectClient(srv.path);
    CLEANUP.push(() => cExp.close());
    const nonceExp = (await cExp.sendAndWait({ id: 'e0', type: 'session.challenge' })).value.nonce as string;
    fakeNow += 10_001;
    expect(await cExp.sendAndWait({ id: 'e1', type: 'session.prove', nonce: nonceExp, pid: 10 })).toMatchObject({
      id: 'e1',
      ok: false,
      error: { code: 'unproven', message: expect.stringMatching(/expired/i), retryable: false },
    });
    expect(proveCalls).toBe(0);

    // 5. Replay on same connection after failed prove -> unproven (prove called only once)
    proveOutcome = 'unmapped';
    const cFailReplay = await connectClient(srv.path);
    CLEANUP.push(() => cFailReplay.close());
    const nonceFail = (await cFailReplay.sendAndWait({ id: 'f0', type: 'session.challenge' })).value.nonce as string;
    expect(await cFailReplay.sendAndWait({ id: 'f1', type: 'session.prove', nonce: nonceFail, pid: 10 })).toMatchObject({
      id: 'f1',
      ok: false,
      error: { code: 'unmapped', retryable: false },
    });
    expect(await cFailReplay.sendAndWait({ id: 'f2', type: 'session.prove', nonce: nonceFail, pid: 10 })).toMatchObject({
      id: 'f2',
      ok: false,
      error: { code: 'unproven', retryable: false },
    });
    expect(proveCalls).toBe(1);

    // 6. Replay on same connection after successful prove -> unproven (prove still called only once for it)
    proveOutcome = 'ok';
    const cOkReplay = await connectClient(srv.path);
    CLEANUP.push(() => cOkReplay.close());
    const nonceOk = (await cOkReplay.sendAndWait({ id: 'o0', type: 'session.challenge' })).value.nonce as string;
    const whoamiDone = live.host
      .waitFor(() => live.host.link.frames.find((f) => f.t === 'rpc' && f.op === 'caller.whoami'))
      .then((rpc) => {
        live.host.send({ t: 'rpc.res', id: rpc.id, ok: true, value: { session: 'observe:m/nat-1', agent: 'observe', machine: 'box', scope: 'session', isolated: false } });
      });
    expect(await cOkReplay.sendAndWait({ id: 'o1', type: 'session.prove', nonce: nonceOk, pid: 10 })).toMatchObject({
      id: 'o1',
      ok: true,
    });
    await whoamiDone;
    expect(await cOkReplay.sendAndWait({ id: 'o2', type: 'session.prove', nonce: nonceOk, pid: 10 })).toMatchObject({
      id: 'o2',
      ok: false,
      error: { code: 'unproven', retryable: false },
    });
    expect(proveCalls).toBe(2);

    // 7. Cannot mix session.hello after session.challenge or after session.prove -> forbidden
    const rpcsCount = live.host.link.frames.filter((f) => f.t === 'rpc').length;
    const cMixChallenge = await connectClient(srv.path);
    CLEANUP.push(() => cMixChallenge.close());
    const nonceMix = (await cMixChallenge.sendAndWait({ id: 'x0', type: 'session.challenge' })).value.nonce as string;
    expect(await cMixChallenge.sendAndWait({ id: 'x1', type: 'session.hello', token: tokA })).toMatchObject({
      id: 'x1',
      ok: false,
      error: { code: 'forbidden', retryable: false },
    });
    expect(await cMixChallenge.sendAndWait({ id: 'x2', type: 'session.prove', nonce: nonceMix, pid: 10 })).toMatchObject({
      id: 'x2',
      ok: false,
      error: { code: 'unproven', retryable: false },
    });
    // After failed prove (attemptedProve = true), session.hello is still forbidden.
    expect(await cFailReplay.sendAndWait({ id: 'f3', type: 'session.hello', token: tokA })).toMatchObject({
      id: 'f3',
      ok: false,
      error: { code: 'forbidden', retryable: false },
    });
    expect(live.host.link.frames.filter((f) => f.t === 'rpc')).toHaveLength(rpcsCount);
  });

  it('forbids mixing session.hello and process proof symmetrically and stickily (P1-2) #RF-18', async () => {
    const base = tmp('aio-reach-mix-sym-');
    CLEANUP.push(() => rmSync(base, { recursive: true, force: true }));
    const live = await setupLiveHost(base);
    const srv = await startReachServer(base, new Map([[HOST_ID, live.dialer]]), {
      observeEnabled: true,
      hosts: new Map([[HOST_ID, live.witnessHost]]),
      prove: async () => ({ ok: true, ref: 'obs_1', nativeId: 'nat-1', kind: 'claude-code', anchor: 'pid:10:100', scanRev: 1 }),
    });
    const tokA = `aios_${HOST_ID}_${'A'.repeat(43)}`;

    // 1. session.hello fails with a retryable error -> subsequent session.challenge and session.prove are forbidden
    const cHelloFirst = await connectClient(srv.path);
    CLEANUP.push(() => cHelloFirst.close());
    const retryableWhoami = live.host
      .waitFor(() => live.host.link.frames.find((f) => f.t === 'rpc' && f.op === 'caller.whoami'))
      .then((rpc) => {
        live.host.send({
          t: 'rpc.res',
          id: rpc.id,
          ok: false,
          error: { code: 'host_unreachable', message: 'temporary outage', retryable: true },
        });
      });
    expect(await cHelloFirst.sendAndWait({ id: 'h1', type: 'session.hello', token: tokA })).toMatchObject({
      id: 'h1',
      ok: false,
      error: { code: 'host_unreachable', retryable: true },
    });
    await retryableWhoami;
    expect(await cHelloFirst.sendAndWait({ id: 'h2', type: 'session.challenge' })).toMatchObject({
      id: 'h2',
      ok: false,
      error: { code: 'forbidden', message: 'cannot mix session.hello with process proof', retryable: false },
    });
    expect(await cHelloFirst.sendAndWait({ id: 'h3', type: 'session.prove', nonce: `aioc_${'1'.repeat(32)}`, pid: 10 })).toMatchObject({
      id: 'h3',
      ok: false,
      error: { code: 'forbidden', message: 'cannot mix session.hello with process proof', retryable: false },
    });

    // 2. session.challenge -> session.hello -> second session.hello is still forbidden (sticky attemptedChallenge)
    const cChalFirst = await connectClient(srv.path);
    CLEANUP.push(() => cChalFirst.close());
    expect((await cChalFirst.sendAndWait({ id: 'c1', type: 'session.challenge' })).ok).toBe(true);
    expect(await cChalFirst.sendAndWait({ id: 'c2', type: 'session.hello', token: tokA })).toMatchObject({
      id: 'c2',
      ok: false,
      error: { code: 'forbidden', message: 'cannot mix session.hello with process proof', retryable: false },
    });
    expect(await cChalFirst.sendAndWait({ id: 'c3', type: 'session.hello', token: tokA })).toMatchObject({
      id: 'c3',
      ok: false,
      error: { code: 'forbidden', message: 'cannot mix session.hello with process proof', retryable: false },
    });
  });

  it('enforces 20/min default challenge rate limit, challengeLimitPerMin window reset, and one-in-flight proof (rate_limited, retryable: true) #RF-18', async () => {
    const base = tmp('aio-reach-rate-');
    CLEANUP.push(() => rmSync(base, { recursive: true, force: true }));
    const live = await setupLiveHost(base);

    // Part 1: Default 20 challenges/min across the reach server
    let nowDefault = 5_000_000;
    const baseDefault = join(base, 'default-limit');
    mkdirSync(baseDefault, { recursive: true });
    const srvDefault = await startReachServer(baseDefault, new Map([[HOST_ID, live.dialer]]), {
      observeEnabled: true,
      hosts: new Map([[HOST_ID, live.witnessHost]]),
      now: () => nowDefault,
      prove: async () => ({ ok: false, code: 'unmapped', message: 'unused', retryable: false }),
    });

    const cRate = await connectClient(srvDefault.path);
    CLEANUP.push(() => cRate.close());
    for (let i = 0; i < 20; i += 1) {
      nowDefault += 1000;
      const res = await cRate.sendAndWait({ id: `d_${i}`, type: 'session.challenge' });
      expect(res.ok).toBe(true);
    }
    // 21st within 60s of the first challenge -> rate_limited (retryable: true), saying when to retry:
    // the earliest challenge (5_001_000) leaves the window at 5_061_000, 41 s after now (5_020_000).
    expect(await cRate.sendAndWait({ id: 'd_20', type: 'session.challenge' })).toMatchObject({
      id: 'd_20',
      ok: false,
      error: { code: 'rate_limited', retryable: true, message: expect.stringMatching(/\(20 a minute\); retry in 41 s$/), detail: { retryAt: 5_061_000, retryAfterMs: 41_000 } },
    });
    // Advance past 60_000ms from the earliest challenge (5_001_000 + 60_000 = 5_061_000) -> window slides open
    nowDefault = 5_061_000;
    expect((await cRate.sendAndWait({ id: 'd_21', type: 'session.challenge' })).ok).toBe(true);

    // Part 2: Custom challengeLimitPerMin + one-in-flight proof
    let nowCustom = 8_000_000;
    let proveCalls = 0;
    let releaseFirstProve: (() => void) | undefined;
    const firstProveGate = new Promise<void>((res) => {
      releaseFirstProve = res;
    });
    const baseCustom = join(base, 'custom-limit');
    mkdirSync(baseCustom, { recursive: true });
    const srvCustom = await startReachServer(baseCustom, new Map([[HOST_ID, live.dialer]]), {
      observeEnabled: true,
      hosts: new Map([[HOST_ID, live.witnessHost]]),
      now: () => nowCustom,
      challengeLimitPerMin: 2,
      prove: async () => {
        proveCalls += 1;
        if (proveCalls === 1) await firstProveGate;
        return { ok: true, ref: 'obs_1', nativeId: 'nat-1', kind: 'claude-code', anchor: 'pid:10:100', scanRev: 1 };
      },
    });

    const c1 = await connectClient(srvCustom.path);
    const c2 = await connectClient(srvCustom.path);
    CLEANUP.push(() => c1.close(), () => c2.close());

    const n1 = (await c1.sendAndWait({ id: 'c1', type: 'session.challenge' })).value.nonce as string;
    const n2 = (await c2.sendAndWait({ id: 'c2', type: 'session.challenge' })).value.nonce as string;
    expect(await c2.sendAndWait({ id: 'c3_over', type: 'session.challenge' })).toMatchObject({
      id: 'c3_over',
      ok: false,
      error: { code: 'rate_limited', retryable: true },
    });

    // Start c1's prove (pauses on firstProveGate); c2's concurrent prove gets rate_limited immediately.
    const c1ProvePromise = c1.sendAndWait({ id: 'p1', type: 'session.prove', nonce: n1, pid: 10 });
    while (proveCalls < 1) await new Promise((r) => setTimeout(r, 10));
    expect(await c2.sendAndWait({ id: 'p2', type: 'session.prove', nonce: n2, pid: 11 })).toMatchObject({
      id: 'p2',
      ok: false,
      error: { code: 'rate_limited', retryable: true },
    });
    expect(proveCalls).toBe(1);

    // Complete c1's prove
    const whoami1 = live.host
      .waitFor(() => live.host.link.frames.find((f) => f.t === 'rpc' && f.op === 'caller.whoami'))
      .then((rpc) => {
        live.host.send({ t: 'rpc.res', id: rpc.id, ok: true, value: { session: 'observe:m/nat-1', agent: 'observe', machine: 'box', scope: 'session', isolated: false } });
      });
    releaseFirstProve!();
    await whoami1;
    expect(await c1ProvePromise).toMatchObject({ id: 'p1', ok: true });

    // Advance window so another challenge is allowed and verify proveInFlight was cleared.
    nowCustom += 60_000;
    const c3 = await connectClient(srvCustom.path);
    CLEANUP.push(() => c3.close());
    const n3 = (await c3.sendAndWait({ id: 'c4', type: 'session.challenge' })).value.nonce as string;
    const whoami2 = live.host
      .waitFor(() => live.host.link.frames.filter((f) => f.t === 'rpc' && f.op === 'caller.whoami')[1])
      .then((rpc) => {
        live.host.send({ t: 'rpc.res', id: rpc.id, ok: true, value: { session: 'observe:m/nat-1', agent: 'observe', machine: 'box', scope: 'session', isolated: false } });
      });
    expect(await c3.sendAndWait({ id: 'p3', type: 'session.prove', nonce: n3, pid: 12 })).toMatchObject({ id: 'p3', ok: true });
    await whoami2;
    expect(proveCalls).toBe(2);
  });

  it('closes witnessed connection with unauthorized when isAnchorLive returns false without forwarding to host #RF-18', async () => {
    const base = tmp('aio-reach-liveness-');
    CLEANUP.push(() => rmSync(base, { recursive: true, force: true }));
    const live = await setupLiveHost(base);

    const anchorValue = 'pid:4242:1796000000';
    let anchorLive = true;
    const checkedAnchors: string[] = [];

    const srv = await startReachServer(base, new Map([[HOST_ID, live.dialer]]), {
      observeEnabled: true,
      hosts: new Map([[HOST_ID, live.witnessHost]]),
      isAnchorLive: (anchor) => {
        checkedAnchors.push(anchor);
        return anchorLive;
      },
      prove: async () => ({
        ok: true,
        ref: 'obs_4242',
        nativeId: 'nat-4242',
        kind: 'claude-code',
        anchor: anchorValue,
        scanRev: 1,
      }),
    });

    const client = await connectClient(srv.path);
    CLEANUP.push(() => client.close());

    const nonce = (await client.sendAndWait({ id: 'ch', type: 'session.challenge' })).value.nonce as string;
    const whoamiDone = live.host
      .waitFor(() => live.host.link.frames.find((f) => f.t === 'rpc' && f.op === 'caller.whoami'))
      .then((rpc) => {
        live.host.send({ t: 'rpc.res', id: rpc.id, ok: true, value: { session: 'observe:m/nat-4242', agent: 'observe', machine: 'box', scope: 'session', isolated: false } });
      });
    expect(await client.sendAndWait({ id: 'pr', type: 'session.prove', nonce, pid: 10 })).toMatchObject({ id: 'pr', ok: true });
    await whoamiDone;

    // Live anchor -> forwarded normally
    const tellDone = live.host
      .waitFor(() => live.host.link.frames.find((f) => f.t === 'rpc' && f.op === 'session.tell'))
      .then((rpc) => {
        live.host.send({ t: 'rpc.res', id: rpc.id, ok: true, value: { delivered: true } });
      });
    expect(await client.sendAndWait({ id: 't_live', type: 'session.tell', target: 's:1', line: 'ok' })).toMatchObject({
      id: 't_live',
      ok: true,
    });
    await tellDone;
    expect(checkedAnchors).toEqual([anchorValue]);

    // Dead anchor -> returns unauthorized: the terminal agent ended, closes socket, never forwards to host
    anchorLive = false;
    const rpcsBefore = live.host.link.frames.filter((f) => f.t === 'rpc').length;
    const deadRes = await client.sendAndWait({ id: 't_dead', type: 'session.tell', target: 's:1', line: 'late' });
    await client.waitClosed();
    expect(deadRes).toEqual({
      v: PROTOCOL_VERSION,
      type: 'result',
      id: 't_dead',
      ok: false,
      error: { code: 'unauthorized', message: 'the terminal agent ended', retryable: false },
    });
    expect(checkedAnchors).toEqual([anchorValue, anchorValue]);
    expect(live.host.link.frames.filter((f) => f.t === 'rpc')).toHaveLength(rpcsBefore);
  });

  it('returns unsupported when observe is disabled or host lacks agent.rpc.as, and ambiguous_host when >1 host dialer is configured #RF-18', async () => {
    const base = tmp('aio-reach-caps-');
    CLEANUP.push(() => rmSync(base, { recursive: true, force: true }));

    // 1. observeEnabled: false -> unsupported (token session.hello still works)
    const liveA = await setupLiveHost(base, { hostId: HOST_ID, sub: 'ha' });
    const d1 = join(base, 's1');
    mkdirSync(d1, { recursive: true });
    let obsOn = false;
    let proveCalls = 0;
    const srvObsOff = await startReachServer(d1, new Map([[HOST_ID, liveA.dialer]]), {
      observeEnabled: () => obsOn,
      hosts: new Map([[HOST_ID, liveA.witnessHost]]),
      prove: async () => {
        proveCalls += 1;
        return { ok: false, code: 'unmapped', message: 'should not run', retryable: false };
      },
    });
    const cOff = await connectClient(srvObsOff.path);
    CLEANUP.push(() => cOff.close());
    expect(await cOff.sendAndWait({ id: 'u1', type: 'session.challenge' })).toMatchObject({
      id: 'u1',
      ok: false,
      error: { code: 'unsupported', retryable: false },
    });
    // Also verify flipping observeEnabled false between challenge and prove returns unsupported without invoking prove.
    obsOn = true;
    const nonceFlip = (await cOff.sendAndWait({ id: 'u2', type: 'session.challenge' })).value.nonce as string;
    obsOn = false;
    expect(await cOff.sendAndWait({ id: 'u3', type: 'session.prove', nonce: nonceFlip, pid: 10 })).toMatchObject({
      id: 'u3',
      ok: false,
      error: { code: 'unsupported', retryable: false },
    });
    expect(proveCalls).toBe(0);

    // Token-mode session.hello still works on a fresh connection even when observe is disabled.
    const cTok = await connectClient(srvObsOff.path);
    CLEANUP.push(() => cTok.close());
    const tokWhoami = liveA.host
      .waitFor(() => liveA.host.link.frames.find((f) => f.t === 'rpc' && f.op === 'caller.whoami'))
      .then((rpc) => {
        liveA.host.send({ t: 'rpc.res', id: rpc.id, ok: true, value: { session: 's:tok', agent: 'a', machine: 'box', scope: 'session', isolated: false } });
      });
    expect(await cTok.sendAndWait({ id: 'u4', type: 'session.hello', token: `aios_${HOST_ID}_${'T'.repeat(43)}` })).toMatchObject({
      id: 'u4',
      ok: true,
      value: { session: 's:tok' },
    });
    await tokWhoami;

    // 2. Host did not advertise agent.rpc.as -> unsupported
    const liveOld = await setupLiveHost(base, { hostId: HOST_ID, sub: 'hold', features: [EXEC_HOST_FEATURES.respond] });
    const d2 = join(base, 's2');
    mkdirSync(d2, { recursive: true });
    const srvNoFeature = await startReachServer(d2, new Map([[HOST_ID, liveOld.dialer]]), {
      observeEnabled: true,
      hosts: new Map([[HOST_ID, liveOld.witnessHost]]),
      prove: async () => ({ ok: false, code: 'unmapped', message: 'should not run', retryable: false }),
    });
    const cOld = await connectClient(srvNoFeature.path);
    CLEANUP.push(() => cOld.close());
    expect(await cOld.sendAndWait({ id: 'f1', type: 'session.challenge' })).toMatchObject({
      id: 'f1',
      ok: false,
      error: { code: 'unsupported', retryable: false },
    });

    // 3. >1 host dialer configured -> ambiguous_host
    const liveB = await setupLiveHost(base, { hostId: HOST_B, sub: 'hb' });
    const d3 = join(base, 's3');
    mkdirSync(d3, { recursive: true });
    const srvMulti = await startReachServer(
      d3,
      new Map([
        [HOST_ID, liveA.dialer],
        [HOST_B, liveB.dialer],
      ]),
      {
        observeEnabled: true,
        hosts: new Map([
          [HOST_ID, liveA.witnessHost],
          [HOST_B, liveB.witnessHost],
        ]),
        prove: async () => ({ ok: false, code: 'unmapped', message: 'should not run', retryable: false }),
      },
    );
    const cMulti = await connectClient(srvMulti.path);
    CLEANUP.push(() => cMulti.close());
    expect(await cMulti.sendAndWait({ id: 'a1', type: 'session.challenge' })).toMatchObject({
      id: 'a1',
      ok: false,
      error: { code: 'ambiguous_host', retryable: false },
    });

    // 4. Disconnected dialer -> host_unreachable (retryable: true)
    const liveDown = await setupLiveHost(base, { hostId: HOST_ID, sub: 'hdown', startDialer: false });
    const d4 = join(base, 's4');
    mkdirSync(d4, { recursive: true });
    const srvDown = await startReachServer(d4, new Map([[HOST_ID, liveDown.dialer]]), {
      observeEnabled: true,
      hosts: new Map([[HOST_ID, liveDown.witnessHost]]),
      prove: async () => ({ ok: false, code: 'unmapped', message: 'should not run', retryable: false }),
    });
    const cDown = await connectClient(srvDown.path);
    CLEANUP.push(() => cDown.close());
    expect(await cDown.sendAndWait({ id: 'hd1', type: 'session.challenge' })).toMatchObject({
      id: 'hd1',
      ok: false,
      error: { code: 'host_unreachable', retryable: true },
    });
  });
});
