import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeOwnKeeperFingerprint,
  downloadToFile,
  keeperAdoptSocketPath,
  KeeperControlClient,
  KeeperControlServer,
  keeperSocketPath,
  KeeperSupervisor,
  MAX_UNIX_SOCKET_PATH_BYTES,
  readCurrentSlot,
  readPackageVersionFromRoot,
  readReleaseVersionFromRoot,
  reapOrphanPid,
  resolveReleaseRoot,
  StageError,
  stageSlot,
  type SlotProgramProfile,
} from '../src/index.js';

const temps: string[] = [];
const activeKeepers: KeeperSupervisor[] = [];
const activeServers: KeeperControlServer[] = [];

function makeShortTempDir(prefix = 'akp-'): string {
  const base = process.platform === 'win32' ? tmpdir() : '/tmp';
  const dir = realpathSync(mkdtempSync(join(base, prefix)));
  temps.push(dir);
  return dir;
}

function makeCustomProfile(overrides: Partial<SlotProgramProfile> = {}): SlotProgramProfile {
  return {
    entryCandidates: ['dist/worker.js'],
    versionArgs: ['ver', '--json'],
    checkArgs(opts) {
      const args = ['preflight'];
      if (opts.configPath) args.push('--cfg', opts.configPath);
      if (opts.stateDir) args.push('--state', opts.stateDir);
      args.push('--json');
      return args;
    },
    serveArgs(opts) {
      const args = ['serve-worker'];
      if (opts.stateDir) args.push('--state', opts.stateDir);
      if (opts.configPath) args.push('--cfg', opts.configPath);
      return args;
    },
    keepArgs(originalKeepArgs) {
      return ['keep-worker', ...originalKeepArgs];
    },
    fingerprintCompanions: {
      dist: ['packages/protocol/dist/slots.js', 'dist/worker.js'],
      src: ['packages/protocol/src/slots.ts', 'src/worker.ts'],
    },
    isExpectedProcess(_pid, cmdline, comm = '') {
      return /(?:^|\/)(?:node|nodejs|custom-worker)(?:\b|$)/i.test(comm) ||
        /(?:^|\/)(?:node|nodejs|custom-worker)(?:\b|$)/i.test(cmdline.trim().split(/\s+/)[0] ?? '');
    },
    defaultSchemaVersion: 1,
    defaultMinReaderVersion: 1,
    autoReloadKeeperAfterProbation: false,
    refuseDowngrade: true,
    commandHintPrefix: 'custom-prog',
    ...overrides,
  };
}

interface CustomBehavior {
  version: string;
  connectedKeys?: string[];
  totalChannels?: number;
  adoptSupported?: boolean;
  keeperFingerprint?: string;
}

