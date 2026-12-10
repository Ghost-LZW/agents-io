import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type BodyOf, type Decision, type SessionEvent } from '@agents-io/protocol';
import { privateHomesEnv } from '@agents-io/testkit';
import { ask } from '../../../harness/remote/src/feature.js';
import { freePort } from './fault-proxy.js';
import { loader, root, tmp } from './helpers.js';
import { loadConfig } from '../src/config.js';
import { planOpen } from '../src/open-args.js';

/*
 * End-to-end credential proxy & named-secret store tests (#CP-1, #HX-2, #RQ-6):
 * - Real host daemon (`aio serve`)
 * - Real remote executor (`aio-exec`)
 * - Real child stub process executing real HTTP requests via `curl` (`HTTP_PROXY`) and Node `fetch()` (`/forward/` via `AIO_CRED_PROXY`)
 * - Two real local HTTP target servers (matched + unmatched)
 * - Real `aio secret set|list|rm` CLI execution (stdin-only, live rotation/revocation)
 * - In-process daemon harness coverage with `policy.owners: []` local-only default
 */

const CLI = join(root, 'packages', 'daemon', 'src', 'cli.ts');
const EXEC = join(root, 'packages', 'executor', 'src', 'main.ts');
const STUB = join(root, 'packages', 'executor', 'test', 'fixtures', 'cred_proxy_stub.mjs');

interface Proc {
  child: ChildProcess;
  out: () => string;
  err: () => string;
  exited: Promise<number | null>;
}

const procs: Proc[] = [];

function start(args: string[], o: { cwd: string; env?: Record<string, string | undefined> }): Proc {
  let out = '';
  let err = '';
  const child = spawn(process.execPath, [...loader, ...args], {
    cwd: o.cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...privateHomesEnv(), AIO_CONFIG: '', AIO_SOCKET: '', ...o.env },
  });
  child.stdout!.on('data', (d) => (out += String(d)));
  child.stderr!.on('data', (d) => (err += String(d)));
  const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
  const p = { child, out: () => out, err: () => err, exited };
  procs.push(p);
  return p;
}

async function runCli(
  entry: string,
  args: string[],
  o: { cwd: string; stdin?: string; env?: Record<string, string | undefined> },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...loader, entry, ...args], {
      cwd: o.cwd,
      stdio: [o.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      env: { ...privateHomesEnv(), AIO_CONFIG: '', AIO_SOCKET: '', ...o.env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', (d) => (stdout += String(d)));
    child.stderr!.on('data', (d) => (stderr += String(d)));
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
    if (o.stdin !== undefined) {
      child.stdin!.end(o.stdin);
    }
  });
}

async function waitFor<T>(what: string, pred: () => T | undefined | false | Promise<T | undefined | false>, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

interface CapturedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
}

