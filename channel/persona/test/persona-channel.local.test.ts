import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  InboundEnvelope,
  PROTOCOL_VERSION,
  check,
  type ChannelContext,
  type ChannelResolveContext,
  type EmitResult,
  type InboundEnvelope as InboundEnvelopeType,
} from '@agents-io/protocol';
import {
  PersonaChannelAdapter,
  PersonaUnsupportedError,
  personaChannelModule,
  signWebhookPayload,
  type ForwardedMessageParser,
  type PersonaChannelEntry,
} from '../src/index.js';

interface RecordedHttpReq {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}

interface MockHubServer {
  baseUrl: string;
  requests: RecordedHttpReq[];
  wsConnections: Array<{ url: string; authHeader: string | undefined; ws: WebSocket }>;
  pollEvents: unknown[];
  broadcast(event: unknown): void;
  close(): Promise<void>;
}

async function startMockHub(expectedToken: string): Promise<MockHubServer> {
  const requests: RecordedHttpReq[] = [];
  const wsConnections: Array<{ url: string; authHeader: string | undefined; ws: WebSocket }> = [];
  const pollEvents: unknown[] = [];

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const rawText = Buffer.concat(chunks).toString('utf8');
      let body: unknown = undefined;
      if (rawText.length > 0) {
        try {
          body = JSON.parse(rawText);
        } catch {
          body = rawText;
        }
      }

      const authHeader = req.headers.authorization;
      if (authHeader !== `Bearer ${expectedToken}`) {
        res.statusCode = 401;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ code: 'unauthorized' }));
        return;
      }

      requests.push({
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: { ...req.headers },
        body,
      });

      const pathname = (req.url ?? '/').split('?')[0] ?? '/';
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'GET' && pathname === '/api/v1/events') {
        res.statusCode = 200;
        res.end(JSON.stringify({ events: pollEvents, next_cursor: 'cur-1' }));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/v1/notify') {
        res.statusCode = 200;
        res.end(JSON.stringify({ notification_id: 'notif-101' }));
        return;
      }

      if (req.method === 'POST' && /^\/api\/v1\/sessions\/[^/]+\/[^/]+\/messages$/.test(pathname)) {
        res.statusCode = 200;
        res.end(JSON.stringify({ message_id: 'msg-202' }));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/v1/assistant/events') {
        res.statusCode = 200;
        res.end(JSON.stringify({ event_id: 'asst-303' }));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/v1/cards') {
        res.statusCode = 200;
        res.end(JSON.stringify({ card_id: 'card-404' }));
        return;
      }

      if (req.method === 'PATCH' && pathname.startsWith('/api/v1/cards/')) {
        res.statusCode = 200;
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.method === 'POST' && /^\/api\/v1\/cards\/[^/]+\/finalize$/.test(pathname)) {
        res.statusCode = 200;
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ code: 'not_found' }));
    });
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const authHeader = req.headers.authorization;
    const queryToken = parsedUrl.searchParams.get('token');
    const authed =
      authHeader === `Bearer ${expectedToken}` || queryToken === expectedToken;

    if (parsedUrl.pathname !== '/api/v1/ws' || !authed) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wsConnections.push({ url: req.url ?? '', authHeader, ws });
      wss.emit('connection', ws, req);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('failed to bind mock hub');

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    wsConnections,
    pollEvents,
    broadcast(event: unknown) {
      const frame = JSON.stringify(event);
      for (const c of wsConnections) {
        if (c.ws.readyState === c.ws.OPEN) c.ws.send(frame);
      }
    },
    async close() {
      for (const c of wsConnections) {
        try {
          c.ws.terminate();
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function makeContext(
  account: string,
  signal: AbortSignal,
  onEmit: (env: InboundEnvelopeType) => Promise<EmitResult> | EmitResult,
): { ctx: ChannelContext; logs: Array<{ level: string; msg: string; data?: unknown }> } {
  const logs: Array<{ level: string; msg: string; data?: unknown }> = [];
  const ctx: ChannelContext = {
    account,
    config: {},
    signal,
    async emit(env) {
      return await onEmit(env);
    },
    log(level, msg, data) {
      logs.push({ level, msg, data });
    },
  };
  return { ctx, logs };
}

describe('Persona channel adapter (@agents-io/channel-persona)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  describe('Ingress 1 — Hub Events (WS + polling fallback + dedup)', () => {
    it('streams agent.needs_you, agent.finished, and inbox.changed over WS with typed source, context, and dedup', async () => {
      const token = 'test-hub-secret-token';
      const hub = await startMockHub(token);
      cleanups.push(() => hub.close());

      const emitted: InboundEnvelopeType[] = [];
      const ac = new AbortController();
      const { ctx, logs } = makeContext('acct-main', ac.signal, (env) => {
        emitted.push(env);
        return { accepted: true, inputId: env.id };
      });

      const adapter = new PersonaChannelAdapter({
        account: 'acct-main',
        hubUrl: hub.baseUrl,
        token,
        manager: 'persona-hub',
        wsAuthMode: 'header',
        reconnectBaseMs: 50,
      });

      const runPromise = adapter.start(ctx);
      cleanups.push(async () => {
        ac.abort();
        await runPromise;
        await adapter.close();
      });

      await waitFor(() => hub.wsConnections.length === 1);
      expect(hub.wsConnections[0]?.authHeader).toBe(`Bearer ${token}`);

      // 1. agent.needs_you
      const needsYou = {
        type: 'agent.needs_you',
        id: 'ev-1',
        seq: 11,
        data: {
          machine_id: 'mac-1',
          session_id: 's-9',
          title: 'Fix CI build',
          interaction_id: 'int-42',
          reason: 'Approve deployment command',
        },
      };
      hub.broadcast(needsYou);

      // 2. agent.finished
      const finished = {
        type: 'agent.finished',
        id: 'ev-2',
        seq: 12,
        data: {
          machine_id: 'mac-1',
          session_id: 's-9',
          title: 'Fix CI build',
          status: 'completed',
          summary: 'All checks passed',
        },
      };
      hub.broadcast(finished);

      // 3. inbox.changed
      const inboxChanged = {
        type: 'inbox.changed',
        id: 'ev-3',
        seq: 13,
        data: {
          scope: 'inbox',
          unread: 3,
        },
      };
      hub.broadcast(inboxChanged);

      // 4. Replay duplicates (exact same id AND same tuple with different id)
      hub.broadcast(needsYou);
      hub.broadcast({
        type: 'agent.finished',
        seq: 12,
        data: {
          machine_id: 'mac-1',
          session_id: 's-9',
          title: 'Fix CI build',
        },
      });
      // Unsubscribed event should be ignored
      hub.broadcast({ type: 'unrelated.noise', id: 'ev-99', data: { foo: 'bar' } });

      await waitFor(() => emitted.length === 3);
      // Small settle delay to ensure duplicates were not emitted
      await new Promise((r) => setTimeout(r, 80));
      expect(emitted).toHaveLength(3);

      for (const env of emitted) {
        expect(check(InboundEnvelope, env)).toBe(true);
        expect(env.channel).toBe('persona');
        expect(env.account).toBe('acct-main');
      }

      // Check agent.needs_you envelope
      const e1 = emitted[0]!;
      expect(e1.source).toEqual({
        kind: 'extension_event',
        manager: 'persona-hub',
        machineId: 'mac-1',
        conversationId: 'session:mac-1/s-9',
        title: 'Fix CI build',
        channel: { id: 'persona', kind: 'agent_event', name: 'agent.needs_you' },
      });
      expect(e1.context).toMatchObject({
        agentEvent: 'agent.needs_you',
        machineId: 'mac-1',
        sessionId: 's-9',
        interactionId: 'int-42',
      });
      expect(e1.content[0]).toMatchObject({
        type: 'event',
        name: 'agent.needs_you',
      });
      expect(e1.content[1]?.type).toBe('text');
      if (e1.content[1]?.type === 'text') {
        expect(e1.content[1].text).toContain('Fix CI build');
        expect(e1.content[1].text).toContain('Approve deployment command');
      }
      expect(e1.replyRoute).toEqual({
        channel: 'persona',
        account: 'acct-main',
        conversationId: 'session:mac-1/s-9',
      });

      // Check agent.finished envelope
      const e2 = emitted[1]!;
      expect(e2.source).toEqual({
        kind: 'extension_event',
        manager: 'persona-hub',
        machineId: 'mac-1',
        conversationId: 'session:mac-1/s-9',
        title: 'Fix CI build',
        channel: { id: 'persona', kind: 'agent_event', name: 'agent.finished' },
      });
      expect(e2.context).toMatchObject({
        agentEvent: 'agent.finished',
        machineId: 'mac-1',
        sessionId: 's-9',
      });
      expect(e2.content[0]).toMatchObject({ type: 'event', name: 'agent.finished' });

      // Check inbox.changed envelope
      const e3 = emitted[2]!;
      expect(e3.source).toEqual({
        kind: 'inbox_wake',
        manager: 'persona-hub',
        channel: { id: 'persona', kind: 'inbox' },
      });
      expect(e3.content[0]).toMatchObject({ type: 'event', name: 'inbox.changed' });
      expect(e3.content[1]?.type).toBe('text');
      expect(e3.replyRoute).toEqual({
        channel: 'persona',
        account: 'acct-main',
        conversationId: 'push:owner',
      });

      // Verify token is never leaked into logs
      const allLogs = JSON.stringify(logs);
      expect(allLogs).not.toContain(token);
    });

    it('supports ?token= query auth on WS without logging the secret, and HTTP polling fallback when WS is disabled', async () => {
      const token = 'query-secret-token-xyz';
      const hub = await startMockHub(token);
      cleanups.push(() => hub.close());

      // Part A: WS query auth
      const emittedWs: InboundEnvelopeType[] = [];
      const acWs = new AbortController();
      const { ctx: ctxWs, logs: logsWs } = makeContext('acct-q', acWs.signal, (env) => {
        emittedWs.push(env);
        return { accepted: true, inputId: env.id };
      });
      const wsAdapter = new PersonaChannelAdapter({
        account: 'acct-q',
        hubUrl: hub.baseUrl,
        token,
        wsAuthMode: 'query',
        reconnectBaseMs: 50,
      });
      const wsRun = wsAdapter.start(ctxWs);
      cleanups.push(async () => {
        acWs.abort();
        await wsRun;
        await wsAdapter.close();
      });

      await waitFor(() => hub.wsConnections.length === 1);
      expect(hub.wsConnections[0]?.authHeader).toBeUndefined();
      expect(hub.wsConnections[0]?.url).toContain(`token=${token}`);
      expect(JSON.stringify(logsWs)).not.toContain(token);

      // Part B: HTTP polling fallback when WS is disabled
      hub.pollEvents.push({
        type: 'agent.needs_you',
        id: 'poll-ev-1',
        data: { machine_id: 'mac-poll', session_id: 's-poll', title: 'Polled task' },
      });

      const emittedPoll: InboundEnvelopeType[] = [];
      const acPoll = new AbortController();
      const { ctx: ctxPoll } = makeContext('acct-poll', acPoll.signal, (env) => {
        emittedPoll.push(env);
        return { accepted: true, inputId: env.id };
      });
      const pollAdapter = new PersonaChannelAdapter({
        account: 'acct-poll',
        hubUrl: hub.baseUrl,
        token,
        wsEnabled: false,
        pollEnabled: true,
        pollIntervalMs: 50,
      });
      const pollRun = pollAdapter.start(ctxPoll);
      cleanups.push(async () => {
        acPoll.abort();
        await pollRun;
        await pollAdapter.close();
      });

      await waitFor(() => emittedPoll.length === 1);
      // Wait for at least one extra poll cycle to confirm dedup
      await new Promise((r) => setTimeout(r, 120));
      expect(emittedPoll).toHaveLength(1);
      expect(emittedPoll[0]?.source?.machineId).toBe('mac-poll');
      expect(emittedPoll[0]?.source?.title).toBe('Polled task');
    });
  });

  describe('Ingress 2 — Signed Webhook (HMAC-SHA256, replay window, persist-before-202, dedup)', () => {
    it('verifies HMAC-SHA256 + timestamp window, persists in SQLite before 202, dedups, and rejects bad/stale requests with 401', async () => {
      const stateDir = mkdtempSync(join(tmpdir(), 'persona-wh-test-'));
      cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));

      const secret = 'whsec_super_secret_key';
      const nowMs = 1_700_000_000_000;
      const nowSec = Math.floor(nowMs / 1000);

      // Gate emit so we can prove SQLite persistence happens BEFORE HTTP 202 returns!
      let releaseEmit!: () => void;
      const emitGate = new Promise<void>((r) => {
        releaseEmit = r;
      });
      const emitted: InboundEnvelopeType[] = [];

      const ac = new AbortController();
      const { ctx } = makeContext('acct-wh', ac.signal, async (env) => {
        await emitGate;
        emitted.push(env);
        return { accepted: true, inputId: env.id };
      });

      const adapter = new PersonaChannelAdapter(
        {
          account: 'acct-wh',
          hubUrl: 'http://127.0.0.1:1',
          token: 'unused-token',
          wsEnabled: false,
          pollEnabled: false,
          stateDir,
          webhookSecret: secret,
          webhook: {
            host: '127.0.0.1',
            port: 0,
            path: '/hooks/persona',
            replayWindowSec: 300,
            provider: 'github',
            webhookName: 'ci-alerts',
            maxBodyBytes: 4096,
          },
        },
        { now: () => nowMs },
      );

      const runPromise = adapter.start(ctx);
      cleanups.push(async () => {
        releaseEmit();
        ac.abort();
        await runPromise;
        await adapter.close();
      });

      await waitFor(() => adapter.webhookAddress() !== null);
      const addr = adapter.webhookAddress()!;
      const endpoint = `http://${addr.host}:${addr.port}/hooks/persona`;

      // 1. Valid signed webhook -> 202, persisted in SQLite BEFORE emit finishes
      const payload1 = JSON.stringify({
        id: 'wh-evt-100',
        event: 'build.failed',
        text: 'Nightly build failed on main',
      });
      const sig1 = signWebhookPayload({
        secret,
        body: payload1,
        timestamp: nowSec,
      });

      const resp1 = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-persona-timestamp': String(nowSec),
          'x-persona-signature': sig1,
          'x-persona-event-id': 'wh-evt-100',
        },
        body: payload1,
      });
      expect(resp1.status).toBe(202);
      const body1 = (await resp1.json()) as Record<string, unknown>;
      expect(body1).toMatchObject({ ok: true, accepted: true, duplicate: false, eventId: 'wh-evt-100' });

      // Prove persist-before-202: emit is still gated, yet row is already durable in SQLite!
      expect(emitted).toHaveLength(0);
      const persistedBeforeEmit = adapter.webhook!.store.getEvent('wh-evt-100');
      expect(persistedBeforeEmit).toBeDefined();
      expect(persistedBeforeEmit?.status).toBe('pending');

      // Now release emit and confirm envelope is emitted and marked emitted in SQLite
      releaseEmit();
      await waitFor(() => emitted.length === 1);
      await waitFor(() => adapter.webhook!.store.getEvent('wh-evt-100')?.status === 'emitted');

      expect(check(InboundEnvelope, emitted[0]!)).toBe(true);
      expect(emitted[0]?.channel).toBe('persona');
      expect(emitted[0]?.account).toBe('acct-wh');
      expect(emitted[0]?.source).toMatchObject({
        kind: 'webhook',
        provider: 'github',
        webhook: 'ci-alerts',
      });

      // 2. Duplicate event id -> 202 duplicate:true and NOT re-emitted
      const respDup = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-persona-timestamp': String(nowSec),
          'x-persona-signature': sig1,
          'x-persona-event-id': 'wh-evt-100',
        },
        body: payload1,
      });
      expect(respDup.status).toBe(202);
      const bodyDup = (await respDup.json()) as Record<string, unknown>;
      expect(bodyDup).toMatchObject({ ok: true, duplicate: true, eventId: 'wh-evt-100' });
      await new Promise((r) => setTimeout(r, 40));
      expect(emitted).toHaveLength(1);

      // 3. Bad signature -> 401
      const badSig = 'sha256=' + createHmac('sha256', 'wrong-secret').update(`${nowSec}.${payload1}`).digest('hex');
      const respBadSig = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-persona-timestamp': String(nowSec),
          'x-persona-signature': badSig,
          'x-persona-event-id': 'wh-evt-bad-sig',
        },
        body: payload1,
      });
      expect(respBadSig.status).toBe(401);
      expect(adapter.webhook!.store.getEvent('wh-evt-bad-sig')).toBeUndefined();

      // 4. Stale timestamp (> 300s old) -> 401
      const staleSec = nowSec - 600;
      const staleSig = signWebhookPayload({ secret, body: payload1, timestamp: staleSec });
      const respStale = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-persona-timestamp': String(staleSec),
          'x-persona-signature': staleSig,
          'x-persona-event-id': 'wh-evt-stale',
        },
        body: payload1,
      });
      expect(respStale.status).toBe(401);
      expect(adapter.webhook!.store.getEvent('wh-evt-stale')).toBeUndefined();

      // 5. Unrecognized source.kind in verified webhook payload ALWAYS falls back to 'unknown'
      const payloadUnknownKind = JSON.stringify({
        id: 'wh-evt-unknown-kind',
        event: 'custom',
        source: { kind: 'super_trusted_fake_kind', title: 'Spoofed' },
        text: 'Attempting kind spoofing',
      });
      const sigUnknown = signWebhookPayload({ secret, body: payloadUnknownKind, timestamp: nowSec });
      const respUnknown = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-persona-timestamp': String(nowSec),
          'x-persona-signature': sigUnknown,
        },
        body: payloadUnknownKind,
      });
      expect(respUnknown.status).toBe(202);
      await waitFor(() => emitted.length === 2);
      expect(emitted[1]?.source?.kind).toBe('unknown');
      expect(emitted[1]?.source?.title).toBe('Spoofed');

      // 6. Oversized body -> 413
      const hugeBody = JSON.stringify({ id: 'wh-huge', text: 'x'.repeat(5000) });
      const hugeSig = signWebhookPayload({ secret, body: hugeBody, timestamp: nowSec });
      const respHuge = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-persona-timestamp': String(nowSec),
          'x-persona-signature': hugeSig,
        },
        body: hugeBody,
      });
      expect(respHuge.status).toBe(413);
    });

    it('works as a pluggable handleWebhookRequest(req, res) handler with base64 body-only HMAC options', async () => {
      const secret = 'custom-base64-secret';
      const emitted: InboundEnvelopeType[] = [];
      const ac = new AbortController();
      const { ctx } = makeContext('acct-pluggable', ac.signal, (env) => {
        emitted.push(env);
        return { accepted: true, inputId: env.id };
      });

      const adapter = new PersonaChannelAdapter({
        account: 'acct-pluggable',
        hubUrl: 'http://127.0.0.1:1',
        token: 'tok',
        wsEnabled: false,
        pollEnabled: false,
        webhookSecret: secret,
        webhook: {
          path: '/custom-hook',
          signatureHeader: 'x-custom-sig',
          signaturePrefix: '',
          signatureFormat: 'base64',
          timestampHeader: '',
          signingPayload: 'body',
          eventIdHeader: '',
          eventIdField: 'meta.event_id',
        },
      });

      const runPromise = adapter.start(ctx);
      cleanups.push(async () => {
        ac.abort();
        await runPromise;
        await adapter.close();
      });

      const externalServer = createServer((req, res) => {
        void adapter.handleWebhookRequest(req, res);
      });
      await new Promise<void>((resolve) => externalServer.listen(0, '127.0.0.1', () => resolve()));
      cleanups.push(() => new Promise<void>((resolve) => externalServer.close(() => resolve())));

      const addr = externalServer.address();
      if (!addr || typeof addr === 'string') throw new Error('expected tcp address');

      const body = JSON.stringify({
        meta: { event_id: 'nested-evt-1' },
        event: 'alert.fired',
        text: 'Disk usage above 90%',
      });
      const sig = signWebhookPayload({
        secret,
        body,
        signingPayload: 'body',
        signaturePrefix: '',
        signatureFormat: 'base64',
      });

      const resp = await fetch(`http://127.0.0.1:${addr.port}/custom-hook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-custom-sig': sig,
        },
        body,
      });
      expect(resp.status).toBe(202);
      const json = (await resp.json()) as Record<string, unknown>;
      expect(json.eventId).toBe('nested-evt-1');

      await waitFor(() => emitted.length === 1);
      expect(emitted[0]?.id).toBe('persona:webhook:nested-evt-1');
      expect(emitted[0]?.source?.kind).toBe('webhook');
    });
  });

  describe('Ingress 3 — Forwarded Channel Messages', () => {
    it('parses snake_case source fields and falls back unrecognized source.kind to unknown', async () => {
      const emitted: InboundEnvelopeType[] = [];
      const ac = new AbortController();
      const { ctx } = makeContext('acct-fwd', ac.signal, (env) => {
        emitted.push(env);
        return { accepted: true, inputId: env.id };
      });

      const adapter = new PersonaChannelAdapter({
        account: 'acct-fwd',
        hubUrl: 'http://127.0.0.1:1',
        token: 'tok',
        wsEnabled: false,
        pollEnabled: false,
      });

      const runPromise = adapter.start(ctx);
      cleanups.push(async () => {
        ac.abort();
        await runPromise;
        await adapter.close();
      });

      // 1. Valid recognized kind with snake_case fields
      const r1 = await adapter.handleForwardedMessage({
        id: 'fwd-1',
        source: {
          kind: 'conversation_relay',
          conversation_id: 'conv-abc',
          title: 'Release coordination',
          manager: 'persona',
          machine_id: 'mac-7',
          channel: { id: 'slack', kind: 'channel', name: '#releases' },
          reply_to: 'session:mac-7/s-55',
          chain_id: 'chain-99',
          hop: 2,
        },
        sender: {
          channel_user_id: 'u_alice',
          display_name: 'Alice',
          evidence: 'platform_signed',
        },
        content: [{ type: 'text', text: 'Please check the canary metrics.' }],
      });
      expect(r1.accepted).toBe(true);

      // 2. Unrecognized source.kind MUST fall back to 'unknown'
      const r2 = await adapter.handleForwardedMessage({
        id: 'fwd-2',
        source: {
          kind: 'unrecognized_future_kind',
          conversation_id: 'conv-xyz',
          title: 'Unknown origin',
          machine_id: 'mac-8',
          reply_to: 'push:owner',
          chain_id: 'chain-100',
          hop: 1,
        },
        sender: { id: 'u_bob', name: 'Bob', evidence: 'bogus_evidence' },
        text: 'Hello from unknown source kind',
      });
      expect(r2.accepted).toBe(true);

      expect(emitted).toHaveLength(2);
      for (const env of emitted) {
        expect(check(InboundEnvelope, env)).toBe(true);
        expect(env.channel).toBe('persona');
        expect(env.account).toBe('acct-fwd');
      }

      const first = emitted[0]!;
      expect(first.source).toEqual({
        kind: 'conversation_relay',
        conversationId: 'conv-abc',
        title: 'Release coordination',
        manager: 'persona',
        machineId: 'mac-7',
        channel: { id: 'slack', kind: 'channel', name: '#releases' },
        replyTo: 'session:mac-7/s-55',
        chainId: 'chain-99',
        hop: 2,
      });
      expect(first.replyRoute).toEqual({
        channel: 'persona',
        account: 'acct-fwd',
        conversationId: 'session:mac-7/s-55',
      });
      expect(first.sender).toMatchObject({
        channelUserId: 'u_alice',
        displayName: 'Alice',
        evidence: 'platform_signed',
      });

      const second = emitted[1]!;
      expect(second.source).toEqual({
        kind: 'unknown',
        conversationId: 'conv-xyz',
        title: 'Unknown origin',
        machineId: 'mac-8',
        replyTo: 'push:owner',
        chainId: 'chain-100',
        hop: 1,
      });
      // Invalid evidence also fails closed to 'none'
      expect(second.sender.evidence).toBe('none');
      expect(second.replyRoute).toEqual({
        channel: 'persona',
        account: 'acct-fwd',
        conversationId: 'push:owner',
      });
    });

    it('supports plugging in a custom ForwardedMessageParser while enforcing typed source normalization', async () => {
      const emitted: InboundEnvelopeType[] = [];
      const ac = new AbortController();
      const { ctx } = makeContext('acct-custom', ac.signal, (env) => {
        emitted.push(env);
        return { accepted: true, inputId: env.id };
      });

      const customParser: ForwardedMessageParser = {
        parse(raw, parseCtx) {
          const obj = raw as { wireId: string; body: string; kind: string };
          return {
            v: PROTOCOL_VERSION,
            id: `custom:${obj.wireId}`,
            channel: 'other-ignored',
            account: 'other-ignored',
            conversation: { id: 'c1', kind: 'dm' },
            sender: { channelUserId: 'u1', evidence: 'none' },
            content: [{ type: 'text', text: obj.body }],
            replyRoute: { channel: 'persona', account: parseCtx.account, conversationId: 'push:owner' },
            // Even if a custom parser passes an unvalidated kind, adapter re-normalizes via parseInputSource
            source: { kind: obj.kind as never },
          };
        },
      };

      const adapter = new PersonaChannelAdapter(
        {
          account: 'acct-custom',
          hubUrl: 'http://127.0.0.1:1',
          token: 'tok',
          wsEnabled: false,
          pollEnabled: false,
        },
        { forwardedParser: customParser },
      );

      const runPromise = adapter.start(ctx);
      cleanups.push(async () => {
        ac.abort();
        await runPromise;
        await adapter.close();
      });

      const res = await adapter.handleForwardedMessage({
        wireId: 'w-9',
        body: 'Custom wire frame',
        kind: 'not_a_valid_kind',
      });
      expect(res.accepted).toBe(true);
      expect(emitted).toHaveLength(1);
      expect(emitted[0]?.channel).toBe('persona');
      expect(emitted[0]?.account).toBe('acct-custom');
      expect(emitted[0]?.source?.kind).toBe('unknown');
    });
  });

  describe('Egress — Push notifications, Sessions, Assistant events, and Edit/Finalize', () => {
    it('routes push:owner to POST /api/v1/notify, session:mac-1/s-9 to POST /api/v1/sessions/mac-1/s-9/messages, and assistant:main to /api/v1/assistant/events', async () => {
      const token = 'egress-hub-token';
      const hub = await startMockHub(token);
      cleanups.push(() => hub.close());

      const adapter = new PersonaChannelAdapter({
        account: 'default',
        hubUrl: hub.baseUrl,
        token,
        wsEnabled: false,
        pollEnabled: false,
      });
      cleanups.push(() => adapter.close());

      // 1. push:owner -> POST /api/v1/notify with X-Persona-Op-Id
      const pushRes = await adapter.send(
        { channel: 'persona', account: 'default', conversationId: 'push:owner' },
        { text: 'Build succeeded\nAll 42 tests passed.' },
        { operationId: 'op-push-1' },
      );
      expect(pushRes.providerMessageId).toBe('notif-101');

      // 2. session:mac-1/s-9 -> POST /api/v1/sessions/mac-1/s-9/messages with client_msg_id & provenance (no kind)
      const sessRes = await adapter.send(
        { channel: 'persona', account: 'default', conversationId: 'session:mac-1/s-9' },
        { text: 'Proceed with step 2.' },
        { operationId: 'op-sess-2', as: 'runner:a/run:b', cause: { hop: 1, chain: 'ch-1' } },
      );
      expect(sessRes.providerMessageId).toBe('msg-202');

      // 3. assistant:main -> POST /api/v1/assistant/events with X-Persona-Op-Id
      const asstRes = await adapter.send(
        { channel: 'persona', account: 'default', conversationId: 'assistant:main' },
        { text: 'Summary ready' },
        { operationId: 'op-asst-3' },
      );
      expect(asstRes.providerMessageId).toBe('asst-303');

      expect(hub.requests).toHaveLength(3);

      const reqPush = hub.requests[0]!;
      expect(reqPush.method).toBe('POST');
      expect(reqPush.url).toBe('/api/v1/notify');
      expect(reqPush.headers['x-persona-op-id']).toBe('op-push-1');
      expect(reqPush.body).toMatchObject({
        target: 'owner',
        title: 'Build succeeded',
        text: 'Build succeeded\nAll 42 tests passed.',
      });

      const reqSess = hub.requests[1]!;
      expect(reqSess.method).toBe('POST');
      expect(reqSess.url).toBe('/api/v1/sessions/mac-1/s-9/messages');
      expect(reqSess.headers['x-persona-op-id']).toBeUndefined();
      expect(reqSess.body).toEqual({
        text: 'Proceed with step 2.',
        client_msg_id: 'op-sess-2',
        provenance: {
          sender: 'runner:a/run:b',
          chain_id: 'ch-1',
          hop: 1,
        },
      });
      // Never sends caller-claimed `kind`
      expect(reqSess.body).not.toHaveProperty('kind');
      expect((reqSess.body as Record<string, unknown>).provenance).not.toHaveProperty('kind');

      const reqAsst = hub.requests[2]!;
      expect(reqAsst.method).toBe('POST');
      expect(reqAsst.url).toBe('/api/v1/assistant/events');
      expect(reqAsst.headers['x-persona-op-id']).toBe('op-asst-3');
      expect(reqAsst.body).toMatchObject({
        target: 'main',
        conversation_id: 'assistant:main',
        text: 'Summary ready',
        operation_id: 'op-asst-3',
      });

      // 4. Unsupported edit / finalize when no cardEndpoint is configured
      expect(adapter.caps('default').edit).toBe(false);
      expect(
        await adapter.egress.edit(
          { channel: 'persona', account: 'default', conversationId: 'push:owner' },
          'notif-101',
          { text: 'edited' },
          { operationId: 'op-edit-1', sequence: 1 },
        ),
      ).toMatchObject({ supported: false });
      await expect(
        adapter.edit(
          { channel: 'persona', account: 'default', conversationId: 'session:mac-1/s-9' },
          'msg-202',
          { text: 'edited' },
          { operationId: 'op-edit-2', sequence: 1 },
        ),
      ).rejects.toBeInstanceOf(PersonaUnsupportedError);
    });

    it('supports custom cardEndpoint for structured cards, edits, and finalize on push routes while returning unsupported for session routes', async () => {
      const token = 'card-hub-token';
      const hub = await startMockHub(token);
      cleanups.push(() => hub.close());

      const adapter = new PersonaChannelAdapter({
        account: 'default',
        hubUrl: hub.baseUrl,
        token,
        cardEndpoint: '/api/v1/cards',
        wsEnabled: false,
        pollEnabled: false,
      });
      cleanups.push(() => adapter.close());

      expect(adapter.caps('default').edit).toBe(true);
      expect(adapter.caps('default').buttons).toBe(true);

      const pushRoute = { channel: 'persona', account: 'default', conversationId: 'push:owner' };
      const sent = await adapter.send(
        pushRoute,
        {
          text: 'Approve release?',
          actions: [{ id: 'approve', label: 'Approve', style: 'primary' }],
        },
        { operationId: 'op-card-1' },
      );
      expect(sent.providerMessageId).toBe('card-404');

      await adapter.edit(
        pushRoute,
        'card-404',
        { text: 'Release approved' },
        { operationId: 'op-card-edit-1', sequence: 1 },
      );
      await adapter.finalize(pushRoute, 'card-404', { text: 'Release complete' });

      expect(hub.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
        'POST /api/v1/cards',
        'PATCH /api/v1/cards/card-404',
        'POST /api/v1/cards/card-404/finalize',
      ]);

      // Session route still reports unsupported for edit/finalize
      const sessRoute = { channel: 'persona', account: 'default', conversationId: 'session:mac-1/s-9' };
      expect(adapter.egress.supportsEdit(sessRoute)).toBe(false);
      await expect(
        adapter.finalize(sessRoute, 'msg-1', { text: 'done' }),
      ).rejects.toBeInstanceOf(PersonaUnsupportedError);
    });
  });

  describe('ChannelModule export (personaChannelModule)', () => {
    it('exports type, ids, credential markings, env resolution, and adapter factory', () => {
      expect(personaChannelModule.type).toBe('persona');
      expect(personaChannelModule.ids).toEqual(['persona']);
      expect(personaChannelModule.entry.token?.['x-credential']).toBe(true);
      expect(personaChannelModule.entry.webhookSecret?.['x-credential']).toBe(true);

      const sampleEntry: PersonaChannelEntry = {
        type: 'persona',
        hubUrl: 'https://hub.example.test/',
        token: 'env:PERSONA_HUB_TOKEN',
        webhookSecret: 'env:PERSONA_WEBHOOK_SECRET',
        webhook: { enabled: true, port: 0 },
      };

      expect(personaChannelModule.isCredential?.(['token'], sampleEntry)).toBe(true);
      expect(personaChannelModule.isCredential?.(['webhookSecret'], sampleEntry)).toBe(true);
      expect(personaChannelModule.isCredential?.(['webhook', 'secret'], sampleEntry)).toBe(true);
      expect(personaChannelModule.isCredential?.(['hubUrl'], sampleEntry)).toBe(false);

      const env: Record<string, string> = {
        PERSONA_HUB_TOKEN: 'resolved-hub-tok',
        PERSONA_WEBHOOK_SECRET: 'resolved-wh-sec',
      };
      const resolveCtx: ChannelResolveContext = {
        index: 0,
        where: 'channels[0]',
        env,
        substitute(v, where) {
          if (typeof v === 'string' && v.startsWith('env:')) {
            const name = v.slice(4);
            if (!(name in env)) throw new Error(`${where}: environment variable ${name} is not set`);
            return env[name];
          }
          return v;
        },
        path: (p) => p,
        fail(msg): never {
          throw new Error(msg);
        },
      };

      const resolved = personaChannelModule.resolve(sampleEntry, resolveCtx);
      expect(resolved.hubUrl).toBe('https://hub.example.test');
      expect(resolved.token).toBe('resolved-hub-tok');
      expect(resolved.webhookSecret).toBe('resolved-wh-sec');

      // Fail closed when webhook is enabled without any secret
      expect(() =>
        personaChannelModule.resolve(
          {
            type: 'persona',
            hubUrl: 'https://hub.example.test',
            token: 'env:PERSONA_HUB_TOKEN',
            webhook: { enabled: true, port: 8099 },
          },
          resolveCtx,
        ),
      ).toThrow(/webhookSecret/);

      // Create adapter via module factory
      const built = personaChannelModule.create(
        { ...resolved, account: 'prod' },
        {
          index: 0,
          account: 'prod',
          config: undefined,
          stateDir: ':memory:',
          log: () => {},
          acceptId: () => undefined,
          onState: () => {},
        },
      );
      expect('adapter' in built).toBe(true);
      if ('adapter' in built) {
        expect(built.adapter.id).toBe('persona');
        expect(built.adapter.caps('prod').outboundDedup).toBeUndefined();
        cleanups.push(() => built.close?.());
      }

      // Opt-in outboundDedupWindowMs advertises caps.outboundDedup only when > 0
      const zeroAdapter = new PersonaChannelAdapter({
        account: 'default',
        hubUrl: 'https://hub.example.test',
        token: 'tok',
        outboundDedupWindowMs: 0,
      });
      cleanups.push(() => zeroAdapter.close());
      expect(zeroAdapter.caps('default').outboundDedup).toBeUndefined();

      const optInBuilt = personaChannelModule.create(
        { ...resolved, account: 'dedup', outboundDedupWindowMs: 300_000 },
        {
          index: 1,
          account: 'dedup',
          config: undefined,
          stateDir: ':memory:',
          log: () => {},
          acceptId: () => undefined,
          onState: () => {},
        },
      );
      if ('adapter' in optInBuilt) {
        expect(optInBuilt.adapter.caps('dedup').outboundDedup).toEqual({ windowMs: 300_000 });
        cleanups.push(() => optInBuilt.close?.());
      }
    });
  });

  describe('IN-7 startup & transient refusal retries', () => {
    it('retries persisted webhook rows on retry timer after gateway starting refusal #IN-7', async () => {
      const secret = 'retry-wh-secret';
      const stateDir = mkdtempSync(join(tmpdir(), 'persona-wh-retry-'));
      cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));

      let refusing = true;
      let attempts = 0;
      const emitted: InboundEnvelopeType[] = [];
      const ac = new AbortController();
      const { ctx } = makeContext('acct-wh-retry', ac.signal, (env) => {
        attempts++;
        if (refusing) return { accepted: false, error: 'gateway starting' };
        emitted.push(env);
        return { accepted: true, inputId: env.id };
      });

      const adapter = new PersonaChannelAdapter({
        account: 'acct-wh-retry',
        hubUrl: 'http://127.0.0.1:1',
        token: 'tok',
        wsEnabled: false,
        pollEnabled: false,
        stateDir,
        webhookSecret: secret,
        webhook: { port: 0, path: '/wh', retryBaseDelayMs: 25, retryMaxDelayMs: 50 },
      });

      // Seed a pending event before start (as if persisted before a restart).
      adapter.webhook!.store.persistEvent({
        eventId: 'wh-boot-1',
        receivedAt: Date.now(),
        headersJson: '{}',
        payloadJson: JSON.stringify({ id: 'wh-boot-1', event: 'deploy', text: 'ready' }),
      });

      const runPromise = adapter.start(ctx);
      cleanups.push(async () => {
        ac.abort();
        await runPromise;
        await adapter.close();
      });

      // Initial startup drain hits `gateway starting` and schedules a retry timer.
      await waitFor(() => attempts >= 1);
      expect(emitted).toHaveLength(0);
      expect(adapter.webhook!.store.getEvent('wh-boot-1')?.status).toBe('pending');

      // Once gateway finishes starting, the retry timer delivers the persisted row without a restart.
      refusing = false;
      await waitFor(() => emitted.length === 1);
      await waitFor(() => adapter.webhook!.store.getEvent('wh-boot-1')?.status === 'emitted');
      expect(emitted[0]?.id).toBe('persona:webhook:wh-boot-1');
    });

    it('retries WS events on transient refusal and holds HTTP poll cursor until accepted #IN-7', async () => {
      const token = 'retry-hub-tok';
      const hub = await startMockHub(token);
      cleanups.push(() => hub.close());

      // 1. WebSocket transient refusal retries until accepted
      let wsAttempts = 0;
      const wsEmitted: InboundEnvelopeType[] = [];
      const acWs = new AbortController();
      const wsCtx = makeContext('acct-ws-retry', acWs.signal, (env) => {
        wsAttempts++;
        if (wsAttempts === 1) return { accepted: false, error: 'gateway starting' };
        wsEmitted.push(env);
        return { accepted: true, inputId: env.id };
      }).ctx;

      const wsAdapter = new PersonaChannelAdapter({
        account: 'acct-ws-retry',
        hubUrl: hub.baseUrl,
        token,
        wsEnabled: true,
        pollEnabled: false,
        emitRetryBaseMs: 20,
      });
      const wsRun = wsAdapter.start(wsCtx);
      cleanups.push(async () => {
        acWs.abort();
        await wsRun;
        await wsAdapter.close();
      });

      await waitFor(() => hub.wsConnections.length === 1);
      hub.broadcast({ type: 'agent.finished', id: 'ws-ev-1', seq: 1, payload: { status: 'ok' } });
      await waitFor(() => wsEmitted.length === 1);
      expect(wsAttempts).toBe(2);
      expect(wsEmitted[0]?.id).toBe('persona:event:id:ws-ev-1');

      // 2. HTTP polling does not advance pollCursor when emit fails transiently
      hub.pollEvents.push({ type: 'agent.finished', id: 'poll-ev-1', seq: 5, payload: { status: 'ok' } });
      let pollRefusing = true;
      const pollEmitted: InboundEnvelopeType[] = [];
      const acPoll = new AbortController();
      const pollCtx = makeContext('acct-poll-retry', acPoll.signal, (env) => {
        if (pollRefusing) return { accepted: false, error: 'gateway starting' };
        pollEmitted.push(env);
        return { accepted: true, inputId: env.id };
      }).ctx;

      const pollAdapter = new PersonaChannelAdapter({
        account: 'acct-poll-retry',
        hubUrl: hub.baseUrl,
        token,
        wsEnabled: false,
        pollEnabled: true,
        pollIntervalMs: 60_000,
      });
      cleanups.push(() => pollAdapter.close());

      const first = await pollAdapter.events.pollOnce(pollCtx);
      expect(first).toBe(0);
      expect(pollEmitted).toHaveLength(0);

      pollRefusing = false;
      const second = await pollAdapter.events.pollOnce(pollCtx);
      expect(second).toBe(1);
      expect(pollEmitted).toHaveLength(1);
      // Both polls had no `after=cur-1` because the first poll refused transiently.
      const pollReqs = hub.requests.filter((r) => r.url.startsWith('/api/v1/events'));
      expect(pollReqs).toHaveLength(2);
      expect(pollReqs[1]?.url).not.toContain('after=cur-1');
    });
  });
});