function makeCustomRelease(dir: string, behavior: CustomBehavior): string {
  mkdirSync(join(dir, 'dist'), { recursive: true });
  writeFileSync(join(dir, 'behavior.json'), JSON.stringify(behavior, null, 2));
  writeFileSync(join(dir, 'release.json'), JSON.stringify({ version: behavior.version }) + '\n');

  const code = `#!/usr/bin/env node
import { chmodSync, readFileSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';

const rootDir = dirname(dirname(process.argv[1]));
const b = JSON.parse(readFileSync(join(rootDir, 'behavior.json'), 'utf8'));
const args = process.argv.slice(2);

if (args[0] === 'ver') {
  console.log(JSON.stringify({
    version: b.version,
    keeperProtocol: 1,
    ...(b.keeperFingerprint ? { keeperFingerprint: b.keeperFingerprint } : {}),
  }));
  process.exit(0);
}

if (args[0] === 'preflight') {
  console.log(JSON.stringify({ ok: true, version: b.version }));
  process.exit(0);
}

if (args[0] === 'serve-worker') {
  let gen = Number(process.env.AIO_KEEPER_GEN || '1');
  const prewarm = process.env.AIO_PREWARM === '1';
  let adoptSock = null;
  let adoptServer = null;

  const send = (msg) => {
    if (adoptSock && !adoptSock.destroyed) {
      adoptSock.write(JSON.stringify(msg) + '\\n');
    } else if (typeof process.send === 'function' && process.connected) {
      process.send(msg);
    }
  };

  const keys = b.connectedKeys ?? ['host:h1'];
  const total = b.totalChannels ?? keys.length;
  const channels = keys.map((k) => {
    const [id, ...rest] = k.split(':');
    return { id: id || 'host', account: rest.join(':') || 'h1', state: 'running', connected: true };
  });

  const handleMsg = (msg) => {
    if (msg.t === 'activate') {
      send({
        t: 'serving',
        gen,
        pid: process.pid,
        startedAt: Date.now(),
        dbMinReaderVersion: 1,
        channels,
        listeners: [],
        handoverReadyMs: 1,
        adoptSupported: b.adoptSupported === true,
      });
    } else if (msg.t === 'health') {
      send({
        t: 'healthy',
        id: msg.id,
        ok: true,
        eventLoopLagMs: 0,
        sqliteOk: true,
        channelsFailed: 0,
        channelsDisconnected: Math.max(0, total - keys.length),
        channelsTotal: total,
        tenantsFailed: 0,
        connectedChannelKeys: keys,
      });
    } else if (msg.t === 'keeper.reloading') {
      try { unlinkSync(msg.socketPath); } catch {}
      adoptServer = createServer((sock) => {
        let buf = '';
        sock.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          let nl;
          while ((nl = buf.indexOf('\\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            const frame = JSON.parse(line);
            if (frame.t === 'keeper.adopt' && frame.token === msg.token) {
              gen = frame.gen;
              adoptSock = sock;
              if (adoptServer) { adoptServer.close(); adoptServer = null; }
              send({
                t: 'serving',
                gen,
                pid: process.pid,
                startedAt: Date.now(),
                dbMinReaderVersion: 1,
                channels,
                listeners: [],
                handoverReadyMs: 0,
                adoptSupported: true,
              });
            } else {
              handleMsg(frame);
            }
          }
        });
      });
      adoptServer.listen(msg.socketPath, () => {
        try { chmodSync(msg.socketPath, 0o600); } catch {}
        send({ t: 'keeper.reload_ready', id: msg.id, ok: true });
      });
    } else if (msg.t === 'drain') {
      send({ t: 'released', gen, clean: true, drainedMs: 1, channelsClosedAt: Date.now() });
      process.exit(0);
    }
  };

  process.on('message', handleMsg);
  process.on('disconnect', () => {
    if (!adoptServer && !adoptSock) process.exit(0);
  });

  if (prewarm) {
    send({
      t: 'prewarmed',
      gen,
      version: b.version,
      protocol: 1,
      schemaVersion: 1,
      minReaderVersion: 1,
      dataDir: rootDir,
      logPath: join(rootDir, 'worker.log'),
      tenants: [],
    });
  } else {
    send({
      t: 'serving',
      gen,
      pid: process.pid,
      startedAt: Date.now(),
      dbMinReaderVersion: 1,
      channels,
      listeners: [],
      handoverReadyMs: 1,
      adoptSupported: b.adoptSupported === true,
    });
  }
  setInterval(() => {}, 10_000);
}
`;
  writeFileSync(join(dir, 'dist', 'worker.js'), code, { mode: 0o755 });
  return dir;
}

