import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalClient } from '@agents-io/kernel';

/*
 * Real child-process SIGKILL (kill -9) e2e tests for Part C outbox crash recovery:
 * - Case C1: outboundDedup channel (dedup by operationId/uuid) + Compositor :open anchor fallback
 *            + feed_deliveries 'sending' -> 'sent'.
 * - Case C2: non-dedup channel AND expired-window outboundDedup channel -> 0 resends, settled unknown,
 *            owner feed (notices.read + feed.routes owner DM) receives one "may not have arrived"
 *            notice with sanitized preview, and a second SIGKILL during delivery of that notice
 *            causes zero recursive notice loops (depth <= 1).
 */

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const DAEMON_DIST_URL = pathToFileURL(join(REPO_ROOT, 'packages/daemon/dist/index.js')).href;
const TESTKIT_DIST_URL = pathToFileURL(join(REPO_ROOT, 'packages/testkit/dist/index.js')).href;

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      // ignore cleanup errors
    }
  }
});

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function until(fn: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`until timed out after ${ms}ms`);
}

interface HttpSendRecord {
  path: string;
  account: string;
  conversationId: string;
  operationId: string;
  uuid?: string;
  text: string;
}

interface HttpFinalizeRecord {
  path: string;
  account: string;
  conversationId: string;
  providerMessageId: string;
  text: string;
}

interface FakePlatformServer {
  baseUrl: string;
  sends: HttpSendRecord[];
  uniqueMessages: Map<string, { id: string; record: HttpSendRecord }>;
  finalizes: HttpFinalizeRecord[];
  holdPaths: Set<string>;
  releaseHeld(): void;
  close(): Promise<void>;
}

