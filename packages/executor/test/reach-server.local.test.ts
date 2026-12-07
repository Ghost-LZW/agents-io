import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EXEC_FEATURES, EXEC_RPC_LIMITS, execCid, PROTOCOL_VERSION } from '@agents-io/protocol';
import type { ExecutorConfig, Instance } from '../src/config.js';
import { HostRuntime } from '../src/bindings.js';
import { Journal } from '../src/journal.js';
import { Dialer } from '../src/link.js';
import { reachSocketPath, sessionTokenPath } from '../src/paths.js';
import { ReachServer } from '../src/reach-server.js';
import { FakeHost, HOST_ID, MACHINE_ID, TOKEN, bid, input, run, tmp } from './helpers.js';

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
