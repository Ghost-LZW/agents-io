import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChannelContext, EmitResult, InboundEnvelope } from '@agents-io/protocol';
import {
  ProviderChannel,
  ProviderStore,
  computeBackoffDelay,
  providerChannelModule,
  type ProviderStatus,
} from '../src/index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..', '..');
const GITHUB_EXAMPLE_SCRIPT = join(REPO_ROOT, 'examples', 'providers', 'github-notifications', 'poll.mjs');

const tempDirs: string[] = [];

function makeTempDir(prefix = 'aio-provider-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeCtx(opts: {
  account?: string;
  onEmit?: (env: InboundEnvelope) => Promise<EmitResult> | EmitResult;
  onLog?: (entry: { level: string; msg: string; data?: unknown }) => void;
} = {}) {
  const ac = new AbortController();
  const emitted: InboundEnvelope[] = [];
  const logs: Array<{ level: string; msg: string; data?: unknown }> = [];
  const ctx: ChannelContext = {
    account: opts.account ?? 'test-provider',
    config: undefined,
    signal: ac.signal,
    async emit(env) {
      if (opts.onEmit) {
        const res = await opts.onEmit(env);
        if (res.accepted) emitted.push(env);
        return res;
      }
      emitted.push(env);
      return { accepted: true, inputId: `in-${emitted.length}` };
    },
    log(level, msg, data) {
      const entry = { level, msg, data };
      logs.push(entry);
      opts.onLog?.(entry);
    },
  };
  return { ctx, ac, emitted, logs };
}