async function startFakePlatform(): Promise<FakePlatformServer> {
  const sends: HttpSendRecord[] = [];
  const uniqueMessages = new Map<string, { id: string; record: HttpSendRecord }>();
  const finalizes: HttpFinalizeRecord[] = [];
  const holdPaths = new Set<string>();
  const heldResponses: Array<() => void> = [];
  let seq = 0;

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const path = (req.url ?? '/').split('?')[0] ?? '/';
      const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {};

      if (path.endsWith('/finalize')) {
        const fin: HttpFinalizeRecord = {
          path,
          account: String(body.account ?? ''),
          conversationId: String(body.conversationId ?? ''),
          providerMessageId: String(body.providerMessageId ?? ''),
          text: String(body.text ?? ''),
        };
        finalizes.push(fin);
        const respond = () => {
          if (res.writableEnded) return;
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ ok: true }));
        };
        if (holdPaths.has(path)) heldResponses.push(respond);
        else respond();
        return;
      }

      const rec: HttpSendRecord = {
        path,
        account: String(body.account ?? ''),
        conversationId: String(body.conversationId ?? ''),
        operationId: String(body.operationId ?? ''),
        ...(typeof body.uuid === 'string' ? { uuid: body.uuid } : {}),
        text: String(body.text ?? ''),
      };
      sends.push(rec);

      let messageId: string;
      if (rec.uuid) {
        const existing = uniqueMessages.get(`${path}:${rec.uuid}`);
        if (existing) {
          messageId = existing.id;
        } else {
          messageId = `pm_${++seq}`;
          uniqueMessages.set(`${path}:${rec.uuid}`, { id: messageId, record: rec });
        }
      } else {
        messageId = `pm_${++seq}`;
        uniqueMessages.set(`${path}:no-dedup:${seq}`, { id: messageId, record: rec });
      }

      const respond = () => {
        if (res.writableEnded) return;
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ providerMessageId: messageId }));
      };

      if (holdPaths.has(path)) {
        heldResponses.push(respond);
      } else {
        respond();
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('failed to bind fake platform server');

  const api: FakePlatformServer = {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    sends,
    uniqueMessages,
    finalizes,
    holdPaths,
    releaseHeld() {
      for (const fn of heldResponses.splice(0)) fn();
    },
    async close() {
      api.releaseHeld();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  cleanups.push(() => api.close());
  return api;
}

/** Write the child daemon runner script into `dir` so each test spawns a real `node` process. */
function writeChildRunner(dir: string): string {
  const scriptPath = join(dir, 'child-daemon.mjs');
  const script = `
import { createHash } from 'node:crypto';
import { Gateway, resolveConfig } from ${JSON.stringify(DAEMON_DIST_URL)};
import { FakeHarness } from ${JSON.stringify(TESTKIT_DIST_URL)};

const opts = JSON.parse(process.env.AIO_CHILD_OPTS);

function uuidFor(account, opId) {
  return createHash('sha256').update(account + '\\0' + opId).digest('hex').slice(0, 50);
}

function makeHttpChannel(spec) {
  let emitFn;
  return {
    id: spec.id,
    caps() {
      return {
        text: { maxChars: 16000, markdown: 'full' },
        edit: !!spec.edit,
        buttons: !!spec.edit,
        media: { in: [], out: [] },
        voiceOut: 'none',
        threads: false,
        approvals: 'none',
        defaultTier: spec.edit ? 'card' : 'final',
        evidence: ['platform_signed'],
        declaresSender: true,
        ...(spec.edit ? { pacing: { openDelayMs: 0 } } : {}),
        ...(spec.outboundDedupWindowMs > 0 ? { outboundDedup: { windowMs: spec.outboundDedupWindowMs } } : {}),
      };
    },
    async start(ctx) {
      emitFn = ctx.emit;
      await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve, { once: true }));
    },
    async send(route, msg, op) {
      const uuid = spec.sendUuid ? uuidFor(route.account, op.operationId) : undefined;
      const res = await fetch(opts.platformUrl + spec.sendPath, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          account: route.account,
          conversationId: route.conversationId,
          operationId: op.operationId,
          ...(uuid ? { uuid } : {}),
          text: msg.text,
        }),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.json();
    },
    ...(spec.edit
      ? {
          async edit(route, providerMessageId, msg) {
            await fetch(opts.platformUrl + spec.finalizePath, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                account: route.account,
                conversationId: route.conversationId,
                providerMessageId,
                text: msg.text,
              }),
            });
          },
          async finalize(route, providerMessageId, msg) {
            await fetch(opts.platformUrl + spec.finalizePath, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                account: route.account,
                conversationId: route.conversationId,
                providerMessageId,
                text: msg.text,
              }),
            });
          },
        }
      : {}),
    injectInbound(env) {
      return emitFn(env);
    },
  };
}

// Minimal blocking harness: holds any started turn open until daemon stops/dies.
const blockingHarness = new FakeHarness(async (t) => {
  await new Promise((_resolve, reject) => {
    if (t.signal.aborted) return reject(new Error('aborted'));
    t.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
});

const channels = opts.channels.map((spec) => ({
  adapter: makeHttpChannel(spec),
  account: spec.account ?? 'default',
}));

const config = resolveConfig(opts.rawConfig, { env: {}, baseDir: opts.dataDir, cwd: opts.dataDir });
const gw = await Gateway.start({
  config,
  harness: blockingHarness,
  buildHarness: () => blockingHarness,
  channels,
  policy: {
    owners: opts.owners,
    identify: async (a) => ({
      kind: 'human',
      principal: { id: a.channel + ':' + a.channelUserId, labels: ['owner'] },
    }),
  },
  outboxAttemptTimeoutMs: 5000,
  logger: () => {},
});

// Run any startup action requested by the parent (e.g. inject inbound message or wait-free notice).
if (opts.trigger === 'c1-start') {
  const dedupCh = channels.find((c) => c.adapter.id === 'dedup-ch');
  // 1. Trigger a turn whose Compositor opens a streaming :open card (held in flight by parent HTTP server).
  await dedupCh.adapter.injectInbound({
    v: 1,
    id: 'env-c1-turn',
    channel: 'dedup-ch',
    account: 'default',
    conversation: { id: 'conv-turn', kind: 'dm' },
    sender: { channelUserId: 'alice', evidence: 'platform_signed' },
    content: [{ type: 'text', text: 'start a turn' }],
    replyRoute: { channel: 'dedup-ch', account: 'default', conversationId: 'conv-turn' },
    sentAt: Date.now(),
    receivedAt: Date.now(),
  });
  // 2. Trigger an owner notice routed via feed.routes to dedup-ch ('sending' -> held in flight).
  gw.waits.addOwnerNotice(
    'c1-feed-notice',
    { code: 'tell', text: 'Hello feed recipient', target: 's:c1-feed' },
    's:c1-feed',
  );
} else if (opts.trigger === 'c2-start') {
  // Start two in-flight sends: one on non-dedup channel with secret text, one on short-window dedup channel.
  const nonDedup = channels.find((c) => c.adapter.id === 'nondedup-ch');
  const shortDedup = channels.find((c) => c.adapter.id === 'short-dedup-ch');
  void gw.outbox.send(nonDedup.adapter, {
    operationId: 'op-c2-nondedup',
    sessionKey: 's:c2-main',
    turnId: 'turn-c2-1',
    route: { channel: 'nondedup-ch', account: 'default', conversationId: 'conv-nd' },
    msg: { text: 'Weekly status report Bearer sk-secret-9999999999999999' },
    kind: 'reply',
  });
  void gw.outbox.send(shortDedup.adapter, {
    operationId: 'op-c2-expired',
    sessionKey: 's:c2-main',
    turnId: 'turn-c2-2',
    route: { channel: 'short-dedup-ch', account: 'default', conversationId: 'conv-sd' },
    msg: { text: 'Short window alert' },
    kind: 'reply',
  });
} else if (opts.trigger === 'c2-loop-seed') {
  const nonDedup = channels.find((c) => c.adapter.id === 'nondedup-ch');
  void gw.outbox.send(nonDedup.adapter, {
    operationId: 'op-c2-loop',
    sessionKey: 's:c2-loop',
    turnId: 'turn-loop',
    route: { channel: 'nondedup-ch', account: 'default', conversationId: 'conv-nd' },
    msg: { text: 'Message whose uncertain notice will also crash' },
    kind: 'reply',
  });
}

process.stdout.write(JSON.stringify({ ready: true, socketPath: config.socketPath, logPath: config.logPath, token: gw.token }) + '\\n');

process.on('SIGTERM', async () => {
  await gw.stop().catch(() => undefined);
  process.exit(0);
});
`;
  writeFileSync(scriptPath, script, 'utf8');
  return scriptPath;
}

interface SpawnedDaemon {
  child: ChildProcess;
  socketPath: string;
  logPath: string;
  token: string;
  killHard(): Promise<void>;
  stopClean(): Promise<void>;
}

async function spawnChildDaemon(scriptPath: string, childOpts: Record<string, unknown>): Promise<SpawnedDaemon> {
  const child = spawn(process.execPath, [scriptPath], {
    env: { ...process.env, AIO_CHILD_OPTS: JSON.stringify(childOpts) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stderrChunks: string[] = [];
  child.stderr?.on('data', (d: Buffer) => stderrChunks.push(d.toString('utf8')));

  const killHard = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (child.pid) {
      try {
        process.kill(child.pid, 'SIGKILL');
      } catch {
        // already exited
      }
    }
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once('exit', () => resolve());
    });
  };
  cleanups.push(killHard);

  const ready = await new Promise<{ socketPath: string; logPath: string; token: string }>((resolve, reject) => {
    let buf = '';
    const onExit = (code: number | null, sig: NodeJS.Signals | null) => {
      reject(new Error(`child daemon exited before ready (code=${code}, sig=${sig}): ${stderrChunks.join('')}`));
    };
    child.once('exit', onExit);
    child.stdout?.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        const line = buf.slice(0, nl);
        try {
          const parsed = JSON.parse(line) as { ready?: boolean; socketPath: string; logPath: string; token: string };
          if (parsed.ready) {
            child.off('exit', onExit);
            resolve({ socketPath: parsed.socketPath, logPath: parsed.logPath, token: parsed.token });
          }
        } catch {
          // ignore non-json stdout
        }
      }
    });
  });

  const stopClean = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    await Promise.race([
      new Promise<void>((resolve) => child.once('exit', () => resolve())),
      new Promise<void>((resolve) => setTimeout(resolve, 3000)).then(killHard),
    ]);
  };

  return { child, socketPath: ready.socketPath, logPath: ready.logPath, token: ready.token, killHard, stopClean };
}