afterEach(async () => {
  for (const srv of activeServers.splice(0)) {
    await srv.close().catch(() => {});
  }
  for (const k of activeKeepers.splice(0)) {
    await k.stop().catch(() => {});
  }
  for (const d of temps.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe('keeper profile, short sockets, multi-host probation, force, and download hardening', () => {
  it('short-path socket fallback handles oversized slotsDir and oversized tmpdir #TS-8 #EU-2', async () => {
    const base = makeShortTempDir('aks-');
    const shortSlots = join(base, 's');
    expect(keeperSocketPath(shortSlots)).toBe(join(shortSlots, 'keeper.sock'));
    expect(keeperAdoptSocketPath(shortSlots)).toBe(join(shortSlots, 'adopt.sock'));

    const longSlots = join(base, 'very-long-directory-segment-'.repeat(5), 'slots');
    mkdirSync(longSlots, { recursive: true });
    const kFallback = keeperSocketPath(longSlots);
    const aFallback = keeperAdoptSocketPath(longSlots);
    expect(Buffer.byteLength(kFallback, 'utf8')).toBeLessThanOrEqual(MAX_UNIX_SOCKET_PATH_BYTES);
    expect(Buffer.byteLength(aFallback, 'utf8')).toBeLessThanOrEqual(MAX_UNIX_SOCKET_PATH_BYTES);
    expect(kFallback.endsWith('/k.sock')).toBe(true);
    expect(aFallback.endsWith('/a.sock')).toBe(true);
    expect(dirname(kFallback)).toBe(dirname(aFallback));

    // Even when `tmpdir()` itself is too long, fall back to `/tmp/aio-k-<uid>-<hash12>/{k,a}.sock`.
    const longTmp = join(base, 'too-long-tmpdir-'.repeat(7));
    const kTmpFallback = keeperSocketPath(longSlots, { tmpDir: longTmp });
    expect(Buffer.byteLength(kTmpFallback, 'utf8')).toBeLessThanOrEqual(MAX_UNIX_SOCKET_PATH_BYTES);
    expect(kTmpFallback.startsWith('/tmp/aio-k-')).toBe(true);
    expect(kTmpFallback.endsWith('/k.sock')).toBe(true);

    // Server creates 0700 non-symlink parent dir and client connects cleanly.
    const srv = new KeeperControlServer(kFallback, async () => ({
      ok: true,
      exitCode: 0,
      data: { via: 'short-fallback' },
    }));
    activeServers.push(srv);
    await srv.listen();
    const dirSt = lstatSync(dirname(kFallback));
    expect(dirSt.isSymbolicLink()).toBe(false);
    expect(statSync(dirname(kFallback)).mode & 0o777).toBe(0o700);
    const client = new KeeperControlClient(kFallback);
    const resp = await client.status();
    expect(resp.ok).toBe(true);
    expect(resp.data).toEqual({ via: 'short-fallback' });
  });

  it('release helpers resolve release.json and package.json without import.meta.url #TS-5', () => {
    const dir = makeShortTempDir('akrel-');
    writeFileSync(join(dir, 'release.json'), JSON.stringify({ version: '1.2.3+build1' }));
    mkdirSync(join(dir, 'packages', 'executor', 'dist'), { recursive: true });
    writeFileSync(
      join(dir, 'packages', 'executor', 'package.json'),
      JSON.stringify({ name: '@agents-io/executor', version: '0.1.0' }),
    );
    writeFileSync(join(dir, 'packages', 'executor', 'dist', 'main.js'), '// entry\n');

    expect(readReleaseVersionFromRoot(dir)).toBe('1.2.3+build1');
    expect(readPackageVersionFromRoot(dir, 'packages/executor')).toBe('0.1.0');
    expect(resolveReleaseRoot({ entryFile: join(dir, 'packages', 'executor', 'dist', 'main.js'), env: {} })).toBe(dir);
    expect(resolveReleaseRoot({ env: { AIO_SLOT_DIR: dir } })).toBe(dir);

    writeFileSync(join(dir, 'release.json'), JSON.stringify({ version: 'not-semver' }));
    expect(() => readReleaseVersionFromRoot(dir)).toThrow(/SemVer/);
    expect(computeOwnKeeperFingerprint()).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('reapOrphanPid respects custom isExpectedProcess predicate #TS-8', async () => {
    const signals: Array<{ pid: number; sig: string }> = [];
    const alive = true;
    const baseOpts = {
      selfDrainWaitMs: 5,
      sigtermWaitMs: 5,
      sigkillWaitMs: 5,
      pollMs: 2,
      ownPgid: 9999,
      isPidAlive: () => alive,
      sendSignal: (pid: number, sig: NodeJS.Signals) => {
        signals.push({ pid, sig });
      },
      inspectPid: () => ({ pgid: 4242, comm: 'custom-worker', args: '/opt/custom-worker serve' }),
    };

    const refused = await reapOrphanPid(4242, {
      ...baseOpts,
      isExpectedProcess: () => false,
    });
    expect(refused).toEqual({ pid: 4242, outcome: 'already_gone' });
    expect(signals).toEqual([]);

    const accepted = await reapOrphanPid(4242, {
      ...baseOpts,
      isExpectedProcess: (_pid, cmdline) => cmdline.includes('custom-worker'),
    });
    expect(accepted).toEqual({ pid: 4242, outcome: 'still_alive' });
    expect(signals.map((s) => s.sig)).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('multi-host connectedChannelKeys probation ignores unrelated offline hosts, rolls back on previously-connected loss, supports force, and triggers autoReloadKeeperAfterProbation #TS-6 #TS-10 #EU-2', async () => {
    const base = makeShortTempDir('akmh-');
    const slotsDir = join(base, 'slots');
    const profile = makeCustomProfile({ autoReloadKeeperAfterProbation: true });

    // Host h1 connected, host h2 offline before update (totalChannels=2, connectedKeys=['host:h1']).
    const srcA = makeCustomRelease(join(base, 'src-a'), {
      version: '0.1.0',
      connectedKeys: ['host:h1'],
      totalChannels: 2,
      adoptSupported: true,
      keeperFingerprint: `sha256:${'a'.repeat(64)}`,
    });
    // Candidate 0.2.0 keeps host:h1 connected while host:h2 remains offline -> MUST confirm!
    const srcB = makeCustomRelease(join(base, 'src-b'), {
      version: '0.2.0',
      connectedKeys: ['host:h1'],
      totalChannels: 2,
      adoptSupported: true,
      keeperFingerprint: `sha256:${'a'.repeat(64)}`,
    });
    // Candidate 0.3.0 loses previously-connected host:h1 (even if h2 connects!) -> MUST roll back & quarantine!
    const srcC = makeCustomRelease(join(base, 'src-c'), {
      version: '0.3.0',
      connectedKeys: ['host:h2'],
      totalChannels: 2,
      adoptSupported: true,
      keeperFingerprint: `sha256:${'a'.repeat(64)}`,
    });
    // Candidate 0.4.0 changes keeperFingerprint -> MUST trigger automatic keeper-reload via execve after probation!
    const srcD = makeCustomRelease(join(base, 'src-d'), {
      version: '0.4.0',
      connectedKeys: ['host:h1'],
      totalChannels: 2,
      adoptSupported: true,
      keeperFingerprint: `sha256:${'b'.repeat(64)}`,
    });

    const execveCalls: Array<{ file: string; args: readonly string[] | undefined; slotEnv: string | undefined }> = [];
    const keeper = new KeeperSupervisor({
      profile,
      slotsDir,
      seedDir: srcA,
      originalKeepArgs: ['--slots-dir', slotsDir],
      keeperVersion: '0.1.0',
      keeperFingerprint: `sha256:${'a'.repeat(64)}`,
      probationMs: 80,
      channelGraceMs: 80,
      healthIntervalMs: 20,
      healthTimeoutMs: 1_000,
      drainTimeoutMs: 1_000,
      rollbackDrainTimeoutMs: 1_000,
      stepBackBackoffMs: [20, 40],
      installSignalHandlers: false,
      execve: (file, args, env) => {
        execveCalls.push({ file, args, slotEnv: env?.AIO_SLOT_DIR });
      },
    });
    activeKeepers.push(keeper);
    await keeper.start();

    const client = new KeeperControlClient(keeper.socketPath);

    // 1. Update to 0.2.0 succeeds even though host:h2 is offline (channelsDisconnected=1).
    const rB = await client.update({ source: srcB, waitProbation: true });
    expect(rB.ok).toBe(true);
    expect(readCurrentSlot(slotsDir)).toBe('b');

    // 2. Same-version without force/retry refused; with force: true succeeds!
    const rSame = await client.update({ source: srcB });
    expect(rSame.ok).toBe(false);
    expect(rSame.exitCode).toBe(65);
    expect(rSame.code).toBe('same_version');

    const rForceSame = await client.update({ source: srcB, force: true, waitProbation: true });
    expect(rForceSame.ok).toBe(true);

    // 3. Downgrade to 0.1.0 without force refused; with force: true succeeds!
    const rDown = await client.update({ source: srcA });
    expect(rDown.ok).toBe(false);
    expect(rDown.exitCode).toBe(65);
    expect(rDown.code).toBe('downgrade_refused');

    const rForceDown = await client.update({ source: srcA, force: true, waitProbation: true });
    expect(rForceDown.ok).toBe(true);
    expect(keeper.getStatus().slots[readCurrentSlot(slotsDir)!]?.version).toBe('0.1.0');

    // 4. Candidate 0.3.0 drops previously-connected host:h1 -> steps back and quarantines 0.3.0!
    const rFail = await client.update({ source: srcC, waitProbation: true });
    expect(rFail.ok).toBe(false);
    expect(keeper.getStatus().failed.some((f) => f.version === '0.3.0')).toBe(true);

    // force: true is distinct from retry: true -> quarantined 0.3.0 is STILL refused without retry!
    const rForceQuarantined = await client.update({ source: srcC, force: true });
    expect(rForceQuarantined.ok).toBe(false);
    expect(rForceQuarantined.exitCode).toBe(65);
    expect(rForceQuarantined.code).toBe('version_failed');

    // 5. Candidate 0.4.0 changes keeperFingerprint -> autoReloadKeeperAfterProbation invokes execve with profile.keepArgs!
    const rD = await client.update({ source: srcD, waitProbation: true });
    expect(rD.ok).toBe(true);

    const deadline = Date.now() + 2_000;
    while (execveCalls.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(execveCalls.length).toBe(1);
    expect(execveCalls[0]!.args).toContain('keep-worker');
    expect(execveCalls[0]!.slotEnv).toBe(join(slotsDir, readCurrentSlot(slotsDir)!));
  });

  it('downloadToFile enforces maxBytes, rejects https->http downgrade, and enforces idle timeout #TS-5 #EU-1', async () => {
    const dir = makeShortTempDir('akdl-');

    // 1. https -> http redirect downgrade rejected.
    await expect(
      downloadToFile('https://example.com/a.tar.gz', join(dir, 'downgrade.tgz'), async () => ({
        ok: false,
        status: 302,
        headers: { get: (k: string) => (k.toLowerCase() === 'location' ? 'http://example.com/b.tar.gz' : null) },
        arrayBuffer: async () => new ArrayBuffer(0),
        text: async () => '',
      })),
    ).rejects.toMatchObject({ code: 'invalid_source' });

    // 2. Excess redirects (> 5) rejected.
    await expect(
      downloadToFile('https://example.com/loop', join(dir, 'loop.tgz'), async (url) => ({
        ok: false,
        status: 302,
        headers: { get: (k: string) => (k.toLowerCase() === 'location' ? `${url}/next` : null) },
        arrayBuffer: async () => new ArrayBuffer(0),
        text: async () => '',
      })),
    ).rejects.toMatchObject({ code: 'download_failed' });

    // 3. Streaming maxBytes abort leaves no partial file.
    const bigStream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(new Uint8Array(64));
        ctrl.enqueue(new Uint8Array(64));
        ctrl.close();
      },
    });
    const maxDest = join(dir, 'big.tgz');
    await expect(
      downloadToFile(
        'https://example.com/big.tgz',
        maxDest,
        async () => ({
          ok: true,
          status: 200,
          body: bigStream,
          arrayBuffer: async () => new ArrayBuffer(0),
          text: async () => '',
        }),
        { maxBytes: 100 },
      ),
    ).rejects.toBeInstanceOf(StageError);
    expect(existsSync(maxDest)).toBe(false);

    // 4. Per-chunk idle timeout aborts stalled stream, while active chunks under idleTimeoutMs succeed.
    const stalledStream = new ReadableStream<Uint8Array>({
      async start(ctrl) {
        ctrl.enqueue(new Uint8Array(10));
        await new Promise((r) => setTimeout(r, 300));
        try {
          ctrl.enqueue(new Uint8Array(10));
          ctrl.close();
        } catch {}
      },
    });
    await expect(
      downloadToFile(
        'https://example.com/stall.tgz',
        join(dir, 'stall.tgz'),
        async () => ({
          ok: true,
          status: 200,
          body: stalledStream,
          arrayBuffer: async () => new ArrayBuffer(0),
          text: async () => '',
        }),
        { idleTimeoutMs: 60 },
      ),
    ).rejects.toMatchObject({ code: 'download_failed' });

    const multiChunkOk = new ReadableStream<Uint8Array>({
      async start(ctrl) {
        for (let i = 0; i < 4; i++) {
          await new Promise((r) => setTimeout(r, 30));
          ctrl.enqueue(Buffer.from('ok'));
        }
        ctrl.close();
      },
    });
    const okFile = join(dir, 'ok.tgz');
    await downloadToFile(
      'https://example.com/ok.tgz',
      okFile,
      async () => ({
        ok: true,
        status: 200,
        body: multiChunkOk,
        arrayBuffer: async () => new ArrayBuffer(0),
        text: async () => '',
      }),
      { idleTimeoutMs: 80, maxBytes: 64 },
    );
    expect(readFileSync(okFile, 'utf8')).toBe('okokokok');

    // 5. Malformed redirect Location header returns StageError('download_failed'), not raw TypeError.
    await expect(
      downloadToFile('https://example.com/bad-loc.tgz', join(dir, 'bad-loc.tgz'), async () => ({
        ok: false,
        status: 302,
        headers: { get: (k: string) => (k.toLowerCase() === 'location' ? 'http://[::1' : null) },
        arrayBuffer: async () => new ArrayBuffer(0),
        text: async () => '',
      })),
    ).rejects.toMatchObject({ code: 'download_failed' });

    // 6. Fallback arrayBuffer() timeout aborts via AbortController and respects maxBytes.
    let aborted = false;
    await expect(
      downloadToFile(
        'https://example.com/slow-ab.tgz',
        join(dir, 'slow-ab.tgz'),
        async (_url, init) => {
          init?.signal?.addEventListener('abort', () => {
            aborted = true;
          });
          return {
            ok: true,
            status: 200,
            arrayBuffer: () => new Promise<ArrayBuffer>(() => {}),
            text: async () => '',
          };
        },
        { idleTimeoutMs: 40 },
      ),
    ).rejects.toMatchObject({ code: 'download_failed' });
    expect(aborted).toBe(true);

    // 7. Remote manifest > MAX_MANIFEST_BYTES (1 MiB) is rejected via stageSlot with StageError('download_failed').
    const manifestSlots = join(dir, 'm-slots');
    await expect(
      stageSlot(manifestSlots, 'b', 'https://example.com/manifest.json', {
        fetch: async () => ({
          ok: true,
          status: 200,
          headers: { get: (k: string) => (k.toLowerCase() === 'content-length' ? String(2 * 1024 * 1024) : null) },
          arrayBuffer: async () => new ArrayBuffer(0),
          text: async () => '{}',
        }),
      }),
    ).rejects.toMatchObject({ code: 'download_failed' });

    const oversizedBody = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(new Uint8Array(600 * 1024));
        ctrl.enqueue(new Uint8Array(600 * 1024));
        ctrl.close();
      },
    });
    await expect(
      stageSlot(manifestSlots, 'b', 'https://example.com/manifest-stream.json', {
        fetch: async () => ({
          ok: true,
          status: 200,
          body: oversizedBody,
          arrayBuffer: async () => new ArrayBuffer(0),
          text: async () => '{}',
        }),
      }),
    ).rejects.toMatchObject({ code: 'download_failed' });
  });

  it('triggerAutoKeeperReload recovers control socket in degraded state if execve throws #TS-6', async () => {
    const base = makeShortTempDir('akrec-');
    const slotsDir = join(base, 'slots');
    const profile = makeCustomProfile({ autoReloadKeeperAfterProbation: true });
    const srcA = makeCustomRelease(join(base, 'src-a'), {
      version: '0.1.0',
      connectedKeys: ['host:h1'],
      totalChannels: 1,
      adoptSupported: true,
      keeperFingerprint: `sha256:${'a'.repeat(64)}`,
    });
    const srcB = makeCustomRelease(join(base, 'src-b'), {
      version: '0.2.0',
      connectedKeys: ['host:h1'],
      totalChannels: 1,
      adoptSupported: true,
      keeperFingerprint: `sha256:${'b'.repeat(64)}`,
    });

    const keeper = new KeeperSupervisor({
      profile,
      slotsDir,
      seedDir: srcA,
      originalKeepArgs: ['--slots-dir', slotsDir],
      keeperVersion: '0.1.0',
      keeperFingerprint: `sha256:${'a'.repeat(64)}`,
      probationMs: 60,
      channelGraceMs: 60,
      healthIntervalMs: 20,
      healthTimeoutMs: 1_000,
      drainTimeoutMs: 500,
      rollbackDrainTimeoutMs: 500,
      stepBackBackoffMs: [20, 40],
      installSignalHandlers: false,
      execve: () => {
        throw new Error('simulated execve failure');
      },
    });
    activeKeepers.push(keeper);
    await keeper.start();

    const client = new KeeperControlClient(keeper.socketPath);
    const upd = await client.update({ source: srcB, waitProbation: true });
    expect(upd.ok).toBe(true);

    // Wait for auto-reload to fire, fail execve, enter degraded, and re-bind keeper.sock.
    const deadline = Date.now() + 3_000;
    let recovered = false;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
      const st = await client.status().catch(() => null);
      if (st?.ok && st.status?.state === 'degraded') {
        expect(st.status.degradedReason).toContain('simulated execve failure');
        recovered = true;
        break;
      }
    }
    expect(recovered).toBe(true);
  });
});