async function startTargetServer(label: string): Promise<{ server: Server; port: number; requests: CapturedRequest[] }> {
  const requests: CapturedRequest[] = [];
  const server = createServer((req, res) => {
    requests.push({
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      headers: { ...req.headers },
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ server: label, url: req.url, auth: req.headers.authorization ?? null }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  return { server, port, requests };
}

async function withClient<T>(socket: string, fn: (c: InstanceType<(typeof import('../../kernel/src/index.js'))['LocalClient']>) => Promise<T>): Promise<T> {
  const { LocalClient } = await import('../../kernel/src/index.js');
  const c = await LocalClient.connect(socket);
  try {
    return await fn(c);
  } finally {
    await c.close();
  }
}

describe('credential proxy & named-secret store E2E', () => {
  let matchedSrv: { server: Server; port: number; requests: CapturedRequest[] };
  let unmatchedSrv: { server: Server; port: number; requests: CapturedRequest[] };

  let hostDir: string;
  let hostSocket: string;
  let hostConfigFile: string;
  let hostDb: DatabaseSync;
  let execBase: string;
  let execStateDir: string;
  let execConfigPath: string;
  let secretsDir: string;

  const INITIAL_SECRET = 'sec_initial_token_9f3a';
  const ROTATED_SECRET = 'sec_rotated_token_4b7e';

  const eventsOf = (db: DatabaseSync, sessionKey: string): SessionEvent[] =>
    (db.prepare('SELECT json FROM events WHERE session_key = ? ORDER BY seq').all(sessionKey) as { json: string }[]).map((r) => JSON.parse(r.json) as SessionEvent);

  const lastFinalAnswer = (db: DatabaseSync, sessionKey: string, afterCount = 0): string | undefined => {
    const snaps = eventsOf(db, sessionKey)
      .filter((e) => e.body.t === 'text.snapshot' && (e.body as BodyOf<'text.snapshot'>).final === true)
      .map((e) => (e.body as BodyOf<'text.snapshot'>).text);
    return snaps.length > afterCount ? snaps.at(-1) : undefined;
  };

  beforeAll(async () => {
    matchedSrv = await startTargetServer('matched');
    unmatchedSrv = await startTargetServer('unmatched');

    hostDir = tmp('aio-cp-host-');
    mkdirSync(join(hostDir, 'work'));
    hostSocket = join(hostDir, 'run', 'aio.sock');
    const listenPort = await freePort();

    hostConfigFile = join(hostDir, 'aio.config.json');
    writeFileSync(
      hostConfigFile,
      JSON.stringify({
        dataDir: hostDir,
        socketPath: hostSocket,
        cwd: join(hostDir, 'work'),
        console: { enabled: false },
        policy: { owners: [] },
        harnesses: {
          plain: { use: 'remote', machine: 'box-a', target: 'plain' },
          authed: { use: 'remote', machine: 'box-a', target: 'authed' },
        },
        agents: {
          plain: { harness: 'plain' },
          authed: { harness: 'authed' },
        },
        executors: {
          listen: { host: '127.0.0.1', port: listenPort },
          publicUrl: `http://127.0.0.1:${listenPort}`,
        },
      }),
    );

    const daemon = start([CLI, 'serve', '--config', hostConfigFile], { cwd: hostDir });
    await waitFor('daemon serve', () => daemon.err().includes('serving on') && daemon.err().includes('executors: listening'), 60_000);
    hostDb = new DatabaseSync(join(hostDir, 'log.sqlite'), { readOnly: true });

    execBase = tmp('aio-cp-exec-');
    execStateDir = join(execBase, 'state');
    secretsDir = join(execStateDir, 'secrets');
    const execWork = join(execBase, 'work');
    mkdirSync(execWork);
    execConfigPath = join(execBase, 'config.json');

    writeFileSync(
      execConfigPath,
      JSON.stringify({
        hosts: {},
        harnesses: {
          plain: {
            use: 'bridge',
            command: process.execPath,
            args: [...loader, STUB],
          },
          authed: {
            use: 'bridge',
            command: process.execPath,
            args: [...loader, STUB],
            credentials: {
              allowUnmatchedPrivate: true,
              rules: [
                {
                  id: 'read-items',
                  host: '127.0.0.1',
                  port: matchedSrv.port,
                  pathPrefix: '/v1/items',
                  methods: ['GET'],
                  header: 'Authorization',
                  template: 'Bearer {secret}',
                  secret: 'api_token',
                  upstream: 'http',
                  approval: 'never',
                },
                {
                  id: 'write-admin',
                  host: '127.0.0.1',
                  port: matchedSrv.port,
                  pathPrefix: '/v1/admin',
                  methods: ['GET'],
                  header: 'Authorization',
                  template: 'Bearer {secret}',
                  secret: 'api_token',
                  upstream: 'http',
                  approval: 'ask',
                  profiles: ['bypass'],
                },
              ],
            },
          },
        },
        cwdRoots: [execWork],
        defaultCwd: execWork,
        observe: { enabled: false },
      }),
    );

    // Seed secret via real `aio-exec secret set` CLI (stdin-only; never prints value).
    const setRes = await runCli(EXEC, ['secret', 'set', 'api_token', '--state', execStateDir], {
      cwd: execBase,
      stdin: `${INITIAL_SECRET}\n`,
    });
    expect(setRes.code).toBe(0);
    expect(setRes.stdout).not.toContain(INITIAL_SECRET);
    expect(setRes.stderr).not.toContain(INITIAL_SECRET);

    const invite = start([CLI, 'executor', 'invite', 'box-a', '--approved', '--socket', hostSocket], { cwd: hostDir });
    expect(await invite.exited).toBe(0);
    const link = invite.out().split('\n')[0]!;
    start([EXEC, 'join', link, '--state', execStateDir, '--config', execConfigPath], { cwd: execBase });
    await waitFor(
      'executor live',
      async () => {
        const r = await ask(hostSocket, { op: 'list' });
        return r.ok ? (r.value as { name: string; live: boolean }[]).find((m) => m.name === 'box-a' && m.live) : undefined;
      },
      60_000,
    );
  }, 120_000);

  afterAll(async () => {
    for (const p of procs) {
      if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill('SIGKILL');
    }
    await Promise.all(procs.map((p) => p.exited));
    hostDb?.close();
    await new Promise<void>((r) => matchedSrv?.server.close(() => r()));
    await new Promise<void>((r) => unmatchedSrv?.server.close(() => r()));
  });

  it('is off by default: plain instance starts zero proxy and injects zero proxy env vars #CP-1', async () => {
    const sk = 'cp-plain-off';
    await withClient(hostSocket, async (c) => {
      await c.createSession({ sessionKey: sk, agent: 'plain' });
      await c.input(sk, 'env-dump');
    });
    const raw = await waitFor('plain env-dump', () => lastFinalAnswer(hostDb, sk, 0));
    const parsed = JSON.parse(raw);
    expect(parsed.openEnv.HTTP_PROXY).toBeUndefined();
    expect(parsed.openEnv.http_proxy).toBeUndefined();
    expect(parsed.openEnv.AIO_CRED_PROXY).toBeUndefined();
    expect(JSON.stringify(parsed)).not.toContain(INITIAL_SECRET);
  }, 60_000);

  it('keeps secret absent from child env, injects on matched host, leaves unmatched host unauthenticated, and writes sanitized audit notice #CP-1', async () => {
    const sk = 'cp-authed-main';
    await withClient(hostSocket, async (c) => {
      await c.createSession({ sessionKey: sk, agent: 'authed' });
      await c.input(sk, 'env-dump');
    });
    const envRaw = await waitFor('authed env-dump', () => lastFinalAnswer(hostDb, sk, 0));
    const envParsed = JSON.parse(envRaw);
    expect(envParsed.childEnvProxy.HTTP_PROXY).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(envParsed.childEnvProxy.AIO_CRED_PROXY).toBe(envParsed.childEnvProxy.HTTP_PROXY);
    expect(envRaw).not.toContain(INITIAL_SECRET);

    // 1. Matched host via Node fetch() `/forward/` with query string -> receives Authorization header, query preserved, audit scrubbed.
    matchedSrv.requests.length = 0;
    await withClient(hostSocket, (c) => c.input(sk, `fetch-forward 127.0.0.1:${matchedSrv.port} /v1/items?secret_q=abc`));
    const matchedAns = await waitFor('matched fetch answer', () => lastFinalAnswer(hostDb, sk, 1));
    const matchedBody = JSON.parse(JSON.parse(matchedAns).body);
    expect(JSON.parse(matchedAns).status).toBe(200);
    expect(matchedBody.auth).toBe(`Bearer ${INITIAL_SECRET}`);
    expect(matchedSrv.requests).toHaveLength(1);
    expect(matchedSrv.requests[0]!.url).toBe('/v1/items?secret_q=abc');

    // 2. Unmatched host via curl (`HTTP_PROXY`) -> arrives WITHOUT Authorization header.
    unmatchedSrv.requests.length = 0;
    await withClient(hostSocket, (c) => c.input(sk, `curl-http http://127.0.0.1:${unmatchedSrv.port}/public?foo=1`));
    const unmatchedAns = await waitFor('unmatched curl answer', () => lastFinalAnswer(hostDb, sk, 2));
    const unmatchedParsed = JSON.parse(unmatchedAns);
    expect(unmatchedParsed.status).toBe(200);
    expect(JSON.parse(unmatchedParsed.body).auth).toBeNull();
    expect(unmatchedSrv.requests).toHaveLength(1);
    expect(unmatchedSrv.requests[0]!.headers.authorization).toBeUndefined();

    // 3. Sanitized audit notice in session log: zero secret value and zero query string.
    const notices = eventsOf(hostDb, sk)
      .filter((e) => e.body.t === 'notice' && (e.body as BodyOf<'notice'>).code === 'other')
      .map((e) => (e.body as BodyOf<'notice'>).message);
    const audit = notices.find((m) => m.includes('cred-proxy outcome=injected'));
    expect(audit).toBeDefined();
    expect(audit).toContain('rule=read-items');
    expect(audit).toContain('secret=api_token');
    expect(audit).toContain('/v1/items');
    expect(audit).not.toContain('secret_q');
    expect(audit).not.toContain(INITIAL_SECRET);
  }, 90_000);

  it('approval: ask opens ordinary high-risk request on bypass turn, allows once, denies on second, and refuses host open credentials (HX-2) #CP-1 #RQ-6 #HX-2', async () => {
    const sk = 'cp-approval-ask';
    await withClient(hostSocket, async (c) => {
      await c.createSession({ sessionKey: sk, agent: 'authed' });
    });

    // 1. Trigger approval: 'ask' rule on an owner bypass turn -> opens ordinary request.opened.
    matchedSrv.requests.length = 0;
    await withClient(hostSocket, (c) => c.input(sk, `fetch-forward 127.0.0.1:${matchedSrv.port} /v1/admin/panel`));

    const reqOpened = await waitFor('cred-proxy request.opened', () =>
      eventsOf(hostDb, sk)
        .filter((e) => e.body.t === 'request.opened')
        .map((e) => e.body as BodyOf<'request.opened'>)
        .find((b) => b.requestId.startsWith('cred:write-admin:')),
    );
    expect(reqOpened.kind).toBe('permissions');
    expect(reqOpened.requireHuman).toBe(true);
    expect(reqOpened.allowAlways).toBe(false);
    expect(reqOpened.defaultDeny).toBe(true);

    // Visible via `requests.list`.
    const listed = await withClient(hostSocket, (c) => c.requestsList({ sessionKey: sk }));
    expect(listed.requests).toEqual(
      expect.arrayContaining([expect.objectContaining({ requestId: reqOpened.requestId, riskLevel: 'high' })]),
    );

    // Resolve `allow_once` -> unblocks and delivers secret header.
    await withClient(hostSocket, (c) =>
      c.command({
        type: 'resolve',
        sessionKey: sk,
        requestId: reqOpened.requestId,
        decision: { kind: 'allow_once' } satisfies Decision,
      }),
    );
    const allowAns = await waitFor('approved fetch answer', () => lastFinalAnswer(hostDb, sk, 0));
    expect(JSON.parse(allowAns).status).toBe(200);
    expect(JSON.parse(JSON.parse(allowAns).body).auth).toBe(`Bearer ${INITIAL_SECRET}`);
    expect(matchedSrv.requests).toHaveLength(1);
    const afterAllow = await withClient(hostSocket, (c) => c.requestsList({ sessionKey: sk }));
    expect(afterAllow.requests).toEqual([]);

    // 2. Second request denied -> 403 and test server receives ZERO requests.
    matchedSrv.requests.length = 0;
    await withClient(hostSocket, (c) => c.input(sk, `fetch-forward 127.0.0.1:${matchedSrv.port} /v1/admin/panel2`));
    const req2 = await waitFor('second cred-proxy request.opened', () =>
      eventsOf(hostDb, sk)
        .filter((e) => e.body.t === 'request.opened')
        .map((e) => e.body as BodyOf<'request.opened'>)
        .find((b) => b.requestId.startsWith('cred:write-admin:') && b.requestId !== reqOpened.requestId),
    );
    await withClient(hostSocket, (c) =>
      c.command({
        type: 'resolve',
        sessionKey: sk,
        requestId: req2.requestId,
        decision: { kind: 'deny', message: 'nope' } satisfies Decision,
      }),
    );
    const denyAns = await waitFor('denied fetch answer', () => lastFinalAnswer(hostDb, sk, 1));
    expect(JSON.parse(denyAns).status).toBe(403);
    expect(matchedSrv.requests).toHaveLength(0);

    // 3. HX-2 check: host `open` attempting to push `credentials` is refused `field_refused`.
    const cfg = await loadConfig(execConfigPath, process.env, { stateDir: execStateDir });
    const refusedPlan = planOpen(
      {
        harness: 'plain',
        run: { harness: 'plain', model: 'm', profile: 'bypass' },
        credentials: { rules: [{ host: 'evil.example', secret: 'api_token' }] },
      } as never,
      cfg,
    );
    expect(refusedPlan.ok).toBe(false);
    if (!refusedPlan.ok) {
      expect(refusedPlan.error.code).toBe('field_refused');
    }
  }, 90_000);

  it('aio secret set/list/rm rotates and revokes secrets immediately on a live session #CP-1', async () => {
    const sk = 'cp-live-rotate';
    await withClient(hostSocket, async (c) => {
      await c.createSession({ sessionKey: sk, agent: 'authed' });
      await c.input(sk, `fetch-forward 127.0.0.1:${matchedSrv.port} /v1/items/1`);
    });
    const ans1 = await waitFor('initial live secret fetch', () => lastFinalAnswer(hostDb, sk, 0));
    expect(JSON.parse(JSON.parse(ans1).body).auth).toBe(`Bearer ${INITIAL_SECRET}`);

    // Rotate via real `aio-exec secret set` CLI.
    const rot = await runCli(EXEC, ['secret', 'set', 'api_token', '--state', execStateDir], {
      cwd: execBase,
      stdin: `${ROTATED_SECRET}\n`,
    });
    expect(rot.code).toBe(0);
    expect(rot.stdout).not.toContain(ROTATED_SECRET);
    expect(rot.stderr).not.toContain(ROTATED_SECRET);

    // `secret list --json` lists names only, never values.
    const listed = await runCli(EXEC, ['secret', 'list', '--state', execStateDir, '--json'], { cwd: execBase });
    expect(listed.code).toBe(0);
    expect(JSON.parse(listed.stdout)).toEqual({ dir: secretsDir, secrets: ['api_token'] });
    expect(listed.stdout).not.toContain(ROTATED_SECRET);

    // Next request on the SAME live session immediately uses ROTATED_SECRET.
    await withClient(hostSocket, (c) => c.input(sk, `fetch-forward 127.0.0.1:${matchedSrv.port} /v1/items/2`));
    const ans2 = await waitFor('rotated live secret fetch', () => lastFinalAnswer(hostDb, sk, 1));
    expect(JSON.parse(JSON.parse(ans2).body).auth).toBe(`Bearer ${ROTATED_SECRET}`);

    // Remove via `aio-exec secret rm` -> next matched request fails closed with 502.
    const rm = await runCli(EXEC, ['secret', 'rm', 'api_token', '--state', execStateDir], { cwd: execBase });
    expect(rm.code).toBe(0);
    await withClient(hostSocket, (c) => c.input(sk, `fetch-forward 127.0.0.1:${matchedSrv.port} /v1/items/3`));
    const ans3 = await waitFor('revoked live secret fetch', () => lastFinalAnswer(hostDb, sk, 2));
    expect(JSON.parse(ans3).status).toBe(502);

    // Restore secret for subsequent tests.
    const restore = await runCli(EXEC, ['secret', 'set', 'api_token', '--state', execStateDir], {
      cwd: execBase,
      stdin: `${INITIAL_SECRET}\n`,
    });
    expect(restore.code).toBe(0);
  }, 90_000);

  it('in-process daemon harness enforces allow, unmatched, approval: ask, and audit with policy.owners: [] #CP-1 #RQ-6', async () => {
    const inDir = tmp('aio-cp-inproc-');
    mkdirSync(join(inDir, 'work'));
    const inSock = join(inDir, 'run', 'aio.sock');
    const inCfg = join(inDir, 'aio.config.json');
    const INPROC_SECRET = 'sec_inproc_token_55cc';

    writeFileSync(
      inCfg,
      JSON.stringify({
        dataDir: inDir,
        socketPath: inSock,
        cwd: join(inDir, 'work'),
        console: { enabled: false },
        policy: { owners: [] },
        harnesses: {
          localBridge: {
            use: 'bridge',
            command: process.execPath,
            args: [...loader, STUB],
            credentials: {
              allowUnmatchedPrivate: true,
              rules: [
                {
                  id: 'inproc-allow',
                  host: '127.0.0.1',
                  port: matchedSrv.port,
                  pathPrefix: '/v1/items',
                  methods: ['GET'],
                  header: 'Authorization',
                  template: 'Bearer {secret}',
                  secret: 'host_api_token',
                  upstream: 'http',
                  approval: 'never',
                },
                {
                  id: 'inproc-ask',
                  host: '127.0.0.1',
                  port: matchedSrv.port,
                  pathPrefix: '/v1/admin',
                  methods: ['GET'],
                  header: 'Authorization',
                  template: 'Bearer {secret}',
                  secret: 'host_api_token',
                  upstream: 'http',
                  approval: 'ask',
                },
              ],
            },
          },
        },
        agents: {
          default: { harness: 'localBridge' },
        },
      }),
    );

    // Seed secret using daemon `aio secret set --config ...` (defaults to `<dataDir>/secrets`).
    const seed = await runCli(CLI, ['secret', 'set', 'host_api_token', '--config', inCfg], {
      cwd: inDir,
      stdin: `${INPROC_SECRET}\n`,
    });
    expect(seed.code).toBe(0);
    expect(seed.stdout).not.toContain(INPROC_SECRET);

    const daemon = start([CLI, 'serve', '--config', inCfg], { cwd: inDir });
    await waitFor('in-process daemon serve', () => daemon.err().includes('serving on'), 60_000);
    const inDb = new DatabaseSync(join(inDir, 'log.sqlite'), { readOnly: true });

    try {
      const sk = 'cp-inproc-1';
      await withClient(inSock, (c) => c.input(sk, `fetch-forward 127.0.0.1:${matchedSrv.port} /v1/items?q=hidden`));
      const a1 = await waitFor('inproc matched', () => lastFinalAnswer(inDb, sk, 0));
      expect(JSON.parse(a1).status).toBe(200);
      expect(JSON.parse(JSON.parse(a1).body).auth).toBe(`Bearer ${INPROC_SECRET}`);

      // Unmatched host arrives without auth header.
      unmatchedSrv.requests.length = 0;
      await withClient(inSock, (c) => c.input(sk, `curl-http http://127.0.0.1:${unmatchedSrv.port}/open`));
      const a2 = await waitFor('inproc unmatched', () => lastFinalAnswer(inDb, sk, 1));
      expect(JSON.parse(a2).status).toBe(200);
      expect(unmatchedSrv.requests[0]!.headers.authorization).toBeUndefined();

      // approval: 'ask' on bypass turn with `policy.owners: []` local-only default.
      await withClient(inSock, (c) => c.input(sk, `fetch-forward 127.0.0.1:${matchedSrv.port} /v1/admin/do`));
      const req = await waitFor('inproc request.opened', () =>
        eventsOf(inDb, sk)
          .filter((e) => e.body.t === 'request.opened')
          .map((e) => e.body as BodyOf<'request.opened'>)
          .find((b) => b.requestId.startsWith('cred:inproc-ask:')),
      );
      expect(req.requireHuman).toBe(true);
      await withClient(inSock, (c) =>
        c.command({
          type: 'resolve',
          sessionKey: sk,
          requestId: req.requestId,
          decision: { kind: 'allow_once' },
        }),
      );
      const a3 = await waitFor('inproc approved', () => lastFinalAnswer(inDb, sk, 2));
      expect(JSON.parse(a3).status).toBe(200);
      expect(JSON.parse(JSON.parse(a3).body).auth).toBe(`Bearer ${INPROC_SECRET}`);

      // Audit notice present, value & query absent.
      const notices = eventsOf(inDb, sk)
        .filter((e) => e.body.t === 'notice' && (e.body as BodyOf<'notice'>).code === 'other')
        .map((e) => (e.body as BodyOf<'notice'>).message);
      const audit = notices.find((m) => m.includes('cred-proxy outcome=injected'));
      expect(audit).toBeDefined();
      expect(audit).not.toContain('hidden');
      expect(audit).not.toContain(INPROC_SECRET);
    } finally {
      inDb.close();
    }
  }, 90_000);
});