async function waitFor(predicate: () => boolean, timeoutMs = 8_000, pollMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('ProviderStore', () => {
  it('persists cursor/state and prunes expired dedup entries by TTL', () => {
    let now = 1_000_000;
    const dir = makeTempDir();
    const dbPath = join(dir, 'provider.db');

    const store = new ProviderStore({ path: dbPath, dedupTtlMs: 1_000, now: () => now });
    try {
      expect(store.getState('p1')).toEqual({ cursor: null, state: null, updatedAt: null });

      store.setState('p1', { cursor: 'c1', state: { page: 1 } });
      expect(store.getState('p1')).toMatchObject({ cursor: 'c1', state: { page: 1 }, updatedAt: 1_000_000 });

      // Partial update preserves omitted field.
      store.setState('p1', { cursor: 'c2' });
      expect(store.getState('p1')).toMatchObject({ cursor: 'c2', state: { page: 1 } });

      // Dedup claim and release.
      expect(store.claimDedup('p1', 'evt-1')).toBe(true);
      expect(store.claimDedup('p1', 'evt-1')).toBe(false);
      store.unclaimDedup('p1', 'evt-1');
      expect(store.claimDedup('p1', 'evt-1')).toBe(true);

      // Advance past TTL -> expired key can be pruned and re-claimed.
      now += 1_500;
      expect(store.hasDedup('p1', 'evt-1')).toBe(false);
      expect(store.pruneDedup('p1')).toBe(1);
      expect(store.claimDedup('p1', 'evt-1')).toBe(true);
    } finally {
      store.close();
    }

    // Reopen from disk to confirm durability.
    const reopened = new ProviderStore({ path: dbPath, dedupTtlMs: 1_000, now: () => now });
    try {
      expect(reopened.getState('p1')).toMatchObject({ cursor: 'c2', state: { page: 1 } });
      expect(reopened.claimDedup('p1', 'evt-1')).toBe(false);
    } finally {
      reopened.close();
    }
  });

  it('computes exponential backoff with bounded jitter', () => {
    const d0 = computeBackoffDelay(0, { initialMs: 100, maxMs: 1000, factor: 2 }, () => 0.5);
    const d1 = computeBackoffDelay(1, { initialMs: 100, maxMs: 1000, factor: 2 }, () => 0.5);
    const d5 = computeBackoffDelay(5, { initialMs: 100, maxMs: 1000, factor: 2 }, () => 1);
    expect(d0).toBe(100);
    expect(d1).toBe(200);
    expect(d5).toBeLessThanOrEqual(1000);
  });
});

describe('ProviderChannel daemon mode', () => {
  it('emits normalized JSONL + bare envelopes, supports state.get/set, and recovers from crashes with backoff', async () => {
    const dir = makeTempDir();
    const runsFile = join(dir, 'runs.txt');
    const scriptPath = join(dir, 'daemon.mjs');

    // Run 1: sets cursor, emits one wrapped inbound + one bare envelope, then crashes with exit 1.
    // Run 2: reads persisted cursor via state.get, emits recovery event, stays alive until SIGTERM.
    writeFileSync(
      scriptPath,
      `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const runsFile = ${JSON.stringify(runsFile)};
const runNum = (existsSync(runsFile) ? Number(readFileSync(runsFile, 'utf8')) : 0) + 1;
writeFileSync(runsFile, String(runNum));

const rl = createInterface({ input: process.stdin });
const waiters = new Map();
rl.on('line', (line) => {
  try {
    const msg = JSON.parse(line);
    if (msg.id && waiters.has(msg.id)) {
      const resolve = waiters.get(msg.id);
      waiters.delete(msg.id);
      resolve(msg);
    }
  } catch {}
});

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

function call(obj) {
  return new Promise((resolve) => {
    waiters.set(obj.id, resolve);
    send(obj);
  });
}

const makeEnv = (id, text, extra = {}) => ({
  v: 1,
  id,
  channel: 'ignored-by-host',
  account: 'ignored-by-host',
  conversation: { id: 'stream-1', kind: 'other' },
  sender: { channelUserId: 'sensor-1', evidence: 'none' },
  content: [{ type: 'text', text }],
  replyRoute: null,
  ...extra,
});

if (runNum === 1) {
  await call({ type: 'state.set', id: 's1', cursor: 'cur-from-run-1', state: { boot: 1 } });
  await call({ type: 'inbound', id: 'i1', dedupKey: 'dk-1', envelope: makeEnv('evt-1', 'first event', { context: { seq: 1 } }) });
  // Bare InboundEnvelope line without wrapper.
  send(makeEnv('evt-2', 'bare event'));
  // Simulate crash after emitting.
  setTimeout(() => process.exit(1), 25);
} else {
  const res = await call({ type: 'state.get', id: 'g1' });
  const cursor = res.cursor ?? res.value?.cursor ?? 'missing';
  // Re-emit dk-1 (must be deduplicated) and emit recovery event carrying recovered cursor.
  await call({ type: 'inbound', id: 'i-dup', dedupKey: 'dk-1', envelope: makeEnv('evt-1-dup', 'duplicate') });
  await call({
    type: 'inbound',
    id: 'i-rec',
    dedupKey: 'dk-recovered',
    envelope: makeEnv('evt-3', 'recovered:' + cursor, { context: { run: runNum, envCursor: process.env.AIO_PROVIDER_CURSOR ?? '' } }),
  });
  process.on('SIGTERM', () => process.exit(0));
  setInterval(() => {}, 10_000);
}
`,
    );

    const statuses: ProviderStatus[] = [];
    const { ctx, emitted } = makeCtx({ account: 'demo-daemon' });
    const adapter = new ProviderChannel({
      account: 'demo-daemon',
      mode: 'daemon',
      command: process.execPath,
      args: [scriptPath],
      stateDir: dir,
      backoff: { initialMs: 40, maxMs: 200, factor: 2 },
      shutdownGraceMs: 1_000,
      onStatus: (s) => statuses.push(s),
    });

    const runPromise = adapter.start(ctx);

    await waitFor(() => emitted.length >= 3);

    expect(emitted.map((e) => e.id)).toEqual(['evt-1', 'evt-2', 'evt-3']);
    // Normalized channel, account, typed source, and context.
    for (const env of emitted) {
      expect(env.channel).toBe('provider');
      expect(env.account).toBe('demo-daemon');
      expect(env.source).toMatchObject({
        kind: 'extension_event',
        provider: 'demo-daemon',
        channel: { id: 'provider', kind: 'provider', name: 'demo-daemon' },
      });
      expect(env.context?.provider).toBe('demo-daemon');
    }
    expect(emitted[0]?.context?.seq).toBe(1);
    expect(emitted[2]?.content[0]).toEqual({ type: 'text', text: 'recovered:cur-from-run-1' });
    expect(emitted[2]?.context?.envCursor).toBe('cur-from-run-1');

    // Verify crash triggered restarting status and incremented restartCount.
    expect(statuses.some((s) => s.state === 'restarting')).toBe(true);
    const live = adapter.status();
    expect(live.state).toBe('running');
    expect(live.restartCount).toBeGreaterThanOrEqual(1);
    expect(live.lastEventAt).toBeTypeOf('number');

    await adapter.close();
    await runPromise;
    expect(adapter.status().state).toBe('stopped');
  }, 20_000);

  it('retries bare and id-less inbound daemon envelopes on transient gateway starting refusal #IN-7', async () => {
    const dir = makeTempDir();
    const scriptPath = join(dir, 'bare-daemon.mjs');
    writeFileSync(
      scriptPath,
      `
process.stdout.write(JSON.stringify({
  v: 1,
  id: 'bare-start-1',
  channel: 'provider',
  account: 'bare-demo',
  conversation: { id: 'c1', kind: 'other' },
  sender: { channelUserId: 'sensor', evidence: 'none' },
  content: [{ type: 'text', text: 'early bare event' }],
  replyRoute: null,
}) + '\\n');
process.stdout.write(JSON.stringify({
  type: 'inbound',
  envelope: {
    v: 1,
    id: 'idless-start-2',
    channel: 'provider',
    account: 'bare-demo',
    conversation: { id: 'c1', kind: 'other' },
    sender: { channelUserId: 'sensor', evidence: 'none' },
    content: [{ type: 'text', text: 'early idless event' }],
    replyRoute: null,
  },
}) + '\\n');
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 10_000);
`,
    );

    const attemptsById = new Map<string, number>();
    const { ctx, emitted } = makeCtx({
      account: 'bare-demo',
      onEmit: async (env) => {
        const n = (attemptsById.get(env.id) ?? 0) + 1;
        attemptsById.set(env.id, n);
        if (n < 3) return { accepted: false, error: 'gateway starting' };
        return { accepted: true, inputId: `in-${env.id}` };
      },
    });
    const adapter = new ProviderChannel({
      account: 'bare-demo',
      mode: 'daemon',
      command: process.execPath,
      args: [scriptPath],
      stateDir: dir,
      shutdownGraceMs: 1_000,
    });
    const runPromise = adapter.start(ctx);
    await waitFor(() => emitted.length === 2);
    expect(attemptsById.get('bare-start-1')).toBe(3);
    expect(attemptsById.get('idless-start-2')).toBe(3);
    expect(emitted.map((e) => e.id)).toEqual(['bare-start-1', 'idless-start-2']);
    await adapter.close();
    await runPromise;
  }, 20_000);
});

describe('ProviderChannel poll mode', () => {
  it('persists cursor & state across restarts, deduplicates by dedupKey, and retries after transient emit failure', async () => {
    const dir = makeTempDir();
    const stateDir = join(dir, 'state');
    const scriptPath = join(dir, 'poll.mjs');

    writeFileSync(
      scriptPath,
      `
let raw = '';
for await (const c of process.stdin) raw += c;
const input = JSON.parse(raw || '{}');
const n = (input.state?.pollCount ?? 0) + 1;

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const mkEnv = (id, text) => ({
  v: 1,
  id,
  channel: 'provider',
  account: input.account,
  conversation: { id: 'feed', kind: 'other' },
  sender: { channelUserId: 'poller', evidence: 'none' },
  content: [{ type: 'text', text }],
  context: { pollCount: n, receivedCursor: input.cursor ?? 'none', envCursor: process.env.AIO_PROVIDER_CURSOR ?? '' },
  replyRoute: null,
});

if (n === 1) {
  emit({ type: 'inbound', dedupKey: 'item-A', envelope: mkEnv('a1', 'hello A') });
  emit({ type: 'state', cursor: 'cursor-1', state: { pollCount: 1 } });
} else if (n === 2) {
  // Repeat item-A (should be deduped) + new item-B
  emit({ type: 'inbound', dedupKey: 'item-A', envelope: mkEnv('a1-repeat', 'dup A') });
  emit({ type: 'inbound', dedupKey: 'item-B', envelope: mkEnv('b1', 'hello B') });
  emit({ type: 'state', cursor: 'cursor-2', state: { pollCount: 2 } });
} else {
  // Emit item-C; cursor should persist across restart.
  emit({ type: 'inbound', dedupKey: 'item-B', envelope: mkEnv('b1-repeat', 'dup B') });
  emit({ type: 'inbound', dedupKey: 'item-C', envelope: mkEnv('c1', 'hello C') });
  emit({ type: 'state', cursor: 'cursor-3', state: { pollCount: 3 } });
}
`,
    );

    // Phase 1: run two polls on first instance; fail item-B transiently once so it retries!
    let failItemBOnce = true;
    const { ctx: ctx1, emitted: emitted1 } = makeCtx({
      account: 'feed-poller',
      onEmit(env) {
        if (env.id === 'b1' && failItemBOnce) {
          failItemBOnce = false;
          return { accepted: false, error: 'temporary overload' };
        }
        return { accepted: true, inputId: `ok-${env.id}` };
      },
    });

    const adapter1 = new ProviderChannel({
      account: 'feed-poller',
      mode: 'poll',
      command: process.execPath,
      args: [scriptPath],
      intervalMs: 60,
      timeoutMs: 5_000,
      stateDir,
    });

    const run1 = adapter1.start(ctx1);
    await waitFor(
      () => emitted1.some((e) => e.id === 'b1') && adapter1.store.getState('feed-poller').cursor === 'cursor-2',
    );
    await adapter1.close();
    await run1;

    // item-A was emitted once (never duplicated), item-B retried after transient failure and succeeded.
    expect(emitted1.map((e) => e.id).slice(0, 2)).toEqual(['a1', 'b1']);
    expect(emitted1[0]?.context).toMatchObject({ provider: 'feed-poller', receivedCursor: 'none' });
    expect(emitted1[1]?.context).toMatchObject({ provider: 'feed-poller', receivedCursor: 'cursor-1', envCursor: 'cursor-1' });

    // Phase 2: restart a brand-new ProviderChannel pointing at the same stateDir.
    const { ctx: ctx2, emitted: emitted2 } = makeCtx({ account: 'feed-poller' });
    const adapter2 = new ProviderChannel({
      account: 'feed-poller',
      mode: 'poll',
      command: process.execPath,
      args: [scriptPath],
      intervalMs: 60_000,
      timeoutMs: 5_000,
      stateDir,
    });

    const run2 = adapter2.start(ctx2);
    await waitFor(() => emitted2.length >= 1);
    await adapter2.close();
    await run2;

    // Only item-C should be emitted; item-B was already persisted in SQLite dedup store!
    expect(emitted2.map((e) => e.id)).toEqual(['c1']);
    expect(emitted2[0]?.context).toMatchObject({
      provider: 'feed-poller',
      pollCount: 3,
      receivedCursor: 'cursor-2',
      envCursor: 'cursor-2',
    });
  }, 20_000);

  it('prevents overlapping polls while one poll is still running', async () => {
    const dir = makeTempDir();
    const concurrencyLog = join(dir, 'concurrency.log');
    const scriptPath = join(dir, 'slow-poll.mjs');

    writeFileSync(
      scriptPath,
      `
import { appendFileSync } from 'node:fs';
const logPath = ${JSON.stringify(concurrencyLog)};
appendFileSync(logPath, 'start\\n');
await new Promise((r) => setTimeout(r, 150));
appendFileSync(logPath, 'end\\n');
`,
    );

    const { ctx } = makeCtx({ account: 'slow-poller' });
    const adapter = new ProviderChannel({
      account: 'slow-poller',
      mode: 'poll',
      command: process.execPath,
      args: [scriptPath],
      intervalMs: 30,
      timeoutMs: 5_000,
    });

    const runPromise = adapter.start(ctx);
    await waitFor(() => existsSync(concurrencyLog) && readFileSync(concurrencyLog, 'utf8').includes('end\n'));
    await new Promise((r) => setTimeout(r, 180));
    await adapter.close();
    await runPromise;

    const lines = readFileSync(concurrencyLog, 'utf8').trim().split('\n');
    // Every `start` must be immediately followed by `end` (no overlapping `start`, `start`).
    for (let i = 0; i < lines.length - 1; i += 2) {
      expect(lines[i]).toBe('start');
      if (i + 1 < lines.length) expect(lines[i + 1]).toBe('end');
    }
  }, 20_000);

  it('does not commit state on non-zero exit or timeout', async () => {
    const dir = makeTempDir();
    const failScript = join(dir, 'fail.mjs');
    const hangScript = join(dir, 'hang.mjs');

    writeFileSync(
      failScript,
      `
process.stdout.write(JSON.stringify({ type: 'state', cursor: 'bad-cursor', state: { bad: true } }) + '\\n');
process.exit(1);
`,
    );
    writeFileSync(
      hangScript,
      `
process.stdout.write(JSON.stringify({ type: 'state', cursor: 'timeout-cursor' }) + '\\n');
setInterval(() => {}, 10_000);
`,
    );

    const { ctx: ctxFail } = makeCtx({ account: 'fail-poller' });
    const failAdapter = new ProviderChannel({
      account: 'fail-poller',
      mode: 'poll',
      command: process.execPath,
      args: [failScript],
      timeoutMs: 5_000,
    });
    await failAdapter.triggerPoll(ctxFail);
    expect(failAdapter.store.getState('fail-poller').cursor).toBeNull();
    expect(failAdapter.status().lastError).toContain('exited with code 1');
    await failAdapter.close();

    const { ctx: ctxHang } = makeCtx({ account: 'hang-poller' });
    const hangAdapter = new ProviderChannel({
      account: 'hang-poller',
      mode: 'poll',
      command: process.execPath,
      args: [hangScript],
      timeoutMs: 150,
      shutdownGraceMs: 100,
    });
    await hangAdapter.triggerPoll(ctxHang);
    expect(hangAdapter.store.getState('hang-poller').cursor).toBeNull();
    expect(hangAdapter.status().lastError).toContain('timed out');
    await hangAdapter.close();
  }, 20_000);
});

describe('Credential hygiene', () => {
  it('injects secrets into child env only, redacts stderr logs, and never persists secrets to SQLite', async () => {
    const dir = makeTempDir();
    const stateDir = join(dir, 'state');
    const scriptPath = join(dir, 'secret-poll.mjs');

    const secretA = 'ghp_SuperSecretToken_ALPHA_987654321';
    const secretB = 'sk_RefSecret_BETA_123456789';
    process.env.AIO_TEST_HOST_SECRET_REF = secretB;

    writeFileSync(
      scriptPath,
      `
let raw = '';
for await (const c of process.stdin) raw += c;
const input = JSON.parse(raw || '{}');

// Deliberately print both secrets to stderr to test host redaction.
process.stderr.write('debug leak check: A=' + process.env.DIRECT_SECRET + ' B=' + process.env.REF_SECRET + '\\n');

// Verify secrets actually arrived in child env without leaking them into output.
const verified = process.env.DIRECT_SECRET === ${JSON.stringify(secretA)} && process.env.REF_SECRET === ${JSON.stringify(secretB)};
process.stdout.write(JSON.stringify({
  type: 'inbound',
  dedupKey: 'cred-check-1',
  envelope: {
    v: 1,
    id: 'cred-1',
    channel: 'provider',
    account: input.account,
    conversation: { id: 'sec', kind: 'other' },
    sender: { channelUserId: 'probe', evidence: 'none' },
    content: [{ type: 'text', text: verified ? 'secrets-verified' : 'secrets-missing' }],
    replyRoute: null,
  },
}) + '\\n');
process.stdout.write(JSON.stringify({ type: 'state', cursor: 'safe-cursor-1', state: { ok: true } }) + '\\n');
`,
    );

    try {
      const { ctx, emitted, logs } = makeCtx({ account: 'cred-provider' });
      const adapter = new ProviderChannel({
        account: 'cred-provider',
        mode: 'poll',
        command: process.execPath,
        args: [scriptPath],
        env: { DIRECT_SECRET: secretA },
        secretRefs: { REF_SECRET: 'AIO_TEST_HOST_SECRET_REF' },
        resolveEnvRefs: false,
        intervalMs: 60_000,
        stateDir,
      });

      const runPromise = adapter.start(ctx);
      await waitFor(() => emitted.length >= 1);
      await waitFor(() => logs.some((l) => l.msg.includes('debug leak check:')));
      // The state line comes after the inbound one and its cursor is committed when the run ends:
      // closing before that would leave nothing to check. Wait until it is on disk (main file or WAL).
      const persisted = () => ['provider.db', 'provider.db-wal'].map((f) => join(stateDir, f)).filter((f) => existsSync(f)).map((f) => readFileSync(f).toString('utf8')).join('');
      await waitFor(() => persisted().includes('safe-cursor-1'));
      await adapter.close();
      await runPromise;

      expect(emitted[0]?.content[0]).toEqual({ type: 'text', text: 'secrets-verified' });

      // Redaction check across all logs and status snapshot.
      const serializedLogs = JSON.stringify(logs);
      expect(serializedLogs).toContain('[REDACTED]');
      expect(serializedLogs).not.toContain(secretA);
      expect(serializedLogs).not.toContain(secretB);

      const serializedStatus = JSON.stringify(adapter.status());
      expect(serializedStatus).not.toContain(secretA);
      expect(serializedStatus).not.toContain(secretB);

      // The SQLite files' bytes must never contain any secret value. A recent write may still be in
      // the write-ahead log rather than the main file, so the cursor is looked for in both.
      const dbBytes = readFileSync(join(stateDir, 'provider.db')).toString('utf8');
      const walPath = join(stateDir, 'provider.db-wal');
      const walBytes = existsSync(walPath) ? readFileSync(walPath).toString('utf8') : '';
      expect(dbBytes + walBytes).toContain('safe-cursor-1');
      for (const bytes of [dbBytes, walBytes]) {
        expect(bytes).not.toContain(secretA);
        expect(bytes).not.toContain(secretB);
      }
    } finally {
      delete process.env.AIO_TEST_HOST_SECRET_REF;
    }
  });

  it('marks env and secret CLI args as credentials in providerChannelModule', () => {
    expect(providerChannelModule.type).toBe('provider');
    expect(providerChannelModule.ids).toEqual(['provider']);
    expect((providerChannelModule.entry.env as Record<string, unknown>)?.['x-credential']).toBe(true);

    const entry = {
      type: 'provider' as const,
      mode: 'poll' as const,
      command: 'node',
      args: ['poll.mjs', '--token', 'lit-secret', '--api-key=lit-key', '--verbose'],
      env: { GITHUB_TOKEN: 'env:GH_TOKEN' },
      secretRefs: { EXTRA_TOKEN: 'HOST_EXTRA_TOKEN' },
    };

    expect(providerChannelModule.isCredential?.(['env', 'GITHUB_TOKEN'], entry)).toBe(true);
    expect(providerChannelModule.isCredential?.(['args', '2'], entry)).toBe(true);
    expect(providerChannelModule.isCredential?.(['args', '3'], entry)).toBe(true);
    expect(providerChannelModule.isCredential?.(['args', '4'], entry)).toBe(false);
    expect(providerChannelModule.implicitEnv?.(entry)).toEqual(['HOST_EXTRA_TOKEN']);

    const resolved = providerChannelModule.resolve(
      {
        type: 'provider',
        mode: 'poll',
        command: 'node',
        cwd: './providers',
        env: { GITHUB_TOKEN: 'env:GH_TOKEN' },
        secretRefs: { EXTRA_TOKEN: 'HOST_EXTRA_TOKEN' },
      },
      {
        index: 0,
        where: 'channels[0]',
        env: { GH_TOKEN: 'resolved-secret' },
        substitute: (v) =>
          typeof v === 'object' && v !== null
            ? Object.fromEntries(
                Object.entries(v as Record<string, string>).map(([k, val]) => [
                  k,
                  val === 'env:GH_TOKEN' ? 'resolved-secret' : val,
                ]),
              )
            : v,
        path: (p) => `/abs/${p}`,
        fail(msg): never {
          throw new Error(msg);
        },
      },
    );
    expect(resolved.machine).toBe('local');
    expect(resolved.cwd).toBe('/abs/./providers');
    expect(resolved.env).toEqual({ GITHUB_TOKEN: 'resolved-secret' });
    expect(resolved.secretRefs).toEqual({ EXTRA_TOKEN: 'HOST_EXTRA_TOKEN' });
  });
});

describe('Machine placement declaration', () => {
  it('defers execution cleanly without spawning locally when machine is remote', async () => {
    const dir = makeTempDir();
    const spawnedMarker = join(dir, 'should-not-exist');
    const scriptPath = join(dir, 'touch.mjs');
    writeFileSync(scriptPath, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(spawnedMarker)}, 'spawned');`);

    const stateReports: Array<{ connected: boolean; error?: string }> = [];
    const built = await providerChannelModule.create(
      {
        type: 'provider',
        account: 'remote-gh',
        mode: 'poll',
        command: process.execPath,
        args: [scriptPath],
        machine: 'mac-mini-2',
        intervalMs: 20,
      },
      {
        index: 0,
        account: 'remote-gh',
        config: undefined,
        stateDir: join(dir, 'state'),
        log: () => {},
        acceptId: () => undefined,
        onState: (s) => stateReports.push(s),
      },
    );

    const adapter = built.adapter as ProviderChannel;
    expect(adapter.placement).toEqual({ machine: 'mac-mini-2', local: false });
    expect(adapter.status().state).toBe('remote_deferred');

    const { ctx, logs } = makeCtx({ account: 'remote-gh' });
    const runPromise = adapter.start(ctx);

    await waitFor(() => logs.some((l) => l.level === 'info' && l.msg.includes('mac-mini-2')));
    // Wait briefly to confirm nothing was spawned on the interval.
    await new Promise((r) => setTimeout(r, 80));

    expect(existsSync(spawnedMarker)).toBe(false);
    expect(adapter.status()).toMatchObject({
      providerId: 'remote-gh',
      machine: 'mac-mini-2',
      state: 'remote_deferred',
      restartCount: 0,
    });
    expect(stateReports.some((r) => r.connected)).toBe(true);

    await built.close?.();
    await runPromise;
  });
});

describe('End-to-end: examples/providers/github-notifications/poll.mjs', () => {
  it('polls mock GitHub API with auth header, advances cursor + If-Modified-Since, and deduplicates events', async () => {
    const dir = makeTempDir();
    const stateDir = join(dir, 'state');
    const mockToken = 'ghp_ExampleMockToken_XYZ_424242';
    process.env.AIO_TEST_GH_TOKEN = mockToken;

    const requests: Array<{
      url: string;
      auth: string | undefined;
      ifModifiedSince: string | undefined;
    }> = [];

    let callCount = 0;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      callCount++;
      requests.push({
        url: req.url ?? '',
        auth: req.headers.authorization,
        ifModifiedSince: req.headers['if-modified-since'],
      });

      if (req.headers.authorization !== `Bearer ${mockToken}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'Bad credentials' }));
        return;
      }

      if (callCount === 1) {
        res.writeHead(200, {
          'content-type': 'application/json',
          'last-modified': 'Wed, 02 Dec 2026 10:00:00 GMT',
        });
        res.end(
          JSON.stringify([
            {
              id: 'notif-2',
              unread: true,
              reason: 'review_requested',
              updated_at: '2026-12-02T10:00:00Z',
              subject: {
                title: 'Add custom event provider runtime',
                url: 'https://api.github.com/repos/acme/agents-io/pulls/42',
                type: 'PullRequest',
              },
              repository: { full_name: 'acme/agents-io' },
            },
            {
              id: 'notif-1',
              unread: true,
              reason: 'mention',
              updated_at: '2026-12-02T09:30:00Z',
              subject: {
                title: 'Discuss polling cursor persistence',
                url: 'https://api.github.com/repos/acme/agents-io/issues/17',
                type: 'Issue',
              },
              repository: { full_name: 'acme/agents-io' },
            },
          ]),
        );
        return;
      }

      if (callCount === 2) {
        // Returns overlapping notif-2 (must be deduplicated) plus brand-new notif-3.
        res.writeHead(200, {
          'content-type': 'application/json',
          'last-modified': 'Wed, 02 Dec 2026 10:15:00 GMT',
        });
        res.end(
          JSON.stringify([
            {
              id: 'notif-2',
              unread: true,
              reason: 'review_requested',
              updated_at: '2026-12-02T10:00:00Z',
              subject: {
                title: 'Add custom event provider runtime',
                url: 'https://api.github.com/repos/acme/agents-io/pulls/42',
                type: 'PullRequest',
              },
              repository: { full_name: 'acme/agents-io' },
            },
            {
              id: 'notif-3',
              unread: true,
              reason: 'comment',
              updated_at: '2026-12-02T10:15:00Z',
              subject: {
                title: 'Follow-up review comment',
                url: 'https://api.github.com/repos/acme/agents-io/pulls/42',
                type: 'PullRequest',
              },
              repository: { full_name: 'acme/agents-io' },
            },
          ]),
        );
        return;
      }

      // Subsequent polls return 304 Not Modified.
      res.writeHead(304, { 'last-modified': 'Wed, 02 Dec 2026 10:15:00 GMT' });
      res.end();
    });

    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('failed to bind mock server');
    const apiUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const { ctx, emitted, logs } = makeCtx({ account: 'github-notifications' });
      const adapter = new ProviderChannel({
        account: 'github-notifications',
        mode: 'poll',
        command: process.execPath,
        args: [GITHUB_EXAMPLE_SCRIPT],
        env: { GITHUB_API_URL: apiUrl },
        secretRefs: { GITHUB_TOKEN: 'AIO_TEST_GH_TOKEN' },
        resolveEnvRefs: false,
        intervalMs: 60_000,
        timeoutMs: 10_000,
        stateDir,
      });

      // Poll 1: initial fetch (no cursor, no If-Modified-Since).
      expect(await adapter.triggerPoll(ctx)).toBe(true);
      expect(emitted).toHaveLength(2);
      // Oldest first: notif-1 (Issue -> extension_event), then notif-2 (PullRequest -> pr_event).
      expect(emitted[0]?.context).toMatchObject({
        provider: 'github-notifications',
        repository: 'acme/agents-io',
        notificationId: 'notif-1',
      });
      expect(emitted[0]?.source).toMatchObject({
        kind: 'extension_event',
        provider: 'github-notifications',
        channel: { id: 'provider', kind: 'provider', name: 'github-notifications' },
      });
      expect(emitted[1]?.source).toMatchObject({
        kind: 'pr_event',
        provider: 'github-notifications',
        channel: { id: 'provider', kind: 'provider', name: 'github-notifications' },
      });
      expect(adapter.store.getState('github-notifications')).toMatchObject({
        cursor: '2026-12-02T10:00:00Z',
        state: { lastModified: 'Wed, 02 Dec 2026 10:00:00 GMT' },
      });

      // Poll 2: sends `since` and `If-Modified-Since`, deduplicates notif-2, emits notif-3, advances cursor.
      expect(await adapter.triggerPoll(ctx)).toBe(true);
      expect(emitted).toHaveLength(3);
      expect(emitted[2]?.context?.notificationId).toBe('notif-3');
      expect(adapter.store.getState('github-notifications')).toMatchObject({
        cursor: '2026-12-02T10:15:00Z',
        state: { lastModified: 'Wed, 02 Dec 2026 10:15:00 GMT' },
      });

      // Poll 3: 304 Not Modified preserves cursor and emits nothing new.
      expect(await adapter.triggerPoll(ctx)).toBe(true);
      expect(emitted).toHaveLength(3);
      expect(adapter.store.getState('github-notifications')).toMatchObject({
        cursor: '2026-12-02T10:15:00Z',
        state: { lastModified: 'Wed, 02 Dec 2026 10:15:00 GMT' },
      });

      // Verify HTTP requests made to mock server.
      expect(requests).toHaveLength(3);
      expect(requests[0]).toEqual({
        url: '/notifications',
        auth: `Bearer ${mockToken}`,
        ifModifiedSince: undefined,
      });
      expect(requests[1]).toEqual({
        url: '/notifications?since=2026-12-02T10%3A00%3A00Z',
        auth: `Bearer ${mockToken}`,
        ifModifiedSince: 'Wed, 02 Dec 2026 10:00:00 GMT',
      });
      expect(requests[2]).toEqual({
        url: '/notifications?since=2026-12-02T10%3A15%3A00Z',
        auth: `Bearer ${mockToken}`,
        ifModifiedSince: 'Wed, 02 Dec 2026 10:15:00 GMT',
      });

      await adapter.close();

      // Verify GITHUB_TOKEN never leaked into SQLite DB or logs.
      const dbText = readFileSync(join(stateDir, 'provider.db')).toString('utf8');
      expect(dbText).not.toContain(mockToken);
      expect(JSON.stringify(logs)).not.toContain(mockToken);
    } finally {
      delete process.env.AIO_TEST_GH_TOKEN;
      server.closeAllConnections();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  }, 20_000);
});
