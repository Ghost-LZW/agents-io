import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { parseInputSource, type ChannelContext, type EmitResult, type InboundEnvelope } from '@agents-io/protocol';
import {
  HttpWebhookAdapter,
  WebhookStore,
  WebhookVerifier,
  computeWebhookSignature,
  httpWebhookChannelModule,
  verifyWebhookSignature,
  type HttpWebhookChannelEntry,
  type HttpWebhookConfig,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aio-http-webhook-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

interface RunningAdapter {
  adapter: HttpWebhookAdapter;
  controller: AbortController;
  started: Promise<void>;
  stop: () => Promise<void>;
  logs: Array<{ level: string; msg: string; data?: unknown }>;
}

async function startAdapter(
  cfg: HttpWebhookConfig,
  opts: {
    account?: string;
    stateDir?: string;
    now?: () => number;
    emit: (env: InboundEnvelope) => Promise<EmitResult>;
  },
): Promise<RunningAdapter> {
  let resolveListening!: () => void;
  const listening = new Promise<void>((r) => {
    resolveListening = r;
  });

  const adapter = new HttpWebhookAdapter(cfg, {
    ...(opts.account ? { account: opts.account } : {}),
    ...(opts.stateDir ? { stateDir: opts.stateDir } : {}),
    ...(opts.now ? { now: opts.now } : {}),
    onListening: () => resolveListening(),
  });

  const controller = new AbortController();
  const logs: Array<{ level: string; msg: string; data?: unknown }> = [];
  const ctx: ChannelContext = {
    account: opts.account ?? 'default',
    config: cfg,
    signal: controller.signal,
    emit: opts.emit,
    log: (level, msg, data) => {
      logs.push({ level, msg, data });
    },
  };

  const started = adapter.start(ctx);
  await listening;

  return {
    adapter,
    controller,
    started,
    logs,
    stop: async () => {
      controller.abort();
      await started;
      await adapter.close();
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function sendChunkedRequest(
  urlStr: string,
  chunks: Buffer[],
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: url.pathname,
        method: 'POST',
        headers: {
          ...headers,
          'transfer-encoding': 'chunked',
        },
      },
      (res) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(parts).toString('utf8') });
        });
      },
    );

    req.on('error', (err) => {
      // Server may close the socket after flushing a 413 response while client is still writing.
      if ((err as NodeJS.ErrnoException).code === 'ECONNRESET' || (err as NodeJS.ErrnoException).code === 'EPIPE') return;
      reject(err);
    });

    for (const chunk of chunks) {
      if (req.destroyed) break;
      req.write(chunk);
    }
    if (!req.destroyed) req.end();
  });
}