describe('Outbox crash recovery under real child-process SIGKILL (Part C)', () => {
  it('Case C1: SIGKILL mid-send on outboundDedup channel replays once with identical uuid, Compositor adopts :open without duplicate :final, and feed_deliveries moves sending -> sent #DL-1 #DL-2 #FD-5', async () => {
    const dir = makeTmpDir('aio-c1-');
    const scriptPath = writeChildRunner(dir);
    const platform = await startFakePlatform();
    platform.holdPaths.add('/dedup/send');

    const baseOpts = {
      dataDir: dir,
      platformUrl: platform.baseUrl,
      owners: ['dedup-ch:alice'],
      channels: [
        { id: 'dedup-ch', account: 'default', edit: true, sendUuid: true, outboundDedupWindowMs: 45 * 60_000, sendPath: '/dedup/send', finalizePath: '/dedup/finalize' },
      ],
      rawConfig: {
        dataDir: dir,
        harnesses: { h: { use: 'claude-code' } },
        agents: { main: { harness: 'h' } },
        defaultAgent: 'main',
        policy: { owners: ['dedup-ch:alice'] },
        bindings: [
          { id: 'b-turn', match: { channel: 'dedup-ch', conversation: 'conv-turn' }, on: 'dispatch', agent: 'main', session: { key: 's:c1-turn' } },
        ],
        feed: {
          routes: [
            { id: 'r-feed', when: ['letter', 'failed', 'notice'], to: { channel: 'dedup-ch', account: 'default', conversationId: 'conv-feed' } },
          ],
        },
      },
    };

    // 1. Start child #1; wait until both :open card AND feed notice reach the held HTTP endpoint.
    const d1 = await spawnChildDaemon(scriptPath, { ...baseOpts, trigger: 'c1-start' });
    await until(() => platform.sends.some((s) => s.conversationId === 'conv-turn') && platform.sends.some((s) => s.conversationId === 'conv-feed'));

    const openReq1 = platform.sends.find((s) => s.conversationId === 'conv-turn')!;
    const feedReq1 = platform.sends.find((s) => s.conversationId === 'conv-feed')!;
    expect(openReq1.operationId).toMatch(/:open$/);
    expect(feedReq1.operationId.startsWith('feed:')).toBe(true);

    // Confirm on-disk state BEFORE SIGKILL: in-flight marks exist, render.anchor is absent, feed_deliveries is 'sending'.
    const preDb = new DatabaseSync(d1.logPath, { readOnly: true });
    const preInFlight = (preDb.prepare('SELECT operation_id FROM daemon_outbox_inflight').all() as Array<{ operation_id: string }>).map((r) => r.operation_id);
    const preFeedStatus = (preDb.prepare("SELECT status FROM feed_deliveries WHERE event_id = 'c1-feed-notice'").get() as { status: string } | undefined)?.status;
    const preAnchors = (preDb.prepare("SELECT json FROM events WHERE session_key = 's:c1-turn'").all() as Array<{ json: string }>).filter((r) => (JSON.parse(r.json) as { body: { t: string } }).body.t === 'render.anchor');
    preDb.close();
    expect(preInFlight).toContain(openReq1.operationId);
    expect(preInFlight).toContain(feedReq1.operationId);
    expect(preFeedStatus).toBe('sending');
    expect(preAnchors).toHaveLength(0);

    // 2. Real SIGKILL (kill -9) while both sends are in flight!
    await d1.killHard();

    // 3. Unhold HTTP responses and start replacement child #2 on the exact same dataDir.
    platform.holdPaths.delete('/dedup/send');
    platform.releaseHeld();
    const d2 = await spawnChildDaemon(scriptPath, { ...baseOpts });

    // Wait for Compositor.restore() -> finish() to finalize the replayed :open card in place!
    await until(() => platform.finalizes.some((f) => f.conversationId === 'conv-turn') && platform.sends.some((send) => send.text.startsWith('[turn_cut]')));
    await d2.stopClean();

    // 4. Verify replay exactness:
    const turnSends = platform.sends.filter((s) => s.conversationId === 'conv-turn');
    const feed = platform.sends.filter((send) => send.conversationId === 'conv-feed');
    const feedSends = feed.filter((send) => send.operationId === feedReq1.operationId);
    expect(feed.filter((send) => send.operationId !== feedReq1.operationId)).toEqual([
      expect.objectContaining({ text: expect.stringMatching(/^\[turn_cut\].*s:c1-turn/) }),
    ]);
    // Exactly 2 HTTP calls each (original before SIGKILL + 1 replay after restart), identical operationId & uuid, NO duplicate :final send!
    expect(turnSends).toHaveLength(2);
    expect(turnSends[1]!.operationId).toBe(turnSends[0]!.operationId);
    expect(turnSends[1]!.uuid).toBe(turnSends[0]!.uuid);
    expect(feedSends).toHaveLength(2);
    expect(feedSends[1]!.operationId).toBe(feedSends[0]!.operationId);
    expect(feedSends[1]!.uuid).toBe(feedSends[0]!.uuid);

    // Recipient saw exactly 1 unique message on conv-turn and 1 on conv-feed (platform deduped by uuid).
    const turnUnique = [...platform.uniqueMessages.values()].filter((u) => u.record.conversationId === 'conv-turn');
    const feedUnique = [...platform.uniqueMessages.values()].filter((u) => u.record.conversationId === 'conv-feed');
    expect(turnUnique).toHaveLength(1);
    expect(feedUnique).toHaveLength(2);
    expect(feedUnique.filter((entry) => entry.record.operationId === feedReq1.operationId)).toHaveLength(1);

    // Compositor.restore() adopted the replayed :open messageId via outbox.get() fallback and finalized it in place.
    expect(platform.finalizes.filter((f) => f.conversationId === 'conv-turn')).toHaveLength(1);
    expect(platform.finalizes[0]!.providerMessageId).toBe(turnUnique[0]!.id);

    // Durable SQLite state: delivery.settled records 'delivered' for :open, feed_deliveries moved 'sending' -> 'sent'.
    const postDb = new DatabaseSync(d2.logPath, { readOnly: true });
    const settledBodies = (postDb.prepare("SELECT json FROM events WHERE session_key = 's:c1-turn'").all() as Array<{ json: string }>)
      .map((r) => (JSON.parse(r.json) as { body: { t: string; operationId?: string; result?: string; providerMessageId?: string } }).body)
      .filter((b) => b.t === 'delivery.settled');
    expect(settledBodies).toContainEqual(
      expect.objectContaining({ t: 'delivery.settled', operationId: openReq1.operationId, result: 'delivered', providerMessageId: turnUnique[0]!.id }),
    );
    const postFeedRow = postDb.prepare("SELECT status, provider_message_id FROM feed_deliveries WHERE event_id = 'c1-feed-notice'").get() as { status: string; provider_message_id: string };
    expect(postFeedRow).toEqual({ status: 'sent', provider_message_id: feedUnique[0]!.id });
    postDb.close();
  }, 20_000);

  it('Case C2: SIGKILL mid-send on non-dedup and expired-window dedup channels -> 0 resends, settled unknown, owner notices + DM receive "may not have arrived" with redacted preview, and second SIGKILL causes no notice loop #DL-1 #DL-2 #FD-5', async () => {
    const dir = makeTmpDir('aio-c2-');
    const scriptPath = writeChildRunner(dir);
    const platform = await startFakePlatform();
    platform.holdPaths.add('/nondedup/send');
    platform.holdPaths.add('/short-dedup/send');

    const baseOpts = {
      dataDir: dir,
      platformUrl: platform.baseUrl,
      owners: ['owner-dm:alice'],
      channels: [
        { id: 'nondedup-ch', account: 'default', edit: false, sendUuid: false, outboundDedupWindowMs: 0, sendPath: '/nondedup/send' },
        { id: 'short-dedup-ch', account: 'default', edit: false, sendUuid: true, outboundDedupWindowMs: 60, sendPath: '/short-dedup/send' },
        { id: 'owner-dm', account: 'default', edit: false, sendUuid: false, outboundDedupWindowMs: 0, sendPath: '/owner-dm/send' },
      ],
      rawConfig: {
        dataDir: dir,
        harnesses: { h: { use: 'claude-code' } },
        agents: { main: { harness: 'h' } },
        defaultAgent: 'main',
        policy: { owners: ['owner-dm:alice'] },
        feed: {
          routes: [
            { id: 'r-owner-dm', to: { channel: 'owner-dm', account: 'default', conversationId: 'dm-alice' } },
          ],
        },
      },
    };

    // 1. Start child #1; wait until both sends hit the held endpoints.
    const d1 = await spawnChildDaemon(scriptPath, { ...baseOpts, trigger: 'c2-start' });
    await until(() =>
      platform.sends.some((s) => s.path === '/nondedup/send' && s.operationId === 'op-c2-nondedup') &&
      platform.sends.some((s) => s.path === '/short-dedup/send' && s.operationId === 'op-c2-expired'),
    );

    // 2. SIGKILL child #1 and wait > 120ms so short-dedup-ch's 60ms window expires.
    await d1.killHard();
    await new Promise((r) => setTimeout(r, 120));
    platform.holdPaths.delete('/nondedup/send');
    platform.holdPaths.delete('/short-dedup/send');
    platform.releaseHeld();

    // 3. Start child #2; verify 0 resends on both channels, settled unknown, and owner feed + DM receive notices!
    const d2 = await spawnChildDaemon(scriptPath, { ...baseOpts });
    await until(() => platform.sends.filter((s) => s.path === '/owner-dm/send').length === 2);

    expect(platform.sends.filter((s) => s.operationId === 'op-c2-nondedup')).toHaveLength(1);
    expect(platform.sends.filter((s) => s.operationId === 'op-c2-expired')).toHaveLength(1);

    // Query notices.read via LocalClient on child #2's real Unix socket!
    const client = await LocalClient.connect(d2.socketPath);
    cleanups.push(() => client.close());
    const readRes = await client.noticesRead({ all: true });
    const uncertainNotices = readRes.notices.filter((n) => n.eventId.startsWith('delivery_uncertain:'));
    expect(uncertainNotices.map((n) => n.eventId).sort()).toEqual([
      'delivery_uncertain:op-c2-expired',
      'delivery_uncertain:op-c2-nondedup',
    ]);
    const ndNotice = uncertainNotices.find((n) => n.eventId === 'delivery_uncertain:op-c2-nondedup')!;
    expect(ndNotice.block.event).toBe('notice');
    if (ndNotice.block.event === 'notice') {
      expect(ndNotice.block.text).toContain('may not have arrived');
      expect(ndNotice.block.text).toContain('Weekly status report');
      expect(ndNotice.block.text).not.toContain('sk-secret-9999999999999999');
    }

    // Owner DM also received both notices with "may not have arrived" and redacted preview.
    const dmSends = platform.sends.filter((s) => s.path === '/owner-dm/send');
    expect(dmSends).toHaveLength(2);
    expect(dmSends.every((m) => m.text.includes('may not have arrived'))).toBe(true);
    expect(dmSends.some((m) => m.text.includes('Weekly status report') && !m.text.includes('sk-secret-9999999999999999'))).toBe(true);
    expect(dmSends.some((m) => m.text.includes('Short window alert'))).toBe(true);

    // Check delivery.settled events in SQLite are 'unknown'
    await d2.stopClean();
    client.close();
    const midDb = new DatabaseSync(d2.logPath, { readOnly: true });
    const settled = (midDb.prepare("SELECT json FROM events WHERE session_key = 's:c2-main'").all() as Array<{ json: string }>)
      .map((r) => (JSON.parse(r.json) as { body: { t: string; operationId?: string; result?: string } }).body)
      .filter((b) => b.t === 'delivery.settled');
    expect(settled).toContainEqual(expect.objectContaining({ t: 'delivery.settled', operationId: 'op-c2-nondedup', result: 'unknown' }));
    expect(settled).toContainEqual(expect.objectContaining({ t: 'delivery.settled', operationId: 'op-c2-expired', result: 'unknown' }));
    midDb.close();

    // 4. Loop prevention test: SIGKILL during delivery of the "may not have arrived" notice itself!
    platform.holdPaths.add('/nondedup/send');
    const d3 = await spawnChildDaemon(scriptPath, { ...baseOpts, trigger: 'c2-loop-seed' });
    await until(() => platform.sends.some((s) => s.operationId === 'op-c2-loop'));
    await d3.killHard();
    platform.holdPaths.delete('/nondedup/send');
    platform.releaseHeld();

    // Hold /owner-dm/send so child #4 is killed WHILE delivering the delivery_uncertain:op-c2-loop notice!
    platform.holdPaths.add('/owner-dm/send');
    const dmBefore = platform.sends.filter((s) => s.path === '/owner-dm/send').length;
    const d4 = await spawnChildDaemon(scriptPath, { ...baseOpts });
    await until(() => platform.sends.filter((s) => s.path === '/owner-dm/send').length === dmBefore + 1);
    const loopFeedOpId = platform.sends.filter((s) => s.path === '/owner-dm/send')[dmBefore]!.operationId;
    expect(loopFeedOpId.startsWith('feed:')).toBe(true);

    // Real SIGKILL mid-delivery of the delivery_uncertain notice!
    await d4.killHard();
    platform.holdPaths.delete('/owner-dm/send');
    platform.releaseHeld();

    // Start child #5: MUST settle feed:<id> as unknown -> failed, with ZERO nested delivery_uncertain:feed:... notices!
    const d5 = await spawnChildDaemon(scriptPath, { ...baseOpts });
    await new Promise((r) => setTimeout(r, 150));

    const c5 = await LocalClient.connect(d5.socketPath);
    cleanups.push(() => c5.close());
    const finalNotices = await c5.noticesRead({ all: true });
    const nested = finalNotices.notices.filter((n) => n.eventId.startsWith('delivery_uncertain:feed:'));
    expect(nested).toEqual([]);
    // No extra sends on /owner-dm/send (loopFeedOpId was not resent and no nested notice was sent)
    expect(platform.sends.filter((s) => s.path === '/owner-dm/send')).toHaveLength(dmBefore + 1);

    await d5.stopClean();
    c5.close();

    // Verify feed_deliveries row for delivery_uncertain:op-c2-loop is 'failed'
    const endDb = new DatabaseSync(d5.logPath, { readOnly: true });
    const loopRow = endDb.prepare("SELECT status FROM feed_deliveries WHERE event_id = 'delivery_uncertain:op-c2-loop'").get() as { status: string };
    expect(loopRow).toEqual({ status: 'failed' });
    endDb.close();
  }, 25_000);
});
