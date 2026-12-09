import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { PlacementMachine } from '@agents-io/protocol';

/*
 * Real-process E2E suite for native executor listener TLS (`executors.listen.tls`) and private CA
 * trust (`NODE_EXTRA_CA_CERTS`):
 * 1. Missing or wrong CA is refused on join and run with actionable messages (never unverified).
 * 2. Real listener with test root CA + intermediate chain PEM and real executor process that:
 *    - enrols via `aio exec join` (`https://` invite link -> `wss://` config),
 *    - appears in `aio machines` and `aio executor list` with `wss://.../executor`,
 *    - runs a turn and answers queries (`place.check`) over `wss://`,
 *    - is killed and restarted and runs another turn over `wss://`,
 *    - is updated through `aio executor update --wait` pulling its bundle from an `https://`
 *      mirror signed by the same private CA (verifying `NODE_EXTRA_CA_CERTS` covers bundle fetches
 *      and survives two-slot handover).
 * 3. Switching a running deployment from `ws://` to `wss://` on the same host and port preserves
 *    the stored enrolment (no re-join needed) and continues running turns.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..', '..');
const DAEMON_CLI_DIST = join(REPO_ROOT, 'packages', 'daemon', 'dist', 'cli.js');
const EXEC_CLI_DIST = join(REPO_ROOT, 'packages', 'executor', 'dist', 'main.js');

interface BuiltBundle {
  readonly rootDir: string;
  readonly tarballPath: string;
  readonly sha256: string;
  readonly version: string;
}

interface TestPki {
  readonly rootCert: string;
  readonly wrongRootCert: string;
  readonly serverChainCert: string;
  readonly serverKey: string;
  readonly mirrorChainCert: string;
  readonly mirrorKey: string;
}

let suiteDir: string;
let pki: TestPki;
let echoBridgeScript: string;
let bundle010: BuiltBundle;
let bundle020: BuiltBundle;

const trackedProcs: ChildProcess[] = [];
const trackedDirs: string[] = [];
const trackedCleanups: Array<() => Promise<void> | void> = [];

function makeTmpDir(prefix = 'aiotls-'): string {
  const dir = mkdtempSync(join('/tmp', prefix));
  trackedDirs.push(dir);
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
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
  while (Date.now() < killDeadline) {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    await sleep(25);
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

function generateTestPki(dir: string): TestPki {
  const pkiDir = join(dir, 'pki');
  mkdirSync(pkiDir, { recursive: true });
  const rootKey = join(pkiDir, 'root.key');
  const rootCert = join(pkiDir, 'root.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', rootKey, '-out', rootCert, '-days', '2',
    '-subj', '/CN=AioPrivateTestRootCA',
    '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
  ], { stdio: 'ignore' });

  const wrongRootKey = join(pkiDir, 'wrong-root.key');
  const wrongRootCert = join(pkiDir, 'wrong-root.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', wrongRootKey, '-out', wrongRootCert, '-days', '2',
    '-subj', '/CN=WrongPrivateCA',
    '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
  ], { stdio: 'ignore' });

  const interKey = join(pkiDir, 'inter.key');
  const interCsr = join(pkiDir, 'inter.csr');
  const interCert = join(pkiDir, 'inter.pem');
  const interExt = join(pkiDir, 'inter.ext');
  writeFileSync(interExt, 'basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\n');
  execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', interKey, '-out', interCsr, '-subj', '/CN=AioPrivateTestInterCA'], { stdio: 'ignore' });
  execFileSync('openssl', ['x509', '-req', '-in', interCsr, '-CA', rootCert, '-CAkey', rootKey, '-CAcreateserial', '-out', interCert, '-days', '2', '-extfile', interExt], { stdio: 'ignore' });

  const issueLeaf = (name: string, cn: string) => {
    const key = join(pkiDir, `${name}.key`);
    const csr = join(pkiDir, `${name}.csr`);
    const leaf = join(pkiDir, `${name}.leaf.pem`);
    const chain = join(pkiDir, `${name}.chain.pem`);
    const ext = join(pkiDir, `${name}.ext`);
    writeFileSync(ext, 'subjectAltName=IP:127.0.0.1,DNS:localhost\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n');
    execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', csr, '-subj', `/CN=${cn}`], { stdio: 'ignore' });
    execFileSync('openssl', ['x509', '-req', '-in', csr, '-CA', interCert, '-CAkey', interKey, '-CAcreateserial', '-out', leaf, '-days', '2', '-extfile', ext], { stdio: 'ignore' });
    // Leaf first, then intermediate chain.
    writeFileSync(chain, readFileSync(leaf, 'utf8') + '\n' + readFileSync(interCert, 'utf8'));
    chmodSync(key, 0o600);
    return { key, chain };
  };

  const server = issueLeaf('server', 'exec-listener.test');
  const mirror = issueLeaf('mirror', 'bundle-mirror.test');
  return {
    rootCert,
    wrongRootCert,
    serverChainCert: server.chain,
    serverKey: server.key,
    mirrorChainCert: mirror.chain,
    mirrorKey: mirror.key,
  };
}

function makeEchoBridge(dir: string): string {
  const script = join(dir, 'echo-bridge.mjs');
  const bridgeDistUrl = pathToFileURL(join(REPO_ROOT, 'harness', 'jsonl-bridge', 'dist', 'index.js')).href;
  const testkitDistUrl = pathToFileURL(join(REPO_ROOT, 'packages', 'testkit', 'dist', 'index.js')).href;
  writeFileSync(
    script,
    `#!/usr/bin/env node
import { serveHarness } from ${JSON.stringify(bridgeDistUrl)};
import { FakeHarness } from ${JSON.stringify(testkitDistUrl)};

let turnCount = 0;
await serveHarness(() => {
  const fake = new FakeHarness(async (t) => {
    turnCount += 1;
    const text = t.inputs
      .flatMap((i) => i.content)
      .map((c) => (c.type === 'text' ? c.text : ''))
      .join(' ');
    t.emit({ t: 'session.bound', nativeId: 'nat-tls-echo' });
    t.emit({ t: 'text.snapshot', text: 'tls-echo[' + turnCount + ']: ' + text, final: true }, { audience: 'answer' });
  });
  return fake;
});
`,
    { mode: 0o755 },
  );
  chmodSync(script, 0o755);
  return script;
}

function runProc(
  entry: string,
  args: string[],
  env: NodeJS.ProcessEnv = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    AIO_EXEC_PROBATION_MS: '350',
    AIO_KEEPER_HEALTH_INTERVAL_MS: '50',
    AIO_KEEPER_CHANNEL_GRACE_MS: '1000',
    AIO_KEEPER_DRAIN_TIMEOUT_MS: '4000',
    ...env,
  };
  delete childEnv.AIO_CONFIG;
  delete childEnv.AIO_SOCKET;
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [entry, ...args], {
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += String(d)));
    child.stderr.on('data', (d) => (stderr += String(d)));
    child.once('error', rejectRun);
    child.once('exit', (code, signal) => resolveRun({ exitCode: code ?? (signal ? 128 : 1), stdout, stderr }));
  });
}

function startBg(entry: string, args: string[], env: NodeJS.ProcessEnv = {}): { proc: ChildProcess; logs: string[] } {
  const logs: string[] = [];
  const bgHome = env.HOME ? undefined : makeTmpDir('aiotls-home-');
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...(bgHome
      ? {
          HOME: bgHome,
          XDG_STATE_HOME: join(bgHome, 'xdg-state'),
          AIO_EXEC_BIN_DIR: join(bgHome, 'bin'),
        }
      : {}),
    AIO_EXEC_PROBATION_MS: '350',
    AIO_KEEPER_HEALTH_INTERVAL_MS: '50',
    AIO_KEEPER_CHANNEL_GRACE_MS: '1000',
    AIO_KEEPER_DRAIN_TIMEOUT_MS: '4000',
    ...env,
  };
  delete childEnv.AIO_CONFIG;
  delete childEnv.AIO_SOCKET;
  const proc = spawn(process.execPath, [entry, ...args], {
    env: childEnv,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout?.on('data', (d) => logs.push(String(d)));
  proc.stderr?.on('data', (d) => logs.push(String(d)));
  trackedProcs.push(proc);
  return { proc, logs };
}

interface DaemonHandle {
  readonly base: string;
  readonly dataDir: string;
  readonly socketPath: string;
  readonly cfgPath: string;
  readonly execPort: number;
  readonly logs: string[];
  cli(args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  stop(): Promise<void>;
}

async function startDaemon(opts: {
  base?: string;
  execPort?: number;
  tls?: { cert: string; key: string };
  publicUrl?: string;
  hostVersion?: string;
  bundlePath?: string;
  updateUrl?: string;
}): Promise<DaemonHandle> {
  const base = opts.base ?? makeTmpDir('aiotls-d-');
  const dataDir = join(base, 'data');
  const socketPath = join(base, 'd.sock');
  const hostReleaseDir = join(base, 'host-rel');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(hostReleaseDir, { recursive: true });
  writeFileSync(join(hostReleaseDir, 'release.json'), JSON.stringify({ version: opts.hostVersion ?? '0.2.0' }));

  const execPort = opts.execPort ?? (await freePort());
  const cfgPath = join(base, 'aio.config.json');
  const scheme = opts.tls ? 'https' : 'http';
  const publicUrl = opts.publicUrl ?? `${scheme}://127.0.0.1:${execPort}`;
  writeFileSync(
    cfgPath,
    JSON.stringify(
      {
        dataDir,
        socketPath,
        policy: { owners: ['local:owner'] },
        harnesses: {
          'remote-echo': { use: 'remote', machine: 'box-a', target: 'echo', remoteCwd: base },
        },
        agents: {
          box: { harness: 'remote-echo' },
        },
        executors: {
          enabled: true,
          listen: {
            host: '127.0.0.1',
            port: execPort,
            ...(opts.tls ? { tls: opts.tls } : {}),
          },
          publicUrl,
          ...(opts.bundlePath || opts.updateUrl
            ? {
                update: {
                  policy: 'offered',
                  ...(opts.bundlePath ? { bundle: opts.bundlePath } : {}),
                  ...(opts.updateUrl ? { url: opts.updateUrl } : {}),
                },
              }
            : {}),
        },
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );

  const { proc, logs } = startBg(
    DAEMON_CLI_DIST,
    ['serve', '--config', cfgPath, '--socket', socketPath],
    { AIO_SLOT_DIR: hostReleaseDir },
  );

  await until(
    'daemon serve ready',
    () => {
      if (proc.exitCode !== null) return '__EXITED__';
      return existsSync(socketPath) && existsSync(`${socketPath}.token`) && logs.join('').includes('executors: listening on');
    },
    20_000,
    50,
  );
  if (proc.exitCode !== null) {
    throw new Error(`daemon exited early (${proc.exitCode}): ${logs.join('')}`);
  }

  return {
    base,
    dataDir,
    socketPath,
    cfgPath,
    execPort,
    logs,
    cli: (args) => runProc(DAEMON_CLI_DIST, [...args, '--socket', socketPath]),
    stop: () => stopProc(proc),
  };
}

function writeBridgeIntoExecConfig(configPath: string, workDir: string): void {
  const cfg = JSON.parse(readFileSync(configPath, 'utf8')) as {
    hosts: Record<string, { url: string }>;
    harnesses: Record<string, unknown>;
    cwdRoots?: string[];
    defaultCwd?: string;
    observe?: { enabled?: boolean };
  };
  cfg.harnesses = {
    echo: { use: 'bridge', command: process.execPath, args: [echoBridgeScript] },
  };
  cfg.cwdRoots = ['/'];
  cfg.defaultCwd = workDir;
  cfg.observe = { enabled: false };
  writeFileSync(configPath, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
}

describe('executor native TLS + private CA E2E', () => {
  beforeAll(async () => {
    suiteDir = mkdtempSync(join('/tmp', 'aiotls-suite-'));
    pki = generateTestPki(suiteDir);
    echoBridgeScript = makeEchoBridge(suiteDir);

    const buildMod = (await import(
      pathToFileURL(join(REPO_ROOT, 'scripts', 'build-exec-bundle.mjs')).href
    )) as {
      buildExecBundle: (o: { root: string; outDir: string; version: string; skipSmoke?: boolean }) => Promise<{
        tarballPath: string;
        sha256: string;
        version: string;
      }>;
    };

    const prep = async (sub: string, version: string, skipSmoke = false): Promise<BuiltBundle> => {
      const b = await buildMod.buildExecBundle({ root: REPO_ROOT, outDir: join(suiteDir, 'bundles', sub), version, skipSmoke });
      const rootDir = join(suiteDir, 'rel', sub);
      mkdirSync(rootDir, { recursive: true });
      const untar = spawnSync('tar', ['-xzf', b.tarballPath, '-C', rootDir], { encoding: 'utf8' });
      if (untar.status !== 0) throw new Error(`tar -xzf failed: ${untar.stderr}`);
      return { rootDir, tarballPath: b.tarballPath, sha256: b.sha256, version: b.version };
    };

    bundle010 = await prep('v0.1.0', '0.1.0', false);
    bundle020 = await prep('v0.2.0', '0.2.0', true);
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
    if (suiteDir) rmSync(suiteDir, { recursive: true, force: true });
  });

  it('enrols, runs turns, survives restart, updates via private-CA HTTPS mirror over wss://, and refuses missing/wrong CA', async () => {
    // 1. Start a private-CA HTTPS bundle mirror serving bundle020.tar.gz.
    let mirrorHits = 0;
    const mirrorServer = createHttpsServer(
      {
        cert: readFileSync(pki.mirrorChainCert),
        key: readFileSync(pki.mirrorKey),
        minVersion: 'TLSv1.2',
      },
      (req, res) => {
        if (req.url === '/aio-exec-portable.tar.gz') {
          mirrorHits += 1;
          const bytes = readFileSync(bundle020.tarballPath);
          res.writeHead(200, { 'content-type': 'application/gzip', 'content-length': bytes.length });
          res.end(bytes);
          return;
        }
        res.writeHead(404);
        res.end('not found');
      },
    );
    await new Promise<void>((r) => mirrorServer.listen(0, '127.0.0.1', () => r()));
    trackedCleanups.push(() => new Promise<void>((r) => mirrorServer.close(() => r())));
    const mirrorPort = (mirrorServer.address() as { port: number }).port;
    const mirrorUrl = `https://127.0.0.1:${mirrorPort}/aio-exec-portable.tar.gz`;

    // 2. Start real daemon with executors.listen.tls (leaf + intermediate chain).
    const daemon = await startDaemon({
      tls: { cert: pki.serverChainCert, key: pki.serverKey },
      hostVersion: '0.2.0',
      bundlePath: bundle020.tarballPath,
      updateUrl: mirrorUrl,
    });
    const expectedWsUrl = `wss://127.0.0.1:${daemon.execPort}/executor`;

    // 3. Invite link says https://...
    const invRes = await daemon.cli(['executor', 'invite', 'box-a', '--approved']);
    expect(invRes.exitCode, invRes.stderr).toBe(0);
    const inviteLink = invRes.stdout.trim().split('\n')[0]!;
    expect(inviteLink).toMatch(new RegExp(`^https://127\\.0\\.0\\.1:${daemon.execPort}/executor/join/aioi_[a-z2-7]{26}$`));

    const execBase = makeTmpDir('aiotls-ex-');
    const stateDir = join(execBase, 'state');
    const slotsDir = join(execBase, 'slots');
    const configPath = join(execBase, 'config.json');
    const bundle010Main = join(bundle010.rootDir, 'packages', 'executor', 'dist', 'main.js');

    // 4. Missing CA is refused immediately on `aio exec join` with actionable words.
    const noCaJoin = await runProc(
      bundle010Main,
      ['join', inviteLink, '--no-run', '--state', stateDir, '--config', configPath],
      { NODE_EXTRA_CA_CERTS: '' },
    );
    expect(noCaJoin.exitCode).toBe(1);
    expect(noCaJoin.stderr).toMatch(/TLS certificate verification failed/i);
    expect(noCaJoin.stderr).toContain('NODE_EXTRA_CA_CERTS');
    expect(noCaJoin.stderr).toMatch(/refusing unverified connection/i);

    // 5. Wrong CA is refused immediately on `aio exec join` with actionable words.
    const wrongCaJoin = await runProc(
      bundle010Main,
      ['join', inviteLink, '--no-run', '--state', stateDir, '--config', configPath],
      { NODE_EXTRA_CA_CERTS: pki.wrongRootCert },
    );
    expect(wrongCaJoin.exitCode).toBe(1);
    expect(wrongCaJoin.stderr).toMatch(/TLS certificate verification failed/i);
    expect(wrongCaJoin.stderr).toContain('NODE_EXTRA_CA_CERTS');

    // 6. Real executor enrols with NODE_EXTRA_CA_CERTS pointing to the test root CA.
    const goodJoin = await runProc(
      bundle010Main,
      ['join', inviteLink, '--no-run', '--state', stateDir, '--config', configPath],
      { NODE_EXTRA_CA_CERTS: pki.rootCert },
    );
    expect(goodJoin.exitCode, goodJoin.stderr).toBe(0);
    const execCfg = JSON.parse(readFileSync(configPath, 'utf8')) as { hosts: Record<string, { url: string }> };
    const hostUrls = Object.values(execCfg.hosts).map((h) => h.url);
    expect(hostUrls).toEqual([expectedWsUrl]);
    writeBridgeIntoExecConfig(configPath, daemon.base);

    // 7. Starting `aio exec run` with missing/wrong CA refuses to connect and logs actionable error.
    const badRun = startBg(
      EXEC_CLI_DIST,
      ['run', '--state', stateDir, '--config', configPath],
      { NODE_EXTRA_CA_CERTS: pki.wrongRootCert },
    );
    await until(
      'bad-CA run logs actionable TLS verification refusal',
      () => badRun.logs.join('').includes('NODE_EXTRA_CA_CERTS') && badRun.logs.join('').includes('refusing unverified connection'),
      10_000,
      50,
    );
    // Confirm the machine stayed offline (never fell back to unverified).
    const listWhileBad = await daemon.cli(['executor', 'list', '--json']);
    expect(listWhileBad.exitCode).toBe(0);
    const badMachines = (JSON.parse(listWhileBad.stdout) as { machines: PlacementMachine[] }).machines;
    expect(badMachines.find((m) => m.name === 'box-a')?.state).toBe('away');
    await stopProc(badRun.proc);

    // 8. Start real executor under `aio exec keep` (v0.1.0) with NODE_EXTRA_CA_CERTS=<rootCert>.
    const keep1 = startBg(
      bundle010Main,
      ['keep', '--slots-dir', slotsDir, '--state', stateDir, '--config', configPath, '--seed', bundle010.rootDir, '--probation', '350ms'],
      { NODE_EXTRA_CA_CERTS: pki.rootCert },
    );

    const readyBox = await until(
      'box-a connected over wss://',
      async () => {
        const res = await daemon.cli(['machines', '--json']);
        if (res.exitCode !== 0) return false;
        const ms = (JSON.parse(res.stdout) as { machines: PlacementMachine[] }).machines;
        const box = ms.find((m) => m.name === 'box-a');
        return box && box.state === 'ready' ? box : false;
      },
      25_000,
      100,
    );
    expect(readyBox.wsUrl).toBe(expectedWsUrl);
    expect(readyBox.version).toBe('0.1.0');

    // Verify human outputs of `aio machines` and `aio executor list` both print wss://.../executor.
    const machinesHuman = await daemon.cli(['machines']);
    expect(machinesHuman.exitCode, machinesHuman.stderr).toBe(0);
    expect(machinesHuman.stdout).toContain(`box-a`);
    expect(machinesHuman.stdout).toContain(expectedWsUrl);

    const execListHuman = await daemon.cli(['executor', 'list']);
    expect(execListHuman.exitCode, execListHuman.stderr).toBe(0);
    expect(execListHuman.stdout).toContain('box-a\tconnected');
    expect(execListHuman.stdout).toContain(expectedWsUrl);

    // 9. Create a session on box-a (`place.check` query + turn execution over wss://).
    const createRes = await daemon.cli(['new', '--on', 'box-a', '--cwd', daemon.base, '--detach', '--json', 'first-tls-turn']);
    expect(createRes.exitCode, createRes.stderr + createRes.stdout).toBe(0);
    const created = JSON.parse(createRes.stdout) as { sessionKey: string };
    expect(created.sessionKey).toBeTruthy();

    await until(
      'first turn completed over wss://',
      async () => {
        const ev = await daemon.cli(['events', '--session', created.sessionKey, '--from', '0']);
        if (ev.exitCode !== 0) return false;
        return ev.stdout.includes('tls-echo[1]: first-tls-turn');
      },
      20_000,
      100,
    );

    // 10. Kill and restart the executor process; verify it reconnects over wss:// and runs a second turn.
    await stopProc(keep1.proc);
    await until(
      'box-a marked away after stop',
      async () => {
        const res = await daemon.cli(['machines', '--json']);
        if (res.exitCode !== 0) return false;
        const ms = (JSON.parse(res.stdout) as { machines: PlacementMachine[] }).machines;
        return ms.find((m) => m.name === 'box-a')?.state === 'away';
      },
      15_000,
      100,
    );

    const keep2 = startBg(
      bundle010Main,
      ['keep', '--slots-dir', slotsDir, '--state', stateDir, '--config', configPath, '--probation', '350ms'],
      { NODE_EXTRA_CA_CERTS: pki.rootCert },
    );

    await until(
      'box-a reconnected after restart',
      async () => {
        const res = await daemon.cli(['machines', '--json']);
        if (res.exitCode !== 0) return false;
        const ms = (JSON.parse(res.stdout) as { machines: PlacementMachine[] }).machines;
        return ms.find((m) => m.name === 'box-a')?.state === 'ready';
      },
      20_000,
      100,
    );

    const send2 = await daemon.cli(['input', '--session', created.sessionKey, '--wait', '--json', 'second-after-restart']);
    expect(send2.exitCode, send2.stderr + send2.stdout).toBe(0);
    const ev2 = await daemon.cli(['events', '--session', created.sessionKey, '--from', '0']);
    expect(ev2.exitCode, ev2.stderr).toBe(0);
    expect(ev2.stdout).toMatch(/tls-echo\[\d+\]: second-after-restart/);

    // 11. Update through `aio executor update box-a --wait --json` using the private-CA HTTPS mirror!
    const updRes = await daemon.cli(['executor', 'update', 'box-a', '--wait', '--timeout', '25s', '--json']);
    expect(
      updRes.exitCode,
      `${updRes.stderr}\n${updRes.stdout}\nDAEMON=\n${daemon.logs.join('')}\nKEEP2=\n${keep2.logs.join('')}`,
    ).toBe(0);
    expect(JSON.parse(updRes.stdout)).toMatchObject({
      machine: 'box-a',
      action: 'updated',
      fromVersion: '0.1.0',
      toVersion: '0.2.0',
    });
    expect(mirrorHits).toBeGreaterThanOrEqual(1);

    const afterUpd = await until(
      'box-a running v0.2.0 on slot b over wss://',
      async () => {
        const res = await daemon.cli(['machines', '--json']);
        if (res.exitCode !== 0) return false;
        const ms = (JSON.parse(res.stdout) as { machines: PlacementMachine[] }).machines;
        const box = ms.find((m) => m.name === 'box-a');
        return box && box.state === 'ready' && box.version === '0.2.0' && box.update?.state === 'idle' ? box : false;
      },
      20_000,
      100,
    );
    expect(afterUpd.update?.activeSlot).toBe('b');
    expect(afterUpd.wsUrl).toBe(expectedWsUrl);
  }, 120_000);

  it('switching a running deployment from ws:// to wss:// on the same host and port preserves stored enrolment without re-joining', async () => {
    const sharedPort = await freePort();
    const base = makeTmpDir('aiotls-mig-');
    const execBase = makeTmpDir('aiotls-mig-ex-');
    const stateDir = join(execBase, 'state');
    const configPath = join(execBase, 'config.json');

    // 1. Start host on plain ws:// and enrol executor.
    const plainHost = await startDaemon({ base, execPort: sharedPort });
    const inv = await plainHost.cli(['executor', 'invite', 'box-a', '--approved']);
    expect(inv.exitCode, inv.stderr).toBe(0);
    const plainLink = inv.stdout.trim().split('\n')[0]!;
    expect(plainLink).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${sharedPort}/executor/join/`));

    const joinRes = await runProc(EXEC_CLI_DIST, ['join', plainLink, '--no-run', '--state', stateDir, '--config', configPath]);
    expect(joinRes.exitCode, joinRes.stderr).toBe(0);
    writeBridgeIntoExecConfig(configPath, base);

    const exec1 = startBg(EXEC_CLI_DIST, ['run', '--state', stateDir, '--config', configPath]);
    const boxPlain = await until(
      'box-a ready on plain ws://',
      async () => {
        const res = await plainHost.cli(['machines', '--json']);
        if (res.exitCode !== 0) return false;
        const ms = (JSON.parse(res.stdout) as { machines: PlacementMachine[] }).machines;
        const box = ms.find((m) => m.name === 'box-a');
        return box && box.state === 'ready' ? box : false;
      },
      20_000,
      80,
    );
    expect(boxPlain.wsUrl).toBe(`ws://127.0.0.1:${sharedPort}/executor`);
    const originalMachineId = boxPlain.machineId;

    // Run a turn over plain ws://.
    const createRes = await plainHost.cli(['new', '--on', 'box-a', '--cwd', base, '--detach', '--json', 'before-tls-switch']);
    expect(createRes.exitCode, createRes.stderr + createRes.stdout).toBe(0);
    const { sessionKey } = JSON.parse(createRes.stdout) as { sessionKey: string };
    await until(
      'turn before switch completed',
      async () => {
        const ev = await plainHost.cli(['events', '--session', sessionKey, '--from', '0']);
        return ev.exitCode === 0 && ev.stdout.includes('before-tls-switch') && ev.stdout.includes('tls-echo[');
      },
      15_000,
      80,
    );

    // 2. Switch the host to native TLS on the same host and port (keeping the same dataDir/DB).
    await plainHost.stop();
    const tlsHost = await startDaemon({
      base,
      execPort: sharedPort,
      tls: { cert: pki.serverChainCert, key: pki.serverKey },
    });

    // 3. Switch the executor config from ws:// to wss:// (NO re-join; stored token untouched) and restart with NODE_EXTRA_CA_CERTS.
    await stopProc(exec1.proc);
    const cfg = JSON.parse(readFileSync(configPath, 'utf8')) as { hosts: Record<string, { url: string }> };
    for (const entry of Object.values(cfg.hosts)) {
      entry.url = entry.url.replace(/^ws:\/\//, 'wss://');
    }
    writeFileSync(configPath, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });

    startBg(
      EXEC_CLI_DIST,
      ['run', '--state', stateDir, '--config', configPath],
      { NODE_EXTRA_CA_CERTS: pki.rootCert },
    );

    const boxTls = await until(
      'box-a reconnected over wss:// using stored enrolment',
      async () => {
        const res = await tlsHost.cli(['machines', '--json']);
        if (res.exitCode !== 0) return false;
        const ms = (JSON.parse(res.stdout) as { machines: PlacementMachine[] }).machines;
        const box = ms.find((m) => m.name === 'box-a');
        return box && box.state === 'ready' ? box : false;
      },
      20_000,
      80,
    );
    expect(boxTls.machineId).toBe(originalMachineId);
    expect(boxTls.wsUrl).toBe(`wss://127.0.0.1:${sharedPort}/executor`);

    // 4. Send a turn on the existing session over wss://.
    const sendAfter = await tlsHost.cli(['input', '--session', sessionKey, '--wait', '--json', 'after-tls-switch']);
    expect(sendAfter.exitCode, sendAfter.stderr + sendAfter.stdout).toBe(0);
    const evAfter = await tlsHost.cli(['events', '--session', sessionKey, '--from', '0']);
    expect(evAfter.exitCode, evAfter.stderr).toBe(0);
    expect(evAfter.stdout).toMatch(/tls-echo\[\d+\]: after-tls-switch/);
  }, 120_000);
});