describe('verifyWebhookSignature & WebhookVerifier', () => {
  const secret = 'whsec_test_super_secret_key_12345';

  it('verifies default timestamp.body hex signatures with unix seconds, unix ms, and ISO-8601', () => {
    const nowMs = Date.UTC(2026, 5, 1, 12, 0, 0);
    const body = JSON.stringify({ event: 'deploy', ok: true });

    const formats = [
      String(Math.floor(nowMs / 1000)),
      String(nowMs),
      new Date(nowMs - 10_000).toISOString(),
    ];

    for (const ts of formats) {
      const verifier = new WebhookVerifier({ secret, now: () => nowMs });
      const { headers } = verifier.sign(body, ts);
      const res = verifier.verify(body, headers);
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.timestampMs).toBeTypeOf('number');
    }
  });

  it('supports base64 raw digests, custom headers, custom separator, and body-only mode', () => {
    const nowMs = Date.UTC(2026, 5, 1, 12, 0, 0);
    const body = '{"action":"opened"}';

    // Custom header + base64 + empty prefix + custom separator
    const custom = new WebhookVerifier({
      secret,
      signatureHeader: 'X-Custom-Sig',
      signaturePrefix: '',
      signatureFormat: 'base64',
      timestampHeader: 'X-Custom-Ts',
      timestampSeparator: ':',
      now: () => nowMs,
    });
    const signedCustom = custom.sign(body, String(Math.floor(nowMs / 1000)));
    expect(signedCustom.signature).not.toContain('sha256=');
    expect(custom.verify(body, signedCustom.headers)).toMatchObject({ ok: true });

    // Body-only mode (e.g. provider without timestamp header)
    const bodyOnlySig = computeWebhookSignature(body, {
      secret,
      signaturePrefix: 'sha256=',
      signatureFormat: 'hex',
      signingPayload: 'body',
    });
    const res = verifyWebhookSignature(
      body,
      { 'x-hub-signature-256': bodyOnlySig },
      {
        secret,
        signatureHeader: 'x-hub-signature-256',
        signingPayload: 'body',
        timestampHeader: '',
      },
    );
    expect(res).toEqual({ ok: true });
  });

  it('rejects invalid signatures, missing headers, wrong prefix, and timestamps outside replay window', () => {
    const nowMs = Date.UTC(2026, 5, 1, 12, 0, 0);
    const body = '{"hello":"world"}';
    const verifier = new WebhookVerifier({ secret, replayWindowSec: 300, now: () => nowMs });
    const validTs = String(Math.floor(nowMs / 1000));
    const { headers } = verifier.sign(body, validTs);

    // Tampered body
    expect(verifier.verify('{"hello":"tampered"}', headers)).toMatchObject({ ok: false, reason: 'invalid_signature' });

    // Missing signature header
    expect(verifier.verify(body, { 'x-webhook-timestamp': validTs })).toMatchObject({
      ok: false,
      reason: 'missing_signature',
    });

    // Wrong signature header name
    expect(
      verifier.verify(body, { 'x-wrong-header': headers['x-webhook-signature-256'], 'x-webhook-timestamp': validTs }),
    ).toMatchObject({ ok: false, reason: 'missing_signature' });

    // Wrong prefix
    expect(
      verifier.verify(body, {
        'x-webhook-signature-256': headers['x-webhook-signature-256']!.replace('sha256=', 'sha1='),
        'x-webhook-timestamp': validTs,
      }),
    ).toMatchObject({ ok: false, reason: 'invalid_signature_prefix' });

    // Expired timestamp (> 300s old)
    const oldTs = String(Math.floor(nowMs / 1000) - 301);
    const oldSigned = verifier.sign(body, oldTs);
    expect(verifier.verify(body, oldSigned.headers)).toMatchObject({ ok: false, reason: 'timestamp_expired' });

    // Future timestamp (> 300s ahead)
    const futureTs = String(Math.floor(nowMs / 1000) + 301);
    const futureSigned = verifier.sign(body, futureTs);
    expect(verifier.verify(body, futureSigned.headers)).toMatchObject({ ok: false, reason: 'timestamp_in_future' });

    // Missing / invalid timestamp
    expect(verifier.verify(body, { 'x-webhook-signature-256': headers['x-webhook-signature-256'] })).toMatchObject({
      ok: false,
      reason: 'missing_timestamp',
    });
    expect(
      verifier.verify(body, {
        'x-webhook-signature-256': headers['x-webhook-signature-256'],
        'x-webhook-timestamp': 'not-a-timestamp',
      }),
    ).toMatchObject({ ok: false, reason: 'invalid_timestamp' });
  });

  it('does not leak secret via JSON.stringify or util.inspect', () => {
    const verifier = new WebhookVerifier({ secret });
    expect(JSON.stringify(verifier)).not.toContain(secret);
    expect(inspect(verifier)).not.toContain(secret);
  });
});

describe('HttpWebhookAdapter', () => {
  const secret = 'whsec_adapter_secret_987654';

  it('persists verified request in SQLite BEFORE returning 202 and emits InboundEnvelope with typed webhook source', async () => {
    const stateDir = makeTempDir();
    const emitted: InboundEnvelope[] = [];
    let releaseEmit!: () => void;
    const emitGate = new Promise<void>((r) => {
      releaseEmit = r;
    });

    const running = await startAdapter(
      {
        listen: '127.0.0.1:0',
        endpoints: {
          deployments: {
            secret,
            eventTypeHeader: 'x-webhook-event',
          },
        },
      },
      {
        account: 'prod',
        stateDir,
        emit: async (env) => {
          await emitGate;
          emitted.push(env);
          return { accepted: true, inputId: 'in_1' };
        },
      },
    );

    try {
      const endpointId = running.adapter.endpointId('deployments')!;
      expect(endpointId).toMatch(/^[A-Za-z0-9_-]{32}$/);
      const url = running.adapter.endpointUrl('deployments')!;

      const verifier = new WebhookVerifier({ secret });
      const payload = JSON.stringify({ sender: { login: 'release-bot' }, service: 'api', version: '2.1.0' });
      const { headers } = verifier.sign(payload);

      const res = await fetch(url, {
        method: 'POST',
        headers: {
          ...headers,
          'content-type': 'application/json',
          'x-webhook-id': 'evt_001',
          'x-webhook-event': 'release.created',
        },
        body: payload,
      });

      expect(res.status).toBe(202);
      const body = (await res.json()) as { accepted: boolean; duplicate: boolean; eventId: string };
      expect(body).toEqual({ accepted: true, duplicate: false, eventId: 'evt_001' });

      // BEFORE emit() completes, the event MUST already be persisted in SQLite!
      const inspectStore = new WebhookStore({ stateDir });
      try {
        const persistedBeforeEmit = inspectStore.getEvent(endpointId, 'evt_001');
        expect(persistedBeforeEmit).toBeDefined();
        expect(persistedBeforeEmit?.status).toBe('pending');
      } finally {
        inspectStore.close();
      }
      expect(emitted).toHaveLength(0);

      // Verify secret is never persisted anywhere in the SQLite file on disk
      const sqliteBytes = readFileSync(join(stateDir, 'webhooks.sqlite'));
      expect(sqliteBytes.includes(Buffer.from(secret, 'utf8'))).toBe(false);

      // Release emit() and wait for delivery
      releaseEmit();
      await waitFor(() => emitted.length === 1);

      const env = emitted[0]!;
      expect(env.v).toBe(1);
      expect(env.channel).toBe('http-webhook');
      expect(env.account).toBe('prod');
      expect(env.id).toBe('deployments:evt_001');
      expect(env.conversation).toEqual({ id: 'deployments', kind: 'other' });
      expect(env.sender).toEqual({ channelUserId: 'release-bot', evidence: 'platform_signed' });
      expect(env.replyRoute).toBeNull();
      expect(env.source).toEqual({
        kind: 'webhook',
        webhook: 'deployments',
        channel: { id: 'http-webhook', kind: 'webhook', name: 'deployments' },
      });
      expect(parseInputSource(env.source)).toEqual(env.source);
      expect(env.context).toMatchObject({
        webhook: 'deployments',
        providerEventId: 'evt_001',
        endpointId,
        eventType: 'release.created',
      });
      expect(env.content[0]).toMatchObject({ type: 'text' });
      expect((env.content[0] as { type: 'text'; text: string }).text).toContain('"service": "api"');
      expect(env.content[1]).toEqual({
        type: 'event',
        name: 'webhook.deployments.release.created',
        data: {
          webhook: 'deployments',
          providerEventId: 'evt_001',
          eventType: 'release.created',
          payload: { sender: { login: 'release-bot' }, service: 'api', version: '2.1.0' },
        },
      });

      // Row transitions to delivered
      await waitFor(() => {
        const s = new WebhookStore({ stateDir });
        try {
          return s.getEvent(endpointId, 'evt_001')?.status === 'delivered';
        } finally {
          s.close();
        }
      });
    } finally {
      await running.stop();
    }
  });

  it('returns 401 for bad signature/header/timestamp, 404 for unknown endpoint, 405 for non-POST, 400 for missing eventId', async () => {
    const nowMs = Date.UTC(2026, 5, 1, 12, 0, 0);
    const emitted: InboundEnvelope[] = [];

    const running = await startAdapter(
      {
        listen: '127.0.0.1:0',
        endpoints: {
          alerts: { secret, replayWindowSec: 300 },
        },
      },
      {
        now: () => nowMs,
        emit: async (env) => {
          emitted.push(env);
          return { accepted: true };
        },
      },
    );

    try {
      const addr = running.adapter.address()!;
      const validUrl = running.adapter.endpointUrl('alerts')!;
      const verifier = new WebhookVerifier({ secret, now: () => nowMs });
      const payload = JSON.stringify({ msg: 'cpu high' });

      // 404 unknown endpoint id
      const r404 = await fetch(`http://${addr.host}:${addr.port}/webhooks/does-not-exist`, {
        method: 'POST',
        body: payload,
      });
      expect(r404.status).toBe(404);

      // 405 non-POST on valid endpoint
      const r405 = await fetch(validUrl, { method: 'GET' });
      expect(r405.status).toBe(405);
      expect(r405.headers.get('allow')).toBe('POST');

      // 401 invalid HMAC signature
      const validHeaders = verifier.sign(payload).headers;
      const rBadSig = await fetch(validUrl, {
        method: 'POST',
        headers: {
          ...validHeaders,
          'x-webhook-signature-256': 'sha256=' + '0'.repeat(64),
          'x-webhook-id': 'evt_bad_sig',
        },
        body: payload,
      });
      expect(rBadSig.status).toBe(401);

      // 401 wrong signature header
      const rWrongHeader = await fetch(validUrl, {
        method: 'POST',
        headers: {
          'x-other-sig': validHeaders['x-webhook-signature-256']!,
          'x-webhook-timestamp': validHeaders['x-webhook-timestamp']!,
          'x-webhook-id': 'evt_wrong_hdr',
        },
        body: payload,
      });
      expect(rWrongHeader.status).toBe(401);

      // 401 expired timestamp
      const expiredHeaders = verifier.sign(payload, String(Math.floor(nowMs / 1000) - 600)).headers;
      const rExpired = await fetch(validUrl, {
        method: 'POST',
        headers: { ...expiredHeaders, 'x-webhook-id': 'evt_old' },
        body: payload,
      });
      expect(rExpired.status).toBe(401);

      // 401 future timestamp
      const futureHeaders = verifier.sign(payload, String(Math.floor(nowMs / 1000) + 600)).headers;
      const rFuture = await fetch(validUrl, {
        method: 'POST',
        headers: { ...futureHeaders, 'x-webhook-id': 'evt_future' },
        body: payload,
      });
      expect(rFuture.status).toBe(401);

      // 400 missing provider event id
      const rMissingId = await fetch(validUrl, {
        method: 'POST',
        headers: validHeaders,
        body: payload,
      });
      expect(rMissingId.status).toBe(400);

      expect(emitted).toHaveLength(0);
      // Never log the secret
      expect(JSON.stringify(running.logs)).not.toContain(secret);
    } finally {
      await running.stop();
    }
  });

  it('deduplicates providerEventId within a run and across adapter restarts, preserving auto-generated endpointId', async () => {
    const stateDir = makeTempDir();
    const emitted: InboundEnvelope[] = [];
    const cfg: HttpWebhookConfig = {
      listen: '127.0.0.1:0',
      endpoints: {
        billing: {
          secret,
          eventIdField: 'data.event_id',
        },
      },
    };

    const verifier = new WebhookVerifier({ secret });
    const payload = JSON.stringify({ data: { event_id: 'inv_42', amount: 100 } });

    // First run
    const run1 = await startAdapter(cfg, {
      stateDir,
      emit: async (env) => {
        emitted.push(env);
        return { accepted: true };
      },
    });
    const firstEndpointId = run1.adapter.endpointId('billing')!;
    const url1 = run1.adapter.endpointUrl('billing')!;

    try {
      const r1 = await fetch(url1, {
        method: 'POST',
        headers: { ...verifier.sign(payload).headers, 'content-type': 'application/json' },
        body: payload,
      });
      expect(r1.status).toBe(202);
      expect(await r1.json()).toEqual({ accepted: true, duplicate: false, eventId: 'inv_42' });

      // Duplicate in same process
      const r2 = await fetch(url1, {
        method: 'POST',
        headers: { ...verifier.sign(payload).headers, 'content-type': 'application/json' },
        body: payload,
      });
      expect(r2.status).toBe(202);
      expect(await r2.json()).toEqual({ accepted: true, duplicate: true, eventId: 'inv_42' });

      await waitFor(() => emitted.length === 1);
      // Give dispatcher a moment to verify no second emit happens
      await new Promise((r) => setTimeout(r, 50));
      expect(emitted).toHaveLength(1);
      expect(emitted[0]!.sender.channelUserId).toBe('billing');
    } finally {
      await run1.stop();
    }

    // Second run (restart with same stateDir)
    const run2 = await startAdapter(cfg, {
      stateDir,
      emit: async (env) => {
        emitted.push(env);
        return { accepted: true };
      },
    });

    try {
      // Auto-generated endpointId persisted across restart
      expect(run2.adapter.endpointId('billing')).toBe(firstEndpointId);
      const url2 = run2.adapter.endpointUrl('billing')!;

      const r3 = await fetch(url2, {
        method: 'POST',
        headers: { ...verifier.sign(payload).headers, 'content-type': 'application/json' },
        body: payload,
      });
      expect(r3.status).toBe(202);
      expect(await r3.json()).toEqual({ accepted: true, duplicate: true, eventId: 'inv_42' });

      await new Promise((r) => setTimeout(r, 50));
      expect(emitted).toHaveLength(1);
    } finally {
      await run2.stop();
    }
  });

  it('enforces maxBodyBytes (413) for both content-length and chunked streams, and per-endpoint rate limits (429 + Retry-After)', async () => {
    const nowMs = Date.UTC(2026, 5, 1, 12, 0, 0);
    const emitted: InboundEnvelope[] = [];

    const running = await startAdapter(
      {
        listen: '127.0.0.1:0',
        maxBodyBytes: 64,
        rateLimit: { maxRequests: 2, windowMs: 10_000 },
        endpoints: {
          epA: { secret },
          epB: { secret, maxBodyBytes: 128, rateLimit: { maxRequests: 10, windowMs: 10_000 } },
        },
      },
      {
        now: () => nowMs,
        emit: async (env) => {
          emitted.push(env);
          return { accepted: true };
        },
      },
    );

    try {
      const verifier = new WebhookVerifier({ secret, now: () => nowMs });
      const urlA = running.adapter.endpointUrl('epA')!;
      const urlB = running.adapter.endpointUrl('epB')!;

      // Oversized with Content-Length -> 413
      const bigBody = JSON.stringify({ data: 'x'.repeat(200) });
      const rBig = await fetch(urlB, {
        method: 'POST',
        headers: { ...verifier.sign(bigBody).headers, 'x-webhook-id': 'big_1' },
        body: bigBody,
      });
      expect(rBig.status).toBe(413);

      // Oversized chunked stream (no Content-Length) -> 413
      const chunkedRes = await sendChunkedRequest(
        urlB,
        [Buffer.alloc(80, 0x61), Buffer.alloc(80, 0x62)],
        { 'x-webhook-id': 'big_chunked' },
      );
      expect(chunkedRes.status).toBe(413);

      // Rate limit on epA: 2 requests allowed, 3rd returns 429 with Retry-After
      const small = '{"ok":true}';
      const r1 = await fetch(urlA, {
        method: 'POST',
        headers: { ...verifier.sign(small).headers, 'x-webhook-id': 'rl_1' },
        body: small,
      });
      expect(r1.status).toBe(202);

      const r2 = await fetch(urlA, {
        method: 'POST',
        headers: { ...verifier.sign(small).headers, 'x-webhook-id': 'rl_2' },
        body: small,
      });
      expect(r2.status).toBe(202);

      const r3 = await fetch(urlA, {
        method: 'POST',
        headers: { ...verifier.sign(small).headers, 'x-webhook-id': 'rl_3' },
        body: small,
      });
      expect(r3.status).toBe(429);
      const retryAfter = Number(r3.headers.get('retry-after'));
      expect(Number.isInteger(retryAfter) && retryAfter >= 1).toBe(true);

      // epB has its own independent rate limit bucket and still accepts requests
      const rB = await fetch(urlB, {
        method: 'POST',
        headers: { ...verifier.sign(small).headers, 'x-webhook-id': 'b_1' },
        body: small,
      });
      expect(rB.status).toBe(202);

      await waitFor(() => emitted.length === 3);
    } finally {
      await running.stop();
    }
  });

  it('recovers undelivered events after transient emit failure and adapter restart', async () => {
    const stateDir = makeTempDir();
    const cfg: HttpWebhookConfig = {
      listen: '127.0.0.1:0',
      retryBaseDelayMs: 5000, // Keep retry slow in run1 so it remains pending until restart
      endpoints: {
        ci: { secret, endpointId: 'fixed-ci-endpoint' },
      },
    };

    const verifier = new WebhookVerifier({ secret });
    const payload = JSON.stringify({ build: 99, status: 'failed' });

    // Run 1: emit() returns transient failure
    let run1Attempts = 0;
    const run1 = await startAdapter(cfg, {
      stateDir,
      emit: async () => {
        run1Attempts++;
        return { accepted: false, error: 'daemon shutting down' };
      },
    });

    try {
      const url = run1.adapter.endpointUrl('ci')!;
      const res = await fetch(url, {
        method: 'POST',
        headers: { ...verifier.sign(payload).headers, 'x-webhook-id': 'build_99' },
        body: payload,
      });
      expect(res.status).toBe(202);

      await waitFor(() => run1Attempts >= 1);

      const checkStore = new WebhookStore({ stateDir });
      try {
        const row = checkStore.getEvent('fixed-ci-endpoint', 'build_99');
        expect(row?.status).toBe('pending');
        expect(row?.attempts).toBeGreaterThanOrEqual(1);
        expect(row?.last_error).toContain('daemon shutting down');
      } finally {
        checkStore.close();
      }
    } finally {
      await run1.stop();
    }

    // Run 2: restart against same stateDir — persisted row must be re-emitted automatically
    const recovered: InboundEnvelope[] = [];
    const run2 = await startAdapter(cfg, {
      stateDir,
      emit: async (env) => {
        recovered.push(env);
        return { accepted: true };
      },
    });

    try {
      await waitFor(() => recovered.length === 1);
      expect(recovered[0]!.id).toBe('ci:build_99');
      expect(recovered[0]!.source).toEqual({
        kind: 'webhook',
        webhook: 'ci',
        channel: { id: 'http-webhook', kind: 'webhook', name: 'ci' },
      });

      await waitFor(() => {
        const s = new WebhookStore({ stateDir });
        try {
          return s.getEvent('fixed-ci-endpoint', 'build_99')?.status === 'delivered';
        } finally {
          s.close();
        }
      });
    } finally {
      await run2.stop();
    }
  });

  it('retries transient emit exceptions with backoff and settles permanent rejections without retrying', async () => {
    const stateDir = makeTempDir();
    let transientCalls = 0;
    let permanentCalls = 0;

    const running = await startAdapter(
      {
        listen: '127.0.0.1:0',
        retryBaseDelayMs: 25,
        retryMaxDelayMs: 50,
        endpoints: {
          ops: { secret, endpointId: 'ops-hook' },
        },
      },
      {
        stateDir,
        emit: async (env) => {
          if (env.id === 'ops:transient_1') {
            transientCalls++;
            if (transientCalls < 3) throw new Error('temporary outage');
            return { accepted: true };
          }
          permanentCalls++;
          return { accepted: false, permanent: true, error: 'invalid envelope' };
        },
      },
    );

    try {
      const url = running.adapter.endpointUrl('ops')!;
      const verifier = new WebhookVerifier({ secret });
      const body = '{"ok":1}';

      const r1 = await fetch(url, {
        method: 'POST',
        headers: { ...verifier.sign(body).headers, 'x-webhook-id': 'transient_1' },
        body,
      });
      expect(r1.status).toBe(202);

      const r2 = await fetch(url, {
        method: 'POST',
        headers: { ...verifier.sign(body).headers, 'x-webhook-id': 'permanent_1' },
        body,
      });
      expect(r2.status).toBe(202);

      await waitFor(() => transientCalls === 3 && permanentCalls === 1);
      await new Promise((r) => setTimeout(r, 80));
      expect(permanentCalls).toBe(1);

      const s = new WebhookStore({ stateDir });
      try {
        expect(s.getEvent('ops-hook', 'transient_1')?.status).toBe('delivered');
        expect(s.getEvent('ops-hook', 'permanent_1')?.status).toBe('delivered');
      } finally {
        s.close();
      }
    } finally {
      await running.stop();
    }
  });

  it('rejects outbound send as non-retryable', async () => {
    const adapter = new HttpWebhookAdapter({ endpoints: { hook: { secret } } });
    try {
      await expect(
        adapter.send(
          { channel: 'http-webhook', account: 'default', conversationId: 'hook' },
          { text: 'hello' },
          { operationId: 'op_1' },
        ),
      ).rejects.toMatchObject({ retryable: false });
    } finally {
      await adapter.close();
    }
  });
});

describe('httpWebhookChannelModule', () => {
  it('declares channel type, ids, x-credential schema marks, and isCredential hook', () => {
    expect(httpWebhookChannelModule.type).toBe('http-webhook');
    expect(httpWebhookChannelModule.ids).toEqual(['http-webhook']);

    const topSecretSchema = httpWebhookChannelModule.entry.secret as Record<string, unknown>;
    expect(topSecretSchema['x-credential']).toBe(true);

    const endpointsSchema = httpWebhookChannelModule.entry.endpoints as {
      patternProperties?: Record<string, { properties?: Record<string, Record<string, unknown>> }>;
    };
    const epValueSchema = Object.values(endpointsSchema.patternProperties ?? {})[0];
    expect(epValueSchema?.properties?.secret?.['x-credential']).toBe(true);

    const sampleEntry: HttpWebhookChannelEntry = {
      type: 'http-webhook',
      endpoints: { ci: { secret: 'env:CI_WEBHOOK_SECRET' } },
    };
    expect(httpWebhookChannelModule.isCredential?.(['endpoints', 'ci', 'secret'], sampleEntry)).toBe(true);
    expect(httpWebhookChannelModule.isCredential?.(['secret'], sampleEntry)).toBe(true);
    expect(httpWebhookChannelModule.isCredential?.(['endpoints', 'ci', 'signatureHeader'], sampleEntry)).toBe(false);
    expect(httpWebhookChannelModule.isCredential?.(['listen'], sampleEntry)).toBe(false);
  });

  it('resolves env:NAME secrets, validates entries, and creates an unstarted adapter', async () => {
    const stateDir = makeTempDir();
    const env: Record<string, string> = { GH_SECRET: 'resolved_gh_secret_value' };
    const ctx = {
      index: 0,
      where: 'channels[0]',
      env,
      substitute(v: unknown, where: string): unknown {
        if (typeof v === 'string' && v.startsWith('env:')) {
          const key = v.slice(4);
          if (!(key in env)) throw new Error(`${where}: environment variable ${key} is not set`);
          return env[key];
        }
        return v;
      },
      path: (p: string) => p,
      fail(msg: string): never {
        throw new Error(msg);
      },
    };

    const resolved = httpWebhookChannelModule.resolve(
      {
        type: 'http-webhook',
        listen: '127.0.0.1:0',
        endpoints: {
          repo: {
            secret: 'env:GH_SECRET',
            signatureHeader: 'x-hub-signature-256',
            signingPayload: 'body',
            timestampHeader: '',
            eventIdHeader: 'x-github-delivery',
          },
        },
      },
      ctx,
    );

    expect(resolved.host).toBe('127.0.0.1');
    expect(resolved.port).toBe(0);
    expect(resolved.endpoints.repo?.secret).toBe('resolved_gh_secret_value');

    // validateAll rejects duplicate accounts and conflicting fixed ports
    expect(() =>
      httpWebhookChannelModule.validateAll?.(
        [
          {
            index: 0,
            entry: { type: 'http-webhook', secret: 'env:GH_SECRET' },
            resolved: { ...resolved, account: 'dup' },
          },
          {
            index: 1,
            entry: { type: 'http-webhook', secret: 'env:GH_SECRET' },
            resolved: { ...resolved, account: 'dup' },
          },
        ],
        {
          reservedIds: ['http-webhook'],
          fail(msg: string): never {
            throw new Error(msg);
          },
          warn() {},
        },
      ),
    ).toThrow(/share account/);

    // create() constructs adapter without binding port until start() is called
    const built = await httpWebhookChannelModule.create(
      { ...resolved, account: 'default' },
      {
        index: 0,
        account: 'default',
        config: undefined,
        stateDir,
        log() {},
        acceptId: () => undefined,
        onState() {},
      },
    );

    const adapter = built.adapter as HttpWebhookAdapter;
    expect(adapter.id).toBe('http-webhook');
    expect(adapter.address()).toBeNull();
    expect(adapter.endpointId('repo')).toMatch(/^[A-Za-z0-9_-]{32}$/);
    await built.close?.();
  });
});
